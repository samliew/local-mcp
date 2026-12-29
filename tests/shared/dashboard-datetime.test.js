// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import {
  formatIsoFallback,
  getDateTimeClientScript,
  renderLocalTimestampAttrs,
} from '../../src/shared/dashboard-datetime.js';
import { renderDashboardShell } from '../../src/shared/dashboard-shell.js';
import { renderLogLinesHtml } from '../../src/shared/service-dashboard-helpers.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

/**
 * Computes expected local `YYYY-MM-DD`, `HH:MM`, `HH:MM:SS`, and full tooltip
 * string for a given `Date` in the current Node process timezone.
 *
 * @param {Date} d
 */
function expectedLocalParts(d) {
  const pad2 = (/** @type {number} */ n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const time = `${hm}:${pad2(d.getSeconds())}`;
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offMin);
  const offStr = `${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
  return {
    date,
    hm,
    time,
    datetime: `${date} ${hm}`,
    full: `${date} ${time} (${offStr})`,
  };
}

/**
 * Evaluates `getDateTimeClientScript()` inside an isolated VM sandbox with a mock DOM.
 *
 * @param {{ readyState?: string, elements?: Array<Record<string, string>> }} [opts]
 */
function createDateTimeSandbox(opts = {}) {
  /** @type {Record<string, Array<() => void>>} */
  const docListeners = {};
  /** @type {Record<string, Array<() => void>>} */
  const winListeners = {};

  const mockElements = (opts.elements ?? []).map((initialAttrs) => {
    /** @type {Record<string, string>} */
    const attrs = { ...initialAttrs };
    return {
      textContent: '',
      attrs,
      /** @param {string} k */
      hasAttribute(k) {
        return Object.prototype.hasOwnProperty.call(attrs, k);
      },
      /** @param {string} k */
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      /**
       * @param {string} k
       * @param {string} v
       */
      setAttribute(k, v) {
        attrs[k] = String(v);
      },
      /** @param {string} k */
      removeAttribute(k) {
        delete attrs[k];
      },
    };
  });

  /** @type {Record<string, unknown>} */
  const win = {
    /**
     * @param {string} ev
     * @param {() => void} fn
     */
    addEventListener(ev, fn) {
      winListeners[ev] = winListeners[ev] || [];
      winListeners[ev].push(fn);
    },
  };

  const doc = {
    readyState: opts.readyState ?? 'complete',
    /**
     * @param {string} ev
     * @param {() => void} fn
     */
    addEventListener(ev, fn) {
      docListeners[ev] = docListeners[ev] || [];
      docListeners[ev].push(fn);
    },
    /** @param {string} selector */
    querySelectorAll(selector) {
      if (selector.includes('data-local-ts')) {
        return mockElements.filter((el) => el.hasAttribute('data-local-ts') || el.hasAttribute('data-audit-ts'));
      }
      return [];
    },
  };

  const context = vm.createContext({
    window: win,
    document: doc,
  });

  vm.runInContext(getDateTimeClientScript(), context);

  return {
    win: /** @type {{ lmcpFormatLocalDateTime: (ts: unknown, opts?: Record<string, unknown>) => { text: string, short: string, date: string, time: string, full: string, valid: boolean }, lmcpLocalizeTimestamps: (root?: unknown) => void }} */ (
      /** @type {unknown} */ (win)
    ),
    elements: mockElements,
    dispatchDoc(/** @type {string} */ ev) {
      for (const fn of docListeners[ev] || []) fn();
    },
    dispatchWin(/** @type {string} */ ev) {
      for (const fn of winListeners[ev] || []) fn();
    },
  };
}

describe('dashboard-datetime SSR helpers', () => {
  it('formatIsoFallback handles datetime, time, date, full, Date objects, and empty values', () => {
    const iso = '2026-02-03T14:25:36.789Z';
    assert.equal(formatIsoFallback(iso, 'datetime'), '2026-02-03 14:25');
    assert.equal(formatIsoFallback(iso, 'time'), '14:25:36');
    assert.equal(formatIsoFallback(iso, 'date'), '2026-02-03');
    assert.equal(formatIsoFallback(iso, 'full'), '2026-02-03 14:25:36');
    assert.equal(formatIsoFallback(new Date(iso), 'datetime'), '2026-02-03 14:25');
    assert.equal(formatIsoFallback(null), '');
    assert.equal(formatIsoFallback(undefined), '');
    assert.equal(formatIsoFallback(''), '');
    assert.equal(formatIsoFallback(new Date('invalid')), '');
  });

  it('renderLocalTimestampAttrs builds data-local-ts, mode, and tooltip attributes for valid timestamps', () => {
    const iso = '2026-02-03T14:25:00.000Z';
    const res = renderLocalTimestampAttrs(iso, {
      mode: 'datetime',
      emptyText: 'Never',
      emptyTitle: 'Never used',
    });
    assert.equal(res.text, '2026-02-03 14:25');
    assert.equal(res.raw, iso);
    assert.match(res.attrs, /data-local-ts="2026-02-03T14:25:00\.000Z"/);
    assert.match(res.attrs, /data-local-ts-mode="datetime"/);
    assert.match(res.attrs, /data-tooltip="2026-02-03T14:25:00\.000Z"/);
    assert.match(res.attrs, /title="2026-02-03T14:25:00\.000Z"/);
    assert.match(res.attrs, /data-local-ts-empty="Never"/);
    assert.match(res.attrs, /data-local-ts-empty-title="Never used"/);
  });

  it('renderLocalTimestampAttrs handles empty timestamps cleanly without data-local-ts', () => {
    const withEmptyTitle = renderLocalTimestampAttrs(null, {
      mode: 'datetime',
      emptyText: 'Never',
      emptyTitle: 'Never used',
    });
    assert.equal(withEmptyTitle.text, 'Never');
    assert.equal(withEmptyTitle.raw, '');
    assert.doesNotMatch(withEmptyTitle.attrs, /data-local-ts=/);
    assert.match(withEmptyTitle.attrs, /title="Never used"/);
    assert.match(withEmptyTitle.attrs, /data-tooltip="Never used"/);

    const noTitle = renderLocalTimestampAttrs('', { mode: 'time', emptyText: '' });
    assert.equal(noTitle.text, '');
    assert.equal(noTitle.attrs, '');
  });
});

describe('dashboard-datetime client script', () => {
  it('formats ISO strings, Unix ms, Unix seconds, and Date objects in local browser time with full tooltip', () => {
    const { win } = createDateTimeSandbox();
    const iso = '2026-06-15T08:30:45.000Z';
    const d = new Date(iso);
    const exp = expectedLocalParts(d);

    const dt = win.lmcpFormatLocalDateTime(iso, { mode: 'datetime' });
    assert.equal(dt.valid, true);
    assert.equal(dt.text, exp.datetime);
    assert.equal(dt.short, exp.time);
    assert.equal(dt.date, exp.date);
    assert.equal(dt.time, exp.time);
    assert.equal(dt.full, exp.full);

    const timeOnly = win.lmcpFormatLocalDateTime(iso, { mode: 'time' });
    assert.equal(timeOnly.text, exp.time);
    assert.equal(timeOnly.full, exp.full);

    const dateOnly = win.lmcpFormatLocalDateTime(iso, { mode: 'date' });
    assert.equal(dateOnly.text, exp.date);
    assert.equal(dateOnly.full, exp.full);

    const fullMode = win.lmcpFormatLocalDateTime(iso, { mode: 'full' });
    assert.equal(fullMode.text, exp.full);

    // Unix milliseconds and Unix seconds
    assert.equal(win.lmcpFormatLocalDateTime(d.getTime(), { mode: 'datetime' }).full, exp.full);
    assert.equal(win.lmcpFormatLocalDateTime(Math.floor(d.getTime() / 1000), { mode: 'datetime' }).full, exp.full);
    assert.equal(win.lmcpFormatLocalDateTime(String(d.getTime()), { mode: 'datetime' }).full, exp.full);
    assert.equal(win.lmcpFormatLocalDateTime(d, { mode: 'datetime' }).full, exp.full);
  });

  it('handles null, empty, and invalid timestamps gracefully', () => {
    const { win } = createDateTimeSandbox();

    const empty = win.lmcpFormatLocalDateTime(null, {
      mode: 'datetime',
      emptyText: 'Never',
      emptyTitle: 'Never used',
    });
    assert.equal(empty.valid, false);
    assert.equal(empty.text, 'Never');
    assert.equal(empty.full, 'Never used');

    const invalid = win.lmcpFormatLocalDateTime('not-a-date', { mode: 'datetime' });
    assert.equal(invalid.valid, false);
    assert.equal(invalid.text, 'not-a-date');
    assert.equal(invalid.full, 'not-a-date');
  });

  it('auto-hydrates [data-local-ts] and [data-audit-ts] elements on load and lmcp:view-refreshed', () => {
    const iso = '2026-02-03T14:25:36.000Z';
    const exp = expectedLocalParts(new Date(iso));

    const sandbox = createDateTimeSandbox({
      readyState: 'loading',
      elements: [
        { 'data-local-ts': iso, 'data-local-ts-mode': 'datetime' },
        { 'data-local-ts': iso, 'data-local-ts-mode': 'date' },
        { 'data-audit-ts': iso },
        { 'data-local-ts': '', 'data-local-ts-empty': 'Never', 'data-local-ts-empty-title': '' },
      ],
    });

    // Not hydrated yet while readyState === 'loading'
    assert.equal(sandbox.elements[0].textContent, '');

    sandbox.dispatchDoc('DOMContentLoaded');
    assert.equal(sandbox.elements[0].textContent, exp.datetime);
    assert.equal(sandbox.elements[0].attrs.title, exp.full);
    assert.equal(sandbox.elements[0].attrs['data-tooltip'], exp.full);

    assert.equal(sandbox.elements[1].textContent, exp.date);
    assert.equal(sandbox.elements[1].attrs.title, exp.full);

    assert.equal(sandbox.elements[2].textContent, exp.time);
    assert.equal(sandbox.elements[2].attrs.title, exp.full);

    assert.equal(sandbox.elements[3].textContent, 'Never');
    assert.equal(sandbox.elements[3].attrs.title, undefined);
    assert.equal(sandbox.elements[3].attrs['data-tooltip'], undefined);

    // Updating an element attribute and firing lmcp:view-refreshed re-hydrates it
    const iso2 = '2026-11-20T23:59:01.000Z';
    const exp2 = expectedLocalParts(new Date(iso2));
    sandbox.elements[0].setAttribute('data-local-ts', iso2);
    sandbox.dispatchWin('lmcp:view-refreshed');
    assert.equal(sandbox.elements[0].textContent, exp2.datetime);
    assert.equal(sandbox.elements[0].attrs.title, exp2.full);
  });
});

describe('dashboard views integration', () => {
  it('dashboard shell injects window.lmcpFormatLocalDateTime and window.lmcpLocalizeTimestamps', () => {
    const html = renderDashboardShell({
      title: 'Test',
      activeId: 'shared',
      navItems: [{ id: 'shared', label: 'Local MCP Dashboard', href: '/' }],
      bodyHtml: '<p>Hi</p>',
    });
    const expanded = expandDashboardClientBundles(html);
    assert.match(expanded, /window\.lmcpFormatLocalDateTime\s*=/);
    assert.match(expanded, /window\.lmcpLocalizeTimestamps\s*=/);
  });

  it('shared dashboard OAuth Last Used cell carries data-local-ts and uses shared formatter', () => {
    const html = renderSharedDashboardView({
      services: [],
      keys: [],
      oauthClients: [
        {
          clientId: 'cid_1',
          clientName: 'Test Client',
          redirectUris: ['https://example.com/cb'],
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: '2026-02-03T14:25:00.000Z',
          activeTokens: 1,
        },
      ],
      tunnel: {
        provider: 'tailscale',
        active: false,
        publicBaseUrl: null,
        lastError: null,
        details: {},
      },
      linkMode: 'oauth',
      pendingOAuth: [],
      urls: { sharedLocalMcp: '/mcp' },
    });
    assert.match(html, /data-local-ts="2026-02-03T14:25:00\.000Z"/);
    assert.match(html, /data-local-ts-mode="datetime"/);
    assert.match(expandDashboardClientBundles(html), /window\.lmcpFormatLocalDateTime/);
  });

  it('renderLogLinesHtml emits data-local-ts with time mode', () => {
    const html = renderLogLinesHtml([{ timestamp: '2026-02-03T14:25:36.000Z', stream: 'stdout', text: 'ready' }]);
    assert.match(html, /data-local-ts="2026-02-03T14:25:36\.000Z"/);
    assert.match(html, /data-local-ts-mode="time"/);
    assert.match(html, />14:25:36</);
  });
});
