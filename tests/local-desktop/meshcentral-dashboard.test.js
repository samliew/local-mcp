// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import stripAnsi from 'strip-ansi';
import { renderDesktopDashboardView } from '../../src/local-desktop/dashboard-view.js';
import {
  buildWindowsElevatedCommand,
  installLocalMeshAgent,
  uninstallLocalMeshAgent,
} from '../../src/local-desktop/meshagent-installer.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { MeshCtrlClient } from '../../src/local-desktop/meshctrl-client.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { parseConfig } from '../../src/shared/config.js';
import { resolveServiceStatusPill } from '../../src/shared/dashboard-shell.js';
import { DesktopTray } from '../../src/shared/desktop-tray.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { DEFAULT_MESHCENTRAL_SETTINGS } from '../../src/shared/settings-store.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { renderOverviewView } from '../../src/shared/tui/views/overview.js';

/**
 * Helper to build URLs dynamically in tests.
 *
 * @param {'http' | 'https'} proto
 * @param {string} hostPort
 * @param {string} [suffix]
 * @returns {string}
 */
function mkUrl(proto, hostPort, suffix = '') {
  return [`${proto}:`, '//', hostPort, suffix].join('');
}

/**
 * Issues a raw HTTP request to loopback dashboard with explicit Host/Origin headers.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {Record<string, string>} [headers]
 * @param {string} [body]
 * @returns {Promise<{ statusCode: number, body: string }>}
 */
function rawReq(port, method, reqPath, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Creates a fake ChildProcess EventEmitter for MeshCentralManager tests.
 *
 * @param {number} [pid]
 */
function createFakeChild(pid = 51515) {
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

describe('MeshCentral Phase 4: MeshAgent installer, /api/desktop/remote/* routes & /desktop UI', () => {
  it('enforces loopback-only access, checks prerequisites, and invokes elevated -fullinstall / -fulluninstall safely', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-inst-'));
    try {
      assert.equal(
        buildWindowsElevatedCommand("C:\\Program Files\\Sam's Agent\\MeshAgent.exe", '-fullinstall'),
        "Start-Process -FilePath 'C:\\Program Files\\Sam''s Agent\\MeshAgent.exe' -ArgumentList '-fullinstall' -Verb RunAs -Wait"
      );
      assert.throws(() => buildWindowsElevatedCommand('C:\\bad\npath.exe', '-fullinstall'), /Invalid/);

      const localHost = os.hostname();
      const hexGroup = 'b'.repeat(64);
      let enrolledOnline = false;
      /** @type {Array<{ file: string, args: string[] }>} */
      const psCalls = [];

      const snap = {
        state: /** @type {'stopped' | 'running'} */ ('stopped'),
        enabled: true,
        port: 4430,
        lanOnly: true,
        externalHost: '',
        lastError: null,
        pid: 123,
        restartCount: 0,
        localNodeId: /** @type {string | null} */ (null),
        agentEnrolled: false,
        agentOnline: false,
        baseDir: tmpDir,
        dataDir: path.join(tmpDir, 'meshcentral-data'),
        loginKeyFile: path.join(tmpDir, 'meshcentral-data', 'mcp-loginkey.txt'),
      };
      let managerRestartCalls = 0;
      const fakeMgr = /** @type {any} */ ({
        getSnapshot: () => ({ ...snap }),
        getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS }),
        getPaths: () => ({
          baseDir: tmpDir,
          dataDir: snap.dataDir,
          filesDir: path.join(tmpDir, 'meshcentral-files'),
          installersDir: path.join(tmpDir, 'installers'),
          configFile: path.join(snap.dataDir, 'config.json'),
          loginKeyFile: snap.loginKeyFile,
          dbFile: path.join(snap.dataDir, 'meshcentral.db'),
        }),
        setLocalNodeInfo: (
          /** @type {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }} */ info
        ) => {
          snap.localNodeId = info.localNodeId;
          snap.agentEnrolled = info.agentEnrolled;
          snap.agentOnline = Boolean(info.agentOnline);
        },
        restart: async () => {
          managerRestartCalls += 1;
        },
      });

      const client = new MeshCtrlClient({
        manager: fakeMgr,
        baseDir: tmpDir,
        getHostname: () => localHost,
        execFileFn: async (_file, args) => {
          if (args.includes('ListDeviceGroups')) {
            return { stdout: JSON.stringify([{ _id: `mesh//${hexGroup}`, name: 'Local MCP' }]), stderr: '' };
          }
          if (args.includes('AgentDownload')) {
            const err = /** @type {Error & { stdout?: string, stderr?: string }} */ (new Error('exit 1'));
            err.stdout = 'Downloaded 12345 byte(s) to "meshagent64-LocalMCP.exe"\n';
            err.stderr = '';
            throw err;
          }
          if (args.includes('ListDevices')) {
            return {
              stdout: JSON.stringify(enrolledOnline ? [{ _id: 'node//local-new', name: localHost, conn: 1 }] : []),
              stderr: '',
            };
          }
          return { stdout: '', stderr: '' };
        },
      });

      // 1. Non-loopback LAN request rejected with 403 + loopback_required + manualCommand
      const lanBlockedInstall = await installLocalMeshAgent({
        manager: fakeMgr,
        client,
        isLoopback: false,
        dashboardPort: 8933,
        platform: 'win32',
      });
      assert.equal(lanBlockedInstall.ok, false);
      assert.equal(lanBlockedInstall.statusCode, 403);
      assert.equal(lanBlockedInstall.reason, 'loopback_required');
      assert.ok(lanBlockedInstall.manualCommand);
      assert.ok(Array.isArray(lanBlockedInstall.steps) && lanBlockedInstall.steps.length > 0);

      const lanBlockedUninstall = await uninstallLocalMeshAgent({
        manager: fakeMgr,
        client,
        isLoopback: false,
        dashboardPort: 8933,
        platform: 'win32',
      });
      assert.equal(lanBlockedUninstall.ok, false);
      assert.equal(lanBlockedUninstall.statusCode, 403);
      assert.equal(lanBlockedUninstall.reason, 'loopback_required');
      assert.ok(lanBlockedUninstall.manualCommand);

      // 2. Loopback while MeshCentral stopped returns 409 prerequisites_missing
      const missingPrereq = await installLocalMeshAgent({
        manager: fakeMgr,
        client,
        isLoopback: true,
        platform: 'win32',
      });
      assert.equal(missingPrereq.ok, false);
      assert.equal(missingPrereq.statusCode, 409);
      assert.equal(missingPrereq.reason, 'prerequisites_missing');

      // 3. Loopback while MeshCentral running provisions Tailscale TLS cert, restarts MC once if updated,
      //    downloads agent, and runs elevated -fullinstall
      snap.state = 'running';
      const installed = await installLocalMeshAgent({
        manager: fakeMgr,
        client,
        isLoopback: true,
        platform: 'win32',
        pollAttempts: 2,
        pollIntervalMs: 5,
        provisionTailscaleCertFn: async () => ({
          provisioned: true,
          updated: true,
          skipped: false,
          dnsName: 'sam-pc.tail.ts.net',
          reason: 'provisioned',
        }),
        execFileFn: async (file, args) => {
          psCalls.push({ file, args });
          if (args.includes('-EncodedCommand')) {
            const cmd = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
            if (cmd.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
            if (cmd.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          }
          enrolledOnline = true;
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(installed.ok, true);
      assert.equal(installed.statusCode, 200);
      assert.equal(installed.agentOnline, true);
      assert.equal(installed.localNodeId, 'node//local-new');
      assert.equal(managerRestartCalls, 1);
      assert.equal(installed.tlsCert?.provisioned, true);
      assert.equal(installed.tlsCert?.dnsName, 'sam-pc.tail.ts.net');
      assert.ok(psCalls.length >= 1);
      const runAsCall = psCalls.find((c) => {
        const idx = c.args.indexOf('-EncodedCommand');
        if (idx === -1 || typeof c.args[idx + 1] !== 'string') return false;
        const script = Buffer.from(c.args[idx + 1], 'base64').toString('utf16le');
        return script.includes('-Verb RunAs');
      });
      assert.ok(runAsCall, 'expected an encoded PowerShell -Verb RunAs call');
      assert.match(runAsCall.file, /powershell\.exe$/i);
      const encIdx = runAsCall.args.indexOf('-EncodedCommand');
      const decoded = Buffer.from(runAsCall.args[encIdx + 1], 'base64').toString('utf16le');
      assert.match(decoded, /-fullinstall/);
      assert.match(decoded, /-Verb RunAs/);

      // 3b. Failed UAC install after download returns manualCommand pointing to the actual downloaded binary
      const uacCancelled = await installLocalMeshAgent({
        manager: fakeMgr,
        client,
        isLoopback: true,
        platform: 'win32',
        execFileFn: async (_file, args) => {
          if (args.includes('-EncodedCommand')) {
            const cmd = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
            if (cmd.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
            if (cmd.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
            throw new Error('The operation was canceled by the user');
          }
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(uacCancelled.ok, false);
      assert.equal(uacCancelled.statusCode, 409);
      assert.equal(uacCancelled.reason, 'elevation_cancelled');
      assert.match(String(uacCancelled.manualCommand), /meshagent64-LocalMCP\.exe/);

      // 4. Loopback uninstall runs elevated -fulluninstall and updates state
      const uninstalled = await uninstallLocalMeshAgent({
        manager: fakeMgr,
        client,
        isLoopback: true,
        platform: 'win32',
        existsSyncFn: (p) => p.endsWith('MeshAgent.exe'),
        pollAttempts: 2,
        pollIntervalMs: 5,
        execFileFn: async (file, args) => {
          psCalls.push({ file, args });
          if (args.includes('-EncodedCommand')) {
            const cmd = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
            if (cmd.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
            if (cmd.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          }
          enrolledOnline = false;
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(uninstalled.ok, true);
      assert.equal(uninstalled.uninstalled, true);
      assert.equal(uninstalled.agentOnline, false);
      const uninstallCall = psCalls.find((c) => {
        const idx = c.args.indexOf('-EncodedCommand');
        if (idx === -1 || typeof c.args[idx + 1] !== 'string') return false;
        return Buffer.from(c.args[idx + 1], 'base64')
          .toString('utf16le')
          .includes('-fulluninstall');
      });
      assert.ok(uninstallCall, 'expected an encoded PowerShell -fulluninstall call');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles /api/desktop/remote/* routes with Read-Only block, always-allowed revoke-all, redacted audit, and config.json sync', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-api-'));
    try {
      const localHost = os.hostname();
      const rawShareUrl = mkUrl('https', '127.0.0.1:4430', '/?c=topSecretToken555&share=sh_api01');
      let mcRestartCount = 0;
      let sharesRevoked = 0;
      let activeChild = /** @type {ReturnType<typeof createFakeChild> | null} */ (null);

      const config = parseConfig(
        [
          'start',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--playwright-port',
          '19231',
          '--proxy-port',
          '19232',
          '--dashboard-port',
          '19233',
          '--data-dir',
          tmpDir,
        ],
        {}
      );

      const mcMgr = new MeshCentralManager({
        baseDir: config.meshcentralDir,
        bootstrapFn: async () => {},
        ensureDeviceGroupFn: async () => ({ created: false }),
        probeLocalNodeFn: async () => ({
          localNodeId: 'node//local-api',
          agentEnrolled: true,
          agentOnline: true,
        }),
        revokeActiveSharesFn: async () => ({ revoked: 0 }),
        isPortOpenFn: async () => false,
        waitForPortFn: async () => {},
        waitForPortReleaseFn: async () => {},
        spawnFn: /** @type {any} */ (
          () => {
            activeChild = createFakeChild(63100 + mcRestartCount);
            return activeChild;
          }
        ),
        killTreeFn: async () => {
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
        proxyPort: 19232,
        execFileFn: async () => ({ stdout: '{}', stderr: '' }),
      });

      const orchestrator = new LocalBrowserMcpOrchestrator({
        config,
        tailscaleManager: tsMgr,
        meshcentralManager: mcMgr,
        llmFetchFn: async () => new Response('', { status: 404 }),
        log: () => {},
      });

      // Inject mock MeshCtrlClient onto desktopService
      orchestrator.desktopService.meshctrl = new MeshCtrlClient({
        manager: mcMgr,
        baseDir: config.meshcentralDir,
        getSettings: () => orchestrator.settingsStore.get().services.desktop.meshcentral,
        getHostname: () => localHost,
        execFileFn: async (_file, args) => {
          if (args.includes('ListDevices')) {
            return {
              stdout: JSON.stringify([{ _id: 'node//local-api', name: localHost, host: localHost, conn: 1 }]),
              stderr: '',
            };
          }
          if (args.includes('DeviceSharing') && args.includes('--add')) {
            return { stdout: `ID: sh_api01\nURL: ${rawShareUrl}\n`, stderr: '' };
          }
          if (args.includes('DeviceSharing') && args.includes('--remove')) {
            sharesRevoked += 1;
            return { stdout: 'OK\n', stderr: '' };
          }
          if (args.includes('DeviceSharing')) {
            return {
              stdout: [
                '----------',
                'Identifier:   sh_api01',
                'Type:         Desktop + Files',
                'Guest Name:   Local MCP User',
                'User Consent: Desktop Notify, Files Notify',
                'Duration:     60 minutes',
                `URL:          ${rawShareUrl}`,
              ].join('\n'),
              stderr: '',
            };
          }
          return { stdout: 'OK\n', stderr: '' };
        },
      });

      try {
        await orchestrator.desktopService.start();
        await orchestrator.desktopService._meshcentralStartPromise;
        const dashPort = await orchestrator.dashboard.start();
        const origin = mkUrl('http', `127.0.0.1:${dashPort}`);
        const postHeaders = {
          host: `127.0.0.1:${dashPort}`,
          origin,
          'content-type': 'application/json',
        };

        // 1. GET /api/desktop/remote/devices
        const devRes = await rawReq(dashPort, 'GET', '/api/desktop/remote/devices', { host: `127.0.0.1:${dashPort}` });
        assert.equal(devRes.statusCode, 200);
        const devJson = JSON.parse(devRes.body);
        assert.equal(devJson.ok, true);
        assert.equal(devJson.agentOnline, true);
        assert.equal(devJson.localNodeId, 'node//local-api');

        // 2. POST /api/desktop/remote/launch succeeds (skips ApprovalQueue, rewrites host, redacts audit)
        const launchRes = await rawReq(dashPort, 'POST', '/api/desktop/remote/launch', postHeaders, '{}');
        assert.equal(launchRes.statusCode, 200);
        const launchJson = JSON.parse(launchRes.body);
        assert.equal(launchJson.ok, true);
        assert.equal(launchJson.shareId, 'sh_api01');
        assert.equal(launchJson.url, rawShareUrl);
        assert.equal(orchestrator.approvalQueue.getPending().length, 0);

        const auditEntries = orchestrator.auditLog.getRecent(10);
        assert.ok(auditEntries.some((e) => e.toolName === 'remote_desktop_launch'));
        assert.doesNotMatch(JSON.stringify(auditEntries), /topSecretToken555/);

        // 3. Read-Only Mode blocks /api/desktop/remote/launch (403) but STILL allows /api/desktop/remote/revoke-all (200)
        orchestrator.desktopService.readOnly = true;
        const roLaunchRes = await rawReq(dashPort, 'POST', '/api/desktop/remote/launch', postHeaders, '{}');
        assert.equal(roLaunchRes.statusCode, 403);

        const roRevokeRes = await rawReq(dashPort, 'POST', '/api/desktop/remote/revoke-all', postHeaders, '{}');
        assert.equal(roRevokeRes.statusCode, 200);
        const roRevokeJson = JSON.parse(roRevokeRes.body);
        assert.equal(roRevokeJson.ok, true);
        assert.equal(roRevokeJson.revoked, 1);
        assert.equal(sharesRevoked, 1);

        // 3b. GET /api/desktop/remote/shares returns metadata only (no bearer URL/token)
        const sharesRes = await rawReq(dashPort, 'GET', '/api/desktop/remote/shares', {
          host: `127.0.0.1:${dashPort}`,
        });
        assert.equal(sharesRes.statusCode, 200);
        const sharesJson = JSON.parse(sharesRes.body);
        assert.equal(sharesJson.ok, true);
        assert.equal(sharesJson.shares.length, 1);
        assert.equal(sharesJson.shares[0].shareId, 'sh_api01');
        assert.equal('url' in sharesJson.shares[0], false);
        assert.doesNotMatch(sharesRes.body, /topSecretToken555/);

        // 3c. POST /api/desktop/remote/revoke validates shareId (400) and succeeds even while Read-Only is ON
        const badRevokeRes = await rawReq(
          dashPort,
          'POST',
          '/api/desktop/remote/revoke',
          postHeaders,
          JSON.stringify({ shareId: 'bad id!' })
        );
        assert.equal(badRevokeRes.statusCode, 400);

        const singleRevokeRes = await rawReq(
          dashPort,
          'POST',
          '/api/desktop/remote/revoke',
          postHeaders,
          JSON.stringify({ shareId: 'sh_api01' })
        );
        assert.equal(singleRevokeRes.statusCode, 200);
        const singleRevokeJson = JSON.parse(singleRevokeRes.body);
        assert.equal(singleRevokeJson.ok, true);
        assert.equal(singleRevokeJson.shareId, 'sh_api01');
        assert.equal(sharesRevoked, 2);
        assert.ok(orchestrator.auditLog.getRecent(10).some((e) => e.toolName === 'remote_desktop_share_revoke'));

        // 3d. GET /api/desktop/remote/logs returns redacted process logs and respects ?limit=
        mcMgr._appendLog('stdout', `MeshCentral HTTPS listening on 4430 ${rawShareUrl}`);
        mcMgr._appendLog('stderr', `warning --loginkeyfile ${mcMgr.getPaths().loginKeyFile}`);
        const logsRes = await rawReq(dashPort, 'GET', '/api/desktop/remote/logs?limit=2', {
          host: `127.0.0.1:${dashPort}`,
        });
        assert.equal(logsRes.statusCode, 200);
        const logsJson = JSON.parse(logsRes.body);
        assert.equal(logsJson.ok, true);
        assert.equal(logsJson.logs.length, 2);
        assert.doesNotMatch(logsRes.body, /topSecretToken555/);
        assert.doesNotMatch(logsRes.body, /mcp-loginkey\.txt/);

        orchestrator.desktopService.readOnly = false;

        // 4. POST /api/desktop/settings: session-only update writes config.json without restarting MeshCentral
        const sessRes = await rawReq(
          dashPort,
          'POST',
          '/api/desktop/settings',
          postHeaders,
          JSON.stringify({ meshcentral: { defaultDurationMinutes: 45, consentMode: 'prompt' } })
        );
        assert.equal(sessRes.statusCode, 200);
        assert.equal(mcRestartCount, 0);
        assert.equal(orchestrator.settingsStore.get().services.desktop.meshcentral.defaultDurationMinutes, 45);
        assert.equal(orchestrator.settingsStore.get().services.desktop.meshcentral.consentMode, 'prompt');

        // 5. Explicit server settings save triggers MeshCentral restart and merges into meshcentral-data/config.json
        const srvRes = await rawReq(
          dashPort,
          'POST',
          '/api/desktop/settings',
          postHeaders,
          JSON.stringify({ meshcentral: { port: 4438, lanOnly: false }, restartMeshCentral: true })
        );
        assert.equal(srvRes.statusCode, 200);
        assert.equal(mcRestartCount, 1);
        const mcCfg = JSON.parse(await readFile(mcMgr.getPaths().configFile, 'utf8'));
        assert.equal(mcCfg.settings.Port, 4438);
        assert.equal(mcCfg.settings.LanOnly, false);

        // 6. POST /api/desktop/remote/restart restarts only MeshCentral
        const restRes = await rawReq(dashPort, 'POST', '/api/desktop/remote/restart', postHeaders, '{}');
        assert.equal(restRes.statusCode, 200);
        assert.equal(mcRestartCount, 2);
      } finally {
        await orchestrator.dashboard.stop();
        await orchestrator.desktopService.stop();
        await orchestrator.folderService.stop();
        await orchestrator.terminalService.stop();
        orchestrator.auditLog.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders /desktop with Setup Guide MeshAgent step, Overview card, separated #sec-desktop-meshcentral, Read-Only states, and valid JS', () => {
    const allTools = [
      { name: 'clipboard_read', category: 'read' },
      { name: 'clipboard_write', category: 'write' },
      { name: 'screen_capture', category: 'read' },
      { name: 'remote_desktop_status', category: 'read' },
      { name: 'remote_desktop_devices', category: 'read' },
      { name: 'remote_desktop_share_create', category: 'write' },
      { name: 'remote_desktop_share_list', category: 'read' },
      { name: 'remote_desktop_share_revoke', category: 'write', readOnlyAllowed: true },
      { name: 'remote_desktop_toast', category: 'write' },
    ];

    const baseState = {
      services: [
        {
          id: 'desktop',
          name: 'Local Desktop',
          enabled: true,
          state: /** @type {'running'} */ ('running'),
          port: null,
          routePrefix: '/desktop',
          dashboardPath: '/desktop',
          trayEnabled: false,
        },
      ],
      readOnly: false,
      allowScreenCapture: true,
      allowClipboardWrite: false,
      maxImageWidth: 1280,
      imageQuality: 80,
      registeredTools: allTools,
      audit: [],
      meshcentral: {
        state: /** @type {'running'} */ ('running'),
        enabled: true,
        installed: true,
        port: 4430,
        lanOnly: true,
        externalHost: '',
        lastError: null,
        pid: 1234,
        restartCount: 0,
        localNodeId: 'node//local-1',
        agentEnrolled: true,
        agentOnline: true,
        baseDir: '/tmp/mc',
        dataDir: '/tmp/mc/meshcentral-data',
        loginKeyFile: '/tmp/mc/meshcentral-data/mcp-loginkey.txt',
      },
      meshcentralSettings: { ...DEFAULT_MESHCENTRAL_SETTINGS },
      meshcentralLogs: [
        { timestamp: '2026-12-15T13:30:00.000Z', stream: 'stdout', text: 'MeshCentral HTTP/HTTPS ready on :4430' },
        { timestamp: '2026-12-15T13:30:05.000Z', stream: 'system', text: 'MeshCentral started.' },
      ],
    };

    const html = renderDesktopDashboardView(baseState);
    assert.equal(/<style\b/i.test(html), false, 'Dashboard view must not contain inline <style>');

    // 1. Setup Guide step 4
    assert.match(html, /4\. Install Remote Agent/);
    assert.match(html, /data-action="install-meshagent"/);

    // 2. Overview compact Remote Plugin card + Open button enabled when running + online + writable
    assert.match(html, /<h2>Remote Plugin<\/h2>/);
    assert.match(html, /data-action="launch-remote-desktop"[^>]*>[\s\S]*?Open Desktop[\s\S]*?<\/button>/);
    assert.doesNotMatch(html, /data-action="launch-remote-desktop"[^>]*\sdisabled/);

    // 3. #sec-desktop-security MUST exclude remote_desktop_* tools, while #sec-desktop-meshcentral MUST include them
    const secSecurityStart = html.indexOf('id="sec-desktop-security"');
    const secMcStart = html.indexOf('id="sec-desktop-meshcentral"');
    assert.ok(secSecurityStart !== -1 && secMcStart !== -1 && secSecurityStart < secMcStart);
    const securityChunk = html.slice(secSecurityStart, secMcStart);
    const mcChunk = html.slice(secMcStart, html.indexOf('id="sec-desktop-agent"'));

    assert.match(securityChunk, /data-tool="clipboard_read"/);
    assert.doesNotMatch(securityChunk, /data-tool="remote_desktop_/);
    assert.match(mcChunk, /data-tool="remote_desktop_status"/);
    assert.match(mcChunk, /data-tool="remote_desktop_share_create"/);
    assert.match(mcChunk, /data-tool="remote_desktop_share_revoke"/);
    assert.match(mcChunk, /data-tool="remote_desktop_toast"/);

    // 4. Split autosave (session defaults) vs explicit-save (server settings)
    assert.match(mcChunk, /data-autosave-key="meshcentral\.defaultDurationMinutes"/);
    assert.match(mcChunk, /data-autosave-key="meshcentral\.consentMode"/);
    assert.match(mcChunk, /data-autosave-key="meshcentral\.defaultNodeId"/);
    assert.match(mcChunk, /data-autosave-key="meshcentral\.interactiveControl"/);
    assert.match(mcChunk, /data-autosave-key="meshcentral\.allowFileSharing"/);
    assert.match(mcChunk, /data-no-autosave="true" data-mc-server-field="enabled"/);
    assert.match(mcChunk, /data-no-autosave="true" data-mc-server-field="port"/);
    assert.match(mcChunk, /data-no-autosave="true" data-mc-server-field="lanOnly"/);
    assert.match(mcChunk, /data-no-autosave="true" data-mc-server-field="externalHost"/);
    assert.match(mcChunk, /data-action="save-meshcentral-server"/);
    assert.match(mcChunk, /data-action="install-meshagent" data-reinstall="true"/);
    assert.match(mcChunk, /data-action="uninstall-meshagent"/);
    assert.match(mcChunk, /<option value="none" disabled>/);
    assert.match(mcChunk, /class="toggle-field danger-state">\s*<label class="toggle-row" for="set-mc-enabled">/);
    assert.match(mcChunk, /class="toggle-field">\s*<label class="toggle-row" for="set-mc-lan-only">/);
    assert.match(html, /title: 'Reinstall Remote Agent'/);
    assert.match(html, /title: 'Uninstall Remote Agent'/);
    assert.match(html, /title: 'Revoke All Active Sessions'/);
    assert.match(html, /title: 'Revoke Remote Session'/);
    assert.match(mcChunk, /id="mc-shares-panel"/);
    assert.match(mcChunk, /id="mc-shares-count"/);
    assert.match(mcChunk, /id="mc-shares-tbody"/);
    assert.match(mcChunk, /data-action="refresh-remote-shares"/);
    assert.match(html, /data-action="revoke-remote-share"/);
    assert.match(mcChunk, /id="mc-logs-panel"/);
    assert.match(mcChunk, /id="mc-logs-count">2<\/span>/);
    assert.match(mcChunk, /id="mc-logs-stream"/);
    assert.match(mcChunk, /id="mc-logs-box"/);
    assert.match(mcChunk, /MeshCentral HTTP\/HTTPS ready on :4430/);
    assert.match(mcChunk, /data-action="refresh-mc-logs"/);
    assert.match(mcChunk, /data-action="copy-mc-logs"/);
    assert.match(html, /dashboardSetupSteps:\s*\{\s*'desktop-meshagent':\s*'done'\s*\}/);
    assert.match(html, /location\.reload\(\)/);

    // 5. Popup-safe blank-tab launch + syntax-check all inline <script> blocks
    assert.match(html, /window\.open\('about:blank', '_blank'\)/);
    const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length > 0);
    for (const m of scriptMatches) {
      if (/type="application\/json"/i.test(m[0])) continue;
      assert.doesNotThrow(() => new Function(m[1]), 'All inline <script> blocks must be valid JS');
    }

    // 6. Read-Only mode disables Launch buttons and share_create/toast toggles, but keeps Revoke All and share_revoke enabled
    const roHtml = renderDesktopDashboardView({ ...baseState, readOnly: true });
    assert.match(roHtml, /data-action="launch-remote-desktop"[^>]*\sdisabled/);
    assert.match(roHtml, /data-action="revoke-all-remote-shares"[^>]*>[\s\S]*?Revoke All[\s\S]*?<\/button>/);
    assert.doesNotMatch(roHtml, /data-action="revoke-all-remote-shares"[^>]*\sdisabled/);
    assert.match(roHtml, /data-tool="remote_desktop_share_create"\s+disabled/);
    assert.match(roHtml, /data-tool="remote_desktop_toast"\s+disabled/);
    assert.match(roHtml, /data-tool="remote_desktop_share_revoke"\s+checked\s*\/>/);

    // 7. Disabled MeshCentral disables Restart MeshCentral and Target Device script tracks data-hydrated across refreshes
    const disabledMcHtml = renderDesktopDashboardView({
      ...baseState,
      meshcentralSettings: { ...DEFAULT_MESHCENTRAL_SETTINGS, enabled: false, lanOnly: false },
    });
    assert.match(disabledMcHtml, /data-action="restart-meshcentral"[^>]*\sdisabled/);
    assert.match(disabledMcHtml, /class="toggle-field">\s*<label class="toggle-row" for="set-mc-enabled">/);
    assert.match(
      disabledMcHtml,
      /class="toggle-field danger-state">\s*<label class="toggle-row" for="set-mc-lan-only">/
    );
    assert.match(html, /data-hydrated/);
    assert.match(html, /lastDevicesSig = ''/);

    // 8. Trusted Tailscale TLS certificate badge and notice rendering
    const tsCertHtml = renderDesktopDashboardView({
      ...baseState,
      meshcentralSettings: { ...DEFAULT_MESHCENTRAL_SETTINGS, externalHost: 'sam-pc.tail.ts.net' },
      meshcentralCert: {
        exists: true,
        trusted: true,
        isTailscale: true,
        commonName: 'sam-pc.tail.ts.net',
        issuer: "Let's Encrypt (YE2)",
        validTo: '2027-02-12T01:30:10.000Z',
        daysRemaining: 60,
      },
    });
    assert.match(tsCertHtml, /id="mc-tls-pill">TLS: Tailscale<\/span>/);
    assert.match(tsCertHtml, /Trusted Tailscale HTTPS certificate active/);
    assert.match(tsCertHtml, /sam-pc\.tail\.ts\.net/);
    assert.match(tsCertHtml, /2027-02-12/);
    assert.match(tsCertHtml, /no browser certificate warnings/);

    const selfCertHtml = renderDesktopDashboardView({
      ...baseState,
      meshcentralCert: {
        exists: true,
        trusted: false,
        isTailscale: false,
        commonName: 'un-configured',
        issuer: 'MeshCentralRoot-c09660',
        validTo: '2049-12-31T00:00:00.000Z',
        daysRemaining: 8000,
      },
    });
    assert.match(selfCertHtml, /id="mc-tls-pill">TLS: Self-Signed<\/span>/);
    assert.match(selfCertHtml, /Serves the browser viewer over local HTTPS on port/);

    // 9. Remote power toggles (#set-mc-allow-power, #set-mc-allow-destructive-power) & remote_desktop_power blocking
    const toolsWithPower = [
      ...allTools,
      { name: 'remote_desktop_revoke_all', category: 'write', readOnlyAllowed: true },
      { name: 'remote_desktop_power', category: 'write' },
    ];
    const powerOffHtml = renderDesktopDashboardView({
      ...baseState,
      registeredTools: toolsWithPower,
      meshcentralSettings: {
        ...DEFAULT_MESHCENTRAL_SETTINGS,
        allowPowerActions: false,
        allowDestructivePower: false,
      },
    });
    assert.match(powerOffHtml, /id="set-mc-allow-power" type="checkbox" role="switch" data-no-autosave="true"\s*\/>/);
    assert.match(
      powerOffHtml,
      /id="set-mc-allow-destructive-power" type="checkbox" role="switch" data-no-autosave="true"\s+disabled/
    );
    assert.match(powerOffHtml, /data-tool="remote_desktop_power"\s+disabled/);
    assert.match(powerOffHtml, /Enable Remote Power Actions \(Sleep\)\?/);
    assert.match(powerOffHtml, /Enable Remote Reboot \/ Shutdown\?/);

    const powerOnHtml = renderDesktopDashboardView({
      ...baseState,
      registeredTools: toolsWithPower,
      meshcentralSettings: {
        ...DEFAULT_MESHCENTRAL_SETTINGS,
        allowPowerActions: true,
        allowDestructivePower: true,
      },
    });
    assert.match(
      powerOnHtml,
      /class="toggle-field danger-state">\s*<label class="toggle-row" for="set-mc-allow-power">/
    );
    assert.match(
      powerOnHtml,
      /class="toggle-field danger-state">\s*<label class="toggle-row" for="set-mc-allow-destructive-power">/
    );
    assert.match(powerOnHtml, /data-tool="remote_desktop_power"\s+checked\s*\/>/);
  });

  it('reports NOT INSTALLED for Remote Desktop parts while Local Desktop remains RUNNING across dashboards, TUI, and tray', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-dash-notinstalled-'));
    try {
      const notInstalledMc = new MeshCentralManager({
        baseDir: tmpDir,
        meshcentralEntry: path.join(tmpDir, 'missing', 'meshcentral.js'),
      });
      const svc = new LocalDesktopService({
        enabled: true,
        meshcentralManager: notInstalledMc,
      });
      await svc.start();
      await svc._meshcentralStartPromise;

      try {
        const st = svc.getStatus();
        assert.equal(st.state, 'running');
        assert.deepEqual(resolveServiceStatusPill(st, false), { text: 'RUNNING', pillClass: 'ok' });

        const mcSnap = notInstalledMc.getSnapshot();
        assert.equal(mcSnap.state, 'not_installed');
        assert.equal(mcSnap.installed, false);
        assert.equal(mcSnap.agentEnrolled, false);
        assert.equal(mcSnap.agentOnline, false);

        // 1. Shared Dashboard (/): Local Desktop remains RUNNING and counted as active
        const sharedHtml = renderSharedDashboardView(
          /** @type {Parameters<typeof renderSharedDashboardView>[0]} */ ({
            settings: {},
            services: [st],
            tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
            linkMode: 'oauth',
            keys: [],
            pendingOAuth: [],
            oauthClients: [],
            urls: {},
            startup: { supported: false, enabled: false },
            proxy: { paused: false, totalRequests: 0 },
            agent: null,
            audit: [],
          })
        );
        assert.match(sharedHtml, /data-nav-badge="desktop"[^>]*RUNNING[^>]*><span class="nav-status-dot dot-ok"/);
        assert.match(sharedHtml, /data-service-card="desktop"[\s\S]*?<span class="pill ok">RUNNING<\/span>/);
        assert.match(sharedHtml, /id="overview-services-count">1 \/ 1</);

        // 2. /desktop Dashboard: Service Status stays RUNNING, while Remote Desktop card & section show NOT INSTALLED
        const deskHtml = renderDesktopDashboardView({
          services: [st],
          readOnly: false,
          allowScreenCapture: true,
          allowClipboardWrite: false,
          maxImageWidth: 1280,
          imageQuality: 80,
          meshcentral: mcSnap,
          meshcentralSettings: { ...DEFAULT_MESHCENTRAL_SETTINGS },
        });
        assert.match(deskHtml, /<h2>Service Status<\/h2>\s*<div class="metric">RUNNING<\/div>/);

        const rdCardStart = deskHtml.indexOf('<h2>Remote Plugin</h2>');
        assert.notEqual(rdCardStart, -1);
        const rdCardChunk = deskHtml.slice(rdCardStart, rdCardStart + 500);
        assert.match(rdCardChunk, /<div class="metric">NOT INSTALLED<\/div>/);
        assert.match(rdCardChunk, /Remote Plugin not installed/);
        assert.doesNotMatch(rdCardChunk, /\b(RUNNING|ONLINE|ACTIVE|CONNECTED|CRASHED)\b/);

        assert.match(deskHtml, /<span class="pill warn" id="mc-status-pill">Remote Plugin: NOT INSTALLED<\/span>/);
        assert.match(deskHtml, /<span class="pill " id="mc-agent-pill">Remote Agent: Not Installed<\/span>/);
        assert.match(deskHtml, /<strong>Remote Plugin Not Installed:<\/strong>/);
        assert.doesNotMatch(deskHtml, /Last Plugin Error:/);
        assert.match(deskHtml, /data-action="launch-remote-desktop"[^>]*\sdisabled/);
        assert.match(deskHtml, /data-action="install-meshagent"\s+disabled/);
        assert.match(deskHtml, /data-action="revoke-all-remote-shares"[^>]*\sdisabled/);
        assert.match(deskHtml, /data-action="restart-meshcentral"[^>]*\sdisabled/);
        assert.match(deskHtml, /data-action="refresh-remote-shares"\s+disabled/);
        assert.match(
          deskHtml,
          /<tbody id="mc-shares-tbody"(?:\s+data-idiomorph-ignore="true")?>\s*<tr><td colspan="6" class="muted">Remote Plugin is not installed\.<\/td><\/tr>/
        );

        // 3. TUI Overview: Local Desktop row stays RUNNING while MeshCentral row shows NOT INSTALLED
        const tuiText = stripAnsi(
          renderOverviewView({ services: [st], settings: {}, proxy: { paused: false } }).join('\n')
        );
        assert.match(tuiText, /Local Desktop.*RUNNING/);
        assert.match(tuiText, /MeshCentral\s+:\s+NOT INSTALLED/);
        assert.doesNotMatch(tuiText, /MeshCentral.*(RUNNING|ONLINE|ACTIVE|CONNECTED|CRASHED|agent=)/);

        // 4. System Tray: Local Desktop stays ACTIVE for its core desktop tools
        const tray = new DesktopTray({
          enabled: false,
          serviceId: 'desktop',
          serviceName: 'Local Desktop',
          callbacks: {
            onOpenDashboard: () => {},
            onTogglePause: () => {},
            onToggleReadOnly: () => {},
            onToggleFunnel: () => {},
            onQuit: () => {},
          },
        });
        tray.updateState({
          paused: false,
          readOnlyMode: false,
          serviceReadOnly: false,
          serviceState: st.state,
          funnelActive: false,
        });
        const statusTitle = /** @type {{ _statusItem: { title: string } }} */ (/** @type {unknown} */ (tray))
          ._statusItem.title;
        assert.match(statusTitle, /Local Desktop: ACTIVE/);

        // 5. MeshAgent installer fails cleanly with 409 prerequisites_missing when MeshCentral is not installed
        const installRes = await installLocalMeshAgent({
          isLoopback: true,
          manager: notInstalledMc,
          client: /** @type {MeshCtrlClient} */ (svc.meshctrl),
        });
        assert.equal(installRes.ok, false);
        assert.equal(installRes.statusCode, 409);
        assert.equal(installRes.reason, 'prerequisites_missing');
        assert.match(String(installRes.error), /not installed/i);
      } finally {
        await svc.stop();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports desktop_run_task blocked when screen capture is OFF, disables HUD on non-Windows, and keeps ESC cross-platform', () => {
    const nonWinHtml = renderDesktopDashboardView({
      services: [],
      readOnly: false,
      allowScreenCapture: false,
      allowDesktopInput: true,
      allowClipboardWrite: true,
      maxImageWidth: 1280,
      imageQuality: 80,
      isWindows: false,
      registeredTools: [
        { name: 'screen_capture', category: 'read' },
        { name: 'desktop_run_task', category: 'write' },
      ],
    });
    assert.match(nonWinHtml, /Windows only/);
    assert.match(nonWinHtml, /id="set-desk-hud"[^>]*disabled/);
    assert.doesNotMatch(nonWinHtml, /id="set-desk-esc"[^>]*disabled/);
    assert.match(nonWinHtml, /Halts automation immediately when Escape is pressed \(Windows, macOS, and Linux X11\)\./);
    assert.doesNotMatch(nonWinHtml, /CGEventSourceKeyState|XQueryKeymap|Win32/);
    assert.match(
      nonWinHtml,
      /Blocked because Allow Screen Capture is OFF\.">[\s\S]*?data-tool="desktop_run_task"[^>]*disabled/
    );
    assert.match(nonWinHtml, />Read \(\d+\)<\/span>/);
    assert.match(nonWinHtml, />Write \(\d+\)<\/span>/);

    const bothOffHtml = renderDesktopDashboardView({
      services: [],
      readOnly: false,
      allowScreenCapture: false,
      allowDesktopInput: false,
      allowClipboardWrite: true,
      maxImageWidth: 1280,
      imageQuality: 80,
      isWindows: true,
      registeredTools: [
        { name: 'screen_capture', category: 'read' },
        { name: 'desktop_run_task', category: 'write' },
      ],
    });
    assert.doesNotMatch(bothOffHtml, /id="set-desk-hud"[^>]*disabled/);
    assert.match(
      bothOffHtml,
      /Blocked because Allow Screen Capture and Allow Desktop Input are OFF\.">[\s\S]*?data-tool="desktop_run_task"[^>]*disabled/
    );
  });
});

it('Desktop dashboard hides MeshAgent install controls on LAN even when elevated scheduled task is installed', () => {
  const html = renderDesktopDashboardView(
    /** @type {any} */ ({
      services: [{ id: 'desktop', name: 'Local Desktop', enabled: true, state: 'running', readOnly: false }],
      readOnly: false,
      allowScreenCapture: true,
      allowClipboardWrite: false,
      settings: {},
      isSameMachine: false,
      elevatedHelper: { taskInstalled: true, method: 'scheduled-task' },
      meshcentralSettings: { enabled: true, port: 4430 },
      meshcentral: { installed: true, state: 'running', agentEnrolled: false },
    })
  );
  assert.equal(
    html.includes('data-action="install-mesh-agent"'),
    false,
    'MeshAgent install button must not be enabled when isSameMachine is false'
  );
});
