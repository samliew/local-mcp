// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  computeRetryDelayMs,
  ConnectorHttpClient,
  isOriginAllowed,
  projectResponse,
  resolveConnectionUrl,
} from '../../src/local-connector/http-client.js';
import { createConnectorTools } from '../../src/local-connector/tools.js';
import { AuthCooldownTracker } from '../../src/shared/auth-cooldown.js';
import { createTempDir } from '../helpers/test-utils.js';

/** @param {Record<string, any>} [overrides] */
function makeConn(overrides = {}) {
  return /** @type {any} */ ({
    id: 'test-api',
    name: 'Test API',
    kind: 'rest',
    enabled: true,
    allowRemoteMcp: true,
    baseUrl: 'https://api.example.com/v1',
    auth: { type: 'none' },
    defaultHeaders: { 'x-default': '1' },
    actions: [],
    policy: {
      defaultMode: 'allow',
      rules: [],
    },
    ...overrides,
  });
}

/** @param {any} conn */
function makeStoreStub(conn) {
  let current = conn;
  /** @type {any[]} */
  const healthLog = [];
  /** @type {any[]} */
  const upserts = [];
  return {
    healthLog,
    upserts,
    get: (/** @type {string} */ id) => (id === current.id ? current : undefined),
    list: () => [current],
    resolveEffective: (/** @type {any} */ c) => c,
    getSettings: () => ({ timeoutMs: 5_000, maxResponseBytes: 65_536 }),
    getSecrets: () => current.secrets ?? {},
    recordHealth: (/** @type {string} */ _id, /** @type {any} */ h) => {
      healthLog.push(h);
    },
    upsert: async (/** @type {any} */ patch) => {
      upserts.push(patch);
      current = { ...current, ...patch };
      return current;
    },
  };
}

/** @param {import('../../src/shared/mcp-service-base.js').McpToolEntry[]} tools */
function toolMap(tools) {
  return new Map(tools.map((t) => [t.name, t]));
}

test('projectResponse covers wildcard paths, nested objects, caps, and forbidden keys', () => {
  const payload = {
    items: [
      { id: 1, meta: { tag: 'a', skip: true }, scores: [10, 20, 30] },
      { id: 2, meta: { tag: 'b' }, scores: [40, 50] },
      { id: 3, meta: null },
    ],
    empty: 'not-an-array',
    nested: { a: { b: 1 } },
  };

  const projected = /** @type {any} */ (
    projectResponse(payload, [' ', '...', 'items.*.id', 'items.*.meta.tag', 'empty.*', 'nested.missing.deep'], 2)
  );
  assert.equal(projected.items.length, 2);
  assert.equal(projected.items[0].id, 1);
  assert.equal(projected.items[0].meta.tag, 'a');
  assert.equal(projected.items[1].meta.tag, 'b');
  assert.equal(projected.empty, undefined);
  assert.equal(projected.nested, undefined);

  const leafWild = /** @type {any} */ (projectResponse(payload, ['items.*'], 1));
  assert.equal(leafWild.items.length, 1);

  const rootArr = /** @type {any} */ (projectResponse([{ x: 1, y: 2 }, { x: 3 }], ['x'], 1));
  assert.equal(rootArr.length, 1);
  assert.equal(rootArr[0].x, 1);

  // Leaf wildcard directly on root array
  const rootLeafWild = /** @type {any} */ (projectResponse(['a', 'b', 'c'], ['*'], 2));
  assert.equal(rootLeafWild.length, 2);

  // Only blank paths returns untouched
  assert.deepEqual(projectResponse({ a: 1 }, ['   ', '..']), { a: 1 });

  // Primitive passthrough
  assert.equal(projectResponse(null, ['a']), null);
  assert.equal(projectResponse('hi', ['a']), 'hi');

  // Forbidden key
  assert.throws(() => projectResponse({ a: 1 }, ['__proto__.pollute']), /Forbidden projection path segment/);

  // Exceeding max paths
  const tooMany = Array.from({ length: 100 }, (_, i) => `k${i}`);
  assert.throws(() => projectResponse({ a: 1 }, tooMany), /cannot exceed/);
});

test('isOriginAllowed covers exact match, wildcard subdomain, port, invalid URL, and non-https', () => {
  assert.equal(isOriginAllowed('', 'https://api.example.com'), false);
  assert.equal(isOriginAllowed('https://api.example.com', 'https://API.EXAMPLE.COM'), true);
  assert.equal(isOriginAllowed('https://other.example.com', 'https://api.example.com'), false);
  assert.equal(isOriginAllowed('not-a-url', 'https://api.example.com', ['https://*.example.com']), false);
  assert.equal(isOriginAllowed('http://sub.example.com', 'https://api.example.com', ['https://*.example.com']), false);
  assert.equal(isOriginAllowed('https://sub.example.com', 'https://api.example.com', ['http://*.example.com']), false);
  assert.equal(isOriginAllowed('https://sub.example.com', 'https://api.example.com', ['https://*.']), false);
  assert.equal(
    isOriginAllowed('https://sub.example.com:8443', 'https://api.example.com', ['https://*.example.com']),
    false
  );
  assert.equal(isOriginAllowed('https://sub.example.com', 'https://api.example.com', ['https://*.example.com']), true);
  assert.equal(isOriginAllowed('https://example.com', 'https://api.example.com', ['https://*.example.com']), false);
  assert.equal(
    isOriginAllowed('https://partner.org:8443', 'https://api.example.com', ['https://partner.org:8443']),
    true
  );
});

test('resolveConnectionUrl covers absolute URLs, credentials, disallowed origin, and query merging', () => {
  const rel = resolveConnectionUrl('https://api.example.com/v1/', '/items?a=1#frag', { b: 2 });
  assert.equal(rel.toString(), 'https://api.example.com/v1/items?a=1&b=2');

  const rootPath = resolveConnectionUrl('https://api.example.com/v1/', '/');
  assert.equal(rootPath.toString(), 'https://api.example.com/v1');

  const abs = resolveConnectionUrl(
    'https://api.example.com/v1',
    'https://sub.example.com/x?p=1',
    { q: true },
    {
      allowedOrigins: ['https://*.example.com'],
    }
  );
  assert.equal(abs.toString(), 'https://sub.example.com/x?p=1&q=true');

  assert.throws(
    () => resolveConnectionUrl('https://api.example.com', 'https://user:pass@api.example.com/x'),
    /credentials/
  );
  assert.throws(() => resolveConnectionUrl('https://api.example.com', 'https://evil.example.org/x'), /not allowed/);
  assert.throws(() => resolveConnectionUrl('https://api.example.com', 'https://[invalid/x'), /Invalid absolute/);
});

test('computeRetryDelayMs handles delta-seconds, HTTP-date, invalid header, and cap', () => {
  assert.equal(
    computeRetryDelayMs('5', 0, 30_000, () => 0.5),
    5_000
  );
  const futureDate = new Date(Date.now() + 3_000).toUTCString();
  const dateDelay = computeRetryDelayMs(futureDate, 0, 30_000, () => 0.5);
  assert.ok(dateDelay >= 1_000 && dateDelay <= 5_000);
  const invalidDelay = computeRetryDelayMs('not-a-date', 1, 30_000, () => 0.5);
  assert.ok(invalidDelay > 0 && invalidDelay <= 30_000);
  const capped = computeRetryDelayMs('999', 0, 2_000, () => 0.5);
  assert.ok(capped <= 2_000);
});

test('ConnectorHttpClient executeUploadStream covers binary, multipart, limits, OAuth 401 retry, and errors', async (t) => {
  const dir = await createTempDir('conn-upload-', t);
  const filePath = path.join(dir, 'sample.txt');
  await fs.writeFile(filePath, 'hello upload world', 'utf8');

  // Non-regular file (directory)
  const store = makeStoreStub(makeConn());
  const oauth = /** @type {any} */ ({ getAccessToken: async () => 'tok', forceRefresh: async () => {} });
  const client = new ConnectorHttpClient({
    connectionStore: /** @type {any} */ (store),
    oauthManager: oauth,
    fetchStreamFn: /** @type {any} */ (
      async () => ({
        finalUrl: 'https://api.example.com/v1/up',
        status: 200,
        contentType: 'application/json',
        headers: {},
        body: Buffer.from('{"ok":true}'),
      })
    ),
  });
  await assert.rejects(
    () => client.executeUploadStream({ conn: makeConn(), path: '/up', canonicalPath: dir }),
    /regular file/
  );

  // Exceeds maxUploadBytes
  await assert.rejects(
    () => client.executeUploadStream({ conn: makeConn(), path: '/up', canonicalPath: filePath, maxUploadBytes: 4 }),
    /exceeds maxUploadBytes/
  );

  // Binary mode without caller content-type
  const binRes = await client.executeUploadStream({
    conn: makeConn(),
    path: '/up',
    canonicalPath: filePath,
    mode: 'binary',
    contentType: 'text/plain',
    maxUploadBytes: 1024,
    timeoutMs: 5_000,
  });
  assert.equal(binRes.ok, true);
  assert.equal(binRes.uploadedBytes, 18);

  // Multipart mode with extraFields
  const mpRes = await client.executeUploadStream({
    conn: makeConn(),
    path: '/up',
    canonicalPath: filePath,
    mode: 'multipart',
    fieldName: 'doc',
    filename: 'doc.txt',
    extraFields: { note: 'hi' },
  });
  assert.equal(mpRes.ok, true);

  // 401 OAuth retry path
  let uploadCalls = 0;
  let refreshCalls = 0;
  const oauthConn = makeConn({ auth: { type: 'oauth2' } });
  const retryClient = new ConnectorHttpClient({
    connectionStore: /** @type {any} */ (makeStoreStub(oauthConn)),
    oauthManager: /** @type {any} */ ({
      getAccessToken: async () => 'tok',
      forceRefresh: async () => {
        refreshCalls += 1;
      },
    }),
    fetchStreamFn: /** @type {any} */ (
      async () => {
        uploadCalls += 1;
        return {
          finalUrl: 'https://api.example.com/v1/up',
          status: uploadCalls === 1 ? 401 : 200,
          contentType: 'application/json',
          headers: {},
          body: Buffer.from('{"ok":true}'),
        };
      }
    ),
  });
  const retried = await retryClient.executeUploadStream({ conn: oauthConn, path: '/up', canonicalPath: filePath });
  assert.equal(retried.ok, true);
  assert.equal(refreshCalls, 1);

  // 401 with authCooldown + 500 circuit breaker recordFailure
  const tracker = new AuthCooldownTracker({ cooldownMs: 60_000 });
  const apiKeyConn = makeConn({
    auth: { type: 'apiKey', apiKey: { name: 'x-api-key', in: 'header' } },
    secrets: { apiKey: 'secret-123' },
  });
  const errClient = new ConnectorHttpClient({
    connectionStore: /** @type {any} */ (makeStoreStub(apiKeyConn)),
    oauthManager: oauth,
    authCooldown: tracker,
    fetchStreamFn: /** @type {any} */ (
      async () => ({
        finalUrl: 'https://api.example.com/v1/up',
        status: 401,
        contentType: 'text/plain',
        headers: {},
        body: Buffer.from('denied'),
      })
    ),
  });
  const denied = await errClient.executeUploadStream({ conn: apiKeyConn, path: '/up', canonicalPath: filePath });
  assert.equal(denied.status, 401);
});

test('ConnectorHttpClient executeDownloadStream covers exists guard, overwrite, 401 retry, non-2xx, and cleanup', async (t) => {
  const dir = await createTempDir('conn-dl-', t);
  const existingPath = path.join(dir, 'existing.bin');
  await fs.writeFile(existingPath, 'old', 'utf8');
  const oauth = /** @type {any} */ ({ getAccessToken: async () => 'tok', forceRefresh: async () => {} });

  const baseClient = new ConnectorHttpClient({
    connectionStore: /** @type {any} */ (makeStoreStub(makeConn())),
    oauthManager: oauth,
    fetchStreamFn: /** @type {any} */ (
      async (/** @type {any} */ _url, /** @type {any} */ opts) => {
        const outcome = await opts.onResponseStream(
          { status: 200, contentType: 'application/octet-stream' },
          Readable.from([Buffer.from('new-data')])
        );
        return { status: 200, contentType: 'application/octet-stream', result: outcome };
      }
    ),
  });

  // overwrite: false when file exists
  await assert.rejects(
    () => baseClient.executeDownloadStream({ conn: makeConn(), path: '/dl', destPath: existingPath, overwrite: false }),
    /already exists/
  );

  // overwrite: true succeeds
  const ow = await baseClient.executeDownloadStream({
    conn: makeConn(),
    path: '/dl',
    destPath: existingPath,
    overwrite: true,
    timeoutMs: 5_000,
    maxDownloadBytes: 1024,
  });
  assert.equal(ow.ok, true);
  assert.equal(ow.bytes, 8);

  // fresh destination with overwrite: false uses link+unlink path
  const freshPath = path.join(dir, 'fresh.bin');
  const fr = await baseClient.executeDownloadStream({ conn: makeConn(), path: '/dl', destPath: freshPath });
  assert.equal(fr.ok, true);
  assert.equal(await fs.readFile(freshPath, 'utf8'), 'new-data');

  // non-2xx with error preview and 500 circuit breaker
  const failClient = new ConnectorHttpClient({
    connectionStore: /** @type {any} */ (makeStoreStub(makeConn())),
    oauthManager: oauth,
    fetchStreamFn: /** @type {any} */ (
      async (/** @type {any} */ _url, /** @type {any} */ opts) => {
        const outcome = await opts.onResponseStream(
          { status: 500, contentType: 'text/plain' },
          Readable.from([Buffer.from('upstream failure')])
        );
        return { status: 500, contentType: 'text/plain', result: outcome };
      }
    ),
  });
  const failed = await failClient.executeDownloadStream({
    conn: makeConn(),
    path: '/dl',
    destPath: path.join(dir, 'fail.bin'),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'upstream failure');

  // 401 OAuth retry path
  let dlCalls = 0;
  let refreshed = 0;
  const oauthConn = makeConn({ auth: { type: 'oauth2' } });
  const retryDlClient = new ConnectorHttpClient({
    connectionStore: /** @type {any} */ (makeStoreStub(oauthConn)),
    oauthManager: /** @type {any} */ ({
      getAccessToken: async () => 'tok',
      forceRefresh: async () => {
        refreshed += 1;
      },
    }),
    fetchStreamFn: /** @type {any} */ (
      async (/** @type {any} */ _url, /** @type {any} */ opts) => {
        dlCalls += 1;
        const status = dlCalls === 1 ? 401 : 200;
        const outcome = await opts.onResponseStream(
          { status, contentType: 'text/plain' },
          Readable.from([Buffer.from('ok')])
        );
        return { status, contentType: 'text/plain', result: outcome };
      }
    ),
  });
  const dlRetry = await retryDlClient.executeDownloadStream({
    conn: oauthConn,
    path: '/dl',
    destPath: path.join(dir, 'retry.bin'),
  });
  assert.equal(dlRetry.ok, true);
  assert.equal(refreshed, 1);

  // Stream error cleans up .part file
  const abortClient = new ConnectorHttpClient({
    connectionStore: /** @type {any} */ (makeStoreStub(makeConn())),
    oauthManager: oauth,
    fetchStreamFn: /** @type {any} */ (
      async (/** @type {any} */ _url, /** @type {any} */ opts) => {
        async function* broken() {
          yield Buffer.from('partial');
          throw new Error('stream cut');
        }
        await opts.onResponseStream({ status: 200, contentType: 'text/plain' }, broken());
        return { status: 200 };
      }
    ),
  });
  await assert.rejects(
    () => abortClient.executeDownloadStream({ conn: makeConn(), path: '/dl', destPath: path.join(dir, 'cut.bin') }),
    /stream cut/
  );
});

test('createConnectorTools covers call_api, batch_call, parse_openapi save, upload_file, and download_file branches', async (t) => {
  const dir = await createTempDir('conn-tools-', t);
  const srcFile = path.join(dir, 'note.txt');
  await fs.writeFile(srcFile, 'payload', 'utf8');

  const conn = makeConn({
    actions: [{ id: 'list-items', name: 'Existing', method: 'GET', pathTemplate: '/old', readOnly: true }],
  });
  const webhookConn = makeConn({ id: 'hook-1', kind: 'webhook', baseUrl: 'https://hooks.example.com/x' });
  const store = makeStoreStub(conn);
  const origGet = store.get;
  store.get = (/** @type {string} */ id) => (id === 'hook-1' ? webhookConn : origGet(id));

  /** @type {any[]} */
  const calls = [];
  const httpClient = {
    executeRequest: async (/** @type {any} */ req) => {
      calls.push(req);
      if (req.path === '/boom') throw new Error('boom error');
      if (req.path === '/not-ok') return { ok: false, status: 500, bytes: 10 };
      return { ok: true, status: 200, bytes: 100 };
    },
    executeUploadStream: async (/** @type {any} */ req) => ({
      ok: true,
      status: 200,
      uploadedBytes: 7,
      mode: req.mode,
    }),
    executeDownloadStream: async (/** @type {any} */ req) => ({
      ok: true,
      status: 200,
      savedPath: req.destPath,
      bytes: 7,
    }),
  };

  let resolverAvailable = false;
  let folderReadOnly = false;
  let mountReadOnly = false;
  let mountRemoteAllowed = true;
  const tools = toolMap(
    createConnectorTools(
      /** @type {any} */ ({
        getStore: () => store,
        getHttpClient: () => httpClient,
        getRateLimiter: () => ({ check: () => ({ allowed: true }), consume: () => ({ allowed: true }) }),
        getSettings: () => ({ timeoutMs: 5_000, maxResponseBytes: 65_536 }),
        getReadOnly: () => false,
        getFolderMountResolver: () =>
          resolverAvailable
            ? {
                isFolderReadOnly: () => folderReadOnly,
                isSecretGuardEnabled: () => true,
                resolvePath: async (/** @type {any} */ p) => ({
                  mount: { name: 'docs', readOnly: mountReadOnly, allowRemoteMcp: mountRemoteAllowed },
                  relPath: p.path,
                  absPath: path.join(dir, path.basename(p.path)),
                }),
              }
            : null,
        isEnforceRemoteTargetOptIn: () => true,
      })
    )
  );

  const ctx = {
    scopes: ['connector:read', 'connector:write', 'folder:read', 'folder:write'],
    requestApproval: async () => ({ approved: true }),
  };

  // connection_call_api with raw body + optional flags
  const callApi = tools.get('connection_call_api');
  assert.ok(callApi);
  await callApi.handler(
    {
      connection_id: 'test-api',
      method: 'POST',
      path: '/echo',
      headers: { 'Content-Type': 'text/plain' },
      body: 'raw-text',
      timeout_ms: 2_000,
      max_response_bytes: 1024,
      bypass_cache: true,
      idempotency_key: 'idem-1',
      select: ['ok'],
      max_items: 5,
    },
    ctx
  );
  assert.equal(calls.at(-1).timeoutMs, 2_000);
  assert.equal(calls.at(-1).bypassCache, true);
  assert.equal(calls.at(-1).idempotencyKey, 'idem-1');

  // connection_batch_call with timeoutMs fallback, stopOnError, and thrown error
  const batchCall = tools.get('connection_batch_call');
  assert.ok(batchCall);
  const batchRes = /** @type {any} */ (
    await batchCall.handler(
      {
        calls: [
          { connectionId: 'test-api', method: 'GET', path: '/ok', bypassCache: true, idempotencyKey: 'k1' },
          { connectionId: 'test-api', method: 'GET', path: '/not-ok', timeoutMs: 1_500 },
          { connectionId: 'test-api', method: 'GET', path: '/boom' },
        ],
        timeoutMs: 3_000,
        concurrency: 1,
        stop_on_error: true,
      },
      ctx
    )
  );
  assert.equal(batchRes.total, 3);

  // connection_import_openapi with save: true (missing connectionId error + collision suffix)
  const parseOas = tools.get('connection_import_openapi');
  assert.ok(parseOas);
  const spec = JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Demo', version: '1.0' },
    paths: {
      '/items': {
        get: { operationId: 'list-items', summary: 'List items' },
        post: { operationId: 'create-item', summary: 'Create item' },
      },
    },
  });
  await assert.rejects(() => parseOas.handler({ spec, save: true }, ctx), /connection_id is required/);
  const saved = /** @type {any} */ (await parseOas.handler({ spec, save: true, connection_id: 'test-api' }, ctx));
  assert.equal(saved.saved, true);
  assert.equal(saved.savedCount, 2);
  assert.ok(store.upserts.length > 0);

  // upload_file and download_file bridge guards + success paths
  const upload = tools.get('connection_upload_file');
  const download = tools.get('connection_download_file');
  assert.ok(upload && download);
  await assert.rejects(
    () => upload.handler({ connection_id: 'test-api', path: '/up', file_path: 'note.txt' }, ctx),
    /not available/
  );
  await assert.rejects(
    () => download.handler({ connection_id: 'test-api', path: '/dl', file_path: 'out.txt' }, ctx),
    /not available/
  );

  resolverAvailable = true;
  await assert.rejects(
    () => upload.handler({ connection_id: 'hook-1', path: '/up', file_path: 'note.txt' }, ctx),
    /webhook/
  );
  await assert.rejects(
    () => download.handler({ connection_id: 'hook-1', path: '/dl', file_path: 'out.txt' }, ctx),
    /webhook/
  );

  folderReadOnly = true;
  await assert.rejects(
    () => download.handler({ connection_id: 'test-api', path: '/dl', file_path: 'out.txt' }, ctx),
    /Read-Only/
  );
  folderReadOnly = false;

  mountReadOnly = true;
  await assert.rejects(
    () => download.handler({ connection_id: 'test-api', path: '/dl', file_path: 'out.txt' }, ctx),
    /read-only/
  );
  mountReadOnly = false;

  mountRemoteAllowed = false;
  await assert.rejects(
    () => upload.handler({ connection_id: 'test-api', path: '/up', file_path: 'note.txt' }, ctx),
    /not available to remote/
  );
  await assert.rejects(
    () => download.handler({ connection_id: 'test-api', path: '/dl', file_path: 'out.txt' }, ctx),
    /not available to remote/
  );
  mountRemoteAllowed = true;

  // Secret guard blocks .env
  await assert.rejects(
    () => upload.handler({ connection_id: 'test-api', path: '/up', file_path: '.env' }, ctx),
    /Secret Guard|\.env/
  );
  await assert.rejects(
    () => download.handler({ connection_id: 'test-api', path: '/dl', file_path: '.env' }, ctx),
    /Secret Guard|\.env/
  );

  const upOk = /** @type {any} */ (
    await upload.handler(
      {
        connection_id: 'test-api',
        method: 'PUT',
        path: '/up',
        file_path: 'note.txt',
        mode: 'binary',
        content_type: 'text/plain',
        max_upload_bytes: 1024,
        timeout_ms: 2_000,
      },
      ctx
    )
  );
  assert.equal(upOk.ok, true);

  const dlOk = /** @type {any} */ (
    await download.handler(
      {
        connection_id: 'test-api',
        method: 'GET',
        path: '/dl',
        file_path: 'out.txt',
        overwrite: true,
        max_download_bytes: 1024,
        timeout_ms: 2_000,
      },
      ctx
    )
  );
  assert.equal(dlOk.ok, true);
});
