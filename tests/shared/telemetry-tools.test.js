// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { AuditStore } from '../../src/shared/audit-store.js';

describe('AuditStore & AuditLog per-tool telemetry', () => {
  it('aggregates calls, error rate, avg/p95/max latency, and payload size per tool', () => {
    const store = new AuditStore(':memory:', { disableFts: true });
    try {
      const now = Date.now();
      const ts = (/** @type {number} */ offsetMs) => new Date(now - offsetMs).toISOString();

      const durations = [10, 20, 30, 40, 50, 60, 70, 80, 90, 200];
      for (let i = 0; i < durations.length; i += 1) {
        store.insert({
          id: i + 1,
          timestamp: ts(i * 1000),
          clientIp: '127.0.0.1',
          httpMethod: 'POST',
          transport: 'mcp',
          path: '/folder/mcp',
          rpcMethod: 'tools/call',
          toolName: 'folder_read_file',
          argsSummary: '{"path":"a.txt"}',
          argsPayload: '{"path":"a.txt"}',
          statusCode: i === 9 ? 500 : 200,
          durationMs: durations[i],
          outcome: i === 9 ? 'error' : 'allowed',
          note: null,
        });
      }

      store.insert({
        id: 11,
        timestamp: ts(500),
        clientIp: '127.0.0.1',
        httpMethod: 'POST',
        transport: 'mcp',
        path: '/browser/mcp',
        rpcMethod: 'tools/call',
        toolName: 'browser_navigate',
        argsSummary: '{"url":"https://example.com"}',
        argsPayload: '{"url":"https://example.com"}',
        statusCode: 200,
        durationMs: 120,
        outcome: 'allowed',
        note: null,
      });

      const all = store.queryToolTelemetry({ hours: 24, limit: 10 });
      assert.equal(all.totalCalls, 11);
      assert.equal(all.totalErrors, 1);
      assert.equal(all.tools.length, 2);
      assert.equal(all.tools[0].toolName, 'folder_read_file');
      assert.equal(all.tools[0].service, 'folder');
      assert.equal(all.tools[0].calls, 10);
      assert.equal(all.tools[0].errors, 1);
      assert.equal(all.tools[0].errorRate, 10);
      assert.equal(all.tools[0].avgMs, 65);
      assert.equal(all.tools[0].maxMs, 200);
      assert.ok(all.tools[0].p95Ms >= 90);
      assert.ok(all.tools[0].avgPayloadBytes > 0);

      const browserOnly = store.queryToolTelemetry({ hours: 24, service: 'browser', limit: 10 });
      assert.equal(browserOnly.totalCalls, 1);
      assert.equal(browserOnly.tools.length, 1);
      assert.equal(browserOnly.tools[0].toolName, 'browser_navigate');
    } finally {
      store.close();
    }
  });

  it('returns empty telemetry safely when AuditLog SQLite persistence is disabled', () => {
    const log = new AuditLog({ maxEntries: 10, sqlite: false });
    const res = log.queryToolTelemetry({ hours: 12 });
    assert.equal(res.hours, 12);
    assert.equal(res.totalCalls, 0);
    assert.equal(res.totalErrors, 0);
    assert.deepEqual(res.tools, []);
  });
});
