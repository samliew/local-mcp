// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildPlaywrightArgs,
  isPlaywrightExtensionInstalled,
  PLAYWRIGHT_EXTENSION_ID,
  PlaywrightManager,
  quoteWindowsCmdArg,
} from '../../src/local-browser/playwright-manager.js';

/**
 * Reserves an available ephemeral loopback port cleanly.
 *
 * @returns {Promise<number>}
 */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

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

  it('detects Playwright Extension presence (ignoring state: 0) and falls back to managed profile mode when absent', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-ext-detect-'));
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

  it('continues auto-restart exponential backoff retries after a failed restart attempt', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-pw-retry-'));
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
    });

    /** @type {number[]} */
    const attempts = [];
    /** @type {string[]} */
    const statuses = [];
    mgr.on('restarting', (/** @type {{ attempt: number }} */ info) => attempts.push(info.attempt));
    mgr.on('state', (/** @type {{ status: string }} */ snap) => statuses.push(snap.status));

    try {
      await mgr.start();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (mgr.getSnapshot().status === 'running' && attempts.length >= 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(attempts, [1, 2]);
      assert.equal(mgr.getSnapshot().status, 'running');
      assert.equal(mgr.getSnapshot().restartCount, 2);
      assert.equal(statuses.includes('stopped'), false);
    } finally {
      await mgr.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts startup wait promptly when stop() is called', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-pw-abort-'));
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
});
