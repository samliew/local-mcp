// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import { renderApprovalsView } from '../../src/shared/tui/views/approvals.js';
import { renderLogsView } from '../../src/shared/tui/views/logs.js';
import { renderOverviewView } from '../../src/shared/tui/views/overview.js';
import { renderReviewView } from '../../src/shared/tui/views/review.js';

test('renderOverviewView: null status renders waiting placeholder', () => {
  const lines = renderOverviewView(null);
  assert.match(stripAnsi(lines[0]), /Waiting for status snapshot\.\.\./);
});

test('renderOverviewView: renders services, read-only, paused, meshcentral, and mdm states', () => {
  const status = {
    settings: { readOnlyMode: true },
    proxy: { paused: false },
    services: [
      {
        id: 'browser',
        name: 'Browser',
        state: 'running',
        totalRequests: 12,
        activeSessions: 2,
        routePrefix: '/browser',
      },
      { id: 'folder', name: 'Folder', enabled: false, state: 'stopped' },
      {
        id: 'desktop',
        name: 'Desktop',
        state: 'not_installed',
        details: {
          meshcentral: { enabled: true, state: 'running', port: 4430, agentOnline: true },
        },
      },
      {
        id: 'download',
        name: 'Download',
        state: 'crashed',
        details: {
          mdm: { enabled: true, state: 'running', version: '1.2.3', ipcPort: 4555 },
        },
      },
    ],
  };

  const text = stripAnsi(renderOverviewView(status, { pendingApprovalsCount: 3, width: 120 }).join('\n'));
  assert.match(text, /Services \(4\)/);
  assert.match(text, /Browser\s+\/browser\s+READ-ONLY\s+reqs=12\s+sessions=2/);
  assert.match(text, /Folder\s+\/folder\s+DISABLED/);
  assert.match(text, /Desktop\s+\/desktop\s+NOT INSTALLED/);
  assert.match(text, /Download\s+\/download\s+CRASHED/);
  assert.match(text, /Pending Approvals: 3 waiting/);
  assert.match(text, /Global Read-Only : ON/);
  assert.match(text, /MeshCentral\s+: RUNNING\s+:4430\s+agent=online/);
  assert.match(text, /MDM Sidecar\s+: RUNNING v1\.2\.3\s+127\.0\.0\.1:4555/);
});

test('renderOverviewView: paused proxy overrides enabled service state', () => {
  const status = {
    settings: { readOnlyMode: false },
    proxy: { paused: true },
    services: [{ id: 'browser', name: 'Browser', state: 'running' }],
  };
  const text = stripAnsi(renderOverviewView(status).join('\n'));
  assert.match(text, /PAUSED/);
  assert.match(text, /Global Read-Only : OFF/);
  assert.match(text, /Pending Approvals: 0/);
});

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

test('renderReviewView: empty snapshots renders empty state', () => {
  const lines = renderReviewView([], 0, false);
  const text = stripAnsi(lines.join('\n'));
  assert.match(text, /Session File Changes \(0\)/);
  assert.match(text, /No file edit snapshots recorded in this session\./);
});

test('renderReviewView: renders snapshots and unified diff when showDiff is true', () => {
  const snapshots = [
    {
      mountName: 'repo',
      relPath: 'src/app.js',
      addedLines: 3,
      removedLines: 1,
      tool: 'edit_file',
      reverted: false,
      diff: '@@ -1,2 +1,4 @@\n-old\n+new\n context',
    },
    {
      mountName: 'repo',
      relPath: 'README.md',
      addedLines: 1,
      removedLines: 0,
      tool: 'write_file',
      reverted: true,
    },
  ];

  const noDiffText = stripAnsi(renderReviewView(snapshots, 1, false).join('\n'));
  assert.match(noDiffText, /Session File Changes \(2\)/);
  assert.match(noDiffText, /repo\/src\/app\.js\s+\+3 \/ -1\s+\(edit_file\)/);
  assert.match(noDiffText, /> repo\/README\.md\s+\+1 \/ -0\s+\(write_file\) \[REVERTED\]/);
  assert.doesNotMatch(noDiffText, /--- Unified Diff ---/);

  const diffText = stripAnsi(renderReviewView(snapshots, 0, true).join('\n'));
  assert.match(diffText, /--- Unified Diff ---/);
  assert.match(diffText, /@@ -1,2 \+1,4 @@/);
  assert.match(diffText, /-old/);
  assert.match(diffText, /\+new/);
});
