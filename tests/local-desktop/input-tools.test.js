// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DesktopInputAdapter } from '../../src/local-desktop/input-adapter.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';

function createMockBackend() {
  let x = 100;
  let y = 100;
  /** @type {string[]} */
  const events = [];
  return {
    events,
    setPos: (/** @type {number} */ nx, /** @type {number} */ ny) => {
      x = nx;
      y = ny;
    },
    backend: {
      name: 'mock-input',
      getCursorPosition: async () => ({
        x,
        y,
        virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 },
      }),
      mouseMove: async (/** @type {number} */ nx, /** @type {number} */ ny) => {
        x = nx;
        y = ny;
        events.push(`move:${nx},${ny}`);
      },
      mouseButton: async (/** @type {'left' | 'right' | 'middle'} */ b, /** @type {'down' | 'up'} */ p) => {
        events.push(`btn:${b}:${p}`);
      },
      mouseScroll: async (/** @type {number} */ n) => {
        events.push(`scroll:${n}`);
      },
      keyboardKey: async (/** @type {string} */ k, /** @type {'down' | 'up'} */ p) => {
        events.push(`key:${k}:${p}`);
      },
      keyboardType: async (/** @type {string} */ t) => {
        events.push(`type:${t}`);
      },
    },
  };
}

describe('LocalDesktopService input tools, visibility, redaction, and TOCTOU', () => {
  it('hides mutating input tools when allowDesktopInput is OFF and exposes desktop_cursor_position', async () => {
    const mock = createMockBackend();
    const svc = new LocalDesktopService({
      allowDesktopInput: false,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
    });

    const visibleOff = svc.listActiveTools(['desktop:read', 'desktop:write']).map((t) => t.name);
    assert.ok(visibleOff.includes('desktop_cursor_position'));
    assert.ok(!visibleOff.includes('desktop_mouse'));
    assert.ok(!visibleOff.includes('desktop_keyboard'));
    assert.ok(!visibleOff.includes('desktop_input_batch'));

    const cursorRes = /** @type {Record<string, unknown>} */ (
      await svc.callTool('desktop_cursor_position', {}, { grantedScopes: ['desktop:read'] })
    );
    assert.equal(cursorRes.x, 100);
    assert.equal(cursorRes.backend, 'mock-input');

    // Enabling allowDesktopInput exposes all 3 mutating tools
    svc.allowDesktopInput = true;
    const visibleOn = svc.listActiveTools(['desktop:read', 'desktop:write']).map((t) => t.name);
    assert.ok(visibleOn.includes('desktop_mouse'));
    assert.ok(visibleOn.includes('desktop_keyboard'));
    assert.ok(visibleOn.includes('desktop_input_batch'));
  });

  it('redacts typed text in _sanitizeAuditArgs for both desktop_keyboard and desktop_input_batch', () => {
    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      inputAdapter: new DesktopInputAdapter({ backend: createMockBackend().backend }),
    });

    const kbClean = svc._sanitizeAuditArgs('desktop_keyboard', { action: 'type', text: 'SuperSecret123!' });
    assert.match(String(kbClean.text), /REDACTED_TYPED_TEXT/);
    assert.ok(!String(kbClean.text).includes('SuperSecret123'));

    const origSteps = [
      { kind: 'mouse', action: 'click', x: 10, y: 20 },
      { kind: 'keyboard', action: 'type', text: 'MyPassword999' },
    ];
    const batchClean = svc._sanitizeAuditArgs('desktop_input_batch', { steps: origSteps });
    const cleanSteps = /** @type {Array<Record<string, unknown>>} */ (batchClean.steps);
    assert.match(String(cleanSteps[1].text), /REDACTED_TYPED_TEXT/);
    // Must not mutate original caller array
    assert.equal(origSteps[1].text, 'MyPassword999');
  });

  it('executes desktop_mouse, desktop_keyboard, and desktop_input_batch with approval & ADMINISTRATOR badge', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    const fakeHelper = /** @type {any} */ ({
      getStatus: () => ({ active: true, method: 'direct' }),
      hasCapability: (/** @type {string} */ cap) => cap === 'desktop.input',
    });

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowElevated: true,
      elevatedHelper: fakeHelper,
      approvalQueue: aq,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend, elevatedHelper: fakeHelper }),
    });

    /** @type {Array<Record<string, unknown>>} */
    const requested = [];
    aq.on('requested', (item) => {
      requested.push(item);
      aq.decide(item.id, true);
    });

    const res = /** @type {Record<string, unknown>} */ (
      await svc.callTool(
        'desktop_input_batch',
        {
          steps: [
            { kind: 'mouse', action: 'click', x: 250, y: 350 },
            { kind: 'wait', ms: 5 },
            { kind: 'keyboard', action: 'type', text: 'secret-text' },
          ],
        },
        { grantedScopes: ['desktop:write'] }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(res.completed, 3);
    assert.equal(requested.length, 1);
    assert.equal(requested[0].elevated, true);
    assert.equal(requested[0].badge, 'ADMINISTRATOR');
    assert.equal(requested[0].grantable, false);
    assert.ok(!String(requested[0].argsSummary).includes('secret-text'));
  });

  it('enforces post-approval TOCTOU re-check when allowDesktopInput is disabled mid-wait', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      approvalQueue: aq,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
    });

    aq.on('requested', (item) => {
      svc.allowDesktopInput = false;
      aq.decide(item.id, true);
    });

    await assert.rejects(
      () => svc.callTool('desktop_mouse', { action: 'click', x: 50, y: 50 }, { grantedScopes: ['desktop:write'] }),
      /Desktop input was disabled while awaiting approval/i
    );
  });
});
