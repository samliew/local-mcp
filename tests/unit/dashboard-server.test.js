// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/audit-log.js';
import { DashboardServer, isAllowedDashboardHost, isAllowedMutationOrigin } from '../../src/dashboard-server.js';
import { ScreenshotGallery } from '../../src/mcp-transform.js';

/**
 * Helper to issue raw HTTP requests with explicit Host/Origin/Sec-Fetch-Site headers.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {Record<string, string>} [headers]
 * @param {string} [body]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>}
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
            headers: res.headers,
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

describe('DashboardServer', () => {
  /** @type {AuditLog} */
  let auditLog;
  /** @type {ScreenshotGallery} */
  let gallery;
  /** @type {DashboardServer} */
  let dashboard;
  let port = 0;

  let paused = false;
  let funnelEnabled = false;
  let readOnlyMode = false;
  let extendedMs = 0;
  let tokenVersion = 1;

  const makeSnapshot = () => ({
    settings: { readOnlyMode },
    proxy: { paused, running: true, port: 8932 },
    tailscale: { active: funnelEnabled, httpsPort: 443, funnelPath: '/browser' },
    urls: {
      publicMcp: 'https://sam-pc.pigeon-adelie.ts.net/browser/mcp/TEST_TOKEN_123456789012345678901234',
      localMcp: 'http://127.0.0.1:8932/mcp/TEST_TOKEN_123456789012345678901234',
    },
    tokenVersion,
    audit: auditLog.getRecent(50),
  });

  before(async () => {
    auditLog = new AuditLog(100);
    gallery = new ScreenshotGallery(5);
    dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog,
      screenshotGallery: gallery,
      controller: {
        getStatusSnapshot: async () => makeSnapshot(),
        setPaused: async (next) => {
          paused = next === undefined ? !paused : next;
          return makeSnapshot();
        },
        setFunnelEnabled: async (enabled) => {
          funnelEnabled = enabled;
          return makeSnapshot();
        },
        rotateToken: async () => {
          tokenVersion++;
          return makeSnapshot();
        },
        restartPlaywright: async () => makeSnapshot(),
        clearRateLimits: async () => makeSnapshot(),
        clearAuditLog: async () => {
          auditLog.clear();
          return makeSnapshot();
        },
        updateSettings: async (patch) => {
          if (typeof patch.readOnlyMode === 'boolean') readOnlyMode = patch.readOnlyMode;
          return makeSnapshot();
        },
        decideApproval: async (id, _approved) => ({
          found: id === 'valid-id',
          status: makeSnapshot(),
        }),
        extendIdle: async (extraMs) => {
          extendedMs += extraMs;
          return makeSnapshot();
        },
        clearScreenshots: async () => {
          gallery.clear();
          return makeSnapshot();
        },
        requestShutdown: async () => {},
      },
    });
    port = await dashboard.start();
  });

  after(async () => {
    await dashboard.stop();
  });

  it('enforces loopback Host and Origin/Sec-Fetch-Site CSRF guards', async () => {
    assert.equal(isAllowedDashboardHost(`127.0.0.1:${port}`, port), true);
    assert.equal(isAllowedDashboardHost(`localhost:${port}`, port), true);
    assert.equal(isAllowedDashboardHost('evil.example:8933', port), false);
    assert.equal(isAllowedMutationOrigin({ origin: 'https://evil.example', 'content-type': 'application/json' }, port), false);
    assert.equal(isAllowedMutationOrigin({ 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, port), false);
    assert.equal(isAllowedMutationOrigin({ 'content-type': 'text/plain' }, port, true), false);

    // DNS rebinding attempt blocked
    const rebind = await rawReq(port, 'GET', '/api/status', { host: 'attacker.com' });
    assert.equal(rebind.statusCode, 403);

    // Cross-site GET /api/status blocked
    const crossGet = await rawReq(port, 'GET', '/api/status', {
      host: `127.0.0.1:${port}`,
      'sec-fetch-site': 'cross-site',
    });
    assert.equal(crossGet.statusCode, 403);

    // Simple form POST (non-JSON Content-Type) blocked against CSRF
    const formCsrf = await rawReq(
      port,
      'POST',
      '/api/pause',
      {
        host: `127.0.0.1:${port}`,
        'content-type': 'text/plain',
      },
      '{"paused":true}'
    );
    assert.equal(formCsrf.statusCode, 403);

    // Cross-origin POST blocked
    const csrf = await rawReq(
      port,
      'POST',
      '/api/pause',
      {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      JSON.stringify({ paused: true })
    );
    assert.equal(csrf.statusCode, 403);
  });

  it('serves dashboard HTML, status API, and control mutations over loopback', async () => {
    const htmlRes = await rawReq(port, 'GET', '/', { host: `127.0.0.1:${port}` });
    assert.equal(htmlRes.statusCode, 200);
    assert.match(htmlRes.body, /Local Browser MCP/);

    const pauseRes = await rawReq(
      port,
      'POST',
      '/api/pause',
      {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      JSON.stringify({ paused: true })
    );
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(JSON.parse(pauseRes.body).status.proxy.paused, true);

    const funnelRes = await rawReq(
      port,
      'POST',
      '/api/funnel',
      {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        'content-type': 'application/json',
      },
      JSON.stringify({ enabled: true })
    );
    assert.equal(funnelRes.statusCode, 200);
    assert.equal(JSON.parse(funnelRes.body).status.tailscale.active, true);

    const rotRes = await rawReq(
      port,
      'POST',
      '/api/token/rotate',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      '{}'
    );
    assert.equal(rotRes.statusCode, 200);
    assert.equal(JSON.parse(rotRes.body).status.tokenVersion, 2);

    // QR code SVG endpoint
    const qrRes = await rawReq(port, 'GET', '/api/qr?target=publicMcp', { host: `127.0.0.1:${port}` });
    assert.equal(qrRes.statusCode, 200);
    assert.match(String(qrRes.headers['content-type']), /image\/svg\+xml/);
    assert.match(qrRes.body, /<svg/);

    // Settings update & approval decision endpoints
    const setRes = await rawReq(
      port,
      'POST',
      '/api/settings',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ readOnlyMode: true })
    );
    assert.equal(setRes.statusCode, 200);
    assert.equal(JSON.parse(setRes.body).status.settings.readOnlyMode, true);

    const appRes = await rawReq(
      port,
      'POST',
      '/api/approvals/valid-id/decide',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ approved: true })
    );
    assert.equal(appRes.statusCode, 200);

    // Audit CSV export
    const csvRes = await rawReq(port, 'GET', '/api/audit/export?format=csv', { host: `127.0.0.1:${port}` });
    assert.equal(csvRes.statusCode, 200);
    assert.match(csvRes.body, /^id,timestamp,outcome,/);

    // Screenshot gallery fetch + clear + Idle extend
    const shotMeta = gallery.add({
      toolName: 'browser_take_screenshot',
      mimeType: 'image/jpeg',
      buffer: Buffer.from([0xff, 0xd8, 0xff]),
      originalBytes: 1000,
      optimizedBytes: 3,
    });
    const shotRes = await rawReq(port, 'GET', `/api/screenshots/${shotMeta.id}`, { host: `127.0.0.1:${port}` });
    assert.equal(shotRes.statusCode, 200);
    assert.equal(shotRes.headers['content-type'], 'image/jpeg');

    const extRes = await rawReq(
      port,
      'POST',
      '/api/idle/extend',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ minutes: 30 })
    );
    assert.equal(extRes.statusCode, 200);
    assert.equal(extendedMs, 30 * 60_000);
  });

  it('streams live audit entries over /api/events SSE', async () => {
    const received = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/events',
          headers: { host: `127.0.0.1:${port}` },
        },
        (res) => {
          let buf = '';
          res.on('data', (chunk) => {
            buf += Buffer.from(chunk).toString('utf8');
            if (buf.includes('event: entry')) {
              req.destroy();
              resolve(buf);
            }
          });
          setTimeout(() => {
            auditLog.record({
              clientIp: '198.51.100.7',
              httpMethod: 'POST',
              transport: 'mcp',
              path: '/browser/mcp/[REDACTED]',
              rpcMethod: 'tools/call',
              toolName: 'browser_navigate',
              argsSummary: '{"url":"https://example.com"}',
              statusCode: 200,
              durationMs: 14,
              outcome: 'allowed',
              note: null,
            });
          }, 30);
        }
      );
      req.on('error', (err) => {
        // Ignore ECONNRESET after manual destroy()
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ECONNRESET') {
          reject(err);
        }
      });
    });

    assert.match(String(received), /event: entry/);
    assert.match(String(received), /browser_navigate/);
  });
});
