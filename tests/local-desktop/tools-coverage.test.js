// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDesktopTools,
  focusDesktopWindow,
  listDesktopWindows,
  queryActiveWindow,
  resizeDesktopWindow,
} from '../../src/local-desktop/tools.js';

describe('local-desktop/tools.js unit coverage', () => {
  it('focusDesktopWindow and resizeDesktopWindow reject invalid inputs', async () => {
    await assert.rejects(() => focusDesktopWindow({}), /window id or non-empty title/i);
    await assert.rejects(() => resizeDesktopWindow(/** @type {any} */ ({})), /window id or non-empty title/i);
    await assert.rejects(
      () => resizeDesktopWindow({ id: '123', x: 0, y: 0, width: -10, height: 100 }),
      /width|height|positive|>=/i
    );
  });

  it('createDesktopTools covers clipboard, screen, ocr, window, and Read-Only guards', async () => {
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

    const readRes = /** @type {any} */ (await getTool('clipboard_read').handler({}, rwCtx));
    assert.equal(readRes.text, 'initial');

    const writeRes = /** @type {any} */ (await getTool('clipboard_write').handler({ text: 'updated' }, rwCtx));
    assert.equal(writeRes.ok, true);
    assert.equal(clipboardText, 'updated');

    await assert.rejects(() => getTool('clipboard_write').handler({ text: 'blocked' }, roCtx), /disabled/i);

    const capRes = /** @type {any} */ (await getTool('screen_capture').handler({}, rwCtx));
    assert.ok(capRes.width > 0);
    assert.ok(lastGallery !== null);

    const ocrRes = /** @type {any} */ (await getTool('screen_ocr').handler({}, rwCtx));
    assert.equal(ocrRes.text, 'Detected text');

    const winListRes = /** @type {any} */ (await getTool('window_list').handler({}, rwCtx));
    assert.ok(winListRes);

    const focusRes = /** @type {any} */ (await getTool('window_focus').handler({ id: '42' }, rwCtx));
    assert.equal(focusRes.focused, true);

    const resizeRes = /** @type {any} */ (
      await getTool('window_resize').handler({ id: '42', x: 0, y: 0, width: 1024, height: 768 }, rwCtx)
    );
    assert.equal(resizeRes.resized, true);
  });

  it('queryActiveWindow, listDesktopWindows, focusDesktopWindow, and resizeDesktopWindow exercise platform paths', async () => {
    const active = await queryActiveWindow();
    assert.ok(active && typeof active === 'object');

    const listed = await listDesktopWindows();
    assert.ok(listed && typeof listed.supported === 'boolean');
    assert.ok(Array.isArray(listed.windows));

    await assert.rejects(() => focusDesktopWindow({ title: 'NonExistentWindow12345_LMCP' }));

    await assert.rejects(() =>
      resizeDesktopWindow({
        title: 'NonExistentWindow12345_LMCP',
        x: 0,
        y: 0,
        width: 800,
        height: 600,
      }),
    );
  });
});
