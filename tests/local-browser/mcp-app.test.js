// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { buildInspectorHtml } from '../../scripts/build-assets.mjs';
import { AuditLog } from '../../src/shared/audit-log.js';
import {
  BROWSER_APP_GET_SCREENSHOT_TOOL,
  BROWSER_APP_GET_STATE_TOOL,
  BROWSER_BATCH_STEPS_TOOL,
  BROWSER_OPEN_MONITOR_TOOL,
  BROWSER_RUN_TASK_TOOL,
  BrowserTaskAgent,
  MCP_APP_INSPECTOR_URI,
} from '../../src/local-browser/browser-agent.js';
import { ScreenshotGallery, transformMcpResponsePayload } from '../../src/local-browser/mcp-transform.js';
import { READ_ONLY_ALLOWED_TOOLS } from '../../src/local-browser/policy-engine.js';
import { AuthProxyServer } from '../../src/local-browser/browser-proxy.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';

const TOKEN = 'mcpAppTestToken_1234567890';

test('MCP App inspector.html is self-contained, < 10 MiB, and up to date with build script', async () => {
  const htmlPath = path.resolve('src', 'local-browser', 'mcp-app', 'inspector.html');
  const [diskHtml, builtHtml] = await Promise.all([fs.readFile(htmlPath, 'utf8'), buildInspectorHtml()]);

  assert.equal(diskHtml, builtHtml);
  assert.ok(Buffer.byteLength(diskHtml, 'utf8') > 1024);
  assert.ok(Buffer.byteLength(diskHtml, 'utf8') < 10 * 1024 * 1024);
  assert.doesNotMatch(diskHtml, /<script[^>]+src=/i);
  assert.doesNotMatch(diskHtml, /<link[^>]+rel=["']stylesheet/i);
  assert.match(diskHtml, /ui\/initialize/);
});

test('MCP tool definitions include annotations, _meta.ui, and Read-Only allowlist entries', () => {
  assert.equal(BROWSER_RUN_TASK_TOOL._meta.ui.resourceUri, MCP_APP_INSPECTOR_URI);
  assert.equal(BROWSER_BATCH_STEPS_TOOL._meta.ui.resourceUri, MCP_APP_INSPECTOR_URI);
  assert.equal(BROWSER_OPEN_MONITOR_TOOL._meta.ui.resourceUri, MCP_APP_INSPECTOR_URI);
  assert.ok(Array.isArray(BROWSER_OPEN_MONITOR_TOOL._meta['com.google.antigravity/ui'].entrypoints));
  assert.deepEqual(BROWSER_APP_GET_STATE_TOOL._meta.ui.visibility, ['app']);
  assert.deepEqual(BROWSER_APP_GET_SCREENSHOT_TOOL._meta.ui.visibility, ['app']);
  assert.equal(BROWSER_OPEN_MONITOR_TOOL.annotations.readOnlyHint, true);
  assert.equal(BROWSER_APP_GET_STATE_TOOL.annotations.readOnlyHint, true);
  assert.equal(BROWSER_APP_GET_SCREENSHOT_TOOL.annotations.readOnlyHint, true);

  assert.ok(READ_ONLY_ALLOWED_TOOLS.has('browser_open_monitor'));
  assert.ok(READ_ONLY_ALLOWED_TOOLS.has('browser_app_get_state'));
  assert.ok(READ_ONLY_ALLOWED_TOOLS.has('browser_app_get_screenshot'));
});

test('transformMcpResponsePayload injects capabilities.resources on initialize', async () => {
  const raw = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'Playwright', version: '0.0.86' },
    },
  });
  const out = await transformMcpResponsePayload(raw, 'application/json', {
    readOnlyMode: false,
    rpcMethod: 'initialize',
    toolName: null,
    screenshotOptions: { enabled: false, format: 'png', maxWidth: 1280, quality: 80 },
    gallery: null,
  });
  assert.equal(out.modified, true);
  const parsed = JSON.parse(out.text);
  assert.deepEqual(parsed.result.capabilities.resources, { listChanged: false });
  assert.deepEqual(parsed.result.capabilities.tools, { listChanged: true });
  assert.equal(parsed.result.serverInfo.name, 'Local Browser');
});

test('BrowserTaskAgent.runBatchSteps returns structuredContent with redacted summary', async () => {
  const agent = new BrowserTaskAgent(
    /** @type {any} */ ({
      llmRouter: {},
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: true,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }),
      getSettings: () => ({
        agentMaxSteps: 10,
        agentTimeoutMs: 5000,
        screenshotOptimize: false,
        screenshotFormat: 'jpeg',
        screenshotMaxWidth: 768,
        screenshotQuality: 65,
      }),
      auditLog: { record() {} },
      isPaused: () => false,
    })
  );

  const out = await agent.runBatchSteps({
    args: {
      secrets: { pw: 'superSecret_99' },
      steps: [{ tool: 'browser_snapshot', arguments: {} }],
    },
    clientIp: '127.0.0.1',
    activeToken: TOKEN,
    upstreamCall: async () => ({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: false, content: [{ type: 'text', text: 'Page loaded for superSecret_99' }] },
    }),
  });

  assert.equal(out.isError, false);
  assert.ok(out.structuredContent);
  assert.equal(out.structuredContent.kind, 'batch_steps');
  assert.equal(out.structuredContent.status, 'completed');
  const serialized = JSON.stringify(out.structuredContent);
  assert.ok(!serialized.includes('superSecret_99'));
});

test('AuthProxyServer serves resources/list, resources/read, and read-only inspector app tools', async (t) => {
  const tmpDir = await createTempDir('lbmcp-app-test-', t);
  const auditLog = new AuditLog({ logDir: tmpDir, retentionDays: 1 });
  await auditLog.init();

  const upstream = http.createServer((req, res) => {
    const chunks = /** @type {Buffer[]} */ ([]);
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'Mock', version: '1' },
            },
          })
        );
        return;
      }
      if (body.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'browser_snapshot', description: 'Snapshot', inputSchema: { type: 'object' } },
                { name: 'browser_click', description: 'Click', inputSchema: { type: 'object' } },
              ],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(undefined)));
  const upstreamPort = /** @type {import('node:net').AddressInfo} */ (upstream.address()).port;

  const gallery = new ScreenshotGallery(5);
  const shotMeta = gallery.add({
    toolName: 'browser_take_screenshot',
    mimeType: 'image/png',
    buffer: Buffer.from('fake-png-bytes'),
    originalBytes: 14,
    optimizedBytes: 14,
  });

  const proxy = new AuthProxyServer({
    listenPort: 0,
    upstreamPort,
    getActiveToken: () => TOKEN,
    getDashboardPort: () => 18933,
    rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 }),
    auditLog,
    screenshotGallery: gallery,
    getPolicy: () => ({
      readOnlyMode: true,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    }),
  });

  const proxyPort = await proxy.start();
  const baseUrl = `http://127.0.0.1:${proxyPort}/mcp/${TOKEN}`;

  /** @param {Record<string, unknown>} payload */
  async function rpc(payload) {
    const r = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 200);
    return r.json();
  }

  try {
    const initRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.deepEqual(initRes.result.capabilities.resources, { listChanged: false });

    const resList = await rpc({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, MCP_APP_INSPECTOR_URI);
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resRead = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: MCP_APP_INSPECTOR_URI },
    });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resRead.result.contents[0].text, /Local Browser MCP/);

    const missingRead = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'ui://local-mcp/missing.html' },
    });
    assert.equal(missingRead.error.code, -32002);

    const tplList = await rpc({ jsonrpc: '2.0', id: 5, method: 'resources/templates/list', params: {} });
    assert.deepEqual(tplList.result.resourceTemplates, []);

    const toolsList = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} });
    const toolNames = toolsList.result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    assert.ok(toolNames.includes('browser_snapshot'));
    assert.ok(!toolNames.includes('browser_click'));
    assert.ok(toolNames.includes('browser_open_monitor'));
    assert.ok(toolNames.includes('browser_app_get_state'));
    assert.ok(toolNames.includes('browser_app_get_screenshot'));

    const monitorRes = await rpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'browser_open_monitor', arguments: {} },
    });
    assert.equal(monitorRes.result.isError, false);
    assert.equal(monitorRes.result.structuredContent.kind, 'monitor_state');
    assert.equal(monitorRes.result.structuredContent.readOnlyMode, true);
    assert.equal(monitorRes.result.structuredContent.dashboardUrl, 'http://127.0.0.1:18933/');

    const stateRes = await rpc({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'browser_app_get_state', arguments: {} },
    });
    assert.equal(stateRes.result.isError, false);
    assert.equal(stateRes.result.structuredContent.screenshots.length, 1);
    assert.ok(Array.isArray(stateRes.result.structuredContent.recentTraces));
    assert.ok(Array.isArray(stateRes.result.structuredContent.sessions));

    // Verify trace export buttons and sessions card exist in MCP App template without innerHTML in app.js
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const tpl = await fs.readFile(path.join(process.cwd(), 'src/local-browser/mcp-app/template.html'), 'utf8');
    const appSrc = await fs.readFile(path.join(process.cwd(), 'src/local-browser/mcp-app/app.js'), 'utf8');
    assert.match(tpl, /id="btn-export-recipe"/);
    assert.match(tpl, /id="btn-export-yaml"/);
    assert.match(tpl, /id="trace-export-pre"/);
    assert.match(tpl, /id="sessions-card"/);
    assert.match(tpl, /id="sessions-list"/);
    assert.ok(!/\.innerHTML\s*=/.test(appSrc), 'MCP App script must not assign innerHTML');

    const shotRes = await rpc({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'browser_app_get_screenshot', arguments: { id: shotMeta.id } },
    });
    assert.equal(shotRes.result.isError, false);
    assert.match(shotRes.result.structuredContent.dataUrl, /^data:image\/png;base64,/);

    const badShotRes = await rpc({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'browser_app_get_screenshot', arguments: { id: 'does-not-exist' } },
    });
    assert.equal(badShotRes.result.isError, true);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.close(() => resolve(undefined)));
    await auditLog.flush();
  }
});
