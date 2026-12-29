// @ts-check
import fs from 'node:fs';
// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { resolvePageSetupDismissed, SettingsStore, VALID_VERTEX_LOCATION_RE } from '../../src/shared/settings-store.js';

describe('SettingsStore and config.json precedence', () => {
  it('persists settings atomically and applies CLI > env > config.json > defaults precedence', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-settings-'));
    try {
      const configFile = path.join(tmpDir, 'config.json');
      const store = new SettingsStore(configFile);
      await store.update({
        readOnlyMode: true,
        blockedDomains: ['*.bank.com', '1password.com'],
        trayEnabled: false,
      });

      const reloaded = new SettingsStore(configFile);
      const loaded = await reloaded.load();
      assert.equal(loaded.readOnlyMode, true);
      assert.deepEqual(loaded.blockedDomains, ['*.bank.com', '1password.com']);
      assert.equal(loaded.trayEnabled, false);

      // parseConfig picks up config.json
      const fromFile = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(fromFile.readOnlyMode, true);
      assert.equal(fromFile.trayEnabled, false);

      // env overrides config.json
      const fromEnv = parseConfig(['--data-dir', tmpDir], { LBM_READ_ONLY: '0', LBM_TRAY: '1' });
      assert.equal(fromEnv.readOnlyMode, false);
      assert.equal(fromEnv.trayEnabled, true);

      // CLI overrides env and config.json
      const fromCli = parseConfig(['--data-dir', tmpDir, '--read-only', '--no-tray'], {
        LBM_READ_ONLY: '0',
        LBM_TRAY: '1',
      });
      assert.equal(fromCli.readOnlyMode, true);
      assert.equal(fromCli.trayEnabled, false);

      // Agent settings & per-provider disabled list persistence + precedence
      await store.update({
        agentEnabled: true,
        agentProvider: 'ollama',
        agentMaxSteps: 10,
        agentDisabledProviders: ['lmstudio', 'openai', 'invalid_ignored'],
        agentLocalModels: { lmstudio: 'gemma-4-31b', ollama: 'qwen2.5:14b', unknown_runner: 'nope' },
        agentLocalFallbackOrder: ['ollama', 'lmstudio', 'invalid_runner'],
        agentCustomLocalUrl: 'http://127.0.0.1:9000/v1/',
      });
      const reloadedAgent = await new SettingsStore(configFile).load();
      assert.equal(reloadedAgent.agentProvider, 'ollama');
      assert.equal(reloadedAgent.agentMaxSteps, 10);
      assert.deepEqual(reloadedAgent.agentDisabledProviders, ['lmstudio', 'openai']);
      assert.deepEqual(reloadedAgent.agentLocalModels, { lmstudio: 'gemma-4-31b', ollama: 'qwen2.5:14b' });
      assert.deepEqual(reloadedAgent.agentLocalFallbackOrder, ['ollama', 'lmstudio']);
      assert.equal(reloadedAgent.agentCustomLocalUrl, 'http://127.0.0.1:9000/v1');

      // Clearing a per-runner model reverts it to Auto
      await store.update({ agentLocalModels: { lmstudio: '' } });
      assert.deepEqual((await new SettingsStore(configFile).load()).agentLocalModels, { ollama: 'qwen2.5:14b' });

      const agentCli = parseConfig(
        ['--data-dir', tmpDir, '--no-agent', '--agent-provider', 'lmstudio', '--agent-max-steps', '7'],
        {
          LBM_AGENT_ENABLED: '1',
          LBM_AGENT_PROVIDER: 'ollama',
        }
      );
      assert.equal(agentCli.agentEnabled, false);
      assert.equal(agentCli.agentProvider, 'lmstudio');
      assert.equal(agentCli.agentMaxSteps, 7);

      // Dashboard layout, collapsible sections & setup guide persistence
      await store.update({
        dashboardCollapsedSections: { 'sec-logs': false, 'sec-audit': true },
        dashboardSetupDismissed: true,
        dashboardSetupDismissedPages: { shared: false, terminal: true, invalid_page: true },
        dashboardSetupSteps: { install_extension: 'done', verify_funnel: 'skipped' },
      });
      const reloadedDash = await new SettingsStore(configFile).load();
      assert.deepEqual(reloadedDash.dashboardCollapsedSections, { 'sec-logs': false, 'sec-audit': true });
      assert.equal(reloadedDash.dashboardSetupDismissed, true);
      assert.deepEqual(reloadedDash.dashboardSetupDismissedPages, { shared: false, terminal: true });
      assert.equal(resolvePageSetupDismissed(reloadedDash, 'shared'), false);
      assert.equal(resolvePageSetupDismissed(reloadedDash, 'terminal'), true);
      assert.equal(resolvePageSetupDismissed(reloadedDash, 'browser'), true);
      assert.deepEqual(reloadedDash.dashboardSetupSteps, {
        install_extension: 'done',
        verify_funnel: 'skipped',
      });

      const dashConfig = parseConfig(['--data-dir', tmpDir], {});
      assert.deepEqual(dashConfig.dashboardCollapsedSections, { 'sec-logs': false, 'sec-audit': true });
      assert.equal(dashConfig.dashboardSetupDismissed, true);
      assert.deepEqual(dashConfig.dashboardSetupDismissedPages, { shared: false, terminal: true });
      assert.deepEqual(dashConfig.dashboardSetupSteps, {
        install_extension: 'done',
        verify_funnel: 'skipped',
      });

      // agentSecrets merge semantics, getPublic() redaction, and exportSettings()
      await store.update({
        agentSecrets: {
          openai: 'sk-openai-1234567890',
          openrouter: 'sk-or-abcdef123456',
          invalid_provider: 'ignored',
        },
      });
      await store.update({
        agentSecrets: {
          anthropic: 'sk-ant-9876543210',
          openrouter: '',
        },
      });
      const reloadedSecrets = await new SettingsStore(configFile).load();
      assert.deepEqual(reloadedSecrets.agentSecrets, {
        openai: 'sk-openai-1234567890',
        anthropic: 'sk-ant-9876543210',
      });
      const pub = store.getPublic();
      assert.equal('agentSecrets' in pub, false);
      assert.equal('agentSecrets' in store.exportSettings(false), false);
      assert.deepEqual(/** @type {any} */ (store.exportSettings(true)).agentSecrets, {
        openai: 'sk-openai-1234567890',
        anthropic: 'sk-ant-9876543210',
      });

      // humanizeMode defaults to 'careful' and validates allowed enum values
      assert.equal(store.get().humanizeMode, 'careful');
      await store.update({ humanizeMode: 'default' });
      assert.equal(store.get().humanizeMode, 'default');
      await store.update({ humanizeMode: /** @type {any} */ ('invalid_mode') });
      assert.equal(store.get().humanizeMode, 'default');
      await store.update({ humanizeMode: 'off' });
      assert.equal(store.get().humanizeMode, 'off');

      // agentVertexLocation validates against VALID_VERTEX_LOCATION_RE and normalizes case
      assert.equal(VALID_VERTEX_LOCATION_RE.test('global'), true);
      assert.equal(VALID_VERTEX_LOCATION_RE.test('us-central1'), true);
      assert.equal(VALID_VERTEX_LOCATION_RE.test('europe-west4'), true);
      assert.equal(VALID_VERTEX_LOCATION_RE.test('us-central1/../evil'), false);

      await store.update({ agentVertexLocation: '  EUROPE-WEST4  ' });
      assert.equal(store.get().agentVertexLocation, 'europe-west4');
      await store.update({ agentVertexLocation: 'invalid/location' });
      assert.equal(store.get().agentVertexLocation, 'europe-west4');
      await store.update({ agentVertexLocation: 'global' });
      assert.equal(store.get().agentVertexLocation, 'global');

      await store.update({
        services: {
          ...store.get().services,
          browser: {
            ...store.get().services.browser,
            taskAgent: {
              ...store.get().services.browser.taskAgent,
              enabled: false,
              maxSteps: 22,
              localFallbackOrder: ['lmstudio', 'ollama'],
            },
          },
        },
      });
      const reloadedTaskAgent = await new SettingsStore(configFile).load();
      assert.equal(reloadedTaskAgent.services.browser.taskAgent.enabled, false);
      assert.equal(reloadedTaskAgent.services.browser.taskAgent.maxSteps, 22);
      assert.deepEqual(reloadedTaskAgent.services.browser.taskAgent.localFallbackOrder, ['lmstudio', 'ollama']);
      assert.equal(reloadedTaskAgent.agentEnabled, false);
      assert.equal(reloadedTaskAgent.agentMaxSteps, 22);

      // config.js rejects invalid LBM_VERTEX_LOCATION and out-of-range --approval-timeout
      assert.equal(
        parseConfig(['--data-dir', tmpDir], { LBM_VERTEX_LOCATION: '  US-East4 ' }).agentVertexLocation,
        'us-east4'
      );
      assert.throws(
        () => parseConfig(['--data-dir', tmpDir], { LBM_VERTEX_LOCATION: 'bad/loc' }),
        /LBM_VERTEX_LOCATION/
      );
      assert.throws(() => parseConfig(['--data-dir', tmpDir], { LBM_VERTEX_LOCATION: '' }), /LBM_VERTEX_LOCATION/);
      assert.equal(parseConfig(['--data-dir', tmpDir, '--approval-timeout', '5s'], {}).approvalTimeoutMs, 5_000);
      assert.equal(parseConfig(['--data-dir', tmpDir, '--approval-timeout', '10m'], {}).approvalTimeoutMs, 600_000);
      assert.throws(() => parseConfig(['--data-dir', tmpDir, '--approval-timeout', '4s'], {}), /--approval-timeout/);
      assert.throws(() => parseConfig(['--data-dir', tmpDir, '--approval-timeout', '11m'], {}), /--approval-timeout/);

      // playwrightExtensionToken persists, rejects control chars, and is redacted from getPublic()
      assert.equal(store.getPublic().playwrightExtensionTokenConfigured, false);
      assert.equal('playwrightExtensionToken' in store.getPublic(), false);
      await store.update({ playwrightExtensionToken: '  ext-tok-abc123  ' });
      assert.equal(store.get().playwrightExtensionToken, 'ext-tok-abc123');
      assert.equal(store.getPublic().playwrightExtensionTokenConfigured, true);
      assert.equal('playwrightExtensionToken' in store.getPublic(), false);
      assert.equal(/** @type {any} */ (store.exportSettings(true)).playwrightExtensionToken, 'ext-tok-abc123');
      assert.equal('playwrightExtensionToken' in store.exportSettings(false), false);
      await store.update({ playwrightExtensionToken: 'bad\ntoken' });
      assert.equal(store.get().playwrightExtensionToken, 'ext-tok-abc123');
      await store.update({ playwrightExtensionToken: '' });
      assert.equal(store.get().playwrightExtensionToken, '');
      assert.equal(store.getPublic().playwrightExtensionTokenConfigured, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('SettingsStore P0 zero-clone hot reads', () => {
  it('getReadOnly() returns a deeply frozen snapshot and getPublic() caches until update()', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-settings-p0-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new SettingsStore(path.join(dir, 'settings.json'));
    store.load();

    const ro1 = store.getReadOnly();
    const ro2 = store.getReadOnly();
    assert.strictEqual(ro1, ro2, 'getReadOnly() should return cached frozen snapshot');
    assert.ok(Object.isFrozen(ro1));
    assert.ok(Object.isFrozen(ro1.services));
    assert.throws(() => {
      /** @type {any} */ (ro1).readOnlyMode = true;
    }, TypeError);

    const pub1 = store.getPublic();
    const pub2 = store.getPublic();
    assert.deepEqual(pub1, pub2);
    assert.strictEqual(pub1, pub2, 'getPublic() returns cached redacted view');

    await store.update({ readOnlyMode: true });
    const ro3 = store.getReadOnly();
    assert.notStrictEqual(ro3, ro1, 'update() invalidates frozen snapshot');
    assert.equal(ro3.readOnlyMode, true);
    assert.equal(store.getPublic().readOnlyMode, true);
  });
});
