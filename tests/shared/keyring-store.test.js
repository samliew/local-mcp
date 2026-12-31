// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  generateToken,
  isValidTokenFormat,
  KeyringStore,
  maskKeySecret,
  redactToken,
  verifyToken,
} from '../../src/shared/keyring-store.js';

describe('KeyringStore and token utilities', () => {
  it('generates URL-safe 256-bit tokens and validates constant-time comparison', () => {
    const t1 = generateToken();
    const t2 = generateToken();
    assert.equal(t1.length, 43);
    assert.notEqual(t1, t2);
    assert.equal(isValidTokenFormat(t1), true);
    assert.equal(isValidTokenFormat('short'), false);

    assert.equal(verifyToken(t1, t1), true);
    assert.equal(verifyToken(t1, t2), false);
    assert.equal(verifyToken('', t1), false);
    assert.equal(verifyToken(`${t1}extra`, t1), false);
  });

  it('creates, persists, activates, rotates, scopes, and deletes named Master Keys', async (t) => {
    const tmpDir = await createTempDir('lmcp-keyring-', t);
    /** @type {KeyringStore | null} */
    let store = null;
    /** @type {KeyringStore | null} */
    let reloaded = null;
    try {
      const keysFile = path.join(tmpDir, 'keys.json');
      store = new KeyringStore(keysFile);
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

      // Concurrent key creations serialize cleanly without losing entries
      const [c1, c2] = await Promise.all([
        store.createKey({ name: 'Concurrent-1' }),
        store.createKey({ name: 'Concurrent-2' }),
      ]);
      assert.equal(store.listPublicKeys().length, 4);
      const listed = store.listPublicKeys().find((k) => k.id === scoped.id);
      assert.equal(listed?.maskedKey, `${scoped.secret.slice(0, 6)}…`);
      assert.equal(maskKeySecret('abcdef123456'), 'abcdef…');
      assert.equal(maskKeySecret(''), '…');

      await store.setActiveKey(scoped.id);
      assert.equal(store.getActiveSecret(), scoped.secret);

      const oldSecret = activeKey.secret;
      const rotated = await store.rotateKey(activeKey.id);
      assert.notEqual(rotated.secret, oldSecret);
      assert.equal(store.verify(oldSecret).valid, false);
      assert.equal(store.verify(rotated.secret).valid, true);

      assert.equal(store.redact(`token=${rotated.secret}`), 'token=[REDACTED]');

      // Reload from disk
      const reloadedStore = new KeyringStore(keysFile);
      reloaded = reloadedStore;
      const { created: created2 } = await reloadedStore.ensure();
      assert.equal(created2, false);
      assert.equal(reloadedStore.listPublicKeys().length, 4);
      assert.equal(reloadedStore.verify(rotated.secret).valid, true);
      assert.equal(reloadedStore.verify(c1.secret).valid, true);
      assert.equal(reloadedStore.verify(c2.secret).valid, true);

      await reloadedStore.deleteKey(c1.id);
      await reloadedStore.deleteKey(c2.id);
      await reloadedStore.deleteKey(scoped.id);
      assert.equal(reloadedStore.listPublicKeys().length, 1);
      await assert.rejects(() => reloadedStore.deleteKey(rotated.id), /last remaining/i);
    } finally {
      if (store) await store.flush();
      if (reloaded) await reloaded.flush();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('redacts active tokens, OAuth tokens, and path-token segments from strings', () => {
    const secret = generateToken();
    const line = `POST /browser/mcp/${secret} failed for token=${secret} and bearer=lmcp_at_secretvalue123`;
    const clean = redactToken(line, secret);
    assert.equal(clean.includes(secret), false);
    assert.equal(clean.includes('lmcp_at_secretvalue123'), false);
    assert.match(clean, /\/mcp\/\[REDACTED\]/);

    const unknownTokenPath = redactToken('GET /sse/abcdefghijklmnopqrstuvwxyz123456');
    assert.equal(unknownTokenPath, 'GET /sse/[REDACTED]');
  });
});
