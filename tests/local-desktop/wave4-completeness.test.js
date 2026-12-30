// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DesktopInputAdapter, MAX_SCROLL_NOTCHES } from '../../src/local-desktop/input-adapter.js';
import { createDesktopInputTools } from '../../src/local-desktop/input-tools.js';

describe('local-desktop wave4 completeness', () => {
  it('supports deltaX horizontal scroll in DesktopInputAdapter and clamps bounds', async () => {
    /** @type {any[]} */
    const calls = [];
    const adapter = new DesktopInputAdapter({
      backend: {
        name: 'mock',
        async mouseMove(x, y) {
          calls.push(['move', x, y]);
        },
        async mouseButton() {},
        mouseScroll: /** @type {any} */ (
          async (/** @type {number} */ deltaY, /** @type {number | undefined} */ deltaX) => {
            calls.push(['scroll', deltaY, deltaX]);
          }
        ),
        async keyboardKey() {},
        async keyboardType() {},
        async getCursorPosition() {
          return { x: 100, y: 100, virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 } };
        },
      },
    });

    const res = /** @type {any} */ (await adapter.mouse({ action: 'scroll', deltaY: 2, deltaX: 999 }));
    assert.equal(res.ok, true);
    assert.equal(res.deltaY, 2);
    assert.equal(res.deltaX, MAX_SCROLL_NOTCHES);
    assert.deepEqual(calls, [['scroll', 2, MAX_SCROLL_NOTCHES]]);

    calls.length = 0;
    const vertOnly = /** @type {any} */ (await adapter.mouse({ action: 'scroll', deltaY: -3 }));
    assert.equal(vertOnly.deltaY, -3);
    assert.equal('deltaX' in vertOnly, false);
    assert.deepEqual(calls, [['scroll', -3, undefined]]);
  });

  it('validates deltaX on desktop_mouse and desktop_batch zod schemas', () => {
    const tools = createDesktopInputTools({
      getAdapter: () => /** @type {any} */ ({}),
    });
    const mouse = tools.find((t) => t.name === 'desktop_mouse');
    assert.ok(mouse?.zodSchema);
    const ok = /** @type {any} */ (mouse.zodSchema.parse({ action: 'scroll', deltaY: 0, deltaX: -4 }));
    assert.equal(ok.deltaX, -4);

    const batch = tools.find((t) => t.name === 'desktop_input_batch');
    assert.ok(batch?.zodSchema);
    const okBatch = /** @type {any} */ (
      batch.zodSchema.parse({ steps: [{ kind: 'mouse', action: 'scroll', deltaX: 5 }] })
    );
    assert.equal(okBatch.steps[0].deltaX, 5);
  });
});
