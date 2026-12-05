// @ts-check
import http from 'node:http';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';
import { parseMcpRpcSummary } from './audit-log.js';
import { evaluateToolCallPolicyAsync } from './policy-engine.js';
import { extractClientIp } from './rate-limiter.js';
import { redactToken, verifyToken } from './token-store.js';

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
 * @property {string} funnelPath - Configured mount path (e.g. '/browser' or '').
 * @property {() => string} getActiveToken - Returns current secret token (supports live rotation).
 * @property {import('./rate-limiter.js').RateLimiter} rateLimiter
 * @property {import('./audit-log.js').AuditLog} auditLog
 * @property {() => import('./policy-engine.js').ToolPolicyConfig} [getPolicy]
 * @property {() => number} [getApprovalTimeoutMs]
 * @property {import('./policy-engine.js').DnsLookupFn} [dnsLookupFn]
 * @property {import('./approval-queue.js').ApprovalQueue | null} [approvalQueue]
 * @property {() => void} [onActivity] - Callback invoked on authenticated activity (resets idle timer).
 * @property {(paused: boolean) => void} [onPauseChange] - Callback invoked when pause state changes.
 * @property {(ip: string, retryAfterSec: number) => void} [onRateLimitLockout]
 */

/**
 * Parses and validates an incoming proxy URL against the strict path-token route grammar:
 * `[funnelPath]/(mcp|sse|messages)/<TOKEN>[?query]`.
 *
 * Returns `null` for any unmatched path (fail closed -> 403 Forbidden).
 *
 * @param {string} rawUrl
 * @param {string} funnelPath
 * @returns {ParsedProxyRoute | null}
 */
export function parseProxyPath(rawUrl, funnelPath) {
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
 * Checks whether a Host / X-Forwarded-Host header refers to a loopback address.
 *
 * @param {string | undefined} hostHeader
 * @returns {boolean}
 */
function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const lower = hostHeader.trim().toLowerCase();
  return (
    lower === '127.0.0.1' ||
    lower.startsWith('127.0.0.1:') ||
    lower === 'localhost' ||
    lower.startsWith('localhost:') ||
    lower === '[::1]' ||
    lower.startsWith('[::1]:')
  );
}

/**
 * Picks the best supported HTTP response compression algorithm from `Accept-Encoding`,
 * properly honoring `;q=0` exclusions.
 *
 * @param {string | string[] | undefined} acceptEncoding
 * @returns {'br' | 'gzip' | null}
 */
export function selectResponseEncoding(acceptEncoding) {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : String(acceptEncoding ?? '');
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(',')) {
    const [encRaw, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    if (!encRaw) continue;
    let q = 1;
    for (const p of params) {
      if (p.startsWith('q=')) {
        const parsed = Number(p.slice(2));
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (q <= 0) continue;
    if (encRaw === 'br') brQ = Math.max(brQ, q);
    if (encRaw === 'gzip') gzipQ = Math.max(gzipQ, q);
  }
  if (brQ === 0 && gzipQ === 0) return null;
  return brQ >= gzipQ ? 'br' : 'gzip';
}

/**
 * Creates a streaming line-preserving Transform that rewrites MCP legacy SSE
 * `event: endpoint` `data:` URLs so clients post back with the public mount prefix and token.
 *
 * @param {string} publicPrefix - e.g. '/browser' or ''
 * @param {string} token - Active secret token
 * @returns {Transform}
 */
export function createSseEndpointRewriter(publicPrefix, token) {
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
      const match = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)?(\/(?:messages|sse|mcp))(\?.*)?$/.exec(payload);
      if (match) {
        const endpointPath = match[1];
        const query = match[2] ?? '';
        return `data: ${publicPrefix}${endpointPath}/${token}${query}`;
      }
    }
    return line;
  }

  return new Transform({
    decodeStrings: false,
    transform(chunk, _encoding, callback) {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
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
      if (remainder.length > 0) {
        const hasCr = remainder.endsWith('\r');
        const line = hasCr ? remainder.slice(0, -1) : remainder;
        this.push(`${transformLine(line)}${hasCr ? '\r' : ''}`, 'utf8');
        remainder = '';
      }
      callback();
    },
  });
}

/**
 * Buffers an incoming HTTP request body up to `maxBytes`.
 *
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Builds upstream-safe HTTP headers: strips hop-by-hop, Cookie, and proxy headers and rewrites Host
 * strictly to `127.0.0.1:<upstreamPort>` so Playwright MCP's DNS rebinding protection remains active.
 *
 * @param {http.IncomingHttpHeaders} incoming
 * @param {number} upstreamPort
 * @param {number | null} contentLength
 * @returns {http.OutgoingHttpHeaders}
 */
function buildUpstreamHeaders(incoming, upstreamPort, contentLength) {
  /** @type {http.OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (
      value === undefined ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'host' ||
      lower === 'content-length' ||
      lower === 'cookie' ||
      lower === 'accept-encoding' ||
      lower === 'x-forwarded-host' ||
      lower === 'x-forwarded-proto' ||
      lower === 'x-forwarded-for'
    ) {
      continue;
    }
    headers[lower] = value;
  }
  headers.host = `127.0.0.1:${upstreamPort}`;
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

/** @type {import('./policy-engine.js').ToolPolicyConfig} */
const PERMISSIVE_POLICY = {
  readOnlyMode: false,
  blockInternalUrls: false,
  blockedDomains: [],
  allowedDomains: [],
  approvalEnabled: false,
  approvalTools: [],
};

/**
 * Loopback authenticating reverse proxy for Playwright MCP with tool guardrails,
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
    this.funnelPath = options.funnelPath;
    this._getActiveToken = options.getActiveToken;
    this._rateLimiter = options.rateLimiter;
    this._auditLog = options.auditLog;
    this._getPolicy = options.getPolicy ?? (() => PERMISSIVE_POLICY);
    this._getApprovalTimeoutMs = options.getApprovalTimeoutMs ?? (() => 60_000);
    this._dnsLookupFn = options.dnsLookupFn;
    this._approvalQueue = options.approvalQueue ?? null;
    this._onActivity = options.onActivity ?? (() => {});
    this._onPauseChange = options.onPauseChange ?? (() => {});
    this._onRateLimitLockout = options.onRateLimitLockout ?? (() => {});

    /** @type {http.Server | null} */
    this._server = null;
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
    server.headersTimeout = 30_000;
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
    this._approvalQueue?.rejectAll('Proxy server stopping.');
    this._abortInFlight('Proxy stopping');
    this._upstreamAgent.destroy();

    if (!server) return;

    for (const socket of this._sockets) {
      socket.destroy();
    }
    this._sockets.clear();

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
   * @returns {{ running: boolean, host: string, port: number, upstreamPort: number, paused: boolean, activeConnections: number, totalForwarded: number }}
   */
  getStats() {
    return {
      running: this._server !== null,
      host: this.host,
      port: this.getPort(),
      upstreamPort: this.upstreamPort,
      paused: this._paused,
      activeConnections: this._activeConnections,
      totalForwarded: this._totalForwarded,
    };
  }

  /**
   * Handles a single incoming HTTP request with fail-closed auth, rate limiting, kill-switch,
   * tool policy guardrails, opt-in interactive approval, Host rewrite, compression, and SSE rewriting.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {Promise<void>}
   */
  async _handleRequest(req, res) {
    const startedAt = Date.now();
    const clientIp = extractClientIp(req);
    const httpMethod = req.method || 'GET';
    const rawUrl = req.url || '/';
    const activeToken = this._getActiveToken();

    // 1. Check per-IP rate-limit lockout first
    const limitDecision = this._rateLimiter.check(clientIp);
    if (!limitDecision.allowed) {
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
    const parsed = parseProxyPath(rawUrl, this.funnelPath);
    if (!parsed || !verifyToken(parsed.token, activeToken)) {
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
    /** @type {import('./audit-log.js').ParsedRpcInfo} */
    let rpcInfo = { rpcMethod: null, toolName: null, argsSummary: null, rpcId: null };

    if (shouldReadBody) {
      try {
        bodyBuf = await readRequestBody(req, MAX_BODY_BYTES);
        if (bodyBuf.length > 0) {
          bodyText = bodyBuf.toString('utf8');
          rpcInfo = parseMcpRpcSummary(bodyText, activeToken);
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
            note: redactToken(err instanceof Error ? err.message : String(err), activeToken),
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
    if (shouldReadBody && bodyText) {
      const policy = this._getPolicy();
      const decision = await evaluateToolCallPolicyAsync(bodyText, policy, this._dnsLookupFn);
      if (decision.action === 'block') {
        sendJson(res, 403, {
          jsonrpc: '2.0',
          id: rpcInfo.rpcId,
          error: {
            code: decision.rpcErrorCode ?? -32001,
            message: decision.reason ?? 'Tool call blocked by proxy security policy.',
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
            statusCode: 403,
            durationMs: Date.now() - startedAt,
            outcome: 'policy_blocked',
            note: decision.reason,
          },
          activeToken
        );
        return;
      }

      if (decision.action === 'require_approval' && this._approvalQueue) {
        const toolsToApprove =
          decision.approvalTools && decision.approvalTools.length > 0
            ? decision.approvalTools
            : rpcInfo.toolName
              ? [rpcInfo.toolName]
              : [];

        const abortController = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        };
        res.once('close', onClientClose);

        try {
          for (const toolName of toolsToApprove) {
            const approval = await this._approvalQueue.requestApproval({
              toolName,
              argsSummary: rpcInfo.argsSummary,
              clientIp,
              timeoutMs: this._getApprovalTimeoutMs(),
              signal: abortController.signal,
            });
            if (!approval.approved) {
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
      }
    }

    // 6. Record valid authenticated activity and proxy to Playwright MCP on 127.0.0.1
    this._onActivity();
    this._activeConnections++;
    this._totalForwarded++;

    const upstreamPath = `/${parsed.endpoint}${parsed.search}`;
    const forwardedHost = Array.isArray(req.headers['x-forwarded-host'])
      ? req.headers['x-forwarded-host'][0]
      : req.headers['x-forwarded-host'] || req.headers.host;
    const useMountPrefixInSse =
      Boolean(this.funnelPath) && (parsed.hadMountPrefix || !isLoopbackHostHeader(forwardedHost));
    const publicPrefix = useMountPrefixInSse ? this.funnelPath : '';
    const clientEncoding = selectResponseEncoding(req.headers['accept-encoding']);

    const upstreamHeaders = buildUpstreamHeaders(
      req.headers,
      this.upstreamPort,
      bodyBuf !== null ? bodyBuf.length : null
    );

    let finished = false;
    /** @type {{ upstreamReq: http.ClientRequest, res: http.ServerResponse, abortedByControl: string | null } | null} */
    let inFlightEntry = null;
    const markDone = () => {
      if (inFlightEntry) {
        this._inFlight.delete(inFlightEntry);
        inFlightEntry = null;
      }
      if (!finished) {
        finished = true;
        this._activeConnections = Math.max(0, this._activeConnections - 1);
      }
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
          markDone();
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
          contentType.includes('application/json') || contentType.includes('text/') || contentType.includes('javascript');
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
          this._auditLog.record(
            {
              clientIp,
              httpMethod,
              transport: parsed.endpoint,
              path: rawUrl,
              rpcMethod: rpcInfo.rpcMethod,
              toolName: rpcInfo.toolName,
              argsSummary: rpcInfo.argsSummary,
              statusCode,
              durationMs: Date.now() - startedAt,
              outcome: statusCode >= 500 ? 'error' : 'allowed',
              note,
            },
            activeToken
          );
        };

        const handleStreamError = (/** @type {Error} */ streamErr) => {
          markDone();
          const msg = redactToken(streamErr.message, activeToken);
          recordAudit(`Upstream stream error: ${msg}`);
          if (!res.writableEnded) {
            res.end();
          }
        };

        upstreamRes.on('error', handleStreamError);

        if (isSse && parsed.endpoint === 'sse') {
          const rewriter = createSseEndpointRewriter(publicPrefix, activeToken);
          rewriter.on('error', handleStreamError);
          upstreamRes.on('data', () => {
            this._onActivity();
          });
          upstreamRes.pipe(rewriter).pipe(res);
        } else if (shouldCompress && clientEncoding) {
          const compressor =
            clientEncoding === 'br'
              ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
              : zlib.createGzip({ level: 6 });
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
          markDone();
          recordAudit(isSse ? 'SSE stream' : null);
        });
        res.once('close', () => {
          upstreamRes.destroy();
          markDone();
          recordAudit(isSse ? 'SSE stream closed' : null);
        });
      }
    );

    inFlightEntry = { upstreamReq, res, abortedByControl: null };
    this._inFlight.add(inFlightEntry);
    const currentEntry = inFlightEntry;

    res.once('close', () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
        markDone();
      }
    });

    upstreamReq.on('error', (err) => {
      markDone();
      if (currentEntry.abortedByControl) {
        return;
      }
      const message = redactToken(err.message, activeToken);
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
      req.pipe(upstreamReq);
    }
  }
}
