// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildDraftMacroFromAuditCalls,
  renderAutomationDashboardView,
} from '../../src/local-automation/dashboard-view.js';
import { WorkflowRunner, verifyWorkflowApprovalGrant } from '../../src/local-automation/workflow-runner.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import {
  buildMinimalStdioEnv,
  evaluateFederatedToolPolicy,
  isSelfFederationUrl,
  matchesToolGlob,
  resolveExecutablePath,
  sanitizeFederatedToolName,
  sanitizeUpstreamDescription,
  scrubMcpPayload,
} from '../../src/local-connector/mcp-federation.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { buildInitSettingsPatch } from '../../src/shared/init-wizard.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../src/shared/settings-store.js';

describe('v1.7 branch coverage — Automation Dashboard, WorkflowRunner, MCP Federation & Init Wizard', () => {
  it('renders Local Automation dashboard across all workflow, schedule, run, and read-only states', () => {
    const html = renderAutomationDashboardView({
      settings: {
        readOnlyMode: true,
        services: { automation: { ...DEFAULT_AUTOMATION_SETTINGS, enabled: true, readOnly: true } },
      },
      status: { serviceId: 'automation', name: 'Local Automation', enabled: true, state: 'running', readOnly: true },
      workflows: [
        {
          id: 'wf-ro',
          name: 'Single Step RO',
          description: 'Read-only workflow',
          enabled: true,
          exposeAsTool: true,
          stepCount: 1,
          writeStepCount: 0,
          schedule: { enabled: true, cron: '0 * * * *', timezone: 'UTC', allowUnattendedWrite: false },
        },
        {
          id: 'wf-wr',
          name: 'Multi Step Write',
          description: '',
          enabled: false,
          exposeAsTool: false,
          stepCount: 3,
          writeStepCount: 2,
          schedule: { enabled: false, cron: '*/15 * * * *', timezone: 'Australia/Perth', allowUnattendedWrite: true },
        },
        {
          id: 'wf-manual',
          name: '',
          enabled: true,
          exposeAsTool: false,
          stepCount: 2,
          writeStepCount: 0,
          schedule: null,
        },
      ],
      schedules: [
        {
          workflowId: 'wf-ro',
          workflowName: 'Single Step RO',
          cron: '0 * * * *',
          timezone: 'UTC',
          enabled: true,
          allowUnattendedWrite: false,
          nextRunAt: '2026-12-23T12:00:00Z',
          lastRunAt: '2026-12-23T11:00:00Z',
          lastStatus: 'completed',
        },
        {
          workflowId: 'wf-wr',
          workflowName: 'Multi Step Write',
          cron: '*/15 * * * *',
          timezone: 'Australia/Perth',
          enabled: false,
          allowUnattendedWrite: true,
          nextRunAt: null,
          lastRunAt: null,
          lastStatus: 'failed',
          lastError: 'Boom',
        },
      ],
      activeRuns: [
        {
          runId: 'run-live-1',
          workflowId: 'wf-ro',
          workflowName: 'Single Step RO',
          trigger: 'cron',
          status: 'running',
          startedAt: '2026-12-23T11:00:00Z',
          steps: [{ stepId: 's1', status: 'running' }],
        },
      ],
      recentRuns: [
        {
          runId: 'run-1',
          workflowId: 'wf-ro',
          workflowName: 'Single Step RO',
          trigger: 'manual',
          status: 'completed',
          startedAt: '2026-12-23T10:00:00Z',
          durationMs: 120,
          steps: [{ stepId: 's1', status: 'completed' }],
        },
        {
          runId: 'run-2',
          workflowId: 'wf-wr',
          workflowName: 'Multi Step Write',
          trigger: 'mcp',
          status: 'failed',
          startedAt: '2026-12-23T09:00:00Z',
          durationMs: 45,
          error: 'Step failed',
          steps: [{ stepId: 's1', status: 'failed' }],
        },
        {
          runId: 'run-3',
          workflowId: 'wf-manual',
          workflowName: 'wf-manual',
          trigger: 'rest',
          status: 'cancelled',
          startedAt: '2026-12-23T08:00:00Z',
          durationMs: 10,
          steps: [],
        },
      ],
      recentToolCalls: [
        { id: 'c1', service: 'folder', toolName: 'folder_list', argsSummary: '{"path":"."}' },
        { service: 'unknown_svc', toolName: 'custom_tool', argsSummary: '' },
      ],
      tools: [
        { name: 'automation_workflow_list', category: 'automation', readOnlyAllowed: true },
        { name: 'macro_wf-ro', category: 'macro', readOnlyAllowed: true },
      ],
      services: [{ serviceId: 'automation', name: 'Local Automation', enabled: true, state: 'running' }],
    });
    assert.ok(html.includes('wf-ro'));
    assert.ok(html.includes('wf-wr'));
    assert.ok(html.includes('run-live-1'));
    assert.ok(html.includes('Step failed'));

    const draft = buildDraftMacroFromAuditCalls(
      [
        { service: 'not-a-real-service', toolName: 'tool_a' },
        { service: 'db', toolName: 'db_query' },
      ],
      { name: '   ' }
    );
    assert.equal(draft.workflow.steps[0].service, 'folder');
    assert.equal(draft.workflow.name, 'Saved Audit Macro');
  });

  it('exercises WorkflowRunner conditional skip, retry, onError continue, and cron skipApproval grant', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-wf-br-'));
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      const approvalQueue = new ApprovalQueue();
      let retryAttempts = 0;
      let grantSeen = false;

      const runner = new WorkflowRunner({
        workflowStore: store,
        approvalQueue,
        dispatchTool: async (_svc, tool, _args, opts) => {
          if (opts.grantToken && verifyWorkflowApprovalGrant(opts.grantToken, 'folder', tool)) {
            approvalQueue.runWithWorkflowGrant({ runId: opts.workflowRunId, stepId: opts.stepId }, async () => true);
            grantSeen = true;
          }
          if (tool === 'flaky_tool') {
            retryAttempts += 1;
            if (retryAttempts === 1) throw new Error('transient error');
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          if (tool === 'always_fail') {
            throw new Error('non-fatal failure');
          }
          return { content: [{ type: 'text', text: '{"val":42}' }] };
        },
        inspectTool: (_svc, tool) => ({
          isReadOnly: tool !== 'write_tool',
          requiredScope: tool === 'write_tool' ? 'folder:write' : 'folder:read',
          isFederatedUntrusted: false,
        }),
      });

      const wf = store.upsert({
        id: 'branch-wf',
        name: 'Branch WF',
        inputs: {
          runOptional: { type: 'boolean', default: false },
        },
        steps: [
          { id: 's1', service: 'folder', tool: 'flaky_tool', retries: 1, readOnlyHint: true },
          {
            id: 's2',
            service: 'folder',
            tool: 'skipped_tool',
            dependsOn: ['s1'],
            when: '{{ inputs.runOptional }}',
            readOnlyHint: true,
          },
          {
            id: 's3',
            service: 'folder',
            tool: 'always_fail',
            dependsOn: ['s1'],
            onError: 'continue',
            readOnlyHint: true,
          },
          {
            id: 's4',
            service: 'folder',
            tool: 'write_tool',
            dependsOn: ['s3'],
          },
        ],
      });

      const dry = runner.dryRun(wf, {});
      assert.equal(dry.layers.length >= 2, true);

      const rec = await runner.run(wf, {
        trigger: 'cron',
        callerScopes: ['folder:read', 'folder:write'],
        skipApproval: true,
      });
      assert.equal(rec.status, 'completed');
      assert.equal(retryAttempts, 2);
      assert.equal(grantSeen, true);
      assert.equal(rec.steps.s2?.skipped, true);
      assert.equal(rec.steps.s3?.ok, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises MCP federation pure helper edge cases and init-wizard exposure/provider combinations', () => {
    assert.equal(sanitizeFederatedToolName('', ''), 'mcp_srv_tool');
    const longName = sanitizeFederatedToolName(
      'very_long_prefix_name',
      'extremely_long_upstream_tool_name_exceeding_limit'
    );
    assert.ok(longName.length <= 64);

    assert.equal(matchesToolGlob('list_issues', ''), false);
    assert.equal(matchesToolGlob('list_issues', '*'), true);
    assert.equal(matchesToolGlob('get_1', 'get_?'), true);
    assert.equal(matchesToolGlob('get_12', 'get_?'), false);

    const connBase = /** @type {any} */ ({
      blockedTools: ['delete_*'],
      allowedTools: ['list_*', 'get_*'],
      readOnlyTools: ['list_*'],
      trustUpstreamAnnotations: true,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'delete_repo', null), {
      allowed: false,
      effectiveReadOnly: false,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'create_repo', null), {
      allowed: false,
      effectiveReadOnly: false,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'list_repos', null), {
      allowed: true,
      effectiveReadOnly: true,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'get_repo', { readOnlyHint: true }), {
      allowed: true,
      effectiveReadOnly: true,
    });

    assert.throws(() => resolveExecutablePath(''), /empty/);
    assert.throws(() => resolveExecutablePath('node; rm -rf /'), /metacharacters/);
    const winRes = resolveExecutablePath('mytool', {
      platform: 'win32',
      env: { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' },
      existsSyncFn: (p) => p.endsWith('mytool.CMD') || p.endsWith('mytool.cmd'),
    });
    assert.ok(winRes.toLowerCase().endsWith('mytool.cmd'));

    const env = buildMinimalStdioEnv({ CUSTOM_KEY: 'abc' }, { PATH: '/usr/bin', SECRET_LEAK: 'nope' });
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.CUSTOM_KEY, 'abc');
    assert.equal(env.SECRET_LEAK, undefined);

    assert.equal(isSelfFederationUrl('http://127.0.0.1:4100/mcp', [4100]), true);
    assert.equal(isSelfFederationUrl('https://api.example.com/mcp', [4100]), false);
    assert.equal(isSelfFederationUrl('not a url', [4100]), false);

    assert.equal(sanitizeUpstreamDescription(''), '');
    assert.ok(sanitizeUpstreamDescription('x'.repeat(700)).length <= 503);

    const scrubbed = scrubMcpPayload({ text: 'ok', big: 'a'.repeat(500) }, ['secret-val']);
    assert.ok(scrubbed !== null);

    // Init wizard exposure & provider combinations
    for (const exposureMode of /** @type {const} */ (['local-only', 'tailscale-funnel', 'cloudflare-tunnel'])) {
      for (const llmProvider of /** @type {const} */ (['auto', 'ollama', 'lmstudio', 'none'])) {
        const patch = buildInitSettingsPatch({
          enabledServices: ['browser', 'folder', 'automation'],
          mountPaths: [],
          readOnlyMode: false,
          exposureMode,
          llmProvider,
          existingServices: {},
          reset: false,
        });
        assert.ok(patch && typeof patch === 'object');
      }
    }
  });
});
