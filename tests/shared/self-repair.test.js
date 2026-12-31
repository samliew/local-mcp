// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  LAST_BUILD_ERROR_FILENAME,
  buildServiceSelfRepairResult,
  clearLastBuildError,
  consumeLastBuildError,
  findNextAvailablePort,
  inspectPortListeners,
  resolvePortConflict,
  restoreTunnelWithRenewal,
  runBoundedStep,
  writeLastBuildError,
} from '../../src/shared/self-repair.js';
import { AuditStore, buildFtsMatchQuery, inferService } from '../../src/shared/audit-store.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('self-repair helpers', () => {
  it('runBoundedStep() succeeds on first try without diagnostic', async () => {
    let repairCalls = 0;
    const res = await runBoundedStep({
      component: 'service:folder',
      startFn: async () => 'ok',
      repairFn: async () => {
        repairCalls += 1;
      },
      maxRetries: 1,
      retryDelayMs: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(res.repaired, false);
    assert.equal(res.value, 'ok');
    assert.equal(res.diagnostic, null);
    assert.equal(repairCalls, 0);
  });

  it('runBoundedStep() recovers on second try after repairFn and returns repaired diagnostic', async () => {
    let attempts = 0;
    let repairCalls = 0;
    const res = await runBoundedStep({
      component: 'service:desktop',
      startFn: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('EADDRINUSE :4430');
        return 'started';
      },
      repairFn: async () => {
        repairCalls += 1;
        return 'Freed port 4430 and retried.';
      },
      maxRetries: 1,
      retryDelayMs: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(res.repaired, true);
    assert.equal(res.value, 'started');
    assert.equal(attempts, 2);
    assert.equal(repairCalls, 1);
    assert.equal(res.diagnostic?.severity, 'repaired');
    assert.equal(res.diagnostic?.component, 'service:desktop');
    assert.match(res.diagnostic?.repairAction ?? '', /Freed port 4430/);
  });

  it('runBoundedStep() returns degraded diagnostic without throwing when all attempts fail', async () => {
    let attempts = 0;
    const res = await runBoundedStep({
      component: 'service:download',
      startFn: async () => {
        attempts += 1;
        throw new Error('binary missing');
      },
      repairFn: async () => 'Stopped stale sidecar.',
      maxRetries: 1,
      retryDelayMs: 0,
    });
    assert.equal(res.ok, false);
    assert.equal(res.repaired, false);
    assert.equal(attempts, 2);
    assert.equal(res.diagnostic?.severity, 'degraded');
    assert.match(res.diagnostic?.message ?? '', /binary missing/);
    assert.equal(res.error?.message, 'binary missing');
  });

  it('restoreTunnelWithRenewal() clears stale Tailscale Funnel mount and retries once', async () => {
    let enableCalls = 0;
    let disableCalls = 0;
    const mockTailscaleUrl = 'https://host.example.test';
    const fakeTunnelManager = /** @type {any} */ ({
      provider: 'tailscale',
      enable: async () => {
        enableCalls += 1;
        if (enableCalls === 1) throw new Error('mount conflict on :443');
        return {
          provider: 'tailscale',
          active: true,
          publicBaseUrl: mockTailscaleUrl,
          lastError: null,
          details: {},
        };
      },
      getStatus: () => ({
        provider: 'tailscale',
        active: true,
        publicBaseUrl: mockTailscaleUrl,
        lastError: null,
        details: {},
      }),
    });
    const fakeTailscale = /** @type {any} */ ({
      disable: async () => {
        disableCalls += 1;
      },
    });
    const fakeCloudflare = /** @type {any} */ ({
      stop: async () => {},
    });

    const res = await restoreTunnelWithRenewal({
      provider: 'tailscale',
      tunnelManager: fakeTunnelManager,
      tailscale: fakeTailscale,
      cloudflare: fakeCloudflare,
      retryDelayMs: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(res.repaired, true);
    assert.equal(enableCalls, 2);
    assert.equal(disableCalls, 1);
    assert.equal(res.diagnostic?.severity, 'repaired');
    assert.equal(res.diagnostic?.component, 'tunnel:tailscale');
  });

  it('restoreTunnelWithRenewal() stops stale cloudflared process and regenerates Quick Tunnel', async () => {
    let enableCalls = 0;
    let stopCalls = 0;
    let regenCalls = 0;
    const mockQuickUrl = 'https://quick-tunnel.example.test';
    const fakeTunnelManager = /** @type {any} */ ({
      provider: 'cloudflare-quick',
      enable: async () => {
        enableCalls += 1;
        throw new Error('cloudflared hung');
      },
      regenerateTunnel: async () => {
        regenCalls += 1;
        return {
          provider: 'cloudflare-quick',
          active: true,
          publicBaseUrl: mockQuickUrl,
          lastError: null,
          details: {},
        };
      },
      getStatus: () => ({
        provider: 'cloudflare-quick',
        active: regenCalls > 0,
        publicBaseUrl: regenCalls > 0 ? mockQuickUrl : null,
        lastError: null,
        details: {},
      }),
    });
    const fakeTailscale = /** @type {any} */ ({ disable: async () => {} });
    const fakeCloudflare = /** @type {any} */ ({
      stop: async () => {
        stopCalls += 1;
      },
    });

    const res = await restoreTunnelWithRenewal({
      provider: 'cloudflare-quick',
      tunnelManager: fakeTunnelManager,
      tailscale: fakeTailscale,
      cloudflare: fakeCloudflare,
      retryDelayMs: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(res.repaired, true);
    assert.equal(enableCalls, 1);
    assert.equal(stopCalls, 1);
    assert.equal(regenCalls, 1);
    assert.equal(res.diagnostic?.severity, 'repaired');
    assert.equal(res.snapshot?.publicBaseUrl, mockQuickUrl);
  });

  it('restoreTunnelWithRenewal() returns degraded diagnostic when renewal also fails', async () => {
    const fakeTunnelManager = /** @type {any} */ ({
      provider: 'none',
      enable: async () => {
        throw new Error('network unreachable');
      },
      getStatus: () => ({
        provider: 'none',
        active: false,
        publicBaseUrl: null,
        lastError: 'network unreachable',
        details: {},
      }),
    });
    const fakeTailscale = /** @type {any} */ ({ disable: async () => {} });
    const fakeCloudflare = /** @type {any} */ ({ stop: async () => {} });

    const res = await restoreTunnelWithRenewal({
      provider: 'cloudflare-quick',
      tunnelManager: fakeTunnelManager,
      tailscale: fakeTailscale,
      cloudflare: fakeCloudflare,
      retryDelayMs: 0,
    });
    assert.equal(res.ok, false);
    assert.equal(res.repaired, false);
    assert.equal(res.diagnostic?.severity, 'degraded');
    assert.match(res.diagnostic?.message ?? '', /network unreachable/);
  });

  it('writeLastBuildError / consumeLastBuildError / clearLastBuildError manage build warning markers', async (t) => {
    const tmpDir = await createTempDir('lmcp-self-repair-', t);
    try {
      await writeLastBuildError(tmpDir, { exitCode: 2, message: 'sass compile error' });
      const markerPath = path.join(tmpDir, LAST_BUILD_ERROR_FILENAME);
      assert.equal(existsSync(markerPath), true);

      const diag = await consumeLastBuildError(tmpDir);
      assert.ok(diag);
      assert.equal(diag.severity, 'warning');
      assert.equal(diag.component, 'build');
      assert.match(diag.message, /exit code 2/);
      assert.match(diag.message, /sass compile error/);
      assert.equal(existsSync(markerPath), false);

      await writeLastBuildError(tmpDir, { exitCode: 1, message: 'err' });
      await clearLastBuildError(tmpDir);
      assert.equal(existsSync(markerPath), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('inspectPortListeners() batches win32 CIM JSON, excludes PIDs, and classifies orphans', async () => {
    /** @type {Array<[string, string[]]>} */
    const calls = [];
    const res = await inspectPortListeners(4430, {
      platform: 'win32',
      excludePids: [2222],
      findListeningPidsFn: async () => [process.pid, 2222, 3333, 3333, 4444, -1],
      exec: async (file, args) => {
        calls.push([file, args]);
        const cmd = args.join(' ');
        assert.match(cmd, /ProcessId = 3333 OR ProcessId = 4444/);
        return JSON.stringify([
          { ProcessId: 3333, Name: 'node.exe', CommandLine: 'node C:\\app\\meshcentral\\index.js' },
          { ProcessId: 4444, Name: 'other.exe', CommandLine: 'other.exe --serve' },
        ]);
      },
      matchOrphanFn: ({ name, commandLine }) =>
        name.toLowerCase().includes('node') && commandLine.toLowerCase().includes('meshcentral'),
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'powershell.exe');
    assert.deepEqual(res, [
      {
        pid: 3333,
        name: 'node.exe',
        commandLine: 'node C:\\app\\meshcentral\\index.js',
        isOrphanedSidecar: true,
      },
      {
        pid: 4444,
        name: 'other.exe',
        commandLine: 'other.exe --serve',
        isOrphanedSidecar: false,
      },
    ]);
  });

  it('inspectPortListeners() falls back to tasklist for missing PIDs and handles CIM/discovery failures', async () => {
    /** @type {string[]} */
    const tasklistPids = [];
    const res = await inspectPortListeners(4430, {
      platform: 'win32',
      findListeningPidsFn: async () => [5555, 6666, 7777],
      exec: async (file, args) => {
        if (file === 'powershell.exe') {
          return JSON.stringify([{ ProcessId: 5555, Name: 'node.exe', CommandLine: 'node server.js' }]);
        }
        if (file === 'tasklist') {
          tasklistPids.push(args[1]);
          if (args[1] === 'PID eq 6666') return '"nginx.exe","6666","Console","1","12,000 K"\r\n';
          throw new Error('tasklist failed');
        }
        return '';
      },
    });
    assert.deepEqual(tasklistPids, ['PID eq 6666', 'PID eq 7777']);
    assert.deepEqual(res, [
      { pid: 5555, name: 'node.exe', commandLine: 'node server.js', isOrphanedSidecar: false },
      { pid: 6666, name: 'nginx.exe', commandLine: '', isOrphanedSidecar: false },
      { pid: 7777, name: '', commandLine: '', isOrphanedSidecar: false },
    ]);

    const singleFallback = await inspectPortListeners(4430, {
      platform: 'win32',
      findListeningPidsFn: async () => [8888],
      exec: async (file) => {
        if (file === 'powershell.exe') return JSON.stringify({ name: 'single.exe', commandLine: 'single --run' });
        return '';
      },
    });
    assert.deepEqual(singleFallback, [
      { pid: 8888, name: 'single.exe', commandLine: 'single --run', isOrphanedSidecar: false },
    ]);

    const empty = await inspectPortListeners(4430, {
      platform: 'win32',
      findListeningPidsFn: async () => {
        throw new Error('netstat failed');
      },
    });
    assert.deepEqual(empty, []);

    const psFailFallback = await inspectPortListeners(4430, {
      platform: 'win32',
      findListeningPidsFn: async () => [9001],
      exec: async (file) => {
        if (file === 'powershell.exe') throw new Error('ps unavailable');
        return 'INFO: No tasks are running which match the specified criteria.\r\n';
      },
    });
    assert.deepEqual(psFailFallback, [{ pid: 9001, name: '', commandLine: '', isOrphanedSidecar: false }]);
  });

  it('inspectPortListeners() parses POSIX ps output and handles invalid ports/errors', async () => {
    assert.deepEqual(await inspectPortListeners(0), []);
    assert.deepEqual(await inspectPortListeners(70000), []);
    assert.deepEqual(
      await inspectPortListeners(8931, {
        platform: 'linux',
        findListeningPidsFn: async () => [],
      }),
      []
    );

    const res = await inspectPortListeners(8931, {
      platform: 'linux',
      findListeningPidsFn: async () => [7777, 7778, 7779],
      exec: async (file, args) => {
        assert.equal(file, 'ps');
        if (args[1] === '7777') {
          assert.deepEqual(args, ['-p', '7777', '-o', 'comm=,args=']);
          return 'node node /opt/playwright-mcp/cli.js --port 8931\n';
        }
        if (args[1] === '7778') return '\n';
        throw new Error('ps failed');
      },
      matchOrphanFn: ({ name, commandLine }) =>
        name.toLowerCase().includes('node') && commandLine.toLowerCase().includes('playwright'),
    });
    assert.deepEqual(res, [
      {
        pid: 7777,
        name: 'node',
        commandLine: 'node /opt/playwright-mcp/cli.js --port 8931',
        isOrphanedSidecar: true,
      },
      { pid: 7778, name: '', commandLine: '', isOrphanedSidecar: false },
      { pid: 7779, name: '', commandLine: '', isOrphanedSidecar: false },
    ]);
  });

  it('findNextAvailablePort() skips IPv4/IPv6-only occupied ports, ignores EAFNOSUPPORT, and probes live sockets', async () => {
    assert.equal(await findNextAvailablePort(Number.NaN), null);

    const busy = new Set([4431, 4432]);
    const next = await findNextAvailablePort(4430, {
      isPortOpenFn: async (p) => busy.has(p),
      maxOffset: 5,
    });
    assert.equal(next, 4433);

    // IPv6 ::1-only listener blocks 4431; EAFNOSUPPORT on 4432 is ignored so 4432 is free
    const ipv6Only = await findNextAvailablePort(4430, {
      isPortOpenFn: async (p, h) => {
        if (p === 4431 && h === '::1') return true;
        if (p === 4432 && h === '::1') {
          const err = /** @type {NodeJS.ErrnoException} */ (new Error('af unsupported'));
          err.code = 'EAFNOSUPPORT';
          throw err;
        }
        return false;
      },
      maxOffset: 5,
    });
    assert.equal(ipv6Only, 4432);

    // Custom non-loopback host probes only that host
    /** @type {Array<string | undefined>} */
    const seenHosts = [];
    const customHostNext = await findNextAvailablePort(5000, {
      host: '10.0.0.10',
      isPortOpenFn: async (_p, h) => {
        seenHosts.push(h);
        return false;
      },
      maxOffset: 2,
    });
    assert.equal(customHostNext, 5001);
    assert.deepEqual(seenHosts, ['10.0.0.10']);

    const none = await findNextAvailablePort(4430, {
      isPortOpenFn: async () => true,
      maxOffset: 3,
    });
    assert.equal(none, null);

    assert.equal(await findNextAvailablePort(65535, { isPortOpenFn: async () => false }), null);
    assert.equal(await findNextAvailablePort(80, { isPortOpenFn: async () => false, maxOffset: 10 }), null);

    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const liveNext = await findNextAvailablePort(addr.port - 1, { maxOffset: 10, host: '127.0.0.1' });
      assert.ok(liveNext !== null && liveNext !== addr.port && liveNext > addr.port - 1);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });

  it('resolvePortConflict() handles switchPort success, no free port, and callback failure', async () => {
    let switched = 0;
    const okRes = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      switchPort: true,
      findNextPortFn: async () => 4431,
      onSwitchPort: async (p) => {
        switched = p;
      },
    });
    assert.equal(okRes.resolved, true);
    assert.equal(okRes.switchedPort, 4431);
    assert.equal(switched, 4431);
    assert.equal(okRes.check.status, 'fixed');

    const noneRes = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      switchPort: true,
      findNextPortFn: async () => null,
    });
    assert.equal(noneRes.resolved, false);
    assert.equal(noneRes.check.status, 'failed');

    const failRes = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      switchPort: true,
      findNextPortFn: async () => 4432,
      onSwitchPort: async () => {
        throw new Error('disk read-only');
      },
    });
    assert.equal(failRes.resolved, false);
    assert.equal(failRes.check.status, 'failed');
    assert.match(failRes.check.detail, /disk read-only/);
  });

  it('resolvePortConflict() returns ok when no listeners exist and auto-kills orphaned sidecars', async () => {
    const clean = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      inspectListenersFn: async () => [],
    });
    assert.equal(clean.resolved, true);
    assert.equal(clean.check.status, 'ok');

    /** @type {number[]} */
    const killed = [];
    const fixed = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      inspectListenersFn: async () => [
        { pid: 1001, name: 'node.exe', commandLine: 'node playwright-mcp', isOrphanedSidecar: true },
      ],
      killTreeFn: async (pid) => {
        killed.push(pid);
      },
      waitPortFreeFn: async () => true,
    });
    assert.deepEqual(killed, [1001]);
    assert.equal(fixed.resolved, true);
    assert.equal(fixed.check.status, 'fixed');

    const stuck = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      inspectListenersFn: async () => [
        { pid: 1002, name: 'node.exe', commandLine: 'node playwright-mcp', isOrphanedSidecar: true },
      ],
      killTreeFn: async () => {},
      waitPortFreeFn: async () => false,
    });
    assert.equal(stuck.resolved, false);
    assert.equal(stuck.check.status, 'failed');
  });

  it('resolvePortConflict() requires confirmation for unrelated/mixed listeners and supports forceKillPortConflict', async () => {
    let killed = 0;
    const actionReq = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      inspectListenersFn: async () => [
        { pid: 2001, name: 'node.exe', commandLine: 'node meshcentral', isOrphanedSidecar: true },
        { pid: 2002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
      ],
      killTreeFn: async () => {
        killed += 1;
      },
      forceKillPortFn: async () => {
        killed += 1;
      },
      findNextPortFn: async () => 4435,
    });
    assert.equal(killed, 0);
    assert.equal(actionReq.resolved, false);
    assert.equal(actionReq.check.status, 'action_required');
    assert.equal(actionReq.portConflict?.suggestedPort, 4435);
    assert.equal(actionReq.portConflict?.listeners.length, 2);

    /** @type {number[]} */
    const forceKilledPorts = [];
    const forcedOk = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      forceKillPortConflict: true,
      inspectListenersFn: async () => [
        { pid: 2002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
      ],
      forceKillPortFn: async (p) => {
        forceKilledPorts.push(p);
      },
      waitPortFreeFn: async () => true,
    });
    assert.deepEqual(forceKilledPorts, [4430]);
    assert.equal(forcedOk.resolved, true);
    assert.equal(forcedOk.check.status, 'fixed');

    const forcedFail = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      forceKillPortConflict: true,
      inspectListenersFn: async () => [
        { pid: 2002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
      ],
      forceKillPortFn: async () => {},
      waitPortFreeFn: async () => false,
    });
    assert.equal(forcedFail.resolved, false);
    assert.equal(forcedFail.check.status, 'failed');

    const noSuggestedPort = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      inspectListenersFn: async () => [
        { pid: 2002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
      ],
      findNextPortFn: async () => null,
    });
    assert.equal(noSuggestedPort.resolved, false);
    assert.equal(noSuggestedPort.check.status, 'action_required');
    assert.match(noSuggestedPort.check.detail, /stop the process manually/);
  });

  it('resolvePortConflict() aborts kill on TOCTOU PID reuse, new listeners, or expectedListeners mismatch', async () => {
    let killed = 0;

    // 1. Orphan PID identity changes between initial inspect and re-check
    let calls1 = 0;
    const reusedOrphan = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      inspectListenersFn: async () => {
        calls1 += 1;
        return calls1 === 1
          ? [{ pid: 1001, name: 'node.exe', commandLine: 'node playwright-mcp', isOrphanedSidecar: true }]
          : [{ pid: 1001, name: 'postgres.exe', commandLine: 'postgres -D /data', isOrphanedSidecar: false }];
      },
      killTreeFn: async () => {
        killed += 1;
      },
    });
    assert.equal(killed, 0);
    assert.equal(reusedOrphan.resolved, false);
    assert.equal(reusedOrphan.check.status, 'failed');
    assert.match(reusedOrphan.check.detail, /process identity changed/);

    // 2. New listener appears between initial inspect and orphan re-check
    let calls2 = 0;
    const newListener = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      inspectListenersFn: async () => {
        calls2 += 1;
        return calls2 === 1
          ? [{ pid: 1001, name: 'node.exe', commandLine: 'node playwright-mcp', isOrphanedSidecar: true }]
          : [
              { pid: 1001, name: 'node.exe', commandLine: 'node playwright-mcp', isOrphanedSidecar: true },
              { pid: 9999, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
            ];
      },
      killTreeFn: async () => {
        killed += 1;
      },
    });
    assert.equal(killed, 0);
    assert.equal(newListener.resolved, false);
    assert.equal(newListener.check.status, 'failed');
    assert.match(newListener.check.detail, /new listener PID 9999/);

    // 3. Orphan exits naturally before re-check
    let calls3 = 0;
    const vanishedOrphan = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      inspectListenersFn: async () => {
        calls3 += 1;
        return calls3 === 1
          ? [{ pid: 1001, name: 'node.exe', commandLine: 'node playwright-mcp', isOrphanedSidecar: true }]
          : [];
      },
      killTreeFn: async () => {
        killed += 1;
      },
    });
    assert.equal(killed, 0);
    assert.equal(vanishedOrphan.resolved, true);
    assert.equal(vanishedOrphan.check.status, 'ok');

    // 4. Orphan reclassification flips to false on re-check
    let calls4 = 0;
    const flippedOrphan = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      inspectListenersFn: async () => {
        calls4 += 1;
        return [
          {
            pid: 1001,
            name: 'node.exe',
            commandLine: 'node playwright-mcp',
            isOrphanedSidecar: calls4 === 1,
          },
        ];
      },
      killTreeFn: async () => {
        killed += 1;
      },
    });
    assert.equal(killed, 0);
    assert.equal(flippedOrphan.resolved, false);
    assert.match(flippedOrphan.check.detail, /no longer classified as an orphaned sidecar/);

    // 5. forceKillPortConflict aborts when expectedListeners does not match live process
    const expectedMismatch = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      forceKillPortConflict: true,
      expectedListeners: [{ pid: 2002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false }],
      inspectListenersFn: async () => [
        { pid: 2002, name: 'svchost.exe', commandLine: 'svchost -k netsvcs', isOrphanedSidecar: false },
      ],
      forceKillPortFn: async () => {
        killed += 1;
      },
    });
    assert.equal(killed, 0);
    assert.equal(expectedMismatch.resolved, false);
    assert.equal(expectedMismatch.check.status, 'failed');
    assert.match(expectedMismatch.check.detail, /identity changed/);

    // 6. forceKillPortConflict aborts when listener changes between inspect and re-check
    let calls6 = 0;
    const forceRecheckMismatch = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      forceKillPortConflict: true,
      inspectListenersFn: async () => {
        calls6 += 1;
        return calls6 === 1
          ? [{ pid: 2002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false }]
          : [{ pid: 2002, name: 'nginx.exe', commandLine: 'nginx', isOrphanedSidecar: false }];
      },
      forceKillPortFn: async () => {
        killed += 1;
      },
    });
    assert.equal(killed, 0);
    assert.equal(forceRecheckMismatch.resolved, false);
    assert.equal(forceRecheckMismatch.check.status, 'failed');
    assert.match(forceRecheckMismatch.check.detail, /Aborted force-kill/);

    // 7. forceKillPortConflict returns ok if listener exited before re-check
    let calls7 = 0;
    const forceVanished = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      forceKillPortConflict: true,
      inspectListenersFn: async () => {
        calls7 += 1;
        return calls7 === 1
          ? [{ pid: 2002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false }]
          : [];
      },
      forceKillPortFn: async () => {
        killed += 1;
      },
    });
    assert.equal(killed, 0);
    assert.equal(forceVanished.resolved, true);
    assert.equal(forceVanished.check.status, 'ok');
  });

  it('resolvePortConflict() uses default name-verified kill and detects ::1-only listeners in waitPortFree', async () => {
    /** @type {Array<[string, string[]]>} */
    const execCalls = [];
    const fixedByDefault = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      platform: 'win32',
      excludePids: [99999],
      findListeningPidsFn: async () => [],
      isPortOpenFn: async () => false,
      inspectListenersFn: async () => [
        { pid: 3001, name: 'node.exe', commandLine: 'node meshcentral.js', isOrphanedSidecar: true },
      ],
      exec: async (file, args) => {
        execCalls.push([file, args]);
        if (file === 'tasklist') return '"node.exe","3001","Console","1","20,000 K"\r\n';
        return '';
      },
    });
    assert.equal(fixedByDefault.resolved, true);
    assert.equal(fixedByDefault.check.status, 'fixed');
    assert.ok(execCalls.some(([f]) => f === 'tasklist'));
    assert.ok(execCalls.some(([f, a]) => f === 'taskkill' && a.includes('3001')));

    // Default waitPortFree detects ::1-only listener via isPortOpenFn and PID listener via findListeningPidsFn
    let pidChecks = 0;
    const pidWait = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      platform: 'win32',
      forceKillPortConflict: true,
      inspectListenersFn: async () => [
        { pid: 4001, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
      ],
      exec: async (file) => (file === 'tasklist' ? '"caddy.exe","4001","Console","1","10,000 K"\r\n' : ''),
      findListeningPidsFn: async () => {
        pidChecks += 1;
        return pidChecks === 1 ? [4001] : [];
      },
      isPortOpenFn: async (_p, h) => h === '::1' && pidChecks === 1,
    });
    assert.equal(pidWait.resolved, true);
    assert.equal(pidWait.check.status, 'fixed');
    assert.ok(pidChecks >= 2);

    // Default kill path for empty process name + findListeningPidsFn throwing in waitPortFree
    const emptyNameKill = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      platform: 'win32',
      inspectListenersFn: async () => [{ pid: 5001, name: '', commandLine: '', isOrphanedSidecar: true }],
      exec: async () => '',
      findListeningPidsFn: async () => {
        throw new Error('netstat unavailable');
      },
      isPortOpenFn: async () => false,
    });
    assert.equal(emptyNameKill.resolved, true);
    assert.equal(emptyNameKill.check.status, 'fixed');

    await assert.rejects(
      () =>
        findNextAvailablePort(4430, {
          isPortOpenFn: async () => {
            throw new Error('unexpected probe failure');
          },
          maxOffset: 1,
        }),
      /unexpected probe failure/
    );
  });

  it('resolvePortConflict() returns action_required with manualCommand on EPERM/Access is denied and notes empty win32 CommandLine', async () => {
    const epermOrphan = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      platform: 'win32',
      inspectListenersFn: async () => [{ pid: 6001, name: 'node.exe', commandLine: '', isOrphanedSidecar: true }],
      killTreeFn: async () => {
        const err = Object.assign(new Error('Access is denied.'), { code: 'EPERM' });
        throw err;
      },
    });
    assert.equal(epermOrphan.resolved, false);
    assert.equal(epermOrphan.check.status, 'action_required');
    assert.equal(epermOrphan.manualCommand, 'taskkill /PID 6001 /T /F');
    assert.ok(Array.isArray(epermOrphan.steps) && epermOrphan.steps.length > 0);
    assert.match(epermOrphan.check.detail, /Administrator privileges/);
    assert.match(epermOrphan.check.detail, /Command line unavailable/);

    const epermForcePosix = await resolvePortConflict({
      serviceId: 'browser',
      port: 8931,
      platform: 'linux',
      forceKillPortConflict: true,
      inspectListenersFn: async () => [
        { pid: 7001, name: 'nginx', commandLine: 'nginx: master', isOrphanedSidecar: false },
      ],
      forceKillPortFn: async () => {
        const err = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
        throw err;
      },
    });
    assert.equal(epermForcePosix.resolved, false);
    assert.equal(epermForcePosix.check.status, 'action_required');
    assert.equal(epermForcePosix.manualCommand, 'sudo kill -9 7001');
    assert.ok(Array.isArray(epermForcePosix.steps) && epermForcePosix.steps.length > 0);
    assert.match(epermForcePosix.check.detail, /Administrator privileges/);

    const hintOnConflict = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      platform: 'win32',
      inspectListenersFn: async () => [{ pid: 8001, name: 'svc.exe', commandLine: '', isOrphanedSidecar: false }],
      findNextPortFn: async () => 4431,
    });
    assert.equal(hintOnConflict.check.status, 'action_required');
    assert.match(hintOnConflict.check.detail, /Command line unavailable; may be an elevated or other-user process/);

    // Default kill path propagates Access is denied from forceKillPidWithStatus
    const deniedViaDefaultKill = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      platform: 'win32',
      inspectListenersFn: async () => [{ pid: 9001, name: 'node.exe', commandLine: '', isOrphanedSidecar: true }],
      exec: async (file) => {
        if (file === 'tasklist') return '"node.exe","9001","Console","1","20,000 K"\r\n';
        if (file === 'taskkill')
          throw new Error('ERROR: The process with PID 9001 could not be terminated. Reason: Access is denied.');
        return '';
      },
    });
    assert.equal(deniedViaDefaultKill.resolved, false);
    assert.equal(deniedViaDefaultKill.check.status, 'action_required');
    assert.equal(deniedViaDefaultKill.manualCommand, 'taskkill /PID 9001 /T /F');

    // Default force-kill path propagates Access is denied from forceKillPidWithStatus
    const forcedDenied = await resolvePortConflict({
      serviceId: 'desktop',
      port: 4430,
      platform: 'win32',
      forceKillPortConflict: true,
      inspectListenersFn: async () => [{ pid: 9002, name: 'caddy.exe', commandLine: '', isOrphanedSidecar: false }],
      exec: async (file) => {
        if (file === 'tasklist') return '"caddy.exe","9002","Console","1","20,000 K"\r\n';
        if (file === 'taskkill') throw new Error('Access is denied.');
        return '';
      },
    });
    assert.equal(forcedDenied.resolved, false);
    assert.equal(forcedDenied.check.status, 'action_required');
    assert.equal(forcedDenied.manualCommand, 'taskkill /PID 9002 /T /F');
  });

  it('covers tunnel none/cloudflare-named and bounded-step/build-error edge cases', async () => {
    const emptyDiag = await consumeLastBuildError(path.join(os.tmpdir(), `lmcp-nonexistent-${Date.now()}`));
    assert.equal(emptyDiag, null);

    let repairWarned = false;
    const step = await runBoundedStep({
      component: 'svc:test',
      startFn: async () => {
        throw new Error('boom');
      },
      repairFn: async () => {
        throw new Error('repair exploded');
      },
      log: () => {
        repairWarned = true;
      },
      maxRetries: 1,
      retryDelayMs: 0,
    });
    assert.equal(step.ok, false);
    assert.equal(repairWarned, true);

    const noRetry = await runBoundedStep({
      component: 'svc:noretry',
      startFn: async () => {
        throw new Error('fatal');
      },
      maxRetries: 0,
      retryDelayMs: 0,
    });
    assert.equal(noRetry.ok, false);
    assert.equal(noRetry.diagnostic?.repairAction, undefined);

    const fakeTunnelNone = /** @type {any} */ ({
      provider: 'none',
      getStatus: () => ({ provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} }),
    });
    const noneRes = await restoreTunnelWithRenewal({
      provider: 'none',
      tunnelManager: fakeTunnelNone,
      tailscale: /** @type {any} */ ({}),
      cloudflare: /** @type {any} */ ({}),
    });
    assert.equal(noneRes.ok, true);
    assert.equal(noneRes.repaired, false);

    const fakeTunnelNamed = /** @type {any} */ ({
      provider: 'cloudflare-named',
      enable: async () => ({
        provider: 'cloudflare-named',
        active: true,
        publicBaseUrl: 'https://named.example.test',
        lastError: null,
        details: {},
      }),
      getStatus: () => ({
        provider: 'cloudflare-named',
        active: true,
        publicBaseUrl: 'https://named.example.test',
        lastError: null,
        details: {},
      }),
    });
    const namedOk = await restoreTunnelWithRenewal({
      provider: 'cloudflare',
      tunnelManager: fakeTunnelNamed,
      tailscale: /** @type {any} */ ({ disable: async () => {} }),
      cloudflare: /** @type {any} */ ({ stop: async () => {} }),
      retryDelayMs: 0,
    });
    assert.equal(namedOk.ok, true);
    assert.equal(namedOk.repaired, false);
  });

  it('buildServiceSelfRepairResult() computes counts, ok flag, summaries, and optional metadata', () => {
    const allOk = buildServiceSelfRepairResult('folder', 'Local Folder', [
      { id: 'mounts', label: 'Mounts', status: 'ok', detail: 'OK' },
    ]);
    assert.equal(allOk.ok, true);
    assert.equal(allOk.fixedCount, 0);
    assert.equal(allOk.remainingCount, 0);
    assert.match(allOk.summary, /all 1 check passed/);

    const warnOnly = buildServiceSelfRepairResult('desktop', 'Local Desktop', [
      { id: 'enabled', label: 'Enabled', status: 'warn', detail: 'Disabled' },
    ]);
    assert.equal(warnOnly.ok, true);
    assert.match(warnOnly.summary, /warnings/);

    const fixedOnly = buildServiceSelfRepairResult('browser', 'Local Browser', [
      { id: 'port_conflict', label: 'Port 8931', status: 'fixed', detail: 'Cleared' },
    ]);
    assert.equal(fixedOnly.ok, true);
    assert.equal(fixedOnly.fixedCount, 1);
    assert.match(fixedOnly.summary, /repaired 1 issue/);

    const mixed = buildServiceSelfRepairResult(
      'desktop',
      'Local Desktop',
      [
        { id: 'config', label: 'Config', status: 'fixed', detail: 'Repaired' },
        { id: 'port_conflict', label: 'Port 4430', status: 'action_required', detail: 'In use' },
      ],
      {
        statusCode: 409,
        manualCommand: 'Stop-Process -Id 2002',
        steps: ['Run as admin'],
      }
    );
    assert.equal(mixed.ok, false);
    assert.equal(mixed.fixedCount, 1);
    assert.equal(mixed.remainingCount, 1);
    assert.equal(mixed.statusCode, 409);
    assert.equal(mixed.manualCommand, 'Stop-Process -Id 2002');
    assert.deepEqual(mixed.steps, ['Run as admin']);
    assert.match(mixed.summary, /fixed 1 issue, 1 remaining/);

    const custom = buildServiceSelfRepairResult(
      'db',
      'Local DB',
      [
        { id: 'c1', label: 'C1', status: 'fixed', detail: 'ok' },
        { id: 'c2', label: 'C2', status: 'fixed', detail: 'ok' },
      ],
      {
        summary: 'Custom DB summary',
        portConflict: { serviceId: 'db', port: 5432, listeners: [], suggestedPort: 5433 },
      }
    );
    assert.equal(custom.summary, 'Custom DB summary');
    assert.equal(custom.portConflict?.suggestedPort, 5433);

    const twoChecks = buildServiceSelfRepairResult('folder', 'Local Folder', [
      { id: 'c1', label: 'C1', status: 'ok', detail: 'ok' },
      { id: 'c2', label: 'C2', status: 'ok', detail: 'ok' },
    ]);
    assert.match(twoChecks.summary, /all 2 checks passed/);

    const twoFailed = buildServiceSelfRepairResult('folder', 'Local Folder', [
      { id: 'c1', label: 'C1', status: 'failed', detail: 'bad' },
      { id: 'c2', label: 'C2', status: 'action_required', detail: 'bad' },
    ]);
    assert.match(twoFailed.summary, /2 issues need attention/);
  });
});

// Merged from tests/shared/self-repair-and-audit-branches.test.js
{
  describe('Self-repair and AuditStore branch coverage', () => {
    it('covers runBoundedStep immediate success, retry recovery, repair failure warning, and exhaustion', async () => {
      const ok0 = await runBoundedStep({
        component: 'svc',
        startFn: async () => 'ready',
      });
      assert.equal(ok0.ok, true);
      assert.equal(ok0.repaired, false);
      assert.equal(ok0.diagnostic, null);

      let attempts = 0;
      const logs = [];
      const recovered = await runBoundedStep({
        component: 'svc',
        maxRetries: 2,
        retryDelayMs: 1,
        log: (l) => logs.push(l),
        startFn: async () => {
          attempts++;
          if (attempts === 1) throw 'string error';
          return 'fixed';
        },
        repairFn: async () => 'Cleared lockfile',
      });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.repaired, true);
      assert.equal(recovered.diagnostic?.repairAction, 'Cleared lockfile');
      assert.ok(logs.length >= 1);

      const failed0 = await runBoundedStep({
        component: 'svc',
        maxRetries: 0,
        retryDelayMs: 0,
        startFn: async () => {
          throw new Error('hard fail');
        },
      });
      assert.equal(failed0.ok, false);
      assert.equal(failed0.diagnostic?.repairAction, undefined);

      const failed2 = await runBoundedStep({
        component: 'svc',
        maxRetries: 2,
        retryDelayMs: 0,
        log: (l) => logs.push(l),
        startFn: async () => {
          throw new Error('still broken');
        },
        repairFn: async () => {
          throw new Error('repair crashed');
        },
      });
      assert.equal(failed2.ok, false);
      assert.ok(failed2.diagnostic?.repairAction?.includes('2 automatic repair retries'));
    });

    it('covers restoreTunnelWithRenewal across none, tailscale, cloudflare-quick, and cloudflare-named', async () => {
      const baseMgr = (/** @type {Record<string, any>} */ overrides = {}) =>
        /** @type {any} */ ({
          provider: 'none',
          getStatus: () => ({ provider: 'none', active: false }),
          enable: async () => ({ active: true }),
          regenerateTunnel: async () => ({ active: true }),
          ...overrides,
        });
      const fakeTs = /** @type {any} */ ({ disable: async () => {} });
      const fakeCf = /** @type {any} */ ({ stop: async () => {} });

      const rNone = await restoreTunnelWithRenewal({
        provider: 'none',
        tunnelManager: baseMgr(),
        tailscale: fakeTs,
        cloudflare: fakeCf,
      });
      assert.equal(rNone.ok, true);
      assert.equal(rNone.repaired, false);

      // Tailscale recovers on retry
      let tsCalls = 0;
      const rTsOk = await restoreTunnelWithRenewal({
        provider: 'tailscale',
        retryDelayMs: 0,
        tunnelManager: baseMgr({
          enable: async () => {
            tsCalls++;
            return tsCalls === 1 ? { active: false, lastError: 'stale mount' } : { active: true };
          },
        }),
        tailscale: fakeTs,
        cloudflare: fakeCf,
      });
      assert.equal(rTsOk.ok, true);
      assert.equal(rTsOk.repaired, true);

      // Tailscale stays inactive after retry
      const rTsFail = await restoreTunnelWithRenewal({
        provider: 'tailscale',
        retryDelayMs: 0,
        tunnelManager: baseMgr({ enable: async () => ({ active: false, lastError: 'down' }) }),
        tailscale: fakeTs,
        cloudflare: fakeCf,
      });
      assert.equal(rTsFail.ok, false);
      assert.equal(rTsFail.diagnostic?.severity, 'degraded');

      // Cloudflare alias -> cloudflare-quick recovers via regenerateTunnel
      const rCfQuick = await restoreTunnelWithRenewal({
        provider: 'cloudflare',
        retryDelayMs: 0,
        tunnelManager: baseMgr({
          provider: 'cloudflare-quick',
          enable: async () => {
            throw new Error('tunnel dead');
          },
          regenerateTunnel: async () => ({ active: true }),
        }),
        tailscale: fakeTs,
        cloudflare: fakeCf,
      });
      assert.equal(rCfQuick.ok, true);
      assert.equal(rCfQuick.repaired, true);

      // Cloudflare named fails both attempts
      const rCfNamed = await restoreTunnelWithRenewal({
        provider: 'cloudflare-named',
        retryDelayMs: 0,
        tunnelManager: baseMgr({
          provider: 'cloudflare-named',
          enable: async () => ({ active: false }),
        }),
        tailscale: fakeTs,
        cloudflare: fakeCf,
      });
      assert.equal(rCfNamed.ok, false);
    });

    it('covers writeLastBuildError, clearLastBuildError, and consumeLastBuildError', async (t) => {
      const tmpDir = await createTempDir('lmcp-sr-', t);
      try {
        assert.equal(await consumeLastBuildError(tmpDir), null);
        await writeLastBuildError(tmpDir, { exitCode: 2, message: 'sass error' });
        const diag = await consumeLastBuildError(tmpDir);
        assert.equal(diag?.severity, 'warning');
        assert.ok(diag?.message.includes('exit code 2'));
        assert.ok(diag?.message.includes('sass error'));
        assert.equal(await consumeLastBuildError(tmpDir), null);

        await writeLastBuildError(tmpDir, { message: 'temp' });
        await clearLastBuildError(tmpDir);
        assert.equal(await consumeLastBuildError(tmpDir), null);

        await writeFile(path.join(tmpDir, LAST_BUILD_ERROR_FILENAME), '{corrupt');
        assert.equal(await consumeLastBuildError(tmpDir), null);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('covers inferService, buildFtsMatchQuery, and AuditStore non-FTS fallback', () => {
      assert.equal(inferService('folder_read', ''), 'folder');
      assert.equal(inferService('terminal_exec', ''), 'terminal');
      assert.equal(inferService('clipboard_get', ''), 'desktop');
      assert.equal(inferService('screen_capture', ''), 'desktop');
      assert.equal(inferService('window_list', ''), 'desktop');
      assert.equal(inferService('remote_desktop_click', ''), 'desktop');
      assert.equal(inferService('download_add', ''), 'download');
      assert.equal(inferService('connection_list', ''), 'connector');
      assert.equal(inferService('db_query', ''), 'db');
      assert.equal(inferService('browser_click', ''), 'browser');
      assert.equal(inferService('', '/folder/mcp'), 'folder');
      assert.equal(inferService('', '/terminal/mcp'), 'terminal');
      assert.equal(inferService('', '/desktop/mcp'), 'desktop');
      assert.equal(inferService('', '/download/mcp'), 'download');
      assert.equal(inferService('', '/connector/mcp'), 'connector');
      assert.equal(inferService('', '/db/mcp'), 'db');
      assert.equal(inferService('', '/other'), 'gateway');

      assert.equal(buildFtsMatchQuery('a'), null);
      assert.equal(buildFtsMatchQuery('foo.js'), null);
      assert.equal(buildFtsMatchQuery('hello world'), '"hello"* AND "world"*');

      const store = new AuditStore(':memory:', { disableFts: true });
      try {
        store.insert(
          /** @type {any} */ ({
            timestamp: new Date().toISOString(),
            method: 'POST',
            path: '/db/mcp',
            status: 200,
            toolName: 'db_query',
            outcome: 'ok',
            durationMs: 12,
          })
        );
        const res = store.query({ q: 'db_query', service: 'db', limit: 10 });
        assert.equal(res.total, 1);
      } finally {
        store.close();
      }
    });

    it('resolvePortConflict() kills verified PIDs directly before falling back to forceKillPortFn', async () => {
      /** @type {number[]} */
      const treeKills = [];
      let portKills = 0;
      const directOk = await resolvePortConflict({
        serviceId: 'desktop',
        port: 4430,
        forceKillPortConflict: true,
        inspectListenersFn: async () => [
          { pid: 4001, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
        ],
        killTreeFn: async (pid) => {
          treeKills.push(pid);
        },
        forceKillPortFn: async () => {
          portKills += 1;
        },
        waitPortFreeFn: async () => true,
      });
      assert.equal(directOk.resolved, true);
      assert.deepEqual(treeKills, [4001]);
      assert.equal(portKills, 0);

      const deniedErr = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      const deniedRes = await resolvePortConflict({
        serviceId: 'desktop',
        port: 4430,
        forceKillPortConflict: true,
        inspectListenersFn: async () => [
          { pid: 4002, name: 'caddy.exe', commandLine: 'caddy run', isOrphanedSidecar: false },
        ],
        killTreeFn: async () => {
          throw deniedErr;
        },
        forceKillPortFn: async () => {
          portKills += 1;
        },
      });
      assert.equal(deniedRes.resolved, false);
      assert.equal(deniedRes.check.status, 'action_required');
      assert.equal(portKills, 0);
    });
  });
}
