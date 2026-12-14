// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { LocalDesktopService } from '../../src/local-desktop/service.js';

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

  const cap = await client.callTool({ name: 'screen_capture', arguments: { maxWidth: 800, format: 'jpeg' } });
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
  assert.match(html, /1\. Configure Capture &amp; Read-Only Guardrails/);
  assert.match(html, /2\. Tune Screenshot Profile &amp; Task Agent/);
  assert.match(html, /3\. Connect MCP Client/);
  assert.match(html, /href="\/#sec-shared-connector"/);
  assert.match(html, /href="#sec-desktop-agent"/);
  assert.match(html, /fetch\('\/api\/settings'/);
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
  assert.match(html, /class="pill disabled"/);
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
        { instruction: 'Convert CSV to JSON', writeBack: true },
        { scopes: ['desktop:read'] }
      ),
    /Insufficient scope/
  );

  const clipRes = /** @type {any} */ (
    await svc.callTool(
      'clipboard_transform',
      { instruction: 'Convert CSV to JSON', writeBack: true },
      { scopes: ['desktop:read', 'desktop:write'] }
    )
  );
  assert.equal(clipRes.wroteBack, true);
  assert.equal(clipText, '[{"a":1,"b":2}]');

  svc.readOnly = true;
  await assert.rejects(
    () =>
      svc.callTool('clipboard_transform', { instruction: 'Convert', writeBack: true }, { scopes: ['desktop:read'] }),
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
  await svc.callTool('screen_capture', { maxWidth: 320, format: 'jpeg' }, { scopes: ['desktop:read'] });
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
