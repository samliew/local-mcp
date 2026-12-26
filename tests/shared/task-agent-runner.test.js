// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDeadlineController,
  parseJsonFromLlmText,
  runLlmToolLoop,
  runSingleLlmTurn,
  runVisionActionLoop,
  sanitizeToolOutputForLlm,
  withApprovalGuard,
} from '../../src/shared/task-agent-runner.js';
import { WebhookNotifier, buildWebhookRequest, redactWebhookText } from '../../src/shared/webhook-notifier.js';

describe('task-agent-runner', () => {
  it('parses fenced and raw JSON objects safely', () => {
    assert.deepEqual(parseJsonFromLlmText('```json\n{"ok":true,"count":2}\n```'), { ok: true, count: 2 });
    assert.deepEqual(parseJsonFromLlmText('Result: {"a": "b"}'), { a: 'b' });
    assert.equal(parseJsonFromLlmText('not json'), null);
  });

  it('redacts tokens and truncates oversized tool outputs', () => {
    const out = sanitizeToolOutputForLlm('Authorization: Bearer sk-secret1234567890abcdef ' + 'x'.repeat(200), 60);
    assert.ok(!out.includes('sk-secret1234567890abcdef'));
    assert.match(out, /\.\.\.\[truncated/);
  });

  it('executes single-turn and multi-step tool loops via LlmProviderRouter', async () => {
    let turn = 0;
    const mockRouter = /** @type {any} */ ({
      completeWithFallback: async (/** @type {any} */ req, /** @type {any} */ _sig, /** @type {any} */ opts) => {
        assert.equal(opts.serviceId, 'folder');
        turn += 1;
        if (turn === 1 && req.tools?.length) {
          return {
            text: '',
            toolCalls: [{ id: 'c1', name: 'echo', arguments: { msg: 'hi' } }],
            providerId: 'ollama',
            providerName: 'Ollama',
            kind: 'local',
            model: 'qwen',
            latencyMs: 5,
            fellBack: false,
            attempts: [],
          };
        }
        return {
          text: 'Done: echoed hi',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 5,
          fellBack: false,
          attempts: [],
        };
      },
    });

    const loopRes = await runLlmToolLoop({
      llmRouter: mockRouter,
      serviceId: 'folder',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } }],
      executeTool: async (_name, args) => ({ echoed: args.msg }),
      maxSteps: 5,
      timeoutMs: 5000,
    });
    assert.equal(loopRes.summary, 'Done: echoed hi');
    assert.equal(loopRes.steps, 2);
    assert.equal(loopRes.toolCalls.length, 1);
    assert.equal(loopRes.toolCalls[0].ok, true);

    const singleRes = await runSingleLlmTurn({
      llmRouter: mockRouter,
      serviceId: 'folder',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageBase64: 'AAAA',
      timeoutMs: 5000,
    });
    assert.equal(singleRes.text, 'Done: echoed hi');
  });

  it('handles tool execution errors and maxSteps limit in runLlmToolLoop', async () => {
    let calls = 0;
    const mockRouter = /** @type {any} */ ({
      completeWithFallback: async () => {
        calls += 1;
        return {
          text: '',
          toolCalls: [{ id: `c${calls}`, name: 'fail_tool', arguments: {} }],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 2,
          fellBack: false,
          attempts: [],
        };
      },
    });

    const res = await runLlmToolLoop({
      llmRouter: mockRouter,
      serviceId: 'terminal',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools: [{ name: 'fail_tool', description: 'fails', parameters: { type: 'object', properties: {} } }],
      executeTool: async () => {
        throw new Error('boom');
      },
      maxSteps: 1,
      timeoutMs: 5000,
    });
    assert.equal(res.steps, 1);
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].ok, false);
    assert.match(res.toolCalls[0].error ?? '', /boom/);
  });

  it('returns null for empty or malformed JSON in parseJsonFromLlmText', () => {
    assert.equal(parseJsonFromLlmText(''), null);
    assert.equal(parseJsonFromLlmText('{not: valid json}'), null);
  });
});

// Merged from tests/shared/task-agent-and-webhook-branches.test.js
{
  describe('task-agent-runner and webhook-notifier branch coverage', () => {
    it('covers sanitizeToolOutputForLlm and parseJsonFromLlmText edge cases', () => {
      const redacted = sanitizeToolOutputForLlm('token=secret_1234567890 ' + 'x'.repeat(200), 60, [
        'secret_1234567890',
      ]);
      assert.match(redacted, /truncated/);
      assert.ok(!redacted.includes('secret_1234567890'));
      assert.equal(sanitizeToolOutputForLlm({ ok: true }, 100), '{\n  "ok": true\n}');

      assert.equal(parseJsonFromLlmText(''), null);
      assert.deepEqual(parseJsonFromLlmText('```json\n{"a":1}\n```'), { a: 1 });
      assert.equal(parseJsonFromLlmText('[1,2,3]'), null);
      assert.deepEqual(parseJsonFromLlmText('Here is the JSON: {"b":2} done'), { b: 2 });
      assert.equal(parseJsonFromLlmText('Here is broken {not json}'), null);
      assert.equal(parseJsonFromLlmText('no braces at all'), null);
    });

    it('covers runSingleLlmTurn and runLlmToolLoop timeout, caller abort, conversation trimming, and maxSteps', async () => {
      // runSingleLlmTurn with vision + timeout
      const slowRouter = /** @type {any} */ ({
        completeWithFallback: async (/** @type {any} */ _req, /** @type {AbortSignal} */ signal) => {
          return await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        },
      });
      await assert.rejects(
        () =>
          runSingleLlmTurn({
            llmRouter: slowRouter,
            serviceId: 'desktop',
            systemPrompt: 'sys',
            userPrompt: 'usr',
            imageBase64: 'AAAA',
            timeoutMs: 50,
          }),
        /exceeded time budget/
      );

      // Caller already aborted before runLlmToolLoop starts
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () =>
          runLlmToolLoop({
            llmRouter: slowRouter,
            serviceId: 'desktop',
            systemPrompt: 'sys',
            userPrompt: 'usr',
            tools: [],
            executeTool: async () => ({}),
            signal: ac.signal,
          }),
        /aborted by caller/
      );

      // Conversation trimming (> 24 messages) + tool error capture + maxSteps reached
      let callIdx = 0;
      const loopRouter = /** @type {any} */ ({
        completeWithFallback: async () => {
          callIdx += 1;
          return {
            text: '',
            toolCalls: [
              { id: `c_${callIdx}_a`, name: 'ping', arguments: {} },
              { id: `c_${callIdx}_b`, name: 'fail', arguments: {} },
            ],
            providerId: 'p1',
            providerName: 'P1',
            kind: 'local',
            model: 'm1',
            latencyMs: 1,
          };
        },
      });
      const maxRes = await runLlmToolLoop({
        llmRouter: loopRouter,
        serviceId: 'desktop',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        tools: [],
        maxSteps: 10,
        executeTool: async (name) => {
          if (name === 'fail') throw new Error('tool boom');
          return { pong: true };
        },
      });
      assert.match(maxRes.summary, /Reached maxSteps \(10\)/);
      assert.equal(maxRes.steps, 10);
      assert.equal(maxRes.toolCalls.length, 20);

      // Abort mid-loop during tool execution
      const midAc = new AbortController();
      const midRouter = /** @type {any} */ ({
        completeWithFallback: async () => ({
          text: '',
          toolCalls: [
            { id: 't1', name: 'abort_now', arguments: {} },
            { id: 't2', name: 'never_reached', arguments: {} },
          ],
          providerId: 'p1',
          providerName: 'P1',
          kind: 'local',
          model: 'm1',
          latencyMs: 1,
        }),
      });
      await assert.rejects(
        () =>
          runLlmToolLoop({
            llmRouter: midRouter,
            serviceId: 'desktop',
            systemPrompt: 'sys',
            userPrompt: 'usr',
            tools: [],
            signal: midAc.signal,
            executeTool: async () => {
              midAc.abort();
              return { ok: true };
            },
          }),
        /aborted by caller/
      );
    });

    it('covers buildWebhookRequest, redactWebhookText, and WebhookNotifier delivery, sendTest, and throttle eviction', async () => {
      assert.equal(
        redactWebhookText('https://api.telegram.org/bot12345:ABC/sendMessage?token=xyz mysecret', ['mysecret']),
        'https://api.telegram.org/bot[REDACTED]/sendMessage?[REDACTED] [REDACTED]'
      );
      assert.match(
        redactWebhookText('https://discord.com/api/webhooks/123456/secretTokenHere'),
        /\/api\/webhooks\/123456\/\[REDACTED\]/
      );

      // Validation errors
      assert.throws(
        () => buildWebhookRequest({ id: '1', type: 'ntfy', url: '' }, { event: 'test', title: 'T', message: 'M' }),
        /ntfy target requires/
      );
      assert.throws(
        () => buildWebhookRequest({ id: '2', type: 'discord', url: '' }, { event: 'test', title: 'T', message: 'M' }),
        /Discord target requires/
      );
      assert.throws(
        () => buildWebhookRequest({ id: '3', type: 'telegram', url: '' }, { event: 'test', title: 'T', message: 'M' }),
        /bot token/
      );
      assert.throws(
        () =>
          buildWebhookRequest(
            { id: '3', type: 'telegram', url: '', secret: 'tok' },
            { event: 'test', title: 'T', message: 'M' }
          ),
        /chatId/
      );
      assert.throws(
        () => buildWebhookRequest({ id: '4', type: 'generic', url: '' }, { event: 'test', title: 'T', message: 'M' }),
        /Generic webhook target requires/
      );

      // Build all 4 target types with newlines + secrets
      const ntfyReq = buildWebhookRequest(
        { id: '1', type: 'ntfy', url: 'https://ntfy.sh/topic', secret: 'tok123' },
        { event: 'tunnel_failed', title: 'Alert\x00Title', message: 'Line 1\nLine 2' }
      );
      assert.equal(ntfyReq.headers.authorization, 'Bearer tok123');
      assert.equal(ntfyReq.headers.priority, '4');
      assert.match(ntfyReq.body, /Line 1\nLine 2/);

      const discordReq = buildWebhookRequest(
        { id: '2', type: 'discord', url: 'https://discord.com/api/webhooks/1/a' },
        { event: 'approval_requested', title: 'Approve', message: '' }
      );
      assert.match(discordReq.body, /approval_requested/);

      const tgReq = buildWebhookRequest(
        { id: '3', type: 'telegram', url: 'https://api.telegram.org/', secret: 'bot_tok', chatId: '42' },
        { event: 'job_completed', title: 'Done', message: '' }
      );
      assert.match(tgReq.url, /\/botbot_tok\/sendMessage$/);

      const genReq = buildWebhookRequest(
        { id: '4', type: 'generic', url: 'https://hooks.example.com/in', secret: 'hmac_secret' },
        { event: 'job_completed', title: 'Done', message: 'ok' }
      );
      assert.match(genReq.headers['x-lmcp-signature'], /^sha256=/);

      // WebhookNotifier sendTest + notify + throttle eviction (>128 keys)
      let now = 1_000_000;
      /** @type {string[]} */
      const logs = [];
      let fetchMode = 'ok';
      const notifier = new WebhookNotifier({
        cooldownMs: 1_000,
        now: () => now,
        log: (m) => logs.push(m),
        fetchFn: /** @type {any} */ (
          async () => {
            if (fetchMode === 'http500') return { status: 500 };
            if (fetchMode === 'throw') throw new Error('boom with supersecret123');
            return { status: 200 };
          }
        ),
      });

      // Empty targets sendTest
      const emptyTest = await notifier.sendTest();
      assert.equal(emptyTest.ok, false);
      assert.match(String(emptyTest.results[0].error), /No enabled webhook targets/);

      // Ad-hoc target sendTest
      const adhoc = await notifier.sendTest({
        target: { id: 'ad', type: 'generic', url: 'https://hooks.example.com/ad', secret: 'supersecret123' },
      });
      assert.equal(adhoc.ok, true);

      // HTTP 500 & thrown error redaction
      fetchMode = 'http500';
      const fail500 = await notifier.sendTest({
        target: { id: 'ad', type: 'generic', url: 'https://hooks.example.com/ad' },
      });
      assert.equal(fail500.ok, false);
      assert.equal(fail500.results[0].error, 'HTTP 500');

      fetchMode = 'throw';
      const failThrow = await notifier.sendTest({
        target: { id: 'ad', type: 'generic', url: 'https://hooks.example.com/ad', secret: 'supersecret123' },
      });
      assert.equal(failThrow.ok, false);
      assert.ok(!String(failThrow.results[0].error).includes('supersecret123'));

      // updateSettings(undefined) resets cleanly
      notifier.updateSettings(undefined);
      const notFound = await notifier.sendTest({ targetId: 'missing' });
      assert.equal(notFound.ok, false);

      // Enable settings and trigger > 128 throttle keys to cover eviction loop
      fetchMode = 'ok';
      notifier.updateSettings({
        enabled: true,
        events: ['job_completed'],
        targets: [{ id: 't1', type: 'generic', url: 'https://hooks.example.com/t1', enabled: true }],
      });
      const byId = await notifier.sendTest({ targetId: 't1' });
      assert.equal(byId.ok, true);

      for (let i = 0; i < 135; i += 1) {
        notifier.notify('job_completed', `key_${i}`, 'Title', 'Body');
      }
      // Advance time to trigger expired-key cleanup branch too
      now += 5_000;
      notifier.notify('job_completed', 'key_after_expiry', 'Title', 'Body');
      assert.ok(notifier._lastSentByKey.size <= 128);
    });
  });
}

describe('createDeadlineController, withApprovalGuard, and runVisionActionLoop', () => {
  it('createDeadlineController enforces timeout, propagates caller abort, and cleans up cleanly', async () => {
    const timed = createDeadlineController(60);
    await new Promise((resolve) => timed.signal.addEventListener('abort', resolve, { once: true }));
    assert.equal(timed.isTimedOut(), true);
    assert.match(String(timed.signal.reason?.message ?? ''), /exceeded time budget/);
    timed.cleanup();

    const preAc = new AbortController();
    preAc.abort(new Error('caller cancelled'));
    const preDeadline = createDeadlineController(60_000, preAc.signal);
    assert.equal(preDeadline.signal.aborted, true);
    assert.equal(preDeadline.isTimedOut(), false);
    assert.match(String(preDeadline.signal.reason?.message ?? ''), /caller cancelled/);
    preDeadline.cleanup();

    const cleanDeadline = createDeadlineController(60_000);
    cleanDeadline.cleanup();
    assert.equal(cleanDeadline.signal.aborted, false);
    assert.equal(cleanDeadline.isTimedOut(), false);
  });

  it('withApprovalGuard runs preCheck, fails closed, forwards options, and enforces postCheck TOCTOU', async () => {
    /** @type {string[]} */
    const order = [];

    // Fails closed if requestApproval is missing, after preCheck runs.
    await assert.rejects(
      () =>
        withApprovalGuard({
          ctx: {},
          toolName: 'desktop_run_task',
          summary: 'click ok',
          preCheck: () => {
            order.push('pre');
          },
        }),
      /unavailable \(fail closed\)/
    );
    assert.deepEqual(order, ['pre']);

    // Pre-aborted signal rejects before calling requestApproval.
    const preAc = new AbortController();
    preAc.abort();
    let reqCalled = false;
    await assert.rejects(
      () =>
        withApprovalGuard({
          ctx: {
            requestApproval: async () => {
              reqCalled = true;
              return { approved: true };
            },
          },
          toolName: 'desktop_run_task',
          summary: 'x',
          signal: preAc.signal,
        }),
      /aborted by caller/
    );
    assert.equal(reqCalled, false);

    // Denied decision throws without invoking postCheck.
    let postRan = false;
    await assert.rejects(
      () =>
        withApprovalGuard({
          ctx: {
            requestApproval: async () => ({ approved: false, reason: 'Operator said no.' }),
          },
          toolName: 'desktop_run_task',
          summary: 'x',
          postCheck: () => {
            postRan = true;
          },
        }),
      /Operator said no/
    );
    assert.equal(postRan, false);

    // Approved decision forwards options and runs postCheck(decision) after approval resolves.
    order.length = 0;
    const ac = new AbortController();
    /** @type {Record<string, unknown> | undefined} */
    let capturedOpts;
    const decision = await withApprovalGuard({
      ctx: {
        requestApproval: async (name, summary, opts) => {
          assert.equal(name, 'desktop_run_task');
          assert.equal(summary, 'summary');
          capturedOpts = opts;
          order.push('approve');
          return { approved: true, reason: 'ok', grantId: 'g-1' };
        },
      },
      toolName: 'desktop_run_task',
      summary: 'summary',
      scopeKey: 'desktop:primary',
      grantable: true,
      maxGrantTtlMs: 300_000,
      signal: ac.signal,
      preCheck: () => {
        order.push('pre');
      },
      postCheck: (d) => {
        assert.equal(d.grantId, 'g-1');
        order.push('post');
      },
    });
    assert.equal(decision.approved, true);
    assert.deepEqual(order, ['pre', 'approve', 'post']);
    assert.deepEqual(capturedOpts, {
      scopeKey: 'desktop:primary',
      grantable: true,
      maxGrantTtlMs: 300_000,
      signal: ac.signal,
    });

    // TOCTOU: postCheck failure blocks even after approval resolves.
    await assert.rejects(
      () =>
        withApprovalGuard({
          ctx: {
            requestApproval: async () => ({ approved: true, reason: 'ok' }),
          },
          toolName: 'desktop_run_task',
          summary: 'x',
          postCheck: () => {
            throw new Error('Read-Only enabled during approval wait.');
          },
        }),
      /Read-Only enabled/
    );
  });

  it('runVisionActionLoop handles done, fail, maxSteps, maxConsecutiveFailures, policy blocks, timeout, and abort', async () => {
    /** @type {string[]} */
    const policyStages = [];
    /** @type {string[]} */
    const progressStatuses = [];
    let stepNum = 0;

    // 1. Happy path with validation failure recovery then done.
    const doneRes = await runVisionActionLoop({
      maxSteps: 5,
      timeoutMs: 5000,
      maxConsecutiveFailures: 2,
      checkLivePolicy: (stage) => {
        policyStages.push(stage);
        return { allowed: true };
      },
      observe: async ({ step }) => ({ step, frame: `f${step}` }),
      decideAction: async ({ step }) => {
        stepNum = step;
        if (step === 1) return { bad: true };
        if (step === 2) return { type: 'click', x: 10, y: 20 };
        return { type: 'done', summary: 'Finished cleanly.' };
      },
      validateAction: (raw) => {
        const obj = /** @type {Record<string, unknown>} */ (raw);
        if (obj.bad) return { ok: false, error: 'bad schema' };
        return { ok: true, action: obj };
      },
      executeAction: async (action) => ({ executed: action.type }),
      onProgress: (info) => {
        progressStatuses.push(info.status);
      },
    });
    assert.equal(stepNum, 3);
    assert.equal(doneRes.status, 'done');
    assert.equal(doneRes.completed, true);
    assert.equal(doneRes.steps, 3);
    assert.equal(doneRes.summary, 'Finished cleanly.');
    assert.equal(doneRes.consecutiveFailures, 0);
    assert.deepEqual(policyStages, ['observe', 'observe', 'execute', 'observe']);
    assert.deepEqual(progressStatuses, ['running', 'done']);

    // 2. Explicit fail action.
    const failRes = await runVisionActionLoop({
      maxSteps: 5,
      timeoutMs: 5000,
      observe: async () => ({}),
      decideAction: async () => ({ type: 'fail', reason: 'Dialog missing.' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => ({}),
    });
    assert.equal(failRes.status, 'failed');
    assert.equal(failRes.completed, false);
    assert.equal(failRes.reason, 'Dialog missing.');

    // 3. maxSteps reached.
    const maxStepRes = await runVisionActionLoop({
      maxSteps: 2,
      timeoutMs: 5000,
      observe: async () => ({}),
      decideAction: async () => ({ type: 'wait' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => ({ ok: true }),
    });
    assert.equal(maxStepRes.status, 'max_steps');
    assert.equal(maxStepRes.steps, 2);

    // 4. maxConsecutiveFailures reached via executeAction returning { ok: false }.
    const maxFailRes = await runVisionActionLoop({
      maxSteps: 5,
      timeoutMs: 5000,
      maxConsecutiveFailures: 2,
      observe: async () => ({}),
      decideAction: async () => ({ type: 'click' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => ({ ok: false, error: 'click missed' }),
    });
    assert.equal(maxFailRes.status, 'max_failures');
    assert.equal(maxFailRes.steps, 2);
    assert.equal(maxFailRes.consecutiveFailures, 2);
    assert.equal(maxFailRes.reason, 'click missed');

    // 5. Live policy flipped between observe and execute blocks execution.
    let observeDone = false;
    let execCalled = false;
    const policyRes = await runVisionActionLoop({
      maxSteps: 5,
      timeoutMs: 5000,
      checkLivePolicy: (stage) => {
        if (stage === 'execute' && observeDone) {
          return { allowed: false, reason: 'Read-Only turned on' };
        }
        return true;
      },
      observe: async () => {
        observeDone = true;
        return {};
      },
      decideAction: async () => ({ type: 'click' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => {
        execCalled = true;
        return { ok: true };
      },
    });
    assert.equal(policyRes.status, 'policy_blocked');
    assert.equal(policyRes.reason, 'Read-Only turned on');
    assert.equal(execCalled, false);

    // 6. checkAbort hook stops cleanly.
    const checkAbortRes = await runVisionActionLoop({
      maxSteps: 5,
      timeoutMs: 5000,
      checkAbort: () => ({ aborted: true, reason: 'Failsafe corner triggered' }),
      observe: async () => ({}),
      decideAction: async () => ({ type: 'click' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => ({}),
    });
    assert.equal(checkAbortRes.status, 'aborted');
    assert.equal(checkAbortRes.reason, 'Failsafe corner triggered');
    assert.equal(checkAbortRes.steps, 0);

    // 7. Shared total deadline timeout across steps.
    const timeoutRes = await runVisionActionLoop({
      maxSteps: 10,
      timeoutMs: 60,
      observe: async ({ signal }) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 500);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(new Error('aborted'));
            },
            { once: true }
          );
        });
        return {};
      },
      decideAction: async () => ({ type: 'click' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => ({}),
    });
    assert.equal(timeoutRes.status, 'timed_out');

    // 8. Caller AbortSignal aborts cleanly.
    const callerAc = new AbortController();
    callerAc.abort(new Error('user stop'));
    const abortRes = await runVisionActionLoop({
      maxSteps: 5,
      timeoutMs: 5000,
      signal: callerAc.signal,
      observe: async () => ({}),
      decideAction: async () => ({ type: 'click' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => ({}),
    });
    assert.equal(abortRes.status, 'aborted');
    assert.equal(abortRes.reason, 'user stop');
  });

  it('returns policy_blocked immediately when live policy flips during an errored observe/decide/execute step', async () => {
    let policyOk = true;
    const res = await runVisionActionLoop({
      maxSteps: 5,
      timeoutMs: 5000,
      checkLivePolicy: () => (policyOk ? { allowed: true } : { allowed: false, reason: 'Policy revoked mid-step' }),
      observe: async () => {
        policyOk = false;
        throw new Error('capture failed because policy flipped');
      },
      decideAction: async () => ({ type: 'done' }),
      validateAction: (raw) => /** @type {Record<string, unknown>} */ (raw),
      executeAction: async () => ({}),
    });
    assert.equal(res.status, 'policy_blocked');
    assert.equal(res.reason, 'Policy revoked mid-step');
  });
});
