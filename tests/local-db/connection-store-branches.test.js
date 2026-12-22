// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DbConnectionStore,
  normalizeIdentifierList,
  validateDbConnectionInput,
  validateSqliteFilePath,
} from '../../src/local-db/connection-store.js';
import { DEFAULT_DB_SETTINGS, SettingsStore } from '../../src/shared/settings-store.js';

describe('local-db connection-store branch coverage', () => {
  it('covers normalizeIdentifierList, validateSqliteFilePath, and validateDbConnectionInput error branches', () => {
    assert.deepEqual(normalizeIdentifierList(null), []);
    assert.deepEqual(normalizeIdentifierList(123), []);
    assert.deepEqual(normalizeIdentifierList('users, orders\nUSERS, bad\x00tbl'), ['users', 'orders']);
    assert.equal(normalizeIdentifierList(Array.from({ length: 210 }, (_, i) => `t_${i}`)).length, 200);

    assert.throws(() => validateSqliteFilePath(''), /requires a filePath/);
    assert.throws(() => validateSqliteFilePath('/tmp/bad\n.db'), /forbidden control characters/);
    assert.throws(() => validateSqliteFilePath(':memory:'), /not allowed/);
    assert.throws(() => validateSqliteFilePath('/tmp/.ssh/id_rsa'), /sensitive file path/);
    assert.ok(validateSqliteFilePath('/tmp/app.sqlite').endsWith('app.sqlite'));

    assert.throws(() => validateDbConnectionInput(/** @type {any} */ (null), undefined, DEFAULT_DB_SETTINGS), /object/);
    assert.throws(
      () => validateDbConnectionInput({ id: 'BAD SLUG!' }, undefined, DEFAULT_DB_SETTINGS),
      /lowercase slug/
    );
    assert.throws(
      () => validateDbConnectionInput({ id: 'c1', driver: 'oracle' }, undefined, DEFAULT_DB_SETTINGS),
      /Unsupported database driver/
    );
    assert.throws(
      () =>
        validateDbConnectionInput({ id: 'pg1', driver: 'postgres', host: 'bad host' }, undefined, DEFAULT_DB_SETTINGS),
      /invalid whitespace/
    );
    assert.throws(
      () =>
        validateDbConnectionInput(
          { id: 'pg1', driver: 'postgres', host: '127.0.0.1', port: 99999 },
          undefined,
          DEFAULT_DB_SETTINGS
        ),
      /Invalid port/
    );
    assert.throws(
      () => validateDbConnectionInput({ id: 'pg1', driver: 'postgres', host: '' }, undefined, DEFAULT_DB_SETTINGS),
      /requires host/
    );

    const pg = validateDbConnectionInput(
      {
        id: 'pg-main',
        driver: 'postgres',
        host: '127.0.0.1',
        database: 'app',
        username: 'reader',
        ssl: true,
        maxRows: 5000,
        timeoutMs: 100,
        blockedTables: ['secrets'],
        redactedColumns: 'password_hash',
        secrets: { password: 'supersecretpassword' },
      },
      undefined,
      DEFAULT_DB_SETTINGS
    );
    assert.equal(pg.port, 5432);
    assert.equal(pg.maxRows, 1000);
    assert.equal(pg.timeoutMs, 1000);

    const mysql = validateDbConnectionInput(
      { id: 'my-main', driver: 'mysql', host: '127.0.0.1' },
      undefined,
      DEFAULT_DB_SETTINGS
    );
    assert.equal(mysql.port, 3306);
  });

  it('covers DbConnectionStore CRUD, health recording, secret extraction, and update/remove branches', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-dbstore-')));
    try {
      const settingsStore = new SettingsStore(path.join(tmpDir, 'settings.json'));
      await settingsStore.load();
      let changes = 0;
      const store = new DbConnectionStore({ settingsStore, onChanged: () => (changes += 1) });

      await store.upsert({
        id: 'app-pg',
        driver: 'postgres',
        host: '127.0.0.1',
        database: 'app',
        username: 'u',
        secrets: { password: 'my_pg_password', connectionString: 'postgres://u:my_pg_password@127.0.0.1/app' },
      });
      assert.equal(changes, 1);

      const secrets = store.getAllSecretValues();
      assert.ok(secrets.includes('my_pg_password'));
      assert.ok(secrets.some((s) => s.startsWith('postgres://')));

      store.recordTestResult('app-pg', false, null);
      assert.equal(store.getHealth('app-pg').lastError, 'Connection test failed');
      store.recordTestResult('app-pg', true, null, '16.2');
      assert.equal(store.getHealth('app-pg').serverVersion, '16.2');
      store.recordUse('app-pg');
      assert.ok(store.getHealth('app-pg').lastUsedAt);

      const pub = store.listPublic();
      assert.equal(pub.length, 1);
      assert.equal(pub[0].id, 'app-pg');

      assert.equal(store.getPublic('missing'), null);
      await assert.rejects(() => store.toggle('missing', false), /not found/);
      const toggled = await store.toggle('app-pg', false);
      assert.equal(toggled.enabled, false);
      const removed = await store.delete('app-pg');
      assert.equal(removed.deleted, true);
      const removedAgain = await store.delete('app-pg');
      assert.equal(removedAgain.deleted, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
