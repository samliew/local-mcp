// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';
import { generateToken } from '../../src/shared/keyring-store.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { AuthProxyServer } from '../../src/local-browser/browser-proxy.js';
import { BrowserTaskAgent } from '../../src/local-browser/browser-agent.js';
import { createTempDir } from '../helpers/test-utils.js';
import { rawRequest } from './_proxy-test-helper.js';

/**
 * Generates a small solid-color PNG buffer for screenshot/diff tests.
 * @param {{ r: number, g: number, b: number }} rgb
 * @returns {Promise<Buffer>}
 */
async function makePng(rgb) {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: rgb },
  })
    .png()
    .toBuffer();
}

describe('browser-proxy deep coverage: accessors, inspector, utility, SSE', () => {
  it('exposes stats, secret, registered tools, synthetic status, session FIFO cap, and default callbacks', async (t) => {
    const tmpDir = await createTempDir('bp-deep-', t);
    const activeToken = generateToken();
    const auditLog = new AuditLog({ maxEntries: 50 });
    const rateLimiter = new RateLimiter({ maxFailures: 100, windowMs: 60_000, lockoutMs: 60_000 });
    const approvalQueue = new ApprovalQueue();
    const screenshotGallery = new ScreenshotGallery();
    const telemetry = new TelemetryTracker();

    const upstream = http.createServer(async (req, res) => {
      for await (const _ of req) {
        /* drain */
      }
      if (req.url === '/sse' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('event: endpoint\r\ndata: http://127.0.0.1:9999/messages?sessionId=leg-1\r\n\r\n');
        res.write(': keepalive\r\n\r\n');
        res.write('event: message\r\ndata: plain-non-json\r\n\r\n');
        res.write(
          `event: message\r\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              tools: [
                { name: 'browser_snapshot', description: 'snap', inputSchema: { type: 'object' } },
                { name: 'browser_click', description: 'click', inputSchema: { type: 'object' } },
              ],
            },
          })}\r\n\r\n`
        );
        res.write(
          `event: message\r\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            result: { serverInfo: { name: 'mock', version: '1.0' }, capabilities: {} },
          })}\r\n\r\n`
        );
        res.end();
        return;
      }
      if (req.url === '/mcp' && req.method === 'POST') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'mcp-session-id': 'up-sess-1',
        });
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            result: { content: [{ type: 'text', text: 'streamed-ok' }] },
          })}\n\n`
        );
        res.end();
        return;
      }
      if (req.url === '/mcp?compress=1' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ big: 'x'.repeat(2048) }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(undefined)));
    const upAddr = upstream.address();
    assert.ok(upAddr && typeof upAddr === 'object');

    const proxy = new AuthProxyServer({
      listenPort: 0,
      upstreamPort: upAddr.port,
      getActiveToken: () => activeToken,
      rateLimiter,
      auditLog,
      approvalQueue,
      screenshotGallery,
      telemetry,
      dataDir: tmpDir,
    });

    t.after(async () => {
      await proxy.stop();
      await new Promise((resolve) => upstream.close(() => resolve(undefined)));
    });

    // Accessors before start
    assert.equal(proxy.getStats().running, false);
    assert.ok(proxy.getInternalHeaderSecret().length >= 16);
    assert.equal(proxy._getDashboardPort(), 8933);
    assert.equal(proxy._getBrowserEngine(), 'chrome');
    assert.equal(proxy._getRecipeStore(), null);
    assert.equal(proxy.isPaused(), false);
    await proxy.stop(); // idempotent when stopped

    // Start + idempotent double start
    const port = await proxy.start();
    assert.equal(await proxy.start(), port);
    assert.equal(proxy.getStats().running, true);

    // Session mapping FIFO cap (>100 entries) & update existing
    for (let i = 0; i < 105; i++) {
      proxy._setSessionMapping(`client-${i}`, `up-${i}`);
    }
    proxy._setSessionMapping('client-50', 'up-50-updated');
    assert.equal(proxy.getStats().activeSessions, 100);

    // Trusted internal header check
    assert.equal(proxy._hasTrustedInternalHeaders(/** @type {any} */ ({ headers: {} })), false);
    assert.equal(
      proxy._hasTrustedInternalHeaders(/** @type {any} */ ({ headers: { 'x-lmcp-internal-secret': 'wrong' } })),
      false
    );
    assert.equal(
      proxy._hasTrustedInternalHeaders(
        /** @type {any} */ ({ headers: { 'x-lmcp-internal-secret': proxy.getInternalHeaderSecret() } })
      ),
      true
    );

    // Registered tools & synthetic tools status
    const regTools = proxy.getRegisteredTools();
    assert.ok(regTools.some((tItem) => tItem.name === 'browser_snapshot' && tItem.category === 'read'));
    assert.ok(regTools.some((tItem) => tItem.name === 'browser_click' && tItem.category === 'write'));
    const synStatus = proxy.getSyntheticToolsStatus(false);
    assert.ok(synStatus.some((s) => s.name === 'browser_open_monitor' && s.injected));
    assert.ok(synStatus.some((s) => s.name === 'browser_run_task' && !s.injected));

    // Legacy SSE stream rewriting + frame transform
    const sseRes = await rawRequest(port, 'GET', `/sse/${activeToken}`, {
      host: `127.0.0.1:${port}`,
      accept: 'text/event-stream',
    });
    assert.equal(sseRes.statusCode, 200);
    assert.ok(sseRes.body.includes(`/messages/${activeToken}?sessionId=leg-1`));
    assert.ok(sseRes.body.includes('plain-non-json'));

    // POST /mcp returning SSE stream
    const mcpSse = await rawRequest(
      port,
      'POST',
      `/mcp/${activeToken}`,
      {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'cli-sse-1',
      },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      })
    );
    assert.equal(mcpSse.statusCode, 200);
    assert.ok(mcpSse.body.includes('streamed-ok'));

    // Streaming GET compression (gzip)
    const gzRes = await rawRequest(port, 'GET', `/mcp/${activeToken}?compress=1`, {
      host: `127.0.0.1:${port}`,
      'accept-encoding': 'gzip',
    });
    assert.equal(gzRes.statusCode, 200);

    // Pause toggle
    proxy.setPaused(true);
    assert.equal(proxy.isPaused(), true);
    proxy.setPaused(true); // no-op
    proxy.setPaused(false);
    assert.equal(proxy.isPaused(), false);
  });

  it('covers _executeInspectorTool, _decodeImageInput, and _executeLocalUtilityTool branches', async (t) => {
    const tmpDir = await createTempDir('bp-tools-', t);
    const activeToken = generateToken();
    const approvalQueue = new ApprovalQueue();
    const screenshotGallery = new ScreenshotGallery();

    const pngRed = await makePng({ r: 255, g: 0, b: 0 });
    const pngBlue = await makePng({ r: 0, g: 0, b: 255 });
    const addedRed = screenshotGallery.add({
      serviceId: 'browser',
      toolName: 'test-red',
      mimeType: 'image/png',
      buffer: pngRed,
      originalBytes: pngRed.length,
      optimizedBytes: pngRed.length,
    });
    const addedBlue = screenshotGallery.add({
      serviceId: 'browser',
      toolName: 'test-blue',
      mimeType: 'image/png',
      buffer: pngBlue,
      originalBytes: pngBlue.length,
      optimizedBytes: pngBlue.length,
    });

    /** @type {import('../../src/local-browser/policy-engine.js').ToolPolicyConfig} */
    const policy = {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
      disabledTools: [],
    };

    const proxy = new AuthProxyServer({
      listenPort: 0,
      upstreamPort: 19991,
      getActiveToken: () => activeToken,
      rateLimiter: new RateLimiter({ maxFailures: 100, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog({ maxEntries: 50 }),
      getPolicy: () => policy,
      approvalQueue,
      screenshotGallery,
      dataDir: tmpDir,
    });

    // Inspector tools
    const decideRes = await proxy._executeInspectorTool('browser_app_decide_approval', {}, activeToken, true, false);
    assert.equal(decideRes.isError, true);
    assert.equal(decideRes.structuredContent.reason, 'dashboard_only');

    const roRes = await proxy._executeInspectorTool('browser_app_set_read_only', {}, activeToken, true, false);
    assert.equal(roRes.isError, true);
    assert.equal(roRes.structuredContent.reason, 'dashboard_only');

    // Add a pending browser approval and a non-browser approval to test filtering
    const pendingBrowser = approvalQueue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: `token=${activeToken}`,
      clientIp: '127.0.0.1',
      timeoutMs: 5000,
      scopeKey: 'browser:browser_evaluate',
    });
    const stateRes = await proxy._executeInspectorTool('browser_app_get_state', {}, activeToken, true, true);
    assert.equal(stateRes.isError, false);
    assert.equal(stateRes.structuredContent.toolProfile, 'readonly');
    assert.equal(/** @type {any[]} */ (stateRes.structuredContent.pendingApprovals).length, 1);
    approvalQueue.rejectAll('cleanup');
    await pendingBrowser;

    const missingShot = await proxy._executeInspectorTool('browser_app_get_screenshot', { id: 'nope' }, activeToken);
    assert.equal(missingShot.isError, true);
    assert.equal(missingShot.structuredContent.found, false);

    const validShot = await proxy._executeInspectorTool('browser_app_get_screenshot', { id: addedRed.id }, activeToken);
    assert.equal(validShot.isError, false);
    assert.equal(validShot.structuredContent.found, true);

    const monGallery = await proxy._executeInspectorTool('browser_open_monitor', { tab: 'gallery' }, activeToken);
    assert.equal(monGallery.structuredContent.activeTab, 'gallery');
    const monFallback = await proxy._executeInspectorTool('browser_open_monitor', { tab: 'bogus' }, activeToken);
    assert.equal(monFallback.structuredContent.activeTab, 'overview');

    // Local utility tools: screenshot diff
    const diffMissing = await proxy._executeLocalUtilityTool(
      'browser_screenshot_diff',
      {},
      {
        isLocalhost: true,
        forceReadOnly: false,
        clientIp: '127.0.0.1',
      }
    );
    assert.equal(diffMissing.isError, true);

    const diffBadBefore = await proxy._executeLocalUtilityTool(
      'browser_screenshot_diff',
      { before_id: 'missing', after_id: addedBlue.id },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(diffBadBefore.isError, true);

    const diffBadAfter = await proxy._executeLocalUtilityTool(
      'browser_screenshot_diff',
      { before_id: addedRed.id, after_id: 'missing' },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(diffBadAfter.isError, true);

    const diffOk = await proxy._executeLocalUtilityTool(
      'browser_screenshot_diff',
      { before_id: addedRed.id, after_id: addedBlue.id, output_diff_png: true },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(diffOk.isError, false);
    assert.ok(diffOk.structuredContent?.diffPngBase64);

    const diffB64 = await proxy._executeLocalUtilityTool(
      'browser_screenshot_diff',
      {
        before_base64: `data:image/png;base64,${pngRed.toString('base64')}`,
        after_base64: pngRed.toString('base64'),
      },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(diffB64.isError, false);
    assert.equal(diffB64.structuredContent?.matched, true);

    // Disabled tool & Read-only blocked
    policy.disabledTools = ['browser_screenshot_diff'];
    const disabledRes = await proxy._executeLocalUtilityTool(
      'browser_screenshot_diff',
      {},
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(disabledRes.isError, true);
    assert.match(disabledRes.content[0].text, /disabled/i);

    policy.disabledTools = [];
    policy.readOnlyMode = true;
    const roBlocked = await proxy._executeLocalUtilityTool(
      'browser_recipe_save',
      { name: 'test', steps: [] },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(roBlocked.isError, true);
    assert.match(roBlocked.content[0].text, /read-only/i);
  });
});

describe('browser-agent deep coverage: inspect, extract, scroll, batch fallback, recipe hit', () => {
  /**
   * Creates a BrowserTaskAgent with controllable policy, pause, and approvalQueue.
   * @param {Partial<ConstructorParameters<typeof BrowserTaskAgent>[0]>} [overrides]
   */
  function makeAgent(overrides = {}) {
    return new BrowserTaskAgent({
      llmRouter: /** @type {any} */ ({
        hasAvailableProvider: async () => false,
        chatWithFallback: async () => {
          throw new Error('no llm');
        },
      }),
      getSettings: () => /** @type {any} */ ({ agentEnabled: true, humanizeMode: 'off', maxSteps: 5, timeoutMs: 5000 }),
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
        disabledTools: [],
        capabilities: { inspect: true, interact: true, eval: true },
      }),
      getApprovalTimeoutMs: () => 2000,
      getScreenshotOptions: () => ({
        enabled: true,
        format: 'webp',
        quality: 75,
        maxWidth: 640,
        maxHeight: 640,
      }),
      approvalQueue: null,
      auditLog: new AuditLog({ maxEntries: 50 }),
      screenshotGallery: new ScreenshotGallery(),
      telemetry: new TelemetryTracker(),
      isPaused: () => false,
      ...overrides,
    });
  }

  it('runInspectPage covers default outputDir, paused/aborted, nav failure, waitMs, and all-failed status', async () => {
    const agent = makeAgent();
    assert.ok(agent._getPlaywrightOutputDir().includes('output'));

    const pausedAgent = makeAgent({ isPaused: () => true });
    const pausedRes = await pausedAgent.runInspectPage({
      args: { url: 'https://example.com' },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({}),
    });
    assert.equal(pausedRes.isError, true);
    assert.equal(pausedRes.content[0].type, 'text');
    assert.match(pausedRes.content[0].text, /paused/i);

    const navFail = await agent.runInspectPage({
      args: { url: 'https://example.com' },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({ result: { isError: true, content: [{ type: 'text', text: 'nav boom' }] } }),
    });
    assert.equal(navFail.isError, true);
    assert.equal(navFail.content[0].type, 'text');
    assert.match(navFail.content[0].text, /nav boom/);

    // All captures fail after successful nav with waitMs
    const allFail = await agent.runInspectPage({
      args: { url: 'https://example.com', wait_ms: 5 },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async (rpc) => {
        const name = /** @type {any} */ (rpc.params)?.name;
        if (name === 'browser_navigate') {
          return { result: { content: [{ type: 'text', text: 'nav ok' }] } };
        }
        return { result: { isError: true, content: [{ type: 'text', text: 'fail' }] } };
      },
    });
    assert.equal(allFail.isError, true);
    assert.equal(allFail.structuredContent?.status, 'error');

    // Only snapshot requested -> succeeds
    const snapOnly = await agent.runInspectPage({
      args: { include_snapshot: true, include_screenshot: false, include_console: false, include_network: false },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({ result: { content: [{ type: 'text', text: '- heading "Hi"' }] } }),
    });
    assert.equal(snapOnly.isError, false);
    assert.equal(snapOnly.structuredContent?.hasScreenshot, false);
  });

  it('runExtract covers paused, nav fail, disabled policy, approval fail-closed, denied, upstream throw, and isError', async () => {
    const pausedAgent = makeAgent({ isPaused: () => true });
    const pRes = await pausedAgent.runExtract({
      args: {},
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({}),
    });
    assert.equal(pRes.isError, true);

    const agent = makeAgent();
    const navFail = await agent.runExtract({
      args: { url: 'https://example.com', max_text_chars: 500, wait_for_selector: '#main' },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({ result: { isError: true, content: [{ type: 'text', text: 'bad nav' }] } }),
    });
    assert.equal(navFail.isError, true);

    // browser_evaluate disabled
    const disabledAgent = makeAgent({
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
        disabledTools: ['browser_evaluate'],
      }),
    });
    const dRes = await disabledAgent.runExtract({
      args: {},
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({}),
    });
    assert.equal(dRes.isError, true);
    assert.match(dRes.content[0].text, /disabled/i);

    // Approval required, no queue -> fail closed
    const noQueueAgent = makeAgent({
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: true,
        approvalTools: ['browser_evaluate'],
        disabledTools: [],
        capabilities: { inspect: true, interact: true, eval: true },
      }),
      approvalQueue: null,
    });
    const nqRes = await noQueueAgent.runExtract({
      args: {},
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({}),
    });
    assert.equal(nqRes.isError, true);
    assert.match(nqRes.content[0].text, /approval queue is unavailable/i);

    // Upstream throws
    const throwRes = await agent.runExtract({
      args: {},
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => {
        throw new Error('upstream crashed');
      },
    });
    assert.equal(throwRes.isError, true);
    assert.match(throwRes.content[0].text, /upstream crashed/);

    // Upstream returns isError
    const errRes = await agent.runExtract({
      args: {},
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({ result: { isError: true, content: [{ type: 'text', text: 'eval err' }] } }),
    });
    assert.equal(errRes.isError, true);
    assert.match(errRes.content[0].text, /eval err/);
  });

  it('runScrollCapture covers paused, nav failure, disabled policy, and approval fail-closed', async () => {
    const pausedAgent = makeAgent({ isPaused: () => true });
    assert.equal(
      (
        await pausedAgent.runScrollCapture({
          args: {},
          clientIp: '127.0.0.1',
          activeToken: 'tok',
          upstreamCall: async () => ({}),
        })
      ).isError,
      true
    );

    const agent = makeAgent();
    const navFail = await agent.runScrollCapture({
      args: { url: 'https://example.com', steps: 2, wait_between_ms: 100 },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({ result: { isError: true, content: [{ type: 'text', text: 'scroll nav fail' }] } }),
    });
    assert.equal(navFail.isError, true);

    const disabledAgent = makeAgent({
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
        disabledTools: ['browser_evaluate'],
      }),
    });
    const dRes = await disabledAgent.runScrollCapture({
      args: { steps: 2 },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({}),
    });
    assert.equal(dRes.isError, true);

    const noQueueAgent = makeAgent({
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: true,
        approvalTools: ['browser_evaluate'],
        disabledTools: [],
        capabilities: { inspect: true, interact: true, eval: true },
      }),
      approvalQueue: null,
    });
    const nqRes = await noQueueAgent.runScrollCapture({
      args: { steps: 2 },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({}),
    });
    assert.equal(nqRes.isError, true);
  });

  it('runBatchSteps executes final snapshot + extractJs + screenshot and runTask covers empty task & recipe hit', async () => {
    const png = await makePng({ r: 10, g: 20, b: 30 });
    const agent = makeAgent();

    const batchRes = await agent.runBatchSteps({
      args: {
        steps: [{ tool: 'browser_press_key', arguments: { key: 'Enter' } }],
        return_snapshot: true,
        extract_js: '() => document.title',
        include_final_screenshot: true,
      },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async (rpc) => {
        const name = /** @type {any} */ (rpc.params)?.name;
        if (name === 'browser_take_screenshot') {
          return { result: { content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] } };
        }
        if (name === 'browser_evaluate') {
          return { result: { content: [{ type: 'text', text: '"Hello"' }] } };
        }
        return { result: { content: [{ type: 'text', text: '- heading "Done"' }] } };
      },
    });
    assert.equal(batchRes.isError, false);
    assert.ok(batchRes.content.some((c) => c.type === 'image'));

    // Empty task
    const emptyTask = await agent.runTask({
      args: { task: '   ' },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: async () => ({}),
    });
    assert.equal(emptyTask.isError, true);
    assert.match(emptyTask.content[0].text, /Missing required/);

    // Recipe cache hit + progress listener throwing + returnSnapshot
    let hitRecorded = false;
    const recipeAgent = makeAgent({
      recipeStore: /** @type {any} */ ({
        find: () => ({
          key: 'rk-1',
          steps: [{ tool: 'browser_navigate', arguments: { url: 'https://example.com' } }],
        }),
        recordHit: async () => {
          hitRecorded = true;
        },
      }),
    });
    const recipeRes = await recipeAgent.runTask({
      args: { task: 'go home', start_url: 'https://example.com', return_snapshot: true },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      onProgress: (ev) => {
        if (ev.step === 0) throw new Error('emitProgress ignores this');
      },
      upstreamCall: async () => ({ result: { content: [{ type: 'text', text: 'ok' }] } }),
    });
    assert.equal(recipeRes.isError, false);
    assert.equal(recipeRes.structuredContent?.status, 'completed');
    assert.equal(hitRecorded, true);
  });
});
