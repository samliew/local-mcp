// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { PassThrough } from 'node:stream';
import {
  DEFAULT_SECURITY_HEADERS,
  PayloadTooLargeError,
  readBoundedBody,
  sendCompressedJson,
  sendJson,
} from '../../src/shared/http-utils.js';

/**
 * Creates a mock ServerResponse capturing writeHead/end calls.
 */
function createMockRes() {
  /** @type {number | null} */
  let statusCode = null;
  /** @type {Record<string, string | number | string[]> | null} */
  let headers = null;
  /** @type {Buffer[]} */
  const chunks = [];
  const raw = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    /** @param {number} code @param {Record<string, string | number | string[]>} hdrs */
    writeHead(code, hdrs) {
      statusCode = code;
      headers = hdrs;
      raw.headersSent = true;
    },
    /** @param {Buffer | string} chunk */
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    /** @param {Buffer | string} [chunk] */
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      raw.writableEnded = true;
    },
  };
  const res = /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (raw));
  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBodyBuffer: () => Buffer.concat(chunks),
    getBodyText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('http-utils', () => {
  it('sendJson applies DEFAULT_SECURITY_HEADERS and skips closed/sent responses', () => {
    const m = createMockRes();
    sendJson(m.res, 200, { ok: true }, { 'x-custom': 'yes' });
    assert.equal(m.getStatus(), 200);
    assert.equal(m.getHeaders()?.['x-content-type-options'], DEFAULT_SECURITY_HEADERS['x-content-type-options']);
    assert.equal(m.getHeaders()?.['cache-control'], DEFAULT_SECURITY_HEADERS['cache-control']);
    assert.equal(m.getHeaders()?.['x-frame-options'], DEFAULT_SECURITY_HEADERS['x-frame-options']);
    assert.equal(m.getHeaders()?.['x-custom'], 'yes');
    assert.deepEqual(JSON.parse(m.getBodyText()), { ok: true });

    // No-op when already ended
    sendJson(m.res, 500, { ok: false });
    assert.equal(m.getStatus(), 200);
  });

  it('sendCompressedJson supports br, gzip, and uncompressed payloads', async () => {
    const bigPayload = { data: 'x'.repeat(1024) };

    const brReq = /** @type {import('node:http').IncomingMessage} */ (
      /** @type {unknown} */ ({
        headers: { 'accept-encoding': 'br, gzip;q=0.5' },
      })
    );
    const brRes = createMockRes();
    await sendCompressedJson(brReq, brRes.res, 200, bigPayload);
    assert.equal(brRes.getHeaders()?.['content-encoding'], 'br');
    assert.equal(brRes.getHeaders()?.['x-content-type-options'], 'nosniff');
    assert.equal(brRes.getHeaders()?.['cache-control'], 'no-store');

    const gzReq = /** @type {import('node:http').IncomingMessage} */ (
      /** @type {unknown} */ ({
        headers: { 'accept-encoding': 'gzip' },
      })
    );
    const gzRes = createMockRes();
    await sendCompressedJson(gzReq, gzRes.res, 200, bigPayload);
    assert.equal(gzRes.getHeaders()?.['content-encoding'], 'gzip');

    const plainReq = /** @type {import('node:http').IncomingMessage} */ (
      /** @type {unknown} */ ({
        headers: {},
      })
    );
    const plainRes = createMockRes();
    await sendCompressedJson(plainReq, plainRes.res, 200, { small: 1 });
    assert.equal(plainRes.getHeaders()?.['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(plainRes.getBodyText()), { small: 1 });
  });

  it('readBoundedBody reads valid bodies, rejects overflow with PayloadTooLargeError, and handles early close', async () => {
    const stream = new PassThrough();
    const req = /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (stream));
    const p = readBoundedBody(req, 64);
    stream.write('{"hello":');
    stream.write('"world"}');
    stream.end();
    assert.equal(await p, '{"hello":"world"}');

    const overStream = new PassThrough();
    let destroyed = false;
    const overReq = /** @type {import('node:http').IncomingMessage} */ (
      /** @type {unknown} */ (
        Object.assign(overStream, {
          destroy() {
            destroyed = true;
            overStream.destroy();
          },
        })
      )
    );
    const overP = readBoundedBody(overReq, 10, { destroyOnOverflow: true });
    overStream.write('01234567890');
    await assert.rejects(overP, (err) => err instanceof PayloadTooLargeError && err.statusCode === 413);
    assert.equal(destroyed, true);

    const closedStream = new PassThrough();
    const closedReq = /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (closedStream));
    const closedP = readBoundedBody(closedReq, 64);
    closedStream.destroy();
    await assert.rejects(closedP, /disconnected before completing/i);
  });

  it('over HTTP server emits security headers on error and body-limit responses', async () => {
    const srv = http.createServer(async (req, res) => {
      try {
        await readBoundedBody(req, 16);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        const code = err instanceof PayloadTooLargeError ? 413 : 400;
        sendJson(res, code, { error: err instanceof Error ? err.message : 'Bad request' });
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
    try {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const bigResp = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        body: 'a'.repeat(100),
      });
      assert.equal(bigResp.status, 413);
      assert.equal(bigResp.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(bigResp.headers.get('cache-control'), 'no-store');
      assert.equal(bigResp.headers.get('x-frame-options'), 'DENY');
    } finally {
      await new Promise((r) => srv.close(() => r(undefined)));
    }
  });
});
