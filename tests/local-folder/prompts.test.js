// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PROMPTS, getPrompt, listPrompts } from '../../src/local-folder/prompts.js';

describe('local-folder prompts', () => {
  it('lists all frozen prompt definitions in MCP prompts/list shape', () => {
    const listed = listPrompts();
    assert.equal(listed.length, PROMPTS.length);
    assert.deepEqual(
      listed.map((p) => p.name),
      ['review_diff', 'summarize_mount', 'explain_symbol']
    );
    for (const p of listed) {
      assert.equal(typeof p.title, 'string');
      assert.equal(typeof p.description, 'string');
      assert.ok(Array.isArray(p.arguments));
    }
  });

  it('renders review_diff with and without optional ref', () => {
    const withoutRef = getPrompt('review_diff', { mount: 'repo' });
    assert.equal(withoutRef.messages.length, 1);
    assert.equal(withoutRef.messages[0].role, 'user');
    assert.match(withoutRef.messages[0].content.text, /mount "repo"/);
    assert.doesNotMatch(withoutRef.messages[0].content.text, /against /);

    const withRef = getPrompt('review_diff', { mount: 'repo', ref: 'HEAD~1' });
    assert.match(withRef.messages[0].content.text, /against HEAD~1/);
    assert.match(withRef.messages[0].content.text, /with ref "HEAD~1"/);
  });

  it('renders summarize_mount and explain_symbol and truncates overly long arguments at 500 chars', () => {
    const sum = getPrompt('summarize_mount', { mount: 'docs' });
    assert.match(sum.messages[0].content.text, /mount "docs"/);

    const longSym = 'A'.repeat(700);
    const exp = getPrompt('explain_symbol', { mount: 'repo', path: 'src/index.js', symbol: longSym });
    assert.match(exp.messages[0].content.text, /repo\/src\/index\.js/);
    assert.ok(exp.messages[0].content.text.includes('A'.repeat(500)));
    assert.equal(exp.messages[0].content.text.includes('A'.repeat(501)), false);
  });

  it('rejects unknown prompts and missing or blank required arguments', () => {
    assert.throws(() => getPrompt('nonexistent_prompt', {}), /Unknown prompt "nonexistent_prompt"/);
    assert.throws(() => getPrompt('review_diff', {}), /Missing required argument "mount"/);
    assert.throws(() => getPrompt('review_diff', { mount: '   ' }), /Missing required argument "mount"/);
    assert.throws(
      () => getPrompt('explain_symbol', { mount: 'repo', path: 'a.js' }),
      /Missing required argument "symbol"/
    );
  });
});
