// @ts-check
import { redactWebhookText } from '../shared/webhook-notifier.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Safely normalizes an API request path:
 * - Rejects control characters, backslashes, and percent-encoded slashes/backslashes/nulls
 * - Decodes percent-encoding safely (fails closed on malformed sequences)
 * - Collapses repeated slashes, resolves `.` and `..`, and rejects traversal escaping root
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeRequestPath(rawPath) {
  const input = String(rawPath ?? '').trim();
  if (!input) return '/';
  if (/[\r\n\0]/.test(input)) {
    throw new Error('Request path contains forbidden control characters.');
  }
  // Reject absolute URLs or protocol-relative paths
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input) || input.startsWith('//')) {
    throw new Error('Request path must be relative to the connection baseUrl (no scheme or //host).');
  }
  const qIdx = input.indexOf('?');
  const hIdx = input.indexOf('#');
  const cutIdx = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
  const pathPart = cutIdx === -1 ? input : input.slice(0, cutIdx);

  if (pathPart.includes('\\') || /%2f|%5c|%00/i.test(pathPart)) {
    throw new Error('Request path contains forbidden encoded slashes, backslashes, or null bytes.');
  }
  /** @type {string} */
  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    throw new Error('Request path contains malformed percent-encoding.');
  }
  if (/[\r\n\0\\?#]/.test(decoded)) {
    throw new Error('Decoded request path contains forbidden characters.');
  }

  const rawSegments = decoded.replace(/\/+/g, '/').split('/');
  /** @type {string[]} */
  const stack = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) {
        throw new Error('Request path attempts directory traversal above baseUrl.');
      }
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return `/${stack.join('/')}`;
}

/**
 * Returns true if the HTTP method is a write method (anything other than GET/HEAD/OPTIONS).
 *
 * @param {string} method
 * @returns {boolean}
 */
export function isWriteMethod(method) {
  return !READ_METHODS.has(
    String(method || 'GET')
      .trim()
      .toUpperCase()
  );
}

/**
 * Strips GraphQL `#` comments and quoted/block string literals so keyword scanning
 * cannot be confused by strings or comments.
 *
 * @param {string} src
 * @returns {string}
 */
function stripGraphqlCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    // Triple-quoted block string """..."""
    if (ch === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
      i += 3;
      while (i < len) {
        if (src[i] === '\\' && src[i + 1] === '"' && src[i + 2] === '"' && src[i + 3] === '"') {
          i += 4;
          continue;
        }
        if (src[i] === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
          i += 3;
          break;
        }
        i += 1;
      }
      out += ' ';
      continue;
    }
    // Single-line string "..."
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i += 1;
          break;
        }
        if (src[i] === '\n' || src[i] === '\r') break;
        i += 1;
      }
      out += ' ';
      continue;
    }
    // Line comment #...
    if (ch === '#') {
      while (i < len && src[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Classifies a single GraphQL query document string.
 * Fails closed (`'unknown'`) when malformed or ambiguous.
 *
 * @param {string} queryStr
 * @returns {'query' | 'mutation' | 'subscription' | 'unknown'}
 */
function classifyGraphqlDocument(queryStr) {
  if (typeof queryStr !== 'string' || !queryStr.trim()) return 'unknown';
  const cleaned = stripGraphqlCommentsAndStrings(queryStr).trim();
  if (!cleaned) return 'unknown';

  // Walk top-level definitions (brace depth 0)
  let depth = 0;
  let sawQuery = false;
  let sawMutation = false;
  let sawSubscription = false;
  let sawTopLevelToken = false;
  let tokenBuf = '';

  const flushToken = () => {
    const tok = tokenBuf.trim();
    tokenBuf = '';
    if (!tok) return;
    if (tok === 'mutation') {
      sawMutation = true;
      sawTopLevelToken = true;
    } else if (tok === 'subscription') {
      sawSubscription = true;
      sawTopLevelToken = true;
    } else if (tok === 'query') {
      sawQuery = true;
      sawTopLevelToken = true;
    } else if (tok === 'fragment') {
      sawTopLevelToken = true;
    }
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '{') {
      if (depth === 0) {
        flushToken();
        // Anonymous shorthand query starts directly with `{`
        if (!sawTopLevelToken) {
          sawQuery = true;
          sawTopLevelToken = true;
        }
      }
      depth += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth < 0) return 'unknown'; // Unbalanced braces -> fail closed
      continue;
    }
    if (depth === 0) {
      if (/[A-Za-z0-9_]/.test(ch)) {
        tokenBuf += ch;
      } else {
        flushToken();
      }
    }
  }
  if (depth !== 0) return 'unknown';
  if (sawMutation) return 'mutation';
  if (sawSubscription) return 'subscription';
  if (sawQuery) return 'query';
  return 'unknown';
}

/**
 * Detects whether a request body is a GraphQL payload and classifies its operation type.
 * Returns `null` if the payload is not GraphQL.
 * Fails closed (`'unknown'`) on ambiguous/malformed GraphQL bodies.
 *
 * @param {unknown} body
 * @param {string} [contentType]
 * @param {boolean} [forceGraphql=false]
 * @returns {'query' | 'mutation' | 'subscription' | 'unknown' | null}
 */
export function detectGraphqlOperationType(body, contentType = '', forceGraphql = false) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('application/graphql')) {
    if (typeof body !== 'string') return 'unknown';
    return classifyGraphqlDocument(body);
  }

  /** @type {unknown} */
  let parsed = body;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) return forceGraphql ? 'unknown' : null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return forceGraphql ? 'unknown' : null;
      }
    } else if (forceGraphql) {
      return classifyGraphqlDocument(trimmed);
    } else {
      return null;
    }
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return forceGraphql ? 'unknown' : null;
    const looksGraphql = parsed.some(
      (item) => item && typeof item === 'object' && !Array.isArray(item) && 'query' in item
    );
    if (!looksGraphql) return forceGraphql ? 'unknown' : null;
    let result = /** @type {'query' | 'mutation' | 'subscription' | 'unknown'} */ ('query');
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return 'unknown';
      const rec = /** @type {Record<string, unknown>} */ (item);
      for (const k of Object.keys(rec)) {
        if (k !== 'query' && k !== 'variables' && k !== 'operationName' && k !== 'extensions') return 'unknown';
      }
      const q = rec.query;
      const op = typeof q === 'string' ? classifyGraphqlDocument(q) : 'unknown';
      if (op === 'mutation') return 'mutation';
      if (op === 'subscription') result = 'subscription';
      else if (op === 'unknown') return 'unknown';
    }
    return result;
  }

  const ALLOWED_GQL_KEYS = new Set(['query', 'variables', 'operationName', 'extensions']);
  if (parsed && typeof parsed === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (parsed);
    if ('query' in obj) {
      if (typeof obj.query !== 'string') return 'unknown';
      for (const k of Object.keys(obj)) {
        if (!ALLOWED_GQL_KEYS.has(k)) return 'unknown';
      }
      return classifyGraphqlDocument(obj.query);
    }
    if (forceGraphql) return 'unknown';
  }

  return forceGraphql ? 'unknown' : null;
}

const MAX_GLOB_CACHE_ENTRIES = 512;
/** @type {Map<string, RegExp>} */
const _globCache = new Map();

/**
 * Compiles a single path allowlist glob (`*` = 1 segment, `**` = N segments) into a cached RegExp.
 * Collapses repeated wildcard runs to avoid regex backtracking.
 *
 * @param {string} glob
 * @returns {RegExp}
 */
function compilePathGlob(glob) {
  const cached = _globCache.get(glob);
  if (cached) return cached;

  const normalized = glob.replace(/\*{2,}/g, '**').replace(/(?:\*\*\/)+\*\*/g, '**');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (!out.endsWith('.*')) {
          out += '.*';
        }
        i += 1;
      } else {
        out += '[^/]+';
      }
    } else if (/[.+?^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  const compiled = new RegExp(out);
  if (_globCache.size >= MAX_GLOB_CACHE_ENTRIES) {
    const oldestKey = _globCache.keys().next().value;
    if (oldestKey !== undefined) {
      _globCache.delete(oldestKey);
    }
  }
  _globCache.set(glob, compiled);
  return compiled;
}

/**
 * Checks whether `(method, normalizedPath)` matches any entry in `pathAllowlist`.
 * Entries may be `"/v1/items/*"` or `"POST /v1/hooks/**"`.
 *
 * @param {string[] | undefined} patterns
 * @param {string} method
 * @param {string} normalizedPath
 * @param {string} [rawQuery]
 * @returns {boolean}
 */
export function matchAllowlist(patterns, method, normalizedPath, rawQuery = undefined) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const upperMethod = String(method || 'GET')
    .trim()
    .toUpperCase();
  const pathNoQuery = rawQuery !== undefined ? normalizedPath : normalizedPath.split('?')[0];
  const fullPath = rawQuery !== undefined ? `${normalizedPath}${rawQuery}` : normalizedPath;

  for (const raw of patterns) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    let targetMethod = '*';
    let patternPath = trimmed;
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx !== -1) {
      const maybeMethod = trimmed.slice(0, spaceIdx).trim().toUpperCase();
      if (/^[A-Z]+$/.test(maybeMethod)) {
        targetMethod = maybeMethod;
        patternPath = trimmed.slice(spaceIdx + 1).trim();
      }
    }
    if (targetMethod !== '*' && targetMethod !== upperMethod) continue;
    if (!patternPath.startsWith('/')) patternPath = `/${patternPath}`;
    const candidate = patternPath.includes('?') ? fullPath : pathNoQuery;
    if (compilePathGlob(patternPath).test(candidate)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates the full call policy decision order for a Local Connector request.
 *
 * @param {{
 *   conn: import('../shared/settings-store.js').ConnectorConnection | null | undefined,
 *   action?: import('../shared/settings-store.js').ConnectorAction | null,
 *   method: string,
 *   path: string,
 *   body?: unknown,
 *   contentType?: string,
 *   serviceReadOnly: boolean,
 *   globalReadOnly: boolean,
 *   forceGraphql?: boolean,
 * }} input
 * @returns {{
 *   allowed: boolean,
 *   reason?: string,
 *   needsApproval: boolean,
 *   isWrite: boolean,
 *   allowlisted: boolean,
 *   scopeKey: string,
 *   normalizedPath: string,
 * }}
 */
export function decide(input) {
  const { conn, action, method, path, body, contentType, serviceReadOnly, globalReadOnly, forceGraphql } = input;
  const upperMethod = String(method || 'GET')
    .trim()
    .toUpperCase();

  // 1. Connection missing or disabled
  if (!conn) {
    return {
      allowed: false,
      reason: 'Connection not found.',
      needsApproval: false,
      isWrite: true,
      allowlisted: false,
      scopeKey: '',
      normalizedPath: '/',
    };
  }
  if (!conn.enabled) {
    return {
      allowed: false,
      reason: `Connection "${conn.id}" is disabled.`,
      needsApproval: false,
      isWrite: true,
      allowlisted: false,
      scopeKey: '',
      normalizedPath: '/',
    };
  }

  // 2. Normalize path (supporting multi-origin https:// URLs when allowedOrigins permits)
  const trimmedPathInput = String(path ?? '').trim();
  let pathForNorm = trimmedPathInput;
  if (/^https?:\/\//i.test(trimmedPathInput)) {
    try {
      const parsedAbs = new URL(trimmedPathInput);
      if (parsedAbs.username || parsedAbs.password) {
        return {
          allowed: false,
          reason: 'Request URL must not contain embedded credentials.',
          needsApproval: false,
          isWrite: true,
          allowlisted: false,
          scopeKey: '',
          normalizedPath: '/',
        };
      }
      const baseOrigin = conn.baseUrl ? new URL(conn.baseUrl).origin.toLowerCase() : '';
      const targetOrigin = parsedAbs.origin.toLowerCase();
      let originOk = Boolean(baseOrigin && targetOrigin === baseOrigin);
      if (!originOk && parsedAbs.protocol === 'https:' && Array.isArray(conn.allowedOrigins)) {
        for (const rawEntry of conn.allowedOrigins) {
          const entry = String(rawEntry || '')
            .trim()
            .toLowerCase();
          if (entry.startsWith('https://*.')) {
            if (!parsedAbs.port) {
              const dom = entry.slice('https://*.'.length);
              const host = parsedAbs.hostname.toLowerCase();
              if (dom && host.length > dom.length + 1 && host.endsWith(`.${dom}`)) {
                originOk = true;
                break;
              }
            }
          } else if (entry === targetOrigin) {
            originOk = true;
            break;
          }
        }
      }
      if (!originOk) {
        return {
          allowed: false,
          reason: `Request origin "${parsedAbs.origin}" is not allowed for connection "${conn.id}".`,
          needsApproval: false,
          isWrite: true,
          allowlisted: false,
          scopeKey: '',
          normalizedPath: '/',
        };
      }
      pathForNorm = `${parsedAbs.pathname}${parsedAbs.search}`;
    } catch (err) {
      return {
        allowed: false,
        reason: err instanceof Error ? err.message : String(err),
        needsApproval: false,
        isWrite: true,
        allowlisted: false,
        scopeKey: '',
        normalizedPath: '/',
      };
    }
  }
  let normalizedPath;
  try {
    normalizedPath = normalizeRequestPath(pathForNorm);
  } catch (err) {
    return {
      allowed: false,
      reason: err instanceof Error ? err.message : String(err),
      needsApproval: false,
      isWrite: true,
      allowlisted: false,
      scopeKey: '',
      normalizedPath: '/',
    };
  }

  // Extract raw query string before GraphQL classification and allowlist matching
  const rawInput = String(path ?? '').trim();
  const qIdx = rawInput.indexOf('?');
  const hIdx = rawInput.indexOf('#');
  let rawQuery = '';
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
    rawQuery = hIdx === -1 ? rawInput.slice(qIdx) : rawInput.slice(qIdx, hIdx);
  }

  // 3. Determine isWrite (method OR GraphQL mutation/subscription/unknown, including URL ?query=)
  const isGraphqlConn = Boolean(forceGraphql || conn.kind === 'graphql');
  const ctLower = String(contentType || '').toLowerCase();
  const canUseGraphqlReadOnly =
    (isGraphqlConn || ctLower.includes('application/graphql')) && (upperMethod === 'POST' || upperMethod === 'GET');
  let isWrite;
  if (canUseGraphqlReadOnly) {
    const urlParams = rawQuery ? new URLSearchParams(rawQuery.slice(1)) : null;
    const urlQueries = urlParams ? urlParams.getAll('query') : [];
    const hasBody = body !== undefined && body !== null && (typeof body !== 'string' || body.trim() !== '');
    if (urlQueries.length > 0) {
      if (urlQueries.length > 1 || hasBody) {
        isWrite = true; // Ambiguous multiple query params or both ?query= and body -> fail closed
      } else {
        const urlOp = classifyGraphqlDocument(urlQueries[0]);
        isWrite = urlOp !== 'query';
      }
    } else {
      const gqlOp = detectGraphqlOperationType(body, contentType, isGraphqlConn);
      isWrite = gqlOp !== null ? gqlOp !== 'query' : isWriteMethod(upperMethod);
    }
  } else {
    isWrite = isWriteMethod(upperMethod);
  }

  const scopeKey = `connector:${conn.id}:${isWrite ? 'write' : 'read'}`;

  // 4. Global or Service Read-Only always applies (cannot be bypassed by allowlist)
  if (isWrite && (globalReadOnly || serviceReadOnly)) {
    return {
      allowed: false,
      reason: globalReadOnly ? 'Blocked by Global Read-Only Mode.' : 'Blocked by Local Connector Read-Only Mode.',
      needsApproval: false,
      isWrite,
      allowlisted: false,
      scopeKey,
      normalizedPath,
    };
  }

  // 5. Path allowlist check (pass pathname & rawQuery separately so pathname chars cannot truncate matching)
  const allowlisted = matchAllowlist(conn.pathAllowlist, upperMethod, normalizedPath, rawQuery);

  // 6. Effective connection readOnly & requireApproval (action override ?? connection setting)
  const effectiveReadOnly = action?.readOnly !== undefined ? action.readOnly : conn.readOnly;
  const effectiveApproval = action?.requireApproval !== undefined ? action.requireApproval : conn.requireApproval;

  // 7. Connection Read-Only check (bypassed if allowlisted)
  if (isWrite && effectiveReadOnly && !allowlisted) {
    return {
      allowed: false,
      reason: `Connection "${conn.id}" is in Read-Only mode.`,
      needsApproval: false,
      isWrite,
      allowlisted,
      scopeKey,
      normalizedPath,
    };
  }

  // 8. Approval requirement (bypassed if allowlisted)
  const needsApproval = !allowlisted && (effectiveApproval === 'always' || (effectiveApproval === 'writes' && isWrite));

  return {
    allowed: true,
    needsApproval,
    isWrite,
    allowlisted,
    scopeKey,
    normalizedPath,
  };
}

/**
 * Sanitizes connector tool arguments for audit logging and ApprovalQueue summaries.
 * Places short critical fields (`connectionId`, `actionId`, `method`, `path`) first
 * so 200-char `argsSummary` truncation never clips them.
 *
 * @param {string} _toolName
 * @param {Record<string, unknown> | undefined} args
 * @param {string[]} [secrets]
 * @returns {Record<string, unknown>}
 */
export function sanitizeConnectorArgsForAudit(_toolName, args, secrets = []) {
  if (!args || typeof args !== 'object') return {};
  /** @type {Record<string, unknown>} */
  const out = {};
  const priorityKeys = ['connectionId', 'id', 'actionId', 'method', 'path', 'operationName', 'enabled'];
  for (const k of priorityKeys) {
    if (args[k] !== undefined) {
      out[k] = typeof args[k] === 'string' ? redactWebhookText(args[k], secrets).slice(0, 120) : args[k];
    }
  }
  for (const [k, v] of Object.entries(args)) {
    if (k in out) continue;
    const lower = k.toLowerCase();
    if (
      lower.includes('secret') ||
      lower.includes('token') ||
      lower.includes('password') ||
      lower.includes('apikey') ||
      lower.includes('privatekey') ||
      lower.includes('serviceaccountjson') ||
      lower.includes('assertion') ||
      lower === 'webhookurl' ||
      lower === 'headers'
    ) {
      out[k] = lower === 'webhookurl' && typeof v === 'string' ? redactWebhookText(v, secrets) : '[REDACTED]';
      continue;
    }
    if (lower === 'body' || lower === 'json' || lower === 'payload' || lower === 'variables') {
      out[k] = '[BODY]';
      continue;
    }
    if (typeof v === 'string') {
      out[k] = redactWebhookText(v, secrets).slice(0, 120);
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Per-connection token-bucket rate limiter.
 */
export class TokenBucketLimiter {
  /**
   * @param {() => number} [nowFn]
   */
  constructor(nowFn = () => Date.now()) {
    this._now = nowFn;
    /** @type {Map<string, { tokens: number, lastRefillMs: number }>} */
    this._buckets = new Map();
  }

  /**
   * Attempts to consume 1 token for `connectionId`.
   *
   * @param {string} connectionId
   * @param {number} rateLimitPerMin
   * @returns {{ allowed: boolean, retryAfterMs?: number }}
   */
  consume(connectionId, rateLimitPerMin) {
    const limit = Math.max(1, Math.round(rateLimitPerMin || 60));
    const now = this._now();
    let bucket = this._buckets.get(connectionId);
    if (!bucket) {
      if (this._buckets.size >= 1000) {
        this.prune();
        if (this._buckets.size >= 1000) {
          const oldestKey = this._buckets.keys().next().value;
          if (oldestKey !== undefined) {
            this._buckets.delete(oldestKey);
          }
        }
      }
      bucket = { tokens: limit, lastRefillMs: now };
      this._buckets.set(connectionId, bucket);
    } else {
      const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
      const refill = (elapsedMs / 60_000) * limit;
      bucket.tokens = Math.min(limit, bucket.tokens + refill);
      bucket.lastRefillMs = now;
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true };
    }
    const deficit = 1 - bucket.tokens;
    const retryAfterMs = Math.ceil((deficit / limit) * 60_000);
    return { allowed: false, retryAfterMs };
  }

  /**
   * Removes the rate-limit bucket for a deleted connection.
   *
   * @param {string} connectionId
   * @returns {boolean}
   */
  delete(connectionId) {
    return this._buckets.delete(connectionId);
  }

  /**
   * Evicts buckets that have been idle long enough to have fully refilled.
   *
   * @param {number} [maxIdleMs]
   * @returns {number}
   */
  prune(maxIdleMs = 15 * 60_000) {
    const cutoff = this._now() - Math.max(60_000, maxIdleMs);
    let evicted = 0;
    for (const [id, bucket] of this._buckets) {
      if (bucket.lastRefillMs <= cutoff) {
        this._buckets.delete(id);
        evicted += 1;
      }
    }
    return evicted;
  }

  /**
   * Clears all buckets (for tests or reset).
   */
  clear() {
    this._buckets.clear();
  }
}
