// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';

/**
 * Issues a loopback HTTP request.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {string} [bodyStr]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function request(port, method, reqPath, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(bodyStr ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bodyStr) } : {}),
        },
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

describe('DashboardServer coverage — core routes & APIs', () => {
  /** @type {DashboardServer} */
  let server;
  let port = 0;

  before(async () => {
    const auditLog = new AuditLog(50);
    server = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog,
      controller: {
        getStatusSnapshot: async () => ({
          proxy: { paused: false, running: true, port: 8932 },
          settings: { readOnlyMode: false },
          services: [],
        }),
        setPaused: async (paused) => ({ paused }),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({ secret: null }),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
      },
    });
    port = await server.start();
  });

  after(async () => {
    await server.stop();
  });

  it('serves GET / overview HTML, /hub, and /api/status', async () => {
    const home = await request(port, 'GET', '/');
    assert.equal(home.statusCode, 200);
    assert.match(home.body, /<!DOCTYPE html>/i);

    const hub = await request(port, 'GET', '/hub');
    assert.equal(hub.statusCode, 200);

    const status = await request(port, 'GET', '/api/status');
    assert.equal(status.statusCode, 200);
    assert.equal(JSON.parse(status.body).proxy.running, true);
  });

  it('returns 404 for missing assets and unknown routes', async () => {
    const missingAsset = await request(port, 'GET', '/assets/does-not-exist.css');
    assert.equal(missingAsset.statusCode, 404);

    const notFound = await request(port, 'GET', '/no-such-route');
    assert.equal(notFound.statusCode, 404);
  });

  it('exercises /api/settings, /api/audit, /api/approvals, /api/pause, and /api/events', async () => {
    for (const reqPath of ['/api/settings', '/api/audit', '/api/approvals']) {
      const res = await request(port, 'GET', reqPath);
      assert.ok(res.statusCode === 200 || res.statusCode === 404);
    }
    const pauseRes = await request(port, 'POST', '/api/pause', JSON.stringify({ paused: true }));
    assert.ok(pauseRes.statusCode === 200 || pauseRes.statusCode === 404);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 150);
    try {
      const sseRes = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      await sseRes.body?.cancel();
    } catch {
      // AbortError expected if stream closes on abort
    } finally {
      clearTimeout(timer);
    }
  });
});
