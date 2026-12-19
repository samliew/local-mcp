// @ts-check
import crypto from 'node:crypto';
import { z } from 'zod';
import { runChecksBatch, runPresetProcess } from '../shared/preset-runner.js';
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
});
const terminalRunPresetSchema = z.object({
  presetId: z.string().min(1),
  cwd: z.string().optional(),
});
const terminalCreatePresetSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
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
      readOnlyAllowed: true,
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
        const { stdout, stderr } = await runPresetProcess(preset, {
          cwd,
          timeoutMs: 60_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: ctx.signal,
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
            planned.push({
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : preset.name,
              bin: preset.command,
              args: [...preset.args],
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
  ];
}
