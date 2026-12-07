// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  buildPlaywrightArgs,
  isPlaywrightExtensionInstalled,
  PLAYWRIGHT_EXTENSION_ID,
  PlaywrightManager,
} from '../../src/local-browser/playwright-manager.js';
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
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('installs and uninstalls hidden-window Windows Startup VBS launcher with CommandLineToArgvW escaping', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-startup-'));
    try {
      const vbs = buildStartupVbsContent({
        nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
        cliScript: 'C:\\Projects\\local-browser-mcp\\bin\\local-browser-mcp.js',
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
        cliScript: 'C:\\Projects\\local-browser-mcp\\bin\\local-browser-mcp.js',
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
            cliScript: 'C:\\Projects\\local-browser-mcp\\bin\\local-browser-mcp.js',
            extraArgs: ['--no-funnel\r\nMsgBox("pwn")'],
          }),
        /newline or NUL/i
      );

      assert.equal(typeof (await detectWindowsDarkTheme()), 'boolean');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('PlaywrightManager hardening and lifecycle', () => {
  it('treats disabled extension preferences (state: 0) as not installed and blocks unsafe --port / --allowed-hosts args', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-pw-hardening-'));
    try {
      const userDataDir = path.join(tmpDir, 'UserData');
      const profileDir = path.join(userDataDir, 'Default');
      await mkdir(path.join(profileDir, 'Extensions', PLAYWRIGHT_EXTENSION_ID), { recursive: true });
      await writeFile(
        path.join(profileDir, 'Preferences'),
        JSON.stringify({ extensions: { settings: { [PLAYWRIGHT_EXTENSION_ID]: { state: 0 } } } }),
        'utf8'
      );
      assert.equal(await isPlaywrightExtensionInstalled([userDataDir]), false);

      await writeFile(
        path.join(profileDir, 'Preferences'),
        JSON.stringify({ extensions: { settings: { [PLAYWRIGHT_EXTENSION_ID]: { state: 1 } } } }),
        'utf8'
      );
      assert.equal(await isPlaywrightExtensionInstalled([userDataDir]), true);

      const blockedCases = [
        ['--port', '9999'],
        ['--port=9999'],
        ['--allowed-hosts=*,localhost'],
        ['--allowed-hosts', 'localhost, *'],
        ['--allowed-hosts'],
      ];
      for (const extra of blockedCases) {
        assert.throws(
          () =>
            buildPlaywrightArgs({
              port: 8931,
              browserMode: 'isolated',
              profileDir: '',
              headless: true,
              sharedBrowserContext: false,
              playwrightExtraArgs: extra,
            }),
          /forbidden/i,
          `Expected extra args ${JSON.stringify(extra)} to be forbidden`
        );
      }

      const validArgs = buildPlaywrightArgs({
        port: 8931,
        browserMode: 'isolated',
        profileDir: '',
        headless: true,
        sharedBrowserContext: false,
        playwrightExtraArgs: ['--allowed-hosts', 'localhost, example.com'],
      });
      assert.ok(validArgs.includes('--allowed-hosts'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('continues auto-restart exponential backoff retries after a failed restart attempt', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-pw-retry-'));
    const port = await getFreePort();
    const stateCounterFile = path.join(tmpDir, 'count.txt');
    const mockScript = path.join(tmpDir, 'mock-flaky-pw.mjs');
    await writeFile(stateCounterFile, '0', 'utf8');
    await writeFile(
      mockScript,
      `import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
const countFile = ${JSON.stringify(stateCounterFile)};
const run = Number(readFileSync(countFile, 'utf8')) + 1;
writeFileSync(countFile, String(run), 'utf8');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
if (run === 2) {
  process.exit(1);
}
const server = http.createServer((_req, res) => res.end('ok'));
if (run === 1) {
  server.once('connection', () => {
    setTimeout(() => process.exit(1), 30);
  });
}
server.listen(port, '127.0.0.1');
`,
      'utf8'
    );

    const mgr = new PlaywrightManager({
      port,
      browserMode: 'isolated',
      profileDir: path.join(tmpDir, 'profile'),
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 5000,
      playwrightCmd: mockScript,
      playwrightExtraArgs: [],
      autoRestart: true,
    });

    /** @type {number[]} */
    const attempts = [];
    /** @type {string[]} */
    const statuses = [];
    mgr.on('restarting', (/** @type {{ attempt: number }} */ info) => attempts.push(info.attempt));
    mgr.on('state', (/** @type {{ status: string }} */ snap) => statuses.push(snap.status));

    try {
      await mgr.start();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (mgr.getSnapshot().status === 'running' && attempts.length >= 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(attempts, [1, 2]);
      assert.equal(mgr.getSnapshot().status, 'running');
      assert.equal(mgr.getSnapshot().restartCount, 2);
      assert.equal(statuses.includes('stopped'), false);
    } finally {
      await mgr.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts startup wait promptly when stop() is called', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-pw-abort-'));
    const port = await getFreePort();
    const hangScript = path.join(tmpDir, 'mock-hang-pw.mjs');
    await writeFile(hangScript, 'setInterval(() => {}, 10000);\n', 'utf8');

    const mgr = new PlaywrightManager({
      port,
      browserMode: 'isolated',
      profileDir: path.join(tmpDir, 'profile'),
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 25_000,
      playwrightCmd: hangScript,
      playwrightExtraArgs: [],
      autoRestart: false,
    });

    try {
      const startPromise = mgr.start();
      await new Promise((r) => setTimeout(r, 120));
      const t0 = Date.now();
      await mgr.stop();
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 4000, `Expected stop() to abort startup quickly, took ${elapsed}ms`);
      await assert.rejects(() => startPromise, /aborted due to stop request/i);
      assert.equal(mgr.getSnapshot().status, 'stopped');
    } finally {
      await mgr.stop();
      await rm(tmpDir, { recursive: true, force: true });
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
      await rm(tmpDir, { recursive: true, force: true });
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

      const token = (await readFile(path.join(tmpDir, 'token'), 'utf8')).trim();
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
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
