// @ts-check
import assert from 'node:assert/strict';
import { realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';
import { z } from 'zod';

describe('Local Download: tools, queue, batch & task-agent', () => {
  it('createDownloadTools covers not-running IPC errors and feature-gated tool rejections', async () => {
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

    await assert.rejects(() => byName('download_list').handler({}, {}), /crash/);
    snap = { state: 'not_installed', lastError: null };
    await assert.rejects(() => byName('download_list').handler({}, {}), /not running/);

    snap = { state: 'running', lastError: null };
    const listRes = await byName('download_list').handler({}, {});
    assert.deepEqual(listRes.downloads, []);
    assert.equal(typeof (await byName('download_status').handler({}, {})), 'object');

    await assert.rejects(() => byName('download_inspect_torrent').handler({ path: 'a.torrent' }, {}), /disabled/i);
    await assert.rejects(
      () => byName('download_inspect_video').handler({ url: 'https://example.com/v' }, {}),
      /disabled/i
    );
    await assert.rejects(() => byName('download_video').handler({ url: 'https://example.com/v' }, {}), /disabled/i);
    await assert.rejects(() => byName('download_extract_archive').handler({ path: 'a.zip' }, {}), /disabled/i);
  });

  it('createDownloadTaskAgentTools covers read-only, missing router, empty task, approval, and loop execution', async () => {
    let readOnly = true;
    /** @type {any} */
    let router = null;
    /** @type {Set<string>} */
    const disabled = new Set();
    /** @type {Map<string, any>} */
    const toolsMap = new Map();

    const tools = createDownloadTaskAgentTools({
      getLlmRouter: () => router,
      getTaskAgentSettings: () =>
        /** @type {any} */ ({
          enabled: true,
          maxSteps: 3,
          timeoutMs: 2000,
          llmTimeoutMs: 1000,
          approvalMode: 'auto',
          fallbackEnabled: true,
          visionFallback: false,
          localFallbackOrder: [],
          cloudFallbackOrder: [],
        }),
      getReadOnly: () => readOnly,
      getDisabledTools: () => disabled,
      getToolsMap: () => toolsMap,
      buildContext: () => ({}),
    });

    const runTask = /** @type {any} */ (tools.find((t) => t.name === 'download_run_task'));

    await assert.rejects(() => runTask.handler({ task: 'dl' }, {}), /Read-Only mode/);
    readOnly = false;
    await assert.rejects(() => runTask.handler({ task: 'dl' }, {}), /not configured/);

    router = {
      completeWithFallback: async () => ({
        text: 'Done',
        toolCalls: [],
        providerId: 'mock',
        model: 'm1',
      }),
    };

    await assert.rejects(() => runTask.handler({ task: '   ' }, {}), /task is required/);
    await assert.rejects(() => runTask.handler({ task: 'dl' }, {}), /approval queue is required/);
    await assert.rejects(
      () => runTask.handler({ task: 'dl' }, { requestApproval: async () => ({ approved: false, reason: 'nope' }) }),
      /Approval denied.*nope/
    );

    disabled.add('download_video');
    toolsMap.set('download_status', {
      name: 'download_status',
      description: 'status',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ state: 'running' }),
    });

    const res = await runTask.handler(
      { task: 'check status', maxSteps: 2 },
      { requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(res.summary, 'Done');
    assert.equal(res.steps, 1);
  });

  it('download_probe_batch and download_control_batch handle concurrency, disk fit, and delete_files approval', async () => {
    /** @type {Array<{ action: string, ids: number[] }>} */
    const actions = [];
    const tools = createDownloadTools({
      getManager: () => /** @type {any} */ ({ getSnapshot: () => ({ state: 'running', lastError: null }) }),
      getIpcClient: () =>
        /** @type {any} */ ({
          list: async () => ({ downloads: [], speed: 0, queues: ['main'], categories: [], free: 10_000 }),
          act: async (/** @type {string} */ action, /** @type {number[]} */ ids) => {
            actions.push({ action, ids });
            return { done: ids, skipped: [] };
          },
          queueControl: async () => ({ ok: true }),
        }),
      getCliClient: () => /** @type {any} */ ({}),
      getSettings: () =>
        /** @type {any} */ ({
          enabled: true,
          readOnly: false,
          defaultDownloadDir: '',
          allowedDownloadDirs: [],
          minFreeDiskBytes: 1_000,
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
      getLookupFn: () => /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
      getProbeFn: () =>
        /** @type {any} */ (
          async (/** @type {string} */ url) => ({
            finalUrl: url,
            status: 200,
            contentType: 'application/octet-stream',
            contentDisposition: null,
            contentLength: url.includes('big') ? 5000 : 2000,
            acceptRanges: 'bytes',
            etag: null,
            lastModified: null,
          })
        ),
    });
    const byName = (/** @type {string} */ n) => /** @type {any} */ (tools.find((t) => t.name === n));

    const probeRes = await byName('download_probe_batch').handler(
      {
        urls: ['https://example.com/a.bin', 'https://example.com/big.bin', 'http://127.0.0.1/private.bin'],
        concurrency: 2,
      },
      {}
    );
    assert.equal(probeRes.okCount, 2);
    assert.equal(probeRes.failedCount, 1);
    assert.equal(probeRes.knownTotalBytes, 7000);
    assert.equal(probeRes.freeDiskBytes, 10000);
    assert.equal(probeRes.fitsOnDisk, true);
    assert.equal(probeRes.results[0].resumable, true);
    assert.equal(probeRes.results[2].ok, false);

    const ctrlTool = byName('download_control_batch');
    const safeRes = await ctrlTool.handler(
      {
        operations: [
          { action: 'pause', ids: [1, 2] },
          { action: 'resume', ids: [3] },
          { action: 'remove', ids: [4], pause_first: true },
        ],
      },
      {}
    );
    assert.equal(safeRes.succeeded, 3);
    assert.equal(safeRes.failed, 0);
    assert.deepEqual(
      actions.map((a) => a.action),
      ['pause', 'start', 'pause', 'remove']
    );

    await assert.rejects(
      () => ctrlTool.handler({ operations: [{ action: 'remove', ids: [5], delete_files: true }] }, {}),
      /approval queue is required/i
    );

    await assert.rejects(
      () =>
        ctrlTool.handler(
          { operations: [{ action: 'remove', ids: [5], delete_files: true }] },
          { requestApproval: async () => ({ approved: false, reason: 'no' }) }
        ),
      /Approval denied/i
    );

    const delRes = await ctrlTool.handler(
      { operations: [{ action: 'remove', ids: [5], delete_files: true }] },
      { requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(delRes.succeeded, 1);
    assert.equal(delRes.results[0].deletedFiles, true);
  });
});

describe('local-download task-agent branch coverage', () => {
  /**
   * Builds a mock harness for `download_run_task`.
   *
   * @param {{ readOnly?: boolean, hasLlm?: boolean, disabled?: string[], toolCalls?: Array<{ name: string, arguments: Record<string, unknown> }> }} [opts]
   */
  function makeHarness(opts = {}) {
    let readOnly = opts.readOnly ?? false;
    let disabled = new Set(opts.disabled ?? []);
    let turn = 0;

    const llmRouter =
      opts.hasLlm === false
        ? null
        : /** @type {any} */ ({
            completeWithFallback: async () => {
              turn += 1;
              const planned = opts.toolCalls?.[turn - 1];
              if (planned) {
                return {
                  text: '',
                  toolCalls: [{ id: `tc_${turn}`, name: planned.name, arguments: planned.arguments }],
                  providerId: 'mock',
                  providerName: 'Mock',
                  kind: 'local',
                  model: 'mock-1',
                  latencyMs: 5,
                };
              }
              return {
                text: 'All done.',
                toolCalls: [],
                providerId: 'mock',
                providerName: 'Mock',
                kind: 'local',
                model: 'mock-1',
                latencyMs: 5,
              };
            },
          });

    const toolsMap = new Map();
    toolsMap.set('download_status', {
      name: 'download_status',
      description: 'Status',
      inputSchema: { type: 'object', properties: {} },
      zodSchema: z.object({}).strict(),
      handler: async () => ({ sidecarState: 'running' }),
    });
    toolsMap.set('download_add', {
      name: 'download_add',
      description: 'Add',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      zodSchema: z.object({ url: z.string().min(1) }),
      handler: async (/** @type {any} */ a, /** @type {any} */ c) => {
        const appr = await c.requestApproval('download_add', {
          url: a.url,
          protocol: a.url.startsWith('magnet:') ? 'magnet:' : 'https:',
        });
        if (!appr.approved) throw new Error(`Inner denied: ${appr.reason}`);
        return { ok: true, id: 1 };
      },
    });
    toolsMap.set('download_video', {
      name: 'download_video',
      description: 'Video',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      handler: async (/** @type {any} */ a, /** @type {any} */ c) => {
        const appr = await c.requestApproval('download_video', { url: a.url });
        return { ok: appr.approved };
      },
    });

    const tools = createDownloadTaskAgentTools({
      getLlmRouter: () => llmRouter,
      getTaskAgentSettings: () => /** @type {any} */ ({ timeoutMs: 10_000, llmTimeoutMs: 5_000, maxSteps: 10 }),
      getReadOnly: () => readOnly,
      getDisabledTools: () => disabled,
      getToolsMap: () => /** @type {any} */ (toolsMap),
      buildContext: () => ({}),
    });
    return {
      runTask: /** @type {any} */ (tools[0]),
      setReadOnly: (/** @type {boolean} */ v) => {
        readOnly = v;
      },
      setDisabled: (/** @type {string[]} */ list) => {
        disabled = new Set(list);
      },
    };
  }

  it('covers Read-Only, missing LLM, empty task, approval denial, and TOCTOU Read-Only flip', async () => {
    const hRo = makeHarness({ readOnly: true });
    await assert.rejects(() => hRo.runTask.handler({ task: 'check' }, {}), /Read-Only/i);

    const hNoLlm = makeHarness({ hasLlm: false });
    await assert.rejects(() => hNoLlm.runTask.handler({ task: 'check' }, {}), /not configured/i);

    const h = makeHarness();
    await assert.rejects(() => h.runTask.handler({ task: '   ' }, {}), /task is required/i);
    await assert.rejects(() => h.runTask.handler({ task: 'check' }, {}), /approval queue is required/i);
    await assert.rejects(
      () => h.runTask.handler({ task: 'check' }, { requestApproval: async () => ({ approved: false, reason: 'no' }) }),
      /Approval denied.*no/
    );

    // TOCTOU: Read-Only enabled during approval
    await assert.rejects(
      () =>
        h.runTask.handler(
          { task: 'check' },
          {
            requestApproval: async () => {
              h.setReadOnly(true);
              return { approved: true };
            },
          }
        ),
      /now in Read-Only mode/i
    );
  });

  it('covers inner tool loop: permitted, Zod validation failure, non-permitted, disabled, high-risk vs low-risk approval', async () => {
    const h = makeHarness({
      disabled: ['download_pause'],
      toolCalls: [
        { name: 'download_status', arguments: {} },
        { name: 'download_add', arguments: { url: 'https://example.com/a.zip' } },
        { name: 'download_add', arguments: { url: 'magnet:?xt=urn:btih:1234' } },
        { name: 'download_video', arguments: { url: 'https://example.com/v' } },
        { name: 'download_add', arguments: { url: '' } },
        { name: 'download_remove', arguments: { ids: [1] } },
        { name: 'download_pause', arguments: { ids: [1] } },
        { name: 'download_list', arguments: {} },
      ],
    });

    const res = await h.runTask.handler(
      { task: 'Run download workflow', maxSteps: 12 },
      {
        requestApproval: async () => ({ approved: true }),
        reportProgress: () => {},
      }
    );
    assert.equal(res.summary, 'All done.');
    assert.ok(res.steps >= 1);
  });
});

function makeQueueHarness(/** @type {any} */ opts = {}) {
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
      if (opts.actThrowsOn && action === opts.actThrowsOn) throw new Error(`act failed for ${action}`);
      actions.push({ action, ids });
      return { done: ids, skipped: [] };
    },
    queueControl: async (/** @type {string} */ action, /** @type {string | undefined} */ queue) => ({
      ok: true,
      action,
      queue: queue ?? 'default',
    }),
  });
  const manager = /** @type {any} */ ({
    getSnapshot: () => ({ state: opts.managerState ?? 'running', lastError: opts.managerError ?? null }),
  });
  const tools = createDownloadTools({
    getSettings: () => /** @type {any} */ (settings),
    getIpcClient: () => ipcClient,
    getCliClient: () => /** @type {any} */ (null),
    getManager: () => manager,
    getLookupFn: () => /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
  });
  return {
    byName: new Map(tools.map((t) => [t.name, t])),
    downloads,
    actions,
    getListCalls: () => listCalls,
    settings,
  };
}

describe('Local Download: status, list, add, pause, resume, remove & queue_control', () => {
  it('covers download_status, download_list filters, download_add guards, pause, resume, remove, and queue_control', async () => {
    const rawTmp = await createTempDir('lmcp-dl-core-');
    const tmpDir = await realpath(rawTmp);
    try {
      const sampleDownloads = [
        {
          id: 1,
          name: 'a.zip',
          url: 'https://example.com/a.zip?token=1',
          status: 'Downloading',
          category: 'Docs',
          queue: 'main',
          size: 100,
          downloaded: 50,
          speed: 10,
        },
        {
          id: 2,
          name: 'b.zip',
          url: 'https://example.com/b.zip',
          status: 'Queued',
          category: 'Media',
          queue: 'night',
          size: 200,
          downloaded: 0,
          speed: 0,
        },
        {
          id: 3,
          name: 'c.zip',
          url: 'https://example.com/c.zip',
          status: 'Stopped',
          category: 'Docs',
          queue: 'main',
          size: 300,
          downloaded: 100,
          speed: 0,
        },
        {
          id: 4,
          name: 'd.zip',
          url: 'https://example.com/d.zip',
          status: 'Complete',
          category: 'Docs',
          queue: 'main',
          size: 400,
          downloaded: 400,
          speed: 0,
        },
        {
          id: 5,
          name: 'e.zip',
          url: 'https://example.com/e.zip',
          status: 'Error',
          category: 'Docs',
          queue: 'main',
          size: 500,
          downloaded: 0,
          speed: 0,
          error: 'timeout',
        },
      ];
      const h = makeQueueHarness({
        downloads: sampleDownloads,
        settingsOverrides: { allowedDownloadDirs: [tmpDir], redactUrlsInAudit: false },
      });

      // download_status across all 5 buckets
      const st = await /** @type {any} */ (h.byName.get('download_status')).handler({}, {});
      assert.equal(st.counts.total, 5);
      assert.equal(st.counts.downloading, 1);
      assert.equal(st.counts.queued, 1);
      assert.equal(st.counts.stopped, 1);
      assert.equal(st.counts.complete, 1);
      assert.equal(st.counts.error, 1);

      // download_status when IPC throws & when stopped
      const hOffline = makeQueueHarness({ listThrows: true });
      const stOff = await /** @type {any} */ (hOffline.byName.get('download_status')).handler({}, {});
      assert.equal(stOff.counts.total, 0);

      // download_list with all filter combinations
      const listTool = /** @type {any} */ (h.byName.get('download_list'));
      const f1 = await listTool.handler(
        { id: 1, status: 'Downloading', category: 'docs', queue: 'main', search: 'a.zip', limit: 10 },
        {}
      );
      assert.equal(f1.returned, 1);
      assert.equal(f1.downloads[0].url, 'https://example.com/a.zip?token=1');

      // download_add guards: invalid filename, invalid URL, low disk, approval required
      const addTool = /** @type {any} */ (h.byName.get('download_add'));
      await assert.rejects(
        () => addTool.handler({ url: 'https://example.com/x.bin', dir: tmpDir, name: '../evil' }, {}),
        /filename|invalid|traversal/i
      );
      await assert.rejects(() => addTool.handler({ url: 'ftp://', dir: tmpDir }, {}), /Invalid|URL/i);

      const hDisk = makeQueueHarness({
        free: 10,
        settingsOverrides: { allowedDownloadDirs: [tmpDir], minFreeDiskBytes: 1000 },
      });
      await assert.rejects(
        () =>
          /** @type {any} */ (hDisk.byName.get('download_add')).handler(
            { url: 'https://example.com/x.bin', dir: tmpDir },
            {}
          ),
        /disk|free/i
      );

      const hApprove = makeQueueHarness({
        addReturnsId: false,
        settingsOverrides: { allowedDownloadDirs: [tmpDir], requireApprovalForAdd: true },
      });
      const addAppr = /** @type {any} */ (hApprove.byName.get('download_add'));
      await assert.rejects(
        () => addAppr.handler({ url: 'https://example.com/x.bin', dir: tmpDir }, {}),
        /approval queue is required/i
      );
      await assert.rejects(
        () =>
          addAppr.handler(
            { url: 'https://example.com/x.bin', dir: tmpDir },
            { requestApproval: async () => ({ approved: false, reason: 'no' }) }
          ),
        /Approval denied.*no/
      );
      const added = await addAppr.handler(
        {
          url: 'https://example.com/x.bin',
          dir: tmpDir,
          name: 'x.bin',
          category: 'Docs',
          queue: 'main',
          checksum: 'sha256:abc',
          later: true,
        },
        { requestApproval: async () => ({ approved: true }) }
      );
      assert.equal(added.ok, true);
      assert.equal(added.queued, true);
      assert.ok(typeof added.id === 'number');

      // download_pause (all=true, empty ids, explicit ids) & download_resume
      const pauseTool = /** @type {any} */ (h.byName.get('download_pause'));
      const pausedAll = await pauseTool.handler({ all: true }, {});
      assert.deepEqual(pausedAll.done, [1]);
      const hEmpty = makeQueueHarness({ downloads: [] });
      const pausedEmpty = await /** @type {any} */ (hEmpty.byName.get('download_pause')).handler({ all: true }, {});
      assert.deepEqual(pausedEmpty.done, []);

      const resumed = await /** @type {any} */ (h.byName.get('download_resume')).handler({ ids: [2, 3] }, {});
      assert.deepEqual(resumed.done, [2, 3]);

      // download_remove (delete_files false, delete_files true missing/denied/approved + pause_first)
      const rmTool = /** @type {any} */ (h.byName.get('download_remove'));
      const rmSoft = await rmTool.handler({ ids: [4], pause_first: true }, {});
      assert.equal(rmSoft.deletedFiles, false);
      await assert.rejects(() => rmTool.handler({ ids: [4], delete_files: true }, {}), /approval queue is required/i);
      await assert.rejects(
        () => rmTool.handler({ ids: [4], delete_files: true }, { requestApproval: async () => ({ approved: false }) }),
        /Approval denied/i
      );
      const rmHard = await rmTool.handler(
        { ids: [4], delete_files: true },
        { requestApproval: async () => ({ approved: true }) }
      );
      assert.equal(rmHard.deletedFiles, true);

      // download_queue_control (start blocked in Read-Only, stop allowed in Read-Only, start allowed normally)
      const qTool = /** @type {any} */ (h.byName.get('download_queue_control'));
      await assert.rejects(
        () => qTool.handler({ action: 'start', queue: 'main' }, { getSecurity: () => ({ readOnly: true }) }),
        /Read-Only/i
      );
      const qStop = await qTool.handler({ action: 'stop' }, { getSecurity: () => ({ readOnly: true }) });
      assert.equal(qStop.action, 'stop_queue');
      const qStart = await qTool.handler(
        { action: 'start', queue: 'night' },
        { getSecurity: () => ({ readOnly: false }) }
      );
      assert.equal(qStart.action, 'start_queue');
      assert.equal(qStart.queue, 'night');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
