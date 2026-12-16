// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import SysTrayPkg from 'systray2';

const execFileAsync = promisify(execFile);

// Minimal valid 16x16 PNG icon (macOS/Linux fallback).
const TRAY_ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWUlEQVR42mNgGAWjYBSMglEwCogD/6H4PwoG8f+h+D8KBrH/ofg/Cgax/6H4PwoGsf+h+D8KBrH/ofg/Cgax/6H4PwoGsf+h+D8KBrH/ofg/CgaxR8EoGB4AAO8yC0L4v2aJAAAAAElFTkSuQmCC';

/**
 * Queries the Windows registry (`SystemUsesLightTheme`) to determine whether
 * the Windows taskbar/system is using Dark theme (`0` = dark, `1` = light).
 * Defaults to `true` (light icon) if the check fails or is non-Windows.
 *
 * @returns {Promise<boolean>}
 */
export async function detectWindowsDarkTheme() {
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await execFileAsync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
        '/v',
        'SystemUsesLightTheme',
      ],
      { timeout: 500, windowsHide: true }
    );
    const match = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
    if (!match) return true;
    return Number.parseInt(match[1], 16) === 0;
  } catch {
    return true;
  }
}

/**
 * Builds a standard uncompressed 16x16 32-bit BGRA Windows ICO (BITMAPINFOHEADER + XOR + AND mask)
 * rendering a crisp monochrome browser-window silhouette:
 * - `lightIcon = true` (Windows Dark theme): white (`#FFFFFF`) on transparent background.
 * - `lightIcon = false` (Windows Light theme): dark slate (`#1E293B`) on transparent background.
 *
 * @param {boolean} [lightIcon=true]
 * @param {'browser' | 'folder' | string} [iconKind='browser']
 * @returns {string}
 */
export function buildIcoBase64(lightIcon = true, iconKind = 'browser') {
  const w = 16;
  const h = 16;
  const xorSize = w * h * 4; // 1024 bytes (BGRA)
  const andSize = h * 4; // 64 bytes (1-bit mask, 4-byte aligned per row)
  const dibSize = 40 + xorSize + andSize;

  const buf = Buffer.alloc(22 + dibSize);
  // ICONDIR (6 bytes)
  buf.writeUInt16LE(0, 0); // Reserved
  buf.writeUInt16LE(1, 2); // Type: 1 = ICO
  buf.writeUInt16LE(1, 4); // Count: 1 image
  // ICONDIRENTRY (16 bytes)
  buf.writeUInt8(w, 6);
  buf.writeUInt8(h, 7);
  buf.writeUInt8(0, 8);
  buf.writeUInt8(0, 9);
  buf.writeUInt16LE(1, 10); // Planes
  buf.writeUInt16LE(32, 12); // BitCount
  buf.writeUInt32LE(dibSize, 14);
  buf.writeUInt32LE(22, 18); // ImageOffset

  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 22);
  buf.writeInt32LE(w, 26);
  buf.writeInt32LE(h * 2, 30); // Height * 2 for XOR + AND masks
  buf.writeUInt16LE(1, 34); // Planes
  buf.writeUInt16LE(32, 36); // BitCount
  buf.writeUInt32LE(0, 38); // BI_RGB (uncompressed)
  buf.writeUInt32LE(xorSize + andSize, 42);

  // Foreground BGRA: crisp white (#FFFFFF) for dark taskbar, dark slate (#1E293B) for light taskbar
  const fgB = lightIcon ? 255 : 59;
  const fgG = lightIcon ? 255 : 41;
  const fgR = lightIcon ? 255 : 30;

  // Pixel data (bottom-up BGRA): 16x16 browser-window OR tabbed-folder silhouette
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const off = 62 + (y * w + x) * 4;
      let draw;
      if (iconKind === 'folder') {
        // Bottom-up coordinates: y=13..12 top tab (x=1..6), y=2..11 folder body (x=1..14)
        const isTab = (y === 12 || y === 13) && x >= 1 && x <= 6;
        const isBodyBorder =
          y >= 2 &&
          y <= 11 &&
          x >= 1 &&
          x <= 14 &&
          (x === 1 || x === 14 || y === 2 || y === 11 || x === 2 || x === 13 || y === 3);
        const isInnerLine = y === 7 && x >= 4 && x <= 11;
        draw = isTab || isBodyBorder || isInnerLine;
      } else {
        const inBounds = x >= 1 && x <= 14 && y >= 1 && y <= 14;
        const isCorner = (x === 1 || x === 14) && (y === 1 || y === 14);
        const isBorder =
          inBounds &&
          !isCorner &&
          (x === 1 || x === 14 || y === 1 || y === 14 || x === 2 || x === 13 || y === 2 || y === 13);
        const isTitleBar = x >= 2 && x <= 13 && y === 11;
        const isCenter = x >= 6 && x <= 9 && y >= 5 && y <= 8;
        draw = isBorder || isTitleBar || isCenter;
      }
      if (draw) {
        buf[off] = fgB;
        buf[off + 1] = fgG;
        buf[off + 2] = fgR;
        buf[off + 3] = 255;
      }
    }
  }
  return buf.toString('base64');
}

/**
 * @typedef {Object} TrayCallbacks
 * @property {() => Promise<void> | void} onOpenDashboard
 * @property {() => Promise<void> | void} [onOpenSharedSettings]
 * @property {() => Promise<void> | void} [onToggleServiceReadOnly]
 * @property {() => Promise<void> | void} [onDisableService]
 * @property {() => Promise<void> | void} onTogglePause
 * @property {() => Promise<void> | void} onToggleReadOnly
 * @property {() => Promise<void> | void} onToggleFunnel
 * @property {() => Promise<void> | void} [onQuickRestart]
 * @property {() => Promise<void> | void} onQuit
 */

/**
 * @typedef {Object} TrayState
 * @property {boolean} paused
 * @property {boolean} readOnlyMode
 * @property {boolean} [serviceReadOnly]
 * @property {string} [serviceState]
 * @property {boolean} funnelActive
 */

/**
 * Cross-platform desktop system tray controller wrapping `systray2`.
 * Gracefully no-ops in headless/CI environments or when disabled.
 */
export class DesktopTray {
  /**
   * @param {{
   *   enabled: boolean,
   *   serviceId?: string,
   *   serviceName?: string,
   *   callbacks: TrayCallbacks,
   *   log?: (msg: string) => void,
   * }} options
   */
  constructor(options) {
    this.enabled = options.enabled;
    this.serviceId = options.serviceId ?? 'browser';
    this.serviceName = options.serviceName ?? 'Local MCP';
    this._callbacks = options.callbacks;
    this._log = options.log ?? (() => {});
    /** @type {import('systray2').default | null} */
    this._tray = null;
    /** @type {TrayState} */
    this._state = { paused: false, readOnlyMode: false, serviceReadOnly: false, funnelActive: false };

    this._statusItem = {
      title: `${this.serviceName}: Starting...`,
      tooltip: 'Current service state',
      enabled: false,
      checked: false,
    };
    this._openItem = {
      title: `Open ${this.serviceName} Dashboard`,
      tooltip: 'Open service dashboard in browser',
      enabled: true,
      checked: false,
    };
    this._serviceReadOnlyItem = {
      title: `${this.serviceName} Read-Only`,
      tooltip: `Block mutating tools for ${this.serviceName}`,
      enabled: true,
      checked: false,
    };
    this._restartItem = {
      title: `Quick Restart ${this.serviceName}`,
      tooltip: 'Quick restart this service',
      enabled: true,
      checked: false,
    };
    this._disableItem = {
      title: `Disable ${this.serviceName}`,
      tooltip: `Disable the ${this.serviceName} service`,
      enabled: true,
      checked: false,
    };
    this._sharedItem = {
      title: 'Global: Open Shared Settings',
      tooltip: 'Open shared gateway & tunnel settings',
      enabled: true,
      checked: false,
    };
    this._pauseItem = {
      title: 'Global: Pause Proxy',
      tooltip: 'Stop or start incoming Local MCP traffic',
      enabled: true,
      checked: false,
    };
    this._readOnlyItem = {
      title: 'Global: Read-Only Mode',
      tooltip: 'Block mutating tools across all services',
      enabled: true,
      checked: false,
    };
    this._funnelItem = {
      title: 'Global: Public Tunnel (ON/OFF)',
      tooltip: 'Toggle public tunnel',
      enabled: true,
      checked: false,
    };
    this._quitItem = {
      title: 'Quit Local MCP',
      tooltip: 'Stop all services and disable tunnel',
      enabled: true,
      checked: false,
    };
  }

  /**
   * Starts the system tray icon (if enabled). Never throws if OS tray is unavailable.
   *
   * @param {TrayState} initialState
   * @returns {Promise<void>}
   */
  async start(initialState) {
    if (!this.enabled || this._tray) return;
    this._stopped = false;
    this._state = { ...initialState };
    this._syncMenuLabels();

    try {
      const SysTrayCtor = /** @type {typeof import('systray2').default} */ (
        /** @type {unknown} */ (
          /** @type {{ default?: unknown }} */ (/** @type {unknown} */ (SysTrayPkg)).default ?? SysTrayPkg
        )
      );
      const isDarkTheme = process.platform === 'win32' ? await detectWindowsDarkTheme() : false;
      if (this._stopped) return;
      const icon = process.platform === 'win32' ? buildIcoBase64(isDarkTheme, this.serviceId) : TRAY_ICON_PNG_BASE64;
      const tray = new SysTrayCtor({
        menu: {
          icon,
          title: '',
          tooltip: this.serviceName,
          items: [
            this._statusItem,
            this._openItem,
            this._serviceReadOnlyItem,
            this._restartItem,
            this._disableItem,
            SysTrayCtor.separator,
            this._sharedItem,
            this._pauseItem,
            this._readOnlyItem,
            this._funnelItem,
            SysTrayCtor.separator,
            this._quitItem,
          ],
        },
        debug: false,
        copyDir: true,
      });

      const readyPromise = tray.ready();
      readyPromise.catch(() => {});

      /**
       * @param {() => Promise<void> | void} fn
       */
      const runTrayAction = (fn) => {
        void Promise.resolve()
          .then(() => fn())
          .catch((err) => this._log(`[tray] Action error: ${err instanceof Error ? err.message : String(err)}`));
      };

      void Promise.resolve(
        tray.onClick((action) => {
          switch (action.seq_id) {
            case 1:
              runTrayAction(() => this._callbacks.onOpenDashboard());
              break;
            case 2:
              runTrayAction(() => this._callbacks.onToggleServiceReadOnly?.());
              break;
            case 3:
              runTrayAction(() => this._callbacks.onQuickRestart?.());
              break;
            case 4:
              runTrayAction(() => this._callbacks.onDisableService?.());
              break;
            case 6:
              runTrayAction(() => (this._callbacks.onOpenSharedSettings ?? this._callbacks.onOpenDashboard)());
              break;
            case 7:
              runTrayAction(() => this._callbacks.onTogglePause());
              break;
            case 8:
              runTrayAction(() => this._callbacks.onToggleReadOnly());
              break;
            case 9:
              runTrayAction(() => this._callbacks.onToggleFunnel());
              break;
            case 11:
              runTrayAction(() => this._callbacks.onQuit());
              break;
            default:
              break;
          }
        })
      ).catch(() => {});

      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let readyTimer;
      let trayReady = false;
      try {
        await Promise.race([
          readyPromise.then(() => {
            trayReady = true;
          }),
          new Promise((r) => {
            readyTimer = setTimeout(r, 3000);
            if (typeof readyTimer.unref === 'function') {
              readyTimer.unref();
            }
          }),
        ]);
      } finally {
        if (readyTimer !== undefined) {
          clearTimeout(readyTimer);
        }
      }
      if (this._stopped || !trayReady) {
        try {
          await tray.kill(false);
        } catch {
          // Ignore teardown error on cancelled/timed-out start.
        }
        if (!this._stopped && !trayReady) {
          throw new Error('System tray timed out waiting for ready event');
        }
        return;
      }
      this._tray = tray;
      if (typeof tray.onExit === 'function') {
        tray.onExit(() => {
          if (this._tray === tray) this._tray = null;
        });
      }
    } catch (err) {
      this._log(
        `[tray] System tray unavailable (${err instanceof Error ? err.message : String(err)}); continuing without tray.`
      );
      this._tray = null;
    }
  }

  /**
   * Synchronizes internal item titles/checked states with `_state`.
   */
  _syncMenuLabels() {
    const effectiveReadOnly = Boolean(this._state.serviceReadOnly || this._state.readOnlyMode);
    const isNotInstalled = this._state.serviceState === 'not_installed';
    const modeLabel = this._state.paused
      ? 'STOPPED'
      : isNotInstalled
        ? 'NOT INSTALLED'
        : effectiveReadOnly
          ? 'READ-ONLY'
          : 'ACTIVE';
    const funnelLabel = this._state.funnelActive ? 'Tunnel ON' : 'Local Only';
    this._statusItem.title = `${this.serviceName}: ${modeLabel} • ${funnelLabel}`;
    this._serviceReadOnlyItem.checked = effectiveReadOnly;
    this._serviceReadOnlyItem.enabled = !this._state.readOnlyMode;
    this._pauseItem.title = this._state.paused ? 'Global: Resume Proxy' : 'Global: Pause Proxy';
    this._pauseItem.checked = this._state.paused;
    this._readOnlyItem.checked = this._state.readOnlyMode;
    this._funnelItem.checked = this._state.funnelActive;
  }

  /**
   * Updates tray menu labels and checkmarks live.
   *
   * @param {TrayState} nextState
   */
  updateState(nextState) {
    this._state = { ...nextState };
    this._syncMenuLabels();
    if (!this._tray) return;

    try {
      void Promise.resolve(this._tray.sendAction({ type: 'update-item', seq_id: 0, item: this._statusItem })).catch(
        () => {}
      );
      void Promise.resolve(
        this._tray.sendAction({ type: 'update-item', seq_id: 2, item: this._serviceReadOnlyItem })
      ).catch(() => {});
      void Promise.resolve(this._tray.sendAction({ type: 'update-item', seq_id: 7, item: this._pauseItem })).catch(
        () => {}
      );
      void Promise.resolve(this._tray.sendAction({ type: 'update-item', seq_id: 8, item: this._readOnlyItem })).catch(
        () => {}
      );
      void Promise.resolve(this._tray.sendAction({ type: 'update-item', seq_id: 9, item: this._funnelItem })).catch(
        () => {}
      );
    } catch {
      // Ignore if tray process already exited.
    }
  }

  /**
   * Cleanly terminates the system tray helper process.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this._stopped = true;
    const tray = this._tray;
    this._tray = null;
    if (!tray) return;
    try {
      await tray.kill(false);
    } catch {
      // Ignore already exited tray.
    }
  }
}
