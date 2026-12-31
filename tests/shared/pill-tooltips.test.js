// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const SHELL_CLIENT_PATH = path.resolve(process.cwd(), 'src/shared/client/dashboard-shell-client.js');
const COMMON_SCSS_PATH = path.resolve(process.cwd(), 'src/shared/css/common.scss');

/**
 * Extracts the `initLongPressTooltips` IIFE from `dashboard-shell-client.js`.
 *
 * @returns {string}
 */
function extractTooltipIife() {
  const src = fs.readFileSync(SHELL_CLIENT_PATH, 'utf8');
  const start = src.indexOf('(function initLongPressTooltips()');
  assert.ok(start !== -1, 'Could not find initLongPressTooltips IIFE');
  const endMarker = '\n  })();';
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1, 'Could not find end of initLongPressTooltips IIFE');
  return src.slice(start, end + endMarker.length);
}

/**
 * Creates a minimal DOM + timer harness to exercise `initLongPressTooltips`.
 */
function createTooltipHarness() {
  /** @type {Map<string, Array<(ev: any) => void>>} */
  const docListeners = new Map();
  /** @type {Map<string, Array<(ev: any) => void>>} */
  const winListeners = new Map();
  /** @type {Map<number, { fn: () => void, ms: number }>} */
  const timers = new Map();
  let nextTimerId = 1;

  class MockNode {
    constructor() {
      /** @type {MockElement | null} */
      this.parentElement = null;
      this.isConnected = true;
    }
    /** @param {any} node */
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement || null;
      }
      return false;
    }
  }

  class MockClassList {
    /** @param {string[]} initial */
    constructor(initial = []) {
      this._set = new Set(initial);
    }
    /** @param {string} cls */
    contains(cls) {
      return this._set.has(cls);
    }
    /** @param {...string} classes */
    add(...classes) {
      for (const c of classes) this._set.add(c);
    }
    /** @param {...string} classes */
    remove(...classes) {
      for (const c of classes) this._set.delete(c);
    }
  }

  class MockElement extends MockNode {
    /**
     * @param {string} tagName
     * @param {{
     *   id?: string,
     *   classes?: string[],
     *   attrs?: Record<string, string>,
     *   textContent?: string,
     *   scrollWidth?: number,
     *   clientWidth?: number,
     *   children?: MockElement[],
     * }} [opts]
     */
    constructor(tagName, opts = {}) {
      super();
      this.tagName = tagName.toUpperCase();
      this.id = opts.id || '';
      this.classList = new MockClassList(opts.classes || []);
      /** @type {Map<string, string>} */
      this._attrs = new Map(Object.entries(opts.attrs || {}));
      this.textContent = opts.textContent || '';
      this.scrollWidth = opts.scrollWidth ?? 100;
      this.clientWidth = opts.clientWidth ?? 100;
      /** @type {MockElement[]} */
      this.children = [];
      this.style = {
        left: '',
        top: '',
        /** @type {Record<string, string>} */
        _vars: {},
        /** @param {string} k @param {string} v */
        setProperty(k, v) {
          this._vars[k] = v;
        },
      };
      this.popoverShown = false;
      /** @type {MockElement | null} */
      this.control = null;
      for (const child of opts.children || []) {
        this.appendChild(child);
      }
    }
    /** @param {MockElement} child */
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    /** @param {string} k */
    getAttribute(k) {
      return this._attrs.has(k) ? /** @type {string} */ (this._attrs.get(k)) : null;
    }
    /** @param {string} k @param {string} v */
    setAttribute(k, v) {
      this._attrs.set(k, String(v));
    }
    /** @param {string} k */
    removeAttribute(k) {
      this._attrs.delete(k);
    }
    /** @param {string} k */
    hasAttribute(k) {
      return this._attrs.has(k);
    }
    getBoundingClientRect() {
      return { left: 10, top: 100, right: 110, bottom: 130, width: 100, height: 30 };
    }
    showPopover() {
      this.popoverShown = true;
    }
    hidePopover() {
      this.popoverShown = false;
    }
    /**
     * @param {string} selector
     * @returns {boolean}
     */
    matches(selector) {
      return selector
        .split(',')
        .map((s) => s.trim())
        .some((part) => {
          if (part.startsWith('.')) return this.classList.contains(part.slice(1));
          const attrMatch = part.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
          if (attrMatch) {
            const [, name, val] = attrMatch;
            if (val === undefined) return this.hasAttribute(name);
            return this.getAttribute(name) === val;
          }
          const tagAttr = part.match(/^([a-z]+)\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
          if (tagAttr) {
            const [, tag, name, val] = tagAttr;
            if (this.tagName !== tag.toUpperCase()) return false;
            return val === undefined ? this.hasAttribute(name) : this.getAttribute(name) === val;
          }
          return this.tagName === part.toUpperCase();
        });
    }
    /**
     * @param {string} selector
     * @returns {MockElement | null}
     */
    closest(selector) {
      /** @type {MockElement | null} */
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    /**
     * @param {string} selector
     * @returns {MockElement | null}
     */
    querySelector(selector) {
      for (const child of this.children) {
        if (child.matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
    /**
     * @param {string} selector
     * @returns {MockElement[]}
     */
    querySelectorAll(selector) {
      /** @type {MockElement[]} */
      const out = [];
      const walk = (/** @type {MockElement} */ el) => {
        for (const child of el.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  const tip = new MockElement('div', { id: 'lmcp-longpress-tooltip', classes: ['lmcp-tooltip'] });

  const doc = {
    /** @param {string} id */
    getElementById(id) {
      return id === 'lmcp-longpress-tooltip' ? tip : null;
    },
    /** @returns {MockElement[]} */
    querySelectorAll() {
      return [];
    },
    /** @param {string} type @param {(ev: any) => void} fn */
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const win = {
    innerWidth: 1024,
    innerHeight: 768,
    visualViewport: { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0 },
    /** @param {string} type @param {(ev: any) => void} fn */
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    Node: MockNode,
    Element: MockElement,
    HTMLElement: MockElement,
    Date,
    Math,
    Set,
    /** @param {() => void} fn @param {number} [ms] */
    setTimeout(fn, ms = 0) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    /** @param {number | null} id */
    clearTimeout(id) {
      if (id !== null && id !== undefined) timers.delete(id);
    },
  };

  vm.runInNewContext(extractTooltipIife(), sandbox, { filename: 'initLongPressTooltips.js' });

  /**
   * @param {string} type
   * @param {Record<string, any>} ev
   */
  function dispatchDoc(type, ev) {
    const handlers = docListeners.get(type) || [];
    for (const fn of handlers) fn({ preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...ev });
  }

  /** @param {string} type */
  function dispatchWin(type) {
    const handlers = winListeners.get(type) || [];
    for (const fn of handlers) fn({});
  }

  function flushTimers() {
    const pending = [...timers.entries()];
    timers.clear();
    for (const [, entry] of pending) entry.fn();
  }

  return { MockElement, tip, dispatchDoc, dispatchWin, flushTimers };
}

describe('Dashboard pill tooltip behavior', () => {
  it('preserves the letter "s" and collapses whitespace in fallback tooltip text', () => {
    const h = createTooltipHarness();
    const pill = new h.MockElement('span', {
      classes: ['pill'],
      textContent: '  Access   sessions \n status  ',
      scrollWidth: 200,
      clientWidth: 80,
    });

    h.dispatchDoc('pointerover', { pointerType: 'mouse', target: pill });
    h.flushTimers();

    assert.equal(h.tip.classList.contains('show'), true);
    assert.equal(h.tip.textContent, 'Access sessions status');
  });

  it('shows desktop hover tooltip only for truncated pills when no explicit tooltip is set', () => {
    const h = createTooltipHarness();
    const normalPill = new h.MockElement('span', {
      classes: ['pill'],
      textContent: 'Enabled',
      scrollWidth: 60,
      clientWidth: 80,
    });

    h.dispatchDoc('pointerover', { pointerType: 'mouse', target: normalPill });
    h.flushTimers();
    assert.equal(h.tip.classList.contains('show'), false);

    const truncatedPill = new h.MockElement('span', {
      classes: ['pill'],
      textContent: 'macro_very_long_workflow_name',
      scrollWidth: 220,
      clientWidth: 100,
    });
    h.dispatchDoc('pointerover', { pointerType: 'mouse', target: truncatedPill });
    h.flushTimers();
    assert.equal(h.tip.classList.contains('show'), true);
    assert.equal(h.tip.textContent, 'macro_very_long_workflow_name');
  });

  it('treats <label class="pill"> wrapping a checkbox as interactive on desktop click', () => {
    const h = createTooltipHarness();
    const input = new h.MockElement('input', { attrs: { type: 'checkbox', role: 'switch' } });
    const textSpan = new h.MockElement('span', { classes: ['mono'], textContent: 'browser_click' });
    const label = new h.MockElement('label', {
      classes: ['pill', 'tool-toggle-item'],
      attrs: { 'data-tooltip': 'Click an element on the page.' },
      children: [input, textSpan],
    });
    label.control = input;

    h.dispatchDoc('pointerdown', {
      pointerType: 'mouse',
      pointerId: 1,
      button: 0,
      clientX: 20,
      clientY: 20,
      target: textSpan,
    });
    // Because label is interactive, it must NOT immediately toggle tooltip open on pointerdown.
    assert.equal(h.tip.classList.contains('show'), false);
  });

  it('allows touch long-press fallback on non-truncated static .pill elements', () => {
    const h = createTooltipHarness();
    const pill = new h.MockElement('span', {
      classes: ['pill'],
      textContent: 'Healthy',
      scrollWidth: 60,
      clientWidth: 60,
    });

    h.dispatchDoc('pointerdown', {
      pointerType: 'touch',
      pointerId: 7,
      button: 0,
      clientX: 10,
      clientY: 10,
      target: pill,
    });
    assert.equal(h.tip.classList.contains('show'), false);
    h.flushTimers();
    assert.equal(h.tip.classList.contains('show'), true);
    assert.equal(h.tip.textContent, 'Healthy');
  });

  it('hides active tooltip and clears target on lmcp:view-refreshed when detached', () => {
    const h = createTooltipHarness();
    const pill = new h.MockElement('span', {
      classes: ['pill'],
      attrs: { 'data-tooltip': 'Live status pill' },
      textContent: 'ACTIVE',
    });

    h.dispatchDoc('pointerover', { pointerType: 'mouse', target: pill });
    h.flushTimers();
    assert.equal(h.tip.classList.contains('show'), true);

    pill.isConnected = false;
    h.dispatchWin('lmcp:view-refreshed');
    assert.equal(h.tip.classList.contains('show'), false);
    assert.equal(pill.getAttribute('aria-describedby'), null);
  });

  it('prevents text selection and OS touch callout on .pill in common.scss', () => {
    const scss = fs.readFileSync(COMMON_SCSS_PATH, 'utf8');
    const pillBlock = scss.match(/\.pill\s*\{[\s\S]*?\n\}/);
    assert.ok(pillBlock, 'Expected .pill rule block in common.scss');
    assert.match(pillBlock[0], /user-select:\s*none;/);
    assert.match(pillBlock[0], /-webkit-user-select:\s*none;/);
    assert.match(pillBlock[0], /-webkit-touch-callout:\s*none;/);
  });
});
