// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TrayManager } from '../../src/shared/tray-manager.js';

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
