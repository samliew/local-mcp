// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createFsTools, inspectSafeChild, loadGitignoreFilter } from '../../src/local-folder/tools/fs-tools.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';

/**
 * Builds a minimal mock context for testing `createFsTools()` handlers directly.
 *
 * @param {string} rootDir
 * @param {{ readOnly?: boolean, secretGuardEnabled?: boolean }} [opts]
 */
function makeFolderHarness(rootDir, opts = {}) {
  const mounts = new MountManager();
  const mount = mounts.addMount(rootDir, { readOnly: opts.readOnly ?? false });
  const snapshots = new SnapshotStore({ dbPath: path.join(rootDir, '.snapshots-test.db') });
  const tools = createFsTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const ctx = {
    mounts,
    snapshots,
    getSecurity: () => ({
      readOnly: opts.readOnly ?? false,
      secretGuardEnabled: opts.secretGuardEnabled ?? true,
      requireWriteApproval: false,
      shellEnabled: false,
    }),
    approvalRequired: false,
    requestApproval: undefined,
    signal: undefined,
  };
  return { byName, ctx, mount, snapshots };
}

describe('fs-tools branch coverage', () => {
  it('covers inspectSafeChild and loadGitignoreFilter with comments, negations, and directory rules', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-br-'));
    const tmpDir = await realpath(rawTmp);
    try {
      await mkdir(path.join(tmpDir, 'dist'), { recursive: true });
      await writeFile(path.join(tmpDir, '.gitignore'), '# comment\n\n*.log\ndist/\n!keep.log\n', 'utf8');
      await writeFile(path.join(tmpDir, 'debug.log'), 'log', 'utf8');
      await writeFile(path.join(tmpDir, 'keep.log'), 'keep', 'utf8');
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=1', 'utf8');
      await writeFile(path.join(tmpDir, 'index.js'), 'export const x = 1;\n', 'utf8');

      const isIgnored = await loadGitignoreFilter(tmpDir);
      assert.equal(isIgnored('debug.log', false), true);
      assert.equal(isIgnored('keep.log', false), false);
      assert.equal(isIgnored('dist', true), true);
      assert.equal(isIgnored('index.js', false), false);

      const safeOk = await inspectSafeChild(tmpDir, path.join(tmpDir, 'index.js'), true);
      assert.equal(safeOk.ok, true);

      const safeSecret = await inspectSafeChild(tmpDir, path.join(tmpDir, '.env'), true);
      assert.equal(safeSecret.ok, false);

      const safeMissing = await inspectSafeChild(tmpDir, path.join(tmpDir, 'nope.js'), true);
      assert.equal(safeMissing.ok, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers search_files ReDoS rejection, invalid regex, adjacent quantifiers, and literal/regex search with context', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-srch-'));
    const tmpDir = await realpath(rawTmp);
    const { byName, ctx, mount, snapshots } = makeFolderHarness(tmpDir);
    try {
      await writeFile(
        path.join(tmpDir, 'alpha.txt'),
        'line one\nneedle hit alpha\nline three\nneedle hit beta\n',
        'utf8'
      );
      await writeFile(path.join(tmpDir, 'binary.bin'), Buffer.from([0x01, 0x00, 0x02]));

      const searchTool = /** @type {any} */ (byName.get('search_files'));

      // Nested quantifier ReDoS rejection
      await assert.rejects(
        () => searchTool.handler({ mount: mount.name, query: '(a+)+', isRegex: true }, ctx),
        /nested-quantifier|rejected/i
      );

      // Adjacent unbounded quantifiers rejection
      await assert.rejects(
        () => searchTool.handler({ mount: mount.name, query: 'a++', isRegex: true }, ctx),
        /Adjacent unbounded|rejected/i
      );

      // Invalid regex syntax
      await assert.rejects(
        () => searchTool.handler({ mount: mount.name, query: '[unclosed', isRegex: true }, ctx),
        /Invalid regex/i
      );

      // Literal search with contextLines and pagination
      const page1 = await searchTool.handler(
        { mount: mount.name, query: 'needle hit', contextLines: 1, maxResults: 1 },
        ctx
      );
      assert.equal(page1.hits.length, 1);
      assert.ok(page1.nextCursor);

      const page2 = await searchTool.handler(
        { mount: mount.name, query: 'needle hit', contextLines: 1, maxResults: 1, cursor: page1.nextCursor },
        ctx
      );
      assert.equal(page2.hits.length, 1);
      assert.equal(page2.nextCursor, undefined);

      // Case-sensitive regex search
      const rxRes = await searchTool.handler(
        { mount: mount.name, query: 'needle hit (alpha|beta)', isRegex: true, caseSensitive: true },
        ctx
      );
      assert.equal(rxRes.hits.length, 2);
    } finally {
      try {
        snapshots.close?.();
      } catch {
        // ignore close error
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
