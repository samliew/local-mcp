// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderDashboardHtml } from '../../src/shared/dashboard-ui.js';

describe('Dashboard UI markup and inline script contract', () => {
  it('renders valid HTML with syntax-checked inline JavaScript and required operator controls', () => {
    const html = renderDashboardHtml();
    assert.match(html, /^<!DOCTYPE html>/i);

    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1], 'Expected inline <script> block in dashboard HTML');

    // Compile the inline script via vm.Script to catch any JS syntax errors at test time
    assert.doesNotThrow(() => {
      new vm.Script(scriptMatch[1], { filename: 'dashboard-ui.inline.js' });
    });

    const requiredIds = [
      'btn-pause',
      'btn-readonly',
      'btn-funnel',
      'btn-restart-pw',
      'btn-reveal',
      'btn-rotate',
      'btn-agent-probe',
      'btn-agent-test',
      'btn-save-agent-settings',
      'btn-save-settings',
      'local-runners-grid',
      'cloud-providers-grid',
      'local-fallback-order',
      'cloud-fallback-order',
      'agent-secrets-list',
      'agent-test-result',
      'sec-setup',
      'setup-steps-list',
      'autosave-pill',
      'sec-security',
      'sec-agent',
      'sec-api-keys',
      'set-funnel-port',
      'set-funnel-path',
      'set-startup',
      'set-startup-desc',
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
      'approval-list',
      'audit-tbody',
      'sec-settings-io',
      'btn-export-settings',
      'btn-import-settings',
      'import-settings-file',
      'export-include-secrets',
      'synthetic-tools-count',
      'synthetic-tools-meta',
      'synthetic-tools-list',
    ];
    for (const id of requiredIds) {
      assert.ok(html.includes(`id="${id}"`), `Expected element id="${id}" in dashboard HTML`);
    }

    // Verify section ordering: Security Guardrails -> Task Agent -> API Keys
    const idxSecurity = html.indexOf('id="sec-security"');
    const idxAgent = html.indexOf('id="sec-agent"');
    const idxKeys = html.indexOf('id="sec-api-keys"');
    assert.ok(
      idxSecurity < idxAgent && idxAgent < idxKeys,
      'Expected sec-security before sec-agent before sec-api-keys'
    );

    assert.match(html, /class="sticky-header"/);
    assert.match(html, /class="section-nav"/);
    assert.match(html, /data-select-model/);
    assert.match(html, /data-cloud-model/);
    assert.match(html, /data-toggle-provider/);
    assert.match(html, /class="field-desc"/);
    assert.match(html, /agentSecrets/);
    assert.ok(!html.includes('llm-secrets.json'), 'llm-secrets.json should no longer appear in dashboard HTML');
    assert.match(html, /data-section-id="sec-security"/);
    assert.match(html, /mmlmfjhmonkocbjadbfplnigmagldckm/);
    assert.ok(!html.includes('href="#sec-settings-io"'), 'sec-settings-io must be excluded from header nav');
    assert.match(html, /Setup Tailscale Funnel/);
    assert.match(html, /data-setup-action="enable-funnel"/);
    assert.ok(!html.includes('Verify Funnel'), 'Verify Funnel should be replaced by Setup Tailscale Funnel');

    const fontMatches = [...html.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)];
    assert.ok(fontMatches.length > 0, 'Expected CSS font-size declarations');
    for (const m of fontMatches) {
      assert.ok(Number(m[1]) >= 14, `Expected font-size >= 14px, found ${m[0]}`);
    }

    // Verify provider toggle does not get blocked by activeElement checkbox guard and updates optimistically
    assert.match(html, /activeEl\.type !== 'checkbox'/);
    assert.match(html, /item\.enabled = enabled;\s*\}\s*renderAgentSection\(\);/);
    assert.match(html, /<h2>Synthetic MCP Tools<\/h2>/);
    assert.match(html, /id="set-humanize-mode"/);
    assert.match(html, /value="careful"/);

    // Verify per-section auto-save timers, data-save-on-change-only markers, import guard, and SSE resilience
    assert.ok(
      !scriptMatch[1].includes('autoSaveTimer ='),
      'Single global autoSaveTimer should be replaced by autoSaveTimers map'
    );
    assert.match(scriptMatch[1], /const autoSaveTimers = \{\};/);
    assert.match(scriptMatch[1], /function scheduleAutoSave\(containerId, patchFn\)/);
    assert.match(scriptMatch[1], /function safeParseEvent\(raw\)/);
    assert.match(scriptMatch[1], /let hasConnectedOnce = false;/);
    for (const id of [
      'set-funnel-path',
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

  it('executes inline dashboard script safely across auto-save, import guards, loadInitial errors, and SSE reconnect/malformed frames', async () => {
    const html = renderDashboardHtml();
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1]);
    const scriptSrc = scriptMatch[1];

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
                return [getOrCreateEl('set-readonly'), getOrCreateEl('set-funnel-port')];
              }
              if (selector === 'input[type="text"], input[type="number"]') {
                return [
                  getOrCreateEl('set-blocked'),
                  getOrCreateEl('set-funnel-path'),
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

      const context = vm.createContext({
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
        funnelHttpsPort: 8443,
        funnelPath: '/browser',
        agentEnabled: true,
        agentMaxSteps: 15,
      },
      proxy: { paused: false, running: true, port: 8932 },
      tailscale: { active: false, available: true, httpsPort: 8443, funnelPath: '/browser' },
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
    assert.equal(failedBoot.getEl('toast-text').textContent, 'Init error: HTTP 503');
    assert.equal(failedBoot.eventSources.length, 0);

    // 2) Full operational runtime checks
    /** @type {Array<Record<string, unknown>>} */
    const postedPatches = [];
    let statusFetchCount = 0;
    let nextSettingsOk = true;
    const vmRun = await bootDashboardVm(async (url, init) => {
      if (url === '/api/status') {
        statusFetchCount++;
        return { ok: true, status: 200, json: async () => structuredClone(baseStatus) };
      }
      if (url === '/api/settings') {
        const body = JSON.parse(init?.body || '{}');
        if (!nextSettingsOk) {
          return { ok: false, status: 500, json: async () => ({ error: 'Simulated save failure' }) };
        }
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
    assert.equal(vmRun.eventSources.length, 1);

    // Disruptive inputs must NOT auto-save on 'input', only on 'change'
    for (const id of [
      'set-funnel-path',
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

    vmRun.getEl('set-funnel-path').value = '/custom';
    await vmRun.getEl('set-funnel-path').dispatch('change');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(postedPatches.length, 1);
    assert.equal(postedPatches[0].funnelPath, '/custom');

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

    // #import-settings-file rejects > 64 KB before reading file.text()
    let oversizedTextCalled = false;
    const fileInput = vmRun.getEl('import-settings-file');
    fileInput.files = [
      {
        name: 'too-big.json',
        size: 64 * 1024 + 1,
        text: async () => {
          oversizedTextCalled = true;
          return '{}';
        },
      },
    ];
    await fileInput.dispatch('change');
    assert.equal(oversizedTextCalled, false);
    assert.match(vmRun.getEl('settings-io-status').textContent, /64 KB/);

    // #import-settings-file does not claim success when saveSettingPatch returns false
    nextSettingsOk = false;
    fileInput.files = [
      {
        name: 'fail.json',
        size: 32,
        text: async () => JSON.stringify({ readOnlyMode: true }),
      },
    ];
    await fileInput.dispatch('change');
    assert.equal(vmRun.getEl('settings-io-status').textContent, 'Import failed (see error toast).');

    nextSettingsOk = true;
    fileInput.files = [
      {
        name: 'ok.json',
        size: 32,
        text: async () => JSON.stringify({ readOnlyMode: true }),
      },
    ];
    await fileInput.dispatch('change');
    assert.equal(vmRun.getEl('settings-io-status').textContent, 'Imported and applied settings from ok.json');

    // connectEvents: first open does not re-fetch; malformed frames don't throw; reconnect triggers loadInitial()
    const es = /** @type {any} */ (vmRun.eventSources[0]);
    es.onopen?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(statusFetchCount, 1);

    for (const evtName of ['entry', 'state', 'approval_requested', 'approval_resolved', 'screenshot']) {
      assert.doesNotThrow(() => {
        es.emit(evtName, '{not-valid-json');
      });
    }

    es.onopen?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(statusFetchCount, 2);
  });
});
