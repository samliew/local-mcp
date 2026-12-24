// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { parseConfig } from '../../src/shared/config.js';

describe('config.js CLI flags and validation edge cases', () => {
  it('parses init, client-config, update, tunnel, and lifecycle flags', async (t) => {
    const dataDir = await createTempDir('lmcp-cfg-flags-', t);
    const cfg = parseConfig(
      [
        'start',
        '--data-dir',
        dataDir,
        '--yes',
        '--reset',
        '--write',
        '--reveal',
        '--force',
        '--global',
        '--service',
        'folder',
        '--path',
        '/tmp/custom.json',
        '--update-check',
        '--target-version',
        '2.1.0',
        '--force-clean',
        '--funnel',
        '--tunnel-health-interval',
        '30',
        '--no-tunnel-health-check',
        '--enable-openapi',
        '--tui',
        '--pick-folder',
        '--extension',
        '--allow-remote-cdp',
        '--headless',
        '--shared-browser-context',
        '--no-read-only',
        '--no-ssrf-block',
        '--block-domain',
        'Evil.Example',
        '--block-domain',
        'evil.example',
        '--allow-domain',
        'Good.Example',
        '--allow-domain',
        'good.example',
        '--require-approval',
        '--approval-timeout',
        '30s',
        '--no-auto-restart',
        '--no-screenshot-optimize',
        '--screenshot-format',
        'webp',
        '--screenshot-max-width',
        '1280',
        '--screenshot-quality',
        '82',
        '--no-session-recovery',
        '--tray',
        '--notify',
        '--open',
        '--agent',
        '--agent-provider',
        'openai',
        '--agent-model',
        'gpt-4.1-mini',
        '--agent-max-steps',
        '12',
        '--agent-local-url',
        'http://127.0.0.1:11434/',
        '--daemon',
        '--daemon-child',
        '--rate-limit-max',
        '9',
        '--rate-limit-window',
        '30s',
        '--rate-limit-lockout',
        '60s',
        '--tailscale-bin',
        '/usr/bin/tailscale',
      ],
      {}
    );

    assert.equal(cfg.initYes, true);
    assert.equal(cfg.initReset, true);
    assert.equal(cfg.clientConfigWrite, true);
    assert.equal(cfg.clientConfigReveal, true);
    assert.equal(cfg.clientConfigForce, true);
    assert.equal(cfg.clientConfigGlobal, true);
    assert.equal(cfg.clientConfigService, 'folder');
    assert.equal(cfg.clientConfigPath, '/tmp/custom.json');
    assert.equal(cfg.updateCheckEnabled, true);
    assert.equal(cfg.updateTargetVersion, '2.1.0');
    assert.equal(cfg.updateForceClean, true);
    assert.equal(cfg.funnelEnabled, true);
    assert.equal(cfg.tunnelHealthIntervalMs, 0);
    assert.equal(cfg.enableOpenApi, true);
    assert.equal(cfg.tui, true);
    assert.equal(cfg.pickFolder, true);
    assert.equal(cfg.browserMode, 'extension');
    assert.equal(cfg.allowRemoteCdp, true);
    assert.equal(cfg.headless, true);
    assert.equal(cfg.sharedBrowserContext, true);
    assert.equal(cfg.readOnlyMode, false);
    assert.equal(cfg.blockInternalUrls, false);
    assert.deepEqual(cfg.blockedDomains, ['evil.example']);
    assert.deepEqual(cfg.allowedDomains, ['good.example']);
    assert.equal(cfg.approvalEnabled, true);
    assert.equal(cfg.approvalTimeoutMs, 30_000);
    assert.equal(cfg.autoRestartPlaywright, false);
    assert.equal(cfg.screenshotOptimize, false);
    assert.equal(cfg.screenshotFormat, 'webp');
    assert.equal(cfg.screenshotMaxWidth, 1280);
    assert.equal(cfg.screenshotQuality, 82);
    assert.equal(cfg.sessionRecovery, false);
    assert.equal(cfg.trayEnabled, true);
    assert.equal(cfg.notifyEnabled, true);
    assert.equal(cfg.autoOpenDashboard, true);
    assert.equal(cfg.agentEnabled, true);
    assert.equal(cfg.agentProvider, 'openai');
    assert.equal(cfg.agentModel, 'gpt-4.1-mini');
    assert.equal(cfg.agentMaxSteps, 12);
    assert.equal(cfg.agentCustomLocalUrl, 'http://127.0.0.1:11434');
    assert.equal(cfg.daemon, true);
    assert.equal(cfg.daemonChild, true);
    assert.equal(cfg.rateLimitMaxFailures, 9);
    assert.equal(cfg.rateLimitWindowMs, 30_000);
    assert.equal(cfg.rateLimitLockoutMs, 60_000);
    assert.equal(cfg.tailscaleBin, '/usr/bin/tailscale');
  });

  it('preserves custom --profile dir when --browser follows and toggles --no-open / --no-agent', async (t) => {
    const dataDir = await createTempDir('lmcp-cfg-prof-', t);
    const customDir = path.join(dataDir, 'custom-prof');
    const cfg = parseConfig(
      ['start', '--data-dir', dataDir, '--profile', customDir, '--browser', 'firefox', '--no-open', '--no-agent'],
      {}
    );
    assert.equal(cfg.browserMode, 'profile');
    assert.equal(cfg.browserEngine, 'firefox');
    assert.equal(cfg.profileDir, customDir);
    assert.equal(cfg.autoOpenDashboard, false);
    assert.equal(cfg.agentEnabled, false);

    const cdp = parseConfig(['start', '--data-dir', dataDir, '--cdp', 'http://127.0.0.1:9222'], {});
    assert.equal(cdp.browserMode, 'cdp');
    assert.equal(cdp.cdpEndpoint, 'http://127.0.0.1:9222');

    const isolated = parseConfig(['start', '--data-dir', dataDir, '--isolated'], {});
    assert.equal(isolated.browserMode, 'isolated');
  });

  it('throws clear errors on invalid flags, missing values, bad ranges, and duplicate ports', async (t) => {
    const dataDir = await createTempDir('lmcp-cfg-err-', t);
    const base = ['start', '--data-dir', dataDir];

    assert.throws(() => parseConfig([...base, '--service'], {}), /Missing value/);
    assert.throws(() => parseConfig([...base, '--tunnel-health-interval', 'abc'], {}), /non-negative/);
    assert.throws(() => parseConfig([...base, '--browser', 'netscape'], {}), /Invalid --browser/);
    assert.throws(() => parseConfig([...base, '--approval-timeout', '1s'], {}), /Invalid --approval-timeout/);
    assert.throws(() => parseConfig([...base, '--screenshot-format', 'bmp'], {}), /Invalid --screenshot-format/);
    assert.throws(() => parseConfig([...base, '--screenshot-max-width', '100'], {}), /320 and 4096/);
    assert.throws(() => parseConfig([...base, '--screenshot-quality', '10'], {}), /20 and 100/);
    assert.throws(() => parseConfig([...base, '--agent-provider', 'badprov'], {}), /Invalid --agent-provider/);
    assert.throws(() => parseConfig([...base, '--agent-max-steps', '99'], {}), /1 and 30/);
    assert.throws(() => parseConfig([...base, '--agent-local-url', 'not-a-url'], {}), /Invalid --agent-local-url/);
    assert.throws(() => parseConfig([...base, '--agent-local-url', 'ftp://127.0.0.1'], {}), /http:\/\/ or https:\/\//);
    assert.throws(() => parseConfig([...base, '--rate-limit-max', '0'], {}), /positive integer/);
    assert.throws(() => parseConfig([...base, '--rate-limit-window', '500ms'], {}), /at least 1000ms/);
    assert.throws(() => parseConfig([...base, '--rate-limit-lockout', '500ms'], {}), /at least 1000ms/);
    assert.throws(() => parseConfig([...base, '--unknown-flag'], {}), /Unknown option/);
    assert.throws(
      () => parseConfig([...base, '--playwright-port', '9100', '--proxy-port', '9100'], {}),
      /Ports must be distinct/
    );
  });
});
