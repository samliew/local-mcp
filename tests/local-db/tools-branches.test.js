// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { createDbTools } from '../../src/local-db/tools.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';

describe('local-db tools branch coverage', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let dbPath;

  before(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-db-br-')));
    dbPath = path.join(tmpDir, 'sample.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT,
        note TEXT
      );
      INSERT INTO items (title, note) VALUES
        ('plain', NULL),
        ('has,comma', 'has "quotes"\nand newline');
    `);
    seed.close();
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * Builds a mock DbConnectionStore + tool map for exercising every branch of `createDbTools`.
   *
   * @param {object} [opts]
   * @param {boolean} [opts.readOnly]
   * @param {boolean} [opts.folderReadOnly]
   * @param {boolean} [opts.withMounts]
   * @param {boolean} [opts.mountReadOnly]
   */
  function makeHarness(opts = {}) {
    let readOnly = opts.readOnly ?? false;
    const folderReadOnly = opts.folderReadOnly ?? false;
    /** @type {Record<string, any>} */
    const conns = {
      main: {
        id: 'main',
        name: 'Main SQLite',
        driver: 'sqlite',
        filePath: dbPath,
        enabled: true,
        allowWrites: true,
        maxRows: 100,
        blockedTables: [],
        redactedColumns: [],
      },
      ro: {
        id: 'ro',
        name: 'RO SQLite',
        driver: 'sqlite',
        filePath: dbPath,
        enabled: true,
        allowWrites: false,
        maxRows: 100,
        blockedTables: [],
        redactedColumns: [],
      },
      disabled: {
        id: 'disabled',
        name: 'Disabled',
        driver: 'sqlite',
        filePath: dbPath,
        enabled: false,
        allowWrites: false,
        maxRows: 100,
        blockedTables: [],
        redactedColumns: [],
      },
      broken: {
        id: 'broken',
        name: 'Broken',
        driver: 'sqlite',
        filePath: path.join(tmpDir, 'nonexistent-dir', 'supersecret123', 'bad.db'),
        enabled: true,
        allowWrites: false,
        maxRows: 100,
        blockedTables: [],
        redactedColumns: [],
      },
    };
    /** @type {string[]} */
    const metrics = [];
    /** @type {Array<{ id: string, ok: boolean, err: string | null }>} */
    const testResults = [];
    const store = /** @type {any} */ ({
      listPublic: () => Object.values(conns),
      getFull: (/** @type {string} */ id) => conns[id] || null,
      recordTestResult: (/** @type {string} */ id, /** @type {boolean} */ ok, /** @type {string | null} */ err) => {
        testResults.push({ id, ok, err });
      },
      recordUse: () => {},
      getAllSecretValues: () => ['supersecret123'],
    });
    const mounts =
      opts.withMounts === false
        ? null
        : new MountManager([
            { name: 'out', rootPath: tmpDir, readOnly: opts.mountReadOnly ?? false, addedAt: new Date().toISOString() },
          ]);
    const tools = createDbTools({
      getStore: () => store,
      getReadOnly: () => readOnly,
      getFolderMounts: () => mounts,
      getFolderReadOnly: () => folderReadOnly,
      onMetric: (k) => metrics.push(k),
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    return {
      byName,
      conns,
      metrics,
      testResults,
      setReadOnly: (/** @type {boolean} */ v) => {
        readOnly = v;
      },
    };
  }

  it('covers requireEnabledConnection errors, db_test_connection failure secret redaction, and read tool options', async () => {
    const { byName, testResults } = makeHarness();

    const listRes = await /** @type {any} */ (byName.get('db_list_connections')).handler({}, {});
    assert.equal(listRes.count, 4);

    // Missing and disabled connection errors
    await assert.rejects(
      () => /** @type {any} */ (byName.get('db_list_schemas')).handler({ connectionId: 'nope' }, {}),
      /not found/i
    );
    await assert.rejects(
      () => /** @type {any} */ (byName.get('db_list_schemas')).handler({ connectionId: 'disabled' }, {}),
      /currently disabled/i
    );

    // Test connection failure with secret redaction
    await assert.rejects(
      () => /** @type {any} */ (byName.get('db_test_connection')).handler({ connectionId: 'broken' }, {}),
      /Connection test failed for "broken"/i
    );
    const failRec = testResults.find((r) => r.id === 'broken');
    assert.equal(failRec?.ok, false);
    assert.equal(failRec?.err?.includes('supersecret123'), false);

    // Describe table with explicit schema, query with params & maxRows, explain with params
    const desc = await /** @type {any} */ (byName.get('db_describe_table')).handler(
      { connectionId: 'main', table: 'items', schema: 'main' },
      {}
    );
    assert.ok(desc.columns.length >= 3);

    const q = await /** @type {any} */ (byName.get('db_query')).handler(
      { connectionId: 'main', sql: 'SELECT id, title FROM items WHERE title = ?', params: ['plain'], maxRows: 5 },
      {}
    );
    assert.equal(q.rowCount, 1);

    const exp = await /** @type {any} */ (byName.get('db_explain')).handler(
      { connectionId: 'main', sql: 'SELECT * FROM items WHERE id = ?', params: [1] },
      {}
    );
    assert.ok(exp.plan);
  });

  it('covers db_execute guards, approval denial, destructive DDL, TOCTOU drift, and success', async () => {
    const { byName, conns, setReadOnly } = makeHarness();
    const execTool = /** @type {any} */ (byName.get('db_execute'));

    // Global Read-Only
    setReadOnly(true);
    await assert.rejects(() => execTool.handler({ connectionId: 'main', sql: 'DELETE FROM items' }, {}), /Read-Only/i);
    setReadOnly(false);

    // Connection read-only
    await assert.rejects(() => execTool.handler({ connectionId: 'ro', sql: 'DELETE FROM items' }, {}), /read-only/i);

    // Multi-statement
    await assert.rejects(
      () => execTool.handler({ connectionId: 'main', sql: 'DELETE FROM items; DROP TABLE items;' }, {}),
      /Multi-statement/i
    );

    // Empty/comment-only SQL
    await assert.rejects(() => execTool.handler({ connectionId: 'main', sql: '-- just comment' }, {}), /empty/i);

    // Missing approval queue
    await assert.rejects(
      () => execTool.handler({ connectionId: 'main', sql: "INSERT INTO items (title) VALUES ('x')" }, {}),
      /approval queue is unavailable/i
    );

    // Operator denied with reason & without reason
    await assert.rejects(
      () =>
        execTool.handler(
          { connectionId: 'main', sql: 'DROP TABLE items' },
          { requestApproval: async () => ({ approved: false, reason: 'too risky' }) }
        ),
      /too risky/
    );
    await assert.rejects(
      () =>
        execTool.handler(
          { connectionId: 'main', sql: "INSERT INTO items (title) VALUES ('x')" },
          { requestApproval: async () => ({ approved: false }) }
        ),
      /Operator denied db_execute$/
    );

    // TOCTOU: Read-Only flips true during approval
    await assert.rejects(
      () =>
        execTool.handler(
          { connectionId: 'main', sql: "INSERT INTO items (title) VALUES ('x')" },
          {
            requestApproval: async () => {
              setReadOnly(true);
              return { approved: true };
            },
          }
        ),
      /switched to Read-Only/i
    );
    setReadOnly(false);

    // TOCTOU: connection allowWrites flips false during approval
    await assert.rejects(
      () =>
        execTool.handler(
          { connectionId: 'main', sql: "INSERT INTO items (title) VALUES ('x')" },
          {
            requestApproval: async () => {
              conns.main.allowWrites = false;
              return { approved: true };
            },
          }
        ),
      /Writes were disabled/i
    );
    conns.main.allowWrites = true;

    // Approved write succeeds with params
    const res = await execTool.handler(
      { connectionId: 'main', sql: 'INSERT INTO items (title, note) VALUES (?, ?)', params: ['added', 'ok'] },
      { requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(res.connectionId, 'main');
  });

  it('covers db_export guards, CSV RFC-4180 escaping, overwrite check, and JSON export', async () => {
    const hReadOnly = makeHarness({ folderReadOnly: true });
    await assert.rejects(
      () =>
        /** @type {any} */ (hReadOnly.byName.get('db_export')).handler(
          { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'a.csv' },
          {}
        ),
      /Read-Only/i
    );

    const hNoMounts = makeHarness({ withMounts: false });
    await assert.rejects(
      () =>
        /** @type {any} */ (hNoMounts.byName.get('db_export')).handler(
          { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'a.csv' },
          {}
        ),
      /mounts are unavailable/i
    );

    const hRoMount = makeHarness({ mountReadOnly: true });
    await assert.rejects(
      () =>
        /** @type {any} */ (hRoMount.byName.get('db_export')).handler(
          { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'a.csv' },
          {}
        ),
      /is read-only/i
    );

    const { byName } = makeHarness();
    const exportTool = /** @type {any} */ (byName.get('db_export'));

    // Non-read-only SQL rejected
    await assert.rejects(
      () => exportTool.handler({ connectionId: 'main', sql: 'DELETE FROM items', mount: 'out', path: 'a.csv' }, {}),
      /SELECT|read-only/i
    );

    // SecretGuard blocked path
    await assert.rejects(
      () => exportTool.handler({ connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: '.env' }, {}),
      /SecretGuard/i
    );

    // Existing file without overwrite rejected
    await writeFile(path.join(tmpDir, 'exists.csv'), 'old', 'utf8');
    await assert.rejects(
      () =>
        exportTool.handler({ connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'exists.csv' }, {}),
      /already exists/i
    );

    // CSV export with null, commas, quotes, newlines and overwrite: true
    const csvRes = await exportTool.handler(
      {
        connectionId: 'main',
        sql: 'SELECT id, title, note FROM items ORDER BY id',
        mount: 'out',
        path: 'exists.csv',
        format: 'csv',
        maxRows: 10,
        overwrite: true,
      },
      {}
    );
    assert.equal(csvRes.format, 'csv');
    const csvBody = await readFile(path.join(tmpDir, 'exists.csv'), 'utf8');
    assert.match(csvBody, /"has,comma"/);
    assert.match(csvBody, /""quotes""/);

    // JSON export with params
    const jsonRes = await exportTool.handler(
      {
        connectionId: 'main',
        sql: 'SELECT id, title FROM items WHERE title = ?',
        params: ['plain'],
        mount: 'out',
        path: 'sub/report.json',
        format: 'json',
      },
      {}
    );
    assert.equal(jsonRes.format, 'json');
    assert.equal(jsonRes.rowCount, 1);
  });
});
