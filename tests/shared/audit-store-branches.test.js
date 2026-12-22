// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditStore, buildFtsMatchQuery, inferService } from '../../src/shared/audit-store.js';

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
