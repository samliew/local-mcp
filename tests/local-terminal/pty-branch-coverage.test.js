// @ts-check
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir, waitFor } from '../helpers/test-utils.js';
import { PtyManager, defaultShell } from '../../src/local-terminal/pty-manager.js';

const WORKER_PATH = path.resolve(process.cwd(), 'src/local-terminal/pty-supervisor-worker.js');

/**
 * Helper to connect to the supervisor worker Unix socket and run NDJSON RPCs.
 * @param {string} socketPath
 */
async function connectIpcClient(socketPath) {
  const socket = /** @type {net.Socket} */ (
    await new Promise((resolve, reject) => {
      const s = net.connect(socketPath, () => resolve(s));
      s.once('error', reject);
    })
  );
  let buf = '';
  /** @type {Map<string, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
  const pending = new Map();
  /** @type {Array<Record<string, unknown>>} */
  const events = [];

  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(String(msg.error)));
        else p?.resolve(msg.result);
      } else {
        events.push(msg);
      }
    }
  });

  let seq = 0;
  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   */
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = `r${++seq}`;
      pending.set(id, { resolve, reject });
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });

  return { socket, call, events };
}

describe('local-terminal pty-supervisor-worker.js coverage', () => {
  it('exits with code 2 when required env vars are missing', async () => {
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [WORKER_PATH], {
        env: { ...process.env, LOCAL_MCP_PTY_SUPERVISOR_SOCKET: '', LOCAL_MCP_PTY_SUPERVISOR_TOKEN: '' },
        stdio: 'ignore',
      });
      child.once('exit', (c) => resolve(c));
    });
    assert.equal(code, 2);
  });

  it('exercises auth, invalid JSON, session lifecycle, error guards, and shutdown', async (t) => {
    const dir = await createTempDir('lmcp-pty-worker-', t);
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\lmcp-pty-sup-${crypto.randomBytes(8).toString('hex')}`
        : path.join(dir, 'sup.sock');
    const metaPath = path.join(dir, 'sup.json');
    const token = crypto.randomBytes(32).toString('hex');
    const notADir = path.join(dir, 'file.txt');
    await writeFile(notADir, 'x', 'utf8');

    const child = spawn(process.execPath, [WORKER_PATH], {
      env: {
        ...process.env,
        LOCAL_MCP_PTY_SUPERVISOR_SOCKET: socketPath,
        LOCAL_MCP_PTY_SUPERVISOR_META: metaPath,
        LOCAL_MCP_PTY_SUPERVISOR_TOKEN: token,
      },
      stdio: 'ignore',
    });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGTERM');
    });

    await waitFor(
      async () => {
        try {
          const s = await new Promise((resolve, reject) => {
            const sock = net.connect(socketPath, () => resolve(sock));
            sock.once('error', reject);
          });
          s.destroy();
          return true;
        } catch {
          return false;
        }
      },
      { timeoutMs: 5000, message: 'supervisor socket did not come up' }
    );

    // Unauthenticated client rejected
    const badClient = await connectIpcClient(socketPath);
    await assert.rejects(() => badClient.call('auth', { token: 'wrong' }), /Unauthorised/);
    badClient.socket.destroy();

    // Authenticated client exercises all RPC branches
    const client = await connectIpcClient(socketPath);
    t.after(() => client.socket.destroy());

    // Invalid JSON frame produces error event without killing connection
    client.socket.write('{not valid json\n');
    await waitFor(() => client.events.some((e) => e.error === 'Invalid JSON frame'), { timeoutMs: 2000 });

    const authOk = await client.call('auth', { token });
    assert.equal(authOk.ok, true);
    const ping = await client.call('ping');
    assert.equal(ping.ok, true);
    await client.call('subscribe');

    // Unknown method
    await assert.rejects(() => client.call('no_such_method'), /Unknown supervisor method/);

    // Guard errors on create
    await assert.rejects(() => client.call('create', { elevated: true }), /Elevated/);
    await assert.rejects(() => client.call('create', { cwd: notADir }), /not a directory/);

    // Unknown session errors
    await assert.rejects(() => client.call('write', { id: 'missing', data: 'x' }), /not found/);
    await assert.rejects(() => client.call('resize', { id: 'missing', cols: 80, rows: 24 }), /not found/);
    await assert.rejects(() => client.call('read', { id: 'missing' }), /not found/);
    const killMissing = await client.call('kill', { id: 'missing' });
    assert.equal(killMissing.existed, false);

    // Create real session with env sanitization (blocked LD_PRELOAD dropped, safe var kept)
    const created = await client.call('create', {
      id: 's1',
      cwd: dir,
      cols: 10, // clamped to 20
      rows: 999, // clamped to 200
      shell: defaultShell(),
      env: { LD_PRELOAD: '/evil.so', SAFE_TEST_VAR: 'ok' },
    });
    assert.equal(created.session.id, 's1');
    assert.equal(created.session.cols, 20);
    assert.equal(created.session.rows, 200);

    // Duplicate live id rejected
    await assert.rejects(() => client.call('create', { id: 's1', cwd: dir }), /already exists/);

    await client.call('resize', { id: 's1', cols: 80, rows: 24 });
    await client.call('write', { id: 's1', data: 'echo WORKER_MARKER\n' });
    await waitFor(
      async () => {
        const r = await client.call('read', { id: 's1', offset: 0 });
        return String(r.data || '').includes('WORKER_MARKER');
      },
      { timeoutMs: 4000, message: 'worker session did not echo marker' }
    );

    const listed = await client.call('list', { includeBuffer: true });
    assert.equal(listed.sessions.length, 1);
    assert.ok(String(listed.sessions[0].buffer).includes('WORKER_MARKER'));

    const killed = await client.call('kill', { id: 's1' });
    assert.equal(killed.existed, true);

    const exitedPromise = new Promise((resolve) => child.once('exit', (c) => resolve(c)));
    await client.call('shutdown');
    const exitCode = await exitedPromise;
    assert.equal(exitCode, 0);
  });
});

describe('local-terminal pty-manager.js branch coverage', () => {
  it('covers elevated session lifecycle, notifications, write errors, and execOneShot', async (t) => {
    const dir = await createTempDir('lmcp-pty-elev-', t);
    const notADir = path.join(dir, 'file.txt');
    await writeFile(notADir, 'x', 'utf8');

    const helper = /** @type {any} */ (new EventEmitter());
    helper.isActive = true;
    helper.hasCapability = (/** @type {string} */ cap) => cap === 'terminal.pty' || cap === 'terminal.exec';
    let failWrite = false;
    helper.request = async (/** @type {string} */ method, /** @type {any} */ params) => {
      if (method === 'terminal.pty.create') return { pid: 99999 };
      if (method === 'terminal.pty.write') {
        if (failWrite) throw new Error('elev write boom');
        return { ok: true };
      }
      if (method === 'terminal.pty.resize') return { ok: true };
      if (method === 'terminal.pty.kill') return { ok: true };
      if (method === 'terminal.exec') {
        return { exitCode: 0, stdout: `elev:${params.command}`, stderr: '', timedOut: false };
      }
      return {};
    };

    const mgr = new PtyManager({
      maxSessions: 2,
      elevatedHelper: helper,
      getAllowedShells: () => [defaultShell()],
    });
    t.after(async () => {
      await mgr.stopAll();
    });

    // Guard errors
    await assert.rejects(() => mgr.createSession({ shell: '/no/such/shell' }), /allowedShells/);
    await assert.rejects(() => mgr.createSession({ cwd: notADir }), /not a directory/);

    // Elevated create + notifications + resize + read + write error
    const sess = await mgr.createSession({ cwd: dir, elevated: true });
    assert.equal(sess.backend, 'elevated-pipe');
    assert.equal(mgr.isElevatedSession(sess.id), true);

    helper.emit('notification', { method: 'pty.data', params: { sessionId: sess.id, data: 'hi\x1b[31mred\x1b[0m' } });
    assert.ok(mgr.getRawBuffer(sess.id).includes('hi'));
    const readStripped = mgr.readSession(sess.id, { offset: 0, strip: true });
    assert.equal(readStripped.output, 'hired');
    const readRaw = mgr.readSession(sess.id, { offset: 0, strip: false, allowLargeRead: true });
    assert.ok(readRaw.output.includes('\x1b[31m'));

    // Subscribe + listener error swallowed + unsubscribe
    const unsub = mgr.subscribe(sess.id, () => {
      throw new Error('listener boom');
    });
    helper.emit('notification', { method: 'pty.data', params: { sessionId: sess.id, data: '!' } });
    unsub();

    // Resize clamps & handles NaN
    assert.deepEqual(mgr.resizeSession(sess.id, 10, 999), { cols: 20, rows: 120 });
    assert.deepEqual(mgr.resizeSession(sess.id, Number.NaN, Number.NaN), { cols: 20, rows: 120 });

    // Write error when helper becomes inactive marks session exited
    failWrite = true;
    helper.isActive = false;
    await mgr.writeSession(sess.id, 'dir\n', { waitMs: 25 });
    assert.equal(mgr.getSession(sess.id)?.alive, false);

    // Dead session guards
    assert.throws(() => mgr.resizeSession(sess.id, 80, 24), /not alive/);
    await assert.rejects(() => mgr.writeSession(sess.id, 'x'), /already exited/);
    await assert.rejects(() => mgr.signalSession(sess.id, 'SIGINT'), /already exited/);

    // Elevated exit notification path on a second session
    const sess2 = await mgr.createSession({ cwd: dir, elevated: true });
    helper.emit('notification', { method: 'pty.exit', params: { sessionId: sess2.id, exitCode: 7 } });
    assert.equal(mgr.getSession(sess2.id)?.exitCode, 7);

    // killElevatedSessions
    const sess3 = await mgr.createSession({ cwd: dir, elevated: true });
    assert.equal(await mgr.killElevatedSessions(), 1);
    assert.equal(mgr.getSession(sess3.id), null);

    // Elevated execOneShot
    const elevRes = await mgr.execOneShot('whoami', { cwd: dir, elevated: true });
    assert.equal(elevRes.elevated, true);
    assert.equal(elevRes.output, 'elev:whoami');
    await assert.rejects(() => mgr.execOneShot('whoami', { cwd: notADir, elevated: true }), /not a directory/);

    // execOneShot guards
    await assert.rejects(() => mgr.execOneShot('   '), /required/);
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => mgr.execOneShot('echo hi', { signal: ac.signal }), /cancelled/);

    // Non-elevated execOneShot
    const oneShot = await mgr.execOneShot('echo ONESHOT_OK', { cwd: dir, strip: false });
    assert.equal(oneShot.exitCode, 0);
    assert.ok(oneShot.output.includes('ONESHOT_OK'));
  });

  it('covers supervisor adoption, disconnect, keepPersistent stopAll, and unknown-session guards', async (t) => {
    const dir = await createTempDir('lmcp-pty-sup-', t);
    const sup = /** @type {any} */ (new EventEmitter());
    let connectResult = true;
    let disconnectCount = 0;
    let shutdownCount = 0;
    sup.connectExisting = async () => connectResult;
    sup.subscribe = async () => {};
    sup.ensureRunning = async () => true;
    sup.isConnected = () => true;
    sup.listSessions = async () => [
      {
        id: 'adopted-1',
        shell: defaultShell(),
        cwd: dir,
        pid: 12345,
        backend: 'pipe',
        alive: true,
        exitCode: null,
        cols: 80,
        rows: 24,
        buffer: 'booted\n',
        baseOffset: 0,
        nextOffset: 7,
      },
      {
        id: 'skip-elev',
        elevated: true,
        alive: true,
      },
    ];
    sup.createSession = async () => {
      throw new Error('supervisor busy');
    };
    sup.writeSession = async () => {};
    sup.resizeSession = async () => {};
    sup.killSession = async () => {};
    sup.disconnect = () => {
      disconnectCount += 1;
    };
    sup.shutdownSupervisor = async () => {
      shutdownCount += 1;
    };

    const mgr = new PtyManager({
      maxSessions: 1,
      supervisor: sup,
      isPersistEnabled: () => true,
    });
    t.after(async () => {
      await mgr.stopAll();
    });

    // Connect fails -> 0 adopted
    connectResult = false;
    assert.equal(await mgr.adoptSupervisorSessions(), 0);

    // Connect succeeds -> adopts 1 (skips elevated)
    connectResult = true;
    assert.equal(await mgr.adoptSupervisorSessions(), 1);
    assert.equal(mgr.listSessions().length, 1);

    // Supervisor events: data, exit, disconnected
    sup.emit('data', 'adopted-1', 'more');
    assert.ok(mgr.getRawBuffer('adopted-1').includes('more'));
    sup.emit('disconnected');
    assert.equal(mgr.getSession('adopted-1')?.alive, false);

    // stopAll with keepPersistent calls disconnect instead of shutdown
    await mgr.stopAll({ keepPersistent: true });
    assert.equal(disconnectCount, 1);

    // stopAllPersistentSessions calls shutdownSupervisor
    await mgr.adoptSupervisorSessions();
    assert.equal(await mgr.stopAllPersistentSessions(), 1);
    assert.equal(shutdownCount, 1);

    // Supervisor createSession failure falls back to in-process shell
    const fallbackSess = await mgr.createSession({ cwd: dir });
    assert.equal(fallbackSess.alive, true);
    await mgr.writeSession(fallbackSess.id, '', { waitMs: 0 });
    assert.equal(mgr.getSession(fallbackSess.id)?.alive, true);

    // maxSessions guard
    await assert.rejects(() => mgr.createSession({ cwd: dir }), /Maximum active terminal sessions/);

    // Unknown session & signal guards
    assert.equal(mgr.getSession('nope'), null);
    assert.equal(await mgr.killSession('nope'), false);
    assert.throws(() => mgr.getRawBuffer('nope'), /not found/);
    assert.throws(() => mgr.subscribe('nope', () => {}), /not found/);
    assert.throws(() => mgr.readSession('nope'), /Unknown terminal session/);
    assert.throws(() => mgr.resizeSession('nope', 80, 24), /Unknown terminal session/);
    await assert.rejects(() => mgr.writeSession('nope', 'x'), /Unknown terminal session/);
    await assert.rejects(
      () => mgr.signalSession(fallbackSess.id, /** @type {any} */ ('SIGUSR1')),
      /Unsupported signal/
    );
    await assert.rejects(() => mgr.signalSession('nope', 'SIGINT'), /Unknown terminal session/);

    assert.equal(await mgr.killSession(fallbackSess.id), true);

    // Missing elevated helper guards
    await assert.rejects(() => mgr.createSession({ cwd: dir, elevated: true }), /ElevatedHelper/);
    await assert.rejects(() => mgr.execOneShot('id', { cwd: dir, elevated: true }), /ElevatedHelper/);
  });
});
