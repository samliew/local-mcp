// @ts-check
import { createWaylandInputBackend } from '../../src/local-desktop/input-wayland.js';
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

    // Simulated ESC from worker triggers onEscape immediately, marks escaped=true, and waits for cleanup before terminating
    activeWorker.emit('message', { type: 'escaped' });
    assert.equal(escapeCalls, 1);
    assert.equal(winHud.isEscaped(), true);
    assert.equal(winHud.getStatus().active, false);
    assert.equal(terminated, false);
    activeWorker.emit('message', { type: 'stopped' });
    assert.equal(terminated, true);

    // Reset escape, restart, and stop via setEnabled(false)
    terminated = false;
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

  it('pins allowElevated in runBatch, preserves held down->move->up inside batch, and releases on error/completion', async () => {
    /** @type {string[]} */
    const localOps = [];
    /** @type {string[]} */
    const rpcOps = [];
    /** @type {Array<Record<string, unknown> | undefined>} */
    const rpcOpts = [];
    let activeElevated = true;

    const fakeHelper = /** @type {any} */ ({
      getStatus: () => ({ active: activeElevated, method: 'scheduled-task' }),
      hasCapability: (/** @type {string} */ cap) => cap === 'desktop.input',
      request: async (
        /** @type {string} */ method,
        /** @type {Record<string, unknown>} */ params,
        /** @type {Record<string, unknown> | undefined} */ opts
      ) => {
        rpcOps.push(`${method}:${JSON.stringify(params)}`);
        rpcOpts.push(opts);
        return { ok: true };
      },
    });

    const mockBackend = {
      name: 'mock',
      getCursorPosition: async () => ({
        x: 200,
        y: 200,
        virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 },
      }),
      mouseMove: async (/** @type {number} */ x, /** @type {number} */ y) => {
        localOps.push(`move:${x},${y}`);
      },
      mouseButton: async (/** @type {string} */ b, /** @type {string} */ p) => {
        localOps.push(`btn:${b}:${p}`);
      },
      mouseScroll: async () => {},
      keyboardKey: async (/** @type {string} */ k, /** @type {string} */ p) => {
        localOps.push(`key:${k}:${p}`);
      },
      keyboardType: async () => {},
    };

    const adapter = new DesktopInputAdapter({ backend: mockBackend, elevatedHelper: fakeHelper });

    // Non-elevated batch pins _callAllowElevated=false even if caller passes allowElevated:true on step
    await adapter.runBatch(
      async (api) => {
        await api.mouse({ action: 'down', button: 'left', allowElevated: true });
        await api.mouse({ action: 'move', x: 250, y: 260, allowElevated: true });
        await api.keyboard({ action: 'down', key: 'shift', allowElevated: true });
        await api.keyboard({ action: 'press', key: 'a', allowElevated: true });
        await api.keyboard({ action: 'up', key: 'shift', allowElevated: true });
        await api.mouse({ action: 'up', button: 'left', allowElevated: true });
      },
      { allowElevated: false }
    );
    assert.equal(rpcOps.length, 0, 'elevated pipe must not be called inside non-elevated batch');
    // No premature btn:left:up or key:shift:up between down and up!
    assert.deepEqual(localOps, [
      'btn:left:down',
      'move:250,260',
      'key:shift:down',
      'key:a:down',
      'key:a:up',
      'key:shift:up',
      'btn:left:up',
    ]);

    // Outer finally releases still-held key/button when batch completes without explicit up
    localOps.length = 0;
    await adapter.runBatch(
      async (api) => {
        await api.mouse({ action: 'down', button: 'right' });
        await api.keyboard({ action: 'down', key: 'ctrl' });
      },
      { allowElevated: false }
    );
    assert.ok(localOps.includes('btn:right:up'));
    assert.ok(localOps.includes('key:ctrl:up'));

    // Step error inside batch still releases held keys/buttons
    localOps.length = 0;
    await adapter.runBatch(
      async (api) => {
        await api.mouse({ action: 'down', button: 'left' });
        await assert.rejects(() => api.keyboard({ action: 'hotkey', modifiers: ['win'], key: 'l' }), /BLOCKED_HOTKEY/);
        assert.ok(localOps.includes('btn:left:up'), 'step error must release held button');
      },
      { allowElevated: false }
    );

    // Elevated keyboardType forwards AbortSignal in 3rd options arg
    const ac = new AbortController();
    await adapter.keyboard({ action: 'type', text: 'abc', delayMs: 5, allowElevated: true, signal: ac.signal });
    const typeIdx = rpcOps.findIndex((op) => op.startsWith('desktop.input.keyboardType:'));
    assert.ok(typeIdx >= 0);
    assert.ok(rpcOpts[typeIdx]?.signal instanceof AbortSignal);

    // Pre-aborted signal rejects before issuing RPC
    const rpcCountBefore = rpcOps.length;
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        adapter.keyboard({ action: 'type', text: 'nope', delayMs: 5, allowElevated: true, signal: preAborted.signal }),
      /abort/i
    );
    assert.equal(rpcOps.length, rpcCountBefore);

    activeElevated = false;
  });

  it('uses virtualBounds.left/top for negative-origin corner failsafe and takeover checks', async () => {
    const vb = { left: -1920, top: -100, width: 3840, height: 1180 };
    let cur = { x: 0, y: 0 };
    const mockBackend = {
      name: 'mock',
      getCursorPosition: async () => ({ x: cur.x, y: cur.y, virtualBounds: vb }),
      mouseMove: async (/** @type {number} */ nx, /** @type {number} */ ny) => {
        cur = { x: nx, y: ny };
      },
      mouseButton: async () => {},
      mouseScroll: async () => {},
      keyboardKey: async () => {},
      keyboardType: async () => {},
    };
    const adapter = new DesktopInputAdapter({ backend: mockBackend, dragStepDelayMs: 0 });

    // (0, 0) is NOT the virtual desktop origin when left=-1920, top=-100
    const res = await adapter.mouse({ action: 'move', x: 50, y: 50 });
    assert.equal(res.x, 50);

    // (-1918, -98) IS within corner failsafe of (-1920, -100)
    cur = { x: -1918, y: -98 };
    await assert.rejects(() => adapter.mouse({ action: 'move', x: 50, y: 50 }), /FAILSAFE_CORNER/);

    // Takeover check triggers at negative-origin corner (-1920, -100)
    cur = { x: -1920, y: -100 };
    await assert.rejects(() => adapter._checkTakeover(-1910, -90), /PHYSICAL_TAKEOVER.*-1920.*-100/);
  });

  it('rejects partial x/y pairs, partial toX/toY pairs, and unknown kind/action in validateBatchSteps', () => {
    assert.throws(() => validateBatchSteps([{ kind: 'mouse', action: 'click', x: 100 }]), /both x and y/i);
    assert.throws(() => validateBatchSteps([{ kind: 'mouse', action: 'click', y: 100 }]), /both x and y/i);
    assert.throws(
      () => validateBatchSteps([{ kind: 'mouse', action: 'drag', x: 1, y: 2, toX: 3 }]),
      /both toX and toY/i
    );
    assert.throws(() => validateBatchSteps([{ kind: 'unknown_kind', action: 'click' }]), /unsupported kind/i);
    assert.throws(() => validateBatchSteps([{ kind: 'mouse', action: 'teleport' }]), /unsupported mouse action/i);
    assert.throws(
      () => validateBatchSteps([{ kind: 'keyboard', action: 'mash', key: 'a' }]),
      /unsupported keyboard action/i
    );
  });

  it('normalizes cmd/super aliases across Win32, Darwin, and X11, and keeps Win32 surrogate pairs atomic & abortable', async () => {
    assert.equal(resolveWin32Vk('cmd'), 0x5b);
    assert.equal(resolveX11Keysym('cmd'), 0xffeb);
    assert.equal(resolveDarwinKeycode('super'), 55);

    // Non-BMP surrogate pair in buildWin32TypeEvents emits 4 events (high down/up + low down/up)
    const emojiEvents = buildWin32TypeEvents('😀');
    assert.equal(emojiEvents.length, 4);
    assert.equal(emojiEvents[0].ki.wScan, '😀'.charCodeAt(0));
    assert.equal(emojiEvents[2].ki.wScan, '😀'.charCodeAt(1));

    // keyboardType sends each code point atomically in a single SendInput batch
    /** @type {number[]} */
    const batchSizes = [];
    const win32 = createWin32InputBackend({
      bindings: {
        ensureDpiAware: () => {},
        getCursorPos: () => ({ x: 0, y: 0 }),
        setCursorPos: () => true,
        getVirtualBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
        sendInput: (inputs) => {
          batchSizes.push(inputs.length);
          return inputs.length;
        },
      },
    });
    await win32.keyboardType('a😀b', 0);
    assert.deepEqual(batchSizes, [2, 4, 2]);

    // keyboardType honors AbortSignal during delay sleep
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    const t0 = Date.now();
    await assert.rejects(() => win32.keyboardType('ab', 500, ac.signal), /abort/i);
    assert.ok(Date.now() - t0 < 250);
  });

  it('supports Darwin multi-display union bounds and CGEventSourceKeyState isEscapeKeyDown with graceful fallback', async () => {
    let escPressed = true;
    const fakeKoffi = {
      struct: (/** @type {string} */ name, /** @type {unknown} */ def) => ({ name, def }),
      load: (/** @type {string} */ lib) => ({
        func: (/** @type {string} */ sig) => {
          const fnName = sig.split('(')[0].trim().split(/\s+/).pop() || sig;
          return (/** @type {unknown[]} */ ...args) => {
            if (fnName === 'CGGetActiveDisplayList') {
              const ids = /** @type {Uint32Array} */ (args[1]);
              const count = /** @type {number[]} */ (args[2]);
              ids[0] = 1;
              ids[1] = 2;
              count[0] = 2;
              return 0;
            }
            if (fnName === 'CGDisplayBounds') {
              return args[0] === 1
                ? { origin: { x: 0, y: 0 }, size: { width: 1440, height: 900 } }
                : { origin: { x: -1280, y: -100 }, size: { width: 1280, height: 720 } };
            }
            if (fnName === 'CGDisplayCopyDisplayMode') return { mode: 1 };
            if (fnName === 'CGDisplayModeGetPixelWidth') return 2880;
            if (fnName === 'CGDisplayModeGetWidth') return 1440;
            if (fnName === 'CGEventCreate') return { ev: 1 };
            if (fnName === 'CGEventGetLocation') return { x: 100, y: 200 };
            if (fnName === 'CGEventSourceKeyState') {
              return args[0] === 1 && args[1] === 53 ? escPressed : false;
            }
            if (lib.includes('Carbon') && fnName === 'IsSecureEventInputEnabled') return false;
            return 0;
          };
        },
      }),
    };

    const backend = createDarwinInputBackend({ loadKoffiFn: async () => fakeKoffi });
    const pos = await backend.getCursorPosition();
    // Union of [-1280..-100, 1280x720] and [0..0, 1440x900] => (-1280, -100, 2720, 1000), scaled by 2x
    assert.deepEqual(pos.virtualBounds, { left: -2560, top: -200, width: 5440, height: 2000 });
    assert.equal(await backend.isEscapeKeyDown?.(), true);
    escPressed = false;
    assert.equal(await backend.isEscapeKeyDown?.(), false);

    // Graceful false when koffi fails to load
    const broken = createDarwinInputBackend({
      loadKoffiFn: async () => {
        throw new Error('no koffi');
      },
    });
    assert.equal(await broken.isEscapeKeyDown?.(), false);
  });

  it('supports X11 XQueryKeymap isEscapeKeyDown and throws UNMAPPED_KEYSYM instead of dropping chars', async () => {
    const escKeycode = 9; // byte 1, bit 1
    let escDown = true;
    /** @type {Array<{ kc: number, isPress: number }>} */
    const sentKeys = [];
    const fakeKoffi = {
      load: () => ({
        func: (/** @type {string} */ sig) => {
          const fnName = sig.split('(')[0].trim().split(/\s+/).pop() || sig;
          return (/** @type {unknown[]} */ ...args) => {
            if (fnName === 'XOpenDisplay') return { dpy: 1 };
            if (fnName === 'XDefaultScreen') return 0;
            if (fnName === 'XDefaultRootWindow') return 1;
            if (fnName === 'XKeysymToKeycode') {
              const sym = Number(args[1]);
              if (sym === 0xff1b) return escKeycode;
              if (sym === X11_KEYSYM_MAP.shift) return 50;
              if (sym === 'a'.charCodeAt(0)) return 38;
              return 0; // unmapped!
            }
            if (fnName === 'XQueryKeymap') {
              const vec = /** @type {Uint8Array} */ (args[1]);
              if (escDown) vec[escKeycode >> 3] |= 1 << (escKeycode & 7);
              return 1;
            }
            if (fnName === 'XTestFakeKeyEvent') {
              sentKeys.push({ kc: Number(args[1]), isPress: Number(args[2]) });
              return 1;
            }
            return 0;
          };
        },
      }),
    };

    const backend = createX11InputBackend({ env: { DISPLAY: ':0' }, loadKoffiFn: async () => fakeKoffi });
    assert.equal(await backend.isEscapeKeyDown?.(), true);
    escDown = false;
    assert.equal(await backend.isEscapeKeyDown?.(), false);

    // Mapped key works
    await backend.keyboardKey('a', 'down');
    assert.equal(sentKeys[0].kc, 38);

    // Unmapped Unicode char throws UNMAPPED_KEYSYM instead of silently dropping
    await assert.rejects(() => backend.keyboardType('é', 0), /UNMAPPED_KEYSYM/);

    // Unmapped shifted char throws AND still releases Shift_L
    sentKeys.length = 0;
    await assert.rejects(() => backend.keyboardType('Z', 0), /UNMAPPED_KEYSYM/);
    assert.deepEqual(sentKeys, [
      { kc: 50, isPress: 1 },
      { kc: 50, isPress: 0 },
    ]);

    // Graceful false when DISPLAY is unset / X11 unavailable
    const noDisplay = createX11InputBackend({ env: {} });
    assert.equal(await noDisplay.isEscapeKeyDown?.(), false);
  });

  it('supports co-driving soft pause/resume and USER_TOOK_OVER yield', async () => {
    let curX = 200;
    let curY = 200;
    let escDown = false;
    /** @type {string[]} */
    const hudStates = [];
    const backend = {
      name: 'mock-codrive',
      async getCursorPosition() {
        return { x: curX, y: curY, virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 } };
      },
      async mouseMove(/** @type {number} */ x, /** @type {number} */ y) {
        curX = x;
        curY = y;
      },
      async mouseButton() {},
      async mouseScroll() {},
      async keyboardKey() {},
      async keyboardType() {},
      async isEscapeKeyDown() {
        return escDown;
      },
    };
    const adapter = new DesktopInputAdapter({ backend });
    adapter.setHudController({
      setState(st) {
        hudStates.push(st);
      },
    });
    adapter.setSafetyConfig({
      coDrivePauseOnHuman: true,
      coDriveResumeIdleSecs: 0.04,
      coDriveMaxPauseSecs: 0.25,
      coDrivePollIntervalMs: 10,
    });

    // Human drifts cursor 100px away, then stays idle -> resumes cleanly
    curX = 300;
    const res = await adapter._checkTakeover(200, 200);
    assert.equal(res.resumedAfterUserPause, true);
    assert.ok(res.pausedMs >= 20);
    assert.ok(hudStates.includes('paused'));
    assert.equal(hudStates.at(-1), 'active');

    // Continuous human movement exceeds maxPauseSecs -> USER_TOOK_OVER
    adapter.setSafetyConfig({
      coDrivePauseOnHuman: true,
      coDriveResumeIdleSecs: 0.08,
      coDriveMaxPauseSecs: 0.09,
      coDrivePollIntervalMs: 10,
    });
    let calls = 0;
    backend.getCursorPosition = async () => {
      calls += 1;
      return { x: 400 + calls * 20, y: 200, virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 } };
    };
    await assert.rejects(() => adapter._checkTakeover(200, 200), /USER_TOOK_OVER/);

    // ESC pressed during pause -> USER_ESCAPED
    escDown = true;
    await assert.rejects(() => adapter._checkTakeover(200, 200), /USER_ESCAPED/);
  });

  it('supports compound click-and-type, clear_first, submit, terminal Ctrl+Shift+V paste, and clipboard restore in finally', async () => {
    /** @type {string[]} */
    const ops = [];
    let clipVal = 'original-clipboard';
    const backend = {
      name: 'mock-paste',
      async getCursorPosition() {
        return { x: 10, y: 10, virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 } };
      },
      async mouseMove(/** @type {number} */ x, /** @type {number} */ y) {
        ops.push(`move:${x},${y}`);
      },
      async mouseButton(/** @type {string} */ b, /** @type {string} */ p) {
        ops.push(`btn:${b}:${p}`);
      },
      async mouseScroll() {},
      async keyboardKey(/** @type {string} */ k, /** @type {string} */ p) {
        ops.push(`key:${k}:${p}`);
      },
      async keyboardType(/** @type {string} */ txt) {
        ops.push(`type:${txt}`);
      },
      async isEscapeKeyDown() {
        return false;
      },
    };

    // Windows terminal -> Ctrl+Shift+V + clipboard restored
    const winAdapter = new DesktopInputAdapter({
      platform: 'win32',
      backend,
      pasteSettleMs: 5,
      clipboard: {
        readText: async () => clipVal,
        writeText: async (v) => {
          ops.push(`clip:${v}`);
          clipVal = v;
        },
      },
      getActiveWindow: async () => ({ processName: 'WindowsTerminal.exe', title: 'PowerShell' }),
    });

    const res = await winAdapter.keyboard({
      action: 'type',
      x: 200,
      y: 300,
      clearFirst: true,
      submit: true,
      inputMethod: 'auto',
      preserveClipboard: true,
      text: '你好世界 — Unicode payload exceeding paste threshold!',
    });
    assert.equal(res.ok, true);
    assert.equal(res.methodUsed, 'paste');
    assert.equal(res.cleared, true);
    assert.equal(res.submitted, true);
    assert.equal(clipVal, 'original-clipboard', 'clipboard must be restored in finally');
    assert.ok(ops.includes('move:200,300'));
    assert.ok(ops.includes('key:ctrl:down'));
    assert.ok(ops.includes('key:shift:down'));
    assert.ok(ops.includes('key:v:down'));
    assert.ok(ops.includes('key:enter:down'));

    // macOS -> Cmd+V
    ops.length = 0;
    const macAdapter = new DesktopInputAdapter({
      platform: 'darwin',
      backend,
      pasteSettleMs: 0,
      clipboard: {
        readText: async () => 'mac-prev',
        writeText: async (v) => {
          ops.push(`clip:${v}`);
        },
      },
      getActiveWindow: async () => ({ processName: 'Safari', title: 'Docs' }),
    });
    const macRes = await macAdapter.keyboard({
      action: 'type',
      inputMethod: 'paste',
      text: 'hello',
    });
    assert.equal(macRes.methodUsed, 'paste');
    assert.ok(ops.includes('key:cmd:down'));
    assert.ok(ops.includes('clip:mac-prev'));
  });

  it('supports opt-in Linux Wayland input backend (ydotool, wtype fallback, and fail-closed diagnostics)', async () => {
    // 1. Fail closed when allowWaylandInput is false
    const denied = createWaylandInputBackend({ allowWaylandInput: false });
    await assert.rejects(() => denied.mouseMove(10, 20), /UNAVAILABLE.*allowWaylandInput/i);

    // 2. Fail closed when /dev/uinput is unreadable for ydotool
    const noUinput = createWaylandInputBackend({
      allowWaylandInput: true,
      whichFn: async (bin) => bin === 'ydotool',
      isReadableFn: () => false,
    });
    await assert.rejects(() => noUinput.mouseMove(10, 20), /UNAVAILABLE.*uinput.*doctor --json/i);

    // 3. Fail closed when ydotoold socket is missing
    const noSock = createWaylandInputBackend({
      allowWaylandInput: true,
      whichFn: async (bin) => bin === 'ydotool',
      isReadableFn: () => true,
      existsFn: () => false,
      env: {},
    });
    await assert.rejects(() => noSock.mouseMove(10, 20), /UNAVAILABLE.*ydotoold socket/i);

    // 4. Happy-path ydotool pointer + keyboard dispatch
    /** @type {Array<{ file: string, args: string[] }>} */
    const yCalls = [];
    const ydo = createWaylandInputBackend({
      allowWaylandInput: true,
      env: { YDOTOOL_SOCKET: '/tmp/.ydotool_socket' },
      whichFn: async (bin) => bin === 'ydotool',
      isReadableFn: () => true,
      existsFn: (p) => p === '/tmp/.ydotool_socket',
      execFn: async (file, args) => {
        yCalls.push({ file, args });
        return { stdout: '' };
      },
    });
    await ydo.mouseMove(300, 400);
    await ydo.mouseButton('left', 'down');
    await ydo.mouseScroll(-3);
    await ydo.keyboardKey('enter', 'down');
    await ydo.keyboardType('hi');
    assert.deepEqual(yCalls[0], { file: 'ydotool', args: ['mousemove', '--absolute', '-x', '300', '-y', '400'] });
    assert.deepEqual(yCalls[1], { file: 'ydotool', args: ['click', '0x40'] });
    assert.deepEqual(yCalls[2], { file: 'ydotool', args: ['mousemove', '-w', '-x', '0', '-y', '-3'] });
    assert.deepEqual(yCalls[3], { file: 'ydotool', args: ['key', '28:1'] });
    assert.deepEqual(yCalls[4], { file: 'ydotool', args: ['type', '--', 'hi'] });

    // 5. wtype keyboard-only fallback rejects pointer calls cleanly
    /** @type {Array<{ file: string, args: string[] }>} */
    const wCalls = [];
    const wt = createWaylandInputBackend({
      allowWaylandInput: true,
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      whichFn: async (bin) => bin === 'wtype',
      execFn: async (file, args) => {
        wCalls.push({ file, args });
        return { stdout: '' };
      },
    });
    await assert.rejects(() => wt.mouseMove(10, 10), /UNAVAILABLE.*Pointer injection requires ydotool/i);
    await wt.keyboardType('hello wayland');
    assert.deepEqual(wCalls[0], { file: 'wtype', args: ['--', 'hello wayland'] });

    // 6. DesktopInputAdapter selects linux-wayland when WAYLAND_DISPLAY is set and DISPLAY is unset
    const adapter = new DesktopInputAdapter({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      allowWaylandInput: false,
    });
    const pos = await adapter.getCursorPosition();
    assert.equal(pos.backend, 'linux-wayland');
  });
});
