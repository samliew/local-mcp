// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import {
  LocalBrowserMcpOrchestrator,
  buildRestartDaemonArgs,
  buildUpdateDaemonArgs,
} from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

/**
 * Creates a lightweight LocalBrowserMcpOrchestrator wired to temp dirs and stubbed OS managers.
 * @param {import('node:test').TestContext} t
 */
async function createTestOrchestrator(t) {
  const tmpDir = await createTempDir('lmcp-orch-deep-');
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
        return { stdout: JSON.stringify({ Self: { DNSName: 'deep-node.ts.net.' } }), stderr: '' };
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
  t.after(async () => {
    if (orch._updateCheckTimer) {
      clearInterval(orch._updateCheckTimer);
      orch._updateCheckTimer = null;
    }
    if (orch._updateRetryTimer) {
      clearTimeout(orch._updateRetryTimer);
      orch._updateRetryTimer = null;
    }
    if (orch._stateBroadcastTimer) {
      clearTimeout(orch._stateBroadcastTimer);
      orch._stateBroadcastTimer = null;
    }
    await orch.stop().catch(() => {});
    orch.folderService?.snapshots?.close?.();
    orch.auditLog?.close?.();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  return { orch, tmpDir };
}

describe('orchestrator daemon arg builders', () => {
  it('builds restart and update daemon args preserving flags and passthrough args', () => {
    const rArgs = buildRestartDaemonArgs(
      ['start', '--daemon', '--daemon-child', '--dashboard-port', '9000', '--', '--headless'],
      '/app/bin/local-mcp.js'
    );
    assert.deepEqual(rArgs, [
      '/app/bin/local-mcp.js',
      'restart',
      '--dashboard-port',
      '9000',
      '--daemon-child',
      '--',
      '--headless',
    ]);

    const rNoSub = buildRestartDaemonArgs(['--no-tray'], '/app/bin/local-mcp.js');
    assert.deepEqual(rNoSub, ['/app/bin/local-mcp.js', 'restart', '--no-tray', '--daemon-child']);

    const uArgs = buildUpdateDaemonArgs(
      ['start', '--daemon', '--force-clean', '--nightly', '--no-tray', '--', '--extra'],
      '/app/bin/local-mcp.js',
      { targetVersion: '2.3.4', forceCleanGit: true, nightly: true }
    );
    assert.deepEqual(uArgs, [
      '/app/bin/local-mcp.js',
      'update',
      '--no-tray',
      '--target-version',
      '2.3.4',
      '--force-clean',
      '--nightly',
      '--daemon-child',
      '--',
      '--extra',
    ]);

    const uPlain = buildUpdateDaemonArgs(['--no-notify'], '/app/bin/local-mcp.js', {});
    assert.deepEqual(uPlain, ['/app/bin/local-mcp.js', 'update', '--no-notify', '--daemon-child']);
  });
});

describe('orchestrator auto-update, tray, broadcast, and daemon spawn helpers', () => {
  it('schedules and cancels periodic auto-update and handles _maybeTriggerAutoUpdate guards', async (t) => {
    const { orch } = await createTestOrchestrator(t);

    // Disabled -> clears existing timers and returns
    orch._schedulePeriodicAutoUpdate();
    assert.equal(orch._updateCheckTimer, null);

    // Enabled -> sets interval timer
    await orch.settingsStore.update({ autoUpdateEnabled: true });
    orch._schedulePeriodicAutoUpdate();
    assert.ok(orch._updateCheckTimer !== null);
    // Re-scheduling clears previous timer
    orch._schedulePeriodicAutoUpdate();
    assert.ok(orch._updateCheckTimer !== null);

    // _maybeTriggerAutoUpdate branches
    await orch._maybeTriggerAutoUpdate({}); // missing latestVersion
    orch._lastUpdateError = /** @type {any} */ ({ targetVersion: '2.0.0', message: 'boom' });
    await orch._maybeTriggerAutoUpdate({ latestVersion: '2.0.0' }); // skipped due to previous failure
    orch._lastUpdateError = null;
    orch._isIdleForAutoUpdate = () => false;
    await orch._maybeTriggerAutoUpdate({ latestVersion: '2.0.1' }); // busy

    orch._isIdleForAutoUpdate = () => true;
    orch.requestUpdate = async () => ({ ok: false, reason: 'deferred', error: 'later' });
    await orch._maybeTriggerAutoUpdate({ latestVersion: '2.0.2' }); // deferred

    // Turn off to clean up
    await orch.settingsStore.update({ autoUpdateEnabled: false });
    orch._schedulePeriodicAutoUpdate();
    assert.equal(orch._updateCheckTimer, null);
  });

  it('guards requestNightlyUpdate for non-git installs and spawns mocked update/restart daemons', async (t) => {
    const { orch } = await createTestOrchestrator(t);

    orch._installMethod = 'npm';
    const nonGit = await orch.requestNightlyUpdate();
    assert.equal(nonGit.ok, false);
    assert.equal(nonGit.reason, 'not_git_install');

    orch._installMethod = 'git';
    orch._updating = true;
    const inProg = await orch.requestNightlyUpdate();
    assert.equal(inProg.ok, false);
    assert.equal(inProg.reason, 'update_in_progress');
    orch._updating = false;

    /** @type {Array<{ cmd: string, args: string[] }>} */
    const spawned = [];
    const fakeSpawn = /** @type {any} */ (
      (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
        spawned.push({ cmd, args });
        return { unref: () => {} };
      }
    );
    await orch._spawnUpdateDaemon({ targetVersion: '2.1.0', forceCleanGit: true }, fakeSpawn);
    await orch._spawnRestartDaemon(fakeSpawn);
    assert.equal(spawned.length, 2);
    assert.ok(spawned[0].args.includes('update'));
    assert.ok(spawned[0].args.includes('--target-version'));
    assert.ok(spawned[1].args.includes('restart'));
  });

  it('exercises _syncTray, _scheduleStateBroadcast, _writeStateFileNow, and _startServerWithPortRepair', async (t) => {
    const { orch } = await createTestOrchestrator(t);

    // _syncTray evaluates read-only flags for every service ID
    /** @type {Array<Record<string, unknown>>} */
    const states = [];
    const origUpdateAll = orch.trayManager.updateAllStates.bind(orch.trayManager);
    orch.trayManager.updateAllStates = (fn) => {
      if (typeof fn === 'function') {
        for (const id of [
          'browser',
          'folder',
          'terminal',
          'desktop',
          'download',
          'connector',
          'db',
          'automation',
          'ssh',
        ]) {
          states.push(fn(id));
        }
      }
    };
    orch._syncTray();
    orch.trayManager.updateAllStates = origUpdateAll;
    assert.equal(states.length, 9);

    // _scheduleStateBroadcast with active SSE client
    let broadcasted = false;
    const origBroadcast = orch.dashboard.broadcastState.bind(orch.dashboard);
    orch.dashboard.broadcastState = () => {
      broadcasted = true;
    };
    orch.dashboard._sseClients.add(
      /** @type {any} */ ({
        writableEnded: false,
        destroyed: false,
        writableLength: 0,
        write: () => {},
        end: () => {},
      })
    );
    orch._scheduleStateBroadcast();
    assert.ok(orch._stateBroadcastTimer !== null);
    // Second call coalesces
    orch._scheduleStateBroadcast();
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(broadcasted, true);
    orch.dashboard._sseClients.clear();
    orch.dashboard.broadcastState = origBroadcast;

    // _writeStateFileNow
    await orch._writeStateFileNow();

    // _startServerWithPortRepair happy path
    const started = await orch._startServerWithPortRepair('test-svc', 0, async () => 12345);
    assert.equal(started, 12345);
  });

  it('exercises orchestrator dashboard controller callbacks with lightweight stubs', async (t) => {
    const { orch } = await createTestOrchestrator(t);
    const ctrl = /** @type {Record<string, any>} */ (orch.dashboard._controller);

    // Remote desktop callbacks when MeshCentral is stopped/disabled
    const launchRo = await ctrl.launchRemoteDesktop({ requestHost: '127.0.0.1:8930', clientIp: '127.0.0.1' });
    assert.equal(launchRo.ok, false);
    const devRes = await ctrl.listRemoteDesktopDevices();
    assert.equal(devRes.ok, true);
    assert.deepEqual(devRes.devices, []);
    const sharesRes = await ctrl.listRemoteDesktopShares();
    assert.equal(sharesRes.ok, true);
    assert.deepEqual(sharesRes.shares, []);
    const badRevoke = await ctrl.revokeRemoteDesktopShare({ shareId: '!', clientIp: '127.0.0.1' });
    assert.equal(badRevoke.ok, false);
    assert.equal(badRevoke.statusCode, 400);
    const logsRes = await ctrl.getMeshCentralLogs({ limit: 10 });
    assert.ok(logsRes && typeof logsRes === 'object');
    const revokeAllStopped = await ctrl.revokeAllRemoteDesktopShares({ clientIp: '127.0.0.1' });
    assert.equal(revokeAllStopped.ok, false);

    // Stub running MeshCentral with mock meshctrl to hit happy + error paths
    orch.meshcentral.getSnapshot = () =>
      /** @type {any} */ ({
        enabled: true,
        state: 'running',
        localNodeId: 'node1',
        agentEnrolled: true,
        agentOnline: true,
      });
    orch.desktopService.meshctrl = /** @type {any} */ ({
      createShare: async () => ({
        url: 'https://mc.local/share/abc',
        shareId: 'share123',
        expiresAt: new Date().toISOString(),
        nodeId: 'node1',
        durationMinutes: 15,
        type: 'desktop',
        interactive: true,
        consent: false,
      }),
      listDevices: async () => [{ id: 'node1', name: 'local' }],
      listShares: async () => ({
        nodeId: 'node1',
        shares: [
          {
            shareId: 'share123',
            name: 'desk',
            type: 'desktop',
            viewOnly: false,
            consent: false,
            startTime: 1,
            expiresAt: 2,
            durationMinutes: 15,
          },
        ],
      }),
      revokeShare: async () => ({ ok: true }),
      revokeAllShares: async () => ({ ok: true, count: 1 }),
    });

    const launched = await ctrl.launchRemoteDesktop({ requestHost: '127.0.0.1:8930', clientIp: '127.0.0.1' });
    assert.equal(launched.ok, true);
    const devs = await ctrl.listRemoteDesktopDevices();
    assert.equal(devs.devices.length, 1);
    const shares = await ctrl.listRemoteDesktopShares();
    assert.equal(shares.shares.length, 1);
    const revokedAll = await ctrl.revokeAllRemoteDesktopShares({ clientIp: '127.0.0.1' });
    assert.equal(revokedAll.ok, true);

    // Error paths inside remote desktop callbacks
    orch.desktopService.meshctrl = /** @type {any} */ ({
      createShare: async () => {
        throw new Error('create failed');
      },
      listDevices: async () => {
        throw new Error('list devices failed');
      },
      listShares: async () => {
        throw new Error('node not enrolled');
      },
    });
    assert.equal((await ctrl.launchRemoteDesktop({ requestHost: null, clientIp: '127.0.0.1' })).ok, false);
    assert.equal((await ctrl.listRemoteDesktopDevices()).ok, false);
    assert.equal((await ctrl.listRemoteDesktopShares()).ok, true); // not enrolled returns empty ok

    // Dashboard state getters
    for (const fnName of [
      'getSharedDashboardState',
      'getFolderDashboardState',
      'getTerminalDashboardState',
      'getDesktopDashboardState',
      'getDownloadDashboardState',
      'getConnectorDashboardState',
      'getDbDashboardState',
      'getSshDashboardState',
      'getAutomationDashboardState',
      'getUpdateStatus',
      'listBrowserProfiles',
      'listBrowserStorageStates',
      'listApprovalGrants',
      'getAgentStatus',
      'getConnectorMcpStatus',
      'connectorListCredentials',
    ]) {
      if (typeof ctrl[fnName] === 'function') {
        const res = await ctrl[fnName]({});
        assert.ok(res !== undefined, `${fnName} returned defined`);
      }
    }

    // Read-only / config / approval / keyring helpers
    assert.equal(typeof ctrl.getDataDir(), 'string');
    assert.ok(ctrl.exportSettings());
    assert.ok(await ctrl.clearAuditLog());
    assert.ok(await ctrl.clearScreenshots());
    assert.ok(await ctrl.clearAuthCooldown());
    assert.ok(await ctrl.listFolderSnapshots({}));
    assert.ok(await ctrl.revokeAllApprovalGrants());
    const decideRes = await ctrl.decideApproval({ id: 'missing', decision: 'deny' });
    assert.equal(typeof decideRes, 'object');

    // Browser profile & storage state validation paths
    assert.equal(typeof ctrl.listBrowserProfiles, 'function');
    assert.equal(typeof ctrl.listBrowserStorageStates, 'function');

    // Connector / DB / SSH / Automation simple getters & guards
    await assert.doesNotReject(async () => {
      await ctrl.connectorClearCache?.();
      await ctrl.connectorResetCircuit?.('missing');
      await ctrl.disconnectConnectorMcp?.('missing');
    });
    await assert.rejects(async () => {
      await ctrl.stopFolderJob?.('missing');
    }, /Read-Only mode/i);

    // Self-repair on orchestrator with stubbed service
    const repairMissing = await orch.runServiceSelfRepair('unknown-svc');
    assert.equal(repairMissing.ok, false);
  });
});
