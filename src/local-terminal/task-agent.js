// @ts-check
import { z } from 'zod';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { raceAbort } from '../shared/mcp-service-base.js';
import { validateWithZod } from '../shared/schemas.js';
import {
  parseJsonFromLlmText,
  runLlmToolLoop,
  runSingleLlmTurn,
  sanitizeToolOutputForLlm,
} from '../shared/task-agent-runner.js';

const TERMINAL_LOOP_TOOLS = ['terminal_list', 'terminal_read', 'terminal_create', 'terminal_write', 'terminal_exec'];
const TERMINAL_MUTATING_LOOP_TOOLS = new Set(['terminal_create', 'terminal_write', 'terminal_exec']);

/**
 * Sleeps for `ms` milliseconds, rejecting early if `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('Task aborted by caller.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Task aborted by caller.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Creates `terminal_run_task`, `terminal_watch_until`, and `terminal_diagnose_failure` tools.
 *
 * @param {{
 *   getLlmRouter: () => import('../shared/llm-providers.js').LlmProviderRouter | null,
 *   getTaskAgentSettings: () => import('../shared/settings-store.js').TaskAgentSettings,
 *   getReadOnly?: () => boolean,
 *   getDisabledTools?: () => Set<string>,
 *   getToolsMap: () => Map<string, import('../shared/mcp-service-base.js').McpToolEntry>,
 *   buildContext: (signal?: AbortSignal) => Record<string, unknown>,
 *   getTelemetry?: () => import('../shared/telemetry.js').TelemetryTracker | null,
 * }} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createTerminalTaskAgentTools(deps) {
  return [
    {
      name: 'terminal_run_task',
      category: 'write',
      requiredScope: 'terminal:write',
      isTaskAgentTool: true,
      description:
        'Runs an autonomous local/cloud LLM sub-agent over interactive PTY sessions (terminal_create, terminal_write, terminal_read, terminal_exec) to complete a shell/CLI goal.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: z.object({
        goal: z.string().min(1),
        session_id: z.string().optional(),
        cwd: z.string().optional(),
        shell: z.string().optional(),
        max_steps: z.number().int().min(1).max(30).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Goal to accomplish in the terminal.' },
          session_id: { type: 'string', description: 'Optional existing PTY session_id to reuse.' },
          cwd: { type: 'string', description: 'Optional working directory for a new session.' },
          shell: { type: 'string', description: 'Optional shell binary name.' },
          max_steps: { type: 'integer', minimum: 1, maximum: 30, description: 'Optional max LLM tool-calling steps.' },
        },
        required: ['goal'],
      },
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
        if (!goal) throw new Error('goal is required.');

        await ctx.requireApproval('terminal_run_task', args);
        const ta = deps.getTaskAgentSettings();
        const disabled = deps.getDisabledTools?.();
        const toolsMap = deps.getToolsMap();

        /** @type {import('../shared/llm-providers.js').LlmToolSpec[]} */
        const llmTools = [];
        for (const name of TERMINAL_LOOP_TOOLS) {
          if (disabled?.has(name)) continue;
          const entry = toolsMap.get(name);
          if (!entry) continue;
          llmTools.push({
            name: entry.name,
            description: entry.description,
            parameters: entry.inputSchema,
          });
        }

        let lastSessionId = typeof args.session_id === 'string' ? args.session_id : null;

        const contextHints = [
          lastSessionId ? `Existing sessionId: ${lastSessionId}` : '',
          typeof args.cwd === 'string' && args.cwd.trim() ? `Preferred cwd: ${args.cwd.trim()}` : '',
          typeof args.shell === 'string' && args.shell.trim() ? `Preferred shell: ${args.shell.trim()}` : '',
        ]
          .filter(Boolean)
          .join('\n');

        const result = await runLlmToolLoop({
          llmRouter,
          serviceId: 'terminal',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt: `You are Local Terminal Task Agent. Drive the PTY tools to achieve the user's goal cleanly and concisely. Always verify command output via terminal_read or terminal_exec before concluding.${contextHints ? `\n${contextHints}` : ''}`,
          userPrompt: goal,
          tools: llmTools,
          maxSteps: typeof args.max_steps === 'number' ? args.max_steps : ta.maxSteps,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
          executeTool: async (name, toolArgs, signal) => {
            if (signal?.aborted) {
              throw new Error('Task aborted.');
            }
            if (!TERMINAL_LOOP_TOOLS.includes(name)) {
              throw new Error(`Tool "${name}" is not permitted in terminal_run_task.`);
            }
            if (TERMINAL_MUTATING_LOOP_TOOLS.has(name) && deps.getReadOnly?.()) {
              throw new Error(`Tool "${name}" is blocked: Local Terminal is now in Read-Only mode.`);
            }
            if (deps.getDisabledTools?.().has(name)) {
              throw new Error(`Tool "${name}" is disabled in Local Terminal settings.`);
            }
            const entry = toolsMap.get(name);
            if (!entry) throw new Error(`Unknown tool "${name}".`);
            let validated = toolArgs;
            if (entry.zodSchema) {
              const check = validateWithZod(entry.zodSchema, toolArgs);
              if (!check.ok) throw new Error(`Invalid arguments for "${name}": ${check.error}`);
              validated = /** @type {Record<string, unknown>} */ (check.data);
            }
            const hasElevatedBatchItem =
              name === 'terminal_exec_batch' &&
              Array.isArray(validated.commands) &&
              validated.commands.some((c) =>
                Boolean(c && typeof c === 'object' && /** @type {any} */ (c).elevated === true)
              );
            if (
              validated.elevated === true ||
              hasElevatedBatchItem ||
              (name === 'terminal_write' &&
                typeof validated.session_id === 'string' &&
                ctx.pty?.isElevatedSession?.(validated.session_id))
            ) {
              throw new Error(
                'Elevated terminal execution is not permitted inside autonomous terminal_run_task loops.'
              );
            }
            const innerCtx = {
              ...deps.buildContext(signal),
              requireApproval: async () => {},
            };
            const run = entry.handler(validated, innerCtx);
            const out = await (signal ? raceAbort(run, signal) : run);
            if (
              out &&
              typeof out === 'object' &&
              typeof (/** @type {Record<string, unknown>} */ (out).id) === 'string'
            ) {
              lastSessionId = /** @type {string} */ (/** @type {Record<string, unknown>} */ (out).id);
            } else if (typeof validated.session_id === 'string' && validated.session_id) {
              lastSessionId = validated.session_id;
            }
            return out;
          },
        });

        let outputTail = '';
        if (lastSessionId) {
          try {
            const readRes = ctx.pty.readSession(lastSessionId);
            outputTail = redactInlineCredentials(String(readRes?.output ?? '').slice(-2000));
          } catch {
            outputTail = '';
          }
        }

        return {
          summary: result.summary,
          sessionId: lastSessionId,
          steps: result.steps,
          outputTail,
          toolCalls: result.toolCalls,
          providerId: result.providerId,
          model: result.model,
        };
      },
    },
    {
      name: 'terminal_watch_until',
      category: 'read',
      requiredScope: 'terminal:read',
      isTaskAgentTool: true,
      description:
        'Polls a PTY session buffer and uses the Task Agent LLM to detect when a target condition or error occurs, returning only the relevant summary.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z.object({
        session_id: z.string().min(1),
        condition: z.string().min(1),
        timeout_ms: z.number().int().min(1000).max(600_000).optional(),
        poll_interval_ms: z.number().int().min(500).max(30_000).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Active PTY session_id to watch.' },
          condition: {
            type: 'string',
            description: 'Condition to watch for (e.g. "server listening" or "build failed").',
          },
          timeout_ms: {
            type: 'integer',
            minimum: 1000,
            maximum: 600000,
            description: 'Watch timeout in milliseconds.',
          },
          poll_interval_ms: {
            type: 'integer',
            minimum: 500,
            maximum: 30000,
            description: 'Poll interval in milliseconds.',
          },
        },
        required: ['session_id', 'condition'],
      },
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
        const condition = typeof args.condition === 'string' ? args.condition.trim() : '';
        if (!sessionId || !condition) throw new Error('session_id and condition are required.');

        const ta = deps.getTaskAgentSettings();
        const rawTimeout = Number(args.timeout_ms ?? ta.timeoutMs);
        const maxWait = Math.min(ta.timeoutMs, Math.max(1000, Number.isFinite(rawTimeout) ? rawTimeout : ta.timeoutMs));
        const rawPoll = Number(args.poll_interval_ms ?? 1500);
        const pollMs = Math.max(500, Math.min(30_000, Number.isFinite(rawPoll) ? rawPoll : 1500));
        const startedAt = Date.now();
        let offset = 0;
        let accumulated = '';
        let lastCheckedOffset = -1;

        while (Date.now() - startedAt < maxWait) {
          const snap = ctx.pty.readSession(sessionId, { offset, strip: true });
          const chunk = String(snap?.output ?? '');
          if (typeof snap?.nextOffset === 'number') offset = snap.nextOffset;
          if (chunk) {
            accumulated = (accumulated + chunk).slice(-8000);
          }

          if (accumulated.length > 0 && offset !== lastCheckedOffset) {
            lastCheckedOffset = offset;
            const resp = await runSingleLlmTurn({
              llmRouter,
              serviceId: 'terminal',
              telemetry: deps.getTelemetry?.() ?? null,
              systemPrompt:
                'You monitor terminal logs. Respond with JSON only: {"matched": boolean, "status": "matched"|"error"|"waiting", "reason": string}.',
              userPrompt: `Condition: ${condition}\n\nRecent terminal output:\n${sanitizeToolOutputForLlm(accumulated, 6000)}`,
              timeoutMs: Math.min(ta.llmTimeoutMs, Math.max(1000, maxWait - (Date.now() - startedAt))),
              signal: ctx?.signal,
            });
            const parsed = parseJsonFromLlmText(resp.text);
            if (parsed && (parsed.matched === true || parsed.status === 'matched' || parsed.status === 'error')) {
              return {
                matched: Boolean(parsed.matched || parsed.status === 'matched'),
                status: String(parsed.status || 'matched'),
                elapsedMs: Date.now() - startedAt,
                reason: String(parsed.reason || ''),
                matchedOutput: redactInlineCredentials(accumulated.slice(-2000)),
                providerId: resp.providerId,
                model: resp.model,
              };
            }
          }

          if (snap && snap.alive === false && !chunk) {
            return {
              matched: false,
              status: 'exited',
              elapsedMs: Date.now() - startedAt,
              reason: `Session "${sessionId}" exited before condition "${condition}" was observed.`,
              matchedOutput: redactInlineCredentials(accumulated.slice(-2000)),
              providerId: null,
              model: null,
            };
          }

          if (Date.now() - startedAt + pollMs >= maxWait) break;
          await sleepAbortable(pollMs, ctx?.signal);
        }

        return {
          matched: false,
          status: 'timeout',
          elapsedMs: Date.now() - startedAt,
          reason: `Condition "${condition}" not observed within ${Math.round(maxWait / 1000)}s.`,
          matchedOutput: redactInlineCredentials(accumulated.slice(-2000)),
          providerId: null,
          model: null,
        };
      },
    },
    {
      name: 'terminal_diagnose_failure',
      category: 'read',
      requiredScope: 'terminal:read',
      isTaskAgentTool: true,
      description:
        'Analyzes recent PTY session output or a failed command log via the Task Agent LLM to identify root cause and suggested fix.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z.object({
        session_id: z.string().optional(),
        output: z.string().optional(),
        command: z.string().optional(),
        exit_code: z.number().int().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Optional PTY session_id to read output from.' },
          output: { type: 'string', description: 'Optional raw terminal output/stderr to diagnose.' },
          command: { type: 'string', description: 'Optional command that failed.' },
          exit_code: { type: 'integer', description: 'Optional process exit code.' },
        },
      },
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const ta = deps.getTaskAgentSettings();

        let text = typeof args.output === 'string' ? args.output : '';
        if (!text && typeof args.session_id === 'string' && args.session_id.trim()) {
          const snap = ctx.pty.readSession(args.session_id.trim(), { offset: 0, strip: true });
          text = String(snap?.output ?? '');
        }
        if (!text.trim()) throw new Error('Provide either session_id with output or non-empty output.');

        const meta = [
          typeof args.command === 'string' && args.command.trim() ? `Command: ${args.command.trim()}` : '',
          typeof args.exit_code === 'number' ? `Exit code: ${args.exit_code}` : '',
        ]
          .filter(Boolean)
          .join('\n');

        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'terminal',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt:
            'You diagnose failed terminal commands. Respond with JSON only: {"rootCause": string, "category": string, "suggestedFix": string, "relevantLines": string[]}.',
          userPrompt: `${meta ? `${meta}\n\n` : ''}Terminal output:\n${sanitizeToolOutputForLlm(text.slice(-10000), 10000)}`,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
        });

        const parsed = parseJsonFromLlmText(resp.text);
        return {
          ...(parsed ?? {
            rootCause: resp.text.trim(),
            category: 'unknown',
            suggestedFix: '',
            relevantLines: [],
          }),
          providerId: resp.providerId,
          model: resp.model,
        };
      },
    },
  ];
}
