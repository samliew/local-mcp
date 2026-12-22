// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditStore, buildFtsMatchQuery, inferService } from '../../src/shared/audit-store.js';
import {
  clearLastBuildError,
  consumeLastBuildError,
  LAST_BUILD_ERROR_FILENAME,
  restoreTunnelWithRenewal,
  runBoundedStep,
  writeLastBuildError,
} from '../../src/shared/self-repair.js';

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

  it('covers writeLastBuildError, clearLastBuildError, and consumeLastBuildError', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-sr-'));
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
});
