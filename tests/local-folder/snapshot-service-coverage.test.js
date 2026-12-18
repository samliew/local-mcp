// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';

describe('snapshot-store.js coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-snap-cov-'));
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('SnapshotStore records, lists, and closes cleanly', async () => {
    const filePath = path.join(tmpDir, 'test.txt');
    await writeFile(filePath, 'v1');

    const store = new SnapshotStore({ dbPath: path.join(tmpDir, 'snaps.db') });
    try {
      await store.record({
        tool: 'write_file',
        mountName: 'ws',
        relPath: 'test.txt',
        absPath: filePath,
        existedBefore: true,
        beforeContent: 'v1',
        afterContent: 'v2',
      });

      const list = await store.list();
      assert.equal(list.length, 1);
    } finally {
      store.close();
    }
  });
});
