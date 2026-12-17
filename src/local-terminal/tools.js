// @ts-check
import { z } from 'zod';
import { zodToToolInputSchema } from '../shared/schemas.js';

const terminalListSchema = z.object({});
const terminalReadSchema = z.object({
  sessionId: z.string().min(1),
  offset: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(1).optional(),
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
  waitMs: z.number().min(0).max(60_000).optional(),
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
  timeoutMs: z.number().int().min(100).max(120_000).optional(),
  stripAnsi: z.boolean().optional(),
});

/**
 * Creates the MCP tool definitions for `LocalTerminalService`.
 *
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createTerminalTools() {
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
  ];
}
