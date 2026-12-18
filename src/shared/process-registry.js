// @ts-check
import path from 'node:path';
import { killProcessTree } from './force-stop.js';

/**
 * @typedef {Object} TrackedProcessRecord
 * @property {number} pid
 * @property {string} name - Normalized executable name substring (e.g. `cmd`, `node`, `powershell`, `cloudflared`).
 * @property {string} label - Human-readable subsystem label (e.g. `preset`, `terminal-pty`, `playwright`).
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
 * Tracks all spawned subprocesses across `local-mcp` services so they can be:
 * 1. Persisted to `state.json` (`trackedProcesses`) for crash/force-stop recovery (`bin/local-mcp.js`, `stop.bat`), and
 * 2. Swept cleanly via `killAll()` on graceful stop or restart (`Orchestrator._performStop()`).
 */
export class ProcessRegistry {
  /**
   * @param {{ killFn?: (pid: number) => Promise<void> }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<number, TrackedProcessRecord>} */
    this._entries = new Map();
    /** @type {Set<() => void>} */
    this._listeners = new Set();
    /** @type {(pid: number) => Promise<void>} */
    this._killFn = options.killFn ?? ((pid) => killProcessTree(pid));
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
   * @param {{ name?: string, label?: string }} [meta]
   * @returns {() => void} Unregister callback.
   */
  registerPid(pid, meta = {}) {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      return () => {};
    }
    const name = normalizeProcessName(meta.name);
    const label = String(meta.label ?? 'subprocess').trim() || 'subprocess';
    this._entries.set(pid, {
      pid,
      name,
      label,
      startedAt: new Date().toISOString(),
    });
    this._notify();
    return () => {
      this.unregisterPid(pid);
    };
  }

  /**
   * Registers a `ChildProcess` (or child-like emitter with `.pid`) and automatically
   * unregisters it when it exits, closes, or errors.
   *
   * @param {import('node:child_process').ChildProcess | { pid?: number, once?: (ev: string, fn: (...args: any[]) => void) => unknown } | null | undefined} child
   * @param {{ name?: string, label?: string }} [meta]
   * @returns {() => void} Unregister callback.
   */
  registerChild(child, meta = {}) {
    if (!child || typeof child.pid !== 'number') {
      return () => {};
    }
    const pid = child.pid;
    const inferredName =
      meta.name ??
      (typeof (/** @type {any} */ (child).spawnfile) === 'string' ? /** @type {any} */ (child).spawnfile : '');
    const unregister = this.registerPid(pid, { name: inferredName, label: meta.label });
    if (typeof child.once === 'function') {
      const done = () => unregister();
      child.once('exit', done);
      child.once('close', done);
      child.once('error', done);
    }
    return unregister;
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
      .map((e) => ({ ...e }))
      .sort((a, b) => a.pid - b.pid);
  }

  /** @returns {number} */
  get size() {
    return this._entries.size;
  }

  /**
   * Terminates every tracked subprocess tree and clears the registry.
   *
   * @returns {Promise<number[]>} PIDs targeted for termination.
   */
  async killAll() {
    const pids = Array.from(this._entries.keys());
    if (pids.length === 0) return [];
    this._entries.clear();
    this._notify();
    await Promise.allSettled(pids.map((pid) => this._killFn(pid)));
    return pids;
  }
}

/**
 * Shared singleton subprocess registry used across all `local-mcp` services.
 */
export const processRegistry = new ProcessRegistry();
