// @ts-check
import { sleepAbortable } from '../shared/mcp-service-base.js';
import { createDarwinInputBackend } from './input-darwin.js';
import { createWin32InputBackend } from './input-win32.js';
import { createWaylandInputBackend } from './input-wayland.js';
import { createX11InputBackend } from './input-x11.js';

export const TAKEOVER_DEADBAND_PX = 24;
export const DEFAULT_CORNER_FAILSAFE_PX = 4;
export const DEFAULT_MAX_ACTIONS_PER_MINUTE = 300;
export const DEFAULT_CODRIVE_RESUME_IDLE_SECS = 15;
export const DEFAULT_CODRIVE_MAX_PAUSE_SECS = 60;
export const DEFAULT_CODRIVE_POLL_MS = 250;
export const DEFAULT_PASTE_SETTLE_MS = 120;
export const AUTO_PASTE_LENGTH_THRESHOLD = 40;
export const TERMINAL_PROCESS_ALLOWLIST = new Set([
  'windowsterminal',
  'cmd',
  'powershell',
  'pwsh',
  'mintty',
  'alacritty',
  'kitty',
  'wezterm',
  'konsole',
  'gnome-terminal',
  'xterm',
  'tilix',
  'iterm2',
  'terminal',
]);

/**
 * Checks whether an active window metadata object matches a known terminal emulator.
 *
 * @param {{ processName?: string, title?: string } | null | undefined} win
 * @returns {boolean}
 */
export function isTerminalActiveWindow(win) {
  if (!win || typeof win !== 'object') return false;
  const rawProc = String(win.processName ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.exe$/i, '');
  if (rawProc && TERMINAL_PROCESS_ALLOWLIST.has(rawProc)) return true;
  for (const name of TERMINAL_PROCESS_ALLOWLIST) {
    if (rawProc && (rawProc === name || rawProc.includes(name))) return true;
  }
  return false;
}
export const MAX_SCROLL_NOTCHES = 20;
export const MAX_TYPE_CHARS = 2_000;
export const MAX_TYPE_DELAY_MS = 100;
export const DEFAULT_TYPE_DELAY_MS = 8;

const VALID_MOUSE_ACTIONS = new Set(['move', 'click', 'double_click', 'down', 'up', 'drag', 'scroll']);
const VALID_KEYBOARD_ACTIONS = new Set(['type', 'press', 'hotkey', 'down', 'up']);

/**
 * Checks whether a hotkey combination is blocked because it breaks the OS desktop session
 * (`Win+L` / `Meta+L`, `Ctrl+Alt+Del`, and optionally `Alt+F4`).
 *
 * @param {string[]} modifiers
 * @param {string} key
 * @param {{ blockAltF4?: boolean }} [opts]
 * @returns {boolean}
 */
export function isBlockedHotkey(modifiers, key, opts = {}) {
  const all = new Set(
    [...modifiers, key]
      .map((m) =>
        String(m ?? '')
          .trim()
          .toLowerCase()
      )
      .filter(Boolean)
  );
  const hasMeta = all.has('meta') || all.has('win') || all.has('super') || all.has('cmd') || all.has('command');
  const hasCtrl = all.has('ctrl') || all.has('control');
  const hasAlt = all.has('alt');
  if (hasMeta && all.has('l')) return true;
  if (hasCtrl && hasAlt && (all.has('delete') || all.has('del'))) return true;
  if (opts.blockAltF4 && hasAlt && all.has('f4')) return true;
  return false;
}

/**
 * Pre-flight validator for `desktop_input_batch` steps so an invalid later step never causes
 * partial side effects.
 *
 * @param {Array<Record<string, any>>} steps
 * @param {{ blockAltF4?: boolean, hasCaptureViewport?: boolean }} [opts]
 */
export function validateBatchSteps(steps, opts = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('PREFLIGHT_INVALID: Batch must contain at least one step.');
  }
  const heldModifiers = new Set();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== 'object') {
      throw new Error(`PREFLIGHT_INVALID: Step ${i} must be an object.`);
    }
    if (step.kind === 'wait') {
      if (!Number.isFinite(step.ms) || step.ms < 1) {
        throw new Error(`PREFLIGHT_INVALID: Step ${i} wait.ms must be a positive number.`);
      }
      continue;
    }
    if (step.kind === 'mouse') {
      if (!VALID_MOUSE_ACTIONS.has(step.action)) {
        throw new Error(`PREFLIGHT_INVALID: Step ${i} has unsupported mouse action "${step.action}".`);
      }
      if ((step.x === undefined) !== (step.y === undefined)) {
        throw new Error(`PREFLIGHT_INVALID: Step ${i} mouse coordinates require both x and y when provided.`);
      }
      if ((step.toX === undefined) !== (step.toY === undefined)) {
        throw new Error(
          `PREFLIGHT_INVALID: Step ${i} mouse target coordinates require both toX and toY when provided.`
        );
      }
      if (step.action === 'move' && (step.x === undefined || step.y === undefined)) {
        throw new Error(`PREFLIGHT_INVALID: Step ${i} mouse move requires x and y.`);
      }
      if (
        step.action === 'drag' &&
        (step.x === undefined || step.y === undefined || step.toX === undefined || step.toY === undefined)
      ) {
        throw new Error(`PREFLIGHT_INVALID: Step ${i} mouse drag requires x, y, toX, and toY.`);
      }
      const space = step.coordinateSpace ?? 'screen';
      if (space === 'image' && !opts.hasCaptureViewport) {
        throw new Error(
          `PREFLIGHT_INVALID: Step ${i} uses coordinateSpace="image" before any screen_capture viewport has been recorded.`
        );
      }
      const coords = [step.x, step.y, step.toX, step.toY].filter((v) => v !== undefined);
      for (const c of coords) {
        if (typeof c !== 'number' || !Number.isFinite(c)) {
          throw new Error(`PREFLIGHT_INVALID: Step ${i} contains non-finite coordinates.`);
        }
        if (space === 'normalized' && (c < 0 || c > 1)) {
          throw new Error(`PREFLIGHT_INVALID: Step ${i} normalized coordinates must be within [0.0, 1.0].`);
        }
        if (space === 'normalized_1000' && (c < 0 || c > 1000)) {
          throw new Error(`PREFLIGHT_INVALID: Step ${i} normalized_1000 coordinates must be within [0, 1000].`);
        }
      }
      continue;
    }
    if (step.kind === 'keyboard') {
      if (!VALID_KEYBOARD_ACTIONS.has(step.action)) {
        throw new Error(`PREFLIGHT_INVALID: Step ${i} has unsupported keyboard action "${step.action}".`);
      }
      if (step.action === 'type') {
        const text = String(step.text ?? '');
        if (text.includes('\0')) {
          throw new Error(`PREFLIGHT_INVALID: Step ${i} typed text must not contain NUL characters.`);
        }
        if (text.length > MAX_TYPE_CHARS) {
          throw new Error(`PREFLIGHT_INVALID: Step ${i} text exceeds maximum length of ${MAX_TYPE_CHARS} characters.`);
        }
      } else if (step.action === 'hotkey') {
        const key = String(step.key ?? '').trim();
        const mods = Array.isArray(step.modifiers) ? step.modifiers.map(String) : [];
        if (!key) throw new Error(`PREFLIGHT_INVALID: Step ${i} hotkey requires a key.`);
        const combinedMods = Array.from(new Set([...heldModifiers, ...mods]));
        if (isBlockedHotkey(combinedMods, key, { blockAltF4: opts.blockAltF4 })) {
          throw new Error(`BLOCKED_HOTKEY: Step ${i} uses a blocked hotkey combination.`);
        }
      } else if (step.action === 'down') {
        const key = String(step.key ?? '').trim();
        if (!key) throw new Error(`PREFLIGHT_INVALID: Step ${i} down requires a key.`);
        if (isBlockedHotkey(Array.from(heldModifiers), key, { blockAltF4: opts.blockAltF4 })) {
          throw new Error(`BLOCKED_HOTKEY: Step ${i} uses a blocked hotkey combination.`);
        }
        heldModifiers.add(key.toLowerCase());
      } else if (step.action === 'up') {
        const key = String(step.key ?? '').trim();
        if (!key) throw new Error(`PREFLIGHT_INVALID: Step ${i} up requires a key.`);
        heldModifiers.delete(key.toLowerCase());
      } else if (step.action === 'press') {
        const key = String(step.key ?? '').trim();
        if (!key) throw new Error(`PREFLIGHT_INVALID: Step ${i} press requires a key.`);
        if (isBlockedHotkey(Array.from(heldModifiers), key, { blockAltF4: opts.blockAltF4 })) {
          throw new Error(`BLOCKED_HOTKEY: Step ${i} uses a blocked hotkey combination.`);
        }
      }
      continue;
    }
    throw new Error(`PREFLIGHT_INVALID: Step ${i} has unsupported kind "${step.kind}".`);
  }
}

/**
 * Resolves `screen`, `display`, `normalized` (`0.0..1.0`), `normalized_1000` (`0..1000`),
 * or `image` (pixels in the last captured screenshot) coordinates into absolute virtual-screen pixels.
 *
 * @param {{
 *   x: number,
 *   y: number,
 *   coordinateSpace?: 'screen' | 'display' | 'normalized' | 'normalized_1000' | 'image',
 *   virtualBounds: { left: number, top: number, width: number, height: number },
 *   displayBounds?: { left: number, top: number, width: number, height: number } | null,
 *   captureViewport?: import('./capture-helpers.js').CaptureViewport | null,
 *   expectedBounds?: { width: number, height: number } | null,
 * }} opts
 * @returns {{ x: number, y: number }}
 */
export function resolveInputCoordinates(opts) {
  const space = opts.coordinateSpace ?? 'screen';
  const vpBounds = opts.captureViewport
    ? {
        left: opts.captureViewport.physicalLeft,
        top: opts.captureViewport.physicalTop,
        width: opts.captureViewport.physicalWidth,
        height: opts.captureViewport.physicalHeight,
      }
    : null;
  const refBounds = opts.displayBounds ?? vpBounds ?? opts.virtualBounds;

  if (opts.expectedBounds) {
    if (
      Math.round(refBounds.width) !== Math.round(opts.expectedBounds.width) ||
      Math.round(refBounds.height) !== Math.round(opts.expectedBounds.height)
    ) {
      throw new Error(
        `STALE_BOUNDS: Expected display bounds ${opts.expectedBounds.width}x${opts.expectedBounds.height}, but live bounds are ${refBounds.width}x${refBounds.height}.`
      );
    }
  }

  if (space === 'image') {
    const vp = opts.captureViewport;
    if (!vp) {
      throw new Error('IMAGE_VIEWPORT_MISSING: Capture a screenshot first before using coordinateSpace="image".');
    }
    const cx = Math.max(0, Math.min(vp.imageWidth, opts.x));
    const cy = Math.max(0, Math.min(vp.imageHeight, opts.y));
    return {
      x: Math.round(vp.physicalLeft + cx * vp.scaleX),
      y: Math.round(vp.physicalTop + cy * vp.scaleY),
    };
  }

  if (space === 'normalized_1000') {
    if (opts.x < 0 || opts.x > 1000 || opts.y < 0 || opts.y > 1000) {
      throw new Error('Normalized (0..1000) coordinates must be within [0, 1000].');
    }
    return {
      x: Math.round(refBounds.left + (opts.x / 1000) * Math.max(0, refBounds.width - 1)),
      y: Math.round(refBounds.top + (opts.y / 1000) * Math.max(0, refBounds.height - 1)),
    };
  }

  if (space === 'normalized') {
    if (opts.x < 0 || opts.x > 1 || opts.y < 0 || opts.y > 1) {
      throw new Error('Normalized coordinates must be within [0.0, 1.0].');
    }
    return {
      x: Math.round(refBounds.left + opts.x * Math.max(0, refBounds.width - 1)),
      y: Math.round(refBounds.top + opts.y * Math.max(0, refBounds.height - 1)),
    };
  }

  if (space === 'display') {
    return {
      x: Math.round(refBounds.left + opts.x),
      y: Math.round(refBounds.top + opts.y),
    };
  }

  return {
    x: Math.round(opts.x),
    y: Math.round(opts.y),
  };
}

/**
 * @typedef {Object} DesktopInputBackend
 * @property {string} name
 * @property {() => Promise<{ x: number, y: number, virtualBounds: { left: number, top: number, width: number, height: number }, scaleFactor?: number }>} getCursorPosition
 * @property {(x: number, y: number) => Promise<void>} mouseMove
 * @property {(button: 'left' | 'right' | 'middle', phase: 'down' | 'up') => Promise<void>} mouseButton
 * @property {(notches: number, deltaX?: number) => Promise<void>} mouseScroll
 * @property {(key: string, phase: 'down' | 'up') => Promise<void>} keyboardKey
 * @property {(text: string, delayMs?: number, signal?: AbortSignal) => Promise<void>} keyboardType
 * @property {() => Promise<Record<string, unknown>>} [checkPermissions]
 * @property {() => Promise<boolean>} [isEscapeKeyDown]
 * @property {(enabled: boolean) => void} [setAllowWaylandInput]
 */

/**
 * Cross-platform native desktop input coordinator.
 * Enforces single-writer mutex serialisation, coordinate-space normalisation, stale-bounds fencing,
 * physical takeover deadband (`24 px`), held-key/button `finally` release, and elevated-helper delegation.
 */
export class DesktopInputAdapter {
  /**
   * @param {{
   *   platform?: NodeJS.Platform,
   *   backend?: DesktopInputBackend,
   *   elevatedHelper?: import('../shared/elevated-helper.js').ElevatedHelper | null,
   *   takeoverDeadbandPx?: number,
   *   dragStepDelayMs?: number,
   *   pasteSettleMs?: number,
   *   allowWaylandInput?: boolean,
   *   preferWaylandInput?: boolean,
   *   env?: NodeJS.ProcessEnv,
   *   clipboard?: { readText: () => Promise<string>, writeText: (text: string) => Promise<void> } | null,
   *   getActiveWindow?: (() => Promise<{ processName?: string, title?: string } | null>) | null,
   * }} [options]
   */
  constructor(options = {}) {
    this._platform = options.platform ?? process.platform;
    this._elevatedHelper = options.elevatedHelper ?? null;
    this._takeoverDeadbandPx = options.takeoverDeadbandPx ?? TAKEOVER_DEADBAND_PX;
    this._dragStepDelayMs = options.dragStepDelayMs ?? 12;
    this._pasteSettleMs = options.pasteSettleMs ?? DEFAULT_PASTE_SETTLE_MS;
    this._clipboard = options.clipboard ?? null;
    this._getActiveWindow = options.getActiveWindow ?? null;

    if (options.backend) {
      this._backend = options.backend;
    } else if (this._platform === 'win32') {
      this._backend = createWin32InputBackend();
    } else if (this._platform === 'darwin') {
      this._backend = createDarwinInputBackend();
    } else {
      const env = options.env ?? process.env;
      const isWaylandSession = Boolean(env.WAYLAND_DISPLAY) && (!env.DISPLAY || options.preferWaylandInput === true);
      this._backend = isWaylandSession
        ? createWaylandInputBackend({ allowWaylandInput: options.allowWaylandInput === true, env })
        : createX11InputBackend();
    }

    /** @type {Promise<void>} */
    this._mutexTail = Promise.resolve();
    /** @type {Set<string>} */
    this._heldKeys = new Set();
    /** @type {Set<'left' | 'right' | 'middle'>} */
    this._heldButtons = new Set();
    /** @type {AbortController | null} */
    this._activeAbort = null;
    /** @type {boolean} */
    this._callAllowElevated = true;
    /** @type {number} */
    this._inBatch = 0;
    /** @type {import('./capture-helpers.js').CaptureViewport | null} */
    this._lastCaptureViewport = null;
    /** @type {number[]} */
    this._actionTimestamps = [];
    this._safety = {
      cornerFailsafeEnabled: true,
      cornerFailsafePx: DEFAULT_CORNER_FAILSAFE_PX,
      escapeKillSwitchEnabled: true,
      blockAltF4: false,
      maxActionsPerMinute: DEFAULT_MAX_ACTIONS_PER_MINUTE,
      coDrivePauseOnHuman: false,
      coDriveResumeIdleSecs: DEFAULT_CODRIVE_RESUME_IDLE_SECS,
      coDriveMaxPauseSecs: DEFAULT_CODRIVE_MAX_PAUSE_SECS,
      coDrivePollIntervalMs: DEFAULT_CODRIVE_POLL_MS,
    };
    /** @type {{ notifyActivity?: (opts?: Record<string, unknown>) => void, isEscaped?: () => boolean, setState?: (state: 'idle' | 'active' | 'paused' | 'aborted' | 'done', details?: Record<string, unknown>) => void } | null} */
    this._hudController = null;
  }

  /**
   * @param {{
   *   clipboard?: { readText: () => Promise<string>, writeText: (text: string) => Promise<void> } | null,
   *   getActiveWindow?: (() => Promise<{ processName?: string, title?: string } | null>) | null,
   * }} helpers
   */
  setPasteHelpers(helpers) {
    if (helpers.clipboard !== undefined) this._clipboard = helpers.clipboard;
    if (helpers.getActiveWindow !== undefined) this._getActiveWindow = helpers.getActiveWindow;
  }

  /** @param {import('./capture-helpers.js').CaptureViewport | null} viewport */
  setLastCaptureViewport(viewport) {
    this._lastCaptureViewport = viewport;
  }

  /** @returns {import('./capture-helpers.js').CaptureViewport | null} */
  getLastCaptureViewport() {
    return this._lastCaptureViewport;
  }

  /**
   * @param {Partial<{
   *   cornerFailsafeEnabled: boolean,
   *   cornerFailsafePx: number,
   *   escapeKillSwitchEnabled: boolean,
   *   blockAltF4: boolean,
   *   maxActionsPerMinute: number,
   *   coDrivePauseOnHuman: boolean,
   *   coDriveResumeIdleSecs: number,
   *   coDriveMaxPauseSecs: number,
   *   coDrivePollIntervalMs: number,
   *   allowWaylandInput: boolean,
   * }>} patch
   */
  setSafetyConfig(patch) {
    if (!patch || typeof patch !== 'object') return;
    if (typeof patch.cornerFailsafeEnabled === 'boolean') {
      this._safety.cornerFailsafeEnabled = patch.cornerFailsafeEnabled;
    }
    if (typeof patch.cornerFailsafePx === 'number' && Number.isFinite(patch.cornerFailsafePx)) {
      this._safety.cornerFailsafePx = Math.max(0, Math.min(32, Math.round(patch.cornerFailsafePx)));
    }
    if (typeof patch.escapeKillSwitchEnabled === 'boolean') {
      this._safety.escapeKillSwitchEnabled = patch.escapeKillSwitchEnabled;
    }
    if (typeof patch.blockAltF4 === 'boolean') {
      this._safety.blockAltF4 = patch.blockAltF4;
    }
    if (typeof patch.maxActionsPerMinute === 'number' && Number.isFinite(patch.maxActionsPerMinute)) {
      this._safety.maxActionsPerMinute = Math.max(10, Math.min(1000, Math.round(patch.maxActionsPerMinute)));
    }
    if (typeof patch.coDrivePauseOnHuman === 'boolean') {
      this._safety.coDrivePauseOnHuman = patch.coDrivePauseOnHuman;
    }
    if (typeof patch.allowWaylandInput === 'boolean') {
      const waylandBackend = /** @type {{ setAllowWaylandInput?: (enabled: boolean) => void }} */ (this._backend);
      waylandBackend.setAllowWaylandInput?.(patch.allowWaylandInput);
    }
    if (typeof patch.coDriveResumeIdleSecs === 'number' && Number.isFinite(patch.coDriveResumeIdleSecs)) {
      this._safety.coDriveResumeIdleSecs = Math.max(0.02, Math.min(60, patch.coDriveResumeIdleSecs));
    }
    if (typeof patch.coDriveMaxPauseSecs === 'number' && Number.isFinite(patch.coDriveMaxPauseSecs)) {
      this._safety.coDriveMaxPauseSecs = Math.max(0.05, Math.min(300, patch.coDriveMaxPauseSecs));
    }
    if (typeof patch.coDrivePollIntervalMs === 'number' && Number.isFinite(patch.coDrivePollIntervalMs)) {
      this._safety.coDrivePollIntervalMs = Math.max(5, Math.min(1000, Math.round(patch.coDrivePollIntervalMs)));
    }
  }

  getSafetyConfig() {
    return { ...this._safety };
  }

  /** @param {{ notifyActivity?: (opts?: Record<string, unknown>) => void, isEscaped?: () => boolean, setState?: (state: 'idle' | 'active' | 'paused' | 'aborted' | 'done', details?: Record<string, unknown>) => void } | null} hud */
  setHudController(hud) {
    this._hudController = hud;
  }

  /** Checks whether the user triggered the Escape kill-switch via backend or HUD. */
  async checkEscapeKillSwitch() {
    if (!this._safety.escapeKillSwitchEnabled) return;
    if (this._hudController?.isEscaped?.()) {
      throw new Error('USER_ESCAPED: Escape kill-switch pressed; automation halted.');
    }
    const backend = /** @type {DesktopInputBackend} */ (this._backend);
    if (typeof backend.isEscapeKeyDown === 'function') {
      const esc = await backend.isEscapeKeyDown();
      if (esc) {
        this._hudController?.setState?.('aborted');
        throw new Error('USER_ESCAPED: Escape kill-switch pressed; automation halted.');
      }
    }
  }

  /**
   * Checks the top-left virtual-desktop failsafe corner against a live cursor position.
   *
   * @param {{ x: number, y: number }} pos
   * @param {{ left?: number, top?: number } | null} [virtualBounds]
   */
  _checkCornerFailsafe(pos, virtualBounds) {
    if (!this._safety.cornerFailsafeEnabled) return;
    const corner = this._safety.cornerFailsafePx;
    const originX = Number.isFinite(virtualBounds?.left) ? Number(virtualBounds?.left) : 0;
    const originY = Number.isFinite(virtualBounds?.top) ? Number(virtualBounds?.top) : 0;
    if (pos.x >= originX && pos.x <= originX + corner && pos.y >= originY && pos.y <= originY + corner) {
      throw new Error(
        `FAILSAFE_CORNER: Cursor is at (${pos.x}, ${pos.y}) in top-left failsafe corner; move mouse away from (${originX}, ${originY}) to resume.`
      );
    }
  }

  /** Rolling 60-second rate limiter to prevent runaway automation loops. */
  _checkAndRecordRateLimit() {
    const now = Date.now();
    const cutoff = now - 60_000;
    while (this._actionTimestamps.length > 0 && this._actionTimestamps[0] < cutoff) {
      this._actionTimestamps.shift();
    }
    if (this._actionTimestamps.length >= this._safety.maxActionsPerMinute) {
      throw new Error(
        `RATE_LIMIT_EXCEEDED: ${this._actionTimestamps.length} desktop input actions in the last 60s (max ${this._safety.maxActionsPerMinute}).`
      );
    }
    this._actionTimestamps.push(now);
  }

  /** @returns {string} */
  get backendName() {
    return this._backend.name;
  }

  /** @returns {boolean} */
  _shouldUseElevatedPipe() {
    if (this._callAllowElevated === false) return false;
    if (!this._elevatedHelper) return false;
    const st = this._elevatedHelper.getStatus();
    return st.active && st.method !== 'direct' && this._elevatedHelper.hasCapability('desktop.input');
  }

  /** @returns {boolean} */
  get isElevated() {
    if (!this._elevatedHelper) return false;
    const st = this._elevatedHelper.getStatus?.();
    return Boolean(st?.active && this._elevatedHelper.hasCapability('desktop.input'));
  }

  /**
   * Serialises all mutating input calls through a single-writer async mutex.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async _withMutex(fn) {
    const prev = this._mutexTail;
    /** @type {() => void} */
    let release = () => {};
    this._mutexTail = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Releases every tracked held key and mouse button cleanly. */
  async releaseAllHeld() {
    const buttons = [...this._heldButtons];
    this._heldButtons.clear();
    for (const b of buttons) {
      try {
        await this._dispatchMouseButton(b, 'up');
      } catch {
        // Best-effort cleanup.
      }
    }
    const keys = [...this._heldKeys];
    this._heldKeys.clear();
    for (const k of keys) {
      try {
        await this._dispatchKey(k, 'up');
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  /**
   * Executes a multi-step batch while holding the single-writer mutex across all steps,
   * pinning `allowElevated` across all nested calls and guaranteeing held keys and buttons
   * are released on completion, abort, or error.
   *
   * @template T
   * @param {(api: {
   *   mouse: DesktopInputAdapter['mouse'],
   *   keyboard: DesktopInputAdapter['keyboard'],
   *   checkTakeover: (x: number, y: number, signal?: AbortSignal) => Promise<{ resumedAfterUserPause: boolean, pausedMs: number }>,
   *   checkEscapeKillSwitch: () => Promise<void>,
   * }) => Promise<T>} fn
   * @param {{ allowElevated?: boolean }} [options]
   * @returns {Promise<T>}
   */
  async runBatch(fn, options = {}) {
    return this._withMutex(async () => {
      const prevAllowElevated = this._callAllowElevated;
      if (typeof options.allowElevated === 'boolean') {
        this._callAllowElevated = options.allowElevated;
      }
      this._inBatch += 1;
      try {
        return await fn({
          mouse: (params) => this._mouseUnlocked(params),
          keyboard: (params) => this._keyboardUnlocked(params),
          checkTakeover: (x, y, signal) => this._checkTakeover(x, y, signal),
          checkEscapeKillSwitch: () => this.checkEscapeKillSwitch(),
        });
      } finally {
        this._inBatch -= 1;
        await this.releaseAllHeld();
        this._callAllowElevated = prevAllowElevated;
      }
    });
  }

  /** Aborts any in-flight drag/batch and releases all held keys and buttons. */
  async abortAll() {
    this._activeAbort?.abort();
    this._activeAbort = null;
    await this._withMutex(() => this.releaseAllHeld());
  }

  /**
   * Checks for emergency corner failsafe or physical pointer takeover.
   * When `coDrivePauseOnHuman` is enabled, non-corner pointer drift enters an Amber paused
   * countdown (resetting on further human motion) and resumes once idle, or throws
   * `USER_TOOK_OVER` if continuous human activity exceeds `coDriveMaxPauseSecs`.
   *
   * @param {number} expectedX
   * @param {number} expectedY
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ resumedAfterUserPause: boolean, pausedMs: number }>}
   */
  async _checkTakeover(expectedX, expectedY, signal) {
    const live = await this._backend.getCursorPosition();
    const originX = Number.isFinite(live.virtualBounds?.left) ? Number(live.virtualBounds.left) : 0;
    const originY = Number.isFinite(live.virtualBounds?.top) ? Number(live.virtualBounds.top) : 0;
    const atExactOrigin = live.x === originX && live.y === originY && (expectedX !== originX || expectedY !== originY);
    const corner = this._safety.cornerFailsafeEnabled ? this._safety.cornerFailsafePx : 0;
    const inCorner =
      this._safety.cornerFailsafeEnabled &&
      live.x >= originX &&
      live.x <= originX + corner &&
      live.y >= originY &&
      live.y <= originY + corner &&
      !(expectedX >= originX && expectedX <= originX + corner && expectedY >= originY && expectedY <= originY + corner);
    if (atExactOrigin || inCorner) {
      this._hudController?.setState?.('aborted');
      throw new Error(
        `PHYSICAL_TAKEOVER: Pointer moved to top-left (${originX}, ${originY}) emergency kill-switch corner; aborting automation.`
      );
    }
    const dist = Math.hypot(live.x - expectedX, live.y - expectedY);
    if (dist <= this._takeoverDeadbandPx) {
      return { resumedAfterUserPause: false, pausedMs: 0 };
    }
    if (!this._safety.coDrivePauseOnHuman) {
      throw new Error(
        `PHYSICAL_TAKEOVER: Pointer moved ${Math.round(dist)}px from expected (${expectedX}, ${expectedY}) to (${live.x}, ${live.y}); aborting automation.`
      );
    }

    // Soft co-driving pause: release any held buttons/keys so human input is unimpeded.
    await this.releaseAllHeld();
    const resumeIdleMs = Math.max(20, Math.round(this._safety.coDriveResumeIdleSecs * 1000));
    const maxPauseMs = Math.max(resumeIdleMs, Math.round(this._safety.coDriveMaxPauseSecs * 1000));
    const pollMs = this._safety.coDrivePollIntervalMs;
    const pauseStartedAt = Date.now();
    let lastHumanMoveAt = pauseStartedAt;
    let lastX = live.x;
    let lastY = live.y;

    this._hudController?.setState?.('paused', { remainingSecs: Math.ceil(resumeIdleMs / 1000) });

    while (true) {
      if (signal?.aborted) {
        this._hudController?.setState?.('idle');
        throw new Error('Co-driving pause aborted.');
      }
      await this.checkEscapeKillSwitch();
      await sleepAbortable(pollMs, signal);
      await this.checkEscapeKillSwitch();

      const cur = await this._backend.getCursorPosition();
      const cOriginX = Number.isFinite(cur.virtualBounds?.left) ? Number(cur.virtualBounds.left) : 0;
      const cOriginY = Number.isFinite(cur.virtualBounds?.top) ? Number(cur.virtualBounds.top) : 0;
      if (
        this._safety.cornerFailsafeEnabled &&
        cur.x >= cOriginX &&
        cur.x <= cOriginX + corner &&
        cur.y >= cOriginY &&
        cur.y <= cOriginY + corner
      ) {
        this._hudController?.setState?.('aborted');
        throw new Error(
          `PHYSICAL_TAKEOVER: Pointer moved to top-left (${cOriginX}, ${cOriginY}) emergency kill-switch corner; aborting automation.`
        );
      }

      const now = Date.now();
      if (Math.hypot(cur.x - lastX, cur.y - lastY) > 4) {
        lastHumanMoveAt = now;
        lastX = cur.x;
        lastY = cur.y;
      }

      const idleMs = now - lastHumanMoveAt;
      const totalPausedMs = now - pauseStartedAt;
      if (idleMs >= resumeIdleMs) {
        this._hudController?.setState?.('active');
        return { resumedAfterUserPause: true, pausedMs: totalPausedMs };
      }
      if (totalPausedMs >= maxPauseMs) {
        this._hudController?.setState?.('idle');
        throw new Error(
          `USER_TOOK_OVER: Human retained physical control for ${Math.round(totalPausedMs / 1000)}s (max ${Math.round(maxPauseMs / 1000)}s); yielding to chat.`
        );
      }
      const remainingSecs = Math.max(1, Math.ceil((resumeIdleMs - idleMs) / 1000));
      this._hudController?.setState?.('paused', { remainingSecs });
    }
  }

  /**
   * @param {number} x
   * @param {number} y
   */
  async _dispatchMouseMove(x, y) {
    if (this._shouldUseElevatedPipe()) {
      await this._elevatedHelper?.request('desktop.input.mouseMove', { x, y });
      return;
    }
    await this._backend.mouseMove(x, y);
  }

  /**
   * @param {'left' | 'right' | 'middle'} button
   * @param {'down' | 'up'} phase
   */
  async _dispatchMouseButton(button, phase) {
    if (this._shouldUseElevatedPipe()) {
      await this._elevatedHelper?.request('desktop.input.mouseButton', { button, phase });
      return;
    }
    await this._backend.mouseButton(button, phase);
  }

  /**
   * @param {number} notches
   * @param {number} [deltaX=0]
   */
  async _dispatchMouseScroll(notches, deltaX = 0) {
    if (this._shouldUseElevatedPipe()) {
      await this._elevatedHelper?.request('desktop.input.mouseScroll', deltaX ? { notches, deltaX } : { notches });
      return;
    }
    if (deltaX) {
      await /** @type {(notches: number, deltaX?: number) => Promise<void>} */ (this._backend.mouseScroll)(
        notches,
        deltaX
      );
      return;
    }
    await this._backend.mouseScroll(notches);
  }

  /**
   * @param {string} key
   * @param {'down' | 'up'} phase
   */
  async _dispatchKey(key, phase) {
    if (this._shouldUseElevatedPipe()) {
      await this._elevatedHelper?.request('desktop.input.keyboardKey', { key, phase });
      return;
    }
    await this._backend.keyboardKey(key, phase);
  }

  /**
   * @param {string} text
   * @param {number} delayMs
   * @param {AbortSignal} [signal]
   */
  async _dispatchType(text, delayMs, signal) {
    if (signal?.aborted) {
      throw new Error('Keyboard typing aborted.');
    }
    if (this._shouldUseElevatedPipe()) {
      await this._elevatedHelper?.request('desktop.input.keyboardType', { text, delayMs }, { signal });
      return;
    }
    await this._backend.keyboardType(text, delayMs, signal);
  }

  /** Returns live cursor coordinates, virtual desktop bounds, backend name, and elevation state. */
  async getCursorPosition() {
    const pos = await this._backend.getCursorPosition();
    return {
      x: pos.x,
      y: pos.y,
      virtualBounds: pos.virtualBounds,
      backend: this._backend.name,
      elevated: this.isElevated,
    };
  }

  /**
   * Executes a single mouse action under the single-writer mutex.
   *
   * @param {{
   *   action: 'move' | 'click' | 'double_click' | 'down' | 'up' | 'drag' | 'scroll',
   *   x?: number,
   *   y?: number,
   *   toX?: number,
   *   toY?: number,
   *   button?: 'left' | 'right' | 'middle',
   *   coordinateSpace?: 'screen' | 'display' | 'normalized' | 'normalized_1000' | 'image',
   *   displayBounds?: { left: number, top: number, width: number, height: number } | null,
   *   expectedBounds?: { width: number, height: number } | null,
   *   steps?: number,
   *   deltaY?: number,
   *   deltaX?: number,
   *   allowElevated?: boolean,
   *   signal?: AbortSignal,
   * }} params
   */
  async mouse(params) {
    return this._withMutex(async () => {
      const prev = this._callAllowElevated;
      if (typeof params.allowElevated === 'boolean') this._callAllowElevated = params.allowElevated;
      try {
        return await this._mouseUnlocked(params);
      } finally {
        this._callAllowElevated = prev;
      }
    });
  }

  /**
   * @param {Parameters<DesktopInputAdapter['mouse']>[0]} params
   * @param {{ nested?: boolean }} [internal]
   */
  async _mouseUnlocked(params, internal = { nested: false }) {
    const button = params.button ?? 'left';
    await this.checkEscapeKillSwitch();
    const cur = await this._backend.getCursorPosition();
    this._checkCornerFailsafe(cur, cur.virtualBounds);
    if (!internal.nested) {
      this._checkAndRecordRateLimit();
    }
    const isClickAction = params.action === 'click' || params.action === 'double_click';
    this._hudController?.notifyActivity?.({ kind: 'mouse', action: params.action, ripple: isClickAction });
    const resolvePt = (/** @type {number} */ px, /** @type {number} */ py) =>
      resolveInputCoordinates({
        x: px,
        y: py,
        coordinateSpace: params.coordinateSpace,
        virtualBounds: cur.virtualBounds,
        displayBounds: params.displayBounds,
        captureViewport: this._lastCaptureViewport,
        expectedBounds: params.expectedBounds,
      });

    const prevActiveAbort = this._activeAbort;
    const localAc = new AbortController();
    if (!internal.nested) {
      this._activeAbort = localAc;
    }
    const onOuterAbort = () => localAc.abort();
    if (params.signal?.aborted) {
      localAc.abort();
    } else {
      params.signal?.addEventListener('abort', onOuterAbort, { once: true });
    }
    let stepError = false;

    try {
      if (params.action === 'scroll') {
        const clampedY = Math.max(-MAX_SCROLL_NOTCHES, Math.min(MAX_SCROLL_NOTCHES, Math.trunc(params.deltaY ?? 0)));
        const hasDeltaX = params.deltaX !== undefined;
        const clampedX = Math.max(-MAX_SCROLL_NOTCHES, Math.min(MAX_SCROLL_NOTCHES, Math.trunc(params.deltaX ?? 0)));
        /** @type {{ x: number, y: number } | undefined} */
        let scrollPt;
        if (params.x !== undefined && params.y !== undefined) {
          scrollPt = resolvePt(params.x, params.y);
          await this._dispatchMouseMove(scrollPt.x, scrollPt.y);
        }
        await this._dispatchMouseScroll(clampedY, clampedX);
        return {
          ok: true,
          action: 'scroll',
          deltaY: clampedY,
          ...(hasDeltaX || clampedX !== 0 ? { deltaX: clampedX } : {}),
          ...(scrollPt ?? {}),
          elevated: this.isElevated,
        };
      }

      if (params.action === 'drag') {
        if (params.x === undefined || params.y === undefined || params.toX === undefined || params.toY === undefined) {
          throw new Error('drag requires x, y, toX, and toY.');
        }
        const start = resolvePt(params.x, params.y);
        const end = resolvePt(params.toX, params.toY);
        const steps = Math.max(1, Math.min(50, Math.trunc(params.steps ?? 10)));
        await this._dispatchMouseMove(start.x, start.y);
        await this._dispatchMouseButton(button, 'down');
        this._heldButtons.add(button);
        let expectedX = start.x;
        let expectedY = start.y;
        let resumedAfterUserPause = false;
        let totalPausedMs = 0;
        for (let i = 1; i <= steps; i += 1) {
          if (localAc.signal.aborted) throw new Error('Drag aborted.');
          await this.checkEscapeKillSwitch();
          const takeover = await this._checkTakeover(expectedX, expectedY, localAc.signal);
          if (takeover.resumedAfterUserPause) {
            resumedAfterUserPause = true;
            totalPausedMs += takeover.pausedMs;
          }
          const t = i / steps;
          expectedX = Math.round(start.x + (end.x - start.x) * t);
          expectedY = Math.round(start.y + (end.y - start.y) * t);
          await this._dispatchMouseMove(expectedX, expectedY);
          if (this._dragStepDelayMs > 0 && i < steps) {
            await sleepAbortable(this._dragStepDelayMs, localAc.signal);
          }
        }
        await this._dispatchMouseButton(button, 'up');
        this._heldButtons.delete(button);
        return {
          ok: true,
          action: 'drag',
          from: start,
          to: end,
          steps,
          elevated: this.isElevated,
          ...(resumedAfterUserPause ? { resumedAfterUserPause: true, pausedMs: totalPausedMs } : {}),
        };
      }

      /** @type {{ x: number, y: number } | null} */
      let target = null;
      if (params.x !== undefined && params.y !== undefined) {
        target = resolvePt(params.x, params.y);
        await this._dispatchMouseMove(target.x, target.y);
      }

      if (params.action === 'move') {
        if (!target) throw new Error('move requires x and y.');
        return { ok: true, action: 'move', x: target.x, y: target.y, elevated: this.isElevated };
      }
      if (params.action === 'down') {
        await this._dispatchMouseButton(button, 'down');
        this._heldButtons.add(button);
        return { ok: true, action: 'down', button, ...(target ?? {}), elevated: this.isElevated };
      }
      if (params.action === 'up') {
        await this._dispatchMouseButton(button, 'up');
        this._heldButtons.delete(button);
        return { ok: true, action: 'up', button, ...(target ?? {}), elevated: this.isElevated };
      }
      if (params.action === 'click' || params.action === 'double_click') {
        const clicks = params.action === 'double_click' ? 2 : 1;
        for (let c = 0; c < clicks; c += 1) {
          await this._dispatchMouseButton(button, 'down');
          this._heldButtons.add(button);
          await this._dispatchMouseButton(button, 'up');
          this._heldButtons.delete(button);
        }
        return { ok: true, action: params.action, button, ...(target ?? {}), elevated: this.isElevated };
      }
      throw new Error(`Unsupported mouse action "${params.action}".`);
    } catch (err) {
      stepError = true;
      throw err;
    } finally {
      params.signal?.removeEventListener('abort', onOuterAbort);
      if (!internal.nested && this._activeAbort === localAc) this._activeAbort = prevActiveAbort;
      if (
        !internal.nested &&
        (stepError || localAc.signal.aborted || (this._inBatch === 0 && params.action !== 'down'))
      ) {
        await this.releaseAllHeld();
      }
    }
  }

  /**
   * Executes a single keyboard action under the single-writer mutex.
   *
   * @param {{
   *   action: 'type' | 'press' | 'hotkey' | 'down' | 'up',
   *   text?: string,
   *   delayMs?: number,
   *   key?: string,
   *   modifiers?: string[],
   *   x?: number,
   *   y?: number,
   *   coordinateSpace?: 'screen' | 'display' | 'normalized' | 'normalized_1000' | 'image',
   *   displayBounds?: { left: number, top: number, width: number, height: number },
   *   clearFirst?: boolean,
   *   submit?: boolean,
   *   inputMethod?: 'auto' | 'keystrokes' | 'paste',
   *   preserveClipboard?: boolean,
   *   allowElevated?: boolean,
   *   signal?: AbortSignal,
   * }} params
   */
  async keyboard(params) {
    return this._withMutex(async () => {
      const prev = this._callAllowElevated;
      if (typeof params.allowElevated === 'boolean') this._callAllowElevated = params.allowElevated;
      try {
        return await this._keyboardUnlocked(params);
      } finally {
        this._callAllowElevated = prev;
      }
    });
  }

  /**
   * @param {Parameters<DesktopInputAdapter['keyboard']>[0]} params
   */
  async _keyboardUnlocked(params) {
    await this.checkEscapeKillSwitch();
    this._checkAndRecordRateLimit();
    this._hudController?.notifyActivity?.({ kind: 'keyboard', action: params.action });
    const localAc = new AbortController();
    this._activeAbort = localAc;
    const onOuterAbort = () => localAc.abort();
    if (params.signal?.aborted) {
      localAc.abort();
    } else {
      params.signal?.addEventListener('abort', onOuterAbort, { once: true });
    }
    let stepError = false;

    try {
      if (params.action === 'type') {
        const text = String(params.text ?? '');
        if (text.includes('\0')) {
          throw new Error('INVALID_TEXT: Typed text must not contain NUL characters.');
        }
        if (text.length > MAX_TYPE_CHARS) {
          throw new Error(`Text exceeds maximum length of ${MAX_TYPE_CHARS} characters.`);
        }
        // Optional click-before-type targeting
        if (typeof params.x === 'number' && typeof params.y === 'number') {
          await this._mouseUnlocked(
            {
              action: 'click',
              x: params.x,
              y: params.y,
              button: 'left',
              coordinateSpace: params.coordinateSpace ?? 'screen',
              displayBounds: params.displayBounds,
              signal: localAc.signal,
            },
            { nested: true }
          );
        }
        // Optional select-all + backspace clear
        if (params.clearFirst) {
          await this.checkEscapeKillSwitch();
          const selectMod = this._platform === 'darwin' ? 'cmd' : 'ctrl';
          await this._dispatchKey(selectMod, 'down');
          this._heldKeys.add(selectMod);
          await this._dispatchKey('a', 'down');
          await this._dispatchKey('a', 'up');
          await this._dispatchKey(selectMod, 'up');
          this._heldKeys.delete(selectMod);
          await this._dispatchKey('backspace', 'down');
          await this._dispatchKey('backspace', 'up');
        }

        const requestedMethod = params.inputMethod ?? 'keystrokes';
        const wantsPaste =
          requestedMethod === 'paste' ||
          (requestedMethod === 'auto' && (text.length > AUTO_PASTE_LENGTH_THRESHOLD || /[^\x20-\x7E]/.test(text)));

        let methodUsed = 'keystrokes';
        if (wantsPaste && !this._clipboard) {
          if (requestedMethod === 'paste') {
            throw new Error('CLIPBOARD_UNAVAILABLE: Paste input method requires a clipboard provider.');
          }
        }

        if (wantsPaste && this._clipboard) {
          methodUsed = 'paste';
          const preserveClipboard = params.preserveClipboard !== false;
          /** @type {string | null} */
          let previousClipboard = null;
          let hadPrevious = false;
          if (preserveClipboard) {
            try {
              previousClipboard = await this._clipboard.readText();
              hadPrevious = true;
            } catch {
              hadPrevious = false;
            }
          }
          await this._clipboard.writeText(text);
          try {
            await this.checkEscapeKillSwitch();
            let activeWin = null;
            if (typeof this._getActiveWindow === 'function') {
              try {
                activeWin = await this._getActiveWindow();
              } catch {
                activeWin = null;
              }
            }
            const pasteMods =
              this._platform === 'darwin' ? ['cmd'] : isTerminalActiveWindow(activeWin) ? ['ctrl', 'shift'] : ['ctrl'];
            for (const mod of pasteMods) {
              await this._dispatchKey(mod, 'down');
              this._heldKeys.add(mod);
            }
            await this._dispatchKey('v', 'down');
            await this._dispatchKey('v', 'up');
            for (let i = pasteMods.length - 1; i >= 0; i -= 1) {
              await this._dispatchKey(pasteMods[i], 'up');
              this._heldKeys.delete(pasteMods[i]);
            }
            if (this._pasteSettleMs > 0) {
              await sleepAbortable(this._pasteSettleMs, localAc.signal);
            }
          } finally {
            if (preserveClipboard && hadPrevious && previousClipboard !== null) {
              try {
                await this._clipboard.writeText(previousClipboard);
              } catch {
                // Best-effort clipboard restore; never throw over a completed paste.
              }
            }
          }
        } else {
          const delayMs = Math.max(0, Math.min(MAX_TYPE_DELAY_MS, Number(params.delayMs ?? DEFAULT_TYPE_DELAY_MS)));
          await this._dispatchType(text, delayMs, localAc.signal);
        }

        if (params.submit) {
          await this.checkEscapeKillSwitch();
          await this._dispatchKey('enter', 'down');
          await this._dispatchKey('enter', 'up');
        }

        return {
          ok: true,
          action: 'type',
          charCount: text.length,
          methodUsed,
          cleared: Boolean(params.clearFirst),
          submitted: Boolean(params.submit),
          elevated: this.isElevated,
        };
      }

      if (params.action === 'hotkey') {
        const modifiers = Array.isArray(params.modifiers) ? params.modifiers.map(String) : [];
        const key = String(params.key ?? '').trim();
        if (!key) throw new Error('hotkey requires a key.');
        const combinedModifiers = Array.from(new Set([...this._heldKeys, ...modifiers]));
        if (isBlockedHotkey(combinedModifiers, key, { blockAltF4: this._safety.blockAltF4 })) {
          throw new Error('BLOCKED_HOTKEY: Session-breaking hotkey combinations (Win+L, Ctrl+Alt+Del) are blocked.');
        }
        for (const mod of modifiers) {
          await this._dispatchKey(mod, 'down');
          this._heldKeys.add(String(mod).trim().toLowerCase());
        }
        await this._dispatchKey(key, 'down');
        this._heldKeys.add(String(key).trim().toLowerCase());
        await this._dispatchKey(key, 'up');
        this._heldKeys.delete(String(key).trim().toLowerCase());
        for (let i = modifiers.length - 1; i >= 0; i -= 1) {
          await this._dispatchKey(modifiers[i], 'up');
          this._heldKeys.delete(String(modifiers[i]).trim().toLowerCase());
        }
        return { ok: true, action: 'hotkey', modifiers, key, elevated: this.isElevated };
      }

      const key = String(params.key ?? '').trim();
      if (!key) throw new Error(`${params.action} requires a key.`);
      if (params.action === 'down') {
        if (isBlockedHotkey([...this._heldKeys], key, { blockAltF4: this._safety.blockAltF4 })) {
          throw new Error('BLOCKED_HOTKEY: Session-breaking hotkey combinations (Win+L, Ctrl+Alt+Del) are blocked.');
        }
        await this._dispatchKey(key, 'down');
        this._heldKeys.add(String(key).trim().toLowerCase());
        return { ok: true, action: 'down', key, elevated: this.isElevated };
      }
      if (params.action === 'up') {
        await this._dispatchKey(key, 'up');
        this._heldKeys.delete(String(key).trim().toLowerCase());
        return { ok: true, action: 'up', key, elevated: this.isElevated };
      }
      if (params.action === 'press') {
        if (isBlockedHotkey([...this._heldKeys], key, { blockAltF4: this._safety.blockAltF4 })) {
          throw new Error('BLOCKED_HOTKEY: Session-breaking hotkey combinations (Win+L, Ctrl+Alt+Del) are blocked.');
        }
        await this._dispatchKey(key, 'down');
        this._heldKeys.add(String(key).trim().toLowerCase());
        await this._dispatchKey(key, 'up');
        this._heldKeys.delete(String(key).trim().toLowerCase());
        return { ok: true, action: 'press', key, elevated: this.isElevated };
      }
      throw new Error(`Unsupported keyboard action "${params.action}".`);
    } catch (err) {
      stepError = true;
      throw err;
    } finally {
      params.signal?.removeEventListener('abort', onOuterAbort);
      if (this._activeAbort === localAc) this._activeAbort = null;
      if (stepError || localAc.signal.aborted || (this._inBatch === 0 && params.action !== 'down')) {
        await this.releaseAllHeld();
      }
    }
  }
}
