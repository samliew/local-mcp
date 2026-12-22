// @ts-check
import path from 'node:path';
import { killProcessTree } from './force-stop.js';

const DEFAULT_GRACEFUL_STOP_TIMEOUT_MS = 3_000;

/**
 * @typedef {Object} TrackedProcessRecord
 * @property {number} pid
 * @property {string} name - Normalized executable name substring (e.g. `cmd`, `node`, `powershell`, `cloudflared`).
 * @property {string} label - Human-readable subsystem label (e.g. `preset`, `terminal-pty`, `playwright`, `elevated-worker`).
 * @property {string} startedAt - ISO-8601 timestamp when registered.
 */

/**
 * Extracts a lowercase executable name substring suitable for PID-reuse-safe
 * `forceKillPidIfNameMatches` / PowerShell `ProcessName` verification.
 *
 * @param {string | null | undefined} binOrName
 * @returns {string}
 */
export function normalizeProcessName(binOrName) {
  const raw = String(binOrName ?? '').trim();
  if (!raw) return '';
  const base = path.win32.basename(path.posix.basename(raw));
  return base.replace(/\.(exe|cmd|bat|com)$/i, '').toLowerCase();
}

/**
 * Runs a graceful-stop hook with a bounded timeout, returning `true` if it resolved cleanly
 * before the deadline and `false` if it threw or timed out.
 *
 * @param {() => Promise<unknown> | unknown} hook
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function runGracefulStopHook(hook, timeoutMs) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  try {
    const timed = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(10, timeoutMs));
    });
    const run = Promise.resolve()
      .then(() => hook())
      .then(
        () => true,
        () => false
      );
    return Boolean(await Promise.race([run, timed]));
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

/**
 * Tracks all spawned subprocesses across `local-mcp` services so they can be:
 * 1. Persisted to `state.json` (`trackedProcesses`) for crash/force-stop recovery (`bin/local-mcp.js`, `stop.bat`), and
 * 2. Swept cleanly via `killAll()` on graceful stop or restart (`Orchestrator._performStop()`).
 */
export class ProcessRegistry {
  /**
   * @param {{ killFn?: (pid: number) => Promise<void>, gracefulStopTimeoutMs?: number }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<number, TrackedProcessRecord & { _token?: symbol, _gracefulStop?: (() => Promise<unknown> | unknown) | null }>} */
    this._entries = new Map();
    /** @type {Set<() => void>} */
    this._listeners = new Set();
    /** @type {(pid: number) => Promise<void>} */
    this._killFn = options.killFn ?? ((pid) => killProcessTree(pid));
    this._gracefulStopTimeoutMs = options.gracefulStopTimeoutMs ?? DEFAULT_GRACEFUL_STOP_TIMEOUT_MS;
  }

  /**
   * Subscribes to registry add/remove events.
   *
   * @param {() => void} listener
   * @returns {() => void} Unsubscribe callback.
   */
  onChange(listener) {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  /** @private */
  _notify() {
    for (const fn of this._listeners) {
      try {
        fn();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  /**
   * Registers a live subprocess PID.
   *
   * @param {number | null | undefined} pid
   * @param {{ name?: string, label?: string, gracefulStop?: () => Promise<unknown> | unknown }} [meta]
   * @returns {() => void} Unregister callback.
   */
  registerPid(pid, meta = {}) {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      return () => {};
    }
    const name = normalizeProcessName(meta.name);
    const label = String(meta.label ?? 'subprocess').trim() || 'subprocess';
    const token = Symbol('proc-entry');
    this._entries.set(pid, {
      pid,
      name,
      label,
      startedAt: new Date().toISOString(),
      _token: token,
      _gracefulStop: typeof meta.gracefulStop === 'function' ? meta.gracefulStop : null,
    });
    this._notify();
    return () => {
      const cur = this._entries.get(pid);
      if (cur && cur._token === token) {
        this._entries.delete(pid);
        this._notify();
      }
    };
  }

  /**
   * Registers a `ChildProcess` (or child-like emitter with `.pid`) and automatically
   * unregisters it when it exits, closes, or errors.
   *
   * @param {import('node:child_process').ChildProcess | { pid?: number, once?: (ev: string, fn: (...args: any[]) => void) => unknown, off?: (ev: string, fn: (...args: any[]) => void) => unknown, removeListener?: (ev: string, fn: (...args: any[]) => void) => unknown } | null | undefined} child
   * @param {{ name?: string, label?: string, gracefulStop?: () => Promise<unknown> | unknown }} [meta]
   * @returns {() => void} Unregister callback.
   */
  registerChild(child, meta = {}) {
    if (!child || typeof child.pid !== 'number') {
      return () => {};
    }
    const pid = child.pid;
    const inferredName =
      meta.name ||
      (typeof (/** @type {any} */ (child).spawnfile) === 'string' ? /** @type {any} */ (child).spawnfile : '');
    const unregisterEntry = this.registerPid(pid, {
      name: inferredName,
      label: meta.label,
      gracefulStop: meta.gracefulStop,
    });
    const removeFn =
      typeof child.off === 'function'
        ? child.off.bind(child)
        : typeof child.removeListener === 'function'
          ? child.removeListener.bind(child)
          : null;
    let cleaned = false;
    const done = () => {
      if (cleaned) return;
      cleaned = true;
      if (removeFn) {
        removeFn('exit', done);
        removeFn('close', done);
        removeFn('error', done);
      }
      unregisterEntry();
    };
    if (typeof child.once === 'function') {
      child.once('exit', done);
      child.once('close', done);
      child.once('error', done);
    }
    return done;
  }

  /**
   * Removes a PID from the registry.
   *
   * @param {number | null | undefined} pid
   * @returns {boolean}
   */
  unregisterPid(pid) {
    if (typeof pid !== 'number') return false;
    const removed = this._entries.delete(pid);
    if (removed) {
      this._notify();
    }
    return removed;
  }

  /**
   * Returns a snapshot of currently tracked active subprocesses.
   *
   * @returns {TrackedProcessRecord[]}
   */
  listActive() {
    return Array.from(this._entries.values())
      .map(({ _token: _unusedToken, _gracefulStop: _unusedStop, ...rest }) => ({ ...rest }))
      .sort((a, b) => a.pid - b.pid);
  }

  /** @returns {number} */
  get size() {
    return this._entries.size;
  }

  /**
   * Terminates every tracked subprocess tree and clears the registry.
   * Entries registered with a `gracefulStop` hook (such as the elevated worker IPC shutdown)
   * are given a bounded graceful-stop attempt first; `killFn` is only invoked for entries
   * without a hook or whose graceful-stop hook failed or timed out.
   *
   * @returns {Promise<number[]>} PIDs targeted for termination.
   */
  async killAll() {
    const entries = Array.from(this._entries.values());
    if (entries.length === 0) return [];
    const pids = entries.map((e) => e.pid);
    this._entries.clear();
    this._notify();

    await Promise.allSettled(
      entries.map(async (entry) => {
        if (typeof entry._gracefulStop === 'function') {
          const stoppedCleanly = await runGracefulStopHook(entry._gracefulStop, this._gracefulStopTimeoutMs);
          if (stoppedCleanly) {
            return;
          }
        }
        await this._killFn(entry.pid);
      })
    );
    return pids;
  }
}

/**
 * Shared singleton subprocess registry used across all `local-mcp` services.
 */
export const processRegistry = new ProcessRegistry();
