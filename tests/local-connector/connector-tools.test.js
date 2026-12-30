// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { createConnectorTaskAgentTools } from '../../src/local-connector/task-agent.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DEFAULT_CONNECTOR_SETTINGS, mergeConnectorSettings } from '../../src/shared/settings-store.js';
import { TokenBucketLimiter } from '../../src/local-connector/policy.js';
import { createConnectorTools, renderActionPath } from '../../src/local-connector/tools.js';

/**
 * Minimal in-memory SettingsStore stub compatible with LocalConnectorService.
 */
function createSettingsStub(initial = {}) {
  let connector = mergeConnectorSettings({ enabled: true, ...initial }, DEFAULT_CONNECTOR_SETTINGS);
  return {
    get: () => ({
      globalReadOnly: false,
      services: { connector },
    }),
    update: async (/** @type {any} */ patch) => {
      if (patch?.services?.connector) {
        connector = mergeConnectorSettings(patch.services.connector, connector);
      }
      return { services: { connector } };
    },
    setConnectorSecrets: async (/** @type {string} */ id, /** @type {any} */ secrets) => {
      connector = {
        ...connector,
        connections: connector.connections.map((c) =>
          c.id === id ? { ...c, secrets: { ...(c.secrets ?? {}), ...secrets } } : c
        ),
      };
    },
  };
}

/**
 * Helper to invoke a tool on LocalConnectorService and parse JSON text result.
 *
 * @param {LocalConnectorService} svc
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {{ signal?: AbortSignal }} [ctx]
 */
async function callTool(svc, name, args = {}, ctx = {}) {
  try {
    const res = await svc.callTool(
      name,
      args,
      {
        scopes: ['connector:read', 'connector:write'],
      },
      { signal: ctx.signal }
    );
    const anyRes = /** @type {any} */ (res);
    let parsed = anyRes;
    if (anyRes && Array.isArray(anyRes.content) && typeof anyRes.content[0]?.text === 'string') {
      try {
        parsed = JSON.parse(anyRes.content[0].text);
      } catch {
        parsed = { raw: anyRes.content[0].text };
      }
    }
    return { res: { isError: Boolean(anyRes?.isError), data: res }, parsed };
  } catch (err) {
    return {
      res: { isError: true, error: err instanceof Error ? err.message : String(err) },
      parsed: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

describe('Local Connector MCP tools & service', () => {
  /** @type {http.Server} */
  let server;
  /** @type {number} */
  let port = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      const chunks = /** @type {Buffer[]} */ ([]);
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        if (url.pathname === '/items') {
          const page = Number(url.searchParams.get('page') || '1');
          const nextCursor = page < 2 ? '2' : null;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items: [{ id: page, name: `item-${page}` }], nextCursor }));
          return;
        }
        if (url.pathname === '/link-items') {
          const page = Number(url.searchParams.get('page') || '1');
          /** @type {Record<string, string>} */
          const headers = { 'content-type': 'application/json' };
          if (page === 1) {
            headers.link = `<http://127.0.0.1:${port}/link-items?page=2>; rel="next"`;
          }
          res.writeHead(200, headers);
          res.end(JSON.stringify({ page }));
          return;
        }
        if (url.pathname === '/link-evil') {
          res.writeHead(200, {
            'content-type': 'application/json',
            link: '<https://evil.example.com/page=2>; rel="next"',
          });
          res.end(JSON.stringify({ page: 1 }));
          return;
        }
        if (url.pathname === '/next-url-items') {
          const page = Number(url.searchParams.get('page') || '1');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ page, next: page === 1 ? `/next-url-items?page=2` : null }));
          return;
        }
        if (url.pathname === '/next-url-evil') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ page: 1, next: 'https://evil.example.com/p2' }));
          return;
        }
        if (url.pathname === '/fail-500') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'server boom' }));
          return;
        }
        if (url.pathname.startsWith('/repos/')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ path: url.pathname, method: req.method }));
          return;
        }
        if (url.pathname === '/graphql') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: { ok: true, received: bodyStr } }));
          return;
        }
        if (url.pathname === '/hook') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ delivered: true }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: url.pathname, method: req.method }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('exercises connection CRUD, presets, webhook masking, saved actions, pagination, batch, and graphql', async () => {
    const settingsStore = createSettingsStub();
    const auditLog = new AuditLog({ maxEntries: 100 });
    const approvals = /** @type {any[]} */ ([]);
    const approvalQueue = {
      requestApproval: async (/** @type {any} */ req) => {
        approvals.push(req);
        return { approved: true };
      },
    };

    const svc = new LocalConnectorService({
      settingsStore: /** @type {any} */ (settingsStore),
      auditLog,
      approvalQueue: /** @type {any} */ (approvalQueue),
      getBlockedLocalPorts: () => [8932, 8933],
      getDashboardUrl: () => 'http://127.0.0.1:8933',
    });
    await svc.start();

    const tools = [...svc._tools.values()];
    assert.ok(tools.length >= 18);

    // Presets
    const presetsRes = await callTool(svc, 'connection_presets_list');
    assert.ok(Array.isArray(presetsRes.parsed.presets));
    assert.ok(presetsRes.parsed.presets.length >= 12);

    // connection_add rejects secret fields
    const badAdd = await callTool(svc, 'connection_add', {
      id: 'bad',
      name: 'Bad',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      secrets: { apiKey: 'should-be-rejected' },
    });
    assert.equal(badAdd.res.isError, true);

    // connection_add succeeds with approval (grantable: false) and returns dashboard URL
    const added = await callTool(svc, 'connection_add', {
      id: 'demo-api',
      name: 'Demo API',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      requireApproval: 'writes',
    });
    assert.equal(added.res.isError, false, added.parsed.error);
    assert.ok(String(added.parsed.dashboardUrl || '').includes('/connector'));
    assert.equal(approvals[approvals.length - 1].grantable, false);

    // Add secret via store and verify connection_get never leaks it
    await svc.getConnectionStore().setSecrets('demo-api', { apiKey: 'top-secret-api-key-987654' });
    const got = await callTool(svc, 'connection_get', { id: 'demo-api' });
    assert.equal(got.res.isError, false, got.parsed.error);
    assert.ok(!JSON.stringify(got.parsed).includes('top-secret-api-key-987654'));
    assert.equal(got.parsed.connection.secretsConfigured.apiKey, true);

    // connection_call_api GET
    const callRes = await callTool(svc, 'connection_call_api', {
      connectionId: 'demo-api',
      method: 'GET',
      path: '/items',
      query: { page: 1 },
    });
    assert.equal(callRes.parsed.status, 200);

    // connection_graphql query vs mutation in Read-Only mode
    const gqlOk = await callTool(svc, 'connection_graphql', {
      connectionId: 'demo-api',
      query: '{ viewer { login } }',
    });
    assert.equal(gqlOk.parsed.status, 200);

    svc.readOnly = true;
    const gqlQueryRo = await callTool(svc, 'connection_graphql', {
      connectionId: 'demo-api',
      query: '{ viewer { login } }',
    });
    assert.equal(gqlQueryRo.parsed.status, 200);

    const gqlMutRo = await callTool(svc, 'connection_graphql', {
      connectionId: 'demo-api',
      query: 'mutation { deleteAll { ok } }',
    });
    assert.equal(gqlMutRo.res.isError, true);
    svc.readOnly = false;

    // Saved Actions: add action, run valid params, block traversal params
    await svc.getConnectionStore().upsertAction('demo-api', {
      id: 'get-repo',
      name: 'Get Repo',
      method: 'GET',
      pathTemplate: '/repos/{owner}/{repo}',
    });
    const actList = await callTool(svc, 'connection_action_list', { connectionId: 'demo-api' });
    assert.equal(actList.parsed.actions.length, 1);

    const actRun = await callTool(svc, 'connection_action_run', {
      connectionId: 'demo-api',
      actionId: 'get-repo',
      params: { owner: 'octocat', repo: 'hello-world' },
    });
    assert.equal(actRun.parsed.status, 200);
    assert.equal(actRun.parsed.body.path, '/repos/octocat/hello-world');

    const actTraversal = await callTool(svc, 'connection_action_run', {
      connectionId: 'demo-api',
      actionId: 'get-repo',
      params: { owner: '..', repo: 'etc' },
    });
    assert.equal(actTraversal.res.isError, true);

    // Pagination
    const paged = await callTool(svc, 'connection_paginate', {
      connectionId: 'demo-api',
      path: '/items',
      nextMode: 'json_cursor',
      cursorField: 'nextCursor',
      cursorParam: 'page',
      maxPages: 3,
    });
    assert.equal(paged.res.isError, false, paged.parsed.error);
    assert.equal(paged.parsed.pages.length, 2);

    // Batch call
    const batched = await callTool(svc, 'connection_batch_call', {
      calls: [
        { connectionId: 'demo-api', method: 'GET', path: '/items' },
        { connectionId: 'missing-conn', method: 'GET', path: '/items' },
      ],
    });
    assert.equal(batched.res.isError, false, batched.parsed.error);
    assert.equal(batched.parsed.results.length, 2);
    assert.equal(batched.parsed.results[0].ok, true);
    assert.equal(batched.parsed.results[1].ok, false);

    // Webhook add & send + self-port rejection
    const whBad = await callTool(svc, 'connection_webhook_add', {
      id: 'wh-bad',
      name: 'WH Bad',
      webhookUrl: 'http://127.0.0.1:8933/api/settings',
    });
    assert.equal(whBad.res.isError, true);

    const whAdd = await callTool(svc, 'connection_webhook_add', {
      id: 'wh-ok',
      name: 'WH OK',
      webhookUrl: `http://127.0.0.1:${port}/hook`,
    });
    assert.equal(whAdd.res.isError, false, whAdd.parsed.error);
    assert.ok(!JSON.stringify(whAdd.parsed).includes('/hook'));

    const whSend = await callTool(svc, 'connection_webhook_send', {
      connectionId: 'wh-ok',
      mode: 'template',
      title: 'Alert',
      summary: 'Hello',
    });
    assert.equal(whSend.res.isError, false, whSend.parsed.error);
    assert.equal(whSend.parsed.ok, true);

    // Test, oauth status, toggle, update, delete
    const testRes = await callTool(svc, 'connection_test', { id: 'demo-api' });
    assert.equal(testRes.parsed.ok, true);
    const oauthRes = await callTool(svc, 'connection_oauth_status', { connectionId: 'demo-api' });
    assert.equal(oauthRes.res.isError, false, oauthRes.parsed.error);

    await callTool(svc, 'connection_toggle', { id: 'demo-api', enabled: false });
    assert.equal(svc.getConnectionStore().get('demo-api')?.enabled, false);

    await callTool(svc, 'connection_update', { id: 'demo-api', name: 'Renamed API' });
    assert.equal(svc.getConnectionStore().get('demo-api')?.name, 'Renamed API');

    await callTool(svc, 'connection_delete', { id: 'demo-api' });
    assert.equal(svc.getConnectionStore().get('demo-api'), null);

    await svc.stop();
  });

  it('registers connector_run_task when LLM router is available and restricts inner tools', async () => {
    const settingsStore = createSettingsStub({
      taskAgent: { enabled: true, maxSteps: 3 },
    });
    const auditLog = new AuditLog({ maxEntries: 50 });
    /** @type {string[]} */
    let capturedTools = [];
    const llmRouter = {
      hasAvailableProvider: async () => true,
      isAnyAvailable: async () => true,
      completeWithFallback: async (/** @type {any} */ opts) => {
        capturedTools = (opts.tools ?? []).map((/** @type {any} */ t) => t.name);
        return {
          text: 'Completed task',
          content: 'Completed task',
          toolCalls: [],
          provider: 'mock',
          model: 'mock-1',
        };
      },
    };
    const approvalQueue = {
      requestApproval: async () => ({ approved: true }),
    };

    const svc = new LocalConnectorService({
      settingsStore: /** @type {any} */ (settingsStore),
      auditLog,
      approvalQueue: /** @type {any} */ (approvalQueue),
      llmRouter: /** @type {any} */ (llmRouter),
      getBlockedLocalPorts: () => [8932, 8933],
    });
    await svc.start();

    await svc._beforeListTools();
    const tools = [...svc._tools.values()];
    assert.ok(tools.some((t) => t.name === 'connector_run_task'));

    const res = await callTool(svc, 'connector_run_task', {
      task: 'List all configured connections',
    });
    assert.equal(res.res.isError, false, res.parsed.error);
    assert.ok(capturedTools.includes('connections_list'));
    assert.ok(!capturedTools.includes('connection_add'));
    assert.ok(!capturedTools.includes('connection_remove'));
    assert.ok(!capturedTools.includes('connection_webhook_add'));

    await svc.stop();
  });

  it('executes connector_run_task inner tools, blocks disallowed/read-only inner tools, and enforces approval', async () => {
    const settingsStore = createSettingsStub({
      taskAgent: { enabled: true, maxSteps: 5 },
    });
    const auditLog = new AuditLog({ maxEntries: 50 });
    let step = 0;
    const llmRouter = {
      hasAvailableProvider: async () => true,
      isAnyAvailable: async () => true,
      completeWithFallback: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: '',
            content: '',
            toolCalls: [
              { id: 'c1', name: 'connections_list', arguments: {} },
              { id: 'c2', name: 'connection_delete', arguments: { id: 'x' } },
              { id: 'c3', name: 'connection_webhook_send', arguments: { connectionId: 'x', title: 't' } },
            ],
            provider: 'mock',
            model: 'mock-1',
          };
        }
        return {
          text: 'Done inspecting',
          content: 'Done inspecting',
          toolCalls: [],
          provider: 'mock',
          model: 'mock-1',
        };
      },
    };
    let approveNext = true;
    const approvalQueue = {
      requestApproval: async () => ({ approved: approveNext, reason: approveNext ? undefined : 'Operator denied' }),
    };

    const svc = new LocalConnectorService({
      settingsStore: /** @type {any} */ (settingsStore),
      auditLog,
      llmRouter: /** @type {any} */ (llmRouter),
      approvalQueue: /** @type {any} */ (approvalQueue),
      readOnly: true,
    });
    await svc.start();
    await svc._beforeListTools();

    const runRes = await callTool(svc, 'connector_run_task', { task: 'Inspect connectors', maxSteps: 4 });
    assert.equal(runRes.res.isError, false, runRes.parsed.error);
    assert.equal(step, 2);

    approveNext = false;
    const deniedRes = await callTool(svc, 'connector_run_task', { task: 'Should be denied' });
    assert.equal(deniedRes.res.isError, true);
    assert.match(String(deniedRes.parsed.error), /Approval denied/i);

    const missingGet = await callTool(svc, 'connection_get', { id: 'does-not-exist' });
    assert.equal(missingGet.res.isError, true);

    await svc.getConnectionStore().upsert({
      id: 'ro-api',
      name: 'RO API',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'authorization_code',
          authorizeUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          clientId: 'cid',
        },
      },
    });

    const roPost = await callTool(svc, 'connection_call_api', {
      connectionId: 'ro-api',
      method: 'POST',
      path: '/echo',
      body: { a: 1 },
    });
    assert.equal(roPost.res.isError, true);

    const roMutGql = await callTool(svc, 'connection_graphql', {
      connectionId: 'ro-api',
      query: 'mutation { doThing }',
    });
    assert.equal(roMutGql.res.isError, true);

    const oauthStart = await callTool(svc, 'connection_oauth_start', { connectionId: 'ro-api' });
    assert.equal(oauthStart.res.isError, false, oauthStart.parsed.error);
    assert.ok(String(oauthStart.parsed.authorizeUrl).includes('/connector?connect=ro-api'));

    await svc.stop();
  });

  it('covers pagination modes, cross-origin rejection, webhook test, batch stopOnError, preset add, and error paths', async () => {
    const settingsStore = createSettingsStub();
    const auditLog = new AuditLog({ maxEntries: 100 });
    let approveAll = true;
    const approvalQueue = {
      requestApproval: async () => ({ approved: approveAll, reason: approveAll ? undefined : 'Denied' }),
    };

    const svc = new LocalConnectorService({
      settingsStore: /** @type {any} */ (settingsStore),
      auditLog,
      approvalQueue: /** @type {any} */ (approvalQueue),
      getBlockedLocalPorts: () => [8932, 8933],
      getDashboardUrl: () => 'http://127.0.0.1:8933',
    });
    await svc.start();

    // Add with preset hydration
    const presetAdded = await callTool(svc, 'connection_add', {
      id: 'gh-preset',
      name: 'GH Preset',
      presetId: 'github',
      baseUrl: `http://127.0.0.1:${port}`,
      requireApproval: 'off',
    });
    assert.equal(presetAdded.res.isError, false, presetAdded.parsed.error);
    await svc.getConnectionStore().setSecrets('gh-preset', { apiKey: 'test-gh-token-12345' });

    // link_header pagination (2 pages)
    const linkPaged = await callTool(svc, 'connection_paginate', {
      connectionId: 'gh-preset',
      path: '/link-items',
      nextMode: 'link_header',
      maxPages: 5,
    });
    assert.equal(linkPaged.res.isError, false, linkPaged.parsed.error);
    assert.equal(linkPaged.parsed.pageCount, 2, JSON.stringify(linkPaged.parsed));

    // link_header cross-origin rejection
    const linkEvil = await callTool(svc, 'connection_paginate', {
      connectionId: 'gh-preset',
      path: '/link-evil',
      nextMode: 'link_header',
      maxPages: 3,
    });
    assert.equal(linkEvil.res.isError, true);
    assert.match(String(linkEvil.parsed.error), /does not match connection origin/i);

    // json_next_url pagination (2 pages)
    const nextUrlPaged = await callTool(svc, 'connection_paginate', {
      connectionId: 'gh-preset',
      path: '/next-url-items',
      nextMode: 'json_next_url',
      nextUrlField: 'next',
      maxPages: 5,
    });
    assert.equal(nextUrlPaged.res.isError, false, nextUrlPaged.parsed.error);
    assert.equal(nextUrlPaged.parsed.pageCount, 2);

    // json_next_url cross-origin rejection
    const nextUrlEvil = await callTool(svc, 'connection_paginate', {
      connectionId: 'gh-preset',
      path: '/next-url-evil',
      nextMode: 'json_next_url',
      maxPages: 3,
    });
    assert.equal(nextUrlEvil.res.isError, true);

    // Webhook connection_test (valid & missing URL)
    await svc.getConnectionStore().upsert({
      id: 'wh-valid',
      name: 'WH Valid',
      kind: 'webhook',
      baseUrl: '',
    });
    const whTestMissing = await callTool(svc, 'connection_test', { id: 'wh-valid' });
    assert.equal(whTestMissing.parsed.ok, false);

    await svc.getConnectionStore().setSecrets('wh-valid', { webhookUrl: `http://127.0.0.1:${port}/hook` });
    const whTestOk = await callTool(svc, 'connection_test', { id: 'wh-valid' });
    assert.equal(whTestOk.parsed.ok, true);

    // Batch call with stopOnError, webhook rejection, and POST body
    const batchRes = await callTool(svc, 'connection_batch_call', {
      stopOnError: true,
      concurrency: 1,
      calls: [
        { connectionId: 'gh-preset', method: 'POST', path: '/echo', body: { ok: 1 } },
        { connectionId: 'wh-valid', method: 'GET', path: '/items' },
        { connectionId: 'gh-preset', method: 'GET', path: '/items' },
      ],
    });
    assert.equal(batchRes.res.isError, false, batchRes.parsed.error);
    assert.equal(batchRes.parsed.results[0].ok, true);
    assert.equal(batchRes.parsed.results[1].ok, false);

    // Non-OAuth connection_oauth_start error
    const nonOauthStart = await callTool(svc, 'connection_oauth_start', { connectionId: 'gh-preset' });
    assert.equal(nonOauthStart.res.isError, true);

    // Missing connection error paths
    assert.equal((await callTool(svc, 'connection_test', { id: 'no-such' })).res.isError, true);
    assert.equal((await callTool(svc, 'connection_toggle', { id: 'no-such', enabled: true })).res.isError, true);
    assert.equal((await callTool(svc, 'connection_update', { id: 'no-such', name: 'X' })).res.isError, true);
    assert.equal((await callTool(svc, 'connection_delete', { id: 'no-such' })).res.isError, true);

    // Approval denied on config mutation
    approveAll = false;
    const deniedUpdate = await callTool(svc, 'connection_update', { id: 'gh-preset', name: 'Blocked' });
    assert.equal(deniedUpdate.res.isError, true);
    assert.match(String(deniedUpdate.parsed.error), /Approval denied/i);

    await svc.stop();
  });

  it('covers createConnectorTaskAgentTools guard branches directly', async () => {
    const [toolNoLlm] = createConnectorTaskAgentTools({
      getLlmRouter: () => null,
      getReadOnly: () => false,
      getTaskAgentSettings: () => /** @type {any} */ ({ enabled: true, maxSteps: 5, timeoutMs: 5000 }),
      getToolsMap: () => new Map(),
      buildContext: () => ({}),
    });
    await assert.rejects(() => toolNoLlm.handler({ task: 'hello' }, {}), /LLM router is not configured/i);

    let step = 0;
    const [tool] = createConnectorTaskAgentTools({
      getLlmRouter: () =>
        /** @type {any} */ ({
          completeWithFallback: async () => {
            step += 1;
            if (step === 1) {
              return {
                text: '',
                toolCalls: [
                  { id: 't1', name: 'connections_list', arguments: {} },
                  { id: 't2', name: 'connection_get', arguments: { id: 'INVALID SLUG!!' } },
                  { id: 't3', name: 'connection_call_api', arguments: { connectionId: 'a', path: '/x' } },
                ],
                provider: 'mock',
                model: 'm',
              };
            }
            return { text: 'finished', content: 'finished', toolCalls: [], provider: 'mock', model: 'm' };
          },
        }),
      getReadOnly: () => false,
      getTaskAgentSettings: () => /** @type {any} */ ({ enabled: true, maxSteps: 5, timeoutMs: 5000 }),
      getDisabledTools: () => new Set(['connections_list']),
      getToolsMap: () =>
        new Map([
          [
            'connection_get',
            /** @type {any} */ ({
              name: 'connection_get',
              description: 'get',
              inputSchema: { type: 'object', properties: {} },
              zodSchema: {
                safeParse: () => ({ success: false, error: { issues: [{ path: ['id'], message: 'bad' }] } }),
              },
              handler: async () => ({}),
            }),
          ],
          [
            'connection_call_api',
            /** @type {any} */ ({
              name: 'connection_call_api',
              description: 'call',
              inputSchema: { type: 'object', properties: {} },
              handler: async (/** @type {any} */ _a, /** @type {any} */ c) => {
                const a = await c.requestApproval('connection_call_api', {}, { grantable: true });
                return { approved: a.approved };
              },
            }),
          ],
        ]),
      buildContext: () => ({ isLocalhost: true, requestApproval: async () => ({ approved: true }) }),
    });

    await assert.rejects(() => tool.handler({ task: '   ' }, {}), /task is required/i);
    await assert.rejects(() => tool.handler({ task: 'run' }, {}), /approval queue is required/i);

    const res = await tool.handler(
      { task: 'run workflow' },
      { requestApproval: async () => ({ approved: true }), reportProgress: () => {} }
    );
    assert.ok(JSON.stringify(res).includes('finished'));
  });

  it('covers policy edge cases, GraphQL Read-Only blocks, pagination caps, OAuth guards, and MCP App panel tools', async () => {
    const settingsStore = createSettingsStub();

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/big')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ nextCursor: 'c2', data: 'x'.repeat(2500) }));
        return;
      }
      if (req.url?.startsWith('/loop')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ nextCursor: 'same-cursor', items: [1] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

    let globalReadOnly = false;
    const svc = new LocalConnectorService({
      enabled: true,
      settingsStore: /** @type {any} */ (settingsStore),
      isGlobalReadOnly: () => globalReadOnly,
      getBlockedLocalPorts: () => [8931, 8932, 8933, 4430],
    });
    await svc.start();

    try {
      const store = svc.getConnectionStore();
      await store.upsert({
        id: 'edge-api',
        name: 'Edge API',
        kind: 'rest',
        baseUrl: `http://127.0.0.1:${port}`,
        allowPrivate: true,
        auth: { type: 'bearer' },
        readOnly: true,
        pathAllowlist: ['/ok/**', '/big*', '/loop*', '/graphql'],
        rateLimitPerMin: 2,
        requireApproval: 'writes',
        actions: [
          {
            id: 'need-param',
            name: 'Need Param',
            method: 'GET',
            pathTemplate: '/ok/{itemId}',
          },
        ],
      });
      await store.setSecrets('edge-api', { apiKey: 'edge-secret-value-123456' });

      await store.upsert({
        id: 'edge-disabled',
        name: 'Edge Disabled',
        kind: 'rest',
        baseUrl: `http://127.0.0.1:${port}`,
        allowPrivate: true,
        enabled: false,
      });

      await store.upsert({
        id: 'edge-wh',
        name: 'Edge Webhook',
        kind: 'webhook',
      });

      // Disabled connection rejected
      const disRes = await callTool(svc, 'connection_call_api', {
        connectionId: 'edge-disabled',
        method: 'GET',
        path: '/ok/1',
      });
      assert.equal(disRes.res.isError, true);

      // Webhook connection rejected on connection_call_api
      const whApiRes = await callTool(svc, 'connection_call_api', {
        connectionId: 'edge-wh',
        method: 'GET',
        path: '/ok/1',
      });
      assert.equal(whApiRes.res.isError, true);

      // Write outside pathAllowlist on a readOnly connection is rejected
      const allowRes = await callTool(svc, 'connection_call_api', {
        connectionId: 'edge-api',
        method: 'POST',
        path: '/forbidden',
        body: { x: 1 },
      });
      assert.equal(allowRes.res.isError, true);

      // Path traversal rejected
      const travRes = await callTool(svc, 'connection_call_api', {
        connectionId: 'edge-api',
        method: 'GET',
        path: '/../etc/passwd',
      });
      assert.equal(travRes.res.isError, true);

      // Write matching pathAllowlist bypasses connection readOnly & approval (consumes token 1 of 2)
      const allowOk = await callTool(svc, 'connection_call_api', {
        connectionId: 'edge-api',
        method: 'POST',
        path: '/ok/allowed',
        body: { x: 1 },
      });
      assert.equal(allowOk.res.isError, false);

      // Read-Only blocks write & GraphQL mutation & malformed GraphQL
      globalReadOnly = true;
      const roWrite = await callTool(svc, 'connection_call_api', {
        connectionId: 'edge-api',
        method: 'POST',
        path: '/ok/create',
        body: { a: 1 },
      });
      assert.equal(roWrite.res.isError, true);

      const roGqlMut = await callTool(svc, 'connection_graphql', {
        connectionId: 'edge-api',
        query: 'mutation { updateThing { id } }',
      });
      assert.equal(roGqlMut.res.isError, true);

      const badGql = await callTool(svc, 'connection_graphql', {
        connectionId: 'edge-api',
        query: 'not valid graphql {{{',
      });
      assert.equal(badGql.res.isError, true);
      globalReadOnly = false;

      // Saved action missing required path param & unknown actionId
      const missParam = await callTool(svc, 'connection_action_run', {
        connectionId: 'edge-api',
        actionId: 'need-param',
        params: {},
      });
      assert.equal(missParam.res.isError, true);

      const unkAction = await callTool(svc, 'connection_action_run', {
        connectionId: 'edge-api',
        actionId: 'does-not-exist',
      });
      assert.equal(unkAction.res.isError, true);

      // OAuth status & start on non-OAuth connection
      const nonOauthStatus = await callTool(svc, 'connection_oauth_status', { connectionId: 'edge-api' });
      assert.equal(nonOauthStatus.res.isError, false);
      const nonOauthStart = await callTool(svc, 'connection_oauth_start', { connectionId: 'edge-api' });
      assert.equal(nonOauthStart.res.isError, true);

      // Pagination maxTotalBytes truncation + repeating cursor guard
      const bigPag = await callTool(svc, 'connection_paginate', {
        connectionId: 'edge-api',
        path: '/big',
        nextMode: 'json_cursor',
        cursorField: 'nextCursor',
        cursorParam: 'cursor',
        maxPages: 5,
        maxTotalBytes: 2048,
      });
      assert.equal(bigPag.res.isError, false);
      assert.equal(/** @type {any} */ (bigPag.parsed)?.truncated, true);

      // Rate limit exceeded (rateLimitPerMin: 2)
      const rlRes = await callTool(svc, 'connection_call_api', {
        connectionId: 'edge-api',
        method: 'GET',
        path: '/ok/rate',
      });
      assert.equal(rlRes.res.isError, true);

      // MCP App panel tools return redacted state with zero secret leakage
      const panelOpen = await callTool(svc, 'connector_open_panel', { tab: 'safety' });
      assert.equal(panelOpen.res.isError, false);
      assert.equal(/** @type {any} */ (panelOpen.parsed)?.activeTab, 'safety');
      assert.equal(JSON.stringify(panelOpen).includes('edge-secret-value-123456'), false);

      const panelState = await callTool(svc, 'connector_app_get_state', {});
      assert.equal(panelState.res.isError, false);
      assert.equal(Array.isArray(/** @type {any} */ (panelState.parsed)?.connections), true);
      assert.equal(JSON.stringify(panelState).includes('edge-secret-value-123456'), false);
    } finally {
      await svc.stop();
      await new Promise((r) => server.close(r));
    }
  });
});

// Merged from tests/local-connector/tools-branches.test.js
{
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
            { connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } },
            { isLocalhost: true }
          ),
        /approval queue is unavailable/i
      );

      // Denied approval
      await assert.rejects(
        () =>
          reqTool.handler(
            { connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } },
            { isLocalhost: true, requestApproval: async () => ({ approved: false, reason: 'nope' }) }
          ),
        /Approval denied.*nope/
      );

      // Connection disabled during approval wait
      const hDis = makeConnectorHarness({ connections: [writeConn], disableOnGetCount: 2 });
      await assert.rejects(
        () =>
          /** @type {any} */ (hDis.byName.get('connection_call_api')).handler(
            { connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } },
            { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
          ),
        /disabled or removed while awaiting approval/i
      );

      // Approved write + second call hits rate limit
      const okRes = await reqTool.handler(
        { connectionId: 'api', method: 'POST', path: '/items', body: { a: 1 } },
        { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
      );
      assert.equal(okRes.status, 200);
      await assert.rejects(
        () =>
          reqTool.handler(
            { connectionId: 'api', method: 'POST', path: '/items', body: { a: 2 } },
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
        () => pagTool.handler({ connectionId: 'missing', path: '/items' }, { isLocalhost: true }),
        /not found/i
      );
      await assert.rejects(
        () => pagTool.handler({ connectionId: 'hook', path: '/items' }, { isLocalhost: true }),
        /not an API connection/i
      );

      const resCursor = await pagTool.handler(
        {
          connectionId: 'gh',
          path: '/items',
          nextMode: 'json_cursor',
          cursorField: 'meta.next_cursor',
          cursorParam: 'cursor',
          maxPages: 3,
        },
        { isLocalhost: true }
      );
      assert.equal(resCursor.pageCount, 2);

      mode = 'link_ok';
      callIdx = 0;
      const resLink = await pagTool.handler(
        { connectionId: 'gh', path: '/items', nextMode: 'link_header', maxPages: 3 },
        { isLocalhost: true }
      );
      assert.equal(resLink.pageCount, 2);

      mode = 'link_bad_origin';
      await assert.rejects(
        () =>
          pagTool.handler(
            { connectionId: 'gh', path: '/items', nextMode: 'link_header', maxPages: 3 },
            { isLocalhost: true }
          ),
        /does not match connection origin/i
      );

      mode = 'next_url_ok';
      callIdx = 0;
      const resNextUrl = await pagTool.handler(
        { connectionId: 'gh', path: '/items', nextMode: 'json_next_url', maxPages: 3 },
        { isLocalhost: true }
      );
      assert.equal(resNextUrl.pageCount, 2);

      mode = 'next_url_bad_origin';
      await assert.rejects(
        () =>
          pagTool.handler(
            { connectionId: 'gh', path: '/items', nextMode: 'json_next_url', maxPages: 3 },
            { isLocalhost: true }
          ),
        /does not match connection origin/i
      );

      mode = 'exceeded';
      const resCap = await pagTool.handler(
        { connectionId: 'gh', path: '/items', maxTotalBytes: 2048 },
        { isLocalhost: true }
      );
      assert.equal(resCap.truncated, true);

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => pagTool.handler({ connectionId: 'gh', path: '/items' }, { isLocalhost: true, signal: ac.signal }),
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
        { isLocalhost: true }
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
        { isLocalhost: true }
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
        { isLocalhost: true }
      );
      assert.equal(stopBatch.completed, 1);

      // connection_webhook_send (non-webhook error, raw, template)
      const hookTool = /** @type {any} */ (h.byName.get('connection_webhook_send'));
      await assert.rejects(() => hookTool.handler({ connectionId: 'missing' }, { isLocalhost: true }), /not found/i);
      await assert.rejects(
        () => hookTool.handler({ connectionId: 'api' }, { isLocalhost: true }),
        /not a webhook connection/i
      );
      const whRes = await hookTool.handler(
        { connectionId: 'hook', mode: 'template', event: 'job_completed', title: 'Done', summary: 'All set' },
        { isLocalhost: true }
      );
      assert.equal(whRes.ok, true);

      // connection_action_list & connection_action_run
      const listAct = await /** @type {any} */ (h.byName.get('connection_action_list')).handler(
        { connectionId: 'api' },
        { isLocalhost: true }
      );
      assert.equal(listAct.count, 2);

      const runAct = /** @type {any} */ (h.byName.get('connection_action_run'));
      await assert.rejects(
        () => runAct.handler({ connectionId: 'hook', actionId: 'get-item' }, { isLocalhost: true }),
        /not an API/i
      );
      await assert.rejects(
        () => runAct.handler({ connectionId: 'api', actionId: 'nope' }, { isLocalhost: true }),
        /not found/i
      );
      const actGet = await runAct.handler(
        { connectionId: 'api', actionId: 'get-item', params: { id: 7 }, query: { full: true } },
        { isLocalhost: true }
      );
      assert.equal(actGet.status, 200);
      const actPostRaw = await runAct.handler(
        { connectionId: 'api', actionId: 'create-item', body: 'hello' },
        { isLocalhost: true }
      );
      assert.equal(actPostRaw.status, 200);
      const actPostJson = await runAct.handler(
        { connectionId: 'api', actionId: 'create-item', body: { a: 1 } },
        { isLocalhost: true }
      );
      assert.equal(actPostJson.status, 200);

      // connection_oauth_status & connection_oauth_start
      const oauthStatus = /** @type {any} */ (h.byName.get('connection_oauth_status'));
      const stOAuth = await oauthStatus.handler({ connectionId: 'oauth-api' }, { isLocalhost: true });
      assert.equal(stOAuth.connected, true);
      assert.equal(stOAuth.expired, true);
      const stNone = await oauthStatus.handler({ connectionId: 'api' }, { isLocalhost: true });
      assert.equal(stNone.connected, false);

      const oauthStart = /** @type {any} */ (h.byName.get('connection_oauth_start'));
      await assert.rejects(
        () => oauthStart.handler({ connectionId: 'api' }, { isLocalhost: true }),
        /does not use OAuth 2.0/i
      );
      const started = await oauthStart.handler({ connectionId: 'oauth-api' }, { isLocalhost: true });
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
            { connectionId: 'pub-api', method: 'POST', path: '/items' },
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
}
