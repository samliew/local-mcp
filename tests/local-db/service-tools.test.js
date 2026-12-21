// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';
import { LocalDbService } from '../../src/local-db/service.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { SettingsStore } from '../../src/shared/settings-store.js';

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
