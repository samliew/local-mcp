// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';

/**
 * Creates a configurable mock harness for testing `createDownloadTools` edge branches.
 *
 * @param {{
 *   settingsOverrides?: Partial<typeof DEFAULT_DOWNLOAD_SETTINGS>,
 *   managerState?: 'running' | 'stopped' | 'error',
 *   managerError?: string | null,
 *   downloads?: Array<Record<string, unknown>>,
 *   free?: number,
 *   addReturnsId?: boolean,
 *   probeResult?: Record<string, unknown> | null,
 * }} [opts]
 */
function makeHarness(opts = {}) {
  const settings = {
    ...DEFAULT_DOWNLOAD_SETTINGS,
    allowedDownloadDirs: [],
    allowTorrents: true,
    allowMediaInspect: true,
    allowMediaDownload: true,
    blockInternalUrls: false,
    redactUrlsInAudit: true,
    minFreeDiskBytes: 0,
    ...(opts.settingsOverrides ?? {}),
  };
  /** @type {Array<Record<string, unknown>>} */
  const downloads = [...(opts.downloads ?? [])];
  /** @type {Array<{ action: string, ids: number[] }>} */
  const actions = [];
  let nextId = 500;
  let listCalls = 0;

  const ipcClient = /** @type {any} */ ({
    list: async () => {
      listCalls += 1;
      return {
        downloads: downloads.map((d) => ({ ...d })),
        speed: 2048,
        queues: ['main'],
        categories: ['General'],
        free: opts.free ?? 10 * 1024 * 1024 * 1024,
      };
    },
    add: async (/** @type {Record<string, unknown>} */ params) => {
      const id = nextId++;
      downloads.push({
        id,
        url: params.url,
        name: params.name || 'file.bin',
        dir: params.dir || '/tmp',
        path: path.join(String(params.dir || '/tmp'), String(params.name || 'file.bin')),
        status: 'Downloading',
        size: 1000,
        downloaded: 250,
        speed: 256,
        category: params.category || '',
        queue: params.queue || 'main',
        exists: true,
        error: null,
      });
      return opts.addReturnsId === false ? { ok: true } : { ok: true, id };
    },
    act: async (/** @type {string} */ action, /** @type {number[]} */ ids) => {
      actions.push({ action, ids });
      return { done: ids, skipped: [] };
    },
  });

  const cliClient = /** @type {any} */ ({
    videoInfo: async (/** @type {string} */ url) => ({
      title: 'Sample Video',
      url,
      duration: 120,
      formats: [],
    }),
    playlistInfo: async (/** @type {string} */ url) => [{ id: 'v1', title: 'Track 1', url }],
    torrentInfo: async (/** @type {string} */ source) => ({
      name: 'ubuntu.iso',
      source,
      infoHash: 'abc123',
      totalSize: 4096,
      files: [],
    }),
  });

  const manager = /** @type {any} */ ({
    getSnapshot: () => ({
      state: opts.managerState ?? 'running',
      lastError: opts.managerError ?? null,
    }),
  });

  const tools = createDownloadTools({
    getSettings: () => /** @type {any} */ (settings),
    getIpcClient: () => ipcClient,
    getCliClient: () => cliClient,
    getManager: () => manager,
    getLookupFn: () => /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
    getProbeFn: () =>
      /** @type {any} */ (
        async (/** @type {string} */ url) =>
          opts.probeResult ?? {
            finalUrl: url,
            status: 200,
            contentDisposition: "attachment; filename*=UTF-8''report%202026.pdf",
            contentType: 'application/pdf',
            contentLength: 4096,
            acceptRanges: 'bytes',
            etag: '"etag-1"',
            lastModified: 'Mon, 01 Dec 2026 00:00:00 GMT',
          }
      ),
  });

  const byName = new Map(tools.map((t) => [t.name, t]));
  return { byName, downloads, actions, getListCalls: () => listCalls, settings };
}

describe('LocalDownload tools branch coverage', () => {
  it('covers requireRunningIpc stopped state with and without lastError', async () => {
    const h1 = makeHarness({ managerState: 'stopped', managerError: 'crash on boot' });
    await assert.rejects(
      () => /** @type {any} */ (h1.byName.get('download_wait_for')).handler({ ids: [1] }, {}),
      /crash on boot/
    );

    const h2 = makeHarness({ managerState: 'stopped', managerError: null });
    await assert.rejects(
      () => /** @type {any} */ (h2.byName.get('download_wait_for')).handler({ ids: [1] }, {}),
      /not running/i
    );
  });

  it('covers download_inspect_video (video & playlist), download_inspect_torrent, and download_probe_url', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dl-br-'));
    const tmpDir = await realpath(rawTmp);
    const torrentFile = path.join(tmpDir, 'sample.torrent');
    await writeFile(torrentFile, Buffer.from('d4:infoe', 'utf8'));

    try {
      const h = makeHarness({
        settingsOverrides: { allowedDownloadDirs: [tmpDir], allowTorrents: true },
      });

      const vidRes = await /** @type {any} */ (h.byName.get('download_inspect_video')).handler(
        { url: 'https://example.com/watch?v=1&token=secret', mode: 'video' },
        {}
      );
      assert.equal(vidRes.mode, 'video');
      assert.equal(vidRes.title, 'Sample Video');

      const plRes = await /** @type {any} */ (h.byName.get('download_inspect_video')).handler(
        { url: 'https://example.com/playlist?list=1', mode: 'playlist', from: 1, count: 5 },
        {}
      );
      assert.equal(plRes.mode, 'playlist');
      assert.equal(plRes.count, 1);

      // Torrent disabled guard
      const hDisabled = makeHarness({ settingsOverrides: { allowTorrents: false } });
      await assert.rejects(
        () =>
          /** @type {any} */ (hDisabled.byName.get('download_inspect_torrent')).handler(
            { source: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' },
            {}
          ),
        /disabled/i
      );

      // Torrent invalid extension
      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_inspect_torrent')).handler({ source: 'readme.txt' }, {}),
        /magnet: URI or a \.torrent file/i
      );

      // Torrent magnet success
      const magRes = await /** @type {any} */ (h.byName.get('download_inspect_torrent')).handler(
        { source: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=test' },
        {}
      );
      assert.equal(magRes.name, 'ubuntu.iso');

      // Torrent local file success
      const fileRes = await /** @type {any} */ (h.byName.get('download_inspect_torrent')).handler(
        { source: torrentFile },
        {}
      );
      assert.equal(fileRes.name, 'ubuntu.iso');

      // Probe URL with UTF-8 Content-Disposition & disk fit
      const probeUtf8 = await /** @type {any} */ (h.byName.get('download_probe_url')).handler(
        { url: 'https://example.com/files/report.pdf?sig=secret' },
        {}
      );
      assert.equal(probeUtf8.suggestedFilename, 'report 2026.pdf');
      assert.equal(probeUtf8.resumable, true);
      assert.equal(probeUtf8.fitsOnDisk, true);

      // Probe URL with plain filename and no contentLength
      const hPlain = makeHarness({
        probeResult: {
          finalUrl: 'https://example.com/archive.tar.gz',
          status: 200,
          contentDisposition: 'attachment; filename="archive.tar.gz"',
          contentType: 'application/gzip',
          contentLength: null,
          acceptRanges: '',
          etag: null,
          lastModified: null,
        },
      });
      const probePlain = await /** @type {any} */ (hPlain.byName.get('download_probe_url')).handler(
        { url: 'https://example.com/archive.tar.gz' },
        {}
      );
      assert.equal(probePlain.suggestedFilename, 'archive.tar.gz');
      assert.equal(probePlain.resumable, false);
      assert.equal(probePlain.fitsOnDisk, null);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers download_wait_for completion, missing ID, progress reporting, timeout, and abort', async () => {
    /** @type {Array<string | undefined>} */
    const progressMsgs = [];
    const h = makeHarness({
      downloads: [
        { id: 1, name: 'ok.zip', url: 'https://example.com/ok.zip', status: 'Complete', size: 100, downloaded: 100 },
      ],
    });

    const waitOk = await /** @type {any} */ (h.byName.get('download_wait_for')).handler(
      { ids: [1, 999], timeout_ms: 1000, poll_interval_ms: 500 },
      {
        reportProgress: (/** @type {number} */ _p, /** @type {number} */ _t, /** @type {string} */ m) =>
          progressMsgs.push(m),
      }
    );
    assert.equal(waitOk.completed, true);
    assert.equal(waitOk.allSucceeded, false);
    assert.equal(waitOk.downloads[1].status, 'Missing');
    assert.equal(progressMsgs.length, 1);

    // Timeout branch
    const hSlow = makeHarness({
      downloads: [
        {
          id: 2,
          name: 'slow.zip',
          url: 'https://example.com/slow.zip',
          status: 'Downloading',
          size: 1000,
          downloaded: 10,
        },
      ],
    });
    const timedOut = await /** @type {any} */ (hSlow.byName.get('download_wait_for')).handler(
      { ids: [2], timeout_ms: 10, poll_interval_ms: 10 },
      {}
    );
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.completed, false);

    // Already aborted signal
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        /** @type {any} */ (hSlow.byName.get('download_wait_for')).handler(
          { ids: [2], timeout_ms: 1000, poll_interval_ms: 500 },
          { signal: ac.signal }
        ),
      /aborted/i
    );
  });

  it('covers download_and_wait unresolved ID fallback and pause_on_abort', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dl-aw-'));
    const tmpDir = await realpath(rawTmp);
    try {
      // Fallback ID lookup when add() does not return id
      const hFallback = makeHarness({
        settingsOverrides: { allowedDownloadDirs: [tmpDir] },
        addReturnsId: false,
      });
      const res = await /** @type {any} */ (hFallback.byName.get('download_and_wait')).handler(
        { url: 'https://example.com/test.bin', dir: tmpDir, timeout_ms: 20, poll_interval_ms: 10 },
        {}
      );
      assert.equal(res.timedOut, true);
      assert.equal(res.id, 500);

      // Abort with pause_on_abort=true triggers ipc.act('pause', [id])
      const ac = new AbortController();
      const hAbort = makeHarness({
        settingsOverrides: { allowedDownloadDirs: [tmpDir] },
      });
      setTimeout(() => ac.abort(), 5);
      await assert.rejects(
        () =>
          /** @type {any} */ (hAbort.byName.get('download_and_wait')).handler(
            {
              url: 'https://example.com/abort.bin',
              dir: tmpDir,
              timeout_ms: 5000,
              poll_interval_ms: 200,
              pause_on_abort: true,
            },
            { signal: ac.signal }
          ),
        /aborted/i
      );
      assert.equal(hAbort.actions.length, 1);
      assert.equal(hAbort.actions[0].action, 'pause');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
