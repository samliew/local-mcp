// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  parseMcpRpcSummary,
  redactFormInputArgs,
  redactFormInputJsonText,
  redactInlineCredentials,
} from '../shared/audit-log.js';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { createSessionNonce } from '../shared/untrusted-content.js';
import { SessionElementRefRegistry, STALE_ELEMENT_REF, STALE_ELEMENT_REMEDIATION_HINT } from './aria-resolver.js';
import {
  BROWSER_APP_DECIDE_APPROVAL_TOOL,
  BROWSER_APP_GET_SCREENSHOT_TOOL,
  BROWSER_APP_GET_STATE_TOOL,
  BROWSER_APP_SET_READ_ONLY_TOOL,
  BROWSER_BATCH_STEPS_TOOL,
  BROWSER_EXTRACT_TOOL,
  BROWSER_INSPECT_PAGE_TOOL,
  BROWSER_OPEN_MONITOR_TOOL,
  BROWSER_READ_ARTICLE_TOOL,
  BROWSER_RUN_TASK_TOOL,
  BROWSER_SCROLL_CAPTURE_TOOL,
  MCP_APP_INSPECTOR_URI,
} from './browser-agent.js';
import {
  DIFF_CAPABLE_MUTATING_TOOLS,
  SnapshotBaselineCache,
  transformMcpResponsePayload,
  translateArgsToUpstreamCase,
} from './mcp-transform.js';
import {
  buildBrowserScopeKey,
  evaluateToolCallPolicyAsync,
  extractToolCallItems,
  POLICY_SCOPE_REQUIRED,
  NON_GRANTABLE_BROWSER_TOOLS,
  READ_ONLY_ALLOWED_TOOLS,
} from './policy-engine.js';
import {
  BROWSER_SESSION_TOOL_DEFS,
  BROWSER_SESSION_TOOL_NAMES,
  BrowserSessionRegistry,
  DEFAULT_SESSION_ID,
  normalizeSessionId,
} from './session-registry.js';
import {
  BROWSER_STATE_RECIPE_TOOL_DEFS,
  BROWSER_STATE_RECIPE_TOOL_NAMES,
  executeBrowserStateRecipeTool,
} from './state-recipe-tools.js';
import { diffScreenshots } from './visual-diff.js';
import { extractClientIp, isSameMachineRequest } from '../shared/rate-limiter.js';
import { selectResponseEncoding } from '../shared/mcp-transport.js';

export { selectResponseEncoding };
import { redactToken, verifyToken } from '../shared/keyring-store.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_TRANSFORM_RESPONSE_BYTES = 25 * 1024 * 1024; // 25 MiB

const INSPECTOR_HTML_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-app', 'inspector.html');
/** @type {string} */
let MCP_APP_INSPECTOR_HTML = '';
try {
  MCP_APP_INSPECTOR_HTML = fs.readFileSync(INSPECTOR_HTML_PATH, 'utf8');
} catch {
  MCP_APP_INSPECTOR_HTML = '';
}

export const BROWSER_SCREENSHOT_DIFF_TOOL = {
  name: 'browser_screenshot_diff',
  title: 'Compare Screenshots',
  description:
    'Compare two screenshots (by ScreenshotGallery IDs or base64 PNG/JPEG/WebP buffers) and return pixel diff metrics and an optional diff PNG.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      before_id: { type: 'string', description: 'Gallery ID of the baseline screenshot.' },
      after_id: { type: 'string', description: 'Gallery ID of the updated screenshot.' },
      before_base64: { type: 'string', description: 'Optional base64-encoded baseline image (or data URL).' },
      after_base64: { type: 'string', description: 'Optional base64-encoded updated image (or data URL).' },
      threshold: { type: 'number', description: 'Max per-channel delta (0..255) ignored as noise (default 10).' },
      max_diff_ratio: { type: 'number', description: 'Max changed-pixel ratio (0..1) allowed to match (default 0).' },
      resize_to_match: { type: 'boolean', description: 'Resize the after image to match baseline dimensions.' },
      output_diff_png: {
        type: 'boolean',
        description: 'Return a base64 PNG visual diff overlay highlighting changes.',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dimensionsMatched: { type: 'boolean' },
      beforeWidth: { type: 'integer' },
      beforeHeight: { type: 'integer' },
      afterWidth: { type: 'integer' },
      afterHeight: { type: 'integer' },
      totalPixels: { type: 'integer' },
      diffPixels: { type: 'integer' },
      diffRatio: { type: 'number' },
      matched: { type: 'boolean' },
      threshold: { type: 'number' },
      maxDelta: { type: 'number' },
      diffPngBase64: { type: 'string' },
    },
    required: ['dimensionsMatched', 'totalPixels', 'diffPixels', 'diffRatio', 'matched'],
  },
};

const SYNTHETIC_INSPECTOR_TOOLS = new Set([
  'browser_open_monitor',
  'browser_app_get_state',
  'browser_app_get_screenshot',
  'browser_app_decide_approval',
  'browser_app_set_read_only',
]);

const SYNTHETIC_LOCAL_UTILITY_TOOLS = new Set([
  ...BROWSER_STATE_RECIPE_TOOL_NAMES,
  ...BROWSER_SESSION_TOOL_NAMES,
  'browser_screenshot_diff',
]);

const SYNTHETIC_COMBO_TOOLS = new Set([
  'browser_batch_steps',
  'browser_inspect_page',
  'browser_extract',
  'browser_read_article',
  'browser_scroll_capture',
]);

/**
 * @typedef {'mcp' | 'sse' | 'messages'} McpEndpoint
 */

/**
 * @typedef {Object} ParsedProxyRoute
 * @property {McpEndpoint} endpoint
 * @property {string} token
 * @property {string} search - Query string including leading '?' or ''.
 * @property {boolean} hadMountPrefix - True if the incoming request included funnelPath.
 */

/**
 * @typedef {Object} ProxyServerOptions
 * @property {'127.0.0.1'} [host]
 * @property {number} listenPort - Loopback port for the proxy (0 allowed in tests).
 * @property {number} upstreamPort - Loopback port of Playwright MCP.
 * @property {() => string} getActiveToken - Returns current secret token (supports live rotation).
 * @property {string} [internalHeaderSecret] - Per-boot shared secret required before trusting x-lmcp-* headers.
 * @property {import('../shared/rate-limiter.js').RateLimiter} rateLimiter
 * @property {import('../shared/audit-log.js').AuditLog} auditLog
 * @property {() => import('./policy-engine.js').ToolPolicyConfig} [getPolicy]
 * @property {() => number} [getApprovalTimeoutMs]
 * @property {() => import('./mcp-transform.js').ScreenshotOptimizeOptions} [getScreenshotOptions]
 * @property {() => boolean} [isSessionRecoveryEnabled]
 * @property {() => boolean} [isStripHiddenTextEnabled]
 * @property {() => number} [getDashboardPort]
 * @property {() => string} [getPlaywrightOutputDir]
 * @property {() => { supportsExtension: boolean, supportsPdf: boolean }} [getBrowserCapabilities]
 * @property {() => number} [getNavigationTimeoutMs]
 * @property {import('./policy-engine.js').DnsLookupFn} [dnsLookupFn]
 * @property {import('../shared/approval-queue.js').ApprovalQueue | null} [approvalQueue]
 * @property {import('./mcp-transform.js').ScreenshotGallery | null} [screenshotGallery]
 * @property {import('../shared/telemetry.js').TelemetryTracker | null} [telemetry]
 * @property {import('../shared/llm-providers.js').LlmProviderRouter | null} [llmRouter]
 * @property {import('./browser-agent.js').BrowserTaskAgent | null} [browserAgent]
 * @property {() => boolean} [isAgentEnabled]
 * @property {() => void} [onActivity] - Callback invoked on authenticated activity.
 * @property {(paused: boolean) => void} [onPauseChange] - Callback invoked when pause state changes.
 * @property {(ip: string, retryAfterSec: number) => void} [onRateLimitLockout]
 * @property {() => boolean} [isGlobalReadOnly]
 * @property {(id: string, approved: boolean, reason?: string) => Promise<boolean>} [onDecideApproval]
 * @property {(readOnly: boolean, scope?: 'browser' | 'global') => Promise<{ readOnlyMode: boolean, globalReadOnly: boolean }>} [onSetReadOnly]
 * @property {string} [dataDir] - Base data directory for browser profiles and storage states.
 * @property {() => string} [getBrowserEngine] - Returns the active browser engine name.
 * @property {() => string} [getBrowserMode] - Returns the active browser mode (`extension`, `isolated`, `profile`, `cdp`).
 * @property {() => import('./recipe-store.js').RecipeStore | null} [getRecipeStore] - Returns the active semantic recipe store.
 * @property {(name: string, state: { cookies: unknown[], origins: unknown[] }) => Promise<boolean>} [onApplyStorageState]
 * @property {() => Promise<{ cookies: unknown[], origins: unknown[] }>} [onCaptureStorageState]
 * @property {(recipe: import('./recipe-store.js').SemanticRecipe, params: Record<string, unknown>) => Promise<unknown>} [onRunRecipe]
 * @property {(recipe: import('./recipe-store.js').SemanticRecipe, error: Error, params: Record<string, unknown>) => Promise<Record<string, unknown>>} [onSelfHealRecipe]
 * @property {BrowserSessionRegistry | null} [sessionRegistry]
 * @property {() => string | null} [getHeadlessCdpEndpoint]
 */

/** @type {import('./policy-engine.js').ToolPolicyConfig} */
const PERMISSIVE_POLICY = {
  readOnlyMode: false,
  blockInternalUrls: false,
  blockedDomains: [],
  allowedDomains: [],
  approvalEnabled: false,
  approvalTools: [],
};

/** @type {import('./mcp-transform.js').ScreenshotOptimizeOptions} */
const DEFAULT_SCREENSHOT_OPTIONS = {
  enabled: true,
  format: 'jpeg',
  maxWidth: 1280,
  quality: 80,
};

/**
 * Parses and validates an incoming proxy URL against the strict path-token route grammar:
 * `[funnelPath]/(mcp|sse|messages)/<TOKEN>[?query]`.
 *
 * @param {string} rawUrl
 * @param {string} [funnelPath]
 * @returns {ParsedProxyRoute | null}
 */
export function parseProxyPath(rawUrl, funnelPath = '') {
  const qIdx = rawUrl.indexOf('?');
  const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const search = qIdx === -1 ? '' : rawUrl.slice(qIdx);

  let pathname = rawPathname;
  let hadMountPrefix = false;

  if (funnelPath && (pathname === funnelPath || pathname.startsWith(`${funnelPath}/`))) {
    pathname = pathname.slice(funnelPath.length) || '/';
    hadMountPrefix = true;
  }

  const match = /^\/(mcp|sse|messages)\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (!match) {
    return null;
  }

  return {
    endpoint: /** @type {McpEndpoint} */ (match[1]),
    token: match[2],
    search,
    hadMountPrefix,
  };
}

/**
 * Strips `params.capabilities.roots` from incoming `initialize` payloads so `@playwright/mcp`
 * does not block `tools/call` for 60s waiting on `roots/list` over stateless/unanswered HTTP streams.
 *
 * @param {string | unknown} bodyTextOrParsed
 * @returns {string | null} Modified JSON string, or `null` if unchanged.
 */
export function stripUnsupportedClientCapabilities(bodyTextOrParsed) {
  try {
    const parsed =
      typeof bodyTextOrParsed === 'string'
        ? JSON.parse(bodyTextOrParsed)
        : bodyTextOrParsed && typeof bodyTextOrParsed === 'object'
          ? structuredClone(bodyTextOrParsed)
          : null;
    if (!parsed) return null;
    const stripItem = (/** @type {unknown} */ item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const rec = /** @type {Record<string, unknown>} */ (item);
      if (rec.method !== 'initialize') return false;
      const params = /** @type {Record<string, unknown> | undefined} */ (rec.params);
      const caps = /** @type {Record<string, unknown> | undefined} */ (params?.capabilities);
      if (caps && typeof caps === 'object' && 'roots' in caps) {
        delete caps.roots;
        return true;
      }
      return false;
    };
    const changed = Array.isArray(parsed)
      ? parsed.reduce((acc, item) => stripItem(item) || acc, false)
      : stripItem(parsed);
    return changed ? JSON.stringify(parsed) : null;
  } catch {
    return null;
  }
}

/**
 * Inspects a JSON-RPC payload (single object or batch array) for intercepted MCP methods.
 *
 * @param {string | unknown} bodyTextOrParsed
 * @returns {{ hasInitialize: boolean, hasToolsList: boolean, hasToolsCall: boolean, hasResourceMethod: boolean, isBatch: boolean }}
 */
export function inspectRpcBatch(bodyTextOrParsed) {
  const out = {
    hasInitialize: false,
    hasToolsList: false,
    hasToolsCall: false,
    hasResourceMethod: false,
    isBatch: false,
  };
  if (typeof bodyTextOrParsed === 'string' && !bodyTextOrParsed.trim()) return out;
  if (bodyTextOrParsed === null || bodyTextOrParsed === undefined) return out;
  try {
    const parsed = typeof bodyTextOrParsed === 'string' ? JSON.parse(bodyTextOrParsed) : bodyTextOrParsed;
    const isBatch = Array.isArray(parsed);
    out.isBatch = isBatch;
    const list = isBatch ? parsed : [parsed];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const method = /** @type {Record<string, unknown>} */ (item).method;
      if (method === 'initialize') out.hasInitialize = true;
      else if (method === 'tools/list') out.hasToolsList = true;
      else if (method === 'tools/call') out.hasToolsCall = true;
      else if (method === 'resources/list' || method === 'resources/read' || method === 'resources/templates/list') {
        out.hasResourceMethod = true;
      }
    }
  } catch {
    // Ignore malformed JSON.
  }
  return out;
}

/**
 * Creates a streaming line-preserving Transform that rewrites MCP legacy SSE
 * `event: endpoint` `data:` URLs so clients post back with the public mount prefix and token.
 *
 * @param {string} publicPrefix
 * @param {string} token
 * @param {(sessionId: string) => void} [onEndpointSession]
 * @returns {Transform}
 */
export function createSseEndpointRewriter(publicPrefix, token, onEndpointSession) {
  const decoder = new StringDecoder('utf8');
  let remainder = '';
  let inEndpointEvent = false;

  /**
   * @param {string} line
   * @returns {string}
   */
  function transformLine(line) {
    const trimmed = line.trim();
    if (trimmed === '') {
      inEndpointEvent = false;
      return line;
    }
    if (trimmed.startsWith('event:')) {
      const eventName = trimmed.slice(6).trim();
      inEndpointEvent = eventName === 'endpoint';
      return line;
    }
    if (inEndpointEvent && trimmed.startsWith('data:')) {
      const payload = trimmed.slice(5).trim();
      const match = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)?(\/(?:messages|sse|mcp))(\?.*)?$/.exec(
        payload
      );
      if (match) {
        const endpointPath = match[1];
        const query = match[2] ?? '';
        if (onEndpointSession && query) {
          try {
            const sid = new URLSearchParams(query.slice(1)).get('sessionId');
            if (sid) onEndpointSession(sid);
          } catch {
            // Ignore malformed query.
          }
        }
        const tokenSeg = token ? `/${encodeURIComponent(token)}` : '';
        return `data: ${publicPrefix}${endpointPath}${tokenSeg}${query}`;
      }
    }
    return line;
  }

  return new Transform({
    decodeStrings: false,
    transform(chunk, _encoding, callback) {
      const text =
        typeof chunk === 'string' ? chunk : decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const combined = remainder + text;
      const parts = combined.split('\n');
      remainder = parts.pop() ?? '';

      let out = '';
      for (const rawLine of parts) {
        const hasCr = rawLine.endsWith('\r');
        const line = hasCr ? rawLine.slice(0, -1) : rawLine;
        out += `${transformLine(line)}${hasCr ? '\r\n' : '\n'}`;
      }
      if (out.length > 0) {
        this.push(out, 'utf8');
      }
      callback();
    },
    flush(callback) {
      const tail = decoder.end();
      const finalText = remainder + tail;
      if (finalText.length > 0) {
        const parts = finalText.split('\n');
        const last = parts.pop() ?? '';
        let out = '';
        for (const rawLine of parts) {
          const hasCr = rawLine.endsWith('\r');
          const line = hasCr ? rawLine.slice(0, -1) : rawLine;
          out += `${transformLine(line)}${hasCr ? '\r\n' : '\n'}`;
        }
        if (last.length > 0) {
          const hasCr = last.endsWith('\r');
          const line = hasCr ? last.slice(0, -1) : last;
          out += `${transformLine(line)}${hasCr ? '\r' : ''}`;
        }
        if (out.length > 0) {
          this.push(out, 'utf8');
        }
        remainder = '';
      }
      callback();
    },
  });
}

/**
 * Buffers an incoming HTTP stream up to `maxBytes`.
 *
 * @param {import('node:stream').Readable} stream
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
function readStreamBuffer(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      stream.off('close', onClose);
    };

    /** @param {Buffer | string} chunk */
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        stream.destroy?.();
        const err = new Error('Payload too large');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    /** @param {Error} err */
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Stream closed prematurely'));
    };

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('close', onClose);
  });
}

/**
 * Builds upstream-safe HTTP headers: strips hop-by-hop, Cookie, Accept-Encoding, and proxy headers
 * and rewrites Host strictly to `127.0.0.1:<upstreamPort>`.
 *
 * @param {http.IncomingHttpHeaders} incoming
 * @param {number} upstreamPort
 * @param {number | null} contentLength
 * @param {string | null} [overrideSessionId]
 * @returns {http.OutgoingHttpHeaders}
 */
export function buildUpstreamHeaders(incoming, upstreamPort, contentLength, overrideSessionId = null) {
  /** @type {http.OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (
      value === undefined ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'host' ||
      lower === 'content-length' ||
      lower === 'authorization' ||
      lower === 'cookie' ||
      lower === 'accept-encoding' ||
      lower === 'x-forwarded-host' ||
      lower === 'x-forwarded-proto' ||
      lower === 'x-forwarded-for' ||
      lower.startsWith('x-lmcp-')
    ) {
      continue;
    }
    headers[lower] = value;
  }
  headers.host = `127.0.0.1:${upstreamPort}`;
  if (overrideSessionId) {
    headers['mcp-session-id'] = overrideSessionId;
  }
  if (contentLength !== null) {
    headers['content-length'] = String(contentLength);
  }
  return headers;
}

/**
 * Sends a small JSON response with hardened headers.
 *
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {Record<string, unknown>} payload
 * @param {Record<string, string>} [extraHeaders]
 */
function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Loopback authenticating reverse proxy for Playwright MCP with tool guardrails,
 * Read-Only `tools/list` filtering, `sharp` screenshot optimization, stale-session auto-recovery,
 * opt-in interactive approval queue, keep-alive pooling, and Brotli/Gzip compression.
 */
export class AuthProxyServer {
  /**
   * @param {ProxyServerOptions} options
   */
  constructor(options) {
    this.host = options.host ?? '127.0.0.1';
    this.listenPort = options.listenPort;
    this.upstreamPort = options.upstreamPort;
    this._getActiveToken = options.getActiveToken;
    this._rateLimiter = options.rateLimiter;
    this._auditLog = options.auditLog;
    this._getPolicy = options.getPolicy ?? (() => PERMISSIVE_POLICY);
    this._getApprovalTimeoutMs = options.getApprovalTimeoutMs ?? (() => 60_000);
    this._getScreenshotOptions = options.getScreenshotOptions ?? (() => DEFAULT_SCREENSHOT_OPTIONS);
    this._isSessionRecoveryEnabled = options.isSessionRecoveryEnabled ?? (() => true);
    this._isStripHiddenTextEnabled = options.isStripHiddenTextEnabled ?? (() => true);
    this._getDashboardPort = options.getDashboardPort ?? (() => 8933);
    this._getPlaywrightOutputDir = options.getPlaywrightOutputDir ?? (() => path.join(getDefaultDataDir(), 'output'));
    this._getBrowserCapabilities =
      options.getBrowserCapabilities ?? (() => ({ supportsExtension: true, supportsPdf: true }));
    this._getNavigationTimeoutMs = options.getNavigationTimeoutMs ?? (() => 30_000);
    this._dnsLookupFn = options.dnsLookupFn;
    this._approvalQueue = options.approvalQueue ?? null;
    this._screenshotGallery = options.screenshotGallery ?? null;
    this._telemetry = options.telemetry ?? null;
    this._llmRouter = options.llmRouter ?? null;
    this._browserAgent = options.browserAgent ?? null;
    this._isAgentEnabled = options.isAgentEnabled ?? (() => true);
    this._onActivity = options.onActivity ?? (() => {});
    this._onPauseChange = options.onPauseChange ?? (() => {});
    this._onRateLimitLockout = options.onRateLimitLockout ?? (() => {});
    this._isGlobalReadOnly = options.isGlobalReadOnly ?? (() => false);
    this._onDecideApproval = options.onDecideApproval ?? null;
    this._onSetReadOnly = options.onSetReadOnly ?? null;
    this._dataDir = options.dataDir ?? getDefaultDataDir();
    this._getBrowserEngine = options.getBrowserEngine ?? (() => 'chrome');
    this._getBrowserMode = options.getBrowserMode ?? (() => 'isolated');
    this._getRecipeStore = options.getRecipeStore ?? (() => null);
    this._onApplyStorageState = options.onApplyStorageState;
    this._onCaptureStorageState = options.onCaptureStorageState;
    this._onRunRecipe = options.onRunRecipe;
    this._onSelfHealRecipe = options.onSelfHealRecipe;
    this._internalHeaderSecret = options.internalHeaderSecret || crypto.randomBytes(24).toString('hex');

    /** @type {http.Server | null} */
    this._server = null;
    /** @type {Map<string, Map<string, string>>} */
    this._upstreamToolKeyMaps = new Map();
    /** @type {Set<string>} */
    this._observedToolNames = new Set([
      ...READ_ONLY_ALLOWED_TOOLS,
      'browser_click',
      'browser_type',
      'browser_fill_form',
      'browser_press_key',
      'browser_hover',
      'browser_select_option',
      'browser_drag',
      'browser_file_upload',
      'browser_handle_dialog',
      'browser_evaluate',
      'browser_run_code',
      'browser_close',
      'browser_resize',
      'browser_mouse_click_xy',
      'browser_mouse_move_xy',
      'browser_mouse_drag_xy',
      'browser_install',
    ]);
    /** @type {http.Agent} */
    this._upstreamAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 30_000,
      maxSockets: 32,
    });
    this._paused = false;
    this._activeConnections = 0;
    this._totalForwarded = 0;
    /** @type {Set<import('node:net').Socket>} */
    this._sockets = new Set();
    /** @type {Set<{ upstreamReq: http.ClientRequest, res: http.ServerResponse, abortedByControl: string | null }>} */
    this._inFlight = new Set();
    /** @type {Set<AbortController>} */
    this._activeAgentControllers = new Set();
    /** @type {Map<string, AbortController>} */
    this._activeAgentByRequestId = new Map();

    // Transparent stale-session recovery state (scoped per session/client)
    /** @type {Map<string, { body: Buffer, accept: string }>} */
    this._sessionInitCache = new Map();
    /** @type {Map<string, { body: Buffer, accept: string }>} */
    this._clientInitCache = new Map();
    /** @type {Map<string, string>} */
    this._sessionMap = new Map();
    /** @type {Map<string, string>} */
    this._sessionNonces = new Map();
    /** @type {Map<string, SessionElementRefRegistry>} */
    this._sessionRefRegistries = new Map();
    /** @type {Map<string, Set<number>>} */
    this._sessionOwnedTabs = new Map();
    /** @type {SnapshotBaselineCache} */
    this._snapshotBaselineCache = new SnapshotBaselineCache();
    /** @type {BrowserSessionRegistry} */
    this._sessionRegistry = options.sessionRegistry ?? new BrowserSessionRegistry();
    this._getHeadlessCdpEndpoint = options.getHeadlessCdpEndpoint ?? (() => null);
    this._sessionRegistry.onEvict((sessionId) => this._cleanupSessionState(sessionId));
    /** @type {Map<string, Promise<string | null>>} */
    this._sessionRecoveryInFlight = new Map();
    /** @type {Map<string, http.ServerResponse>} */
    this._legacySseSessions = new Map();
    /** @type {Map<string, { toolName: string | null, sessionId: string | null, reqBodyBuf: Buffer | null, requestSessionId: string }>} */
    this._legacySsePendingCalls = new Map();
  }

  /**
   * Returns the active explicit browser session registry.
   *
   * @returns {BrowserSessionRegistry}
   */
  getSessionRegistry() {
    return this._sessionRegistry;
  }

  /**
   * Appends a non-default explicit `session_id` segment to a client session cache key.
   *
   * @param {string} baseKey
   * @param {string | null | undefined} sessionId
   * @returns {string}
   */
  _scopeSessionKey(baseKey, sessionId) {
    return typeof sessionId === 'string' && sessionId && sessionId !== DEFAULT_SESSION_ID
      ? `${baseKey}::${sessionId}`
      : baseKey;
  }

  /**
   * Releases per-session refs, tabs, nonces, and snapshot baselines when a session is closed or evicted.
   *
   * @param {string} sessionId
   */
  _cleanupSessionState(sessionId) {
    const suffix = `::${sessionId}`;
    for (const key of [...this._sessionMap.keys()]) {
      if (key === sessionId || key.endsWith(suffix)) {
        const upstreamSid = this._sessionMap.get(key);
        this._sessionMap.delete(key);
        if (upstreamSid) {
          this._closeUpstreamSessionBestEffort(upstreamSid);
        }
      }
    }
    for (const key of [...this._sessionNonces.keys()]) {
      if (key === sessionId || key.endsWith(suffix)) this._sessionNonces.delete(key);
    }
    for (const key of [...this._sessionRefRegistries.keys()]) {
      if (key === sessionId || key.endsWith(suffix)) this._sessionRefRegistries.delete(key);
    }
    for (const key of [...this._sessionOwnedTabs.keys()]) {
      if (key === sessionId || key.endsWith(suffix)) this._sessionOwnedTabs.delete(key);
    }
    this._snapshotBaselineCache.deleteByPrefix(sessionId);
  }

  /**
   * Sends a best-effort HTTP DELETE to tear down an upstream Playwright MCP session.
   *
   * @param {string} upstreamSessionId
   */
  _closeUpstreamSessionBestEffort(upstreamSessionId) {
    if (!upstreamSessionId || !this.upstreamPort) return;
    try {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.upstreamPort,
          path: '/mcp',
          method: 'DELETE',
          headers: { 'mcp-session-id': upstreamSessionId },
          timeout: 3000,
        },
        (res) => {
          res.resume();
        }
      );
      req.on('error', () => {});
      req.on('timeout', () => req.destroy());
      req.end();
    } catch {
      // Best-effort cleanup only.
    }
  }

  /**
   * Starts listening strictly on `127.0.0.1:<listenPort>`.
   *
   * @returns {Promise<number>} Actual bound port.
   */
  async start() {
    if (this._server) {
      return this.getPort();
    }
    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });
    server.requestTimeout = 0;
    server.keepAliveTimeout = 300_000;
    server.headersTimeout = 305_000;
    server.on('connection', (socket) => {
      this._sockets.add(socket);
      socket.on('close', () => {
        this._sockets.delete(socket);
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.listenPort, this.host, () => {
        server.off('error', reject);
        resolve(undefined);
      });
    });

    this._server = server;
    this._sessionRegistry.startSweeper();
    return this.getPort();
  }

  /**
   * Gracefully stops the proxy server, closes active sockets, and destroys the keep-alive agent.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const server = this._server;
    this._server = null;
    this._sessionRegistry.stopSweeper();
    this._approvalQueue?.rejectAll('Proxy server stopping.');
    this._abortInFlight('Proxy stopping');
    this._upstreamAgent.destroy();

    if (!server) return;

    for (const socket of this._sockets) {
      socket.destroy();
    }
    this._sockets.clear();
    this._legacySseSessions.clear();
    this._legacySsePendingCalls.clear();

    await new Promise((resolve) => {
      server.close(() => resolve(undefined));
    });
  }

  /**
   * Aborts all in-flight upstream proxy requests immediately (used on Pause Kill-Switch and stop).
   *
   * @param {string} reason
   */
  _abortInFlight(reason) {
    for (const ac of this._activeAgentControllers) {
      try {
        ac.abort(new Error(reason));
      } catch {
        // Ignore already aborted controllers.
      }
    }
    this._activeAgentControllers.clear();
    this._activeAgentByRequestId.clear();

    for (const entry of this._inFlight) {
      entry.abortedByControl = reason;
      try {
        if (!entry.res.headersSent && this._paused) {
          sendJson(entry.res, 503, { error: 'Local Browser MCP proxy is paused by operator.' });
        } else if (!entry.res.writableEnded) {
          entry.res.end();
        }
      } catch {
        // Ignore already closed responses.
      }
      try {
        entry.upstreamReq.destroy();
      } catch {
        // Ignore already destroyed requests.
      }
    }
    this._inFlight.clear();
  }

  /**
   * Returns the bound TCP port.
   *
   * @returns {number}
   */
  getPort() {
    const addr = this._server?.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return this.listenPort;
  }

  /**
   * Returns the per-boot internal shared secret required to trust forwarded `x-lmcp-*` headers.
   *
   * @returns {string}
   */
  getInternalHeaderSecret() {
    return this._internalHeaderSecret;
  }

  /**
   * Verifies the per-boot internal shared secret header before trusting `x-lmcp-*` headers.
   *
   * @param {http.IncomingMessage} req
   * @returns {boolean}
   */
  _hasTrustedInternalHeaders(req) {
    const provided = req.headers['x-lmcp-internal-secret'];
    if (typeof provided !== 'string' || !provided) return false;
    return verifyToken(provided, this._internalHeaderSecret);
  }

  /**
   * Returns whether the proxy pause kill-switch is engaged.
   *
   * @returns {boolean}
   */
  isPaused() {
    return this._paused;
  }

  /**
   * Engages or releases the proxy pause kill-switch.
   *
   * @param {boolean} paused
   */
  setPaused(paused) {
    const next = Boolean(paused);
    if (this._paused !== next) {
      this._paused = next;
      if (next) {
        this._approvalQueue?.rejectAll('Paused by operator Kill-Switch.');
        this._abortInFlight('Paused by operator Kill-Switch');
      }
      this._onPauseChange(next);
    }
  }

  /**
   * Returns current proxy runtime metrics.
   *
   * @returns {{ running: boolean, host: string, port: number, upstreamPort: number, paused: boolean, activeConnections: number, activeSessions: number, totalForwarded: number }}
   */
  getStats() {
    return {
      running: this._server !== null,
      host: this.host,
      port: this.getPort(),
      upstreamPort: this.upstreamPort,
      paused: this._paused,
      activeConnections: this._activeConnections,
      activeSessions: this._sessionMap.size,
      totalForwarded: this._totalForwarded,
    };
  }

  /**
   * Stores a client-to-upstream session mapping with a bounded 100-entry FIFO cap.
   *
   * @param {string} clientSessionId
   * @param {string} upstreamSessionId
   */
  _setSessionMapping(clientSessionId, upstreamSessionId) {
    if (this._sessionMap.has(clientSessionId)) {
      this._sessionMap.delete(clientSessionId);
    } else if (this._sessionMap.size >= 100) {
      const oldest = this._sessionMap.keys().next().value;
      if (oldest !== undefined) this._sessionMap.delete(oldest);
    }
    this._sessionMap.set(clientSessionId, upstreamSessionId);
  }

  /**
   * Performs a single internal loopback `POST /mcp` request (used for transparent session re-initialization
   * and `browser_run_task` sub-steps), honoring AbortSignal and request timeout.
   *
   * @param {Buffer} body
   * @param {http.OutgoingHttpHeaders} headers
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: Buffer }>}
   */
  _internalUpstreamPost(body, headers, options = {}) {
    const { signal, timeoutMs = 30_000 } = options;
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Upstream request aborted'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;

      /** @param {Error} err */
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        const reason = signal?.reason instanceof Error ? signal.reason : new Error('Upstream request aborted');
        try {
          req.destroy(reason);
        } catch {
          // Ignore already destroyed request.
        }
        fail(reason);
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.upstreamPort,
          agent: this._upstreamAgent,
          method: 'POST',
          path: '/mcp',
          headers: {
            ...headers,
            host: `127.0.0.1:${this.upstreamPort}`,
            'content-length': String(body.length),
          },
        },
        async (res) => {
          try {
            const buf = await readStreamBuffer(res, MAX_TRANSFORM_RESPONSE_BYTES);
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ statusCode: res.statusCode ?? 502, headers: res.headers, body: buf });
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        }
      );

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`Upstream Playwright request timed out after ${timeoutMs}ms`);
          try {
            req.destroy(timeoutErr);
          } catch {
            // Ignore.
          }
          fail(timeoutErr);
        }, timeoutMs);
      }

      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => fail(err));
      req.end(body);
    });
  }

  /**
   * Returns (or creates) a CSPRNG session nonce bound to `sessionKey` (bounded FIFO cap of 200 entries).
   *
   * @param {string} sessionKey
   * @returns {string}
   */
  _getOrCreateSessionNonce(sessionKey) {
    const key = sessionKey || 'default';
    const existing = this._sessionNonces.get(key);
    if (existing) return existing;
    const nonce = createSessionNonce();
    this._bindSessionNonce(key, nonce);
    return nonce;
  }

  /**
   * Binds `sessionKey` to `nonce` (bounded FIFO cap of 200 entries) so `initialize` instructions
   * and subsequent `tools/call` envelopes share the exact same per-session delimiter.
   *
   * @param {string} sessionKey
   * @param {string} nonce
   */
  _bindSessionNonce(sessionKey, nonce) {
    if (!sessionKey || !nonce) return;
    if (this._sessionNonces.has(sessionKey)) {
      this._sessionNonces.delete(sessionKey);
    } else if (this._sessionNonces.size >= 200) {
      const oldest = this._sessionNonces.keys().next().value;
      if (oldest !== undefined) this._sessionNonces.delete(oldest);
    }
    this._sessionNonces.set(sessionKey, nonce);
  }

  /**
   * Returns (or creates) the per-session monotonic element ref registry (bounded FIFO cap of 200 entries).
   *
   * @param {string} sessionKey
   * @returns {SessionElementRefRegistry}
   */
  _getOrCreateRefRegistry(sessionKey) {
    const key = sessionKey || 'default';
    const existing = this._sessionRefRegistries.get(key);
    if (existing) return existing;
    const registry = new SessionElementRefRegistry();
    if (this._sessionRefRegistries.size >= 200) {
      const oldest = this._sessionRefRegistries.keys().next().value;
      if (oldest !== undefined) this._sessionRefRegistries.delete(oldest);
    }
    this._sessionRefRegistries.set(key, registry);
    return registry;
  }

  /**
   * Records or removes agent-owned tab indices after a `browser_tabs` `new`/`close` response
   * (shared across both POST-SSE and buffered JSON response paths).
   *
   * @param {string} sessionKey
   * @param {Buffer} reqBodyBuf
   * @param {string} respText
   */
  _recordOwnedTabUpdate(sessionKey, reqBodyBuf, respText) {
    try {
      const reqObj = JSON.parse(reqBodyBuf.toString('utf8'));
      const tabAct = String(reqObj?.params?.arguments?.action || '')
        .trim()
        .toLowerCase();
      const ownedTabs = this._getOrCreateOwnedTabs(sessionKey);
      if (tabAct === 'new') {
        const curMatch = /(?:^|\n|\\n)\s*-\s*(\d+):\s*\(current\)/i.exec(respText);
        if (curMatch?.[1]) {
          ownedTabs.add(Number.parseInt(curMatch[1], 10));
        }
      } else if (tabAct === 'close') {
        const idx = reqObj?.params?.arguments?.index;
        if (typeof idx === 'number' && Number.isInteger(idx)) {
          /** @type {number[]} */
          const next = [];
          for (const existing of ownedTabs) {
            if (existing === idx) continue;
            next.push(existing > idx ? existing - 1 : existing);
          }
          ownedTabs.clear();
          for (const n of next) ownedTabs.add(n);
        }
      }
    } catch {
      // Ignore malformed JSON during tab-ownership bookkeeping.
    }
  }

  /**
   * Returns (or creates) the set of tab indices opened by `sessionKey` (bounded FIFO cap of 200 entries).
   *
   * @param {string} sessionKey
   * @returns {Set<number>}
   */
  _getOrCreateOwnedTabs(sessionKey) {
    const key = sessionKey || 'default';
    const existing = this._sessionOwnedTabs.get(key);
    if (existing) return existing;
    /** @type {Set<number>} */
    const tabs = new Set();
    if (this._sessionOwnedTabs.size >= 200) {
      const oldest = this._sessionOwnedTabs.keys().next().value;
      if (oldest !== undefined) this._sessionOwnedTabs.delete(oldest);
    }
    this._sessionOwnedTabs.set(key, tabs);
    return tabs;
  }

  /**
   * Builds shared `transformMcpResponsePayload` options for `tools/list` injection and capability gating.
   * Consolidates the legacy SSE, buffered-POST SSE, and buffered-POST JSON transformation paths.
   *
   * @param {http.IncomingMessage} req
   * @param {{ readOnlyMode: boolean, disabledTools?: string[] }} policy
   * @param {{ rpcMethod: string | null, toolName: string | null, isBatch?: boolean, includeExtraTools: boolean, sessionNonceKey?: string, sessionNonce?: string, diffMode?: import('./mcp-transform.js').SnapshotDiffMode, viewportOnly?: boolean, sessionId?: string, tabId?: string | number }} meta
   * @returns {Promise<import('./mcp-transform.js').TransformMcpContext>}
   */
  async _buildTransformOptions(req, policy, meta) {
    const extraTools = meta.includeExtraTools
      ? await this._buildInjectedTools(this._isLocalhostRequest(req))
      : undefined;
    const outputDir = this._getPlaywrightOutputDir() || path.join(getDefaultDataDir(), 'output');
    const caps = this._getBrowserCapabilities();
    const rawSid = req.headers['mcp-session-id'];
    const clientSid = Array.isArray(rawSid) ? rawSid[0] : (rawSid ?? '');
    const baseNonceKey = meta.sessionNonceKey || clientSid || this._deriveInitCacheKey(req, req.socket?.remoteAddress);
    const nonceKey = this._scopeSessionKey(baseNonceKey, meta.sessionId);
    const sessionNonce = meta.sessionNonce || this._getOrCreateSessionNonce(nonceKey);
    const elementRefRegistry = this._getOrCreateRefRegistry(nonceKey);
    const restrictToOwnedTabs = this._getBrowserMode() === 'extension' && !this._getPolicy().capabilities?.allTabs;
    const ownedTabIndices = restrictToOwnedTabs ? this._getOrCreateOwnedTabs(nonceKey) : null;
    return {
      readOnlyMode: policy.readOnlyMode,
      disabledTools: policy.disabledTools,
      rpcMethod: meta.rpcMethod,
      toolName: meta.toolName,
      screenshotOptions: this._getScreenshotOptions(),
      gallery: this._screenshotGallery,
      extraTools,
      allowedRoots: [outputDir],
      isBatch: meta.isBatch ?? false,
      supportsPdf: caps.supportsPdf,
      sessionNonce,
      stripHiddenText: Boolean(this._isStripHiddenTextEnabled()),
      elementRefRegistry,
      restrictToOwnedTabs,
      ownedTabIndices,
      diffMode: meta.diffMode,
      viewportOnly: meta.viewportOnly,
      snapshotCache:
        meta.toolName && (DIFF_CAPABLE_MUTATING_TOOLS.has(meta.toolName) || meta.toolName === 'browser_snapshot')
          ? this._snapshotBaselineCache
          : null,
      snapshotCacheKey: SnapshotBaselineCache.buildKey(nonceKey, meta.tabId ?? '0'),
      telemetry: this._telemetry,
      upstreamToolKeyMaps: this._upstreamToolKeyMaps,
    };
  }

  /**
   * Builds the list of synthetic tools to inject into `tools/list` responses.
   *
   * @param {boolean} [_isLocalhost]
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async _buildInjectedTools(_isLocalhost = false) {
    /** @type {Array<Record<string, unknown>>} */
    const injected = [
      BROWSER_OPEN_MONITOR_TOOL,
      BROWSER_APP_GET_STATE_TOOL,
      BROWSER_APP_GET_SCREENSHOT_TOOL,
      BROWSER_SCREENSHOT_DIFF_TOOL,
      ...BROWSER_STATE_RECIPE_TOOL_DEFS,
      ...BROWSER_SESSION_TOOL_DEFS,
    ];
    if (this._browserAgent) {
      injected.push(
        BROWSER_BATCH_STEPS_TOOL,
        BROWSER_INSPECT_PAGE_TOOL,
        BROWSER_EXTRACT_TOOL,
        BROWSER_READ_ARTICLE_TOOL,
        BROWSER_SCROLL_CAPTURE_TOOL
      );
      if (this._llmRouter && this._isAgentEnabled()) {
        const hasProvider = await this._llmRouter.hasAvailableProvider().catch(() => false);
        if (hasProvider) {
          injected.push(BROWSER_RUN_TASK_TOOL);
        }
      }
    }
    return injected;
  }

  /**
   * Inserts an `initialize` payload into a bounded cache map (FIFO cap of 100 entries).
   *
   * @param {Map<string, { body: Buffer, accept: string }>} cache
   * @param {string} key
   * @param {{ body: Buffer, accept: string }} entry
   */
  _setBoundedInitEntry(cache, key, entry) {
    if (!cache.has(key) && cache.size >= 100) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, entry);
  }

  /**
   * Computes an isolated cache key for `initialize` payloads scoped by client/key identity + session ID
   * (never bare `clientIp`, which collides across distinct loopback clients on `127.0.0.1`).
   *
   * @param {http.IncomingMessage} req
   * @param {string | null | undefined} clientIp
   * @returns {string}
   */
  _deriveInitCacheKey(req, clientIp) {
    const trusted = this._hasTrustedInternalHeaders(req);
    const clientId = trusted ? String(req.headers['x-lmcp-client-id'] || '').trim() : '';
    const keyId = trusted ? String(req.headers['x-lmcp-key-id'] || '').trim() : '';
    const authHdr = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const authHash = authHdr ? crypto.createHash('sha256').update(authHdr).digest('hex').slice(0, 16) : 'noauth';
    return clientId || keyId || `${clientIp || 'unknown'}:${authHash}`;
  }

  /**
   * Looks up a cached `initialize` payload scoped strictly to this session or isolated client key.
   *
   * @param {string | null | undefined} clientSessionId
   * @param {string | null | undefined} mappedSessionId
   * @param {string | null | undefined} clientCacheKey
   * @returns {{ body: Buffer, accept: string } | null}
   */
  _getInitEntry(clientSessionId, mappedSessionId, clientCacheKey) {
    return (
      (clientSessionId ? this._sessionInitCache.get(clientSessionId) : undefined) ??
      (mappedSessionId ? this._sessionInitCache.get(mappedSessionId) : undefined) ??
      (clientCacheKey ? this._clientInitCache.get(clientCacheKey) : undefined) ??
      null
    );
  }

  /**
   * Re-initializes a fresh upstream MCP session using the cached `initialize` payload
   * and returns the new upstream `Mcp-Session-Id`.
   *
   * @param {string | null} [clientSessionId]
   * @param {AbortSignal} [signal]
   * @param {string | null} [clientIp]
   * @returns {Promise<string | null>}
   */
  async _reinitializeUpstreamSession(clientSessionId = null, signal = undefined, clientIp = null) {
    const mapped = clientSessionId ? this._sessionMap.get(clientSessionId) : undefined;
    const cached = this._getInitEntry(clientSessionId, mapped, clientIp);
    if (!cached) return null;
    try {
      const initRes = await this._internalUpstreamPost(
        cached.body,
        {
          'content-type': 'application/json',
          accept: cached.accept,
        },
        { signal, timeoutMs: 15_000 }
      );
      if (initRes.statusCode < 200 || initRes.statusCode >= 300) {
        return null;
      }
      const rawSession = initRes.headers['mcp-session-id'];
      const newSessionId = Array.isArray(rawSession) ? rawSession[0] : rawSession;
      if (!newSessionId) return null;

      // Send MCP notifications/initialized handshake
      const notifBody = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), 'utf8');
      await this._internalUpstreamPost(
        notifBody,
        {
          'content-type': 'application/json',
          accept: cached.accept,
          'mcp-session-id': newSessionId,
        },
        { signal, timeoutMs: 10_000 }
      ).catch(() => {});

      return newSessionId;
    } catch {
      return null;
    }
  }

  /**
   * Deduplicates concurrent stale-session recovery handshakes per `clientSessionId`.
   *
   * @param {string} clientSessionId
   * @param {AbortSignal} [signal]
   * @param {string | null} [clientIp]
   * @returns {Promise<string | null>}
   */
  async _recoverUpstreamSession(clientSessionId, signal, clientIp = null) {
    const existing = this._sessionRecoveryInFlight.get(clientSessionId);
    if (existing) {
      return existing;
    }
    const promise = (async () => {
      const mapped = this._sessionMap.get(clientSessionId);
      const cached = this._getInitEntry(clientSessionId, mapped, clientIp);
      const newId = await this._reinitializeUpstreamSession(clientSessionId, signal, clientIp);
      if (newId) {
        this._setSessionMapping(clientSessionId, newId);
        if (cached) {
          this._setBoundedInitEntry(this._sessionInitCache, newId, cached);
        }
        this._telemetry?.recordSessionRecovered();
      }
      return newId;
    })().finally(() => {
      this._sessionRecoveryInFlight.delete(clientSessionId);
    });
    this._sessionRecoveryInFlight.set(clientSessionId, promise);
    return promise;
  }

  /**
   * Handles a single incoming HTTP request with a top-level safety wrapper.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {Promise<void>}
   */
  async _handleRequest(req, res) {
    try {
      await this._handleRequestInner(req, res);
    } catch (err) {
      const activeToken = this._getActiveToken();
      const msg = redactInlineCredentials(redactToken(err instanceof Error ? err.message : String(err), activeToken));
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, { error: 'Internal proxy error', detail: msg });
      } else if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore already closed response.
        }
      }
    }
  }

  /**
   * Inner request lifecycle handler.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {Promise<void>}
   */
  async _handleRequestInner(req, res) {
    const startedAt = Date.now();
    const clientIp = extractClientIp(req);
    const httpMethod = req.method || 'GET';
    const rawUrl = req.url || '/';
    const activeToken = this._getActiveToken();

    // 1. Check per-IP rate-limit lockout first
    const limitDecision = this._rateLimiter.check(clientIp);
    if (!limitDecision.allowed) {
      this._telemetry?.recordOutcome('rate_limited');
      sendJson(
        res,
        429,
        { error: 'Too many failed authentication attempts. Try again later.' },
        { 'retry-after': String(limitDecision.retryAfterSec) }
      );
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: 'unknown',
          path: rawUrl,
          rpcMethod: null,
          toolName: null,
          argsSummary: null,
          statusCode: 429,
          durationMs: Date.now() - startedAt,
          outcome: 'rate_limited',
          note: `Locked out (${limitDecision.retryAfterSec}s remaining)`,
        },
        activeToken
      );
      return;
    }

    // 2. Strict path-token route parse + constant-time verification
    const parsed = parseProxyPath(rawUrl);
    if (!parsed || !verifyToken(parsed.token, activeToken)) {
      this._telemetry?.recordOutcome('blocked');
      const strike = this._rateLimiter.recordFailure(clientIp);
      if (strike.locked) {
        this._onRateLimitLockout(clientIp, strike.retryAfterSec);
      }
      sendJson(res, 403, { error: 'Forbidden' });
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: parsed?.endpoint ?? 'unknown',
          path: rawUrl,
          rpcMethod: null,
          toolName: null,
          argsSummary: null,
          statusCode: 403,
          durationMs: Date.now() - startedAt,
          outcome: 'denied',
          note: strike.locked
            ? `Invalid path/token; IP locked out for ${strike.retryAfterSec}s`
            : 'Invalid path or secret token',
        },
        activeToken
      );
      return;
    }

    this._rateLimiter.recordSuccess(clientIp);

    // 3. Buffer request body on methods that carry JSON-RPC payloads
    const shouldReadBody = httpMethod === 'POST' || httpMethod === 'PUT' || httpMethod === 'PATCH';
    /** @type {Buffer | null} */
    let bodyBuf = null;
    let bodyText = '';
    /** @type {unknown} */
    let parsedBody = null;
    /** @type {import('../shared/audit-log.js').ParsedRpcInfo} */
    let rpcInfo = { rpcMethod: null, toolName: null, argsSummary: null, argsPayload: null, rpcId: null };
    let batchInfo = inspectRpcBatch('');

    if (shouldReadBody) {
      try {
        bodyBuf = await readStreamBuffer(req, MAX_BODY_BYTES);
        if (bodyBuf.length > 0) {
          bodyText = bodyBuf.toString('utf8');
          try {
            parsedBody = JSON.parse(bodyText);
          } catch {
            parsedBody = null;
          }
          rpcInfo = parseMcpRpcSummary(bodyText, activeToken);
          batchInfo = inspectRpcBatch(parsedBody !== null ? parsedBody : bodyText);
        }
      } catch (err) {
        const status = /** @type {Error & { statusCode?: number }} */ (err).statusCode ?? 400;
        sendJson(res, status, { error: status === 413 ? 'Payload too large' : 'Invalid request body' });
        this._auditLog.record(
          {
            clientIp,
            httpMethod,
            transport: parsed.endpoint,
            path: rawUrl,
            rpcMethod: null,
            toolName: null,
            argsSummary: null,
            statusCode: status,
            durationMs: Date.now() - startedAt,
            outcome: 'error',
            note: redactInlineCredentials(redactToken(err instanceof Error ? err.message : String(err), activeToken)),
          },
          activeToken
        );
        return;
      }
    }

    // 4. Instant Pause / Kill-Switch check
    if (this._paused) {
      if (shouldReadBody) {
        sendJson(res, 503, {
          jsonrpc: '2.0',
          id: rpcInfo.rpcId,
          error: {
            code: -32000,
            message: 'Local Browser MCP proxy is paused by operator.',
          },
        });
      } else {
        sendJson(res, 503, { error: 'Local Browser MCP proxy is paused by operator.' });
      }
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: parsed.endpoint,
          path: rawUrl,
          rpcMethod: rpcInfo.rpcMethod,
          toolName: rpcInfo.toolName,
          argsSummary: rpcInfo.argsSummary,
          argsPayload: rpcInfo.argsPayload,
          statusCode: 503,
          durationMs: Date.now() - startedAt,
          outcome: 'paused',
          note: 'Blocked by operator Pause Kill-Switch',
        },
        activeToken
      );
      return;
    }

    // 5. Proxy-Level Tool Policy Guardrails (Read-Only, SSRF/DNS/Domain blocklist, Batch-safe Interactive Approval)
    const trustedInternal = this._hasTrustedInternalHeaders(req);
    const basePolicy = this._getPolicy();
    const forceReadOnly = trustedInternal && req.headers['x-lmcp-read-only'] === '1';
    const policy = forceReadOnly ? { ...basePolicy, readOnlyMode: true } : basePolicy;
    if (shouldReadBody && bodyText) {
      const batchCallItems = extractToolCallItems(bodyText);
      const hasPdfCall =
        (rpcInfo.rpcMethod === 'tools/call' && rpcInfo.toolName === 'browser_pdf_save') ||
        batchCallItems.some((item) => item.toolName === 'browser_pdf_save');
      if (hasPdfCall) {
        const caps = this._getBrowserCapabilities();
        if (!caps.supportsPdf) {
          this._telemetry?.recordOutcome('blocked');
          const msg =
            'Tool "browser_pdf_save" is not supported on the active browser engine. Switch browserEngine to chrome, chromium, or msedge to save PDFs.';
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: rpcInfo.rpcId,
            error: { code: -32001, message: msg },
          });
          this._auditLog.record(
            {
              clientIp,
              httpMethod,
              transport: parsed.endpoint,
              path: rawUrl,
              rpcMethod: rpcInfo.rpcMethod,
              toolName: rpcInfo.toolName,
              argsSummary: rpcInfo.argsSummary,
              argsPayload: rpcInfo.argsPayload,
              statusCode: 400,
              durationMs: Date.now() - startedAt,
              outcome: 'policy_blocked',
              note: msg,
            },
            activeToken
          );
          return;
        }
      }
      const decision = await evaluateToolCallPolicyAsync(bodyText, policy, this._dnsLookupFn);
      if (decision.action === 'block') {
        this._telemetry?.recordOutcome('blocked');
        sendJson(res, 403, {
          jsonrpc: '2.0',
          id: rpcInfo.rpcId,
          error: {
            code: decision.rpcErrorCode ?? -32001,
            message: decision.reason ?? 'Tool call blocked by proxy security policy.',
            ...(decision.errorCode || decision.remediationHint
              ? {
                  data: {
                    ...(decision.errorCode ? { code: decision.errorCode } : {}),
                    ...(decision.remediationHint ? { remediation_hint: decision.remediationHint } : {}),
                  },
                }
              : {}),
          },
        });
        this._auditLog.record(
          {
            clientIp,
            httpMethod,
            transport: parsed.endpoint,
            path: rawUrl,
            rpcMethod: rpcInfo.rpcMethod,
            toolName: rpcInfo.toolName,
            argsSummary: rpcInfo.argsSummary,
            argsPayload: rpcInfo.argsPayload,
            statusCode: 403,
            durationMs: Date.now() - startedAt,
            outcome: 'policy_blocked',
            note: decision.reason,
          },
          activeToken
        );
        return;
      }

      const rawPolicySid = req.headers['mcp-session-id'];
      const basePolicyKey =
        (Array.isArray(rawPolicySid) ? rawPolicySid[0] : rawPolicySid) || this._deriveInitCacheKey(req, clientIp);
      let explicitPolicySid = DEFAULT_SESSION_ID;
      for (const item of batchCallItems) {
        if (item.toolName && BROWSER_SESSION_TOOL_NAMES.has(item.toolName)) continue;
        if (typeof item.args?.session_id === 'string' && item.args.session_id.trim()) {
          try {
            explicitPolicySid = normalizeSessionId(item.args.session_id);
          } catch {
            // Invalid session_id will be rejected with -32602 by the request parser below.
          }
          break;
        }
      }
      const policySessionKey = this._scopeSessionKey(basePolicyKey, explicitPolicySid);

      // Tab-ownership isolation in Bridge/attached (`extension`) mode when `allTabs` is false
      if (this._getBrowserMode() === 'extension' && !policy.capabilities?.allTabs) {
        const ownedTabs = this._getOrCreateOwnedTabs(policySessionKey);
        const TAB_OWNERSHIP_EXEMPT_TOOLS = new Set([...BROWSER_SESSION_TOOL_NAMES]);
        for (const item of batchCallItems) {
          if (item.toolName === 'browser_tabs') {
            const act = String(item.tabAction || '')
              .trim()
              .toLowerCase();
            if (act === 'select' || act === 'close') {
              const rawIdx = item.args?.index;
              const idx = typeof rawIdx === 'number' && Number.isInteger(rawIdx) ? rawIdx : null;
              if (idx === null || !ownedTabs.has(idx)) {
                const remediationHint =
                  'Enable permission "allTabs" in /browser dashboard settings to access pre-existing user tabs.';
                const msg = `${POLICY_SCOPE_REQUIRED}: permission "allTabs" is not enabled in Local Browser settings. Tab ${idx === null ? '(unspecified)' : `#${idx}`} is not owned by this agent session. Hint: ${remediationHint}`;
                this._telemetry?.recordOutcome('blocked');
                sendJson(res, 403, {
                  jsonrpc: '2.0',
                  id: rpcInfo.rpcId,
                  error: {
                    code: -32001,
                    message: msg,
                    data: { code: POLICY_SCOPE_REQUIRED, remediation_hint: remediationHint },
                  },
                });
                this._auditLog.record(
                  {
                    clientIp,
                    httpMethod,
                    transport: parsed.endpoint,
                    path: rawUrl,
                    rpcMethod: rpcInfo.rpcMethod,
                    toolName: rpcInfo.toolName,
                    argsSummary: rpcInfo.argsSummary,
                    argsPayload: rpcInfo.argsPayload,
                    statusCode: 403,
                    durationMs: Date.now() - startedAt,
                    outcome: 'policy_blocked',
                    note: msg,
                  },
                  activeToken
                );
                return;
              }
            }
            continue;
          }
          const isExemptTool =
            TAB_OWNERSHIP_EXEMPT_TOOLS.has(item.toolName) || item.toolName.startsWith('browser_session_');
          if (ownedTabs.size === 0 && !isExemptTool) {
            const remediationHint =
              'Open an agent-owned tab via browser_tabs({ action: "new" }) first, or enable permission "allTabs" in /browser dashboard settings.';
            const msg = `${POLICY_SCOPE_REQUIRED}: permission "allTabs" is not enabled in Local Browser settings and this agent session owns no tabs yet. Hint: ${remediationHint}`;
            this._telemetry?.recordOutcome('blocked');
            sendJson(res, 403, {
              jsonrpc: '2.0',
              id: rpcInfo.rpcId,
              error: {
                code: -32001,
                message: msg,
                data: { code: POLICY_SCOPE_REQUIRED, remediation_hint: remediationHint },
              },
            });
            this._auditLog.record(
              {
                clientIp,
                httpMethod,
                transport: parsed.endpoint,
                path: rawUrl,
                rpcMethod: rpcInfo.rpcMethod,
                toolName: rpcInfo.toolName,
                argsSummary: rpcInfo.argsSummary,
                argsPayload: rpcInfo.argsPayload,
                statusCode: 403,
                durationMs: Date.now() - startedAt,
                outcome: 'policy_blocked',
                note: msg,
              },
              activeToken
            );
            return;
          }
        }
      }

      const checkStaleRefs = () => {
        const refRegistry = this._sessionRefRegistries.get(policySessionKey);
        if (!refRegistry || refRegistry.generation === 0) return null;
        for (const item of batchCallItems) {
          const verdict = refRegistry.verifyToolCall(item.toolName, item.args);
          if (!verdict.ok) return verdict;
        }
        return null;
      };
      const preStale = checkStaleRefs();
      if (preStale) {
        this._telemetry?.recordOutcome('blocked');
        sendJson(res, 409, {
          jsonrpc: '2.0',
          id: rpcInfo.rpcId,
          error: {
            code: -32003,
            message: `${preStale.reason} Hint: ${preStale.remediation_hint}`,
            data: {
              code: STALE_ELEMENT_REF,
              remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
              ...(preStale.updated_diff ? { updated_diff: preStale.updated_diff } : {}),
            },
          },
        });
        this._auditLog.record(
          {
            clientIp,
            httpMethod,
            transport: parsed.endpoint,
            path: rawUrl,
            rpcMethod: rpcInfo.rpcMethod,
            toolName: rpcInfo.toolName,
            argsSummary: rpcInfo.argsSummary,
            argsPayload: rpcInfo.argsPayload,
            statusCode: 409,
            durationMs: Date.now() - startedAt,
            outcome: 'policy_blocked',
            note: preStale.reason,
          },
          activeToken
        );
        return;
      }

      if (decision.action === 'require_approval') {
        if (!this._approvalQueue) {
          this._telemetry?.recordOutcome('blocked');
          sendJson(res, 403, {
            jsonrpc: '2.0',
            id: rpcInfo.rpcId,
            error: {
              code: -32002,
              message: `Tool "${rpcInfo.toolName}" requires operator approval, but approval queue is unavailable.`,
            },
          });
          this._auditLog.record(
            {
              clientIp,
              httpMethod,
              transport: parsed.endpoint,
              path: rawUrl,
              rpcMethod: rpcInfo.rpcMethod,
              toolName: rpcInfo.toolName,
              argsSummary: rpcInfo.argsSummary,
              argsPayload: rpcInfo.argsPayload,
              statusCode: 403,
              durationMs: Date.now() - startedAt,
              outcome: 'approval_denied',
              note: 'Approval queue unavailable (fail closed)',
            },
            activeToken
          );
          return;
        }
        const approvalLowerSet = new Set(
          (decision.approvalTools && decision.approvalTools.length > 0
            ? decision.approvalTools
            : rpcInfo.toolName
              ? [rpcInfo.toolName]
              : []
          ).map((t) => String(t).toLowerCase())
        );
        const approvalItems = batchCallItems.filter((item) => approvalLowerSet.has(item.toolName.toLowerCase()));
        const itemsToApprove =
          approvalItems.length > 0
            ? approvalItems.map((item) => ({
                toolName: item.toolName,
                args: item.args ?? null,
                argsSummary: item.argsSummary
                  ? redactInlineCredentials(redactToken(item.argsSummary, activeToken))
                  : rpcInfo.argsSummary,
              }))
            : (decision.approvalTools && decision.approvalTools.length > 0
                ? decision.approvalTools
                : rpcInfo.toolName
                  ? [rpcInfo.toolName]
                  : []
              ).map((toolName) => {
                /** @type {Record<string, unknown> | null} */
                let parsedArgs = null;
                if (rpcInfo.argsPayload) {
                  try {
                    const obj = JSON.parse(String(rpcInfo.argsPayload));
                    if (obj && typeof obj === 'object') parsedArgs = obj;
                  } catch {
                    // Ignore malformed payload.
                  }
                }
                return { toolName, args: parsedArgs, argsSummary: rpcInfo.argsSummary };
              });

        const abortController = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        };
        res.once('close', onClientClose);

        try {
          for (const item of itemsToApprove) {
            const toolName = item.toolName;
            const scopeKey = buildBrowserScopeKey(toolName, item.args);
            const grantable = !NON_GRANTABLE_BROWSER_TOOLS.has(toolName.toLowerCase());
            const approval = await this._approvalQueue.requestApproval({
              toolName,
              argsSummary: item.argsSummary,
              clientIp,
              timeoutMs: this._getApprovalTimeoutMs(),
              signal: abortController.signal,
              scopeKey,
              grantable,
            });
            if (!approval.approved) {
              this._telemetry?.recordOutcome('blocked');
              if (!res.writableEnded && !res.destroyed) {
                sendJson(res, 403, {
                  jsonrpc: '2.0',
                  id: rpcInfo.rpcId,
                  error: {
                    code: -32002,
                    message: `Tool "${toolName}" denied: ${approval.reason}`,
                  },
                });
              }
              this._auditLog.record(
                {
                  clientIp,
                  httpMethod,
                  transport: parsed.endpoint,
                  path: rawUrl,
                  rpcMethod: rpcInfo.rpcMethod,
                  toolName,
                  argsSummary: rpcInfo.argsSummary,
                  argsPayload: rpcInfo.argsPayload,
                  statusCode: 403,
                  durationMs: Date.now() - startedAt,
                  outcome: 'approval_denied',
                  note: approval.reason,
                },
                activeToken
              );
              return;
            }
          }
        } finally {
          res.off('close', onClientClose);
        }

        if (res.writableEnded || res.destroyed) {
          return;
        }

        if (this._paused) {
          this._telemetry?.recordOutcome('blocked');
          sendJson(res, 503, {
            jsonrpc: '2.0',
            id: rpcInfo.rpcId,
            error: {
              code: -32000,
              message: 'Local Browser MCP proxy is paused by operator.',
            },
          });
          this._auditLog.record(
            {
              clientIp,
              httpMethod,
              transport: parsed.endpoint,
              path: rawUrl,
              rpcMethod: rpcInfo.rpcMethod,
              toolName: rpcInfo.toolName,
              argsSummary: rpcInfo.argsSummary,
              argsPayload: rpcInfo.argsPayload,
              statusCode: 503,
              durationMs: Date.now() - startedAt,
              outcome: 'paused',
              note: 'Blocked by operator Pause Kill-Switch while awaiting approval',
            },
            activeToken
          );
          return;
        }

        if (!verifyToken(parsed.token, this._getActiveToken())) {
          this._telemetry?.recordOutcome('blocked');
          sendJson(res, 403, { error: 'Forbidden' });
          this._auditLog.record(
            {
              clientIp,
              httpMethod,
              transport: parsed.endpoint,
              path: rawUrl,
              rpcMethod: rpcInfo.rpcMethod,
              toolName: rpcInfo.toolName,
              argsSummary: rpcInfo.argsSummary,
              argsPayload: rpcInfo.argsPayload,
              statusCode: 403,
              durationMs: Date.now() - startedAt,
              outcome: 'denied',
              note: 'Secret token rotated while awaiting approval',
            },
            activeToken
          );
          return;
        }

        if (shouldReadBody && bodyText) {
          const postApprovalBase = this._getPolicy();
          const postApprovalPolicy = forceReadOnly ? { ...postApprovalBase, readOnlyMode: true } : postApprovalBase;
          const postDecision = await evaluateToolCallPolicyAsync(bodyText, postApprovalPolicy, this._dnsLookupFn);
          if (postDecision.action === 'block') {
            this._telemetry?.recordOutcome('blocked');
            sendJson(res, 403, {
              jsonrpc: '2.0',
              id: rpcInfo.rpcId,
              error: {
                code: postDecision.rpcErrorCode ?? -32001,
                message: postDecision.reason ?? 'Tool call blocked by updated proxy security policy.',
              },
            });
            this._auditLog.record(
              {
                clientIp,
                httpMethod,
                transport: parsed.endpoint,
                path: rawUrl,
                rpcMethod: rpcInfo.rpcMethod,
                toolName: rpcInfo.toolName,
                argsSummary: rpcInfo.argsSummary,
                argsPayload: rpcInfo.argsPayload,
                statusCode: 403,
                durationMs: Date.now() - startedAt,
                outcome: 'policy_blocked',
                note: postDecision.reason ?? 'Blocked by updated policy while awaiting approval',
              },
              activeToken
            );
            return;
          }
          const postStale = checkStaleRefs();
          if (postStale) {
            this._telemetry?.recordOutcome('blocked');
            sendJson(res, 409, {
              jsonrpc: '2.0',
              id: rpcInfo.rpcId,
              error: {
                code: -32003,
                message: `${postStale.reason} Hint: ${postStale.remediation_hint}`,
                data: {
                  code: STALE_ELEMENT_REF,
                  remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
                  ...(postStale.updated_diff ? { updated_diff: postStale.updated_diff } : {}),
                },
              },
            });
            this._auditLog.record(
              {
                clientIp,
                httpMethod,
                transport: parsed.endpoint,
                path: rawUrl,
                rpcMethod: rpcInfo.rpcMethod,
                toolName: rpcInfo.toolName,
                argsSummary: rpcInfo.argsSummary,
                argsPayload: rpcInfo.argsPayload,
                statusCode: 409,
                durationMs: Date.now() - startedAt,
                outcome: 'policy_blocked',
                note: `${postStale.reason} (detected after approval wait)`,
              },
              activeToken
            );
            return;
          }
        }
      }
    }

    // Strip synthetic `diff_mode`, `viewport_only`, and `session_id` (plus inspect `tab_id`) before forwarding upstream.
    /** @type {import('./mcp-transform.js').SnapshotDiffMode | undefined} */
    let requestDiffMode;
    let requestViewportOnly = false;
    let requestSessionId = DEFAULT_SESSION_ID;
    /** @type {string | number} */
    let requestTabId = '0';
    if (httpMethod === 'POST' && !batchInfo.isBatch && bodyBuf && bodyText && rpcInfo.rpcMethod === 'tools/call') {
      try {
        const rpcObj = JSON.parse(bodyText);
        const args = rpcObj?.params?.arguments;
        if (args && typeof args === 'object' && !Array.isArray(args)) {
          let stripped = false;
          if (
            rpcInfo.toolName &&
            (DIFF_CAPABLE_MUTATING_TOOLS.has(rpcInfo.toolName) || rpcInfo.toolName === 'browser_snapshot')
          ) {
            if (args.diff_mode === 'auto' || args.diff_mode === 'full' || args.diff_mode === 'diff') {
              requestDiffMode = args.diff_mode;
            }
            if (Object.prototype.hasOwnProperty.call(args, 'diff_mode')) {
              delete args.diff_mode;
              stripped = true;
            }
            if (args.viewport_only === true && rpcInfo.toolName === 'browser_snapshot') {
              requestViewportOnly = true;
            }
            if (Object.prototype.hasOwnProperty.call(args, 'viewport_only')) {
              delete args.viewport_only;
              stripped = true;
            }
          }
          if (
            Object.prototype.hasOwnProperty.call(args, 'session_id') &&
            !(rpcInfo.toolName && BROWSER_SESSION_TOOL_NAMES.has(rpcInfo.toolName))
          ) {
            if (typeof args.session_id === 'string' && args.session_id.trim()) {
              requestSessionId = normalizeSessionId(args.session_id);
              this._sessionRegistry.ensureOrTouch(requestSessionId);
            }
            delete args.session_id;
            stripped = true;
          }
          if (typeof args.tab_id === 'string' || typeof args.tab_id === 'number') {
            requestTabId = args.tab_id;
          }
          // Translate monotonic `el-<N>` element refs back to Playwright's underlying raw ref before forwarding.
          const rawTranslateSid = req.headers['mcp-session-id'];
          const translateBaseKey =
            (Array.isArray(rawTranslateSid) ? rawTranslateSid[0] : rawTranslateSid) ||
            this._deriveInitCacheKey(req, clientIp);
          const translateReg = this._sessionRefRegistries.get(
            this._scopeSessionKey(translateBaseKey, requestSessionId)
          );
          if (translateReg && rpcInfo.toolName && translateReg.translateToolCallRefs(rpcInfo.toolName, args)) {
            stripped = true;
          }
          if (rpcInfo.toolName && translateArgsToUpstreamCase(args, this._upstreamToolKeyMaps.get(rpcInfo.toolName))) {
            stripped = true;
          }
          if (stripped) {
            bodyText = JSON.stringify(rpcObj);
            bodyBuf = Buffer.from(bodyText, 'utf8');
          }
        }
      } catch (err) {
        if (err instanceof Error && /Invalid session_id/i.test(err.message)) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: rpcInfo.rpcId ?? null,
            error: { code: -32602, message: err.message },
          });
          return;
        }
        // Leave body unchanged if malformed.
      }
    }

    // Strip capabilities.roots on initialize so @playwright/mcp does not stall 60s on roots/list,
    // and cache initialize payload for transparent stale-session auto-recovery.
    if (httpMethod === 'POST' && batchInfo.hasInitialize && bodyBuf && bodyText) {
      const stripped = stripUnsupportedClientCapabilities(parsedBody !== null ? parsedBody : bodyText);
      if (stripped !== null) {
        bodyText = stripped;
        bodyBuf = Buffer.from(bodyText, 'utf8');
      }
    }
    const rawEarlySession = req.headers['mcp-session-id'];
    const earlyClientSessionId = Array.isArray(rawEarlySession) ? rawEarlySession[0] : (rawEarlySession ?? null);
    /** @type {{ body: Buffer, accept: string } | null} */
    let pendingInit = null;
    if (parsed.endpoint === 'mcp' && httpMethod === 'POST' && batchInfo.hasInitialize && bodyBuf) {
      /** @type {Buffer | null} */
      let initBuf = null;
      if (!batchInfo.isBatch) {
        initBuf = Buffer.from(bodyBuf);
      } else {
        try {
          const arr = JSON.parse(bodyText);
          const initItem = Array.isArray(arr)
            ? arr.find((item) => item && typeof item === 'object' && item.method === 'initialize')
            : null;
          if (initItem) {
            initBuf = Buffer.from(JSON.stringify(initItem), 'utf8');
          }
        } catch {
          // Ignore malformed JSON.
        }
      }
      if (initBuf) {
        const acceptHdr = req.headers.accept;
        const acceptStr =
          typeof acceptHdr === 'string' && acceptHdr ? acceptHdr : 'application/json, text/event-stream';
        pendingInit = { body: initBuf, accept: acceptStr };
        if (earlyClientSessionId) {
          this._setBoundedInitEntry(this._sessionInitCache, earlyClientSessionId, pendingInit);
        } else {
          this._setBoundedInitEntry(this._clientInitCache, this._deriveInitCacheKey(req, clientIp), pendingInit);
        }
      }
    }

    // 6. Forward to Playwright MCP on 127.0.0.1
    this._onActivity();
    this._activeConnections++;
    this._totalForwarded++;

    const upstreamPath = `/${parsed.endpoint}${parsed.search}`;
    const headerPublicPrefix =
      trustedInternal && typeof req.headers['x-lmcp-public-prefix'] === 'string'
        ? req.headers['x-lmcp-public-prefix']
        : null;
    const publicPrefix = headerPublicPrefix ?? '';
    const authMethodHeader =
      trustedInternal && typeof req.headers['x-lmcp-auth-method'] === 'string'
        ? req.headers['x-lmcp-auth-method']
        : null;
    const pathTokenHeader =
      trustedInternal && typeof req.headers['x-lmcp-path-token'] === 'string' ? req.headers['x-lmcp-path-token'] : null;
    const sseRewriteToken = authMethodHeader !== null ? (pathTokenHeader ?? '') : activeToken;
    const clientEncoding = selectResponseEncoding(req.headers['accept-encoding']);

    const rawClientSession = req.headers['mcp-session-id'];
    const clientSessionId = Array.isArray(rawClientSession) ? rawClientSession[0] : (rawClientSession ?? null);
    const sessionRouteKey = clientSessionId ? this._scopeSessionKey(clientSessionId, requestSessionId) : null;
    let mappedSessionId = sessionRouteKey
      ? (this._sessionMap.get(sessionRouteKey) ?? (requestSessionId === DEFAULT_SESSION_ID ? clientSessionId : null))
      : null;
    if (
      requestSessionId !== DEFAULT_SESSION_ID &&
      sessionRouteKey &&
      !mappedSessionId &&
      parsed.endpoint === 'mcp' &&
      httpMethod === 'POST'
    ) {
      const reinitAc = new AbortController();
      const onClientClose = () => {
        if (!res.writableEnded) reinitAc.abort(new Error('Client disconnected during isolated session init.'));
      };
      res.once('close', onClientClose);
      /** @type {string | null} */
      let isolatedUpstream;
      try {
        isolatedUpstream = await this._reinitializeUpstreamSession(
          clientSessionId,
          reinitAc.signal,
          this._deriveInitCacheKey(req, clientIp)
        );
      } finally {
        res.off('close', onClientClose);
      }
      if (isolatedUpstream) {
        this._setSessionMapping(sessionRouteKey, isolatedUpstream);
        mappedSessionId = isolatedUpstream;
      } else {
        if (!res.writableEnded && !res.destroyed) {
          this._telemetry?.recordOutcome('error');
          sendJson(res, 503, {
            jsonrpc: '2.0',
            id: rpcInfo.rpcId,
            error: {
              code: -32000,
              message: `Failed to initialize isolated upstream session for "${requestSessionId}". Refusing to fall back to the default session.`,
            },
          });
        }
        this._auditLog.record(
          {
            clientIp,
            httpMethod,
            transport: parsed.endpoint,
            path: rawUrl,
            rpcMethod: rpcInfo.rpcMethod,
            toolName: rpcInfo.toolName,
            argsSummary: rpcInfo.argsSummary,
            argsPayload: rpcInfo.argsPayload,
            statusCode: 503,
            durationMs: Date.now() - startedAt,
            outcome: 'error',
            note: `Isolated session init failed for "${requestSessionId}" (fail closed)`,
          },
          activeToken
        );
        return;
      }
    }

    const legacySseSessionId =
      parsed.endpoint === 'messages' && parsed.search
        ? new URLSearchParams(parsed.search.slice(1)).get('sessionId')
        : null;
    const legacySseTarget = legacySseSessionId ? (this._legacySseSessions.get(legacySseSessionId) ?? null) : null;
    const isLocalLegacySseIntercept =
      parsed.endpoint === 'messages' &&
      httpMethod === 'POST' &&
      bodyBuf !== null &&
      legacySseTarget !== null &&
      !legacySseTarget.writableEnded &&
      !legacySseTarget.destroyed &&
      (batchInfo.isBatch ||
        batchInfo.hasResourceMethod ||
        (rpcInfo.rpcMethod === 'tools/call' &&
          ((rpcInfo.toolName && SYNTHETIC_INSPECTOR_TOOLS.has(rpcInfo.toolName)) ||
            (rpcInfo.toolName && SYNTHETIC_LOCAL_UTILITY_TOOLS.has(rpcInfo.toolName)) ||
            ((rpcInfo.toolName === 'browser_run_task' ||
              Boolean(rpcInfo.toolName && SYNTHETIC_COMBO_TOOLS.has(rpcInfo.toolName))) &&
              Boolean(this._browserAgent)))));

    const shouldInterceptPostResponse =
      isLocalLegacySseIntercept ||
      (parsed.endpoint === 'mcp' &&
        httpMethod === 'POST' &&
        bodyBuf !== null &&
        (batchInfo.hasInitialize ||
          batchInfo.hasToolsList ||
          batchInfo.hasToolsCall ||
          batchInfo.hasResourceMethod ||
          (Boolean(clientSessionId) && this._isSessionRecoveryEnabled())));

    let finished = false;
    const markDone = () => {
      if (!finished) {
        finished = true;
        this._activeConnections = Math.max(0, this._activeConnections - 1);
      }
    };

    // Handle notifications/cancelled before the shouldInterceptPostResponse gate so both Streamable HTTP
    // and Legacy SSE (/messages) can abort in-flight local agent tasks, strictly scoped to the caller's session.
    if (
      (parsed.endpoint === 'mcp' || parsed.endpoint === 'messages') &&
      httpMethod === 'POST' &&
      bodyBuf !== null &&
      !batchInfo.isBatch &&
      rpcInfo.rpcMethod === 'notifications/cancelled'
    ) {
      this._telemetry?.recordCancelled();
      try {
        const parsedReq = JSON.parse(bodyText);
        const reqId = parsedReq?.params?.requestId;
        if (reqId !== undefined && reqId !== null) {
          const sessionKey = clientSessionId ?? mappedSessionId ?? legacySseSessionId;
          const exact = sessionKey ? this._activeAgentByRequestId.get(`${sessionKey}:${String(reqId)}`) : undefined;
          if (exact) {
            exact.abort(new Error('Request cancelled by client.'));
          }
        }
      } catch {
        // Ignore malformed cancellation notifications and let normal forwarding handle them.
      }
    }

    if (shouldInterceptPostResponse && bodyBuf !== null) {
      try {
        if ((parsed.endpoint === 'mcp' || parsed.endpoint === 'messages') && batchInfo.isBatch) {
          let batchItems = null;
          try {
            const parsedBatch = JSON.parse(bodyText);
            if (Array.isArray(parsedBatch)) batchItems = parsedBatch;
          } catch {
            batchItems = null;
          }
          if (batchItems) {
            const hasLocalItem = batchItems.some((item) => {
              if (!item || typeof item !== 'object') return false;
              const m = typeof item.method === 'string' ? item.method : '';
              if (m === 'resources/list' || m === 'resources/read' || m === 'resources/templates/list') {
                return true;
              }
              if (m === 'tools/call') {
                const tName = typeof item.params?.name === 'string' ? item.params.name : '';
                return (
                  SYNTHETIC_INSPECTOR_TOOLS.has(tName) ||
                  SYNTHETIC_LOCAL_UTILITY_TOOLS.has(tName) ||
                  tName === 'browser_run_task' ||
                  SYNTHETIC_COMBO_TOOLS.has(tName)
                );
              }
              return false;
            });
            if (hasLocalItem) {
              this._telemetry?.recordOutcome('blocked');
              this._auditLog.record(
                {
                  clientIp,
                  httpMethod,
                  transport: parsed.endpoint,
                  path: rawUrl,
                  rpcMethod: 'batch',
                  toolName: null,
                  argsSummary: null,
                  statusCode: 200,
                  durationMs: Date.now() - startedAt,
                  outcome: 'policy_blocked',
                  note: 'Rejected batch containing local synthetic tool or resources/* call',
                },
                activeToken
              );
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32600,
                  message:
                    'Batching local synthetic tools or resources/* calls is not supported; invoke them as individual JSON-RPC requests.',
                },
              });
              return;
            }
          }
        }

        if (
          (parsed.endpoint === 'mcp' || isLocalLegacySseIntercept) &&
          !batchInfo.isBatch &&
          (rpcInfo.rpcMethod === 'resources/list' ||
            rpcInfo.rpcMethod === 'resources/read' ||
            rpcInfo.rpcMethod === 'resources/templates/list')
        ) {
          let singleRpc = null;
          try {
            const parsedReq = JSON.parse(bodyText);
            if (parsedReq && !Array.isArray(parsedReq) && typeof parsedReq === 'object') {
              singleRpc = /** @type {Record<string, unknown>} */ (parsedReq);
            }
          } catch {
            singleRpc = null;
          }
          if (singleRpc) {
            const handled = await this._handleMcpResourceRpc({
              res,
              sseTargetRes: isLocalLegacySseIntercept ? legacySseTarget : null,
              rpcReq: singleRpc,
              rpcMethod: rpcInfo.rpcMethod,
              clientSessionId,
              clientEncoding,
              clientIp,
              httpMethod,
              rawUrl,
              activeToken,
              startedAt,
            });
            if (handled) {
              return;
            }
          }
        }

        if (
          (parsed.endpoint === 'mcp' || isLocalLegacySseIntercept) &&
          !batchInfo.isBatch &&
          rpcInfo.rpcMethod === 'tools/call' &&
          ((rpcInfo.toolName && SYNTHETIC_INSPECTOR_TOOLS.has(rpcInfo.toolName)) ||
            (rpcInfo.toolName && SYNTHETIC_LOCAL_UTILITY_TOOLS.has(rpcInfo.toolName)) ||
            ((rpcInfo.toolName === 'browser_run_task' ||
              (rpcInfo.toolName && SYNTHETIC_COMBO_TOOLS.has(rpcInfo.toolName))) &&
              this._browserAgent))
        ) {
          let singleRpc = null;
          try {
            const parsedReq = JSON.parse(bodyText);
            if (parsedReq && !Array.isArray(parsedReq) && typeof parsedReq === 'object') {
              singleRpc = /** @type {Record<string, unknown>} */ (parsedReq);
            }
          } catch {
            singleRpc = null;
          }
          if (singleRpc && rpcInfo.toolName) {
            await this._handleSyntheticAgentToolCall({
              req,
              res,
              sseTargetRes: isLocalLegacySseIntercept ? legacySseTarget : null,
              rpcReq: singleRpc,
              syntheticToolName: /** @type {any} */ (rpcInfo.toolName),
              clientSessionId,
              mappedSessionId,
              legacySseSessionId,
              clientEncoding,
              rpcInfo,
              clientIp,
              httpMethod,
              rawUrl,
              activeToken,
              startedAt,
              forceReadOnly: policy.readOnlyMode,
            });
            return;
          }
        }

        await this._forwardBufferedMcpPost({
          req,
          res,
          upstreamPath,
          bodyBuf,
          clientSessionId,
          mappedSessionId,
          clientEncoding,
          policy,
          rpcInfo,
          batchInfo,
          pendingInit,
          clientIp,
          httpMethod,
          rawUrl,
          activeToken,
          startedAt,
          requestDiffMode,
          requestViewportOnly,
          requestSessionId,
          requestTabId,
        });
      } finally {
        markDone();
      }
      return;
    }

    if (
      parsed.endpoint === 'messages' &&
      httpMethod === 'POST' &&
      legacySseSessionId &&
      rpcInfo.rpcMethod === 'tools/call' &&
      rpcInfo.rpcId !== null &&
      rpcInfo.rpcId !== undefined
    ) {
      if (this._legacySsePendingCalls.size >= 500) {
        const oldestKey = this._legacySsePendingCalls.keys().next().value;
        if (oldestKey !== undefined) this._legacySsePendingCalls.delete(oldestKey);
      }
      this._legacySsePendingCalls.set(`${legacySseSessionId}::${String(rpcInfo.rpcId)}`, {
        toolName: rpcInfo.toolName,
        sessionId: legacySseSessionId,
        reqBodyBuf: bodyBuf,
        requestSessionId,
      });
    }

    const upstreamHeaders = buildUpstreamHeaders(
      req.headers,
      this.upstreamPort,
      bodyBuf !== null ? bodyBuf.length : null,
      mappedSessionId
    );

    /** @type {{ upstreamReq: http.ClientRequest, res: http.ServerResponse, abortedByControl: string | null } | null} */
    let inFlightEntry = null;
    const cleanupInFlight = () => {
      if (inFlightEntry) {
        this._inFlight.delete(inFlightEntry);
        inFlightEntry = null;
      }
      markDone();
    };

    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: this.upstreamPort,
        agent: this._upstreamAgent,
        method: httpMethod,
        path: upstreamPath,
        headers: upstreamHeaders,
      },
      (upstreamRes) => {
        if (res.writableEnded || res.destroyed) {
          upstreamRes.destroy();
          cleanupInFlight();
          return;
        }

        const statusCode = upstreamRes.statusCode ?? 502;
        /** @type {http.OutgoingHttpHeaders} */
        const outHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          const lower = key.toLowerCase();
          if (value === undefined || HOP_BY_HOP_HEADERS.has(lower)) continue;
          outHeaders[lower] = value;
        }

        const contentType = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();
        const isSse = contentType.includes('text/event-stream');
        const alreadyEncoded = Boolean(upstreamRes.headers['content-encoding']);
        const rawLen = Number(upstreamRes.headers['content-length']);
        const hasBody = httpMethod !== 'HEAD' && statusCode !== 204 && statusCode !== 304 && statusCode >= 200;
        const isCompressibleType =
          contentType.includes('application/json') ||
          contentType.includes('text/') ||
          contentType.includes('javascript');
        const shouldCompress =
          hasBody &&
          !isSse &&
          !alreadyEncoded &&
          clientEncoding !== null &&
          isCompressibleType &&
          (Number.isNaN(rawLen) || rawLen >= 1024);

        if (isSse) {
          delete outHeaders['content-length'];
          outHeaders['cache-control'] = 'no-cache, no-transform';
          outHeaders['x-accel-buffering'] = 'no';
          res.setTimeout(0);
        } else if (shouldCompress && clientEncoding) {
          delete outHeaders['content-length'];
          outHeaders['content-encoding'] = clientEncoding;
          outHeaders.vary = 'Accept-Encoding';
        }

        res.writeHead(statusCode, outHeaders);
        res.flushHeaders();

        let logged = false;
        const recordAudit = (/** @type {string | null} */ note) => {
          if (logged) return;
          logged = true;
          const durationMs = Date.now() - startedAt;
          this._telemetry?.recordRequest(durationMs, rpcInfo.toolName, statusCode >= 500 ? 'error' : 'allowed');
          this._auditLog.record(
            {
              clientIp,
              httpMethod,
              transport: parsed.endpoint,
              path: rawUrl,
              rpcMethod: rpcInfo.rpcMethod,
              toolName: rpcInfo.toolName,
              argsSummary: rpcInfo.argsSummary,
              argsPayload: rpcInfo.argsPayload,
              statusCode,
              durationMs,
              outcome: statusCode >= 500 ? 'error' : 'allowed',
              note,
            },
            activeToken
          );
        };

        const handleStreamError = (/** @type {Error} */ streamErr) => {
          cleanupInFlight();
          const msg = redactInlineCredentials(redactToken(streamErr.message, activeToken));
          recordAudit(`Upstream stream error: ${msg}`);
          if (!res.writableEnded) {
            res.end();
          }
        };

        upstreamRes.on('error', handleStreamError);
        /** @type {import('node:stream').Transform[]} */
        const activeTransforms = [];

        /** @type {string | null} */
        let registeredLegacySessionId = null;
        if (isSse && parsed.endpoint === 'sse') {
          const rewriter = createSseEndpointRewriter(publicPrefix, sseRewriteToken, (sid) => {
            registeredLegacySessionId = sid;
            if (this._legacySseSessions.size >= 100) {
              const oldest = this._legacySseSessions.keys().next().value;
              if (oldest !== undefined) {
                const oldRes = this._legacySseSessions.get(oldest);
                this._legacySseSessions.delete(oldest);
                if (oldRes && !oldRes.writableEnded && !oldRes.destroyed) oldRes.end();
              }
            }
            this._legacySseSessions.set(sid, res);
          });
          let sseRemainder = '';
          const sseDecoder = new StringDecoder('utf8');
          let sseQueue = Promise.resolve();
          let pendingSseFrames = 0;
          const msgTransformer = new Transform({
            decodeStrings: false,
            transform(chunk, _enc, cb) {
              const str =
                typeof chunk === 'string'
                  ? chunk
                  : sseDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              sseRemainder += str;
              if (sseRemainder.length > MAX_TRANSFORM_RESPONSE_BYTES) {
                sseRemainder = '';
                if (!upstreamRes.destroyed) upstreamRes.destroy();
                sseQueue = sseQueue
                  .then(() => {
                    if (!msgTransformer.destroyed) {
                      msgTransformer.push(
                        `event: message\ndata: ${JSON.stringify({
                          jsonrpc: '2.0',
                          error: { code: -32004, message: 'Upstream SSE frame exceeded maximum transform size.' },
                        })}\n\n`,
                        'utf8'
                      );
                      msgTransformer.push(null);
                    }
                  })
                  .catch(() => {});
                void sseQueue.then(
                  () => cb(),
                  () => cb()
                );
                return;
              }
              const frames = sseRemainder.split(/\r?\n\r?\n/);
              sseRemainder = frames.pop() ?? '';
              if (frames.length === 0) {
                cb();
                return;
              }
              pendingSseFrames += frames.length;
              if (pendingSseFrames > 16 && !upstreamRes.destroyed) {
                upstreamRes.pause();
              }
              sseQueue = sseQueue
                .then(async () => {
                  for (const frame of frames) {
                    const outFrame = await transformLegacySseFrame(frame);
                    if (outFrame && !msgTransformer.destroyed) {
                      msgTransformer.push(`${outFrame}\n\n`, 'utf8');
                    }
                  }
                })
                .catch(() => {})
                .finally(() => {
                  pendingSseFrames = Math.max(0, pendingSseFrames - frames.length);
                  if (pendingSseFrames <= 8 && !upstreamRes.destroyed && !res.writableEnded && !res.destroyed) {
                    upstreamRes.resume();
                  }
                });
              void sseQueue.then(
                () => cb(),
                () => cb()
              );
            },
            flush(cb) {
              const tail = sseRemainder + sseDecoder.end();
              sseQueue = sseQueue
                .then(async () => {
                  if (tail.trim()) {
                    const outFrame = await transformLegacySseFrame(tail);
                    if (outFrame && !msgTransformer.destroyed) {
                      msgTransformer.push(`${outFrame}\n\n`, 'utf8');
                    }
                  }
                })
                .catch(() => {});
              void sseQueue.then(
                () => cb(),
                () => cb()
              );
            },
          });
          const transformLegacySseFrame = async (/** @type {string} */ frame) => {
            if (!frame.includes('data:')) return frame;
            const lines = frame.split(/\r?\n/);
            const isMessageEvent =
              lines.some((l) => l.trim() === 'event: message') || !lines.some((l) => l.trim().startsWith('event:'));
            if (!isMessageEvent) return frame;
            const dataIndices = [];
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].startsWith('data:')) dataIndices.push(i);
            }
            if (dataIndices.length === 0) return frame;
            const jsonStr = dataIndices
              .map((idx) => lines[idx].slice(5).replace(/^ /, ''))
              .join('\n')
              .trim();
            if (!jsonStr.startsWith('{') && !jsonStr.startsWith('[')) return frame;
            /** @type {unknown} */
            let parsedObj;
            try {
              parsedObj = JSON.parse(jsonStr);
            } catch {
              // Non-JSON or malformed event payload; pass through unchanged.
              return frame;
            }
            const isObj = Boolean(parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj));
            const obj = isObj ? /** @type {Record<string, unknown>} */ (parsedObj) : null;
            const resultObj =
              obj?.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
                ? /** @type {Record<string, unknown>} */ (obj.result)
                : null;
            const isToolsList = Boolean(resultObj && Array.isArray(resultObj.tools));
            const isInitialize = Boolean(resultObj && (resultObj.serverInfo || resultObj.capabilities));
            const rpcId = obj && obj.id !== null && obj.id !== undefined ? obj.id : null;
            const pendingKey =
              registeredLegacySessionId && rpcId !== null ? `${registeredLegacySessionId}::${String(rpcId)}` : null;
            const correlated = pendingKey ? (this._legacySsePendingCalls.get(pendingKey) ?? null) : null;
            if (pendingKey && correlated) {
              this._legacySsePendingCalls.delete(pendingKey);
            }
            try {
              if (correlated?.toolName === 'browser_tabs' && correlated.reqBodyBuf) {
                this._recordOwnedTabUpdate(
                  this._scopeSessionKey(
                    correlated.sessionId || registeredLegacySessionId || 'default',
                    correlated.requestSessionId
                  ),
                  correlated.reqBodyBuf,
                  jsonStr
                );
              }
              const basePolicy = this._getPolicy();
              const forceReadOnly = trustedInternal && req.headers['x-lmcp-read-only'] === '1';
              const txOpts = await this._buildTransformOptions(
                req,
                { readOnlyMode: basePolicy.readOnlyMode || forceReadOnly, disabledTools: basePolicy.disabledTools },
                {
                  rpcMethod: isToolsList ? 'tools/list' : isInitialize ? 'initialize' : 'tools/call',
                  toolName: correlated?.toolName ?? null,
                  isBatch: Array.isArray(parsedObj),
                  includeExtraTools: isToolsList,
                  ...(registeredLegacySessionId ? { sessionNonceKey: registeredLegacySessionId } : {}),
                  ...(correlated?.requestSessionId ? { sessionId: correlated.requestSessionId } : {}),
                }
              );
              const transformed = await transformMcpResponsePayload(jsonStr, 'application/json', txOpts);
              if (transformed.modified) {
                lines[dataIndices[0]] = `data: ${transformed.text}`;
                for (let k = dataIndices.length - 1; k >= 1; k--) {
                  lines.splice(dataIndices[k], 1);
                }
                return lines.join('\n');
              }
              return frame;
            } catch {
              // Fail closed: never forward raw untransformed RPC payloads on transform failure.
              const errFrame = {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32004, message: 'Response transformation failed (fail closed).' },
              };
              lines[dataIndices[0]] = `data: ${JSON.stringify(errFrame)}`;
              for (let k = dataIndices.length - 1; k >= 1; k--) {
                lines.splice(dataIndices[k], 1);
              }
              return lines.join('\n');
            }
          };
          activeTransforms.push(rewriter, msgTransformer);
          rewriter.on('error', handleStreamError);
          msgTransformer.on('error', handleStreamError);
          upstreamRes.on('data', () => {
            this._onActivity();
          });
          upstreamRes.pipe(rewriter).pipe(msgTransformer).pipe(res);
        } else if (shouldCompress && clientEncoding) {
          let beforeBytes = 0;
          let afterBytes = 0;
          upstreamRes.on('data', (c) => {
            beforeBytes += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c);
          });
          const compressor =
            clientEncoding === 'br'
              ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
              : zlib.createGzip({ level: 6 });
          activeTransforms.push(compressor);
          compressor.on('data', (c) => {
            afterBytes += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c);
          });
          compressor.on('end', () => {
            this._telemetry?.recordHttpCompression(beforeBytes, afterBytes);
          });
          compressor.on('error', handleStreamError);
          upstreamRes.pipe(compressor).pipe(res);
        } else {
          if (isSse) {
            upstreamRes.on('data', () => {
              this._onActivity();
            });
          }
          upstreamRes.pipe(res);
        }

        if (isSse) {
          recordAudit('SSE stream connected');
        }

        res.once('finish', () => {
          cleanupInFlight();
          recordAudit(isSse ? 'SSE stream' : null);
        });
        res.once('close', () => {
          if (registeredLegacySessionId && this._legacySseSessions.get(registeredLegacySessionId) === res) {
            this._legacySseSessions.delete(registeredLegacySessionId);
            const prefix = `${registeredLegacySessionId}::`;
            for (const key of [...this._legacySsePendingCalls.keys()]) {
              if (key.startsWith(prefix)) this._legacySsePendingCalls.delete(key);
            }
          }
          if (!res.writableEnded) {
            upstreamRes.destroy();
            for (const tr of activeTransforms) {
              if (tr && !tr.destroyed) tr.destroy();
            }
          }
          cleanupInFlight();
          recordAudit(isSse ? 'SSE stream closed' : null);
        });
      }
    );

    inFlightEntry = { upstreamReq, res, abortedByControl: null };
    this._inFlight.add(inFlightEntry);
    const currentEntry = inFlightEntry;

    res.once('close', () => {
      if (!res.writableEnded) {
        currentEntry.abortedByControl = 'Client disconnected';
        upstreamReq.destroy();
        cleanupInFlight();
      }
    });

    upstreamReq.on('error', (err) => {
      cleanupInFlight();
      if (currentEntry.abortedByControl) {
        return;
      }
      const message = redactInlineCredentials(redactToken(err.message, activeToken));
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'Upstream Playwright MCP unavailable', detail: message });
      } else if (!res.writableEnded) {
        res.end();
      }
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: parsed.endpoint,
          path: rawUrl,
          rpcMethod: rpcInfo.rpcMethod,
          toolName: rpcInfo.toolName,
          argsSummary: rpcInfo.argsSummary,
          argsPayload: rpcInfo.argsPayload,
          statusCode: 502,
          durationMs: Date.now() - startedAt,
          outcome: 'error',
          note: `Upstream error: ${message}`,
        },
        activeToken
      );
    });

    if (bodyBuf !== null) {
      upstreamReq.end(bodyBuf);
    } else if (req.readableEnded) {
      upstreamReq.end();
    } else {
      req.on('error', () => {
        upstreamReq.destroy();
        cleanupInFlight();
      });
      req.pipe(upstreamReq);
    }
  }

  /**
   * Forwards `POST /mcp` with response buffering for:
   * - Transparent stale-session recovery (`Session not found` -> re-init + single replay)
   * - Read-Only `tools/list` filtering
   * - `sharp` screenshot optimization + live gallery capture
   * - Brotli/Gzip compression & telemetry accounting
   *
   * @param {{
   *   req: http.IncomingMessage,
   *   res: http.ServerResponse,
   *   upstreamPath: string,
   *   bodyBuf: Buffer,
   *   clientSessionId: string | null,
   *   mappedSessionId: string | null,
   *   clientEncoding: 'zstd' | 'br' | 'gzip' | null,
   *   policy: import('./policy-engine.js').ToolPolicyConfig,
   *   rpcInfo: import('../shared/audit-log.js').ParsedRpcInfo,
   *   batchInfo?: { hasInitialize: boolean, hasToolsList: boolean, hasToolsCall: boolean, hasResourceMethod: boolean, isBatch: boolean },
   *   pendingInit?: { body: Buffer, accept: string } | null,
   *   clientIp: string,
   *   httpMethod: string,
   *   rawUrl: string,
   *   activeToken: string,
   *   startedAt: number,
   *   requestDiffMode?: import('./mcp-transform.js').SnapshotDiffMode,
   *   requestViewportOnly?: boolean,
   *   requestSessionId?: string,
   *   requestTabId?: string | number
   * }} ctx
   * @returns {Promise<void>}
   */
  async _forwardBufferedMcpPost(ctx) {
    const {
      req,
      res,
      upstreamPath,
      bodyBuf,
      clientSessionId,
      mappedSessionId,
      clientEncoding,
      policy,
      rpcInfo,
      batchInfo,
      pendingInit = null,
      clientIp,
      httpMethod,
      rawUrl,
      activeToken,
      startedAt,
    } = ctx;

    /**
     * Executes one upstream POST attempt and returns buffered status/headers/body.
     *
     * @param {string | null} sessionId
     * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: Buffer, streamed?: boolean, streamedInitNonce?: string }>}
     */
    const executeAttempt = (sessionId) =>
      new Promise((resolve, reject) => {
        const headers = buildUpstreamHeaders(req.headers, this.upstreamPort, bodyBuf.length, sessionId);
        /** @type {{ upstreamReq: http.ClientRequest, res: http.ServerResponse, abortedByControl: string | null } | null} */
        let entry = null;

        const upstreamReq = http.request(
          {
            hostname: '127.0.0.1',
            port: this.upstreamPort,
            agent: this._upstreamAgent,
            method: httpMethod,
            path: upstreamPath,
            headers,
            timeout: 120_000,
          },
          async (upstreamRes) => {
            const upstreamStatus = upstreamRes.statusCode ?? 502;
            const upstreamCt = String(upstreamRes.headers['content-type'] || '').toLowerCase();
            if (upstreamStatus === 200 && upstreamCt.includes('text/event-stream')) {
              try {
                /** @type {http.OutgoingHttpHeaders} */
                const sseOutHeaders = {};
                for (const [k, v] of Object.entries(upstreamRes.headers)) {
                  const lower = k.toLowerCase();
                  if (v === undefined || HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-length') continue;
                  sseOutHeaders[lower] = v;
                }
                if (clientSessionId) sseOutHeaders['mcp-session-id'] = clientSessionId;
                sseOutHeaders['cache-control'] = 'no-cache, no-transform';
                sseOutHeaders['x-accel-buffering'] = 'no';
                res.setTimeout(0);
                if (!res.headersSent && !res.destroyed) {
                  res.writeHead(200, sseOutHeaders);
                  res.flushHeaders();
                }

                const initCacheKey = this._deriveInitCacheKey(req, clientIp);
                const respSidHeader = upstreamRes.headers['mcp-session-id'];
                const respSidStr = Array.isArray(respSidHeader) ? respSidHeader[0] : respSidHeader;
                const sessionNonceKey = clientSessionId || respSidStr || initCacheKey;
                const sseSessionNonce = batchInfo?.hasInitialize
                  ? (() => {
                      const fresh = createSessionNonce();
                      if (respSidStr) this._bindSessionNonce(respSidStr, fresh);
                      if (clientSessionId) this._bindSessionNonce(clientSessionId, fresh);
                      this._bindSessionNonce(initCacheKey, fresh);
                      return fresh;
                    })()
                  : undefined;
                const sseTxOpts = await this._buildTransformOptions(req, policy, {
                  rpcMethod: rpcInfo.rpcMethod,
                  toolName: rpcInfo.toolName,
                  isBatch: batchInfo?.isBatch ?? false,
                  includeExtraTools: Boolean(batchInfo?.hasToolsList || rpcInfo.rpcMethod === 'tools/list'),
                  sessionNonceKey,
                  sessionNonce: sseSessionNonce,
                  diffMode: ctx.requestDiffMode,
                  viewportOnly: ctx.requestViewportOnly,
                  sessionId: ctx.requestSessionId,
                  tabId: ctx.requestTabId,
                });
                const decoder = new StringDecoder('utf8');
                let rem = '';
                let bytesSavedTotal = 0;

                const processFrame = async (/** @type {string} */ frame) => {
                  if (!frame.trim() || res.writableEnded || res.destroyed) return;
                  const lines = frame.split(/\r?\n/);
                  const dataIndices = [];
                  for (let i = 0; i < lines.length; i++) {
                    if (lines[i].startsWith('data:')) dataIndices.push(i);
                  }
                  if (dataIndices.length > 0) {
                    const jsonStr = dataIndices
                      .map((idx) => lines[idx].slice(5).replace(/^ /, ''))
                      .join('\n')
                      .trim();
                    if (jsonStr.startsWith('{') || jsonStr.startsWith('[')) {
                      if (rpcInfo.toolName === 'browser_tabs' && !batchInfo?.isBatch) {
                        this._recordOwnedTabUpdate(
                          this._scopeSessionKey(sessionNonceKey, ctx.requestSessionId),
                          bodyBuf,
                          jsonStr
                        );
                      }
                      try {
                        const transformed = await transformMcpResponsePayload(jsonStr, 'application/json', sseTxOpts);
                        bytesSavedTotal += transformed.bytesSaved;
                        if (transformed.modified) {
                          lines[dataIndices[0]] = `data: ${transformed.text}`;
                          for (let k = dataIndices.length - 1; k >= 1; k--) {
                            lines.splice(dataIndices[k], 1);
                          }
                        }
                      } catch {
                        // Fail closed: never forward untransformed RPC payloads on transform failure.
                        /** @type {string | number | null} */
                        let rpcId = null;
                        try {
                          const parsedErr = JSON.parse(jsonStr);
                          if (
                            parsedErr &&
                            typeof parsedErr === 'object' &&
                            !Array.isArray(parsedErr) &&
                            parsedErr.id !== undefined
                          ) {
                            rpcId = parsedErr.id;
                          }
                        } catch {
                          // Leave id as null if JSON cannot be parsed.
                        }
                        lines[dataIndices[0]] = `data: ${JSON.stringify({
                          jsonrpc: '2.0',
                          id: rpcId,
                          error: { code: -32004, message: 'Response transformation failed (fail closed).' },
                        })}`;
                        for (let k = dataIndices.length - 1; k >= 1; k--) {
                          lines.splice(dataIndices[k], 1);
                        }
                      }
                    }
                  }
                  if (!res.writableEnded && !res.destroyed) {
                    const ok = res.write(`${lines.join('\n')}\n\n`);
                    if (!ok && !upstreamRes.destroyed) {
                      resBackpressured = true;
                      syncUpstreamFlow();
                      await /** @type {Promise<void>} */ (
                        new Promise((r) => {
                          if (res.writableEnded || res.destroyed) {
                            r();
                            return;
                          }
                          const done = () => {
                            res.off('drain', done);
                            res.off('close', done);
                            r();
                          };
                          res.once('drain', done);
                          res.once('close', done);
                        })
                      );
                      resBackpressured = false;
                      syncUpstreamFlow();
                    }
                  }
                };

                let settledSse = false;
                const finishSse = (/** @type {Error | null} */ err) => {
                  if (settledSse) return;
                  settledSse = true;
                  if (entry) this._inFlight.delete(entry);
                  if (err) reject(err);
                  else
                    resolve({
                      statusCode: 200,
                      headers: upstreamRes.headers,
                      body: Buffer.alloc(0),
                      streamed: true,
                      ...(sseSessionNonce ? { streamedInitNonce: sseSessionNonce } : {}),
                    });
                };
                let frameQueue = Promise.resolve();
                let pendingFrames = 0;
                let resBackpressured = false;
                let queueBackpressured = false;
                const syncUpstreamFlow = () => {
                  if (upstreamRes.destroyed) return;
                  if (pendingFrames > 16) queueBackpressured = true;
                  else if (pendingFrames <= 8) queueBackpressured = false;
                  if (resBackpressured || queueBackpressured) {
                    upstreamRes.pause();
                  } else if (!res.writableEnded && !res.destroyed) {
                    upstreamRes.resume();
                  }
                };
                upstreamRes.on('data', (chunk) => {
                  if (res.writableEnded || res.destroyed) return;
                  this._onActivity();
                  const str =
                    typeof chunk === 'string'
                      ? chunk
                      : decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                  rem += str;
                  if (rem.length > MAX_TRANSFORM_RESPONSE_BYTES) {
                    rem = '';
                    upstreamRes.destroy();
                    if (!res.writableEnded && !res.destroyed) {
                      res.write(
                        `event: message\ndata: ${JSON.stringify({
                          jsonrpc: '2.0',
                          error: { code: -32004, message: 'Upstream SSE frame exceeded maximum transform size.' },
                        })}\n\n`
                      );
                      res.end();
                    }
                    finishSse(new Error('Upstream SSE frame exceeded maximum transform size.'));
                    return;
                  }
                  const frames = rem.split(/\r?\n\r?\n/);
                  rem = frames.pop() ?? '';
                  if (frames.length === 0) return;
                  pendingFrames += frames.length;
                  syncUpstreamFlow();
                  frameQueue = frameQueue
                    .then(async () => {
                      for (const f of frames) {
                        await processFrame(f);
                      }
                    })
                    .catch(() => {})
                    .finally(() => {
                      pendingFrames = Math.max(0, pendingFrames - frames.length);
                      syncUpstreamFlow();
                    });
                });
                upstreamRes.on('end', () => {
                  const tail = rem + decoder.end();
                  frameQueue = frameQueue
                    .then(async () => {
                      if (tail.trim()) await processFrame(tail);
                      if (bytesSavedTotal > 0) this._telemetry?.recordScreenshotSavings(bytesSavedTotal);
                      if (!res.writableEnded && !res.destroyed) res.end();
                    })
                    .catch(() => {
                      if (!res.writableEnded && !res.destroyed) res.end();
                    });
                  void frameQueue.then(() => finishSse(null));
                });
                upstreamRes.on('error', (err) => finishSse(err));
                upstreamRes.once('close', () => {
                  if (!settledSse && !upstreamRes.complete) {
                    if (!res.writableEnded && !res.destroyed) res.end();
                    finishSse(new Error('Upstream SSE stream closed prematurely'));
                  }
                });
              } catch (err) {
                if (entry) this._inFlight.delete(entry);
                reject(err);
              }
              return;
            }
            try {
              const buf = await readStreamBuffer(upstreamRes, MAX_TRANSFORM_RESPONSE_BYTES);
              if (entry) this._inFlight.delete(entry);
              resolve({ statusCode: upstreamStatus, headers: upstreamRes.headers, body: buf, streamed: false });
            } catch (err) {
              if (entry) this._inFlight.delete(entry);
              reject(err);
            }
          }
        );

        entry = { upstreamReq, res, abortedByControl: null };
        this._inFlight.add(entry);

        const onClientClose = () => {
          if (!res.writableEnded) {
            if (entry) entry.abortedByControl = 'Client disconnected';
            upstreamReq.destroy();
          }
        };
        res.once('close', onClientClose);

        upstreamReq.on('timeout', () => {
          upstreamReq.destroy(new Error('Upstream Playwright MCP request timed out.'));
        });
        upstreamReq.on('error', (err) => {
          res.off('close', onClientClose);
          const aborted = entry?.abortedByControl ?? null;
          if (entry) this._inFlight.delete(entry);
          const wrapped = /** @type {Error & { abortedByControl?: string | null }} */ (err);
          wrapped.abortedByControl = aborted;
          reject(wrapped);
        });
        upstreamReq.on('close', () => {
          res.off('close', onClientClose);
        });

        upstreamReq.end(bodyBuf);
      });

    /** @type {{ statusCode: number, headers: http.IncomingHttpHeaders, body: Buffer, streamed?: boolean, streamedInitNonce?: string }} */
    let upstream;
    let recoveredSession = false;

    try {
      upstream = await executeAttempt(mappedSessionId);

      const initCacheKey = this._deriveInitCacheKey(req, clientIp);
      // Transparent stale-session recovery on 400/404 "Session not found"
      if (
        this._isSessionRecoveryEnabled() &&
        clientSessionId &&
        this._getInitEntry(clientSessionId, mappedSessionId, initCacheKey) &&
        (upstream.statusCode === 400 || upstream.statusCode === 404) &&
        /session not found/i.test(upstream.body.toString('utf8'))
      ) {
        const recoverAbort = new AbortController();
        const onDisconnect = () => {
          if (!res.writableEnded) recoverAbort.abort();
        };
        res.once('close', onDisconnect);
        let newUpstreamSessionId = null;
        try {
          newUpstreamSessionId = await this._recoverUpstreamSession(clientSessionId, recoverAbort.signal, initCacheKey);
        } finally {
          res.off('close', onDisconnect);
        }
        if (newUpstreamSessionId && !recoverAbort.signal.aborted) {
          if (this._paused) {
            if (!res.headersSent && !res.destroyed) {
              sendJson(res, 503, { error: 'Local Browser MCP proxy is paused by operator.' });
            }
            return;
          }
          if (activeToken && !verifyToken(activeToken, this._getActiveToken())) {
            if (!res.headersSent && !res.destroyed) {
              sendJson(res, 401, { error: 'Session token was rotated during recovery.' });
            }
            return;
          }
          recoveredSession = true;
          upstream = await executeAttempt(newUpstreamSessionId);
        }
      }
    } catch (err) {
      if (/** @type {Error & { abortedByControl?: string | null }} */ (err).abortedByControl) {
        return;
      }
      const message = redactInlineCredentials(
        redactToken(err instanceof Error ? err.message : String(err), activeToken)
      );
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 502, { error: 'Upstream Playwright MCP unavailable', detail: message });
      } else if (!res.writableEnded) {
        res.end();
      }
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: 'mcp',
          path: rawUrl,
          rpcMethod: rpcInfo.rpcMethod,
          toolName: rpcInfo.toolName,
          argsSummary: rpcInfo.argsSummary,
          argsPayload: rpcInfo.argsPayload,
          statusCode: 502,
          durationMs: Date.now() - startedAt,
          outcome: 'error',
          note: `Upstream error: ${message}`,
        },
        activeToken
      );
      return;
    }

    if (upstream.streamed) {
      const respSid = upstream.headers['mcp-session-id'];
      const sidStr = Array.isArray(respSid) ? respSid[0] : respSid;
      if (batchInfo?.hasInitialize && sidStr) {
        const acceptStr =
          typeof req.headers.accept === 'string' && req.headers.accept
            ? req.headers.accept
            : 'application/json, text/event-stream';
        const initEntry = pendingInit ?? { body: Buffer.from(bodyBuf), accept: acceptStr };
        const initCacheKey = this._deriveInitCacheKey(req, clientIp);
        this._setBoundedInitEntry(this._sessionInitCache, sidStr, initEntry);
        if (clientSessionId && clientSessionId !== sidStr) {
          this._setBoundedInitEntry(this._sessionInitCache, clientSessionId, initEntry);
        }
        if (this._clientInitCache.get(initCacheKey) === pendingInit) {
          this._clientInitCache.delete(initCacheKey);
        }
        this._setBoundedInitEntry(this._clientInitCache, initCacheKey, initEntry);
        const initNonce = upstream.streamedInitNonce ?? createSessionNonce();
        this._bindSessionNonce(sidStr, initNonce);
        if (clientSessionId) this._bindSessionNonce(clientSessionId, initNonce);
        this._bindSessionNonce(initCacheKey, initNonce);
      }
      const durationMs = Date.now() - startedAt;
      this._telemetry?.recordRequest(durationMs, rpcInfo.toolName, upstream.statusCode >= 500 ? 'error' : 'allowed');
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: 'mcp',
          path: rawUrl,
          rpcMethod: rpcInfo.rpcMethod,
          toolName: rpcInfo.toolName,
          argsSummary: rpcInfo.argsSummary,
          argsPayload: rpcInfo.argsPayload,
          statusCode: upstream.statusCode,
          durationMs,
          outcome: 'allowed',
          note: recoveredSession ? 'Session auto-recovered (SSE stream)' : 'SSE stream',
        },
        activeToken
      );
      return;
    }

    if (batchInfo?.hasInitialize && upstream.statusCode >= 200 && upstream.statusCode < 300) {
      const respSid = upstream.headers['mcp-session-id'];
      const sidStr = Array.isArray(respSid) ? respSid[0] : respSid;
      if (sidStr) {
        const acceptStr =
          typeof req.headers.accept === 'string' && req.headers.accept
            ? req.headers.accept
            : 'application/json, text/event-stream';
        const initEntry = pendingInit ?? { body: Buffer.from(bodyBuf), accept: acceptStr };
        this._setBoundedInitEntry(this._sessionInitCache, sidStr, initEntry);
        if (clientSessionId && clientSessionId !== sidStr) {
          this._setBoundedInitEntry(this._sessionInitCache, clientSessionId, initEntry);
        }
        const initCacheKey = this._deriveInitCacheKey(req, clientIp);
        if (this._clientInitCache.get(initCacheKey) === pendingInit) {
          this._clientInitCache.delete(initCacheKey);
        }
        this._setBoundedInitEntry(this._clientInitCache, initCacheKey, initEntry);
        const initNonce = createSessionNonce();
        this._bindSessionNonce(sidStr, initNonce);
        if (clientSessionId) this._bindSessionNonce(clientSessionId, initNonce);
        this._bindSessionNonce(initCacheKey, initNonce);
      }
    }

    if (res.writableEnded || res.destroyed) {
      return;
    }

    const contentType = String(upstream.headers['content-type'] ?? '');
    const lowerCt = contentType.toLowerCase();
    let finalBuf = upstream.body;
    let extraNote = recoveredSession ? 'Session auto-recovered' : null;

    if (upstream.statusCode >= 200 && upstream.statusCode < 300 && finalBuf.length > 0) {
      const initCacheKey = this._deriveInitCacheKey(req, clientIp);
      const respSidHeader = upstream.headers['mcp-session-id'];
      const respSidStr = Array.isArray(respSidHeader) ? respSidHeader[0] : respSidHeader;
      const sessionNonceKey = clientSessionId || respSidStr || initCacheKey;
      // Track agent-opened tab indices so Bridge/extension ownership isolation allows acting on own tabs.
      if (rpcInfo.toolName === 'browser_tabs' && !batchInfo?.isBatch) {
        this._recordOwnedTabUpdate(
          this._scopeSessionKey(sessionNonceKey, ctx.requestSessionId),
          bodyBuf,
          finalBuf.toString('utf8')
        );
      }
      const freshInitNonce =
        batchInfo?.hasInitialize && !recoveredSession && !respSidStr
          ? (() => {
              const fresh = createSessionNonce();
              if (clientSessionId) this._bindSessionNonce(clientSessionId, fresh);
              this._bindSessionNonce(initCacheKey, fresh);
              return fresh;
            })()
          : undefined;
      const txOpts = await this._buildTransformOptions(req, policy, {
        rpcMethod: rpcInfo.rpcMethod,
        toolName: rpcInfo.toolName,
        isBatch: batchInfo?.isBatch ?? false,
        includeExtraTools: Boolean(batchInfo?.hasToolsList || rpcInfo.rpcMethod === 'tools/list'),
        sessionNonceKey,
        sessionNonce: freshInitNonce,
        diffMode: ctx.requestDiffMode,
        viewportOnly: ctx.requestViewportOnly,
        sessionId: ctx.requestSessionId,
        tabId: ctx.requestTabId,
      });
      const transformed = await transformMcpResponsePayload(finalBuf.toString('utf8'), contentType, txOpts);
      if (transformed.modified) {
        finalBuf = Buffer.from(transformed.text, 'utf8');
      }
      if (transformed.bytesSaved > 0) {
        this._telemetry?.recordScreenshotSavings(transformed.bytesSaved);
        extraNote = `${extraNote ? `${extraNote}; ` : ''}Screenshot -${Math.round(transformed.bytesSaved / 1024)}KB`;
      }
      if (transformed.toolsFiltered > 0) {
        extraNote = `${extraNote ? `${extraNote}; ` : ''}Filtered ${transformed.toolsFiltered} mutating tools`;
      }
    }

    /** @type {http.OutgoingHttpHeaders} */
    const outHeaders = {};
    for (const [key, value] of Object.entries(upstream.headers)) {
      const lower = key.toLowerCase();
      if (value === undefined || HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-length') continue;
      outHeaders[lower] = value;
    }
    // Preserve client's original Mcp-Session-Id if we recovered under a new upstream ID
    if (recoveredSession && clientSessionId) {
      outHeaders['mcp-session-id'] = clientSessionId;
    }

    const isSse = lowerCt.includes('text/event-stream');
    const alreadyEncoded = Boolean(upstream.headers['content-encoding']);
    const hasBody = upstream.statusCode !== 204 && upstream.statusCode !== 304 && upstream.statusCode >= 200;
    const isCompressible =
      lowerCt.includes('application/json') || lowerCt.includes('text/') || lowerCt.includes('javascript');

    if (hasBody && !isSse && !alreadyEncoded && clientEncoding && isCompressible && finalBuf.length >= 1024) {
      const beforeBytes = finalBuf.length;
      finalBuf =
        clientEncoding === 'br'
          ? await brotliCompressAsync(finalBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
          : await gzipAsync(finalBuf, { level: 6 });
      outHeaders['content-encoding'] = clientEncoding;
      outHeaders.vary = 'Accept-Encoding';
      this._telemetry?.recordHttpCompression(beforeBytes, finalBuf.length);
    }

    if (hasBody) {
      outHeaders['content-length'] = String(finalBuf.length);
    }

    if (res.writableEnded || res.destroyed) {
      return;
    }
    res.writeHead(upstream.statusCode, outHeaders);
    res.end(hasBody ? finalBuf : undefined);

    const durationMs = Date.now() - startedAt;
    this._telemetry?.recordRequest(durationMs, rpcInfo.toolName, upstream.statusCode >= 500 ? 'error' : 'allowed');
    this._auditLog.record(
      {
        clientIp,
        httpMethod,
        transport: 'mcp',
        path: rawUrl,
        rpcMethod: rpcInfo.rpcMethod,
        toolName: rpcInfo.toolName,
        argsSummary: rpcInfo.argsSummary,
        argsPayload: rpcInfo.argsPayload,
        statusCode: upstream.statusCode,
        durationMs,
        outcome: upstream.statusCode >= 500 ? 'error' : 'allowed',
        note: extraNote,
      },
      activeToken
    );
  }

  /**
   * Parses a buffered upstream MCP response body (either `application/json` or `text/event-stream`)
   * into a single JSON-RPC response object.
   *
   * @param {Buffer} bodyBuf
   * @param {string} contentType
   * @returns {Record<string, unknown>}
   */
  _parseMcpRpcResponse(bodyBuf, contentType) {
    const text = bodyBuf.toString('utf8');
    if (contentType.toLowerCase().includes('text/event-stream')) {
      for (const rawLine of text.split(/\r?\n/)) {
        if (!rawLine.startsWith('data:')) continue;
        const jsonStr = rawLine.slice(5).trim();
        if (!jsonStr.startsWith('{') && !jsonStr.startsWith('[')) continue;
        try {
          const parsed = JSON.parse(jsonStr);
          if (parsed && typeof parsed === 'object') {
            return Array.isArray(parsed)
              ? /** @type {Record<string, unknown>} */ (parsed[0] ?? {})
              : /** @type {Record<string, unknown>} */ (parsed);
          }
        } catch {
          // Continue scanning SSE frames.
        }
      }
      return { error: { code: -32603, message: 'Empty SSE response from upstream Playwright MCP' } };
    }
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? /** @type {Record<string, unknown>} */ (parsed) : {};
    } catch {
      return { error: { code: -32603, message: text.slice(0, 300) || 'Invalid upstream JSON response' } };
    }
  }

  /**
   * Handles MCP `resources/list`, `resources/read`, and `resources/templates/list` for built-in `ui://` MCP App resources.
   *
   * @param {{
   *   res: http.ServerResponse,
   *   sseTargetRes?: http.ServerResponse | null,
   *   rpcReq: Record<string, unknown>,
   *   rpcMethod: string,
   *   clientSessionId: string | null,
   *   clientEncoding: 'zstd' | 'br' | 'gzip' | null,
   *   clientIp: string,
   *   httpMethod: string,
   *   rawUrl: string,
   *   activeToken: string,
   *   startedAt: number,
   *   requestDiffMode?: import('./mcp-transform.js').SnapshotDiffMode,
   *   requestTabId?: string | number
   * }} ctx
   * @returns {Promise<boolean>} True if handled locally.
   */
  async _handleMcpResourceRpc(ctx) {
    const {
      res,
      sseTargetRes = null,
      rpcReq,
      rpcMethod,
      clientSessionId,
      clientEncoding,
      clientIp,
      httpMethod,
      rawUrl,
      activeToken,
      startedAt,
    } = ctx;
    const params =
      rpcReq.params && typeof rpcReq.params === 'object' ? /** @type {Record<string, unknown>} */ (rpcReq.params) : {};

    /** @type {Record<string, unknown> | null} */
    let rpcResponse = null;

    if (rpcMethod === 'resources/list') {
      rpcResponse = {
        jsonrpc: '2.0',
        id: rpcReq.id ?? null,
        result: {
          resources: MCP_APP_INSPECTOR_HTML
            ? [
                {
                  uri: MCP_APP_INSPECTOR_URI,
                  name: 'Browser Inspector',
                  description:
                    'Interactive Local Browser MCP task trace, screenshot gallery, and policy/approval inspector.',
                  mimeType: 'text/html;profile=mcp-app',
                  _meta: { ui: { prefersBorder: false } },
                },
              ]
            : [],
        },
      };
    } else if (rpcMethod === 'resources/templates/list') {
      rpcResponse = {
        jsonrpc: '2.0',
        id: rpcReq.id ?? null,
        result: { resourceTemplates: [] },
      };
    } else if (rpcMethod === 'resources/read') {
      const requestedUri = typeof params.uri === 'string' ? params.uri : '';
      if (requestedUri === MCP_APP_INSPECTOR_URI) {
        rpcResponse = MCP_APP_INSPECTOR_HTML
          ? {
              jsonrpc: '2.0',
              id: rpcReq.id ?? null,
              result: {
                contents: [
                  {
                    uri: MCP_APP_INSPECTOR_URI,
                    mimeType: 'text/html;profile=mcp-app',
                    text: MCP_APP_INSPECTOR_HTML,
                    _meta: { ui: { prefersBorder: false } },
                  },
                ],
              },
            }
          : {
              jsonrpc: '2.0',
              id: rpcReq.id ?? null,
              error: { code: -32603, message: 'MCP App inspector bundle is not built.' },
            };
      } else {
        rpcResponse = {
          jsonrpc: '2.0',
          id: rpcReq.id ?? null,
          error: { code: -32002, message: `Resource not found: ${requestedUri || '(empty)'}` },
        };
      }
    }

    if (!rpcResponse) return false;

    if (sseTargetRes && !sseTargetRes.writableEnded && !sseTargetRes.destroyed) {
      sseTargetRes.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202);
        res.end();
      }
      const durationMs = Date.now() - startedAt;
      this._telemetry?.recordRequest(durationMs, null, 'error' in rpcResponse ? 'error' : 'allowed');
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: 'messages',
          path: rawUrl,
          rpcMethod,
          toolName: null,
          argsSummary:
            typeof params.uri === 'string' ? redactInlineCredentials(redactToken(params.uri, activeToken)) : '',
          statusCode: 202,
          durationMs,
          outcome: 'error' in rpcResponse ? 'error' : 'allowed',
          note: 'Served local MCP App resource (legacy SSE)',
        },
        activeToken
      );
      return true;
    }

    let outBuf = Buffer.from(JSON.stringify(rpcResponse), 'utf8');
    /** @type {http.OutgoingHttpHeaders} */
    const outHeaders = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    if (clientSessionId) {
      outHeaders['mcp-session-id'] = clientSessionId;
    }
    if (clientEncoding && outBuf.length >= 1024) {
      const beforeBytes = outBuf.length;
      outBuf =
        clientEncoding === 'br'
          ? await brotliCompressAsync(outBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
          : await gzipAsync(outBuf, { level: 6 });
      outHeaders['content-encoding'] = clientEncoding;
      outHeaders.vary = 'Accept-Encoding';
      this._telemetry?.recordHttpCompression(beforeBytes, outBuf.length);
    }
    outHeaders['content-length'] = String(outBuf.length);
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(200, outHeaders);
      res.end(outBuf);
    }

    const durationMs = Date.now() - startedAt;
    this._telemetry?.recordRequest(durationMs, null, 'error' in rpcResponse ? 'error' : 'allowed');
    this._auditLog.record(
      {
        clientIp,
        httpMethod,
        transport: 'mcp',
        path: rawUrl,
        rpcMethod,
        toolName: null,
        argsSummary:
          typeof params.uri === 'string' ? redactInlineCredentials(redactToken(params.uri, activeToken)) : '',
        statusCode: 200,
        durationMs,
        outcome: 'error' in rpcResponse ? 'error' : 'allowed',
        note: 'Served local MCP App resource',
      },
      activeToken
    );
    return true;
  }

  /**
   * Determines whether the incoming proxy request originated from same-machine localhost.
   *
   * @param {http.IncomingMessage} req
   * @returns {boolean}
   */
  _isLocalhostRequest(req) {
    if (this._hasTrustedInternalHeaders(req)) {
      const hdr = req.headers['x-lmcp-localhost'];
      if (hdr === '1') return true;
      if (hdr === '0') return false;
    }
    return isSameMachineRequest(req);
  }

  /**
   * Executes synthetic MCP App inspector & state tools (`browser_open_monitor`,
   * `browser_app_get_state`, `browser_app_get_screenshot`) and localhost-only
   * operator app tools (`browser_app_decide_approval`, `browser_app_set_read_only`).
   *
   * @param {'browser_open_monitor' | 'browser_app_get_state' | 'browser_app_get_screenshot' | 'browser_app_decide_approval' | 'browser_app_set_read_only'} toolName
   * @param {Record<string, unknown>} toolArgs
   * @param {string} activeToken
   * @param {boolean} [isLocalhost]
   * @param {boolean} [callerReadOnly]
   * @returns {Promise<{ isError: boolean, content: Array<{ type: 'text', text: string }>, structuredContent: Record<string, unknown> }>}
   */
  async _executeInspectorTool(toolName, toolArgs, activeToken, isLocalhost = false, callerReadOnly = false) {
    const policy = this._getPolicy();
    const rateSummary = this._rateLimiter?.getSummary?.() ?? null;
    const isBrowserApproval = (/** @type {{ scopeKey?: string | null, toolName?: string }} */ item) =>
      String(item.scopeKey ?? '').startsWith('browser:') || String(item.toolName ?? '').startsWith('browser_');
    const browserPendingRaw = (this._approvalQueue?.getPending?.() ?? []).filter(isBrowserApproval);
    const pendingApprovals = browserPendingRaw.map((item) => ({
      id: item.id,
      toolName: item.toolName,
      clientIp: item.clientIp,
      requestedAt: item.requestedAt,
      expiresAt: item.expiresAt,
      remainingMs: item.remainingMs,
      argsSummary: redactInlineCredentials(
        redactToken(redactFormInputJsonText(item.toolName, String(item.argsSummary ?? '')) ?? '', activeToken)
      ),
    }));
    const screenshots = this._screenshotGallery?.list?.('browser') ?? [];
    const recentTraces = (this._browserAgent?.getRecentTraces?.() ?? []).map((trace) => ({
      ...trace,
      steps: Array.isArray(trace.steps)
        ? trace.steps.map((step) => ({
            ...step,
            arguments:
              step.arguments && typeof step.arguments === 'object'
                ? /** @type {Record<string, unknown>} */ (redactFormInputArgs(step.tool, step.arguments))
                : step.arguments,
          }))
        : [],
    }));
    const sessions = this._sessionRegistry.listSessions();

    const statePayload = {
      isLocalhost: Boolean(isLocalhost),
      ...(callerReadOnly ? { toolProfile: 'readonly' } : {}),
      readOnlyMode: Boolean(policy.readOnlyMode),
      globalReadOnly: Boolean(this._isGlobalReadOnly()),
      dashboardUrl: `http://127.0.0.1:${this._getDashboardPort()}/`,
      activeSessions: this._sessionMap.size,
      totalRequests: this._totalForwarded,
      blockedRequests: rateSummary?.totalBlockedResponses ?? 0,
      pendingApprovals,
      screenshots,
      recentTraces,
      sessions,
    };

    if (toolName === 'browser_app_decide_approval') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Approval decisions cannot be submitted via MCP. Please use the authenticated loopback dashboard: ${statePayload.dashboardUrl}`,
          },
        ],
        structuredContent: {
          ok: false,
          reason: 'dashboard_only',
          dashboardUrl: statePayload.dashboardUrl,
        },
      };
    }

    if (toolName === 'browser_app_set_read_only') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Read-Only Mode toggles cannot be changed via MCP. Please use the authenticated loopback dashboard: ${statePayload.dashboardUrl}`,
          },
        ],
        structuredContent: {
          ok: false,
          reason: 'dashboard_only',
          dashboardUrl: statePayload.dashboardUrl,
        },
      };
    }

    if (toolName === 'browser_app_get_state') {
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(statePayload, null, 2) }],
        structuredContent: statePayload,
      };
    }

    if (toolName === 'browser_app_get_screenshot') {
      const id = typeof toolArgs.id === 'string' ? toolArgs.id.trim() : '';
      const shot = id ? this._screenshotGallery?.get?.(id) : null;
      if (!shot || shot.serviceId !== 'browser') {
        return {
          isError: true,
          content: [{ type: 'text', text: `Screenshot "${id}" not found.` }],
          structuredContent: { id, found: false },
        };
      }
      return {
        isError: false,
        content: [{ type: 'text', text: `Loaded screenshot ${id} (${shot.mimeType}, ${shot.optimizedBytes} bytes).` }],
        structuredContent: {
          id: shot.id,
          found: true,
          mimeType: shot.mimeType,
          optimizedBytes: shot.optimizedBytes,
          dataUrl: `data:${shot.mimeType};base64,${shot.buffer.toString('base64')}`,
        },
      };
    }

    const rawTab = typeof toolArgs.tab === 'string' ? toolArgs.tab : 'overview';
    const activeTab = rawTab === 'gallery' || rawTab === 'approvals' ? rawTab : 'overview';
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `Browser Inspector ready (mode=${policy.readOnlyMode ? 'read-only' : 'full'}, screenshots=${screenshots.length}, pendingApprovals=${pendingApprovals.length}).`,
        },
      ],
      structuredContent: {
        kind: 'monitor_state',
        activeTab,
        ...statePayload,
      },
    };
  }

  /**
   * Returns all synthetic local MCP tools and whether each is currently injected or excluded
   * from `tools/list` based on current proxy, agent, and policy state.
   *
   * @param {boolean} [agentAvailable] - Pre-computed LLM availability from `llmRouter.probeAll()`.
   * @returns {Array<{ name: string, title: string, category: 'combo' | 'agent' | 'app', injected: boolean, reason: string }>}
   */
  getSyntheticToolsStatus(agentAvailable = false) {
    const policy = this._getPolicy();
    const readOnly = Boolean(policy.readOnlyMode);
    const hasAgent = Boolean(this._browserAgent);
    const agentEnabled = Boolean(this._isAgentEnabled());
    const hasLlm = Boolean(this._llmRouter && agentAvailable);

    /** @type {Array<{ tool: { name: string, title?: string }, category: 'combo' | 'agent' | 'app', ready: boolean, offReason: string }>} */
    const defs = [
      { tool: BROWSER_BATCH_STEPS_TOOL, category: 'combo', ready: hasAgent, offReason: 'Browser agent unavailable' },
      { tool: BROWSER_INSPECT_PAGE_TOOL, category: 'combo', ready: hasAgent, offReason: 'Browser agent unavailable' },
      { tool: BROWSER_EXTRACT_TOOL, category: 'combo', ready: hasAgent, offReason: 'Browser agent unavailable' },
      { tool: BROWSER_READ_ARTICLE_TOOL, category: 'combo', ready: hasAgent, offReason: 'Browser agent unavailable' },
      { tool: BROWSER_SCROLL_CAPTURE_TOOL, category: 'combo', ready: hasAgent, offReason: 'Browser agent unavailable' },
      {
        tool: BROWSER_RUN_TASK_TOOL,
        category: 'agent',
        ready: hasAgent && agentEnabled && hasLlm,
        offReason: !hasAgent
          ? 'Browser agent unavailable'
          : !agentEnabled
            ? 'Task Agent disabled'
            : 'No enabled LLM runner or key',
      },
      { tool: BROWSER_OPEN_MONITOR_TOOL, category: 'app', ready: true, offReason: '' },
      { tool: BROWSER_APP_GET_STATE_TOOL, category: 'app', ready: true, offReason: '' },
      { tool: BROWSER_APP_GET_SCREENSHOT_TOOL, category: 'app', ready: true, offReason: '' },
      { tool: BROWSER_APP_DECIDE_APPROVAL_TOOL, category: 'app', ready: true, offReason: '' },
      { tool: BROWSER_APP_SET_READ_ONLY_TOOL, category: 'app', ready: true, offReason: '' },
      { tool: BROWSER_SCREENSHOT_DIFF_TOOL, category: 'app', ready: true, offReason: '' },
      ...BROWSER_STATE_RECIPE_TOOL_DEFS.map((tool) => ({
        tool,
        category: /** @type {'app'} */ ('app'),
        ready: true,
        offReason: '',
      })),
      ...BROWSER_SESSION_TOOL_DEFS.map((tool) => ({
        tool,
        category: /** @type {'app'} */ ('app'),
        ready: true,
        offReason: '',
      })),
    ];

    const disabledSet = new Set(
      Array.isArray(policy.disabledTools) ? policy.disabledTools.map((t) => String(t).toLowerCase()) : []
    );
    return defs.map(({ tool, category, ready, offReason }) => {
      const blockedByReadOnly = readOnly && !READ_ONLY_ALLOWED_TOOLS.has(tool.name);
      const disabledByToggle = disabledSet.has(tool.name);
      const injected = ready && !blockedByReadOnly && !disabledByToggle;
      const reason = disabledByToggle
        ? 'Disabled in Per-Tool Access'
        : blockedByReadOnly
          ? 'Excluded in Read-Only Mode'
          : injected
            ? 'Active'
            : offReason;
      return {
        name: tool.name,
        title: tool.title || tool.name,
        category,
        injected,
        reason,
      };
    });
  }

  /**
   * Returns known Browser MCP tools grouped by read/write category for dashboard Per-Tool Access toggles.
   *
   * @returns {Array<{ name: string, category: 'read' | 'write' }>}
   */
  getRegisteredTools() {
    return Array.from(this._observedToolNames)
      .sort()
      .map((name) => ({
        name,
        category: READ_ONLY_ALLOWED_TOOLS.has(name) ? 'read' : 'write',
      }));
  }

  /**
   * Handles incoming MCP `tools/call` for synthetic local tools (`browser_run_task`, `browser_batch_steps`,
   * `browser_inspect_page`, `browser_extract`, `browser_scroll_capture`, `browser_open_monitor`,
   * `browser_app_get_state`, `browser_app_get_screenshot`, `browser_app_decide_approval`, `browser_app_set_read_only`),
   * sharing the caller's Playwright MCP session (with stale-session recovery) and streaming SSE
   * `notifications/progress` heartbeats when the client accepts `text/event-stream`.
   *
   * @param {{
   *   req: http.IncomingMessage,
   *   res: http.ServerResponse,
   *   sseTargetRes?: http.ServerResponse | null,
   *   rpcReq: Record<string, unknown>,
   *   syntheticToolName: 'browser_run_task' | 'browser_batch_steps' | 'browser_inspect_page' | 'browser_extract' | 'browser_read_article' | 'browser_scroll_capture' | 'browser_open_monitor' | 'browser_app_get_state' | 'browser_app_get_screenshot' | 'browser_app_decide_approval' | 'browser_app_set_read_only',
   *   clientSessionId: string | null,
   *   mappedSessionId: string | null,
   *   legacySseSessionId?: string | null,
   *   clientEncoding: 'zstd' | 'br' | 'gzip' | null,
   *   rpcInfo: import('../shared/audit-log.js').ParsedRpcInfo,
   *   clientIp: string,
   *   httpMethod: string,
   *   rawUrl: string,
   *   activeToken: string,
   *   startedAt: number,
   *   forceReadOnly?: boolean
   * }} ctx
   * @returns {Promise<void>}
   */
  /**
   * Decodes a raw base64 string or `data:` image URL into a Buffer.
   *
   * @param {string} raw
   * @returns {Buffer}
   */
  _decodeImageInput(raw) {
    const trimmed = raw.trim();
    const commaIdx = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1;
    const b64 = commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : trimmed;
    return Buffer.from(b64, 'base64');
  }

  /**
   * Executes local utility synthetic tools: `browser_screenshot_diff` and the 8 state/recipe tools
   * from `state-recipe-tools.js`.
   *
   * @param {string} toolName
   * @param {Record<string, unknown>} toolArgs
   * @param {{ isLocalhost: boolean, forceReadOnly: boolean, clientIp: string, signal?: AbortSignal }} meta
   * @returns {Promise<{ isError: boolean, content: Array<{ type: 'text', text: string }>, structuredContent?: Record<string, unknown> }>}
   */
  async _executeLocalUtilityTool(toolName, toolArgs, meta) {
    const policy = this._getPolicy();
    const disabledSet = new Set(
      Array.isArray(policy.disabledTools) ? policy.disabledTools.map((t) => String(t).toLowerCase()) : []
    );
    if (disabledSet.has(toolName.toLowerCase())) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Tool "${toolName}" is disabled by operator.` }],
      };
    }

    const readOnly = Boolean(policy.readOnlyMode || meta.forceReadOnly || this._isGlobalReadOnly());
    if (readOnly && !READ_ONLY_ALLOWED_TOOLS.has(toolName)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Read-Only Mode is active. "${toolName}" is blocked.` }],
      };
    }

    if (toolName === 'browser_screenshot_diff') {
      try {
        /** @type {Buffer | null} */
        let beforeBuf = null;
        /** @type {Buffer | null} */
        let afterBuf = null;
        const beforeId = typeof toolArgs.before_id === 'string' ? toolArgs.before_id.trim() : '';
        const afterId = typeof toolArgs.after_id === 'string' ? toolArgs.after_id.trim() : '';
        if (beforeId) {
          const shot = this._screenshotGallery?.get?.(beforeId);
          if (!shot || shot.serviceId !== 'browser') {
            throw new Error(`Baseline screenshot "${beforeId}" not found.`);
          }
          beforeBuf = shot.buffer;
        } else if (typeof toolArgs.before_base64 === 'string' && toolArgs.before_base64.trim()) {
          beforeBuf = this._decodeImageInput(toolArgs.before_base64);
        }
        if (afterId) {
          const shot = this._screenshotGallery?.get?.(afterId);
          if (!shot || shot.serviceId !== 'browser') {
            throw new Error(`Updated screenshot "${afterId}" not found.`);
          }
          afterBuf = shot.buffer;
        } else if (typeof toolArgs.after_base64 === 'string' && toolArgs.after_base64.trim()) {
          afterBuf = this._decodeImageInput(toolArgs.after_base64);
        }
        if (!beforeBuf || !afterBuf) {
          throw new Error(
            'Provide both before (before_id or before_base64) and after (after_id or after_base64) images.'
          );
        }

        const diff = await diffScreenshots(beforeBuf, afterBuf, {
          threshold: typeof toolArgs.threshold === 'number' ? toolArgs.threshold : undefined,
          maxDiffRatio: typeof toolArgs.max_diff_ratio === 'number' ? toolArgs.max_diff_ratio : undefined,
          resizeToMatch: toolArgs.resize_to_match === true,
          outputDiffPng: toolArgs.output_diff_png === true,
        });

        /** @type {Record<string, unknown>} */
        const structuredContent = {
          dimensionsMatched: diff.dimensionsMatched,
          beforeWidth: diff.beforeWidth,
          beforeHeight: diff.beforeHeight,
          afterWidth: diff.afterWidth,
          afterHeight: diff.afterHeight,
          totalPixels: diff.totalPixels,
          diffPixels: diff.diffPixels,
          diffRatio: diff.diffRatio,
          matched: diff.matched,
          threshold: diff.threshold,
          maxDelta: diff.maxDelta,
          ...(diff.diffPng ? { diffPngBase64: diff.diffPng.toString('base64') } : {}),
        };
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
          structuredContent,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: 'text', text: msg }] };
      }
    }

    if (toolName === 'browser_session_list') {
      const sessions = this._sessionRegistry.listSessions();
      const payload = { count: sessions.length, sessions };
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (toolName === 'browser_session_new') {
      const engine = toolArgs.engine === 'cdp-headless' ? 'cdp-headless' : 'default';
      if (engine === 'cdp-headless' && !this._getHeadlessCdpEndpoint()) {
        const hint = 'Configure a loopback-only headlessCdpEndpoint (e.g. ws://127.0.0.1:9222) in browser settings.';
        return {
          isError: true,
          content: [{ type: 'text', text: `External headless CDP tier is not configured. Hint: ${hint}` }],
          structuredContent: { code: 'HEADLESS_CDP_NOT_CONFIGURED', remediation_hint: hint },
        };
      }
      try {
        const session = this._sessionRegistry.createSession({
          sessionId: typeof toolArgs.session_id === 'string' ? toolArgs.session_id : undefined,
          isolated: toolArgs.isolated !== false,
          attached: toolArgs.attached === true,
          engine,
        });
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(session, null, 2) }],
          structuredContent: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (session)),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: 'text', text: msg }] };
      }
    }

    if (toolName === 'browser_session_close') {
      const rawSid = typeof toolArgs.session_id === 'string' ? toolArgs.session_id : '';
      if (!rawSid.trim()) {
        return { isError: true, content: [{ type: 'text', text: 'session_id is required.' }] };
      }
      try {
        const closed = this._sessionRegistry.closeSession(rawSid);
        return {
          isError: !closed.ok,
          content: [{ type: 'text', text: JSON.stringify(closed, null, 2) }],
          structuredContent: closed,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: 'text', text: msg }] };
      }
    }

    try {
      const result = await executeBrowserStateRecipeTool(toolName, toolArgs, {
        dataDir: this._dataDir,
        engine: this._getBrowserEngine(),
        readOnly,
        getReadOnly: () => Boolean(this._getPolicy().readOnlyMode || meta.forceReadOnly || this._isGlobalReadOnly()),
        isRemoteClient: !meta.isLocalhost,
        getIsRemoteClient: () => !meta.isLocalhost,
        signal: meta.signal,
        recipeStore: this._getRecipeStore(),
        requestApproval: this._approvalQueue
          ? async (tName, summary, opts) => {
              const queue = this._approvalQueue;
              if (!queue) return { approved: false, reason: 'Approval queue unavailable.' };
              const decision = await queue.requestApproval({
                toolName: tName,
                argsSummary: summary,
                clientIp: meta.clientIp,
                timeoutMs: this._getApprovalTimeoutMs(),
                signal: opts?.signal ?? meta.signal,
                scopeKey: `browser:${tName}`,
                grantable: false,
              });
              return { approved: decision.approved, reason: decision.reason };
            }
          : undefined,
        onApplyStorageState: this._onApplyStorageState,
        onCaptureStorageState: this._onCaptureStorageState,
        onRunRecipe: this._onRunRecipe,
        onSelfHealRecipe: this._onSelfHealRecipe,
      });
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: msg }] };
    }
  }

  /**
   * @param {{
   *   req: http.IncomingMessage,
   *   res: http.ServerResponse,
   *   sseTargetRes?: http.ServerResponse | null,
   *   rpcReq: Record<string, unknown>,
   *   syntheticToolName: string,
   *   clientSessionId: string | null,
   *   mappedSessionId: string | null,
   *   legacySseSessionId?: string | null,
   *   clientEncoding: 'br' | 'gzip' | 'zstd' | null,
   *   rpcInfo: { rpcMethod: string | null, toolName: string | null, argsSummary: string | null, argsPayload?: string | null },
   *   clientIp: string,
   *   httpMethod: string,
   *   rawUrl: string,
   *   activeToken: string,
   *   startedAt: number,
   *   forceReadOnly?: boolean,
   * }} ctx
   * @returns {Promise<void>}
   */
  async _handleSyntheticAgentToolCall(ctx) {
    const {
      req,
      res,
      sseTargetRes = null,
      rpcReq,
      syntheticToolName,
      clientSessionId,
      mappedSessionId,
      legacySseSessionId = null,
      clientEncoding,
      rpcInfo,
      clientIp,
      httpMethod,
      rawUrl,
      activeToken,
      startedAt,
      forceReadOnly = false,
    } = ctx;

    const isInspectorTool = SYNTHETIC_INSPECTOR_TOOLS.has(syntheticToolName);
    const isUtilityTool = SYNTHETIC_LOCAL_UTILITY_TOOLS.has(syntheticToolName);
    if (
      !isInspectorTool &&
      !isUtilityTool &&
      (!this._browserAgent || (syntheticToolName === 'browser_run_task' && !this._isAgentEnabled()))
    ) {
      const errPayload = {
        jsonrpc: '2.0',
        id: rpcReq.id ?? null,
        error: { code: -32601, message: `Tool "${syntheticToolName}" is disabled by operator.` },
      };
      if (sseTargetRes && !sseTargetRes.writableEnded && !sseTargetRes.destroyed) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(202);
          res.end();
        }
        sseTargetRes.write(`event: message\ndata: ${JSON.stringify(errPayload)}\n\n`);
      } else {
        sendJson(res, 200, errPayload);
      }
      return;
    }

    const params =
      rpcReq.params && typeof rpcReq.params === 'object' ? /** @type {Record<string, unknown>} */ (rpcReq.params) : {};
    const toolArgs =
      params.arguments && typeof params.arguments === 'object'
        ? /** @type {Record<string, unknown>} */ (params.arguments)
        : {};

    if (isInspectorTool || isUtilityTool) {
      let result;
      if (isInspectorTool) {
        result = await this._executeInspectorTool(
          /** @type {'browser_open_monitor' | 'browser_app_get_state' | 'browser_app_get_screenshot' | 'browser_app_decide_approval' | 'browser_app_set_read_only'} */ (
            syntheticToolName
          ),
          toolArgs,
          activeToken,
          this._isLocalhostRequest(req),
          this._hasTrustedInternalHeaders(req) && req.headers['x-lmcp-read-only'] === '1'
        );
      } else {
        const utilAc = new AbortController();
        const onUtilClose = () => {
          if (!res.writableEnded) utilAc.abort(new Error('Client disconnected during utility tool call.'));
        };
        res.once('close', onUtilClose);
        try {
          result = await this._executeLocalUtilityTool(syntheticToolName, toolArgs, {
            isLocalhost: this._isLocalhostRequest(req),
            forceReadOnly:
              forceReadOnly || (this._hasTrustedInternalHeaders(req) && req.headers['x-lmcp-read-only'] === '1'),
            clientIp,
            signal: utilAc.signal,
          });
        } finally {
          res.off('close', onUtilClose);
        }
      }
      const rpcResponse = {
        jsonrpc: '2.0',
        id: rpcReq.id ?? null,
        result,
      };
      const acceptHdr = String(req.headers.accept ?? '').toLowerCase();
      const wantsSse = acceptHdr.includes('text/event-stream');
      if (sseTargetRes && !sseTargetRes.writableEnded && !sseTargetRes.destroyed) {
        sseTargetRes.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(202);
          res.end();
        }
      } else if (wantsSse) {
        /** @type {http.OutgoingHttpHeaders} */
        const sseHeaders = {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-content-type-options': 'nosniff',
        };
        if (clientSessionId) sseHeaders['mcp-session-id'] = clientSessionId;
        res.writeHead(200, sseHeaders);
        res.end(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
      } else {
        if (clientSessionId) res.setHeader('mcp-session-id', clientSessionId);
        sendJson(res, 200, rpcResponse);
      }
      const durationMs = Date.now() - startedAt;
      this._telemetry?.recordRequest(durationMs, syntheticToolName, result.isError ? 'error' : 'allowed');
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: 'mcp',
          path: rawUrl,
          rpcMethod: rpcInfo.rpcMethod,
          toolName: syntheticToolName,
          argsSummary: rpcInfo.argsSummary,
          argsPayload: rpcInfo.argsPayload,
          statusCode: 200,
          durationMs,
          outcome: result.isError ? 'error' : 'allowed',
          note: 'Local MCP App inspector tool',
        },
        activeToken
      );
      return;
    }

    const browserAgent = this._browserAgent;
    if (!browserAgent) {
      return;
    }
    const meta =
      params._meta && typeof params._meta === 'object' ? /** @type {Record<string, unknown>} */ (params._meta) : {};
    const progressToken = meta.progressToken ?? null;

    const acceptHdr = String(req.headers.accept ?? '').toLowerCase();
    const wantsSse = Boolean(sseTargetRes) || acceptHdr.includes('text/event-stream');

    const abortController = new AbortController();
    this._activeAgentControllers.add(abortController);
    const cancelSessionKey = clientSessionId ?? mappedSessionId ?? legacySseSessionId;
    const cancelKey =
      cancelSessionKey && rpcReq.id !== undefined && rpcReq.id !== null
        ? `${cancelSessionKey}:${String(rpcReq.id)}`
        : null;
    if (cancelKey) {
      this._activeAgentByRequestId.set(cancelKey, abortController);
    }
    const onClose = () => {
      if (!sseTargetRes && !res.writableEnded) {
        abortController.abort(new Error('Client disconnected'));
      }
    };
    res.once('close', onClose);
    const onSseClose = () => {
      if (sseTargetRes && !sseTargetRes.writableEnded) {
        abortController.abort(new Error('Legacy SSE client disconnected'));
      }
    };
    if (sseTargetRes) {
      sseTargetRes.once('close', onSseClose);
    }

    let activeUpstreamSession = mappedSessionId;
    let recoveredSession = false;
    const upstreamTimeoutMs = Math.max(60_000, this._getNavigationTimeoutMs() + 30_000);

    /**
     * Calls upstream loopback Playwright MCP reusing the current session ID and auto-recovering if stale.
     *
     * @param {Record<string, unknown>} rpcPayload
     * @returns {Promise<Record<string, unknown>>}
     */
    const upstreamCall = async (rpcPayload) => {
      const payloadBuf = Buffer.from(JSON.stringify(rpcPayload), 'utf8');
      /** @type {http.OutgoingHttpHeaders} */
      const hdrs = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (activeUpstreamSession) {
        hdrs['mcp-session-id'] = activeUpstreamSession;
      }
      let resp = await this._internalUpstreamPost(payloadBuf, hdrs, {
        signal: abortController.signal,
        timeoutMs: upstreamTimeoutMs,
      });

      const initCacheKey = this._deriveInitCacheKey(req, clientIp);
      if (
        this._isSessionRecoveryEnabled() &&
        clientSessionId &&
        this._getInitEntry(clientSessionId, activeUpstreamSession, initCacheKey) &&
        (resp.statusCode === 400 || resp.statusCode === 404) &&
        /session not found/i.test(resp.body.toString('utf8'))
      ) {
        const newUpstreamSessionId = await this._recoverUpstreamSession(
          clientSessionId,
          abortController.signal,
          initCacheKey
        );
        if (newUpstreamSessionId) {
          if (activeToken && !verifyToken(activeToken, this._getActiveToken())) {
            throw new Error('Session token was rotated during recovery.');
          }
          activeUpstreamSession = newUpstreamSessionId;
          recoveredSession = true;
          hdrs['mcp-session-id'] = newUpstreamSessionId;
          resp = await this._internalUpstreamPost(payloadBuf, hdrs, {
            signal: abortController.signal,
            timeoutMs: upstreamTimeoutMs,
          });
        }
      }

      if (!activeUpstreamSession) {
        const newSid = resp.headers['mcp-session-id'];
        const sidStr = Array.isArray(newSid) ? newSid[0] : newSid;
        if (sidStr) {
          activeUpstreamSession = sidStr;
          if (clientSessionId) this._setSessionMapping(clientSessionId, sidStr);
        }
      }

      return this._parseMcpRpcResponse(resp.body, String(resp.headers['content-type'] ?? 'application/json'));
    };

    if (sseTargetRes && !sseTargetRes.writableEnded && !sseTargetRes.destroyed) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202);
        res.end();
      }
    } else if (wantsSse && !res.headersSent) {
      /** @type {http.OutgoingHttpHeaders} */
      const sseHeaders = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      };
      if (clientSessionId) {
        sseHeaders['mcp-session-id'] = clientSessionId;
      } else if (activeUpstreamSession) {
        sseHeaders['mcp-session-id'] = activeUpstreamSession;
      }
      res.setTimeout(0);
      res.writeHead(200, sseHeaders);
      res.flushHeaders();
    }

    try {
      const synthNonceKey = this._scopeSessionKey(
        clientSessionId || this._deriveInitCacheKey(req, clientIp),
        DEFAULT_SESSION_ID
      );
      const runCtx = {
        args: toolArgs,
        clientIp,
        activeToken,
        upstreamCall,
        signal: abortController.signal,
        sessionNonce: this._getOrCreateSessionNonce(synthNonceKey),
        snapshotCache: this._snapshotBaselineCache,
        snapshotCacheKey: SnapshotBaselineCache.buildKey(synthNonceKey, '0'),
        onProgress: (
          /** @type {{ step: number, maxSteps: number, message: string }} */ { step, maxSteps, message }
        ) => {
          this._onActivity();
          const targetStream = sseTargetRes ?? res;
          if (wantsSse && !targetStream.writableEnded && !targetStream.destroyed) {
            const notif = {
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: {
                ...(progressToken !== null ? { progressToken } : {}),
                progress: step,
                total: maxSteps,
                message,
              },
            };
            try {
              targetStream.write(`event: message\ndata: ${JSON.stringify(notif)}\n\n`);
            } catch {
              // Ignore write failures if client disconnected mid-stream.
            }
          }
        },
      };
      const result = await browserAgent.runWithReadOnly(Boolean(forceReadOnly), () =>
        syntheticToolName === 'browser_batch_steps'
          ? browserAgent.runBatchSteps(runCtx)
          : syntheticToolName === 'browser_inspect_page'
            ? browserAgent.runInspectPage(runCtx)
            : syntheticToolName === 'browser_extract'
              ? browserAgent.runExtract(runCtx)
              : syntheticToolName === 'browser_read_article'
                ? browserAgent.runReadArticle(runCtx)
                : syntheticToolName === 'browser_scroll_capture'
                  ? browserAgent.runScrollCapture(runCtx)
                  : browserAgent.runTask(runCtx)
      );

      const targetStream = sseTargetRes ?? res;
      if (targetStream.writableEnded || targetStream.destroyed) return;

      const rpcResponse = {
        jsonrpc: '2.0',
        id: rpcReq.id ?? null,
        result,
      };

      if (sseTargetRes) {
        sseTargetRes.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
      } else if (wantsSse) {
        res.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
        res.end();
      } else {
        let outBuf = Buffer.from(JSON.stringify(rpcResponse), 'utf8');
        /** @type {http.OutgoingHttpHeaders} */
        const outHeaders = {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        };
        if (recoveredSession && clientSessionId) {
          outHeaders['mcp-session-id'] = clientSessionId;
        } else if (clientSessionId) {
          outHeaders['mcp-session-id'] = clientSessionId;
        } else if (activeUpstreamSession) {
          outHeaders['mcp-session-id'] = activeUpstreamSession;
        }
        if (clientEncoding && outBuf.length >= 1024) {
          const beforeBytes = outBuf.length;
          outBuf =
            clientEncoding === 'br'
              ? await brotliCompressAsync(outBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
              : await gzipAsync(outBuf, { level: 6 });
          outHeaders['content-encoding'] = clientEncoding;
          outHeaders.vary = 'Accept-Encoding';
          this._telemetry?.recordHttpCompression(beforeBytes, outBuf.length);
        }
        outHeaders['content-length'] = String(outBuf.length);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, outHeaders);
        res.end(outBuf);
      }

      const durationMs = Date.now() - startedAt;
      this._telemetry?.recordRequest(durationMs, syntheticToolName, result.isError ? 'error' : 'allowed');
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: 'mcp',
          path: rawUrl,
          rpcMethod: rpcInfo.rpcMethod,
          toolName: syntheticToolName,
          argsSummary: rpcInfo.argsSummary,
          argsPayload: rpcInfo.argsPayload,
          statusCode: 200,
          durationMs,
          outcome: result.isError ? 'error' : 'allowed',
          note: SYNTHETIC_COMBO_TOOLS.has(syntheticToolName)
            ? `Executed via zero-LLM ${syntheticToolName}`
            : 'Executed via local/cloud browser_run_task agent',
        },
        activeToken
      );
    } catch (err) {
      const msg = redactInlineCredentials(redactToken(err instanceof Error ? err.message : String(err), activeToken));
      const errPayload = {
        jsonrpc: '2.0',
        id: rpcReq.id ?? null,
        error: { code: -32603, message: msg },
      };
      if (sseTargetRes && !sseTargetRes.writableEnded && !sseTargetRes.destroyed) {
        sseTargetRes.write(`event: message\ndata: ${JSON.stringify(errPayload)}\n\n`);
      } else if (!res.writableEnded && !res.destroyed) {
        if (wantsSse) {
          res.write(`event: message\ndata: ${JSON.stringify(errPayload)}\n\n`);
          res.end();
        } else {
          sendJson(res, 500, errPayload);
        }
      }
      this._auditLog.record(
        {
          clientIp,
          httpMethod,
          transport: 'mcp',
          path: rawUrl,
          rpcMethod: rpcInfo.rpcMethod,
          toolName: syntheticToolName,
          argsSummary: rpcInfo.argsSummary,
          argsPayload: rpcInfo.argsPayload,
          statusCode: 500,
          durationMs: Date.now() - startedAt,
          outcome: 'error',
          note: `${syntheticToolName} error: ${msg}`,
        },
        activeToken
      );
    } finally {
      res.off('close', onClose);
      sseTargetRes?.off('close', onSseClose);
      this._activeAgentControllers.delete(abortController);
      if (cancelKey) {
        this._activeAgentByRequestId.delete(cancelKey);
      }
    }
  }
}
