// @ts-check
import crypto from 'node:crypto';

export const DEFAULT_SESSION_ID = 'default';
export const DEFAULT_MAX_BROWSER_SESSIONS = 5;
export const DEFAULT_SESSION_IDLE_TTL_MS = 15 * 60_000;
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/**
 * @typedef {'default' | 'isolated' | 'attached' | 'shared'} BrowserSessionMode
 */

/**
 * @typedef {'default' | 'cdp-headless'} BrowserSessionEngine
 */

/**
 * @typedef {Object} BrowserSessionEntry
 * @property {string} sessionId
 * @property {BrowserSessionMode} mode
 * @property {BrowserSessionEngine} engine
 * @property {boolean} isolated
 * @property {boolean} attached
 * @property {number} tabCount
 * @property {string} createdAt
 * @property {string} lastActiveAt
 * @property {number} _lastActiveMs
 */

/**
 * @typedef {Object} BrowserSessionSnapshot
 * @property {string} sessionId
 * @property {BrowserSessionMode} mode
 * @property {BrowserSessionEngine} engine
 * @property {boolean} isolated
 * @property {boolean} attached
 * @property {number} tabCount
 * @property {string} createdAt
 * @property {string} lastActiveAt
 */

/**
 * Validates a caller-supplied browser session identifier.
 *
 * @param {unknown} rawId
 * @returns {boolean}
 */
export function isValidSessionId(rawId) {
  return typeof rawId === 'string' && SESSION_ID_RE.test(rawId.trim());
}

/**
 * Normalizes an optional caller-supplied `session_id`, defaulting to `'default'` when absent.
 *
 * @param {unknown} rawId
 * @returns {string}
 */
export function normalizeSessionId(rawId) {
  if (typeof rawId !== 'string' || !rawId.trim()) return DEFAULT_SESSION_ID;
  const trimmed = rawId.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Error(`Invalid session_id "${trimmed}". Use 1-64 alphanumeric characters, hyphens, or underscores.`);
  }
  return trimmed;
}

/**
 * Tracks named/UUID browser sessions with a configurable `maxSessions` cap and idle TTL eviction.
 *
 * The implicit `"default"` session preserves backwards compatibility when `session_id` is omitted
 * and is never evicted or closed by `browser_session_close`.
 */
export class BrowserSessionRegistry {
  /**
   * @param {{
   *   maxSessions?: number,
   *   idleTtlMs?: number,
   *   nowFn?: () => number,
   *   onEvict?: (sessionId: string, entry: BrowserSessionSnapshot) => void | Promise<void>,
   * }} [options]
   */
  constructor(options = {}) {
    this._maxSessions =
      typeof options.maxSessions === 'number' && Number.isInteger(options.maxSessions) && options.maxSessions >= 1
        ? options.maxSessions
        : DEFAULT_MAX_BROWSER_SESSIONS;
    this._idleTtlMs =
      typeof options.idleTtlMs === 'number' && Number.isFinite(options.idleTtlMs) && options.idleTtlMs > 0
        ? Math.floor(options.idleTtlMs)
        : DEFAULT_SESSION_IDLE_TTL_MS;
    this._now = options.nowFn ?? (() => Date.now());
    /** @type {Array<(sessionId: string, entry: BrowserSessionSnapshot) => void | Promise<void>>} */
    this._evictListeners = [];
    if (options.onEvict) this._evictListeners.push(options.onEvict);
    /** @type {Map<string, BrowserSessionEntry>} */
    this._sessions = new Map();
    /** @type {ReturnType<typeof setInterval> | null} */
    this._sweeper = null;
  }

  /**
   * Registers an additional cleanup listener invoked when a session is closed or idle-evicted.
   *
   * @param {(sessionId: string, entry: BrowserSessionSnapshot) => void | Promise<void>} fn
   */
  onEvict(fn) {
    if (typeof fn === 'function') this._evictListeners.push(fn);
  }

  /**
   * Converts an internal entry into a serializable snapshot.
   *
   * @param {BrowserSessionEntry} entry
   * @returns {BrowserSessionSnapshot}
   */
  _toSnapshot(entry) {
    return {
      sessionId: entry.sessionId,
      mode: entry.mode,
      engine: entry.engine,
      isolated: entry.isolated,
      attached: entry.attached,
      tabCount: entry.tabCount,
      createdAt: entry.createdAt,
      lastActiveAt: entry.lastActiveAt,
    };
  }

  /**
   * @param {string} sessionId
   * @param {BrowserSessionSnapshot} snapshot
   */
  _notifyEvict(sessionId, snapshot) {
    for (const fn of this._evictListeners) {
      try {
        void Promise.resolve(fn(sessionId, snapshot)).catch(() => {});
      } catch {
        // Ignore teardown listener failures
      }
    }
  }

  /**
   * Ensures the implicit `"default"` session entry exists and refreshes its timestamp.
   *
   * @returns {BrowserSessionEntry}
   */
  _ensureDefault() {
    const nowMs = this._now();
    const iso = new Date(nowMs).toISOString();
    let def = this._sessions.get(DEFAULT_SESSION_ID);
    if (!def) {
      def = {
        sessionId: DEFAULT_SESSION_ID,
        mode: 'default',
        engine: 'default',
        isolated: false,
        attached: false,
        tabCount: 1,
        createdAt: iso,
        lastActiveAt: iso,
        _lastActiveMs: nowMs,
      };
      this._sessions.set(DEFAULT_SESSION_ID, def);
    }
    return def;
  }

  /**
   * Creates a new named or UUID browser session handle.
   *
   * @param {{ sessionId?: string, isolated?: boolean, attached?: boolean, engine?: BrowserSessionEngine }} [opts]
   * @returns {BrowserSessionSnapshot}
   */
  createSession(opts = {}) {
    this.evictIdle();
    const rawId = typeof opts.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : '';
    const sessionId = rawId ? normalizeSessionId(rawId) : `bs_${crypto.randomBytes(6).toString('hex')}`;
    if (sessionId === DEFAULT_SESSION_ID) {
      const def = this._ensureDefault();
      def._lastActiveMs = this._now();
      def.lastActiveAt = new Date(def._lastActiveMs).toISOString();
      return this._toSnapshot(def);
    }
    if (this._sessions.has(sessionId)) {
      throw new Error(`Browser session "${sessionId}" already exists.`);
    }
    const nonDefaultCount = this._nonDefaultCount();
    if (nonDefaultCount >= this._maxSessions) {
      throw new Error(
        `Maximum active browser sessions reached (${this._maxSessions}). Close an idle session via browser_session_close.`
      );
    }
    const attached = opts.attached === true;
    const isolated = attached ? false : opts.isolated !== false;
    const engine = opts.engine === 'cdp-headless' ? 'cdp-headless' : 'default';
    const nowMs = this._now();
    const iso = new Date(nowMs).toISOString();
    /** @type {BrowserSessionEntry} */
    const entry = {
      sessionId,
      mode: attached ? 'attached' : isolated ? 'isolated' : 'shared',
      engine,
      isolated,
      attached,
      tabCount: 0,
      createdAt: iso,
      lastActiveAt: iso,
      _lastActiveMs: nowMs,
    };
    this._sessions.set(sessionId, entry);
    return this._toSnapshot(entry);
  }

  /**
   * Counts non-default sessions currently tracked.
   *
   * @returns {number}
   */
  _nonDefaultCount() {
    let count = 0;
    for (const id of this._sessions.keys()) {
      if (id !== DEFAULT_SESSION_ID) count += 1;
    }
    return count;
  }

  /**
   * Touches an existing session (always auto-creating `"default"`), or returns `null` if unknown.
   *
   * @param {string} rawId
   * @returns {BrowserSessionSnapshot | null}
   */
  getOrTouch(rawId) {
    const id = normalizeSessionId(rawId);
    if (id === DEFAULT_SESSION_ID) {
      const def = this._ensureDefault();
      def._lastActiveMs = this._now();
      def.lastActiveAt = new Date(def._lastActiveMs).toISOString();
      return this._toSnapshot(def);
    }
    const entry = this._sessions.get(id);
    if (!entry) return null;
    entry._lastActiveMs = this._now();
    entry.lastActiveAt = new Date(entry._lastActiveMs).toISOString();
    return this._toSnapshot(entry);
  }

  /**
   * Touches an existing session or lazily creates a new shared/isolated entry when under `maxSessions`.
   *
   * @param {string} rawId
   * @returns {BrowserSessionSnapshot}
   */
  ensureOrTouch(rawId) {
    const existing = this.getOrTouch(rawId);
    if (existing) return existing;
    return this.createSession({ sessionId: normalizeSessionId(rawId), isolated: true });
  }

  /**
   * Updates the tracked tab count for a session.
   *
   * @param {string} rawId
   * @param {number} tabCount
   */
  recordTabCount(rawId, tabCount) {
    const id = normalizeSessionId(rawId);
    const entry = id === DEFAULT_SESSION_ID ? this._ensureDefault() : this._sessions.get(id);
    if (!entry) return;
    entry.tabCount = Math.max(0, Math.floor(tabCount));
    entry._lastActiveMs = this._now();
    entry.lastActiveAt = new Date(entry._lastActiveMs).toISOString();
  }

  /**
   * Lists all active sessions (evicting expired idle sessions first), most recently active first.
   *
   * @returns {BrowserSessionSnapshot[]}
   */
  listSessions() {
    this.evictIdle();
    this._ensureDefault();
    return [...this._sessions.values()]
      .sort((a, b) => b._lastActiveMs - a._lastActiveMs)
      .map((entry) => this._toSnapshot(entry));
  }

  /**
   * Closes a non-default session and triggers eviction cleanup listeners.
   *
   * @param {string} rawId
   * @returns {{ ok: boolean, sessionId: string, closed: boolean, reason?: string }}
   */
  closeSession(rawId) {
    const sessionId = normalizeSessionId(rawId);
    if (sessionId === DEFAULT_SESSION_ID) {
      return { ok: false, sessionId, closed: false, reason: 'default_session_protected' };
    }
    const entry = this._sessions.get(sessionId);
    if (!entry) {
      return { ok: true, sessionId, closed: false, reason: 'not_found' };
    }
    this._sessions.delete(sessionId);
    this._notifyEvict(sessionId, this._toSnapshot(entry));
    return { ok: true, sessionId, closed: true };
  }

  /**
   * Evicts any non-default session idle longer than `idleTtlMs`.
   *
   * @param {number} [nowMs]
   * @returns {string[]} Evicted session IDs.
   */
  evictIdle(nowMs = this._now()) {
    /** @type {string[]} */
    const evicted = [];
    for (const [id, entry] of [...this._sessions.entries()]) {
      if (id === DEFAULT_SESSION_ID) continue;
      if (nowMs - entry._lastActiveMs >= this._idleTtlMs) {
        this._sessions.delete(id);
        evicted.push(id);
        this._notifyEvict(id, this._toSnapshot(entry));
      }
    }
    return evicted;
  }

  /**
   * Starts the background idle-eviction interval (`.unref()` permitted strictly on background sweeper).
   *
   * @param {number} [intervalMs]
   */
  startSweeper(intervalMs = Math.min(60_000, Math.max(1000, Math.floor(this._idleTtlMs / 2)))) {
    if (this._sweeper) return;
    this._sweeper = setInterval(() => {
      this.evictIdle();
    }, intervalMs);
    this._sweeper.unref?.();
  }

  /**
   * Stops the background idle-eviction interval cleanly.
   */
  stopSweeper() {
    if (this._sweeper) {
      clearInterval(this._sweeper);
      this._sweeper = null;
    }
  }

  /**
   * Stops the sweeper and tears down all non-default sessions.
   */
  clearAll() {
    this.stopSweeper();
    for (const [id, entry] of [...this._sessions.entries()]) {
      if (id === DEFAULT_SESSION_ID) continue;
      this._sessions.delete(id);
      this._notifyEvict(id, this._toSnapshot(entry));
    }
  }
}

export const BROWSER_SESSION_NEW_TOOL = {
  name: 'browser_session_new',
  title: 'Create Browser Session',
  description:
    'Create a named or UUID browser session handle so concurrent agents or workflow branches can isolate tabs, refs, and snapshot caches.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      session_id: {
        type: 'string',
        description:
          'Optional session identifier (1-64 alphanumeric, hyphens, underscores). Auto-generated if omitted.',
      },
      isolated: {
        type: 'boolean',
        description: 'Create an isolated ephemeral context with separate refs/cache state (default: true).',
      },
      attached: {
        type: 'boolean',
        description: 'Attach to the user Bridge extension context instead of an isolated context (default: false).',
      },
      engine: {
        type: 'string',
        enum: ['default', 'cdp-headless'],
        description:
          'Optional browser engine tier: "default" (primary Chrome/Edge + Bridge) or "cdp-headless" (opt-in loopback external CDP sidecar).',
      },
    },
    additionalProperties: false,
  },
};

export const BROWSER_SESSION_LIST_TOOL = {
  name: 'browser_session_list',
  title: 'List Browser Sessions',
  description: 'List active explicit browser sessions with mode, tab count, and last-active timestamps.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
};

export const BROWSER_SESSION_CLOSE_TOOL = {
  name: 'browser_session_close',
  title: 'Close Browser Session',
  description: 'Close a named browser session handle and release its tracked refs, tabs, and snapshot baselines.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      session_id: {
        type: 'string',
        description: 'Session identifier to close (the implicit "default" session cannot be closed).',
      },
    },
    required: ['session_id'],
    additionalProperties: false,
  },
};

export const BROWSER_SESSION_TOOL_DEFS = [
  BROWSER_SESSION_NEW_TOOL,
  BROWSER_SESSION_LIST_TOOL,
  BROWSER_SESSION_CLOSE_TOOL,
];

export const BROWSER_SESSION_TOOL_NAMES = new Set(BROWSER_SESSION_TOOL_DEFS.map((t) => t.name));
