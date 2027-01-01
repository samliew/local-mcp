// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_AGENT_STEP_TIMEOUT_MS,
  MAX_STEP_TIMEOUT_MS,
  MAX_WORKFLOW_TIMEOUT_MS,
  validateWorkflowDefinition,
} from '../../src/local-automation/schema.js';
import { WorkflowRunner } from '../../src/local-automation/workflow-runner.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

describe('Phase 4.2: Local Automation DAG integration for local-agents', () => {
  it('allows 15m step timeout only for service="agents" and keeps 120s cap for other services', () => {
    assert.equal(MAX_STEP_TIMEOUT_MS, 120_000);
    assert.equal(MAX_AGENT_STEP_TIMEOUT_MS, 900_000);
    assert.equal(MAX_WORKFLOW_TIMEOUT_MS, 1_800_000);

    const agentWf = validateWorkflowDefinition({
      id: 'agent-long-wait',
      name: 'Agent Long Wait',
      steps: [
        {
          id: 'wait-1',
          service: 'agents',
          tool: 'agent_wait',
          args: { run_id: 'run_1' },
          timeoutMs: MAX_AGENT_STEP_TIMEOUT_MS,
        },
      ],
    });
    assert.equal(agentWf.steps[0].timeoutMs, 900_000);

    assert.throws(
      () =>
        validateWorkflowDefinition({
          id: 'folder-too-long',
          name: 'Folder Too Long',
          steps: [
            {
              id: 'read-1',
              service: 'folder',
              tool: 'read_file',
              args: { mount: 'ws', path: 'a.txt' },
              timeoutMs: 180_000,
            },
          ],
        }),
      /cannot exceed 120000ms for service \\?"folder\\?"/i
    );
  });

  it('executes a fan-out/fan-in DAG with two parallel mock agents steps followed by a checkpoint step', async (t) => {
    const tmpDir = await createTempDir('lmcp-agents-dag-', t);
    const store = new WorkflowStore({ workflowsDir: path.join(tmpDir, 'workflows') });
    /** @type {string[]} */
    const started = [];
    /** @type {string[]} */
    const finished = [];

    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: (_svc, tool) => ({
        isReadOnly: tool === 'agent_wait',
        requiredScope: tool === 'agent_wait' ? 'agents:read' : 'agents:write',
        isFederatedUntrusted: false,
      }),
      approvalQueue: /** @type {any} */ ({
        requestApproval: async () => ({ approved: true }),
      }),
      dispatchTool: async (service, tool, args) => {
        const key = `${service}.${tool}:${String(args.profile ?? args.run_id ?? args.title ?? '')}`;
        started.push(key);
        if (tool === 'agent_run') {
          await new Promise((r) => setTimeout(r, 20));
          finished.push(key);
          return { run_id: `run_${String(args.profile)}` };
        }
        if (tool === 'agent_wait') {
          finished.push(key);
          return { status: 'completed', summary: `done ${String(args.run_id)}` };
        }
        finished.push(key);
        return { ok: true, checkpoint_id: 'ckpt_1' };
      },
    });

    const wf = validateWorkflowDefinition({
      id: 'parallel-agents',
      name: 'Parallel Agents Fan-Out/Fan-In',
      steps: [
        { id: 'plan', service: 'agents', tool: 'agent_run', args: { profile: 'planner', prompt: 'plan' } },
        { id: 'review', service: 'agents', tool: 'agent_run', args: { profile: 'reviewer', prompt: 'review' } },
        {
          id: 'wait_plan',
          service: 'agents',
          tool: 'agent_wait',
          args: { run_id: '{{steps.plan.output.run_id}}' },
          dependsOn: ['plan'],
          timeoutMs: 600_000,
        },
        {
          id: 'wait_review',
          service: 'agents',
          tool: 'agent_wait',
          args: { run_id: '{{steps.review.output.run_id}}' },
          dependsOn: ['review'],
          timeoutMs: 600_000,
        },
        {
          id: 'checkpoint',
          service: 'folder',
          tool: 'folder_checkpoint_create',
          args: { mount: 'ws', title: 'Fan-in result', snapshot_ids: [] },
          dependsOn: ['wait_plan', 'wait_review'],
        },
      ],
    });

    const record = await runner.run(wf, {
      trigger: 'mcp',
      callerScopes: ['agents:read', 'agents:write', 'folder:write'],
    });
    assert.equal(record.status, 'completed');
    assert.equal(Object.keys(record.steps).length, 5);
    assert.equal(record.steps.wait_plan.ok, true);
    assert.equal(record.steps.wait_review.ok, true);
    assert.equal(record.steps.checkpoint.ok, true);
    assert.ok(started.includes('agents.agent_run:planner'));
    assert.ok(started.includes('agents.agent_run:reviewer'));
    assert.ok(finished.includes('folder.folder_checkpoint_create:Fan-in result'));
  });

  it('blocks agents.agent_run on cron and webhook triggers even when allowUnattendedWrite is true', async (t) => {
    const tmpDir = await createTempDir('lmcp-agents-unattended-', t);
    const store = new WorkflowStore({ workflowsDir: path.join(tmpDir, 'workflows') });
    let dispatched = false;

    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: () => ({ isReadOnly: false, requiredScope: 'agents:write', isFederatedUntrusted: false }),
      dispatchTool: async () => {
        dispatched = true;
        return { ok: true };
      },
    });

    const wf = validateWorkflowDefinition({
      id: 'cron-agent',
      name: 'Cron Agent',
      schedule: {
        enabled: true,
        cron: '0 * * * *',
        timezone: 'UTC',
        missedRunPolicy: 'skip',
        allowUnattendedWrite: true,
        notifyOn: 'failure',
      },
      webhook: {
        enabled: true,
        allowUnattendedWrite: true,
        maxPayloadBytes: 65_536,
        maxSkewSeconds: 300,
        notifyOn: 'failure',
      },
      steps: [{ id: 's1', service: 'agents', tool: 'agent_run', args: { profile: 'coder', prompt: 'hi' } }],
    });

    for (const trigger of /** @type {const} */ ([
      'cron',
      'webhook',
      'file_watch',
      'download_complete',
      'connector_webhook',
    ])) {
      await assert.rejects(
        () => runner.run(wf, { trigger, skipApproval: true, callerScopes: ['agents:write'] }),
        /cannot run on non-interactive trigger/i
      );
    }
    assert.equal(dispatched, false);
  });

  it('cancels in-flight agents workflow cleanly via cancelAll()', async (t) => {
    const tmpDir = await createTempDir('lmcp-agents-cancel-', t);
    const store = new WorkflowStore({ workflowsDir: path.join(tmpDir, 'workflows') });
    let stepStarted = false;
    let signalAborted = false;

    const runner = new WorkflowRunner({
      workflowStore: store,
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'agents:read', isFederatedUntrusted: false }),
      dispatchTool: async (_svc, _tool, _args, ctx) => {
        stepStarted = true;
        await new Promise((_resolve, reject) => {
          ctx.signal?.addEventListener(
            'abort',
            () => {
              signalAborted = true;
              reject(ctx.signal?.reason ?? new Error('aborted'));
            },
            { once: true }
          );
        });
      },
    });

    const wf = validateWorkflowDefinition({
      id: 'cancel-agent-wf',
      name: 'Cancel Agent Workflow',
      steps: [{ id: 'wait', service: 'agents', tool: 'agent_wait', args: { run_id: 'r1' }, timeoutMs: 600_000 }],
    });

    const runPromise = runner.run(wf, { trigger: 'manual', callerScopes: ['agents:read'] });
    await waitFor(() => stepStarted, { timeoutMs: 2000 });
    runner.cancelAll();

    const rec = await runPromise;
    assert.equal(signalAborted, true);
    assert.equal(rec.status, 'cancelled');
  });
});
