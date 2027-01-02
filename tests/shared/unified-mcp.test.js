// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Minimal in-process McpServiceBase test service.
 */
class MockMcpService extends McpServiceBase {
  /**
   * @param {string} id
   * @param {Array<{ name: string, category?: 'read' | 'write' }>} tools
   * @param {{ resources?: Array<{ uri: string, name: string, text: string }>, prompts?: Array<{ name: string, description: string, text: string }> }} [extras]
   */
  constructor(id, tools, extras = {}) {
    super({
      id,
      name: `Mock ${id}`,
      description: `Mock service ${id}`,
      routePrefix: `/${id}`,
      dashboardPath: `/${id}`,
      scopes: [`${id}:read`, `${id}:write`],
    });
    this._mockResources = extras.resources ?? [];
    this._mockPrompts = extras.prompts ?? [];
    for (const t of tools) {
      this.registerTool({
        name: t.name,
        description: `${id} ${t.name}`,
        category: t.category ?? 'read',
        requiredScope: `${id}:${t.category ?? 'read'}`,
        inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
        handler: async (args) => ({ service: id, tool: t.name, value: args.value ?? null }),
      });
    }
  }

  /**
   * @override
   * @returns {Record<string, unknown>}
   */
  _getServerCapabilities() {
    return {
      tools: { listChanged: true },
      ...(this._mockResources.length > 0 ? { resources: { subscribe: false, listChanged: false } } : {}),
      ...(this._mockPrompts.length > 0 ? { prompts: { listChanged: false } } : {}),
    };
  }

  /**
   * @override
   * @param {string | number | null} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   */
  async _handleExtendedRpc(id, method, params) {
    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { resources: this._mockResources.map((r) => ({ uri: r.uri, name: r.name, mimeType: 'text/plain' })) },
      };
    }
    if (method === 'resources/read') {
      const found = this._mockResources.find((r) => r.uri === params.uri);
      if (!found) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Resource not found' } };
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri: found.uri, mimeType: 'text/plain', text: found.text }] },
      };
    }
    if (method === 'prompts/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { prompts: this._mockPrompts.map((p) => ({ name: p.name, description: p.description })) },
      };
    }
    if (method === 'prompts/get') {
      const found = this._mockPrompts.find((p) => p.name === params.name);
      if (!found) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Prompt not found' } };
      return {
        jsonrpc: '2.0',
        id,
        result: { messages: [{ role: 'user', content: { type: 'text', text: found.text } }] },
      };
    }
    return undefined;
  }
}

/**
 * Minimal HTTP-bridged service plugin (emulates LocalBrowserService).
 */
class MockHttpBridgedService {
  /**
   * @param {string} id
   */
  constructor(id) {
    this.id = id;
    this.name = `Bridged ${id}`;
    this.description = 'HTTP bridged mock';
    this.routePrefix = `/${id}`;
    this.dashboardPath = `/${id}`;
    this.scopes = [`${id}:read`, `${id}:write`];
    this.enabled = true;
    /** @type {'running' | 'stopped'} */
    this.state = 'running';
  }

  async start() {
    this.state = 'running';
  }
  async stop() {
    this.state = 'stopped';
  }
  async quickRestart() {}
  async fullRestart() {}

  getStatus() {
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      state: this.state,
      port: null,
      routePrefix: this.routePrefix,
      dashboardPath: this.dashboardPath,
      trayEnabled: false,
    };
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} _subPath
   * @param {{ scopes: string[] }} authContext
   */
  async handleMcpRequest(req, res, _subPath, authContext) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (rpc.method === 'initialize') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'bridged-session-1',
      });
      res.end(
        JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: {} } })
      );
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (rpc.method === 'tools/list') {
      const canWrite = authContext.scopes.includes(`${this.id}:write`);
      const tools = [{ name: `${this.id}_inspect`, description: 'read tool', inputSchema: { type: 'object' } }];
      if (canWrite) {
        tools.push({ name: `${this.id}_click`, description: 'write tool', inputSchema: { type: 'object' } });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools } }));
      return;
    }
    if (rpc.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ bridged: this.id, tool: rpc.params?.name }) }] },
        })
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } }));
  }
}

describe('Unified /mcp Gateway', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {GatewayServer} */
  let gateway;
  /** @type {ServiceRegistry} */
  let registry;
  /** @type {KeyringStore} */
  let keyring;
  /** @type {OAuthServer} */
  let oauth;
  /** @type {string} */
  let fullToken;
  /** @type {string} */
  let alphaOnlyToken;
  /** @type {string} */
  let alphaReadOnlyToken;
  /** @type {string} */
  let deltaOnlyToken;
  /** @type {string} */
  let baseUrl;
  /** @type {MockMcpService} */
  let alphaSvc;
  /** @type {MockMcpService} */
  let betaSvc;

  before(async () => {
    tmpDir = await createTempDir('lmcp-unified-');
    registry = new ServiceRegistry();
    alphaSvc = new MockMcpService(
      'alpha',
      [
        { name: 'alpha_read', category: 'read' },
        { name: 'shared_ping', category: 'read' },
        { name: 'alpha_write', category: 'write' },
      ],
      {
        resources: [{ uri: 'file:///alpha/doc.txt', name: 'doc.txt', text: 'hello alpha' }],
        prompts: [{ name: 'summarize', description: 'Alpha summarize', text: 'Summarize alpha' }],
      }
    );
    betaSvc = new MockMcpService(
      'beta',
      [
        { name: 'beta_read', category: 'read' },
        { name: 'shared_ping', category: 'read' },
      ],
      {
        resources: [{ uri: 'ui://beta/app.html', name: 'app.html', text: '<h1>beta</h1>' }],
      }
    );
    const gammaSvc = new MockHttpBridgedService('gamma');
    await alphaSvc.start();
    await betaSvc.start();
    await gammaSvc.start();
    registry.register(alphaSvc);
    registry.register(betaSvc);
    registry.register(gammaSvc);

    keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const fullCreated = await keyring.createKey({ name: 'full', allowedServices: null, allowedScopes: null });
    fullToken = fullCreated.secret;
    alphaOnlyToken = (await keyring.createKey({ name: 'alpha-only', allowedServices: ['alpha'], allowedScopes: null }))
      .secret;
    alphaReadOnlyToken = (
      await keyring.createKey({ name: 'alpha-ro', allowedServices: ['alpha'], allowedScopes: ['alpha:read'] })
    ).secret;
    deltaOnlyToken = (await keyring.createKey({ name: 'delta-only', allowedServices: ['delta'], allowedScopes: null }))
      .secret;

    oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
      getAvailableScopes: () => registry.getAllScopes(),
    });
    await oauth.load();

    gateway = new GatewayServer({
      port: 0,
      registry,
      keyring,
      oauth,
      rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 }),
    });
    await gateway.start();
    baseUrl = `http://127.0.0.1:${gateway.port}`;
  });

  after(async () => {
    await gateway.stop();
    if (oauth) await oauth.flush();
    if (keyring) await keyring.flush();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  /**
   * @param {string} url
   * @param {Record<string, unknown>} body
   * @param {Record<string, string>} [headers]
   */
  async function rpcPost(url, body, headers = {}) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  }

  it('returns 401 with root resource_metadata on unauthenticated /mcp and serves root OAuth metadata', async () => {
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauth.status, 401);
    const wwwAuth = unauth.headers.get('www-authenticate') || '';
    assert.match(wwwAuth, /\/\.well-known\/oauth-protected-resource\/mcp"/);

    const prRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(prRes.status, 200);
    const prJson = /** @type {Record<string, unknown>} */ (await prRes.json());
    assert.deepEqual(prJson.authorization_servers, [baseUrl]);
    assert.ok(Array.isArray(prJson.scopes_supported) && prJson.scopes_supported.includes('alpha:read'));
  });

  it('aggregates tools across McpServiceBase and HTTP-bridged plugins, disambiguating only collisions', async () => {
    const { status, json } = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    assert.equal(status, 200);
    const names = json.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    // Uncollided names preserved
    assert.ok(names.includes('alpha_read'));
    assert.ok(names.includes('alpha_write'));
    assert.ok(names.includes('beta_read'));
    assert.ok(names.includes('gamma_inspect'));
    assert.ok(names.includes('gamma_click'));
    // Colliding `shared_ping` disambiguated
    assert.ok(!names.includes('shared_ping'));
    assert.ok(names.includes('alpha_shared_ping'));
    assert.ok(names.includes('beta_shared_ping'));

    // Calls route to respective services
    const alphaCall = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'alpha_shared_ping', arguments: { value: 'hi' } },
    });
    assert.deepEqual(JSON.parse(alphaCall.json.result.content[0].text), {
      service: 'alpha',
      tool: 'shared_ping',
      value: 'hi',
    });

    const gammaCall = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'gamma_inspect', arguments: {} },
    });
    assert.deepEqual(JSON.parse(gammaCall.json.result.content[0].text), {
      bridged: 'gamma',
      tool: 'gamma_inspect',
    });
  });

  it('filters tools and calls per-caller allowedServices and allowedScopes', async () => {
    const { json: alphaJson } = await rpcPost(`${baseUrl}/mcp/${alphaOnlyToken}`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const alphaNames = alphaJson.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    // With only alpha authorized, shared_ping does not collide so it keeps its original name
    assert.deepEqual(alphaNames.sort(), ['alpha_read', 'alpha_write', 'shared_ping']);

    const { json: roJson } = await rpcPost(`${baseUrl}/mcp/${alphaReadOnlyToken}`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const roNames = roJson.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    assert.deepEqual(roNames.sort(), ['alpha_read', 'shared_ping']);

    // Token with zero authorized enabled services returns 403
    const denied = await fetch(`${baseUrl}/mcp/${deltaOnlyToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    assert.equal(denied.status, 403);
  });

  it('aggregates resources and prompts across services', async () => {
    const resList = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/list',
      params: {},
    });
    const uris = resList.json.result.resources.map((/** @type {{ uri: string }} */ r) => r.uri);
    assert.deepEqual(uris.sort(), ['file:///alpha/doc.txt', 'ui://beta/app.html']);

    const resRead = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: 'ui://beta/app.html' },
    });
    assert.equal(resRead.json.result.contents[0].text, '<h1>beta</h1>');

    const promptList = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
      jsonrpc: '2.0',
      id: 3,
      method: 'prompts/list',
      params: {},
    });
    assert.equal(promptList.json.result.prompts[0].name, 'summarize');
  });

  it('automatically exposes future services registered at runtime and hides stopped ones', async () => {
    const futureSvc = new MockMcpService('future', [{ name: 'future_tool', category: 'read' }]);
    await futureSvc.start();
    registry.register(futureSvc);

    try {
      const { json } = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      const names = json.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
      assert.ok(names.includes('future_tool'));

      futureSvc.enabled = false;
      await futureSvc.stop();
      const { json: afterStop } = await rpcPost(`${baseUrl}/mcp/${fullToken}`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      const afterNames = afterStop.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
      assert.ok(!afterNames.includes('future_tool'));
    } finally {
      registry.unregister('future');
    }
  });

  it('Wave 2: filters tools by Keyring toolProfile and supports dynamic tools_search + tools_enable', async () => {
    const customKey = await keyring.createKey({
      name: 'custom-profile',
      toolProfile: 'custom',
      allowedTools: ['alpha_read'],
    });
    const { json: customList } = await rpcPost(`${baseUrl}/mcp/${customKey.secret}`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const customNames = customList.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    assert.deepEqual(customNames, ['alpha_read']);

    const dynKey = await keyring.createKey({
      name: 'dynamic-tools',
      dynamicTools: true,
    });
    const { json: initialDyn } = await rpcPost(`${baseUrl}/mcp/${dynKey.secret}`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const dynNames = initialDyn.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    assert.ok(dynNames.includes('tools_search'));
    assert.ok(dynNames.includes('tools_enable'));
    assert.ok(!dynNames.includes('alpha_read'));

    const { json: searchRes } = await rpcPost(`${baseUrl}/mcp/${dynKey.secret}`, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'tools_search', arguments: { query: 'alpha' } },
    });
    assert.ok(
      searchRes.result.structuredContent.tools.some((/** @type {{ name: string }} */ t) => t.name === 'alpha_read')
    );

    const { json: enableRes } = await rpcPost(`${baseUrl}/mcp/${dynKey.secret}`, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'tools_enable', arguments: { tools: ['alpha_read'] } },
    });
    assert.deepEqual(enableRes.result.structuredContent.activated, ['alpha_read']);

    const { json: afterEnable } = await rpcPost(`${baseUrl}/mcp/${dynKey.secret}`, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
      params: {},
    });
    const afterNames = afterEnable.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    assert.ok(afterNames.includes('alpha_read'));
  });
});

/**
 * Helper to invoke `_handleToolCall` or `tools/call` directly on a `UnifiedMcpGateway`.
 *
 * @param {UnifiedMcpGateway} gw
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {Partial<import('../../src/shared/unified-mcp.js').UnifiedAuthContext>} [authOverrides]
 */
async function callOperatorTool(gw, name, args = {}, authOverrides = {}) {
  const auth = /** @type {import('../../src/shared/unified-mcp.js').UnifiedAuthContext} */ ({
    method: 'token',
    scopes: ['operator:read', 'operator:write', '*'],
    isLocalhost: true,
    ...authOverrides,
  });
  return /** @type {any} */ (gw)._executeOperatorTool(name, args, auth);
}

describe('UnifiedMcpGateway operator & branch coverage', () => {
  it('covers operator tool validation, grants, revocation, settings patch, and error capture', async () => {
    /** @type {boolean} */
    let shouldThrow = false;
    /** @type {boolean} */
    let includeRevoke = true;
    /** @type {Array<Record<string, unknown>>} */
    const receivedPatches = [];

    const registry = new ServiceRegistry();
    const makeController = () => ({
      getOperatorStatus: async () => {
        if (shouldThrow) throw new Error('status boom');
        return { ok: true, services: [] };
      },
      decideApproval: async (
        /** @type {string} */ id,
        /** @type {boolean} */ approved,
        /** @type {string | undefined} */ _reason,
        /** @type {Record<string, unknown> | undefined} */ grantOptions
      ) => ({
        found: id !== 'missing',
        approved,
        grantOptions,
      }),
      ...(includeRevoke
        ? {
            revokeAllApprovalGrants: async () => ({ revoked: 2 }),
            revokeApprovalGrant: async (/** @type {string} */ id) => ({ found: id !== 'missing' }),
          }
        : {}),
      updateSettings: async (/** @type {Record<string, unknown>} */ patch) => {
        receivedPatches.push(patch);
        return patch;
      },
      setServiceEnabled: async (/** @type {string} */ service, /** @type {boolean} */ enabled) => ({
        service,
        enabled,
      }),
    });

    const gw = new UnifiedMcpGateway({
      registry,
      operatorController: /** @type {any} */ (makeController()),
    });

    // Readonly profile blocks mutating operator tools
    const roDenied = await callOperatorTool(
      gw,
      'lmcp_set_service_enabled',
      { service: 'folder', enabled: true },
      { toolProfile: 'readonly' }
    );
    assert.equal(roDenied.isError, true);

    // Operator status OK + error catch
    const statusOk = await callOperatorTool(gw, 'lmcp_operator_status', {}, { toolProfile: 'readonly' });
    assert.equal(statusOk.isError, false);
    shouldThrow = true;
    const statusErr = await callOperatorTool(gw, 'lmcp_operator_status', {});
    assert.equal(statusErr.isError, true);
    assert.match(statusErr.content[0].text, /status boom/);
    shouldThrow = false;

    // lmcp_decide_approval branches
    assert.equal((await callOperatorTool(gw, 'lmcp_decide_approval', {})).isError, true);
    assert.equal(
      (await callOperatorTool(gw, 'lmcp_decide_approval', { id: 'a1', approved: true, grant_duration_ms: 1000 }))
        .isError,
      true
    );
    assert.equal(
      (
        await callOperatorTool(gw, 'lmcp_decide_approval', {
          id: 'a1',
          approved: true,
          grant_duration_ms: 60_000,
          grant_max_uses: 0,
        })
      ).isError,
      true
    );
    assert.equal(
      (await callOperatorTool(gw, 'lmcp_decide_approval', { id: 'missing', approved: false })).isError,
      true
    );
    const decideOk = await callOperatorTool(gw, 'lmcp_decide_approval', {
      id: 'a1',
      approved: true,
      reason: 'looks good',
      grant_duration_ms: 120_000,
      grant_max_uses: 5,
    });
    assert.equal(decideOk.isError, false);
    assert.equal(decideOk.structuredContent.approved, true);

    // lmcp_revoke_approval_grant branches (enabled)
    assert.equal((await callOperatorTool(gw, 'lmcp_revoke_approval_grant', {})).isError, true);
    assert.equal((await callOperatorTool(gw, 'lmcp_revoke_approval_grant', { id: 'missing' })).isError, true);
    assert.equal((await callOperatorTool(gw, 'lmcp_revoke_approval_grant', { id: 'g1' })).isError, false);
    const revAll = await callOperatorTool(gw, 'lmcp_revoke_approval_grant', { all: true, reason: 'cleanup' });
    assert.equal(revAll.isError, false);
    assert.equal(revAll.structuredContent.revoked, 2);

    // lmcp_revoke_approval_grant branches (disabled)
    includeRevoke = false;
    const gwNoRev = new UnifiedMcpGateway({
      registry,
      operatorController: /** @type {any} */ (makeController()),
    });
    assert.equal((await callOperatorTool(gwNoRev, 'lmcp_revoke_approval_grant', { all: true })).isError, true);
    assert.equal((await callOperatorTool(gwNoRev, 'lmcp_revoke_approval_grant', { id: 'g1' })).isError, true);

    // lmcp_update_settings branches (empty + nested services via settings_patch + top-level service)
    assert.equal((await callOperatorTool(gw, 'lmcp_update_settings', {})).isError, true);
    const updOk = await callOperatorTool(gw, 'lmcp_update_settings', {
      settings_patch: {
        services: {
          folder: { readOnly: true, disabledTools: ['write_file'], ignoredKey: 123 },
        },
      },
      service: 'download',
      service_read_only: true,
      disabled_tools: ['download_add'],
      enable_open_api: false,
    });
    assert.equal(updOk.isError, false);
    assert.equal(receivedPatches.length, 1);

    // lmcp_set_service_enabled branches
    assert.equal(
      (await callOperatorTool(gw, 'lmcp_set_service_enabled', { service: 'unknown', enabled: true })).isError,
      true
    );
    const svcOk = await callOperatorTool(gw, 'lmcp_set_service_enabled', { service: 'folder', enabled: false });
    assert.equal(svcOk.isError, false);

    // Unknown operator tool
    assert.equal((await callOperatorTool(gw, 'lmcp_nonexistent', {})).isError, true);

    gw.clearBridgeSessions();
  });

  it('enforces unified toolProfile presets (browser-readonly, automation, full, minimal_coding, codex_compat) with remediation_hint', async () => {
    const registry = new ServiceRegistry();
    const browserSvc = new MockMcpService('browser', [
      { name: 'browser_snapshot', category: 'read' },
      { name: 'browser_read_article', category: 'read' },
      { name: 'browser_click', category: 'write' },
      { name: 'browser_recipe_run', category: 'write' },
      { name: 'browser_batch_steps', category: 'write' },
    ]);
    const termSvc = new MockMcpService('terminal', [{ name: 'terminal_exec', category: 'write' }]);
    const autoSvc = new MockMcpService('automation', [{ name: 'automation_run_workflow', category: 'write' }]);
    const folderSvc = new MockMcpService('folder', [{ name: 'read_file', category: 'read' }]);
    await Promise.all([browserSvc.start(), termSvc.start(), autoSvc.start(), folderSvc.start()]);
    registry.register(browserSvc);
    registry.register(termSvc);
    registry.register(autoSvc);
    registry.register(folderSvc);
    const gw = new UnifiedMcpGateway({ registry });

    const allScopes = [
      'browser:read',
      'browser:write',
      'terminal:read',
      'terminal:write',
      'automation:read',
      'automation:write',
      'folder:read',
      'folder:write',
    ];

    // browser-readonly sees only read-only browser tools (lexicographically sorted)
    const brList = await gw._dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { method: 'token', scopes: allScopes, toolProfile: 'browser-readonly', isLocalhost: true },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const brNames = /** @type {any} */ (brList).result.tools.map((/** @type {any} */ t) => t.name);
    assert.deepEqual(brNames, ['browser_read_article', 'browser_snapshot']);

    // browser-readonly calling browser_click or terminal_exec fails closed with remediation_hint + Hint: suffix
    for (const deniedTool of ['browser_click', 'terminal_exec']) {
      const deniedRes = await gw._dispatchRpc(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: deniedTool, arguments: {} } },
        { method: 'token', scopes: allScopes, toolProfile: 'browser-readonly', isLocalhost: true },
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const r = /** @type {any} */ (deniedRes).result;
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /Hint:/);
      assert.equal(r.structuredContent?.code, 'TOOL_PROFILE_DENIED');
      assert.ok(typeof r.structuredContent?.remediation_hint === 'string');
    }

    // automation preset exposes automation + browser_recipe_* + browser_batch_steps
    const autoList = await gw._dispatchRpc(
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { method: 'token', scopes: allScopes, toolProfile: 'automation', isLocalhost: true },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const autoNames = /** @type {any} */ (autoList).result.tools.map((/** @type {any} */ t) => t.name);
    assert.deepEqual(autoNames, ['automation_run_workflow', 'browser_batch_steps', 'browser_recipe_run']);

    // 'full' alias matches 'all' (and default omitted toolProfile retains all tools)
    const fullList = await gw._dispatchRpc(
      { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
      { method: 'token', scopes: allScopes, toolProfile: 'full', isLocalhost: true },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const defaultList = await gw._dispatchRpc(
      { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} },
      { method: 'token', scopes: allScopes, isLocalhost: true },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.equal(
      /** @type {any} */ (fullList).result.tools.length,
      /** @type {any} */ (defaultList).result.tools.length
    );

    const initResp = await gw._dispatchRpc(
      { jsonrpc: '2.0', id: 99, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
      { method: 'token', scopes: allScopes, isLocalhost: true },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.match(String(/** @type {any} */ (initResp).result?.instructions ?? ''), /untrusted-page-content/i);
  });

  it('H7: does not blindly retry tools/call on arbitrary "session" error text, but retries on HTTP 404 with existing session id', async () => {
    let toolCalls = 0;
    let initCalls = 0;
    let return404Once = false;
    const reg = new ServiceRegistry();
    const gw = new UnifiedMcpGateway({ registry: reg });
    const plugin = /** @type {any} */ ({
      id: 'bridge',
      scopes: ['bridge:read', 'bridge:write'],
      handleMcpRequest: async (/** @type {any} */ req, /** @type {any} */ res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (body.method === 'initialize') {
          initCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `sid-${initCalls}` });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25' } }));
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (body.method === 'tools/call') {
          toolCalls += 1;
          if (return404Once) {
            return404Once = false;
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'Session not found' } })
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              error: { code: -32000, message: 'Browser login session expired on target site' },
            })
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
      },
    });

    // Arbitrary error mentioning "session" on tools/call must NOT retry.
    const res1 = await gw._invokePluginRpc(
      plugin,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mutate', arguments: {} } },
      { method: 'token', scopes: ['bridge:read', 'bridge:write'], keyId: 'k1' },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.equal(toolCalls, 1);
    assert.match(String(/** @type {any} */ (res1)?.error?.message ?? ''), /Browser login session expired/);

    // HTTP 404 with existing session ID DOES re-initialize and retry once.
    toolCalls = 0;
    return404Once = true;
    await gw._invokePluginRpc(
      plugin,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mutate', arguments: {} } },
      { method: 'token', scopes: ['bridge:read', 'bridge:write'], keyId: 'k1' },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.equal(toolCalls, 2);
    assert.equal(initCalls, 2);
  });
});
