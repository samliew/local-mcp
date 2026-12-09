// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IdleMonitor } from '../../src/shared/idle-monitor.js';
import { DesktopNotifier } from '../../src/shared/notifier.js';

describe('IdleMonitor', () => {
  it('fires onIdleTimeout after inactivity and resets on touch()', async () => {
    let firedCount = 0;
    const monitor = new IdleMonitor({
      timeoutMs: 80,
      onIdleTimeout: () => {
        firedCount++;
      },
    });

    monitor.arm();
    assert.equal(monitor.getSnapshot().armed, true);

    await new Promise((r) => setTimeout(r, 45));
    monitor.touch();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(firedCount, 0, 'touch() should have extended the idle timer');

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(firedCount, 1);
    assert.equal(monitor.getSnapshot().armed, false);
  });

  it('does not arm when timeoutMs is 0 and cancels cleanly on disarm()', async () => {
    let fired = false;
    const disabled = new IdleMonitor({
      timeoutMs: 0,
      onIdleTimeout: () => {
        fired = true;
      },
    });
    disabled.arm();
    assert.equal(disabled.getSnapshot().enabled, false);
    assert.equal(disabled.getSnapshot().armed, false);

    const active = new IdleMonitor({
      timeoutMs: 50,
      onIdleTimeout: () => {
        fired = true;
      },
    });
    active.arm();
    active.disarm();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fired, false);
  });

  it('extends Funnel deadline via extend() without touch() shortening it', () => {
    let now = 10_000;
    const monitor = new IdleMonitor({
      timeoutMs: 60_000,
      onIdleTimeout: () => {},
      now: () => now,
    });
    monitor.arm();
    assert.equal(monitor.getSnapshot().remainingMs, 60_000);

    monitor.extend(30 * 60_000);
    assert.equal(monitor.getSnapshot().remainingMs, 31 * 60_000);

    // Subsequent normal touch() must not shorten the extended deadline
    now += 1000;
    monitor.touch();
    assert.equal(monitor.getSnapshot().remainingMs, 31 * 60_000 - 1000);
    monitor.disarm();
  });

  it('clamps delays above 32-bit setTimeout max, reschedules if deadline remains, and catches callback rejections', async () => {
    /** @type {string[]} */
    const warnings = [];
    /** @param {Error} err */
    const onWarning = (err) => {
      warnings.push(err.name);
    };
    process.on('warning', onWarning);
    try {
      const longMonitor = new IdleMonitor({
        timeoutMs: 3_000_000_000,
        onIdleTimeout: () => {},
      });
      longMonitor.arm();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(longMonitor.getSnapshot().armed, true);
      assert.equal(warnings.includes('TimeoutOverflowWarning'), false);
      longMonitor.disarm();
    } finally {
      process.off('warning', onWarning);
    }

    let now = 1_000;
    let fired = 0;
    const chunked = new IdleMonitor({
      timeoutMs: 40,
      now: () => now,
      onIdleTimeout: async () => {
        fired++;
        throw new Error('simulated async failure');
      },
    });
    chunked.arm();
    // Advance clock only partway so first timer firing reschedules instead of firing prematurely
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(fired, 0);
    assert.equal(chunked.getSnapshot().armed, true);

    // Advance past deadline and allow rescheduled timer to complete
    now = 1_100;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(fired, 1);
    assert.equal(chunked.getSnapshot().armed, false);
  });
});

describe('DesktopNotifier', () => {
  it('strictly caps tracked event keys to 64 entries and passes error callback safely', () => {
    /** @type {Array<{ title: string, message: string, appID: string }>} */
    const sent = [];
    const notifier = new DesktopNotifier({
      enabled: true,
      cooldownMs: 60_000,
      sendFn: (payload, cb) => {
        sent.push(payload);
        cb();
      },
    });
    for (let i = 0; i < 80; i++) {
      notifier.notify(`event_${i}`, 'Test Title', `Message ${i}`);
    }
    assert.equal(sent.length, 80);
    assert.equal(notifier._lastSentByKey.size, 64);
    assert.equal(notifier._lastSentByKey.has('event_0'), false);
    assert.equal(notifier._lastSentByKey.has('event_15'), false);
    assert.equal(notifier._lastSentByKey.has('event_16'), true);
    assert.equal(notifier._lastSentByKey.has('event_79'), true);
  });
});
