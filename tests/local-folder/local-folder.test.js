// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { LocalFolderService } from '../../src/local-folder/service.js';

test('MountManager starts empty, rejects duplicate basenames, and blocks traversal', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mounts-'));
  try {
    const dirA = path.join(tmpRoot, 'alpha', 'project');
    const dirB = path.join(tmpRoot, 'beta', 'project');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });

    const mm = new MountManager();
    assert.equal(mm.listMounts().length, 0);
    await assert.rejects(() => mm.resolvePath({ path: 'project/file.txt' }), /No folders are currently mounted/i);

    const added = mm.addMount(dirA);
    assert.equal(added.name, 'project');

    // Duplicate folder basename must be rejected
    assert.throws(() => mm.addMount(dirB), /already mounted/i);

    // Path traversal must be rejected
    await assert.rejects(() => mm.resolvePath({ mount: 'project', path: '../escape.txt' }), /traversal/i);

    const resolved = await mm.resolvePath({ path: 'project/sub/a.txt' });
    assert.equal(resolved.mount.name, 'project');
    assert.equal(resolved.relPath, 'sub/a.txt');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('SecretGuard blocks .env, private keys, .ssh, and .git writes when shell is disabled', () => {
  assert.equal(checkSecretGuard('.env').blocked, true);
  assert.equal(checkSecretGuard('.env.local').blocked, true);
  assert.equal(checkSecretGuard('.env.example').blocked, false);
  assert.equal(checkSecretGuard('certs/server.key').blocked, true);
  assert.equal(checkSecretGuard('.ssh/id_rsa').blocked, true);
  assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: false }).blocked, true);
  assert.equal(checkSecretGuard('src/index.js').blocked, false);
});

test('LocalFolderService supports read/write/edit, 1-click Undo snapshots, and shell gating', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-folder-svc-'));
  try {
    const repoDir = path.join(tmpRoot, 'my-repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'hello.txt'), 'hello world\nline 2\n', 'utf8');
    await writeFile(path.join(repoDir, '.env'), 'SECRET=123\n', 'utf8');

    const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
    await svc.start();
    svc.mounts.addMount(repoDir);

    const auth = { scopes: ['folder:read', 'folder:write', 'folder:shell'] };

    // Shell tools must not be listed when shellEnabled is false
    const listed = svc.listActiveTools(auth.scopes).map((t) => t.name);
    assert.ok(listed.includes('read_file'));
    assert.ok(!listed.includes('execute_command'));

    // Read works, .env is blocked by Secret Guard
    const readRes = /** @type {any} */ (await svc.callTool('read_file', { mount: 'my-repo', path: 'hello.txt' }, auth));
    assert.match(readRes.content, /hello world/);
    await assert.rejects(() => svc.callTool('read_file', { mount: 'my-repo', path: '.env' }, auth), /Secret Guard/i);

    // Edit creates a snapshot and 1-click Undo restores original content
    const editRes = /** @type {any} */ (
      await svc.callTool(
        'edit_file',
        { mount: 'my-repo', path: 'hello.txt', oldText: 'hello world', newText: 'hello local-mcp' },
        auth
      )
    );
    assert.ok(editRes.snapshotId);
    assert.match(await readFile(path.join(repoDir, 'hello.txt'), 'utf8'), /hello local-mcp/);

    const undoRes = await svc.snapshots.revert(editRes.snapshotId);
    assert.equal(undoRes.action, 'restored');
    assert.match(await readFile(path.join(repoDir, 'hello.txt'), 'utf8'), /hello world/);

    // Shell execution is blocked while shellEnabled is false
    await assert.rejects(
      () => svc.callTool('execute_command', { mount: 'my-repo', command: 'echo hi' }, auth),
      /Shell execution is disabled/i
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
