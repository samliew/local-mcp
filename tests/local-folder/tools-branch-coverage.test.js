// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { createTempDir } from '../helpers/test-utils.js';

const AUTO_APPROVE = /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) });
const DENY_APPROVE = /** @type {any} */ ({ requestApproval: async () => ({ approved: false, reason: 'nope' }) });
const FULL_AUTH = { scopes: ['folder:read', 'folder:write', 'folder:shell'], isLocalhost: true };

/**
 * @param {string} rootDir
 * @param {{ readOnly?: boolean, secretGuardEnabled?: boolean, requireWriteApproval?: boolean, approvalQueue?: any, mountReadOnly?: boolean }} [opts]
 */
async function makeService(rootDir, opts = {}) {
  const svc = new LocalFolderService({
    initialMounts: [
      { name: 'ws', rootPath: rootDir, readOnly: opts.mountReadOnly ?? false, addedAt: new Date().toISOString() },
    ],
    enableWatcher: false,
    readOnly: opts.readOnly ?? false,
    secretGuardEnabled: opts.secretGuardEnabled ?? true,
    requireWriteApproval: opts.requireWriteApproval ?? false,
    approvalQueue: opts.approvalQueue ?? AUTO_APPROVE,
  });
  await svc.start();
  return svc;
}

/** @param {string} dir */
function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'app.txt'), 'alpha\nbeta\n', 'utf8');
  execFileSync('git', ['add', 'app.txt'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

test('snapshot tools: list filters, get missing/binary/secret, revert guards & restore', async (t) => {
  const dir = await createTempDir('lmcp-snap-bc-', t);
  writeFileSync(path.join(dir, 'src-a.txt'), 'hello\nworld\n', 'utf8');
  writeFileSync(path.join(dir, 'other.txt'), 'other\n', 'utf8');
  const svc = await makeService(dir);
  t.after(() => svc.stop());

  // Empty snapshot_list
  const emptyList = /** @type {any} */ (await svc.callTool('snapshot_list', {}, FULL_AUTH));
  assert.equal(emptyList.count, 0);

  // Create snapshots: edit, delete, move, binary-null
  const editSnap = /** @type {any} */ (
    await svc.callTool('edit_file', { mount: 'ws', path: 'src-a.txt', old_text: 'world', new_text: 'mars' }, FULL_AUTH)
  );
  const delSnap = /** @type {any} */ (await svc.callTool('delete_file', { mount: 'ws', path: 'other.txt' }, FULL_AUTH));
  const moveSnap = /** @type {any} */ (
    await svc.callTool('move_file', { mount: 'ws', from: 'src-a.txt', to: 'moved.txt' }, FULL_AUTH)
  );
  // Record a secret snapshot and a binary snapshot directly
  const snaps = svc.snapshots;
  const secretRec = snaps.record({
    tool: 'write_file',
    mountName: 'ws',
    relPath: '.env',
    absPath: path.join(dir, '.env'),
    existedBefore: false,
    beforeContent: null,
    afterContent: 'KEY=1',
  });
  const nullRec = snaps.record({
    tool: 'write_file',
    mountName: 'ws',
    relPath: 'bin.dat',
    absPath: path.join(dir, 'bin.dat'),
    existedBefore: false,
    beforeContent: null,
    afterContent: null,
  });

  // Filtered list hides .env and respects pathPrefix & limit
  const filtered = /** @type {any} */ (
    await svc.callTool('snapshot_list', { limit: 10, path_prefix: 'bin' }, FULL_AUTH)
  );
  assert.equal(filtered.count, 1);
  assert.equal(filtered.snapshots[0].id, nullRec.id);
  const allFiltered = /** @type {any} */ (await svc.callTool('snapshot_list', { limit: 100 }, FULL_AUTH));
  assert.ok(!allFiltered.snapshots.some((/** @type {any} */ s) => s.path === '.env'));

  // snapshot_get errors and no-content diff
  await assert.rejects(() => svc.callTool('snapshot_get', { id: '  ' }, FULL_AUTH), /required/);
  await assert.rejects(() => svc.callTool('snapshot_get', { id: 'missing-id' }, FULL_AUTH), /not found/);
  await assert.rejects(() => svc.callTool('snapshot_get', { id: secretRec.id }, FULL_AUTH), /Secret Guard/);
  const nullGet = /** @type {any} */ (await svc.callTool('snapshot_get', { id: nullRec.id }, FULL_AUTH));
  assert.match(nullGet.diff, /no text content/);

  // snapshot_revert dryRun branches: moved_back, restored, deleted
  const dryMove = /** @type {any} */ (
    await svc.callTool('snapshot_revert', { id: moveSnap.snapshotId, dry_run: true }, FULL_AUTH)
  );
  assert.equal(dryMove.action, 'moved_back');
  const dryDel = /** @type {any} */ (
    await svc.callTool('snapshot_revert', { id: delSnap.snapshotId, dry_run: true }, FULL_AUTH)
  );
  assert.equal(dryDel.action, 'restored');
  const dryNew = /** @type {any} */ (
    await svc.callTool('snapshot_revert', { id: nullRec.id, dry_run: true }, FULL_AUTH)
  );
  assert.equal(dryNew.action, 'deleted');

  // Restore deleted file
  const revDel = /** @type {any} */ (
    await svc.callTool('snapshot_revert', { id: delSnap.snapshotId, dry_run: false }, FULL_AUTH)
  );
  assert.equal(revDel.ok, true);
  assert.equal(readFileSync(path.join(dir, 'other.txt'), 'utf8'), 'other\n');

  // Guard errors on snapshot_revert
  await assert.rejects(() => svc.callTool('snapshot_revert', { id: '' }, FULL_AUTH), /required/);
  await assert.rejects(() => svc.callTool('snapshot_revert', { id: 'missing-id' }, FULL_AUTH), /not found/);
  await assert.rejects(() => svc.callTool('snapshot_revert', { id: secretRec.id }, FULL_AUTH), /Secret Guard/);

  // Secret movedFromAbs guard
  const secretMoveRec = snaps.record({
    tool: 'move_file',
    mountName: 'ws',
    relPath: 'safe.txt',
    absPath: path.join(dir, 'safe.txt'),
    movedFromAbs: path.join(dir, '.env'),
    movedFromMountName: 'ws',
    existedBefore: false,
    beforeContent: null,
    afterContent: null,
  });
  await assert.rejects(() => svc.callTool('snapshot_revert', { id: secretMoveRec.id }, FULL_AUTH), /original source/);

  // Approval denial & readOnly
  const svcDeny = await makeService(dir, { approvalQueue: DENY_APPROVE });
  t.after(() => svcDeny.stop());
  const denyRec = svcDeny.snapshots.record({
    tool: 'write_file',
    mountName: 'ws',
    relPath: 'other.txt',
    absPath: path.join(dir, 'other.txt'),
    existedBefore: true,
    beforeContent: 'a',
    afterContent: 'b',
  });
  await assert.rejects(() => svcDeny.callTool('snapshot_revert', { id: denyRec.id }, FULL_AUTH), /denied|nope/i);
  svc.readOnly = true;
  await assert.rejects(() => svc.callTool('snapshot_revert', { id: editSnap.snapshotId }, FULL_AUTH), /Read-Only/i);
});

test('archive tools: create/extract/list tar.gz & zip plus error/guard branches', async (t) => {
  const dir = await createTempDir('lmcp-arch-bc-', t);
  mkdirSync(path.join(dir, 'sub', 'node_modules'), { recursive: true });
  mkdirSync(path.join(dir, 'sub', '.git'), { recursive: true });
  writeFileSync(path.join(dir, 'sub', 'doc.txt'), 'hello '.repeat(100), 'utf8');
  writeFileSync(path.join(dir, 'sub', 'tiny.txt'), 'x', 'utf8');
  writeFileSync(path.join(dir, 'sub', '.env'), 'SECRET=1\n', 'utf8');
  writeFileSync(path.join(dir, 'sub', 'node_modules', 'skip.js'), 'skip', 'utf8');
  writeFileSync(path.join(dir, 'sub', '.git', 'HEAD'), 'ref: refs/heads/main', 'utf8');
  try {
    symlinkSync(path.join(dir, 'sub', 'doc.txt'), path.join(dir, 'link.txt'));
    symlinkSync(path.join(dir, 'sub', 'doc.txt'), path.join(dir, 'arch-link.zip'));
  } catch {
    // Symlinks may be unavailable on restricted filesystems.
  }

  const svc = await makeService(dir);
  t.after(() => svc.stop());

  // Validation & Secret Guard errors on archive_create
  await assert.rejects(
    () => svc.callTool('archive_create', { mount: 'ws', paths: [], output_path: 'a.zip' }, FULL_AUTH),
    /At least one source/
  );
  await assert.rejects(
    () => svc.callTool('archive_create', { mount: 'ws', paths: ['sub'], output_path: '' }, FULL_AUTH),
    /output_path is required/
  );
  await assert.rejects(
    () => svc.callTool('archive_create', { mount: 'ws', paths: ['sub'], output_path: '.env' }, FULL_AUTH),
    /Secret Guard/
  );
  await assert.rejects(
    () => svc.callTool('archive_create', { mount: 'ws', paths: ['sub/.env'], output_path: 'empty.zip' }, FULL_AUTH),
    /No eligible files/
  );

  // Zip create skips .env, .git, node_modules; compresses doc.txt and stores tiny.txt
  const zipRes = /** @type {any} */ (
    await svc.callTool('archive_create', { mount: 'ws', paths: ['sub'], output_path: 'out.zip' }, FULL_AUTH)
  );
  assert.equal(zipRes.fileCount, 2);
  assert.deepEqual(zipRes.skippedSecrets, ['sub/.env']);

  // archive_list on valid zip & guards
  const listRes = /** @type {any} */ (
    await svc.callTool('archive_list', { mount: 'ws', archive_path: 'out.zip', max_entries: 1 }, FULL_AUTH)
  );
  assert.equal(listRes.ok, true);
  assert.equal(listRes.truncated, true);
  await assert.rejects(
    () => svc.callTool('archive_list', { mount: 'ws', archive_path: '.env' }, FULL_AUTH),
    /Secret Guard/
  );
  await assert.rejects(
    () => svc.callTool('archive_list', { mount: 'ws', archive_path: 'sub' }, FULL_AUTH),
    /not a regular file/
  );
  await assert.rejects(
    () => svc.callTool('archive_list', { mount: 'ws', archive_path: 'missing.zip' }, FULL_AUTH),
    /ENOENT|not found|does not exist/i
  );

  // tar.gz create, list, extract
  const tgzRes = /** @type {any} */ (
    await svc.callTool(
      'archive_create',
      { mount: 'ws', paths: ['sub'], output_path: 'out.tar.gz', format: 'tar.gz' },
      FULL_AUTH
    )
  );
  assert.equal(tgzRes.format, 'tar.gz');
  const tgzList = /** @type {any} */ (
    await svc.callTool('archive_list', { mount: 'ws', archive_path: 'out.tar.gz' }, FULL_AUTH)
  );
  assert.equal(tgzList.entryCount, 2);
  const tgzExt = /** @type {any} */ (
    await svc.callTool('archive_extract', { mount: 'ws', archive_path: 'out.tar.gz', output_dir: 'ext-tgz' }, FULL_AUTH)
  );
  assert.equal(tgzExt.entryCount, 2);

  // archive_extract Secret Guard & traversal
  await assert.rejects(
    () => svc.callTool('archive_extract', { mount: 'ws', archive_path: '.env', output_dir: 'ext' }, FULL_AUTH),
    /Secret Guard/
  );
  await assert.rejects(
    () =>
      svc.callTool('archive_extract', { mount: 'ws', archive_path: 'out.zip', output_dir: '../outside' }, FULL_AUTH),
    /escapes|outside|traversal/i
  );

  // Unsupported format
  writeFileSync(path.join(dir, 'bad.rar'), 'not-an-archive', 'utf8');
  await assert.rejects(
    () => svc.callTool('archive_list', { mount: 'ws', archive_path: 'bad.rar' }, FULL_AUTH),
    /Unsupported|format|invalid/i
  );

  // Approval denial & readOnly mode
  const svcDeny = await makeService(dir, { approvalQueue: DENY_APPROVE });
  t.after(() => svcDeny.stop());
  await assert.rejects(
    () => svcDeny.callTool('archive_create', { mount: 'ws', paths: ['sub'], output_path: 'd.zip' }, FULL_AUTH),
    /denied|nope/i
  );
  await assert.rejects(
    () => svcDeny.callTool('archive_extract', { mount: 'ws', archive_path: 'out.zip', output_dir: 'd' }, FULL_AUTH),
    /denied|nope/i
  );
  svc.readOnly = true;
  await assert.rejects(
    () => svc.callTool('archive_create', { mount: 'ws', paths: ['sub'], output_path: 'r.zip' }, FULL_AUTH),
    /Read-Only/i
  );
  await assert.rejects(
    () => svc.callTool('archive_extract', { mount: 'ws', archive_path: 'out.zip', output_dir: 'r' }, FULL_AUTH),
    /Read-Only/i
  );
});

test('git tools: non-git, bad refs, flag injection, secret guard, readOnly & approval denial', async (t) => {
  const plainDir = await createTempDir('lmcp-nongit-', t);
  const svcPlain = await makeService(plainDir);
  t.after(() => svcPlain.stop());
  await assert.rejects(() => svcPlain.callTool('git_status', { mount: 'ws' }, FULL_AUTH), /not a git/i);

  const dir = await createTempDir('lmcp-git-bc-', t);
  initGitRepo(dir);
  writeFileSync(path.join(dir, '.env'), 'SECRET=1\n', 'utf8');
  const svc = await makeService(dir);
  t.after(() => svc.stop());

  // git_status hides .env
  const st = /** @type {any} */ (await svc.callTool('git_status', { mount: 'ws' }, FULL_AUTH));
  assert.doesNotMatch(st.output, /\.env/);

  // git_log limit clamping & git_branches
  const log = /** @type {any} */ (await svc.callTool('git_log', { mount: 'ws', limit: 999 }, FULL_AUTH));
  assert.match(log.output, /init/);
  const br = /** @type {any} */ (await svc.callTool('git_branches', { mount: 'ws' }, FULL_AUTH));
  assert.ok(br.output.length > 0);

  // git_diff guards & empty diff
  const diffEmpty = /** @type {any} */ (await svc.callTool('git_diff', { mount: 'ws', staged: true }, FULL_AUTH));
  assert.equal(diffEmpty.output, '');
  await assert.rejects(() => svc.callTool('git_diff', { mount: 'ws', ref: '--exec=sh' }, FULL_AUTH), /Invalid git ref/);
  await assert.rejects(
    () => svc.callTool('git_diff', { mount: 'ws', ref: ':0:app.txt' }, FULL_AUTH),
    /Invalid git ref/
  );
  await assert.rejects(() => svc.callTool('git_diff', { mount: 'ws', ref: 'HEAD:.env' }, FULL_AUTH), /Secret Guard/);
  await assert.rejects(() => svc.callTool('git_diff', { mount: 'ws', path: ':(top)app.txt' }, FULL_AUTH), /magic/);
  await assert.rejects(() => svc.callTool('git_diff', { mount: 'ws', path: '.env' }, FULL_AUTH), /Secret Guard/);

  // git_show guards & valid commit
  await assert.rejects(() => svc.callTool('git_show', { mount: 'ws', ref: 'HEAD:app.txt' }, FULL_AUTH), /blob/);
  await assert.rejects(() => svc.callTool('git_show', { mount: 'ws', ref: '--bad' }, FULL_AUTH), /Invalid git ref/);
  const shown = /** @type {any} */ (await svc.callTool('git_show', { mount: 'ws', ref: 'HEAD' }, FULL_AUTH));
  assert.match(shown.output, /init/);

  // git_inspect with statOnly=false, includeBranches=false, paths & guards
  const insp = /** @type {any} */ (
    await svc.callTool(
      'git_inspect',
      { mount: 'ws', stat_only: false, include_branches: false, paths: ['app.txt'], log_limit: 2 },
      FULL_AUTH
    )
  );
  assert.equal(insp.branches, undefined);
  await assert.rejects(() => svc.callTool('git_inspect', { mount: 'ws', paths: [':(glob)*.txt'] }, FULL_AUTH), /magic/);
  await assert.rejects(() => svc.callTool('git_inspect', { mount: 'ws', paths: ['.env'] }, FULL_AUTH), /Secret Guard/);

  // git_blame guards
  await assert.rejects(() => svc.callTool('git_blame', { mount: 'ws', path: '.env' }, FULL_AUTH), /Secret Guard/);
  await assert.rejects(() => svc.callTool('git_blame', { mount: 'ws', path: '-app.txt' }, FULL_AUTH), /Invalid git/);

  // git_stage / git_unstage / git_commit / git_checkout / git_stash validation
  await assert.rejects(() => svc.callTool('git_stage', { mount: 'ws', paths: [] }, FULL_AUTH), /non-empty/);
  await assert.rejects(() => svc.callTool('git_stage', { mount: 'ws', paths: ['   '] }, FULL_AUTH), /valid path/);
  await assert.rejects(() => svc.callTool('git_stage', { mount: 'ws', paths: ['.env'] }, FULL_AUTH), /Secret Guard/);
  await assert.rejects(() => svc.callTool('git_commit', { mount: 'ws', message: '   ' }, FULL_AUTH), /non-empty/);
  await assert.rejects(() => svc.callTool('git_commit', { mount: 'ws', message: 'x'.repeat(4097) }, FULL_AUTH), /4096/);
  await assert.rejects(() => svc.callTool('git_checkout', { mount: 'ws', ref: 'a..b' }, FULL_AUTH), /Invalid git ref/);
  await assert.rejects(
    () => svc.callTool('git_stash', { mount: 'ws', action: 'drop' }, FULL_AUTH),
    /Invalid arguments|list, push, or pop/
  );
  await assert.rejects(
    () => svc.callTool('git_stash', { mount: 'ws', action: 'pop', ref: 'bad-ref' }, FULL_AUTH),
    /Invalid stash ref/
  );

  // git_diff_apply guards & real apply
  await assert.rejects(() => svc.callTool('git_diff_apply', { mount: 'ws', patch: '  ' }, FULL_AUTH), /non-empty/);
  await assert.rejects(
    () => svc.callTool('git_diff_apply', { mount: 'ws', patch: 'x'.repeat(260 * 1024) }, FULL_AUTH),
    /exceeds/
  );
  await assert.rejects(
    () =>
      svc.callTool(
        'git_diff_apply',
        { mount: 'ws', patch: 'diff --git a/x b/x\nnew file mode 120000\n--- /dev/null\n+++ b/x\n' },
        FULL_AUTH
      ),
    /symlink mode 120000/
  );
  await assert.rejects(
    () => svc.callTool('git_diff_apply', { mount: 'ws', patch: '--- a/../evil\n+++ b/../evil\n' }, FULL_AUTH),
    /escapes repository/
  );
  await assert.rejects(
    () => svc.callTool('git_diff_apply', { mount: 'ws', patch: '--- a/.env\n+++ b/.env\n' }, FULL_AUTH),
    /Secret Guard/
  );
  writeFileSync(path.join(dir, 'app.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  const patch = execFileSync('git', ['diff'], { cwd: dir, encoding: 'utf8' });
  execFileSync('git', ['checkout', '--', 'app.txt'], { cwd: dir });
  const applied = /** @type {any} */ (
    await svc.callTool('git_diff_apply', { mount: 'ws', patch, check_only: false }, FULL_AUTH)
  );
  assert.equal(applied.ok, true);

  // Read-only mode blocks write tools including git_stash and non-checkOnly git_diff_apply
  svc.readOnly = true;
  await assert.rejects(() => svc.callTool('git_stash', { mount: 'ws', action: 'list' }, FULL_AUTH), /Read-Only/i);
  await assert.rejects(() => svc.callTool('git_stash', { mount: 'ws', action: 'push' }, FULL_AUTH), /Read-Only/i);
  await assert.rejects(() => svc.callTool('git_stage', { mount: 'ws', paths: ['app.txt'] }, FULL_AUTH), /Read-Only/i);
  await assert.rejects(() => svc.callTool('git_unstage', { mount: 'ws', paths: ['app.txt'] }, FULL_AUTH), /Read-Only/i);
  await assert.rejects(() => svc.callTool('git_checkout', { mount: 'ws', ref: 'HEAD' }, FULL_AUTH), /Read-Only/i);
  await assert.rejects(
    () => svc.callTool('git_diff_apply', { mount: 'ws', patch, check_only: false }, FULL_AUTH),
    /Read-Only/i
  );

  // Read-only mount blocks writes
  const svcRoMount = await makeService(dir, { mountReadOnly: true });
  t.after(() => svcRoMount.stop());
  await assert.rejects(
    () => svcRoMount.callTool('git_commit', { mount: 'ws', message: 'nope' }, FULL_AUTH),
    /read-only/i
  );
});

test('fs tools: read_file edge cases & write/patch/move/delete guard branches', async (t) => {
  const dir = await createTempDir('lmcp-fs-bc-', t);
  writeFileSync(path.join(dir, 'text.txt'), 'line1\nline2\nline3\nline4\n', 'utf8');
  writeFileSync(path.join(dir, 'bin.bin'), Buffer.from([0x01, 0x00, 0x02]));
  writeFileSync(path.join(dir, 'badutf8.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
  writeFileSync(path.join(dir, '.env'), 'SECRET=1\n', 'utf8');
  mkdirSync(path.join(dir, 'folder'), { recursive: true });

  const svc = await makeService(dir, { requireWriteApproval: true, approvalQueue: DENY_APPROVE });
  t.after(() => svc.stop());

  // read_file guards
  await assert.rejects(() => svc.callTool('read_file', { mount: 'ws', path: '.env' }, FULL_AUTH), /Secret Guard/i);
  await assert.rejects(() => svc.callTool('read_file', { mount: 'ws', path: 'bin.bin' }, FULL_AUTH), /Binary/);
  await assert.rejects(
    () => svc.callTool('read_file', { mount: 'ws', path: 'text.txt', start_line: 0 }, FULL_AUTH),
    /start_line/
  );
  await assert.rejects(
    () => svc.callTool('read_file', { mount: 'ws', path: 'text.txt', end_line: 0 }, FULL_AUTH),
    /end_line/
  );
  await assert.rejects(
    () => svc.callTool('read_file', { mount: 'ws', path: 'text.txt', start_line: 3, end_line: 2 }, FULL_AUTH),
    />= start_line/
  );
  const clamped = /** @type {any} */ (
    await svc.callTool('read_file', { mount: 'ws', path: 'text.txt', start_line: 99 }, FULL_AUTH)
  );
  assert.equal(clamped.content, '');

  // write_file / apply_patch / move_file / delete_file denial & validation
  await assert.rejects(
    () => svc.callTool('write_file', { mount: 'ws', path: '.env', content: 'x' }, FULL_AUTH),
    /Secret Guard/i
  );
  await assert.rejects(
    () => svc.callTool('write_file', { mount: 'ws', path: 'new.txt', content: 'x' }, FULL_AUTH),
    /denied|nope/i
  );
  await assert.rejects(
    () => svc.callTool('apply_patch', { mount: 'ws', path: 'text.txt', patch: '  ' }, FULL_AUTH),
    /required/
  );
  await assert.rejects(
    () => svc.callTool('apply_patch', { mount: 'ws', path: 'bin.bin', patch: 'x' }, FULL_AUTH),
    /binary/i
  );
  await assert.rejects(
    () => svc.callTool('apply_patch', { mount: 'ws', path: 'badutf8.txt', patch: 'x' }, FULL_AUTH),
    /UTF-8/i
  );
  await assert.rejects(
    () =>
      svc.callTool(
        'apply_patch',
        { mount: 'ws', path: 'text.txt', patch: '@@ -1,1 +1,1 @@\n-WRONG\n+RIGHT\n' },
        FULL_AUTH
      ),
    /failed to apply/i
  );
  await assert.rejects(
    () =>
      svc.callTool(
        'apply_patch',
        { mount: 'ws', path: 'text.txt', patch: '--- text.txt\n+++ text.txt\n@@ -1,1 +1,1 @@\n-line1\n+LINE1\n' },
        FULL_AUTH
      ),
    /denied|nope/i
  );
  await assert.rejects(
    () => svc.callTool('move_file', { mount: 'ws', from: 'folder', to: 'folder2' }, FULL_AUTH),
    /regular files/i
  );
  await assert.rejects(
    () => svc.callTool('move_file', { mount: 'ws', from: 'text.txt', to: 'bin.bin' }, FULL_AUTH),
    /already exists/i
  );
  await assert.rejects(
    () => svc.callTool('move_file', { mount: 'ws', from: 'text.txt', to: '.env' }, FULL_AUTH),
    /Secret Guard/i
  );
  await assert.rejects(
    () => svc.callTool('move_file', { mount: 'ws', from: 'text.txt', to: 'moved.txt' }, FULL_AUTH),
    /denied|nope/i
  );
  await assert.rejects(() => svc.callTool('delete_file', { mount: 'ws', path: '.env' }, FULL_AUTH), /Secret Guard/i);
  await assert.rejects(() => svc.callTool('delete_file', { mount: 'ws', path: 'text.txt' }, FULL_AUTH), /denied|nope/i);

  // Read-only mode blocks all writes
  svc.readOnly = true;
  await assert.rejects(
    () => svc.callTool('write_file', { mount: 'ws', path: 'x.txt', content: 'x' }, FULL_AUTH),
    /Read-Only/i
  );
  await assert.rejects(
    () => svc.callTool('apply_patch', { mount: 'ws', path: 'text.txt', patch: 'x' }, FULL_AUTH),
    /Read-Only/i
  );
  await assert.rejects(
    () => svc.callTool('move_file', { mount: 'ws', from: 'text.txt', to: 'z.txt' }, FULL_AUTH),
    /Read-Only/i
  );
  await assert.rejects(() => svc.callTool('delete_file', { mount: 'ws', path: 'text.txt' }, FULL_AUTH), /Read-Only/i);
});

test('dashboard-view renders empty, disabled, paused & fully populated states', () => {
  const emptyHtml = renderFolderDashboardView({
    services: [
      {
        id: 'folder',
        name: 'Local Folder',
        state: 'stopped',
        enabled: false,
        port: 0,
        routePrefix: '/folder',
        dashboardPath: '/folder',
        trayEnabled: false,
      },
    ],
    mounts: [],
    snapshots: [],
    presets: [],
    readOnly: true,
    shellEnabled: false,
    proxy: { paused: true },
    availableTools: [],
  });
  assert.match(emptyHtml, /STOPPED|No folders mounted/);
  assert.match(emptyHtml, /No command presets configured/);
  assert.match(emptyHtml, /No file edits recorded/);
  assert.match(emptyHtml, /No active or recent background jobs/);

  const populatedHtml = renderFolderDashboardView({
    services: [
      {
        id: 'folder',
        name: 'Local Folder',
        state: 'running',
        enabled: true,
        port: 0,
        routePrefix: '/folder',
        dashboardPath: '/folder',
        trayEnabled: false,
        details: { missingMounts: ['gone'] },
      },
    ],
    mounts: [
      { name: 'rw', rootPath: '/tmp/rw', readOnly: false, allowRemoteMcp: true, addedAt: new Date().toISOString() },
      { name: 'ro', rootPath: '/tmp/ro', readOnly: true, allowRemoteMcp: false, addedAt: new Date().toISOString() },
    ],
    snapshots: [
      {
        id: 's1',
        timestamp: new Date().toISOString(),
        tool: 'edit_file',
        mountName: 'rw',
        relPath: 'a.js',
        absPath: '/tmp/rw/a.js',
        existedBefore: true,
        beforeContent: 'a',
        afterContent: 'b',
        afterSha256: 'abc123',
        byteSize: 1,
        reverted: true,
      },
    ],
    presets: [{ id: 'p1', name: 'test', command: 'npm', args: ['test'], mount: 'rw' }],
    readOnly: false,
    globalReadOnly: true,
    isLoopback: false,
    secretGuardEnabled: false,
    shellEnabled: false,
    registeredTools: [
      { name: 'read_file', category: 'read' },
      { name: 'write_file', category: 'write' },
      { name: 'run_command', category: 'shell' },
    ],
    jobs: [
      { id: 'j1', command: 'npm run dev', cwd: '/tmp/rw', status: 'running' },
      { id: 'j2', command: 'npm test', cwd: '/tmp/rw', status: 'exited' },
    ],
    audit: [{ durationMs: 12 }, { durationMs: 25 }],
    semanticSearch: {
      enabled: true,
      embeddingsMode: 'provider',
      embeddingModel: 'nomic-embed-text',
      maxChunksPerFile: 100,
    },
    semanticIndex: {
      mounts: [
        {
          mount: 'rw',
          fileCount: 5,
          chunkCount: 12,
          embeddedChunks: 12,
          vectorDims: 768,
          contentBytes: 1024,
          overflowed: false,
          lastUpdatedAt: new Date().toISOString(),
        },
      ],
    },
  });
  assert.match(populatedHtml, /READ-ONLY/);
  assert.match(populatedHtml, /Global Read-Only/);
  assert.match(populatedHtml, /Privacy notice/);
  assert.match(populatedHtml, /Reverted/);
  assert.match(populatedHtml, /768d/);
  assert.match(populatedHtml, /data-action="stop-job"/);
});
