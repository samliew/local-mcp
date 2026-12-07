// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KeyringStore } from '../../src/shared/keyring-store.js';

test('KeyringStore creates, persists, rotates, scopes, and redacts named Master Keys', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-keyring-'));
  try {
    const keysFile = path.join(tmpDir, 'keys.json');
    const store = new KeyringStore(keysFile);
    const { activeKey, created } = await store.ensure();
    assert.equal(created, true);
    assert.ok(activeKey.secret.length >= 32);
    assert.equal(store.verify(activeKey.secret).valid, true);

    const scoped = await store.createKey({
      name: 'Folder Only Key',
      allowedServices: ['folder'],
      allowedScopes: ['folder:read'],
    });
    assert.equal(store.verify(scoped.secret, { serviceId: 'folder', requiredScope: 'folder:read' }).valid, true);
    assert.equal(store.verify(scoped.secret, { serviceId: 'browser' }).valid, false);
    assert.equal(store.verify(scoped.secret, { serviceId: 'folder', requiredScope: 'folder:write' }).valid, false);

    const oldSecret = activeKey.secret;
    const rotated = await store.rotateKey(activeKey.id);
    assert.notEqual(rotated.secret, oldSecret);
    assert.equal(store.verify(oldSecret).valid, false);
    assert.equal(store.verify(rotated.secret).valid, true);

    assert.equal(store.redact(`token=${rotated.secret}`), 'token=[REDACTED]');

    // Reload from disk
    const reloaded = new KeyringStore(keysFile);
    const { created: created2 } = await reloaded.ensure();
    assert.equal(created2, false);
    assert.equal(reloaded.listPublicKeys().length, 2);
    assert.equal(reloaded.verify(rotated.secret).valid, true);

    await reloaded.deleteKey(scoped.id);
    assert.equal(reloaded.listPublicKeys().length, 1);
    await assert.rejects(() => reloaded.deleteKey(rotated.id), /last remaining/i);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
