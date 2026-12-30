// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDbTools } from '../../src/local-db/tools.js';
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
          connectionId: 'csv-db',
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
      await diffTool.handler({ connectionId: 'db-a' }, { scopes: ['db:read'], isLocalhost: true })
    );
    assert.equal(single.tableCount, 3);
    assert.ok(single.mermaid.includes('erDiagram'));

    const diff = /** @type {any} */ (
      await diffTool.handler(
        { connectionId: 'db-a', compareConnectionId: 'db-b' },
        { scopes: ['db:read'], isLocalhost: true }
      )
    );
    assert.deepEqual(diff.addedTables, ['invoices']);
    assert.deepEqual(diff.removedTables, ['legacy']);
    assert.deepEqual(diff.modifiedTables, [{ table: 'users', addedColumns: ['role'], removedColumns: [] }]);
    await store._settingsStore.save();
  });

  it('supports savedQueries CRUD and blocks mutations in read-only mode', async (t) => {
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
      { id: 'count_nums', name: 'Count nums', connectionId: 'sq-db', sql: 'SELECT COUNT(*) AS cnt FROM nums' },
      ctx
    );
    const listed = /** @type {any} */ (await byName('db_saved_query_list').handler({ connectionId: 'sq-db' }, ctx));
    assert.equal(listed.queries.length, 1);
    assert.equal(listed.queries[0].id, 'count_nums');

    readOnly = true;
    await assert.rejects(
      () => byName('db_saved_query_save').handler({ id: 'x', name: 'X', connectionId: 'sq-db', sql: 'SELECT 1' }, ctx),
      /Read-Only/
    );
    await assert.rejects(() => byName('db_saved_query_delete').handler({ id: 'count_nums' }, ctx), /Read-Only/);

    const ran = /** @type {any} */ (
      await byName('db_saved_query_run').handler({ id: 'count_nums', connectionId: 'sq-db' }, ctx)
    );
    assert.equal(ran.rows[0].cnt, 3);

    readOnly = false;
    const del = /** @type {any} */ (await byName('db_saved_query_delete').handler({ id: 'count_nums' }, ctx));
    assert.equal(del.deleted, true);
    await store._settingsStore.save();
  });
});
