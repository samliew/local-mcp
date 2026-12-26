// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  ConnectorHttpClient,
  buildSecretScrubList,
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
});
