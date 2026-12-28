// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalFolderService } from '../../src/local-folder/service.js';

const AUTO_APPROVE_QUEUE = /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) });
const FULL_AUTH = { scopes: ['folder:read', 'folder:write', 'folder:shell'], isLocalhost: true };

test('Phase 5: snapshot_list, snapshot_get, snapshot_revert (dryRun + restore) & archive create/extract', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lmcp-p5-snap-'));
  try {
    writeFileSync(path.join(dir, 'hello.txt'), 'line 1\nline 2\n', 'utf8');
    writeFileSync(path.join(dir, '.env'), 'SECRET=should_not_bundle\n', 'utf8');

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      approvalQueue: AUTO_APPROVE_QUEUE,
      secretGuardEnabled: true,
    });
    await svc.start();

    // Edit file to create snapshot
    const editRes = /** @type {any} */ (
      await svc.callTool(
        'edit_file',
        { mount: 'ws', path: 'hello.txt', oldText: 'line 2', newText: 'line 2 edited' },
        FULL_AUTH
      )
    );
    assert.ok(editRes.snapshotId);

    const listRes = /** @type {any} */ (await svc.callTool('snapshot_list', { limit: 10 }, FULL_AUTH));
    assert.equal(listRes.count, 1);
    assert.equal(listRes.snapshots[0].id, editRes.snapshotId);

    const getRes = /** @type {any} */ (await svc.callTool('snapshot_get', { id: editRes.snapshotId }, FULL_AUTH));
    assert.match(getRes.diff, /line 2 edited/);

    const dryRes = /** @type {any} */ (
      await svc.callTool('snapshot_revert', { id: editRes.snapshotId, dryRun: true }, FULL_AUTH)
    );
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.action, 'restored');
    assert.match(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), /line 2 edited/);

    const revRes = /** @type {any} */ (
      await svc.callTool('snapshot_revert', { id: editRes.snapshotId, dryRun: false }, FULL_AUTH)
    );
    assert.equal(revRes.ok, true);
    assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'line 1\nline 2\n');

    // Archive create excludes .env via Secret Guard
    const archRes = /** @type {any} */ (
      await svc.callTool(
        'archive_create',
        { mount: 'ws', paths: ['hello.txt', '.env'], outputPath: 'bundle.zip', format: 'zip' },
        FULL_AUTH
      )
    );
    assert.equal(archRes.ok, true);
    assert.equal(archRes.fileCount, 1);
    assert.deepEqual(archRes.skippedSecrets, ['.env']);

    // Extract safely
    const extRes = /** @type {any} */ (
      await svc.callTool(
        'archive_extract',
        { mount: 'ws', archivePath: 'bundle.zip', outputDir: 'extracted' },
        FULL_AUTH
      )
    );
    assert.equal(extRes.ok, true);
    assert.equal(readFileSync(path.join(dir, 'extracted', 'hello.txt'), 'utf8'), 'line 1\nline 2\n');

    await svc.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 5: git write tools (stage, unstage, commit, checkout, stash, blame, diff_apply) + read-only & flag-injection guards', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lmcp-p5-git-'));
  try {
    execFileSync('git', ['init'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    writeFileSync(path.join(dir, 'app.txt'), 'alpha\nbeta\n', 'utf8');
    execFileSync('git', ['add', 'app.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'repo', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      approvalQueue: AUTO_APPROVE_QUEUE,
    });
    await svc.start();

    // git_blame
    const blame = /** @type {any} */ (
      await svc.callTool('git_blame', { mount: 'repo', path: 'app.txt', startLine: 1, endLine: 2 }, FULL_AUTH)
    );
    assert.match(blame.output, /Test User/);

    // git_checkout -b
    const co = /** @type {any} */ (
      await svc.callTool('git_checkout', { mount: 'repo', ref: 'feat/test', createBranch: true }, FULL_AUTH)
    );
    assert.equal(co.ok, true);

    // Flag injection rejected
    await assert.rejects(
      () => svc.callTool('git_checkout', { mount: 'repo', ref: '--help' }, FULL_AUTH),
      /Invalid git ref/
    );

    // Modify file, stage, unstage, stage, commit
    writeFileSync(path.join(dir, 'app.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
    await svc.callTool('git_stage', { mount: 'repo', paths: ['app.txt'] }, FULL_AUTH);
    await svc.callTool('git_unstage', { mount: 'repo', paths: ['app.txt'] }, FULL_AUTH);
    await svc.callTool('git_stage', { mount: 'repo', paths: ['app.txt'] }, FULL_AUTH);
    const commit = /** @type {any} */ (
      await svc.callTool('git_commit', { mount: 'repo', message: 'add gamma' }, FULL_AUTH)
    );
    assert.equal(commit.ok, true);
    assert.ok(commit.sha.length >= 6);

    // git_stash push / list / pop
    writeFileSync(path.join(dir, 'app.txt'), 'alpha\nbeta\ngamma\ndelta\n', 'utf8');
    await svc.callTool('git_stash', { mount: 'repo', action: 'push', message: 'wip' }, FULL_AUTH);
    const stashList = /** @type {any} */ (
      await svc.callTool('git_stash', { mount: 'repo', action: 'list' }, FULL_AUTH)
    );
    assert.match(stashList.output, /wip/);
    await svc.callTool('git_stash', { mount: 'repo', action: 'pop' }, FULL_AUTH);
    assert.match(readFileSync(path.join(dir, 'app.txt'), 'utf8'), /delta/);

    // git_diff_apply checkOnly
    const patch = execFileSync('git', ['diff'], { cwd: dir, encoding: 'utf8' });
    execFileSync('git', ['checkout', '--', 'app.txt'], { cwd: dir });
    const check = /** @type {any} */ (
      await svc.callTool('git_diff_apply', { mount: 'repo', patch, checkOnly: true }, FULL_AUTH)
    );
    assert.equal(check.ok, true);
    assert.equal(check.checkOnly, true);

    // Read-only mode blocks write tools
    svc.readOnly = true;
    await assert.rejects(
      () => svc.callTool('git_commit', { mount: 'repo', message: 'blocked' }, FULL_AUTH),
      /Read-Only/i
    );

    await svc.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
