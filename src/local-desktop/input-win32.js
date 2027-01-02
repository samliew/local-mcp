// @ts-check
import { sleepAbortable } from '../shared/mcp-service-base.js';

const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;

const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;

const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;
const MOUSEEVENTF_HWHEEL = 0x1000;
const MOUSEEVENTF_VIRTUALDESK = 0x4000;
const MOUSEEVENTF_ABSOLUTE = 0x8000;

const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;
const WHEEL_DELTA = 120;

/** @type {Record<string, number>} */
export const WIN32_VK_MAP = Object.freeze({
  backspace: 0x08,
  tab: 0x09,
  enter: 0x0d,
  return: 0x0d,
  shift: 0x10,
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  pause: 0x13,
  capslock: 0x14,
  escape: 0x1b,
  esc: 0x1b,
  space: 0x20,
  pageup: 0x21,
  pagedown: 0x22,
  end: 0x23,
  home: 0x24,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  insert: 0x2d,
  delete: 0x2e,
  del: 0x2e,
  meta: 0x5b,
  win: 0x5b,
  super: 0x5b,
  cmd: 0x5b,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
  f12: 0x7b,
});

/**
 * Resolves a canonical key name (single ASCII letter/digit or named key) to a Win32 Virtual-Key code.
 *
 * @param {string} key
 * @returns {number}
 */
export function resolveWin32Vk(key) {
  const norm = String(key ?? '')
    .trim()
    .toLowerCase();
  if (!norm) throw new Error('Key name is required.');
  if (norm in WIN32_VK_MAP) return WIN32_VK_MAP[norm];
  if (norm.length === 1) {
    const code = norm.toUpperCase().charCodeAt(0);
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) {
      return code;
    }
  }
  throw new Error(`Unsupported Win32 key "${key}".`);
}

/**
 * Converts virtual desktop pixel coordinates to Win32 `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`
 * normalized range `[0, 65535]`, properly handling negative multi-monitor origins.
 *
 * @param {number} x
 * @param {number} y
 * @param {{ left: number, top: number, width: number, height: number }} bounds
 * @returns {{ dx: number, dy: number }}
 */
export function toWin32AbsoluteCoords(x, y, bounds) {
  const w = Math.max(2, bounds.width);
  const h = Math.max(2, bounds.height);
  const dx = Math.max(0, Math.min(65535, Math.round(((x - bounds.left) * 65535) / (w - 1))));
  const dy = Math.max(0, Math.min(65535, Math.round(((y - bounds.top) * 65535) / (h - 1))));
  return { dx, dy };
}

/**
 * Builds the sequence of Win32 keyboard input events for a string, converting `\r\n`/`\n` -> `VK_RETURN`,
 * `\t` -> `VK_TAB`, and iterating Unicode code points so non-BMP UTF-16 surrogate pairs stay together.
 *
 * @param {string} text
 * @returns {Array<{ type: number, ki: { wVk: number, wScan: number, dwFlags: number, time: number, dwExtraInfo: number } }>}
 */
export function buildWin32TypeEvents(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  /** @type {Array<{ type: number, ki: { wVk: number, wScan: number, dwFlags: number, time: number, dwExtraInfo: number } }>} */
  const events = [];
  for (const ch of normalized) {
    if (ch === '\n') {
      events.push({ type: INPUT_KEYBOARD, ki: { wVk: 0x0d, wScan: 0, dwFlags: 0, time: 0, dwExtraInfo: 0 } });
      events.push({
        type: INPUT_KEYBOARD,
        ki: { wVk: 0x0d, wScan: 0, dwFlags: KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 },
      });
      continue;
    }
    if (ch === '\t') {
      events.push({ type: INPUT_KEYBOARD, ki: { wVk: 0x09, wScan: 0, dwFlags: 0, time: 0, dwExtraInfo: 0 } });
      events.push({
        type: INPUT_KEYBOARD,
        ki: { wVk: 0x09, wScan: 0, dwFlags: KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 },
      });
      continue;
    }
    for (let j = 0; j < ch.length; j += 1) {
      const codeUnit = ch.charCodeAt(j);
      events.push({
        type: INPUT_KEYBOARD,
        ki: { wVk: 0, wScan: codeUnit, dwFlags: KEYEVENTF_UNICODE, time: 0, dwExtraInfo: 0 },
      });
      events.push({
        type: INPUT_KEYBOARD,
        ki: { wVk: 0, wScan: codeUnit, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 },
      });
    }
  }
  return events;
}

/**
 * @typedef {Object} Win32NativeBindings
 * @property {() => { x: number, y: number }} getCursorPos
 * @property {() => { left: number, top: number, width: number, height: number }} getVirtualBounds
 * @property {(inputs: Array<Record<string, unknown>>) => number} sendInput
 * @property {(x: number, y: number) => boolean} setCursorPos
 * @property {() => void} [ensureDpiAware]
 * @property {() => boolean} [isEscapeKeyDown]
 */

/** @type {Promise<Win32NativeBindings> | null} */
let cachedWin32BindingsPromise = null;

/**
 * Loads live `user32.dll` bindings via `koffi` (memoised for default calls).
 *
 * @param {() => Promise<any>} [loadKoffiFn]
 * @returns {Promise<Win32NativeBindings>}
 */
async function loadWin32Bindings(loadKoffiFn) {
  if (!loadKoffiFn) {
    if (!cachedWin32BindingsPromise) {
      cachedWin32BindingsPromise = loadWin32BindingsUncached().catch((err) => {
        cachedWin32BindingsPromise = null;
        throw err;
      });
    }
    return cachedWin32BindingsPromise;
  }
  return loadWin32BindingsUncached(loadKoffiFn);
}

/**
 * @param {() => Promise<any>} [loadKoffiFn]
 * @returns {Promise<Win32NativeBindings>}
 */
async function loadWin32BindingsUncached(loadKoffiFn) {
  const mod = loadKoffiFn ? await loadKoffiFn() : await import('koffi');
  const koffi = mod?.default ?? mod;
  if (!koffi || typeof koffi.load !== 'function') {
    throw new Error('koffi is unavailable for Windows desktop input.');
  }
  const user32 = koffi.load('user32.dll');
  koffi.struct('LMCP_POINT', { x: 'long', y: 'long' });
  const MOUSEINPUT = koffi.struct('LMCP_MOUSEINPUT', {
    dx: 'long',
    dy: 'long',
    mouseData: 'uint32',
    dwFlags: 'uint32',
    time: 'uint32',
    dwExtraInfo: 'uintptr',
  });
  const KEYBDINPUT = koffi.struct('LMCP_KEYBDINPUT', {
    wVk: 'uint16',
    wScan: 'uint16',
    dwFlags: 'uint32',
    time: 'uint32',
    dwExtraInfo: 'uintptr',
  });
  const INPUT_UNION = koffi.union('LMCP_INPUT_UNION', {
    mi: MOUSEINPUT,
    ki: KEYBDINPUT,
  });
  const INPUT = koffi.struct('LMCP_INPUT', {
    type: 'uint32',
    u: INPUT_UNION,
  });

  const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ LMCP_POINT*)');
  const SetCursorPos = user32.func('bool __stdcall SetCursorPos(int, int)');
  const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int)');
  const SendInput = user32.func('uint32 __stdcall SendInput(uint32, LMCP_INPUT*, int)');
  const SetProcessDpiAwarenessContext = user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr)');
  const GetAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int)');

  let dpiSet = false;
  const ensureDpiAware = () => {
    if (dpiSet) return;
    dpiSet = true;
    try {
      // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
      SetProcessDpiAwarenessContext(-4);
    } catch {
      // Ignore if already set by host process.
    }
  };

  return {
    ensureDpiAware,
    isEscapeKeyDown: () => {
      try {
        return (Number(GetAsyncKeyState(0x1b)) & 0x8000) !== 0;
      } catch {
        return false;
      }
    },
    getCursorPos: () => {
      ensureDpiAware();
      const pt = { x: 0, y: 0 };
      const ok = GetCursorPos(pt);
      if (!ok) {
        const err = /** @type {Error & { code?: string }} */ (
          new Error('CURSOR_UNAVAILABLE: GetCursorPos failed (desktop may be locked or showing UAC).')
        );
        err.code = 'CURSOR_UNAVAILABLE';
        throw err;
      }
      return { x: Number(pt.x) || 0, y: Number(pt.y) || 0 };
    },
    getVirtualBounds: () => {
      ensureDpiAware();
      return {
        left: Number(GetSystemMetrics(SM_XVIRTUALSCREEN)) || 0,
        top: Number(GetSystemMetrics(SM_YVIRTUALSCREEN)) || 0,
        width: Math.max(1, Number(GetSystemMetrics(SM_CXVIRTUALSCREEN)) || 1920),
        height: Math.max(1, Number(GetSystemMetrics(SM_CYVIRTUALSCREEN)) || 1080),
      };
    },
    setCursorPos: (x, y) => {
      ensureDpiAware();
      return Boolean(SetCursorPos(Math.round(x), Math.round(y)));
    },
    sendInput: (inputs) => {
      ensureDpiAware();
      const packed = inputs.map((ev) => ({
        type: ev.type,
        u: ev.type === INPUT_MOUSE ? { mi: ev.mi } : { ki: ev.ki },
      }));
      return Number(SendInput(packed.length, packed, koffi.sizeof(INPUT)));
    },
  };
}

/**
 * Creates the Windows Win32 (`user32.dll`) native desktop input backend.
 *
 * @param {{ bindings?: Win32NativeBindings, loadKoffiFn?: () => Promise<any> }} [opts]
 */
export function createWin32InputBackend(opts = {}) {
  /** @type {Win32NativeBindings | null} */
  let cached = opts.bindings ?? null;

  const ensureBindings = async () => {
    if (!cached) {
      cached = await loadWin32Bindings(opts.loadKoffiFn);
    }
    cached.ensureDpiAware?.();
    return cached;
  };

  /** @param {Array<Record<string, unknown>>} inputs */
  const dispatchInputs = async (inputs) => {
    if (inputs.length === 0) return;
    const api = await ensureBindings();
    const sent = api.sendInput(inputs);
    if (sent < inputs.length) {
      throw new Error(
        `UIPI_BLOCKED: SendInput delivered ${sent}/${inputs.length} events (target window may be elevated). Toggle Elevated Access ON in the dashboard.`
      );
    }
  };

  return {
    name: 'Windows Win32 (koffi)',
    async getCursorPosition() {
      const api = await ensureBindings();
      const pos = api.getCursorPos();
      const virtualBounds = api.getVirtualBounds();
      return { x: pos.x, y: pos.y, virtualBounds };
    },
    /**
     * @param {number} x
     * @param {number} y
     */
    async mouseMove(x, y) {
      const api = await ensureBindings();
      const bounds = api.getVirtualBounds();
      const { dx, dy } = toWin32AbsoluteCoords(x, y, bounds);
      await dispatchInputs([
        {
          type: INPUT_MOUSE,
          mi: {
            dx,
            dy,
            mouseData: 0,
            dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            time: 0,
            dwExtraInfo: 0,
          },
        },
      ]);
    },
    /**
     * @param {'left' | 'right' | 'middle'} button
     * @param {'down' | 'up'} phase
     */
    async mouseButton(button, phase) {
      const flag =
        button === 'left'
          ? phase === 'down'
            ? MOUSEEVENTF_LEFTDOWN
            : MOUSEEVENTF_LEFTUP
          : button === 'right'
            ? phase === 'down'
              ? MOUSEEVENTF_RIGHTDOWN
              : MOUSEEVENTF_RIGHTUP
            : phase === 'down'
              ? MOUSEEVENTF_MIDDLEDOWN
              : MOUSEEVENTF_MIDDLEUP;
      await dispatchInputs([
        {
          type: INPUT_MOUSE,
          mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: flag, time: 0, dwExtraInfo: 0 },
        },
      ]);
    },
    /**
     * @param {number} notches
     * @param {number} [deltaX=0]
     */
    async mouseScroll(notches, deltaX = 0) {
      /** @type {Array<{ type: number, mi: { dx: number, dy: number, mouseData: number, dwFlags: number, time: number, dwExtraInfo: number } }>} */
      const events = [];
      const deltaY = Math.trunc(notches) * WHEEL_DELTA;
      if (deltaY !== 0 || Math.trunc(deltaX) === 0) {
        events.push({
          type: INPUT_MOUSE,
          mi: { dx: 0, dy: 0, mouseData: deltaY >>> 0, dwFlags: MOUSEEVENTF_WHEEL, time: 0, dwExtraInfo: 0 },
        });
      }
      const hDelta = Math.trunc(deltaX) * WHEEL_DELTA;
      if (hDelta !== 0) {
        events.push({
          type: INPUT_MOUSE,
          mi: { dx: 0, dy: 0, mouseData: hDelta >>> 0, dwFlags: MOUSEEVENTF_HWHEEL, time: 0, dwExtraInfo: 0 },
        });
      }
      await dispatchInputs(events);
    },
    /**
     * @param {string} key
     * @param {'down' | 'up'} phase
     */
    async keyboardKey(key, phase) {
      const vk = resolveWin32Vk(key);
      await dispatchInputs([
        {
          type: INPUT_KEYBOARD,
          ki: { wVk: vk, wScan: 0, dwFlags: phase === 'up' ? KEYEVENTF_KEYUP : 0, time: 0, dwExtraInfo: 0 },
        },
      ]);
    },
    /**
     * @param {string} text
     * @param {number} [delayMs]
     * @param {AbortSignal} [signal]
     */
    async keyboardType(text, delayMs = 8, signal) {
      const normalized = String(text ?? '').replace(/\r\n/g, '\n');
      const chars = Array.from(normalized);
      for (let i = 0; i < chars.length; i += 1) {
        if (signal?.aborted) throw new Error('Keyboard typing aborted.');
        await dispatchInputs(buildWin32TypeEvents(chars[i]));
        if (delayMs > 0 && i + 1 < chars.length) {
          await sleepAbortable(delayMs, signal);
        }
      }
    },
    async isEscapeKeyDown() {
      const api = await ensureBindings();
      return Boolean(api.isEscapeKeyDown?.());
    },
  };
}
