// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';
import { isInsideLocalMcpDataDir } from '../../src/local-folder/tools/snapshot-tools.js';
import { getDefaultDataDir } from '../../src/shared/runtime-info.js';
import { createTempDir } from '../helpers/test-utils.js';

const AUTO_APPROVE = /** @type {any} */ ({
  requestApproval: async () => ({ approved: true }),
});

describe('Phase 2.3: SQLite review checkpoints & git_diff_apply snapshots', () => {
  it('allows scoped worktree paths in isInsideLocalMcpDataDir while blocking other data-dir paths', () => {
    const dataDir = getDefaultDataDir();
    assert.equal(isInsideLocalMcpDataDir(path.join(dataDir, 'config.json')), true);
    assert.equal(isInsideLocalMcpDataDir(path.join(dataDir, 'worktrees')), true);
    assert.equal(isInsideLocalMcpDataDir(path.join(dataDir, 'worktrees', 'mount-a')), true);
    assert.equal(isInsideLocalMcpDataDir(path.join(dataDir, 'worktrees', 'mount-a', 'sess-1')), false);
    assert.equal(isInsideLocalMcpDataDir(path.join(dataDir, 'worktrees', 'mount-a', 'sess-1', 'src', 'a.js')), false);
  });

  it('pins checkpoint snapshots in SQLite only across ring-buffer pressure, clear(), and restart', async (t) => {
    const tmpDir = await createTempDir('lmcp-ckpt-pin-', t);
    const dbPath = path.join(tmpDir, 'folder-snapshots.db');
    const fileA = path.join(tmpDir, 'a.txt');
    await writeFile(fileA, 'v1', 'utf8');

    const store = new SnapshotStore({ maxEntries: 2, maxPendingCheckpoints: 2, maxCheckpointBytes: 1024, dbPath });
    const s1 = store.record({
      tool: 'edit_file',
      mountName: 'ws',
      relPath: 'a.txt',
      absPath: fileA,
      existedBefore: true,
      beforeContent: 'v0',
      afterContent: 'v1',
    });
    const ckpt = store.createCheckpoint({ mount: 'ws', title: 'Edit A', snapshotIds: [s1.id] });
    assert.equal(ckpt.status, 'pending');
    assert.equal(store.getPinnedStats().pendingCheckpoints, 1);

    // Push past maxEntries: 2 to evict s1 from the in-memory ring buffer
    for (let i = 2; i <= 5; i += 1) {
      store.record({
        tool: 'edit_file',
        mountName: 'ws',
        relPath: `other-${i}.txt`,
        absPath: path.join(tmpDir, `other-${i}.txt`),
        existedBefore: false,
        beforeContent: null,
        afterContent: `data-${i}`,
      });
    }
    assert.equal(store.list(10).length, 2);
    assert.equal(
      store.list(10).some((e) => e.id === s1.id),
      false,
      'pinned snapshot must not stay in the in-memory ring buffer after eviction'
    );
    assert.equal(store.get(s1.id)?.id, s1.id, 'pinned snapshot must remain readable from SQLite');

    // Default clear() preserves pinned snapshots & checkpoints
    store.clear({ preservePinned: true });
    assert.equal(store.list(10).length, 0);
    assert.equal(store.get(s1.id)?.id, s1.id);
    assert.equal(store.listCheckpoints({ status: 'pending' }).length, 1);

    // Quota enforcement (maxPendingCheckpoints: 2)
    const sExtra = store.record({
      tool: 'write_file',
      mountName: 'ws',
      relPath: 'b.txt',
      absPath: path.join(tmpDir, 'b.txt'),
      existedBefore: false,
      beforeContent: null,
      afterContent: 'hello',
    });
    store.createCheckpoint({ mount: 'ws', title: 'Edit B', snapshotIds: [sExtra.id] });
    assert.throws(
      () => store.createCheckpoint({ mount: 'ws', title: 'Over quota', snapshotIds: [sExtra.id] }),
      /quota exceeded/i
    );

    store.close();

    // Reopen SQLite and verify pinned checkpoint survived restart
    const reopened = new SnapshotStore({ maxEntries: 2, dbPath });
    try {
      const pending = reopened.listCheckpoints({ status: 'pending' });
      assert.equal(pending.length, 2);
      assert.equal(reopened.get(s1.id)?.beforeContent, 'v0');
    } finally {
      reopened.close();
    }
  });

  it('records snapshots on git_diff_apply and reverts multi-edit checkpoints newest-first', async (t) => {
    const tmpDir = await createTempDir('lmcp-ckpt-git-', t);
    const repoDir = path.join(tmpDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    const targetFile = path.join(repoDir, 'hello.txt');
    await writeFile(targetFile, 'line1\nline2\n', 'utf8');

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const dbPath = path.join(tmpDir, 'folder-snapshots.db');
    const svc = new LocalFolderService({
      enabled: true,
      readOnly: false,
      snapshotDbPath: dbPath,
      approvalQueue: AUTO_APPROVE,
    });
    await svc.start();
    try {
      svc.mounts.addMount(repoDir, { readOnly: false });
      const auth = { scopes: ['folder:read', 'folder:write'], isLocalhost: true };

      const patch = [
        '--- a/hello.txt',
        '+++ b/hello.txt',
        '@@ -1,2 +1,2 @@',
        ' line1',
        '-line2',
        '+line2-patched',
        '',
      ].join('\n');

      const applyRes = /** @type {any} */ (await svc.callTool('git_diff_apply', { mount: 'repo', patch }, auth));
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.snapshot_ids?.length, 1);
      assert.equal(await readFile(targetFile, 'utf8'), 'line1\nline2-patched\n');

      // Second edit on the SAME file to verify newest-first revert ordering
      await svc.callTool(
        'edit_file',
        { mount: 'repo', path: 'hello.txt', old_text: 'line2-patched', new_text: 'line2-final' },
        auth
      );
      assert.equal(await readFile(targetFile, 'utf8'), 'line1\nline2-final\n');

      const latestSnaps = svc.snapshots.list(2);
      assert.equal(latestSnaps.length, 2);

      const ckptRes = /** @type {any} */ (
        await svc.callTool(
          'folder_checkpoint_create',
          { mount: 'repo', title: 'Two edits to hello.txt', snapshot_ids: latestSnaps.map((s) => s.id) },
          auth
        )
      );
      const ckptId = ckptRes.checkpoint.checkpointId;

      // Remote caller must be blocked from folder_app_revert_checkpoint
      await assert.rejects(
        () =>
          svc.callTool(
            'folder_app_revert_checkpoint',
            { checkpoint_id: ckptId },
            { scopes: ['folder:read', 'folder:write'], isLocalhost: false }
          ),
        /localhost/i
      );

      // Read-Only Mode blocks revert
      svc.readOnly = true;
      await assert.rejects(
        () => svc.callTool('folder_checkpoint_resolve', { checkpoint_id: ckptId, action: 'revert' }, auth),
        /Read-Only/i
      );
      svc.readOnly = false;

      // Revert newest-first via folder_app_revert_checkpoint restores original v0
      const rev = /** @type {any} */ (
        await svc.callTool('folder_app_revert_checkpoint', { checkpoint_id: ckptId }, auth)
      );
      assert.equal(rev.ok, true);
      assert.equal(rev.status, 'reverted');
      assert.equal(rev.reverted.length, 2);
      assert.equal(await readFile(targetFile, 'utf8'), 'line1\nline2\n');

      // Accept marks resolved without mutating disk
      await svc.callTool(
        'edit_file',
        { mount: 'repo', path: 'hello.txt', old_text: 'line2', new_text: 'line2-keep' },
        auth
      );
      const sKeep = svc.snapshots.list(1)[0];
      const ckpt2 = /** @type {any} */ (
        await svc.callTool(
          'folder_checkpoint_create',
          { mount: 'repo', title: 'Keep edit', snapshot_ids: [sKeep.id] },
          auth
        )
      );
      const acc = /** @type {any} */ (
        await svc.callTool('folder_app_accept_checkpoint', { checkpoint_id: ckpt2.checkpoint.checkpointId }, auth)
      );
      assert.equal(acc.checkpoint.status, 'accepted');
      assert.equal(await readFile(targetFile, 'utf8'), 'line1\nline2-keep\n');
    } finally {
      await svc.stop();
    }
  });
});
