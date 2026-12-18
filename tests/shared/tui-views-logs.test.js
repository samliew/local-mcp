// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import stripAnsi from 'strip-ansi';
import { renderLogsView } from '../../src/shared/tui/views/logs.js';

test('renderLogsView: empty entries renders empty state message', () => {
  const lines = renderLogsView([], false);
  const text = stripAnsi(lines.join('\n'));
  assert.match(text, /Audit Logs \(0\)/);
  assert.match(text, /Filter: ALL/);
  assert.match(text, /No matching audit log entries\./);
});

test('renderLogsView: errorsOnly filters out allowed entries and shows ERRORS ONLY', () => {
  const entries = [
    { timestamp: '2026-01-01T12:00:01Z', transport: 'mcp', toolName: 'read_file', outcome: 'allowed', statusCode: 200 },
    { timestamp: '2026-01-01T12:00:02Z', transport: 'http', path: '/api/secret', outcome: 'denied', statusCode: 403 },
    {
      timestamp: '2026-01-01T12:00:03Z',
      transport: 'mcp',
      rpcMethod: 'tools/call',
      outcome: 'error',
      statusCode: 500,
    },
  ];

  const allText = stripAnsi(renderLogsView(entries, false).join('\n'));
  assert.match(allText, /Audit Logs \(3\)/);
  assert.match(allText, /read_file/);
  assert.match(allText, /\/api\/secret/);
  assert.match(allText, /OK/);

  const errText = stripAnsi(renderLogsView(entries, true).join('\n'));
  assert.match(errText, /Audit Logs \(2\)/);
  assert.match(errText, /Filter: ERRORS ONLY/);
  assert.doesNotMatch(errText, /read_file/);
  assert.match(errText, /\/api\/secret/);
  assert.match(errText, /denied/);
  assert.match(errText, /tools\/call/);
});

test('renderLogsView: respects maxRows and width options', () => {
  const entries = Array.from({ length: 10 }, (_, i) => ({
    timestamp: `2026-01-01T12:00:0${i}Z`,
    toolName: `tool_${i}`,
    outcome: 'allowed',
  }));
  const lines = renderLogsView(entries, false, { maxRows: 3, width: 60 });
  // 2 header lines + 3 rows = 5 lines
  assert.equal(lines.length, 5);
  for (const line of lines) {
    assert.ok(stripAnsi(line).length <= 60);
  }
});
