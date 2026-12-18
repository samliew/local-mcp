// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import stripAnsi from 'strip-ansi';
import { renderReviewView } from '../../src/shared/tui/views/review.js';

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
