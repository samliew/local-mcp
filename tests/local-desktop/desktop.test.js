// @ts-check
import { createTempDir } from '../helpers/test-utils.js';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { resolveDisplayTarget } from '../../src/local-desktop/capture-helpers.js';
import { captureWaylandScreenshot } from '../../src/local-desktop/tools.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import {
  buildCaptureOverlaySvg,
  clampRegion,
  computeCaptureViewport,
  computeFrameHash,
  physicalToImagePoint,
} from '../../src/local-desktop/capture-helpers.js';
import { createDesktopTaskAgentTools } from '../../src/local-desktop/task-agent.js';
import {
  createDesktopTools,
  focusDesktopWindow,
  listDesktopWindows,
  queryActiveWindow,
  resizeDesktopWindow,
  terminateOcrWorkers,
} from '../../src/local-desktop/tools.js';

/**
 * Starts LocalDesktopService behind an HTTP server and connects the official MCP SDK client.
 *
 * @param {import('node:test').TestContext} t
 * @param {ConstructorParameters<typeof LocalDesktopService>[0]} [opts]
 * @param {string[]} [scopes]
 */
async function connectDesktop(t, opts = {}, scopes = ['desktop:read', 'desktop:write']) {
  const svc = new LocalDesktopService(opts);
  await svc.start();
  const server = http.createServer((req, res) => {
    void svc.handleMcpRequest(req, res, '/mcp', { method: 'token', scopes });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const client = new Client({ name: 'desktop-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`)));
  t.after(async () => {
    await client.close().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await svc.stop();
  });
  return { client, svc };
}

test('LocalDesktopService handles clipboard, sharp screen capture, displays, active window, and safety gates', async (t) => {
  let clipText = 'initial clipboard';
  const samplePng = await sharp({
    create: { width: 1600, height: 900, channels: 3, background: { r: 20, g: 40, b: 80 } },
  })
    .png()
    .toBuffer();

  const providers = {
    clipboard: {
      read: async () => clipText,
      write: async (/** @type {string} */ txt) => {
        clipText = txt;
      },
    },
    screenshot: {
      listDisplays: async () => [{ id: '0', name: 'Primary' }],
      capture: async () => samplePng,
    },
    activeWindow: async () => ({ supported: true, title: 'Editor', processName: 'code' }),
  };

  const { client, svc } = await connectDesktop(t, { providers });
  const cr = await client.callTool({ name: 'clipboard_read', arguments: {} });
  assert.equal(/** @type {{ text: string }} */ (cr.structuredContent).text, 'initial clipboard');

  // Default-deny allowClipboardWrite blocks clipboard_write until explicitly enabled
  const blockedDefault = await client.callTool({ name: 'clipboard_write', arguments: { text: 'blocked' } });
  assert.equal(blockedDefault.isError, true);
  assert.equal(clipText, 'initial clipboard');

  svc.allowClipboardWrite = true;
  const cw = await client.callTool({ name: 'clipboard_write', arguments: { text: 'updated' } });
  assert.equal(/** @type {{ ok: boolean }} */ (cw.structuredContent).ok, true);
  assert.equal(clipText, 'updated');

  svc.readOnly = true;
  const blockedWrite = await client.callTool({ name: 'clipboard_write', arguments: { text: 'new' } });
  assert.equal(blockedWrite.isError, true);
  svc.readOnly = false;

  const disp = await client.callTool({ name: 'screen_displays', arguments: {} });
  assert.equal(/** @type {{ displays: unknown[] }} */ (disp.structuredContent).displays.length, 1);

  const cap = await client.callTool({ name: 'screen_capture', arguments: { max_width: 800, format: 'jpeg' } });
  const content = /** @type {Array<{ type: string, mimeType?: string, data?: string }>} */ (cap.content);
  assert.equal(content[0].type, 'image');
  assert.equal(content[0].mimeType, 'image/jpeg');
  assert.equal(/** @type {{ width: number }} */ (cap.structuredContent).width, 800);

  const aw = await client.callTool({ name: 'active_window', arguments: {} });
  assert.equal(/** @type {{ processName: string }} */ (aw.structuredContent).processName, 'code');

  svc.allowScreenCapture = false;
  const capBlocked = await client.callTool({ name: 'screen_capture', arguments: {} });
  assert.equal(capBlocked.isError, true);
});

test('renderDesktopDashboardView renders Security Posture, Desktop Settings, and zero inline styles', async () => {
  const { renderDesktopDashboardView } = await import('../../src/local-desktop/dashboard-view.js');
  const html = renderDesktopDashboardView({
    services: [
      {
        id: 'desktop',
        name: 'Local Desktop',
        enabled: true,
        state: 'running',
        port: null,
        routePrefix: '/desktop',
        dashboardPath: '/desktop',
        trayEnabled: false,
      },
    ],
    readOnly: false,
    allowScreenCapture: false,
    allowClipboardWrite: false,
    maxImageWidth: 1280,
    imageQuality: 80,
    registeredTools: [
      { name: 'clipboard_read', category: 'read' },
      { name: 'screen_capture', category: 'read' },
      { name: 'screen_displays', category: 'read' },
    ],
    audit: [],
  });
  assert.match(html, /id="sec-setup" class="card setup-card" data-setup-page="desktop"/);
  assert.match(html, /1\. Review Capture &amp; Read-Only Safety/);
  assert.match(html, /2\. Tune Screenshot Quality &amp; Task Agent/);
  assert.match(html, /3\. Connect AI Services/);
  assert.match(html, /href="\/#sec-shared-connector"/);
  assert.match(html, /href="#sec-desktop-agent"/);
  assert.match(html, /lmcpPostJson\('\/api\/settings'/);
  assert.match(html, /Security Posture/);
  assert.match(html, /Security Settings/);
  assert.equal(/Security &amp; Desktop Controls/.test(html), false);
  assert.match(html, /Telemetry/);
  assert.doesNotMatch(html, /id="sec-desktop-connector"/);
  assert.match(html, /Per-Tool Access/);
  assert.match(html, /Audit Log/);
  assert.match(html, /data-autosave-key="allowScreenCapture"/);
  assert.match(html, /sec-desktop-security/);
  assert.equal(/sec-desktop-settings/.test(html), false);
  assert.match(html, /data-autosave-key="allowClipboardWrite"/);
  assert.match(html, /data-tool="screen_capture"\s+disabled/);
  assert.match(html, /data-tool="screen_displays"\s+disabled/);
  assert.match(html, /class="pill tool-toggle-item disabled"/);
  assert.match(html, /id="sec-desktop-agent"/);
  assert.match(html, /id="desktop-local-fallback-order"/);
  assert.match(html, /id="desktop-cloud-fallback-order"/);
  assert.equal(/<style\b/i.test(html), false);
  assert.equal(/>Save</i.test(html), false);
});

test('LocalDesktopService Task Agent tools handle analyze_screen and clipboard_transform', async () => {
  let clipText = 'a,b\n1,2';
  const mockPng = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 20, g: 40, b: 80 } },
  })
    .png()
    .toBuffer();
  const mockRouter = /** @type {any} */ ({
    hasAvailableProvider: async () => true,
    completeWithFallback: async (/** @type {any} */ req) => ({
      text: req.preferVision ? 'Dialog says OK' : '[{"a":1,"b":2}]',
      toolCalls: [],
      providerId: 'ollama',
      providerName: 'Ollama',
      kind: 'local',
      model: 'llava',
      latencyMs: 5,
      fellBack: false,
      attempts: [],
    }),
  });
  const svc = new LocalDesktopService({
    readOnly: false,
    allowScreenCapture: true,
    allowClipboardWrite: true,
    llmRouter: mockRouter,
    providers: {
      clipboard: {
        read: async () => clipText,
        write: async (/** @type {string} */ t) => {
          clipText = t;
        },
      },
      screenshot: {
        listDisplays: async () => [{ id: '0', name: 'Main' }],
        capture: async () => mockPng,
      },
      activeWindow: async () => ({ supported: true, title: 'Editor', processName: 'code' }),
    },
  });
  await svc._beforeListTools();
  const names = svc.listActiveTools(['desktop:read']).map((t) => t.name);
  assert.ok(names.includes('desktop_analyze_screen'));
  assert.ok(names.includes('desktop_watch_screen'));
  assert.ok(names.includes('clipboard_transform'));

  const screenRes = /** @type {any} */ (
    await svc.callTool('desktop_analyze_screen', { question: 'What is on screen?' }, { scopes: ['desktop:read'] })
  );
  assert.equal(screenRes.answer, 'Dialog says OK');

  await assert.rejects(
    () =>
      svc.callTool(
        'clipboard_transform',
        { instruction: 'Convert CSV to JSON', write_back: true },
        { scopes: ['desktop:read'] }
      ),
    /Insufficient scope/
  );

  const clipRes = /** @type {any} */ (
    await svc.callTool(
      'clipboard_transform',
      { instruction: 'Convert CSV to JSON', write_back: true },
      { scopes: ['desktop:read', 'desktop:write'] }
    )
  );
  assert.equal(clipRes.wroteBack, true);
  assert.equal(clipText, '[{"a":1,"b":2}]');

  svc.readOnly = true;
  await assert.rejects(
    () =>
      svc.callTool('clipboard_transform', { instruction: 'Convert', write_back: true }, { scopes: ['desktop:read'] }),
    /Read-Only/
  );
  await svc.stop();
});

test('Wave 2: LocalDesktopService supports screen_ocr and window_list/focus/resize with Read-Only guard', async () => {
  const mockPng = await sharp({
    create: { width: 100, height: 60, channels: 3, background: { r: 20, g: 30, b: 40 } },
  })
    .png()
    .toBuffer();

  /** @type {string[]} */
  const calls = [];
  const svc = new LocalDesktopService({
    approvalRequired: false,
    allowDesktopInput: true,
    providers: {
      screenshot: {
        listDisplays: async () => [{ id: 0 }],
        capture: async () => mockPng,
      },
      ocr: async (_buf, language) => ({
        text: 'Save Changes',
        confidence: 94.5,
        language: language || 'eng',
      }),
      window: {
        list: async () => ({
          supported: true,
          windows: [{ id: '101', title: 'VS Code', processName: 'Code' }],
        }),
        focus: async (target) => {
          calls.push(`focus:${target.id || target.title}`);
          return { focused: true, title: target.title || 'VS Code' };
        },
        resize: async (target) => {
          calls.push(`resize:${target.width}x${target.height}`);
          return { resized: true };
        },
      },
    },
  });

  const ocrRes = /** @type {{ text: string, confidence: number }} */ (
    await svc.callTool('screen_ocr', { language: 'eng' }, { scopes: ['desktop:read'] })
  );
  assert.equal(ocrRes.text, 'Save Changes');
  assert.equal(ocrRes.confidence, 94.5);

  const listRes = /** @type {{ windows: Array<{ title: string }> }} */ (
    await svc.callTool('window_list', {}, { scopes: ['desktop:read'] })
  );
  assert.equal(listRes.windows[0].title, 'VS Code');

  const focusRes = /** @type {{ focused: boolean }} */ (
    await svc.callTool('window_focus', { id: '101' }, { scopes: ['desktop:write'] })
  );
  assert.equal(focusRes.focused, true);

  const resizeRes = /** @type {{ resized: boolean }} */ (
    await svc.callTool(
      'window_resize',
      { title: 'VS Code', x: 10, y: 20, width: 800, height: 600 },
      { scopes: ['desktop:write'] }
    )
  );
  assert.equal(resizeRes.resized, true);
  assert.deepEqual(calls, ['focus:101', 'resize:800x600']);

  svc.readOnly = true;
  await assert.rejects(() => svc.callTool('window_focus', { id: '101' }, { scopes: ['desktop:write'] }), /Read-Only/);
  await svc.stop();
});

test('LocalDesktopService records screen_capture into isolated ScreenshotGallery and renders Desktop gallery UI', async () => {
  const { ScreenshotGallery } = await import('../../src/local-browser/mcp-transform.js');
  const { renderDesktopDashboardView } = await import('../../src/local-desktop/dashboard-view.js');
  const gallery = new ScreenshotGallery(10);
  const samplePng = await sharp({
    create: { width: 640, height: 360, channels: 3, background: { r: 10, g: 30, b: 60 } },
  })
    .png()
    .toBuffer();

  // Seed a browser screenshot to verify per-service isolation
  gallery.add({
    serviceId: 'browser',
    toolName: 'browser_take_screenshot',
    mimeType: 'image/png',
    buffer: samplePng,
    originalBytes: samplePng.length,
    optimizedBytes: samplePng.length,
  });

  const svc = new LocalDesktopService({
    allowScreenCapture: true,
    screenshotGallery: gallery,
    providers: {
      screenshot: {
        listDisplays: async () => [{ id: '0', name: 'Primary' }],
        capture: async () => samplePng,
      },
    },
  });
  await svc.start();
  await svc.callTool('screen_capture', { max_width: 320, format: 'jpeg' }, { scopes: ['desktop:read'] });
  await svc.stop();

  const deskShots = gallery.list('desktop');
  const browserShots = gallery.list('browser');
  assert.equal(deskShots.length, 1);
  assert.equal(deskShots[0].serviceId, 'desktop');
  assert.equal(deskShots[0].toolName, 'screen_capture');
  assert.equal(browserShots.length, 1);

  const html = renderDesktopDashboardView({
    services: [],
    readOnly: false,
    allowScreenCapture: true,
    allowClipboardWrite: false,
    maxImageWidth: 1280,
    imageQuality: 80,
    screenshots: deskShots,
  });
  assert.match(html, /id="sec-desktop-screenshots"/);
  assert.match(html, /id="desktop-shots-strip"/);
  assert.match(html, /id="desktop-btn-clear-shots"/);
  assert.match(html, /id="desktop-lightbox"/);
  assert.ok(html.includes(deskShots[0].id));

  // Clearing desktop gallery must not clear browser gallery
  gallery.clear('desktop');
  assert.equal(gallery.list('desktop').length, 0);
  assert.equal(gallery.list('browser').length, 1);
});

test('createDesktopTaskAgentTools covers missing router, disabled tools, read-only, scope, and match/timeout branches', async () => {
  /** @type {any} */
  let router = null;
  let readOnly = false;
  /** @type {Set<string>} */
  const disabled = new Set();
  /** @type {Map<string, any>} */
  const toolsMap = new Map();

  const tools = createDesktopTaskAgentTools({
    getLlmRouter: () => router,
    getTaskAgentSettings: () =>
      /** @type {any} */ ({
        enabled: true,
        maxSteps: 2,
        timeoutMs: 2000,
        llmTimeoutMs: 1500,
        approvalMode: 'auto',
        fallbackEnabled: true,
        visionFallback: false,
        localFallbackOrder: [],
        cloudFallbackOrder: [],
      }),
    getReadOnly: () => readOnly,
    getDisabledTools: () => disabled,
    getToolsMap: () => toolsMap,
    buildContext: () => ({}),
  });

  const analyze = /** @type {any} */ (tools.find((t) => t.name === 'desktop_analyze_screen'));
  const watch = /** @type {any} */ (tools.find((t) => t.name === 'desktop_watch_screen'));
  const transform = /** @type {any} */ (tools.find((t) => t.name === 'clipboard_transform'));

  await assert.rejects(() => analyze.handler({ question: 'q' }, {}), /not configured/);
  await assert.rejects(() => watch.handler({ condition: 'c' }, {}), /not configured/);
  await assert.rejects(() => transform.handler({ instruction: 'i' }, {}), /not configured/);

  let replyText = '{"matched":true,"observation":"done"}';
  router = {
    completeWithFallback: async () => ({
      text: replyText,
      toolCalls: [],
      providerId: 'mock',
      model: 'vision-1',
    }),
  };

  await assert.rejects(() => analyze.handler({ question: '   ' }, {}), /question is required/);
  await assert.rejects(() => watch.handler({ condition: '   ' }, {}), /condition is required/);
  await assert.rejects(() => transform.handler({ instruction: '   ' }, {}), /instruction is required/);

  disabled.add('screen_capture');
  await assert.rejects(() => analyze.handler({ question: 'what' }, {}), /disabled/);
  await assert.rejects(() => watch.handler({ condition: 'ready' }, {}), /disabled/);
  disabled.delete('screen_capture');

  await assert.rejects(() => analyze.handler({ question: 'what' }, {}), /not registered/);
  await assert.rejects(() => watch.handler({ condition: 'ready' }, {}), /not registered/);

  toolsMap.set('screen_capture', {
    name: 'screen_capture',
    description: 'cap',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => ({}),
  });
  await assert.rejects(() => analyze.handler({ question: 'what' }, {}), /did not return image data/);
  await assert.rejects(() => watch.handler({ condition: 'ready' }, {}), /did not return image data/);

  let frameNum = 0;
  toolsMap.set('screen_capture', {
    name: 'screen_capture',
    description: 'cap',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      frameNum += 1;
      return { __imageBlock: { data: `frame-${frameNum}`, mimeType: 'image/jpeg' } };
    },
  });
  toolsMap.set('active_window', {
    name: 'active_window',
    description: 'win',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      throw new Error('no win');
    },
  });

  replyText = 'An installer window is open';
  const analyzeRes = await analyze.handler({ question: 'describe', screen: '1', max_width: 800, quality: 70 }, {});
  assert.equal(analyzeRes.answer, 'An installer window is open');
  assert.equal(analyzeRes.activeWindow, null);

  replyText = '{"matched":true,"observation":"finished"}';
  const watchRes = await watch.handler({ condition: 'finished', timeout_ms: 2000, interval_ms: 1500 }, {});
  assert.equal(watchRes.matched, true);
  assert.equal(watchRes.observation, 'finished');

  disabled.add('clipboard_read');
  await assert.rejects(() => transform.handler({ instruction: 'trim' }, {}), /disabled/);
  disabled.delete('clipboard_read');

  readOnly = true;
  await assert.rejects(() => transform.handler({ instruction: 'trim', write_back: true }, {}), /Read-Only/);
  readOnly = false;

  await assert.rejects(
    () => transform.handler({ instruction: 'trim', write_back: true }, { scopes: ['desktop:read'] }),
    /Insufficient scope/
  );

  disabled.add('clipboard_write');
  await assert.rejects(
    () => transform.handler({ instruction: 'trim', write_back: true }, { scopes: ['desktop:read', 'desktop:write'] }),
    /disabled/
  );
  disabled.delete('clipboard_write');
});

test(
  'focusDesktopWindow and resizeDesktopWindow reject invalid inputs on win32',
  { skip: process.platform !== 'win32' },
  async () => {
    await assert.rejects(() => focusDesktopWindow({ id: '-5' }), /Invalid window id/);
    await assert.rejects(() => focusDesktopWindow({}), /required/);
    await assert.rejects(
      () => resizeDesktopWindow({ id: 'abc', x: 0, y: 0, width: 100, height: 100 }),
      /Invalid window id/
    );
    await assert.rejects(() => resizeDesktopWindow({ x: 0, y: 0, width: 100, height: 100 }), /required/);
  }
);

test('createDesktopTools covers clipboard, screen, ocr, window, Read-Only guards, and platform paths', async () => {
  await assert.rejects(() => focusDesktopWindow({}), /window id or non-empty title/i);
  await assert.rejects(() => resizeDesktopWindow(/** @type {any} */ ({})), /window id or non-empty title/i);
  await assert.rejects(
    () => resizeDesktopWindow({ id: '123', x: 0, y: 0, width: -10, height: 100 }),
    /width|height|positive|>=/i
  );

  let clipboardText = 'initial';
  let lastGallery = null;

  const tools = createDesktopTools({
    clipboard: {
      read: async () => clipboardText,
      write: async (text) => {
        clipboardText = text;
      },
    },
    screenshot: {
      capture: async () =>
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
          'base64'
        ),
      listDisplays: async () => [{ id: '0', name: 'Primary', width: 1920, height: 1080, primary: true }],
    },
    ocr: async () => ({ text: 'Detected text', confidence: 0.95, language: 'eng' }),
    window: {
      list: async () => ({
        supported: true,
        windows: [{ id: '42', title: 'Editor', processName: 'code.exe', pid: 42 }],
      }),
      focus: async () => ({ focused: true, title: 'Editor' }),
      resize: async () => ({ resized: true }),
    },
  });

  const toolMap = new Map(tools.map((t) => [t.name, t]));
  /** @param {string} name */
  const getTool = (name) => {
    const t = toolMap.get(name);
    assert.ok(t, `Missing tool ${name}`);
    return t;
  };

  const rwCtx = /** @type {any} */ ({
    approvalRequired: false,
    getDesktopSecurity: () => ({
      readOnly: false,
      allowClipboardWrite: true,
      allowScreenCapture: true,
      allowOcr: true,
      allowWindowControl: true,
    }),
    recordScreenshot: (/** @type {any} */ entry) => {
      lastGallery = entry;
    },
    recordAudit: () => {},
  });
  const roCtx = /** @type {any} */ ({
    ...rwCtx,
    getDesktopSecurity: () => ({ readOnly: true, allowClipboardWrite: false, allowWindowControl: false }),
  });

  assert.equal(/** @type {any} */ (await getTool('clipboard_read').handler({}, rwCtx)).text, 'initial');
  assert.equal(/** @type {any} */ (await getTool('clipboard_write').handler({ text: 'updated' }, rwCtx)).ok, true);
  assert.equal(clipboardText, 'updated');
  await assert.rejects(() => getTool('clipboard_write').handler({ text: 'blocked' }, roCtx), /disabled/i);

  assert.ok(/** @type {any} */ (await getTool('screen_capture').handler({}, rwCtx)).width > 0);
  assert.ok(lastGallery !== null);
  assert.equal(/** @type {any} */ (await getTool('screen_ocr').handler({}, rwCtx)).text, 'Detected text');
  assert.ok(await getTool('window_list').handler({}, rwCtx));
  assert.equal(/** @type {any} */ (await getTool('window_focus').handler({ id: '42' }, rwCtx)).focused, true);
  assert.equal(
    /** @type {any} */ (
      await getTool('window_resize').handler({ id: '42', x: 0, y: 0, width: 1024, height: 768 }, rwCtx)
    ).resized,
    true
  );

  const active = await queryActiveWindow();
  assert.ok(active && typeof active === 'object');
  const listed = await listDesktopWindows();
  assert.ok(listed && typeof listed.supported === 'boolean');
  assert.ok(Array.isArray(listed.windows));
  await assert.rejects(() => focusDesktopWindow({ title: 'NonExistentWindow12345_LMCP' }));
  await assert.rejects(() =>
    resizeDesktopWindow({ title: 'NonExistentWindow12345_LMCP', x: 0, y: 0, width: 800, height: 600 })
  );
});

test('desktop_snapshot, window_batch_manage, and terminateOcrWorkers work with security guards', async () => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );
  const tools = createDesktopTools({
    clipboard: {
      read: async () => 'clip-content',
      write: async () => {},
    },
    screenshot: {
      capture: async () => pngBytes,
      listDisplays: async () => [{ id: '0', name: 'Primary', width: 1920, height: 1080, primary: true }],
    },
    activeWindow: async () => ({ supported: true, title: 'Editor', processName: 'code' }),
    window: {
      list: async () => ({
        supported: true,
        windows: [{ id: '42', title: 'Editor', processName: 'code', pid: 42 }],
      }),
      focus: async (opts) => {
        if (opts.id === '999') throw new Error('Window not found');
        return { focused: true, title: 'Editor' };
      },
      resize: async () => ({ resized: true }),
    },
  });
  const map = new Map(tools.map((t) => [t.name, t]));
  const snapshotTool = /** @type {any} */ (map.get('desktop_snapshot'));
  const batchWinTool = /** @type {any} */ (map.get('window_batch_manage'));
  assert.ok(snapshotTool);
  assert.ok(batchWinTool);

  const rwCtx = /** @type {any} */ ({
    getDesktopSecurity: () => ({
      readOnly: false,
      allowClipboardWrite: true,
      allowScreenCapture: true,
      allowOcr: true,
      allowWindowControl: true,
    }),
    requestApproval: async () => ({ approved: true }),
  });

  const snap = await snapshotTool.handler(
    {
      include_displays: true,
      include_active_window: true,
      include_windows: true,
      include_clipboard: true,
      include_screenshot: true,
      format: 'png',
    },
    rwCtx
  );
  assert.equal(snap.displays.length, 1);
  assert.equal(snap.activeWindow.title, 'Editor');
  assert.equal(snap.windows.windows.length, 1);
  assert.equal(snap.clipboard.text, 'clip-content');
  assert.equal(snap.screenshot.mimeType, 'image/png');
  assert.deepEqual(snap.errors, {});

  const noCapCtx = /** @type {any} */ ({
    ...rwCtx,
    getDesktopSecurity: () => ({
      readOnly: true,
      allowClipboardWrite: false,
      allowScreenCapture: false,
      allowOcr: false,
      allowWindowControl: false,
    }),
  });
  const blockedSnap = await snapshotTool.handler(
    { include_displays: false, include_active_window: false, include_windows: false, include_screenshot: true },
    noCapCtx
  );
  assert.match(blockedSnap.errors.screenshot, /disabled/i);

  const batchRes = await batchWinTool.handler(
    {
      operations: [
        { action: 'focus', id: '42' },
        { action: 'focus', id: '999' },
        { action: 'resize', id: '42', x: 0, y: 0, width: 1280, height: 720 },
      ],
    },
    rwCtx
  );
  assert.equal(batchRes.succeeded, 2);
  assert.equal(batchRes.failed, 1);
  assert.equal(batchRes.results[1].ok, false);

  await assert.rejects(
    () => batchWinTool.handler({ operations: [{ action: 'focus', id: '42' }] }, noCapCtx),
    /Read-Only/i
  );

  await terminateOcrWorkers();
});

// Merged from tests/local-desktop/tools-branches.test.js
{
  /**
   * Builds a minimal mock MCP tool context for testing desktop tools.
   *
   * @param {{
   *   readOnly?: boolean,
   *   allowScreenCapture?: boolean,
   *   allowWindowControl?: boolean,
   *   allowClipboardWrite?: boolean,
   *   approvalRequired?: boolean,
   *   approve?: boolean,
   * }} [opts]
   */
  function makeDesktopCtx(opts = {}) {
    /** @type {Array<Record<string, unknown>>} */
    const recordedScreenshots = [];
    return {
      recordedScreenshots,
      approvalRequired: opts.approvalRequired ?? false,
      getDesktopSecurity: () => ({
        readOnly: opts.readOnly ?? false,
        allowScreenCapture: opts.allowScreenCapture ?? true,
        allowWindowControl: opts.allowWindowControl ?? true,
        allowClipboardWrite: opts.allowClipboardWrite ?? true,
      }),
      recordScreenshot: /** @param {Record<string, unknown>} entry */ (entry) => {
        recordedScreenshots.push(entry);
      },
      requestApproval:
        opts.approve === undefined
          ? undefined
          : async () => ({
              approved: opts.approve,
              reason: opts.approve ? 'approved' : 'denied-by-test',
            }),
    };
  }

  describe('LocalDesktop tools branch coverage', () => {
    it('covers clipboard_read truncation and clipboard_write readOnly/security guards', async () => {
      let clipText = 'a'.repeat(500);
      const tools = createDesktopTools({
        clipboard: {
          read: async () => clipText,
          write: async (text) => {
            clipText = text;
          },
        },
      });
      const byName = new Map(tools.map((t) => [t.name, t]));

      const readRes = await /** @type {any} */ (byName.get('clipboard_read')).handler(
        { max_chars: 120 },
        makeDesktopCtx()
      );
      assert.equal(readRes.truncated, true);
      assert.equal(readRes.text.length, 120);
      assert.equal(readRes.length, 500);

      // Clipboard write disabled rejection
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('clipboard_write')).handler(
            { text: 'hi' },
            makeDesktopCtx({ allowClipboardWrite: false })
          ),
        /clipboard|disabled/i
      );

      // Success write
      const writeRes = await /** @type {any} */ (byName.get('clipboard_write')).handler(
        { text: 'updated' },
        makeDesktopCtx({ readOnly: false })
      );
      assert.equal(writeRes.ok, true);
      assert.equal(clipText, 'updated');
    });

    it('covers screen_displays, screen_capture, active_window, screen_ocr, and terminateOcrWorkers', async () => {
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64'
      );
      const tools = createDesktopTools({
        screenshot: {
          listDisplays: async () => [{ id: 0, name: 'Primary', width: 1920, height: 1080 }],
          capture: async () => pngBytes,
        },
        activeWindow: async () => ({ supported: true, title: 'Editor', processName: 'code' }),
        ocr: async (_buf, lang = 'eng') => ({ text: 'Hello OCR', confidence: 92.5, language: lang }),
      });
      const byName = new Map(tools.map((t) => [t.name, t]));

      // Screenshots disabled guard
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('screen_displays')).handler({}, makeDesktopCtx({ allowScreenCapture: false })),
        /screenshot|disabled/i
      );
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('screen_capture')).handler({}, makeDesktopCtx({ allowScreenCapture: false })),
        /screenshot|disabled/i
      );
      await assert.rejects(
        () => /** @type {any} */ (byName.get('screen_ocr')).handler({}, makeDesktopCtx({ allowScreenCapture: false })),
        /screenshot|disabled/i
      );

      const ctx = makeDesktopCtx({ allowScreenCapture: true });
      const displays = await /** @type {any} */ (byName.get('screen_displays')).handler({}, ctx);
      assert.equal(displays.displays.length, 1);

      const capture = await /** @type {any} */ (byName.get('screen_capture')).handler({ format: 'png' }, ctx);
      assert.ok(capture);
      assert.equal(ctx.recordedScreenshots.length, 1);

      const activeWin = await /** @type {any} */ (byName.get('active_window')).handler({}, ctx);
      assert.equal(activeWin.title, 'Editor');

      const ocr = await /** @type {any} */ (byName.get('screen_ocr')).handler({ language: 'eng' }, ctx);
      assert.equal(ocr.text, 'Hello OCR');
      assert.equal(ocr.confidence, 92.5);

      // terminateOcrWorkers is safe when pool is empty
      await terminateOcrWorkers();
    });

    it('covers window_list, window_focus, window_resize, desktop_snapshot, and window_batch_manage branches', async () => {
      const windows = [
        { id: 'w1', title: 'Terminal', processName: 'wt' },
        { id: 'w2', title: 'Browser', processName: 'chrome' },
      ];
      const tools = createDesktopTools({
        clipboard: { read: async () => 'clip-text', write: async () => {} },
        screenshot: {
          listDisplays: async () => [{ id: 0, name: 'Main' }],
          capture: async () =>
            Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
              'base64'
            ),
        },
        activeWindow: async () => ({ supported: true, title: 'Terminal', processName: 'wt' }),
        window: {
          list: async () => ({ supported: true, windows }),
          focus: async (target) => ({ focused: true, title: target.title ?? target.id }),
          resize: async () => ({ resized: true }),
        },
      });
      const byName = new Map(tools.map((t) => [t.name, t]));

      const listRes = await /** @type {any} */ (byName.get('window_list')).handler({}, makeDesktopCtx());
      assert.equal(listRes.windows.length, 2);

      // Approval required without handler -> reject
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('window_focus')).handler(
            { id: 'w1' },
            makeDesktopCtx({ approvalRequired: true })
          ),
        /approval/i
      );
      // Approval denied -> reject
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('window_focus')).handler(
            { id: 'w1' },
            makeDesktopCtx({ approvalRequired: true, approve: false })
          ),
        /denied/i
      );
      // Approval granted + readOnly -> reject
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('window_focus')).handler(
            { id: 'w1' },
            makeDesktopCtx({ readOnly: true, approvalRequired: true, approve: true })
          ),
        /read-only/i
      );
      // Focus success
      const focused = await /** @type {any} */ (byName.get('window_focus')).handler(
        { id: 'w1' },
        makeDesktopCtx({ approvalRequired: true, approve: true })
      );
      assert.equal(focused.focused, true);

      // Resize approval + success
      await assert.rejects(
        () =>
          /** @type {any} */ (byName.get('window_resize')).handler(
            { id: 'w1', x: 0, y: 0, width: 800, height: 600 },
            makeDesktopCtx({ readOnly: true, approvalRequired: true, approve: true })
          ),
        /read-only/i
      );
      const resized = await /** @type {any} */ (byName.get('window_resize')).handler(
        { id: 'w1', x: 10, y: 20, width: 800, height: 600 },
        makeDesktopCtx({ approvalRequired: true, approve: true })
      );
      assert.equal(resized.resized, true);

      // desktop_snapshot
      const snap = await /** @type {any} */ (byName.get('desktop_snapshot')).handler(
        { include_clipboard: true, include_windows: true, include_displays: true },
        makeDesktopCtx()
      );
      assert.ok(snap && typeof snap === 'object');

      // window_batch_manage: focus + resize + error capture
      const batchRes = await /** @type {any} */ (byName.get('window_batch_manage')).handler(
        {
          operations: [
            { action: 'focus', id: 'w1' },
            { action: 'resize', id: 'w2', x: 0, y: 0, width: 1024, height: 768 },
          ],
        },
        makeDesktopCtx({ approvalRequired: true, approve: true })
      );
      assert.ok(batchRes && Array.isArray(batchRes.results));
      assert.equal(batchRes.results.length, 2);
    });

    it('supports region crop, activeWindowOnly crop, cursor/grid SVG overlays, and frame deduplication in screen_capture', async () => {
      // Pure helper assertions
      const h1 = computeFrameHash(Buffer.from([1, 2, 3, 4]));
      const h2 = computeFrameHash(Buffer.from([1, 2, 3, 5]));
      assert.equal(h1.length, 16);
      assert.notEqual(h1, h2);
      assert.equal(computeFrameHash(Buffer.alloc(600_000, 7)).length, 16);

      assert.deepEqual(clampRegion({ left: -20, top: 10, width: 200, height: 150 }, 100, 100), {
        left: 0,
        top: 10,
        width: 100,
        height: 90,
      });
      assert.throws(() => clampRegion({ left: 0, top: 0, width: 0, height: 10 }, 100, 100), /positive/i);
      assert.throws(() => clampRegion({ left: Number.NaN, top: 0, width: 10, height: 10 }, 100, 100), /finite/i);

      const vp = computeCaptureViewport({
        displayBounds: { left: 100, top: 50, width: 1920, height: 1080 },
        cropRegion: { left: 100, top: 100, width: 960, height: 540 },
        rawWidth: 1920,
        rawHeight: 1080,
        imageWidth: 480,
        imageHeight: 270,
      });
      assert.equal(vp.physicalLeft, 200);
      assert.equal(vp.physicalTop, 150);
      assert.equal(vp.scaleX, 2);
      assert.deepEqual(physicalToImagePoint({ x: 300, y: 250 }, vp), { x: 50, y: 50, inBounds: true });

      assert.equal(buildCaptureOverlaySvg({ width: 100, height: 100 }), null);
      const svg = buildCaptureOverlaySvg({ width: 400, height: 300, showGrid: true, cursor: { x: 120, y: 80 } });
      assert.ok(svg && svg.toString('utf8').includes('<circle') && svg.toString('utf8').includes('>500<'));

      // Real sharp-generated test PNGs (400x200)
      const { default: sharp } = await import('sharp');
      const frameA = await sharp({
        create: { width: 400, height: 200, channels: 3, background: { r: 20, g: 40, b: 80 } },
      })
        .png()
        .toBuffer();
      const frameB = await sharp({
        create: { width: 400, height: 200, channels: 3, background: { r: 80, g: 40, b: 20 } },
      })
        .png()
        .toBuffer();

      let currentFrame = frameA;
      let capturedViewport = null;
      const tools = createDesktopTools({
        clipboard: { read: async () => '', write: async () => {} },
        screenshot: {
          listDisplays: async () => [{ id: '0', name: 'Main', left: 0, top: 0, width: 400, height: 200, dpiScale: 1 }],
          capture: async () => currentFrame,
        },
        activeWindow: async () => ({
          supported: true,
          title: 'App',
          processName: 'app',
          bounds: { left: 50, top: 25, width: 200, height: 100 },
        }),
        getCursorPosition: async () => ({ x: 100, y: 60 }),
      });
      const sc = /** @type {any} */ (tools.find((t) => t.name === 'screen_capture'));
      const ctx = {
        ...makeDesktopCtx({ allowScreenCapture: true }),
        inputAdapter: {
          setLastCaptureViewport: (/** @type {any} */ v) => {
            capturedViewport = v;
          },
        },
      };

      // 1. First capture with drawCursor + showGrid + skipUnchanged -> returns full image & sets viewport
      const first = await sc.handler({ format: 'png', draw_cursor: true, show_grid: true, skip_unchanged: true }, ctx);
      assert.equal(first.unchanged, false);
      assert.ok(first.__imageBlock?.data);
      assert.equal(first.width, 400);
      assert.deepEqual(first.cursorImage, { x: 100, y: 60, inBounds: true });
      assert.ok(capturedViewport);

      // 2. Second identical capture with skipUnchanged -> omits __imageBlock
      const second = await sc.handler({ format: 'png', draw_cursor: true, show_grid: true, skip_unchanged: true }, ctx);
      assert.equal(second.unchanged, true);
      assert.equal(second.__imageBlock, undefined);
      assert.equal(second.bytes, 0);
      assert.equal(second.frameHash, first.frameHash);

      // 3. Frame changes -> returns new image
      currentFrame = frameB;
      const third = await sc.handler({ format: 'png', skip_unchanged: true }, ctx);
      assert.equal(third.unchanged, false);
      assert.ok(third.__imageBlock?.data);
      assert.notEqual(third.frameHash, first.frameHash);

      // 4. Explicit region crop
      const cropped = await sc.handler({ format: 'png', region: { left: 20, top: 10, width: 160, height: 80 } }, ctx);
      assert.equal(cropped.width, 160);
      assert.equal(cropped.height, 80);
      assert.equal(cropped.viewport.physicalLeft, 20);
      assert.equal(cropped.viewport.physicalTop, 10);

      // 5. activeWindowOnly crop
      const winCropped = await sc.handler({ format: 'png', active_window_only: true }, ctx);
      assert.equal(winCropped.width, 200);
      assert.equal(winCropped.height, 100);
      assert.equal(winCropped.viewport.physicalLeft, 50);
      assert.equal(winCropped.viewport.physicalTop, 25);
    });

    it('enforces strict inBounds upper bound, DPI-scales activeWindowOnly, keys cache by quality, and preserves full-screen viewport', async () => {
      // Strict upper bound: imageWidth / imageHeight must be out of bounds
      const vp = {
        physicalLeft: 0,
        physicalTop: 0,
        physicalWidth: 100,
        physicalHeight: 50,
        imageWidth: 100,
        imageHeight: 50,
        scaleX: 1,
        scaleY: 1,
      };
      assert.equal(physicalToImagePoint({ x: 99, y: 49 }, vp).inBounds, true);
      assert.equal(physicalToImagePoint({ x: 100, y: 49 }, vp).inBounds, false);
      assert.equal(physicalToImagePoint({ x: 99, y: 50 }, vp).inBounds, false);

      // HiDPI raw capture (800x400) for logical displayBounds (400x200 at offset 100,50)
      const { default: sharp } = await import('sharp');
      const hiDpiFrame = await sharp({
        create: { width: 800, height: 400, channels: 3, background: { r: 30, g: 60, b: 90 } },
      })
        .png()
        .toBuffer();

      /** @type {Array<any>} */
      const recordedViewports = [];
      const tools = createDesktopTools({
        clipboard: { read: async () => '', write: async () => {} },
        screenshot: {
          listDisplays: async () => [
            { id: '0', name: 'HiDPI', left: 100, top: 50, width: 400, height: 200, dpiScale: 2 },
          ],
          capture: async () => hiDpiFrame,
        },
        activeWindow: async () => ({
          supported: true,
          title: 'ScaledApp',
          processName: 'scaled',
          bounds: { left: 150, top: 75, width: 200, height: 100 },
        }),
      });
      const sc = /** @type {any} */ (tools.find((t) => t.name === 'screen_capture'));
      const ctx = {
        ...makeDesktopCtx({ allowScreenCapture: true }),
        inputAdapter: {
          setLastCaptureViewport: (/** @type {any} */ v) => {
            recordedViewports.push(v);
          },
        },
      };

      // Full-screen capture updates global viewport and keys cache by quality
      const q60 = await sc.handler({ format: 'jpeg', quality: 60, max_width: 800, skip_unchanged: true }, ctx);
      assert.equal(q60.unchanged, false);
      assert.equal(recordedViewports.length, 1);

      const q90 = await sc.handler({ format: 'jpeg', quality: 90, max_width: 800, skip_unchanged: true }, ctx);
      assert.equal(q90.unchanged, false);
      assert.equal(recordedViewports.length, 2);

      const q90Repeat = await sc.handler({ format: 'jpeg', quality: 90, max_width: 800, skip_unchanged: true }, ctx);
      assert.equal(q90Repeat.unchanged, true);
      assert.equal(recordedViewports.length, 3);

      // Region inspection capture returns viewport explicitly but does NOT overwrite global viewport
      const regionShot = await sc.handler(
        { format: 'png', region: { left: 40, top: 20, width: 200, height: 100 }, max_width: 800 },
        ctx
      );
      assert.equal(regionShot.width, 200);
      assert.equal(regionShot.height, 100);
      assert.ok(regionShot.viewport);
      assert.equal(recordedViewports.length, 3);

      // activeWindowOnly scales logical wb (200x100 at 150,75) by 2x to physical (400x200 at 100,50)
      // and does NOT overwrite global viewport
      const winShot = await sc.handler({ format: 'png', active_window_only: true, max_width: 800 }, ctx);
      assert.equal(winShot.width, 400);
      assert.equal(winShot.height, 200);
      assert.deepEqual(
        {
          left: winShot.viewport.physicalLeft,
          top: winShot.viewport.physicalTop,
          width: winShot.viewport.physicalWidth,
          height: winShot.viewport.physicalHeight,
        },
        { left: 150, top: 75, width: 200, height: 100 }
      );
      assert.equal(recordedViewports.length, 3);
    });

    it('propagates real clientIp, maxGrantTtlMs, priority keys, and typed-text redaction in LocalDesktopService approval requests', async () => {
      /** @type {Array<Record<string, any>>} */
      const requests = [];
      const fakeQueue = {
        requestApproval: async (/** @type {Record<string, any>} */ req) => {
          requests.push(req);
          return { approved: true };
        },
      };
      const svc = new LocalDesktopService({
        approvalQueue: /** @type {any} */ (fakeQueue),
      });
      const ctx = svc._buildToolContext({ clientIp: '10.20.30.40' });
      const requestApproval = /** @type {Function} */ (ctx.requestApproval);

      await requestApproval(
        'desktop_keyboard',
        { text: 'super-secret-password', action: 'type' },
        { maxGrantTtlMs: 15_000, grantable: false }
      );
      assert.equal(requests.length, 1);
      assert.equal(requests[0].clientIp, '10.20.30.40');
      assert.equal(requests[0].maxGrantTtlMs, 15_000);
      assert.equal(requests[0].grantable, false);
      assert.ok(requests[0].argsSummary.includes('[REDACTED_TYPED_TEXT (21 chars)]'));
      assert.ok(!requests[0].argsSummary.includes('super-secret-password'));
      assert.ok(requests[0].argsSummary.startsWith('{"action":"type"'));

      const longGoal = 'Click through settings '.repeat(12);
      await requestApproval('desktop_run_task', { goal: longGoal, maxSteps: 5, screen: '0', elevated: true });
      assert.equal(requests.length, 2);
      assert.ok(requests[1].argsSummary.length <= 200);
      assert.ok(requests[1].argsSummary.includes('"maxSteps":5'));
      assert.ok(requests[1].argsSummary.includes('"screen":"0"'));
      assert.ok(requests[1].argsSummary.includes('"elevated":true'));

      // Default clientIp falls back to '127.0.0.1' rather than 'mcp'
      const defaultCtx = svc._buildToolContext({});
      await /** @type {Function} */ (defaultCtx.requestApproval)('remote_desktop_power', { action: 'sleep' });
      assert.equal(requests[2].clientIp, '127.0.0.1');
      await svc.stop();
    });

    it('exposes persisted safety/HUD fields in desktop_app_get_state and references them in mcp-app/app.js', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const svc = new LocalDesktopService({
        hudOverlayEnabled: true,
        cornerFailsafeEnabled: false,
        escapeKillSwitchEnabled: true,
        blockAltF4: true,
        maxInputActionsPerMinute: 120,
      });
      const stateTool = svc._tools.get('desktop_app_get_state');
      assert.ok(stateTool);
      const state = /** @type {Record<string, any>} */ (await stateTool.handler({}, { isLocalhost: true }));
      assert.equal(state.hudOverlayEnabled, true);
      assert.ok(state.hudStatus && typeof state.hudStatus === 'object');
      assert.equal(state.cornerFailsafeEnabled, false);
      assert.equal(state.escapeKillSwitchEnabled, true);
      assert.equal(state.blockAltF4, true);
      assert.equal(state.maxInputActionsPerMinute, 120);
      await svc.stop();

      const appSrc = fs.readFileSync(path.resolve('src/local-desktop/mcp-app/app.js'), 'utf8');
      assert.ok(appSrc.includes('hudOverlayEnabled'));
      assert.ok(appSrc.includes('cornerFailsafeEnabled'));
      assert.ok(appSrc.includes('escapeKillSwitchEnabled'));
      assert.ok(appSrc.includes('blockAltF4'));
      assert.ok(appSrc.includes('maxInputActionsPerMinute'));
    });
  });
}

test('Phase 3: resolveDisplayTarget resolves primary, cursor, internal, external, auto, name, and negative offsets', () => {
  const displays = [
    {
      id: 'disp-0',
      name: 'Built-in Retina eDP-1',
      primary: true,
      left: 0,
      top: 0,
      width: 1440,
      height: 900,
      scaleFactor: 2,
    },
    {
      id: 'disp-1',
      name: 'Dell HDMI-1',
      primary: false,
      left: -1920,
      top: 0,
      width: 1920,
      height: 1080,
      scaleFactor: 1,
    },
  ];
  assert.equal(resolveDisplayTarget(displays, 'primary')?.displayIndex, 0);
  assert.equal(resolveDisplayTarget(displays, 'internal')?.displayIndex, 0);
  assert.equal(resolveDisplayTarget(displays, 'external')?.displayIndex, 1);
  assert.equal(resolveDisplayTarget(displays, 'cursor', { x: -500, y: 200 })?.displayIndex, 1);
  assert.equal(
    resolveDisplayTarget(
      displays,
      'auto',
      { x: 100, y: 100 },
      { activeWindowBounds: { left: -1200, top: 100, width: 600, height: 400 } }
    )?.displayIndex,
    1
  );
  assert.equal(resolveDisplayTarget(displays, 'dell')?.displayIndex, 1);
  assert.equal(resolveDisplayTarget(displays, undefined, null, { displayIndex: 1 })?.displayId, 'disp-1');
  assert.equal(resolveDisplayTarget([], 'primary'), null);
});

test('Phase 4: captureWaylandScreenshot uses grim/spectacle with 0600 temp file and unlinks in finally', async () => {
  const dir = await createTempDir('lmcp-wayland-cap-');
  let capturedPath = '';
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const res = await captureWaylandScreenshot({
    shmDir: dir,
    tmpDir: dir,
    execFn: async (file, args) => {
      if (file === 'grim') {
        capturedPath = args[0];
        await fs.promises.writeFile(capturedPath, pngMagic);
        return { stdout: '' };
      }
      throw new Error('unexpected tool');
    },
  });
  assert.equal(res.tool, 'grim');
  assert.equal(res.tempDirUsed, dir);
  assert.deepEqual(res.buffer, pngMagic);
  assert.equal(fs.existsSync(capturedPath), false, 'temp screenshot file must be unlinked in finally');
});
