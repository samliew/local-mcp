// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DesktopInputAdapter, MAX_SCROLL_NOTCHES } from '../../src/local-desktop/input-adapter.js';
import { createDarwinInputBackend } from '../../src/local-desktop/input-darwin.js';
import { createDesktopInputTools } from '../../src/local-desktop/input-tools.js';
import { createWin32InputBackend } from '../../src/local-desktop/input-win32.js';
import { createX11InputBackend } from '../../src/local-desktop/input-x11.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { createDesktopTools } from '../../src/local-desktop/tools.js';
import { queryOsUiTree } from '../../src/local-desktop/ui-tree.js';

describe('local-desktop wave4 completeness', () => {
  it('supports deltaX horizontal scroll in DesktopInputAdapter and clamps bounds', async () => {
    /** @type {any[]} */
    const calls = [];
    const adapter = new DesktopInputAdapter({
      backend: {
        name: 'mock',
        async mouseMove(x, y) {
          calls.push(['move', x, y]);
        },
        async mouseButton() {},
        mouseScroll: /** @type {any} */ (
          async (/** @type {number} */ deltaY, /** @type {number | undefined} */ deltaX) => {
            calls.push(['scroll', deltaY, deltaX]);
          }
        ),
        async keyboardKey() {},
        async keyboardType() {},
        async getCursorPosition() {
          return { x: 100, y: 100, virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 } };
        },
      },
    });

    const res = /** @type {any} */ (await adapter.mouse({ action: 'scroll', deltaY: 2, deltaX: 999 }));
    assert.equal(res.ok, true);
    assert.equal(res.deltaY, 2);
    assert.equal(res.deltaX, MAX_SCROLL_NOTCHES);
    assert.deepEqual(calls, [['scroll', 2, MAX_SCROLL_NOTCHES]]);

    calls.length = 0;
    const vertOnly = /** @type {any} */ (await adapter.mouse({ action: 'scroll', deltaY: -3 }));
    assert.equal(vertOnly.deltaY, -3);
    assert.equal('deltaX' in vertOnly, false);
    assert.deepEqual(calls, [['scroll', -3, undefined]]);
  });

  it('dispatches deltaX in X11, Win32, and Darwin input backends', async () => {
    /** @type {Array<[number, boolean]>} */
    const x11Btns = [];
    const x11 = createX11InputBackend({
      bindings: /** @type {any} */ ({
        fakeButton: (/** @type {number} */ b, /** @type {boolean} */ p) => x11Btns.push([b, p]),
        flush: () => {},
      }),
    });
    await x11.mouseScroll(0, 2);
    assert.deepEqual(x11Btns, [
      [7, true],
      [7, false],
      [7, true],
      [7, false],
    ]);
    x11Btns.length = 0;
    await x11.mouseScroll(0, -1);
    assert.deepEqual(x11Btns, [
      [6, true],
      [6, false],
    ]);

    /** @type {any[]} */
    const winEvents = [];
    const win32 = createWin32InputBackend({
      bindings: /** @type {any} */ ({
        sendInput: (/** @type {any[]} */ evs) => {
          winEvents.push(...evs);
          return evs.length;
        },
      }),
    });
    await win32.mouseScroll(1, -2);
    assert.equal(winEvents.length, 2);
    assert.equal(winEvents[0].mi.dwFlags, 0x0800);
    assert.equal(winEvents[1].mi.dwFlags, 0x1000);
    assert.equal(winEvents[1].mi.mouseData, -240 >>> 0);

    /** @type {Array<[number, number | undefined]>} */
    const darwinScrolls = [];
    const darwin = createDarwinInputBackend({
      bindings: /** @type {any} */ ({
        isAccessibilityTrusted: () => true,
        postScroll: (/** @type {number} */ dy, /** @type {number | undefined} */ dx) => darwinScrolls.push([dy, dx]),
      }),
    });
    await darwin.mouseScroll(3, -4);
    assert.deepEqual(darwinScrolls, [[3, -4]]);
  });

  it('validates deltaX on desktop_mouse and desktop_batch zod schemas', () => {
    const tools = createDesktopInputTools({
      getAdapter: () => /** @type {any} */ ({}),
    });
    const mouse = tools.find((t) => t.name === 'desktop_mouse');
    assert.ok(mouse?.zodSchema);
    const ok = /** @type {any} */ (mouse.zodSchema.parse({ action: 'scroll', delta_y: 0, delta_x: -4 }));
    assert.equal(ok.delta_x, -4);

    const batch = tools.find((t) => t.name === 'desktop_input_batch');
    assert.ok(batch?.zodSchema);
    const okBatch = /** @type {any} */ (
      batch.zodSchema.parse({ steps: [{ kind: 'mouse', action: 'scroll', deltaX: 5 }] })
    );
    assert.equal(okBatch.steps[0].deltaX, 5);
  });

  it('supports screen_capture webp, desktop_snapshot __imageBlock, screen_ocr boxes/redact opt-out, clipboard_read redact opt-out, window state ops, and allowWindowControl', async () => {
    /** @type {Array<{ id?: string, title?: string, state: string }>} */
    const stateCalls = [];
    const tools = createDesktopTools({
      clipboard: {
        read: async () => 'token=sk-1234567890abcdef1234567890',
        write: async () => {},
      },
      screenshot: {
        capture: async () => Buffer.from('fake-png'),
        listDisplays: async () => [{ id: '0', width: 100, height: 100 }],
      },
      ocr: async (_buf, language = 'eng', opts) => ({
        text: 'API_KEY=sk-1234567890abcdef1234567890',
        confidence: 95,
        language,
        ...(opts?.includeBoxes
          ? { boxes: [{ text: 'API_KEY=sk-1234567890abcdef1234567890', confidence: 95, x0: 1, y0: 2, x1: 30, y1: 12 }] }
          : {}),
      }),
      window: {
        setState: async (target) => {
          stateCalls.push(target);
          return { ok: true, state: target.state };
        },
      },
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.equal(byName.get('screen_capture')?.zodSchema?.safeParse({ format: 'webp' }).success, true);

    const ctx = {
      approvalRequired: true,
      getDesktopSecurity: () => ({
        readOnly: false,
        allowScreenCapture: true,
        allowClipboardWrite: false,
        allowDesktopInput: true,
        allowWindowControl: true,
        allowElevated: false,
      }),
      requestApproval: async () => ({ approved: true }),
    };

    const snap = /** @type {any} */ (
      await byName.get('desktop_snapshot')?.handler({ include_screenshot: true, format: 'webp' }, ctx)
    );
    assert.ok(snap.__imageBlock?.data);
    assert.equal(snap.__imageBlock.mimeType, 'image/webp');
    assert.equal('dataBase64' in snap.screenshot, false);

    // Default redaction on clipboard_read & screen_ocr; redact: false requires approval
    const clipTool = /** @type {import('../../src/shared/mcp-service-base.js').McpToolEntry} */ (
      byName.get('clipboard_read')
    );
    const clipRedacted = /** @type {any} */ (await clipTool.handler({}, ctx));
    assert.equal(clipRedacted.redacted, true);
    assert.doesNotMatch(clipRedacted.text, /sk-1234567890/);
    await assert.rejects(
      () => clipTool.handler({ redact: false }, { ...ctx, requestApproval: undefined }),
      /requires operator approval/i
    );
    const clipRaw = /** @type {any} */ (await clipTool.handler({ redact: false }, ctx));
    assert.equal(clipRaw.redacted, false);
    assert.match(clipRaw.text, /sk-1234567890/);

    const ocrRes = /** @type {any} */ (
      await byName.get('screen_ocr')?.handler({ include_boxes: true, redact: true }, ctx)
    );
    assert.equal(ocrRes.redacted, true);
    assert.equal(ocrRes.boxes.length, 1);
    assert.doesNotMatch(ocrRes.boxes[0].text, /sk-1234567890/);

    // window_batch_manage minimize / maximize / restore
    const batchRes = /** @type {any} */ (
      await byName.get('window_batch_manage')?.handler(
        {
          operations: [
            { action: 'minimize', id: '1' },
            { action: 'maximize', title: 'Docs' },
            { action: 'restore', id: '1' },
          ],
        },
        ctx
      )
    );
    assert.equal(batchRes.succeeded, 3);
    assert.deepEqual(
      stateCalls.map((c) => c.state),
      ['minimize', 'maximize', 'restore']
    );

    // LocalDesktopService explicit allowWindowControl option
    const svc = new LocalDesktopService({ allowDesktopInput: false, allowWindowControl: true });
    assert.equal(svc.allowWindowControl, true);
    await svc.stop();

    // ui-tree windowTitle filtering on Linux / macOS
    const tree = await queryOsUiTree({
      platform: 'linux',
      windowTitle: 'Target',
      useCache: false,
      execFn: async () => ({
        stdout: JSON.stringify({
          supported: true,
          nodes: [
            { role: 'frame', name: 'Other Window' },
            { role: 'frame', name: 'My Target Window' },
          ],
        }),
      }),
    });
    assert.equal(tree.supported, true);
    assert.deepEqual(
      tree.nodes.map((/** @type {any} */ n) => n.name),
      ['My Target Window']
    );
  });
});
