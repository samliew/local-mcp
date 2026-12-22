// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildIcoBase64, DesktopTray, detectWindowsDarkTheme } from '../../src/shared/desktop-tray.js';

describe('DesktopTray branch and function coverage', () => {
  it('builds valid Windows ICO buffers for light/dark themes and browser/folder icons', () => {
    for (const light of [true, false]) {
      for (const kind of ['browser', 'folder']) {
        const b64 = buildIcoBase64(light, kind);
        const buf = Buffer.from(b64, 'base64');
        assert.equal(buf.readUInt16LE(0), 0);
        assert.equal(buf.readUInt16LE(2), 1);
        assert.equal(buf.readUInt16LE(4), 1);
        assert.equal(buf.readUInt8(6), 16);
        assert.equal(buf.readUInt8(7), 16);
      }
    }
  });

  it('detects Windows dark theme safely on any platform', async () => {
    const isDark = await detectWindowsDarkTheme();
    assert.equal(typeof isDark, 'boolean');
  });

  it('handles disabled start, live updateState transitions, and stop with a mocked tray handle', async () => {
    const noop = () => {};
    const tray = new DesktopTray({
      enabled: false,
      serviceId: 'folder',
      serviceName: 'Local Folder',
      callbacks: {
        onOpenDashboard: noop,
        onTogglePause: noop,
        onToggleReadOnly: noop,
        onToggleFunnel: noop,
        onQuit: noop,
      },
    });

    // Disabled start is a no-op
    await tray.start({ paused: false, readOnlyMode: false, funnelActive: false });
    assert.equal(tray._tray, null);

    // updateState without active tray still updates labels
    tray.updateState({ paused: true, readOnlyMode: true, serviceReadOnly: true, funnelActive: true });
    assert.ok(tray._statusItem.title.includes('STOPPED'));
    assert.ok(tray._statusItem.title.includes('Tunnel ON'));
    assert.equal(tray._pauseItem.title, 'Global: Resume Proxy');
    assert.equal(tray._serviceReadOnlyItem.enabled, false);

    tray.updateState({ paused: false, readOnlyMode: false, serviceState: 'not_installed', funnelActive: false });
    assert.ok(tray._statusItem.title.includes('NOT INSTALLED'));
    assert.ok(tray._statusItem.title.includes('Local Only'));

    tray.updateState({ paused: false, readOnlyMode: false, serviceReadOnly: true, funnelActive: false });
    assert.ok(tray._statusItem.title.includes('READ-ONLY'));

    // Attach mocked tray handle to cover updateState sendAction & stop kill
    /** @type {any[]} */
    const sent = [];
    let killed = false;
    tray._tray = /** @type {any} */ ({
      sendAction: async (/** @type {any} */ action) => {
        sent.push(action);
      },
      kill: async () => {
        killed = true;
      },
    });

    tray.updateState({ paused: false, readOnlyMode: false, serviceReadOnly: false, funnelActive: true });
    assert.ok(tray._statusItem.title.includes('ACTIVE'));
    assert.equal(sent.length, 5);

    await tray.stop();
    assert.equal(killed, true);
    assert.equal(tray._tray, null);

    // Second stop when already null is a safe no-op
    await tray.stop();
  });
});
