// @ts-check
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_DOC_CATEGORIES, API_DOCS_VERSION, API_ENDPOINTS } from './api-docs-catalog.js';
import { redactInlineCredentials } from './audit-log.js';
import { escapeHtml, renderDashboardFooterHtml } from './dashboard-shell.js';
import {
  compressPayload,
  computeWeakEtag,
  matchesIfNoneMatch,
  readBoundedRawBody,
  sendCompressedHtml,
  sendJson as sendHttpJson,
} from './http-utils.js';
import { redactToken } from './keyring-store.js';
import { selectResponseEncoding } from './mcp-transport.js';
import { computeAssetVersionHash } from './static-assets.js';
import { getPackageVersion as getPackageVersionSync } from './version.js';

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SHARED_DIR, '..', '..');

export const README_PATH = path.join(REPO_ROOT, 'README.md');

export const CACHED_API_DOCS_PAYLOAD = Object.freeze({
  version: API_DOCS_VERSION,
  categories: API_DOC_CATEGORIES,
  endpoints: API_ENDPOINTS,
});
export const CACHED_API_DOCS_DOWNLOAD_BODY = `${JSON.stringify(CACHED_API_DOCS_PAYLOAD, null, 2)}\n`;
export const CACHED_API_DOCS_DOWNLOAD_BYTES = String(Buffer.byteLength(CACHED_API_DOCS_DOWNLOAD_BODY));

export const DASHBOARD_HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'none'";
export const HUB_HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'none'";

export const DEFAULT_MAX_JSON_BODY_BYTES = 64 * 1024;
export const LARGE_MAX_JSON_BODY_BYTES = 5 * 1024 * 1024;

const STATIC_ASSET_STAT_TTL_MS = 5_000;

/** @typedef {{ mtimeMs: number, size: number, body: Buffer, etag: string, versionHash: string, statCheckedAt: number, zstd?: Buffer, br?: Buffer, gzip?: Buffer }} StaticAssetCacheEntry */

/**
 * @typedef {{
 *   req: import('node:http').IncomingMessage,
 *   res: import('node:http').ServerResponse,
 *   parsedUrl: URL,
 *   pathname: string,
 *   method: string,
 *   boundPort: number,
 *   sameMachine: boolean,
 *   maybeRedactSsrState: (payload: Record<string, unknown>) => Record<string, unknown>,
 *   routeParams: Record<string, string | undefined>,
 * }} DashboardRouteCtx
 */

/**
 * @typedef {(
 *   routeMethod: import('find-my-way').HTTPMethod,
 *   routePath: string,
 *   handler: (ctx: DashboardRouteCtx) => Promise<void> | void,
 *   aliases?: string[],
 * ) => void} DashboardRouteRegister
 */

/** @type {Map<string, StaticAssetCacheEntry>} */
const staticAssetCache = new Map();

/** @type {Map<string, Promise<StaticAssetCacheEntry>>} */
const staticAssetLoadsInFlight = new Map();

/** @type {Map<string, Promise<Buffer>>} */
const staticAssetCompressInFlight = new Map();

/**
 * Loads or revalidates a static asset entry, deduplicating concurrent cold/stale reads.
 *
 * @param {string} filePath
 * @returns {Promise<StaticAssetCacheEntry>}
 */
async function loadCachedStaticAssetEntry(filePath) {
  const now = Date.now();
  const entry = staticAssetCache.get(filePath);
  if (entry && now - entry.statCheckedAt < STATIC_ASSET_STAT_TTL_MS) {
    return entry;
  }
  const inflight = staticAssetLoadsInFlight.get(filePath);
  if (inflight) {
    return inflight;
  }
  const promise = (async () => {
    const st = await stat(filePath);
    if (entry && entry.mtimeMs === st.mtimeMs && entry.size === st.size) {
      entry.statCheckedAt = Date.now();
      return entry;
    }
    const body = await readFile(filePath);
    /** @type {StaticAssetCacheEntry} */
    const next = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      body,
      etag: computeWeakEtag(body),
      versionHash: computeAssetVersionHash(body),
      statCheckedAt: Date.now(),
    };
    staticAssetCache.set(filePath, next);
    return next;
  })().finally(() => {
    staticAssetLoadsInFlight.delete(filePath);
  });
  staticAssetLoadsInFlight.set(filePath, promise);
  return promise;
}

/**
 * Compresses and caches a static asset variant, deduplicating concurrent compression work.
 *
 * @param {string} filePath
 * @param {StaticAssetCacheEntry} entry
 * @param {'zstd' | 'br' | 'gzip'} preferred
 * @returns {Promise<Buffer>}
 */
async function getCompressedStaticAssetVariant(filePath, entry, preferred) {
  const existing = entry[preferred];
  if (existing) return existing;
  const inflightKey = `${filePath}:${entry.versionHash}:${preferred}`;
  const inflight = staticAssetCompressInFlight.get(inflightKey);
  if (inflight) return inflight;
  const promise = (async () => {
    const opts =
      preferred === 'zstd'
        ? { minCompressBytes: 512, textMode: true, zstdLevel: 6 }
        : preferred === 'br'
          ? { minCompressBytes: 512, textMode: true, brotliQuality: 9 }
          : { minCompressBytes: 512, textMode: true, gzipLevel: 9 };
    const compressed = await compressPayload(entry.body, preferred, opts);
    const buf = compressed.encoding === preferred ? compressed.body : entry.body;
    entry[preferred] = buf;
    return buf;
  })().finally(() => {
    staticAssetCompressInFlight.delete(inflightKey);
  });
  staticAssetCompressInFlight.set(inflightKey, promise);
  return promise;
}

/**
 * Serves a built static dashboard asset with 5 s TTL-cached `stat()` validation,
 * deduplicated lazy pre-compressed Zstd/Brotli (q9)/Gzip (level 9) variants,
 * content-hashed `?v=<sha256-8>` immutable caching, and RFC 9110 weak `ETag` / `304` support.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} filePath
 * @param {string} contentType
 * @param {string} missingError
 * @param {URL} [parsedUrl]
 */
export async function serveCachedStaticAsset(req, res, filePath, contentType, missingError, parsedUrl) {
  try {
    const entry = await loadCachedStaticAssetEntry(filePath);
    const reqVersion = parsedUrl?.searchParams?.get('v') ?? '';
    const cacheControl =
      reqVersion && reqVersion === entry.versionHash ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (matchesIfNoneMatch(req, entry.etag)) {
      res.writeHead(304, {
        etag: entry.etag,
        vary: 'Accept-Encoding',
        'cache-control': cacheControl,
        'x-content-type-options': 'nosniff',
      });
      res.end();
      return;
    }
    let out = entry.body;
    /** @type {'zstd' | 'br' | 'gzip' | null} */
    let encoding = null;
    if (entry.body.byteLength >= 512) {
      const preferred = selectResponseEncoding(req.headers['accept-encoding']);
      if (preferred === 'zstd' || preferred === 'br' || preferred === 'gzip') {
        const variant = await getCompressedStaticAssetVariant(filePath, entry, preferred);
        if (variant.byteLength < entry.body.byteLength) {
          out = variant;
          encoding = preferred;
        }
      }
    }
    /** @type {Record<string, string>} */
    const headers = {
      'content-type': contentType,
      'content-length': String(out.byteLength),
      etag: entry.etag,
      vary: 'Accept-Encoding',
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
    };
    if (encoding) {
      headers['content-encoding'] = encoding;
    }
    res.writeHead(200, headers);
    res.end(out);
  } catch {
    sendJson(res, 404, { error: missingError });
  }
}

/**
 * Returns the cached Local MCP package version from `package.json`.
 *
 * @returns {Promise<string>}
 */
export async function getPackageVersion() {
  return getPackageVersionSync();
}

/**
 * Reads a bounded JSON body from a dashboard request.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ maxBytes?: number }} [opts]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function readJsonBody(req, opts = {}) {
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : DEFAULT_MAX_JSON_BODY_BYTES;
  const raw = await readBoundedRawBody(req, maxBytes, {
    tooLargeMessage: 'Request body too large',
    timeoutMs: 10_000,
    destroyOnOverflow: false,
  });
  const text = raw.toString('utf8').trim();
  if (!text) return {};
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON body');
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
    throw err;
  }
  if (Array.isArray(parsed) || !parsed || typeof parsed !== 'object') {
    const err = new Error('Invalid JSON body: expected a JSON object');
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
    throw err;
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Renders a styled HTML error page when a disabled service dashboard route is visited in a browser.
 *
 * @param {string} serviceName
 * @returns {string}
 */
export function renderDisabledServiceHtml(serviceName) {
  const safeName = escapeHtml(serviceName);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — Not Enabled | Local MCP</title>
  <link rel="stylesheet" href="/assets/common.css" />
</head>
<body>
  <main class="container">
    <section class="card">
      <h1>${safeName} is not enabled</h1>
      <p class="muted">This service is currently disabled in your Local MCP configuration. Enable it from the Shared Dashboard or restart with the service enabled.</p>
      <p><a class="btn primary" href="/">Back to Shared Dashboard</a></p>
    </section>
  </main>
  ${renderDashboardFooterHtml()}
</body>
</html>`;
}

/**
 * Sends a compressed dashboard HTML response with CSP, security headers, and optional weak ETag.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {string} html
 * @param {{ etag?: boolean, csp?: string }} [opts]
 */
export async function sendDashboardHtml(req, res, statusCode, html, opts = {}) {
  await sendCompressedHtml(req, res, statusCode, html, {
    csp: opts.csp ?? DASHBOARD_HTML_CSP,
    etag: opts.etag ?? statusCode === 200,
  });
}

/**
 * Sends a JSON response with hardened loopback-only headers.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} data
 */
export function sendJson(res, statusCode, data) {
  sendHttpJson(res, statusCode, data);
}

/**
 * Formats an error message with inline credentials and bearer tokens redacted.
 *
 * @param {unknown} err
 * @returns {string}
 */
export function formatSafeErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err);
  return redactInlineCredentials(redactToken(raw));
}
