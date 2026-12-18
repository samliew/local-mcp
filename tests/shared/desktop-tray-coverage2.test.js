// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopTray } from '../../src/shared/desktop-tray.js';

test('DesktopTray updateState and stop handle unstarted state cleanly', async () => {
  const tray = new DesktopTray({
    enabled: false,
    callbacks: /** @type {any} */ ({}),
  });
  tray.updateState({ paused: false, funnelActive: false, readOnlyMode: false });
  await tray.stop();
  assert.ok(tray);
});
