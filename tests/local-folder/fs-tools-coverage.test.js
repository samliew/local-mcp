// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';

describe('fs-tools.js unit coverage', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {Map<string, any>} */
  let toolMap;
  /** @type {any} */
  let mockCtx;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-tools-'));
    await mkdir(path.join(tmpDir, 'sub'), { recursive: true });
    await writeFile(path.join(tmpDir, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
    await writeFile(path.join(tmpDir, 'hello.txt'), 'line1\nline2\nline3\nline4\n');
    await writeFile(path.join(tmpDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    await writeFile(path.join(tmpDir, '.env'), 'API_KEY=secret\n');

    const tools = createFsTools();
    toolMap = new Map(tools.map((t) => [t.name, t]));

    mockCtx = {
      mounts: {
        listMounts: () => [{ name: 'ws', rootPath: tmpDir, readOnly: false }],
        resolveMount: (/** @type {string} */ name) => ({ name: name || 'ws', rootPath: tmpDir, readOnly: false }),
        resolvePath: async (/** @type {{ mount?: string, path?: string }} */ { mount, path: p }) => {
          const rel = String(p || '');
          const absPath = path.resolve(tmpDir, rel);
          if (!absPath.startsWith(tmpDir)) throw new Error('Path traversal blocked');
          return { mount: { name: mount || 'ws', rootPath: tmpDir, readOnly: false }, absPath, relPath: rel };
        },
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      snapshots: {
        record: async () => ({ id: 'snap-1' }),
      },
      cache: {
        get: () => null,
        set: () => {},
        invalidateMount: () => {},
      },
      recordAudit: () => {},
    };
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('list_mounts, project_summary, list_directory, and get_file_info work and enforce Secret Guard', async () => {
    const mountsRes = await toolMap.get('list_mounts').handler({}, mockCtx);
    assert.equal(mountsRes.mounts.length, 1);
    assert.equal(mountsRes.mounts[0].name, 'ws');

    const summaryRes = await toolMap.get('project_summary').handler({ mount: 'ws' }, mockCtx);
    assert.equal(summaryRes.mount, 'ws');
    assert.ok(Array.isArray(summaryRes.topLevel));

    const dirRes = await toolMap.get('list_directory').handler({ mount: 'ws', path: '' }, mockCtx);
    assert.ok(dirRes.items.some((/** @type {any} */ e) => e.name === 'hello.txt'));

    const infoRes = await toolMap.get('get_file_info').handler({ mount: 'ws', path: 'hello.txt' }, mockCtx);
    assert.equal(infoRes.type, 'file');
    assert.ok(infoRes.size > 0);

    await assert.rejects(
      () => toolMap.get('get_file_info').handler({ mount: 'ws', path: '.env' }, mockCtx),
      /Secret Guard|blocked/i
    );
  });

  it('read_file and read_files handle line ranges, binary files, and missing files', async () => {
    const rangeRes = await toolMap
      .get('read_file')
      .handler({ mount: 'ws', path: 'hello.txt', startLine: 2, endLine: 3 }, mockCtx);
    assert.equal(rangeRes.content.trim(), 'line2\nline3');

    await assert.rejects(
      () => toolMap.get('read_file').handler({ mount: 'ws', path: 'bin.dat' }, mockCtx),
      /Binary file/
    );

    const multiRes = await toolMap.get('read_files').handler(
      {
        mount: 'ws',
        paths: ['hello.txt', 'does-not-exist.txt'],
      },
      mockCtx
    );
    assert.equal(multiRes.files.length, 2);
    assert.ok(multiRes.files[0].content.includes('line1'));
    assert.ok(multiRes.files[1].error);
  });

  it('write_file, write_files, edit_file, create_directory, move_file, and delete_file mutate and respect Read-Only', async () => {
    const roCtx = {
      ...mockCtx,
      getSecurity: () => ({ readOnly: true, secretGuardEnabled: true, shellEnabled: false }),
    };

    await assert.rejects(
      () => toolMap.get('write_file').handler({ mount: 'ws', path: 'new.txt', content: 'hi' }, roCtx),
      /Read-Only/
    );

    await toolMap.get('create_directory').handler({ mount: 'ws', path: 'created-dir' }, mockCtx);
    await toolMap
      .get('write_file')
      .handler({ mount: 'ws', path: 'created-dir/a.txt', content: 'alpha\nbeta\n' }, mockCtx);

    const editRes = await toolMap.get('edit_file').handler(
      {
        mount: 'ws',
        path: 'created-dir/a.txt',
        oldText: 'beta',
        newText: 'gamma',
      },
      mockCtx
    );
    assert.equal(editRes.ok, true);
    const updated = await readFile(path.join(tmpDir, 'created-dir/a.txt'), 'utf8');
    assert.ok(updated.includes('gamma'));

    await toolMap
      .get('move_file')
      .handler({ mount: 'ws', from: 'created-dir/a.txt', to: 'created-dir/b.txt' }, mockCtx);
    const moved = await readFile(path.join(tmpDir, 'created-dir/b.txt'), 'utf8');
    assert.ok(moved.includes('gamma'));

    const delRes = await toolMap.get('delete_file').handler({ mount: 'ws', path: 'created-dir/b.txt' }, mockCtx);
    assert.equal(delRes.ok, true);
  });

  it('file_outline, read_symbol, find_files, search_files, write_files, and apply_patch work', async () => {
    const writeFilesRes = await toolMap.get('write_files').handler(
      {
        mount: 'ws',
        files: [
          {
            path: 'mod.js',
            content: 'export function alpha() {\n  return 1;\n}\nexport function beta() {\n  return 2;\n}\n',
          },
        ],
      },
      mockCtx
    );
    assert.equal(writeFilesRes.ok, true);

    const outlineRes = await toolMap.get('file_outline').handler({ mount: 'ws', path: 'mod.js' }, mockCtx);
    assert.ok(outlineRes.symbols.some((/** @type {any} */ s) => s.name === 'alpha'));

    const symRes = await toolMap.get('read_symbol').handler({ mount: 'ws', path: 'mod.js', symbol: 'alpha' }, mockCtx);
    assert.ok(symRes.matches.length >= 1);

    const findRes = await toolMap.get('find_files').handler({ mount: 'ws', pattern: '**/*.js' }, mockCtx);
    assert.ok(findRes.matches.some((/** @type {string} */ f) => f.endsWith('mod.js')));

    const searchRes = await toolMap.get('search_files').handler({ mount: 'ws', query: 'alpha' }, mockCtx);
    assert.ok(searchRes);

    const patch = [
      '--- a/mod.js',
      '+++ b/mod.js',
      '@@ -1,3 +1,3 @@',
      ' export function alpha() {',
      '-  return 1;',
      '+  return 42;',
      ' }',
    ].join('\n');
    const patchRes = await toolMap.get('apply_patch').handler({ mount: 'ws', path: 'mod.js', patch }, mockCtx);
    assert.equal(patchRes.ok, true);
  });
});
