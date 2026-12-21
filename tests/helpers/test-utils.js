// @ts-check
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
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
 * Builds a loopback URL for the given port and path.
 *
 * @param {number} port
 * @param {string} [pathname='/']
 * @returns {string}
 */
export function mkUrl(port, pathname = '/') {
  const cleanPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `http://127.0.0.1:${port}${cleanPath}`;
}

/**
 * Sends a JSON or raw HTTP request to a loopback port.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} pathname
 * @param {Record<string, string>} [headers]
 * @param {string | Buffer} [body]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
export function rawReq(port, method, pathname, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers,
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.once('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Creates a lightweight fake `ChildProcess`-like emitter for unit tests.
 *
 * @param {number} pid
 * @param {string} [spawnfile='node']
 */
export function createFakeChild(pid, spawnfile = 'node') {
  const child =
    /** @type {EventEmitter & { pid: number, spawnfile: string, killed: boolean, exitCode: number | null, kill: (sig?: string) => boolean }} */ (
      new EventEmitter()
    );
  child.pid = pid;
  child.spawnfile = spawnfile;
  child.killed = false;
  child.exitCode = null;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

/**
 * Creates a temporary directory, runs `fn(dir)`, and cleans up in `finally`.
 *
 * @template T
 * @param {string} prefix
 * @param {(dir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTempDir(prefix, fn) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
