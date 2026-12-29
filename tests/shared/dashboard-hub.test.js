// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

/**
 * Issues a loopback HTTP request without following redirects.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function request(port, method, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: { host: `127.0.0.1:${port}` },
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
    req.end();
  });
}

describe('Developer Hub (/hub) — Tabs, Navigation, Documentation & Redirects', () => {
  /** @type {DashboardServer} */
  let dashboard;
  let port = 0;

  before(async () => {
    const auditLog = new AuditLog(20);
    dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog,
      controller: {
        getStatusSnapshot: async () => ({ proxy: { paused: false, running: true, port: 8932 } }),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({ secret: null }),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
      },
    });
    port = await dashboard.start();
  });

  after(async () => {
    await dashboard.stop();
  });

  it('serves GET /hub with Documentation, API Reference, and Tool Playground tabs and single Developer Hub menu item', async () => {
    const res = await request(port, 'GET', '/hub');
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type'] || ''), /text\/html/);
    assert.ok(res.body.includes('Developer Hub — Local MCP'));

    // Single Developer Hub entry in #brand-switcher-menu (no separate /playground or /api-docs entries)
    const menuHrefs = Array.from(res.body.matchAll(/class="brand-menu-item[^"]*"\s+href="([^"]+)"/g), (m) => m[1]);
    assert.ok(menuHrefs.includes('/hub'), 'Developer Hub (/hub) link must be present in header menu');
    assert.ok(!menuHrefs.includes('/playground'), 'Legacy /playground must not appear in header menu');
    assert.ok(!menuHrefs.includes('/api-docs'), 'Legacy /api-docs must not appear in header menu');

    // Tab bar & default docs tab active
    assert.ok(res.body.includes('id="hub-tab-docs"'));
    assert.ok(res.body.includes('id="hub-tab-api"'));
    assert.ok(res.body.includes('id="hub-tab-playground"'));
    assert.ok(res.body.includes('id="hub-panel-docs"\n      class="hub-panel"'));
    assert.ok(res.body.includes('id="hub-panel-api"\n      class="hub-panel hidden"'));
    assert.ok(res.body.includes('id="hub-panel-playground"\n      class="hub-panel hidden"'));

    // README.md rendered with TOC, Quick Links, pre-filled Report Bug URL, and Runtime Info
    assert.ok(res.body.includes('class="markdown-body"'));
    assert.ok(res.body.includes('id="features"'));
    assert.ok(res.body.includes('class="hub-toc-link" href="#features"'));
    const repo = 'https://github.com/samliew/local-mcp';
    assert.ok(res.body.includes(repo));
    assert.ok(res.body.includes(`${repo}/issues/new?`));
    assert.ok(res.body.includes(`${repo}/blob/main/spec/architecture.md`));
    assert.ok(res.body.includes(`${repo}/tree/main/spec`));
    assert.ok(res.body.includes(`${repo}/blob/main/AGENTS.md`));
    assert.ok(res.body.includes(`${repo}/blob/main/LICENCE`));
    assert.ok(res.body.includes('https://modelcontextprotocol.io'));
    assert.ok(res.body.includes('id="hub-copy-sysinfo"'));
    const expandedHub = expandDashboardClientBundles(res.body);
    assert.ok(expandedHub.includes('window.lmcpCopyText'));
    assert.ok(expandedHub.includes('execCommand'));
    assert.ok(res.body.includes(':8932'));
    assert.ok(res.body.includes(process.version));

    // Verify every inline <script> block in /hub parses as valid JS
    const scripts = Array.from(res.body.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
    assert.ok(scripts.length >= 3, 'Expected shell, hub, api-docs, and playground inline scripts');
    for (const code of scripts) {
      assert.doesNotThrow(() => new Function(code));
    }
  });

  it('activates the requested tab via ?tab=api and ?tab=playground', async () => {
    const apiRes = await request(port, 'GET', '/hub?tab=api');
    assert.equal(apiRes.statusCode, 200);
    assert.ok(apiRes.body.includes('id="hub-panel-api"\n      class="hub-panel"'));
    assert.ok(apiRes.body.includes('id="hub-panel-docs"\n      class="hub-panel hidden"'));
    assert.ok(apiRes.body.includes('/api/docs?download=1'));

    const pgRes = await request(port, 'GET', '/hub?tab=playground');
    assert.equal(pgRes.statusCode, 200);
    assert.ok(pgRes.body.includes('id="hub-panel-playground"\n      class="hub-panel"'));
    assert.ok(pgRes.body.includes('id="hub-panel-docs"\n      class="hub-panel hidden"'));
    assert.ok(pgRes.body.includes('id="pg-tool-list"'));
  });

  it('redirects legacy /playground, /api-docs, and /docs routes to their /hub tabs', async () => {
    const pg = await request(port, 'GET', '/playground');
    assert.equal(pg.statusCode, 302);
    assert.equal(pg.headers.location, '/hub?tab=playground');

    const api = await request(port, 'GET', '/api-docs');
    assert.equal(api.statusCode, 302);
    assert.equal(api.headers.location, '/hub?tab=api');

    const docs = await request(port, 'GET', '/docs');
    assert.equal(docs.statusCode, 302);
    assert.equal(docs.headers.location, '/hub?tab=docs');
  });
});
