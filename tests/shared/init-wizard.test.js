// @ts-check
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildInitSettingsPatch, detectEnvironment, runInitWizard } from '../../src/shared/init-wizard.js';

describe('CLI Onboarding Wizard (local-mcp init)', () => {
  it('detects local tools and sidecars via injectable probes', async () => {
    const env = await detectEnvironment({
      meshcentralDir: '/tmp/mc',
      mdmBinDir: '/tmp/mdm',
      probeCmd: async (cmd) => cmd === 'tailscale',
      probeUrl: async (url) => url.includes('11434'),
      existsFn: (p) => p.includes('meshcentral'),
    });
    assert.equal(env.tailscaleAvailable, true);
    assert.equal(env.cloudflaredAvailable, false);
    assert.equal(env.ollamaRunning, true);
    assert.equal(env.lmStudioRunning, false);
    assert.equal(env.meshcentralInstalled, true);
    assert.equal(env.mdmInstalled, false);
  });

  it('builds settings patch preserving existing service fields unless reset is true', () => {
    const safeDir = path.join(os.tmpdir(), 'lmcp-init-safe-mount');
    const patch = buildInitSettingsPatch({
      enabledServices: ['browser', 'folder', 'db'],
      mountPaths: [safeDir],
      readOnlyMode: true,
      exposureMode: 'cloudflare-tunnel',
      llmProvider: 'ollama',
      existingServices: {
        db: { enabled: false, connections: [{ id: 'c1' }] },
      },
      reset: false,
    });
    assert.equal(patch.readOnlyMode, true);
    assert.equal(patch.funnelEnabled, false);
    assert.deepEqual(patch.tunnel, { mode: 'cloudflare' });
    assert.equal(patch.llmProvider, 'ollama');
    const services = /** @type {Record<string, Record<string, unknown>>} */ (patch.services);
    assert.equal(services.db.enabled, true);
    assert.deepEqual(services.db.connections, [{ id: 'c1' }]);
    assert.equal(services.terminal.enabled, false);
    assert.ok(Array.isArray(services.folder.mounts) && services.folder.mounts.length === 1);

    const resetPatch = buildInitSettingsPatch({
      enabledServices: ['browser'],
      mountPaths: [],
      readOnlyMode: false,
      exposureMode: 'local-only',
      llmProvider: 'none',
      existingServices: { db: { enabled: true, connections: [{ id: 'c1' }] } },
      reset: true,
    });
    assert.equal(resetPatch.agentEnabled, false);
    const resetServices = /** @type {Record<string, Record<string, unknown>>} */ (resetPatch.services);
    assert.equal(resetServices.db.connections, undefined);
  });

  it('fails cleanly on non-TTY without --yes and succeeds with --yes', async () => {
    /** @type {Record<string, unknown> | null} */
    let saved = null;
    const store = {
      load: async () => ({ services: { browser: { enabled: true } } }),
      update: async (/** @type {Record<string, unknown>} */ patch) => {
        saved = patch;
      },
    };
    const fakeEnv = async () => ({
      nodeVersion: 'v22.14.0',
      tailscaleAvailable: false,
      cloudflaredAvailable: false,
      ollamaRunning: true,
      lmStudioRunning: false,
      meshcentralInstalled: false,
      mdmInstalled: false,
    });

    await assert.rejects(
      () =>
        runInitWizard({
          config: {},
          settingsStore: store,
          isTTY: false,
          nonInteractive: false,
          detectEnvFn: fakeEnv,
        }),
      /Non-interactive terminal detected/
    );

    /** @type {string[]} */
    const lines = [];
    const res = await runInitWizard({
      config: {},
      settingsStore: store,
      isTTY: false,
      yes: true,
      detectEnvFn: fakeEnv,
      stdout: (l) => lines.push(l),
    });
    assert.equal(res.ok, true);
    assert.ok(saved !== null);
    assert.match(lines[0], /Initialized local-mcp configuration/);
  });

  it('runs interactive @clack/prompts flow and handles cancellation', async () => {
    const cancelSym = Symbol('cancel');
    /** @type {Record<string, unknown> | null} */
    let saved = null;
    const store = {
      load: async () => ({}),
      update: async (/** @type {Record<string, unknown>} */ patch) => {
        saved = patch;
      },
    };
    const fakeEnv = async () => ({
      nodeVersion: 'v22.14.0',
      tailscaleAvailable: true,
      cloudflaredAvailable: false,
      ollamaRunning: false,
      lmStudioRunning: false,
      meshcentralInstalled: false,
      mdmInstalled: false,
    });

    const mockClack = /** @type {any} */ ({
      intro: () => {},
      note: () => {},
      outro: () => {},
      cancel: () => {},
      isCancel: (/** @type {unknown} */ v) => v === cancelSym,
      multiselect: async () => ['browser', 'folder'],
      text: async () => '',
      confirm: async () => true,
      select: async (/** @type {{ message: string }} */ opts) =>
        opts.message.includes('reach') ? 'tailscale-funnel' : 'auto',
    });

    const okRes = await runInitWizard({
      config: {},
      settingsStore: store,
      isTTY: true,
      detectEnvFn: fakeEnv,
      promptApi: mockClack,
    });
    assert.equal(okRes.ok, true);
    assert.equal(/** @type {any} */ (saved)?.funnelEnabled, true);

    const cancelRes = await runInitWizard({
      config: {},
      settingsStore: store,
      isTTY: true,
      detectEnvFn: fakeEnv,
      promptApi: { ...mockClack, multiselect: async () => cancelSym },
    });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.cancelled, true);
  });
});
