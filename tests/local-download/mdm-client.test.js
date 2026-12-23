// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import {
  killProcessTree,
  MdmCliClient,
  MdmIpcClient,
  MdmIpcError,
  readIpcEndpoint,
} from '../../src/local-download/mdm-client.js';

/**
 * Starts a real loopback TCP JSON-line mock IPC server.
 *
 * @param {(msg: Record<string, unknown>, socket: net.Socket) => string | Record<string, unknown> | null} handler
 * @returns {Promise<{ server: net.Server, port: number, close: () => Promise<void> }>}
 */
async function startMockIpcServer(handler) {
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const parsed = JSON.parse(line);
      const reply = handler(parsed, socket);
      if (reply === null) {
        socket.end();
        return;
      }
      const out = typeof reply === 'string' ? reply : JSON.stringify(reply);
      socket.end(`${out}\n`);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());
  return {
    server,
    port: addr.port,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

describe('MdmIpcClient', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-ipc-'));
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('authenticates via ipc.json and executes api, list, add, act, queueControl, and exit', async () => {
    const token = 'secret-ipc-token-1234567890';
    /** @type {Array<Record<string, unknown>>} */
    const received = [];
    const sampleUrl = 'https://downloads.test/file.zip';
    const sampleRef = 'https://downloads.test/';

    const mock = await startMockIpcServer((msg) => {
      received.push(msg);
      if (msg.token !== token) return 'denied';
      if (typeof msg.api === 'boolean') return { api: msg.api };
      if (msg.query === 'list') {
        return {
          downloads: [{ id: 1, name: 'archive.zip', status: 'Downloading', size: 1000, downloaded: 500 }],
          speed: 250,
          queues: ['main', 'night'],
          categories: ['Compressed'],
          free: 9_000_000_000,
        };
      }
      if (typeof msg.url === 'string') {
        return { ok: true, id: 42 };
      }
      if (msg.action === 'pause' || msg.action === 'start' || msg.action === 'remove' || msg.action === 'delete') {
        return { done: msg.ids, skipped: [] };
      }
      if (msg.action === 'start_queue' || msg.action === 'stop_queue') {
        return { done: [1], skipped: [] };
      }
      if (msg.exit === true) {
        return null; // Simulate immediate EOF on exit
      }
      return { error: 'unknown', code: 'unknown' };
    });

    try {
      await writeFile(path.join(tmpDir, 'ipc.json'), JSON.stringify({ port: mock.port, token }), 'utf8');
      const client = new MdmIpcClient({ dataDir: tmpDir, busyRetryDelaysMs: [10, 20, 30], jitter: false });

      const apiRes = await client.setApiEnabled(true);
      assert.deepEqual(apiRes, { api: true });

      const listRes = await client.list();
      assert.equal(listRes.downloads.length, 1);
      assert.equal(listRes.speed, 250);
      assert.deepEqual(listRes.queues, ['main', 'night']);
      assert.equal(listRes.free, 9_000_000_000);

      // Add attaches idempotency id, silent: true, and omits cookies even if injected
      const addRes = await client.add(
        /** @type {any} */ ({
          url: sampleUrl,
          dir: '/tmp/dl',
          name: 'file.zip',
          referer: sampleRef,
          user_agent: 'LocalMCP/1.0',
          cookies: 'session=should-never-be-sent',
        })
      );
      assert.equal(addRes.ok, true);
      const addPayload = received.find((r) => r.url === sampleUrl);
      assert.ok(addPayload);
      assert.equal(typeof addPayload.id, 'string');
      assert.ok(/** @type {string} */ (addPayload.id).length <= 64);
      assert.equal(addPayload.silent, true);
      assert.equal('cookies' in addPayload, false);

      const pauseRes = await client.act('pause', [1, 2]);
      assert.deepEqual(pauseRes, { done: [1, 2], skipped: [] });

      const qRes = await client.queueControl('stop_queue', 'night');
      assert.deepEqual(qRes, { done: [1], skipped: [] });

      await client.requestExit();
      const exitPayload = received.find((r) => r.exit === true);
      assert.ok(exitPayload);
      assert.equal(typeof exitPayload.id, 'string');
    } finally {
      await mock.close();
    }
  });

  it('rejects CRLF and NUL injection in custom headers and metadata', async () => {
    const client = new MdmIpcClient({ dataDir: tmpDir });
    const targetUrl = 'https://downloads.test/a.bin';
    await assert.rejects(
      () => client.add({ url: targetUrl, referer: 'https://a.test\r\nX-Injected: 1' }),
      (err) => err instanceof MdmIpcError && err.code === 'invalid_argument'
    );
    await assert.rejects(
      () => client.add({ url: targetUrl, user_agent: 'Agent\nBad' }),
      (err) => err instanceof MdmIpcError && err.code === 'invalid_argument'
    );
    await assert.rejects(
      () => client.act('pause', []),
      (err) => err instanceof MdmIpcError && err.code === 'invalid_argument'
    );
  });

  it('reloads ipc.json automatically after simulated MDM restart (denied and ECONNREFUSED)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-reload-'));
    let activeToken = 'token-v1-aaaaaaaa';
    const srv1 = await startMockIpcServer((msg) => {
      if (msg.token !== activeToken) return 'denied';
      return { downloads: [], speed: 0, queues: ['main'], categories: [], free: 100 };
    });

    const srv2 = await startMockIpcServer((msg) => {
      if (msg.token !== 'token-v2-bbbbbbbb') return 'denied';
      return { downloads: [{ id: 9, name: 'new.bin' }], speed: 10, queues: ['main'], categories: [], free: 200 };
    });

    try {
      // 1. Prime cache with srv1 + token-v1
      await writeFile(path.join(dir, 'ipc.json'), JSON.stringify({ port: srv1.port, token: activeToken }), 'utf8');
      const client = new MdmIpcClient({ dataDir: dir });
      const first = await client.list();
      assert.equal(first.free, 100);

      // 2. Simulate token rotation on same port (denied -> reload -> success)
      activeToken = 'token-v1-rotated';
      await writeFile(path.join(dir, 'ipc.json'), JSON.stringify({ port: srv1.port, token: activeToken }), 'utf8');
      const afterDenied = await client.list();
      assert.equal(afterDenied.free, 100);

      // 3. Simulate full restart on new port (ECONNREFUSED -> reload -> success)
      await srv1.close();
      await writeFile(
        path.join(dir, 'ipc.json'),
        JSON.stringify({ port: srv2.port, token: 'token-v2-bbbbbbbb' }),
        'utf8'
      );
      const afterRestart = await client.list();
      assert.equal(afterRestart.free, 200);
      assert.equal(afterRestart.downloads[0].id, 9);
    } finally {
      await srv1.close().catch(() => {});
      await srv2.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retries busy responses with backoff and maps structured errors without leaking tokens', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-busy-'));
    const secretToken = 'super-secret-token-xyz987654';
    let calls = 0;

    const mock = await startMockIpcServer((msg) => {
      if (msg.query === 'list') {
        calls += 1;
        if (calls < 3) return 'busy';
        return { downloads: [], speed: 0, queues: [], categories: [], free: 42 };
      }
      if (msg.action === 'start_queue') {
        return { error: `Queue missing for token ${secretToken}`, code: 'unknown-queue' };
      }
      return { error: 'Automation API is off', code: 'api-off' };
    });

    try {
      await writeFile(path.join(dir, 'ipc.json'), JSON.stringify({ port: mock.port, token: secretToken }), 'utf8');
      const client = new MdmIpcClient({ dataDir: dir, busyRetryDelaysMs: [5, 10, 15], jitter: false });

      const res = await client.list();
      assert.equal(res.free, 42);
      assert.equal(calls, 3);

      await assert.rejects(
        () => client.queueControl('start_queue', 'nope'),
        (err) => {
          assert.ok(err instanceof MdmIpcError);
          assert.equal(err.code, 'unknown-queue');
          assert.equal(err.message.includes(secretToken), false);
          assert.equal(err.message.includes('[REDACTED]'), true);
          return true;
        }
      );

      await assert.rejects(
        () => client.act('pause', [1]),
        (err) => err instanceof MdmIpcError && err.code === 'api-off'
      );
    } finally {
      await mock.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects oversized response lines exceeding maxLineBytes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-big-'));
    const mock = await startMockIpcServer(() => 'x'.repeat(2048));
    try {
      await writeFile(path.join(dir, 'ipc.json'), JSON.stringify({ port: mock.port, token: 'tok-big' }), 'utf8');
      const client = new MdmIpcClient({ dataDir: dir, maxLineBytes: 512 });
      await assert.rejects(
        () => client.list(),
        (err) => err instanceof MdmIpcError && err.code === 'oversized_response'
      );
    } finally {
      await mock.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('MdmCliClient', () => {
  it('parses video-info, playlist-info, and torrent-info JSON and blocks flag injection', async () => {
    /** @type {Array<{ file: string, args: string[], env: NodeJS.ProcessEnv | undefined }>} */
    const calls = [];
    const videoUrl = 'https://media.test/watch?v=1';
    const playlistUrl = 'https://media.test/playlist';
    const cli = new MdmCliClient({
      cliBin: '/opt/mdm/misterdownloadmanager-cli',
      dataDir: '/tmp/mdm-data',
      execFileFn: async (file, args, opts) => {
        calls.push({ file, args, env: opts.env });
        if (args.includes('video-info')) {
          return {
            stdout: JSON.stringify({
              title: 'Demo Video',
              choices: [{ id: '1080p' }],
              subtitles: ['en'],
              declared: {},
            }),
            stderr: '',
          };
        }
        if (args.includes('playlist-info')) {
          return {
            stdout: `${JSON.stringify({ index: 1, title: 'Ep 1' })}\n${JSON.stringify({ index: 2, title: 'Ep 2' })}\n`,
            stderr: '',
          };
        }
        if (args.includes('torrent-info')) {
          return {
            stdout: JSON.stringify({ name: 'Ubuntu ISO', info_hash: 'abc123', size: 1234, files: ['ubuntu.iso'] }),
            stderr: '',
          };
        }
        return { stdout: '{}', stderr: '' };
      },
    });

    const v = await cli.videoInfo(videoUrl);
    assert.equal(v.title, 'Demo Video');
    assert.deepEqual(calls[0].args, ['--json', 'video-info', '--', videoUrl]);
    assert.equal(calls[0].env?.MDM_DATA_DIR, path.resolve('/tmp/mdm-data'));

    const pl = await cli.playlistInfo(playlistUrl, { from: 2, count: 10 });
    assert.equal(pl.length, 2);
    assert.deepEqual(calls[1].args, ['--json', 'playlist-info', '--from=2', '--count=10', '--', playlistUrl]);

    const t = await cli.torrentInfo('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567');
    assert.equal(t.name, 'Ubuntu ISO');
    assert.equal(t.info_hash, 'abc123');

    // Reject flag injection (leading `-`) and oversized playlist count
    await assert.rejects(() => cli.videoInfo('--output=/etc/passwd'), /must not start with "-"/);
    await assert.rejects(() => cli.torrentInfo('-o'), /must not start with "-"/);
    await assert.rejects(() => cli.videoGet(videoUrl, { format: '--exec=calc' }), /must not start with "-"/);
    await assert.rejects(() => cli.playlistInfo(playlistUrl, { count: 99 }), /between 1 and 50/);
  });

  it('streams video-get progress events and terminates active child trees on stopActiveProcesses', async () => {
    /** @type {number[]} */
    const killedPids = [];
    const videoUrl = 'https://media.test/v';

    const createMockChild = (/** @type {number} */ pid) => {
      const child = Object.assign(new EventEmitter(), {
        pid,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => {
          child.emit('close', null, 'SIGTERM');
          return true;
        },
      });
      return child;
    };

    // 1. Streaming success path
    const cli1 = new MdmCliClient({
      cliBin: '/opt/mdm/cli',
      dataDir: '/tmp/mdm-data',
      spawnFn: /** @type {any} */ (
        () => {
          const child = createMockChild(4242);
          setTimeout(() => {
            child.stdout.write(`${JSON.stringify({ event: 'progress', percent: 50 })}\n`);
            child.stdout.write(`${JSON.stringify({ event: 'done', path: '/dl/video.mp4' })}\n`);
            child.stdout.end();
            child.emit('close', 0, null);
          }, 10);
          return child;
        }
      ),
      killTreeFn: async (pid) => {
        killedPids.push(pid);
      },
    });

    /** @type {Array<Record<string, unknown>>} */
    const events = [];
    const done = await cli1.videoGet(
      videoUrl,
      { quality: '1080', container: 'mp4', embed_subs: true },
      { onProgress: (ev) => events.push(ev) }
    );
    assert.equal(done.path, '/dl/video.mp4');
    assert.equal(events.length, 2);
    assert.equal(cli1.getActiveProcessCount(), 0);

    // 2. Active child teardown via stopActiveProcesses()
    /** @type {ReturnType<typeof createMockChild> | null} */
    let hangingChild = null;
    const cli2 = new MdmCliClient({
      cliBin: '/opt/mdm/cli',
      dataDir: '/tmp/mdm-data',
      spawnFn: /** @type {any} */ (
        () => {
          hangingChild = createMockChild(9876);
          return hangingChild;
        }
      ),
      killTreeFn: async (pid) => {
        killedPids.push(pid);
        hangingChild?.emit('close', null, 'SIGKILL');
      },
    });

    const pending = cli2.videoGet(videoUrl);
    assert.equal(cli2.getActiveProcessCount(), 1);
    await cli2.stopActiveProcesses();
    assert.deepEqual(killedPids, [9876]);
    await assert.rejects(() => pending, /exited with code=null/);
  });

  it('MdmIpcError, readIpcEndpoint, and killProcessTree handle validation and invalid/self PIDs', async () => {
    const err = new MdmIpcError('Not found', 'ENOENT', true);
    assert.equal(err.name, 'MdmIpcError');
    assert.equal(err.code, 'ENOENT');
    assert.equal(err.message, 'Not found');
    assert.equal(err.retryable, true);

    const epDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-ep-'));
    try {
      await assert.rejects(() => readIpcEndpoint(epDir), /ENOENT/);

      await writeFile(path.join(epDir, 'ipc.json'), 'not-json');
      await assert.rejects(() => readIpcEndpoint(epDir));

      await writeFile(path.join(epDir, 'ipc.json'), JSON.stringify({ port: 0, token: 'tok-123' }));
      await assert.rejects(() => readIpcEndpoint(epDir));

      await writeFile(path.join(epDir, 'ipc.json'), JSON.stringify({ port: 49999, token: 'tok-123' }));
      const ep = await readIpcEndpoint(epDir);
      assert.equal(ep.port, 49999);
      assert.equal(ep.token, 'tok-123');
    } finally {
      await rm(epDir, { recursive: true, force: true });
    }

    await assert.doesNotReject(() => killProcessTree(0));
    await assert.doesNotReject(() => killProcessTree(-1));
    await assert.doesNotReject(() => killProcessTree(process.pid));
  });
});

describe('mdm-client branch coverage', () => {
  it('covers readIpcEndpoint and MdmIpcClient validation and response parsing branches', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-cli-'));
    const tmpDir = await realpath(rawTmp);
    const ipcFile = path.join(tmpDir, 'ipc.json');

    try {
      const client = new MdmIpcClient({ dataDir: tmpDir });
      assert.equal(client.dataDir, tmpDir);
      client.invalidateEndpointCache();

      // Missing ipc.json
      await assert.rejects(() => /** @type {any} */ (client)._loadEndpoint(true), MdmIpcError);

      // Non-object JSON
      await writeFile(ipcFile, '"hello"', 'utf8');
      await assert.rejects(() => readIpcEndpoint(tmpDir), /not a valid JSON object/i);

      // Invalid port
      await writeFile(ipcFile, JSON.stringify({ port: 99999, token: 'abc' }), 'utf8');
      await assert.rejects(() => readIpcEndpoint(tmpDir), /invalid port/i);

      // Empty token
      await writeFile(ipcFile, JSON.stringify({ port: 12345, token: '   ' }), 'utf8');
      await assert.rejects(() => readIpcEndpoint(tmpDir), /empty token/i);

      // Valid endpoint
      await writeFile(ipcFile, JSON.stringify({ port: 12345, token: 'tok' }), 'utf8');
      const ep = await readIpcEndpoint(tmpDir);
      assert.equal(ep.port, 12345);
      assert.equal(ep.token, 'tok');

      // add() validation branches
      await assert.rejects(() => client.add(/** @type {any} */ ({ url: '' })), /non-empty string/i);
      await assert.rejects(() => client.add({ url: 'https://example.com/a\r\nb' }), /Invalid control characters/i);
      await assert.rejects(
        () => client.add({ url: 'https://example.com/a', dir: /** @type {any} */ (123) }),
        /must be a string/i
      );

      // Stub send() to test add(), act(), queueControl() response mapping
      /** @type {Array<Record<string, unknown>>} */
      const sent = [];
      /** @type {any} */ (client).send = async (/** @type {Record<string, unknown>} */ payload) => {
        sent.push(payload);
        if (payload.action === 'pause' || payload.action === 'start_queue') {
          return { done: [1], skipped: [{ id: 2, why: 'already paused' }, null] };
        }
        return { ok: true, id: 7 };
      };

      const addRes = await client.add({
        id: 'req-1',
        url: 'https://example.com/file.zip',
        dir: '/tmp',
        name: 'file.zip',
        later: true,
      });
      assert.equal(addRes.id, 7);
      assert.equal(sent[0].later, true);

      // act() validation & mapping
      await assert.rejects(() => client.act(/** @type {any} */ ('bogus'), [1]), /Unsupported download action/);
      await assert.rejects(() => client.act('pause', []), /at least one numeric ID/);
      await assert.rejects(() => client.act('pause', [-1]), /Invalid download ID/);
      const actRes = await client.act('pause', [1, 2]);
      assert.deepEqual(actRes.done, [1]);
      assert.deepEqual(actRes.skipped, [{ id: 2, why: 'already paused' }]);

      // queueControl() validation & mapping
      await assert.rejects(() => client.queueControl(/** @type {any} */ ('bogus')), /Unsupported queue action/);
      const qRes = await client.queueControl('start_queue', 'main');
      assert.deepEqual(qRes.done, [1]);
      assert.equal(qRes.skipped.length, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers MdmCliClient argument guards, JSON/NDJSON parsing, playlist, torrent, and updateHelpers', async () => {
    const noBinClient = new MdmCliClient({ dataDir: '/tmp', cliBin: () => null });
    assert.throws(() => /** @type {any} */ (noBinClient)._resolveCliBin(), /not installed or unavailable/i);
    assert.equal(noBinClient.getActiveProcessCount(), 0);

    /** @type {(file: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} */
    let mockExec = async () => ({ stdout: '{}', stderr: '' });
    const cli = new MdmCliClient({
      dataDir: '/tmp',
      cliBin: '/fake/mdm-cli',
      execFileFn: async (file, args) => mockExec(file, args),
    });

    // _parseSingleJson edge cases
    assert.throws(() => /** @type {any} */ (cli)._parseSingleJson('   ', 'test'), /empty output/i);
    assert.throws(
      () => /** @type {any} */ (cli)._parseSingleJson(JSON.stringify({ error: 'cli failed' }), 'test'),
      /cli failed/
    );
    assert.deepEqual(/** @type {any} */ (cli)._parseSingleJson('log line\n{"ok":true}\n', 'test'), { ok: true });
    assert.throws(
      () => /** @type {any} */ (cli)._parseSingleJson('log line\n{"error":"line fail"}\n', 'test'),
      /line fail/
    );
    assert.throws(() => /** @type {any} */ (cli)._parseSingleJson('not json at all', 'test'), /invalid JSON/i);

    // assertSafeCliArg guards via videoInfo
    await assert.rejects(() => cli.videoInfo(''), /Missing required CLI argument/);
    await assert.rejects(() => cli.videoInfo('https://example.com\nbad'), /Invalid control characters/);
    await assert.rejects(() => cli.videoInfo('--evil-flag'), /must not start with "-"/);

    // videoInfo success
    mockExec = async () => ({
      stdout: JSON.stringify({ title: 'Clip', choices: [{ id: '1' }], subtitles: ['en'], declared: { ok: 1 } }),
      stderr: '',
    });
    const vid = await cli.videoInfo('https://example.com/v');
    assert.equal(vid.title, 'Clip');
    assert.equal(vid.choices.length, 1);

    // playlistInfo validation & formats (empty, JSON array, NDJSON, error line)
    await assert.rejects(() => cli.playlistInfo('https://example.com/pl', { from: 0 }), /integer >= 1/);
    await assert.rejects(() => cli.playlistInfo('https://example.com/pl', { count: 999 }), /between 1 and/);

    mockExec = async () => ({ stdout: '   ', stderr: '' });
    assert.deepEqual(await cli.playlistInfo('https://example.com/pl'), []);

    mockExec = async () => ({ stdout: JSON.stringify([{ id: 1 }, null, { id: 2 }]), stderr: '' });
    const arrPl = await cli.playlistInfo('https://example.com/pl', { from: 1, count: 5 });
    assert.equal(arrPl.length, 2);

    mockExec = async () => ({ stdout: 'not-json\n{"id":10}\n{"id":11}\n', stderr: '' });
    const ndPl = await cli.playlistInfo('https://example.com/pl');
    assert.equal(ndPl.length, 2);

    mockExec = async () => ({ stdout: '{"error":"playlist blocked"}\n', stderr: '' });
    await assert.rejects(() => cli.playlistInfo('https://example.com/pl'), /playlist blocked/);

    // torrentInfo
    mockExec = async () => ({
      stdout: JSON.stringify({ name: 'iso', info_hash: 'abc', size: 1024, files: [{ path: 'a' }] }),
      stderr: '',
    });
    const tor = await cli.torrentInfo('magnet:?xt=urn:btih:1234');
    assert.equal(tor.name, 'iso');
    assert.equal(tor.size, 1024);

    // updateHelpers JSON & non-JSON
    mockExec = async () => ({ stdout: JSON.stringify({ updated: true }), stderr: '' });
    const updJson = await cli.updateHelpers();
    assert.equal(updJson.ok, true);
    assert.deepEqual(updJson.details, { updated: true });

    mockExec = async () => ({ stdout: 'yt-dlp is up to date', stderr: '' });
    const updTxt = await cli.updateHelpers();
    assert.equal(updTxt.ok, true);
    assert.equal(updTxt.details, null);

    // videoGet invalid name guard
    await assert.rejects(() => cli.videoGet('https://example.com/v', { name: '../escape.mp4' }), /Invalid name/);
    await assert.rejects(() => cli.videoGet('https://example.com/v', { name: '-bad.mp4' }), /Invalid name/);
  });
});
