// @ts-check
import { pinnedFetch } from './ssrf-guard.js';

const MAX_CIMD_BYTES = 64 * 1024;
const CIMD_TIMEOUT_MS = 5_000;
const CIMD_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const CIMD_MAX_CACHE_ENTRIES = 128;

/**
 * @typedef {Object} ClientMetadataDocument
 * @property {string} client_id
 * @property {string} [client_name]
 * @property {string[]} redirect_uris
 * @property {string[]} [grant_types]
 * @property {string} [token_endpoint_auth_method]
 */

/** @type {Map<string, { doc: ClientMetadataDocument, expiresAt: number }>} */
const cimdCache = new Map();

/**
 * Clears the in-memory CIMD cache (useful for testing).
 */
export function clearCimdCache() {
  cimdCache.clear();
}

/**
 * Returns true if `clientId` looks like an `https://` Client ID Metadata Document URL (`SEP-991`).
 *
 * @param {string} clientId
 * @returns {boolean}
 */
export function isClientMetadataUrl(clientId) {
  if (typeof clientId !== 'string' || !clientId.startsWith('https://')) return false;
  try {
    const parsed = new URL(clientId);
    return parsed.protocol === 'https:' && parsed.pathname.length > 1 && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/**
 * Fetches and validates an OAuth Client ID Metadata Document (`SEP-991`) via SSRF-guarded
 * `pinnedFetch`, verifying verbatim `client_id` match and valid `redirect_uris`.
 *
 * @param {string} clientIdUrl
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   isValidRedirectUri?: (uri: string) => boolean,
 *   now?: number,
 * }} [options]
 * @returns {Promise<ClientMetadataDocument>}
 */
export async function fetchClientMetadataDocument(clientIdUrl, options = {}) {
  if (!isClientMetadataUrl(clientIdUrl)) {
    throw new Error('Client ID Metadata Document URL must be a valid https:// URL with a path.');
  }
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const cached = cimdCache.get(clientIdUrl);
  if (cached && cached.expiresAt > now) {
    return cached.doc;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CIMD_TIMEOUT_MS);
  try {
    let status = 0;
    let raw = '';
    if (options.fetchImpl) {
      const resp = await options.fetchImpl(clientIdUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
        redirect: 'error',
      });
      status = resp.status;
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        /** @type {Uint8Array[]} */
        const chunks = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_CIMD_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error('CIMD response exceeds 64 KiB limit.');
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        raw = Buffer.concat(chunks, totalBytes).toString('utf8');
      } else {
        raw = await resp.text();
        if (Buffer.byteLength(raw, 'utf8') > MAX_CIMD_BYTES) {
          throw new Error('CIMD response exceeds 64 KiB limit.');
        }
      }
    } else {
      const resp = await pinnedFetch(clientIdUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: CIMD_TIMEOUT_MS,
        maxBytes: MAX_CIMD_BYTES + 1,
        maxRedirects: 0,
        signal: controller.signal,
      });
      status = resp.status;
      raw = resp.body.toString('utf8');
    }
    if (status < 200 || status >= 300) {
      throw new Error(`CIMD fetch failed with HTTP ${status}.`);
    }
    if (Buffer.byteLength(raw, 'utf8') > MAX_CIMD_BYTES) {
      throw new Error('CIMD response exceeds 64 KiB limit.');
    }
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('CIMD response is not valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('CIMD document must be a JSON object.');
    }
    const rec = /** @type {Record<string, unknown>} */ (parsed);
    if (rec.client_id !== clientIdUrl) {
      throw new Error('CIMD client_id does not match the requested URL verbatim.');
    }
    const rawRedirects = Array.isArray(rec.redirect_uris) ? rec.redirect_uris : [];
    const validateUri =
      options.isValidRedirectUri ??
      ((u) => {
        try {
          const p = new URL(u);
          return (
            p.protocol === 'https:' ||
            (p.protocol === 'http:' &&
              (p.hostname === '127.0.0.1' ||
                p.hostname === 'localhost' ||
                p.hostname === '[::1]' ||
                p.hostname === '::1'))
          );
        } catch {
          return false;
        }
      });
    const redirectUris = rawRedirects.filter((u) => typeof u === 'string' && validateUri(u));
    if (redirectUris.length === 0) {
      throw new Error('CIMD document must include at least one valid redirect_uri.');
    }
    /** @type {ClientMetadataDocument} */
    const doc = {
      client_id: clientIdUrl,
      ...(typeof rec.client_name === 'string' ? { client_name: rec.client_name.slice(0, 120) } : {}),
      redirect_uris: redirectUris,
      ...(Array.isArray(rec.grant_types) ? { grant_types: rec.grant_types.map(String) } : {}),
      ...(typeof rec.token_endpoint_auth_method === 'string'
        ? { token_endpoint_auth_method: rec.token_endpoint_auth_method }
        : {}),
    };

    if (cimdCache.size >= CIMD_MAX_CACHE_ENTRIES) {
      const oldestKey = cimdCache.keys().next().value;
      if (oldestKey) cimdCache.delete(oldestKey);
    }
    cimdCache.set(clientIdUrl, { doc, expiresAt: now + CIMD_MAX_TTL_MS });
    return doc;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Formats an RFC 6750 / `SEP-835` incremental-scope `WWW-Authenticate` header.
 *
 * @param {string[]} requiredScopes
 * @param {string} origin
 * @returns {string}
 */
export function formatInsufficientScopeHeader(requiredScopes, origin) {
  const safeScopes = requiredScopes
    .map((s) => String(s).replace(/["\\\r\n]/g, ''))
    .filter(Boolean)
    .join(' ');
  const safeOrigin = String(origin || '').replace(/["\\\r\n]/g, '');
  return `Bearer error="insufficient_scope", scope="${safeScopes}", resource_metadata="${safeOrigin}/.well-known/oauth-protected-resource"`;
}
