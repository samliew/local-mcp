// @ts-check
import { sleepAbortable } from '../shared/mcp-service-base.js';

/** @type {Record<string, number>} */
export const DARWIN_KEYCODE_MAP = Object.freeze({
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  1: 18,
  2: 19,
  3: 20,
  4: 21,
  6: 22,
  5: 23,
  9: 25,
  7: 26,
  8: 28,
  0: 29,
  o: 31,
  u: 32,
  i: 34,
  p: 35,
  enter: 36,
  return: 36,
  l: 37,
  j: 38,
  k: 40,
  n: 45,
  m: 46,
  tab: 48,
  space: 49,
  backspace: 51,
  escape: 53,
  esc: 53,
  meta: 55,
  win: 55,
  super: 55,
  cmd: 55,
  shift: 56,
  alt: 58,
  ctrl: 59,
  control: 59,
  f5: 96,
  f6: 97,
  f7: 98,
  f3: 99,
  f8: 100,
  f9: 101,
  f11: 103,
  f10: 109,
  f12: 111,
  home: 115,
  pageup: 116,
  delete: 117,
  del: 117,
  f4: 118,
  end: 119,
  f2: 120,
  pagedown: 121,
  f1: 122,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
});

// CoreGraphics event constants
const kCGHIDEventTap = 0;
const kCGEventSourceStateHIDSystemState = 1;
const kCGEventLeftMouseDown = 1;
const kCGEventLeftMouseUp = 2;
const kCGEventRightMouseDown = 3;
const kCGEventRightMouseUp = 4;
const kCGEventMouseMoved = 5;
const kCGEventOtherMouseDown = 25;
const kCGEventOtherMouseUp = 26;
const kCGMouseButtonLeft = 0;
const kCGMouseButtonRight = 1;
const kCGMouseButtonCenter = 2;
const kCGScrollEventUnitLine = 1;

/**
 * Resolves a canonical key name to a macOS CoreGraphics virtual keycode.
 *
 * @param {string} key
 * @returns {number}
 */
export function resolveDarwinKeycode(key) {
  const norm = String(key ?? '')
    .trim()
    .toLowerCase();
  if (!norm || !(norm in DARWIN_KEYCODE_MAP)) {
    throw new Error(`Unsupported macOS key "${key}".`);
  }
  return DARWIN_KEYCODE_MAP[norm];
}

/**
 * @typedef {Object} DarwinNativeBindings
 * @property {() => boolean} isAccessibilityTrusted
 * @property {() => boolean} hasScreenCaptureAccess
 * @property {() => boolean} isSecureEventInputEnabled
 * @property {() => number} getBackingScaleFactor
 * @property {() => { x: number, y: number, left?: number, top?: number, width: number, height: number }} getCursorAndBounds
 * @property {(x: number, y: number) => void} postMouseMove
 * @property {(button: 'left' | 'right' | 'middle', phase: 'down' | 'up', x: number, y: number) => void} postMouseButton
 * @property {(notches: number, deltaX?: number) => void} postScroll
 * @property {(keyCode: number, keyDown: boolean) => void} postKey
 * @property {(text: string) => void} postUnicodeString
 * @property {() => boolean} [isEscapeKeyDown]
 */

/**
 * Loads macOS CoreGraphics / ApplicationServices bindings via `koffi`.
 *
 * @param {() => Promise<any>} [loadKoffiFn]
 * @returns {Promise<DarwinNativeBindings>}
 */
async function loadDarwinBindings(loadKoffiFn) {
  const mod = loadKoffiFn ? await loadKoffiFn() : await import('koffi');
  const koffi = mod?.default ?? mod;
  if (!koffi || typeof koffi.load !== 'function') {
    throw new Error('koffi is unavailable for macOS desktop input.');
  }
  const appServices = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
  const carbon = koffi.load('/System/Library/Frameworks/Carbon.framework/Carbon');

  const CGPoint = koffi.struct('LMCP_CGPoint', { x: 'double', y: 'double' });
  const CGSize = koffi.struct('LMCP_CGSize', { width: 'double', height: 'double' });
  const CGRect = koffi.struct('LMCP_CGRect', { origin: CGPoint, size: CGSize });

  const AXIsProcessTrusted = appServices.func('bool AXIsProcessTrusted()');
  const CGPreflightScreenCaptureAccess = appServices.func('bool CGPreflightScreenCaptureAccess()');
  const IsSecureEventInputEnabled = carbon.func('bool IsSecureEventInputEnabled()');
  const CGMainDisplayID = appServices.func('uint32 CGMainDisplayID()');
  const CGGetActiveDisplayList = appServices.func('int32 CGGetActiveDisplayList(uint32, _Out_ uint32*, _Out_ uint32*)');
  const CGDisplayBounds = appServices.func('LMCP_CGRect CGDisplayBounds(uint32)');
  const CGDisplayPixelsWide = appServices.func('size_t CGDisplayPixelsWide(uint32)');
  const CGDisplayPixelsHigh = appServices.func('size_t CGDisplayPixelsHigh(uint32)');
  const CGDisplayCopyDisplayMode = appServices.func('void* CGDisplayCopyDisplayMode(uint32)');
  const CGDisplayModeGetPixelWidth = appServices.func('size_t CGDisplayModeGetPixelWidth(void*)');
  const CGDisplayModeGetWidth = appServices.func('size_t CGDisplayModeGetWidth(void*)');
  const CGDisplayModeRelease = appServices.func('void CGDisplayModeRelease(void*)');
  const CGEventSourceKeyState = appServices.func('bool CGEventSourceKeyState(uint32, uint16)');

  const CGEventCreate = appServices.func('void* CGEventCreate(void*)');
  const CGEventGetLocation = appServices.func('LMCP_CGPoint CGEventGetLocation(void*)');
  const CGEventCreateMouseEvent = appServices.func(
    'void* CGEventCreateMouseEvent(void*, uint32, LMCP_CGPoint, uint32)'
  );
  const CGEventCreateScrollWheelEvent = appServices.func(
    'void* CGEventCreateScrollWheelEvent(void*, uint32, uint32, int32)'
  );
  const CGEventCreateScrollWheelEvent2 = appServices.func(
    'void* CGEventCreateScrollWheelEvent2(void*, uint32, uint32, int32, int32, int32)'
  );
  const CGEventCreateKeyboardEvent = appServices.func('void* CGEventCreateKeyboardEvent(void*, uint16, bool)');
  const CGEventKeyboardSetUnicodeString = appServices.func(
    'void CGEventKeyboardSetUnicodeString(void*, size_t, uint16*)'
  );
  const CGEventPost = appServices.func('void CGEventPost(uint32, void*)');
  const CFRelease = appServices.func('void CFRelease(void*)');

  // Keep CoreGraphics structs referenced so koffi registers them before func signatures.
  void CGPoint;
  void CGSize;
  void CGRect;

  const postAndRelease = (/** @type {unknown} */ ev) => {
    if (!ev) return;
    try {
      CGEventPost(kCGHIDEventTap, ev);
    } finally {
      CFRelease(ev);
    }
  };

  let lastX = 0;
  let lastY = 0;

  return {
    isAccessibilityTrusted: () => Boolean(AXIsProcessTrusted()),
    hasScreenCaptureAccess: () => Boolean(CGPreflightScreenCaptureAccess()),
    isSecureEventInputEnabled: () => Boolean(IsSecureEventInputEnabled()),
    isEscapeKeyDown: () => {
      try {
        return Boolean(CGEventSourceKeyState(kCGEventSourceStateHIDSystemState, DARWIN_KEYCODE_MAP.escape));
      } catch {
        return false;
      }
    },
    getBackingScaleFactor: () => {
      try {
        const displayId = CGMainDisplayID();
        const mode = CGDisplayCopyDisplayMode(displayId);
        if (!mode) return 1;
        try {
          const pxW = Number(CGDisplayModeGetPixelWidth(mode)) || 0;
          const ptW = Number(CGDisplayModeGetWidth(mode)) || 0;
          if (pxW > 0 && ptW > 0) {
            const ratio = pxW / ptW;
            if (Number.isFinite(ratio) && ratio >= 1) return ratio;
          }
        } finally {
          CGDisplayModeRelease(mode);
        }
      } catch {
        // Fall back to 1x scale.
      }
      return 1;
    },
    getCursorAndBounds: () => {
      let left = 0;
      let top = 0;
      let width = 0;
      let height = 0;
      try {
        const maxDisplays = 16;
        const displayIds = new Uint32Array(maxDisplays);
        const displayCount = [0];
        const err = Number(CGGetActiveDisplayList(maxDisplays, displayIds, displayCount));
        const count = Math.max(0, Math.min(maxDisplays, Number(displayCount[0]) || 0));
        if (err === 0 && count > 0) {
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (let i = 0; i < count; i += 1) {
            const rect = CGDisplayBounds(displayIds[i]);
            const rx = Number(rect?.origin?.x);
            const ry = Number(rect?.origin?.y);
            const rw = Number(rect?.size?.width);
            const rh = Number(rect?.size?.height);
            if (
              Number.isFinite(rx) &&
              Number.isFinite(ry) &&
              Number.isFinite(rw) &&
              Number.isFinite(rh) &&
              rw > 0 &&
              rh > 0
            ) {
              minX = Math.min(minX, rx);
              minY = Math.min(minY, ry);
              maxX = Math.max(maxX, rx + rw);
              maxY = Math.max(maxY, ry + rh);
            }
          }
          if (Number.isFinite(minX) && Number.isFinite(minY) && maxX > minX && maxY > minY) {
            left = minX;
            top = minY;
            width = maxX - minX;
            height = maxY - minY;
          }
        }
      } catch {
        // Fall back to main display bounds below.
      }
      if (width <= 0 || height <= 0) {
        const displayId = CGMainDisplayID();
        left = 0;
        top = 0;
        width = Math.max(1, Number(CGDisplayPixelsWide(displayId)) || 1440);
        height = Math.max(1, Number(CGDisplayPixelsHigh(displayId)) || 900);
      }
      let x = lastX;
      let y = lastY;
      const ev = CGEventCreate(null);
      if (ev) {
        try {
          const pt = CGEventGetLocation(ev);
          if (pt && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y))) {
            x = Number(pt.x);
            y = Number(pt.y);
            lastX = x;
            lastY = y;
          }
        } finally {
          CFRelease(ev);
        }
      }
      return { x, y, left, top, width, height };
    },
    postMouseMove: (x, y) => {
      lastX = x;
      lastY = y;
      const ev = CGEventCreateMouseEvent(null, kCGEventMouseMoved, { x, y }, kCGMouseButtonLeft);
      postAndRelease(ev);
    },
    postMouseButton: (button, phase, x, y) => {
      const isDown = phase === 'down';
      const evType =
        button === 'left'
          ? isDown
            ? kCGEventLeftMouseDown
            : kCGEventLeftMouseUp
          : button === 'right'
            ? isDown
              ? kCGEventRightMouseDown
              : kCGEventRightMouseUp
            : isDown
              ? kCGEventOtherMouseDown
              : kCGEventOtherMouseUp;
      const cgBtn =
        button === 'left' ? kCGMouseButtonLeft : button === 'right' ? kCGMouseButtonRight : kCGMouseButtonCenter;
      const ev = CGEventCreateMouseEvent(null, evType, { x, y }, cgBtn);
      postAndRelease(ev);
    },
    postScroll: (notches, deltaX = 0) => {
      const dy = Math.trunc(notches);
      const dx = Math.trunc(deltaX);
      const ev =
        dx !== 0
          ? CGEventCreateScrollWheelEvent2(null, kCGScrollEventUnitLine, 2, dy, dx, 0)
          : CGEventCreateScrollWheelEvent(null, kCGScrollEventUnitLine, 1, dy);
      postAndRelease(ev);
    },
    postKey: (keyCode, keyDown) => {
      const ev = CGEventCreateKeyboardEvent(null, keyCode, Boolean(keyDown));
      postAndRelease(ev);
    },
    postUnicodeString: (text) => {
      if (!text) return;
      const utf16 = new Uint16Array(text.length);
      for (let i = 0; i < text.length; i += 1) {
        utf16[i] = text.charCodeAt(i);
      }
      const down = CGEventCreateKeyboardEvent(null, 0, true);
      if (down) {
        CGEventKeyboardSetUnicodeString(down, utf16.length, utf16);
        postAndRelease(down);
      }
      const up = CGEventCreateKeyboardEvent(null, 0, false);
      if (up) {
        CGEventKeyboardSetUnicodeString(up, utf16.length, utf16);
        postAndRelease(up);
      }
    },
  };
}

/**
 * Creates the macOS CoreGraphics (`ApplicationServices.framework`) native desktop input backend.
 *
 * @param {{ bindings?: DarwinNativeBindings, loadKoffiFn?: () => Promise<any> }} [opts]
 */
export function createDarwinInputBackend(opts = {}) {
  /** @type {DarwinNativeBindings | null} */
  let cached = opts.bindings ?? null;
  let lastX = 0;
  let lastY = 0;

  const ensureBindings = async () => {
    if (!cached) {
      cached = await loadDarwinBindings(opts.loadKoffiFn);
    }
    return cached;
  };

  const assertTrusted = (/** @type {DarwinNativeBindings} */ api) => {
    if (!api.isAccessibilityTrusted()) {
      throw new Error(
        'MACOS_ACCESSIBILITY_REQUIRED: Grant Accessibility permission in System Settings -> Privacy & Security -> Accessibility.'
      );
    }
  };

  return {
    name: 'macOS CoreGraphics',
    async checkPermissions() {
      const api = await ensureBindings();
      return {
        accessibilityTrusted: api.isAccessibilityTrusted(),
        screenCaptureAccess: api.hasScreenCaptureAccess(),
        secureEventInputEnabled: api.isSecureEventInputEnabled(),
        backingScaleFactor: api.getBackingScaleFactor(),
      };
    },
    async getCursorPosition() {
      const api = await ensureBindings();
      const info = api.getCursorAndBounds();
      const scale = Math.max(1, api.getBackingScaleFactor());
      lastX = info.x;
      lastY = info.y;
      return {
        x: Math.round(info.x * scale),
        y: Math.round(info.y * scale),
        virtualBounds: {
          left: Math.round((info.left ?? 0) * scale),
          top: Math.round((info.top ?? 0) * scale),
          width: Math.round(info.width * scale),
          height: Math.round(info.height * scale),
        },
        scaleFactor: scale,
      };
    },
    /**
     * @param {number} x
     * @param {number} y
     */
    async mouseMove(x, y) {
      const api = await ensureBindings();
      assertTrusted(api);
      const scale = Math.max(1, api.getBackingScaleFactor());
      const lx = x / scale;
      const ly = y / scale;
      lastX = lx;
      lastY = ly;
      api.postMouseMove(lx, ly);
    },
    /**
     * @param {'left' | 'right' | 'middle'} button
     * @param {'down' | 'up'} phase
     */
    async mouseButton(button, phase) {
      const api = await ensureBindings();
      assertTrusted(api);
      api.postMouseButton(button, phase, lastX, lastY);
    },
    /**
     * @param {number} notches
     * @param {number} [deltaX=0]
     */
    async mouseScroll(notches, deltaX = 0) {
      const api = await ensureBindings();
      assertTrusted(api);
      api.postScroll(Math.trunc(notches), Math.trunc(deltaX));
    },
    /**
     * @param {string} key
     * @param {'down' | 'up'} phase
     */
    async keyboardKey(key, phase) {
      const api = await ensureBindings();
      assertTrusted(api);
      const kc = resolveDarwinKeycode(key);
      api.postKey(kc, phase === 'down');
    },
    /**
     * @param {string} text
     * @param {number} [delayMs]
     * @param {AbortSignal} [signal]
     */
    async keyboardType(text, delayMs = 8, signal) {
      const api = await ensureBindings();
      assertTrusted(api);
      if (api.isSecureEventInputEnabled()) {
        throw new Error(
          'MACOS_SECURE_INPUT_ACTIVE: Secure Event Input is enabled (password or secure field focused); synthetic typing is blocked by macOS.'
        );
      }
      const chars = Array.from(String(text ?? '').replace(/\r\n/g, '\n'));
      for (let i = 0; i < chars.length; i += 1) {
        if (signal?.aborted) throw new Error('Keyboard typing aborted.');
        const ch = chars[i];
        if (ch === '\n') {
          api.postKey(DARWIN_KEYCODE_MAP.enter, true);
          api.postKey(DARWIN_KEYCODE_MAP.enter, false);
        } else if (ch === '\t') {
          api.postKey(DARWIN_KEYCODE_MAP.tab, true);
          api.postKey(DARWIN_KEYCODE_MAP.tab, false);
        } else {
          api.postUnicodeString(ch);
        }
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
