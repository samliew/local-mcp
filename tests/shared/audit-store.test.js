// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { AuditStore, buildFtsMatchQuery } from '../../src/shared/audit-store.js';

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
