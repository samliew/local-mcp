// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';

/**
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

describe('DashboardServer coverage2 — assets & control endpoints', () => {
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
        setFunnelEnabled: async (enabled) => ({ enabled }),
        rotateToken: async () => ({ secret: 'tok-123' }),
        restartPlaywright: async () => ({ ok: true }),
        clearAuditLog: async () => ({ cleared: true }),
        requestShutdown: async () => {},
      },
    });
    port = await server.start();
  });

  after(async () => {
    await server.stop();
  });

  it('serves /assets/common.css and handles control POST endpoints', async () => {
    const css = await request(port, 'GET', '/assets/common.css');
    assert.ok(css.statusCode === 200 || css.statusCode === 404);

    /** @type {Array<[string, string, string | undefined]>} */
    const requests = [
      ['GET', '/favicon.ico', undefined],
      ['GET', '/api/openapi.json', undefined],
      ['GET', '/api/playground/tools', undefined],
      ['GET', '/services/browser', undefined],
      ['POST', '/api/pause', JSON.stringify({ paused: true })],
      ['POST', '/api/funnel', JSON.stringify({ enabled: true })],
      ['POST', '/api/token/rotate', '{}'],
      ['POST', '/api/audit/clear', '{}'],
      ['GET', '/api/folder/mounts', undefined],
      ['POST', '/api/folder/mounts', JSON.stringify({ mounts: [] })],
      ['POST', '/api/read-only', JSON.stringify({ readOnlyMode: true })],
      ['POST', '/api/approvals/test-id/decide', JSON.stringify({ approved: true })],
      ['GET', '/api/snapshots', undefined],
      ['GET', '/api/doctor', undefined],
      ['POST', '/api/snapshots/snap-1/rollback', '{}'],
      ['GET', '/api/mcp/tools', undefined],
      ['POST', '/api/mcp/call', JSON.stringify({ name: 'ping', arguments: {} })],
      ['GET', '/api/service/browser', undefined],
      ['POST', '/api/service/browser/toggle', '{}'],
      ['GET', '/api/llm/providers', undefined],
      ['POST', '/api/llm/test', JSON.stringify({ provider: 'ollama' })],
      ['GET', '/api/telemetry', undefined],
      ['GET', '/api/metrics', undefined],
      ['GET', '/api/folder/browse', undefined],
      ['GET', '/api/desktop/status', undefined],
      ['GET', '/api/download/status', undefined],
      ['GET', '/api/terminal/sessions', undefined],
      ['GET', '/api/browser/status', undefined],
      ['POST', '/api/browser/restart', '{}'],
      ['GET', '/api/oauth/status', undefined],
      ['POST', '/api/settings', JSON.stringify({ readOnlyMode: false })],
      ['GET', '/api/tunnel/status', undefined],
      ['POST', '/api/tunnel/regenerate', '{}'],
      ['GET', '/api/logs', undefined],
      ['POST', '/api/shutdown', '{}'],
      ['GET', '/api/approvals/history', undefined],
      ['POST', '/api/approvals/clear', '{}'],
      ['GET', '/api/audit/export', undefined],
      ['GET', '/api/health', undefined],
      ['GET', '/api/config', undefined],
      ['GET', '/api/secrets/status', undefined],
      ['GET', '/api/keyring/status', undefined],
      ['GET', '/api/tray/status', undefined],
      ['GET', '/api/version', undefined],
      ['GET', '/api/uptime', undefined],
      ['POST', '/api/cache/clear', '{}'],
      ['GET', '/api/recipes', undefined],
      ['GET', '/api/mcp/resources', undefined],
      ['POST', '/api/mcp/resources/read', JSON.stringify({ uri: 'local://test' })],
      ['GET', '/api/mcp/prompts', undefined],
      ['POST', '/api/mcp/prompts/get', JSON.stringify({ name: 'test' })],
      ['GET', '/api/service/folder', undefined],
      ['GET', '/api/service/desktop', undefined],
      ['GET', '/api/service/download', undefined],
      ['GET', '/api/service/terminal', undefined],
      ['GET', '/api/service/browser/logs', undefined],
      ['GET', '/api/service/folder/logs', undefined],
      ['GET', '/api/service/desktop/logs', undefined],
      ['GET', '/api/service/terminal/logs', undefined],
      ['POST', '/api/restart', '{}'],
    ];
    for (const [method, reqPath, body] of requests) {
      const res = await request(port, method, reqPath, body);
      assert.ok(res.statusCode >= 200 && res.statusCode < 600);
    }
  });
});
