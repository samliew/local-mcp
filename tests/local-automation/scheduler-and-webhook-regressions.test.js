// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir, waitFor } from '../helpers/test-utils.js';
import { InternalEventBus } from '../../src/shared/internal-event-bus.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { renderAutomationDashboardView } from '../../src/local-automation/dashboard-view.js';
import { AutomationEventTriggerManager } from '../../src/local-automation/event-trigger-manager.js';
import { validateWorkflowDefinition } from '../../src/local-automation/schema.js';
import { LocalAutomationService } from '../../src/local-automation/service.js';
import {
  collectStepReferences,
  hasDynamicPredicateStepReference,
  hasDynamicStepReference,
  interpolateValue,
} from '../../src/local-automation/template-engine.js';
import { buildMacroTools, createAutomationTools } from '../../src/local-automation/tools.js';
import { handleInboundWebhook, WebhookSecretStore } from '../../src/local-automation/webhook-trigger.js';
import { WorkflowRunner } from '../../src/local-automation/workflow-runner.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';

/**
 * @param {string} secret
 * @param {Buffer} body
 * @param {number} tsSec
 */
function sign(secret, body, tsSec) {
  const input = Buffer.concat([Buffer.from(`${tsSec}.`, 'utf8'), body]);
  return `sha256=${crypto.createHmac('sha256', secret).update(input).digest('hex')}`;
}

function makeMockRes() {
  const ee = new EventEmitter();
  const state = { statusCode: 0, headers: /** @type {Record<string, string>} */ ({}), body: '' };
  const res = Object.assign(ee, {
    writableEnded: false,
    headersSent: false,
    destroyed: false,
    setHeader(/** @type {string} */ k, /** @type {string} */ v) {
      state.headers[k.toLowerCase()] = String(v);
    },
    writeHead(/** @type {number} */ code, /** @type {Record<string, string>} */ headers = {}) {
      state.statusCode = code;
      for (const [k, v] of Object.entries(headers)) state.headers[k.toLowerCase()] = String(v);
      this.headersSent = true;
    },
    end(/** @type {string | Buffer | undefined} */ chunk) {
      if (chunk !== undefined) state.body += chunk.toString();
      this.writableEnded = true;
    },
  });
  return { res: /** @type {any} */ (res), state };
}

/**
 * @param {Buffer} body
 * @param {Record<string, string>} headers
 */
function makeReq(body, headers) {
  const req = /** @type {any} */ (new EventEmitter());
  req.method = 'POST';
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  req.pause = () => {};
  req.destroy = () => {};
  queueMicrotask(() => {
    req.emit('data', body);
    req.emit('end');
  });
  return req;
}

describe('local-automation scheduler and webhook regressions', () => {
  it('AUTO-C1: mustache interpolation runs in linear time without ReDoS and trims whitespace', () => {
    const evil = '{{' + ' '.repeat(1000) + 'a' + ' '.repeat(1000) + '!';
    const t0 = performance.now();
    const out = interpolateValue(evil, { inputs: { x: 'ok' } });
    const elapsedMs = performance.now() - t0;
    assert.equal(out, evil);
    assert.ok(elapsedMs < 100, `Expected linear-time evaluation, took ${elapsedMs.toFixed(1)}ms`);

    assert.equal(interpolateValue('{{  inputs.x  }}', { inputs: { x: 42 } }), 42);
    assert.equal(interpolateValue('v={{  inputs.x  }}!', { inputs: { x: 'ok' } }), 'v=ok!');
  });

  it('AUTO-H1: skipped onErrorStepId propagates to dependents & chained error handlers without deadlocking, respects inDegree, and handles abort', async (t) => {
    const tmpDir = await createTempDir('lmcp-auto-h1-', t);
    const store = new WorkflowStore({ workflowsDir: tmpDir });
    const readTool = () => ({
      readOnlyAllowed: true,
      isReadOnly: true,
      requiredScope: 'folder:read',
      isFederatedUntrusted: false,
    });
    const runner = new WorkflowRunner({
      workflowStore: store,
      dispatchTool: async (_svc, tool) => {
        if (tool === 'fail_me') throw new Error('boom');
        return { ok: true, tool };
      },
      inspectTool: readTool,
      approvalQueue: null,
      isReadOnly: () => false,
    });

    // Chained skipped error handlers + downstream dependent on skipped handler
    const wf = validateWorkflowDefinition({
      id: 'dag-err-chain',
      name: 'DAG Err Chain',
      steps: [
        { id: 's1', service: 'folder', tool: 'ok1', onErrorStepId: 'h1' },
        { id: 'h1', service: 'folder', tool: 'handler1', onErrorStepId: 'h2' },
        { id: 'h2', service: 'folder', tool: 'handler2' },
        { id: 'after', service: 'folder', tool: 'after_h1', dependsOn: ['h1'] },
      ],
    });
    const rec = await runner.run(wf, { trigger: 'manual', callerScopes: ['folder:read'] });
    assert.equal(rec.status, 'completed');
    assert.equal(rec.steps.s1.ok, true);
    assert.equal(rec.steps.h1.skipped, true);
    assert.equal(rec.steps.h2.skipped, true);
    assert.equal(rec.steps.after.ok, true);

    // Error handler respects sibling dependsOn (waits until sibling finishes before running)
    /** @type {string[]} */
    const order = [];
    const depRunner = new WorkflowRunner({
      workflowStore: store,
      dispatchTool: async (_svc, tool) => {
        if (tool === 'sib') {
          await new Promise((r) => setTimeout(r, 30));
          order.push('sib');
          return { ok: true };
        }
        if (tool === 'fail_me') {
          order.push('fail_me');
          throw new Error('boom');
        }
        order.push(tool);
        return { ok: true };
      },
      inspectTool: readTool,
      approvalQueue: null,
      isReadOnly: () => false,
    });
    const wfDepHandler = validateWorkflowDefinition({
      id: 'dag-err-indegree',
      name: 'DAG Err InDegree',
      steps: [
        { id: 's1', service: 'folder', tool: 'fail_me', onErrorStepId: 'h1' },
        { id: 'sib', service: 'folder', tool: 'sib' },
        { id: 'h1', service: 'folder', tool: 'handler1', dependsOn: ['sib'] },
      ],
    });
    const depRec = await depRunner.run(wfDepHandler, { trigger: 'manual', callerScopes: ['folder:read'] });
    assert.equal(depRec.status, 'completed');
    assert.ok(order.indexOf('sib') < order.indexOf('handler1'), `Expected sib before handler1, got ${order.join(',')}`);

    // Abort listener rejects/cancels cleanly
    const wfSlow = validateWorkflowDefinition({
      id: 'dag-abort',
      name: 'DAG Abort',
      steps: [{ id: 'slow', service: 'folder', tool: 'slow_op' }],
    });
    const slowRunner = new WorkflowRunner({
      workflowStore: store,
      dispatchTool: async (_svc, _tool, _args, ctx) =>
        new Promise((_res, rej) => {
          ctx.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        }),
      inspectTool: readTool,
      approvalQueue: null,
      isReadOnly: () => false,
    });
    const ac = new AbortController();
    const runPromise = slowRunner.run(wfSlow, { trigger: 'manual', callerScopes: ['folder:read'], signal: ac.signal });
    setTimeout(() => ac.abort(new Error('cancelled by test')), 20);
    const abortedRec = await runPromise;
    assert.equal(abortedRec.status, 'cancelled');
  });

  it('AUTO-H2: webhook 413, 403, and 429 responses do not consume replay keys', async (t) => {
    const tmpDir = await createTempDir('lmcp-auto-h2-', t);
    const secretStore = new WebhookSecretStore(path.join(tmpDir, 'webhook-secrets.json'));
    const secret = secretStore.generateSecret('wf-h2');
    const store = new WorkflowStore({ workflowsDir: tmpDir });
    const runner = new WorkflowRunner({
      workflowStore: store,
      dispatchTool: async () => ({ ok: true }),
      inspectTool: (_s, tool) => ({
        readOnlyAllowed: tool !== 'write_file',
        isReadOnly: tool !== 'write_file',
        requiredScope: tool !== 'write_file' ? 'folder:read' : 'folder:write',
        isFederatedUntrusted: false,
      }),
      approvalQueue: null,
      isReadOnly: () => false,
    });
    const wf = validateWorkflowDefinition({
      id: 'wf-h2',
      name: 'Webhook H2',
      webhook: { enabled: true, maxPayloadBytes: 1024, allowUnattendedWrite: false, requireTimestamp: true },
      steps: [{ id: 's1', service: 'folder', tool: 'read_file' }],
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const smallBody = Buffer.from('{"ok":1}', 'utf8');
    const bigBody = Buffer.from(JSON.stringify({ pad: 'x'.repeat(1200) }), 'utf8');
    const rateLimiter = new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 });

    const callHook = async (/** @type {Buffer} */ body, /** @type {any} */ extraDeps = {}) => {
      const req = makeReq(body, {
        'x-lmcp-signature': sign(secret, body, nowSec),
        'x-lmcp-timestamp': String(nowSec),
        'x-lmcp-delivery': 'deliv-retry-1',
      });
      const { res, state } = makeMockRes();
      await handleInboundWebhook(req, res, 'wf-h2', {
        isPaused: () => false,
        rateLimiter,
        secretStore,
        getWorkflow: () => wf,
        workflowRunner: runner,
        ...extraDeps,
      });
      return state;
    };

    // 413 should not consume deliveryId
    assert.equal((await callHook(bigBody)).statusCode, 413);
    // 429 should not consume deliveryId
    assert.equal((await callHook(smallBody, { maxConcurrentRuns: 1, inFlightCounter: { count: 1 } })).statusCode, 429);
    // 403 should not consume deliveryId
    const writeWf = validateWorkflowDefinition({
      ...wf,
      steps: [{ id: 's1', service: 'folder', tool: 'write_file' }],
    });
    assert.equal((await callHook(smallBody, { getWorkflow: () => writeWf })).statusCode, 403);
    // Retry with same deliveryId & valid signature now succeeds with 202
    assert.equal((await callHook(smallBody)).statusCode, 202);
    // Replaying the accepted deliveryId is now rejected with 401
    assert.equal((await callHook(smallBody)).statusCode, 401);
  });

  it('AUTO-H3: sync webhook returns 504 on timeout even when run() resolves cancelled, and aborts on client close', async (t) => {
    const tmpDir = await createTempDir('lmcp-auto-h3-', t);
    const secretStore = new WebhookSecretStore(path.join(tmpDir, 'webhook-secrets.json'));
    const secret = secretStore.generateSecret('wf-sync');
    const store = new WorkflowStore({ workflowsDir: tmpDir });
    const wf = validateWorkflowDefinition({
      id: 'wf-sync',
      name: 'Webhook Sync',
      webhook: { enabled: true, requireTimestamp: true },
      steps: [{ id: 's1', service: 'folder', tool: 'slow_op' }],
    });
    const runner = new WorkflowRunner({
      workflowStore: store,
      dispatchTool: async (_s, _t, _a, ctx) =>
        new Promise((_res, rej) => {
          ctx.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        }),
      inspectTool: () => ({
        readOnlyAllowed: true,
        isReadOnly: true,
        requiredScope: 'folder:read',
        isFederatedUntrusted: false,
      }),
      approvalQueue: null,
      isReadOnly: () => false,
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const body = Buffer.from('{}', 'utf8');
    const req = makeReq(body, {
      'x-lmcp-signature': sign(secret, body, nowSec),
      'x-lmcp-timestamp': String(nowSec),
      'x-lmcp-delivery': 'sync-to-1',
    });
    const { res, state } = makeMockRes();
    await handleInboundWebhook(req, res, 'wf-sync', {
      isPaused: () => false,
      rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 }),
      secretStore,
      getWorkflow: () => wf,
      workflowRunner: runner,
      sync: true,
      syncTimeoutMs: 60,
    });
    assert.equal(state.statusCode, 504);

    // Client close aborts execution before timeout
    let sawAbort = false;
    const closeRunner = /** @type {any} */ ({
      analyzeWorkflow: () => ({ requiredScopes: ['folder:read'], writeSteps: [] }),
      run: async (/** @type {any} */ _wf, /** @type {any} */ opts) =>
        new Promise((resolve) => {
          opts.signal.addEventListener('abort', () => {
            sawAbort = true;
            resolve({ runId: 'r1', status: 'cancelled', error: 'Client disconnected' });
          });
        }),
    });
    const body2 = Buffer.from('{"close":1}', 'utf8');
    const req2 = makeReq(body2, {
      'x-lmcp-signature': sign(secret, body2, nowSec),
      'x-lmcp-timestamp': String(nowSec),
      'x-lmcp-delivery': 'sync-close-1',
    });
    const mock2 = makeMockRes();
    const p2 = handleInboundWebhook(req2, mock2.res, 'wf-sync', {
      isPaused: () => false,
      rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 }),
      secretStore,
      getWorkflow: () => wf,
      workflowRunner: closeRunner,
      sync: true,
      syncTimeoutMs: 5000,
    });
    setTimeout(() => mock2.res.emit('close'), 20);
    await p2;
    assert.equal(sawAbort, true);
  });

  it('AUTO-H4: connector_webhook publishes ok: false for policy-skipped and cancelled workflows', async () => {
    const bus = new InternalEventBus();
    /** @type {any[]} */
    const results = [];
    bus.subscribe('connector_webhook_result', (evt) => results.push(evt.payload));
    const wf = validateWorkflowDefinition({
      id: 'wf-cw',
      name: 'CW',
      enabled: true,
      steps: [{ id: 's1', service: 'folder', tool: 'read' }],
      triggers: { connectorWebhook: { enabled: true, connectionId: 'c1', eventType: 'push' } },
    });
    let nextStatus = 'skipped';
    const mgr = new AutomationEventTriggerManager({
      eventBus: bus,
      getWorkflows: () => [wf],
      runWorkflow: async () => ({ status: nextStatus, error: `status=${nextStatus}` }),
    });
    mgr.start();
    try {
      bus.publish('connector_webhook', { connectionId: 'c1', eventType: 'push', eventId: 'ev-skip' });
      await waitFor(() => results.length === 1, { timeoutMs: 1000, intervalMs: 10 });
      assert.equal(results[0].ok, false);

      nextStatus = 'cancelled';
      bus.publish('connector_webhook', { connectionId: 'c1', eventType: 'push', eventId: 'ev-cancel' });
      await waitFor(() => results.length === 2, { timeoutMs: 1000, intervalMs: 10 });
      assert.equal(results[1].ok, false);

      nextStatus = 'completed';
      bus.publish('connector_webhook', { connectionId: 'c1', eventType: 'push', eventId: 'ev-ok' });
      await waitFor(() => results.length === 3, { timeoutMs: 1000, intervalMs: 10 });
      assert.equal(results[2].ok, true);
    } finally {
      mgr.stop();
    }
  });

  it('AUTO-H5: detects bracket step references, preserves context for bracket readers, and handles raw when predicates in dryRun()', async (t) => {
    assert.equal(hasDynamicStepReference('{{ steps["fetch"].output }}'), true);
    assert.equal(hasDynamicStepReference("{{ steps['fetch'].output }}"), true);
    assert.deepEqual([...collectStepReferences('{{ steps["fetch"].a }} {{ steps[\'parse\'].b }}')], ['fetch', 'parse']);
    assert.equal(hasDynamicPredicateStepReference('steps.fetch.ok == true'), true);
    assert.equal(hasDynamicPredicateStepReference('steps["fetch"].ok == true'), true);
    assert.equal(hasDynamicPredicateStepReference('inputs.flag == true'), false);

    const tmpDir = await createTempDir('lmcp-auto-h5-', t);
    const store = new WorkflowStore({ workflowsDir: tmpDir });
    const runner = new WorkflowRunner({
      workflowStore: store,
      dispatchTool: async (_s, tool, args) => {
        if (tool === 'read') return { value: 'hello-bracket' };
        return { echoed: args.v };
      },
      inspectTool: () => ({
        readOnlyAllowed: true,
        isReadOnly: true,
        requiredScope: 'folder:read',
        isFederatedUntrusted: false,
      }),
      approvalQueue: null,
      isReadOnly: () => false,
    });
    const wf = validateWorkflowDefinition({
      id: 'wf-h5',
      name: 'H5',
      steps: [
        { id: 'fetch', service: 'folder', tool: 'read' },
        {
          id: 'next',
          service: 'folder',
          tool: 'echo',
          dependsOn: ['fetch'],
          when: 'steps["fetch"].ok == true',
          args: { v: '{{ steps["fetch"].output.value }}' },
        },
      ],
    });
    const plan = runner.dryRun(wf, {});
    const nextStep = plan.steps.find((s) => s.id === 'next');
    assert.equal(nextStep?.wouldSkip, null);
    assert.equal(nextStep?.hasDynamicStepArgs, true);

    const rec = await runner.run(wf, { trigger: 'manual', callerScopes: ['folder:read'] });
    assert.equal(rec.status, 'completed');
    assert.deepEqual(rec.steps.next.output, { echoed: 'hello-bracket' });
  });

  it('AUTO-H6: workflow create/update approval requests include structured preview with writeSteps, unattended writes, exposeAsTool, and allowRemoteMcp', async () => {
    const mem = new Map();
    const store = /** @type {any} */ ({
      get: (/** @type {string} */ id) => mem.get(id) ?? null,
      list: () => [...mem.values()],
      upsert: async (/** @type {any} */ wf) => {
        mem.set(wf.id, wf);
        return wf;
      },
      delete: async (/** @type {string} */ id) => mem.delete(id),
    });
    /** @type {Array<{ toolName: string, summary: string, opts: any }>} */
    const approvals = [];
    const tools = createAutomationTools({
      getStore: () => store,
      getRunner: () =>
        /** @type {any} */ ({
          analyzeWorkflow: () => ({
            requiredScopes: ['folder:write'],
            writeSteps: [{ id: 'w1', service: 'folder', tool: 'write_file', hasDynamicArgs: false }],
          }),
        }),
      getScheduler: () => /** @type {any} */ ({}),
      isEffectiveReadOnly: () => false,
      requireApproval: async (toolName, summary, opts) => {
        approvals.push({ toolName, summary, opts });
      },
      getPanelState: () => ({}),
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const doc = {
      id: 'wf-risky',
      name: 'Risky WF',
      exposeAsTool: true,
      allowRemoteMcp: true,
      schedule: { enabled: true, cron: '0 * * * *', timezone: 'UTC', allowUnattendedWrite: true },
      steps: [{ id: 'w1', service: 'folder', tool: 'write_file' }],
    };
    await /** @type {any} */ (byName.get('automation_workflow_create'))?.handler(
      { document: doc },
      { isLocalhost: true }
    );
    await /** @type {any} */ (byName.get('automation_workflow_update'))?.handler(
      { document: doc },
      { isLocalhost: true }
    );
    assert.equal(approvals.length, 2);
    for (const a of approvals) {
      assert.equal(a.opts.grantable, false);
      assert.equal(a.opts.preview.kind, 'workflow');
      assert.match(a.opts.preview.fields.WriteSteps, /w1/);
      assert.match(a.opts.preview.fields.UnattendedWriteTriggers, /cron/);
      assert.equal(a.opts.preview.fields.ExposeAsTool, 'Yes');
      assert.equal(a.opts.preview.fields.AllowRemoteMcp, 'Yes');
    }
  });

  it('AUTO-H7: buildMacroTools disambiguates colliding >58-char IDs and LocalAutomationService resolves visibility by workflowId map', async (t) => {
    const tmpDir = await createTempDir('lmcp-auto-h7-', t);
    const prefix = 'a'.repeat(58);
    const id1 = `${prefix}-one`;
    const id2 = `${prefix}-two`;
    const wf1 = validateWorkflowDefinition({
      id: id1,
      name: 'Long One',
      exposeAsTool: true,
      allowRemoteMcp: false,
      steps: [{ id: 's1', service: 'folder', tool: 'read' }],
    });
    const wf2 = validateWorkflowDefinition({
      id: id2,
      name: 'Long Two',
      exposeAsTool: true,
      allowRemoteMcp: true,
      steps: [{ id: 's1', service: 'folder', tool: 'read' }],
    });

    const svc = new LocalAutomationService({ dataDir: tmpDir, isEnforceRemoteTargetOptIn: () => true });
    await svc.getWorkflowStore().upsert(wf1);
    await svc.getWorkflowStore().upsert(wf2);
    svc.syncMacroTools();

    const macros = buildMacroTools({
      getStore: () => svc.getWorkflowStore(),
      getRunner: () => svc.getWorkflowRunner(),
    });
    assert.equal(macros.length, 2);
    assert.notEqual(macros[0].name, macros[1].name);
    assert.ok(macros[0].name.length <= 64);
    assert.ok(macros[1].name.length <= 64);

    const t1 = /** @type {any} */ (svc._tools.get(macros[0].name));
    const t2 = /** @type {any} */ (svc._tools.get(macros[1].name));
    assert.equal(svc._isToolVisibleForCaller(t1, { isLocalhost: true }), true);
    assert.equal(svc._isToolVisibleForCaller(t2, { isLocalhost: true }), true);
    assert.equal(svc._isToolVisibleForCaller(t1, { isRemoteClient: true }), false);
    assert.equal(svc._isToolVisibleForCaller(t2, { isRemoteClient: true }), true);
  });

  it('UI-H5: renderAutomationDashboardView derives Workflow Duration sparkline from recentRuns', () => {
    const html = renderAutomationDashboardView({
      settings: {},
      workflows: [],
      schedules: [],
      activeRuns: [],
      recentRuns: [
        { runId: 'r1', workflowId: 'w1', status: 'completed', durationMs: 120 },
        { runId: 'r2', workflowId: 'w1', status: 'completed', durationMs: 340 },
      ],
      tools: [],
      audit: [],
    });
    assert.ok(html.includes('120'), 'Sparkline should include recentRuns durationMs 120');
    assert.ok(html.includes('340'), 'Sparkline should include recentRuns durationMs 340');
    assert.ok(!html.includes('No data yet') || html.includes('data-values="[120,340]"') || html.includes('120,340'));
  });
});
