// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { createTempDir } from '../helpers/test-utils.js';
import { AuditStore, buildFtsMatchQuery, inferService } from '../../src/shared/audit-store.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';

describe('Wave 1: SQLite AuditStore & AuditLog.query()', () => {
  it('persists entries, supports faceted queries, and rolls up hourly telemetry', () => {
    const store = new AuditStore(':memory:');
    store.insert({
      id: 1,
      timestamp: new Date().toISOString(),
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'mcp',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'folder_read_file',
      argsSummary: 'path=README.md',
      statusCode: 200,
      durationMs: 12,
      outcome: 'allowed',
      note: null,
    });
    store.insert({
      id: 2,
      timestamp: new Date().toISOString(),
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'mcp',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'terminal_exec',
      argsSummary: 'cmd=rm -rf',
      statusCode: 403,
      durationMs: 45,
      outcome: 'denied',
      note: 'Read-only blocked',
    });

    const folderOnly = store.query({ service: 'folder' });
    assert.equal(folderOnly.total, 1);
    assert.equal(folderOnly.entries[0].toolName, 'folder_read_file');

    store.insert({
      id: 3,
      timestamp: new Date().toISOString(),
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'mcp',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'remote_desktop_share_create',
      argsSummary: 'guestName=Guest',
      statusCode: 200,
      durationMs: 15,
      outcome: 'allowed',
      note: null,
    });
    const desktopOnly = store.query({ service: 'desktop' });
    assert.equal(desktopOnly.total, 1);
    assert.equal(desktopOnly.entries[0].toolName, 'remote_desktop_share_create');

    const errOnly = store.query({ status: 'error' });
    assert.equal(errOnly.total, 1);
    assert.equal(errOnly.entries[0].toolName, 'terminal_exec');

    const history = store.queryTelemetryHistory(24);
    assert.equal(history.length, 3);
    store.close();
  });

  it('integrates AuditStore with AuditLog lifecycle on disk', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lmcp-audit-'));
    try {
      const log = new AuditLog({ logDir: tmpDir, maxEntries: 50, sqlite: true });
      await log.init();
      log.record({
        clientIp: '127.0.0.1',
        httpMethod: 'POST',
        transport: 'mcp',
        path: '/mcp',
        rpcMethod: 'tools/call',
        toolName: 'desktop_active_window',
        argsSummary: null,
        statusCode: 200,
        durationMs: 8,
        outcome: 'allowed',
        note: null,
      });
      await log.flush();
      const res = log.query({ service: 'desktop' });
      assert.equal(res.total, 1);
      assert.equal(res.entries[0].toolName, 'desktop_active_window');
      log.clear();
      assert.equal(log.query({}).total, 0);
      log.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports SQLite FTS5 full-text search, safe query quoting, prune/clear sync, legacy backfill, and LIKE fallback parity', () => {
    // buildFtsMatchQuery unit checks
    assert.equal(buildFtsMatchQuery(''), null);
    assert.equal(buildFtsMatchQuery('a'), null);
    assert.equal(buildFtsMatchQuery('read_fi'), '"read_fi"*');
    assert.equal(buildFtsMatchQuery('folder read'), '"folder"* AND "read"*');
    assert.equal(buildFtsMatchQuery('d.js'), null);
    assert.equal(buildFtsMatchQuery('/api/status'), null);
    assert.equal(buildFtsMatchQuery('tool_name:evil'), null);

    /** @type {Array<import('../../src/shared/audit-log.js').AuditEntry>} */
    const sampleEntries = [
      {
        id: 1,
        timestamp: '2026-12-19T10:00:00.000Z',
        clientIp: '127.0.0.1',
        httpMethod: 'POST',
        transport: 'folder',
        path: '/mcp',
        rpcMethod: 'tools/call',
        toolName: 'read_document',
        argsSummary: '{"path":"quarterly_report.docx"}',
        argsPayload: '{"path":"quarterly_report.docx","mount":"docs"}',
        statusCode: 200,
        durationMs: 14,
        outcome: 'allowed',
        note: 'extracted quarterly summary',
      },
      {
        id: 2,
        timestamp: '2026-12-20T10:00:00.000Z',
        clientIp: '127.0.0.1',
        httpMethod: 'POST',
        transport: 'folder',
        path: '/mcp',
        rpcMethod: 'tools/call',
        toolName: 'write_file',
        argsSummary: '{"path":"src/d.js"}',
        argsPayload: '{"path":"src/d.js"}',
        statusCode: 403,
        durationMs: 4,
        outcome: 'denied',
        note: 'Read-Only blocked',
      },
    ];

    const ftsStore = new AuditStore(':memory:');
    const likeStore = new AuditStore(':memory:', { disableFts: true });
    assert.equal(typeof ftsStore.ftsEnabled, 'boolean');
    assert.equal(likeStore.ftsEnabled, false);

    for (const e of sampleEntries) {
      ftsStore.insert(e);
      likeStore.insert(e);
    }

    // Word, prefix, multi-word, punctuation/path substring, and FTS5 metacharacter parity
    for (const q of ['read_doc', 'quarterly summary', 'd.js', '/mcp', 'NOT OR "quotes"', 'tool_name:write']) {
      const a = ftsStore.query({ q });
      const b = likeStore.query({ q });
      assert.equal(a.total, b.total, `Expected parity for query ${JSON.stringify(q)}`);
      assert.deepEqual(
        a.entries.map((r) => r.toolName),
        b.entries.map((r) => r.toolName)
      );
    }
    assert.equal(ftsStore.query({ q: 'read_doc' }).total, 1);
    assert.equal(ftsStore.query({ q: 'd.js' }).total, 1);

    // Prune and clear keep FTS index in sync
    ftsStore.prune(1);
    ftsStore.clear();
    assert.equal(ftsStore.query({ q: 'read_doc' }).total, 0);
    ftsStore.close();
    likeStore.close();

    // Legacy DB without FTS5 table gets backfilled automatically on open
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lmcp-audit-fts-'));
    const dbPath = path.join(tmpDir, 'audit.db');
    try {
      const legacy = new AuditStore(dbPath, { disableFts: true });
      legacy.insert(sampleEntries[0]);
      legacy.close();

      const upgraded = new AuditStore(dbPath);
      const found = upgraded.query({ q: 'quarterly' });
      assert.equal(found.total, 1);
      assert.equal(found.entries[0].toolName, 'read_document');
      upgraded.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('AuditStore branch coverage', () => {
  it('covers inferService, buildFtsMatchQuery, faceted queries, LIKE fallback, and telemetry service filter', async () => {
    assert.equal(inferService('browser_click', ''), 'browser');
    assert.equal(inferService('folder_read', ''), 'folder');
    assert.equal(inferService('terminal_exec', ''), 'terminal');
    assert.equal(inferService('screen_capture', ''), 'desktop');
    assert.equal(inferService('download_add', ''), 'download');
    assert.equal(inferService('connector_call', ''), 'connector');
    assert.equal(inferService('db_query', ''), 'db');
    assert.equal(inferService('', '/browser/mcp'), 'gateway');
    assert.equal(inferService('', '/folder/mcp'), 'folder');
    assert.equal(inferService('', '/terminal/mcp'), 'terminal');
    assert.equal(inferService('', '/desktop/mcp'), 'desktop');
    assert.equal(inferService('', '/download/mcp'), 'download');
    assert.equal(inferService('', '/connector/mcp'), 'connector');
    assert.equal(inferService('', '/db/mcp'), 'db');
    assert.equal(inferService('', '/unknown'), 'gateway');

    assert.equal(buildFtsMatchQuery(''), null);
    assert.equal(buildFtsMatchQuery('!!!'), null);
    assert.ok(buildFtsMatchQuery('read_file foo'));

    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-auditbr-')));
    const store = new AuditStore(path.join(tmpDir, 'audit.sqlite'));
    try {
      const t1 = '2026-06-01T10:00:00.000Z';
      const t2 = '2026-06-01T11:00:00.000Z';
      store.insert(
        /** @type {any} */ ({
          timestamp: t1,
          clientIp: '127.0.0.1',
          httpMethod: 'POST',
          transport: 'mcp',
          path: '/folder/mcp',
          toolName: 'read_file',
          argsSummary: 'path=notes.txt',
          statusCode: 200,
          durationMs: 12,
          outcome: 'allowed',
        })
      );
      store.insert(
        /** @type {any} */ ({
          timestamp: t2,
          clientIp: '127.0.0.1',
          httpMethod: 'POST',
          transport: 'mcp',
          path: '/db/mcp',
          toolName: 'db_query',
          argsSummary: 'sql=SELECT 1',
          statusCode: 500,
          durationMs: 45,
          outcome: 'error',
          note: 'timeout error',
        })
      );

      assert.equal(store.query({ service: 'folder', tool: 'read_file', outcome: 'allowed', status: 'ok' }).total, 1);
      assert.equal(store.query({ status: 'error', from: t1, to: t2 }).total, 1);
      assert.equal(store.query({ status: '500' }).total, 1);
      assert.equal(store.query({ q: 'notes' }).total, 1);

      // Force LIKE fallback branch by disabling FTS flag
      /** @type {any} */ (store)._ftsEnabled = false;
      assert.equal(store.query({ q: 'timeout' }).total, 1);

      const historyAll = store.queryTelemetryHistory(24);
      assert.ok(Array.isArray(historyAll));
      const historyDb = store.queryTelemetryHistory(24, 'db');
      assert.ok(Array.isArray(historyDb));
    } finally {
      store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('AuditStore.getLatencyPercentiles', () => {
  it('computes p50/p95/p99/avg/max with optional service filter', async (t) => {
    const dir = await createTempDir('lmcp-audit-pct-', t);
    const store = new AuditStore(path.join(dir, 'audit.db'));
    assert.deepEqual(store.getLatencyPercentiles(), { count: 0, p50: 0, p95: 0, p99: 0, avg: 0, max: 0 });
    const now = new Date().toISOString();
    for (const ms of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) {
      store.insert(
        /** @type {any} */ ({
          id: `f-${ms}`,
          timestamp: now,
          service: 'folder',
          toolName: 'read_file',
          durationMs: ms,
          outcome: 'allowed',
        })
      );
    }
    store.insert(
      /** @type {any} */ ({
        id: 'd-500',
        timestamp: now,
        service: 'db',
        toolName: 'db_query',
        durationMs: 500,
        outcome: 'allowed',
      })
    );

    const folderPct = store.getLatencyPercentiles({ service: 'folder' });
    assert.equal(folderPct.count, 10);
    assert.equal(folderPct.p50, 50);
    assert.equal(folderPct.p95, 100);
    assert.equal(folderPct.p99, 100);
    assert.equal(folderPct.avg, 55);
    assert.equal(folderPct.max, 100);

    const allPct = store.getLatencyPercentiles();
    assert.equal(allPct.count, 11);
    assert.equal(allPct.max, 500);
    store.close();
  });
});

describe('AuditStore Wave 2 hardening', () => {
  it('handles NaN limits via clampInt, creates idx_audit_service_ts, and persists webhook replay hashes across restarts', async (t) => {
    const dir = await createTempDir('lmcp-audit-w2-', t);
    const dbPath = path.join(dir, 'audit.db');
    const store = new AuditStore(dbPath);
    try {
      store.insert(
        /** @type {any} */ ({
          timestamp: new Date().toISOString(),
          service: 'folder',
          toolName: 'read_file',
          durationMs: 10,
          outcome: 'allowed',
        })
      );
      assert.equal(store.query({ limit: Number.NaN, offset: Number.NaN }).entries.length, 1);
      assert.equal(store.queryToolTelemetry({ limit: Number.NaN }).tools.length, 1);
      assert.equal(store.getLatencyPercentiles({ limit: Number.NaN }).count, 1);
      assert.deepEqual(store.listWorkflowRuns({ limit: Number.NaN }), []);

      const idxRows = /** @type {Array<{ name: string }>} */ (
        /** @type {any} */ (store)._db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_audit_service_ts'")
          .all()
      );
      assert.equal(idxRows.length, 1);

      const now = 1_700_000_000_000;
      assert.equal(store.hasWebhookReplay('sig-1', now), false);
      assert.equal(store.recordWebhookReplay('sig-1', now + 60_000, now), true);
      assert.equal(store.hasWebhookReplay('sig-1', now + 1000), true);
      assert.equal(store.recordWebhookReplay('sig-1', now + 120_000, now + 1000), false);
      // Expired key is no longer active and can be re-recorded atomically
      assert.equal(store.hasWebhookReplay('sig-1', now + 60_001), false);
      assert.equal(store.recordWebhookReplay('sig-1', now + 120_000, now + 60_001), true);
      // Record another key that persists across reopen
      assert.equal(store.recordWebhookReplay('sig-persist', now + 300_000, now + 60_001), true);
      assert.equal(store.recordWebhookReplay('sig-old', now + 1000, now), true);
    } finally {
      store.close();
    }

    const reopened = new AuditStore(dbPath);
    try {
      const now = 1_700_000_060_001;
      assert.equal(reopened.hasWebhookReplay('sig-persist', now), true);
      assert.equal(reopened.recordWebhookReplay('sig-persist', now + 300_000, now), false);
      const pruned = reopened.pruneWebhookReplays(now);
      assert.equal(pruned, 1); // sig-old
      assert.equal(reopened.hasWebhookReplay('sig-old', 1_700_000_000_500), false);
      assert.equal(reopened.hasWebhookReplay('sig-persist', now), true);
    } finally {
      reopened.close();
    }
  });
});

describe('AuditStore P0 SQLite micro-batching & ROW_NUMBER telemetry', () => {
  it('micro-batches inserts and flushes synchronously on read and close', async (t) => {
    const dir = await createTempDir('lmcp-audit-p0-', t);
    const dbPath = path.join(dir, 'audit.db');
    const store = new AuditStore(dbPath);
    const now = Date.now();
    for (let i = 1; i <= 25; i += 1) {
      store.insert(
        /** @type {any} */ ({
          timestamp: new Date(now - (25 - i) * 1000).toISOString(),
          service: 'folder',
          toolName: 'read_file',
          durationMs: i * 10,
          outcome: i % 5 === 0 ? 'error' : 'allowed',
        })
      );
    }
    // Reading must flush pending micro-batch automatically
    const res = store.query({ service: 'folder', limit: 50 });
    assert.equal(res.total, 25);

    const tel = store.queryToolTelemetry({ hours: 1, service: 'folder', limit: 10 });
    assert.equal(tel.tools.length, 1);
    assert.equal(tel.tools[0].calls, 25);
    assert.equal(tel.tools[0].errors, 5);
    assert.equal(tel.tools[0].p95Ms, 230);

    // Insert one more without reading, then close() must flush it to disk
    store.insert(
      /** @type {any} */ ({
        timestamp: new Date(now + 1000).toISOString(),
        service: 'folder',
        toolName: 'read_file',
        durationMs: 99,
        outcome: 'allowed',
      })
    );
    store.close();

    const reopened = new AuditStore(dbPath);
    try {
      assert.equal(reopened.query({ service: 'folder', limit: 50 }).total, 26);
    } finally {
      reopened.close();
    }
  });

  it('initializes core statements when disableFts: true', () => {
    const store = new AuditStore(':memory:', { disableFts: true });
    try {
      assert.equal(store.ftsEnabled, false);
      store.insert(
        /** @type {any} */ ({
          timestamp: '2026-12-01T00:00:00.000Z',
          service: 'folder',
          toolName: 'read_file',
          durationMs: 5,
          outcome: 'allowed',
        })
      );
      assert.equal(store.getRecent(10).length, 1);

      store.saveWorkflowRun(
        /** @type {any} */ ({
          runId: 'run-nofts-1',
          workflowId: 'wf-1',
          workflowName: 'Test WF',
          trigger: 'manual',
          status: 'succeeded',
          startedAt: '2026-12-01T00:00:00.000Z',
          finishedAt: '2026-12-01T00:00:01.000Z',
          durationMs: 1000,
        })
      );
      assert.equal(store.listWorkflowRuns({ limit: 10 }).length, 1);
      assert.equal(store.listWorkflowRuns({ workflowId: 'wf-1', limit: 10 }).length, 1);
      for (let i = 2; i <= 11; i += 1) {
        store.saveWorkflowRun(
          /** @type {any} */ ({
            runId: `run-nofts-${i}`,
            workflowId: 'wf-1',
            workflowName: 'Test WF',
            trigger: 'manual',
            status: 'succeeded',
            startedAt: `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`,
            finishedAt: `2026-12-01T00:${String(i).padStart(2, '0')}:01.000Z`,
            durationMs: 1000,
          }),
          10
        );
      }
      assert.equal(store.listWorkflowRuns({ limit: 20 }).length, 10);
      store.prune(1);
      assert.equal(store.getRecent(10).length, 0);
    } finally {
      store.close();
    }
  });
});
