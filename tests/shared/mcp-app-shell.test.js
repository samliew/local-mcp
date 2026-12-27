// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  appendKv,
  canMutate,
  clearEl,
  el,
  extractStructured,
  renderReadOnlyNotice,
  setBadge,
  fmtBytes,
} from '../../src/shared/mcp-app-shell.js';

/**
 * Creates a minimal fake DOM element for headless unit testing of mcp-app-shell helpers.
 *
 * @param {string} tag
 */
function makeFakeNode(tag) {
  /** @type {Set<string>} */
  const classes = new Set();
  /** @type {Record<string, string>} */
  const attrs = {};
  /** @type {Array<{ type: string, fn: Function }>} */
  const listeners = [];
  /** @type {any[]} */
  const children = [];
  return {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    disabled: false,
    children,
    listeners,
    attrs,
    get firstChild() {
      return children[0] ?? null;
    },
    appendChild(/** @type {any} */ child) {
      children.push(child);
      return child;
    },
    removeChild(/** @type {any} */ child) {
      const idx = children.indexOf(child);
      if (idx !== -1) children.splice(idx, 1);
      return child;
    },
    setAttribute(/** @type {string} */ k, /** @type {string} */ v) {
      attrs[k] = v;
    },
    addEventListener(/** @type {string} */ type, /** @type {Function} */ fn) {
      listeners.push({ type, fn });
    },
    classList: {
      add(/** @type {string} */ c) {
        classes.add(c);
      },
      remove(/** @type {string} */ c) {
        classes.delete(c);
      },
      toggle(/** @type {string} */ c, /** @type {boolean} */ force) {
        if (force) classes.add(c);
        else classes.delete(c);
      },
      contains(/** @type {string} */ c) {
        return classes.has(c);
      },
    },
  };
}

describe('mcp-app-shell pure and DOM helpers', () => {
  it('extractStructured handles structuredContent, JSON text blocks, plain text blocks, and invalid inputs', () => {
    assert.equal(extractStructured(null), null);
    assert.equal(extractStructured('string'), null);
    assert.deepEqual(extractStructured({ structuredContent: { ok: true, count: 3 } }), { ok: true, count: 3 });
    assert.deepEqual(extractStructured({ content: [{ type: 'text', text: '{"hello":"world"}' }] }), {
      hello: 'world',
    });
    assert.deepEqual(extractStructured({ content: [{ type: 'text', text: 'plain output' }] }), {
      text: 'plain output',
    });
    assert.equal(extractStructured({ content: [{ type: 'image', data: 'abc' }] }), null);
  });

  it('canMutate enforces localhost, readOnlyMode, globalReadOnly, readOnly, and toolProfile', () => {
    assert.equal(canMutate(null), false);
    assert.equal(canMutate({ isLocalhost: false }), false);
    assert.equal(canMutate({ isLocalhost: true, readOnlyMode: true }), false);
    assert.equal(canMutate({ isLocalhost: true, globalReadOnly: true }), false);
    assert.equal(canMutate({ isLocalhost: true, readOnly: true }), false);
    assert.equal(canMutate({ isLocalhost: true, toolProfile: 'readonly' }), false);
    assert.equal(canMutate({ isLocalhost: true, readOnlyMode: false, toolProfile: 'full' }), true);
  });

  it('setBadge and renderReadOnlyNotice update element state accurately', () => {
    const badge = /** @type {any} */ (makeFakeNode('span'));
    setBadge(null, 'ignored');
    setBadge(badge, 'Running', 'ok');
    assert.equal(badge.textContent, 'Running');
    assert.equal(badge.className, 'badge ok');
    setBadge(badge, 'Idle');
    assert.equal(badge.className, 'badge');

    const notice = /** @type {any} */ (makeFakeNode('div'));
    renderReadOnlyNotice(null, { isLocalhost: false });
    renderReadOnlyNotice(notice, { isLocalhost: false, dashboardUrl: 'http://127.0.0.1:8933' });
    assert.match(notice.textContent, /non-loopback|tunnel/i);
    assert.equal(notice.className, 'notice warn');

    renderReadOnlyNotice(notice, { isLocalhost: true, toolProfile: 'readonly' });
    assert.match(notice.textContent, /Read-only access key/i);

    renderReadOnlyNotice(notice, { isLocalhost: true, readOnly: true });
    assert.match(notice.textContent, /Read-Only Mode is ON/i);

    renderReadOnlyNotice(notice, { isLocalhost: true, readOnly: false });
    assert.equal(notice.classList.contains('hidden'), true);
  });

  it('el, clearEl, and appendKv build safe DOM trees without innerHTML', () => {
    const prevDoc = globalThis.document;
    globalThis.document = /** @type {any} */ ({
      createElement: (/** @type {string} */ tag) => makeFakeNode(tag),
      createTextNode: (/** @type {string} */ text) => ({ nodeType: 3, textContent: text }),
    });
    try {
      let clicked = false;
      const btn = /** @type {any} */ (
        el(
          'button',
          {
            className: 'btn',
            disabled: false,
            'data-id': '42',
            hidden: true,
            onClick: () => {
              clicked = true;
            },
          },
          ['Run', null, undefined]
        )
      );
      assert.equal(btn.className, 'btn');
      assert.equal(btn.attrs['data-id'], '42');
      assert.equal(btn.attrs.hidden, '');
      assert.equal(btn.children.length, 1);
      assert.equal(btn.children[0].textContent, 'Run');
      assert.equal(btn.listeners[0].type, 'click');
      btn.listeners[0].fn();
      assert.equal(clicked, true);

      const grid = /** @type {any} */ (makeFakeNode('div'));
      appendKv(grid, 'Status', 'OK');
      assert.equal(grid.children.length, 1);
      clearEl(grid);
      assert.equal(grid.children.length, 0);
    } finally {
      globalThis.document = prevDoc;
    }
  });
});

describe('fmtBytes', () => {
  it('formats byte counts cleanly across B, KB, MB, and GB', () => {
    assert.equal(fmtBytes(0), '0 B');
    assert.equal(fmtBytes(null), '0 B');
    assert.equal(fmtBytes(512), '512 B');
    assert.equal(fmtBytes(2048), '2 KB');
    assert.equal(fmtBytes(1.5 * 1024 * 1024), '1.5 MB');
    assert.equal(fmtBytes(2.25 * 1024 * 1024 * 1024), '2.25 GB');
  });
});
