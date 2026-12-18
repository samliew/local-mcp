// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { TunnelManager } from '../../src/shared/tunnel-manager.js';

test('TunnelManager handles none provider, regenerateQuickTunnel rejection, and disable', async () => {
  const tm = new TunnelManager({
    tailscale: /** @type {any} */ ({
      getStatus: async () => ({ active: false, publicUrl: null }),
      disableFunnel: async () => {},
    }),
    cloudflare: /** @type {any} */ ({
      getStatus: () => ({ active: false, mode: null, publicUrl: null, binaryPath: null, pid: null, lastError: null }),
      stop: async () => {},
      regenerate: async () => ({ active: true, mode: 'quick', publicUrl: 'https://x.trycloudflare.com' }),
    }),
    initialProvider: 'none',
  });

  const st = tm.getStatus();
  assert.equal(st.provider, 'none');
  assert.equal(st.active, false);
  await assert.rejects(() => tm.regenerateTunnel(), /only supported/i);
  await tm.disable();
});
