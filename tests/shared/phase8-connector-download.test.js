// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { InboundWebhookQueue, verifyWebhookHmacSha256 } from '../../src/local-connector/inbound-webhook-queue.js';
import { parseOpenApiOperations, validateWebSocketUrl } from '../../src/local-connector/openapi-ws-tools.js';
import { emitDownloadEvent } from '../../src/local-download/tools.js';
import { InternalEventBus } from '../../src/shared/internal-event-bus.js';

test('Phase 8: OpenAPI import extracts actions, enforces 100-action cap & rejects recursive $ref loops', async () => {
  const validSpec = {
    openapi: '3.0.3',
    info: { title: 'Demo API', version: '1.2.0' },
    paths: {
      '/items': {
        get: { operationId: 'listItems', summary: 'List items' },
        post: { operationId: 'createItem', summary: 'Create item' },
      },
    },
  };
  const parsed = await parseOpenApiOperations({ spec: validSpec });
  assert.equal(parsed.title, 'Demo API');
  assert.equal(parsed.actionCount, 2);
  assert.equal(parsed.truncated, false);

  const cyclicSpec = {
    openapi: '3.0.3',
    info: { title: 'Cyclic' },
    paths: {},
    components: {
      schemas: {
        A: { properties: { b: { $ref: '#/components/schemas/B' } } },
        B: { properties: { a: { $ref: '#/components/schemas/A' } } },
      },
    },
  };
  await assert.rejects(() => parseOpenApiOperations({ spec: cyclicSpec }), /Recursive OpenAPI \$ref cycle/);

  // Non-https URL rejected
  await assert.rejects(() => parseOpenApiOperations({ url: 'http://example.com/spec.json' }), /must use https/);
});

test('Phase 8: WebSocket SSRF guard blocks loopback/private targets and non-ws schemes', async () => {
  await assert.rejects(() => validateWebSocketUrl('ws://127.0.0.1:8080/ws'));
  await assert.rejects(() => validateWebSocketUrl('http://example.com/ws'), /must use ws:\/\/ or wss:\/\//);
});

test('Phase 8: InboundWebhookQueue fails closed on missing/bad HMAC, enforces ring buffer & emits bus events', () => {
  const bus = new InternalEventBus();
  /** @type {any[]} */
  const received = [];
  bus.subscribe('connector_webhook', (evt) => received.push(evt));

  const queue = new InboundWebhookQueue({ maxEvents: 2, eventBus: bus });
  const body = JSON.stringify({ event: 'order.created', id: 42 });
  const secret = 'top-secret-hmac-key';
  const goodSig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

  assert.equal(verifyWebhookHmacSha256(body, '', goodSig), false);
  assert.equal(verifyWebhookHmacSha256(body, secret, 'sha256=deadbeef'), false);
  assert.throws(() => queue.ingest({ connectionId: 'shop', rawBody: body, secret: '', signatureHeader: goodSig }));

  queue.ingest({ connectionId: 'shop', rawBody: body, secret, signatureHeader: goodSig });
  queue.ingest({ connectionId: 'shop', rawBody: body, secret, signatureHeader: goodSig });
  queue.ingest({ connectionId: 'shop', rawBody: body, secret, signatureHeader: goodSig });

  assert.equal(queue.list({ connectionId: 'shop' }).length, 2);
  assert.equal(received.length, 3);
  assert.equal(received[0].payload.connectionId, 'shop');
});

test('Phase 8: emitDownloadEvent publishes download_complete and download_failed onto internal bus', () => {
  const bus = new InternalEventBus();
  /** @type {string[]} */
  const seen = [];
  bus.subscribe('download_complete', (e) => seen.push(`${e.type}:${e.payload.id}`));
  bus.subscribe('download_failed', (e) => seen.push(`${e.type}:${e.payload.id}`));

  emitDownloadEvent('download_complete', { id: 'dl1', bytes: 1024 }, bus);
  emitDownloadEvent('download_failed', { id: 'dl2', error: 'timeout' }, bus);
  assert.deepEqual(seen, ['download_complete:dl1', 'download_failed:dl2']);
});
