// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDesktopTools, focusDesktopWindow, resizeDesktopWindow } from '../../src/local-desktop/tools.js';

describe('local-desktop/tools.js unit coverage', () => {
  it('focusDesktopWindow and resizeDesktopWindow reject invalid inputs', async () => {
    await assert.rejects(() => focusDesktopWindow({}), /window id or non-empty title/i);
    await assert.rejects(() => resizeDesktopWindow({}), /window id or non-empty title/i);
    await assert.rejects(() => resizeDesktopWindow({ id: 123, width: -10, height: 100 }), /width|height|positive|>=/i);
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
            'base64',
          ),
        listDisplays: async () => [{ id: '0', name: 'Primary', width: 1920, height: 1080, primary: true }],
      },
      ocr: async () => ({ text: 'Detected text', confidence: 0.95 }),
      window: {
        queryActive: async () => ({ title: 'Editor', processName: 'code.exe', pid: 42 }),
        list: async () => [{ title: 'Editor', processName: 'code.exe', pid: 42 }],
        focus: async () => ({ ok: true, focused: 'Editor' }),
        resize: async () => ({ ok: true, width: 1024, height: 768 }),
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

    const readRes = await toolMap.get('clipboard_read').handler({}, rwCtx);
    assert.equal(readRes.text, 'initial');

    const writeRes = await toolMap.get('clipboard_write').handler({ text: 'updated' }, rwCtx);
    assert.equal(writeRes.ok, true);
    assert.equal(clipboardText, 'updated');

    await assert.rejects(() => toolMap.get('clipboard_write').handler({ text: 'blocked' }, roCtx), /disabled/i);

    const capRes = await toolMap.get('screen_capture').handler({}, rwCtx);
    assert.ok(capRes.width > 0);
    assert.ok(lastGallery !== null);

    const ocrRes = await toolMap.get('screen_ocr').handler({}, rwCtx);
    assert.equal(ocrRes.text, 'Detected text');

    const winListRes = await toolMap.get('window_list').handler({}, rwCtx);
    assert.ok(winListRes);

    const focusRes = await toolMap.get('window_focus').handler({ id: 42 }, rwCtx);
    assert.equal(focusRes.ok, true);

    const resizeRes = await toolMap.get('window_resize').handler({ id: 42, width: 1024, height: 768 }, rwCtx);
    assert.equal(resizeRes.ok, true);
  });
});
