// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  buildManualAgentCommand,
  buildWindowsElevatedCommand,
  findLocalMeshAgentBinary,
} from '../../src/local-desktop/meshagent-installer.js';
import {
  buildMeshCentralSpawnArgs,
  isLocalPortOpen,
  killMeshCentralTree,
  matchLocalHostNodeFromDevicesJson,
  MESHCENTRAL_NOT_INSTALLED_MESSAGE,
  MeshCentralManager,
  parseShareIdsFromOutput,
  redactMeshCentralLog,
  waitForLocalPort,
  waitForLocalPortRelease,
} from '../../src/local-desktop/meshcentral-manager.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

/**
 * Creates a fake ChildProcess EventEmitter with piped stdio streams.
 *
 * @param {number} [pid]
 * @returns {import('node:child_process').ChildProcess & { _triggerExit: (code?: number | null, signal?: NodeJS.Signals | null) => void }}
 */
function createFakeChild(pid = 42424) {
  const ee = /** @type {any} */ (new EventEmitter());
  ee.pid = pid;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.exitCode = null;
  ee.signalCode = null;
  ee.kill = () => {
    ee._triggerExit(0, 'SIGTERM');
    return true;
  };
  ee._triggerExit = (/** @type {number | null} */ code = 0, /** @type {NodeJS.Signals | null} */ signal = null) => {
    if (ee.exitCode !== null || ee.signalCode !== null) return;
    ee.exitCode = code;
    ee.signalCode = signal;
    ee.emit('exit', code, signal);
  };
  return ee;
}

describe('MeshCentral Phase 2: MeshCentralManager, LocalDesktopService & Orchestrator wiring', () => {
  it('distinguishes online, offline-enrolled, and foreign nodes in matchLocalHostNodeFromDevicesJson', () => {
    // Foreign only -> not enrolled, not online
    const foreignOnly = matchLocalHostNodeFromDevicesJson(
      JSON.stringify([{ _id: 'node//other', name: 'OTHER-PC', host: 'other-pc.lan', conn: 1 }]),
      'MY-HOST'
    );
    assert.deepEqual(foreignOnly, { localNodeId: null, agentEnrolled: false, agentOnline: false });

    // Local node enrolled but offline (conn === 0)
    const offlineLocal = matchLocalHostNodeFromDevicesJson(
      JSON.stringify([
        { _id: 'node//other', name: 'OTHER-PC', conn: 1 },
        { _id: 'node//local-offline', name: 'MY-HOST', conn: 0 },
      ]),
      'MY-HOST'
    );
    assert.deepEqual(offlineLocal, { localNodeId: 'node//local-offline', agentEnrolled: true, agentOnline: false });

    // Prefers online local node over stale offline duplicate local node
    const mixedLocal = matchLocalHostNodeFromDevicesJson(
      JSON.stringify([
        { _id: 'node//local-stale', name: 'MY-HOST', conn: 0 },
        { _id: 'node//local-live', name: 'my-host.lan', conn: 1 },
      ]),
      'MY-HOST'
    );
    assert.deepEqual(mixedLocal, { localNodeId: 'node//local-live', agentEnrolled: true, agentOnline: true });
  });

  it('redacts sensitive secrets from logs and builds direct-launch args without double supervision', () => {
    const hexKey = 'ef'.repeat(80);
    const sampleUrl = ['https://', '127.0.0.1:4430/?share=abc12345&token=xyz999'].join('');
    const cleaned = redactMeshCentralLog(
      `meshctrl --loginkeyfile C:\\secret\\mcp-loginkey.txt ${sampleUrl} ${hexKey}`,
      ['C:\\secret\\mcp-loginkey.txt']
    );
    assert.doesNotMatch(cleaned, /mcp-loginkey\.txt/);
    assert.doesNotMatch(cleaned, /abc12345/);
    assert.doesNotMatch(cleaned, /xyz999/);
    assert.doesNotMatch(cleaned, new RegExp(hexKey));

    const args = buildMeshCentralSpawnArgs({
      entry: '/app/node_modules/meshcentral/meshcentral.js',
      dataDir: '/data/meshcentral/meshcentral-data',
      filesDir: '/data/meshcentral/meshcentral-files',
      parentPid: 1234,
    });
    assert.ok(args.includes('--disable-proto=delete'));
    assert.ok(args.includes('--launch'));
    assert.ok(args.includes('1234'));

    const shareLine = ['https://', 'host.example.test/?share=share_22222222'].join('');
    assert.deepEqual(parseShareIdsFromOutput(`share_11111111, Guest, 60\n${shareLine}`), [
      'share_11111111',
      'share_22222222',
    ]);
  });

  it('uses the running port/user during restart after port change and ignores stale defaultNodeId when revoking shares', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-portchange-'));
    try {
      const localHost = os.hostname();
      /** @type {Array<{ args: string[], cwd?: string }>} */
      const execCalls = [];
      /** @type {number[]} */
      const releasedPorts = [];
      /** @type {number[]} */
      const waitedPorts = [];
      /** @type {Array<ReturnType<typeof createFakeChild>>} */
      const spawnedChildren = [];

      const mgr = new MeshCentralManager({
        baseDir: tmpDir,
        settings: {
          enabled: true,
          port: 4430,
          loginUser: 'admin',
          defaultNodeId: 'node//stale-preinstalled-id',
        },
        bootstrapFn: async () => ({ skipped: false }),
        ensureDeviceGroupFn: async () => ({ created: false }),
        isPortOpenFn: async () => false,
        waitForPortFn: async (port) => {
          waitedPorts.push(port);
        },
        waitForPortReleaseFn: async (port) => {
          releasedPorts.push(port);
        },
        spawnFn: /** @type {any} */ (
          () => {
            const child = createFakeChild(50000 + spawnedChildren.length);
            spawnedChildren.push(child);
            return child;
          }
        ),
        killTreeFn: async (pid) => {
          const hit = spawnedChildren.find((c) => c.pid === pid);
          hit?._triggerExit(0, 'SIGTERM');
        },
        execFileFn: async (_file, args, opts) => {
          execCalls.push({ args, cwd: opts.cwd });
          if (args.includes('ListDevices')) {
            return {
              stdout: JSON.stringify([
                { _id: 'node//stale-preinstalled-id', name: localHost, conn: 0 },
                { _id: 'node//live-reinstalled-id', name: localHost, conn: 1 },
              ]),
              stderr: '',
            };
          }
          if (args.includes('DeviceSharing') && !args.includes('--remove')) {
            return {
              stdout: 'share_aaa11111, Guest, 60\nshare_bbb22222, Guest2, 60\n',
              stderr: '',
            };
          }
          return { stdout: 'Done.\n', stderr: '' };
        },
      });

      await mgr.start();
      assert.equal(mgr.getSnapshot().state, 'running');
      assert.equal(mgr.getSnapshot().port, 4430);
      assert.equal(mgr.getSnapshot().localNodeId, 'node//live-reinstalled-id');
      assert.equal(mgr.getSnapshot().agentEnrolled, true);
      assert.equal(mgr.getSnapshot().agentOnline, true);

      // Simulate stale cached ID and a port/loginUser change BEFORE restart()
      mgr.setLocalNodeInfo({ localNodeId: 'node//stale-preinstalled-id', agentEnrolled: true, agentOnline: false });
      const { serverSettingsChanged } = mgr.updateSettings({ port: 4435, loginUser: 'opsadmin' });
      assert.equal(serverSettingsChanged, true);

      execCalls.length = 0;
      await mgr.restart();

      // Revocation MUST have queried ListDevices on the OLD running port (4430) with OLD loginUser ('admin'),
      // resolved the live reinstalled node ID, and removed both shares on 4430.
      const listCall = execCalls.find((c) => c.args.includes('ListDevices') && c.args.includes('wss://127.0.0.1:4430'));
      assert.ok(listCall, 'Expected ListDevices revocation probe on running port 4430');
      assert.ok(listCall.args.includes('admin'));

      const removeCalls = execCalls.filter((c) => c.args.includes('--remove'));
      assert.equal(removeCalls.length, 2);
      for (const rc of removeCalls) {
        assert.ok(rc.args.includes('wss://127.0.0.1:4430'), 'Share removal must target running port 4430');
        assert.ok(rc.args.includes('node//live-reinstalled-id'), 'Share removal must target live local node');
        assert.ok(rc.args.includes('admin'), 'Share removal must use running loginUser');
      }

      // Port release must wait on old port 4430, and new start must listen on new port 4435
      assert.deepEqual(releasedPorts, [4430]);
      assert.deepEqual(waitedPorts, [4430, 4435]);
      assert.equal(mgr.getSnapshot().state, 'running');
      assert.equal(mgr.getSnapshot().port, 4435);

      await mgr.stop();
      assert.equal(mgr.getSnapshot().state, 'stopped');
      assert.equal(mgr.getSnapshot().agentOnline, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('halts crash auto-restart after more than 5 crashes within 5 minutes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-crash-'));
    try {
      let haltedMsg = '';
      const mgr = new MeshCentralManager({
        baseDir: tmpDir,
        crashBackoffBaseMs: 5,
        bootstrapFn: async () => {
          throw new Error('simulated crash');
        },
      });
      mgr.on('crash_halted', (msg) => {
        haltedMsg = String(msg);
      });

      // Trigger 6 crash recovery entries directly to verify threshold deterministically
      for (let i = 0; i < 6; i++) {
        mgr._scheduleCrashRecovery(`crash #${i + 1}`);
      }
      assert.match(haltedMsg, /auto-restart halted/i);
      assert.equal(mgr.getSnapshot().state, 'crashed');
      await mgr.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('wires LocalDesktopService for non-blocking start, Quick Restart preservation, and single Full Restart', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-svc-'));
    try {
      let startCalls = 0;
      let stopCalls = 0;
      let revokeCalls = 0;
      /** @type {() => void} */
      let releaseStart = () => {};
      let activeChild = /** @type {ReturnType<typeof createFakeChild> | null} */ (null);

      const mgr = new MeshCentralManager({
        baseDir: tmpDir,
        settings: { enabled: true, port: 4430, lanOnly: true },
        bootstrapFn: async () => {
          startCalls += 1;
          await new Promise((resolve) => {
            releaseStart = () => resolve(undefined);
          });
        },
        ensureDeviceGroupFn: async () => ({ created: false }),
        probeLocalNodeFn: async () => ({
          localNodeId: 'node//local-1',
          agentEnrolled: true,
          agentOnline: true,
        }),
        revokeActiveSharesFn: async () => {
          revokeCalls += 1;
          return { revoked: 1 };
        },
        isPortOpenFn: async () => false,
        waitForPortFn: async () => {},
        waitForPortReleaseFn: async () => {},
        spawnFn: /** @type {any} */ (
          () => {
            activeChild = createFakeChild(61000 + startCalls);
            return activeChild;
          }
        ),
        killTreeFn: async () => {
          stopCalls += 1;
          activeChild?._triggerExit(0, 'SIGTERM');
        },
      });

      const svc = new LocalDesktopService({ meshcentralManager: mgr });

      // start() resolves immediately while MeshCentral bootstrap is still pending
      await svc.start();
      assert.equal(svc.getStatus().state, 'running');
      const detailsStarting = /** @type {any} */ (svc.getStatus().details).meshcentral;
      assert.equal(detailsStarting.state, 'starting');
      assert.equal(detailsStarting.port, 4430);
      assert.equal(detailsStarting.lanOnly, true);

      releaseStart();
      await svc._meshcentralStartPromise;
      const detailsRunning = /** @type {any} */ (svc.getStatus().details).meshcentral;
      assert.equal(detailsRunning.state, 'running');
      assert.equal(detailsRunning.localNodeId, 'node//local-1');
      assert.equal(detailsRunning.agentEnrolled, true);
      assert.equal(detailsRunning.agentOnline, true);
      assert.equal(startCalls, 1);

      // quickRestart() MUST leave MeshCentral running (no stop, no revoke, no new start)
      await svc.quickRestart();
      assert.equal(startCalls, 1);
      assert.equal(stopCalls, 0);
      assert.equal(revokeCalls, 0);
      assert.equal(mgr.getSnapshot().state, 'running');

      // fullRestart() stops once (revoking shares) and starts once (zero double-restart)
      await svc.fullRestart();
      assert.equal(stopCalls, 1);
      assert.equal(revokeCalls, 1);
      assert.equal(startCalls, 2);
      releaseStart();
      await svc._meshcentralStartPromise;
      assert.equal(mgr.getSnapshot().state, 'running');

      await svc.stop();
      assert.equal(stopCalls, 2);
      assert.equal(mgr.getSnapshot().state, 'stopped');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not fail LocalDesktopService.start() when MeshCentral startup fails', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-fail-'));
    try {
      const mgr = new MeshCentralManager({
        baseDir: tmpDir,
        autoRestart: false,
        bootstrapFn: async () => {
          throw new Error('disk full');
        },
      });
      const svc = new LocalDesktopService({ meshcentralManager: mgr });
      await svc.start();
      assert.equal(svc.getStatus().state, 'running');
      await svc._meshcentralStartPromise;
      const mc = /** @type {any} */ (svc.getStatus().details).meshcentral;
      assert.equal(mc.state, 'crashed');
      assert.match(String(mc.lastError), /disk full/);
      await svc.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('syncs services.desktop.meshcentral in Orchestrator.applySettings and restarts only on server-level changes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-orch-'));
    try {
      const config = parseConfig(
        [
          'start',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--playwright-port',
          '19131',
          '--proxy-port',
          '19132',
          '--dashboard-port',
          '19133',
          '--data-dir',
          tmpDir,
        ],
        {}
      );

      let mcStartCount = 0;
      let mcStopCount = 0;
      let mcRestartCount = 0;
      let activeChild = /** @type {ReturnType<typeof createFakeChild> | null} */ (null);

      const mcMgr = new MeshCentralManager({
        baseDir: config.meshcentralDir,
        bootstrapFn: async () => {
          mcStartCount += 1;
        },
        ensureDeviceGroupFn: async () => ({ created: false }),
        probeLocalNodeFn: async () => ({ localNodeId: null, agentEnrolled: false, agentOnline: false }),
        revokeActiveSharesFn: async () => ({ revoked: 0 }),
        isPortOpenFn: async () => false,
        waitForPortFn: async () => {},
        waitForPortReleaseFn: async () => {},
        spawnFn: /** @type {any} */ (
          () => {
            activeChild = createFakeChild(62000 + mcStartCount);
            return activeChild;
          }
        ),
        killTreeFn: async () => {
          mcStopCount += 1;
          activeChild?._triggerExit(0, 'SIGTERM');
        },
      });
      const origRestart = mcMgr.restart.bind(mcMgr);
      mcMgr.restart = async () => {
        mcRestartCount += 1;
        return origRestart();
      };

      const tsMgr = new TailscaleManager({
        httpsPort: 443,
        funnelPath: '/browser',
        proxyPort: 19132,
        execFileFn: async () => ({ stdout: '{}', stderr: '' }),
      });

      const orchestrator = new LocalBrowserMcpOrchestrator({
        config,
        tailscaleManager: tsMgr,
        meshcentralManager: mcMgr,
        llmFetchFn: async () => new Response('', { status: 404 }),
        log: () => {},
      });

      // Default orchestrator constructs MeshCentralManager with config.meshcentralDir when not injected
      const defaultOrch = new LocalBrowserMcpOrchestrator({
        config,
        tailscaleManager: tsMgr,
        log: () => {},
      });
      try {
        assert.equal(defaultOrch.meshcentral.getPaths().baseDir, config.meshcentralDir);

        await orchestrator.desktopService.start();
        await orchestrator.desktopService._meshcentralStartPromise;
        assert.equal(mcStartCount, 1);
        assert.equal(mcMgr.getSnapshot().state, 'running');

        // Session-only change (defaultDurationMinutes) MUST NOT restart MeshCentral
        await orchestrator.applySettings({
          services: { desktop: { meshcentral: { defaultDurationMinutes: 30, interactiveControl: false } } },
        });
        assert.equal(mcRestartCount, 0);
        assert.equal(mcMgr.getSettings().defaultDurationMinutes, 30);
        assert.equal(mcMgr.getSettings().interactiveControl, false);

        // Server-level change (port/lanOnly/externalHost) MUST restart MeshCentral once
        await orchestrator.applySettings({
          services: { desktop: { meshcentral: { port: 4436, lanOnly: false, externalHost: 'desktop.lan' } } },
        });
        assert.equal(mcRestartCount, 1);
        assert.equal(mcMgr.getSnapshot().port, 4436);
        assert.equal(mcMgr.getSnapshot().lanOnly, false);

        // Disabling meshcentral MUST stop MeshCentral without restarting
        await orchestrator.applySettings({
          services: { desktop: { meshcentral: { enabled: false } } },
        });
        assert.equal(mcRestartCount, 1);
        assert.equal(mcMgr.getSnapshot().state, 'stopped');
        assert.ok(mcStopCount >= 2);
      } finally {
        await orchestrator.desktopService.stop();
        await orchestrator.folderService.stop();
        await orchestrator.terminalService.stop();
        orchestrator.auditLog.close();
        await defaultOrch.desktopService.stop();
        await defaultOrch.folderService.stop();
        await defaultOrch.terminalService.stop();
        defaultOrch.auditLog.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('transitions cleanly to not_installed without throwing when MeshCentral package is missing while LocalDesktopService stays running', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-notinstalled-'));
    try {
      /** @type {string[]} */
      const states = [];
      let restartEvents = 0;

      const mgr = new MeshCentralManager({
        baseDir: tmpDir,
        meshcentralEntry: path.join(tmpDir, 'missing-node_modules', 'meshcentral', 'meshcentral.js'),
        crashBackoffBaseMs: 5,
      });
      mgr.on('state', (snap) => {
        states.push(snap.state);
      });
      mgr.on('restarting', () => {
        restartEvents += 1;
      });
      mgr.on('crash_halted', () => {
        restartEvents += 1;
      });

      const initialSnap = mgr.getSnapshot();
      assert.equal(initialSnap.state, 'not_installed');
      assert.equal(initialSnap.installed, false);
      assert.equal(initialSnap.agentEnrolled, false);
      assert.equal(initialSnap.agentOnline, false);
      assert.equal(initialSnap.localNodeId, null);
      assert.equal(initialSnap.lastError, MESHCENTRAL_NOT_INSTALLED_MESSAGE);

      // Even if stale node info is pushed, snapshot hides enrollment while not installed
      mgr.setLocalNodeInfo({ localNodeId: 'node//stale', agentEnrolled: true, agentOnline: true });
      assert.equal(mgr.getSnapshot().localNodeId, null);
      assert.equal(mgr.getSnapshot().agentEnrolled, false);
      assert.equal(mgr.getSnapshot().agentOnline, false);

      // start() resolves cleanly without throwing or triggering crash recovery
      await mgr.start();
      assert.equal(mgr.getSnapshot().state, 'not_installed');
      assert.equal(mgr.getSnapshot().installed, false);
      assert.equal(restartEvents, 0);
      assert.ok(states.includes('not_installed'));

      // stop() preserves not_installed instead of transitioning to stopped
      await mgr.stop();
      assert.equal(mgr.getSnapshot().state, 'not_installed');

      // LocalDesktopService remains 'running' for clipboard/screenshot/window tools while reporting meshcentral not_installed
      const svc = new LocalDesktopService({ meshcentralManager: mgr });
      await svc.start();
      await svc._meshcentralStartPromise;
      try {
        const status = svc.getStatus();
        assert.equal(status.state, 'running');
        const mcDetails = /** @type {any} */ (status.details).meshcentral;
        assert.equal(mcDetails.state, 'not_installed');
        assert.equal(mcDetails.installed, false);
        assert.equal(mcDetails.agentEnrolled, false);
        assert.equal(mcDetails.agentOnline, false);

        const rdStatus = /** @type {any} */ (
          await svc.callTool('remote_desktop_status', {}, { scopes: ['desktop:read'] })
        );
        assert.equal(rdStatus.state, 'not_installed');
        assert.equal(rdStatus.agentEnrolled, false);
        assert.equal(rdStatus.agentOnline, false);

        await assert.rejects(
          () => svc.callTool('remote_desktop_devices', {}, { scopes: ['desktop:read'] }),
          /not installed/i
        );
      } finally {
        await svc.stop();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('meshagent-installer and meshcentral-manager helpers cover edge cases, port polling, and tree kill', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ma-cov-'));
    try {
      const cmd = buildWindowsElevatedCommand('C:\\MeshAgent\\MeshAgent.exe', '-fullinstall');
      assert.ok(cmd.includes('Start-Process') && cmd.includes('-fullinstall'));

      const manual = buildManualAgentCommand({ action: 'install', installersDir: tmpDir });
      assert.ok(typeof manual === 'string' && manual.length > 0);

      const found = await findLocalMeshAgentBinary({
        installersDir: tmpDir,
        platform: 'win32',
        existsSyncFn: () => false,
      });
      assert.equal(found, null);

      assert.ok(typeof MESHCENTRAL_NOT_INSTALLED_MESSAGE === 'string' && MESHCENTRAL_NOT_INSTALLED_MESSAGE.length > 0);
      assert.equal(await isLocalPortOpen(1, 50), false);
      assert.doesNotThrow(() => killMeshCentralTree(0));
      assert.doesNotThrow(() => killMeshCentralTree(-1));

      const redacted = redactMeshCentralLog('Login with pass=mysecret123 and token=abc', ['mysecret123']);
      assert.ok(!redacted.includes('mysecret123') && redacted.includes('[REDACTED]'));

      const args = buildMeshCentralSpawnArgs({
        entry: '/mc/meshcentral.js',
        dataDir: '/tmp/mc-data',
        filesDir: '/tmp/mc-files',
      });
      assert.ok(args.includes('/mc/meshcentral.js') && args.includes('--datapath') && args.includes('/tmp/mc-data'));

      const ids = parseShareIdsFromOutput('Share ID: abc123\nShare ID: def456\nShare ID: abc123\n');
      assert.ok(ids.includes('abc123') && ids.includes('def456'));

      let calls = 0;
      await assert.doesNotReject(() =>
        waitForLocalPort(
          4430,
          500,
          () => null,
          async () => {
            calls += 1;
            return calls >= 2;
          }
        )
      );
      await assert.rejects(
        () =>
          waitForLocalPort(
            4430,
            500,
            () => 'aborted',
            async () => false
          ),
        /abort/i
      );
      await assert.doesNotReject(() => waitForLocalPortRelease(4430, 500, async () => false));

      assert.equal(matchLocalHostNodeFromDevicesJson('not-json', 'myhost').localNodeId, null);
      assert.equal(matchLocalHostNodeFromDevicesJson('[]', 'myhost').localNodeId, null);
      const devices = JSON.stringify([
        { _id: 'node//foreign', name: 'otherhost', conn: 1 },
        { _id: 'node//local-off', name: 'myhost', conn: 0 },
        { _id: 'node//local-on', name: 'MYHOST', conn: 1 },
      ]);
      const match = matchLocalHostNodeFromDevicesJson(devices, 'myhost');
      assert.equal(match.localNodeId, 'node//local-on');
      assert.equal(match.agentOnline, true);

      const mgr = new MeshCentralManager({ settings: { enabled: false, port: 4430 } });
      assert.equal(mgr._state, 'stopped');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
