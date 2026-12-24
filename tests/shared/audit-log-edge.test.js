// @ts-check
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { AuditLog } from '../../src/shared/audit-log.js';

describe('AuditLog in-memory query, telemetry fallback, and pruning edge cases', () => {
  it('filters in-memory entries across service, tool, outcome, status, date range, q, and pagination', () => {
    const log = new AuditLog();
    const base = {
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'http',
      rpcMethod: 'tools/call',
      durationMs: 5,
    };
    log.record({
      ...base,
      toolName: 'folder_read_file',
      path: '/mcp/folder',
      outcome: 'allowed',
      statusCode: 200,
      argsSummary: 'mount=ws path=README.md',
      note: 'ok read',
    });
    log.record({
      ...base,
      toolName: 'browser_navigate',
      path: '/mcp/browser',
      outcome: 'policy_blocked',
      statusCode: 403,
      argsSummary: 'url=http://169.254.169.254',
      note: 'ssrf denied',
    });
    log.record({
      ...base,
      toolName: 'terminal_exec',
      path: '/mcp/terminal',
      outcome: 'allowed',
      statusCode: 500,
      argsSummary: 'cmd=boom',
      note: 'crash',
    });

    assert.equal(log.query({ service: 'folder' }).total, 1);
    assert.equal(log.query({ tool: 'navigate' }).total, 1);
    assert.equal(log.query({ outcome: 'policy_blocked' }).total, 1);
    assert.equal(log.query({ status: '403' }).total, 1);
    assert.equal(log.query({ status: 'error' }).total, 2);
    assert.equal(log.query({ status: 'ok' }).total, 1);
    assert.equal(log.query({ q: 'ssrf' }).total, 1);
    assert.equal(log.query({ from: '2099-01-01T00:00:00Z' }).total, 0);
    assert.equal(log.query({ to: '1999-01-01T00:00:00Z' }).total, 0);

    const paged = log.query({ offset: 1, limit: 1 });
    assert.equal(paged.total, 3);
    assert.equal(paged.entries.length, 1);

    assert.deepEqual(log.queryTelemetryHistory(24, 'folder'), []);
    const toolTel = log.queryToolTelemetry({ hours: 12 });
    assert.equal(toolTel.hours, 12);
    assert.equal(toolTel.totalCalls, 0);
    assert.deepEqual(toolTel.tools, []);

    const clampedTel = log.queryToolTelemetry({ hours: 9999 });
    assert.equal(clampedTel.hours, 720);

    let clearedCount = 0;
    log.on('cleared', () => {
      clearedCount += 1;
    });
    log.clear();
    assert.equal(clearedCount, 1);
    assert.equal(log.query({}).total, 0);
  });

  it('prunes expired daily JSONL files and retains recent files', async (t) => {
    const dir = await createTempDir('lmcp-audit-prune-', t);
    const oldFile = path.join(dir, 'audit-2020-01-01.jsonl');
    const recentName = `audit-${new Date().toISOString().slice(0, 10)}.jsonl`;
    const recentFile = path.join(dir, recentName);
    await writeFile(oldFile, '{"ok":false}\n', 'utf8');
    await writeFile(recentFile, '{"ok":true}\n', 'utf8');

    const log = new AuditLog({ logDir: dir, retentionDays: 7 });
    const kept = await log._pruneOldDailyFiles();
    assert.deepEqual(kept, [recentName]);
  });
});
