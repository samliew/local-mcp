// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  formatHelpText,
  normalizeFunnelPath,
  parseConfig,
  parseDurationMs,
  parsePort,
} from '../../src/shared/config.js';
import {
  buildPlaywrightArgs,
  isPlaywrightExtensionInstalled,
  PLAYWRIGHT_EXTENSION_ID,
  PlaywrightManager,
  quoteWindowsCmdArg,
} from '../../src/local-browser/playwright-manager.js';

describe('config parsing', () => {
  it('uses safe defaults matching Easy MCP coexistence and extension mode', () => {
    const cfg = parseConfig(['--data-dir', path.join(os.tmpdir(), 'lbm-nonexistent-defaults-check')], {});
    assert.equal(cfg.command, 'start');
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.playwrightPort, 8931);
    assert.equal(cfg.proxyPort, 8932);
    assert.equal(cfg.dashboardPort, 8933);
    assert.equal(cfg.funnelEnabled, true);
    assert.equal(cfg.funnelHttpsPort, 8443);
    assert.equal(cfg.funnelPath, '/browser');
    assert.equal(cfg.browserMode, 'extension');
    assert.equal(cfg.idleTimeoutMs, 30 * 60_000);
    assert.equal(cfg.rateLimitMaxFailures, 20);
  });

  it('parses CLI flags, subcommands, --data-dir, and pass-through args after --', () => {
    const cfg = parseConfig(
      [
        'start',
        '--no-funnel',
        '--funnel-port',
        '10000',
        '--funnel-path',
        '/',
        '--isolated',
        '--headless',
        '--shared-browser-context',
        '--idle-timeout',
        '15m',
        '--data-dir',
        './tmp-data',
        '--',
        '--allowed-origins',
        'https://example.com',
      ],
      {}
    );
    assert.equal(cfg.funnelEnabled, false);
    assert.equal(cfg.funnelHttpsPort, 10000);
    assert.equal(cfg.funnelPath, '');
    assert.equal(cfg.browserMode, 'isolated');
    assert.equal(cfg.headless, true);
    assert.equal(cfg.sharedBrowserContext, true);
    assert.equal(cfg.idleTimeoutMs, 15 * 60_000);
    assert.equal(cfg.tokenFile, path.join(path.resolve('./tmp-data'), 'token'));
    assert.deepEqual(cfg.playwrightExtraArgs, ['--allowed-origins', 'https://example.com']);
  });

  it('rejects invalid funnel ports, duplicate ports, and path traversal', () => {
    assert.throws(() => parseConfig(['--funnel-port', '9000'], {}), /443, 8443, or 10000/);
    assert.throws(
      () => parseConfig(['--playwright-port', '8932', '--proxy-port', '8932'], {}),
      /Ports must be distinct/
    );
    assert.throws(() => normalizeFunnelPath('/browser/../admin'), /Invalid --funnel-path/);
    assert.throws(() => normalizeFunnelPath('/browser//evil'), /Invalid --funnel-path/);
    assert.throws(() => parsePort('70000', 'port'), /Invalid port/);
  });

  it('validates approval-timeout range and LBM_VERTEX_LOCATION host injection rejection', () => {
    assert.throws(() => parseConfig(['--approval-timeout', '4999ms'], {}), /5000-600000ms/);
    assert.throws(() => parseConfig(['--approval-timeout', '600001ms'], {}), /5000-600000ms/);
    assert.equal(parseConfig(['--approval-timeout', '5000ms'], {}).approvalTimeoutMs, 5000);
    assert.throws(() => parseConfig([], { LBM_VERTEX_LOCATION: 'evil.com/x#' }), Error);
    assert.equal(parseConfig([], { LBM_VERTEX_LOCATION: 'us-east1' }).agentVertexLocation, 'us-east1');
  });

  it('parses human durations and 0/off disables', () => {
    assert.equal(parseDurationMs('0'), 0);
    assert.equal(parseDurationMs('off'), 0);
    assert.equal(parseDurationMs('45s'), 45_000);
    assert.equal(parseDurationMs('10m'), 600_000);
    assert.equal(parseDurationMs('2h'), 7_200_000);
    assert.equal(parseDurationMs('5'), 300_000);
    assert.throws(() => parseDurationMs('abc'), /Invalid duration/);
  });

  it('builds safe Playwright args and blocks --host and --allowed-hosts "*" overrides', () => {
    const extArgs = buildPlaywrightArgs({
      port: 8931,
      browserMode: 'extension',
      profileDir: '/tmp/p',
      headless: false,
      sharedBrowserContext: true,
      playwrightExtraArgs: ['--allowed-origins', 'https://example.com'],
    });
    assert.deepEqual(extArgs, [
      '--port',
      '8931',
      '--host',
      '127.0.0.1',
      '--extension',
      '--shared-browser-context',
      '--allowed-origins',
      'https://example.com',
    ]);

    const fullArgs = buildPlaywrightArgs({
      port: 8931,
      browserMode: 'profile',
      profileDir: '/tmp/p',
      headless: false,
      sharedBrowserContext: true,
      playwrightExtraArgs: [],
      playwrightIgnoreRoots: true,
      playwrightOutputDir: '/tmp/out',
      playwrightNavigationTimeoutMs: 30000,
      playwrightActionTimeoutMs: 5000,
      playwrightSettleTimeoutMs: 250,
      playwrightCaps: 'vision,pdf',
      playwrightViewportSize: '1280x800',
      playwrightConsoleLevel: 'warning',
      playwrightRedactUrlParams: 'access_token,code',
      playwrightBlockServiceWorkers: true,
    });
    assert.ok(fullArgs.includes('--ignore-roots'));
    assert.ok(fullArgs.includes('--output-dir'));
    assert.ok(fullArgs.includes('--timeout-navigation'));
    assert.ok(fullArgs.includes('--timeout-settle'));
    assert.ok(fullArgs.includes('--caps'));
    assert.ok(fullArgs.includes('--viewport-size'));
    assert.ok(fullArgs.includes('--console-level'));
    assert.ok(fullArgs.includes('--redact-url-params'));
    assert.ok(fullArgs.includes('--block-service-workers'));

    const extBgArgs = buildPlaywrightArgs({
      port: 8931,
      browserMode: 'extension',
      profileDir: '/tmp/p',
      headless: false,
      sharedBrowserContext: false,
      playwrightExtraArgs: [],
      playwrightBackground: true,
      playwrightNoTabGroup: true,
    });
    assert.ok(extBgArgs.includes('--background'));
    assert.ok(extBgArgs.includes('--no-tab-group'));

    assert.throws(
      () =>
        buildPlaywrightArgs({
          port: 8931,
          browserMode: 'extension',
          profileDir: '/tmp/p',
          headless: false,
          sharedBrowserContext: false,
          playwrightExtraArgs: ['--host', '0.0.0.0'],
        }),
      /loopback 127\.0\.0\.1 is mandatory/
    );

    assert.throws(
      () =>
        buildPlaywrightArgs({
          port: 8931,
          browserMode: 'extension',
          profileDir: '/tmp/p',
          headless: false,
          sharedBrowserContext: false,
          playwrightExtraArgs: ['--allowed-hosts', '*'],
        }),
      /forbidden/
    );

    assert.match(formatHelpText(), /local-mcp/);

    // Validate LBM_BROWSER_MODE and minimum rate-limit windows
    assert.equal(parseConfig([], { LBM_BROWSER_MODE: 'isolated' }).browserMode, 'isolated');
    assert.throws(() => parseConfig([], { LBM_BROWSER_MODE: 'invalid' }), /LBM_BROWSER_MODE/);
    assert.throws(() => parseConfig(['--rate-limit-window', '0'], {}), /at least 1000ms/);
    assert.throws(() => parseConfig(['--rate-limit-lockout', '500ms'], {}), /at least 1000ms/);

    // Windows cmd quoting hardens against % expansion and newlines
    assert.equal(quoteWindowsCmdArg('C:\\Users\\Sam Liew\\dir'), '"C:\\Users\\Sam Liew\\dir"');
    assert.equal(quoteWindowsCmdArg('%USERPROFILE%\\a'), '"%%USERPROFILE%%\\a"');
    assert.throws(() => quoteWindowsCmdArg('foo\nbar'), /newline/);
  });

  it('PlaywrightManager fails fast when target loopback port is already occupied', async () => {
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = blocker.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const mgr = new PlaywrightManager({
        port: addr.port,
        browserMode: 'isolated',
        profileDir: '/tmp/unused',
        headless: true,
        sharedBrowserContext: false,
        startupTimeoutMs: 2000,
        playwrightCmd: 'nonexistent.js',
        playwrightExtraArgs: [],
      });
      await assert.rejects(() => mgr.start(), /already in use/);
      assert.equal(mgr.getSnapshot().status, 'crashed');
    } finally {
      await new Promise((resolve) => blocker.close(() => resolve(undefined)));
    }
  });

  it('detects Playwright Extension presence and falls back to managed profile mode when absent', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-ext-detect-'));
    try {
      const userDataDir = path.join(tmpDir, 'ChromeUserData');
      const defaultProfile = path.join(userDataDir, 'Default');
      await mkdir(defaultProfile, { recursive: true });
      assert.equal(await isPlaywrightExtensionInstalled([userDataDir]), false);

      await writeFile(
        path.join(defaultProfile, 'Preferences'),
        JSON.stringify({ extensions: { settings: { [PLAYWRIGHT_EXTENSION_ID]: { state: 1 } } } }),
        'utf8'
      );
      assert.equal(await isPlaywrightExtensionInstalled([userDataDir]), true);

      const mockScript = path.join(tmpDir, 'mock-pw.mjs');
      await writeFile(
        mockScript,
        `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const s = http.createServer((_req, res) => { res.end('ok'); });
s.listen(port, '127.0.0.1');
`,
        'utf8'
      );

      const mgr = new PlaywrightManager({
        port: 18991,
        browserMode: 'extension',
        profileDir: path.join(tmpDir, 'managed-profile'),
        headless: true,
        sharedBrowserContext: false,
        startupTimeoutMs: 5000,
        playwrightCmd: mockScript,
        playwrightExtraArgs: [],
        detectExtensionFn: async () => false,
      });
      await mgr.start();
      try {
        assert.equal(mgr.getSnapshot().browserMode, 'profile');
        assert.ok(mgr.getSnapshot().logs.some((l) => l.text.includes('launching managed browser window')));

        /** @type {string[]} */
        const seenMethods = [];
        const warmed = await mgr.warmupProfile({
          force: true,
          fetchFn: async (_url, init) => {
            const method = init?.method || 'POST';
            if (method === 'DELETE') {
              seenMethods.push('DELETE');
              return new Response('', { status: 200 });
            }
            const parsed = JSON.parse(String(init?.body || '{}'));
            seenMethods.push(parsed.method);
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? null, result: {} }), {
              status: 200,
              headers: { 'content-type': 'application/json', 'mcp-session-id': 'warm-1' },
            });
          },
        });
        assert.equal(warmed, true);
        assert.deepEqual(seenMethods, ['initialize', 'notifications/initialized', 'tools/call', 'DELETE']);
      } finally {
        await mgr.stop();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
