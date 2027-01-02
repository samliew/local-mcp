// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { assertNoBlockedTablesInSql, executeDbTransaction } from '../../src/local-db/drivers/driver-manager.js';
import {
  __setMysqlModuleForTest,
  closeMysqlPool,
  closeMysqlPools,
  executeMysqlTransaction,
  testMysqlConnection,
} from '../../src/local-db/drivers/mysql-driver.js';
import {
  __setPgModuleForTest,
  closePostgresPool,
  closePostgresPools,
  testPostgresConnection,
} from '../../src/local-db/drivers/postgres-driver.js';
import {
  closeRedisPool,
  closeRedisPools,
  executeRedisCommand,
  setRedisClientFactory,
} from '../../src/local-db/drivers/redis-driver.js';
import { closeDuckDbPool } from '../../src/local-db/drivers/duckdb-driver.js';
import { DbConnectionStore } from '../../src/local-db/connection-store.js';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';
import { LocalDbService } from '../../src/local-db/service.js';

/** @returns {any} */
function makeConn(overrides = {}) {
  return {
    id: 'test-conn',
    name: 'Test Conn',
    driver: 'sqlite',
    enabled: true,
    allowWrites: false,
    allowRemoteMcp: false,
    allowMountedFiles: false,
    maxRows: 200,
    timeoutMs: 5000,
    blockedTables: [],
    blockedKeyPrefixes: [],
    redactedColumns: [],
    ssl: false,
    secrets: {},
    ...overrides,
  };
}

/** @returns {{ promise: Promise<any>, resolve: (v?: any) => void, reject: (e?: any) => void }} */
function deferred() {
  /** @type {(v?: any) => void} */
  let resolve = () => {};
  /** @type {(e?: any) => void} */
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('local-db security and pool lifecycle regressions', () => {
  it('DB-C1: rejects multiStatement and unsafe dryRun statements; enforces Read-Only/allowWrites/ApprovalQueue on non-read dry_run', async (t) => {
    const tmpDir = await createTempDir('lmcp-db-c1-', t);
    const dbFile = path.join(tmpDir, 'test.sqlite');
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('a');");
    db.close();

    const sqliteConn = makeConn({ id: 'sq-1', driver: 'sqlite', filePath: dbFile, allowWrites: false });
    await assert.rejects(() => executeDbTransaction(sqliteConn, [{ sql: 'SELECT 1; SELECT 2' }]), /Multi-statement/i);
    await assert.rejects(
      () => executeDbTransaction(sqliteConn, [{ sql: 'DROP TABLE items' }], { dryRun: true }),
      /cannot be safely rolled back in dryRun/i
    );
    await assert.rejects(
      () => executeDbTransaction(sqliteConn, [{ sql: 'CREATE TABLE bad (id INT)' }], { dryRun: true }),
      /cannot be safely rolled back in dryRun/i
    );
    await assert.rejects(
      () => executeDbTransaction(sqliteConn, [{ sql: 'PRAGMA foreign_keys = OFF' }], { dryRun: true }),
      /cannot be safely rolled back in dryRun/i
    );
    await assert.rejects(
      () =>
        executeDbTransaction(makeConn({ id: 'pg-1', driver: 'postgres' }), [{ sql: "SELECT nextval('my_seq')" }], {
          dryRun: true,
        }),
      /side effects|not permitted|dryRun/i
    );

    // Direct mysql dryRun guard
    await assert.rejects(
      () =>
        executeMysqlTransaction(makeConn({ id: 'my-1', driver: 'mysql' }), [{ sql: 'TRUNCATE TABLE items' }], {
          dryRun: true,
        }),
      /implicit commit|dryRun/i
    );
    await assert.rejects(
      () =>
        executeMysqlTransaction(
          makeConn({ id: 'my-1', driver: 'mysql' }),
          [{ sql: 'ALTER TABLE items ADD COLUMN x INT' }],
          { dryRun: true }
        ),
      /implicit commit|dryRun/i
    );

    // Service-level db_transaction dry_run policy checks
    const settingsData = {
      security: { readOnly: false, enforceRemoteTargetOptIn: true },
      services: {
        db: {
          readOnly: false,
          connections: [
            makeConn({ id: 'sq-ro', driver: 'sqlite', filePath: dbFile, allowWrites: false }),
            makeConn({ id: 'sq-rw', driver: 'sqlite', filePath: dbFile, allowWrites: true }),
          ],
        },
      },
    };
    const settingsStore = /** @type {any} */ ({
      get: () => settingsData,
      update: async () => settingsData,
      secretsDir: tmpDir,
    });
    const connStore = new DbConnectionStore({ settingsStore });
    let approvalCalls = 0;
    const approvalQueue = /** @type {any} */ ({
      requestApproval: async () => {
        approvalCalls += 1;
        return { approved: true };
      },
    });
    const svc = new LocalDbService({
      connectionStore: connStore,
      approvalQueue,
      isGlobalReadOnly: () => settingsData.security.readOnly,
      isEnforceRemoteTargetOptIn: () => true,
    });
    const txTool = /** @type {any} */ (svc._tools.get('db_transaction'));
    const ctx = {
      isLocalhost: true,
      scopes: ['db:write'],
      requestApproval: approvalQueue.requestApproval,
    };

    // Pure read-only dry_run works even on read-only connection and global Read-Only Mode
    settingsData.security.readOnly = true;
    const roDry = await txTool.handler(
      { connection_id: 'sq-ro', statements: [{ sql: 'SELECT * FROM items' }], dry_run: true },
      ctx
    );
    assert.equal(roDry.dryRun, true);
    assert.equal(roDry.committed, false);
    assert.equal(approvalCalls, 0);

    // DML dry_run blocked in Read-Only Mode
    await assert.rejects(
      () =>
        txTool.handler(
          { connection_id: 'sq-rw', statements: [{ sql: "INSERT INTO items (name) VALUES ('b')" }], dry_run: true },
          ctx
        ),
      /Read-Only Mode/i
    );

    // DML dry_run blocked when conn.allowWrites is false
    settingsData.security.readOnly = false;
    await assert.rejects(
      () =>
        txTool.handler(
          { connection_id: 'sq-ro', statements: [{ sql: "INSERT INTO items (name) VALUES ('b')" }], dry_run: true },
          ctx
        ),
      /Writes are disabled/i
    );

    // DML dry_run requires ApprovalQueue and rolls back without persisting
    const rwDry = await txTool.handler(
      { connection_id: 'sq-rw', statements: [{ sql: "INSERT INTO items (name) VALUES ('b')" }], dry_run: true },
      ctx
    );
    assert.equal(approvalCalls, 1);
    assert.equal(rwDry.committed, false);
    assert.equal(rwDry.dryRun, true);
    const after = new DatabaseSync(dbFile);
    const countRow = /** @type {any} */ (after.prepare('SELECT COUNT(*) AS cnt FROM items').get());
    after.close();
    assert.equal(Number(countRow.cnt), 1);

    await fs.rm(dbFile, { force: true });
  });

  it('DB-H1: Postgres and MySQL pools close cleanly and never cache stale pools after close during cold open', async () => {
    /** @type {Array<{ ended: boolean }>} */
    const pgEnded = [];
    const pgGate = deferred();
    __setPgModuleForTest({
      Pool: class FakePgPool {
        constructor() {
          this.ended = false;
          pgEnded.push(this);
        }
        on() {}
        async connect() {
          await pgGate.promise;
          return {
            query: async () => ({ rows: [{ version: 'PostgreSQL 16' }] }),
            release: () => {},
          };
        }
        async end() {
          this.ended = true;
        }
      },
    });
    try {
      const conn = makeConn({ id: 'pg-race', driver: 'postgres', host: '127.0.0.1', port: 5432 });
      const inFlight = testPostgresConnection(conn).catch((err) => err);
      await closePostgresPool('pg-race');
      pgGate.resolve();
      await inFlight;
      await closePostgresPools();
      assert.ok(
        pgEnded.every((p) => p.ended),
        'Every created PG pool must be ended after close'
      );
    } finally {
      __setPgModuleForTest(null);
      await closePostgresPools();
    }

    /** @type {Array<{ ended: boolean }>} */
    const myEnded = [];
    const myGate = deferred();
    __setMysqlModuleForTest({
      createPool: () => {
        const p = {
          ended: false,
          on() {},
          async getConnection() {
            await myGate.promise;
            return {
              query: async () => [[{ version: '8.0' }]],
              beginTransaction: async () => {},
              rollback: async () => {},
              release: () => {},
              destroy: () => {},
            };
          },
          async end() {
            p.ended = true;
          },
        };
        myEnded.push(p);
        return p;
      },
    });
    try {
      const conn = makeConn({ id: 'my-race', driver: 'mysql', host: '127.0.0.1', port: 3306 });
      const inFlight = testMysqlConnection(conn).catch((err) => err);
      await closeMysqlPool('my-race');
      myGate.resolve();
      await inFlight;
      await closeMysqlPools();
      assert.ok(
        myEnded.every((p) => p.ended),
        'Every created MySQL pool must be ended after close'
      );
    } finally {
      __setMysqlModuleForTest(null);
      await closeMysqlPools();
    }
  });

  it('DB-H2: Redis generation counter prevents stale A from overwriting newer B and quits clients resolved after close', async () => {
    const gateA = deferred();
    const gateB = deferred();
    /** @type {Array<{ tag: string, quitCalled: boolean, disconnected: boolean }>} */
    const clients = [];
    let callIdx = 0;

    setRedisClientFactory(() => {
      callIdx += 1;
      const tag = callIdx === 1 ? 'A' : 'B';
      const gate = tag === 'A' ? gateA : gateB;
      const rec = { tag, quitCalled: false, disconnected: false };
      clients.push(rec);
      return {
        status: 'wait',
        on() {},
        async connect() {
          await gate.promise;
        },
        async call() {
          return tag;
        },
        async quit() {
          rec.quitCalled = true;
        },
        disconnect() {
          rec.disconnected = true;
        },
      };
    });
    try {
      const connA = makeConn({ id: 'rd-race', driver: 'redis', host: '127.0.0.1', port: 6379, database: '0' });
      const connB = makeConn({ id: 'rd-race', driver: 'redis', host: '127.0.0.1', port: 6379, database: '1' });
      const pA = executeRedisCommand(connA, 'GET', ['k']).catch((err) => err);
      const pB = executeRedisCommand(connB, 'GET', ['k']);
      gateB.resolve();
      const resB = await pB;
      assert.equal(resB.result, 'B');
      // Now A resolves AFTER B already completed and deleted inflight entry
      gateA.resolve();
      const resA = await pA;
      assert.ok(resA instanceof Error, 'Stale connect A must reject');
      assert.equal(clients[0].quitCalled || clients[0].disconnected, true, 'Stale client A must be quit');
      assert.equal(clients[1].quitCalled, false, 'Healthy client B must stay active');

      // Calling GET on connB reuses B (not stale A)
      const resB2 = await executeRedisCommand(connB, 'GET', ['k']);
      assert.equal(resB2.result, 'B');
      await closeRedisPool('rd-race');
    } finally {
      setRedisClientFactory(null);
      await closeRedisPools();
    }
  });

  it('DB-H3: closeDuckDbPool is a safe no-op for unknown connId', async () => {
    await closeDuckDbPool('nonexistent-duckdb-conn');
  });

  it('DB-H4: MySQL marks connection dirty and destroys it on transaction control timeout or PROTOCOL_SEQUENCE_TIMEOUT', async () => {
    let destroyed = false;
    let released = false;
    let rollbackCalls = 0;

    __setMysqlModuleForTest({
      createPool: () => ({
        on() {},
        async getConnection() {
          return {
            query: async (/** @type {any} */ arg) => {
              if (typeof arg?.sql === 'string' && arg.sql.includes('SELECT')) {
                const err = /** @type {any} */ (new Error('Query timeout'));
                err.code = 'PROTOCOL_SEQUENCE_TIMEOUT';
                throw err;
              }
              return [[]];
            },
            beginTransaction: async () => {},
            rollback: async () => {
              rollbackCalls += 1;
            },
            destroy: () => {
              destroyed = true;
            },
            release: () => {
              released = true;
            },
          };
        },
        async end() {},
      }),
    });
    try {
      const conn = makeConn({ id: 'my-to', driver: 'mysql', host: '127.0.0.1', port: 3306, timeoutMs: 1000 });
      await assert.rejects(() => testMysqlConnection(conn), /Query timeout/);
      assert.equal(destroyed, true, 'Timed-out connection must be destroyed');
      assert.equal(released, false, 'Timed-out connection must not be released back to pool');
      assert.equal(rollbackCalls, 0, 'Must skip rollback on timed-out desynced connection');
    } finally {
      __setMysqlModuleForTest(null);
      await closeMysqlPools();
    }
  });

  it('DB-H5: capRedisOutput keeps multibyte UTF-8 payloads within 64 KiB without splitting code points', async () => {
    const bigCjk = '中'.repeat(40_000); // 120,000 UTF-8 bytes
    const bigEmoji = '🚀'.repeat(25_000); // 100,000 UTF-8 bytes
    setRedisClientFactory(() => ({
      status: 'ready',
      on() {},
      async call(/** @type {any} */ _cmd, /** @type {any} */ key) {
        if (key === 'cjk') return bigCjk;
        if (key === 'arr') return [bigEmoji];
        return { big: bigCjk };
      },
      async quit() {},
      disconnect() {},
    }));
    try {
      const conn = makeConn({ id: 'rd-cap', driver: 'redis', host: '127.0.0.1', port: 6379 });
      for (const k of ['cjk', 'arr', 'obj']) {
        const res = await executeRedisCommand(conn, 'GET', [k]);
        assert.equal(res.truncated, true);
        const serialized = JSON.stringify(res.result);
        assert.ok(Buffer.byteLength(serialized, 'utf8') <= 64 * 1024, `${k} exceeded 64 KiB`);
        assert.ok(!serialized.includes('\uFFFD'), `${k} contained split UTF-8 replacement character`);
      }
    } finally {
      setRedisClientFactory(null);
      await closeRedisPools();
    }
  });

  it('DB-H6: assertNoBlockedTablesInSql blocks unqualified names when blockedTables uses default schema', () => {
    assert.throws(
      () => assertNoBlockedTablesInSql('SELECT * FROM users', ['public.users'], 'postgres'),
      /blockedTables/i
    );
    assert.throws(() => assertNoBlockedTablesInSql('SELECT * FROM users', ['main.users'], 'sqlite'), /blockedTables/i);
    assert.throws(() => assertNoBlockedTablesInSql('SELECT * FROM users', ['main.users'], 'duckdb'), /blockedTables/i);
    assert.throws(
      () => assertNoBlockedTablesInSql('SELECT * FROM users', ['appdb.users'], 'mysql', 'appdb'),
      /blockedTables/i
    );
    assert.doesNotThrow(() => assertNoBlockedTablesInSql('SELECT * FROM users', ['analytics.users'], 'postgres'));
  });

  it('UI-H4: Local DB dashboard optimistic toggle targets [data-conn-status] instead of .pill', () => {
    const html = renderDbDashboardView(
      /** @type {any} */ ({
        settings: {},
        connections: [],
        tools: [],
        audit: [],
      })
    );
    assert.ok(html.includes("row.querySelector('[data-conn-status]')"), 'Must target [data-conn-status]');
    assert.ok(!html.includes("row.querySelector('.pill')"), 'Must not overwrite first .pill (driver badge)');
  });
});
