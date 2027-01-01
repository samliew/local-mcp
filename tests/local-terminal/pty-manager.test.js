// @ts-check
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it, test } from 'node:test';
import { defaultShell, PtyManager } from '../../src/local-terminal/pty-manager.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

test('defaultShell returns a non-empty string for the current platform', () => {
  const shell = defaultShell();
  assert.equal(typeof shell, 'string');
  assert.ok(shell.length > 0);
});

test('PtyManager getSession and listSessions handle empty and populated states', () => {
  const mgr = new PtyManager({ maxSessions: 2, idleTimeoutMs: 5000, bufferLimitBytes: 1024 });
  assert.deepEqual(mgr.listSessions(), []);
  assert.equal(mgr.getSession('missing'), null);
});

test('PtyManager readSession, writeSession, resizeSession, and killSession handle missing sessions', async () => {
  const mgr = new PtyManager();
  assert.throws(() => mgr.readSession('nope'), /Unknown terminal session/);
  await assert.rejects(() => mgr.writeSession('nope', 'hi'), /Unknown terminal session/);
  assert.throws(() => mgr.resizeSession('nope', 80, 24), /Unknown terminal session/);
  const res = await mgr.killSession('nope');
  assert.equal(res, false);
});

test('PtyManager createSession enforces allowlist and invalid cwd', async () => {
  const mgr = new PtyManager({
    getAllowedShells: () => ['allowed-shell.exe'],
  });
  await assert.rejects(() => mgr.createSession({ shell: 'disallowed-shell.exe' }), /not in the allowedShells list/i);
  await assert.rejects(
    () => mgr.createSession({ shell: 'allowed-shell.exe', cwd: '/nonexistent-dir-xyz-12345' }),
    /ENOENT/i
  );
});

test('PtyManager subscribe, readSession, writeSession, resizeSession, and killSession work on a mocked session', async () => {
  let changeCount = 0;
  const mgr = new PtyManager({
    bufferLimitBytes: 32,
    onChange: () => {
      changeCount += 1;
    },
  });

  /** @type {string[]} */
  const writes = [];
  /** @type {Array<[number, number]>} */
  const resizes = [];
  let killed = false;

  // Inject a synthetic session into _sessions to test buffer/subscribe/resize/kill without spawning a real PTY.
  const sess = {
    id: 'term-mock-1',
    shell: 'mock-sh',
    cwd: process.cwd(),
    pid: 99999,
    backend: /** @type {'pipe'} */ ('pipe'),
    alive: true,
    exitCode: /** @type {number | null} */ (null),
    cols: 80,
    rows: 24,
    buffer: '\x1b[31mhello\x1b[0m world',
    bufferBytes: Buffer.byteLength('\x1b[31mhello\x1b[0m world', 'utf8'),
    baseOffset: 10,
    nextOffset: 10 + Buffer.byteLength('\x1b[31mhello\x1b[0m world', 'utf8'),
    createdAt: new Date().toISOString(),
    lastActivityMs: Date.now(),
    write: (/** @type {string} */ data) => {
      writes.push(data);
    },
    resize: (/** @type {number} */ c, /** @type {number} */ r) => resizes.push([c, r]),
    kill: async () => {
      killed = true;
      sess.alive = false;
      sess.exitCode = 0;
    },
  };
  mgr._sessions.set(sess.id, sess);

  assert.equal(mgr.getSession('term-mock-1')?.id, 'term-mock-1');
  assert.equal(mgr.listSessions().length, 1);

  // readSession strips ANSI by default
  const read1 = mgr.readSession('term-mock-1', { offset: 0, strip: true });
  assert.equal(read1.output, 'hello world');
  assert.equal(read1.alive, true);

  // readSession with strip: false preserves ANSI
  const read2 = mgr.readSession('term-mock-1', { offset: 10, strip: false });
  assert.equal(read2.truncated, false);
  assert.ok(read2.output.includes('\x1b[31m'));

  // subscribe
  /** @type {string[]} */
  const chunks = [];
  const unsub = mgr.subscribe('term-mock-1', (c) => chunks.push(c));
  assert.equal(typeof unsub, 'function');
  unsub();

  // resizeSession
  const resized = mgr.resizeSession('term-mock-1', 120, 40);
  assert.deepEqual(resized, { cols: 120, rows: 40 });
  assert.deepEqual(resizes, [[120, 40]]);

  // writeSession
  const wrote = await mgr.writeSession('term-mock-1', 'ls\n', { waitMs: 0 });
  assert.deepEqual(writes, ['ls\n']);
  assert.equal(wrote.alive, true);

  // killSession
  const killRes = await mgr.killSession('term-mock-1');
  assert.equal(killRes, true);
  assert.equal(killed, true);
  assert.ok(changeCount >= 1);

  // Writing/resizing a killed session throws
  await assert.rejects(() => mgr.writeSession('term-mock-1', 'x'), /Unknown terminal session/);
  assert.throws(() => mgr.resizeSession('term-mock-1', 80, 24), /Unknown terminal session/);

  // Killing an already-killed session returns false
  assert.equal(await mgr.killSession('term-mock-1'), false);
});

test('PtyManager exec runs a quick command and stopAll cleans up', async () => {
  const mgr = new PtyManager();
  mgr.startReaper();
  mgr.startReaper(); // idempotent

  const res = await mgr.execOneShot('echo ok-exec', {
    timeoutMs: 5000,
    strip: true,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.timedOut, false);
  assert.ok(res.output.includes('ok-exec'));

  await mgr.stopAll();
  assert.deepEqual(mgr.listSessions(), []);
});

test('PtyManager createSession enforces maxSessions limit', async () => {
  const mgr = new PtyManager({ maxSessions: 1 });
  mgr._sessions.set('existing', {
    id: 'existing',
    shell: 'sh',
    cwd: process.cwd(),
    pid: 123,
    backend: /** @type {'pipe'} */ ('pipe'),
    alive: true,
    exitCode: /** @type {number | null} */ (null),
    cols: 80,
    rows: 24,
    buffer: '',
    bufferBytes: 0,
    baseOffset: 0,
    nextOffset: 0,
    createdAt: new Date().toISOString(),
    lastActivityMs: Date.now(),
    write: () => {},
    resize: () => {},
    kill: async () => {},
  });

  await assert.rejects(() => mgr.createSession({}), /Maximum active terminal sessions reached/i);
});

test('PtyManager execOneShot handles non-zero exit code and pre-aborted signal', async () => {
  const mgr = new PtyManager();
  const failRes = await mgr.execOneShot('exit 2', { timeoutMs: 5000, strip: false });
  assert.notEqual(failRes.exitCode, 0);
  assert.equal(failRes.timedOut, false);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => mgr.execOneShot('echo hi', { signal: ac.signal }), /Request cancelled/i);
});

test('PtyManager createSession spawns and kills a real shell session', async () => {
  const mgr = new PtyManager({ maxSessions: 2, idleTimeoutMs: 5000 });
  const created = await mgr.createSession({ cols: 80, rows: 24 });
  assert.ok(created.id);
  assert.equal(created.alive, true);

  let received = '';
  const unsub = mgr.subscribe(created.id, (chunk) => {
    received += chunk;
  });
  const unsubThrow = mgr.subscribe(created.id, () => {
    throw new Error('subscriber boom');
  });

  await mgr.writeSession(created.id, 'echo hello-pty\n', { waitMs: 200 });
  const read = mgr.readSession(created.id, { strip: true });
  assert.equal(typeof read.output, 'string');
  assert.equal(typeof received, 'string');

  mgr.resizeSession(created.id, 100, 30);
  unsub();
  unsubThrow();

  const killed = await mgr.killSession(created.id);
  assert.equal(killed, true);
  await mgr.stopAll();
});

test('PtyManager execOneShot handles timeout', async () => {
  const mgr = new PtyManager();
  const res = await mgr.execOneShot(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
    timeoutMs: 150,
    strip: true,
  });
  assert.equal(res.timedOut, true);
  await mgr.stopAll();
});

describe('PtyManager edge cases, elevated guards, and cancellation', () => {
  it('rejects getRawBuffer on unknown session', () => {
    const mgr = new PtyManager();
    assert.throws(() => mgr.getRawBuffer('missing-id'), /not found/);
  });

  it('rejects elevated exec when ElevatedHelper is absent, capability is missing, or cwd is a file', async (t) => {
    const dir = await createTempDir('lmcp-pty-elev-', t);
    const filePath = path.join(dir, 'not-a-dir.txt');
    await writeFile(filePath, 'hi', 'utf8');

    const noHelper = new PtyManager();
    await assert.rejects(
      () => noHelper.execOneShot('echo hi', { cwd: dir, elevated: true }),
      /ElevatedHelper, which is not configured/
    );

    const noCap = new PtyManager({
      elevatedHelper: /** @type {any} */ ({
        hasCapability: () => false,
        onEvent: () => () => {},
      }),
    });
    await assert.rejects(() => noCap.execOneShot('echo hi', { cwd: dir, elevated: true }), /capability is not active/);

    const withCap = new PtyManager({
      elevatedHelper: /** @type {any} */ ({
        hasCapability: () => true,
        onEvent: () => () => {},
        request: async () => ({ exitCode: 0, stdout: '\x1b[32mok\x1b[0m', stderr: '' }),
      }),
    });
    await assert.rejects(() => withCap.execOneShot('echo hi', { cwd: filePath, elevated: true }), /not a directory/);

    const stripped = await withCap.execOneShot('echo ok', { cwd: dir, elevated: true, strip: true });
    assert.equal(stripped.exitCode, 0);
    assert.equal(stripped.elevated, true);
    assert.equal(stripped.output, 'ok');

    const raw = await withCap.execOneShot('echo ok', { cwd: dir, elevated: true, strip: false });
    assert.equal(raw.output, '\x1b[32mok\x1b[0m');
  });

  it('handles one-shot exec timeout, AbortSignal cancellation, and stopAll cleanly', async (t) => {
    const dir = await createTempDir('lmcp-pty-exec-', t);
    const mgr = new PtyManager();

    const ac = new AbortController();
    const abortPromise = mgr.execOneShot(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
      cwd: dir,
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    const abortTimer = setTimeout(() => ac.abort(), 50);
    try {
      await assert.rejects(() => abortPromise, /cancelled/i);
    } finally {
      clearTimeout(abortTimer);
    }

    const timedOut = await mgr.execOneShot(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
      cwd: dir,
      timeoutMs: 500,
    });
    assert.equal(timedOut.timedOut, true);
    await mgr.stopAll();
  });

  it('startReaper and stopAll are idempotent', async () => {
    const mgr = new PtyManager({ idleTimeoutMs: 5_000 });
    mgr.startReaper();
    mgr.startReaper();
    await mgr.stopAll();
    await mgr.stopAll();
  });

  it('marks persistent sessions exited on supervisor disconnect and calls shutdownSupervisor when disconnected', async () => {
    const { EventEmitter } = await import('node:events');
    let shutdownCalls = 0;
    let changeCount = 0;
    let connected = true;
    /** @type {any} */
    const mockSupervisor = Object.assign(new EventEmitter(), {
      connectExisting: async () => true,
      subscribe: async () => {},
      listSessions: async () => [
        { id: 'pers-1', shell: '/bin/sh', cwd: process.cwd(), backend: 'pipe', alive: true, buffer: 'hi' },
      ],
      writeSession: async () => {
        throw new Error('supervisor write failed');
      },
      resizeSession: async () => {},
      killSession: async () => {},
      isConnected: () => connected,
      disconnect: () => {
        connected = false;
      },
      shutdownSupervisor: async () => {
        shutdownCalls += 1;
      },
    });

    const mgr = new PtyManager({
      supervisor: mockSupervisor,
      bufferLimitBytes: 256,
      onChange: () => {
        changeCount += 1;
      },
    });

    const adopted = await mgr.adoptSupervisorSessions();
    assert.equal(adopted, 1);
    assert.equal(mgr.getSession('pers-1')?.alive, true);

    // waitMs > 0 propagates RPC error and surfaces it in buffer
    await assert.rejects(() => mgr.writeSession('pers-1', 'ls\n', { waitMs: 25 }), /supervisor write failed/);
    assert.match(mgr.readSession('pers-1', { offset: 0 }).output, /terminal write error/i);

    // waitMs === 0 stays non-blocking and surfaces error in buffer without unhandled rejection
    const fireAndForget = await mgr.writeSession('pers-1', 'pwd\n', { waitMs: 0 });
    assert.equal(fireAndForget.alive, true);
    await waitFor(() => /supervisor write failed/i.test(mgr.readSession('pers-1', { offset: 0 }).output));

    // Supervisor crash/disconnect marks persistent sessions exited cleanly
    connected = false;
    mockSupervisor.emit('disconnected');
    const afterDisconnect = mgr.getSession('pers-1');
    assert.equal(afterDisconnect?.alive, false);
    assert.equal(afterDisconnect?.exitCode, null);
    assert.ok(changeCount >= 2);

    // stopAll({ keepPersistent: false }) shuts down supervisor even when !isConnected()
    await mgr.stopAll({ keepPersistent: false });
    assert.equal(shutdownCalls, 1);
  });

  it('uses UTF-8-safe bounded ring buffer trimming via _appendSessionOutput', () => {
    const mgr = new PtyManager({ bufferLimitBytes: 16 });
    const session = {
      buffer: '',
      bufferBytes: 0,
      baseOffset: 0,
      nextOffset: 0,
      lastActivityMs: 0,
    };
    mgr._appendSessionOutput(session, 's1', '😀😀😀😀😀');
    assert.ok(session.bufferBytes <= 16);
    assert.ok(!session.buffer.includes('\uFFFD'));
    assert.ok(session.baseOffset > 0);
  });
});
