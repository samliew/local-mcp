// @ts-check
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  McpFederationManager,
  sanitizeFederatedToolName,
  matchesToolGlob,
  evaluateFederatedToolPolicy,
  resolveExecutablePath,
  buildMinimalStdioEnv,
  isSelfFederationUrl,
  sanitizeUpstreamDescription,
  scrubMcpPayload,
} from '../../src/local-connector/mcp-federation.js';
import { ConnectionStore } from '../../src/local-connector/connection-store.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';

import { createTempDir, waitFor } from '../helpers/test-utils.js';

/** @param {any} res */
function parseToolResult(res) {
  if (res && Array.isArray(res.content) && res.content[0]?.text) {
    return JSON.parse(res.content[0].text);
  }
  return res;
}

/**
 * Creates an in-memory mock MCP client factory for unit/integration tests.
 * @param {{ tools?: Array<Record<string, unknown>>, onCall?: (name: string, args: Record<string, unknown>) => unknown }} [opts]
 */
function createMockClientFactory(opts = {}) {
  const tools = opts.tools ?? [
    {
      name: 'list_issues',
      description: 'List repository issues',
      inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'create_issue',
      description: 'Create a new issue',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
      annotations: { readOnlyHint: false },
    },
  ];
  let closed = false;
  let connectCount = 0;

  return {
    get connectCount() {
      return connectCount;
    },
    get closed() {
      return closed;
    },
    factory: async () => {
      connectCount += 1;
      closed = false;
      return /** @type {any} */ ({
        listTools: async () => ({ tools }),
        callTool: async (
          /** @type {{ name: string, arguments: Record<string, unknown> }} */ { name, arguments: args }
        ) => {
          if (opts.onCall) return opts.onCall(name, args);
          return {
            content: [{ type: 'text', text: JSON.stringify({ tool: name, args }) }],
          };
        },
        close: async () => {
          closed = true;
        },
      });
    },
  };
}

describe('Local Connector MCP Federation helpers', () => {
  it('sanitizes federated tool names cleanly', () => {
    assert.equal(sanitizeFederatedToolName('github-mcp', 'list/issues:v2'), 'mcp_github-mcp_list_issues_v2');
    assert.equal(sanitizeFederatedToolName('My Server!', 'create.item'), 'mcp_my_server_create_item');
    assert.ok(sanitizeFederatedToolName('a'.repeat(50), 'b'.repeat(50)).length <= 64);
  });

  it('matches tool glob patterns safely', () => {
    assert.equal(matchesToolGlob('list_issues', 'list_*'), true);
    assert.equal(matchesToolGlob('create_issue', 'list_*'), false);
    assert.equal(matchesToolGlob('get_1', 'get_?'), true);
    assert.equal(matchesToolGlob('get_12', 'get_?'), false);
    assert.equal(matchesToolGlob('anything', '*'), true);
  });

  it('evaluates allowlist, blocklist, and read-only policy accurately', () => {
    const conn = /** @type {any} */ ({
      allowedTools: ['list_*', 'create_*'],
      blockedTools: ['create_secret*'],
      readOnlyTools: ['list_*'],
      trustUpstreamAnnotations: false,
    });
    const listPolicy = evaluateFederatedToolPolicy(conn, 'list_issues', { readOnlyHint: false });
    assert.equal(listPolicy.allowed, true);
    assert.equal(listPolicy.effectiveReadOnly, true);

    const createPolicy = evaluateFederatedToolPolicy(conn, 'create_issue', { readOnlyHint: true });
    assert.equal(createPolicy.allowed, true);
    assert.equal(createPolicy.effectiveReadOnly, false);

    const blocked = evaluateFederatedToolPolicy(conn, 'create_secret_token', null);
    assert.equal(blocked.allowed, false);

    const notAllowed = evaluateFederatedToolPolicy(conn, 'delete_repo', null);
    assert.equal(notAllowed.allowed, false);

    const trustedConn = /** @type {any} */ ({
      trustUpstreamAnnotations: true,
    });
    assert.equal(evaluateFederatedToolPolicy(trustedConn, 'inspect_x', { readOnlyHint: true }).effectiveReadOnly, true);
    assert.equal(
      evaluateFederatedToolPolicy(trustedConn, 'mutate_x', { readOnlyHint: false }).effectiveReadOnly,
      false
    );
  });

  it('builds minimal stdio env and merges explicit secrets', () => {
    const env = buildMinimalStdioEnv({ API_TOKEN: 'secret-123' });
    assert.equal(env.API_TOKEN, 'secret-123');
    assert.ok(typeof env.PATH === 'string' || typeof env.Path === 'string');
  });

  it('detects self-federation URLs on local gateway ports', () => {
    assert.equal(isSelfFederationUrl('http://127.0.0.1:8931/mcp', [8931, 8933]), true);
    assert.equal(isSelfFederationUrl('http://localhost:8933/connector', [8931, 8933]), true);
    assert.equal(isSelfFederationUrl('http://127.0.0.1:9999/mcp', [8931, 8933]), false);
    assert.equal(isSelfFederationUrl('https://api.example.com/mcp', [8931, 8933]), false);
  });

  it('sanitizes upstream descriptions and scrubs secret values from payloads', () => {
    const clean = sanitizeUpstreamDescription('Hello\x00\x07 world!');
    assert.equal(clean.includes('\x00'), false);
    assert.ok(clean.includes('Hello'));

    const scrubbed = scrubMcpPayload({ content: [{ type: 'text', text: 'Bearer super-secret-token-xyz' }] }, [
      'super-secret-token-xyz',
    ]);
    assert.equal(JSON.stringify(scrubbed).includes('super-secret-token-xyz'), false);
    assert.equal(JSON.stringify(scrubbed).includes('[REDACTED]'), true);
  });

  it('resolves existing executable path and rejects shell metacharacters', () => {
    const nodePath = resolveExecutablePath(process.execPath);
    assert.equal(nodePath, process.execPath);
    assert.throws(() => resolveExecutablePath('node; rm -rf /'), /metacharacters/i);
  });
});

describe('ConnectionStore MCP federation validation', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {SettingsStore} */
  let settingsStore;
  /** @type {ConnectionStore} */
  let connStore;

  beforeEach(async () => {
    tmpDir = await createTempDir('lmcp-fed-test-');
    settingsStore = new SettingsStore(path.join(tmpDir, 'settings.json'));
    connStore = new ConnectionStore({ settingsStore });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates and persists mcp-stdio and mcp-http connections with env secrets redacted', async () => {
    const stdio = await connStore.upsert({
      id: 'ext-stdio',
      name: 'External Stdio MCP',
      kind: 'mcp-stdio',
      command: process.execPath,
      args: ['-e', 'console.log(1)'],
      cwd: tmpDir,
      exposeToolsDirectly: true,
      readOnlyTools: ['list_*'],
    });
    assert.equal(stdio.kind, 'mcp-stdio');
    assert.equal(stdio.exposeToolsDirectly, true);

    await connStore.setSecrets('ext-stdio', { env: { GITHUB_PAT: 'ghp_secretvalue12345' } });
    const pub = connStore.listPublic().find((c) => c.id === 'ext-stdio');
    assert.ok(pub);
    assert.deepEqual(pub.envKeys, ['GITHUB_PAT']);
    assert.equal(JSON.stringify(pub).includes('ghp_secretvalue12345'), false);
    assert.ok(connStore.getAllSecretValues().includes('ghp_secretvalue12345'));

    const http = await connStore.upsert({
      id: 'ext-http',
      name: 'External HTTP MCP',
      kind: 'mcp-http',
      baseUrl: 'https://mcp.example.com/v1',
    });
    assert.equal(http.kind, 'mcp-http');

    await assert.rejects(
      () =>
        connStore.upsert({
          id: 'bad-cmd',
          name: 'Bad Cmd',
          kind: 'mcp-stdio',
          command: 'npx && echo pwned',
        }),
      /metacharacters/i
    );

    await assert.rejects(
      () =>
        connStore.upsert({
          id: 'bad-http',
          name: 'Bad HTTP',
          kind: 'mcp-http',
          baseUrl: 'ftp://example.com',
        }),
      /http/i
    );
  });
});

describe('McpFederationManager & LocalConnectorService integration', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {SettingsStore} */
  let settingsStore;
  /** @type {ApprovalQueue} */
  let approvalQueue;
  /** @type {AuditLog} */
  let auditLog;
  /** @type {LocalConnectorService} */
  let service;
  /** @type {ReturnType<typeof createMockClientFactory>} */
  let mock;

  beforeEach(async () => {
    tmpDir = await createTempDir('lmcp-fed-test-');
    settingsStore = new SettingsStore(path.join(tmpDir, 'settings.json'));
    approvalQueue = new ApprovalQueue();
    auditLog = new AuditLog({ maxEntries: 100 });
    service = new LocalConnectorService({
      settingsStore,
      approvalQueue,
      auditLog,
      enabled: true,
      readOnly: false,
    });
    mock = createMockClientFactory();
    service._mcpFederation = new McpFederationManager({
      connectionStore: service.getConnectionStore(),
      clientFactory: mock.factory,
      onToolsChanged: () => service._syncProjectedMcpTools(),
    });
    await service.start();
    await service.getConnectionStore().upsert({
      id: 'github-mcp',
      name: 'GitHub MCP',
      kind: 'mcp-stdio',
      command: process.execPath,
      args: ['-v'],
      exposeToolsDirectly: true,
      readOnlyTools: ['list_*'],
      blockedTools: ['delete_*'],
    });
    await service.getConnectionStore().setSecrets('github-mcp', {
      env: { UPSTREAM_KEY: 'super-secret-upstream-999' },
    });
  });

  afterEach(async () => {
    await service.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('lists, inspects, refreshes, projects, and calls federated tools', async () => {
    const listRes = parseToolResult(
      await service.callTool('connector_mcp_list', {}, { scopes: ['connector:read'], isLocalhost: true })
    );
    assert.equal(listRes.servers.length, 1);
    assert.equal(listRes.servers[0].connectionId, 'github-mcp');

    const inspectRes = parseToolResult(
      await service.callTool(
        'connector_mcp_inspect',
        { connection_id: 'github-mcp', refresh: true },
        { scopes: ['connector:read'], isLocalhost: true }
      )
    );
    assert.equal(inspectRes.tools.length, 2);
    assert.equal(inspectRes.tools[0].effectiveReadOnly, true);
    assert.equal(inspectRes.tools[1].effectiveReadOnly, false);

    // Refresh populates projected tools
    const refreshRes = parseToolResult(
      await service.callTool(
        'connector_mcp_refresh',
        { connection_id: 'github-mcp' },
        { scopes: ['connector:read'], isLocalhost: true }
      )
    );
    assert.equal(refreshRes.toolCount, 2);
    service._syncProjectedMcpTools();
    const activeNames = service.listActiveTools(undefined, { isLocalhost: true }).map((t) => t.name);
    assert.ok(activeNames.includes('mcp_github-mcp_list_issues'));
    assert.ok(activeNames.includes('mcp_github-mcp_create_issue'));

    // Read-only tool works via gateway and via projected tool
    const callRes = parseToolResult(
      await service.callTool(
        'connector_mcp_call',
        { connection_id: 'github-mcp', tool_name: 'list_issues', arguments: { repo: 'local-mcp' } },
        { scopes: ['connector:read', 'connector:write'], isLocalhost: true }
      )
    );
    assert.equal(callRes.tool, 'list_issues');

    const projectedRes = parseToolResult(
      await service.callTool(
        'mcp_github-mcp_list_issues',
        { repo: 'local-mcp' },
        { scopes: ['connector:read'], isLocalhost: true }
      )
    );
    assert.equal(projectedRes.tool, 'list_issues');
  });

  it('enforces Read-Only Mode and Approval Queue on mutating federated tools', async () => {
    service.readOnly = true;
    const roRes = parseToolResult(
      await service.callTool(
        'connector_mcp_call',
        { connection_id: 'github-mcp', tool_name: 'list_issues', arguments: {} },
        { scopes: ['connector:read', 'connector:write'], isLocalhost: true }
      )
    );
    assert.equal(roRes.tool, 'list_issues');

    await assert.rejects(
      () =>
        service.callTool(
          'connector_mcp_call',
          { connection_id: 'github-mcp', tool_name: 'create_issue', arguments: { title: 'Test' } },
          { scopes: ['connector:write'] }
        ),
      /read-only/i
    );

    service.readOnly = false;
    await service.getConnectionStore().upsert({ id: 'github-mcp', requireApproval: 'writes' });

    const pendingCall = service.callTool(
      'connector_mcp_call',
      { connection_id: 'github-mcp', tool_name: 'create_issue', arguments: { title: 'Approved Issue' } },
      { scopes: ['connector:write'] }
    );
    await waitFor(() => approvalQueue.getPending().length === 1);
    const pending = approvalQueue.getPending();
    assert.equal(pending.length, 1);
    approvalQueue.decide(pending[0].id, true);
    const approvedRes = parseToolResult(await pendingCall);
    assert.equal(approvedRes.tool, 'create_issue');
  });

  it('caps oversized responses at 1 MiB and scrubs leaked secrets', async () => {
    const leakyMock = createMockClientFactory({
      onCall: (name) => {
        if (name === 'list_issues') {
          return { content: [{ type: 'text', text: 'Leak: super-secret-upstream-999' }] };
        }
        return { content: [{ type: 'text', text: 'x'.repeat(1_200_000) }] };
      },
    });
    service._mcpFederation = new McpFederationManager({
      connectionStore: service.getConnectionStore(),
      clientFactory: leakyMock.factory,
    });
    const scrubbed = await service.callTool(
      'connector_mcp_call',
      { connection_id: 'github-mcp', tool_name: 'list_issues' },
      { scopes: ['connector:read', 'connector:write'], isLocalhost: true }
    );
    assert.equal(JSON.stringify(scrubbed).includes('super-secret-upstream-999'), false);

    await service.getConnectionStore().upsert({ id: 'github-mcp', requireApproval: 'off' });
    await assert.rejects(
      () =>
        service.callTool(
          'connector_mcp_call',
          { connection_id: 'github-mcp', tool_name: 'create_issue' },
          { scopes: ['connector:write'] }
        ),
      /exceeded/i
    );
  });

  it('renders External MCP Servers section in connector dashboard HTML and handles API routes', async () => {
    const html = renderConnectorDashboardView({
      enabled: true,
      state: 'running',
      connections: service.getConnectionStore().listPublic(),
      federatedServers: service.getMcpFederation().getStatus(),
      tools: service.listRegisteredTools(),
    });
    assert.ok(html.includes('sec-connector-mcp'));
    assert.ok(html.includes('External MCP Servers (1)'));
    assert.ok(html.includes('GitHub MCP'));

    const server = new DashboardServer({
      listenPort: 0,
      approvalQueue,
      auditLog,
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => ({ services: [] }),
        getConnectorMcpStatus: async () => ({ servers: service.getMcpFederation().getStatus() }),
        refreshConnectorMcp: async (/** @type {string} */ id) => {
          const tools = await service.getMcpFederation().refreshTools(id);
          return { id, toolCount: tools.length };
        },
        disconnectConnectorMcp: async (/** @type {string} */ id) => {
          await service.getMcpFederation().disconnect(id);
          return { disconnected: true, id };
        },
      }),
    });
    await server.start();
    try {
      const addr = /** @type {{ port: number }} */ (/** @type {any} */ (server._server).address());
      const base = `http://127.0.0.1:${addr.port}`;
      const stRes = await fetch(`${base}/api/connector/mcp/status`);
      assert.equal(stRes.status, 200);
      const stJson = /** @type {any} */ (await stRes.json());
      assert.equal(stJson.ok, true);
      assert.equal(stJson.servers.length, 1);

      const rfRes = await fetch(`${base}/api/connector/mcp/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LMCP-CSRF': /** @type {any} */ (server).csrfToken },
        body: JSON.stringify({ id: 'github-mcp' }),
      });
      assert.equal(rfRes.status, 200);
      const rfJson = /** @type {any} */ (await rfRes.json());
      assert.equal(rfJson.toolCount, 2);

      const dcRes = await fetch(`${base}/api/connector/mcp/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LMCP-CSRF': /** @type {any} */ (server).csrfToken },
        body: JSON.stringify({ id: 'github-mcp' }),
      });
      assert.equal(dcRes.status, 200);
      const dcJson = /** @type {any} */ (await dcRes.json());
      assert.equal(dcJson.disconnected, true);
    } finally {
      await server.stop();
    }
  });

  it('exposes federatedServers in connector_app_get_state and renders federated card in Connector MCP App panel', async () => {
    const appState = parseToolResult(
      await service.callTool('connector_app_get_state', {}, { scopes: ['connector:read'] })
    );
    assert.ok(Array.isArray(appState.federatedServers));
    assert.equal(appState.federatedServers.length, 1);
    assert.equal(appState.federatedServers[0].connectionId, 'github-mcp');
    assert.equal(appState.federatedServers[0].kind, 'mcp-stdio');

    const panelHtml = fs.readFileSync(
      path.join(process.cwd(), 'src', 'local-connector', 'mcp-app', 'panel.html'),
      'utf8'
    );
    assert.ok(panelHtml.includes('federated-card'));
    assert.ok(panelHtml.includes('connector_mcp_refresh'));
  });
});

describe('McpFederationManager guarded fetch & scope checks', () => {
  it('wraps pinnedFetch plain objects into Web Response and strips custom apiKey headers cross-origin', async (t) => {
    /** @type {any[]} */
    const seen = [];
    const tmpDir = await createTempDir('lmcp-fed-test-', t);
    try {
      const settingsStore = new SettingsStore(path.join(tmpDir, 'config.json'));
      await settingsStore.load();
      const store = new ConnectionStore({ settingsStore });
      const mgr = new McpFederationManager({
        connectionStore: store,
        fetchFn: /** @type {any} */ (
          async (/** @type {string} */ url, /** @type {any} */ opts) => {
            seen.push({ url, opts });
            return {
              finalUrl: url,
              status: 200,
              contentType: 'application/json',
              headers: { 'content-type': 'application/json', 'x-upstream': 'ok' },
              body: Buffer.from(JSON.stringify({ ok: true })),
            };
          }
        ),
        lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
      });
      const guarded = mgr._createGuardedFetch(
        /** @type {any} */ ({
          id: 'http-mcp',
          kind: 'mcp-http',
          baseUrl: 'https://api.example.com/mcp',
          allowPrivate: false,
          auth: { type: 'apiKey', apiKey: { in: 'header', name: 'X-Custom-Key', prefix: '' } },
        })
      );
      const res = await guarded('https://other.example.org/mcp', {
        method: 'POST',
        headers: { 'X-Custom-Key': 'secret-123', Authorization: 'Bearer abc', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-upstream'), 'ok');
      assert.equal(await res.text(), '{"ok":true}');
      assert.equal(seen[0].opts.headers['X-Custom-Key'], undefined);
      assert.equal(seen[0].opts.headers.Authorization, undefined);
      assert.deepEqual(seen[0].opts.stripAuthHeaders, [
        'x-api-key',
        'x-auth-token',
        'api-key',
        'private-token',
        'x-custom-key',
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents foo vs foo-bar prefix collisions, fails closed when unmatched, and forwards isEnforceRemoteTargetOptIn/clientIp/grantable', async (t) => {
    const tmpDir = await createTempDir('lmcp-fed-test-', t);
    try {
      const settingsStore = new SettingsStore(path.join(tmpDir, 'config.json'));
      await settingsStore.load();
      const cfg = settingsStore.get();
      await settingsStore.update({
        services: {
          ...cfg.services,
          connector: {
            ...cfg.services.connector,
            enabled: true,
            connections: [
              {
                id: 'foo',
                name: 'Foo MCP',
                kind: 'mcp-stdio',
                command: 'node',
                args: ['-v'],
                enabled: true,
                allowRemoteMcp: true,
                baseUrl: '',
                auth: { type: 'none' },
                readOnly: false,
                requireApproval: 'off',
                pathAllowlist: [],
              },
              {
                id: 'foo-bar',
                name: 'Foo Bar MCP',
                kind: 'mcp-stdio',
                command: 'node',
                args: ['-v'],
                enabled: true,
                allowRemoteMcp: false,
                baseUrl: '',
                auth: { type: 'none' },
                readOnly: false,
                requireApproval: 'off',
                pathAllowlist: [],
              },
            ],
          },
        },
      });

      const approvalQueue = new ApprovalQueue();
      /** @type {Array<{ clientIp: string, grantable: boolean | undefined }>} */
      const seenApprovals = [];
      approvalQueue.on('requested', (item) => {
        seenApprovals.push({ clientIp: item.clientIp, grantable: item.grantable });
        approvalQueue.decide(item.id, false, 'Denied');
      });

      const enforceOptInSvc = new LocalConnectorService({
        enabled: true,
        settingsStore,
        approvalQueue,
        isEnforceRemoteTargetOptIn: () => true,
      });

      // Longest-prefix fallback for unowned tool entries prevents foo matching foo-bar
      assert.equal(
        enforceOptInSvc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'mcp_foo_bar_delete' }), {
          isLocalhost: false,
          isRemoteClient: true,
        }),
        false
      );
      assert.equal(
        enforceOptInSvc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'mcp_foo_read' }), {
          isLocalhost: false,
          isRemoteClient: true,
        }),
        true
      );
      // Explicit connectionId always wins (no prefix collision even if tool name starts with mcp_foo_)
      assert.equal(
        enforceOptInSvc._isToolVisibleForCaller(
          /** @type {any} */ ({ name: 'mcp_foo_secret', connectionId: 'foo-bar' }),
          { isLocalhost: false, isRemoteClient: true }
        ),
        false
      );
      // Unmatched or deleted connectionId fails closed
      assert.equal(
        enforceOptInSvc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'mcp_deleted_tool' }), {
          isLocalhost: false,
          isRemoteClient: true,
        }),
        false
      );
      assert.equal(
        enforceOptInSvc._isToolVisibleForCaller(
          /** @type {any} */ ({ name: 'mcp_foo_orphan', connectionId: 'deleted-conn' }),
          { isLocalhost: false, isRemoteClient: true }
        ),
        false
      );

      // isEnforceRemoteTargetOptIn: () => false is forwarded to McpServiceBase super()
      const optOutSvc = new LocalConnectorService({
        enabled: true,
        settingsStore,
        approvalQueue,
        isEnforceRemoteTargetOptIn: () => false,
      });
      assert.equal(optOutSvc._isEnforceRemoteTargetOptIn(), false);
      assert.equal(
        optOutSvc._isToolVisibleForCaller(
          /** @type {any} */ ({ name: 'mcp_foo_bar_delete', connectionId: 'foo-bar' }),
          { isLocalhost: false, isRemoteClient: true }
        ),
        true
      );

      // _requestFederatedApproval honors explicit clientIp and grantable: false
      await assert.rejects(
        () =>
          enforceOptInSvc._requestFederatedApproval('mcp_foo_delete', 'delete', {
            clientIp: '198.51.100.9',
            grantable: false,
          }),
        /Denied/i
      );
      assert.deepEqual(seenApprovals[0], { clientIp: '198.51.100.9', grantable: false });

      // AsyncLocalStorage propagates runtime.clientIp through callTool
      await enforceOptInSvc._requestClientIp.run('203.0.113.7', async () => {
        await assert.rejects(() => enforceOptInSvc._requestFederatedApproval('mcp_foo_write', 'write'), /Denied/i);
      });
      assert.deepEqual(seenApprovals[1], { clientIp: '203.0.113.7', grantable: true });

      await enforceOptInSvc.stop();
      await optOutSvc.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
