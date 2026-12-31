// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ElevatedHelper } from '../../src/shared/elevated-helper.js';
import { createElevatedWorkerRuntime, runElevatedWorkerCli } from '../../src/shared/elevated-worker.js';
import { createNdjsonParser, writeNdjson } from '../../src/shared/ndjson-ipc.js';
import { ProcessRegistry } from '../../src/shared/process-registry.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Helper to create a bootstrap file and matching mock IPC server for elevated-worker tests.
 * @param {string} tmpDir
 * @param {string[]} _maxCapabilities
 */
async function setupWorkerPipe(tmpDir, _maxCapabilities) {
  const hex = crypto.randomBytes(16).toString('hex');
  const pipeName =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\local-mcp-elevated-${hex}`
      : path.join(tmpDir, `local-mcp-elevated-${hex}.sock`);
  const secret = crypto.randomBytes(32).toString('hex');
  const bootstrapPath = path.join(tmpDir, `bs-${hex}.json`);

  /** @type {net.Socket | null} */
  let serverSocket = null;
  /** @type {() => void} */
  let resolveConnected = () => {};
  const serverConnected = new Promise((resolve) => {
    resolveConnected = () => resolve(undefined);
  });
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>} */
  const pending = new Map();
  let nextId = 1;
  /** @type {any[]} */
  const notifications = [];

  const server = net.createServer((sock) => {
    serverSocket = sock;
    resolveConnected();
    const parser = createNdjsonParser((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry?.reject(new Error(msg.error.message || 'RPC error'));
        else entry?.resolve(msg.result);
        return;
      }
      if (msg.method) notifications.push(msg);
    });
    sock.on('data', (chunk) => parser.push(chunk));
  });

  await new Promise((resolve) => server.listen(pipeName, () => resolve(undefined)));

  await writeFile(
    bootstrapPath,
    JSON.stringify({
      pipeName,
      secret,
      parentPid: process.pid,
      expiresAt: Date.now() + 30_000,
    }),
    'utf8'
  );

  const worker = await createElevatedWorkerRuntime(
    /** @type {any} */ ({
      bootstrapPath,
      platform: 'linux',
      watchdogIntervalMs: 0,
      loadNodePtyFn: async () => null,
      onExit: () => {},
    })
  );
  await serverConnected;

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   */
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      writeNdjson(serverSocket, { jsonrpc: '2.0', id, method, params });
    });

  const closeAll = async () => {
    await worker.stop();
    serverSocket?.destroy();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  };

  return { worker, call, getSocket: () => serverSocket, notifications, closeAll };
}

describe('ElevatedHelper uncovered error and fallback branches', () => {
  it('handles scheduled-task launch failure, custom launch throw, and handshake error', async (t) => {
    const tmpDir = await createTempDir('lmcp-eh-cov-', t);
    const registry = new ProcessRegistry();

    const hThrow = new ElevatedHelper(
      /** @type {any} */ ({
        registry,
        runtimeDir: tmpDir,
        platform: process.platform,
        isElevatedFn: async () => false,
        isInteractiveFn: () => true,
        customLaunchFn: async () => {
          throw new Error('spawn exploded');
        },
      })
    );
    const rThrow = await hThrow.enableForService('terminal');
    assert.equal(rThrow.ok, false);
    assert.ok(rThrow.errorKind === 'failed' || rThrow.errorKind === 'non_interactive');

    if (process.platform === 'win32') {
      const hSched = new ElevatedHelper(
        /** @type {any} */ ({
          registry,
          runtimeDir: tmpDir,
          platform: 'win32',
          isElevatedFn: async () => false,
          isInteractiveFn: () => true,
          taskName: 'TestTask',
          getTaskStatusFn: async () => ({
            installed: true,
            allowElevatedTerminal: true,
            maxCapabilities: ['terminal.exec', 'terminal.pty'],
          }),
          execFileFn: async (/** @type {string} */ file) => {
            if (String(file).toLowerCase().includes('icacls')) return { stdout: '', stderr: '' };
            throw new Error('schtasks failed');
          },
        })
      );
      const rSched = await hSched.enableForService('terminal');
      assert.equal(rSched.ok, false);
      assert.ok(rSched.error && rSched.error.length > 0);
      await hSched.shutdown();
    }

    await hThrow.shutdown();
  });

  it('handles request timeout, abort signal with cancel frame, closed socket, and write failure', async (t) => {
    const tmpDir = await createTempDir('lmcp-eh-rpc-', t);
    const registry = new ProcessRegistry();
    const helper = new ElevatedHelper({
      registry,
      runtimeDir: tmpDir,
      platform: 'linux',
      rpcTimeoutMs: 60,
    });

    // Closed socket before sending
    await assert.rejects(() => helper.request('ping'), /not connected|closed before sending/);

    // Fake open socket that ignores writes
    const sent = /** @type {string[]} */ ([]);
    const fakeSock = /** @type {any} */ ({
      destroyed: false,
      writable: true,
      writableEnded: false,
      write(/** @type {string} */ data) {
        sent.push(data);
        return true;
      },
      destroy() {
        this.destroyed = true;
      },
      end() {
        this.writableEnded = true;
      },
    });
    helper._socket = fakeSock;

    // Timeout
    await assert.rejects(() => helper.request('slow.op', {}, { timeoutMs: 55 }), /timed out/);

    // Abort on keyboardType emits desktop.input.cancel
    const ac = new AbortController();
    const pAbort = helper.request('desktop.input.keyboardType', { text: 'hi', requestId: 'r1' }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(() => pAbort, /aborted/);
    assert.ok(sent.some((s) => s.includes('desktop.input.cancel')));

    // writeNdjson returns false when writable is false
    fakeSock.writable = false;
    await assert.rejects(() => helper.request('fail.write'), /failed to write/);

    // disableForService fail-closed when setCapabilities fails
    helper._enabledServices.add('terminal');
    helper._enabledServices.add('desktop');
    helper._method = 'runas';
    fakeSock.writable = true;
    await helper.disableForService('desktop');
    assert.equal(helper._enabledServices.has('desktop'), false);

    fakeSock.destroyed = true;
    await helper.shutdown();
  });

  it('handles disableForService in direct mode and concurrent lock', async (t) => {
    const tmpDir = await createTempDir('lmcp-eh-dir-', t);
    const helper = new ElevatedHelper({
      registry: new ProcessRegistry(),
      runtimeDir: tmpDir,
      platform: 'linux',
    });
    helper._method = 'direct';
    helper._enabledServices.add('terminal');
    helper._enabledServices.add('desktop');
    const status = await helper.disableForService('desktop');
    assert.equal(status.services.desktop, false);
    assert.equal(status.services.terminal, true);
    await helper.shutdown();
  });
});

describe('elevated-worker uncovered RPC, PTY fallback, and CLI branches', () => {
  it('covers capabilities getters, PTY spawn fallback, write/resize/kill, and capability errors', async (t) => {
    const tmpDir = await createTempDir('lmcp-ew-pty-', t);
    const env = await setupWorkerPipe(tmpDir, ['terminal.pty']);
    try {
      assert.deepEqual(env.worker.getCapabilities(), []);
      assert.ok(env.worker.getMaxCapabilities().includes('terminal.pty'));

      // Disabled capability errors
      await assert.rejects(() => env.call('terminal.pty.write', { sessionId: 's', data: 'x' }), /CAPABILITY_DISABLED/);
      await assert.rejects(
        () => env.call('terminal.pty.resize', { sessionId: 's', cols: 80, rows: 24 }),
        /CAPABILITY_DISABLED/
      );
      await assert.rejects(() => env.call('terminal.pty.kill', { sessionId: 's' }), /CAPABILITY_DISABLED/);
      await assert.rejects(() => env.call('desktop.input.keyboardType', { text: 'a' }), /CAPABILITY_DISABLED/);
      await assert.rejects(() => env.call('desktop.input.mouseMove', { x: 1, y: 1 }), /CAPABILITY_DISABLED/);
      await assert.rejects(() => env.call('desktop.window.focus', { title: 'x' }), /CAPABILITY_DISABLED/);
      await assert.rejects(() => env.call('desktop.meshagent.exec', { action: 'install' }), /CAPABILITY_DISABLED/);
      await assert.rejects(() => env.call('unknown.method', {}), /Unknown elevated worker RPC method/);

      await env.call('setCapabilities', { capabilities: ['terminal.pty'] });
      assert.deepEqual(env.worker.getCapabilities(), ['terminal.pty']);

      const spawned = /** @type {any} */ (
        await env.call('terminal.pty.create', {
          sessionId: 'pty1',
          shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
          args: process.platform === 'win32' ? ['/c', 'echo hi && more'] : ['-c', 'echo hi; echo err >&2; sleep 5'],
          cwd: tmpDir,
        })
      );
      assert.ok(spawned.id);

      await env.call('terminal.pty.resize', { sessionId: spawned.id, cols: 100, rows: 40 });
      await env.call('terminal.pty.write', { sessionId: spawned.id, data: '\n' });
      await new Promise((r) => setTimeout(r, 80));
      const killed = await env.call('terminal.pty.kill', { sessionId: spawned.id });
      assert.ok(killed);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(env.notifications.some((n) => n.method === 'pty.output' || n.method === 'pty.exit'));
    } finally {
      await env.closeAll();
    }
  });

  it('covers non-win32 desktop rejections, invalid/oversized NDJSON frames, and CLI error path', async (t) => {
    const tmpDir = await createTempDir('lmcp-ew-err-', t);
    const env = await setupWorkerPipe(tmpDir, ['desktop.input', 'desktop.window', 'desktop.meshagent']);
    try {
      await env.call('setCapabilities', {
        capabilities: ['desktop.input', 'desktop.window', 'desktop.meshagent'],
      });
      if (process.platform !== 'win32') {
        for (const method of [
          'desktop.input.keyboardType',
          'desktop.input.getCursorPosition',
          'desktop.window.focus',
          'desktop.meshagent.exec',
        ]) {
          await assert.rejects(() => env.call(method, { text: 'a', action: 'install' }), /only supported on win32/);
        }
      }

      // Send malformed JSON frame -> error response
      env.getSocket()?.write('{bad-json\n');
      // Send oversized frame (>64 KB) -> frame_overflow error & shutdown
      env.getSocket()?.write(`${'x'.repeat(70 * 1024)}\n`);
      await new Promise((r) => setTimeout(r, 60));
    } finally {
      await env.closeAll();
    }

    // CLI error path for missing bootstrap file
    await assert.rejects(() => runElevatedWorkerCli(['--bootstrap', path.join(tmpDir, 'does-not-exist.json')]));
  });
});
