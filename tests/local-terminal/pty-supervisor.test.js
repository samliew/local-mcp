// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { PtyManager } from '../../src/local-terminal/pty-manager.js';
import { PtySupervisorClient, getSupervisorPaths } from '../../src/local-terminal/pty-supervisor.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

describe('Phase 6 — Detached Local PTY Supervisor', () => {
  it('survives PtyManager disconnect/reconnect with buffered output intact and rejects bad IPC tokens', async (t) => {
    const tmpDir = await createTempDir('lmcp-pty-sup-', t);
    const client1 = new PtySupervisorClient({ dataDir: tmpDir });
    const pty1 = new PtyManager({
      supervisor: client1,
      isPersistEnabled: () => true,
    });

    t.after(async () => {
      await pty1.stopAllPersistentSessions().catch(() => {});
      client1.disconnect();
    });

    const created = await pty1.createSession({ cwd: tmpDir });
    assert.equal(created.persistent, true);
    assert.equal(created.alive, true);

    const marker = 'PERSIST_MARKER_483';
    await pty1.writeSession(created.id, `echo ${marker}\n`, { waitMs: 50 });
    await waitFor(() => pty1.readSession(created.id, { offset: 0, strip: true }).output.includes(marker));

    // Verify unauthorised IPC client with wrong token is rejected
    const unauthErr = await new Promise((resolve) => {
      const sock = net.createConnection(client1.socketPath);
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('connect', () => {
        sock.write(`${JSON.stringify({ id: 1, method: 'auth', params: { token: 'wrong-token' } })}\n`);
      });
      sock.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('\n')) {
          resolve(JSON.parse(buf.trim()));
          sock.destroy();
        }
      });
      sock.on('error', (err) => resolve({ error: err.message }));
    });
    assert.match(String(unauthErr.error || ''), /Unauthorised/i);

    // Disconnect pty1 with keepPersistent: true (simulates daemon restart)
    await pty1.stopAll({ keepPersistent: true });

    // Reconnect a brand new PtyManager + PtySupervisorClient
    const client2 = new PtySupervisorClient({ dataDir: tmpDir });
    const pty2 = new PtyManager({
      supervisor: client2,
      isPersistEnabled: () => true,
    });
    t.after(async () => {
      await pty2.stopAllPersistentSessions().catch(() => {});
      await pty2.stopAll().catch(() => {});
      client2.disconnect();
    });

    const adopted = await pty2.adoptSupervisorSessions();
    assert.equal(adopted, 1);
    const info = pty2.getSession(created.id);
    assert.ok(info);
    assert.equal(info.persistent, true);
    assert.equal(info.alive, true);
    assert.ok(pty2.readSession(created.id, { offset: 0, strip: true }).output.includes(marker));

    // Verify live streaming still works after reattachment
    const marker2 = 'AFTER_REATTACH_483';
    await pty2.writeSession(created.id, `echo ${marker2}\n`, { waitMs: 50 });
    await waitFor(() => pty2.readSession(created.id, { offset: 0, strip: true }).output.includes(marker2));

    // Verify elevated sessions are refused by the supervisor
    await assert.rejects(
      () => client2.createSession({ cwd: tmpDir, elevated: true }),
      /Elevated terminal sessions cannot be hosted/i
    );

    // Clean shutdown of persistent shells
    const stopped = await pty2.stopAllPersistentSessions();
    assert.equal(stopped, 1);
  });

  it('adds CSPRNG entropy suffix to Windows named pipe paths', async (t) => {
    const tmpDir = await createTempDir('lmcp-pty-win-', t);
    const p1 = getSupervisorPaths(tmpDir, { platform: 'win32' });
    const p2 = getSupervisorPaths(tmpDir, { platform: 'win32' });
    assert.match(p1.socketPath, /^\\\\\.\\pipe\\local-mcp-pty-[0-9a-f]{12}-[0-9a-f]{24}$/);
    assert.match(p2.socketPath, /^\\\\\.\\pipe\\local-mcp-pty-[0-9a-f]{12}-[0-9a-f]{24}$/);
    assert.notEqual(p1.socketPath, p2.socketPath);
  });

  it('deduplicates concurrent ensureRunning calls, hardens runDir, validates cwd and duplicate id, and caps pre-auth sockets', async (t) => {
    const tmpDir = await createTempDir('lmcp-pty-race-', t);
    const runDir = path.join(tmpDir, 'run');
    await mkdir(runDir, { recursive: true, mode: 0o755 });
    if (process.platform !== 'win32') {
      await chmod(runDir, 0o755);
    }

    const filePath = path.join(tmpDir, 'not-a-dir.txt');
    await writeFile(filePath, 'hello', 'utf8');

    const client = new PtySupervisorClient({ dataDir: tmpDir });
    t.after(async () => {
      await client.shutdownSupervisor().catch(() => {});
      client.disconnect();
    });

    // Concurrent ensureRunning calls must spawn only one supervisor worker
    const [r1, r2, r3] = await Promise.all([client.ensureRunning(), client.ensureRunning(), client.ensureRunning()]);
    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(r3, true);

    if (process.platform !== 'win32') {
      const st = await stat(runDir);
      assert.equal(st.mode & 0o777, 0o700);
    }

    // Read metaPath to confirm socketPath is persisted
    const meta = JSON.parse(await readFile(client.metaPath, 'utf8'));
    assert.equal(meta.socketPath, client.socketPath);
    assert.equal(typeof meta.pid, 'number');

    // Invalid cwd (file instead of dir) rejected
    await assert.rejects(() => client.createSession({ id: 'bad-cwd', cwd: filePath }), /not a directory/i);

    // Duplicate alive session id rejected cleanly without killing original
    const first = await client.createSession({ id: 'dup-id', cwd: tmpDir });
    assert.equal(first.id, 'dup-id');
    assert.equal(first.alive, true);
    await assert.rejects(() => client.createSession({ id: 'dup-id', cwd: tmpDir }), /already exists/i);
    const listed = await client.listSessions();
    assert.equal(listed.filter((s) => s.id === 'dup-id' && s.alive).length, 1);

    // Max pre-auth connection cap (16) drops the 17th idle unauthenticated socket
    /** @type {net.Socket[]} */
    const idleSockets = [];
    t.after(() => {
      for (const s of idleSockets) s.destroy();
    });
    for (let i = 0; i < 16; i += 1) {
      const sock = net.createConnection(client.socketPath);
      sock.on('error', () => {});
      idleSockets.push(sock);
      await new Promise((resolve) => sock.once('connect', () => resolve(undefined)));
    }
    const extraClosed = await new Promise((resolve) => {
      const extra = net.createConnection(client.socketPath);
      idleSockets.push(extra);
      const timer = setTimeout(() => resolve(false), 1_500);
      extra.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
      extra.once('error', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    assert.equal(extraClosed, true);

    await client.killSession('dup-id');
  });

  it('T-03 & T-04: adopts multiple sessions with ANSI-heavy buffers via chunked read RPC and survives exited pipe writes', async (t) => {
    const tmpDir = await createTempDir('lmcp-pty-chunk-', t);
    const client1 = new PtySupervisorClient({ dataDir: tmpDir });
    const pty1 = new PtyManager({
      supervisor: client1,
      isPersistEnabled: () => true,
    });
    /** @type {PtySupervisorClient | null} */
    let client2 = null;
    /** @type {PtyManager | null} */
    let pty2 = null;

    try {
      // T-03: Create 2 sessions and verify adoptSupervisorSessions uses includeBuffer: false + chunked read.
      // Emit ANSI-rich output into both sessions (ESC expands to 6 bytes \u001b in JSON, blowing past 1 MiB if listed together).
      const s1 = await pty1.createSession({
        shell: process.execPath,
        args: [
          '-e',
          'const pad="A".repeat(40); let out=""; for(let i=0;i<4500;i++) out+=String.fromCharCode(27)+"[32m"+i+" "+pad+"\\n"; process.stdout.write(out); setInterval(()=>{},1000);',
        ],
        cwd: tmpDir,
      });
      const s2 = await pty1.createSession({
        shell: process.execPath,
        args: [
          '-e',
          'const pad="B".repeat(40); let out=""; for(let i=0;i<4500;i++) out+=String.fromCharCode(27)+"[34m"+i+" "+pad+"\\n"; process.stdout.write(out); setInterval(()=>{},1000);',
        ],
        cwd: tmpDir,
      });
      await waitFor(
        () =>
          pty1.readSession(s1.id, { offset: 0, maxChars: 250_000, strip: false, allowLargeRead: true }).output.length >
          150_000,
        { timeoutMs: 8_000 }
      );
      await waitFor(
        () =>
          pty1.readSession(s2.id, { offset: 0, maxChars: 250_000, strip: false, allowLargeRead: true }).output.length >
          150_000,
        { timeoutMs: 8_000 }
      );

      // T-04: Create a short-lived pipe-friendly session, let it exit, and write repeatedly without crashing supervisor.
      const dying = await client1.createSession({
        id: 'epipe-test',
        shell: process.execPath,
        args: ['-e', 'setTimeout(() => process.exit(0), 30)'],
        cwd: tmpDir,
      });
      assert.equal(dying.id, 'epipe-test');
      await new Promise((r) => setTimeout(r, 120));
      await client1.writeSession('epipe-test', 'after-exit-data\n').catch(() => {});
      const ping = await client1.request('ping', {});
      assert.equal(ping.ok, true);

      await pty1.stopAll({ keepPersistent: true });

      client2 = new PtySupervisorClient({ dataDir: tmpDir });
      /** @type {Array<{ includeBuffer?: boolean }>} */
      const listCalls = [];
      const origList = client2.listSessions.bind(client2);
      client2.listSessions = async (opts = {}) => {
        listCalls.push(opts);
        return origList(opts);
      };
      pty2 = new PtyManager({
        supervisor: client2,
        isPersistEnabled: () => true,
      });

      const adopted = await pty2.adoptSupervisorSessions();
      assert.ok(adopted >= 2);
      assert.equal(listCalls[0]?.includeBuffer, false);
      assert.ok(
        pty2.readSession(s1.id, { offset: 0, maxChars: 250_000, strip: false, allowLargeRead: true }).output.length >
          150_000
      );
      assert.ok(
        pty2.readSession(s2.id, { offset: 0, maxChars: 250_000, strip: false, allowLargeRead: true }).output.length >
          150_000
      );

      // Direct chunked read RPC check
      const chunk = await client2.readSession(s1.id, { offset: 0, maxChars: 100 });
      assert.equal(chunk.data.length, 100);
      assert.equal(chunk.hasMore, true);
      assert.equal(chunk.chunkEndOffset, chunk.baseOffset + 100);
    } finally {
      await pty2?.stopAllPersistentSessions().catch(() => {});
      await pty1.stopAllPersistentSessions().catch(() => {});
      client2?.disconnect();
      client1.disconnect();
    }
  });
});
