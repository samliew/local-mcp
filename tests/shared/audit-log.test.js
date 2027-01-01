// @ts-check
import assert from 'node:assert/strict';
import { createTempDir } from '../helpers/test-utils.js';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AuditLog,
  formatApprovalArgsSummary,
  parseMcpRpcSummary,
  redactFormInputArgs,
  redactInlineCredentials,
  scrubSecretsDeep,
} from '../../src/shared/audit-log.js';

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

    // Inline credentials inside plain-language task strings are also redacted (quoted, unquoted, and provider prefixes)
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

    const redactedQuoted = redactInlineCredentials(
      'password="my secret pass" api_key: \'abc 123\' secret=`tok 456` token1=ghp_1234567890abcdef token2=github_pat_1234567890abcdef token3=xoxb-1234567890abcdef'
    );
    assert.equal(redactedQuoted.includes('my secret pass'), false);
    assert.equal(redactedQuoted.includes('abc 123'), false);
    assert.equal(redactedQuoted.includes('tok 456'), false);
    assert.equal(redactedQuoted.includes('ghp_1234567890abcdef'), false);
    assert.equal(redactedQuoted.includes('github_pat_1234567890abcdef'), false);
    assert.equal(redactedQuoted.includes('xoxb-1234567890abcdef'), false);
  });

  it('summarizes JSON-RPC batches by prioritizing tools/call items', () => {
    const batchWithPingFirst = JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { ref: 'e1' } },
      },
    ]);
    const parsedSingleTool = parseMcpRpcSummary(batchWithPingFirst);
    assert.equal(parsedSingleTool.rpcMethod, 'tools/call');
    assert.equal(parsedSingleTool.toolName, 'browser_click');
    assert.equal(parsedSingleTool.rpcId, 2);
    assert.equal(parsedSingleTool.argsSummary, '{"ref":"e1"}');

    const batchMultiTool = JSON.stringify([
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 'e2' } } },
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'browser_type', arguments: { text: 'hi' } } },
    ]);
    const parsedMultiTool = parseMcpRpcSummary(batchMultiTool);
    assert.equal(parsedMultiTool.rpcMethod, 'tools/call');
    assert.equal(parsedMultiTool.toolName, 'browser_snapshot (+2)');
    assert.equal(parsedMultiTool.rpcId, 10);
  });

  it('handles malformed JSON safely and maintains bounded ring buffer', () => {
    const empty = parseMcpRpcSummary('{not valid json');
    assert.equal(empty.rpcMethod, null);
    assert.equal(empty.toolName, null);

    const log = new AuditLog(3);
    assert.equal(
      log.exportEntries('csv'),
      'id,timestamp,outcome,statusCode,clientIp,httpMethod,transport,path,rpcMethod,toolName,argsSummary,durationMs,note\n'
    );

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
    assert.deepEqual(log.getRecent(0), []);
    assert.deepEqual(log.getRecent(-5), []);
    const recent = log.getRecent(10);
    assert.equal(recent.length, 3);
    assert.equal(recent[0].id, 5);
    assert.equal(recent[0].path, '/browser/mcp/[REDACTED]');
  });

  it('persists daily JSONL logs, reloads on init, prunes expired files, and exports CSV/JSONL', async (t) => {
    const tmpDir = await createTempDir('lbm-audit-', t);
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

  it('scrubSecretsDeep scrubs nested values, encoded variants, object keys, enforces maxDepth, and skips prototype keys', () => {
    const rawSecret = 'my secret/tok+1';
    const encodedSecret = encodeURIComponent(rawSecret);
    /** @type {Record<string, unknown>} */
    const payload = JSON.parse(
      JSON.stringify({
        ok: 42,
        flag: true,
        url: `https://example.com/?k=${encodedSecret}`,
        nested: [{ note: `val=${rawSecret} password=PlainPass123` }],
        [`hdr-${rawSecret}`]: 'clean',
        short: 'abc',
        __proto__: { polluted: true },
        constructor: 'skip',
        prototype: 'skip',
      })
    );
    const scrubbed = /** @type {Record<string, any>} */ (
      scrubSecretsDeep(payload, [rawSecret, 'abc'], { minLen: 4, maxDepth: 16 })
    );
    assert.equal(scrubbed.ok, 42);
    assert.equal(scrubbed.flag, true);
    assert.equal(scrubbed.short, 'abc');
    assert.equal(scrubbed.url, 'https://example.com/?k=[REDACTED]');
    assert.equal(scrubbed.nested[0].note.includes(rawSecret), false);
    assert.equal(scrubbed.nested[0].note.includes('PlainPass123'), false);
    assert.equal(scrubbed['hdr-[REDACTED]'], 'clean');
    assert.equal(Object.prototype.hasOwnProperty.call(scrubbed, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(scrubbed, 'prototype'), false);
    assert.equal(/** @type {any} */ ({}).polluted, undefined);

    // scrubKeys: false and redactInline: false options
    const partial = /** @type {Record<string, any>} */ (
      scrubSecretsDeep({ [`k-${rawSecret}`]: `password=KeepMe99 ${rawSecret}` }, [rawSecret], {
        scrubKeys: false,
        redactInline: false,
      })
    );
    assert.equal(partial[`k-${rawSecret}`], 'password=KeepMe99 [REDACTED]');

    // maxDepth truncates deeper values
    const deep = scrubSecretsDeep({ a: { b: { c: 'leaf' } } }, [], { maxDepth: 1 });
    assert.deepEqual(deep, { a: { b: '[TRUNCATED]' } });

    // Circular objects do not throw
    /** @type {Record<string, unknown>} */
    const cyclic = { name: rawSecret };
    cyclic.self = cyclic;
    const cyclicOut = /** @type {Record<string, unknown>} */ (scrubSecretsDeep(cyclic, [rawSecret]));
    assert.equal(cyclicOut.name, '[REDACTED]');
    assert.equal(cyclicOut.self, '[CIRCULAR]');

    // Longest-first avoids partial redaction leftovers
    const longest = scrubSecretsDeep('tok=abc12345', ['abc1', 'abc12345']);
    assert.equal(longest, 'tok=[REDACTED]');
  });

  it('formatApprovalArgsSummary prioritizes critical keys, redacts inline credentials, and caps length', () => {
    const summary = formatApprovalArgsSummary(
      {
        goal: `Login with password=SecretPass99 and ${'x'.repeat(400)}`,
        maxSteps: 8,
        screen: 1,
        elevated: true,
        apiKey: 'sk-super-secret-value-1234567890',
      },
      { priorityKeys: ['maxSteps', 'screen', 'elevated'], maxLen: 200 }
    );
    assert.ok(summary.length <= 200);
    assert.ok(summary.startsWith('{"maxSteps":8,"screen":1,"elevated":true,'));
    assert.equal(summary.includes('SecretPass99'), false);

    const shortCap = formatApprovalArgsSummary({ host: 'prod.internal', command: 'echo hello' }, { maxLen: 20 });
    assert.equal(shortCap.length, 20);
    assert.ok(shortCap.endsWith('...'));

    assert.equal(formatApprovalArgsSummary(null), '{}');
    assert.equal(formatApprovalArgsSummary('password=MyPass123'), 'password=[REDACTED]');
  });
});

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

  it('redacts typed form inputs to length-only markers for browser_type, browser_fill_form, and browser_batch_steps', () => {
    const typeSecret = 'CorrectHorseBatteryStaple!';
    const otpSecret = '482910';

    const typeRpc = parseMcpRpcSummary(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'browser_type',
          arguments: { ref: 'e12', element: 'Password', role: 'textbox', text: typeSecret, submit: true },
        },
      })
    );
    assert.ok(typeRpc.argsSummary && typeRpc.argsPayload);
    assert.equal(typeRpc.argsSummary.includes(typeSecret), false);
    assert.equal(typeRpc.argsPayload.includes(typeSecret), false);
    assert.deepEqual(JSON.parse(typeRpc.argsPayload), {
      ref: 'e12',
      element: 'Password',
      role: 'textbox',
      text: { redacted: true, length: typeSecret.length },
      submit: true,
    });

    const fillRpc = parseMcpRpcSummary(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'browser_fill_form',
          arguments: {
            fields: [
              { ref: 'e1', name: 'Email', role: 'textbox', type: 'textbox', value: 'user@example.com' },
              { ref: 'e2', name: 'One-Time Code', role: 'textbox', type: 'textbox', value: otpSecret },
            ],
          },
        },
      })
    );
    assert.ok(fillRpc.argsSummary && fillRpc.argsPayload);
    assert.equal(fillRpc.argsSummary.includes('user@example.com'), false);
    assert.equal(fillRpc.argsSummary.includes(otpSecret), false);
    assert.equal(fillRpc.argsPayload.includes('user@example.com'), false);
    assert.equal(fillRpc.argsPayload.includes(otpSecret), false);
    // Compact argsSummary must retain numeric length (not collapse to "[...]")
    assert.deepEqual(JSON.parse(fillRpc.argsSummary), {
      fields: [
        { ref: 'e1', name: 'Email', role: 'textbox', type: 'textbox', value: { redacted: true, length: 16 } },
        { ref: 'e2', name: 'One-Time Code', role: 'textbox', type: 'textbox', value: { redacted: true, length: 6 } },
      ],
    });
    assert.deepEqual(JSON.parse(fillRpc.argsPayload), {
      fields: [
        { ref: 'e1', name: 'Email', role: 'textbox', type: 'textbox', value: { redacted: true, length: 16 } },
        { ref: 'e2', name: 'One-Time Code', role: 'textbox', type: 'textbox', value: { redacted: true, length: 6 } },
      ],
    });

    const batchRedacted = /** @type {any} */ (
      redactFormInputArgs('browser_batch_steps', {
        steps: [
          { tool: 'type', args: { ref: 'e3', label: 'PIN', text: '9988' } },
          { tool: 'browser_type', arguments: { ref: 'e6', label: 'Secret', text: 'LEAKED!' } },
          { parallel: [{ tool: 'fill', args: { fields: [{ ref: 'e4', label: 'Pass', value: 'hunter2' }] } }] },
          { tool: 'browser_click', args: { ref: 'e5', label: 'Sign in' } },
        ],
      })
    );
    assert.equal(JSON.stringify(batchRedacted).includes('9988'), false);
    assert.equal(JSON.stringify(batchRedacted).includes('LEAKED!'), false);
    assert.equal(JSON.stringify(batchRedacted).includes('hunter2'), false);
    assert.deepEqual(batchRedacted.steps[0].args.text, { redacted: true, length: 4 });
    assert.deepEqual(batchRedacted.steps[1].arguments.text, { redacted: true, length: 7 });
    assert.deepEqual(batchRedacted.steps[2].parallel[0].args.fields[0].value, { redacted: true, length: 7 });
    assert.equal(batchRedacted.steps[3].args.label, 'Sign in');

    // Batch argsSummary preserves numeric length markers even past maxDepth: 3
    const batchRpc = parseMcpRpcSummary(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'browser_batch_steps',
          arguments: {
            steps: [{ tool: 'browser_type', arguments: { ref: 'e2', text: 'LEAKED!' } }],
          },
        },
      })
    );
    assert.ok(batchRpc.argsSummary);
    assert.equal(batchRpc.argsSummary.includes('LEAKED!'), false);
    assert.match(batchRpc.argsSummary, /"redacted":true,"length":7/);

    // AuditLog.record() defense-in-depth redacts raw JSON before emitting SSE 'entry' events
    const log = new AuditLog(10);
    /** @type {import('../../src/shared/audit-log.js').AuditEntry[]} */
    const seen = [];
    log.on('entry', (e) => seen.push(e));
    log.record({
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'mcp',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'browser_type',
      argsSummary: JSON.stringify({ ref: 'e9', text: typeSecret }),
      argsPayload: JSON.stringify({ ref: 'e9', text: typeSecret }),
      statusCode: 200,
      durationMs: 5,
      outcome: 'allowed',
      note: null,
    });
    assert.equal(seen.length, 1);
    assert.equal(String(seen[0].argsSummary).includes(typeSecret), false);
    assert.equal(String(seen[0].argsPayload).includes(typeSecret), false);
    assert.deepEqual(JSON.parse(String(seen[0].argsPayload)).text, { redacted: true, length: typeSecret.length });
  });

  it('truncates evaluated JS args to <=200 chars with byte length and scrubs credentialed URLs completely', () => {
    const longJs = `() => { /* ${'é'.repeat(250)} */ return document.title; }`;
    const evalRpc = parseMcpRpcSummary(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: { name: 'browser_evaluate', arguments: { function: longJs } },
      })
    );
    assert.ok(evalRpc.argsPayload && evalRpc.argsSummary);
    const parsedPayload = JSON.parse(evalRpc.argsPayload);
    assert.equal(parsedPayload.function.length, 200);
    assert.equal(parsedPayload.function_truncated, true);
    assert.equal(parsedPayload.function_bytes, Buffer.byteLength(longJs, 'utf8'));

    // Credentialed URLs (both user:pass@ and user@) never leak username or password
    assert.equal(
      redactInlineCredentials('https://alice:secret@example.com/path'),
      'https://[REDACTED]@example.com/path'
    );
    assert.equal(redactInlineCredentials('https://alice@example.com/path'), 'https://[REDACTED]@example.com/path');
    assert.equal(redactInlineCredentials('mailto:alice@example.com'), 'mailto:alice@example.com');

    // Nested parallel steps inside browser_batch_steps also truncate evaluated JS to <=200 chars
    const nestedBatch = parseMcpRpcSummary(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 78,
        method: 'tools/call',
        params: {
          name: 'browser_batch_steps',
          arguments: {
            steps: [{ parallel: [{ tool: 'browser_evaluate', args: { function: `() => {${'x'.repeat(300)}}` } }] }],
          },
        },
      })
    );
    assert.ok(nestedBatch.argsPayload);
    const nestedParsed = JSON.parse(nestedBatch.argsPayload);
    assert.equal(nestedParsed.steps[0].parallel[0].args.function.length, 200);
    assert.equal(nestedParsed.steps[0].parallel[0].args.function_truncated, true);
    assert.equal(nestedParsed.steps[0].parallel[0].args.function_bytes, 308);
  });
});
