// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildAriaSnapshotDelta } from '../../src/local-browser/browser-agent.js';

describe('browser-agent buildAriaSnapshotDelta', () => {
  it('returns full snapshot when prev is empty or forceFull is true', () => {
    const snap = Array.from({ length: 20 }, (_, i) => `- button "Item ${i}" [ref=e${i}]`).join('\n');
    const first = buildAriaSnapshotDelta('', snap);
    assert.equal(first.mode, 'full');
    assert.equal(first.text, snap);
    assert.equal(first.savedChars, 0);

    const forced = buildAriaSnapshotDelta(snap, snap, { forceFull: true });
    assert.equal(forced.mode, 'full');
    assert.equal(forced.text, snap);
  });

  it('returns unchanged marker when consecutive snapshots are identical', () => {
    const snap = Array.from({ length: 20 }, (_, i) => `- link "Row ${i}" [ref=e${i}]`).join('\n');
    const res = buildAriaSnapshotDelta(snap, snap);
    assert.equal(res.mode, 'unchanged');
    assert.match(res.text, /unchanged/i);
    assert.ok(res.savedChars > 0);
  });

  it('returns compact unified diff for small incremental page updates', () => {
    const baseLines = Array.from({ length: 30 }, (_, i) => `- button "Action ${i}" [ref=e${i}]`);
    const prev = baseLines.join('\n');
    const nextLines = [...baseLines];
    nextLines[15] = '- button "Action 15 (Selected)" [ref=e15]';
    const next = nextLines.join('\n');

    const res = buildAriaSnapshotDelta(prev, next);
    assert.equal(res.mode, 'diff');
    assert.match(res.text, /^@@ /);
    assert.match(res.text, /\+.*Action 15 \(Selected\)/);
    assert.ok(res.savedChars > 200);
  });

  it('falls back to full snapshot when churn exceeds maxDiffRatio', () => {
    const prev = Array.from({ length: 10 }, (_, i) => `- text "Old ${i}"`).join('\n');
    const next = Array.from({ length: 10 }, (_, i) => `- button "Completely New ${i}" [ref=n${i}]`).join('\n');
    const res = buildAriaSnapshotDelta(prev, next);
    assert.equal(res.mode, 'full');
    assert.equal(res.text, next);
    assert.equal(res.savedChars, 0);
  });
});
