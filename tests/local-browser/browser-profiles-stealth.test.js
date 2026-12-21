// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildPlaywrightArgs, launchLocalChromeForCdp } from '../../src/local-browser/playwright-manager.js';
import {
  createNamedProfile,
  deleteNamedProfile,
  deleteStorageState,
  isStorageStateProtectedPath,
  isValidProfileName,
  listNamedProfiles,
  listStorageStates,
  readStorageState,
  resolveNamedProfileDir,
  resolveStorageStatePath,
  writeStorageState,
} from '../../src/local-browser/profile-manager.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';

const BASE_PW_OPTS = {
  port: 8931,
  browserMode: /** @type {const} */ ('profile'),
  profileDir: '/tmp/test-profile',
  headless: false,
  sharedBrowserContext: false,
  playwrightExtraArgs: [],
};

describe('named per-engine profiles', () => {
  it('validates safe profile names and rejects traversal or invalid characters', () => {
    assert.equal(isValidProfileName('default'), true);
    assert.equal(isValidProfileName('work-2026_eu'), true);
    assert.equal(isValidProfileName(''), false);
    assert.equal(isValidProfileName('../evil'), false);
    assert.equal(isValidProfileName('a/b'), false);
    assert.equal(isValidProfileName('a\\b'), false);
    assert.equal(isValidProfileName('Upper'), false);
    assert.equal(isValidProfileName('-leading'), false);
    assert.equal(isValidProfileName('a'.repeat(49)), false);
  });

  it('preserves chrome-profile for default Chrome and isolates named profiles per engine', () => {
    const base = path.resolve('/tmp/lmcp');
    assert.equal(resolveNamedProfileDir(base, 'chrome', 'default'), path.join(base, 'chrome-profile'));
    assert.equal(resolveNamedProfileDir(base, 'msedge', 'default'), path.join(base, 'msedge-profile'));
    assert.equal(resolveNamedProfileDir(base, 'firefox', 'default'), path.join(base, 'firefox-profile'));
    assert.equal(resolveNamedProfileDir(base, 'chrome', 'work'), path.join(base, 'profiles', 'chrome', 'work'));
    assert.equal(resolveNamedProfileDir(base, 'firefox', 'qa_1'), path.join(base, 'profiles', 'firefox', 'qa_1'));
    assert.throws(() => resolveNamedProfileDir(base, 'chrome', '../escape'), /Invalid profile name/);
    assert.throws(() => resolveStorageStatePath(base, 'chrome', '../../secret'), /Invalid profile name/);
  });

  it('creates, lists, and deletes named profiles while refusing to delete default', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-prof-'));
    try {
      const dir = await createNamedProfile(tmp, 'chrome', 'client-a');
      assert.equal(dir, path.join(tmp, 'profiles', 'chrome', 'client-a'));
      const list = await listNamedProfiles(tmp, 'chrome');
      assert.ok(list.some((p) => p.name === 'default'));
      assert.ok(list.some((p) => p.name === 'client-a' && p.exists));
      await assert.rejects(() => deleteNamedProfile(tmp, 'chrome', 'default'), /Cannot delete the default/);
      assert.equal(await deleteNamedProfile(tmp, 'chrome', 'client-a'), true);
      assert.equal(await deleteNamedProfile(tmp, 'chrome', 'client-a'), false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('storageState confinement & Secret Guard', () => {
  it('writes 0o600 storageState JSON, reads, lists, deletes, and guards paths', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-state-'));
    try {
      const filePath = await writeStorageState(tmp, 'chrome', 'auth-demo', {
        cookies: [{ name: 'sid', value: 'redacted-test' }],
        origins: [],
      });
      if (process.platform !== 'win32') {
        const st = await stat(filePath);
        assert.equal(st.mode & 0o777, 0o600);
      }
      assert.deepEqual(await listStorageStates(tmp, 'chrome'), ['auth-demo']);
      const parsed = await readStorageState(tmp, 'chrome', 'auth-demo');
      assert.ok(Array.isArray(parsed.cookies));
      assert.equal(isStorageStateProtectedPath(filePath), true);
      assert.equal(checkSecretGuard('profiles/chrome/states/auth-demo.json').blocked, true);
      assert.equal(await deleteStorageState(tmp, 'chrome', 'auth-demo'), true);
      assert.equal(await deleteStorageState(tmp, 'chrome', 'auth-demo'), false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('rejects symbolic links in storageState read/write and profile deletion', async () => {
    if (process.platform === 'win32') return;
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-sym-'));
    try {
      const outsideFile = path.join(tmp, 'outside.json');
      await writeFile(outsideFile, JSON.stringify({ secret: true }), 'utf8');
      const statePath = resolveStorageStatePath(tmp, 'chrome', 'sym-state');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(path.dirname(statePath), { recursive: true });
      await symlink(outsideFile, statePath);
      await assert.rejects(() => readStorageState(tmp, 'chrome', 'sym-state'), /symbolic link/);
      await assert.rejects(() => writeStorageState(tmp, 'chrome', 'sym-state', { cookies: [] }), /symbolic link/);

      const outsideDir = path.join(tmp, 'outside-dir');
      await mkdir(outsideDir, { recursive: true });
      const profilePath = resolveNamedProfileDir(tmp, 'chrome', 'sym-prof');
      await mkdir(path.dirname(profilePath), { recursive: true });
      await symlink(outsideDir, profilePath);
      await assert.rejects(() => deleteNamedProfile(tmp, 'chrome', 'sym-prof'), /symbolic link/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('stealthPreset and launchLocalChromeForCdp', () => {
  it('emits AutomationControlled flag only for reduced-fingerprint on Chromium non-CDP modes', () => {
    const chromiumArgs = buildPlaywrightArgs({
      ...BASE_PW_OPTS,
      browserEngine: 'chrome',
      stealthPreset: 'reduced-fingerprint',
      storageStatePath: '/tmp/state.json',
    });
    assert.ok(chromiumArgs.includes('--disable-blink-features=AutomationControlled'));
    assert.ok(chromiumArgs.includes('--storage-state'));
    assert.equal(chromiumArgs[chromiumArgs.indexOf('--storage-state') + 1], '/tmp/state.json');

    const ffArgs = buildPlaywrightArgs({
      ...BASE_PW_OPTS,
      browserEngine: 'firefox',
      stealthPreset: 'reduced-fingerprint',
    });
    assert.ok(!ffArgs.includes('--disable-blink-features=AutomationControlled'));

    const cdpArgs = buildPlaywrightArgs({
      ...BASE_PW_OPTS,
      browserMode: 'cdp',
      browserEngine: 'chrome',
      cdpEndpoint: 'http://127.0.0.1:9222',
      stealthPreset: 'reduced-fingerprint',
      storageStatePath: '/tmp/state.json',
    });
    assert.ok(!cdpArgs.includes('--disable-blink-features=AutomationControlled'));
    assert.ok(!cdpArgs.includes('--storage-state'));
  });

  it('validates CDP launcher port and launches detached loopback-only browser', () => {
    assert.throws(() => launchLocalChromeForCdp({ port: 0 }), /Invalid CDP port/);
    assert.throws(() => launchLocalChromeForCdp({ port: 70000 }), /Invalid CDP port/);

    let unrefCalled = false;
    /** @type {string[]} */
    let capturedArgs = [];
    const res = launchLocalChromeForCdp({
      dataDir: '/tmp/lmcp-test',
      port: 9333,
      binaryPath: '/nonexistent/chrome',
      spawnFn: /** @type {any} */ (
        (/** @type {any} */ _cmd, /** @type {any} */ args) => {
          capturedArgs = args;
          return {
            pid: 4242,
            unref: () => {
              unrefCalled = true;
            },
          };
        }
      ),
    });
    assert.equal(res.launched, true);
    assert.equal(res.pid, 4242);
    assert.equal(res.endpoint, 'http://127.0.0.1:9333');
    assert.equal(unrefCalled, true);
    assert.ok(capturedArgs.includes('--remote-debugging-port=9333'));
    assert.ok(capturedArgs.some((a) => a.includes('chrome-cdp-profile')));
  });
});
