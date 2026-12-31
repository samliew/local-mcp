// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTempDir, getFreePort, waitFor } from '../helpers/test-utils.js';
import { parseConfig } from '../../src/shared/config.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

/**
 * Creates a lightweight orchestrator configured to run without spawning tray or
 * external Tailscale/MeshCentral processes.
 *
 * @param {string} dataDir
 * @param {Record<string, unknown>} [overrides]
 */
async function createOrchestrator(dataDir, overrides = {}) {
  const [playwrightPort, proxyPort, dashboardPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
  const config = parseConfig(
    [
      'start',
      '--no-tray',
      '--no-notify',
      '--playwright-port',
      String(playwrightPort),
      '--proxy-port',
      String(proxyPort),
      '--dashboard-port',
      String(dashboardPort),
      '--data-dir',
      dataDir,
    ],
    {}
  );
  const tsMgr = new TailscaleManager({
    httpsPort: 443,
    funnelPath: '/browser',
    proxyPort,
    execFileFn: async (_f, args) => {
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'test-node.ts.net.' } }), stderr: '' };
      }
      if (args[0] === 'funnel' && args[1] === 'status') {
        return { stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });
  const mcMgr = new MeshCentralManager({
    baseDir: config.meshcentralDir,
    settings: { enabled: false },
    bootstrapFn: async () => ({ skipped: true }),
  });
  const orchestrator = new LocalBrowserMcpOrchestrator({
    config,
    tailscaleManager: tsMgr,
    meshcentralManager: mcMgr,
    log: () => {},
    ...overrides,
  });
  return { orchestrator, config, playwrightPort, proxyPort, dashboardPort };
}

describe('LocalBrowserMcpOrchestrator lifecycle, serialisation, and security gates', () => {
  let tmpDir = '';
  /** @type {LocalBrowserMcpOrchestrator} */
  let orch;

  before(async () => {
    tmpDir = await createTempDir('lbm-orch-sec-');
    const created = await createOrchestrator(tmpDir);
    orch = created.orchestrator;
    await orch._ensureAllServices();
    // Initialise settingsStore & dashboard internals without spawning external Playwright
    await orch.settingsStore.load();
  });

  after(async () => {
    await orch.stop().catch(() => {});
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it('serialises concurrent applySettings calls and recovers after a rejected call', async () => {
    /** @type {string[]} */
    const order = [];
    const orig = orch._applySettingsSerialized.bind(orch);
    orch._applySettingsSerialized = async (patch) => {
      const label = String(patch.label ?? 'unknown');
      order.push(`start:${label}`);
      if (label === 'boom') {
        throw new Error('simulated failure');
      }
      await new Promise((r) => setTimeout(r, 15));
      order.push(`end:${label}`);
      return { label };
    };

    try {
      const [r1, r2, r3] = await Promise.allSettled([
        orch.applySettings({ label: 'a' }),
        orch.applySettings({ label: 'boom' }),
        orch.applySettings({ label: 'b' }),
      ]);
      assert.equal(r1.status, 'fulfilled');
      assert.equal(r2.status, 'rejected');
      assert.equal(r3.status, 'fulfilled');
      assert.deepEqual(order, ['start:a', 'end:a', 'start:boom', 'start:b', 'end:b']);
    } finally {
      orch._applySettingsSerialized = orig;
    }
  });

  it('enabling Global Read-Only revokes approval grants and invokes elevatedHelper.onGlobalReadOnly', async () => {
    let revokeReason = '';
    let globalReadOnlyCalls = 0;

    const origRevoke = orch.approvalQueue.revokeAllGrants.bind(orch.approvalQueue);
    const origOnRo = orch.elevatedHelper.onGlobalReadOnly.bind(orch.elevatedHelper);
    const origPwRestart = orch.playwright.restart.bind(orch.playwright);
    orch.approvalQueue.revokeAllGrants = (reason) => {
      revokeReason = String(reason ?? '');
      return 0;
    };
    orch.elevatedHelper.onGlobalReadOnly = async () => {
      globalReadOnlyCalls += 1;
    };
    orch.playwright.restart = async () => {};

    try {
      await orch.applySettings({ readOnlyMode: true });
      assert.equal(globalReadOnlyCalls, 1);
      assert.match(revokeReason, /Read-Only/i);
    } finally {
      await orch.settingsStore.update({ readOnlyMode: false });
      orch.approvalQueue.revokeAllGrants = origRevoke;
      orch.elevatedHelper.onGlobalReadOnly = origOnRo;
      orch.playwright.restart = origPwRestart;
    }
  });

  it('_syncDashboardLan updates LAN access and serialises host rebind, skipping when stopping', async () => {
    /** @type {Array<{ enabled: boolean, allowlist: string[] }>} */
    const lanAccessCalls = [];
    /** @type {string[]} */
    const rebindCalls = [];
    const origSetLan = orch.dashboard.setLanAccess.bind(orch.dashboard);
    const origRebind = orch.dashboard.rebind.bind(orch.dashboard);
    const origHost = orch.dashboard.host;
    const origStopping = orch._stopping;

    orch.dashboard.setLanAccess = (opts) => {
      lanAccessCalls.push({
        enabled: Boolean(opts.enabled),
        allowlist: Array.isArray(opts.allowlist) ? opts.allowlist : [],
      });
    };
    orch.dashboard.rebind = async (host) => {
      rebindCalls.push(host);
      orch.dashboard.host = host;
      return 9494;
    };

    try {
      orch._stopping = false;
      orch.dashboard.host = '127.0.0.1';
      await orch.settingsStore.update({ dashboardLanEnabled: true, dashboardLanAllowlist: ['192.168.1.0/24'] });
      orch._syncDashboardLan(orch.settingsStore.get());

      assert.equal(lanAccessCalls.length, 1);
      assert.equal(lanAccessCalls[0].enabled, true);
      await waitFor(() => rebindCalls.length === 1, { timeoutMs: 1000 });
      assert.deepEqual(rebindCalls, ['0.0.0.0']);

      // When stopping, scheduled rebind must be skipped
      orch._stopping = true;
      await orch.settingsStore.update({ dashboardLanEnabled: false });
      orch._syncDashboardLan(orch.settingsStore.get());
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(rebindCalls, ['0.0.0.0']);
    } finally {
      orch._stopping = origStopping;
      orch.dashboard.host = origHost;
      orch.dashboard.setLanAccess = origSetLan;
      orch.dashboard.rebind = origRebind;
      await orch.settingsStore.update({ dashboardLanEnabled: false, dashboardLanAllowlist: [] });
    }
  });

  it('requestUpdate rejects concurrent updates and up-to-date states with 409', async () => {
    const origUpdating = orch._updating;
    const origRestarting = orch._restarting;
    const origCheck = orch.checkForUpdates.bind(orch);
    const origResult = orch._updateCheckResult;

    try {
      orch._updating = true;
      const busy = await orch.requestUpdate();
      assert.equal(busy.ok, false);
      assert.equal(busy.statusCode, 409);
      assert.equal(busy.reason, 'update_in_progress');

      orch._updating = false;
      orch._restarting = true;
      const restarting = await orch.requestUpdate();
      assert.equal(restarting.ok, false);
      assert.equal(restarting.statusCode, 409);
      assert.equal(restarting.reason, 'update_in_progress');

      orch._restarting = false;
      orch._updateCheckResult = {
        updateAvailable: false,
        release: null,
        currentVersion: '2.1.0',
        latestVersion: '2.1.0',
        checkedAt: new Date().toISOString(),
        fromCache: false,
        error: null,
      };
      orch.checkForUpdates = async () => /** @type {any} */ (orch._updateCheckResult);
      const upToDate = await orch.requestUpdate();
      assert.equal(upToDate.ok, false);
      assert.equal(upToDate.statusCode, 409);
      assert.equal(upToDate.reason, 'up_to_date');
    } finally {
      orch._updating = origUpdating;
      orch._restarting = origRestarting;
      orch.checkForUpdates = origCheck;
      orch._updateCheckResult = origResult;
    }
  });

  it('runTerminalPreset validates Read-Only mode, preset existence, and cwd safety', async () => {
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;
    assert.equal(typeof ctrl.runTerminalPreset, 'function');

    await orch.settingsStore.update({ readOnlyMode: true });
    await assert.rejects(
      () => ctrl.runTerminalPreset('missing', ''),
      (err) => {
        assert.equal(/** @type {any} */ (err).statusCode, 403);
        return true;
      }
    );

    await orch.settingsStore.update({ readOnlyMode: false });
    orch.terminalService.readOnly = false;
    await assert.rejects(
      () => ctrl.runTerminalPreset('does-not-exist', ''),
      (err) => {
        assert.equal(/** @type {any} */ (err).statusCode, 404);
        return true;
      }
    );

    orch.terminalService.presets = [
      { id: 'echo-ok', name: 'Echo OK', command: process.execPath, args: ['-e', 'console.log("ok")'] },
    ];

    await assert.rejects(
      () => ctrl.runTerminalPreset('echo-ok', '/tmp/\0bad'),
      (err) => {
        assert.equal(/** @type {any} */ (err).statusCode, 400);
        return true;
      }
    );

    await assert.rejects(
      () => ctrl.runTerminalPreset('echo-ok', path.join(tmpDir, 'nonexistent-dir')),
      (err) => {
        assert.equal(/** @type {any} */ (err).statusCode, 400);
        return true;
      }
    );
  });

  it('applySettings preserves custom named browser profile directory when changing unrelated settings', async () => {
    const origRestart = orch.playwright.restart.bind(orch.playwright);
    let restartCount = 0;
    orch.playwright.restart = async () => {
      restartCount += 1;
    };

    try {
      await orch.applySettings({ browserProfileName: 'work-profile', browserEngine: 'chrome' });
      const firstProfileDir = orch.playwright.options.profileDir;
      assert.match(firstProfileDir, /work-profile/);
      const afterFirst = restartCount;

      // Updating an unrelated flag should keep the custom profile dir and not restart Playwright
      await orch.applySettings({ headless: orch.playwright.options.headless });
      assert.equal(orch.playwright.options.profileDir, firstProfileDir);
      assert.equal(restartCount, afterFirst);
    } finally {
      orch.playwright.restart = origRestart;
    }
  });

  it('updateTerminalSettings persists persistSessionsAcrossRestarts', async () => {
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;
    await ctrl.updateTerminalSettings({ persistSessionsAcrossRestarts: true });
    assert.equal(orch.terminalService.persistSessionsAcrossRestarts, true);
    assert.equal(orch.settingsStore.get().services.terminal.persistSessionsAcrossRestarts, true);
  });

  it('setServiceEnabled and applySettings sync sshService', async () => {
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;
    await ctrl.setServiceEnabled('ssh', true);
    assert.equal(orch.sshService.enabled, true);
    assert.equal(orch.settingsStore.get().services.ssh?.enabled, true);

    await orch.applySettings({ services: { ssh: { readOnly: true, trayEnabled: true, disabledTools: ['ssh_exec'] } } });
    assert.equal(orch.sshService.readOnly, true);
    assert.equal(orch.sshService.trayEnabled, true);
    assert.equal(orch.sshService.disabledTools.has('ssh_exec'), true);

    await ctrl.setServiceEnabled('ssh', false);
    assert.equal(orch.sshService.enabled, false);
    assert.equal(orch.settingsStore.get().services.ssh?.enabled, false);
  });

  it('sshExecBatch enforces readOnly and skips disabled hosts while recording telemetry', async () => {
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;
    const origReadOnly = orch.sshService.readOnly;
    const origResolve = orch.sshService.hostStore.resolveHost.bind(orch.sshService.hostStore);
    const origExec = orch.sshService.sshClient.execCommand.bind(orch.sshService.sshClient);
    const getTelemetry = () =>
      /** @type {{ commandsExecuted?: number, blockedRequests?: number }} */ (
        orch.sshService.getHealth().details?.telemetry ?? {}
      );
    try {
      orch.sshService.readOnly = true;
      await assert.rejects(
        () => ctrl.sshExecBatch(['h1'], 'uptime'),
        (err) => {
          assert.equal(/** @type {any} */ (err).statusCode, 403);
          return true;
        }
      );

      orch.sshService.readOnly = false;
      await orch.settingsStore.update({ readOnlyMode: false });
      /** @type {string[]} */
      const executed = [];
      orch.sshService.hostStore.resolveHost = (id) => {
        if (id === 'h-disabled') return /** @type {any} */ ({ id, name: 'Disabled', enabled: false });
        if (id === 'h-ok') return /** @type {any} */ ({ id, name: 'OK Host', enabled: true });
        return null;
      };
      orch.sshService.sshClient.execCommand = async (host) => {
        executed.push(host.id);
        return /** @type {any} */ ({ exitCode: 0, stdout: 'up', stderr: '' });
      };
      const beforeExec = getTelemetry().commandsExecuted ?? 0;
      const beforeBlocked = getTelemetry().blockedRequests ?? 0;
      const res = await ctrl.sshExecBatch(['h-disabled', 'h-ok', 'missing'], 'uptime');
      assert.equal(res.ok, false);
      assert.deepEqual(executed, ['h-ok']);
      assert.equal(res.results[0].stderr, 'Host is disabled');
      assert.equal(res.results[1].ok, true);
      assert.equal(res.results[2].stderr, 'Host not found');
      assert.equal((getTelemetry().commandsExecuted ?? 0) - beforeExec, 1);
      assert.equal((getTelemetry().blockedRequests ?? 0) - beforeBlocked, 2);
    } finally {
      orch.sshService.readOnly = origReadOnly;
      orch.sshService.hostStore.resolveHost = origResolve;
      orch.sshService.sshClient.execCommand = origExec;
    }
  });

  it('updateDesktopSettings persists before mutating and aborts input on readOnly', async () => {
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;
    const origUpdate = orch.settingsStore.update.bind(orch.settingsStore);
    const origAbortAll = orch.desktopService.inputAdapter.abortAll.bind(orch.desktopService.inputAdapter);
    const origHudStop = orch.desktopService.hudController.stop.bind(orch.desktopService.hudController);
    let aborted = 0;
    let hudStopped = 0;
    orch.desktopService.inputAdapter.abortAll = async () => {
      aborted += 1;
    };
    orch.desktopService.hudController.stop = () => {
      hudStopped += 1;
    };
    try {
      const prevQuality = orch.desktopService.imageQuality;
      orch.settingsStore.update = async () => {
        throw new Error('disk full');
      };
      await assert.rejects(() => ctrl.updateDesktopSettings({ imageQuality: 42 }), /disk full/);
      assert.equal(orch.desktopService.imageQuality, prevQuality);

      orch.settingsStore.update = origUpdate;
      await ctrl.updateDesktopSettings({ readOnly: true });
      assert.ok(aborted >= 1);
      assert.ok(hudStopped >= 1);
    } finally {
      orch.settingsStore.update = origUpdate;
      orch.desktopService.inputAdapter.abortAll = origAbortAll;
      orch.desktopService.hudController.stop = origHudStop;
    }
  });

  it('wires egress proxy policy into PlaywrightManager and state/recipe callbacks into AuthProxyServer', async () => {
    assert.equal(typeof orch.playwright.options.getPolicy, 'function');
    assert.equal(
      Boolean(orch.playwright.options.blockInternalUrls),
      Boolean(orch.settingsStore.getReadOnly().blockInternalUrls)
    );
    const origPwRestart = orch.playwright.restart.bind(orch.playwright);
    let pwRestarts = 0;
    orch.playwright.restart = async () => {
      pwRestarts += 1;
    };
    const prevBlock = Boolean(orch.settingsStore.getReadOnly().blockInternalUrls);
    try {
      await orch.applySettings({ blockInternalUrls: !prevBlock });
      assert.equal(Boolean(orch.playwright.options.blockInternalUrls), !prevBlock);
      assert.ok(pwRestarts >= 1);
    } finally {
      await orch.applySettings({ blockInternalUrls: prevBlock });
      orch.playwright.restart = origPwRestart;
    }

    const proxy = /** @type {any} */ (orch.proxy);
    assert.equal(proxy._dataDir, orch.config.dataDir);
    assert.equal(typeof proxy._getBrowserEngine, 'function');
    assert.equal(proxy._getRecipeStore(), orch.recipeStore);
    assert.equal(typeof proxy._onApplyStorageState, 'function');
    assert.equal(typeof proxy._onCaptureStorageState, 'function');
    assert.equal(typeof proxy._onRunRecipe, 'function');

    // Mock running Playwright + internal upstream POST to verify capture & recipe wiring end-to-end
    const origSnap = orch.playwright.getSnapshot.bind(orch.playwright);
    const origPost = proxy._internalUpstreamPost.bind(proxy);
    const origRunBatch = orch.browserAgent.runBatchSteps.bind(orch.browserAgent);
    /** @type {any} */
    let capturedBatchArgs = null;
    orch.playwright.getSnapshot = () => ({ ...origSnap(), status: 'running' });
    proxy._internalUpstreamPost = async (/** @type {Buffer} */ buf) => {
      const rpc = JSON.parse(buf.toString('utf8'));
      if (rpc.method === 'initialize') {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'up-sid-1' },
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} })),
        };
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'browser_evaluate') {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: '### Result\n{"origin":"https://app.example","cookie":"sid=abc; theme=dark","localStorage":[{"name":"k","value":"v"}]}\n### Ran Playwright code\n```js\n() => { return 1; }\n```',
                  },
                ],
              },
            })
          ),
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} })),
      };
    };
    orch.browserAgent.runBatchSteps = async (ctx) => {
      capturedBatchArgs = ctx.args;
      return { isError: false, content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true, count: 1 } };
    };
    try {
      const state = await proxy._onCaptureStorageState();
      assert.deepEqual(state.cookies, [
        { name: 'sid', value: 'abc', domain: 'app.example', path: '/' },
        { name: 'theme', value: 'dark', domain: 'app.example', path: '/' },
      ]);
      assert.deepEqual(state.origins, [{ origin: 'https://app.example', localStorage: [{ name: 'k', value: 'v' }] }]);

      const recipeRes = await proxy._onRunRecipe(
        {
          key: 'app.example::search',
          domain: 'app.example',
          taskNormalized: 'search',
          steps: [{ tool: 'browser_type', arguments: { text: '{{query}}' } }],
          hits: 1,
          updatedAt: new Date().toISOString(),
        },
        { query: 'hello' }
      );
      assert.deepEqual(recipeRes, { ok: true, count: 1 });
      assert.equal(capturedBatchArgs.steps[0].arguments.text, 'hello');
    } finally {
      orch.playwright.getSnapshot = origSnap;
      proxy._internalUpstreamPost = origPost;
      orch.browserAgent.runBatchSteps = origRunBatch;
    }
  });
});
