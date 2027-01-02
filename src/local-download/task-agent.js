// @ts-check
/**
 * Autonomous Task Agent tool (`download_run_task`) for `LocalDownloadService`.
 *
 * Uses `runLlmToolLoop()` (`src/shared/task-agent-runner.js`) over safe download
 * tools with Zod argument validation and `ApprovalQueue` retention.
 */
import { z } from 'zod';
import { validateWithZod } from '../shared/schemas.js';
import { runLlmToolLoop } from '../shared/task-agent-runner.js';

const INNER_DOWNLOAD_TOOLS = [
  'download_status',
  'download_list',
  'download_probe_url',
  'download_inspect_video',
  'download_inspect_torrent',
  'download_inspect_archive',
  'download_add',
  'download_wait_for',
  'download_video',
  'download_pause',
  'download_resume',
];

/**
 * @typedef {import('../shared/mcp-service-base.js').McpToolEntry} McpToolEntry
 */

/**
 * Creates the `download_run_task` Task Agent tool for `LocalDownloadService`.
 *
 * @param {{ getLlmRouter: () => import('../shared/llm-providers.js').LlmProviderRouter | null, getTaskAgentSettings: () => import('../shared/settings-store.js').TaskAgentSettings, getSettings?: () => import('../shared/settings-store.js').DownloadServiceSettings, getReadOnly: () => boolean, getDisabledTools?: () => Set<string>, getToolsMap: () => Map<string, McpToolEntry>, buildContext: (signal?: AbortSignal) => Record<string, unknown>, getTelemetry?: () => import('../shared/telemetry.js').TelemetryTracker | null }} deps
 * @returns {McpToolEntry[]}
 */
export function createDownloadTaskAgentTools(deps) {
  return [
    {
      name: 'download_run_task',
      category: 'write',
      requiredScope: 'download:write',
      isTaskAgentTool: true,
      description:
        'Autonomous LLM sub-agent over safe download tools (status, list, probe, inspect, add, wait, video, pause/resume) for multi-step download goals. Requires ApprovalQueue confirmation.',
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
          task: { type: 'string', description: 'Natural-language download goal to execute.' },
          max_steps: { type: 'integer', minimum: 1, maximum: 30, description: 'Optional max LLM tool-calling steps.' },
        },
        required: ['task'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) {
          throw new Error('Tool "download_run_task" is blocked in Read-Only mode.');
        }

        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) {
          throw new Error('Task Agent LLM router is not configured.');
        }

        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task) {
          throw new Error('task is required.');
        }

        if (!ctx?.requestApproval) {
          throw new Error('Operator approval queue is required for download_run_task.');
        }
        const approval = await ctx.requestApproval('download_run_task', { task });
        if (!approval?.approved) {
          throw new Error(`Approval denied for download_run_task${approval?.reason ? `: ${approval.reason}` : '.'}`);
        }
        if (deps.getReadOnly()) {
          throw new Error('Tool "download_run_task" is blocked: Local Download is now in Read-Only mode.');
        }

        const ta = deps.getTaskAgentSettings();
        const initialDisabled = deps.getDisabledTools?.() ?? new Set();
        const toolsMap = deps.getToolsMap();

        /** @type {import('../shared/llm-providers.js').LlmToolSpec[]} */
        const availableInnerSpecs = [];
        for (const toolName of INNER_DOWNLOAD_TOOLS) {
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

        const result = await runLlmToolLoop({
          llmRouter,
          serviceId: 'download',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt:
            'You are a disciplined download automation assistant operating Mister Download Manager via MCP tools. Inspect URLs/formats before downloading when helpful, respect folder and policy guardrails, wait for active downloads when asked, and report concise factual results.',
          userPrompt: task,
          tools: availableInnerSpecs,
          maxSteps,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
          executeTool: async (name, rawArgs, signal) => {
            const READ_ONLY_ALLOWED_INNER = new Set([
              'download_status',
              'download_list',
              'download_pause',
              'download_probe_url',
              'download_inspect_video',
              'download_inspect_torrent',
              'download_inspect_archive',
            ]);
            if (deps.getReadOnly() && !READ_ONLY_ALLOWED_INNER.has(name)) {
              throw new Error(`Tool "${name}" is blocked in Read-Only mode.`);
            }
            if (!INNER_DOWNLOAD_TOOLS.includes(name)) {
              throw new Error(`Tool "${name}" is not permitted inside download_run_task.`);
            }
            const liveDisabled = deps.getDisabledTools?.() ?? new Set();
            if (liveDisabled.has(name)) {
              throw new Error(`Tool "${name}" is disabled in Local Download settings.`);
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
            const baseCtx = deps.buildContext(signal);
            const innerRequestApproval = async (
              /** @type {string} */ toolName,
              /** @type {Record<string, unknown>} */ approvalArgs
            ) => {
              const isHighRiskInner =
                toolName === 'download_video' || (toolName === 'download_add' && approvalArgs?.protocol === 'magnet:');
              if (!isHighRiskInner) {
                return { approved: true };
              }
              if (signal?.aborted) {
                return { approved: false, reason: 'Task cancelled or timed out.' };
              }
              const approveFn = baseCtx.requestApproval ?? ctx.requestApproval;
              if (!approveFn) {
                return { approved: false, reason: 'Approval queue unavailable.' };
              }
              /** @type {(() => void) | undefined} */
              let onApprovalAbort;
              const approvalPromise = Promise.resolve().then(() => approveFn(toolName, approvalArgs));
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

        return result;
      },
    },
  ];
}
