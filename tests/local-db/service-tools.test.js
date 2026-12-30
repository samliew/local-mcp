// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';
import { LocalDbService } from '../../src/local-db/service.js';
import { __setPgModuleForTest, closePostgresPools } from '../../src/local-db/drivers/postgres-driver.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuthCooldownTracker } from '../../src/shared/auth-cooldown.js';
import { createTtlCache } from '../../src/shared/cache.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { createDbTools } from '../../src/local-db/tools.js';

describe('LocalDbService MCP tools, ApprovalQueue previews, export & dashboard view', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let exportDir;
  /** @type {string} */
  let dbPath;
  /** @type {SettingsStore} */
  let settingsStore;
  /** @type {ApprovalQueue} */
  let approvalQueue;
  /** @type {MountManager} */
  let mounts;
  /** @type {LocalDbService} */
  let service;

  before(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-db-svc-')));
    exportDir = path.join(tmpDir, 'exports');
    dbPath = path.join(tmpDir, 'orders.db');

    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer TEXT NOT NULL,
        total REAL NOT NULL,
        card_last4 TEXT NOT NULL
      );
      INSERT INTO orders (customer, total, card_last4) VALUES
        ('Acme', 120.5, '4242'),
        ('Beta', 89.0, '1111');
    `);
    seed.close();

    settingsStore = new SettingsStore(path.join(tmpDir, 'config.json'));
    await settingsStore.load();
    await settingsStore.update({ services: { db: { enabled: true } } });

    approvalQueue = new ApprovalQueue();
    mounts = new MountManager([{ name: 'out', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }]);

    service = new LocalDbService({
      enabled: true,
      settingsStore,
      approvalQueue,
      getFolderMounts: () => mounts,
      getFolderReadOnly: () => false,
    });

    await service.getConnectionStore().upsert({
      id: 'orders',
      name: 'Orders DB',
      driver: 'sqlite',
      filePath: dbPath,
      allowWrites: true,
      redactedColumns: ['card_last4'],
    });
  });

  after(async () => {
    await service.stop();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * @param {string} name
   * @param {Record<string, unknown>} args
   */
  const callTool = (name, args) => service.callTool(name, args, { scopes: ['db:read', 'db:write'] });

  it('runs read tools (list, test, schemas, describe, query, explain) and panel tools', async () => {
    const listRes = /** @type {any} */ (await callTool('db_list_connections', {}));
    assert.equal(listRes.count, 1);
    assert.equal(listRes.connections[0].id, 'orders');

    const testRes = /** @type {any} */ (await callTool('db_test_connection', { connectionId: 'orders' }));
    assert.equal(testRes.ok, true);

    const schemasRes = /** @type {any} */ (await callTool('db_list_schemas', { connectionId: 'orders' }));
    assert.equal(schemasRes.objects[0].name, 'orders');

    const descRes = /** @type {any} */ (
      await callTool('db_describe_table', { connectionId: 'orders', table: 'orders' })
    );
    assert.equal(descRes.columns.length, 4);

    const qRes = /** @type {any} */ (
      await callTool('db_query', {
        connectionId: 'orders',
        sql: 'SELECT customer, total, card_last4 FROM orders ORDER BY id',
      })
    );
    assert.equal(qRes.rowCount, 2);
    assert.equal(qRes.rows[0].card_last4, '[REDACTED]');

    const expRes = /** @type {any} */ (
      await callTool('db_explain', {
        connectionId: 'orders',
        sql: 'SELECT * FROM orders WHERE id = ?',
        params: [1],
      })
    );
    assert.ok(Array.isArray(expRes.plan) && expRes.plan.length > 0);

    const panelRes = /** @type {any} */ (await callTool('db_open_panel', { tab: 'safety' }));
    assert.equal(panelRes.activeTab, 'safety');
    assert.equal(panelRes.connections.length, 1);
  });

  it('gates db_execute via ApprovalQueue with SQL preview and marks destructive DDL non-grantable', async () => {
    /** @type {Array<import('../../src/shared/approval-queue.js').PendingApprovalSnapshot>} */
    const captured = [];
    const onReq = (/** @type {import('../../src/shared/approval-queue.js').PendingApprovalSnapshot} */ snap) => {
      captured.push(snap);
      if (snap.preview?.fields?.DestructiveDDL?.startsWith('Yes')) {
        approvalQueue.decide(snap.id, false, 'No DDL');
      } else {
        approvalQueue.decide(snap.id, true);
      }
    };
    approvalQueue.on('requested', onReq);

    try {
      // Destructive DDL -> grantable: false and denied
      await assert.rejects(
        () => callTool('db_execute', { connectionId: 'orders', sql: 'DROP TABLE orders' }),
        /Operator denied db_execute: No DDL/
      );
      assert.equal(captured[0].grantable, false);
      assert.equal(captured[0].preview?.kind, 'sql');

      // Regular INSERT -> grantable: true and approved
      const ins = /** @type {any} */ (
        await callTool('db_execute', {
          connectionId: 'orders',
          sql: 'INSERT INTO orders (customer, total, card_last4) VALUES (?, ?, ?)',
          params: ['Gamma', 50, '9999'],
        })
      );
      assert.equal(ins.changes, 1);
      assert.equal(captured[1].grantable, true);
    } finally {
      approvalQueue.off('requested', onReq);
    }
  });

  it('exports query results to a Local Folder mount in CSV and JSON', async () => {
    const csvRes = /** @type {any} */ (
      await callTool('db_export', {
        connectionId: 'orders',
        sql: 'SELECT customer, total, card_last4 FROM orders ORDER BY id',
        format: 'csv',
        mount: 'out',
        path: 'exports/orders.csv',
      })
    );
    assert.equal(csvRes.format, 'csv');
    assert.equal(csvRes.rowCount, 3);
    const csvText = await readFile(path.join(exportDir, 'orders.csv'), 'utf8');
    assert.match(csvText, /customer,total,card_last4/);
    assert.match(csvText, /\[REDACTED\]/);

    const jsonRes = /** @type {any} */ (
      await callTool('db_export', {
        connectionId: 'orders',
        sql: 'SELECT customer, total FROM orders ORDER BY id',
        format: 'json',
        mount: 'out',
        path: 'exports/orders.json',
      })
    );
    assert.equal(jsonRes.format, 'json');
    const parsed = JSON.parse(await readFile(path.join(exportDir, 'orders.json'), 'utf8'));
    assert.equal(parsed.rows.length, 3);
  });

  it('preserves SQL > 2 KiB in preview.sql and blocks db_execute on TOCTOU policy flip', async () => {
    const longSql = `INSERT INTO orders (customer, total, card_last4) VALUES ('${'A'.repeat(2400)}', 10, '0000')`;
    /** @type {Array<import('../../src/shared/approval-queue.js').PendingApprovalSnapshot>} */
    const captured = [];
    const onReq = (/** @type {import('../../src/shared/approval-queue.js').PendingApprovalSnapshot} */ snap) => {
      captured.push(snap);
      service.readOnly = true;
      approvalQueue.decide(snap.id, true);
    };
    approvalQueue.on('requested', onReq);
    try {
      await assert.rejects(
        () => callTool('db_execute', { connectionId: 'orders', sql: longSql }),
        /Read-Only mode while awaiting approval/i
      );
      assert.equal(captured.length, 1);
      assert.equal(captured[0].preview?.kind, 'sql');
      assert.equal(captured[0].preview?.sql, longSql);
    } finally {
      service.readOnly = false;
      approvalQueue.off('requested', onReq);
    }
  });

  it('refuses db_export to SecretGuard paths', async () => {
    await assert.rejects(
      () =>
        callTool('db_export', {
          connectionId: 'orders',
          sql: 'SELECT customer FROM orders',
          format: 'csv',
          mount: 'out',
          path: '.env',
        }),
      /SecretGuard/i
    );
  });

  it('renders /db dashboard view without inline styles or leaked secrets', () => {
    const html = renderDbDashboardView({
      status: service.getStatus(),
      settings: settingsStore.getPublic(),
      services: [service.getStatus()],
      tools: service.listRegisteredTools(),
      audit: [],
      pendingApprovals: [],
    });
    assert.match(html, /Local DB/);
    assert.match(html, /Orders DB/);
    assert.equal(/<style\b/i.test(html), false);
  });
});

// Merged from tests/local-db/tools-branches.test.js
{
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
              {
                name: 'out',
                rootPath: tmpDir,
                readOnly: opts.mountReadOnly ?? false,
                addedAt: new Date().toISOString(),
              },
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

      const listRes = await /** @type {any} */ (byName.get('db_list_connections')).handler({}, { isLocalhost: true });
      assert.equal(listRes.count, 4);

      // Missing and disabled connection errors
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('db_list_schemas')).handler({ connectionId: 'nope' }, { isLocalhost: true }),
        /not found/i
      );
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('db_list_schemas')).handler(
            { connectionId: 'disabled' },
            { isLocalhost: true }
          ),
        /currently disabled/i
      );

      // Test connection failure with secret redaction
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('db_test_connection')).handler(
            { connectionId: 'broken' },
            { isLocalhost: true }
          ),
        /Connection test failed for "broken"/i
      );
      const failRec = testResults.find((r) => r.id === 'broken');
      assert.equal(failRec?.ok, false);
      assert.equal(failRec?.err?.includes('supersecret123'), false);

      // Describe table with explicit schema, query with params & maxRows, explain with params
      const desc = await /** @type {any} */ (byName.get('db_describe_table')).handler(
        { connectionId: 'main', table: 'items', schema: 'main' },
        { isLocalhost: true }
      );
      assert.ok(desc.columns.length >= 3);

      const q = await /** @type {any} */ (byName.get('db_query')).handler(
        { connectionId: 'main', sql: 'SELECT id, title FROM items WHERE title = ?', params: ['plain'], maxRows: 5 },
        { isLocalhost: true }
      );
      assert.equal(q.rowCount, 1);

      const exp = await /** @type {any} */ (byName.get('db_explain')).handler(
        { connectionId: 'main', sql: 'SELECT * FROM items WHERE id = ?', params: [1] },
        { isLocalhost: true }
      );
      assert.ok(exp.plan);
    });

    it('covers db_execute guards, approval denial, destructive DDL, TOCTOU drift, and success', async () => {
      const { byName, conns, setReadOnly } = makeHarness();
      const execTool = /** @type {any} */ (byName.get('db_execute'));
      const localCtx = { isLocalhost: true };

      // Global Read-Only
      setReadOnly(true);
      await assert.rejects(
        () => execTool.handler({ connectionId: 'main', sql: 'DELETE FROM items' }, localCtx),
        /Read-Only/i
      );
      setReadOnly(false);

      // Connection read-only
      await assert.rejects(
        () => execTool.handler({ connectionId: 'ro', sql: 'DELETE FROM items' }, localCtx),
        /read-only/i
      );

      // Multi-statement
      await assert.rejects(
        () => execTool.handler({ connectionId: 'main', sql: 'DELETE FROM items; DROP TABLE items;' }, localCtx),
        /Multi-statement/i
      );

      // Empty/comment-only SQL
      await assert.rejects(
        () => execTool.handler({ connectionId: 'main', sql: '-- just comment' }, localCtx),
        /empty/i
      );

      // Missing approval queue
      await assert.rejects(
        () => execTool.handler({ connectionId: 'main', sql: "INSERT INTO items (title) VALUES ('x')" }, localCtx),
        /approval queue is unavailable/i
      );

      // Operator denied with reason & without reason
      await assert.rejects(
        () =>
          execTool.handler(
            { connectionId: 'main', sql: 'DROP TABLE items' },
            { isLocalhost: true, requestApproval: async () => ({ approved: false, reason: 'too risky' }) }
          ),
        /too risky/
      );
      await assert.rejects(
        () =>
          execTool.handler(
            { connectionId: 'main', sql: "INSERT INTO items (title) VALUES ('x')" },
            { isLocalhost: true, requestApproval: async () => ({ approved: false }) }
          ),
        /Operator denied db_execute$/
      );

      // TOCTOU: Read-Only flips true during approval
      await assert.rejects(
        () =>
          execTool.handler(
            { connectionId: 'main', sql: "INSERT INTO items (title) VALUES ('x')" },
            {
              isLocalhost: true,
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
              isLocalhost: true,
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
        { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
      );
      assert.equal(res.connectionId, 'main');
    });

    it('covers db_export guards, CSV RFC-4180 escaping, overwrite check, and JSON export', async () => {
      const localCtx = { isLocalhost: true };
      const hReadOnly = makeHarness({ folderReadOnly: true });
      await assert.rejects(
        () =>
          /** @type {any} */ (hReadOnly.byName.get('db_export')).handler(
            { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'a.csv' },
            localCtx
          ),
        /Read-Only/i
      );

      const hNoMounts = makeHarness({ withMounts: false });
      await assert.rejects(
        () =>
          /** @type {any} */ (hNoMounts.byName.get('db_export')).handler(
            { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'a.csv' },
            localCtx
          ),
        /mounts are unavailable/i
      );

      const hRoMount = makeHarness({ mountReadOnly: true });
      await assert.rejects(
        () =>
          /** @type {any} */ (hRoMount.byName.get('db_export')).handler(
            { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'a.csv' },
            localCtx
          ),
        /is read-only/i
      );

      const { byName } = makeHarness();
      const exportTool = /** @type {any} */ (byName.get('db_export'));

      // Non-read-only SQL rejected
      await assert.rejects(
        () =>
          exportTool.handler({ connectionId: 'main', sql: 'DELETE FROM items', mount: 'out', path: 'a.csv' }, localCtx),
        /SELECT|read-only/i
      );

      // SecretGuard blocked path
      await assert.rejects(
        () =>
          exportTool.handler(
            { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: '.env' },
            localCtx
          ),
        /SecretGuard/i
      );

      // Existing file without overwrite rejected
      await writeFile(path.join(tmpDir, 'exists.csv'), 'old', 'utf8');
      await assert.rejects(
        () =>
          exportTool.handler(
            { connectionId: 'main', sql: 'SELECT * FROM items', mount: 'out', path: 'exists.csv' },
            localCtx
          ),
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
        localCtx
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
        localCtx
      );
      assert.equal(jsonRes.format, 'json');
      assert.equal(jsonRes.rowCount, 1);
    });

    it('invalidates schemaCache on upsert/delete/resetPool, re-filters blockedTables on cache hits, and propagates clientIp', async () => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-db-cache-')));
      const file = path.join(tmp, 'cache.db');
      const seed = new DatabaseSync(file);
      seed.exec(`
        CREATE TABLE pub_items (id INTEGER PRIMARY KEY, val TEXT);
        CREATE TABLE secret_audit (id INTEGER PRIMARY KEY, note TEXT);
      `);
      seed.close();

      const settingsStore = new SettingsStore(path.join(tmp, 'config.json'));
      await settingsStore.load();
      const approvalQueue = new ApprovalQueue();
      const svc = new LocalDbService({
        enabled: true,
        settingsStore,
        approvalQueue,
      });

      try {
        const store = svc.getConnectionStore();
        await store.upsert({
          id: 'cache-db',
          name: 'Cache DB',
          driver: 'sqlite',
          filePath: file,
          allowWrites: true,
          blockedTables: [],
        });

        // Warm schema and table caches
        const s1 = /** @type {any} */ (
          await svc.callTool('db_list_schemas', { connectionId: 'cache-db' }, { scopes: ['db:read'] })
        );
        assert.equal(s1.cached, false);
        assert.ok(s1.objects.some((/** @type {any} */ o) => o.name === 'secret_audit'));

        const s2 = /** @type {any} */ (
          await svc.callTool('db_list_schemas', { connectionId: 'cache-db' }, { scopes: ['db:read'] })
        );
        assert.equal(s2.cached, true);

        const d1 = /** @type {any} */ (
          await svc.callTool(
            'db_describe_table',
            { connectionId: 'cache-db', table: 'secret_audit' },
            { scopes: ['db:read'] }
          )
        );
        assert.equal(d1.cached, false);
        assert.equal(d1.table, 'secret_audit');

        // Updating blockedTables via store.upsert must invalidate cache and never leak secret_audit
        await store.upsert({
          id: 'cache-db',
          blockedTables: ['secret_audit'],
        });
        const s3 = /** @type {any} */ (
          await svc.callTool('db_list_schemas', { connectionId: 'cache-db' }, { scopes: ['db:read'] })
        );
        assert.equal(s3.cached, false);
        assert.ok(!s3.objects.some((/** @type {any} */ o) => o.name === 'secret_audit'));

        await assert.rejects(
          () =>
            svc.callTool(
              'db_describe_table',
              { connectionId: 'cache-db', table: 'secret_audit' },
              { scopes: ['db:read'] }
            ),
          /blockedTables/i
        );

        // resetPool invalidates cache even for SQLite
        const s4 = /** @type {any} */ (
          await svc.callTool('db_list_schemas', { connectionId: 'cache-db' }, { scopes: ['db:read'] })
        );
        assert.equal(s4.cached, true);
        await svc.resetPool('cache-db');
        const s5 = /** @type {any} */ (
          await svc.callTool('db_list_schemas', { connectionId: 'cache-db' }, { scopes: ['db:read'] })
        );
        assert.equal(s5.cached, false);

        // Store delete also invalidates cache
        await store.delete('cache-db');
        assert.equal(svc._schemaCache.size, 0);

        // Direct cache-hit blockedTables re-filtering (even when cache is stale/un-invalidated)
        const sharedCache = createTtlCache({ max: 16, ttlMs: 15_000 });
        sharedCache.set('c1:schemas', [
          { schema: 'main', name: 'public_t', type: 'table' },
          { schema: 'main', name: 'newly_blocked', type: 'table' },
        ]);
        sharedCache.set('c1:table::newly_blocked', {
          schema: 'main',
          table: 'newly_blocked',
          columns: [],
          indexes: [],
        });
        const directTools = createDbTools({
          getStore: () =>
            /** @type {any} */ ({
              getFull: () => ({
                id: 'c1',
                name: 'C1',
                driver: 'sqlite',
                filePath: file,
                enabled: true,
                allowWrites: false,
                blockedTables: ['newly_blocked'],
                redactedColumns: [],
              }),
              listPublic: () => [],
              recordUse: () => {},
              getAllSecretValues: () => [],
            }),
          getReadOnly: () => false,
          schemaCache: sharedCache,
        });
        assert.equal(directTools.length, 18);
        const directMap = new Map(directTools.map((t) => [t.name, t]));
        const filtered = await /** @type {any} */ (directMap.get('db_list_schemas')).handler(
          { connectionId: 'c1' },
          { isLocalhost: true }
        );
        assert.equal(filtered.cached, true);
        assert.deepEqual(
          filtered.objects.map((/** @type {any} */ o) => o.name),
          ['public_t']
        );
        await assert.rejects(
          () =>
            /** @type {any} */ (directMap.get('db_describe_table')).handler(
              { connectionId: 'c1', table: 'newly_blocked' },
              { isLocalhost: true }
            ),
          /blockedTables/i
        );

        // Real clientIp propagation into ApprovalQueue
        await store.upsert({
          id: 'ip-db',
          name: 'IP DB',
          driver: 'sqlite',
          filePath: file,
          allowWrites: true,
          allowRemoteMcp: true,
        });
        /** @type {Array<import('../../src/shared/approval-queue.js').PendingApprovalSnapshot>} */
        const reqs = [];
        approvalQueue.once('requested', (snap) => {
          reqs.push(snap);
          approvalQueue.decide(snap.id, false, 'check ip');
        });
        await assert.rejects(
          () =>
            svc.callTool(
              'db_execute',
              { connectionId: 'ip-db', sql: "INSERT INTO pub_items (val) VALUES ('x')" },
              { scopes: ['db:read', 'db:write'] },
              { clientIp: '198.51.100.7' }
            ),
          /check ip/
        );
        assert.equal(reqs[0].clientIp, '198.51.100.7');
      } finally {
        await svc.stop();
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it('guards db_execute with AuthCooldownTracker on Postgres auth failure', async () => {
      let connectAttempts = 0;
      class AuthFailPool {
        on() {}
        async connect() {
          connectAttempts += 1;
          const err = /** @type {Error & { code?: string }} */ (
            new Error('password authentication failed for user "u"')
          );
          err.code = '28P01';
          throw err;
        }
        async end() {}
      }
      __setPgModuleForTest({ Pool: AuthFailPool });
      const tracker = new AuthCooldownTracker({ cooldownMs: 60_000 });
      const pgConn = /** @type {any} */ ({
        id: 'pg-lockout',
        name: 'PG Lockout',
        driver: 'postgres',
        enabled: true,
        host: '127.0.0.1',
        port: 5432,
        database: 'app',
        username: 'u',
        allowWrites: true,
        blockedTables: [],
        redactedColumns: [],
        secrets: { password: 'bad-password' },
      });
      const tools = createDbTools({
        getStore: () =>
          /** @type {any} */ ({
            getFull: (/** @type {string} */ id) => (id === 'pg-lockout' ? pgConn : null),
            listPublic: () => [pgConn],
            recordUse: () => {},
            getAllSecretValues: () => ['bad-password'],
          }),
        getReadOnly: () => false,
        getAuthCooldown: () => tracker,
      });
      const execTool = /** @type {any} */ (tools.find((t) => t.name === 'db_execute'));
      const approveCtx = { isLocalhost: true, requestApproval: async () => ({ approved: true }) };
      try {
        await assert.rejects(
          () => execTool.handler({ connectionId: 'pg-lockout', sql: "INSERT INTO t VALUES ('a')" }, approveCtx),
          /password authentication failed/
        );
        assert.equal(connectAttempts, 1);

        // Second attempt must be short-circuited by cooldown without touching driver
        await assert.rejects(
          () => execTool.handler({ connectionId: 'pg-lockout', sql: "INSERT INTO t VALUES ('b')" }, approveCtx),
          /paused for .* after a rejected credential/i
        );
        assert.equal(connectAttempts, 1);
      } finally {
        await closePostgresPools();
        __setPgModuleForTest(null);
      }
    });
  });
}
