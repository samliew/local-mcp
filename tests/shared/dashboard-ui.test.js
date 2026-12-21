// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderDownloadDashboardView } from '../../src/local-download/dashboard-view.js';
import { renderDashboardHtml } from '../../src/shared/dashboard-ui.js';
import { renderExtraToolsCardHtml, renderTopToolsHtml } from '../../src/shared/service-dashboard-helpers.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

describe('Dashboard UI markup and inline script contract', () => {
  it('renders valid HTML with syntax-checked inline JavaScript and required operator controls', () => {
    const html = renderDashboardHtml();
    assert.match(html, /^<!DOCTYPE html>/i);

    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length >= 2, 'Expected shell and view inline <script> blocks in dashboard HTML');

    // Compile all inline scripts via vm.Script to catch any JS syntax errors at test time
    for (let i = 0; i < scriptMatches.length; i++) {
      assert.doesNotThrow(() => {
        new vm.Script(scriptMatches[i][1], { filename: `dashboard-ui.inline.${i}.js` });
      });
    }
    const viewScript = scriptMatches[scriptMatches.length - 1][1];

    const requiredIds = [
      'brand-switcher-btn',
      'brand-switcher-menu',
      'shell-sse-pill',
      'shell-sse-label',
      'toast',
      'btn-readonly',
      'btn-restart-pw',
      'browser-sec-posture',
      'browser-sec-meta',
      'btn-install-bridge',
      'local-fallback-order',
      'cloud-fallback-order',
      'sec-setup',
      'setup-steps-list',
      'sec-security',
      'browser-tool-toggles',
      'sec-agent',
      'btn-reopen-setup',
      'set-pw-ignore-roots',
      'set-pw-block-sw',
      'set-pw-background',
      'set-pw-no-tab-group',
      'set-pw-nav-ms',
      'set-pw-caps',
      'set-pw-viewport',
      'set-pw-console',
      'set-pw-redact',
      'shots-strip',
      'global-approval-banner',
      'audit-tbody',
      'synthetic-tools-list',
      'tel-total-requests',
      'tel-outcomes',
      'tel-latency',
      'tel-stability',
      'tel-mcp-sessions',
      'tel-mcp-sessions-detail',
      'tel-saved',
      'tel-saved-detail',
      'tel-agent',
      'tel-agent-detail',
      'tel-tools',
    ];
    for (const id of requiredIds) {
      assert.ok(html.includes(`id="${id}"`), `Expected element id="${id}" in dashboard HTML`);
    }

    // Task Agent settings & fallback order remain in Browser; Local/Cloud provider grids moved to Shared
    const settingsGridIdx = html.indexOf('id="set-agent-enabled"');
    const fallbackOrderIdx = html.indexOf('id="local-fallback-order"');
    assert.ok(settingsGridIdx > 0 && fallbackOrderIdx > settingsGridIdx);
    assert.doesNotMatch(html, /id="local-runners-grid"/);
    assert.doesNotMatch(html, /id="cloud-providers-grid"/);

    // Per-service Connection section is removed from Browser (lives on Shared /)
    assert.doesNotMatch(html, /id="sec-connector"/);
    assert.doesNotMatch(html, /id="qr-placeholder"/);
    assert.doesNotMatch(html, /id="snippet-box"/);
    assert.ok(viewScript.includes('Turn individual tools on or off without restarting the service.'));

    // Verify removed legacy IDs and shared settings moved out of Browser are absent
    for (const removed of [
      'id="set-startup"',
      'id="set-notify"',
      'id="sec-logs"',
      'id="sec-api-keys"',
      'id="sec-settings-io"',
      'id="idle-status"',
      'id="set-funnel-port"',
      'id="set-funnel-path"',
      'id="set-idle-min"',
      'id="agent-secrets-list"',
      'id="autosave-pill"',
      'id="tel-sessions"',
      'id="btn-pause"',
      'id="btn-funnel"',
      'id="btn-save-agent-settings"',
      'id="set-agent-provider"',
      'Auto-Recovered Sessions',
      'Auto-saves on change',
      'Changes auto-save',
      'class="section-nav"',
      'id="approval-box"',
      'id="oauth-box"',
    ]) {
      assert.ok(!html.includes(removed), `Expected removed element ${removed} to be absent`);
    }

    // Verify section ordering: Security Guardrails -> Task Agent
    const idxSecurity = html.indexOf('id="sec-security"');
    const idxAgent = html.indexOf('id="sec-agent"');
    assert.ok(idxSecurity < idxAgent, 'Expected sec-security before sec-agent');

    // Verify renderDashboardShell integration and default navItems
    assert.match(html, /href="\/assets\/common\.css"/);
    assert.match(html, /Local MCP Dashboard/);
    assert.match(html, /href="\/browser"/);
    assert.match(html, /href="\/folder"/);

    // Custom navItems are passed through to renderDashboardShell
    const customHtml = renderDashboardHtml([{ id: 'browser', label: 'Custom Browser', href: '/b', badge: 'OK' }]);
    assert.match(customHtml, /Custom Browser/);
    assert.match(customHtml, /href="\/b"/);

    assert.match(html, /lmcpRenderFallbackOrderList/);
    assert.match(html, /local-fallback-order/);
    assert.match(html, /cloud-fallback-order/);
    assert.match(html, /class="field-desc"/);
    assert.ok(!html.includes('llm-secrets.json'), 'llm-secrets.json should no longer appear in dashboard HTML');
    assert.doesNotMatch(html, /class="btn btn-icon"[^>]*data-copy="publicMcp"/);
    assert.doesNotMatch(html, /class="btn btn-icon"[^>]*data-copy="publicSse"/);
    assert.doesNotMatch(html, /class="btn btn-icon"[^>]*data-copy="localMcp"/);
    assert.match(html, /data-section-id="sec-overview"/);
    assert.match(html, /data-section-id="sec-security"/);
    assert.match(html, /mmlmfjhmonkocbjadbfplnigmagldckm/);
    assert.match(html, /1\. Bridge Extension or Profile/);
    assert.match(html, /2\. Review Security Settings/);
    assert.match(html, /3\. Task Agent & Connect AI Services/);
    assert.match(html, /\/#sec-shared-providers/);
    assert.match(html, /\/#sec-shared-connector/);
    assert.ok(!html.includes('Setup Tailscale Funnel'), 'Obsolete Tailscale :8443 step should be removed');
    assert.ok(!html.includes('funnelHttpsPort'), 'Obsolete funnelHttpsPort reference should be removed');
    assert.ok(
      !html.includes('Launch at Windows Startup'),
      'Shared startup setting should not be referenced in Browser Setup Guide'
    );
    assert.ok(!html.includes('in <strong>API Keys</strong>'), 'Legacy API Keys reference should be removed');

    assert.ok(!html.includes('<style>'), 'Expected no redundant inline <style> block');
    assert.match(html, /href="\/assets\/common\.css"/);
    const commonCss = fs.readFileSync(path.join(process.cwd(), 'src/shared/css/dist/common.css'), 'utf8');
    const fontMatches = [...commonCss.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)];
    assert.ok(fontMatches.length > 0, 'Expected CSS font-size declarations in common.css');
    for (const m of fontMatches) {
      assert.ok(Number(m[1]) >= 12, `Expected font-size >= 12px, found ${m[0]}`);
    }
    assert.match(commonCss, /\.lightbox\s*\{[^}]*z-index:\s*150/s);
    assert.ok(
      !fs
        .readFileSync(path.join(process.cwd(), 'src/shared/shared-dashboard-view.js'), 'utf8')
        .includes('location.reload()'),
      'shared-dashboard-view.js should update in place instead of calling location.reload()'
    );
    assert.ok(
      !fs
        .readFileSync(path.join(process.cwd(), 'src/local-folder/dashboard-view.js'), 'utf8')
        .includes('location.reload()'),
      'local-folder/dashboard-view.js should update in place instead of calling location.reload()'
    );
    assert.match(html, /id="shots-empty" class="meta"/);
    assert.match(html, /grid-template-columns:repeat\(auto-fit, minmax\(160px, 1fr\)\)/);

    assert.match(html, /<h2>Extra Tools<\/h2>/);
    assert.match(html, /id="set-humanize-mode"/);
    assert.match(html, /value="careful"/);

    // Verify per-section auto-save timers, data-save-on-change-only markers, and SSE resilience
    assert.ok(
      !viewScript.includes('autoSaveTimer ='),
      'Single global autoSaveTimer should be replaced by autoSaveTimers map'
    );
    assert.match(viewScript, /const autoSaveTimers = \{\};/);
    assert.match(viewScript, /function scheduleAutoSave\(containerId, patchFn\)/);
    assert.match(viewScript, /function safeParseEvent\(raw\)/);
    assert.match(html, /let hasOpenedOnce = false;/);
    assert.match(viewScript, /lmcp:reconnected/);
    for (const id of [
      'set-pw-nav-ms',
      'set-pw-act-ms',
      'set-pw-settle-ms',
      'set-pw-viewport',
      'set-pw-caps',
      'set-pw-redact',
    ]) {
      const tagRegex = new RegExp(`<input[^>]*id="${id}"[^>]*>`, 'i');
      const tag = tagRegex.exec(html)?.[0] ?? '';
      assert.match(tag, /data-save-on-change-only="true"/, `Expected #${id} to have data-save-on-change-only="true"`);
    }
  });

  it('executes inline dashboard script safely across auto-save, loadInitial errors, and SSE reconnect/malformed frames', async () => {
    const html = renderDashboardHtml();
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length >= 2);
    const scriptSrc = scriptMatches[scriptMatches.length - 1][1];

    /**
     * @typedef {Object} MockElement
     * @property {string} id
     * @property {string} tagName
     * @property {string} type
     * @property {string} value
     * @property {boolean} checked
     * @property {boolean} disabled
     * @property {boolean} open
     * @property {string} textContent
     * @property {string} innerHTML
     * @property {string} className
     * @property {Record<string, string>} style
     * @property {Record<string, string>} dataset
     * @property {Record<string, string>} attributes
     * @property {MockElement[]} children
     * @property {Array<{ files?: Array<{ name: string, size: number, text: () => Promise<string> }> }>} _lastFiles
     * @property {Array<{ name: string, size: number, text: () => Promise<string> }>} [files]
     * @property {{ add: (cls: string) => void, remove: (cls: string) => void, toggle: (cls: string, force?: boolean) => void }} classList
     * @property {(attr: string) => string | null} getAttribute
     * @property {(attr: string, val: string) => void} setAttribute
     * @property {(attr: string) => void} removeAttribute
     * @property {(type: string, fn: (ev: any) => void) => void} addEventListener
     * @property {(type: string, ev?: any) => Promise<void>} dispatch
     * @property {(sel: string) => MockElement[]} querySelectorAll
     * @property {(sel: string) => MockElement | null} querySelector
     * @property {(other: unknown) => boolean} contains
     * @property {() => void} click
     * @property {() => void} focus
     * @property {() => void} remove
     * @property {(...nodes: MockElement[]) => void} replaceChildren
     * @property {(...nodes: MockElement[]) => void} append
     * @property {(node: MockElement) => MockElement} appendChild
     */

    /**
     * @param {(url: string, init?: { method?: string, body?: string }) => Promise<{ ok: boolean, status: number, json: () => Promise<any>, text?: () => Promise<string> }>} fetchImpl
     */
    async function bootDashboardVm(fetchImpl) {
      /** @type {Map<string, MockElement>} */
      const elements = new Map();
      /** @type {Map<number, { fn: () => void, delay: number }>} */
      const timers = new Map();
      let nextTimerId = 1;
      /** @type {Array<{ listeners: Map<string, Array<(ev: any) => void>>, onopen: (() => void) | null, onerror: (() => void) | null }>} */
      const eventSources = [];

      /**
       * @param {string} id
       * @returns {MockElement}
       */
      const getOrCreateEl = (id) => {
        const existing = elements.get(id);
        if (existing) return existing;
        /** @type {Map<string, Array<(ev: any) => void>>} */
        const listeners = new Map();
        const tagMatch = new RegExp(`<(input|select|button|details)[^>]*id="${id}"[^>]*>`, 'i').exec(html);
        const tagHtml = tagMatch?.[0] ?? '';
        const tagName = (tagMatch?.[1] ?? 'DIV').toUpperCase();
        const typeMatch = /type="([^"]+)"/i.exec(tagHtml);
        /** @type {Record<string, string>} */
        const attributes = {};
        if (tagHtml.includes('data-save-on-change-only="true"')) {
          attributes['data-save-on-change-only'] = 'true';
        }
        if (tagHtml.includes('data-no-autosave="true"')) {
          attributes['data-no-autosave'] = 'true';
        }
        /** @type {Set<string>} */
        const classes = new Set();

        /** @type {MockElement} */
        const el = {
          id,
          tagName,
          type: typeMatch?.[1] ?? (tagName === 'INPUT' ? 'text' : ''),
          value: '',
          checked: false,
          disabled: false,
          open: true,
          textContent: '',
          innerHTML: '',
          className: '',
          style: {},
          dataset: {},
          attributes,
          children: [],
          _lastFiles: [],
          classList: {
            add(cls) {
              classes.add(cls);
            },
            remove(cls) {
              classes.delete(cls);
            },
            toggle(cls, force) {
              if (force === undefined) {
                if (classes.has(cls)) classes.delete(cls);
                else classes.add(cls);
              } else if (force) {
                classes.add(cls);
              } else {
                classes.delete(cls);
              }
            },
          },
          getAttribute(attr) {
            return attr in attributes ? attributes[attr] : null;
          },
          setAttribute(attr, val) {
            attributes[attr] = String(val);
          },
          removeAttribute(attr) {
            delete attributes[attr];
          },
          addEventListener(type, fn) {
            const list = listeners.get(type) ?? [];
            list.push(fn);
            listeners.set(type, list);
          },
          async dispatch(type, ev = {}) {
            const list = listeners.get(type) ?? [];
            for (const fn of list) {
              await fn({ target: el, ...ev });
            }
          },
          querySelectorAll(selector) {
            if (id === 'sec-security') {
              if (selector === 'input[type="checkbox"], select') {
                return [getOrCreateEl('set-readonly')];
              }
              if (selector === 'input[type="text"], input[type="number"]') {
                return [
                  getOrCreateEl('set-blocked'),
                  getOrCreateEl('set-pw-nav-ms'),
                  getOrCreateEl('set-pw-act-ms'),
                  getOrCreateEl('set-pw-settle-ms'),
                  getOrCreateEl('set-pw-viewport'),
                  getOrCreateEl('set-pw-caps'),
                  getOrCreateEl('set-pw-redact'),
                ];
              }
            }
            if (id === 'sec-agent') {
              if (selector === 'input[type="checkbox"], select') {
                return [getOrCreateEl('set-agent-enabled')];
              }
              if (selector === 'input[type="text"], input[type="number"]') {
                return [getOrCreateEl('set-agent-steps')];
              }
            }
            return [];
          },
          querySelector() {
            return null;
          },
          contains() {
            return false;
          },
          click() {},
          focus() {},
          remove() {},
          replaceChildren(...nodes) {
            el.children = [...nodes];
          },
          append(...nodes) {
            el.children.push(...nodes);
          },
          appendChild(node) {
            el.children.push(node);
            return node;
          },
        };
        elements.set(id, el);
        return el;
      };

      // Pre-initialize sec-security and sec-agent before script executes
      getOrCreateEl('sec-security');
      getOrCreateEl('sec-agent');

      class MockEventSource {
        /** @param {string} _url */
        constructor(_url) {
          /** @type {Map<string, Array<(ev: any) => void>>} */
          this.listeners = new Map();
          /** @type {(() => void) | null} */
          this.onopen = null;
          /** @type {(() => void) | null} */
          this.onerror = null;
          eventSources.push(this);
        }
        /**
         * @param {string} type
         * @param {(ev: any) => void} fn
         */
        addEventListener(type, fn) {
          const list = this.listeners.get(type) ?? [];
          list.push(fn);
          this.listeners.set(type, list);
        }
        /**
         * @param {string} type
         * @param {string} data
         */
        emit(type, data) {
          for (const fn of this.listeners.get(type) ?? []) {
            fn({ data });
          }
        }
      }

      /** @type {Map<string, Array<(ev: any) => void>>} */
      const windowListeners = new Map();
      const context = vm.createContext({
        HTMLElement: Object,
        HTMLInputElement: Object,
        HTMLSelectElement: Object,
        window: {
          addEventListener(/** @type {string} */ type, /** @type {(ev: any) => void} */ fn) {
            const list = windowListeners.get(type) ?? [];
            list.push(fn);
            windowListeners.set(type, list);
          },
          dispatchEvent(/** @type {{ type: string, detail?: unknown }} */ ev) {
            for (const fn of windowListeners.get(ev.type) ?? []) {
              fn(ev);
            }
          },
        },
        document: {
          activeElement: null,
          getElementById: getOrCreateEl,
          querySelectorAll: () => [],
          querySelector: () => null,
          createElement: () => getOrCreateEl(`__dyn_${nextTimerId++}`),
          body: { appendChild: () => {} },
        },
        fetch: fetchImpl,
        EventSource: MockEventSource,
        setTimeout: (/** @type {() => void} */ fn, /** @type {number} */ delay = 0) => {
          const id = nextTimerId++;
          timers.set(id, { fn, delay });
          return id;
        },
        clearTimeout: (/** @type {number} */ id) => {
          timers.delete(id);
        },
        setInterval: () => 0,
        clearInterval: () => {},
        confirm: () => true,
        navigator: { clipboard: { writeText: async () => {} } },
        Blob,
        URL,
      });

      new vm.Script(scriptSrc, { filename: 'dashboard-ui.inline.js' }).runInContext(context);
      await new Promise((r) => setTimeout(r, 10));

      return {
        getEl: getOrCreateEl,
        eventSources,
        emitWindow(/** @type {string} */ type, /** @type {unknown} */ detail = null) {
          for (const fn of windowListeners.get(type) ?? []) {
            fn({ type, detail });
          }
        },
        /** @param {number} maxDelayMs */
        flushTimers(maxDelayMs) {
          for (const [id, entry] of [...timers.entries()]) {
            if (entry.delay <= maxDelayMs) {
              timers.delete(id);
              entry.fn();
            }
          }
        },
        /** @returns {number} */
        pendingAutoSaveCount() {
          let count = 0;
          for (const entry of timers.values()) {
            if (entry.delay === 700) count++;
          }
          return count;
        },
      };
    }

    const baseStatus = {
      settings: {
        readOnlyMode: false,
        blockInternalUrls: true,
        approvalEnabled: false,
        autoRestartPlaywright: true,
        sessionRecovery: true,
        screenshotOptimize: true,
        notifyEnabled: true,
        dashboardSetupDismissed: false,
        dashboardSetupDismissedPages: /** @type {Record<string, boolean>} */ ({}),
        dashboardSetupSteps: /** @type {Record<string, string>} */ ({}),
        agentEnabled: true,
        agentMaxSteps: 15,
      },
      proxy: { paused: false, running: true, port: 8932 },
      tailscale: { active: false, available: true, httpsPort: 443, funnelPath: '' },
      playwright: { status: 'running', port: 8931, browserMode: 'profile', logs: [] },
      idle: { enabled: false, armed: false },
      rateLimit: { totalFailedAttempts: 0, lockedIps: [], totalBlockedResponses: 0 },
      telemetry: { sampleCount: 0, totalBytesSaved: 0, httpBytesSaved: 0, screenshotBytesSaved: 0, topTools: [] },
      agent: { agentEnabled: true, available: false, localRunners: [], cloudProviders: [] },
      syntheticTools: [],
      urls: { publicMcp: null, publicSse: null, localMcp: 'http://127.0.0.1:8932/mcp/tok' },
      audit: [],
    };

    // 1) loadInitial() checks !res.ok before calling res.json()
    let failJsonCalled = false;
    const failedBoot = await bootDashboardVm(async (url) => {
      assert.equal(url, '/api/status');
      return {
        ok: false,
        status: 503,
        json: async () => {
          failJsonCalled = true;
          return {};
        },
      };
    });
    assert.equal(failJsonCalled, false);
    assert.equal(failedBoot.getEl('toast').textContent, 'Init error: HTTP 503');
    assert.equal(failedBoot.eventSources.length, 0);

    // 2) Full operational runtime checks
    /** @type {Array<Record<string, unknown>>} */
    const postedPatches = [];
    let statusFetchCount = 0;
    const vmRun = await bootDashboardVm(async (url, init) => {
      if (url === '/api/status') {
        statusFetchCount++;
        return { ok: true, status: 200, json: async () => structuredClone(baseStatus) };
      }
      if (url === '/api/settings') {
        const body = JSON.parse(init?.body || '{}');
        postedPatches.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            status: { ...structuredClone(baseStatus), settings: { ...baseStatus.settings, ...body } },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    assert.equal(statusFetchCount, 1);
    // Browser view must reuse dashboard-shell's single EventSource rather than opening a duplicate
    assert.equal(vmRun.eventSources.length, 0);

    // Disruptive inputs must NOT auto-save on 'input', only on 'change'
    for (const id of [
      'set-pw-nav-ms',
      'set-pw-act-ms',
      'set-pw-settle-ms',
      'set-pw-viewport',
      'set-pw-caps',
      'set-pw-redact',
    ]) {
      await vmRun.getEl(id).dispatch('input');
    }
    assert.equal(vmRun.pendingAutoSaveCount(), 0);
    vmRun.flushTimers(700);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(postedPatches.length, 0);

    vmRun.getEl('set-pw-viewport').value = '1440x900';
    await vmRun.getEl('set-pw-viewport').dispatch('change');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(postedPatches.length, 1);
    assert.equal(postedPatches[0].playwrightViewportSize, '1440x900');

    // Per-section autoSaveTimers: typing in sec-agent must NOT cancel sec-security's pending save
    postedPatches.length = 0;
    vmRun.getEl('set-blocked').value = 'evil.example';
    vmRun.getEl('set-agent-steps').value = '20';
    await vmRun.getEl('set-blocked').dispatch('input');
    await vmRun.getEl('set-agent-steps').dispatch('input');
    assert.equal(vmRun.pendingAutoSaveCount(), 2);
    vmRun.flushTimers(700);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(postedPatches.length, 2);

    // connectEvents listens to shell window events; malformed payloads don't throw; reconnect triggers loadInitial()
    for (const evtName of ['lmcp:entry', 'lmcp:state', 'lmcp:screenshot', 'lmcp:cleared']) {
      assert.doesNotThrow(() => {
        vmRun.emitWindow(evtName, null);
      });
    }
    assert.equal(statusFetchCount, 1);

    vmRun.emitWindow('lmcp:reconnected');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(statusFetchCount, 2);

    // Global Read-Only locks Browser's Read-Only button and toggle disabled
    const globalRoStatus = structuredClone(baseStatus);
    globalRoStatus.settings.readOnlyMode = true;
    vmRun.emitWindow('lmcp:state', globalRoStatus);
    assert.equal(vmRun.getEl('btn-readonly').disabled, true);
    assert.equal(vmRun.getEl('btn-readonly').textContent, 'Read-Only: ON');
    assert.equal(vmRun.getEl('set-readonly').disabled, true);
    assert.equal(vmRun.getEl('set-readonly').checked, true);

    // Extension Token label omits "(PLAYWRIGHT_MCP_EXTENSION_TOKEN)" and status badge prevents wrapping
    assert.ok(html.includes('<span>Extension Token</span>'));
    assert.ok(!html.includes('Extension Token (PLAYWRIGHT_MCP_EXTENSION_TOKEN)'));
    assert.match(html, /id="pw-ext-token-status"[^>]*white-space:nowrap/);

    // Top MCP Tools renders top 3 comma-separated without counts
    /** @type {Array<{ tool: string, count: number }>} */
    const sampleTopTools = [
      { tool: 'browser_navigate', count: 12 },
      { tool: 'browser_click', count: 8 },
      { tool: 'browser_snapshot', count: 5 },
      { tool: 'browser_type', count: 2 },
    ];
    const toolsStatus = {
      ...baseStatus,
      telemetry: { ...baseStatus.telemetry, topTools: sampleTopTools },
    };
    vmRun.emitWindow('lmcp:state', toolsStatus);
    assert.equal(vmRun.getEl('tel-tools').textContent, 'browser_navigate, browser_click, browser_snapshot');
    assert.equal(renderTopToolsHtml(sampleTopTools), 'browser_navigate, browser_click, browser_snapshot');

    // Per-page Setup Guide dismissal & conservative autoDone on Browser
    const otherPageStatus = structuredClone(baseStatus);
    otherPageStatus.settings.dashboardSetupDismissedPages = { shared: true };
    otherPageStatus.playwright.browserMode = 'extension';
    otherPageStatus.agent.available = true;
    vmRun.emitWindow('lmcp:state', otherPageStatus);
    assert.equal(vmRun.getEl('btn-reopen-setup').style.display, 'none');
    assert.equal(vmRun.getEl('setup-progress').textContent, '2 / 3');

    const browserDismissedStatus = structuredClone(otherPageStatus);
    browserDismissedStatus.settings.dashboardSetupDismissedPages = { browser: true };
    vmRun.emitWindow('lmcp:state', browserDismissedStatus);
    assert.equal(vmRun.getEl('btn-reopen-setup').style.display, '');

    postedPatches.length = 0;
    await vmRun.getEl('btn-dismiss-setup').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(postedPatches[0], { dashboardSetupDismissedPages: { browser: true } });
  });

  it('caps font-weight at 500 across all UI surfaces with no bold or bolder declarations', () => {
    const uiFiles = [
      'src/shared/css/common.scss',
      'src/shared/css/dist/common.css',
      'src/shared/mcp-app-base.css',
      'src/local-browser/mcp-app/inspector.html',
      'src/shared/oauth-server.js',
    ];
    for (const relPath of uiFiles) {
      const content = fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
      assert.doesNotMatch(
        content,
        /font-weight:\s*(?:bold|bolder)\b/i,
        `Expected no bold/bolder font-weight in ${relPath}`
      );
      const numericMatches = [...content.matchAll(/font-weight:\s*(\d+)/gi)];
      assert.ok(numericMatches.length > 0, `Expected font-weight declarations in ${relPath}`);
      for (const m of numericMatches) {
        assert.ok(Number(m[1]) <= 500, `Expected font-weight <= 500 in ${relPath}, found ${m[0]}`);
      }
    }
  });

  it('renders Extra Tools as a table without Injected labels, pills, or Panel/Control tools across dashboards', () => {
    const browserHtml = renderDashboardHtml();
    assert.match(browserHtml, /<h2>Extra Tools<\/h2>/);
    assert.doesNotMatch(browserHtml, /synthetic-tools-count/);
    assert.doesNotMatch(browserHtml, /synthetic-tools-meta/);
    assert.match(browserHtml, /synthetic-tools-table/);
    assert.match(browserHtml, /cat !== 'app' && cat !== 'operator'/);
    assert.doesNotMatch(browserHtml, /' \+ items\.length \+ ' Injected'/);
    assert.doesNotMatch(browserHtml, /const label = t\.injected \? 'Injected'/);
    assert.doesNotMatch(browserHtml, /pill paused">Off/);

    const cardHtml = renderExtraToolsCardHtml([
      { name: 'terminal_run_task', title: 'Run Terminal Task', category: 'agent', active: true, reason: 'Active' },
      { name: 'terminal_watch_until', title: 'Watch Terminal', category: 'agent', active: false, reason: 'Disabled' },
      { name: 'terminal_open_panel', title: 'Local Terminal', category: 'app', active: true, reason: 'Active' },
      { name: 'lmcp_operator_status', title: 'Operator Status', category: 'operator', active: true, reason: 'Active' },
    ]);
    assert.match(cardHtml, /<h2>Extra Tools<\/h2>/);
    assert.doesNotMatch(cardHtml, /<div class="metric">/);
    assert.doesNotMatch(cardHtml, /<div class="meta">/);
    assert.match(cardHtml, /<table class="synthetic-tools-table">/);
    assert.match(cardHtml, /terminal_run_task/);
    assert.match(cardHtml, /terminal_watch_until/);
    assert.match(cardHtml, /Task Agent/);
    assert.doesNotMatch(cardHtml, /terminal_open_panel/);
    assert.doesNotMatch(cardHtml, /lmcp_operator_status/);
    assert.doesNotMatch(cardHtml, />Panel</);
    assert.doesNotMatch(cardHtml, />Control</);
    assert.doesNotMatch(cardHtml, /\bclass="pill\b/);
    assert.doesNotMatch(cardHtml, /\bInjected\b/);
    assert.ok(cardHtml.indexOf('terminal_run_task') < cardHtml.indexOf('terminal_watch_until'));
    assert.equal(renderExtraToolsCardHtml([]), '');
    assert.equal(
      renderExtraToolsCardHtml([
        { name: 'terminal_open_panel', title: 'Local Terminal', category: 'app', active: true, reason: 'Active' },
      ]),
      ''
    );
  });

  it('orders sections and wraps OAuth Clients title cleanly on Local Download and Shared dashboards', () => {
    const dlHtml = renderDownloadDashboardView({
      services: [],
      readOnly: false,
      downloads: [],
      mdm: {
        state: 'stopped',
        enabled: true,
        installed: true,
        version: '0.6.0',
        appBin: '/bin/mdm',
        cliBin: '/bin/mdm-cli',
        pid: null,
        ipcPort: null,
        dataDir: '/tmp/dl',
        downloadDir: '/tmp/Downloads',
        downloadDirValid: true,
        configWarning: null,
        lastError: null,
        restartCount: 0,
      },
    });
    assert.ok(dlHtml.indexOf('id="sec-download-telemetry"') < dlHtml.indexOf('id="sec-download-queue"'));
    assert.ok(dlHtml.indexOf('id="sec-download-queue"') < dlHtml.indexOf('id="sec-download-security"'));

    const sharedHtml = renderSharedDashboardView({
      services: [],
      tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
      linkMode: 'oauth',
      keys: [],
      pendingOAuth: [],
      oauthClients: [],
    });
    assert.ok(sharedHtml.indexOf('id="sec-oauth-clients"') < sharedHtml.indexOf('id="sec-keyring"'));
    assert.match(
      sharedHtml,
      /<span class="summary-left"><span class="chevron">▾<\/span><span>OAuth Clients \(<span id="oauth-clients-count">0<\/span>\)<\/span><\/span>/
    );
  });
});
