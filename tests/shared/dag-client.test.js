// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderWorkflowDag, updateRunStatuses } from '../../src/shared/dag-client.js';

/**
 * Minimal DOM stub sufficient to exercise `renderWorkflowDag` and `updateRunStatuses`.
 */
function createDomStub() {
  const prevAbort = globalThis.AbortController;
  const prevElement = globalThis.Element;
  class StubElement {}
  globalThis.Element = /** @type {any} */ (StubElement);

  const makeNode = (/** @type {string} */ stepId, /** @type {string} */ tool, /** @type {boolean} */ hasWhen) => {
    /** @type {Set<string>} */
    const classes = new Set(['lmcp-dag-node', 'lmcp-dag-status-idle']);
    /** @type {Record<string, string>} */
    const attrs = {
      'data-step-id': stepId,
      'data-tool': tool,
      'data-has-when': hasWhen ? '1' : '0',
      'aria-label': `${stepId} (${tool}) — idle`,
    };
    const pillEl = { textContent: hasWhen ? 'when' : 'idle' };
    return {
      pillEl,
      attrs,
      classes,
      getAttribute: (/** @type {string} */ k) => (Object.hasOwn(attrs, k) ? attrs[k] : null),
      setAttribute: (/** @type {string} */ k, /** @type {string} */ v) => {
        attrs[k] = v;
      },
      classList: {
        toggle: (/** @type {string} */ cls, /** @type {boolean} */ force) => {
          if (force) classes.add(cls);
          else classes.delete(cls);
        },
        contains: (/** @type {string} */ cls) => classes.has(cls),
      },
      querySelector: (/** @type {string} */ sel) => (sel === '.lmcp-dag-pill' ? pillEl : null),
    };
  };

  const nodes = [makeNode('s1', 'folder_list', false), makeNode('s2', 'ssh_exec', true)];
  let html = '';
  const container = /** @type {any} */ ({
    set innerHTML(val) {
      html = val;
    },
    get innerHTML() {
      return html;
    },
    querySelector: () => null,
    querySelectorAll: (/** @type {string} */ sel) => (sel === '.lmcp-dag-node[data-step-id]' ? nodes : []),
    addEventListener: () => {},
  });

  return {
    container,
    nodes,
    getHtml: () => html,
    restore: () => {
      globalThis.AbortController = prevAbort;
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
    const html = dom.getHtml();
    assert.match(html, /class="btn btn-sm"/);
    assert.equal(html.includes('class="btn sm"'), false);

    updateRunStatuses(dom.container, {
      s1: { status: 'succeeded' },
      s2: { status: 'skipped' },
    });

    assert.equal(dom.nodes[0].classList.contains('lmcp-dag-status-succeeded'), true);
    assert.equal(dom.nodes[0].classList.contains('lmcp-dag-status-idle'), false);
    assert.equal(dom.nodes[0].pillEl.textContent, 'succeeded');
    assert.equal(dom.nodes[0].attrs['aria-label'], 's1 (folder_list) — succeeded');

    assert.equal(dom.nodes[1].classList.contains('lmcp-dag-status-skipped'), true);
    assert.equal(dom.nodes[1].pillEl.textContent, 'when · skipped');
    assert.equal(dom.nodes[1].attrs['aria-label'], 's2 (ssh_exec) — skipped');

    res.destroy();
  } finally {
    dom.restore();
  }
});
