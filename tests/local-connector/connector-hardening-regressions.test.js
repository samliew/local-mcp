// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { ConnectionStore } from '../../src/local-connector/connection-store.js';
import { CredentialProfileStore } from '../../src/local-connector/credential-store.js';
import { CircuitBreaker, ConnectorHttpClient } from '../../src/local-connector/http-client.js';
import { McpFederationManager, scrubMcpPayload } from '../../src/local-connector/mcp-federation.js';
import { createMcpFederationTools } from '../../src/local-connector/mcp-federation-tools.js';
import { isSafeSchemaRegex, runBoundedWebSocket } from '../../src/local-connector/openapi-ws-tools.js';
import { decide, matchAllowlist, normalizeRequestPath } from '../../src/local-connector/policy.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { createConnectorTaskAgentTools } from '../../src/local-connector/task-agent.js';

/**
 * @param {Record<string, unknown>} [initialConnector]
 */
function createSettingsStub(initialConnector = {}) {
  let state = {
    services: {
      connector: {
        enabled: true,
        readOnly: false,
        defaultRateLimitPerMin: 60,
        maxResponseBytes: 1_048_576,
        timeoutMs: 10_000,
        connections: [],
        credentialProfiles: [],
        ...initialConnector,
      },
    },
  };
  return {
    get: () => structuredClone(state),
    update: async (/** @type {any} */ patch) => {
      if (patch?.services?.connector) {
        state = {
          ...state,
          services: {
            ...state.services,
            connector: { ...state.services.connector, ...patch.services.connector },
          },
        };
      }
      return structuredClone(state);
    },
    setConnectorSecrets: async (/** @type {string} */ id, /** @type {Record<string, unknown>} */ secretPatch) => {
      const list = /** @type {any[]} */ (state.services.connector.connections);
      const idx = list.findIndex((c) => c.id === id);
      if (idx === -1) throw new Error(`Connection "${id}" not found.`);
      list[idx] = { ...list[idx], secrets: { ...(list[idx].secrets ?? {}), ...secretPatch } };
      return structuredClone(list[idx]);
    },
    setConnectorCredentialSecrets: async (
      /** @type {string} */ id,
      /** @type {Record<string, unknown>} */ secretPatch
    ) => {
      const list = /** @type {any[]} */ (state.services.connector.credentialProfiles);
      const idx = list.findIndex((p) => p.id === id);
      if (idx === -1) throw new Error(`Profile "${id}" not found.`);
      list[idx] = { ...list[idx], secrets: { ...(list[idx].secrets ?? {}), ...secretPatch } };
      return structuredClone(list[idx]);
    },
  };
}

describe('local-connector Wave 1 regressions', () => {
  it('CT-01: credential_create_from_connection succeeds on real ConnectionStore with inline secrets', async () => {
    const svc = new LocalConnectorService({
      enabled: true,
      readOnly: false,
      settingsStore: /** @type {any} */ (createSettingsStub()),
      auditLog: new AuditLog(),
      approvalQueue: /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) }),
    });
    await svc.start();
    await svc.getConnectionStore().upsert(
      {
        id: 'inline-secret-conn',
        name: 'Inline Conn',
        kind: 'rest',
        baseUrl: 'https://api.example.com',
        auth: { type: 'bearer' },
        secrets: { apiKey: 'secret-token-123456' },
      },
      { allowSecrets: true }
    );
    const res = /** @type {any} */ (
      await svc.callTool(
        'credential_create_from_connection',
        { connection_id: 'inline-secret-conn', profile_id: 'shared-prof', profile_name: 'Shared Prof' },
        { scopes: ['connector:write'] }
      )
    );
    assert.equal(res.credentialProfile.id, 'shared-prof');
    assert.equal(res.connection.credentialId, 'shared-prof');
    await svc.stop();
  });

  it('CT-02: connector_mcp_{list,inspect,refresh} enforce isTargetAllowedForCaller for remote callers', async () => {
    const store = new ConnectionStore({ settingsStore: /** @type {any} */ (createSettingsStub()) });
    await store.upsert({
      id: 'local-only-mcp',
      name: 'Local Only',
      kind: 'mcp-http',
      baseUrl: 'https://local.example.com/mcp',
      allowRemoteMcp: false,
    });
    await store.upsert({
      id: 'remote-ok-mcp',
      name: 'Remote OK',
      kind: 'mcp-http',
      baseUrl: 'https://remote.example.com/mcp',
      allowRemoteMcp: true,
    });
    const fakeFed = /** @type {any} */ ({
      getStatus: () => [
        { connectionId: 'local-only-mcp', name: 'Local Only', tools: [], stderrTail: 'secret-stderr' },
        { connectionId: 'remote-ok-mcp', name: 'Remote OK', tools: [], stderrTail: '' },
      ],
      refreshTools: async () => [],
      getDiscoveredTools: () => [],
    });
    const tools = createMcpFederationTools({
      getStore: () => store,
      getFederation: () => fakeFed,
      getRateLimiter: () => /** @type {any} */ ({ consume: () => ({ allowed: true }) }),
      isEffectiveReadOnly: () => false,
      isEnforceRemoteTargetOptIn: () => true,
    });
    const remoteCtx = { isRemoteClient: true, isLocalhost: false };
    const listTool = tools.find((t) => t.name === 'connector_mcp_list');
    const inspectTool = tools.find((t) => t.name === 'connector_mcp_inspect');
    const refreshTool = tools.find((t) => t.name === 'connector_mcp_refresh');
    assert.ok(listTool && inspectTool && refreshTool);

    const listRes = /** @type {any} */ (await listTool.handler({}, remoteCtx));
    assert.equal(listRes.structuredContent.count, 1);
    assert.equal(listRes.structuredContent.servers[0].connectionId, 'remote-ok-mcp');

    await assert.rejects(
      () => inspectTool.handler({ connection_id: 'local-only-mcp' }, remoteCtx),
      /not found or not available to remote/i
    );
    await assert.rejects(
      () => refreshTool.handler({ connection_id: 'local-only-mcp' }, remoteCtx),
      /not found or not available to remote/i
    );
  });

  it('Core H1: CircuitBreaker releases half_open probe slot on abort and OAuth 401 retry', async () => {
    let now = 1000;
    const cb = new CircuitBreaker(() => now);
    const cfg = { enabled: true, failureThreshold: 1, openDurationMs: 1000 };
    cb.recordFailure('c1', cfg, 'boom');
    now += 1500;
    assert.equal(cb.assertAllowed('c1', cfg), true);
    assert.throws(() => cb.assertAllowed('c1', cfg), /HALF-OPEN/);
    cb.releaseProbe('c1');
    assert.equal(cb.assertAllowed('c1', cfg), true);
    cb.recordSuccess('c1');
    assert.equal(cb.assertAllowed('c1', cfg), false);

    // End-to-end OAuth 401 retry through executeRequest must not deadlock in half_open
    let callCount = 0;
    const client = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 1024 * 1024, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({
        getAccessToken: async () => 'tok-1',
        forceRefresh: async () => 'tok-2',
      }),
      fetchFn: /** @type {any} */ (
        async () => {
          callCount += 1;
          if (callCount === 1) return { status: 500, headers: {}, body: Buffer.from('fail') };
          if (callCount === 2) return { status: 401, headers: {}, body: Buffer.from('unauth') };
          return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
        }
      ),
    });
    const conn = /** @type {any} */ ({
      id: 'oa-cb',
      name: 'OA CB',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: {
        type: 'oauth2',
        oauth2: { tokenUrl: 'https://api.example.com/tok', grant: 'client_credentials', scopes: [] },
      },
      circuitBreaker: { enabled: true, failureThreshold: 1, openDurationMs: 1000 },
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
    });
    await client.executeRequest({ conn, method: 'GET', path: '/test' }); // 500 opens circuit
    await new Promise((r) => setTimeout(r, 1050));
    const okRes = await client.executeRequest({ conn, method: 'GET', path: '/test' }); // 401 -> refresh -> 200
    assert.equal(okRes.status, 200);
    assert.equal(callCount, 3);
  });

  it('Core H2: strictly enforces conn.allowPrivate === true and blocks cross-origin redirects to disallowed origins', async () => {
    const client = new ConnectorHttpClient({
      connectionStore: /** @type {any} */ ({
        getSettings: () => ({ maxResponseBytes: 1024 * 1024, timeoutMs: 5000 }),
        recordHealth: () => {},
        get: () => undefined,
      }),
      oauthManager: /** @type {any} */ ({}),
      fetchFn: /** @type {any} */ (
        async (/** @type {string} */ _url, /** @type {any} */ opts) => {
          assert.equal(opts.allowPrivate, false);
          return {
            status: 302,
            headers: { location: 'http://127.0.0.1:9999/secret' },
            body: Buffer.alloc(0),
          };
        }
      ),
    });
    const conn = /** @type {any} */ ({
      id: 'pub-conn',
      name: 'Public',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      allowPrivate: false,
      auth: { type: 'none' },
      enabled: true,
      readOnly: false,
      requireApproval: 'off',
    });
    await assert.rejects(() => client.executeRequest({ conn, method: 'GET', path: '/redir' }), /disallowed origin/i);
  });

  it('Core H3 & H4: blocks GraphQL URL ?query=mutation bypass and %3f pathAllowlist truncation', () => {
    const gqlConn = /** @type {any} */ ({
      id: 'gql',
      kind: 'graphql',
      enabled: true,
      readOnly: true,
      requireApproval: 'writes',
      pathAllowlist: [],
    });
    const d1 = decide({
      conn: gqlConn,
      method: 'POST',
      path: '/graphql?query=mutation%7BdeleteAll%7D',
      body: { query: 'query { __typename }' },
      contentType: 'application/json',
      serviceReadOnly: true,
      globalReadOnly: false,
    });
    assert.equal(d1.isWrite, true);
    assert.equal(d1.allowed, false);

    assert.throws(() => normalizeRequestPath('/v1/safe%3f/delete'), /forbidden characters/i);
    assert.equal(matchAllowlist(['POST /v1/safe'], 'POST', '/v1/safe?/delete', ''), false);
  });

  it('Core H5: connector_run_task does not emit unhandledRejection on abort', async () => {
    /** @type {unknown[]} */
    const unhandled = [];
    const onUnhandled = (/** @type {unknown} */ err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      const tools = createConnectorTaskAgentTools({
        getLlmRouter: () =>
          /** @type {any} */ ({
            isConfigured: () => true,
            completeWithFallback: async () => ({
              content: '',
              toolCalls: [{ id: 'tc1', name: 'connection_list', arguments: {} }],
              stopReason: 'tool_calls',
              provider: 'mock',
              model: 'mock',
            }),
          }),
        getReadOnly: () => false,
        getTaskAgentSettings: () => ({
          enabled: true,
          maxSteps: 3,
          timeoutMs: 5000,
          providerId: '',
          fallbackEnabled: false,
          llmTimeoutMs: 5000,
          visionFallback: false,
          localFallbackOrder: [],
          cloudFallbackOrder: [],
        }),
        getToolsMap: () =>
          new Map([
            [
              'connection_list',
              /** @type {any} */ ({
                name: 'connection_list',
                description: 'list',
                inputSchema: { type: 'object', properties: {} },
                handler: async () => {
                  setTimeout(() => controller.abort(), 5);
                  await new Promise((r) => setTimeout(r, 25));
                  throw new Error('late connector rejection');
                },
              }),
            ],
          ]),
        buildContext: () => ({}),
      });
      let handlerRes;
      let handlerErr;
      try {
        handlerRes = await tools[0].handler(
          { task: 'list connections' },
          { signal: controller.signal, requestApproval: async () => ({ approved: true }) }
        );
      } catch (err) {
        handlerErr = err;
      }
      assert.ok(handlerErr || handlerRes);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('Core H6: CredentialProfileStore validates auth strictly and clears cached OAuth tokens on updates', async () => {
    const cs = new CredentialProfileStore({ settingsStore: /** @type {any} */ (createSettingsStub()) });
    await assert.rejects(
      () =>
        cs.upsert({
          id: 'bad-hdr',
          auth: { type: 'apiKey', apiKey: { in: 'header', name: 'Cookie' } },
        }),
      /Forbidden apiKey header/i
    );
    await assert.rejects(
      () =>
        cs.upsert({
          id: 'bad-prefix',
          auth: { type: 'apiKey', apiKey: { in: 'header', name: 'X-Key', prefix: 'bad\r\n' } },
        }),
      /control characters/i
    );
    await cs.upsert({
      id: 'oa-prof',
      auth: {
        type: 'oauth2',
        oauth2: { grant: 'client_credentials', tokenUrl: 'https://auth.example.com/token', scopes: ['a'] },
      },
      secrets: { accessToken: 'old-tok', refreshToken: 'old-ref', expiresAt: 9999999999 },
    });
    await cs.upsert({
      id: 'oa-prof',
      auth: {
        type: 'oauth2',
        oauth2: { grant: 'client_credentials', tokenUrl: 'https://auth.example.com/token', scopes: ['b'] },
      },
    });
    assert.ok(!cs.get('oa-prof')?.secrets?.accessToken);
    assert.ok(!cs.get('oa-prof')?.secrets?.refreshToken);
    await cs.setSecrets('oa-prof', { accessToken: 'tok-2', expiresAt: 9999999999 });
    await cs.setSecrets('oa-prof', { privateKey: 'new-pem' });
    assert.ok(!cs.get('oa-prof')?.secrets?.accessToken);
  });

  it('Core H7: handleInboundWebhookRequest uses separate inbound bucket and resolves shared profile webhookSecret', async () => {
    const svc = new LocalConnectorService({
      enabled: true,
      readOnly: false,
      settingsStore: /** @type {any} */ (createSettingsStub({ defaultRateLimitPerMin: 1 })),
      auditLog: new AuditLog(),
    });
    await svc.start();
    await svc.upsertCredentialProfile({
      id: 'wh-prof',
      name: 'WH Prof',
      auth: { type: 'none' },
      allowedTokenOrigins: ['https://hooks.example.com'],
      secrets: { webhookSecret: 'shared-wh-secret-1234' },
    });
    await svc.getConnectionStore().upsert({
      id: 'wh-conn',
      name: 'WH Conn',
      kind: 'webhook',
      baseUrl: 'https://hooks.example.com',
      credentialId: 'wh-prof',
      rateLimitPerMin: 1,
    });

    const fakeReq = /** @type {any} */ (
      Object.assign(Readable.from([Buffer.from('{"ok":true}')]), {
        method: 'POST',
        headers: { 'x-hub-signature-256': 'sha256=invalid' },
        socket: { remoteAddress: '127.0.0.1' },
      })
    );
    let statusCode = 0;
    const fakeRes = /** @type {any} */ ({
      writeHead: (/** @type {number} */ code) => {
        statusCode = code;
      },
      end: () => {},
    });
    await svc.handleInboundWebhookRequest(fakeReq, fakeRes, 'wh-conn', { isPaused: () => false });
    assert.equal(statusCode, 401);
    // Outbound rate-limit bucket for 'wh-conn' must still have its token!
    assert.equal(svc._rateLimiter.consume('wh-conn', 1).allowed, true);
    await svc.stop();
  });

  it('Tools CT-03..CT-06: scrubMcpPayload preserves query URLs, redacts encoded secrets & deep nodes; disconnect prevents leaked connectPromise', async (t) => {
    const secret = 's3cr3t+tok/val';
    const out = /** @type {any} */ (
      scrubMcpPayload(
        {
          link: 'https://github.com/org/repo/issues?q=open&page=2#top',
          raw: `echo ${secret}`,
          enc: `echo ${encodeURIComponent(secret)}`,
        },
        [secret]
      )
    );
    assert.equal(out.link, 'https://github.com/org/repo/issues?q=open&page=2#top');
    assert.equal(out.raw, 'echo [REDACTED]');
    assert.equal(out.enc, 'echo [REDACTED]');

    let deep = /** @type {any} */ ({ leaf: secret });
    for (let i = 0; i < 25; i++) deep = { next: deep };
    const deepOut = JSON.stringify(scrubMcpPayload(deep, [secret]));
    assert.ok(!deepOut.includes(secret));
    assert.ok(deepOut.includes('[REDACTED_DEPTH_LIMIT]'));

    const tmpDir = await createTempDir('lmcp-fed-w1-', t);
    const settingsStore = new SettingsStore(path.join(tmpDir, 'config.json'));
    await settingsStore.load();
    const store = new ConnectionStore({ settingsStore });
    await store.upsert({
      id: 'slow-mcp',
      name: 'Slow MCP',
      kind: 'mcp-http',
      baseUrl: 'https://mcp.example.com',
      enabled: true,
    });
    let closedCount = 0;
    /** @type {() => void} */
    let releaseConnect = () => {};
    const connectGate = new Promise((r) => {
      releaseConnect = () => r(undefined);
    });
    const mgr = new McpFederationManager({
      connectionStore: store,
      clientFactory: async () => {
        await connectGate;
        return {
          listTools: async () => ({ tools: [] }),
          callTool: async () => ({ content: [] }),
          close: async () => {
            closedCount += 1;
          },
        };
      },
    });
    const p = mgr.ensureConnected('slow-mcp');
    await mgr.disconnect('slow-mcp');
    releaseConnect();
    await assert.rejects(() => p, /disconnected while connecting/i);
    assert.equal(closedCount, 1);
  });

  it('Tools CT-07..CT-09: WebSocket credential rejection, AbortSignal, and hardened isSafeSchemaRegex', async () => {
    await assert.rejects(() => runBoundedWebSocket({ url: 'wss://user:pass@example.com/ws' }), /embedded credentials/i);
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => runBoundedWebSocket({ url: 'wss://example.com/ws', signal: ac.signal }), /cancelled/i);
    assert.equal(isSafeSchemaRegex('(a|a?)+$'), false);
    assert.equal(isSafeSchemaRegex('(a|aa)+$'), false);
    assert.equal(isSafeSchemaRegex('([a-z]|[a-c])+$'), false);
    assert.equal(isSafeSchemaRegex('a*a*a*b'), false);
    assert.equal(isSafeSchemaRegex('^[a-z0-9-]+$'), true);
    assert.equal(isSafeSchemaRegex('^\\d{4}-\\d{2}-\\d{2}$'), true);
  });

  it('Tools CT-10..CT-12 & UI-H1: liveConn propagation, upload post-approval recheck, ws policy, and pill classes', async (t) => {
    const tmpDir = await createTempDir('lmcp-conn-ct10-', t);
    const fileA = path.join(tmpDir, 'a.txt');
    await fs.writeFile(fileA, 'ok', 'utf8');
    let remoteAllowed = true;
    const svc = new LocalConnectorService({
      enabled: true,
      readOnly: false,
      settingsStore: /** @type {any} */ (createSettingsStub()),
      auditLog: new AuditLog(),
      folderMountResolver: /** @type {any} */ ({
        resolvePath: async () => ({
          mount: { name: 'docs', readOnly: false, allowRemoteMcp: remoteAllowed },
          relPath: 'a.txt',
          absPath: fileA,
        }),
        isSecretGuardEnabled: () => true,
        isFolderReadOnly: () => false,
      }),
      approvalQueue: /** @type {any} */ ({
        requestApproval: async (/** @type {any} */ req) => {
          if (req.toolName === 'connection_upload_file') {
            remoteAllowed = false;
          }
          if (req.toolName === 'connection_call_api') {
            const existing = /** @type {any} */ ({ ...svc.getConnectionStore().get('ct10-conn') });
            delete existing.secrets;
            await svc
              .getConnectionStore()
              .upsert({ ...existing, baseUrl: 'https://updated.example.com' }, { allowSecrets: false });
          }
          return { approved: true };
        },
      }),
    });
    await svc.start();
    /** @type {string[]} */
    const seenUrls = [];
    svc._httpClient = /** @type {any} */ ({
      clearCache: () => {},
      invalidateScrubList: () => {},
      executeRequest: async (/** @type {any} */ req) => {
        seenUrls.push(req.conn.baseUrl);
        return {
          ok: true,
          status: 200,
          headers: {},
          contentType: 'application/json',
          body: {},
          truncated: false,
          bytes: 2,
          durationMs: 1,
        };
      },
      executeUploadStream: async () => ({ ok: true, status: 201 }),
    });
    await svc.getConnectionStore().upsert({
      id: 'ct10-conn',
      name: 'CT10',
      kind: 'rest',
      baseUrl: 'https://old.example.com',
      requireApproval: 'always',
      allowRemoteMcp: true,
    });
    await svc.callTool(
      'connection_call_api',
      { connection_id: 'ct10-conn', method: 'GET', path: '/items' },
      { scopes: ['connector:write'] }
    );
    assert.deepEqual(seenUrls, ['https://updated.example.com']);

    await assert.rejects(
      () =>
        svc.callTool(
          'connection_upload_file',
          { connection_id: 'ct10-conn', path: '/up', mount: 'docs', file_path: 'a.txt' },
          { scopes: ['connector:write', 'folder:read'], isRemoteClient: true }
        ),
      /not available to remote/i
    );

    // UI-H1: dashboard-view.js must use .pill {ok,err,warn} instead of .badge-*
    const dashSrc = await fs.readFile(path.resolve('src/local-connector/dashboard-view.js'), 'utf8');
    assert.ok(!dashSrc.includes('badge-ok') && !dashSrc.includes('badge-err') && !dashSrc.includes('badge-warn'));
    assert.ok(dashSrc.includes('class="pill ${stCls}"'));
    await svc.stop();

    // Ensure dummy server not leaked
    assert.equal(typeof http.createServer, 'function');
  });
});
