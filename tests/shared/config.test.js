// @ts-check
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { formatHelpText, parseConfig, parseDurationMs, parsePort } from '../../src/shared/config.js';
import { buildPlaywrightArgs, buildPlaywrightEnv } from '../../src/local-browser/playwright-manager.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('config parsing', () => {
  it('uses safe defaults matching unified Local MCP gateway and extension mode', () => {
    const cfg = parseConfig(['--data-dir', path.join(os.tmpdir(), 'lbm-nonexistent-defaults-check')], {});
    assert.equal(cfg.command, 'start');
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.playwrightPort, 8931);
    assert.equal(cfg.proxyPort, 8932);
    assert.equal(cfg.dashboardPort, 8933);
    assert.equal(cfg.funnelEnabled, true);
    assert.equal(cfg.browserMode, 'extension');
    assert.equal(cfg.rateLimitMaxFailures, 20);
  });

  it('parses CLI flags, subcommands, --data-dir, and pass-through args after --', () => {
    const cfg = parseConfig(
      [
        'start',
        '--no-funnel',
        '--isolated',
        '--headless',
        '--shared-browser-context',
        '--data-dir',
        './tmp-data',
        '--',
        '--allowed-origins',
        'https://example.com',
      ],
      {}
    );
    assert.equal(cfg.funnelEnabled, false);
    assert.equal(cfg.browserMode, 'isolated');
    assert.equal(cfg.headless, true);
    assert.equal(cfg.sharedBrowserContext, true);
    assert.equal(cfg.keysFile, path.join(path.resolve('./tmp-data'), 'keys.json'));
    assert.equal(cfg.recipesFile, path.join(path.resolve('./tmp-data'), 'browser-recipes.json'));
    assert.deepEqual(cfg.playwrightExtraArgs, ['--allowed-origins', 'https://example.com']);
  });

  it('rejects duplicate ports and invalid ports', () => {
    assert.throws(
      () => parseConfig(['--playwright-port', '8932', '--proxy-port', '8932'], {}),
      /Ports must be distinct/
    );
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
      playwrightExtraArgs: ['--console-level', 'info'],
    });
    assert.deepEqual(extArgs, [
      '--port',
      '8931',
      '--host',
      '127.0.0.1',
      '--extension',
      '--shared-browser-context',
      '--console-level',
      'info',
    ]);
    assert.throws(
      () =>
        buildPlaywrightArgs({
          port: 8931,
          browserMode: 'extension',
          profileDir: '/tmp/p',
          headless: false,
          sharedBrowserContext: true,
          playwrightExtraArgs: ['--allowed-origins', 'https://example.com'],
        }),
      /forbidden for security confinement/
    );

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

    // Validate LBM_BROWSER_MODE, LOCAL_MCP_* aliases, and minimum rate-limit windows
    assert.equal(parseConfig([], { LBM_BROWSER_MODE: 'isolated' }).browserMode, 'isolated');
    assert.equal(parseConfig([], { LOCAL_MCP_PROXY_PORT: '9932' }).proxyPort, 9932);
    assert.throws(() => parseConfig([], { LBM_BROWSER_MODE: 'invalid' }), /LBM_BROWSER_MODE/);
    assert.throws(() => parseConfig(['--rate-limit-window', '0'], {}), /at least 1000ms/);
    assert.throws(() => parseConfig(['--rate-limit-lockout', '500ms'], {}), /at least 1000ms/);

    // Validate buildPlaywrightEnv uses a strict allowlist and injects/clears PLAYWRIGHT_MCP_EXTENSION_TOKEN
    assert.deepEqual(buildPlaywrightEnv('', { PATH: '/usr/bin', FOO: 'bar', OPENAI_API_KEY: 'sk-1' }), {
      PATH: '/usr/bin',
    });
    assert.deepEqual(buildPlaywrightEnv('  tok-123  ', { PATH: '/usr/bin', FOO: 'bar' }), {
      PATH: '/usr/bin',
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'tok-123',
    });
    assert.deepEqual(buildPlaywrightEnv('', { PATH: '/usr/bin', FOO: 'bar', PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'old' }), {
      PATH: '/usr/bin',
    });
  });

  it('restores persisted dashboardLanEnabled and dashboardLanAllowlist from config.json', async (t) => {
    const tmpDir = await createTempDir('lbm-cfg-lan-', t);
    try {
      await writeFile(
        path.join(tmpDir, 'config.json'),
        JSON.stringify({
          dashboardLanEnabled: true,
          dashboardLanAllowlist: '192.168.4.0/24, 10.0.0.5',
        }),
        'utf8'
      );
      const cfg = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(cfg.dashboardLanEnabled, true);
      assert.equal(cfg.dashboardLanAllowlist, '192.168.4.0/24, 10.0.0.5');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('restores persisted webhooks config (including target secrets) from config.json', async (t) => {
    const tmpDir = await createTempDir('lbm-cfg-webhooks-', t);
    try {
      const hookUrl = ['https:', '//', 'ntfy.example.test/lmcp-topic'].join('');
      await writeFile(
        path.join(tmpDir, 'config.json'),
        JSON.stringify({
          webhooks: {
            enabled: true,
            events: ['approval_requested', 'job_completed'],
            targets: [{ id: 'wh_persist', type: 'ntfy', url: hookUrl, secret: 'tok_persisted', enabled: true }],
          },
        }),
        'utf8'
      );
      const cfg = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(cfg.webhooks?.enabled, true);
      assert.deepEqual(cfg.webhooks?.events, ['approval_requested', 'job_completed']);
      assert.equal(cfg.webhooks?.targets.length, 1);
      assert.equal(cfg.webhooks?.targets[0].id, 'wh_persist');
      assert.equal(cfg.webhooks?.targets[0].url, hookUrl);
      assert.equal(cfg.webhooks?.targets[0].secret, 'tok_persisted');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
