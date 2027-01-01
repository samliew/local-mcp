// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDbTools } from '../../src/local-db/tools.js';
import { closeSqliteHandles } from '../../src/local-db/drivers/sqlite-driver.js';
import { DbConnectionStore } from '../../src/local-db/connection-store.js';
import { createTempDir } from '../helpers/test-utils.js';

import { SettingsStore } from '../../src/shared/settings-store.js';

/** @param {string} dir */
function makeTempStore(dir) {
  const settingsStore = new SettingsStore(path.join(dir, 'settings.json'));
  return new DbConnectionStore({ settingsStore });
}

/** @param {string} rootDir */
function makeFakeMounts(rootDir, { readOnly = false } = {}) {
  return {
    async resolvePath(/** @type {{ mount: string, path: string }} */ { mount, path: relPath }) {
      const clean = String(relPath || '').replace(/^[/\\]+/, '');
      const absPath = path.resolve(rootDir, clean);
      return { absPath, relPath: clean, mount: { name: mount, readOnly } };
    },
    async verifyWithinMount(/** @type {string} */ targetPath) {
      const rel = path.relative(rootDir, targetPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('Path escapes mount');
      }
    },
  };
}

/** @param {string} filePath
 * @param {string[]} ddlStatements */
function createSqliteFixture(filePath, ddlStatements) {
  const db = new DatabaseSync(filePath);
  for (const sql of ddlStatements) db.exec(sql);
  db.close();
}

describe('local-db wave4 completeness', () => {
  it('exports RFC 4180 CSV via papaparse with quoting, nulls, and JSON objects', async (t) => {
    t.after(() => closeSqliteHandles());
    const dir = await createTempDir('lmcp-db-csv-', t);
    const dbFile = path.join(dir, 'csv.sqlite');
    createSqliteFixture(dbFile, [
      'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, note TEXT, meta TEXT);',
      `INSERT INTO items (id, name, note, meta) VALUES (1, 'Alice, "A"', 'line1\nline2', '{"k":"v"}');`,
      "INSERT INTO items (id, name, note, meta) VALUES (2, NULL, 'plain', NULL);",
    ]);

    const store = await makeTempStore(dir);
    store.upsert({
      id: 'csv-db',
      name: 'CSV DB',
      driver: 'sqlite',
      filePath: dbFile,
      enabled: true,
    });

    const tools = createDbTools({
      getStore: () => store,
      getReadOnly: () => false,
      getFolderMounts: () => /** @type {any} */ (makeFakeMounts(dir)),
      getFolderReadOnly: () => false,
    });
    const exportTool = tools.find((x) => x.name === 'db_export');
    assert.ok(exportTool);

    const res = /** @type {any} */ (
      await exportTool.handler(
        {
          connection_id: 'csv-db',
          sql: 'SELECT id, name, note, meta FROM items ORDER BY id',
          mount: 'tmp',
          path: 'out.csv',
          format: 'csv',
        },
        { scopes: ['db:read', 'db:write'], isLocalhost: true }
      )
    );
    assert.equal(res.rowCount, 2);
    assert.equal(res.format, 'csv');

    const csv = await fs.readFile(path.join(dir, 'out.csv'), 'utf8');
    assert.ok(csv.startsWith('id,name,note,meta\n'));
    assert.ok(csv.includes('"Alice, ""A"""'));
    assert.ok(csv.includes('"line1\nline2"'));
    assert.ok(csv.includes('"{""k"":""v""}"'));
    assert.ok(csv.endsWith('\n'));
    await store._settingsStore.save();
  });

  it('introspects and diffs multiple tables with db_schema_diff (p-limit)', async (t) => {
    t.after(() => closeSqliteHandles());
    const dir = await createTempDir('lmcp-db-diff-', t);
    const dbA = path.join(dir, 'a.sqlite');
    const dbB = path.join(dir, 'b.sqlite');
    createSqliteFixture(dbA, [
      'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);',
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id));',
      'CREATE TABLE legacy (id INTEGER PRIMARY KEY);',
    ]);
    createSqliteFixture(dbB, [
      'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT);',
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER);',
      'CREATE TABLE invoices (id INTEGER PRIMARY KEY, total REAL);',
    ]);

    const store = await makeTempStore(dir);
    store.upsert({ id: 'db-a', name: 'DB A', driver: 'sqlite', filePath: dbA, enabled: true });
    store.upsert({ id: 'db-b', name: 'DB B', driver: 'sqlite', filePath: dbB, enabled: true });

    const tools = createDbTools({ getStore: () => store, getReadOnly: () => false });
    const diffTool = tools.find((x) => x.name === 'db_schema_diff');
    assert.ok(diffTool);

    const single = /** @type {any} */ (
      await diffTool.handler({ connection_id: 'db-a' }, { scopes: ['db:read'], isLocalhost: true })
    );
    assert.equal(single.tableCount, 3);
    assert.ok(single.mermaid.includes('erDiagram'));

    const diff = /** @type {any} */ (
      await diffTool.handler(
        { connection_id: 'db-a', compare_connection_id: 'db-b' },
        { scopes: ['db:read'], isLocalhost: true }
      )
    );
    assert.deepEqual(diff.addedTables, ['invoices']);
    assert.deepEqual(diff.removedTables, ['legacy']);
    assert.deepEqual(diff.modifiedTables, [{ table: 'users', addedColumns: ['role'], removedColumns: [] }]);
    await store._settingsStore.save();
  });

  it('supports savedQueries CRUD and blocks mutations in read-only mode', async (t) => {
    t.after(() => closeSqliteHandles());
    const dir = await createTempDir('lmcp-db-saved-', t);
    const dbFile = path.join(dir, 'saved.sqlite');
    createSqliteFixture(dbFile, ['CREATE TABLE nums (n INTEGER);', 'INSERT INTO nums VALUES (1), (2), (3);']);

    const store = await makeTempStore(dir);
    store.upsert({ id: 'sq-db', name: 'SQ DB', driver: 'sqlite', filePath: dbFile, enabled: true });

    let readOnly = false;
    const tools = createDbTools({ getStore: () => store, getReadOnly: () => readOnly });
    const byName = (/** @type {string} */ n) => {
      const found = tools.find((x) => x.name === n);
      assert.ok(found, `missing tool ${n}`);
      return found;
    };
    const ctx = { scopes: ['db:read', 'db:write'], isLocalhost: true };

    await byName('db_saved_query_save').handler(
      { id: 'count_nums', name: 'Count nums', connection_id: 'sq-db', sql: 'SELECT COUNT(*) AS cnt FROM nums' },
      ctx
    );
    const listed = /** @type {any} */ (await byName('db_saved_query_list').handler({ connection_id: 'sq-db' }, ctx));
    assert.equal(listed.queries.length, 1);
    assert.equal(listed.queries[0].id, 'count_nums');

    readOnly = true;
    await assert.rejects(
      () => byName('db_saved_query_save').handler({ id: 'x', name: 'X', connection_id: 'sq-db', sql: 'SELECT 1' }, ctx),
      /Read-Only/
    );
    await assert.rejects(() => byName('db_saved_query_delete').handler({ id: 'count_nums' }, ctx), /Read-Only/);

    const ran = /** @type {any} */ (
      await byName('db_saved_query_run').handler({ id: 'count_nums', connection_id: 'sq-db' }, ctx)
    );
    assert.equal(ran.rows[0].cnt, 3);

    readOnly = false;
    const del = /** @type {any} */ (await byName('db_saved_query_delete').handler({ id: 'count_nums' }, ctx));
    assert.equal(del.deleted, true);
    await store._settingsStore.save();
  });

  it('exports tsv, jsonl, and neutralises formula injection when escapeFormulas is enabled', async (t) => {
    t.after(() => closeSqliteHandles());
    const dir = await createTempDir('lmcp-db-exp2-', t);
    const dbFile = path.join(dir, 'exp2.sqlite');
    createSqliteFixture(dbFile, [
      'CREATE TABLE rows_t (id INTEGER PRIMARY KEY, val TEXT);',
      `INSERT INTO rows_t (id, val) VALUES (1, '=SUM(A1:A2)');`,
      `INSERT INTO rows_t (id, val) VALUES (2, '+cmd');`,
    ]);
    const store = await makeTempStore(dir);
    store.upsert({ id: 'exp2-db', name: 'Exp2', driver: 'sqlite', filePath: dbFile, enabled: true });
    const tools = createDbTools({
      getStore: () => store,
      getReadOnly: () => false,
      getFolderMounts: () => /** @type {any} */ (makeFakeMounts(dir)),
      getFolderReadOnly: () => false,
    });
    const exportTool = tools.find((x) => x.name === 'db_export');
    assert.ok(exportTool);
    const ctx = { scopes: ['db:read', 'db:write'], isLocalhost: true };

    await exportTool.handler(
      {
        connection_id: 'exp2-db',
        sql: 'SELECT id, val FROM rows_t ORDER BY id',
        mount: 'tmp',
        path: 'out.tsv',
        format: 'tsv',
      },
      ctx
    );
    const tsv = await fs.readFile(path.join(dir, 'out.tsv'), 'utf8');
    assert.ok(tsv.includes("1\t'=SUM(A1:A2)"));
    assert.ok(tsv.includes("2\t'+cmd"));

    await exportTool.handler(
      {
        connection_id: 'exp2-db',
        sql: 'SELECT id, val FROM rows_t ORDER BY id',
        mount: 'tmp',
        path: 'out.jsonl',
        format: 'jsonl',
      },
      ctx
    );
    const jsonlLines = (await fs.readFile(path.join(dir, 'out.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(jsonlLines.length, 2);
    assert.deepEqual(JSON.parse(jsonlLines[0]), { id: 1, val: '=SUM(A1:A2)' });
    await store._settingsStore.save();
  });

  it('persists savedQueries via savedQueryStore and enforces fail-closed scopes with wildcard support on write run', async (t) => {
    t.after(() => closeSqliteHandles());
    const dir = await createTempDir('lmcp-db-sq-sec-', t);
    const dbFile = path.join(dir, 'sqsec.sqlite');
    createSqliteFixture(dbFile, ['CREATE TABLE t (id INTEGER PRIMARY KEY);']);
    const store = await makeTempStore(dir);
    store.upsert({ id: 'w-db', name: 'W DB', driver: 'sqlite', filePath: dbFile, enabled: true, allowWrites: true });
    /** @type {any[]} */
    let persisted = [];
    const savedQueryStore = {
      load: () => persisted,
      save: async (/** @type {any[]} */ q) => {
        persisted = q;
      },
    };
    const tools = createDbTools({ getStore: () => store, getReadOnly: () => false, savedQueryStore });
    const byName = (/** @type {string} */ n) => /** @type {any} */ (tools.find((x) => x.name === n));
    await byName('db_saved_query_save').handler(
      { id: 'ins_row', name: 'Insert', connection_id: 'w-db', sql: 'INSERT INTO t (id) VALUES (1)' },
      { isLocalhost: true, scopes: ['db:write'] }
    );
    assert.equal(persisted.length, 1);

    // Missing scopes must fail closed for write saved query
    await assert.rejects(
      () =>
        byName('db_saved_query_run').handler(
          { id: 'ins_row' },
          { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
        ),
      /db:write/
    );

    // Wildcard '*' scope must be accepted
    const ok = await byName('db_saved_query_run').handler(
      { id: 'ins_row' },
      { isLocalhost: true, scopes: ['*'], requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(ok.ok, true);
    await store._settingsStore.save();
  });
});
