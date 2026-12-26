// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderStructuredDiffHtml } from '../../src/shared/diff-view.js';

test('renderStructuredDiffHtml renders side-by-side split diff with intra-line highlights', () => {
  const oldText = 'const port = 3000;\nconst host = "localhost";\n';
  const newText = 'const port = 8080;\nconst host = "localhost";\n';
  const html = renderStructuredDiffHtml(oldText, newText, { mode: 'split' });

  assert.match(html, /class="table-wrap lmcp-diff"/);
  assert.match(html, /class="diff-table diff-split"/);
  assert.match(html, /<mark class="diff-word-del">3000<\/mark>/);
  assert.match(html, /<mark class="diff-word-add">8080<\/mark>/);
});

test('renderStructuredDiffHtml renders unified diff mode with +/- gutters', () => {
  const html = renderStructuredDiffHtml('line1\nold\nline3\n', 'line1\nnew\nline3\n', { mode: 'unified' });

  assert.match(html, /class="diff-table diff-unified"/);
  assert.match(html, /class="diff-sign mono">-<\/td>/);
  assert.match(html, /class="diff-sign mono">\+<\/td>/);
  assert.match(html, /diff-word-del/);
  assert.match(html, /diff-word-add/);
});

test('renderStructuredDiffHtml collapses large unchanged context blocks', () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const after = before.replace('line 15', 'line 15 MODIFIED');
  const html = renderStructuredDiffHtml(before, after, { mode: 'split', contextLines: 2 });

  assert.match(html, /unchanged lines/);
  assert.match(html, /MODIFIED/);
});

test('renderStructuredDiffHtml enforces maxLines truncation cap', () => {
  const before = Array.from({ length: 50 }, (_, i) => `old ${i}`).join('\n');
  const after = Array.from({ length: 50 }, (_, i) => `new ${i}`).join('\n');
  const html = renderStructuredDiffHtml(before, after, { mode: 'split', maxLines: 10 });

  assert.match(html, /diff truncated at 10 lines/);
});

test('renderStructuredDiffHtml handles identical and binary inputs safely', () => {
  assert.match(renderStructuredDiffHtml('same', 'same'), /No differences/);
  assert.match(renderStructuredDiffHtml('abc\u0000def', 'xyz'), /Binary content cannot be diffed/);
});

test('renderStructuredDiffHtml strictly escapes HTML/XSS payloads', () => {
  const html = renderStructuredDiffHtml('<script>alert("old")</script>', '<img src=x onerror="alert(1)">', {
    mode: 'split',
  });

  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img '), false);
  const withoutMarks = html.replace(/<\/?mark[^>]*>/g, '');
  assert.match(withoutMarks, /&lt;script&gt;/);
  assert.match(withoutMarks, /&lt;img /);
});

test('renderStructuredDiffHtml skips diffWordsWithSpace when line pair exceeds 2000 chars', () => {
  const longOld = `${'a'.repeat(1100)} OLD <tag>`;
  const longNew = `${'a'.repeat(1100)} NEW <img src=x>`;
  const html = renderStructuredDiffHtml(longOld, longNew, { mode: 'split' });

  assert.equal(html.includes('diff-word-del'), false);
  assert.equal(html.includes('diff-word-add'), false);
  assert.match(html, /&lt;tag&gt;/);
  assert.match(html, /&lt;img src=x&gt;/);
});

test('renderStructuredDiffHtml caches modified pairs in unified mode with multi-line blocks', () => {
  const html = renderStructuredDiffHtml('alpha old1\nbeta old2\ngamma\n', 'alpha new1\nbeta new2\ngamma\n', {
    mode: 'unified',
  });
  assert.match(html, /<mark class="diff-word-del">old1<\/mark>/);
  assert.match(html, /<mark class="diff-word-del">old2<\/mark>/);
  assert.match(html, /<mark class="diff-word-add">new1<\/mark>/);
  assert.match(html, /<mark class="diff-word-add">new2<\/mark>/);
});
