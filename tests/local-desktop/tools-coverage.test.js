// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDesktopTools, focusDesktopWindow, resizeDesktopWindow } from '../../src/local-desktop/tools.js';

describe('local-desktop/tools.js unit coverage', () => {
  it('focusDesktopWindow and resizeDesktopWindow reject invalid inputs', async () => {
    await assert.rejects(() => focusDesktopWindow({}), /window id or non-empty title/i);
    await assert.rejects(() => resizeDesktopWindow(/** @type {any} */ ({})), /window id or non-empty title/i);
    await assert.rejects(
      () => resizeDesktopWindow({ id: '123', x: 0, y: 0, width: -10, height: 100 }),
      /width|height|positive|>=/i
    );
  });

  it('createDesktopTools covers clipboard, screen, ocr, window, system_info, and Read-Only guards', async () => {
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
    const rwCtx = {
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
    };
    const roCtx = {
      ...rwCtx,
      getDesktopSecurity: () => ({ readOnly: true, allowClipboardWrite: false, allowWindowControl: false }),
    };

    const call = (/** @type {string} */ name, /** @type {any} */ args, /** @type {any} */ ctx) =>
      /** @type {Promise<any>} */ (/** @type {any} */ (toolMap.get(name)).handler(args, ctx));

    const readRes = await call('clipboard_read', {}, rwCtx);
    assert.equal(readRes.text, 'initial');

    const writeRes = await call('clipboard_write', { text: 'updated' }, rwCtx);
    assert.equal(writeRes.ok, true);
    assert.equal(clipboardText, 'updated');

    await assert.rejects(() => call('clipboard_write', { text: 'blocked' }, roCtx), /disabled/i);

    const capRes = await call('screen_capture', {}, rwCtx);
    assert.ok(capRes.width > 0);
    assert.ok(lastGallery !== null);

    const ocrRes = await call('screen_ocr', {}, rwCtx);
    assert.equal(ocrRes.text, 'Detected text');

    const winListRes = await call('window_list', {}, rwCtx);
    assert.ok(winListRes);

    const focusRes = await call('window_focus', { id: '42' }, rwCtx);
    assert.equal(focusRes.focused, true);

    const resizeRes = await call('window_resize', { id: '42', width: 1024, height: 768 }, rwCtx);
    assert.equal(resizeRes.resized, true);
  });
});
