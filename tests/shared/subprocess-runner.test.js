// @ts-check
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  assertNoControlChars,
  assertSafeCliArg,
  expandHomePath,
  hasControlChars,
  isUncOrNetworkPath,
  runStreamingSubprocess,
} from '../../src/shared/subprocess-runner.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('subprocess-runner validation helpers', () => {
  it('hasControlChars and assertNoControlChars reject ASCII control chars (<32 or 127)', () => {
    assert.equal(hasControlChars('hello world'), false);
    assert.equal(hasControlChars('héllo 日本語 🚀'), false);
    assert.equal(hasControlChars('line1\nline2'), true);
    assert.equal(hasControlChars('col1\tcol2'), true);
    assert.equal(hasControlChars('cr\r'), true);
    assert.equal(hasControlChars('nul\x00byte'), true);
    assert.equal(hasControlChars('del\x7f'), true);

    assert.equal(assertNoControlChars('safe-value', 'field'), 'safe-value');
    assert.throws(() => assertNoControlChars('bad\nvalue', 'myField'), /Invalid control characters in "myField"/);
  });

  it('assertSafeCliArg rejects empty strings, leading dashes, and control chars', () => {
    assert.equal(assertSafeCliArg('file.txt', 'path'), 'file.txt');
    assert.throws(() => assertSafeCliArg('', 'target'), /Missing required CLI argument "target"/);
    assert.throws(() => assertSafeCliArg('--exec=sh', 'target'), /must not start with "-"/);
    assert.throws(() => assertSafeCliArg('-rf', 'target'), /must not start with "-"/);
    assert.throws(() => assertSafeCliArg('bad\rarg', 'target'), /Invalid control characters/);
  });

  it('isUncOrNetworkPath and expandHomePath handle home expansion, quotes, and reject UNC paths', () => {
    assert.equal(isUncOrNetworkPath('\\\\server\\share\\file'), true);
    assert.equal(isUncOrNetworkPath('//server/share/file'), true);
    assert.equal(isUncOrNetworkPath('  //server/share '), true);
    assert.equal(isUncOrNetworkPath('/home/alice/.ssh/id_ed25519'), false);
    assert.equal(isUncOrNetworkPath('C:\\Users\\alice\\.ssh\\id_ed25519'), false);

    const customHome = path.join(os.tmpdir(), 'custom-home');
    assert.equal(expandHomePath('', customHome), '');
    assert.equal(expandHomePath('~', customHome), customHome);
    assert.equal(expandHomePath('~/.ssh/id_ed25519', customHome), path.join(customHome, '.ssh/id_ed25519'));
    assert.equal(expandHomePath('"~/keys/my key"', customHome), path.join(customHome, 'keys/my key'));
    assert.equal(expandHomePath("'/abs/path'", customHome), '/abs/path');
    assert.throws(() => expandHomePath('\\\\evil\\share\\key', customHome), /Rejected UNC\/network path/);
    assert.throws(() => expandHomePath('"//evil/share/key"', customHome), /Rejected UNC\/network path/);
  });
});

describe('runStreamingSubprocess', () => {
  it('streams stdout and stderr with UTF-8 boundary decoding and returns exitCode 0', async (t) => {
    const cwd = await createTempDir('lmcp-subproc-', t);
    /** @type {string[]} */
    const outChunks = [];
    /** @type {string[]} */
    const errChunks = [];

    const script = [
      'const b = Buffer.from("🚀ok", "utf8");',
      'process.stdout.write(b.subarray(0, 2));',
      'setTimeout(() => {',
      '  process.stdout.write(b.subarray(2));',
      '  process.stderr.write("err-msg");',
      '}, 20);',
    ].join('\n');

    const res = await runStreamingSubprocess(process.execPath, ['-e', script], {
      cwd,
      timeoutMs: 5_000,
      onStdout: (s) => outChunks.push(s),
      onStderr: (s) => errChunks.push(s),
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.signal, null);
    assert.equal(res.stdoutTail, '🚀ok');
    assert.equal(res.stderrTail, 'err-msg');
    assert.equal(res.truncated, false);
    assert.equal(outChunks.join(''), '🚀ok');
    assert.equal(errChunks.join(''), 'err-msg');
  });

  it('bounds tail buffers and sets truncated=true when output exceeds maxOutputBytes', async () => {
    const script = 'process.stdout.write("A".repeat(400));';
    const res = await runStreamingSubprocess(process.execPath, ['-e', script], {
      maxOutputBytes: 100,
      timeoutMs: 5_000,
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.truncated, true);
    assert.ok(Buffer.byteLength(res.stdoutTail, 'utf8') <= 100);
    assert.ok(res.stdoutTail.length > 0);
  });

  it('returns non-zero exitCode without rejecting and isolates observer callback errors', async () => {
    const res = await runStreamingSubprocess(process.execPath, ['-e', 'process.stdout.write("hi"); process.exit(7);'], {
      timeoutMs: 5_000,
      onStdout: () => {
        throw new Error('observer boom');
      },
    });
    assert.equal(res.exitCode, 7);
    assert.equal(res.stdoutTail, 'hi');
  });

  it('calls killTreeFn and rejects on timeout', async () => {
    /** @type {number[]} */
    const killedPids = [];
    await assert.rejects(
      () =>
        runStreamingSubprocess(process.execPath, ['-e', 'setTimeout(() => {}, 10000);'], {
          timeoutMs: 80,
          killTreeFn: async (pid) => {
            killedPids.push(pid);
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited.
            }
          },
        }),
      /Command timed out after 80ms/
    );
    assert.equal(killedPids.length, 1);
    assert.ok(killedPids[0] > 0);
  });

  it('rejects immediately on pre-aborted signal and kills running process on abort', async () => {
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await assert.rejects(
      () => runStreamingSubprocess(process.execPath, ['-e', 'console.log(1)'], { signal: alreadyAborted.signal }),
      /Command aborted by caller/
    );

    const ac = new AbortController();
    /** @type {number[]} */
    const killedPids = [];
    const promise = runStreamingSubprocess(process.execPath, ['-e', 'setTimeout(() => {}, 10000);'], {
      signal: ac.signal,
      timeoutMs: 5_000,
      killTreeFn: async (pid) => {
        killedPids.push(pid);
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      },
    });
    setTimeout(() => ac.abort(), 60);
    await assert.rejects(() => promise, /Command aborted by caller/);
    assert.equal(killedPids.length, 1);
  });
});
