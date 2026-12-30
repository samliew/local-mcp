// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DownloadScheduler, isHourInWindow, validateDownloadSchedule } from '../../src/local-download/scheduler.js';
import { LocalDownloadService } from '../../src/local-download/service.js';

describe('validateDownloadSchedule', () => {
  it('accepts valid standard and overnight windows', () => {
    const day = validateDownloadSchedule({ enabled: true, startHour: 9, endHour: 17, timezone: 'UTC' });
    assert.deepEqual(day, { enabled: true, startHour: 9, endHour: 17, timezone: 'UTC' });

    const night = validateDownloadSchedule({ enabled: true, startHour: 22, endHour: 6, timezone: 'Australia/Perth' });
    assert.deepEqual(night, { enabled: true, startHour: 22, endHour: 6, timezone: 'Australia/Perth' });
  });

  it('accepts disabled schedule without hours', () => {
    const off = validateDownloadSchedule({ enabled: false });
    assert.deepEqual(off, { enabled: false, startHour: null, endHour: null, timezone: 'UTC' });
  });

  it('rejects missing hours, equal hours, invalid hours, and invalid timezone', () => {
    assert.throws(() => validateDownloadSchedule({ enabled: true }), /startHour and endHour are required/);
    assert.throws(() => validateDownloadSchedule({ enabled: true, startHour: 5, endHour: 5 }), /must differ/);
    assert.throws(() => validateDownloadSchedule({ enabled: true, startHour: 24, endHour: 6 }), /between 0 and 23/);
    assert.throws(() => validateDownloadSchedule({ enabled: true, startHour: 1.5, endHour: 6 }), /integer/);
    assert.throws(
      () => validateDownloadSchedule({ enabled: true, startHour: 1, endHour: 6, timezone: 'Mars/Olympus_Mons' }),
      /Invalid IANA timezone/
    );
  });
});

describe('isHourInWindow', () => {
  it('handles standard and overnight wrap-around windows', () => {
    assert.equal(isHourInWindow(9, 9, 17), true);
    assert.equal(isHourInWindow(16, 9, 17), true);
    assert.equal(isHourInWindow(17, 9, 17), false);
    assert.equal(isHourInWindow(8, 9, 17), false);

    assert.equal(isHourInWindow(23, 22, 6), true);
    assert.equal(isHourInWindow(2, 22, 6), true);
    assert.equal(isHourInWindow(6, 22, 6), false);
    assert.equal(isHourInWindow(12, 22, 6), false);
  });
});

describe('DownloadScheduler', () => {
  it('persists, schedules cron jobs, triggers queueControl, and stops cleanly', async () => {
    /** @type {string[]} */
    const actions = [];
    /** @type {Array<Record<string, unknown>>} */
    const persisted = [];

    const scheduler = new DownloadScheduler({
      queueControl: async (action) => {
        actions.push(action);
        return { done: [], skipped: [] };
      },
      onPersist: async (cfg) => {
        persisted.push({ ...cfg });
      },
    });

    const applied = await scheduler.applySchedule({ enabled: true, startHour: 2, endHour: 7, timezone: 'UTC' });
    assert.equal(applied.ok, true);
    assert.equal(applied.active, true);
    assert.equal(applied.startCron, '0 2 * * *');
    assert.equal(applied.stopCron, '0 7 * * *');
    assert.ok(applied.nextStartAt);
    assert.ok(applied.nextStopAt);
    assert.equal(persisted.length, 1);

    assert.equal(await scheduler.trigger('start_queue'), true);
    assert.equal(await scheduler.trigger('stop_queue'), true);
    assert.deepEqual(actions, ['start_queue', 'stop_queue']);

    // Replacing schedule disables previous jobs cleanly.
    const disabled = await scheduler.applySchedule({ enabled: false });
    assert.equal(disabled.active, false);
    assert.equal(disabled.startCron, null);
    assert.equal(disabled.stopCron, null);
    assert.equal(persisted.length, 2);

    scheduler.close();
    assert.equal(scheduler.getStatus().active, false);
  });

  it('captures queueControl errors without throwing unhandled rejections', async () => {
    /** @type {unknown} */
    let seenErr = null;
    const scheduler = new DownloadScheduler({
      queueControl: async () => {
        throw new Error('MDM offline');
      },
      onError: (_action, err) => {
        seenErr = err;
      },
    });

    const ok = await scheduler.trigger('start_queue');
    assert.equal(ok, false);
    assert.ok(seenErr instanceof Error);
    assert.equal(scheduler.getStatus().lastError, 'MDM offline');
    scheduler.stop();
  });
});

describe('LocalDownloadService download_schedule_set & download_throttle_set', () => {
  it('wires download_schedule_set to croner scheduler and keeps download_throttle_set UNSUPPORTED', async () => {
    /** @type {Array<Record<string, unknown>>} */
    const persisted = [];
    const svc = new LocalDownloadService({
      enabled: true,
      onScheduleChange: (cfg) => {
        persisted.push({ ...cfg });
      },
    });

    await svc.start();
    try {
      const schedRes = /** @type {Record<string, unknown>} */ (
        await svc.callTool(
          'download_schedule_set',
          { enabled: true, startHour: 1, endHour: 5, timezone: 'UTC' },
          { scopes: ['download:write'] }
        )
      );
      assert.equal(schedRes.ok, true);
      assert.equal(schedRes.active, true);
      assert.equal(schedRes.startCron, '0 1 * * *');
      assert.equal(schedRes.stopCron, '0 5 * * *');
      assert.equal(persisted.length, 1);

      const throttleRes = /** @type {Record<string, unknown>} */ (
        await svc.callTool('download_throttle_set', { maxBytesPerSec: 1024 }, { scopes: ['download:write'] })
      );
      assert.equal(throttleRes.isError, true);
      assert.equal(throttleRes.code, 'UNSUPPORTED');
    } finally {
      await svc.stop();
    }

    assert.equal(svc._scheduler.getStatus().active, false);
  });

  it('blocks download_schedule_set in Read-Only mode', async () => {
    const svc = new LocalDownloadService({ enabled: true, readOnly: true });
    await assert.rejects(
      () =>
        svc.callTool(
          'download_schedule_set',
          { enabled: true, startHour: 1, endHour: 5 },
          { scopes: ['download:write'] }
        ),
      /Read-Only/i
    );
    await svc.close();
  });
});
