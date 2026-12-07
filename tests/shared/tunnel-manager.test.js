// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { CloudflareManager } from '../../src/shared/cloudflare-manager.js';
import { TunnelManager } from '../../src/shared/tunnel-manager.js';

test('CloudflareManager parses trycloudflare URL and TunnelManager switches providers cleanly', async () => {
  const fakeSpawn = () => {
    const child = /** @type {any} */ (new EventEmitter());
    child.pid = 4242;
    child.exitCode = null;
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
      child.emit('exit', 0);
      return true;
    };
    setTimeout(() => {
      child.stderr.emit(
        'data',
        Buffer.from('INF | Your quick Tunnel has been created! https://demo-abc.trycloudflare.com\n')
      );
    }, 10);
    return child;
  };

  const cf = new CloudflareManager({
    proxyPort: 8932,
    spawnFn: /** @type {any} */ (fakeSpawn),
    startupTimeoutMs: 2000,
  });

  const fakeTs = /** @type {any} */ ({
    enable: async () => ({ active: true, dnsName: 'sam-pc.pigeon-adelie.ts.net', httpsPort: 443 }),
    disable: async () => {},
  });

  const tm = new TunnelManager({ tailscale: fakeTs, cloudflare: cf });

  const cfSnap = await tm.enable('cloudflare-quick');
  assert.equal(cfSnap.active, true);
  assert.equal(cfSnap.publicBaseUrl, 'https://demo-abc.trycloudflare.com');

  const tsSnap = await tm.enable('tailscale');
  assert.equal(tsSnap.active, true);
  assert.equal(tsSnap.publicBaseUrl, 'https://sam-pc.pigeon-adelie.ts.net');

  await tm.disable();
  assert.equal(tm.getStatus().active, false);
});
