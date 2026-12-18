// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import stripAnsi from 'strip-ansi';
import { renderApprovalsView } from '../../src/shared/tui/views/approvals.js';

test('renderApprovalsView: empty queue renders empty state', () => {
  const lines = renderApprovalsView([], 0);
  const text = stripAnsi(lines.join('\n'));
  assert.match(text, /Approval Queue \(0 pending\)/);
  assert.match(text, /No pending tool approvals\./);
});

test('renderApprovalsView: renders items with countdowns and clamped selection', () => {
  const nowMs = 1_700_000_000_000;
  const pending = [
    { toolName: 'write_file', argsSummary: '{"path":"a.txt"}', expiresAt: nowMs + 15_200 },
    { toolName: 'run_command', argsSummary: '{"cmd":"ls"}', expiresAt: new Date(nowMs + 5_000).toISOString() },
    { toolName: 'delete_file', expiresAt: 'invalid-date' },
  ];

  // selectedIdx out of bounds (99) clamps to last item
  const lines = renderApprovalsView(pending, 99, { nowMs, width: 100 });
  const text = stripAnsi(lines.join('\n'));
  assert.match(text, /Approval Queue \(3 pending\)/);
  assert.match(text, /write_file\s+\(16s\)/);
  assert.match(text, /run_command\s+\(5s\)/);
  assert.match(text, /delete_file\s+\(\?s\)/);
  // Last line should have selection marker '>'
  assert.ok(stripAnsi(lines[lines.length - 1]).startsWith('>'));
  assert.ok(stripAnsi(lines[2]).startsWith(' '));
});
