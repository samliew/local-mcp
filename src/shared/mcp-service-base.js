// @ts-check
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
import { formatAuditArgs, redactInlineCredentials } from './audit-log.js';
import { DEFAULT_PAGE_SIZE, paginate } from './cursor.js';
import { Semaphore } from './perf.js';
import { extractClientIp } from './rate-limiter.js';
import { validateWithZod, zodToToolInputSchema } from './schemas.js';
import { TelemetryTracker } from './telemetry.js';

/** MCP protocol revisions supported across services, newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);

/** MCP logging levels (RFC 5424), least to most severe. */
export const LOG_LEVELS = Object.freeze([
  'debug',
  'info',
  'notice',
  'warning',
  'error',
  'critical',
  'alert',
  'emergency',
]);

/**
 * Negotiates the MCP protocol version against `SUPPORTED_PROTOCOL_VERSIONS`.
 *
 * @param {unknown} requested
 * @returns {string}
 */
export function negotiateProtocolVersion(requested) {
  const v = typeof requested === 'string' ? requested : '';
  return SUPPORTED_PROTOCOL_VERSIONS.includes(v) ? v : SUPPORTED_PROTOCOL_VERSIONS[0];
}

/**
 * Selects the best supported compression encoding (`br` or `gzip`) from `Accept-Encoding`.
 *
 * @param {string | string[] | undefined} acceptEncoding
 * @returns {'br' | 'gzip' | null}
 */
export function selectResponseEncoding(acceptEncoding) {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : String(acceptEncoding ?? '');
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [token, ...params] = trimmed.split(';').map((s) => s.trim().toLowerCase());
    let q = 1;
    for (const p of params) {
      if (p.startsWith('q=')) {
        const parsed = Number.parseFloat(p.slice(2));
        if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
      }
    }
    if (q <= 0) continue;
    if (token === 'br') brQ = Math.max(brQ, q);
    else if (token === 'gzip') gzipQ = Math.max(gzipQ, q);
  }
  if (brQ === 0 && gzipQ === 0) return null;
  return brQ >= gzipQ ? 'br' : 'gzip';
}

/**
 * Sends a JSON HTTP response, applying Brotli or Gzip compression when beneficial (>= 512 bytes).
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 */
export async function sendCompressedJson(req, res, statusCode, payload) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const encoding = raw.length >= 512 ? selectResponseEncoding(req.headers['accept-encoding']) : null;
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  let out = raw;
  if (encoding === 'br') {
    out = await brotliCompressAsync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    headers['content-encoding'] = 'br';
    headers.vary = 'Accept-Encoding';
  } else if (encoding === 'gzip') {
    out = await gzipAsync(raw, { level: 6 });
    headers['content-encoding'] = 'gzip';
    headers.vary = 'Accept-Encoding';
  }
  headers['content-length'] = String(out.length);
  res.writeHead(statusCode, headers);
  res.end(out);
}

/**
 * Reads an HTTP request body up to `maxBytes`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
export async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (/** @type {Error | null} */ err, /** @type {string} */ value = '') => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        finish(new Error('JSON-RPC payload too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.on('close', () => {
      if (!settled) finish(new Error('Client disconnected before completing JSON-RPC body'));
    });
  });
}

/**
 * Rejects as soon as `signal` aborts, otherwise settles with `promise`.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
export function raceAbort(promise, signal) {
  promise.catch(() => {});
  if (signal.aborted) return Promise.reject(new Error('Request cancelled.'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Request cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

/**
 * Per-request transport hooks threaded into JSON-RPC dispatch.
 *
 * @typedef {Object} RpcContext
 * @property {string} [sessionKey] Stable per-client key used for `notifications/cancelled` and `logging/setLevel`.
 * @property {AbortSignal} [signal] Aborted when the HTTP connection closes before a reply is sent.
 * @property {(message: Record<string, unknown>) => void} [notify] Pushes a server notification to the requesting client.
 */

/**
 * Generic MCP tool entry registered on {@link McpServiceBase}.
 *
 * @typedef {Object} McpToolEntry
 * @property {string} name
 * @property {string} [title]
 * @property {string} category
 * @property {string} requiredScope
 * @property {string} description
 * @property {Record<string, unknown>} inputSchema
 * @property {import('zod').ZodTypeAny} [zodSchema]
 * @property {Record<string, unknown>} [outputSchema]
 * @property {Record<string, unknown>} [_meta]
 * @property {{ readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean }} [annotations]
 * @property {boolean} [isTaskAgentTool]
 * @property {boolean} [readOnlyAllowed]
 * @property {(args: Record<string, unknown>, ctx: any) => Promise<unknown>} handler
 */

/**
 * @typedef {Object} McpUiResourceEntry
 * @property {string} uri
 * @property {string} name
 * @property {string} [title]
 * @property {string} description
 * @property {string} mimeType
 * @property {() => string | null} loadHtml
 */

/**
 * Shared in-process MCP server base implementing `McpServicePlugin` transport, JSON-RPC dispatch,
 * protocol-version negotiation, `tools/list` pagination, `outputSchema`/`structuredContent`,
 * `notifications/progress`, `notifications/cancelled`, per-session `logging/setLevel`,
 * `GET /<prefix>/mcp` + legacy `/sse` streams, `Semaphore` concurrency limits, and Brotli/Gzip compression.
 */
export class McpServiceBase {
  /**
   * @param {{
   *   id: string,
   *   name: string,
   *   description: string,
   *   routePrefix: string,
   *   dashboardPath?: string,
   *   scopes: string[],
   *   version?: string,
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   isGlobalReadOnly?: () => boolean,
   *   auditLog?: import('./audit-log.js').AuditLog | null,
   *   approvalQueue?: import('./approval-queue.js').ApprovalQueue | null,
   *   llmRouter?: import('./llm-providers.js').LlmProviderRouter | null,
   *   maxConcurrentTools?: number,
   *   toolsPageSize?: number,
   * }} options
   */
  constructor(options) {
    this.id = options.id;
    this.name = options.name;
    this.description = options.description;
    this.routePrefix = options.routePrefix;
    this.dashboardPath = options.dashboardPath ?? options.routePrefix;
    this.scopes = [...options.scopes];
    this.serverVersion = options.version ?? '0.10.0';

    this.enabled = options.enabled ?? true;
    this.trayEnabled = options.trayEnabled ?? true;
    this.readOnly = options.readOnly ?? false;
    this._isGlobalReadOnly = options.isGlobalReadOnly ?? (() => false);
    this._auditLog = options.auditLog ?? null;
    this._approvalQueue = options.approvalQueue ?? null;
    this._llmRouter = options.llmRouter ?? null;
    this._taskAgentAvailable = false;

    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = this.enabled ? 'running' : 'stopped';
    /** @type {string | null} */
    this.lastError = null;

    this._telemetryTracker = new TelemetryTracker();
    this._totalRequests = 0;
    /** @type {Map<string, number>} */
    this._activeSessions = new Map();
    /** @type {Map<string, import('node:http').ServerResponse>} */
    this._sseClients = new Map();
    /** @type {Map<string, string>} */
    this._sseClientOwners = new Map();
    /** @type {Map<string, AbortController>} */
    this._inflight = new Map();
    /** @type {Map<string, McpToolEntry>} */
    this._tools = new Map();
    /** @type {Map<string, McpUiResourceEntry>} */
    this._uiResources = new Map();
    /** @type {Set<string>} */
    this.disabledTools = new Set();

    this.toolsPageSize = options.toolsPageSize ?? DEFAULT_PAGE_SIZE;
    this._toolLimiter = new Semaphore(options.maxConcurrentTools ?? 8);
    this._logLevel = 'info';
    /** @type {Map<string, string>} */
    this._sessionLogLevels = new Map();
  }

  /** @param {McpToolEntry} tool */
  registerTool(tool) {
    if (tool.zodSchema && !tool.inputSchema) {
      tool.inputSchema = zodToToolInputSchema(tool.zodSchema);
    }
    this._tools.set(tool.name, tool);
  }

  /**
   * Registers an MCP App `ui://` resource served via `resources/list` and `resources/read`.
   *
   * @param {{ uri: string, name: string, title?: string, description: string, loadHtml: () => string | null }} resource
   */
  registerUiResource(resource) {
    this._uiResources.set(resource.uri, {
      uri: resource.uri,
      name: resource.name,
      title: resource.title ?? resource.name,
      description: resource.description,
      mimeType: 'text/html;profile=mcp-app',
      loadHtml: resource.loadHtml,
    });
  }

  /**
   * Lists registered MCP App `ui://` resources whose HTML bundle is available.
   *
   * @returns {Array<Record<string, unknown>>}
   */
  _listUiResources() {
    /** @type {Array<Record<string, unknown>>} */
    const out = [];
    for (const res of this._uiResources.values()) {
      if (!res.loadHtml()) continue;
      out.push({
        uri: res.uri,
        name: res.name,
        title: res.title ?? res.name,
        description: res.description,
        mimeType: res.mimeType,
        _meta: { ui: { prefersBorder: false } },
      });
    }
    return out;
  }

  /**
   * Reads a registered `ui://` resource by URI, returning `null` if unknown.
   *
   * @param {string} uri
   * @returns {{ ok: true, contents: Array<Record<string, unknown>> } | { ok: false, code: number, message: string } | null}
   */
  _readUiResource(uri) {
    const res = this._uiResources.get(uri);
    if (!res) return null;
    const html = res.loadHtml();
    if (!html) {
      return { ok: false, code: -32603, message: `MCP App bundle for "${uri}" is not built.` };
    }
    return {
      ok: true,
      contents: [
        {
          uri: res.uri,
          mimeType: res.mimeType,
          text: html,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  }

  /** @returns {Promise<void>} */
  async start() {
    this.state = this.enabled ? 'running' : 'stopped';
    this.lastError = null;
  }

  /** @returns {Promise<void>} */
  async stop() {
    for (const ac of this._inflight.values()) {
      ac.abort(new Error('Service stopped.'));
    }
    this._inflight.clear();
    for (const res of this._sseClients.values()) {
      if (!res.writableEnded) res.end();
    }
    this._sseClients.clear();
    this.state = 'stopped';
  }

  /** @returns {Promise<void>} */
  async quickRestart() {
    this.state = this.enabled ? 'running' : 'stopped';
    this.notifyToolsListChanged();
  }

  /** @returns {Promise<void>} */
  async fullRestart() {
    await this.stop();
    await this.start();
    this.notifyToolsListChanged();
  }

  /** Notifies connected MCP clients that the active tool list changed. */
  notifyToolsListChanged() {
    this._broadcast({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }

  /** Notifies connected MCP clients that the resource list changed. */
  notifyResourcesListChanged() {
    this._broadcast({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
  }

  /**
   * Emits an MCP `notifications/message` log entry when `level` meets the session (or default) threshold.
   *
   * @param {string} level
   * @param {unknown} data
   * @param {string} [sessionKey]
   */
  _log(level, data, sessionKey) {
    const threshold = (sessionKey && this._sessionLogLevels.get(sessionKey)) || this._logLevel;
    if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(threshold)) return;
    const msg = {
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level, logger: this.id, data },
    };
    if (sessionKey) {
      if (this._sseClients.has(sessionKey)) {
        const res = this._sseClients.get(sessionKey);
        if (res && !res.writableEnded && !res.destroyed) {
          try {
            res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
          } catch {
            this._sseClients.delete(sessionKey);
            this._sseClientOwners.delete(sessionKey);
          }
        }
        return;
      }
      // Streamable HTTP sessionKey is `callerIdentity` or `callerIdentity:mcpSessionId`.
      // Deliver only to SSE streams owned by the same callerIdentity (never cross-client).
      const payload = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
      for (const [id, res] of this._sseClients.entries()) {
        const owner = this._sseClientOwners.get(id);
        if (!owner || (owner !== sessionKey && !sessionKey.startsWith(`${owner}:`))) continue;
        if (res.writableEnded || res.destroyed) {
          this._sseClients.delete(id);
          this._sseClientOwners.delete(id);
          continue;
        }
        try {
          res.write(payload);
        } catch {
          this._sseClients.delete(id);
          this._sseClientOwners.delete(id);
        }
      }
      return;
    }
    this._broadcast(msg);
  }

  /**
   * Pushes a JSON-RPC notification to every connected SSE / Streamable HTTP GET stream.
   *
   * @param {Record<string, unknown>} message
   */
  _broadcast(message) {
    const payload = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
    for (const [id, res] of this._sseClients.entries()) {
      if (res.writableEnded || res.destroyed) {
        this._sseClients.delete(id);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        this._sseClients.delete(id);
      }
    }
  }

  /**
   * Records or refreshes an active non-SSE MCP session key.
   *
   * @param {string} sessionKey
   */
  _touchSession(sessionKey) {
    if (!sessionKey || this._sseClients.has(sessionKey)) return;
    if (this._activeSessions.has(sessionKey)) {
      this._activeSessions.delete(sessionKey);
    } else if (this._activeSessions.size >= 500) {
      const oldest = this._activeSessions.keys().next().value;
      if (oldest !== undefined) this._activeSessions.delete(oldest);
    }
    this._activeSessions.set(sessionKey, Date.now());
  }

  /**
   * Prunes inactive non-SSE sessions older than 30 minutes and returns total active sessions.
   *
   * @returns {number}
   */
  _countActiveSessions() {
    const cutoff = Date.now() - 30 * 60_000;
    for (const [key, ts] of this._activeSessions.entries()) {
      if (ts < cutoff) this._activeSessions.delete(key);
    }
    return this._sseClients.size + this._activeSessions.size;
  }

  /** @returns {import('./service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      state: this.state,
      port: null,
      routePrefix: this.routePrefix,
      dashboardPath: this.dashboardPath,
      trayEnabled: this.trayEnabled,
      lastError: this.lastError,
      totalRequests: this._totalRequests,
      activeSessions: this._countActiveSessions(),
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
      },
    };
  }

  /**
   * Lists all registered tools with their categories and optional Read-Only override flags.
   *
   * @returns {Array<{ name: string, category: string, readOnlyAllowed?: boolean }>}
   */
  listRegisteredTools() {
    return Array.from(this._tools.values()).map((t) => ({
      name: t.name,
      category: t.category,
      ...(t.readOnlyAllowed ? { readOnlyAllowed: true } : {}),
    }));
  }

  /**
   * Returns extra (Task Agent & MCP App panel) tools and whether each is currently active.
   *
   * @returns {Array<{ name: string, title: string, category: 'combo' | 'agent' | 'app' | 'operator', active: boolean, reason: string }>}
   */
  getExtraToolsStatus() {
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    /** @type {Array<{ name: string, title: string, category: 'combo' | 'agent' | 'app' | 'operator', active: boolean, reason: string }>} */
    const out = [];
    for (const t of this._tools.values()) {
      const isAgent = Boolean(t.isTaskAgentTool);
      const isApp = Boolean(t._meta && typeof t._meta === 'object' && 'ui' in t._meta);
      if (!isAgent && !isApp) continue;
      const disabledByToggle = this.disabledTools.has(t.name);
      const blockedByReadOnly =
        effectiveReadOnly && t.category !== 'read' && t.category !== 'web' && !t.readOnlyAllowed;
      const agentUnavailable = isAgent && !this._taskAgentAvailable;
      const active = !disabledByToggle && !blockedByReadOnly && !agentUnavailable;
      const reason = disabledByToggle
        ? 'Disabled in Per-Tool Access'
        : blockedByReadOnly
          ? 'Disabled in Read-Only Mode'
          : agentUnavailable
            ? 'No enabled AI provider'
            : 'Active';
      out.push({
        name: t.name,
        title: t.title || t.name,
        category: isAgent ? 'agent' : 'app',
        active,
        reason,
      });
    }
    return out;
  }

  /**
   * Refreshes cached Task Agent availability prior to `tools/list`.
   *
   * @returns {Promise<void>}
   */
  async _beforeListTools() {
    if (!this._llmRouter) {
      this._taskAgentAvailable = false;
      return;
    }
    this._taskAgentAvailable = await this._llmRouter.hasAvailableProvider(this.id).catch(() => false);
  }

  /**
   * Override in subclasses to filter tools in `tools/list`.
   *
   * @param {McpToolEntry} tool
   * @param {string[] | undefined} grantedScopes
   * @returns {boolean}
   */
  _isToolVisible(tool, grantedScopes) {
    if (this.disabledTools.has(tool.name)) return false;
    if (tool.isTaskAgentTool && !this._taskAgentAvailable) return false;
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    if (effectiveReadOnly && tool.category !== 'read' && tool.category !== 'web' && !tool.readOnlyAllowed) {
      return false;
    }
    if (grantedScopes && !grantedScopes.includes(tool.requiredScope)) return false;
    return true;
  }

  /**
   * Override in subclasses to supply an `outputSchema` for a tool.
   *
   * @param {McpToolEntry} tool
   * @returns {Record<string, unknown> | undefined}
   */
  _getToolOutputSchema(tool) {
    return tool.outputSchema;
  }

  /**
   * Lists currently enabled MCP tools.
   *
   * @param {string[]} [grantedScopes]
   * @returns {Array<{ name: string, description: string, inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown>, annotations?: { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean } }>}
   */
  listActiveTools(grantedScopes) {
    /** @type {Array<{ name: string, description: string, inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown>, annotations?: { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean } }>} */
    const out = [];
    for (const t of this._tools.values()) {
      if (!this._isToolVisible(t, grantedScopes)) continue;
      const outputSchema = this._getToolOutputSchema(t);
      out.push({
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.annotations ? { annotations: t.annotations } : {}),
        ...(t._meta ? { _meta: t._meta } : {}),
        ...(t.readOnlyAllowed ? { readOnlyAllowed: true } : {}),
        ...(outputSchema ? { outputSchema } : {}),
      });
    }
    return out;
  }

  /**
   * Override in subclasses to build the `ctx` argument passed to tool handlers.
   *
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, scopes?: string[], isLocalhost?: boolean, toolProfile?: string }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    return {
      getSecurity: () => ({
        readOnly: this.readOnly || this._isGlobalReadOnly(),
      }),
      isLocalhost: Boolean(runtime.isLocalhost),
      ...(runtime.toolProfile ? { toolProfile: runtime.toolProfile } : {}),
      ...(Array.isArray(/** @type {{ scopes?: string[] }} */ (runtime).scopes)
        ? { scopes: /** @type {{ scopes?: string[] }} */ (runtime).scopes }
        : {}),
      ...(runtime.signal ? { signal: runtime.signal } : {}),
      ...(runtime.progress ? { reportProgress: runtime.progress } : {}),
    };
  }

  /**
   * Override in subclasses to sanitize sensitive tool arguments (such as pre-signed download URLs)
   * prior to recording audit entries or approval summaries.
   *
   * @param {string} _toolName
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  _sanitizeAuditArgs(_toolName, args) {
    return args;
  }

  /**
   * Public helper invoked by REST/Gateway layers to apply per-service argument sanitization.
   *
   * @param {string} toolName
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  sanitizeAuditArgs(toolName, args) {
    return this._sanitizeAuditArgs(toolName, args);
  }

  /**
   * Override in subclasses to update counters or telemetry after a tool finishes.
   *
   * @param {McpToolEntry} _tool
   * @param {unknown} _result
   */
  _onToolExecuted(_tool, _result) {}

  /**
   * Override in subclasses to advertise MCP capabilities (`resources`, `prompts`, `completions`, etc.).
   *
   * @returns {Record<string, unknown>}
   */
  _getServerCapabilities() {
    return {
      tools: { listChanged: true },
      ...(this._uiResources.size > 0 ? { resources: { listChanged: true } } : {}),
      logging: {},
    };
  }

  /**
   * Override in subclasses to handle `resources/*`, `prompts/*`, or `completion/complete`.
   * Return `undefined` if the method is not handled.
   *
   * @param {unknown} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[], isLocalhost?: boolean, toolProfile?: string }} _authContext
   * @param {RpcContext} _rpcCtx
   * @returns {Promise<Record<string, unknown> | undefined>}
   */
  async _handleExtendedRpc(id, method, params, _authContext, _rpcCtx) {
    if (this._uiResources.size === 0) return undefined;
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: this._listUiResources() } };
    }
    if (method === 'resources/templates/list') {
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    }
    if (method === 'resources/read') {
      const uri = typeof params.uri === 'string' ? params.uri : '';
      const readRes = this._readUiResource(uri);
      if (!readRes) {
        return { jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${uri || '(empty)'}` } };
      }
      if (!readRes.ok) {
        return { jsonrpc: '2.0', id, error: { code: readRes.code, message: readRes.message } };
      }
      return { jsonrpc: '2.0', id, result: { contents: readRes.contents } };
    }
    return undefined;
  }

  /**
   * Formats a successful `tools/call` result into an MCP CallToolResult.
   * Subclasses may override to emit native `image` blocks alongside `structuredContent`.
   *
   * @param {unknown} result
   * @returns {Record<string, unknown>}
   */
  _formatToolResult(result) {
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      ...(result && typeof result === 'object' && !Array.isArray(result)
        ? { structuredContent: /** @type {Record<string, unknown>} */ (result) }
        : {}),
      isError: false,
    };
  }

  /**
   * Executes a single tool by name with scope, Read-Only, concurrency, and abort checks.
   *
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ scopes: string[] }} authContext
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void }} [runtime]
   * @returns {Promise<unknown>}
   */
  async callTool(name, args, authContext, runtime = {}) {
    const tool = this._tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool "${name}".`);
    }
    if (this.disabledTools.has(tool.name)) {
      throw new Error(`Tool "${name}" is disabled in ${this.name} settings.`);
    }
    if (tool.isTaskAgentTool && this._llmRouter) {
      const ready = await this._llmRouter.hasAvailableProvider(this.id).catch(() => false);
      if (!ready) {
        throw new Error(`Task Agent is disabled or no LLM provider is available for ${this.name}.`);
      }
    }
    if (!authContext.scopes.includes(tool.requiredScope)) {
      throw new Error(`Insufficient scope: "${name}" requires "${tool.requiredScope}".`);
    }
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    if (effectiveReadOnly && tool.category !== 'read' && tool.category !== 'web' && !tool.readOnlyAllowed) {
      throw new Error(`Tool "${name}" is blocked in Read-Only mode.`);
    }
    let validatedArgs = args;
    if (tool.zodSchema) {
      const check = validateWithZod(tool.zodSchema, args);
      if (!check.ok) {
        const err = new Error(`Invalid arguments for "${name}": ${check.error}`);
        /** @type {Error & { code?: number }} */ (err).code = -32602;
        throw err;
      }
      validatedArgs = /** @type {Record<string, unknown>} */ (check.data);
    }
    const authMeta = /** @type {{ scopes: string[], isLocalhost?: boolean, toolProfile?: string }} */ (authContext);
    const running = this._toolLimiter.run(
      () =>
        tool.handler(
          validatedArgs,
          this._buildToolContext({
            ...runtime,
            scopes: authMeta.scopes,
            isLocalhost: Boolean(authMeta.isLocalhost),
            toolProfile: authMeta.toolProfile,
          })
        ),
      runtime.signal
    );
    const result = runtime.signal ? await raceAbort(running, runtime.signal) : await running;
    this._onToolExecuted(tool, result);
    return result;
  }

  /**
   * Evaluates a single JSON-RPC message and returns `{ jsonrpc, id, result|error }`, or `null` for notifications.
   *
   * @param {Record<string, unknown>} rpc
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string }} authContext
   * @param {string} clientIp
   * @param {string} httpMethod
   * @param {string} rawPath
   * @param {RpcContext} [rpcCtx]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async _dispatchRpc(rpc, authContext, clientIp, httpMethod, rawPath, rpcCtx = {}) {
    this._totalRequests++;
    if (rpcCtx.sessionKey) {
      this._touchSession(rpcCtx.sessionKey);
    }
    const id = rpc.id ?? null;
    const method = String(rpc.method || '');
    const params = /** @type {Record<string, unknown>} */ (rpc.params ?? {});
    const isNotification = rpc.id === undefined;

    if (method === 'notifications/cancelled') {
      const key = `${rpcCtx.sessionKey ?? ''}:${String(params.requestId)}`;
      this._inflight.get(key)?.abort();
      return null;
    }

    if (isNotification || method === 'notifications/initialized') {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: this._getServerCapabilities(),
          serverInfo: { name: this.name, version: this.serverVersion },
        },
      };
    }

    if (method === 'logging/setLevel') {
      const level = String(params.level ?? '');
      if (!LOG_LEVELS.includes(level)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid log level "${level}".` } };
      }
      if (rpcCtx.sessionKey) {
        this._sessionLogLevels.set(rpcCtx.sessionKey, level);
      } else {
        this._logLevel = level;
      }
      return { jsonrpc: '2.0', id, result: {} };
    }

    const extended = await this._handleExtendedRpc(id, method, params, authContext, rpcCtx);
    if (extended !== undefined) {
      return extended;
    }

    if (method === 'tools/list') {
      try {
        await this._beforeListTools();
        const toolsPage = paginate(
          this.listActiveTools(authContext.scopes),
          typeof params.cursor === 'string' ? params.cursor : undefined,
          this.toolsPageSize
        );
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: toolsPage.page, ...(toolsPage.nextCursor ? { nextCursor: toolsPage.nextCursor } : {}) },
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
      const startedAt = Date.now();
      const toolName = String(params.name || '');
      const toolArgs = /** @type {Record<string, unknown>} */ (params.arguments ?? {});
      const abort = new AbortController();
      const inflightKey = id === null ? null : `${rpcCtx.sessionKey ?? ''}:${String(id)}`;
      if (inflightKey) this._inflight.set(inflightKey, abort);
      rpcCtx.signal?.addEventListener('abort', () => abort.abort(), { once: true });
      if (rpcCtx.signal?.aborted) abort.abort();
      const progressToken = /** @type {{ progressToken?: string | number } | undefined} */ (params._meta)
        ?.progressToken;
      /** @type {((progress: number, total?: number, message?: string) => void) | undefined} */
      const progress =
        progressToken === undefined || !rpcCtx.notify
          ? undefined
          : (value, total, message) =>
              rpcCtx.notify?.({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress: value,
                  ...(total === undefined ? {} : { total }),
                  ...(message ? { message } : {}),
                },
              });
      try {
        const result = await this.callTool(toolName, toolArgs, authContext, { signal: abort.signal, progress });
        const durationMs = Date.now() - startedAt;
        this._telemetryTracker.recordRequest(durationMs, toolName);
        const sanitizedArgs = this._sanitizeAuditArgs(toolName, toolArgs);
        const formattedArgs = formatAuditArgs(sanitizedArgs);
        this._auditLog?.record({
          clientIp,
          httpMethod,
          transport: /** @type {any} */ (this.id),
          path: rawPath,
          rpcMethod: 'tools/call',
          toolName,
          argsSummary: formattedArgs.argsSummary,
          argsPayload: formattedArgs.argsPayload,
          statusCode: 200,
          durationMs,
          outcome: 'allowed',
          note: null,
        });
        this._log('debug', `tools/call ${toolName} ok in ${durationMs}ms`, rpcCtx.sessionKey);
        return {
          jsonrpc: '2.0',
          id,
          result: this._formatToolResult(result),
        };
      } catch (err) {
        const msg = redactInlineCredentials(err instanceof Error ? err.message : String(err));
        const durationMs = Date.now() - startedAt;
        this._telemetryTracker.recordRequest(durationMs, toolName);
        const blocked =
          msg.includes('Secret Guard') ||
          msg.includes('Read-Only') ||
          msg.includes('Insufficient scope') ||
          msg.includes('denied') ||
          msg.includes('Approval');
        const sanitizedArgs = this._sanitizeAuditArgs(toolName, toolArgs);
        const formattedArgs = formatAuditArgs(sanitizedArgs);
        this._auditLog?.record({
          clientIp,
          httpMethod,
          transport: /** @type {any} */ (this.id),
          path: rawPath,
          rpcMethod: 'tools/call',
          toolName,
          argsSummary: formattedArgs.argsSummary,
          argsPayload: formattedArgs.argsPayload,
          statusCode: 200,
          durationMs,
          outcome: blocked ? 'policy_blocked' : 'error',
          note: msg,
        });
        this._log(blocked ? 'warning' : 'error', `tools/call ${toolName} failed: ${msg}`, rpcCtx.sessionKey);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: msg }],
            isError: true,
          },
        };
      } finally {
        if (inflightKey) this._inflight.delete(inflightKey);
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  /**
   * Handles authenticated MCP Streamable HTTP (`/mcp`) and Legacy SSE (`/sse`, `/messages`) requests.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} subPath
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }} authContext
   */
  async handleMcpRequest(req, res, subPath, authContext) {
    const httpMethod = (req.method || 'GET').toUpperCase();
    const clientIp = extractClientIp(req);

    // SSE streams: legacy (GET /<prefix>/sse) and Streamable HTTP server-to-client (GET /<prefix>/mcp)
    const isStreamableGet =
      subPath === '/mcp' && httpMethod === 'GET' && String(req.headers.accept ?? '').includes('text/event-stream');
    if ((subPath === '/sse' && httpMethod === 'GET') || isStreamableGet) {
      const sessionId = crypto.randomBytes(12).toString('hex');
      const tokenSeg = authContext.pathToken ? `/${encodeURIComponent(authContext.pathToken)}` : '';
      res.setTimeout(0);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      if (!isStreamableGet) {
        res.write(`event: endpoint\ndata: ${this.routePrefix}/messages${tokenSeg}?sessionId=${sessionId}\n\n`);
      } else {
        res.write(': connected\n\n');
      }
      const callerIdentity = authContext.keyId ?? authContext.clientId ?? clientIp;
      this._sseClients.set(sessionId, res);
      this._sseClientOwners.set(sessionId, callerIdentity);
      const keepalive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepalive);
          this._sseClients.delete(sessionId);
          this._sseClientOwners.delete(sessionId);
          return;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(keepalive);
          this._sseClients.delete(sessionId);
          this._sseClientOwners.delete(sessionId);
        }
      }, 25_000);
      keepalive.unref?.();
      const cleanupSse = () => {
        clearInterval(keepalive);
        this._sseClients.delete(sessionId);
        this._sseClientOwners.delete(sessionId);
      };
      res.on('error', cleanupSse);
      res.on('close', cleanupSse);
      req.on('close', cleanupSse);
      return;
    }

    if (subPath === '/mcp' && httpMethod === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if ((subPath !== '/mcp' && subPath !== '/messages') || httpMethod !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: `Use POST ${this.routePrefix}/mcp (or GET ${this.routePrefix}/sse + POST ${this.routePrefix}/messages).`,
        })
      );
      return;
    }

    /** @type {unknown} */
    let parsed;
    try {
      const raw = await readJsonBody(req);
      parsed = JSON.parse(raw);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
        })
      );
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Malformed request URL' }));
      return;
    }
    const sseSessionId = subPath === '/messages' ? reqUrl.searchParams.get('sessionId') : null;
    const sseRes = sseSessionId ? (this._sseClients.get(sseSessionId) ?? null) : null;
    if (subPath === '/messages' && (!sseRes || sseRes.writableEnded || sseRes.destroyed)) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Unknown or expired SSE session' }));
      return;
    }

    const rawMcpSession = req.headers['mcp-session-id'];
    const mcpSessionId = Array.isArray(rawMcpSession) ? rawMcpSession[0] : (rawMcpSession ?? null);
    const callerIdentity = authContext.keyId ?? authContext.clientId ?? clientIp;
    const sessionKey = sseSessionId ?? (mcpSessionId ? `${callerIdentity}:${mcpSessionId}` : callerIdentity);
    const connectionAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) connectionAbort.abort();
    });
    let streaming = false;
    let wantsStream = false;
    /** @param {Record<string, unknown>} msg */
    const notify = (msg) => {
      if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
        try {
          sseRes.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
        } catch {
          if (sseSessionId) this._sseClients.delete(sseSessionId);
        }
        return;
      }
      if (!wantsStream || res.writableEnded || res.destroyed) return;
      try {
        if (!streaming) {
          streaming = true;
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
            'x-content-type-options': 'nosniff',
          });
        }
        res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
      } catch {
        // Client went away; the abort signal handles cleanup.
      }
    };

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }));
        return;
      }
      if (parsed.length > 50) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Batch size exceeds limit (50).' },
          })
        );
        return;
      }
      const replies = [];
      for (const item of parsed) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const reply = await this._dispatchRpc(
            /** @type {Record<string, unknown>} */ (item),
            authContext,
            clientIp,
            httpMethod,
            `${this.routePrefix}${subPath}`,
            { sessionKey, signal: connectionAbort.signal, notify }
          );
          if (reply) replies.push(reply);
        } else {
          replies.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        }
      }
      if (replies.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
        try {
          for (const r of replies) {
            sseRes.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
          }
          res.writeHead(202);
          res.end();
          return;
        } catch {
          if (sseSessionId) this._sseClients.delete(sseSessionId);
          res.writeHead(410, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'SSE session closed' }));
          return;
        }
      }
      await sendCompressedJson(req, res, 200, replies);
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      await sendCompressedJson(req, res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    wantsStream =
      !sseRes &&
      String(req.headers.accept ?? '').includes('text/event-stream') &&
      /** @type {{ params?: { _meta?: { progressToken?: unknown } } }} */ (parsed).params?._meta?.progressToken !==
        undefined;
    const reply = await this._dispatchRpc(
      /** @type {Record<string, unknown>} */ (parsed),
      authContext,
      clientIp,
      httpMethod,
      `${this.routePrefix}${subPath}`,
      { sessionKey, signal: connectionAbort.signal, notify }
    );
    if (!reply) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (streaming && !res.writableEnded) {
      res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      res.end();
      return;
    }
    if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
      try {
        sseRes.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        res.writeHead(202);
        res.end();
        return;
      } catch {
        if (sseSessionId) this._sseClients.delete(sseSessionId);
        await sendCompressedJson(req, res, 410, { error: 'SSE session closed' });
        return;
      }
    }
    await sendCompressedJson(req, res, 200, reply);
  }
}
