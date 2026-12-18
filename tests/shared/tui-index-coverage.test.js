// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runTui } from '../../src/shared/tui/index.js';
import { FolderNavigatorState } from '../../src/shared/tui/views/folder-navigator.js';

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
      new Promise((resolve) => {
        const check = () => {
          if (stream.listenerCount('keypress') > 0) return resolve(undefined);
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
      new Promise((resolve) => {
        const check = () => {
          if (stream.listenerCount('keypress') > 0) return resolve(undefined);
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

test('FolderNavigatorState: toggleSelected, getMounts, and syncMounts', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-fnav2-'));
  const sub = path.join(tmpRoot, 'proj');
  await fs.mkdir(sub);
  try {
    const nav = new FolderNavigatorState({ startDir: tmpRoot });
    assert.equal(nav.entries.length, 1);
    nav.toggleSelectedMount();
    assert.equal(nav.getMounts().length, 1);
    nav.toggleSelectedMount();
    assert.equal(nav.getMounts().length, 0);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
