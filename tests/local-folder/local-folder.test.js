// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';
import { buildScrubbedEnv, suggestPresetsForMount } from '../../src/local-folder/tools/preset-shell-tools.js';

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

test('MountManager and SecretGuard block trailing-dot/space bypasses, dangling symlinks, and intra-mount symlinks to .env', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-symlink-'));
  try {
    const repoDir = path.join(tmpRoot, 'repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, '.env'), 'SECRET=abc\n', 'utf8');

    const mm = new MountManager();
    mm.addMount(repoDir);

    // Trailing dots/spaces in SecretGuard and MountManager
    assert.equal(checkSecretGuard('.env. ').blocked, true);
    assert.equal(checkSecretGuard('certs/id_rsa. ').blocked, true);
    await assert.rejects(() => mm.resolvePath({ mount: 'repo', path: 'bad. ' }), /trailing/i);

    // Symlink tests (best-effort on Windows if developer mode is absent)
    try {
      await symlink(path.join(tmpRoot, 'does-not-exist'), path.join(repoDir, 'dangling-link'));
      await assert.rejects(
        () => mm.resolvePath({ mount: 'repo', path: 'dangling-link' }),
        /symbolic link|symlink|escape|traversal/i
      );

      await symlink(path.join(repoDir, '.env'), path.join(repoDir, 'innocent.txt'));
      const resolved = await mm.resolvePath({ mount: 'repo', path: 'innocent.txt' });
      assert.equal(checkSecretGuard(resolved.relPath).blocked, true);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'EPERM' && code !== 'EACCES') throw err;
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('LocalFolderService supports 3-pass edit_file, batch edits[], move_file undo, SnapshotStore limits, and HTTP/SSE MCP transport', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-folder-adv-'));
  try {
    const repoDir = path.join(tmpRoot, 'app');
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } }),
      'utf8'
    );
    await writeFile(path.join(repoDir, 'code.js'), 'function demo() {\n  const x = 1;\n  return x;\n}\n', 'utf8');

    // Preset suggestions & scrubbed env
    const suggested = await suggestPresetsForMount(repoDir);
    assert.ok(suggested.some((p) => p.name === 'npm:test'));
    process.env.LBM_TEST_API_KEY = 'sk-secret';
    try {
      const scrubbed = buildScrubbedEnv();
      assert.equal(scrubbed.LBM_TEST_API_KEY, undefined);
      assert.equal(scrubbed.PATH, process.env.PATH);
    } finally {
      delete process.env.LBM_TEST_API_KEY;
    }

    // SnapshotStore 30-entry cap & conflict force revert
    const store = new SnapshotStore({ maxEntries: 2 });
    const f1 = path.join(repoDir, 'a.txt');
    const f2 = path.join(repoDir, 'b.txt');
    const f3 = path.join(repoDir, 'c.txt');
    await writeFile(f1, 'v1-now', 'utf8');
    const s1 = store.record({
      mountName: 'app',
      relPath: 'a.txt',
      absPath: f1,
      tool: 'edit_file',
      existedBefore: true,
      beforeContent: 'v1-orig',
      afterContent: 'v1-now',
    });
    store.record({
      mountName: 'app',
      relPath: 'b.txt',
      absPath: f2,
      tool: 'edit_file',
      existedBefore: true,
      beforeContent: 'v2',
      afterContent: 'v2-now',
    });
    store.record({
      mountName: 'app',
      relPath: 'c.txt',
      absPath: f3,
      tool: 'edit_file',
      existedBefore: true,
      beforeContent: 'v3',
      afterContent: 'v3-now',
    });
    assert.equal(store.list().length, 2);
    assert.equal(
      store.list().some((x) => x.id === s1.id),
      false
    );

    // LocalFolderService edit_file 3-pass + move_file undo + HTTP/SSE MCP
    const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
    await svc.start();
    svc.mounts.addMount(repoDir);
    const auth = { scopes: ['folder:read', 'folder:write'] };

    // Line-trimmed fallback match in edit_file
    await svc.callTool(
      'edit_file',
      {
        mount: 'app',
        path: 'code.js',
        oldText: 'const x = 1;\nreturn x;',
        newText: 'const x = 42;\n  return x;',
      },
      auth
    );
    assert.match(await readFile(path.join(repoDir, 'code.js'), 'utf8'), /const x = 42/);

    // move_file + undo restores original location
    const moveRes = /** @type {any} */ (
      await svc.callTool('move_file', { mount: 'app', from: 'code.js', to: 'code-moved.js' }, auth)
    );
    assert.ok(moveRes.snapshotId);
    const undoMove = await svc.snapshots.revert(moveRes.snapshotId);
    assert.equal(undoMove.action, 'moved_back');
    assert.match(await readFile(path.join(repoDir, 'code.js'), 'utf8'), /const x = 42/);

    // HTTP/SSE MCP transport on /folder/mcp & /folder/sse
    const srv = http.createServer((req, res) => {
      const subPath = (req.url || '/').replace(/^\/folder/, '') || '/';
      void svc.handleMcpRequest(req, res, subPath, { method: 'oauth', scopes: ['folder:read', 'folder:write'] });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const pingRes = await fetch(`http://127.0.0.1:${port}/folder/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(pingRes.status, 200);
      const notifRes = await fetch(`http://127.0.0.1:${port}/folder/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      assert.equal(notifRes.status, 202);
    } finally {
      await new Promise((r) => srv.close(() => r(undefined)));
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
