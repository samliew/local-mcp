// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  compressPayload,
  computeWeakEtag,
  matchesIfNoneMatch,
  PayloadTooLargeError,
  readBoundedRawBody,
  sendCompressedHtml,
  sendCompressedJson,
} from '../../src/shared/http-utils.js';

function createMockRes() {
  /** @type {{ statusCode: number, headers: Record<string, string>, chunks: Buffer[], ended: boolean }} */
  const state = { statusCode: 0, headers: {}, chunks: [], ended: false };
  const res = /** @type {any} */ ({
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(/** @type {number} */ code, /** @type {Record<string, string>} */ hdrs = {}) {
      state.statusCode = code;
      state.headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
      this.headersSent = true;
    },
    end(/** @type {Buffer | string | undefined} */ chunk) {
      if (chunk !== undefined) {
        state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      state.ended = true;
      this.writableEnded = true;
    },
  });
  return { res, state };
}

describe('http-utils compression, weak ETag, and raw body reader', () => {
  it('computes weak ETags and matches comma-separated and wildcard If-None-Match headers', () => {
    const etag = computeWeakEtag('{"ok":true}');
    assert.match(etag, /^W\/"[0-9a-f]{16}"$/);
    const strongForm = etag.slice(2);
    assert.equal(matchesIfNoneMatch({ headers: { 'if-none-match': etag } }, etag), true);
    assert.equal(matchesIfNoneMatch({ headers: { 'if-none-match': `"other", ${strongForm}` } }, etag), true);
    assert.equal(matchesIfNoneMatch({ headers: { 'if-none-match': '*' } }, etag), true);
    assert.equal(matchesIfNoneMatch({ headers: { 'if-none-match': 'W/"0000000000000000"' } }, etag), false);
  });

  it('compresses payloads with Brotli q=4 text mode and falls back to Gzip', async () => {
    const raw = Buffer.from('{"items":[' + '"hello-world",'.repeat(120) + '"end"]}', 'utf8');
    const br = await compressPayload(raw, 'gzip, deflate, br');
    assert.equal(br.encoding, 'br');
    assert.equal(zlib.brotliDecompressSync(br.body).toString('utf8'), raw.toString('utf8'));

    const gz = await compressPayload(raw, 'gzip');
    assert.equal(gz.encoding, 'gzip');
    assert.equal(zlib.gunzipSync(gz.body).toString('utf8'), raw.toString('utf8'));

    // Incompressible random bytes must not be sent with content-encoding if larger than raw
    const incompressible = crypto.randomBytes(600);
    const noGain = await compressPayload(incompressible, 'br, gzip');
    assert.equal(noGain.encoding, null);
    assert.deepEqual(noGain.body, incompressible);
  });

  it('sendCompressedJson emits weak ETag + private, no-cache and returns 304 on match', async () => {
    const payload = { ok: true, data: 'x'.repeat(1000) };
    const req1 = /** @type {any} */ ({ headers: { 'accept-encoding': 'br' } });
    const { res: res1, state: st1 } = createMockRes();
    await sendCompressedJson(req1, res1, 200, payload, { etag: true });
    assert.equal(st1.statusCode, 200);
    assert.equal(st1.headers['content-encoding'], 'br');
    assert.equal(st1.headers['cache-control'], 'private, no-cache');
    assert.equal(st1.headers.vary, 'Accept-Encoding');
    assert.ok(st1.headers.etag?.startsWith('W/"'));

    const req2 = /** @type {any} */ ({ headers: { 'accept-encoding': 'br', 'if-none-match': st1.headers.etag } });
    const { res: res2, state: st2 } = createMockRes();
    await sendCompressedJson(req2, res2, 200, payload, { etag: true });
    assert.equal(st2.statusCode, 304);
    assert.equal(st2.headers.etag, st1.headers.etag);
    assert.equal(st2.headers.vary, 'Accept-Encoding');
    assert.equal(Buffer.concat(st2.chunks).length, 0);
  });

  it('sendCompressedHtml applies CSP, Brotli compression, and 304 revalidation', async () => {
    const html = `<html><body>${'<p>Dashboard</p>'.repeat(80)}</body></html>`;
    const req1 = /** @type {any} */ ({ headers: { 'accept-encoding': 'br' } });
    const { res: res1, state: st1 } = createMockRes();
    await sendCompressedHtml(req1, res1, 200, html, { csp: "default-src 'self'", etag: true });
    assert.equal(st1.statusCode, 200);
    assert.equal(st1.headers['content-encoding'], 'br');
    assert.equal(st1.headers['content-security-policy'], "default-src 'self'");
    assert.equal(zlib.brotliDecompressSync(Buffer.concat(st1.chunks)).toString('utf8'), html);

    const req2 = /** @type {any} */ ({ headers: { 'if-none-match': st1.headers.etag } });
    const { res: res2, state: st2 } = createMockRes();
    await sendCompressedHtml(req2, res2, 200, html, { csp: "default-src 'self'", etag: true });
    assert.equal(st2.statusCode, 304);
  });

  it('readBoundedRawBody returns exact raw Buffer and rejects overflow with 413', async () => {
    const req = /** @type {any} */ (new EventEmitter());
    req.pause = () => {};
    req.destroy = () => {};
    const p = readBoundedRawBody(req, 16);
    req.emit('data', Buffer.from([0x00, 0xff, 0x41, 0x42]));
    req.emit('end');
    const buf = await p;
    assert.deepEqual(buf, Buffer.from([0x00, 0xff, 0x41, 0x42]));

    const req2 = /** @type {any} */ (new EventEmitter());
    req2.pause = () => {};
    req2.destroy = () => {};
    const p2 = readBoundedRawBody(req2, 4, { destroyOnOverflow: true });
    req2.emit('data', Buffer.from('12345'));
    await assert.rejects(p2, (err) => err instanceof PayloadTooLargeError && err.statusCode === 413);
  });
});
