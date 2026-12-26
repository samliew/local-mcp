// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  appendBoundedUtf8Buffer,
  attachPreAuthGuard,
  createNdjsonParser,
  hardenPrivateDir,
  writeNdjson,
} from '../../src/shared/ndjson-ipc.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('ndjson-ipc', () => {
  it('createNdjsonParser parses split UTF-8 multi-byte chunks and flushes trailing line on end()', () => {
    /** @type {any[]} */
    const messages = [];
    /** @type {Error[]} */
    const errors = [];
    const parser = createNdjsonParser((msg) => messages.push(msg), {
      onError: (err) => errors.push(err),
    });

    const first = Buffer.from('{"text":"héllo 🚀"}\n{"last":"日本語', 'utf8');
    const second = Buffer.from('"}\n{"trailing":true}', 'utf8');
    // Split right inside the 4-byte emoji UTF-8 sequence (and inside multi-byte CJK)
    const splitAt = first.indexOf(Buffer.from('🚀', 'utf8')) + 2;

    parser.push(first.subarray(0, splitAt));
    parser.push(first.subarray(splitAt));
    parser.push(new Uint8Array(second));
    parser.push('\n');
    parser.push(Buffer.from('{"noNewline":123}', 'utf8'));
    parser.push(/** @type {any} */ (null));
    parser.end();

    assert.equal(errors.length, 0);
    assert.deepEqual(messages, [{ text: 'héllo 🚀' }, { last: '日本語' }, { trailing: true }, { noNewline: 123 }]);
  });

  it('createNdjsonParser enforces maxLineBytes in UTF-8 bytes and recovers after overflow', () => {
    /** @type {any[]} */
    const messages = [];
    /** @type {Error[]} */
    const errors = [];
    // 10 emojis = 10 UTF-16 surrogate pairs (20 code units) but 40 UTF-8 bytes
    const parser = createNdjsonParser((msg) => messages.push(msg), {
      maxLineBytes: 30,
      onError: (err) => errors.push(err),
    });

    parser.push(JSON.stringify({ e: '🚀🚀🚀🚀🚀' }));
    parser.push('more-overflow-bytes\n');
    parser.push('{invalid-json}\n');
    parser.push('   \n');
    parser.push('{"ok":true}\n');

    assert.equal(errors.length, 2);
    assert.match(errors[0].message, /maximum allowed size/i);
    assert.deepEqual(messages, [{ ok: true }]);

    // Trailing oversized line without newline reports error on end()
    /** @type {any[]} */
    const messages2 = [];
    /** @type {Error[]} */
    const errors2 = [];
    const parser2 = createNdjsonParser((msg) => messages2.push(msg), {
      maxLineBytes: 10,
      onError: (err) => errors2.push(err),
    });
    parser2.push('{"a":"éééé"}');
    parser2.end();
    assert.equal(messages2.length, 0);
    assert.equal(errors2.length, 1);

    // reset() clears buffered partial line
    parser2.push('{"partial":');
    parser2.reset();
    parser2.push('{"x":1}');
    parser2.end();
    assert.deepEqual(messages2, [{ x: 1 }]);
  });

  it('writeNdjson writes JSON lines safely and handles unavailable/unserializable streams', () => {
    /** @type {string[]} */
    const written = [];
    const stream = {
      destroyed: false,
      writable: true,
      /** @param {string} chunk */
      write(chunk) {
        written.push(chunk);
        return true;
      },
    };

    assert.equal(writeNdjson(stream, { a: 1 }), true);
    assert.deepEqual(written, ['{"a":1}\n']);

    assert.equal(writeNdjson(stream, undefined), false);
    /** @type {any} */
    const cyclic = {};
    cyclic.self = cyclic;
    assert.equal(writeNdjson(stream, cyclic), false);

    assert.equal(writeNdjson(null, { a: 1 }), false);
    assert.equal(writeNdjson({ destroyed: true, writable: true, write: () => true }, { a: 1 }), false);
    assert.equal(writeNdjson({ destroyed: false, writable: false, write: () => true }, { a: 1 }), false);
  });

  it('attachPreAuthGuard enforces maxPreAuth, destroys idle sockets, and cleans up on auth', async () => {
    class MockSocket extends EventEmitter {
      constructor() {
        super();
        this.destroyed = false;
      }
      destroy() {
        this.destroyed = true;
        this.emit('close');
      }
    }

    const preAuthSet = new Set();
    const s1 = new MockSocket();
    const g1 = attachPreAuthGuard(s1, { preAuthSet, maxPreAuth: 2, timeoutMs: 200 });
    assert.equal(preAuthSet.size, 1);

    const s2 = new MockSocket();
    let timedOut = false;
    await new Promise((resolve) => {
      attachPreAuthGuard(s2, {
        preAuthSet,
        maxPreAuth: 2,
        timeoutMs: 30,
        onTimeout: () => {
          timedOut = true;
          resolve(undefined);
        },
      });
      assert.equal(preAuthSet.size, 2);

      // Third socket exceeds maxPreAuth and is destroyed immediately
      const s3 = new MockSocket();
      const g3 = attachPreAuthGuard(s3, { preAuthSet, maxPreAuth: 2, timeoutMs: 200 });
      assert.equal(s3.destroyed, true);
      g3.markAuthenticated();
    });

    assert.equal(timedOut, true);
    assert.equal(s2.destroyed, true);
    assert.equal(preAuthSet.size, 1);

    g1.markAuthenticated();
    assert.equal(preAuthSet.size, 0);
    assert.equal(s1.destroyed, false);
  });

  it('hardenPrivateDir enforces 0o700 on POSIX (including pre-existing dirs) and icacls on Windows', async (t) => {
    const tmp = await createTempDir('lmcp-ndjson-', t);

    if (process.platform !== 'win32') {
      const existingDir = path.join(tmp, 'existing-dir');
      await mkdir(existingDir, { mode: 0o755 });
      await hardenPrivateDir(existingDir);
      const st = await stat(existingDir);
      assert.equal(st.mode & 0o777, 0o700);
    }

    const winDir = path.join(tmp, 'win-acl-dir');
    /** @type {Array<{ file: string, args: string[] }>} */
    const calls = [];
    await hardenPrivateDir(winDir, {
      platform: 'win32',
      username: 'alice',
      execFileAsync: async (file, args) => {
        calls.push({ file, args });
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'icacls.exe');
    assert.deepEqual(calls[0].args, [
      winDir,
      '/inheritance:r',
      '/grant:r',
      'alice:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '*S-1-5-18:(OI)(CI)F',
    ]);

    await assert.rejects(
      () =>
        hardenPrivateDir(winDir, {
          platform: 'win32',
          username: 'alice',
          execFileAsync: async () => {
            throw new Error('access denied');
          },
        }),
      /Failed to harden private directory ACLs: access denied/
    );
  });

  it('appendBoundedUtf8Buffer trims from the front on valid UTF-8 character boundaries', () => {
    assert.deepEqual(appendBoundedUtf8Buffer('abc', 'def', 10), {
      buffer: 'abcdef',
      bufferBytes: 6,
      droppedChars: 0,
    });

    assert.deepEqual(appendBoundedUtf8Buffer('abc', 'def', 0), {
      buffer: '',
      bufferBytes: 0,
      droppedChars: 6,
    });

    // Multi-byte UTF-8 emojis (4 bytes each)
    const input = '😀😁😂😃😄😅😆😇😈😉'; // 40 bytes, 20 UTF-16 code units
    const res = appendBoundedUtf8Buffer('', input, 20);
    assert.ok(res.bufferBytes <= 20);
    assert.equal(res.bufferBytes, Buffer.byteLength(res.buffer, 'utf8'));
    assert.ok(!res.buffer.includes('\uFFFD'), 'Should never split a multi-byte UTF-8 character');
    assert.ok(input.endsWith(res.buffer));
    assert.equal(res.droppedChars, input.length - res.buffer.length);
  });
});
