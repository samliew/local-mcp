// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir, waitFor } from '../helpers/test-utils.js';
import { validateWorkflowDefinition } from '../../src/local-automation/schema.js';
import { WorkflowRunner, verifyWorkflowApprovalGrant } from '../../src/local-automation/workflow-runner.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';

describe('Local Automation — WorkflowRunner', () => {
  it('executes DAG layers in topological order, supports when skip and onError continue', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-runner-1-'));
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      /** @type {string[]} */
      const order = [];
      const runner = new WorkflowRunner({
        workflowStore: store,
        dispatchTool: async (_svc, _tool, args, ctx) => {
          order.push(ctx.stepId);
          if (ctx.stepId === 'fail_soft') {
            throw new Error('non-fatal error');
          }
          return { content: [{ type: 'text', text: JSON.stringify({ step: ctx.stepId, args }) }] };
        },
        inspectTool: () => ({ isReadOnly: true, requiredScope: 'folder:read', isFederatedUntrusted: false }),
      });

      const wf = validateWorkflowDefinition({
        id: 'dag-test',
        name: 'DAG Test',
        inputs: {
          runOptional: { type: 'boolean', default: false },
        },
        steps: [
          { id: 's1', service: 'folder', tool: 'folder_list', args: { path: '.' }, readOnlyHint: true },
          {
            id: 'fail_soft',
            service: 'folder',
            tool: 'folder_read',
            dependsOn: ['s1'],
            onError: 'continue',
            readOnlyHint: true,
          },
          {
            id: 'skipped_step',
            service: 'folder',
            tool: 'folder_read',
            dependsOn: ['s1'],
            when: 'inputs.runOptional == true',
            readOnlyHint: true,
          },
          {
            id: 'final',
            service: 'folder',
            tool: 'folder_stat',
            dependsOn: ['fail_soft', 'skipped_step'],
            args: { prev: '{{ steps.s1.output.step }}' },
            readOnlyHint: true,
          },
        ],
      });

      const plan = runner.dryRun(wf, {});
      assert.equal(plan.layers.length, 3);
      assert.deepEqual(plan.layers[0], ['s1']);

      const record = await runner.run(wf, {
        inputs: {},
        trigger: 'manual',
        callerScopes: ['folder:read'],
      });
      assert.equal(record.status, 'completed');
      assert.equal(order[0], 's1');
      assert.equal(order[order.length - 1], 'final');
      assert.equal(record.steps['skipped_step']?.skipped, true);
      assert.equal(record.steps['fail_soft']?.ok, false);
      assert.deepEqual(record.steps['final']?.output, {
        step: 'final',
        args: { prev: 's1' },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces static scope union preflight and TOCTOU Read-Only mode', async (t) => {
    const tmpDir = await createTempDir('lmcp-runner-2-', t);
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      let readOnlyNow = false;
      const runner = new WorkflowRunner({
        workflowStore: store,
        isReadOnly: () => readOnlyNow,
        dispatchTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }),
        inspectTool: (_svc, tool) => ({
          isReadOnly: tool === 'folder_list',
          requiredScope: tool === 'folder_list' ? 'folder:read' : 'folder:write',
          isFederatedUntrusted: false,
        }),
      });

      const wf = validateWorkflowDefinition({
        id: 'write-wf',
        name: 'Write WF',
        steps: [
          { id: 'r1', service: 'folder', tool: 'folder_list', readOnlyHint: true },
          { id: 'w1', service: 'folder', tool: 'folder_write', dependsOn: ['r1'] },
        ],
      });

      // Missing folder:write scope fails preflight
      await assert.rejects(
        () => runner.run(wf, { callerScopes: ['folder:read'], trigger: 'mcp' }),
        /Missing required scope/i
      );

      // Read-only mode blocks write steps
      readOnlyNow = true;
      await assert.rejects(
        () => runner.run(wf, { callerScopes: ['folder:read', 'folder:write'], trigger: 'mcp' }),
        /Read-Only/i
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('requests one aggregated ApprovalQueue prompt and passes verifiable grant token to write steps', async (t) => {
    const tmpDir = await createTempDir('lmcp-runner-3-', t);
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      const approvalQueue = new ApprovalQueue();
      let grantVerified = false;

      const runner = new WorkflowRunner({
        workflowStore: store,
        approvalQueue,
        dispatchTool: async (_svc, _tool, _args, ctx) => {
          if (ctx.stepId === 'w1') {
            grantVerified = verifyWorkflowApprovalGrant(ctx.grantToken, ctx.workflowRunId, 'w1');
          }
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
        inspectTool: (_svc, tool) => ({
          isReadOnly: tool === 'folder_list',
          requiredScope: tool === 'folder_list' ? 'folder:read' : 'folder:write',
          isFederatedUntrusted: false,
        }),
      });

      const wf = validateWorkflowDefinition({
        id: 'approved-wf',
        name: 'Approved WF',
        steps: [
          { id: 'r1', service: 'folder', tool: 'folder_list', readOnlyHint: true },
          {
            id: 'w1',
            service: 'folder',
            tool: 'folder_write',
            dependsOn: ['r1'],
            args: { data: '{{ steps.r1.output }}' },
          },
        ],
      });

      const runPromise = runner.run(wf, {
        callerScopes: ['folder:read', 'folder:write'],
        trigger: 'mcp',
      });

      // Approve the single aggregated prompt
      await waitFor(() => approvalQueue.getPending().length > 0);
      const pending = approvalQueue.getPending();
      assert.equal(pending.length, 1);
      assert.ok(String(pending[0].argsSummary || '').includes('dynamic'));
      approvalQueue.decide(pending[0].id, true);

      const rec = await runPromise;
      assert.equal(rec.status, 'completed');
      assert.equal(grantVerified, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('WorkflowRunner fail-closed unknown tool classification', () => {
  it('treats unknown tools as write steps even when step.readOnlyHint is true', () => {
    const runner = new WorkflowRunner({
      workflowStore: /** @type {any} */ ({}),
      dispatchTool: async () => ({ ok: true }),
      inspectTool: () => null,
    });
    const cls = runner.classifyStep({
      id: 's1',
      service: 'folder',
      tool: 'nonexistent_tool',
      args: {},
      dependsOn: [],
      onError: 'fail',
      retries: 0,
      timeoutMs: 5000,
      readOnlyHint: true,
    });
    assert.equal(cls.isReadOnly, false);
    assert.equal(cls.requiredScope, 'folder:write');
  });

  it('propagates clientIp to ApprovalQueue and AuditLog entries', async (t) => {
    const tmpDir = await createTempDir('lmcp-runner-ip-', t);
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      const approvalQueue = new ApprovalQueue();
      const auditLog = new AuditLog({ maxEntries: 20 });
      const runner = new WorkflowRunner({
        workflowStore: store,
        approvalQueue,
        auditLog,
        dispatchTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }),
        inspectTool: () => ({ isReadOnly: false, requiredScope: 'folder:write', isFederatedUntrusted: false }),
      });

      const wf = validateWorkflowDefinition({
        id: 'ip-wf',
        name: 'IP WF',
        steps: [{ id: 'w1', service: 'folder', tool: 'folder_write' }],
      });

      const runPromise = runner.run(wf, {
        callerScopes: ['folder:write'],
        trigger: 'webhook',
        clientIp: '203.0.113.42',
      });

      await waitFor(() => approvalQueue.getPending().length > 0);
      const pending = approvalQueue.getPending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0].clientIp, '203.0.113.42');
      approvalQueue.decide(pending[0].id, true);

      const rec = await runPromise;
      assert.equal(rec.status, 'completed');
      const entries = auditLog.getRecent(5);
      assert.ok(entries.length >= 1);
      assert.equal(entries[0].clientIp, '203.0.113.42');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts inline secrets and truncates oversized step outputs in persisted workflow runs', async (t) => {
    const tmpDir = await createTempDir('lmcp-store-scrub-', t);
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      const huge = 'x'.repeat(80 * 1024);
      store.recordRun({
        runId: 'run-scrub-1',
        workflowId: 'wf-scrub',
        workflowName: 'Scrub Test',
        trigger: 'mcp',
        status: 'completed',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 12,
        error: null,
        steps: {
          s1: {
            stepId: 's1',
            service: 'connector',
            tool: 'connector_request',
            ok: true,
            skipped: false,
            durationMs: 10,
            attempts: 1,
            output: {
              apiKey: 'sk-super-secret-value-1234567890',
              token: 'ghp_1234567890abcdef1234567890abcdef1234',
              header: 'Authorization: Bearer my-secret-jwt-token-value',
              big: huge,
            },
          },
        },
      });

      const [saved] = store.listRuns({ workflowId: 'wf-scrub', limit: 1 });
      assert.ok(saved);
      const raw = JSON.stringify(saved);
      assert.ok(!raw.includes('sk-super-secret-value-1234567890'));
      assert.ok(!raw.includes('ghp_1234567890abcdef1234567890abcdef1234'));
      assert.ok(!raw.includes('my-secret-jwt-token-value'));
      assert.ok(raw.includes('truncated for storage'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
