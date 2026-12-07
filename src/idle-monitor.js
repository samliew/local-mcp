// @ts-check

/**
 * @typedef {Object} IdleMonitorOptions
 * @property {number} timeoutMs - Inactivity window in ms (0 disables auto-off).
 * @property {() => Promise<void> | void} onIdleTimeout - Callback fired when idle threshold elapses.
 * @property {() => number} [now] - Injectable clock for testing.
 */

/**
 * @typedef {Object} IdleMonitorSnapshot
 * @property {boolean} enabled
 * @property {boolean} armed
 * @property {number} timeoutMs
 * @property {number | null} lastActivityAt
 * @property {number | null} remainingMs
 */

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Tracks authenticated MCP traffic and triggers an automatic Tailscale Funnel shutoff
 * after the configured inactivity period, with support for quick `+Nm` deadline extensions.
 */
export class IdleMonitor {
  /**
   * @param {IdleMonitorOptions} options
   */
  constructor(options) {
    this.timeoutMs = Math.max(0, options.timeoutMs);
    this._onIdleTimeout = options.onIdleTimeout;
    this._now = options.now ?? (() => Date.now());
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._timer = null;
    this._armed = false;
    /** @type {number | null} */
    this._lastActivityAt = null;
    /** @type {number | null} */
    this._deadlineAt = null;
  }

  /**
   * Arms the idle countdown (called when Tailscale Funnel is enabled).
   */
  arm() {
    if (this.timeoutMs <= 0) {
      this._armed = false;
      this._deadlineAt = null;
      return;
    }
    const now = this._now();
    this._armed = true;
    this._lastActivityAt = now;
    this._deadlineAt = now + this.timeoutMs;
    this._reschedule();
  }

  /**
   * Disarms the idle countdown (called when Tailscale Funnel is turned off or shutting down).
   */
  disarm() {
    this._armed = false;
    this._deadlineAt = null;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /**
   * Records fresh authenticated MCP activity and extends deadline to at least `now + timeoutMs`.
   */
  touch() {
    const now = this._now();
    this._lastActivityAt = now;
    if (this._armed && this.timeoutMs > 0) {
      const candidate = now + this.timeoutMs;
      this._deadlineAt = this._deadlineAt !== null ? Math.max(this._deadlineAt, candidate) : candidate;
      this._reschedule();
    }
  }

  /**
   * Adds `extraMs` to the current Funnel auto-off deadline (or arms a new deadline if currently disarmed).
   *
   * @param {number} extraMs
   */
  extend(extraMs) {
    if (!Number.isFinite(extraMs) || extraMs <= 0) return;
    const now = this._now();
    this._lastActivityAt = now;
    this._armed = true;
    const base = this._deadlineAt !== null && this._deadlineAt > now ? this._deadlineAt : now;
    this._deadlineAt = base + Math.round(extraMs);
    this._reschedule();
  }

  /**
   * Schedules (or reschedules) the single timeout callback for `_deadlineAt`.
   */
  _reschedule() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._armed || this._deadlineAt === null) return;

    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, this._deadlineAt - this._now()));
    this._timer = setTimeout(() => {
      this._timer = null;
      if (!this._armed || this._deadlineAt === null) return;
      if (this._deadlineAt - this._now() > 0) {
        this._reschedule();
        return;
      }
      this._armed = false;
      this._deadlineAt = null;
      void Promise.resolve()
        .then(() => this._onIdleTimeout())
        .catch(() => {});
    }, delay);
    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  /**
   * Returns current idle timer metrics for the local dashboard.
   *
   * @returns {IdleMonitorSnapshot}
   */
  getSnapshot() {
    const enabled = this.timeoutMs > 0 || this._armed;
    let remainingMs = null;
    if (this._armed && this._deadlineAt !== null) {
      remainingMs = Math.max(0, this._deadlineAt - this._now());
    }
    return {
      enabled,
      armed: this._armed,
      timeoutMs: this.timeoutMs,
      lastActivityAt: this._lastActivityAt,
      remainingMs,
    };
  }
}
