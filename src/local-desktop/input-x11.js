// @ts-check
import { sleepAbortable } from '../shared/mcp-service-base.js';

/** @type {Record<string, number>} */
export const X11_KEYSYM_MAP = Object.freeze({
  backspace: 0xff08,
  tab: 0xff09,
  enter: 0xff0d,
  return: 0xff0d,
  escape: 0xff1b,
  esc: 0xff1b,
  space: 0x0020,
  home: 0xff50,
  left: 0xff51,
  up: 0xff52,
  right: 0xff53,
  down: 0xff54,
  pageup: 0xff55,
  pagedown: 0xff56,
  end: 0xff57,
  insert: 0xff63,
  delete: 0xffff,
  del: 0xffff,
  shift: 0xffe1,
  ctrl: 0xffe3,
  control: 0xffe3,
  alt: 0xffe9,
  meta: 0xffeb,
  win: 0xffeb,
  super: 0xffeb,
  cmd: 0xffeb,
  f1: 0xffbe,
  f2: 0xffbf,
  f3: 0xffc0,
  f4: 0xffc1,
  f5: 0xffc2,
  f6: 0xffc3,
  f7: 0xffc4,
  f8: 0xffc5,
  f9: 0xffc6,
  f10: 0xffc7,
  f11: 0xffc8,
  f12: 0xffc9,
});

/** Characters that require holding Shift on standard X11 US layouts. */
const X11_SHIFTED_CHARS = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZ~!@#$%^&*()_+{}|:"<>?');

/**
 * Resolves a single typed character to its X11 KeySym and whether `Shift_L` must be held.
 *
 * @param {string} ch
 * @returns {{ keysym: number, shift: boolean }}
 */
export function resolveX11TypedChar(ch) {
  if (ch === '\n') return { keysym: X11_KEYSYM_MAP.enter, shift: false };
  if (ch === '\t') return { keysym: X11_KEYSYM_MAP.tab, shift: false };
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x20 && cp <= 0x7e) {
    return { keysym: cp, shift: X11_SHIFTED_CHARS.has(ch) };
  }
  return { keysym: 0x01000000 | cp, shift: false };
}

/**
 * Resolves a canonical key name to an X11 KeySym value.
 *
 * @param {string} key
 * @returns {number}
 */
export function resolveX11Keysym(key) {
  const norm = String(key ?? '')
    .trim()
    .toLowerCase();
  if (!norm) throw new Error('Key name is required.');
  if (norm in X11_KEYSYM_MAP) return X11_KEYSYM_MAP[norm];
  if (norm.length === 1) {
    const code = norm.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return code;
  }
  throw new Error(`Unsupported X11 key "${key}".`);
}

/**
 * @typedef {Object} X11NativeBindings
 * @property {() => void} [dispose]
 * @property {() => { x: number, y: number, width: number, height: number }} queryPointer
 * @property {(x: number, y: number) => void} fakeMotion
 * @property {(button: number, isPress: boolean) => void} fakeButton
 * @property {(keysym: number, isPress: boolean) => void} fakeKeysym
 * @property {() => void} flush
 * @property {() => boolean} [isEscapeKeyDown]
 */

/**
 * Loads `libX11.so.6` and `libXtst.so.6` via `koffi`.
 *
 * @param {string} displayName
 * @param {() => Promise<any>} [loadKoffiFn]
 * @returns {Promise<X11NativeBindings>}
 */
async function loadX11Bindings(displayName, loadKoffiFn) {
  const mod = loadKoffiFn ? await loadKoffiFn() : await import('koffi');
  const koffi = mod?.default ?? mod;
  if (!koffi || typeof koffi.load !== 'function') {
    throw new Error('UNAVAILABLE: koffi is not available for Linux X11 input.');
  }
  const x11 = koffi.load('libX11.so.6');
  const xtst = koffi.load('libXtst.so.6');

  const XOpenDisplay = x11.func('void* XOpenDisplay(str)');
  const XDefaultRootWindow = x11.func('ulong XDefaultRootWindow(void*)');
  const XDisplayWidth = x11.func('int XDisplayWidth(void*, int)');
  const XDisplayHeight = x11.func('int XDisplayHeight(void*, int)');
  const XDefaultScreen = x11.func('int XDefaultScreen(void*)');
  const XKeysymToKeycode = x11.func('uint8 XKeysymToKeycode(void*, ulong)');
  const XQueryKeymap = x11.func('int XQueryKeymap(void*, uint8*)');
  const XFlush = x11.func('int XFlush(void*)');
  const XCloseDisplay = x11.func('int XCloseDisplay(void*)');
  const XQueryPointer = x11.func(
    'int XQueryPointer(void*, ulong, _Out_ ulong*, _Out_ ulong*, _Out_ int*, _Out_ int*, _Out_ int*, _Out_ int*, _Out_ uint*)'
  );
  const XTestFakeMotionEvent = xtst.func('int XTestFakeMotionEvent(void*, int, int, int, ulong)');
  const XTestFakeButtonEvent = xtst.func('int XTestFakeButtonEvent(void*, uint, int, ulong)');
  const XTestFakeKeyEvent = xtst.func('int XTestFakeKeyEvent(void*, uint, int, ulong)');

  const dpy = XOpenDisplay(displayName);
  if (!dpy) {
    throw new Error(`UNAVAILABLE: Unable to open X11 display "${displayName}".`);
  }
  const screen = Number(XDefaultScreen(dpy)) || 0;
  const root = XDefaultRootWindow(dpy);
  let closed = false;

  return {
    dispose: () => {
      if (closed) return;
      closed = true;
      try {
        XCloseDisplay(dpy);
      } catch {
        // Ignore close errors.
      }
    },
    isEscapeKeyDown: () => {
      try {
        const escKc = Number(XKeysymToKeycode(dpy, X11_KEYSYM_MAP.escape));
        if (!escKc || escKc <= 0 || escKc >= 256) return false;
        const keys = new Uint8Array(32);
        XQueryKeymap(dpy, keys);
        return (keys[escKc >> 3] & (1 << (escKc & 7))) !== 0;
      } catch {
        return false;
      }
    },
    queryPointer: () => {
      const rootRet = [0];
      const childRet = [0];
      const rx = [0];
      const ry = [0];
      const wx = [0];
      const wy = [0];
      const mask = [0];
      const ok = XQueryPointer(dpy, root, rootRet, childRet, rx, ry, wx, wy, mask);
      if (!ok) {
        const err = /** @type {Error & { code?: string }} */ (
          new Error('CURSOR_UNAVAILABLE: XQueryPointer returned false (pointer may be on another screen).')
        );
        err.code = 'CURSOR_UNAVAILABLE';
        throw err;
      }
      return {
        x: Number(rx[0]) || 0,
        y: Number(ry[0]) || 0,
        width: Math.max(1, Number(XDisplayWidth(dpy, screen)) || 1920),
        height: Math.max(1, Number(XDisplayHeight(dpy, screen)) || 1080),
      };
    },
    fakeMotion: (x, y) => {
      XTestFakeMotionEvent(dpy, -1, Math.round(x), Math.round(y), 0);
    },
    fakeButton: (button, isPress) => {
      XTestFakeButtonEvent(dpy, button, isPress ? 1 : 0, 0);
    },
    fakeKeysym: (keysym, isPress) => {
      const kc = Number(XKeysymToKeycode(dpy, keysym));
      if (kc <= 0) {
        throw new Error(
          `UNMAPPED_KEYSYM: X11 keysym 0x${keysym.toString(16)} has no keycode mapping in the active keyboard layout.`
        );
      }
      XTestFakeKeyEvent(dpy, kc, isPress ? 1 : 0, 0);
    },
    flush: () => {
      XFlush(dpy);
    },
  };
}

/**
 * Creates the Linux X11 (`libX11` + `libXtst`) native desktop input backend.
 *
 * @param {{ bindings?: X11NativeBindings, env?: NodeJS.ProcessEnv, loadKoffiFn?: () => Promise<any> }} [opts]
 */
export function createX11InputBackend(opts = {}) {
  const env = opts.env ?? process.env;
  /** @type {X11NativeBindings | null} */
  let cached = opts.bindings ?? null;

  const ensureBindings = async () => {
    if (cached) return cached;
    const display = String(env.DISPLAY ?? '').trim();
    if (!display) {
      const waylandHint = env.WAYLAND_DISPLAY
        ? 'Wayland input injection is not supported; an X11 $DISPLAY is required.'
        : 'Headless environment detected ($DISPLAY is not set).';
      throw new Error(`UNAVAILABLE: ${waylandHint}`);
    }
    cached = await loadX11Bindings(display, opts.loadKoffiFn);
    return cached;
  };

  return {
    name: 'Linux X11',
    async getCursorPosition() {
      const api = await ensureBindings();
      const info = api.queryPointer();
      return {
        x: info.x,
        y: info.y,
        virtualBounds: { left: 0, top: 0, width: info.width, height: info.height },
      };
    },
    /**
     * @param {number} x
     * @param {number} y
     */
    async mouseMove(x, y) {
      const api = await ensureBindings();
      api.fakeMotion(x, y);
      api.flush();
    },
    /**
     * @param {'left' | 'right' | 'middle'} button
     * @param {'down' | 'up'} phase
     */
    async mouseButton(button, phase) {
      const api = await ensureBindings();
      const btnNum = button === 'left' ? 1 : button === 'middle' ? 2 : 3;
      api.fakeButton(btnNum, phase === 'down');
      api.flush();
    },
    /**
     * @param {number} notches
     * @param {number} [deltaX=0]
     */
    async mouseScroll(notches, deltaX = 0) {
      const api = await ensureBindings();
      const countY = Math.abs(Math.trunc(notches));
      const btnY = notches >= 0 ? 4 : 5;
      for (let i = 0; i < countY; i += 1) {
        api.fakeButton(btnY, true);
        api.fakeButton(btnY, false);
      }
      const countX = Math.abs(Math.trunc(deltaX));
      if (countX > 0) {
        // X11 horizontal wheel buttons: 6 = scroll left (deltaX < 0), 7 = scroll right (deltaX > 0).
        const btnX = deltaX < 0 ? 6 : 7;
        for (let i = 0; i < countX; i += 1) {
          api.fakeButton(btnX, true);
          api.fakeButton(btnX, false);
        }
      }
      api.flush();
    },
    /**
     * @param {string} key
     * @param {'down' | 'up'} phase
     */
    async keyboardKey(key, phase) {
      const api = await ensureBindings();
      const sym = resolveX11Keysym(key);
      api.fakeKeysym(sym, phase === 'down');
      api.flush();
    },
    /**
     * @param {string} text
     * @param {number} [delayMs]
     * @param {AbortSignal} [signal]
     */
    async keyboardType(text, delayMs = 8, signal) {
      const api = await ensureBindings();
      const chars = Array.from(String(text ?? '').replace(/\r\n/g, '\n'));
      for (let i = 0; i < chars.length; i += 1) {
        if (signal?.aborted) throw new Error('Keyboard typing aborted.');
        const { keysym, shift } = resolveX11TypedChar(chars[i]);
        if (shift) {
          api.fakeKeysym(X11_KEYSYM_MAP.shift, true);
        }
        try {
          api.fakeKeysym(keysym, true);
          api.fakeKeysym(keysym, false);
        } finally {
          if (shift) {
            api.fakeKeysym(X11_KEYSYM_MAP.shift, false);
          }
        }
        api.flush();
        if (delayMs > 0 && i + 1 < chars.length) {
          await sleepAbortable(delayMs, signal);
        }
      }
    },
    async isEscapeKeyDown() {
      try {
        const api = await ensureBindings();
        return Boolean(api.isEscapeKeyDown?.());
      } catch {
        return false;
      }
    },
  };
}
