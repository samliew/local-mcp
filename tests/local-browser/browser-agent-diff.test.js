// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAriaSnapshotDelta,
  computeFrameHashHex,
  convertHtmlForExtract,
} from '../../src/local-browser/browser-agent.js';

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

describe('browser-agent extract & xxhash helpers', () => {
  it('converts HTML into reader text and GFM markdown', async () => {
    const html = `<!doctype html><html><head><title>Demo Article</title></head>
      <body><article><h1>Hello World</h1><p>This is a meaningful article body with enough words to pass readability extraction cleanly.</p>
      <table><thead><tr><th>Col</th></tr></thead><tbody><tr><td>Val</td></tr></tbody></table></article></body></html>`;
    const reader = await convertHtmlForExtract(html, 'https://example.com/post', 'reader', 5000);
    assert.match(reader.content, /meaningful article body/i);
    assert.equal(reader.truncated, false);

    const md = await convertHtmlForExtract(html, 'https://example.com/post', 'markdown', 5000);
    assert.match(md.content, /meaningful article body/i);
    assert.match(md.content, /\|\s*Col\s*\|/);
  });

  it('hashes identical frame buffers identically with xxhash-wasm', async () => {
    const a = await computeFrameHashHex(Buffer.from('frame-bytes-123'));
    const b = await computeFrameHashHex(Buffer.from('frame-bytes-123'));
    const c = await computeFrameHashHex(Buffer.from('frame-bytes-456'));
    assert.ok(a && typeof a === 'string');
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});
