// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TokenBucketLimiter } from '../../src/local-connector/policy.js';
import { createConnectorTools, renderActionPath } from '../../src/local-connector/tools.js';
import { DEFAULT_CONNECTOR_SETTINGS } from '../../src/shared/settings-store.js';

/**
 * Builds a minimal mock harness for `createConnectorTools` branch tests.
 *
 * @param {{
 *   connections?: Array<Record<string, unknown>>,
 *   readOnly?: boolean,
 *   serviceReadOnly?: boolean,
 *   rateLimitPerMin?: number,
 *   httpHandler?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   disableOnGetCount?: number,
 * }} [opts]
 */
function makeConnectorHarness(opts = {}) {
  /** @type {Map<string, any>} */
  const connMap = new Map();
  for (const c of opts.connections ?? []) {
    connMap.set(String(c.id), { ...c });
  }
  let getCount = 0;
  /** @type {string[]} */
  const metrics = [];

  const store = /** @type {any} */ ({
    list: () => Array.from(connMap.values()),
    get: (/** @type {string} */ id) => {
      getCount += 1;
      const c = connMap.get(id) ?? null;
      if (c && opts.disableOnGetCount && getCount >= opts.disableOnGetCount) {
        return { ...c, enabled: false };
      }
      return c;
    },
    create: async (/** @type {any} */ input) => {
      const id = String(input.id || 'conn-new');
      const created = { id, enabled: true, actions: [], ...input };
      connMap.set(id, created);
      return created;
    },
    update: async (/** @type {string} */ id, /** @type {any} */ patch) => {
      const cur = connMap.get(id);
      if (!cur) throw new Error(`Connection "${id}" not found.`);
      const next = { ...cur, ...patch };
      connMap.set(id, next);
      return next;
    },
    remove: async (/** @type {string} */ id) => connMap.delete(id),
    listActions: (/** @type {string} */ id) => connMap.get(id)?.actions ?? [],
  });

  const httpClient = /** @type {any} */ ({
    executeRequest: async (/** @type {Record<string, unknown>} */ req) => {
      if (opts.httpHandler) return opts.httpHandler(req);
      return {
        ok: true,
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: { ok: true },
        truncated: false,
        durationMs: 5,
      };
    },
  });

  const oauthManager = /** @type {any} */ ({
    getAuthStatus: () => ({ connected: false }),
    startAuthorization: async () => ({ authorizeUrl: 'https://auth.example.com/start' }),
  });

  const limiter = new TokenBucketLimiter();
  const settings = {
    ...DEFAULT_CONNECTOR_SETTINGS,
    readOnly: Boolean(opts.serviceReadOnly),
    defaultRateLimitPerMin: opts.rateLimitPerMin ?? 60,
  };

  const tools = createConnectorTools({
    getStore: () => store,
    getHttpClient: () => httpClient,
    getOAuthManager: () => oauthManager,
    getRateLimiter: () => limiter,
    getSettings: () => settings,
    getReadOnly: () => Boolean(opts.readOnly),
    getBlockedLocalPorts: () => [],
    getDashboardUrl: () => 'http://127.0.0.1:4545',
    getLookupFn: () => /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
    onMetric: (ev) => metrics.push(ev),
  });

  return {
    byName: new Map(tools.map((t) => [t.name, t])),
    metrics,
    connMap,
  };
}

describe('LocalConnector tools branch coverage', () => {
  it('validates renderActionPath placeholders and rejects traversal or missing params', () => {
    assert.equal(renderActionPath('/users/{id}/items/{slug}', { id: 42, slug: 'a b' }), '/users/42/items/a%20b');
    assert.throws(() => renderActionPath('/users/{id}', {}), /Missing required path parameter/);
    assert.throws(() => renderActionPath('/users/{id}', { id: 'a/b' }), /Invalid path parameter/);
    assert.throws(() => renderActionPath('/users/{id}', { id: 'a\\b' }), /Invalid path parameter/);
    assert.throws(() => renderActionPath('/users/{id}', { id: '..' }), /Invalid path parameter/);
    assert.throws(() => renderActionPath('/users/{id}', { id: 'bad\0id' }), /Invalid path parameter/);
  });

  it('covers approval queue guards, post-approval connection disable, and rate limit exhaustion', async () => {
    const writeConn = {
      id: 'api',
      name: 'API',
      enabled: true,
      baseUrl: 'https://api.example.com',
      auth: { type: 'none' },
      readOnly: false,
      allowWriteMethods: true,
      requireApproval: 'writes',
      allowedPaths: ['/**'],
      blockedPaths: [],
      rateLimitPerMin: 1,
      actions: [],
    };

    const h = makeConnectorHarness({ connections: [writeConn] });
    const reqTool = /** @type {any} */ (h.byName.get('connection_call_api'));

    // Missing approval queue
    await assert.rejects(
      () => reqTool.handler({ connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } }, {}),
      /approval queue is unavailable/i
    );

    // Denied approval
    await assert.rejects(
      () =>
        reqTool.handler(
          { connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } },
          { requestApproval: async () => ({ approved: false, reason: 'nope' }) }
        ),
      /Approval denied.*nope/
    );

    // Connection disabled during approval wait
    const hDis = makeConnectorHarness({ connections: [writeConn], disableOnGetCount: 2 });
    await assert.rejects(
      () =>
        /** @type {any} */ (hDis.byName.get('connection_call_api')).handler(
          { connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } },
          { requestApproval: async () => ({ approved: true }) }
        ),
      /disabled or removed while awaiting approval/i
    );

    // Approved write + second call hits rate limit
    const okRes = await reqTool.handler(
      { connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } },
      { requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(okRes.status, 200);
    await assert.rejects(
      () =>
        reqTool.handler(
          { connectionId: 'api', method: 'POST', path: '/items', body: { a: 2 } },
          { requestApproval: async () => ({ approved: true }) }
        ),
      /Rate limit exceeded/i
    );
    assert.ok(h.metrics.includes('approvalRequested'));
  });

  it('covers connector_paginate next-link and cursor edge cases plus unknown connection errors', async () => {
    const conn = {
      id: 'gh',
      name: 'GitHub',
      enabled: true,
      baseUrl: 'https://api.example.com',
      auth: { type: 'none' },
      readOnly: false,
      allowWriteMethods: false,
      allowedPaths: ['/**'],
      blockedPaths: [],
      actions: [],
    };
    let pageCalls = 0;
    const h = makeConnectorHarness({
      connections: [conn],
      httpHandler: async () => {
        pageCalls += 1;
        if (pageCalls === 1) {
          return {
            ok: true,
            status: 200,
            headers: { link: '<https://api.example.com/items?page=2>; rel="prev"' },
            body: { meta: { next_cursor: 'c2' }, data: [1] },
            truncated: false,
            durationMs: 3,
          };
        }
        return {
          ok: true,
          status: 200,
          headers: {},
          body: { meta: {}, data: [2] },
          truncated: false,
          durationMs: 3,
        };
      },
    });

    const pagTool = /** @type {any} */ (h.byName.get('connection_paginate'));
    const res = await pagTool.handler(
      {
        connectionId: 'gh',
        path: '/items',
        nextMode: 'json_cursor',
        cursorField: 'meta.next_cursor',
        cursorParam: 'cursor',
        maxPages: 3,
      },
      {}
    );
    assert.equal(res.pagesFetched, 2);

    // Unknown connection
    await assert.rejects(
      () =>
        /** @type {any} */ (h.byName.get('connection_call_api')).handler({ connectionId: 'missing', path: '/' }, {}),
      /not found/i
    );
  });
});
