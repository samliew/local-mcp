// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import test from 'node:test';
import { CloudflareManager } from '../../src/shared/cloudflare-manager.js';
import { TunnelManager } from '../../src/shared/tunnel-manager.js';
import { createTempDir } from '../helpers/test-utils.js';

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

  // Named tunnel passes TUNNEL_TOKEN via env (never --token CLI arg)
  /** @type {{ args: string[], env: Record<string, string | undefined> } | null} */
  let namedSpawn = null;
  const cfNamed = new CloudflareManager({
    proxyPort: 8932,
    spawnFn: /** @type {any} */ (
      (
        /** @type {string} */ _bin,
        /** @type {string[]} */ args,
        /** @type {{ env?: Record<string, string | undefined> }} */ opts
      ) => {
        namedSpawn = { args, env: opts?.env ?? {} };
        const child = /** @type {any} */ (new EventEmitter());
        child.pid = 4343;
        child.exitCode = null;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
          child.exitCode = 0;
          child.emit('exit', 0);
          return true;
        };
        setTimeout(() => {
          child.stderr.emit('data', Buffer.from('INF | Registered tunnel connection\n'));
        }, 10);
        return child;
      }
    ),
    startupTimeoutMs: 2000,
  });
  await cfNamed.startNamedTunnel('secret-cf-token', 'mcp.example.com');
  const spawned = /** @type {{ args: string[], env: Record<string, string | undefined> } | null} */ (namedSpawn);
  assert.ok(spawned);
  assert.equal(spawned.args.includes('--token'), false);
  assert.equal(spawned.env.TUNNEL_TOKEN, 'secret-cf-token');
  await cfNamed.stop();
});

test('CloudflareManager.ensureBinary downloads cloudflared into binDir when missing', async (t) => {
  const tmpBin = await createTempDir('lmcp-cf-bin-', t);
  /** @type {string[]} */
  const fetchedUrls = [];
  try {
    const cf = new CloudflareManager({
      proxyPort: 8932,
      binDir: tmpBin,
      cloudflaredBin: 'cloudflared-not-on-path-test-only',
      fetchFn: /** @type {any} */ (
        async (/** @type {string} */ url) => {
          fetchedUrls.push(url);
          if (url.includes('api.github.com/repos/cloudflare/cloudflared/releases/latest')) {
            const sha = '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a';
            const body = [
              `cloudflared-windows-amd64.exe: ${sha}`,
              `cloudflared-windows-386.exe: ${sha}`,
              `cloudflared-linux-amd64: ${sha}`,
              `cloudflared-linux-arm64: ${sha}`,
              `cloudflared-linux-arm: ${sha}`,
              `cloudflared-darwin-amd64.tgz: ${sha}`,
              `cloudflared-darwin-arm64.tgz: ${sha}`,
            ].join('\n');
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              json: async () => ({ body }),
            };
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
          };
        }
      ),
    });
    const binPath = await cf.ensureBinary();
    assert.ok(binPath.startsWith(tmpBin));
    assert.equal(existsSync(binPath), true);
    assert.deepEqual(Array.from(await readFile(binPath)), [1, 2, 3, 4]);
    assert.equal(fetchedUrls.length, 2);
    assert.match(fetchedUrls[0], /api\.github\.com\/repos\/cloudflare\/cloudflared\/releases\/latest/);
    assert.match(fetchedUrls[1], /github\.com\/cloudflare\/cloudflared\/releases\/latest\/download\//);
  } finally {
    await rm(tmpBin, { recursive: true, force: true });
  }
});

test('TunnelManager handles none provider, regenerateTunnel rejection, and disable', async () => {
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

test('TunnelManager covers updateHealthConfig, enable("none"), enable("cloudflare-named") success & error, and onRecover', async () => {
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

test('H10: TunnelManager resets trustCloudflareHeaders on unexpected cloudflared exit and inactive getStatus()', async () => {
  const { getTrustCloudflareHeaders, setTrustCloudflareHeaders } = await import('../../src/shared/rate-limiter.js');
  /** @type {{ exitCb: ((code: number | null) => void) | null }} */
  const hooks = { exitCb: null };
  let cfActive = true;
  const tm = new TunnelManager({
    tailscale: /** @type {any} */ ({ disable: async () => {} }),
    cloudflare: /** @type {any} */ ({
      setOnExit: (/** @type {any} */ fn) => {
        hooks.exitCb = fn;
      },
      stop: async () => {
        cfActive = false;
      },
      getStatus: () => ({
        active: cfActive,
        publicUrl: cfActive ? 'https://x.trycloudflare.com' : null,
      }),
      startQuickTunnel: async () => {
        cfActive = true;
        return { active: true, publicUrl: 'https://x.trycloudflare.com' };
      },
    }),
    healthIntervalMs: 0,
  });
  try {
    await tm.enable('cloudflare-quick');
    assert.equal(getTrustCloudflareHeaders(), true);

    // Unexpected exit callback clears trust flag immediately.
    cfActive = false;
    hooks.exitCb?.(1);
    assert.equal(getTrustCloudflareHeaders(), false);
    assert.equal(tm.getStatus().active, false);

    // Even if exit callback wasn't wired, getStatus() seeing inactive cloudflare clears it.
    setTrustCloudflareHeaders(true);
    cfActive = false;
    assert.equal(tm.getStatus().active, false);
    assert.equal(getTrustCloudflareHeaders(), false);
  } finally {
    setTrustCloudflareHeaders(false);
    await tm.disable();
  }
});
