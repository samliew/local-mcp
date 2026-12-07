// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IdleMonitor } from '../../src/shared/idle-monitor.js';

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
});
