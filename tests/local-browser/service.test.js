// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { LocalBrowserService } from '../../src/local-browser/service.js';

describe('LocalBrowserService', () => {
  it('tracks lifecycle state, quickRestart/fullRestart, and getStatus()', async () => {
    const pwStatus = 'running';
    let pwRestarted = 0;
    let quickCount = 0;
    let paused = false;

    const svc = new LocalBrowserService({
      playwright: /** @type {any} */ ({
        getSnapshot: () => ({ status: pwStatus, browserMode: 'managed', port: 8931 }),
        restart: async () => {
          pwRestarted += 1;
        },
      }),
      proxy: /** @type {any} */ ({
        isPaused: () => paused,
        getPort: () => 8934,
        getStats: () => ({ totalForwarded: 12, activeSessions: 2 }),
      }),
      getActiveToken: () => 'tok-123',
      isReadOnly: () => true,
      onQuickRestart: async () => {
        quickCount += 1;
      },
    });

    assert.equal(svc.getStatus().state, 'stopped');
    await svc.start();
    assert.equal(svc.getStatus().state, 'running');
    assert.equal(svc.getStatus().details?.readOnly, true);
    assert.equal(svc.getStatus().totalRequests, 12);

    paused = true;
    await svc.quickRestart();
    assert.equal(quickCount, 1);
    assert.equal(svc.getStatus().state, 'paused');

    paused = false;
    await svc.fullRestart();
    assert.equal(pwRestarted, 1);
    assert.equal(svc.getStatus().state, 'running');

    const errSvc = new LocalBrowserService({
      playwright: /** @type {any} */ ({
        getSnapshot: () => ({ status: 'stopped', browserMode: 'managed', port: 8931 }),
      }),
      proxy: /** @type {any} */ ({ isPaused: () => false, getPort: () => 0, getStats: () => ({}) }),
      getActiveToken: () => '',
      onFullRestart: async () => {
        throw new Error('Playwright crashed');
      },
    });
    await assert.rejects(() => errSvc.fullRestart(), /Playwright crashed/);
    assert.equal(errSvc.getStatus().state, 'error');
    assert.equal(errSvc.getStatus().lastError, 'Playwright crashed');

    await svc.stop();
    assert.equal(svc.getStatus().state, 'stopped');
  });

  it('forwards MCP requests with sanitized x-lmcp-* headers and returns 503 when proxy is not ready', async () => {
    let seenHeaders = /** @type {Record<string, unknown> | null} */ (null);
    let seenUrl = '';
    const upstream = http.createServer((req, res) => {
      seenHeaders = { ...req.headers };
      seenUrl = req.url || '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(undefined)));
    const upPort = /** @type {import('node:net').AddressInfo} */ (upstream.address()).port;

    const svc = new LocalBrowserService({
      playwright: /** @type {any} */ ({
        getSnapshot: () => ({ status: 'running', browserMode: 'managed', port: 8931 }),
      }),
      proxy: /** @type {any} */ ({
        isPaused: () => false,
        getPort: () => upPort,
        getStats: () => ({ totalForwarded: 0, activeSessions: 0 }),
      }),
      getActiveToken: () => 'secret-tok',
    });

    const gw = http.createServer((req, res) => {
      void svc.handleMcpRequest(req, res, '/mcp', {
        method: 'token',
        scopes: ['browser:read'],
        pathToken: 'ptok',
        isLocalhost: true,
      });
    });
    await new Promise((r) => gw.listen(0, '127.0.0.1', () => r(undefined)));
    const gwPort = /** @type {import('node:net').AddressInfo} */ (gw.address()).port;

    try {
      const res = await fetch(`http://127.0.0.1:${gwPort}/browser/mcp?foo=1`, {
        method: 'POST',
        headers: {
          'x-lmcp-spoof': 'evil',
          authorization: 'Bearer secret',
        },
        body: '{}',
      });
      assert.equal(res.status, 200);
      assert.equal(seenUrl, '/mcp/secret-tok?foo=1');
      assert.equal(seenHeaders?.['x-lmcp-spoof'], undefined);
      assert.equal(seenHeaders?.authorization, undefined);
      assert.equal(seenHeaders?.['x-lmcp-read-only'], '1');
      assert.equal(seenHeaders?.['x-lmcp-localhost'], '1');
      assert.equal(seenHeaders?.['x-lmcp-path-token'], 'ptok');

      const notReadySvc = new LocalBrowserService({
        playwright: /** @type {any} */ ({ getSnapshot: () => ({ status: 'stopped' }) }),
        proxy: /** @type {any} */ ({ isPaused: () => false, getPort: () => 0, getStats: () => ({}) }),
        getActiveToken: () => '',
      });
      const nrServer = http.createServer((req, res) => {
        void notReadySvc.handleMcpRequest(req, res, '/mcp', { method: 'oauth', scopes: ['browser:read'] });
      });
      await new Promise((r) => nrServer.listen(0, '127.0.0.1', () => r(undefined)));
      const nrPort = /** @type {import('node:net').AddressInfo} */ (nrServer.address()).port;
      const nrRes = await fetch(`http://127.0.0.1:${nrPort}/mcp`, { method: 'POST', body: '{}' });
      assert.equal(nrRes.status, 503);
      await new Promise((r) => nrServer.close(() => r(undefined)));
    } finally {
      await new Promise((r) => gw.close(() => r(undefined)));
      await new Promise((r) => upstream.close(() => r(undefined)));
    }
  });
});
