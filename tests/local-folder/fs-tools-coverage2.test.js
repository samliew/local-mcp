// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';

describe('fs-tools.js coverage2', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {Map<string, any>} */
  let toolMap;
  /** @type {any} */
  let rwCtx;
  /** @type {any} */
  let roCtx;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fst2-'));
    await writeFile(path.join(tmpDir, 'file.txt'), 'hello world\n');

    const tools = createFsTools();
    toolMap = new Map(tools.map((t) => [t.name, t]));

    rwCtx = {
      mounts: {
        resolvePath: async (/** @type {{ mount?: string, path?: string }} */ { mount, path: p }) => ({
          mount: { name: mount || 'ws', rootPath: tmpDir, readOnly: false },
          absPath: path.join(tmpDir, p || ''),
          relPath: p || '',
        }),
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      snapshots: { record: async () => ({ id: 's1' }) },
      cache: { get: () => null, set: () => {}, invalidateMount: () => {} },
      recordAudit: () => {},
    };
    roCtx = {
      ...rwCtx,
      getSecurity: () => ({ readOnly: true, secretGuardEnabled: true, shellEnabled: false }),
    };
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('edit_file dryRun, edit_file mismatch, and Read-Only guards on move_file/delete_file', async () => {
    const dryRes = await toolMap
      .get('edit_file')
      .handler({ mount: 'ws', path: 'file.txt', oldText: 'hello', newText: 'hi', dryRun: true }, rwCtx);
    assert.equal(dryRes.ok, true);

    await assert.rejects(
      () =>
        toolMap
          .get('edit_file')
          .handler({ mount: 'ws', path: 'file.txt', oldText: 'not-present', newText: 'x' }, rwCtx),
      /not found|match/i
    );

    await assert.rejects(
      () => toolMap.get('move_file').handler({ mount: 'ws', from: 'file.txt', to: 'b.txt' }, roCtx),
      /Read-Only/i
    );
    await assert.rejects(
      () => toolMap.get('delete_file').handler({ mount: 'ws', path: 'file.txt' }, roCtx),
      /Read-Only/i
    );
  });
});
