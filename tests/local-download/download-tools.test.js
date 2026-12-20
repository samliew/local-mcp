// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  extractArchiveSafely,
  listArchiveEntries,
  parseTarVerboseLine,
  validateArchiveEntryPath,
} from '../../src/local-download/archive.js';
import { MdmCliClient } from '../../src/local-download/mdm-client.js';
import {
  checkMinFreeDisk,
  resolveAllowedDownloadDir,
  resolveAllowedDownloadFile,
  resolveAllowedDownloadRoots,
  sanitizeDownloadArgsForAudit,
  sanitizeUrlForAudit,
  validateCustomHeaders,
  validateDownloadFilename,
  validateDownloadUrl,
} from '../../src/local-download/policy.js';
import { LocalDownloadService } from '../../src/local-download/service.js';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { generateOpenApiSpec } from '../../src/shared/openapi-generator.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';

/**
 * Builds a minimal mock `MdmIpcClient` + `MdmManager` harness for testing all 19 tools.
 *
 * @param {{
 *   downloads?: Array<Record<string, unknown>>,
 *   free?: number,
 *   queues?: string[],
 *   categories?: string[],
 * }} [initial]
 */
function createMockMdmHarness(initial = {}) {
  let nextId = 100;
  /** @type {Array<Record<string, unknown>>} */
  const downloads = [...(initial.downloads ?? [])];
  const state = {
    free: initial.free ?? 20 * 1024 * 1024 * 1024,
    speed: 1024,
    queues: initial.queues ?? ['main', 'night'],
    categories: initial.categories ?? ['Compressed', 'Video'],
  };
  /** @type {Array<{ method: string, args: unknown[] }>} */
  const calls = [];

  const ipcClient = /** @type {any} */ ({
    list: async () => {
      calls.push({ method: 'list', args: [] });
      return {
        downloads: downloads.map((d) => ({ ...d })),
        speed: state.speed,
        queues: [...state.queues],
        categories: [...state.categories],
        free: state.free,
      };
    },
    add: async (/** @type {Record<string, unknown>} */ params) => {
      calls.push({ method: 'add', args: [params] });
      const id = nextId++;
      downloads.push({
        id,
        url: params.url,
        name: params.name || 'download.bin',
        dir: params.dir || '/dl',
        path: path.join(String(params.dir || '/dl'), String(params.name || 'download.bin')),
        status: params.later ? 'Queued' : 'Downloading',
        size: 1000,
        downloaded: 0,
        speed: 0,
        category: params.category || '',
        queue: params.queue || 'main',
        exists: true,
        error: null,
      });
      return { ok: true, id };
    },
    act: async (/** @type {string} */ action, /** @type {number[]} */ ids) => {
      calls.push({ method: 'act', args: [action, ids] });
      /** @type {number[]} */
      const done = [];
      /** @type {Array<{ id: number, why: string }>} */
      const skipped = [];
      for (const id of ids) {
        const idx = downloads.findIndex((d) => d.id === id);
        if (idx === -1) {
          skipped.push({ id, why: 'not-found' });
          continue;
        }
        if (action === 'pause') downloads[idx].status = 'Stopped';
        else if (action === 'start') downloads[idx].status = 'Downloading';
        else if (action === 'remove' || action === 'delete') downloads.splice(idx, 1);
        done.push(id);
      }
      return { done, skipped };
    },
    queueControl: async (/** @type {string} */ action, /** @type {string | undefined} */ queue) => {
      calls.push({ method: 'queueControl', args: [action, queue] });
      return { done: [1], skipped: [] };
    },
  });

  const mdmManager = /** @type {any} */ ({
    getSnapshot: () => ({
      state: 'running',
      enabled: true,
      installed: true,
      version: '0.6.0',
      appBin: '/bin/mdm',
      cliBin: '/bin/mdm-cli',
      pid: 12345,
      ipcPort: 54321,
      dataDir: '/tmp/mdm-data',
      downloadDir: '/tmp/downloads',
      downloadDirValid: true,
      configWarning: null,
      lastError: null,
      restartCount: 0,
    }),
    getSettings: () => ({ ...DEFAULT_DOWNLOAD_SETTINGS }),
    getIpcClient: () => ipcClient,
    getCliClient: () => null,
    start: async () => {},
    stop: async () => {},
  });

  return { downloads, state, calls, ipcClient, mdmManager };
}

describe('Local Download Phase 3: policy.js guardrails', () => {
  it('blocks SSRF URLs, 302 redirects to loopback/metadata, private FTP hosts, embedded credentials, and disallowed protocols', async () => {
    const base = { ...DEFAULT_DOWNLOAD_SETTINGS };
    const publicLookup = /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]);
    const privateLookup = /** @type {any} */ (async () => [{ address: '10.0.0.42', family: 4 }]);

    const loopbackTarget = ['http', '://', '127.0.0.1', ':8080/secret.zip'].join('');
    const metadataTarget = ['http', '://', '169.254.', '169.254/latest/meta-data/'].join('');

    // 1. Direct loopback & metadata blocked
    const rLoop = await validateDownloadUrl(loopbackTarget, base, { lookupFn: publicLookup });
    assert.equal(rLoop.ok, false);
    const rMeta = await validateDownloadUrl(metadataTarget, base, { lookupFn: publicLookup });
    assert.equal(rMeta.ok, false);

    // 2. DNS rebinding to RFC1918 blocked
    const rDns = await validateDownloadUrl('https://evil.downloads.test/payload.bin', base, {
      lookupFn: privateLookup,
    });
    assert.equal(rDns.ok, false);

    // 3. 302 redirect to loopback blocked during redirect pre-resolution
    const rRedirect = await validateDownloadUrl('https://cdn.downloads.test/redirect', base, {
      lookupFn: publicLookup,
      resolveRedirects: true,
      probeFn: async () => ({
        finalUrl: loopbackTarget,
        status: 200,
        contentType: 'application/json',
        contentDisposition: null,
        contentLength: 100,
        acceptRanges: 'bytes',
        etag: null,
        lastModified: null,
      }),
    });
    assert.equal(rRedirect.ok, false);

    // 4. Embedded URL credentials blocked
    const rCreds = await validateDownloadUrl('https://user:pass@cdn.downloads.test/file.zip', base, {
      lookupFn: publicLookup,
    });
    assert.equal(rCreds.ok, false);

    // 5. file:// blocked, ftp:// gated by allowFtp + private IP check, magnet: gated by allowTorrents
    assert.equal((await validateDownloadUrl('file:///etc/passwd', base)).ok, false);
    assert.equal((await validateDownloadUrl('ftp://ftp.downloads.test/pub/iso.img', base)).ok, false);
    const privateFtp = ['ftp', '://', '192.168.', '1.5/pub/iso.img'].join('');
    assert.equal(
      (await validateDownloadUrl(privateFtp, { ...base, allowFtp: true }, { lookupFn: publicLookup })).ok,
      false
    );
    assert.equal(
      (
        await validateDownloadUrl(
          'ftp://ftp.downloads.test/pub/iso.img',
          { ...base, allowFtp: true },
          { lookupFn: publicLookup }
        )
      ).ok,
      true
    );

    const validMagnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Test';
    assert.equal((await validateDownloadUrl(validMagnet, base)).ok, false);
    assert.equal((await validateDownloadUrl(validMagnet, { ...base, allowTorrents: true })).ok, true);
  });

  it('enforces directory confinement, symlink escape checks, filename rules, disk floor, and audit URL redaction', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dl-policy-'));
    const dlDir = path.join(tmpRoot, 'Downloads');
    const outsideDir = path.join(tmpRoot, 'Outside');
    await mkdir(dlDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    try {
      const settings = { ...DEFAULT_DOWNLOAD_SETTINGS, defaultDownloadDir: dlDir };

      // Valid subdir inside defaultDownloadDir
      const okSub = resolveAllowedDownloadDir(path.join(dlDir, 'SubFolder'), settings, { homeDir: tmpRoot });
      assert.equal(okSub.ok, true);

      // Traversal outside allowed roots blocked
      const esc = resolveAllowedDownloadDir(path.join(dlDir, '..', 'Outside'), settings, { homeDir: tmpRoot });
      assert.equal(esc.ok, false);

      // Symlink escape inside dlDir pointing to outsideDir blocked (skip on non-elevated Windows if EPERM)
      let symlinkCreated = false;
      const linkPath = path.join(dlDir, 'escape-link');
      try {
        await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkCreated = true;
      } catch {
        // Ignore if OS blocks symlink creation without privileges.
      }
      if (symlinkCreated) {
        const symRes = resolveAllowedDownloadDir(path.join(linkPath, 'nested'), settings, { homeDir: tmpRoot });
        assert.equal(symRes.ok, false);
      }

      // Filename validation
      assert.equal(validateDownloadFilename('report-2026.pdf').ok, true);
      assert.equal(validateDownloadFilename('../evil.exe').ok, false);
      assert.equal(validateDownloadFilename('sub/file.zip').ok, false);
      assert.equal(validateDownloadFilename('CON.txt').ok, false);

      // Custom header CRLF & allowCustomHeaders validation
      assert.equal((await validateCustomHeaders({ referer: 'https://ref.test/' }, settings)).ok, false);
      assert.equal(
        (
          await validateCustomHeaders(
            { referer: 'https://ref.test/\r\nX-Bad: 1' },
            { ...settings, allowCustomHeaders: true }
          )
        ).ok,
        false
      );

      // Free disk floor
      assert.equal(checkMinFreeDisk(500 * 1024 * 1024, settings).ok, false);
      assert.equal(checkMinFreeDisk(2 * 1024 * 1024 * 1024, settings).ok, true);

      // Pre-signed URL query stripping
      const signed = ['https://cdn.downloads.test/archive.zip', 'X-Amz-Signature=secret123&token=abc'].join('?');
      assert.equal(sanitizeUrlForAudit(signed), 'https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]');
      const sanitizedArgs = /** @type {Record<string, unknown>} */ (
        sanitizeDownloadArgsForAudit({ url: signed, urls: [signed], dir: dlDir }, settings)
      );
      assert.equal(sanitizedArgs.url, 'https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]');
      assert.deepEqual(sanitizedArgs.urls, ['https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]']);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Local Download Phase 3: LocalDownloadService & 19 MCP tools', () => {
  it('registers all 19 tools, enforces scopes, redacts pre-signed URLs in audit logs, and supports Read-Only kill switches', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dl-svc-'));
    const dlDir = path.join(tmpRoot, 'Downloads');
    await mkdir(dlDir, { recursive: true });

    let readOnly = false;
    const auditLog = new AuditLog({ maxEntries: 50 });
    const approvalQueue = new ApprovalQueue();
    const harness = createMockMdmHarness({
      downloads: [
        {
          id: 1,
          name: 'active.iso',
          url: 'https://cdn.downloads.test/active.iso',
          status: 'Downloading',
          size: 1000,
          downloaded: 200,
        },
        {
          id: 2,
          name: 'broken.zip',
          url: 'https://cdn.downloads.test/broken.zip',
          status: 'Error',
          size: 500,
          downloaded: 10,
          error: 'Timeout',
        },
        {
          id: 3,
          name: 'done.tar',
          url: 'https://cdn.downloads.test/done.tar',
          status: 'Complete',
          size: 300,
          downloaded: 300,
          exists: true,
        },
      ],
    });

    const settings = {
      ...DEFAULT_DOWNLOAD_SETTINGS,
      defaultDownloadDir: dlDir,
      allowTorrents: true,
      allowMediaInspect: true,
      allowMediaDownload: true,
    };

    const cliClient = new MdmCliClient({
      cliBin: '/bin/mdm-cli',
      dataDir: tmpRoot,
      execFileFn: async (_file, args) => {
        if (args.includes('video-info')) {
          return {
            stdout: JSON.stringify({ title: 'Clip', choices: [{ id: '1080' }], subtitles: [], declared: {} }),
            stderr: '',
          };
        }
        if (args.includes('torrent-info')) {
          return {
            stdout: JSON.stringify({ name: 'Linux ISO', info_hash: 'abc', size: 1024, files: ['linux.iso'] }),
            stderr: '',
          };
        }
        return { stdout: '{}', stderr: '' };
      },
    });

    const svc = new LocalDownloadService({
      enabled: true,
      auditLog,
      approvalQueue,
      mdmManager: harness.mdmManager,
      ipcClient: harness.ipcClient,
      cliClient,
      getDownloadSettings: () => settings,
      isGlobalReadOnly: () => readOnly,
      lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
      probeFn: async (/** @type {string} */ u) => ({
        finalUrl: u,
        status: 200,
        contentType: 'application/zip',
        contentDisposition: 'attachment; filename="verified.zip"',
        contentLength: 2048,
        acceptRanges: 'bytes',
        etag: '"etag1"',
        lastModified: null,
      }),
    });

    try {
      assert.equal(svc.listRegisteredTools().length, 23);

      // 1. Scope enforcement: download:read cannot invoke download:write
      await assert.rejects(
        () => svc.callTool('download_add', { url: 'https://cdn.downloads.test/a.zip' }, { scopes: ['download:read'] }),
        /Insufficient scope/
      );

      // 2. download_probe_url + download_add via _dispatchRpc with pre-signed URL redaction in audit log
      const signedUrl = ['https://cdn.downloads.test/verified.zip', 'X-Amz-Signature=topsecret999&sig=888'].join('?');
      const probe = /** @type {Record<string, unknown>} */ (
        await svc.callTool('download_probe_url', { url: signedUrl }, { scopes: ['download:read'] })
      );
      assert.equal(probe.suggestedFilename, 'verified.zip');
      assert.equal(probe.resumable, true);
      assert.equal(probe.fitsOnDisk, true);

      const rpcReply = await svc._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'download_add', arguments: { url: signedUrl, name: 'verified.zip' } },
        },
        { method: 'token', scopes: ['download:read', 'download:write'] },
        '127.0.0.1',
        'POST',
        '/download/mcp'
      );
      assert.ok(rpcReply?.result);
      const lastAudit = auditLog.getRecent(1)[0];
      assert.ok(lastAudit);
      assert.equal(lastAudit.argsSummary?.includes('topsecret999'), false);
      assert.equal(lastAudit.argsPayload?.includes('topsecret999'), false);
      assert.equal(lastAudit.argsSummary?.includes('[REDACTED_QUERY]'), true);

      // 3. Synthetic workflows: add_batch (dedupes active/complete, does NOT skip Error), retry_failed, cleanup
      const blockedLoopback = ['http', '://', '127.0.0.1', '/blocked.exe'].join('');
      const batch = /** @type {Record<string, any>} */ (
        await svc.callTool(
          'download_add_batch',
          {
            urls: [
              'https://cdn.downloads.test/done.tar', // duplicate Complete -> skipped
              'https://cdn.downloads.test/broken.zip', // Error -> NOT skipped
              blockedLoopback, // SSRF -> blocked
            ],
          },
          { scopes: ['download:write'] }
        )
      );
      assert.equal(batch.duplicates.length, 1);
      assert.equal(batch.added.length, 1);
      assert.equal(batch.blocked.length, 1);

      const retried = /** @type {Record<string, any>} */ (
        await svc.callTool('download_retry_failed', {}, { scopes: ['download:write'] })
      );
      assert.deepEqual(retried.retried, [2]);

      const cleaned = /** @type {Record<string, any>} */ (
        await svc.callTool('download_cleanup', { mode: 'completed' }, { scopes: ['download:write'] })
      );
      assert.deepEqual(cleaned.removed, [3]);

      // 4. Read-Only Mode & OpenAPI kill-switch exception:
      // Mutating tools are blocked, but download_pause and download_queue_control (stop) stay allowed!
      readOnly = true;
      await assert.rejects(
        () => svc.callTool('download_resume', { ids: [1] }, { scopes: ['download:write'] }),
        /blocked in Read-Only mode/
      );
      await assert.rejects(
        () => svc.callTool('download_queue_control', { action: 'start' }, { scopes: ['download:write'] }),
        /blocked in Read-Only mode/
      );

      const paused = /** @type {Record<string, any>} */ (
        await svc.callTool('download_pause', { all: true }, { scopes: ['download:write'] })
      );
      assert.ok(Array.isArray(paused.done));

      const stoppedQ = /** @type {Record<string, any>} */ (
        await svc.callTool('download_queue_control', { action: 'stop' }, { scopes: ['download:write'] })
      );
      assert.deepEqual(stoppedQ.done, [1]);

      // OpenAPI spec keeps download_pause when readOnly=true
      const serverBase = ['http', '://', '127.0.0.1', ':8932'].join('');
      const openApi = generateOpenApiSpec({
        serviceId: 'download',
        serviceName: 'Local Download',
        serverUrl: serverBase,
        tools: svc.listActiveTools(['download:read', 'download:write']),
        readOnly: true,
      });
      const openApiPaths = /** @type {Record<string, unknown>} */ (openApi.paths);
      assert.ok('/download/call/download_pause' in openApiPaths);
      assert.equal('/download/call/download_add' in openApiPaths, false);

      // 5. ApprovalQueue gating for delete_files: true and download_extract_archive
      readOnly = false;
      const pendingDelete = svc.callTool(
        'download_remove',
        { ids: [1], delete_files: true },
        { scopes: ['download:write'] }
      );
      await new Promise((r) => setTimeout(r, 15));
      const pendingList = approvalQueue.getPending();
      assert.equal(pendingList.length, 1);
      assert.equal(pendingList[0].toolName, 'download_remove');
      approvalQueue.decide(pendingList[0].id, false, 'Operator denied disk deletion');
      await assert.rejects(() => pendingDelete, /Approval denied/);
    } finally {
      await svc.stop();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('executes download_inspect_archive, download_extract_archive, and download_run_task with ApprovalQueue & Zod validation', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dl-arch-'));
    const dlDir = path.join(tmpRoot, 'Downloads');
    await mkdir(dlDir, { recursive: true });

    // Create a minimal valid stored ZIP archive on disk
    const zipPath = path.join(dlDir, 'bundle.zip');
    const fileName = Buffer.from('hello.txt', 'utf8');
    const fileData = Buffer.from('hello world', 'utf8');
    const lfh = Buffer.alloc(30 + fileName.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt32LE(0x0d4a1185, 14);
    lfh.writeUInt32LE(fileData.length, 18);
    lfh.writeUInt32LE(fileData.length, 22);
    lfh.writeUInt16LE(fileName.length, 26);
    fileName.copy(lfh, 30);

    const cdh = Buffer.alloc(46 + fileName.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt32LE(0x0d4a1185, 16);
    cdh.writeUInt32LE(fileData.length, 20);
    cdh.writeUInt32LE(fileData.length, 24);
    cdh.writeUInt16LE(fileName.length, 28);
    cdh.writeUInt32LE(0, 42);
    fileName.copy(cdh, 46);

    const cdOffset = lfh.length + fileData.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdh.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    await writeFile(zipPath, Buffer.concat([lfh, fileData, cdh, eocd]));

    const approvalQueue = new ApprovalQueue();
    const harness = createMockMdmHarness({
      downloads: [
        {
          id: 7,
          name: 'bundle.zip',
          status: 'Complete',
          size: fileData.length,
          downloaded: fileData.length,
          path: zipPath,
          exists: true,
        },
      ],
    });

    let llmStep = 0;
    const mockRouter = /** @type {any} */ ({
      hasAvailableProvider: async () => true,
      completeWithFallback: async () => {
        llmStep += 1;
        if (llmStep === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'tc_1', name: 'download_inspect_archive', arguments: { id: 7 } }],
            providerId: 'mock',
            providerName: 'Mock',
            kind: 'local',
            model: 'mock-1',
            latencyMs: 5,
          };
        }
        return {
          text: 'Inspected bundle.zip: contains 1 safe file (hello.txt).',
          toolCalls: [],
          providerId: 'mock',
          providerName: 'Mock',
          kind: 'local',
          model: 'mock-1',
          latencyMs: 5,
        };
      },
    });

    const svc = new LocalDownloadService({
      enabled: true,
      approvalQueue,
      llmRouter: mockRouter,
      mdmManager: harness.mdmManager,
      ipcClient: harness.ipcClient,
      getDownloadSettings: () => ({ ...DEFAULT_DOWNLOAD_SETTINGS, defaultDownloadDir: dlDir }),
    });

    try {
      const inspected = /** @type {Record<string, any>} */ (
        await svc.callTool('download_inspect_archive', { id: 7 }, { scopes: ['download:read'] })
      );
      assert.equal(inspected.format, 'zip');
      assert.equal(inspected.entryCount, 1);
      assert.equal(inspected.unsafeEntries.length, 0);

      // Extract requires approval
      const extractPromise = svc.callTool('download_extract_archive', { id: 7 }, { scopes: ['download:write'] });
      await new Promise((r) => setTimeout(r, 15));
      const req1 = approvalQueue.getPending()[0];
      assert.equal(req1.toolName, 'download_extract_archive');
      approvalQueue.decide(req1.id, true);
      const extracted = /** @type {Record<string, any>} */ (await extractPromise);
      assert.equal(extracted.ok, true);
      assert.deepEqual(extracted.files, ['hello.txt']);

      // Task Agent requires approval and runs inner tools
      const taskPromise = svc.callTool(
        'download_run_task',
        { task: 'Inspect archive 7 and report its contents' },
        { scopes: ['download:read', 'download:write'] }
      );
      await new Promise((r) => setTimeout(r, 15));
      const req2 = approvalQueue.getPending()[0];
      assert.equal(req2.toolName, 'download_run_task');
      approvalQueue.decide(req2.id, true);
      const taskRes = /** @type {Record<string, any>} */ (await taskPromise);
      assert.equal(taskRes.steps, 2);
      assert.equal(taskRes.toolCalls.length, 1);
      assert.equal(taskRes.toolCalls[0].tool, 'download_inspect_archive');
      assert.equal(taskRes.toolCalls[0].ok, true);
    } finally {
      await svc.stop();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fails closed on transient redirect probe errors, redirect creds, 0 free bytes, control chars, and hash/task redaction', async () => {
    const publicLookup = /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]);
    const settings = { ...DEFAULT_DOWNLOAD_SETTINGS, minFreeDiskBytes: 1024 * 1024 };

    const timeoutProbeRes = await validateDownloadUrl('https://example.com/file.bin', settings, {
      lookupFn: publicLookup,
      resolveRedirects: true,
      probeFn: async () => {
        throw new Error('Request timed out after 15000ms');
      },
    });
    assert.equal(timeoutProbeRes.ok, false);

    const credRedirectRes = await validateDownloadUrl('https://example.com/start', settings, {
      lookupFn: publicLookup,
      resolveRedirects: true,
      probeFn: /** @type {any} */ (
        async () => ({
          finalUrl: 'https://user:secret@example.com/final.bin',
          status: 200,
          headers: {},
          redirectCount: 1,
        })
      ),
    });
    assert.equal(credRedirectRes.ok, false);

    assert.equal(checkMinFreeDisk(0, settings).ok, false);
    assert.equal(validateDownloadFilename('bad\x1bname.bin').ok, false);

    const redactedHash = sanitizeUrlForAudit('https://example.com/cb?code=1#access_token=xyz');
    assert.equal(redactedHash.includes('xyz'), false);
    assert.equal(redactedHash.includes('[REDACTED_HASH]'), true);

    const sanitizedTask = /** @type {Record<string, unknown>} */ (
      sanitizeDownloadArgsForAudit(
        { task: 'Download https://cdn.example.com/a.zip?X-Amz-Signature=deadbeef' },
        settings
      )
    );
    assert.equal(String(sanitizedTask.task).includes('deadbeef'), false);
    assert.equal(String(sanitizedTask.task).includes('[REDACTED_QUERY]'), true);

    const malformedRedacted = sanitizeUrlForAudit('http://alice:s3cret@bad host/path?tok=1#frag');
    assert.equal(malformedRedacted.includes('s3cret'), false);
    assert.equal(malformedRedacted.includes('tok=1'), false);
    assert.equal(malformedRedacted.includes('frag'), false);
    assert.equal(malformedRedacted.includes('[REDACTED_HASH]'), true);
  });

  it('fails closed on all approval-gated tools when approvalQueue is absent, and enforces selective inner Task Agent approval', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dl-ta-'));
    const dlDir = path.join(tmpRoot, 'dl');
    await mkdir(dlDir, { recursive: true });
    const dummyZip = path.join(dlDir, 'dummy.zip');
    await writeFile(dummyZip, Buffer.from('PK\x05\x06' + '\0'.repeat(18)));

    const harness = createMockMdmHarness({
      downloads: [
        {
          id: 9,
          name: 'dummy.zip',
          status: 'Complete',
          size: 22,
          downloaded: 22,
          path: dummyZip,
          exists: true,
        },
      ],
    });
    const publicLookup = /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]);
    const okProbe = async (/** @type {string} */ u) => ({
      finalUrl: u,
      status: 200,
      contentType: 'application/octet-stream',
      contentDisposition: null,
      contentLength: 100,
      acceptRanges: 'bytes',
      etag: null,
      lastModified: null,
    });
    const magnetUrl = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=test';

    const svcNoApproval = new LocalDownloadService({
      mdmManager: harness.mdmManager,
      ipcClient: harness.ipcClient,
      llmRouter: /** @type {any} */ ({ hasAvailableProvider: async () => true }),
      lookupFn: publicLookup,
      probeFn: okProbe,
      getDownloadSettings: () => ({
        ...DEFAULT_DOWNLOAD_SETTINGS,
        defaultDownloadDir: dlDir,
        allowTorrents: true,
        allowMediaDownload: true,
        allowArchiveExtract: true,
        requireApprovalForAdd: true,
      }),
    });

    try {
      // All 6 approval-gated paths must fail closed when approvalQueue is absent
      await assert.rejects(
        () =>
          svcNoApproval.callTool(
            'download_run_task',
            { task: 'List downloads' },
            { scopes: ['download:read', 'download:write'] }
          ),
        /approval queue is required/i
      );
      await assert.rejects(
        () =>
          svcNoApproval.callTool('download_remove', { ids: [9], delete_files: true }, { scopes: ['download:write'] }),
        /approval queue is required/i
      );
      await assert.rejects(
        () => svcNoApproval.callTool('download_extract_archive', { id: 9 }, { scopes: ['download:write'] }),
        /approval queue is required/i
      );
      await assert.rejects(
        () =>
          svcNoApproval.callTool(
            'download_add',
            { url: 'https://cdn.downloads.test/file.bin' },
            { scopes: ['download:write'] }
          ),
        /approval queue is required/i
      );
      await assert.rejects(
        () => svcNoApproval.callTool('download_add_batch', { urls: [magnetUrl] }, { scopes: ['download:write'] }),
        /approval queue is required/i
      );
      await assert.rejects(
        () =>
          svcNoApproval.callTool(
            'download_video',
            { url: 'https://cdn.downloads.test/clip.mp4' },
            { scopes: ['download:write'] }
          ),
        /approval queue is required/i
      );
    } finally {
      await svcNoApproval.stop();
    }

    // Selective inner approval in download_run_task:
    // Routine HTTP download_add avoids double-prompting; inner magnet: add still prompts.
    const approvalQueue = new ApprovalQueue();
    let step = 0;
    const mockRouter = /** @type {any} */ ({
      hasAvailableProvider: async () => true,
      completeWithFallback: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'tc_http', name: 'download_add', arguments: { url: 'https://cdn.downloads.test/routine.zip' } },
            ],
            providerId: 'mock',
            providerName: 'Mock',
            kind: 'local',
            model: 'mock-1',
            latencyMs: 2,
          };
        }
        if (step === 2) {
          return {
            text: '',
            toolCalls: [{ id: 'tc_mag', name: 'download_add', arguments: { url: magnetUrl } }],
            providerId: 'mock',
            providerName: 'Mock',
            kind: 'local',
            model: 'mock-1',
            latencyMs: 2,
          };
        }
        return {
          text: 'Completed both additions.',
          toolCalls: [],
          providerId: 'mock',
          providerName: 'Mock',
          kind: 'local',
          model: 'mock-1',
          latencyMs: 2,
        };
      },
    });

    const svcWithApproval = new LocalDownloadService({
      approvalQueue,
      mdmManager: harness.mdmManager,
      ipcClient: harness.ipcClient,
      llmRouter: mockRouter,
      lookupFn: publicLookup,
      probeFn: okProbe,
      getDownloadSettings: () => ({
        ...DEFAULT_DOWNLOAD_SETTINGS,
        defaultDownloadDir: dlDir,
        allowTorrents: true,
        requireApprovalForAdd: true,
      }),
    });

    try {
      const taskPromise = svcWithApproval.callTool(
        'download_run_task',
        { task: 'Add routine zip and magnet' },
        { scopes: ['download:read', 'download:write'] }
      );

      // 1. Approve outer download_run_task
      await new Promise((r) => setTimeout(r, 15));
      const outerReq = approvalQueue.getPending()[0];
      assert.equal(outerReq.toolName, 'download_run_task');
      approvalQueue.decide(outerReq.id, true);

      // 2. Step 1 (routine HTTP download_add) auto-approves; Step 2 (magnet:) prompts
      const waitStart = Date.now();
      let innerReq = approvalQueue.getPending()[0];
      while (!innerReq && Date.now() - waitStart < 2_000) {
        await new Promise((r) => setTimeout(r, 15));
        innerReq = approvalQueue.getPending()[0];
      }
      assert.ok(innerReq, 'Expected inner ApprovalQueue prompt for high-risk magnet: addition');
      assert.equal(innerReq.toolName, 'download_add');
      assert.ok(String(innerReq.argsSummary ?? '').includes('magnet:'));
      approvalQueue.decide(innerReq.id, true);

      const res = /** @type {Record<string, any>} */ (await taskPromise);
      assert.equal(res.steps, 3);
      assert.equal(res.toolCalls.length, 2);
      assert.equal(res.toolCalls[0].ok, true);
      assert.equal(res.toolCalls[1].ok, true);
    } finally {
      await svcWithApproval.stop();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('archive helpers reject unsupported formats/missing files and validate entry paths and tar lines', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-arch-cov-'));
    try {
      const badFile = path.join(tmpDir, 'file.unknown');
      await writeFile(badFile, 'hello');

      await assert.rejects(() => listArchiveEntries(badFile), /unsupported|format/i);
      await assert.rejects(() => extractArchiveSafely(badFile, tmpDir), /unsupported|format/i);
      await assert.rejects(() => listArchiveEntries(path.join(tmpDir, 'missing.zip')));

      assert.equal(validateArchiveEntryPath('').safe, false);
      assert.equal(validateArchiveEntryPath('C:\\evil.txt').safe, false);
      assert.equal(validateArchiveEntryPath('a\\b\\c.txt').safe, true);

      assert.equal(parseTarVerboseLine(''), null);
      const dirEntry = parseTarVerboseLine('drwxr-xr-x 0/0 0 2025-01-01 12:00 mydir/');
      assert.ok(dirEntry);
      assert.equal(dirEntry.type, 'directory');

      const linkEntry = parseTarVerboseLine('lrwxrwxrwx 0/0 0 2025-01-01 12:00 link -> target');
      assert.ok(linkEntry);
      assert.equal(linkEntry.type, 'symlink');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('policy helpers resolveAllowedDownloadRoots, Dir, and File enforce containment', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-pol-cov-'));
    try {
      await writeFile(path.join(tmpDir, 'item.bin'), 'data');
      const settings = { defaultDownloadDir: tmpDir, allowedDownloadDirs: [tmpDir] };
      assert.ok(resolveAllowedDownloadRoots(settings).roots.length >= 1);
      assert.equal(resolveAllowedDownloadDir(tmpDir, settings).ok, true);
      assert.equal(resolveAllowedDownloadDir(path.join(tmpDir, '..', 'outside'), settings).ok, false);
      assert.equal(resolveAllowedDownloadFile(path.join(tmpDir, 'item.bin'), settings).ok, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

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
