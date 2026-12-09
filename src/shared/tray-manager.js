// @ts-check
import { DesktopTray } from './desktop-tray.js';

/**
 * @typedef {Object} ServiceTrayConfig
 * @property {string} id - Service ID ('browser', 'folder', etc.).
 * @property {string} name - Display name ('Local Browser', 'Local Folder').
 * @property {string} dashboardUrl - Direct loopback URL (e.g. 'http://127.0.0.1:8933/browser').
 * @property {boolean} enabled - Whether this service's tray icon is enabled.
 * @property {import('./desktop-tray.js').TrayCallbacks} [callbacks]
 * @property {import('./desktop-tray.js').TrayState} [initialState]
 */

/**
 * Manages one independent desktop system tray icon per active service.
 * Each service's tray icon can be individually enabled or disabled in Shared Settings.
 */
export class TrayManager {
  /**
   * @param {{
   *   trayFactory?: (config: ServiceTrayConfig) => { start: () => Promise<boolean>, stop: () => Promise<void>, updateState?: (s: import('./desktop-tray.js').TrayState) => void },
   *   log?: (msg: string) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this._trayFactory =
      options.trayFactory ??
      ((cfg) => {
        const dt = new DesktopTray({
          enabled: cfg.enabled,
          serviceId: cfg.id,
          serviceName: cfg.name,
          callbacks: cfg.callbacks ?? {
            onOpenDashboard: () => {},
            onToggleFunnel: () => {},
            onTogglePause: () => {},
            onToggleReadOnly: () => {},
            onQuit: () => {},
          },
          log: options.log,
        });
        return {
          start: async () => {
            await dt.start(
              cfg.initialState ?? {
                funnelActive: false,
                paused: false,
                readOnlyMode: false,
              }
            );
            return true;
          },
          stop: () => dt.stop(),
          updateState: (s) => dt.updateState(s),
        };
      });

    /** @type {Map<string, { config: ServiceTrayConfig, tray: { start: () => Promise<boolean>, stop: () => Promise<void>, updateState?: (s: import('./desktop-tray.js').TrayState) => void } }>} */
    this._trays = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this._serviceLocks = new Map();
    this._stopping = false;
  }

  /**
   * Registers and optionally starts a tray icon for a service.
   *
   * @param {ServiceTrayConfig} config
   * @returns {Promise<boolean>}
   */
  async registerService(config) {
    await this.setServiceTrayEnabled(config.id, config.enabled, config);
    return this._trays.has(config.id);
  }

  /**
   * Individually enables or disables a service's tray icon at runtime.
   *
   * @param {string} serviceId
   * @param {boolean} enabled
   * @param {ServiceTrayConfig} [config]
   * @returns {Promise<void>}
   */
  async setServiceTrayEnabled(serviceId, enabled, config) {
    const prev = this._serviceLocks.get(serviceId) ?? Promise.resolve();
    const next = prev.then(async () => {
      const existing = this._trays.get(serviceId);
      if (!enabled) {
        if (existing) {
          await existing.tray.stop();
          this._trays.delete(serviceId);
        }
        return;
      }

      if (this._stopping) return;
      if (existing) return;
      if (!config) {
        throw new Error(`Cannot enable tray for "${serviceId}" without ServiceTrayConfig.`);
      }
      const tray = this._trayFactory({ ...config, enabled: true });
      await tray.start();
      if (this._stopping) {
        await tray.stop().catch(() => {});
        return;
      }
      this._trays.set(serviceId, { config: { ...config, enabled: true }, tray });
    });
    const tracked = next.catch(() => {});
    this._serviceLocks.set(serviceId, tracked);
    try {
      await next;
    } finally {
      if (this._serviceLocks.get(serviceId) === tracked) {
        this._serviceLocks.delete(serviceId);
      }
    }
  }

  /**
   * Returns active tray service IDs.
   *
   * @returns {string[]}
   */
  listActiveTrayServiceIds() {
    return Array.from(this._trays.keys());
  }

  /**
   * Updates tray state on all active trays (or per-service state resolver).
   *
   * @param {import('./desktop-tray.js').TrayState | ((serviceId: string) => import('./desktop-tray.js').TrayState)} stateOrFn
   */
  updateAllStates(stateOrFn) {
    for (const [id, entry] of this._trays.entries()) {
      const next = typeof stateOrFn === 'function' ? stateOrFn(id) : stateOrFn;
      entry.tray.updateState?.(next);
    }
  }

  /**
   * Stops all active service tray icons cleanly.
   *
   * @returns {Promise<void>}
   */
  async stopAll() {
    this._stopping = true;
    await Promise.allSettled(Array.from(this._serviceLocks.values()));
    const entries = Array.from(this._trays.values());
    this._trays.clear();
    await Promise.all(entries.map((e) => e.tray.stop()));
  }
}
