// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildIcoBase64, DesktopTray, detectWindowsDarkTheme } from '../../src/shared/desktop-tray.js';

describe('DesktopTray', () => {
  it('builds a valid 16x16 32-bit BGRA ICO with light pixels for dark theme and dark pixels for light theme', () => {
    const darkThemeIco = Buffer.from(buildIcoBase64(true), 'base64');
    const lightThemeIco = Buffer.from(buildIcoBase64(false), 'base64');

    // 22-byte ICONDIR+ENTRY + 40-byte BITMAPINFOHEADER + 1024-byte XOR + 64-byte AND = 1150 bytes
    assert.equal(darkThemeIco.length, 1150);
    assert.equal(lightThemeIco.length, 1150);

    // ICONDIR type=1, count=1, width=16, height=16, bpp=32
    assert.equal(darkThemeIco.readUInt16LE(2), 1);
    assert.equal(darkThemeIco.readUInt16LE(4), 1);
    assert.equal(darkThemeIco.readUInt8(6), 16);
    assert.equal(darkThemeIco.readUInt8(7), 16);
    assert.equal(darkThemeIco.readUInt16LE(12), 32);

    // Outer pixel (0, 0) is transparent
    assert.equal(darkThemeIco[62 + 3], 0);
    // Border pixel (x=2, y=2) is opaque white for dark theme, opaque dark slate for light theme
    const borderOffset = 62 + (2 * 16 + 2) * 4;
    assert.equal(darkThemeIco[borderOffset], 255);
    assert.equal(darkThemeIco[borderOffset + 1], 255);
    assert.equal(darkThemeIco[borderOffset + 2], 255);
    assert.equal(darkThemeIco[borderOffset + 3], 255);

    assert.equal(lightThemeIco[borderOffset], 59);
    assert.equal(lightThemeIco[borderOffset + 1], 41);
    assert.equal(lightThemeIco[borderOffset + 2], 30);
    assert.equal(lightThemeIco[borderOffset + 3], 255);

    const folderIco = Buffer.from(buildIcoBase64(false, 'folder'), 'base64');
    assert.equal(folderIco.length, 1150);
    assert.equal(Buffer.compare(lightThemeIco, folderIco) !== 0, true);
  });

  it('no-ops cleanly when disabled', async () => {
    const tray = new DesktopTray({
      enabled: false,
      callbacks: {
        onOpenDashboard: () => {},
        onTogglePause: () => {},
        onToggleReadOnly: () => {},
        onToggleFunnel: () => {},
        onQuit: () => {},
      },
    });
    await tray.start({ paused: false, readOnlyMode: false, funnelActive: true });
    tray.updateState({ paused: true, readOnlyMode: true, funnelActive: false });
    await tray.stop();
  });

  it('detectWindowsDarkTheme resolves to a boolean and buildIcoBase64 supports all icon kinds', async () => {
    const result = await detectWindowsDarkTheme();
    assert.equal(typeof result, 'boolean');
    for (const kind of ['browser', 'folder', 'terminal', 'desktop', 'download', 'connector']) {
      const b64 = buildIcoBase64(true, /** @type {any} */ (kind));
      const buf = Buffer.from(b64, 'base64');
      assert.equal(buf.readUInt16LE(0), 0);
      assert.equal(buf.readUInt16LE(2), 1);
      assert.equal(buf.readUInt16LE(4), 1);
    }
  });

  it('updateState and stop are safe before start when enabled', async () => {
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
});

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
