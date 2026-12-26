// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  DbConnectionStore,
  normalizeIdentifierList,
  validateSqliteFilePath,
  validateDbConnectionInput,
} from '../../src/local-db/connection-store.js';
import { SettingsStore, DEFAULT_DB_SETTINGS } from '../../src/shared/settings-store.js';

describe('local-db DbConnectionStore', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let dbFile;
  /** @type {SettingsStore} */
  let settingsStore;
  /** @type {DbConnectionStore} */
  let store;

  before(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-db-store-')));
    dbFile = path.join(tmpDir, 'sample.sqlite');
    await writeFile(dbFile, '');
    settingsStore = new SettingsStore(path.join(tmpDir, 'config.json'));
    await settingsStore.load();
    store = new DbConnectionStore({ settingsStore });
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('validates slugs, SQLite paths, SecretGuard blocks, and identifier lists', async () => {
    assert.deepEqual(normalizeIdentifierList('users, tokens, USERS, '), ['users', 'tokens']);
    assert.throws(() => validateSqliteFilePath(''), /requires a filePath/i);
    assert.throws(() => validateSqliteFilePath(':memory:'), /not allowed/i);
    assert.throws(() => validateSqliteFilePath(path.join(tmpDir, '.env')), /sensitive file path/i);

    // Symlink pointing to a SecretGuard-blocked file must be rejected
    const envTarget = path.join(tmpDir, '.env');
    await writeFile(envTarget, 'SECRET=1');
    const envLink = path.join(tmpDir, 'innocent.sqlite');
    await symlink(envTarget, envLink);
    assert.throws(() => validateSqliteFilePath(envLink), /sensitive file path/i);

    // Non-existent DB path under a symlinked parent directory pointing to a SecretGuard dir must be rejected
    const sshDir = path.join(tmpDir, '.ssh');
    await mkdir(sshDir, { recursive: true });
    const dirLink = path.join(tmpDir, 'safe-dir-link');
    await symlink(sshDir, dirLink, 'dir');
    assert.throws(() => validateSqliteFilePath(path.join(dirLink, 'new.sqlite')), /sensitive file path/i);
  });

  it('upserts SQLite & Postgres connections, masks secrets, toggles, tracks health, and deletes', async () => {
    const sq = await store.upsert({
      id: 'analytics',
      name: 'Analytics DB',
      driver: 'sqlite',
      filePath: dbFile,
      blockedTables: ['secrets_tbl'],
      redactedColumns: ['password_hash'],
    });
    assert.equal(sq.id, 'analytics');
    assert.equal(sq.allowWrites, false);
    assert.deepEqual(sq.blockedTables, ['secrets_tbl']);
    assert.deepEqual(sq.redactedColumns, ['password_hash']);

    const pg = await store.upsert({
      id: 'pg-prod',
      name: 'Postgres Main',
      driver: 'postgres',
      host: '127.0.0.1',
      port: 5432,
      database: 'app',
      username: 'reader',
      ssl: true,
      secrets: { password: 'super-secret-password' },
    });
    assert.equal(pg.secretsConfigured.password, true);
    assert.equal('secrets' in pg, false);

    // Public settings snapshot must also strip raw secrets
    const pubSettings = settingsStore.getPublic();
    const pubPg = pubSettings.services.db.connections.find((c) => c.id === 'pg-prod');
    assert.ok(pubPg);
    assert.equal(pubPg.secretsConfigured.password, true);
    assert.equal('secrets' in pubPg, false);

    // Atomic secret update
    const updated = await store.setSecrets('pg-prod', {
      password: '',
      connectionString: 'postgres://u:p@127.0.0.1/app',
    });
    assert.equal(updated.secretsConfigured.password, false);
    assert.equal(updated.secretsConfigured.connectionString, true);

    // Health tracking
    store.recordTestResult('analytics', true, null, 'SQLite 3.49');
    store.recordUse('analytics');
    const pub = store.getPublic('analytics');
    assert.equal(pub?.health.lastTestOk, true);
    assert.equal(pub?.health.serverVersion, 'SQLite 3.49');
    assert.ok(pub?.health.lastUsedAt);

    // Toggle & delete
    const toggled = await store.toggle('analytics', false);
    assert.equal(toggled.enabled, false);

    const del = await store.delete('analytics');
    assert.equal(del.deleted, true);
    assert.equal(store.getFull('analytics'), null);
  });

  it('rejects invalid slugs, unsupported drivers, and bad ports', async () => {
    await assert.rejects(() => store.upsert({ id: 'BAD SLUG', driver: 'sqlite', filePath: dbFile }), /lowercase slug/i);
    await assert.rejects(
      () => store.upsert({ id: 'bad-drv', driver: 'oracle', host: '127.0.0.1' }),
      /Unsupported database driver/i
    );
    await assert.rejects(
      () => store.upsert({ id: 'bad-port', driver: 'postgres', host: '127.0.0.1', port: 99999 }),
      /Invalid port/i
    );
  });
});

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
