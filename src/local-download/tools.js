// @ts-check
/**
 * 18 v1 MCP tools (9 core MDM tools + 9 zero-LLM synthetic value-add tools)
 * for `LocalDownloadService`.
 */
import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { promisify } from 'node:util';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import { sharedEventBus } from '../shared/internal-event-bus.js';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';

const execFileAsync = promisify(execFile);

/**
 * Publishes a `download_complete` or `download_failed` event onto the internal bus.
 *
 * @param {'download_complete' | 'download_failed'} type
 * @param {{ id: string, url?: string, outputPath?: string, bytes?: number, mimeType?: string, error?: string }} payload
 * @param {import('../shared/internal-event-bus.js').InternalEventBus} [bus]
 */
export function emitDownloadEvent(type, payload, bus = sharedEventBus) {
  bus.publish(type, payload);
}
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_ARCHIVE_ENTRIES,
  extractArchiveSafely,
  listArchiveEntries,
} from './archive.js';
import {
  checkMinFreeDisk,
  resolveAllowedDownloadDir,
  resolveAllowedDownloadFile,
  resolveAllowedDownloadRoots,
  sanitizeUrlForAudit,
  validateCustomHeaders,
  validateDownloadFilename,
  validateDownloadUrl,
  validateMagnetUrl,
} from './policy.js';
import { validateDownloadSchedule } from './scheduler.js';

const TERMINAL_DOWNLOAD_STATUSES = new Set(['Complete', 'Error', 'Stopped']);
const ACTIVE_DEDUPE_STATUSES = new Set(['Queued', 'Downloading', 'Stopped', 'Complete']);

const VIDEO_QUALITIES = /** @type {const} */ ([
  'best',
  '2160',
  '1440',
  '1080',
  '720',
  '480',
  'compatible',
  'audio_mp3',
  'audio_opus',
  'audio_flac',
  'subs_only',
]);

/**
 * @typedef {import('../shared/mcp-service-base.js').McpToolEntry} McpToolEntry
 * @typedef {import('../shared/settings-store.js').DownloadServiceSettings} DownloadServiceSettings
 */

/**
 * @typedef {Object} DownloadToolsDeps
 * @property {() => import('./mdm-manager.js').MdmManager | null} getManager
 * @property {() => import('./mdm-client.js').MdmIpcClient} getIpcClient
 * @property {() => import('./mdm-client.js').MdmCliClient} getCliClient
 * @property {() => DownloadServiceSettings} getSettings
 * @property {() => import('node:dns/promises').lookup | undefined} [getLookupFn]
 * @property {() => typeof import('../shared/ssrf-guard.js').pinnedProbe | undefined} [getProbeFn]
 * @property {() => import('./archive.js').ArchiveExecFileFn | undefined} [getArchiveExecFileFn]
 * @property {() => NodeJS.Platform} [getPlatform]
 * @property {() => string | undefined} [getHomeDir]
 * @property {() => ReturnType<import('./scheduler.js').DownloadScheduler['getStatus']> | null} [getSchedule]
 * @property {(cfg: import('./scheduler.js').DownloadScheduleConfig) => Promise<ReturnType<import('./scheduler.js').DownloadScheduler['getStatus']> & { ok: true }>} [setSchedule]
 * @property {(bytesPerSec: number) => void} [recordThroughputSample]
 */

/**
 * Normalises a URL for duplicate detection in `download_add_batch`.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeUrlForDedupe(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'magnet:') {
      const xt = u.searchParams.get('xt');
      return xt ? `magnet:${xt.toLowerCase()}` : trimmed.toLowerCase();
    }
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    return u.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Parses a suggested filename from an HTTP `Content-Disposition` header or URL path.
 *
 * @param {string | null} contentDisposition
 * @param {string} finalUrl
 * @returns {string | null}
 */
function extractSuggestedFilename(contentDisposition, finalUrl) {
  if (contentDisposition) {
    const extMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(contentDisposition);
    if (extMatch) {
      try {
        const decoded = path.basename(decodeURIComponent(extMatch[1].trim().replace(/^["']|["']$/g, '')));
        if (decoded && decoded !== '.' && decoded !== '..') return decoded;
      } catch {
        // Fall through to plain filename= parameter.
      }
    }
    const plainMatch = /filename\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^;\r\n]+))/i.exec(contentDisposition);
    const rawName = plainMatch ? (plainMatch[1] ?? plainMatch[2] ?? plainMatch[3] ?? '').trim() : '';
    if (rawName) {
      const base = path.basename(rawName);
      if (base && base !== '.' && base !== '..') return base;
    }
  }
  try {
    const parsed = new URL(finalUrl);
    const seg = decodeURIComponent(path.posix.basename(parsed.pathname));
    if (seg && seg !== '/' && seg !== '.' && seg !== '..') return seg;
  } catch {
    // Ignore invalid URL.
  }
  return null;
}

/**
 * Sanitises a download record returned by MDM `list()` when `redactUrlsInAudit` is enabled.
 *
 * @param {import('./mdm-client.js').MdmDownloadItem} item
 * @param {DownloadServiceSettings} settings
 * @returns {Record<string, unknown>}
 */
function formatDownloadItem(item, settings) {
  const redact = settings.redactUrlsInAudit !== false;
  return {
    id: item.id,
    name: item.name ?? '',
    url: typeof item.url === 'string' ? (redact ? sanitizeUrlForAudit(item.url) : item.url) : '',
    status: item.status ?? 'Unknown',
    size: typeof item.size === 'number' ? item.size : 0,
    downloaded: typeof item.downloaded === 'number' ? item.downloaded : 0,
    speed: typeof item.speed === 'number' ? item.speed : 0,
    left: typeof item.left === 'number' ? item.left : null,
    dir: item.dir ?? '',
    path: item.path ?? '',
    category: item.category ?? '',
    queue: item.queue ?? '',
    exists: item.exists ?? null,
    error: item.error ?? null,
  };
}

/**
 * Sleeps for `ms` milliseconds, rejecting immediately if `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepWithSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error('Wait aborted by caller.'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Wait aborted by caller.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Creates all 18 core and synthetic MCP tools for `LocalDownloadService`.
 *
 * @param {DownloadToolsDeps} deps
 * @returns {McpToolEntry[]}
 */
export function createDownloadTools(deps) {
  const pathOpts = () => ({
    platform: deps.getPlatform?.() ?? process.platform,
    homeDir: deps.getHomeDir?.(),
  });

  const urlOpts = (/** @type {boolean} */ resolveRedirects, /** @type {AbortSignal | undefined} */ signal) => ({
    lookupFn: deps.getLookupFn?.(),
    probeFn: deps.getProbeFn?.(),
    resolveRedirects,
    signal,
  });

  /**
   * Ensures MDM is running (or throws an actionable error) and returns the IPC client.
   */
  const requireRunningIpc = () => {
    const mgr = deps.getManager();
    if (mgr) {
      const snap = mgr.getSnapshot();
      if (snap.state !== 'running') {
        throw new Error(
          snap.lastError
            ? `Mister Download Manager is not running (state=${snap.state}): ${snap.lastError}`
            : `Mister Download Manager is not running (state=${snap.state}).`
        );
      }
    }
    return deps.getIpcClient();
  };

  /**
   * Shared single-download validation and IPC `add` implementation used by `download_add` and `download_and_wait`.
   *
   * @param {Record<string, unknown>} args
   * @param {any} ctx
   */
  const executeSingleAdd = async (args, ctx) => {
    const settings = deps.getSettings();
    const ipc = requireRunningIpc();

    const dirRes = resolveAllowedDownloadDir(typeof args.dir === 'string' ? args.dir : undefined, settings, pathOpts());
    if (!dirRes.ok) {
      throw new Error(dirRes.reason);
    }

    const nameRes = validateDownloadFilename(typeof args.name === 'string' ? args.name : undefined);
    if (!nameRes.ok) {
      throw new Error(nameRes.reason);
    }

    const urlCheck = await validateDownloadUrl(
      String(args.url ?? ''),
      settings,
      urlOpts(settings.blockInternalUrls !== false, ctx?.signal)
    );
    if (!urlCheck.ok) {
      throw new Error(urlCheck.reason);
    }

    const headerCheck = await validateCustomHeaders(
      {
        referer: typeof args.referer === 'string' ? args.referer : undefined,
        user_agent: typeof args.user_agent === 'string' ? args.user_agent : undefined,
      },
      settings,
      { lookupFn: deps.getLookupFn?.() }
    );
    if (!headerCheck.ok) {
      throw new Error(headerCheck.reason);
    }

    const needsDiskCheck = typeof settings.minFreeDiskBytes === 'number' && settings.minFreeDiskBytes > 0;
    /** @type {Awaited<ReturnType<typeof ipc.list>> | null} */
    let latestList = needsDiskCheck ? await ipc.list() : null;
    if (latestList) {
      const diskCheck = checkMinFreeDisk(latestList.free, settings);
      if (!diskCheck.ok) {
        throw new Error(diskCheck.reason);
      }
    }

    if (urlCheck.isMagnet || settings.requireApprovalForAdd) {
      if (!ctx?.requestApproval) {
        throw new Error('Operator approval queue is required for download_add.');
      }
      const approval = await ctx.requestApproval('download_add', {
        url: urlCheck.url,
        dir: dirRes.dir,
        ...(nameRes.name ? { name: nameRes.name } : {}),
        ...(urlCheck.isMagnet ? { protocol: 'magnet:' } : {}),
      });
      if (!approval?.approved) {
        throw new Error(`Approval denied for download_add${approval?.reason ? `: ${approval.reason}` : '.'}`);
      }
      const liveSettings = deps.getSettings();
      if (ctx?.getSecurity?.().readOnly || liveSettings.readOnly) {
        throw new Error('download_add blocked: Local Download entered Read-Only mode while awaiting approval.');
      }
      if (urlCheck.isMagnet && !liveSettings.allowTorrents) {
        throw new Error('download_add blocked: magnet downloads were disabled while awaiting approval.');
      }
      if (typeof liveSettings.minFreeDiskBytes === 'number' && liveSettings.minFreeDiskBytes > 0) {
        latestList = await ipc.list();
        const postDiskCheck = checkMinFreeDisk(latestList.free, liveSettings);
        if (!postDiskCheck.ok) {
          throw new Error(`download_add blocked after approval: ${postDiskCheck.reason}`);
        }
      }
    }

    const existingIds = new Set((latestList?.downloads ?? []).map((d) => d.id));
    const addRes = await ipc.add({
      url: urlCheck.url,
      dir: dirRes.dir,
      ...(nameRes.name ? { name: nameRes.name } : {}),
      ...(typeof args.category === 'string' && args.category ? { category: args.category } : {}),
      ...(typeof args.queue === 'string' && args.queue ? { queue: args.queue } : {}),
      ...(typeof args.checksum === 'string' && args.checksum ? { checksum: args.checksum } : {}),
      ...(headerCheck.referer ? { referer: headerCheck.referer } : {}),
      ...(headerCheck.user_agent ? { user_agent: headerCheck.user_agent } : {}),
      ...(typeof args.later === 'boolean' ? { later: args.later } : {}),
      silent: true,
    });

    let resolvedId = typeof addRes.id === 'number' && Number.isInteger(addRes.id) ? addRes.id : null;
    if (resolvedId === null) {
      const listAfter = await ipc.list().catch(() => null);
      if (listAfter) {
        const targetNorm = normalizeUrlForDedupe(urlCheck.url);
        const match =
          listAfter.downloads.find(
            (d) => !existingIds.has(d.id) && normalizeUrlForDedupe(d.url || '') === targetNorm
          ) ?? listAfter.downloads.find((d) => !existingIds.has(d.id));
        if (match) resolvedId = match.id;
      }
    }

    return {
      ok: true,
      id: resolvedId,
      url: settings.redactUrlsInAudit !== false ? sanitizeUrlForAudit(urlCheck.url) : urlCheck.url,
      dir: dirRes.dir,
      ...(nameRes.name ? { name: nameRes.name } : {}),
      queued: Boolean(args.later),
    };
  };

  /**
   * Shared polling wait helper used by `download_wait_for` and `download_and_wait`.
   *
   * @param {number[]} ids
   * @param {{ timeoutMs: number, pollIntervalMs: number, signal?: AbortSignal, reportProgress?: (p: number, t?: number, m?: string) => void }} opts
   */
  const waitForDownloads = async (ids, opts) => {
    const ipc = requireRunningIpc();
    const settings = deps.getSettings();
    const targetSet = new Set(ids);
    const deadline = Date.now() + opts.timeoutMs;
    /** @type {Map<number, Record<string, unknown>>} */
    const latestRecords = new Map();
    /** @type {Set<number>} */
    const emittedIds = new Set();
    const basePollMs = Math.max(10, Math.min(250, opts.pollIntervalMs));
    const maxPollMs = Math.min(2_000, Math.max(opts.pollIntervalMs, basePollMs * 8));
    let currentPollMs = basePollMs;
    let prevProgressSig = '';

    while (true) {
      if (opts.signal?.aborted) {
        throw new Error('Wait aborted by caller.');
      }

      const listRes = await ipc.list();
      let completedCount = 0;
      let totalDownloaded = 0;
      let totalSize = 0;

      for (const id of targetSet) {
        const found = listRes.downloads.find((d) => d.id === id);
        if (!found) {
          completedCount += 1;
          latestRecords.set(id, { id, status: 'Missing', error: 'Download ID no longer present in MDM list.' });
          continue;
        }
        const formatted = formatDownloadItem(found, settings);
        latestRecords.set(id, formatted);
        totalDownloaded += Number(formatted.downloaded ?? 0);
        totalSize += Number(formatted.size ?? 0);
        const statusStr = String(formatted.status);
        if (TERMINAL_DOWNLOAD_STATUSES.has(statusStr)) {
          completedCount += 1;
          if (!emittedIds.has(id) && (statusStr === 'Complete' || statusStr === 'Error')) {
            emittedIds.add(id);
            emitDownloadEvent(statusStr === 'Complete' ? 'download_complete' : 'download_failed', {
              id: String(id),
              ...(typeof formatted.url === 'string' ? { url: formatted.url } : {}),
              ...(typeof formatted.path === 'string' ? { outputPath: formatted.path } : {}),
              ...(typeof formatted.size === 'number' ? { bytes: formatted.size } : {}),
              ...(typeof formatted.error === 'string' ? { error: formatted.error } : {}),
            });
          }
        }
      }

      if (opts.reportProgress) {
        const pctMsg =
          totalSize > 0
            ? `${completedCount}/${targetSet.size} finished (${Math.round((totalDownloaded / totalSize) * 100)}%, ${listRes.speed} B/s)`
            : `${completedCount}/${targetSet.size} finished (${listRes.speed} B/s)`;
        opts.reportProgress(completedCount, targetSet.size, pctMsg);
      }

      if (completedCount >= targetSet.size) {
        const items = ids.map((id) => latestRecords.get(id) ?? { id, status: 'Unknown' });
        const allSucceeded = items.every((item) => item.status === 'Complete');
        return {
          completed: true,
          timedOut: false,
          allSucceeded,
          downloads: items,
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const items = ids.map((id) => latestRecords.get(id) ?? { id, status: 'Unknown' });
        return {
          completed: false,
          timedOut: true,
          allSucceeded: false,
          downloads: items,
        };
      }

      const progressSig = `${completedCount}:${totalDownloaded}`;
      if (progressSig !== prevProgressSig) {
        prevProgressSig = progressSig;
        currentPollMs = basePollMs;
      } else {
        currentPollMs = Math.min(maxPollMs, currentPollMs * 2);
      }
      await sleepWithSignal(Math.min(currentPollMs, remaining), opts.signal);
    }
  };

  /** @type {McpToolEntry[]} */
  return [
    // 1. download_status
    {
      name: 'download_status',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Returns Mister Download Manager state, version, active/queued/complete/error counts, total speed (bytes/s), free disk space, queues, categories, and download folder.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({}).strict(),
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          sidecarState: { type: 'string' },
          installed: { type: 'boolean' },
          cliAvailable: { type: 'boolean' },
          version: { type: ['string', 'null'] },
          defaultDownloadDir: { type: 'string' },
          counts: { type: 'object' },
          speedBytesPerSec: { type: 'number' },
          freeDiskBytes: { type: ['number', 'null'] },
          queues: { type: 'array', items: { type: 'string' } },
          categories: { type: 'array', items: { type: 'string' } },
          lastError: { type: ['string', 'null'] },
        },
      },
      handler: async () => {
        const settings = deps.getSettings();
        const mgr = deps.getManager();
        const snap = mgr?.getSnapshot() ?? null;
        const rootsInfo = resolveAllowedDownloadRoots(settings, pathOpts());
        const defaultDownloadDir = snap?.downloadDir || rootsInfo.defaultDir || '';

        const counts = { total: 0, downloading: 0, queued: 0, stopped: 0, complete: 0, error: 0 };
        let speedBytesPerSec = 0;
        /** @type {number | null} */
        let freeDiskBytes = null;
        /** @type {string[]} */
        let queues = [];
        /** @type {string[]} */
        let categories = [];

        if (!snap || snap.state === 'running') {
          try {
            const listRes = await deps.getIpcClient().list();
            counts.total = listRes.downloads.length;
            for (const d of listRes.downloads) {
              const st = String(d.status ?? '').toLowerCase();
              if (st === 'downloading') counts.downloading += 1;
              else if (st === 'queued') counts.queued += 1;
              else if (st === 'stopped') counts.stopped += 1;
              else if (st === 'complete') counts.complete += 1;
              else if (st === 'error') counts.error += 1;
            }
            speedBytesPerSec = listRes.speed;
            deps.recordThroughputSample?.(speedBytesPerSec);
            freeDiskBytes = listRes.free;
            queues = listRes.queues;
            categories = listRes.categories;
          } catch {
            // Return sidecar snapshot cleanly if IPC is momentarily unreachable.
          }
        }

        return {
          sidecarState: snap?.state ?? 'running',
          installed: snap?.installed ?? true,
          cliAvailable: Boolean(snap?.cliBin),
          version: snap?.version ?? null,
          defaultDownloadDir,
          counts,
          speedBytesPerSec,
          freeDiskBytes,
          queues,
          categories,
          lastError: snap?.lastError ?? snap?.configWarning ?? null,
        };
      },
    },

    // 2. download_list
    {
      name: 'download_list',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Lists downloads (newest first) with optional filters for id, status (Queued, Downloading, Stopped, Complete, Error), search text, category, queue, and limit (default 50, max 200).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.number().int().min(0).optional(),
          status: z.enum(['Queued', 'Downloading', 'Stopped', 'Complete', 'Error']).optional(),
          search: z.string().max(200).optional(),
          category: z.string().max(100).optional(),
          queue: z.string().max(100).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', minimum: 0 },
          status: { type: 'string', enum: ['Queued', 'Downloading', 'Stopped', 'Complete', 'Error'] },
          search: { type: 'string' },
          category: { type: 'string' },
          queue: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const settings = deps.getSettings();
        const ipc = requireRunningIpc();
        const listRes = await ipc.list();

        let items = [...listRes.downloads].reverse();
        if (typeof args.id === 'number') {
          items = items.filter((d) => d.id === args.id);
        }
        if (typeof args.status === 'string') {
          items = items.filter((d) => d.status === args.status);
        }
        if (typeof args.category === 'string' && args.category.trim()) {
          const cat = args.category.trim().toLowerCase();
          items = items.filter((d) => String(d.category ?? '').toLowerCase() === cat);
        }
        if (typeof args.queue === 'string' && args.queue.trim()) {
          const q = args.queue.trim().toLowerCase();
          items = items.filter((d) => String(d.queue ?? '').toLowerCase() === q);
        }
        if (typeof args.search === 'string' && args.search.trim()) {
          const needle = args.search.trim().toLowerCase();
          items = items.filter(
            (d) =>
              String(d.name ?? '')
                .toLowerCase()
                .includes(needle) ||
              String(d.url ?? '')
                .toLowerCase()
                .includes(needle)
          );
        }

        const totalMatched = items.length;
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        const sliced = items.slice(0, limit).map((item) => formatDownloadItem(item, settings));

        return {
          totalMatched,
          returned: sliced.length,
          speedBytesPerSec: listRes.speed,
          freeDiskBytes: listRes.free,
          downloads: sliced,
        };
      },
    },

    // 3. download_add
    {
      name: 'download_add',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Adds an HTTP(S), FTP(S), or magnet URL to Mister Download Manager (or queues with later=true). Enforces SSRF redirect checks, folder confinement, disk floor, and ApprovalQueue.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          url: z.string().min(1).max(8192),
          dir: z.string().min(1).max(1024).optional(),
          name: z.string().min(1).max(200).optional(),
          category: z.string().min(1).max(100).optional(),
          queue: z.string().min(1).max(100).optional(),
          checksum: z.string().min(1).max(256).optional(),
          referer: z.string().min(1).max(2048).optional(),
          user_agent: z.string().min(1).max(512).optional(),
          later: z.boolean().optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          dir: { type: 'string' },
          name: { type: 'string' },
          category: { type: 'string' },
          queue: { type: 'string' },
          checksum: { type: 'string' },
          referer: { type: 'string' },
          user_agent: { type: 'string' },
          later: { type: 'boolean' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => executeSingleAdd(args, ctx),
    },

    // 4. download_pause (Emergency Kill Switch — allowed in Read-Only mode & bypasses semaphore)
    {
      name: 'download_pause',
      category: 'write',
      requiredScope: 'download:write',
      readOnlyAllowed: true,
      description:
        'Pauses active downloads by numeric IDs (or all currently Downloading items when all=true). Remains allowed even when Read-Only Mode is ON as an emergency stop switch.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          ids: z.array(z.number().int().min(0)).min(1).max(200).optional(),
          all: z.boolean().optional(),
        })
        .strict()
        .refine((val) => (Array.isArray(val.ids) && val.ids.length > 0) || val.all === true, {
          message: 'Provide either non-empty "ids" or "all: true".',
        }),
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer', minimum: 0 } },
          all: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const ipc = requireRunningIpc();
        /** @type {number[]} */
        let targetIds = Array.isArray(args.ids) ? [...args.ids] : [];
        if (args.all === true) {
          const listRes = await ipc.list();
          const activeIds = listRes.downloads.filter((d) => d.status === 'Downloading').map((d) => d.id);
          targetIds = [...new Set([...targetIds, ...activeIds])];
        }
        if (targetIds.length === 0) {
          return { done: [], skipped: [] };
        }
        return ipc.act('pause', targetIds);
      },
    },

    // 5. download_resume
    {
      name: 'download_resume',
      category: 'write',
      requiredScope: 'download:write',
      description: 'Starts or resumes stopped, queued, or failed downloads by numeric IDs.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          ids: z.array(z.number().int().min(0)).min(1).max(200),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1 },
        },
        required: ['ids'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const ipc = requireRunningIpc();
        return ipc.act('start', /** @type {number[]} */ (args.ids));
      },
    },

    // 6. download_remove
    {
      name: 'download_remove',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Removes downloads by ID. Default delete_files=false removes only from MDM list; delete_files=true deletes downloaded files from disk and always requires ApprovalQueue confirmation.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          ids: z.array(z.number().int().min(0)).min(1).max(200),
          delete_files: z.boolean().optional(),
          pause_first: z.boolean().optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1 },
          delete_files: { type: 'boolean', default: false },
          pause_first: { type: 'boolean', default: false },
        },
        required: ['ids'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const ipc = requireRunningIpc();
        const ids = /** @type {number[]} */ (args.ids);
        const deleteFiles = args.delete_files === true;

        if (deleteFiles) {
          if (!ctx?.requestApproval) {
            throw new Error('Operator approval queue is required for download_remove with delete_files=true.');
          }
          const approval = await ctx.requestApproval('download_remove', {
            ids,
            delete_files: true,
          });
          if (!approval?.approved) {
            throw new Error(`Approval denied for download_remove${approval?.reason ? `: ${approval.reason}` : '.'}`);
          }
          if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
            throw new Error('download_remove blocked: Local Download entered Read-Only mode while awaiting approval.');
          }
        }

        if (args.pause_first === true) {
          await ipc.act('pause', ids).catch(() => {});
        }

        const res = await ipc.act(deleteFiles ? 'delete' : 'remove', ids);
        return { ...res, deletedFiles: deleteFiles };
      },
    },

    // 7. download_queue_control (`stop` allowed in Read-Only mode as a kill switch; `start` blocked)
    {
      name: 'download_queue_control',
      category: 'write',
      requiredScope: 'download:write',
      readOnlyAllowed: true,
      description:
        'Starts or stops an MDM download queue (action="start" or "stop"). Stopping a queue remains allowed in Read-Only Mode as an emergency kill switch.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          action: z.enum(['start', 'stop']),
          queue: z.string().min(1).max(100).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'stop'] },
          queue: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (args.action === 'start' && ctx?.getSecurity?.().readOnly) {
          throw new Error('Tool "download_queue_control" (action="start") is blocked in Read-Only mode.');
        }
        const ipc = requireRunningIpc();
        return ipc.queueControl(
          args.action === 'start' ? 'start_queue' : 'stop_queue',
          typeof args.queue === 'string' ? args.queue : undefined
        );
      },
    },

    // 8. download_inspect_video
    {
      name: 'download_inspect_video',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Inspects a video or playlist URL via MDM yt-dlp integration without downloading, returning available formats, resolutions, codecs, file sizes, and subtitles.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          url: z.string().min(1).max(2048),
          mode: z.enum(['video', 'playlist']).optional(),
          from: z.number().int().min(1).optional(),
          count: z.number().int().min(1).max(50).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          mode: { type: 'string', enum: ['video', 'playlist'], default: 'video' },
          from: { type: 'integer', minimum: 1 },
          count: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const settings = deps.getSettings();
        if (!settings.allowMediaInspect) {
          throw new Error(
            'Video/playlist inspection is disabled in Local Download settings (allowMediaInspect=false).'
          );
        }
        const urlCheck = await validateDownloadUrl(
          String(args.url ?? ''),
          { ...settings, allowFtp: false, allowTorrents: false },
          urlOpts(settings.blockInternalUrls !== false, ctx?.signal)
        );
        if (!urlCheck.ok) {
          throw new Error(urlCheck.reason);
        }

        const cli = deps.getCliClient();
        const mode = args.mode === 'playlist' ? 'playlist' : 'video';
        if (mode === 'playlist') {
          const entries = await cli.playlistInfo(urlCheck.url, {
            from: typeof args.from === 'number' ? args.from : undefined,
            count: typeof args.count === 'number' ? args.count : 20,
            signal: ctx?.signal,
          });
          return {
            mode: 'playlist',
            url: settings.redactUrlsInAudit !== false ? sanitizeUrlForAudit(urlCheck.url) : urlCheck.url,
            count: entries.length,
            entries,
          };
        }

        const info = await cli.videoInfo(urlCheck.url, { signal: ctx?.signal });
        return {
          mode: 'video',
          url: settings.redactUrlsInAudit !== false ? sanitizeUrlForAudit(urlCheck.url) : urlCheck.url,
          ...info,
        };
      },
    },

    // 9. download_inspect_torrent
    {
      name: 'download_inspect_torrent',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Inspects a magnet: URI or a .torrent file inside an allowed download directory, returning torrent name, info_hash, total size, and file list.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          source: z.string().min(1).max(8192),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string' },
        },
        required: ['source'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const settings = deps.getSettings();
        if (!settings.allowTorrents) {
          throw new Error('Torrent inspection is disabled in Local Download settings (allowTorrents=false).');
        }
        const rawSource = String(args.source ?? '').trim();
        /** @type {string} */
        let resolvedSource;
        let isMagnet = false;

        if (rawSource.toLowerCase().startsWith('magnet:')) {
          const mag = validateMagnetUrl(rawSource);
          if (!mag.ok) throw new Error(mag.reason);
          resolvedSource = mag.url;
          isMagnet = true;
        } else {
          if (!rawSource.toLowerCase().endsWith('.torrent')) {
            throw new Error(
              'Torrent source must be a magnet: URI or a .torrent file inside an allowed download folder.'
            );
          }
          const fileCheck = resolveAllowedDownloadFile(rawSource, settings, pathOpts());
          if (!fileCheck.ok) throw new Error(fileCheck.reason);
          resolvedSource = fileCheck.filePath;
        }

        const info = await deps.getCliClient().torrentInfo(resolvedSource, { signal: ctx?.signal });
        return {
          source:
            isMagnet && settings.redactUrlsInAudit !== false ? sanitizeUrlForAudit(resolvedSource) : resolvedSource,
          ...info,
        };
      },
    },

    // 10. download_probe_url (Synthetic #1)
    {
      name: 'download_probe_url',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Pre-flight SSRF-safe inspection of an HTTP(S) URL (HEAD + Range fallback), returning final URL, filename, MIME type, contentLength, resumable flag, and disk fit.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          url: z.string().min(1).max(2048),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const settings = deps.getSettings();
        const urlCheck = await validateDownloadUrl(
          String(args.url ?? ''),
          { ...settings, allowFtp: false, allowTorrents: false },
          urlOpts(true, ctx?.signal)
        );
        if (!urlCheck.ok) {
          throw new Error(urlCheck.reason);
        }

        const probe = urlCheck.probeResult;
        if (!probe) {
          throw new Error('Unable to probe URL metadata.');
        }

        /** @type {number | null} */
        let freeDiskBytes = null;
        const probeMgr = deps.getManager?.();
        if (!probeMgr || probeMgr.getSnapshot().state === 'running') {
          try {
            const listRes = await deps.getIpcClient().list();
            freeDiskBytes = listRes.free;
          } catch {
            // Optional when MDM is not running yet.
          }
        }

        const minFloor = typeof settings.minFreeDiskBytes === 'number' ? settings.minFreeDiskBytes : 0;
        const fitsOnDisk =
          probe.contentLength === null || freeDiskBytes === null
            ? null
            : freeDiskBytes >= probe.contentLength + Math.max(0, minFloor);

        return {
          finalUrl: settings.redactUrlsInAudit !== false ? sanitizeUrlForAudit(probe.finalUrl) : probe.finalUrl,
          status: probe.status,
          suggestedFilename: extractSuggestedFilename(probe.contentDisposition, probe.finalUrl),
          contentType: probe.contentType,
          contentLength: probe.contentLength,
          resumable: (probe.acceptRanges ?? '').toLowerCase() === 'bytes',
          etag: probe.etag,
          lastModified: probe.lastModified,
          freeDiskBytes,
          fitsOnDisk,
        };
      },
    },

    // 11. download_wait_for (Synthetic #2 — runs on _blockingLimiter in LocalDownloadService)
    {
      name: 'download_wait_for',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Waits for one or more download IDs to reach a terminal state (Complete, Error, Stopped), streaming MCP progress notifications until completion or timeout.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          ids: z.array(z.number().int().min(0)).min(1).max(50),
          timeout_ms: z.number().int().min(1_000).max(600_000).optional(),
          poll_interval_ms: z.number().int().min(500).max(30_000).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1, maxItems: 50 },
          timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, default: 120000 },
          poll_interval_ms: { type: 'integer', minimum: 500, maximum: 30000, default: 1000 },
        },
        required: ['ids'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const ids = [...new Set(/** @type {number[]} */ (args.ids))];
        const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 120_000;
        const pollIntervalMs = typeof args.poll_interval_ms === 'number' ? args.poll_interval_ms : 1_000;
        return waitForDownloads(ids, {
          timeoutMs,
          pollIntervalMs,
          signal: ctx?.signal,
          reportProgress: ctx?.reportProgress,
        });
      },
    },

    // 12. download_add_batch (Synthetic #3)
    {
      name: 'download_add_batch',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Adds up to 50 URLs (string or { url, name?, checksum? }) with shared defaults, SSRF/disk/dedupe checks, and post-batch ID resolution.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          urls: z
            .array(
              z.union([
                z.string().min(1).max(8192),
                z
                  .object({
                    url: z.string().min(1).max(8192),
                    name: z.string().min(1).max(200).optional(),
                    checksum: z.string().min(1).max(256).optional(),
                  })
                  .strict(),
              ])
            )
            .min(1)
            .max(50),
          dir: z.string().min(1).max(1024).optional(),
          category: z.string().min(1).max(100).optional(),
          queue: z.string().min(1).max(100).optional(),
          later: z.boolean().optional(),
          skip_existing: z.boolean().optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          urls: {
            type: 'array',
            items: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    url: { type: 'string' },
                    name: { type: 'string' },
                    checksum: { type: 'string' },
                  },
                  required: ['url'],
                  additionalProperties: false,
                },
              ],
            },
            minItems: 1,
            maxItems: 50,
          },
          dir: { type: 'string' },
          category: { type: 'string' },
          queue: { type: 'string' },
          later: { type: 'boolean' },
          skip_existing: { type: 'boolean', default: true },
        },
        required: ['urls'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const settings = deps.getSettings();
        const ipc = requireRunningIpc();
        const redact = settings.redactUrlsInAudit !== false;
        const skipExisting = args.skip_existing !== false;

        const dirRes = resolveAllowedDownloadDir(
          typeof args.dir === 'string' ? args.dir : undefined,
          settings,
          pathOpts()
        );
        if (!dirRes.ok) {
          throw new Error(dirRes.reason);
        }

        const listBefore = await ipc.list();
        deps.recordThroughputSample?.(listBefore.speed);
        const diskCheck = checkMinFreeDisk(listBefore.free, settings);
        if (!diskCheck.ok) {
          throw new Error(diskCheck.reason);
        }

        const existingIds = new Set(
          listBefore.downloads
            .map((d) => (typeof d.id === 'number' && Number.isInteger(d.id) ? d.id : null))
            .filter((id) => id !== null)
        );
        const existingNorms = new Set(
          listBefore.downloads
            .filter((d) => ACTIVE_DEDUPE_STATUSES.has(String(d.status ?? '')))
            .map((d) => normalizeUrlForDedupe(d.url || ''))
            .filter(Boolean)
        );

        const rawEntries = /** @type {Array<string | { url: string, name?: string, checksum?: string }>} */ (args.urls);
        /** @type {Array<{ rawUrl: string, validatedUrl: string, isMagnet: boolean, name?: string, checksum?: string }>} */
        const validItems = [];
        /** @type {Array<{ url: string, reason: string }>} */
        const blocked = [];

        const validationConcurrency = Math.min(6, Math.max(1, rawEntries.length));
        /** @type {Array<{ rawUrl: string, name?: string, checksum?: string, nameError?: string, check?: Awaited<ReturnType<typeof validateDownloadUrl>> }>} */
        const validationResults = new Array(rawEntries.length);
        let nextValIdx = 0;
        await Promise.all(
          Array.from({ length: validationConcurrency }, async () => {
            while (nextValIdx < rawEntries.length) {
              if (ctx?.signal?.aborted) {
                throw new Error('Request cancelled.');
              }
              const idx = nextValIdx;
              nextValIdx += 1;
              const entry = rawEntries[idx];
              const rawUrl = typeof entry === 'string' ? entry : entry.url;
              const rawName = typeof entry === 'object' && entry.name ? entry.name : undefined;
              const rawChecksum =
                typeof entry === 'object' && typeof entry.checksum === 'string' && entry.checksum.trim()
                  ? entry.checksum.trim()
                  : undefined;
              if (rawName !== undefined) {
                const nameCheck = validateDownloadFilename(rawName);
                if (!nameCheck.ok) {
                  validationResults[idx] = { rawUrl, nameError: nameCheck.reason };
                  continue;
                }
              }
              const check = await validateDownloadUrl(
                rawUrl,
                settings,
                urlOpts(settings.blockInternalUrls !== false, ctx?.signal)
              );
              if (!check.ok && /cancelled/i.test(check.reason) && ctx?.signal?.aborted) {
                throw new Error(check.reason);
              }
              validationResults[idx] = {
                rawUrl,
                ...(rawName !== undefined ? { name: rawName } : {}),
                ...(rawChecksum !== undefined ? { checksum: rawChecksum } : {}),
                check,
              };
            }
          })
        );
        for (const entry of validationResults) {
          if (!entry) continue;
          if (entry.nameError) {
            blocked.push({
              url: redact ? sanitizeUrlForAudit(entry.rawUrl) : entry.rawUrl,
              reason: entry.nameError,
            });
          } else if (!entry.check || !entry.check.ok) {
            blocked.push({
              url: redact ? sanitizeUrlForAudit(entry.rawUrl) : entry.rawUrl,
              reason: entry.check ? entry.check.reason : 'Validation failed.',
            });
          } else {
            validItems.push({
              rawUrl: entry.rawUrl,
              validatedUrl: entry.check.url,
              isMagnet: entry.check.isMagnet,
              ...(entry.name !== undefined ? { name: entry.name } : {}),
              ...(entry.checksum !== undefined ? { checksum: entry.checksum } : {}),
            });
          }
        }

        const hasMagnet = validItems.some((item) => item.isMagnet);
        if (validItems.length > 0 && (hasMagnet || settings.requireApprovalForAdd)) {
          if (!ctx?.requestApproval) {
            throw new Error('Operator approval queue is required for download_add_batch.');
          }
          const approval = await ctx.requestApproval('download_add_batch', {
            count: validItems.length,
            dir: dirRes.dir,
            urls: validItems.map((i) => i.validatedUrl),
            ...(hasMagnet ? { protocol: 'magnet:' } : {}),
          });
          if (!approval?.approved) {
            throw new Error(`Approval denied for download_add_batch${approval?.reason ? `: ${approval.reason}` : '.'}`);
          }
          if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
            throw new Error(
              'download_add_batch blocked: Local Download entered Read-Only mode while awaiting approval.'
            );
          }
          const liveSettings = deps.getSettings();
          if (hasMagnet && !liveSettings.allowTorrents) {
            throw new Error(
              'download_add_batch blocked: torrent/magnet downloads were disabled while awaiting approval.'
            );
          }
          /** @type {number | null} */
          let postFreeBytes = null;
          try {
            const postList = await ipc.list();
            if (typeof postList?.free === 'number' && Number.isFinite(postList.free)) {
              postFreeBytes = postList.free;
            }
          } catch {
            // Fall back to statfs below if IPC list fails.
          }
          if (postFreeBytes === null) {
            let probeDir = dirRes.dir;
            for (let i = 0; i < 64; i++) {
              try {
                const postDisk = await statfs(probeDir);
                postFreeBytes = Number(postDisk.bavail) * Number(postDisk.bsize);
                break;
              } catch {
                const parent = path.dirname(probeDir);
                if (!parent || parent === probeDir) break;
                probeDir = parent;
              }
            }
          }
          if (postFreeBytes !== null) {
            const postDiskCheck = checkMinFreeDisk(postFreeBytes, liveSettings);
            if (!postDiskCheck.ok) {
              throw new Error(postDiskCheck.reason);
            }
          }
        }

        /** @type {Array<{ url: string, id: number | null, _norm?: string }>} */
        const added = [];
        /** @type {Array<{ url: string }>} */
        const duplicates = [];
        /** @type {Array<{ url: string, error: string }>} */
        const errors = [];

        for (const item of validItems) {
          const displayUrl = redact ? sanitizeUrlForAudit(item.validatedUrl) : item.validatedUrl;
          const norm = normalizeUrlForDedupe(item.validatedUrl);
          if (skipExisting && existingNorms.has(norm)) {
            duplicates.push({ url: displayUrl });
            continue;
          }
          try {
            const res = await ipc.add({
              url: item.validatedUrl,
              dir: dirRes.dir,
              ...(item.name !== undefined ? { name: item.name } : {}),
              ...(item.checksum !== undefined ? { checksum: item.checksum } : {}),
              ...(typeof args.category === 'string' && args.category ? { category: args.category } : {}),
              ...(typeof args.queue === 'string' && args.queue ? { queue: args.queue } : {}),
              ...(typeof args.later === 'boolean' ? { later: args.later } : {}),
              silent: true,
            });
            existingNorms.add(norm);
            added.push({
              url: displayUrl,
              id: typeof res.id === 'number' && Number.isInteger(res.id) ? res.id : null,
              _norm: norm,
            });
          } catch (err) {
            errors.push({ url: displayUrl, error: err instanceof Error ? err.message : String(err) });
          }
        }

        if (added.some((a) => a.id === null)) {
          try {
            const listAfter = await ipc.list();
            deps.recordThroughputSample?.(listAfter.speed);
            /** @type {Map<string, number>} */
            const newIdByNorm = new Map();
            for (const d of listAfter.downloads) {
              if (typeof d.id !== 'number' || !Number.isInteger(d.id) || existingIds.has(d.id)) continue;
              const norm = normalizeUrlForDedupe(d.url || '');
              if (norm && !newIdByNorm.has(norm)) {
                newIdByNorm.set(norm, d.id);
              }
            }
            for (const a of added) {
              if (a.id === null && a._norm && newIdByNorm.has(a._norm)) {
                a.id = /** @type {number} */ (newIdByNorm.get(a._norm));
              }
            }
          } catch {
            // Keep null IDs if post-batch list diff fails transiently.
          }
        }

        return {
          dir: dirRes.dir,
          added: added.map(({ url, id }) => ({ url, id })),
          duplicates,
          blocked,
          errors,
        };
      },
    },

    // 13. download_and_wait (Synthetic #4 — runs on _blockingLimiter in LocalDownloadService)
    {
      name: 'download_and_wait',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Validates and adds a URL, streams progress until completion, and returns the final record. Aborting stops waiting without pausing unless pause_on_abort=true.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          url: z.string().min(1).max(8192),
          dir: z.string().min(1).max(1024).optional(),
          name: z.string().min(1).max(200).optional(),
          category: z.string().min(1).max(100).optional(),
          queue: z.string().min(1).max(100).optional(),
          checksum: z.string().min(1).max(256).optional(),
          referer: z.string().min(1).max(2048).optional(),
          user_agent: z.string().min(1).max(512).optional(),
          timeout_ms: z.number().int().min(1_000).max(600_000).optional(),
          poll_interval_ms: z.number().int().min(500).max(30_000).optional(),
          pause_on_abort: z.boolean().optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          dir: { type: 'string' },
          name: { type: 'string' },
          category: { type: 'string' },
          queue: { type: 'string' },
          checksum: { type: 'string' },
          referer: { type: 'string' },
          user_agent: { type: 'string' },
          timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, default: 120000 },
          poll_interval_ms: { type: 'integer', minimum: 500, maximum: 30000, default: 1000 },
          pause_on_abort: { type: 'boolean', default: false },
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const added = await executeSingleAdd({ ...args, later: false }, ctx);
        if (added.id === null) {
          throw new Error('Download was added to MDM, but its numeric download ID could not be resolved to wait on.');
        }

        const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 120_000;
        const pollIntervalMs = typeof args.poll_interval_ms === 'number' ? args.poll_interval_ms : 1_000;

        try {
          const waitRes = await waitForDownloads([added.id], {
            timeoutMs,
            pollIntervalMs,
            signal: ctx?.signal,
            reportProgress: ctx?.reportProgress,
          });
          const record = waitRes.downloads[0] ?? { id: added.id, status: 'Unknown' };
          return {
            ...record,
            completed: waitRes.completed,
            timedOut: waitRes.timedOut,
          };
        } catch (err) {
          if (args.pause_on_abort === true && ctx?.signal?.aborted) {
            await deps
              .getIpcClient()
              .act('pause', [added.id])
              .catch(() => {});
          }
          throw err;
        }
      },
    },

    // 14. download_retry_failed (Synthetic #5)
    {
      name: 'download_retry_failed',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Finds all downloads currently in Error state (optionally filtered by ids, category, or queue) and triggers resume/start on them in one call.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          ids: z.array(z.number().int().min(0)).max(200).optional(),
          category: z.string().min(1).max(100).optional(),
          queue: z.string().min(1).max(100).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer', minimum: 0 } },
          category: { type: 'string' },
          queue: { type: 'string' },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const ipc = requireRunningIpc();
        const listRes = await ipc.list();
        const filterIds = Array.isArray(args.ids) ? new Set(args.ids) : null;
        const catFilter =
          typeof args.category === 'string' && args.category.trim() ? args.category.trim().toLowerCase() : null;
        const queueFilter =
          typeof args.queue === 'string' && args.queue.trim() ? args.queue.trim().toLowerCase() : null;

        const failedItems = listRes.downloads.filter((d) => {
          if (d.status !== 'Error') return false;
          if (filterIds && !filterIds.has(d.id)) return false;
          if (catFilter && String(d.category ?? '').toLowerCase() !== catFilter) return false;
          if (queueFilter && String(d.queue ?? '').toLowerCase() !== queueFilter) return false;
          return true;
        });

        if (failedItems.length === 0) {
          return { retried: [], skipped: [], totalFailed: 0 };
        }

        const actRes = await ipc.act(
          'start',
          failedItems.map((d) => d.id)
        );
        return {
          retried: actRes.done,
          skipped: actRes.skipped,
          totalFailed: failedItems.length,
        };
      },
    },

    // 15. download_cleanup (Synthetic #6 — list-only, never deletes files on disk)
    {
      name: 'download_cleanup',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'List-only maintenance (never deletes disk files): removes MDM entries for completed, missing, or error downloads, with optional category filter and dry_run preview.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          mode: z.enum(['completed', 'missing', 'errors']),
          category: z.string().min(1).max(100).optional(),
          dry_run: z.boolean().optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['completed', 'missing', 'errors'] },
          category: { type: 'string' },
          dry_run: { type: 'boolean', default: false },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const ipc = requireRunningIpc();
        const settings = deps.getSettings();
        const listRes = await ipc.list();
        const catFilter =
          typeof args.category === 'string' && args.category.trim() ? args.category.trim().toLowerCase() : null;

        const matching = listRes.downloads.filter((d) => {
          if (catFilter && String(d.category ?? '').toLowerCase() !== catFilter) return false;
          if (args.mode === 'completed') return d.status === 'Complete';
          if (args.mode === 'missing') return d.status === 'Complete' && d.exists === false;
          if (args.mode === 'errors') return d.status === 'Error';
          return false;
        });

        const dryRun = args.dry_run === true;
        if (dryRun || matching.length === 0) {
          return {
            mode: args.mode,
            dryRun,
            matchedCount: matching.length,
            removed: [],
            skipped: [],
            items: matching.map((d) => formatDownloadItem(d, settings)),
          };
        }

        const actRes = await ipc.act(
          'remove',
          matching.map((d) => d.id)
        );
        return {
          mode: args.mode,
          dryRun: false,
          matchedCount: matching.length,
          removed: actRes.done,
          skipped: actRes.skipped,
        };
      },
    },

    // 16. download_video (Synthetic #7 — runs on _blockingLimiter in LocalDownloadService)
    {
      name: 'download_video',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Downloads video, audio, or subtitles via MDM yt-dlp/ffmpeg with quality presets or format selectors, streaming progress and enforcing allowMediaDownload, SSRF, disk, and folder rules.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          url: z.string().min(1).max(2048),
          quality: z.enum(VIDEO_QUALITIES).optional(),
          format: z.string().min(1).max(128).optional(),
          dir: z.string().min(1).max(1024).optional(),
          name: z.string().min(1).max(200).optional(),
          subs: z.string().min(1).max(128).optional(),
          auto_subs: z.boolean().optional(),
          embed_subs: z.boolean().optional(),
          split_chapters: z.boolean().optional(),
          container: z.enum(['mp4', 'mkv']).optional(),
          timeout_ms: z.number().int().min(5_000).max(3_600_000).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          quality: { type: 'string', enum: [...VIDEO_QUALITIES] },
          format: { type: 'string' },
          dir: { type: 'string' },
          name: { type: 'string' },
          subs: { type: 'string' },
          auto_subs: { type: 'boolean' },
          embed_subs: { type: 'boolean' },
          split_chapters: { type: 'boolean' },
          container: { type: 'string', enum: ['mp4', 'mkv'] },
          timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000, default: 900000 },
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const settings = deps.getSettings();
        if (!settings.allowMediaDownload) {
          throw new Error('Video/audio downloads are disabled in Local Download settings (allowMediaDownload=false).');
        }

        const urlCheck = await validateDownloadUrl(
          String(args.url ?? ''),
          { ...settings, allowFtp: false, allowTorrents: false },
          urlOpts(settings.blockInternalUrls !== false, ctx?.signal)
        );
        if (!urlCheck.ok) {
          throw new Error(urlCheck.reason);
        }

        const dirRes = resolveAllowedDownloadDir(
          typeof args.dir === 'string' ? args.dir : undefined,
          settings,
          pathOpts()
        );
        if (!dirRes.ok) {
          throw new Error(dirRes.reason);
        }

        const nameRes = validateDownloadFilename(typeof args.name === 'string' ? args.name : undefined);
        if (!nameRes.ok) {
          throw new Error(nameRes.reason);
        }

        // Check free disk space via MDM IPC, falling back to fs.statfs if IPC is unavailable.
        /** @type {number | null} */
        let freeBytes = null;
        const vidMgr = deps.getManager?.();
        if (!vidMgr || vidMgr.getSnapshot().state === 'running') {
          try {
            const listRes = await deps.getIpcClient().list();
            if (typeof listRes.free === 'number' && Number.isFinite(listRes.free)) {
              freeBytes = listRes.free;
            }
          } catch {
            // IPC may be offline for CLI-only video downloads; fall back to statfs below.
          }
        }
        if (freeBytes === null) {
          try {
            const fsStats = await statfs(dirRes.dir);
            freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
          } catch {
            // Ignore if directory does not exist yet or statfs is unsupported.
          }
        }
        if (freeBytes !== null) {
          const diskCheck = checkMinFreeDisk(freeBytes, settings);
          if (!diskCheck.ok) {
            throw new Error(diskCheck.reason);
          }
        }

        if (settings.requireApprovalForAdd) {
          if (!ctx?.requestApproval) {
            throw new Error('Operator approval queue is required for download_video.');
          }
          const approval = await ctx.requestApproval('download_video', {
            url: urlCheck.url,
            dir: dirRes.dir,
            ...(args.quality ? { quality: args.quality } : {}),
            ...(args.format ? { format: args.format } : {}),
          });
          if (!approval?.approved) {
            throw new Error(`Approval denied for download_video${approval?.reason ? `: ${approval.reason}` : '.'}`);
          }
          if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
            throw new Error('download_video blocked: Local Download entered Read-Only mode while awaiting approval.');
          }
          if (!deps.getSettings().allowMediaDownload) {
            throw new Error('download_video blocked: video downloads were disabled while awaiting approval.');
          }
        }

        const cli = deps.getCliClient();
        const result = await cli.videoGet(
          urlCheck.url,
          {
            ...(typeof args.quality === 'string' ? { quality: args.quality } : {}),
            ...(typeof args.format === 'string' ? { format: args.format } : {}),
            dir: dirRes.dir,
            ...(nameRes.name ? { name: nameRes.name } : {}),
            ...(typeof args.subs === 'string' ? { subs: args.subs } : {}),
            ...(typeof args.auto_subs === 'boolean' ? { auto_subs: args.auto_subs } : {}),
            ...(typeof args.embed_subs === 'boolean' ? { embed_subs: args.embed_subs } : {}),
            ...(typeof args.split_chapters === 'boolean' ? { split_chapters: args.split_chapters } : {}),
            ...(args.container === 'mp4' || args.container === 'mkv' ? { container: args.container } : {}),
          },
          {
            signal: ctx?.signal,
            timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : 900_000,
            onProgress: (ev) => {
              if (!ctx?.reportProgress) return;
              const pct = typeof ev.percent === 'number' && Number.isFinite(ev.percent) ? ev.percent : 0;
              const note =
                typeof ev.note === 'string'
                  ? ev.note
                  : typeof ev.message === 'string'
                    ? ev.message
                    : typeof ev.event === 'string'
                      ? ev.event
                      : 'Downloading media...';
              ctx.reportProgress(pct, 100, note);
            },
          }
        );

        const displayUrl = settings.redactUrlsInAudit !== false ? sanitizeUrlForAudit(urlCheck.url) : urlCheck.url;
        emitDownloadEvent('download_complete', {
          id:
            typeof result?.id === 'string' || typeof result?.id === 'number'
              ? String(result.id)
              : `video:${Date.now()}`,
          url: displayUrl,
          ...(typeof result?.outputPath === 'string'
            ? { outputPath: result.outputPath }
            : typeof result?.filePath === 'string'
              ? { outputPath: result.filePath }
              : {}),
        });
        return {
          ok: true,
          url: displayUrl,
          dir: dirRes.dir,
          ...result,
        };
      },
    },

    // 17. download_inspect_archive (Synthetic #8)
    {
      name: 'download_inspect_archive',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Inspects a completed .zip, .tar, .tar.gz, or .tgz download by ID without extracting, reporting entry count, uncompressed byte total, entries, and any Zip-Slip/symlink security issues.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.number().int().min(0),
          max_entries: z.number().int().min(1).max(500).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', minimum: 0 },
          max_entries: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
        },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const settings = deps.getSettings();
        const ipc = requireRunningIpc();
        const listRes = await ipc.list();
        const item = listRes.downloads.find((d) => d.id === args.id);
        if (!item) {
          throw new Error(`Download ID ${args.id} was not found.`);
        }
        if (item.status !== 'Complete') {
          throw new Error(`Download ID ${args.id} is not complete (status=${item.status ?? 'Unknown'}).`);
        }
        if (item.exists === false || !item.path) {
          throw new Error(`Downloaded file for ID ${args.id} does not exist on disk.`);
        }

        const fileCheck = resolveAllowedDownloadFile(item.path, settings, pathOpts());
        if (!fileCheck.ok) {
          throw new Error(fileCheck.reason);
        }

        const inspected = await listArchiveEntries(fileCheck.filePath, {
          execFileFn: deps.getArchiveExecFileFn?.(),
          maxEntries: typeof args.max_entries === 'number' ? args.max_entries : 200,
        });

        return {
          id: item.id,
          name: item.name ?? path.basename(fileCheck.filePath),
          ...inspected,
        };
      },
    },

    // 18. download_extract_archive (Synthetic #9 — always ApprovalQueue-gated)
    {
      name: 'download_extract_archive',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Extracts a completed .zip/.tar/.tar.gz/.tgz download into an allowed subfolder after rejecting Zip-Slip/Tar-Slip, symlinks, hardlinks, and zip bombs. Requires ApprovalQueue approval.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.number().int().min(0),
          dest_dir: z.string().min(1).max(1024).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', minimum: 0 },
          dest_dir: { type: 'string' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const settings = deps.getSettings();
        if (!settings.allowArchiveExtract) {
          throw new Error('Archive extraction is disabled in Local Download settings (allowArchiveExtract=false).');
        }

        const ipc = requireRunningIpc();
        const listRes = await ipc.list();
        const item = listRes.downloads.find((d) => d.id === args.id);
        if (!item) {
          throw new Error(`Download ID ${args.id} was not found.`);
        }
        if (item.status !== 'Complete') {
          throw new Error(`Download ID ${args.id} is not complete (status=${item.status ?? 'Unknown'}).`);
        }
        if (item.exists === false || !item.path) {
          throw new Error(`Downloaded file for ID ${args.id} does not exist on disk.`);
        }

        const fileCheck = resolveAllowedDownloadFile(item.path, settings, pathOpts());
        if (!fileCheck.ok) {
          throw new Error(fileCheck.reason);
        }

        // Default extraction target: clean subfolder named after archive stem next to the archive.
        const baseName = path.basename(fileCheck.filePath).replace(/\.(?:tar\.gz|tgz|zip|tar)$/i, '') || 'extracted';
        const defaultTarget = path.join(path.dirname(fileCheck.filePath), `${baseName}-extracted`);
        const targetDirRes = resolveAllowedDownloadDir(
          typeof args.dest_dir === 'string' ? args.dest_dir : defaultTarget,
          settings,
          pathOpts()
        );
        if (!targetDirRes.ok) {
          throw new Error(targetDirRes.reason);
        }

        if (!ctx?.requestApproval) {
          throw new Error('Operator approval queue is required for download_extract_archive.');
        }
        const approval = await ctx.requestApproval('download_extract_archive', {
          id: item.id,
          archive: path.basename(fileCheck.filePath),
          dest_dir: targetDirRes.dir,
        });
        if (!approval?.approved) {
          throw new Error(
            `Approval denied for download_extract_archive${approval?.reason ? `: ${approval.reason}` : '.'}`
          );
        }
        if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
          throw new Error(
            'download_extract_archive blocked: Local Download entered Read-Only mode while awaiting approval.'
          );
        }
        if (!deps.getSettings().allowArchiveExtract) {
          throw new Error('download_extract_archive blocked: archive extraction was disabled while awaiting approval.');
        }

        const extracted = await extractArchiveSafely(fileCheck.filePath, targetDirRes.dir, {
          execFileFn: deps.getArchiveExecFileFn?.(),
          maxEntries: DEFAULT_MAX_ARCHIVE_ENTRIES,
          maxTotalBytes: DEFAULT_MAX_ARCHIVE_BYTES,
          signal: ctx?.signal,
        });

        return {
          ok: true,
          id: item.id,
          ...extracted,
        };
      },
    },

    // 18. download_probe_batch
    {
      name: 'download_probe_batch',
      category: 'read',
      requiredScope: 'download:read',
      description:
        'Concurrently probe up to 20 HTTP(S) URLs with SSRF protection, returning metadata per URL plus cumulative byte size and disk fit check.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          urls: z.array(z.string().min(1).max(2048)).min(1).max(20),
          concurrency: z.number().int().min(1).max(6).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
          concurrency: { type: 'integer', minimum: 1, maximum: 6, default: 4 },
        },
        required: ['urls'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const settings = deps.getSettings();
        const rawUrls = /** @type {string[]} */ (args.urls);
        const concurrency = Math.min(6, Math.max(1, Number(args.concurrency) || 4));
        const redact = settings.redactUrlsInAudit !== false;

        /** @type {number | null} */
        let freeDiskBytes = null;
        const probeMgr = deps.getManager?.();
        if (!probeMgr || probeMgr.getSnapshot().state === 'running') {
          try {
            const listRes = await deps.getIpcClient().list();
            freeDiskBytes = listRes.free;
          } catch {
            // Optional when MDM is not running yet.
          }
        }

        /** @type {Array<Record<string, unknown>>} */
        const results = new Array(rawUrls.length);
        let nextIdx = 0;
        await Promise.all(
          Array.from({ length: Math.min(concurrency, rawUrls.length) }, async () => {
            while (nextIdx < rawUrls.length) {
              if (ctx?.signal?.aborted) throw new Error('Request cancelled.');
              const idx = nextIdx;
              nextIdx += 1;
              const rawUrl = rawUrls[idx];
              const displayUrl = redact ? sanitizeUrlForAudit(rawUrl) : rawUrl;
              const check = await validateDownloadUrl(
                rawUrl,
                { ...settings, allowFtp: false, allowTorrents: false },
                urlOpts(true, ctx?.signal)
              );
              if (!check.ok) {
                results[idx] = { url: displayUrl, ok: false, error: check.reason };
                continue;
              }
              const probe = check.probeResult;
              if (!probe) {
                results[idx] = { url: displayUrl, ok: false, error: 'Unable to probe URL metadata.' };
                continue;
              }
              results[idx] = {
                url: displayUrl,
                ok: true,
                finalUrl: redact ? sanitizeUrlForAudit(probe.finalUrl) : probe.finalUrl,
                status: probe.status,
                suggestedFilename: extractSuggestedFilename(probe.contentDisposition, probe.finalUrl),
                contentType: probe.contentType,
                contentLength: probe.contentLength,
                resumable: (probe.acceptRanges ?? '').toLowerCase() === 'bytes',
              };
            }
          })
        );

        let okCount = 0;
        let failedCount = 0;
        let knownTotalBytes = 0;
        let hasUnknownSize = false;
        for (const r of results) {
          if (r?.ok) {
            okCount += 1;
            if (typeof r.contentLength === 'number') knownTotalBytes += r.contentLength;
            else hasUnknownSize = true;
          } else {
            failedCount += 1;
          }
        }
        const minFloor = typeof settings.minFreeDiskBytes === 'number' ? settings.minFreeDiskBytes : 0;
        const fitsOnDisk =
          freeDiskBytes === null || okCount === 0 ? null : freeDiskBytes >= knownTotalBytes + Math.max(0, minFloor);

        return {
          results,
          okCount,
          failedCount,
          knownTotalBytes,
          hasUnknownSize,
          freeDiskBytes,
          fitsOnDisk,
        };
      },
    },

    // 19. download_control_batch
    {
      name: 'download_control_batch',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Execute multiple download control operations (pause, resume, remove) in one MCP call, with a single batched approval when delete_files=true.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          operations: z
            .array(
              z
                .object({
                  action: z.enum(['pause', 'resume', 'remove']),
                  ids: z.array(z.number().int().min(0)).min(1).max(200),
                  delete_files: z.boolean().optional(),
                  pause_first: z.boolean().optional(),
                })
                .strict()
            )
            .min(1)
            .max(12),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          operations: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['pause', 'resume', 'remove'] },
                ids: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1 },
                delete_files: { type: 'boolean', default: false },
                pause_first: { type: 'boolean', default: false },
              },
              required: ['action', 'ids'],
            },
          },
        },
        required: ['operations'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const ipc = requireRunningIpc();
        const operations =
          /** @type {Array<{ action: 'pause' | 'resume' | 'remove', ids: number[], delete_files?: boolean, pause_first?: boolean }>} */ (
            args.operations
          );
        const destructiveOps = operations.filter((op) => op.action === 'remove' && op.delete_files === true);
        if (destructiveOps.length > 0) {
          if (!ctx?.requestApproval) {
            throw new Error('Operator approval queue is required for download_control_batch when delete_files=true.');
          }
          const approval = await ctx.requestApproval('download_control_batch', {
            deleteIds: destructiveOps.flatMap((op) => op.ids),
            operationCount: operations.length,
          });
          if (!approval?.approved) {
            throw new Error(
              `Approval denied for download_control_batch${approval?.reason ? `: ${approval.reason}` : '.'}`
            );
          }
          if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
            throw new Error(
              'download_control_batch blocked: Local Download entered Read-Only mode while awaiting approval.'
            );
          }
        }

        /** @type {Array<Record<string, unknown>>} */
        const results = [];
        let succeeded = 0;
        let failed = 0;
        for (let i = 0; i < operations.length; i += 1) {
          const op = operations[i];
          try {
            if (op.action === 'pause') {
              const res = await ipc.act('pause', op.ids);
              succeeded += 1;
              results.push({ index: i, action: 'pause', ids: op.ids, ok: true, ...res });
            } else if (op.action === 'resume') {
              const res = await ipc.act('start', op.ids);
              succeeded += 1;
              results.push({ index: i, action: 'resume', ids: op.ids, ok: true, ...res });
            } else {
              const deleteFiles = op.delete_files === true;
              if (op.pause_first === true) {
                await ipc.act('pause', op.ids).catch(() => {});
              }
              const res = await ipc.act(deleteFiles ? 'delete' : 'remove', op.ids);
              succeeded += 1;
              results.push({ index: i, action: 'remove', ids: op.ids, deletedFiles: deleteFiles, ok: true, ...res });
            }
          } catch (err) {
            failed += 1;
            results.push({
              index: i,
              action: op.action,
              ids: op.ids,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        return { results, succeeded, failed };
      },
    },
    {
      name: 'download_schedule_set',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Configure active download time-window scheduling enforced via croner calling queueControl(start_queue | stop_queue).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          start_hour: { type: 'integer', minimum: 0, maximum: 23 },
          end_hour: { type: 'integer', minimum: 0, maximum: 23 },
          timezone: { type: 'string', maxLength: 64 },
        },
        required: ['enabled'],
      },
      zodSchema: z
        .object({
          enabled: z.boolean(),
          start_hour: z.number().int().min(0).max(23).optional(),
          end_hour: z.number().int().min(0).max(23).optional(),
          timezone: z.string().max(64).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
          throw new Error('Read-Only Mode is active. download_schedule_set is blocked.');
        }
        const cfg = validateDownloadSchedule({
          enabled: Boolean(args.enabled),
          ...(args.start_hour !== undefined ? { startHour: Number(args.start_hour) } : {}),
          ...(args.end_hour !== undefined ? { endHour: Number(args.end_hour) } : {}),
          ...(typeof args.timezone === 'string' ? { timezone: args.timezone } : {}),
        });
        if (!deps.setSchedule) {
          throw new Error('Download scheduler is not wired for this service instance.');
        }
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'download_schedule_set',
          summary: {
            enabled: cfg.enabled,
            startHour: cfg.startHour,
            endHour: cfg.endHour,
            timezone: cfg.timezone,
          },
          getReadOnly: () => Boolean(ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly),
        });
        return deps.setSchedule({
          enabled: cfg.enabled,
          ...(cfg.startHour !== null ? { startHour: cfg.startHour } : {}),
          ...(cfg.endHour !== null ? { endHour: cfg.endHour } : {}),
          timezone: cfg.timezone,
        });
      },
    },
    {
      name: 'download_throttle_set',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Set dynamic download bandwidth throttle in bytes per second (currently UNSUPPORTED by the MDM sidecar IPC).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          max_bytes_per_sec: { type: 'integer', minimum: 0 },
        },
        required: ['max_bytes_per_sec'],
      },
      zodSchema: z
        .object({
          max_bytes_per_sec: z.number().int().min(0),
        })
        .strict(),
      handler: async (_args, ctx) => {
        if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
          throw new Error('Read-Only Mode is active. download_throttle_set is blocked.');
        }
        const err = new Error(
          'UNSUPPORTED: download_throttle_set is not supported because the Mister Download Manager sidecar does not expose a bandwidth throttle IPC endpoint.'
        );
        /** @type {Error & { code?: string }} */ (err).code = 'UNSUPPORTED';
        throw err;
      },
    },
    {
      name: 'download_transcribe',
      category: 'write',
      requiredScope: 'download:write',
      description:
        'Opt-in local audio/video transcription via locally installed whisper/whisper-cli binary (never auto-downloads binaries or models).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file_path: { type: 'string', minLength: 1 },
          format: { type: 'string', enum: ['txt', 'srt', 'vtt'] },
          binary: { type: 'string', enum: ['whisper', 'whisper-cli'] },
        },
        required: ['file_path'],
      },
      zodSchema: z
        .object({
          file_path: z.string().min(1),
          format: z.enum(['txt', 'srt', 'vtt']).optional(),
          binary: z.enum(['whisper', 'whisper-cli']).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly) {
          throw new Error('Read-Only Mode is active. download_transcribe is blocked.');
        }
        const settings = deps.getSettings();
        const resolved = resolveAllowedDownloadFile(String(args.file_path || ''), settings, pathOpts());
        if (!resolved.ok) throw new Error(resolved.reason);
        const resolvedFile = resolved.filePath;
        const format = args.format === 'srt' || args.format === 'vtt' ? args.format : 'txt';
        const binary = args.binary === 'whisper-cli' ? 'whisper-cli' : 'whisper';

        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'download_transcribe',
          summary: { filePath: resolvedFile, binary, format },
          getReadOnly: () => Boolean(ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly),
          revalidate: () => {
            const rechecked = resolveAllowedDownloadFile(resolvedFile, deps.getSettings(), pathOpts());
            if (!rechecked.ok) {
              throw new Error(`download_transcribe blocked after approval: ${rechecked.reason}`);
            }
          },
        });

        try {
          const { stdout } = await execFileAsync(
            binary,
            [resolvedFile, '--output_format', format, '--output_dir', path.dirname(resolvedFile)],
            {
              shell: false,
              windowsHide: true,
              env: buildMinimalSubprocessEnv(),
              timeout: 120_000,
              maxBuffer: 2 * 1024 * 1024,
              signal: ctx?.signal,
            }
          );
          return { ok: true, filePath: resolvedFile, format, binary, output: String(stdout || '').slice(0, 16 * 1024) };
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') {
            throw new Error(
              `Local transcription binary "${binary}" is not installed on PATH. Install whisper/whisper-cli locally to use download_transcribe.`
            );
          }
          throw err;
        }
      },
    },

    // download_verify_checksum
    {
      name: 'download_verify_checksum',
      category: 'read',
      requiredScope: 'download:read',
      readOnlyAllowed: true,
      description:
        'Stream a file inside the allowed download directory, compute its sha256, sha512, or md5 hash, and compare it timing-safely against an expected checksum.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          file_path: z.string().min(1),
          expected: z.string().min(1),
          algorithm: z.enum(['sha256', 'sha512', 'md5']).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file inside the allowed download directory.' },
          expected: { type: 'string', description: 'Expected hex digest to verify against.' },
          algorithm: {
            type: 'string',
            enum: ['sha256', 'sha512', 'md5'],
            default: 'sha256',
            description: 'Hash algorithm (default: sha256).',
          },
        },
        required: ['file_path', 'expected'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const settings = deps.getSettings();
        const resolved = resolveAllowedDownloadFile(String(args.file_path || ''), settings, pathOpts());
        if (!resolved.ok) throw new Error(resolved.reason);

        const algorithm = args.algorithm === 'sha512' || args.algorithm === 'md5' ? args.algorithm : 'sha256';
        const expected = String(args.expected || '')
          .trim()
          .toLowerCase();
        const hash = createHash(algorithm);
        let bytes = 0;

        await new Promise((resolve, reject) => {
          const stream = createReadStream(resolved.filePath);
          stream.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buf.length;
            hash.update(buf);
          });
          stream.on('end', () => resolve(undefined));
          stream.on('error', reject);
        });

        const actual = hash.digest('hex').toLowerCase();
        const actualBuf = Buffer.from(actual, 'utf8');
        const expectedBuf = Buffer.from(expected, 'utf8');
        const match = actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);

        return {
          match,
          algorithm,
          actual,
          expected,
          filePath: resolved.filePath,
          bytes,
        };
      },
    },
  ];
}
