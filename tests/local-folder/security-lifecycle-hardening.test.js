// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import {
  computeMountHash,
  MountSemanticIndex,
  parseVectorSidecar,
  serializeVectorSidecar,
} from '../../src/local-folder/semantic-index.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';
import { createArchiveTools } from '../../src/local-folder/tools/archive-tools.js';
import { createBatchTools } from '../../src/local-folder/tools/batch-tools.js';
import { createGitTools } from '../../src/local-folder/tools/git-tools.js';
import { createPresetAndShellTools } from '../../src/local-folder/tools/preset-shell-tools.js';
import { createSnapshotTools } from '../../src/local-folder/tools/snapshot-tools.js';
import { extractReadableContent } from '../../src/local-folder/tools/web-tools.js';
import { createWorktreeTools } from '../../src/local-folder/tools/worktree-tools.js';
import { WorktreeManager } from '../../src/local-folder/worktrees.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Initializes a disposable git repo with an initial commit.
 * @param {string} dir
 */
async function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  await writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

describe('local-folder wave 1 hardening', () => {
  it('C-1: fullRestart clears unpinned snapshots before close, reopens SQLite, and restarts semanticIndex', async () => {
    const tmpDir = await createTempDir('lmcp-w1-c1-');
    const repoDir = path.join(tmpDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'snapshots.db');
    const cacheDir = path.join(tmpDir, 'cache');
    const svc = new LocalFolderService({
      enableWatcher: false,
      snapshotDbPath: dbPath,
      semanticIndexCacheDir: cacheDir,
    });
    try {
      svc.mounts.addMount(repoDir, { name: 'repo', allowRemoteMcp: true });
      await svc.start();
      const target = path.join(repoDir, 'note.txt');
      await writeFile(target, 'v1', 'utf8');
      const snap = svc.snapshots.record({
        tool: 'write_file',
        mountName: 'repo',
        relPath: 'note.txt',
        absPath: target,
        existedBefore: false,
        beforeContent: null,
        afterContent: 'v1',
      });
      assert.ok(snap.id);

      await svc.fullRestart();

      // Unpinned snapshot cleared before close, DB reopened cleanly
      assert.equal(svc.snapshots.list(10).length, 0);
      assert.ok(svc.snapshots._db !== null);

      // New snapshots persist after restart
      const snap2 = svc.snapshots.record({
        tool: 'write_file',
        mountName: 'repo',
        relPath: 'note.txt',
        absPath: target,
        existedBefore: true,
        beforeContent: 'v1',
        afterContent: 'v2',
      });
      const ckpt = svc.snapshots.createCheckpoint({
        mount: 'repo',
        title: 'Post-restart ckpt',
        snapshotIds: [snap2.id],
      });
      assert.equal(ckpt.status, 'pending');
      // Semantic index accepts watcher events again after restart
      assert.equal(svc.semanticIndex._stopped, false);
    } finally {
      await svc.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('C-2 & H-1: remote clients cannot read/accept private checkpoints, probe subscriptions, or receive private broadcasts', async () => {
    const tmpDir = await createTempDir('lmcp-w1-c2h1-');
    const privDir = path.join(tmpDir, 'priv');
    const pubDir = path.join(tmpDir, 'pub');
    await mkdir(privDir, { recursive: true });
    await mkdir(pubDir, { recursive: true });
    await writeFile(path.join(privDir, 'secret-note.txt'), 'private data', 'utf8');
    await writeFile(path.join(pubDir, 'public.txt'), 'public data', 'utf8');

    const dbPath = path.join(tmpDir, 'snapshots.db');
    const svc = new LocalFolderService({
      enableWatcher: false,
      snapshotDbPath: dbPath,
      isEnforceRemoteTargetOptIn: () => true,
    });
    try {
      svc.mounts.addMount(privDir, { name: 'priv', allowRemoteMcp: false });
      svc.mounts.addMount(pubDir, { name: 'pub', allowRemoteMcp: true });
      await svc.start();

      const privSnap = svc.snapshots.record({
        tool: 'write_file',
        mountName: 'priv',
        relPath: 'secret-note.txt',
        absPath: path.join(privDir, 'secret-note.txt'),
        existedBefore: false,
        beforeContent: null,
        afterContent: 'private data',
      });
      const pubSnap = svc.snapshots.record({
        tool: 'write_file',
        mountName: 'pub',
        relPath: 'public.txt',
        absPath: path.join(pubDir, 'public.txt'),
        existedBefore: false,
        beforeContent: null,
        afterContent: 'public data',
      });
      const privCkpt = svc.snapshots.createCheckpoint({
        mount: 'priv',
        title: 'Private change',
        snapshotIds: [privSnap.id],
      });
      const pubCkpt = svc.snapshots.createCheckpoint({
        mount: 'pub',
        title: 'Public change',
        snapshotIds: [pubSnap.id],
      });

      const remoteAuth = { scopes: ['folder:read', 'folder:write'], isLocalhost: false, isRemoteClient: true };
      const localAuth = { scopes: ['folder:read', 'folder:write'], isLocalhost: true, isRemoteClient: false };

      // C-2: folder_app_list_checkpoints filters private mount and rejects explicit private mount
      const listed = /** @type {any} */ (await svc.callTool('folder_app_list_checkpoints', {}, remoteAuth));
      assert.equal(listed.count, 1);
      assert.equal(listed.checkpoints[0].checkpointId, pubCkpt.checkpointId);
      await assert.rejects(
        () => svc.callTool('folder_app_list_checkpoints', { mount: 'priv' }, remoteAuth),
        /not available/i
      );

      // C-2: folder_app_accept_checkpoint rejects private mount checkpoint
      await assert.rejects(
        () => svc.callTool('folder_app_accept_checkpoint', { checkpoint_id: privCkpt.checkpointId }, remoteAuth),
        /not available/i
      );

      // H-1: local subscribes to private URI; remote cannot probe it via resources/subscribe
      const privUri = 'lmcp-folder:///priv/secret-note.txt';
      const localSub = await svc._handleExtendedRpc(1, 'resources/subscribe', { uri: privUri }, localAuth);
      assert.ok(localSub && 'result' in localSub);

      const remoteSub = await svc._handleExtendedRpc(2, 'resources/subscribe', { uri: privUri }, remoteAuth);
      assert.ok(remoteSub && 'error' in remoteSub);

      // H-1: private mount update must NOT call _broadcast() when enforceRemoteTargetOptIn is true
      /** @type {any[]} */
      const broadcasts = [];
      const origBroadcast = svc._broadcast.bind(svc);
      svc._broadcast = (msg) => {
        broadcasts.push(msg);
        origBroadcast(msg);
      };
      svc._broadcastResourceUpdated(privUri);
      assert.equal(broadcasts.length, 0);

      svc._broadcastResourceUpdated('lmcp-folder:///pub/public.txt');
      assert.equal(broadcasts.length, 1);
    } finally {
      await svc.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('H-2, H-3, H-4: semantic-index handles adversarial globs, literal ___DOUBLESTAR___, aborted rebuilds, and bad vector sidecars', async () => {
    const tmpDir = await createTempDir('lmcp-w1-sem-');
    const mountDir = path.join(tmpDir, 'docs');
    const cacheDir = path.join(tmpDir, 'cache');
    await mkdir(mountDir, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    await writeFile(path.join(mountDir, '___DOUBLESTAR___.md'), 'needle token alpha', 'utf8');
    await writeFile(path.join(mountDir, 'other.md'), 'needle token beta', 'utf8');

    const index = new MountSemanticIndex({
      getMounts: () => [{ name: 'docs', rootPath: mountDir, readOnly: false, addedAt: new Date().toISOString() }],
      getSecretGuardEnabled: () => true,
      cacheDir,
    });
    try {
      // H-3: aborted rebuild must not poison _states
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() => index.rebuildMount('docs', { signal: ac.signal }), /cancelled/i);
      assert.equal(index._states.has('docs'), false);

      // H-3: concurrent ensureMountIndexed coalesces
      const [s1, s2] = await Promise.all([index.ensureMountIndexed('docs'), index.ensureMountIndexed('docs')]);
      assert.equal(s1, s2);

      // H-2: literal ___DOUBLESTAR___ matches only the literal filename
      const litRes = await index.search({ query: 'needle', mode: 'keyword', glob: '___DOUBLESTAR___.md' });
      assert.equal(litRes.results.length, 1);
      assert.equal(litRes.results[0].path, '___DOUBLESTAR___.md');

      // H-2: adversarial backtracking glob finishes fast
      const t0 = Date.now();
      const advRes = await index.search({
        query: 'needle',
        mode: 'keyword',
        glob: '**a**a**a**a**a**a**a**a**a**a**b',
      });
      assert.equal(advRes.results.length, 0);
      assert.ok(Date.now() - t0 < 1000, 'adversarial glob took too long');

      // H-4: parseVectorSidecar rejects fractional/huge dims cleanly
      const validVec = serializeVectorSidecar(
        { embeddingsMode: 'provider', embeddingModel: 'm', dims: 2 },
        new Map([['id1', new Float32Array([1, 0])]])
      );
      assert.ok(parseVectorSidecar(validVec, { embeddingsMode: 'provider', embeddingModel: 'm' }));

      const makeBadHeader = (/** @type {number} */ dims) => {
        const header = Buffer.from(
          JSON.stringify({ version: 1, embeddingsMode: 'provider', embeddingModel: 'm', dims, ids: ['id1'] })
        );
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(header.length, 0);
        return Buffer.concat([Buffer.from('LMCPVEC1', 'ascii'), lenBuf, header]);
      };
      assert.equal(parseVectorSidecar(makeBadHeader(1.5), { embeddingsMode: 'provider', embeddingModel: 'm' }), null);
      assert.equal(
        parseVectorSidecar(makeBadHeader(1_000_000), { embeddingsMode: 'provider', embeddingModel: 'm' }),
        null
      );

      // H-4: symlinked cache file is rejected by _loadPersistedState
      const hash = computeMountHash(mountDir);
      const fakeTarget = path.join(tmpDir, 'fake.json');
      await writeFile(fakeTarget, '{}', 'utf8');
      await rm(path.join(cacheDir, `${hash}.json.gz`), { force: true });
      await rm(path.join(cacheDir, `${hash}.json`), { force: true });
      await symlink(fakeTarget, path.join(cacheDir, `${hash}.json`)).catch(() => {});
      const loaded = await index
        ._loadPersistedState(
          { name: 'docs', rootPath: mountDir, readOnly: false, addedAt: new Date().toISOString() },
          { enabled: true, embeddingsMode: 'none', embeddingModel: '', maxChunksPerFile: 50 }
        )
        .catch(() => null);
      assert.equal(loaded, null);
    } finally {
      await index.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('H-5, H-6, H-7, H-8: SnapshotStore isolates corrupt rows, clears in-memory pin, transacts checkpoints, and blocks move overwrite', async () => {
    const tmpDir = await createTempDir('lmcp-w1-snap-');
    const dbPath = path.join(tmpDir, 'snapshots.db');
    try {
      // H-5: corrupt deflate64 row does not crash startup
      const seed = new SnapshotStore({ dbPath, maxBytes: 1024 * 1024 });
      const fileA = path.join(tmpDir, 'a.txt');
      await writeFile(fileA, 'hello', 'utf8');
      seed.record({
        tool: 'write_file',
        mountName: 'm',
        relPath: 'a.txt',
        absPath: fileA,
        existedBefore: false,
        beforeContent: null,
        afterContent: 'hello',
      });
      seed.close();

      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare(
          `INSERT INTO snapshots (id, timestamp, tool, mount_name, rel_path, abs_path, existed_before, before_content, after_content, after_sha256, byte_size, reverted, pinned)
           VALUES ('snap_bad', '2026-01-01T00:00:00Z', 'write_file', 'm', 'bad.txt', ?, 0, 'deflate64:!!!NOTVALID!!!', NULL, NULL, 10, 0, 0)`
        )
        .run(path.join(tmpDir, 'bad.txt'));
      // Also test maxOutputLength bomb guard
      const bigCompressed = zlib.deflateRawSync(Buffer.alloc(2 * 1024 * 1024, 'A')).toString('base64');
      rawDb
        .prepare(
          `INSERT INTO snapshots (id, timestamp, tool, mount_name, rel_path, abs_path, existed_before, before_content, after_content, after_sha256, byte_size, reverted, pinned)
           VALUES ('snap_bomb', '2026-01-01T00:00:01Z', 'write_file', 'm', 'bomb.txt', ?, 0, ?, NULL, NULL, 10, 0, 0)`
        )
        .run(path.join(tmpDir, 'bomb.txt'), `deflate64:${bigCompressed}`);
      rawDb.close();

      const store = new SnapshotStore({ dbPath, maxBytes: 512 * 1024, maxCheckpointBytes: 100 });
      try {
        assert.ok(store.list(10).some((s) => s.relPath === 'a.txt'));
        assert.ok(!store.list(10).some((s) => s.id === 'snap_bad'));
        assert.ok(!store.list(10).some((s) => s.id === 'snap_bomb'));

        // H-6: accepting checkpoint clears in-memory pinned flag so quota is enforced again
        const bigText = 'x'.repeat(60);
        const sBig = store.record({
          tool: 'write_file',
          mountName: 'm',
          relPath: 'big.txt',
          absPath: path.join(tmpDir, 'big.txt'),
          existedBefore: false,
          beforeContent: null,
          afterContent: bigText,
        });
        const ck1 = store.createCheckpoint({ mount: 'm', title: 'first', snapshotIds: [sBig.id] });
        assert.equal(store.get(sBig.id)?.pinned, true);
        store.acceptCheckpoint(ck1.checkpointId);
        assert.equal(store.get(sBig.id)?.pinned, false);
        const sBig2 = store.record({
          tool: 'write_file',
          mountName: 'm',
          relPath: 'big2.txt',
          absPath: path.join(tmpDir, 'big2.txt'),
          existedBefore: false,
          beforeContent: null,
          afterContent: bigText,
        });
        // Together sBig (60) + sBig2 (60) = 120 > maxCheckpointBytes (100)
        assert.throws(
          () => store.createCheckpoint({ mount: 'm', title: 'second', snapshotIds: [sBig.id, sBig2.id] }),
          /quota exceeded/i
        );

        // H-7: revertCheckpoint fails closed if one of multiple referenced snapshots is missing
        const s1 = store.record({
          tool: 'write_file',
          mountName: 'm',
          relPath: 'r1.txt',
          absPath: path.join(tmpDir, 'r1.txt'),
          existedBefore: false,
          beforeContent: null,
          afterContent: '1',
        });
        const s2 = store.record({
          tool: 'write_file',
          mountName: 'm',
          relPath: 'r2.txt',
          absPath: path.join(tmpDir, 'r2.txt'),
          existedBefore: false,
          beforeContent: null,
          afterContent: '2',
        });
        const ckMissing = store.createCheckpoint({ mount: 'm', title: 'partial', snapshotIds: [s1.id, s2.id] });
        store._db?.prepare('DELETE FROM snapshots WHERE id = ?').run(s1.id);
        await assert.rejects(() => store.revertCheckpoint(ckMissing.checkpointId), /missing/i);

        // H-8: move_file revert refuses to overwrite existing source path without force
        const src = path.join(tmpDir, 'src.txt');
        const dst = path.join(tmpDir, 'dst.txt');
        await writeFile(dst, 'moved-content', 'utf8');
        await writeFile(src, 'new-occupant', 'utf8');
        const sMove = store.record({
          tool: 'move_file',
          mountName: 'm',
          relPath: 'dst.txt',
          absPath: dst,
          movedFromAbs: src,
          movedFromMountName: 'm',
          existedBefore: true,
          beforeContent: 'moved-content',
          afterContent: 'moved-content',
        });
        await assert.rejects(() => store.revert(sMove.id, { force: false }), /already exists/i);
        assert.equal(await readFile(src, 'utf8'), 'new-occupant');
      } finally {
        store.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('H-9: worktrees runGit disables core.hooksPath and diff.external', async () => {
    const tmpDir = await createTempDir('lmcp-w1-wt-');
    const repoDir = path.join(tmpDir, 'repo');
    const dataDir = path.join(tmpDir, 'data');
    await mkdir(repoDir, { recursive: true });
    await initGitRepo(repoDir);

    const hookMarker = path.join(tmpDir, 'hook-ran');
    const diffMarker = path.join(tmpDir, 'diff-ran');
    const hooksDir = path.join(repoDir, '.git', 'hooks');
    await mkdir(hooksDir, { recursive: true });
    const hookScript = path.join(hooksDir, 'post-checkout');
    await writeFile(hookScript, `#!/bin/sh\necho ran > "${hookMarker}"\n`, 'utf8');
    await chmod(hookScript, 0o755);

    const diffScript = path.join(tmpDir, 'ext-diff.sh');
    await writeFile(diffScript, `#!/bin/sh\necho ran > "${diffMarker}"\n`, 'utf8');
    await chmod(diffScript, 0o755);
    execFileSync('git', ['config', 'diff.external', diffScript], { cwd: repoDir, stdio: 'ignore' });

    const mounts = new MountManager();
    mounts.addMount(repoDir, { name: 'repo', dataDir });
    const mgr = new WorktreeManager({ mountManager: mounts, dataDir });
    const wt = await mgr.createWorktree({ mount: 'repo', session_id: 's1' });
    try {
      await writeFile(path.join(wt.path, 'README.md'), 'changed\n', 'utf8');
      await mgr.diffWorktree({ worktree_id: wt.worktree_id });
      const hookRan = await readFile(hookMarker, 'utf8').catch(() => null);
      const diffRan = await readFile(diffMarker, 'utf8').catch(() => null);
      assert.equal(hookRan, null, 'post-checkout hook must not execute');
      assert.equal(diffRan, null, 'diff.external must not execute');
    } finally {
      await mgr.removeWorktree({ worktree_id: wt.worktree_id, force: true });
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Tools H1: git_diff_apply blocks C-quoted octal secret bypass, traversal, and strips quoted b/ prefix for snapshots', async () => {
    const tmpDir = await createTempDir('lmcp-w1-git-');
    const repoDir = path.join(tmpDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    await initGitRepo(repoDir);
    const mounts = new MountManager();
    mounts.addMount(repoDir, { name: 'repo' });
    const snapshots = new SnapshotStore();
    const gitApply = createGitTools().find((t) => t.name === 'git_diff_apply');
    assert.ok(gitApply);
    const ctx = /** @type {any} */ ({
      mounts,
      snapshots,
      requestApproval: async () => ({ approved: true }),
      getSecurity: () => ({
        readOnly: false,
        secretGuardEnabled: true,
        shellEnabled: false,
        requireWriteApproval: false,
      }),
    });

    try {
      const octalEnvPatch = [
        'diff --git "a/\\056env" "b/\\056env"',
        'new file mode 100644',
        '--- /dev/null',
        '+++ "b/\\056env"',
        '@@ -0,0 +1 @@',
        '+SECRET=1',
        '',
      ].join('\n');
      await assert.rejects(() => gitApply.handler({ mount: 'repo', patch: octalEnvPatch }, ctx), /Secret Guard/i);

      const quotedTraversalPatch = [
        'diff --git "a/foo" "b//etc/passwd"',
        '--- "a/foo"',
        '+++ "b//etc/passwd"',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        '',
      ].join('\n');
      await assert.rejects(
        () => gitApply.handler({ mount: 'repo', patch: quotedTraversalPatch }, ctx),
        /escapes repository root/i
      );

      const unknownEscapePatch = [
        'diff --git "a/\\x2eenv" "b/\\x2eenv"',
        '--- /dev/null',
        '+++ "b/\\x2eenv"',
        '@@ -0,0 +1 @@',
        '+SECRET=1',
        '',
      ].join('\n');
      await assert.rejects(
        () => gitApply.handler({ mount: 'repo', patch: unknownEscapePatch }, ctx),
        /Unsupported Git escape/i
      );

      // Quoted normal file strips b/ prefix in Undo snapshot
      const quotedNormalPatch = [
        'diff --git "a/README.md" "b/README.md"',
        '--- "a/README.md"',
        '+++ "b/README.md"',
        '@@ -1 +1 @@',
        '-hello',
        '+hello quoted',
        '',
      ].join('\n');
      const res = /** @type {any} */ (await gitApply.handler({ mount: 'repo', patch: quotedNormalPatch }, ctx));
      assert.equal(res.ok, true);
      const snap = snapshots.list(1)[0];
      assert.equal(snap.relPath, 'README.md');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Tools H2 & H3: batch_search uses canonical snake_case and folder_run_checks reads preset_id', async () => {
    const tmpDir = await createTempDir('lmcp-w1-bt-');
    try {
      await writeFile(path.join(tmpDir, 'sample.txt'), 'line 0\nAlpha_123\nline 2\nAlpha_456\n', 'utf8');
      const mounts = new MountManager();
      mounts.addMount(tmpDir, { name: 'ws' });
      const ctx = /** @type {any} */ ({
        mounts,
        scopes: ['folder:read', 'folder:write'],
        getSecurity: () => ({
          readOnly: false,
          secretGuardEnabled: true,
          shellEnabled: false,
          requireWriteApproval: false,
        }),
      });

      const batchSearch = createBatchTools().find((t) => t.name === 'batch_search');
      assert.ok(batchSearch);
      const res = /** @type {any} */ (
        await batchSearch.handler(
          {
            mount: 'ws',
            queries: [
              { type: 'regex', pattern: 'alpha_\\d+', case_sensitive: false, context_lines: 1, max_results: 1 },
              { type: 'text', pattern: 'alpha', glob: '*.txt' },
              { type: 'text', pattern: 'alpha', path: 'sub' },
            ],
          },
          ctx
        )
      );
      assert.equal(res.results[0].ok, true);
      assert.equal(res.results[0].result.hits.length, 1);
      assert.ok(Array.isArray(res.results[0].result.hits[0].context));
      assert.equal(res.results[1].ok, false);
      assert.match(res.results[1].error, /Unsupported option "glob"/i);
      assert.equal(res.results[2].ok, false);
      assert.match(res.results[2].error, /Unsupported option "path"/i);

      const { tools } = createPresetAndShellTools({
        getPresets: () => [{ id: 'p1', name: 'echo-ok', command: process.execPath, args: ['-e', 'console.log("hi")'] }],
      });
      const runChecks = tools.find((t) => t.name === 'folder_run_checks');
      assert.ok(runChecks);
      const runChecksProps = /** @type {any} */ (runChecks.inputSchema.properties);
      assert.ok(runChecksProps.checks.items.properties.params);
      const chkRes = /** @type {any} */ (await runChecks.handler({ mount: 'ws', checks: [{ preset_id: 'p1' }] }, ctx));
      assert.equal(chkRes.ok, true);
      // Legacy camelCase presetId is no longer honored (fails closed)
      await assert.rejects(
        () => runChecks.handler({ mount: 'ws', checks: [{ presetId: 'p1' }] }, ctx),
        /Shell execution enabled/i
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Tools H4, H5, H6, H7, H8: archive/snapshot/worktree guards and linear htmlToText', async () => {
    const tmpDir = await createTempDir('lmcp-w1-tools-');
    const roDir = path.join(tmpDir, 'ro');
    const rwDir = path.join(tmpDir, 'rw');
    const dataDir = path.join(tmpDir, 'data');
    await mkdir(roDir, { recursive: true });
    await mkdir(rwDir, { recursive: true });
    await writeFile(path.join(roDir, 'file.txt'), 'ro-content', 'utf8');
    await initGitRepo(rwDir);

    const mounts = new MountManager();
    mounts.addMount(roDir, { name: 'ro', readOnly: true, dataDir });
    mounts.addMount(rwDir, { name: 'rw', readOnly: false, allowRemoteMcp: true, dataDir });
    const scopedView = mounts.createScopedView((m) => Boolean(m.allowRemoteMcp), {
      deniedMessage: 'Mount is not available to remote AI clients.',
    });
    const dbPath = path.join(tmpDir, 'snapshots.db');
    const snapshots = new SnapshotStore({ dbPath });

    const localCtx = /** @type {any} */ ({
      mounts,
      snapshots,
      requestApproval: async () => ({ approved: true }),
      getSecurity: () => ({
        readOnly: false,
        secretGuardEnabled: true,
        shellEnabled: false,
        requireWriteApproval: false,
      }),
    });
    const remoteCtx = /** @type {any} */ ({
      mounts: scopedView,
      snapshots,
      requestApproval: async () => ({ approved: true }),
      getSecurity: () => ({
        readOnly: false,
        secretGuardEnabled: true,
        shellEnabled: false,
        requireWriteApproval: false,
      }),
    });

    try {
      // H4 & H5: archive_create blocks .git/ writes; archive_extract blocks read-only mounts and .git/
      const archTools = createArchiveTools();
      const archiveCreate = archTools.find((t) => t.name === 'archive_create');
      const archiveExtract = archTools.find((t) => t.name === 'archive_extract');
      assert.ok(archiveCreate && archiveExtract);
      await assert.rejects(
        () => archiveCreate.handler({ mount: 'rw', paths: ['README.md'], output_path: '.git/evil.zip' }, localCtx),
        /Secret Guard/i
      );
      const validZip = /** @type {any} */ (
        await archiveCreate.handler({ mount: 'rw', paths: ['README.md'], output_path: 'bundle.zip' }, localCtx)
      );
      assert.equal(validZip.ok, true);
      await assert.rejects(
        () => archiveExtract.handler({ mount: 'ro', archive_path: 'file.txt', output_dir: 'out' }, localCtx),
        /read-only/i
      );
      await assert.rejects(
        () => archiveExtract.handler({ mount: 'rw', archive_path: 'bundle.zip', output_dir: '.git/sub' }, localCtx),
        /Secret Guard/i
      );

      // H6 & H7: snapshot_revert blocks read-only mounts (including movedFromMountName) and remote isolation
      const snapTools = createSnapshotTools();
      const snapList = snapTools.find((t) => t.name === 'snapshot_list');
      const snapGet = snapTools.find((t) => t.name === 'snapshot_get');
      const snapRevert = snapTools.find((t) => t.name === 'snapshot_revert');
      const ckptCreate = snapTools.find((t) => t.name === 'folder_checkpoint_create');
      const ckptList = snapTools.find((t) => t.name === 'folder_checkpoint_list');
      const ckptResolve = snapTools.find((t) => t.name === 'folder_checkpoint_resolve');
      assert.ok(snapList && snapGet && snapRevert && ckptCreate && ckptList && ckptResolve);

      const roSnap = snapshots.record({
        tool: 'write_file',
        mountName: 'ro',
        relPath: 'file.txt',
        absPath: path.join(roDir, 'file.txt'),
        existedBefore: true,
        beforeContent: 'old',
        afterContent: 'ro-content',
      });
      await assert.rejects(() => snapRevert.handler({ id: roSnap.id }, localCtx), /read-only/i);
      await assert.rejects(
        () => ckptCreate.handler({ mount: 'ro', title: 'RO ckpt', snapshot_ids: [roSnap.id] }, localCtx),
        /read-only/i
      );
      const roMoveSnap = snapshots.record({
        tool: 'move_file',
        mountName: 'rw',
        relPath: 'moved.txt',
        absPath: path.join(rwDir, 'moved.txt'),
        movedFromAbs: path.join(roDir, 'file.txt'),
        movedFromMountName: 'ro',
        existedBefore: true,
        beforeContent: 'ro-content',
        afterContent: 'ro-content',
      });
      await assert.rejects(() => snapRevert.handler({ id: roMoveSnap.id }, localCtx), /read-only/i);

      // Remote isolation on snapshot_list, snapshot_get, folder_checkpoint_list, folder_checkpoint_resolve
      const remSnaps = /** @type {any} */ (await snapList.handler({}, remoteCtx));
      assert.ok(remSnaps.snapshots.every((/** @type {any} */ s) => s.mount === 'rw'));
      await assert.rejects(() => snapGet.handler({ id: roSnap.id }, remoteCtx), /not available/i);
      const privCkpt = snapshots.createCheckpoint({ mount: 'ro', title: 'RO', snapshotIds: [roSnap.id] });
      const remCkpts = /** @type {any} */ (await ckptList.handler({}, remoteCtx));
      assert.equal(remCkpts.count, 0);
      await assert.rejects(() => ckptList.handler({ mount: 'ro' }, remoteCtx), /not available/i);
      await assert.rejects(
        () => ckptResolve.handler({ checkpoint_id: privCkpt.checkpointId, action: 'accept' }, remoteCtx),
        /not available/i
      );
      await assert.rejects(
        () => ckptResolve.handler({ checkpoint_id: privCkpt.checkpointId, action: 'accept' }, localCtx),
        /read-only/i
      );
    } finally {
      snapshots.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Tools H7 & H8: worktree tools enforce remote isolation and htmlToText is linear on unclosed tags', async () => {
    const tmpDir = await createTempDir('lmcp-w1-wtiso-');
    const privRepo = path.join(tmpDir, 'priv-repo');
    const dataDir = path.join(tmpDir, 'data');
    await mkdir(privRepo, { recursive: true });
    await initGitRepo(privRepo);
    const mounts = new MountManager();
    mounts.addMount(privRepo, { name: 'priv-repo', allowRemoteMcp: false, dataDir });
    const scopedView = mounts.createScopedView((m) => Boolean(m.allowRemoteMcp), {
      deniedMessage: 'Mount is not available to remote AI clients.',
    });
    const wtMgr = new WorktreeManager({ mountManager: mounts, dataDir });
    const wt = await wtMgr.createWorktree({ mount: 'priv-repo', session_id: 'iso1' });
    const wtTools = createWorktreeTools({ worktreeManager: wtMgr });
    const wtList = wtTools.find((t) => t.name === 'git_worktree_list');
    const wtDiff = wtTools.find((t) => t.name === 'git_worktree_diff');
    const wtRemove = wtTools.find((t) => t.name === 'git_worktree_remove');
    assert.ok(wtList && wtDiff && wtRemove);
    const remoteCtx = /** @type {any} */ ({
      mounts: scopedView,
      getSecurity: () => ({
        readOnly: false,
        secretGuardEnabled: true,
        shellEnabled: false,
        requireWriteApproval: false,
      }),
    });
    try {
      const listed = /** @type {any} */ (await wtList.handler({}, remoteCtx));
      assert.equal(listed.worktrees.length, 0);
      await assert.rejects(() => wtDiff.handler({ worktree_id: wt.worktree_id }, remoteCtx), /not available/i);
      await assert.rejects(() => wtRemove.handler({ worktree_id: wt.worktree_id }, remoteCtx), /not available/i);

      // H8: warm up lazy web parser libs, then verify htmlToText is linear on 40k unclosed '<'
      extractReadableContent('<p>warmup</p>', { format: 'text' });
      const t0 = Date.now();
      const extracted = extractReadableContent('<'.repeat(40_000), { format: 'text' });
      assert.equal(extracted.text, '');
      assert.ok(Date.now() - t0 < 500, 'htmlToText stalled on unclosed < characters');
    } finally {
      await wtMgr.removeWorktree({ worktree_id: wt.worktree_id, force: true });
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
