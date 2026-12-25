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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from '../shared/force-stop.js';
import { buildScrubbedEnv } from '../shared/preset-runner.js';

const DEFAULT_BUFFER_LIMIT = 512 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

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
 * @property {string} buffer
 * @property {number} bufferBytes
 * @property {number} baseOffset
 * @property {number} nextOffset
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
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Client disconnected.
  }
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
const BLOCKED_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'LOCAL_MCP_PTY_SUPERVISOR_TOKEN',
  'LOCAL_MCP_PTY_SUPERVISOR_SOCKET',
  'LOCAL_MCP_PTY_SUPERVISOR_META',
]);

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
/** @type {Set<net.Socket>} */
const subscribers = new Set();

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
    ...(includeBuffer ? { buffer: s.buffer } : {}),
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
  const shell = typeof params.shell === 'string' && params.shell.trim() ? params.shell.trim() : defaultShell();
  const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : os.homedir();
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
    buffer: '',
    bufferBytes: 0,
    baseOffset: 0,
    nextOffset: 0,
    createdAt: new Date().toISOString(),
    lastActivityMs: Date.now(),
    write: () => {},
    resize: () => {},
    kill: async () => {},
  };

  /** @param {string} chunk */
  const appendOutput = (chunk) => {
    if (!chunk) return;
    session.lastActivityMs = Date.now();
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    session.buffer += chunk;
    session.bufferBytes += chunkBytes;
    session.nextOffset += chunk.length;
    if (session.bufferBytes > DEFAULT_BUFFER_LIMIT) {
      const buf = Buffer.from(session.buffer, 'utf8');
      const targetBytes = Math.floor(DEFAULT_BUFFER_LIMIT * 0.75);
      let startIdx = Math.max(0, buf.length - targetBytes);
      // Advance past any UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char
      while (startIdx < buf.length && (buf[startIdx] & 0xc0) === 0x80) {
        startIdx += 1;
      }
      const nextText = buf.subarray(startIdx).toString('utf8');
      const droppedChars = session.buffer.length - nextText.length;
      session.buffer = nextText;
      session.baseOffset += Math.max(0, droppedChars);
      session.bufferBytes = buf.length - startIdx;
    }
    broadcast({ event: 'data', id: session.id, data: chunk, nextOffset: session.nextOffset });
  };

  /** @param {number | null} code */
  const markExited = (code) => {
    if (!session.alive) return;
    session.alive = false;
    session.exitCode = typeof code === 'number' ? code : 0;
    session.lastActivityMs = Date.now();
    broadcast({ event: 'exit', id: session.id, exitCode: session.exitCode });
    pruneExitedSessions();
  };

  const pty = await loadNodePty();
  let spawned = false;
  if (pty && typeof pty.spawn === 'function') {
    try {
      const proc = pty.spawn(shell, [], {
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
    const child = spawn(shell, [], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    session.backend = 'pipe';
    session.pid = typeof child.pid === 'number' ? child.pid : null;
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    child.stdout?.on('data', (buf) => appendOutput(outDec.write(buf)));
    child.stderr?.on('data', (buf) => appendOutput(errDec.write(buf)));
    child.on('exit', (code) => {
      const remOut = outDec.end();
      const remErr = errDec.end();
      if (remOut) appendOutput(remOut);
      if (remErr) appendOutput(remErr);
      markExited(code ?? 0);
    });
    child.on('error', () => markExited(1));
    session.write = (data) => {
      if (!session.alive || !child.stdin?.writable) return;
      session.lastActivityMs = Date.now();
      child.stdin.write(data);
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
      const reqOffset = Number.isFinite(Number(params.offset)) ? Math.max(0, Number(params.offset)) : s.baseOffset;
      const truncated = reqOffset < s.baseOffset;
      const rel = Math.max(0, reqOffset - s.baseOffset);
      return {
        data: s.buffer.slice(rel),
        nextOffset: s.nextOffset,
        baseOffset: s.baseOffset,
        alive: s.alive,
        exitCode: s.exitCode,
        truncated,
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
      setImmediate(() => cleanupAndExit(0));
      return { ok: true };
    }
    default:
      throw new Error(`Unknown supervisor method: ${method}`);
  }
}

if (process.platform !== 'win32') {
  try {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  } catch {
    // Ignore stale socket cleanup errors.
  }
}

const server = net.createServer((socket) => {
  let authed = false;
  let lineBuf = '';

  socket.setEncoding('utf8');
  socket.on('close', () => {
    subscribers.delete(socket);
  });
  socket.on('error', () => {
    subscribers.delete(socket);
  });

  socket.on('data', (chunk) => {
    lineBuf += chunk;
    if (lineBuf.length > MAX_LINE_BYTES) {
      socket.destroy();
      return;
    }
    let idx = lineBuf.indexOf('\n');
    while (idx !== -1) {
      const rawLine = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      idx = lineBuf.indexOf('\n');
      if (!rawLine) continue;

      /** @type {any} */
      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        sendFrame(socket, { id: null, error: 'Invalid JSON frame' });
        continue;
      }

      const reqId = msg?.id ?? null;
      const method = typeof msg?.method === 'string' ? msg.method : '';
      const params = msg?.params && typeof msg.params === 'object' ? msg.params : {};

      if (!authed) {
        if (method === 'auth' && timingSafeEqualStr(String(params.token || ''), expectedToken)) {
          authed = true;
          sendFrame(socket, { id: reqId, result: { ok: true } });
        } else {
          sendFrame(socket, { id: reqId, error: 'Unauthorised IPC client' });
          socket.end();
          return;
        }
        continue;
      }

      void handleRpc(socket, method, params)
        .then((result) => sendFrame(socket, { id: reqId, result }))
        .catch((err) => sendFrame(socket, { id: reqId, error: err instanceof Error ? err.message : String(err) }));
    }
  });
});

/** @param {number} code */
function cleanupAndExit(code) {
  try {
    server.close();
  } catch {
    // Ignore.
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
      fs.mkdirSync(path.dirname(metaPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        metaPath,
        JSON.stringify({ pid: process.pid, socketPath, token: expectedToken, startedAt: new Date().toISOString() }),
        { mode: 0o600 }
      );
    } catch {
      // Ignore.
    }
  }
});

server.on('error', () => cleanupAndExit(1));
process.on('SIGTERM', () => cleanupAndExit(0));
process.on('SIGINT', () => cleanupAndExit(0));
