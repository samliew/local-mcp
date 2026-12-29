// @ts-check
import { redactInlineCredentials, scrubSecretsDeep } from '../shared/audit-log.js';
import { computeCredentialFingerprint } from '../shared/auth-cooldown.js';
import { pinnedFetch, validateOutboundUrl } from '../shared/ssrf-guard.js';
import { buildWebhookRequest, redactWebhookText } from '../shared/webhook-notifier.js';
import { validateConnectorHeaders } from './connection-store.js';
import { normalizeRequestPath } from './policy.js';

const RETRYABLE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_TEXT_PREVIEW_CHARS = 200_000;
const MIN_SECRET_SCRUB_LEN = 4;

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
 * Resolves `baseUrl` + `rawPath` + optional query params and enforces exact origin matching.
 *
 * @param {string} baseUrl
 * @param {string} rawPath
 * @param {Record<string, string | number | boolean> | undefined} [query]
 * @returns {URL}
 */
export function resolveConnectionUrl(baseUrl, rawPath, query) {
  const base = new URL(baseUrl);
  const qIdx = String(rawPath || '').indexOf('?');
  const rawQueryFromPath =
    qIdx !== -1
      ? String(rawPath)
          .slice(qIdx + 1)
          .split('#')[0]
      : '';
  const normalizedPath = normalizeRequestPath(rawPath);

  const basePathClean = base.pathname.replace(/\/+$/, '');
  const joinedPath = normalizedPath === '/' ? basePathClean || '/' : `${basePathClean}${normalizedPath}`;
  const target = new URL(base.origin);
  target.pathname = joinedPath;

  if (rawQueryFromPath) {
    const pathParams = new URLSearchParams(rawQueryFromPath);
    for (const [k, v] of pathParams.entries()) {
      target.searchParams.append(k, v);
    }
  }
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      target.searchParams.set(k, String(v));
    }
  }
  if (target.origin !== base.origin) {
    throw new Error('Resolved request URL escaped the connection origin.');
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
 * Parses `Retry-After` header (seconds or HTTP date) into milliseconds, capped at `MAX_RETRY_DELAY_MS`.
 *
 * @param {string | undefined} rawHeader
 * @param {number} attempt
 * @returns {number}
 */
function computeRetryDelayMs(rawHeader, attempt) {
  if (rawHeader) {
    const secs = Number(rawHeader.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(secs * 1000));
    }
    const dateMs = Date.parse(rawHeader);
    if (Number.isFinite(dateMs)) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, dateMs - Date.now()));
    }
  }
  return Math.min(MAX_RETRY_DELAY_MS, 250 * 2 ** attempt + Math.floor(Math.random() * 100));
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
    this._sleepFn = options.sleepFn ?? sleepWithSignal;
    this._onBytesIn = options.onBytesIn ?? (() => {});
    this._authCooldown = options.authCooldown ?? null;
    /** @type {Map<string, { fp: string, list: string[] }>} */
    this._scrubListCache = new Map();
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
   * }>}
   */
  async executeRequest(req) {
    const startedAt = Date.now();
    const conn = req.conn;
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
      const targetUrl = resolveConnectionUrl(conn.baseUrl, req.path ?? '/', req.query);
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
      const canRetry = RETRYABLE_METHODS.has(method);
      for (let attempt = 0; ; attempt++) {
        const remainingMs = Math.max(100, deadline - Date.now());
        res = await this._fetchFn(targetUrl.toString(), {
          method,
          headers: mergedHeaders,
          ...(outboundBody !== undefined ? { body: outboundBody } : {}),
          maxBytes,
          timeoutMs: remainingMs,
          signal: req.signal,
          ...(hasQueryApiKey ? { maxRedirects: 0 } : {}),
          allowPrivate: true,
          blockedLocalPorts: this._getBlockedLocalPorts,
          blockMetadataIps: true,
          stripAuthHeaders: Array.from(
            new Set(['x-api-key', 'x-auth-token', 'api-key', 'private-token', ...injectedAuthHeaders])
          ),
        });

        if (canRetry && RETRYABLE_STATUSES.has(res.status) && attempt < MAX_RETRIES) {
          const budgetLeft = deadline - Date.now() - 100;
          if (budgetLeft <= 0) break;
          const delayMs = Math.min(computeRetryDelayMs(res.headers?.['retry-after'], attempt), budgetLeft);
          await this._sleepFn(delayMs, req.signal);
          continue;
        }
        break;
      }

      // 401 -> single OAuth refresh & retry
      if (res.status === 401 && conn.auth.type === 'oauth2' && !req._retried) {
        await this._oauth.forceRefresh(conn);
        const refreshed = this._store.get(conn.id) ?? conn;
        const remainingForRetry = Math.max(500, deadline - Date.now());
        return this.executeRequest({ ...req, conn: refreshed, timeoutMs: remainingForRetry, _retried: true });
      }
      if (res.status === 401 && this._authCooldown && authFp) {
        this._authCooldown.recordAuthFailure('connector', conn.id, authFp, 'HTTP 401 Unauthorized');
      }

      const shaped = this._shapeResponse(res, scrubList, Date.now() - startedAt);
      this._onBytesIn(shaped.bytes);
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: shaped.ok ? null : `HTTP ${shaped.status}`,
      });
      return shaped;
    } catch (err) {
      const safeMsg = redactInlineCredentials(
        scrubSecrets(err instanceof Error ? err.message : String(err), scrubList)
      );
      this._store.recordHealth(conn.id, {
        lastUsedAt: new Date().toISOString(),
        lastError: safeMsg,
      });
      throw new Error(safeMsg);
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
    const conn = req.conn;
    const settings = this._store.getSettings();
    const scrubList = this._getScrubList(conn);
    const webhookUrl = String(conn.secrets?.webhookUrl || conn.baseUrl || '').trim();
    if (!webhookUrl) {
      throw new Error(`Webhook connection "${conn.id}" has no webhookUrl configured.`);
    }

    try {
      // Explicit pre-send guard check on webhook URL
      const preCheck = await validateOutboundUrl(webhookUrl, {
        allowPrivate: true,
        blockedLocalPorts: this._getBlockedLocalPorts,
        blockMetadataIps: true,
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
        allowPrivate: true,
        blockedLocalPorts: this._getBlockedLocalPorts,
        blockMetadataIps: true,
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
