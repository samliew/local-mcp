// @ts-check
import { getSharedOutputSchema } from './output-schemas.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyPolicyError, PolicyError } from './approval-guard.js';
import { formatAuditArgs, redactInlineCredentials } from './audit-log.js';
import { PACKAGE_VERSION } from './config.js';
import {
  DEFAULT_SECURITY_HEADERS,
  PayloadTooLargeError,
  readBoundedBody,
  sendCompressedJson,
  sendJson,
} from './http-utils.js';
import {
  formatJsonRpcError,
  McpSseSessionManager,
  negotiateProtocolVersion,
  selectResponseEncoding,
  SUPPORTED_PROTOCOL_VERSIONS,
} from './mcp-transport.js';
import { DEFAULT_PAGE_SIZE, paginate } from './cursor.js';
import { Semaphore } from './perf.js';
import { extractClientIp } from './rate-limiter.js';
import { jsonSchemaToZod, validateWithZod, zodToToolInputSchema } from './schemas.js';
import { TelemetryTracker } from './telemetry.js';
import { createSessionNonce } from './untrusted-content.js';

export {
  formatJsonRpcError,
  McpSseSessionManager,
  negotiateProtocolVersion,
  selectResponseEncoding,
  sendCompressedJson,
  SUPPORTED_PROTOCOL_VERSIONS,
};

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

/** Supported MCP toolset exposure profiles (`compact` hides high-verbosity optional tools to reduce token spend). */
export const VALID_TOOLSET_PROFILES = Object.freeze(['full', 'compact']);

/** Default tool-name prefixes hidden when `toolsetProfile === 'compact'`. */
export const DEFAULT_COMPACT_HIDDEN_PREFIXES = Object.freeze(['remote_desktop_', 'pdf_', 'git_']);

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

/** @type {ReadonlySet<string>} */
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Returns `true` when `key` is a prototype-pollution-sensitive object property name.
 *
 * @param {unknown} key
 * @returns {boolean}
 */
export function isUnsafeObjectKey(key) {
  return typeof key === 'string' && UNSAFE_OBJECT_KEYS.has(key);
}

/**
 * Safely parses `value` as a base-10 integer, falling back to `fallback` when non-numeric
 * or non-finite, then clamps the result to `[min, max]`.
 *
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampInt(value, min, max, fallback) {
  const safeFallback = Math.min(max, Math.max(min, Math.trunc(fallback)));
  if (value === null || value === undefined || typeof value === 'boolean') {
    return safeFallback;
  }
  let parsed = Number.NaN;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    parsed = trimmed === '' ? Number.NaN : Number(trimmed);
  }
  if (!Number.isFinite(parsed)) {
    return safeFallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/**
 * Creates a cached loader for an MCP App HTML panel relative to a module's `import.meta.url`.
 * Resolves `relPath` via `fileURLToPath`, caches UTF-8 contents after the first read,
 * and caches `null` when the file is missing or unreadable.
 *
 * @param {string} metaUrl
 * @param {string} relPath
 * @returns {() => string | null}
 */
export function createPanelHtmlLoader(metaUrl, relPath) {
  const fullPath = path.resolve(path.dirname(fileURLToPath(metaUrl)), relPath);
  /** @type {string | null | undefined} */
  let cached;
  return () => {
    if (cached !== undefined) return cached;
    try {
      cached = fs.readFileSync(fullPath, 'utf8');
    } catch {
      cached = null;
    }
    return cached;
  };
}

/**
 * Sleeps for `ms` milliseconds, rejecting early if `signal` aborts.
 * Cleans up both the timer and abort listener in `finally`, and intentionally
 * never calls `.unref()` on the timer (Node 22 awaited-promise safety).
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export async function sleepAbortable(ms, signal) {
  const abortError = () => {
    const reason = signal?.reason;
    if (reason instanceof Error && reason.name !== 'AbortError') return reason;
    return new Error('Task aborted by caller.');
  };
  if (signal?.aborted) throw abortError();
  const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {(() => void) | undefined} */
  let onAbort;
  try {
    await new Promise((resolve, reject) => {
      onAbort = () => reject(abortError());
      timer = setTimeout(resolve, delay);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Runs `workerFn` over `items` with bounded concurrency, preserving input order in the returned array.
 * Supports cooperative cancellation via `AbortSignal` and fail-fast scheduling via `stopOnError`.
 *
 * @template T
 * @template R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number, signal?: AbortSignal) => Promise<R> | R} workerFn
 * @param {{ signal?: AbortSignal, stopOnError?: boolean }} [options]
 * @returns {Promise<R[]>}
 */
export async function runWithConcurrency(items, concurrency, workerFn, options = {}) {
  const { signal, stopOnError = false } = options;
  const list = Array.from(items);
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Operation aborted.');
  }
  if (list.length === 0) return [];

  const limit = Math.max(1, Math.min(list.length, Math.floor(Number.isFinite(concurrency) ? concurrency : 1)));
  /** @type {R[]} */
  const results = new Array(list.length);
  let nextIndex = 0;
  let hasError = false;
  /** @type {unknown} */
  let firstError;
  let stopped = false;

  const runWorker = async () => {
    while (true) {
      if (stopped) return;
      if (signal?.aborted) {
        stopped = true;
        if (!hasError) {
          hasError = true;
          firstError = signal.reason instanceof Error ? signal.reason : new Error('Operation aborted.');
        }
        return;
      }
      const idx = nextIndex++;
      if (idx >= list.length) return;
      try {
        results[idx] = await workerFn(list[idx], idx, signal);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        if (stopOnError || signal?.aborted) {
          stopped = true;
          return;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (hasError) throw firstError;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Operation aborted.');
  }
  return results;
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
 * @property {string[]} [acceptedScopes]
 * @property {string} description
 * @property {Record<string, unknown>} inputSchema
 * @property {import('zod').ZodTypeAny} [zodSchema]
 * @property {Record<string, unknown>} [outputSchema]
 * @property {Record<string, unknown>} [_meta]
 * @property {{ readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean }} [annotations]
 * @property {boolean} [isTaskAgentTool]
 * @property {boolean} [readOnlyAllowed]
 * @property {boolean} [compactIncluded]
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
   *   isEnforceRemoteTargetOptIn?: () => boolean,
   *   auditLog?: import('./audit-log.js').AuditLog | null,
   *   approvalQueue?: import('./approval-queue.js').ApprovalQueue | null,
   *   llmRouter?: import('./llm-providers.js').LlmProviderRouter | null,
   *   maxConcurrentTools?: number,
   *   toolsPageSize?: number,
   *   toolsetProfile?: 'full' | 'compact',
   *   compactHiddenPrefixes?: string[],
   *   compactHiddenCategories?: string[],
   * }} options
   */
  constructor(options) {
    this.id = options.id;
    this.name = options.name;
    this.description = options.description;
    this.routePrefix = options.routePrefix;
    this.dashboardPath = options.dashboardPath ?? options.routePrefix;
    this.scopes = [...options.scopes];
    this.serverVersion = options.version ?? PACKAGE_VERSION;

    this.enabled = options.enabled ?? true;
    this.trayEnabled = options.trayEnabled ?? true;
    this.readOnly = options.readOnly ?? false;
    this._isGlobalReadOnly = options.isGlobalReadOnly ?? (() => false);
    this._isEnforceRemoteTargetOptIn = options.isEnforceRemoteTargetOptIn ?? (() => true);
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
    this._sseManager = new McpSseSessionManager();
    /** @type {Map<string, AbortController>} */
    this._inflight = new Map();
    /** @type {Map<string, McpToolEntry>} */
    this._tools = new Map();
    /** @type {Map<string, McpUiResourceEntry>} */
    this._uiResources = new Map();
    /** @type {Set<string>} */
    this.disabledTools = new Set();
    /** @type {'full' | 'compact'} */
    this.toolsetProfile = options.toolsetProfile === 'compact' ? 'compact' : 'full';
    /** @type {string[]} */
    this._compactHiddenPrefixes = Array.isArray(options.compactHiddenPrefixes)
      ? [...options.compactHiddenPrefixes]
      : [...DEFAULT_COMPACT_HIDDEN_PREFIXES];
    /** @type {Set<string>} */
    this._compactHiddenCategories = new Set(
      Array.isArray(options.compactHiddenCategories) ? options.compactHiddenCategories : []
    );

    this.toolsPageSize = options.toolsPageSize ?? DEFAULT_PAGE_SIZE;
    this._toolLimiter = new Semaphore(options.maxConcurrentTools ?? 8);
    this._logLevel = 'info';
    /** @type {Map<string, string>} */
    this._sessionLogLevels = new Map();
    /** @type {Map<string, string>} */
    this._sessionClientNames = new Map();
    /** @type {Map<string, string>} */
    this._sessionNonces = new Map();
  }

  /**
   * Returns (or creates) a CSPRNG session nonce bound to `sessionKey` (bounded FIFO cap of 500 entries).
   *
   * @param {string | undefined} sessionKey
   * @returns {string}
   */
  _getOrCreateSessionNonce(sessionKey) {
    const key = sessionKey || 'default';
    const existing = this._sessionNonces.get(key);
    if (existing) return existing;
    const nonce = createSessionNonce();
    if (this._sessionNonces.size >= 500) {
      const oldest = this._sessionNonces.keys().next().value;
      if (oldest !== undefined) this._sessionNonces.delete(oldest);
    }
    this._sessionNonces.set(key, nonce);
    return nonce;
  }

  /**
   * Override in subclasses to return MCP `initialize` `instructions` (e.g. untrusted-content boundary notice).
   *
   * @param {string | undefined} _sessionKey
   * @returns {string | undefined}
   */
  _getServerInstructions(_sessionKey) {
    return undefined;
  }

  /** @param {McpToolEntry} tool */
  registerTool(tool) {
    if (tool.zodSchema && !tool.inputSchema) {
      tool.inputSchema = zodToToolInputSchema(tool.zodSchema);
    } else if (!tool.zodSchema && tool.inputSchema) {
      tool.zodSchema = jsonSchemaToZod(tool.inputSchema);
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
    this._sseManager.closeAll();
    this._sessionLogLevels.clear();
    this._sessionClientNames.clear();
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
      const payload = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
      if (this._sseManager.has(sessionKey)) {
        this._sseManager.sendFrame(sessionKey, payload);
        return;
      }
      // Streamable HTTP sessionKey is `callerIdentity` or `callerIdentity:mcpSessionId`.
      // Deliver only to SSE streams owned by the same callerIdentity (never cross-client).
      for (const [id] of this._sseManager.entries()) {
        const owner = this._sseManager.getOwner(id);
        if (!owner || (owner !== sessionKey && !sessionKey.startsWith(`${owner}:`))) continue;
        this._sseManager.sendFrame(id, payload);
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
    this._sseManager.broadcastMessage(message);
  }

  /**
   * Returns the `clientInfo.name` captured during MCP `initialize` for a session, or `null`.
   *
   * @param {string | undefined} sessionKey
   * @returns {string | null}
   */
  getSessionClientName(sessionKey) {
    if (!sessionKey) return null;
    return this._sessionClientNames.get(sessionKey) ?? null;
  }

  /**
   * Records or refreshes an active non-SSE MCP session key.
   *
   * @param {string} sessionKey
   */
  _touchSession(sessionKey) {
    if (!sessionKey || this._sseManager.has(sessionKey)) return;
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
    return this._sseManager.size + this._activeSessions.size;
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
        toolsetProfile: this.toolsetProfile,
      },
    };
  }

  /**
   * Lists all registered tools with their categories, optional Read-Only override flags,
   * and an optional short first-sentence description.
   *
   * @returns {Array<{ name: string, category: string, readOnlyAllowed?: boolean, description?: string }>}
   */
  listRegisteredTools() {
    return Array.from(this._tools.values()).map((t) => {
      const cleaned = String(t.description ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      const firstMatch = cleaned ? cleaned.match(/^(.+?[.!?])(?:\s|$)/) : null;
      const description = cleaned ? (firstMatch ? firstMatch[1] : cleaned).trim() : '';
      return {
        name: t.name,
        category: t.category,
        ...(t.readOnlyAllowed ? { readOnlyAllowed: true } : {}),
        ...(description ? { description } : {}),
      };
    });
  }

  /**
   * Returns extra (Task Agent) tools and whether each is currently active.
   *
   * @returns {Array<{ name: string, title: string, category: 'combo' | 'agent' | 'operator', active: boolean, reason: string }>}
   */
  getExtraToolsStatus() {
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    /** @type {Array<{ name: string, title: string, category: 'combo' | 'agent' | 'operator', active: boolean, reason: string }>} */
    const out = [];
    for (const t of this._tools.values()) {
      const isAgent = Boolean(t.isTaskAgentTool);
      if (!isAgent) continue;
      const disabledByToggle = this.disabledTools.has(t.name);
      const blockedByReadOnly =
        effectiveReadOnly && t.category !== 'read' && t.category !== 'web' && !t.readOnlyAllowed;
      const agentUnavailable = !this._taskAgentAvailable;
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
        category: 'agent',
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
   * Switches the active MCP toolset profile (`'full'` or `'compact'`) and notifies connected clients
   * via `notifications/tools/list_changed` when the profile changes.
   *
   * @param {'full' | 'compact'} profile
   */
  setToolsetProfile(profile) {
    if (profile !== 'full' && profile !== 'compact') {
      throw new Error(`Invalid toolsetProfile "${String(profile)}". Expected "full" or "compact".`);
    }
    if (this.toolsetProfile === profile) return;
    this.toolsetProfile = profile;
    this.notifyToolsListChanged();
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
    if (this.toolsetProfile === 'compact' && !tool.compactIncluded) {
      if (this._compactHiddenCategories.has(tool.category)) return false;
      if (this._compactHiddenPrefixes.some((prefix) => tool.name.startsWith(prefix))) return false;
      if (tool.name.endsWith('_open_panel') || tool.name.includes('_app_')) return false;
    }
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    if (effectiveReadOnly && tool.category !== 'read' && tool.category !== 'web' && !tool.readOnlyAllowed) {
      return false;
    }
    if (grantedScopes) {
      const allowedScopes =
        Array.isArray(tool.acceptedScopes) && tool.acceptedScopes.length > 0
          ? tool.acceptedScopes
          : [tool.requiredScope];
      if (!allowedScopes.some((s) => grantedScopes.includes(s))) return false;
    }
    return true;
  }

  /**
   * Override in subclasses to supply an `outputSchema` for a tool.
   *
   * @param {McpToolEntry} tool
   * @returns {Record<string, unknown> | undefined}
   */
  _getToolOutputSchema(tool) {
    return tool.outputSchema ?? getSharedOutputSchema(tool.name);
  }

  /**
   * Lists currently enabled MCP tools.
   *
   * Override in subclasses to hide per-target dynamic tools (e.g. federated MCP or macros)
   * from remote AI callers when the underlying target has not opted in.
   *
   * @param {McpToolEntry} _tool
   * @param {Record<string, unknown> | undefined} _authContext
   * @returns {boolean}
   */
  _isToolVisibleForCaller(_tool, _authContext) {
    return true;
  }

  /**
   * Lists currently enabled MCP tools.
   *
   * @param {string[]} [grantedScopes]
   * @param {Record<string, unknown>} [authContext]
   * @returns {Array<{ name: string, description: string, inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown>, annotations?: { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean } }>}
   */
  listActiveTools(grantedScopes, authContext = undefined) {
    /** @type {Array<{ name: string, description: string, inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown>, annotations?: { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean } }>} */
    const out = [];
    for (const t of this._tools.values()) {
      if (!this._isToolVisible(t, grantedScopes)) continue;
      if (!this._isToolVisibleForCaller(t, authContext)) continue;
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
    out.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    return out;
  }

  /**
   * Builds a reusable fail-closed `requestApproval(toolName, argsSummary, opts)` closure bound to
   * `this._approvalQueue` and the current request `runtime` (`clientIp`, `signal`).
   * Always propagates `runtime?.clientIp ?? '127.0.0.1'` rather than hardcoding `'local'`.
   *
   * @param {{ signal?: AbortSignal, clientIp?: string } | undefined} runtime
   * @param {{
   *   timeoutMs?: number,
   *   grantable?: boolean,
   *   scopeKey?: string,
   *   maxGrantTtlMs?: number,
   *   elevated?: boolean,
   *   badge?: string,
   * }} [defaultOpts]
   * @returns {(
   *   toolName: string,
   *   argsSummary: string | null,
   *   opts?: {
   *     signal?: AbortSignal,
   *     timeoutMs?: number,
   *     grantable?: boolean,
   *     scopeKey?: string,
   *     maxGrantTtlMs?: number,
   *     elevated?: boolean,
   *     badge?: string,
   *     preview?: import('./approval-queue.js').ApprovalPreview | null,
   *   }
   * ) => Promise<import('./approval-queue.js').ApprovalResult>}
   */
  _createApprovalRequester(runtime, defaultOpts = {}) {
    const clientIp =
      typeof runtime?.clientIp === 'string' && runtime.clientIp.trim() ? runtime.clientIp.trim() : '127.0.0.1';
    const baseTimeoutMs =
      defaultOpts.timeoutMs ??
      /** @type {{ approvalTimeoutMs?: number, _approvalTimeoutMs?: number }} */ (this).approvalTimeoutMs ??
      /** @type {{ approvalTimeoutMs?: number, _approvalTimeoutMs?: number }} */ (this)._approvalTimeoutMs ??
      60_000;
    return (toolName, argsSummary, opts = {}) => {
      const approvalQueue = this._approvalQueue;
      if (!approvalQueue) {
        return Promise.resolve({ approved: false, reason: 'Approval queue unavailable (fail closed).' });
      }
      const signal = opts.signal ?? runtime?.signal;
      const grantable = opts.grantable ?? defaultOpts.grantable;
      const scopeKey = opts.scopeKey ?? defaultOpts.scopeKey;
      const maxGrantTtlMs = opts.maxGrantTtlMs ?? defaultOpts.maxGrantTtlMs;
      const elevated = opts.elevated ?? defaultOpts.elevated;
      const badge = opts.badge ?? defaultOpts.badge;
      const timeoutMs = opts.timeoutMs ?? baseTimeoutMs;
      /** @type {Record<string, unknown>} */
      const request = {
        toolName,
        argsSummary: argsSummary ?? null,
        clientIp,
        timeoutMs,
        ...(signal ? { signal } : {}),
        ...(scopeKey !== undefined ? { scopeKey } : {}),
        ...(grantable !== undefined ? { grantable } : {}),
        ...(maxGrantTtlMs !== undefined ? { maxGrantTtlMs } : {}),
        ...(elevated !== undefined ? { elevated } : {}),
        ...(badge !== undefined ? { badge } : {}),
        preview: opts.preview ?? null,
      };
      return approvalQueue.requestApproval(/** @type {any} */ (request));
    };
  }

  /**
   * Override in subclasses to build the `ctx` argument passed to tool handlers.
   *
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, scopes?: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string, clientIp?: string }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    return {
      getSecurity: () => ({
        readOnly: this.readOnly || this._isGlobalReadOnly(),
      }),
      isLocalhost: Boolean(runtime.isLocalhost),
      isRemoteClient: Boolean(runtime.isRemoteClient),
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
   * @param {{ scopes: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string }} authContext
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, clientIp?: string, sessionKey?: string }} [runtime]
   * @returns {Promise<unknown>}
   */
  async callTool(name, args, authContext, runtime = {}) {
    const tool = this._tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool "${name}".`);
    }
    if (this.disabledTools.has(tool.name)) {
      throw new PolicyError(
        `Tool "${name}" is disabled in ${this.name} settings.`,
        'TOOL_DISABLED',
        'Re-enable this tool in the service settings on the local-mcp dashboard.'
      );
    }
    if (tool.isTaskAgentTool && this._llmRouter) {
      const ready = await this._llmRouter.hasAvailableProvider(this.id).catch(() => false);
      if (!ready) {
        throw new Error(`Task Agent is disabled or no LLM provider is available for ${this.name}.`);
      }
    }
    const allowedScopes =
      Array.isArray(tool.acceptedScopes) && tool.acceptedScopes.length > 0 ? tool.acceptedScopes : [tool.requiredScope];
    if (!allowedScopes.some((s) => authContext.scopes.includes(s))) {
      throw new PolicyError(
        `Insufficient scope: "${name}" requires "${tool.requiredScope}".`,
        'INSUFFICIENT_SCOPE',
        'Use a key or OAuth token granted the required scope in the Master Keyring.'
      );
    }
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    if (effectiveReadOnly && tool.category !== 'read' && tool.category !== 'web' && !tool.readOnlyAllowed) {
      throw new PolicyError(
        `Tool "${name}" is blocked in Read-Only mode.`,
        'READ_ONLY_MODE',
        'Disable Read-Only Mode in the local-mcp dashboard or via lmcp_update_settings.'
      );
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
    const authMeta =
      /** @type {{ scopes: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string }} */ (
        authContext
      );
    const running = this._toolLimiter.run(
      () =>
        tool.handler(
          validatedArgs,
          this._buildToolContext({
            ...runtime,
            scopes: authMeta.scopes,
            isLocalhost: Boolean(authMeta.isLocalhost),
            isRemoteClient: Boolean(authMeta.isRemoteClient ?? authMeta.isLocalhost === false),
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
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, pathToken?: string, isLocalhost?: boolean, isRemoteClient?: boolean }} authContext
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
      const clientInfo =
        params.clientInfo && typeof params.clientInfo === 'object'
          ? /** @type {{ name?: unknown }} */ (params.clientInfo)
          : null;
      const clientName = typeof clientInfo?.name === 'string' ? clientInfo.name.trim().slice(0, 128) : '';
      if (rpcCtx.sessionKey && clientName) {
        if (!this._sessionClientNames.has(rpcCtx.sessionKey) && this._sessionClientNames.size >= 500) {
          const oldest = this._sessionClientNames.keys().next().value;
          if (oldest !== undefined) this._sessionClientNames.delete(oldest);
        }
        this._sessionClientNames.set(rpcCtx.sessionKey, clientName);
      }
      const instructions = this._getServerInstructions(rpcCtx.sessionKey);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: this._getServerCapabilities(),
          serverInfo: { name: this.name, version: this.serverVersion },
          ...(instructions ? { instructions } : {}),
        },
      };
    }

    if (method === 'logging/setLevel') {
      const level = String(params.level ?? '');
      if (!LOG_LEVELS.includes(level)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid log level "${level}".` } };
      }
      if (rpcCtx.sessionKey) {
        if (!this._sessionLogLevels.has(rpcCtx.sessionKey) && this._sessionLogLevels.size >= 500) {
          const oldest = this._sessionLogLevels.keys().next().value;
          if (oldest !== undefined) this._sessionLogLevels.delete(oldest);
        }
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
          this.listActiveTools(authContext.scopes, authContext),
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
      const onRpcAbort = () => abort.abort();
      rpcCtx.signal?.addEventListener('abort', onRpcAbort, { once: true });
      if (rpcCtx.signal?.aborted) abort.abort();
      const activeSecrets = authContext.pathToken ? [authContext.pathToken] : undefined;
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
        const result = await this.callTool(toolName, toolArgs, authContext, {
          signal: abort.signal,
          progress,
          clientIp,
          sessionKey: rpcCtx.sessionKey,
        });
        const durationMs = Date.now() - startedAt;
        this._telemetryTracker.recordRequest(durationMs, toolName);
        const sanitizedArgs = this._sanitizeAuditArgs(toolName, toolArgs);
        const formattedArgs = formatAuditArgs(sanitizedArgs, activeSecrets);
        this._auditLog?.record(
          {
            clientIp,
            remote: Boolean(
              /** @type {{ isRemoteClient?: boolean, isLocalhost?: boolean }} */ (authContext).isRemoteClient ??
              /** @type {{ isLocalhost?: boolean }} */ (authContext).isLocalhost === false
            ),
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
          },
          activeSecrets
        );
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
        const classified = classifyPolicyError(err);
        const blocked = classified.blocked;
        const sanitizedArgs = this._sanitizeAuditArgs(toolName, toolArgs);
        const formattedArgs = formatAuditArgs(sanitizedArgs, activeSecrets);
        this._auditLog?.record(
          {
            clientIp,
            remote: Boolean(
              /** @type {{ isRemoteClient?: boolean, isLocalhost?: boolean }} */ (authContext).isRemoteClient ??
              /** @type {{ isLocalhost?: boolean }} */ (authContext).isLocalhost === false
            ),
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
          },
          activeSecrets
        );
        this._log(blocked ? 'warning' : 'error', `tools/call ${toolName} failed: ${msg}`, rpcCtx.sessionKey);
        return {
          jsonrpc: '2.0',
          id,
          result: classified.remediationHint
            ? {
                content: [{ type: 'text', text: `${msg}\nHint: ${classified.remediationHint}` }],
                structuredContent: {
                  error: msg,
                  code: classified.code ?? 'POLICY_BLOCKED',
                  remediation_hint: classified.remediationHint,
                },
                isError: true,
              }
            : {
                content: [{ type: 'text', text: msg }],
                isError: true,
              },
        };
      } finally {
        rpcCtx.signal?.removeEventListener('abort', onRpcAbort);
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
      const callerIdentity = authContext.keyId ?? authContext.clientId ?? clientIp;
      const rawReqSid = req.headers['mcp-session-id'];
      const requestedSid = Array.isArray(rawReqSid) ? rawReqSid[0] : (rawReqSid ?? null);
      const rawLastEventId = req.headers['last-event-id'];
      const lastEventId = Array.isArray(rawLastEventId) ? rawLastEventId[0] : (rawLastEventId ?? null);

      /** @type {string} */
      let sessionId = crypto.randomUUID();
      let canReplay = false;
      if (isStreamableGet && requestedSid) {
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(requestedSid)) {
          sendJson(res, 400, { error: 'Invalid Mcp-Session-Id header.' });
          return;
        }
        const existingOwner = this._sseManager.getRetainedOwner(requestedSid);
        if (existingOwner && existingOwner !== callerIdentity) {
          sendJson(res, 403, { error: 'Forbidden: session belongs to another caller.' });
          return;
        }
        sessionId = requestedSid;
        canReplay = Boolean(lastEventId && (!existingOwner || existingOwner === callerIdentity));
      }

      const tokenSeg = authContext.pathToken ? `/${encodeURIComponent(authContext.pathToken)}` : '';
      res.setTimeout(0);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
        ...(isStreamableGet ? { 'mcp-session-id': sessionId } : {}),
      });
      if (!isStreamableGet) {
        res.write(`event: endpoint\ndata: ${this.routePrefix}/messages${tokenSeg}?sessionId=${sessionId}\n\n`);
      } else {
        res.write(': connected\n\n');
      }
      this._sseManager.add(sessionId, res, req, { owner: callerIdentity });
      if (canReplay && lastEventId) {
        this._sseManager.replaySince(sessionId, lastEventId, res, callerIdentity);
      }
      return;
    }

    if (subPath === '/mcp' && httpMethod === 'DELETE') {
      const callerIdentity = authContext.keyId ?? authContext.clientId ?? clientIp;
      const rawReqSid = req.headers['mcp-session-id'];
      const requestedSid = Array.isArray(rawReqSid) ? rawReqSid[0] : (rawReqSid ?? null);
      if (requestedSid) {
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(requestedSid)) {
          sendJson(res, 400, { error: 'Invalid Mcp-Session-Id header.' });
          return;
        }
        const existingOwner = this._sseManager.getRetainedOwner(requestedSid);
        if (existingOwner && existingOwner !== callerIdentity) {
          sendJson(res, 403, { error: 'Forbidden: session belongs to another caller.' });
          return;
        }
        this._sseManager.deleteSession(requestedSid);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if ((subPath !== '/mcp' && subPath !== '/messages') || httpMethod !== 'POST') {
      sendJson(res, 405, {
        error: `Use POST ${this.routePrefix}/mcp (or GET ${this.routePrefix}/sse + POST ${this.routePrefix}/messages).`,
      });
      return;
    }

    /** @type {unknown} */
    let parsed;
    try {
      const raw = await readBoundedBody(req, 2 * 1024 * 1024, {
        tooLargeMessage: 'JSON-RPC payload too large',
        disconnectMessage: 'Client disconnected before completing JSON-RPC body',
        timeoutMs: 30_000,
      });
      parsed = JSON.parse(raw);
    } catch (err) {
      const statusCode =
        err instanceof PayloadTooLargeError
          ? 413
          : /** @type {Error & { statusCode?: number }} */ (err)?.statusCode === 408
            ? 408
            : 400;
      sendJson(res, statusCode, formatJsonRpcError(null, -32700, err instanceof Error ? err.message : 'Parse error'));
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL' });
      return;
    }
    const callerIdentity = authContext.keyId ?? authContext.clientId ?? clientIp;
    const sseSessionId = subPath === '/messages' ? reqUrl.searchParams.get('sessionId') : null;
    if (subPath === '/messages' && sseSessionId) {
      const owner = this._sseManager.getOwner(sseSessionId);
      if (owner && owner !== callerIdentity) {
        sendJson(res, 403, { error: 'Forbidden: SSE session belongs to another caller' });
        return;
      }
    }
    const sseRes = sseSessionId ? (this._sseManager.get(sseSessionId) ?? null) : null;
    if (subPath === '/messages' && (!sseRes || sseRes.writableEnded || sseRes.destroyed)) {
      sendJson(res, 404, { error: 'Unknown or expired SSE session' });
      return;
    }

    const rawMcpSession = req.headers['mcp-session-id'];
    const mcpSessionId = Array.isArray(rawMcpSession) ? rawMcpSession[0] : (rawMcpSession ?? null);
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
          if (sseSessionId) this._sseManager.remove(sseSessionId);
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
        sendJson(res, 400, formatJsonRpcError(null, -32600, 'Invalid Request'));
        return;
      }
      if (parsed.length > 50) {
        sendJson(res, 400, formatJsonRpcError(null, -32600, 'Batch size exceeds limit (50).'));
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
          replies.push(formatJsonRpcError(null, -32600, 'Invalid Request'));
        }
      }
      if (replies.length === 0) {
        res.writeHead(202, DEFAULT_SECURITY_HEADERS);
        res.end();
        return;
      }
      if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
        try {
          for (const r of replies) {
            sseRes.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
          }
          res.writeHead(202, DEFAULT_SECURITY_HEADERS);
          res.end();
          return;
        } catch {
          if (sseSessionId) this._sseManager.remove(sseSessionId);
          sendJson(res, 410, { error: 'SSE session closed' });
          return;
        }
      }
      await sendCompressedJson(req, res, 200, replies);
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      await sendCompressedJson(req, res, 400, formatJsonRpcError(null, -32600, 'Invalid Request'));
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
      res.writeHead(202, DEFAULT_SECURITY_HEADERS);
      res.end();
      return;
    }
    if (streaming && !res.writableEnded && !res.destroyed) {
      try {
        res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        res.end();
      } catch {
        // Client disconnected before final SSE frame completed.
      }
      return;
    }
    if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
      try {
        sseRes.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        res.writeHead(202, DEFAULT_SECURITY_HEADERS);
        res.end();
        return;
      } catch {
        if (sseSessionId) this._sseManager.remove(sseSessionId);
        await sendCompressedJson(req, res, 410, { error: 'SSE session closed' });
        return;
      }
    }
    if (res.writableEnded || res.destroyed) return;
    await sendCompressedJson(req, res, 200, reply);
  }
}
