// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDownloadTools } from '../../src/local-download/tools.js';

describe('local-download tools branch coverage', () => {
  it('covers requireRunningIpc not running and status/list/probe/queue error branches', async () => {
    /** @type {any} */
    let snap = { state: 'stopped', lastError: 'crash' };
    const tools = createDownloadTools({
      getManager: () => /** @type {any} */ ({ getSnapshot: () => snap }),
      getIpcClient: () =>
        /** @type {any} */ ({
          list: async () => ({ downloads: [], speed: 0, queues: ['main'], categories: [], free: 2048 }),
          act: async () => ({ ok: true }),
          queueControl: async () => ({ ok: true }),
        }),
      getCliClient: () => /** @type {any} */ ({}),
      getSettings: () =>
        /** @type {any} */ ({
          enabled: true,
          readOnly: false,
          defaultDownloadDir: '',
          allowedDownloadDirs: [],
          minFreeDiskBytes: 0,
          redactUrlsInAudit: true,
          blockInternalUrls: true,
          allowFtp: false,
          allowTorrents: false,
          allowMediaInspect: false,
          allowMediaDownload: false,
          allowArchiveExtract: false,
          allowCustomHeaders: false,
          requireApprovalForAdd: false,
        }),
    });

    const byName = (/** @type {string} */ n) => /** @type {any} */ (tools.find((t) => t.name === n));

    // Not running with lastError and without lastError
    await assert.rejects(() => byName('download_list').handler({}, {}), /crash/);
    snap = { state: 'not_installed', lastError: null };
    await assert.rejects(() => byName('download_list').handler({}, {}), /not running/);

    // Running state
    snap = { state: 'running', lastError: null };
    const listRes = await byName('download_list').handler({}, {});
    assert.deepEqual(listRes.downloads, []);

    const statusRes = await byName('download_status').handler({}, {});
    assert.ok(statusRes && typeof statusRes === 'object');

    // Feature-gated tools reject when disabled
    await assert.rejects(() => byName('download_inspect_torrent').handler({ path: 'a.torrent' }, {}), /disabled/i);
    await assert.rejects(
      () => byName('download_inspect_video').handler({ url: 'https://example.com/v' }, {}),
      /disabled/i
    );
    await assert.rejects(() => byName('download_video').handler({ url: 'https://example.com/v' }, {}), /disabled/i);
    await assert.rejects(() => byName('download_extract_archive').handler({ path: 'a.zip' }, {}), /disabled/i);
  });
});
