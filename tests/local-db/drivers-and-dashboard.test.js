// @ts-check
import { createTempDir } from '../helpers/test-utils.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import vm from 'node:vm';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';
import {
  __setMysqlModuleForTest,
  closeMysqlPools,
  describeMysqlTable,
  executeMysqlWrite,
  explainMysql,
  listMysqlSchemas,
  queryMysql,
  testMysqlConnection,
  validateMysqlConnectionString,
} from '../../src/local-db/drivers/mysql-driver.js';
import {
  __setPgModuleForTest,
  closePostgresPools,
  describePostgresTable,
  executePostgresWrite,
  explainPostgres,
  listPostgresSchemas,
  queryPostgres,
  testPostgresConnection,
  validatePostgresConnectionString,
} from '../../src/local-db/drivers/postgres-driver.js';
import {
  describeSqliteTable,
  executeSqliteWrite,
  explainSqlite,
  querySqlite,
  resolveSafeSqlitePath,
} from '../../src/local-db/drivers/sqlite-driver.js';

/**
 * @param {Partial<import('../../src/shared/settings-store.js').DbConnection>} overrides
 * @returns {import('../../src/shared/settings-store.js').DbConnection}
 */
function makeConn(overrides = {}) {
  return /** @type {import('../../src/shared/settings-store.js').DbConnection} */ ({
    id: 'conn-1',
    name: 'Primary DB',
    driver: 'postgres',
    filePath: '',
    host: '127.0.0.1',
    port: 5432,
    database: 'app',
    username: 'readonly',
    ssl: false,
    enabled: true,
    allowWrites: false,
    maxRows: 100,
    timeoutMs: 5000,
    blockedTables: [],
    redactedColumns: [],
    secrets: {},
    ...overrides,
  });
}

describe('PostgreSQL driver (mocked pg module)', () => {
  afterEach(async () => {
    await closePostgresPools();
    __setPgModuleForTest(null);
  });

  it('validates PostgreSQL connection strings for scheme, sslmode, and options', () => {
    assert.doesNotThrow(() => validatePostgresConnectionString('postgres://u:p@127.0.0.1:5432/db', false));
    assert.doesNotThrow(() =>
      validatePostgresConnectionString('postgresql://u:p@127.0.0.1:5432/db?sslmode=require', true)
    );
    assert.throws(() => validatePostgresConnectionString('not-a-url', false), /not a valid URL/);
    assert.throws(() => validatePostgresConnectionString('mysql://u:p@127.0.0.1/db', false), /Unsupported/);
    assert.throws(
      () => validatePostgresConnectionString('postgres://u:p@127.0.0.1/db?sslmode=disable', true),
      /conflicts with TLS/
    );
    assert.throws(
      () => validatePostgresConnectionString('postgres://u:p@127.0.0.1/db?sslmode=prefer', true),
      /conflicts with TLS/
    );
    assert.throws(
      () => validatePostgresConnectionString('postgres://u:p@127.0.0.1/db?options=-c%20search_path=x', false),
      /options/
    );
  });

  it('exercises PostgreSQL pool caching, invalidation, read-only queries, describe, explain, and writes', async () => {
    /** @type {any[]} */
    const createdConfigs = [];
    let endedCount = 0;
    /** @type {(sql: string, params?: unknown[]) => Promise<any>} */
    let queryHandler = async () => ({ rows: [] });

    /** @type {FakePool[]} */
    const createdPools = [];
    class FakePool extends EventEmitter {
      /** @param {any} cfg */
      constructor(cfg) {
        super();
        createdConfigs.push(cfg);
        createdPools.push(this);
      }
      async connect() {
        return {
          query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => queryHandler(sql, params),
          release: () => {},
        };
      }
      async end() {
        endedCount++;
      }
    }

    __setPgModuleForTest({ Pool: FakePool });

    // testPostgresConnection (host/port/password + ssl)
    queryHandler = async (sql) => {
      if (sql.includes('SELECT version()')) {
        return { rows: [{ version: 'PostgreSQL 16.4, compiled by gcc' }] };
      }
      return { rows: [] };
    };
    const conn = makeConn({ ssl: true, secrets: { password: 'secret' } });
    const ping = await testPostgresConnection(conn);
    assert.equal(ping.ok, true);
    assert.equal(ping.version, 'PostgreSQL 16.4');
    assert.equal(createdConfigs.length, 1);
    assert.equal(createdConfigs[0].ssl.rejectUnauthorized, true);

    // Same config reuses cached pool
    await testPostgresConnection(conn);
    assert.equal(createdConfigs.length, 1);

    // Changed config (connectionString) closes stale pool and creates a new one
    const dsnConn = makeConn({
      ssl: false,
      secrets: { connectionString: 'postgres://u:p@127.0.0.1:5432/db' },
    });
    queryHandler = async (sql) => {
      if (sql.includes('information_schema.tables')) {
        return {
          rows: [
            { schema: 'public', name: 'users', type: 'BASE TABLE' },
            { schema: 'public', name: 'active_users', type: 'VIEW' },
          ],
        };
      }
      return { rows: [] };
    };
    const schemas = await listPostgresSchemas(dsnConn);
    assert.equal(endedCount, 1);
    assert.equal(createdConfigs.length, 2);
    assert.deepEqual(schemas, [
      { schema: 'public', name: 'users', type: 'table' },
      { schema: 'public', name: 'active_users', type: 'view' },
    ]);

    // describePostgresTable: missing table throws
    queryHandler = async () => ({ rows: [] });
    await assert.rejects(() => describePostgresTable(dsnConn, 'missing'), /not found/);

    // describePostgresTable: found with columns & indexes
    queryHandler = async (sql) => {
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [
            { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: null, is_pk: true },
            { column_name: 'email', data_type: 'text', is_nullable: 'YES', column_default: "''", is_pk: false },
          ],
        };
      }
      if (sql.includes('pg_indexes')) {
        return {
          rows: [
            { name: 'users_pkey', indexdef: 'CREATE UNIQUE INDEX users_pkey ON public.users (id)' },
            { name: 'users_email_idx', indexdef: 'CREATE INDEX users_email_idx ON public.users (email)' },
          ],
        };
      }
      return { rows: [] };
    };
    const desc = await describePostgresTable(dsnConn, 'users');
    assert.equal(desc.columns.length, 2);
    assert.equal(desc.columns[0].primaryKey, true);
    assert.equal(desc.columns[1].nullable, true);
    assert.equal(desc.indexes[0].unique, true);
    assert.equal(desc.indexes[1].unique, false);

    // queryPostgres: truncated with fields, then non-truncated without fields, then empty
    queryHandler = async (sql) => {
      if (sql.includes('_lmcp_q')) {
        return {
          rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
          fields: [{ name: 'id' }],
        };
      }
      return { rows: [] };
    };
    const q1 = await queryPostgres(dsnConn, 'SELECT id FROM users;', [1], 2);
    assert.equal(q1.truncated, true);
    assert.equal(q1.rows.length, 2);
    assert.deepEqual(q1.columns, ['id']);

    queryHandler = async (sql) => {
      if (sql.includes('_lmcp_q')) {
        return { rows: [{ a: 10 }] };
      }
      return { rows: [] };
    };
    const q2 = await queryPostgres(dsnConn, 'SELECT 10 AS a', /** @type {any} */ (null), 5);
    assert.equal(q2.truncated, false);
    assert.deepEqual(q2.columns, ['a']);

    queryHandler = async () => ({ rows: [] });
    const q3 = await queryPostgres(dsnConn, 'SELECT 1 WHERE false', [], 5);
    assert.deepEqual(q3.columns, []);

    // explainPostgres
    queryHandler = async (sql) => {
      if (sql.startsWith('EXPLAIN ')) return { rows: [{ 'QUERY PLAN': 'Seq Scan' }] };
      return { rows: [] };
    };
    const plan = await explainPostgres(dsnConn, 'SELECT 1', /** @type {any} */ (null));
    assert.equal(plan.length, 1);

    // executePostgresWrite: commit and rollback on error
    queryHandler = async (sql) => {
      if (sql.startsWith('UPDATE')) return { rowCount: 3 };
      return { rows: [] };
    };
    const wr = await executePostgresWrite(dsnConn, 'UPDATE users SET active = true', []);
    assert.equal(wr.changes, 3);
    assert.equal(wr.lastInsertRowid, null);

    /** @type {string[]} */
    const seenSql = [];
    queryHandler = async (sql) => {
      seenSql.push(sql);
      if (sql.startsWith('DELETE')) throw new Error('constraint violation');
      return { rows: [] };
    };
    await assert.rejects(
      () => executePostgresWrite(dsnConn, 'DELETE FROM users', /** @type {any} */ (null)),
      /constraint violation/
    );
    assert.ok(seenSql.includes('ROLLBACK'));

    // Idle backend error should be caught by pool.on('error') and evict the stale pool without crashing
    const activePool = createdPools[createdPools.length - 1];
    assert.doesNotThrow(() => activePool.emit('error', new Error('backend terminated')));
    const countBeforeReconnect = createdPools.length;
    queryHandler = async () => ({ rows: [{ v: 'PostgreSQL 16.2' }] });
    await testPostgresConnection(dsnConn);
    assert.equal(createdPools.length, countBeforeReconnect + 1);
  });
});

describe('MySQL driver (mocked mysql2/promise module)', () => {
  afterEach(async () => {
    await closeMysqlPools();
    __setMysqlModuleForTest(null);
  });

  it('validates MySQL connection strings for scheme and TLS consistency', () => {
    assert.doesNotThrow(() => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db', false));
    assert.doesNotThrow(() => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?ssl=true', true));
    assert.throws(() => validateMysqlConnectionString('not-a-url', false), /not a valid URL/);
    assert.throws(() => validateMysqlConnectionString('postgres://u:p@127.0.0.1/db', false), /Unsupported/);
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1/db?ssl=false', true),
      /conflicts with TLS/
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1/db?sslmode=disabled', true),
      /conflicts with TLS/
    );
  });

  it('exercises MySQL pool caching, invalidation, read-only queries, describe, explain, and writes', async () => {
    /** @type {any[]} */
    const createdConfigs = [];
    let endedCount = 0;
    let rolledBack = 0;
    let committed = 0;
    /** @type {(arg: any) => Promise<any>} */
    let queryHandler = async () => [[]];

    __setMysqlModuleForTest({
      createPool: (/** @type {any} */ cfg) => {
        createdConfigs.push(cfg);
        return {
          getConnection: async () => ({
            query: async (/** @type {any} */ arg) => queryHandler(arg),
            beginTransaction: async () => {},
            commit: async () => {
              committed++;
            },
            rollback: async () => {
              rolledBack++;
            },
            release: () => {},
          }),
          end: async () => {
            endedCount++;
          },
        };
      },
    });

    const conn = makeConn({ driver: 'mysql', port: 3306, ssl: true, secrets: { password: 'pw' } });
    queryHandler = async (arg) => {
      if (typeof arg === 'object' && arg.sql.includes('VERSION()')) {
        return [[{ version: '8.0.36' }]];
      }
      return [[]];
    };
    const ping = await testMysqlConnection(conn);
    assert.equal(ping.ok, true);
    assert.equal(ping.version, 'MySQL 8.0.36');
    assert.equal(createdConfigs.length, 1);

    // Cached pool reuse
    await testMysqlConnection(conn);
    assert.equal(createdConfigs.length, 1);

    // Config change with connectionString invalidates previous pool
    const dsnConn = makeConn({
      driver: 'mysql',
      database: '',
      ssl: false,
      secrets: { connectionString: 'mysql://u:p@127.0.0.1:3306/app' },
    });
    queryHandler = async (arg) => {
      if (typeof arg === 'object' && arg.sql.includes('information_schema.TABLES')) {
        return [
          [
            { schema: 'app', name: 'orders', type: 'BASE TABLE' },
            { schema: 'app', name: 'v_orders', type: 'VIEW' },
          ],
        ];
      }
      return [[]];
    };
    const schemas = await listMysqlSchemas(dsnConn);
    assert.equal(endedCount, 1);
    assert.deepEqual(schemas, [
      { schema: 'app', name: 'orders', type: 'table' },
      { schema: 'app', name: 'v_orders', type: 'view' },
    ]);

    // describeMysqlTable: missing table throws
    queryHandler = async () => [[]];
    await assert.rejects(() => describeMysqlTable(dsnConn, 'missing'), /not found/);

    // describeMysqlTable: columns and indexes
    queryHandler = async (arg) => {
      if (typeof arg === 'object' && arg.sql.includes('information_schema.COLUMNS')) {
        return [
          [
            { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'PRI' },
            { COLUMN_NAME: 'note', COLUMN_TYPE: 'text', IS_NULLABLE: 'YES', COLUMN_DEFAULT: 'hi', COLUMN_KEY: '' },
          ],
        ];
      }
      if (typeof arg === 'object' && arg.sql.includes('information_schema.STATISTICS')) {
        return [
          [
            { INDEX_NAME: 'PRIMARY', NON_UNIQUE: 0 },
            { INDEX_NAME: 'idx_note', NON_UNIQUE: 1 },
          ],
        ];
      }
      return [[]];
    };
    const desc = await describeMysqlTable(dsnConn, 'orders');
    assert.equal(desc.schema, 'default');
    assert.equal(desc.columns[0].primaryKey, true);
    assert.equal(desc.indexes[0].unique, true);
    assert.equal(desc.indexes[1].unique, false);

    // queryMysql: truncated with fields, non-truncated without fields, empty
    queryHandler = async (arg) => {
      if (typeof arg === 'object' && arg.sql.includes('_lmcp_q')) {
        return [[{ id: 1 }, { id: 2 }, { id: 3 }], [{ name: 'id' }]];
      }
      return [[]];
    };
    const q1 = await queryMysql(dsnConn, 'SELECT id FROM orders;', [1], 2);
    assert.equal(q1.truncated, true);
    assert.deepEqual(q1.columns, ['id']);

    queryHandler = async (arg) => {
      if (typeof arg === 'object' && arg.sql.includes('_lmcp_q')) {
        return [[{ total: 42 }], undefined];
      }
      return [[]];
    };
    const q2 = await queryMysql(dsnConn, 'SELECT 42 AS total', /** @type {any} */ (null), 5);
    assert.equal(q2.truncated, false);
    assert.deepEqual(q2.columns, ['total']);

    queryHandler = async () => [[], undefined];
    const q3 = await queryMysql(dsnConn, 'SELECT 1 WHERE false', [], 5);
    assert.deepEqual(q3.columns, []);

    // explainMysql
    queryHandler = async (arg) => {
      if (typeof arg === 'object' && arg.sql.startsWith('EXPLAIN ')) return [[{ id: 1, type: 'ALL' }]];
      return [[]];
    };
    const plan = await explainMysql(dsnConn, 'SELECT 1', /** @type {any} */ (null));
    assert.equal(plan.length, 1);

    // executeMysqlWrite: commit with insertId, then commit with insertId 0, then rollback on error
    queryHandler = async () => [{ affectedRows: 1, insertId: 99 }];
    const w1 = await executeMysqlWrite(dsnConn, 'INSERT INTO orders VALUES (NULL)', []);
    assert.equal(w1.changes, 1);
    assert.equal(w1.lastInsertRowid, 99);
    assert.equal(committed, 1);

    queryHandler = async () => [{ affectedRows: 2, insertId: 0 }];
    const w2 = await executeMysqlWrite(dsnConn, 'UPDATE orders SET x = 1', /** @type {any} */ (null));
    assert.equal(w2.lastInsertRowid, null);

    const prevRollbacks = rolledBack;
    queryHandler = async () => {
      throw new Error('deadlock');
    };
    await assert.rejects(() => executeMysqlWrite(dsnConn, 'DELETE FROM orders', []), /deadlock/);
    assert.equal(rolledBack, prevRollbacks + 1);
  });
});

describe('SQLite driver edge branches', () => {
  it('handles missing/non-file/secret paths, BLOB/null/truncation cells, and write rollback', async () => {
    const tmpDir = await createTempDir('lmcp-sq-edge-');
    try {
      assert.throws(() => resolveSafeSqlitePath(''), /missing filePath/);
      assert.throws(() => resolveSafeSqlitePath(tmpDir), /not a regular file/);

      const envFile = path.join(tmpDir, '.env');
      await writeFile(envFile, 'SECRET=1\n');
      assert.throws(() => resolveSafeSqlitePath(envFile), /SecretGuard/);

      const dbPath = path.join(tmpDir, 'edge.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE items (
          id INTEGER PRIMARY KEY,
          label TEXT NOT NULL DEFAULT 'x',
          payload BLOB,
          note TEXT
        );
        CREATE UNIQUE INDEX idx_items_label ON items(label);
        INSERT INTO items (id, label, payload, note) VALUES (1, 'a', X'010203', NULL);
        INSERT INTO items (id, label, payload, note) VALUES (2, 'b', X'AABB', 'ok');
      `);
      db.close();

      const conn = makeConn({ driver: 'sqlite', filePath: dbPath, timeoutMs: 2000 });

      await assert.rejects(() => describeSqliteTable(conn, 'no_such_table'), /not found/);
      const desc = await describeSqliteTable(conn, 'items');
      assert.equal(desc.columns.length, 4);
      assert.equal(
        desc.indexes.some((i) => i.name === 'idx_items_label' && i.unique),
        true
      );

      // Truncated query + BLOB + NULL normalisation
      const q1 = await querySqlite(conn, 'SELECT id, label, payload, note FROM items ORDER BY id', [], 1);
      assert.equal(q1.truncated, true);
      assert.equal(q1.rows.length, 1);
      assert.equal(q1.rows[0].payload, '<BLOB 3 bytes>');
      assert.equal(q1.rows[0].note, null);

      // Empty query result + non-array params
      const qEmpty = await querySqlite(conn, 'SELECT * FROM items WHERE id = 999', /** @type {any} */ (null), 10);
      assert.deepEqual(qEmpty.columns, ['id', 'label', 'payload', 'note']);
      assert.equal(qEmpty.rows.length, 0);
      assert.equal(qEmpty.truncated, false);

      // Explain query plan
      const plan = await explainSqlite(conn, 'SELECT * FROM items WHERE id = 1', /** @type {any} */ (null));
      assert.ok(plan.length > 0);

      // Write commit + write rollback on constraint failure
      const wOk = await executeSqliteWrite(conn, "INSERT INTO items (id, label) VALUES (3, 'c')", []);
      assert.equal(wOk.changes, 1);
      assert.equal(wOk.lastInsertRowid, 3);

      await assert.rejects(
        () => executeSqliteWrite(conn, "INSERT INTO items (id, label) VALUES (4, 'a')", /** @type {any} */ (null)),
        /UNIQUE/
      );

      // Verify runWithBusyRetry recovers cleanly when a concurrent write lock releases briefly
      const locker = new DatabaseSync(dbPath);
      locker.exec('BEGIN IMMEDIATE;');
      const releaseTimer = setTimeout(() => {
        try {
          locker.exec('ROLLBACK;');
        } finally {
          locker.close();
        }
      }, 80);
      try {
        const retried = await executeSqliteWrite(
          { ...conn, timeoutMs: 2000 },
          "INSERT INTO items (id, label) VALUES (5, 'retried')",
          []
        );
        assert.equal(retried.changes, 1);
      } finally {
        clearTimeout(releaseTimer);
        try {
          locker.close();
        } catch {
          // Already closed
        }
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Local DB dashboard view rendering branches', () => {
  it('renders empty state, populated connections across all drivers/health states, and global read-only mode', () => {
    const emptyHtml = renderDbDashboardView({
      status: { connections: [], telemetry: {} },
      settings: { services: { db: { enabled: false, readOnly: false } } },
    });
    assert.ok(emptyHtml.includes('No database connections configured yet'));
    assert.ok(emptyHtml.includes('DISABLED'));
    assert.ok(emptyHtml.includes('STANDARD'));
    assert.equal(emptyHtml.includes('data-autosave-key="services.db.'), false);
    assert.equal(emptyHtml.includes('lmcpPrompt('), false);
    assert.ok(emptyHtml.includes('data-autosave-key="readOnly"'));
    assert.ok(emptyHtml.includes('data-autosave-key="defaultMaxRows"'));
    assert.ok(emptyHtml.includes('data-autosave-key="defaultTimeoutMs"'));
    assert.ok(emptyHtml.includes('data-section-id="sec-db-overview"'));
    assert.ok(emptyHtml.includes('data-section-id="sec-db-connections"'));
    assert.ok(emptyHtml.includes('data-section-id="sec-db-security"'));
    assert.ok(emptyHtml.includes('Per-Tool Access'));
    assert.ok(emptyHtml.includes('type="password" autocomplete="new-password"'));

    const richHtml = renderDbDashboardView({
      status: {
        connections: [
          {
            id: 'sq-1',
            name: 'Local SQLite',
            driver: 'sqlite',
            filePath: '/tmp/app.db',
            enabled: true,
            allowWrites: false,
            maxRows: 150,
            timeoutMs: 5000,
            health: { lastTestOk: true, serverVersion: 'SQLite 3.47' },
          },
          {
            id: 'pg-1',
            name: 'Prod Replica',
            driver: 'postgres',
            host: '10.0.0.5',
            port: 5432,
            database: 'analytics',
            ssl: true,
            enabled: false,
            allowWrites: true,
            secretsConfigured: { password: true },
            health: { lastTestOk: false, lastError: 'Connection refused' },
          },
          {
            id: 'my-1',
            driver: 'mysql',
            host: '127.0.0.1',
            port: 3306,
            enabled: true,
            allowWrites: false,
            secretsConfigured: {},
            health: {},
          },
        ],
        telemetry: {
          totalRequests: 12,
          sampleCount: 12,
          p50Ms: 4,
          p95Ms: 18,
          queriesRun: 10,
          writesExecuted: 1,
          exportsRun: 1,
          writesBlocked: 2,
          approvalsRequested: 3,
        },
      },
      urls: {
        openApiUrl: 'http://127.0.0.1:8931/db/openapi.json',
      },
      settings: {
        readOnlyMode: true,
        services: { db: { enabled: true, readOnly: false, enableOpenApi: true, disabledTools: ['db_execute'] } },
      },
      services: [{ id: 'db', name: 'Local DB', enabled: true, state: 'running' }],
      extraTools: [{ name: 'db_helper', title: 'Helper', category: 'combo', active: true }],
      tools: [{ name: 'db_query', category: 'read', readOnlyAllowed: true, active: true }],
      audit: [{ ts: '2026-01-01T00:00:00Z', tool: 'db_query', status: 'ok' }],
    });

    assert.ok(richHtml.includes('RUNNING'));
    assert.ok(richHtml.includes('READ-ONLY'));
    assert.ok(richHtml.includes('Healthy'));
    assert.ok(richHtml.includes('Failing'));
    assert.ok(richHtml.includes('Untested'));
    assert.ok(richHtml.includes('TLS'));
    assert.ok(richHtml.includes('Secret Set'));
    assert.ok(richHtml.includes('No Secret'));
    assert.ok(richHtml.includes('Read + Write (Approval)'));
    assert.ok(richHtml.includes('Disabled'));
    assert.ok(richHtml.includes('Locked ON by Global Read-Only on the Shared Dashboard.'));
    assert.ok(richHtml.includes('Set Secret'));
    assert.ok(richHtml.includes('data-action="db-edit"'));
    assert.ok(richHtml.includes('http://127.0.0.1:8931/db/openapi.json'));
    assert.ok(richHtml.includes('Approvals Requested'));
    assert.ok(richHtml.includes('db_helper'));
    assert.match(richHtml, /<div class="meta">Queries<\/div>\s*<div class="metric">10<\/div>/);
    assert.ok(richHtml.includes('class="btn primary btn-sm" data-action="open-db-wizard"'));
    assert.ok(richHtml.includes('class="btn btn-sm" data-action="db-open-new"'));
    assert.ok(richHtml.includes('class="lmcp-form-dialog-footer"'));
    assert.ok(!emptyHtml.includes('connection below'));
    assert.ok(!richHtml.includes('function blurActiveInSection'));
    assert.ok(richHtml.includes('class="col-badges"'));
    assert.ok(richHtml.includes('class="row-actions"'));
    const scripts = [...richHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].filter(
      (m) => !/type="application\/json"/i.test(m[0])
    );
    assert.ok(scripts.length > 0);
    for (const m of scripts) {
      assert.doesNotThrow(() => new vm.Script(m[1], { filename: 'db-dashboard.inline.js' }));
    }
  });
});
