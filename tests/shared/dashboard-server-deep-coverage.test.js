// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import {
  DashboardServer,
  getLanDashboardUrls,
  hasExplicitLanAllowlist,
  isAllowedDashboardClientIp,
  isAllowedDashboardHost,
  isAllowedMutationOrigin,
  parseLanAllowlistEntries,
  redactLanStatusPayload,
} from '../../src/shared/dashboard-server.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { httpRequestJson } from '../helpers/test-utils.js';

/** @returns {any} */
function baseController(overrides = {}) {
  return {
    getStatusSnapshot: async () => ({
      version: '1.0.0',
      settings: {},
      proxy: { port: 8932, paused: false },
      gateway: { port: 8932 },
      tailscale: {},
      tunnel: { publicBaseUrl: null },
      urls: {},
      services: {},
    }),
    setPaused: async () => ({ paused: false }),
    setFunnelEnabled: async () => ({ enabled: false }),
    rotateToken: async () => ({ rotated: true }),
    restartPlaywright: async () => ({ ok: true }),
    clearAuditLog: async () => ({ cleared: true }),
    ...overrides,
  };
}

/**
 * Helper to create a minimal mock registry with optional services.
 * @param {Map<string, any>} map
 */
function makeRegistry(map) {
  return /** @type {any} */ ({
    get: (/** @type {string} */ id) => map.get(id) ?? null,
    getAll: () => Array.from(map.values()),
    list: () => Array.from(map.values()),
  });
}

describe('dashboard-server exported helpers deep coverage', () => {
  it('handles LAN allowlist parsing, IP checks, host checks, and origin checks', () => {
    assert.deepEqual(parseLanAllowlistEntries(''), []);
    const entries = parseLanAllowlistEntries('192.168.1.0/24, 10.0.0.5, bad-entry, ::1/128');
    assert.ok(entries.length >= 2);
    assert.equal(hasExplicitLanAllowlist(''), false);
    assert.equal(hasExplicitLanAllowlist('192.168.1.0/24'), true);

    assert.equal(isAllowedDashboardClientIp('127.0.0.1', false, ''), true);
    assert.equal(isAllowedDashboardClientIp('192.168.1.10', false, ''), false);
    assert.equal(isAllowedDashboardClientIp('192.168.1.10', true, ''), true);
    assert.equal(isAllowedDashboardClientIp('192.168.1.10', true, '192.168.1.0/24'), true);
    assert.equal(isAllowedDashboardClientIp('10.1.1.1', true, '192.168.1.0/24'), false);
    assert.equal(isAllowedDashboardClientIp('8.8.8.8', true, ''), false);
    assert.equal(isAllowedDashboardClientIp('::ffff:127.0.0.1', false, ''), true);
    assert.equal(isAllowedDashboardClientIp('::1', false, ''), true);

    assert.equal(isAllowedDashboardHost('localhost:8930', 8930, false), true);
    assert.equal(isAllowedDashboardHost('127.0.0.1:8930', 8930, false), true);
    assert.equal(isAllowedDashboardHost('[::1]:8930', 8930, false), true);
    assert.equal(isAllowedDashboardHost('evil.example.com:8930', 8930, false), false);
    assert.equal(isAllowedDashboardHost('localhost:9999', 8930, false), false);
    assert.equal(isAllowedDashboardHost('192.168.1.10:8930', 8930, true), true);
    assert.equal(isAllowedDashboardHost('', 8930, false), false);

    assert.equal(isAllowedMutationOrigin({}, 8930, false, false, false), true);
    assert.equal(
      isAllowedMutationOrigin(
        { origin: 'http://127.0.0.1:8930', 'content-type': 'application/json' },
        8930,
        true,
        false,
        true
      ),
      true
    );
    assert.equal(isAllowedMutationOrigin({ origin: 'http://evil.example.com' }, 8930, true, false, false), false);
    assert.equal(isAllowedMutationOrigin({ 'sec-fetch-site': 'cross-site' }, 8930, true, false, false), false);
    assert.equal(
      isAllowedMutationOrigin(
        { origin: 'http://127.0.0.1:8930', 'content-type': 'text/plain' },
        8930,
        true,
        false,
        true
      ),
      false
    );
    assert.equal(isAllowedMutationOrigin({ origin: 'not-a-url' }, 8930, true, false, false), false);

    const lanUrls = getLanDashboardUrls(8930);
    assert.ok(Array.isArray(lanUrls));
  });

  it('redacts LAN status payloads including Maps, Sets, nested objects, and arrays', () => {
    const input = {
      ok: true,
      count: 3,
      empty: null,
      token: 'secret-token-value-123456',
      nested: {
        apiKey: 'sk-1234567890abcdef',
        password: 'pw',
        homePath: '/Users/alice/secret',
        safe: 'hello',
      },
      items: ['http://127.0.0.1:8930/?token=abc123', { label: 'item' }],
      map: new Map([
        ['token', 'map-secret'],
        ['name', 'alpha'],
      ]),
      set: new Set(['one', 'two']),
    };
    const out = /** @type {Record<string, any>} */ (redactLanStatusPayload(input));
    assert.equal(out.ok, true);
    assert.equal(out.count, 3);
    assert.equal(out.empty, null);
    assert.ok(Array.isArray(out.items));
    assert.equal(typeof out.nested.safe, 'string');
    assert.ok(out.map !== undefined);
    assert.ok(out.set !== undefined);
  });
});

describe('DashboardServer routes with absent optional handlers', () => {
  it('returns default 501/404/400/200 responses across service, docs, playground, remote, and update routes', async (t) => {
    const services = new Map();
    services.set('nodisp', {
      id: 'nodisp',
      scopes: ['read'],
      getStatus: () => ({ id: 'nodisp', enabled: true, state: 'running' }),
    });
    services.set('stopped', {
      id: 'stopped',
      scopes: ['read'],
      getStatus: () => ({ id: 'stopped', enabled: false, state: 'stopped' }),
    });

    const dashboard = new DashboardServer({
      auditLog: new AuditLog(),
      listenPort: 0,
      screenshotGallery: new ScreenshotGallery(),
      approvalQueue: new ApprovalQueue(),
      registry: makeRegistry(services),
      controller: baseController(),
    });
    const port = await dashboard.start();
    t.after(async () => {
      await dashboard.stop();
    });

    // Docs endpoints
    const docs = await httpRequestJson(port, 'GET', '/api/docs');
    assert.equal(docs.statusCode, 200);
    const docsDl = await httpRequestJson(port, 'GET', '/api/docs?download=1');
    assert.equal(docsDl.statusCode, 200);

    // Playground tools & invoke error branches
    const pgTools = await httpRequestJson(port, 'GET', '/api/playground/tools');
    assert.equal(pgTools.statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/playground/invoke', {})).statusCode, 400);
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/playground/invoke', { service: 'missing', tool: 'foo' })).statusCode,
      404
    );
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/playground/invoke', { service: 'stopped', tool: 'foo' })).statusCode,
      503
    );
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/playground/invoke', { service: 'nodisp', tool: 'foo' })).statusCode,
      501
    );

    // Clients connect
    assert.equal((await httpRequestJson(port, 'POST', '/api/clients/connect', {})).statusCode, 400);
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/clients/connect', { client: 'cursor', dryRun: true })).statusCode,
      200
    );
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/clients/connect', { client: 'unknown-client', dryRun: true }))
        .statusCode,
      400
    );

    // Absent optional GET/POST/DELETE handlers
    /** @type {Array<[string, string, unknown, number[]]>} */
    const checks = [
      ['GET', '/terminal', undefined, [200, 501]],
      ['GET', '/desktop', undefined, [200, 501]],
      ['GET', '/download', undefined, [200, 501]],
      ['GET', '/connector', undefined, [200, 501]],
      ['GET', '/ssh', undefined, [200, 501]],
      ['GET', '/db', undefined, [200, 501]],
      ['GET', '/automation', undefined, [200, 501]],
      ['GET', '/api/screenshots/bad!id', undefined, [404]],
      ['POST', '/api/screenshots/clear', {}, [404, 501]],
      ['POST', '/api/browser/profiles', { name: 'p1' }, [404, 501]],
      ['POST', '/api/browser/profiles/delete', { name: 'p1' }, [404, 501]],
      ['DELETE', '/api/browser/profiles/valid-id', undefined, [404, 501]],
      ['POST', '/api/browser/launch-cdp', {}, [404, 501]],
      ['GET', '/api/browser/storage-states', undefined, [404, 501]],
      ['GET', '/api/browser/storage-states/export?name=default', undefined, [404, 501]],
      ['POST', '/api/browser/storage-states/import', {}, [404, 501]],
      ['POST', '/api/browser/storage-states/delete', { name: 'default' }, [404, 501]],
      ['POST', '/api/services/BAD!/self-repair', {}, [404]],
      ['POST', '/api/services/nonexistent/self-repair', {}, [400]],
      ['POST', '/api/services/browser/self-repair', {}, [501]],
      ['POST', '/api/services/BAD!/tray', {}, [404]],
      ['POST', '/api/services/browser/tray', { enabled: true }, [501]],
      ['POST', '/api/services/BAD!/elevated', {}, [404]],
      ['POST', '/api/services/browser/elevated', { enabled: true }, [501]],
      ['POST', '/api/elevated-worker/task', { action: 'install' }, [400, 501]],
      ['POST', '/api/auth/clear-cooldown', {}, [404, 501]],
      ['POST', '/api/folder/mounts/allow-remote', {}, [404, 501]],
      ['POST', '/api/folder/jobs/job1/stop', {}, [404, 501]],
      ['GET', '/api/folder/snapshots?id=snap1', undefined, [200, 404, 501]],
      ['POST', '/api/desktop/remote/launch', {}, [501]],
      ['POST', '/api/desktop/remote/install-agent', {}, [501]],
      ['POST', '/api/desktop/remote/uninstall-agent', {}, [501]],
      ['POST', '/api/desktop/remote/revoke-all', {}, [501]],
      ['POST', '/api/desktop/remote/restart', {}, [501]],
      ['GET', '/api/desktop/remote/logs?limit=25', undefined, [200, 501]],
      ['POST', '/api/self-repair', {}, [501]],
      ['POST', '/api/diagnostics/dismiss', {}, [501]],
      ['GET', '/api/update/status', undefined, [200]],
      ['GET', '/api/update/log?lines=50', undefined, [200]],
      ['POST', '/api/update/check', {}, [501]],
      ['POST', '/api/update/dismiss', { version: '2.0.0' }, [501]],
      ['GET', '/api/maintenance/status', undefined, [501]],
      ['POST', '/api/maintenance/install', { target: 'playwright' }, [501]],
      ['POST', '/api/update/apply', {}, [501]],
      ['POST', '/api/update/nightly', {}, [501]],
      ['POST', '/api/restart', {}, [501]],
    ];
    for (const [m, p, body, allowed] of checks) {
      const res = await httpRequestJson(port, m, p, body);
      assert.ok(allowed.includes(res.statusCode), `${m} ${p} -> ${res.statusCode} (expected ${allowed.join(',')})`);
    }
  });

  it('rejects sensitive routes from non-loopback X-Forwarded-For clients', async (t) => {
    const dashboard = new DashboardServer({
      auditLog: new AuditLog(),
      listenPort: 0,
      screenshotGallery: new ScreenshotGallery(),
      approvalQueue: new ApprovalQueue(),
      controller: baseController({
        runSelfRepair: async () => ({ ok: true }),
        runServiceSelfRepair: async () => ({ ok: true }),
        setServiceElevated: async () => ({ ok: true }),
        manageElevatedWorkerTask: async () => ({ ok: true }),
        launchRemoteDesktop: async () => ({ ok: true }),
        installRemoteDesktopAgent: async () => ({ ok: true }),
        uninstallRemoteDesktopAgent: async () => ({ ok: true }),
        runMaintenanceInstall: async () => ({ ok: true }),
        requestUpdate: async () => ({ ok: true }),
        requestNightlyUpdate: async () => ({ ok: true }),
      }),
    });
    const port = await dashboard.start();
    t.after(async () => {
      await dashboard.stop();
    });

    const lanHdrs = { 'X-Forwarded-For': '192.168.1.99' };
    /** @type {Array<[string, string, unknown]>} */
    const blocked = [
      ['POST', '/api/clients/connect', { client: 'cursor' }],
      ['POST', '/api/services/browser/self-repair', { forceKillPortConflict: true }],
      ['POST', '/api/services/browser/elevated', { enabled: true }],
      ['POST', '/api/elevated-worker/task', { action: 'install' }],
      ['POST', '/api/desktop/remote/launch', {}],
      ['POST', '/api/desktop/remote/install-agent', {}],
      ['POST', '/api/desktop/remote/uninstall-agent', {}],
      ['POST', '/api/self-repair', { forceKillPortConflict: true }],
      ['POST', '/api/maintenance/install', { target: 'node' }],
      ['POST', '/api/update/apply', {}],
      ['POST', '/api/update/nightly', {}],
    ];
    for (const [m, p, body] of blocked) {
      const res = await httpRequestJson(port, m, p, body, lanHdrs);
      assert.equal(res.statusCode, 403, `LAN ${m} ${p} -> ${res.statusCode}`);
    }
  });
});

describe('DashboardServer enabled handlers and SSE broadcast branches', () => {
  it('exercises enabled route handlers for playground, service lifecycle, remote desktop, updates, and maintenance', async (t) => {
    const services = new Map();
    services.set('browser', {
      id: 'browser',
      scopes: ['browser:read'],
      getStatus: () => ({ id: 'browser', enabled: true, state: 'running' }),
      _dispatchRpc: async (/** @type {any} */ msg) => ({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }),
    });

    let restartError = false;
    let updateOk = true;
    let nightlyOk = true;
    let maintOk = true;

    const dashboard = new DashboardServer({
      auditLog: new AuditLog(),
      listenPort: 0,
      screenshotGallery: new ScreenshotGallery(),
      approvalQueue: new ApprovalQueue(),
      registry: makeRegistry(services),
      controller: baseController({
        getTerminalDashboardState: async () => ({ sessions: [] }),
        getDesktopDashboardState: async () => ({ state: 'idle' }),
        getDownloadDashboardState: async () => ({ queue: [] }),
        getConnectorDashboardState: async () => ({ connectors: [] }),
        getSshDashboardState: async () => ({ hosts: [] }),
        getDbDashboardState: async () => ({ connections: [] }),
        getAutomationDashboardState: async () => ({ workflows: [] }),
        clearScreenshots: async () => ({ cleared: 0 }),
        createBrowserProfile: async (/** @type {any} */ body) => ({ ok: true, id: 'prof1', name: body.name }),
        deleteBrowserProfile: async (/** @type {any} */ id) => ({ ok: true, id }),
        launchLocalChromeCdp: async () => ({ ok: true, port: 9222 }),
        exportBrowserStorageState: async () => ({ ok: true, state: {} }),
        importBrowserStorageState: async () => ({ ok: true, id: 'st1' }),
        deleteBrowserStorageState: async (/** @type {any} */ id) => ({ ok: true, id }),
        runServiceSelfRepair: async () => ({ ok: true, summary: 'repaired' }),
        setServiceTrayEnabled: async (/** @type {any} */ id, /** @type {any} */ enabled) => ({ id, enabled }),
        setServiceElevated: async (/** @type {any} */ id, /** @type {any} */ enabled) => ({ id, enabled }),
        clearAuthCooldown: async () => ({ ok: true }),
        stopFolderJob: async () => ({ ok: true }),
        listFolderSnapshots: async () => [{ id: 'snap1' }],
        launchRemoteDesktop: async () => ({ ok: true, statusCode: 200, url: 'https://local/share' }),
        installRemoteDesktopAgent: async () => ({ ok: true, statusCode: 200 }),
        uninstallRemoteDesktopAgent: async () => ({ ok: true, statusCode: 200 }),
        revokeAllRemoteDesktopShares: async () => ({ ok: true, revoked: 1 }),
        restartMeshCentral: async () => {
          if (restartError) throw Object.assign(new Error('mesh down'), { statusCode: 503 });
          return { restarted: true };
        },
        getMeshCentralLogs: async () => ({ lines: ['log1'] }),
        runSelfRepair: async () => ({ ok: true, statusCode: 200 }),
        dismissDiagnostics: async () => ({ ok: true }),
        getUpdateStatus: async () => ({
          currentVersion: '1.0.0',
          latestVersion: '1.1.0',
          updateAvailable: true,
          release: { releaseNotes: '## Changes\n- Fixed bug' },
        }),
        getUpdateLogTail: async (/** @type {any} */ n) => ({
          exists: true,
          lines: [`tail ${n}`],
          text: `tail ${n}`,
          logPath: '/tmp/u.log',
        }),
        checkForUpdates: async () => ({
          currentVersion: '1.0.0',
          latestVersion: '1.1.0',
          updateAvailable: true,
          release: { releaseNotes: '**Bold note**' },
        }),
        dismissUpdate: async (/** @type {any} */ ver) => ({ ok: true, dismissed: ver }),
        getMaintenanceStatus: async () => ({ ok: true, items: [] }),
        runMaintenanceInstall: async () =>
          maintOk ? { ok: true, statusCode: 200 } : { ok: false, statusCode: 400, error: 'failed' },
        requestUpdate: async () =>
          updateOk
            ? { ok: true, targetVersion: '1.1.0', installMethod: 'git' }
            : { ok: false, statusCode: 409, reason: 'up_to_date', error: 'Up to date' },
        requestNightlyUpdate: async () =>
          nightlyOk
            ? { ok: true, installMethod: 'git' }
            : { ok: false, statusCode: 409, reason: 'not_git_install', error: 'Not git' },
      }),
    });
    const port = await dashboard.start();
    t.after(async () => {
      await dashboard.stop();
    });

    const invokeRes = await httpRequestJson(port, 'POST', '/api/playground/invoke', {
      service: 'browser',
      tool: 'ping',
      arguments: { a: 1 },
    });
    assert.equal(invokeRes.statusCode, 200);

    // Tray & elevated validation + happy paths
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/services/browser/tray', { enabled: 'yes' })).statusCode,
      400
    );
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/services/browser/tray', { enabled: true })).statusCode,
      200
    );
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/services/browser/elevated', { enabled: 'no' })).statusCode,
      400
    );
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/services/browser/elevated', { enabled: true })).statusCode,
      200
    );
    assert.equal(
      (await httpRequestJson(port, 'POST', '/api/services/browser/self-repair', { switchPort: true })).statusCode,
      200
    );

    // Remote desktop routes
    assert.equal((await httpRequestJson(port, 'POST', '/api/desktop/remote/launch', {})).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/desktop/remote/install-agent', {})).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/desktop/remote/uninstall-agent', {})).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/desktop/remote/revoke-all', {})).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/desktop/remote/restart', {})).statusCode, 200);
    restartError = true;
    assert.equal((await httpRequestJson(port, 'POST', '/api/desktop/remote/restart', {})).statusCode, 503);
    assert.equal((await httpRequestJson(port, 'GET', '/api/desktop/remote/logs?limit=10')).statusCode, 200);

    // Self repair, diagnostics, update, maintenance
    assert.equal((await httpRequestJson(port, 'POST', '/api/self-repair', { serviceId: 'browser' })).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/diagnostics/dismiss', {})).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'GET', '/api/update/status')).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'GET', '/api/update/log?lines=20')).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/update/check', {})).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'POST', '/api/update/dismiss', { version: '1.1.0' })).statusCode, 200);
    assert.equal((await httpRequestJson(port, 'GET', '/api/maintenance/status')).statusCode, 200);

    assert.equal((await httpRequestJson(port, 'POST', '/api/maintenance/install', { target: 'pw' })).statusCode, 200);
    maintOk = false;
    assert.equal((await httpRequestJson(port, 'POST', '/api/maintenance/install', { target: 'pw' })).statusCode, 400);

    assert.equal((await httpRequestJson(port, 'POST', '/api/update/apply', {})).statusCode, 200);
    updateOk = false;
    assert.equal((await httpRequestJson(port, 'POST', '/api/update/apply', {})).statusCode, 409);

    assert.equal((await httpRequestJson(port, 'POST', '/api/update/nightly', {})).statusCode, 200);
    nightlyOk = false;
    assert.equal((await httpRequestJson(port, 'POST', '/api/update/nightly', {})).statusCode, 409);

    // SSE broadcast branches (healthy, destroyed, throwing)
    /** @type {string[]} */
    const received = [];
    const goodClient = /** @type {any} */ ({
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      write: (/** @type {any} */ chunk) => received.push(String(chunk)),
      end: () => {},
    });
    const deadClient = /** @type {any} */ ({
      writableEnded: true,
      destroyed: true,
      writableLength: 0,
      write: () => {},
      end: () => {},
    });
    const throwClient = /** @type {any} */ ({
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      write: () => {
        throw new Error('broken pipe');
      },
      end: () => {},
    });
    dashboard._sseClients.add(goodClient);
    dashboard._sseClients.add(deadClient);
    dashboard._sseClients.add(throwClient);
    dashboard.broadcastState({ version: '1.0.0' });
    dashboard.broadcastEvent('custom_event', { ok: true });
    assert.ok(received.length >= 2);
  });
});
