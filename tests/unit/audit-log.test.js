// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuditLog, parseMcpRpcSummary } from '../../src/audit-log.js';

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
});
