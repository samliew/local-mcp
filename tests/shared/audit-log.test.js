// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog, parseMcpRpcSummary } from '../../src/shared/audit-log.js';

describe('AuditLog and MCP JSON-RPC parser', () => {
  it('extracts tool calls and redacts sensitive fields and active tokens', () => {
    const secret = 'SuperSecretTokenValue12345678901234567890123';
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'browser_navigate',
        arguments: {
          url: `https://example.com/?t=${secret}`,
          password: 'my-password',
          cookie: 'sid=abc',
        },
      },
    });

    const parsed = parseMcpRpcSummary(body, secret);
    assert.equal(parsed.rpcMethod, 'tools/call');
    assert.equal(parsed.toolName, 'browser_navigate');
    assert.equal(parsed.rpcId, 42);
    assert.ok(parsed.argsSummary);
    assert.equal(parsed.argsSummary.includes(secret), false);
    assert.equal(parsed.argsSummary.includes('my-password'), false);
    assert.equal(parsed.argsSummary.includes('sid=abc'), false);
    assert.match(parsed.argsSummary, /\[REDACTED\]/);

    // Inline credentials inside plain-language task strings are also redacted
    const taskRpc = JSON.stringify({
      jsonrpc: '2.0',
      id: 43,
      method: 'tools/call',
      params: {
        name: 'browser_run_task',
        arguments: {
          task: 'Login with password is MyPlainPassword99 and bearer eyJhbGciOiJIUzI1NiJ9',
        },
      },
    });
    const parsedTask = parseMcpRpcSummary(taskRpc, secret);
    assert.ok(parsedTask.argsSummary);
    assert.equal(parsedTask.argsSummary.includes('MyPlainPassword99'), false);
    assert.equal(parsedTask.argsSummary.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  });

  it('handles malformed JSON safely and maintains bounded ring buffer', () => {
    const empty = parseMcpRpcSummary('{not valid json');
    assert.equal(empty.rpcMethod, null);
    assert.equal(empty.toolName, null);

    const log = new AuditLog(3);
    /** @type {number[]} */
    const emitted = [];
    log.on('entry', (e) => emitted.push(e.id));

    for (let i = 0; i < 5; i++) {
      log.record(
        {
          clientIp: '127.0.0.1',
          httpMethod: 'POST',
          transport: 'mcp',
          path: '/browser/mcp/my_very_long_secret_token_value_123456',
          rpcMethod: 'tools/list',
          toolName: null,
          argsSummary: null,
          statusCode: 200,
          durationMs: 12,
          outcome: 'allowed',
          note: null,
        },
        'my_very_long_secret_token_value_123456'
      );
    }

    assert.equal(emitted.length, 5);
    const recent = log.getRecent(10);
    assert.equal(recent.length, 3);
    assert.equal(recent[0].id, 5);
    assert.equal(recent[0].path, '/browser/mcp/[REDACTED]');
  });

  it('persists daily JSONL logs, reloads on init, prunes expired files, and exports CSV/JSONL', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-audit-'));
    try {
      // Seed an expired log file from 2020
      const oldFile = path.join(tmpDir, 'audit-2020-01-01.jsonl');
      await writeFile(oldFile, '{"id":1,"timestamp":"2020-01-01T00:00:00.000Z"}\n', 'utf8');

      const log1 = new AuditLog({ maxEntries: 50, logDir: tmpDir, retentionDays: 7 });
      await log1.init();
      assert.equal(existsSync(oldFile), false, 'Expired daily log should have been pruned');

      log1.record({
        clientIp: '198.51.100.1',
        httpMethod: 'POST',
        transport: 'mcp',
        path: '/browser/mcp/secret',
        rpcMethod: 'tools/call',
        toolName: 'browser_snapshot',
        argsSummary: '=HYPERLINK("http://evil.example")',
        statusCode: 200,
        durationMs: 18,
        outcome: 'allowed',
        note: null,
      });
      await log1.flush();

      const log2 = new AuditLog({ maxEntries: 50, logDir: tmpDir, retentionDays: 7 });
      await log2.init();
      const hydrated = log2.getRecent(10);
      assert.equal(hydrated.length, 1);
      assert.equal(hydrated[0].toolName, 'browser_snapshot');

      const csv = log2.exportEntries('csv');
      assert.match(csv, /^id,timestamp,outcome,/);
      assert.match(csv, /browser_snapshot/);
      assert.match(csv, /'=HYPERLINK/, 'CSV export should neutralize formula injection');
      const jsonl = log2.exportEntries('jsonl');
      assert.equal(JSON.parse(jsonl.trim()).toolName, 'browser_snapshot');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
