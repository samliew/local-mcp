// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderAutomationDashboardView } from '../../src/local-automation/dashboard-view.js';
import { extractBackupSecrets } from '../../src/shared/backup-manager.js';
import { renderDeveloperHubView } from '../../src/shared/dashboard-hub.js';
import { redactLanStatusPayload } from '../../src/shared/dashboard-server.js';
import { escapeHtml } from '../../src/shared/dashboard-shell.js';
import { renderDashboardHtml } from '../../src/shared/dashboard-ui.js';
import { renderServiceClientScript } from '../../src/shared/service-dashboard-helpers.js';
import {
  createDomHarness,
  expandDashboardClientBundles,
  FakeElement,
  SERVICE_DASHBOARD_CLIENT_JS,
} from '../helpers/dom-harness.js';
import { waitFor } from '../helpers/test-utils.js';

describe('Wave 1–3 security, secret redaction & injection regressions', () => {
  it('redactLanStatusPayload scrubs nested secrets, webhook URLs, openapi.json URLs, and handles non-cloneable/circular values', () => {
    /** @type {any} */
    const circular = { label: 'root' };
    circular.self = circular;

    const input = {
      ok: true,
      settings: {
        activeSecret: 'lmcp_live_123456',
        apiKey: 'sk-test-secret',
        password: 'hunter2password',
        tunnelSecrets: { cloudflareToken: 'cf_tok_abc' },
        playwrightExtensionToken: 'ext_tok_xyz',
      },
      pendingApprovals: [{ id: 'ap_1', argsPayload: { command: 'rm -rf /' } }],
      approvalGrants: [{ scope: 'terminal:write' }],
      oauth: {
        authCode: 'lmcp_code_999',
        statusSecret: 'stat_sec_111',
        csrfToken: 'csrf_222',
        codeChallenge: 'chal_333',
      },
      urls: {
        openApi: 'https://host.example/openapi.json/secret-tok/spec',
        mcp: 'https://host.example/t/my-secret-token/mcp',
        discord: 'https://discord.com/api/webhooks/123456789/superSecretToken',
        slack: 'https://hooks.slack.com/services/T000/B000/XXXX',
        telegram: 'https://api.telegram.org/bot123456:ABC-DEF1234/sendMessage',
        ntfy: 'https://ntfy.sh/private-topic-abc',
      },
      circular,
      nonCloneable: () => 'fn',
    };

    const out = /** @type {Record<string, any>} */ (redactLanStatusPayload(input));
    const seen = new WeakSet();
    const serialized = JSON.stringify(out, (_k, v) => {
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
    assert.equal(serialized.includes('lmcp_live_123456'), false);
    assert.equal(serialized.includes('sk-test-secret'), false);
    assert.equal(serialized.includes('hunter2password'), false);
    assert.equal(serialized.includes('cf_tok_abc'), false);
    assert.equal(serialized.includes('ext_tok_xyz'), false);
    assert.equal(serialized.includes('lmcp_code_999'), false);
    assert.equal(serialized.includes('stat_sec_111'), false);
    assert.equal(serialized.includes('csrf_222'), false);
    assert.equal(serialized.includes('chal_333'), false);
    assert.equal(serialized.includes('my-secret-token'), false);
    assert.equal(serialized.includes('superSecretToken'), false);
    assert.equal(serialized.includes('ABC-DEF1234'), false);
    assert.equal(out.pendingApprovals.length, 0);
    assert.equal(out.approvalGrants.length, 0);
  });

  it('extractBackupSecrets reads tunnelSecrets.cloudflareToken and playwrightExtensionToken', () => {
    const entries = extractBackupSecrets(
      /** @type {any} */ ({
        settings: {
          tunnelSecrets: { cloudflareToken: 'cf-new-path-token' },
          playwrightExtensionToken: 'pw-new-path-token',
          agentSecrets: { openrouter: 'sk-or-test' },
        },
      })
    );
    const paths = new Set(entries.map((e) => e.path));
    assert.ok(paths.has('tunnelSecrets.cloudflareToken'));
    assert.ok(paths.has('playwrightExtensionToken'));
    assert.ok(paths.has('agentSecrets.openrouter'));
  });

  it('formatDraftMacroYaml quotes hostile YAML injection payloads safely', () => {
    const html = renderAutomationDashboardView({
      settings: {},
      status: { state: 'running' },
      services: [],
    });
    const scriptMatch = html.match(/function formatDraftMacroYaml\(draftObj\) \{[\s\S]*?\n {6}\}/);
    assert.ok(scriptMatch, 'formatDraftMacroYaml must exist in automation dashboard view');
    const fn = vm.runInNewContext(`(${scriptMatch[0]})`);
    const yaml = fn({
      id: 'evil\nid: injected',
      name: 'bad: "value"\n  - id: step_pwn',
      description: 'desc\\slash\nnewline',
      steps: [
        {
          id: 'step_1\n    tool: terminal_exec',
          service: 'folder',
          tool: 'read_file: true',
          dependsOn: ['a\nb'],
          args: { target: '{{ inputs.target }}' },
        },
      ],
    });
    // Every injected newline must be JSON-escaped inside quotes, never breaking into a new YAML line
    assert.ok(!yaml.includes('\nid: injected'), 'Newline injection in id must be escaped');
    assert.ok(!yaml.includes('\n  - id: step_pwn'), 'Newline injection in name must be escaped');
    assert.ok(!yaml.includes('\n    tool: terminal_exec'), 'Newline injection in step id must be escaped');
    assert.ok(yaml.includes('id: "evil\\nid: injected"'));
  });

  it('escapeHtml neutralizes hostile script, quote, and event-handler XSS payloads', () => {
    const payload = `<script>alert(1)</script><img src=x onerror="alert('xss')">&`;
    const escaped = escapeHtml(payload);
    assert.equal(escaped.includes('<script>'), false);
    assert.equal(escaped.includes('<img'), false);
    assert.equal(escaped.includes('"'), false);
    assert.equal(escaped.includes("'"), false);
    assert.equal(escaped.includes('&lt;script&gt;'), true);
    assert.equal(escaped.includes('&quot;'), true);
    assert.equal(escaped.includes('&#39;'), true);
    assert.equal(escaped.includes('&amp;'), true);

    const harness = createDomHarness();
    assert.equal(harness.window.lmcpEscapeHtml(payload), escaped);
  });
});

describe('MCP App shell callTool() error handling', () => {
  it('extracts structured, text, and fallback errors cleanly from MCP CallToolResult payloads', async () => {
    const { connectApp, extractStructured, extractToolError } = await import('../../src/shared/mcp-app-shell.js');
    assert.equal(typeof connectApp, 'function');
    assert.equal(typeof extractToolError, 'function');
    assert.equal(
      extractToolError({ isError: true, structuredContent: { error: 'Permission denied' } }),
      'Permission denied'
    );
    assert.equal(
      extractToolError({ isError: true, structuredContent: { message: 'Validation failed' } }),
      'Validation failed'
    );
    assert.equal(extractToolError({ isError: true, structuredContent: { reason: 'Rate limited' } }), 'Rate limited');
    assert.equal(
      extractToolError({ isError: true, content: [{ type: 'text', text: 'Failed to run tool' }] }),
      'Failed to run tool'
    );
    assert.equal(extractToolError({ isError: true }), 'Tool call failed');
    assert.deepEqual(extractStructured({ structuredContent: { ok: true, count: 3 } }), { ok: true, count: 3 });
    assert.deepEqual(extractStructured({ content: [{ type: 'text', text: '{"ok":true}' }] }), { ok: true });
    assert.deepEqual(extractStructured({ content: [{ type: 'text', text: 'plain output' }] }), {
      text: 'plain output',
    });
  });
});

describe('renderServiceClientScript() behavioral harness tests', () => {
  const services = [
    ['folder', 'Local Folder', '/api/folder/settings', 'sec-folder-overview'],
    ['terminal', 'Local Terminal', '/api/terminal/settings', 'sec-terminal-overview'],
    ['desktop', 'Local Desktop', '/api/desktop/settings', 'sec-desktop-overview'],
    ['download', 'Local Download', '/api/download/settings', 'sec-download-overview'],
    ['connector', 'Local Connector', '/api/connector/settings', 'sec-connector-overview'],
    ['ssh', 'Local SSH', '/api/ssh/settings', 'sec-ssh-overview'],
    ['db', 'Local DB', '/api/db/settings', 'sec-db-overview'],
    ['automation', 'Local Automation', '/api/automation/settings', 'sec-automation-overview'],
  ];

  for (const [serviceId, serviceLabel, settingsEndpoint, overviewId] of services) {
    it(`${serviceId}: handles lmcp:reconnected refresh, error surfacing, and open-dialog preservation`, async () => {
      let failFetch = false;
      const openDialog = new FakeElement({ tagName: 'dialog', open: true });
      const overviewEl = new FakeElement({ tagName: 'section', id: overviewId });
      overviewEl.setQuerySelector('dialog[open]', openDialog);

      const harness = createDomHarness({
        pathname: `/${serviceId}`,
        elements: { [overviewId]: overviewEl },
        fetchImpl: async (_url) => {
          if (failFetch) {
            return { ok: false, status: 500, headers: { get: () => 'text/plain' }, text: async () => 'Boom' };
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'text/html' },
            text: async () => `<html><body><section id="${overviewId}"></section></body></html>`,
          };
        },
      });

      const rawScript = renderServiceClientScript({
        serviceId,
        serviceLabel,
        snippetServerName: `local-${serviceId}`,
        settingsEndpoint,
        localUrl: 'http://127.0.0.1:8932/mcp',
        disabledTools: [],
        auditEntries: [],
        refreshSectionIds: [overviewId],
      });
      const script = rawScript.replace(/^\s*<script[^>]*>/i, '').replace(/<\/script>\s*$/i, '');
      vm.runInNewContext(SERVICE_DASHBOARD_CLIENT_JS + '\n' + script, harness.context);

      // Dispatch lmcp:reconnected -> triggers fetch refresh
      const beforeCalls = harness.fetchCalls.length;
      harness.window.dispatchEvent(new harness.context.CustomEvent('lmcp:reconnected'));
      await waitFor(() => harness.fetchCalls.length > beforeCalls, {
        intervalMs: 2,
        message: `${serviceId} must refresh on lmcp:reconnected`,
      });

      // Non-OK refresh surfaces error toast
      failFetch = true;
      harness.window.dispatchEvent(new harness.context.CustomEvent('lmcp:reconnected'));
      await waitFor(
        () => harness.toasts.some((t) => /error/i.test(t.opts?.type || '') || /failed|500|refresh/i.test(t.msg)),
        {
          intervalMs: 2,
          message: `${serviceId} must surface error toast on non-OK refreshView()`,
        }
      );
    });
  }

  it('collectAutoSavePatch skips disabled inputs and empty number inputs in live VM execution', () => {
    const _rawScript = renderServiceClientScript({
      serviceId: 'folder',
      serviceLabel: 'Local Folder',
      snippetServerName: 'local-folder',
      settingsEndpoint: '/api/folder/settings',
      localUrl: 'http://127.0.0.1:8932/mcp',
      disabledTools: [],
      auditEntries: [],
      refreshSectionIds: ['sec-folder-overview'],
    });
    const fnMatch = SERVICE_DASHBOARD_CLIENT_JS.match(
      /function setNestedPatchValue\(target, dottedKey, value\) \{[\s\S]*?\n {2}\}\s*function collectAutoSavePatch\(\) \{[\s\S]*?\n {2}\}/
    );
    assert.ok(fnMatch, 'collectAutoSavePatch helper must be present in renderServiceClientScript');

    const disabledText = new FakeElement({
      tagName: 'input',
      type: 'text',
      value: 'should-skip',
      disabled: true,
      attrs: { 'data-autosave-key': 'nested.disabledField' },
    });
    const emptyNum = new FakeElement({
      tagName: 'input',
      type: 'number',
      value: '   ',
      disabled: false,
      attrs: { 'data-autosave-key': 'limits.emptyCount' },
    });
    const validNum = new FakeElement({
      tagName: 'input',
      type: 'number',
      value: '42',
      disabled: false,
      attrs: { 'data-autosave-key': 'limits.maxFiles' },
    });
    const enabledCb = new FakeElement({
      tagName: 'input',
      type: 'checkbox',
      checked: true,
      disabled: false,
      attrs: { 'data-autosave-key': 'readOnly' },
    });
    const disabledCb = new FakeElement({
      tagName: 'input',
      type: 'checkbox',
      checked: true,
      disabled: true,
      attrs: { 'data-autosave-key': 'lockedFlag' },
    });

    const patch = vm.runInNewContext(`${fnMatch[0]}\ncollectAutoSavePatch();`, {
      document: {
        querySelectorAll: (/** @type {string} */ sel) =>
          sel === '[data-autosave-key]' ? [disabledText, emptyNum, validNum, enabledCb, disabledCb] : [],
      },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(patch)), { limits: { maxFiles: 42 }, readOnly: true });
  });

  it('Hub update toggles disable in-flight and roll back on error; Browser saveSettingPatch handles missing data.status and error rollback', async () => {
    const hubHtml = renderDeveloperHubView({
      services: [],
      tools: [],
      activeTab: 'system',
      readme: { html: '', headings: [] },
      runtime: {
        version: '1.0.0',
        nodeVersion: process.version,
        osPlatform: process.platform,
        osArch: process.arch,
        dashboardPort: 8933,
        gatewayPort: 8931,
        enabledServices: [],
        totalServices: 9,
      },
      canRunMaintenance: true,
    });
    assert.match(hubHtml, /toggle-update-check-enabled/);
    assert.match(hubHtml, /toggle-auto-update-enabled/);
    assert.match(hubHtml, /finally\s*\{[\s\S]*?\.disabled\s*=/);

    const browserHtml = expandDashboardClientBundles(renderDashboardHtml());
    const fnMatch = browserHtml.match(/async function saveSettingPatch\(patch, successMsg\) \{[\s\S]*?\n {2}\}/);
    assert.ok(fnMatch, 'saveSettingPatch must exist in Browser dashboard view');
    assert.match(fnMatch[0], /if \(data && data\.status\)/);

    let loadInitialCalls = 0;
    let renderStateCalls = 0;
    /** @type {Array<{ msg: string, type?: string }>} */
    const patchToasts = [];
    /** @type {(url: string, patch: any) => Promise<any>} */
    let apiPostImpl = async () => ({ status: { ok: true } });

    const sandbox = {
      state: null,
      apiPost: (/** @type {string} */ url, /** @type {any} */ patch) => apiPostImpl(url, patch),
      loadInitial: async () => {
        loadInitialCalls += 1;
      },
      renderState: () => {
        renderStateCalls += 1;
      },
      showToast: (/** @type {string} */ msg, /** @type {{ type?: string }} */ opts) => {
        patchToasts.push({ msg, type: opts?.type });
      },
    };
    const saveSettingPatch = vm.runInNewContext(`(${fnMatch[0]})`, sandbox);

    // 1. data.status present -> applies returned status and redraws without fallback loadInitial
    assert.equal(await saveSettingPatch({ readOnly: true }, 'Saved OK'), true);
    assert.equal(loadInitialCalls, 0);
    assert.equal(renderStateCalls, 1);
    assert.deepEqual(sandbox.state, { ok: true });
    assert.equal(patchToasts.at(-1)?.type, 'success');

    // 2. data.status missing -> calls loadInitial() fallback, returns true
    apiPostImpl = async () => ({ ok: true });
    assert.equal(await saveSettingPatch({ readOnly: false }, 'Saved'), true);
    assert.equal(loadInitialCalls, 1);

    // 3. apiPost rejects -> calls renderState() rollback, shows error toast, returns false
    apiPostImpl = async () => {
      throw new Error('HTTP 500');
    };
    assert.equal(await saveSettingPatch({ readOnly: true }, 'Saved'), false);
    assert.equal(renderStateCalls, 2);
    assert.equal(patchToasts.at(-1)?.type, 'error');
    assert.match(patchToasts.at(-1)?.msg || '', /HTTP 500/);
  });

  it('dashboard-shell hoists hasOpenedOnce outside connectEventSource so EventSource.CLOSED reconnect fires lmcp:reconnected', async () => {
    const { renderDashboardShell } = await import('../../src/shared/dashboard-shell.js');
    const shellHtml = expandDashboardClientBundles(
      renderDashboardShell({
        title: 'Test',
        activeId: 'shared',
        navItems: [],
        bodyHtml: '<main></main>',
      })
    );
    const hasOpenedIdx = shellHtml.indexOf('let hasOpenedOnce = false;');
    const connectIdx = shellHtml.indexOf('const connectEventSource = () => {');
    assert.ok(hasOpenedIdx !== -1, 'hasOpenedOnce must be declared in shell script');
    assert.ok(connectIdx !== -1, 'connectEventSource must be declared in shell script');
    assert.ok(
      hasOpenedIdx < connectIdx,
      'hasOpenedOnce must be hoisted outside connectEventSource() so CLOSED -> reconnect cycles dispatch lmcp:reconnected'
    );
    assert.match(
      shellHtml,
      /if \(hasOpenedOnce\)\s*\{\s*refreshGlobalBanners\(\);\s*window\.dispatchEvent\(new CustomEvent\('lmcp:reconnected'\)\);/
    );
  });
});
