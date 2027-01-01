// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import { createTempDir, waitFor } from '../helpers/test-utils.js';
import { BrowserTaskAgent } from '../../src/local-browser/browser-agent.js';
import { LlmProviderRouter } from '../../src/shared/llm-providers.js';
import { LlmSecretsStore } from '../../src/shared/llm-secrets-store.js';
import { AuthProxyServer, selectResponseEncoding } from '../../src/local-browser/browser-proxy.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';
import { createProxyTestFixture, rawRequest } from './_proxy-test-helper.js';

describe('AuthProxyServer (policy & agent)', () => {
  /** @type {Awaited<ReturnType<typeof createProxyTestFixture>>} */
  let fx;
  /** @type {number} */
  let upstreamPort;
  /** @type {number} */
  let proxyPort;
  /** @type {import('../../src/shared/rate-limiter.js').RateLimiter} */
  let rateLimiter;
  /** @type {import('../../src/shared/audit-log.js').AuditLog} */
  let auditLog;
  /** @type {import('../../src/shared/approval-queue.js').ApprovalQueue} */
  let approvalQueue;
  /** @type {import('../../src/shared/telemetry.js').TelemetryTracker} */
  let telemetry;
  /** @type {import('../../src/local-browser/mcp-transform.js').ScreenshotGallery} */
  let gallery;
  /** @type {import('../../src/local-browser/policy-engine.js').ToolPolicyConfig} */
  let activePolicy;
  let activeToken = '';

  before(async () => {
    fx = await createProxyTestFixture();
    upstreamPort = fx.upstreamPort;
    proxyPort = fx.proxyPort;
    rateLimiter = fx.rateLimiter;
    auditLog = fx.auditLog;
    approvalQueue = fx.approvalQueue;
    telemetry = fx.telemetry;
    gallery = fx.gallery;
    activePolicy = fx.activePolicy;
    activeToken = fx.getActiveToken();
  });

  after(async () => {
    await fx.close();
  });

  it('enforces Read-Only Mode, SSRF blocking, interactive approvals, and Brotli/Gzip compression', async () => {
    // 1. SSRF block on browser_navigate to 127.0.0.1
    const ssrfRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:8933/' } },
      })
    );
    assert.equal(ssrfRes.statusCode, 403);
    assert.equal(JSON.parse(ssrfRes.body).error.code, -32001);

    // 2. Read-Only mode blocks browser_click
    activePolicy.readOnlyMode = true;
    const roRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { ref: 'e1' } },
      })
    );
    assert.equal(roRes.statusCode, 403);
    assert.match(JSON.parse(roRes.body).error.message, /Read-Only/);
    activePolicy.readOnlyMode = false;

    // 3. Interactive approval queue holds browser_evaluate until approved (requires opt-in eval scope)
    activePolicy.approvalEnabled = true;
    activePolicy.capabilities = {
      inspect: true,
      interact: true,
      eval: true,
      storageWrite: false,
      upload: false,
      allTabs: false,
    };
    /** @type {string} */
    let approvalId = '';
    approvalQueue.once('requested', (item) => {
      approvalId = item.id;
      setTimeout(() => approvalQueue.decide(approvalId, true), 25);
    });
    const appRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: { name: 'browser_evaluate', arguments: { fn: '1+1' } },
      })
    );
    assert.equal(appRes.statusCode, 200);
    assert.ok(approvalId);
    activePolicy.approvalEnabled = false;
    activePolicy.capabilities = undefined;

    // 4. Brotli compression on large JSON responses
    const compRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}?large=1`,
      { 'content-type': 'application/json', 'accept-encoding': 'gzip, br' },
      '{}'
    );
    assert.equal(compRes.statusCode, 200);
    assert.equal(compRes.headers['content-encoding'], 'br');
    const inflated = zlib.brotliDecompressSync(compRes.rawBody).toString('utf8');
    assert.equal(JSON.parse(inflated).result.tree.length, 4000);

    // 5. Accept-Encoding q=0 respected and 204 No Content never compressed
    assert.equal(selectResponseEncoding('br;q=0, gzip;q=1'), 'gzip');
    assert.equal(selectResponseEncoding('br;q=0, gzip;q=0'), null);
    const noContentRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}?nocontent=1`,
      { 'content-type': 'application/json', 'accept-encoding': 'br, gzip' },
      '{}'
    );
    assert.equal(noContentRes.statusCode, 204);
    assert.equal(noContentRes.headers['content-encoding'], undefined);
    assert.equal(noContentRes.rawBody.length, 0);

    // 6. Batched JSON-RPC SSRF at index 1 blocked with 403
    const batchSsrf = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_navigate', arguments: { url: 'http://[::ffff:127.0.0.1]:8933/' } },
        },
      ])
    );
    assert.equal(batchSsrf.statusCode, 403);

    // 7. Read-Only tools/list filters mutating tools end-to-end
    activePolicy.readOnlyMode = true;
    const listRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 201, method: 'tools/list' })
    );
    assert.equal(listRes.statusCode, 200);
    const listParsed = JSON.parse(listRes.body);
    assert.deepEqual(
      listParsed.result.tools.map((/** @type {{ name: string }} */ t) => t.name),
      [
        'browser_snapshot',
        'browser_open_monitor',
        'browser_app_get_state',
        'browser_app_get_screenshot',
        'browser_screenshot_diff',
        'browser_profile_list',
        'browser_state_list',
        'browser_state_export',
        'browser_recipe_list',
        'browser_session_list',
      ]
    );
    activePolicy.readOnlyMode = false;

    // 8. Transparent stale-session auto-recovery on 404 "Session not found"
    await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 300, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    );
    const recoveredRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json', 'mcp-session-id': 'stale-session-id' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 301,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      })
    );
    assert.equal(recoveredRes.statusCode, 200);
    assert.equal(recoveredRes.headers['mcp-session-id'], 'stale-session-id');
    assert.equal(telemetry.getSnapshot().sessionsRecovered, 1);
  });

  it('dynamically exposes browser_run_task in tools/list and streams SSE progress on execution', async (t) => {
    const tmpDir = await createTempDir('lbm-proxy-agent-', t);
    let runnerOnline = false;
    let agentSettings = mergeUserSettings({ agentMaxSteps: 5 }, DEFAULT_USER_SETTINGS);
    let llmStep = 0;

    const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
    await secretsStore.load();

    const router = new LlmProviderRouter({
      getSettings: () => agentSettings,
      secretsStore,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          if (!runnerOnline) throw new Error('ECONNREFUSED');
          return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          llmStep += 1;
          const toolCalls =
            llmStep === 1
              ? [
                  {
                    id: 'tc1',
                    type: 'function',
                    function: { name: 'browser_click', arguments: JSON.stringify({ ref: 'e4' }) },
                  },
                ]
              : [
                  {
                    id: 'tc2',
                    type: 'function',
                    function: {
                      name: 'agent_complete',
                      arguments: JSON.stringify({ summary: 'Clicked button via proxy' }),
                    },
                  },
                ];
          return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: toolCalls } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`ECONNREFUSED ${url}`);
      },
    });

    /** @type {import('../../src/local-browser/browser-proxy.js').AuthProxyServer} */
    // eslint-disable-next-line prefer-const
    let agentProxy;

    const browserAgent = new BrowserTaskAgent({
      llmRouter: router,
      getSettings: () => agentSettings,
      getPolicy: () => activePolicy,
      getApprovalTimeoutMs: () => 5000,
      getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
      approvalQueue,
      auditLog,
      screenshotGallery: gallery,
      telemetry,
      isPaused: () => agentProxy.isPaused(),
    });

    agentProxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort,
      getActiveToken: () => activeToken,
      rateLimiter,
      auditLog,
      approvalQueue,
      screenshotGallery: gallery,
      telemetry,
      llmRouter: router,
      browserAgent,
      isAgentEnabled: () => agentSettings.agentEnabled,
      getPolicy: () => activePolicy,
      getApprovalTimeoutMs: () => 5000,
    });

    try {
      const agentProxyPort = await agentProxy.start();

      // 1. Runner offline -> browser_run_task hidden, while zero-LLM browser_batch_steps is available
      const listOffline = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({ jsonrpc: '2.0', id: 500, method: 'tools/list' })
      );
      assert.equal(listOffline.statusCode, 200);
      const offlineToolNames = JSON.parse(listOffline.body).result.tools.map(
        (/** @type {{ name: string }} */ t) => t.name
      );
      assert.equal(offlineToolNames.includes('browser_run_task'), false);
      assert.equal(offlineToolNames.includes('browser_batch_steps'), true);

      // Zero-LLM browser_batch_steps works even with all LLMs offline
      const batchCall = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 5001,
          method: 'tools/call',
          params: {
            name: 'browser_batch_steps',
            arguments: {
              steps: [
                { tool: 'browser_snapshot', arguments: {}, parallel: true },
                { tool: 'browser_click', arguments: { ref: 'e4' }, parallel: true },
              ],
            },
          },
        })
      );
      assert.equal(batchCall.statusCode, 200);
      assert.equal(JSON.parse(JSON.parse(batchCall.body).result.content[0].text).status, 'completed');

      // 2. Runner online -> browser_run_task dynamically exposed
      runnerOnline = true;
      router.invalidateCache();
      const listOnline = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({ jsonrpc: '2.0', id: 501, method: 'tools/list' })
      );
      assert.equal(listOnline.statusCode, 200);
      assert.equal(
        JSON.parse(listOnline.body).result.tools.some(
          (/** @type {{ name: string }} */ t) => t.name === 'browser_run_task'
        ),
        true
      );

      // 3. Call browser_run_task with Accept: text/event-stream -> streams progress + final result
      const runSse = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': 'client-sess-9',
        },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 502,
          method: 'tools/call',
          params: {
            name: 'browser_run_task',
            arguments: { task: 'Click the submit button' },
            _meta: { progressToken: 'prog-1' },
          },
        })
      );
      assert.equal(runSse.statusCode, 200);
      assert.match(String(runSse.headers['content-type']), /text\/event-stream/);
      assert.match(runSse.body, /notifications\/progress/);
      assert.match(runSse.body, /Clicked button via proxy/);

      // 4. Disable lmstudio via per-provider toggle -> browser_run_task hidden again
      agentSettings = mergeUserSettings({ agentDisabledProviders: ['lmstudio'] }, agentSettings);
      router.invalidateCache();
      const listDisabled = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({ jsonrpc: '2.0', id: 503, method: 'tools/list' })
      );
      assert.equal(
        JSON.parse(listDisabled.body).result.tools.some(
          (/** @type {{ name: string }} */ t) => t.name === 'browser_run_task'
        ),
        false
      );

      // 5. Kill-Switch aborts in-flight browser_run_task upstream Playwright call
      agentSettings = mergeUserSettings({ agentDisabledProviders: [] }, agentSettings);
      router.invalidateCache();
      llmStep = 0;

      // Custom slow upstream just for this check
      const slowServer = http.createServer((req, res) => {
        req.resume();
        if (req.url === '/mcp') {
          const t = setTimeout(() => {
            if (!res.writableEnded) res.end('{}');
          }, 5000);
          res.on('close', () => clearTimeout(t));
        }
      });
      await new Promise((r) => slowServer.listen(0, '127.0.0.1', () => r(undefined)));
      const slowAddr = slowServer.address();
      assert.ok(slowAddr && typeof slowAddr === 'object');
      /** @type {import('../../src/local-browser/browser-proxy.js').AuthProxyServer} */
      const slowProxy = new AuthProxyServer({
        host: '127.0.0.1',
        listenPort: 0,
        upstreamPort: slowAddr.port,
        getActiveToken: () => activeToken,
        rateLimiter,
        auditLog,
        llmRouter: router,
        browserAgent: new BrowserTaskAgent({
          llmRouter: router,
          getSettings: () => agentSettings,
          getPolicy: () => activePolicy,
          getApprovalTimeoutMs: () => 5000,
          getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
          approvalQueue: null,
          auditLog,
          screenshotGallery: null,
          telemetry: null,
          isPaused: () => slowProxy.isPaused(),
        }),
        isAgentEnabled: () => true,
        getPolicy: () => activePolicy,
      });
      try {
        const spPort = await slowProxy.start();
        const callPromise = rawRequest(
          spPort,
          'POST',
          `/mcp/${activeToken}`,
          { 'content-type': 'application/json' },
          JSON.stringify({
            jsonrpc: '2.0',
            id: 504,
            method: 'tools/call',
            params: { name: 'browser_run_task', arguments: { task: 'Check slow page' } },
          })
        );
        await new Promise((r) => setTimeout(r, 40));
        slowProxy.setPaused(true);
        const abortedRes = await callPromise;
        assert.equal(abortedRes.statusCode, 200);
        const abortedRpc = JSON.parse(abortedRes.body);
        assert.equal(JSON.parse(abortedRpc.result.content[0].text).status, 'aborted');

        // Verify getSyntheticToolsStatus reports all 23 synthetic tools accurately
        const statusAll = slowProxy.getSyntheticToolsStatus(true);
        assert.equal(statusAll.length, 23);
        assert.equal(
          statusAll.every((t) => t.injected === true),
          true
        );
        const statusNoLlm = slowProxy.getSyntheticToolsStatus(false);
        const runTaskNoLlm = statusNoLlm.find((t) => t.name === 'browser_run_task');
        assert.equal(runTaskNoLlm?.injected, false);
        assert.equal(runTaskNoLlm?.reason, 'No enabled LLM runner or key');
      } finally {
        await slowProxy.stop();
        await new Promise((r) => slowServer.close(() => r(undefined)));
      }
    } finally {
      await agentProxy.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks selector oracle probes at proxy layer and redacts form inputs in audit SSE and inspector state', async () => {
    /** @type {import('../../src/shared/audit-log.js').AuditEntry[]} */
    const sseEntries = [];
    const onEntry = (/** @type {import('../../src/shared/audit-log.js').AuditEntry} */ e) => sseEntries.push(e);
    auditLog.on('entry', onEntry);

    try {
      const hitsBefore = fx.upstreamHits.length;
      const oracleBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { selector: 'input[type="password"][value^="s"]' } },
      });
      const oracleRes = await rawRequest(
        proxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(oracleBody)) },
        oracleBody
      );
      assert.equal(oracleRes.statusCode, 403);
      const oracleRpc = JSON.parse(oracleRes.body);
      assert.equal(oracleRpc.error?.code, -32001);
      assert.equal(oracleRpc.error?.data?.code, 'POLICY_BLOCKED_SELECTOR_ORACLE');
      assert.ok(oracleRpc.error?.data?.remediation_hint);
      assert.equal(fx.upstreamHits.length, hitsBefore, 'Selector oracle must not reach upstream Playwright');

      // Single browser_type call emits length-only redaction to audit + SSE stream
      const secretPw = 'MyUltraSecretPass99!';
      const typeBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: { name: 'browser_type', arguments: { ref: 'e7', element: 'Password', text: secretPw } },
      });
      await rawRequest(
        proxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(typeBody)) },
        typeBody
      );
      const typeEntry = sseEntries.find((e) => e.toolName === 'browser_type');
      assert.ok(typeEntry);
      assert.equal(String(typeEntry.argsSummary).includes(secretPw), false);
      assert.equal(String(typeEntry.argsPayload).includes(secretPw), false);
      assert.deepEqual(JSON.parse(String(typeEntry.argsPayload)).text, { redacted: true, length: secretPw.length });

      // Approval queue + Browser Inspector app state also expose only length-only markers
      const prevApprovalEnabled = activePolicy.approvalEnabled;
      const prevApprovalTools = activePolicy.approvalTools;
      activePolicy.approvalEnabled = true;
      activePolicy.approvalTools = ['browser_fill_form'];
      try {
        const otpVal = '654321';
        const fillBody = JSON.stringify({
          jsonrpc: '2.0',
          id: 203,
          method: 'tools/call',
          params: {
            name: 'browser_fill_form',
            arguments: { fields: [{ ref: 'e8', name: 'OTP', role: 'textbox', value: otpVal }] },
          },
        });
        const pendingPromise = rawRequest(
          proxyPort,
          'POST',
          `/mcp/${activeToken}`,
          { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(fillBody)) },
          fillBody
        );
        await waitFor(() => approvalQueue.getPending().length > 0, { timeoutMs: 2000 });

        const stateBody = JSON.stringify({
          jsonrpc: '2.0',
          id: 204,
          method: 'tools/call',
          params: { name: 'browser_app_get_state', arguments: {} },
        });
        const stateRes = await rawRequest(
          proxyPort,
          'POST',
          `/mcp/${activeToken}`,
          { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(stateBody)) },
          stateBody
        );
        const stateRpc = JSON.parse(stateRes.body);
        const pending = stateRpc.result?.structuredContent?.pendingApprovals ?? [];
        assert.ok(pending.length >= 1);
        assert.equal(JSON.stringify(pending).includes(otpVal), false);
        assert.match(String(pending[0].argsSummary), /"redacted":true,"length":6/);
        approvalQueue.rejectAll('test cleanup');
        await pendingPromise;
      } finally {
        activePolicy.approvalEnabled = prevApprovalEnabled;
        activePolicy.approvalTools = prevApprovalTools;
      }
    } finally {
      auditLog.off('entry', onEntry);
    }
  });

  it('rejects stale element refs with STALE_ELEMENT_REF before forwarding (including after ApprovalQueue wait)', async () => {
    const sid = 'stale-ref-session-1';
    const reg = fx.proxy._getOrCreateRefRegistry(sid);
    reg.registerSnapshot('- button "Delete" [ref=e1]\n- button "Keep" [ref=e2]', 'https://app.example/a');
    // Simulate DOM replacing e1 with a different element while e2 remains valid
    reg.registerSnapshot('- button "Confirm Pay" [ref=e1]\n- button "Keep" [ref=e2]', 'https://app.example/a');

    const hitsBefore = fx.upstreamHits.length;
    const staleBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 301,
      method: 'tools/call',
      params: { name: 'browser_click', arguments: { ref: 'el-1' } },
    });
    const staleRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      {
        'content-type': 'application/json',
        'mcp-session-id': sid,
        'content-length': String(Buffer.byteLength(staleBody)),
      },
      staleBody
    );
    assert.equal(staleRes.statusCode, 409);
    const staleRpc = JSON.parse(staleRes.body);
    assert.equal(staleRpc.error?.code, -32003);
    assert.equal(staleRpc.error?.data?.code, 'STALE_ELEMENT_REF');
    assert.ok(staleRpc.error?.data?.remediation_hint);
    assert.equal(fx.upstreamHits.length, hitsBefore, 'Stale ref click must not reach upstream Playwright');

    // Simulate DOM mutating DURING an ApprovalQueue wait
    const prevApprovalEnabled = activePolicy.approvalEnabled;
    const prevApprovalTools = activePolicy.approvalTools;
    activePolicy.approvalEnabled = true;
    activePolicy.approvalTools = ['browser_click'];
    try {
      const clickBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 302,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { ref: 'e2' } },
      });
      const pendingPromise = rawRequest(
        proxyPort,
        'POST',
        `/mcp/${activeToken}`,
        {
          'content-type': 'application/json',
          'mcp-session-id': sid,
          'content-length': String(Buffer.byteLength(clickBody)),
        },
        clickBody
      );
      await waitFor(() => approvalQueue.getPending().length > 0, { timeoutMs: 2000 });
      const pending = approvalQueue.getPending()[0];
      // Mutate snapshot so e2 is detached before operator approves
      reg.registerSnapshot('- button "New button" [ref=e9]', 'https://app.example/a');
      await approvalQueue.decide(pending.id, true);
      const afterWaitRes = await pendingPromise;
      assert.equal(afterWaitRes.statusCode, 409);
      const afterWaitRpc = JSON.parse(afterWaitRes.body);
      assert.equal(afterWaitRpc.error?.data?.code, 'STALE_ELEMENT_REF');
      assert.equal(fx.upstreamHits.length, hitsBefore, 'Detached ref after approval wait must not reach upstream');
    } finally {
      activePolicy.approvalEnabled = prevApprovalEnabled;
      activePolicy.approvalTools = prevApprovalTools;
    }
  });

  it('enforces Bridge/extension tab-ownership isolation when allTabs is false and renders capability toggles in dashboard', async () => {
    const { renderBrowserDashboardView } = await import('../../src/local-browser/dashboard-view.js');
    const html = renderBrowserDashboardView([], { settings: {} });
    for (const id of ['set-cap-eval', 'set-cap-storage-write', 'set-cap-upload', 'set-cap-all-tabs']) {
      assert.match(html, new RegExp(`id="${id}"`), `Expected dashboard toggle #${id}`);
    }

    const prevMode = fx.proxy._getBrowserMode;
    fx.proxy._getBrowserMode = () => 'extension';
    try {
      const sid = 'bridge-tab-iso-1';
      const owned = fx.proxy._getOrCreateOwnedTabs(sid);
      owned.add(2);

      // Trying to select/close personal tab #0 must be blocked with POLICY_SCOPE_REQUIRED
      for (const action of ['select', 'close']) {
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: 401,
          method: 'tools/call',
          params: { name: 'browser_tabs', arguments: { action, index: 0 } },
        });
        const res = await rawRequest(
          proxyPort,
          'POST',
          `/mcp/${activeToken}`,
          {
            'content-type': 'application/json',
            'mcp-session-id': sid,
            'content-length': String(Buffer.byteLength(body)),
          },
          body
        );
        assert.equal(res.statusCode, 403);
        const rpc = JSON.parse(res.body);
        assert.equal(rpc.error?.data?.code, 'POLICY_SCOPE_REQUIRED');
        assert.match(String(rpc.error?.message), /permission "allTabs"/);
      }

      // Acting on agent-owned tab #2 is permitted
      const ownBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 402,
        method: 'tools/call',
        params: { name: 'browser_tabs', arguments: { action: 'select', index: 2 } },
      });
      const ownRes = await rawRequest(
        proxyPort,
        'POST',
        `/mcp/${activeToken}`,
        {
          'content-type': 'application/json',
          'mcp-session-id': sid,
          'content-length': String(Buffer.byteLength(ownBody)),
        },
        ownBody
      );
      assert.equal(ownRes.statusCode, 200);

      // Direct _recordOwnedTabUpdate handles POST-SSE JSON text for new and close actions
      const sseSid = 'bridge-tab-sse-1';
      fx.proxy._recordOwnedTabUpdate(
        sseSid,
        Buffer.from(JSON.stringify({ params: { arguments: { action: 'new' } } })),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              { type: 'text', text: '### Open tabs\n- 0: [User](https://u.test)\n- 3: (current) [New](about:blank)' },
            ],
          },
        })
      );
      assert.equal(fx.proxy._getOrCreateOwnedTabs(sseSid).has(3), true);
      assert.equal(fx.proxy._getOrCreateOwnedTabs(sseSid).has(0), false);
      fx.proxy._recordOwnedTabUpdate(
        sseSid,
        Buffer.from(JSON.stringify({ params: { arguments: { action: 'close', index: 3 } } })),
        '{}'
      );
      assert.equal(fx.proxy._getOrCreateOwnedTabs(sseSid).has(3), false);
    } finally {
      fx.proxy._getBrowserMode = prevMode;
    }
  });

  it('strips diff_mode before forwarding to upstream Playwright MCP', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 501,
      method: 'tools/call',
      params: { name: 'browser_click', arguments: { ref: 'e1', diff_mode: 'diff' } },
    });
    const res = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      body
    );
    assert.equal(res.statusCode, 200);
    const lastHit = fx.upstreamHits[fx.upstreamHits.length - 1];
    assert.ok(lastHit);
    const forwarded = JSON.parse(lastHit.body);
    assert.equal(Object.prototype.hasOwnProperty.call(forwarded.params.arguments, 'diff_mode'), false);
    assert.equal(forwarded.params.arguments.ref, 'e1');
  });

  it('strips viewport_only before forwarding browser_snapshot to upstream Playwright MCP', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 502,
      method: 'tools/call',
      params: { name: 'browser_snapshot', arguments: { viewport_only: true } },
    });
    const res = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      body
    );
    assert.equal(res.statusCode, 200);
    const lastHit = fx.upstreamHits[fx.upstreamHits.length - 1];
    assert.ok(lastHit);
    const forwarded = JSON.parse(lastHit.body);
    assert.equal(Object.prototype.hasOwnProperty.call(forwarded.params.arguments, 'viewport_only'), false);
  });

  it('strips session_id before forwarding upstream and isolates concurrent session_id states while sharing matching session_ids', async () => {
    const reqOptsA = JSON.stringify({
      jsonrpc: '2.0',
      id: 601,
      method: 'tools/call',
      params: { name: 'browser_snapshot', arguments: { session_id: 'alpha' } },
    });
    const resA = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(reqOptsA)) },
      reqOptsA
    );
    assert.equal(resA.statusCode, 200);
    const forwardedA = JSON.parse(fx.upstreamHits[fx.upstreamHits.length - 1].body);
    assert.equal(Object.prototype.hasOwnProperty.call(forwardedA.params.arguments, 'session_id'), false);

    // Distinct session_ids get isolated nonces, refs, and snapshot caches; matching session_id shares them.
    const fakeReq = /** @type {any} */ ({
      headers: { 'mcp-session-id': 'shared-client' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const policy = { readOnlyMode: false, disabledTools: [] };
    const txAlpha1 = await fx.proxy._buildTransformOptions(fakeReq, policy, {
      rpcMethod: 'tools/call',
      toolName: 'browser_snapshot',
      includeExtraTools: false,
      sessionId: 'alpha',
    });
    const txAlpha2 = await fx.proxy._buildTransformOptions(fakeReq, policy, {
      rpcMethod: 'tools/call',
      toolName: 'browser_snapshot',
      includeExtraTools: false,
      sessionId: 'alpha',
    });
    const txBeta = await fx.proxy._buildTransformOptions(fakeReq, policy, {
      rpcMethod: 'tools/call',
      toolName: 'browser_snapshot',
      includeExtraTools: false,
      sessionId: 'beta',
    });
    assert.equal(txAlpha1.elementRefRegistry, txAlpha2.elementRefRegistry);
    assert.equal(txAlpha1.sessionNonce, txAlpha2.sessionNonce);
    assert.notEqual(txAlpha1.elementRefRegistry, txBeta.elementRefRegistry);
    assert.notEqual(txAlpha1.sessionNonce, txBeta.sessionNonce);

    // Regression: stale-ref checks and tab-ownership isolation strictly scope by explicit session_id.
    const alphaReg = fx.proxy._getOrCreateRefRegistry('shared-client::alpha');
    alphaReg.registerSnapshot('- button "First" [ref=el-1]', 'https://example.com');
    alphaReg.registerSnapshot('- button "Second" [ref=el-2]', 'https://example.com');
    const staleAlphaBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 602,
      method: 'tools/call',
      params: { name: 'browser_click', arguments: { session_id: 'alpha', ref: 'el-1' } },
    });
    const staleAlphaRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      {
        'content-type': 'application/json',
        'mcp-session-id': 'shared-client',
        'content-length': String(Buffer.byteLength(staleAlphaBody)),
      },
      staleAlphaBody
    );
    assert.equal(staleAlphaRes.statusCode, 409);
    assert.equal(JSON.parse(staleAlphaRes.body).error?.data?.code, 'STALE_ELEMENT_REF');

    const freshBetaBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 603,
      method: 'tools/call',
      params: { name: 'browser_click', arguments: { session_id: 'beta', ref: 'el-1' } },
    });
    const freshBetaRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      {
        'content-type': 'application/json',
        'mcp-session-id': 'shared-client',
        'content-length': String(Buffer.byteLength(freshBetaBody)),
      },
      freshBetaBody
    );
    assert.equal(freshBetaRes.statusCode, 200);

    const prevMode = fx.proxy._getBrowserMode;
    fx.proxy._getBrowserMode = () => 'extension';
    try {
      fx.proxy._getOrCreateOwnedTabs('shared-client::alpha').add(7);
      const selectBetaBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 604,
        method: 'tools/call',
        params: { name: 'browser_tabs', arguments: { session_id: 'beta', action: 'select', index: 7 } },
      });
      const selectBetaRes = await rawRequest(
        proxyPort,
        'POST',
        `/mcp/${activeToken}`,
        {
          'content-type': 'application/json',
          'mcp-session-id': 'shared-client',
          'content-length': String(Buffer.byteLength(selectBetaBody)),
        },
        selectBetaBody
      );
      assert.equal(selectBetaRes.statusCode, 403);
      assert.equal(JSON.parse(selectBetaRes.body).error?.data?.code, 'POLICY_SCOPE_REQUIRED');

      const selectAlphaBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 605,
        method: 'tools/call',
        params: { name: 'browser_tabs', arguments: { session_id: 'alpha', action: 'select', index: 7 } },
      });
      const selectAlphaRes = await rawRequest(
        proxyPort,
        'POST',
        `/mcp/${activeToken}`,
        {
          'content-type': 'application/json',
          'mcp-session-id': 'shared-client',
          'content-length': String(Buffer.byteLength(selectAlphaBody)),
        },
        selectAlphaBody
      );
      assert.equal(selectAlphaRes.statusCode, 200);

      // Non-browser_tabs interaction blocked when session owns no tabs in extension mode
      const clickBetaBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 606,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { session_id: 'beta', ref: 'e2' } },
      });
      const clickBetaRes = await rawRequest(
        proxyPort,
        'POST',
        `/mcp/${activeToken}`,
        {
          'content-type': 'application/json',
          'mcp-session-id': 'shared-client',
          'content-length': String(Buffer.byteLength(clickBetaBody)),
        },
        clickBetaBody
      );
      assert.equal(clickBetaRes.statusCode, 403);
      assert.equal(JSON.parse(clickBetaRes.body).error?.data?.code, 'POLICY_SCOPE_REQUIRED');
    } finally {
      fx.proxy._getBrowserMode = prevMode;
    }
  });
});
