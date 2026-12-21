// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import {
  describeDbTable,
  executeDbWrite,
  explainDb,
  listDbSchemas,
  queryDb,
  testDbConnection,
} from '../../src/local-db/drivers/driver-manager.js';

describe('local-db SQLite driver & driver-manager', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let dbPath;
  /** @type {import('../../src/shared/settings-store.js').DbConnection} */
  let conn;

  before(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-db-sqlite-')));
    dbPath = path.join(tmpDir, 'app.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL
      );
      CREATE INDEX idx_users_email ON users(email);
      CREATE TABLE secrets_internal (
        id INTEGER PRIMARY KEY,
        token TEXT NOT NULL
      );
      INSERT INTO users (name, email, password_hash) VALUES
        ('Alice', 'alice@example.com', 'hash_alice'),
        ('Bob', 'bob@example.com', 'hash_bob'),
        ('Carol', 'carol@example.com', 'hash_carol');
      INSERT INTO secrets_internal (id, token) VALUES (1, 'top-secret');
    `);
    seed.close();

    const now = new Date().toISOString();
    conn = {
      id: 'app-sqlite',
      name: 'App SQLite',
      driver: 'sqlite',
      enabled: true,
      filePath: dbPath,
      host: '',
      port: 0,
      database: '',
      username: '',
      ssl: false,
      allowWrites: false,
      maxRows: 200,
      timeoutMs: 10_000,
      blockedTables: ['secrets_internal'],
      redactedColumns: ['password_hash'],
      secrets: {},
      createdAt: now,
      updatedAt: now,
    };
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('tests connection, lists schemas excluding blockedTables, and describes tables', async () => {
    const testRes = await testDbConnection(conn);
    assert.equal(testRes.ok, true);
    assert.match(testRes.version, /^SQLite /);

    const schemas = await listDbSchemas(conn);
    assert.deepEqual(
      schemas.map((s) => s.name),
      ['users']
    );

    const desc = await describeDbTable(conn, 'users');
    assert.equal(desc.table, 'users');
    assert.equal(desc.columns.length, 4);
    assert.equal(desc.columns[0].primaryKey, true);
    assert.ok(desc.indexes.some((/** @type {{ name: string }} */ i) => i.name === 'idx_users_email'));

    await assert.rejects(() => describeDbTable(conn, 'secrets_internal'), /blockedTables/i);
  });

  it('executes read-only queries, redacts columns, blocks writes/blockedTables, and runs EXPLAIN', async () => {
    const res = await queryDb(conn, 'SELECT id, name, password_hash FROM users ORDER BY id', { maxRows: 2 });
    assert.equal(res.rows.length, 2);
    assert.equal(res.truncated, true);
    assert.equal(res.rows[0].password_hash, '[REDACTED]');
    assert.deepEqual(res.redactedColumns, ['password_hash']);

    await assert.rejects(() => queryDb(conn, 'SELECT * FROM secrets_internal'), /blockedTables/i);
    await assert.rejects(
      () => queryDb(conn, 'DELETE FROM users WHERE id = 1'),
      /Only SELECT \/ WITH statements are permitted/i
    );

    const plan = await explainDb(conn, 'SELECT * FROM users WHERE email = ?', ['alice@example.com']);
    assert.ok(plan.length > 0);
  });

  it('blocks executeDbWrite when allowWrites is false and executes transactionally when enabled', async () => {
    await assert.rejects(
      () => executeDbWrite(conn, "INSERT INTO users (name, email, password_hash) VALUES ('Dave', 'd@e.com', 'h')"),
      /read-only/i
    );

    const writableConn = { ...conn, allowWrites: true };
    const writeRes = await executeDbWrite(
      writableConn,
      'INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)',
      ['Dave', 'dave@example.com', 'hash_dave']
    );
    assert.equal(writeRes.changes, 1);
    assert.equal(writeRes.lastInsertRowid, 4);

    await assert.rejects(
      () => executeDbWrite(writableConn, 'DELETE FROM users; DROP TABLE users;'),
      /Multi-statement/i
    );
  });
});
