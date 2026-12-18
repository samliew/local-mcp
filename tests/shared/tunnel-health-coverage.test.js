// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TunnelHealthMonitor } from '../../src/shared/tunnel-health-monitor.js';

describe('tunnel-health-monitor.js uncovered branches', () => {
  it('handles missing probeUrl when not STARTING, triggers recovery, and handles _onRecover failure', async () => {
    /** @type {any} */
    let failedEvent = null;
    const monitor = new TunnelHealthMonitor({
      intervalMs: 60_000,
      maxConsecutiveFailures: 1,
      backoffScheduleMs: [0],
      jitterRatio: 0,
      getProbeUrl: () => null,
      onRecover: async () => {
        throw new Error('recover failed');
      },
      onFailed: (ev) => {
        failedEvent = ev;
      },
    });

    monitor.start();
    monitor.resetHealthy();
    const status = await monitor.checkOnce();
    assert.equal(status.state, 'FAILED');
    assert.ok(failedEvent && failedEvent.error.includes('recover failed'));

    monitor.stop();
    const afterStop = await monitor.checkOnce();
    assert.equal(afterStop.state, 'FAILED');
  });

  it('computeBackoffMs applies jitterRatio and stop() cancels pending backoff timer', async () => {
    const monitor = new TunnelHealthMonitor({
      intervalMs: 20,
      maxConsecutiveFailures: 1,
      backoffScheduleMs: [5_000],
      jitterRatio: 0.2,
      getProbeUrl: () => null,
      onRecover: async () => 'https://new.example.com',
    });

    const jittered = monitor.computeBackoffMs(0);
    assert.ok(jittered >= 4_000 && jittered <= 6_000);

    monitor.start();
    monitor.resetHealthy();
    const recoverPromise = monitor.checkOnce();
    await new Promise((r) => setTimeout(r, 15));
    monitor.stop();
    await recoverPromise;
    assert.equal(monitor.getStatus().state, 'RECOVERING');
  });
});
