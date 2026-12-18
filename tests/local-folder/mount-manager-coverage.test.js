// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';

describe('mount-manager.js coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mm-cov-'));
    await writeFile(path.join(tmpDir, 'a.txt'), 'hello');
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('MountManager handles addMount, listMounts, resolveMount, resolvePath, and removeMount', async () => {
    const mm = new MountManager();
    const mount = mm.addMount(tmpDir, { readOnly: false });
    assert.equal(mm.listMounts().length, 1);

    assert.throws(() => mm.addMount(tmpDir), /already|duplicate/i);
    assert.throws(() => mm.addMount(path.join(tmpDir, 'missing-dir')));

    const resolved = await mm.resolvePath({ mount: mount.name, path: 'a.txt' });
    assert.ok(resolved.absPath.endsWith('a.txt'));

    await assert.rejects(
      () => mm.resolvePath({ mount: mount.name, path: '../../outside.txt' }),
      /traversal|outside|escape/i
    );
    await assert.rejects(() => mm.resolvePath({ mount: 'unknown', path: 'a.txt' }), /unknown|not found/i);

    assert.equal(mm.removeMount(mount.name), true);
    assert.equal(mm.removeMount(mount.name), false);
  });
});
