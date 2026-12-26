// @ts-check
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { PtyManager } from '../../src/local-terminal/pty-manager.js';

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
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(() => abortPromise, /cancelled/i);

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
    await new Promise((r) => setTimeout(r, 20));
    assert.match(mgr.readSession('pers-1', { offset: 0 }).output, /supervisor write failed/i);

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
