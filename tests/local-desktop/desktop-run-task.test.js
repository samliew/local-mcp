// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DesktopInputAdapter } from '../../src/local-desktop/input-adapter.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';

function createMockBackend() {
  /** @type {Array<{ op: string, args: unknown[] }>} */
  const calls = [];
  let cx = 200;
  let cy = 200;
  /** @type {import('../../src/local-desktop/input-adapter.js').DesktopInputBackend} */
  const backend = {
    name: 'mock',
    getCursorPosition: async () => ({ x: cx, y: cy, virtualBounds: { left: 0, top: 0, width: 1000, height: 1000 } }),
    mouseMove: async (x, y) => {
      cx = x;
      cy = y;
      calls.push({ op: 'move', args: [x, y] });
    },
    mouseButton: async (button, state) => {
      calls.push({ op: 'button', args: [button, state] });
    },
    mouseScroll: async (/** @type {number} */ notches) => {
      calls.push({ op: 'scroll', args: [notches] });
    },
    keyboardType: async (text) => {
      calls.push({ op: 'type', args: [text] });
    },
    keyboardKey: async (key, state) => {
      calls.push({ op: 'key', args: [key, state] });
    },
  };
  return { backend, calls };
}

/**
 * @param {string[]} responses
 */
function createFakeLlmRouter(responses) {
  let idx = 0;
  return /** @type {any} */ ({
    hasAvailableProvider: async () => true,
    completeWithFallback: async () => {
      const text = responses[Math.min(idx++, responses.length - 1)] ?? '{"status":"done","summary":"ok"}';
      return { text, providerId: 'fake', model: 'fake-vision' };
    },
  });
}

describe('LocalDesktopService desktop_run_task vision-action loop (Phase 6)', () => {
  it('hides desktop_run_task unless both allowDesktopInput and allowScreenCapture are enabled', () => {
    const svc = new LocalDesktopService({
      allowDesktopInput: false,
      allowScreenCapture: true,
      llmRouter: createFakeLlmRouter([]),
    });
    /** @type {any} */ (svc)._taskAgentAvailable = true;
    const tool = /** @type {any} */ (svc)._tools.get('desktop_run_task');
    assert.ok(tool);
    const scopes = ['desktop:read', 'desktop:write'];
    assert.equal(svc._isToolVisible(tool, scopes), false);

    svc.allowDesktopInput = true;
    svc.allowScreenCapture = false;
    assert.equal(svc._isToolVisible(tool, scopes), false);

    svc.allowScreenCapture = true;
    assert.equal(svc._isToolVisible(tool, scopes), true);
  });

  it('runs a bounded vision-action loop, redacts typed text in step logs, and completes cleanly', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    aq.on('requested', (item) => aq.decide(item.id, true));

    const fakeShot = {
      width: 1000,
      height: 1000,
      mimeType: 'image/jpeg',
      __imageBlock: { data: Buffer.from('fake-jpeg').toString('base64'), mimeType: 'image/jpeg' },
    };

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aq,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Click the search field',
          action: { kind: 'mouse', action: 'click', x: 500, y: 250, button: 'left' },
        }),
        JSON.stringify({
          status: 'act',
          thought: 'Type query',
          action: { kind: 'keyboard', action: 'type', text: 'super-secret-query' },
        }),
        JSON.stringify({
          status: 'done',
          summary: 'Opened search and entered query.',
        }),
      ]),
    });
    // Stub screen_capture tool handler so no OS screenshot tool is invoked
    const capTool = /** @type {any} */ (svc)._tools.get('screen_capture');
    capTool.handler = async () => fakeShot;

    const res = /** @type {Record<string, any>} */ (
      await svc.callTool(
        'desktop_run_task',
        { goal: 'Open search and enter query', max_steps: 5, step_delay_ms: 100 },
        { scopes: ['desktop:read', 'desktop:write'] }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, 'completed');
    assert.equal(res.stepsExecuted, 2);
    assert.match(String(res.summary), /Opened search/);
    // Typed text must be redacted in returned step logs
    assert.equal(res.steps[1].action.text, '[REDACTED_TYPED_TEXT (18 chars)]');
    assert.ok(mock.calls.some((c) => c.op === 'type' && c.args[0] === 'super-secret-query'));
  });

  it('blocks in Read-Only mode, stops on approval denial, and halts mid-loop if policy is revoked', async () => {
    const mock = createMockBackend();
    const aqDeny = new ApprovalQueue();
    aqDeny.on('requested', (item) => aqDeny.decide(item.id, false, 'denied'));
    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aqDeny,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
      llmRouter: createFakeLlmRouter(['{"status":"done","summary":"ok"}']),
    });

    svc.readOnly = true;
    await assert.rejects(
      () => svc.callTool('desktop_run_task', { goal: 'test' }, { scopes: ['desktop:write'] }),
      /Read-Only/i
    );
    svc.readOnly = false;

    await assert.rejects(
      () => svc.callTool('desktop_run_task', { goal: 'test' }, { scopes: ['desktop:write'] }),
      /Approval denied/i
    );

    // Mid-loop policy revoke
    const aqAllow = new ApprovalQueue();
    aqAllow.on('requested', (item) => aqAllow.decide(item.id, true));
    const svcRevoke = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aqAllow,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Step 1',
          action: { kind: 'mouse', action: 'move', x: 100, y: 100 },
        }),
        JSON.stringify({ status: 'done', summary: 'should not reach' }),
      ]),
    });
    const capTool = /** @type {any} */ (svcRevoke)._tools.get('screen_capture');
    capTool.handler = async () => ({
      width: 1000,
      height: 1000,
      mimeType: 'image/jpeg',
      __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
    });
    const origMove = mock.backend.mouseMove;
    mock.backend.mouseMove = async (x, y) => {
      await origMove(x, y);
      svcRevoke.allowDesktopInput = false;
    };

    const revoked = /** @type {Record<string, any>} */ (
      await svcRevoke.callTool(
        'desktop_run_task',
        { goal: 'test revoke', max_steps: 5, step_delay_ms: 100 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(revoked.ok, false);
    assert.equal(revoked.status, 'policy_revoked');
    assert.equal(revoked.stepsExecuted, 1);
  });

  it('passes deltaY (not delta) for scroll, translates right_click, and prioritizes approval summary fields', async () => {
    const mock = createMockBackend();
    /** @type {string[]} */
    const summaries = [];
    const aq = new ApprovalQueue();
    aq.on('requested', (item) => {
      summaries.push(String(item.argsSummary ?? ''));
      aq.decide(item.id, true);
    });

    const adapter = new DesktopInputAdapter({ backend: mock.backend });
    /** @type {Array<Record<string, any>>} */
    const mouseCalls = [];
    const origMouse = adapter.mouse.bind(adapter);
    adapter.mouse = async (params) => {
      mouseCalls.push(params);
      return origMouse(params);
    };

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aq,
      inputAdapter: adapter,
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Scroll down',
          action: { kind: 'mouse', action: 'scroll', x: 500, y: 500, deltaY: -5 },
        }),
        JSON.stringify({
          status: 'act',
          thought: 'Open context menu',
          action: { kind: 'mouse', action: 'right_click', x: 400, y: 300 },
        }),
        JSON.stringify({ status: 'done', summary: 'Scrolled and right-clicked.' }),
      ]),
    });
    const capTool = /** @type {any} */ (svc)._tools.get('screen_capture');
    capTool.handler = async () => ({
      width: 1000,
      height: 1000,
      mimeType: 'image/jpeg',
      __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
      viewport: {
        physicalLeft: 100,
        physicalTop: 50,
        physicalWidth: 1000,
        physicalHeight: 800,
        imageWidth: 1000,
        imageHeight: 800,
        scaleX: 1,
        scaleY: 1,
      },
    });
    // Set conflicting global adapter viewport to prove explicit capture viewport wins
    adapter.setLastCaptureViewport({
      physicalLeft: 9999,
      physicalTop: 9999,
      physicalWidth: 100,
      physicalHeight: 100,
      imageWidth: 100,
      imageHeight: 100,
      scaleX: 1,
      scaleY: 1,
    });

    const longGoal = 'G'.repeat(400);
    const res = /** @type {Record<string, any>} */ (
      await svc.callTool(
        'desktop_run_task',
        { goal: longGoal, screen: 'display-2', max_steps: 7, step_delay_ms: 100 },
        { scopes: ['desktop:read', 'desktop:write'] }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, 'completed');
    assert.equal(mouseCalls[0].deltaY, -5);
    assert.equal('delta' in mouseCalls[0], false);
    assert.ok(mock.calls.some((c) => c.op === 'scroll' && c.args[0] === -5));
    assert.equal(mouseCalls[0].allowElevated, false);
    assert.ok(mouseCalls[0].signal instanceof AbortSignal);
    assert.deepEqual(mouseCalls[0].displayBounds, { left: 100, top: 50, width: 1000, height: 800 });
    assert.equal(mouseCalls[1].action, 'click');
    assert.equal(mouseCalls[1].button, 'right');

    // Prioritized fields appear before goal and summary is capped to 200 chars
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0].length <= 200);
    assert.ok(summaries[0].includes('"maxSteps":7'));
    assert.ok(summaries[0].includes('"screen":"display-2"'));
    assert.ok(summaries[0].indexOf('"maxSteps"') < summaries[0].indexOf('"goal"'));
  });

  it('checks ESC kill-switch before hud.notifyActivity and calls resetEscape only once at turn start', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    aq.on('requested', (item) => aq.decide(item.id, true));

    /** @type {string[]} */
    const events = [];
    let escaped = true; // stale escape from previous turn
    const fakeHud = /** @type {any} */ ({
      setEnabled: () => {},
      stop: () => {},
      resetEscape: () => {
        events.push('resetEscape');
        escaped = false;
      },
      isEscaped: () => escaped,
      start: (/** @type {any} */ bounds) => {
        events.push(`start:${bounds?.width ?? 0}`);
        return true;
      },
      notifyActivity: () => {
        events.push('notifyActivity');
      },
      getStatus: () => ({ supported: true, enabled: true, active: true, escaped, lastActivityAt: null, error: null }),
    });

    const adapter = new DesktopInputAdapter({ backend: mock.backend });
    const origCheckEsc = adapter.checkEscapeKillSwitch.bind(adapter);
    let escChecks = 0;
    adapter.checkEscapeKillSwitch = async () => {
      escChecks += 1;
      events.push(`checkEscape:${escChecks}`);
      if (escChecks === 2) {
        // User hits ESC during the LLM turn before step 1 executes
        escaped = true;
        throw new Error('USER_ESCAPED: Escape kill-switch pressed; automation halted.');
      }
      return origCheckEsc();
    };

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aq,
      inputAdapter: adapter,
      hudController: fakeHud,
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Click button',
          action: { kind: 'mouse', action: 'click', x: 100, y: 100 },
        }),
      ]),
    });
    const capTool = /** @type {any} */ (svc)._tools.get('screen_capture');
    capTool.handler = async () => ({
      width: 1000,
      height: 1000,
      mimeType: 'image/jpeg',
      __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
    });

    const res = /** @type {Record<string, any>} */ (
      await svc.callTool(
        'desktop_run_task',
        { goal: 'test esc ordering', max_steps: 5, step_delay_ms: 100 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 'aborted');
    assert.match(String(res.summary), /USER_ESCAPED|ESC/i);
    assert.equal(events.filter((e) => e === 'resetEscape').length, 1);
    assert.equal(events.includes('notifyActivity'), false);
    assert.equal(mock.calls.length, 0);
  });

  it('rejects unlisted LLM actions via strict Zod schema and trips circuit breaker after 3 failures', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    aq.on('requested', (item) => aq.decide(item.id, true));

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aq,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Try drag (disallowed)',
          action: { kind: 'mouse', action: 'drag', x: 10, y: 10 },
        }),
        JSON.stringify({
          status: 'act',
          thought: 'Try down (disallowed)',
          action: { kind: 'mouse', action: 'down', x: 10, y: 10 },
        }),
        JSON.stringify({
          status: 'act',
          thought: 'Bad keyboard press missing key',
          action: { kind: 'keyboard', action: 'press' },
        }),
        JSON.stringify({ status: 'done', summary: 'should never reach step 4' }),
      ]),
    });
    const capTool = /** @type {any} */ (svc)._tools.get('screen_capture');
    capTool.handler = async () => ({
      width: 1000,
      height: 1000,
      mimeType: 'image/jpeg',
      __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
    });

    const res = /** @type {Record<string, any>} */ (
      await svc.callTool(
        'desktop_run_task',
        { goal: 'disallowed actions', max_steps: 8, step_delay_ms: 100 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 'max_failures');
    assert.equal(mock.calls.length, 0);
  });

  it('halts immediately on RATE_LIMIT_EXCEEDED and enforces upward-elevation & disabled-tool TOCTOU checks', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    aq.on('requested', (item) => aq.decide(item.id, true));

    // 1. RATE_LIMIT_EXCEEDED immediate stop
    const rlAdapter = new DesktopInputAdapter({ backend: mock.backend });
    rlAdapter.mouse = async () => {
      throw new Error('RATE_LIMIT_EXCEEDED: 60 desktop input actions in the last 60s (max 60).');
    };
    const svcRl = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aq,
      inputAdapter: rlAdapter,
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Step 1',
          action: { kind: 'mouse', action: 'click', x: 100, y: 100 },
        }),
        JSON.stringify({ status: 'done', summary: 'should not retry' }),
      ]),
    });
    /** @type {any} */ (svcRl)._tools.get('screen_capture').handler = async () => ({
      width: 1000,
      height: 1000,
      mimeType: 'image/jpeg',
      __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
    });

    const rlRes = /** @type {Record<string, any>} */ (
      await svcRl.callTool(
        'desktop_run_task',
        { goal: 'rate limit halt', max_steps: 5, step_delay_ms: 100 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(rlRes.ok, false);
    assert.equal(rlRes.status, 'aborted');
    assert.match(String(rlRes.summary), /RATE_LIMIT_EXCEEDED/);
    assert.equal(rlRes.stepsExecuted, 1);

    // 2. Upward elevation TOCTOU: adapter becomes elevated after non-elevated approval
    let elevatedFlag = false;
    const elevAdapter = new DesktopInputAdapter({ backend: mock.backend });
    Object.defineProperty(elevAdapter, 'isElevated', { get: () => elevatedFlag });
    const svcElev = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aq,
      inputAdapter: elevAdapter,
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Click',
          action: { kind: 'mouse', action: 'click', x: 50, y: 50 },
        }),
      ]),
    });
    /** @type {any} */ (svcElev)._tools.get('screen_capture').handler = async () => {
      elevatedFlag = true;
      return {
        width: 1000,
        height: 1000,
        mimeType: 'image/jpeg',
        __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
      };
    };

    const elevRes = /** @type {Record<string, any>} */ (
      await svcElev.callTool(
        'desktop_run_task',
        { goal: 'upward elevation', max_steps: 3, step_delay_ms: 100 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(elevRes.ok, false);
    assert.equal(elevRes.status, 'policy_revoked');
    assert.match(String(elevRes.summary), /elevated/i);

    // 3. Mid-loop disabling screen_capture, desktop_run_task, or ta.enabled
    for (const mutate of [
      (/** @type {LocalDesktopService} */ s) => s.disabledTools.add('screen_capture'),
      (/** @type {LocalDesktopService} */ s) => s.disabledTools.add('desktop_run_task'),
      (/** @type {LocalDesktopService} */ s) => {
        /** @type {any} */ (s)._getTaskAgentSettings = () => ({ enabled: false, timeoutMs: 5000, llmTimeoutMs: 5000 });
      },
    ]) {
      const mMock = createMockBackend();
      const svcDis = new LocalDesktopService({
        allowDesktopInput: true,
        allowScreenCapture: true,
        approvalQueue: aq,
        inputAdapter: new DesktopInputAdapter({ backend: mMock.backend }),
        llmRouter: createFakeLlmRouter([
          JSON.stringify({
            status: 'act',
            thought: 'Step 1',
            action: { kind: 'mouse', action: 'move', x: 50, y: 50 },
          }),
          JSON.stringify({ status: 'done', summary: 'unreachable' }),
        ]),
      });
      /** @type {any} */ (svcDis)._tools.get('screen_capture').handler = async () => ({
        width: 1000,
        height: 1000,
        mimeType: 'image/jpeg',
        __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
      });
      const origM = mMock.backend.mouseMove;
      mMock.backend.mouseMove = async (x, y) => {
        await origM(x, y);
        mutate(svcDis);
      };
      const disRes = /** @type {Record<string, any>} */ (
        await svcDis.callTool(
          'desktop_run_task',
          { goal: 'disable mid-loop', max_steps: 3, step_delay_ms: 100 },
          { scopes: ['desktop:write'] }
        )
      );
      assert.equal(disRes.ok, false);
      assert.equal(disRes.status, 'policy_revoked');
      assert.equal(disRes.stepsExecuted, 1);
    }
  });

  it('enforces a single shared total task deadline across steps', async () => {
    const mock = createMockBackend();
    const aq = new ApprovalQueue();
    aq.on('requested', (item) => aq.decide(item.id, true));

    const svc = new LocalDesktopService({
      allowDesktopInput: true,
      allowScreenCapture: true,
      approvalQueue: aq,
      inputAdapter: new DesktopInputAdapter({ backend: mock.backend }),
      llmRouter: createFakeLlmRouter([
        JSON.stringify({
          status: 'act',
          thought: 'Wait long',
          action: { kind: 'wait', ms: 400 },
        }),
        JSON.stringify({ status: 'done', summary: 'should time out first' }),
      ]),
    });
    /** @type {any} */ (svc)._getTaskAgentSettings = () => ({
      enabled: true,
      timeoutMs: 120,
      llmTimeoutMs: 120,
    });
    /** @type {any} */ (svc)._tools.get('screen_capture').handler = async () => ({
      width: 1000,
      height: 1000,
      mimeType: 'image/jpeg',
      __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
    });

    const res = /** @type {Record<string, any>} */ (
      await svc.callTool(
        'desktop_run_task',
        { goal: 'deadline test', max_steps: 5, step_delay_ms: 100 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 'timed_out');
  });
});
