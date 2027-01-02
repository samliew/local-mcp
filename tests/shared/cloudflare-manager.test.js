// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CloudflareManager } from '../../src/shared/cloudflare-manager.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Creates a mock ChildProcess EventEmitter with stdout/stderr PassThrough streams.
 * @param {{ pid?: number, killImpl?: (sig?: string) => boolean }} [opts]
 */
function createMockChild(opts = {}) {
  const child = /** @type {any} */ (new EventEmitter());
  child.pid = opts.pid ?? 12345;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    if (opts.killImpl) return opts.killImpl(sig);
    child.exitCode = 0;
    queueMicrotask(() => child.emit('exit', 0, sig));
    return true;
  };
  return child;
}

test('CloudflareManager.resolveBinary prefers binDir, then absolute path, then fallback', async (t) => {
  const tempDir = await createTempDir('lmcp-cf-resolve-', t);
  try {
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const binPath = path.join(tempDir, exeName);
    await writeFile(binPath, 'dummy', 'utf8');

    const mgrWithBinDir = new CloudflareManager({ proxyPort: 8932, binDir: tempDir });
    assert.equal(mgrWithBinDir.resolveBinary(), binPath);

    const absBin = path.join(tempDir, 'custom-cf');
    const mgrWithAbs = new CloudflareManager({ proxyPort: 8932, cloudflaredBin: absBin });
    assert.equal(mgrWithAbs.resolveBinary(), absBin);

    const mgrFallback = new CloudflareManager({ proxyPort: 8932, cloudflaredBin: 'nonexistent-cf-bin' });
    assert.equal(mgrFallback.resolveBinary(), 'nonexistent-cf-bin');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('CloudflareManager.ensureBinary downloads, verifies SHA-256, and deduplicates concurrent calls', async (t) => {
  const tempDir = await createTempDir('lmcp-cf-dl-', t);
  try {
    const payload = Buffer.from('mock-cloudflared-binary');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const assetMap = /** @type {Record<string, string>} */ ({
      'win32:x64': 'cloudflared-windows-amd64.exe',
      'win32:ia32': 'cloudflared-windows-386.exe',
      'linux:x64': 'cloudflared-linux-amd64',
      'linux:arm64': 'cloudflared-linux-arm64',
      'linux:arm': 'cloudflared-linux-arm',
    });
    const asset = assetMap[`${process.platform}:${process.arch}`];
    if (!asset) return; // Skip download test on unsupported test runner arch (e.g. darwin)

    let fetchCount = 0;
    /** @type {typeof fetch} */
    const mockFetch = async (url) => {
      fetchCount += 1;
      const u = String(url);
      if (u.includes('api.github.com')) {
        return /** @type {any} */ ({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ body: `${sha256}  ${asset}` }),
        });
      }
      return /** @type {any} */ ({
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      });
    };

    const mgr = new CloudflareManager({
      proxyPort: 8932,
      binDir: tempDir,
      cloudflaredBin: 'nonexistent-cf-bin',
      fetchFn: mockFetch,
    });

    const [p1, p2] = await Promise.all([mgr.ensureBinary(), mgr.ensureBinary()]);
    assert.equal(p1, p2);
    assert.equal(fetchCount, 2); // 1 metadata + 1 binary download
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('CloudflareManager.ensureBinary rejects on SHA-256 mismatch and metadata failure', async (t) => {
  const tempDir = await createTempDir('lmcp-cf-bad-', t);
  try {
    const assetMap = /** @type {Record<string, string>} */ ({
      'win32:x64': 'cloudflared-windows-amd64.exe',
      'win32:ia32': 'cloudflared-windows-386.exe',
      'linux:x64': 'cloudflared-linux-amd64',
      'linux:arm64': 'cloudflared-linux-arm64',
      'linux:arm': 'cloudflared-linux-arm',
    });
    const asset = assetMap[`${process.platform}:${process.arch}`];
    if (!asset) return;

    const mgrBadMeta = new CloudflareManager({
      proxyPort: 8932,
      binDir: tempDir,
      cloudflaredBin: 'nonexistent-cf-bin',
      fetchFn: async () => /** @type {any} */ ({ ok: false, status: 503, statusText: 'Unavailable' }),
    });
    await assert.rejects(() => mgrBadMeta.ensureBinary(), /Failed to fetch cloudflared release metadata/);

    const mgrBadSha = new CloudflareManager({
      proxyPort: 8932,
      binDir: tempDir,
      cloudflaredBin: 'nonexistent-cf-bin',
      fetchFn: async (url) => {
        if (String(url).includes('api.github.com')) {
          return /** @type {any} */ ({
            ok: true,
            status: 200,
            json: async () => ({ body: `${'a'.repeat(64)}  ${asset}` }),
          });
        }
        const buf = Buffer.from('tampered');
        return /** @type {any} */ ({
          ok: true,
          status: 200,
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        });
      },
    });
    await assert.rejects(() => mgrBadSha.ensureBinary(), /SHA-256 checksum mismatch/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('CloudflareManager.startQuickTunnel resolves on trycloudflare URL and supports regenerate/stop', async () => {
  let spawnCount = 0;
  const mgr = new CloudflareManager({
    proxyPort: 8932,
    startupTimeoutMs: 1000,
    spawnFn: () => {
      spawnCount += 1;
      const child = createMockChild({ pid: 4000 + spawnCount });
      queueMicrotask(() => {
        child.stderr.write(`2026-01-01 INF |  https://test-${spawnCount}.trycloudflare.com  |\n`);
      });
      return child;
    },
  });

  const status = await mgr.startQuickTunnel();
  assert.equal(status.active, true);
  assert.equal(status.mode, 'quick');
  assert.equal(status.publicUrl, 'https://test-1.trycloudflare.com');
  assert.equal(status.pid, 4001);

  const regen = await mgr.regenerate();
  assert.equal(regen.publicUrl, 'https://test-2.trycloudflare.com');
  assert.equal(regen.pid, 4002);

  await mgr.stop();
  assert.equal(mgr.getStatus().active, false);
  assert.equal(mgr.getStatus().publicUrl, null);
});

test('CloudflareManager.startQuickTunnel rejects on timeout, spawn error, and early exit', async () => {
  const mgrTimeout = new CloudflareManager({
    proxyPort: 8932,
    startupTimeoutMs: 40,
    spawnFn: () => createMockChild(),
  });
  await assert.rejects(() => mgrTimeout.startQuickTunnel(), /Timed out waiting for Cloudflare Quick Tunnel URL/);

  const mgrErr = new CloudflareManager({
    proxyPort: 8932,
    startupTimeoutMs: 500,
    spawnFn: () => {
      const child = createMockChild();
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    },
  });
  await assert.rejects(() => mgrErr.startQuickTunnel(), /Failed to launch cloudflared: ENOENT/);

  const mgrExit = new CloudflareManager({
    proxyPort: 8932,
    startupTimeoutMs: 500,
    spawnFn: () => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return child;
    },
  });
  await assert.rejects(() => mgrExit.startQuickTunnel(), /exited before tunnel became ready/);
});

test('CloudflareManager.startNamedTunnel validates token, normalizes hostname, and handles errors', async () => {
  const mgr = new CloudflareManager({
    proxyPort: 8932,
    spawnFn: () => {
      const child = createMockChild({ pid: 7777 });
      queueMicrotask(() => {
        child.stderr?.emit('data', Buffer.from('INF registered tunnel connection\n'));
      });
      return child;
    },
  });

  await assert.rejects(() => mgr.startNamedTunnel('   '), /requires a non-empty tunnel token/);

  const status = await mgr.startNamedTunnel('tok-123', 'http://mcp.example.com/');
  assert.equal(status.active, true);
  assert.equal(status.mode, 'named');
  assert.equal(status.publicUrl, 'https://mcp.example.com');
  await mgr.stop();

  const mgrExit = new CloudflareManager({
    proxyPort: 8932,
    spawnFn: () => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.exitCode = 2;
        child.emit('exit', 2, null);
      });
      return child;
    },
  });
  await assert.rejects(() => mgrExit.startNamedTunnel('tok-123'), /named tunnel exited immediately/);
});

test('CloudflareManager.startNamedTunnel rejects invalid publicHostname values', async () => {
  const mgr = new CloudflareManager({ binDir: '/tmp', proxyPort: 3100 });
  await assert.rejects(
    () => mgr.startNamedTunnel('eyJ_valid_token_1234567890', 'bad host/path?x=1'),
    /Invalid Cloudflare public hostname/i
  );
  assert.equal(mgr.getStatus().mode, null);
  assert.equal(mgr.getStatus().publicUrl, null);
});

test('H12: CloudflareManager.stop() during ensureBinary() prevents spawning an orphaned tunnel', async () => {
  let spawned = false;
  /** @type {(v: string) => void} */
  let resolveBin = () => {};
  const mgr = new CloudflareManager({
    proxyPort: 8932,
    spawnFn: () => {
      spawned = true;
      return createMockChild();
    },
  });
  mgr.ensureBinary = () =>
    new Promise((resolve) => {
      resolveBin = resolve;
    });

  const startPromise = mgr.startQuickTunnel();
  await new Promise((r) => setImmediate(r));
  await mgr.stop();
  resolveBin('/usr/bin/cloudflared');

  await assert.rejects(() => startPromise, /cancelled/i);
  assert.equal(spawned, false);
  assert.equal(mgr.getStatus().active, false);
  assert.equal(mgr.getStatus().mode, null);
});
