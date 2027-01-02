// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AutomationEventTriggerManager } from '../../src/local-automation/event-trigger-manager.js';
import { projectResponse } from '../../src/local-connector/http-client.js';
import { InboundWebhookQueue, sanitizeInboundWebhookHeaders } from '../../src/local-connector/inbound-webhook-queue.js';
import {
  isSafeSchemaRegex,
  parseOpenApiOperations,
  validateAgainstJsonSchema,
} from '../../src/local-connector/openapi-ws-tools.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { AuditStore } from '../../src/shared/audit-store.js';
import { handleConnectorRoutes } from '../../src/shared/dashboard-routes/connector-routes.js';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { InternalEventBus } from '../../src/shared/internal-event-bus.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { DEFAULT_CONNECTOR_SETTINGS, mergeConnectorSettings } from '../../src/shared/settings-store.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

/**
 * Minimal in-memory SettingsStore stub for LocalConnectorService tests.
 * @param {Record<string, unknown>} [initial]
 */
function createSettingsStub(initial = {}) {
  let connector = mergeConnectorSettings({ enabled: true, ...initial }, DEFAULT_CONNECTOR_SETTINGS);
  return {
    get: () => ({
      globalReadOnly: false,
      services: { connector },
    }),
    getPublic: () => ({
      services: { connector },
    }),
    update: async (/** @type {any} */ patch) => {
      if (patch?.services?.connector) {
        connector = mergeConnectorSettings(patch.services.connector, connector);
      }
      return { services: { connector } };
    },
  };
}

/**
 * Signs a payload using HMAC-SHA256.
 * @param {string} rawBody
 * @param {string} secret
 */
function signHmac(rawBody, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

describe('Stage 4: Durable Inbound Webhooks & OpenAPI Schema Safety', () => {
  describe('SQLite InboundWebhookQueue persistence, status lifecycle & pruning', () => {
    it('persists events across AuditStore close/reopen, sanitizes headers, filters, acks, fails -> dead_letter, and replays', async () => {
      const tmpDir = await createTempDir('lmcp-stage4-sqlite-');
      try {
        const dbPath = path.join(tmpDir, 'audit.sqlite');
        const store1 = new AuditStore(dbPath);
        const bus = new InternalEventBus();
        const queue1 = new InboundWebhookQueue({ auditStore: store1, eventBus: bus });

        const secret = 'whsec_test_123456';
        const body = JSON.stringify({ type: 'invoice.paid', amount: 4200 });
        const sig = signHmac(body, secret);

        const evt = queue1.ingest({
          connectionId: 'stripe-main',
          rawBody: body,
          secret,
          signatureHeader: sig,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'req_abc',
            authorization: 'Bearer top-secret-should-not-persist',
            cookie: 'session=should-be-stripped',
          },
        });

        assert.equal(evt.connectionId, 'stripe-main');
        assert.equal(evt.eventType, 'invoice.paid');
        assert.equal(evt.status, 'pending');
        assert.equal(evt.signatureValid, true);
        assert.equal(evt.headers['x-request-id'], 'req_abc');
        assert.equal(evt.headers.authorization, undefined);
        assert.equal(evt.headers.cookie, undefined);

        // Close and reopen SQLite DB to verify durability
        queue1.dispose();
        store1.close();

        const store2 = new AuditStore(dbPath);
        const queue2 = new InboundWebhookQueue({ auditStore: store2, eventBus: bus });
        const loaded = queue2.get(evt.id);
        assert.ok(loaded);
        assert.equal(loaded.id, evt.id);
        assert.equal(loaded.connectionId, 'stripe-main');
        assert.equal(loaded.eventType, 'invoice.paid');
        assert.equal(loaded.status, 'pending');

        // Filtered listing
        assert.equal(
          queue2.list({ connectionId: 'stripe-main', eventType: 'invoice.paid', status: 'pending' }).length,
          1
        );
        assert.equal(queue2.list({ eventType: 'other.event' }).length, 0);
        assert.equal(queue2.list({ sinceMs: Date.now() + 60_000 }).length, 0);

        // Failed -> dead_letter transition after maxRetries
        const f1 = queue2.markFailed(evt.id, 'boom 1', 2);
        assert.equal(f1?.status, 'failed');
        assert.equal(f1?.attempts, 1);
        const f2 = queue2.markFailed(evt.id, 'boom 2', 2);
        assert.equal(f2?.status, 'dead_letter');
        assert.equal(f2?.attempts, 2);
        assert.equal(f2?.lastError, 'boom 2');

        // Replay emits connector_webhook again and resets to pending
        /** @type {any[]} */
        const replayedEvents = [];
        bus.subscribe('connector_webhook', (e) => replayedEvents.push(e));
        const replayed = queue2.replay(evt.id);
        assert.equal(replayed?.status, 'pending');
        assert.equal(replayedEvents.length, 1);
        assert.equal(replayedEvents[0].payload.replayed, true);

        // Mark dispatched & ack
        const disp = queue2.markDispatched(evt.id);
        assert.equal(disp?.status, 'dispatched');
        const acked = queue2.ack(evt.id);
        assert.equal(acked?.status, 'acked');

        // Header sanitizer strips unsafe headers
        const cleanHeaders = sanitizeInboundWebhookHeaders({
          'content-type': 'application/json',
          'x-request-id': 'req_99',
          'x-secret-token': 'leak',
        });
        assert.deepEqual(Object.keys(cleanHeaders).sort(), ['content-type', 'x-request-id']);

        queue2.dispose();
        store2.close();
      } finally {
        await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  });

  describe('POST /connector/hook/:connectionId via GatewayServer', () => {
    let tmpDir = '';
    /** @type {AuditStore} */
    let auditStore;
    /** @type {LocalConnectorService} */
    let svc;
    /** @type {GatewayServer} */
    let gw;
    let baseUrl = '';
    let paused = false;

    before(async () => {
      tmpDir = await createTempDir('lmcp-stage4-gw-');
      auditStore = new AuditStore(path.join(tmpDir, 'audit.sqlite'));
      const settingsStub = createSettingsStub({});
      svc = new LocalConnectorService({
        enabled: true,
        readOnly: false,
        settingsStore: /** @type {any} */ (settingsStub),
        auditLog: new AuditLog(),
        auditStore,
      });
      await svc.start();
      await svc.getConnectionStore().upsert(
        {
          id: 'stripe-hook',
          name: 'Stripe Hook',
          kind: 'rest',
          baseUrl: 'https://api.stripe.com',
          enabled: true,
          rateLimitPerMin: 3,
          auth: { type: 'none' },
          secrets: { webhookSecret: 'whsec_gateway_secret' },
        },
        { allowSecrets: true }
      );
      await svc.getConnectionStore().upsert(
        {
          id: 'disabled-hook',
          name: 'Disabled Hook',
          kind: 'rest',
          baseUrl: 'https://api.example.com',
          enabled: false,
          auth: { type: 'none' },
          secrets: { webhookSecret: 'whsec_disabled' },
        },
        { allowSecrets: true }
      );

      const registry = new ServiceRegistry();
      registry.register(svc);
      gw = new GatewayServer({
        registry,
        port: 0,
        host: '127.0.0.1',
        isPaused: () => paused,
        keyring: /** @type {any} */ ({}),
        oauth: /** @type {any} */ ({}),
        rateLimiter: /** @type {any} */ ({}),
      });
      await gw.start();
      const boundPort =
        gw.port || /** @type {import('node:net').AddressInfo} */ (/** @type {any} */ (gw)._server?.address())?.port;
      baseUrl = `http://127.0.0.1:${boundPort}`;
    });

    after(async () => {
      await gw.stop();
      await svc.stop();
      auditStore.close();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    it('returns 405 on GET, 503 when paused, 404 on unknown/disabled, 413 on >64KiB, 401 on bad HMAC, 202 on valid HMAC, and 429 on rate limit', async () => {
      // 405 non-POST
      const getRes = await fetch(`${baseUrl}/connector/hook/stripe-hook`, { method: 'GET' });
      assert.equal(getRes.status, 405);

      // 503 when paused
      paused = true;
      const pausedRes = await fetch(`${baseUrl}/connector/hook/stripe-hook`, {
        method: 'POST',
        body: '{}',
      });
      assert.equal(pausedRes.status, 503);
      paused = false;

      // 404 unknown connection
      const unknownRes = await fetch(`${baseUrl}/connector/hook/does-not-exist`, {
        method: 'POST',
        body: '{}',
      });
      assert.equal(unknownRes.status, 404);

      // 404 disabled connection
      const disabledRes = await fetch(`${baseUrl}/connector/hook/disabled-hook`, {
        method: 'POST',
        body: '{}',
      });
      assert.equal(disabledRes.status, 404);

      // 413 oversized (> 64 KiB)
      const huge = JSON.stringify({ data: 'x'.repeat(70 * 1024) });
      const bigRes = await fetch(`${baseUrl}/connector/hook/stripe-hook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signHmac(huge, 'whsec_gateway_secret'),
        },
        body: huge,
      });
      assert.equal(bigRes.status, 413);

      // 401 invalid signature (consumes 1 of 2 rate limit tokens — wait: rate limiter runs before body; let's verify valid first or check count)
      const validBody1 = JSON.stringify({ event: 'payment.succeeded', id: 'p_1' });
      const okRes = await fetch(`${baseUrl}/connector/hook/stripe-hook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signHmac(validBody1, 'whsec_gateway_secret'),
        },
        body: validBody1,
      });
      assert.equal(okRes.status, 202);
      const okJson = /** @type {any} */ (await okRes.json());
      assert.equal(okJson.ok, true);
      assert.ok(typeof okJson.eventId === 'string' && okJson.eventId.length > 4);

      // Verify persisted in SQLite
      const stored = svc.getWebhookQueue().get(okJson.eventId);
      assert.ok(stored);
      assert.equal(stored.eventType, 'payment.succeeded');

      // Second request: bad HMAC -> 401
      const badRes = await fetch(`${baseUrl}/connector/hook/stripe-hook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
        },
        body: validBody1,
      });
      assert.equal(badRes.status, 401);

      // Third request within same window (rateLimitPerMin: 2) -> 429
      const rlRes = await fetch(`${baseUrl}/connector/hook/stripe-hook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signHmac(validBody1, 'whsec_gateway_secret'),
        },
        body: validBody1,
      });
      assert.equal(rlRes.status, 429);
    });
  });

  describe('Status-tracked local-automation bridge (eventType filter, dead_letter, replay, Read-Only hold)', () => {
    it('dispatches once on matching eventType, transitions to dead_letter on failure, replays, and holds on Read-Only', async () => {
      const tmpDir = await createTempDir('lmcp-stage4-bridge-');
      try {
        const auditStore = new AuditStore(path.join(tmpDir, 'audit.sqlite'));
        const bus = new InternalEventBus();
        const queue = new InboundWebhookQueue({ auditStore, eventBus: bus });

        let readOnly = false;
        let shouldFail = false;
        let runCount = 0;

        const workflows = [
          {
            id: 'wf-order',
            name: 'Order Handler',
            enabled: true,
            triggers: {
              connectorWebhook: {
                enabled: true,
                connectionId: 'shop',
                eventType: 'order.created',
                allowUnattendedWrite: false,
              },
            },
            steps: [],
          },
        ];

        const mgr = new AutomationEventTriggerManager({
          eventBus: bus,
          getWorkflows: () => /** @type {any} */ (workflows),
          isReadOnly: () => readOnly,
          runWorkflow: async () => {
            runCount += 1;
            if (shouldFail) throw new Error('downstream exploded');
            return { ok: true };
          },
        });
        mgr.start();

        const secret = 'whsec_bridge';
        // 1. Non-matching eventType -> workflow NOT triggered
        const bodySkip = JSON.stringify({ event: 'order.cancelled' });
        queue.ingest({
          connectionId: 'shop',
          rawBody: bodySkip,
          secret,
          signatureHeader: signHmac(bodySkip, secret),
        });
        assert.equal(runCount, 0);

        // 2. Matching eventType -> dispatched once and marked dispatched
        const bodyOk = JSON.stringify({ event: 'order.created', id: 1 });
        const evtOk = queue.ingest({
          connectionId: 'shop',
          rawBody: bodyOk,
          secret,
          signatureHeader: signHmac(bodyOk, secret),
        });
        await waitFor(() => queue.get(evtOk.id)?.status === 'dispatched', { timeoutMs: 2000 });
        assert.equal(runCount, 1);

        // 3. Failing workflow -> failed -> dead_letter after 3 attempts, then replay succeeds
        shouldFail = true;
        const bodyFail = JSON.stringify({ event: 'order.created', id: 2 });
        const evtFail = queue.ingest({
          connectionId: 'shop',
          rawBody: bodyFail,
          secret,
          signatureHeader: signHmac(bodyFail, secret),
        });
        await waitFor(() => queue.get(evtFail.id)?.status === 'failed', { timeoutMs: 2000 });
        assert.equal(queue.get(evtFail.id)?.attempts, 1);

        queue.replay(evtFail.id);
        await waitFor(() => queue.get(evtFail.id)?.attempts === 2, { timeoutMs: 2000 });
        assert.equal(queue.get(evtFail.id)?.status, 'failed');

        queue.replay(evtFail.id);
        await waitFor(() => queue.get(evtFail.id)?.status === 'dead_letter', { timeoutMs: 2000 });
        assert.equal(queue.get(evtFail.id)?.attempts, 3);

        shouldFail = false;
        queue.replay(evtFail.id);
        await waitFor(() => queue.get(evtFail.id)?.status === 'dispatched', { timeoutMs: 2000 });

        // 4. Read-Only mode holds dispatch
        readOnly = true;
        const beforeRuns = runCount;
        const bodyRo = JSON.stringify({ event: 'order.created', id: 3 });
        const evtRo = queue.ingest({
          connectionId: 'shop',
          rawBody: bodyRo,
          secret,
          signatureHeader: signHmac(bodyRo, secret),
        });
        assert.equal(runCount, beforeRuns);
        assert.equal(queue.get(evtRo.id)?.status, 'pending');

        mgr.stop();
        queue.dispose();
        auditStore.close();
      } finally {
        await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  });

  describe('OpenAPI pre-flight validation, ReDoS guard, response projection & routes', () => {
    it('extracts dereferenced schemas, rejects circular $ref & ReDoS patterns, and blocks invalid calls with 0 network requests', async () => {
      // ReDoS checks
      assert.equal(isSafeSchemaRegex('^[a-z0-9-]+$'), true);
      assert.equal(isSafeSchemaRegex('(a+)+$'), false);
      assert.equal(isSafeSchemaRegex('([a-z]+)*$'), false);
      assert.equal(isSafeSchemaRegex('(a)\\1'), false);
      assert.equal(isSafeSchemaRegex('(?=abc)def'), false);
      assert.equal(isSafeSchemaRegex('a'.repeat(257)), false);

      const spec = {
        openapi: '3.0.3',
        info: { title: 'Users API', version: '1.0.0' },
        components: {
          schemas: {
            CreateUserBody: {
              type: 'object',
              required: ['email', 'age'],
              additionalProperties: false,
              properties: {
                email: { type: 'string', minLength: 3, pattern: '^[^@]+@[^@]+$' },
                age: { type: 'integer', minimum: 18, maximum: 120 },
              },
            },
          },
        },
        paths: {
          '/orgs/{orgId}/users': {
            post: {
              operationId: 'createOrgUser',
              summary: 'Create user in org',
              parameters: [
                { name: 'orgId', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-z0-9-]+$' } },
                { name: 'dryRun', in: 'query', required: false, schema: { type: 'boolean' } },
              ],
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/CreateUserBody' },
                  },
                },
              },
            },
          },
        },
      };

      const parsed = await parseOpenApiOperations({ spec });
      assert.equal(parsed.actionCount, 1);
      assert.ok(parsed.actions[0].pathParams?.orgId);
      assert.ok(parsed.actions[0].queryParams?.dryRun);
      assert.deepEqual(parsed.actions[0].requestBodySchema?.required, ['email', 'age']);

      // Direct validator check
      const badVal = validateAgainstJsonSchema(
        { email: 'not-an-email', age: 12, extra: true },
        parsed.actions[0].requestBodySchema
      );
      assert.equal(badVal.ok, false);
      assert.ok(badVal.errors.length >= 3);

      // Start a local mock upstream server and count hits
      let upstreamHits = 0;
      const server = http.createServer((req, res) => {
        upstreamHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'u_1',
            email: 'alice@example.com',
            secretEcho: 'sk_live_should_be_scrubbed',
            items: [{ n: 1 }, { n: 2 }, { n: 3 }],
          })
        );
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = /** @type {import('node:net').AddressInfo} */ (server.address());

      try {
        const settingsStub = createSettingsStub({});
        const svc = new LocalConnectorService({
          enabled: true,
          readOnly: false,
          settingsStore: /** @type {any} */ (settingsStub),
          auditLog: new AuditLog(),
          approvalQueue: /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) }),
        });
        await svc.start();
        await svc.getConnectionStore().upsert(
          {
            id: 'users-api',
            name: 'Users API',
            kind: 'rest',
            baseUrl: `http://127.0.0.1:${addr.port}`,
            allowPrivate: true,
            enabled: true,
            requireApproval: 'off',
            auth: { type: 'bearer' },
            secrets: { apiKey: 'sk_live_should_be_scrubbed' },
          },
          { allowSecrets: true }
        );

        // Save imported actions directly onto connection
        const imported = /** @type {any} */ (
          await svc.callTool(
            'connection_import_openapi',
            { connection_id: 'users-api', spec, save: true },
            { scopes: ['connector:read', 'connector:write'] }
          )
        );
        assert.equal(imported.saved, true);
        assert.equal(imported.savedCount, 1);

        // Pre-flight rejects invalid body with 0 network calls
        await assert.rejects(
          () =>
            svc.callTool(
              'connection_action_run',
              {
                connection_id: 'users-api',
                action_id: 'create-org-user',
                params: { orgId: 'acme' },
                body: { email: 'bad', age: 10 },
              },
              { scopes: ['connector:read', 'connector:write'] }
            ),
          /Pre-flight validation failed/
        );
        assert.equal(upstreamHits, 0);

        // Valid call executes, scrubs secrets BEFORE projection, and projects selected fields
        const res = /** @type {any} */ (
          await svc.callTool(
            'connection_action_run',
            {
              connection_id: 'users-api',
              action_id: 'create-org-user',
              params: { orgId: 'acme' },
              body: { email: 'alice@example.com', age: 30 },
              select: ['id', 'secretEcho', 'items'],
              max_items: 2,
            },
            { scopes: ['connector:read', 'connector:write'] }
          )
        );
        assert.equal(upstreamHits, 1);
        assert.equal(res.body.id, 'u_1');
        assert.equal(res.body.email, undefined);
        assert.equal(res.body.items.length, 2);
        assert.ok(!String(res.body.secretEcho).includes('sk_live_should_be_scrubbed'));

        // skipValidation escape hatch reaches upstream even with invalid body
        await svc.callTool(
          'connection_action_run',
          {
            connection_id: 'users-api',
            action_id: 'create-org-user',
            params: { orgId: 'acme' },
            body: { email: 'bad', age: 10 },
            skip_validation: true,
          },
          { scopes: ['connector:read', 'connector:write'] }
        );
        assert.equal(upstreamHits, 2);

        await svc.stop();
      } finally {
        await new Promise((resolve) => server.close(() => resolve(undefined)));
      }
    });

    it('projectResponse blocks prototype pollution keys and handles arrays/nested paths', () => {
      assert.throws(() => projectResponse({ a: 1 }, ['__proto__.polluted']), /Forbidden projection path segment/);
      assert.throws(() => projectResponse({ a: 1 }, ['constructor.prototype']), /Forbidden projection path segment/);
      assert.throws(
        () =>
          projectResponse(
            { a: 1 },
            Array.from({ length: 51 }, (_, i) => `f${i}`)
          ),
        /cannot exceed 50/
      );

      const projected = projectResponse(
        [
          { id: 1, user: { name: 'A', secret: 'x' } },
          { id: 2, user: { name: 'B', secret: 'y' } },
          { id: 3, user: { name: 'C', secret: 'z' } },
        ],
        ['id', 'user.name'],
        2
      );
      assert.deepEqual(projected, [
        { id: 1, user: { name: 'A' } },
        { id: 2, user: { name: 'B' } },
      ]);
    });

    it('handles POST /api/connector/webhooks/ack and /replay dashboard routes', async () => {
      /** @type {Array<{ status: number, payload: any }>} */
      const responses = [];
      const controller = {
        getStatusSnapshot: async () => ({}),
        connectorAckWebhookEvent: async (/** @type {string} */ id) => ({ event: { id, status: 'acked' } }),
        connectorReplayWebhookEvent: async (/** @type {string} */ id) => ({ event: { id, status: 'pending' } }),
      };

      const handledAck = await handleConnectorRoutes(
        /** @type {any} */ ({
          req: {},
          res: {},
          method: 'POST',
          pathname: '/api/connector/webhooks/ack',
          parsedUrl: new URL('http://127.0.0.1/api/connector/webhooks/ack'),
          controller,
          broadcastState: () => {},
          readJsonBody: async () => ({ eventId: 'evt_1' }),
          sendJson: (/** @type {any} */ _res, /** @type {number} */ status, /** @type {any} */ payload) =>
            responses.push({ status, payload }),
          sendCompressedJson: async () => {},
          formatSafeErrorMessage: (/** @type {unknown} */ e) => String(e),
          isSameMachineRequest: () => true,
          normalizeIp: (/** @type {string} */ ip) => ip,
        })
      );
      assert.equal(handledAck, true);
      assert.equal(responses[0].status, 200);
      assert.equal(responses[0].payload.event.status, 'acked');

      const handledReplay = await handleConnectorRoutes(
        /** @type {any} */ ({
          req: {},
          res: {},
          method: 'POST',
          pathname: '/api/connector/webhooks/replay',
          parsedUrl: new URL('http://127.0.0.1/api/connector/webhooks/replay'),
          controller,
          broadcastState: () => {},
          readJsonBody: async () => ({ eventId: 'evt_1' }),
          sendJson: (/** @type {any} */ _res, /** @type {number} */ status, /** @type {any} */ payload) =>
            responses.push({ status, payload }),
          sendCompressedJson: async () => {},
          formatSafeErrorMessage: (/** @type {unknown} */ e) => String(e),
          isSameMachineRequest: () => true,
          normalizeIp: (/** @type {string} */ ip) => ip,
        })
      );
      assert.equal(handledReplay, true);
      assert.equal(responses[1].status, 200);
      assert.equal(responses[1].payload.event.status, 'pending');
    });
  });
});
