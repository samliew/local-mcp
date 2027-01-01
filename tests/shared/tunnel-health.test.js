// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CloudflareManager } from '../../src/shared/cloudflare-manager.js';
import { parseConfig } from '../../src/shared/config.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { TunnelHealthMonitor } from '../../src/shared/tunnel-health-monitor.js';
import { TunnelManager } from '../../src/shared/tunnel-manager.js';
import { runTunnelSetup } from '../../src/shared/tunnel-setup.js';
import { createTempDir } from '../helpers/test-utils.js';

/** @param {string[]} urls */
function makeStubSpawn(urls) {
  let callIdx = 0;
  return () => {
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const url = urls[Math.min(callIdx++, urls.length - 1)];
    const mockChild = Object.assign(child, {
      pid: 40000 + callIdx,
      exitCode: /** @type {number | null} */ (null),
      killed: false,
      stdout,
      stderr,
      kill() {
        mockChild.killed = true;
        mockChild.exitCode = 0;
        queueMicrotask(() => child.emit('exit', 0));
        return true;
      },
    });
    queueMicrotask(() => {
      stderr.emit('data', Buffer.from(`INF |  Your quick Tunnel has been created! Visit it at: ${url}\n`));
    });
    return /** @type {any} */ (mockChild);
  };
}

test('TunnelHealthMonitor: healthy probes transition STARTING -> HEALTHY without restart', async () => {
  let recoverCalls = 0;
  const monitor = new TunnelHealthMonitor({
    intervalMs: 0,
    maxConsecutiveFailures: 3,
    backoffScheduleMs: [1],
    jitterRatio: 0,
    getProbeUrl: () => 'https://alpha-test.trycloudflare.com',
    fetchFn: async () => new Response(null, { status: 401 }),
    onRecover: async () => {
      recoverCalls += 1;
      return 'https://beta-test.trycloudflare.com';
    },
  });

  monitor.start();
  assert.equal(monitor.getStatus().state, 'STARTING');

  const st = await monitor.checkOnce();
  assert.equal(st.state, 'HEALTHY');
  assert.equal(st.consecutiveFailures, 0);
  assert.equal(st.totalChecks, 1);
  assert.equal(recoverCalls, 0);
  monitor.stop();
});

test('TunnelHealthMonitor: transient failures enter DEGRADED then recover without restart', async () => {
  let recoverCalls = 0;
  const statuses = [502, 503, 401];
  let idx = 0;
  const monitor = new TunnelHealthMonitor({
    intervalMs: 0,
    maxConsecutiveFailures: 3,
    backoffScheduleMs: [1],
    jitterRatio: 0,
    getProbeUrl: () => 'https://alpha-test.trycloudflare.com',
    fetchFn: async () => new Response(null, { status: statuses[idx++] }),
    onRecover: async () => {
      recoverCalls += 1;
      return 'https://beta-test.trycloudflare.com';
    },
  });

  monitor.start();
  await monitor.checkOnce();
  assert.equal(monitor.getStatus().state, 'DEGRADED');
  assert.equal(monitor.getStatus().consecutiveFailures, 1);

  await monitor.checkOnce();
  assert.equal(monitor.getStatus().state, 'DEGRADED');
  assert.equal(monitor.getStatus().consecutiveFailures, 2);

  await monitor.checkOnce();
  assert.equal(monitor.getStatus().state, 'HEALTHY');
  assert.equal(monitor.getStatus().consecutiveFailures, 0);
  assert.equal(recoverCalls, 0);
  monitor.stop();
});

test('TunnelHealthMonitor: 3 consecutive failures trigger recovery and emit new URL', async () => {
  let currentUrl = 'https://old-tunnel.trycloudflare.com';
  /** @type {Array<{ oldUrl: string | null, newUrl: string | null, attempt: number }>} */
  const recoveredEvents = [];
  const monitor = new TunnelHealthMonitor({
    intervalMs: 0,
    maxConsecutiveFailures: 3,
    backoffScheduleMs: [5, 10],
    jitterRatio: 0,
    getProbeUrl: () => currentUrl,
    fetchFn: async () => {
      throw new Error('ECONNRESET');
    },
    onRecover: async () => {
      currentUrl = 'https://new-tunnel.trycloudflare.com';
      return currentUrl;
    },
    onRecovered: (info) => recoveredEvents.push(info),
  });

  monitor.start();
  await monitor.checkOnce();
  await monitor.checkOnce();
  assert.equal(monitor.getStatus().state, 'DEGRADED');

  await monitor.checkOnce();
  const st = monitor.getStatus();
  assert.equal(st.state, 'HEALTHY');
  assert.equal(st.totalRecoveries, 1);
  assert.equal(st.consecutiveFailures, 0);
  assert.equal(recoveredEvents.length, 1);
  assert.equal(recoveredEvents[0].oldUrl, 'https://old-tunnel.trycloudflare.com');
  assert.equal(recoveredEvents[0].newUrl, 'https://new-tunnel.trycloudflare.com');
  monitor.stop();
});

test('TunnelHealthMonitor: computeBackoffMs respects schedule and 60s cap', () => {
  const monitor = new TunnelHealthMonitor({
    backoffScheduleMs: [2000, 5000, 10000, 30000, 60000, 120000],
    jitterRatio: 0,
    getProbeUrl: () => null,
    onRecover: async () => null,
  });
  assert.equal(monitor.computeBackoffMs(0), 2000);
  assert.equal(monitor.computeBackoffMs(1), 5000);
  assert.equal(monitor.computeBackoffMs(4), 60000);
  assert.equal(monitor.computeBackoffMs(5), 60000);
});

test('TunnelManager: enable quick tunnel, manual regenerateTunnel, and disable', async () => {
  const cf = new CloudflareManager({
    proxyPort: 8932,
    spawnFn: makeStubSpawn(['https://one.trycloudflare.com', 'https://two.trycloudflare.com']),
    startupTimeoutMs: 2000,
  });
  const tm = new TunnelManager({
    tailscale: /** @type {any} */ ({
      getStatus: async () => ({ active: false }),
      disable: async () => {},
    }),
    cloudflare: cf,
    healthIntervalMs: 0,
  });

  /** @type {Array<{ oldUrl: string | null, newUrl: string | null, manual: boolean }>} */
  const events = [];
  tm.on('recovery', (ev) => events.push(ev));

  const s1 = await tm.enable('cloudflare-quick');
  assert.equal(s1.active, true);
  assert.equal(s1.publicBaseUrl, 'https://one.trycloudflare.com');
  assert.equal(tm.getHealthStatus()?.state, 'STARTING');

  const s2 = await tm.regenerateTunnel();
  assert.equal(s2.active, true);
  assert.equal(s2.publicBaseUrl, 'https://two.trycloudflare.com');
  assert.equal(tm.getHealthStatus()?.state, 'HEALTHY');
  assert.equal(events.length, 1);
  assert.equal(events[0].manual, true);

  await tm.disable();
  assert.equal(tm.getHealthStatus(), null);
});

test('parseConfig: supports --tunnel-health-interval and --no-tunnel-health-check', () => {
  const tmpDir = path.join(os.tmpdir(), `lmcp-cfg-test-${Date.now()}`);
  const cfg1 = parseConfig(['--data-dir', tmpDir, '--tunnel-health-interval', '45'], {});
  assert.equal(cfg1.tunnelHealthIntervalMs, 45_000);

  const cfg2 = parseConfig(['--data-dir', tmpDir, '--no-tunnel-health-check'], {});
  assert.equal(cfg2.tunnelHealthIntervalMs, 0);

  const cfg3 = parseConfig(['tunnel', 'setup', '--data-dir', tmpDir], {});
  assert.equal(cfg3.command, 'tunnel');
  assert.equal(cfg3.tunnelSubcommand, 'setup');
});

test('runTunnelSetup: saves cloudflare-named config with 0600 permissions and redacts token', async (t) => {
  const tmpDir = await createTempDir('lmcp-tunnel-setup-', t);
  try {
    const cfg = parseConfig(['--data-dir', tmpDir], {});
    const keyring = new KeyringStore(cfg.keysFile);
    await keyring.ensure();

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let outText = '';
    stdout.on('data', (d) => {
      outText += String(d);
    });

    const token = 'eyJhIjoiMTIzNDU2Nzg5MCIsInQiOiJhYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5eiJ9';
    const promise = runTunnelSetup({
      config: cfg,
      stdin,
      stdout,
      checkPortFn: async () => false,
    });

    stdin.write(`${token}\n`);
    setTimeout(() => {
      stdin.write('mcp.example.com\n');
    }, 25);

    const res = await promise;
    assert.equal(res.configured, true);
    assert.equal(res.hostname, 'mcp.example.com');
    assert.equal(outText.includes(token), false, 'Raw tunnel token must never be printed');

    const store = new SettingsStore(cfg.configFile);
    await store.load();
    const saved = store.get();
    assert.equal(saved.tunnelProvider, 'cloudflare-named');
    assert.equal(saved.cloudflareHostname, 'mcp.example.com');
    assert.equal(saved.tunnelSecrets.cloudflareToken, token);

    if (process.platform !== 'win32') {
      const keysStat = await stat(cfg.keysFile);
      assert.equal(keysStat.mode & 0o777, 0o600);
      const cfgStat = await stat(cfg.configFile);
      assert.equal(cfgStat.mode & 0o777, 0o600);
    }
    await keyring.flush();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('TunnelHealthMonitor: handles missing probeUrl when not STARTING, triggers recovery, and handles onRecover failure', async () => {
  /** @type {any} */
  let failedEvent = null;
  const monitor = new TunnelHealthMonitor({
    intervalMs: 60_000,
    maxConsecutiveFailures: 1,
    backoffScheduleMs: [0],
    jitterRatio: 0,
    getProbeUrl: () => null,
    onRecover: async () => {
      throw new Error('recover failed');
    },
    onFailed: (ev) => {
      failedEvent = ev;
    },
  });

  monitor.start();
  monitor.resetHealthy();
  const status = await monitor.checkOnce();
  assert.equal(status.state, 'FAILED');
  assert.ok(failedEvent && failedEvent.error.includes('recover failed'));

  monitor.stop();
  const afterStop = await monitor.checkOnce();
  assert.equal(afterStop.state, 'FAILED');
});

test('TunnelHealthMonitor: computeBackoffMs applies jitterRatio and stop() cancels pending backoff timer', async () => {
  const monitor = new TunnelHealthMonitor({
    intervalMs: 20,
    maxConsecutiveFailures: 1,
    backoffScheduleMs: [5_000],
    jitterRatio: 0.2,
    getProbeUrl: () => null,
    onRecover: async () => 'https://new.example.com',
  });

  const jittered = monitor.computeBackoffMs(0);
  assert.ok(jittered >= 4_000 && jittered <= 6_000);

  monitor.start();
  monitor.resetHealthy();
  const recoverPromise = monitor.checkOnce();
  await new Promise((r) => setTimeout(r, 15));
  monitor.stop();
  await recoverPromise;
  assert.equal(monitor.getStatus().state, 'RECOVERING');
});

test('TunnelHealthMonitor: stop() during in-flight onRecover suppresses spurious FAILED / onFailed on rejection', async () => {
  let failedCalls = 0;
  /** @type {(err: Error) => void} */
  let rejectRecover = () => {};
  const monitor = new TunnelHealthMonitor({
    intervalMs: 60_000,
    maxConsecutiveFailures: 1,
    backoffScheduleMs: [0],
    jitterRatio: 0,
    getProbeUrl: () => null,
    onRecover: () =>
      new Promise((_, reject) => {
        rejectRecover = reject;
      }),
    onFailed: () => {
      failedCalls += 1;
    },
  });

  monitor.start();
  monitor.resetHealthy();
  const recoverPromise = monitor.checkOnce();
  await new Promise((r) => setTimeout(r, 10));
  monitor.stop();
  rejectRecover(new Error('disabled mid-recovery'));
  await recoverPromise;
  assert.equal(failedCalls, 0);
  assert.notEqual(monitor.getStatus().state, 'FAILED');
});
