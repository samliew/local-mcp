// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { DesktopHudController } from '../../src/local-desktop/hud-overlay.js';
import {
  createDesktopTools,
  focusDesktopWindow,
  resizeDesktopWindow,
  terminateOcrWorkers,
} from '../../src/local-desktop/tools.js';
import {
  findMatchingUiNodes,
  invalidateUiTreeCache,
  isSensitiveUiNode,
  queryOsUiTree,
  sanitizeUiTree,
} from '../../src/local-desktop/ui-tree.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Helper to invoke a tool definition directly by name.
 *
 * @param {import('../../src/shared/mcp-service-base.js').McpToolEntry[]} tools
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {Record<string, unknown>} [extraCtx]
 * @returns {Promise<any>}
 */
async function invokeTool(tools, name, args = {}, extraCtx = {}) {
  const entry = tools.find((t) => t.name === name);
  assert.ok(entry, `Tool "${name}" not found`);
  const parsed = args;
  const ctx = {
    scopes: ['desktop:read', 'desktop:write', 'desktop:input'],
    globalReadOnly: false,
    approvalQueue: null,
    getDesktopSecurity: () => ({
      allowScreenCapture: true,
      allowClipboardRead: true,
      allowClipboardWrite: true,
      allowWindowControl: true,
      allowInput: true,
    }),
    isReadOnly: () => Boolean(extraCtx.globalReadOnly),
    ...extraCtx,
  };
  return entry.handler(/** @type {any} */ (parsed), /** @type {any} */ (ctx));
}

/**
 * Creates a fake worker EventEmitter matching `worker_threads.Worker` surface.
 */
function createFakeWorker() {
  const emitter = new EventEmitter();
  /** @type {unknown[]} */
  const posted = [];
  let terminated = 0;
  return {
    emitter,
    posted,
    get terminated() {
      return terminated;
    },
    on: emitter.on.bind(emitter),
    postMessage: (/** @type {unknown} */ msg) => {
      posted.push(msg);
    },
    terminate: async () => {
      terminated += 1;
      emitter.emit('exit', 0);
      return 0;
    },
  };
}

describe('hud-overlay deep coverage', () => {
  it('handles disabled, non-win32, bounds resolution, and error fallbacks', () => {
    const macHud = new DesktopHudController({ enabled: true, platform: 'darwin' });
    assert.equal(macHud.supported, false);
    assert.equal(macHud.start(), false);
    macHud.notifyActivity({ action: 'click' });
    assert.ok(macHud.getStatus().lastActivityAt !== null);

    const disabledHud = new DesktopHudController({ enabled: false, platform: 'win32' });
    assert.equal(disabledHud.enabled, false);
    assert.equal(disabledHud.start(), false);

    // Bounds provider & inputAdapter throwing falls back cleanly to configured bounds or zeros
    /** @type {Array<Record<string, unknown> | undefined>} */
    const seenWorkerData = [];
    const hud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      bounds: { left: 10, top: 20, width: 800, height: 600 },
      getBounds: () => {
        throw new Error('provider boom');
      },
      inputAdapter: {
        getVirtualBounds: () => {
          throw new Error('adapter boom');
        },
      },
      workerFactory: (_url, opts) => {
        seenWorkerData.push(opts.workerData);
        return createFakeWorker();
      },
    });
    assert.equal(hud.start({ width: -5, height: 0 }), true);
    assert.deepEqual(seenWorkerData[0], { left: 10, top: 20, width: 800, height: 600 });

    hud.setBounds(null);
    hud.setBoundsProvider(() => ({ left: 1, top: 2, width: 320, height: 240 }));
    hud.stop();
    assert.equal(hud.start(), true);
    assert.deepEqual(seenWorkerData[1], { left: 1, top: 2, width: 320, height: 240 });

    hud.setBoundsProvider(null);
    hud.stop();
    assert.equal(hud.start(), true);
    assert.deepEqual(seenWorkerData[2], { left: 0, top: 0, width: 0, height: 0 });
    hud.stop();
  });

  it('handles worker factory throw, message events (escaped/error/stopped), worker error, and exit', async () => {
    const throwingHud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      workerFactory: () => {
        throw new Error('spawn failed');
      },
    });
    assert.equal(throwingHud.start(), false);
    assert.match(throwingHud.getStatus().error || '', /spawn failed/);

    let currentWorker = createFakeWorker();
    const hud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      idleHideMs: 600,
      onEscape: () => {
        throw new Error('escape listener boom');
      },
      workerFactory: () => currentWorker,
    });

    assert.equal(hud.start(), true);
    // Repeated start reuses active worker
    assert.equal(hud.start(), true);
    // Non-object message ignored
    currentWorker.emitter.emit('message', null);
    // Error message clears worker and records error
    currentWorker.emitter.emit('message', { type: 'error', message: 'win32 failed' });
    assert.equal(hud.getStatus().active, false);
    assert.equal(hud.getStatus().error, 'win32 failed');

    // Worker 'error' event
    currentWorker = createFakeWorker();
    assert.equal(hud.start(), true);
    currentWorker.emitter.emit('error', new Error('worker crash'));
    assert.equal(hud.getStatus().error, 'worker crash');

    // Worker 'stopped' message
    currentWorker = createFakeWorker();
    assert.equal(hud.start(), true);
    currentWorker.emitter.emit('message', { type: 'stopped' });
    assert.equal(hud.getStatus().active, false);

    // Worker 'exit' event
    currentWorker = createFakeWorker();
    assert.equal(hud.start(), true);
    currentWorker.emitter.emit('exit', 1);
    assert.equal(hud.getStatus().active, false);

    // Escaped message triggers onEscape safely and blocks restart until resetEscape
    currentWorker = createFakeWorker();
    assert.equal(hud.start(), true);
    currentWorker.emitter.emit('message', { type: 'escaped' });
    assert.equal(hud.isEscaped(), true);
    assert.equal(hud.start(), false);
    hud.notifyActivity({ action: 'move' });
    hud.resetEscape();
    assert.equal(hud.isEscaped(), false);

    // notifyActivity auto-starts when stopped, and setEnabled(false) stops cleanly
    currentWorker = createFakeWorker();
    hud.notifyActivity({ bounds: { left: 0, top: 0, width: 100, height: 100 } });
    assert.equal(hud.getStatus().active, true);
    currentWorker.emitter.emit('message', { type: 'stopped' });
    hud.setEnabled(false);
    assert.equal(hud.enabled, false);
    assert.equal(hud.getStatus().active, false);
  });

  it('handles stop() postMessage throwing and falls back to terminate', () => {
    const fake = createFakeWorker();
    fake.postMessage = () => {
      throw new Error('channel closed');
    };
    const hud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      workerFactory: () => fake,
    });
    assert.equal(hud.start(), true);
    hud.stop();
    assert.equal(fake.terminated, 1);
  });
});

describe('ui-tree deep coverage', () => {
  it('sanitizes trees, masks sensitive nodes, enforces depth/node limits, and matches nodes', () => {
    invalidateUiTreeCache();
    assert.equal(isSensitiveUiNode({ isPassword: true }), true);
    assert.equal(isSensitiveUiNode({ role: 'SecureTextField' }), true);
    assert.equal(isSensitiveUiNode({ role: 'button', name: 'OK' }), false);

    const tree = sanitizeUiTree(
      [
        {
          role: 'window',
          name: 'Main',
          children: [
            { role: 'password', name: 'PW', value: 'hunter2', bounds: { x: 1, y: 2, width: 100, height: 20 } },
            { role: 'button', name: 'Submit', value: 'go', bounds: { x: 10, y: 20, width: 80, height: 40 } },
            { role: 'label', name: 'HiddenZero', bounds: { x: 0, y: 0, width: 0, height: 0 } },
          ],
        },
      ],
      { maxDepth: 2, maxNodes: 3, includeBounds: true }
    );
    assert.equal(tree.nodeCount, 3);
    assert.equal(tree.truncated, true);
    assert.equal(tree.nodes[0].children?.[0].value, '[REDACTED]');

    // Depth truncation
    const depthTrunc = sanitizeUiTree([{ role: 'a', name: 'root', children: [{ role: 'b', name: 'child' }] }], {
      maxDepth: 1,
      includeBounds: false,
    });
    assert.equal(depthTrunc.truncated, true);
    assert.equal(depthTrunc.nodes[0].bounds, undefined);

    // Matching
    assert.deepEqual(findMatchingUiNodes(tree.nodes, '   '), []);
    const containsHits = findMatchingUiNodes(tree.nodes, 'sub', 'contains');
    assert.equal(containsHits.length, 1);
    assert.equal(containsHits[0].x, 50);
    assert.equal(containsHits[0].y, 40);
    assert.equal(findMatchingUiNodes(tree.nodes, 'sub', 'exact').length, 0);
    assert.equal(findMatchingUiNodes(tree.nodes, 'submit', 'exact').length, 1);
  });

  it('queries OS UI tree across win32, darwin, linux, caching, and error paths', async () => {
    invalidateUiTreeCache();

    // win32 success
    const winRes = await queryOsUiTree({
      platform: 'win32',
      execFn: async () => ({
        stdout: JSON.stringify({ role: 'Window', name: 'Editor', bounds: { x: 0, y: 0, width: 800, height: 600 } }),
      }),
    });
    assert.equal(winRes.supported, true);
    assert.equal(winRes.backend, 'win32-uia');

    // darwin success
    const macRes = await queryOsUiTree({
      platform: 'darwin',
      execFn: async () => ({ stdout: JSON.stringify([{ role: 'AXWindow', name: 'Finder' }]) }),
    });
    assert.equal(macRes.supported, true);
    assert.equal(macRes.backend, 'darwin-ax');

    // linux success & unsupported
    const linOk = await queryOsUiTree({
      platform: 'linux',
      execFn: async () => ({ stdout: JSON.stringify({ supported: true, nodes: [{ role: 'frame', name: 'App' }] }) }),
    });
    assert.equal(linOk.supported, true);
    assert.equal(linOk.backend, 'linux-atspi');

    const linOff = await queryOsUiTree({
      platform: 'linux',
      execFn: async () => ({ stdout: JSON.stringify({ supported: false, reason: 'no display' }) }),
    });
    assert.equal(linOff.supported, false);

    // exec error degrades gracefully
    const errRes = await queryOsUiTree({
      platform: 'linux',
      execFn: async () => {
        throw new Error('python missing');
      },
    });
    assert.equal(errRes.supported, false);
    assert.match(errRes.reason || '', /python missing/);

    // cache hit branch
    let calls = 0;
    const execCached = async () => {
      calls += 1;
      return { stdout: JSON.stringify([{ role: 'AXWindow', name: 'Cached' }]) };
    };
    const c1 = await queryOsUiTree({ platform: 'darwin', useCache: true, execFn: execCached });
    const c2 = await queryOsUiTree({ platform: 'darwin', useCache: true, execFn: execCached });
    assert.equal(c1.supported, true);
    assert.equal(c2.supported, true);
    assert.equal(calls, 1);
    invalidateUiTreeCache();
  });
});

describe('local-desktop tools deep coverage', () => {
  it('validates window focus/resize guards and terminates empty OCR pool safely', async () => {
    await terminateOcrWorkers();
    await assert.rejects(() => focusDesktopWindow({}), /window id or non-empty title/);
    await assert.rejects(
      () => resizeDesktopWindow({ x: 0, y: 0, width: 100, height: 100 }),
      /window id or non-empty title/
    );
    await assert.rejects(
      () => resizeDesktopWindow({ title: 'Test', x: 0, y: 0, width: -10, height: 100 }),
      /positive numbers/
    );
    if (process.platform === 'linux') {
      await assert.rejects(() => focusDesktopWindow({ id: '-bad' }), /Invalid wmctrl/);
      await assert.rejects(() => focusDesktopWindow({ title: '-bad' }), /Invalid wmctrl/);
      await assert.rejects(
        () => resizeDesktopWindow({ id: '-bad', x: 0, y: 0, width: 100, height: 100 }),
        /Invalid wmctrl/
      );
      await assert.rejects(
        () => resizeDesktopWindow({ title: '-bad', x: 0, y: 0, width: 100, height: 100 }),
        /Invalid wmctrl/
      );
    }
  });

  it('exercises screen capture (webp, region, ocr, display), window, and clipboard tool branches', async (t) => {
    await createTempDir('lmcp-desktop-deep-', t);
    const pngBuf = await sharp({
      create: { width: 320, height: 240, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } },
    })
      .png()
      .toBuffer();

    let clipText = 'initial clipboard';
    const tools = createDesktopTools({
      clipboard: {
        read: async () => clipText,
        write: async (txt) => {
          clipText = txt;
        },
      },
      screenshot: {
        capture: async () => pngBuf,
        listDisplays: async () => [
          { id: '0', name: 'Primary', width: 320, height: 240, left: 0, top: 0, scaleFactor: 1 },
        ],
      },
      activeWindow: async () => ({
        supported: true,
        title: 'Code',
        processName: 'code',
        bounds: { left: 0, top: 0, width: 200, height: 150 },
      }),
      getCursorPosition: async () => ({ x: 50, y: 60 }),
      ocr: async () => ({ text: 'Hello OCR', confidence: 98, language: 'eng' }),
      window: {
        list: async () => ({ supported: true, windows: [{ id: '1', title: 'Code', processName: 'code' }] }),
        focus: async (target) => ({ focused: true, title: target.title }),
        resize: async () => ({ resized: true }),
      },
    });

    const captureRes = await invokeTool(tools, 'screen_capture', {
      format: 'webp',
      region: { left: 10, top: 10, width: 100, height: 80 },
      maxWidth: 160,
      quality: 75,
      annotateGrid: true,
      annotateCursor: true,
      includeOcr: true,
      saveToTemp: false,
    });
    assert.ok(!captureRes.isError);

    const ocrRes = await invokeTool(tools, 'screen_ocr', {
      region: { left: 0, top: 0, width: 120, height: 80 },
      language: 'eng',
    });
    assert.ok(!ocrRes.isError);

    const displaysRes = await invokeTool(tools, 'screen_displays', {});
    assert.ok(!displaysRes.isError);

    const activeWin = await invokeTool(tools, 'active_window', {});
    assert.ok(!activeWin.isError);

    const listWin = await invokeTool(tools, 'window_list', {});
    assert.ok(!listWin.isError);

    const focusWin = await invokeTool(tools, 'window_focus', { title: 'Code' }, { approvalRequired: false });
    assert.ok(!focusWin.isError);

    const resizeWin = await invokeTool(
      tools,
      'window_resize',
      {
        title: 'Code',
        x: 0,
        y: 0,
        width: 200,
        height: 150,
      },
      { approvalRequired: false }
    );
    assert.ok(!resizeWin.isError);

    const clipRead = await invokeTool(tools, 'clipboard_read', {});
    assert.ok(!clipRead.isError);

    const clipWrite = await invokeTool(tools, 'clipboard_write', { text: 'updated' }, { approvalRequired: false });
    assert.ok(!clipWrite.isError);
    assert.equal(clipText, 'updated');

    // Approval required guard
    await assert.rejects(
      () => invokeTool(tools, 'window_focus', { title: 'Code' }, { approvalRequired: true }),
      /approval/i
    );

    // Disabled guards
    await assert.rejects(
      () =>
        invokeTool(
          tools,
          'clipboard_write',
          { text: 'blocked' },
          {
            getDesktopSecurity: () => ({ allowClipboardWrite: false }),
          }
        ),
      /disabled/i
    );
    await assert.rejects(
      () =>
        invokeTool(
          tools,
          'screen_capture',
          {},
          {
            getDesktopSecurity: () => ({ allowScreenCapture: false }),
          }
        ),
      /disabled/i
    );
  });
});
