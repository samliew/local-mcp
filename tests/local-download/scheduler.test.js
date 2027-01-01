// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DownloadScheduler, isHourInWindow, validateDownloadSchedule } from '../../src/local-download/scheduler.js';
import { LocalDownloadService } from '../../src/local-download/service.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';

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
  it('fails closed on download_schedule_set without approval queue, approves via queue, and surfaces UNSUPPORTED isError:true on download_throttle_set over JSON-RPC', async () => {
    /** @type {Array<Record<string, unknown>>} */
    const persisted = [];
    const noApprovalSvc = new LocalDownloadService({ enabled: true });
    await assert.rejects(
      () =>
        noApprovalSvc.callTool(
          'download_schedule_set',
          { enabled: true, start_hour: 1, end_hour: 5, timezone: 'UTC' },
          { scopes: ['download:write'] }
        ),
      /requires operator approval/i
    );
    await noApprovalSvc.close();

    /** @type {string[]} */
    const approvedTools = [];
    const svc = new LocalDownloadService({
      enabled: true,
      approvalQueue: /** @type {any} */ ({
        requestApproval: async (/** @type {{ toolName: string }} */ req) => {
          approvedTools.push(req.toolName);
          return { approved: true };
        },
      }),
      onScheduleChange: (cfg) => {
        persisted.push({ ...cfg });
      },
    });

    await svc.start();
    try {
      const schedRes = /** @type {Record<string, unknown>} */ (
        await svc.callTool(
          'download_schedule_set',
          { enabled: true, start_hour: 1, end_hour: 5, timezone: 'UTC' },
          { scopes: ['download:write'] }
        )
      );
      assert.equal(schedRes.ok, true);
      assert.equal(schedRes.active, true);
      assert.equal(schedRes.startCron, '0 1 * * *');
      assert.equal(schedRes.stopCron, '0 5 * * *');
      assert.equal(persisted.length, 1);
      assert.deepEqual(approvedTools, ['download_schedule_set']);

      await assert.rejects(
        () => svc.callTool('download_throttle_set', { max_bytes_per_sec: 1024 }, { scopes: ['download:write'] }),
        (/** @type {any} */ err) => err?.code === 'UNSUPPORTED' && /UNSUPPORTED/i.test(String(err?.message))
      );

      const rpcRes = /** @type {any} */ (
        await svc._dispatchRpc(
          {
            jsonrpc: '2.0',
            id: 99,
            method: 'tools/call',
            params: { name: 'download_throttle_set', arguments: { max_bytes_per_sec: 1024 } },
          },
          { method: 'token', scopes: ['download:write'] },
          '127.0.0.1',
          'POST',
          '/download/mcp'
        )
      );
      assert.equal(rpcRes?.result?.isError, true);
      assert.match(String(rpcRes?.result?.content?.[0]?.text ?? ''), /UNSUPPORTED/i);
    } finally {
      await svc.stop();
    }

    assert.equal(svc._scheduler.getStatus().active, false);
  });

  it('preserves existing cron jobs when onPersist throws in applySchedule', async () => {
    let failPersist = false;
    const scheduler = new DownloadScheduler({
      queueControl: async () => ({ done: [], skipped: [] }),
      onPersist: async () => {
        if (failPersist) throw new Error('disk full');
      },
    });
    await scheduler.applySchedule({ enabled: true, startHour: 1, endHour: 4, timezone: 'UTC' });
    assert.equal(scheduler.getStatus().active, true);
    failPersist = true;
    await assert.rejects(
      () => scheduler.applySchedule({ enabled: true, startHour: 2, endHour: 6, timezone: 'UTC' }),
      /disk full/
    );
    assert.equal(scheduler.getStatus().active, true);
    assert.equal(scheduler.getSchedule().startHour, 1);
    scheduler.stop();
  });

  it('blocks download_schedule_set in Read-Only mode', async () => {
    const svc = new LocalDownloadService({ enabled: true, readOnly: true });
    await assert.rejects(
      () =>
        svc.callTool(
          'download_schedule_set',
          { enabled: true, start_hour: 1, end_hour: 5 },
          { scopes: ['download:write'] }
        ),
      /Read-Only/i
    );
    await svc.close();
  });

  it('populates cliAvailable and recentThroughputKbps on download_status polling', async () => {
    const svc = new LocalDownloadService({
      enabled: true,
      cliClient: /** @type {any} */ ({}),
      getDownloadSettings: () => ({ ...DEFAULT_DOWNLOAD_SETTINGS, defaultDownloadDir: process.cwd() }),
      mdmManager: /** @type {any} */ ({
        getSnapshot: () => ({
          state: 'running',
          installed: true,
          version: '1.0.0',
          cliBin: '/usr/local/bin/mdm-cli',
          downloadDir: process.cwd(),
          lastError: null,
        }),
        start: async () => {},
        stop: async () => {},
      }),
      ipcClient: /** @type {any} */ ({
        list: async () => ({
          downloads: [],
          speed: 2048,
          free: 1024 * 1024 * 1024,
          queues: ['main'],
          categories: ['General'],
        }),
        queueControl: async () => ({ done: [], skipped: [] }),
      }),
    });
    const status = /** @type {any} */ (await svc.callTool('download_status', {}, { scopes: ['download:read'] }));
    assert.equal(status.cliAvailable, true);
    assert.deepEqual(svc.getTelemetry().recentThroughputKbps, [2]);
    await svc.close();
  });
});
