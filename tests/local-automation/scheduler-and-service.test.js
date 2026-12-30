// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir, waitFor } from '../helpers/test-utils.js';
import {
  buildDraftMacroFromAuditCalls,
  renderAutomationDashboardView,
} from '../../src/local-automation/dashboard-view.js';
import { CronScheduler } from '../../src/local-automation/scheduler.js';
import { LocalAutomationService } from '../../src/local-automation/service.js';
import { WorkflowRunner } from '../../src/local-automation/workflow-runner.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../src/shared/settings-store.js';

describe('Local Automation — CronScheduler & LocalAutomationService', () => {
  it('blocks unattended cron writes by default and deduplicates same-minute triggers', async (t) => {
    const tmpDir = await createTempDir('lmcp-sched-', t);
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      let dispatchedCount = 0;

      const runner = new WorkflowRunner({
        workflowStore: store,
        dispatchTool: async () => {
          dispatchedCount += 1;
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
        inspectTool: (_svc, tool) => ({
          isReadOnly: tool === 'folder_list',
          requiredScope: tool === 'folder_list' ? 'folder:read' : 'folder:write',
          isFederatedUntrusted: false,
        }),
      });

      const scheduler = new CronScheduler({
        workflowStore: store,
        workflowRunner: runner,
        dataDir: tmpDir,
      });

      // 1. Write workflow without allowUnattendedWrite is skipped
      const writeWf = store.upsert({
        id: 'unattended-write-blocked',
        name: 'Blocked Write',
        schedule: { cron: '*/5 * * * *', enabled: true, timezone: 'UTC', allowUnattendedWrite: false },
        steps: [{ id: 'w1', service: 'folder', tool: 'folder_write' }],
      });

      const res1 = await scheduler.executeScheduledWorkflow(writeWf.id, new Date('2026-12-23T08:00:00Z'));
      assert.equal(res1.executed, false);
      assert.match(String(res1.skippedReason), /allowUnattendedWrite/i);
      assert.equal(dispatchedCount, 0);

      // 2. Read-only workflow executes once and deduplicates the same minute slot
      const readWf = store.upsert({
        id: 'hourly-read',
        name: 'Hourly Read',
        schedule: { cron: '0 * * * *', enabled: true, timezone: 'UTC', allowUnattendedWrite: false },
        steps: [{ id: 'r1', service: 'folder', tool: 'folder_list', readOnlyHint: true }],
      });

      const slotDate = new Date('2026-12-23T09:00:05Z');
      const r1 = await scheduler.executeScheduledWorkflow(readWf.id, slotDate);
      assert.equal(r1.executed, true);
      assert.equal(r1.run?.status, 'completed');
      assert.equal(dispatchedCount, 1);

      const r2 = await scheduler.executeScheduledWorkflow(readWf.id, new Date('2026-12-23T09:00:45Z'));
      assert.equal(r2.executed, false);
      assert.match(String(r2.skippedReason), /already ran|duplicate/i);
      assert.equal(dispatchedCount, 1);

      scheduler.start();
      const schedules = scheduler.listSchedules();
      assert.equal(schedules.length, 2);
      scheduler.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('registers automation_* tools, projects macro_<id> tools, and renders /automation view', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-auto-svc-'));
    try {
      const svc = new LocalAutomationService({
        enabled: true,
        dataDir: tmpDir,
        dispatchTool: async (_svc, _tool, args) => ({
          content: [{ type: 'text', text: JSON.stringify({ echoed: args }) }],
        }),
        inspectTool: () => ({ isReadOnly: true, requiredScope: 'folder:read', isFederatedUntrusted: false }),
      });

      await svc.start();
      svc.getWorkflowStore().upsert({
        id: 'quick-check',
        name: 'Quick Check',
        enabled: true,
        exposeAsTool: true,
        inputs: { target: { type: 'string', required: true } },
        steps: [
          {
            id: 's1',
            service: 'folder',
            tool: 'folder_list',
            args: { path: '{{ inputs.target }}' },
            readOnlyHint: true,
          },
        ],
      });
      svc.syncWorkflows();

      const toolsListRes = await svc._dispatchRpc(
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { method: 'token', scopes: ['automation:read', 'automation:write'], isLocalhost: true },
        '127.0.0.1',
        'POST',
        '/automation'
      );
      const rawTools = /** @type {any} */ (toolsListRes);
      const toolNames = (rawTools?.result?.tools ?? []).map((/** @type {any} */ t) => t.name);
      assert.ok(toolNames.includes('automation_workflow_list'));
      assert.ok(toolNames.includes('automation_workflow_dry_run'));
      assert.ok(toolNames.includes('macro_quick-check'));

      // Call macro_quick-check
      const callRes = await svc._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'macro_quick-check', arguments: { target: './src' } },
        },
        { method: 'token', scopes: ['automation:read', 'folder:read'], isLocalhost: true },
        '127.0.0.1',
        'POST',
        '/automation'
      );
      const text = /** @type {any} */ (callRes).result?.content?.[0]?.text ?? '';
      assert.ok(text.includes('./src'));

      // Render dashboard HTML (must have zero inline <style> tags)
      const html = renderAutomationDashboardView({
        settings: { services: { automation: DEFAULT_AUTOMATION_SETTINGS } },
        status: svc.getStatus(),
        workflows: svc.getWorkflowStore().list(),
        schedules: svc.getScheduler().listSchedules(),
        activeRuns: [],
        recentRuns: svc.getWorkflowStore().listRuns({ limit: 10 }),
        tools: svc.listRegisteredTools(),
        services: [svc.getStatus()],
      });
      assert.ok(html.includes('Local Automation'));
      assert.ok(!html.includes('<style'));

      await svc.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds draft macro YAML/JSON from 2+ audit tool calls and renders Audit-to-Macro Builder', () => {
    assert.throws(
      () =>
        buildDraftMacroFromAuditCalls([
          { service: 'folder', toolName: 'folder_list' },
          { service: 'automation', toolName: 'automation_workflow_list' },
          { service: 'automation', toolName: 'macro_daily' },
        ]),
      /at least 2/i
    );

    const yamlDraft = buildDraftMacroFromAuditCalls(
      [
        { service: 'folder', toolName: 'folder_list', argsSummary: '{"path":"."}' },
        { service: 'db', toolName: 'db_query', argsSummary: '{"sql":"SELECT 1"}' },
      ],
      { id: 'My Audit Macro!', name: 'Repo + DB Check', format: 'yaml' }
    );
    assert.equal(yamlDraft.workflow.id, 'my-audit-macro-');
    assert.equal(yamlDraft.workflow.exposeAsTool, true);
    assert.equal(yamlDraft.workflow.steps.length, 2);
    assert.deepEqual(yamlDraft.workflow.steps[0].dependsOn, []);
    assert.deepEqual(yamlDraft.workflow.steps[1].dependsOn, ['step_1']);
    assert.ok(yamlDraft.source.includes('folder_list'));
    assert.ok(yamlDraft.source.includes('db_query'));

    const jsonDraft = buildDraftMacroFromAuditCalls(
      [
        { service: 'folder', toolName: 'folder_list' },
        { service: 'connector', toolName: 'connector_request' },
      ],
      { id: 'json-macro', format: 'json' }
    );
    const parsed = JSON.parse(jsonDraft.source);
    assert.equal(parsed.id, 'json-macro');
    assert.equal(parsed.steps.length, 2);

    const html = renderAutomationDashboardView({
      settings: { services: { automation: DEFAULT_AUTOMATION_SETTINGS } },
      status: { serviceId: 'automation', name: 'Local Automation', enabled: true, state: 'running' },
      workflows: [],
      schedules: [],
      activeRuns: [],
      recentRuns: [],
      recentToolCalls: [
        {
          timestamp: '2026-12-23T08:00:00.000Z',
          service: 'folder',
          toolName: 'folder_list',
          argsSummary: '{"path":"."}',
        },
        {
          timestamp: '2026-12-23T08:01:00.000Z',
          service: 'db',
          toolName: 'db_query',
          argsSummary: '{"sql":"SELECT 1"}',
        },
      ],
      tools: [],
      services: [],
    });
    assert.ok(html.includes('Audit-to-Macro Builder'));
    assert.ok(html.includes('wf-from-audit'));
    assert.ok(html.includes('folder_list'));
    assert.ok(html.includes('db_query'));
  });

  it('allows read-only cron under Read-Only Mode, skips write cron, and catches up missedRunPolicy=run_once', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-sched-ro-'));
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      /** @type {string[]} */
      const dispatched = [];
      let automationReadOnly = true;
      let folderReadOnly = false;

      const runner = new WorkflowRunner({
        workflowStore: store,
        dispatchTool: async (_svc, tool) => {
          dispatched.push(tool);
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
        inspectTool: (_svc, tool) => ({
          isReadOnly: tool === 'folder_list',
          requiredScope: tool === 'folder_list' ? 'folder:read' : 'folder:write',
          isFederatedUntrusted: false,
        }),
      });

      const scheduler = new CronScheduler({
        workflowStore: store,
        workflowRunner: runner,
        dataDir: tmpDir,
        isReadOnly: (svcId) => (svcId === 'automation' ? automationReadOnly : folderReadOnly),
      });

      const roWf = store.upsert({
        id: 'ro-cron',
        name: 'Read-Only Cron',
        schedule: { cron: '* * * * *', enabled: true, timezone: 'UTC', missedRunPolicy: 'run_once' },
        steps: [{ id: 's1', service: 'folder', tool: 'folder_list', readOnlyHint: true }],
      });
      const wrWf = store.upsert({
        id: 'wr-cron',
        name: 'Write Cron',
        schedule: { cron: '*/5 * * * *', enabled: true, timezone: 'UTC', allowUnattendedWrite: true },
        steps: [{ id: 's1', service: 'folder', tool: 'folder_write' }],
      });

      // Read-only cron still runs even when automation is in Read-Only Mode
      const rRead = await scheduler.executeScheduledWorkflow(roWf.id, new Date('2026-12-23T10:00:00Z'));
      assert.equal(rRead.executed, true);

      // Write cron is skipped when Automation Read-Only Mode is active
      const rWrite1 = await scheduler.executeScheduledWorkflow(wrWf.id, new Date('2026-12-23T10:05:00Z'));
      assert.equal(rWrite1.executed, false);
      assert.match(String(rWrite1.skippedReason), /Global or Automation Read-Only/i);

      // Write cron is skipped when target service is in Read-Only Mode
      automationReadOnly = false;
      folderReadOnly = true;
      const rWrite2 = await scheduler.executeScheduledWorkflow(wrWf.id, new Date('2026-12-23T10:10:00Z'));
      assert.equal(rWrite2.executed, false);
      assert.match(String(rWrite2.skippedReason), /target service "folder"/i);

      // missedRunPolicy: 'run_once' triggers catch-up on start() when lastRunAt is in the past
      folderReadOnly = false;
      scheduler.start();
      await waitFor(() => dispatched.includes('folder_list'));
      scheduler.stop();
      assert.ok(dispatched.filter((t) => t === 'folder_list').length >= 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises automation_* MCP tools, macro input types, schedule toggle, and WorkflowStore CRUD', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-auto-tools-'));
    try {
      const svc = new LocalAutomationService({
        enabled: true,
        dataDir: tmpDir,
        dispatchTool: async (_svc, _tool, args) => ({
          content: [{ type: 'text', text: JSON.stringify({ ok: true, args }) }],
        }),
        inspectTool: (_svc, tool) => ({
          isReadOnly: tool === 'folder_list',
          requiredScope: tool === 'folder_list' ? 'folder:read' : 'folder:write',
          isFederatedUntrusted: false,
        }),
      });
      await svc.start();

      const store = svc.getWorkflowStore();
      // Write a corrupt file and non-workflow file to exercise load() skip branches
      fs.mkdirSync(store.workflowsDir, { recursive: true });
      fs.writeFileSync(path.join(store.workflowsDir, 'corrupt.yaml'), ':::not_valid_yaml:::', 'utf8');
      fs.writeFileSync(path.join(store.workflowsDir, 'notes.txt'), 'ignored', 'utf8');
      store.load();

      // Upsert in JSON format then overwrite in YAML format to exercise stale extension cleanup
      store.upsert(
        {
          id: 'multi-types',
          name: 'Multi Types Macro',
          description: 'Exercises all input types',
          enabled: true,
          exposeAsTool: true,
          inputs: {
            s: { type: 'string', description: 'str', required: true },
            n: { type: 'number', default: 5 },
            b: { type: 'boolean' },
            a: { type: 'array' },
            o: { type: 'object' },
          },
          schedule: { cron: '0 9 * * *', enabled: false, timezone: 'UTC', allowUnattendedWrite: false },
          steps: [{ id: 's1', service: 'folder', tool: 'folder_list', readOnlyHint: true }],
        },
        { format: 'json' }
      );
      store.upsert(
        {
          id: 'multi-types',
          name: 'Multi Types Macro',
          enabled: true,
          exposeAsTool: true,
          inputs: {
            s: { type: 'string', description: 'str', required: true },
            n: { type: 'number', default: 5 },
            b: { type: 'boolean' },
            a: { type: 'array' },
            o: { type: 'object' },
          },
          schedule: { cron: '0 9 * * *', enabled: false, timezone: 'UTC', allowUnattendedWrite: false },
          steps: [{ id: 's1', service: 'folder', tool: 'folder_list', readOnlyHint: true }],
        },
        { format: 'yaml' }
      );
      store.upsert({
        id: 'disabled-wf',
        name: 'Disabled WF',
        enabled: false,
        steps: [{ id: 's1', service: 'folder', tool: 'folder_list', readOnlyHint: true }],
      });
      svc.syncWorkflows();

      const auth = {
        method: /** @type {'token'} */ ('token'),
        scopes: ['automation:read', 'automation:write', 'folder:read', 'folder:write'],
      };
      /** @param {string} name @param {Record<string, unknown>} [args] */
      const call = (name, args = {}) =>
        svc._dispatchRpc(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
          auth,
          '127.0.0.1',
          'POST',
          '/automation'
        );

      const listAll = /** @type {any} */ (await call('automation_workflow_list', {}));
      assert.ok(listAll.result.content[0].text.includes('multi-types'));

      const listEnabled = /** @type {any} */ (await call('automation_workflow_list', { onlyEnabled: true }));
      assert.ok(!listEnabled.result.content[0].text.includes('disabled-wf'));

      const dryOk = /** @type {any} */ (
        await call('automation_workflow_dry_run', { id: 'multi-types', inputs: { s: 'hi' } })
      );
      assert.ok(dryOk.result.content[0].text.includes('multi-types'));

      const dryMiss = /** @type {any} */ (await call('automation_workflow_dry_run', { id: 'no-such' }));
      assert.ok(dryMiss.error || dryMiss.result?.isError);

      const runOk = /** @type {any} */ (
        await call('automation_workflow_run', { id: 'multi-types', inputs: { s: 'go' } })
      );
      assert.ok(runOk.result.content[0].text.includes('completed'));

      const runDisabled = /** @type {any} */ (await call('automation_workflow_run', { id: 'disabled-wf' }));
      assert.ok(runDisabled.error || runDisabled.result?.isError);

      const hist = /** @type {any} */ (
        await call('automation_workflow_history', { workflowId: 'multi-types', limit: 10 })
      );
      assert.ok(hist.result.content[0].text.includes('multi-types'));

      const schedList = /** @type {any} */ (await call('automation_schedule_list', {}));
      assert.ok(schedList.result.content[0].text.includes('multi-types'));

      const toggleOk = /** @type {any} */ (
        await call('automation_schedule_toggle', { id: 'multi-types', enabled: true })
      );
      assert.equal(toggleOk.result.isError, false);
      assert.equal(store.get('multi-types')?.schedule?.enabled, true);

      const toggleMiss = /** @type {any} */ (
        await call('automation_schedule_toggle', { id: 'disabled-wf', enabled: true })
      );
      assert.ok(toggleMiss.error || toggleMiss.result?.isError);

      const panelOpen = /** @type {any} */ (await call('automation_open_panel', {}));
      assert.ok(panelOpen.result.content[0].text.includes('workflows'));

      const panelState = /** @type {any} */ (await call('automation_app_get_state', {}));
      assert.ok(panelState.result.content[0].text.includes('workflows'));

      // Render dashboard with populated workflows, schedules, activeRuns, and recentRuns
      const richHtml = renderAutomationDashboardView({
        settings: { services: { automation: DEFAULT_AUTOMATION_SETTINGS } },
        status: svc.getStatus(),
        workflows: store.list(),
        schedules: svc.getScheduler().listSchedules(),
        activeRuns: [
          {
            runId: 'run-active',
            workflowId: 'multi-types',
            workflowName: 'Multi Types Macro',
            trigger: 'manual',
            status: 'running',
            startedAt: '2026-12-23T10:00:00Z',
            steps: [],
          },
        ],
        recentRuns: store.listRuns({ limit: 10 }),
        tools: svc.listRegisteredTools(),
        services: [svc.getStatus()],
      });
      assert.ok(richHtml.includes('multi-types'));
      assert.ok(richHtml.includes('run-active'));

      assert.equal(store.delete('disabled-wf'), true);
      assert.equal(store.delete('nonexistent'), false);

      await svc.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('counts workflowRuns, scheduledRuns, and failedRuns exactly once per completed/failed run', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-auto-telem-'));
    try {
      let shouldFail = false;
      const svc = new LocalAutomationService({
        enabled: true,
        dataDir: tmpDir,
        dispatchTool: async () => {
          if (shouldFail) throw new Error('boom');
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
        inspectTool: () => ({ isReadOnly: true, requiredScope: 'folder:read', isFederatedUntrusted: false }),
      });
      await svc.start();
      svc.getWorkflowStore().upsert({
        id: 'telem-wf',
        name: 'Telemetry WF',
        enabled: true,
        exposeAsTool: true,
        schedule: { cron: '*/5 * * * *', enabled: true, timezone: 'UTC', allowUnattendedWrite: false },
        steps: [{ id: 's1', service: 'folder', tool: 'folder_list', readOnlyHint: true }],
      });
      svc.syncWorkflows();

      const auth = {
        method: /** @type {'token'} */ ('token'),
        scopes: ['automation:read', 'automation:write', 'folder:read'],
      };
      // 1. MCP automation_workflow_run
      await svc._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'automation_workflow_run', arguments: { id: 'telem-wf' } },
        },
        auth,
        '127.0.0.1',
        'POST',
        '/automation'
      );
      assert.equal(svc.getTelemetry().workflowRuns, 1);
      assert.equal(svc.getTelemetry().scheduledRuns, 0);
      assert.equal(svc.getTelemetry().failedRuns, 0);

      // 2. Macro invocation
      await svc._dispatchRpc(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'macro_telem-wf', arguments: {} } },
        auth,
        '127.0.0.1',
        'POST',
        '/automation'
      );
      assert.equal(svc.getTelemetry().workflowRuns, 2);

      // 3. Cron run that fails
      shouldFail = true;
      await svc.getScheduler().executeScheduledWorkflow('telem-wf', new Date('2026-12-23T12:00:00Z'));
      const t = svc.getTelemetry();
      assert.equal(t.workflowRuns, 3);
      assert.equal(t.scheduledRuns, 1);
      assert.equal(t.failedRuns, 1);

      await svc.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
