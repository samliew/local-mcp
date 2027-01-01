// @ts-check
import { z } from 'zod';
import { raceAbort } from '../shared/mcp-service-base.js';
import { validateWithZod } from '../shared/schemas.js';
import {
  parseJsonFromLlmText,
  runLlmToolLoop,
  runSingleLlmTurn,
  sanitizeToolOutputForLlm,
} from '../shared/task-agent-runner.js';

const READ_LOOP_TOOL_NAMES = [
  'list_mounts',
  'list_directory',
  'find_files',
  'search_files',
  'file_outline',
  'read_symbol',
  'read_file',
  'read_files',
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
];

const WRITE_LOOP_TOOL_NAMES = ['edit_file', 'apply_patch', 'write_file', 'create_directory', 'folder_run_preset'];

/**
 * Creates `folder_run_task` and `folder_review_diff` synthetic Task Agent tools.
 *
 * @param {{
 *   getLlmRouter: () => import('../shared/llm-providers.js').LlmProviderRouter | null,
 *   getTaskAgentSettings: () => import('../shared/settings-store.js').TaskAgentSettings,
 *   getReadOnly: () => boolean,
 *   getDisabledTools?: () => Set<string>,
 *   getToolsMap: () => Map<string, import('../shared/mcp-service-base.js').McpToolEntry>,
 *   buildContext: (signal?: AbortSignal, callerCtx?: { scopes?: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string, clientIp?: string }) => Record<string, unknown>,
 *   getTelemetry?: () => import('../shared/telemetry.js').TelemetryTracker | null,
 * }} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createFolderTaskAgentTools(deps) {
  return [
    {
      name: 'folder_run_task',
      category: 'read',
      requiredScope: 'folder:read',
      isTaskAgentTool: true,
      description:
        'Runs an autonomous local/cloud LLM sub-agent over mounted workspace files and Git tools to investigate codebases or apply edits (when allow_write=true and not Read-Only), returning a concise summary.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: z.object({
        task: z.string().min(1),
        mount: z.string().optional(),
        allow_write: z.boolean().optional(),
        max_steps: z.number().int().min(1).max(30).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Natural-language task or question about the mounted workspace.' },
          mount: { type: 'string', description: 'Optional mount name to focus on.' },
          allow_write: {
            type: 'boolean',
            description: 'Allow file edits and presets when Local Folder is not in Read-Only mode (default: false).',
          },
          max_steps: { type: 'integer', minimum: 1, maximum: 30, description: 'Optional max LLM tool-calling steps.' },
        },
        required: ['task'],
      },
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task) throw new Error('task is required.');

        const ta = deps.getTaskAgentSettings();
        const readOnly = deps.getReadOnly();
        const callerScopes = Array.isArray(/** @type {{ scopes?: string[] }} */ (ctx)?.scopes)
          ? /** @type {{ scopes?: string[] }} */ (ctx).scopes
          : null;
        const hasWriteScope = !callerScopes || callerScopes.includes('folder:write');
        if (args.allow_write && callerScopes && !hasWriteScope) {
          throw new Error('Insufficient scope: "folder_run_task" with allow_write=true requires "folder:write".');
        }
        let canWrite = Boolean(args.allow_write) && !readOnly && hasWriteScope;
        if (canWrite) {
          const sec = typeof ctx?.getSecurity === 'function' ? ctx.getSecurity() : {};
          if (sec.requireWriteApproval) {
            if (typeof ctx?.requestApproval !== 'function') {
              throw new Error(
                'Write operation "folder_run_task" requires operator approval, but approval queue is unavailable.'
              );
            }
            const decision = await ctx.requestApproval('folder_run_task', `allowWrite=true: ${task.slice(0, 140)}`, {
              grantable: false,
            });
            if (!decision.approved) {
              throw new Error(`Operator denied folder_run_task: ${decision.reason}`);
            }
            if (deps.getReadOnly()) {
              throw new Error('Local Folder entered Read-Only mode while awaiting approval; folder_run_task aborted.');
            }
          }
          canWrite = !deps.getReadOnly();
        }
        const toolsMap = deps.getToolsMap();
        const disabled = deps.getDisabledTools?.();

        const rawAllowedNames = canWrite ? [...READ_LOOP_TOOL_NAMES, ...WRITE_LOOP_TOOL_NAMES] : READ_LOOP_TOOL_NAMES;
        const allowedNames = disabled ? rawAllowedNames.filter((n) => !disabled.has(n)) : rawAllowedNames;
        /** @type {import('../shared/llm-providers.js').LlmToolSpec[]} */
        const llmTools = [];
        for (const name of allowedNames) {
          const entry = toolsMap.get(name);
          if (!entry) continue;
          llmTools.push({
            name: entry.name,
            description: entry.description,
            parameters: entry.inputSchema,
          });
        }

        /** @type {Set<string>} */
        const filesRead = new Set();
        /** @type {Set<string>} */
        const filesModified = new Set();
        const mountHint =
          typeof args.mount === 'string' && args.mount.trim() ? `\nPreferred mount: ${args.mount.trim()}` : '';
        const modeHint = canWrite
          ? 'Read and write tools are enabled.'
          : 'Read-Only mode: only inspection/search/git tools are available.';

        const result = await runLlmToolLoop({
          llmRouter,
          serviceId: 'folder',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt: `You are Local Folder Task Agent. Accomplish the user's workspace task using the provided file/git tools. Be concise, cite exact file paths and line numbers, and stop as soon as you have the answer.${mountHint}\n${modeHint}`,
          userPrompt: task,
          tools: llmTools,
          maxSteps: typeof args.max_steps === 'number' ? args.max_steps : ta.maxSteps,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
          executeTool: async (name, toolArgs, signal) => {
            if (signal?.aborted) {
              throw new Error('Task aborted.');
            }
            if (!allowedNames.includes(name)) {
              throw new Error(`Tool "${name}" is not permitted in this task.`);
            }
            if (WRITE_LOOP_TOOL_NAMES.includes(name) && deps.getReadOnly()) {
              throw new Error(`Tool "${name}" is blocked: Local Folder is now in Read-Only mode.`);
            }
            if (deps.getDisabledTools?.().has(name)) {
              throw new Error(`Tool "${name}" is disabled in Local Folder settings.`);
            }
            const entry = toolsMap.get(name);
            if (!entry) throw new Error(`Unknown tool "${name}".`);
            let validated = toolArgs;
            if (entry.zodSchema) {
              const check = validateWithZod(entry.zodSchema, toolArgs);
              if (!check.ok) throw new Error(`Invalid arguments for "${name}": ${check.error}`);
              validated = /** @type {Record<string, unknown>} */ (check.data);
            }
            if (typeof validated.path === 'string') {
              if (WRITE_LOOP_TOOL_NAMES.includes(name)) filesModified.add(validated.path);
              else filesRead.add(validated.path);
            }
            const run = entry.handler(validated, deps.buildContext(signal, ctx));
            return signal ? raceAbort(run, signal) : run;
          },
        });

        return {
          summary: result.summary,
          steps: result.steps,
          filesRead: Array.from(filesRead),
          filesModified: Array.from(filesModified),
          toolCalls: result.toolCalls,
          providerId: result.providerId,
          model: result.model,
        };
      },
    },
    {
      name: 'folder_review_diff',
      category: 'read',
      requiredScope: 'folder:read',
      isTaskAgentTool: true,
      description:
        'Collects git_status and git_diff for a mounted repository and uses the Task Agent LLM to produce a structured code review (risks, bugs, missing tests).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z.object({
        mount: z.string().optional(),
        ref: z.string().optional(),
        focus: z.string().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to first mount).' },
          ref: { type: 'string', description: 'Optional git ref to diff against (default: working tree).' },
          focus: { type: 'string', description: 'Optional review focus (e.g. security, performance, types).' },
        },
      },
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const ta = deps.getTaskAgentSettings();
        const disabled = deps.getDisabledTools?.();
        if (disabled?.has('git_status') || disabled?.has('git_diff')) {
          throw new Error('Git tools are disabled in Local Folder settings.');
        }
        const toolsMap = deps.getToolsMap();
        const toolCtx = deps.buildContext(ctx?.signal, ctx);

        const statusTool = toolsMap.get('git_status');
        const diffTool = toolsMap.get('git_diff');
        if (!statusTool || !diffTool) throw new Error('Git tools are not registered.');

        const mountsObj = /** @type {{ listMounts?: () => Array<{ name: string }> } | undefined} */ (toolCtx.mounts);
        const defaultMount = mountsObj?.listMounts?.()[0]?.name ?? '';
        const mountName = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : defaultMount;
        if (!mountName) throw new Error('No mounted folder available for git review.');

        const gitArgs = {
          mount: mountName,
          ...(typeof args.ref === 'string' && args.ref.trim() ? { ref: args.ref.trim() } : {}),
        };
        const [statusRes, diffRes] = await Promise.all([
          (ctx?.signal
            ? raceAbort(statusTool.handler(gitArgs, toolCtx), ctx.signal)
            : statusTool.handler(gitArgs, toolCtx)
          ).catch((e) => {
            if (ctx?.signal?.aborted) throw e;
            return { error: e instanceof Error ? e.message : String(e) };
          }),
          (ctx?.signal
            ? raceAbort(diffTool.handler(gitArgs, toolCtx), ctx.signal)
            : diffTool.handler(gitArgs, toolCtx)
          ).catch((e) => {
            if (ctx?.signal?.aborted) throw e;
            return { error: e instanceof Error ? e.message : String(e) };
          }),
        ]);

        const focusLine =
          typeof args.focus === 'string' && args.focus.trim() ? `\nReview focus: ${args.focus.trim()}` : '';
        const prompt = `Review the following git status and diff.${focusLine}\nReturn JSON with keys: {"summary": string, "riskLevel": "low"|"medium"|"high", "findings": string[], "filesChanged": string[]}.\n\nGIT STATUS:\n${sanitizeToolOutputForLlm(statusRes, 4000)}\n\nGIT DIFF:\n${sanitizeToolOutputForLlm(diffRes, 14000)}`;

        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'folder',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt: 'You are a senior code reviewer. Respond with concise, accurate JSON only.',
          userPrompt: prompt,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
        });

        const parsed = parseJsonFromLlmText(resp.text);
        return {
          ...(parsed ?? { summary: resp.text.trim(), riskLevel: 'medium', findings: [], filesChanged: [] }),
          providerId: resp.providerId,
          model: resp.model,
        };
      },
    },
  ];
}
