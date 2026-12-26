// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DesktopInputAdapter,
  isBlockedHotkey,
  resolveInputCoordinates,
  validateBatchSteps,
} from '../../src/local-desktop/input-adapter.js';
import { EventEmitter } from 'node:events';
import { DesktopHudController } from '../../src/local-desktop/hud-overlay.js';
import { HUD_BANNER_TEXT, renderHudFrameBgra } from '../../src/local-desktop/hud-worker.js';
import { createDarwinInputBackend, resolveDarwinKeycode } from '../../src/local-desktop/input-darwin.js';
import {
  buildWin32TypeEvents,
  createWin32InputBackend,
  resolveWin32Vk,
  toWin32AbsoluteCoords,
} from '../../src/local-desktop/input-win32.js';
import {
  createX11InputBackend,
  resolveX11Keysym,
  resolveX11TypedChar,
  X11_KEYSYM_MAP,
} from '../../src/local-desktop/input-x11.js';

describe('Desktop input backends & DesktopInputAdapter', () => {
  it('resolves Win32 virtual-key codes, absolute coordinates, and Unicode type events', () => {
    assert.equal(resolveWin32Vk('enter'), 0x0d);
    assert.equal(resolveWin32Vk('a'), 0x41);
    assert.equal(resolveWin32Vk('5'), 0x35);
    assert.throws(() => resolveWin32Vk('nonexistent_key_xyz'), /Unsupported Win32 key/i);

    const abs = toWin32AbsoluteCoords(960, 540, { left: 0, top: 0, width: 1920, height: 1080 });
    assert.ok(abs.dx > 30_000 && abs.dx < 35_000);
    assert.ok(abs.dy > 30_000 && abs.dy < 35_000);

    const events = buildWin32TypeEvents('Hi\n\t');
    assert.equal(events.length, 8);
    assert.equal(events[0].ki.wScan, 'H'.charCodeAt(0));
    assert.equal(events[1].ki.dwFlags & 0x0002, 0x0002);
  });

  it('exercises createWin32InputBackend with injected Win32 bindings and UIPI detection', async () => {
    /** @type {Array<Record<string, unknown>>} */
    const sent = [];
    const backend = createWin32InputBackend({
      bindings: {
        ensureDpiAware: () => {},
        getCursorPos: () => ({ x: 100, y: 200 }),
        setCursorPos: () => true,
        getVirtualBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
        sendInput: (inputs) => {
          sent.push(...inputs);
          return inputs.length;
        },
      },
    });

    assert.equal(backend.name, 'Windows Win32 (koffi)');
    const pos = await backend.getCursorPosition();
    assert.equal(pos.x, 100);
    assert.equal(pos.y, 200);
    await backend.mouseMove(500, 300);
    await backend.mouseButton('left', 'down');
    await backend.mouseButton('left', 'up');
    await backend.mouseButton('right', 'down');
    await backend.mouseButton('middle', 'up');
    await backend.mouseScroll(-3);
    await backend.keyboardKey('enter', 'down');
    await backend.keyboardKey('enter', 'up');
    await backend.keyboardType('ab', 0);
    assert.ok(sent.length >= 10);

    const uipiBackend = createWin32InputBackend({
      bindings: {
        ensureDpiAware: () => {},
        getCursorPos: () => ({ x: 0, y: 0 }),
        setCursorPos: () => true,
        getVirtualBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
        sendInput: () => 0,
      },
    });
    await assert.rejects(() => uipiBackend.mouseMove(10, 10), /UIPI_BLOCKED/);
  });

  it('exercises createDarwinInputBackend with injected CoreGraphics bindings', async () => {
    assert.equal(resolveDarwinKeycode('return'), 0x24);
    assert.equal(resolveDarwinKeycode('a'), 0x00);
    assert.throws(() => resolveDarwinKeycode('unknown_darwin_key'), /Unsupported macOS key/i);

    /** @type {string[]} */
    const calls = [];
    const backend = createDarwinInputBackend({
      bindings: {
        isAccessibilityTrusted: () => true,
        hasScreenCaptureAccess: () => true,
        isSecureEventInputEnabled: () => false,
        getBackingScaleFactor: () => 2,
        getCursorAndBounds: () => ({ x: 40, y: 50, width: 1440, height: 900 }),
        postMouseMove: (x, y) => calls.push(`move:${x},${y}`),
        postMouseButton: (b, p, x, y) => calls.push(`btn:${b}:${p}:${x},${y}`),
        postScroll: (n) => calls.push(`scroll:${n}`),
        postKey: (code, down) => calls.push(`key:${code}:${down}`),
        postUnicodeString: (ch) => calls.push(`char:${ch}`),
      },
    });

    assert.equal(backend.name, 'macOS CoreGraphics');
    const perm = await backend.checkPermissions?.();
    assert.equal(perm?.accessibilityTrusted, true);
    const pos = await backend.getCursorPosition();
    // CoreGraphics returns logical points (40, 50) at scaleFactor=2; getCursorPosition normalises to physical pixels (80, 100) to match mouseMove/checkTakeover.
    assert.equal(pos.x, 80);
    assert.equal(pos.y, 100);
    await backend.mouseMove(120, 220);
    await backend.mouseButton('left', 'down');
    await backend.mouseButton('left', 'up');
    await backend.mouseScroll(2);
    await backend.keyboardKey('a', 'down');
    await backend.keyboardKey('a', 'up');
    await backend.keyboardType('xy', 0);
    assert.ok(calls.some((c) => c.startsWith('move:60,110')));
    assert.ok(calls.some((c) => c === 'char:x'));

    const untrusted = createDarwinInputBackend({
      bindings: {
        isAccessibilityTrusted: () => false,
        hasScreenCaptureAccess: () => true,
        isSecureEventInputEnabled: () => false,
        getBackingScaleFactor: () => 2,
        getCursorAndBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
        postMouseMove: () => {},
        postMouseButton: () => {},
        postScroll: () => {},
        postKey: () => {},
        postUnicodeString: () => {},
      },
    });
    await assert.rejects(() => untrusted.mouseMove(1, 1), /MACOS_ACCESSIBILITY_REQUIRED/);
  });

  it('exercises createX11InputBackend with injected X11 bindings and blocks Wayland', async () => {
    assert.equal(resolveX11Keysym('enter'), 0xff0d);
    assert.equal(resolveX11Keysym('a'), 'a'.charCodeAt(0));

    const waylandBackend = createX11InputBackend({
      env: { WAYLAND_DISPLAY: 'wayland-0' },
    });
    await assert.rejects(() => waylandBackend.getCursorPosition(), /Wayland/i);

    /** @type {string[]} */
    const ops = [];
    const x11 = createX11InputBackend({
      bindings: {
        queryPointer: () => ({ x: 320, y: 240, width: 1920, height: 1080 }),
        fakeMotion: (x, y) => ops.push(`motion:${x},${y}`),
        fakeButton: (btn, down) => ops.push(`btn:${btn}:${down}`),
        fakeKeysym: (ks, down) => ops.push(`key:${ks}:${down}`),
        flush: () => ops.push('flush'),
      },
    });

    assert.equal(x11.name, 'Linux X11');
    const pos = await x11.getCursorPosition();
    assert.equal(pos.x, 320);
    assert.equal(pos.y, 240);
    await x11.mouseMove(10, 20);
    await x11.mouseButton('right', 'down');
    await x11.mouseButton('right', 'up');
    await x11.mouseScroll(2);
    await x11.mouseScroll(-1);
    await x11.keyboardKey('enter', 'down');
    await x11.keyboardKey('enter', 'up');
    await x11.keyboardType('hi', 0);
    assert.ok(ops.includes('motion:10,20'));
    assert.ok(ops.includes('flush'));
  });

  it('normalises coordinates, rejects STALE_BOUNDS, and blocks Win+L / Ctrl+Alt+Del', () => {
    const vb = { left: 0, top: 0, width: 1920, height: 1080 };
    assert.deepEqual(resolveInputCoordinates({ x: 0.5, y: 0.5, coordinateSpace: 'normalized', virtualBounds: vb }), {
      x: 960,
      y: 540,
    });
    assert.deepEqual(
      resolveInputCoordinates({
        x: 10,
        y: 20,
        coordinateSpace: 'display',
        virtualBounds: vb,
        displayBounds: { left: 1920, top: 0, width: 1920, height: 1080 },
      }),
      { x: 1930, y: 20 }
    );
    assert.throws(
      () => resolveInputCoordinates({ x: 1.2, y: 0.5, coordinateSpace: 'normalized', virtualBounds: vb }),
      /Normalized coordinates/i
    );
    assert.throws(
      () =>
        resolveInputCoordinates({
          x: 100,
          y: 100,
          coordinateSpace: 'screen',
          virtualBounds: vb,
          expectedBounds: { width: 1280, height: 720 },
        }),
      /STALE_BOUNDS/
    );

    assert.equal(isBlockedHotkey(['win'], 'l'), true);
    assert.equal(isBlockedHotkey(['meta'], 'L'), true);
    assert.equal(isBlockedHotkey(['ctrl', 'alt'], 'delete'), true);
    assert.equal(isBlockedHotkey(['ctrl'], 'c'), false);
  });

  it('aborts drag on 24px physical takeover and releases held buttons in finally', async () => {
    let curX = 100;
    let curY = 100;
    let moveCount = 0;
    /** @type {string[]} */
    const log = [];
    const mockBackend = {
      name: 'mock',
      getCursorPosition: async () => ({
        x: curX,
        y: curY,
        virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 },
      }),
      mouseMove: async (/** @type {number} */ x, /** @type {number} */ y) => {
        moveCount += 1;
        log.push(`move:${x},${y}`);
        if (moveCount === 2) {
          curX = x + 200;
          curY = y + 200;
        } else {
          curX = x;
          curY = y;
        }
      },
      mouseButton: async (/** @type {string} */ b, /** @type {string} */ p) => {
        log.push(`btn:${b}:${p}`);
      },
      mouseScroll: async (/** @type {number} */ n) => {
        log.push(`scroll:${n}`);
      },
      keyboardKey: async (/** @type {string} */ k, /** @type {string} */ p) => {
        log.push(`key:${k}:${p}`);
      },
      keyboardType: async (/** @type {string} */ t) => {
        log.push(`type:${t}`);
      },
    };

    const adapter = new DesktopInputAdapter({ backend: mockBackend, dragStepDelayMs: 0 });
    await assert.rejects(
      () => adapter.mouse({ action: 'drag', x: 100, y: 100, toX: 300, toY: 300, steps: 4 }),
      /PHYSICAL_TAKEOVER/
    );
    assert.equal(log[log.length - 1], 'btn:left:up');

    await adapter.keyboard({ action: 'hotkey', modifiers: ['ctrl'], key: 'c' });
    assert.ok(log.includes('key:ctrl:down'));
    assert.ok(log.includes('key:ctrl:up'));
    await assert.rejects(() => adapter.keyboard({ action: 'hotkey', modifiers: ['win'], key: 'l' }), /blocked/i);
  });

  it('delegates to elevatedHelper RPC when active with desktop.input capability', async () => {
    /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
    const rpcCalls = [];
    const fakeHelper = /** @type {any} */ ({
      getStatus: () => ({ active: true, method: 'scheduled-task' }),
      hasCapability: (/** @type {string} */ cap) => cap === 'desktop.input',
      request: async (/** @type {string} */ method, /** @type {Record<string, unknown>} */ params) => {
        rpcCalls.push({ method, params });
        return { ok: true };
      },
    });

    const mockBackend = {
      name: 'mock',
      getCursorPosition: async () => ({
        x: 50,
        y: 50,
        virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 },
      }),
      mouseMove: async () => {
        throw new Error('Should not call local backend when elevated pipe is active');
      },
      mouseButton: async () => {
        throw new Error('Should not call local backend when elevated pipe is active');
      },
      mouseScroll: async () => {},
      keyboardKey: async () => {},
      keyboardType: async () => {},
    };

    const adapter = new DesktopInputAdapter({ backend: mockBackend, elevatedHelper: fakeHelper });
    assert.equal(adapter.isElevated, true);
    await adapter.mouse({ action: 'click', x: 200, y: 300 });
    await adapter.keyboard({ action: 'type', text: 'hi' });
    assert.ok(rpcCalls.some((c) => c.method === 'desktop.input.mouseMove'));
    assert.ok(rpcCalls.some((c) => c.method === 'desktop.input.mouseButton'));
    assert.ok(rpcCalls.some((c) => c.method === 'desktop.input.keyboardType'));
  });

  it('macOS CoreGraphics koffi loader wires mouse, scroll, keyboard, Unicode, Retina scale, and live cursor', async () => {
    /** @type {Array<{ fn: string, args: unknown[] }>} */
    const calls = [];
    const fakeKoffi = {
      struct: (/** @type {string} */ name, /** @type {unknown} */ def) => ({ name, def }),
      load: (/** @type {string} */ lib) => ({
        func: (/** @type {string} */ sig) => {
          const fnName = sig.split('(')[0].trim().split(/\s+/).pop() || sig;
          return (/** @type {unknown[]} */ ...args) => {
            calls.push({ fn: `${lib.includes('Carbon') ? 'carbon' : 'cg'}.${fnName}`, args });
            if (fnName === 'AXIsProcessTrusted' || fnName === 'CGPreflightScreenCaptureAccess') return true;
            if (fnName === 'IsSecureEventInputEnabled') return false;
            if (fnName === 'CGMainDisplayID') return 1;
            if (fnName === 'CGDisplayPixelsWide') return 2880;
            if (fnName === 'CGDisplayPixelsHigh') return 1800;
            if (fnName === 'CGDisplayCopyDisplayMode') return { mode: 1 };
            if (fnName === 'CGDisplayModeGetPixelWidth') return 2880;
            if (fnName === 'CGDisplayModeGetWidth') return 1440;
            if (fnName === 'CGEventCreate') return { ev: 'cur' };
            if (fnName === 'CGEventGetLocation') return { x: 123, y: 456 };
            if (fnName.startsWith('CGEventCreate')) return { ev: fnName };
            return 0;
          };
        },
      }),
    };

    const backend = createDarwinInputBackend({ loadKoffiFn: async () => fakeKoffi });
    const pos = await backend.getCursorPosition();
    assert.equal(pos.x, 246);
    assert.equal(pos.y, 912);
    assert.equal(pos.scaleFactor, 2);
    await backend.mouseMove(200, 400);
    await backend.mouseButton('left', 'down');
    await backend.mouseButton('left', 'up');
    await backend.mouseScroll(-3);
    await backend.keyboardKey('enter', 'down');
    await backend.keyboardType('A😀', 0);

    assert.ok(calls.some((c) => c.fn === 'cg.CGEventCreateMouseEvent' && c.args[1] === 5));
    assert.ok(calls.some((c) => c.fn === 'cg.CGEventCreateMouseEvent' && c.args[1] === 1));
    assert.ok(calls.some((c) => c.fn === 'cg.CGEventCreateScrollWheelEvent' && c.args[3] === -3));
    assert.ok(calls.some((c) => c.fn === 'cg.CGEventKeyboardSetUnicodeString' && c.args[1] === 2));
  });

  it('Linux X11 keyboardType synthesises Shift for uppercase/punctuation and Unicode keysyms', async () => {
    assert.deepEqual(resolveX11TypedChar('A'), { keysym: 65, shift: true });
    assert.deepEqual(resolveX11TypedChar('!'), { keysym: 33, shift: true });
    assert.deepEqual(resolveX11TypedChar('a'), { keysym: 97, shift: false });
    assert.deepEqual(resolveX11TypedChar('é'), { keysym: 0x010000e9, shift: false });

    /** @type {Array<{ keysym: number, isPress: boolean }>} */
    const keyEvents = [];
    const x11 = createX11InputBackend({
      bindings: {
        queryPointer: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
        fakeMotion: () => {},
        fakeButton: () => {},
        fakeKeysym: (keysym, isPress) => keyEvents.push({ keysym, isPress }),
        flush: () => {},
      },
    });
    await x11.keyboardType('A!é', 0);
    assert.equal(keyEvents[0].keysym, X11_KEYSYM_MAP.shift);
    assert.equal(keyEvents[0].isPress, true);
    assert.equal(keyEvents[3].keysym, X11_KEYSYM_MAP.shift);
    assert.equal(keyEvents[3].isPress, false);
    assert.ok(keyEvents.some((e) => e.keysym === 0x010000e9 && e.isPress === true));
  });

  it('DesktopInputAdapter triggers emergency kill-switch when pointer moves to (0, 0)', async () => {
    let cur = { x: 10, y: 10 };
    const mockBackend = {
      name: 'mock',
      getCursorPosition: async () => ({
        x: cur.x,
        y: cur.y,
        virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 },
      }),
      mouseMove: async () => {
        // User slams cursor to (0, 0) even though expected is only 10px away (< 24px deadband)
        cur = { x: 0, y: 0 };
      },
      mouseButton: async () => {},
      mouseScroll: async () => {},
      keyboardKey: async () => {},
      keyboardType: async () => {},
    };
    const adapter = new DesktopInputAdapter({ backend: mockBackend, dragStepDelayMs: 0 });
    await assert.rejects(
      () => adapter.mouse({ action: 'drag', x: 10, y: 10, toX: 15, toY: 15, steps: 2 }),
      /emergency kill-switch/
    );
  });

  it('supports image and normalized_1000 coordinate spaces, NUL rejection, Alt+F4 opt-in block, ESC kill-switch, corner failsafe, and rate limiter', async () => {
    const vp = {
      physicalLeft: 100,
      physicalTop: 50,
      physicalWidth: 1000,
      physicalHeight: 500,
      imageWidth: 500,
      imageHeight: 250,
      scaleX: 2,
      scaleY: 2,
    };
    const vb = { left: 0, top: 0, width: 1920, height: 1080 };

    // image coordinate space maps via captureViewport
    assert.deepEqual(
      resolveInputCoordinates({ x: 50, y: 25, coordinateSpace: 'image', virtualBounds: vb, captureViewport: vp }),
      { x: 200, y: 100 }
    );
    assert.throws(
      () => resolveInputCoordinates({ x: 50, y: 25, coordinateSpace: 'image', virtualBounds: vb }),
      /IMAGE_VIEWPORT_MISSING/
    );

    // normalized_1000 space
    assert.deepEqual(
      resolveInputCoordinates({
        x: 500,
        y: 500,
        coordinateSpace: 'normalized_1000',
        virtualBounds: vb,
        captureViewport: vp,
      }),
      { x: 600, y: 300 }
    );
    assert.throws(
      () => resolveInputCoordinates({ x: 1001, y: 0, coordinateSpace: 'normalized_1000', virtualBounds: vb }),
      /\[0, 1000\]/
    );

    // Optional Alt+F4 blocking
    assert.equal(isBlockedHotkey(['alt'], 'f4'), false);
    assert.equal(isBlockedHotkey(['alt'], 'f4', { blockAltF4: true }), true);

    // Pre-flight batch validation catches late errors before step 0 runs
    assert.throws(
      () =>
        validateBatchSteps([
          { kind: 'mouse', action: 'move', x: 10, y: 10 },
          { kind: 'keyboard', action: 'type', text: 'bad\0nul' },
        ]),
      /NUL/
    );
    assert.throws(
      () =>
        validateBatchSteps([{ kind: 'keyboard', action: 'hotkey', modifiers: ['alt'], key: 'f4' }], {
          blockAltF4: true,
        }),
      /BLOCKED_HOTKEY/
    );

    // Live safety guards on DesktopInputAdapter
    let cur = { x: 200, y: 200 };
    let escDown = false;
    const mockBackend = {
      name: 'mock',
      getCursorPosition: async () => ({
        x: cur.x,
        y: cur.y,
        virtualBounds: vb,
      }),
      mouseMove: async (/** @type {number} */ nx, /** @type {number} */ ny) => {
        cur = { x: nx, y: ny };
      },
      mouseButton: async () => {},
      mouseScroll: async () => {},
      keyboardKey: async () => {},
      keyboardType: async () => {},
      isEscapeKeyDown: async () => escDown,
    };

    const adapter = new DesktopInputAdapter({ backend: mockBackend, dragStepDelayMs: 0 });
    adapter.setLastCaptureViewport(vp);
    const moved = await adapter.mouse({ action: 'move', x: 100, y: 50, coordinateSpace: 'image' });
    assert.equal(moved.x, 300);
    assert.equal(moved.y, 150);

    // NUL byte rejected
    await assert.rejects(() => adapter.keyboard({ action: 'type', text: 'hi\0there' }), /INVALID_TEXT/);

    // ESC kill-switch aborts immediately
    escDown = true;
    await assert.rejects(() => adapter.mouse({ action: 'move', x: 50, y: 50 }), /USER_ESCAPED/);
    escDown = false;

    // Top-left (0, 0) corner failsafe aborts before action
    cur = { x: 2, y: 2 };
    await assert.rejects(() => adapter.mouse({ action: 'move', x: 50, y: 50 }), /FAILSAFE_CORNER/);
    cur = { x: 200, y: 200 };

    // Rolling rate limiter (fresh adapter so exact count is deterministic)
    const rlAdapter = new DesktopInputAdapter({ backend: mockBackend, dragStepDelayMs: 0 });
    rlAdapter.setSafetyConfig({ maxActionsPerMinute: 10 });
    for (let i = 0; i < 10; i += 1) {
      await rlAdapter.keyboard({ action: 'press', key: 'a' });
    }
    await assert.rejects(() => rlAdapter.keyboard({ action: 'press', key: 'a' }), /RATE_LIMIT_EXCEEDED/);
  });

  it('renders premultiplied BGRA HUD border, pill banner, and cursor ring in hud-worker', () => {
    const w = 320;
    const h = 180;
    const buf = new Uint8Array(w * h * 4);
    renderHudFrameBgra(buf, w, h, { cursorX: 160, cursorY: 110, pulseActive: true });

    // Top-left border pixel (0, 0) has bright electric-blue alpha > 0
    assert.ok(buf[3] > 150, 'border alpha should be visible');
    assert.ok(buf[0] > buf[2], 'blue channel should exceed red channel on border');

    // Interior pixel away from border, pill, and cursor ring should be fully transparent
    const interiorIdx = (150 * w + 40) * 4;
    assert.equal(buf[interiorIdx + 3], 0);

    // Cursor ring pixel at (160 + 14, 110) should be drawn
    const ringIdx = (110 * w + 174) * 4;
    assert.ok(buf[ringIdx + 3] > 100, 'cursor ring alpha should be visible');

    // Top-centre pill area should have non-zero translucent dark fill
    const pillIdx = (18 * w + Math.floor(w / 2)) * 4;
    assert.ok(buf[pillIdx + 3] > 150, 'banner pill should be rendered');
    assert.ok(HUD_BANNER_TEXT.includes('ESC'));
  });

  it('manages DesktopHudController worker lifecycle, ESC abort callback, and non-Windows graceful no-op', () => {
    // Non-Windows no-op
    const linuxHud = new DesktopHudController({ enabled: true, platform: 'linux' });
    assert.equal(linuxHud.supported, false);
    assert.equal(linuxHud.start(), false);
    linuxHud.notifyActivity({ kind: 'mouse' });
    assert.equal(linuxHud.getStatus().active, false);

    // Windows with mock worker
    /** @type {Array<Record<string, unknown>>} */
    const sent = [];
    let terminated = false;
    let escapeCalls = 0;
    /** @type {any} */
    let activeWorker = null;

    const winHud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      idleHideMs: 5_000,
      onEscape: () => {
        escapeCalls += 1;
      },
      workerFactory: () => {
        const ee = new EventEmitter();
        activeWorker = Object.assign(ee, {
          postMessage: (/** @type {Record<string, unknown>} */ msg) => sent.push(msg),
          terminate: async () => {
            terminated = true;
          },
        });
        return activeWorker;
      },
    });

    assert.equal(winHud.supported, true);
    winHud.notifyActivity({ kind: 'mouse', action: 'click' });
    assert.equal(winHud.getStatus().active, true);
    assert.ok(sent.some((m) => m.type === 'activity' && m.action === 'click'));

    // Simulated ESC from worker triggers onEscape and marks escaped=true
    activeWorker.emit('message', { type: 'escaped' });
    assert.equal(escapeCalls, 1);
    assert.equal(winHud.isEscaped(), true);
    assert.equal(winHud.getStatus().active, false);

    // Reset escape, restart, and stop via setEnabled(false)
    winHud.resetEscape();
    assert.equal(winHud.isEscaped(), false);
    assert.equal(winHud.start(), true);
    winHud.setEnabled(false);
    assert.equal(winHud.getStatus().active, false);
    // CODE-05: does not terminate synchronously before worker acknowledges Win32 cleanup
    assert.equal(terminated, false);
    assert.ok(sent.some((m) => m.type === 'stop'));
    activeWorker.emit('message', { type: 'stopped' });
    assert.equal(terminated, true);
  });
});
