// @ts-check
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { DEFAULT_CONNECTOR_SETTINGS } from '../../src/shared/settings-store.js';
import { TokenBucketLimiter } from '../../src/local-connector/policy.js';
import { createConnectorTools, renderActionPath } from '../../src/local-connector/tools.js';
import { startMockConnectorServer } from './_connector-tools-helper.js';

describe('Local Connector MCP tools & service (branches)', () => {
  /** @type {Awaited<ReturnType<typeof startMockConnectorServer>>} */
  let mockServer;

  before(async () => {
    mockServer = await startMockConnectorServer();
  });

  after(async () => {
    await mockServer.close();
  });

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
        () =>
          reqTool.handler(
            { connection_id: 'api', method: 'POST', path: '/items', body: { a: 1 } },
            { isLocalhost: true }
          ),
        /approval queue is unavailable/i
      );

      // Denied approval
      await assert.rejects(
        () =>
          reqTool.handler(
            { connection_id: 'api', method: 'POST', path: '/items', body: { a: 1 } },
            { isLocalhost: true, requestApproval: async () => ({ approved: false, reason: 'nope' }) }
          ),
        /Approval denied.*nope/
      );

      // Connection disabled during approval wait
      const hDis = makeConnectorHarness({ connections: [writeConn], disableOnGetCount: 2 });
      await assert.rejects(
        () =>
          /** @type {any} */ (hDis.byName.get('connection_call_api')).handler(
            { connection_id: 'api', method: 'POST', path: '/items', body: { a: 1 } },
            { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
          ),
        /disabled or removed while awaiting approval/i
      );

      // Approved write + second call hits rate limit
      const okRes = await reqTool.handler(
        { connection_id: 'api', method: 'POST', path: '/items', body: { a: 1 } },
        { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
      );
      assert.equal(okRes.status, 200);
      await assert.rejects(
        () =>
          reqTool.handler(
            { connection_id: 'api', method: 'POST', path: '/items', body: { a: 2 } },
            { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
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

      await assert.rejects(
        () => pagTool.handler({ connection_id: 'missing', path: '/items' }, { isLocalhost: true }),
        /not found/i
      );
      await assert.rejects(
        () => pagTool.handler({ connection_id: 'hook', path: '/items' }, { isLocalhost: true }),
        /not an API connection/i
      );

      const resCursor = await pagTool.handler(
        {
          connection_id: 'gh',
          path: '/items',
          next_mode: 'json_cursor',
          cursor_field: 'meta.next_cursor',
          cursor_param: 'cursor',
          max_pages: 3,
        },
        { isLocalhost: true }
      );
      assert.equal(resCursor.pageCount, 2);

      mode = 'link_ok';
      callIdx = 0;
      const resLink = await pagTool.handler(
        { connection_id: 'gh', path: '/items', next_mode: 'link_header', max_pages: 3 },
        { isLocalhost: true }
      );
      assert.equal(resLink.pageCount, 2);

      mode = 'link_bad_origin';
      await assert.rejects(
        () =>
          pagTool.handler(
            { connection_id: 'gh', path: '/items', next_mode: 'link_header', max_pages: 3 },
            { isLocalhost: true }
          ),
        /does not match connection origin/i
      );

      mode = 'next_url_ok';
      callIdx = 0;
      const resNextUrl = await pagTool.handler(
        { connection_id: 'gh', path: '/items', next_mode: 'json_next_url', max_pages: 3 },
        { isLocalhost: true }
      );
      assert.equal(resNextUrl.pageCount, 2);

      mode = 'next_url_bad_origin';
      await assert.rejects(
        () =>
          pagTool.handler(
            { connection_id: 'gh', path: '/items', next_mode: 'json_next_url', max_pages: 3 },
            { isLocalhost: true }
          ),
        /does not match connection origin/i
      );

      mode = 'exceeded';
      const resCap = await pagTool.handler(
        { connection_id: 'gh', path: '/items', max_total_bytes: 2048 },
        { isLocalhost: true }
      );
      assert.equal(resCap.truncated, true);

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => pagTool.handler({ connection_id: 'gh', path: '/items' }, { isLocalhost: true, signal: ac.signal }),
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
          connection_id: 'api',
          path: '/graphql',
          query: 'query { viewer { id } }',
          operation_name: 'Viewer',
          timeout_ms: 2000,
          max_response_bytes: 4096,
        },
        { isLocalhost: true }
      );
      assert.equal(gqlRes.status, 200);

      // connection_batch_call (raw body, JSON body, missing conn, webhook conn, stopOnError)
      const batchRes = await /** @type {any} */ (h.byName.get('connection_batch_call')).handler(
        {
          concurrency: 2,
          stop_on_error: false,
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
        { isLocalhost: true }
      );
      assert.equal(batchRes.total, 5);
      assert.equal(batchRes.results[3].ok, false);
      assert.equal(batchRes.results[4].ok, false);

      // connection_batch_call with stopOnError + byte cap
      const stopBatch = await /** @type {any} */ (h.byName.get('connection_batch_call')).handler(
        {
          concurrency: 1,
          stop_on_error: true,
          calls: [
            { connectionId: 'missing', method: 'GET', path: '/x' },
            { connectionId: 'api', method: 'GET', path: '/y' },
          ],
        },
        { isLocalhost: true }
      );
      assert.equal(stopBatch.completed, 1);

      // connection_webhook_send (non-webhook error, raw, template)
      const hookTool = /** @type {any} */ (h.byName.get('connection_webhook_send'));
      await assert.rejects(() => hookTool.handler({ connection_id: 'missing' }, { isLocalhost: true }), /not found/i);
      await assert.rejects(
        () => hookTool.handler({ connection_id: 'api' }, { isLocalhost: true }),
        /not a webhook connection/i
      );
      const whRes = await hookTool.handler(
        { connection_id: 'hook', mode: 'template', event: 'job_completed', title: 'Done', summary: 'All set' },
        { isLocalhost: true }
      );
      assert.equal(whRes.ok, true);

      // connection_action_list & connection_action_run
      const listAct = await /** @type {any} */ (h.byName.get('connection_action_list')).handler(
        { connection_id: 'api' },
        { isLocalhost: true }
      );
      assert.equal(listAct.count, 2);

      const runAct = /** @type {any} */ (h.byName.get('connection_action_run'));
      await assert.rejects(
        () => runAct.handler({ connection_id: 'hook', action_id: 'get-item' }, { isLocalhost: true }),
        /not an API/i
      );
      await assert.rejects(
        () => runAct.handler({ connection_id: 'api', action_id: 'nope' }, { isLocalhost: true }),
        /not found/i
      );
      const actGet = await runAct.handler(
        { connection_id: 'api', action_id: 'get-item', params: { id: 7 }, query: { full: true } },
        { isLocalhost: true }
      );
      assert.equal(actGet.status, 200);
      const actPostRaw = await runAct.handler(
        { connection_id: 'api', action_id: 'create-item', body: 'hello' },
        { isLocalhost: true }
      );
      assert.equal(actPostRaw.status, 200);
      const actPostJson = await runAct.handler(
        { connection_id: 'api', action_id: 'create-item', body: { a: 1 } },
        { isLocalhost: true }
      );
      assert.equal(actPostJson.status, 200);

      // connection_oauth_status & connection_oauth_start
      const oauthStatus = /** @type {any} */ (h.byName.get('connection_oauth_status'));
      const stOAuth = await oauthStatus.handler({ connection_id: 'oauth-api' }, { isLocalhost: true });
      assert.equal(stOAuth.connected, true);
      assert.equal(stOAuth.expired, true);
      const stNone = await oauthStatus.handler({ connection_id: 'api' }, { isLocalhost: true });
      assert.equal(stNone.connected, false);

      const oauthStart = /** @type {any} */ (h.byName.get('connection_oauth_start'));
      await assert.rejects(
        () => oauthStart.handler({ connection_id: 'api' }, { isLocalhost: true }),
        /does not use OAuth 2.0/i
      );
      const started = await oauthStart.handler({ connection_id: 'oauth-api' }, { isLocalhost: true });
      assert.match(started.authorizeUrl, /connect=oauth-api/);
    });

    it('gates connection_update/delete/toggle by remote exposure and re-fetches liveConn after approval', async () => {
      /** @type {Map<string, any>} */
      const map = new Map([
        [
          'priv-api',
          {
            id: 'priv-api',
            name: 'Private API',
            kind: 'rest',
            baseUrl: 'https://priv.example.com',
            enabled: true,
            allowRemoteMcp: false,
            auth: { type: 'none' },
            readOnly: false,
            requireApproval: 'writes',
            pathAllowlist: [],
          },
        ],
        [
          'pub-api',
          {
            id: 'pub-api',
            name: 'Public API',
            kind: 'rest',
            baseUrl: 'https://pub.example.com',
            enabled: true,
            allowRemoteMcp: true,
            auth: { type: 'none' },
            readOnly: false,
            requireApproval: 'writes',
            pathAllowlist: [],
          },
        ],
      ]);
      const store = /** @type {any} */ ({
        get: (/** @type {string} */ id) => (map.has(id) ? { ...map.get(id) } : null),
        upsert: async (/** @type {any} */ item) => {
          map.set(item.id, { ...item });
          return map.get(item.id);
        },
        delete: async (/** @type {string} */ id) => map.delete(id),
        toggle: async (/** @type {string} */ id, /** @type {boolean} */ enabled) => {
          const cur = map.get(id);
          cur.enabled = enabled;
          return { ...cur };
        },
        toPublic: (/** @type {any} */ c) => c,
      });
      const tools = new Map(
        createConnectorTools({
          getStore: () => store,
          getHttpClient: () => /** @type {any} */ ({ executeRequest: async () => ({ status: 200, ok: true }) }),
          getOAuthManager: () => /** @type {any} */ ({}),
          getRateLimiter: () => /** @type {any} */ ({ consume: () => ({ allowed: true }) }),
          getSettings: () => /** @type {any} */ ({ readOnly: false, defaultRateLimitPerMin: 60 }),
          getReadOnly: () => false,
          isEnforceRemoteTargetOptIn: () => true,
          getBlockedLocalPorts: () => [8931, 8932, 8933],
          getDashboardUrl: () => 'http://127.0.0.1:8933',
        }).map((t) => [t.name, t])
      );

      const remoteCtx = {
        isLocalhost: false,
        isRemoteClient: true,
        requestApproval: async () => ({ approved: true }),
      };

      // Remote callers cannot mutate local-only connections
      await assert.rejects(
        () => /** @type {any} */ (tools.get('connection_update')).handler({ id: 'priv-api', name: 'X' }, remoteCtx),
        /not available to remote/i
      );
      await assert.rejects(
        () => /** @type {any} */ (tools.get('connection_delete')).handler({ id: 'priv-api' }, remoteCtx),
        /not available to remote/i
      );
      await assert.rejects(
        () =>
          /** @type {any} */ (tools.get('connection_toggle')).handler({ id: 'priv-api', enabled: false }, remoteCtx),
        /not available to remote/i
      );

      // Post-approval TOCTOU: operator change during approval is preserved when merging liveConn
      const updateRes = /** @type {any} */ (
        await /** @type {any} */ (tools.get('connection_update')).handler(
          { id: 'pub-api', name: 'Agent Rename' },
          {
            isLocalhost: true,
            isRemoteClient: false,
            requestApproval: async () => {
              const cur = map.get('pub-api');
              cur.rateLimitPerMin = 12;
              return { approved: true };
            },
          }
        )
      );
      assert.equal(updateRes.connection.name, 'Agent Rename');
      assert.equal(updateRes.connection.rateLimitPerMin, 12);

      // Post-approval TOCTOU: revoking allowRemoteMcp during approval blocks connection_call_api
      await assert.rejects(
        () =>
          /** @type {any} */ (tools.get('connection_call_api')).handler(
            { connection_id: 'pub-api', method: 'POST', path: '/items' },
            {
              isLocalhost: false,
              isRemoteClient: true,
              requestApproval: async () => {
                map.get('pub-api').allowRemoteMcp = false;
                return { approved: true };
              },
            }
          ),
        /no longer available to remote/i
      );
    });
  });
});
