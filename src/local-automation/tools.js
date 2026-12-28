// @ts-check
/**
 * MCP tools for `Local Automation` (`automation_*` + dynamic `macro_<id>` tools).
 * Every tool defines all 4 explicit literal boolean MCP annotations.
 */
import { z } from 'zod';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { describeCronExpression } from './cron-describe.js';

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
 * Builds the core `automation_*` MCP tools for `LocalAutomationService`.
 *
 * @param {{
 *   getStore: () => import('./workflow-store.js').WorkflowStore,
 *   getRunner: () => import('./workflow-runner.js').WorkflowRunner,
 *   getScheduler: () => import('./scheduler.js').CronScheduler,
 *   isEffectiveReadOnly: () => boolean,
 *   isEnforceRemoteTargetOptIn?: () => boolean,
 *   requireApproval?: (toolName: string, summary: string, opts?: { grantable?: boolean, preview?: Record<string, unknown>, signal?: AbortSignal }) => Promise<void>,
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
        onlyEnabled: z.boolean().optional().describe('When true, return only enabled workflows.'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {{ onlyEnabled?: boolean }} */ args, /** @type {any} */ ctx) => {
        const runner = deps.getRunner();
        const enforceRemote = deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true;
        let list = deps
          .getStore()
          .list()
          .filter((wf) =>
            isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
          );
        if (args.onlyEnabled) list = list.filter((w) => w.enabled);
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
        workflowId: z.string().optional().describe('Optional workflow ID filter.'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum runs to return (default 25).'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (/** @type {{ workflowId?: string, limit?: number }} */ args) => {
        const runs = deps.getStore().listRuns({ workflowId: args.workflowId, limit: args.limit ?? 25 });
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
      handler: async () => {
        const schedules = deps.getScheduler().listSchedules();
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
        if (!wf || !wf.schedule) {
          throw new Error(`Scheduled workflow "${args.id}" not found.`);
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
            { grantable: false, signal: ctx?.signal }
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
      handler: async (/** @type {Record<string, unknown>} */ _args, /** @type {any} */ ctx) => ({
        ...deps.getPanelState(),
        isLocalhost: Boolean(ctx?.isLocalhost),
        toolProfile: ctx?.toolProfile ?? 'full',
      }),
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
      handler: async (/** @type {Record<string, unknown>} */ _args, /** @type {any} */ ctx) => ({
        ...deps.getPanelState(),
        isLocalhost: Boolean(ctx?.isLocalhost),
        toolProfile: ctx?.toolProfile ?? 'full',
      }),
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

  return workflows.map((wf) => {
    const analysis = runner.analyzeWorkflow(wf);
    const isReadOnlyMacro = analysis.writeSteps.length === 0;
    const toolName = `macro_${wf.id}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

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
