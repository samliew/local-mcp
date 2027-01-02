// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, readFile, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNdjsonParser, hardenPrivateDir, writeNdjson } from '../shared/ndjson-ipc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MAX_LINE_BYTES = 1024 * 1024;
const WORKER_SCRIPT = path.join(__dirname, 'pty-supervisor-worker.js');

/**
 * Resolves cross-platform supervisor IPC socket and metadata paths for a `dataDir`.
 * On Windows, appends a CSPRNG entropy suffix so named pipe paths cannot be predicted.
 *
 * @param {string} dataDir
 * @param {{ platform?: NodeJS.Platform }} [options]
 * @returns {{ runDir: string, socketPath: string, metaPath: string }}
 */
export function getSupervisorPaths(dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const resolved = path.resolve(dataDir);
  const runDir = path.join(resolved, 'run');
  const metaPath = path.join(runDir, 'pty-supervisor.json');
  const uidHash = crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 12);
  const socketPath =
    platform === 'win32'
      ? `\\\\.\\pipe\\local-mcp-pty-${uidHash}-${crypto.randomBytes(12).toString('hex')}`
      : path.join(runDir, `pty-sup-${uidHash}.sock`);
  return { runDir, socketPath, metaPath };
}

/**
 * Client and lifecycle manager for the detached Local PTY Supervisor worker.
 *
 * Emits:
 * - `'data'` (`id: string`, `chunk: string`, `nextOffset: number`)
 * - `'exit'` (`id: string`, `exitCode: number | null`)
 * - `'disconnected'` ()
 */
export class PtySupervisorClient extends EventEmitter {
  /**
   * @param {{ dataDir: string, rpcTimeoutMs?: number }} options
   */
  constructor(options) {
    super();
    this.dataDir = path.resolve(options.dataDir);
    const paths = getSupervisorPaths(this.dataDir);
    this.runDir = paths.runDir;
    this.socketPath = paths.socketPath;
    this.metaPath = paths.metaPath;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 5_000;
    /** @type {net.Socket | null} */
    this._socket = null;
    /** @type {import('../shared/ndjson-ipc.js').NdjsonParser | null} */
    this._parser = null;
    this._reqSeq = 0;
    /** @type {Map<number, { resolve: (val: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this._pending = new Map();
    this._connected = false;
    this._subscribed = false;
    /** @type {Promise<boolean> | null} */
    this._ensureRunningPromise = null;
  }

  /** @returns {boolean} */
  isConnected() {
    return this._connected && Boolean(this._socket && !this._socket.destroyed);
  }

  /**
   * Connects and authenticates to an existing running supervisor if present.
   *
   * @returns {Promise<boolean>}
   */
  async connectExisting() {
    if (this.isConnected()) return true;
    /** @type {{ socketPath?: string, token?: string, pid?: number } | null} */
    let meta;
    try {
      const raw = await readFile(this.metaPath, 'utf8');
      meta = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!meta || typeof meta.token !== 'string' || !meta.token) return false;
    const targetSocket = typeof meta.socketPath === 'string' && meta.socketPath ? meta.socketPath : this.socketPath;
    try {
      await this._connectAndAuth(targetSocket, meta.token);
      await this.request('ping', {});
      this.socketPath = targetSocket;
      return true;
    } catch {
      this.disconnect();
      return false;
    }
  }

  /**
   * Connects to an existing supervisor or spawns a new detached worker and connects.
   * Concurrent calls share a single in-flight promise so duplicate workers are never spawned.
   *
   * @returns {Promise<boolean>}
   */
  async ensureRunning() {
    if (this.isConnected()) return true;
    if (this._ensureRunningPromise) return this._ensureRunningPromise;
    this._ensureRunningPromise = this._ensureRunningUnlocked().finally(() => {
      this._ensureRunningPromise = null;
    });
    return this._ensureRunningPromise;
  }

  /**
   * @returns {Promise<boolean>}
   */
  async _ensureRunningUnlocked() {
    if (await this.connectExisting()) return true;

    await hardenPrivateDir(this.runDir);
    const spawnSocketPath =
      process.platform === 'win32' ? getSupervisorPaths(this.dataDir).socketPath : this.socketPath;
    if (process.platform !== 'win32') {
      await unlink(spawnSocketPath).catch(() => {});
    }

    const token = crypto.randomBytes(32).toString('hex');
    await writeFile(
      this.metaPath,
      JSON.stringify({ pid: null, socketPath: spawnSocketPath, token, startedAt: new Date().toISOString() }),
      { mode: 0o600 }
    );
    if (process.platform !== 'win32') {
      await chmod(this.metaPath, 0o600).catch(() => {});
    }

    /** @type {Record<string, string>} */
    const workerEnv = {};
    for (const key of [
      'PATH',
      'Path',
      'HOME',
      'USERPROFILE',
      'HOMEDRIVE',
      'HOMEPATH',
      'SHELL',
      'COMSPEC',
      'ComSpec',
      'SYSTEMROOT',
      'SystemRoot',
      'WINDIR',
      'TEMP',
      'TMP',
      'TMPDIR',
      'TERM',
      'LANG',
      'LC_ALL',
      'USER',
      'USERNAME',
      'LOGNAME',
      'APPDATA',
      'LOCALAPPDATA',
      'PROGRAMFILES',
      'ProgramFiles',
      'PATHEXT',
    ]) {
      if (typeof process.env[key] === 'string') {
        workerEnv[key] = process.env[key];
      }
    }
    workerEnv.LOCAL_MCP_PTY_SUPERVISOR_SOCKET = spawnSocketPath;
    workerEnv.LOCAL_MCP_PTY_SUPERVISOR_META = this.metaPath;
    workerEnv.LOCAL_MCP_PTY_SUPERVISOR_TOKEN = token;

    const child = spawn(process.execPath, [WORKER_SCRIPT], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: workerEnv,
    });
    child.unref();

    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      try {
        await this._connectAndAuth(spawnSocketPath, token);
        await this.request('ping', {});
        this.socketPath = spawnSocketPath;
        return true;
      } catch {
        this.disconnect();
        await new Promise((r) => setTimeout(r, 75));
      }
    }
    if (typeof child.pid === 'number' && child.pid > 0) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        // Already exited or inaccessible.
      }
    }
    await unlink(this.metaPath).catch(() => {});
    return false;
  }

  /**
   * Opens the IPC socket and performs token authentication.
   *
   * @param {string} targetSocket
   * @param {string} token
   * @returns {Promise<void>}
   */
  async _connectAndAuth(targetSocket, token) {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection(targetSocket);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(new Error('PTY supervisor connect timeout'));
        }
      }, this.rpcTimeoutMs);

      sock.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._attachSocket(sock);
        resolve(undefined);
      });
      sock.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(err);
      });
    });

    await this.request('auth', { token });
    this._connected = true;
  }

  /**
   * Attaches framing & event listeners to an open socket.
   *
   * @param {net.Socket} sock
   */
  _attachSocket(sock) {
    this._socket = sock;
    const parser = createNdjsonParser(
      (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (typeof msg.event === 'string') {
          if (msg.event === 'data' && typeof msg.id === 'string') {
            this.emit('data', msg.id, String(msg.data ?? ''), Number(msg.nextOffset ?? 0));
          } else if (msg.event === 'exit' && typeof msg.id === 'string') {
            this.emit('exit', msg.id, typeof msg.exitCode === 'number' ? msg.exitCode : null);
          }
          return;
        }
        const pending = this._pending.get(msg.id);
        if (pending) {
          this._pending.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.error) {
            pending.reject(new Error(String(msg.error)));
          } else {
            pending.resolve(msg.result);
          }
        }
      },
      {
        maxLineBytes: MAX_LINE_BYTES,
        onError: (err, rawLine) => {
          if (rawLine === undefined) {
            sock.destroy(err);
          }
        },
      }
    );
    this._parser = parser;

    sock.on('data', (chunk) => parser.push(chunk));
    sock.on('end', () => parser.end());
    sock.on('close', () => {
      parser.reset();
      if (this._parser === parser) this._parser = null;
      const wasConnected = this._connected;
      this._connected = false;
      this._subscribed = false;
      this._socket = null;
      for (const [, p] of this._pending) {
        clearTimeout(p.timer);
        p.reject(new Error('PTY supervisor socket closed'));
      }
      this._pending.clear();
      if (wasConnected) this.emit('disconnected');
    });
    sock.on('error', () => {
      // Handled by 'close'.
    });
  }

  /**
   * Sends a JSON-RPC request and awaits the response.
   *
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<any>}
   */
  request(method, params = {}) {
    if (!this._socket || this._socket.destroyed) {
      return Promise.reject(new Error('PTY supervisor is not connected'));
    }
    const id = ++this._reqSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`PTY supervisor RPC timeout: ${method}`));
      }, this.rpcTimeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      if (!writeNdjson(this._socket, { id, method, params })) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(new Error('Failed to write PTY supervisor IPC frame'));
      }
    });
  }

  /** Subscribes this client connection to live session output/exit events. */
  async subscribe() {
    if (this._subscribed) return;
    await this.request('subscribe', {});
    this._subscribed = true;
  }

  /**
   * Lists sessions hosted by the supervisor.
   *
   * @param {{ includeBuffer?: boolean }} [opts]
   * @returns {Promise<Array<Record<string, any>>>}
   */
  async listSessions(opts = {}) {
    const res = await this.request('list', { includeBuffer: Boolean(opts.includeBuffer) });
    return Array.isArray(res?.sessions) ? res.sessions : [];
  }

  /**
   * Reads scrollback output from a supervised session starting at `offset` (optionally chunked via `maxChars`).
   *
   * @param {string} id
   * @param {{ offset?: number, maxChars?: number }} [opts]
   * @returns {Promise<{ data: string, nextOffset: number, chunkEndOffset?: number, baseOffset: number, alive: boolean, exitCode: number | null, truncated: boolean, hasMore?: boolean }>}
   */
  async readSession(id, opts = {}) {
    /** @type {Record<string, unknown>} */
    const params = { id };
    if (typeof opts.offset === 'number' && Number.isFinite(opts.offset)) {
      params.offset = Math.max(0, Math.floor(opts.offset));
    }
    if (typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars) && opts.maxChars > 0) {
      params.maxChars = Math.floor(opts.maxChars);
    }
    return this.request('read', params);
  }

  /**
   * Spawns a new session inside the supervisor.
   *
   * @param {{ id?: string, shell?: string, args?: string[], cwd?: string, cols?: number, rows?: number, env?: Record<string, string>, elevated?: boolean }} params
   */
  async createSession(params) {
    const res = await this.request('create', params);
    return res?.session;
  }

  /**
   * Writes input to a supervised session.
   *
   * @param {string} id
   * @param {string} data
   */
  async writeSession(id, data) {
    await this.request('write', { id, data });
  }

  /**
   * Resizes a supervised session.
   *
   * @param {string} id
   * @param {number} cols
   * @param {number} rows
   */
  async resizeSession(id, cols, rows) {
    await this.request('resize', { id, cols, rows });
  }

  /**
   * Kills a supervised session.
   *
   * @param {string} id
   */
  async killSession(id) {
    await this.request('kill', { id });
  }

  /**
   * Disconnects the IPC socket while leaving the detached supervisor and all its shells running.
   */
  disconnect() {
    this._connected = false;
    this._subscribed = false;
    if (this._socket) {
      try {
        this._socket.destroy();
      } catch {
        // Ignore.
      }
      this._socket = null;
    }
    for (const [, p] of this._pending) {
      clearTimeout(p.timer);
      p.reject(new Error('PTY supervisor client disconnected'));
    }
    this._pending.clear();
  }

  /**
   * Explicitly terminates all supervised sessions and shuts down the detached worker.
   */
  async shutdownSupervisor() {
    if (!(await this.connectExisting())) return;
    try {
      await this.request('shutdown', {});
    } catch {
      // Worker may close socket immediately upon exit.
    } finally {
      this.disconnect();
    }
  }
}
