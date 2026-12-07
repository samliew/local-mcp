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
