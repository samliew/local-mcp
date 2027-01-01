// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  compileFastPathPlan,
  findNodeByRef,
  parseAriaNodes,
  resolveAriaMatch,
  SessionElementRefRegistry,
  STALE_ELEMENT_REF,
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

  it('tracks monotonic non-reusable element IDs backed by LRUCache and emits STALE_ELEMENT_REF on replaced/detached/evicted nodes', () => {
    const registry = new SessionElementRefRegistry({ maxEntries: 5 });

    const snap1 = [
      '- button "Delete account" [ref=e1]',
      '- textbox "Email" [ref=e2]',
      '- button "Cancel" [ref=e3]',
    ].join('\n');
    const first = registry.registerSnapshot(snap1, 'https://app.example/settings');
    assert.deepEqual(
      first.map((e) => e.elementId),
      [1, 2, 3]
    );
    assert.equal(registry.nextElementId, 4);

    // DOM mutates: e1 is replaced with a different action, e3 is detached, e2 is unchanged
    const snap2 = ['- button "Confirm Payment" [ref=e1]', '- textbox "Email" [ref=e2]'].join('\n');
    const second = registry.registerSnapshot(snap2, 'https://app.example/settings');
    const newConfirm = second.find((e) => e.name === 'Confirm Payment');
    const emailEntry = second.find((e) => e.name === 'Email');
    assert.equal(newConfirm?.elementId, 4, 'Replaced DOM node must receive a new monotonic ID');
    assert.equal(emailEntry?.elementId, 2, 'Unchanged DOM node keeps its ID');
    assert.equal(registry.nextElementId, 5);

    // Old monotonic ID el-1 must NEVER bind to "Confirm Payment"
    const staleOldId = registry.verifyToolCall('browser_click', { ref: 'el-1' });
    assert.equal(staleOldId.ok, false);
    if (!staleOldId.ok) {
      assert.equal(staleOldId.code, STALE_ELEMENT_REF);
      assert.ok(staleOldId.remediation_hint.length > 0);
    }

    // Detached raw ref e3 fails with STALE_ELEMENT_REF
    const detached = registry.verifyToolCall('browser_click', { ref: 'e3' });
    assert.equal(detached.ok, false);
    if (!detached.ok) assert.equal(detached.code, STALE_ELEMENT_REF);

    // New monotonic ID el-4 succeeds; old generation constraint on e1 fails
    const freshOk = registry.verifyToolCall('browser_click', { ref: 'el-4' });
    assert.equal(freshOk.ok, true);
    const genMismatch = registry.verifyToolCall('browser_click', { ref: 'e1', expectedGeneration: 1 });
    assert.equal(genMismatch.ok, false);

    // browser_fill_form checks every field ref
    const formStale = registry.verifyToolCall('browser_fill_form', {
      fields: [
        { ref: 'el-2', value: 'a@b.com' },
        { ref: 'el-1', value: 'oops' },
      ],
    });
    assert.equal(formStale.ok, false);
    if (!formStale.ok) assert.equal(formStale.code, STALE_ELEMENT_REF);

    // LRUCache bounds memory and monotonically increments IDs without resetting
    const snap3 = [
      '- button "A" [ref=e10]',
      '- button "B" [ref=e11]',
      '- button "C" [ref=e12]',
      '- button "D" [ref=e13]',
    ].join('\n');
    const third = registry.registerSnapshot(snap3, 'https://app.example/next');
    assert.deepEqual(
      third.map((e) => e.elementId),
      [5, 6, 7, 8]
    );
    assert.equal(registry.getById(3), null, 'Least-recently-used entry evicted once LRUCache maxEntries exceeded');
    const evictedRef = registry.verifyRef('el-3');
    assert.equal(evictedRef.ok, false);
    if (!evictedRef.ok) assert.equal(evictedRef.code, STALE_ELEMENT_REF);
  });
});
