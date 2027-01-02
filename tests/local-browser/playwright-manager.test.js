// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildPlaywrightArgs,
  isPlaywrightExtensionInstalled,
  PLAYWRIGHT_EXTENSION_ID,
  PlaywrightManager,
  preflightCdpEndpoint,
  quoteWindowsCmdArg,
  validateCdpEndpointAsync,
  validateHeadlessCdpEndpoint,
} from '../../src/local-browser/playwright-manager.js';
import { createTempDir, getFreePort, waitFor } from '../helpers/test-utils.js';

describe('PlaywrightManager hardening and lifecycle', () => {
  it('builds safe Playwright args, blocks unsafe overrides, and hardens Windows cmd quoting', () => {
    const blockedCases = [
      ['--host', '0.0.0.0'],
      ['--port', '9999'],
      ['--port=9999'],
      ['--allowed-hosts', '*'],
      ['--allowed-hosts=*,localhost'],
      ['--allowed-hosts', 'localhost, *'],
      ['--allowed-hosts'],
    ];
    for (const extra of blockedCases) {
      assert.throws(
        () =>
          buildPlaywrightArgs({
            port: 8931,
            browserMode: 'isolated',
            profileDir: '',
            headless: true,
            sharedBrowserContext: false,
            playwrightExtraArgs: extra,
          }),
        /forbidden/i,
        `Expected extra args ${JSON.stringify(extra)} to be forbidden`
      );
    }

    const validArgs = buildPlaywrightArgs({
      port: 8931,
      browserMode: 'isolated',
      profileDir: '',
      headless: true,
      sharedBrowserContext: false,
      playwrightExtraArgs: ['--allowed-hosts', 'localhost, example.com'],
    });
    assert.ok(validArgs.includes('--allowed-hosts'));

    assert.equal(quoteWindowsCmdArg('C:\\Users\\Sam Liew\\dir'), '"C:\\Users\\Sam Liew\\dir"');
    assert.equal(quoteWindowsCmdArg('%USERPROFILE%\\a'), '"%%USERPROFILE%%\\a"');
    assert.throws(() => quoteWindowsCmdArg('foo\nbar'), /newline/);
  });

  it('PlaywrightManager fails fast when target loopback port is already occupied', async () => {
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = blocker.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const mgr = new PlaywrightManager({
        port: addr.port,
        browserMode: 'isolated',
        profileDir: '/tmp/unused',
        headless: true,
        sharedBrowserContext: false,
        startupTimeoutMs: 2000,
        playwrightCmd: 'nonexistent.js',
        playwrightExtraArgs: [],
      });
      await assert.rejects(() => mgr.start(), /already in use/);
      assert.equal(mgr.getSnapshot().status, 'crashed');
    } finally {
      await new Promise((resolve) => blocker.close(() => resolve(undefined)));
    }
  });

  it('detects Playwright Extension presence (ignoring state: 0) and falls back to managed profile mode when absent', async (t) => {
    const tmpDir = await createTempDir('lbm-ext-detect-', t);
    try {
      const userDataDir = path.join(tmpDir, 'ChromeUserData');
      const defaultProfile = path.join(userDataDir, 'Default');
      await mkdir(defaultProfile, { recursive: true });
      assert.equal(await isPlaywrightExtensionInstalled([userDataDir]), false);

      await mkdir(path.join(defaultProfile, 'Extensions', PLAYWRIGHT_EXTENSION_ID), { recursive: true });
      await writeFile(
        path.join(defaultProfile, 'Preferences'),
        JSON.stringify({ extensions: { settings: { [PLAYWRIGHT_EXTENSION_ID]: { state: 0 } } } }),
        'utf8'
      );
      assert.equal(await isPlaywrightExtensionInstalled([userDataDir]), false);

      await writeFile(
        path.join(defaultProfile, 'Preferences'),
        JSON.stringify({ extensions: { settings: { [PLAYWRIGHT_EXTENSION_ID]: { state: 1 } } } }),
        'utf8'
      );
      assert.equal(await isPlaywrightExtensionInstalled([userDataDir]), true);

      const port = await getFreePort();
      const mockScript = path.join(tmpDir, 'mock-pw.mjs');
      await writeFile(
        mockScript,
        `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const s = http.createServer((_req, res) => { res.end('ok'); });
s.listen(port, '127.0.0.1');
`,
        'utf8'
      );

      const mgr = new PlaywrightManager({
        port,
        browserMode: 'extension',
        profileDir: path.join(tmpDir, 'managed-profile'),
        headless: true,
        sharedBrowserContext: false,
        startupTimeoutMs: 5000,
        playwrightCmd: mockScript,
        playwrightExtraArgs: [],
        detectExtensionFn: async () => false,
      });
      await mgr.start();
      try {
        assert.equal(mgr.getSnapshot().browserMode, 'profile');
        assert.ok(mgr.getSnapshot().logs.some((l) => l.text.includes('launching managed browser window')));

        /** @type {string[]} */
        const seenMethods = [];
        const warmed = await mgr.warmupProfile({
          force: true,
          fetchFn: async (_url, init) => {
            const method = init?.method || 'POST';
            if (method === 'DELETE') {
              seenMethods.push('DELETE');
              return new Response('', { status: 200 });
            }
            const parsed = JSON.parse(String(init?.body || '{}'));
            seenMethods.push(parsed.method);
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? null, result: {} }), {
              status: 200,
              headers: { 'content-type': 'application/json', 'mcp-session-id': 'warm-1' },
            });
          },
        });
        assert.equal(warmed, true);
        assert.deepEqual(seenMethods, ['initialize', 'notifications/initialized', 'tools/call', 'DELETE']);
      } finally {
        await mgr.stop();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('continues auto-restart exponential backoff retries after a failed restart attempt', async (t) => {
    const tmpDir = await createTempDir('lbm-pw-retry-', t);
    const port = await getFreePort();
    const stateCounterFile = path.join(tmpDir, 'count.txt');
    const mockScript = path.join(tmpDir, 'mock-flaky-pw.mjs');
    await writeFile(stateCounterFile, '0', 'utf8');
    await writeFile(
      mockScript,
      `import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
const countFile = ${JSON.stringify(stateCounterFile)};
const run = Number(readFileSync(countFile, 'utf8')) + 1;
writeFileSync(countFile, String(run), 'utf8');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
if (run === 2) {
  process.exit(1);
}
const server = http.createServer((_req, res) => res.end('ok'));
if (run === 1) {
  server.once('connection', () => {
    setTimeout(() => process.exit(1), 30);
  });
}
server.listen(port, '127.0.0.1');
`,
      'utf8'
    );

    const mgr = new PlaywrightManager({
      port,
      browserMode: 'isolated',
      profileDir: path.join(tmpDir, 'profile'),
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 5000,
      playwrightCmd: mockScript,
      playwrightExtraArgs: [],
      autoRestart: true,
      crashBackoffBaseMs: 20,
    });

    /** @type {number[]} */
    const attempts = [];
    /** @type {string[]} */
    const statuses = [];
    mgr.on('restarting', (/** @type {{ attempt: number }} */ info) => attempts.push(info.attempt));
    mgr.on('state', (/** @type {{ status: string }} */ snap) => statuses.push(snap.status));

    try {
      await mgr.start();
      await waitFor(() => mgr.getSnapshot().status === 'running' && attempts.length >= 2, {
        timeoutMs: 8000,
        intervalMs: 50,
      });
      assert.deepEqual(attempts, [1, 2]);
      assert.equal(mgr.getSnapshot().status, 'running');
      assert.equal(mgr.getSnapshot().restartCount, 2);
      assert.equal(statuses.includes('stopped'), false);
    } finally {
      await mgr.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts startup wait promptly when stop() is called', async (t) => {
    const tmpDir = await createTempDir('lbm-pw-abort-', t);
    const port = await getFreePort();
    const hangScript = path.join(tmpDir, 'mock-hang-pw.mjs');
    await writeFile(hangScript, 'setInterval(() => {}, 10000);\n', 'utf8');

    const mgr = new PlaywrightManager({
      port,
      browserMode: 'isolated',
      profileDir: path.join(tmpDir, 'profile'),
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 25_000,
      playwrightCmd: hangScript,
      playwrightExtraArgs: [],
      autoRestart: false,
    });

    try {
      const startPromise = mgr.start();
      await new Promise((r) => setTimeout(r, 120));
      const t0 = Date.now();
      await mgr.stop();
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 4000, `Expected stop() to abort startup quickly, took ${elapsed}ms`);
      await assert.rejects(() => startPromise, /aborted due to stop request/i);
      assert.equal(mgr.getSnapshot().status, 'stopped');
    } finally {
      await mgr.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies localhost DNS in validateCdpEndpointAsync and redacts tokens in preflightCdpEndpoint', async () => {
    await assert.rejects(
      () =>
        validateCdpEndpointAsync('http://localhost:9222', { allowRemoteCdp: false }, async () => [
          { address: '10.0.0.5', family: 4 },
        ]),
      /non-loopback/i
    );
    const okUrl = await validateCdpEndpointAsync('http://localhost:9222', { allowRemoteCdp: false }, async () => [
      { address: '127.0.0.1', family: 4 },
    ]);
    assert.equal(okUrl, 'http://localhost:9222');

    const info = await preflightCdpEndpoint('http://127.0.0.1:9222', {
      fetchFn: async () =>
        /** @type {any} */ ({
          ok: true,
          status: 200,
          json: async () => ({
            Browser: 'Chrome/136.0',
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: 'ws://user:pass@127.0.0.1:9222/devtools/browser/abc?token=secret',
          }),
        }),
    });
    assert.equal(info.ok, true);
    assert.equal(info.browser, 'Chrome/136.0');
    assert.equal(info.webSocketDebuggerUrl, 'ws://127.0.0.1:9222/devtools/browser/abc');

    await assert.rejects(
      () =>
        preflightCdpEndpoint('http://127.0.0.1:9222', {
          fetchFn: async () => /** @type {any} */ ({ ok: false, status: 500 }),
        }),
      /HTTP 500/
    );
  });

  it('validates opt-in headlessCdpEndpoint strictly as loopback-only and rejects Unix sockets', () => {
    assert.equal(validateHeadlessCdpEndpoint('ws://127.0.0.1:9222'), 'ws://127.0.0.1:9222');
    assert.equal(validateHeadlessCdpEndpoint('http://[::1]:9222/json'), 'http://[::1]:9222/json');
    assert.equal(validateHeadlessCdpEndpoint('ws://localhost:9222'), 'ws://localhost:9222');
    assert.throws(() => validateHeadlessCdpEndpoint('unix:///tmp/cdp.sock'), /Unix socket.*not supported/i);
    assert.throws(() => validateHeadlessCdpEndpoint('ws+unix:///tmp/cdp.sock'), /Unix socket.*not supported/i);
    assert.throws(() => validateHeadlessCdpEndpoint('ws://evil.example.com:9222'), /blocked|loopback/i);
    assert.throws(() => validateHeadlessCdpEndpoint('http://192.168.1.50:9222'), /blocked|loopback/i);
    assert.throws(() => validateHeadlessCdpEndpoint('unix:///tmp/../etc/passwd'), /Unix socket/i);
    assert.throws(() => validateHeadlessCdpEndpoint('unix:///var/run/docker.sock'), /Unix socket/i);
    assert.throws(() => validateHeadlessCdpEndpoint('ws://user:pass@127.0.0.1:9222'), /credentials/i);
  });

  it('executeHeadlessCdpExtract extracts DOM over loopback CDP, enforces scheme/debugger URL guards, and fails fast on WS close', async (t) => {
    /** @param {string} str */
    const encodeWsTextFrame = (str) => {
      const payload = Buffer.from(str, 'utf8');
      if (payload.length < 126) {
        return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
      }
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x81;
      hdr[1] = 126;
      hdr.writeUInt16BE(payload.length, 2);
      return Buffer.concat([hdr, payload]);
    };

    /** @param {Buffer} buf */
    const decodeWsClientFrame = (buf) => {
      if (buf.length < 6) return null;
      if ((buf[0] & 0x0f) === 0x08) return '__CLOSE__';
      if ((buf[0] & 0x0f) !== 0x01) return null;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 8) return null;
        len = buf.readUInt16BE(2);
        offset = 4;
      }
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      if (masked) offset += 4;
      if (buf.length < offset + len) return null;
      const data = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        data[i] = masked && mask ? buf[offset + i] ^ mask[i % 4] : buf[offset + i];
      }
      return data.toString('utf8');
    };

    let mode = 'ok';
    /** @type {string[]} */
    const closedTargets = [];
    /** @type {Set<import('node:stream').Duplex>} */
    const upgradedSockets = new Set();
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/json/new')) {
        if (mode === 'http500') {
          res.writeHead(500);
          res.end('fail');
          return;
        }
        const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
        const wsUrl =
          mode === 'remoteWs'
            ? 'ws://evil.example.com:9222/devtools/page/1'
            : `ws://127.0.0.1:${addr.port}/devtools/page/t1`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 't1', webSocketDebuggerUrl: wsUrl }));
        return;
      }
      if (req.url?.startsWith('/json/close/')) {
        closedTargets.push(req.url);
        res.writeHead(200);
        res.end('Target is closing');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on('upgrade', (req, socket) => {
      upgradedSockets.add(socket);
      socket.on('close', () => upgradedSockets.delete(socket));
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.on('data', (chunk) => {
        const text = decodeWsClientFrame(chunk);
        if (!text) return;
        if (text === '__CLOSE__') {
          socket.destroy();
          return;
        }
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (mode === 'closeOnEval' && msg.method === 'Runtime.evaluate') {
          socket.destroy();
          return;
        }
        if (mode === 'evalException' && msg.method === 'Runtime.evaluate') {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({ id: msg.id, result: { exceptionDetails: { text: 'Uncaught ReferenceError' } } })
            )
          );
          return;
        }
        if (msg.method === 'Runtime.evaluate') {
          socket.write(encodeWsTextFrame('not-json-frame'));
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({ id: msg.id, result: { result: { value: JSON.stringify({ title: 'Hello CDP' }) } } })
            )
          );
          return;
        }
        socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: {} })));
      });
    });

    const port = await getFreePort();
    await new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(undefined)));
    t.after(() => {
      for (const s of upgradedSockets) s.destroy();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve(undefined)));
    });

    const mgr = new PlaywrightManager(
      /** @type {any} */ ({
        headlessCdpEndpoint: `http://127.0.0.1:${port}`,
      })
    );

    // 1. Happy path
    const extracted = await mgr.executeHeadlessCdpExtract({
      url: 'https://example.com',
      expression: 'JSON.stringify({ title: "Hello CDP" })',
      timeoutMs: 5000,
    });
    assert.equal(extracted, '{"title":"Hello CDP"}');
    assert.ok(closedTargets.includes('/json/close/t1'));

    // 2. Non-http(s) scheme rejected before contacting CDP (CODE-01)
    await assert.rejects(
      () => mgr.executeHeadlessCdpExtract({ url: 'file:///etc/passwd', expression: '1' }),
      /scheme "file:" is blocked/i
    );

    // 3. Non-loopback webSocketDebuggerUrl rejected
    mode = 'remoteWs';
    await assert.rejects(
      () => mgr.executeHeadlessCdpExtract({ url: 'https://example.com', expression: '1', timeoutMs: 3000 }),
      /blocked|loopback/i
    );

    // 4. HTTP 500 on /json/new
    mode = 'http500';
    await assert.rejects(
      () => mgr.executeHeadlessCdpExtract({ url: 'https://example.com', expression: '1', timeoutMs: 3000 }),
      /HTTP 500/
    );

    // 5. Runtime.evaluate exception
    mode = 'evalException';
    await assert.rejects(
      () => mgr.executeHeadlessCdpExtract({ url: 'https://example.com', expression: 'bad()', timeoutMs: 3000 }),
      /ReferenceError/
    );

    // 6. WebSocket close fails fast instead of hanging until timeout (CODE-09)
    mode = 'closeOnEval';
    const start = Date.now();
    await assert.rejects(
      () => mgr.executeHeadlessCdpExtract({ url: 'https://example.com', expression: '1', timeoutMs: 10_000 }),
      /(?:closed|errored) before command completed/i
    );
    assert.ok(Date.now() - start < 3000, 'expected fail-fast rejection on WebSocket close');
  });
});
