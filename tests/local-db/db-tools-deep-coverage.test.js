// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDbTools } from '../../src/local-db/tools.js';
import { closeSqliteHandles } from '../../src/local-db/drivers/sqlite-driver.js';
import { createTtlCache } from '../../src/shared/cache.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * @param {Record<string, any>} connections
 */
function createStoreStub(connections) {
  /** @type {Map<string, any>} */
  const map = new Map(Object.entries(connections));
  /** @type {string[]} */
  const used = [];
  return {
    used,
    list: () => [...map.values()],
    listPublic: () => [...map.values()],
    get: (/** @type {string} */ id) => map.get(id),
    getFull: (/** @type {string} */ id) => map.get(id),
    recordUse: (/** @type {string} */ id) => {
      used.push(id);
    },
    upsert: async (/** @type {any} */ rec) => {
      const saved = { id: rec.id, driver: rec.driver, name: rec.name || rec.id, enabled: true };
      map.set(rec.id, saved);
      return saved;
    },
    delete: async (/** @type {string} */ id) => {
      const deleted = map.delete(id);
      return { deleted };
    },
  };
}

/** @param {import('../../src/shared/mcp-service-base.js').McpToolEntry[]} tools */
function toolMap(tools) {
  return new Map(tools.map((t) => [t.name, t]));
}

test('saved query lifecycle, write guards, approval revalidation, and schema diff', async (t) => {
  t.after(() => closeSqliteHandles());
  const dir = await createTempDir('db-deep-', t);
  const dbPathA = path.join(dir, 'a.sqlite');
  const dbPathB = path.join(dir, 'b.sqlite');

  const dbA = new DatabaseSync(dbPathA);
  dbA.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, FOREIGN KEY (user_id) REFERENCES users(id));
    CREATE TABLE secret_tbl (id INTEGER PRIMARY KEY, tok TEXT);
    INSERT INTO users (name, email) VALUES ('Alice', 'a@example.com');
  `);
  dbA.close();

  const dbB = new DatabaseSync(dbPathB);
  dbB.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, amount REAL);
  `);
  dbB.close();

  let readOnly = false;
  let allowWritesA = true;
  /** @type {string[]} */
  const metrics = [];

  const connA = {
    id: 'db-a',
    name: 'DB A',
    driver: 'sqlite',
    enabled: true,
    allowRemoteMcp: true,
    allowWrites: true,
    max_rows: 50,
    filePath: dbPathA,
    blockedTables: ['secret_tbl'],
  };
  const connB = {
    id: 'db-b',
    name: 'DB B',
    driver: 'sqlite',
    enabled: true,
    allowRemoteMcp: true,
    allowWrites: false,
    max_rows: 50,
    filePath: dbPathB,
  };
  const redisConn = {
    id: 'redis-1',
    name: 'Redis 1',
    driver: 'redis',
    enabled: true,
    allowRemoteMcp: true,
    allowWrites: false,
    host: '127.0.0.1',
    port: 6379,
  };

  const store = createStoreStub({ 'db-a': connA, 'db-b': connB, 'redis-1': redisConn });
  const origGetFull = store.getFull;
  store.getFull = (id) => {
    const c = origGetFull(id);
    if (c && id === 'db-a') return { ...c, allowWrites: allowWritesA };
    return c;
  };

  const tools = toolMap(
    createDbTools({
      getStore: () => /** @type {any} */ (store),
      getReadOnly: () => readOnly,
      schemaCache: createTtlCache({ max: 16, ttlMs: 10_000 }),
      getFolderMounts: () =>
        /** @type {any} */ ({
          listMounts: () => [{ name: 'out', rootPath: dir, readOnly: false }],
        }),
      getFolderReadOnly: () => false,
      onMetric: (k) => metrics.push(k),
    })
  );

  const ctxWrite = {
    scopes: ['db:read', 'db:write'],
    requestApproval: async () => ({ approved: true }),
  };
  const ctxReadOnly = { scopes: ['db:read'] };

  // db_saved_query_save branches
  const save = /** @type {any} */ (tools.get('db_saved_query_save'));
  const list = /** @type {any} */ (tools.get('db_saved_query_list'));
  const del = /** @type {any} */ (tools.get('db_saved_query_delete'));
  const run = /** @type {any} */ (tools.get('db_saved_query_run'));

  readOnly = true;
  await assert.rejects(
    () => save.handler({ connection_id: 'db-a', name: 'x', sql: 'SELECT 1' }, ctxWrite),
    /Read-Only/
  );
  await assert.rejects(() => del.handler({ id: 'missing' }, ctxWrite), /Read-Only/);
  readOnly = false;

  await assert.rejects(
    () => save.handler({ connection_id: 'db-a', name: '   ', sql: 'SELECT 1' }, ctxWrite),
    /required/
  );
  await assert.rejects(() => save.handler({ connection_id: 'db-a', name: 'bad', sql: '   ' }, ctxWrite), /required/);

  const savedAuto = await save.handler(
    {
      connection_id: 'db-a',
      name: 'Get Users',
      sql: 'SELECT name FROM users WHERE id = ?',
      description: '  fetch user  ',
    },
    ctxWrite
  );
  assert.equal(savedAuto.ok, true);
  assert.ok(savedAuto.query.id.startsWith('q_'));
  assert.equal(savedAuto.query.description, 'fetch user');

  const savedCustom = await save.handler(
    { id: 'My Query! 1', connection_id: 'db-a', name: 'Insert User', sql: "INSERT INTO users (name) VALUES ('Bob')" },
    ctxWrite
  );
  assert.equal(savedCustom.query.id, 'my-query--1');

  // Cross-connection overwrite rejected
  await assert.rejects(
    () => save.handler({ id: 'my-query--1', connection_id: 'db-b', name: 'Hijack', sql: 'SELECT 1' }, ctxWrite),
    /cross-connection overwrite/
  );

  // db_saved_query_list with & without filter
  const allSaved = await list.handler({}, ctxWrite);
  assert.equal(allSaved.count, 2);
  const filteredB = await list.handler({ connection_id: 'db-b' }, ctxWrite);
  assert.equal(filteredB.count, 0);

  // db_saved_query_run: missing, read, write guards, approval revalidate
  await assert.rejects(() => run.handler({ id: 'nope' }, ctxReadOnly), /not found/);

  const readRes = await run.handler({ id: savedAuto.query.id, params: [1] }, ctxReadOnly);
  assert.equal(readRes.readOnly, true);
  assert.equal(readRes.rows.length, 1);

  await assert.rejects(() => run.handler({ id: 'my-query--1' }, ctxReadOnly), /requires the "db:write" scope/);

  allowWritesA = false;
  await assert.rejects(() => run.handler({ id: 'my-query--1' }, ctxWrite), /writes are blocked/);
  allowWritesA = true;

  // Approval succeeds, write executes
  const writeRes = await run.handler({ id: 'my-query--1' }, ctxWrite);
  assert.equal(writeRes.readOnly, false);

  // Writes disabled while awaiting approval -> aborted
  const ctxFlipOff = {
    scopes: ['db:read', 'db:write'],
    requestApproval: async () => {
      allowWritesA = false;
      return { approved: true };
    },
  };
  await assert.rejects(() => run.handler({ id: 'my-query--1' }, ctxFlipOff), /while awaiting approval/);
  allowWritesA = true;

  // Destructive DDL saved query (grantable: false)
  await save.handler(
    { id: 'drop-tmp', connection_id: 'db-a', name: 'Drop', sql: 'CREATE TABLE tmp_x (id INT)' },
    ctxWrite
  );
  await run.handler({ id: 'drop-tmp' }, ctxWrite);

  // db_saved_query_delete missing & existing
  const delMiss = await del.handler({ id: 'does-not-exist' }, ctxWrite);
  assert.equal(delMiss.deleted, false);
  const delOk = await del.handler({ id: 'my-query--1' }, ctxWrite);
  assert.equal(delOk.deleted, true);

  // db_schema_diff single DB & two-DB diff (including blocked table exclusion)
  const diff = /** @type {any} */ (tools.get('db_schema_diff'));
  const single = await diff.handler({ connection_id: 'db-a' }, ctxReadOnly);
  assert.ok(single.mermaid.includes('erDiagram'));
  assert.ok(single.tables.users);
  assert.equal(single.tables.secret_tbl, undefined);

  const compared = await diff.handler({ connection_id: 'db-a', compare_connection_id: 'db-b' }, ctxReadOnly);
  assert.ok(compared.addedTables.includes('invoices'));
  assert.ok(compared.removedTables.includes('orders'));
  const usersMod = compared.modifiedTables.find((/** @type {any} */ m) => m.table === 'users');
  assert.ok(usersMod);
  assert.deepEqual(usersMod.addedColumns, ['role']);
  assert.deepEqual(usersMod.removedColumns, ['email']);

  // db_connection_add / db_connection_delete guards + success
  const addConn = /** @type {any} */ (tools.get('db_connection_add'));
  const delConn = /** @type {any} */ (tools.get('db_connection_delete'));
  readOnly = true;
  await assert.rejects(() => addConn.handler({ id: 'c1', driver: 'sqlite' }, ctxWrite), /Read-Only/);
  await assert.rejects(() => delConn.handler({ id: 'c1' }, ctxWrite), /Read-Only/);
  readOnly = false;
  await assert.rejects(
    () => addConn.handler({ id: 'c1', driver: 'sqlite' }, { ...ctxWrite, isRemoteClient: true }),
    /loopback/
  );
  await assert.rejects(() => delConn.handler({ id: 'c1' }, { ...ctxWrite, isRemoteClient: true }), /loopback/);
  await assert.rejects(() => delConn.handler({ id: '   ' }, ctxWrite), /required/);
  const added = await addConn.handler({ id: 'c1', driver: 'sqlite', filePath: dbPathA }, ctxWrite);
  assert.equal(added.ok, true);
  const removed = await delConn.handler({ id: 'c1' }, ctxWrite);
  assert.equal(removed.deleted, true);

  // db_redis_command guard branches (no real Redis socket needed)
  const redisTool = /** @type {any} */ (tools.get('db_redis_command'));
  await assert.rejects(() => redisTool.handler({ connection_id: 'redis-1', command: 'FLUSHALL' }, ctxWrite), /blocked/);
  await assert.rejects(
    () => redisTool.handler({ connection_id: 'redis-1', command: 'NOSUCHCMD' }, ctxWrite),
    /allowlist/
  );
  await assert.rejects(
    () => redisTool.handler({ connection_id: 'redis-1', command: 'SET', args: ['k', 'v'] }, ctxReadOnly),
    /db:write/
  );
  readOnly = true;
  await assert.rejects(
    () => redisTool.handler({ connection_id: 'redis-1', command: 'SET', args: ['k', 'v'] }, ctxWrite),
    /Read-Only/
  );
  readOnly = false;
  await assert.rejects(
    () => redisTool.handler({ connection_id: 'redis-1', command: 'SET', args: ['k', 'v'] }, ctxWrite),
    /read-only/
  );

  // Export uses getMountedRootPaths
  const listConns = /** @type {any} */ (tools.get('db_list_connections'));
  const listed = await listConns.handler({}, ctxReadOnly);
  assert.ok(listed.connections.length >= 2);
});
