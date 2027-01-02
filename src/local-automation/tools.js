// @ts-check
/**
 * MCP tools for `Local Automation` (`automation_*` + dynamic `macro_<id>` tools).
 * Every tool defines all 4 explicit literal boolean MCP annotations.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { describeCronExpression } from './cron-describe.js';
import { parseWorkflowDocument, validateWorkflowDefinition } from './schema.js';

const AUTOMATION_PANEL_URI = 'ui://local-automation/panel.html';

/**
 * Formats a JSON object into a standard MCP tool result envelope.
 *
 * @param {unknown} payload
 * @returns {{ content: Array<{ type: 'text', text: string }>, structuredContent?: Record<string, unknown> }}
 */
function jsonResult(payload) {
  const isObj = Boolean(payload && typeof payload === 'object' && !Array.isArray(payload));
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isObj ? { structuredContent: /** @type {Record<string, unknown>} */ (payload) } : {}),
  };
}

/**
 * Builds a structured operator approval summary and preview for workflow create/update.
 *
 * @param {import('./schema.js').WorkflowDefinition} wf
 * @param {import('./workflow-runner.js').WorkflowRunner} runner
 * @param {'Create' | 'Update'} action
 */
function buildWorkflowApprovalDetails(wf, runner, action) {
  const analysis = runner.analyzeWorkflow(wf);
  const writeStepNames = analysis.writeSteps.map((s) => `${s.id} (${s.service}.${s.tool})`);
  /** @type {string[]} */
  const enabledTriggers = [];
  /** @type {string[]} */
  const unattendedWriteTriggers = [];

  if (wf.schedule?.enabled) {
    const human = describeCronExpression(wf.schedule.cron);
    enabledTriggers.push(`cron (${wf.schedule.cron}${human ? ` — ${human}` : ''}, ${wf.schedule.timezone})`);
    if (wf.schedule.allowUnattendedWrite) unattendedWriteTriggers.push('cron');
  }
  if (wf.webhook?.enabled) {
    enabledTriggers.push('webhook');
    if (wf.webhook.allowUnattendedWrite) unattendedWriteTriggers.push('webhook');
  }
  for (const key of /** @type {const} */ (['fileWatch', 'downloadComplete', 'connectorWebhook'])) {
    const trig = wf.triggers?.[key];
    if (trig?.enabled) {
      enabledTriggers.push(key);
      if (trig.allowUnattendedWrite) unattendedWriteTriggers.push(key);
    }
  }

  /** @type {string[]} */
  const flags = [];
  if (analysis.writeSteps.length > 0) flags.push(`${analysis.writeSteps.length} write step(s)`);
  if (unattendedWriteTriggers.length > 0) {
    flags.push(`unattended writes: ${unattendedWriteTriggers.join(', ')}`);
  }
  if (wf.exposeAsTool) flags.push('exposeAsTool');
  if (wf.allowRemoteMcp) flags.push('allowRemoteMcp');

  const summary =
    `${action} workflow "${wf.id}" (${wf.steps.length} steps)` + (flags.length > 0 ? ` [${flags.join('; ')}]` : '');

  return {
    summary,
    grantable: analysis.writeSteps.length === 0 && unattendedWriteTriggers.length === 0 && !wf.allowRemoteMcp,
    preview: {
      kind: 'workflow',
      title: `${action} Workflow: ${wf.name} (${wf.id})`,
      fields: {
        Workflow: `${wf.name} (${wf.id})`,
        Steps: String(wf.steps.length),
        WriteSteps: writeStepNames.length > 0 ? writeStepNames.join(', ') : 'None (read-only)',
        RequiredScopes: analysis.requiredScopes.join(', ') || 'none',
        EnabledTriggers: enabledTriggers.length > 0 ? enabledTriggers.join('; ') : 'None',
        UnattendedWriteTriggers: unattendedWriteTriggers.length > 0 ? unattendedWriteTriggers.join(', ') : 'None',
        ExposeAsTool: wf.exposeAsTool ? 'Yes' : 'No',
        AllowRemoteMcp: wf.allowRemoteMcp ? 'Yes' : 'No',
      },
    },
  };
}

/**
 * Builds the core `automation_*` MCP tools for `LocalAutomationService`.
 *
 * @param {{
 *   getStore: () => import('./workflow-store.js').WorkflowStore,
 *   getRunner: () => import('./workflow-runner.js').WorkflowRunner,
 *   getScheduler: () => import('./scheduler.js').CronScheduler,
 *   isEffectiveReadOnly: () => boolean,
 *   isEnforceRemoteTargetOptIn?: () => boolean,
 *   requireApproval?: (toolName: string, summary: string, opts?: { grantable?: boolean, preview?: Record<string, unknown>, signal?: AbortSignal, clientIp?: string }) => Promise<void>,
 *   onSchedulesChanged?: () => void,
 *   getPanelState: () => Record<string, unknown>,
 * }} deps
 */
export function createAutomationTools(deps) {
  return [
    {
      name: 'automation_workflow_list',
      title: 'List Automation Workflows',
      description:
        'List all saved Local Automation workflows, their DAG step counts, schedule status, and macro projection flag.',
      category: 'automation',
      requiredScope: 'automation:read',
      readOnlyAllowed: true,
      zodSchema: z.object({
        only_enabled: z.boolean().optional().describe('When true, return only enabled workflows.'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {{ only_enabled?: boolean }} */ args, /** @type {any} */ ctx) => {
        const runner = deps.getRunner();
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        let list = deps
          .getStore()
          .list()
          .filter((wf) =>
            isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
          );
        if (args.only_enabled) list = list.filter((w) => w.enabled);
        const workflows = list.map((wf) => {
          const analysis = runner.analyzeWorkflow(wf);
          return {
            id: wf.id,
            name: wf.name,
            description: wf.description,
            enabled: wf.enabled,
            exposeAsTool: wf.exposeAsTool,
            allowRemoteMcp: Boolean(wf.allowRemoteMcp),
            stepCount: wf.steps.length,
            requiredScopes: analysis.requiredScopes,
            writeStepCount: analysis.writeSteps.length,
            schedule: wf.schedule ?? null,
            updatedAt: wf.updatedAt ?? null,
          };
        });
        return jsonResult({ count: workflows.length, workflows });
      },
    },
    {
      name: 'automation_workflow_dry_run',
      title: 'Dry-Run Automation Workflow',
      description:
        'Inspect a workflow DAG execution plan, topological layers, required scopes, and write steps without executing any tool.',
      category: 'automation',
      requiredScope: 'automation:read',
      readOnlyAllowed: true,
      zodSchema: z.object({
        id: z.string().min(1).describe('Workflow ID to dry-run.'),
        inputs: z.record(z.string(), z.unknown()).optional().describe('Optional input values to validate and preview.'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {{ id: string, inputs?: Record<string, unknown> }} */ args, /** @type {any} */ ctx) => {
        const wf = deps.getStore().get(args.id);
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        if (
          !wf ||
          !isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Workflow "${args.id}" not found or not available to remote clients.`);
        }
        return jsonResult(deps.getRunner().dryRun(wf, args.inputs ?? {}));
      },
    },
    {
      name: 'automation_workflow_run',
      title: 'Run Automation Workflow',
      description:
        'Execute a saved cross-service DAG workflow with static scope preflight, aggregated approval for write steps, and per-step progress streaming.',
      category: 'automation',
      requiredScope: 'automation:write',
      readOnlyAllowed: false,
      zodSchema: z.object({
        id: z.string().min(1).describe('Workflow ID to execute.'),
        inputs: z.record(z.string(), z.unknown()).optional().describe('Workflow input parameters.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      handler: async (/** @type {{ id: string, inputs?: Record<string, unknown> }} */ args, /** @type {any} */ ctx) => {
        const wf = deps.getStore().get(args.id);
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        if (
          !wf ||
          !isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Workflow "${args.id}" not found or not available to remote clients.`);
        }
        if (!wf.enabled) throw new Error(`Workflow "${args.id}" is disabled.`);
        const callerScopes = Array.isArray(ctx?.scopes)
          ? ctx.scopes
          : Array.isArray(ctx?.auth?.scopes)
            ? ctx.auth.scopes
            : [];
        const record = await deps.getRunner().run(wf, {
          inputs: args.inputs ?? {},
          trigger: 'mcp',
          callerScopes,
          isRemoteClient: Boolean(ctx?.isRemoteClient),
          clientIp: typeof ctx?.clientIp === 'string' ? ctx.clientIp : undefined,
          signal: ctx?.signal,
          onProgress: (info) => {
            (ctx?.reportProgress ?? ctx?.sendProgress)?.(info.progress, info.total, info.message);
          },
        });
        return jsonResult(record);
      },
    },
    {
      name: 'automation_workflow_history',
      title: 'Workflow Run History',
      description: 'List recent redacted workflow execution records, step timings, and outcomes.',
      category: 'automation',
      requiredScope: 'automation:read',
      readOnlyAllowed: true,
      zodSchema: z.object({
        workflow_id: z.string().optional().describe('Optional workflow ID filter.'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum runs to return (default 25).'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {{ workflow_id?: string, limit?: number }} */ args, /** @type {any} */ ctx) => {
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        const store = deps.getStore();
        if (args.workflow_id) {
          const wf = store.get(args.workflow_id);
          if (
            !wf ||
            !isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
          ) {
            return jsonResult({ count: 0, runs: [] });
          }
          const runs = store.listRuns({ workflowId: args.workflow_id, limit: args.limit ?? 25 });
          return jsonResult({ count: runs.length, runs });
        }
        const allowedIds = new Set(
          store
            .list()
            .filter((wf) =>
              isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
            )
            .map((wf) => wf.id)
        );
        const runs = store.listRuns({ limit: args.limit ?? 25 }).filter((r) => allowedIds.has(r.workflowId));
        return jsonResult({ count: runs.length, runs });
      },
    },
    {
      name: 'automation_schedule_list',
      title: 'List Automation Schedules',
      description:
        'List all configured cron schedules, next run timestamps, timezone settings, and last execution status.',
      category: 'automation',
      requiredScope: 'automation:read',
      readOnlyAllowed: true,
      zodSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {Record<string, unknown>} */ _args, /** @type {any} */ ctx) => {
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        const store = deps.getStore();
        const schedules = deps
          .getScheduler()
          .listSchedules()
          .filter((s) => {
            const wf = store.get(s.workflowId);
            return Boolean(
              wf && isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
            );
          });
        return jsonResult({ count: schedules.length, schedules });
      },
    },
    {
      name: 'automation_schedule_toggle',
      title: 'Toggle Automation Schedule',
      description:
        'Enable or disable a workflow cron schedule (approval-gated when enabling an unattended write schedule).',
      category: 'automation',
      requiredScope: 'automation:write',
      readOnlyAllowed: false,
      zodSchema: z.object({
        id: z.string().min(1).describe('Workflow ID whose schedule should be toggled.'),
        enabled: z.boolean().describe('Set true to enable or false to pause the cron schedule.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {{ id: string, enabled: boolean }} */ args, /** @type {any} */ ctx) => {
        if (deps.isEffectiveReadOnly()) {
          throw new Error('Blocked automation_schedule_toggle: Read-Only Mode is active.');
        }
        const wf = deps.getStore().get(args.id);
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        if (
          !wf ||
          !wf.schedule ||
          !isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Scheduled workflow "${args.id}" not found or not available to remote clients.`);
        }
        const analysis = deps.getRunner().analyzeWorkflow(wf);
        if (
          args.enabled &&
          analysis.writeSteps.length > 0 &&
          wf.schedule.allowUnattendedWrite &&
          deps.requireApproval
        ) {
          await deps.requireApproval(
            'automation_schedule_toggle',
            `Enable unattended write cron schedule for "${wf.name}" (${wf.schedule.cron}${describeCronExpression(wf.schedule.cron) ? ` — "${describeCronExpression(wf.schedule.cron)}"` : ''} ${wf.schedule.timezone})`,
            {
              grantable: false,
              signal: ctx?.signal,
              clientIp: typeof ctx?.clientIp === 'string' ? ctx.clientIp : undefined,
            }
          );
          if (deps.isEffectiveReadOnly()) {
            throw new Error(
              'Blocked automation_schedule_toggle: Read-Only Mode became active while awaiting approval.'
            );
          }
          const latestWf = deps.getStore().get(args.id);
          if (!latestWf || !latestWf.schedule) {
            throw new Error(`Scheduled workflow "${args.id}" is no longer available.`);
          }
          if (
            latestWf.schedule.cron !== wf.schedule.cron ||
            latestWf.schedule.timezone !== wf.schedule.timezone ||
            Boolean(latestWf.schedule.allowUnattendedWrite) !== Boolean(wf.schedule.allowUnattendedWrite)
          ) {
            throw new Error(
              `Blocked automation_schedule_toggle: schedule for "${args.id}" changed while awaiting approval.`
            );
          }
        }
        const updated = deps.getStore().updateSchedule(args.id, { enabled: args.enabled });
        deps.onSchedulesChanged?.();
        return jsonResult({ ok: true, id: updated.id, schedule: updated.schedule });
      },
    },
    {
      name: 'automation_open_panel',
      title: 'Open Local Automation Panel',
      description: 'Open the interactive Local Automation MCP App panel showing workflows, schedules, and live runs.',
      category: 'panel',
      requiredScope: 'automation:read',
      readOnlyAllowed: true,
      zodSchema: z.object({}),
      _meta: {
        ui: { resourceUri: AUTOMATION_PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', label: 'Local Automation' },
            { type: 'global', label: 'Local Automation' },
          ],
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {Record<string, unknown>} */ _args, /** @type {any} */ ctx) => {
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        const store = deps.getStore();
        const allowedIds = new Set(
          store
            .list()
            .filter((wf) =>
              isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
            )
            .map((wf) => wf.id)
        );
        const state = /** @type {Record<string, any>} */ (deps.getPanelState());
        return {
          ...state,
          workflows: Array.isArray(state.workflows) ? state.workflows.filter((w) => allowedIds.has(w.id)) : [],
          schedules: Array.isArray(state.schedules) ? state.schedules.filter((s) => allowedIds.has(s.workflowId)) : [],
          activeRuns: Array.isArray(state.activeRuns)
            ? state.activeRuns.filter((r) => allowedIds.has(r.workflowId))
            : [],
          recentRuns: Array.isArray(state.recentRuns)
            ? state.recentRuns.filter((r) => allowedIds.has(r.workflowId))
            : [],
          isLocalhost: Boolean(ctx?.isLocalhost),
          toolProfile: ctx?.toolProfile ?? 'full',
        };
      },
    },
    {
      name: 'automation_app_get_state',
      title: 'Get Local Automation Panel State',
      description:
        'Return live workflows, cron schedules, and recent run history for the Local Automation MCP App panel.',
      category: 'panel',
      requiredScope: 'automation:read',
      readOnlyAllowed: true,
      zodSchema: z.object({}),
      _meta: { ui: { resourceUri: AUTOMATION_PANEL_URI, visibility: ['app'] } },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {Record<string, unknown>} */ _args, /** @type {any} */ ctx) => {
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        const store = deps.getStore();
        const allowedIds = new Set(
          store
            .list()
            .filter((wf) =>
              isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
            )
            .map((wf) => wf.id)
        );
        const state = /** @type {Record<string, any>} */ (deps.getPanelState());
        return {
          ...state,
          workflows: Array.isArray(state.workflows) ? state.workflows.filter((w) => allowedIds.has(w.id)) : [],
          schedules: Array.isArray(state.schedules) ? state.schedules.filter((s) => allowedIds.has(s.workflowId)) : [],
          activeRuns: Array.isArray(state.activeRuns)
            ? state.activeRuns.filter((r) => allowedIds.has(r.workflowId))
            : [],
          recentRuns: Array.isArray(state.recentRuns)
            ? state.recentRuns.filter((r) => allowedIds.has(r.workflowId))
            : [],
          isLocalhost: Boolean(ctx?.isLocalhost),
          toolProfile: ctx?.toolProfile ?? 'full',
        };
      },
    },
    {
      name: 'automation_workflow_validate',
      title: 'Validate Workflow Definition',
      description:
        'Parse and validate a YAML or JSON workflow definition (schema, DAG acyclicity, and recursive-tool check) without saving.',
      category: 'automation',
      requiredScope: 'automation:read',
      readOnlyAllowed: true,
      zodSchema: z.object({
        document: z.union([z.string(), z.record(z.string(), z.unknown())]),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (/** @type {Record<string, unknown>} */ args) => {
        try {
          const wf =
            typeof args.document === 'string'
              ? parseWorkflowDocument(args.document)
              : validateWorkflowDefinition(args.document);
          return jsonResult({
            valid: true,
            errors: [],
            workflowId: wf.id,
            stepCount: wf.steps.length,
          });
        } catch (err) {
          return jsonResult({
            valid: false,
            errors: [err instanceof Error ? err.message : String(err)],
          });
        }
      },
    },
    {
      name: 'automation_workflow_create',
      title: 'Create Automation Workflow',
      description: 'Validate and save a new Local Automation workflow definition (approval-gated).',
      category: 'automation',
      requiredScope: 'automation:write',
      readOnlyAllowed: false,
      zodSchema: z.object({
        document: z.union([z.string(), z.record(z.string(), z.unknown())]),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (/** @type {Record<string, unknown>} */ args, /** @type {any} */ ctx) => {
        if (deps.isEffectiveReadOnly())
          throw new Error('Read-Only Mode is active. automation_workflow_create is blocked.');
        const wf =
          typeof args.document === 'string'
            ? parseWorkflowDocument(args.document)
            : validateWorkflowDefinition(args.document);
        if (deps.getStore().get(wf.id)) {
          throw new Error(`Workflow "${wf.id}" already exists. Use automation_workflow_update instead.`);
        }
        if (typeof deps.requireApproval !== 'function') {
          throw new Error('Blocked automation_workflow_create: operator approval queue is unavailable.');
        }
        const createDetails = buildWorkflowApprovalDetails(wf, deps.getRunner(), 'Create');
        await deps.requireApproval('automation_workflow_create', createDetails.summary, {
          grantable: createDetails.grantable,
          preview: createDetails.preview,
          signal: ctx?.signal,
          clientIp: typeof ctx?.clientIp === 'string' ? ctx.clientIp : undefined,
        });
        if (deps.isEffectiveReadOnly()) {
          throw new Error('Blocked automation_workflow_create: Read-Only Mode became active while awaiting approval.');
        }
        if (deps.getStore().get(wf.id)) {
          throw new Error(`Workflow "${wf.id}" already exists. Use automation_workflow_update instead.`);
        }
        const saved = await deps.getStore().upsert(wf);
        deps.onSchedulesChanged?.();
        return jsonResult({ ok: true, workflow: saved });
      },
    },
    {
      name: 'automation_workflow_update',
      title: 'Update Automation Workflow',
      description: 'Validate and update an existing Local Automation workflow definition (approval-gated).',
      category: 'automation',
      requiredScope: 'automation:write',
      readOnlyAllowed: false,
      zodSchema: z.object({
        document: z.union([z.string(), z.record(z.string(), z.unknown())]),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (/** @type {Record<string, unknown>} */ args, /** @type {any} */ ctx) => {
        if (deps.isEffectiveReadOnly())
          throw new Error('Read-Only Mode is active. automation_workflow_update is blocked.');
        const wf =
          typeof args.document === 'string'
            ? parseWorkflowDocument(args.document)
            : validateWorkflowDefinition(args.document);
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        const existing = deps.getStore().get(wf.id);
        if (
          existing &&
          !isTargetAllowedForCaller(existing, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Workflow "${wf.id}" not found or not available to remote clients.`);
        }
        if (typeof deps.requireApproval !== 'function') {
          throw new Error('Blocked automation_workflow_update: operator approval queue is unavailable.');
        }
        const updateDetails = buildWorkflowApprovalDetails(wf, deps.getRunner(), 'Update');
        await deps.requireApproval('automation_workflow_update', updateDetails.summary, {
          grantable: updateDetails.grantable,
          preview: updateDetails.preview,
          signal: ctx?.signal,
          clientIp: typeof ctx?.clientIp === 'string' ? ctx.clientIp : undefined,
        });
        if (deps.isEffectiveReadOnly()) {
          throw new Error('Blocked automation_workflow_update: Read-Only Mode became active while awaiting approval.');
        }
        const liveExisting = deps.getStore().get(wf.id);
        if (
          liveExisting &&
          !isTargetAllowedForCaller(liveExisting, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Workflow "${wf.id}" is no longer available to remote clients.`);
        }
        const saved = await deps.getStore().upsert(wf);
        deps.onSchedulesChanged?.();
        return jsonResult({ ok: true, workflow: saved });
      },
    },
    {
      name: 'automation_workflow_delete',
      title: 'Delete Automation Workflow',
      description: 'Delete a saved Local Automation workflow by ID (approval-gated).',
      category: 'automation',
      requiredScope: 'automation:write',
      readOnlyAllowed: false,
      zodSchema: z.object({ workflow_id: z.string().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      handler: async (/** @type {Record<string, unknown>} */ args, /** @type {any} */ ctx) => {
        if (deps.isEffectiveReadOnly())
          throw new Error('Read-Only Mode is active. automation_workflow_delete is blocked.');
        const id = String(args.workflow_id || '').trim();
        const existing = deps.getStore().get(id);
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        if (
          !existing ||
          !isTargetAllowedForCaller(existing, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Workflow "${id}" not found or not available to remote clients.`);
        }
        if (typeof deps.requireApproval !== 'function') {
          throw new Error('Blocked automation_workflow_delete: operator approval queue is unavailable.');
        }
        await deps.requireApproval('automation_workflow_delete', `Delete workflow "${id}"`, {
          signal: ctx?.signal,
          clientIp: typeof ctx?.clientIp === 'string' ? ctx.clientIp : undefined,
        });
        if (deps.isEffectiveReadOnly()) {
          throw new Error('Blocked automation_workflow_delete: Read-Only Mode became active while awaiting approval.');
        }
        const deleted = await deps.getStore().delete(id);
        deps.onSchedulesChanged?.();
        return jsonResult({ ok: true, workflowId: id, deleted });
      },
    },
    {
      name: 'automation_webhook_configure',
      title: 'Configure Workflow Webhook',
      description: 'Enable or configure inbound webhook settings for a Local Automation workflow (approval-gated).',
      category: 'automation',
      requiredScope: 'automation:write',
      readOnlyAllowed: false,
      zodSchema: z.object({
        workflow_id: z.string().min(1),
        enabled: z.boolean(),
        allow_unattended_write: z.boolean().optional(),
        require_timestamp: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (/** @type {Record<string, unknown>} */ args, /** @type {any} */ ctx) => {
        if (deps.isEffectiveReadOnly())
          throw new Error('Read-Only Mode is active. automation_webhook_configure is blocked.');
        const id = String(args.workflow_id || '').trim();
        const existing = deps.getStore().get(id);
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        if (
          !existing ||
          !isTargetAllowedForCaller(existing, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Workflow "${id}" not found or not available to remote clients.`);
        }
        const nextAllowUnattendedWrite = Boolean(
          args.allow_unattended_write ?? existing.webhook?.allowUnattendedWrite ?? false
        );
        const nextRequireTimestamp =
          typeof args.require_timestamp === 'boolean' ? args.require_timestamp : existing.webhook?.requireTimestamp;
        if (typeof deps.requireApproval !== 'function') {
          throw new Error('Blocked automation_webhook_configure: operator approval queue is unavailable.');
        }
        await deps.requireApproval(
          'automation_webhook_configure',
          `Configure webhook for "${id}" (enabled=${Boolean(args.enabled)}, allowUnattendedWrite=${nextAllowUnattendedWrite}, requireTimestamp=${nextRequireTimestamp ?? 'auto'})`,
          {
            signal: ctx?.signal,
            clientIp: typeof ctx?.clientIp === 'string' ? ctx.clientIp : undefined,
          }
        );
        if (deps.isEffectiveReadOnly()) {
          throw new Error(
            'Blocked automation_webhook_configure: Read-Only Mode became active while awaiting approval.'
          );
        }
        const liveExisting = deps.getStore().get(id);
        if (
          !liveExisting ||
          !isTargetAllowedForCaller(liveExisting, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Workflow "${id}" is no longer available to remote clients.`);
        }
        const updated = await deps.getStore().upsert({
          ...liveExisting,
          webhook: {
            enabled: Boolean(args.enabled),
            allowUnattendedWrite: nextAllowUnattendedWrite,
            maxPayloadBytes: liveExisting.webhook?.maxPayloadBytes ?? 65_536,
            maxSkewSeconds: liveExisting.webhook?.maxSkewSeconds ?? 300,
            ...(nextRequireTimestamp !== undefined ? { requireTimestamp: nextRequireTimestamp } : {}),
            notifyOn: liveExisting.webhook?.notifyOn ?? 'failure',
          },
        });
        return jsonResult({ ok: true, workflowId: id, webhook: updated.webhook });
      },
    },
  ];
}

/**
 * Builds dynamic `macro_<id>` MCP tools for enabled workflows with `exposeAsTool: true`.
 *
 * @param {{
 *   getStore: () => import('./workflow-store.js').WorkflowStore,
 *   getRunner: () => import('./workflow-runner.js').WorkflowRunner,
 *   isEnforceRemoteTargetOptIn?: () => boolean,
 * }} deps
 */
export function buildMacroTools(deps) {
  const runner = deps.getRunner();
  const workflows = deps
    .getStore()
    .list()
    .filter((wf) => wf.enabled && wf.exposeAsTool);

  /** @type {Set<string>} */
  const usedNames = new Set();

  return workflows.map((wf) => {
    const analysis = runner.analyzeWorkflow(wf);
    const isReadOnlyMacro = analysis.writeSteps.length === 0;
    const rawName = `macro_${wf.id}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    let toolName = rawName;
    if (toolName.length > 64 || usedNames.has(toolName)) {
      const hash = crypto.createHash('sha256').update(wf.id).digest('hex').slice(0, 8);
      toolName = `${rawName.slice(0, 55)}_${hash}`;
      let suffix = 1;
      while (usedNames.has(toolName)) {
        const extra = `_${hash}_${suffix}`;
        toolName = `${rawName.slice(0, 64 - extra.length)}${extra}`;
        suffix += 1;
      }
    }
    usedNames.add(toolName);

    /** @type {Record<string, z.ZodTypeAny>} */
    const shape = {};
    for (const [k, spec] of Object.entries(wf.inputs ?? {})) {
      /** @type {z.ZodTypeAny} */
      let field = z.unknown();
      if (spec.type === 'string') field = z.string();
      else if (spec.type === 'number') field = z.number();
      else if (spec.type === 'boolean') field = z.boolean();
      else if (spec.type === 'array') field = z.array(z.unknown());
      else if (spec.type === 'object') field = z.record(z.string(), z.unknown());
      if (spec.description) field = field.describe(spec.description);
      if (!spec.required || spec.default !== undefined) field = field.optional();
      shape[k] = field;
    }

    return {
      name: toolName,
      workflowId: wf.id,
      title: `Macro: ${wf.name}`,
      description: wf.description || `Run Local Automation workflow "${wf.name}" (${wf.steps.length} steps).`,
      category: 'macro',
      requiredScope: isReadOnlyMacro ? 'automation:read' : 'automation:write',
      readOnlyAllowed: isReadOnlyMacro,
      zodSchema: z.object(shape),
      annotations: isReadOnlyMacro
        ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
        : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      handler: async (/** @type {Record<string, unknown>} */ args, /** @type {any} */ ctx) => {
        const fresh = deps.getStore().get(wf.id);
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        if (
          !fresh ||
          !fresh.enabled ||
          !fresh.exposeAsTool ||
          !isTargetAllowedForCaller(fresh, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
        ) {
          throw new Error(`Macro workflow "${wf.id}" is not available.`);
        }
        const callerScopes = Array.isArray(ctx?.scopes)
          ? ctx.scopes
          : Array.isArray(ctx?.auth?.scopes)
            ? ctx.auth.scopes
            : [];
        const record = await deps.getRunner().run(fresh, {
          inputs: args ?? {},
          trigger: 'mcp',
          callerScopes,
          isRemoteClient: Boolean(ctx?.isRemoteClient),
          clientIp: typeof ctx?.clientIp === 'string' ? ctx.clientIp : undefined,
          signal: ctx?.signal,
          onProgress: (info) => {
            (ctx?.reportProgress ?? ctx?.sendProgress)?.(info.progress, info.total, info.message);
          },
        });
        return jsonResult(record);
      },
    };
  });
}
