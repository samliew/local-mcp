// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { WorkflowRunner } from '../../src/local-automation/workflow-runner.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('local-automation wave4 completeness', () => {
  it('applies retryBackoffMs between read-only retry attempts', async (t) => {
    const dir = await createTempDir('lmcp-auto-backoff-', t);
    const store = new WorkflowStore({ dataDir: dir });
    /** @type {number[]} */
    const callTimes = [];
    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'db:read', isFederatedUntrusted: false }),
      dispatchTool: async () => {
        callTimes.push(Date.now());
        if (callTimes.length < 3) throw new Error('transient');
        return { ok: true, attempt: callTimes.length };
      },
    });

    const wf = store.upsert({
      id: 'wf_backoff',
      name: 'Backoff Test',
      steps: [
        {
          id: 'step_a',
          service: 'db',
          tool: 'get',
          args: {},
          retries: 2,
          retryBackoffMs: 25,
          readOnlyHint: true,
        },
      ],
    });

    const run = await runner.run(wf, { callerScopes: ['db:read'], trigger: 'manual' });
    assert.equal(run.status, 'completed');
    assert.equal(run.steps.step_a.attempts, 3);
    assert.equal(callTimes.length, 3);
    assert.ok(
      callTimes[1] - callTimes[0] >= 15,
      `expected backoff before retry 1, got ${callTimes[1] - callTimes[0]}ms`
    );
    assert.ok(
      callTimes[2] - callTimes[1] >= 35,
      `expected exponential backoff before retry 2, got ${callTimes[2] - callTimes[1]}ms`
    );
  });

  it('executes forEach steps with item/index context and maxItems cap', async (t) => {
    const dir = await createTempDir('lmcp-auto-foreach-', t);
    const store = new WorkflowStore({ dataDir: dir });
    const seen = [];
    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'db:read', isFederatedUntrusted: false }),
      dispatchTool: async (_db, _tool, args) => {
        seen.push(args);
        return { echoed: args.val, idx: args.idx };
      },
    });

    const wf = store.upsert({
      id: 'wf_foreach',
      name: 'ForEach Test',
      inputs: { list: { type: 'array', required: true } },
      steps: [
        {
          id: 'loop_step',
          service: 'db',
          tool: 'echo',
          args: { val: '{{ item }}', idx: '{{ index }}' },
          forEach: { items: '{{ inputs.list }}', maxItems: 2, concurrency: 2 },
          readOnlyHint: true,
        },
      ],
    });

    const run = await runner.run(wf, {
      callerScopes: ['db:read'],
      inputs: { list: ['alpha', 'beta', 'gamma'] },
      trigger: 'manual',
    });
    assert.equal(run.status, 'completed');
    assert.equal(seen.length, 2);
    assert.deepEqual(run.steps.loop_step.output, [
      { echoed: 'alpha', idx: 0 },
      { echoed: 'beta', idx: 1 },
    ]);
  });

  it('runs onErrorStepId when source step fails and skips it when source step succeeds', async (t) => {
    const dir = await createTempDir('lmcp-auto-onerror-', t);
    const store = new WorkflowStore({ dataDir: dir });
    let shouldFail = true;
    /** @type {string[]} */
    const called = [];
    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'db:read', isFederatedUntrusted: false }),
      dispatchTool: async (_db, tool) => {
        called.push(tool);
        if (tool === 'primary' && shouldFail) throw new Error('boom');
        return { from: tool };
      },
    });

    const wf = store.upsert({
      id: 'wf_onerror',
      name: 'OnErrorStepId Test',
      steps: [
        {
          id: 'main_step',
          service: 'db',
          tool: 'primary',
          args: {},
          onErrorStepId: 'fallback_step',
          readOnlyHint: true,
        },
        {
          id: 'fallback_step',
          service: 'db',
          tool: 'fallback',
          args: {},
          readOnlyHint: true,
        },
      ],
    });

    const failRun = await runner.run(wf, { callerScopes: ['db:read'], trigger: 'manual' });
    assert.equal(failRun.status, 'completed');
    assert.equal(failRun.steps.main_step.ok, false);
    assert.equal(failRun.steps.fallback_step.ok, true);
    assert.deepEqual(called, ['primary', 'fallback']);

    called.length = 0;
    shouldFail = false;
    const okRun = await runner.run(wf, { callerScopes: ['db:read'], trigger: 'manual' });
    assert.equal(okRun.status, 'completed');
    assert.equal(okRun.steps.main_step.ok, true);
    assert.equal(okRun.steps.fallback_step.skipped, true);
    assert.deepEqual(called, ['primary']);
  });

  it('runs shared onErrorStepId even if another step targeting it succeeds first', async (t) => {
    const dir = await createTempDir('lmcp-auto-shared-err-', t);
    const store = new WorkflowStore({ dataDir: dir });
    /** @type {string[]} */
    const called = [];
    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'db:read', isFederatedUntrusted: false }),
      dispatchTool: async (_db, tool) => {
        called.push(tool);
        if (tool === 'slow_fail') {
          await new Promise((r) => setTimeout(r, 20));
          throw new Error('late failure');
        }
        return { ok: true };
      },
    });

    const wf = store.upsert({
      id: 'wf_shared_err',
      name: 'Shared Error Handler',
      steps: [
        { id: 'fast_ok', service: 'db', tool: 'fast_ok', args: {}, onErrorStepId: 'handler', readOnlyHint: true },
        { id: 'slow_fail', service: 'db', tool: 'slow_fail', args: {}, onErrorStepId: 'handler', readOnlyHint: true },
        { id: 'handler', service: 'db', tool: 'notify', args: {}, readOnlyHint: true },
      ],
    });

    const run = await runner.run(wf, { callerScopes: ['db:read'], trigger: 'manual' });
    assert.equal(run.status, 'completed');
    assert.equal(run.steps.fast_ok.ok, true);
    assert.equal(run.steps.slow_fail.ok, false);
    assert.equal(run.steps.handler.ok, true);
    assert.equal(run.steps.handler.skipped, false);
    assert.ok(called.includes('notify'));
  });

  it('enriches dryRun previews and increments WorkflowStore.version on mutations', async (t) => {
    const dir = await createTempDir('lmcp-auto-dryrun-', t);
    const store = new WorkflowStore({ dataDir: dir });
    const v0 = store.version;
    const wf = store.upsert({
      id: 'wf_dryrun',
      name: 'DryRun Rich',
      inputs: { flag: { type: 'boolean', default: false } },
      steps: [
        {
          id: 's1',
          service: 'db',
          tool: 'get',
          args: {},
          when: 'inputs.flag',
          retries: 1,
          retryBackoffMs: 50,
          timeoutMs: 5000,
          readOnlyHint: true,
        },
      ],
    });
    assert.ok(store.version > v0);
    const v1 = store.version;
    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'db:read', isFederatedUntrusted: false }),
      dispatchTool: async () => ({ ok: true }),
    });
    const plan = runner.dryRun(wf, { flag: false });
    assert.equal(plan.steps[0].wouldSkip, true);
    assert.equal(plan.steps[0].when, 'inputs.flag');
    assert.equal(plan.steps[0].onError, 'fail');
    assert.equal(plan.steps[0].retries, 1);
    assert.equal(plan.steps[0].retryBackoffMs, 50);
    assert.equal(plan.steps[0].timeoutMs, 5000);
    store.delete(wf.id);
    assert.ok(store.version > v1);
  });
});
