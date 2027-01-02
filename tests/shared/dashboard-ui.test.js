// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderAutomationDashboardView } from '../../src/local-automation/dashboard-view.js';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';
import { renderDesktopDashboardView } from '../../src/local-desktop/dashboard-view.js';
import { renderDownloadDashboardView } from '../../src/local-download/dashboard-view.js';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { renderSshDashboardHtml } from '../../src/local-ssh/dashboard-view.js';
import { renderTerminalDashboardView } from '../../src/local-terminal/dashboard-view.js';
import { API_ENDPOINTS } from '../../src/shared/api-docs-catalog.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { escapeHtml, renderDashboardShell } from '../../src/shared/dashboard-shell.js';
import { renderDashboardHtml } from '../../src/shared/dashboard-ui.js';
import { expandDashboardClientBundles, SERVICE_DASHBOARD_CLIENT_JS } from '../helpers/dom-harness.js';
import { renderFormModalHtml, renderTaskAgentSectionHtml } from '../../src/shared/service-dashboard-helpers.js';
import {
  renderExtraToolsCardHtml,
  renderServiceClientScript,
  renderTopToolsHtml,
} from '../../src/shared/service-dashboard-helpers.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

describe('Dashboard UI markup and inline script contract', () => {
  it('renders valid HTML with syntax-checked inline JavaScript and required operator controls', () => {
    const html = expandDashboardClientBundles(renderDashboardHtml());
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
    assert.match(html, /href="\/assets\/common\.css(?:\?v=[0-9a-f]{8})?"/);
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
    assert.match(html, /href="\/assets\/common\.css(?:\?v=[0-9a-f]{8})?"/);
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
    assert.match(html, /class="grid mb-0 stat-grid-compact"/);
    assert.match(commonCss, /\.stat-grid-compact\s*\{[^}]*minmax\(min\(160px,\s*100%\),\s*1fr\)/s);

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
    const html = expandDashboardClientBundles(renderDashboardHtml());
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
     * @property {{ add: (cls: string) => void, remove: (cls: string) => void, toggle: (cls: string, force?: boolean) => void, contains: (cls: string) => boolean }} classList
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
            contains(cls) {
              return classes.has(cls);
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
          escapeHtml,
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
    assert.match(html, /id="pw-ext-token-status"[^>]*\bnowrap\b/);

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
    assert.equal(vmRun.getEl('btn-reopen-setup').classList.contains('hidden'), true);
    assert.equal(vmRun.getEl('setup-progress').textContent, '2 / 3');

    const browserDismissedStatus = structuredClone(otherPageStatus);
    browserDismissedStatus.settings.dashboardSetupDismissedPages = { browser: true };
    vmRun.emitWindow('lmcp:state', browserDismissedStatus);
    assert.equal(vmRun.getEl('btn-reopen-setup').classList.contains('hidden'), false);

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
    const browserHtml = expandDashboardClientBundles(renderDashboardHtml());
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
    assert.match(cardHtml, /<table class="synthetic-tools-table" aria-label="[^"]+">/);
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

  it('renders Self-Repair buttons across all 9 service dashboards and highlights Desktop Remote Plugin errors', () => {
    /**
     * @param {string} id
     * @param {string} name
     * @param {number} port
     */
    const mkSvc = (id, name, port) => ({
      id,
      name,
      port,
      routePrefix: `/${id}`,
      dashboardPath: `/${id}`,
      trayEnabled: true,
      enabled: true,
      state: /** @type {'running'} */ ('running'),
    });

    const browserHtml = expandDashboardClientBundles(renderDashboardHtml());
    assert.match(browserHtml, /data-action="self-repair-service"\s+data-service="browser"/);

    const desktopErrHtml = renderDesktopDashboardView({
      services: [mkSvc('desktop', 'Local Desktop', 8935)],
      readOnly: false,
      globalReadOnly: false,
      allowScreenCapture: true,
      allowClipboardWrite: true,
      maxImageWidth: 1280,
      imageQuality: 80,
      meshcentralSettings: {
        enabled: true,
        port: 4430,
        externalHost: '',
      },
      meshcentral: {
        state: 'crashed',
        enabled: true,
        installed: true,
        port: 4430,
        lanOnly: false,
        externalHost: '',
        lastError: 'Port 127.0.0.1:4430 is already in use by another process.',
        pid: null,
        restartCount: 1,
        localNodeId: null,
        agentEnrolled: true,
        agentOnline: false,
        baseDir: '/tmp/mc',
        dataDir: '/tmp/mc/data',
        loginKeyFile: '/tmp/mc/mcp-loginkey.txt',
      },
    });
    const desktopRepairButtons = [
      ...desktopErrHtml.matchAll(/<button[^>]*data-action="self-repair-service"[^>]*data-service="desktop"[^>]*>/g),
    ];
    assert.equal(
      desktopRepairButtons.length,
      3,
      'Expected Self-Repair in Desktop Status, Remote Plugin card, and section bar'
    );
    for (const match of desktopRepairButtons) {
      assert.match(match[0], /class="btn warn"/, `Expected .warn highlight on Desktop button: ${match[0]}`);
    }

    const desktopOkHtml = renderDesktopDashboardView({
      services: [mkSvc('desktop', 'Local Desktop', 8935)],
      readOnly: false,
      globalReadOnly: false,
      allowScreenCapture: true,
      allowClipboardWrite: true,
      maxImageWidth: 1280,
      imageQuality: 80,
      meshcentralSettings: {
        enabled: true,
        port: 4430,
        externalHost: '',
      },
      meshcentral: {
        state: 'running',
        enabled: true,
        installed: true,
        port: 4430,
        lanOnly: false,
        externalHost: '',
        lastError: null,
        pid: 1234,
        restartCount: 0,
        localNodeId: 'node-1',
        agentEnrolled: true,
        agentOnline: true,
        baseDir: '/tmp/mc',
        dataDir: '/tmp/mc/data',
        loginKeyFile: '/tmp/mc/mcp-loginkey.txt',
      },
    });
    const desktopOkButtons = [
      ...desktopOkHtml.matchAll(/<button[^>]*data-action="self-repair-service"[^>]*data-service="desktop"[^>]*>/g),
    ];
    assert.equal(desktopOkButtons.length, 3);
    for (const match of desktopOkButtons) {
      assert.doesNotMatch(
        match[0],
        /\bwarn\b/,
        `Expected no .warn highlight when Desktop & Remote Plugin are healthy: ${match[0]}`
      );
    }

    const folderHtml = renderFolderDashboardView({
      services: [mkSvc('folder', 'Local Folder', 8932)],
      mounts: [],
      presets: [],
      snapshots: [],
      audit: [],
      readOnly: false,
      shellEnabled: false,
    });
    assert.match(folderHtml, /data-action="self-repair-service"\s+data-service="folder"/);

    const terminalHtml = renderTerminalDashboardView({
      services: [mkSvc('terminal', 'Local Terminal', 8934)],
      sessions: [],
      readOnly: false,
      approvalRequired: false,
      maxSessions: 5,
    });
    assert.match(terminalHtml, /data-action="self-repair-service"\s+data-service="terminal"/);

    const downloadHtml = renderDownloadDashboardView({
      services: [mkSvc('download', 'Local Download', 8936)],
      readOnly: false,
      downloads: [],
      mdm: {
        state: 'running',
        enabled: true,
        installed: true,
        version: '0.6.0',
        appBin: '/bin/mdm',
        cliBin: '/bin/mdm-cli',
        pid: 100,
        ipcPort: 9999,
        dataDir: '/tmp/dl',
        downloadDir: '/tmp/Downloads',
        downloadDirValid: true,
        configWarning: null,
        lastError: null,
        restartCount: 0,
      },
    });
    assert.match(downloadHtml, /data-action="self-repair-service"\s+data-service="download"/);

    const connectorHtml = renderConnectorDashboardView({
      enabled: true,
      state: 'running',
      readOnly: false,
      connections: [],
    });
    assert.match(connectorHtml, /data-action="self-repair-service"\s+data-service="connector"/);

    const dbHtml = renderDbDashboardView({
      settings: {},
      status: { state: 'running', connections: [] },
      services: [{ id: 'db', label: 'Local DB', enabled: true, state: 'running' }],
    });
    assert.match(dbHtml, /data-action="self-repair-service"\s+data-service="db"/);

    const sshHtml = renderSshDashboardHtml({
      settings: {},
      status: { state: 'running', hosts: [] },
      services: [mkSvc('ssh', 'Local SSH', 8939)],
    });
    assert.match(sshHtml, /data-action="self-repair-service"\s+data-service="ssh"/);

    const automationHtml = renderAutomationDashboardView({
      settings: {},
      status: { state: 'running' },
      services: [mkSvc('automation', 'Local Automation', 8940)],
    });
    assert.match(automationHtml, /data-action="self-repair-service"\s+data-service="automation"/);

    const svcScript = renderServiceClientScript({
      serviceId: 'folder',
      serviceLabel: 'Local Folder',
      snippetServerName: 'local-folder',
      settingsEndpoint: '/api/folder/settings',
      localUrl: 'http://127.0.0.1:8932/mcp',
      disabledTools: [],
      auditEntries: [],
      refreshSectionIds: ['sec-folder-overview'],
    });
    assert.match(SERVICE_DASHBOARD_CLIENT_JS, /action === 'self-repair-service'/);
    assert.match(SERVICE_DASHBOARD_CLIENT_JS, /window\.lmcpRunSelfRepair\(/);
    assert.match(SERVICE_DASHBOARD_CLIENT_JS, /lmcp:service-repaired/);
    const svcScriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(svcScript);
    assert.ok(svcScriptMatch);
    assert.doesNotThrow(() => new vm.Script(svcScriptMatch[1], { filename: 'service-helper.inline.js' }));

    const sharedHtml = expandDashboardClientBundles(
      renderSharedDashboardView({
        services: [
          mkSvc('desktop', 'Local Desktop', 8935),
          { ...mkSvc('folder', 'Local Folder', 8932), state: 'error' },
        ],
        tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
        linkMode: 'oauth',
        keys: [],
        pendingOAuth: [],
        oauthClients: [],
      })
    );
    assert.match(sharedHtml, /action === 'run-self-repair'/);
    assert.match(sharedHtml, /action === 'self-repair-service'/);
    assert.match(sharedHtml, /window\.lmcpRunSelfRepair\(/);
    assert.match(sharedHtml, /lmcp:request-refresh/);
    assert.match(sharedHtml, /<button[^>]*class="btn warn"[^>]*id="btn-run-self-repair"/);
    assert.match(
      sharedHtml,
      /<button[^>]*class="btn(?: btn-sm)? warn"[^>]*data-action="self-repair-service"[^>]*data-service="folder"/
    );
    assert.match(
      sharedHtml,
      /<button[^>]*class="btn(?: btn-sm)?"[^>]*data-action="self-repair-service"[^>]*data-service="desktop"/
    );
  });

  it('executes window.lmcpRunSelfRepair across formatting, port conflicts, manual commands, and errors', async () => {
    const shellHtml = expandDashboardClientBundles(
      renderDashboardShell({
        title: 'Test',
        activeId: 'shared',
        navItems: [{ id: 'shared', label: 'Local MCP Dashboard', href: '/' }],
        bodyHtml: '<div id="root"></div>',
      })
    );
    const scriptMatches = [...shellHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length >= 1);
    const shellScript = scriptMatches[0][1];
    assert.doesNotThrow(() => new vm.Script(shellScript, { filename: 'dashboard-shell.inline.js' }));

    class MockElement {
      /** @param {string} [tagName] */
      constructor(tagName = 'div') {
        this.tagName = tagName;
        this.id = '';
        this.className = '';
        this.textContent = '';
        this.innerHTML = '';
        this.disabled = false;
        this.style = {};
        /** @type {Record<string, string>} */
        this.attributes = {};
        /** @type {MockElement[]} */
        this.children = [];
        this.classList = {
          add: () => {},
          remove: () => {},
          toggle: () => {},
        };
      }
      /** @param {string} name */
      getAttribute(name) {
        return this.attributes[name] ?? null;
      }
      /** @param {string} name @param {string} val */
      setAttribute(name, val) {
        this.attributes[name] = String(val);
      }
      /** @param {string} name */
      removeAttribute(name) {
        delete this.attributes[name];
      }
      addEventListener() {}
      removeEventListener() {}
      focus() {}
      /** @param {MockElement} child */
      appendChild(child) {
        this.children.push(child);
        return child;
      }
      /** @param {...MockElement} nodes */
      replaceChildren(...nodes) {
        this.children = nodes;
      }
      /** @returns {MockElement[]} */
      querySelectorAll() {
        return [];
      }
      querySelector() {
        return null;
      }
      /** @param {string} sel */
      closest(sel) {
        return sel.includes('[data-global-diagnostics]') && this.attributes['data-global-diagnostics'] ? this : null;
      }
      contains() {
        return false;
      }
    }
    class MockHTMLButtonElement extends MockElement {
      constructor() {
        super('button');
      }
    }

    /** @type {Array<{ url: string, body: any }>} */
    const posts = [];
    /** @type {Array<Record<string, any>>} */
    const confirmCalls = [];
    /** @type {Array<{ msg: string, opts: any }>} */
    const toasts = [];
    /** @type {Array<{ text: string, opts: any }>} */
    const copies = [];
    /** @type {Array<any>} */
    let nextResponses = [];
    /** @type {boolean[]} */
    let nextConfirmAnswers = [];
    /** @type {Array<(ev: any) => any>} */
    const docClickListeners = [];
    /** @type {Set<MockElement>} */
    const liveButtons = new Set();
    /** @type {((opts: Record<string, any>) => Promise<boolean> | boolean) | null} */
    let onConfirmHook = null;

    const doc = {
      activeElement: null,
      body: new MockElement('body'),
      documentElement: new MockElement('html'),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: (/** @type {string} */ sel) => {
        if (sel.includes('self-repair-service')) {
          return Array.from(liveButtons).filter((el) => el.attributes['data-action'] === 'self-repair-service');
        }
        if (sel.includes('run-self-repair') || sel.includes('data-global-diagnostics="repair"')) {
          return Array.from(liveButtons).filter(
            (el) =>
              el.attributes['data-action'] === 'run-self-repair' ||
              el.attributes['data-global-diagnostics'] === 'repair'
          );
        }
        return [];
      },
      createElement: (/** @type {string} */ tag) =>
        tag === 'button' ? new MockHTMLButtonElement() : new MockElement(tag),
      addEventListener: (/** @type {string} */ type, /** @type {(ev: any) => any} */ fn) => {
        if (type === 'click') docClickListeners.push(fn);
      },
      removeEventListener: () => {},
      contains: (/** @type {MockElement} */ el) => liveButtons.has(el),
    };

    const windowObj = {
      location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1:8933' },
      innerWidth: 1280,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 0,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      requestAnimationFrame: (/** @type {() => void} */ cb) => cb(),
    };

    const ctx = vm.createContext({
      window: windowObj,
      document: doc,
      Element: MockElement,
      HTMLElement: MockElement,
      HTMLButtonElement: MockHTMLButtonElement,
      HTMLInputElement: class extends MockElement {},
      HTMLSelectElement: class extends MockElement {},
      HTMLTextAreaElement: class extends MockElement {},
      HTMLDetailsElement: class extends MockElement {},
      HTMLAnchorElement: class extends MockElement {},
      CustomEvent: class {
        /** @param {string} type @param {{ detail?: any }} [init] */
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      CSS: { escape: (/** @type {string} */ s) => s },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      console,
      URL,
      encodeURIComponent,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Set,
      Map,
      Promise,
      Date,
      Math,
      Error,
      RegExp,
      Intl,
    });
    vm.runInContext(shellScript, ctx, { filename: 'dashboard-shell.inline.js' });

    /** @type {any} */ (windowObj).lmcpPostJson = async (/** @type {string} */ url, /** @type {any} */ body) => {
      posts.push({ url, body });
      const next = nextResponses.shift();
      if (next instanceof Error) throw next;
      return next;
    };
    /** @type {any} */ (windowObj).lmcpConfirm = async (/** @type {Record<string, any>} */ opts) => {
      confirmCalls.push(opts);
      if (onConfirmHook) return await onConfirmHook(opts);
      return nextConfirmAnswers.shift() ?? false;
    };
    /** @type {any} */ (windowObj).showToast = (/** @type {string} */ msg, /** @type {any} */ opts) => {
      toasts.push({ msg, opts });
    };
    /** @type {any} */ (windowObj).lmcpCopyWithToast = async (/** @type {string} */ text, /** @type {any} */ opts) => {
      copies.push({ text, opts });
      return true;
    };

    const runSelfRepair = /** @type {any} */ (windowObj).lmcpRunSelfRepair;
    assert.equal(typeof runSelfRepair, 'function');

    // 1. Single-service repair + check formatting + button state restore
    const btn = new MockHTMLButtonElement();
    btn.textContent = 'Self-Repair';
    nextResponses = [
      {
        ok: true,
        summary: 'Local Desktop repaired',
        fixedCount: 1,
        remainingCount: 0,
        checks: [
          { id: 'pkg', label: 'Package', status: 'ok', detail: 'Installed' },
          { id: 'cfg', label: 'Config', status: 'fixed', detail: 'Repaired permissions', actionTaken: 'chmod 600' },
          { id: 'cert', label: 'TLS Cert', status: 'warn', detail: 'Expiring soon' },
          { id: 'port', label: 'Port 4430', status: 'action_required', detail: 'Conflict' },
          { id: 'agent', label: 'Agent', status: 'failed', detail: 'Offline' },
        ],
      },
    ];
    let completed = 0;
    await runSelfRepair({
      serviceId: 'desktop',
      title: 'Local Desktop Self-Repair',
      triggerBtn: btn,
      onComplete: () => {
        completed += 1;
      },
    });
    assert.equal(posts[0].url, '/api/services/desktop/self-repair');
    assert.equal(btn.textContent, 'Self-Repair');
    assert.equal(btn.disabled, false);
    assert.equal(completed, 1);
    assert.match(confirmCalls[0].details, /Fixed: 1 · Remaining: 0/);
    assert.match(confirmCalls[0].details, /\[OK\] Package: Installed/);
    assert.match(confirmCalls[0].details, /\[FIXED\] Config: Repaired permissions \(Action: chmod 600\)/);
    assert.match(confirmCalls[0].details, /\[WARN\] TLS Cert: Expiring soon/);
    assert.match(confirmCalls[0].details, /\[ACTION REQUIRED\] Port 4430: Conflict/);
    assert.match(confirmCalls[0].details, /\[FAILED\] Agent: Offline/);

    // 2. Port conflict: decline switch -> accept danger Force-Kill PID
    posts.length = 0;
    confirmCalls.length = 0;
    nextResponses = [
      {
        ok: false,
        summary: 'Port 4430 is in use',
        portConflicts: [
          {
            serviceId: 'desktop',
            port: 4430,
            suggestedPort: 4431,
            listeners: [{ pid: 9999, name: 'other.exe', commandLine: 'other.exe --serve', isOrphanedSidecar: false }],
          },
        ],
        services: [{ serviceId: 'desktop', label: 'Local Desktop', checks: [] }],
        checks: [{ id: 'tunnel', label: 'Public Tunnel', status: 'ok', detail: 'Connected' }],
      },
      { ok: true, summary: 'Port conflict resolved', checks: [] },
    ];
    nextConfirmAnswers = [false, true, false];
    await runSelfRepair({ endpoint: '/api/self-repair', title: 'System Self-Repair' });
    assert.equal(posts[0].url, '/api/self-repair');
    assert.match(confirmCalls[0].details, /=== Local Desktop ===/);
    assert.match(confirmCalls[0].details, /=== Tunnel & Core ===/);
    assert.equal(confirmCalls[0].confirmLabel, 'Switch to Port 4431');
    assert.equal(confirmCalls[1].danger, true);
    assert.equal(confirmCalls[1].confirmLabel, 'Force-Kill PID 9999 (other.exe) & Restart');
    assert.equal(posts[1].url, '/api/services/desktop/self-repair');
    assert.deepEqual(JSON.parse(JSON.stringify(posts[1].body)), { forceKillPortConflict: true });

    // 3. Port conflict: accept switch port
    posts.length = 0;
    confirmCalls.length = 0;
    nextResponses = [
      {
        ok: false,
        summary: 'Port 8931 is in use',
        portConflict: { serviceId: 'browser', port: 8931, suggestedPort: 8932, listeners: [] },
      },
      { ok: true, summary: 'Switched to port 8932', checks: [] },
    ];
    nextConfirmAnswers = [true, false];
    await runSelfRepair({ serviceId: 'browser', title: 'Local Browser Self-Repair' });
    assert.equal(posts[1].url, '/api/services/browser/self-repair');
    assert.deepEqual(JSON.parse(JSON.stringify(posts[1].body)), { switchPort: true });

    // 4. Manual command fallback
    posts.length = 0;
    confirmCalls.length = 0;
    nextResponses = [
      {
        ok: false,
        summary: 'UAC cancelled',
        manualCommand: 'node bin/local-mcp.js desktop install-agent',
        steps: ['Open elevated terminal', 'Run the command'],
      },
    ];
    nextConfirmAnswers = [true];
    await runSelfRepair({ serviceId: 'desktop', title: 'Local Desktop Self-Repair' });
    assert.equal(confirmCalls[0].confirmLabel, 'Copy Command');
    assert.match(confirmCalls[0].details, /1\. Open elevated terminal/);
    assert.equal(copies[0].text, 'node bin/local-mcp.js desktop install-agent');
    assert.deepEqual(JSON.parse(JSON.stringify(copies[0].opts)), { successMessage: 'Command copied' });

    // 5. Error handling (HTTP 403 / 409)
    posts.length = 0;
    confirmCalls.length = 0;
    toasts.length = 0;
    const errBtn = new MockHTMLButtonElement();
    errBtn.textContent = 'Run Self-Repair';
    const httpErr = Object.assign(new Error('Loopback required'), {
      status: 403,
      data: { error: 'Loopback required' },
    });
    nextResponses = [httpErr];
    let errCompleted = 0;
    await runSelfRepair({
      endpoint: '/api/self-repair',
      triggerBtn: errBtn,
      onComplete: () => {
        errCompleted += 1;
      },
    });
    assert.equal(errBtn.textContent, 'Run Self-Repair');
    assert.equal(errBtn.disabled, false);
    assert.equal(errCompleted, 1);
    assert.match(confirmCalls[0].details, /HTTP status: 403/);
    assert.equal(toasts[0].opts.type, 'error');

    // 6. Global diagnostics banner repair button routes through lmcpRunSelfRepair
    posts.length = 0;
    confirmCalls.length = 0;
    nextResponses = [{ ok: true, summary: 'All healthy', checks: [], diagnostics: [] }];
    const diagBtn = new MockHTMLButtonElement();
    diagBtn.setAttribute('data-global-diagnostics', 'repair');
    diagBtn.textContent = 'Run Self-Repair';
    for (const fn of docClickListeners) {
      await fn({ target: diagBtn });
    }
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, '/api/self-repair');

    // 7. Multi-conflict sequential handling + manualCommand prompt after declined conflict + multiple unique manualCommands
    posts.length = 0;
    confirmCalls.length = 0;
    copies.length = 0;
    toasts.length = 0;
    nextResponses = [
      {
        ok: false,
        summary: 'Multiple issues require attention',
        portConflicts: [
          {
            serviceId: 'browser',
            port: 8931,
            suggestedPort: 8932,
            listeners: [{ pid: 111, name: 'app1.exe', commandLine: 'app1.exe', isOrphanedSidecar: false }],
          },
          {
            serviceId: 'desktop',
            port: 4430,
            suggestedPort: 4431,
            listeners: [{ pid: 222, name: 'app2.exe', commandLine: 'app2.exe', isOrphanedSidecar: false }],
          },
        ],
        services: [
          {
            serviceId: 'browser',
            label: 'Local Browser',
            checks: [{ id: 'cdp', label: 'CDP', status: 'action_required', detail: 'Launch Chrome' }],
            manualCommand: 'chrome --remote-debugging-port=9222',
            steps: ['Close Chrome', 'Relaunch with flag'],
          },
          {
            serviceId: 'desktop',
            label: 'Local Desktop',
            checks: [{ id: 'agent', label: 'Agent', status: 'action_required', detail: 'Install manually' }],
            manualCommand: 'node bin/local-mcp.js desktop install-agent',
            steps: ['Open elevated terminal'],
          },
          {
            serviceId: 'desktop',
            label: 'Local Desktop (dup)',
            checks: [],
            manualCommand: 'node bin/local-mcp.js desktop install-agent',
          },
        ],
      },
      { ok: true, summary: 'Browser switched to port 8932', checks: [] },
    ];
    // Conflict 1: accept switch -> Conflict 2: decline switch, decline kill -> Manual cmd 1: copy -> Manual cmd 2: close
    nextConfirmAnswers = [true, false, false, true, false];
    let multiCompleteCalls = 0;
    await runSelfRepair({
      endpoint: '/api/self-repair',
      title: 'System Self-Repair',
      onComplete: () => {
        multiCompleteCalls += 1;
      },
    });
    assert.equal(multiCompleteCalls, 1, 'onComplete must run exactly once after entire repair + follow-up flow');
    assert.equal(posts.length, 2);
    assert.equal(posts[1].url, '/api/services/browser/self-repair');
    assert.deepEqual(JSON.parse(JSON.stringify(posts[1].body)), { switchPort: true });
    assert.equal(toasts[0].opts.type, 'warn', 'Non-ok without failed check should use warn toast');
    assert.equal(confirmCalls.length, 5);
    assert.match(confirmCalls[0].title, /Port Conflict 1 of 2/);
    assert.match(confirmCalls[1].title, /Port Conflict 2 of 2/);
    assert.equal(confirmCalls[2].danger, true);
    assert.equal(confirmCalls[3].confirmLabel, 'Copy Command');
    assert.equal(confirmCalls[4].confirmLabel, 'Copy Command');
    assert.equal(copies.length, 1);
    assert.equal(copies[0].text, 'chrome --remote-debugging-port=9222');

    // 8. Concurrent click guard + detached triggerBtn safety + aria-busy
    posts.length = 0;
    confirmCalls.length = 0;
    liveButtons.clear();
    const detachedBtn = new MockHTMLButtonElement();
    detachedBtn.setAttribute('data-action', 'self-repair-service');
    detachedBtn.setAttribute('data-service', 'desktop');
    detachedBtn.textContent = 'Self-Repair';
    const liveBtn = new MockHTMLButtonElement();
    liveBtn.setAttribute('data-action', 'self-repair-service');
    liveBtn.setAttribute('data-service', 'desktop');
    liveBtn.textContent = 'Self-Repair';
    liveButtons.add(detachedBtn);
    liveButtons.add(liveBtn);

    nextResponses = [
      {
        ok: false,
        summary: 'Port 4430 busy',
        portConflict: { serviceId: 'desktop', port: 4430, suggestedPort: 4431, listeners: [] },
      },
      { ok: true, summary: 'Switched', checks: [] },
    ];
    let secondCallResult = 'unset';
    onConfirmHook = async () => {
      // Simulate detached banner button replaced by live button + concurrent duplicate click while modal open
      liveButtons.delete(detachedBtn);
      secondCallResult = await runSelfRepair({
        serviceId: 'desktop',
        title: 'Local Desktop Self-Repair',
        triggerBtn: liveBtn,
      });
      onConfirmHook = null;
      return true;
    };
    nextConfirmAnswers = [false];
    await runSelfRepair({
      serviceId: 'desktop',
      title: 'Local Desktop Self-Repair',
      triggerBtn: detachedBtn,
    });
    assert.equal(secondCallResult, null, 'Concurrent repair on same endpoint must be ignored');
    assert.equal(posts.length, 2);
    assert.equal(liveBtn.textContent, 'Self-Repair');
    assert.equal(liveBtn.disabled, false);
    assert.equal(liveBtn.getAttribute('aria-busy'), null);

    // 9. Verify A11y details attributes & banner copy in shell script
    assert.match(shellScript, /detailsEl\.setAttribute\('role', 'region'\)/);
    assert.match(shellScript, /detailsEl\.setAttribute\('aria-label', 'Diagnostic details'\)/);
    assert.match(shellScript, /detailsEl\.setAttribute\('tabindex', '0'\)/);
    assert.match(shellScript, /System Diagnostics — Action Needed/);
    assert.match(shellScript, /System Diagnostics — Warnings/);
    assert.match(shellScript, /System Diagnostics — Auto-Repaired/);
    assert.match(shellScript, /hasDegraded \|\| hasWarning \? 'warn' : 'primary'/);
    assert.match(shellScript, /setAttribute\('aria-busy', 'true'\)/);
  });

  it('handles POST /api/services/:id/self-repair (200/400/403) and keeps api-docs-catalog parity', async () => {
    /** @type {Array<{ serviceId: string, opts: Record<string, any> }>} */
    const calls = [];
    let broadcastCount = 0;
    const mockAudit = {
      on: () => {},
      off: () => {},
      list: () => [],
    };
    const mockController = {
      getStatusSnapshot: async () => ({ services: [], proxy: { paused: false } }),
      runSelfRepair: async () => ({
        ok: false,
        statusCode: 409,
        summary: 'Repair already in progress',
        checks: [],
        fixedCount: 0,
        remainingCount: 0,
      }),
      runServiceSelfRepair: async (/** @type {string} */ serviceId, /** @type {Record<string, any>} */ opts) => {
        calls.push({ serviceId, opts });
        return {
          serviceId,
          label: 'Local Desktop',
          ok: true,
          statusCode: 200,
          summary: 'All checks passed',
          checks: [],
          fixedCount: 0,
          remainingCount: 0,
        };
      },
    };
    const server = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: /** @type {any} */ (mockAudit),
      controller: /** @type {any} */ (mockController),
    });
    const origBroadcastState = server.broadcastState.bind(server);
    server.broadcastState = (/** @type {any} */ st) => {
      broadcastCount += 1;
      origBroadcastState(st);
    };
    const port = await server.start();
    try {
      const base = `http://127.0.0.1:${port}`;

      // 400 for unknown service
      const badRes = await fetch(`${base}/api/services/unknown/self-repair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(badRes.status, 400);

      // 403 for non-loopback (simulated reverse-proxy header) skips broadcastState
      const remoteRes = await fetch(`${base}/api/services/desktop/self-repair`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.10',
        },
        body: '{}',
      });
      assert.equal(remoteRes.status, 403);
      assert.equal(calls.length, 0);
      assert.equal(broadcastCount, 0);

      // POST /api/self-repair returns 403 for non-loopback even with malformed JSON body (checked before readJsonBody)
      const sharedRemoteRes = await fetch(`${base}/api/self-repair`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.10',
        },
        body: '{invalid-json',
      });
      assert.equal(sharedRemoteRes.status, 403);
      assert.equal(broadcastCount, 0);

      // POST /api/self-repair skips broadcastState on 409 conflict
      const conflictRes = await fetch(`${base}/api/self-repair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(conflictRes.status, 409);
      assert.equal(broadcastCount, 0);

      // 200 on loopback with forwarded flags
      const okRes = await fetch(`${base}/api/services/desktop/self-repair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ forceKillPortConflict: true, switchPort: false }),
      });
      assert.equal(okRes.status, 200);
      const okData = await okRes.json();
      assert.equal(okData.ok, true);
      assert.equal(okData.serviceId, 'desktop');
      assert.equal(okData.statusCode, undefined);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].serviceId, 'desktop');
      assert.equal(calls[0].opts.isLoopback, true);
      assert.equal(calls[0].opts.forceKillPortConflict, true);
      assert.equal(calls[0].opts.switchPort, false);
      assert.equal(broadcastCount, 1);

      // API catalog parity entries exist
      const perServiceDoc = API_ENDPOINTS.find((ep) => ep.id === 'service-self-repair-post');
      assert.ok(perServiceDoc);
      assert.equal(perServiceDoc.method, 'POST');
      assert.equal(perServiceDoc.path, '/api/services/:id/self-repair');

      const sharedDoc = API_ENDPOINTS.find((ep) => ep.id === 'self-repair-post');
      assert.ok(sharedDoc);
      assert.equal(sharedDoc.method, 'POST');
      assert.equal(sharedDoc.path, '/api/self-repair');
    } finally {
      await server.stop();
    }
  });

  it('renders adaptive left section-nav rail, dot-rail toggle, and mobile section drawer outside <main>', () => {
    const html = expandDashboardClientBundles(renderDashboardHtml());
    assert.match(html, /id="lmcp-page-layout"/);
    assert.match(html, /id="lmcp-section-rail"/);
    assert.match(html, /id="lmcp-rail-toggle"/);
    assert.match(html, /id="lmcp-mobile-nav-btn"/);
    assert.match(html, /id="lmcp-mobile-nav-dialog"/);
    assert.match(html, /window\.lmcpSyncSectionNav = syncSectionNav/);
    const railIdx = html.indexOf('id="lmcp-section-rail"');
    const mainIdx = html.indexOf('<main id="main-content"');
    const drawerIdx = html.indexOf('id="lmcp-mobile-nav-dialog"');
    const mainCloseIdx = html.indexOf('</main>');
    assert.ok(railIdx > 0 && railIdx < mainIdx, 'section rail must sit outside <main>');
    assert.ok(drawerIdx > mainCloseIdx, 'mobile section drawer dialog must sit outside <main>');
  });
});

it('renderFormModalHtml and Task Agent priority modal render cleanly', () => {
  const modalHtml = renderFormModalHtml({
    id: 'test-modal',
    title: 'Test Dialog',
    subtitle: 'Helper subtitle',
    size: 'lg',
    bodyHtml: '<p>Body content</p>',
  });
  assert.ok(modalHtml.includes('<dialog id="test-modal" class="lmcp-form-dialog lmcp-form-dialog-lg"'));
  assert.ok(modalHtml.includes('data-lmcp-modal-close'));
  assert.ok(modalHtml.includes('<p>Body content</p>'));

  const agentHtml = renderTaskAgentSectionHtml({
    serviceId: 'folder',
    enabledLabel: 'Enable Folder Agent',
    enabledDesc: 'Runs local folder tasks.',
  });
  assert.ok(agentHtml.includes('ta-priority-bar'));
  assert.ok(agentHtml.includes('data-lmcp-modal-open="folder-priority-modal"'));
  assert.ok(agentHtml.includes('<dialog id="folder-priority-modal"'));
  assert.ok(agentHtml.includes('id="folder-local-fallback-order-summary"'));
  assert.ok(agentHtml.includes('id="folder-cloud-fallback-order-summary"'));
});

describe('Per-Tool Access group toggles (Phase 3)', () => {
  it('renders group toggle switches with checked, unchecked, indeterminate, and disabled states', async () => {
    const { renderToolTogglesHtml } = await import('../../src/shared/service-dashboard-helpers.js');
    const html = renderToolTogglesHtml(
      [
        { name: 'read_a', category: 'read' },
        { name: 'read_b', category: 'read' },
        { name: 'write_a', category: 'write' },
        { name: 'write_b', category: 'write' },
        { name: 'locked_a', category: 'combo' },
      ],
      ['write_a'],
      false,
      ['locked_a'],
      [
        { key: 'read', label: 'Read' },
        { key: 'write', label: 'Write' },
        { key: 'combo', label: 'Combo' },
      ]
    );
    // Read: all enabled -> checked, not indeterminate
    assert.match(html, /data-action="toggle-tool-group" data-group="read" data-indeterminate="false" checked/);
    // Write: 1 of 2 enabled -> indeterminate, unchecked
    assert.match(html, /data-action="toggle-tool-group" data-group="write" data-indeterminate="true"\s+\/>/);
    // Combo: all blocked -> disabled
    assert.match(html, /data-action="toggle-tool-group" data-group="combo" data-indeterminate="false"\s+disabled/);
  });
});

describe('Wave 6A shared dashboard UI builders and parity fixes', () => {
  it('renders standardized Service Status card, Security Posture card, empty table row, and modal footer', async () => {
    const {
      renderEmptyTableRowHtml,
      renderFormModalHtml,
      renderScreenshotGallerySectionHtml,
      renderSecurityPostureCardHtml,
      renderServiceClientScript,
      renderServiceStatusCardHtml,
    } = await import('../../src/shared/service-dashboard-helpers.js');

    const svcCard = renderServiceStatusCardHtml({
      serviceId: 'ssh',
      statusLabel: 'RUNNING',
      statusClass: 'status-ok',
      running: true,
      detailText: '2 active hosts',
    });
    assert.match(svcCard, /class="card overview-card status-ok"/);
    assert.match(svcCard, /data-action="restart-service" data-service="ssh" data-mode="quick"/);
    assert.match(
      svcCard,
      /class="btn btn-danger-hover" data-action="restart-service" data-service="ssh" data-mode="full"/
    );
    assert.match(svcCard, /data-action="self-repair-service" data-service="ssh"/);
    assert.match(svcCard, /btn-label-hide-sm">Repair</);
    assert.match(svcCard, /2 active hosts/);

    const roCard = renderSecurityPostureCardHtml({
      readOnly: true,
      globalReadOnly: true,
      detailText: 'Origin Lock: ON',
    });
    assert.match(roCard, /class="card overview-card status-warn"/);
    assert.match(roCard, /data-action="toggle-readonly-btn" data-value="false" disabled/);
    assert.doesNotMatch(roCard, /class="lock-hint"/);

    assert.equal(
      renderEmptyTableRowHtml(5, 'No <items>'),
      '<tr><td colspan="5" class="muted">No &lt;items&gt;</td></tr>'
    );

    const modalHtml = renderFormModalHtml({
      id: 'demo-modal',
      title: 'Demo',
      bodyHtml: '<input type="text" />',
      footerHtml: '<button type="submit" class="btn primary">Save</button>',
    });
    assert.match(modalHtml, /class="btn btn-sm lmcp-form-dialog-close"/);
    assert.match(modalHtml, /<div class="lmcp-form-dialog-footer">[\s\S]*Save[\s\S]*<\/div>/);

    const galleryHtml = renderScreenshotGallerySectionHtml({
      serviceId: 'browser',
      sectionId: 'sec-shots',
      emptyText: 'None',
      screenshots: [{ id: 's1', toolName: 'shot' }],
    });
    assert.match(galleryHtml, /<dialog id="browser-lightbox" class="lightbox"/);
    assert.match(galleryHtml, /id="browser-shots-empty" class="meta hidden"/);

    const _svcScript = renderServiceClientScript({
      serviceId: 'ssh',
      serviceLabel: 'Local SSH',
      snippetServerName: 'local-ssh',
      settingsEndpoint: '/api/ssh/settings',
      localUrl: 'http://127.0.0.1:8932/ssh/mcp',
      disabledTools: [],
      auditEntries: [],
      refreshSectionIds: ['sec-overview'],
    });
    assert.match(SERVICE_DASHBOARD_CLIENT_JS, /window\.lmcpRefreshView = refreshView;/);
    assert.match(SERVICE_DASHBOARD_CLIENT_JS, /hasAttribute\('data-idiomorph-ignore'\)/);
  });

  it('hydrates SSR state on /browser and uses .btn-sm / aria attributes across shared Hub, API Docs, Playground, and Palette', async () => {
    const { renderApiDocsParts } = await import('../../src/shared/dashboard-api-docs.js');
    const { renderCommandPaletteHtml, renderCommandPaletteTriggerHtml, getCommandPaletteClientScript } =
      await import('../../src/shared/dashboard-command-palette.js');
    const { getDateTimeClientScript } = await import('../../src/shared/dashboard-datetime.js');
    const { downgradeHeadingsHtml } = await import('../../src/shared/dashboard-hub.js');
    const { renderPlaygroundParts } = await import('../../src/shared/dashboard-playground.js');
    const { renderDashboardShell } = await import('../../src/shared/dashboard-shell.js');
    const { renderSharedDashboardView } = await import('../../src/shared/shared-dashboard-view.js');

    const browserSsr = expandDashboardClientBundles(
      renderDashboardHtml([], {
        setupDismissed: true,
        collapsedSections: { 'sec-telemetry': true },
        serviceStatus: 'RUNNING',
        serviceEnabled: true,
        readOnly: false,
        globalReadOnly: false,
        approvalEnabled: true,
      })
    );
    assert.match(browserSsr, /id="btn-reopen-setup"[^>]*>/);
    assert.doesNotMatch(browserSsr, /id="btn-reopen-setup"[^>]*\bhidden\b/);
    assert.match(browserSsr, /data-section-id="sec-telemetry">/);
    assert.match(browserSsr, /class="card overview-card status-ok"/);
    assert.match(browserSsr, /id="browser-sec-posture">PROTECTED</);

    assert.equal(
      downgradeHeadingsHtml('<h1 id="top">Title</h1><h2>Sub</h2><pre><code><h1>Keep</h1></code></pre>'),
      '<h2 id="top">Title</h2><h3>Sub</h3><pre><code><h1>Keep</h1></code></pre>'
    );

    const api = renderApiDocsParts();
    assert.match(api.bodyHtml, /data-method="DELETE"/);
    assert.match(api.bodyHtml, /id="apidocs-count"[^>]*aria-live="polite"/);
    assert.match(api.scriptHtml, /const subHeadingTag = activeCategory === 'all' \? 'h4' : 'h3';/);

    const pg = renderPlaygroundParts([]);
    assert.match(pg.bodyHtml, /id="pg-raw-json"[^>]*aria-label="Raw JSON arguments"/);
    assert.match(pg.bodyHtml, /id="pg-status"[^>]*aria-live="polite"/);
    assert.match(pg.scriptHtml, /ArrowDown/);
    assert.match(pg.scriptHtml, /Tool output image /);

    assert.match(renderCommandPaletteTriggerHtml(), /class="btn btn-sm cmd-trigger-btn"/);
    assert.match(renderCommandPaletteHtml(), /aria-expanded="false"/);
    assert.match(renderCommandPaletteHtml(), /id="lmcp-cmd-close" class="btn btn-sm"/);
    assert.match(getCommandPaletteClientScript(), /aria-expanded', 'true'/);
    assert.match(getCommandPaletteClientScript(), /aria-expanded', 'false'/);
    assert.match(getCommandPaletteClientScript(), /highlightRangesHtml/);

    assert.match(getDateTimeClientScript(), /hasAttribute\('data-local-ts-empty'\).*?'—'/);

    const shellHtml = expandDashboardClientBundles(
      renderDashboardShell({
        title: 'Test',
        activeId: 'shared',
        navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
        bodyHtml: '<section id="sec-overview"><h2>Overview</h2></section>',
      })
    );
    assert.match(shellHtml, /id="shell-update-dot"[^>]*role="img"/);
    assert.match(shellHtml, /btn\.setAttribute\('aria-label', sec\.label\);/);
    assert.match(shellHtml, /id="lmcp-diff-mode-toggle" class="row hidden"/);
    assert.match(shellHtml, /useServerHtml \? p\.html/);
    assert.doesNotMatch(shellHtml, /btn-small/);

    const sharedHtml = expandDashboardClientBundles(
      renderSharedDashboardView({
        services: [],
        tunnel: { active: false, provider: 'none', publicBaseUrl: '', lastError: null, details: {} },
        linkMode: 'token',
        keys: [],
        pendingOAuth: [],
        oauthClients: [],
        settings: {},
      })
    );
    assert.match(sharedHtml, /hasAttribute\('data-idiomorph-ignore'\)/);
    assert.match(sharedHtml, /id="shared-audit-unread" class="pill hidden"/);
  });

  it('Phase A remediation: /browser toggle renderState, loopback-locked elevated guard, table aria-labels, and SCSS contrast/touch targets', () => {
    const browserHtml = expandDashboardClientBundles(renderDashboardHtml());
    assert.doesNotMatch(
      browserHtml,
      /\brender\(state\);/,
      'browser enable toggle must not call undefined render(state)'
    );
    assert.match(browserHtml, /state = data\.status;\s*renderState\(\);/);

    const sharedHtml = expandDashboardClientBundles(
      renderSharedDashboardView({
        services: [],
        tunnel: { active: false, provider: 'none', publicBaseUrl: '', lastError: null, details: {} },
        linkMode: 'token',
        keys: [],
        pendingOAuth: [],
        oauthClients: [],
        settings: {},
      })
    );
    assert.match(
      sharedHtml,
      /elevBtn\.disabled = svcRo \|\| elevBtn\.getAttribute\('data-loopback-locked'\) === 'true';/
    );

    const connectorHtml = renderConnectorDashboardView({
      services: [],
      servers: [],
      presets: [],
      audit: [],
      readOnly: false,
    });
    assert.match(connectorHtml, /<table aria-label="External MCP Servers">/);
    assert.match(connectorHtml, /<table aria-label="Built-in Presets">/);

    const desktopHtml = renderDesktopDashboardView({
      services: [],
      readOnly: false,
      globalReadOnly: false,
      allowScreenCapture: true,
      allowClipboardWrite: true,
      maxImageWidth: 1280,
      imageQuality: 80,
    });
    assert.match(desktopHtml, /<table aria-label="Active Remote Sessions">/);

    const automationHtml = renderAutomationDashboardView({
      services: [],
      workflows: [],
      runs: [],
      recentCalls: [],
      audit: [],
      readOnly: false,
    });
    assert.match(automationHtml, /<table aria-label="Recent Tool Calls for Macro Builder">/);

    const css = fs.readFileSync(path.join(process.cwd(), 'src/shared/css/common.scss'), 'utf8');
    assert.doesNotMatch(css, /\.pill\.disabled\s*\{[^}]*opacity:\s*0\.48/);
    assert.match(css, /\.audit-payload-link/);
    assert.match(css, /\.lmcp-dag-node:focus-visible/);
  });

  it('Phase B remediation: toggle redraws, RO write-tool gating, WeakSet morph guards, and Idiomorph ignore', () => {
    const browserHtml = expandDashboardClientBundles(renderDashboardHtml());
    assert.match(browserHtml, /if \(item\) item\.classList\.toggle\('disabled', Boolean\(next\)\);/);

    const shellHtml = expandDashboardClientBundles(
      renderDashboardShell({
        title: 'Test',
        activeId: 'shared',
        navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
        bodyHtml: '<section id="sec-overview"><h2>Overview</h2></section>',
      })
    );
    assert.match(shellHtml, /const __lmcpNoToggleBound = new WeakSet\(\);/);
    assert.match(shellHtml, /const __lmcpCollapseBound = new WeakSet\(\);/);
    assert.doesNotMatch(shellHtml, /data-collapse-bound/);

    const sharedHtml = expandDashboardClientBundles(
      renderSharedDashboardView({
        services: [],
        tunnel: { active: false, provider: 'none', publicBaseUrl: '', lastError: null, details: {} },
        linkMode: 'token',
        keys: [],
        pendingOAuth: [],
        oauthClients: [],
        settings: {},
      })
    );
    assert.match(sharedHtml, /const providerToggleInFlight = new Set\(\);/);
    assert.doesNotMatch(sharedHtml, /'sec-tunnel-link'/);

    const automationHtml = renderAutomationDashboardView({
      services: [],
      workflows: [],
      runs: [],
      recentCalls: [],
      audit: [],
      readOnly: false,
    });
    assert.match(automationHtml, /id="wf-output-preview"[^>]*data-idiomorph-ignore="true"/);
  });

  it('Phase C remediation: live regions, shared chevron icons, lmcpEmptyTableRow, and consolidated SCSS', async () => {
    const { renderApiDocsParts } = await import('../../src/shared/dashboard-api-docs.js');
    const { renderPlaygroundParts } = await import('../../src/shared/dashboard-playground.js');
    const api = renderApiDocsParts();
    assert.match(api.scriptHtml, /class="muted apidocs-empty" role="status" aria-live="polite"/);

    const pg = renderPlaygroundParts([]);
    assert.match(pg.bodyHtml, /id="pg-empty"[^>]*role="status" aria-live="polite"/);

    const terminalHtml = renderTerminalDashboardView({
      services: [],
      sessions: [],
      readOnly: false,
      approvalRequired: false,
      maxSessions: 5,
    });
    assert.match(terminalHtml, /id="xterm-search-prev"[^>]*><svg class="lmcp-ico"/);
    assert.match(terminalHtml, /id="xterm-search-next"[^>]*><svg class="lmcp-ico"/);
    assert.match(terminalHtml, /id="xterm-search-clear"[^>]*><svg class="lmcp-ico"/);

    const shellHtml = expandDashboardClientBundles(
      renderDashboardShell({
        title: 'Test',
        activeId: 'shared',
        navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
        bodyHtml: '<section id="sec-overview"><h2>Overview</h2></section>',
      })
    );
    assert.match(shellHtml, /window\.lmcpEmptyTableRow = function/);

    const desktopErrHtml = renderDesktopDashboardView({
      services: [],
      readOnly: false,
      globalReadOnly: false,
      allowScreenCapture: true,
      allowClipboardWrite: true,
      maxImageWidth: 1280,
      imageQuality: 80,
      meshcentral: {
        state: 'stopped',
        enabled: true,
        installed: true,
        port: 4430,
        lanOnly: false,
        externalHost: '',
        lastError: 'Port conflict',
        pid: null,
        restartCount: 1,
        localNodeId: null,
        agentEnrolled: false,
        agentOnline: false,
        baseDir: '/tmp/mc',
        dataDir: '/tmp/mc/data',
        loginKeyFile: '/tmp/mc/key.txt',
      },
    });
    assert.match(desktopErrHtml, /class="svc-note svc-note-error" role="alert"/);
  });

  it('Wave 3 audit fixes: RO-off attrs, browser toolset refresh, escaped Ctrl+C, 3-tier breakpoints, and MCP App polish', async () => {
    const { renderSecurityPostureCardHtml } = await import('../../src/shared/service-dashboard-helpers.js');
    const offCard = renderSecurityPostureCardHtml({
      readOnly: false,
      statusLabel: 'PROTECTED',
      statusClass: 'status-ok',
    });
    assert.match(offCard, /data-ro-off-label="PROTECTED"/);
    assert.match(offCard, /data-ro-off-class="status-ok"/);

    const onCard = renderSecurityPostureCardHtml({
      readOnly: true,
      statusLabel: 'READ-ONLY',
      statusClass: 'status-warn',
      roOffLabel: 'PROTECTED',
      roOffClass: 'status-ok',
    });
    assert.match(onCard, /data-ro-off-label="PROTECTED"/);
    assert.match(onCard, /data-ro-off-class="status-ok"/);

    const shellClient = fs.readFileSync('src/shared/client/dashboard-shell-client.js', 'utf8');
    assert.match(shellClient, /typeof window\.lmcpRefreshBrowserStatus === 'function'/);

    const termHtml = renderTerminalDashboardView({
      proxy: { paused: false },
      services: [],
      sessions: [],
      presets: [],
      audit: [],
      registeredTools: [],
      disabledTools: [],
      maxSessions: 5,
      persistSessionsAcrossRestarts: true,
      approvalRequired: true,
      readOnly: false,
      globalReadOnly: false,
    });
    assert.ok(!termHtml.includes('\x03'), 'Rendered terminal HTML must not contain raw ETX byte');
    assert.match(termHtml, /data: '\\x03'/);
    assert.match(termHtml, /id="term-host-metrics" class="terminal-metrics-strip">/);
    assert.match(termHtml, /id="btn-term-stop-persistent" aria-describedby="term-persist-desc"/);
    assert.match(termHtml, /class="controls mt-8"><button[^>]+id="btn-term-stop-persistent"/);
    assert.match(termHtml, /data-ro-off-label="PROTECTED"/);

    const sharedSrc = fs.readFileSync('src/shared/shared-dashboard-view.js', 'utf8');
    assert.match(sharedSrc, /label:\s*'Webhook targets'/);
    assert.match(sharedSrc, /<table aria-label="Webhook targets">/);
    assert.doesNotMatch(sharedSrc, /aria-label="Remote connections"/);
    const uiSrc = fs.readFileSync('src/shared/dashboard-ui.js', 'utf8');
    assert.match(uiSrc, /<div class="card overview-card" data-advanced-only="true">\s*<h2>Extra Tools<\/h2>/);
    const browserClientSrc = fs.readFileSync('src/shared/client/browser-dashboard-client.js', 'utf8');
    assert.match(
      browserClientSrc,
      /<div class="mt-12" data-advanced-only="true">\s*<div class="subpanel-title">Per-Tool Access<\/div>/
    );
    assert.match(browserClientSrc, /table\.setAttribute\('aria-label', 'Extra tools'\)/);

    const ccTemplate = fs.readFileSync('src/shared/mcp-app/template.html', 'utf8');
    assert.match(ccTemplate, /<main>[\s\S]*id="panel-services"[\s\S]*<\/main>/);
    const ccApp = fs.readFileSync('src/shared/mcp-app/app.js', 'utf8');
    assert.match(ccApp, /startAutoRefresh\(\(\) => refreshState\(\), 15_000\)/);
    assert.match(ccApp, /autoRefreshHandle\?\.stop\(\)/);

    const connApp = fs.readFileSync('src/local-connector/mcp-app/app.js', 'utf8');
    assert.match(connApp, /className: 'kv-list-row'/);
    const connView = fs.readFileSync('src/local-connector/dashboard-view.js', 'utf8');
    assert.match(
      connView,
      /document\.getElementById\('conn-id'\);\s*if \(idEl instanceof HTMLElement\) idEl\.focus\(\)/
    );

    const termTemplate = fs.readFileSync('src/local-terminal/mcp-app/template.html', 'utf8');
    assert.doesNotMatch(termTemplate, /\sstyle="/);
    const termApp = fs.readFileSync('src/local-terminal/mcp-app/app.js', 'utf8');
    assert.match(termApp, /\$\('input-write'\)\?\.addEventListener\('keydown'/);
    assert.match(termApp, /\$\('input-exec'\)\?\.addEventListener\('keydown'/);

    const scss = fs.readFileSync('src/shared/css/common.scss', 'utf8');
    const maxWidths = [...scss.matchAll(/@media\s*\([^)]*max-width:\s*(\d+)px/g)].map((m) => Number(m[1]));
    for (const px of maxWidths) {
      assert.ok([640, 1023, 1439].includes(px), `Unexpected non-tier breakpoint max-width: ${px}px`);
    }
    assert.match(scss, /--red-text:/);
    assert.match(scss, /--green-text:/);
    assert.match(scss, /--amber-text:/);
  });
});
