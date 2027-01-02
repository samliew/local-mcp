// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  CircuitBreaker,
  ConnectorHttpClient,
  buildSecretScrubList,
  computeRetryDelayMs,
  isOriginAllowed,
  resolveConnectionUrl,
  scrubSecrets,
} from '../../src/local-connector/http-client.js';

describe('Local Connector HTTP client', () => {
  /** @type {http.Server} */
  let server;
  /** @type {number} */
  let port = 0;
  let retryHits = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      if (url.pathname === '/echo') {
        const chunks = /** @type {Buffer[]} */ ([]);
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': 'session=topsecret; HttpOnly',
            'x-echo-auth': String(req.headers.authorization || ''),
          });
          res.end(
            JSON.stringify({
              method: req.method,
              path: url.pathname,
              query: Object.fromEntries(url.searchParams.entries()),
              auth: req.headers.authorization || null,
              apiKeyHeader: req.headers['x-api-key'] || null,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          );
        });
        return;
      }
      if (url.pathname === '/large') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('A'.repeat(20_000));
        return;
      }
      if (url.pathname === '/large-preview') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('B'.repeat(210_000));
        return;
      }
      if (url.pathname === '/flaky') {
        retryHits += 1;
        if (retryHits < 2) {
          res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '0' });
          res.end('temporarily unavailable');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempts: retryHits }));
        return;
      }
      if (url.pathname === '/webhook') {
        const chunks = /** @type {Buffer[]} */ ([]);
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ received: Buffer.concat(chunks).toString('utf8') }));
        });
        return;
      }
      if (url.pathname === '/binary') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
        return;
      }
      if (url.pathname === '/bad-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not valid json');
        return;
      }
      if (url.pathname === '/oauth-protected') {
        if (req.headers.authorization === 'Bearer fresh-oauth-token-12345') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'expired' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('scrubs plain, URL-encoded, JSON-escaped, and Base64 Basic secrets', () => {
    const scrubList = buildSecretScrubList({
      apiKey: 'secret/key+1234',
      username: 'alice',
      password: 'password12345',
    });
    const b64 = Buffer.from('alice:password12345', 'utf8').toString('base64');
    const input = `plain=secret/key+1234 enc=${encodeURIComponent('secret/key+1234')} basic=${b64}`;
    const scrubbed = scrubSecrets(input, scrubList);
    assert.ok(!scrubbed.includes('secret/key+1234'));
    assert.ok(!scrubbed.includes(encodeURIComponent('secret/key+1234')));
    assert.ok(!scrubbed.includes(b64));
  });

  it('resolves connection URLs and rejects origin escape', () => {
    const u = resolveConnectionUrl('https://api.example.com/v1/', '/items', { page: 2 });
    assert.equal(u.toString(), 'https://api.example.com/v1/items?page=2');
    assert.throws(() => resolveConnectionUrl('https://api.example.com', 'https://evil.com/x'));
  });

  /**
   * Helper to build a ConnectorHttpClient with a minimal store stub.
   *
   * @param {{ maxResponseBytes?: number, timeoutMs?: number }} [settings]
   * @param {number[]} [blockedPorts]
   */
  function makeClient(settings = { maxResponseBytes: 4096, timeoutMs: 5000 }, blockedPorts = [8932, 8933]) {
    return new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => settings,
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => '',
        forceRefresh: async () => '',
      }),
      getBlockedLocalPorts: () => new Set(blockedPorts),
    });
  }

  it('injects bearer/apiKey/basic auth, drops Set-Cookie, and scrubs echoed secrets', async () => {
    const client = makeClient();

    /** @type {any} */
    const conn = {
      id: 'local-api',
      name: 'Local API',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      allowPrivate: true,
      auth: { type: 'bearer' },
      secrets: { apiKey: 'my-super-secret-bearer-token-99' },
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
      pathAllowlist: [],
    };

    const res = await client.executeRequest({ conn, method: 'GET', path: '/echo', query: { q: '1' } });
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal('set-cookie' in res.headers, false);
    // Echoed secret must be scrubbed in both response headers and JSON body
    assert.ok(!JSON.stringify(res.body).includes('my-super-secret-bearer-token-99'));
    assert.ok(!JSON.stringify(res.headers).includes('my-super-secret-bearer-token-99'));
  });

  it('enforces maxResponseBytes cap and retries GET on 503', async () => {
    const client = makeClient({ maxResponseBytes: 1024, timeoutMs: 5000 });
    /** @type {any} */
    const conn = {
      id: 'local-api',
      name: 'Local API',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      allowPrivate: true,
      auth: { type: 'none' },
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
      pathAllowlist: [],
    };

    await assert.rejects(
      () => client.executeRequest({ conn, method: 'GET', path: '/large' }),
      /exceeded 1024 byte limit/i
    );

    retryHits = 0;
    const flaky = await client.executeRequest({ conn, method: 'GET', path: '/flaky' });
    assert.equal(flaky.status, 200);
    assert.equal(retryHits, 2);
  });

  it('blocks local-mcp self-ports and cloud metadata IPs even with allowPrivate: true', async () => {
    const client = makeClient({ maxResponseBytes: 4096, timeoutMs: 5000 }, [port, 8932, 8933]);
    /** @type {any} */
    const selfPortConn = {
      id: 'self-port',
      name: 'Self Port',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      allowPrivate: true,
      auth: { type: 'none' },
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
      pathAllowlist: [],
    };
    await assert.rejects(
      () => client.executeRequest({ conn: selfPortConn, method: 'GET', path: '/echo' }),
      /Blocked SSRF/i
    );

    /** @type {any} */
    const imdsConn = {
      ...selfPortConn,
      id: 'imds',
      baseUrl: 'http://169.254.169.254',
    };
    await assert.rejects(
      () => client.executeRequest({ conn: imdsConn, method: 'GET', path: '/latest/meta-data/' }),
      /Blocked SSRF/i
    );
  });

  it('sends webhooks in raw and template modes', async () => {
    const client = makeClient();
    /** @type {any} */
    const whConn = {
      id: 'wh-test',
      name: 'Webhook Test',
      kind: 'webhook',
      baseUrl: '',
      allowPrivate: true,
      webhookTemplateType: 'generic',
      auth: { type: 'none' },
      secrets: { webhookUrl: `http://127.0.0.1:${port}/webhook` },
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
      pathAllowlist: [],
    };

    const rawRes = await client.executeWebhookSend({ conn: whConn, payload: { hello: 'world' } });
    assert.equal(rawRes.ok, true);
    assert.equal(rawRes.status, 200);

    const tplRes = await client.executeWebhookSend({ conn: whConn, template: true, title: 'Deploy', message: 'Done' });
    assert.equal(tplRes.ok, true);
    assert.equal(tplRes.status, 200);

    // Missing webhookUrl error
    await assert.rejects(
      () => client.executeWebhookSend({ conn: { ...whConn, secrets: {} }, payload: { a: 1 } }),
      /has no webhookUrl/i
    );

    // Blocked webhookUrl (self-port)
    const blockedClient = makeClient({ maxResponseBytes: 4096, timeoutMs: 5000 }, [port]);
    await assert.rejects(() => blockedClient.executeWebhookSend({ conn: whConn, payload: { a: 1 } }), /Blocked SSRF/i);
  });

  it('covers apiKey query/header, basic auth, oauth2 401 refresh, missing secrets, binary/bad-json/text responses', async () => {
    // resolveConnectionUrl with embedded query string and null/undefined query values
    const mergedUrl = resolveConnectionUrl('https://api.example.com/v1', '/items?a=1#frag', {
      b: '2',
      skip: /** @type {any} */ (undefined),
    });
    assert.equal(mergedUrl.toString(), 'https://api.example.com/v1/items?a=1&b=2');

    let token = 'stale-oauth-token-12345';
    let refreshedCount = 0;
    const client = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 300_000, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => token,
        forceRefresh: async () => {
          refreshedCount += 1;
          token = 'fresh-oauth-token-12345';
          return token;
        },
      }),
      getBlockedLocalPorts: () => new Set([8932, 8933]),
    });

    const baseConn = /** @type {any} */ ({
      id: 'auth-test',
      name: 'Auth Test',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      allowPrivate: true,
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
      pathAllowlist: [],
    });

    // apiKey in query with prefix
    const qKeyRes = await client.executeRequest({
      conn: {
        ...baseConn,
        auth: { type: 'apiKey', apiKey: { in: 'query', name: 'token', prefix: 'k_' } },
        secrets: { apiKey: 'my-query-secret-12345' },
      },
      method: 'GET',
      path: '/echo',
    });
    assert.equal(qKeyRes.ok, true);
    assert.ok(!JSON.stringify(qKeyRes.body).includes('my-query-secret-12345'));

    // apiKey in header
    const hKeyRes = await client.executeRequest({
      conn: {
        ...baseConn,
        auth: { type: 'apiKey', apiKey: { in: 'header', name: 'x-api-key' } },
        secrets: { apiKey: 'my-header-secret-12345' },
      },
      method: 'POST',
      path: '/echo',
      body: 'raw-text-body',
      contentType: 'text/plain',
    });
    assert.equal(hKeyRes.ok, true);

    // basic auth
    const basicRes = await client.executeRequest({
      conn: {
        ...baseConn,
        auth: { type: 'basic' },
        secrets: { username: 'alice', password: 'secret-basic-password' },
      },
      method: 'POST',
      path: '/echo',
      json: { hello: 'json' },
    });
    assert.equal(basicRes.ok, true);
    assert.ok(!JSON.stringify(basicRes.body).includes('secret-basic-password'));

    // missing credential errors
    await assert.rejects(
      () =>
        client.executeRequest({
          conn: { ...baseConn, auth: { type: 'bearer' }, secrets: {} },
          method: 'GET',
          path: '/echo',
        }),
      /missing a bearer token/i
    );
    await assert.rejects(
      () =>
        client.executeRequest({
          conn: { ...baseConn, auth: { type: 'apiKey' }, secrets: {} },
          method: 'GET',
          path: '/echo',
        }),
      /missing an API key/i
    );
    await assert.rejects(
      () =>
        client.executeRequest({
          conn: { ...baseConn, auth: { type: 'basic' }, secrets: {} },
          method: 'GET',
          path: '/echo',
        }),
      /missing basic auth/i
    );

    // OAuth2 401 -> forceRefresh -> single retry succeeds
    const oauthRes = await client.executeRequest({
      conn: { ...baseConn, auth: { type: 'oauth2' }, secrets: {} },
      method: 'GET',
      path: '/oauth-protected',
    });
    assert.equal(oauthRes.ok, true);
    assert.equal(refreshedCount, 1);

    // Binary response
    const binRes = await client.executeRequest({
      conn: { ...baseConn, auth: { type: 'none' } },
      method: 'GET',
      path: '/binary',
    });
    assert.equal(binRes.ok, true);
    assert.equal(/** @type {any} */ (binRes.body).binary, true);

    // Invalid JSON fallback to text
    const badJsonRes = await client.executeRequest({
      conn: { ...baseConn, auth: { type: 'none' } },
      method: 'GET',
      path: '/bad-json',
    });
    assert.equal(badJsonRes.ok, true);
    assert.equal(badJsonRes.body, '{not valid json');

    // Large text response (within maxResponseBytes) gets preview-truncated
    const truncRes = await client.executeRequest({
      conn: { ...baseConn, auth: { type: 'none' } },
      method: 'GET',
      path: '/large-preview',
    });
    assert.equal(truncRes.ok, true);
    assert.equal(truncRes.truncated, true);
    assert.ok(String(truncRes.body).includes('[truncated]'));
  });

  it('scrubs short secrets (>=4), object keys, deep nesting, __proto__, and inline error credentials', async () => {
    const scrubList = buildSecretScrubList({ apiKey: 'abcd' });
    assert.ok(scrubList.includes('abcd'));
    assert.equal(scrubSecrets('tok=abcd', scrubList), 'tok=[REDACTED]');

    // Build JSON deeper than maxDepth=16 with secret in key, value, inline cred, and __proto__
    /** @type {any} */
    let deep = { leaf: 'ok' };
    for (let i = 0; i < 18; i += 1) {
      deep = { nest: deep };
    }
    const rawJson = `{"__proto__":{"polluted":true},"key_abcd":"val_abcd","note":"password is supersecretval","deep":${JSON.stringify(deep)}}`;

    const client = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 16384, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => '',
        forceRefresh: async () => '',
      }),
      fetchFn: async () => ({
        finalUrl: 'https://api.example.com/test',
        status: 200,
        contentType: 'application/json',
        headers: {},
        body: Buffer.from(rawJson, 'utf8'),
      }),
    });

    const conn = /** @type {any} */ ({
      id: 'scrub-api',
      name: 'Scrub API',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: { type: 'apiKey', apiKey: { in: 'header', name: 'X-Api-Key' } },
      secrets: { apiKey: 'abcd' },
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
      pathAllowlist: [],
    });

    const res = await client.executeRequest({ conn, method: 'GET', path: '/test' });
    const body = /** @type {Record<string, any>} */ (res.body);
    assert.equal({}.hasOwnProperty.call(body, '__proto__'), false);
    assert.equal(/** @type {any} */ ({}).polluted, undefined);
    assert.equal(body['key_[REDACTED]'], 'val_[REDACTED]');
    assert.ok(!String(body.note).includes('supersecretval'));
    assert.ok(JSON.stringify(body.deep).includes('[TRUNCATED]'));

    // executeRequest catch path redacts inline credentials even when not in scrubList
    const errClient = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 4096, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => '',
        forceRefresh: async () => '',
      }),
      fetchFn: async () => {
        throw new Error('Upstream failed for https://user:secretpass@api.example.com/x');
      },
    });
    await assert.rejects(
      () =>
        errClient.executeRequest({ conn: { ...conn, auth: { type: 'none' }, secrets: {} }, method: 'GET', path: '/x' }),
      (/** @type {Error} */ err) => !err.message.includes('secretpass') && err.message.includes('[REDACTED]')
    );
  });

  it('validates isOriginAllowed edge cases and allows multi-origin requests with 401 refresh', async () => {
    assert.equal(isOriginAllowed('https://www.googleapis.com', 'https://www.googleapis.com', []), true);
    assert.equal(isOriginAllowed('https://storage.googleapis.com', 'https://www.googleapis.com', []), false);
    assert.equal(
      isOriginAllowed('https://storage.googleapis.com', 'https://www.googleapis.com', ['https://*.googleapis.com']),
      true
    );
    assert.equal(
      isOriginAllowed('https://evil-googleapis.com', 'https://www.googleapis.com', ['https://*.googleapis.com']),
      false
    );
    assert.equal(
      isOriginAllowed('https://googleapis.com', 'https://www.googleapis.com', ['https://*.googleapis.com']),
      false
    );
    assert.equal(
      isOriginAllowed('http://storage.googleapis.com', 'https://www.googleapis.com', ['https://*.googleapis.com']),
      false
    );
    assert.equal(
      isOriginAllowed('https://storage.googleapis.com:8443', 'https://www.googleapis.com', [
        'https://*.googleapis.com',
      ]),
      false
    );

    const resolved = resolveConnectionUrl(
      'https://www.googleapis.com',
      'https://storage.googleapis.com/storage/v1/b',
      { project: 'demo' },
      { allowedOrigins: ['https://*.googleapis.com'] }
    );
    assert.equal(resolved.href, 'https://storage.googleapis.com/storage/v1/b?project=demo');

    assert.throws(
      () =>
        resolveConnectionUrl('https://www.googleapis.com', 'https://evil-googleapis.com/storage/v1/b', undefined, {
          allowedOrigins: ['https://*.googleapis.com'],
        }),
      /not allowed/i
    );
  });

  it('Stage 3: conditional HTTP GET cache (HIT, REVALIDATED 304, BYPASS, OAuth isolation, no-store, Vary: *)', async () => {
    let etagCalls = 0;
    const currentEtag = '"v1"';
    const currentBody = { value: 1 };
    let oauthToken = 'oauth-tok-alpha-123456';
    let mode = 'etag';

    const cacheClient = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 300_000, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => oauthToken,
        forceRefresh: async () => oauthToken,
      }),
      getBlockedLocalPorts: () => new Set([8932, 8933]),
      fetchFn: /** @type {any} */ (
        async (/** @type {any} */ _url, /** @type {any} */ opts) => {
          etagCalls += 1;
          const reqHeaders = /** @type {Record<string, string>} */ (opts?.headers || {});
          if (mode === 'no-store') {
            return {
              status: 200,
              contentType: 'application/json',
              headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
              body: Buffer.from(JSON.stringify({ n: etagCalls })),
              bytes: 16,
              finalUrl: 'https://api.example.com/no-store',
            };
          }
          if (mode === 'vary-star') {
            return {
              status: 200,
              contentType: 'application/json',
              headers: { 'content-type': 'application/json', vary: '*' },
              body: Buffer.from(JSON.stringify({ n: etagCalls })),
              bytes: 16,
              finalUrl: 'https://api.example.com/vary',
            };
          }
          if ((reqHeaders['if-none-match'] || reqHeaders['If-None-Match']) === currentEtag) {
            return {
              status: 304,
              contentType: '',
              headers: { etag: currentEtag },
              body: Buffer.alloc(0),
              bytes: 0,
              finalUrl: 'https://api.example.com/items',
            };
          }
          const buf = Buffer.from(JSON.stringify({ ...currentBody, tokenEcho: oauthToken }));
          return {
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json', etag: currentEtag },
            body: buf,
            bytes: buf.length,
            finalUrl: 'https://api.example.com/items',
          };
        }
      ),
    });

    const cachedConn = /** @type {any} */ ({
      id: 'cache-conn',
      name: 'Cache Conn',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: { type: 'oauth2' },
      secrets: {},
      httpCache: { enabled: true, ttlMs: 1_000, maxEntries: 20, maxEntryBytes: 65536, respectCacheControl: true },
    });

    // 1. Cold MISS (also verifies scrubbed body is stored)
    const r1 = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/items' });
    assert.equal(r1.cache, 'MISS');
    assert.equal(etagCalls, 1);
    assert.equal(JSON.stringify(r1.body).includes(oauthToken), false);

    // 2. Warm HIT (0 upstream calls)
    const r2 = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/items' });
    assert.equal(r2.cache, 'HIT');
    assert.equal(etagCalls, 1);

    // 3. OAuth token change isolates cache key -> MISS
    oauthToken = 'oauth-tok-beta-999999';
    const r3 = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/items' });
    assert.equal(r3.cache, 'MISS');
    assert.equal(etagCalls, 2);

    // 4. bypassCache -> BYPASS
    const r4 = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/items', bypassCache: true });
    assert.equal(r4.cache, 'BYPASS');
    assert.equal(etagCalls, 3);

    // 5. Force expiry of cached entry -> conditional If-None-Match -> 304 REVALIDATED
    const connCache = /** @type {any} */ (cacheClient)._httpCaches.get('cache-conn').lru;
    for (const [, entry] of connCache.entries()) {
      entry.freshUntil = Date.now() - 10;
    }
    const r5 = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/items' });
    assert.equal(r5.cache, 'REVALIDATED');
    assert.equal(etagCalls, 4);

    // 6. Cache-Control: no-store is not cached
    mode = 'no-store';
    const r6a = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/no-store' });
    const r6b = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/no-store' });
    assert.equal(r6a.cache, 'MISS');
    assert.equal(r6b.cache, 'MISS');
    assert.equal(etagCalls, 6);

    // 7. Vary: * is not cached
    mode = 'vary-star';
    const r7a = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/vary' });
    const r7b = await cacheClient.executeRequest({ conn: cachedConn, method: 'GET', path: '/vary' });
    assert.equal(r7a.cache, 'MISS');
    assert.equal(r7b.cache, 'MISS');
    assert.equal(etagCalls, 8);

    // 8. Request Cache-Control: no-store bypasses cache lookup and storage
    mode = 'etag';
    const r8 = await cacheClient.executeRequest({
      conn: cachedConn,
      method: 'GET',
      path: '/items',
      headers: { 'Cache-Control': 'no-store' },
    });
    assert.equal(r8.cache, 'BYPASS');
    assert.equal(etagCalls, 9);

    cacheClient.clearCache('cache-conn');
    assert.equal(/** @type {any} */ (cacheClient)._httpCaches.has('cache-conn'), false);
  });

  it('Stage 3: CircuitBreaker transitions, computeRetryDelayMs, and Idempotency-Key write retries', async () => {
    const dSec = computeRetryDelayMs('4', 0, 30_000, () => 0.5);
    assert.equal(dSec, 4000);
    const dCap = computeRetryDelayMs('120', 0, 30_000, () => 0.5);
    assert.equal(dCap, 30_000);
    const futureDate = new Date(Date.now() + 2000).toUTCString();
    const dDate = computeRetryDelayMs(futureDate, 0, 30_000, () => 0.5);
    assert.ok(dDate >= 0 && dDate <= 5000);
    const dExp = computeRetryDelayMs(undefined, 1, 30_000, () => 0.5);
    assert.equal(dExp, 500);

    let now = 1_000_000;
    const cb = new CircuitBreaker(() => now);
    const cfg = { failureThreshold: 2, openDurationMs: 5_000 };
    assert.equal(cb.getState('c1').state, 'closed');
    cb.recordFailure('c1', cfg);
    assert.equal(cb.getState('c1').state, 'closed');
    cb.recordFailure('c1', cfg);
    assert.equal(cb.getState('c1').state, 'open');
    assert.throws(
      () => cb.assertAllowed('c1', cfg),
      (/** @type {any} */ err) => err.code === 'CIRCUIT_OPEN' && err.retryAfterMs > 0
    );

    now += 5_001;
    cb.assertAllowed('c1', cfg);
    assert.equal(cb.getState('c1').state, 'half_open');
    assert.throws(
      () => cb.assertAllowed('c1', cfg),
      (/** @type {any} */ err) => err.code === 'CIRCUIT_OPEN'
    );

    cb.recordSuccess('c1');
    assert.equal(cb.getState('c1').state, 'closed');

    cb.recordFailure('c1', cfg);
    cb.recordFailure('c1', cfg);
    assert.equal(cb.getState('c1').state, 'open');
    cb.reset('c1');
    assert.equal(cb.getState('c1').state, 'closed');

    /** @type {string[]} */
    const seenKeys = [];
    let postAttempts = 0;
    const idempClient = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 300_000, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => '',
        forceRefresh: async () => '',
      }),
      fetchFn: /** @type {any} */ (
        async (/** @type {any} */ _url, /** @type {any} */ opts) => {
          postAttempts += 1;
          const h = /** @type {Record<string, string>} */ (opts?.headers || {});
          if (h['Idempotency-Key']) seenKeys.push(h['Idempotency-Key']);
          if (postAttempts === 1) {
            return {
              status: 503,
              contentType: 'application/json',
              headers: { 'content-type': 'application/json', 'retry-after': '0' },
              body: Buffer.from('{"error":"unavailable"}'),
              bytes: 23,
              finalUrl: 'https://api.example.com/orders',
            };
          }
          return {
            status: 201,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from('{"created":true}'),
            bytes: 16,
            finalUrl: 'https://api.example.com/orders',
          };
        }
      ),
    });

    const autoConn = /** @type {any} */ ({
      id: 'idemp-conn',
      name: 'Idemp Conn',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: { type: 'none' },
      secrets: {},
      idempotency: { autoHeader: true, headerName: 'Idempotency-Key' },
      circuitBreaker: { failureThreshold: 2, openDurationMs: 5_000 },
    });

    const idempRes = await idempClient.executeRequest({
      conn: autoConn,
      method: 'POST',
      path: '/orders',
      json: { amount: 10 },
    });
    assert.equal(idempRes.status, 201);
    assert.equal(postAttempts, 2);
    assert.equal(seenKeys.length, 2);
    assert.equal(seenKeys[0], seenKeys[1]);
    assert.equal(idempClient.getCircuitState('idemp-conn').failures, 0);

    let unkeyedCalls = 0;
    const unkeyedClient = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 300_000, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => '',
        forceRefresh: async () => '',
      }),
      fetchFn: async () => {
        unkeyedCalls += 1;
        return {
          status: 503,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{"err":1}'),
          bytes: 9,
          finalUrl: 'https://api.example.com/orders',
        };
      },
    });

    const unkeyedConn = {
      ...autoConn,
      id: 'unkeyed-conn',
      idempotency: { autoHeader: false, headerName: 'Idempotency-Key' },
    };
    const u1 = await unkeyedClient.executeRequest({
      conn: unkeyedConn,
      method: 'POST',
      path: '/orders',
      json: { a: 1 },
    });
    assert.equal(u1.status, 503);
    assert.equal(unkeyedCalls, 1);

    await unkeyedClient.executeRequest({ conn: unkeyedConn, method: 'POST', path: '/orders', json: { a: 2 } });
    assert.equal(unkeyedClient.getCircuitState('unkeyed-conn').state, 'open');
    await assert.rejects(
      () => unkeyedClient.executeRequest({ conn: unkeyedConn, method: 'POST', path: '/orders', json: { a: 3 } }),
      (/** @type {any} */ err) => err.code === 'CIRCUIT_OPEN' && err.retryAfterMs > 0
    );
    unkeyedClient.resetCircuit('unkeyed-conn');
    assert.equal(unkeyedClient.getCircuitState('unkeyed-conn').state, 'closed');
  });
});
