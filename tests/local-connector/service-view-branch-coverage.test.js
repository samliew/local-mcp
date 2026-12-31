// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import {
  buildDraftMacroFromAuditCalls,
  renderAutomationDashboardView,
} from '../../src/local-automation/dashboard-view.js';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { createMockRes, createTempDir } from '../helpers/test-utils.js';

/**
 * @param {string} body
 * @param {Record<string, string | string[]>} [headers]
 */
function makeWebhookReq(body, headers = {}) {
  const req = /** @type {any} */ (new EventEmitter());
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  process.nextTick(() => {
    if (body.length > 0) req.emit('data', Buffer.from(body, 'utf8'));
    req.emit('end');
  });
  return req;
}

test('renderConnectorDashboardView covers connection, MCP, credential, webhook, and status branches', () => {
  const emptyHtml = renderConnectorDashboardView({
    enabled: false,
    state: 'stopped',
    connections: [],
    federatedServers: [],
    webhookEvents: [],
    credentialProfiles: [],
  });
  assert.match(emptyHtml, /DISABLED/);
  assert.match(emptyHtml, /No connections configured yet/);
  assert.match(emptyHtml, /No external MCP servers configured/);
  assert.match(emptyHtml, /No shared credential profiles configured yet/);
  assert.match(emptyHtml, /No inbound webhook events received yet/);

  const html = renderConnectorDashboardView({
    enabled: true,
    state: 'running',
    globalReadOnly: true,
    isLoopback: false,
    collapsedSections: {
      'sec-connector-credentials': false,
      'sec-connector-webhooks': false,
    },
    userSettings: {
      dashboardSetupDismissed: true,
      dashboardSetupSteps: { 'conn-add': 'done' },
    },
    services: [{ id: 'connector', state: 'degraded', lastError: 'upstream timeout' }],
    urls: { openApiUrl: 'http://127.0.0.1:8933/openapi/connector.json' },
    publicOrigin: 'https://hooks.example.test/',
    connections: [
      {
        id: 'wh-1',
        name: 'Slack Hook',
        kind: 'webhook',
        enabled: true,
        webhookUrlMasked: 'https://hooks.slack.com/***',
        health: { lastTestOk: true },
        circuit: { state: 'open' },
      },
      {
        id: 'wh-2',
        kind: 'webhook',
        enabled: false,
        auth: { type: 'none' },
        health: { lastTestOk: false, lastError: 'bad gateway' },
        circuit: { state: 'half_open' },
      },
      {
        id: 'oa-conn',
        name: 'OAuth Connected',
        kind: 'rest',
        baseUrl: 'https://api.example.test',
        allowedOrigins: ['https://cdn.example.test'],
        auth: { type: 'oauth2', oauth2: { grant: 'authorization_code' } },
        oauthConnected: true,
        requireApproval: 'always',
        actions: [{ id: 'a1' }],
        health: {},
      },
      {
        id: 'oa-ready',
        name: 'OAuth Ready',
        kind: 'graphql',
        baseUrl: 'https://gql.example.test',
        auth: { type: 'oauth2', oauth2: { grant: 'authorization_code' } },
        oauthConnected: false,
        secretsConfigured: { clientSecret: true },
      },
      {
        id: 'oa-nosecret',
        name: 'OAuth Missing',
        kind: 'rest',
        baseUrl: 'https://api2.example.test',
        auth: { type: 'oauth2', oauth2: { grant: 'authorization_code' } },
        oauthConnected: false,
        secretsConfigured: {},
      },
      {
        id: 'ak-ok',
        name: 'API Key Set',
        kind: 'rest',
        baseUrl: 'https://ak.example.test',
        auth: { type: 'apiKey' },
        secretsConfigured: { apiKey: true },
      },
      {
        id: 'ak-miss',
        name: 'API Key Missing',
        kind: 'rest',
        baseUrl: 'https://ak2.example.test',
        auth: { type: 'bearer' },
        secretsConfigured: {},
      },
    ],
    federatedServers: [
      {
        connectionId: 'mcp-1',
        name: 'Docs MCP',
        kind: 'mcp-http',
        status: 'connected',
        toolCount: 4,
        exposeToolsDirectly: true,
      },
      {
        id: 'mcp-2',
        kind: 'mcp-stdio',
        state: 'connecting',
        toolCount: 0,
        exposeToolsDirectly: false,
      },
      {
        id: 'mcp-3',
        name: 'Broken MCP',
        kind: 'mcp-http',
        status: 'error',
        lastError: 'ECONNREFUSED',
      },
      {
        id: 'mcp-4',
        kind: 'mcp-stdio',
      },
    ],
    credentialProfiles: [
      {
        id: 'cred-1',
        name: 'Shared SA',
        auth: { type: 'oauth2' },
        allowedTokenOrigins: ['https://oauth.example.test'],
        dependentIds: ['oa-conn'],
      },
      {
        id: 'cred-2',
      },
    ],
    webhookEvents: [
      { id: 'ev-1', connectionId: 'wh-1', eventType: 'push', status: 'acked', attempts: 2, receivedAt: Date.now() },
      { id: 'ev-2', connectionId: 'wh-1', status: 'failed', attempts: 1 },
      { id: 'ev-3', connectionId: 'wh-1', status: 'dead_letter' },
      { id: 'ev-4', connectionId: 'wh-1', status: 'pending', attempts: 0 },
      { id: 'ev-5', connectionId: 'wh-1', status: 'dispatched', receivedAt: Date.now() },
    ],
  });

  assert.match(html, /Circuit OPEN/);
  assert.match(html, /Circuit HALF-OPEN/);
  assert.match(html, /oauth2 \(connected\)/);
  assert.match(html, /oauth2 \(ready\)/);
  assert.match(html, /oauth2 \(no client secret\)/);
  assert.match(html, /apiKey \(configured\)/);
  assert.match(html, /bearer \(missing secret\)/);
  assert.match(html, /Docs MCP/);
  assert.match(html, /ECONNREFUSED/);
  assert.match(html, /Shared SA/);
  assert.match(html, /dead_letter/);
  assert.match(html, /data-loopback-locked="true"/);

  const pausedHtml = renderConnectorDashboardView({ enabled: true, paused: true, state: 'running' });
  assert.match(pausedHtml, /STOPPED/);
});

test('automation dashboard-view covers buildDraftMacroFromAuditCalls and renderAutomationDashboardView branches', () => {
  assert.throws(() => buildDraftMacroFromAuditCalls([{ toolName: 'folder_list' }]), /at least 2/);
  assert.throws(
    () =>
      buildDraftMacroFromAuditCalls([{ toolName: 'automation_run' }, { toolName: 'macro_demo' }, { toolName: '   ' }]),
    /at least 2/
  );

  const draft = buildDraftMacroFromAuditCalls(
    [
      { service: 'connector', toolName: 'connector_request' },
      { service: 'unknown-svc', toolName: 'folder_read' },
    ],
    { id: 'My Macro! 1', name: 'My Macro', format: 'json' }
  );
  assert.equal(draft.workflow.id, 'my-macro--1');
  assert.equal(draft.workflow.steps[0].service, 'connector');
  assert.equal(draft.workflow.steps[1].service, 'folder');
  assert.ok(JSON.parse(draft.source).id === 'my-macro--1');

  const emptyHtml = renderAutomationDashboardView({
    enabled: false,
    state: 'stopped',
    workflows: [],
    schedules: [],
    activeRuns: [],
    recentRuns: [],
    recentToolCalls: [],
  });
  assert.match(emptyHtml, /DISABLED/);
  assert.match(emptyHtml, /No workflows saved yet/);
  assert.match(emptyHtml, /No scheduled workflows configured/);
  assert.match(emptyHtml, /No workflow runs recorded yet/);
  assert.match(emptyHtml, /No recent successful tool calls/);

  const populatedHtml = renderAutomationDashboardView({
    enabled: true,
    state: 'degraded',
    status: { state: 'degraded', lastError: 'boom', telemetry: { totalRequests: 3 } },
    services: [{ id: 'automation', state: 'degraded', lastError: 'boom' }],
    urls: { openApiUrl: 'http://127.0.0.1:8933/openapi/automation.json' },
    settings: { readOnlyMode: false, services: { automation: { enabled: true, disabledTools: ['x'] } } },
    workflows: [
      {
        id: 'wf-1',
        name: 'Daily Sync',
        description: 'Runs every morning',
        enabled: true,
        exposeAsTool: true,
        allowRemoteMcp: true,
        stepCount: 1,
        writeStepCount: 2,
        schedule: { enabled: true, cron: '0 9 * * *' },
        scheduleHuman: 'At 09:00 AM',
        webhook: { enabled: true },
        webhookSecretConfigured: true,
      },
      {
        id: 'wf-2',
        enabled: false,
        stepCount: 3,
        writeStepCount: 0,
        schedule: { enabled: false, cron: '0 10 * * *' },
        webhook: { enabled: true },
        webhookSecretConfigured: false,
      },
      {
        id: 'wf-3',
        stepCount: 0,
      },
    ],
    schedules: [
      {
        workflowId: 'wf-1',
        workflowName: 'Daily Sync',
        enabled: true,
        active: true,
        cron: '0 9 * * *',
        timezone: 'Australia/Perth',
        allowUnattendedWrite: true,
        nextRunAt: '2026-12-31T01:00:00Z',
      },
      {
        workflowId: 'wf-2',
        enabled: false,
        workflowEnabled: false,
        cron: '0 10 * * *',
        allowUnattendedWrite: false,
      },
    ],
    activeRuns: [
      {
        runId: 'run-active-1234',
        workflowId: 'wf-1',
        workflowName: 'Daily Sync',
        trigger: 'webhook',
        startedAt: '2026-12-31T00:00:00Z',
      },
      { runId: 'run-active-5678', workflowId: 'wf-2' },
    ],
    recentRuns: [
      {
        runId: 'run-ok-1111',
        workflowId: 'wf-1',
        status: 'completed',
        durationMs: 42,
        startedAt: '2026-12-30T00:00:00Z',
      },
      { runId: 'run-err-2222', workflowId: 'wf-2', status: 'failed', durationMs: 10 },
      { runId: 'run-can-3333', workflowId: 'wf-3', status: 'cancelled' },
    ],
    recentToolCalls: [
      { id: 'c1', service: 'folder', toolName: 'folder_list', argsSummary: 'path=.' },
      { toolName: 'browser_open' },
    ],
  });
  assert.match(populatedHtml, /Daily Sync/);
  assert.match(populatedHtml, /At 09:00 AM/);
  assert.match(populatedHtml, /Webhook • HMAC/);
  assert.match(populatedHtml, /Webhook • No Secret/);
  assert.match(populatedHtml, /Unattended Write/);
  assert.match(populatedHtml, /Read-Only Guard/);
  assert.match(populatedHtml, /cancelled/);
  assert.match(populatedHtml, /folder_list/);
});

test('LocalConnectorService fallback store, getters, credential promotion, and telemetry', async (t) => {
  const fallbackSvc = new LocalConnectorService({ enabled: true });
  assert.ok(fallbackSvc.getCredentialStore());
  assert.ok(fallbackSvc.getHttpClient());
  assert.ok(fallbackSvc.getMcpFederation());
  assert.ok(fallbackSvc.getWebhookQueue());
  fallbackSvc.setFolderMountResolver(null);
  assert.deepEqual(fallbackSvc.listCredentialProfiles(), []);
  assert.equal(fallbackSvc.getTelemetry().totalRequests, 0);
  fallbackSvc._onToolExecuted(/** @type {any} */ ({ name: 't' }), {});
  assert.equal(fallbackSvc.getTelemetry().totalRequests, 1);
  assert.equal(/** @type {any} */ (fallbackSvc.getStatus().details)?.connections?.total, 0);
  await fallbackSvc.stop();

  const dir = await createTempDir('lmcp-conn-svc-', t);
  const store = new SettingsStore(path.join(dir, 'settings.json'));
  await store.load();
  const svc = new LocalConnectorService({
    enabled: true,
    settingsStore: store,
    readOnly: false,
    approvalQueue: /** @type {any} */ ({
      requestApproval: async () => ({ approved: true }),
    }),
    fetchFn: /** @type {any} */ (
      async (/** @type {unknown} */ url) => {
        const u = String(url);
        if (u.includes('/fail-500')) {
          return new Response('err', { status: 500, headers: { 'content-type': 'text/plain' } });
        }
        if (u.includes('/throw')) {
          throw new Error('network down');
        }
        return new Response(
          JSON.stringify({
            items: [
              { id: 1, name: 'a' },
              { id: 2, name: 'b' },
            ],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
    ),
  });
  await svc.start();
  t.after(async () => {
    await svc.stop();
  });

  await assert.rejects(() => svc.createCredentialProfileFromConnection('missing'), /not found/);

  const restConn = await svc.getConnectionStore().upsert(
    {
      id: 'demo-rest',
      name: 'Demo REST',
      kind: 'rest',
      enabled: true,
      baseUrl: 'https://api.example.test',
      allowedOrigins: ['https://alt.example.test'],
      auth: { type: 'bearer' },
      secrets: { apiKey: 'demo-rest-secret-token' },
      actions: [{ id: 'list', name: 'List Items', method: 'GET', pathTemplate: '/v1/items' }],
      requireApproval: 'writes',
    },
    { allowSecrets: true }
  );
  const promoted = await svc.createCredentialProfileFromConnection(restConn.id, { bindSourceConnection: false });
  assert.equal(promoted.connectionId, 'demo-rest');
  assert.equal(svc.listCredentialProfiles().length, 1);

  const promotedCustom = await svc.createCredentialProfileFromConnection(restConn.id, {
    id: 'custom-cred',
    name: 'Custom Cred',
    allowedTokenOrigins: ['https://api.example.test', 'https://alt.example.test', 'https://oauth.example.test'],
  });
  assert.equal(promotedCustom.profile.id, 'custom-cred');

  // policyDryRun branches
  assert.throws(() => svc.policyDryRun({}), /connectionId is required/);
  assert.throws(() => svc.policyDryRun({ connectionId: 'nope' }), /not found/);
  assert.throws(() => svc.policyDryRun({ connectionId: 'demo-rest', actionId: 'bad' }), /not found/);

  const dryOk = svc.policyDryRun({
    connectionId: 'demo-rest',
    actionId: 'list',
    headers: { 'Content-Type': 'application/json' },
    query: { page: 1 },
  });
  assert.equal(dryOk.ok, true);
  assert.equal(dryOk.allowed, true);
  assert.match(String(dryOk.resolvedUrl), /page=1/);

  const dryBadUrl = svc.policyDryRun({
    connectionId: 'demo-rest',
    method: 'GET',
    path: 'https://evil.example.test/steal',
  });
  assert.equal(dryBadUrl.allowed, false);
  assert.ok(dryBadUrl.urlError);

  await svc.getConnectionStore().upsert({
    id: 'demo-gql',
    name: 'Demo GraphQL',
    kind: 'graphql',
    enabled: true,
    baseUrl: 'https://gql.example.test/graphql',
    auth: { type: 'none' },
  });
  const dryGql = svc.policyDryRun({ connectionId: 'demo-gql', body: { query: '{ viewer { id } }' } });
  assert.equal(dryGql.method, 'POST');

  await svc.getConnectionStore().upsert(
    {
      id: 'demo-wh',
      name: 'Demo Webhook',
      kind: 'webhook',
      enabled: true,
      secrets: { webhookSecret: 'whsec_test' },
    },
    { allowSecrets: true }
  );
  const dryWh = svc.policyDryRun({ connectionId: 'demo-wh' });
  assert.equal(dryWh.resolvedUrl, null);

  // executePlaygroundRequest branches
  await assert.rejects(() => svc.executePlaygroundRequest({ connectionId: 'demo-wh' }), /supports REST and GraphQL/);

  svc.readOnly = true;
  const blocked = await svc.executePlaygroundRequest({
    connectionId: 'demo-rest',
    method: 'POST',
    path: '/v1/items',
    body: { x: 1 },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  svc.readOnly = false;

  const pgOk = await svc.executePlaygroundRequest({
    connectionId: 'demo-rest',
    method: 'GET',
    path: '/v1/items',
    query: { a: '1' },
    headers: { 'x-test': '1' },
    bypassCache: true,
    select: ['id', ' '],
    maxItems: 1,
  });
  assert.equal(pgOk.ok, true);

  const pg500 = await svc.executePlaygroundRequest({
    connectionId: 'demo-rest',
    method: 'GET',
    path: '/fail-500',
    body: 'raw-string',
  });
  assert.equal(pg500.ok, true);

  await assert.rejects(
    () => svc.executePlaygroundRequest({ connectionId: 'demo-rest', method: 'GET', path: '/throw' }),
    /network down/
  );

  // Inbound webhook queue + HTTP handler branches
  assert.throws(() => svc.ackInboundWebhookEvent('missing'), /not found/);
  svc.readOnly = true;
  assert.throws(() => svc.replayInboundWebhookEvent('missing'), /Read-Only/);
  svc.readOnly = false;
  assert.throws(() => svc.replayInboundWebhookEvent('missing'), /not found/);

  const pausedRes = createMockRes();
  await svc.handleInboundWebhookRequest(makeWebhookReq('{}'), pausedRes.res, 'demo-wh', { isPaused: () => true });
  assert.equal(pausedRes.state.statusCode, 503);

  const missRes = createMockRes();
  await svc.handleInboundWebhookRequest(makeWebhookReq('{}'), missRes.res, 'missing', { isPaused: () => false });
  assert.equal(missRes.state.statusCode, 404);

  const tooBigReq = /** @type {any} */ (new EventEmitter());
  tooBigReq.headers = {};
  tooBigReq.socket = { remoteAddress: '127.0.0.1' };
  process.nextTick(() => {
    tooBigReq.emit('data', Buffer.alloc(1024 * 1024 + 10));
    tooBigReq.emit('end');
  });
  const bigRes = createMockRes();
  await svc.handleInboundWebhookRequest(tooBigReq, bigRes.res, 'demo-wh', { isPaused: () => false });
  assert.equal(bigRes.state.statusCode, 413);

  const errReq = /** @type {any} */ (new EventEmitter());
  errReq.headers = {};
  errReq.socket = { remoteAddress: '127.0.0.1' };
  process.nextTick(() => errReq.emit('error', new Error('stream abort')));
  const errRes = createMockRes();
  await svc.handleInboundWebhookRequest(errReq, errRes.res, 'demo-wh', { isPaused: () => false });
  assert.equal(errRes.state.statusCode, 400);

  const badSigRes = createMockRes();
  await svc.handleInboundWebhookRequest(
    makeWebhookReq('{"type":"ping"}', { 'x-signature-256': 'sha256=deadbeef' }),
    badSigRes.res,
    'demo-wh',
    { isPaused: () => false }
  );
  assert.ok(badSigRes.state.statusCode >= 400);

  // Use signed webhook connection for 202 + ack + replay
  await svc.getConnectionStore().upsert(
    {
      id: 'demo-wh-open',
      name: 'Open Hook',
      kind: 'webhook',
      enabled: true,
      rateLimitPerMin: 1,
      secrets: { webhookSecret: 'whsec_ok' },
    },
    { allowSecrets: true }
  );
  const signedPayload = '{"event":"ping"}';
  const sig = `sha256=${crypto.createHmac('sha256', 'whsec_ok').update(signedPayload).digest('hex')}`;
  const okRes = createMockRes();
  await svc.handleInboundWebhookRequest(
    makeWebhookReq(signedPayload, { 'x-hub-signature-256': [sig] }),
    okRes.res,
    'demo-wh-open',
    { isPaused: () => false }
  );
  assert.equal(okRes.state.statusCode, 202);
  const events = svc.listInboundWebhookEvents({ connectionId: 'demo-wh-open' });
  assert.equal(events.length, 1);
  assert.equal(svc.ackInboundWebhookEvent(events[0].id).status, 'acked');
  assert.ok(svc.replayInboundWebhookEvent(events[0].id));

  // Rate limit 429 on second call
  const rlRes = createMockRes();
  await svc.handleInboundWebhookRequest(makeWebhookReq('{}'), rlRes.res, 'demo-wh-open', { isPaused: () => false });
  assert.equal(rlRes.state.statusCode, 429);

  // _isToolVisibleForCaller + callTool clientIp branches
  assert.equal(svc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'connector_list' }), undefined), true);
  svc._projectedMcpToolNames.add('mcp_orphan_tool');
  assert.equal(svc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'mcp_orphan_tool' }), undefined), false);
  await svc.getConnectionStore().upsert({
    id: 'mcp-srv',
    name: 'MCP Server',
    kind: 'mcp-http',
    enabled: true,
    baseUrl: 'https://mcp.example.test',
  });
  assert.equal(
    svc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'mcp_mcp_srv_ping' }), {
      isLocalhost: true,
      scopes: ['connector:read'],
    }),
    true
  );
  assert.equal(
    svc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'mcp_unknown_ping' }), {
      isLocalhost: true,
      scopes: ['connector:read'],
    }),
    false
  );

  // _requestFederatedApproval branches
  const noQueueSvc = new LocalConnectorService({ enabled: true, settingsStore: store });
  await assert.rejects(() => noQueueSvc._requestFederatedApproval('mcp_x', 'sum'), /unavailable/);
  await assert.doesNotReject(() => svc._requestFederatedApproval('mcp_x', 'sum', { clientIp: '127.0.0.1' }));

  const denySvc = new LocalConnectorService({
    enabled: true,
    settingsStore: store,
    approvalQueue: /** @type {any} */ ({ requestApproval: async () => ({ approved: false, reason: 'no thanks' }) }),
  });
  await assert.rejects(() => denySvc._requestFederatedApproval('mcp_x', 'sum'), /no thanks/);

  const resWithIp = await svc.callTool(
    'connections_list',
    {},
    { scopes: ['connector:read'], isLocalhost: true },
    { clientIp: '127.0.0.1' }
  );
  assert.ok(resWithIp);

  // Disabled service webhook returns 404
  await svc.stop();
  const stoppedRes = createMockRes();
  await svc.handleInboundWebhookRequest(makeWebhookReq('{}'), stoppedRes.res, 'demo-wh-open', {
    isPaused: () => false,
  });
  assert.equal(stoppedRes.state.statusCode, 404);
});
