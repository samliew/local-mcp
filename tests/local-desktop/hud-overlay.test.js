// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { DesktopHudController, HUD_STOP_GRACE_MS } from '../../src/local-desktop/hud-overlay.js';
import { renderHudFrameBgra, renderHudFrameDirtyRects } from '../../src/local-desktop/hud-worker.js';

describe('DesktopHudController hardening', () => {
  it('never clears escaped state on start() or notifyActivity() until explicit resetEscape()', () => {
    /** @type {Array<{ workerData?: Record<string, unknown> }>} */
    const spawns = [];
    /** @type {any} */
    let activeWorker = null;
    /** @type {Array<Record<string, unknown>>} */
    const sent = [];

    const hud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      idleHideMs: 5_000,
      workerFactory: (_url, opts) => {
        spawns.push(opts);
        const ee = new EventEmitter();
        activeWorker = Object.assign(ee, {
          postMessage: (/** @type {Record<string, unknown>} */ msg) => sent.push(msg),
          terminate: async () => {},
        });
        return activeWorker;
      },
    });

    assert.equal(hud.start(), true);
    assert.equal(spawns.length, 1);

    activeWorker.emit('message', { type: 'escaped' });
    assert.equal(hud.isEscaped(), true);
    assert.equal(hud.getStatus().active, false);

    // Calling start() or notifyActivity() while escaped must NOT clear _escaped or respawn worker
    assert.equal(hud.start(), false);
    assert.equal(hud.isEscaped(), true);
    assert.equal(spawns.length, 1);

    hud.notifyActivity({ kind: 'mouse', action: 'click' });
    assert.equal(hud.isEscaped(), true);
    assert.equal(spawns.length, 1);
    assert.equal(sent.length, 0);

    // Explicit resetEscape() allows a brand-new user-approved turn to start the overlay
    hud.resetEscape();
    assert.equal(hud.isEscaped(), false);
    assert.equal(hud.start(), true);
    assert.equal(spawns.length, 2);
    hud.stop();
  });

  it('passes virtual desktop bounds from options, provider, inputAdapter, or explicit start() into workerData', () => {
    /** @type {Array<Record<string, unknown> | undefined>} */
    const workerDatas = [];
    const makeFactory =
      () => (/** @type {URL} */ _url, /** @type {{ workerData?: Record<string, unknown> }} */ opts) => {
        workerDatas.push(opts.workerData);
        const ee = new EventEmitter();
        return Object.assign(ee, {
          postMessage: () => {},
          terminate: async () => {},
        });
      };

    // 1. Default zero bounds (lets hud-worker.js query Win32 SM_*VIRTUALSCREEN)
    const hudDefault = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      workerFactory: makeFactory(),
    });
    assert.equal(hudDefault.start(), true);
    assert.deepEqual(workerDatas[0], { left: 0, top: 0, width: 0, height: 0 });
    hudDefault.stop();

    // 2. Options bounds (multi-monitor with negative origin)
    const hudBounds = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      bounds: { left: -1920, top: 0, width: 3840, height: 1080 },
      workerFactory: makeFactory(),
    });
    assert.equal(hudBounds.start(), true);
    assert.deepEqual(workerDatas[1], { left: -1920, top: 0, width: 3840, height: 1080 });
    hudBounds.stop();

    // 3. inputAdapter.getVirtualBounds()
    const hudAdapter = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      inputAdapter: {
        getVirtualBounds: () => ({ left: 0, top: -1080, width: 2560, height: 2520 }),
      },
      workerFactory: makeFactory(),
    });
    assert.equal(hudAdapter.start(), true);
    assert.deepEqual(workerDatas[2], { left: 0, top: -1080, width: 2560, height: 2520 });
    hudAdapter.stop();

    // 4. Explicit start(bounds) overrides provider/defaults
    const hudOverride = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      bounds: { left: 0, top: 0, width: 1280, height: 720 },
      getBounds: () => ({ left: 10, top: 20, width: 1920, height: 1080 }),
      workerFactory: makeFactory(),
    });
    assert.equal(hudOverride.start({ left: -2560, top: 0, width: 5120, height: 1440 }), true);
    assert.deepEqual(workerDatas[3], { left: -2560, top: 0, width: 5120, height: 1440 });
    hudOverride.stop();
  });

  it('does not call unref() on stop() graceTimer (Node 22 awaited timer rule)', () => {
    const origSetTimeout = globalThis.setTimeout;
    let graceUnrefCalled = false;
    let capturedDelay = -1;
    /** @type {any} */
    let activeWorker = null;

    globalThis.setTimeout = /** @type {any} */ (
      (/** @type {(...a: any[]) => void} */ fn, /** @type {number} */ delay, /** @type {any[]} */ ...args) => {
        const timer = origSetTimeout(fn, delay, ...args);
        if (delay === HUD_STOP_GRACE_MS) {
          capturedDelay = delay;
          const origUnref = timer.unref?.bind(timer);
          timer.unref = () => {
            graceUnrefCalled = true;
            return origUnref ? origUnref() : timer;
          };
        }
        return timer;
      }
    );

    try {
      const hud = new DesktopHudController({
        enabled: true,
        platform: 'win32',
        idleHideMs: 5_000,
        workerFactory: () => {
          const ee = new EventEmitter();
          activeWorker = Object.assign(ee, {
            postMessage: () => {},
            terminate: async () => {},
          });
          return activeWorker;
        },
      });
      assert.equal(hud.start(), true);
      hud.stop();
      assert.equal(capturedDelay, HUD_STOP_GRACE_MS);
      assert.equal(graceUnrefCalled, false);
      activeWorker.emit('message', { type: 'stopped' });
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe('hud-worker dirty-rect rendering', () => {
  it('matches full renderHudFrameBgra pixel-for-pixel across cursor moves, border/pill overlap, and pulse toggles', () => {
    const w = 400;
    const h = 220;
    const incremental = new Uint8Array(w * h * 4);
    const reference = new Uint8Array(w * h * 4);

    /** @type {Array<{ cursorX: number, cursorY: number, pulseActive: boolean, bannerText?: string }>} */
    const sequence = [
      { cursorX: 200, cursorY: 120, pulseActive: false },
      { cursorX: 340, cursorY: 180, pulseActive: false }, // interior disjoint move
      { cursorX: 348, cursorY: 182, pulseActive: false }, // overlapping cursor move
      { cursorX: 2, cursorY: 2, pulseActive: false }, // overlaps top-left border
      { cursorX: 200, cursorY: 20, pulseActive: false }, // overlaps banner pill
      { cursorX: 200, cursorY: 20, pulseActive: true }, // pulse turns on while over pill
      { cursorX: 260, cursorY: 140, pulseActive: true }, // move away from pill while pulsing
      { cursorX: 260, cursorY: 140, pulseActive: false }, // pulse turns off
    ];

    /** @type {any} */
    let prev = null;
    for (let i = 0; i < sequence.length; i += 1) {
      const next = sequence[i];
      const dirty = renderHudFrameDirtyRects(incremental, w, h, prev, next);
      renderHudFrameBgra(reference, w, h, next);
      assert.deepEqual(incremental, reference, `frame mismatch at step ${i}`);
      assert.ok(dirty.length > 0, `expected dirty rects at step ${i}`);
      if (i === 1) {
        // Non-overlapping cursor move must return two tiny disjoint rects, not the whole frame
        assert.equal(dirty.length, 2);
        const totalDirtyPx = dirty.reduce((sum, r) => sum + (r.right - r.left) * (r.bottom - r.top), 0);
        assert.ok(totalDirtyPx < w * h * 0.1, `dirty area should be tiny, got ${totalDirtyPx} / ${w * h}`);
      }
      prev = next;
    }

    // Verify pixels outside dirty rects are completely untouched
    const sentinelIdx = (150 * w + 50) * 4;
    incremental[sentinelIdx + 3] = 77;
    const dirty = renderHudFrameDirtyRects(
      incremental,
      w,
      h,
      { cursorX: 260, cursorY: 140, pulseActive: false },
      { cursorX: 300, cursorY: 140, pulseActive: false }
    );
    assert.ok(dirty.every((r) => !(50 >= r.left && 50 < r.right && 150 >= r.top && 150 < r.bottom)));
    assert.equal(incremental[sentinelIdx + 3], 77);
  });

  it('renders 4 co-driving HUD visual states and click ripple dirty rects', () => {
    const w = 320;
    const h = 180;
    const states = /** @type {const} */ (['active', 'paused', 'aborted', 'done']);
    const frames = states.map((hudState) => {
      const buf = new Uint8Array(w * h * 4);
      renderHudFrameBgra(buf, w, h, { cursorX: 160, cursorY: 90, pulseActive: true, rippleActive: true, hudState });
      return buf;
    });
    // Each visual state produces a distinct top-left border colour
    const borderRgb = frames.map((buf) => `${buf[2]},${buf[1]},${buf[0]}`);
    assert.equal(new Set(borderRgb).size, 4);

    // State transition triggers full dirty redraw; ripple transition stays incremental
    const inc = new Uint8Array(w * h * 4);
    const ref = new Uint8Array(w * h * 4);
    const d1 = renderHudFrameDirtyRects(inc, w, h, null, { cursorX: 100, cursorY: 90, hudState: 'active' });
    assert.equal(d1.length, 1);
    const d2 = renderHudFrameDirtyRects(
      inc,
      w,
      h,
      { cursorX: 100, cursorY: 90, hudState: 'active' },
      { cursorX: 100, cursorY: 90, hudState: 'active', rippleActive: true }
    );
    renderHudFrameBgra(ref, w, h, { cursorX: 100, cursorY: 90, hudState: 'active', rippleActive: true });
    assert.deepEqual(inc, ref);
    assert.ok(d2.length >= 1);
    const d3 = renderHudFrameDirtyRects(
      inc,
      w,
      h,
      { cursorX: 100, cursorY: 90, hudState: 'active', rippleActive: true },
      { cursorX: 100, cursorY: 90, hudState: 'paused', bannerText: 'PAUSED - HUMAN CONTROL 12S' }
    );
    assert.deepEqual(d3, [{ left: 0, top: 0, right: w, bottom: h }]);
  });

  it('tracks 4-state co-driving transitions via DesktopHudController.setState', () => {
    /** @type {Array<Record<string, unknown>>} */
    const posted = [];
    const hud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      workerFactory: () => ({
        on() {},
        postMessage(/** @type {Record<string, unknown>} */ msg) {
          posted.push(msg);
        },
        terminate() {
          return Promise.resolve(0);
        },
      }),
    });
    hud.setState('active');
    assert.equal(hud.getStatus().state, 'active');
    hud.setState('paused', { remainingSecs: 10 });
    assert.equal(hud.getStatus().state, 'paused');
    assert.equal(hud.getStatus().pausedSecondsRemaining, 10);
    hud.setState('done');
    assert.equal(hud.getStatus().state, 'done');
    hud.setState('aborted');
    assert.equal(hud.getStatus().state, 'aborted');
    assert.equal(hud.isEscaped(), true);
    hud.resetEscape();
    assert.equal(hud.getStatus().state, 'idle');
    hud.stop();
    assert.ok(posted.some((m) => m.type === 'state' && m.hudState === 'paused'));
    assert.ok(posted.some((m) => m.type === 'state' && m.hudState === 'done'));
  });
});
