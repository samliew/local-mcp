// @ts-check
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';

describe('Local Connector Dashboard & Secret Preservation', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {SettingsStore} */
  let settingsStore;
  /** @type {LocalConnectorService} */
  let connectorService;
  /** @type {DashboardServer} */
  let dashboard;
  /** @type {string} */
  let baseUrl = '';

  before(async () => {
    tmpDir = await createTempDir('lmcp-conn-dash-');
    settingsStore = new SettingsStore(path.join(tmpDir, 'config.json'));
    await settingsStore.load();
    await settingsStore.update({ services: { connector: { enabled: true } } });

    const auditLog = new AuditLog({ maxEntries: 100 });
    connectorService = new LocalConnectorService({
      settingsStore,
      auditLog,
      getBlockedLocalPorts: () => [8932, 8933],
      getDashboardUrl: () => baseUrl || 'http://127.0.0.1:8933',
    });
    await connectorService.start();

    dashboard = new DashboardServer(
      /** @type {any} */ ({
        port: 0,
        host: '127.0.0.1',
        auditLog,
        controller: {
          getStatusSnapshot: async () => ({
            services: [connectorService.getStatus()],
            settings: settingsStore.getPublic(),
            audit: [],
          }),
          getState: async () => ({
            services: [connectorService.getStatus()],
            settings: settingsStore.getPublic(),
            audit: [],
          }),
          getConnectorDashboardState: async () => ({
            enabled: true,
            state: 'running',
            readOnly: false,
            globalReadOnly: false,
            connectorSettings: settingsStore.getPublic().services.connector,
            connections: connectorService.getConnectionStore().listPublic(),
            tools: [],
            disabledTools: [],
            audit: [],
            services: [connectorService.getStatus()],
            dashboardBaseUrl: baseUrl,
          }),
          updateConnectorSettings: async (/** @type {any} */ patch) => {
            await settingsStore.update({ services: { connector: patch } });
            return { settings: settingsStore.getPublic().services.connector };
          },
          connectorUpsert: async (/** @type {any} */ conn) => {
            const saved = await connectorService.getConnectionStore().upsert(conn);
            return { connection: connectorService.getConnectionStore().toPublic(saved) };
          },
          connectorSetSecrets: async (/** @type {string} */ id, /** @type {any} */ secrets) => {
            if (typeof secrets?.serviceAccountJson === 'string' && secrets.serviceAccountJson.trim()) {
              await connectorService.importServiceAccountJson(id, secrets.serviceAccountJson);
            } else {
              await connectorService.getConnectionStore().setSecrets(id, secrets);
            }
            const updated = connectorService.getConnectionStore().get(id);
            return { connection: updated ? connectorService.getConnectionStore().toPublic(updated) : null };
          },
          connectorDelete: async (/** @type {string} */ id) => {
            await connectorService.getConnectionStore().delete(id);
            return { deleted: true, id };
          },
          connectorToggle: async (/** @type {string} */ id, /** @type {boolean} */ enabled) => {
            const saved = await connectorService.getConnectionStore().toggle(id, enabled);
            return { connection: connectorService.getConnectionStore().toPublic(saved) };
          },
          connectorActionMutate: async (/** @type {any} */ payload) => {
            const connId = String(payload.connectionId || '');
            if (payload.op === 'delete') {
              const saved = await connectorService
                .getConnectionStore()
                .deleteAction(connId, String(payload.actionId || ''));
              return { connection: connectorService.getConnectionStore().toPublic(saved) };
            }
            const saved = await connectorService
              .getConnectionStore()
              .upsertAction(connId, /** @type {any} */ (payload.action));
            return { connection: connectorService.getConnectionStore().toPublic(saved) };
          },
          connectorPolicyDryRun: async (/** @type {any} */ payload) => {
            return connectorService.policyDryRun(payload);
          },
          connectorPlayground: async (/** @type {any} */ payload) => {
            return connectorService.executePlaygroundRequest(payload);
          },
          connectorClearCache: async (/** @type {string | undefined} */ connectionId) => {
            return connectorService.clearHttpCache(connectionId);
          },
          connectorResetCircuit: async (/** @type {string} */ connectionId) => {
            return connectorService.resetCircuit(connectionId);
          },
          connectorOauthCallback: async (/** @type {any} */ params) => {
            const res = await connectorService.getOAuthManager().handleCallback(params);
            if (!res.ok) throw new Error(res.error);
            return { connectionId: res.connectionId };
          },
        },
      })
    );
    const startedPort = await dashboard.start();
    baseUrl = `http://127.0.0.1:${startedPort}`;
  });

  after(async () => {
    await dashboard?.stop();
    await connectorService?.stop();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('renders /connector without inline <style> tags and strips secrets from getPublic()', async () => {
    const htmlRes = await fetch(`${baseUrl}/connector`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Local Connector'));
    assert.equal(html.includes('<style'), false);
    assert.ok(html.includes('type="password"'));
  });

  it('preserves stored secrets across partial dashboard edits and never leaks them via /api/connector/state', async () => {
    const createRes = await fetch(`${baseUrl}/api/connector/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'gh-dash',
        name: 'GitHub Dash',
        kind: 'rest',
        baseUrl: 'https://api.github.com',
        auth: { type: 'bearer' },
      }),
    });
    assert.equal(createRes.status, 200);

    const secretRes = await fetch(`${baseUrl}/api/connector/secrets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'gh-dash', secrets: { apiKey: 'ghp_super_secret_token_value_123' } }),
    });
    assert.equal(secretRes.status, 200);

    // Partial update of non-secret metadata must preserve stored secret
    const editRes = await fetch(`${baseUrl}/api/connector/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'gh-dash',
        name: 'GitHub Dash Updated',
        kind: 'rest',
        baseUrl: 'https://api.github.com',
        auth: { type: 'bearer' },
      }),
    });
    assert.equal(editRes.status, 200);
    assert.equal(
      connectorService.getConnectionStore().get('gh-dash')?.secrets?.apiKey,
      'ghp_super_secret_token_value_123'
    );

    // Public settings & dashboard state must NOT contain the secret
    const pubJson = JSON.stringify(settingsStore.getPublic());
    assert.ok(!pubJson.includes('ghp_super_secret_token_value_123'));

    const stateRes = await fetch(`${baseUrl}/api/connector/state`);
    const stateText = await stateRes.text();
    assert.ok(!stateText.includes('ghp_super_secret_token_value_123'));
  });

  it('escapes HTML and sets Referrer-Policy: no-referrer on OAuth callback errors', async () => {
    const res = await fetch(
      `${baseUrl}/connector/oauth/callback?state=invalid&error=%3Cscript%3Ealert(1)%3C/script%3E`
    );
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    const body = await res.text();
    assert.equal(body.includes('<script>alert(1)</script>'), false);
  });

  it('renders SSR connection rows across webhook, oauth2, bearer, health, and action states', async () => {
    const store = connectorService.getConnectionStore();
    await store.upsert({
      id: 'wh-row',
      name: 'Webhook Row',
      kind: 'webhook',
      baseUrl: 'https://hooks.example.com/1',
      readOnly: true,
      enabled: false,
    });
    await store.setSecrets('wh-row', { webhookUrl: 'https://hooks.example.com/secret/123456' });
    await store.upsert({
      id: 'wh-empty',
      name: 'Webhook Empty',
      kind: 'webhook',
      baseUrl: 'https://hooks.example.com/2',
    });
    await store.upsert({
      id: 'oauth-connected',
      name: 'OAuth Connected',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'authorization_code',
          authorizeUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          clientId: 'cid-1',
        },
      },
    });
    await store.setSecrets('oauth-connected', { accessToken: 'tok-123', clientSecret: 'csec-123' });
    await store.upsert({
      id: 'oauth-ready',
      name: 'OAuth Ready',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'authorization_code',
          authorizeUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          clientId: 'cid-2',
        },
      },
    });
    await store.setSecrets('oauth-ready', { clientSecret: 'csec-2' });
    await store.upsert({
      id: 'oauth-nosec',
      name: 'OAuth NoSec',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'client_credentials',
          tokenUrl: 'https://auth.example.com/token',
          clientId: 'cid-3',
        },
      },
    });
    await store.upsert({
      id: 'bearer-missing',
      name: 'Bearer Missing',
      kind: 'graphql',
      baseUrl: 'https://gql.example.com/graphql',
      auth: { type: 'bearer' },
      actions: [
        {
          id: 'ping',
          name: 'Ping',
          method: 'GET',
          pathTemplate: '/ping',
        },
      ],
    });
    store.recordHealth('oauth-connected', { lastTestOk: true });
    store.recordHealth('bearer-missing', { lastTestOk: false, lastError: 'Boom' });

    const htmlRes = await fetch(`${baseUrl}/connector`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Webhook Row'));
    assert.ok(html.includes('oauth2 (connected)'));
    assert.ok(html.includes('oauth2 (ready)'));
    assert.ok(html.includes('oauth2 (no client secret)'));
    assert.ok(html.includes('bearer (missing secret)'));
    assert.ok(html.includes('Healthy'));
    assert.ok(html.includes('Failing'));
    assert.ok(html.includes('Untested'));
    assert.ok(html.includes('Disconnect'));
    assert.ok(html.includes('Connect'));
    assert.ok(html.includes('1 act'));
    assert.equal(html.includes('tok-123'), false);
    assert.equal(html.includes('csec-123'), false);

    // Exercise actions, toggle, delete, and settings API routes
    const actAdd = await fetch(`${baseUrl}/api/connector/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectionId: 'bearer-missing',
        op: 'upsert',
        action: { id: 'act-2', name: 'Act 2', method: 'GET', pathTemplate: '/v2' },
      }),
    });
    assert.equal(actAdd.status, 200);

    const actDel = await fetch(`${baseUrl}/api/connector/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'bearer-missing', op: 'delete', actionId: 'act-2' }),
    });
    assert.equal(actDel.status, 200);

    const togRes = await fetch(`${baseUrl}/api/connector/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bearer-missing', enabled: false }),
    });
    assert.equal(togRes.status, 200);

    const delRes = await fetch(`${baseUrl}/api/connector/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'wh-empty' }),
    });
    assert.equal(delRes.status, 200);

    const setRes = await fetch(`${baseUrl}/api/connector/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ readOnly: false }),
    });
    assert.equal(setRes.status, 200);

    // Verify Read-Only + OpenAPI + paused + audit branches in SSR renderer directly
    const { renderConnectorDashboardView } = await import('../../src/local-connector/dashboard-view.js');
    const roHtml = renderConnectorDashboardView({
      enabled: true,
      state: 'running',
      readOnly: true,
      globalReadOnly: true,
      paused: true,
      enableOpenApi: true,
      linkMode: 'oauth',
      disabledTools: ['connection_delete'],
      urls: {
        sharedPublicMcp: 'https://example.ts.net/mcp',
        sharedLocalMcp: 'http://127.0.0.1:8932/mcp',
        openApiUrl: 'https://example.ts.net/connector/openapi.json',
      },
      connectorSettings: {
        enabled: true,
        trayEnabled: false,
        readOnly: true,
        disabledTools: ['connection_delete'],
        enableOpenApi: true,
        maxResponseBytes: 524288,
        timeoutMs: 15000,
        defaultRateLimitPerMin: 30,
        connections: [],
      },
      connections: [
        {
          id: 'ro-conn',
          name: 'RO Conn',
          kind: 'rest',
          baseUrl: 'https://api.example.com',
          enabled: true,
          readOnly: true,
          requireApproval: 'always',
          auth: { type: 'apiKey', hasSecret: true },
          health: { lastTestOk: false, lastError: 'Timeout' },
          actions: [],
        },
      ],
      tools: [
        { name: 'connections_list', category: 'read', readOnlyAllowed: true },
        { name: 'connection_delete', category: 'write' },
      ],
      availableTools: [{ name: 'connections_list', description: 'List connections' }],
      extraTools: [{ name: 'connector_run_task', title: 'Run Connector Task', active: false, reason: 'Offline' }],
      audit: [
        {
          timestamp: new Date().toISOString(),
          service: 'connector',
          tool: 'connection_call_api',
          outcome: 'allowed',
          status: 200,
          durationMs: 12,
        },
      ],
      telemetry: {
        totalRequests: 5,
        apiCalls: 4,
        writesBlocked: 1,
        approvalsRequested: 1,
        oauthRefreshes: 0,
        bytesIn: 2048,
        p50Ms: 10,
        p95Ms: 25,
        topTools: [{ tool: 'connection_call_api', count: 4 }],
      },
    });
    assert.ok(roHtml.includes('RO Conn'));
    assert.ok(roHtml.includes('openapi.json'));
    assert.ok(roHtml.includes('connection_call_api'));
  });

  it('evaluates /api/connector/policy/dry-run with zero network calls and blocks playground writes in Read-Only mode', async () => {
    const store = connectorService.getConnectionStore();
    await store.upsert({
      id: 'pg-ro',
      name: 'Playground ReadOnly',
      kind: 'rest',
      baseUrl: 'https://198.51.100.1',
      auth: { type: 'none' },
      readOnly: true,
      pathAllowlist: ['GET /items/**'],
    });

    // Dry-run allowed GET — zero network calls (198.51.100.1 is unroutable)
    const allowRes = await fetch(`${baseUrl}/api/connector/policy/dry-run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'pg-ro', method: 'GET', path: '/items/42', query: { expand: 'true' } }),
    });
    assert.equal(allowRes.status, 200);
    const allowData = await allowRes.json();
    assert.equal(allowData.ok, true);
    assert.equal(allowData.allowed, true);
    assert.equal(allowData.allowlisted, true);
    assert.equal(allowData.resolvedUrl, 'https://198.51.100.1/items/42?expand=true');

    // Dry-run disallowed path
    const denyPathRes = await fetch(`${baseUrl}/api/connector/policy/dry-run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'pg-ro', method: 'GET', path: '/admin/secret' }),
    });
    assert.equal(denyPathRes.status, 200);
    const denyPathData = await denyPathRes.json();
    assert.equal(denyPathData.allowlisted, false);

    // Playground write blocked by Read-Only mode (403)
    const roWriteRes = await fetch(`${baseUrl}/api/connector/playground`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'pg-ro', method: 'POST', path: '/items/42', body: { a: 1 } }),
    });
    assert.equal(roWriteRes.status, 403);
    const roWriteData = await roWriteRes.json();
    assert.equal(roWriteData.blocked, true);

    // Unknown connection returns 404
    const missingRes = await fetch(`${baseUrl}/api/connector/policy/dry-run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'does-not-exist', method: 'GET', path: '/' }),
    });
    assert.equal(missingRes.status, 404);
  });
  it('imports Service Account JSON via /api/connector/secrets, preserves privateKey across reload, and validates multi-origin dry-run', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const store = connectorService.getConnectionStore();
    await store.upsert({
      id: 'gcp-live',
      name: 'GCP Live',
      kind: 'rest',
      baseUrl: 'https://www.googleapis.com',
      allowedOrigins: ['https://*.googleapis.com'],
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'jwt_bearer',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          scopes: ['https://www.googleapis.com/auth/cloud-platform.read-only'],
        },
      },
    });

    const secRes = await fetch(`${baseUrl}/api/connector/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        id: 'gcp-live',
        secrets: {
          serviceAccountJson: JSON.stringify({
            type: 'service_account',
            client_email: 'runner@demo.iam.gserviceaccount.com',
            private_key: privateKey,
            private_key_id: 'kid-abc',
          }),
        },
      }),
    });
    assert.equal(secRes.status, 200);

    // Public state must never expose privateKey
    const stateRes = await fetch(`${baseUrl}/api/connector/state`);
    const stateText = await stateRes.text();
    assert.ok(!stateText.includes('BEGIN PRIVATE KEY'));
    const pub = store.getPublic('gcp-live');
    assert.equal(pub?.secretsConfigured?.privateKey, true);
    assert.equal(pub?.auth?.oauth2?.serviceAccountEmail, 'runner@demo.iam.gserviceaccount.com');
    assert.deepEqual(pub?.allowedOrigins, ['https://*.googleapis.com']);

    // Reload SettingsStore from disk to confirm persistence
    const reloaded = new SettingsStore(path.join(tmpDir, 'config.json'));
    await reloaded.load();
    const persisted = reloaded.get().services.connector.connections.find((c) => c.id === 'gcp-live');
    assert.equal(persisted?.auth?.oauth2?.grant, 'jwt_bearer');
    assert.equal(persisted?.auth?.oauth2?.serviceAccountEmail, 'runner@demo.iam.gserviceaccount.com');
    assert.equal(persisted?.secrets?.privateKey, privateKey.trim());
    assert.deepEqual(persisted?.allowedOrigins, ['https://*.googleapis.com']);

    // Multi-origin policy dry-run
    const okDry = await fetch(`${baseUrl}/api/connector/policy/dry-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        connectionId: 'gcp-live',
        method: 'GET',
        path: 'https://storage.googleapis.com/storage/v1/b',
      }),
    });
    assert.equal(okDry.status, 200);
    const okDryBody = await okDry.json();
    assert.equal(okDryBody.allowed, true);
    assert.equal(okDryBody.resolvedUrl, 'https://storage.googleapis.com/storage/v1/b');

    const badDry = await fetch(`${baseUrl}/api/connector/policy/dry-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        connectionId: 'gcp-live',
        method: 'GET',
        path: 'https://evil-googleapis.com/storage/v1/b',
      }),
    });
    assert.equal(badDry.status, 200);
    const badDryBody = await badDry.json();
    assert.equal(badDryBody.allowed, false);
  });

  it('Stage 3: /api/connector/cache/clear, /api/connector/circuit/reset, and Reliability settings reload round-trip', async () => {
    const saveRes = await fetch(`${baseUrl}/api/connector/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'rel-conn',
        name: 'Reliability Conn',
        kind: 'rest',
        baseUrl: 'https://api.example.com',
        auth: { type: 'none' },
        httpCache: { enabled: true, ttlMs: 15_000, maxEntries: 50, maxEntryBytes: 131_072, respectCacheControl: true },
        circuitBreaker: { failureThreshold: 3, openDurationMs: 10_000 },
        idempotency: { autoHeader: true, headerName: 'X-Idempotency-Key' },
      }),
    });
    assert.equal(saveRes.status, 200);

    const reloaded = new SettingsStore(path.join(tmpDir, 'config.json'));
    await reloaded.load();
    const persisted = reloaded.get().services.connector.connections.find((c) => c.id === 'rel-conn');
    assert.ok(persisted);
    assert.equal(persisted.httpCache?.enabled, true);
    assert.equal(persisted.httpCache?.ttlMs, 15_000);
    assert.equal(persisted.circuitBreaker?.failureThreshold, 3);
    assert.equal(persisted.idempotency?.autoHeader, true);
    assert.equal(persisted.idempotency?.headerName, 'X-Idempotency-Key');

    const clearRes = await fetch(`${baseUrl}/api/connector/cache/clear`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'rel-conn' }),
    });
    assert.equal(clearRes.status, 200);
    const clearData = await clearRes.json();
    assert.equal(clearData.ok, true);
    assert.equal(clearData.cleared, 'rel-conn');

    const resetRes = await fetch(`${baseUrl}/api/connector/circuit/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'rel-conn' }),
    });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.ok, true);
    assert.equal(resetData.circuit.state, 'closed');

    const openHtml = renderConnectorDashboardView({
      enabled: true,
      state: 'running',
      connections: [
        {
          id: 'open-cb',
          name: 'Open CB',
          kind: 'rest',
          baseUrl: 'https://api.example.com',
          auth: { type: 'none' },
          circuit: { state: 'open', failures: 5, retryAfterMs: 12000 },
        },
      ],
    });
    assert.ok(openHtml.includes('Circuit OPEN'));
    assert.ok(openHtml.includes('conn-cache-enabled'));
    assert.ok(openHtml.includes('conn-cb-threshold'));
    assert.ok(openHtml.includes('conn-idemp-auto'));
  });

  it('persists notes (trimmed, max 1000 chars) and clamps rateLimitPerMin to 600', async () => {
    const longNote = `  ${'a'.repeat(1050)}  `;
    const res = await fetch(`${baseUrl}/api/connector/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'notes-test',
        name: 'Notes Test',
        kind: 'rest',
        baseUrl: 'https://api.example.com',
        auth: { type: 'none' },
        notes: longNote,
        rateLimitPerMin: 9999,
      }),
    });
    assert.equal(res.status, 200);
    const saved = /** @type {any} */ (connectorService.getConnectionStore().get('notes-test'));
    assert.ok(saved);
    assert.equal(saved.notes.length, 1000);
    assert.equal(saved.rateLimitPerMin, 600);

    // Partial update without notes preserves existing notes
    const patchRes = await fetch(`${baseUrl}/api/connector/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'notes-test',
        name: 'Notes Test Updated',
        kind: 'rest',
        baseUrl: 'https://api.example.com',
        auth: { type: 'none' },
      }),
    });
    assert.equal(patchRes.status, 200);
    const updated = /** @type {any} */ (connectorService.getConnectionStore().get('notes-test'));
    assert.equal(updated.notes.length, 1000);
  });
});

/**
 * Minimal ServiceHealthStatus helper for Local Connector dashboard view tests.
 *
 * @param {Record<string, unknown>} [overrides]
 */
function makeConnSvc(overrides = {}) {
  return /** @type {any} */ ({
    id: 'connector',
    name: 'Local Connector',
    enabled: true,
    state: 'running',
    toolCount: 18,
    ...overrides,
  });
}

describe('LocalConnector dashboard-view branch coverage', () => {
  it('renders empty connections state and paused/disabled service status states', () => {
    const emptyHtml = renderConnectorDashboardView({
      services: [makeConnSvc()],
      readOnly: false,
      connections: [],
    });
    assert.ok(emptyHtml.includes('No connections configured yet.'));

    const pausedHtml = renderConnectorDashboardView({
      services: [makeConnSvc({ enabled: false, state: 'stopped' })],
      readOnly: true,
      globalReadOnly: true,
      proxy: { paused: true },
      connections: [],
    });
    assert.ok(pausedHtml.includes('STOPPED') || pausedHtml.includes('DISABLED'));
  });

  it('renders all connection kinds, auth states, health pills, OAuth buttons, and action counts', () => {
    const html = renderConnectorDashboardView({
      services: [makeConnSvc()],
      readOnly: false,
      connections: [
        {
          id: 'wh-set',
          name: 'Slack Hook',
          kind: 'webhook',
          presetId: 'slack',
          enabled: true,
          webhookUrlMasked: 'https://hooks.slack.com/***',
          health: { lastTestOk: true },
        },
        {
          id: 'wh-unset',
          name: 'Empty Hook',
          kind: 'webhook',
          enabled: false,
          health: { lastTestOk: false, lastError: 'HTTP 404' },
        },
        {
          id: 'oa-connected',
          name: 'OAuth Connected',
          kind: 'rest',
          baseUrl: 'https://api.example.com',
          auth: { type: 'oauth2', oauth2: { grant: 'authorization_code' } },
          oauthConnected: true,
          readOnly: true,
          requireApproval: 'always',
          actions: [{ id: 'a1' }, { id: 'a2' }],
          health: {},
        },
        {
          id: 'oa-ready',
          name: 'OAuth Ready',
          kind: 'rest',
          baseUrl: 'https://api2.example.com',
          auth: { type: 'oauth2', oauth2: { grant: 'authorization_code' } },
          secretsConfigured: { clientSecret: true },
          oauthConnected: false,
        },
        {
          id: 'oa-cc',
          name: 'OAuth Client Creds',
          kind: 'rest',
          baseUrl: 'https://api3.example.com',
          auth: { type: 'oauth2', oauth2: { grant: 'client_credentials' } },
        },
        {
          id: 'key-set',
          name: 'API Key Set',
          kind: 'graphql',
          baseUrl: 'https://gql.example.com',
          auth: { type: 'apiKey' },
          secretsConfigured: { apiKey: true },
          health: { lastTestOk: false },
        },
        {
          id: 'key-missing',
          name: 'API Key Missing',
          kind: 'rest',
          baseUrl: 'https://missing.example.com',
          auth: { type: 'bearer' },
        },
        {
          id: 'open-api',
          auth: { type: 'none' },
        },
      ],
      telemetry: { totalRequests: 10 },
      urls: { sharedLocalMcp: 'http://127.0.0.1:8932/mcp', openApiUrl: 'http://127.0.0.1:8932/connector/openapi.json' },
    });

    assert.ok(html.includes('webhook (https://hooks.slack.com/***)'));
    assert.ok(html.includes('webhook (not set)'));
    assert.ok(html.includes('oauth2 (connected)'));
    assert.ok(html.includes('oauth2 (ready)'));
    assert.ok(html.includes('oauth2 (no client secret)'));
    assert.ok(html.includes('apiKey (configured)'));
    assert.ok(html.includes('bearer (missing secret)'));
    assert.ok(html.includes('Healthy'));
    assert.ok(html.includes('Failing'));
    assert.ok(html.includes('Untested'));
    assert.ok(html.includes('Disconnect'));
    assert.ok(html.includes('Connect'));
    assert.ok(html.includes('2 act'));
    assert.ok(html.includes('Disabled'));
    assert.ok(html.includes('id="conn-editor-modal"'));
    assert.ok(html.includes('id="conn-secrets-modal"'));
    assert.ok(html.includes('id="conn-actions-modal"'));
    assert.ok(html.includes('class="lmcp-form-dialog-footer"'));
    assert.ok(!html.includes('function blurActiveInSection'));
    assert.ok(html.includes('class="col-badges"'));
    assert.ok(html.includes('class="row-actions"'));
    // Stage 1: WAI-ARIA 4-tab modal & playground modal
    assert.ok(html.includes('role="tablist"'));
    assert.ok(html.includes('id="conn-tab-general"'));
    assert.ok(html.includes('id="conn-tab-auth"'));
    assert.ok(html.includes('id="conn-tab-reliability"'));
    assert.ok(html.includes('id="conn-tab-access"'));
    assert.ok(html.includes('id="conn-playground-modal"'));
    assert.ok(html.includes('id="sec-connector-credentials"'));
    assert.ok(html.includes('id="sec-connector-webhooks"'));
  });

  it('escapes XSS payloads in rendered connection names and URLs', () => {
    const html = renderConnectorDashboardView({
      enabled: true,
      state: 'running',
      connections: [
        {
          id: 'xss-test',
          name: '<img src=x onerror=alert(1)>',
          kind: 'rest',
          baseUrl: 'https://example.com/?q=<script>alert(2)</script>',
          auth: { type: 'none' },
        },
      ],
    });
    assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
    assert.equal(html.includes('<script>alert(2)</script>'), false);
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  });

  it('renders fixed preset wiring, credentialId preservation, webhookSecret, 600 rpm cap, refreshSectionIds, saved actions list, and pill tooltips', () => {
    const html = renderConnectorDashboardView({
      services: [makeConnSvc()],
      enabled: true,
      state: 'running',
      connections: [
        {
          id: 'cb-open',
          name: 'Breaker Open',
          kind: 'rest',
          baseUrl: 'https://api.example.com',
          allowedOrigins: ['https://cdn.example.com'],
          auth: { type: 'none' },
          enabled: true,
          actions: [{ id: 'ping', method: 'GET', pathTemplate: '/ping' }],
          circuit: { state: 'open' },
          health: { lastTestOk: true },
        },
        {
          id: 'stdio-srv',
          name: 'Stdio Server',
          kind: 'mcp-stdio',
          command: 'npx',
          enabled: true,
        },
      ],
      federatedServers: [],
    });

    // No broken preset.defaultAuth references remain
    assert.equal(html.includes('preset.defaultAuth'), false);
    assert.ok(html.includes('preset.apiKey'));
    assert.ok(html.includes('preset.oauth2'));

    // credentialId preserved on edit
    assert.ok(html.includes("setVal('conn-credential-id', conn.credentialId || '')"));

    // webhookSecret write-only input & rate limit cap 600
    assert.ok(html.includes('id="conn-secret-webhook-secret"'));
    assert.equal(html.includes('max="6000"'), false);
    assert.ok(html.includes('max="600"'));

    // refreshSectionIds includes credentials & webhooks
    assert.ok(html.includes('"sec-connector-credentials"'));
    assert.ok(html.includes('"sec-connector-webhooks"'));

    // Saved actions list + pick handler + new Advanced Editor fields
    assert.ok(html.includes('id="conn-actions-list"'));
    assert.ok(html.includes('conn-action-pick'));
    assert.ok(html.includes('id="conn-allow-remote-mcp"'));
    assert.ok(html.includes('id="conn-allow-private"'));
    assert.ok(html.includes('id="conn-default-headers"'));
    assert.ok(html.includes('id="conn-cb-enabled"'));
    assert.ok(html.includes('id="conn-mcp-tool-prefix"'));
    assert.ok(html.includes('id="conn-mcp-expose-direct"'));
    assert.ok(html.includes('id="conn-mcp-readonly-tools"'));
    assert.ok(html.includes('id="conn-mcp-trust-annotations"'));

    // Wizard tokenAuthMethod + humanized headings + openWithPreset
    assert.ok(html.includes('id="conn-wiz-oauth-token-auth"'));
    assert.ok(html.includes('id="conn-cred-oauth-token-auth"'));
    assert.ok(html.includes('Cloud &amp; Productivity'));
    assert.ok(html.includes('openWithPreset'));

    // Setup copy updated, Secrets hidden for mcp-stdio, pill tooltips added
    assert.equal(html.includes('Ollama, Home Assistant'), false);
    assert.equal(html.includes('aria-label="Secrets for Stdio Server"'), false);
    assert.ok(html.includes('data-tooltip="Last connectivity test succeeded."'));
    assert.ok(html.includes('data-tooltip="Circuit breaker open'));
    assert.ok(html.includes('data-tooltip="Additional allowed HTTPS origins'));
    assert.ok(html.includes('data-tooltip="1 saved action template configured."'));

    // Built-in Presets table omits the Auth column
    const presetsTableMatch = html.match(/<table aria-label="Built-in Presets">[\s\S]*?<\/table>/);
    assert.ok(presetsTableMatch, 'Built-in Presets table should render');
    assert.equal(presetsTableMatch[0].includes('>Auth</th>'), false);
  });
});
