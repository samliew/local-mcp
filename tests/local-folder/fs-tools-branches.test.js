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

  it('covers find_files walk, gitignore, list_directory, read_file ranges, read_files, outline, and file mutations', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-walk-'));
    const tmpDir = await realpath(rawTmp);
    const { byName, ctx, mount, snapshots } = makeFolderHarness(tmpDir);
    try {
      await mkdir(path.join(tmpDir, 'src', 'sub'), { recursive: true });
      await mkdir(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
      await writeFile(path.join(tmpDir, '.gitignore'), '*.tmp\n', 'utf8');
      await writeFile(path.join(tmpDir, 'src', 'app.js'), 'export function hi() {\n  return 1;\n}\n', 'utf8');
      await writeFile(path.join(tmpDir, 'src', 'sub', 'util.js'), 'export const u = 2;\n', 'utf8');
      await writeFile(path.join(tmpDir, 'src', 'skip.tmp'), 'ignored', 'utf8');
      await writeFile(path.join(tmpDir, 'node_modules', 'pkg', 'index.js'), 'ignored', 'utf8');

      const mountsRes = await /** @type {any} */ (byName.get('list_mounts')).handler({}, ctx);
      assert.equal(mountsRes.mounts.length, 1);

      const summary = await /** @type {any} */ (byName.get('project_summary')).handler({ mount: mount.name }, ctx);
      assert.ok(summary);

      const dirRes = await /** @type {any} */ (byName.get('list_directory')).handler(
        { mount: mount.name, path: 'src' },
        ctx
      );
      assert.ok(dirRes.items.length >= 2);

      const info = await /** @type {any} */ (byName.get('get_file_info')).handler(
        { mount: mount.name, path: 'src/app.js' },
        ctx
      );
      assert.equal(info.type, 'file');

      const readSlice = await /** @type {any} */ (byName.get('read_file')).handler(
        { mount: mount.name, path: 'src/app.js', startLine: 1, endLine: 2 },
        ctx
      );
      assert.match(readSlice.content, /export function hi/);

      const readBatch = await /** @type {any} */ (byName.get('read_files')).handler(
        {
          mount: mount.name,
          paths: [
            'src/app.js',
            { path: 'src/app.js', startLine: 0 },
            { path: 'src/app.js', startLine: 3, endLine: 1 },
            { path: 'src/missing.js' },
          ],
        },
        ctx
      );
      assert.equal(readBatch.files.length, 4);

      const outline = await /** @type {any} */ (byName.get('file_outline')).handler(
        { mount: mount.name, path: 'src/app.js' },
        ctx
      );
      assert.ok(Array.isArray(outline.symbols));

      const sym = await /** @type {any} */ (byName.get('read_symbol')).handler(
        { mount: mount.name, path: 'src/app.js', symbol: 'hi' },
        ctx
      );
      assert.ok(sym);

      // find_files walk with pattern & pagination
      const findPage1 = await /** @type {any} */ (byName.get('find_files')).handler(
        { mount: mount.name, pattern: '.js', maxResults: 1 },
        ctx
      );
      assert.equal(findPage1.matches.length, 1);
      assert.ok(findPage1.nextCursor);

      const findPage2 = await /** @type {any} */ (byName.get('find_files')).handler(
        { mount: mount.name, pattern: '.js', maxResults: 5, cursor: findPage1.nextCursor },
        ctx
      );
      assert.ok(findPage2.matches.length >= 1);

      // Aborted find_files
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('find_files')).handler({ mount: mount.name }, { ...ctx, signal: ac.signal }),
        /cancelled/i
      );

      // File mutations: create_directory, write_file, edit_file, move_file, delete_file
      await /** @type {any} */ (byName.get('create_directory')).handler({ mount: mount.name, path: 'out' }, ctx);
      await /** @type {any} */ (byName.get('write_file')).handler(
        { mount: mount.name, path: 'out/a.txt', content: 'hello world\n' },
        ctx
      );
      await /** @type {any} */ (byName.get('edit_file')).handler(
        { mount: mount.name, path: 'out/a.txt', oldText: 'hello', newText: 'hi' },
        ctx
      );
      await /** @type {any} */ (byName.get('move_file')).handler(
        { mount: mount.name, from: 'out/a.txt', to: 'out/b.txt' },
        ctx
      );
      await /** @type {any} */ (byName.get('delete_file')).handler({ mount: mount.name, path: 'out/b.txt' }, ctx);
    } finally {
      snapshots.close?.();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
    }
  });
});
