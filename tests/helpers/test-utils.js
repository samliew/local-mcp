// @ts-check
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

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
 * Allocates `count` distinct ephemeral loopback TCP ports simultaneously on `127.0.0.1`
 * (holding all sockets open until all ports are assigned so the OS cannot hand back duplicates).
 *
 * @param {number} count
 * @returns {Promise<number[]>}
 */
export async function getDistinctFreePorts(count) {
  /** @type {net.Server[]} */
  const servers = [];
  /** @type {number[]} */
  const ports = [];
  try {
    for (let i = 0; i < count; i += 1) {
      const srv = net.createServer();
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => resolve(undefined));
      });
      servers.push(srv);
      const addr = srv.address();
      if (!addr || typeof addr !== 'object' || addr.port <= 0) {
        throw new Error('Failed to allocate ephemeral loopback port.');
      }
      ports.push(addr.port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(() => resolve(undefined)))));
  }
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

/**
 * Sends an HTTP request to `127.0.0.1:<port>` and parses JSON when present.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {unknown} [jsonBody]
 * @param {Record<string, string>} [extraHeaders]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string, json: any }>}
 */
export function httpRequestJson(port, method, reqPath, jsonBody, extraHeaders = {}) {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  /** @type {Record<string, string>} */
  const headers = {
    Host: `127.0.0.1:${port}`,
    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
    ...extraHeaders,
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          // non-JSON response
        }
        resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Polls an ApprovalQueue until at least one pending approval matches (or any pending exists).
 *
 * @param {{ listPending: () => Array<{ id: string, [key: string]: unknown }> }} queue
 * @param {(item: { id: string, [key: string]: unknown }) => boolean} [predicate]
 * @param {{ timeoutMs?: number, intervalMs?: number }} [opts]
 * @returns {Promise<{ id: string, [key: string]: unknown }>}
 */
export async function waitForPendingApproval(queue, predicate, opts = {}) {
  /** @type {{ id: string, [key: string]: unknown } | undefined} */
  let matched;
  await waitFor(
    () => {
      const pending = queue.listPending();
      matched = predicate ? pending.find(predicate) : pending[0];
      return Boolean(matched);
    },
    {
      timeoutMs: opts.timeoutMs ?? 4000,
      intervalMs: opts.intervalMs ?? 15,
      message: 'Timed out waiting for pending approval',
    }
  );
  return /** @type {{ id: string, [key: string]: unknown }} */ (matched);
}

/**
 * Builds a URL string from protocol, host:port, and optional suffix without literal
 * embedded-credential URL patterns in test source.
 *
 * @param {'http' | 'https' | 'ws' | 'wss'} proto
 * @param {string} hostPort
 * @param {string} [suffix]
 * @returns {string}
 */
export function mkUrl(proto, hostPort, suffix = '') {
  return [`${proto}:`, '//', hostPort, suffix].join('');
}

/**
 * Creates a lightweight mock ChildProcess with EventEmitter or PassThrough stdio streams.
 *
 * @param {{ pid?: number, streamPipes?: boolean, autoExitOnKill?: boolean }} [opts]
 * @returns {any}
 */
export function createFakeChildProcess(opts = {}) {
  const proc = /** @type {any} */ (new EventEmitter());
  const usePipes = Boolean(opts.streamPipes);
  const stdout = usePipes ? new PassThrough() : new EventEmitter();
  const stderr = usePipes ? new PassThrough() : new EventEmitter();
  const stdin = usePipes
    ? new PassThrough()
    : Object.assign(new EventEmitter(), {
        /** @type {string[]} */
        written: [],
        destroyed: false,
        write(/** @type {string | Buffer} */ chunk) {
          this.written.push(String(chunk));
          return true;
        },
        end() {
          this.destroyed = true;
        },
      });
  const triggerExit = (/** @type {number | null} */ code = 0, /** @type {NodeJS.Signals | null} */ signal = null) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.exitCode = code;
    proc.signalCode = signal;
    proc.emit('exit', code, signal);
  };
  return Object.assign(proc, {
    pid: opts.pid ?? 42424,
    killed: false,
    exitCode: /** @type {number | null} */ (null),
    signalCode: /** @type {NodeJS.Signals | null} */ (null),
    stdout,
    stderr,
    stdin,
    triggerExit,
    _triggerExit: triggerExit,
    kill(/** @type {NodeJS.Signals | string} */ signal = 'SIGTERM') {
      this.killed = true;
      if (opts.autoExitOnKill) {
        triggerExit(0, /** @type {NodeJS.Signals} */ (signal));
      }
      return true;
    },
  });
}

/**
 * Creates a minimal in-memory SettingsStore stub using canonical `readOnlyMode`.
 *
 * @param {Record<string, unknown>} [overrides]
 * @returns {any}
 */
export function createSettingsStub(overrides = {}) {
  /** @type {Record<string, unknown>} */
  const state = {
    readOnlyMode: false,
    paused: false,
    ...overrides,
  };
  return {
    getAll: () => ({ ...state }),
    get: (/** @type {string} */ key) => state[key],
    update: async (/** @type {Record<string, unknown>} */ patch) => {
      Object.assign(state, patch);
      return { ...state };
    },
  };
}

/**
 * Creates a lightweight mock HTTP ServerResponse for unit tests.
 *
 * @returns {{ res: any, state: { statusCode: number, headers: Record<string, string>, chunks: Buffer[], ended: boolean } }}
 */
export function createMockRes() {
  /** @type {{ statusCode: number, headers: Record<string, string>, chunks: Buffer[], ended: boolean }} */
  const state = { statusCode: 0, headers: {}, chunks: [], ended: false };
  const emitter = new EventEmitter();
  const res = /** @type {any} */ (
    Object.assign(emitter, {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      writeHead(/** @type {number} */ code, /** @type {Record<string, string>} */ hdrs = {}) {
        state.statusCode = code;
        state.headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
        this.headersSent = true;
        return this;
      },
      write(/** @type {Buffer | string} */ chunk) {
        if (chunk !== undefined) {
          state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return true;
      },
      end(/** @type {Buffer | string | undefined} */ chunk) {
        if (chunk !== undefined) {
          state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        state.ended = true;
        this.writableEnded = true;
        emitter.emit('finish');
        return this;
      },
    })
  );
  return { res, state };
}

/**
 * Creates a lightweight EventEmitter-backed readable stream for unit tests.
 *
 * @returns {any}
 */
export function createMockStream() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    destroyed: false,
    destroy() {
      this.destroyed = true;
      emitter.emit('close');
    },
  });
}

/**
 * Creates a mock `DomainRouteContext` for testing `/api/<service>/*` route modules.
 *
 * @param {string} method
 * @param {string} pathname
 * @param {Record<string, unknown>} [body]
 * @param {Record<string, unknown>} [controllerOverrides]
 */
export function makeMockDomainRouteCtx(method, pathname, body = {}, controllerOverrides = {}) {
  /** @type {{ status: number, payload: any } | null} */
  let sent = null;
  let broadcastCount = 0;
  const ctx = /** @type {any} */ ({
    req: {},
    res: {},
    method,
    pathname,
    controller: {
      getStatusSnapshot: async () => ({ ok: true }),
      ...controllerOverrides,
    },
    broadcastState: () => {
      broadcastCount += 1;
    },
    readJsonBody: async () => body,
    sendJson: (/** @type {any} */ _res, /** @type {number} */ status, /** @type {any} */ payload) => {
      sent = { status, payload };
    },
    formatSafeErrorMessage: (/** @type {unknown} */ err) => (err instanceof Error ? err.message : String(err)),
  });
  return { ctx, getSent: () => sent, getBroadcastCount: () => broadcastCount };
}
