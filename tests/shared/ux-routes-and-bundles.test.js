// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { httpRequestJson } from '../helpers/test-utils.js';

/**
 * Issues a raw HTTP GET request with custom headers and returns status, headers, and raw buffer.
 *
 * @param {number} port
 * @param {string} reqPath
 * @param {Record<string, string>} [headers]
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: Buffer }>}
 */
function httpGetRaw(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('UX & Performance HTTP routes, static bundle caching, and diff/connect endpoints', () => {
  /** @type {DashboardServer} */
  let dashboard;
  let port = 0;

  before(async () => {
    dashboard = new DashboardServer({
      auditLog: new AuditLog(),
      listenPort: 0,
      screenshotGallery: new ScreenshotGallery(),
      approvalQueue: new ApprovalQueue(),
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => ({
          settings: {},
          proxy: {},
          tailscale: {},
          urls: {},
          services: {},
          gateway: { port: 8932, token: 'test-token-1234567890' },
          tunnel: { publicUrl: null },
        }),
        listFolderSnapshots: async () => [
          {
            id: 'snap-1',
            timestamp: new Date().toISOString(),
            tool: 'edit_file',
            mountName: 'docs',
            relPath: 'readme.md',
            beforeContent: 'const x = 1;\n<script>alert(1)</script>\n',
            afterContent: 'const x = 2;\n<script>alert(1)</script>\n',
            reverted: false,
          },
        ],
      }),
    });
    port = await dashboard.start();
  });

  after(async () => {
    await dashboard.stop();
  });

  it('serves /assets/editor.bundle.js and /assets/dag.bundle.js with ETag, 304, and brotli encoding', async () => {
    for (const assetPath of ['/assets/editor.bundle.js', '/assets/dag.bundle.js']) {
      const first = await httpGetRaw(port, assetPath, { 'Accept-Encoding': 'br' });
      assert.equal(first.status, 200);
      assert.match(String(first.headers['content-type'] || ''), /application\/javascript/);
      assert.equal(first.headers['content-encoding'], 'br');
      const etag = String(first.headers.etag || '');
      assert.ok(etag.length > 0, `expected ETag for ${assetPath}`);

      const second = await httpGetRaw(port, assetPath, { 'If-None-Match': etag, 'Accept-Encoding': 'br' });
      assert.equal(second.status, 304);
      assert.equal(second.body.length, 0);
    }
  });

  it('POST /api/clients/connect returns dry-run preview on loopback and validates client parameter', async () => {
    const missing = await httpRequestJson(port, 'POST', '/api/clients/connect', {});
    assert.equal(missing.statusCode, 400);

    const preview = await httpRequestJson(port, 'POST', '/api/clients/connect', {
      client: 'cursor',
      service: 'shared',
      dryRun: true,
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json.ok, true);
    assert.equal(preview.json.dryRun, true);
    assert.equal(preview.json.client, 'cursor');
    assert.match(String(preview.json.snippet || ''), /mcpServers/);
  });

  it('GET /api/folder/snapshots/diff renders XSS-safe split and unified diff HTML and handles 400/404', async () => {
    const bad = await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff');
    assert.equal(bad.statusCode, 400);

    const missing = await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff?id=does-not-exist');
    assert.equal(missing.statusCode, 404);

    const split = await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff?id=snap-1&mode=split');
    assert.equal(split.statusCode, 200);
    assert.equal(split.json.ok, true);
    assert.equal(split.json.mode, 'split');
    assert.match(String(split.json.html || ''), /diff-split/);
    assert.equal(String(split.json.html || '').includes('<script>'), false);

    const unified = await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff?id=snap-1&mode=unified');
    assert.equal(unified.statusCode, 200);
    assert.equal(unified.json.mode, 'unified');
    assert.match(String(unified.json.html || ''), /diff-unified/);
  });

  it('GET /api/telemetry/tools includes latencyPercentiles summary', async () => {
    const res = await httpRequestJson(port, 'GET', '/api/telemetry/tools?hours=24');
    assert.equal(res.statusCode, 200);
    assert.ok(res.json.latencyPercentiles);
    assert.equal(typeof res.json.latencyPercentiles.p50, 'number');
    assert.equal(typeof res.json.latencyPercentiles.p95, 'number');
    assert.equal(typeof res.json.latencyPercentiles.p99, 'number');
  });
});
