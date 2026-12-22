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
 *   webhookHandler?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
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
        bytes: 12,
        truncated: false,
        durationMs: 5,
      };
    },
    executeWebhookSend: async (/** @type {Record<string, unknown>} */ req) => {
      if (opts.webhookHandler) return opts.webhookHandler(req);
      return { ok: true, status: 204, durationMs: 4 };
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

  it('covers connection_paginate link_header, json_next_url, origin mismatch, byte cap, and abort', async () => {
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
    const hookConn = { ...conn, id: 'hook', kind: 'webhook' };

    // 1. json_cursor + link_header with rel="next"
    let mode = 'cursor';
    let callIdx = 0;
    const h = makeConnectorHarness({
      connections: [conn, hookConn],
      httpHandler: async () => {
        callIdx += 1;
        if (mode === 'cursor') {
          if (callIdx === 1) {
            return {
              ok: true,
              status: 200,
              headers: {},
              body: { meta: { next_cursor: 'c2' }, data: [1] },
              bytes: 30,
            };
          }
          return { ok: true, status: 200, headers: {}, body: { meta: {}, data: [2] }, bytes: 20 };
        }
        if (mode === 'link_ok') {
          if (callIdx === 1) {
            return {
              ok: true,
              status: 200,
              headers: { link: '<https://api.example.com/items?page=2>; rel="next"' },
              body: [1],
              bytes: 20,
            };
          }
          return { ok: true, status: 200, headers: {}, body: [2], bytes: 20 };
        }
        if (mode === 'link_bad_origin') {
          return {
            ok: true,
            status: 200,
            headers: { link: '<https://evil.example.org/items?page=2>; rel="next"' },
            body: [1],
            bytes: 20,
          };
        }
        if (mode === 'next_url_ok') {
          if (callIdx === 1) {
            return { ok: true, status: 200, headers: {}, body: { next: '/items?page=2' }, bytes: 20 };
          }
          return { ok: true, status: 200, headers: {}, body: {}, bytes: 20 };
        }
        if (mode === 'next_url_bad_origin') {
          return { ok: true, status: 200, headers: {}, body: { next: 'https://evil.example.org/p2' }, bytes: 20 };
        }
        throw new Error('Response body exceeded maxBytes limit');
      },
    });

    const pagTool = /** @type {any} */ (h.byName.get('connection_paginate'));

    await assert.rejects(() => pagTool.handler({ connectionId: 'missing', path: '/items' }, {}), /not found/i);
    await assert.rejects(() => pagTool.handler({ connectionId: 'hook', path: '/items' }, {}), /not an API connection/i);

    const resCursor = await pagTool.handler(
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
    assert.equal(resCursor.pageCount, 2);

    mode = 'link_ok';
    callIdx = 0;
    const resLink = await pagTool.handler(
      { connectionId: 'gh', path: '/items', nextMode: 'link_header', maxPages: 3 },
      {}
    );
    assert.equal(resLink.pageCount, 2);

    mode = 'link_bad_origin';
    await assert.rejects(
      () => pagTool.handler({ connectionId: 'gh', path: '/items', nextMode: 'link_header', maxPages: 3 }, {}),
      /does not match connection origin/i
    );

    mode = 'next_url_ok';
    callIdx = 0;
    const resNextUrl = await pagTool.handler(
      { connectionId: 'gh', path: '/items', nextMode: 'json_next_url', maxPages: 3 },
      {}
    );
    assert.equal(resNextUrl.pageCount, 2);

    mode = 'next_url_bad_origin';
    await assert.rejects(
      () => pagTool.handler({ connectionId: 'gh', path: '/items', nextMode: 'json_next_url', maxPages: 3 }, {}),
      /does not match connection origin/i
    );

    mode = 'exceeded';
    const resCap = await pagTool.handler({ connectionId: 'gh', path: '/items', maxTotalBytes: 2048 }, {});
    assert.equal(resCap.truncated, true);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => pagTool.handler({ connectionId: 'gh', path: '/items' }, { signal: ac.signal }),
      /cancelled/i
    );
  });

  it('covers connection_graphql, connection_batch_call, connection_webhook_send, saved actions, and OAuth status/start', async () => {
    const apiConn = {
      id: 'api',
      name: 'API',
      enabled: true,
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: { type: 'none' },
      readOnly: false,
      allowWriteMethods: true,
      requireApproval: 'never',
      allowedPaths: ['/**'],
      blockedPaths: [],
      actions: [
        {
          id: 'get-item',
          name: 'Get Item',
          method: 'GET',
          pathTemplate: '/items/{id}',
          defaultHeaders: { 'X-App': '1' },
        },
        {
          id: 'create-item',
          name: 'Create Item',
          method: 'POST',
          pathTemplate: '/items',
          defaultHeaders: { 'Content-Type': 'text/plain' },
        },
      ],
    };
    const oauthConn = {
      ...apiConn,
      id: 'oauth-api',
      auth: { type: 'oauth2', oauth2: { scopes: ['read'], grant: 'authorization_code' } },
      secrets: { accessToken: 'tok', refreshToken: 'ref', expiresAt: Date.now() - 1000 },
    };
    const hookConn = {
      ...apiConn,
      id: 'hook',
      kind: 'webhook',
    };

    const h = makeConnectorHarness({ connections: [apiConn, oauthConn, hookConn] });

    // connection_graphql
    const gqlRes = await /** @type {any} */ (h.byName.get('connection_graphql')).handler(
      {
        connectionId: 'api',
        path: '/graphql',
        query: 'query { viewer { id } }',
        operationName: 'Viewer',
        timeoutMs: 2000,
        maxResponseBytes: 4096,
      },
      {}
    );
    assert.equal(gqlRes.status, 200);

    // connection_batch_call (raw body, JSON body, missing conn, webhook conn, stopOnError)
    const batchRes = await /** @type {any} */ (h.byName.get('connection_batch_call')).handler(
      {
        concurrency: 2,
        stopOnError: false,
        calls: [
          { connectionId: 'api', method: 'GET', path: '/a' },
          {
            connectionId: 'api',
            method: 'POST',
            path: '/b',
            body: 'raw-text',
            headers: { 'Content-Type': 'text/plain' },
          },
          { connectionId: 'api', method: 'POST', path: '/c', body: { k: 1 } },
          { connectionId: 'missing', method: 'GET', path: '/d' },
          { connectionId: 'hook', method: 'GET', path: '/e' },
        ],
      },
      {}
    );
    assert.equal(batchRes.total, 5);
    assert.equal(batchRes.results[3].ok, false);
    assert.equal(batchRes.results[4].ok, false);

    // connection_batch_call with stopOnError + byte cap
    const stopBatch = await /** @type {any} */ (h.byName.get('connection_batch_call')).handler(
      {
        concurrency: 1,
        stopOnError: true,
        calls: [
          { connectionId: 'missing', method: 'GET', path: '/x' },
          { connectionId: 'api', method: 'GET', path: '/y' },
        ],
      },
      {}
    );
    assert.match(String(stopBatch.results[1].error), /Skipped/i);

    // connection_webhook_send (non-webhook error, raw, template)
    const hookTool = /** @type {any} */ (h.byName.get('connection_webhook_send'));
    await assert.rejects(() => hookTool.handler({ connectionId: 'missing' }, {}), /not found/i);
    await assert.rejects(() => hookTool.handler({ connectionId: 'api' }, {}), /not a webhook connection/i);
    const whRes = await hookTool.handler(
      { connectionId: 'hook', mode: 'template', event: 'job_completed', title: 'Done', summary: 'All set' },
      {}
    );
    assert.equal(whRes.ok, true);

    // connection_action_list & connection_action_run
    const listAct = await /** @type {any} */ (h.byName.get('connection_action_list')).handler(
      { connectionId: 'api' },
      {}
    );
    assert.equal(listAct.count, 2);

    const runAct = /** @type {any} */ (h.byName.get('connection_action_run'));
    await assert.rejects(() => runAct.handler({ connectionId: 'hook', actionId: 'get-item' }, {}), /not an API/i);
    await assert.rejects(() => runAct.handler({ connectionId: 'api', actionId: 'nope' }, {}), /not found/i);
    const actGet = await runAct.handler(
      { connectionId: 'api', actionId: 'get-item', params: { id: 7 }, query: { full: true } },
      {}
    );
    assert.equal(actGet.status, 200);
    const actPostRaw = await runAct.handler({ connectionId: 'api', actionId: 'create-item', body: 'hello' }, {});
    assert.equal(actPostRaw.status, 200);
    const actPostJson = await runAct.handler({ connectionId: 'api', actionId: 'create-item', body: { a: 1 } }, {});
    assert.equal(actPostJson.status, 200);

    // connection_oauth_status & connection_oauth_start
    const oauthStatus = /** @type {any} */ (h.byName.get('connection_oauth_status'));
    const stOAuth = await oauthStatus.handler({ connectionId: 'oauth-api' }, {});
    assert.equal(stOAuth.connected, true);
    assert.equal(stOAuth.expired, true);
    const stNone = await oauthStatus.handler({ connectionId: 'api' }, {});
    assert.equal(stNone.connected, false);

    const oauthStart = /** @type {any} */ (h.byName.get('connection_oauth_start'));
    await assert.rejects(() => oauthStart.handler({ connectionId: 'api' }, {}), /does not use OAuth 2.0/i);
    const started = await oauthStart.handler({ connectionId: 'oauth-api' }, {});
    assert.match(started.authorizeUrl, /connect=oauth-api/);
  });
});
