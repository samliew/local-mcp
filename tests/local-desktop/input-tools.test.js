// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DesktopInputAdapter } from '../../src/local-desktop/input-adapter.js';
import { createDesktopInputTools } from '../../src/local-desktop/input-tools.js';
import { SERVICE_OUTPUT_SCHEMAS } from '../../src/shared/output-schemas.js';
import { invalidateUiTreeCache, sanitizeUiTree } from '../../src/local-desktop/ui-tree.js';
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
        { action: 'click', x: 10, y: 20, button: 'right', coordinate_space: 'screen' },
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
          stop_on_error: false,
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
          post_screenshot: { format: 'png', drawCursor: true, skipUnchanged: true },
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
          post_screenshot: { format: 'png', drawCursor: true, skipUnchanged: true },
        },
        { scopes: ['desktop:write', 'desktop:read'] }
      )
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.__imageBlock, undefined);
    assert.equal(res2.postScreenshot?.unchanged, true);
  });

  it('validates batch pre-flight before prompting approval and applies Settled Decision #3 scoping/TTL/metadata', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    /** @type {Array<Record<string, any>>} */
    const captured = [];
    aq.on('requested', (item) => {
      captured.push(item);
      aq.decide(item.id, true);
    });

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      approvalQueue: aq,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
    });

    // Invalid batch must fail pre-flight BEFORE prompting operator
    await assert.rejects(
      () =>
        svc.callTool(
          'desktop_input_batch',
          {
            steps: [
              { kind: 'mouse', action: 'move', x: 10, y: 10 },
              { kind: 'keyboard', action: 'hotkey', modifiers: ['ctrl', 'alt'], key: 'delete' },
            ],
          },
          { scopes: ['desktop:write'] }
        ),
      /BLOCKED_HOTKEY/
    );
    assert.equal(captured.length, 0, 'blocked batch must not prompt for approval');

    // Also test partial x/y fails pre-flight before prompting
    await assert.rejects(
      () =>
        svc.callTool(
          'desktop_input_batch',
          {
            steps: [{ kind: 'mouse', action: 'click', x: 10 }],
          },
          { scopes: ['desktop:write'] }
        ),
      /both x and y/i
    );
    assert.equal(captured.length, 0, 'partial coordinate batch must not prompt for approval');

    // Non-elevated desktop_mouse uses scoped scopeKey and 5-minute maxGrantTtlMs
    await svc.callTool('desktop_mouse', { action: 'click', x: 50, y: 60 }, { scopes: ['desktop:write'] });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].grantable, true);
    assert.equal(captured[0].scopeKey, 'desktop:desktop_mouse:click');

    // Non-elevated desktop_keyboard uses scoped scopeKey and puts charCount/actionClass before redacted text
    await svc.callTool(
      'desktop_keyboard',
      { action: 'type', text: 'super-secret-value' },
      { scopes: ['desktop:write'] }
    );
    assert.equal(captured.length, 2);
    assert.equal(captured[1].grantable, true);
    assert.equal(captured[1].scopeKey, 'desktop:desktop_keyboard:type');
    assert.ok(String(captured[1].argsSummary).startsWith('{"actionClass":"type","charCount":18'));
    assert.ok(!String(captured[1].argsSummary).includes('super-secret-value'));

    // Non-elevated desktop_input_batch puts safe metadata (stepCount, hotkeys, typedChars, targetScreen) first
    // AND executes down -> move -> up without releasing between steps
    mock.events.length = 0;
    const batchRes = /** @type {Record<string, any>} */ (
      await svc.callTool(
        'desktop_input_batch',
        {
          steps: [
            { kind: 'mouse', action: 'down', button: 'left' },
            { kind: 'mouse', action: 'move', x: 120, y: 140 },
            { kind: 'mouse', action: 'up', button: 'left' },
            { kind: 'keyboard', action: 'hotkey', modifiers: ['ctrl'], key: 'c' },
            { kind: 'keyboard', action: 'type', text: 'batch-secret' },
          ],
          post_screenshot: { screen: 'primary', format: 'png' },
        },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(batchRes.ok, true);
    assert.equal(captured.length, 3);
    assert.equal(captured[2].grantable, true);
    assert.equal(captured[2].scopeKey, 'desktop:desktop_input_batch:batch');
    assert.ok(
      String(captured[2].argsSummary).includes(
        '"actionClass":"batch","stepCount":5,"shortcuts":["ctrl+c"],"typedChars":12,"targetScreen":"primary"'
      )
    );
    assert.ok(!String(captured[2].argsSummary).includes('batch-secret'));
    assert.equal(mock.events[0], 'btn:left:down');
    assert.equal(mock.events[1], 'move:120,140');
    assert.equal(mock.events[2], 'btn:left:up');
  });

  it('passes maxGrantTtlMs=300000 and scoped scopeKey directly to ctx.requestApproval', async () => {
    const { createDesktopInputTools, DESKTOP_INPUT_MAX_GRANT_TTL_MS } =
      await import('../../src/local-desktop/input-tools.js');
    assert.equal(DESKTOP_INPUT_MAX_GRANT_TTL_MS, 300_000);
    const mock = createMockBackend();
    const adapter = new DesktopInputAdapter({ backend: mock.backend });
    const tools = createDesktopInputTools({ getAdapter: () => adapter });
    const mouseTool = tools.find((t) => t.name === 'desktop_mouse');
    assert.ok(mouseTool);

    /** @type {Array<{ toolName: string, args: Record<string, unknown>, opts: Record<string, unknown> }>} */
    const reqs = [];
    const ctx = {
      approvalRequired: true,
      getDesktopSecurity: () => ({ readOnly: false, allowDesktopInput: true, allowElevated: false }),
      requestApproval: async (
        /** @type {string} */ toolName,
        /** @type {Record<string, unknown>} */ args,
        /** @type {Record<string, unknown>} */ opts
      ) => {
        reqs.push({ toolName, args, opts });
        return { approved: true };
      },
    };
    await mouseTool.handler({ action: 'scroll', delta_y: -3 }, ctx);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].opts.scopeKey, 'desktop:desktop_mouse:scroll');
    assert.equal(reqs[0].opts.grantable, true);
    assert.equal(reqs[0].opts.maxGrantTtlMs, 300_000);
  });

  it('controls and inspects HUD state via desktop_hud even in Read-Only mode', async () => {
    const { createDesktopInputTools } = await import('../../src/local-desktop/input-tools.js');
    const { DesktopHudController } = await import('../../src/local-desktop/hud-overlay.js');
    const mock = createMockBackend();
    const adapter = new DesktopInputAdapter({ backend: mock.backend });
    const hud = new DesktopHudController({
      enabled: true,
      platform: 'win32',
      workerFactory: () => ({
        on() {},
        postMessage() {},
        terminate() {
          return Promise.resolve(0);
        },
      }),
    });
    const tools = createDesktopInputTools({ getAdapter: () => adapter, getHudController: () => hud });
    const hudTool = tools.find((t) => t.name === 'desktop_hud');
    assert.ok(hudTool);
    assert.equal(hudTool.readOnlyAllowed, true);

    const s1 = /** @type {Record<string, any>} */ (await hudTool.handler({ action: 'start' }, {}));
    assert.equal(s1.state, 'active');
    const s2 = /** @type {Record<string, any>} */ (await hudTool.handler({ action: 'status' }, {}));
    assert.equal(s2.state, 'active');
    const s3 = /** @type {Record<string, any>} */ (await hudTool.handler({ action: 'done' }, {}));
    assert.equal(s3.state, 'done');
    const s4 = /** @type {Record<string, any>} */ (await hudTool.handler({ action: 'hide' }, {}));
    assert.equal(s4.state, 'idle');
    hud.stop();
  });

  it('gates desktop_act_element behind allowDesktopInput/approval, redacts audit value, and wraps post_tree', async () => {
    invalidateUiTreeCache();
    const snap = sanitizeUiTree([
      { role: 'Edit', name: 'API Key', isPassword: true, value: 'secret' },
      { role: 'Button', name: 'Save' },
    ]);
    const pwEl = String(snap.nodes[0].element_id);

    const svc = new LocalDesktopService({ allowDesktopInput: false });
    const hiddenNames = svc.listActiveTools(['desktop:read', 'desktop:write']).map((t) => t.name);
    assert.ok(!hiddenNames.includes('desktop_act_element'), 'desktop_act_element hidden when allowDesktopInput=false');
    const redacted = svc._sanitizeAuditArgs('desktop_act_element', {
      snapshot_id: snap.snapshot_id,
      element_id: pwEl,
      action: 'set_value',
      value: 'super-secret-value',
    });
    assert.equal(redacted.value, '[REDACTED_ELEMENT_VALUE (18 chars)]');

    /** @type {any[]} */
    const approvals = [];
    const adapter = new DesktopInputAdapter({ backend: createMockBackend().backend });
    const tools = createDesktopInputTools({
      getAdapter: () => adapter,
      actOnElement: async (/** @type {any} */ opts) => ({
        ok: true,
        backend: 'win32-uia',
        action: opts.action,
        elementId: opts.elementId,
        elementName: 'API Key',
        role: 'Edit',
        isPassword: true,
        valueLength: (opts.value ?? '').length,
      }),
      queryUiTree: async () => ({
        supported: true,
        backend: 'win32-uia',
        snapshot_id: 'snap_after',
        nodes: [{ role: 'Button', name: 'Saved' }],
        nodeCount: 1,
        truncated: false,
      }),
    });
    const actTool = tools.find((t) => t.name === 'desktop_act_element');
    assert.ok(actTool);

    const res = /** @type {Record<string, any>} */ (
      await actTool.handler(
        {
          snapshot_id: snap.snapshot_id,
          element_id: pwEl,
          action: 'set_value',
          value: 'super-secret-value',
          post_tree: true,
        },
        {
          getDesktopSecurity: () => ({
            readOnly: false,
            allowDesktopInput: true,
            allowElevated: false,
            approvalRequired: true,
          }),
          requestApproval: async (/** @type {string} */ toolName, /** @type {any} */ previewArgs) => {
            approvals.push({ toolName, args: previewArgs });
            return { approved: true };
          },
        }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(res.valueLength, 18);
    assert.match(String(res.postTreeText), /<untrusted-page-content/);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].args.valueLength, 18);
    assert.equal(approvals[0].args.value, undefined, 'approval preview must not expose plaintext value');
    assert.match(String(approvals[0].args.warning), /PASSWORD\/SECURE FIELD/);
  });

  it('supports desktop_wait with ESC interruption and deduplicated screenshot capture', async () => {
    let escDown = false;
    const mock = createMockBackend();
    const adapter = new DesktopInputAdapter({
      backend: {
        ...mock.backend,
        isEscapeKeyDown: async () => escDown,
      },
    });
    const tools = createDesktopInputTools({
      getAdapter: () => adapter,
      captureScreen: async () => ({
        width: 1280,
        height: 720,
        format: 'jpeg',
        bytes: 0,
        unchanged: true,
      }),
    });
    const waitTool = tools.find((t) => t.name === 'desktop_wait');
    assert.ok(waitTool);
    assert.equal(waitTool.readOnlyAllowed, true);

    const okRes = /** @type {Record<string, any>} */ (
      await waitTool.handler({ seconds: 0.1, return_screenshot: true, monitor: 'primary' }, {})
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.interrupted, false);
    assert.equal(okRes.unchanged, true);

    escDown = true;
    const escRes = /** @type {Record<string, any>} */ (
      await waitTool.handler({ seconds: 0.5, return_screenshot: true }, {})
    );
    assert.equal(escRes.ok, false);
    assert.equal(escRes.interrupted, true);
    assert.match(String(escRes.reason), /USER_ESCAPED/);

    // Co-driving paused state interrupts desktop_wait cleanly
    escDown = false;
    const pausedTools = createDesktopInputTools({
      getAdapter: () => adapter,
      getHudController: () =>
        /** @type {any} */ ({
          getStatus: () => ({
            state: 'paused',
            supported: true,
            enabled: true,
            active: true,
            pausedSecondsRemaining: 10,
            escaped: false,
          }),
        }),
    });
    const pausedWait = pausedTools.find((t) => t.name === 'desktop_wait');
    assert.ok(pausedWait);
    const pausedRes = /** @type {Record<string, any>} */ (
      await pausedWait.handler({ seconds: 0.5, return_screenshot: false }, {})
    );
    assert.equal(pausedRes.ok, false);
    assert.equal(pausedRes.interrupted, true);
    assert.equal(pausedRes.reason, 'USER_PAUSED');
  });

  it('desktop_hud includes platform, desktop_input_batch preserves compound keyboard fields, and password elements enforce approval', async () => {
    const mock = createMockBackend();
    const adapter = new DesktopInputAdapter({ platform: 'win32', backend: mock.backend });
    const tools = createDesktopInputTools({ getAdapter: () => adapter });

    // desktop_hud platform field
    const hudTool = tools.find((t) => t.name === 'desktop_hud');
    assert.ok(hudTool);
    const hudRes = /** @type {Record<string, any>} */ (await hudTool.handler({ action: 'status' }, {}));
    assert.equal(hudRes.platform, process.platform);

    // desktop_input_batch schema preserves compound keyboard options
    const batchTool = tools.find((t) => t.name === 'desktop_input_batch');
    assert.ok(batchTool?.zodSchema);
    const parsed = /** @type {any} */ (
      batchTool.zodSchema.parse({
        steps: [
          {
            kind: 'keyboard',
            action: 'type',
            text: 'hello',
            x: 100,
            y: 200,
            coordinate_space: 'screen',
            clear_first: true,
            submit: true,
            input_method: 'paste',
            preserve_clipboard: true,
          },
        ],
      })
    );
    assert.equal(parsed.steps[0].clear_first, true);
    assert.equal(parsed.steps[0].submit, true);
    assert.equal(parsed.steps[0].input_method, 'paste');
    assert.equal(parsed.steps[0].preserve_clipboard, true);
    assert.equal(parsed.steps[0].x, 100);

    // desktop_act_element refuses isPassword when approvalRequired:false and no requestApproval
    const snap = sanitizeUiTree([{ name: 'Password', role: 'PasswordEdit', automationId: 'pwd', isPassword: true }], {
      backend: 'win32-uia',
    });
    const actTool = tools.find((t) => t.name === 'desktop_act_element');
    assert.ok(actTool);
    await assert.rejects(
      () =>
        actTool.handler(
          { snapshot_id: snap.snapshot_id, element_id: snap.nodes[0].element_id, action: 'set_value', value: 'secret' },
          {
            approvalRequired: false,
            getDesktopSecurity: () => ({ readOnly: false, allowDesktopInput: true, allowElevated: false }),
          }
        ),
      /PASSWORD_ELEMENT_BLOCKED/
    );

    // When requestApproval is provided, password actions force non-grantable approval even if approvalRequired:false
    let approvalCalled = false;
    let approvalGrantable = true;
    const actToolsMocked = createDesktopInputTools({
      getAdapter: () => adapter,
      actOnElement: async (opts) => ({
        ok: true,
        backend: 'win32-uia',
        action: opts.action,
        elementId: opts.elementId,
        elementName: 'Password',
        role: 'PasswordEdit',
        isPassword: true,
        valueLength: opts.value?.length ?? 0,
      }),
    });
    const actToolMocked = actToolsMocked.find((t) => t.name === 'desktop_act_element');
    assert.ok(actToolMocked);
    const actRes = /** @type {Record<string, any>} */ (
      await actToolMocked.handler(
        { snapshot_id: snap.snapshot_id, element_id: snap.nodes[0].element_id, action: 'set_value', value: 'secret' },
        {
          approvalRequired: false,
          getDesktopSecurity: () => ({ readOnly: false, allowDesktopInput: true, allowElevated: false }),
          requestApproval: async (
            /** @type {string} */ _tool,
            /** @type {Record<string, unknown>} */ _args,
            /** @type {{ grantable?: boolean } | undefined} */ opts
          ) => {
            approvalCalled = true;
            approvalGrantable = Boolean(opts?.grantable);
            return { approved: true };
          },
        }
      )
    );
    assert.equal(actRes.ok, true);
    assert.equal(approvalCalled, true);
    assert.equal(approvalGrantable, false);
  });

  it('keeps inline desktop tool outputSchemas 1-to-1 with SERVICE_OUTPUT_SCHEMAS', () => {
    const mock = createMockBackend();
    const adapter = new DesktopInputAdapter({ platform: 'win32', backend: mock.backend });
    const tools = createDesktopInputTools({ getAdapter: () => adapter });
    const sharedNames = ['desktop_hud', 'desktop_act_element', 'desktop_wait'];
    for (const name of sharedNames) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `expected tool ${name}`);
      const shared = SERVICE_OUTPUT_SCHEMAS[name];
      assert.ok(shared, `expected SERVICE_OUTPUT_SCHEMAS.${name}`);
      const inlineKeys = Object.keys(tool.outputSchema?.properties || {}).sort();
      const sharedKeys = Object.keys(shared.properties || {}).sort();
      assert.deepEqual(inlineKeys, sharedKeys, `${name} outputSchema keys drifted from SERVICE_OUTPUT_SCHEMAS`);
    }
  });
});
