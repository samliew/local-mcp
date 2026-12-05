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

/**
 * Tracks authenticated MCP traffic and triggers an automatic Tailscale Funnel shutoff
 * after the configured inactivity period.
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
  }

  /**
   * Arms the idle countdown (called when Tailscale Funnel is enabled).
   */
  arm() {
    if (this.timeoutMs <= 0) {
      this._armed = false;
      return;
    }
    this._armed = true;
    this._lastActivityAt = this._now();
    this._reschedule();
  }

  /**
   * Disarms the idle countdown (called when Tailscale Funnel is turned off or shutting down).
   */
  disarm() {
    this._armed = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /**
   * Records fresh authenticated MCP activity and resets the countdown if armed.
   */
  touch() {
    this._lastActivityAt = this._now();
    if (this._armed && this.timeoutMs > 0) {
      this._reschedule();
    }
  }

  /**
   * Schedules (or reschedules) the single timeout callback.
   */
  _reschedule() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._armed || this.timeoutMs <= 0) return;

    this._timer = setTimeout(() => {
      this._timer = null;
      if (!this._armed) return;
      this._armed = false;
      void this._onIdleTimeout();
    }, this.timeoutMs);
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
    const enabled = this.timeoutMs > 0;
    let remainingMs = null;
    if (enabled && this._armed && this._lastActivityAt !== null) {
      remainingMs = Math.max(0, this.timeoutMs - (this._now() - this._lastActivityAt));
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
