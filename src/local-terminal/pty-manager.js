// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import stripAnsi from 'strip-ansi';
import { killProcessTree } from '../shared/force-stop.js';
import { ChunkedRingBuffer } from '../shared/ndjson-ipc.js';
import { buildScrubbedEnv } from '../shared/preset-runner.js';
import { processRegistry } from '../shared/process-registry.js';
import { BLOCKED_CALLER_ENV_KEYS } from '../shared/subprocess-env.js';

export { BLOCKED_CALLER_ENV_KEYS };

const DEFAULT_BUFFER_LIMIT = 512 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_SESSIONS = 8;

/**
 * @typedef {Object} TerminalSessionInfo
 * @property {string} id
 * @property {string} shell
 * @property {string} cwd
 * @property {number | null} pid
 * @property {'pty' | 'pipe' | 'elevated-pipe'} backend
 * @property {boolean} [elevated]
 * @property {boolean} [persistent]
 * @property {boolean} alive
 * @property {number | null} exitCode
 * @property {number} cols
 * @property {number} rows
 * @property {number} bufferedBytes
 * @property {number} nextOffset
 * @property {string} createdAt
 * @property {string} lastActivityAt
 */

/** @type {any} */
let cachedNodePty;
/**
 * Lazily loads and caches the optional `node-pty` module.
 *
 * @returns {Promise<any>}
 */
async function loadNodePty() {
  if (cachedNodePty !== undefined) return cachedNodePty;
  try {
    cachedNodePty = await import('node-pty');
  } catch {
    cachedNodePty = null;
  }
  return cachedNodePty;
}

/**
 * Filters caller-supplied environment overrides to block loader/interpreter injection keys.
 *
 * @param {Record<string, string> | undefined} callerEnv
 * @returns {Record<string, string>}
 */
function sanitizeCallerEnv(callerEnv) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!callerEnv || typeof callerEnv !== 'object') return out;
  for (const [k, v] of Object.entries(callerEnv)) {
    if (typeof v !== 'string') continue;
    if (BLOCKED_CALLER_ENV_KEYS.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

export function defaultShell() {
  if (process.platform === 'win32') {
    return process.env.COMSPEC || 'powershell.exe';
  }
  return process.env.SHELL || '/bin/sh';
}

/**
 * Manages interactive PTY sessions (`node-pty` with `child_process.spawn` fallback),
 * bounded output ring buffers, ANSI stripping, and idle/process-tree cleanup.
 */
export class PtyManager {
  /**
   * @param {{
   *   maxSessions?: number,
   *   idleTimeoutMs?: number,
   *   bufferLimitBytes?: number,
   *   allowFallbackSpawn?: boolean,
   *   getAllowedShells?: () => string[],
   *   elevatedHelper?: import('../shared/elevated-helper.js').ElevatedHelper | null,
   *   supervisor?: import('./pty-supervisor.js').PtySupervisorClient | null,
   *   isPersistEnabled?: () => boolean,
   *   onChange?: () => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.bufferLimitBytes = options.bufferLimitBytes ?? DEFAULT_BUFFER_LIMIT;
    /** @type {Map<string, Set<(chunk: string) => void>>} */
    this._subscribers = new Map();
    this.allowFallbackSpawn = options.allowFallbackSpawn ?? true;
    this._getAllowedShells = options.getAllowedShells ?? null;
    this._elevatedHelper = options.elevatedHelper ?? null;
    this._supervisor = options.supervisor ?? null;
    this._isPersistEnabled = options.isPersistEnabled ?? (() => false);
    this._onChange = options.onChange ?? null;
    /** @type {Map<string, {
     *   id: string,
     *   shell: string,
     *   cwd: string,
     *   pid: number | null,
     *   backend: 'pty' | 'pipe' | 'elevated-pipe',
     *   elevated?: boolean,
     *   persistent?: boolean,
     *   appendOutput?: (chunk: string) => void,
     *   markExited?: (exitCode: number | null) => void,
     *   alive: boolean,
     *   exitCode: number | null,
     *   cols: number,
     *   rows: number,
     *   buffer?: string,
     *   ringBuffer?: ChunkedRingBuffer,
     *   bufferBytes?: number,
     *   baseOffset: number,
     *   nextOffset: number,
     *   createdAt: string,
     *   lastActivityMs: number,
     *   write: (data: string) => Promise<void> | void,
     *   resize: (cols: number, rows: number) => void,
     *   kill: () => Promise<void>,
     * }>} */
    this._sessions = new Map();
    /** @type {ReturnType<typeof setInterval> | null} */
    this._reapTimer = null;
    this._pendingCreates = 0;
    /** @type {Set<import('node:child_process').ChildProcess>} */
    this._activeOneShotChildren = new Set();
    /** @type {Set<Promise<void>>} */
    this._pendingKills = new Set();
    if (this._elevatedHelper && typeof this._elevatedHelper.on === 'function') {
      this._elevatedHelper.on(
        'notification',
        (/** @type {{ method?: string, params?: Record<string, unknown> }} */ ev) => {
          const sid = typeof ev?.params?.sessionId === 'string' ? ev.params.sessionId : '';
          if (!sid) return;
          const sess = this._sessions.get(sid);
          if (!sess || !sess.elevated) return;
          if (ev.method === 'pty.data' && typeof ev.params?.data === 'string') {
            sess.appendOutput?.(ev.params.data);
          } else if (ev.method === 'pty.exit') {
            const code = typeof ev.params?.exitCode === 'number' ? ev.params.exitCode : null;
            sess.markExited?.(code);
          }
        }
      );
    }
    if (this._supervisor) {
      this._supervisor.on('data', (/** @type {string} */ sid, /** @type {string} */ chunk) => {
        const sess = this._sessions.get(sid);
        if (!sess || !sess.persistent) return;
        sess.appendOutput?.(chunk);
      });
      this._supervisor.on('exit', (/** @type {string} */ sid, /** @type {number | null} */ code) => {
        const sess = this._sessions.get(sid);
        if (!sess || !sess.persistent) return;
        sess.markExited?.(code);
      });
      this._supervisor.on('disconnected', () => {
        let changed = false;
        for (const sess of this._sessions.values()) {
          if (sess.persistent && sess.alive) {
            sess.alive = false;
            sess.exitCode = null;
            sess.lastActivityMs = Date.now();
            changed = true;
          }
        }
        if (changed) this._onChange?.();
      });
    }
  }

  /**
   * Appends output to a session's bounded UTF-8 ring buffer and notifies live subscribers.
   *
   * @param {{ buffer?: string, ringBuffer?: ChunkedRingBuffer, bufferBytes?: number, baseOffset: number, nextOffset: number, lastActivityMs: number }} session
   * @param {string} sid
   * @param {string} chunk
   */
  _appendSessionOutput(session, sid, chunk) {
    if (!chunk) return;
    session.lastActivityMs = Date.now();
    if (!session.ringBuffer) {
      const limit = this.bufferLimitBytes;
      const ring = new ChunkedRingBuffer(limit, typeof session.buffer === 'string' ? session.buffer : '');
      session.ringBuffer = ring;
      Object.defineProperty(session, 'buffer', {
        get() {
          return session.ringBuffer ? session.ringBuffer.toString() : '';
        },
        set(val) {
          session.ringBuffer = new ChunkedRingBuffer(limit, typeof val === 'string' ? val : '');
        },
        configurable: true,
        enumerable: true,
      });
    }
    const next = session.ringBuffer.append(chunk);
    session.bufferBytes = next.bufferBytes;
    session.baseOffset += next.droppedChars;
    session.nextOffset += chunk.length;
    const subs = this._subscribers.get(sid);
    if (subs) {
      for (const fn of subs) {
        try {
          fn(chunk);
        } catch {
          // Ignore listener errors.
        }
      }
    }
  }

  /**
   * Connects to an existing detached PTY supervisor and adopts any live sessions
   * along with their buffered scrollback.
   *
   * @returns {Promise<number>} Number of sessions adopted
   */
  async adoptSupervisorSessions() {
    if (!this._supervisor) return 0;
    const connected = await this._supervisor.connectExisting();
    if (!connected) return 0;
    await this._supervisor.subscribe();
    const remoteSessions = await this._supervisor.listSessions({ includeBuffer: false });
    let adopted = 0;
    const chunkChars = 128 * 1024;
    const maxChunksPerSession = 16;
    for (const rs of remoteSessions) {
      if (!rs || typeof rs.id !== 'string' || this._sessions.has(rs.id)) continue;
      if (rs.elevated) continue;
      const sid = rs.id;
      let initialBuffer = typeof rs.buffer === 'string' ? rs.buffer : '';
      let baseOffset = Number(rs.baseOffset) || 0;
      let nextOffset = Number(rs.nextOffset) || initialBuffer.length;
      if (typeof this._supervisor.readSession === 'function') {
        const chunks = [];
        let cursor = baseOffset;
        let fetchedAny = false;
        let readFailed = false;
        for (let i = 0; i < maxChunksPerSession; i += 1) {
          let readRes;
          try {
            readRes = await this._supervisor.readSession(sid, { offset: cursor, maxChars: chunkChars });
          } catch (err) {
            readFailed = true;
            console.warn(
              `[local-terminal] Failed to read scrollback while adopting session "${sid}":`,
              err instanceof Error ? err.message : String(err)
            );
            break;
          }
          if (!readRes || typeof readRes !== 'object') break;
          fetchedAny = true;
          if (i === 0 && Number.isFinite(Number(readRes.baseOffset))) {
            baseOffset = Number(readRes.baseOffset);
          }
          if (Number.isFinite(Number(readRes.nextOffset))) {
            nextOffset = Number(readRes.nextOffset);
          }
          const part = typeof readRes.data === 'string' ? readRes.data : '';
          if (part) chunks.push(part);
          const endOffset = Number.isFinite(Number(readRes.chunkEndOffset))
            ? Number(readRes.chunkEndOffset)
            : cursor + part.length;
          if (!readRes.hasMore || endOffset <= cursor) break;
          cursor = endOffset;
        }
        if (fetchedAny && !readFailed) {
          initialBuffer = chunks.length === 1 ? chunks[0] : chunks.join('');
        } else if (chunks.length > 0) {
          initialBuffer = chunks.join('');
        }
      }
      const session = {
        id: sid,
        shell: String(rs.shell || defaultShell()),
        cwd: String(rs.cwd || os.homedir()),
        pid: typeof rs.pid === 'number' ? rs.pid : null,
        backend: /** @type {'pty' | 'pipe'} */ (rs.backend === 'pty' ? 'pty' : 'pipe'),
        persistent: true,
        alive: Boolean(rs.alive),
        exitCode: typeof rs.exitCode === 'number' ? rs.exitCode : null,
        cols: Number(rs.cols) || 120,
        rows: Number(rs.rows) || 32,
        ringBuffer: new ChunkedRingBuffer(this.bufferLimitBytes, initialBuffer),
        bufferBytes: Buffer.byteLength(initialBuffer, 'utf8'),
        baseOffset,
        nextOffset,
        createdAt: typeof rs.createdAt === 'string' ? rs.createdAt : new Date().toISOString(),
        lastActivityMs: Date.now(),
        /** @type {(chunk: string) => void} */
        appendOutput: (chunk) => this._appendSessionOutput(session, sid, chunk),
        /** @type {(code: number | null) => void} */
        markExited: (code) => {
          session.alive = false;
          session.exitCode = code;
          this._onChange?.();
        },
        write: (/** @type {string} */ data) => {
          if (!session.alive) return;
          session.lastActivityMs = Date.now();
          return this._supervisor?.writeSession(sid, data);
        },
        resize: (/** @type {number} */ c, /** @type {number} */ r) => {
          session.cols = c;
          session.rows = r;
          if (!session.alive) return;
          void this._supervisor?.resizeSession(sid, c, r).catch(() => {});
        },
        kill: async () => {
          session.alive = false;
          await this._supervisor?.killSession(sid).catch(() => {});
        },
      };
      this._sessions.set(sid, session);
      adopted += 1;
    }
    if (adopted > 0) {
      this.startReaper();
      this._onChange?.();
    }
    return adopted;
  }

  /**
   * Explicitly terminates all persistent sessions hosted by the detached supervisor.
   *
   * @returns {Promise<number>}
   */
  async stopAllPersistentSessions() {
    let count = 0;
    for (const [sid, s] of this._sessions.entries()) {
      if (s.persistent) {
        s.alive = false;
        this._sessions.delete(sid);
        this._subscribers.delete(sid);
        count += 1;
      }
    }
    if (this._supervisor) {
      await this._supervisor.shutdownSupervisor().catch(() => {});
    }
    if (count > 0) this._onChange?.();
    return count;
  }

  /** Starts periodic idle session reaping and exited-session pruning. */
  startReaper() {
    if (this._reapTimer) return;
    this._reapTimer = setInterval(() => {
      const now = Date.now();
      const exitedRetentionMs = Math.max(60_000, this.idleTimeoutMs);
      let changed = false;
      for (const s of this._sessions.values()) {
        if (s.alive && this.idleTimeoutMs > 0 && now - s.lastActivityMs > this.idleTimeoutMs) {
          void this.killSession(s.id);
        } else if (!s.alive && now - s.lastActivityMs > exitedRetentionMs) {
          this._sessions.delete(s.id);
          this._subscribers.delete(s.id);
          changed = true;
        }
      }
      // Cap retained exited sessions to prevent unbounded memory growth
      const dead = Array.from(this._sessions.values())
        .filter((s) => !s.alive)
        .sort((a, b) => a.lastActivityMs - b.lastActivityMs);
      const maxDead = Math.max(4, this.maxSessions);
      while (dead.length > maxDead) {
        const oldest = dead.shift();
        if (oldest) {
          this._sessions.delete(oldest.id);
          this._subscribers.delete(oldest.id);
          changed = true;
        }
      }
      if (changed) this._onChange?.();
    }, 30_000);
    this._reapTimer.unref?.();
  }

  /**
   * Stops the idle reaper and terminates active sessions.
   * When `keepPersistent` is true, persistent supervisor sessions stay alive
   * (elevated and in-process sessions are always terminated).
   *
   * @param {{ keepPersistent?: boolean }} [options]
   */
  async stopAll(options = {}) {
    if (this._reapTimer) {
      clearInterval(this._reapTimer);
      this._reapTimer = null;
    }
    const keepPersistent = Boolean(options.keepPersistent);
    const idsToKill = [];
    for (const [id, sess] of this._sessions.entries()) {
      if (keepPersistent && sess.persistent && !sess.elevated) continue;
      idsToKill.push(id);
    }
    await Promise.all(idsToKill.map((id) => this.killSession(id)));
    if (keepPersistent) {
      this._supervisor?.disconnect();
    } else if (this._supervisor) {
      await this._supervisor.shutdownSupervisor().catch(() => {});
    }
    const oneShots = [...this._activeOneShotChildren];
    for (const child of oneShots) {
      if (child.pid) {
        const kp = killProcessTree(child.pid).finally(() => this._pendingKills.delete(kp));
        this._pendingKills.add(kp);
      } else {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
      }
    }
    this._activeOneShotChildren.clear();
    if (this._pendingKills.size > 0) {
      await Promise.allSettled([...this._pendingKills]);
    }
    this._sessions.clear();
    this._subscribers.clear();
  }

  /**
   * Converts an internal session record into public metadata.
   *
   * @param {NonNullable<ReturnType<PtyManager['_sessions']['get']>>} s
   * @returns {TerminalSessionInfo}
   */
  _toSessionInfo(s) {
    return {
      id: s.id,
      shell: s.shell,
      cwd: s.cwd,
      pid: s.pid,
      backend: s.backend,
      ...(s.elevated ? { elevated: true } : {}),
      ...(s.persistent ? { persistent: true } : {}),
      alive: s.alive,
      exitCode: s.exitCode,
      cols: s.cols,
      rows: s.rows,
      bufferedBytes:
        s.bufferBytes ?? (s.ringBuffer ? s.ringBuffer.byteLength : Buffer.byteLength(s.buffer ?? '', 'utf8')),
      nextOffset: s.nextOffset,
      createdAt: s.createdAt,
      lastActivityAt: new Date(s.lastActivityMs).toISOString(),
    };
  }

  /**
   * Lists all tracked sessions.
   *
   * @returns {TerminalSessionInfo[]}
   */
  listSessions() {
    return Array.from(this._sessions.values(), (s) => this._toSessionInfo(s));
  }

  /**
   * Returns metadata for a single session, or `null` if unknown.
   *
   * @param {string} id
   * @returns {TerminalSessionInfo | null}
   */
  getSession(id) {
    const s = this._sessions.get(id);
    return s ? this._toSessionInfo(s) : null;
  }

  /**
   * Returns true if the tracked session is an elevated Administrator session.
   *
   * @param {string} id
   * @returns {boolean}
   */
  isElevatedSession(id) {
    return Boolean(this._sessions.get(id)?.elevated);
  }

  /**
   * Terminates all active elevated sessions (used when Elevated Access is toggled OFF).
   *
   * @returns {Promise<number>}
   */
  async killElevatedSessions() {
    const elevatedIds = Array.from(this._sessions.values())
      .filter((s) => s.elevated && s.alive)
      .map((s) => s.id);
    await Promise.allSettled(elevatedIds.map((id) => this.killSession(id)));
    return elevatedIds.length;
  }

  /**
   * Creates a new interactive terminal session.
   *
   * @param {{
   *   shell?: string,
   *   args?: string[],
   *   cwd?: string,
   *   cols?: number,
   *   rows?: number,
   *   env?: Record<string, string>,
   *   elevated?: boolean,
   * }} [opts]
   * @returns {Promise<TerminalSessionInfo>}
   */
  async createSession(opts = {}) {
    const activeCount = Array.from(this._sessions.values()).filter((s) => s.alive).length + this._pendingCreates;
    if (activeCount >= this.maxSessions) {
      throw new Error(
        `Maximum active terminal sessions reached (${this.maxSessions}). Kill an existing session first.`
      );
    }

    const shell = (opts.shell && opts.shell.trim()) || defaultShell();
    const allowedShells = this._getAllowedShells?.() ?? [];
    if (allowedShells.length > 0 && !allowedShells.includes(shell)) {
      throw new Error(`Shell "${shell}" is not in the allowedShells list.`);
    }
    this._pendingCreates += 1;
    try {
      return await this._createSessionReserved(opts, shell);
    } finally {
      this._pendingCreates = Math.max(0, this._pendingCreates - 1);
    }
  }

  /**
   * @param {NonNullable<Parameters<PtyManager['createSession']>[0]>} opts
   * @param {string} shell
   * @returns {Promise<TerminalSessionInfo>}
   */
  async _createSessionReserved(opts, shell) {
    const args = Array.isArray(opts?.args) ? opts.args.map(String) : [];
    const cwd = path.resolve(opts?.cwd || os.homedir());
    const st = await stat(cwd);
    if (!st.isDirectory()) {
      throw new Error(`Working directory "${cwd}" is not a directory.`);
    }
    const cols = Math.min(300, Math.max(20, Number(opts?.cols) || 120));
    const rows = Math.min(120, Math.max(5, Number(opts?.rows) || 32));
    const id = crypto.randomBytes(6).toString('hex');
    const createdAt = new Date().toISOString();

    /** @type {{
     *   id: string,
     *   shell: string,
     *   cwd: string,
     *   pid: number | null,
     *   backend: 'pty' | 'pipe' | 'elevated-pipe',
     *   elevated?: boolean,
     *   persistent?: boolean,
     *   appendOutput?: (chunk: string) => void,
     *   markExited?: (exitCode: number | null) => void,
     *   alive: boolean,
     *   exitCode: number | null,
     *   cols: number,
     *   rows: number,
     *   buffer: string,
     *   bufferBytes: number,
     *   baseOffset: number,
     *   nextOffset: number,
     *   createdAt: string,
     *   lastActivityMs: number,
     *   write: (data: string) => Promise<void> | void,
     *   resize: (cols: number, rows: number) => void,
     *   kill: () => Promise<void>,
     * }} */
    const session = {
      id,
      shell,
      cwd,
      pid: null,
      backend: 'pty',
      alive: true,
      exitCode: null,
      cols,
      rows,
      buffer: '',
      bufferBytes: 0,
      baseOffset: 0,
      nextOffset: 0,
      createdAt,
      lastActivityMs: Date.now(),
      write: () => {},
      resize: () => {},
      kill: async () => {},
    };

    const appendOutput = (/** @type {string} */ chunk) => this._appendSessionOutput(session, id, chunk);

    if (opts?.elevated) {
      if (!this._elevatedHelper) {
        throw new Error('Elevated terminal sessions require ElevatedHelper, which is not configured.');
      }
      if (!this._elevatedHelper.hasCapability('terminal.pty')) {
        throw new Error(
          'Elevated terminal PTY capability is not active on the elevated worker. Enable Elevated Access for Local Terminal first.'
        );
      }
      const allowedShells = this._getAllowedShells?.() ?? [];
      const created = /** @type {{ id?: string, pid?: number | null }} */ (
        await this._elevatedHelper.request('terminal.pty.create', {
          sessionId: id,
          shell,
          args,
          cwd,
          cols,
          rows,
          ...(allowedShells.length > 0 ? { allowedShells } : {}),
        })
      );
      session.backend = 'elevated-pipe';
      session.elevated = true;
      session.pid = typeof created?.pid === 'number' ? created.pid : null;
      session.appendOutput = appendOutput;
      session.markExited = (code) => {
        session.alive = false;
        session.exitCode = code;
        this._onChange?.();
      };
      session.write = (data) => {
        if (!session.alive) return;
        session.lastActivityMs = Date.now();
        void this._elevatedHelper?.request('terminal.pty.write', { sessionId: id, data }).catch((err) => {
          if (!session.alive) return;
          const msg = err instanceof Error ? err.message : String(err);
          appendOutput(`\n[elevated terminal write error] ${msg}\n`);
          if (!this._elevatedHelper?.isActive || !this._elevatedHelper?.hasCapability('terminal.pty')) {
            session.markExited?.(null);
          }
        });
      };
      session.resize = (c, r) => {
        session.cols = c;
        session.rows = r;
        if (!session.alive) return;
        void this._elevatedHelper?.request('terminal.pty.resize', { sessionId: id, cols: c, rows: r }).catch(() => {});
      };
      session.kill = async () => {
        session.alive = false;
        await this._elevatedHelper?.request('terminal.pty.kill', { sessionId: id }).catch(() => {});
      };
      this._sessions.set(id, session);
      this.startReaper();
      this._onChange?.();
      return /** @type {TerminalSessionInfo} */ (this.getSession(id));
    }

    if (this._supervisor && this._isPersistEnabled?.() && !opts?.elevated) {
      try {
        const running = await this._supervisor.ensureRunning();
        if (running) {
          await this._supervisor.subscribe();
          const created = await this._supervisor.createSession({
            id,
            shell,
            ...(args.length > 0 ? { args } : {}),
            cwd,
            cols,
            rows,
            env: sanitizeCallerEnv(opts?.env),
          });
          if (created) {
            session.backend = created.backend === 'pty' ? 'pty' : 'pipe';
            session.persistent = true;
            session.pid = typeof created.pid === 'number' ? created.pid : null;
            session.appendOutput = appendOutput;
            session.markExited = (code) => {
              session.alive = false;
              session.exitCode = code;
              this._onChange?.();
            };
            session.write = (data) => {
              if (!session.alive) return;
              session.lastActivityMs = Date.now();
              return this._supervisor?.writeSession(id, data);
            };
            session.resize = (c, r) => {
              session.cols = c;
              session.rows = r;
              if (!session.alive) return;
              void this._supervisor?.resizeSession(id, c, r).catch(() => {});
            };
            session.kill = async () => {
              session.alive = false;
              await this._supervisor?.killSession(id).catch(() => {});
            };
            this._sessions.set(id, session);
            this.startReaper();
            this._onChange?.();
            return /** @type {TerminalSessionInfo} */ (this.getSession(id));
          }
        }
      } catch (err) {
        console.warn(
          '[local-terminal] Persistent PTY supervisor unavailable; falling back to in-process shell:',
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    /** @type {any} */
    const ptyMod = await loadNodePty();

    const ptySpawn = ptyMod?.spawn ?? ptyMod?.default?.spawn;
    let startedPty = false;
    if (typeof ptySpawn === 'function') {
      try {
        const ptyProc = ptySpawn(shell, args, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env: { ...buildScrubbedEnv(), ...sanitizeCallerEnv(opts.env) },
        });
        startedPty = true;
        session.backend = 'pty';
        session.pid = typeof ptyProc.pid === 'number' ? ptyProc.pid : null;
        const unregisterPty = processRegistry.registerPid(session.pid, { name: shell, label: 'terminal-pty' });
        ptyProc.onData((/** @type {string} */ data) => appendOutput(data));
        ptyProc.onExit((/** @type {{ exitCode?: number }} */ ev) => {
          unregisterPty();
          session.alive = false;
          session.exitCode = typeof ev?.exitCode === 'number' ? ev.exitCode : 0;
          this._onChange?.();
        });
        session.write = (data) => {
          session.lastActivityMs = Date.now();
          ptyProc.write(data);
        };
        session.resize = (c, r) => {
          session.cols = c;
          session.rows = r;
          ptyProc.resize(c, r);
        };
        session.kill = async () => {
          session.alive = false;
          try {
            ptyProc.kill();
          } catch {
            // Ignore already exited.
          }
          if (session.pid !== null) {
            await killProcessTree(session.pid);
          }
        };
      } catch {
        startedPty = false;
      }
    }

    if (!startedPty) {
      if (!this.allowFallbackSpawn) {
        throw new Error('node-pty failed to initialize and fallback spawn is disabled.');
      }
      const child = spawn(shell, args, {
        cwd,
        env: { ...buildScrubbedEnv(), ...sanitizeCallerEnv(opts.env) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      processRegistry.registerChild(child, { name: shell, label: 'terminal-pipe' });
      session.backend = 'pipe';
      session.pid = child.pid ?? null;
      child.stdin?.on('error', () => {});
      const outDecoder = new StringDecoder('utf8');
      const errDecoder = new StringDecoder('utf8');
      child.stdout?.on('data', (d) => appendOutput(Buffer.isBuffer(d) ? outDecoder.write(d) : String(d)));
      child.stderr?.on('data', (d) => appendOutput(Buffer.isBuffer(d) ? errDecoder.write(d) : String(d)));
      child.stdout?.on('close', () => {
        const tail = outDecoder.end();
        if (tail) appendOutput(tail);
      });
      child.stderr?.on('close', () => {
        const tail = errDecoder.end();
        if (tail) appendOutput(tail);
      });
      child.on('close', (code) => {
        session.alive = false;
        session.exitCode = code ?? null;
        this._onChange?.();
      });
      child.on('error', (err) => {
        appendOutput(`\n[terminal error] ${err.message}\n`);
        session.alive = false;
        this._onChange?.();
      });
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
        session.alive = false;
        if (session.pid !== null) {
          await killProcessTree(session.pid);
        } else {
          try {
            child.kill();
          } catch {
            // Ignore.
          }
        }
      };
    }

    this._sessions.set(id, session);
    this.startReaper();
    this._onChange?.();
    return /** @type {TerminalSessionInfo} */ (this.getSession(id));
  }

  /**
   * Writes input to an active session and optionally waits briefly for settled output.
   *
   * @param {string} id
   * @param {string} input
   * @param {{ waitMs?: number, strip?: boolean }} [opts]
   * @returns {Promise<{ output: string, nextOffset: number, alive: boolean }>}
   */
  async writeSession(id, input, opts = {}) {
    const s = this._sessions.get(id);
    if (!s) throw new Error(`Unknown terminal session "${id}".`);
    if (!s.alive) throw new Error(`Terminal session "${id}" has already exited (code ${s.exitCode ?? 0}).`);
    const beforeOffset = s.nextOffset;
    const handleWriteError = (/** @type {unknown} */ err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (s.alive) {
        s.appendOutput?.(`\n[terminal write error] ${msg}\n`);
      }
      if (s.persistent && this._supervisor && !this._supervisor.isConnected()) {
        s.markExited?.(null);
      }
    };
    const writeResult = s.write(input);
    const rawWait = opts.waitMs !== undefined ? Number(opts.waitMs) : 150;
    const waitMs = Math.min(10_000, Math.max(0, Number.isFinite(rawWait) ? rawWait : 150));
    if (waitMs > 0) {
      if (writeResult && typeof writeResult.then === 'function') {
        try {
          await writeResult;
        } catch (err) {
          handleWriteError(err);
          throw err;
        }
      }
      await new Promise((r) => setTimeout(r, waitMs));
    } else if (writeResult && typeof writeResult.then === 'function') {
      void writeResult.catch(handleWriteError);
    }
    const read = this.readSession(id, { offset: beforeOffset, strip: opts.strip !== false });
    return { output: read.output, nextOffset: read.nextOffset, alive: read.alive };
  }

  /**
   * Reads buffered output from a session starting at `offset`.
   *
   * @param {string} id
   * @param {{ offset?: number, maxChars?: number, strip?: boolean, allowLargeRead?: boolean }} [opts]
   * @returns {{ id: string, output: string, nextOffset: number, truncated: boolean, alive: boolean, exitCode: number | null }}
   */
  readSession(id, opts = {}) {
    const s = this._sessions.get(id);
    if (!s) throw new Error(`Unknown terminal session "${id}".`);
    const reqOffset = opts.offset !== undefined ? Math.max(0, Number(opts.offset) || 0) : s.baseOffset;
    const clamped = Math.max(s.baseOffset, reqOffset);
    const relStart = clamped - s.baseOffset;
    const maxLimit = opts.allowLargeRead ? 262_144 : 64_000;
    const maxChars = Math.min(maxLimit, Math.max(256, Number(opts.maxChars) || 16_000));
    let slice = s.ringBuffer ? s.ringBuffer.sliceFrom(relStart) : (s.buffer ?? '').slice(relStart);
    const preStripCap =
      opts.strip !== false ? Math.min(slice.length, Math.max(maxChars * 4, maxChars + 4_096)) : slice.length;
    const preTruncated = slice.length > preStripCap;
    if (preTruncated) {
      slice = slice.slice(-preStripCap);
    }
    if (opts.strip !== false) {
      slice = stripAnsi(slice);
    }
    const truncated = preTruncated || slice.length > maxChars;
    if (slice.length > maxChars) {
      slice = slice.slice(-maxChars);
    }
    return {
      id: s.id,
      output: slice,
      nextOffset: s.nextOffset,
      truncated,
      alive: s.alive,
      exitCode: s.exitCode,
    };
  }

  /**
   * Resizes an active terminal session and returns the clamped dimensions.
   *
   * @param {string} id
   * @param {number} cols
   * @param {number} rows
   * @returns {{ cols: number, rows: number }}
   */
  resizeSession(id, cols, rows) {
    const s = this._sessions.get(id);
    if (!s) throw new Error(`Unknown terminal session "${id}".`);
    if (!s.alive) throw new Error(`Terminal session "${id}" is not alive.`);
    const safeCols = Number.isFinite(cols) ? Math.min(300, Math.max(20, Math.trunc(cols))) : s.cols;
    const safeRows = Number.isFinite(rows) ? Math.min(120, Math.max(5, Math.trunc(rows))) : s.rows;
    s.resize(safeCols, safeRows);
    return { cols: safeCols, rows: safeRows };
  }

  /**
   * Terminates a session and removes it from active tracking.
   *
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async killSession(id) {
    const s = this._sessions.get(id);
    if (!s) return false;
    s.alive = false;
    try {
      await s.kill();
    } finally {
      this._sessions.delete(id);
      this._subscribers.delete(id);
      this._onChange?.();
    }
    return true;
  }

  /**
   * Sends a signal (`SIGINT`, `EOF`, `SIGTERM`, `SIGKILL`, `SIGHUP`, `SIGTSTP`, `SIGCONT`)
   * to an active terminal session using control bytes for `EOF`/`SIGINT` on PTY/elevated/persistent/Windows
   * sessions and backend-safe termination for `SIGTERM`/`SIGKILL`.
   *
   * @param {string} id
   * @param {'SIGINT' | 'EOF' | 'SIGTERM' | 'SIGKILL' | 'SIGHUP' | 'SIGTSTP' | 'SIGCONT'} signal
   * @returns {Promise<{ signaled: boolean, pid: number, signal: string }>}
   */
  async signalSession(id, signal) {
    const allowed = new Set(['SIGINT', 'EOF', 'SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGTSTP', 'SIGCONT']);
    if (!allowed.has(signal)) {
      throw new Error(`Unsupported signal "${signal}". Allowed: ${Array.from(allowed).join(', ')}.`);
    }
    const s = this._sessions.get(id);
    if (!s) throw new Error(`Unknown terminal session "${id}".`);
    if (!s.alive) throw new Error(`Terminal session "${id}" has already exited (code ${s.exitCode ?? 0}).`);
    const pid = typeof s.pid === 'number' && s.pid > 0 ? s.pid : 0;

    if (signal === 'EOF') {
      if (typeof s.write !== 'function') {
        throw new Error(`Terminal session "${id}" does not support writing EOF.`);
      }
      await s.write('\x04');
      return { signaled: true, pid, signal };
    }

    if (
      signal === 'SIGINT' &&
      (s.backend === 'pty' || s.backend === 'elevated-pipe' || s.persistent || process.platform === 'win32')
    ) {
      if (typeof s.write !== 'function') {
        throw new Error(`Terminal session "${id}" does not support sending SIGINT.`);
      }
      await s.write('\x03');
      return { signaled: true, pid, signal };
    }

    if (s.backend === 'elevated-pipe' || s.persistent) {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        s.alive = false;
        await s.kill();
        return { signaled: true, pid, signal };
      }
      throw new Error(
        `Signal "${signal}" is not supported for ${s.backend === 'elevated-pipe' ? 'elevated' : 'persistent supervisor'} terminal sessions.`
      );
    }

    if (process.platform === 'win32') {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        s.alive = false;
        await s.kill();
        return { signaled: true, pid, signal };
      }
      throw new Error(`Signal "${signal}" is not supported on Windows.`);
    }

    if (pid <= 0) {
      throw new Error(`Terminal session "${id}" does not have an active process ID.`);
    }
    process.kill(pid, signal);
    return { signaled: true, pid, signal };
  }

  /**
   * Executes a one-shot command cleanly with timeout and `AbortSignal` support.
   *
   * @param {string} command
   * @param {{ cwd?: string, timeoutMs?: number, strip?: boolean, elevated?: boolean, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ exitCode: number, output: string, timedOut: boolean, elevated?: boolean }>}
   */
  async execOneShot(command, opts = {}) {
    if (!command || !command.trim()) throw new Error('command is required.');
    if (opts.signal?.aborted) throw new Error('Request cancelled.');
    const cwd = path.resolve(opts.cwd || os.homedir());
    const timeoutMs = Math.min(120_000, Math.max(500, Number(opts.timeoutMs) || 30_000));
    if (opts.elevated) {
      if (!this._elevatedHelper) {
        throw new Error('Elevated command execution requires ElevatedHelper, which is not configured.');
      }
      if (!this._elevatedHelper.hasCapability('terminal.exec')) {
        throw new Error(
          'Elevated terminal exec capability is not active on the elevated worker. Enable Elevated Access for Local Terminal first.'
        );
      }
      const st = await stat(cwd);
      if (!st.isDirectory()) {
        throw new Error(`Working directory "${cwd}" is not a directory.`);
      }
      const allowedShells = this._getAllowedShells?.() ?? [];
      const res = /** @type {{ exitCode?: number | null, stdout?: string, stderr?: string, timedOut?: boolean }} */ (
        await this._elevatedHelper.request(
          'terminal.exec',
          { command, cwd, timeoutMs, ...(allowedShells.length > 0 ? { allowedShells } : {}) },
          { signal: opts.signal, timeoutMs: timeoutMs + 5_000 }
        )
      );
      const combined = `${res?.stdout ?? ''}${res?.stderr ?? ''}`;
      return {
        exitCode: typeof res?.exitCode === 'number' ? res.exitCode : res?.timedOut ? 124 : 0,
        output: opts.strip === false ? combined : stripAnsi(combined),
        timedOut: Boolean(res?.timedOut),
        elevated: true,
      };
    }
    const allowedShells = this._getAllowedShells?.() ?? [];
    const defShell = defaultShell();
    if (allowedShells.length > 0 && !allowedShells.includes(defShell)) {
      throw new Error(`Shell "${defShell}" is not in the allowedShells list.`);
    }
    const execShell = allowedShells.length > 0 ? defShell : true;

    return new Promise((resolve, reject) => {
      const child = spawn(command, {
        shell: execShell,
        cwd,
        env: buildScrubbedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      processRegistry.registerChild(child, {
        name: typeof execShell === 'string' ? execShell : process.platform === 'win32' ? 'cmd' : 'sh',
        label: 'terminal-exec',
      });
      this._activeOneShotChildren.add(child);
      const trackKill = (/** @type {number} */ pid) => {
        const kp = killProcessTree(pid).finally(() => this._pendingKills.delete(kp));
        this._pendingKills.add(kp);
      };
      const outDecoder = new StringDecoder('utf8');
      const errDecoder = new StringDecoder('utf8');
      let output = '';
      let timedOut = false;
      let settled = false;
      const cap = 128 * 1024;
      const appendStr = (/** @type {string} */ s) => {
        if (!s || output.length >= cap) return;
        output += s.slice(0, cap - output.length);
      };
      child.stdout?.on('data', (chunk) => appendStr(Buffer.isBuffer(chunk) ? outDecoder.write(chunk) : String(chunk)));
      child.stderr?.on('data', (chunk) => appendStr(Buffer.isBuffer(chunk) ? errDecoder.write(chunk) : String(chunk)));
      child.stdout?.on('close', () => appendStr(outDecoder.end()));
      child.stderr?.on('close', () => appendStr(errDecoder.end()));

      /** @type {ReturnType<typeof setTimeout> | null} */
      let fallbackTimer = null;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          trackKill(child.pid);
        } else {
          try {
            child.kill();
          } catch {
            // Already exited.
          }
        }
        fallbackTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this._activeOneShotChildren.delete(child);
          opts.signal?.removeEventListener('abort', onAbort);
          resolve({
            exitCode: 124,
            output: opts.strip === false ? output : stripAnsi(output),
            timedOut: true,
          });
        }, 5000);
        fallbackTimer.unref?.();
      }, timeoutMs);

      const onAbort = () => {
        if (settled) return;
        settled = true;
        this._activeOneShotChildren.delete(child);
        clearTimeout(timer);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (child.pid) trackKill(child.pid);
        reject(new Error('Request cancelled.'));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        this._activeOneShotChildren.delete(child);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        opts.signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      child.on('close', (code) => {
        this._activeOneShotChildren.delete(child);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: code ?? (timedOut ? 124 : 0),
          output: opts.strip === false ? output : stripAnsi(output),
          timedOut,
        });
      });
    });
  }

  /**
   * Returns the current raw ANSI buffer for a PTY session.
   *
   * @param {string} id
   * @returns {string}
   */
  getRawBuffer(id) {
    const s = this._sessions.get(id);
    if (!s) throw new Error(`Terminal session "${id}" not found.`);
    return s.ringBuffer ? s.ringBuffer.toString() : (s.buffer ?? '');
  }

  /**
   * Subscribes to live raw ANSI output chunks for a PTY session. Returns an unsubscribe function.
   *
   * @param {string} id
   * @param {(chunk: string) => void} listener
   * @returns {() => void}
   */
  subscribe(id, listener) {
    const s = this._sessions.get(id);
    if (!s) throw new Error(`Terminal session "${id}" not found.`);
    let set = this._subscribers.get(id);
    if (!set) {
      set = new Set();
      this._subscribers.set(id, set);
    }
    set.add(listener);
    return () => {
      const cur = this._subscribers.get(id);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this._subscribers.delete(id);
    };
  }
}
