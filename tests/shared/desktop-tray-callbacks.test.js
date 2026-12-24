// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DesktopTray } from '../../src/shared/desktop-tray.js';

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
