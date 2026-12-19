// @ts-check
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { selectResponseEncoding } from './mcp-transport.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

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
 * Sends a JSON HTTP response with standard security headers.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {Record<string, string>} [extraHeaders]
 */
export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...DEFAULT_SECURITY_HEADERS,
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(body);
}

/**
 * Sends a JSON HTTP response with standard security headers and optional Brotli/Gzip
 * compression when the serialized UTF-8 payload is at least `minCompressBytes`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {{ minCompressBytes?: number, extraHeaders?: Record<string, string> }} [opts]
 */
export async function sendCompressedJson(req, res, statusCode, payload, opts = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const minCompressBytes = opts.minCompressBytes ?? 512;
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const encoding = raw.length >= minCompressBytes ? selectResponseEncoding(req.headers['accept-encoding']) : null;
  /** @type {Record<string, string>} */
  const headers = {
    ...DEFAULT_SECURITY_HEADERS,
    ...(opts.extraHeaders ?? {}),
    'content-type': 'application/json; charset=utf-8',
  };
  let out = raw;
  if (encoding === 'br') {
    out = await brotliCompressAsync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    headers['content-encoding'] = 'br';
    headers.vary = 'Accept-Encoding';
  } else if (encoding === 'gzip') {
    out = await gzipAsync(raw, { level: 6 });
    headers['content-encoding'] = 'gzip';
    headers.vary = 'Accept-Encoding';
  }
  headers['content-length'] = String(out.length);
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, headers);
  res.end(out);
}

/**
 * Reads an incoming HTTP request body up to `maxBytes`, throwing {@link PayloadTooLargeError}
 * if exceeded and pausing (or destroying when `destroyOnOverflow` is true) the request stream.
 * Rejects with a 408 error and destroys the stream if reading stalls past `timeoutMs`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @param {{ tooLargeMessage?: string, disconnectMessage?: string, destroyOnOverflow?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function readBoundedBody(req, maxBytes = 2 * 1024 * 1024, opts = {}) {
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
    const finish = (/** @type {Error | null} */ err, /** @type {string} */ value = '') => {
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
      timer.unref?.();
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
    const onEnd = () => finish(null, Buffer.concat(chunks).toString('utf8'));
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
