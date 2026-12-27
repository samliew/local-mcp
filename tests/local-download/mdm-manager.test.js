// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { MdmCliClient, MdmIpcClient } from '../../src/local-download/mdm-client.js';
import {
  DEFAULT_MDM_VERSION,
  parseMdmSelfCheckOutput,
  parseSha256Sums,
  resolveDefaultMdmBinDir,
  resolveMdmAssetName,
  resolveMdmBinaries,
} from '../../src/local-download/mdm-installer.js';
import {
  buildMdmSpawnArgs,
  buildMdmSpawnEnv,
  MDM_NOT_INSTALLED_MESSAGE,
  MdmManager,
  redactMdmLog,
  isLocalLoopbackPortOpen,
} from '../../src/local-download/mdm-manager.js';

/**
 * Starts a minimal loopback TCP JSON-line server simulating MDM's Automation API.
 *
 * @param {string} token
 * @param {{ onExit?: () => void }} [hooks]
 * @returns {Promise<{ port: number, calls: Array<Record<string, unknown>>, close: () => Promise<void> }>}
 */
async function startFakeMdmServer(token, hooks = {}) {
  /** @type {Array<Record<string, unknown>>} */
  const calls = [];
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const msg = JSON.parse(buf.slice(0, nl).trim());
      buf = buf.slice(nl + 1);
      calls.push(msg);
      if (msg.token !== token) {
        socket.end('denied\n');
        return;
      }
      if (typeof msg.api === 'boolean') {
        socket.end(`${JSON.stringify({ api: msg.api })}\n`);
        return;
      }
      if (msg.query === 'list') {
        socket.end(
          `${JSON.stringify({ downloads: [], speed: 0, queues: ['main'], categories: [], free: 10_000_000_000 })}\n`
        );
        return;
      }
      if (msg.exit === true) {
        socket.end(`${JSON.stringify({ ok: true })}\n`);
        hooks.onExit?.();
        return;
      }
      socket.end(`${JSON.stringify({ ok: true })}\n`);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());
  return {
    port: addr.port,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

/**
 * Creates a controllable fake ChildProcess EventEmitter.
 *
 * @param {number} pid
 */
function createFakeChild(pid) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: /** @type {number | null} */ (null),
    signalCode: /** @type {NodeJS.Signals | null} */ (null),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    triggerExit(/** @type {number | null} */ code = 0, /** @type {NodeJS.Signals | null} */ signal = null) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
    },
  });
  return child;
}

describe('redactMdmLog', () => {
  it('strips IPC tokens, Cookie/Authorization headers, signed URL params, and long hex secrets', () => {
    const signedUrl = ['https://cdn.downloads.test/a.zip', 'X-Amz-Signature=deadbeef1234&sig=9999&token=tok_val'].join(
      '?'
    );
    const raw = [
      'IPC payload {"token":"my-secret-tok-999","query":"list"}',
      'Header Cookie: sessionid=abc123; csrf=xyz',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      `URL ${signedUrl}`,
      'Raw hex 0123456789abcdef0123456789abcdef01234567',
      'Extra my-extra-secret-value here',
    ].join('\n');

    const cleaned = redactMdmLog(raw, ['my-extra-secret-value']);
    assert.equal(cleaned.includes('my-secret-tok-999'), false);
    assert.equal(cleaned.includes('sessionid=abc123'), false);
    assert.equal(cleaned.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(cleaned.includes('deadbeef1234'), false);
    assert.equal(cleaned.includes('tok_val'), false);
    assert.equal(cleaned.includes('0123456789abcdef0123456789abcdef01234567'), false);
    assert.equal(cleaned.includes('my-extra-secret-value'), false);
    assert.equal(cleaned.includes('[REDACTED]'), true);
    assert.equal(cleaned.includes('[REDACTED_HEX]'), true);
  });
});

describe('MdmManager', () => {
  it('transitions cleanly to not_installed without throwing when MDM binary is absent', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-missing-'));
    try {
      /** @type {string[]} */
      const states = [];
      const mgr = new MdmManager({
        binDir: path.join(tmpDir, 'bin'),
        dataDir: path.join(tmpDir, 'data'),
        resolveBinariesFn: () => ({
          installed: false,
          appBin: null,
          cliBin: null,
          source: null,
          versionInfo: null,
        }),
      });
      mgr.on('state', (snap) => states.push(snap.state));

      await mgr.start();
      const snap = mgr.getSnapshot();
      assert.equal(snap.state, 'not_installed');
      assert.equal(snap.installed, false);
      assert.equal(snap.lastError, MDM_NOT_INSTALLED_MESSAGE);
      assert.ok(states.includes('not_installed'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('starts headless with MDM_REMOTE=off/MDM_ARIA2=off, tolerates transient ipc.json errors, enables api, and stops gracefully', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-life-')));
    const dataDir = path.join(tmpDir, 'data');
    const dlDir = path.join(tmpDir, 'Downloads');
    const token = 'fresh-mdm-token-abcdef123456';
    const fakeChild = createFakeChild(55101);
    const srv = await startFakeMdmServer(token, {
      onExit: () => setTimeout(() => fakeChild.triggerExit(0, null), 10),
    });

    /** @type {Array<{ args: string[], env: NodeJS.ProcessEnv | undefined }>} */
    const spawns = [];
    let readAttempts = 0;
    let cliStopped = false;
    let killTreeCalled = false;

    const cliClient = new MdmCliClient({ cliBin: '/bin/cli', dataDir });
    cliClient.stopActiveProcesses = async () => {
      cliStopped = true;
    };

    try {
      /** @type {string[]} */
      const stateHistory = [];
      const mgr = new MdmManager({
        binDir: path.join(tmpDir, 'bin'),
        dataDir,
        homeDir: tmpDir,
        settings: { defaultDownloadDir: dlDir },
        ipcPollIntervalMs: 15,
        startupTimeoutMs: 5_000,
        stopTimeoutMs: 1_500,
        cliClient,
        resolveBinariesFn: () => ({
          installed: true,
          appBin: '/bin/misterdownloadmanager',
          cliBin: '/bin/misterdownloadmanager-cli',
          source: 'managed',
          versionInfo: { version: '0.6.0', asset: 'test', sha256: '0'.repeat(64), installedAt: '2026-01-01T00:00:00Z' },
        }),
        validatePathSafetyFn: (p) => ({ safe: true, resolvedPath: path.resolve(p) }),
        readIpcEndpointFn: async (dir) => {
          readAttempts += 1;
          if (readAttempts === 1) {
            const err = Object.assign(new Error('busy'), { code: 'EBUSY' });
            throw err;
          }
          if (readAttempts === 2) {
            throw new SyntaxError('Unexpected end of JSON input');
          }
          const raw = await import('node:fs/promises').then((fs) => fs.readFile(path.join(dir, 'ipc.json'), 'utf8'));
          const parsed = JSON.parse(raw);
          return { port: parsed.port, token: parsed.token, mtimeMs: Date.now() };
        },
        spawnFn: /** @type {any} */ (
          (
            /** @type {string} */ _bin,
            /** @type {string[]} */ args,
            /** @type {{ env?: NodeJS.ProcessEnv }} */ opts
          ) => {
            spawns.push({ args, env: opts.env });
            setTimeout(async () => {
              fakeChild.stdout.write(`Booting with token=${token}\n`);
              await writeFile(path.join(dataDir, 'ipc.json'), JSON.stringify({ port: srv.port, token }), 'utf8');
            }, 20);
            return fakeChild;
          }
        ),
        killTreeFn: async () => {
          killTreeCalled = true;
        },
      });

      mgr.on('state', (snap) => stateHistory.push(snap.state));
      await mgr.start();

      assert.equal(spawns.length, 1);
      const capturedSpawn = spawns[0];
      assert.deepEqual(capturedSpawn.args, ['--headless', '--data', dataDir, '--downloads', path.resolve(dlDir)]);
      assert.equal(capturedSpawn.env?.MDM_REMOTE, 'off');
      assert.equal(capturedSpawn.env?.MDM_ARIA2, 'off');
      assert.equal(capturedSpawn.env?.MDM_DATA_DIR, dataDir);
      assert.equal(capturedSpawn.env?.MDM_DOWNLOADS, path.resolve(dlDir));
      assert.ok(readAttempts >= 3);

      // Verify api: true + list() handshake occurred
      assert.ok(srv.calls.some((c) => c.api === true));
      assert.ok(srv.calls.some((c) => c.query === 'list'));

      const runningSnap = mgr.getSnapshot();
      assert.equal(runningSnap.state, 'running');
      assert.equal(runningSnap.pid, 55101);
      assert.equal(runningSnap.ipcPort, srv.port);
      assert.equal(runningSnap.downloadDirValid, true);
      assert.equal(runningSnap.version, '0.6.0');

      // Verify runtime-vs-settings separation
      const upd = mgr.updateSettings({ defaultDownloadDir: path.join(tmpDir, 'OtherDownloads') });
      assert.equal(upd.runtimeSettingsChanged, true);
      assert.equal(mgr.getSnapshot().downloadDir, path.resolve(dlDir));

      // Verify log redaction hid the token
      const logsText = mgr
        .getLogs()
        .map((l) => l.text)
        .join('\n');
      assert.equal(logsText.includes(token), false);

      // Stop gracefully via IPC exit without needing tree-kill
      await mgr.stop();
      assert.equal(cliStopped, true);
      assert.equal(killTreeCalled, false);
      assert.ok(srv.calls.some((c) => c.exit === true));
      assert.equal(mgr.getSnapshot().state, 'stopped');
      assert.equal(mgr.getSnapshot().pid, null);
      assert.equal(mgr.getSnapshot().ipcPort, null);
      assert.deepEqual(stateHistory.slice(0, 2), ['starting', 'running']);
      assert.equal(stateHistory[stateHistory.length - 1], 'stopped');
    } finally {
      await srv.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('clears orphaned MDM instance before spawning and falls back to tree-kill if exit is ignored', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-orphan-'));
    const dataDir = path.join(tmpDir, 'data');
    await import('node:fs/promises').then((fs) => fs.mkdir(dataDir, { recursive: true }));

    const orphanToken = 'orphan-token-11111111';
    const freshToken = 'fresh-token-22222222';
    let orphanExited = false;
    const orphanSrv = await startFakeMdmServer(orphanToken, {
      onExit: () => {
        orphanExited = true;
        void orphanSrv.close();
      },
    });
    const freshSrv = await startFakeMdmServer(freshToken); // Intentionally ignores exit
    const fakeChild = createFakeChild(77202);
    /** @type {number[]} */
    const killedPids = [];

    try {
      // Pre-populate ipc.json pointing to the orphaned instance
      await writeFile(
        path.join(dataDir, 'ipc.json'),
        JSON.stringify({ port: orphanSrv.port, token: orphanToken }),
        'utf8'
      );

      const mgr = new MdmManager({
        binDir: path.join(tmpDir, 'bin'),
        dataDir,
        homeDir: tmpDir,
        ipcPollIntervalMs: 15,
        orphanWaitMs: 500,
        stopTimeoutMs: 120,
        resolveBinariesFn: () => ({
          installed: true,
          appBin: '/bin/mdm',
          cliBin: '/bin/mdm-cli',
          source: 'managed',
          versionInfo: null,
        }),
        validatePathSafetyFn: () => ({ safe: false, resolvedPath: '', reason: 'Unsafe test Downloads path' }),
        spawnFn: /** @type {any} */ (
          () => {
            setTimeout(async () => {
              await writeFile(
                path.join(dataDir, 'ipc.json'),
                JSON.stringify({ port: freshSrv.port, token: freshToken }),
                'utf8'
              );
            }, 25);
            return fakeChild;
          }
        ),
        killTreeFn: async (pid) => {
          killedPids.push(pid);
          fakeChild.triggerExit(null, 'SIGKILL');
        },
      });

      await mgr.start();
      assert.equal(orphanExited, true);
      const snap = mgr.getSnapshot();
      assert.equal(snap.state, 'running');
      assert.equal(snap.ipcPort, freshSrv.port);
      // Verify graceful degradation when default ~/Downloads fails safety validation
      assert.equal(snap.downloadDirValid, false);
      assert.ok(snap.configWarning && snap.configWarning.includes('Unsafe test Downloads path'));
      assert.equal(snap.downloadDir, path.join(dataDir, 'downloads-staging'));

      // Stop falls back to tree-kill when freshSrv ignores IPC exit
      await mgr.stop();
      assert.deepEqual(killedPids, [77202]);
      assert.equal(mgr.getSnapshot().state, 'stopped');
    } finally {
      await orphanSrv.close().catch(() => {});
      await freshSrv.close().catch(() => {});
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('halts crash auto-restart after 5 crashes within 5 minutes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-crash-'));
    const dataDir = path.join(tmpDir, 'data');
    const token = 'crash-token-33333333';
    const srv = await startFakeMdmServer(token);

    /** @type {Array<ReturnType<typeof createFakeChild>>} */
    const spawned = [];
    let haltedMsg = '';

    try {
      const mgr = new MdmManager({
        binDir: path.join(tmpDir, 'bin'),
        dataDir,
        homeDir: tmpDir,
        ipcPollIntervalMs: 10,
        crashBackoffBaseMs: 10,
        startupTimeoutMs: 3_000,
        resolveBinariesFn: () => ({
          installed: true,
          appBin: '/bin/mdm',
          cliBin: null,
          source: 'managed',
          versionInfo: null,
        }),
        validatePathSafetyFn: (p) => ({ safe: true, resolvedPath: path.resolve(p) }),
        spawnFn: /** @type {any} */ (
          () => {
            const child = createFakeChild(80000 + spawned.length);
            spawned.push(child);
            setTimeout(async () => {
              await writeFile(
                path.join(dataDir, 'ipc.json'),
                JSON.stringify({ port: srv.port, token: `${token}` }),
                'utf8'
              );
            }, 5);
            return child;
          }
        ),
        ipcClient: new MdmIpcClient({ dataDir }),
      });

      const haltedPromise = new Promise((resolve) => {
        mgr.once('crash_halted', (msg) => {
          haltedMsg = msg;
          resolve(undefined);
        });
      });

      // Every time MDM reaches 'running', simulate an immediate unexpected crash
      mgr.on('state', (snap) => {
        if (snap.state === 'running') {
          const current = spawned[spawned.length - 1];
          setTimeout(() => current?.triggerExit(1, null), 5);
        }
      });

      await mgr.start();
      await haltedPromise;

      assert.equal(mgr.getSnapshot().state, 'crashed');
      assert.match(haltedMsg, /crashed 5 times within 5 minutes/i);
      assert.equal(spawned.length, 5);
    } finally {
      await srv.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('mdm-installer and mdm-manager helpers handle binDir, asset resolution, checksums, and spawn config', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-cov-'));
    try {
      const dir = resolveDefaultMdmBinDir({ LOCALAPPDATA: tmpDir });
      assert.ok(dir.includes('mdm'));

      const winAsset = resolveMdmAssetName(DEFAULT_MDM_VERSION, 'win32', 'x64');
      assert.ok(winAsset.endsWith('.zip') || winAsset.endsWith('.tar.gz'));
      assert.throws(() => resolveMdmAssetName(DEFAULT_MDM_VERSION, 'sunos', 'x64'), /No official portable/i);

      const hash = 'a'.repeat(64);
      const sums = `${hash}  ${winAsset}\n`;
      assert.equal(parseSha256Sums(sums, winAsset), hash);
      assert.equal(parseSha256Sums(sums, 'other.zip'), null);

      const bins = await resolveMdmBinaries({ binDir: tmpDir });
      assert.equal(bins.installed, false);

      assert.equal(parseMdmSelfCheckOutput(JSON.stringify({ ok: true, version: '0.6.0' }), 0).ok, true);
      assert.equal(parseMdmSelfCheckOutput('not-json', 1).ok, false);

      const redacted = redactMdmLog('token=secret123', ['secret123']);
      assert.ok(!redacted.includes('secret123'));
      assert.ok(redacted.includes('[REDACTED]'));

      assert.ok(Array.isArray(buildMdmSpawnArgs({ dataDir: tmpDir, downloadDir: tmpDir })));
      assert.equal(typeof buildMdmSpawnEnv({ dataDir: tmpDir, downloadDir: tmpDir }), 'object');
      assert.ok(new MdmManager({ settings: { enabled: false } }));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('mdm-manager redaction, spawn args/env, and loopback probe edge cases', () => {
  it('redacts secrets and extra sensitive tokens in MDM logs', () => {
    const raw = 'Authorization: Bearer secret12345 api_key=mykey999 custom=MY_CUSTOM_SECRET';
    const redacted = redactMdmLog(raw, ['MY_CUSTOM_SECRET']);
    assert.ok(!redacted.includes('secret12345'));
    assert.ok(!redacted.includes('mykey999'));
    assert.ok(!redacted.includes('MY_CUSTOM_SECRET'));
  });

  it('builds spawn args and scrubbed env cleanly', () => {
    const args = buildMdmSpawnArgs({ dataDir: '/tmp/mdm-data', downloadDir: '/tmp/mdm-dl' });
    assert.ok(Array.isArray(args));
    assert.ok(args.length > 0);

    const env = buildMdmSpawnEnv({
      dataDir: '/tmp/mdm-data',
      downloadDir: '/tmp/mdm-dl',
      baseEnv: { PATH: '/usr/bin', SECRET_KEY: 'hide-me' },
    });
    assert.equal(typeof env, 'object');
    assert.equal(env.PATH, '/usr/bin');
  });

  it('detects open and closed local loopback ports reliably', async () => {
    const server = net.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      assert.equal(await isLocalLoopbackPortOpen(port, 300), true);
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
    assert.equal(await isLocalLoopbackPortOpen(port, 200), false);
  });
});
