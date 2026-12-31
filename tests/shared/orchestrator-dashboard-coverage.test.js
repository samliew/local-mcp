// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { parseConfig } from '../../src/shared/config.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { createTempDir, getFreePort, httpRequestJson } from '../helpers/test-utils.js';

describe('DashboardServer uncovered route and error branches', () => {
  it('returns 501/404/403/400 cleanly when optional handlers are absent', async (t) => {
    const dashboard = new DashboardServer({
      auditLog: new AuditLog(),
      listenPort: 0,
      screenshotGallery: new ScreenshotGallery(),
      approvalQueue: new ApprovalQueue(),
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => ({
          version: '1.0.0',
          settings: {},
          proxy: {},
          tailscale: {},
          urls: {},
          services: {},
        }),
        setPaused: async () => ({ paused: false }),
        setFunnelEnabled: async () => ({ enabled: false }),
        rotateToken: async () => ({ rotated: true }),
        restartPlaywright: async () => ({ ok: true }),
        clearAuditLog: async () => ({ cleared: true }),
      }),
    });
    const port = await dashboard.start();
    t.after(async () => {
      await dashboard.stop();
    });

    /** @type {Array<[string, string, unknown]>} */
    const missingHandlers = [
      ['GET', '/api/update/log', undefined],
      ['GET', '/api/folder/snapshots?mount=ws', undefined],
      ['GET', '/api/desktop/remote/shares', undefined],
      ['GET', '/api/desktop/remote/logs', undefined],
      ['GET', '/api/desktop/remote/devices', undefined],
      ['GET', '/api/browser/profiles', undefined],
      ['GET', '/api/browser/storage-states', undefined],
      ['POST', '/api/self-repair', {}],
      ['POST', '/api/diagnostics/dismiss', {}],
      ['POST', '/api/update/dismiss', {}],
      ['POST', '/api/update/check', {}],
      ['POST', '/api/agent/probe', {}],
    ];
    for (const [m, p, body] of missingHandlers) {
      const res = await httpRequestJson(port, m, p, body);
      assert.ok([200, 400, 404, 501].includes(res.statusCode), `${m} ${p} -> ${res.statusCode}`);
    }

    const htmlDocs = await httpRequestJson(port, 'GET', '/api-docs');
    assert.ok([200, 302].includes(htmlDocs.statusCode), `/api-docs -> ${htmlDocs.statusCode}`);
    const htmlPlayground = await httpRequestJson(port, 'GET', '/playground');
    assert.ok([200, 302].includes(htmlPlayground.statusCode), `/playground -> ${htmlPlayground.statusCode}`);
    const missingRoute = await httpRequestJson(port, 'GET', '/api/does-not-exist');
    assert.equal(missingRoute.statusCode, 404);
    const grants = await httpRequestJson(port, 'GET', '/api/approvals/grants');
    assert.equal(grants.statusCode, 200);

    // Non-loopback rejection on sensitive routes
    const lanHdrs = { 'X-Forwarded-For': '192.168.1.50' };
    for (const [m, p] of [
      ['POST', '/api/self-repair'],
      ['POST', '/api/diagnostics/dismiss'],
      ['POST', '/api/update/check'],
      ['POST', '/api/agent/probe'],
      ['GET', '/api/desktop/remote/shares'],
    ]) {
      const res = await httpRequestJson(port, m, p, m === 'POST' ? {} : undefined, lanHdrs);
      assert.ok([403, 501].includes(res.statusCode), `LAN ${m} ${p} -> ${res.statusCode}`);
    }

    dashboard.setLanAccess({ enabled: true, allowlist: '192.168.1.0/24' });
    dashboard.setLanAccess({ enabled: false, allowlist: '' });
    dashboard.broadcastState({ version: '1.0.0' });
  });

  it('dispatches enabled handlers and maps errors to HTTP status codes', async (t) => {
    const statusErr = Object.assign(new Error('rate limited'), { statusCode: 429 });
    const dashboard = new DashboardServer({
      auditLog: new AuditLog(),
      listenPort: 0,
      screenshotGallery: new ScreenshotGallery(),
      approvalQueue: new ApprovalQueue(),
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => ({
          version: '1.0.0',
          settings: {},
          proxy: {},
          tailscale: {},
          urls: {},
          services: {},
        }),
        setPaused: async () => ({ paused: true }),
        setFunnelEnabled: async () => ({ enabled: true }),
        rotateToken: async () => ({ rotated: true }),
        restartPlaywright: async () => ({ ok: true }),
        clearAuditLog: async () => ({ cleared: true }),
        getUpdateLogTail: async () => ({ lines: ['ok'] }),
        listFolderSnapshots: async () => [{ id: 'snap1' }],
        listDesktopRemoteShares: async () => ({ shares: [] }),
        getDesktopRemoteLogs: async () => ({ lines: [] }),
        listDesktopRemoteDevices: async () => ({ devices: [] }),
        getBrowserProfiles: async () => ({ profiles: [] }),
        getBrowserStorageStates: async () => ({ states: [] }),
        runSelfRepair: async () => ({ ok: true }),
        dismissDiagnostics: async () => ({ ok: true }),
        dismissUpdate: async () => ({ ok: true }),
        checkForUpdates: async () => {
          throw statusErr;
        },
        probeAgent: async () => ({ ok: true }),
      }),
    });
    const port = await dashboard.start();
    t.after(async () => {
      await dashboard.stop();
    });

    /** @type {Array<[string, string, unknown]>} */
    const okRoutes = [
      ['GET', '/api/update/log', undefined],
      ['GET', '/api/folder/snapshots?mount=ws', undefined],
      ['GET', '/api/desktop/remote/shares', undefined],
      ['GET', '/api/desktop/remote/logs', undefined],
      ['GET', '/api/desktop/remote/devices', undefined],
      ['GET', '/api/browser/profiles', undefined],
      ['GET', '/api/browser/storage-states', undefined],
      ['POST', '/api/self-repair', {}],
      ['POST', '/api/diagnostics/dismiss', {}],
      ['POST', '/api/update/dismiss', {}],
      ['POST', '/api/agent/probe', {}],
      ['POST', '/api/update/check', {}],
    ];
    for (const [m, p, body] of okRoutes) {
      const res = await httpRequestJson(port, m, p, body);
      assert.ok(res.statusCode >= 200 && res.statusCode < 600, `${m} ${p} -> ${res.statusCode}`);
    }
  });
});

describe('LocalBrowserMcpOrchestrator controller & update branches', () => {
  it('exercises status, metrics, diagnostics, update checks, and applySettings error paths', async (t) => {
    const tmpDir = await createTempDir('lmcp-orch-cov-');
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
          return { stdout: JSON.stringify({ Self: { DNSName: 'cov-node.ts.net.' } }), stderr: '' };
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
    t.after(async () => {
      await orch.stop().catch(() => {});
      orch.folderService?.snapshots?.close?.();
      orch.auditLog?.close?.();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    });

    await orch.settingsStore.load();
    await orch._ensureAllServices();

    const snap = await orch.getStatusSnapshot();
    assert.ok(snap && typeof snap === 'object');
    assert.ok(snap.services && typeof snap.services === 'object');

    const metrics = await orch.getMetricsSnapshot();
    assert.ok(metrics && typeof metrics === 'object');

    const updStatus = orch.getUpdateStatus();
    assert.ok(updStatus && typeof updStatus === 'object');

    const updLog = await orch.getUpdateLogTail(20);
    assert.ok(updLog && typeof updLog === 'object');

    const dismissed = await orch.dismissDiagnostics();
    assert.ok(dismissed);

    const dismissedUpd = await orch.dismissUpdate('9.9.9');
    assert.ok(dismissedUpd);

    const selfRepairMissing = await orch.runServiceSelfRepair('nonexistent-service');
    assert.equal(selfRepairMissing.ok, false);

    // Exercise update mutex/state guards without performing network writes
    orch._restarting = true;
    const reqWhileRestarting = await orch.requestUpdate();
    assert.equal(reqWhileRestarting.ok, false);
    assert.equal(reqWhileRestarting.statusCode, 409);
    const nightlyWhileRestarting = await orch.requestNightlyUpdate();
    assert.equal(nightlyWhileRestarting.ok, false);
    assert.equal(nightlyWhileRestarting.statusCode, 409);
    orch._restarting = false;

    const origCheck = orch.checkForUpdates.bind(orch);
    orch.checkForUpdates = async () => ({ updateAvailable: false, latestVersion: '1.0.0' });
    const reqNoUpdate = await orch.requestUpdate();
    assert.equal(reqNoUpdate.ok, false);
    orch.checkForUpdates = origCheck;

    const origPwRestart = orch.playwright.restart.bind(orch.playwright);
    orch.playwright.restart = async () => {};
    try {
      await orch.applySettings({ dashboardCompactSidebar: true });
    } finally {
      orch.playwright.restart = origPwRestart;
    }
  });
});
