// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDesktopTools, terminateOcrWorkers } from '../../src/local-desktop/tools.js';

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
      { maxChars: 120 },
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
      { includeClipboard: true, includeWindows: true, includeDisplays: true },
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
});
