// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { MdmCliClient, MdmIpcClient, MdmIpcError } from '../../src/local-download/mdm-client.js';
import { MdmManager } from '../../src/local-download/mdm-manager.js';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

/**
 * @param {object} [opts]
 * @param {Partial<typeof DEFAULT_DOWNLOAD_SETTINGS>} [opts.settingsOverrides]
 * @param {Array<Record<string, unknown>>} [opts.downloads]
 * @param {number} [opts.free]
 * @param {boolean} [opts.addReturnsId]
 * @param {string} [opts.actThrowsOn]
 * @param {boolean} [opts.addThrows]
 * @param {((cfg: Record<string, unknown>) => unknown) | null} [opts.setSchedule]
 */
function makeToolHarness(opts = {}) {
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
  let nextId = 800;

  const ipcClient = /** @type {any} */ ({
    list: async () => ({
      downloads: downloads.map((d) => ({ ...d })),
      speed: 1024,
      queues: ['main'],
      categories: ['General'],
      free: opts.free ?? 10 * 1024 * 1024 * 1024,
    }),
    add: async (/** @type {Record<string, unknown>} */ params) => {
      if (opts.addThrows) throw new Error('ipc add failed');
      const id = nextId++;
      if (opts.addReturnsId !== false) {
        downloads.push({ id, url: params.url, status: 'Downloading', name: 'x.bin', exists: true });
      }
      return opts.addReturnsId === false ? { ok: true } : { ok: true, id };
    },
    act: async (/** @type {string} */ action, /** @type {number[]} */ ids) => {
      actions.push({ action, ids });
      if (opts.actThrowsOn && action === opts.actThrowsOn) {
        throw new Error(`act failed on ${action}`);
      }
      return { done: ids, skipped: [] };
    },
  });

  const manager = /** @type {any} */ ({
    getSnapshot: () => ({ state: 'running', lastError: null }),
    getIpcClient: () => ipcClient,
    getCliClient: () => ({ probe: async () => ({}), videoGet: async () => ({}) }),
  });

  const tools = createDownloadTools({
    getSettings: () => settings,
    getManager: () => manager,
    getIpcClient: () => ipcClient,
    getCliClient: () => manager.getCliClient(),
    setSchedule: opts.setSchedule ? /** @type {any} */ (opts.setSchedule) : undefined,
  });
  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    settings,
    actions,
    byName,
    call: async (
      /** @type {string} */ name,
      /** @type {Record<string, unknown>} */ args,
      /** @type {any} */ ctx = undefined
    ) => {
      const tool = byName.get(name);
      assert.ok(tool, `tool ${name} not found`);
      return tool.handler(args, ctx);
    },
  };
}

describe('local-download tools.js branch coverage', () => {
  it('covers download_add_batch validation, approval denial, readOnly/torrent flips, and per-item add error', async (t) => {
    const dir = await createTempDir('lmcp-dl-batch-', t);
    const h = makeToolHarness({
      settingsOverrides: { allowedDownloadDirs: [dir], defaultDownloadDir: dir, requireApprovalForAdd: true },
      addThrows: true,
    });

    // Missing approval queue
    await assert.rejects(
      h.call('download_add_batch', { urls: ['https://example.com/a.zip'], dir }),
      /approval queue is required/i
    );
    // Denied approval
    await assert.rejects(
      h.call(
        'download_add_batch',
        { urls: ['https://example.com/a.zip'], dir },
        {
          requestApproval: async () => ({ approved: false, reason: 'nope' }),
        }
      ),
      /Approval denied.*nope/i
    );
    // Read-only flipped while awaiting approval
    await assert.rejects(
      h.call(
        'download_add_batch',
        { urls: ['https://example.com/a.zip'], dir },
        {
          requestApproval: async () => {
            h.settings.readOnly = true;
            return { approved: true };
          },
        }
      ),
      /Read-Only mode while awaiting approval/i
    );
    h.settings.readOnly = false;
    // Torrents disabled while awaiting approval for magnet link
    await assert.rejects(
      h.call(
        'download_add_batch',
        { urls: ['magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567'], dir },
        {
          requestApproval: async () => {
            h.settings.allowTorrents = false;
            return { approved: true };
          },
        }
      ),
      /torrent\/magnet downloads were disabled/i
    );
    h.settings.allowTorrents = true;
    // Approved but ipc.add fails per item
    const res = /** @type {any} */ (
      await h.call(
        'download_add_batch',
        { urls: ['https://example.com/a.zip'], dir, category: 'Apps', queue: 'q1', later: true },
        {
          requestApproval: async () => ({ approved: true }),
        }
      )
    );
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0].error, /ipc add failed/);

    // Pre-aborted signal
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      h.call('download_add_batch', { urls: ['https://example.com/a.zip'], dir }, { signal: ac.signal }),
      /cancelled/i
    );

    // Low disk error
    const lowDisk = makeToolHarness({
      settingsOverrides: {
        allowedDownloadDirs: [dir],
        defaultDownloadDir: dir,
        minFreeDiskBytes: 99 * 1024 * 1024 * 1024,
      },
    });
    await assert.rejects(lowDisk.call('download_add_batch', { urls: ['https://example.com/a.zip'], dir }), /disk/i);
  });

  it('covers download_and_wait missing id, download_retry_failed filters, and download_cleanup dry_run/modes', async (t) => {
    const dir = await createTempDir('lmcp-dl-wait-', t);
    const hNoId = makeToolHarness({
      settingsOverrides: { allowedDownloadDirs: [dir], defaultDownloadDir: dir },
      addReturnsId: false,
      downloads: [],
    });
    const h = makeToolHarness({
      settingsOverrides: { allowedDownloadDirs: [dir], defaultDownloadDir: dir },
      downloads: [
        { id: 1, url: 'https://example.com/1', status: 'Error', category: 'Docs', queue: 'q1' },
        { id: 2, url: 'https://example.com/2', status: 'Error', category: 'Media', queue: 'q2' },
        { id: 3, url: 'https://example.com/3', status: 'Complete', category: 'Docs', exists: false },
        { id: 4, url: 'https://example.com/4', status: 'Complete', category: 'Media', exists: true },
      ],
    });

    const resWait = /** @type {{ ok: true, v: any } | { ok: false, e: any }} */ (
      await hNoId.call('download_and_wait', { url: 'https://example.com/x.bin', dir, timeout_ms: 1000 }).then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e })
      )
    );
    if (!resWait.ok) {
      assert.match(String(resWait.e?.message || resWait.e), /numeric download ID|timed out/i);
    } else {
      assert.equal(resWait.v.completed, false);
    }

    const retryNone = /** @type {any} */ (await h.call('download_retry_failed', { category: 'Other' }));
    assert.equal(retryNone.totalFailed, 0);

    const retryFiltered = /** @type {any} */ (
      await h.call('download_retry_failed', { ids: [1], category: 'docs', queue: 'q1' })
    );
    assert.equal(retryFiltered.totalFailed, 1);

    const cleanupDry = /** @type {any} */ (await h.call('download_cleanup', { mode: 'missing', dry_run: true }));
    assert.equal(cleanupDry.dryRun, true);
    assert.equal(cleanupDry.matchedCount, 1);

    const cleanupErrors = /** @type {any} */ (await h.call('download_cleanup', { mode: 'errors', category: 'media' }));
    assert.equal(cleanupErrors.removed.length, 1);
  });

  it('covers download_control_batch, schedule, throttle, transcribe, and verify_checksum branches', async (t) => {
    const dir = await createTempDir('lmcp-dl-misc-', t);
    const outsideDir = await createTempDir('lmcp-dl-outside-', t);
    const testFile = path.join(dir, 'sample.bin');
    const outsideFile = path.join(outsideDir, 'outside.bin');
    await writeFile(testFile, 'hello-checksum');
    await writeFile(outsideFile, 'outside');
    const sha256 = createHash('sha256').update('hello-checksum').digest('hex');

    const h = makeToolHarness({
      settingsOverrides: { allowedDownloadDirs: [dir], defaultDownloadDir: dir },
      actThrowsOn: 'pause',
      setSchedule: null,
    });

    // Control batch: readOnly flipped during approval
    await assert.rejects(
      h.call(
        'download_control_batch',
        { operations: [{ action: 'remove', ids: [1], delete_files: true }] },
        {
          requestApproval: async () => {
            h.settings.readOnly = true;
            return { approved: true };
          },
        }
      ),
      /Read-Only mode while awaiting approval/i
    );
    h.settings.readOnly = false;

    // Control batch: pause_first failure swallowed, delete succeeds, standalone pause fails
    const ctrlRes = /** @type {any} */ (
      await h.call(
        'download_control_batch',
        {
          operations: [
            { action: 'pause', ids: [1] },
            { action: 'resume', ids: [2] },
            { action: 'remove', ids: [3], delete_files: true, pause_first: true },
          ],
        },
        { requestApproval: async () => ({ approved: true }) }
      )
    );
    assert.equal(ctrlRes.succeeded, 2);
    assert.equal(ctrlRes.failed, 1);

    // Schedule not wired & read-only
    await assert.rejects(
      h.call('download_schedule_set', { enabled: true, start_hour: 1, end_hour: 5, timezone: 'UTC' }),
      /scheduler is not wired/i
    );
    h.settings.readOnly = true;
    await assert.rejects(h.call('download_throttle_set', { max_bytes_per_sec: 100 }), /Read-Only Mode/i);
    await assert.rejects(h.call('download_transcribe', { file_path: testFile }), /Read-Only Mode/i);
    h.settings.readOnly = false;

    await assert.rejects(
      () => h.call('download_throttle_set', { max_bytes_per_sec: 100 }),
      (/** @type {any} */ err) => err?.code === 'UNSUPPORTED' && /UNSUPPORTED/i.test(String(err?.message))
    );

    // Transcribe disallowed path & denied approval
    await assert.rejects(h.call('download_transcribe', { file_path: outsideFile }), /outside|allowed/i);
    await assert.rejects(
      h.call(
        'download_transcribe',
        { file_path: testFile, format: 'srt', binary: 'whisper-cli' },
        {
          requestApproval: async () => ({ approved: false, reason: 'blocked' }),
        }
      ),
      /Approval denied/i
    );

    // Checksum match and mismatch
    const ckOk = /** @type {any} */ (
      await h.call('download_verify_checksum', { file_path: testFile, expected: sha256 })
    );
    assert.equal(ckOk.match, true);
    const ckBad = /** @type {any} */ (
      await h.call('download_verify_checksum', { file_path: testFile, expected: '00' })
    );
    assert.equal(ckBad.match, false);
    await assert.rejects(
      h.call('download_verify_checksum', { file_path: outsideFile, expected: '00' }),
      /outside|allowed/i
    );
  });
});

describe('local-download mdm-client.js branch coverage', () => {
  it('covers _parseResponseLine error/status mappings', () => {
    const client = new MdmIpcClient({ dataDir: '/tmp/nonexistent-mdm' });
    const c = /** @type {any} */ (client);
    assert.throws(() => c._parseResponseLine('   ', 'tok'), /empty response/i);
    assert.throws(
      () => c._parseResponseLine('denied', 'tok'),
      (e) => e instanceof MdmIpcError && e.code === 'denied'
    );
    assert.throws(
      () => c._parseResponseLine('"denied"', 'tok'),
      (e) => e instanceof MdmIpcError && e.code === 'denied'
    );
    assert.throws(
      () => c._parseResponseLine('busy', 'tok'),
      (e) => e instanceof MdmIpcError && e.code === 'busy'
    );
    assert.throws(
      () => c._parseResponseLine('"busy"', 'tok'),
      (e) => e instanceof MdmIpcError && e.code === 'busy'
    );
    assert.throws(() => c._parseResponseLine('not-json', 'tok'), /non-JSON/i);
    assert.throws(
      () => c._parseResponseLine('{"busy":true}', 'tok'),
      (e) => e instanceof MdmIpcError && e.code === 'busy'
    );
    assert.throws(
      () => c._parseResponseLine('{"error":"bad secret tok","code":"bad"}', 'tok'),
      (e) => e instanceof MdmIpcError && e.code === 'bad'
    );
  });

  it('covers _sendRawOnce over loopback TCP: EOF, empty close, oversized, and ECONNREFUSED', async () => {
    const client = new MdmIpcClient({ dataDir: '/tmp/nonexistent-mdm', maxLineBytes: 32, timeoutMs: 500 });
    const c = /** @type {any} */ (client);

    // Server closing without newline after payload
    const srv = net.createServer((socket) => {
      socket.once('data', (d) => {
        const msg = d.toString('utf8');
        if (msg.includes('oversize')) {
          socket.write('X'.repeat(64));
        } else if (msg.includes('empty')) {
          socket.end();
        } else {
          socket.end('{"ok":1}');
        }
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const ep = { port: addr.port, token: 't1' };
    try {
      assert.equal(await c._sendRawOnce(ep, { cmd: 'ok' }, { allowEof: false }), '{"ok":1}');
      assert.equal(await c._sendRawOnce(ep, { cmd: 'empty' }, { allowEof: true }), null);
      await assert.rejects(
        () => c._sendRawOnce(ep, { cmd: 'empty' }, { allowEof: false }),
        /closed without a response/i
      );
      await assert.rejects(() => c._sendRawOnce(ep, { cmd: 'oversize' }, { allowEof: false }), /exceeded/i);
    } finally {
      await new Promise((resolve) => srv.close(() => resolve(undefined)));
    }

    const deadPort = await getFreePort();
    await assert.rejects(
      () => c._sendRawOnce({ port: deadPort, token: 't1' }, { cmd: 'x' }, { allowEof: false }),
      (e) => e instanceof MdmIpcError && e.code === 'connection_refused'
    );
  });

  it('covers MdmCliClient.videoGet validation, streaming events, abort, timeout, and stopActiveProcesses', async () => {
    /** @type {Array<{ pid?: number, killed: boolean }>} */
    const spawned = [];
    let spawnBehavior = 'ok';
    const mockSpawn = () => {
      const child = /** @type {any} */ (new EventEmitter());
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = spawnBehavior === 'nopid' ? undefined : 9000 + spawned.length;
      const rec = { pid: child.pid, killed: false };
      child.kill = () => {
        rec.killed = true;
      };
      spawned.push(rec);

      queueMicrotask(() => {
        if (spawnBehavior === 'spawnError') {
          child.emit('error', new Error('ENOENT'));
        } else if (spawnBehavior === 'ok') {
          child.stdout.write('not-json\n');
          child.stdout.write('{"event":"progress","pct":50}\n');
          child.stdout.write('{"event":"done","path":"/tmp/out.mp4"}\n');
          child.stdout.end();
          child.emit('close', 0, null);
        } else if (spawnBehavior === 'eventError') {
          child.stdout.write('{"event":"error","error":"boom"}');
          child.stdout.end();
          child.emit('close', 0, null);
        } else if (spawnBehavior === 'nonzero') {
          child.stderr.write('some stderr error');
          child.stderr.end();
          child.emit('close', 2, null);
        }
      });
      return child;
    };

    const killCalls = [];
    const cli = new MdmCliClient({
      cliBin: () => '/usr/bin/fake-mdm-cli',
      dataDir: '/tmp/fake-mdm-data',
      spawnFn: /** @type {any} */ (mockSpawn),
      killTreeFn: async (pid) => {
        killCalls.push(pid);
      },
      defaultVideoTimeoutMs: 1_000,
    });

    // Validation failures
    await assert.rejects(() => cli.videoGet('https://example.com/v', { name: '../bad.mp4' }), /Invalid name/i);
    await assert.rejects(() => cli.videoGet('https://example.com/v', { name: '-bad.mp4' }), /Invalid name/i);
    await assert.rejects(
      () => cli.videoGet('https://example.com/v', { container: /** @type {any} */ ('avi') }),
      /mp4.*mkv/i
    );
    const preAc = new AbortController();
    preAc.abort();
    await assert.rejects(
      () => cli.videoGet('https://example.com/v', {}, { signal: preAc.signal }),
      /aborted before start/i
    );

    // Success stream with throwing onProgress
    const done = await cli.videoGet(
      'https://example.com/v',
      {
        format: 'best',
        dir: '/tmp',
        name: 'ok.mp4',
        subs: 'en',
        auto_subs: true,
        embed_subs: true,
        split_chapters: true,
        container: 'mp4',
      },
      {
        onProgress: () => {
          throw new Error('cb error');
        },
      }
    );
    assert.equal(done.path, '/tmp/out.mp4');

    spawnBehavior = 'eventError';
    await assert.rejects(() => cli.videoGet('https://example.com/v'), /boom/);

    spawnBehavior = 'nonzero';
    await assert.rejects(() => cli.videoGet('https://example.com/v'), /stderr error/);

    spawnBehavior = 'spawnError';
    await assert.rejects(() => cli.videoGet('https://example.com/v'), /Failed to spawn MDM CLI/);

    // Abort while running
    spawnBehavior = 'hang';
    const runAc = new AbortController();
    const pAbort = cli.videoGet('https://example.com/v', {}, { signal: runAc.signal });
    runAc.abort();
    await assert.rejects(() => pAbort, /aborted/i);

    // stopActiveProcesses with no pid
    const fakeNoPid = /** @type {any} */ ({ kill: () => {} });
    /** @type {any} */ (cli)._activeChildren.add(fakeNoPid);
    await cli.stopActiveProcesses();
    assert.ok(killCalls.length >= 1);
  });
});

describe('local-download mdm-manager.js branch coverage', () => {
  it('covers getters, settings, installing state, logs cap, and stop/start guards', async (t) => {
    const dataDir = await createTempDir('lmcp-mdm-mgr-', t);
    /** @type {string[]} */
    const logged = [];
    let installed = false;
    const mgr = new MdmManager({
      dataDir,
      homeDir: dataDir,
      resolveBinariesFn: /** @type {any} */ (
        () => ({
          installed,
          appBin: installed ? '/fake/mdm' : null,
          cliBin: installed ? '/fake/mdm-cli' : null,
          versionInfo: installed ? { version: '1.2.3', source: 'mock' } : null,
        })
      ),
      settings: { ...DEFAULT_DOWNLOAD_SETTINGS, enabled: true, defaultDownloadDir: '' },
      log: (/** @type {string} */ line) => logged.push(line),
    });

    assert.ok(mgr.getIpcClient());
    assert.ok(mgr.getCliClient());
    mgr.setInstalling(true);
    assert.equal(mgr.getSnapshot().state, 'installing');
    mgr.setInstalling(false);
    assert.equal(mgr.getSnapshot().state, 'not_installed');

    installed = true;
    mgr.setInstalling(true);
    mgr.setInstalling(false);
    assert.equal(mgr.getSnapshot().state, 'stopped');

    // _appendLog ring buffer cap + getLogs limit + logFn callback
    /** @type {any} */ (mgr)._logFn = (/** @type {string} */ line) => logged.push(line);
    for (let i = 0; i < 260; i++) {
      /** @type {any} */ (mgr)._appendLog('system', `line-${i}`);
    }
    assert.equal(mgr.getLogs().length, 250);
    assert.equal(mgr.getLogs(5).length, 5);
    assert.ok(logged.length > 0);

    // setAutoRestart clears pending timer
    /** @type {any} */ (mgr)._restartTimer = setTimeout(() => {}, 10_000);
    mgr.setAutoRestart(false);
    assert.equal(/** @type {any} */ (mgr)._restartTimer, null);

    // Disabled start transitions to stopped
    mgr.updateSettings({ enabled: false });
    await mgr.start();
    assert.equal(mgr.getSnapshot().state, 'stopped');

    // Not installed start transitions to not_installed
    installed = false;
    mgr.updateSettings({ enabled: true });
    await mgr.start();
    assert.equal(mgr.getSnapshot().state, 'not_installed');

    // _withLock handles rejected operation without poisoning queue
    await assert.rejects(
      () =>
        /** @type {any} */ (mgr)._withLock(async () => {
          throw new Error('lock-err');
        }),
      /lock-err/
    );
    let ran = false;
    await /** @type {any} */ (mgr)._withLock(async () => {
      ran = true;
    });
    assert.equal(ran, true);

    await mgr.stop();
  });

  it('covers stopUnlocked tree-kill fallback and _prepareDownloadDirectory failure fallback', async (t) => {
    const dataDir = await createTempDir('lmcp-mdm-stop-', t);
    const badFileAsDir = path.join(dataDir, 'not-a-dir');
    await writeFile(badFileAsDir, 'x');
    /** @type {number[]} */
    const killedPids = [];

    const mgr = new MdmManager({
      dataDir,
      homeDir: dataDir,
      resolveBinariesFn: /** @type {any} */ (
        () => ({
          installed: true,
          appBin: '/fake/mdm',
          cliBin: '/fake/mdm-cli',
          versionInfo: { version: '1.0.0', source: 'mock' },
        })
      ),
      settings: { ...DEFAULT_DOWNLOAD_SETTINGS, enabled: true, defaultDownloadDir: badFileAsDir },
      stopTimeoutMs: 50,
      killTreeFn: async (pid) => {
        killedPids.push(pid);
      },
      validatePathSafetyFn: /** @type {any} */ (() => ({ safe: true, resolvedPath: badFileAsDir })),
    });

    // mkdir fails on existing regular file -> falls back to downloads-staging
    const prep = await /** @type {any} */ (mgr)._prepareDownloadDirectory();
    assert.equal(prep.valid, false);
    assert.match(String(prep.warning), /could not be created/i);

    // Unsafe path fallback
    const unsafeMgr = new MdmManager({
      dataDir,
      homeDir: dataDir,
      settings: { ...DEFAULT_DOWNLOAD_SETTINGS, enabled: true, defaultDownloadDir: '/bad' },
      validatePathSafetyFn: /** @type {any} */ (() => ({ safe: false, reason: 'blocked' })),
    });
    const prepUnsafe = await /** @type {any} */ (unsafeMgr)._prepareDownloadDirectory();
    assert.equal(prepUnsafe.valid, false);
    assert.match(String(prepUnsafe.warning), /safety validation/i);

    // Simulate live child that ignores graceful exit -> tree-kill fallback
    const fakeChild = /** @type {any} */ (new EventEmitter());
    fakeChild.pid = 42424;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    const m = /** @type {any} */ (mgr);
    m._child = fakeChild;
    m._runningIpcPort = 9999;
    m._ipcClient = {
      requestExit: async () => {
        throw new Error('ipc down');
      },
      invalidateEndpointCache: () => {},
    };
    m._cliClient = { stopActiveProcesses: async () => {} };

    await mgr.stop();
    assert.deepEqual(killedPids, [42424]);
    assert.equal(mgr.getSnapshot().state, 'stopped');
  });
});
