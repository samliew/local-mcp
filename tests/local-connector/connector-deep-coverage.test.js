// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  CredentialProfileStore,
  normalizeAllowedTokenOrigin,
  normalizeAllowedTokenOrigins,
  originMatchesTokenPattern,
  validateConnectionAgainstProfile,
} from '../../src/local-connector/credential-store.js';
import {
  InboundWebhookQueue,
  MAX_INBOUND_WEBHOOK_BYTES,
  sanitizeInboundWebhookHeaders,
  verifyWebhookHmacSha256,
} from '../../src/local-connector/inbound-webhook-queue.js';
import {
  isSafeSchemaRegex,
  MAX_ACTION_SCHEMA_BYTES,
  parseOpenApiOperations,
  runBoundedWebSocket,
  toConnectorActionSlug,
  validateAgainstJsonSchema,
  validateWebSocketUrl,
} from '../../src/local-connector/openapi-ws-tools.js';
import { formatConnectorApprovalSummary, LocalConnectorService } from '../../src/local-connector/service.js';
import { renderActionPath } from '../../src/local-connector/tools.js';
import { InternalEventBus } from '../../src/shared/internal-event-bus.js';
import { createTempDir } from '../helpers/test-utils.js';
import { callTool, createSettingsStub, startMockConnectorServer } from './_connector-tools-helper.js';

describe('credential-store deep coverage', () => {
  it('validates and normalizes allowedTokenOrigins across edge cases', () => {
    assert.equal(normalizeAllowedTokenOrigin('https://api.example.com/v1'), 'https://api.example.com');
    assert.equal(normalizeAllowedTokenOrigin('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080');
    assert.equal(normalizeAllowedTokenOrigin('https://*.GOOGLEAPIS.COM'), 'https://*.googleapis.com');

    assert.throws(() => normalizeAllowedTokenOrigin('   '), /non-empty/);
    assert.throws(() => normalizeAllowedTokenOrigin('https://*.example.com:8443'), /wildcard origins/);
    assert.throws(() => normalizeAllowedTokenOrigin('http://*.example.com'), /wildcard origins/);
    assert.throws(() => normalizeAllowedTokenOrigin('not a url'), /valid origin/);
    assert.throws(() => normalizeAllowedTokenOrigin('ftp://files.example.com'), /https: or http:/);
    assert.throws(() => normalizeAllowedTokenOrigin('https://user:pass@api.example.com'), /embedded credentials/);

    assert.deepEqual(normalizeAllowedTokenOrigins(null), []);
    assert.deepEqual(
      normalizeAllowedTokenOrigins([
        '',
        123,
        'https://api.example.com',
        'https://api.example.com/dup',
        'https://*.sub.example.com',
      ]),
      ['https://api.example.com', 'https://*.sub.example.com']
    );

    const many = Array.from({ length: 60 }, (_, i) => `https://s${i}.example.com`);
    assert.equal(normalizeAllowedTokenOrigins(many).length, 50);
  });

  it('matches origins against exact and wildcard patterns', () => {
    assert.equal(originMatchesTokenPattern('not-a-url', 'https://api.example.com'), false);
    assert.equal(originMatchesTokenPattern('https://api.example.com', '   '), false);
    assert.equal(originMatchesTokenPattern('https://api.example.com/path', 'https://api.example.com'), true);
    assert.equal(originMatchesTokenPattern('https://a.example.com', 'https://*.example.com'), true);
    assert.equal(originMatchesTokenPattern('https://example.com', 'https://*.example.com'), false);
    assert.equal(originMatchesTokenPattern('http://a.example.com', 'https://*.example.com'), false);
    assert.equal(originMatchesTokenPattern('https://a.example.com:8443', 'https://*.example.com'), false);
    assert.equal(originMatchesTokenPattern('https://other.org', 'https://api.example.com'), false);
  });

  it('validates connections against credential profile allowedTokenOrigins', () => {
    const profile = {
      id: 'prof-1',
      name: 'Prof 1',
      auth: { type: 'none', headerName: 'Authorization', queryParamName: 'api_key' },
      allowedTokenOrigins: /** @type {string[]} */ ([]),
      secrets: {},
      createdAt: '',
      updatedAt: '',
    };

    // No origins to check returns silently
    assert.doesNotThrow(() =>
      validateConnectionAgainstProfile(
        { id: 'c1', baseUrl: '', allowedOrigins: [], kind: 'rest' },
        /** @type {any} */ (profile)
      )
    );
    // Origins present but profile allows none throws
    assert.throws(
      () =>
        validateConnectionAgainstProfile(
          { id: 'c1', baseUrl: 'https://api.example.com', allowedOrigins: [], kind: 'rest' },
          /** @type {any} */ (profile)
        ),
      /no allowedTokenOrigins/
    );

    profile.allowedTokenOrigins = ['https://api.example.com', 'https://*.allowed.test'];
    assert.doesNotThrow(() =>
      validateConnectionAgainstProfile(
        { id: 'c1', baseUrl: 'https://api.example.com/v1', allowedOrigins: ['https://sub.allowed.test'], kind: 'rest' },
        /** @type {any} */ (profile)
      )
    );
    assert.throws(
      () =>
        validateConnectionAgainstProfile(
          { id: 'c2', baseUrl: 'https://evil.test', allowedOrigins: [], kind: 'rest' },
          /** @type {any} */ (profile)
        ),
      /not permitted/
    );
    assert.throws(
      () =>
        validateConnectionAgainstProfile(
          { id: 'c3', baseUrl: 'not-a-valid-url', allowedOrigins: [''], kind: 'rest' },
          /** @type {any} */ (profile)
        ),
      /Origin "not-a-valid-url"/
    );
  });

  it('supports fallback CRUD, secret scrubbing, and in-use delete rejection', async () => {
    /** @type {Array<{ type: string, profileId: string }>} */
    const events = [];
    const store = new CredentialProfileStore({ onChange: (e) => events.push(e) });

    assert.equal(store.get(''), null);
    assert.deepEqual(store.listPublic(), []);
    assert.equal(await store.delete('missing'), false);

    await assert.rejects(() => store.upsert(/** @type {any} */ (null)), /must be an object/);
    await assert.rejects(() => store.upsert({ id: 'BAD ID!' }), /lowercase slug/);
    await assert.rejects(() => store.setSecrets('', {}), /required/);
    await assert.rejects(() => store.setSecrets('missing', { apiKey: '123456' }), /not found/);

    const created = await store.upsert({
      id: 'my-cred',
      name: 'My Credential',
      auth: { type: 'bearer' },
      allowedTokenOrigins: ['https://api.example.com'],
      secrets: { accessToken: 'super-secret-token-value', env: { API_TOKEN: 'nested-secret-val', SHORT: 'ab' } },
    });
    assert.equal(created.id, 'my-cred');
    assert.equal(store.listPublic().length, 1);
    const full = store.get('MY-CRED');
    assert.ok(full);
    assert.equal(store.toPublic(full).id, 'my-cred');

    const secrets = store.getAllSecretValues();
    assert.ok(secrets.includes('super-secret-token-value'));
    assert.ok(secrets.includes('nested-secret-val'));
    assert.ok(!secrets.includes('ab'));

    const updated = await store.upsert({ id: 'my-cred', name: 'Renamed Cred' });
    assert.equal(updated.name, 'Renamed Cred');

    const patched = await store.setSecrets('my-cred', { apiKey: 'new-api-key-999' });
    assert.equal(patched.id, 'my-cred');
    assert.ok(store.getAllSecretValues().includes('new-api-key-999'));

    await assert.rejects(
      () => store.delete('my-cred', ['conn-1']),
      (/** @type {any} */ err) => err.code === 'CREDENTIAL_IN_USE' && err.statusCode === 409
    );

    assert.equal(await store.delete('my-cred'), true);
    assert.equal(store.list().length, 0);
    assert.ok(events.some((e) => e.type === 'upsert'));
    assert.ok(events.some((e) => e.type === 'secrets'));
    assert.ok(events.some((e) => e.type === 'delete'));
  });
});

describe('inbound-webhook-queue deep coverage', () => {
  it('sanitizes headers and verifies HMAC-SHA256 strictly', () => {
    assert.deepEqual(sanitizeInboundWebhookHeaders(null), {});
    const clean = sanitizeInboundWebhookHeaders({
      'X-GitHub-Event': 'push\r\ninjected',
      Authorization: 'Bearer secret',
      'X-Correlation-Id': ['a', 'b'],
      'Content-Type': '   ',
    });
    assert.equal(clean['x-github-event'], 'push  injected');
    assert.equal(clean['x-correlation-id'], 'a, b');
    assert.equal(clean.authorization, undefined);
    assert.equal(clean['content-type'], undefined);

    const secret = 'whsec_test_secret';
    const body = JSON.stringify({ event: 'created' });
    const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
    assert.equal(verifyWebhookHmacSha256(body, '', sig), false);
    assert.equal(verifyWebhookHmacSha256(body, secret, ''), false);
    assert.equal(verifyWebhookHmacSha256(body, secret, 'not-hex'), false);
    assert.equal(verifyWebhookHmacSha256(body, secret, `sha256=${sig}`), true);
    assert.equal(verifyWebhookHmacSha256(body, secret, '0'.repeat(64)), false);
  });

  it('handles ingest validation, filtering, ack/fail/dead_letter, replay, prune, and event bus results', () => {
    const bus = new InternalEventBus();
    const queue = new InboundWebhookQueue({ maxEvents: 3, eventBus: bus });
    const secret = 'my-wh-secret';
    const sign = (/** @type {string | Buffer} */ b) =>
      `sha256=${crypto.createHmac('sha256', secret).update(b).digest('hex')}`;

    // Oversize & bad sig
    const big = Buffer.alloc(MAX_INBOUND_WEBHOOK_BYTES + 1, 'a');
    assert.throws(
      () => queue.ingest({ connectionId: 'c1', rawBody: big, secret, signatureHeader: sign(big) }),
      /exceeds/
    );
    assert.throws(
      () => queue.ingest({ connectionId: 'c1', rawBody: '{}', secret, signatureHeader: 'bad' }),
      /signature verification failed/
    );

    // Non-JSON payload, missing eventType
    const e1 = queue.ingest({
      connectionId: 'c1',
      rawBody: 'plain text body',
      secret,
      signatureHeader: sign('plain text body'),
    });
    assert.equal(e1.payload, 'plain text body');
    assert.equal(e1.eventType, '');

    // Event type derived from payload.event and payload.type
    const b2 = JSON.stringify({ event: 'order.paid' });
    const e2 = queue.ingest({ connectionId: 'c1', rawBody: b2, secret, signatureHeader: sign(b2) });
    assert.equal(e2.eventType, 'order.paid');

    const b3 = JSON.stringify({ type: 'invoice.sent' });
    const e3 = queue.ingest({ connectionId: 'c2', rawBody: b3, secret, signatureHeader: sign(b3) });
    assert.equal(e3.eventType, 'invoice.sent');

    // In-memory cap eviction when > maxEvents (3)
    const b4 = JSON.stringify({ ok: true });
    const e4 = queue.ingest({
      connectionId: 'c2',
      rawBody: b4,
      secret,
      signatureHeader: sign(b4),
      headers: { 'x-github-event': 'ping' },
    });
    assert.equal(queue.list({ limit: 10 }).length, 3);
    assert.equal(queue.get(e1.id), null);

    // List filters
    assert.equal(queue.list({ connectionId: 'c2' }).length, 2);
    assert.equal(queue.list({ eventType: 'ping' }).length, 1);
    assert.equal(queue.list({ sinceMs: Date.now() + 60_000 }).length, 0);
    assert.equal(queue.get(''), null);

    // Status transitions + missing IDs
    assert.equal(queue.ack('missing'), null);
    assert.equal(queue.markDispatched('missing'), null);
    assert.equal(queue.markFailed('missing', 'err'), null);
    assert.equal(queue.replay('missing'), null);

    assert.equal(queue.ack(e2.id)?.status, 'acked');
    assert.equal(queue.list({ status: 'acked' }).length, 1);

    // Fail -> dead_letter
    assert.equal(queue.markFailed(e3.id, 'boom-1', 2)?.status, 'failed');
    assert.equal(queue.markFailed(e3.id, 'boom-2', 2)?.status, 'dead_letter');

    // Replay resets to pending
    const replayed = queue.replay(e3.id);
    assert.equal(replayed?.status, 'pending');
    assert.equal(replayed?.lastError, null);

    // Event bus result subscription
    bus.publish('connector_webhook_result', { eventId: '' });
    bus.publish('connector_webhook_result', { eventId: e4.id, ok: true });
    assert.equal(queue.get(e4.id)?.status, 'dispatched');
    bus.publish('connector_webhook_result', { eventId: e4.id, ok: false, error: 'retry fail', maxRetries: 1 });
    assert.equal(queue.get(e4.id)?.status, 'dead_letter');

    assert.equal(queue.prune({ maxRows: 1 }), 2);
    queue.dispose();
  });

  it('exercises SQLite AuditStore-backed queue branches including rowToEvent fallback and prune', () => {
    /** @type {Map<string, Record<string, unknown>>} */
    const rows = new Map();
    const store = /** @type {any} */ ({
      insertInboundWebhookEvent: (/** @type {any} */ r) => {
        rows.set(r.id, {
          id: r.id,
          connection_id: r.connectionId,
          event_type: r.eventType,
          headers_json: r.headersJson,
          payload_json: r.payloadJson,
          signature_valid: r.signatureValid ? 1 : 0,
          status: r.status,
          attempts: r.attempts,
          last_error: r.lastError,
          received_at: r.receivedAtMs,
          processed_at: r.processedAtMs,
        });
      },
      getInboundWebhookEvent: (/** @type {string} */ id) => rows.get(id) ?? null,
      listInboundWebhookEvents: () => Array.from(rows.values()),
      updateInboundWebhookEventStatus: (/** @type {string} */ id, /** @type {any} */ patch) => {
        const cur = rows.get(id);
        if (!cur) return;
        cur.status = patch.status;
        cur.attempts = patch.attempts;
        cur.last_error = patch.lastError;
        cur.processed_at = patch.processedAtMs;
      },
      pruneInboundWebhookEvents: () => {
        return 0;
      },
    });
    const bus = new InternalEventBus();
    const queue = new InboundWebhookQueue({ getAuditStore: () => store, eventBus: bus });
    const secret = 's';
    const sig = (/** @type {string} */ b) => `sha256=${crypto.createHmac('sha256', secret).update(b).digest('hex')}`;

    const e = queue.ingest({ connectionId: 'c1', rawBody: 'not-json', secret, signatureHeader: sig('not-json') });
    // Corrupt headers_json to hit rowToEvent catch branch
    const row = rows.get(e.id);
    if (row) row.headers_json = '{bad json';
    assert.deepEqual(queue.get(e.id)?.headers, {});
    assert.equal(queue.ack(e.id)?.status, 'acked');
    assert.equal(queue.markDispatched(e.id)?.status, 'dispatched');
    assert.equal(queue.markFailed(e.id, 'err', 5)?.status, 'failed');
    assert.equal(queue.replay(e.id)?.status, 'pending');
    assert.equal(queue.prune(), 0);
    queue.dispose();
  });
});

describe('openapi-ws-tools deep coverage', () => {
  it('validates regex safety against ReDoS constructs', () => {
    assert.equal(isSafeSchemaRegex(''), false);
    assert.equal(isSafeSchemaRegex('a'.repeat(257)), false);
    assert.equal(isSafeSchemaRegex('(a)\\1'), false);
    assert.equal(isSafeSchemaRegex('(?=abc)'), false);
    assert.equal(isSafeSchemaRegex('a++'), false);
    assert.equal(isSafeSchemaRegex('(a+)+'), false);
    assert.equal(isSafeSchemaRegex('((a)+)+'), false);
    assert.equal(isSafeSchemaRegex('[a+b]+'), true);
    assert.equal(isSafeSchemaRegex('^[a-z0-9-]+$'), true);
    assert.equal(isSafeSchemaRegex('[unclosed'), false);
  });

  it('validates values against JSON Schema subset thoroughly', () => {
    assert.equal(validateAgainstJsonSchema('x', undefined).ok, true);
    assert.equal(validateAgainstJsonSchema(null, { type: 'string', nullable: true }).ok, true);
    assert.equal(validateAgainstJsonSchema(null, { type: ['string', 'null'] }).ok, true);
    assert.equal(validateAgainstJsonSchema(null, { type: 'string' }).ok, false);
    assert.equal(validateAgainstJsonSchema(null, {}).ok, true);
    assert.equal(validateAgainstJsonSchema(undefined, { type: 'string' }).ok, true);

    assert.equal(validateAgainstJsonSchema(1.5, { type: 'integer' }).ok, false);
    assert.equal(validateAgainstJsonSchema(1, { type: 'number', minimum: 2 }).ok, false);
    assert.equal(validateAgainstJsonSchema(10, { type: 'number', maximum: 5 }).ok, false);
    assert.equal(validateAgainstJsonSchema('x', { enum: ['a', 'b'] }).ok, false);
    assert.equal(validateAgainstJsonSchema('a', { type: 'string', minLength: 3 }).ok, false);
    assert.equal(validateAgainstJsonSchema('abcdef', { type: 'string', maxLength: 3 }).ok, false);
    assert.equal(validateAgainstJsonSchema('abc', { type: 'string', pattern: '(a+)+' }).ok, false);
    assert.equal(validateAgainstJsonSchema('123', { type: 'string', pattern: '^[a-z]+$' }).ok, false);

    assert.equal(validateAgainstJsonSchema([], { type: 'array', minItems: 1 }).ok, false);
    assert.equal(validateAgainstJsonSchema([1, 2, 3], { type: 'array', maxItems: 2 }).ok, false);
    assert.equal(validateAgainstJsonSchema(['bad'], { type: 'array', items: { type: 'number' } }).ok, false);

    const objRes = validateAgainstJsonSchema(
      { extra: 1, name: 42 },
      {
        type: 'object',
        required: ['id'],
        properties: { name: { type: 'string' } },
        additionalProperties: false,
      }
    );
    assert.equal(objRes.ok, false);
    assert.ok(objRes.errors.some((e) => e.includes('required')));
    assert.ok(objRes.errors.some((e) => e.includes('expected type string')));
    assert.ok(objRes.errors.some((e) => e.includes('additional property')));

    assert.equal(toConnectorActionSlug('getUserById'), 'get-user-by-id');
    assert.equal(toConnectorActionSlug('!!!'), 'action');
  });

  it('parses YAML and JSON OpenAPI specs, enforces caps, and rejects invalid/recursive specs', async () => {
    await assert.rejects(() => parseOpenApiOperations({}), /Either spec/);
    await assert.rejects(() => parseOpenApiOperations({ url: 'http://example.com/spec.json' }), /https:\/\//);
    await assert.rejects(() => parseOpenApiOperations({ spec: 'not: [valid' }), /./);
    await assert.rejects(() => parseOpenApiOperations({ spec: '[]' }), /object/);
    await assert.rejects(() => parseOpenApiOperations({ spec: { info: {} } }), /missing "paths"/);

    // Recursive $ref cycle detection
    await assert.rejects(
      () =>
        parseOpenApiOperations({
          spec: {
            paths: {},
            components: {
              schemas: {
                A: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' } } },
                B: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
              },
            },
          },
        }),
      /Recursive OpenAPI \$ref cycle/
    );

    // YAML spec with refs, unsafe regex stripped, additionalProperties object, oversized body dropped
    const yamlSpec = `
openapi: 3.0.3
info:
  title: YAML API
  version: 2.0.0
components:
  parameters:
    IdParam:
      name: id
      in: path
      required: true
      schema:
        type: string
        pattern: '^[a-z]+$'
  schemas:
    Item:
      type: object
      additionalProperties:
        type: string
      properties:
        badRe:
          type: string
          pattern: '(a+)+'
        __proto__:
          type: string
        big:
          type: string
          description: "${'x'.repeat(250)}"
paths:
  /items/{id}:
    parameters:
      - $ref: '#/components/parameters/IdParam'
    post:
      operationId: createItem
      summary: Create an item
      parameters:
        - name: dryRun
          in: query
          schema:
            type: boolean
        - name: bad
          in: header
          schema:
            type: string
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/Item'
`;
    const parsed = await parseOpenApiOperations({ spec: yamlSpec });
    assert.equal(parsed.title, 'YAML API');
    assert.equal(parsed.actionCount, 1);
    assert.equal(parsed.actions[0].method, 'POST');
    assert.ok(parsed.actions[0].pathParams?.id);
    assert.ok(parsed.actions[0].queryParams?.dryRun);
    assert.equal(parsed.actions[0].requestBodySchema?.type, 'object');

    // Enforce > 100 actions truncation
    /** @type {Record<string, unknown>} */
    const manyPaths = {};
    for (let i = 0; i < 105; i += 1) {
      manyPaths[`/r${i}`] = { get: { operationId: `op_${i}` } };
    }
    const truncated = await parseOpenApiOperations({ spec: { paths: manyPaths } });
    assert.equal(truncated.actionCount, 100);
    assert.equal(truncated.truncated, true);

    // Oversized schema cap drops requestBodySchema
    /** @type {Record<string, unknown>} */
    const hugeProps = {};
    for (let i = 0; i < 120; i += 1) {
      hugeProps[`field_${i}`] = { type: 'string', description: 'd'.repeat(160) };
    }
    const capped = await parseOpenApiOperations({
      spec: {
        paths: {
          '/huge': {
            post: {
              requestBody: {
                content: { 'application/json': { schema: { type: 'object', properties: hugeProps } } },
              },
            },
          },
        },
      },
    });
    assert.ok(Buffer.byteLength(JSON.stringify(capped.actions[0]), 'utf8') < MAX_ACTION_SCHEMA_BYTES);
    assert.equal(capped.actions[0].requestBodySchema, undefined);
  });

  it('rejects invalid and non-ws/wss WebSocket URLs and SSRF loopback targets', async () => {
    await assert.rejects(() => validateWebSocketUrl('not a url'), /Invalid WebSocket URL/);
    await assert.rejects(() => validateWebSocketUrl('http://example.com/ws'), /ws:\/\/ or wss:\/\//);
    await assert.rejects(() => runBoundedWebSocket({ url: 'http://127.0.0.1:1/ws' }), /ws:\/\/ or wss:\/\//);
    await assert.rejects(() => runBoundedWebSocket({ url: 'ws://127.0.0.1:1/ws', allowPrivate: false }), /./);
  });
});

describe('connector service and tools deep coverage', () => {
  it('formats approval summaries and renders action paths safely', () => {
    assert.ok(
      formatConnectorApprovalSummary('connector_request', { method: 'POST', url: 'https://a.test' }).length > 0
    );
    assert.ok(formatConnectorApprovalSummary('connector_unknown', {}).length > 0);
    assert.equal(renderActionPath('/users/{id}/items/{item}', { id: 'abc', item: 42 }), '/users/abc/items/42');
    assert.throws(() => renderActionPath('/users/{id}', { id: 'a/b' }), /Invalid path parameter/);
    assert.throws(() => renderActionPath('/users/{id}', {}), /Missing required path param/);
  });

  it('handles LocalConnectorService tool guard/error branches and pagination', async (t) => {
    const dir = await createTempDir('lmcp-conn-deep-', t);
    const mock = await startMockConnectorServer();
    t.after(async () => mock.close());

    const settingsStore = createSettingsStub({
      allowPrivateUrls: true,
      connections: [
        {
          id: 'mock-api',
          name: 'Mock API',
          kind: 'http',
          baseUrl: `http://127.0.0.1:${mock.port}`,
          allowedOrigins: [`http://127.0.0.1:${mock.port}`],
          auth: { type: 'none', headerName: 'Authorization', queryParamName: 'api_key' },
          actions: [
            { id: 'list-items', method: 'GET', path: '/items' },
            { id: 'fail-500', method: 'GET', path: '/fail-500' },
          ],
        },
      ],
    });
    const svc = new LocalConnectorService(/** @type {any} */ ({ settingsStore, dataDir: dir }));
    t.after(async () => /** @type {any} */ (svc).stop?.());

    const listRes = await callTool(svc, 'connector_list', {});
    assert.ok(listRes.parsed);

    const badConn = await callTool(svc, 'connector_call_action', { connectionId: 'does-not-exist', actionId: 'x' });
    assert.equal(badConn.res.isError, true);

    const badAction = await callTool(svc, 'connector_call_action', { connectionId: 'mock-api', actionId: 'missing' });
    assert.equal(badAction.res.isError, true);

    const fail500 = await callTool(svc, 'connector_call_action', { connectionId: 'mock-api', actionId: 'fail-500' });
    assert.ok(fail500.parsed);

    const pageRes = await callTool(svc, 'connector_http_request', {
      connectionId: 'mock-api',
      method: 'GET',
      path: '/link-evil',
      maxPages: 2,
    });
    assert.ok(pageRes.parsed);
  });
});
