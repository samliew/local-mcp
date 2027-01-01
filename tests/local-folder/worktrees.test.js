// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { createWorktreeTools } from '../../src/local-folder/tools/worktree-tools.js';
import {
  assertSafeBranchName,
  buildWorktreeMountAlias,
  isGitRepoOrWorktree,
  runGit,
  WorktreeManager,
} from '../../src/local-folder/worktrees.js';
import { validateMountPathSafety } from '../../src/shared/path-safety.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Initializes a real local Git repo with an initial commit.
 *
 * @param {string} repoDir
 */
async function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  await runGit(repoDir, ['init', '-b', 'main']);
  await runGit(repoDir, ['config', 'user.email', 'qa@example.com']);
  await runGit(repoDir, ['config', 'user.name', 'Local MCP QA']);
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'primary-v1\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.env'), 'API_KEY=secret-123\n', 'utf8');
  await runGit(repoDir, ['add', 'app.txt']);
  await runGit(repoDir, ['commit', '-m', 'init']);
}

describe('Phase 2.1: Ephemeral Isolated Git Worktree Mode', () => {
  it('validates branch names strictly and builds collision-free wt-<mount>-<session> aliases', () => {
    assert.equal(assertSafeBranchName('feat/wt-1'), 'feat/wt-1');
    assert.throws(() => assertSafeBranchName('-bad'), /Invalid branch_name/);
    assert.throws(() => assertSafeBranchName('a..b'), /Invalid branch_name/);
    assert.throws(() => assertSafeBranchName('a:b'), /Invalid branch_name/);
    assert.throws(() => assertSafeBranchName('main@{0}'), /Invalid branch_name/);
    assert.throws(() => assertSafeBranchName('refs/heads/x.lock'), /Invalid branch_name/);

    const a = buildWorktreeMountAlias('repo-a', 'sess1');
    const b = buildWorktreeMountAlias('repo-b', 'sess1');
    assert.equal(a, 'wt-repo-a-sess1');
    assert.equal(b, 'wt-repo-b-sess1');
    assert.notEqual(a, b);
  });

  it('validateMountPathSafety allows ONLY scoped <dataDir>/worktrees/<mount>/<session>/ subtree', async (t) => {
    const dataDir = await createTempDir('lmcp-wt-safety-', t);
    assert.equal(validateMountPathSafety(dataDir, { dataDir }).safe, false);
    assert.equal(validateMountPathSafety(path.join(dataDir, 'config.json'), { dataDir }).safe, false);
    assert.equal(validateMountPathSafety(path.join(dataDir, 'worktrees'), { dataDir }).safe, false);
    assert.equal(validateMountPathSafety(path.join(dataDir, 'worktrees', 'repo-a'), { dataDir }).safe, false);
    assert.equal(validateMountPathSafety(path.join(dataDir, 'worktrees', 'repo-a', 'sess-1'), { dataDir }).safe, true);
    assert.equal(
      validateMountPathSafety(path.join(dataDir, 'worktrees', 'repo-a', 'sess-1', 'nested'), { dataDir }).safe,
      true
    );
  });

  it('creates isolated worktrees, leaves primary checkout untouched, enforces Secret Guard, prunes orphans, and cleans up', async (t) => {
    const root = await createTempDir('lmcp-wt-int-', t);
    const dataDir = path.join(root, 'data');
    const repoA = path.join(root, 'repo-a');
    const repoB = path.join(root, 'repo-b');
    fs.mkdirSync(dataDir, { recursive: true });
    await initGitRepo(repoA);
    await initGitRepo(repoB);

    const mounts = new MountManager();
    mounts.addMount(repoA, { dataDir });
    mounts.addMount(repoB, { dataDir });

    const wtMgr = new WorktreeManager({ mountManager: mounts, dataDir });
    const tools = new Map(createWorktreeTools({ worktreeManager: wtMgr }).map((tool) => [tool.name, tool]));
    const ctx = {
      mounts,
      snapshots: /** @type {any} */ ({}),
      getSecurity: () => ({ readOnly: false, shellEnabled: false }),
      requestApproval: async () => ({ approved: true, reason: '' }),
      signal: undefined,
    };

    // Create two worktrees sharing the same session_id across different mounts (no collision).
    const wtA = /** @type {any} */ (
      await tools
        .get('git_worktree_create')
        ?.handler({ mount: 'repo-a', branch_name: 'wt/feat-a', session_id: 'shared-sess' }, ctx)
    );
    const wtB = /** @type {any} */ (
      await tools
        .get('git_worktree_create')
        ?.handler({ mount: 'repo-b', branch_name: 'wt/feat-b', session_id: 'shared-sess' }, ctx)
    );
    assert.equal(wtA.worktree_id, 'wt-repo-a-shared-sess');
    assert.equal(wtB.worktree_id, 'wt-repo-b-shared-sess');
    assert.equal(isGitRepoOrWorktree(wtA.path), true, 'linked worktree .git file indirection must be recognized');

    // Ephemeral mounts excluded from persistent mount list.
    assert.equal(mounts.getMount(wtA.worktree_id)?.ephemeral, true);
    assert.deepEqual(
      mounts
        .listPersistentMounts()
        .map((m) => m.name)
        .sort(),
      ['repo-a', 'repo-b']
    );

    // Edits inside worktree do NOT mutate primary checkout.
    fs.writeFileSync(path.join(wtA.path, 'app.txt'), 'worktree-v2\n', 'utf8');
    assert.equal(fs.readFileSync(path.join(repoA, 'app.txt'), 'utf8'), 'primary-v1\n');

    // Secret Guard blocks .env inside worktree.
    const envPath = path.join(wtA.path, '.env');
    assert.equal(checkSecretGuard(envPath).blocked, true);

    // git_worktree_list and git_worktree_diff reflect changes cleanly.
    const listed = /** @type {any} */ (await tools.get('git_worktree_list')?.handler({}, ctx));
    assert.equal(listed.worktrees.length, 2);

    const diffRes = /** @type {any} */ (
      await tools.get('git_worktree_diff')?.handler({ worktree_id: wtA.worktree_id }, ctx)
    );
    assert.match(diffRes.diff, /worktree-v2/);

    // Orphan pruning removes untracked stale directories without touching active ones.
    const orphanDir = path.join(dataDir, 'worktrees', 'repo-a', 'orphan-old');
    fs.mkdirSync(orphanDir, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(orphanDir, oldTime, oldTime);
    // Simulate case-normalised Windows key for an active mixed-case worktree directory.
    const mixedDir = path.join(dataDir, 'worktrees', 'RepoMixed', 'SessUpper');
    fs.mkdirSync(mixedDir, { recursive: true });
    fs.utimesSync(mixedDir, oldTime, oldTime);
    const mixedAlias = 'wt-RepoMixed-SessUpper';
    /** @type {any} */ (wtMgr)._worktrees.set(/** @type {any} */ (wtMgr)._key(mixedAlias), {
      worktree_id: mixedAlias,
      mount: 'RepoMixed',
      session: 'SessUpper',
      path: mixedDir,
      branch: 'wt/mixed',
      createdAt: oldTime.toISOString(),
    });
    const pruneRes = await wtMgr.pruneOrphanedWorktrees({ maxAgeMs: 60 * 60 * 1000 });
    assert.equal(pruneRes.removed.length, 1);
    assert.equal(fs.existsSync(orphanDir), false);
    assert.equal(fs.existsSync(wtA.path), true);
    assert.equal(fs.existsSync(mixedDir), true);
    /** @type {any} */ (wtMgr)._worktrees.delete(/** @type {any} */ (wtMgr)._key(mixedAlias));
    fs.rmSync(path.join(dataDir, 'worktrees', 'RepoMixed'), { recursive: true, force: true });

    // Removing worktree cleans up disk & mount registration without merging into primary.
    const rmRes = /** @type {any} */ (
      await tools.get('git_worktree_remove')?.handler({ worktree_id: wtA.worktree_id, force: true, prune: true }, ctx)
    );
    assert.equal(rmRes.ok, true);
    assert.equal(fs.existsSync(wtA.path), false);
    assert.equal(mounts.getMount(wtA.worktree_id), null);
    assert.equal(fs.readFileSync(path.join(repoA, 'app.txt'), 'utf8'), 'primary-v1\n');

    // Clean up second worktree.
    await tools.get('git_worktree_remove')?.handler({ worktree_id: wtB.worktree_id, force: true, prune: true }, ctx);
    const gitWtList = await runGit(repoA, ['worktree', 'list']);
    assert.equal(gitWtList.includes(wtA.worktree_id), false);
  });
});
