// @ts-check
/**
 * External MCP Server Federation manager for `Local Connector`.
 *
 * Manages lazy stdio (`StdioClientTransport`) and Streamable HTTP
 * (`StreamableHTTPClientTransport`) upstream MCP clients with:
 * - `PATH`/`PATHEXT` executable resolution without `shell: true`
 * - Minimal allowlisted stdio environment merged with secret `env`
 * - `ProcessRegistry` PID tracking & `killProcessTree` teardown on stop/idle
 * - SSRF-guarded custom `fetch` wrapper & self-federation loop guard
 * - Fail-closed `trustUpstreamAnnotations: false` default + `readOnlyTools` / `allowedTools` / `blockedTools`
 * - Deterministic 64-char tool name sanitization (`mcp_<slug>_<toolName>`)
 * - 250 ms debounced `notifications/tools/list_changed` forwarding
 * - Secret scrubbing and 1 MiB response cap
 */
import { PACKAGE_VERSION } from '../shared/version.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { killProcessTree } from '../shared/force-stop.js';
import { processRegistry } from '../shared/process-registry.js';
import { isLocalHostIp, pinnedFetch, pinnedFetchStream, validateOutboundUrl } from '../shared/ssrf-guard.js';
import { sanitizeConnectorArgsForAudit } from './policy.js';

export const MAX_MCP_TOOL_NAME_LEN = 64;
export const MAX_MCP_DESCRIPTION_LEN = 500;
export const MAX_MCP_RESPONSE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_STDERR_BUFFER_CHARS = 8192;
export const LIST_CHANGED_DEBOUNCE_MS = 250;
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 60_000;

const UNSAFE_COMMAND_RE = /[;&|`$<>!()\r\n\0]/;
const ALLOWED_BASE_ENV_KEYS = [
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'TERM',
];

/**
 * @typedef {Object} DiscoveredMcpTool
 * @property {string} upstreamName
 * @property {string} exposedName
 * @property {string} description
 * @property {Record<string, unknown>} inputSchema
 * @property {Record<string, unknown> | null} upstreamAnnotations
 * @property {boolean} allowed
 * @property {boolean} effectiveReadOnly
 */

/**
 * @typedef {Object} FederatedServerSnapshot
 * @property {string} connectionId
 * @property {string} name
 * @property {'mcp-stdio' | 'mcp-http'} kind
 * @property {boolean} enabled
 * @property {'connected' | 'idle' | 'error' | 'disabled'} status
 * @property {string | null} lastError
 * @property {string | null} lastRefreshedAt
 * @property {number} restartCount
 * @property {number} toolCount
 * @property {number} allowedToolCount
 * @property {boolean} exposeToolsDirectly
 * @property {boolean} trustUpstreamAnnotations
 * @property {string} stderrTail
 * @property {DiscoveredMcpTool[]} tools
 */

/**
 * Sanitizes an upstream MCP tool name into a collision-safe, 64-char-capped
 * `mcp_<prefix>_<toolName>` identifier restricted to `[a-zA-Z0-9_-]`.
 *
 * @param {string} prefix
 * @param {string} upstreamName
 * @returns {string}
 */
export function sanitizeFederatedToolName(prefix, upstreamName) {
  const cleanPrefix =
    String(prefix || 'srv')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'srv';
  const cleanTool =
    String(upstreamName || 'tool')
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'tool';

  const base = `mcp_${cleanPrefix}_${cleanTool}`;
  if (base.length <= MAX_MCP_TOOL_NAME_LEN) {
    return base;
  }
  const hash = crypto.createHash('sha256').update(`${prefix}:${upstreamName}`).digest('hex').slice(0, 6);
  const maxHead = MAX_MCP_TOOL_NAME_LEN - 7; // "_" + 6 hex chars
  return `${base.slice(0, maxHead)}_${hash}`;
}

/**
 * Matches a tool name against a simple glob pattern (`*` and `?`).
 *
 * @param {string} name
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesToolGlob(name, pattern) {
  const p = String(pattern || '').trim();
  if (!p) return false;
  if (p === '*') return true;
  const collapsed = p.replace(/\*+/g, '*');
  const escaped = collapsed
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(name);
}

/**
 * Evaluates whether an upstream tool is allowed and read-only under the connection policy.
 *
 * @param {import('../shared/settings-store.js').ConnectorConnection} conn
 * @param {string} upstreamName
 * @param {Record<string, unknown> | null | undefined} upstreamAnnotations
 * @returns {{ allowed: boolean, effectiveReadOnly: boolean }}
 */
export function evaluateFederatedToolPolicy(conn, upstreamName, upstreamAnnotations) {
  const blocked = Array.isArray(conn.blockedTools) ? conn.blockedTools : [];
  if (blocked.some((pat) => matchesToolGlob(upstreamName, pat))) {
    return { allowed: false, effectiveReadOnly: false };
  }
  const allowedList = Array.isArray(conn.allowedTools) ? conn.allowedTools : [];
  if (allowedList.length > 0 && !allowedList.some((pat) => matchesToolGlob(upstreamName, pat))) {
    return { allowed: false, effectiveReadOnly: false };
  }
  const readOnlyList = Array.isArray(conn.readOnlyTools) ? conn.readOnlyTools : [];
  const explicitlyReadOnly = readOnlyList.some((pat) => matchesToolGlob(upstreamName, pat));
  const trustedAnnotationReadOnly =
    conn.trustUpstreamAnnotations === true && upstreamAnnotations?.readOnlyHint === true;
  return {
    allowed: true,
    effectiveReadOnly: Boolean(explicitlyReadOnly || trustedAnnotationReadOnly),
  };
}

/**
 * Resolves an executable command via `PATH`/`PATHEXT` without invoking a shell.
 *
 * @param {string} command
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, existsSyncFn?: (p: string) => boolean }} [opts]
 * @returns {string}
 */
export function resolveExecutablePath(command, opts = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) {
    throw new Error('MCP stdio command cannot be empty.');
  }
  if (UNSAFE_COMMAND_RE.test(cmd)) {
    throw new Error('MCP stdio command contains forbidden shell metacharacters.');
  }
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.existsSyncFn ?? fs.existsSync;

  // Absolute or relative path with separator: check directly (+ PATHEXT on Windows)
  if (cmd.includes('/') || cmd.includes('\\')) {
    if (exists(cmd)) return cmd;
    if (platform === 'win32') {
      const exts = String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .filter(Boolean);
      for (const ext of exts) {
        const candidate = `${cmd}${ext.toLowerCase()}`;
        if (exists(candidate)) return candidate;
        const candidateUpper = `${cmd}${ext.toUpperCase()}`;
        if (exists(candidateUpper)) return candidateUpper;
      }
    }
    return cmd;
  }

  const pathVar = env.PATH || env.Path || '';
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathVar.split(sep).filter(Boolean);
  const exts =
    platform === 'win32'
      ? [
          '',
          ...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
            .split(';')
            .filter(Boolean),
        ]
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext ? `${cmd}${ext}` : cmd);
      try {
        if (exists(candidate)) return candidate;
      } catch {
        // ignore stat errors
      }
    }
  }
  return cmd;
}

/**
 * Constructs a minimal allowlisted environment for stdio MCP child processes,
 * never forwarding raw `process.env` secrets.
 *
 * @param {Record<string, string> | undefined} secretEnv
 * @param {NodeJS.ProcessEnv} [baseProcessEnv]
 * @returns {Record<string, string>}
 */
export function buildMinimalStdioEnv(secretEnv, baseProcessEnv = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    const val = baseProcessEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      out[key] = val;
    }
  }
  if (secretEnv && typeof secretEnv === 'object') {
    for (const [k, v] of Object.entries(secretEnv)) {
      if (typeof v === 'string' && k && !/[\r\n\0=]/.test(k)) {
        out[k] = v;
      }
    }
  }
  return out;
}

/**
 * Self-federation loop guard: rejects loopback URLs targeting `local-mcp`'s own
 * gateway, proxy, dashboard, or sidecar ports.
 *
 * @param {string} rawUrl
 * @param {Set<number> | number[]} blockedPorts
 * @returns {boolean}
 */
export function isSelfFederationUrl(rawUrl, blockedPorts) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return true;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLocal = host === 'localhost' || host === '0.0.0.0' || isLocalHostIp(host);
  if (!isLocal) return false;
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  const set = blockedPorts instanceof Set ? blockedPorts : new Set(blockedPorts);
  return set.has(port);
}

/**
 * Sanitizes untrusted upstream descriptions for safe display to caller LLMs.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeUpstreamDescription(raw) {
  const text = String(raw ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= MAX_MCP_DESCRIPTION_LEN) return text;
  return `${text.slice(0, MAX_MCP_DESCRIPTION_LEN - 1)}…`;
}

/**
 * Redacts exact secret strings (raw + URL-encoded) and well-known token formats
 * without mangling unrelated URL query strings or fragments.
 *
 * @param {string} text
 * @param {string[]} secretVariants
 * @returns {string}
 */
function scrubMcpText(text, secretVariants) {
  let out = text;
  // Redact Discord webhook secret tokens (preserve URL structure)
  out = out.replace(
    /(https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/)[^/\s?#)\]]+/gi,
    '$1[REDACTED]'
  );
  // Redact Telegram bot tokens
  out = out.replace(/\bbot\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, 'bot[REDACTED]');
  // Redact Bearer tokens in text
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[REDACTED]');
  // Redact common prefixed provider tokens
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr|xox[baprs])_[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  for (const sec of secretVariants) {
    if (out.includes(sec)) {
      out = out.split(sec).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Recursively scrubs known secret strings (raw and URL-encoded) and token patterns
 * from federated MCP payloads and enforces a serialized byte cap.
 * Fails closed at depth > 20 by replacing deeply nested nodes with a redaction marker.
 *
 * @param {unknown} value
 * @param {string[]} secrets
 * @param {number} [maxBytes]
 * @returns {unknown}
 */
export function scrubMcpPayload(value, secrets, maxBytes = MAX_MCP_RESPONSE_BYTES) {
  const variantSet = new Set();
  for (const s of secrets) {
    if (typeof s !== 'string' || s.length < 4) continue;
    variantSet.add(s);
    try {
      const enc = encodeURIComponent(s);
      if (enc !== s && enc.length >= 4) variantSet.add(enc);
    } catch {
      // Ignore malformed UTF-16 surrogates
    }
  }
  const secretVariants = Array.from(variantSet).sort((a, b) => b.length - a.length);

  /** @type {WeakSet<object>} */
  const active = new WeakSet();
  /**
   * @param {unknown} node
   * @param {number} depth
   * @returns {unknown}
   */
  const scrubNode = (node, depth) => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') {
      return scrubMcpText(node, secretVariants);
    }
    if (typeof node !== 'object') return node;
    if (depth > 20) return '[REDACTED_DEPTH_LIMIT]';
    const obj = /** @type {object} */ (node);
    if (active.has(obj)) return '[CIRCULAR]';
    active.add(obj);
    try {
      if (Array.isArray(obj)) {
        return obj.map((item) => scrubNode(item, depth + 1));
      }
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (obj))) {
        out[k] = scrubNode(v, depth + 1);
      }
      return out;
    } finally {
      active.delete(obj);
    }
  };

  const scrubbed = scrubNode(value, 0);
  const serialized = JSON.stringify(scrubbed) ?? '';
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > maxBytes) {
    throw new Error(
      `Federated MCP response exceeded ${Math.round(maxBytes / 1024)} KiB cap (${Math.round(bytes / 1024)} KiB).`
    );
  }
  return scrubbed;
}

/**
 * Collects active secret strings from a connection for scrubbing.
 *
 * @param {import('../shared/settings-store.js').ConnectorConnection} conn
 * @returns {string[]}
 */
function extractConnectionSecrets(conn) {
  /** @type {string[]} */
  const out = [];
  const s = conn.secrets;
  if (!s) return out;
  for (const val of Object.values(s)) {
    if (typeof val === 'string' && val.length >= 4) out.push(val);
  }
  if (s.env && typeof s.env === 'object') {
    for (const val of Object.values(s.env)) {
      if (typeof val === 'string' && val.length >= 4) out.push(val);
    }
  }
  return out;
}

/**
 * @typedef {Object} FederatedClientHandle
 * @property {() => Promise<{ tools: Array<{ name: string, description?: string, inputSchema?: Record<string, unknown>, annotations?: Record<string, unknown> }> }>} listTools
 * @property {(params: { name: string, arguments?: Record<string, unknown> }, opts?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>} callTool
 * @property {() => Promise<void>} close
 * @property {number | null} [pid]
 * @property {() => string} [getStderrTail]
 */

/**
 * @typedef {Object} ActiveServerEntry
 * @property {string} connectionId
 * @property {FederatedClientHandle | null} client
 * @property {'connected' | 'idle' | 'error'} status
 * @property {string | null} lastError
 * @property {string | null} lastRefreshedAt
 * @property {number} restartCount
 * @property {DiscoveredMcpTool[]} tools
 * @property {ReturnType<typeof setTimeout> | null} idleTimer
 * @property {Promise<FederatedClientHandle> | null} connectPromise
 * @property {number} generation
 */

/**
 * Manages federated external MCP servers (`mcp-stdio` and `mcp-http`).
 */
export class McpFederationManager {
  /**
   * @param {{
   *   connectionStore: import('./connection-store.js').ConnectionStore,
   *   oauthManager?: import('./oauth.js').ConnectorOAuthManager | null,
   *   getBlockedLocalPorts?: () => Set<number>,
   *   onToolsChanged?: () => void,
   *   lookupFn?: import('node:dns/promises').lookup,
   *   fetchFn?: typeof pinnedFetch,
   *   clientFactory?: (conn: import('../shared/settings-store.js').ConnectorConnection, opts: { onToolsListChanged: () => void, buildAuthHeaders: () => Promise<Record<string, string>>, guardedFetch: typeof fetch }) => Promise<FederatedClientHandle>,
   * }} options
   */
  constructor(options) {
    this._store = options.connectionStore;
    this._oauthManager = options.oauthManager ?? null;
    this._getBlockedLocalPorts = options.getBlockedLocalPorts ?? (() => new Set([8931, 8932, 8933, 4430]));
    this._onToolsChanged = options.onToolsChanged ?? (() => {});
    this._lookupFn = options.lookupFn;
    this._fetchFn = options.fetchFn ?? pinnedFetch;
    this._clientFactory = options.clientFactory ?? null;

    /** @type {Map<string, ActiveServerEntry>} */
    this._entries = new Map();
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._debounceTimer = null;
  }

  /**
   * Lists all configured MCP connections (`mcp-stdio` / `mcp-http`).
   *
   * @returns {import('../shared/settings-store.js').ConnectorConnection[]}
   */
  listMcpConnections() {
    return this._store.list().filter((c) => c.kind === 'mcp-stdio' || c.kind === 'mcp-http');
  }

  /**
   * Returns a status snapshot of all configured federated MCP servers.
   *
   * @returns {FederatedServerSnapshot[]}
   */
  getStatus() {
    return this.listMcpConnections().map((conn) => {
      const entry = this._entries.get(conn.id);
      const tools = entry ? entry.tools : [];
      return {
        connectionId: conn.id,
        name: conn.name,
        kind: /** @type {'mcp-stdio' | 'mcp-http'} */ (conn.kind),
        enabled: conn.enabled,
        status: !conn.enabled ? 'disabled' : (entry?.status ?? 'idle'),
        lastError: entry?.lastError ?? null,
        lastRefreshedAt: entry?.lastRefreshedAt ?? null,
        restartCount: entry?.restartCount ?? 0,
        toolCount: tools.length,
        allowedToolCount: tools.filter((t) => t.allowed).length,
        exposeToolsDirectly: conn.exposeToolsDirectly !== false,
        trustUpstreamAnnotations: conn.trustUpstreamAnnotations === true,
        stderrTail: entry?.client?.getStderrTail ? entry.client.getStderrTail() : '',
        tools: tools.map((t) => ({ ...t })),
      };
    });
  }

  /**
   * Returns all cached discovered tools for a specific MCP connection.
   *
   * @param {string} connectionId
   * @returns {DiscoveredMcpTool[]}
   */
  getDiscoveredTools(connectionId) {
    const entry = this._entries.get(connectionId);
    return entry ? entry.tools.map((t) => ({ ...t })) : [];
  }

  /**
   * Returns all currently projected direct tools across enabled MCP connections
   * that have `exposeToolsDirectly !== false`.
   *
   * @returns {Array<{ connection: import('../shared/settings-store.js').ConnectorConnection, tool: DiscoveredMcpTool }>}
   */
  getProjectedTools() {
    /** @type {Array<{ connection: import('../shared/settings-store.js').ConnectorConnection, tool: DiscoveredMcpTool }>} */
    const out = [];
    const seenExposed = new Set();
    for (const conn of this.listMcpConnections()) {
      if (!conn.enabled || conn.exposeToolsDirectly === false) continue;
      const entry = this._entries.get(conn.id);
      if (!entry) continue;
      for (const tool of entry.tools) {
        if (!tool.allowed) continue;
        if (seenExposed.has(tool.exposedName)) continue;
        seenExposed.add(tool.exposedName);
        out.push({ connection: conn, tool });
      }
    }
    return out;
  }

  /**
   * Debounces `onToolsChanged` notifications by 250 ms.
   */
  _scheduleToolsChanged() {
    if (this._debounceTimer) return;
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this._onToolsChanged();
    }, LIST_CHANGED_DEBOUNCE_MS);
    this._debounceTimer.unref?.();
  }

  /**
   * @param {string} connectionId
   * @returns {ActiveServerEntry}
   */
  _getOrCreateEntry(connectionId) {
    let entry = this._entries.get(connectionId);
    if (!entry) {
      entry = {
        connectionId,
        client: null,
        status: 'idle',
        lastError: null,
        lastRefreshedAt: null,
        restartCount: 0,
        tools: [],
        idleTimer: null,
        connectPromise: null,
        generation: 0,
      };
      this._entries.set(connectionId, entry);
    }
    return entry;
  }

  /**
   * @param {ActiveServerEntry} entry
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   */
  _touchIdleTimer(entry, conn) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const timeoutMs = conn.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS;
    if (timeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      void this.disconnect(conn.id).catch((err) => {
        entry.lastError = err instanceof Error ? err.message : String(err);
      });
    }, timeoutMs);
    entry.idleTimer.unref?.();
  }

  /**
   * Builds auth headers for an `mcp-http` connection reusing Local Connector auth.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {Promise<Record<string, string>>}
   */
  async _buildAuthHeaders(conn) {
    /** @type {Record<string, string>} */
    const headers = { ...(conn.defaultHeaders ?? {}) };
    const auth = conn.auth ?? { type: 'none' };
    const secrets = conn.secrets ?? {};
    if (auth.type === 'bearer' && (secrets.apiKey || secrets.accessToken)) {
      headers.Authorization = `Bearer ${secrets.apiKey || secrets.accessToken}`;
    } else if (auth.type === 'basic' && (secrets.username || secrets.password)) {
      const raw = `${secrets.username ?? ''}:${secrets.password ?? ''}`;
      headers.Authorization = `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
    } else if (auth.type === 'apiKey' && secrets.apiKey && auth.apiKey?.in !== 'query') {
      const hdrName = auth.apiKey?.name || 'X-API-Key';
      const rawPrefix = auth.apiKey?.prefix ?? '';
      const prefix = rawPrefix ? (/\s$/.test(rawPrefix) ? rawPrefix : `${rawPrefix} `) : '';
      headers[hdrName] = `${prefix}${secrets.apiKey}`;
    } else if (auth.type === 'oauth2') {
      const token = this._oauthManager ? await this._oauthManager.getAccessToken(conn) : secrets.accessToken;
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
    return headers;
  }

  /**
   * Builds an SSRF-guarded `fetch` wrapper for `StreamableHTTPClientTransport`
   * that preserves streaming bodies and `AbortSignal` while stripping auth on cross-origin redirects.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {typeof fetch}
   */
  _createGuardedFetch(conn) {
    const blockedPorts = this._getBlockedLocalPorts();
    const allowPrivate = conn.allowPrivate === true;
    const baseOrigin = new URL(conn.baseUrl).origin;
    const lookupFn = this._lookupFn;
    const fetchImpl = this._fetchFn;

    return /** @type {typeof fetch} */ (
      async (input, init) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (isSelfFederationUrl(urlStr, blockedPorts)) {
          throw new Error('Blocked self-federation loop: upstream MCP URL targets local-mcp itself.');
        }
        const parsedTarget = new URL(urlStr);
        // When delegating to pinnedFetch, it performs validateOutboundUrl (including blockedLocalPorts & metadata IP
        // checks) on every hop internally; only run the pre-check here when a custom fetchImpl is injected.
        if (fetchImpl !== pinnedFetch) {
          const check = await validateOutboundUrl(urlStr, {
            allowPrivate,
            blockedLocalPorts: blockedPorts,
            blockMetadataIps: true,
            lookupFn,
          });
          if (!check.ok) {
            throw new Error(`SSRF guard blocked upstream MCP URL: ${check.reason}`);
          }
          const targetPort = parsedTarget.port
            ? Number(parsedTarget.port)
            : parsedTarget.protocol === 'https:'
              ? 443
              : 80;
          if (blockedPorts.has(targetPort) && Array.isArray(check.resolvedIps)) {
            for (const resolved of check.resolvedIps) {
              const ip = typeof resolved === 'string' ? resolved : resolved.address;
              const synthHost = ip.includes(':') ? `[${ip}]` : ip;
              if (
                isSelfFederationUrl(
                  `${parsedTarget.protocol}//${synthHost}:${targetPort}${parsedTarget.pathname}`,
                  blockedPorts
                )
              ) {
                throw new Error('Blocked self-federation loop: upstream MCP URL resolves to local-mcp itself.');
              }
            }
          }
        }
        const targetOrigin = parsedTarget.origin;
        /** @type {Record<string, string>} */
        const headers = {};
        if (init?.headers) {
          if (init.headers instanceof Headers) {
            init.headers.forEach((v, k) => {
              headers[k] = v;
            });
          } else if (Array.isArray(init.headers)) {
            for (const [k, v] of init.headers) headers[k] = v;
          } else {
            Object.assign(headers, init.headers);
          }
        }
        const customApiKeyHeader =
          conn.auth?.type === 'apiKey' && conn.auth.apiKey?.in !== 'query'
            ? (conn.auth.apiKey?.name || 'x-api-key').toLowerCase()
            : null;
        const stripAuthHeaders = Array.from(
          new Set([
            'x-api-key',
            'x-auth-token',
            'api-key',
            'private-token',
            ...(customApiKeyHeader ? [customApiKeyHeader] : []),
          ])
        );
        const stripSet = new Set(['authorization', 'proxy-authorization', 'cookie', ...stripAuthHeaders]);
        if (targetOrigin !== baseOrigin) {
          for (const k of Object.keys(headers)) {
            if (stripSet.has(k.toLowerCase())) {
              delete headers[k];
            }
          }
        }
        if (parsedTarget.origin === baseOrigin && conn.auth?.type === 'oauth2' && this._oauthManager) {
          const latestConn = this._store.get(conn.id) ?? conn;
          const freshToken = await this._oauthManager.getAccessToken(latestConn);
          if (freshToken) {
            headers.Authorization = `Bearer ${freshToken}`;
          }
        }
        const method = /** @type {'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'} */ (
          String(init?.method || 'GET').toUpperCase()
        );
        if (fetchImpl === pinnedFetch) {
          const streamAbort = new AbortController();
          const callerSignal = init?.signal ?? undefined;
          /** @type {(() => void) | undefined} */
          let onCallerAbort;
          if (callerSignal) {
            if (callerSignal.aborted) {
              streamAbort.abort(callerSignal.reason);
            } else {
              onCallerAbort = () => streamAbort.abort(callerSignal.reason);
              callerSignal.addEventListener('abort', onCallerAbort, { once: true });
            }
          }
          const cleanupAbort = () => {
            if (callerSignal && onCallerAbort) {
              callerSignal.removeEventListener('abort', onCallerAbort);
            }
          };
          return new Promise((resolveResponse, rejectResponse) => {
            let responded = false;
            /** @type {((err?: unknown) => void) | null} */
            let errorStream = null;
            const streamPromise = pinnedFetchStream(urlStr, {
              method,
              headers,
              body: /** @type {any} */ (init?.body),
              signal: streamAbort.signal,
              timeoutMs: DEFAULT_MCP_CALL_TIMEOUT_MS,
              maxBytes: MAX_MCP_RESPONSE_BYTES,
              allowPrivate,
              blockedLocalPorts: blockedPorts,
              blockMetadataIps: true,
              lookupFn,
              stripAuthHeaders,
              onResponseStream: async (meta, readable) => {
                const status = Number(meta.status) || 200;
                const respHeaders = new Headers();
                if (meta.headers && typeof meta.headers === 'object') {
                  for (const [k, v] of Object.entries(meta.headers)) {
                    if (v !== undefined && v !== null) respHeaders.set(k, String(v));
                  }
                }
                const isNullBody = status === 204 || status === 205 || status === 304;
                if (isNullBody) {
                  for await (const _chunk of readable) {
                    // Drain any trailing bytes on null-body status.
                  }
                  responded = true;
                  resolveResponse(new Response(null, { status, headers: respHeaders }));
                  return;
                }
                const iterator = readable[Symbol.asyncIterator]();
                /** @type {() => void} */
                let finishDone = () => {};
                const streamDone = new Promise((r) => {
                  finishDone = () => r(undefined);
                });
                let totalBytes = 0;
                const bodyStream = new ReadableStream({
                  async pull(controller) {
                    try {
                      const next = await iterator.next();
                      if (next.done) {
                        controller.close();
                        finishDone();
                        return;
                      }
                      const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
                      totalBytes += buf.length;
                      if (totalBytes > MAX_MCP_RESPONSE_BYTES) {
                        const capErr = new Error(
                          `Federated MCP response exceeded ${Math.round(MAX_MCP_RESPONSE_BYTES / 1024)} KiB cap.`
                        );
                        controller.error(capErr);
                        streamAbort.abort(capErr);
                        finishDone();
                        return;
                      }
                      controller.enqueue(buf);
                    } catch (err) {
                      try {
                        controller.error(err);
                      } catch {
                        // Already closed/errored
                      }
                      finishDone();
                    }
                  },
                  async cancel(reason) {
                    streamAbort.abort(reason);
                    try {
                      await iterator.return?.();
                    } catch {
                      // Ignore return errors
                    }
                    finishDone();
                  },
                });
                errorStream = (err) => {
                  try {
                    bodyStream.cancel(err).catch(() => {});
                  } catch {
                    // Ignore cancel errors
                  }
                  finishDone();
                };
                responded = true;
                resolveResponse(new Response(bodyStream, { status, headers: respHeaders }));
                await streamDone;
              },
            });
            streamPromise
              .catch((err) => {
                if (!responded) {
                  rejectResponse(err);
                } else {
                  errorStream?.(err);
                }
              })
              .finally(cleanupAbort);
          });
        }
        const rawRes = /** @type {any} */ (
          await fetchImpl(urlStr, {
            method,
            headers,
            body: /** @type {any} */ (init?.body),
            signal: init?.signal ?? undefined,
            timeoutMs: DEFAULT_MCP_CALL_TIMEOUT_MS,
            maxBytes: MAX_MCP_RESPONSE_BYTES,
            allowPrivate,
            blockedLocalPorts: blockedPorts,
            blockMetadataIps: true,
            lookupFn,
            stripAuthHeaders,
          })
        );
        if (rawRes instanceof Response || (rawRes && typeof rawRes.headers?.get === 'function')) {
          return rawRes;
        }
        const status = Number(rawRes?.status) || 200;
        const respHeaders = new Headers();
        if (rawRes?.headers && typeof rawRes.headers === 'object') {
          for (const [k, v] of Object.entries(rawRes.headers)) {
            if (v !== undefined && v !== null) respHeaders.set(k, String(v));
          }
        }
        const bodyBuf = status === 204 || status === 205 || status === 304 ? null : (rawRes?.body ?? '');
        return new Response(bodyBuf, { status, headers: respHeaders });
      }
    );
  }

  /**
   * Connects to an upstream MCP server (lazy, deduplicated).
   *
   * @param {string} connectionId
   * @returns {Promise<FederatedClientHandle>}
   */
  async ensureConnected(connectionId) {
    const conn = this._store.get(connectionId);
    if (!conn || (conn.kind !== 'mcp-stdio' && conn.kind !== 'mcp-http')) {
      throw new Error(`Federated MCP connection "${connectionId}" not found.`);
    }
    if (!conn.enabled) {
      throw new Error(`Federated MCP connection "${connectionId}" is disabled.`);
    }

    const entry = this._getOrCreateEntry(connectionId);
    if (entry.client && entry.status === 'connected') {
      this._touchIdleTimer(entry, conn);
      return entry.client;
    }
    if (entry.connectPromise) {
      return entry.connectPromise;
    }

    const maxRestarts = conn.maxRestarts ?? 3;
    if (entry.restartCount > maxRestarts && entry.status === 'error') {
      throw new Error(
        `Federated MCP connection "${connectionId}" exceeded max restarts (${maxRestarts}). Refresh or reconnect manually.`
      );
    }

    const startGeneration = entry.generation;
    /** @type {Promise<FederatedClientHandle> | null} */
    let currentPromise = null;
    const promise = (async () => {
      try {
        const onToolsListChanged = () => {
          void this.refreshTools(connectionId).catch((err) => {
            entry.lastError = err instanceof Error ? err.message : String(err);
          });
        };
        const buildAuthHeaders = () => this._buildAuthHeaders(conn);
        const guardedFetch =
          conn.kind === 'mcp-http' ? this._createGuardedFetch(conn) : /** @type {typeof fetch} */ (globalThis.fetch);

        /** @type {FederatedClientHandle} */
        let handle;
        if (this._clientFactory) {
          handle = await this._clientFactory(conn, {
            onToolsListChanged,
            buildAuthHeaders,
            guardedFetch,
          });
        } else if (conn.kind === 'mcp-stdio') {
          handle = await this._connectStdio(conn, onToolsListChanged);
        } else {
          handle = await this._connectHttp(conn, buildAuthHeaders, guardedFetch, onToolsListChanged);
        }

        const latestConn = this._store.get(connectionId);
        if (entry.generation !== startGeneration || !latestConn || !latestConn.enabled) {
          await handle.close().catch(() => {});
          throw new Error(`Federated MCP connection "${connectionId}" was disconnected while connecting.`);
        }
        entry.client = handle;
        entry.status = 'connected';
        entry.lastError = null;
        this._touchIdleTimer(entry, latestConn);
        return handle;
      } catch (err) {
        const secrets = extractConnectionSecrets(conn);
        const msg = String(scrubMcpPayload(err instanceof Error ? err.message : String(err), secrets));
        if (entry.generation === startGeneration) {
          entry.status = 'error';
          entry.lastError = msg;
          entry.restartCount += 1;
          this._store.recordHealth(connectionId, {
            lastTestedAt: new Date().toISOString(),
            lastTestOk: false,
            lastError: msg,
          });
        }
        throw new Error(msg);
      } finally {
        if (currentPromise && entry.connectPromise === currentPromise) {
          entry.connectPromise = null;
        }
      }
    })();

    currentPromise = promise;
    entry.connectPromise = promise;
    return promise;
  }

  /**
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @param {() => void} onToolsListChanged
   * @returns {Promise<FederatedClientHandle>}
   */
  async _connectStdio(conn, onToolsListChanged) {
    const resolvedCmd = resolveExecutablePath(conn.command || '');
    const env = buildMinimalStdioEnv(conn.secrets?.env);
    const secrets = extractConnectionSecrets(conn);
    let stderrBuf = '';

    const transport = new StdioClientTransport({
      command: resolvedCmd,
      args: conn.args ?? [],
      cwd: conn.cwd || undefined,
      env,
      stderr: 'pipe',
    });

    const client = new Client({ name: 'local-mcp-federation', version: PACKAGE_VERSION }, { capabilities: {} });
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      onToolsListChanged();
    });

    try {
      await client.connect(transport);
    } catch (connectErr) {
      const failedPid = typeof transport.pid === 'number' && transport.pid > 0 ? transport.pid : null;
      try {
        await transport.close();
      } catch {
        // ignore close errors during failed startup cleanup
      }
      if (failedPid) {
        await killProcessTree(failedPid).catch(() => {});
      }
      throw connectErr;
    }

    const pid = typeof transport.pid === 'number' && transport.pid > 0 ? transport.pid : null;
    if (pid) {
      processRegistry.registerPid(pid, {
        name: path.basename(resolvedCmd),
        label: `mcp-stdio:${conn.id}`,
      });
    }

    const stderrStream = transport.stderr;
    const stderrDecoder = new StringDecoder('utf8');
    if (stderrStream && typeof stderrStream.on === 'function') {
      stderrStream.on('data', (chunk) => {
        try {
          const decoded = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
          const bounded = decoded.slice(-MAX_STDERR_BUFFER_CHARS * 2);
          const piece = String(scrubMcpPayload(bounded, secrets));
          stderrBuf = (stderrBuf + piece).slice(-MAX_STDERR_BUFFER_CHARS);
        } catch {
          // Never throw inside a stream 'data' listener
        }
      });
    }

    transport.onclose = () => {
      if (pid) processRegistry.unregisterPid(pid);
      const entry = this._entries.get(conn.id);
      if (entry && entry.client?.pid === pid) {
        entry.client = null;
        if (entry.status === 'connected') {
          entry.status = 'idle';
        }
      }
    };

    return {
      pid,
      getStderrTail: () => stderrBuf,
      listTools: async () => {
        const res = await client.listTools();
        return {
          tools: (res.tools ?? []).map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: /** @type {Record<string, unknown>} */ (t.inputSchema ?? { type: 'object', properties: {} }),
            annotations: t.annotations ? /** @type {Record<string, unknown>} */ (t.annotations) : undefined,
          })),
        };
      },
      callTool: async (params, opts) => {
        const res = await client.callTool({ name: params.name, arguments: params.arguments ?? {} }, undefined, {
          signal: opts?.signal,
          timeout: DEFAULT_MCP_CALL_TIMEOUT_MS,
        });
        return /** @type {Record<string, unknown>} */ (res);
      },
      close: async () => {
        try {
          await client.close();
        } catch {
          // ignore close errors
        }
        if (pid) {
          processRegistry.unregisterPid(pid);
          await killProcessTree(pid).catch(() => {});
        }
      },
    };
  }

  /**
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @param {() => Promise<Record<string, string>>} buildAuthHeaders
   * @param {typeof fetch} guardedFetch
   * @param {() => void} onToolsListChanged
   * @returns {Promise<FederatedClientHandle>}
   */
  async _connectHttp(conn, buildAuthHeaders, guardedFetch, onToolsListChanged) {
    if (isSelfFederationUrl(conn.baseUrl, this._getBlockedLocalPorts())) {
      throw new Error('Blocked self-federation loop: upstream MCP URL targets local-mcp itself.');
    }
    const headers = await buildAuthHeaders();
    const transport = new StreamableHTTPClientTransport(new URL(conn.baseUrl), {
      requestInit: { headers },
      fetch: guardedFetch,
    });
    const client = new Client({ name: 'local-mcp-federation', version: PACKAGE_VERSION }, { capabilities: {} });
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      onToolsListChanged();
    });
    await client.connect(transport);

    return {
      pid: null,
      getStderrTail: () => '',
      listTools: async () => {
        const res = await client.listTools();
        return {
          tools: (res.tools ?? []).map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: /** @type {Record<string, unknown>} */ (t.inputSchema ?? { type: 'object', properties: {} }),
            annotations: t.annotations ? /** @type {Record<string, unknown>} */ (t.annotations) : undefined,
          })),
        };
      },
      callTool: async (params, opts) => {
        const res = await client.callTool({ name: params.name, arguments: params.arguments ?? {} }, undefined, {
          signal: opts?.signal,
          timeout: DEFAULT_MCP_CALL_TIMEOUT_MS,
        });
        return /** @type {Record<string, unknown>} */ (res);
      },
      close: async () => {
        try {
          await client.close();
        } catch {
          // ignore
        }
      },
    };
  }

  /**
   * Connects (if needed) and refreshes cached `tools/list` for a federated server.
   *
   * @param {string} connectionId
   * @returns {Promise<DiscoveredMcpTool[]>}
   */
  async refreshTools(connectionId) {
    const conn = this._store.get(connectionId);
    if (!conn || (conn.kind !== 'mcp-stdio' && conn.kind !== 'mcp-http')) {
      throw new Error(`Federated MCP connection "${connectionId}" not found.`);
    }
    const entry = this._getOrCreateEntry(connectionId);
    entry.restartCount = 0; // manual refresh resets crash budget
    const client = await this.ensureConnected(connectionId);
    const listRes = await client.listTools();
    const prefix = conn.toolPrefix || conn.id;
    /** @type {DiscoveredMcpTool[]} */
    const discovered = [];
    for (const raw of listRes.tools ?? []) {
      const upstreamName = String(raw.name || '').trim();
      if (!upstreamName) continue;
      const upstreamAnnotations = raw.annotations ?? null;
      const policy = evaluateFederatedToolPolicy(conn, upstreamName, upstreamAnnotations);
      discovered.push({
        upstreamName,
        exposedName: sanitizeFederatedToolName(prefix, upstreamName),
        description: sanitizeUpstreamDescription(raw.description),
        inputSchema:
          raw.inputSchema && typeof raw.inputSchema === 'object' ? raw.inputSchema : { type: 'object', properties: {} },
        upstreamAnnotations,
        allowed: policy.allowed,
        effectiveReadOnly: policy.effectiveReadOnly,
      });
    }
    entry.tools = discovered;
    entry.lastRefreshedAt = new Date().toISOString();
    entry.lastError = null;
    this._store.recordHealth(connectionId, {
      lastTestedAt: entry.lastRefreshedAt,
      lastTestOk: true,
      lastError: null,
    });
    this._scheduleToolsChanged();
    return discovered.map((t) => ({ ...t }));
  }

  /**
   * Invokes an upstream tool on a federated MCP server after policy checks,
   * scrubbing returned payloads and enforcing the 1 MiB cap.
   *
   * @param {string} connectionId
   * @param {string} upstreamToolName
   * @param {Record<string, unknown>} args
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<Record<string, unknown>>}
   */
  async callTool(connectionId, upstreamToolName, args, opts = {}) {
    const conn = this._store.get(connectionId);
    if (!conn || (conn.kind !== 'mcp-stdio' && conn.kind !== 'mcp-http')) {
      throw new Error(`Federated MCP connection "${connectionId}" not found.`);
    }
    const client = await this.ensureConnected(connectionId);
    const secrets = extractConnectionSecrets(conn);
    const entry = this._getOrCreateEntry(connectionId);
    this._touchIdleTimer(entry, conn);

    const rawResult = await client.callTool({ name: upstreamToolName, arguments: args ?? {} }, { signal: opts.signal });
    this._store.recordHealth(connectionId, { lastUsedAt: new Date().toISOString() });
    const scrubbed = /** @type {Record<string, unknown>} */ (scrubMcpPayload(rawResult, secrets));
    return scrubbed;
  }

  /**
   * Sanitizes arguments for audit logging of a federated MCP tool call.
   *
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  sanitizeArgsForAudit(args) {
    return sanitizeConnectorArgsForAudit('mcp', args ?? {});
  }

  /**
   * Disconnects a single federated server and kills its process tree if stdio.
   *
   * @param {string} connectionId
   * @returns {Promise<boolean>}
   */
  async disconnect(connectionId) {
    const entry = this._entries.get(connectionId);
    if (!entry) return false;
    entry.generation += 1;
    entry.connectPromise = null;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const client = entry.client;
    entry.client = null;
    entry.status = 'idle';
    if (client) {
      await client.close();
    }
    return true;
  }

  /**
   * Disconnects all federated servers and clears debounce timers (called on service stop).
   */
  async stopAll() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    const ids = Array.from(this._entries.keys());
    await Promise.allSettled(ids.map((id) => this.disconnect(id)));
  }
}
