// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderWorkflowDag, updateRunStatuses } from '../../src/shared/dag-client.js';
import { FakeElement } from '../helpers/dom-harness.js';

/**
 * Minimal DOM stub built on the shared `FakeElement` harness to exercise
 * `renderWorkflowDag` and `updateRunStatuses`.
 */
function createDomStub() {
  const prevElement = globalThis.Element;
  globalThis.Element = /** @type {any} */ (FakeElement);

  const makeNode = (/** @type {string} */ stepId, /** @type {string} */ tool, /** @type {boolean} */ hasWhen) => {
    const pillEl = new FakeElement({
      tagName: 'span',
      classes: ['lmcp-dag-pill'],
      textContent: hasWhen ? 'when' : 'idle',
    });
    const node = new FakeElement({
      tagName: 'button',
      classes: ['lmcp-dag-node', 'lmcp-dag-status-idle'],
      attrs: {
        'data-step-id': stepId,
        'data-tool': tool,
        'data-has-when': hasWhen ? '1' : '0',
        'aria-label': `${stepId} (${tool}) — idle`,
      },
    });
    node.appendChild(pillEl);
    node._queryMap.set('.lmcp-dag-pill', pillEl);
    return { node, pillEl };
  };

  const nodeEntries = [makeNode('s1', 'folder_list', false), makeNode('s2', 'ssh_exec', true)];
  const nodes = nodeEntries.map((entry) => entry.node);
  const container = new FakeElement({ tagName: 'div' });
  container._queryAllMap.set('.lmcp-dag-node[data-step-id]', nodes);

  return {
    container: /** @type {any} */ (container),
    nodes,
    pills: nodeEntries.map((entry) => entry.pillEl),
    getHtml: () => container.innerHTML,
    restore: () => {
      globalThis.Element = prevElement;
    },
  };
}

test('renderWorkflowDag uses btn-sm classes and updateRunStatuses updates pills and aria-label', () => {
  const dom = createDomStub();
  try {
    const res = renderWorkflowDag(dom.container, {
      name: 'Test Flow',
      steps: [
        { id: 's1', tool: 'folder_list' },
        { id: 's2', tool: 'ssh_exec', dependsOn: ['s1'], when: 'steps.s1.ok' },
      ],
    });
    assert.ok(res);
    assert.equal(typeof res.destroy, 'function');
    const html = dom.getHtml();
    assert.match(html, /class="btn btn-sm"/);
    assert.equal(html.includes('class="btn sm"'), false);

    updateRunStatuses(dom.container, {
      s1: { status: 'succeeded' },
      s2: { status: 'skipped' },
    });

    assert.equal(dom.nodes[0].classList.contains('lmcp-dag-status-succeeded'), true);
    assert.equal(dom.nodes[0].classList.contains('lmcp-dag-status-idle'), false);
    assert.equal(dom.pills[0].textContent, 'succeeded');
    assert.equal(dom.nodes[0].getAttribute('aria-label'), 's1 (folder_list) — succeeded');

    assert.equal(dom.nodes[1].classList.contains('lmcp-dag-status-skipped'), true);
    assert.equal(dom.pills[1].textContent, 'when · skipped');
    assert.equal(dom.nodes[1].getAttribute('aria-label'), 's2 (ssh_exec) — skipped');

    res.destroy();
  } finally {
    dom.restore();
  }
});
