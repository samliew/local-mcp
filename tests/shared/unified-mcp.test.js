// @ts-check
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';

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
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-unified-'));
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
