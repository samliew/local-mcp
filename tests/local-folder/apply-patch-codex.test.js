// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Minimal in-memory snapshot recorder mock for apply_patch tests.
 */
function makeMockSnapshots() {
  /** @type {Array<Record<string, unknown>>} */
  const records = [];
  return {
    records,
    record: (/** @type {Record<string, unknown>} */ entry) => {
      const id = `snap-${records.length + 1}`;
      records.push({ id, ...entry });
      return { id };
    },
  };
}

describe('Phase 3.1: apply_patch unified diff & Codex multi-file format', () => {
  it('applies single-file unified diff using requireApprovalAndRevalidate()', async (t) => {
    const dir = await createTempDir('lmcp-patch-uni-', t);
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'line1\nline2\nline3\n', 'utf8');

    const mounts = new MountManager();
    mounts.addMount(dir, { name: 'ws' });
    const snapshots = makeMockSnapshots();
    const applyPatchTool = createFsTools().find((tool) => tool.name === 'apply_patch');
    assert.ok(applyPatchTool);

    let approvedCalls = 0;
    const ctx = /** @type {import('../../src/local-folder/tools/fs-tools.js').FolderToolContext} */ ({
      mounts,
      snapshots: /** @type {any} */ (snapshots),
      getSecurity: () => ({ readOnly: false, shellEnabled: false, requireWriteApproval: true }),
      requestApproval: async () => {
        approvedCalls += 1;
        return { approved: true, reason: '' };
      },
    });

    const unified = [
      '--- hello.txt',
      '+++ hello.txt',
      '@@ -1,3 +1,3 @@',
      ' line1',
      '-line2',
      '+line2-updated',
      ' line3',
      '',
    ].join('\n');

    const res = /** @type {any} */ (
      await applyPatchTool.handler({ mount: 'ws', path: 'hello.txt', patch: unified }, ctx)
    );
    assert.equal(res.ok, true);
    assert.equal(approvedCalls, 1);
    assert.equal(snapshots.records.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'line1\nline2-updated\nline3\n');
  });

  it('applies Codex multi-file *** Begin Patch (update + add + delete) and records snapshots', async (t) => {
    const dir = await createTempDir('lmcp-patch-codex-', t);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'old.txt'), 'remove-me\n', 'utf8');

    const mounts = new MountManager();
    mounts.addMount(dir, { name: 'ws' });
    const snapshots = makeMockSnapshots();
    const applyPatchTool = createFsTools().find((tool) => tool.name === 'apply_patch');
    assert.ok(applyPatchTool);

    let approvedCalls = 0;
    const ctx = /** @type {import('../../src/local-folder/tools/fs-tools.js').FolderToolContext} */ ({
      mounts,
      snapshots: /** @type {any} */ (snapshots),
      getSecurity: () => ({ readOnly: false, shellEnabled: false, requireWriteApproval: true }),
      requestApproval: async () => {
        approvedCalls += 1;
        return { approved: true, reason: '' };
      },
    });

    const codexPatch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' alpha',
      '-beta',
      '+BETA-2',
      ' gamma',
      '*** Add File: sub/new.txt',
      '+created-by-codex',
      '+line-2',
      '*** Delete File: old.txt',
      '*** End Patch',
    ].join('\n');

    const res = /** @type {any} */ (await applyPatchTool.handler({ mount: 'ws', patch: codexPatch }, ctx));
    assert.equal(res.ok, true);
    assert.equal(res.format, 'codex');
    assert.equal(res.filesChanged, 3);
    assert.equal(approvedCalls, 1);
    assert.equal(snapshots.records.length, 3);

    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'alpha\nBETA-2\ngamma\n');
    assert.equal(fs.readFileSync(path.join(dir, 'sub', 'new.txt'), 'utf8'), 'created-by-codex\nline-2');
    assert.equal(fs.existsSync(path.join(dir, 'old.txt')), false);
  });

  it('blocks Secret Guard targets inside Codex multi-file patches before writing anything', async (t) => {
    const dir = await createTempDir('lmcp-patch-guard-', t);
    fs.writeFileSync(path.join(dir, 'safe.txt'), 'original\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n', 'utf8');

    const mounts = new MountManager();
    mounts.addMount(dir, { name: 'ws' });
    const snapshots = makeMockSnapshots();
    const applyPatchTool = createFsTools().find((tool) => tool.name === 'apply_patch');
    assert.ok(applyPatchTool);

    const ctx = /** @type {import('../../src/local-folder/tools/fs-tools.js').FolderToolContext} */ ({
      mounts,
      snapshots: /** @type {any} */ (snapshots),
      getSecurity: () => ({ readOnly: false, shellEnabled: false, secretGuardEnabled: true }),
      requestApproval: async () => ({ approved: true, reason: '' }),
    });

    const codexPatch = [
      '*** Begin Patch',
      '*** Update File: safe.txt',
      '@@',
      '-original',
      '+mutated',
      '*** Update File: .env',
      '@@',
      '-SECRET=1',
      '+SECRET=2',
      '*** End Patch',
    ].join('\n');

    await assert.rejects(
      () => applyPatchTool.handler({ mount: 'ws', patch: codexPatch }, ctx),
      /Secret Guard|blocked/i
    );
    assert.equal(fs.readFileSync(path.join(dir, 'safe.txt'), 'utf8'), 'original\n');
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=1\n');
  });
});
