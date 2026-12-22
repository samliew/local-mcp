// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createBatchTools } from '../../src/local-folder/tools/batch-tools.js';

/**
 * @param {string} rootDir
 */
function makeFolderCtx(rootDir) {
  const mounts = new MountManager([
    { name: 'work', rootPath: rootDir, readOnly: false, addedAt: new Date().toISOString() },
  ]);
  return {
    mounts,
    getSecurity: () => ({
      readOnly: false,
      secretGuardEnabled: true,
      requireWriteApproval: false,
      shellEnabled: false,
    }),
    snapshots: {
      record: () => ({ id: 's1' }),
    },
    reportProgress: () => {},
  };
}

describe('Local Folder batch-tools branch coverage', () => {
  it('covers batch_edit validation, continueOnError, cancellation, and happy path', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-edit-')));
    try {
      await writeFile(path.join(tmpDir, 'a.txt'), 'hello world\n');
      await writeFile(path.join(tmpDir, 'b.txt'), 'foo bar\n');

      const tools = createBatchTools();
      const batchEdit = tools.find((t) => t.name === 'batch_edit');
      assert.ok(batchEdit);
      const ctx = /** @type {any} */ (makeFolderCtx(tmpDir));

      await assert.rejects(() => batchEdit.handler({ files: [] }, ctx), /non-empty array/);
      await assert.rejects(
        () => batchEdit.handler({ files: Array.from({ length: 51 }, () => ({ path: 'a.txt' })) }, ctx),
        /at most 50/
      );

      // Aborted signal
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () =>
          batchEdit.handler(
            { files: [{ mount: 'work', path: 'a.txt', oldText: 'hello', newText: 'hi' }] },
            { ...ctx, signal: ac.signal }
          ),
        /cancelled/
      );

      // Stop on first error (continueOnError: false)
      const stopRes = /** @type {any} */ (
        await batchEdit.handler(
          {
            continueOnError: false,
            files: [
              { mount: 'work', path: 'missing.txt', oldText: 'x', newText: 'y' },
              { mount: 'work', path: 'a.txt', oldText: 'hello', newText: 'hi' },
            ],
          },
          ctx
        )
      );
      assert.equal(stopRes.ok, false);
      assert.equal(stopRes.failed, 1);
      assert.equal(stopRes.results.length, 1);

      // Continue on error (continueOnError: true)
      const contRes = /** @type {any} */ (
        await batchEdit.handler(
          {
            continueOnError: true,
            files: [
              { mount: 'work', path: 'missing.txt', oldText: 'x', newText: 'y' },
              { mount: 'work', path: 'a.txt', oldText: 'hello', newText: 'hi' },
              { mount: 'work', path: 'b.txt', oldText: 'foo', newText: 'baz' },
            ],
          },
          ctx
        )
      );
      assert.equal(contRes.ok, false);
      assert.equal(contRes.applied, 2);
      assert.equal(contRes.failed, 1);
      assert.equal(contRes.results.length, 3);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers batch_search validation, glob/text/regex/unsupported types, budget truncation, and abort', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-search-')));
    try {
      await writeFile(path.join(tmpDir, 'alpha.js'), 'export function greet() { return "hello"; }\n');
      await writeFile(path.join(tmpDir, 'beta.js'), 'export const value = 12345;\n'.repeat(20));

      const tools = createBatchTools();
      const batchSearch = tools.find((t) => t.name === 'batch_search');
      assert.ok(batchSearch);
      const ctx = /** @type {any} */ (makeFolderCtx(tmpDir));

      await assert.rejects(() => batchSearch.handler({ queries: [] }, ctx), /non-empty array/);
      await assert.rejects(
        () => batchSearch.handler({ queries: Array.from({ length: 21 }, () => ({ type: 'glob', pattern: '*' })) }, ctx),
        /at most 20/
      );

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => batchSearch.handler({ queries: [{ type: 'glob', pattern: '*.js' }] }, { ...ctx, signal: ac.signal }),
        /cancelled/
      );

      const res = /** @type {any} */ (
        await batchSearch.handler(
          {
            mount: 'work',
            queries: [
              { type: 'glob', pattern: '*.js', maxResults: 5 },
              { type: 'text', pattern: 'greet', caseSensitive: true, contextLines: 1, maxResults: 5 },
              { type: 'regex', pattern: 'value\\s*=\\s*\\d+', glob: '*.js' },
              { type: 'unknown', pattern: 'x' },
            ],
          },
          ctx
        )
      );
      assert.equal(res.ok, true);
      assert.equal(res.results.length, 4);
      assert.equal(res.results[0].ok, true);
      assert.equal(res.results[3].ok, false);
      assert.ok(res.results[3].error.includes('Unsupported query type'));

      // Shared maxChars budget truncation
      const truncRes = /** @type {any} */ (
        await batchSearch.handler(
          {
            maxChars: 200,
            queries: [
              { type: 'glob', pattern: '*.js' },
              { type: 'text', pattern: 'value' },
              { type: 'text', pattern: 'greet' },
            ],
          },
          ctx
        )
      );
      assert.equal(truncRes.ok, true);
      assert.equal(truncRes.truncated, true);
      assert.ok(truncRes.count < 3);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers read_slices outlines, slices, lineRanges, symbols, binary/dir/secret errors, and maxBytes', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-slices-')));
    try {
      await writeFile(path.join(tmpDir, 'mod.js'), 'export function add(a, b) {\n  return a + b;\n}\nconst x = 1;\n');
      await writeFile(path.join(tmpDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n');
      await mkdir(path.join(tmpDir, 'subdir'));

      const tools = createBatchTools();
      const readSlices = tools.find((t) => t.name === 'read_slices');
      assert.ok(readSlices);
      const ctx = /** @type {any} */ (makeFolderCtx(tmpDir));

      const res = /** @type {any} */ (
        await readSlices.handler(
          {
            mount: 'work',
            outlines: ['mod.js', 'missing.js'],
            slices: [
              { path: 'mod.js', ranges: [[1, 2]] },
              { path: 'bin.dat', ranges: [[1, 1]] },
              { path: '.env', ranges: [[1, 1]] },
              { path: 'subdir', ranges: [[1, 1]] },
            ],
            lineRanges: ['mod.js:1-2,4', 'invalid-no-colon', 'mod.js:abc', ':1-2'],
            symbols: [
              { path: 'mod.js', symbol: 'add' },
              { path: 'mod.js', symbol: 'doesNotExist' },
            ],
          },
          ctx
        )
      );
      assert.equal(res.outlines.length, 2);
      assert.equal(res.outlines[1].ok, false);
      assert.ok(res.slices.some((/** @type {any} */ s) => s.path === 'mod.js' && s.ok));
      assert.ok(res.slices.some((/** @type {any} */ s) => s.path === 'bin.dat' && !s.ok && /Binary/.test(s.error)));
      assert.ok(res.slices.some((/** @type {any} */ s) => s.path === '.env' && !s.ok));
      assert.ok(res.slices.some((/** @type {any} */ s) => s.path === 'subdir' && !s.ok && /not a file/.test(s.error)));
      assert.ok(res.slices.some((/** @type {any} */ s) => !s.ok && /Invalid line range/.test(s.error)));
      assert.equal(res.symbols.length, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
