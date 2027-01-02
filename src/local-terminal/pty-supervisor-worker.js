#!/usr/bin/env node
// @ts-check
/**
 * Detached Local PTY Supervisor Worker.
 *
 * Holds interactive `node-pty` (or `child_process.spawn` fallback) sessions and a
 * bounded 512 KiB ring buffer per session across `local-mcp` daemon restarts.
 * Communicates over a local Unix domain socket (`0o600`) or per-user Windows named
 * pipe protected by a 32-byte random hex IPC token stored in `pty-supervisor.json`.
 *
 * Elevated sessions are explicitly refused by this worker.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from '../shared/force-stop.js';
import { BLOCKED_CALLER_ENV_KEYS } from '../shared/subprocess-env.js';
import {
  ChunkedRingBuffer,
  attachPreAuthGuard,
  createNdjsonParser,
  hardenPrivateDir,
  writeNdjson,
} from '../shared/ndjson-ipc.js';
import { buildScrubbedEnv } from '../shared/preset-runner.js';

const DEFAULT_BUFFER_LIMIT = 512 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const PRE_AUTH_TIMEOUT_MS = 5_000;
const MAX_PRE_AUTH_CONNECTIONS = 16;
const SHUTDOWN_KILL_WAIT_MS = 3_000;
const COALESCE_WINDOW_MS = 12;
const COALESCE_MAX_BYTES = 32 * 1024;

/**
 * @typedef {Object} SupervisedSession
 * @property {string} id
 * @property {string} shell
 * @property {string} cwd
 * @property {number | null} pid
 * @property {'pty' | 'pipe'} backend
 * @property {boolean} alive
 * @property {number | null} exitCode
 * @property {number} cols
 * @property {number} rows
 * @property {ChunkedRingBuffer} ringBuffer
 * @property {number} bufferBytes
 * @property {number} baseOffset
 * @property {number} nextOffset
 * @property {string[]} pendingChunks
 * @property {number} pendingBytes
 * @property {NodeJS.Timeout | null} flushTimer
 * @property {() => void} flushPendingData
 * @property {string} createdAt
 * @property {number} lastActivityMs
 * @property {(data: string) => void} write
 * @property {(cols: number, rows: number) => void} resize
 * @property {() => Promise<void>} kill
 */

/**
 * Constant-time string comparison for IPC token authentication.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Writes a JSON-RPC message as a single newline-delimited frame.
 *
 * @param {net.Socket} socket
 * @param {Record<string, unknown>} payload
 */
function sendFrame(socket, payload) {
  writeNdjson(socket, payload);
}

/**
 * Resolves the default platform shell.
 *
 * @returns {string}
 */
function defaultShell() {
  if (process.platform === 'win32') {
    return process.env.COMSPEC || 'powershell.exe';
  }
  return process.env.SHELL || '/bin/sh';
}

/** @type {any} */
let cachedNodePty;
async function loadNodePty() {
  if (cachedNodePty !== undefined) return cachedNodePty;
  try {
    const mod = await import('node-pty');
    cachedNodePty = mod.default ?? mod;
  } catch {
    cachedNodePty = null;
  }
  return cachedNodePty;
}

const socketPath = process.env.LOCAL_MCP_PTY_SUPERVISOR_SOCKET || '';
const metaPath = process.env.LOCAL_MCP_PTY_SUPERVISOR_META || '';
const expectedToken = process.env.LOCAL_MCP_PTY_SUPERVISOR_TOKEN || '';
delete process.env.LOCAL_MCP_PTY_SUPERVISOR_TOKEN;

if (!socketPath || !expectedToken) {
  process.exit(2);
}

const MAX_EXITED_SESSIONS = 20;
const BLOCKED_ENV_KEYS = BLOCKED_CALLER_ENV_KEYS;

function pruneExitedSessions() {
  const exited = Array.from(sessions.values())
    .filter((s) => !s.alive)
    .sort((a, b) => a.lastActivityMs - b.lastActivityMs);
  while (exited.length > MAX_EXITED_SESSIONS) {
    const oldest = exited.shift();
    if (oldest) sessions.delete(oldest.id);
  }
}

/** @type {Map<string, SupervisedSession>} */
const sessions = new Map();
/** @type {Set<string>} */
const pendingSessionIds = new Set();
/** @type {Set<net.Socket>} */
const subscribers = new Set();
/** @type {Set<net.Socket>} */
const preAuthSockets = new Set();

/**
 * Serialises a session for IPC responses.
 *
 * @param {SupervisedSession} s
 * @param {boolean} [includeBuffer]
 */
function serializeSession(s, includeBuffer = false) {
  return {
    id: s.id,
    shell: s.shell,
    cwd: s.cwd,
    pid: s.pid,
    backend: s.backend,
    persistent: true,
    alive: s.alive,
    exitCode: s.exitCode,
    cols: s.cols,
    rows: s.rows,
    bufferedBytes: s.bufferBytes,
    baseOffset: s.baseOffset,
    nextOffset: s.nextOffset,
    createdAt: s.createdAt,
    lastActivityAt: new Date(s.lastActivityMs).toISOString(),
    ...(includeBuffer ? { buffer: s.ringBuffer.toString() } : {}),
  };
}

/**
 * Broadcasts an event to all authenticated subscriber sockets.
 *
 * @param {Record<string, unknown>} event
 */
function broadcast(event) {
  for (const sock of subscribers) {
    sendFrame(sock, event);
  }
}

/**
 * Spawns a supervised PTY or pipe session.
 *
 * @param {Record<string, unknown>} params
 */
async function createSupervisedSession(params) {
  if (params.elevated) {
    throw new Error('Elevated terminal sessions cannot be hosted by the persistent PTY supervisor.');
  }
  const id = typeof params.id === 'string' && params.id.trim() ? params.id.trim() : crypto.randomUUID().slice(0, 8);
  const existing = sessions.get(id);
  if (existing && existing.alive) {
    throw new Error(`Session with id "${id}" already exists.`);
  }
  if (pendingSessionIds.has(id)) {
    throw new Error(`Session with id "${id}" is already being created.`);
  }
  pendingSessionIds.add(id);

  try {
    if (existing && !existing.alive) {
      sessions.delete(id);
    }
    const shell = typeof params.shell === 'string' && params.shell.trim() ? params.shell.trim() : defaultShell();
    const cwd = path.resolve(typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : os.homedir());
    const cwdStat = await stat(cwd);
    if (!cwdStat.isDirectory()) {
      throw new Error(`Working directory "${cwd}" is not a directory.`);
    }
    const cols = Number.isInteger(params.cols) ? Math.max(20, Math.min(400, Number(params.cols))) : 120;
    const rows = Number.isInteger(params.rows) ? Math.max(5, Math.min(200, Number(params.rows))) : 36;
    /** @type {Record<string, string>} */
    const safeExtraEnv = {};
    if (params.env && typeof params.env === 'object' && !Array.isArray(params.env)) {
      for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (params.env))) {
        if (BLOCKED_ENV_KEYS.has(k.toUpperCase())) continue;
        if (typeof v === 'string') safeExtraEnv[k] = v;
      }
    }
    const env = { ...buildScrubbedEnv(), ...safeExtraEnv };

    /** @type {SupervisedSession} */
    const session = {
      id,
      shell,
      cwd,
      pid: null,
      backend: 'pipe',
      alive: true,
      exitCode: null,
      cols,
      rows,
      ringBuffer: new ChunkedRingBuffer(DEFAULT_BUFFER_LIMIT),
      bufferBytes: 0,
      baseOffset: 0,
      nextOffset: 0,
      pendingChunks: [],
      pendingBytes: 0,
      flushTimer: null,
      flushPendingData: () => {},
      createdAt: new Date().toISOString(),
      lastActivityMs: Date.now(),
      write: () => {},
      resize: () => {},
      kill: async () => {},
    };

    const flushPendingData = () => {
      if (session.flushTimer) {
        clearTimeout(session.flushTimer);
        session.flushTimer = null;
      }
      if (session.pendingChunks.length === 0) return;
      const merged = session.pendingChunks.length === 1 ? session.pendingChunks[0] : session.pendingChunks.join('');
      session.pendingChunks.length = 0;
      session.pendingBytes = 0;
      broadcast({ event: 'data', id: session.id, data: merged, nextOffset: session.nextOffset });
    };
    session.flushPendingData = flushPendingData;

    /** @param {string} chunk */
    const appendOutput = (chunk) => {
      if (!chunk) return;
      session.lastActivityMs = Date.now();
      const next = session.ringBuffer.append(chunk);
      session.bufferBytes = next.bufferBytes;
      session.baseOffset += next.droppedChars;
      session.nextOffset += chunk.length;
      if (subscribers.size > 0) {
        session.pendingChunks.push(chunk);
        session.pendingBytes += Buffer.byteLength(chunk, 'utf8');
        if (session.pendingBytes >= COALESCE_MAX_BYTES) {
          flushPendingData();
        } else if (!session.flushTimer) {
          session.flushTimer = setTimeout(flushPendingData, COALESCE_WINDOW_MS);
          session.flushTimer.unref?.();
        }
      }
    };

    /** @param {number | null} code */
    const markExited = (code) => {
      if (!session.alive) return;
      flushPendingData();
      session.alive = false;
      session.exitCode = typeof code === 'number' ? code : 0;
      session.lastActivityMs = Date.now();
      broadcast({ event: 'exit', id: session.id, exitCode: session.exitCode });
      pruneExitedSessions();
    };

    const safeArgs = Array.isArray(params.args) ? params.args.filter((a) => typeof a === 'string').slice(0, 64) : [];
    const pty = await loadNodePty();
    let spawned = false;
    if (pty && typeof pty.spawn === 'function') {
      try {
        const proc = pty.spawn(shell, safeArgs, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env,
        });
        session.backend = 'pty';
        session.pid = typeof proc.pid === 'number' ? proc.pid : null;
        proc.onData((/** @type {string} */ data) => appendOutput(data));
        proc.onExit((/** @type {{ exitCode?: number }} */ ev) => markExited(ev?.exitCode ?? 0));
        session.write = (data) => {
          if (!session.alive) return;
          session.lastActivityMs = Date.now();
          proc.write(data);
        };
        session.resize = (c, r) => {
          if (!session.alive) return;
          session.cols = c;
          session.rows = r;
          try {
            proc.resize(c, r);
          } catch {
            // Ignore resize errors on exiting PTY.
          }
        };
        session.kill = async () => {
          if (!session.alive) return;
          const pid = session.pid;
          try {
            proc.kill();
          } catch {
            // Ignore.
          }
          if (pid) await killProcessTree(pid);
          if (session.alive) markExited(null);
        };
        spawned = true;
      } catch {
        spawned = false;
      }
    }

    if (!spawned) {
      const child = spawn(shell, safeArgs, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      session.backend = 'pipe';
      session.pid = typeof child.pid === 'number' ? child.pid : null;
      child.stdin?.on('error', () => {
        // Ignore EPIPE when child exits before stdin closes.
      });
      const outDec = new StringDecoder('utf8');
      const errDec = new StringDecoder('utf8');
      child.stdout?.on('data', (buf) => appendOutput(outDec.write(buf)));
      child.stderr?.on('data', (buf) => appendOutput(errDec.write(buf)));
      child.stdout?.on('close', () => {
        const remOut = outDec.end();
        if (remOut) appendOutput(remOut);
      });
      child.stderr?.on('close', () => {
        const remErr = errDec.end();
        if (remErr) appendOutput(remErr);
      });
      child.on('close', (code) => {
        const remOut = outDec.end();
        const remErr = errDec.end();
        if (remOut) appendOutput(remOut);
        if (remErr) appendOutput(remErr);
        markExited(code ?? 0);
      });
      child.on('error', () => markExited(1));
      session.write = (data) => {
        if (!session.alive || !child.stdin?.writable || child.stdin.destroyed) return;
        session.lastActivityMs = Date.now();
        try {
          child.stdin.write(data);
        } catch (err) {
          const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
          if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'EIO') {
            markExited(null);
          }
        }
      };
      session.resize = (c, r) => {
        session.cols = c;
        session.rows = r;
      };
      session.kill = async () => {
        if (!session.alive) return;
        const pid = session.pid;
        if (pid) {
          await killProcessTree(pid);
        } else {
          try {
            child.kill();
          } catch {
            // Ignore.
          }
        }
        markExited(null);
      };
    }

    sessions.set(session.id, session);
    return serializeSession(session, false);
  } finally {
    pendingSessionIds.delete(id);
  }
}

/**
 * Handles one authenticated RPC request.
 *
 * @param {net.Socket} socket
 * @param {string} method
 * @param {Record<string, unknown>} params
 */
async function handleRpc(socket, method, params) {
  switch (method) {
    case 'ping':
      return { ok: true, pid: process.pid, sessionCount: sessions.size };
    case 'subscribe':
      subscribers.add(socket);
      return { ok: true };
    case 'list':
      return {
        sessions: Array.from(sessions.values(), (s) => serializeSession(s, Boolean(params.includeBuffer))),
      };
    case 'create':
      return { session: await createSupervisedSession(params) };
    case 'write': {
      const id = String(params.id || '');
      const s = sessions.get(id);
      if (!s) throw new Error(`Session not found: ${id}`);
      s.write(String(params.data ?? ''));
      return { ok: true };
    }
    case 'resize': {
      const id = String(params.id || '');
      const s = sessions.get(id);
      if (!s) throw new Error(`Session not found: ${id}`);
      s.resize(Number(params.cols) || s.cols, Number(params.rows) || s.rows);
      return { ok: true };
    }
    case 'read': {
      const id = String(params.id || '');
      const s = sessions.get(id);
      if (!s) throw new Error(`Session not found: ${id}`);
      s.flushPendingData();
      const reqOffset = Number.isFinite(Number(params.offset)) ? Math.max(0, Number(params.offset)) : s.baseOffset;
      const truncated = reqOffset < s.baseOffset;
      const startOffset = Math.max(reqOffset, s.baseOffset);
      const rel = Math.max(0, startOffset - s.baseOffset);
      const fullSlice = s.ringBuffer.sliceFrom(rel);
      const rawMaxChars = Number(params.maxChars);
      const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0 ? Math.floor(rawMaxChars) : 0;
      let data = fullSlice;
      if (maxChars > 0 && fullSlice.length > maxChars) {
        let cut = maxChars;
        const lastCode = fullSlice.charCodeAt(cut - 1);
        if (cut > 1 && lastCode >= 0xd800 && lastCode <= 0xdbff) {
          cut -= 1;
        }
        data = fullSlice.slice(0, cut);
      }
      const chunkEndOffset = startOffset + data.length;
      const hasMore = chunkEndOffset < s.nextOffset;
      return {
        data,
        nextOffset: s.nextOffset,
        chunkEndOffset,
        baseOffset: s.baseOffset,
        alive: s.alive,
        exitCode: s.exitCode,
        truncated,
        hasMore,
      };
    }
    case 'kill': {
      const id = String(params.id || '');
      const s = sessions.get(id);
      if (!s) return { ok: true, existed: false };
      await s.kill();
      sessions.delete(id);
      return { ok: true, existed: true };
    }
    case 'shutdown': {
      const all = Array.from(sessions.values());
      await Promise.allSettled(all.map((s) => s.kill()));
      sessions.clear();
      setImmediate(() => {
        void cleanupAndExit(0);
      });
      return { ok: true };
    }
    default:
      throw new Error(`Unknown supervisor method: ${method}`);
  }
}

const server = net.createServer((socket) => {
  const guard = attachPreAuthGuard(socket, {
    timeoutMs: PRE_AUTH_TIMEOUT_MS,
    preAuthSet: preAuthSockets,
    maxPreAuth: MAX_PRE_AUTH_CONNECTIONS,
  });
  if (socket.destroyed) return;

  let authed = false;
  let rejected = false;

  const parser = createNdjsonParser(
    (msg) => {
      if (rejected || socket.destroyed) return;
      const reqId = msg?.id ?? null;
      const method = typeof msg?.method === 'string' ? msg.method : '';
      const params = msg?.params && typeof msg.params === 'object' ? msg.params : {};

      if (!authed) {
        if (method === 'auth' && timingSafeEqualStr(String(params.token || ''), expectedToken)) {
          authed = true;
          guard.markAuthenticated();
          sendFrame(socket, { id: reqId, result: { ok: true } });
        } else {
          rejected = true;
          guard.markAuthenticated();
          sendFrame(socket, { id: reqId, error: 'Unauthorised IPC client' });
          socket.end();
        }
        return;
      }

      void handleRpc(socket, method, params)
        .then((result) => sendFrame(socket, { id: reqId, result }))
        .catch((err) => sendFrame(socket, { id: reqId, error: err instanceof Error ? err.message : String(err) }));
    },
    {
      maxLineBytes: MAX_LINE_BYTES,
      onError: (_err, rawLine) => {
        if (rawLine === undefined) {
          rejected = true;
          socket.destroy();
          return;
        }
        sendFrame(socket, { id: null, error: 'Invalid JSON frame' });
      },
    }
  );

  socket.on('close', () => {
    parser.reset();
    subscribers.delete(socket);
  });
  socket.on('error', () => {
    subscribers.delete(socket);
  });
  socket.on('end', () => parser.end());
  socket.on('data', (chunk) => parser.push(chunk));
});

let exiting = false;
/** @param {number} code */
async function cleanupAndExit(code) {
  if (exiting) return;
  exiting = true;
  try {
    server.close();
  } catch {
    // Ignore.
  }
  const activeSessions = Array.from(sessions.values());
  if (activeSessions.length > 0) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      // Do not call `.unref()` here: this timer backs an awaited bounded shutdown Promise.
      await Promise.race([
        Promise.allSettled(activeSessions.map((s) => s.kill())),
        new Promise((resolve) => {
          timer = setTimeout(resolve, SHUTDOWN_KILL_WAIT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    sessions.clear();
  }
  if (process.platform !== 'win32') {
    try {
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    } catch {
      // Ignore.
    }
  }
  if (metaPath) {
    try {
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // Ignore.
    }
  }
  process.exit(code);
}

server.on('error', () => {
  void cleanupAndExit(1);
});
process.on('SIGTERM', () => {
  void cleanupAndExit(0);
});
process.on('SIGINT', () => {
  void cleanupAndExit(0);
});

async function startServer() {
  if (process.platform !== 'win32') {
    try {
      await hardenPrivateDir(path.dirname(socketPath));
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    } catch {
      // Ignore stale socket cleanup errors.
    }
  }
  if (metaPath) {
    try {
      const metaDir = path.dirname(metaPath);
      if (process.platform === 'win32' || metaDir !== path.dirname(socketPath)) {
        await hardenPrivateDir(metaDir);
      }
    } catch {
      // Proceed to listen; metadata write failure is non-fatal.
    }
  }

  server.listen(socketPath, () => {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        // Ignore.
      }
    }
    if (metaPath) {
      try {
        fs.writeFileSync(
          metaPath,
          JSON.stringify({ pid: process.pid, socketPath, token: expectedToken, startedAt: new Date().toISOString() }),
          { mode: 0o600 }
        );
        if (process.platform !== 'win32') {
          fs.chmodSync(metaPath, 0o600);
        }
      } catch {
        // Ignore.
      }
    }
  });
}

void startServer();
