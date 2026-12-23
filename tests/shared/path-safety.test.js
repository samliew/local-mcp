// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { validateMountPathSafety } from '../../src/shared/path-safety.js';

describe('validateMountPathSafety', () => {
  it('blocks empty paths, NUL bytes, filesystem roots, OS system dirs, and UNC roots', () => {
    assert.equal(validateMountPathSafety('').safe, false);
    assert.equal(validateMountPathSafety('/tmp/a\0b').safe, false);
    assert.equal(
      validateMountPathSafety('/', { platform: 'linux', homeDir: '/home/user', skipRealpath: true }).safe,
      false
    );
    assert.equal(
      validateMountPathSafety('/etc/ssh', { platform: 'linux', homeDir: '/home/user', skipRealpath: true }).safe,
      false
    );
    assert.equal(
      validateMountPathSafety('C:\\Windows\\System32', {
        platform: 'win32',
        homeDir: 'C:\\Users\\Alice',
        skipRealpath: true,
      }).safe,
      false
    );
    assert.equal(
      validateMountPathSafety('\\\\server\\share', {
        platform: 'win32',
        homeDir: 'C:\\Users\\Alice',
        skipRealpath: true,
      }).safe,
      false
    );
  });

  it('blocks ~/.local-mcp and raw home even when homeDir contains a symlink', async (t) => {
    if (process.platform === 'win32') return;
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-path-safety-')));
    t.after(() => rm(base, { recursive: true, force: true }));

    const realHome = path.join(base, 'real-home');
    const lmcpDir = path.join(realHome, '.local-mcp');
    const safeSubdir = path.join(realHome, 'projects');
    const linkedHome = path.join(base, 'linked-home');

    await mkdir(lmcpDir, { recursive: true });
    await mkdir(safeSubdir, { recursive: true });
    await symlink(realHome, linkedHome, 'dir');

    const rawHomeRes = validateMountPathSafety(realHome, { homeDir: linkedHome });
    assert.equal(rawHomeRes.safe, false);

    const lmcpRes = validateMountPathSafety(lmcpDir, { homeDir: linkedHome });
    assert.equal(lmcpRes.safe, false);

    const safeRes = validateMountPathSafety(safeSubdir, { homeDir: linkedHome });
    assert.equal(safeRes.safe, true);
    assert.equal(safeRes.resolvedPath, safeSubdir);

    const allowedHomeRes = validateMountPathSafety(realHome, { homeDir: linkedHome, allowUnsafeHome: true });
    assert.equal(allowedHomeRes.safe, true);
  });
});
