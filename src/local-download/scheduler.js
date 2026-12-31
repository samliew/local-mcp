// @ts-check
/**
 * Cron-backed download schedule window enforcer for `LocalDownloadService`.
 *
 * Uses `croner` to invoke `ipc.queueControl('start_queue' | 'stop_queue')` at the
 * configured hourly window boundaries, and cleanly stops all jobs on update or shutdown.
 */
import { Cron } from 'croner';

/**
 * @typedef {Object} DownloadScheduleConfig
 * @property {boolean} enabled
 * @property {number} [startHour]
 * @property {number} [endHour]
 * @property {string} [timezone]
 */

/**
 * @typedef {Object} NormalizedDownloadSchedule
 * @property {boolean} enabled
 * @property {number | null} startHour
 * @property {number | null} endHour
 * @property {string} timezone
 */

/**
 * Validates and normalizes a download schedule configuration.
 *
 * @param {DownloadScheduleConfig} input
 * @returns {NormalizedDownloadSchedule}
 */
export function validateDownloadSchedule(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('Schedule configuration must be an object.');
  }
  const enabled = Boolean(input.enabled);
  const rawTz = typeof input.timezone === 'string' && input.timezone.trim() ? input.timezone.trim() : 'UTC';
  if (rawTz.length > 64) {
    throw new Error('Schedule timezone must be 64 characters or fewer.');
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: rawTz });
  } catch {
    throw new Error(`Invalid IANA timezone "${rawTz}".`);
  }

  /** @type {number | null} */
  let startHour = null;
  /** @type {number | null} */
  let endHour = null;

  if (input.startHour !== undefined && input.startHour !== null) {
    if (!Number.isInteger(input.startHour) || input.startHour < 0 || input.startHour > 23) {
      throw new Error('startHour must be an integer between 0 and 23.');
    }
    startHour = input.startHour;
  }
  if (input.endHour !== undefined && input.endHour !== null) {
    if (!Number.isInteger(input.endHour) || input.endHour < 0 || input.endHour > 23) {
      throw new Error('endHour must be an integer between 0 and 23.');
    }
    endHour = input.endHour;
  }

  if (enabled) {
    if (startHour === null || endHour === null) {
      throw new Error('startHour and endHour are required when enabling a download schedule.');
    }
    if (startHour === endHour) {
      throw new Error('startHour and endHour must differ when enabling a download schedule.');
    }
  }

  return { enabled, startHour, endHour, timezone: rawTz };
}

/**
 * Returns whether `hour` (0–23) falls inside the half-open window `[startHour, endHour)`.
 * Supports overnight wrap-around windows such as `22 -> 6`.
 *
 * @param {number} hour
 * @param {number} startHour
 * @param {number} endHour
 * @returns {boolean}
 */
export function isHourInWindow(hour, startHour, endHour) {
  if (startHour === endHour) return false;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

/**
 * Manages `croner` start/stop queue jobs for `LocalDownloadService`.
 */
export class DownloadScheduler {
  /**
   * @param {{
   *   queueControl: (action: 'start_queue' | 'stop_queue') => Promise<unknown>,
   *   onPersist?: ((schedule: NormalizedDownloadSchedule) => void | Promise<void>) | null,
   *   onError?: ((action: 'start_queue' | 'stop_queue', err: unknown) => void) | null,
   * }} options
   */
  constructor(options) {
    this._queueControl = options.queueControl;
    this._onPersist = options.onPersist ?? null;
    this._onError = options.onError ?? null;
    /** @type {NormalizedDownloadSchedule} */
    this._schedule = { enabled: false, startHour: null, endHour: null, timezone: 'UTC' };
    /** @type {Cron | null} */
    this._startJob = null;
    /** @type {Cron | null} */
    this._stopJob = null;
    /** @type {'start_queue' | 'stop_queue' | null} */
    this._lastAction = null;
    /** @type {string | null} */
    this._lastActionAt = null;
    /** @type {string | null} */
    this._lastError = null;
  }

  /** @returns {NormalizedDownloadSchedule} */
  getSchedule() {
    return { ...this._schedule };
  }

  /**
   * @returns {{
   *   schedule: NormalizedDownloadSchedule,
   *   active: boolean,
   *   startCron: string | null,
   *   stopCron: string | null,
   *   nextStartAt: string | null,
   *   nextStopAt: string | null,
   *   lastAction: 'start_queue' | 'stop_queue' | null,
   *   lastActionAt: string | null,
   *   lastError: string | null,
   * }}
   */
  getStatus() {
    const startCron =
      this._schedule.enabled && this._schedule.startHour !== null ? `0 ${this._schedule.startHour} * * *` : null;
    const stopCron =
      this._schedule.enabled && this._schedule.endHour !== null ? `0 ${this._schedule.endHour} * * *` : null;
    const nextStart = this._startJob?.nextRun() ?? null;
    const nextStop = this._stopJob?.nextRun() ?? null;
    return {
      schedule: { ...this._schedule },
      active: Boolean(this._startJob && this._stopJob),
      startCron,
      stopCron,
      nextStartAt: nextStart ? nextStart.toISOString() : null,
      nextStopAt: nextStop ? nextStop.toISOString() : null,
      lastAction: this._lastAction,
      lastActionAt: this._lastActionAt,
      lastError: this._lastError,
    };
  }

  /**
   * Stops all active cron jobs cleanly so no timers or handles leak.
   */
  stop() {
    if (this._startJob) {
      try {
        this._startJob.stop();
      } catch {
        // ignore stop errors
      }
      this._startJob = null;
    }
    if (this._stopJob) {
      try {
        this._stopJob.stop();
      } catch {
        // ignore stop errors
      }
      this._stopJob = null;
    }
  }

  /** Alias for `stop()`. */
  close() {
    this.stop();
  }

  /**
   * Executes `start_queue` or `stop_queue` safely without throwing unhandled rejections.
   *
   * @param {'start_queue' | 'stop_queue'} action
   * @returns {Promise<boolean>}
   */
  async trigger(action) {
    this._lastAction = action;
    this._lastActionAt = new Date().toISOString();
    try {
      await this._queueControl(action);
      this._lastError = null;
      return true;
    } catch (err) {
      this._lastError = err instanceof Error ? err.message : String(err);
      this._onError?.(action, err);
      return false;
    }
  }

  /**
   * Validates, persists (when `onPersist` is configured), and installs cron jobs
   * for the given schedule window. Always stops prior jobs first.
   *
   * @param {DownloadScheduleConfig} input
   * @param {{ persist?: boolean }} [opts]
   * @returns {Promise<ReturnType<DownloadScheduler['getStatus']> & { ok: true }>}
   */
  async applySchedule(input, opts = {}) {
    const normalized = validateDownloadSchedule(input);

    if (opts.persist !== false && this._onPersist) {
      await this._onPersist({ ...normalized });
    }

    this.stop();
    this._schedule = normalized;

    if (normalized.enabled && normalized.startHour !== null && normalized.endHour !== null) {
      const startCron = `0 ${normalized.startHour} * * *`;
      const stopCron = `0 ${normalized.endHour} * * *`;
      const tz = normalized.timezone;

      this._startJob = new Cron(startCron, { timezone: tz, protect: true, unref: true }, () => {
        void this.trigger('start_queue');
      });
      this._stopJob = new Cron(stopCron, { timezone: tz, protect: true, unref: true }, () => {
        void this.trigger('stop_queue');
      });
    }

    return { ok: true, ...this.getStatus() };
  }
}
