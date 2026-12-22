// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { getFreePort } from '../helpers/test-utils.js';

/**
 * Lightweight orchestrator fixture backed by a temp data dir with stubbed sidecars.
 */
async function createOrchestratorFixture() {
  const rawTmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-cb-'));
  const tmpDir = await realpath(rawTmpDir);
  await mkdir(path.join(tmpDir, 'workspace'), { recursive: true });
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
    execFileFn: async (_file, args) => {
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'cb-host.ts.net.' } }), stderr: '' };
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
  });

  await orchestrator.auditLog.init();
  await orchestrator.recipeStore.load();
  await orchestrator.keyringStore.ensure();
  await orchestrator.oauthServer.load();

  const cleanup = async () => {
    try {
      await orchestrator.stop();
    } catch {
      // ignore
    }
    try {
      orchestrator.folderService.snapshots?.close?.();
    } catch {
      // ignore
    }
    try {
      orchestrator.auditLog.close?.();
    } catch {
      // ignore
    }
    try {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore transient Windows file lock
    }
  };

  return { orchestrator, tmpDir, cleanup };
}

describe('LocalBrowserMcpOrchestrator gateway & dashboard callback branches', () => {
  it('exercises gateway callbacks and UnifiedMcp operatorController callbacks', async () => {
    const { orchestrator, cleanup } = await createOrchestratorFixture();
    try {
      const gw = /** @type {any} */ (orchestrator.gateway);
      assert.equal(typeof gw._restRouter._isOpenApiEnabled('folder'), 'boolean');
      gw._onRateLimitLockout('127.0.0.1', 30);

      const op = /** @type {any} */ (orchestrator.gateway.getUnifiedMcp())._operatorController;
      const status = await op.getOperatorStatus();
      assert.ok(Array.isArray(status.services));
      assert.equal(typeof status.dashboardUrl, 'string');

      const decidedMissing = await op.decideApproval('nonexistent', true, 'test');
      assert.equal(decidedMissing.found, false);

      const revMissing = await op.revokeApprovalGrant('nonexistent');
      assert.equal(revMissing.found, false);

      const revAll = await op.revokeAllApprovalGrants('cleanup');
      assert.equal(typeof revAll.revoked, 'number');

      const upd = await op.updateSettings({ readOnlyMode: true });
      assert.equal(upd.readOnlyMode, true);
      await op.updateSettings({ readOnlyMode: false });

      await assert.rejects(() => op.setServiceEnabled('no-such-svc', false), /Unknown service/);
      const toggled = await op.setServiceEnabled('download', false);
      assert.equal(toggled.id, 'download');
      assert.equal(toggled.enabled, false);
    } finally {
      await cleanup();
    }
  });

  it('exercises terminal preset validation/execution, desktop settings, and remote desktop guards', async () => {
    const { orchestrator, cleanup } = await createOrchestratorFixture();
    try {
      const ctrl = /** @type {any} */ (orchestrator.dashboard._controller);

      // Token rotation
      const rotated = await ctrl.rotateToken();
      assert.ok(typeof rotated.secret === 'string' && rotated.secret.length > 0);

      // Terminal presets validation errors
      await assert.rejects(() => ctrl.updateTerminalPresets([{ name: '', command: 'echo' }]), /cannot be empty/i);
      await assert.rejects(() => ctrl.updateTerminalPresets([{ name: 'p1', command: '' }]), /command cannot be empty/i);
      await assert.rejects(
        () =>
          ctrl.updateTerminalPresets([
            { name: 'dup', command: 'echo' },
            { name: 'DUP', command: 'echo' },
          ]),
        /Duplicate preset name/i
      );

      // Valid preset + runTerminalPreset branches
      const saved = await ctrl.updateTerminalPresets([
        { name: 'node-ver', command: process.execPath, args: ['-e', 'console.log("ok-preset")'] },
      ]);
      assert.equal(saved.presets.length, 1);

      orchestrator.terminalService.readOnly = true;
      await assert.rejects(() => ctrl.runTerminalPreset('node-ver'), /Read-Only mode/i);
      orchestrator.terminalService.readOnly = false;

      await assert.rejects(() => ctrl.runTerminalPreset('does-not-exist'), /Unknown command preset/i);
      const ran = await ctrl.runTerminalPreset('node-ver');
      assert.equal(ran.ok, true);
      assert.match(ran.stdout, /ok-preset/);

      // Desktop settings + conflict lock
      const deskRes = await ctrl.updateDesktopSettings({
        readOnly: true,
        allowScreenCapture: false,
        allowClipboardWrite: false,
        maxImageWidth: 1280,
        imageQuality: 75,
        disabledTools: ['desktop_click'],
        enableOpenApi: true,
      });
      assert.equal(deskRes.ok, true);

      // Remote desktop guards when MeshCentral is not running
      const devices = await ctrl.listRemoteDesktopDevices();
      assert.equal(devices.ok, true);
      assert.deepEqual(devices.devices, []);

      const shares = await ctrl.listRemoteDesktopShares();
      assert.equal(shares.ok, true);
      assert.deepEqual(shares.shares, []);

      const badShareId = await ctrl.revokeRemoteDesktopShare({ shareId: '!', clientIp: '127.0.0.1' });
      assert.equal(badShareId.statusCode, 400);

      const notRunningRevoke = await ctrl.revokeRemoteDesktopShare({ shareId: 'abcd1234', clientIp: '127.0.0.1' });
      assert.equal(notRunningRevoke.statusCode, 503);

      const notRunningRevokeAll = await ctrl.revokeAllRemoteDesktopShares({ clientIp: '127.0.0.1' });
      assert.equal(notRunningRevokeAll.statusCode, 503);

      const logs = await ctrl.getMeshCentralLogs({ limit: 10 });
      assert.equal(logs.ok, true);

      // Busy lock 409 branches
      /** @type {any} */ (orchestrator)._desktopOpPromise = Promise.resolve();
      await assert.rejects(
        () => ctrl.updateDesktopSettings({ meshcentral: { enabled: false } }),
        /already in progress/
      );
      const busyInstall = await ctrl.installRemoteDesktopAgent({ isLoopback: true });
      assert.equal(busyInstall.statusCode, 409);
      const busyUninstall = await ctrl.uninstallRemoteDesktopAgent({ isLoopback: true });
      assert.equal(busyUninstall.statusCode, 409);
      await assert.rejects(() => ctrl.restartMeshCentral(), /already in progress/);
      /** @type {any} */ (orchestrator)._desktopOpPromise = null;
    } finally {
      await cleanup();
    }
  });

  it('exercises MDM, download dashboard, service lifecycle, and tray controller guards', async () => {
    const { orchestrator, cleanup } = await createOrchestratorFixture();
    try {
      const ctrl = /** @type {any} */ (orchestrator.dashboard._controller);

      // MDM & download controller guards
      const selfCheck = await ctrl.runMdmSelfCheck();
      assert.equal(selfCheck.statusCode, 404);

      const nonLoopbackHelpers = await ctrl.updateMdmHelpers({ isLoopback: false });
      assert.equal(nonLoopbackHelpers.statusCode, 403);

      const nonLoopbackPicker = await ctrl.pickDownloadFolder({ isLoopback: false });
      assert.equal(nonLoopbackPicker.statusCode, 403);

      const mdmLogs = await ctrl.getMdmLogs({ limit: 5 });
      assert.equal(mdmLogs.ok, true);

      // addDownloadFromDashboard readOnly & sidecar not running
      orchestrator.downloadService.readOnly = true;
      const dlRo = await ctrl.addDownloadFromDashboard({ url: 'https://example.com/a.zip' });
      assert.equal(dlRo.statusCode, 403);
      orchestrator.downloadService.readOnly = false;

      const dlNotRunning = await ctrl.addDownloadFromDashboard({ url: 'https://example.com/a.zip' });
      assert.equal(dlNotRunning.statusCode, 503);

      // Installing lock 409 guards
      /** @type {any} */ (orchestrator)._mdmInstallPromise = Promise.resolve();
      const restartConflict = await ctrl.restartMdmSidecar();
      assert.equal(restartConflict.statusCode, 409);
      await assert.rejects(() => ctrl.setServiceEnabled('download', false), /in progress/i);
      await assert.rejects(() => ctrl.restartService('download', 'quick'), /in progress/i);
      await assert.rejects(() => ctrl.restartAllServices('full'), /in progress/i);
      /** @type {any} */ (orchestrator)._mdmInstallPromise = null;

      // Unknown service 404 guards
      await assert.rejects(() => ctrl.setServiceEnabled('missing-svc', true), /Unknown service/);
      await assert.rejects(() => ctrl.restartService('missing-svc', 'quick'), /Unknown service/);
      await assert.rejects(() => ctrl.setServiceTrayEnabled('missing-svc', true), /Unknown service/);

      // Service tray toggle when global trayEnabled is false returns warning
      await orchestrator.settingsStore.update({ trayEnabled: false });
      const trayWarn = await ctrl.setServiceTrayEnabled('folder', true);
      assert.equal(trayWarn.id, 'folder');
      assert.match(String(trayWarn.warning || ''), /disabled/i);

      // Quick restart on folder service
      const restarted = await ctrl.restartService('folder', 'quick');
      assert.equal(restarted.id, 'folder');
    } finally {
      await cleanup();
    }
  });

  it('exercises _buildTrayConfig callbacks across all services and orchestrator diagnostics helpers', async () => {
    const { orchestrator, cleanup } = await createOrchestratorFixture();
    try {
      const orch = /** @type {any} */ (orchestrator);

      // Test _buildTrayConfig and onToggleServiceReadOnly across folder, terminal, desktop, download, browser
      for (const svc of [
        orchestrator.folderService,
        orchestrator.terminalService,
        orchestrator.desktopService,
        orchestrator.downloadService,
        orchestrator.browserService,
      ]) {
        const cfg = orch._buildTrayConfig(svc);
        assert.equal(cfg.id, svc.id);
        await cfg.callbacks.onToggleServiceReadOnly();
        await cfg.callbacks.onToggleServiceReadOnly();
      }

      // Global readOnlyMode short-circuits onToggleServiceReadOnly
      await orchestrator.settingsStore.update({ readOnlyMode: true });
      const folderCfg = orch._buildTrayConfig(orchestrator.folderService);
      await folderCfg.callbacks.onToggleServiceReadOnly();
      await folderCfg.callbacks.onToggleReadOnly();
      assert.equal(orchestrator.settingsStore.get().readOnlyMode, false);

      // Pause toggle + quick restart + disable service
      folderCfg.callbacks.onTogglePause();
      assert.equal(orchestrator.proxy.isPaused(), true);
      folderCfg.callbacks.onTogglePause();
      assert.equal(orchestrator.proxy.isPaused(), false);
      await folderCfg.callbacks.onQuickRestart();
      await folderCfg.callbacks.onDisableService();

      // Diagnostics and public URL helper
      orchestrator.dismissDiagnostics();
      const pubBase = orch._getPublicBaseUrl();
      assert.ok(pubBase === null || typeof pubBase === 'string');
      orch._syncTray();
    } finally {
      await cleanup();
    }
  });
});
