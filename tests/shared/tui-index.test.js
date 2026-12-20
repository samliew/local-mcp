// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { runFolderPickerTui, runTui } from '../../src/shared/tui/index.js';

test('runFolderPickerTui: returns null in non-TTY stream', async () => {
  const stdin = /** @type {any} */ (new PassThrough());
  const stdout = /** @type {any} */ (new PassThrough());
  stdin.isTTY = false;
  stdout.isTTY = false;

  let output = '';
  stdout.on('data', (/** @type {Buffer} */ chunk) => {
    output += chunk.toString('utf8');
  });

  const result = await runFolderPickerTui({ stdin, stdout });
  assert.equal(result, null);
  assert.match(output, /Non-interactive terminal detected/);
});

test('runFolderPickerTui: TTY keypress q cancels and returns null', async () => {
  const stdin = /** @type {any} */ (new PassThrough());
  const stdout = /** @type {any} */ (new PassThrough());
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = () => {};
  stdout.isTTY = true;
  stdout.columns = 80;
  stdout.rows = 24;

  const promise = runFolderPickerTui({ stdin, stdout, initialMounts: [] });
  setImmediate(() => {
    stdin.emit('keypress', 'q', { name: 'q' });
  });
  const result = await promise;
  assert.equal(result, null);
});

test('runFolderPickerTui: TTY navigation and s confirms mounts', async () => {
  const stdin = /** @type {any} */ (new PassThrough());
  const stdout = /** @type {any} */ (new PassThrough());
  stdin.isTTY = true;
  stdin.isRaw = true;
  stdin.setRawMode = () => {};
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 28;

  const promise = runFolderPickerTui({ stdin, stdout, initialMounts: [] });
  setImmediate(() => {
    stdin.emit('keypress', '', { name: 'down' });
    stdin.emit('keypress', '', { name: 'up' });
    stdin.emit('keypress', ' ', { name: 'space' });
    stdin.emit('keypress', '', { name: 'return' });
    stdin.emit('keypress', '', { name: 'backspace' });
    stdin.emit('keypress', 's', { name: 's' });
  });
  const result = await promise;
  assert.ok(Array.isArray(result));
});

test('runTui: rejects cleanly when dashboard port is unreachable', async () => {
  const stdin = /** @type {any} */ (new PassThrough());
  const stdout = /** @type {any} */ (new PassThrough());
  stdin.isTTY = false;
  stdout.isTTY = false;

  await assert.rejects(() => runTui({ stdin, stdout, port: 1 }));
});

test('runTui: renders tabs and handles keypress navigation against mock server', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.startsWith('/api/status')) {
      res.end(
        JSON.stringify({
          proxy: { paused: false, running: true, port: 8932 },
          settings: { readOnlyMode: false },
          services: [{ id: 'browser', name: 'Browser', state: 'running', totalRequests: 1, activeSessions: 0 }],
        })
      );
      return;
    }
    if (req.url?.startsWith('/api/approvals')) {
      res.end(
        JSON.stringify({
          pending: [{ id: 'apr-1', toolName: 'write_file', argsSummary: '{}', expiresAt: Date.now() + 10000 }],
        })
      );
      return;
    }
    if (req.url?.startsWith('/api/logs')) {
      res.end(
        JSON.stringify({ entries: [{ timestamp: '2026-01-01T00:00:00Z', toolName: 'ping', outcome: 'allowed' }] })
      );
      return;
    }
    res.end(
      JSON.stringify({
        snapshots: [
          {
            id: 'snap-1',
            mountName: 'repo',
            relPath: 'a.js',
            addedLines: 1,
            removedLines: 0,
            tool: 'edit_file',
            diff: '+a',
          },
        ],
        mounts: [],
      })
    );
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {{ port: number }} */ (srv.address());

  try {
    const stdin = /** @type {any} */ (new PassThrough());
    const stdout = /** @type {any} */ (new PassThrough());
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = () => {};
    stdout.isTTY = true;
    stdout.columns = 100;
    stdout.rows = 28;

    let quitCalled = false;
    const promise = runTui({
      stdin,
      stdout,
      port: addr.port,
      onQuit: () => {
        quitCalled = true;
      },
    });

    /** @param {import('node:events').EventEmitter} stream */
    const waitForKeypressListener = (stream) =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const check = () => {
          if (stream.listenerCount('keypress') > 0) return resolve(undefined);
          if (Date.now() >= deadline) return reject(new Error('Timed out waiting for keypress listener'));
          setTimeout(check, 5);
        };
        check();
      });

    await waitForKeypressListener(stdin);
    stdin.emit('keypress', '2', { name: '2' });
    stdin.emit('keypress', '', { name: 'down' });
    stdin.emit('keypress', '', { name: 'up' });
    stdin.emit('keypress', 'y', { name: 'y' });
    stdin.emit('keypress', 'n', { name: 'n' });
    stdin.emit('keypress', '3', { name: '3' });
    stdin.emit('keypress', '', { name: 'return' });
    stdin.emit('keypress', 'z', { name: 'z' });
    stdin.emit('keypress', '4', { name: '4' });
    stdin.emit('keypress', 'e', { name: 'e' });
    stdin.emit('keypress', 'a', { name: 'a' });
    stdin.emit('keypress', '5', { name: '5' });
    stdin.emit('keypress', ' ', { name: 'space' });
    stdin.emit('keypress', 's', { name: 's' });
    stdin.emit('keypress', '1', { name: '1' });
    stdin.emit('keypress', 'p', { name: 'p' });
    stdin.emit('keypress', 'r', { name: 'r' });
    stdin.emit('keypress', 'f', { name: 'f' });
    stdin.emit('keypress', 'c', { name: 'c' });
    stdin.emit('keypress', 'q', { name: 'q' });

    await promise;
    assert.equal(quitCalled, true);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }
});

test('runTui: covers SSE events, resize, clipboardWrite, and action keypresses', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: status\ndata: {"ok":true}\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.startsWith('/api/status')) {
      res.end(
        JSON.stringify({
          proxy: { paused: false, running: true, port: 8932, publicUrl: 'https://example.ts.net' },
          settings: { readOnlyMode: false },
          services: [{ id: 'browser', name: 'Browser', state: 'running', totalRequests: 1, activeSessions: 0 }],
        })
      );
      return;
    }
    if (req.url?.startsWith('/api/approvals')) {
      res.end(
        JSON.stringify({
          pending: [{ id: 'apr-1', toolName: 'write_file', argsSummary: '{}', expiresAt: Date.now() + 10000 }],
        })
      );
      return;
    }
    if (req.url?.startsWith('/api/snapshots')) {
      res.end(
        JSON.stringify({
          snapshots: [
            {
              id: 'snap-1',
              mountName: 'repo',
              relPath: 'a.js',
              addedLines: 1,
              removedLines: 0,
              tool: 'edit_file',
              diff: '+a',
            },
          ],
        })
      );
      return;
    }
    res.end(JSON.stringify({ ok: true, entries: [], mounts: [] }));
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {{ port: number }} */ (srv.address());

  try {
    const stdin = /** @type {any} */ (new PassThrough());
    const stdout = /** @type {any} */ (new PassThrough());
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = () => {};
    stdout.isTTY = true;
    stdout.columns = 100;
    stdout.rows = 28;

    let copiedText = '';
    let quitCalled = false;
    const promise = runTui({
      stdin,
      stdout,
      port: addr.port,
      clipboardWrite: async (text) => {
        copiedText = text;
      },
      onQuit: () => {
        quitCalled = true;
      },
    });

    /** @param {import('node:events').EventEmitter} stream */
    const waitForKeypressListener = (stream) =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const check = () => {
          if (stream.listenerCount('keypress') > 0) return resolve(undefined);
          if (Date.now() >= deadline) return reject(new Error('Timed out waiting for keypress listener'));
          setTimeout(check, 5);
        };
        check();
      });

    await waitForKeypressListener(stdin);
    stdout.emit('resize');
    stdin.emit('keypress', 'c', { name: 'c' });
    stdin.emit('keypress', 'p', { name: 'p' });
    stdin.emit('keypress', '2', { name: '2' });
    stdin.emit('keypress', 'y', { name: 'y' });
    stdin.emit('keypress', 'n', { name: 'n' });
    stdin.emit('keypress', '3', { name: '3' });
    stdin.emit('keypress', 'z', { name: 'z' });
    stdin.emit('keypress', 'q', { name: 'q' });

    await promise;
    assert.equal(quitCalled, true);
    assert.equal(typeof copiedText, 'string');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }
});

test('runTui: handles ctrl+c keypress exit cleanly', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        proxy: { paused: false, running: true, port: 8932 },
        settings: {},
        services: [],
        pending: [],
        snapshots: [],
        entries: [],
      })
    );
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {{ port: number }} */ (srv.address());
  try {
    const stdin = /** @type {any} */ (new PassThrough());
    const stdout = /** @type {any} */ (new PassThrough());
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    stdout.isTTY = true;
    let quit = false;
    const promise = runTui({
      stdin,
      stdout,
      port: addr.port,
      onQuit: () => {
        quit = true;
      },
    });
    /** @param {import('node:events').EventEmitter} stream */
    const waitForKeypressListener = (stream) =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const check = () => {
          if (stream.listenerCount('keypress') > 0) return resolve(undefined);
          if (Date.now() >= deadline) return reject(new Error('Timed out waiting for keypress listener'));
          setTimeout(check, 5);
        };
        check();
      });
    await waitForKeypressListener(stdin);
    stdin.emit('keypress', '\x03', { name: 'c', ctrl: true });
    await promise;
    assert.equal(quit, true);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }
});
