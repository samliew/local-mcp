// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkSecretGuard } from '../../src/shared/secret-guard.js';

describe('secret-guard', () => {
  it('allows empty paths and ordinary project files', () => {
    assert.deepEqual(checkSecretGuard(''), { blocked: false });
    assert.deepEqual(checkSecretGuard('/'), { blocked: false });
    assert.deepEqual(checkSecretGuard('src/index.js'), { blocked: false });
    assert.deepEqual(checkSecretGuard('docs/README.md'), { blocked: false });
    assert.deepEqual(checkSecretGuard('data/report.json'), { blocked: false });
  });

  it('allows safe .env template suffixes while blocking .env and other .env.* variants', () => {
    for (const safe of ['.env.example', '.env.sample', '.env.template', '.env.dist', 'app/.ENV.EXAMPLE']) {
      assert.equal(checkSecretGuard(safe).blocked, false, `expected ${safe} to be allowed`);
    }

    for (const blocked of ['.env', '.env.local', '.env.production', '.env.staging', 'sub/.env', '.env.bak']) {
      const res = checkSecretGuard(blocked);
      assert.equal(res.blocked, true, `expected ${blocked} to be blocked`);
      assert.match(res.reason || '', /environment file/i);
    }
  });

  it('blocks browser storageState session files including Windows backslashes and trailing dots/spaces', () => {
    const blockedPaths = [
      'profiles/chrome/states/default.json',
      'profiles/chromium/states/work.json',
      'profiles/msedge/states/profile1.json',
      'profiles/firefox/states/session.json',
      'profiles/webkit/states/auth.json',
      'nested/profiles/chrome/states/default.json',
      'profiles\\chrome\\states\\default.json',
      'PROFILES\\CHROMIUM\\STATES\\AUTH.JSON',
      'profiles/chrome/states/default.json.',
      'profiles/chrome/states/default.json ',
      'profiles/chrome/states/default.json. .',
      'profiles/chrome /states./default.json.',
      'profiles\\msedge. \\states \\session.json .',
    ];
    for (const p of blockedPaths) {
      const res = checkSecretGuard(p);
      assert.equal(res.blocked, true, `expected ${p} to be blocked`);
      assert.match(res.reason || '', /storageState\.json/i);
    }

    // Also blocks storageState even when enabled: false
    assert.equal(checkSecretGuard('profiles/chrome/states/default.json', { enabled: false }).blocked, true);
    assert.equal(checkSecretGuard('profiles/chrome/states/default.json. ', { enabled: false }).blocked, true);

    // Non-matching browser paths remain allowed
    assert.equal(checkSecretGuard('profiles/chrome/states/readme.txt').blocked, false);
    assert.equal(checkSecretGuard('profiles/safari/states/default.json').blocked, false);
    assert.equal(checkSecretGuard('profiles/chrome/cache/default.json').blocked, false);
  });

  it('respects options.enabled === false for non-storageState paths', () => {
    assert.deepEqual(checkSecretGuard('.env', { enabled: false }), { blocked: false });
    assert.deepEqual(checkSecretGuard('.ssh/id_rsa', { enabled: false }), { blocked: false });
    assert.deepEqual(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: false, enabled: false }), {
      blocked: false,
    });
  });

  it('blocks writes inside .git/ only when shell access is disabled', () => {
    assert.equal(checkSecretGuard('.git/config', { isWrite: false, shellEnabled: false }).blocked, false);
    assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: true }).blocked, false);
    const blockedWrite = checkSecretGuard('.git/hooks/pre-commit', { isWrite: true, shellEnabled: false });
    assert.equal(blockedWrite.blocked, true);
    assert.match(blockedWrite.reason || '', /\.git\//);
    assert.equal(checkSecretGuard('repo\\.git\\HEAD', { isWrite: true, shellEnabled: false }).blocked, true);
    assert.equal(checkSecretGuard('.git./config', { isWrite: true, shellEnabled: false }).blocked, true);
  });

  it('blocks .ssh, .gnupg, .kube/config, .docker/config.json, .aws/credentials|config, and MeshCentral paths', () => {
    for (const p of [
      '.ssh/authorized_keys',
      'home/user/.ssh/known_hosts',
      '.gnupg/secring.gpg',
      'home/.GNUPG/trustdb.gpg',
      '.kube/config',
      'home/.kube/config.',
      '.docker/config.json',
      'home\\.docker\\config.json ',
      '.aws/credentials',
      '.aws/config',
      'meshcentral-data/config.json',
      'meshcentral-files/upload.bin',
      'meshcentral-backups/backup.zip',
      'srv\\meshcentral-data\\meshcentral.db',
    ]) {
      assert.equal(checkSecretGuard(p).blocked, true, `expected ${p} to be blocked`);
    }

    // Non-secret siblings remain allowed
    assert.equal(checkSecretGuard('.kube/notes.txt').blocked, false);
    assert.equal(checkSecretGuard('.docker/Dockerfile').blocked, false);
    assert.equal(checkSecretGuard('.aws/notes.md').blocked, false);
  });

  it('blocks sensitive basenames and extensions including Windows trailing dots/spaces', () => {
    const basenames = [
      'id_rsa',
      'id_ed25519',
      'id_ecdsa',
      'id_dsa',
      '.npmrc',
      '.netrc',
      '.pypirc',
      '.git-credentials',
      '.envrc',
      '.htpasswd',
      'mcp-loginkey.txt',
      'ipc.json',
      'aria2-secret',
      'webhook-secrets.json',
      'oauth.json',
      'keyring.json',
      'elevated-bootstrap.json',
      'worker-policy.json',
      'secrets.json',
      'credentials.json',
      'dir\\credentials.json. ',
    ];
    for (const b of basenames) {
      assert.equal(checkSecretGuard(b).blocked, true, `expected basename ${b} to be blocked`);
    }

    const extensions = ['.pem', '.key', '.pfx', '.p12', '.kdbx', '.jks', '.ppk', '.p8', '.ovpn', '.der'];
    for (const ext of extensions) {
      assert.equal(checkSecretGuard(`certs/server${ext}`).blocked, true, `expected extension ${ext} to be blocked`);
      assert.equal(checkSecretGuard(`certs/server${ext}. `).blocked, true, `expected trimmed ${ext} to be blocked`);
    }
  });
});
