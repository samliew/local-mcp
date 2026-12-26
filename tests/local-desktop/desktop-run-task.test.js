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
        { goal: 'Open search and enter query', maxSteps: 5, stepDelayMs: 100 },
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
        { goal: 'test revoke', maxSteps: 5, stepDelayMs: 100 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(revoked.ok, false);
    assert.equal(revoked.status, 'policy_revoked');
    assert.equal(revoked.stepsExecuted, 1);
  });
});
