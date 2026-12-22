// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';

describe('secret-guard branch coverage', () => {
  it('covers every Secret Guard rule, allowlisted template, disabled mode, and browser state protection', () => {
    // Browser storageState.json is blocked even when enabled=false
    assert.equal(checkSecretGuard('profiles/chrome/states/work.json', { enabled: false }).blocked, true);
    assert.equal(checkSecretGuard('normal.txt', { enabled: false }).blocked, false);
    assert.equal(checkSecretGuard('').blocked, false);

    // .git writes blocked when shellEnabled=false, allowed when shellEnabled=true or read
    assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: false }).blocked, true);
    assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: true }).blocked, false);
    assert.equal(checkSecretGuard('.git/config', { isWrite: false }).blocked, false);

    // Keyrings, kube, docker, aws, MeshCentral runtime dirs
    assert.equal(checkSecretGuard('.ssh/id_rsa').blocked, true);
    assert.equal(checkSecretGuard('.gnupg/pubring.kbx').blocked, true);
    assert.equal(checkSecretGuard('.kube/config').blocked, true);
    assert.equal(checkSecretGuard('.docker/config.json').blocked, true);
    assert.equal(checkSecretGuard('.aws/credentials').blocked, true);
    assert.equal(checkSecretGuard('.aws/config').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-data/config.json').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-files/a.txt').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-backups/b.zip').blocked, true);

    // .env* vs safe templates
    assert.equal(checkSecretGuard('.env').blocked, true);
    assert.equal(checkSecretGuard('.env.local').blocked, true);
    assert.equal(checkSecretGuard('.env.example').blocked, false);
    assert.equal(checkSecretGuard('.env.sample').blocked, false);
    assert.equal(checkSecretGuard('.env.template').blocked, false);
    assert.equal(checkSecretGuard('.env.dist').blocked, false);

    // Sensitive basenames & extensions
    assert.equal(checkSecretGuard('dir/.npmrc').blocked, true);
    assert.equal(checkSecretGuard('dir/ipc.json').blocked, true);
    assert.equal(checkSecretGuard('certs/server.pem').blocked, true);
    assert.equal(checkSecretGuard('certs/priv.key').blocked, true);
    assert.equal(checkSecretGuard('src/index.js').blocked, false);
  });
});
