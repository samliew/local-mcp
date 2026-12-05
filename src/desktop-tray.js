// @ts-check
import SysTrayPkg from 'systray2';

// Minimal valid 16x16 32-bit cyan/navy ICO (Windows) and PNG (macOS/Linux) icons.
const TRAY_ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWUlEQVR42mNgGAWjYBSMglEwCogD/6H4PwoG8f+h+D8KBrH/ofg/Cgax/6H4PwoGsf+h+D8KBrH/ofg/Cgax/6H4PwoGsf+h+D8KBrH/ofg/CgaxR8EoGB4AAO8yC0L4v2aJAAAAAElFTkSuQmCC';

/**
 * Builds a minimal valid 16x16 Windows ICO wrapping the embedded PNG payload.
 *
 * @returns {string}
 */
function buildIcoBase64() {
  const png = Buffer.from(TRAY_ICON_PNG_BASE64, 'base64');
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(1, 4); // Count: 1 image
  header.writeUInt8(16, 6); // Width
  header.writeUInt8(16, 7); // Height
  header.writeUInt8(0, 8); // Color count
  header.writeUInt8(0, 9); // Reserved
  header.writeUInt16LE(1, 10); // Planes
  header.writeUInt16LE(32, 12); // BitCount
  header.writeUInt32LE(png.length, 14); // BytesInRes
  header.writeUInt32LE(22, 18); // ImageOffset
  return Buffer.concat([header, png]).toString('base64');
}

/**
 * @typedef {Object} TrayCallbacks
 * @property {() => Promise<void> | void} onOpenDashboard
 * @property {() => Promise<void> | void} onTogglePause
 * @property {() => Promise<void> | void} onToggleReadOnly
 * @property {() => Promise<void> | void} onToggleFunnel
 * @property {() => Promise<void> | void} [onExtendFunnel30m]
 * @property {() => Promise<void> | void} onQuit
 */

/**
 * @typedef {Object} TrayState
 * @property {boolean} paused
 * @property {boolean} readOnlyMode
 * @property {boolean} funnelActive
 */

/**
 * Cross-platform desktop system tray controller wrapping `systray2`.
 * Gracefully no-ops in headless/CI environments or when disabled.
 */
export class DesktopTray {
  /**
   * @param {{ enabled: boolean, callbacks: TrayCallbacks, log?: (msg: string) => void }} options
   */
  constructor(options) {
    this.enabled = options.enabled;
    this._callbacks = options.callbacks;
    this._log = options.log ?? (() => {});
    /** @type {import('systray2').default | null} */
    this._tray = null;
    /** @type {TrayState} */
    this._state = { paused: false, readOnlyMode: false, funnelActive: false };

    this._statusItem = {
      title: 'Status: Starting...',
      tooltip: 'Current gateway state',
      enabled: false,
      checked: false,
    };
    this._openItem = {
      title: 'Open Dashboard',
      tooltip: 'Open local audit dashboard in browser',
      enabled: true,
      checked: false,
    };
    this._pauseItem = {
      title: 'Pause Proxy (Kill-Switch)',
      tooltip: 'Halt incoming MCP calls',
      enabled: true,
      checked: false,
    };
    this._readOnlyItem = {
      title: 'Read-Only Mode',
      tooltip: 'Block mutating browser tools',
      enabled: true,
      checked: false,
    };
    this._funnelItem = {
      title: 'Tailscale Funnel (Public)',
      tooltip: 'Toggle public Tailscale Funnel',
      enabled: true,
      checked: false,
    };
    this._extendItem = {
      title: 'Extend Funnel +30m',
      tooltip: 'Add 30 minutes to Funnel idle auto-off timer',
      enabled: true,
      checked: false,
    };
    this._quitItem = {
      title: 'Quit Local Browser MCP',
      tooltip: 'Stop proxy and disable Funnel',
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
    this._state = { ...initialState };
    this._syncMenuLabels();

    try {
      const SysTrayCtor = /** @type {typeof import('systray2').default} */ (
        /** @type {unknown} */ (
          /** @type {{ default?: unknown }} */ (/** @type {unknown} */ (SysTrayPkg)).default ?? SysTrayPkg
        )
      );
      const icon = process.platform === 'win32' ? buildIcoBase64() : TRAY_ICON_PNG_BASE64;
      const tray = new SysTrayCtor({
        menu: {
          icon,
          title: '',
          tooltip: 'Local Browser MCP',
          items: [
            this._statusItem,
            this._openItem,
            this._pauseItem,
            this._readOnlyItem,
            this._funnelItem,
            this._extendItem,
            this._quitItem,
          ],
        },
        debug: false,
        copyDir: true,
      });

      tray.onClick((action) => {
        switch (action.seq_id) {
          case 1:
            void this._callbacks.onOpenDashboard();
            break;
          case 2:
            void this._callbacks.onTogglePause();
            break;
          case 3:
            void this._callbacks.onToggleReadOnly();
            break;
          case 4:
            void this._callbacks.onToggleFunnel();
            break;
          case 5:
            void this._callbacks.onExtendFunnel30m?.();
            break;
          case 6:
            void this._callbacks.onQuit();
            break;
          default:
            break;
        }
      });

      await Promise.race([tray.ready(), new Promise((r) => setTimeout(r, 3000))]);
      this._tray = tray;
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
    const modeLabel = this._state.paused ? 'PAUSED' : this._state.readOnlyMode ? 'READ-ONLY' : 'ACTIVE';
    const funnelLabel = this._state.funnelActive ? 'Funnel ON' : 'Local Only';
    this._statusItem.title = `Status: ${modeLabel} • ${funnelLabel}`;
    this._pauseItem.title = this._state.paused ? 'Resume Proxy' : 'Pause Proxy (Kill-Switch)';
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
      this._tray.sendAction({ type: 'update-item', seq_id: 0, item: this._statusItem });
      this._tray.sendAction({ type: 'update-item', seq_id: 2, item: this._pauseItem });
      this._tray.sendAction({ type: 'update-item', seq_id: 3, item: this._readOnlyItem });
      this._tray.sendAction({ type: 'update-item', seq_id: 4, item: this._funnelItem });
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
