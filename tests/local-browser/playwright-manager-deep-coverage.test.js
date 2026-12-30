// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildPlaywrightArgs,
  buildPlaywrightEnv,
  getBrowserCapabilities,
  getChrome136CdpLaunchHint,
  getDefaultBrowserUserDataDirs,
  isPlaywrightExtensionInstalled,
  launchLocalChromeForCdp,
  PLAYWRIGHT_EXTENSION_ID,
  PlaywrightManager,
  quoteWindowsCmdArg,
  resolveLocalPlaywrightMcpBin,
  resolveNpxCliScript,
} from '../../src/local-browser/playwright-manager.js';
import { createTempDir, getFreePort, waitFor } from '../helpers/test-utils.js';

describe('playwright-manager deep coverage: pure helpers', () => {
  it('quoteWindowsCmdArg handles plain args, escaping, and rejects cmd metacharacters', () => {
    assert.equal(quoteWindowsCmdArg('plain-arg_1.2:3/4@5=6'), 'plain-arg_1.2:3/4@5=6');
    assert.equal(quoteWindowsCmdArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
    assert.equal(quoteWindowsCmdArg('%TEMP%\\x'), '"%%TEMP%%\\x"');
    for (const bad of ['a"b', 'a&b', 'a|b', 'a<b', 'a>b', 'a^b', 'a!b']) {
      assert.throws(() => quoteWindowsCmdArg(bad), /metacharacters/);
    }
    assert.throws(() => quoteWindowsCmdArg('a\0b'), /newline|NUL/);
    assert.throws(() => quoteWindowsCmdArg('a\rb'), /newline|NUL/);
  });

  it('getDefaultBrowserUserDataDirs covers win32, darwin, and linux', () => {
    const winDefault = getDefaultBrowserUserDataDirs('win32', {}, 'C:\\Users\\Alice');
    assert.equal(winDefault.length, 2);
    assert.match(winDefault[0], /Chrome/);
    assert.match(winDefault[1], /Edge/);

    const winEnv = getDefaultBrowserUserDataDirs('win32', { LOCALAPPDATA: 'D:\\Local' }, 'C:\\Users\\Alice');
    assert.ok(winEnv[0].startsWith('D:\\Local'));

    const mac = getDefaultBrowserUserDataDirs('darwin', {}, '/Users/alice');
    assert.ok(mac[0].includes('Library'));
    assert.ok(mac[1].includes('Microsoft Edge'));

    const linux = getDefaultBrowserUserDataDirs('linux', {}, '/home/alice');
    assert.ok(linux[0].replace(/\\/g, '/').includes('.config/google-chrome'));
    assert.ok(linux[1].replace(/\\/g, '/').includes('.config/microsoft-edge'));
  });

  it('buildPlaywrightEnv preserves safe PLAYWRIGHT_*/CHROME_PATH vars and strips secrets', () => {
    const envWithToken = buildPlaywrightEnv('  ext-tok-123  ', {
      PATH: '/usr/bin',
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'old-tok',
      CHROME_PATH: '/usr/bin/chrome',
      LOCAL_MCP_SECRET: 'nope',
      ANTHROPIC_API_KEY: 'sk-nope',
    });
    assert.ok(envWithToken);
    assert.equal(envWithToken.PLAYWRIGHT_MCP_EXTENSION_TOKEN, 'ext-tok-123');
    assert.equal(envWithToken.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1');
    assert.equal(envWithToken.CHROME_PATH, '/usr/bin/chrome');
    assert.equal(envWithToken.LOCAL_MCP_SECRET, undefined);
    assert.equal(envWithToken.ANTHROPIC_API_KEY, undefined);

    const envCleared = buildPlaywrightEnv('', { PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'old-tok' });
    assert.ok(envCleared);
    assert.equal(envCleared.PLAYWRIGHT_MCP_EXTENSION_TOKEN, undefined);
  });

  it('resolveLocalPlaywrightMcpBin, resolveNpxCliScript, getBrowserCapabilities, getChrome136CdpLaunchHint', () => {
    const localBin = resolveLocalPlaywrightMcpBin();
    assert.ok(localBin === null || typeof localBin === 'string');

    const npxCli = resolveNpxCliScript('/nonexistent/node');
    assert.equal(npxCli, null);

    assert.deepEqual(getBrowserCapabilities(undefined, 'profile'), { supportsExtension: true, supportsPdf: true });
    assert.deepEqual(getBrowserCapabilities('msedge', 'extension'), { supportsExtension: true, supportsPdf: true });
    assert.deepEqual(getBrowserCapabilities('chrome', 'cdp'), { supportsExtension: false, supportsPdf: true });
    assert.deepEqual(getBrowserCapabilities('firefox', 'profile'), { supportsExtension: false, supportsPdf: false });
    assert.deepEqual(getBrowserCapabilities('webkit', 'profile'), { supportsExtension: false, supportsPdf: false });
    assert.deepEqual(getBrowserCapabilities('chromium', 'profile'), { supportsExtension: false, supportsPdf: true });

    const hintDefault = getChrome136CdpLaunchHint();
    assert.match(hintDefault, /--remote-debugging-port=9222/);
    const hintCustom = getChrome136CdpLaunchHint('/tmp/my-data');
    assert.ok(hintCustom.replace(/\\/g, '/').includes('my-data'));
  });

  it('launchLocalChromeForCdp validates port, handles missing binary, and spawns with mock', async (t) => {
    const tmpDir = await createTempDir('pw-cdp-', t);
    assert.throws(() => launchLocalChromeForCdp({ port: 0 }), /Invalid CDP port/);
    assert.throws(() => launchLocalChromeForCdp({ port: 70000 }), /Invalid CDP port/);

    const missing = launchLocalChromeForCdp({
      dataDir: tmpDir,
      port: 9223,
      binaryPath: path.join(tmpDir, 'no-chrome-here'),
    });
    assert.equal(missing.launched, false);
    assert.equal(missing.pid, null);
    assert.ok(missing.warning);

    const fakeBin = path.join(tmpDir, 'fake chrome');
    await writeFile(fakeBin, '#!/bin/sh\n', 'utf8');
    let unrefCalled = false;
    /** @type {Array<{ cmd: string, args: string[] }>} */
    const spawned = [];
    const res = launchLocalChromeForCdp({
      dataDir: tmpDir,
      port: 9224,
      binaryPath: fakeBin,
      spawnFn: /** @type {any} */ (
        (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
          spawned.push({ cmd, args });
          const emitter = Object.assign(new EventEmitter(), {
            pid: 4242,
            unref() {
              unrefCalled = true;
            },
          });
          queueMicrotask(() => emitter.emit('error', new Error('ignore me')));
          return emitter;
        }
      ),
    });
    assert.equal(res.launched, true);
    assert.equal(res.pid, 4242);
    assert.equal(res.endpoint, 'http://127.0.0.1:9224');
    assert.ok(unrefCalled);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, fakeBin);
    assert.ok(res.command.includes(`"${fakeBin}"`));
  });

  it('buildPlaywrightArgs covers all optional flags, engines, and validation errors', () => {
    assert.throws(
      () =>
        buildPlaywrightArgs({
          port: 8931,
          browserMode: 'isolated',
          browserEngine: /** @type {any} */ ('opera'),
          profileDir: '',
          headless: true,
          sharedBrowserContext: false,
          playwrightExtraArgs: [],
        }),
      /Invalid browserEngine/
    );

    const cdpArgs = buildPlaywrightArgs({
      port: 8931,
      browserMode: 'cdp',
      cdpEndpoint: 'http://127.0.0.1:9222',
      profileDir: '',
      headless: false,
      sharedBrowserContext: false,
      playwrightExtraArgs: [],
      playwrightIgnoreRoots: true,
      playwrightOutputDir: '/tmp/pw-out',
      playwrightNavigationTimeoutMs: 15000,
      playwrightActionTimeoutMs: 5000,
      playwrightSettleTimeoutMs: 1000,
      playwrightCaps: 'vision,pdf',
      playwrightViewportSize: '1280x720',
      playwrightConsoleLevel: 'warning',
      playwrightRedactUrlParams: 'token,key',
      playwrightBlockServiceWorkers: true,
    });
    assert.ok(cdpArgs.includes('--cdp-endpoint'));
    assert.ok(cdpArgs.includes('--ignore-roots'));
    assert.ok(cdpArgs.includes('--output-dir'));
    assert.ok(cdpArgs.includes('--timeout-navigation'));
    assert.ok(cdpArgs.includes('--timeout-action'));
    assert.ok(cdpArgs.includes('--timeout-settle'));
    assert.ok(cdpArgs.includes('--caps'));
    assert.ok(!cdpArgs.includes('--viewport-size'));
    assert.ok(cdpArgs.includes('--console-level'));
    assert.ok(cdpArgs.includes('--redact-url-params'));
    assert.ok(cdpArgs.includes('--block-service-workers'));

    const extArgs = buildPlaywrightArgs({
      port: 8931,
      browserMode: 'extension',
      browserEngine: 'msedge',
      profileDir: '',
      headless: false,
      sharedBrowserContext: false,
      playwrightExtraArgs: [],
      playwrightBackground: true,
      playwrightNoTabGroup: true,
    });
    assert.ok(extArgs.includes('--browser'));
    assert.ok(extArgs.includes('msedge'));
    assert.ok(extArgs.includes('--extension'));
    assert.ok(extArgs.includes('--background'));
    assert.ok(extArgs.includes('--no-tab-group'));

    const profileArgs = buildPlaywrightArgs({
      port: 8931,
      browserMode: 'profile',
      browserEngine: 'chromium',
      stealthPreset: 'reduced-fingerprint',
      storageStatePath: '/tmp/state.json',
      profileDir: '/tmp/profile',
      headless: true,
      sharedBrowserContext: true,
      playwrightExtraArgs: [],
      playwrightViewportSize: '1440x900',
    });
    assert.ok(profileArgs.includes('--user-data-dir'));
    assert.ok(profileArgs.includes('--storage-state'));
    assert.ok(profileArgs.includes('--disable-blink-features=AutomationControlled'));
    assert.ok(profileArgs.includes('--viewport-size'));
  });

  it('isPlaywrightExtensionInstalled discovers profiles via Local State and Profile N dirs', async (t) => {
    const tmpDir = await createTempDir('pw-ext-profiles-', t);
    const missingDir = path.join(tmpDir, 'does-not-exist');
    const udDir = path.join(tmpDir, 'UserData');
    await mkdir(path.join(udDir, 'Profile 2', 'Extensions', PLAYWRIGHT_EXTENSION_ID), { recursive: true });
    await writeFile(
      path.join(udDir, 'Local State'),
      JSON.stringify({ profile: { info_cache: { 'Custom Profile': {} } } }),
      'utf8'
    );
    await writeFile(
      path.join(udDir, 'Profile 2', 'Secure Preferences'),
      JSON.stringify({ extensions: { settings: { [PLAYWRIGHT_EXTENSION_ID]: { state: 1 } } } }),
      'utf8'
    );
    assert.equal(await isPlaywrightExtensionInstalled([missingDir, udDir]), true);

    // Fallback to Extensions/<id> directory when Preferences files are absent
    const udDir2 = path.join(tmpDir, 'UserData2');
    await mkdir(path.join(udDir2, 'Default', 'Extensions', PLAYWRIGHT_EXTENSION_ID), { recursive: true });
    assert.equal(await isPlaywrightExtensionInstalled([udDir2]), true);
  });
});

describe('playwright-manager deep coverage: PlaywrightManager lifecycle', () => {
  it('handles log redaction, ring buffer capping, auto-restart toggling, and crash halting', () => {
    const mgr = new PlaywrightManager({
      port: 19999,
      browserMode: 'isolated',
      profileDir: '',
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 1000,
      playwrightCmd: '',
      playwrightExtraArgs: [],
      playwrightExtensionToken: 'secret-ext-token-xyz',
      getActiveToken: () => 'secret-active-token-abc',
      cdpEndpoint: 'http://user:pass@127.0.0.1:9222/json?token=abc',
    });

    const snapCred = mgr.getSnapshot();
    assert.equal(snapCred.cdpEndpoint, 'http://127.0.0.1:9222/json');

    mgr.options.cdpEndpoint = 'not-a-url://user:pass@host';
    const snapBadUrl = mgr.getSnapshot();
    assert.ok(snapBadUrl.cdpEndpoint && !snapBadUrl.cdpEndpoint.includes(':pass@'));

    // Log redaction & blank line skip & 200-line cap
    mgr._appendLog('stdout', '  \n\nhello secret-active-token-abc and secret-ext-token-xyz');
    for (let i = 0; i < 205; i++) {
      mgr._appendLog('stderr', `line-${i}`);
    }
    assert.equal(mgr._logs.length, 200);
    const logs = mgr.getSnapshot().logs;
    assert.equal(logs.length, 80);
    assert.equal(logs[logs.length - 1].text, 'line-204');

    // Crash recovery scheduling & halting after >5 crashes
    let haltedMsg = '';
    mgr.on('crash_halted', (msg) => {
      haltedMsg = msg;
    });
    mgr._scheduleCrashRecovery('crash-1');
    assert.equal(mgr.getSnapshot().status, 'restarting');
    // Turning auto-restart off cancels pending timer
    mgr.setAutoRestart(false);
    mgr._scheduleCrashRecovery('should-be-ignored');

    mgr.setAutoRestart(true);
    mgr._recentCrashes = [Date.now(), Date.now(), Date.now(), Date.now(), Date.now()];
    mgr._scheduleCrashRecovery('crash-6');
    assert.match(haltedMsg, /crashed 6 times/);
    assert.equal(mgr.getSnapshot().status, 'crashed');
  });

  it('falls back from extension mode on firefox and supports egress proxy + restart + stop', async (t) => {
    const tmpDir = await createTempDir('pw-mgr-life-', t);
    const outDir = path.join(tmpDir, 'pw-out');
    const profileDir = path.join(tmpDir, 'profile');
    const port = await getFreePort();
    const mockScript = path.join(tmpDir, 'mock-pw.mjs');
    await writeFile(
      mockScript,
      `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
console.log('MOCK_STDOUT_READY');
console.error('MOCK_STDERR_LINE');
const s = http.createServer((_req, res) => { res.end('ok'); });
s.listen(port, '127.0.0.1');
process.on('SIGTERM', () => s.close(() => process.exit(0)));
`,
      'utf8'
    );

    const mgr = new PlaywrightManager({
      port,
      browserMode: 'extension',
      browserEngine: 'firefox',
      profileDir,
      playwrightOutputDir: outDir,
      blockInternalUrls: true,
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 5000,
      playwrightCmd: mockScript,
      playwrightExtraArgs: [],
    });

    await mgr.start();
    assert.equal(mgr.getSnapshot().status, 'running');
    assert.equal(mgr.getSnapshot().browserMode, 'profile');
    assert.ok(mgr._egressProxy);

    // Idempotent second start
    await mgr.start();

    await waitFor(() => mgr.getSnapshot().logs.some((l) => l.text.includes('MOCK_STDOUT_READY')), {
      timeoutMs: 2000,
      message: 'expected stdout log line',
    });

    await mgr.restart();
    assert.equal(mgr.getSnapshot().status, 'running');

    await mgr.stop();
    assert.equal(mgr.getSnapshot().status, 'stopped');
    assert.equal(mgr._egressProxy, null);
  });

  it('rejects cleanly when mock script exits before listening on loopback port', async (t) => {
    const tmpDir = await createTempDir('pw-mgr-exit-', t);
    const port = await getFreePort();
    const exitScript = path.join(tmpDir, 'exit-now.mjs');
    await writeFile(exitScript, 'process.stderr.write("boom\\n"); process.exit(1);\n', 'utf8');

    const mgr = new PlaywrightManager({
      port,
      browserMode: 'isolated',
      profileDir: '',
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 3000,
      playwrightCmd: exitScript,
      playwrightExtraArgs: [],
    });

    await assert.rejects(() => mgr.start(), /exited before listening/i);
    assert.equal(mgr.getSnapshot().status, 'crashed');
  });

  it('warmupProfile covers guard returns, non-OK init, success path, and fetch error', async () => {
    const mgr = new PlaywrightManager({
      port: 18931,
      browserMode: 'isolated',
      profileDir: '',
      headless: true,
      sharedBrowserContext: false,
      startupTimeoutMs: 1000,
      playwrightCmd: 'mock.mjs',
      playwrightExtraArgs: [],
    });

    // Not profile / not running
    assert.equal(await mgr.warmupProfile(), false);

    mgr._effectiveBrowserMode = 'profile';
    mgr._status = 'running';
    // Skipped because playwrightCmd is set and force is not true
    assert.equal(await mgr.warmupProfile(), false);

    // Non-OK initialize response
    assert.equal(
      await mgr.warmupProfile({
        force: true,
        fetchFn: /** @type {any} */ (
          async () => ({
            ok: false,
            headers: new Headers(),
            text: async () => 'fail',
          })
        ),
      }),
      false
    );

    // Full success path with session cleanup DELETE
    /** @type {string[]} */
    const methods = [];
    const ok = await mgr.warmupProfile({
      force: true,
      fetchFn: /** @type {any} */ (
        async (/** @type {string} */ _url, /** @type {{ method: string }} */ init) => {
          methods.push(init.method);
          if (methods.length === 1) {
            return {
              ok: true,
              headers: new Headers({ 'mcp-session-id': 'sess-warm-1' }),
              text: async () => '{}',
            };
          }
          return {
            ok: true,
            headers: new Headers(),
            body: { cancel: async () => {} },
            text: async () => '{}',
          };
        }
      ),
    });
    assert.equal(ok, true);
    assert.deepEqual(methods, ['POST', 'POST', 'POST', 'DELETE']);

    // Fetch rejection returns false
    assert.equal(
      await mgr.warmupProfile({
        force: true,
        fetchFn: /** @type {any} */ (
          async () => {
            throw new Error('network down');
          }
        ),
      }),
      false
    );
  });

  it('aborts startup cleanly if stop() is called while waiting for loopback port', async () => {
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = blocker.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const mgr = new PlaywrightManager({
        port: addr.port,
        browserMode: 'isolated',
        profileDir: '',
        headless: true,
        sharedBrowserContext: false,
        startupTimeoutMs: 2000,
        playwrightCmd: 'nonexistent.mjs',
        playwrightExtraArgs: [],
      });
      const startP = mgr.start();
      await mgr.stop();
      await assert.rejects(() => startP);
    } finally {
      await new Promise((resolve) => blocker.close(() => resolve(undefined)));
    }
  });
});
