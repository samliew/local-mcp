// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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

      const report = await runDoctor(config, { tailscaleManager: tsMgr });
      assert.equal(report.ok, true);
      const formatted = formatDoctorReport(report);
      assert.match(formatted, /\[PASS\] Node\.js runtime/);
      assert.match(formatted, /\[PASS\] sharp screenshot optimizer/);
      assert.match(formatted, /Disabled by configuration/);
      assert.match(formatted, /Overall: READY/);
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
    const dashPort = await getFreePort();
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          CLI_SCRIPT,
          'stop',
          '--data-dir',
          tmpDir,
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
          '--dashboard-port',
          String(dashPort),
          '--tailscale-bin',
          path.join(tmpDir, 'nonexistent-tailscale-bin'),
        ],
        { cwd: REPO_ROOT, windowsHide: true }
      ).catch(() => {});
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });
});
