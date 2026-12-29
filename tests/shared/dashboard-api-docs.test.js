// @ts-check
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { API_DOC_CATEGORIES, API_DOCS_VERSION, API_ENDPOINTS } from '../../src/shared/api-docs-catalog.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DASHBOARD_SERVER_PATH = path.join(ROOT_DIR, 'src', 'shared', 'dashboard-server.js');
const DASHBOARD_ROUTES_DIR = path.join(ROOT_DIR, 'src', 'shared', 'dashboard-routes');

/**
 * Extracts all Dashboard `/api/*` routes from `src/shared/dashboard-server.js`,
 * normalizing regex dynamic segments to `:id` placeholders.
 *
 * @param {string} source
 * @returns {Set<string>} Set of `"METHOD /api/..."` route signatures.
 */
function extractDashboardApiRoutes(source) {
  /** @type {Set<string>} */
  const routes = new Set();

  // find-my-way routes: `on('GET', '/api/...', ...)`
  const routerRe = /\bon\(\s*'(GET|POST|DELETE|PUT|PATCH)'\s*,\s*'(\/api\/[^']+)'/g;
  for (const m of source.matchAll(routerRe)) {
    routes.add(`${m[1]} ${m[2]}`);
  }

  // Exact routes: `method === 'GET' && pathname === '/api/...'`
  const exactRe = /method\s*===\s*'(GET|POST|DELETE|PUT|PATCH)'\s*&&\s*pathname\s*===\s*'(\/api\/[^']+)'/g;
  for (const m of source.matchAll(exactRe)) {
    routes.add(`${m[1]} ${m[2]}`);
  }

  // Regex routes: `method === 'GET' ? /^\/api\/...$/.exec(pathname)`
  const re = /method\s*===\s*'(GET|POST|DELETE|PUT|PATCH)'\s*\?\s*\/\^(\\\/api\\\/[^$]+)\$\/\.exec\(pathname\)/g;
  for (const m of source.matchAll(re)) {
    const method = m[1];
    const normalized = m[2]
      .replace(/\\\//g, '/')
      // Normalize capture groups like `([A-Za-z0-9_-]+)`, `([a-z0-9-]+)`, or `([^/]+)` to `:id`
      .replace(/\(\[[^\]]+\]\+\)/g, ':id')
      // Normalize non-capturing alias like `(?:revert|rollback)` to its primary segment (`revert`)
      .replace(/\(\?:([^|)]+)\|[^)]+\)/g, '$1');
    routes.add(`${method} ${normalized}`);
  }

  return routes;
}

/**
 * Issues a loopback HTTP request to the test DashboardServer.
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

describe('Dashboard API Docs — Route Parity & Catalog Integrity', () => {
  it('enforces 100% 1:1 route parity between dashboard-server.js and api-docs-catalog.js', async () => {
    const routeFiles = (await readdir(DASHBOARD_ROUTES_DIR))
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => path.join(DASHBOARD_ROUTES_DIR, f));
    const sources = await Promise.all([DASHBOARD_SERVER_PATH, ...routeFiles].map((f) => readFile(f, 'utf8')));
    const serverSource = sources.join('\n');
    const serverRoutes = extractDashboardApiRoutes(serverSource);
    const catalogRoutes = new Set(API_ENDPOINTS.map((ep) => `${ep.method} ${ep.path}`));

    const undocumented = [...serverRoutes].filter((r) => !catalogRoutes.has(r)).sort();
    const stale = [...catalogRoutes].filter((r) => !serverRoutes.has(r)).sort();

    assert.deepEqual(
      undocumented,
      [],
      `Undocumented Dashboard API routes in src/shared/dashboard-server.js: ${undocumented.join(', ')}`
    );
    assert.deepEqual(
      stale,
      [],
      `Stale routes in src/shared/api-docs-catalog.js not found in dashboard-server.js: ${stale.join(', ')}`
    );
    assert.ok(serverRoutes.size >= 70, `Expected at least 70 Dashboard API routes, found ${serverRoutes.size}`);
  });

  it('validates catalog integrity (unique IDs, valid categories, JSON-serializable examples)', () => {
    const categoryIds = new Set(API_DOC_CATEGORIES.map((c) => c.id));
    assert.equal(categoryIds.size, API_DOC_CATEGORIES.length, 'Category IDs must be unique');

    const endpointIds = new Set();
    const routeKeys = new Set();

    for (const ep of API_ENDPOINTS) {
      assert.ok(ep.id && typeof ep.id === 'string', 'Endpoint id must be non-empty');
      assert.ok(!endpointIds.has(ep.id), `Duplicate endpoint id: ${ep.id}`);
      endpointIds.add(ep.id);

      const routeKey = `${ep.method} ${ep.path}`;
      assert.ok(!routeKeys.has(routeKey), `Duplicate endpoint route: ${routeKey}`);
      routeKeys.add(routeKey);

      assert.ok(
        ['GET', 'POST', 'DELETE', 'PUT', 'PATCH'].includes(ep.method),
        `Unexpected method for ${ep.id}: ${ep.method}`
      );
      assert.ok(ep.path.startsWith('/api/'), `Path must start with /api/: ${ep.path}`);
      assert.ok(categoryIds.has(ep.category), `Unknown category "${ep.category}" on ${ep.id}`);
      assert.ok(ep.summary.trim().length > 0, `Empty summary on ${ep.id}`);
      assert.ok(ep.description.trim().length > 0, `Empty description on ${ep.id}`);
      assert.ok(Array.isArray(ep.statusCodes) && ep.statusCodes.length > 0, `Missing statusCodes on ${ep.id}`);

      // Verify JSON-serializability of request/response examples
      assert.doesNotThrow(() => JSON.stringify(ep.requestExample));
      assert.doesNotThrow(() => JSON.stringify(ep.responseExample));
    }
  });
});

describe('Dashboard API Docs — HTTP Routes & Navigation', () => {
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
        getStatusSnapshot: async () => ({ proxy: { paused: false, running: true } }),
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

  it('redirects legacy GET /api-docs to /hub?tab=api', async () => {
    const res = await request(port, 'GET', '/api-docs');
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, '/hub?tab=api');
  });

  it('serves GET /api/docs as JSON and attaches filename when ?download=1', async () => {
    const res = await request(port, 'GET', '/api/docs');
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type'] || ''), /application\/json/);
    assert.equal(res.headers['content-disposition'], undefined);

    const parsed = JSON.parse(res.body);
    assert.equal(parsed.version, API_DOCS_VERSION);
    assert.equal(parsed.categories.length, API_DOC_CATEGORIES.length);
    assert.equal(parsed.endpoints.length, API_ENDPOINTS.length);

    const dlRes = await request(port, 'GET', '/api/docs?download=1');
    assert.equal(dlRes.statusCode, 200);
    assert.equal(dlRes.headers['content-disposition'], 'attachment; filename="local-mcp-api-docs.json"');
    const dlParsed = JSON.parse(dlRes.body);
    assert.equal(dlParsed.endpoints.length, API_ENDPOINTS.length);
  });
});
