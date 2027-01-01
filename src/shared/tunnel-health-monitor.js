// @ts-check

/**
 * @typedef {'STARTING' | 'HEALTHY' | 'DEGRADED' | 'RECOVERING' | 'FAILED'} TunnelHealthState
 */

/**
 * @typedef {Object} TunnelHealthStatus
 * @property {TunnelHealthState} state
 * @property {number} consecutiveFailures
 * @property {number} totalChecks
 * @property {number} totalRecoveries
 * @property {string | null} lastCheckAt
 * @property {string | null} lastHealthyAt
 * @property {string | null} lastRecoveryAt
 * @property {string | null} lastError
 * @property {string | null} probeUrl
 */

/**
 * @typedef {Object} TunnelHealthMonitorOptions
 * @property {number} [intervalMs]
 * @property {number} [probeTimeoutMs]
 * @property {number} [maxConsecutiveFailures]
 * @property {number[]} [backoffScheduleMs]
 * @property {number} [jitterRatio]
 * @property {typeof fetch} [fetchFn]
 * @property {() => string | null} getProbeUrl
 * @property {() => Promise<string | null>} onRecover
 * @property {(status: TunnelHealthStatus) => void} [onStateChange]
 * @property {(info: { oldUrl: string | null, newUrl: string | null, attempt: number }) => void} [onRecovered]
 * @property {(info: { error: string, attempt: number }) => void} [onFailed]
 */

const DEFAULT_BACKOFF_SCHEDULE_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const MAX_BACKOFF_MS = 60_000;

/**
 * Periodic HTTP liveness prober and auto-recovery state machine for Cloudflare Quick Tunnels.
 *
 * State machine:
 *   STARTING -> HEALTHY -> DEGRADED (1..N-1 failures) -> RECOVERING (N failures) -> HEALTHY | FAILED
 */
export class TunnelHealthMonitor {
  /**
   * @param {TunnelHealthMonitorOptions} options
   */
  constructor(options) {
    this.intervalMs = options.intervalMs ?? 30_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
    this.maxConsecutiveFailures = Math.max(1, options.maxConsecutiveFailures ?? 3);
    this.backoffScheduleMs =
      Array.isArray(options.backoffScheduleMs) && options.backoffScheduleMs.length > 0
        ? options.backoffScheduleMs
        : DEFAULT_BACKOFF_SCHEDULE_MS;
    this.jitterRatio = options.jitterRatio ?? 0.15;
    this._fetch = options.fetchFn ?? fetch;
    this._getProbeUrl = options.getProbeUrl;
    this._onRecover = options.onRecover;
    this._onStateChange = options.onStateChange ?? null;
    this._onRecovered = options.onRecovered ?? null;
    this._onFailed = options.onFailed ?? null;

    /** @type {TunnelHealthState} */
    this._state = 'STARTING';
    this._consecutiveFailures = 0;
    this._startingNullChecks = 0;
    this._totalChecks = 0;
    this._totalRecoveries = 0;
    this._recoveryAttempt = 0;
    /** @type {string | null} */
    this._lastCheckAt = null;
    /** @type {string | null} */
    this._lastHealthyAt = null;
    /** @type {string | null} */
    this._lastRecoveryAt = null;
    /** @type {string | null} */
    this._lastError = null;
    /** @type {string | null} */
    this._probeUrl = null;

    /** @type {ReturnType<typeof setInterval> | null} */
    this._timer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._backoffTimer = null;
    /** @type {((value: unknown) => void) | null} */
    this._backoffResolve = null;
    this._stopped = true;
    this._checking = false;
    this._recovering = false;
    this._recoveryGen = 0;
  }

  /**
   * Starts periodic health probing (no-op timer if `intervalMs <= 0`).
   */
  start() {
    this.stop();
    this._stopped = false;
    this._consecutiveFailures = 0;
    this._startingNullChecks = 0;
    this._recoveryAttempt = 0;
    this._lastError = null;
    this._setState('STARTING');

    if (this.intervalMs <= 0) {
      return;
    }

    this._timer = setInterval(() => {
      void this.checkOnce();
    }, this.intervalMs);
    this._timer.unref?.();
  }

  /**
   * Stops periodic probing and cancels any pending recovery backoff timer.
   */
  stop() {
    this._stopped = true;
    this._recoveryGen += 1;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._backoffTimer) {
      clearTimeout(this._backoffTimer);
      this._backoffTimer = null;
    }
    if (this._backoffResolve) {
      const resolve = this._backoffResolve;
      this._backoffResolve = null;
      resolve(undefined);
    }
  }

  /**
   * Resets failure counters after an external or manual tunnel regeneration.
   */
  resetHealthy() {
    this._recoveryGen += 1;
    if (this._backoffTimer) {
      clearTimeout(this._backoffTimer);
      this._backoffTimer = null;
    }
    if (this._backoffResolve) {
      const resolve = this._backoffResolve;
      this._backoffResolve = null;
      resolve(undefined);
    }
    this._consecutiveFailures = 0;
    this._recoveryAttempt = 0;
    this._lastError = null;
    this._lastHealthyAt = new Date().toISOString();
    this._setState('HEALTHY');
  }

  /**
   * Returns a snapshot of the current health status.
   *
   * @returns {TunnelHealthStatus}
   */
  getStatus() {
    return {
      state: this._state,
      consecutiveFailures: this._consecutiveFailures,
      totalChecks: this._totalChecks,
      totalRecoveries: this._totalRecoveries,
      lastCheckAt: this._lastCheckAt,
      lastHealthyAt: this._lastHealthyAt,
      lastRecoveryAt: this._lastRecoveryAt,
      lastError: this._lastError,
      probeUrl: this._probeUrl,
    };
  }

  /**
   * Executes a single HTTP liveness probe against `<publicUrl>/mcp`.
   * Expects `200`, `401`, or `405` to confirm end-to-end routing through Cloudflare.
   *
   * @returns {Promise<TunnelHealthStatus>}
   */
  async checkOnce() {
    if (this._stopped || this._checking || this._recovering) {
      return this.getStatus();
    }
    this._checking = true;
    try {
      const baseUrl = this._getProbeUrl();
      if (!baseUrl) {
        this._probeUrl = null;
        if (this._state === 'STARTING') {
          this._startingNullChecks += 1;
          if (this._startingNullChecks >= this.maxConsecutiveFailures * 2) {
            this._recordFailure('Quick tunnel failed to obtain a public URL during startup.');
            if (this._consecutiveFailures >= this.maxConsecutiveFailures && !this._stopped) {
              await this._recover(null);
            }
          }
        } else {
          this._recordFailure('Quick tunnel public URL is unavailable.');
          if (this._consecutiveFailures >= this.maxConsecutiveFailures && !this._stopped) {
            await this._recover(null);
          }
        }
        return this.getStatus();
      }
      this._startingNullChecks = 0;

      const targetUrl = `${baseUrl.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`;
      this._probeUrl = targetUrl;
      this._totalChecks += 1;
      this._lastCheckAt = new Date().toISOString();

      try {
        const res = await this._fetch(targetUrl, {
          method: 'HEAD',
          redirect: 'manual',
          signal: AbortSignal.timeout(this.probeTimeoutMs),
        });
        if (res.status === 200 || res.status === 401 || res.status === 405) {
          this._consecutiveFailures = 0;
          this._recoveryAttempt = 0;
          this._lastError = null;
          this._lastHealthyAt = this._lastCheckAt;
          this._setState('HEALTHY');
        } else {
          this._recordFailure(`Unexpected tunnel probe HTTP status ${res.status}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this._recordFailure(`Tunnel probe failed: ${msg}`);
      }

      if (this._consecutiveFailures >= this.maxConsecutiveFailures && !this._stopped) {
        await this._recover(baseUrl);
      }

      return this.getStatus();
    } finally {
      this._checking = false;
    }
  }

  /**
   * Computes backoff delay with jitter for the given recovery attempt (0-indexed).
   *
   * @param {number} attempt
   * @returns {number}
   */
  computeBackoffMs(attempt) {
    const idx = Math.min(Math.max(0, attempt), this.backoffScheduleMs.length - 1);
    const base = Math.min(MAX_BACKOFF_MS, this.backoffScheduleMs[idx] ?? MAX_BACKOFF_MS);
    if (base <= 0 || this.jitterRatio <= 0) return base;
    const delta = base * this.jitterRatio;
    const jittered = base + (Math.random() * 2 - 1) * delta;
    return Math.max(0, Math.round(jittered));
  }

  /**
   * @param {string} errorMsg
   */
  _recordFailure(errorMsg) {
    this._consecutiveFailures += 1;
    this._lastError = errorMsg;
    if (this._consecutiveFailures < this.maxConsecutiveFailures) {
      this._setState('DEGRADED');
    } else {
      this._setState('RECOVERING');
    }
  }

  /**
   * @param {string | null} oldUrl
   * @returns {Promise<void>}
   */
  async _recover(oldUrl) {
    if (this._recovering || this._stopped) return;
    this._recovering = true;
    const myGen = this._recoveryGen;
    const attempt = this._recoveryAttempt;
    this._recoveryAttempt += 1;
    this._setState('RECOVERING');

    try {
      const waitMs = this.computeBackoffMs(attempt);
      if (waitMs > 0) {
        await new Promise((resolve) => {
          this._backoffResolve = resolve;
          this._backoffTimer = setTimeout(() => {
            this._backoffTimer = null;
            this._backoffResolve = null;
            resolve(undefined);
          }, waitMs);
        });
      }
      if (this._stopped || this._recoveryGen !== myGen) return;

      const newUrl = await this._onRecover();
      if (this._stopped || this._recoveryGen !== myGen) return;
      if (!newUrl) {
        throw new Error('Tunnel recovery completed without a public URL.');
      }

      this._consecutiveFailures = 0;
      this._recoveryAttempt = 0;
      this._totalRecoveries += 1;
      this._lastRecoveryAt = new Date().toISOString();
      this._lastHealthyAt = this._lastRecoveryAt;
      this._lastError = null;
      this._probeUrl = newUrl ? `${newUrl.replace(/\/+$/, '')}/.well-known/oauth-authorization-server` : null;
      this._setState('HEALTHY');
      this._onRecovered?.({ oldUrl, newUrl, attempt });
    } catch (err) {
      if (this._stopped || this._recoveryGen !== myGen) return;
      const msg = err instanceof Error ? err.message : String(err);
      this._lastError = msg;
      this._setState('FAILED');
      this._onFailed?.({ error: msg, attempt });
    } finally {
      this._recovering = false;
    }
  }

  /**
   * @param {TunnelHealthState} next
   */
  _setState(next) {
    this._state = next;
    this._onStateChange?.(this.getStatus());
  }
}
