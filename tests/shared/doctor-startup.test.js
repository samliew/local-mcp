// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseConfig } from '../../src/shared/config.js';
import { detectWindowsDarkTheme } from '../../src/shared/desktop-tray.js';
import { formatDoctorReport, runDoctor } from '../../src/shared/doctor.js';
import {
  buildStartupVbsContent,
  getWindowsStartupStatus,
  installWindowsStartup,
  uninstallWindowsStartup,
} from '../../src/shared/startup-installer.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_SCRIPT = path.join(REPO_ROOT, 'bin', 'local-mcp.js');

/**
 * Allocates an ephemeral free TCP port on `127.0.0.1`.
 *
 * @returns {Promise<number>}
 */
async function getFreePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise((resolve) => srv.close(() => resolve(undefined)));
  return port;
}

describe('Doctor diagnostics and Windows startup installer', () => {
  it('runs doctor diagnostics cleanly with mocked Tailscale status and merged config settings', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-doc-'));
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

      const report = await runDoctor(config, { tailscaleManager: tsMgr, isPortOpenFn: async () => false });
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

  it('reports MeshCentral Remote Desktop doctor diagnostics for valid, warning, invalid, and disabled states', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-doc-mc-'));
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

      const req = createRequire(import.meta.url);
      const mcReq = createRequire(req.resolve('meshcentral/package.json'));
      const forge = mcReq('node-forge');
      const makeCertPem = (
        /** @type {string} */ cn,
        /** @type {string} */ issuerOrg,
        /** @type {string} */ issuerCn,
        /** @type {number} */ daysValid
      ) => {
        const keys = forge.pki.rsa.generateKeyPair(1024);
        const cert = forge.pki.createCertificate();
        cert.publicKey = keys.publicKey;
        cert.serialNumber = '01';
        cert.validity.notBefore = new Date(Date.now() - 60_000);
        cert.validity.notAfter = new Date(Date.now() + daysValid * 86_400_000);
        cert.setSubject([{ name: 'commonName', value: cn }]);
        cert.setIssuer([
          { name: 'organizationName', value: issuerOrg },
          { name: 'commonName', value: issuerCn },
        ]);
        cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: cn }] }]);
        cert.sign(keys.privateKey, forge.md.sha256.create());
        return forge.pki.certificateToPem(cert);
      };

      const webCertFile = path.join(mcDataDir, 'webserver-cert-public.crt');
      await writeFile(webCertFile, makeCertPem('host.tail.ts.net', "Let's Encrypt", 'YE2', 60), 'utf8');

      // 1. Valid config + valid key + installed agent + trusted Tailscale TLS cert -> PASS (and never leaks key)
      const passReport = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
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
        findMeshAgentBinaryFn: async () => 'C:\\Program Files\\Mesh Agent\\MeshAgent.exe',
      });
      const selfCheck = selfReport.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
      assert.equal(selfCheck?.status, 'pass');
      assert.match(String(selfCheck?.detail), /tls=self-signed/);

      // 2. Valid key + missing local agent -> WARN (overall still ok)
      const warnReport = await runDoctor(config, {
        tailscaleManager: tsMgr,
        isPortOpenFn: async () => false,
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

  it('installs and uninstalls hidden-window Windows Startup VBS launcher with CommandLineToArgvW escaping', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-startup-'));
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
  it('exits cleanly on stop when no instance is running and Tailscale CLI is unavailable', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-cli-stop-'));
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

  it('launches --daemon with 0o600 redacted daemon.log and inserts --daemon-child before -- passthrough separator', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-cli-daemon-'));
    const pwPort = await getFreePort();
    const proxyPort = await getFreePort();
    const dashPort = await getFreePort();
    const argvOutFile = path.join(tmpDir, 'pw-argv.json');
    const mockPwScript = path.join(tmpDir, 'mock-daemon-pw.mjs');

    await writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({ services: { desktop: { meshcentral: { enabled: false } } } }, null, 2),
      'utf8'
    );

    await writeFile(
      mockPwScript,
      `import { writeFileSync } from 'node:fs';
import http from 'node:http';
writeFileSync(${JSON.stringify(argvOutFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = http.createServer((_req, res) => res.end('ok'));
server.listen(port, '127.0.0.1');
`,
      'utf8'
    );

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          CLI_SCRIPT,
          'start',
          '--daemon',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--no-agent',
          '--playwright-port',
          String(pwPort),
          '--proxy-port',
          String(proxyPort),
          '--dashboard-port',
          String(dashPort),
          '--data-dir',
          tmpDir,
          '--tailscale-bin',
          path.join(tmpDir, 'nonexistent-tailscale-bin'),
          '--playwright-cmd',
          mockPwScript,
          '--',
          '--daemon',
          '--allowed-origins',
          'https://example.com',
        ],
        { cwd: REPO_ROOT, windowsHide: true, timeout: 15_000 }
      );

      const keyringJson = JSON.parse(await readFile(path.join(tmpDir, 'keys.json'), 'utf8'));
      const token = String(keyringJson.keys[0].secret).trim();
      assert.ok(stdout.includes(`/mcp/${token}`), 'Interactive banner should display local MCP URL');

      const logPath = path.join(tmpDir, 'logs', 'daemon.log');
      const daemonLog = await readFile(logPath, 'utf8');
      assert.equal(daemonLog.includes(token), false, 'daemon.log must never contain raw secret token');
      assert.match(daemonLog, /\/mcp\/\[REDACTED\]/);
      if (process.platform !== 'win32') {
        const logStat = await stat(logPath);
        assert.equal(logStat.mode & 0o777, 0o600);
      }

      const pwArgv = /** @type {string[]} */ (JSON.parse(await readFile(argvOutFile, 'utf8')));
      assert.ok(pwArgv.includes('--daemon'), 'Passthrough --daemon after -- should reach Playwright');
      assert.ok(pwArgv.includes('--allowed-origins'));
    } finally {
      await execFileAsync(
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
        { cwd: REPO_ROOT, windowsHide: true, timeout: 15_000 }
      ).catch(() => {});
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('prints MeshCentral status line in CLI status output when daemon is running', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-cli-status-'));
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
  it('reports warnings/errors for stopped Tailscale and closed ports', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-cov-'));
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

  it('handles open ports and running Tailscale status', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-cov2-'));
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
