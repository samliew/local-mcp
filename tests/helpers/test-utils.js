// @ts-check
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Allocates an ephemeral loopback TCP port on `127.0.0.1`.
 *
 * @returns {Promise<number>}
 */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * Creates a canonicalized temporary directory (`realpath(mkdtemp(...))`) so Windows
 * 8.3 short paths (`RUNNER~1`) match `realpathSync()` checks, and optionally registers
 * cleanup on the `node:test` TestContext.
 *
 * @param {string} [prefix]
 * @param {{ after?: (fn: () => Promise<void> | void) => void }} [t]
 * @returns {Promise<string>}
 */
export async function createTempDir(prefix = 'lmcp-test-', t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  if (t && typeof t.after === 'function') {
    t.after(async () => {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
  }
  return dir;
}

/**
 * Polls a predicate until it returns truthy or the timeout elapses.
 *
 * @param {() => boolean | Promise<boolean>} predicate
 * @param {{ timeoutMs?: number, intervalMs?: number, message?: string }} [opts]
 * @returns {Promise<void>}
 */
export async function waitFor(predicate, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 4000;
  const intervalMs = opts.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (await predicate()) return;
  throw new Error(opts.message || `waitFor timed out after ${timeoutMs}ms`);
}
