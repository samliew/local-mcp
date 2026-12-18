// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TunnelManager } from '../../src/shared/tunnel-manager.js';

describe('tunnel-manager.js coverage2', () => {
  it('covers updateHealthConfig, enable("none"), enable("cloudflare-named") success & error, and onRecover', async () => {
    let failNamed = false;
    let regen = 0;
    const mgr = new TunnelManager({
      tailscale: /** @type {any} */ ({ disable: async () => {} }),
      cloudflare: /** @type {any} */ ({
        stop: async () => {},
        getStatus: () => ({ active: false, publicUrl: null }),
        startQuickTunnel: async () => {
          regen += 1;
          return { active: true, publicUrl: `https://q${regen}.trycloudflare.com` };
        },
        startNamedTunnel: async () => {
          if (failNamed) throw new Error('named failed');
          return { active: true, publicUrl: 'https://named.example.com' };
        },
      }),
      healthIntervalMs: 60_000,
      maxConsecutiveFailures: 1,
      fetchFn: async () => {
        throw new Error('probe fail');
      },
    });

    const sNone = await mgr.enable('none');
    assert.equal(sNone.provider, 'none');

    const sNamed = await mgr.enable('cloudflare-named', {
      cloudflareToken: 't',
      cloudflareHostname: 'named.example.com',
    });
    assert.equal(sNamed.provider, 'cloudflare-named');

    failNamed = true;
    await assert.rejects(() => mgr.enable('cloudflare-named', { cloudflareToken: 'bad' }), /named failed/);

    await mgr.enable('cloudflare-quick');
    mgr.updateHealthConfig({ healthIntervalMs: 15_000, maxConsecutiveFailures: 1 });
    assert.equal(mgr.healthIntervalMs, 15_000);

    await mgr._healthMonitor?.checkOnce();
    assert.ok(regen >= 1);
    await mgr.disable();
  });
});
