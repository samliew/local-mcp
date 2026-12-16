// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clearLastBuildError,
  consumeLastBuildError,
  LAST_BUILD_ERROR_FILENAME,
  restoreTunnelWithRenewal,
  runBoundedStep,
  writeLastBuildError,
} from '../../src/shared/self-repair.js';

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

  it('writeLastBuildError / consumeLastBuildError / clearLastBuildError manage build warning markers', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-self-repair-'));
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
});
