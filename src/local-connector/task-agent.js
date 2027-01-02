// @ts-check
/**
 * Autonomous Task Agent tool (`connector_run_task`) for `LocalConnectorService`.
 *
 * Uses `runLlmToolLoop()` (`src/shared/task-agent-runner.js`) over non-config-mutating
 * Local Connector tools with runtime Zod validation, live Read-Only re-checks,
 * `AbortSignal` wrapping around approvals & handlers, and per-connection `ApprovalQueue`
 * enforcement.
 */
import { z } from 'zod';
import { validateWithZod } from '../shared/schemas.js';
import { runLlmToolLoop } from '../shared/task-agent-runner.js';

export const INNER_CONNECTOR_TOOLS = Object.freeze([
  'connections_list',
  'connection_get',
  'connection_presets_list',
  'connection_test',
  'connection_oauth_status',
  'connection_action_list',
  'connection_action_run',
  'connection_call_api',
  'connection_graphql',
  'connection_paginate',
  'connection_batch_call',
  'connection_webhook_send',
]);

const READ_ONLY_ALLOWED_INNER = new Set([
  'connections_list',
  'connection_get',
  'connection_presets_list',
  'connection_test',
  'connection_oauth_status',
  'connection_action_list',
  'connection_paginate',
  'connection_call_api',
  'connection_graphql',
  'connection_batch_call',
  'connection_action_run',
]);

/**
 * @typedef {import('../shared/mcp-service-base.js').McpToolEntry} McpToolEntry
 */

/**
 * Creates the `connector_run_task` Task Agent tool for `LocalConnectorService`.
 *
 * @param {{
 *   getLlmRouter: () => import('../shared/llm-providers.js').LlmProviderRouter | null,
 *   getTaskAgentSettings: () => import('../shared/settings-store.js').TaskAgentSettings,
 *   getReadOnly: () => boolean,
 *   getDisabledTools?: () => Set<string>,
 *   getToolsMap: () => Map<string, McpToolEntry>,
 *   buildContext: (signal?: AbortSignal, callerCtx?: { scopes?: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string, clientIp?: string }) => Record<string, unknown>,
 *   getTelemetry?: () => import('../shared/telemetry.js').TelemetryTracker | null,
 * }} deps
 * @returns {McpToolEntry[]}
 */
export function createConnectorTaskAgentTools(deps) {
  return [
    {
      name: 'connector_run_task',
      title: 'Run Connector Task',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: true,
      isTaskAgentTool: true,
      description:
        'Autonomous LLM sub-agent over safe Local Connector tools (inspect, test, Saved Actions, REST/GraphQL/batch, webhooks). Excludes config mutations; requires ApprovalQueue confirmation.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          task: z.string().min(1).max(4000),
          max_steps: z.number().int().min(1).max(30).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Natural-language API or webhook workflow goal to execute.' },
          max_steps: { type: 'integer', minimum: 1, maximum: 30, description: 'Optional max LLM tool-calling steps.' },
        },
        required: ['task'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) {
          throw new Error('Task Agent LLM router is not configured.');
        }

        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task) {
          throw new Error('task is required.');
        }

        if (!ctx?.requestApproval) {
          throw new Error('Operator approval queue is required for connector_run_task.');
        }
        if (ctx?.signal?.aborted) {
          throw new Error('Task cancelled or timed out.');
        }
        const approval = await ctx.requestApproval(
          'connector_run_task',
          { task: task.slice(0, 160) },
          { grantable: false }
        );
        if (!approval?.approved) {
          throw new Error(`Approval denied for connector_run_task${approval?.reason ? `: ${approval.reason}` : '.'}`);
        }

        const ta = deps.getTaskAgentSettings();
        const initialDisabled = deps.getDisabledTools?.() ?? new Set();
        const toolsMap = deps.getToolsMap();

        /** @type {import('../shared/llm-providers.js').LlmToolSpec[]} */
        const availableInnerSpecs = [];
        for (const toolName of INNER_CONNECTOR_TOOLS) {
          if (initialDisabled.has(toolName)) continue;
          const entry = toolsMap.get(toolName);
          if (!entry) continue;
          availableInnerSpecs.push({
            name: entry.name,
            description: entry.description,
            parameters: entry.inputSchema,
          });
        }

        const requestedMaxSteps =
          typeof args.max_steps === 'number' && Number.isFinite(args.max_steps)
            ? Math.floor(args.max_steps)
            : ta.maxSteps;
        const maxSteps = Math.max(1, Math.min(30, Math.min(ta.maxSteps, requestedMaxSteps)));

        return runLlmToolLoop({
          llmRouter,
          serviceId: 'connector',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt:
            'You are a disciplined API and webhook automation assistant operating Local Connector via MCP tools. Inspect available connections and Saved Actions first, prefer Saved Actions and read-only queries where appropriate, respect policy/approval guardrails, and report concise factual results.',
          userPrompt: task,
          tools: availableInnerSpecs,
          maxSteps,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
          executeTool: async (name, rawArgs, signal) => {
            // Live Read-Only check before every inner call.
            if (deps.getReadOnly() && !READ_ONLY_ALLOWED_INNER.has(name)) {
              throw new Error(`Tool "${name}" is blocked in Read-Only mode.`);
            }
            if (!INNER_CONNECTOR_TOOLS.includes(name)) {
              throw new Error(`Tool "${name}" is not permitted inside connector_run_task.`);
            }
            const liveDisabled = deps.getDisabledTools?.() ?? new Set();
            if (liveDisabled.has(name)) {
              throw new Error(`Tool "${name}" is disabled in Local Connector settings.`);
            }
            const entry = toolsMap.get(name);
            if (!entry) {
              throw new Error(`Unknown inner tool "${name}".`);
            }
            let validatedArgs = rawArgs;
            if (entry.zodSchema) {
              const check = validateWithZod(entry.zodSchema, rawArgs);
              if (!check.ok) {
                throw new Error(`Invalid arguments for "${name}": ${check.error}`);
              }
              validatedArgs = /** @type {Record<string, unknown>} */ (check.data);
            }

            const baseCtx = deps.buildContext(signal, ctx);
            const innerRequestApproval = async (
              /** @type {string} */ toolName,
              /** @type {Record<string, unknown>} */ approvalArgs,
              /** @type {{ scopeKey?: string, grantable?: boolean }} */ approvalOpts
            ) => {
              if (signal?.aborted) {
                return { approved: false, reason: 'Task cancelled or timed out.' };
              }
              const approveFn = baseCtx.requestApproval ?? ctx.requestApproval;
              if (!approveFn) {
                return { approved: false, reason: 'Approval queue unavailable.' };
              }
              /** @type {(() => void) | undefined} */
              let onApprovalAbort;
              const approvalPromise = Promise.resolve().then(() => approveFn(toolName, approvalArgs, approvalOpts));
              approvalPromise.catch(() => {});
              try {
                return await Promise.race([
                  approvalPromise,
                  new Promise((resolve) => {
                    onApprovalAbort = () => resolve({ approved: false, reason: 'Task cancelled or timed out.' });
                    signal?.addEventListener('abort', onApprovalAbort, { once: true });
                  }),
                ]);
              } finally {
                if (onApprovalAbort) {
                  signal?.removeEventListener('abort', onApprovalAbort);
                }
              }
            };

            const innerCtx = {
              ...baseCtx,
              requestApproval: innerRequestApproval,
              ...(ctx?.reportProgress ? { reportProgress: ctx.reportProgress } : {}),
            };

            if (signal?.aborted) {
              throw new Error('Task cancelled or timed out.');
            }
            /** @type {(() => void) | undefined} */
            let onAbort;
            const handlerPromise = Promise.resolve().then(() => entry.handler(validatedArgs, innerCtx));
            handlerPromise.catch(() => {});
            try {
              return await Promise.race([
                handlerPromise,
                new Promise((_, reject) => {
                  onAbort = () => reject(new Error('Task cancelled or timed out.'));
                  signal?.addEventListener('abort', onAbort, { once: true });
                }),
              ]);
            } finally {
              if (onAbort) {
                signal?.removeEventListener('abort', onAbort);
              }
            }
          },
        });
      },
    },
  ];
}
