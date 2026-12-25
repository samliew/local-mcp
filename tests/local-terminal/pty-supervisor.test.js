// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { PtyManager } from '../../src/local-terminal/pty-manager.js';
import { PtySupervisorClient } from '../../src/local-terminal/pty-supervisor.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Waits until a predicate returns true or times out.
 *
 * @param {() => boolean} pred
 * @param {number} [timeoutMs]
 */
async function waitFor(pred, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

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
});
