// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { AuditStore } from '../../src/shared/audit-store.js';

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
});
