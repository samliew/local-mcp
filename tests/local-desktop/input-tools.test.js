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
      await svc.callTool('desktop_cursor_position', {}, { scopes: ['desktop:read'] })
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
        { scopes: ['desktop:write'] }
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
      () => svc.callTool('desktop_mouse', { action: 'click', x: 50, y: 50 }, { scopes: ['desktop:write'] }),
      /Desktop input was disabled while awaiting approval/i
    );
  });

  it('covers gate denials, TOCTOU flips, direct mouse/keyboard calls, and mid-batch policy/abort guards', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      approvalQueue: aq,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
    });

    // Direct desktop_mouse and desktop_keyboard with approval
    aq.on('requested', (item) => aq.decide(item.id, true));
    const mRes = /** @type {Record<string, unknown>} */ (
      await svc.callTool(
        'desktop_mouse',
        { action: 'click', x: 10, y: 20, button: 'right', coordinateSpace: 'screen' },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(mRes.ok, true);
    const kRes = /** @type {Record<string, unknown>} */ (
      await svc.callTool(
        'desktop_keyboard',
        { action: 'hotkey', key: 'c', modifiers: ['ctrl'] },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(kRes.ok, true);

    // Gate: Read-Only before approval
    svc.readOnly = true;
    await assert.rejects(
      () => svc.callTool('desktop_mouse', { action: 'click', x: 1, y: 2 }, { scopes: ['desktop:write'] }),
      /Read-Only/i
    );
    svc.readOnly = false;

    // Gate: approval denied
    const aqDeny = new ApprovalQueue();
    aqDeny.on('requested', (item) => aqDeny.decide(item.id, false, 'operator denied'));
    const svcDeny = new LocalDesktopService({
      allowDesktopInput: true,
      approvalQueue: aqDeny,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
    });
    await assert.rejects(
      () => svcDeny.callTool('desktop_keyboard', { action: 'press', key: 'enter' }, { scopes: ['desktop:write'] }),
      /Approval denied/i
    );

    // Gate: TOCTOU Read-Only flipped mid-wait
    const aqRo = new ApprovalQueue();
    const svcRo = new LocalDesktopService({
      allowDesktopInput: true,
      approvalQueue: aqRo,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
    });
    aqRo.on('requested', (item) => {
      svcRo.readOnly = true;
      aqRo.decide(item.id, true);
    });
    await assert.rejects(
      () => svcRo.callTool('desktop_mouse', { action: 'move', x: 5, y: 5 }, { scopes: ['desktop:write'] }),
      /Read-Only mode was enabled while awaiting approval/i
    );

    // Gate: TOCTOU allowElevated flipped mid-wait
    const fakeHelper = /** @type {any} */ ({
      getStatus: () => ({ active: true, method: 'direct' }),
      hasCapability: (/** @type {string} */ cap) => cap === 'desktop.input',
    });
    const aqElev = new ApprovalQueue();
    const svcElev = new LocalDesktopService({
      allowDesktopInput: true,
      allowElevated: true,
      elevatedHelper: fakeHelper,
      approvalQueue: aqElev,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend, elevatedHelper: fakeHelper }),
    });
    aqElev.on('requested', (item) => {
      svcElev.allowElevated = false;
      aqElev.decide(item.id, true);
    });
    await assert.rejects(
      () => svcElev.callTool('desktop_mouse', { action: 'move', x: 5, y: 5 }, { scopes: ['desktop:write'] }),
      /Elevated Access was disabled while awaiting approval/i
    );

    // Mid-batch allowElevated revoke halts remaining steps (CODE-06)
    const aqBatchElev = new ApprovalQueue();
    const mockBatchElev = createMockBackend();
    const svcBatchElev = new LocalDesktopService({
      allowDesktopInput: true,
      allowElevated: true,
      elevatedHelper: fakeHelper,
      approvalQueue: aqBatchElev,
      inputAdapter: new DesktopInputAdapter({ backend: mockBatchElev.backend, elevatedHelper: fakeHelper }),
    });
    aqBatchElev.on('requested', (item) => aqBatchElev.decide(item.id, true));
    const origMoveElev = mockBatchElev.backend.mouseMove;
    mockBatchElev.backend.mouseMove = async (nx, ny) => {
      await origMoveElev(nx, ny);
      svcBatchElev.allowElevated = false;
    };
    const batchElevRes = /** @type {Record<string, any>} */ (
      await svcBatchElev.callTool(
        'desktop_input_batch',
        {
          steps: [
            { kind: 'mouse', action: 'move', x: 10, y: 10 },
            { kind: 'mouse', action: 'move', x: 20, y: 20 },
          ],
        },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(batchElevRes.ok, false);
    assert.equal(batchElevRes.results?.[0]?.ok, true);
    assert.equal(batchElevRes.results?.[1]?.ok, false);
    assert.match(String(batchElevRes.results?.[1]?.error || ''), /revoked input permission mid-batch/i);

    // Mid-batch policy revoke halts remaining steps
    const aqBatch = new ApprovalQueue();
    const mockBatch = createMockBackend();
    const svcBatch = new LocalDesktopService({
      allowDesktopInput: true,
      approvalQueue: aqBatch,
      inputAdapter: new DesktopInputAdapter({ backend: mockBatch.backend }),
    });
    aqBatch.on('requested', (item) => aqBatch.decide(item.id, true));
    const origMove = mockBatch.backend.mouseMove;
    mockBatch.backend.mouseMove = async (nx, ny) => {
      await origMove(nx, ny);
      svcBatch.allowDesktopInput = false;
    };
    const revokedRes = /** @type {any} */ (
      await svcBatch.callTool(
        'desktop_input_batch',
        {
          steps: [
            { kind: 'mouse', action: 'move', x: 30, y: 40 },
            { kind: 'keyboard', action: 'press', key: 'enter' },
          ],
        },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(revokedRes.ok, false);
    assert.match(String(revokedRes.results[1].error), /revoked input permission mid-batch/i);

    // Mid-batch abort signal halts remaining steps
    svcBatch.allowDesktopInput = true;
    const ac = new AbortController();
    mockBatch.backend.mouseMove = async (nx, ny) => {
      await origMove(nx, ny);
      ac.abort();
    };
    await assert.rejects(
      () =>
        svcBatch.callTool(
          'desktop_input_batch',
          {
            steps: [
              { kind: 'mouse', action: 'move', x: 10, y: 10 },
              { kind: 'wait', ms: 50 },
            ],
          },
          { scopes: ['desktop:write'] },
          { signal: ac.signal }
        ),
      /cancelled|abort/i
    );
    mockBatch.backend.mouseMove = origMove;

    // stopOnError: false continues past non-kill-switch error
    mockBatch.backend.keyboardKey = async () => {
      throw new Error('transient key failure');
    };
    const contRes = /** @type {any} */ (
      await svcBatch.callTool(
        'desktop_input_batch',
        {
          stopOnError: false,
          steps: [
            { kind: 'keyboard', action: 'press', key: 'a' },
            { kind: 'wait', ms: 5 },
          ],
        },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(contRes.ok, false);
    assert.equal(contRes.completed, 1);
    assert.equal(contRes.failed, 1);
  });

  it('enforces pre-flight batch validation and supports postScreenshot on desktop_input_batch', async () => {
    const mock = createMockBackend();
    const adapter = new DesktopInputAdapter({ backend: mock.backend, dragStepDelayMs: 0 });
    const { default: sharp } = await import('sharp');
    const pngBuf = await sharp({
      create: { width: 320, height: 180, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalRequired: false,
      inputAdapter: adapter,
      providers: {
        screenshot: {
          listDisplays: async () => [{ id: '0', name: 'Main', left: 0, top: 0, width: 320, height: 180, dpiScale: 1 }],
          capture: async () => pngBuf,
        },
        clipboard: { read: async () => '', write: async () => {} },
      },
    });

    // Pre-flight rejects invalid step 1 BEFORE step 0 executes
    await assert.rejects(
      () =>
        svc.callTool(
          'desktop_input_batch',
          {
            steps: [
              { kind: 'mouse', action: 'move', x: 40, y: 50 },
              { kind: 'keyboard', action: 'hotkey', modifiers: ['ctrl', 'alt'], key: 'delete' },
            ],
          },
          { scopes: ['desktop:write'] }
        ),
      /BLOCKED_HOTKEY/
    );
    assert.equal(mock.events.length, 0);

    // Valid batch with postScreenshot returns __imageBlock and postScreenshot metadata
    const res = /** @type {any} */ (
      await svc.callTool(
        'desktop_input_batch',
        {
          steps: [
            { kind: 'mouse', action: 'move', x: 500, y: 500, coordinateSpace: 'normalized_1000' },
            { kind: 'wait', ms: 10 },
          ],
          postScreenshot: { format: 'png', drawCursor: true, skipUnchanged: true },
        },
        { scopes: ['desktop:write', 'desktop:read'] }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(res.completed, 2);
    assert.ok(res.__imageBlock?.data);
    assert.equal(res.postScreenshot?.unchanged, false);

    // Second identical batch with postScreenshot deduplicates the unchanged screenshot
    const res2 = /** @type {any} */ (
      await svc.callTool(
        'desktop_input_batch',
        {
          steps: [{ kind: 'wait', ms: 5 }],
          postScreenshot: { format: 'png', drawCursor: true, skipUnchanged: true },
        },
        { scopes: ['desktop:write', 'desktop:read'] }
      )
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.__imageBlock, undefined);
    assert.equal(res2.postScreenshot?.unchanged, true);
  });
});
