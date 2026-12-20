// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import stripAnsi from 'strip-ansi';
import { MountManager, validateMountPathSafety } from '../../src/local-folder/mount-manager.js';
import { FolderNavigatorState } from '../../src/shared/tui/views/folder-navigator.js';

test('validateMountPathSafety: blocks Windows roots, system dirs, UNC, .local-mcp, and raw home', () => {
  const winOpts = { platform: /** @type {const} */ ('win32'), homeDir: 'C:\\Users\\alice', skipRealpath: true };

  assert.equal(validateMountPathSafety('C:\\', winOpts).safe, false);
  assert.equal(validateMountPathSafety('D:\\', winOpts).safe, false);
  assert.equal(validateMountPathSafety('C:\\Windows', winOpts).safe, false);
  assert.equal(validateMountPathSafety('C:\\Windows\\System32', winOpts).safe, false);
  assert.equal(validateMountPathSafety('C:\\Program Files\\Nodejs', winOpts).safe, false);
  assert.equal(validateMountPathSafety('\\\\fileserver\\share', winOpts).safe, false);
  assert.equal(validateMountPathSafety('C:\\Users\\alice\\.local-mcp', winOpts).safe, false);
  assert.equal(validateMountPathSafety('C:\\Users\\alice', winOpts).safe, false);
  assert.equal(validateMountPathSafety('C:\\Users\\alice', { ...winOpts, allowUnsafeHome: true }).safe, true);
  assert.equal(validateMountPathSafety('C:\\Users\\alice\\Projects\\app', winOpts).safe, true);
});

test('validateMountPathSafety: blocks POSIX roots, system dirs, .local-mcp, and raw home', () => {
  const posixOpts = { platform: /** @type {const} */ ('linux'), homeDir: '/home/alice', skipRealpath: true };

  assert.equal(validateMountPathSafety('/', posixOpts).safe, false);
  assert.equal(validateMountPathSafety('/etc', posixOpts).safe, false);
  assert.equal(validateMountPathSafety('/etc/ssh', posixOpts).safe, false);
  assert.equal(validateMountPathSafety('/usr/bin', posixOpts).safe, false);
  assert.equal(validateMountPathSafety('/root', posixOpts).safe, false);
  assert.equal(validateMountPathSafety('/home/alice/.local-mcp/keys.json', posixOpts).safe, false);
  assert.equal(validateMountPathSafety('/home/alice', posixOpts).safe, false);
  assert.equal(validateMountPathSafety('/home/alice', { ...posixOpts, allowUnsafeHome: true }).safe, true);
  assert.equal(validateMountPathSafety('/home/alice/projects/app', posixOpts).safe, true);
});

test('validateMountPathSafety: blocks symlink pointing to ~/.local-mcp', async (t) => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-nav-sym-')));
  try {
    const fakeHome = path.join(tmpDir, 'fake-home');
    const lmcpDir = path.join(fakeHome, '.local-mcp');
    await mkdir(lmcpDir, { recursive: true });
    const linkPath = path.join(tmpDir, 'sneaky-link');
    try {
      await symlink(lmcpDir, linkPath, 'junction');
    } catch {
      t.skip('Symlink creation unavailable on this OS/privilege level');
      return;
    }
    const res = validateMountPathSafety(linkPath, { homeDir: fakeHome });
    assert.equal(res.safe, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('FolderNavigatorState & MountManager.replaceMounts: navigate, toggle, and reject unsafe mounts', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fnav-'));
  try {
    const subA = path.join(tmpDir, 'repo-a');
    const subB = path.join(tmpDir, 'repo-b');
    await mkdir(subA, { recursive: true });
    await mkdir(subB, { recursive: true });

    const nav = new FolderNavigatorState({ startDir: tmpDir });
    assert.equal(nav.entries.length, 2);
    assert.equal(nav.entries[0].name, 'repo-a');

    const t1 = nav.toggleSelectedMount();
    assert.equal(t1.mounted, true);
    assert.equal(nav.getMounts().length, 1);

    nav.moveDown();
    const t2 = nav.toggleSelectedMount();
    assert.equal(t2.mounted, true);
    assert.equal(nav.getMounts().length, 2);

    const mm = new MountManager();
    const replaced = mm.replaceMounts(nav.getMounts());
    assert.equal(replaced.length, 2);

    assert.throws(() => mm.replaceMounts([{ path: path.parse(tmpDir).root }]), /blocked/i);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('FolderNavigatorState: render, moveUp/moveDown clamping, openSelected, goParent, and warning', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fnav-cov-'));
  const subA = path.join(tmpRoot, 'alpha');
  const subB = path.join(tmpRoot, 'beta');
  await mkdir(subA);
  await mkdir(subB);

  try {
    const nav = new FolderNavigatorState({ startDir: tmpRoot });
    assert.equal(nav.entries.length, 2);
    assert.equal(nav.selectedIdx, 0);

    nav.moveDown();
    assert.equal(nav.selectedIdx, 1);
    nav.moveDown();
    assert.equal(nav.selectedIdx, 1);
    nav.moveUp();
    assert.equal(nav.selectedIdx, 0);
    nav.moveUp();
    assert.equal(nav.selectedIdx, 0);

    nav.warning = 'Test warning';
    const rendered = stripAnsi(nav.render({ width: 80, maxRows: 5 }).join('\n'));
    assert.match(rendered, /Folder Navigator/);
    assert.match(rendered, /Blocked: Test warning/);
    assert.match(rendered, /> \[ \] alpha\//);
    assert.match(rendered, / {2}\[ \] beta\//);

    await nav.openSelected();
    assert.equal(nav.currentDir, subA);
    const emptyRendered = stripAnsi(nav.render().join('\n'));
    assert.match(emptyRendered, /\(no subdirectories\)/);

    await nav.goParent();
    assert.equal(nav.currentDir, tmpRoot);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('FolderNavigatorState: toggleSelectedMount adds and removes mounts', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fnav2-'));
  const sub = path.join(tmpRoot, 'proj');
  await mkdir(sub);
  try {
    const nav = new FolderNavigatorState({ startDir: tmpRoot });
    assert.equal(nav.entries.length, 1);
    nav.toggleSelectedMount();
    assert.equal(nav.getMounts().length, 1);
    nav.toggleSelectedMount();
    assert.equal(nav.getMounts().length, 0);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
