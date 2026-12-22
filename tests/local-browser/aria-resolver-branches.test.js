// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  compileFastPathPlan,
  findNodeByRef,
  parseAriaNodes,
  resolveAriaMatch,
} from '../../src/local-browser/aria-resolver.js';

const SNAPSHOT = [
  '- document',
  '  - textbox "Email address" [ref=e1]: user@example.com',
  '  - textbox "Password" [ref=e2]',
  '  - button "Sign in" [ref=e3]',
  '  - link "Download Latest Invoice" [ref=e4] [cursor=pointer]',
  '  - link "Download Old Invoice" [ref=e5]',
  '  - generic [ref=e6]: Unquoted trailing text',
  '  - button "Submit" [ref=e7]',
  '  - button "Submit" [ref=e8]',
].join('\n');

describe('aria-resolver branch coverage', () => {
  it('covers parseAriaNodes, findNodeByRef, and resolveAriaMatch scoring, exact, index, and ambiguity', () => {
    const nodes = parseAriaNodes(SNAPSHOT);
    assert.equal(nodes.length, 8);
    assert.equal(nodes[5].name, 'Unquoted trailing text');

    assert.equal(findNodeByRef(SNAPSHOT, ''), null);
    assert.equal(findNodeByRef(SNAPSHOT, 'missing'), null);
    assert.equal(findNodeByRef(SNAPSHOT, 'e3')?.name, 'Sign in');

    // Empty / invalid match specs
    assert.equal(resolveAriaMatch(SNAPSHOT, /** @type {any} */ (null)), null);
    assert.equal(resolveAriaMatch('no refs here', { role: 'button' }), null);
    assert.equal(resolveAriaMatch(SNAPSHOT, {}), null);

    // Role-only match
    const roleOnly = resolveAriaMatch(SNAPSHOT, { role: 'textbox' });
    assert.equal(roleOnly?.ref, 'e1');
    assert.equal(roleOnly?.ambiguous, true);

    // Exact match vs non-exact startsWith / includes / multi-word / rawLine
    assert.equal(resolveAriaMatch(SNAPSHOT, { role: 'button', text: 'sign in', exact: true })?.ref, 'e3');
    assert.equal(resolveAriaMatch(SNAPSHOT, { role: 'button', text: 'sign', exact: true }), null);
    assert.equal(resolveAriaMatch(SNAPSHOT, { role: 'link', text: 'latest invoice' })?.ref, 'e4');
    assert.equal(resolveAriaMatch(SNAPSHOT, { role: 'link', text: 'download invoice' })?.ref, 'e4');
    assert.equal(resolveAriaMatch(SNAPSHOT, { role: 'link', text: 'cursor=pointer' })?.ref, 'e4');
    assert.equal(resolveAriaMatch(SNAPSHOT, { text: 'old' })?.ref, 'e5');

    // Indexed match & out-of-bounds index
    const secondSubmit = resolveAriaMatch(SNAPSHOT, { role: 'button', text: 'submit', index: 1 });
    assert.equal(secondSubmit?.ref, 'e8');
    assert.equal(secondSubmit?.ambiguous, false);
    assert.equal(resolveAriaMatch(SNAPSHOT, { role: 'button', text: 'submit', index: 99 }), null);
  });

  it('covers compileFastPathPlan across all supported clauses and bailout conditions', () => {
    // Bailouts: empty, too long, complex verb, too many clauses, unrecognized clause
    assert.equal(compileFastPathPlan(''), null);
    assert.equal(compileFastPathPlan('a'.repeat(501)), null);
    assert.equal(compileFastPathPlan('Compare the cheapest prices on the page'), null);
    assert.equal(compileFastPathPlan(Array(9).fill('click Next').join('; ')), null);
    assert.equal(compileFastPathPlan('do something completely unrecognizable'), null);

    // Full multi-clause fast path covering every regex branch
    const plan = compileFastPathPlan(
      [
        'go to https://example.com/login',
        'login with username "alice" and password \'secret\'',
        'type "hello" into the Search field',
        'fill the Notes field with "abc"',
        'download the latest invoice from the Billing page',
        'download receipt',
        'click on the Submit button',
        'wait 2 seconds',
      ].join('; '),
      'https://example.com'
    );
    assert.ok(plan);
    assert.ok(plan.steps.length >= 10);

    // Wait for text clause
    const waitText = compileFastPathPlan('wait for "Success"');
    assert.deepEqual(waitText?.steps, [{ tool: 'browser_wait_for', arguments: { text: 'Success' } }]);
  });
});
