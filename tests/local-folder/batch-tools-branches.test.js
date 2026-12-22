// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';
import { createBatchTools } from '../../src/local-folder/tools/batch-tools.js';

/**
 * Builds a minimal mock context for testing `createBatchTools()` handlers directly.
 *
 * @param {string} rootDir
 * @param {{ readOnly?: boolean }} [opts]
 */
function makeBatchHarness(rootDir, opts = {}) {
  let readOnly = opts.readOnly ?? false;
  const mounts = new MountManager();
  const mount = mounts.addMount(rootDir, { readOnly: false });
  const snapshots = new SnapshotStore({ dbPath: path.join(rootDir, '.snapshots-batch.db') });
  const tools = createBatchTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const ctx = {
    mounts,
    snapshots,
    getSecurity: () => ({
      readOnly,
      secretGuardEnabled: true,
      requireWriteApproval: false,
      shellEnabled: false,
    }),
    approvalRequired: false,
    requestApproval: undefined,
    reportProgress: () => {},
    signal: undefined,
  };
  return {
    byName,
    ctx,
    mount,
    snapshots,
    setReadOnly: (/** @type {boolean} */ v) => {
      readOnly = v;
    },
  };
}

describe('local-folder batch-tools branch coverage', () => {
  it('covers batch_edit validation, stop-on-error, continueOnError, and abort', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-edit-')));
    const { byName, ctx, mount, snapshots } = makeBatchHarness(tmpDir);
    try {
      await writeFile(path.join(tmpDir, 'a.txt'), 'foo bar\n', 'utf8');
      await writeFile(path.join(tmpDir, 'b.txt'), 'hello world\n', 'utf8');
      const batchEdit = /** @type {any} */ (byName.get('batch_edit'));

      await assert.rejects(() => batchEdit.handler({ files: [] }, ctx), /non-empty array/i);
      await assert.rejects(
        () => batchEdit.handler({ files: Array.from({ length: 51 }, () => ({ path: 'a.txt' })) }, ctx),
        /at most 50/i
      );

      // Stop on first error
      const stopRes = await batchEdit.handler(
        {
          files: [
            { mount: mount.name, path: 'missing.txt', oldText: 'x', newText: 'y' },
            { mount: mount.name, path: 'a.txt', oldText: 'foo', newText: 'baz' },
          ],
          continueOnError: false,
        },
        ctx
      );
      assert.equal(stopRes.ok, false);
      assert.equal(stopRes.results.length, 1);

      // Continue on error
      const contRes = await batchEdit.handler(
        {
          files: [
            { mount: mount.name, path: 'missing.txt', oldText: 'x', newText: 'y' },
            { mount: mount.name, path: 'a.txt', oldText: 'foo', newText: 'baz' },
          ],
          continueOnError: true,
        },
        ctx
      );
      assert.equal(contRes.ok, false);
      assert.equal(contRes.applied, 1);
      assert.equal(contRes.failed, 1);

      // Abort signal
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () =>
          batchEdit.handler(
            { files: [{ mount: mount.name, path: 'b.txt', oldText: 'hello', newText: 'hi' }] },
            { ...ctx, signal: ac.signal }
          ),
        /cancelled/i
      );
    } finally {
      snapshots.close?.();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('covers batch_search validation, glob/text/regex/unsupported types, budget truncation, and abort', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-srch-')));
    const { byName, ctx, mount, snapshots } = makeBatchHarness(tmpDir);
    try {
      await writeFile(path.join(tmpDir, 'alpha.js'), 'export function greet() { return "hello"; }\n', 'utf8');
      await writeFile(path.join(tmpDir, 'beta.js'), 'export const val = 42;\n', 'utf8');
      const batchSearch = /** @type {any} */ (byName.get('batch_search'));

      await assert.rejects(() => batchSearch.handler({ queries: [] }, ctx), /non-empty array/i);
      await assert.rejects(
        () => batchSearch.handler({ queries: Array.from({ length: 21 }, () => ({ type: 'text', pattern: 'a' })) }, ctx),
        /at most 20/i
      );

      const res = await batchSearch.handler(
        {
          mount: mount.name,
          maxChars: 200,
          queries: [
            { type: 'glob', pattern: '.js', maxResults: 5 },
            { type: 'text', pattern: 'hello', caseSensitive: true, contextLines: 0 },
            { type: 'regex', pattern: 'val = \\d+' },
            { type: 'bogus', pattern: 'x' },
            { type: 'regex', pattern: '[unclosed' },
          ],
        },
        ctx
      );
      assert.equal(res.ok, true);
      assert.equal(res.truncated, true);

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () =>
          batchSearch.handler(
            { mount: mount.name, queries: [{ type: 'text', pattern: 'hello' }] },
            { ...ctx, signal: ac.signal }
          ),
        /cancelled/i
      );
    } finally {
      snapshots.close?.();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('covers read_slices outlines, slices, lineRanges, symbols, secret/binary/dir errors, batch_stat, list_directories, and batch_file_ops', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-all-')));
    const { byName, ctx, mount, snapshots, setReadOnly } = makeBatchHarness(tmpDir);
    try {
      await mkdir(path.join(tmpDir, 'sub'), { recursive: true });
      await writeFile(path.join(tmpDir, 'sub', 'code.js'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
      await writeFile(path.join(tmpDir, 'bin.dat'), Buffer.from([0x01, 0x00, 0x02]));
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');

      // read_slices across outlines, slices, lineRanges (valid + invalid), symbols, dir, binary, secret
      const readSlices = /** @type {any} */ (byName.get('read_slices'));
      const sliceRes = await readSlices.handler(
        {
          mount: mount.name,
          outlines: ['sub/code.js', 'missing.js'],
          slices: [
            { path: 'sub/code.js', ranges: [[1, 2]] },
            { path: 'sub', ranges: [[1, 1]] },
            { path: 'bin.dat', ranges: [[1, 1]] },
            { path: '.env', ranges: [[1, 1]] },
          ],
          lineRanges: ['sub/code.js:1-3', 'invalid-spec', 'sub/code.js:bad'],
          symbols: [
            { path: 'sub/code.js', symbol: 'add' },
            { path: 'missing.js', symbol: 'nope' },
          ],
          maxBytes: 4096,
        },
        ctx
      );
      assert.equal(sliceRes.outlines.length, 2);
      assert.ok(sliceRes.slices.some((/** @type {any} */ s) => s.ok === true));
      assert.ok(sliceRes.slices.some((/** @type {any} */ s) => s.ok === false));
      assert.equal(sliceRes.symbols.length, 2);

      // batch_stat validation + mixed results (file, dir, missing, secret, bad mount)
      const batchStat = /** @type {any} */ (byName.get('batch_stat'));
      await assert.rejects(() => batchStat.handler({ paths: [] }, ctx), /non-empty array/i);
      await assert.rejects(
        () => batchStat.handler({ paths: Array.from({ length: 51 }, () => 'sub') }, ctx),
        /at most 50/i
      );
      const statRes = await batchStat.handler(
        { mount: mount.name, paths: ['sub/code.js', 'sub', 'nope.txt', '.env'] },
        ctx
      );
      assert.equal(statRes.entries.length, 4);
      assert.equal(statRes.entries[3].secretBlocked, true);

      // list_directories validation + truncation + error capture
      const listDirs = /** @type {any} */ (byName.get('list_directories'));
      await assert.rejects(() => listDirs.handler({ paths: [] }, ctx), /non-empty array/i);
      await assert.rejects(
        () => listDirs.handler({ paths: Array.from({ length: 21 }, () => '.') }, ctx),
        /at most 20/i
      );
      const dirsRes = await listDirs.handler(
        { mount: mount.name, paths: ['.', 'nonexistent'], maxEntriesPerDir: 1 },
        ctx
      );
      assert.equal(dirsRes.directories.length, 2);
      assert.equal(dirsRes.directories[0].truncated, true);
      assert.ok(dirsRes.directories[1].error);

      // batch_file_ops: Read-Only, validation, mkdir/move/delete/unsupported/missing-dest, continueOnError, abort
      const batchOps = /** @type {any} */ (byName.get('batch_file_ops'));
      setReadOnly(true);
      await assert.rejects(() => batchOps.handler({ ops: [{ op: 'mkdir', path: 'd' }] }, ctx), /Read-Only/i);
      setReadOnly(false);

      await assert.rejects(() => batchOps.handler({ ops: [] }, ctx), /non-empty array/i);
      await assert.rejects(
        () => batchOps.handler({ ops: Array.from({ length: 51 }, () => ({ op: 'mkdir', path: 'x' })) }, ctx),
        /at most 50/i
      );

      await writeFile(path.join(tmpDir, 'm.txt'), 'move me', 'utf8');
      const opsRes = await batchOps.handler(
        {
          continueOnError: true,
          ops: [
            { op: 'mkdir', mount: mount.name, path: 'created' },
            { op: 'move', mount: mount.name, path: 'm.txt', destination: 'created/m2.txt' },
            { op: 'move', mount: mount.name, path: 'm.txt' },
            { op: 'delete', mount: mount.name, path: 'created/m2.txt', recursive: false },
            { op: 'bogus', mount: mount.name, path: 'x' },
          ],
        },
        ctx
      );
      assert.equal(opsRes.applied, 3);
      assert.equal(opsRes.failed, 2);

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => batchOps.handler({ ops: [{ op: 'mkdir', mount: mount.name, path: 'z' }] }, { ...ctx, signal: ac.signal }),
        /cancelled/i
      );
    } finally {
      snapshots.close?.();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
