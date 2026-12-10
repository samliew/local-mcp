// @ts-check
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import { McpServiceBase, negotiateProtocolVersion } from './mcp-service-base.js';
import { paginate } from './cursor.js';

/**
 * @typedef {import('./service-plugin.js').McpServicePlugin} McpServicePlugin
 * @typedef {import('./service-plugin.js').ServiceRegistry} ServiceRegistry
 * @typedef {{
 *   method: 'oauth' | 'token',
 *   scopes: string[],
 *   keyId?: string,
 *   clientId?: string,
 *   allowedServices?: string[] | null,
 *   pathToken?: string,
 * }} UnifiedAuthContext
 */

/**
 * Decodes a buffered HTTP response body (supporting `br`, `gzip`, `deflate`)
 * and extracts the JSON-RPC message matching `expectedId` from either
 * `application/json` or `text/event-stream` (`data: ...`) responses.
 *
 * @param {Buffer} rawBuf
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {string | number | null} expectedId
 * @returns {Record<string, unknown> | null}
 */
function parseBridgedMcpResponse(rawBuf, headers, expectedId) {
  const enc = String(headers['content-encoding'] || '')
    .trim()
    .toLowerCase();
  /** @type {Buffer} */
  let buf = rawBuf;
  if (buf.length > 0) {
    if (enc === 'br') {
      buf = zlib.brotliDecompressSync(buf);
    } else if (enc === 'gzip') {
      buf = zlib.gunzipSync(buf);
    } else if (enc === 'deflate') {
      buf = zlib.inflateSync(buf);
    }
  }
  const text = buf.toString('utf8').trim();
  if (!text) return null;

  const contentType = String(headers['content-type'] || '').toLowerCase();
  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    const blocks = text.split(/\r?\n\r?\n/);
    /** @type {Record<string, unknown> | null} */
    let fallback = null;
    for (const block of blocks) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n');
      try {
        const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(payload));
        if (expectedId !== null && parsed && typeof parsed === 'object' && parsed.id === expectedId) {
          return parsed;
        }
        fallback = parsed;
      } catch {
        // Ignore non-JSON SSE keepalive/comment frames
      }
    }
    return fallback;
  }

  try {
    const parsed = /** @type {unknown} */ (JSON.parse(text));
    if (Array.isArray(parsed)) {
      return (
        /** @type {Record<string, unknown> | undefined} */ (
          parsed.find((item) => item && typeof item === 'object' && item.id === expectedId)
        ) ?? /** @type {Record<string, unknown> | null} */ (parsed[0] ?? null)
      );
    }
    return parsed && typeof parsed === 'object' ? /** @type {Record<string, unknown>} */ (parsed) : null;
  } catch {
    return null;
  }
}

/**
 * Invokes `plugin.handleMcpRequest` in-memory over a synthetic `POST /mcp`
 * stream pair so HTTP-proxied plugins (such as `LocalBrowserService`) can be
 * aggregated alongside in-process `McpServiceBase` plugins.
 *
 * @param {McpServicePlugin} plugin
 * @param {Record<string, unknown>} rpc
 * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }} authContext
 * @param {string | null} sessionId
 * @returns {Promise<{ statusCode: number, headers: Record<string, string | string[] | undefined>, body: Record<string, unknown> | null }>}
 */
async function callPluginViaHttpBridge(plugin, rpc, authContext, sessionId) {
  const payload = JSON.stringify(rpc);
  const reqStream = new PassThrough();
  const req = /** @type {import('node:http').IncomingMessage & PassThrough} */ (/** @type {unknown} */ (reqStream));
  req.method = 'POST';
  req.url = '/mcp';
  req.headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'content-length': String(Buffer.byteLength(payload)),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  };

  /** @type {Buffer[]} */
  const chunks = [];
  let statusCode = 200;
  /** @type {Record<string, string | string[] | undefined>} */
  const resHeaders = {};

  const resEmitter = new EventEmitter();
  const res = /** @type {import('node:http').ServerResponse & EventEmitter} */ (
    /** @type {unknown} */ (
      Object.assign(resEmitter, {
        statusCode: 200,
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setTimeout() {
          return this;
        },
        setHeader(/** @type {string} */ k, /** @type {string | string[]} */ v) {
          resHeaders[k.toLowerCase()] = v;
        },
        getHeader(/** @type {string} */ k) {
          return resHeaders[k.toLowerCase()];
        },
        writeHead(/** @type {number} */ code, /** @type {Record<string, string | string[]>} */ hdrs) {
          statusCode = code;
          this.statusCode = code;
          this.headersSent = true;
          if (hdrs && typeof hdrs === 'object') {
            for (const [k, v] of Object.entries(hdrs)) {
              resHeaders[k.toLowerCase()] = v;
            }
          }
          return this;
        },
        write(/** @type {Buffer | string} */ chunk) {
          if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
          return true;
        },
        end(/** @type {Buffer | string} */ chunk) {
          if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
          this.writableEnded = true;
          resEmitter.emit('finish');
          return this;
        },
      })
    )
  );

  const reqPromise = Promise.resolve(plugin.handleMcpRequest(req, res, '/mcp', authContext));
  reqStream.end(payload);
  await reqPromise;

  const expectedId = rpc.id === undefined ? null : /** @type {string | number | null} */ (rpc.id);
  const body = parseBridgedMcpResponse(Buffer.concat(chunks), resHeaders, expectedId);
  return { statusCode, headers: resHeaders, body };
}

/**
 * Unified root MCP aggregator (`/mcp`, `/sse`, `/messages`) that exposes
 * tools, resources, and prompts across all enabled and caller-authorized
 * services in {@link ServiceRegistry}.
 */
export class UnifiedMcpGateway extends McpServiceBase {
  /**
   * @param {{
   *   registry: ServiceRegistry,
   *   auditLog?: import('./audit-log.js').AuditLog | null,
   *   telemetryTracker?: import('./telemetry.js').TelemetryTracker | null,
   *   serverVersion?: string,
   * }} options
   */
  constructor(options) {
    super({
      id: 'shared',
      name: 'local-mcp',
      description: 'Unified MCP gateway exposing all enabled and authorized local services.',
      routePrefix: '',
      dashboardPath: '/',
      scopes: [],
      auditLog: options.auditLog ?? null,
      version: options.serverVersion ?? '1.0.0',
    });
    this._registry = options.registry;
    /** @type {Map<string, string>} */
    this._bridgeSessions = new Map();
    /** @type {Map<string, string>} */
    this._resourceOwners = new Map();
  }

  /**
   * Clears cached HTTP bridge sessions (e.g. when a service restarts).
   */
  clearBridgeSessions() {
    this._bridgeSessions.clear();
    this._resourceOwners.clear();
  }

  /**
   * @override
   * @returns {Record<string, unknown>}
   */
  _getServerCapabilities() {
    return {
      tools: { listChanged: true },
      resources: { subscribe: false, listChanged: true },
      prompts: { listChanged: false },
      logging: {},
    };
  }

  /**
   * Returns all enabled, running services that the caller is authorized to access,
   * paired with each service's narrowed `authContext`.
   *
   * @param {UnifiedAuthContext} authContext
   * @returns {Array<{ plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string } }>}
   */
  _getAuthorizedPlugins(authContext) {
    /** @type {Array<{ plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string } }>} */
    const out = [];
    for (const plugin of this._registry.list()) {
      const status = plugin.getStatus();
      if (!status.enabled || status.state === 'stopped' || status.state === 'paused') {
        continue;
      }
      if (authContext.allowedServices && !authContext.allowedServices.includes(plugin.id)) {
        continue;
      }
      const svcScopes = plugin.scopes.filter((s) => authContext.scopes.includes(s));
      if (svcScopes.length === 0) {
        continue;
      }
      out.push({
        plugin,
        svcAuthContext: {
          method: authContext.method,
          scopes: svcScopes,
          keyId: authContext.keyId,
          clientId: authContext.clientId,
          pathToken: authContext.pathToken,
        },
      });
    }
    return out;
  }

  /**
   * Dispatches a JSON-RPC request to a target plugin, either directly in-process
   * (`McpServiceBase._dispatchRpc`) or via the HTTP bridge (`handleMcpRequest`).
   *
   * @param {McpServicePlugin} plugin
   * @param {Record<string, unknown>} rpc
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }} svcAuthContext
   * @param {string} clientIp
   * @param {string} httpMethod
   * @param {string} rawPath
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} [rpcCtx]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async _invokePluginRpc(plugin, rpc, svcAuthContext, clientIp, httpMethod, rawPath, rpcCtx = {}) {
    const maybeBase = /** @type {{ _dispatchRpc?: Function }} */ (/** @type {unknown} */ (plugin));
    if (typeof maybeBase._dispatchRpc === 'function') {
      return /** @type {Promise<Record<string, unknown> | null>} */ (
        maybeBase._dispatchRpc(rpc, svcAuthContext, clientIp, httpMethod, rawPath, rpcCtx)
      );
    }

    const writeScope = plugin.scopes.find((s) => s.endsWith(':write'));
    const isReadOnly = writeScope ? !svcAuthContext.scopes.includes(writeScope) : false;
    const sessionCacheKey = `${plugin.id}:${isReadOnly ? 'ro' : 'rw'}`;

    const ensureSession = async () => {
      let sid = this._bridgeSessions.get(sessionCacheKey) ?? null;
      if (sid) return sid;
      const initRes = await callPluginViaHttpBridge(
        plugin,
        {
          jsonrpc: '2.0',
          id: 'lmcp-init',
          method: 'initialize',
          params: {
            protocolVersion: negotiateProtocolVersion(undefined),
            capabilities: {},
            clientInfo: { name: 'local-mcp-unified', version: this.serverVersion },
          },
        },
        svcAuthContext,
        null
      );
      const rawSid = initRes.headers['mcp-session-id'];
      sid = Array.isArray(rawSid) ? rawSid[0] : (rawSid ?? null);
      if (sid) {
        this._bridgeSessions.set(sessionCacheKey, sid);
        await callPluginViaHttpBridge(
          plugin,
          { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
          svcAuthContext,
          sid
        ).catch(() => {});
      }
      return sid;
    };

    let sid = await ensureSession();
    let resp = await callPluginViaHttpBridge(plugin, rpc, svcAuthContext, sid);
    const errMsg = String(/** @type {Record<string, unknown> | undefined} */ (resp.body?.error)?.message ?? '');
    if (resp.statusCode === 404 || /session|not initialized/i.test(errMsg)) {
      this._bridgeSessions.delete(sessionCacheKey);
      sid = await ensureSession();
      resp = await callPluginViaHttpBridge(plugin, rpc, svcAuthContext, sid);
    }
    return resp.body;
  }

  /**
   * Collects all tools across authorized plugins, disambiguating collisions
   * with `<serviceId>_<toolName>` while preserving uncollided names.
   *
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} rpcCtx
   * @returns {Promise<{ tools: Array<Record<string, unknown>>, routeMap: Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }> }>}
   */
  async _collectTools(authContext, clientIp, rpcCtx) {
    const authorized = this._getAuthorizedPlugins(authContext);
    /** @type {Array<{ plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, tools: Array<Record<string, unknown>> }>} */
    const perPlugin = await Promise.all(
      authorized.map(async ({ plugin, svcAuthContext }) => {
        /** @type {Array<Record<string, unknown>>} */
        const collected = [];
        /** @type {string | undefined} */
        let cursor;
        for (let page = 0; page < 10; page += 1) {
          const reply = await this._invokePluginRpc(
            plugin,
            {
              jsonrpc: '2.0',
              id: `tools-${plugin.id}-${page}`,
              method: 'tools/list',
              params: cursor ? { cursor } : {},
            },
            svcAuthContext,
            clientIp,
            'POST',
            '/mcp',
            rpcCtx
          );
          const result = /** @type {{ tools?: Array<Record<string, unknown>>, nextCursor?: string } | undefined} */ (
            reply?.result
          );
          if (Array.isArray(result?.tools)) {
            collected.push(...result.tools);
          }
          if (!result?.nextCursor) break;
          cursor = result.nextCursor;
        }
        return { plugin, svcAuthContext, tools: collected };
      })
    );

    /** @type {Map<string, number>} */
    const nameCounts = new Map();
    for (const entry of perPlugin) {
      for (const tool of entry.tools) {
        const name = String(tool.name || '');
        if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      }
    }

    /** @type {Array<Record<string, unknown>>} */
    const tools = [];
    /** @type {Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }>} */
    const routeMap = new Map();

    for (const entry of perPlugin) {
      for (const tool of entry.tools) {
        const originalName = String(tool.name || '');
        if (!originalName) continue;
        const collides = (nameCounts.get(originalName) ?? 0) > 1;
        const exposedName = collides ? `${entry.plugin.id}_${originalName}` : originalName;
        tools.push(collides ? { ...tool, name: exposedName } : tool);
        routeMap.set(exposedName, {
          plugin: entry.plugin,
          svcAuthContext: entry.svcAuthContext,
          originalName,
        });
      }
    }

    return { tools, routeMap };
  }

  /**
   * Collects resources or resourceTemplates across authorized plugins.
   *
   * @param {'resources/list' | 'resources/templates/list'} method
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} rpcCtx
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async _collectResources(method, authContext, clientIp, rpcCtx) {
    const authorized = this._getAuthorizedPlugins(authContext);
    const key = method === 'resources/templates/list' ? 'resourceTemplates' : 'resources';
    const items = [];
    const results = await Promise.all(
      authorized.map(async ({ plugin, svcAuthContext }) => {
        const reply = await this._invokePluginRpc(
          plugin,
          { jsonrpc: '2.0', id: `${method}-${plugin.id}`, method, params: {} },
          svcAuthContext,
          clientIp,
          'POST',
          '/mcp',
          rpcCtx
        );
        return { plugin, list: /** @type {Record<string, unknown> | undefined} */ (reply?.result)?.[key] };
      })
    );
    for (const { plugin, list } of results) {
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === 'object') {
            if (typeof item.uri === 'string') {
              this._resourceOwners.set(item.uri, plugin.id);
            }
            items.push(item);
          }
        }
      }
    }
    return items;
  }

  /**
   * Collects prompts across authorized plugins, disambiguating collisions.
   *
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} rpcCtx
   * @returns {Promise<{ prompts: Array<Record<string, unknown>>, routeMap: Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }> }>}
   */
  async _collectPrompts(authContext, clientIp, rpcCtx) {
    const authorized = this._getAuthorizedPlugins(authContext);
    const perPlugin = await Promise.all(
      authorized.map(async ({ plugin, svcAuthContext }) => {
        const reply = await this._invokePluginRpc(
          plugin,
          { jsonrpc: '2.0', id: `prompts-${plugin.id}`, method: 'prompts/list', params: {} },
          svcAuthContext,
          clientIp,
          'POST',
          '/mcp',
          rpcCtx
        );
        const list = /** @type {{ prompts?: Array<Record<string, unknown>> } | undefined} */ (reply?.result)?.prompts;
        return { plugin, svcAuthContext, prompts: Array.isArray(list) ? list : [] };
      })
    );

    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const entry of perPlugin) {
      for (const p of entry.prompts) {
        const n = String(p.name || '');
        if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
      }
    }

    /** @type {Array<Record<string, unknown>>} */
    const prompts = [];
    /** @type {Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }>} */
    const routeMap = new Map();
    for (const entry of perPlugin) {
      for (const p of entry.prompts) {
        const originalName = String(p.name || '');
        if (!originalName) continue;
        const collides = (counts.get(originalName) ?? 0) > 1;
        const exposedName = collides ? `${entry.plugin.id}_${originalName}` : originalName;
        prompts.push(collides ? { ...p, name: exposedName } : p);
        routeMap.set(exposedName, {
          plugin: entry.plugin,
          svcAuthContext: entry.svcAuthContext,
          originalName,
        });
      }
    }
    return { prompts, routeMap };
  }

  /**
   * @override
   * @param {Record<string, unknown>} rpc
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {string} httpMethod
   * @param {string} rawPath
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} [rpcCtx]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async _dispatchRpc(rpc, authContext, clientIp, httpMethod, rawPath, rpcCtx = {}) {
    const id = rpc.id ?? null;
    const method = String(rpc.method || '');
    const params = /** @type {Record<string, unknown>} */ (rpc.params ?? {});

    if (method === 'tools/list') {
      try {
        const { tools } = await this._collectTools(authContext, clientIp, rpcCtx);
        const page = paginate(tools, typeof params.cursor === 'string' ? params.cursor : undefined, this.toolsPageSize);
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    if (method === 'tools/call') {
      const toolName = String(params.name || '');
      const { routeMap } = await this._collectTools(authContext, clientIp, rpcCtx);
      const target = routeMap.get(toolName);
      if (!target) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Unknown or unauthorized tool: ${toolName}` }],
            isError: true,
          },
        };
      }
      const forwarded = await this._invokePluginRpc(
        target.plugin,
        { ...rpc, params: { ...params, name: target.originalName } },
        target.svcAuthContext,
        clientIp,
        httpMethod,
        rawPath,
        rpcCtx
      );
      return forwarded
        ? { ...forwarded, id }
        : { jsonrpc: '2.0', id, error: { code: -32603, message: `Empty response from "${target.plugin.id}".` } };
    }

    if (method === 'resources/list') {
      const resources = await this._collectResources('resources/list', authContext, clientIp, rpcCtx);
      const page = paginate(
        resources,
        typeof params.cursor === 'string' ? params.cursor : undefined,
        this.toolsPageSize
      );
      return {
        jsonrpc: '2.0',
        id,
        result: { resources: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      };
    }

    if (method === 'resources/templates/list') {
      const templates = await this._collectResources('resources/templates/list', authContext, clientIp, rpcCtx);
      const page = paginate(
        templates,
        typeof params.cursor === 'string' ? params.cursor : undefined,
        this.toolsPageSize
      );
      return {
        jsonrpc: '2.0',
        id,
        result: { resourceTemplates: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      };
    }

    if (method === 'resources/read') {
      const uri = String(params.uri || '');
      const authorized = this._getAuthorizedPlugins(authContext);
      let ownerId = this._resourceOwners.get(uri) ?? null;
      if (!ownerId) {
        await this._collectResources('resources/list', authContext, clientIp, rpcCtx);
        ownerId = this._resourceOwners.get(uri) ?? null;
      }
      const candidates = ownerId ? authorized.filter((a) => a.plugin.id === ownerId) : authorized;
      for (const { plugin, svcAuthContext } of candidates) {
        const reply = await this._invokePluginRpc(plugin, rpc, svcAuthContext, clientIp, httpMethod, rawPath, rpcCtx);
        if (reply && !reply.error) {
          return { ...reply, id };
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Resource not found or unauthorized: ${uri}` },
      };
    }

    if (method === 'prompts/list') {
      const { prompts } = await this._collectPrompts(authContext, clientIp, rpcCtx);
      const page = paginate(prompts, typeof params.cursor === 'string' ? params.cursor : undefined, this.toolsPageSize);
      return {
        jsonrpc: '2.0',
        id,
        result: { prompts: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      };
    }

    if (method === 'prompts/get') {
      const promptName = String(params.name || '');
      const { routeMap } = await this._collectPrompts(authContext, clientIp, rpcCtx);
      const target = routeMap.get(promptName);
      if (!target) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown or unauthorized prompt: ${promptName}` },
        };
      }
      const reply = await this._invokePluginRpc(
        target.plugin,
        { ...rpc, params: { ...params, name: target.originalName } },
        target.svcAuthContext,
        clientIp,
        httpMethod,
        rawPath,
        rpcCtx
      );
      return reply
        ? { ...reply, id }
        : { jsonrpc: '2.0', id, error: { code: -32603, message: `Empty response from "${target.plugin.id}".` } };
    }

    return super._dispatchRpc(rpc, authContext, clientIp, httpMethod, rawPath, rpcCtx);
  }
}
