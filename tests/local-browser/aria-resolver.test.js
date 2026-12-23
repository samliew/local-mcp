// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  compileFastPathPlan,
  findNodeByRef,
  parseAriaNodes,
  resolveAriaMatch,
} from '../../src/local-browser/aria-resolver.js';

describe('ARIA semantic resolver & zero-LLM fast-path compiler', () => {
  const sampleSnapshot = [
    '- heading "Billing Portal" [level=1]',
    '- textbox "Email / Username" [ref=e1]',
    '- textbox "Password" [ref=e2]',
    '- button "Sign in" [ref=e3]',
    '- link "Payments & Billing" [ref=e4]',
    '- link "Download Latest Invoice" [ref=e5]',
    '- button "Download" [ref=e6]',
    '- button "Download" [ref=e7]',
  ].join('\n');

  it('parses ARIA nodes and resolves semantic role+text matches accurately', () => {
    const nodes = parseAriaNodes(sampleSnapshot);
    assert.equal(nodes.length, 7);
    assert.equal(findNodeByRef(sampleSnapshot, 'e3')?.name, 'Sign in');

    const userHit = resolveAriaMatch(sampleSnapshot, { role: 'textbox', text: 'username|email' });
    assert.ok(userHit);
    assert.equal(userHit.ref, 'e1');
    assert.equal(userHit.ambiguous, false);

    const passHit = resolveAriaMatch(sampleSnapshot, { role: 'textbox', text: 'password' });
    assert.equal(passHit?.ref, 'e2');

    const invHit = resolveAriaMatch(sampleSnapshot, { role: 'link|button', text: 'latest invoice' });
    assert.equal(invHit?.ref, 'e5');

    // Ambiguous ties flagged unless explicit index is provided
    const tied = resolveAriaMatch(sampleSnapshot, { role: 'button', text: 'download', exact: true });
    assert.ok(tied);
    assert.equal(tied.ambiguous, true);

    const indexed = resolveAriaMatch(sampleSnapshot, { role: 'button', text: 'download', exact: true, index: 1 });
    assert.equal(indexed?.ref, 'e7');
    assert.equal(indexed?.ambiguous, false);
  });

  it('compiles simple plain-language tasks deterministically and returns null for complex reasoning tasks', () => {
    const loginInvoice = compileFastPathPlan(
      'Login with username {{username}} and password {{password}}, then download the latest invoice from the payments page',
      'https://billing.example.com/login'
    );
    assert.ok(loginInvoice);
    assert.equal(loginInvoice.steps.length, 6);
    assert.equal(loginInvoice.steps[0].tool, 'browser_navigate');
    assert.equal(loginInvoice.steps[1].tool, 'browser_type');
    assert.equal(loginInvoice.steps[1].arguments.text, '{{username}}');
    assert.equal(loginInvoice.steps[2].tool, 'browser_type');
    assert.equal(loginInvoice.steps[2].arguments.text, '{{password}}');
    assert.equal(loginInvoice.steps[3].optional, true);
    assert.equal(loginInvoice.steps[4].match?.text, 'payments');
    assert.equal(loginInvoice.steps[5].tool, 'browser_click');

    // Complex / reasoning instructions must return null so LLM handles them
    assert.equal(compileFastPathPlan('Compare the 3 pricing tiers and select the cheapest annual plan with SSO'), null);
    assert.equal(compileFastPathPlan('Summarize the top 5 news headlines on the homepage'), null);
  });
});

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
