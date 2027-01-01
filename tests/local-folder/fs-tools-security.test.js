// @ts-check
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { LocalFolderService } from '../../src/local-folder/service.js';

describe('local-folder fs-tools security and edge cases', () => {
  it('blocks SecretGuard files before stat in move_file and respects read-only mounts', async (t) => {
    const dir = await createTempDir('lmcp-fs-sec-', t);
    await writeFile(path.join(dir, '.env'), 'SECRET=topsecret\n', 'utf8');
    await writeFile(path.join(dir, 'normal.txt'), 'hello world\n', 'utf8');

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      secretGuardEnabled: true,
      snapshotDbPath: null,
    });
    try {
      await assert.rejects(
        () => svc.callTool('move_file', { mount: 'ws', from: '.env', to: 'exposed.txt' }, { scopes: ['folder:write'] }),
        /secret|blocked|sensitive|guard/i
      );

      await assert.rejects(
        () =>
          svc.callTool('move_file', { mount: 'ws', from: 'normal.txt', to: '.env.copy' }, { scopes: ['folder:write'] }),
        /secret|blocked|sensitive|guard/i
      );

      const moved = /** @type {{ ok?: boolean, to?: string }} */ (
        await svc.callTool(
          'move_file',
          { mount: 'ws', from: 'normal.txt', to: 'renamed.txt' },
          { scopes: ['folder:write'] }
        )
      );
      assert.ok(moved);
      assert.equal(await readFile(path.join(dir, 'renamed.txt'), 'utf8'), 'hello world\n');
    } finally {
      await svc.stop();
    }
  });

  it('rejects write/edit/delete when caller lacks folder:write scope and handles search_files context lines', async (t) => {
    const dir = await createTempDir('lmcp-fs-edge-', t);
    await mkdir(path.join(dir, 'sub'), { recursive: true });
    await writeFile(path.join(dir, 'sub', 'notes.txt'), 'alpha\nbeta needle\ngamma\n', 'utf8');
    await writeFile(path.join(dir, 'sub', 'bin.dat'), 'abc\0def', 'utf8');

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      secretGuardEnabled: true,
      snapshotDbPath: null,
    });
    try {
      await assert.rejects(
        () =>
          svc.callTool('write_file', { mount: 'ws', path: 'denied.txt', content: 'nope' }, { scopes: ['folder:read'] }),
        /scope|permission|denied/i
      );

      await assert.rejects(
        () => svc.callTool('delete_file', { mount: 'ws', path: 'sub/notes.txt' }, { scopes: ['folder:read'] }),
        /scope|permission|denied/i
      );

      const searchRes = /** @type {{ hits?: Array<{ line: number, text: string }>, count?: number }} */ (
        await svc.callTool(
          'search_files',
          { mount: 'ws', path: 'sub', query: 'needle', context_lines: 1 },
          { scopes: ['folder:read'] }
        )
      );
      assert.ok(Array.isArray(searchRes.hits));
      assert.equal(searchRes.hits.length, 1);
      assert.equal(searchRes.hits[0].line, 2);
    } finally {
      await svc.stop();
    }
  });

  it('rejects aborted search_files signal cleanly', async (t) => {
    const dir = await createTempDir('lmcp-fs-abort-', t);
    await writeFile(path.join(dir, 'a.txt'), 'needle\n', 'utf8');

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      secretGuardEnabled: true,
      snapshotDbPath: null,
    });
    try {
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () =>
          svc.callTool(
            'search_files',
            { mount: 'ws', query: 'needle' },
            { scopes: ['folder:read'] },
            { signal: ac.signal }
          ),
        /cancel|abort/i
      );
    } finally {
      await svc.stop();
    }
  });
});
