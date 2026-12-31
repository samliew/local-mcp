// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

/**
 * Creates a lightweight LocalBrowserMcpOrchestrator wired to temp dirs and stubbed managers.
 * @param {import('node:test').TestContext} t
 */
async function createTestOrchestrator(t) {
  const tmpDir = await createTempDir('lmcp-orch-life-');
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
      tmpDir,
    ],
    {}
  );
  const tsMgr = new TailscaleManager({
    httpsPort: 443,
    funnelPath: '/browser',
    proxyPort,
    execFileFn: async (_f, args) => {
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'life-node.ts.net.' } }), stderr: '' };
      }
      return { stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }), stderr: '' };
    },
  });
  const mcMgr = new MeshCentralManager({
    baseDir: config.meshcentralDir,
    settings: { enabled: false },
    bootstrapFn: async () => ({ skipped: true }),
  });
  const orch = new LocalBrowserMcpOrchestrator({
    config,
    tailscaleManager: tsMgr,
    meshcentralManager: mcMgr,
    log: () => {},
  });
  await orch.settingsStore.load();
  await orch._ensureAllServices();
  if (orch.keyringStore.keys.length === 0) {
    await orch.keyringStore.rotateKey();
  }
  t.after(async () => {
    for (const timer of [orch._updateCheckTimer, orch._updateRetryTimer, orch._stateBroadcastTimer]) {
      if (timer) clearTimeout(timer);
    }
    orch._updateCheckTimer = null;
    orch._updateRetryTimer = null;
    orch._stateBroadcastTimer = null;
    await orch.stop().catch(() => {});
    orch.folderService?.snapshots?.close?.();
    orch.auditLog?.close?.();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  return { orch, tmpDir };
}

describe('orchestrator lifecycle and service callback coverage', () => {
  it('exercises OAuth, proxy, browserService, and elevatedHelper callbacks', async (t) => {
    const { orch } = await createTestOrchestrator(t);

    // OAuth callbacks
    const oauth = /** @type {any} */ (orch.oauthServer);
    const scopes = oauth._getAvailableScopes();
    assert.ok(Array.isArray(scopes) && scopes.length > 0);
    const origList = orch.registry.list.bind(orch.registry);
    orch.registry.list = () => [];
    const fallbackScopes = oauth._getAvailableScopes();
    assert.ok(fallbackScopes.includes('browser:read'));
    orch.registry.list = origList;

    oauth._onPendingAuthCreated({ requestId: 'r1', clientName: 'TestClient', userCode: 'ABCD-1234' });

    // Proxy callbacks
    const proxy = /** @type {any} */ (orch.proxy);
    assert.equal(typeof proxy._getDashboardPort(), 'number');
    assert.equal(typeof proxy._getNavigationTimeoutMs(), 'number');
    assert.equal(typeof proxy._getApprovalTimeoutMs(), 'number');
    assert.equal(await proxy._onDecideApproval('missing-id', true, 'ok'), false);
    assert.equal(await proxy._onDecideApproval('missing-id', false, 'no'), false);

    const roBrowser = await proxy._onSetReadOnly(true, 'browser');
    assert.equal(roBrowser.readOnlyMode, true);
    const roGlobal = await proxy._onSetReadOnly(true, 'global');
    assert.equal(roGlobal.globalReadOnly, true);
    await proxy._onSetReadOnly(false, 'global');
    await proxy._onSetReadOnly(false, 'browser');
    proxy._onRateLimitLockout('1.2.3.4', 60);

    // BrowserService full restart callback
    let pwRestarted = false;
    orch.playwright.restart = async () => {
      pwRestarted = true;
    };
    await /** @type {any} */ (orch.browserService)._onFullRestart();
    assert.equal(pwRestarted, true);

    // ElevatedHelper 'stopped' event handler
    orch.desktopService.allowElevated = true;
    orch.terminalService.allowElevated = true;
    orch.desktopService.inputAdapter.abortAll = async () => {};
    orch.terminalService.pty.killElevatedSessions = async () => 0;
    orch.elevatedHelper.emit('stopped');
    assert.equal(orch.desktopService.allowElevated, false);
    assert.equal(orch.terminalService.allowElevated, false);
  });

  it('exercises authCooldown, connector, SSH, and automation callbacks', async (t) => {
    const { orch } = await createTestOrchestrator(t);

    // AuthCooldown onCooldownTriggered
    /** @type {any} */ (orch.authCooldown)._onCooldownTriggered({
      serviceId: 'ssh',
      targetId: 'host1',
      expiresAt: '2026-12-31T01:00:00Z',
      reason: 'auth failed',
    });

    // ConnectorService callbacks
    const conn = /** @type {any} */ (orch.connectorService);
    orch.mdmManager.getSnapshot = () => /** @type {any} */ ({ installed: true, state: 'running', ipcPort: 9999 });
    const blockedPorts = conn._getBlockedLocalPorts();
    assert.ok(blockedPorts.includes(9999));
    assert.ok(conn._getDashboardUrl().startsWith('http://127.0.0.1:'));
    assert.equal(typeof conn._isEnforceRemoteTargetOptIn(), 'boolean');
    assert.equal(typeof conn._folderMountResolver.isFolderReadOnly(), 'boolean');
    assert.equal(typeof conn._folderMountResolver.isSecretGuardEnabled(), 'boolean');

    // SSHService callbacks
    const ssh = /** @type {any} */ (orch.sshService);
    assert.equal(ssh._getFolderMounts(), orch.folderService.mounts);
    assert.equal(typeof ssh._getFolderReadOnly(), 'boolean');
    assert.ok(ssh._getDashboardUrl().startsWith('http://127.0.0.1:'));
    ssh._onStatusChanged();
    ssh._onStatusChanged();
    orch._stopping = false;

    // AutomationService callbacks
    const auto = /** @type {any} */ (orch.automationService);
    assert.ok(auto._getDashboardUrl().startsWith('http://127.0.0.1:'));
    assert.equal(typeof auto._isEnforceRemoteTargetOptIn(), 'boolean');
    assert.equal(auto._isServiceReadOnly(''), false);
    assert.equal(typeof auto._isServiceReadOnly('folder'), 'boolean');

    // _inspectToolFn
    assert.equal(auto._inspectToolFn('nonexistent', 'tool'), null);
    const origGet = orch.registry.get.bind(orch.registry);
    const fakeSvc = {
      id: 'fake',
      enabled: true,
      listRegisteredTools: () => [
        { name: 'read_item', readOnlyAllowed: true },
        { name: 'write_item', readOnlyAllowed: false, requiredScope: 'fake:custom' },
        { name: 'mcp_ext', readOnlyAllowed: true },
      ],
      _dispatchRpc: async (/** @type {any} */ req) =>
        req.params.name === 'boom' ? { error: { message: 'rpc failed' } } : { result: { ok: true } },
    };
    orch.registry.get = (id) => (id === 'fake' ? /** @type {any} */ (fakeSvc) : origGet(id));
    assert.equal(auto._inspectToolFn('fake', 'missing'), null);
    assert.equal(auto._inspectToolFn('fake', 'read_item').isReadOnly, true);
    assert.equal(auto._inspectToolFn('fake', 'write_item').requiredScope, 'fake:custom');
    assert.equal(auto._inspectToolFn('fake', 'mcp_ext').isFederatedUntrusted, true);

    // _dispatchToolFn
    await assert.rejects(
      () => auto._dispatchToolFn('missing', 't', {}, { workflowRunId: 'r', stepId: 's', scopes: [] }),
      /not registered/
    );
    fakeSvc.enabled = false;
    await assert.rejects(
      () => auto._dispatchToolFn('fake', 't', {}, { workflowRunId: 'r', stepId: 's', scopes: [] }),
      /disabled/
    );
    fakeSvc.enabled = true;
    const origUnified = orch.gateway.getUnifiedMcp;
    orch.gateway.getUnifiedMcp = () => /** @type {any} */ ({});
    const okRes = await auto._dispatchToolFn('fake', 'read_item', {}, { workflowRunId: 'r', stepId: 's', scopes: [] });
    assert.equal(okRes.ok, true);
    await assert.rejects(
      () => auto._dispatchToolFn('fake', 'boom', {}, { workflowRunId: 'r', stepId: 's', scopes: [] }),
      /rpc failed/
    );
    orch.gateway.getUnifiedMcp = origUnified;
    orch.registry.get = origGet;
  });

  it('exercises _buildTrayConfig callbacks, port repair helpers, and auto-update guards', async (t) => {
    const { orch } = await createTestOrchestrator(t);

    // _buildTrayConfig callbacks across services
    orch.tunnelManager.enable = async (prov) =>
      /** @type {any} */ ({ active: true, provider: prov, publicUrl: 'https://tray.ts.net' });
    orch.tunnelManager.disable = async () => /** @type {any} */ ({ active: false, provider: 'none' });
    let tunnelActive = false;
    orch.tunnelManager.getStatus = () =>
      /** @type {any} */ ({ active: tunnelActive, provider: tunnelActive ? 'tailscale' : 'none' });
    let shutdownCalled = 0;
    orch._onShutdown = () => {
      shutdownCalled += 1;
    };

    const trayCfg = /** @type {any} */ (orch._buildTrayConfig(orch.browserService));
    await trayCfg.callbacks.onToggleFunnel();
    tunnelActive = true;
    await trayCfg.callbacks.onToggleFunnel();
    assert.equal(orch.settingsStore.get().funnelEnabled, false);

    // Toggle pause
    trayCfg.callbacks.onTogglePause();
    trayCfg.callbacks.onTogglePause();

    // Toggle readOnly global on & off
    await trayCfg.callbacks.onToggleReadOnly();
    assert.equal(orch.settingsStore.get().readOnlyMode, true);
    await trayCfg.callbacks.onToggleServiceReadOnly(); // early return under global RO
    await trayCfg.callbacks.onToggleReadOnly();
    assert.equal(orch.settingsStore.get().readOnlyMode, false);

    // Toggle per-service readOnly for each branch
    for (const svc of [
      orch.browserService,
      orch.folderService,
      orch.terminalService,
      orch.desktopService,
      orch.downloadService,
    ]) {
      const cfg = /** @type {any} */ (orch._buildTrayConfig(svc));
      await cfg.callbacks.onToggleServiceReadOnly();
    }

    // onQuit
    await trayCfg.callbacks.onQuit();
    assert.equal(shutdownCalled, 1);

    // _ensurePortFree guard
    assert.deepEqual(await orch._ensurePortFree(0, 'test'), []);
    assert.deepEqual(await orch._ensurePortFree(-1, 'test'), []);

    // _startServerWithPortRepair non-EADDRINUSE rethrow & success
    const okVal = await orch._startServerWithPortRepair('test', 12345, async () => 'started');
    assert.equal(okVal, 'started');
    await assert.rejects(
      () =>
        orch._startServerWithPortRepair('test', 12345, async () => {
          throw Object.assign(new Error('perm'), { code: 'EACCES' });
        }),
      /perm/
    );

    // _isIdleForAutoUpdate
    orch.gateway.getActiveRequestCount = () => 1;
    assert.equal(orch._isIdleForAutoUpdate(), false);
    orch.gateway.getActiveRequestCount = () => 0;
    const origPending = orch.approvalQueue.getPending.bind(orch.approvalQueue);
    orch.approvalQueue.getPending = () => [/** @type {any} */ ({ id: 'a1' })];
    assert.equal(orch._isIdleForAutoUpdate(), false);
    orch.approvalQueue.getPending = origPending;
    assert.equal(orch._isIdleForAutoUpdate(), true);

    // _schedulePeriodicAutoUpdate
    orch._stopping = false;
    await orch.settingsStore.update({ autoUpdateEnabled: true });
    orch._schedulePeriodicAutoUpdate();
    assert.ok(orch._updateCheckTimer !== null);
    await orch.settingsStore.update({ autoUpdateEnabled: false });
    orch._schedulePeriodicAutoUpdate();
    assert.equal(orch._updateCheckTimer, null);
  });

  it('exercises applySettings branches across browser, folder, terminal, desktop, and download services', async (t) => {
    const { orch, tmpDir } = await createTestOrchestrator(t);
    const { mkdir } = await import('node:fs/promises');
    const pathMod = await import('node:path');
    const validMount = pathMod.join(tmpDir, 'apply-mount');
    await mkdir(validMount, { recursive: true });

    // Stub side-effectful lifecycle methods
    orch.browserService.stop = async () => {};
    orch.folderService.start = async () => {};
    orch.folderService.stop = async () => {};
    orch.terminalService.start = async () => {};
    orch.terminalService.stop = async () => {};
    orch.desktopService.start = async () => {};
    orch.desktopService.stop = async () => {};
    orch.downloadService.start = async () => {};
    orch.downloadService.stop = async () => {};
    orch.terminalService.pty.killElevatedSessions = async () => 0;
    orch.desktopService.inputAdapter.abortAll = async () => {};
    orch.elevatedHelper.disableForService = async () => {
      throw new Error('elev disable stub');
    };
    orch.meshcentral.updateSettings = () => /** @type {any} */ ({ serverSettingsChanged: true });
    orch.meshcentral.stop = async () => {};
    orch.meshcentral.restart = async () => {};
    orch.mdmManager.updateSettings = () => /** @type {any} */ ({ runtimeSettingsChanged: true });
    orch.mdmManager.stop = async () => {};
    orch.mdmManager.restart = async () => {};

    // Trigger elevation disable + secretGuard toggle + folder mounts/presets + terminal presets + desktop/meshcentral restart
    orch.terminalService.allowElevated = true;
    orch.desktopService.allowElevated = true;
    orch.folderService.secretGuardEnabled = false;
    orch.desktopService.enabled = true;
    /** @type {any} */ (orch.desktopService).state = 'running';
    orch.downloadService.enabled = true;
    /** @type {any} */ (orch.downloadService).state = 'running';

    await orch.applySettings(
      /** @type {any} */ ({
        services: {
          browser: { enabled: false },
          folder: {
            enabled: true,
            secretGuardEnabled: true,
            mounts: [
              { path: validMount, readOnly: false },
              { path: pathMod.join(tmpDir, 'does-not-exist'), readOnly: false },
              { path: '/etc', readOnly: true },
            ],
            presets: [{ name: 'p1', command: 'echo', args: ['hi'], mountName: null }],
          },
          terminal: {
            enabled: true,
            allowElevated: false,
            presets: [{ name: 't1', command: 'echo', args: ['ok'] }],
          },
          desktop: {
            enabled: true,
            allowElevated: false,
            allowDesktopInput: false,
            meshcentral: { enabled: true, port: 4439 },
          },
          download: {
            enabled: true,
            autoStartSidecar: true,
          },
        },
      })
    );
    assert.equal(orch.terminalService.allowElevated, false);
    assert.equal(orch.desktopService.allowElevated, false);
    assert.equal(orch.folderService.presets.length, 1);
    assert.equal(orch.terminalService.presets.length, 1);

    // Disable folder, terminal, desktop, download & meshcentral stop path
    await orch.applySettings(
      /** @type {any} */ ({
        services: {
          folder: { enabled: false, mounts: [] },
          terminal: { enabled: false },
          desktop: { enabled: true, meshcentral: { enabled: false } },
          download: { enabled: true, autoStartSidecar: false },
        },
      })
    );
    await orch.applySettings(
      /** @type {any} */ ({
        services: {
          desktop: { enabled: false },
          download: { enabled: false },
        },
      })
    );
    assert.equal(orch.folderService.enabled, false);
    assert.equal(orch.desktopService.enabled, false);
  });

  it('exercises connector OAuth start/disconnect, terminal session stop, and dashboard controller misc', async (t) => {
    const { orch } = await createTestOrchestrator(t);
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;

    // stopAllPersistentTerminalSessions
    /** @type {any} */ (orch.terminalService.pty).killAll = () => {};
    if (typeof ctrl.stopAllPersistentTerminalSessions === 'function') {
      await ctrl.stopAllPersistentTerminalSessions();
    }

    // connectorOauthStart / disconnect / MCP status
    orch.connectorService.getConnectionStore = () =>
      /** @type {any} */ ({
        get: (/** @type {any} */ id) => (id === 'c1' ? { id: 'c1' } : null),
        delete: async () => {},
        toggle: async () => ({ id: 'c1' }),
        toPublic: (/** @type {any} */ x) => x,
      });
    orch.connectorService.getOAuthManager = () =>
      /** @type {any} */ ({
        startAuthorization: () => ({ url: 'https://auth.example.com/start' }),
        disconnect: async () => {},
      });
    assert.equal(
      (await ctrl.connectorOauthStart('c1', 'http://127.0.0.1/cb')).authorizeUrl,
      'https://auth.example.com/start'
    );
    await assert.rejects(() => ctrl.connectorOauthStart('missing', 'http://127.0.0.1/cb'), /not found/);
    assert.equal((await ctrl.connectorOauthDisconnect('c1')).disconnected, true);
    await assert.rejects(() => ctrl.connectorOauthDisconnect('missing'), /not found/);

    orch.connectorService.getMcpFederation = () =>
      /** @type {any} */ ({
        getStatus: () => [{ id: 'm1' }],
        disconnect: async () => {},
      });
    orch.connectorService._syncProjectedMcpTools = () => {};
    assert.equal((await ctrl.getConnectorMcpStatus()).servers.length, 1);
    await ctrl.disconnectConnectorMcp('m1');

    // Run maintenance install with nonexistent target safely
    const maintRes = await ctrl.runMaintenanceInstall('unknown_target', {});
    assert.equal(maintRes.ok, false);
  });

  it('exercises sshExecBatch, getAutomationDashboardState, updateDesktopSettings, and launchRemoteDesktop guards', async (t) => {
    const { orch } = await createTestOrchestrator(t);
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;

    // sshExecBatch disabled / success / throwing host
    orch.sshService.hostStore.resolveHost = (id) => {
      if (id === 'dis') return /** @type {any} */ ({ id: 'dis', name: 'Disabled', enabled: false });
      if (id === 'ok') return /** @type {any} */ ({ id: 'ok', name: 'OkHost', enabled: true });
      if (id === 'err') return /** @type {any} */ ({ id: 'err', name: 'ErrHost', enabled: true });
      return null;
    };
    orch.sshService.sshClient.execCommand = async (h) => {
      if (h.id === 'err') throw new Error('ssh boom');
      return /** @type {any} */ ({ exitCode: 0, stdout: 'hi', stderr: '' });
    };
    const batch = await ctrl.sshExecBatch(['dis', 'ok', 'err'], 'uptime');
    assert.equal(batch.succeeded, 1);
    assert.equal(batch.failed, 2);

    // getAutomationDashboardState with a workflow
    const wfStore = orch.automationService.getWorkflowStore();
    const runner = orch.automationService.getWorkflowRunner();
    wfStore.list = () => [
      /** @type {any} */ ({
        id: 'wf-dash',
        name: 'Dash WF',
        description: 'desc',
        enabled: true,
        exposeAsTool: false,
        steps: [{ id: 's1', service: 'folder', tool: 'list_dir', args: {} }],
        schedule: null,
      }),
    ];
    runner.analyzeWorkflow = () => /** @type {any} */ ({ writeSteps: [], requiredScopes: ['folder:read'] });
    const autoState = await ctrl.getAutomationDashboardState();
    assert.equal(autoState.workflows.length, 1);

    // updateDesktopSettings meshcentral stop & restart error
    orch.desktopService.enabled = true;
    /** @type {any} */ (orch.desktopService).state = 'running';
    orch.meshcentral.updateSettings = () => /** @type {any} */ ({ serverSettingsChanged: true });
    orch.meshcentral.stop = async () => {};
    orch.meshcentral.restart = async () => {
      throw new Error('mc restart failed');
    };
    await ctrl.updateDesktopSettings({ meshcentral: { enabled: false }, restartMeshCentral: true });
    const warnRes = await ctrl.updateDesktopSettings({ meshcentral: { enabled: true }, restartMeshCentral: true });
    assert.equal(warnRes.ok, true);

    // launchRemoteDesktop guards
    orch.desktopService.readOnly = true;
    assert.equal((await ctrl.launchRemoteDesktop({ requestHost: '127.0.0.1', clientIp: '127.0.0.1' })).statusCode, 403);
    orch.desktopService.readOnly = false;
    orch.meshcentral.getSnapshot = () => /** @type {any} */ ({ enabled: true, state: 'running' });
    const origMeshCtrl = orch.desktopService.meshctrl;
    orch.desktopService.meshctrl = /** @type {any} */ (null);
    assert.equal((await ctrl.launchRemoteDesktop({ requestHost: '127.0.0.1', clientIp: '127.0.0.1' })).statusCode, 503);
    orch.desktopService.meshctrl = origMeshCtrl;
  });
});
