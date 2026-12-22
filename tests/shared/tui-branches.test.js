// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { describe, it } from 'node:test';
import { fitLine, maskTunnelUrl, renderTopBar } from '../../src/shared/tui/ansi.js';
import { runFolderPickerTui, runTui } from '../../src/shared/tui/index.js';

/**
 * Creates a controllable fake TTY stream pair for testing interactive TUI loops.
 *
 * @param {boolean} isTTY
 */
function makeFakeTty(isTTY = true) {
  let rawMode = false;
  const stdin = Object.assign(new EventEmitter(), {
    isTTY,
    isRaw: false,
    setRawMode(/** @type {boolean} */ v) {
      rawMode = v;
      this.isRaw = v;
    },
    resume() {},
    pause() {},
  });
  let out = '';
  const stdout = Object.assign(new EventEmitter(), {
    isTTY,
    columns: 100,
    rows: 28,
    write(/** @type {string} */ chunk) {
      out += chunk;
      return true;
    },
  });
  return {
    stdin: /** @type {any} */ (stdin),
    stdout: /** @type {any} */ (stdout),
    getOutput: () => out,
    getRawMode: () => rawMode,
  };
}

describe('TUI index branch coverage', () => {
  it('covers runFolderPickerTui non-TTY, navigation keys, confirm (S), cancel (Q), and Ctrl+C', async () => {
    const nonTty = makeFakeTty(false);
    const skipped = await runFolderPickerTui({ stdin: nonTty.stdin, stdout: nonTty.stdout });
    assert.equal(skipped, null);
    assert.match(nonTty.getOutput(), /Non-interactive terminal/);

    // Interactive confirm ('s') after navigation
    const tty1 = makeFakeTty(true);
    const p1 = runFolderPickerTui({ stdin: tty1.stdin, stdout: tty1.stdout, initialMounts: [] });
    tty1.stdin.emit('keypress', '', { name: 'down' });
    tty1.stdin.emit('keypress', '', { name: 'up' });
    tty1.stdin.emit('keypress', '', { name: 'space' });
    tty1.stdin.emit('keypress', '', { name: 'return' });
    tty1.stdin.emit('keypress', '', { name: 'backspace' });
    tty1.stdin.emit('keypress', 's', { name: 's' });
    const confirmed = await p1;
    assert.ok(Array.isArray(confirmed));

    // Cancel via Ctrl+C
    const tty2 = makeFakeTty(true);
    const p2 = runFolderPickerTui({ stdin: tty2.stdin, stdout: tty2.stdout });
    tty2.stdin.emit('keypress', '', { ctrl: true, name: 'c' });
    assert.equal(await p2, null);

    // Cancel via Escape
    const tty3 = makeFakeTty(true);
    const p3 = runFolderPickerTui({ stdin: tty3.stdin, stdout: tty3.stdout });
    tty3.stdin.emit('keypress', '', { name: 'escape' });
    assert.equal(await p3, null);
  });

  it('covers runTui non-TTY, SSE events, tab switching, approvals, review, logs, folder, and actions', async () => {
    let paused = false;
    /** @type {http.ServerResponse[]} */
    const sseClients = [];
    const server = http.createServer((req, res) => {
      const url = req.url || '/';
      if (url === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(
          'event: state\ndata: {"proxy":{"paused":false},"tunnel":{"publicBaseUrl":"https://demo.ts.net"},"services":[]}\n\n'
        );
        res.write('event: approval_request\ndata: {"id":"ap2","toolName":"write_file","service":"folder"}\n\n');
        res.write('event: approval_decided\ndata: {"id":"ap2"}\n\n');
        res.write('event: audit\ndata: {"tool":"read_file","outcome":"ok","timestamp":"2026-01-01T00:00:00Z"}\n\n');
        sseClients.push(res);
        return;
      }
      if (url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            proxy: { paused },
            tunnel: { publicBaseUrl: 'https://demo.ts.net' },
            services: [{ id: 'folder', details: { mounts: [{ rootPath: '/tmp', readOnly: false }] } }],
          })
        );
        return;
      }
      if (url === '/api/approvals') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            pending: [{ id: 'ap1', toolName: 'edit_file', service: 'folder', createdAt: Date.now() }],
          })
        );
        return;
      }
      if (url === '/api/folder/snapshots') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            snapshots: [{ id: 'sn1', relPath: 'a.txt', timestamp: '2026-01-01T00:00:00Z', diff: '-a\n+b' }],
          })
        );
        return;
      }
      if (url.startsWith('/api/audit')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ entries: [{ tool: 'read_file', outcome: 'ok', timestamp: '2026-01-01T00:00:00Z' }] }));
        return;
      }
      if (url === '/api/pause') {
        paused = !paused;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ paused }));
        return;
      }
      if (
        url === '/api/tunnel/regenerate' ||
        url.includes('/decide') ||
        url.includes('/rollback') ||
        url === '/api/folder/mounts'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // Non-TTY renders static overview and returns
      const nonTty = makeFakeTty(false);
      await runTui({ port, stdin: nonTty.stdin, stdout: nonTty.stdout });
      assert.ok(nonTty.getOutput().length > 0);

      // Full interactive TTY session exercising all tabs & hotkeys
      const tty = makeFakeTty(true);
      /** @type {string[]} */
      const copied = [];
      let quitCalled = false;

      const tuiPromise = runTui({
        port,
        stdin: tty.stdin,
        stdout: tty.stdout,
        clipboardWrite: async (text) => {
          copied.push(text);
        },
        onQuit: () => {
          quitCalled = true;
        },
      });

      // Wait briefly for initial render + SSE delivery
      await new Promise((r) => setTimeout(r, 40));

      const press = async (/** @type {{ name?: string, ctrl?: boolean }} */ key) => {
        tty.stdin.emit('keypress', '', key);
        await new Promise((r) => setTimeout(r, 15));
      };

      await press({ name: 'u' }); // reveal URL
      await press({ name: 'c' }); // copy URL
      await press({ name: 'p' }); // toggle pause
      await press({ name: 'r' }); // regenerate tunnel
      await press({ name: '2' }); // approvals tab
      await press({ name: 'down' });
      await press({ name: 'up' });
      await press({ name: 'y' }); // approve
      await press({ name: '3' }); // review tab
      await press({ name: 'down' });
      await press({ name: 'up' });
      await press({ name: 'return' }); // toggle diff
      await press({ name: 'z' }); // rollback
      await press({ name: '4' }); // logs tab
      await press({ name: 'e' }); // errors only
      await press({ name: 'a' }); // all logs
      await press({ name: 'd' }); // folder tab
      await press({ name: 'down' });
      await press({ name: 'up' });
      await press({ name: 'space' });
      await press({ name: 's' }); // save mounts
      await press({ name: '1' }); // overview tab
      await press({ name: 'q' }); // quit

      await tuiPromise;
      assert.equal(quitCalled, true);
      assert.deepEqual(copied, ['https://demo.ts.net']);
    } finally {
      for (const s of sseClients) s.end();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });

  it('covers tui/ansi maskTunnelUrl, fitLine, and renderTopBar branches', () => {
    assert.equal(maskTunnelUrl('', false), 'Local-only');
    assert.equal(maskTunnelUrl('https://demo.ts.net', true), 'https://demo.ts.net');
    assert.match(maskTunnelUrl('https://abcdef.example.com:8443', false), /abc\*\*\*f\.example\.com:8443/);
    assert.match(maskTunnelUrl('https://ab.example.com', false), /\*\*\*\.example\.com/);
    assert.equal(maskTunnelUrl('https://localhost', false), 'https://***');
    assert.equal(maskTunnelUrl('not a url', false), '***');
    assert.ok(fitLine('a'.repeat(50), 15).endsWith('…'));
    const bar = renderTopBar({
      activeTab: 'approvals',
      tunnel: {
        provider: 'cloudflare-quick',
        publicBaseUrl: 'https://longsub.trycloudflare.com',
        details: { health: { state: 'healthy' } },
      },
      proxy: { paused: true },
      pendingApprovalsCount: 2,
      statusNotice: 'Updated',
      width: 80,
    });
    assert.ok(bar.length >= 4);
  });
});
