// @ts-check
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { HAS_ZSTD, selectResponseEncoding } from './mcp-transport.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const zstdCompressAsync = HAS_ZSTD ? promisify(zlib.zstdCompress) : null;
const AUTO_COMPRESS_JSON_MIN_BYTES = 1024;

/**
 * Default HTTP security headers applied to JSON and dynamic responses.
 * HTML responses may additionally include a strict `Content-Security-Policy`.
 */
export const DEFAULT_SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
});

/**
 * Error thrown when an incoming HTTP request body exceeds its allowed byte limit.
 */
export class PayloadTooLargeError extends Error {
  /**
   * @param {string} [message]
   * @param {number} [maxBytes]
   */
  constructor(message = 'Request body exceeds maximum allowed size.', maxBytes = 0) {
    super(message);
    this.name = 'PayloadTooLargeError';
    /** @type {number} */
    this.statusCode = 413;
    /** @type {number} */
    this.maxBytes = maxBytes;
  }
}

/**
 * Computes a weak HTTP ETag (`W/"<sha256-16hex>"`) from a Buffer or UTF-8 string.
 *
 * @param {Buffer | string} payload
 * @returns {string}
 */
export function computeWeakEtag(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  return `W/"${hash}"`;
}

/**
 * Evaluates an incoming `If-None-Match` header against a target ETag using
 * RFC 9110 weak comparison (supports comma-separated ETag lists and `*`).
 *
 * @param {import('node:http').IncomingMessage | { headers?: Record<string, string | string[] | undefined> }} req
 * @param {string} etag
 * @returns {boolean}
 */
export function matchesIfNoneMatch(req, etag) {
  const raw = req?.headers?.['if-none-match'];
  const header = Array.isArray(raw) ? raw.join(', ') : typeof raw === 'string' ? raw : '';
  if (!header.trim()) return false;
  const stripWeak = (/** @type {string} */ tag) => tag.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === '*') return true;
    if (stripWeak(trimmed) === target) return true;
  }
  return false;
}

/**
 * Asynchronously compresses a payload using Zstandard (Node >= 22.15), Brotli
 * (quality 4, text mode by default), or Gzip (level 6) based on the client's
 * `Accept-Encoding` header.
 *
 * @param {Buffer} raw
 * @param {string | string[] | undefined} acceptEncoding
 * @param {{ minCompressBytes?: number, textMode?: boolean, brotliQuality?: number, gzipLevel?: number, zstdLevel?: number }} [opts]
 * @returns {Promise<{ body: Buffer, encoding: 'zstd' | 'br' | 'gzip' | null }>}
 */
export async function compressPayload(raw, acceptEncoding, opts = {}) {
  const minCompressBytes = opts.minCompressBytes ?? 512;
  if (raw.length < minCompressBytes) {
    return { body: raw, encoding: null };
  }
  const encoding = selectResponseEncoding(acceptEncoding);
  if (encoding === 'zstd' && zstdCompressAsync) {
    /** @type {Record<number, number>} */
    const params = {
      [zlib.constants.ZSTD_c_compressionLevel]: opts.zstdLevel ?? 3,
    };
    const body = await zstdCompressAsync(raw, { params });
    if (body.length >= raw.length) return { body: raw, encoding: null };
    return { body, encoding: 'zstd' };
  }
  if (encoding === 'br') {
    /** @type {Record<number, number>} */
    const params = {
      [zlib.constants.BROTLI_PARAM_QUALITY]: opts.brotliQuality ?? 4,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    };
    if (opts.textMode !== false) {
      params[zlib.constants.BROTLI_PARAM_MODE] = zlib.constants.BROTLI_MODE_TEXT;
    }
    const body = await brotliCompressAsync(raw, { params });
    if (body.length >= raw.length) return { body: raw, encoding: null };
    return { body, encoding: 'br' };
  }
  if (encoding === 'gzip') {
    const body = await gzipAsync(raw, { level: opts.gzipLevel ?? 6 });
    if (body.length >= raw.length) return { body: raw, encoding: null };
    return { body, encoding: 'gzip' };
  }
  return { body: raw, encoding: null };
}

/**
 * Synchronously compresses a payload when it meets the size threshold and the
 * client's `Accept-Encoding` header allows it.
 *
 * @param {Buffer} raw
 * @param {string | string[] | undefined} acceptEncoding
 * @param {number} [minCompressBytes]
 * @returns {{ body: Buffer, encoding: 'zstd' | 'br' | 'gzip' | null }}
 */
function compressPayloadSync(raw, acceptEncoding, minCompressBytes = AUTO_COMPRESS_JSON_MIN_BYTES) {
  if (raw.length < minCompressBytes) {
    return { body: raw, encoding: null };
  }
  const encoding = selectResponseEncoding(acceptEncoding);
  if (encoding === 'zstd' && HAS_ZSTD) {
    const body = zlib.zstdCompressSync(raw, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 },
    });
    if (body.length < raw.length) return { body, encoding: 'zstd' };
    return { body: raw, encoding: null };
  }
  if (encoding === 'br') {
    const body = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      },
    });
    if (body.length < raw.length) return { body, encoding: 'br' };
    return { body: raw, encoding: null };
  }
  if (encoding === 'gzip') {
    const body = zlib.gzipSync(raw, { level: 6 });
    if (body.length < raw.length) return { body, encoding: 'gzip' };
    return { body: raw, encoding: null };
  }
  return { body: raw, encoding: null };
}

/**
 * Sends a JSON HTTP response with standard security headers, automatically
 * compressing responses >= 1,024 bytes when the request's `Accept-Encoding`
 * header allows it.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {Record<string, string>} [extraHeaders]
 */
export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  /** @type {Record<string, string>} */
  const headers = {
    ...DEFAULT_SECURITY_HEADERS,
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
  };
  let out = raw;
  const hasExplicitEncoding = Object.keys(extraHeaders).some((k) => k.toLowerCase() === 'content-encoding');
  const acceptEncoding = res.req?.headers?.['accept-encoding'];
  if (!hasExplicitEncoding && acceptEncoding && raw.length >= AUTO_COMPRESS_JSON_MIN_BYTES) {
    const compressed = compressPayloadSync(raw, acceptEncoding, AUTO_COMPRESS_JSON_MIN_BYTES);
    if (compressed.encoding) {
      out = /** @type {Buffer<ArrayBuffer>} */ (compressed.body);
      headers['content-encoding'] = compressed.encoding;
      headers.vary = headers.vary ? `${headers.vary}, Accept-Encoding` : 'Accept-Encoding';
      headers['content-length'] = String(out.length);
    }
  }
  res.writeHead(statusCode, headers);
  res.end(out);
}

/**
 * Sends a JSON HTTP response with standard security headers, optional weak `ETag` / `304`,
 * and async Brotli (q=4, text mode) or Gzip compression.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {{ minCompressBytes?: number, etag?: boolean, extraHeaders?: Record<string, string> }} [opts]
 */
export async function sendCompressedJson(req, res, statusCode, payload, opts = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  /** @type {Record<string, string>} */
  const headers = {
    ...DEFAULT_SECURITY_HEADERS,
    ...(opts.etag ? { 'cache-control': 'private, no-cache' } : {}),
    ...(opts.extraHeaders ?? {}),
    'content-type': 'application/json; charset=utf-8',
  };
  if (opts.etag && statusCode >= 200 && statusCode < 300) {
    const etag = computeWeakEtag(raw);
    headers.etag = etag;
    headers.vary = 'Accept-Encoding';
    if (matchesIfNoneMatch(req, etag)) {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      res.writeHead(304, {
        etag,
        vary: 'Accept-Encoding',
        'cache-control': headers['cache-control'],
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      });
      res.end();
      return;
    }
  }
  const { body: out, encoding } = await compressPayload(raw, req.headers['accept-encoding'], {
    minCompressBytes: opts.minCompressBytes ?? 512,
    textMode: true,
  });
  if (encoding) {
    headers['content-encoding'] = encoding;
    headers.vary = 'Accept-Encoding';
  }
  headers['content-length'] = String(out.length);
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, headers);
  res.end(out);
}

/**
 * Sends an HTML HTTP response with CSP/security headers, optional weak `ETag` / `304`,
 * and async Brotli (q=4, text mode) or Gzip compression.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {string} html
 * @param {{ csp?: string, etag?: boolean, minCompressBytes?: number, extraHeaders?: Record<string, string> }} [opts]
 */
export async function sendCompressedHtml(req, res, statusCode, html, opts = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const raw = Buffer.from(html, 'utf8');
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': opts.etag ? 'private, no-cache' : 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    ...(opts.csp ? { 'content-security-policy': opts.csp } : {}),
    ...(opts.extraHeaders ?? {}),
  };
  if (opts.etag && statusCode >= 200 && statusCode < 300) {
    const etag = computeWeakEtag(raw);
    headers.etag = etag;
    headers.vary = 'Accept-Encoding';
    if (matchesIfNoneMatch(req, etag)) {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      res.writeHead(304, {
        etag,
        vary: 'Accept-Encoding',
        'cache-control': headers['cache-control'],
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        ...(opts.csp ? { 'content-security-policy': opts.csp } : {}),
      });
      res.end();
      return;
    }
  }
  const { body: out, encoding } = await compressPayload(raw, req.headers['accept-encoding'], {
    minCompressBytes: opts.minCompressBytes ?? 512,
    textMode: true,
  });
  if (encoding) {
    headers['content-encoding'] = encoding;
    headers.vary = 'Accept-Encoding';
  }
  headers['content-length'] = String(out.length);
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, headers);
  res.end(out);
}

/**
 * Reads an incoming HTTP request body as a raw `Buffer` up to `maxBytes`, throwing
 * {@link PayloadTooLargeError} if exceeded. Used for exact HMAC-SHA256 verification.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @param {{ tooLargeMessage?: string, disconnectMessage?: string, destroyOnOverflow?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function readBoundedRawBody(req, maxBytes = 2 * 1024 * 1024, opts = {}) {
  const tooLargeMessage = opts.tooLargeMessage ?? 'Request body exceeds maximum allowed size.';
  const disconnectMessage = opts.disconnectMessage ?? 'Client disconnected before completing request body';
  const destroyOnOverflow = opts.destroyOnOverflow ?? false;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let settled = false;
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      req.removeListener?.('data', onData);
      req.removeListener?.('end', onEnd);
      req.removeListener?.('error', onError);
      req.removeListener?.('close', onClose);
    };
    const finish = (/** @type {Error | null} */ err, /** @type {Buffer} */ value = Buffer.alloc(0)) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const timeoutErr = new Error('Request body read timed out.');
        /** @type {Error & { statusCode?: number }} */ (timeoutErr).statusCode = 408;
        finish(timeoutErr);
        try {
          req.destroy();
        } catch {
          // Ignore stream destroy errors.
        }
      }, timeoutMs);
    }

    const onData = (/** @type {Buffer | string} */ chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        finish(new PayloadTooLargeError(tooLargeMessage, maxBytes));
        if (destroyOnOverflow) {
          try {
            req.destroy();
          } catch {
            // Ignore stream destroy errors.
          }
        } else {
          try {
            req.pause?.();
          } catch {
            // Ignore stream pause errors.
          }
        }
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks));
    const onError = (/** @type {unknown} */ err) => finish(err instanceof Error ? err : new Error(String(err)));
    const onClose = () => {
      if (!settled) {
        finish(new Error(disconnectMessage));
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

/**
 * Reads an incoming HTTP request body up to `maxBytes` as a UTF-8 string, throwing
 * {@link PayloadTooLargeError} if exceeded.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @param {{ tooLargeMessage?: string, disconnectMessage?: string, destroyOnOverflow?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function readBoundedBody(req, maxBytes = 2 * 1024 * 1024, opts = {}) {
  const buf = await readBoundedRawBody(req, maxBytes, opts);
  return buf.toString('utf8');
}
