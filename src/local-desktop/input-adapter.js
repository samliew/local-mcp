// @ts-check
import { createDarwinInputBackend } from './input-darwin.js';
import { createWin32InputBackend } from './input-win32.js';
import { createX11InputBackend } from './input-x11.js';

export const TAKEOVER_DEADBAND_PX = 24;
export const MAX_SCROLL_NOTCHES = 20;
export const MAX_TYPE_CHARS = 2_000;
export const MAX_TYPE_DELAY_MS = 100;
export const DEFAULT_TYPE_DELAY_MS = 8;

/**
 * Checks whether a hotkey combination is blocked because it breaks the OS desktop session
 * (`Win+L` / `Meta+L` or `Ctrl+Alt+Del`).
 *
 * @param {string[]} modifiers
 * @param {string} key
 * @returns {boolean}
 */
export function isBlockedHotkey(modifiers, key) {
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
  return false;
}

/**
 * Resolves `screen`, `display`, or `normalized` coordinates into absolute virtual-screen pixel coordinates.
 *
 * @param {{
 *   x: number,
 *   y: number,
 *   coordinateSpace?: 'screen' | 'display' | 'normalized',
 *   virtualBounds: { left: number, top: number, width: number, height: number },
 *   displayBounds?: { left: number, top: number, width: number, height: number } | null,
 *   expectedBounds?: { width: number, height: number } | null,
 * }} opts
 * @returns {{ x: number, y: number }}
 */
export function resolveInputCoordinates(opts) {
  const space = opts.coordinateSpace ?? 'screen';
  const refBounds = opts.displayBounds ?? opts.virtualBounds;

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
 * @property {(notches: number) => Promise<void>} mouseScroll
 * @property {(key: string, phase: 'down' | 'up') => Promise<void>} keyboardKey
 * @property {(text: string, delayMs?: number, signal?: AbortSignal) => Promise<void>} keyboardType
 * @property {() => Promise<Record<string, unknown>>} [checkPermissions]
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
   * }} [options]
   */
  constructor(options = {}) {
    this._platform = options.platform ?? process.platform;
    this._elevatedHelper = options.elevatedHelper ?? null;
    this._takeoverDeadbandPx = options.takeoverDeadbandPx ?? TAKEOVER_DEADBAND_PX;
    this._dragStepDelayMs = options.dragStepDelayMs ?? 12;

    if (options.backend) {
      this._backend = options.backend;
    } else if (this._platform === 'win32') {
      this._backend = createWin32InputBackend();
    } else if (this._platform === 'darwin') {
      this._backend = createDarwinInputBackend();
    } else {
      this._backend = createX11InputBackend();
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
  }

  /** @returns {string} */
  get backendName() {
    return this._backend.name;
  }

  /** @returns {boolean} */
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
   * guaranteeing held keys and buttons are released on completion, abort, or error.
   *
   * @template T
   * @param {(api: {
   *   mouse: DesktopInputAdapter['mouse'],
   *   keyboard: DesktopInputAdapter['keyboard'],
   *   checkTakeover: (x: number, y: number) => Promise<void>,
   * }) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async runBatch(fn) {
    return this._withMutex(async () => {
      try {
        return await fn({
          mouse: (params) => this._mouseUnlocked(params),
          keyboard: (params) => this._keyboardUnlocked(params),
          checkTakeover: (x, y) => this._checkTakeover(x, y),
        });
      } finally {
        await this.releaseAllHeld();
      }
    });
  }

  /** Aborts any in-flight drag/batch and releases all held keys and buttons. */
  async abortAll() {
    this._activeAbort?.abort();
    this._activeAbort = null;
    await this.releaseAllHeld();
  }

  /**
   * @param {number} expectedX
   * @param {number} expectedY
   */
  async _checkTakeover(expectedX, expectedY) {
    const live = await this._backend.getCursorPosition();
    if (live.x === 0 && live.y === 0 && (expectedX !== 0 || expectedY !== 0)) {
      throw new Error(
        'PHYSICAL_TAKEOVER: Pointer moved to top-left (0, 0) emergency kill-switch corner; aborting automation.'
      );
    }
    const dist = Math.hypot(live.x - expectedX, live.y - expectedY);
    if (dist > this._takeoverDeadbandPx) {
      throw new Error(
        `PHYSICAL_TAKEOVER: Pointer moved ${Math.round(dist)}px from expected (${expectedX}, ${expectedY}) to (${live.x}, ${live.y}); aborting automation.`
      );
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

  /** @param {number} notches */
  async _dispatchMouseScroll(notches) {
    if (this._shouldUseElevatedPipe()) {
      await this._elevatedHelper?.request('desktop.input.mouseScroll', { notches });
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
   *   coordinateSpace?: 'screen' | 'display' | 'normalized',
   *   displayBounds?: { left: number, top: number, width: number, height: number } | null,
   *   expectedBounds?: { width: number, height: number } | null,
   *   steps?: number,
   *   deltaY?: number,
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
   */
  async _mouseUnlocked(params) {
    const button = params.button ?? 'left';
    const cur = await this._backend.getCursorPosition();
    const resolvePt = (/** @type {number} */ px, /** @type {number} */ py) =>
      resolveInputCoordinates({
        x: px,
        y: py,
        coordinateSpace: params.coordinateSpace,
        virtualBounds: cur.virtualBounds,
        displayBounds: params.displayBounds,
        expectedBounds: params.expectedBounds,
      });

    const localAc = new AbortController();
    this._activeAbort = localAc;
    const onOuterAbort = () => localAc.abort();
    params.signal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      if (params.action === 'scroll') {
        const clamped = Math.max(-MAX_SCROLL_NOTCHES, Math.min(MAX_SCROLL_NOTCHES, Math.trunc(params.deltaY ?? 0)));
        /** @type {{ x: number, y: number } | undefined} */
        let scrollPt;
        if (params.x !== undefined && params.y !== undefined) {
          scrollPt = resolvePt(params.x, params.y);
          await this._dispatchMouseMove(scrollPt.x, scrollPt.y);
        }
        await this._dispatchMouseScroll(clamped);
        return { ok: true, action: 'scroll', deltaY: clamped, ...(scrollPt ?? {}), elevated: this.isElevated };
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
        for (let i = 1; i <= steps; i += 1) {
          if (localAc.signal.aborted) throw new Error('Drag aborted.');
          await this._checkTakeover(expectedX, expectedY);
          const t = i / steps;
          expectedX = Math.round(start.x + (end.x - start.x) * t);
          expectedY = Math.round(start.y + (end.y - start.y) * t);
          await this._dispatchMouseMove(expectedX, expectedY);
          if (this._dragStepDelayMs > 0 && i < steps) {
            await new Promise((r) => setTimeout(r, this._dragStepDelayMs));
          }
        }
        await this._dispatchMouseButton(button, 'up');
        this._heldButtons.delete(button);
        return { ok: true, action: 'drag', from: start, to: end, steps, elevated: this.isElevated };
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
    } finally {
      params.signal?.removeEventListener('abort', onOuterAbort);
      if (this._activeAbort === localAc) this._activeAbort = null;
      if (params.action !== 'down' || localAc.signal.aborted) {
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
    const localAc = new AbortController();
    this._activeAbort = localAc;
    const onOuterAbort = () => localAc.abort();
    params.signal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      if (params.action === 'type') {
        const text = String(params.text ?? '');
        if (text.length > MAX_TYPE_CHARS) {
          throw new Error(`Text exceeds maximum length of ${MAX_TYPE_CHARS} characters.`);
        }
        const delayMs = Math.max(0, Math.min(MAX_TYPE_DELAY_MS, Number(params.delayMs ?? DEFAULT_TYPE_DELAY_MS)));
        await this._dispatchType(text, delayMs, localAc.signal);
        return { ok: true, action: 'type', charCount: text.length, elevated: this.isElevated };
      }

      if (params.action === 'hotkey') {
        const modifiers = Array.isArray(params.modifiers) ? params.modifiers.map(String) : [];
        const key = String(params.key ?? '').trim();
        if (!key) throw new Error('hotkey requires a key.');
        if (isBlockedHotkey(modifiers, key)) {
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
        if (isBlockedHotkey([...this._heldKeys], key)) {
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
        if (isBlockedHotkey([...this._heldKeys], key)) {
          throw new Error('BLOCKED_HOTKEY: Session-breaking hotkey combinations (Win+L, Ctrl+Alt+Del) are blocked.');
        }
        await this._dispatchKey(key, 'down');
        this._heldKeys.add(String(key).trim().toLowerCase());
        await this._dispatchKey(key, 'up');
        this._heldKeys.delete(String(key).trim().toLowerCase());
        return { ok: true, action: 'press', key, elevated: this.isElevated };
      }
      throw new Error(`Unsupported keyboard action "${params.action}".`);
    } finally {
      params.signal?.removeEventListener('abort', onOuterAbort);
      if (this._activeAbort === localAc) this._activeAbort = null;
      if (params.action !== 'down' || localAc.signal.aborted) {
        await this.releaseAllHeld();
      }
    }
  }
}
