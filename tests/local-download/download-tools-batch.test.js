// @ts-check
import assert from 'node:assert/strict';
import { realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';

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
 *   listThrows?: boolean,
 *   actThrowsOn?: string,
 * }} [opts]
 */
function makeHarness(opts = {}) {
  const settings = {
    ...DEFAULT_DOWNLOAD_SETTINGS,
    allowedDownloadDirs: [],
    allowTorrents: true,
    allowMediaInspect: true,
    allowMediaDownload: true,
    allowArchiveExtract: true,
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
      if (opts.listThrows) throw new Error('IPC offline');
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
      if (opts.actThrowsOn && action === opts.actThrowsOn) {
        throw new Error(`act failed for ${action}`);
      }
      actions.push({ action, ids });
      return { done: ids, skipped: [] };
    },
    queueControl: async (/** @type {string} */ action, /** @type {string | undefined} */ queue) => ({
      ok: true,
      action,
      queue: queue ?? 'default',
    }),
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
    videoGet: async (
      /** @type {string} */ url,
      /** @type {Record<string, unknown>} */ _args,
      /** @type {{ onProgress?: (ev: Record<string, unknown>) => void }} */ callOpts
    ) => {
      callOpts?.onProgress?.({ percent: 25, note: 'Fetching metadata' });
      callOpts?.onProgress?.({ percent: 50, message: 'Downloading stream' });
      callOpts?.onProgress?.({ percent: 75, event: 'muxing' });
      callOpts?.onProgress?.({});
      return { file: 'video.mp4', source: url };
    },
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
    const rawTmp = await createTempDir('lmcp-dl-br-');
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
    const rawTmp = await createTempDir('lmcp-dl-aw-');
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

  it('covers download_video guards, statfs fallback, approval, and progress events', async () => {
    const rawTmp = await createTempDir('lmcp-dl-vid-');
    const tmpDir = await realpath(rawTmp);
    try {
      const hDisabled = makeHarness({ settingsOverrides: { allowMediaDownload: false } });
      await assert.rejects(
        () =>
          /** @type {any} */ (hDisabled.byName.get('download_video')).handler({ url: 'https://example.com/v.mp4' }, {}),
        /disabled/i
      );

      const hApproval = makeHarness({
        settingsOverrides: { allowedDownloadDirs: [tmpDir], requireApprovalForAdd: true },
        listThrows: true,
      });
      await assert.rejects(
        () =>
          /** @type {any} */ (hApproval.byName.get('download_video')).handler(
            { url: 'https://example.com/v.mp4', dir: tmpDir },
            {}
          ),
        /approval queue is required/i
      );
      await assert.rejects(
        () =>
          /** @type {any} */ (hApproval.byName.get('download_video')).handler(
            { url: 'https://example.com/v.mp4', dir: tmpDir },
            { requestApproval: async () => ({ approved: false, reason: 'nope' }) }
          ),
        /Approval denied.*nope/
      );

      /** @type {string[]} */
      const notes = [];
      const ok = await /** @type {any} */ (hApproval.byName.get('download_video')).handler(
        {
          url: 'https://example.com/v.mp4?token=secret',
          dir: tmpDir,
          quality: '720p',
          format: 'best',
          name: 'clip.mp4',
          subs: 'en',
          auto_subs: true,
          embed_subs: true,
          split_chapters: false,
          container: 'mp4',
        },
        {
          requestApproval: async () => ({ approved: true }),
          reportProgress: (/** @type {number} */ _p, /** @type {number} */ _t, /** @type {string} */ m) =>
            notes.push(m),
        }
      );
      assert.equal(ok.ok, true);
      assert.deepEqual(notes, ['Fetching metadata', 'Downloading stream', 'muxing', 'Downloading media...']);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers download_inspect_archive and download_extract_archive validation guards', async () => {
    const rawTmp = await createTempDir('lmcp-dl-arc-');
    const tmpDir = await realpath(rawTmp);
    const archivePath = path.join(tmpDir, 'pack.zip');
    await writeFile(archivePath, Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary'));

    try {
      const h = makeHarness({
        settingsOverrides: { allowedDownloadDirs: [tmpDir], allowArchiveExtract: true },
        downloads: [
          { id: 1, status: 'Downloading', path: archivePath, exists: true },
          { id: 2, status: 'Complete', path: archivePath, exists: false },
          { id: 3, status: 'Complete', path: archivePath, exists: true },
        ],
      });

      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_inspect_archive')).handler({ id: 99 }, {}),
        /not found/i
      );
      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_inspect_archive')).handler({ id: 1 }, {}),
        /not complete/i
      );
      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_inspect_archive')).handler({ id: 2 }, {}),
        /does not exist/i
      );

      const hNoExt = makeHarness({ settingsOverrides: { allowArchiveExtract: false } });
      await assert.rejects(
        () => /** @type {any} */ (hNoExt.byName.get('download_extract_archive')).handler({ id: 1 }, {}),
        /disabled/i
      );
      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_extract_archive')).handler({ id: 99 }, {}),
        /not found/i
      );
      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_extract_archive')).handler({ id: 1 }, {}),
        /not complete/i
      );
      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_extract_archive')).handler({ id: 2 }, {}),
        /does not exist/i
      );
      await assert.rejects(
        () => /** @type {any} */ (h.byName.get('download_extract_archive')).handler({ id: 3 }, {}),
        /approval queue is required/i
      );
      await assert.rejects(
        () =>
          /** @type {any} */ (h.byName.get('download_extract_archive')).handler(
            { id: 3 },
            { requestApproval: async () => ({ approved: false, reason: 'blocked' }) }
          ),
        /Approval denied.*blocked/
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers download_probe_batch and download_control_batch edge branches', async () => {
    const h = makeHarness({
      probeResult: {
        finalUrl: 'https://example.com/a.bin',
        status: 200,
        contentDisposition: null,
        contentType: 'application/octet-stream',
        contentLength: null,
        acceptRanges: 'none',
        etag: null,
        lastModified: null,
      },
      actThrowsOn: 'start',
    });

    const probeRes = await /** @type {any} */ (h.byName.get('download_probe_batch')).handler(
      { urls: ['https://example.com/a.bin', 'not-a-valid-url'], concurrency: 2 },
      {}
    );
    assert.equal(probeRes.okCount, 1);
    assert.equal(probeRes.failedCount, 1);
    assert.equal(probeRes.hasUnknownSize, true);

    await assert.rejects(
      () =>
        /** @type {any} */ (h.byName.get('download_control_batch')).handler(
          { operations: [{ action: 'remove', ids: [1], delete_files: true }] },
          {}
        ),
      /approval queue is required/i
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (h.byName.get('download_control_batch')).handler(
          { operations: [{ action: 'remove', ids: [1], delete_files: true }] },
          { requestApproval: async () => ({ approved: false, reason: 'denied' }) }
        ),
      /Approval denied.*denied/
    );

    const batchRes = await /** @type {any} */ (h.byName.get('download_control_batch')).handler(
      {
        operations: [
          { action: 'pause', ids: [1] },
          { action: 'resume', ids: [2] },
          { action: 'remove', ids: [3], pause_first: true, delete_files: true },
        ],
      },
      { requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(batchRes.succeeded, 2);
    assert.equal(batchRes.failed, 1);
    assert.equal(batchRes.results[2].deletedFiles, true);
  });

  it('supports download_add_batch object entries with name/checksum and resolves missing IDs via post-batch ipc.list()', async (t) => {
    const rawTmp = await createTempDir('lmcp-dl-batch-meta-', t);
    const tmpDir = await realpath(rawTmp);
    /** @type {any[]} */
    const addedPayloads = [];
    let listCall = 0;
    const tools = createDownloadTools({
      getManager: () => /** @type {any} */ ({ getSnapshot: () => ({ state: 'running', installed: true }) }),
      getIpcClient: () =>
        /** @type {any} */ ({
          list: async () => {
            listCall += 1;
            if (listCall === 1) {
              return { downloads: [], speed: 1024, free: 10 * 1024 * 1024 * 1024, queues: ['main'], categories: [] };
            }
            return {
              downloads: [{ id: 777, url: 'https://example.com/archive.tar.gz', status: 'Downloading' }],
              speed: 4096,
              free: 10 * 1024 * 1024 * 1024,
              queues: ['main'],
              categories: [],
            };
          },
          add: async (/** @type {any} */ payload) => {
            addedPayloads.push(payload);
            return {};
          },
        }),
      getCliClient: () => /** @type {any} */ ({}),
      getSettings: () => ({
        ...DEFAULT_DOWNLOAD_SETTINGS,
        allowedDownloadDirs: [tmpDir],
        defaultDownloadDir: tmpDir,
        requireApprovalForAdd: false,
        blockInternalUrls: false,
      }),
      getProbeFn: () =>
        /** @type {any} */ (
          async (/** @type {string} */ url) => ({
            ok: true,
            finalUrl: url,
            status: 200,
            contentDisposition: '',
            contentType: 'application/gzip',
            contentLength: 100,
            acceptRanges: 'bytes',
            etag: null,
            lastModified: null,
          })
        ),
    });
    const addBatch = tools.find((entry) => entry.name === 'download_add_batch');
    assert.ok(addBatch);
    const res = /** @type {any} */ (
      await addBatch.handler(
        {
          urls: [
            { url: 'https://example.com/archive.tar.gz', name: 'my-archive.tar.gz', checksum: 'sha256:abc123' },
            { url: 'https://example.com/bad.bin', name: '../escape.bin' },
          ],
          dir: tmpDir,
        },
        {}
      )
    );
    assert.equal(res.added.length, 1);
    assert.equal(res.added[0].id, 777);
    assert.equal(addedPayloads[0].name, 'my-archive.tar.gz');
    assert.equal(addedPayloads[0].checksum, 'sha256:abc123');
    assert.equal(res.blocked.length, 1);
  });
});
