// @ts-check
/**
 * Shared minimal DOM + Window + EventSource test harness for evaluating
 * dashboard client scripts in `node:vm` without external browser dependencies.
 */

/**
 * @typedef {Object} FakeElementOptions
 * @property {string} [tagName]
 * @property {string} [id]
 * @property {string} [type]
 * @property {string} [value]
 * @property {boolean} [checked]
 * @property {boolean} [disabled]
 * @property {boolean} [open]
 * @property {string} [textContent]
 * @property {string} [innerHTML]
 * @property {Record<string, string>} [attrs]
 * @property {string[]} [classes]
 * @property {Record<string, string>} [dataset]
 */

export class FakeClassList {
  /** @param {string[]} [initial] */
  constructor(initial = []) {
    /** @type {Set<string>} */
    this._set = new Set(initial.filter(Boolean));
  }

  /** @param {...string} tokens */
  add(...tokens) {
    for (const t of tokens) if (t) this._set.add(t);
  }

  /** @param {...string} tokens */
  remove(...tokens) {
    for (const t of tokens) this._set.delete(t);
  }

  /** @param {string} token */
  contains(token) {
    return this._set.has(token);
  }

  /**
   * @param {string} token
   * @param {boolean} [force]
   * @returns {boolean}
   */
  toggle(token, force) {
    if (force === true) {
      this._set.add(token);
      return true;
    }
    if (force === false) {
      this._set.delete(token);
      return false;
    }
    if (this._set.has(token)) {
      this._set.delete(token);
      return false;
    }
    this._set.add(token);
    return true;
  }

  toString() {
    return [...this._set].join(' ');
  }
}

export class FakeElement {
  /** @param {FakeElementOptions} [opts] */
  constructor(opts = {}) {
    this.tagName = (opts.tagName || 'div').toUpperCase();
    this.id = opts.id || '';
    this.type = opts.type || '';
    this.value = opts.value ?? '';
    this.checked = Boolean(opts.checked);
    this.disabled = Boolean(opts.disabled);
    this.open = Boolean(opts.open);
    this.textContent = opts.textContent ?? '';
    this.innerHTML = opts.innerHTML ?? '';
    this.title = '';
    this.style = { setProperty() {}, removeProperty() {}, display: '' };
    /** @type {Map<string, string>} */
    this._attrs = new Map(Object.entries(opts.attrs || {}));
    if (this.id) this._attrs.set('id', this.id);
    if (this.type) this._attrs.set('type', this.type);
    this.classList = new FakeClassList(opts.classes || []);
    /** @type {Record<string, string>} */
    this.dataset = { ...(opts.dataset || {}) };
    /** @type {Map<string, Array<(ev: any) => any>>} */
    this._listeners = new Map();
    /** @type {FakeElement[]} */
    this.children = [];
    /** @type {FakeElement | null} */
    this.parentElement = null;
    /** @type {Map<string, FakeElement | null>} */
    this._queryMap = new Map();
    /** @type {Map<string, FakeElement[]>} */
    this._queryAllMap = new Map();
    /** @type {Map<string, FakeElement | null>} */
    this._closestMap = new Map();
  }

  /** @param {FakeElement} child */
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    }
  }

  get className() {
    return this.classList.toString();
  }

  set className(val) {
    this.classList = new FakeClassList(String(val || '').split(/\s+/));
  }

  /** @param {string} name */
  getAttribute(name) {
    return this._attrs.has(name) ? /** @type {string} */ (this._attrs.get(name)) : null;
  }

  /**
   * @param {string} name
   * @param {string} val
   */
  setAttribute(name, val) {
    const str = String(val);
    this._attrs.set(name, str);
    if (name === 'id') this.id = str;
    if (name === 'title') this.title = str;
    if (name === 'disabled') this.disabled = true;
    if (name === 'open') this.open = true;
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }

  /** @param {string} name */
  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
    if (name === 'open') this.open = false;
  }

  /** @param {string} name */
  hasAttribute(name) {
    return this._attrs.has(name);
  }

  /**
   * @param {string} type
   * @param {(ev: any) => any} listener
   */
  addEventListener(type, listener) {
    const list = this._listeners.get(type) || [];
    list.push(listener);
    this._listeners.set(type, list);
  }

  /**
   * @param {string} type
   * @param {(ev: any) => any} listener
   */
  removeEventListener(type, listener) {
    const list = this._listeners.get(type);
    if (!list) return;
    this._listeners.set(
      type,
      list.filter((fn) => fn !== listener)
    );
  }

  /** @param {any} event */
  dispatchEvent(event) {
    const ev = event && typeof event === 'object' ? event : { type: String(event) };
    if (!ev.target) ev.target = this;
    if (!ev.preventDefault) ev.preventDefault = () => {};
    if (!ev.stopPropagation) ev.stopPropagation = () => {};
    const list = this._listeners.get(ev.type) || [];
    for (const fn of list) {
      fn(ev);
    }
    return true;
  }

  click() {
    this.dispatchEvent({ type: 'click', target: this });
  }

  focus() {}

  /** @param {string} selector */
  matches(selector) {
    const sel = selector.trim();
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
    if (sel === 'dialog[open]') return this.tagName === 'DIALOG' && this.open;
    if (sel.includes('[') && sel.endsWith(']')) {
      const idx = sel.indexOf('[');
      const tag = sel.slice(0, idx).trim();
      const attrExpr = sel.slice(idx + 1, -1).trim();
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
      const eqIdx = attrExpr.indexOf('=');
      if (eqIdx === -1) return this.hasAttribute(attrExpr);
      const key = attrExpr.slice(0, eqIdx).trim();
      const expected = attrExpr
        .slice(eqIdx + 1)
        .trim()
        .replace(/^["']|["']$/g, '');
      return this.getAttribute(key) === expected;
    }
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }

  /** @param {string} selector @returns {FakeElement | null} */
  closest(selector) {
    if (this._closestMap.has(selector)) return this._closestMap.get(selector) ?? null;
    /** @type {FakeElement | null} */
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  /** @param {string} selector @returns {FakeElement | null} */
  querySelector(selector) {
    if (this._queryMap.has(selector)) return this._queryMap.get(selector) ?? null;
    const all = this.querySelectorAll(selector);
    return all[0] || null;
  }

  /** @param {string} selector @returns {FakeElement[]} */
  querySelectorAll(selector) {
    if (this._queryAllMap.has(selector)) return this._queryAllMap.get(selector) || [];
    /** @type {FakeElement[]} */
    const out = [];
    /** @param {FakeElement} node */
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  /** @param {string} selector @param {FakeElement | null} el */
  setQuerySelector(selector, el) {
    this._queryMap.set(selector, el);
  }

  /** @param {string} selector @param {FakeElement[]} els */
  setQuerySelectorAll(selector, els) {
    this._queryAllMap.set(selector, els);
  }

  /** @param {string} selector @param {FakeElement | null} el */
  setClosest(selector, el) {
    this._closestMap.set(selector, el);
  }
}

export class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  /** @type {FakeEventSource[]} */
  static instances = [];

  /** @param {string} url */
  constructor(url) {
    this.url = url;
    this.readyState = FakeEventSource.CONNECTING;
    /** @type {((ev?: any) => void) | null} */
    this.onopen = null;
    /** @type {((ev?: any) => void) | null} */
    this.onmessage = null;
    /** @type {((ev?: any) => void) | null} */
    this.onerror = null;
    /** @type {Map<string, Array<(ev: any) => void>>} */
    this._listeners = new Map();
    FakeEventSource.instances.push(this);
  }

  /**
   * @param {string} type
   * @param {(ev: any) => void} fn
   */
  addEventListener(type, fn) {
    const list = this._listeners.get(type) || [];
    list.push(fn);
    this._listeners.set(type, list);
  }

  /** @param {string} type @param {any} data */
  emit(type, data) {
    const ev = { data: typeof data === 'string' ? data : JSON.stringify(data) };
    const list = this._listeners.get(type) || [];
    for (const fn of list) fn(ev);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

/**
 * Creates a reusable `vm.createContext`-compatible fake DOM environment.
 *
 * @param {{
 *   elements?: Record<string, FakeElement>,
 *   queryMap?: Record<string, FakeElement | null>,
 *   queryAllMap?: Record<string, FakeElement[]>,
 *   fetchImpl?: (url: string, init?: any) => Promise<any>,
 *   pathname?: string,
 * }} [opts]
 */
export function createDomHarness(opts = {}) {
  FakeEventSource.instances = [];
  /** @type {Map<string, FakeElement>} */
  const byId = new Map(Object.entries(opts.elements || {}));
  /** @type {Map<string, FakeElement | null>} */
  const queryMap = new Map(Object.entries(opts.queryMap || {}));
  /** @type {Map<string, FakeElement[]>} */
  const queryAllMap = new Map(Object.entries(opts.queryAllMap || {}));
  /** @type {Map<string, Array<(ev: any) => any>>} */
  const docListeners = new Map();
  /** @type {Map<string, Array<(ev: any) => any>>} */
  const winListeners = new Map();
  /** @type {Array<{ msg: string, opts?: any }>} */
  const toasts = [];
  /** @type {Array<{ url: string, init?: any }>} */
  const fetchCalls = [];
  /** @type {Array<{ type: string, detail?: any }>} */
  const dispatchedEvents = [];

  const body = new FakeElement({ tagName: 'body' });
  const head = new FakeElement({ tagName: 'head' });

  const document = {
    body,
    head,
    readyState: 'complete',
    visibilityState: 'visible',
    activeElement: null,
    /** @param {string} id */
    getElementById(id) {
      return byId.get(id) || null;
    },
    /** @param {string} selector */
    querySelector(selector) {
      if (queryMap.has(selector)) return queryMap.get(selector) ?? null;
      if (selector.startsWith('#') && !selector.includes(' ') && !selector.includes('[')) {
        return byId.get(selector.slice(1)) || null;
      }
      return body.querySelector(selector);
    },
    /** @param {string} selector */
    querySelectorAll(selector) {
      if (queryAllMap.has(selector)) return queryAllMap.get(selector) || [];
      return body.querySelectorAll(selector);
    },
    /** @param {string} tagName */
    createElement(tagName) {
      return new FakeElement({ tagName });
    },
    /** @param {string} type @param {(ev: any) => any} fn */
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    /** @param {string} type @param {(ev: any) => any} fn */
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      docListeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
    /** @param {any} ev */
    dispatchEvent(ev) {
      dispatchedEvents.push({ type: ev?.type, detail: ev?.detail });
      const list = docListeners.get(ev?.type) || [];
      for (const fn of list) fn(ev);
      return true;
    },
  };

  class FakeCustomEvent {
    /** @param {string} type @param {{ detail?: any }} [init] */
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  class FakeHTMLInputElement extends FakeElement {}
  class FakeHTMLSelectElement extends FakeElement {}
  class FakeHTMLTextAreaElement extends FakeElement {}
  class FakeHTMLButtonElement extends FakeElement {}
  class FakeHTMLElement extends FakeElement {}

  const fetchImpl =
    opts.fetchImpl ||
    (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ok: true }),
      text: async () => '{"ok":true}',
    }));

  const window = {
    location: {
      origin: 'http://127.0.0.1:8933',
      href: `http://127.0.0.1:8933${opts.pathname || '/'}`,
      pathname: opts.pathname || '/',
      search: '',
      hash: '',
      reload() {},
    },
    navigator: { onLine: true, clipboard: { writeText: async () => {} } },
    document,
    history: { replaceState() {} },
    /** @param {string} msg @param {any} [tOpts] */
    lmcpToast(msg, tOpts) {
      toasts.push({ msg: String(msg), opts: tOpts });
    },
    /** @param {string} msg @param {any} [tOpts] */
    showToast(msg, tOpts) {
      toasts.push({ msg: String(msg), opts: tOpts });
    },
    /** @param {string} url @param {any} body */
    async lmcpPostJson(url, body) {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
      return data;
    },
    async lmcpConfirm() {
      return true;
    },
    async lmcpPrompt() {
      return null;
    },
    lmcpFormatTimestamp: () => 'just now',
    lmcpEscapeHtml: (/** @type {unknown} */ s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    /** @param {string} type @param {(ev: any) => any} fn */
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    /** @param {string} type @param {(ev: any) => any} fn */
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      winListeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
    /** @param {any} ev */
    dispatchEvent(ev) {
      dispatchedEvents.push({ type: ev?.type, detail: ev?.detail });
      const list = winListeners.get(ev?.type) || [];
      for (const fn of list) fn(ev);
      return true;
    },
    CustomEvent: FakeCustomEvent,
    EventSource: FakeEventSource,
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLSelectElement: FakeHTMLSelectElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    HTMLButtonElement: FakeHTMLButtonElement,
    requestAnimationFrame: (/** @type {() => void} */ fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (/** @type {ReturnType<typeof setTimeout>} */ id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
  };

  /** @param {string} url @param {any} [init] */
  const fetchFn = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    return fetchImpl(String(url), init);
  };

  const context = {
    window,
    document,
    navigator: window.navigator,
    location: window.location,
    history: window.history,
    fetch: fetchFn,
    EventSource: FakeEventSource,
    CustomEvent: FakeCustomEvent,
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLSelectElement: FakeHTMLSelectElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    HTMLButtonElement: FakeHTMLButtonElement,
    AbortController,
    AbortSignal,
    URL,
    URLSearchParams,
    console,
    JSON,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    Set,
    Map,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    DOMParser: class FakeDOMParser {
      /** @param {string} _html */
      parseFromString(_html) {
        return { getElementById: (/** @type {string} */ id) => byId.get(id) || null };
      }
    },
    Idiomorph: { morph() {} },
  };

  /** @param {string} id @param {FakeElement} el */
  function registerElement(id, el) {
    el.id = id;
    byId.set(id, el);
    return el;
  }

  return {
    window,
    document,
    body,
    byId,
    queryMap,
    queryAllMap,
    toasts,
    fetchCalls,
    dispatchedEvents,
    context,
    registerElement,
    FakeEventSource,
    FakeElement,
    FakeHTMLInputElement,
    FakeHTMLSelectElement,
    FakeHTMLTextAreaElement,
    FakeHTMLButtonElement,
    FakeHTMLElement,
  };
}

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __DH_DIR = path.dirname(fileURLToPath(import.meta.url));
const __CLIENT_DIR = path.resolve(__DH_DIR, '..', '..', 'src', 'shared', 'client');

export const DASHBOARD_SHELL_CLIENT_JS = readFileSync(path.join(__CLIENT_DIR, 'dashboard-shell-client.js'), 'utf8');
export const SHARED_DASHBOARD_CLIENT_JS = readFileSync(path.join(__CLIENT_DIR, 'shared-dashboard-client.js'), 'utf8');
export const BROWSER_DASHBOARD_CLIENT_JS = readFileSync(path.join(__CLIENT_DIR, 'browser-dashboard-client.js'), 'utf8');
export const SERVICE_DASHBOARD_CLIENT_JS = readFileSync(path.join(__CLIENT_DIR, 'service-dashboard-client.js'), 'utf8');

/** @type {Record<string, string>} */
const CLIENT_BUNDLE_MAP = {
  '/assets/dashboard-shell.bundle.js': DASHBOARD_SHELL_CLIENT_JS,
  '/assets/shared-dashboard.bundle.js': SHARED_DASHBOARD_CLIENT_JS,
  '/assets/browser-dashboard.bundle.js': BROWSER_DASHBOARD_CLIENT_JS,
  '/assets/service-dashboard.bundle.js': SERVICE_DASHBOARD_CLIENT_JS,
};

/**
 * Replaces external `/assets/*-dashboard.bundle.js` and `/assets/dashboard-shell.bundle.js`
 * `<script src="...">` tags with inline `<script>` blocks containing their extracted client source
 * for unit tests that inspect or execute dashboard client scripts in `node:vm`.
 *
 * @param {string} html
 * @returns {string}
 */
export function expandDashboardClientBundles(html) {
  return String(html).replace(
    /<script\s+src="(\/assets\/(?:dashboard-shell|shared-dashboard|browser-dashboard|service-dashboard)\.bundle\.js)(?:\?[^"]*)?"[^>]*><\/script>/gi,
    (_m, url) => `<script>\n${CLIENT_BUNDLE_MAP[url] || ''}\n</script>`
  );
}
