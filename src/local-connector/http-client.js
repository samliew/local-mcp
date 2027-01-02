// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { LRUCache } from 'lru-cache';
import { redactInlineCredentials, scrubSecretsDeep } from '../shared/audit-log.js';
import { computeCredentialFingerprint } from '../shared/auth-cooldown.js';
import { pinnedFetch, pinnedFetchStream, validateOutboundUrl } from '../shared/ssrf-guard.js';
import { buildWebhookRequest, redactWebhookText } from '../shared/webhook-notifier.js';
import { validateConnectorHeaders } from './connection-store.js';
import { normalizeRequestPath } from './policy.js';

const RETRYABLE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_TEXT_PREVIEW_CHARS = 200_000;
const MIN_SECRET_SCRUB_LEN = 4;

const FORBIDDEN_PROJECTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PROJECTION_PATHS = 50;

/**
 * Extracts a dot-separated field path from an object safely (no prototype traversal).
 *
 * @param {unknown} source
 * @param {string[]} segments
 * @returns {unknown}
 */
function readSafePath(source, segments) {
  /** @type {unknown} */
  let cur = source;
  for (const seg of segments) {
    if (FORBIDDEN_PROJECTION_KEYS.has(seg)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = /** @type {Record<string, unknown>} */ (cur)[seg];
    }
  }
  return cur;
}

/**
 * Assigns a value into a null-prototype / plain output object at a safe dot-path.
 *
 * @param {Record<string, unknown>} target
 * @param {string[]} segments
 * @param {unknown} value
 */
function writeSafePath(target, segments, value) {
  let cur = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (FORBIDDEN_PROJECTION_KEYS.has(seg)) return;
    const existing = Object.prototype.hasOwnProperty.call(cur, seg) ? cur[seg] : undefined;
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cur[seg] = Object.create(null);
    }
    cur = /** @type {Record<string, unknown>} */ (cur[seg]);
  }
  const leaf = segments[segments.length - 1];
  if (!FORBIDDEN_PROJECTION_KEYS.has(leaf)) {
    cur[leaf] = value;
  }
}

/**
 * Converts null-prototype containers back into standard JSON-serializable plain objects.
 *
 * @param {unknown} node
 * @returns {unknown}
 */
function toPlainJson(node) {
  if (Array.isArray(node)) return node.map(toPlainJson);
  if (node && typeof node === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (node))) {
      if (FORBIDDEN_PROJECTION_KEYS.has(k)) continue;
      out[k] = toPlainJson(v);
    }
    return out;
  }
  return node;
}

/**
 * Applies a single dot-path (optionally containing `*` array wildcards such as `items.*.id`)
 * from `src` into null-prototype `target`, respecting `FORBIDDEN_PROJECTION_KEYS` and `cap`.
 *
 * @param {unknown} src
 * @param {Record<string, unknown>} target
 * @param {string[]} segments
 * @param {number | undefined} cap
 * @param {number} idx
 */
function projectWildcardPath(src, target, segments, cap, idx = 0) {
  if (src === null || src === undefined || typeof src !== 'object') return;
  const seg = segments[idx];
  if (FORBIDDEN_PROJECTION_KEYS.has(seg)) return;
  const isLeaf = idx === segments.length - 1;

  if (seg === '*') {
    if (!Array.isArray(src)) return;
    const sliced = cap !== undefined ? src.slice(0, cap) : src;
    for (let i = 0; i < sliced.length; i++) {
      const elem = sliced[i];
      if (isLeaf) {
        target[String(i)] = elem;
      } else {
        if (!Array.isArray(target)) return;
        let child = target[i];
        if (!child || typeof child !== 'object' || Array.isArray(child)) {
          child = Object.create(null);
          target[i] = child;
        }
        projectWildcardPath(elem, /** @type {Record<string, unknown>} */ (child), segments, cap, idx + 1);
      }
    }
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(src, seg)) return;
  const next = /** @type {Record<string, unknown>} */ (src)[seg];
  if (isLeaf) {
    target[seg] = Array.isArray(next) && cap !== undefined ? next.slice(0, cap) : next;
    return;
  }
  const nextSeg = segments[idx + 1];
  if (nextSeg === '*') {
    if (!Array.isArray(next)) return;
    const existing = Object.prototype.hasOwnProperty.call(target, seg) ? target[seg] : undefined;
    const arr = Array.isArray(existing) ? existing : [];
    const sliced = cap !== undefined ? next.slice(0, cap) : next;
    if (idx + 1 === segments.length - 1) {
      target[seg] = sliced;
      return;
    }
    for (let i = 0; i < sliced.length; i++) {
      let child = arr[i];
      if (!child || typeof child !== 'object' || Array.isArray(child)) {
        child = Object.create(null);
        arr[i] = child;
      }
      projectWildcardPath(sliced[i], /** @type {Record<string, unknown>} */ (child), segments, cap, idx + 2);
    }
    target[seg] = arr;
    return;
  }
  if (next === null || next === undefined || typeof next !== 'object') return;
  const existing = Object.prototype.hasOwnProperty.call(target, seg) ? target[seg] : undefined;
  const child =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? /** @type {Record<string, unknown>} */ (existing)
      : /** @type {Record<string, unknown>} */ (Object.create(null));
  projectWildcardPath(next, child, segments, cap, idx + 1);
  if (Object.keys(child).length > 0) {
    target[seg] = child;
  }
}

/**
 * Projects a scrubbed response payload down to selected dot-paths (including `*` array wildcards
 * such as `items.*.id`) and/or caps array lengths.
 * Must always run strictly AFTER `scrubSecretsDeep()`.
 *
 * @param {unknown} data
 * @param {string[]} [select]
 * @param {number} [maxItems]
 * @returns {unknown}
 */
export function projectResponse(data, select, maxItems) {
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : undefined;
  /** @type {string[][] | null} */
  let parsedPaths = null;
  if (Array.isArray(select) && select.length > 0) {
    if (select.length > MAX_PROJECTION_PATHS) {
      throw new Error(`select cannot exceed ${MAX_PROJECTION_PATHS} field paths.`);
    }
    parsedPaths = [];
    for (const raw of select) {
      const cleaned = String(raw || '').trim();
      if (!cleaned) continue;
      const segments = cleaned.split('.').filter(Boolean);
      if (segments.length === 0) continue;
      for (const seg of segments) {
        if (FORBIDDEN_PROJECTION_KEYS.has(seg)) {
          throw new Error(`Forbidden projection path segment "${seg}".`);
        }
      }
      parsedPaths.push(segments);
    }
    if (parsedPaths.length === 0) parsedPaths = null;
  }

  /** @param {unknown} item */
  const projectOne = (item) => {
    if (!parsedPaths || item === null || item === undefined || typeof item !== 'object') {
      return item;
    }
    const bag = /** @type {Record<string, unknown>} */ (Object.create(null));
    for (const segments of parsedPaths) {
      if (segments.includes('*')) {
        projectWildcardPath(item, bag, segments, cap, 0);
      } else {
        const val = readSafePath(item, segments);
        if (val !== undefined) {
          const cappedVal = Array.isArray(val) && cap !== undefined ? val.slice(0, cap) : val;
          writeSafePath(bag, segments, cappedVal);
        }
      }
    }
    return toPlainJson(bag);
  };

  if (Array.isArray(data)) {
    const sliced = cap !== undefined ? data.slice(0, cap) : data;
    return parsedPaths ? sliced.map(projectOne) : sliced;
  }

  if (data && typeof data === 'object') {
    if (parsedPaths) {
      return projectOne(data);
    }
    if (cap !== undefined) {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (data))) {
        if (FORBIDDEN_PROJECTION_KEYS.has(k)) continue;
        out[k] = Array.isArray(v) ? v.slice(0, cap) : v;
      }
      return out;
    }
  }

  return data;
}

/**
 * Builds a deduplicated list of plain and encoded secret variants (length >= 4)
 * to scrub from responses, headers, and error messages.
 *
 * @param {import('../shared/settings-store.js').ConnectorSecrets | undefined} secrets
 * @returns {string[]}
 */
export function buildSecretScrubList(secrets) {
  /** @type {Set<string>} */
  const set = new Set();
  if (!secrets || typeof secrets !== 'object') return [];
  const addVariants = (/** @type {string} */ val) => {
    if (typeof val !== 'string' || val.length < MIN_SECRET_SCRUB_LEN) return;
    set.add(val);
    try {
      const urlEnc = encodeURIComponent(val);
      if (urlEnc.length >= MIN_SECRET_SCRUB_LEN) set.add(urlEnc);
    } catch {
      // Ignore malformed lone surrogates.
    }
    const jsonEsc = JSON.stringify(val).slice(1, -1);
    if (jsonEsc.length >= MIN_SECRET_SCRUB_LEN) set.add(jsonEsc);
  };
  for (const val of Object.values(secrets)) {
    if (typeof val === 'string') addVariants(val);
  }
  if (secrets.env && typeof secrets.env === 'object') {
    for (const val of Object.values(secrets.env)) {
      if (typeof val === 'string') addVariants(val);
    }
  }
  if (secrets.username && secrets.password) {
    const b64 = Buffer.from(`${secrets.username}:${secrets.password}`, 'utf8').toString('base64');
    addVariants(b64);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

/**
 * Scrubs all plain and encoded secret values plus webhook URL tokens from a string.
 *
 * @param {string} text
 * @param {string[]} scrubList
 * @returns {string}
 */
export function scrubSecrets(text, scrubList) {
  let out = String(text ?? '');
  for (const s of scrubList) {
    if (s.length >= MIN_SECRET_SCRUB_LEN) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Checks whether `targetOrigin` is permitted for a connection with `baseOrigin`
 * and optional HTTPS-only `allowedOrigins` patterns (`https://host[:port]` or `https://*.<domain>`).
 *
 * @param {string} targetOrigin
 * @param {string} baseOrigin
 * @param {string[] | undefined} [allowedOrigins]
 * @returns {boolean}
 */
export function isOriginAllowed(targetOrigin, baseOrigin, allowedOrigins) {
  const normTarget = String(targetOrigin || '')
    .trim()
    .toLowerCase();
  const normBase = String(baseOrigin || '')
    .trim()
    .toLowerCase();
  if (!normTarget) return false;
  if (normBase && normTarget === normBase) return true;
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return false;
  let parsedTarget;
  try {
    parsedTarget = new URL(normTarget);
  } catch {
    return false;
  }
  if (parsedTarget.protocol !== 'https:') return false;
  for (const rawEntry of allowedOrigins) {
    const entry = String(rawEntry || '')
      .trim()
      .toLowerCase();
    if (!entry.startsWith('https://')) continue;
    if (entry.startsWith('https://*.')) {
      if (parsedTarget.port) continue;
      const domain = entry.slice('https://*.'.length);
      if (!domain) continue;
      const host = parsedTarget.hostname.toLowerCase();
      if (host.length > domain.length + 1 && host.endsWith(`.${domain}`)) {
        return true;
      }
    } else if (parsedTarget.origin.toLowerCase() === entry) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves `baseUrl` + `rawPath` + optional query params and enforces exact origin matching.
 *
 * @param {string} baseUrl
 * @param {string} rawPath
 * @param {Record<string, string | number | boolean> | undefined} [query]
 * @param {{ allowedOrigins?: string[] }} [opts]
 * @returns {URL}
 */
export function resolveConnectionUrl(baseUrl, rawPath, query, opts) {
  const base = new URL(baseUrl);
  const rawStr = String(rawPath || '').trim();
  const allowedOrigins = opts?.allowedOrigins;

  /** @type {URL} */
  let target;
  if (/^https?:\/\//i.test(rawStr)) {
    let abs;
    try {
      abs = new URL(rawStr);
    } catch {
      throw new Error('Invalid absolute request URL.');
    }
    if (abs.username || abs.password) {
      throw new Error('Request URL must not contain embedded credentials.');
    }
    if (!isOriginAllowed(abs.origin, base.origin, allowedOrigins)) {
      throw new Error(`Request origin "${abs.origin}" is not allowed for this connection.`);
    }
    const normalizedPath = normalizeRequestPath(`${abs.pathname}${abs.search}`);
    target = new URL(abs.origin);
    target.pathname = normalizedPath;
    for (const [k, v] of abs.searchParams.entries()) {
      target.searchParams.append(k, v);
    }
  } else {
    const qIdx = rawStr.indexOf('?');
    const rawQueryFromPath = qIdx !== -1 ? rawStr.slice(qIdx + 1).split('#')[0] : '';
    const normalizedPath = normalizeRequestPath(rawStr);

    const basePathClean = base.pathname.replace(/\/+$/, '');
    const joinedPath = normalizedPath === '/' ? basePathClean || '/' : `${basePathClean}${normalizedPath}`;
    target = new URL(base.origin);
    target.pathname = joinedPath;

    if (rawQueryFromPath) {
      const pathParams = new URLSearchParams(rawQueryFromPath);
      for (const [k, v] of pathParams.entries()) {
        target.searchParams.append(k, v);
      }
    }
    if (target.origin !== base.origin) {
      throw new Error('Resolved request URL escaped the connection origin.');
    }
  }

  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      target.searchParams.set(k, String(v));
    }
  }
  return target;
}

/**
 * Waits for `ms` milliseconds, aborting early if `signal` fires.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepWithSignal(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('Request cancelled.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Request cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Parses `Retry-After` header (delta-seconds or HTTP-date) into milliseconds with ±25% jitter,
 * capped at `maxCapMs` (default 30,000 ms).
 *
 * @param {string | undefined} rawHeader
 * @param {number} attempt
 * @param {number} [maxCapMs]
 * @param {() => number} [randomFn]
 * @returns {number}
 */
export function computeRetryDelayMs(rawHeader, attempt, maxCapMs = MAX_RETRY_DELAY_MS, randomFn = Math.random) {
  const cap = Number.isFinite(maxCapMs) && maxCapMs > 0 ? Math.floor(maxCapMs) : MAX_RETRY_DELAY_MS;
  /** @type {number | null} */
  let baseMs = null;
  if (rawHeader && typeof rawHeader === 'string' && rawHeader.trim()) {
    const trimmed = rawHeader.trim();
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      baseMs = Math.round(secs * 1000);
    } else {
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs)) {
        baseMs = Math.max(0, dateMs - Date.now());
      }
    }
  }
  if (baseMs === null) {
    baseMs = 250 * 2 ** Math.max(0, attempt);
  }
  if (baseMs <= 0) return 0;
  const jitterFactor = 0.75 + Math.min(1, Math.max(0, randomFn())) * 0.5;
  return Math.min(cap, Math.max(0, Math.round(baseMs * jitterFactor)));
}

/**
 * Per-connection circuit breaker (`closed` -> `open` -> `half_open`, `halfOpenMaxProbes = 1`).
 */
export class CircuitBreaker {
  /**
   * @param {() => number} [nowFn]
   */
  constructor(nowFn = () => Date.now()) {
    this._now = nowFn;
    /** @type {Map<string, { state: 'closed' | 'open' | 'half_open', failures: number, openedAt: number, nextAttemptAt: number, halfOpenInFlight: number, lastError: string | null }>} */
    this._states = new Map();
  }

  /**
   * Throws an Error with `code: 'CIRCUIT_OPEN'` and `retryAfterMs` when the circuit is open
   * or a half-open probe is already in flight.
   *
   * @param {string} connectionId
   * @param {{ enabled?: boolean, failureThreshold?: number, openDurationMs?: number } | undefined} [cfg]
   * @returns {boolean} True if this call acquired a `half_open` probe slot that must be settled or released.
   */
  assertAllowed(connectionId, cfg) {
    if (cfg?.enabled === false) return false;
    const entry = this._states.get(connectionId);
    if (!entry || entry.state === 'closed') return false;
    const now = this._now();
    if (entry.state === 'open') {
      if (now < entry.nextAttemptAt) {
        const retryAfterMs = Math.max(1, entry.nextAttemptAt - now);
        /** @type {Error & { code?: string, retryAfterMs?: number }} */
        const err = new Error(
          `Circuit breaker is OPEN for connection "${connectionId}". Retry after ${Math.ceil(retryAfterMs / 1000)}s.`
        );
        err.code = 'CIRCUIT_OPEN';
        err.retryAfterMs = retryAfterMs;
        throw err;
      }
      entry.state = 'half_open';
      entry.halfOpenInFlight = 1;
      return true;
    }
    // half_open: allow at most 1 concurrent probe
    if (entry.halfOpenInFlight >= 1) {
      /** @type {Error & { code?: string, retryAfterMs?: number }} */
      const err = new Error(`Circuit breaker for connection "${connectionId}" is probing (HALF-OPEN).`);
      err.code = 'CIRCUIT_OPEN';
      err.retryAfterMs = 1_000;
      throw err;
    }
    entry.halfOpenInFlight += 1;
    return true;
  }

  /**
   * Releases an unsettled `half_open` probe slot (e.g. on abort or before an OAuth 401 retry).
   *
   * @param {string} connectionId
   */
  releaseProbe(connectionId) {
    const entry = this._states.get(connectionId);
    if (!entry || entry.state !== 'half_open') return;
    entry.halfOpenInFlight = Math.max(0, entry.halfOpenInFlight - 1);
  }

  /**
   * Records a successful (or non-terminal client error) upstream response, closing the circuit.
   *
   * @param {string} connectionId
   */
  recordSuccess(connectionId) {
    this._states.delete(connectionId);
  }

  /**
   * Records a terminal upstream failure (`5xx`, `429`, network/timeout error).
   *
   * @param {string} connectionId
   * @param {{ enabled?: boolean, failureThreshold?: number, openDurationMs?: number } | undefined} [cfg]
   * @param {string} [reason]
   */
  recordFailure(connectionId, cfg, reason = 'Upstream error') {
    if (cfg?.enabled === false) return;
    const threshold =
      typeof cfg?.failureThreshold === 'number' && Number.isFinite(cfg.failureThreshold) && cfg.failureThreshold >= 1
        ? Math.floor(cfg.failureThreshold)
        : 5;
    const openDurationMs =
      typeof cfg?.openDurationMs === 'number' && Number.isFinite(cfg.openDurationMs) && cfg.openDurationMs >= 1000
        ? Math.floor(cfg.openDurationMs)
        : 30_000;
    const now = this._now();
    const prev = this._states.get(connectionId) ?? {
      state: /** @type {'closed' | 'open' | 'half_open'} */ ('closed'),
      failures: 0,
      openedAt: 0,
      nextAttemptAt: 0,
      halfOpenInFlight: 0,
      lastError: null,
    };
    const wasHalfOpen = prev.state === 'half_open';
    prev.failures += 1;
    prev.lastError = reason;
    if (wasHalfOpen || prev.failures >= threshold) {
      prev.state = 'open';
      prev.openedAt = now;
      prev.nextAttemptAt = now + openDurationMs;
      prev.halfOpenInFlight = 0;
    }
    this._states.set(connectionId, prev);
  }

  /**
   * Returns a public snapshot of the circuit state for `connectionId`.
   *
   * @param {string} connectionId
   * @returns {{ state: 'closed' | 'open' | 'half_open', failures: number, openedAt: number, nextAttemptAt: number, retryAfterMs: number, lastError: string | null }}
   */
  getState(connectionId) {
    const entry = this._states.get(connectionId);
    if (!entry) {
      return { state: 'closed', failures: 0, openedAt: 0, nextAttemptAt: 0, retryAfterMs: 0, lastError: null };
    }
    const now = this._now();
    const retryAfterMs = entry.state === 'open' ? Math.max(0, entry.nextAttemptAt - now) : 0;
    const effectiveState = entry.state === 'open' && now >= entry.nextAttemptAt ? 'half_open' : entry.state;
    return {
      state: effectiveState,
      failures: entry.failures,
      openedAt: entry.openedAt,
      nextAttemptAt: entry.nextAttemptAt,
      retryAfterMs,
      lastError: entry.lastError,
    };
  }

  /**
   * Resets circuit state for one connection or all connections.
   *
   * @param {string} [connectionId]
   */
  reset(connectionId) {
    if (connectionId) {
      this._states.delete(connectionId);
    } else {
      this._states.clear();
    }
  }
}

/**
 * Parses `Cache-Control` directives into a lowercase map.
 *
 * @param {string | undefined} raw
 * @returns {Map<string, string | true>}
 */
function parseCacheControl(raw) {
  /** @type {Map<string, string | true>} */
  const map = new Map();
  if (!raw || typeof raw !== 'string') return map;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) {
      map.set(trimmed.toLowerCase(), true);
    } else {
      const k = trimmed.slice(0, eq).trim().toLowerCase();
      const v = trimmed
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, '');
      map.set(k, v);
    }
  }
  return map;
}

/**
 * Outbound HTTP client for Local Connector connections.
 */
export class ConnectorHttpClient {
  /**
   * @param {{
   *   connectionStore: import('./connection-store.js').ConnectionStore,
   *   oauthManager: import('./oauth.js').ConnectorOAuthManager,
   *   getBlockedLocalPorts?: () => Set<number>,
   *   fetchFn?: typeof pinnedFetch,
   *   fetchStreamFn?: typeof pinnedFetchStream,
   *   lookupFn?: import('node:dns/promises').lookup,
   *   sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>,
   *   onBytesIn?: (bytes: number) => void,
   *   authCooldown?: import('../shared/auth-cooldown.js').AuthCooldownTracker | null,
   * }} options
   */
  constructor(options) {
    this._store = options.connectionStore;
    this._oauth = options.oauthManager;
    this._getBlockedLocalPorts = options.getBlockedLocalPorts;
    this._fetchFn = options.fetchFn ?? pinnedFetch;
    this._fetchStreamFn = options.fetchStreamFn ?? pinnedFetchStream;
    this._lookupFn = options.lookupFn;
    this._sleepFn = options.sleepFn ?? sleepWithSignal;
    this._onBytesIn = options.onBytesIn ?? (() => {});
    this._authCooldown = options.authCooldown ?? null;
    /** @type {Map<string, { fp: string, list: string[] }>} */
    this._scrubListCache = new Map();
    /** @type {Map<string, { maxEntries: number, lru: LRUCache<string, any> }>} */
    this._httpCaches = new Map();
    this._circuitBreaker = new CircuitBreaker();
  }

  /**
   * Clears cached HTTP GET/HEAD responses for one connection or all connections.
   *
   * @param {string} [connectionId]
   */
  clearCache(connectionId) {
    if (connectionId) {
      this._httpCaches.delete(connectionId);
    } else {
      this._httpCaches.clear();
    }
  }

  /**
   * Invalidates cached secret scrub lists for one connection or all connections.
   *
   * @param {string} [connectionId]
   */
  invalidateScrubList(connectionId) {
    if (connectionId) {
      this._scrubListCache.delete(connectionId);
    } else {
      this._scrubListCache.clear();
    }
  }

  /**
   * Returns current circuit breaker state for a connection.
   *
   * @param {string} connectionId
   */
  getCircuitState(connectionId) {
    return this._circuitBreaker.getState(connectionId);
  }

  /**
   * Resets circuit breaker state for one connection or all connections.
   *
   * @param {string} [connectionId]
   */
  resetCircuit(connectionId) {
    this._circuitBreaker.reset(connectionId);
  }

  /**
   * Returns or creates the per-connection `LRUCache` for conditional GET caching.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {LRUCache<string, any>}
   */
  _getConnectionCache(conn) {
    const maxEntries = Math.min(500, Math.max(10, Math.floor(conn.httpCache?.maxEntries ?? 100)));
    const existing = this._httpCaches.get(conn.id);
    if (existing && existing.maxEntries === maxEntries) {
      return existing.lru;
    }
    const lru = /** @type {LRUCache<string, any>} */ (new LRUCache({ max: maxEntries }));
    this._httpCaches.set(conn.id, { maxEntries, lru });
    return lru;
  }

  /**
   * Builds an OAuth-aware cache key for GET/HEAD requests.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @param {string} method
   * @param {URL} targetUrl
   * @param {Record<string, string>} mergedHeaders
   * @returns {string}
   */
  _buildCacheKey(conn, method, targetUrl, mergedHeaders) {
    const sortedQuery = [...targetUrl.searchParams.entries()]
      .sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const acceptKey = Object.keys(mergedHeaders).find((k) => k.toLowerCase() === 'accept');
    const acceptVal = acceptKey ? String(mergedHeaders[acceptKey] ?? '') : '';
    const authHeaderKey = Object.keys(mergedHeaders).find((k) => k.toLowerCase() === 'authorization');
    const authHeaderVal = authHeaderKey ? String(mergedHeaders[authHeaderKey] ?? '') : '';
    const s = conn.secrets ?? {};
    const credHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify([
          conn.auth?.type ?? 'none',
          s.apiKey ?? '',
          conn.auth?.type === 'oauth2' ? '' : (s.accessToken ?? ''),
          s.username ?? '',
          s.password ?? '',
          authHeaderVal,
        ])
      )
      .digest('hex')
      .slice(0, 24);
    return `${method}|${targetUrl.origin}${targetUrl.pathname}|${sortedQuery}|${acceptVal}|${credHash}`;
  }

  /**
   * Returns a memoised secret scrub list keyed by `(connectionId, secretsFingerprint)`.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {string[]}
   */
  _getScrubList(conn) {
    const s = conn.secrets;
    if (!s || typeof s !== 'object') return [];
    const parts = [];
    for (const [k, v] of Object.entries(s)) {
      if (typeof v === 'string') {
        parts.push(`${k}=${v}`);
      } else if (k === 'env' && v && typeof v === 'object') {
        for (const [ek, ev] of Object.entries(v)) {
          if (typeof ev === 'string') parts.push(`env.${ek}=${ev}`);
        }
      }
    }
    if (parts.length === 0) return [];
    const fp = computeCredentialFingerprint(parts);
    const cached = this._scrubListCache.get(conn.id);
    if (cached && cached.fp === fp) {
      return cached.list;
    }
    const list = buildSecretScrubList(s);
    if (this._scrubListCache.size >= 128) {
      const oldest = this._scrubListCache.keys().next().value;
      if (oldest !== undefined) this._scrubListCache.delete(oldest);
    }
    this._scrubListCache.set(conn.id, { fp, list });
    return list;
  }

  /**
   * Computes a static-credential fingerprint for failed-auth cooldown tracking.
   * Returns null for `none` and `oauth2` connections (OAuth handles refresh).
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {string | null}
   */
  _staticAuthFingerprint(conn) {
    const authType = conn.auth?.type;
    if (authType !== 'apiKey' && authType !== 'bearer' && authType !== 'basic') return null;
    const s = conn.secrets ?? {};
    return computeCredentialFingerprint([authType, s.apiKey, s.accessToken, s.username, s.password]);
  }

  /**
   * Executes an HTTP request against a configured connection.
   *
   * @param {{
   *   conn: import('../shared/settings-store.js').ConnectorConnection,
   *   method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS',
   *   path?: string,
   *   query?: Record<string, string | number | boolean>,
   *   headers?: Record<string, string>,
   *   body?: string | Buffer,
   *   json?: unknown,
   *   contentType?: string,
   *   maxBytes?: number,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   *   bypassCache?: boolean,
   *   idempotencyKey?: string,
   *   select?: string[],
   *   maxItems?: number,
   *   _retried?: boolean,
   * }} req
   * @returns {Promise<{
   *   status: number,
   *   ok: boolean,
   *   headers: Record<string, string>,
   *   contentType: string,
   *   body: unknown,
   *   truncated: boolean,
   *   bytes: number,
   *   durationMs: number,
   *   cache?: 'HIT' | 'REVALIDATED' | 'MISS' | 'BYPASS',
   * }>}
   */
  async executeRequest(req) {
    const startedAt = Date.now();
    const conn = typeof this._store.resolveEffective === 'function' ? this._store.resolveEffective(req.conn) : req.conn;
    const authFp = this._staticAuthFingerprint(conn);
    if (this._authCooldown && authFp) {
      this._authCooldown.assertNotBlocked('connector', conn.id, authFp, conn.name || conn.id);
    }
    const settings = this._store.getSettings();
    const scrubList = this._getScrubList(conn);
    const method = /** @type {'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'} */ (
      String(req.method || 'GET')
        .trim()
        .toUpperCase()
    );

    try {
      const targetUrl = resolveConnectionUrl(conn.baseUrl, req.path ?? '/', req.query, {
        allowedOrigins: conn.allowedOrigins,
      });
      const callerHeaders = req.headers ? validateConnectorHeaders(req.headers, 'request headers') : {};
      /** @type {Record<string, string>} */
      const mergedHeaders = {
        'user-agent': 'local-mcp-connector/1.0',
        ...(conn.defaultHeaders ?? {}),
        ...callerHeaders,
      };

      // Inject auth
      const injectedAuthHeaders = await this._injectAuth(conn, targetUrl, mergedHeaders, scrubList);
      const hasQueryApiKey = conn.auth.type === 'apiKey' && (conn.auth.apiKey?.in ?? 'header') === 'query';

      // Optional Idempotency-Key for safe POST/PATCH retries
      let effectiveIdempotencyKey = '';
      if (method === 'POST' || method === 'PATCH') {
        const headerName = conn.idempotency?.headerName || 'Idempotency-Key';
        const existingIdemHeader = Object.keys(mergedHeaders).find((k) => k.toLowerCase() === headerName.toLowerCase());
        if (typeof req.idempotencyKey === 'string' && req.idempotencyKey.trim()) {
          effectiveIdempotencyKey = req.idempotencyKey.trim();
          mergedHeaders[headerName] = effectiveIdempotencyKey;
        } else if (existingIdemHeader && mergedHeaders[existingIdemHeader]) {
          effectiveIdempotencyKey = String(mergedHeaders[existingIdemHeader]).trim();
        } else if (conn.idempotency?.autoHeader) {
          effectiveIdempotencyKey = crypto.randomUUID();
          mergedHeaders[headerName] = effectiveIdempotencyKey;
        }
      }

      // Conditional HTTP GET/HEAD cache check (opt-in)
      const reqCcHeaderKey = Object.keys(mergedHeaders).find((k) => k.toLowerCase() === 'cache-control');
      const reqCacheControl = reqCcHeaderKey ? parseCacheControl(mergedHeaders[reqCcHeaderKey]) : null;
      const cacheEligible =
        Boolean(conn.httpCache?.enabled) &&
        (method === 'GET' || method === 'HEAD') &&
        !req.bypassCache &&
        !reqCacheControl?.has('no-store');
      /** @type {LRUCache<string, any> | null} */
      const connCache = cacheEligible ? this._getConnectionCache(conn) : null;
      const cacheKey = cacheEligible ? this._buildCacheKey(conn, method, targetUrl, mergedHeaders) : '';
      const cachedEntry = connCache && cacheKey ? connCache.get(cacheKey) : undefined;
      if (cachedEntry && Date.now() < cachedEntry.freshUntil) {
        const hitBody =
          (Array.isArray(req.select) && req.select.length > 0) || typeof req.maxItems === 'number'
            ? projectResponse(cachedEntry.response.body, req.select, req.maxItems)
            : cachedEntry.response.body;
        return {
          ...cachedEntry.response,
          body: hitBody,
          durationMs: Date.now() - startedAt,
          cache: 'HIT',
        };
      }
      if (cachedEntry) {
        if (cachedEntry.etag) mergedHeaders['if-none-match'] = cachedEntry.etag;
        if (cachedEntry.lastModified) mergedHeaders['if-modified-since'] = cachedEntry.lastModified;
      }

      // Fail-fast circuit breaker check before hitting upstream
      let acquiredHalfOpenProbe = this._circuitBreaker.assertAllowed(conn.id, conn.circuitBreaker);
      const allowPrivate = conn.allowPrivate === true;
      const baseOrigin = conn.baseUrl ? new URL(conn.baseUrl).origin : targetUrl.origin;

      /** @type {string | Buffer | undefined} */
      let outboundBody;
      if (req.json !== undefined) {
        outboundBody = JSON.stringify(req.json);
        if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
          mergedHeaders['content-type'] = 'application/json';
        }
      } else if (req.body !== undefined) {
        outboundBody = req.body;
        if (req.contentType && !Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
          mergedHeaders['content-type'] = req.contentType;
        }
      }

      const defaultMaxBytes = settings.maxResponseBytes ?? 1_048_576;
      const defaultTimeoutMs = settings.timeoutMs ?? 30_000;
      const maxBytes =
        typeof req.maxBytes === 'number' && Number.isFinite(req.maxBytes) && req.maxBytes > 0
          ? Math.min(Math.floor(req.maxBytes), defaultMaxBytes)
          : defaultMaxBytes;
      const timeoutMs =
        typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
          ? Math.min(Math.floor(req.timeoutMs), defaultTimeoutMs)
          : defaultTimeoutMs;

      /** @type {Awaited<ReturnType<typeof pinnedFetch>>} */
      let res;
      const deadline = startedAt + timeoutMs;
      const canRetry =
        RETRYABLE_METHODS.has(method) ||
        ((method === 'POST' || method === 'PATCH') && Boolean(effectiveIdempotencyKey));
      const stripHeadersSet = new Set([
        'authorization',
        'cookie',
        'proxy-authorization',
        'x-api-key',
        'x-auth-token',
        'api-key',
        'private-token',
        ...injectedAuthHeaders.map((h) => h.toLowerCase()),
      ]);
      const MAX_REDIRECTS = 3;
      let currentUrl = targetUrl;
      let currentMethod = method;
      const currentHeaders = { ...mergedHeaders };
      let currentBody = outboundBody;
      let redirectHop = 0;
      try {
        for (let attempt = 0; ; attempt++) {
          const remainingMs = Math.max(100, deadline - Date.now());
          try {
            res = await this._fetchFn(currentUrl.toString(), {
              method: currentMethod,
              headers: currentHeaders,
              ...(currentBody !== undefined ? { body: currentBody } : {}),
              maxBytes,
              timeoutMs: remainingMs,
              signal: req.signal,
              maxRedirects: 0,
              allowPrivate,
              blockedLocalPorts: this._getBlockedLocalPorts,
              blockMetadataIps: true,
              stripAuthHeaders: Array.from(
                new Set(['x-api-key', 'x-auth-token', 'api-key', 'private-token', ...injectedAuthHeaders])
              ),
            });
          } catch (fetchErr) {
            if (canRetry && attempt < MAX_RETRIES && !req.signal?.aborted) {
              const budgetLeft = deadline - Date.now() - 100;
              const delayMs = computeRetryDelayMs(undefined, attempt);
              if (budgetLeft > 0 && delayMs <= budgetLeft) {
                await this._sleepFn(delayMs, req.signal);
                continue;
              }
            }
            throw fetchErr;
          }

          // Explicitly validate redirect targets against isOriginAllowed() before following
          if (
            !hasQueryApiKey &&
            (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308)
          ) {
            const loc = res.headers?.location || res.headers?.Location;
            if (loc) {
              if (redirectHop >= MAX_REDIRECTS) {
                throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
              }
              const nextUrl = new URL(String(loc), currentUrl);
              if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
                throw new Error(`Blocked redirect to disallowed protocol "${nextUrl.protocol}".`);
              }
              if (nextUrl.username || nextUrl.password) {
                throw new Error('Blocked redirect containing embedded credentials.');
              }
              if (!isOriginAllowed(nextUrl.origin, baseOrigin, conn.allowedOrigins)) {
                throw new Error(`Blocked cross-origin redirect to disallowed origin "${nextUrl.origin}".`);
              }
              const crossOrigin = nextUrl.origin !== currentUrl.origin;
              if (
                crossOrigin &&
                (res.status === 307 || res.status === 308) &&
                currentMethod !== 'GET' &&
                currentMethod !== 'HEAD'
              ) {
                throw new Error('Blocked cross-origin 307/308 redirect for non-GET/HEAD request.');
              }
              if (crossOrigin) {
                for (const hk of Object.keys(currentHeaders)) {
                  if (stripHeadersSet.has(hk.toLowerCase())) delete currentHeaders[hk];
                }
              }
              if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
                currentMethod = 'GET';
                currentBody = undefined;
                for (const hk of Object.keys(currentHeaders)) {
                  const lower = hk.toLowerCase();
                  if (lower === 'content-type' || lower === 'content-length') delete currentHeaders[hk];
                }
              }
              currentUrl = nextUrl;
              redirectHop += 1;
              attempt = -1;
              continue;
            }
          }

          if (canRetry && RETRYABLE_STATUSES.has(res.status) && attempt < MAX_RETRIES) {
            const budgetLeft = deadline - Date.now() - 100;
            const delayMs = computeRetryDelayMs(res.headers?.['retry-after'], attempt);
            if (budgetLeft <= 0 || delayMs > budgetLeft) break;
            await this._sleepFn(delayMs, req.signal);
            continue;
          }
          break;
        }

        // 401 -> single OAuth refresh & retry
        if (res.status === 401 && conn.auth.type === 'oauth2' && !req._retried) {
          if (acquiredHalfOpenProbe) {
            this._circuitBreaker.releaseProbe(conn.id);
            acquiredHalfOpenProbe = false;
          }
          await this._oauth.forceRefresh(conn);
          const refreshed = this._store.get(conn.id) ?? conn;
          const remainingForRetry = Math.max(500, deadline - Date.now());
          return await this.executeRequest({ ...req, conn: refreshed, timeoutMs: remainingForRetry, _retried: true });
        }
      } finally {
        if (acquiredHalfOpenProbe) {
          this._circuitBreaker.releaseProbe(conn.id);
        }
      }
      if (res.status === 401 && this._authCooldown && authFp) {
        this._authCooldown.recordAuthFailure('connector', conn.id, authFp, 'HTTP 401 Unauthorized');
      }

      // Handle 304 Not Modified revalidation
      if (res.status === 304 && cachedEntry && connCache && cacheKey) {
        this._circuitBreaker.recordSuccess(conn.id);
        const respectCC = conn.httpCache?.respectCacheControl !== false;
        const cc304 = parseCacheControl(res.headers?.['cache-control']);
        let ttlMs = Math.min(3_600_000, Math.max(1_000, Math.floor(conn.httpCache?.ttlMs ?? 60_000)));
        if (respectCC && cc304.has('max-age')) {
          const ma = Number(cc304.get('max-age'));
          if (Number.isFinite(ma) && ma >= 0) {
            ttlMs = Math.min(3_600_000, Math.round(ma * 1000));
          }
        }
        const nextEtag = res.headers?.etag || cachedEntry.etag;
        const nextLastMod = res.headers?.['last-modified'] || cachedEntry.lastModified;
        connCache.set(cacheKey, {
          ...cachedEntry,
          etag: nextEtag,
          lastModified: nextLastMod,
          freshUntil: Date.now() + ttlMs,
        });
        this._store.recordHealth(conn.id, { lastUsedAt: new Date().toISOString(), lastError: null });
        const revalBody =
          (Array.isArray(req.select) && req.select.length > 0) || typeof req.maxItems === 'number'
            ? projectResponse(cachedEntry.response.body, req.select, req.maxItems)
            : cachedEntry.response.body;
        return {
          ...cachedEntry.response,
          body: revalBody,
          durationMs: Date.now() - startedAt,
          cache: 'REVALIDATED',
        };
      }

      // Circuit breaker accounting: terminal 5xx / 429 count as failures; 2xx / 3xx / 4xx (other than 429) close circuit
      if (res.status >= 500 || res.status === 429) {
        this._circuitBreaker.recordFailure(conn.id, conn.circuitBreaker, `HTTP ${res.status}`);
      } else {
        this._circuitBreaker.recordSuccess(conn.id);
      }

      const shaped = this._shapeResponse(res, scrubList, Date.now() - startedAt);
      this._onBytesIn(shaped.bytes);
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: shaped.ok ? null : `HTTP ${shaped.status}`,
      });

      // Store scrubbed response in HTTP cache if eligible
      if (connCache && cacheKey && (shaped.status === 200 || shaped.status === 203 || shaped.status === 204)) {
        const respectCC = conn.httpCache?.respectCacheControl !== false;
        const cc = parseCacheControl(shaped.headers['cache-control']);
        const vary = String(shaped.headers.vary ?? '').trim();
        const maxEntryBytes = Math.min(
          2_097_152,
          Math.max(1_024, Math.floor(conn.httpCache?.maxEntryBytes ?? 262_144))
        );
        const skipCache =
          (respectCC && (cc.has('no-store') || cc.has('private'))) || vary === '*' || shaped.bytes > maxEntryBytes;
        if (!skipCache) {
          let ttlMs = Math.min(3_600_000, Math.max(1_000, Math.floor(conn.httpCache?.ttlMs ?? 60_000)));
          if (respectCC && cc.has('max-age')) {
            const ma = Number(cc.get('max-age'));
            if (Number.isFinite(ma) && ma >= 0) {
              ttlMs = Math.min(3_600_000, Math.round(ma * 1000));
            }
          }
          connCache.set(cacheKey, {
            response: shaped,
            etag: shaped.headers.etag || '',
            lastModified: shaped.headers['last-modified'] || '',
            freshUntil: Date.now() + ttlMs,
          });
        }
      }

      const projectedBody =
        (Array.isArray(req.select) && req.select.length > 0) || typeof req.maxItems === 'number'
          ? projectResponse(shaped.body, req.select, req.maxItems)
          : shaped.body;

      return {
        ...shaped,
        body: projectedBody,
        cache: cacheEligible ? 'MISS' : 'BYPASS',
      };
    } catch (err) {
      const isCircuitOpen = Boolean(err && typeof err === 'object' && /** @type {any} */ (err).code === 'CIRCUIT_OPEN');
      const safeMsg = redactInlineCredentials(
        scrubSecrets(err instanceof Error ? err.message : String(err), scrubList)
      );
      if (!isCircuitOpen && !req.signal?.aborted) {
        this._circuitBreaker.recordFailure(conn.id, conn.circuitBreaker, safeMsg);
      }
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: safeMsg,
      });
      /** @type {Error & { code?: string, retryAfterMs?: number }} */
      const outErr = new Error(safeMsg);
      if (isCircuitOpen) {
        outErr.code = 'CIRCUIT_OPEN';
        outErr.retryAfterMs = /** @type {any} */ (err).retryAfterMs;
      }
      throw outErr;
    }
  }

  /**
   * Sends a webhook request (raw JSON by default, or `template: true` reusing `buildWebhookRequest()`).
   *
   * @param {{
   *   conn: import('../shared/settings-store.js').ConnectorConnection,
   *   payload?: unknown,
   *   template?: boolean,
   *   title?: string,
   *   message?: string,
   *   event?: 'approval_requested' | 'tunnel_failed' | 'job_completed' | 'test',
   *   signal?: AbortSignal,
   * }} req
   * @returns {Promise<{ status: number, ok: boolean, headers: Record<string, string>, contentType: string, body: unknown, truncated: boolean, bytes: number, durationMs: number }>}
   */
  async executeWebhookSend(req) {
    const startedAt = Date.now();
    const conn = typeof this._store.resolveEffective === 'function' ? this._store.resolveEffective(req.conn) : req.conn;
    const settings = this._store.getSettings();
    const scrubList = this._getScrubList(conn);
    const webhookUrl = String(conn.secrets?.webhookUrl || conn.baseUrl || '').trim();
    if (!webhookUrl) {
      throw new Error(`Webhook connection "${conn.id}" has no webhookUrl configured.`);
    }

    try {
      const allowPrivate = conn.allowPrivate === true;
      // Explicit pre-send guard check on webhook URL
      const preCheck = await validateOutboundUrl(webhookUrl, {
        allowPrivate,
        blockedLocalPorts: this._getBlockedLocalPorts,
        blockMetadataIps: true,
        ...(this._lookupFn ? { lookupFn: this._lookupFn } : {}),
      });
      if (!preCheck.ok) {
        throw new Error(preCheck.reason);
      }

      /** @type {string} */
      let targetUrl = webhookUrl;
      /** @type {Record<string, string>} */
      let headers = { 'content-type': 'application/json', ...(conn.defaultHeaders ?? {}) };
      /** @type {string} */
      let body;

      if (req.template) {
        const built = buildWebhookRequest(
          {
            id: conn.id,
            type: conn.webhookTemplateType ?? 'generic',
            url: webhookUrl,
            secret: conn.secrets?.webhookSecret || conn.secrets?.apiKey,
            chatId: conn.secrets?.chatId,
            enabled: conn.enabled,
          },
          {
            event: req.event ?? 'job_completed',
            title: req.title || conn.name,
            message: req.message || (typeof req.payload === 'string' ? req.payload : JSON.stringify(req.payload ?? {})),
          }
        );
        targetUrl = built.url;
        headers = { ...(conn.defaultHeaders ?? {}), ...built.headers };
        body = built.body;
      } else {
        body = typeof req.payload === 'string' ? req.payload : JSON.stringify(req.payload ?? {});
      }

      const res = await this._fetchFn(targetUrl, {
        method: 'POST',
        headers,
        body,
        maxBytes: settings.maxResponseBytes ?? 1_048_576,
        timeoutMs: settings.timeoutMs ?? 30_000,
        maxRedirects: 0,
        signal: req.signal,
        allowPrivate,
        blockedLocalPorts: this._getBlockedLocalPorts,
        blockMetadataIps: true,
        ...(this._lookupFn ? { lookupFn: this._lookupFn } : {}),
      });

      const shaped = this._shapeResponse(res, scrubList, Date.now() - startedAt);
      this._onBytesIn(shaped.bytes);
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: shaped.ok ? null : `HTTP ${shaped.status}`,
      });
      return shaped;
    } catch (err) {
      const safeMsg = redactInlineCredentials(
        redactWebhookText(scrubSecrets(err instanceof Error ? err.message : String(err), scrubList))
      );
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: safeMsg,
      });
      throw new Error(safeMsg);
    }
  }

  /**
   * Streams a local file from a verified mount path to an outbound connection endpoint
   * as either `multipart/form-data` or raw `binary` with exact `Content-Length` and single `401` OAuth retry.
   *
   * @param {{
   *   conn: import('../shared/settings-store.js').ConnectorConnection,
   *   method?: 'POST' | 'PUT' | 'PATCH',
   *   path: string,
   *   query?: Record<string, string | number | boolean>,
   *   headers?: Record<string, string>,
   *   canonicalPath: string,
   *   filename?: string,
   *   mode?: 'multipart' | 'binary',
   *   fieldName?: string,
   *   contentType?: string,
   *   extraFields?: Record<string, string>,
   *   maxUploadBytes?: number,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   *   _retried?: boolean,
   * }} req
   * @returns {Promise<any>}
   */
  async executeUploadStream(req) {
    const startedAt = Date.now();
    const conn = typeof this._store.resolveEffective === 'function' ? this._store.resolveEffective(req.conn) : req.conn;
    const authFp = this._staticAuthFingerprint(conn);
    if (this._authCooldown && authFp) {
      this._authCooldown.assertNotBlocked('connector', conn.id, authFp, conn.name || conn.id);
    }
    const settings = this._store.getSettings();
    const scrubList = this._getScrubList(conn);
    const method = /** @type {'POST' | 'PUT' | 'PATCH'} */ (
      String(req.method || 'POST')
        .trim()
        .toUpperCase()
    );
    const mode = req.mode === 'binary' ? 'binary' : 'multipart';
    const maxUploadBytes =
      typeof req.maxUploadBytes === 'number' && Number.isFinite(req.maxUploadBytes) && req.maxUploadBytes > 0
        ? Math.floor(req.maxUploadBytes)
        : 50 * 1024 * 1024;
    const timeoutMs =
      typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
        ? Math.floor(req.timeoutMs)
        : Math.max(settings.timeoutMs ?? 30_000, 120_000);

    /** @type {import('node:fs/promises').FileHandle | null} */
    let uploadFh = null;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      uploadFh = await fsp.open(req.canonicalPath, openFlags);
      const stat = await uploadFh.stat();
      if (!stat.isFile()) {
        throw new Error('Upload source must be a regular file.');
      }
      if (stat.size > maxUploadBytes) {
        throw new Error(`File size (${stat.size} bytes) exceeds maxUploadBytes limit (${maxUploadBytes} bytes).`);
      }

      const targetUrl = resolveConnectionUrl(conn.baseUrl, req.path, req.query, {
        allowedOrigins: conn.allowedOrigins,
      });
      const callerHeaders = req.headers ? validateConnectorHeaders(req.headers, 'upload headers') : {};
      /** @type {Record<string, string>} */
      const mergedHeaders = {
        'user-agent': 'local-mcp-connector/1.0',
        ...(conn.defaultHeaders ?? {}),
        ...callerHeaders,
      };
      const injectedAuthHeaders = await this._injectAuth(conn, targetUrl, mergedHeaders, scrubList);
      let acquiredHalfOpenProbe = this._circuitBreaker.assertAllowed(conn.id, conn.circuitBreaker);
      const allowPrivate = conn.allowPrivate === true;

      /** @type {Awaited<ReturnType<typeof this._fetchStreamFn>>} */
      let res;
      try {
        const fileContentType = (req.contentType || 'application/octet-stream').replace(/[\r\n]/g, '');
        const uploadFd = uploadFh.fd;
        /** @type {import('node:stream').Readable} */
        let bodyStream;
        if (mode === 'binary') {
          if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
            mergedHeaders['content-type'] = fileContentType;
          }
          mergedHeaders['content-length'] = String(stat.size);
          bodyStream = fs.createReadStream('', { fd: uploadFd, autoClose: false });
        } else {
          const boundary = `----LocalMcpBoundary${crypto.randomBytes(12).toString('hex')}`;
          const safeFilename = (req.filename || path.basename(req.canonicalPath)).replace(/["\r\n]/g, '_');
          const safeField = (req.fieldName || 'file').replace(/["\r\n]/g, '_');
          let prefixStr = '';
          if (req.extraFields && typeof req.extraFields === 'object') {
            for (const [fk, fv] of Object.entries(req.extraFields)) {
              const cleanKey = String(fk).replace(/["\r\n]/g, '_');
              prefixStr += `--${boundary}\r\nContent-Disposition: form-data; name="${cleanKey}"\r\n\r\n${String(fv)}\r\n`;
            }
          }
          prefixStr += `--${boundary}\r\nContent-Disposition: form-data; name="${safeField}"; filename="${safeFilename}"\r\nContent-Type: ${fileContentType}\r\n\r\n`;
          const prefixBuf = Buffer.from(prefixStr, 'utf8');
          const suffixBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
          const totalLength = prefixBuf.length + stat.size + suffixBuf.length;
          for (const existing of Object.keys(mergedHeaders)) {
            const lower = existing.toLowerCase();
            if (lower === 'content-type' || lower === 'content-length') delete mergedHeaders[existing];
          }
          mergedHeaders['content-type'] = `multipart/form-data; boundary=${boundary}`;
          mergedHeaders['content-length'] = String(totalLength);
          bodyStream = Readable.from(
            (async function* () {
              yield prefixBuf;
              for await (const chunk of fs.createReadStream('', { fd: uploadFd, autoClose: false })) {
                yield chunk;
              }
              yield suffixBuf;
            })()
          );
        }

        res = await this._fetchStreamFn(targetUrl.toString(), {
          method,
          headers: mergedHeaders,
          body: bodyStream,
          maxBytes: settings.maxResponseBytes ?? 1_048_576,
          timeoutMs,
          maxRedirects: 0,
          signal: req.signal,
          allowPrivate,
          blockedLocalPorts: this._getBlockedLocalPorts,
          blockMetadataIps: true,
          stripAuthHeaders: Array.from(
            new Set(['x-api-key', 'x-auth-token', 'api-key', 'private-token', ...injectedAuthHeaders])
          ),
        });

        if (res.status === 401 && conn.auth.type === 'oauth2' && !req._retried) {
          if (acquiredHalfOpenProbe) {
            this._circuitBreaker.releaseProbe(conn.id);
            acquiredHalfOpenProbe = false;
          }
          await uploadFh.close().catch(() => {});
          uploadFh = null;
          await this._oauth.forceRefresh(conn);
          const refreshed = this._store.get(conn.id) ?? conn;
          return await this.executeUploadStream({ ...req, conn: refreshed, _retried: true });
        }
      } finally {
        if (acquiredHalfOpenProbe) {
          this._circuitBreaker.releaseProbe(conn.id);
        }
      }
      if (res.status === 401 && this._authCooldown && authFp) {
        this._authCooldown.recordAuthFailure('connector', conn.id, authFp, 'HTTP 401 Unauthorized');
      }

      if (res.status >= 500 || res.status === 429) {
        this._circuitBreaker.recordFailure(conn.id, conn.circuitBreaker, `HTTP ${res.status}`);
      } else {
        this._circuitBreaker.recordSuccess(conn.id);
      }

      const shaped = this._shapeResponse(
        {
          finalUrl: res.finalUrl,
          status: res.status,
          contentType: res.contentType,
          headers: res.headers,
          body: res.body ?? Buffer.alloc(0),
        },
        scrubList,
        Date.now() - startedAt
      );
      this._onBytesIn(shaped.bytes);
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: shaped.ok ? null : `HTTP ${shaped.status}`,
      });
      return { ...shaped, uploadedBytes: stat.size };
    } catch (err) {
      const isCircuitOpen = Boolean(err && typeof err === 'object' && /** @type {any} */ (err).code === 'CIRCUIT_OPEN');
      const safeMsg = redactInlineCredentials(
        scrubSecrets(err instanceof Error ? err.message : String(err), scrubList)
      );
      if (!isCircuitOpen && !req.signal?.aborted) {
        this._circuitBreaker.recordFailure(conn.id, conn.circuitBreaker, safeMsg);
      }
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: safeMsg,
      });
      /** @type {Error & { code?: string, retryAfterMs?: number }} */
      const outErr = new Error(safeMsg);
      if (isCircuitOpen) {
        outErr.code = 'CIRCUIT_OPEN';
        outErr.retryAfterMs = /** @type {any} */ (err).retryAfterMs;
      }
      throw outErr;
    } finally {
      if (uploadFh) {
        await uploadFh.close().catch(() => {});
      }
    }
  }

  /**
   * Streams an outbound HTTP response directly into a sibling `.part-<uuid>` temp file,
   * computing SHA-256 on the fly, atomically renaming to `destPath` on completion,
   * and cleaning up the temp file on any error, abort, overflow, or non-2xx status.
   *
   * @param {{
   *   conn: import('../shared/settings-store.js').ConnectorConnection,
   *   method?: 'GET' | 'POST',
   *   path: string,
   *   query?: Record<string, string | number | boolean>,
   *   headers?: Record<string, string>,
   *   destPath: string,
   *   overwrite?: boolean,
   *   maxDownloadBytes?: number,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   *   _retried?: boolean,
   * }} req
   * @returns {Promise<any>}
   */
  async executeDownloadStream(req) {
    const startedAt = Date.now();
    const conn = typeof this._store.resolveEffective === 'function' ? this._store.resolveEffective(req.conn) : req.conn;
    const authFp = this._staticAuthFingerprint(conn);
    if (this._authCooldown && authFp) {
      this._authCooldown.assertNotBlocked('connector', conn.id, authFp, conn.name || conn.id);
    }
    const settings = this._store.getSettings();
    const scrubList = this._getScrubList(conn);
    const method = /** @type {'GET' | 'POST'} */ (
      String(req.method || 'GET')
        .trim()
        .toUpperCase()
    );
    const overwrite = Boolean(req.overwrite);
    const maxDownloadBytes =
      typeof req.maxDownloadBytes === 'number' && Number.isFinite(req.maxDownloadBytes) && req.maxDownloadBytes > 0
        ? Math.floor(req.maxDownloadBytes)
        : 100 * 1024 * 1024;
    const timeoutMs =
      typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
        ? Math.floor(req.timeoutMs)
        : Math.max(settings.timeoutMs ?? 30_000, 120_000);

    const destDir = path.dirname(req.destPath);
    const partPath = path.join(destDir, `.part-${crypto.randomUUID()}`);
    let partCreated = false;

    const cleanupPart = async () => {
      if (!partCreated) return;
      partCreated = false;
      await fsp.unlink(partPath).catch(() => {});
    };

    try {
      if (!overwrite) {
        let exists = false;
        try {
          await fsp.access(req.destPath);
          exists = true;
        } catch {
          exists = false;
        }
        if (exists) {
          throw new Error('Destination file already exists. Set overwrite: true to replace it.');
        }
      }

      const targetUrl = resolveConnectionUrl(conn.baseUrl, req.path, req.query, {
        allowedOrigins: conn.allowedOrigins,
      });
      const callerHeaders = req.headers ? validateConnectorHeaders(req.headers, 'download headers') : {};
      /** @type {Record<string, string>} */
      const mergedHeaders = {
        'user-agent': 'local-mcp-connector/1.0',
        ...(conn.defaultHeaders ?? {}),
        ...callerHeaders,
      };
      const injectedAuthHeaders = await this._injectAuth(conn, targetUrl, mergedHeaders, scrubList);
      const hasQueryApiKey = conn.auth.type === 'apiKey' && (conn.auth.apiKey?.in ?? 'header') === 'query';
      let acquiredHalfOpenProbe = this._circuitBreaker.assertAllowed(conn.id, conn.circuitBreaker);
      const allowPrivate = conn.allowPrivate === true;
      const baseOrigin = conn.baseUrl ? new URL(conn.baseUrl).origin : targetUrl.origin;
      const stripHeadersSet = new Set([
        'authorization',
        'cookie',
        'proxy-authorization',
        'x-api-key',
        'x-auth-token',
        'api-key',
        'private-token',
        ...injectedAuthHeaders.map((h) => h.toLowerCase()),
      ]);
      const MAX_REDIRECTS = 3;
      const deadline = startedAt + timeoutMs;

      await fsp.mkdir(destDir, { recursive: true });

      /** @type {Awaited<ReturnType<typeof this._fetchStreamFn>>} */
      let res;
      /** @type {{ retry401: boolean, ok: boolean, bytes: number, sha256: string, errorPreview?: string, redirectLocation?: string }} */
      let outcome;
      let currentUrl = targetUrl;
      const currentHeaders = { ...mergedHeaders };
      try {
        for (let hop = 0; ; hop++) {
          const remainingMs = Math.max(100, deadline - Date.now());
          res = await this._fetchStreamFn(currentUrl.toString(), {
            method,
            headers: currentHeaders,
            maxBytes: maxDownloadBytes,
            timeoutMs: remainingMs,
            maxRedirects: 0,
            signal: req.signal,
            allowPrivate,
            blockedLocalPorts: this._getBlockedLocalPorts,
            blockMetadataIps: true,
            stripAuthHeaders: Array.from(
              new Set(['x-api-key', 'x-auth-token', 'api-key', 'private-token', ...injectedAuthHeaders])
            ),
            onResponseStream: async (meta, readable) => {
              if (
                !hasQueryApiKey &&
                (meta.status === 301 ||
                  meta.status === 302 ||
                  meta.status === 303 ||
                  meta.status === 307 ||
                  meta.status === 308)
              ) {
                const loc = meta.headers?.location || meta.headers?.Location;
                if (loc) {
                  for await (const _chunk of readable) {
                    // Drain redirect body boundedly
                    break;
                  }
                  return { retry401: false, ok: false, bytes: 0, sha256: '', redirectLocation: String(loc) };
                }
              }
              if (meta.status === 401 && conn.auth.type === 'oauth2' && !req._retried) {
                return { retry401: true, ok: false, bytes: 0, sha256: '' };
              }
              if (meta.status < 200 || meta.status >= 300) {
                /** @type {Buffer[]} */
                const previewChunks = [];
                let previewLen = 0;
                for await (const chunk of readable) {
                  if (previewLen < 4096) {
                    const slice = chunk.subarray(0, 4096 - previewLen);
                    previewChunks.push(slice);
                    previewLen += slice.length;
                  }
                }
                const errPreview = scrubSecrets(Buffer.concat(previewChunks).toString('utf8'), scrubList);
                return { retry401: false, ok: false, bytes: 0, sha256: '', errorPreview: errPreview };
              }

              partCreated = true;
              const ws = fs.createWriteStream(partPath, { flags: 'wx' });
              const hash = crypto.createHash('sha256');
              let written = 0;
              try {
                for await (const chunk of readable) {
                  hash.update(chunk);
                  written += chunk.length;
                  if (!ws.write(chunk)) {
                    await new Promise((resolve, reject) => {
                      ws.once('drain', () => resolve(undefined));
                      ws.once('error', reject);
                    });
                  }
                }
                await new Promise((resolve, reject) => {
                  ws.end((/** @type {Error | null | undefined} */ err) => (err ? reject(err) : resolve(undefined)));
                });
              } catch (streamErr) {
                ws.destroy();
                throw streamErr;
              }
              return { retry401: false, ok: true, bytes: written, sha256: hash.digest('hex') };
            },
          });

          outcome =
            /** @type {{ retry401: boolean, ok: boolean, bytes: number, sha256: string, errorPreview?: string, redirectLocation?: string }} */ (
              res.result ?? { retry401: false, ok: false, bytes: 0, sha256: '' }
            );
          if (outcome.redirectLocation) {
            if (hop >= MAX_REDIRECTS) {
              throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
            }
            const nextUrl = new URL(outcome.redirectLocation, currentUrl);
            if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
              throw new Error(`Blocked redirect to disallowed protocol "${nextUrl.protocol}".`);
            }
            if (nextUrl.username || nextUrl.password) {
              throw new Error('Blocked redirect containing embedded credentials.');
            }
            if (!isOriginAllowed(nextUrl.origin, baseOrigin, conn.allowedOrigins)) {
              throw new Error(`Blocked cross-origin redirect to disallowed origin "${nextUrl.origin}".`);
            }
            if (nextUrl.origin !== currentUrl.origin) {
              if ((res.status === 307 || res.status === 308) && method !== 'GET') {
                throw new Error('Blocked cross-origin 307/308 redirect for non-GET/HEAD request.');
              }
              for (const hk of Object.keys(currentHeaders)) {
                if (stripHeadersSet.has(hk.toLowerCase())) delete currentHeaders[hk];
              }
            }
            currentUrl = nextUrl;
            continue;
          }
          break;
        }

        if (outcome.retry401) {
          if (acquiredHalfOpenProbe) {
            this._circuitBreaker.releaseProbe(conn.id);
            acquiredHalfOpenProbe = false;
          }
          await cleanupPart();
          await this._oauth.forceRefresh(conn);
          const refreshed = this._store.get(conn.id) ?? conn;
          return await this.executeDownloadStream({ ...req, conn: refreshed, _retried: true });
        }
      } finally {
        if (acquiredHalfOpenProbe) {
          this._circuitBreaker.releaseProbe(conn.id);
        }
      }
      if (res.status === 401 && this._authCooldown && authFp) {
        this._authCooldown.recordAuthFailure('connector', conn.id, authFp, 'HTTP 401 Unauthorized');
      }

      if (!outcome.ok) {
        await cleanupPart();
        if (res.status >= 500 || res.status === 429) {
          this._circuitBreaker.recordFailure(conn.id, conn.circuitBreaker, `HTTP ${res.status}`);
        } else {
          this._circuitBreaker.recordSuccess(conn.id);
        }
        this._store.recordHealth(conn.id, {
          lastUsedAt: new Date().toISOString(),
          lastError: `HTTP ${res.status}`,
        });
        return {
          ok: false,
          status: res.status,
          savedPath: null,
          bytes: 0,
          contentType: res.contentType || '',
          sha256: null,
          durationMs: Date.now() - startedAt,
          error: outcome.errorPreview || `HTTP ${res.status}`,
        };
      }

      if (!overwrite) {
        await fsp.link(partPath, req.destPath);
        await fsp.unlink(partPath).catch(() => {});
      } else {
        await fsp.rename(partPath, req.destPath);
      }
      partCreated = false;
      this._circuitBreaker.recordSuccess(conn.id);
      this._onBytesIn(outcome.bytes);
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: null,
      });
      return {
        ok: true,
        status: res.status,
        savedPath: req.destPath,
        bytes: outcome.bytes,
        contentType: res.contentType || '',
        sha256: outcome.sha256,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      await cleanupPart();
      const isCircuitOpen = Boolean(err && typeof err === 'object' && /** @type {any} */ (err).code === 'CIRCUIT_OPEN');
      const safeMsg = redactInlineCredentials(
        scrubSecrets(err instanceof Error ? err.message : String(err), scrubList)
      );
      if (!isCircuitOpen && !req.signal?.aborted) {
        this._circuitBreaker.recordFailure(conn.id, conn.circuitBreaker, safeMsg);
      }
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: safeMsg,
      });
      /** @type {Error & { code?: string, retryAfterMs?: number }} */
      const outErr = new Error(safeMsg);
      if (isCircuitOpen) {
        outErr.code = 'CIRCUIT_OPEN';
        outErr.retryAfterMs = /** @type {any} */ (err).retryAfterMs;
      }
      throw outErr;
    }
  }

  /**
   * Injects connection auth into headers or query string.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @param {URL} targetUrl
   * @param {Record<string, string>} headers
   * @param {string[]} [scrubList]
   */
  async _injectAuth(conn, targetUrl, headers, scrubList = []) {
    /** @param {string} name @param {string} val */
    const setHeaderDedup = (name, val) => {
      const lower = name.toLowerCase();
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) delete headers[existing];
      }
      headers[name] = val;
    };
    const auth = conn.auth;
    const secrets = conn.secrets ?? {};
    if (auth.type === 'none') return [];
    if (auth.type === 'bearer') {
      const token = secrets.apiKey || secrets.accessToken;
      if (!token) throw new Error(`Connection "${conn.id}" is missing a bearer token.`);
      setHeaderDedup('authorization', `Bearer ${token}`);
      return ['authorization'];
    }
    if (auth.type === 'apiKey') {
      const key = secrets.apiKey;
      if (!key) throw new Error(`Connection "${conn.id}" is missing an API key.`);
      const cfg = auth.apiKey ?? { in: 'header', name: 'X-API-Key' };
      const value = cfg.prefix ? `${cfg.prefix}${key}` : key;
      if (cfg.in === 'query') {
        targetUrl.searchParams.set(cfg.name, value);
        return [];
      }
      setHeaderDedup(cfg.name, value);
      return [cfg.name];
    }
    if (auth.type === 'basic') {
      if (!secrets.username && !secrets.password) {
        throw new Error(`Connection "${conn.id}" is missing basic auth credentials.`);
      }
      const encoded = Buffer.from(`${secrets.username || ''}:${secrets.password || ''}`, 'utf8').toString('base64');
      setHeaderDedup('authorization', `Basic ${encoded}`);
      return ['authorization'];
    }
    if (auth.type === 'oauth2') {
      const token = await this._oauth.getAccessToken(conn);
      if (token && token.length >= 4 && !scrubList.includes(token)) scrubList.push(token);
      setHeaderDedup('authorization', `Bearer ${token}`);
      return ['authorization'];
    }
    return [];
  }

  /**
   * Shapes and scrubs an outbound HTTP response.
   *
   * @param {Awaited<ReturnType<typeof pinnedFetch>>} res
   * @param {string[]} scrubList
   * @param {number} durationMs
   */
  _shapeResponse(res, scrubList, durationMs) {
    const bytes = res.body.length;
    const contentType = res.contentType || '';
    /** @type {Record<string, string>} */
    const safeHeaders = {};
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      if (k.toLowerCase() === 'set-cookie') continue;
      safeHeaders[k] = scrubSecrets(v, scrubList);
    }

    let truncated = false;
    /** @type {unknown} */
    let body;
    const ctLower = contentType.toLowerCase();
    const isJson = ctLower.includes('application/json') || ctLower.includes('+json');
    const isText =
      isJson ||
      !ctLower ||
      ctLower.startsWith('text/') ||
      ctLower.includes('xml') ||
      ctLower.includes('javascript') ||
      ctLower.includes('graphql');

    if (!isText && bytes > 0) {
      body = { binary: true, bytes, contentType };
    } else {
      const rawText = res.body.toString('utf8');
      if (isJson && rawText.trim()) {
        try {
          const parsedJson = scrubSecretsDeep(JSON.parse(rawText), scrubList, {
            minLen: MIN_SECRET_SCRUB_LEN,
            maxDepth: 16,
            scrubKeys: true,
            redactInline: true,
          });
          const serialised = JSON.stringify(parsedJson);
          if (serialised && serialised.length > MAX_TEXT_PREVIEW_CHARS) {
            truncated = true;
            body = `${serialised.slice(0, MAX_TEXT_PREVIEW_CHARS)}\n[truncated]`;
          } else {
            body = parsedJson;
          }
        } catch {
          const scrubbed = scrubSecrets(rawText, scrubList);
          if (scrubbed.length > MAX_TEXT_PREVIEW_CHARS) {
            truncated = true;
            body = `${scrubbed.slice(0, MAX_TEXT_PREVIEW_CHARS)}\n[truncated]`;
          } else {
            body = scrubbed;
          }
        }
      } else {
        const scrubbed = scrubSecrets(rawText, scrubList);
        if (scrubbed.length > MAX_TEXT_PREVIEW_CHARS) {
          truncated = true;
          body = `${scrubbed.slice(0, MAX_TEXT_PREVIEW_CHARS)}\n[truncated]`;
        } else {
          body = scrubbed;
        }
      }
    }

    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: safeHeaders,
      contentType,
      body,
      truncated,
      bytes,
      durationMs,
    };
  }
}
