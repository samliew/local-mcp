// @ts-check
/** @type {Promise<any> | null} */
let _notifierPromise = null;
function loadNotifier() {
  return (_notifierPromise ??= import('node-notifier').then((m) => m.default ?? m));
}

/**
 * @typedef {Object} DesktopNotifierOptions
 * @property {boolean} enabled
 * @property {number} [cooldownMs] - Per-event-key throttle window in ms (default 5000).
 * @property {(payload: { title: string, message: string, appID: string, sound: boolean, wait: boolean }, callback: () => void) => void} [sendFn] - Optional custom notification sender (useful for testing).
 */

/**
 * Throttled desktop toast notification wrapper over `node-notifier`.
 * Safely no-ops when disabled or in headless/CI environments.
 */
export class DesktopNotifier {
  /**
   * @param {DesktopNotifierOptions} options
   */
  constructor(options) {
    this.enabled = options.enabled;
    this.cooldownMs = options.cooldownMs ?? 5_000;
    this._sendFn =
      options.sendFn ??
      ((payload, callback) => {
        loadNotifier()
          .then((n) => n.notify(payload, callback))
          .catch(() => callback());
      });
    /** @type {Map<string, number>} */
    this._lastSentByKey = new Map();
  }

  /**
   * Enables or disables notifications at runtime.
   *
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  /**
   * Sends a desktop toast notification if enabled and not throttled by cooldown.
   *
   * @param {string} eventKey
   * @param {string} title
   * @param {string} message
   */
  notify(eventKey, title, message) {
    if (!this.enabled) return;
    const now = Date.now();
    const last = this._lastSentByKey.get(eventKey) ?? 0;
    if (now - last < this.cooldownMs) {
      return;
    }
    if (this._lastSentByKey.size >= 64) {
      for (const [k, ts] of this._lastSentByKey) {
        if (now - ts >= this.cooldownMs) {
          this._lastSentByKey.delete(k);
        }
      }
      while (this._lastSentByKey.size >= 64) {
        const oldestKey = this._lastSentByKey.keys().next().value;
        if (oldestKey === undefined) break;
        this._lastSentByKey.delete(oldestKey);
      }
    }
    this._lastSentByKey.set(eventKey, now);

    try {
      this._sendFn(
        {
          title,
          message,
          appID: 'Local MCP',
          sound: false,
          wait: false,
        },
        () => {}
      );
    } catch {
      // Never crash orchestrator if OS notification subsystem is unavailable.
    }
  }
}
