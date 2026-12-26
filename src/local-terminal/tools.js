// @ts-check
import crypto from 'node:crypto';
import { z } from 'zod';
import { runWithConcurrency } from '../shared/mcp-service-base.js';
import { resolvePresetArgs, runChecksBatch, runPresetProcess } from '../shared/preset-runner.js';
import { zodToToolInputSchema } from '../shared/schemas.js';

/**
 * @typedef {Object} TerminalPreset
 * @property {string} id
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 */

const terminalListSchema = z.object({});
const terminalReadSchema = z.object({
  sessionId: z.string().min(1),
  offset: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(256).max(64_000).optional(),
  stripAnsi: z.boolean().optional(),
});
const terminalCreateSchema = z.object({
  shell: z.string().optional(),
  cwd: z.string().optional(),
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(4).max(200).optional(),
  elevated: z.boolean().optional(),
});
const terminalWriteSchema = z.object({
  sessionId: z.string().min(1),
  input: z.string(),
  waitMs: z.number().min(0).max(10_000).optional(),
  stripAnsi: z.boolean().optional(),
});
const terminalResizeSchema = z.object({
  sessionId: z.string().min(1),
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(4).max(200),
});
const terminalKillSchema = z.object({
  sessionId: z.string().min(1),
});
const terminalExecSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
  stripAnsi: z.boolean().optional(),
  elevated: z.boolean().optional(),
});
const terminalRunPresetSchema = z.object({
  presetId: z.string().min(1),
  cwd: z.string().optional(),
  params: z.record(z.string(), z.string()).optional(),
});
const terminalCreatePresetSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
});
const terminalReadBatchSchema = z.object({
  sessions: z
    .array(
      z.object({
        sessionId: z.string().min(1),
        offset: z.number().int().min(0).optional(),
        maxChars: z.number().int().min(256).max(64_000).optional(),
        stripAnsi: z.boolean().optional(),
      })
    )
    .min(1)
    .max(20),
  stripAnsi: z.boolean().optional(),
  maxTotalChars: z.number().int().min(1_024).max(128_000).optional(),
});
const terminalExecBatchSchema = z.object({
  commands: z
    .array(
      z.object({
        command: z.string().min(1),
        cwd: z.string().optional(),
        timeoutMs: z.number().int().min(500).max(120_000).optional(),
        stripAnsi: z.boolean().optional(),
        elevated: z.boolean().optional(),
      })
    )
    .min(1)
    .max(12),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
  concurrency: z.number().int().min(1).max(6).optional(),
  stopOnError: z.boolean().optional(),
  stripAnsi: z.boolean().optional(),
  elevated: z.boolean().optional(),
});
const terminalRunChecksSchema = z.object({
  cwd: z.string().optional(),
  checks: z
    .array(
      z.object({
        name: z.string().optional(),
        presetId: z.string().optional(),
        cwd: z.string().optional(),
        command: z.string().optional(),
        args: z.array(z.string()).optional(),
      })
    )
    .min(1)
    .max(12),
  concurrency: z.number().int().min(1).max(8).optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  outputMode: z.enum(['compact', 'full']).optional(),
});

/**
 * Creates the MCP tool definitions for `LocalTerminalService`.
 *
 * @param {{ getPresets?: () => TerminalPreset[], addPreset?: (preset: TerminalPreset) => Promise<void> | void }} [options]
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createTerminalTools(options = {}) {
  const getPresets = options.getPresets ?? (() => []);
  return [
    {
      name: 'terminal_list',
      category: 'read',
      requiredScope: 'terminal:read',
      description: 'List active interactive terminal sessions, including PID, backend, cwd, and output offset.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: terminalListSchema,
      inputSchema: zodToToolInputSchema(terminalListSchema),
      outputSchema: {
        type: 'object',
        properties: { sessions: { type: 'array' } },
        required: ['sessions'],
      },
      handler: async (_args, ctx) => {
        return { sessions: ctx.pty.listSessions() };
      },
    },
    {
      name: 'terminal_read',
      category: 'read',
      requiredScope: 'terminal:read',
      description:
        'Read buffered output from a terminal session starting at an optional offset (ANSI stripped by default).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: terminalReadSchema,
      inputSchema: zodToToolInputSchema(terminalReadSchema),
      outputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          output: { type: 'string' },
          nextOffset: { type: 'integer' },
          truncated: { type: 'boolean' },
          alive: { type: 'boolean' },
        },
        required: ['id', 'output', 'nextOffset', 'truncated', 'alive'],
      },
      handler: async (args, ctx) => {
        return ctx.pty.readSession(String(args.sessionId || ''), {
          offset: args.offset !== undefined ? Number(args.offset) : undefined,
          maxChars: args.maxChars !== undefined ? Number(args.maxChars) : undefined,
          strip: args.stripAnsi !== false,
        });
      },
    },
    {
      name: 'terminal_create',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Start a new interactive PTY terminal session in an optional working directory.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: terminalCreateSchema,
      inputSchema: zodToToolInputSchema(terminalCreateSchema),
      outputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          shell: { type: 'string' },
          cwd: { type: 'string' },
          backend: { type: 'string' },
          alive: { type: 'boolean' },
        },
        required: ['id', 'shell', 'cwd', 'backend', 'alive'],
      },
      handler: async (args, ctx) => {
        await ctx.requireApproval('terminal_create', args);
        return ctx.pty.createSession({
          shell: typeof args.shell === 'string' ? args.shell : undefined,
          cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
          cols: args.cols !== undefined ? Number(args.cols) : undefined,
          rows: args.rows !== undefined ? Number(args.rows) : undefined,
          ...(args.elevated ? { elevated: true } : {}),
        });
      },
    },
    {
      name: 'terminal_write',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Send input (e.g. a command ending with \\n) to an active terminal session and return new output.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: terminalWriteSchema,
      inputSchema: zodToToolInputSchema(terminalWriteSchema),
      outputSchema: {
        type: 'object',
        properties: {
          output: { type: 'string' },
          nextOffset: { type: 'integer' },
          alive: { type: 'boolean' },
        },
        required: ['output', 'nextOffset', 'alive'],
      },
      handler: async (args, ctx) => {
        await ctx.requireApproval('terminal_write', args);
        return ctx.pty.writeSession(String(args.sessionId || ''), String(args.input ?? ''), {
          waitMs: args.waitMs !== undefined ? Number(args.waitMs) : undefined,
          strip: args.stripAnsi !== false,
        });
      },
    },
    {
      name: 'terminal_resize',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Resize an active terminal PTY session.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: terminalResizeSchema,
      inputSchema: zodToToolInputSchema(terminalResizeSchema),
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, cols: { type: 'integer' }, rows: { type: 'integer' } },
        required: ['ok'],
      },
      handler: async (args, ctx) => {
        const cols = Number(args.cols);
        const rows = Number(args.rows);
        const applied = ctx.pty.resizeSession(String(args.sessionId || ''), cols, rows);
        return { ok: true, cols: applied.cols, rows: applied.rows };
      },
    },
    {
      name: 'terminal_kill',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Terminate a terminal session and its entire process tree.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: terminalKillSchema,
      inputSchema: zodToToolInputSchema(terminalKillSchema),
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, killed: { type: 'boolean' } },
        required: ['ok', 'killed'],
      },
      handler: async (args, ctx) => {
        const killed = await ctx.pty.killSession(String(args.sessionId || ''));
        return { ok: true, killed };
      },
    },
    {
      name: 'terminal_exec',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Run a one-shot shell command cleanly with timeout and cancellation support.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: terminalExecSchema,
      inputSchema: zodToToolInputSchema(terminalExecSchema),
      outputSchema: {
        type: 'object',
        properties: {
          exitCode: { type: 'integer' },
          output: { type: 'string' },
          timedOut: { type: 'boolean' },
        },
        required: ['exitCode', 'output', 'timedOut'],
      },
      handler: async (args, ctx) => {
        await ctx.requireApproval('terminal_exec', args);
        return ctx.pty.execOneShot(String(args.command || ''), {
          cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
          timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : undefined,
          strip: args.stripAnsi !== false,
          ...(args.elevated ? { elevated: true } : {}),
          signal: ctx.signal,
        });
      },
    },
    {
      name: 'terminal_run_preset',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Run an operator-allowlisted command preset in Local Terminal (shell: false).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: terminalRunPresetSchema,
      inputSchema: zodToToolInputSchema(terminalRunPresetSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          preset: { type: 'string' },
          cwd: { type: 'string' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
        },
        required: ['ok', 'preset', 'cwd', 'stdout', 'stderr'],
      },
      handler: async (args, ctx) => {
        const presetId = String(args.presetId || '').trim();
        const preset = getPresets().find((p) => p.id === presetId || p.name === presetId);
        if (!preset) {
          throw new Error(`Unknown command preset "${presetId}".`);
        }
        const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
        const presetParams =
          args.params && typeof args.params === 'object' && !Array.isArray(args.params)
            ? /** @type {Record<string, unknown>} */ (args.params)
            : undefined;
        const { stdout, stderr } = await runPresetProcess(preset, {
          cwd,
          timeoutMs: 60_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: ctx.signal,
          params: presetParams,
        });
        return { ok: true, preset: preset.name, cwd, stdout, stderr };
      },
    },
    {
      name: 'terminal_create_preset',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Create and persist a command preset for Local Terminal.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: terminalCreatePresetSchema,
      inputSchema: zodToToolInputSchema(terminalCreatePresetSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          preset: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              command: { type: 'string' },
              args: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'name', 'command', 'args'],
          },
        },
        required: ['ok', 'preset'],
      },
      handler: async (args, ctx) => {
        await ctx.requireApproval('terminal_create_preset', args);
        const name = String(args.name || '').trim();
        const command = String(args.command || '').trim();
        const cmdArgs = Array.isArray(args.args) ? args.args.map((a) => String(a)) : [];
        if (!name) throw new Error('Preset name is required.');
        if (!command) throw new Error('Preset command is required.');
        if (getPresets().some((p) => p.name.toLowerCase() === name.toLowerCase())) {
          throw new Error(`A preset named "${name}" already exists.`);
        }
        /** @type {TerminalPreset} */
        const preset = {
          id: `preset_${crypto.randomBytes(4).toString('hex')}`,
          name,
          command,
          args: cmdArgs,
        };
        if (options.addPreset) {
          await options.addPreset(preset);
        }
        return { ok: true, preset };
      },
    },
    {
      name: 'terminal_run_checks',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Run 1-12 presetId entries and/or raw commands concurrently (default concurrency: 4).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: terminalRunChecksSchema,
      inputSchema: zodToToolInputSchema(terminalRunChecksSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          passed: { type: 'integer' },
          failed: { type: 'integer' },
          results: { type: 'array' },
        },
        required: ['ok', 'passed', 'failed', 'results'],
      },
      handler: async (args, ctx) => {
        const checks = Array.isArray(args.checks) ? args.checks : [];
        if (checks.length === 0) throw new Error('checks must be a non-empty array.');
        if (checks.length > 12) throw new Error('terminal_run_checks supports at most 12 checks per call.');
        const defaultCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
        const concurrency = Math.min(8, Math.max(1, Number(args.concurrency) || 4));
        const timeoutMs = Math.min(120_000, Math.max(1_000, Number(args.timeoutMs) || 60_000));
        const outputMode = args.outputMode === 'full' ? 'full' : 'compact';
        const presets = getPresets();

        /** @type {Array<{ name: string, bin: string, args: string[], cwd: string }>} */
        const planned = [];
        let hasRawCommand = false;
        for (const raw of checks) {
          const item = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const cwd = typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd.trim() : defaultCwd;
          if (typeof item.presetId === 'string' && item.presetId.trim()) {
            const presetId = item.presetId.trim();
            const preset = presets.find((p) => p.id === presetId || p.name === presetId);
            if (!preset) throw new Error(`Unknown command preset "${presetId}".`);
            const rawItemParams =
              item.params && typeof item.params === 'object' && !Array.isArray(item.params)
                ? /** @type {Record<string, unknown>} */ (item.params)
                : {};
            const resolvedArgs = resolvePresetArgs(preset.args, rawItemParams, /** @type {any} */ (preset).params);
            planned.push({
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : preset.name,
              bin: preset.command,
              args: resolvedArgs,
              cwd,
            });
          } else {
            hasRawCommand = true;
            const command = String(item.command || '').trim();
            if (!command) throw new Error('Each check requires either presetId or command.');
            const cmdArgs = Array.isArray(item.args) ? item.args.map((a) => String(a)) : [];
            planned.push({
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : command,
              bin: command,
              args: cmdArgs,
              cwd,
            });
          }
        }

        if (hasRawCommand) {
          await ctx.requireApproval('terminal_run_checks', args);
        }

        return runChecksBatch(planned, { concurrency, timeoutMs, outputMode, signal: ctx.signal });
      },
    },
    {
      name: 'terminal_read_batch',
      category: 'read',
      requiredScope: 'terminal:read',
      description:
        'Read buffered output from multiple interactive terminal sessions in a single round-trip with a shared character budget.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: terminalReadBatchSchema,
      inputSchema: zodToToolInputSchema(terminalReadBatchSchema),
      outputSchema: {
        type: 'object',
        properties: {
          results: { type: 'array' },
          totalChars: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
        required: ['results', 'totalChars', 'truncated'],
      },
      handler: async (args, ctx) => {
        const items = Array.isArray(args.sessions) ? args.sessions : [];
        const maxTotalChars = Math.min(128_000, Math.max(1_024, Number(args.maxTotalChars) || 64_000));
        const defaultStrip = args.stripAnsi !== false;
        /** @type {Array<Record<string, unknown>>} */
        const results = [];
        let totalChars = 0;
        let truncated = false;

        for (const raw of items) {
          const item = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const sessionId = String(item.sessionId || '');
          const remaining = maxTotalChars - totalChars;
          if (remaining <= 0) {
            truncated = true;
            results.push({ sessionId, ok: false, error: 'Shared maxTotalChars budget exceeded.' });
            continue;
          }
          try {
            const perMax = item.maxChars !== undefined ? Math.min(Number(item.maxChars), remaining) : remaining;
            const res = ctx.pty.readSession(sessionId, {
              offset: item.offset !== undefined ? Number(item.offset) : undefined,
              maxChars: Math.max(1, perMax),
              strip: item.stripAnsi !== undefined ? item.stripAnsi !== false : defaultStrip,
            });
            totalChars += res.output.length;
            if (res.truncated) truncated = true;
            results.push({ sessionId, ok: true, ...res });
          } catch (err) {
            results.push({ sessionId, ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }

        return { results, totalChars, truncated };
      },
    },
    {
      name: 'terminal_exec_batch',
      category: 'write',
      requiredScope: 'terminal:write',
      description:
        'Execute multiple one-shot shell commands in a single MCP call with bounded concurrency or sequential stopOnError.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: terminalExecBatchSchema,
      inputSchema: zodToToolInputSchema(terminalExecBatchSchema),
      outputSchema: {
        type: 'object',
        properties: {
          results: { type: 'array' },
          succeeded: { type: 'integer' },
          failed: { type: 'integer' },
          stoppedEarly: { type: 'boolean' },
        },
        required: ['results', 'succeeded', 'failed', 'stoppedEarly'],
      },
      handler: async (args, ctx) => {
        const commands = Array.isArray(args.commands) ? args.commands : [];
        if (commands.length === 0) throw new Error('commands must be a non-empty array.');
        await ctx.requireApproval('terminal_exec_batch', args);

        const defaultCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
        const defaultTimeout = args.timeoutMs !== undefined ? Number(args.timeoutMs) : undefined;
        const defaultStrip = args.stripAnsi !== false;
        const stopOnError = args.stopOnError === true;
        const concurrency = stopOnError ? 1 : Math.min(6, Math.max(1, Number(args.concurrency) || 3));

        /** @type {Array<Record<string, unknown>>} */
        const results = new Array(commands.length);
        let succeeded = 0;
        let failed = 0;
        let stoppedEarly = false;
        const maxTotalChars = Math.min(200_000, Math.max(2000, Number(args.maxTotalChars) || 48_000));
        let usedChars = 0;

        const runOne = async (/** @type {number} */ idx) => {
          const item = /** @type {Record<string, unknown>} */ (commands[idx] || {});
          const command = String(item.command || '');
          try {
            const res = await ctx.pty.execOneShot(command, {
              cwd: typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd.trim() : defaultCwd,
              timeoutMs: item.timeoutMs !== undefined ? Number(item.timeoutMs) : defaultTimeout,
              strip: item.stripAnsi !== undefined ? item.stripAnsi !== false : defaultStrip,
              ...(item.elevated === true || args.elevated === true ? { elevated: true } : {}),
              signal: ctx.signal,
            });
            const ok = res.exitCode === 0 && !res.timedOut;
            if (ok) succeeded += 1;
            else failed += 1;
            let output = typeof res.output === 'string' ? res.output : '';
            let truncated = Boolean(res.truncated);
            const remaining = Math.max(0, maxTotalChars - usedChars);
            if (output.length > remaining) {
              output =
                remaining > 0 ? `${output.slice(0, remaining)}\n[batch output truncated]` : '[batch output truncated]';
              truncated = true;
            }
            usedChars += output.length;
            results[idx] = { index: idx, command, ok, ...res, output, truncated };
            return ok;
          } catch (err) {
            failed += 1;
            results[idx] = {
              index: idx,
              command,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            return false;
          }
        };

        if (stopOnError) {
          for (let i = 0; i < commands.length; i += 1) {
            if (ctx.signal?.aborted) {
              stoppedEarly = true;
              break;
            }
            const ok = await runOne(i);
            if (!ok && i < commands.length - 1) {
              stoppedEarly = true;
              break;
            }
          }
        } else {
          try {
            await runWithConcurrency(
              commands,
              concurrency,
              async (_item, idx) => {
                await runOne(idx);
              },
              { signal: ctx.signal }
            );
          } catch (err) {
            if (ctx.signal?.aborted) {
              stoppedEarly = true;
            } else {
              throw err;
            }
          }
        }

        return {
          results: results.filter(Boolean),
          succeeded,
          failed,
          stoppedEarly,
        };
      },
    },
  ];
}
