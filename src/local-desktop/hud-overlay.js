// @ts-check
import { Worker } from 'node:worker_threads';

const HUD_WORKER_URL = new URL('./hud-worker.js', import.meta.url);
const DEFAULT_IDLE_HIDE_MS = 6_000;

/**
 * Manages the pragmatic native click-through HUD overlay worker (`hud-worker.js`).
 * On Windows, spawns a lightweight `worker_threads` Win32 layered window showing a glowing
 * blue border + `"LOCAL MCP ACTIVE - PRESS ESC TO STOP"` pill. On non-Windows platforms,
 * degrades cleanly to a safe no-op without throwing.
 */
export class DesktopHudController {
  /**
   * @param {{
   *   enabled?: boolean,
   *   platform?: NodeJS.Platform,
   *   idleHideMs?: number,
   *   onEscape?: () => void,
   *   workerFactory?: (workerUrl: URL, options: { workerData?: Record<string, unknown> }) => any,
   * }} [options]
   */
  constructor(options = {}) {
    this._platform = options.platform ?? process.platform;
    this._enabled = Boolean(options.enabled);
    this._idleHideMs = Math.max(500, Math.min(60_000, Number(options.idleHideMs) || DEFAULT_IDLE_HIDE_MS));
    this._onEscape = options.onEscape ?? null;
    this._workerFactory =
      options.workerFactory ??
      ((url, opts) => {
        return new Worker(url, opts);
      });

    /** @type {any} */
    this._worker = null;
    this._active = false;
    this._escaped = false;
    /** @type {number | null} */
    this._lastActivityAt = null;
    /** @type {string | null} */
    this._lastError = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._idleTimer = null;
  }

  /** @returns {boolean} */
  get supported() {
    return this._platform === 'win32';
  }

  /** @returns {boolean} */
  get enabled() {
    return this._enabled;
  }

  /** @param {boolean} value */
  setEnabled(value) {
    this._enabled = Boolean(value);
    if (!this._enabled) {
      this.stop();
    }
  }

  /** @returns {boolean} */
  isEscaped() {
    return this._escaped;
  }

  /** Clears the escaped flag before a brand-new user-approved automation turn. */
  resetEscape() {
    this._escaped = false;
  }

  /**
   * Starts the HUD overlay worker if enabled and supported on this platform.
   *
   * @param {{ left?: number, top?: number, width?: number, height?: number }} [bounds]
   * @returns {boolean}
   */
  start(bounds = {}) {
    if (!this._enabled || !this.supported) return false;
    if (this._worker) {
      this._scheduleIdleHide();
      return true;
    }
    this._escaped = false;
    this._lastError = null;
    try {
      const worker = this._workerFactory(HUD_WORKER_URL, {
        workerData: {
          left: bounds.left ?? 0,
          top: bounds.top ?? 0,
          width: bounds.width ?? 0,
          height: bounds.height ?? 0,
        },
      });
      this._worker = worker;
      this._active = true;

      worker.on?.('message', (/** @type {Record<string, unknown>} */ msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'escaped') {
          this._escaped = true;
          this._active = false;
          this._clearIdleTimer();
          this._worker = null;
          try {
            this._onEscape?.();
          } catch {
            // Never throw inside worker message listener.
          }
        } else if (msg.type === 'error') {
          this._lastError = String(msg.message ?? 'HUD overlay error');
          this._active = false;
          this._clearIdleTimer();
          this._worker = null;
        } else if (msg.type === 'stopped') {
          this._active = false;
          this._clearIdleTimer();
          if (this._worker === worker) this._worker = null;
        }
      });

      worker.on?.('error', (/** @type {Error} */ err) => {
        this._lastError = err instanceof Error ? err.message : String(err);
        this._active = false;
        this._clearIdleTimer();
        if (this._worker === worker) this._worker = null;
      });

      worker.on?.('exit', () => {
        this._active = false;
        this._clearIdleTimer();
        if (this._worker === worker) this._worker = null;
      });

      this._scheduleIdleHide();
      return true;
    } catch (err) {
      this._lastError = err instanceof Error ? err.message : String(err);
      this._active = false;
      this._worker = null;
      return false;
    }
  }

  /**
   * Pulses the HUD overlay on desktop input activity (auto-starting it if enabled).
   *
   * @param {Record<string, unknown>} [details]
   */
  notifyActivity(details = {}) {
    this._lastActivityAt = Date.now();
    if (!this._enabled || !this.supported) return;
    if (!this._worker) {
      this.start();
    }
    try {
      this._worker?.postMessage?.({ type: 'activity', ...details });
    } catch {
      // Ignore postMessage race during worker shutdown.
    }
    this._scheduleIdleHide();
  }

  /** Stops the HUD overlay worker cleanly, allowing Win32 handle cleanup before forceful termination. */
  stop() {
    this._clearIdleTimer();
    const w = this._worker;
    this._worker = null;
    this._active = false;
    if (!w) return;
    let settled = false;
    const forceTerminate = () => {
      if (settled) return;
      settled = true;
      try {
        const term = w.terminate?.();
        if (term && typeof term.catch === 'function') term.catch(() => {});
      } catch {
        // Ignore termination errors.
      }
    };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
    };
    const graceTimer = setTimeout(forceTerminate, 750);
    if (typeof graceTimer.unref === 'function') graceTimer.unref();
    if (typeof w.on === 'function') {
      w.on('exit', cleanup);
      w.on('message', (/** @type {any} */ msg) => {
        if (msg && msg.type === 'stopped') {
          cleanup();
          try {
            const term = w.terminate?.();
            if (term && typeof term.catch === 'function') term.catch(() => {});
          } catch {
            // Ignore termination errors.
          }
        }
      });
    }
    try {
      w.postMessage?.({ type: 'stop' });
    } catch {
      clearTimeout(graceTimer);
      forceTerminate();
    }
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _scheduleIdleHide() {
    this._clearIdleTimer();
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      this.stop();
    }, this._idleHideMs);
    this._idleTimer.unref?.();
  }

  /** @returns {{ supported: boolean, enabled: boolean, active: boolean, escaped: boolean, lastActivityAt: number | null, error: string | null }} */
  getStatus() {
    return {
      supported: this.supported,
      enabled: this._enabled,
      active: this._active,
      escaped: this._escaped,
      lastActivityAt: this._lastActivityAt,
      error: this._lastError,
    };
  }
}
