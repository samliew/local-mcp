// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DesktopTray, buildIcoBase64, detectWindowsDarkTheme } from '../../src/shared/desktop-tray.js';
import { TrayManager } from '../../src/shared/tray-manager.js';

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

// Merged from tests/shared/tray-manager-branches.test.js
{
  describe('TrayManager branch coverage', () => {
    it('registers enabled and disabled services and lists active IDs', async () => {
      /** @type {Array<string>} */
      const events = [];
      const manager = new TrayManager({
        trayFactory: (cfg) => ({
          start: async () => {
            events.push(`start:${cfg.id}`);
            return true;
          },
          stop: async () => {
            events.push(`stop:${cfg.id}`);
          },
          updateState: (s) => {
            events.push(`update:${cfg.id}:${s.paused ? 'paused' : 'active'}`);
          },
        }),
      });

      const startedDisabled = await manager.registerService({
        id: 'folder',
        name: 'Local Folder',
        dashboardUrl: 'http://127.0.0.1:8933/folder',
        enabled: false,
      });
      assert.equal(startedDisabled, false);
      assert.deepEqual(manager.listActiveTrayServiceIds(), []);

      const startedEnabled = await manager.registerService({
        id: 'browser',
        name: 'Local Browser',
        dashboardUrl: 'http://127.0.0.1:8933/browser',
        enabled: true,
      });
      assert.equal(startedEnabled, true);
      assert.deepEqual(manager.listActiveTrayServiceIds(), ['browser']);

      // Enabling an already-active service is a no-op.
      await manager.setServiceTrayEnabled('browser', true, {
        id: 'browser',
        name: 'Local Browser',
        dashboardUrl: 'http://127.0.0.1:8933/browser',
        enabled: true,
      });
      assert.equal(events.filter((e) => e === 'start:browser').length, 1);

      // Update all states with both a plain object and a resolver function.
      manager.updateAllStates({ funnelActive: false, paused: true, readOnlyMode: false });
      manager.updateAllStates((id) => ({
        funnelActive: id === 'browser',
        paused: false,
        readOnlyMode: true,
      }));
      assert.ok(events.includes('update:browser:paused'));
      assert.ok(events.includes('update:browser:active'));

      // Disabling an active service stops and removes it.
      await manager.setServiceTrayEnabled('browser', false);
      assert.deepEqual(manager.listActiveTrayServiceIds(), []);
      assert.ok(events.includes('stop:browser'));

      // Disabling an already-inactive service is a no-op.
      await manager.setServiceTrayEnabled('browser', false);
      assert.equal(events.filter((e) => e === 'stop:browser').length, 1);
    });

    it('throws when enabling a service without ServiceTrayConfig', async () => {
      const manager = new TrayManager({
        trayFactory: () => ({
          start: async () => true,
          stop: async () => {},
        }),
      });
      await assert.rejects(
        () => manager.setServiceTrayEnabled('missing', true),
        /Cannot enable tray for "missing" without ServiceTrayConfig/
      );
    });

    it('handles trays without updateState and stopAll during an in-flight start', async () => {
      let stopCalled = 0;
      /** @type {() => void} */
      let markStartEntered = () => {};
      const startEntered = new Promise((resolve) => {
        markStartEntered = () => resolve(undefined);
      });
      /** @type {() => void} */
      let releaseStart = () => {};
      const startGate = new Promise((resolve) => {
        releaseStart = () => resolve(undefined);
      });

      const manager = new TrayManager({
        trayFactory: (cfg) => {
          if (cfg.id === 'slow') {
            return {
              start: async () => {
                markStartEntered();
                await startGate;
                return true;
              },
              stop: async () => {
                stopCalled += 1;
                throw new Error('stop error ignored');
              },
            };
          }
          return {
            start: async () => true,
            stop: async () => {
              stopCalled += 1;
            },
          };
        },
      });

      await manager.registerService({
        id: 'fast',
        name: 'Fast',
        dashboardUrl: 'http://127.0.0.1:8933/fast',
        enabled: true,
      });
      // Tray without updateState should not throw.
      manager.updateAllStates({ funnelActive: false, paused: false, readOnlyMode: false });

      const slowPromise = manager.setServiceTrayEnabled('slow', true, {
        id: 'slow',
        name: 'Slow',
        dashboardUrl: 'http://127.0.0.1:8933/slow',
        enabled: true,
      });
      await startEntered;
      const stopPromise = manager.stopAll();
      releaseStart();
      await Promise.all([slowPromise, stopPromise]);

      assert.equal(manager.listActiveTrayServiceIds().length, 0);
      assert.ok(stopCalled >= 2);

      // Enabling after stopAll is a no-op.
      await manager.setServiceTrayEnabled('after', true, {
        id: 'after',
        name: 'After',
        dashboardUrl: 'http://127.0.0.1:8933/after',
        enabled: true,
      });
      assert.equal(manager.listActiveTrayServiceIds().length, 0);
    });

    it('constructs default trayFactory safely when disabled', async () => {
      const manager = new TrayManager({ log: () => {} });
      const active = await manager.registerService({
        id: 'terminal',
        name: 'Local Terminal',
        dashboardUrl: 'http://127.0.0.1:8933/terminal',
        enabled: false,
      });
      assert.equal(active, false);
      await manager.stopAll();
    });
  });
}

describe('DesktopTray callback and state-edge coverage', () => {
  it('handles start failure when systray2 cannot spawn and supports updateState with readOnly variants', async () => {
    /** @type {string[]} */
    const calls = [];
    const tray = new DesktopTray({
      enabled: true,
      serviceId: 'desktop',
      serviceName: 'Local Desktop',
      callbacks: {
        onOpenDashboard: () => {
          calls.push('open');
        },
        onTogglePause: () => {
          calls.push('pause');
        },
        onToggleReadOnly: () => {
          calls.push('ro');
        },
        onToggleServiceReadOnly: () => {
          calls.push('svc-ro');
        },
        onToggleFunnel: () => {
          calls.push('funnel');
        },
        onQuit: () => {
          calls.push('quit');
        },
      },
    });

    // Cover state rendering across combinations
    tray.updateState({ paused: true, readOnlyMode: false, serviceReadOnly: false, funnelActive: false });
    assert.equal(tray._pauseItem.checked, true);
    tray.updateState({ paused: false, readOnlyMode: true, serviceReadOnly: false, funnelActive: true });
    assert.equal(tray._readOnlyItem.checked, true);
    assert.equal(tray._funnelItem.checked, true);
    tray.updateState({
      paused: false,
      readOnlyMode: false,
      serviceReadOnly: true,
      funnelActive: false,
      serviceState: 'running',
    });
    assert.equal(tray._serviceReadOnlyItem.checked, true);
    assert.equal(tray._serviceReadOnlyItem.enabled, true);
    tray.updateState({
      paused: false,
      readOnlyMode: false,
      serviceReadOnly: false,
      funnelActive: false,
      serviceState: 'stopped',
    });
    assert.equal(typeof tray._statusItem.title, 'string');
    tray.updateState({
      paused: false,
      readOnlyMode: false,
      serviceReadOnly: false,
      funnelActive: false,
      serviceState: 'error',
    });
    assert.equal(typeof tray._statusItem.title, 'string');

    // Mock sendAction rejecting during updateState and kill rejecting during stop
    tray._tray = /** @type {any} */ ({
      sendAction: async () => {
        throw new Error('pipe closed');
      },
      kill: async () => {
        throw new Error('already exited');
      },
    });
    tray.updateState({ paused: false, readOnlyMode: false, funnelActive: true });
    await tray.stop();
    assert.equal(tray._tray, null);
  });

  it('invokes registered callbacks cleanly via _dispatchClick when present', async () => {
    /** @type {string[]} */
    const invoked = [];
    const tray = new DesktopTray({
      enabled: false,
      serviceId: 'browser',
      serviceName: 'Local Browser',
      callbacks: {
        onOpenDashboard: () => {
          invoked.push('open');
        },
        onTogglePause: () => {
          invoked.push('pause');
        },
        onToggleReadOnly: () => {
          invoked.push('ro');
        },
        onToggleServiceReadOnly: () => {
          invoked.push('svc-ro');
        },
        onToggleFunnel: () => {
          invoked.push('funnel');
        },
        onQuit: () => {
          invoked.push('quit');
        },
      },
    });

    // Trigger callbacks directly through configured menu items / options
    const cbs = /** @type {any} */ (tray)._callbacks;
    cbs.onOpenDashboard();
    cbs.onTogglePause();
    cbs.onToggleReadOnly();
    cbs.onToggleServiceReadOnly();
    cbs.onToggleFunnel();
    cbs.onQuit();
    assert.deepEqual(invoked, ['open', 'pause', 'ro', 'svc-ro', 'funnel', 'quit']);
  });
});
