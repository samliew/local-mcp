// @ts-check
/**
 * Native TCP JSON-line IPC client (`MdmIpcClient`) and bounded/streaming JSON CLI
 * runner (`MdmCliClient`) for Mister Download Manager (`misterdownloadmanager`).
 *
 * Communicates strictly out-of-process over `127.0.0.1` loopback sockets (`node:net`)
 * and `execFile`/`spawn` with `shell: false`. Zero third-party runtime dependencies
 * beyond `tree-kill` (already in `package.json`).
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { killProcessTree } from '../shared/force-stop.js';
import { processRegistry } from '../shared/process-registry.js';

const execFileAsync = promisify(execFile);

const DEFAULT_IPC_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_BUSY_RETRY_DELAYS_MS = [150, 350, 700];
const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const DEFAULT_CLI_MAX_BUFFER = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_VIDEO_TIMEOUT_MS = 15 * 60_000; // 15 minutes
const MAX_VIDEO_TIMEOUT_MS = 60 * 60_000; // 60 minutes
const DEFAULT_HELPERS_TIMEOUT_MS = 180_000;
const MAX_PLAYLIST_COUNT = 50;
const MAX_STDOUT_LINE_BYTES = 1024 * 1024; // 1 MiB per NDJSON line

/**
 * @typedef {Object} MdmIpcEndpoint
 * @property {number} port
 * @property {string} token
 * @property {number} mtimeMs
 */

/**
 * @typedef {Object} MdmDownloadItem
 * @property {number} id
 * @property {string} [url]
 * @property {string} [name]
 * @property {string} [path]
 * @property {string} [dir]
 * @property {string} [status]
 * @property {number} [size]
 * @property {number} [downloaded]
 * @property {number} [speed]
 * @property {number} [left]
 * @property {string} [category]
 * @property {string} [queue]
 * @property {string | null} [error]
 * @property {boolean} [exists]
 */

/**
 * @typedef {Object} MdmListAnswer
 * @property {MdmDownloadItem[]} downloads
 * @property {number} speed
 * @property {string[]} queues
 * @property {string[]} categories
 * @property {number} free
 */

/**
 * @typedef {Object} MdmAddParams
 * @property {string} url
 * @property {string} [dir]
 * @property {string} [name]
 * @property {string} [category]
 * @property {string} [queue]
 * @property {string} [checksum]
 * @property {string} [referer]
 * @property {string} [user_agent]
 * @property {boolean} [later]
 * @property {boolean} [silent]
 * @property {string} [id]
 */

/**
 * @typedef {Object} MdmActionResult
 * @property {number[]} done
 * @property {Array<{ id: number, why: string }>} skipped
 */

/**
 * @typedef {Object} MdmIpcClientOptions
 * @property {string} dataDir
 * @property {number} [timeoutMs]
 * @property {number} [maxLineBytes]
 * @property {number[]} [busyRetryDelaysMs]
 * @property {boolean} [jitter]
 */

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, env?: NodeJS.ProcessEnv, signal?: AbortSignal }
 * ) => Promise<{ stdout: string, stderr: string }>} MdmCliExecFileFn
 */

/**
 * @typedef {Object} MdmCliClientOptions
 * @property {string | (() => string | null)} cliBin
 * @property {string} dataDir
 * @property {MdmCliExecFileFn} [execFileFn]
 * @property {typeof spawn} [spawnFn]
 * @property {(pid: number) => Promise<void>} [killTreeFn]
 * @property {number} [timeoutMs]
 * @property {number} [maxBuffer]
 * @property {number} [defaultVideoTimeoutMs]
 */

/**
 * @typedef {Object} MdmVideoGetOptions
 * @property {string} [quality]
 * @property {string} [format]
 * @property {string} [dir]
 * @property {string} [name]
 * @property {string} [subs]
 * @property {boolean} [auto_subs]
 * @property {boolean} [embed_subs]
 * @property {boolean} [split_chapters]
 * @property {'mp4' | 'mkv'} [container]
 */

/**
 * @typedef {Object} MdmVideoGetCallbacks
 * @property {(event: Record<string, unknown>) => void} [onProgress]
 * @property {AbortSignal} [signal]
 * @property {number} [timeoutMs]
 */

/**
 * Typed error raised by `MdmIpcClient`. Never includes raw IPC tokens.
 */
export class MdmIpcError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {boolean} [retryable=false]
   */
  constructor(message, code, retryable = false) {
    super(message);
    this.name = 'MdmIpcError';
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Sanitises any accidental occurrence of the raw IPC token out of an error string.
 *
 * @param {string} message
 * @param {string | null | undefined} token
 * @returns {string}
 */
function scrubToken(message, token) {
  let out = String(message ?? '');
  if (token && token.length >= 4) {
    out = out.split(token).join('[REDACTED]');
  }
  return out;
}

/**
 * Rejects CR, LF, and NUL bytes in IPC header/metadata strings to prevent CRLF injection.
 *
 * @param {string} fieldName
 * @param {string} value
 */
function assertNoControlChars(fieldName, value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new MdmIpcError(`Invalid control characters in "${fieldName}".`, 'invalid_argument', false);
    }
  }
}

/**
 * Rejects leading `-` (CLI flag injection) and CR/LF/NUL bytes in CLI arguments.
 *
 * @param {string} fieldName
 * @param {string} value
 */
function assertSafeCliArg(fieldName, value) {
  const str = String(value ?? '');
  if (!str) {
    throw new Error(`Missing required CLI argument "${fieldName}".`);
  }
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new Error(`Invalid control characters in CLI argument "${fieldName}".`);
    }
  }
  if (str.startsWith('-')) {
    throw new Error(`CLI argument "${fieldName}" must not start with "-".`);
  }
}

/**
 * Reads and validates `<dataDir>/ipc.json`.
 *
 * @param {string} dataDir
 * @returns {Promise<MdmIpcEndpoint>}
 */
export async function readIpcEndpoint(dataDir) {
  const ipcPath = path.join(path.resolve(dataDir), 'ipc.json');
  const [st, raw] = await Promise.all([stat(ipcPath), readFile(ipcPath, 'utf8')]);
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new MdmIpcError('MDM ipc.json is not a valid JSON object.', 'ipc_unavailable', false);
  }
  const port = Number(parsed.port);
  const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MdmIpcError('MDM ipc.json contains an invalid port.', 'ipc_unavailable', false);
  }
  if (!token) {
    throw new MdmIpcError('MDM ipc.json contains an empty token.', 'ipc_unavailable', false);
  }
  return { port, token, mtimeMs: st.mtimeMs };
}

export { killProcessTree };

/** @type {MdmCliExecFileFn} */
const defaultCliExecFile = (file, args, options) =>
  execFileAsync(file, args, { ...options, shell: false, encoding: 'utf8' }).then((res) => ({
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  }));

/**
 * Native `node:net` TCP JSON-line IPC client for Mister Download Manager's Automation API.
 */
export class MdmIpcClient {
  /**
   * @param {MdmIpcClientOptions} options
   */
  constructor(options) {
    this._dataDir = path.resolve(options.dataDir);
    this._timeoutMs = options.timeoutMs ?? DEFAULT_IPC_TIMEOUT_MS;
    this._maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this._busyRetryDelaysMs = options.busyRetryDelaysMs ?? DEFAULT_BUSY_RETRY_DELAYS_MS;
    this._jitter = options.jitter ?? true;
    /** @type {MdmIpcEndpoint | null} */
    this._cachedEndpoint = null;
  }

  /** @returns {string} */
  get dataDir() {
    return this._dataDir;
  }

  /**
   * Clears the cached `ipc.json` endpoint so the next request re-reads it from disk.
   */
  invalidateEndpointCache() {
    this._cachedEndpoint = null;
  }

  /**
   * Loads `{ port, token, mtimeMs }` from `<dataDir>/ipc.json`, using the cached value
   * unless `forceReload` is true.
   *
   * @param {boolean} [forceReload=false]
   * @returns {Promise<MdmIpcEndpoint>}
   */
  async _loadEndpoint(forceReload = false) {
    if (!forceReload && this._cachedEndpoint) {
      return this._cachedEndpoint;
    }
    try {
      const ep = await readIpcEndpoint(this._dataDir);
      this._cachedEndpoint = ep;
      return ep;
    } catch (err) {
      this._cachedEndpoint = null;
      if (err instanceof MdmIpcError) throw err;
      const e = /** @type {NodeJS.ErrnoException} */ (err);
      throw new MdmIpcError(
        `Failed to load MDM ipc.json (${e?.code || e?.message || 'unknown error'}).`,
        'ipc_unavailable',
        true
      );
    }
  }

  /**
   * Sends a single newline-delimited JSON request to `127.0.0.1:<port>` and reads one response line.
   *
   * @param {MdmIpcEndpoint} endpoint
   * @param {Record<string, unknown>} payload
   * @param {{ allowEof?: boolean, timeoutMs?: number }} [opts]
   * @returns {Promise<string | null>}
   */
  _sendRawOnce(endpoint, payload, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? this._timeoutMs;
    const allowEof = Boolean(opts.allowEof);
    const wireLine = `${JSON.stringify({ ...payload, token: endpoint.token })}\n`;

    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {Buffer[]} */
      const chunks = [];
      let totalBytes = 0;

      const socket = net.createConnection({ host: '127.0.0.1', port: endpoint.port });

      /**
       * @param {Error} err
       */
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };

      /**
       * @param {string | null} line
       */
      const succeed = (line) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(line);
      };

      const timer = setTimeout(() => {
        fail(new MdmIpcError(`MDM IPC request timed out after ${timeoutMs}ms.`, 'timeout', true));
      }, timeoutMs);
      timer.unref?.();

      socket.once('connect', () => {
        socket.write(wireLine, 'utf8');
      });

      socket.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const nlIdx = buf.indexOf(0x0a); // '\n'
        if (nlIdx !== -1) {
          const piece = buf.subarray(0, nlIdx);
          totalBytes += piece.length;
          if (totalBytes > this._maxLineBytes) {
            fail(
              new MdmIpcError(
                `MDM IPC response exceeded ${this._maxLineBytes} byte limit.`,
                'oversized_response',
                false
              )
            );
            return;
          }
          chunks.push(piece);
          const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
          succeed(line);
          return;
        }

        totalBytes += buf.length;
        if (totalBytes > this._maxLineBytes) {
          fail(
            new MdmIpcError(`MDM IPC response exceeded ${this._maxLineBytes} byte limit.`, 'oversized_response', false)
          );
          return;
        }
        chunks.push(buf);
      });

      socket.once('end', () => {
        if (settled) return;
        if (totalBytes > 0) {
          const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
          succeed(line);
          return;
        }
        if (allowEof) {
          succeed(null);
          return;
        }
        fail(new MdmIpcError('MDM IPC connection closed without a response.', 'connection_closed', true));
      });

      socket.once('error', (err) => {
        const e = /** @type {NodeJS.ErrnoException} */ (err);
        if (allowEof && (e.code === 'ECONNRESET' || e.code === 'EPIPE')) {
          succeed(null);
          return;
        }
        if (e.code === 'ECONNREFUSED') {
          fail(
            new MdmIpcError(`MDM IPC connection refused on 127.0.0.1:${endpoint.port}.`, 'connection_refused', true)
          );
          return;
        }
        fail(
          new MdmIpcError(
            scrubToken(`MDM IPC socket error: ${e.message || e.code || 'unknown'}`, endpoint.token),
            e.code || 'socket_error',
            true
          )
        );
      });
    });
  }

  /**
   * Parses a single IPC response line and maps raw MDM errors into typed `MdmIpcError`s.
   *
   * @param {string} rawLine
   * @param {string} token
   * @returns {unknown}
   */
  _parseResponseLine(rawLine, token) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      throw new MdmIpcError('MDM IPC returned an empty response.', 'invalid_response', false);
    }
    if (trimmed === 'denied' || trimmed === '"denied"') {
      throw new MdmIpcError('MDM IPC rejected the request token (denied).', 'denied', true);
    }
    if (trimmed === 'busy' || trimmed === '"busy"') {
      throw new MdmIpcError('MDM IPC is temporarily busy.', 'busy', true);
    }

    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new MdmIpcError(
        scrubToken(`MDM IPC returned non-JSON response: ${trimmed.slice(0, 120)}`, token),
        'invalid_response',
        false
      );
    }

    if (parsed === 'denied') {
      throw new MdmIpcError('MDM IPC rejected the request token (denied).', 'denied', true);
    }
    if (parsed === 'busy') {
      throw new MdmIpcError('MDM IPC is temporarily busy.', 'busy', true);
    }

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = /** @type {Record<string, unknown>} */ (parsed);
      if (obj.busy === true) {
        throw new MdmIpcError('MDM IPC is temporarily busy.', 'busy', true);
      }
      if (typeof obj.error === 'string' && obj.error.length > 0) {
        const errCode = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : 'mdm_error';
        const retryable = errCode === 'busy' || errCode === 'denied';
        throw new MdmIpcError(scrubToken(obj.error, token), errCode, retryable);
      }
    }

    return parsed;
  }

  /**
   * Sends a structured command to MDM with automatic `ipc.json` refresh on `denied` / `ECONNREFUSED`
   * and jittered exponential backoff on `busy` responses.
   *
   * @param {Record<string, unknown>} payload
   * @param {{ allowEof?: boolean, timeoutMs?: number }} [opts]
   * @returns {Promise<unknown>}
   */
  async send(payload, opts = {}) {
    let refreshedEndpoint = false;
    let busyAttempt = 0;

    while (true) {
      const endpoint = await this._loadEndpoint(false);
      try {
        const rawLine = await this._sendRawOnce(endpoint, payload, opts);
        if (rawLine === null && opts.allowEof) {
          return { ok: true };
        }
        return this._parseResponseLine(rawLine ?? '', endpoint.token);
      } catch (err) {
        const ipcErr =
          err instanceof MdmIpcError
            ? err
            : new MdmIpcError(scrubToken(err instanceof Error ? err.message : String(err), endpoint.token), 'unknown');

        // Refresh ipc.json once if MDM restarted and rotated port or token.
        if (!refreshedEndpoint && (ipcErr.code === 'denied' || ipcErr.code === 'connection_refused')) {
          refreshedEndpoint = true;
          this.invalidateEndpointCache();
          let nextEndpoint;
          try {
            nextEndpoint = await this._loadEndpoint(true);
          } catch {
            throw ipcErr;
          }
          if (
            nextEndpoint.port !== endpoint.port ||
            nextEndpoint.token !== endpoint.token ||
            nextEndpoint.mtimeMs !== endpoint.mtimeMs
          ) {
            continue;
          }
          throw ipcErr;
        }

        // Retry with short jittered backoff when MDM responds `busy`.
        if (ipcErr.code === 'busy' && busyAttempt < this._busyRetryDelaysMs.length) {
          const baseDelay = this._busyRetryDelaysMs[busyAttempt];
          busyAttempt += 1;
          const jitter = this._jitter ? Math.floor(Math.random() * Math.max(10, Math.round(baseDelay * 0.25))) : 0;
          await new Promise((resolve) => {
            const t = setTimeout(resolve, baseDelay + jitter);
            t.unref?.();
          });
          continue;
        }

        throw ipcErr;
      }
    }
  }

  /**
   * Enables or disables MDM's Automation API (`{"api": true|false}`).
   *
   * @param {boolean} enabled
   * @returns {Promise<{ api: boolean }>}
   */
  async setApiEnabled(enabled) {
    const res = /** @type {Record<string, unknown>} */ (await this.send({ api: Boolean(enabled) }));
    return { api: typeof res?.api === 'boolean' ? res.api : Boolean(enabled) };
  }

  /**
   * Queries MDM's full download list, speed, queues, categories, and free disk bytes.
   *
   * @returns {Promise<MdmListAnswer>}
   */
  async list() {
    const res = /** @type {Record<string, unknown>} */ (await this.send({ query: 'list' }));
    return {
      downloads: Array.isArray(res?.downloads) ? /** @type {MdmDownloadItem[]} */ (res.downloads) : [],
      speed: typeof res?.speed === 'number' && Number.isFinite(res.speed) ? res.speed : 0,
      queues: Array.isArray(res?.queues) ? res.queues.map(String) : [],
      categories: Array.isArray(res?.categories) ? res.categories.map(String) : [],
      free: typeof res?.free === 'number' && Number.isFinite(res.free) ? res.free : 0,
    };
  }

  /**
   * Adds a download URL to MDM with an idempotency `id` and `silent: true`.
   * Intentionally excludes `cookies` and rejects CRLF/NUL characters in header/metadata fields.
   *
   * @param {MdmAddParams} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async add(params) {
    if (!params || typeof params.url !== 'string' || !params.url.trim()) {
      throw new MdmIpcError('Download URL must be a non-empty string.', 'invalid_argument', false);
    }

    const url = params.url.trim();
    assertNoControlChars('url', url);

    const reqId =
      typeof params.id === 'string' && params.id.trim() && params.id.trim().length <= 64
        ? params.id.trim()
        : crypto.randomUUID();
    assertNoControlChars('id', reqId);

    /** @type {Record<string, unknown>} */
    const payload = {
      id: reqId,
      url,
      silent: params.silent !== false,
    };

    /** @type {Array<'dir' | 'name' | 'category' | 'queue' | 'checksum' | 'referer' | 'user_agent'>} */
    const stringFields = ['dir', 'name', 'category', 'queue', 'checksum', 'referer', 'user_agent'];
    for (const key of stringFields) {
      const val = params[key];
      if (val !== undefined && val !== null && val !== '') {
        if (typeof val !== 'string') {
          throw new MdmIpcError(`Field "${key}" must be a string.`, 'invalid_argument', false);
        }
        assertNoControlChars(key, val);
        payload[key] = val;
      }
    }

    if (params.later !== undefined) {
      payload.later = Boolean(params.later);
    }

    const res = await this.send(payload);
    return res && typeof res === 'object' ? /** @type {Record<string, unknown>} */ (res) : { ok: true };
  }

  /**
   * Performs a batch action (`pause`, `start`, `remove`, `delete`) on download IDs.
   *
   * @param {'pause' | 'start' | 'remove' | 'delete'} action
   * @param {number[]} ids
   * @returns {Promise<MdmActionResult>}
   */
  async act(action, ids) {
    const allowed = new Set(['pause', 'start', 'remove', 'delete']);
    if (!allowed.has(action)) {
      throw new MdmIpcError(`Unsupported download action "${action}".`, 'invalid_argument', false);
    }
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new MdmIpcError('Download action requires at least one numeric ID.', 'invalid_argument', false);
    }
    const cleanIds = ids.map((id) => {
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) {
        throw new MdmIpcError(`Invalid download ID "${String(id)}".`, 'invalid_argument', false);
      }
      return id;
    });

    const res = /** @type {Record<string, unknown>} */ (await this.send({ action, ids: cleanIds }));
    return {
      done: Array.isArray(res?.done) ? res.done.filter((n) => typeof n === 'number') : [],
      skipped: Array.isArray(res?.skipped)
        ? res.skipped
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({
              id: Number(/** @type {Record<string, unknown>} */ (item).id),
              why: String(/** @type {Record<string, unknown>} */ (item).why ?? ''),
            }))
        : [],
    };
  }

  /**
   * Starts or stops an MDM download queue (`start_queue` / `stop_queue`).
   *
   * @param {'start_queue' | 'stop_queue'} action
   * @param {string} [queue]
   * @returns {Promise<MdmActionResult>}
   */
  async queueControl(action, queue) {
    if (action !== 'start_queue' && action !== 'stop_queue') {
      throw new MdmIpcError(`Unsupported queue action "${action}".`, 'invalid_argument', false);
    }
    /** @type {Record<string, unknown>} */
    const payload = { action };
    if (queue !== undefined && queue !== null && queue !== '') {
      assertNoControlChars('queue', String(queue));
      payload.queue = String(queue);
    }
    const res = /** @type {Record<string, unknown>} */ (await this.send(payload));
    return {
      done: Array.isArray(res?.done) ? res.done.filter((n) => typeof n === 'number') : [],
      skipped: Array.isArray(res?.skipped)
        ? res.skipped
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({
              id: Number(/** @type {Record<string, unknown>} */ (item).id),
              why: String(/** @type {Record<string, unknown>} */ (item).why ?? ''),
            }))
        : [],
    };
  }

  /**
   * Sends graceful shutdown (`{"exit": true}`) with an idempotency `id`.
   *
   * @param {number} [timeoutMs=3000]
   * @returns {Promise<void>}
   */
  async requestExit(timeoutMs = 3_000) {
    await this.send({ id: crypto.randomUUID(), exit: true }, { allowEof: true, timeoutMs });
  }
}

/**
 * Bounded and streaming JSON CLI runner for `misterdownloadmanager-cli --json`.
 */
export class MdmCliClient {
  /**
   * @param {MdmCliClientOptions} options
   */
  constructor(options) {
    this._cliBin = options.cliBin;
    this._dataDir = path.resolve(options.dataDir);
    this._execFile = options.execFileFn ?? defaultCliExecFile;
    this._spawn = options.spawnFn ?? spawn;
    this._killTree = options.killTreeFn ?? killProcessTree;
    this._timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    this._maxBuffer = options.maxBuffer ?? DEFAULT_CLI_MAX_BUFFER;
    this._defaultVideoTimeoutMs = options.defaultVideoTimeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS;
    /** @type {Set<import('node:child_process').ChildProcess>} */
    this._activeChildren = new Set();
    /** @type {Set<Promise<void>>} */
    this._pendingKills = new Set();
  }

  /**
   * Resolves the CLI binary path or throws if unavailable.
   *
   * @returns {string}
   */
  _resolveCliBin() {
    const bin = typeof this._cliBin === 'function' ? this._cliBin() : this._cliBin;
    if (!bin || typeof bin !== 'string') {
      throw new Error(
        'Mister Download Manager CLI binary (misterdownloadmanager-cli) is not installed or unavailable.'
      );
    }
    return bin;
  }

  /**
   * Builds isolated environment variables for CLI invocations.
   *
   * @returns {NodeJS.ProcessEnv}
   */
  _buildEnv() {
    const allowed = new Set([
      'PATH',
      'Path',
      'PATHEXT',
      'HOME',
      'USERPROFILE',
      'HOMEDRIVE',
      'HOMEPATH',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
      'TMPDIR',
      'LANG',
      'LC_ALL',
      'LC_CTYPE',
      'SYSTEMROOT',
      'SystemRoot',
      'WINDIR',
      'ComSpec',
      'COMSPEC',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramData',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'XDG_RUNTIME_DIR',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'NODE_EXTRA_CA_CERTS',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
      'TZ',
    ]);
    /** @type {NodeJS.ProcessEnv} */
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && allowed.has(k)) env[k] = v;
    }
    env.MDM_DATA_DIR = this._dataDir;
    return env;
  }

  /**
   * Runs a bounded short-lived CLI command and returns raw stdout/stderr.
   *
   * @param {string[]} args
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ stdout: string, stderr: string }>}
   */
  async _runBounded(args, opts = {}) {
    const cliBin = this._resolveCliBin();
    return this._execFile(cliBin, ['--json', ...args], {
      timeout: opts.timeoutMs ?? this._timeoutMs,
      windowsHide: true,
      maxBuffer: this._maxBuffer,
      env: this._buildEnv(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  /**
   * Parses a single JSON object from CLI stdout (tolerating surrounding whitespace or trailing log lines).
   *
   * @param {string} stdout
   * @param {string} commandName
   * @returns {Record<string, unknown>}
   */
  _parseSingleJson(stdout, commandName) {
    const trimmed = String(stdout ?? '').trim();
    if (!trimmed) {
      throw new Error(`MDM CLI "${commandName}" returned empty output.`);
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = /** @type {Record<string, unknown>} */ (parsed);
        if (typeof obj.error === 'string' && obj.error) {
          throw new Error(obj.error);
        }
        return obj;
      }
    } catch (err) {
      if (err instanceof Error && !(err instanceof SyntaxError)) throw err;
    }

    // Fallback: parse last valid JSON object line if multiple lines were emitted.
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = /** @type {Record<string, unknown>} */ (parsed);
          if (typeof obj.error === 'string' && obj.error) {
            throw new Error(obj.error);
          }
          return obj;
        }
      } catch (err) {
        if (err instanceof Error && !(err instanceof SyntaxError)) throw err;
      }
    }

    throw new Error(`MDM CLI "${commandName}" returned invalid JSON output.`);
  }

  /**
   * Inspects a single video URL via `misterdownloadmanager-cli --json video-info`.
   *
   * @param {string} url
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<{ title: string, choices: unknown[], subtitles: unknown[], declared: unknown }>}
   */
  async videoInfo(url, opts = {}) {
    assertSafeCliArg('url', url);
    const { stdout } = await this._runBounded(['video-info', '--', url], opts);
    const obj = this._parseSingleJson(stdout, 'video-info');
    return {
      title: typeof obj.title === 'string' ? obj.title : '',
      choices: Array.isArray(obj.choices) ? obj.choices : [],
      subtitles: Array.isArray(obj.subtitles) ? obj.subtitles : [],
      declared: obj.declared ?? null,
    };
  }

  /**
   * Inspects a playlist URL via `misterdownloadmanager-cli --json playlist-info` (bounded `count <= 50`).
   *
   * @param {string} url
   * @param {{ from?: number, count?: number, signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async playlistInfo(url, opts = {}) {
    assertSafeCliArg('url', url);
    /** @type {string[]} */
    const args = ['playlist-info'];
    if (opts.from !== undefined) {
      const from = Math.floor(Number(opts.from));
      if (!Number.isFinite(from) || from < 1) {
        throw new Error('Playlist "from" must be an integer >= 1.');
      }
      args.push(`--from=${from}`);
    }
    const rawCount = opts.count === undefined ? 20 : Math.floor(Number(opts.count));
    if (!Number.isFinite(rawCount) || rawCount < 1 || rawCount > MAX_PLAYLIST_COUNT) {
      throw new Error(`Playlist "count" must be between 1 and ${MAX_PLAYLIST_COUNT}.`);
    }
    args.push(`--count=${rawCount}`);
    args.push('--', url);

    const { stdout } = await this._runBounded(args, opts);
    const trimmed = String(stdout ?? '').trim();
    if (!trimmed) return [];

    // Support either a JSON array or NDJSON lines.
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed)
          ? parsed.filter((x) => x && typeof x === 'object').slice(0, MAX_PLAYLIST_COUNT)
          : [];
      } catch {
        // Fall through to NDJSON line-by-line parsing if trailing logs are present.
      }
    }

    /** @type {Array<Record<string, unknown>>} */
    const entries = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = /** @type {Record<string, unknown>} */ (parsed);
        if (typeof obj.error === 'string' && obj.error) {
          throw new Error(obj.error);
        }
        entries.push(obj);
        if (entries.length >= MAX_PLAYLIST_COUNT) break;
      }
    }
    return entries;
  }

  /**
   * Inspects a `magnet:` link or local `.torrent` file via `misterdownloadmanager-cli --json torrent-info`.
   *
   * @param {string} source
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<{ name: string, info_hash: string, size: number, files: unknown[] }>}
   */
  async torrentInfo(source, opts = {}) {
    assertSafeCliArg('source', source);
    const { stdout } = await this._runBounded(['torrent-info', '--', source], opts);
    const obj = this._parseSingleJson(stdout, 'torrent-info');
    return {
      name: typeof obj.name === 'string' ? obj.name : '',
      info_hash: typeof obj.info_hash === 'string' ? obj.info_hash : '',
      size: typeof obj.size === 'number' && Number.isFinite(obj.size) ? obj.size : 0,
      files: Array.isArray(obj.files) ? obj.files : [],
    };
  }

  /**
   * Runs operator-only helper maintenance (`yt-dlp` / `ffmpeg` update).
   *
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<{ ok: boolean, output: string, details: Record<string, unknown> | null }>}
   */
  async updateHelpers(opts = {}) {
    const { stdout, stderr } = await this._runBounded(['update-helpers'], {
      timeoutMs: opts.timeoutMs ?? DEFAULT_HELPERS_TIMEOUT_MS,
      signal: opts.signal,
    });
    const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
    /** @type {Record<string, unknown> | null} */
    let details = null;
    try {
      details = this._parseSingleJson(stdout, 'update-helpers');
    } catch {
      // Non-JSON status output from update-helpers is still valid.
    }
    return { ok: true, output: combined, details };
  }

  /**
   * Downloads video, audio, or subtitles via `misterdownloadmanager-cli --json video-get`,
   * streaming NDJSON progress events and enforcing timeout / `AbortSignal` / `tree-kill` cleanup.
   *
   * @param {string} url
   * @param {MdmVideoGetOptions} [opts]
   * @param {MdmVideoGetCallbacks} [callbacks]
   * @returns {Promise<Record<string, unknown>>}
   */
  async videoGet(url, opts = {}, callbacks = {}) {
    assertSafeCliArg('url', url);
    const cliBin = this._resolveCliBin();

    /** @type {string[]} */
    const args = ['--json', 'video-get'];
    if (opts.quality) {
      assertSafeCliArg('quality', opts.quality);
      args.push(`--quality=${opts.quality}`);
    }
    if (opts.format) {
      assertSafeCliArg('format', opts.format);
      args.push(`--format=${opts.format}`);
    }
    if (opts.dir) {
      assertSafeCliArg('dir', opts.dir);
      args.push(`--dir=${opts.dir}`);
    }
    if (opts.name) {
      if (
        typeof opts.name !== 'string' ||
        /[\x00-\x1f\x7f/\\:]/.test(opts.name) ||
        opts.name.startsWith('-') ||
        opts.name.includes('..')
      ) {
        throw new Error('Invalid name: leading dashes, path separators, "..", and control characters are not allowed.');
      }
      args.push(`--name=${opts.name}`);
    }
    if (opts.subs) {
      assertSafeCliArg('subs', opts.subs);
      args.push(`--subs=${opts.subs}`);
    }
    if (opts.auto_subs) {
      args.push('--auto-subs');
    }
    if (opts.embed_subs) {
      args.push('--embed-subs');
    }
    if (opts.split_chapters) {
      args.push('--split-chapters');
    }
    if (opts.container) {
      if (opts.container !== 'mp4' && opts.container !== 'mkv') {
        throw new Error('Container must be "mp4" or "mkv".');
      }
      args.push(`--container=${opts.container}`);
    }
    args.push('--', url);

    const requestedTimeout = callbacks.timeoutMs ?? this._defaultVideoTimeoutMs;
    const timeoutMs = Math.max(1_000, Math.min(MAX_VIDEO_TIMEOUT_MS, Math.floor(requestedTimeout)));

    if (callbacks.signal?.aborted) {
      throw new Error('Video download aborted before start.');
    }

    return new Promise((resolve, reject) => {
      const child = this._spawn(cliBin, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this._buildEnv(),
      });
      this._activeChildren.add(child);
      processRegistry.registerChild(child, { name: cliBin, label: 'mdm-cli' });

      let settled = false;
      let stdoutBuf = '';
      let stderrTail = '';
      /** @type {Record<string, unknown> | null} */
      let doneEvent = null;
      /** @type {string | null} */
      let errorEventMsg = null;

      /**
       * @param {() => void} finishFn
       */
      const cleanup = (finishFn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (callbacks.signal) {
          callbacks.signal.removeEventListener('abort', onAbort);
        }
        this._activeChildren.delete(child);
        finishFn();
      };

      const terminateChild = () => {
        if (child.pid) {
          const killPromise = this._killTree(child.pid)
            .catch(() => {})
            .finally(() => {
              this._pendingKills.delete(killPromise);
            });
          this._pendingKills.add(killPromise);
        } else {
          try {
            child.kill();
          } catch {
            // Ignore.
          }
        }
      };

      const onAbort = () => {
        terminateChild();
        cleanup(() => reject(new Error('Video download aborted.')));
      };

      if (callbacks.signal) {
        callbacks.signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        terminateChild();
        cleanup(() => reject(new Error(`Video download timed out after ${timeoutMs}ms.`)));
      }, timeoutMs);
      timer.unref?.();

      /**
       * @param {string} rawLine
       */
      const handleLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        /** @type {unknown} */
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const event = /** @type {Record<string, unknown>} */ (parsed);

        const eventType =
          typeof event.event === 'string' ? event.event : typeof event.type === 'string' ? event.type : '';
        if (eventType === 'done' || event.done === true || typeof event.path === 'string') {
          doneEvent = event;
        } else if (eventType === 'error' || (typeof event.error === 'string' && event.error)) {
          errorEventMsg = String(event.error || event.message || 'MDM video-get failed.');
        }

        if (callbacks.onProgress) {
          try {
            callbacks.onProgress(event);
          } catch {
            // Do not let progress callback errors crash the stream.
          }
        }
      };

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      child.stdout?.on('data', (chunk) => {
        stdoutBuf += stdoutDecoder.write(Buffer.from(chunk));
        if (stdoutBuf.length > MAX_STDOUT_LINE_BYTES) {
          const lastNl = stdoutBuf.lastIndexOf('\n');
          if (lastNl === -1) {
            stdoutBuf = stdoutBuf.slice(-4096);
          }
        }
        let nlIdx = stdoutBuf.indexOf('\n');
        while (nlIdx !== -1) {
          const line = stdoutBuf.slice(0, nlIdx);
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          handleLine(line);
          nlIdx = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr?.on('data', (chunk) => {
        stderrTail = (stderrTail + stderrDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))).slice(
          -4096
        );
      });

      child.once('error', (err) => {
        cleanup(() => reject(new Error(`Failed to spawn MDM CLI: ${err.message}`)));
      });

      child.once('close', (code, signal) => {
        stdoutBuf += stdoutDecoder.end();
        stderrTail = (stderrTail + stderrDecoder.end()).slice(-4096);
        if (stdoutBuf.trim()) {
          handleLine(stdoutBuf);
          stdoutBuf = '';
        }
        if (errorEventMsg) {
          cleanup(() => reject(new Error(redactInlineCredentials(errorEventMsg ?? 'MDM video-get failed.'))));
          return;
        }
        if (code !== 0) {
          const detail = stderrTail.trim() ? `: ${redactInlineCredentials(stderrTail.trim()).slice(0, 300)}` : '';
          cleanup(() =>
            reject(new Error(`MDM video-get exited with code=${code ?? 'null'} signal=${signal ?? 'none'}${detail}`))
          );
          return;
        }
        cleanup(() => resolve(doneEvent ?? { ok: true }));
      });
    });
  }

  /**
   * Returns the number of currently active streaming CLI child processes.
   *
   * @returns {number}
   */
  getActiveProcessCount() {
    return this._activeChildren.size;
  }

  /**
   * Terminates all active streaming CLI child process trees via `tree-kill`.
   *
   * @returns {Promise<void>}
   */
  async stopActiveProcesses() {
    const children = [...this._activeChildren];
    this._activeChildren.clear();
    await Promise.all([
      ...children.map(async (child) => {
        if (child.pid) {
          await this._killTree(child.pid).catch(() => {});
        } else {
          try {
            child.kill();
          } catch {
            // Ignore already-exited child.
          }
        }
      }),
      ...[...this._pendingKills],
    ]);
  }
}
