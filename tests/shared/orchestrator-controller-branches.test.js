// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { parseConfig } from '../../src/shared/config.js';
import { buildRestartDaemonArgs, LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { getFreePort } from '../helpers/test-utils.js';

/**
 * Creates a lightweight orchestrator instance backed by a temporary data directory
 * with stubbed Tailscale and MeshCentral managers (no child processes started).
 */
async function createTestOrchestrator() {
  const rawTmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-ctrl-'));
  const tmpDir = await realpath(rawTmpDir);
  const mountDir = path.join(tmpDir, 'workspace');
  await mkdir(mountDir, { recursive: true });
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

  /** @type {import('../../src/shared/tailscale-manager.js').ExecFileRunner} */
  const fakeTailscaleExec = async (_file, args) => {
    if (args[0] === 'funnel' && args[1] === 'status') {
      return {
        stdout: JSON.stringify({
          Web: { 'test-host.ts.net:443': { Handlers: {} } },
          AllowFunnel: { 'test-host.ts.net:443': false },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'status') {
      return { stdout: JSON.stringify({ Self: { DNSName: 'test-host.ts.net.' } }), stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const tsMgr = new TailscaleManager({
    httpsPort: 443,
    funnelPath: '/browser',
    proxyPort,
    execFileFn: fakeTailscaleExec,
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
  });

  await orchestrator.auditLog.init();
  await orchestrator.recipeStore.load();
  await orchestrator.keyringStore.ensure();
  await orchestrator.oauthServer.load();

  const cleanup = async () => {
    try {
      await orchestrator.stop();
    } catch {
      // ignore stop errors
    }
    try {
      orchestrator.folderService.snapshots?.close?.();
    } catch {
      // ignore snapshot db close errors
    }
    try {
      orchestrator.auditLog.close?.();
    } catch {
      // ignore audit db close errors
    }
    try {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore transient Windows file lock on temp dir
    }
  };

  return { orchestrator, tmpDir, mountDir, cleanup };
}

describe('LocalBrowserMcpOrchestrator controller & settings branches', () => {
  it('exercises dashboard state snapshots, settings updates, keyring, OAuth, and approval controller methods', async () => {
    const { orchestrator, cleanup } = await createTestOrchestrator();
    try {
      const ctrl = orchestrator.dashboard._controller;

      // Dashboard state getters across all services
      const statusSnap = await orchestrator.getStatusSnapshot(false, false);
      assert.equal(typeof statusSnap, 'object');
      const sharedState = await ctrl.getSharedDashboardState?.();
      assert.ok(sharedState && Array.isArray(sharedState.services));
      const folderState = await ctrl.getFolderDashboardState?.();
      assert.ok(folderState && typeof folderState === 'object');
      const termState = await ctrl.getTerminalDashboardState?.();
      assert.ok(termState && typeof termState === 'object');
      const desktopState = await ctrl.getDesktopDashboardState?.();
      assert.ok(desktopState && typeof desktopState === 'object');
      const connectorState = await ctrl.getConnectorDashboardState?.();
      assert.ok(connectorState && typeof connectorState === 'object');
      const dbState = await ctrl.getDbDashboardState?.();
      assert.ok(dbState && typeof dbState === 'object');
      const dlState = await ctrl.getDownloadDashboardState?.();
      assert.ok(dlState && typeof dlState === 'object');

      // Export settings with and without secrets
      const pubSettings = await ctrl.exportSettings?.(false);
      assert.ok(pubSettings && typeof pubSettings === 'object');
      const fullSettings = await ctrl.exportSettings?.(true);
      assert.ok(fullSettings && typeof fullSettings === 'object');

      // Pause / resume & clear audit / screenshots / diagnostics
      await ctrl.setPaused(true);
      await ctrl.setPaused(false);
      await ctrl.clearAuditLog();
      await ctrl.clearScreenshots?.();
      await ctrl.clearScreenshots?.('local-browser');
      await ctrl.dismissDiagnostics?.();

      // Settings patches via controller
      const sharedPatch = await ctrl.updateSharedSettings?.({
        logMaxLines: 250,
        auditRetentionDays: 14,
      });
      assert.ok(sharedPatch && typeof sharedPatch === 'object');

      const termPatch = await ctrl.updateTerminalSettings?.({
        readOnly: true,
        maxConcurrentSessions: 3,
      });
      assert.ok(termPatch && typeof termPatch === 'object');

      const desktopPatch = await ctrl.updateDesktopSettings?.({
        readOnly: true,
        allowScreenshots: true,
      });
      assert.ok(desktopPatch && typeof desktopPatch === 'object');

      const connPatch = await ctrl.updateConnectorSettings?.({ readOnly: true });
      assert.equal(connPatch?.ok, true);

      const dbPatch = await ctrl.updateDbSettings?.({ readOnly: true });
      assert.equal(dbPatch?.ok, true);

      const dlPatch = await ctrl.updateDownloadSettings?.({ readOnly: true });
      assert.ok(dlPatch && typeof dlPatch === 'object');

      // Approvals & OAuth negative/empty branches
      const missingApproval = await ctrl.decideApproval?.('nonexistent-id', true, 'ok');
      assert.equal(missingApproval?.found, false);
      const grants = await ctrl.listApprovalGrants?.();
      assert.ok(Array.isArray(grants));
      const revokedOne = await ctrl.revokeApprovalGrant?.('nonexistent-grant');
      assert.equal(revokedOne?.found, false);
      const revokedAll = await ctrl.revokeAllApprovalGrants?.('cleanup');
      assert.equal(typeof revokedAll?.revoked, 'number');

      await assert.rejects(() => /** @type {any} */ (ctrl.decideOAuth)('missing-req', false), /not found/i);
      const oauthRev = await ctrl.revokeOAuthClient?.('missing-client');
      assert.ok(oauthRev && typeof oauthRev === 'object');

      // Keyring CRUD + error status codes
      const createdKey = await ctrl.addKeyringKey?.('CI Test Key', ['local-folder'], ['folder:read']);
      assert.ok(createdKey?.id && createdKey?.secret);
      const activated = await ctrl.setActiveKeyringKey?.(String(createdKey.id));
      assert.equal(activated?.id, createdKey.id);
      const rotated = await ctrl.rotateKeyringKey?.(String(createdKey.id), false);
      assert.equal(rotated?.id, createdKey.id);
      await assert.rejects(() => /** @type {any} */ (ctrl.rotateKeyringKey)('unknown-key-id'), /not found|unknown/i);
      await assert.rejects(() => /** @type {any} */ (ctrl.setActiveKeyringKey)('unknown-key-id'), /not found|unknown/i);
      await assert.rejects(() => /** @type {any} */ (ctrl.deleteKeyringKey)('unknown-key-id'), /not found|unknown/i);
      // Switch active back to original key before deleting createdKey
      const originalKey = orchestrator.keyringStore.keys.find((k) => k.id !== createdKey.id);
      if (originalKey) {
        await ctrl.setActiveKeyringKey?.(originalKey.id);
        const deleted = await ctrl.deleteKeyringKey?.(String(createdKey.id));
        assert.equal(deleted?.deleted, true);
      }

      // Internal helpers
      const urls = orchestrator._buildServiceUrls('test-secret');
      assert.ok(urls && typeof urls === 'object');
      const pubBase = orchestrator._getPublicBaseUrl();
      assert.equal(pubBase === null || typeof pubBase === 'string', true);
      const trayCfg = orchestrator._buildTrayConfig(orchestrator.folderService);
      assert.ok(trayCfg && typeof trayCfg === 'object');
      await orchestrator._writeStateFileNow();
    } finally {
      await cleanup();
    }
  });

  it('exercises folder mounts, security, presets, terminal presets, connector/DB CRUD, and browser profiles/states', async () => {
    const { orchestrator, tmpDir, mountDir, cleanup } = await createTestOrchestrator();
    try {
      const ctrl = orchestrator.dashboard._controller;

      // Folder mounts, security, presets, snapshots
      const added = await ctrl.addFolderMount?.(mountDir, true);
      assert.ok(added?.mount);
      const mountName = /** @type {{ name: string }} */ (added.mount).name;

      await assert.rejects(() => /** @type {any} */ (ctrl.addFolderMount)(path.join(tmpDir, 'does-not-exist')));

      const secRes = await ctrl.updateFolderSecurity?.({ readOnly: true, secretGuardEnabled: true });
      assert.ok(secRes && typeof secRes === 'object');

      const presetRes = await ctrl.updateFolderPresets?.([
        { name: 'List Files', command: 'echo', args: ['hello'], mountName },
      ]);
      assert.ok(presetRes && typeof presetRes === 'object');

      const suggested = await ctrl.suggestFolderPresets?.(mountName);
      assert.ok(suggested && typeof suggested === 'object');

      const snaps = await ctrl.listFolderSnapshots?.();
      assert.ok(Array.isArray(snaps));

      await assert.rejects(() => /** @type {any} */ (ctrl.revertFolderSnapshot)('missing-snap', false));
      await assert.rejects(() => /** @type {any} */ (ctrl.stopFolderJob)('missing-job'), /Read-Only/i);
      await ctrl.updateFolderSecurity?.({ readOnly: false, shellEnabled: true });
      await assert.rejects(() => /** @type {any} */ (ctrl.stopFolderJob)('missing-job'), /not found/i);

      const removed = await ctrl.removeFolderMount?.(mountName);
      assert.ok(removed?.removed);
      await assert.rejects(() => /** @type {any} */ (ctrl.removeFolderMount)('nonexistent-mount'), /not found/i);

      const replaced = await ctrl.replaceFolderMounts?.([{ path: mountDir, readOnly: false }]);
      assert.ok(replaced && Array.isArray(replaced.mounts));

      // Terminal presets & missing session kill
      const termPresets = await ctrl.updateTerminalPresets?.([
        { id: 'ci-echo', name: 'CI Echo', command: 'echo hi', cwd: tmpDir },
      ]);
      assert.ok(termPresets && typeof termPresets === 'object');
      const killed = await ctrl.killTerminalSession?.('missing-session');
      assert.ok(killed && typeof killed === 'object');

      // Connector CRUD + OAuth missing-connection guards
      const connSaved = await ctrl.connectorUpsert?.({
        id: 'ci-conn',
        name: 'CI Connector',
        baseUrl: 'https://api.example.com',
        authType: 'bearer',
      });
      assert.ok(connSaved?.connection);
      await ctrl.connectorSetSecrets?.('ci-conn', { token: 'secret-tok' });
      await ctrl.connectorToggle?.('ci-conn', false);
      await ctrl.connectorActionMutate?.({
        connectionId: 'ci-conn',
        op: 'upsert',
        action: { id: 'ping', name: 'Ping', method: 'GET', pathTemplate: '/ping' },
      });
      await ctrl.connectorActionMutate?.({
        connectionId: 'ci-conn',
        op: 'delete',
        actionId: 'ping',
      });
      await assert.rejects(() => /** @type {any} */ (ctrl.connectorOauthStart)('missing-conn', 'http://127.0.0.1/cb'));
      await assert.rejects(() => /** @type {any} */ (ctrl.connectorOauthDisconnect)('missing-conn'));
      const connDel = await ctrl.connectorDelete?.('ci-conn');
      assert.equal(connDel?.deleted, true);

      // DB CRUD
      const dbSaved = await ctrl.dbUpsert?.({
        id: 'ci-db',
        name: 'CI SQLite',
        driver: 'sqlite',
        filePath: path.join(tmpDir, 'sample.db'),
        readOnly: true,
      });
      assert.ok(dbSaved?.connection);
      await ctrl.dbToggle?.('ci-db', false);
      await ctrl.dbDelete?.('ci-db');

      // Browser profiles & storage states + loopback guards
      const profList1 = await ctrl.listBrowserProfiles?.({ engine: 'chromium' });
      assert.equal(profList1?.ok, true);
      const profCreated = await ctrl.createBrowserProfile?.({ engine: 'chromium', name: 'ci-prof' });
      assert.equal(profCreated?.ok, true);
      const profDeleted = await ctrl.deleteBrowserProfile?.({ engine: 'chromium', name: 'ci-prof' });
      assert.equal(profDeleted?.ok, true);

      await assert.rejects(() => /** @type {any} */ (ctrl.launchLocalChromeCdp)({ isLoopback: false }), /loopback/i);

      const states1 = await ctrl.listBrowserStorageStates?.({ engine: 'chromium' });
      assert.equal(states1?.ok, true);
      await assert.rejects(
        () =>
          /** @type {any} */ (ctrl.importBrowserStorageState)({
            engine: 'chromium',
            name: 's1',
            state: {},
            isLoopback: false,
          }),
        /loopback/i
      );
      await assert.rejects(
        () =>
          /** @type {any} */ (ctrl.importBrowserStorageState)({
            engine: 'chromium',
            name: 's1',
            state: ['not-object'],
            isLoopback: true,
          }),
        /JSON object/i
      );
      const imported = await ctrl.importBrowserStorageState?.({
        engine: 'chromium',
        name: 'ci-state',
        state: { cookies: [], origins: [] },
        isLoopback: true,
      });
      assert.equal(imported?.ok, true);
      await assert.rejects(
        () =>
          /** @type {any} */ (ctrl.exportBrowserStorageState)({
            engine: 'chromium',
            name: 'ci-state',
            isLoopback: false,
          }),
        /loopback/i
      );
      const exported = await ctrl.exportBrowserStorageState?.({
        engine: 'chromium',
        name: 'ci-state',
        isLoopback: true,
      });
      assert.equal(exported?.ok, true);
      const delState = await ctrl.deleteBrowserStorageState?.({ engine: 'chromium', name: 'ci-state' });
      assert.equal(delState?.ok, true);
    } finally {
      await cleanup();
    }
  });

  it('exercises Remote Desktop, MDM loopback guards, service tray toggling, and buildRestartDaemonArgs', async () => {
    const { orchestrator, cleanup } = await createTestOrchestrator();
    try {
      const ctrl = orchestrator.dashboard._controller;

      // Remote Desktop disabled / loopback guard branches
      const mcLogs = await ctrl.getMeshCentralLogs?.({ limit: 10 });
      assert.ok(mcLogs && typeof mcLogs === 'object');
      const installRdBlocked = await ctrl.installRemoteDesktopAgent?.({ isLoopback: false });
      assert.equal(installRdBlocked?.ok, false);
      const uninstallRdBlocked = await ctrl.uninstallRemoteDesktopAgent?.({ isLoopback: false });
      assert.equal(uninstallRdBlocked?.ok, false);
      const rdDevices = await ctrl.listRemoteDesktopDevices?.();
      assert.ok(rdDevices && typeof rdDevices === 'object');
      const rdShares = await ctrl.listRemoteDesktopShares?.();
      assert.ok(rdShares && typeof rdShares === 'object');

      // MDM loopback guards & logs
      const mdmInstallBlocked = await ctrl.installMdmSidecar?.({ isLoopback: false });
      assert.equal(mdmInstallBlocked?.ok, false);
      const mdmUpdateBlocked = await ctrl.updateMdmHelpers?.({ isLoopback: false });
      assert.equal(mdmUpdateBlocked?.ok, false);
      const pickBlocked = await ctrl.pickDownloadFolder?.({ isLoopback: false });
      assert.equal(pickBlocked?.ok, false);
      const mdmLogs = await ctrl.getMdmLogs?.({ limit: 10 });
      assert.ok(mdmLogs && typeof mdmLogs === 'object');

      // Tray toggle
      await assert.rejects(
        () => /** @type {any} */ (ctrl.setServiceTrayEnabled)('unknown-svc', false),
        /Unknown service/i
      );
      const trayOff = await ctrl.setServiceTrayEnabled?.('folder', false);
      assert.ok(trayOff && typeof trayOff === 'object');

      // Additional orchestrator branches (LAN sync, settings, download guards)
      orchestrator._syncDashboardLan(orchestrator.settingsStore.get());
      await orchestrator.applySettings({ autoPauseIdleMinutes: 15, tunnelProvider: 'none' });
      const dlAddErr = await ctrl.addDownloadFromDashboard?.({ url: '' }).catch((e) => ({ error: String(e) }));
      assert.ok(dlAddErr && typeof dlAddErr === 'object');
      const dlActErr = await ctrl
        .actDownloadFromDashboard?.({ action: 'pause', ids: [] })
        .catch((e) => ({ error: String(e) }));
      assert.ok(dlActErr && typeof dlActErr === 'object');
      const dlQueueErr = await ctrl
        .controlDownloadQueueFromDashboard?.({ action: 'start', queue: 'main' })
        .catch((e) => ({ error: String(e) }));
      assert.ok(dlQueueErr && typeof dlQueueErr === 'object');

      // buildRestartDaemonArgs helper
      const daemonArgs = buildRestartDaemonArgs(['node', 'bin/local-mcp.js', 'start', '--no-tray']);
      assert.ok(Array.isArray(daemonArgs));
      assert.ok(daemonArgs.includes('start'));
    } finally {
      await cleanup();
    }
  });
});
