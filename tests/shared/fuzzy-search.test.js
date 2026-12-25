// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fuzzySearchItems, highlightRangesHtml } from '../../src/shared/fuzzy-search.js';

const esc = (/** @type {string} */ s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

describe('fuzzySearchItems and highlightRangesHtml', () => {
  const sampleTools = [
    { name: 'kill_terminal_session', desc: 'Stop a running PTY terminal session' },
    { name: 'db_query', desc: 'Run a read-only SQL query against a database' },
    { name: 'browser_navigate', desc: 'Navigate the browser to a URL' },
    { name: 'read_file', desc: 'Read text contents from a mounted folder' },
  ];

  it('returns all items up to limit on empty query', () => {
    const res = fuzzySearchItems('', sampleTools, (t) => t.name, { limit: 2 });
    assert.equal(res.length, 2);
    assert.equal(res[0].item.name, 'kill_terminal_session');
    assert.equal(res[0].ranges, null);
  });

  it('matches typo-tolerant queries and ranks exact/prefix matches highest', () => {
    const typo = fuzzySearchItems('kill termnal', sampleTools, (t) => `${t.name} ${t.desc}`, {
      getPrimary: (t) => t.name,
    });
    assert.ok(typo.length >= 1, 'Expected typo query "kill termnal" to match');
    assert.equal(typo[0].item.name, 'kill_terminal_session');

    const dbTypo = fuzzySearchItems('db qury', sampleTools, (t) => `${t.name} ${t.desc}`, {
      getPrimary: (t) => t.name,
    });
    assert.ok(dbTypo.length >= 1, 'Expected typo query "db qury" to match');
    assert.equal(dbTypo[0].item.name, 'db_query');

    const exact = fuzzySearchItems('read_file', sampleTools, (t) => `${t.name} ${t.desc}`, {
      getPrimary: (t) => t.name,
    });
    assert.equal(exact[0].item.name, 'read_file');
  });

  it('highlightRangesHtml wraps matched spans and escapes HTML safely', () => {
    const html = highlightRangesHtml('<script>alert(1)</script>', [1, 7], esc);
    assert.equal(html, '&lt;<mark class="fuzzy-hl">script</mark>&gt;alert(1)&lt;/script&gt;');
    assert.equal(highlightRangesHtml('<b>plain</b>', null, esc), '&lt;b&gt;plain&lt;/b&gt;');
  });
});
