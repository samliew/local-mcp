// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';

/**
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {unknown} [jsonBody]
 * @param {Record<string, string>} [extraHeaders]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string, json: any }>}
 */
function apiReq(port, method, reqPath, jsonBody, extraHeaders = {}) {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  /** @type {Record<string, string>} */
  const headers = {
    Host: `127.0.0.1:${port}`,
    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
    ...extraHeaders,
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          // non-JSON
        }
        resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('DashboardServer extended routes, LAN redaction, and error handling', () => {
  /** @type {AuditLog} */
  let auditLog;
  /** @type {ScreenshotGallery} */
  let gallery;
  /** @type {ApprovalQueue} */
  let approvalQueue;
  /** @type {DashboardServer} */
  let dashboard;
  let port = 0;

  const baseStatus = () => ({
    settings: { readOnlyMode: false },
    proxy: { paused: false, running: true, port: 8932 },
    tailscale: { active: false, httpsPort: 443, funnelPath: '/browser' },
    urls: {
      sharedPublicMcp: 'https://sam-pc.ts.net/mcp/SECRET_TOKEN_ABCDEF1234567890',
      sharedPublicSse: 'https://sam-pc.ts.net/sse/SECRET_TOKEN_ABCDEF1234567890',
      sharedLocalMcp: 'http://127.0.0.1:8932/mcp/SECRET_TOKEN_ABCDEF1234567890',
    },
    services: {},
  });

  before(async () => {
    auditLog = new AuditLog();
    gallery = new ScreenshotGallery();
    approvalQueue = new ApprovalQueue();
    dashboard = new DashboardServer({
      auditLog,
      listenPort: 0,
      screenshotGallery: gallery,
      approvalQueue,
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => baseStatus(),
        getMetricsSnapshot: () => ({ requests: 42 }),
        setPaused: async (/** @type {boolean} */ p) => ({ ...baseStatus(), proxy: { paused: p, running: true } }),
        setFunnelEnabled: async (/** @type {boolean} */ e) => ({ ...baseStatus(), tailscale: { active: e } }),
        rotateToken: async () => ({ ...baseStatus(), rotated: true }),
        restartPlaywright: async () => ({ ...baseStatus(), restarted: true }),
        clearAuditLog: async () => ({ ...baseStatus(), cleared: true }),
        getSharedDashboardState: async () => ({ ...baseStatus(), shared: true }),
        updateSharedSettings: async (/** @type {any} */ patch) => ({ patched: patch }),
        testWebhooks: async (/** @type {any} */ opts) => ({
          ok: true,
          results: [{ id: opts?.targetId ?? 't1', type: 'ntfy', ok: true }],
        }),
        setServiceEnabled: async (/** @type {string} */ id, /** @type {boolean} */ enabled) => ({ id, enabled }),
        restartAllServices: async (/** @type {string} */ mode) => ({ mode, ok: true }),
        restartService: async (/** @type {string} */ id, /** @type {string} */ mode) => ({ id, mode, ok: true }),
        getConnectorDashboardState: async () => ({ connections: [] }),
        updateConnectorSettings: async (/** @type {any} */ p) => ({ ok: true, p }),
        connectorUpsert: async (/** @type {any} */ c) => ({ ok: true, id: c.id ?? 'c1' }),
        connectorSetSecrets: async (/** @type {string} */ id) => ({ ok: true, id }),
        connectorDelete: async (/** @type {string} */ id) => ({ ok: true, id }),
        connectorToggle: async (/** @type {string} */ id, /** @type {boolean} */ enabled) => ({
          ok: true,
          id,
          enabled,
        }),
        connectorTest: async (/** @type {string} */ id) => ({ ok: true, id }),
        connectorActionMutate: async (/** @type {any} */ p) => ({ ok: true, p }),
        getConnectorMcpStatus: async () => ({ servers: [] }),
        refreshConnectorMcp: async (/** @type {string} */ id) => ({ ok: true, id }),
        disconnectConnectorMcp: async (/** @type {string} */ id) => ({ ok: true, id }),
        getDbDashboardState: async () => ({ connections: [] }),
        updateDbSettings: async (/** @type {any} */ p) => ({ ok: true, p }),
        dbUpsert: async (/** @type {any} */ c) => ({ ok: true, id: c.id ?? 'd1' }),
        dbSetSecrets: async (/** @type {string} */ id) => ({ ok: true, id }),
        dbDelete: async (/** @type {string} */ id) => ({ ok: true, id }),
        dbToggle: async (/** @type {string} */ id, /** @type {boolean} */ enabled) => ({ ok: true, id, enabled }),
        dbTest: async (/** @type {string} */ id) => ({ ok: true, id }),
        getAutomationDashboardState: async () => ({ workflows: [] }),
        updateAutomationSettings: async (/** @type {any} */ p) => ({ ok: true, p }),
        automationSaveWorkflow: async (/** @type {any} */ p) => ({ ok: true, id: p.id ?? 'wf1' }),
        automationDeleteWorkflow: async (/** @type {string} */ id) => ({ ok: true, id }),
        automationRotateWebhookSecret: async (/** @type {string} */ id) => ({ workflowId: id, secret: 'rot_secret' }),
        automationDeleteWebhookSecret: async (/** @type {string} */ id) => ({ workflowId: id, deleted: true }),
        automationDryRunWorkflow: async (/** @type {string} */ id) => ({ ok: true, id, dryRun: true }),
        automationRunWorkflow: async (/** @type {string} */ id) => ({ ok: true, id, runId: 'run_1' }),
        automationCancelRun: async (/** @type {string} */ runId) => ({ ok: true, runId }),
        automationToggleSchedule: async (/** @type {string} */ id, /** @type {boolean} */ enabled) => ({
          ok: true,
          id,
          enabled,
        }),
      }),
    });
    port = await dashboard.start();
  });

  after(async () => {
    await dashboard.stop();
  });

  it('exercises shared, playwright, audit, webhook, and service orchestration routes', async () => {
    assert.equal((await apiReq(port, 'POST', '/api/playwright/restart', {})).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/audit/clear', {})).statusCode, 200);
    assert.equal((await apiReq(port, 'GET', '/api/shared/status')).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/shared/settings', { readOnlyMode: false })).statusCode, 200);
    const wh = await apiReq(port, 'POST', '/api/webhooks/test', { targetId: 'ntfy-1' });
    assert.equal(wh.statusCode, 200);
    assert.equal(wh.json.ok, true);

    assert.equal((await apiReq(port, 'POST', '/api/services/folder/enable', {})).statusCode, 400);
    assert.equal((await apiReq(port, 'POST', '/api/services/folder/enable', { enabled: true })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/services/restart-all', { mode: 'quick' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/services/folder/restart', { mode: 'quick' })).statusCode, 200);
  });

  it('exercises connector, federation, db, and automation CRUD API routes', async () => {
    // Connector
    assert.equal((await apiReq(port, 'GET', '/api/connector/state')).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/connector/settings', { enabled: true })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/connector/connections', { id: 'c1' })).statusCode, 200);
    assert.equal(
      (await apiReq(port, 'POST', '/api/connector/secrets', { id: 'c1', secrets: { apiKey: 'x' } })).statusCode,
      200
    );
    assert.equal((await apiReq(port, 'POST', '/api/connector/toggle', { id: 'c1', enabled: false })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/connector/test', { id: 'c1' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/connector/actions', { id: 'c1', op: 'list' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/connector/delete', { id: 'c1' })).statusCode, 200);
    assert.equal((await apiReq(port, 'GET', '/api/connector/mcp/status')).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/connector/mcp/refresh', { id: 's1' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/connector/mcp/disconnect', { id: 's1' })).statusCode, 200);

    // DB
    assert.equal((await apiReq(port, 'GET', '/api/db/state')).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/db/settings', { enabled: true })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/db/connections', { id: 'd1' })).statusCode, 200);
    assert.equal(
      (await apiReq(port, 'POST', '/api/db/secrets', { id: 'd1', secrets: { password: 'pw' } })).statusCode,
      200
    );
    assert.equal((await apiReq(port, 'POST', '/api/db/toggle', { id: 'd1', enabled: true })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/db/test', { id: 'd1' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/db/delete', { id: 'd1' })).statusCode, 200);

    // Automation
    assert.equal((await apiReq(port, 'GET', '/api/automation/state')).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/automation/settings', { enabled: true })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/automation/workflows', { id: 'wf1' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/automation/workflows/dry-run', { id: 'wf1' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/automation/workflows/run', { id: 'wf1' })).statusCode, 200);
    assert.equal((await apiReq(port, 'POST', '/api/automation/runs/cancel', { runId: 'run_1' })).statusCode, 200);
    assert.equal(
      (await apiReq(port, 'POST', '/api/automation/schedules/toggle', { id: 'wf1', enabled: true })).statusCode,
      200
    );
    assert.equal((await apiReq(port, 'POST', '/api/automation/workflows/delete', { id: 'wf1' })).statusCode, 200);
  });

  it('rejects non-loopback LAN requests on privileged routes and redacts bearer tokens in LAN status', async () => {
    // Fake forwarding header marks request as non-same-machine
    const lanHdrs = { 'X-Forwarded-For': '192.168.1.50' };

    for (const [m, p] of [
      ['POST', '/api/playwright/restart'],
      ['POST', '/api/audit/clear'],
      ['POST', '/api/shared/settings'],
      ['POST', '/api/webhooks/test'],
      ['POST', '/api/services/folder/enable'],
      ['POST', '/api/connector/connections'],
      ['POST', '/api/db/connections'],
      ['POST', '/api/automation/workflows'],
    ]) {
      const res = await apiReq(port, m, p, {}, lanHdrs);
      assert.equal(res.statusCode, 403, `Expected 403 for LAN ${m} ${p}, got ${res.statusCode}`);
    }

    const lanStatus = await apiReq(port, 'GET', '/api/status', undefined, lanHdrs);
    assert.equal(lanStatus.statusCode, 200);
    assert.ok(!lanStatus.body.includes('SECRET_TOKEN_ABCDEF1234567890'), 'LAN /api/status must redact bearer tokens');

    const lanShared = await apiReq(port, 'GET', '/api/shared/status', undefined, lanHdrs);
    assert.equal(lanShared.statusCode, 200);
    assert.ok(
      !lanShared.body.includes('SECRET_TOKEN_ABCDEF1234567890'),
      'LAN /api/shared/status must redact bearer tokens'
    );
  });

  it('returns 501 when optional controller callbacks are absent', async () => {
    const bare = new DashboardServer({
      auditLog,
      listenPort: 0,
      screenshotGallery: gallery,
      approvalQueue,
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => baseStatus(),
        setPaused: async () => baseStatus(),
        setFunnelEnabled: async () => baseStatus(),
        rotateToken: async () => baseStatus(),
        restartPlaywright: async () => baseStatus(),
        clearAuditLog: async () => baseStatus(),
      }),
    });
    const barePort = await bare.start();
    try {
      assert.equal((await apiReq(barePort, 'GET', '/api/shared/status')).statusCode, 501);
      assert.equal((await apiReq(barePort, 'POST', '/api/shared/settings', {})).statusCode, 501);
      assert.equal((await apiReq(barePort, 'POST', '/api/webhooks/test', {})).statusCode, 501);
      assert.equal((await apiReq(barePort, 'POST', '/api/services/folder/enable', { enabled: true })).statusCode, 501);
      assert.equal((await apiReq(barePort, 'POST', '/api/services/restart-all', {})).statusCode, 501);
      assert.equal((await apiReq(barePort, 'GET', '/api/connector/state')).statusCode, 501);
      assert.equal((await apiReq(barePort, 'GET', '/api/db/state')).statusCode, 501);
      assert.equal((await apiReq(barePort, 'GET', '/api/automation/state')).statusCode, 501);
      assert.equal(/** @type {any} */ (bare)._sseEventStore.ttlMs, Number.MAX_SAFE_INTEGER);
    } finally {
      await bare.stop();
    }
  });

  it('keeps dashboard SSE event IDs strictly monotonic without idle TTL eviction', () => {
    const srv = new DashboardServer({
      auditLog,
      listenPort: 0,
      screenshotGallery: gallery,
      approvalQueue,
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => baseStatus(),
        setPaused: async () => baseStatus(),
        setFunnelEnabled: async () => baseStatus(),
        rotateToken: async () => baseStatus(),
        restartPlaywright: async () => baseStatus(),
        clearAuditLog: async () => baseStatus(),
      }),
    });
    const store = /** @type {any} */ (srv)._sseEventStore;
    assert.equal(store.ttlMs, Number.MAX_SAFE_INTEGER);
    const first = store.append('local', 'ping', { n: 1 });
    store.prune(Date.now() + 24 * 60 * 60_000);
    const second = store.append('local', 'ping', { n: 2 });
    assert.equal(first.eventId, 'local:1');
    assert.equal(second.eventId, 'local:2');
  });
});
