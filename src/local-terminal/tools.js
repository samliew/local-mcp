// @ts-check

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
      inputSchema: { type: 'object', properties: {} },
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
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          offset: { type: 'number' },
          maxChars: { type: 'number' },
          stripAnsi: { type: 'boolean' },
        },
        required: ['sessionId'],
      },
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
      inputSchema: {
        type: 'object',
        properties: {
          shell: { type: 'string' },
          cwd: { type: 'string' },
          cols: { type: 'number' },
          rows: { type: 'number' },
        },
      },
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
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          input: { type: 'string' },
          waitMs: { type: 'number' },
          stripAnsi: { type: 'boolean' },
        },
        required: ['sessionId', 'input'],
      },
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
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          cols: { type: 'number' },
          rows: { type: 'number' },
        },
        required: ['sessionId', 'cols', 'rows'],
      },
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
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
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
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string' },
          timeoutMs: { type: 'number' },
          stripAnsi: { type: 'boolean' },
        },
        required: ['command'],
      },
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
