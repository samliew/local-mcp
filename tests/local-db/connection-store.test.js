// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  DbConnectionStore,
  normalizeIdentifierList,
  validateSqliteFilePath,
} from '../../src/local-db/connection-store.js';
import { SettingsStore } from '../../src/shared/settings-store.js';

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

  it('validates slugs, SQLite paths, SecretGuard blocks, and identifier lists', () => {
    assert.deepEqual(normalizeIdentifierList('users, tokens, USERS, '), ['users', 'tokens']);
    assert.throws(() => validateSqliteFilePath(''), /requires a filePath/i);
    assert.throws(() => validateSqliteFilePath(':memory:'), /not allowed/i);
    assert.throws(() => validateSqliteFilePath(path.join(tmpDir, '.env')), /sensitive file path/i);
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
