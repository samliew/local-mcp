// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import FindMyWay from 'find-my-way';
import { registerDashboardAssistantRoutes } from '../../src/shared/dashboard-routes/assistant-routes.js';
import { OperatorAssistant } from '../../src/shared/operator-assistant.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Starts a minimal loopback HTTP server with `registerDashboardAssistantRoutes`.
 *
 * @param {OperatorAssistant} assistant
 * @param {{ trusted?: boolean, maintenance?: boolean }} [opts]
 */
async function startTestServer(assistant, opts = {}) {
  const router = FindMyWay({ ignoreTrailingSlash: false });
  /** @type {import('../../src/shared/dashboard-static.js').DashboardRouteRegister} */
  const on = (method, routePath, handler) => {
    router.on(method, routePath, /** @type {any} */ (handler));
  };
  registerDashboardAssistantRoutes({
    on,
    getAssistant: () => assistant,
    isTrustedLocalRequest: () => opts.trusted !== false,
    isMaintenanceAuthorized: () => opts.maintenance !== false,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const found = router.find(/** @type {any} */ (req.method || 'GET'), url.pathname);
    if (!found) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    await /** @type {any} */ (found.handler)({
      req,
      res,
      parsedUrl: url,
      pathname: url.pathname,
      routeParams: found.params,
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

describe('Dashboard Assistant Routes', () => {
  it('serves info, JSON chat, SSE streaming chat, confirm, history, and reset', async () => {
    const dir = await createTempDir('lmcp-asst-routes-');
    /** @type {any[]} */
    const repaired = [];
    const controller = {
      getStatusSnapshot: async () => ({
        version: '1.8.0',
        proxy: { port: 8932, paused: false },
        dashboard: { port: 8933 },
        services: [],
      }),
      /** @param {any} o */
      runSelfRepair: async (o) => {
        repaired.push(o);
        return { ok: true };
      },
    };
    const assistant = new OperatorAssistant({ dataDir: dir, mode: 'daemon', controller });
    const srv = await startTestServer(assistant);
    try {
      const infoRes = await fetch(`${srv.baseUrl}/api/assistant/info`);
      assert.equal(infoRes.status, 200);
      const info = await infoRes.json();
      assert.equal(info.mode, 'daemon');
      assert.ok(Array.isArray(info.slashCommands));

      // JSON chat
      const jsonRes = await fetch(`${srv.baseUrl}/api/assistant/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '/status', stream: false }),
      });
      assert.equal(jsonRes.status, 200);
      const jsonData = await jsonRes.json();
      assert.equal(jsonData.ok, true);
      assert.match(jsonData.assistantEntry.content, /Local MCP Status/);

      // SSE chat with proposal
      const sseRes = await fetch(`${srv.baseUrl}/api/assistant/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ message: '/repair core', stream: true }),
      });
      assert.equal(sseRes.status, 200);
      assert.match(String(sseRes.headers.get('content-type')), /text\/event-stream/);
      const sseText = await sseRes.text();
      assert.match(sseText, /event: proposal/);
      assert.match(sseText, /event: message/);
      assert.match(sseText, /event: done/);

      // History + confirm proposal
      const histRes = await fetch(`${srv.baseUrl}/api/assistant/history`);
      const hist = await histRes.json();
      assert.equal(hist.pendingProposals.length, 1);

      const confirmRes = await fetch(`${srv.baseUrl}/api/assistant/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId: hist.pendingProposals[0].actionId, approved: true }),
      });
      assert.equal(confirmRes.status, 200);
      const confirmData = await confirmRes.json();
      assert.equal(confirmData.status, 'executed');
      assert.equal(repaired.length, 1);

      // Reset
      const resetRes = await fetch(`${srv.baseUrl}/api/assistant/reset`, { method: 'POST', body: '{}' });
      assert.equal(resetRes.status, 200);
      const afterReset = await (await fetch(`${srv.baseUrl}/api/assistant/history`)).json();
      assert.equal(afterReset.entries.length, 0);
    } finally {
      await srv.close();
    }
  });
});
