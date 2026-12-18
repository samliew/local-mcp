// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DesktopTray, buildIcoBase64, detectWindowsDarkTheme } from '../../src/shared/desktop-tray.js';

test('detectWindowsDarkTheme: resolves to a boolean', async () => {
  const result = await detectWindowsDarkTheme();
  assert.equal(typeof result, 'boolean');
});

test('buildIcoBase64: generates valid ICO headers for all icon kinds', () => {
  for (const kind of ['browser', 'folder', 'terminal', 'desktop', 'download']) {
    const b64 = buildIcoBase64(true, /** @type {any} */ (kind));
    const buf = Buffer.from(b64, 'base64');
    assert.equal(buf.readUInt16LE(0), 0); // reserved
    assert.equal(buf.readUInt16LE(2), 1); // ICO type
    assert.equal(buf.readUInt16LE(4), 1); // 1 image
  }
});

test('DesktopTray: updateState and stop are safe before start', async () => {
  const tray = new DesktopTray({
    enabled: true,
    callbacks: {
      onOpenDashboard: () => {},
      onTogglePause: () => {},
      onToggleReadOnly: () => {},
      onToggleFunnel: () => {},
      onQuit: () => {},
    },
  });
  tray.updateState({ paused: true, readOnlyMode: true, funnelActive: false });
  await tray.stop();
});
