// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { formatHelpText, normalizeFunnelPath, parseConfig, parseDurationMs, parsePort } from '../../src/config.js';
import { buildPlaywrightArgs } from '../../src/playwright-manager.js';

describe('config parsing', () => {
  it('uses safe defaults matching Easy MCP coexistence and extension mode', () => {
    const cfg = parseConfig([], {});
    assert.equal(cfg.command, 'start');
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.playwrightPort, 8931);
    assert.equal(cfg.proxyPort, 8932);
    assert.equal(cfg.dashboardPort, 8933);
    assert.equal(cfg.funnelEnabled, true);
    assert.equal(cfg.funnelHttpsPort, 443);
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
        '8443',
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
    assert.equal(cfg.funnelHttpsPort, 8443);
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
    assert.throws(() => parsePort('70000', 'port'), /Invalid port/);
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

    assert.match(formatHelpText(), /local-browser-mcp/);
  });
});
