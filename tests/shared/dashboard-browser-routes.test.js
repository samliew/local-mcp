// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';

/**
 * Helper to issue an HTTP request against a local DashboardServer instance.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {Record<string, unknown> | null} [body]
 * @param {Record<string, string>} [headers]
 * @returns {Promise<{ status: number, json: Record<string, unknown> }>}
 */
function requestJson(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          ...(payload !== null
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          /** @type {Record<string, unknown>} */
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('DashboardServer browser profile and CDP launcher routes', () => {
  it('routes GET/POST/POST-delete profile endpoints and enforces loopback on launch-cdp', async () => {
    /** @type {string[]} */
    const calls = [];
    const server = new DashboardServer({
      listenPort: 0,
      host: '127.0.0.1',
      auditLog: new AuditLog({ maxEntries: 50 }),
      controller: /** @type {any} */ ({
        getStatusSnapshot: () => ({ ok: true }),
        listBrowserProfiles: async (/** @type {any} */ { engine } = {}) => {
          calls.push(`list:${engine ?? 'default'}`);
          return { ok: true, engine: engine ?? 'chrome', activeProfile: 'default', profiles: [] };
        },
        createBrowserProfile: async (/** @type {any} */ { engine, name } = {}) => {
          calls.push(`create:${engine ?? 'default'}:${name ?? ''}`);
          return { ok: true, engine: engine ?? 'chrome', name, profiles: [] };
        },
        deleteBrowserProfile: async (/** @type {any} */ { engine, name } = {}) => {
          calls.push(`delete:${engine ?? 'default'}:${name ?? ''}`);
          if (name === 'default') throw new Error('Cannot delete the default browser profile.');
          return { ok: true, engine: engine ?? 'chrome', name, deleted: true, profiles: [] };
        },
        launchLocalChromeCdp: async (/** @type {any} */ { isLoopback, port } = {}) => {
          calls.push(`launch:${Boolean(isLoopback)}:${port ?? 9222}`);
          return { ok: true, launched: true, endpoint: `http://127.0.0.1:${port ?? 9222}` };
        },
        listBrowserStorageStates: async (/** @type {any} */ { engine } = {}) => {
          calls.push(`states-list:${engine ?? 'default'}`);
          return { ok: true, engine: engine ?? 'chrome', activeStorageState: '', states: [] };
        },
        importBrowserStorageState: async (/** @type {any} */ { engine, name, isLoopback } = {}) => {
          calls.push(`states-import:${engine ?? 'default'}:${name ?? ''}:${Boolean(isLoopback)}`);
          return { ok: true, engine: engine ?? 'chrome', name, states: [{ name }] };
        },
        exportBrowserStorageState: async (/** @type {any} */ { engine, name, isLoopback } = {}) => {
          calls.push(`states-export:${engine ?? 'default'}:${name ?? ''}:${Boolean(isLoopback)}`);
          return { ok: true, engine: engine ?? 'chrome', name, state: { cookies: [], origins: [] } };
        },
        deleteBrowserStorageState: async (/** @type {any} */ { engine, name } = {}) => {
          calls.push(`states-delete:${engine ?? 'default'}:${name ?? ''}`);
          return { ok: true, engine: engine ?? 'chrome', name, deleted: true, states: [] };
        },
      }),
    });

    await server.start();
    try {
      const port = server.getPort();
      const origin = { origin: `http://127.0.0.1:${port}` };

      const listRes = await requestJson(port, 'GET', '/api/browser/profiles?engine=firefox');
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.engine, 'firefox');

      const createRes = await requestJson(
        port,
        'POST',
        '/api/browser/profiles',
        { engine: 'chrome', name: 'work' },
        origin
      );
      assert.equal(createRes.status, 200);
      assert.equal(createRes.json.name, 'work');

      const delOk = await requestJson(
        port,
        'POST',
        '/api/browser/profiles/delete',
        { engine: 'chrome', name: 'work' },
        origin
      );
      assert.equal(delOk.status, 200);
      assert.equal(delOk.json.deleted, true);

      const delDefault = await requestJson(
        port,
        'POST',
        '/api/browser/profiles/delete',
        { engine: 'chrome', name: 'default' },
        origin
      );
      assert.equal(delDefault.status, 400);

      const launchOk = await requestJson(port, 'POST', '/api/browser/launch-cdp', { port: 9222 }, origin);
      assert.equal(launchOk.status, 200);
      assert.equal(launchOk.json.launched, true);

      const launchRemote = await requestJson(
        port,
        'POST',
        '/api/browser/launch-cdp',
        { port: 9222 },
        { ...origin, 'x-forwarded-for': '203.0.113.10' }
      );
      assert.equal(launchRemote.status, 403);
      assert.match(String(launchRemote.json.error ?? ''), /loopback/i);
      assert.ok(calls.includes('list:firefox'));
      assert.ok(calls.includes('create:chrome:work'));
      assert.ok(calls.includes('delete:chrome:work'));
      assert.ok(calls.includes('launch:true:9222'));

      const stList = await requestJson(port, 'GET', '/api/browser/storage-states?engine=chrome');
      assert.equal(stList.status, 200);
      assert.equal(stList.json.engine, 'chrome');

      const stImport = await requestJson(
        port,
        'POST',
        '/api/browser/storage-states/import',
        { engine: 'chrome', name: 'work-auth', state: { cookies: [], origins: [] } },
        origin
      );
      assert.equal(stImport.status, 200);
      assert.equal(stImport.json.name, 'work-auth');

      const stImportRemote = await requestJson(
        port,
        'POST',
        '/api/browser/storage-states/import',
        { engine: 'chrome', name: 'work-auth', state: { cookies: [], origins: [] } },
        { ...origin, 'x-forwarded-for': '203.0.113.10' }
      );
      assert.equal(stImportRemote.status, 403);

      const stExport = await requestJson(
        port,
        'GET',
        '/api/browser/storage-states/export?engine=chrome&name=work-auth'
      );
      assert.equal(stExport.status, 200);
      assert.deepEqual(stExport.json.state, { cookies: [], origins: [] });

      const stExportRemote = await requestJson(
        port,
        'GET',
        '/api/browser/storage-states/export?engine=chrome&name=work-auth',
        null,
        { 'x-forwarded-for': '203.0.113.10' }
      );
      assert.equal(stExportRemote.status, 403);

      const stDelete = await requestJson(
        port,
        'POST',
        '/api/browser/storage-states/delete',
        { engine: 'chrome', name: 'work-auth' },
        origin
      );
      assert.equal(stDelete.status, 200);
      assert.equal(stDelete.json.deleted, true);

      assert.ok(calls.includes('states-list:chrome'));
      assert.ok(calls.includes('states-import:chrome:work-auth:true'));
      assert.ok(calls.includes('states-export:chrome:work-auth:true'));
      assert.ok(calls.includes('states-delete:chrome:work-auth'));

      const restDel = await requestJson(port, 'DELETE', '/api/browser/profiles/work?engine=chrome', null, {
        ...origin,
        'content-type': 'application/json',
      });
      assert.equal(restDel.status, 200);
      assert.equal(restDel.json.deleted, true);

      const badDelete = await requestJson(port, 'DELETE', '/api/browser/profiles/%E0%A4%A', null, {
        ...origin,
        'content-type': 'application/json',
      });
      assert.equal(badDelete.status, 400);
    } finally {
      await server.stop();
    }
  });
});
