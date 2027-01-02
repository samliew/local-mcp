// @ts-check
import { Worker } from 'node:worker_threads';

const HUD_WORKER_URL = new URL('./hud-worker.js', import.meta.url);
const DEFAULT_IDLE_HIDE_MS = 6_000;
export const HUD_STOP_GRACE_MS = 750;
export const HUD_DONE_HIDE_MS = 1_400;

/**
 * @typedef {{ left?: number, top?: number, width?: number, height?: number }} HudBounds
 */

/**
 * Normalizes optional desktop bounds to finite integer values when width and height are positive.
 *
 * @param {HudBounds | null | undefined} bounds
 * @returns {{ left: number, top: number, width: number, height: number } | null}
 */
function normalizeHudBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const left = Number(bounds.left ?? 0);
  const top = Number(bounds.top ?? 0);
  return {
    left: Number.isFinite(left) ? Math.round(left) : 0,
    top: Number.isFinite(top) ? Math.round(top) : 0,
    width: Math.round(width),
    height: Math.round(height),
  };
}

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
   *   bounds?: HudBounds | null,
   *   getBounds?: () => HudBounds | null | undefined,
   *   inputAdapter?: { getVirtualBounds?: () => HudBounds | null | undefined } | null,
   *   onEscape?: () => void,
   *   workerFactory?: (workerUrl: URL, options: { workerData?: Record<string, unknown> }) => any,
   * }} [options]
   */
  constructor(options = {}) {
    this._platform = options.platform ?? process.platform;
    this._enabled = Boolean(options.enabled);
    this._idleHideMs = Math.max(500, Math.min(60_000, Number(options.idleHideMs) || DEFAULT_IDLE_HIDE_MS));
    this._bounds = normalizeHudBounds(options.bounds);
    this._getBounds = typeof options.getBounds === 'function' ? options.getBounds : null;
    this._inputAdapter = options.inputAdapter ?? null;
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
    /** @type {'idle' | 'active' | 'paused' | 'aborted' | 'done'} */
    this._hudState = 'idle';
    /** @type {number | null} */
    this._pausedSecondsRemaining = null;
    /** @type {number | null} */
    this._lastActivityAt = null;
    /** @type {string | null} */
    this._lastError = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._idleTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._doneTimer = null;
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

  /** @param {HudBounds | null} bounds */
  setBounds(bounds) {
    this._bounds = normalizeHudBounds(bounds);
  }

  /** @param {(() => HudBounds | null | undefined) | null} provider */
  setBoundsProvider(provider) {
    this._getBounds = typeof provider === 'function' ? provider : null;
  }

  /** @returns {boolean} */
  isEscaped() {
    return this._escaped;
  }

  /** Clears the escaped flag before a brand-new user-approved automation turn. */
  resetEscape() {
    this._escaped = false;
    if (this._hudState === 'aborted') {
      this._hudState = 'idle';
    }
  }

  /**
   * Resolves virtual desktop bounds from explicit call args, bounds provider, inputAdapter,
   * or configured defaults. Returns `{ left: 0, top: 0, width: 0, height: 0 }` when unset so
   * `hud-worker.js` queries Win32 virtual screen metrics (falling back to primary display).
   *
   * @param {HudBounds} [bounds]
   * @returns {{ left: number, top: number, width: number, height: number }}
   */
  _resolveBounds(bounds) {
    const explicit = normalizeHudBounds(bounds);
    if (explicit) return explicit;
    try {
      const provided = normalizeHudBounds(this._getBounds?.());
      if (provided) return provided;
    } catch {
      // Fall back to inputAdapter/default bounds if provider throws.
    }
    try {
      const adapterBounds = normalizeHudBounds(this._inputAdapter?.getVirtualBounds?.());
      if (adapterBounds) return adapterBounds;
    } catch {
      // Fall back to default bounds if adapter lookup throws.
    }
    if (this._bounds) return { ...this._bounds };
    return { left: 0, top: 0, width: 0, height: 0 };
  }

  /**
   * Starts the HUD overlay worker if enabled, supported, and not halted by ESC.
   * Never clears `_escaped`; call `resetEscape()` explicitly on a new user-approved turn.
   *
   * @param {HudBounds} [bounds]
   * @returns {boolean}
   */
  start(bounds = {}) {
    if (!this._enabled || !this.supported || this._escaped) return false;
    if (this._worker) {
      this._scheduleIdleHide();
      return true;
    }
    this._lastError = null;
    const resolvedBounds = this._resolveBounds(bounds);
    try {
      const worker = this._workerFactory(HUD_WORKER_URL, {
        workerData: {
          left: resolvedBounds.left,
          top: resolvedBounds.top,
          width: resolvedBounds.width,
          height: resolvedBounds.height,
        },
      });
      this._worker = worker;
      this._active = true;
      this._hudState = 'active';
      this._pausedSecondsRemaining = null;

      worker.on?.('message', (/** @type {Record<string, unknown>} */ msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'escaped') {
          this._escaped = true;
          this._active = false;
          this._hudState = 'aborted';
          this._pausedSecondsRemaining = null;
          this._clearIdleTimer();
          const stale = this._worker;
          this._worker = null;
          if (stale) {
            this._stopWorkerGracefully(stale, false);
          }
          try {
            this._onEscape?.();
          } catch {
            // Never throw inside worker message listener.
          }
        } else if (msg.type === 'error') {
          this._lastError = String(msg.message ?? 'HUD overlay error');
          this._active = false;
          this._clearIdleTimer();
          const stale = this._worker;
          this._worker = null;
          if (stale) {
            this._stopWorkerGracefully(stale, false);
          }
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
   * Pulses the HUD overlay on desktop input activity (auto-starting it if enabled and not escaped).
   *
   * @param {Record<string, unknown>} [details]
   */
  notifyActivity(details = {}) {
    this._lastActivityAt = Date.now();
    if (!this._enabled || !this.supported || this._escaped) return;
    this._clearDoneTimer();
    this._hudState = 'active';
    this._pausedSecondsRemaining = null;
    if (!this._worker) {
      const explicitBounds =
        details && typeof details === 'object' && details.bounds && typeof details.bounds === 'object'
          ? /** @type {HudBounds} */ (details.bounds)
          : undefined;
      this.start(explicitBounds);
    }
    try {
      this._worker?.postMessage?.({ type: 'activity', hudState: 'active', ...details });
    } catch {
      // Ignore postMessage race during worker shutdown.
    }
    this._scheduleIdleHide();
  }

  /**
   * Transitions the HUD overlay to one of the 4 co-driving states (`active`, `paused`, `aborted`, `done`)
   * or `idle` (hides cleanly). Safe no-op on unsupported platforms while still tracking state.
   *
   * @param {'idle' | 'active' | 'paused' | 'aborted' | 'done'} state
   * @param {{ remainingSecs?: number | null, bannerText?: string, bounds?: HudBounds }} [details]
   */
  setState(state, details = {}) {
    this._clearDoneTimer();
    if (state === 'idle') {
      this._hudState = 'idle';
      this._pausedSecondsRemaining = null;
      this.stop();
      return;
    }
    if (state === 'aborted') {
      this._hudState = 'aborted';
      this._escaped = true;
      this._pausedSecondsRemaining = null;
      this._clearIdleTimer();
      try {
        this._worker?.postMessage?.({
          type: 'state',
          hudState: 'aborted',
          bannerText: details.bannerText ?? 'STOPPED BY USER - CONTROL RETURNED',
        });
      } catch {
        // Ignore postMessage race.
      }
      return;
    }
    if (state === 'paused') {
      this._hudState = 'paused';
      const rem =
        typeof details.remainingSecs === 'number' && Number.isFinite(details.remainingSecs)
          ? Math.max(0, Math.ceil(details.remainingSecs))
          : null;
      this._pausedSecondsRemaining = rem;
      this._clearIdleTimer();
      const bannerText =
        details.bannerText ?? (rem !== null ? `PAUSED - HUMAN CONTROL ${rem}S` : 'PAUSED - HUMAN CONTROL');
      if (this._enabled && this.supported && !this._escaped) {
        if (!this._worker) this.start(details.bounds);
        try {
          this._worker?.postMessage?.({ type: 'state', hudState: 'paused', bannerText });
        } catch {
          // Ignore postMessage race.
        }
      }
      return;
    }
    if (state === 'done') {
      this._hudState = 'done';
      this._pausedSecondsRemaining = null;
      this._clearIdleTimer();
      if (this._enabled && this.supported && !this._escaped && this._worker) {
        try {
          this._worker.postMessage?.({
            type: 'state',
            hudState: 'done',
            bannerText: details.bannerText ?? 'LOCAL MCP DONE',
          });
        } catch {
          // Ignore postMessage race.
        }
        this._doneTimer = setTimeout(() => {
          this._doneTimer = null;
          this._hudState = 'idle';
          this.stop();
        }, HUD_DONE_HIDE_MS);
        this._doneTimer.unref?.();
      } else {
        this._hudState = 'idle';
      }
      return;
    }
    // active
    this._hudState = 'active';
    this._pausedSecondsRemaining = null;
    if (this._enabled && this.supported && !this._escaped) {
      if (!this._worker) this.start(details.bounds);
      try {
        this._worker?.postMessage?.({
          type: 'state',
          hudState: 'active',
          bannerText: details.bannerText,
        });
      } catch {
        // Ignore postMessage race.
      }
      this._scheduleIdleHide();
    }
  }

  /** Stops the HUD overlay worker cleanly, allowing Win32 handle cleanup before forceful termination. */
  stop() {
    this._clearIdleTimer();
    this._clearDoneTimer();
    const w = this._worker;
    this._worker = null;
    this._active = false;
    if (this._hudState !== 'aborted') {
      this._hudState = 'idle';
    }
    this._pausedSecondsRemaining = null;
    if (!w) return;
    this._stopWorkerGracefully(w, true);
  }

  /**
   * Waits up to `HUD_STOP_GRACE_MS` for the worker to emit `'stopped'` or `'exit'` before calling `terminate()`.
   *
   * @param {any} w
   * @param {boolean} sendStop
   */
  _stopWorkerGracefully(w, sendStop) {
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
    const graceTimer = setTimeout(forceTerminate, HUD_STOP_GRACE_MS);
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
    if (sendStop) {
      try {
        w.postMessage?.({ type: 'stop' });
      } catch {
        clearTimeout(graceTimer);
        forceTerminate();
      }
    }
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _clearDoneTimer() {
    if (this._doneTimer) {
      clearTimeout(this._doneTimer);
      this._doneTimer = null;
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

  /** @returns {{ supported: boolean, enabled: boolean, active: boolean, state: 'idle' | 'active' | 'paused' | 'aborted' | 'done', pausedSecondsRemaining: number | null, escaped: boolean, lastActivityAt: number | null, error: string | null }} */
  getStatus() {
    return {
      supported: this.supported,
      enabled: this._enabled,
      active: this._active,
      state: this._hudState,
      pausedSecondsRemaining: this._pausedSecondsRemaining,
      escaped: this._escaped,
      lastActivityAt: this._lastActivityAt,
      error: this._lastError,
    };
  }
}
