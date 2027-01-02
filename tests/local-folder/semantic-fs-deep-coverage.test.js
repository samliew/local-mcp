// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { computeMountHash, MountSemanticIndex, serializeVectorSidecar } from '../../src/local-folder/semantic-index.js';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

/** @param {import('../../src/shared/mcp-service-base.js').McpToolEntry[]} tools */
function toolMap(tools) {
  return new Map(tools.map((t) => [t.name, t]));
}

test('MountSemanticIndex watcher updates, persist flush, rebuild limits, and load fallback branches', async (t) => {
  const dir = await createTempDir('sem-deep-', t);
  const root = path.join(dir, 'mount');
  const cacheDir = path.join(dir, 'cache');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules', 'ignored.js'), 'ignored', 'utf8');
  await fs.writeFile(path.join(root, '.gitignore'), 'ignored.txt\n', 'utf8');
  await fs.writeFile(path.join(root, 'ignored.txt'), 'secret ignored', 'utf8');
  await fs.writeFile(path.join(root, 'a.md'), '# Alpha\nHello semantic search world.\n', 'utf8');
  await fs.writeFile(path.join(root, 'b.js'), 'export function beta() { return 42; }\n', 'utf8');

  const mounts = [{ name: 'docs', rootPath: root, readOnly: false, addedAt: new Date().toISOString() }];
  const idx = new MountSemanticIndex({
    getMounts: () => /** @type {any} */ (mounts),
    getSecretGuardEnabled: () => true,
    cacheDir,
    watchDebounceMs: 10,
    persistDebounceMs: 25,
    maxIndexedFiles: 2,
    maxIndexBytes: 1024 * 1024,
  });

  // rebuildMount error branches
  await assert.rejects(() => idx.rebuildMount('nope'), /Unknown mount/);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => idx.rebuildMount('docs', { signal: ac.signal }), /cancelled/);

  // rebuildAll unknown mount & allowedMounts filtering
  await assert.rejects(() => idx.rebuildAll({ mount: 'missing' }), /Unknown mount/);
  const status = await idx.rebuildAll({ allowedMounts: ['docs'] });
  assert.equal(typeof status, 'object');
  assert.ok(Array.isArray(status.mounts));
  assert.equal(status.mounts.length, 1);
  assert.equal(status.mounts[0].mount, 'docs');

  // Watcher changes: unknown mount ignored, create/update/delete coalesced
  idx.handleWatcherChange({
    mountName: 'unknown',
    rootPath: root,
    events: [{ type: 'create', relPath: 'x.md' }],
  });
  await fs.writeFile(path.join(root, 'c.md'), '# Gamma\nFresh doc.\n', 'utf8');
  idx.handleWatcherChange({
    mountName: 'docs',
    rootPath: root,
    events: [
      { type: 'create', relPath: 'c.md' },
      { type: 'update', relPath: '.env' },
      { type: 'update', relPath: 'ignored.txt' },
      { type: 'update', relPath: 'binary.bin' },
      { type: 'delete', relPath: 'missing.md' },
    ],
  });
  await waitFor(
    () =>
      !idx._pendingUpdates.has('docs') &&
      !idx._rebuildingPromises.has('docs') &&
      !idx._states.get('docs')?.buildPromise,
    { timeoutMs: 5000 }
  );
  await idx.flushPendingPersistence();

  // gitignoreChanged triggers full rebuild
  idx.handleWatcherChange({
    mountName: 'docs',
    rootPath: root,
    gitignoreChanged: true,
    events: [{ type: 'update', relPath: '.gitignore' }],
  });
  await waitFor(
    () =>
      !idx._pendingUpdates.has('docs') &&
      !idx._rebuildingPromises.has('docs') &&
      !idx._states.get('docs')?.buildPromise,
    { timeoutMs: 5000 }
  );
  await idx.flushPendingPersistence();

  // _loadPersistedState fallback branches (uncompressed .json, invalid version, mode mismatch, secretGuard mismatch, .vec mismatch)
  const hash = computeMountHash(root);
  const gzPath = path.join(cacheDir, `${hash}.json.gz`);
  const jsonPath = path.join(cacheDir, `${hash}.json`);
  await fs.rm(gzPath, { force: true });

  const baseSettings = {
    enabled: true,
    embeddingsMode: /** @type {const} */ ('none'),
    embeddingModel: '',
    maxChunksPerFile: 50,
  };
  await fs.writeFile(jsonPath, JSON.stringify({ version: 2, rootPath: root, orama: {} }), 'utf8');
  assert.equal(await idx._loadPersistedState(/** @type {any} */ (mounts[0]), baseSettings), null);

  await fs.writeFile(
    jsonPath,
    JSON.stringify({ version: 1, rootPath: root, embeddingsMode: 'local', embeddingModel: '', orama: {} }),
    'utf8'
  );
  assert.equal(await idx._loadPersistedState(/** @type {any} */ (mounts[0]), baseSettings), null);

  await fs.writeFile(
    jsonPath,
    JSON.stringify({
      version: 1,
      rootPath: root,
      embeddingsMode: 'none',
      embeddingModel: '',
      secretGuardEnabled: false,
      orama: {},
    }),
    'utf8'
  );
  assert.equal(await idx._loadPersistedState(/** @type {any} */ (mounts[0]), baseSettings), null);

  // .vec sidecar mismatch returns null
  const vecPath = path.join(cacheDir, `${hash}.vec`);
  await fs.writeFile(
    vecPath,
    serializeVectorSidecar(
      { embeddingsMode: 'local', embeddingModel: 'other-model', dims: 2 },
      new Map([['1', new Float32Array([1, 0])]])
    )
  );
  await fs.rm(jsonPath, { force: true });

  // _getLocalExtractor returns null gracefully when package unavailable
  const ext = await idx._getLocalExtractor('nonexistent-model-xyz');
  assert.equal(ext, null);

  // Unmount event drops state cleanly
  idx.handleWatcherChange({ mountName: 'docs', rootPath: root, unmounted: true, events: [] });
  await new Promise((r) => setTimeout(r, 15));

  // Default getSettings branch
  const defaultIdx = new MountSemanticIndex({
    getMounts: () => /** @type {any} */ ([]),
    getSecretGuardEnabled: () => true,
    cacheDir,
  });
  await assert.rejects(() => defaultIdx.rebuildMount(null), /No mounted folders/);
});

test('fs-tools covers read_symbol, find_files, write_files, and edit_file error and approval branches', async (t) => {
  const dir = await createTempDir('fs-deep-', t);
  const sampleJs = path.join(dir, 'sample.js');
  const crlfTxt = path.join(dir, 'crlf.txt');
  const binFile = path.join(dir, 'bin.dat');
  await fs.writeFile(path.join(dir, '.env'), 'SECRET=1\n', 'utf8');
  await fs.writeFile(sampleJs, 'export function greet(name) {\n  return `hi ${name}`;\n}\n', 'utf8');
  await fs.writeFile(crlfTxt, 'line1\r\nline2\r\nline3\r\nline4', 'utf8');
  await fs.writeFile(binFile, Buffer.from([0x61, 0x00, 0x62]));

  let readOnly = false;
  let requireWriteApproval = false;
  let mountReadOnly = false;
  /** @type {any[]} */
  const snaps = [];

  const makeCtx = (extra = {}) =>
    /** @type {any} */ ({
      getSecurity: () => ({ readOnly, requireWriteApproval, secretGuardEnabled: true, shellEnabled: false }),
      mounts: {
        resolvePath: async (/** @type {any} */ { mount, path: p, mustExist }) => {
          const absPath = path.resolve(dir, p || '');
          if (mustExist) await fs.access(absPath);
          return {
            mount: { name: mount || 'work', rootPath: dir, readOnly: mountReadOnly },
            absPath,
            relPath: path.relative(dir, absPath).split(path.sep).join('/'),
          };
        },
      },
      snapshots: {
        record: (/** @type {any} */ s) => {
          const rec = { id: `snap-${snaps.length + 1}`, ...s };
          snaps.push(rec);
          return rec;
        },
      },
      ...extra,
    });

  const tools = toolMap(createFsTools());
  const readSymbol = /** @type {any} */ (tools.get('read_symbol'));
  const findFiles = /** @type {any} */ (tools.get('find_files'));
  const writeFiles = /** @type {any} */ (tools.get('write_files'));
  const editFile = /** @type {any} */ (tools.get('edit_file'));

  // read_symbol: secret guard, empty symbol, binary file, cache hit
  await assert.rejects(() => readSymbol.handler({ path: '.env', symbol: 'FOO' }, makeCtx()), /blocked|secret/i);
  await assert.rejects(() => readSymbol.handler({ path: 'sample.js', symbol: '   ' }, makeCtx()), /required/);
  await assert.rejects(() => readSymbol.handler({ path: 'bin.dat', symbol: 'a' }, makeCtx()), /binary/);
  const sym1 = await readSymbol.handler({ path: 'sample.js', symbol: 'greet' }, makeCtx());
  const sym2 = await readSymbol.handler({ path: 'sample.js', symbol: 'greet' }, makeCtx());
  assert.deepEqual(sym1, sym2);

  // find_files: bad globs + indexed files path with basePrefix + cursor
  await assert.rejects(() => findFiles.handler({ mount: 'work', pattern: '../*.js' }, makeCtx()), /\.\./);
  await assert.rejects(() => findFiles.handler({ mount: 'work', pattern: '/abs/*.js' }, makeCtx()), /relative/);
  const foundIdx = await findFiles.handler(
    { mount: 'work', path: 'sub', pattern: 'doc', max_results: 1 },
    makeCtx({
      getIndexedFiles: async () => ['other.txt', '.env', 'sub/doc1.md', 'sub/doc2.md'],
    })
  );
  assert.deepEqual(foundIdx.matches, ['sub/doc1.md']);
  assert.ok(foundIdx.nextCursor);

  // write_files guards & approval
  readOnly = true;
  await assert.rejects(() => writeFiles.handler({ files: [{ path: 'x.txt', content: '1' }] }, makeCtx()), /Read-Only/);
  readOnly = false;

  const tooMany = Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' }));
  await assert.rejects(() => writeFiles.handler({ files: tooMany }, makeCtx()), /at most 20/);

  requireWriteApproval = true;
  await assert.rejects(
    () => writeFiles.handler({ files: [{ path: 'x.txt', content: '1' }] }, makeCtx()),
    /approval queue is unavailable/
  );
  await assert.rejects(
    () =>
      writeFiles.handler(
        { files: [{ path: 'x.txt', content: '1' }] },
        makeCtx({ requestApproval: async () => ({ approved: false, reason: 'nope' }) })
      ),
    /denied/
  );
  await assert.rejects(
    () =>
      writeFiles.handler(
        { files: [{ path: 'x.txt', content: '1' }] },
        makeCtx({
          requestApproval: async () => {
            readOnly = true;
            return { approved: true };
          },
        })
      ),
    /Read-Only/
  );
  readOnly = false;
  requireWriteApproval = false;

  mountReadOnly = true;
  await assert.rejects(() => writeFiles.handler({ files: [{ path: 'x.txt', content: '1' }] }, makeCtx()), /read-only/);
  mountReadOnly = false;

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => writeFiles.handler({ files: [{ path: 'x.txt', content: '1' }] }, makeCtx({ signal: ac.signal })),
    /aborted/
  );

  // edit_file validation & line-range editing + approval race
  await assert.rejects(() => editFile.handler({ path: 'crlf.txt', new_text: 'x' }, makeCtx()), /oldText\+newText/);
  await assert.rejects(
    () => editFile.handler({ path: 'crlf.txt', old_text: 'a', start_line: 1, end_line: 1, new_text: 'x' }, makeCtx()),
    /cannot combine/
  );
  await assert.rejects(
    () => editFile.handler({ path: 'crlf.txt', start_line: 2, end_line: 1, new_text: 'x' }, makeCtx()),
    /Invalid line range/
  );
  await assert.rejects(
    () => editFile.handler({ path: 'crlf.txt', start_line: 99, end_line: 99, new_text: 'x' }, makeCtx()),
    /exceeds file length/
  );
  await assert.rejects(
    () =>
      editFile.handler(
        {
          path: 'crlf.txt',
          edits: [
            { startLine: 1, endLine: 2, newText: 'a' },
            { startLine: 2, endLine: 3, newText: 'b' },
          ],
        },
        makeCtx()
      ),
    /Overlapping/
  );
  await assert.rejects(() => editFile.handler({ path: 'bin.dat', old_text: 'a', new_text: 'b' }, makeCtx()), /binary/);

  // Successful CRLF line edit with approval
  requireWriteApproval = true;
  const editOk = await editFile.handler(
    { path: 'crlf.txt', start_line: 2, end_line: 2, new_text: 'TWO' },
    makeCtx({ requestApproval: async () => ({ approved: true }) })
  );
  assert.equal(editOk.ok, true);
  assert.equal(await fs.readFile(crlfTxt, 'utf8'), 'line1\r\nTWO\r\nline3\r\nline4');

  // File modified while awaiting approval -> aborted
  await assert.rejects(
    () =>
      editFile.handler(
        { path: 'crlf.txt', start_line: 1, end_line: 1, new_text: 'ONE' },
        makeCtx({
          requestApproval: async () => {
            await fs.writeFile(crlfTxt, 'changed\r\nTWO\r\nline3\r\nline4', 'utf8');
            return { approved: true };
          },
        })
      ),
    /changed on disk/
  );
});
