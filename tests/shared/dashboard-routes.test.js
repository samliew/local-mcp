// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handleAutomationRoutes } from '../../src/shared/dashboard-routes/automation-routes.js';
import { handleConnectorRoutes } from '../../src/shared/dashboard-routes/connector-routes.js';
import { handleDbRoutes } from '../../src/shared/dashboard-routes/db-routes.js';
import { handleDownloadRoutes } from '../../src/shared/dashboard-routes/download-routes.js';
import { createMockRes } from '../helpers/test-utils.js';

/**
 * Builds a minimal DomainRouteContext for unit-testing dashboard route handlers.
 *
 * @param {{
 *   method: string,
 *   pathname: string,
 *   query?: string,
 *   body?: Record<string, unknown>,
 *   readJsonBodyError?: Error,
 *   controller?: Record<string, any>,
 *   isSameMachine?: boolean,
 *   isTrustedLocal?: boolean,
 *   isMaintenanceAuthorized?: boolean,
 * }} opts
 */
function makeCtx(opts) {
  const { res, state } = createMockRes();
  /** @type {Array<{ status: number, payload: unknown }>} */
  const sent = [];
  /** @type {unknown[]} */
  const broadcasts = [];
  const fullUrl = `http://127.0.0.1:8933${opts.pathname}${opts.query ? `?${opts.query}` : ''}`;
  const req = /** @type {any} */ ({
    method: opts.method,
    url: `${opts.pathname}${opts.query ? `?${opts.query}` : ''}`,
    headers: { host: '127.0.0.1:8933' },
    socket: { remoteAddress: opts.isSameMachine === false ? '192.168.1.50' : '127.0.0.1' },
  });
  /** @type {import('../../src/shared/dashboard-routes/connector-routes.js').DomainRouteContext} */
  const ctx = {
    req,
    res,
    method: opts.method,
    pathname: opts.pathname,
    parsedUrl: new URL(fullUrl),
    controller: opts.controller ?? {},
    broadcastState: (snap) => broadcasts.push(snap),
    readJsonBody: async () => {
      if (opts.readJsonBodyError) throw opts.readJsonBodyError;
      return opts.body ?? {};
    },
    sendJson: (_r, status, payload) => {
      sent.push({ status, payload });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    sendCompressedJson: async (_req, _r, status, payload) => {
      sent.push({ status, payload });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    formatSafeErrorMessage: (err) => (err instanceof Error ? err.message : String(err)),
    isSameMachineRequest: () => opts.isSameMachine !== false,
    isTrustedLocalRequest: () =>
      opts.isTrustedLocal !== undefined ? opts.isTrustedLocal : opts.isSameMachine !== false,
    isMaintenanceAuthorized: () =>
      opts.isMaintenanceAuthorized !== undefined ? opts.isMaintenanceAuthorized : opts.isSameMachine !== false,
    normalizeIp: (ip) => ip,
  };
  return { ctx, state, sent, broadcasts };
}

describe('Dashboard route handlers (automation, db, connector, download)', () => {
  it('handleAutomationRoutes returns false for unrelated paths, 501 when disabled, and 200 for state', async () => {
    const unrelated = makeCtx({ method: 'GET', pathname: '/api/other/state' });
    assert.equal(await handleAutomationRoutes(unrelated.ctx), false);

    const disabled = makeCtx({ method: 'GET', pathname: '/api/automation/state', controller: {} });
    assert.equal(await handleAutomationRoutes(disabled.ctx), true);
    assert.equal(disabled.sent[0].status, 501);

    const enabled = makeCtx({
      method: 'GET',
      pathname: '/api/automation/state',
      controller: { getAutomationDashboardState: async () => ({ workflows: [], runs: [] }) },
    });
    assert.equal(await handleAutomationRoutes(enabled.ctx), true);
    assert.equal(enabled.sent[0].status, 200);
    assert.equal(/** @type {any} */ (enabled.sent[0].payload).ok, true);

    const preview = makeCtx({ method: 'GET', pathname: '/api/automation/cron-preview', query: 'expr=0+9+*+*+1-5' });
    assert.equal(await handleAutomationRoutes(preview.ctx), true);
    assert.equal(preview.sent[0].status, 200);
    assert.equal(/** @type {any} */ (preview.sent[0].payload).valid, true);
    assert.match(String(/** @type {any} */ (preview.sent[0].payload).human), /09:00/);
  });

  it('handleDbRoutes returns false for unrelated paths, 501 when disabled, and broadcasts on settings update', async () => {
    const unrelated = makeCtx({ method: 'GET', pathname: '/api/other' });
    assert.equal(await handleDbRoutes(unrelated.ctx), false);

    const disabled = makeCtx({ method: 'GET', pathname: '/api/db/state', controller: {} });
    assert.equal(await handleDbRoutes(disabled.ctx), true);
    assert.equal(disabled.sent[0].status, 501);

    const updated = makeCtx({
      method: 'POST',
      pathname: '/api/db/settings',
      body: { readOnly: true },
      controller: {
        updateDbSettings: async (/** @type {any} */ b) => ({ readOnly: b.readOnly }),
        getStatusSnapshot: async () => ({ services: { db: { readOnly: true } } }),
      },
    });
    assert.equal(await handleDbRoutes(updated.ctx), true);
    assert.equal(updated.sent[0].status, 200);
    assert.equal(updated.broadcasts.length, 1);
  });

  it('handleConnectorRoutes returns false for unrelated paths, 501 when disabled, and handles state GET', async () => {
    const unrelated = makeCtx({ method: 'GET', pathname: '/api/other' });
    assert.equal(await handleConnectorRoutes(unrelated.ctx), false);

    const disabled = makeCtx({ method: 'GET', pathname: '/api/connector/state', controller: {} });
    assert.equal(await handleConnectorRoutes(disabled.ctx), true);
    assert.equal(disabled.sent[0].status, 501);

    const ok = makeCtx({
      method: 'GET',
      pathname: '/api/connector/state',
      controller: { getConnectorDashboardState: async () => ({ connections: [] }) },
    });
    assert.equal(await handleConnectorRoutes(ok.ctx), true);
    assert.equal(ok.sent[0].status, 200);
    assert.equal(/** @type {any} */ (ok.sent[0].payload).ok, true);
  });

  it('handleDownloadRoutes gates maintenance endpoints on isMaintenanceAuthorized and serves status/logs', async () => {
    const unrelated = makeCtx({ method: 'GET', pathname: '/api/other' });
    assert.equal(await handleDownloadRoutes(unrelated.ctx), false);

    const disabled = makeCtx({ method: 'GET', pathname: '/api/download/status', controller: {} });
    assert.equal(await handleDownloadRoutes(disabled.ctx), true);
    assert.equal(disabled.sent[0].status, 501);

    const ok = makeCtx({
      method: 'GET',
      pathname: '/api/download/status',
      controller: { getDownloadDashboardState: async () => ({ running: true }) },
    });
    assert.equal(await handleDownloadRoutes(ok.ctx), true);
    assert.equal(ok.sent[0].status, 200);
    assert.equal(/** @type {any} */ (ok.sent[0].payload).ok, true);

    const installOk = makeCtx({
      method: 'POST',
      pathname: '/api/download/install',
      controller: {
        installMdmSidecar: async () => ({ ok: true }),
        getStatusSnapshot: async () => ({ services: {} }),
      },
    });
    assert.equal(await handleDownloadRoutes(installOk.ctx), true);
    assert.equal(installOk.sent[0].status, 200);
    assert.equal(installOk.broadcasts.length, 1);
  });

  it('handleDownloadRoutes enforces 403 trust guards on all mutating endpoints and propagates 400 body errors', async () => {
    const guardedRoutes = [
      '/api/download/settings',
      '/api/download/install',
      '/api/download/update-helpers',
      '/api/download/restart',
      '/api/download/pick-folder',
    ];
    for (const pathname of guardedRoutes) {
      let called = false;
      const untrusted = makeCtx({
        method: 'POST',
        pathname,
        isSameMachine: false,
        isTrustedLocal: false,
        controller: {
          updateDownloadSettings: async () => {
            called = true;
            return { ok: true };
          },
          installMdmSidecar: async () => {
            called = true;
            return { ok: true };
          },
          updateMdmHelpers: async () => {
            called = true;
            return { ok: true };
          },
          restartMdmSidecar: async () => {
            called = true;
            return { ok: true };
          },
          pickDownloadFolder: async () => {
            called = true;
            return { ok: true };
          },
        },
      });
      assert.equal(await handleDownloadRoutes(untrusted.ctx), true, `${pathname} should be handled`);
      assert.equal(untrusted.sent[0].status, 403, `${pathname} must return 403 for untrusted LAN`);
      assert.equal(called, false, `${pathname} must not invoke controller when 403`);
    }

    const badJsonErr = Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
    const badBody = makeCtx({
      method: 'POST',
      pathname: '/api/download/settings',
      readJsonBodyError: badJsonErr,
      controller: { updateDownloadSettings: async () => ({ ok: true }) },
    });
    assert.equal(await handleDownloadRoutes(badBody.ctx), true);
    assert.equal(badBody.sent[0].status, 400);
    assert.match(String(/** @type {any} */ (badBody.sent[0].payload).error), /Invalid JSON body/);
  });

  it('propagates controller statusCode and 500 errors across automation, db, and connector routes', async () => {
    const badCron = makeCtx({ method: 'GET', pathname: '/api/automation/cron-preview', query: 'expr=not+a+cron' });
    assert.equal(await handleAutomationRoutes(badCron.ctx), true);
    assert.equal(badCron.sent[0].status, 200);
    assert.equal(/** @type {any} */ (badCron.sent[0].payload).valid, false);

    const autoErr = makeCtx({
      method: 'POST',
      pathname: '/api/automation/settings',
      controller: {
        updateAutomationSettings: async () => {
          throw Object.assign(new Error('Invalid maxSteps'), { statusCode: 400 });
        },
      },
    });
    assert.equal(await handleAutomationRoutes(autoErr.ctx), true);
    assert.equal(autoErr.sent[0].status, 400);
    assert.equal(/** @type {any} */ (autoErr.sent[0].payload).error, 'Invalid maxSteps');

    const dbErr = makeCtx({
      method: 'POST',
      pathname: '/api/db/settings',
      controller: {
        updateDbSettings: async () => {
          throw Object.assign(new Error('Invalid maxRows'), { statusCode: 400 });
        },
      },
    });
    assert.equal(await handleDbRoutes(dbErr.ctx), true);
    assert.equal(dbErr.sent[0].status, 400);
    assert.equal(/** @type {any} */ (dbErr.sent[0].payload).error, 'Invalid maxRows');

    const connErr = makeCtx({
      method: 'POST',
      pathname: '/api/connector/settings',
      controller: {
        updateConnectorSettings: async () => {
          throw new Error('Disk full');
        },
      },
    });
    assert.equal(await handleConnectorRoutes(connErr.ctx), true);
    assert.equal(connErr.sent[0].status, 400);
    assert.equal(/** @type {any} */ (connErr.sent[0].payload).error, 'Disk full');
  });
});
