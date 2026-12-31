// @ts-check
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { lstat, readFile, realpath, stat, unlink } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from './force-stop.js';
import { createNdjsonParser, writeNdjson } from './ndjson-ipc.js';
import { buildScrubbedEnv } from './preset-runner.js';
import { ALL_WORKER_CAPABILITIES, readWorkerPolicy } from './startup-installer.js';

export const CONTROL_FRAME_MAX_BYTES = 64 * 1024;
export const PTY_CHUNK_MAX_BYTES = 16 * 1024;
export const PTY_COALESCE_MS = 16;
export const DEFAULT_WATCHDOG_INTERVAL_MS = 2_000;
const EXEC_OUTPUT_MAX_BYTES = 256 * 1024;
const AUTH_CHALLENGE_TIMEOUT_MS = 5_000;

export const VALID_WIN32_PIPE_RE = /^\\\\\.\\pipe\\local-mcp-elevated-[0-9a-f]{32}$/;
export const VALID_POSIX_SOCK_RE = /local-mcp-elevated-[0-9a-f]{32}\.sock$/;
const SECRET_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_CAPABILITIES = new Set(ALL_WORKER_CAPABILITIES);

/**
 * Computes a domain-separated HMAC-SHA256 hex digest for mutual elevated-worker pipe auth.
 *
 * @param {string} secret
 * @param {'server' | 'client'} role
 * @param {string} clientNonce
 * @param {string} serverNonce
 * @returns {string}
 */
export function computeWorkerAuthHmac(secret, role, clientNonce, serverNonce) {
  return crypto
    .createHmac('sha256', String(secret))
    .update(`local-mcp-elevated-${role}-v1:${clientNonce}:${serverNonce}`, 'utf8')
    .digest('hex');
}

/**
 * Constant-time comparison of two secret/proof strings using equal-length SHA-256 digests.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqualString(a, b) {
  const ha = crypto
    .createHash('sha256')
    .update(String(a ?? ''), 'utf8')
    .digest();
  const hb = crypto
    .createHash('sha256')
    .update(String(b ?? ''), 'utf8')
    .digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Performs a server-authenticating mutual HMAC challenge-response over an already connected socket.
 * The worker sends only a random `clientNonce` first and refuses to send any auth proof until
 * the connected peer proves knowledge of `secret` for that exact `clientNonce`.
 *
 * @param {net.Socket} socket
 * @param {string} secret
 * @param {number} [timeoutMs]
 * @returns {Promise<{ clientNonce: string, serverNonce: string, clientProof: string, remainder: Buffer | null }>}
 */
async function performMutualAuthChallenge(socket, secret, timeoutMs = AUTH_CHALLENGE_TIMEOUT_MS) {
  const clientNonce = crypto.randomBytes(32).toString('hex');
  /** @type {Buffer} */
  let rawBuf = Buffer.alloc(0);

  return await new Promise((resolve, reject) => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout>} */
    const timer = setTimeout(() => {
      finish(() => reject(new Error('Elevated worker server-auth challenge timed out.')));
    }, timeoutMs);

    /** @param {() => void} fn */
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      socket.removeListener('end', onEnd);
      socket.removeListener('error', onError);
      fn();
    };

    const onClose = () => finish(() => reject(new Error('Pipe closed during server-auth challenge.')));
    const onEnd = () => finish(() => reject(new Error('Pipe ended during server-auth challenge.')));
    const onError = (/** @type {Error} */ err) =>
      finish(() => reject(new Error(`Pipe error during server-auth challenge: ${err.message}`)));

    const onData = (/** @type {Buffer | string} */ chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, buf]) : buf;
      const nlIdx = rawBuf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (rawBuf.length > CONTROL_FRAME_MAX_BYTES) {
          finish(() => reject(new Error('Server-auth challenge frame exceeds 64 KB limit.')));
        }
        return;
      }
      if (nlIdx > CONTROL_FRAME_MAX_BYTES) {
        finish(() => reject(new Error('Server-auth challenge frame exceeds 64 KB limit.')));
        return;
      }
      const rawLine = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
      const remSlice = rawBuf.subarray(nlIdx + 1);
      const remainder = remSlice.length > 0 ? Buffer.from(remSlice) : null;

      /** @type {Record<string, unknown> | null} */
      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        finish(() => reject(new Error('Invalid JSON during server-auth challenge.')));
        return;
      }
      const params =
        msg && msg.method === 'auth.challenge' && msg.params && typeof msg.params === 'object'
          ? /** @type {Record<string, unknown>} */ (msg.params)
          : null;
      const serverNonce = typeof params?.serverNonce === 'string' ? params.serverNonce : '';
      const serverProof = typeof params?.serverProof === 'string' ? params.serverProof : '';
      if (!SECRET_HEX_RE.test(serverNonce) || !SECRET_HEX_RE.test(serverProof)) {
        finish(() => reject(new Error('Server failed mutual auth challenge: missing or malformed challenge proof.')));
        return;
      }
      const expectedProof = computeWorkerAuthHmac(secret, 'server', clientNonce, serverNonce);
      if (!timingSafeEqualString(serverProof, expectedProof)) {
        finish(() => reject(new Error('Server failed mutual auth challenge: invalid HMAC proof.')));
        return;
      }
      const clientProof = computeWorkerAuthHmac(secret, 'client', clientNonce, serverNonce);
      finish(() => resolve({ clientNonce, serverNonce, clientProof, remainder }));
    };

    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('end', onEnd);
    socket.once('error', onError);

    if (!writeNdjson(socket, { jsonrpc: '2.0', method: 'auth.hello', params: { clientNonce } })) {
      finish(() => reject(new Error('Failed to send auth.hello frame on connected pipe.')));
    }
  });
}

/**
 * @typedef {Object} WorkerBootstrapPayload
 * @property {string} pipeName
 * @property {string} secret
 * @property {number} parentPid
 * @property {number} expiresAt
 */

/**
 * Validates a pipe/socket path against the strict `local-mcp-elevated-<32-hex>` pattern.
 *
 * @param {string} pipeName
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function isValidWorkerPipeName(pipeName, platform = process.platform) {
  if (typeof pipeName !== 'string' || !pipeName) return false;
  if (platform === 'win32') {
    return VALID_WIN32_PIPE_RE.test(pipeName);
  }
  return VALID_WIN32_PIPE_RE.test(pipeName) || VALID_POSIX_SOCK_RE.test(pipeName);
}

/**
 * Reads, validates, and immediately unlinks a bootstrap payload file.
 *
 * @param {string} bootstrapPath
 * @param {{ now?: () => number, platform?: NodeJS.Platform }} [opts]
 * @returns {Promise<WorkerBootstrapPayload>}
 */
export async function readAndUnlinkBootstrap(bootstrapPath, opts = {}) {
  const now = opts.now ?? (() => Date.now());
  const platform = opts.platform ?? process.platform;
  /** @type {string} */
  let raw;
  try {
    raw = (await readFile(bootstrapPath, 'utf8')).replace(/^\uFEFF/, '').trim();
  } finally {
    await unlink(bootstrapPath).catch(() => {});
  }
  if (!raw) {
    throw new Error('Bootstrap file is empty.');
  }
  const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
  const pipeName = typeof parsed.pipeName === 'string' ? parsed.pipeName : '';
  const secret = typeof parsed.secret === 'string' ? parsed.secret : '';
  const parentPid = typeof parsed.parentPid === 'number' ? parsed.parentPid : NaN;
  const expiresAt = typeof parsed.expiresAt === 'number' ? parsed.expiresAt : NaN;

  if (!isValidWorkerPipeName(pipeName, platform)) {
    throw new Error('Invalid elevated worker pipe name.');
  }
  if (!SECRET_HEX_RE.test(secret)) {
    throw new Error('Invalid elevated worker bootstrap secret format.');
  }
  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    throw new Error('Invalid elevated worker parent PID.');
  }
  if (!Number.isFinite(expiresAt) || expiresAt < now()) {
    throw new Error('Elevated worker bootstrap secret has expired.');
  }
  return { pipeName, secret, parentPid, expiresAt };
}

/**
 * Checks whether a parent PID is still alive (`false` only on `ESRCH`).
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function defaultIsParentAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ESRCH';
  }
}

/**
 * Verifies on Windows that a connected Named Pipe server matches `expectedPid` and `expectedNodePath`
 * using `koffi` (`GetNamedPipeServerProcessId` + `QueryFullProcessImageNameW`).
 *
 * @param {{ pipeHandle?: number | null, pipeName?: string, expectedPid: number, expectedNodePath: string, loadKoffiFn?: () => Promise<any>, platform?: NodeJS.Platform }} opts
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function verifyPipeServerPeer(opts) {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { ok: true };
  }
  let koffi;
  try {
    koffi = opts.loadKoffiFn ? await opts.loadKoffiFn() : await import('koffi');
    koffi = koffi?.default ?? koffi;
  } catch {
    return { ok: false, reason: 'koffi is unavailable for Windows Named Pipe peer verification.' };
  }
  if (!koffi || typeof koffi.load !== 'function') {
    return { ok: false, reason: 'Invalid koffi module for peer verification.' };
  }
  try {
    const kernel32 = koffi.load('kernel32.dll');
    const OpenProcess = kernel32.func('void* __stdcall OpenProcess(uint32, bool, uint32)');
    const QueryFullProcessImageNameW = kernel32.func(
      'bool __stdcall QueryFullProcessImageNameW(void*, uint32, uint16*, uint32*)'
    );
    const CloseHandle = kernel32.func('bool __stdcall CloseHandle(void*)');

    const GetNamedPipeServerProcessId = kernel32.func('bool __stdcall GetNamedPipeServerProcessId(void*, uint32*)');
    /** @type {unknown} */
    let verifyHandle = typeof opts.pipeHandle === 'number' && opts.pipeHandle > 0 ? opts.pipeHandle : null;
    let shouldCloseVerifyHandle = false;
    if (!verifyHandle && typeof opts.pipeName === 'string' && opts.pipeName) {
      const CreateFileW = kernel32.func(
        'void* __stdcall CreateFileW(str16, uint32, uint32, void*, uint32, uint32, void*)'
      );
      const FILE_READ_ATTRIBUTES = 0x0080;
      const GENERIC_READ = 0x80000000;
      const OPEN_EXISTING = 3;
      const isInvalidHandle = (/** @type {unknown} */ h) =>
        !h || h === -1 || h === -1n || (typeof h === 'bigint' && h === 0xffffffffffffffffn);
      let probe = CreateFileW(opts.pipeName, FILE_READ_ATTRIBUTES, 0, null, OPEN_EXISTING, 0, null);
      if (isInvalidHandle(probe)) {
        probe = CreateFileW(opts.pipeName, GENERIC_READ, 0, null, OPEN_EXISTING, 0, null);
      }
      if (!isInvalidHandle(probe)) {
        verifyHandle = probe;
        shouldCloseVerifyHandle = true;
      }
    }
    if (!verifyHandle) {
      return {
        ok: false,
        reason: 'Could not obtain a Windows Named Pipe handle to verify server PID.',
      };
    }
    try {
      const pidOut = [0];
      const okPid = Boolean(GetNamedPipeServerProcessId(verifyHandle, pidOut));
      if (!okPid || pidOut[0] !== opts.expectedPid) {
        return {
          ok: false,
          reason: `Named pipe server PID mismatch (expected ${opts.expectedPid}, got ${pidOut[0]}).`,
        };
      }
    } finally {
      if (shouldCloseVerifyHandle) {
        CloseHandle(verifyHandle);
      }
    }

    const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const procHandle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, opts.expectedPid);
    if (!procHandle) {
      return { ok: false, reason: `Could not open parent process ${opts.expectedPid} for executable verification.` };
    }
    try {
      const buf = new Uint16Array(1024);
      const sizeOut = [buf.length];
      const okPath = Boolean(QueryFullProcessImageNameW(procHandle, 0, buf, sizeOut));
      if (!okPath || sizeOut[0] <= 0) {
        return { ok: false, reason: 'Failed to query parent process executable path.' };
      }
      const actualPath = Buffer.from(buf.buffer, 0, sizeOut[0] * 2)
        .toString('utf16le')
        .toLowerCase();
      const expectedNorm = path.win32.resolve(opts.expectedNodePath).toLowerCase();
      if (path.win32.resolve(actualPath).toLowerCase() !== expectedNorm) {
        return {
          ok: false,
          reason: `Parent process executable mismatch (expected ${expectedNorm}, got ${actualPath}).`,
        };
      }
      return { ok: true };
    } finally {
      CloseHandle(procHandle);
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Creates a best-effort Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 * so all elevated child processes are automatically terminated if the worker exits abruptly.
 *
 * @param {() => Promise<any>} [loadKoffiFn]
 * @param {NodeJS.Platform} [platform]
 * @returns {Promise<{ assignPid: (pid: number | null | undefined) => void, close: () => void }>}
 */
export async function createWin32KillOnCloseJob(loadKoffiFn, platform = process.platform) {
  const noop = { assignPid: () => {}, close: () => {} };
  if (platform !== 'win32') return noop;
  let koffi;
  try {
    koffi = loadKoffiFn ? await loadKoffiFn() : await import('koffi');
    koffi = koffi?.default ?? koffi;
  } catch {
    return noop;
  }
  if (!koffi || typeof koffi.load !== 'function' || typeof koffi.struct !== 'function') {
    return noop;
  }
  try {
    const kernel32 = koffi.load('kernel32.dll');
    const CreateJobObjectW = kernel32.func('void* __stdcall CreateJobObjectW(void*, str16)');
    const SetInformationJobObject = kernel32.func('bool __stdcall SetInformationJobObject(void*, int, void*, uint32)');
    const AssignProcessToJobObject = kernel32.func('bool __stdcall AssignProcessToJobObject(void*, void*)');
    const OpenProcess = kernel32.func('void* __stdcall OpenProcess(uint32, bool, uint32)');
    const CloseHandle = kernel32.func('bool __stdcall CloseHandle(void*)');

    const job = CreateJobObjectW(null, null);
    if (!job) return noop;

    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (JobObjectExtendedLimitInformation = 9)
    // BasicLimitInformation.LimitFlags sits at byte offset 16 (4 x uint32/int64 alignment: 8+8 = 16).
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const infoBuf = Buffer.alloc(144);
    infoBuf.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
    const okInfo = Boolean(
      SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, infoBuf, infoBuf.length)
    );
    if (!okInfo) {
      CloseHandle(job);
      return noop;
    }

    let closed = false;
    const PROCESS_SET_QUOTA = 0x0100;
    const PROCESS_TERMINATE = 0x0001;
    return {
      assignPid(pid) {
        if (closed || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
        const proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid);
        if (!proc) return;
        try {
          AssignProcessToJobObject(job, proc);
        } finally {
          CloseHandle(proc);
        }
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          CloseHandle(job);
        } catch {
          // Ignore close error.
        }
      },
    };
  } catch {
    return noop;
  }
}

/**
 * Splits a string into UTF-8 chunks capped at `maxBytes` without splitting surrogate pairs.
 *
 * @param {string} text
 * @param {number} [maxBytes]
 * @returns {string[]}
 */
export function splitBoundedChunks(text, maxBytes = PTY_CHUNK_MAX_BYTES) {
  if (!text) return [];
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  /** @type {string[]} */
  const chunks = [];
  let start = 0;
  const approxChars = Math.max(64, Math.floor(maxBytes / 2));
  while (start < text.length) {
    let end = Math.min(text.length, start + approxChars);
    while (end > start + 1 && Buffer.byteLength(text.slice(start, end), 'utf8') > maxBytes) {
      end = start + Math.floor((end - start) / 2);
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * Creates an elevated worker runtime connected to a parent Named Pipe / Unix socket.
 *
 * @param {{
 *   bootstrapPath: string,
 *   scheduledTaskMode?: boolean,
 *   requireServerProof?: boolean,
 *   policyPath?: string,
 *   platform?: NodeJS.Platform,
 *   watchdogIntervalMs?: number,
 *   authChallengeTimeoutMs?: number,
 *   now?: () => number,
 *   isParentAliveFn?: (pid: number) => boolean,
 *   verifyPeerFn?: (opts: { pipeHandle?: number | null, pipeName?: string, expectedPid: number, expectedNodePath: string }) => Promise<{ ok: boolean, reason?: string }>,
 *   killTreeFn?: (pid: number) => Promise<void>,
 *   loadNodePtyFn?: () => Promise<any>,
 *   loadKoffiFn?: () => Promise<any>,
 *   handlers?: Record<string, (params: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<unknown>>,
 *   onExit?: (reason: string) => void,
 * }} options
 */
export async function createElevatedWorkerRuntime(options) {
  const platform = options.platform ?? process.platform;
  const scheduledTaskMode = Boolean(options.scheduledTaskMode);
  const requireServerProof = Boolean(options.requireServerProof || scheduledTaskMode);
  const isParentAliveFn = options.isParentAliveFn ?? defaultIsParentAlive;
  const killTreeFn = options.killTreeFn ?? ((pid) => killProcessTree(pid));
  const watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;

  /** @type {Set<string>} */
  let maxCapabilities = new Set(ALL_WORKER_CAPABILITIES);
  /** @type {string | null} */
  let expectedNodePath = null;

  if (scheduledTaskMode) {
    const policy = await readWorkerPolicy({ policyPath: options.policyPath });
    if (!policy) {
      throw new Error('Scheduled task mode requires a valid Admin-only worker-policy.json.');
    }
    maxCapabilities = new Set(policy.maxCapabilities);
    expectedNodePath = policy.nodePath;
  }

  const bootstrap = await readAndUnlinkBootstrap(options.bootstrapPath, {
    now: options.now,
    platform,
  });

  /** @type {Set<string>} */
  const activeCapabilities = new Set();
  /** @type {Map<string, Set<AbortController>>} */
  const activeInputControllers = new Map();
  /** @type {Promise<ReturnType<typeof import('../local-desktop/input-win32.js').createWin32InputBackend>> | null} */
  let win32InputPromise = null;
  const getWin32Input = () => {
    if (!win32InputPromise) {
      win32InputPromise = import('../local-desktop/input-win32.js').then((m) => m.createWin32InputBackend());
    }
    return win32InputPromise;
  };
  /** @type {Map<string, { id: string, pid: number | null, write: (data: string) => void, resize: (cols: number, rows: number) => void, kill: () => void, pendingOut: string, flushTimer: ReturnType<typeof setTimeout> | null, exited: boolean }>} */
  const ptySessions = new Map();
  const childJob = await createWin32KillOnCloseJob(options.loadKoffiFn, platform);
  let stopped = false;

  /**
   * Aborts one active elevated input request by `requestId`, or all active input requests when omitted.
   *
   * @param {string} [requestId]
   * @returns {number}
   */
  const cancelActiveInput = (requestId) => {
    if (requestId) {
      const set = activeInputControllers.get(requestId);
      if (!set || set.size === 0) return 0;
      activeInputControllers.delete(requestId);
      let count = 0;
      for (const ctrl of set) {
        ctrl.abort(new Error('Keyboard typing aborted.'));
        count += 1;
      }
      return count;
    }
    let count = 0;
    for (const [key, set] of activeInputControllers.entries()) {
      activeInputControllers.delete(key);
      for (const ctrl of set) {
        ctrl.abort(new Error('Keyboard typing aborted.'));
        count += 1;
      }
    }
    return count;
  };

  /** @type {net.Socket} */
  const socket = await new Promise((resolve, reject) => {
    const conn = net.createConnection(bootstrap.pipeName);
    const onErr = (/** @type {Error} */ err) => {
      conn.removeListener('connect', onConnect);
      reject(err);
    };
    const onConnect = () => {
      conn.removeListener('error', onErr);
      resolve(conn);
    };
    conn.once('error', onErr);
    conn.once('connect', onConnect);
  });

  // Verify the live Named Pipe handle when exposed by Node/libuv. Never open a separate
  // CreateFileW(pipeName) connection here (avoids TOCTOU against a racing pipe squatter);
  // when libuv does not expose a live Win32 HANDLE (fd === -1), mutual HMAC challenge-response
  // below proves the actual connected peer holds bootstrap.secret before any auth proof is sent.
  if (scheduledTaskMode && expectedNodePath) {
    const rawHandle = /** @type {{ _handle?: { fd?: number } }} */ (/** @type {unknown} */ (socket))._handle;
    const liveHandle = rawHandle && typeof rawHandle.fd === 'number' && rawHandle.fd > 0 ? rawHandle.fd : null;
    if (options.verifyPeerFn) {
      const peerRes = await options.verifyPeerFn({
        pipeHandle: liveHandle,
        expectedPid: bootstrap.parentPid,
        expectedNodePath,
      });
      if (!peerRes.ok) {
        socket.destroy();
        childJob.close();
        throw new Error(peerRes.reason || 'Peer verification failed for scheduled task worker.');
      }
    } else if (liveHandle !== null) {
      const peerRes = await verifyPipeServerPeer({
        pipeHandle: liveHandle,
        expectedPid: bootstrap.parentPid,
        expectedNodePath,
        loadKoffiFn: options.loadKoffiFn,
        platform,
      });
      if (!peerRes.ok) {
        socket.destroy();
        childJob.close();
        throw new Error(peerRes.reason || 'Peer verification failed for scheduled task worker.');
      }
    }
  }

  /** @type {{ clientProof: string, remainder: Buffer | null } | null} */
  let mutualAuth = null;
  if (requireServerProof) {
    try {
      const challengeRes = await performMutualAuthChallenge(
        socket,
        bootstrap.secret,
        options.authChallengeTimeoutMs ?? AUTH_CHALLENGE_TIMEOUT_MS
      );
      mutualAuth = { clientProof: challengeRes.clientProof, remainder: challengeRes.remainder };
    } catch (err) {
      socket.destroy();
      childJob.close();
      throw err;
    }
  }

  /** @param {Record<string, unknown>} msg */
  const sendFrame = (msg) => {
    if (stopped || socket.destroyed) return;
    writeNdjson(socket, msg);
  };

  /** @param {string} id */
  const flushPtyOutput = (id) => {
    const sess = ptySessions.get(id);
    if (!sess) return;
    if (sess.flushTimer) {
      clearTimeout(sess.flushTimer);
      sess.flushTimer = null;
    }
    if (!sess.pendingOut) return;
    const text = sess.pendingOut;
    sess.pendingOut = '';
    for (const chunk of splitBoundedChunks(text, PTY_CHUNK_MAX_BYTES)) {
      sendFrame({ jsonrpc: '2.0', method: 'pty.data', params: { sessionId: id, data: chunk } });
    }
  };

  /**
   * @param {string} id
   * @param {string} data
   */
  const enqueuePtyOutput = (id, data) => {
    const sess = ptySessions.get(id);
    if (!sess || !data) return;
    sess.pendingOut += data;
    if (Buffer.byteLength(sess.pendingOut, 'utf8') >= PTY_CHUNK_MAX_BYTES) {
      flushPtyOutput(id);
      return;
    }
    if (!sess.flushTimer) {
      sess.flushTimer = setTimeout(() => flushPtyOutput(id), PTY_COALESCE_MS);
      sess.flushTimer.unref?.();
    }
  };

  /**
   * Kills a PTY session and emits `pty.exit` at most once so parent `PtyManager` stays in sync.
   *
   * @param {string} id
   * @param {string} [reason]
   */
  const killPtySession = async (id, reason) => {
    const sess = ptySessions.get(id);
    if (!sess) return { killed: false };
    flushPtyOutput(id);
    ptySessions.delete(id);
    if (sess.pid) {
      await killTreeFn(sess.pid).catch(() => {});
    } else {
      try {
        sess.kill();
      } catch {
        // Ignore.
      }
    }
    if (!sess.exited) {
      sess.exited = true;
      sendFrame({
        jsonrpc: '2.0',
        method: 'pty.exit',
        params: reason ? { sessionId: id, exitCode: null, reason } : { sessionId: id, exitCode: null },
      });
    }
    return { killed: true };
  };

  /** @param {string} [reason] */
  const killAllPtys = async (reason) => {
    const ids = [...ptySessions.keys()];
    await Promise.allSettled(ids.map((id) => killPtySession(id, reason)));
  };

  /** @type {ReturnType<typeof setInterval> | null} */
  let watchdogTimer = null;

  /** @param {string} reason */
  const cleanupAndStop = async (reason) => {
    if (stopped) return;
    stopped = true;
    cancelActiveInput();
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    await killAllPtys(reason);
    childJob.close();
    if (!socket.destroyed) {
      socket.end();
      socket.destroy();
    }
    options.onExit?.(reason);
  };

  /**
   * Resolves and verifies that a working directory exists and is a directory.
   *
   * @param {unknown} rawCwd
   * @returns {Promise<string>}
   */
  const validateWorkingDir = async (rawCwd) => {
    const resolved = path.resolve(typeof rawCwd === 'string' && rawCwd.trim() ? rawCwd.trim() : os.homedir());
    const st = await stat(resolved);
    if (!st.isDirectory()) {
      throw new Error(`Working directory "${resolved}" is not a directory.`);
    }
    return resolved;
  };

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   */
  const dispatchMethod = async (method, params) => {
    if (method === 'ping') {
      return {
        ok: true,
        pid: process.pid,
        capabilities: [...activeCapabilities],
        maxCapabilities: [...maxCapabilities],
      };
    }

    if (method === 'setCapabilities') {
      const requested = Array.isArray(params?.capabilities) ? params.capabilities : [];
      const hadPty = activeCapabilities.has('terminal.pty');
      const hadDesktopInput = activeCapabilities.has('desktop.input');
      activeCapabilities.clear();
      for (const cap of requested) {
        if (typeof cap === 'string' && VALID_CAPABILITIES.has(cap) && maxCapabilities.has(cap)) {
          activeCapabilities.add(cap);
        }
      }
      if (hadPty && !activeCapabilities.has('terminal.pty')) {
        await killAllPtys('capability_revoked');
      }
      if (hadDesktopInput && !activeCapabilities.has('desktop.input')) {
        cancelActiveInput();
      }
      return {
        ok: true,
        capabilities: [...activeCapabilities],
        maxCapabilities: [...maxCapabilities],
      };
    }

    if (method === 'desktop.input.cancel') {
      const requestId =
        typeof params?.requestId === 'string' && params.requestId.trim()
          ? params.requestId.trim()
          : typeof params?.requestId === 'number'
            ? String(params.requestId)
            : '';
      const cancelled = cancelActiveInput(requestId || undefined);
      return { ok: true, cancelled };
    }

    if (method === 'shutdown') {
      setImmediate(() => {
        void cleanupAndStop('ipc_shutdown');
      });
      return { ok: true };
    }

    if (method === 'terminal.exec') {
      if (!activeCapabilities.has('terminal.exec')) {
        throw new Error('CAPABILITY_DISABLED: terminal.exec is not enabled on the elevated worker.');
      }
      const command = String(params?.command ?? '').trim();
      if (!command) throw new Error('command is required.');
      const cwd = await validateWorkingDir(params?.cwd);
      const timeoutMs = Math.min(120_000, Math.max(500, Number(params?.timeoutMs) || 30_000));
      const allowedShells = Array.isArray(params?.allowedShells)
        ? params.allowedShells.filter((s) => typeof s === 'string' && s.trim()).map((s) => String(s).trim())
        : [];
      const defaultBin = platform === 'win32' ? process.env.COMSPEC || 'cmd.exe' : process.env.SHELL || '/bin/sh';
      const requestedShell = typeof params?.shell === 'string' && params.shell.trim() ? params.shell.trim() : '';
      const shellBin =
        requestedShell ||
        (allowedShells.length > 0 ? (allowedShells.includes(defaultBin) ? defaultBin : allowedShells[0]) : defaultBin);
      if (allowedShells.length > 0 && !allowedShells.includes(shellBin)) {
        throw new Error(`Shell "${shellBin}" is not in the allowedShells list.`);
      }
      const lowerShell = path.basename(shellBin).toLowerCase();
      const KNOWN_SYSTEM_SHELLS = new Set([
        'cmd.exe',
        'cmd',
        'powershell.exe',
        'powershell',
        'pwsh.exe',
        'pwsh',
        'sh',
        'bash',
        'zsh',
        'fish',
        'dash',
        'ash',
        'ksh',
      ]);
      if (!KNOWN_SYSTEM_SHELLS.has(lowerShell)) {
        throw new Error(`Shell "${shellBin}" is not a permitted system shell.`);
      }
      const shellArgs =
        platform === 'win32' && (lowerShell === 'cmd.exe' || lowerShell === 'cmd')
          ? ['/d', '/s', '/c', command]
          : lowerShell === 'powershell.exe' ||
              lowerShell === 'powershell' ||
              lowerShell === 'pwsh.exe' ||
              lowerShell === 'pwsh'
            ? ['-NoProfile', '-Command', command]
            : ['-c', command];
      return await new Promise((resolve, reject) => {
        const child = spawn(shellBin, shellArgs, {
          cwd,
          env: buildScrubbedEnv(),
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        childJob.assignPid(child.pid);
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const timer = setTimeout(() => {
          timedOut = true;
          if (child.pid) void killTreeFn(child.pid);
          else child.kill();
        }, timeoutMs);

        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let stdoutBytes = 0;
        let stderrBytes = 0;
        child.stdout?.on('data', (d) => {
          if (stdoutBytes >= EXEC_OUTPUT_MAX_BYTES) return;
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8');
          const remain = EXEC_OUTPUT_MAX_BYTES - stdoutBytes;
          const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
          stdout += stdoutDecoder.write(slice);
          stdoutBytes += slice.length;
        });
        child.stderr?.on('data', (d) => {
          if (stderrBytes >= EXEC_OUTPUT_MAX_BYTES) return;
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8');
          const remain = EXEC_OUTPUT_MAX_BYTES - stderrBytes;
          const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
          stderr += stderrDecoder.write(slice);
          stderrBytes += slice.length;
        });
        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          stdoutDecoder.end();
          stderrDecoder.end();
          reject(err);
        });
        child.once('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();
          resolve({ exitCode: typeof code === 'number' ? code : null, stdout, stderr, timedOut });
        });
      });
    }

    if (method === 'terminal.pty.create') {
      if (!activeCapabilities.has('terminal.pty')) {
        throw new Error('CAPABILITY_DISABLED: terminal.pty is not enabled on the elevated worker.');
      }
      const id =
        typeof params?.sessionId === 'string' && params.sessionId.trim()
          ? params.sessionId.trim()
          : `ep-${crypto.randomBytes(6).toString('hex')}`;
      const shell =
        typeof params?.shell === 'string' && params.shell.trim()
          ? params.shell.trim()
          : platform === 'win32'
            ? process.env.COMSPEC || 'cmd.exe'
            : process.env.SHELL || '/bin/sh';
      const allowedShells = Array.isArray(params?.allowedShells)
        ? params.allowedShells.filter((s) => typeof s === 'string' && s.trim()).map((s) => String(s).trim())
        : [];
      const lowerPtyShell = path.basename(shell).toLowerCase();
      const KNOWN_PTY_SHELLS = new Set([
        'cmd.exe',
        'cmd',
        'powershell.exe',
        'powershell',
        'pwsh.exe',
        'pwsh',
        'sh',
        'bash',
        'zsh',
        'fish',
        'dash',
        'ash',
        'ksh',
      ]);
      if (!KNOWN_PTY_SHELLS.has(lowerPtyShell)) {
        throw new Error(`Shell "${shell}" is not a permitted system shell.`);
      }
      if (allowedShells.length > 0 && !allowedShells.includes(shell)) {
        throw new Error(`Shell "${shell}" is not in the allowedShells list.`);
      }
      const args = Array.isArray(params?.args) ? params.args.map(String) : [];
      const cwd = await validateWorkingDir(params?.cwd);
      const cols = Math.max(20, Math.min(400, Number(params?.cols) || 120));
      const rows = Math.max(5, Math.min(200, Number(params?.rows) || 30));

      /** @type {any} */
      let ptyMod;
      try {
        ptyMod = options.loadNodePtyFn ? await options.loadNodePtyFn() : await import('node-pty');
      } catch {
        ptyMod = null;
      }
      const ptySpawn = ptyMod?.spawn ?? ptyMod?.default?.spawn;
      if (typeof ptySpawn === 'function') {
        try {
          const ptyProc = ptySpawn(shell, args, {
            name: 'xterm-256color',
            cols,
            rows,
            cwd,
            env: buildScrubbedEnv(),
          });
          const pid = typeof ptyProc.pid === 'number' ? ptyProc.pid : null;
          childJob.assignPid(pid);
          const sess = {
            id,
            pid,
            write: (/** @type {string} */ data) => ptyProc.write(data),
            resize: (/** @type {number} */ c, /** @type {number} */ r) => ptyProc.resize(c, r),
            kill: () => ptyProc.kill(),
            pendingOut: '',
            flushTimer: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
            exited: false,
          };
          ptySessions.set(id, sess);
          ptyProc.onData((/** @type {string} */ chunk) => enqueuePtyOutput(id, String(chunk)));
          ptyProc.onExit((/** @type {{ exitCode?: number }} */ ev) => {
            if (ptySessions.get(id) !== sess || sess.exited) return;
            sess.exited = true;
            flushPtyOutput(id);
            ptySessions.delete(id);
            sendFrame({
              jsonrpc: '2.0',
              method: 'pty.exit',
              params: { sessionId: id, exitCode: typeof ev?.exitCode === 'number' ? ev.exitCode : null },
            });
          });
          return { id, pid, shell, cwd, elevated: true, backend: 'node-pty' };
        } catch {
          // Fall back to child_process.spawn when node-pty fails to spawn.
        }
      }

      const child = spawn(shell, args, {
        cwd,
        env: buildScrubbedEnv(),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      childJob.assignPid(child.pid);
      const sess = {
        id,
        pid: child.pid ?? null,
        write: (/** @type {string} */ data) => {
          child.stdin?.write(data);
        },
        resize: () => {},
        kill: () => {
          child.kill();
        },
        pendingOut: '',
        flushTimer: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
        exited: false,
      };
      ptySessions.set(id, sess);
      child.stdin?.on('error', () => {
        // Ignore EPIPE when writing to an already-exiting child process.
      });
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      child.stdout?.on('data', (chunk) => {
        enqueuePtyOutput(id, Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk));
      });
      child.stderr?.on('data', (chunk) => {
        enqueuePtyOutput(id, Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk));
      });
      child.once('error', (err) => {
        stdoutDecoder.end();
        stderrDecoder.end();
        if (ptySessions.get(id) !== sess || sess.exited) return;
        sess.exited = true;
        if (sess.flushTimer) {
          clearTimeout(sess.flushTimer);
          sess.flushTimer = null;
        }
        ptySessions.delete(id);
        sendFrame({
          jsonrpc: '2.0',
          method: 'pty.exit',
          params: { sessionId: id, exitCode: null, error: err instanceof Error ? err.message : String(err) },
        });
      });
      child.once('close', (code) => {
        const outTail = stdoutDecoder.end();
        if (outTail) enqueuePtyOutput(id, outTail);
        const errTail = stderrDecoder.end();
        if (errTail) enqueuePtyOutput(id, errTail);
        if (ptySessions.get(id) !== sess || sess.exited) return;
        sess.exited = true;
        flushPtyOutput(id);
        ptySessions.delete(id);
        sendFrame({
          jsonrpc: '2.0',
          method: 'pty.exit',
          params: { sessionId: id, exitCode: typeof code === 'number' ? code : null },
        });
      });
      return { id, pid: child.pid ?? null, shell, cwd, elevated: true, backend: 'spawn' };
    }

    if (method === 'terminal.pty.write') {
      if (!activeCapabilities.has('terminal.pty')) {
        throw new Error('CAPABILITY_DISABLED: terminal.pty is not enabled on the elevated worker.');
      }
      const id = String(params?.sessionId ?? '');
      const sess = ptySessions.get(id);
      if (!sess) throw new Error(`Elevated PTY session "${id}" not found.`);
      sess.write(String(params?.data ?? ''));
      return { ok: true };
    }

    if (method === 'terminal.pty.resize') {
      if (!activeCapabilities.has('terminal.pty')) {
        throw new Error('CAPABILITY_DISABLED: terminal.pty is not enabled on the elevated worker.');
      }
      const id = String(params?.sessionId ?? '');
      const sess = ptySessions.get(id);
      if (!sess) throw new Error(`Elevated PTY session "${id}" not found.`);
      const cols = Math.max(20, Math.min(400, Number(params?.cols) || 120));
      const rows = Math.max(5, Math.min(200, Number(params?.rows) || 30));
      sess.resize(cols, rows);
      return { ok: true, cols, rows };
    }

    if (method === 'terminal.pty.kill') {
      if (!activeCapabilities.has('terminal.pty')) {
        throw new Error('CAPABILITY_DISABLED: terminal.pty is not enabled on the elevated worker.');
      }
      const id = String(params?.sessionId ?? '');
      return await killPtySession(id);
    }

    const capPrefix = method.split('.').slice(0, 2).join('.');
    if (method === 'desktop.input.keyboardType') {
      if (!activeCapabilities.has('desktop.input')) {
        throw new Error('CAPABILITY_DISABLED: desktop.input is not enabled on the elevated worker.');
      }
      const requestId =
        typeof params?.requestId === 'string' && params.requestId.trim()
          ? params.requestId.trim()
          : typeof params?.requestId === 'number'
            ? String(params.requestId)
            : '';
      const controller = new AbortController();
      if (requestId) {
        let set = activeInputControllers.get(requestId);
        if (!set) {
          set = new Set();
          activeInputControllers.set(requestId, set);
        }
        set.add(controller);
      }
      try {
        if (controller.signal.aborted) {
          throw new Error('Keyboard typing aborted.');
        }
        if (options.handlers && typeof options.handlers[method] === 'function') {
          return await options.handlers[method](params, { signal: controller.signal });
        }
        if (platform !== 'win32') {
          throw new Error(`Elevated desktop.input is only supported on win32 (current platform: ${platform}).`);
        }
        const backend = await getWin32Input();
        if (controller.signal.aborted) {
          throw new Error('Keyboard typing aborted.');
        }
        await backend.keyboardType(
          String(params.text || ''),
          typeof params.delayMs === 'number' ? params.delayMs : undefined,
          controller.signal
        );
        return { ok: true };
      } finally {
        if (requestId) {
          const set = activeInputControllers.get(requestId);
          if (set) {
            set.delete(controller);
            if (set.size === 0) activeInputControllers.delete(requestId);
          }
        }
      }
    }

    if (options.handlers && typeof options.handlers[method] === 'function') {
      if (VALID_CAPABILITIES.has(capPrefix) && !activeCapabilities.has(capPrefix)) {
        throw new Error(`CAPABILITY_DISABLED: ${capPrefix} is not enabled on the elevated worker.`);
      }
      return await options.handlers[method](params);
    }

    if (capPrefix === 'desktop.input') {
      if (!activeCapabilities.has('desktop.input')) {
        throw new Error('CAPABILITY_DISABLED: desktop.input is not enabled on the elevated worker.');
      }
      if (platform !== 'win32') {
        throw new Error(`Elevated desktop.input is only supported on win32 (current platform: ${platform}).`);
      }
      const backend = await getWin32Input();
      if (method === 'desktop.input.getCursorPosition') return await backend.getCursorPosition();
      if (method === 'desktop.input.mouseMove') {
        await backend.mouseMove(Number(params.x) || 0, Number(params.y) || 0);
        return { ok: true };
      }
      if (method === 'desktop.input.mouseButton') {
        await backend.mouseButton(
          /** @type {'left' | 'right' | 'middle'} */ (params.button || 'left'),
          /** @type {'down' | 'up'} */ (params.phase || 'down')
        );
        return { ok: true };
      }
      if (method === 'desktop.input.mouseScroll') {
        const deltaX = Number(params.deltaX) || 0;
        if (deltaX) {
          await backend.mouseScroll(Number(params.notches) || 0, deltaX);
        } else {
          await backend.mouseScroll(Number(params.notches) || 0);
        }
        return { ok: true };
      }
      if (method === 'desktop.input.keyboardKey') {
        await backend.keyboardKey(String(params.key || ''), /** @type {'down' | 'up'} */ (params.phase || 'down'));
        return { ok: true };
      }
    }

    if (capPrefix === 'desktop.window') {
      if (!activeCapabilities.has('desktop.window')) {
        throw new Error('CAPABILITY_DISABLED: desktop.window is not enabled on the elevated worker.');
      }
      if (platform !== 'win32') {
        throw new Error(`Elevated desktop.window is only supported on win32 (current platform: ${platform}).`);
      }
      const desktopTools = await import('../local-desktop/tools.js');
      if (method === 'desktop.window.focus') {
        return await desktopTools.focusDesktopWindow({
          ...(typeof params.id === 'string' && params.id ? { id: params.id } : {}),
          ...(typeof params.title === 'string' && params.title ? { title: params.title } : {}),
        });
      }
      if (method === 'desktop.window.resize') {
        return await desktopTools.resizeDesktopWindow({
          ...(typeof params.id === 'string' && params.id ? { id: params.id } : {}),
          ...(typeof params.title === 'string' && params.title ? { title: params.title } : {}),
          x: Number(params.x) || 0,
          y: Number(params.y) || 0,
          width: Number(params.width) || 0,
          height: Number(params.height) || 0,
        });
      }
      if (method === 'desktop.window.setState') {
        const state =
          params.state === 'minimize' || params.state === 'maximize' || params.state === 'restore' ? params.state : '';
        if (!state) {
          throw new Error('Invalid window state. Expected "minimize", "maximize", or "restore".');
        }
        return await desktopTools.setDesktopWindowState({
          ...(typeof params.id === 'string' && params.id ? { id: params.id } : {}),
          ...(typeof params.title === 'string' && params.title ? { title: params.title } : {}),
          state,
        });
      }
    }

    if (capPrefix === 'desktop.meshagent') {
      if (!activeCapabilities.has('desktop.meshagent')) {
        throw new Error('CAPABILITY_DISABLED: desktop.meshagent is not enabled on the elevated worker.');
      }
      if (platform !== 'win32') {
        throw new Error(`Elevated desktop.meshagent is only supported on win32 (current platform: ${platform}).`);
      }
      if (method === 'desktop.meshagent.exec') {
        const action = params.action === 'install' || params.action === 'uninstall' ? params.action : '';
        if (!action) {
          throw new Error('desktop.meshagent.exec requires action "install" or "uninstall".');
        }
        const filePath = typeof params.filePath === 'string' ? params.filePath.trim() : '';
        const baseName = path.win32.basename(filePath);
        if (!filePath || !/^meshagent.*\.exe$/i.test(baseName)) {
          throw new Error('desktop.meshagent.exec only permits verified MeshAgent .exe installers.');
        }
        const lst = await lstat(filePath);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw new Error(`MeshAgent binary "${filePath}" must be a regular non-symlink file.`);
        }
        const canonicalBin = await realpath(filePath);
        const allowedDirsRaw = [
          process.env.LOCAL_MCP_DATA_DIR ? path.join(process.env.LOCAL_MCP_DATA_DIR, 'meshcentral') : '',
          path.join(os.homedir(), '.local-mcp', 'meshcentral'),
          process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Mesh Agent') : '',
          process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Mesh Agent') : '',
          ...(Array.isArray(/** @type {{ allowedMeshAgentDirs?: string[] }} */ (options).allowedMeshAgentDirs)
            ? (/** @type {{ allowedMeshAgentDirs?: string[] }} */ (options).allowedMeshAgentDirs ?? [])
            : []),
        ].filter(Boolean);
        const normBin = canonicalBin.replace(/\\/g, '/').toLowerCase();
        const resolvedAllowedDirs = await Promise.all(
          allowedDirsRaw.map(async (dir) => {
            try {
              return await realpath(dir);
            } catch {
              return path.resolve(dir);
            }
          })
        );
        const inAllowedDir = resolvedAllowedDirs.some((dir) => {
          const normDir = dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
          return normBin.startsWith(`${normDir}/`);
        });
        if (!inAllowedDir) {
          throw new Error('desktop.meshagent.exec rejected: installer is outside allowed MeshAgent directories.');
        }
        const flag = action === 'install' ? '-fullinstall' : '-fulluninstall';
        const timeoutMs = Math.min(180_000, Math.max(5_000, Number(params.timeoutMs) || 120_000));
        return await new Promise((resolve) => {
          execFile(
            canonicalBin,
            [flag],
            { shell: false, windowsHide: true, timeout: timeoutMs },
            (err, stdout, stderr) => {
              if (err) {
                const code =
                  typeof (/** @type {{ code?: unknown }} */ (err).code) === 'number'
                    ? /** @type {{ code: number }} */ (err).code
                    : 1;
                resolve({
                  ok: false,
                  exitCode: code,
                  stdout: String(stdout ?? ''),
                  stderr: String(stderr ?? '') || (err instanceof Error ? err.message : String(err)),
                });
                return;
              }
              resolve({ ok: true, exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
            }
          );
        });
      }
    }

    throw new Error(`Unknown elevated worker RPC method "${method}".`);
  };

  const parser = createNdjsonParser(
    (msg) => {
      if (stopped || !msg || typeof msg !== 'object') return;
      const id = msg.id ?? null;
      const method = typeof msg.method === 'string' ? msg.method : '';
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? /** @type {Record<string, unknown>} */ (msg.params)
          : {};
      if (!method) return;
      void dispatchMethod(method, params)
        .then((result) => {
          if (id !== null) {
            sendFrame({ jsonrpc: '2.0', id, result });
          }
        })
        .catch((err) => {
          if (id !== null) {
            sendFrame({
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            });
          }
        });
    },
    {
      maxLineBytes: CONTROL_FRAME_MAX_BYTES,
      onError: (err) => {
        if (
          /** @type {Error & { code?: string }} */ (err).code === 'ERR_NDJSON_FRAME_TOO_LARGE' ||
          err.message.includes('exceeded maximum')
        ) {
          sendFrame({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Control frame exceeds 64 KB limit.' },
          });
          void cleanupAndStop('frame_overflow');
          return;
        }
        sendFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON frame.' } });
      },
    }
  );

  if (mutualAuth?.remainder) {
    parser.push(mutualAuth.remainder);
  }

  socket.on('data', (chunk) => {
    parser.push(chunk);
  });

  socket.once('close', () => {
    parser.end();
    void cleanupAndStop('pipe_closed');
  });
  socket.once('end', () => {
    parser.end();
    void cleanupAndStop('pipe_ended');
  });
  socket.once('error', () => {
    parser.reset();
    void cleanupAndStop('pipe_error');
  });

  // Authenticate as the very first frame (sending only HMAC clientProof in mutual-auth mode;
  // raw bootstrap.secret never crosses the wire when requireServerProof / scheduledTaskMode is active).
  sendFrame({
    jsonrpc: '2.0',
    method: 'auth',
    params: mutualAuth
      ? {
          clientProof: mutualAuth.clientProof,
          pid: process.pid,
          mode: scheduledTaskMode ? 'scheduled-task' : 'runas',
          maxCapabilities: [...maxCapabilities],
        }
      : {
          secret: bootstrap.secret,
          pid: process.pid,
          mode: scheduledTaskMode ? 'scheduled-task' : 'runas',
          maxCapabilities: [...maxCapabilities],
        },
  });

  if (watchdogIntervalMs > 0) {
    watchdogTimer = setInterval(() => {
      if (!isParentAliveFn(bootstrap.parentPid)) {
        void cleanupAndStop('parent_exited');
      }
    }, watchdogIntervalMs);
    watchdogTimer.unref?.();
  }

  return {
    socket,
    getCapabilities: () => [...activeCapabilities],
    getMaxCapabilities: () => [...maxCapabilities],
    stop: () => cleanupAndStop('manual_stop'),
  };
}

/**
 * CLI entrypoint for `node src/shared/elevated-worker.js [--scheduled-task | --bootstrap <path>]`.
 *
 * @param {string[]} [argv]
 */
export async function runElevatedWorkerCli(argv = process.argv.slice(2)) {
  const scheduledTaskMode = argv.includes('--scheduled-task');
  const bsIdx = argv.indexOf('--bootstrap');
  const defaultBootstrapPath = path.join(os.homedir(), '.local-mcp', 'runtime', 'elevated-bootstrap.json');
  const bootstrapPath = !scheduledTaskMode && bsIdx !== -1 && argv[bsIdx + 1] ? argv[bsIdx + 1] : defaultBootstrapPath;

  await createElevatedWorkerRuntime({
    bootstrapPath,
    scheduledTaskMode,
    onExit: () => {
      process.exitCode = 0;
    },
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runElevatedWorkerCli().catch(() => {
    process.exit(1);
  });
}
