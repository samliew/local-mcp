// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseConfig } from '../../src/shared/config.js';
import { detectWindowsDarkTheme } from '../../src/shared/desktop-tray.js';
import { detectDoctorEnvironment, formatDoctorReport, runDoctor } from '../../src/shared/doctor.js';
import {
  buildElevatedWorkerTaskInstallScript,
  buildStartupVbsContent,
  getElevatedWorkerTaskStatus,
  getWindowsStartupDir,
  getWindowsStartupStatus,
  getWorkerPolicyPath,
  installElevatedWorkerTask,
  installWindowsStartup,
  readWorkerPolicy,
  uninstallElevatedWorkerTask,
  uninstallWindowsStartup,
} from '../../src/shared/startup-installer.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_SCRIPT = path.join(REPO_ROOT, 'bin', 'local-mcp.js');

describe('Doctor diagnostics and Windows startup installer', () => {
  it('runs doctor diagnostics cleanly with mocked Tailscale status and merged config settings', async (t) => {
    const tmpDir = await createTempDir('lbm-doc-', t);
    try {
      const config = parseConfig(
        [
          'doctor',
          '--no-agent',
          '--playwright-port',
          '28931',
          '--proxy-port',
          '28932',
          '--dashboard-port',
          '28933',
          '--data-dir',
          tmpDir,
        ],
        {}
      );
      const tsMgr = new TailscaleManager({
        httpsPort: 443,
        funnelPath: '/browser',
        proxyPort: 28932,
        execFileFn: async (_f, args) => {
          if (args[0] === 'funnel') {
            return {
              stdout: JSON.stringify({
                Web: { 'sam-pc.pigeon-adelie.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9494' } } } },
                AllowFunnel: { 'sam-pc.pigeon-adelie.ts.net:443': true },
              }),
              stderr: '',
            };
          }
          return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.pigeon-adelie.ts.net.' } }), stderr: '' };
        },
      });

      const fakeMeshEntry = path.join(tmpDir, 'meshcentral.js');
      await writeFile(fakeMeshEntry, '// stub\n', 'utf8');
      const report = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
        meshcentralEntry: fakeMeshEntry,
      });
      assert.equal(report.ok, true);
      const formatted = formatDoctorReport(report);
      assert.match(formatted, /\[PASS\] Node\.js runtime/);
      assert.match(formatted, /\[PASS\] sharp screenshot optimizer/);
      assert.match(formatted, /\[PASS\] MeshCentral port \(127\.0\.0\.1:4430\)/);
      assert.match(formatted, /\[PASS\] MeshCentral Remote Desktop: Not yet initialized/);
      assert.match(formatted, /Disabled by configuration/);
      assert.match(formatted, /Overall: READY/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('reports MeshCentral Remote Desktop doctor diagnostics for valid, warning, invalid, and disabled states', async (t) => {
    const tmpDir = await createTempDir('lbm-doc-mc-', t);
    try {
      const config = parseConfig(
        [
          'doctor',
          '--no-agent',
          '--playwright-port',
          '28941',
          '--proxy-port',
          '28942',
          '--dashboard-port',
          '28943',
          '--data-dir',
          tmpDir,
        ],
        {}
      );
      const tsMgr = new TailscaleManager({
        httpsPort: 443,
        funnelPath: '/browser',
        proxyPort: 28942,
        execFileFn: async (_f, args) => {
          if (args[0] === 'funnel') {
            return {
              stdout: JSON.stringify({
                Web: { 'host.tail.ts.net:443': { Handlers: {} } },
                AllowFunnel: { 'host.tail.ts.net:443': true },
              }),
              stderr: '',
            };
          }
          return { stdout: JSON.stringify({ Self: { DNSName: 'host.tail.ts.net.' } }), stderr: '' };
        },
      });

      const mcDataDir = path.join(config.meshcentralDir, 'meshcentral-data');
      await mkdir(mcDataDir, { recursive: true });
      await writeFile(path.join(mcDataDir, 'config.json'), JSON.stringify({ settings: { Port: 4430 } }), 'utf8');
      const fakeHexKey = 'ab'.repeat(80);
      const keyFile = path.join(mcDataDir, 'mcp-loginkey.txt');
      await writeFile(keyFile, `${fakeHexKey}\n`, { encoding: 'utf8', mode: 0o600 });
      await chmod(keyFile, 0o600).catch(() => {});

      const derLen = (/** @type {number} */ len) => {
        if (len < 0x80) return Buffer.from([len]);
        const bytes = [];
        let n = len;
        while (n > 0) {
          bytes.unshift(n & 0xff);
          n >>= 8;
        }
        return Buffer.from([0x80 | bytes.length, ...bytes]);
      };
      const derTag = (/** @type {number} */ tag, /** @type {Buffer} */ body) =>
        Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
      const derSeq = (/** @type {Buffer[]} */ items) => derTag(0x30, Buffer.concat(items));
      const derSet = (/** @type {Buffer[]} */ items) => derTag(0x31, Buffer.concat(items));
      const derInt = (/** @type {Buffer} */ bytes) => derTag(0x02, bytes);
      const derOid = (/** @type {number[]} */ bytes) => derTag(0x06, Buffer.from(bytes));
      const derUtf8 = (/** @type {string} */ s) => derTag(0x0c, Buffer.from(s, 'utf8'));
      const derBitStr = (/** @type {Buffer} */ b) => derTag(0x03, Buffer.concat([Buffer.from([0x00]), b]));
      const derOctet = (/** @type {Buffer} */ b) => derTag(0x04, b);
      const derTime = (/** @type {Date} */ d) => {
        const iso = d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
        return derTag(0x17, Buffer.from(iso, 'ascii'));
      };
      const rdn = (/** @type {number[]} */ oid, /** @type {string} */ val) =>
        derSet([derSeq([derOid(oid), derUtf8(val)])]);
      const sha256RsaAlg = derSeq([
        derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
        Buffer.from([0x05, 0x00]),
      ]);
      const makeCertPem = (
        /** @type {string} */ cn,
        /** @type {string} */ issuerOrg,
        /** @type {string} */ issuerCn,
        /** @type {number} */ daysValid
      ) => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
        const spki = /** @type {Buffer} */ (publicKey.export({ type: 'spki', format: 'der' }));
        const notBefore = new Date(Date.now() - 60_000);
        const notAfter = new Date(Date.now() + daysValid * 86_400_000);
        const issuer = derSeq([rdn([0x55, 0x04, 0x0a], issuerOrg), rdn([0x55, 0x04, 0x03], issuerCn)]);
        const subject = derSeq([rdn([0x55, 0x04, 0x03], cn)]);
        const sanExt = derSeq([derOid([0x55, 0x1d, 0x11]), derOctet(derSeq([derTag(0x82, Buffer.from(cn, 'ascii'))]))]);
        const tbs = derSeq([
          derTag(0xa0, derInt(Buffer.from([0x02]))),
          derInt(Buffer.from([0x01])),
          sha256RsaAlg,
          issuer,
          derSeq([derTime(notBefore), derTime(notAfter)]),
          subject,
          spki,
          derTag(0xa3, derSeq([sanExt])),
        ]);
        const sig = crypto.sign('sha256', tbs, privateKey);
        const certDer = derSeq([tbs, sha256RsaAlg, derBitStr(sig)]);
        const b64 =
          certDer
            .toString('base64')
            .match(/.{1,64}/g)
            ?.join('\n') ?? '';
        return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
      };

      const fakeMeshEntry = path.join(tmpDir, 'meshcentral.js');
      await writeFile(fakeMeshEntry, '// stub\n', 'utf8');
      const webCertFile = path.join(mcDataDir, 'webserver-cert-public.crt');
      await writeFile(webCertFile, makeCertPem('host.tail.ts.net', "Let's Encrypt", 'YE2', 60), 'utf8');

      // 1. Valid config + valid key + installed agent + trusted Tailscale TLS cert -> PASS (and never leaks key)
      const passReport = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
        meshcentralEntry: fakeMeshEntry,
        findMeshAgentBinaryFn: async () => 'C:\\Program Files\\Mesh Agent\\MeshAgent.exe',
      });
      const passCheck = passReport.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
      assert.equal(passCheck?.status, 'pass');
      assert.match(String(passCheck?.detail), /loginKey=valid, agent=installed, tls=tailscale \(host\.tail\.ts\.net/);
      assert.equal(formatDoctorReport(passReport).includes(fakeHexKey), false);

      // 1b. Expiring Tailscale TLS cert (<= 14 days) -> WARN
      await writeFile(webCertFile, makeCertPem('host.tail.ts.net', "Let's Encrypt", 'YE2', 5), 'utf8');
      const expiringReport = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
        meshcentralEntry: fakeMeshEntry,
        findMeshAgentBinaryFn: async () => 'C:\\Program Files\\Mesh Agent\\MeshAgent.exe',
      });
      assert.equal(expiringReport.ok, true);
      const expiringCheck = expiringReport.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
      assert.equal(expiringCheck?.status, 'warn');
      assert.match(String(expiringCheck?.detail), /expires in/);

      // 1c. Self-signed MeshCentralRoot cert -> tls=self-signed
      await writeFile(webCertFile, makeCertPem('un-configured', 'unknown', 'MeshCentralRoot-123456', 365), 'utf8');
      const selfReport = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
        meshcentralEntry: fakeMeshEntry,
        findMeshAgentBinaryFn: async () => 'C:\\Program Files\\Mesh Agent\\MeshAgent.exe',
      });
      const selfCheck = selfReport.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
      assert.equal(selfCheck?.status, 'pass');
      assert.match(String(selfCheck?.detail), /tls=self-signed/);

      // 2. Valid key + missing local agent -> WARN (overall still ok)
      const warnReport = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
        meshcentralEntry: fakeMeshEntry,
        findMeshAgentBinaryFn: async () => null,
      });
      assert.equal(warnReport.ok, true);
      const warnCheck = warnReport.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
      assert.equal(warnCheck?.status, 'warn');
      assert.match(String(warnCheck?.detail), /agent=not-installed/);

      // 3. Invalid login key -> FAIL
      await writeFile(keyFile, 'not-a-valid-hex-key\n', 'utf8');
      const failKeyReport = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
        meshcentralEntry: fakeMeshEntry,
        findMeshAgentBinaryFn: async () => 'C:\\Program Files\\Mesh Agent\\MeshAgent.exe',
      });
      assert.equal(failKeyReport.ok, false);
      const failKeyCheck = failKeyReport.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
      assert.equal(failKeyCheck?.status, 'fail');
      assert.match(String(failKeyCheck?.detail), /loginKey=invalid/);

      // 4. Disabled MeshCentral -> PASS and omits MeshCentral port check
      const disabledConfig = {
        ...config,
        services: {
          ...config.services,
          desktop: {
            ...config.services.desktop,
            meshcentral: { ...config.services.desktop.meshcentral, enabled: false },
          },
        },
      };
      const disabledReport = await runDoctor(disabledConfig, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
      });
      assert.equal(disabledReport.ok, true);
      assert.equal(
        disabledReport.checks.some((c) => c.name.startsWith('MeshCentral port')),
        false
      );
      const disabledCheck = disabledReport.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
      assert.equal(disabledCheck?.status, 'pass');
      assert.match(String(disabledCheck?.detail), /Disabled by configuration/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('installs and uninstalls hidden-window Windows Startup VBS launcher with CommandLineToArgvW escaping', async (t) => {
    const tmpDir = await createTempDir('lbm-startup-', t);
    try {
      const vbs = buildStartupVbsContent({
        nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
        cliScript: 'C:\\Projects\\local-mcp\\bin\\local-mcp.js',
      });
      assert.match(vbs, /start --daemon/);
      assert.match(vbs, /, 0, False/);

      // Trailing backslashes and embedded quotes must be doubled per CommandLineToArgvW rules
      const escapedVbs = buildStartupVbsContent({
        nodeBin: 'C:\\Node Dir\\',
        cliScript: 'C:\\App\\cli.js\\',
        extraArgs: ['--profile', 'C:\\My Profile\\', 'a\\"b', 'C:\\plain\\path'],
      });
      assert.match(escapedVbs, /""C:\\Node Dir\\\\""/);
      assert.match(escapedVbs, /""C:\\App\\cli\.js\\\\""/);
      assert.match(escapedVbs, /""C:\\My Profile\\\\""/);
      assert.match(escapedVbs, /""a\\\\\\""b""/);
      assert.match(escapedVbs, /""C:\\plain\\path""/);

      const beforeStatus = getWindowsStartupStatus({ startupDir: tmpDir });
      assert.equal(beforeStatus.supported, true);
      assert.equal(beforeStatus.enabled, false);

      const installed = await installWindowsStartup({
        cliScript: 'C:\\Projects\\local-mcp\\bin\\local-mcp.js',
        startupDir: tmpDir,
      });
      assert.equal(existsSync(installed.scriptPath), true);
      assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, true);
      const content = await readFile(installed.scriptPath, 'utf8');
      assert.match(content, /LocalMCP|local-mcp/);

      const removed = await uninstallWindowsStartup({ startupDir: tmpDir });
      assert.equal(removed.removed, true);
      assert.equal(existsSync(installed.scriptPath), false);
      assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, false);

      assert.deepEqual(getWindowsStartupStatus({ platform: 'linux' }), {
        supported: false,
        enabled: false,
        scriptPath: '',
      });

      assert.throws(
        () =>
          buildStartupVbsContent({
            nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
            cliScript: 'C:\\Projects\\local-mcp\\bin\\local-mcp.js',
            extraArgs: ['--no-funnel\r\nMsgBox("pwn")'],
          }),
        /newline or NUL/i
      );

      assert.equal(typeof (await detectWindowsDarkTheme()), 'boolean');
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });
});

describe('CLI stop and daemon launcher hardening', () => {
  it('exits cleanly on stop when no instance is running and Tailscale CLI is unavailable', async (t) => {
    const tmpDir = await createTempDir('lbm-cli-stop-', t);
    const pwPort = await getFreePort();
    const proxyPort = await getFreePort();
    const dashPort = await getFreePort();
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          CLI_SCRIPT,
          'stop',
          '--data-dir',
          tmpDir,
          '--playwright-port',
          String(pwPort),
          '--proxy-port',
          String(proxyPort),
          '--dashboard-port',
          String(dashPort),
          '--tailscale-bin',
          path.join(tmpDir, 'nonexistent-tailscale-bin'),
        ],
        { cwd: REPO_ROOT, windowsHide: true }
      );
      assert.match(stdout, /Tailscale CLI unavailable, skipping Funnel check/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('prints MeshCentral status line in CLI status output when daemon is running', async (t) => {
    const tmpDir = await createTempDir('lbm-cli-status-', t);
    const mkLocal = (/** @type {string} */ hostPort, /** @type {string} */ p = '') =>
      ['http:', '//', hostPort, p].join('');
    const mockStatus = {
      urls: { dashboard: mkLocal('127.0.0.1:0'), sharedLocalMcp: mkLocal('127.0.0.1:8932', '/mcp') },
      tailscale: { active: false, httpsPort: 443, funnelPath: '/' },
      proxy: { paused: false, port: 8932, totalForwarded: 2 },
      playwright: { status: 'running', port: 8931, browserMode: 'extension' },
      settings: { readOnlyMode: false },
      agent: { agentEnabled: true, available: false },
      meshcentral: {
        enabled: true,
        state: 'running',
        port: 4430,
        agentEnrolled: true,
        agentOnline: true,
        lastError: null,
      },
    };
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(mockStatus));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const dashPort = addr.port;
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [CLI_SCRIPT, 'status', '--data-dir', tmpDir, '--dashboard-port', String(dashPort)],
        { cwd: REPO_ROOT, windowsHide: true, timeout: 10_000 }
      );
      assert.match(stdout, /Local MCP: RUNNING/);
      assert.match(stdout, /MeshCentral\s+:\s+running \(https:\/\/127\.0\.0\.1:4430, agent=online\)/);
    } finally {
      await new Promise((resolve) => srv.close(() => resolve(undefined)));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });
});

describe('runDoctor & formatDoctorReport edge cases', () => {
  it('reports warnings/errors for stopped Tailscale and closed ports', async (t) => {
    const tempDir = await createTempDir('lmcp-doc-cov-', t);
    try {
      const config = parseConfig(['--data-dir', tempDir]);
      const res = await runDoctor(config, {
        isPortOpenFn: async () => false,
        tailscaleManager: /** @type {any} */ ({
          getStatus: async () => ({
            active: false,
            backendState: 'Stopped',
            dnsName: null,
            publicUrl: null,
            installed: true,
            running: false,
          }),
        }),
        llmRouter: /** @type {any} */ ({
          probeAll: async () => [{ id: 'ollama', name: 'Ollama', kind: 'local', available: false, error: 'offline' }],
        }),
        findMeshAgentBinaryFn: async () => null,
      });
      assert.ok(Array.isArray(res.checks));
      assert.ok(res.checks.length > 0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('handles open ports and running Tailscale status', async (t) => {
    const tempDir = await createTempDir('lmcp-doc-cov2-', t);
    try {
      const config = parseConfig(['--data-dir', tempDir]);
      const res = await runDoctor(config, {
        isPortOpenFn: async () => true,
        tailscaleManager: /** @type {any} */ ({
          getStatus: async () => ({
            active: true,
            backendState: 'Running',
            dnsName: 'pc.tailnet.ts.net',
            publicUrl: 'https://pc.tailnet.ts.net',
            installed: true,
            running: true,
          }),
        }),
      });
      assert.ok(Array.isArray(res.checks));
      assert.ok(res.checks.length > 0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('formatDoctorReport formats pass, warn, and fail checks', () => {
    const out = formatDoctorReport({
      ok: false,
      checks: [
        { name: 'Node.js', status: 'pass', detail: 'v22.0.0' },
        { name: 'Tailscale', status: 'warn', detail: 'Stopped' },
        { name: 'Config', status: 'fail', detail: 'Missing' },
      ],
    });
    assert.match(out, /Node\.js/);
    assert.match(out, /Tailscale/);
    assert.match(out, /Config/);
  });
});

/**
 * @param {string} tmpDir
 * @param {string[]} [extraArgs]
 */
function makeDoctorConfig(tmpDir, extraArgs = []) {
  return parseConfig(
    [
      'doctor',
      '--playwright-port',
      '29101',
      '--proxy-port',
      '29102',
      '--dashboard-port',
      '29103',
      '--data-dir',
      tmpDir,
      ...extraArgs,
    ],
    {}
  );
}

describe('Doctor diagnostics branch coverage', () => {
  it('covers keyring, Tailscale, ports, LLM, CDP, MeshCentral, and MDM branches', async (t) => {
    const tmpDir = await createTempDir('lmcp-doc-br-', t);
    try {
      // 1. Corrupt keyring + unavailable Tailscale + busy port + LLM error + invalid CDP + disabled MC/MDM
      const cfg1 = makeDoctorConfig(tmpDir);
      cfg1.browserMode = 'cdp';
      cfg1.cdpEndpoint = 'http://evil.example:9222';
      cfg1.funnelEnabled = true;
      cfg1.tunnelProvider = 'tailscale';
      cfg1.services = {
        ...cfg1.services,
        desktop: { ...cfg1.services?.desktop, enabled: false },
        download: { ...cfg1.services?.download, enabled: false },
      };
      await writeFile(cfg1.keysFile, '{broken-json');

      const res1 = await runDoctor(cfg1, {
        tailscaleManager: /** @type {any} */ ({
          getStatus: async () => ({ available: false, error: 'not installed' }),
        }),
        llmRouter: /** @type {any} */ ({
          probeAll: async () => {
            throw new Error('probe boom');
          },
        }),
        isPortOpenFn: async (p) => p === cfg1.playwrightPort,
      });

      assert.equal(res1.ok, false);
      assert.equal(res1.checks.find((c) => c.name === 'Master Keyring')?.status, 'fail');
      assert.equal(res1.checks.find((c) => c.name === 'Tailscale Funnel')?.status, 'fail');
      assert.equal(res1.checks.find((c) => c.name.startsWith('Playwright MCP port'))?.status, 'warn');
      assert.equal(res1.checks.find((c) => c.name === 'Task Agent LLM Runners')?.status, 'warn');
      assert.equal(res1.checks.find((c) => c.name === 'Browser CDP Endpoint')?.status, 'fail');
      assert.equal(
        res1.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.detail,
        'Disabled by configuration'
      );
      assert.equal(res1.checks.find((c) => c.name === 'Local Download (MDM)')?.detail, 'Disabled by configuration');

      const formattedFail = formatDoctorReport(res1);
      assert.ok(formattedFail.includes('[FAIL]'));
      assert.ok(formattedFail.includes('ISSUES FOUND'));

      // 2. Empty keyring + Tailscale conflict + runningLocally ports + LLM available + Firefox + missing MC entry
      await writeFile(cfg1.keysFile, JSON.stringify({ keys: [] }));
      const cfg2 = makeDoctorConfig(tmpDir);
      cfg2.browserEngine = 'firefox';
      cfg2.services = {
        ...cfg2.services,
        desktop: {
          ...cfg2.services?.desktop,
          enabled: true,
          meshcentral: /** @type {any} */ ({ ...cfg2.services?.desktop?.meshcentral, enabled: true, port: 29104 }),
        },
      };

      const res2 = await runDoctor(cfg2, {
        tailscaleManager: /** @type {any} */ ({
          getStatus: async () => ({ available: true, conflict: 'Port 443 conflict' }),
        }),
        llmRouter: /** @type {any} */ ({
          probeAll: async () => ({
            available: true,
            agentEnabled: true,
            activeProvider: 'ollama',
            activeModel: 'qwen3',
            localRunners: [{ name: 'ollama', online: true, enabled: true, selectedModel: 'qwen3' }],
            cloudProviders: [{ name: 'openai', configured: true, enabled: true }],
          }),
        }),
        isPortOpenFn: async () => true,
        meshcentralEntry: path.join(tmpDir, 'nonexistent-meshcentral.js'),
      });

      assert.equal(res2.checks.find((c) => c.name === 'Master Keyring')?.status, 'fail');
      assert.equal(res2.checks.find((c) => c.name === 'Tailscale Funnel')?.status, 'fail');
      assert.equal(res2.checks.find((c) => c.name.startsWith('Dashboard port'))?.status, 'pass');
      assert.ok(res2.checks.find((c) => c.name === 'Task Agent LLM Runners')?.detail.includes('ollama'));
      assert.ok(res2.checks.find((c) => c.name === 'Browser Engine (firefox)'));
      assert.equal(res2.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.status, 'fail');

      // 3. Invalid token + non-tailscale provider + LLM unavailable + reachable CDP + initialized MeshCentral
      await writeFile(cfg2.keysFile, JSON.stringify({ activeKeyId: 'k1', keys: [{ id: 'k1', secret: 'short' }] }));
      const cdpServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chrome/136' }));
      });
      await new Promise((resolve) => cdpServer.listen(0, '127.0.0.1', () => resolve(undefined)));
      const cdpAddr = cdpServer.address();
      assert.ok(cdpAddr && typeof cdpAddr === 'object');

      const fakeMcEntry = path.join(tmpDir, 'mc-entry.js');
      await writeFile(fakeMcEntry, '// mock\n');
      const mcDataDir = path.join(cfg2.meshcentralDir, 'meshcentral-data');
      await mkdir(mcDataDir, { recursive: true });
      await writeFile(path.join(mcDataDir, 'config.json'), JSON.stringify({ settings: {} }));
      const validHexKey = 'a'.repeat(160);
      const loginKeyPath = path.join(mcDataDir, 'mcp-loginkey.txt');
      await writeFile(loginKeyPath, validHexKey);
      if (process.platform !== 'win32') {
        await chmod(loginKeyPath, 0o644);
      }

      try {
        const cfg3 = makeDoctorConfig(tmpDir);
        cfg3.browserMode = 'cdp';
        cfg3.cdpEndpoint = `http://127.0.0.1:${cdpAddr.port}`;
        cfg3.tunnelProvider = 'none';
        cfg3.services = {
          ...cfg3.services,
          desktop: {
            ...cfg3.services?.desktop,
            enabled: true,
            meshcentral: /** @type {any} */ ({ ...cfg2.services?.desktop?.meshcentral, enabled: true, port: 29104 }),
          },
        };

        const res3 = await runDoctor(cfg3, {
          tailscaleManager: /** @type {any} */ ({
            getStatus: async () => ({ available: false, error: 'missing' }),
          }),
          llmRouter: /** @type {any} */ ({
            probeAll: async () => ({
              available: false,
              agentEnabled: true,
              localRunners: [],
              cloudProviders: [],
            }),
          }),
          isPortOpenFn: async () => false,
          meshcentralEntry: fakeMcEntry,
          findMeshAgentBinaryFn: async () => '/usr/local/bin/meshagent',
        });

        assert.equal(res3.checks.find((c) => c.name === 'Master Keyring')?.status, 'warn');
        assert.equal(res3.checks.find((c) => c.name === 'Tailscale Funnel')?.status, 'warn');
        assert.equal(res3.checks.find((c) => c.name === 'Task Agent LLM Runners')?.status, 'warn');
        assert.equal(res3.checks.find((c) => c.name === 'Browser CDP Endpoint')?.status, 'pass');
        const mcCheck = res3.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
        assert.ok(
          mcCheck?.detail.includes(process.platform === 'win32' ? 'agent=installer-cached' : 'agent=installed')
        );

        // 4. MeshCentral invalid loginKey + missing agent + corrupt config.json
        await writeFile(loginKeyPath, 'bad-key');
        const res4 = await runDoctor(cfg3, {
          tailscaleManager: /** @type {any} */ ({
            getStatus: async () => ({
              available: true,
              active: true,
              dnsName: 'host.ts.net',
              httpsPort: 443,
              funnelPath: '/mcp',
              existingMounts: [{ mountPath: '/', proxyTarget: 'http://127.0.0.1:9494' }],
            }),
          }),
          llmRouter: /** @type {any} */ ({
            probeAll: async () => ({ available: false, agentEnabled: false, localRunners: [], cloudProviders: [] }),
          }),
          isPortOpenFn: async () => false,
          meshcentralEntry: fakeMcEntry,
          findMeshAgentBinaryFn: async () => null,
        });
        assert.equal(res4.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.status, 'fail');

        await writeFile(path.join(mcDataDir, 'config.json'), '[]');
        const res5 = await runDoctor(cfg3, {
          tailscaleManager: /** @type {any} */ ({
            getStatus: async () => ({
              available: true,
              active: false,
              dnsName: 'host.ts.net',
              httpsPort: 443,
              funnelPath: '/',
              existingMounts: [],
            }),
          }),
          llmRouter: /** @type {any} */ ({
            probeAll: async () => ({ available: false, agentEnabled: false, localRunners: [], cloudProviders: [] }),
          }),
          isPortOpenFn: async () => false,
          meshcentralEntry: fakeMcEntry,
        });
        assert.equal(res5.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.status, 'fail');

        const formattedPass = formatDoctorReport({
          ok: true,
          checks: [{ name: 'Demo', status: 'pass', detail: 'OK' }],
        });
        assert.ok(formattedPass.includes('Overall: READY'));
      } finally {
        await new Promise((resolve) => cdpServer.close(() => resolve(undefined)));
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// Merged from tests/shared/startup-installer-branches.test.js
{
  describe('startup-installer branch coverage', () => {
    it('covers getWindowsStartupDir, getWindowsStartupStatus, buildStartupVbsContent, install, and uninstall', async (t) => {
      const dirWithEnv = getWindowsStartupDir({ APPDATA: 'C:\\Users\\Sam\\AppData\\Roaming' });
      assert.match(dirWithEnv, /Startup$/);
      const dirFallback = getWindowsStartupDir({});
      assert.match(dirFallback, /Startup$/);

      const unsupported = getWindowsStartupStatus({ platform: 'linux' });
      assert.equal(unsupported.supported, false);

      assert.throws(() => buildStartupVbsContent({ nodeBin: 'node\n.exe', cliScript: 'cli.js' }), /newline or NUL/);
      const vbs = buildStartupVbsContent({
        nodeBin: 'C:\\Program Files\\node.exe',
        cliScript: 'C:\\app\\cli.js',
        extraArgs: ['--no-funnel', '', 'arg with spaces', 'quote"arg'],
      });
      assert.match(vbs, /WshShell\.Run/);

      if (process.platform !== 'win32') {
        await assert.rejects(() => installWindowsStartup({ cliScript: 'cli.js' }), /Windows \(win32\) only/);
      }

      const tmpDir = await createTempDir('lmcp-startup-', t);
      try {
        const before = getWindowsStartupStatus({ startupDir: tmpDir });
        assert.equal(before.supported, true);
        assert.equal(before.enabled, false);

        const missingRemove = await uninstallWindowsStartup({ startupDir: tmpDir });
        assert.equal(missingRemove.removed, false);

        const installed = await installWindowsStartup({ cliScript: 'bin/local-mcp.js', startupDir: tmpDir });
        assert.match(installed.scriptPath, /LocalMCP\.vbs$/);
        assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, true);

        const removed = await uninstallWindowsStartup({ startupDir: tmpDir });
        assert.equal(removed.removed, true);
        assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, false);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('covers elevated worker Scheduled Task and worker-policy.json helpers', async (t) => {
      assert.match(getWorkerPolicyPath({ ProgramData: 'D:\\ProgramData' }), /worker-policy\.json$/);

      const nonWinStatus = await getElevatedWorkerTaskStatus({ platform: 'linux' });
      assert.equal(nonWinStatus.supported, false);
      assert.equal(nonWinStatus.installed, false);

      const tmpDir = await createTempDir('lmcp-pol-', t);
      try {
        const polPath = path.join(tmpDir, 'worker-policy.json');
        assert.equal(await readWorkerPolicy({ policyPath: polPath }), null);

        await writeFile(polPath, '{bad json', 'utf8');
        assert.equal(await readWorkerPolicy({ policyPath: polPath }), null);

        await writeFile(
          polPath,
          JSON.stringify({
            version: 1,
            nodePath: 'C:\\Program Files\\nodejs\\node.exe',
            workerScriptPath: 'C:\\repo\\src\\shared\\elevated-worker.js',
            maxCapabilities: ['desktop.input', 'desktop.window', 'invalid.cap'],
          }),
          'utf8'
        );
        const parsed = await readWorkerPolicy({ policyPath: polPath });
        assert.ok(parsed);
        assert.deepEqual(parsed.maxCapabilities, ['desktop.input', 'desktop.window']);

        const installedStatus = await getElevatedWorkerTaskStatus({
          platform: 'win32',
          policyPath: polPath,
          execFileFn: async () => ({ stdout: 'TaskName: LocalMCP-ElevatedWorker' }),
        });
        assert.equal(installedStatus.supported, true);
        assert.equal(installedStatus.installed, true);
        assert.equal(installedStatus.allowElevatedTerminal, false);

        const script = buildElevatedWorkerTaskInstallScript({
          nodePath: 'C:\\Program Files\\nodejs\\node.exe',
          workerScriptPath: 'C:\\repo\\src\\shared\\elevated-worker.js',
          policyPath: polPath,
          maxCapabilities: ['desktop.input'],
        });
        assert.match(script, /Register-ScheduledTask/);
        assert.match(script, /icacls\.exe/);

        const installRes = await installElevatedWorkerTask({
          platform: 'win32',
          workerScriptPath: 'C:\\repo\\src\\shared\\elevated-worker.js',
          policyPath: polPath,
          allowElevatedTerminal: true,
          runElevatedFn: async () => ({
            ok: true,
            method: 'runas',
            exitCode: 0,
            stdout: '',
            stderr: '',
            manualCommand: '',
            steps: [],
          }),
        });
        assert.equal(installRes.ok, true);
        assert.ok(installRes.maxCapabilities.includes('terminal.exec'));

        const uninstRes = await uninstallElevatedWorkerTask({
          platform: 'win32',
          policyPath: polPath,
          runElevatedFn: async () => ({
            ok: true,
            method: 'runas',
            exitCode: 0,
            stdout: '',
            stderr: '',
            manualCommand: '',
            steps: [],
          }),
        });
        assert.equal(uninstRes.ok, true);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });
}

describe('Phase 5: tiered doctor --json (environment, readyTier, recommendations)', () => {
  it('detectDoctorEnvironment detects platform, packageManager, distro, and displayServer', async () => {
    const linuxWayland = await detectDoctorEnvironment({
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '22.24.0',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      whichFn: (bin) => bin === 'apt-get',
      readOsReleaseFn: async () => 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04 LTS"\n',
    });
    assert.equal(linuxWayland.platform, 'linux');
    assert.equal(linuxWayland.distro, 'Ubuntu 24.04 LTS');
    assert.equal(linuxWayland.packageManager, 'apt');
    assert.equal(linuxWayland.displayServer, 'wayland');

    const mac = await detectDoctorEnvironment({
      platform: 'darwin',
      arch: 'arm64',
      nodeVersion: '22.24.0',
      env: {},
      whichFn: (bin) => bin === 'brew',
    });
    assert.equal(mac.packageManager, 'brew');
    assert.equal(mac.displayServer, 'darwin');
    assert.equal(mac.distro, null);

    const win = await detectDoctorEnvironment({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: '22.24.0',
      env: {},
      whichFn: (bin) => bin === 'winget',
    });
    assert.equal(win.packageManager, 'winget');
    assert.equal(win.displayServer, 'win32');
  });

  it('runDoctor returns blocked, degraded, and full readyTier with host-specific recommendations', async () => {
    const dir = await createTempDir('doctor-tiers');
    const baseConfig = parseConfig(['--data-dir', dir]);
    baseConfig.services = {
      ...baseConfig.services,
      desktop: {
        ...baseConfig.services?.desktop,
        enabled: true,
        meshcentral: { ...baseConfig.services?.desktop?.meshcentral, enabled: false },
      },
      download: { ...baseConfig.services?.download, enabled: false },
    };
    const okTailscale = /** @type {any} */ ({
      getStatus: async () => ({
        available: true,
        active: true,
        dnsName: 'box.ts.net',
        httpsPort: 443,
        funnelPath: '/',
        existingMounts: [],
      }),
    });
    const okRouter = /** @type {any} */ ({
      probeAll: async () => ({
        available: true,
        agentEnabled: true,
        activeProvider: 'ollama',
        activeModel: 'qwen',
        localRunners: [{ name: 'ollama', online: true, enabled: true, selectedModel: 'qwen' }],
        cloudProviders: [],
      }),
    });

    // 1. Blocked tier (Node < 22.13)
    const blocked = await runDoctor(baseConfig, {
      tailscaleManager: okTailscale,
      llmRouter: okRouter,
      isPortOpenFn: async () => false,
      platform: 'win32',
      nodeVersion: '20.11.0',
      whichFn: (b) => b === 'winget',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.readyTier, 'blocked');
    assert.ok(
      blocked.recommendations.some(
        (r) => r.checkId === 'node-runtime' && r.severity === 'required' && r.command.includes('winget')
      )
    );

    // 2. Degraded tier (Linux Wayland missing ydotool/grim + pyatspi)
    const degraded = await runDoctor(baseConfig, {
      tailscaleManager: okTailscale,
      llmRouter: okRouter,
      isPortOpenFn: async () => false,
      platform: 'linux',
      nodeVersion: '22.24.0',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      whichFn: (b) => b === 'dnf',
      checkPyatspi: () => false,
      readOsReleaseFn: async () => 'PRETTY_NAME="Fedora 41"\n',
    });
    assert.equal(degraded.ok, true);
    assert.equal(degraded.readyTier, 'degraded');
    assert.equal(degraded.environment.displayServer, 'wayland');
    assert.ok(
      degraded.recommendations.some((r) => r.checkId === 'wayland-helpers' && r.command.includes('dnf install'))
    );
    assert.ok(
      degraded.recommendations.some((r) => r.checkId === 'linux-atspi' && r.command.includes('python3-pyatspi'))
    );

    // 3. Full tier (all checks pass on Wayland with helpers and AT-SPI present)
    const full = await runDoctor(baseConfig, {
      tailscaleManager: okTailscale,
      llmRouter: okRouter,
      isPortOpenFn: async () => false,
      platform: 'linux',
      nodeVersion: '22.24.0',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      whichFn: (b) => b === 'apt-get' || b === 'ydotool' || b === 'grim',
      checkPyatspi: () => true,
      readOsReleaseFn: async () => 'ID=ubuntu\n',
    });
    assert.equal(full.ok, true);
    assert.equal(full.readyTier, 'full');
    assert.equal(full.recommendations.length, 0);
  });
});
