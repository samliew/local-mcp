// @ts-check
import crypto from 'node:crypto';
import { stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { fuzzySearchItems } from '../shared/fuzzy-search.js';
import { runWithConcurrency } from '../shared/mcp-service-base.js';
import { validateMountPathSafety } from '../shared/path-safety.js';
import {
  normalizePresetSteps,
  parsePresetStepPlaceholders,
  resolvePresetArgs,
  runChecksBatch,
  runPresetProcess,
} from '../shared/preset-runner.js';
import { zodToToolInputSchema } from '../shared/schemas.js';

const REGEX_SEARCH_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const { pattern, lines, maxMatches, lineCap } = workerData;
const re = new RegExp(pattern, 'i');
const indices = [];
for (let i = 0; i < lines.length; i++) {
  const line = lines[i].length > lineCap ? lines[i].slice(0, lineCap) : lines[i];
  if (re.test(line)) {
    indices.push(i);
    if (indices.length >= maxMatches) break;
  }
}
parentPort.postMessage(indices);
`;

/**
 * Runs a regex search over scrollback lines inside a short-lived Worker thread with a hard timeout
 * so pathological backtracking patterns cannot freeze the main event loop.
 *
 * @param {string} pattern
 * @param {string[]} lines
 * @param {number} maxMatches
 * @param {{ timeoutMs?: number, lineCap?: number }} [opts]
 * @returns {Promise<number[]>}
 */
function runRegexSearchInWorker(pattern, lines, maxMatches, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 1_000;
  const lineCap = opts.lineCap ?? 4_096;
  // Validate syntax up front for clear error messages.
  new RegExp(pattern, 'i');
  return new Promise((resolve, reject) => {
    const worker = new Worker(REGEX_SEARCH_WORKER_CODE, {
      eval: true,
      workerData: { pattern, lines, maxMatches, lineCap },
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(new Error(`Regex search timed out after ${timeoutMs}ms (pattern may be catastrophically backtracking).`));
    }, timeoutMs);
    worker.once('message', (indices) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(Array.isArray(indices) ? indices : []);
    });
    worker.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      reject(err);
    });
    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Regex search worker exited with code ${code}.`));
      } else {
        resolve([]);
      }
    });
  });
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting a multi-byte character.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Validates a caller-supplied working directory using NUL-byte, shared path-safety, and directory checks.
 *
 * @param {string} cwd
 * @returns {Promise<string>}
 */
async function validatePresetCwd(cwd) {
  if (!cwd || cwd.includes('\0')) {
    throw new Error('Invalid working directory.');
  }
  const safety = validateMountPathSafety(cwd);
  if (!safety.safe) {
    throw new Error(`Working directory rejected: ${safety.reason}`);
  }
  const st = await stat(safety.resolvedPath);
  if (!st.isDirectory()) {
    throw new Error(`Working directory "${safety.resolvedPath}" is not a directory.`);
  }
  return safety.resolvedPath;
}

/**
 * @typedef {Object} TerminalPreset
 * @property {string} id
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 * @property {import('../shared/preset-runner.js').PresetStep[]} [steps]
 * @property {string} [cwd]
 * @property {number} [timeoutMs]
 * @property {boolean} [autoApprove]
 */

const terminalListSchema = z.object({});
const terminalReadSchema = z.object({
  session_id: z.string().min(1),
  offset: z.number().int().min(0).optional(),
  max_chars: z.number().int().min(256).max(64_000).optional(),
  strip_ansi: z.boolean().optional(),
});
const terminalCreateSchema = z.object({
  shell: z.string().optional(),
  cwd: z.string().optional(),
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(4).max(200).optional(),
  elevated: z.boolean().optional(),
});
const terminalWriteSchema = z.object({
  session_id: z.string().min(1),
  input: z.string(),
  wait_ms: z.number().min(0).max(10_000).optional(),
  strip_ansi: z.boolean().optional(),
});
const terminalResizeSchema = z.object({
  session_id: z.string().min(1),
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(4).max(200),
});
const terminalKillSchema = z.object({
  session_id: z.string().min(1),
});
const ALLOWED_TERMINAL_SIGNALS = /** @type {const} */ ([
  'SIGINT',
  'EOF',
  'SIGTERM',
  'SIGKILL',
  'SIGHUP',
  'SIGTSTP',
  'SIGCONT',
]);
const terminalSignalSchema = z.object({
  session_id: z.string().min(1),
  signal: z.enum(ALLOWED_TERMINAL_SIGNALS),
});
const terminalExecSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeout_ms: z.number().int().min(500).max(120_000).optional(),
  strip_ansi: z.boolean().optional(),
  elevated: z.boolean().optional(),
});
const terminalRunPresetSchema = z.object({
  preset_id: z.string().min(1),
  cwd: z.string().optional(),
  params: z.record(z.string(), z.string()).optional(),
});
const terminalCreatePresetSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  steps: z
    .array(
      z.object({
        command: z.string().min(1),
        args: z.array(z.string()).optional(),
        label: z.string().optional(),
        continueOnError: z.boolean().optional(),
      })
    )
    .min(1)
    .max(20)
    .optional(),
  cwd: z.string().optional(),
  timeout_ms: z.number().int().min(1_000).max(120_000).optional(),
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
  strip_ansi: z.boolean().optional(),
  max_total_chars: z.number().int().min(1_024).max(128_000).optional(),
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
  timeout_ms: z.number().int().min(500).max(120_000).optional(),
  concurrency: z.number().int().min(1).max(6).optional(),
  stop_on_error: z.boolean().optional(),
  strip_ansi: z.boolean().optional(),
  elevated: z.boolean().optional(),
  max_total_chars: z.number().int().min(2_000).max(200_000).optional(),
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
        params: z.record(z.string(), z.string()).optional(),
      })
    )
    .min(1)
    .max(12),
  concurrency: z.number().int().min(1).max(8).optional(),
  timeout_ms: z.number().int().min(1_000).max(120_000).optional(),
  output_mode: z.enum(['compact', 'full']).optional(),
});

/**
 * Creates the MCP tool definitions for `LocalTerminalService`.
 *
 * @param {{ getPresets?: () => TerminalPreset[], addPreset?: (preset: TerminalPreset) => Promise<void> | void, deletePreset?: (id: string) => Promise<boolean> | boolean }} [options]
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
        return ctx.pty.readSession(String(args.session_id || ''), {
          offset: args.offset !== undefined ? Number(args.offset) : undefined,
          maxChars: args.max_chars !== undefined ? Number(args.max_chars) : undefined,
          strip: args.strip_ansi !== false,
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
        return ctx.pty.writeSession(String(args.session_id || ''), String(args.input ?? ''), {
          waitMs: args.wait_ms !== undefined ? Number(args.wait_ms) : undefined,
          strip: args.strip_ansi !== false,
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
        const applied = ctx.pty.resizeSession(String(args.session_id || ''), cols, rows);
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
        const killed = await ctx.pty.killSession(String(args.session_id || ''));
        return { ok: true, killed };
      },
    },
    {
      name: 'terminal_signal',
      category: 'write',
      requiredScope: 'terminal:write',
      readOnlyAllowed: false,
      description:
        'Send a signal (SIGINT, EOF, SIGTERM, SIGKILL, SIGHUP, SIGTSTP, or SIGCONT) to an active terminal session.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: terminalSignalSchema,
      inputSchema: zodToToolInputSchema(terminalSignalSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          signal: { type: 'string' },
          signaled: { type: 'boolean' },
        },
        required: ['ok', 'sessionId', 'signal', 'signaled'],
      },
      handler: async (args, ctx) => {
        if (ctx?.getSecurity?.().readOnly) {
          throw new Error('Read-Only Mode is active. terminal_signal is blocked.');
        }
        await ctx.requireApproval('terminal_signal', args);
        if (ctx?.getSecurity?.().readOnly) {
          throw new Error('Read-Only Mode is active. terminal_signal is blocked.');
        }
        const sessionId = String(args.session_id || '');
        const signal = /** @type {'SIGINT' | 'EOF' | 'SIGTERM' | 'SIGKILL' | 'SIGHUP' | 'SIGTSTP' | 'SIGCONT'} */ (
          args.signal
        );
        const res = await ctx.pty.signalSession(sessionId, signal);
        return {
          ok: true,
          sessionId,
          signal,
          signaled: Boolean(res?.signaled ?? res),
        };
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
          timeoutMs: args.timeout_ms !== undefined ? Number(args.timeout_ms) : undefined,
          strip: args.strip_ansi !== false,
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
          steps: { type: 'array' },
        },
        required: ['ok', 'preset', 'cwd', 'stdout', 'stderr'],
      },
      handler: async (args, ctx) => {
        const presetId = String(args.preset_id || '').trim();
        const preset = getPresets().find((p) => p.id === presetId || p.name === presetId);
        if (!preset) {
          throw new Error(`Unknown command preset "${presetId}".`);
        }
        const cwdRaw =
          typeof args.cwd === 'string' && args.cwd.trim()
            ? args.cwd.trim()
            : typeof preset.cwd === 'string' && preset.cwd.trim()
              ? preset.cwd.trim()
              : process.cwd();
        let cwd = await validatePresetCwd(cwdRaw);
        if (ctx?.getSecurity?.().readOnly) {
          throw new Error('Read-Only Mode is active. terminal_run_preset is blocked.');
        }
        if (!preset.autoApprove) {
          await ctx.requireApproval('terminal_run_preset', { ...args, cwd, preset: preset.name });
          if (ctx?.getSecurity?.().readOnly) {
            throw new Error('Read-Only Mode is active. terminal_run_preset aborted after approval.');
          }
          cwd = await validatePresetCwd(cwdRaw);
        }
        const presetParams =
          args.params && typeof args.params === 'object' && !Array.isArray(args.params)
            ? /** @type {Record<string, unknown>} */ (args.params)
            : undefined;
        const { stdout, stderr, steps } = await runPresetProcess(preset, {
          cwd,
          timeoutMs: typeof preset.timeoutMs === 'number' && preset.timeoutMs >= 1_000 ? preset.timeoutMs : 60_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: ctx.signal,
          params: presetParams,
        });
        return { ok: true, preset: preset.name, cwd, stdout, stderr, ...(steps ? { steps } : {}) };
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
        if (!name) throw new Error('Preset name is required.');
        const normalizedSteps = normalizePresetSteps({
          command: typeof args.command === 'string' ? args.command : '',
          args: Array.isArray(args.args) ? args.args.map((a) => String(a)) : [],
          steps: Array.isArray(args.steps)
            ? /** @type {import('../shared/preset-runner.js').PresetStep[]} */ (args.steps)
            : undefined,
        });
        if (normalizedSteps.length === 0) throw new Error('Preset command is required.');
        if (getPresets().some((p) => p.name.toLowerCase() === name.toLowerCase())) {
          throw new Error(`A preset named "${name}" already exists.`);
        }
        const presetCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
        const timeoutMs =
          typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
            ? Math.max(1_000, Math.min(120_000, Math.round(args.timeout_ms)))
            : undefined;
        /** @type {TerminalPreset} */
        const preset = {
          id: `preset_${crypto.randomBytes(4).toString('hex')}`,
          name,
          command: normalizedSteps[0].command,
          args: [...normalizedSteps[0].args],
          ...(normalizedSteps.length > 1 ? { steps: normalizedSteps } : {}),
          ...(presetCwd ? { cwd: presetCwd } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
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
        if (ctx?.getSecurity?.().readOnly) {
          throw new Error('Read-Only Mode is active. terminal_run_checks is blocked.');
        }
        const checks = Array.isArray(args.checks) ? args.checks : [];
        if (checks.length === 0) throw new Error('checks must be a non-empty array.');
        if (checks.length > 12) throw new Error('terminal_run_checks supports at most 12 checks per call.');
        const defaultCwdRaw = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
        const defaultCwd = await validatePresetCwd(defaultCwdRaw);
        const concurrency = Math.min(8, Math.max(1, Number(args.concurrency) || 4));
        const timeoutMs = Math.min(120_000, Math.max(1_000, Number(args.timeout_ms) || 60_000));
        const outputMode = args.output_mode === 'full' ? 'full' : 'compact';
        const presets = getPresets();

        /** @type {Array<{ name: string, bin: string, args: string[], cwd: string }>} */
        const planned = [];
        let needsApproval = false;
        for (const raw of checks) {
          const item = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const cwd =
            typeof item.cwd === 'string' && item.cwd.trim() ? await validatePresetCwd(item.cwd.trim()) : defaultCwd;
          if (typeof item.presetId === 'string' && item.presetId.trim()) {
            const presetId = item.presetId.trim();
            const preset = presets.find((p) => p.id === presetId || p.name === presetId);
            if (!preset) throw new Error(`Unknown command preset "${presetId}".`);
            if (!preset.autoApprove) needsApproval = true;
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
            needsApproval = true;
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

        if (needsApproval) {
          if (ctx?.getSecurity?.().readOnly) {
            throw new Error('Read-Only Mode is active. terminal_run_checks is blocked.');
          }
          await ctx.requireApproval('terminal_run_checks', args);
          if (ctx?.getSecurity?.().readOnly) {
            throw new Error('Read-Only Mode is active. terminal_run_checks aborted after approval.');
          }
          const revalidatedDefaultCwd = await validatePresetCwd(defaultCwdRaw);
          for (let i = 0; i < checks.length; i += 1) {
            const item = /** @type {Record<string, unknown>} */ (
              checks[i] && typeof checks[i] === 'object' ? checks[i] : {}
            );
            planned[i].cwd =
              typeof item.cwd === 'string' && item.cwd.trim()
                ? await validatePresetCwd(item.cwd.trim())
                : revalidatedDefaultCwd;
          }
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
        const maxTotalChars = Math.min(128_000, Math.max(1_024, Number(args.max_total_chars) || 64_000));
        const defaultStrip = args.strip_ansi !== false;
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
        const defaultTimeout = args.timeout_ms !== undefined ? Number(args.timeout_ms) : undefined;
        const defaultStrip = args.strip_ansi !== false;
        const stopOnError = args.stop_on_error === true;
        const concurrency = stopOnError ? 1 : Math.min(6, Math.max(1, Number(args.concurrency) || 3));

        /** @type {Array<Record<string, unknown>>} */
        const results = new Array(commands.length);
        let succeeded = 0;
        let failed = 0;
        let stoppedEarly = false;
        const maxTotalChars = Math.min(200_000, Math.max(2000, Number(args.max_total_chars) || 48_000));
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
    {
      name: 'terminal_list_presets',
      category: 'read',
      requiredScope: 'terminal:read',
      readOnlyAllowed: true,
      description: 'List configured terminal command presets and their parameter definitions.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({}).strict(),
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        properties: { count: { type: 'number' }, presets: { type: 'array' } },
        required: ['count', 'presets'],
      },
      handler: async () => {
        const list = (options.getPresets?.() ?? []).map((p) => {
          const params = parsePresetStepPlaceholders(p);
          return {
            id: p.id,
            name: p.name,
            command: p.command,
            args: p.args,
            stepCount: Array.isArray(p.steps) && p.steps.length > 0 ? p.steps.length : 1,
            ...(Array.isArray(p.steps) && p.steps.length > 1 ? { steps: p.steps } : {}),
            ...(p.cwd ? { cwd: p.cwd } : {}),
            ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
            params,
          };
        });
        return { count: list.length, presets: list };
      },
    },
    {
      name: 'terminal_delete_preset',
      category: 'write',
      requiredScope: 'terminal:write',
      description: 'Delete a configured terminal command preset by ID.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ preset_id: z.string().min(1) }).strict(),
      inputSchema: {
        type: 'object',
        properties: { preset_id: { type: 'string', description: 'ID of the preset to delete.' } },
        required: ['preset_id'],
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, presetId: { type: 'string' }, deleted: { type: 'boolean' } },
        required: ['ok', 'presetId', 'deleted'],
      },
      handler: async (args, ctx) => {
        const presetId = String(args.preset_id || '').trim();
        if (!presetId) throw new Error('presetId is required.');
        if (typeof ctx?.requireApproval === 'function') {
          await ctx.requireApproval('terminal_delete_preset', { presetId });
        } else {
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'terminal_delete_preset',
            summary: `Delete preset "${presetId}"`,
          });
        }
        const deleted = options.deletePreset ? Boolean(await options.deletePreset(presetId)) : false;
        return { ok: true, presetId, deleted };
      },
    },
    {
      name: 'terminal_search_scrollback',
      category: 'read',
      requiredScope: 'terminal:read',
      readOnlyAllowed: true,
      description: 'Search a terminal session scrollback buffer with match caps and credential redaction.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          session_id: z.string().min(1),
          query: z.string().min(1).max(256),
          is_regex: z.boolean().optional(),
          mode: z.enum(['substring', 'regex', 'fuzzy']).optional(),
          max_matches: z.number().int().min(1).max(200).optional(),
          context_lines: z.number().int().min(0).max(5).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          query: { type: 'string' },
          is_regex: { type: 'boolean' },
          mode: {
            type: 'string',
            enum: ['substring', 'regex', 'fuzzy'],
            description: 'Search mode: substring (default), regex, or fuzzy (linear-time typo-tolerant via uFuzzy).',
          },
          max_matches: { type: 'number', description: 'Max matching lines to return (1-200, default: 50).' },
          context_lines: { type: 'number', description: 'Context lines around each match (0-5, default: 0).' },
        },
        required: ['session_id', 'query'],
      },
      outputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' }, matchCount: { type: 'number' }, matches: { type: 'array' } },
        required: ['sessionId', 'matchCount', 'matches'],
      },
      handler: async (args, ctx) => {
        const sessionId = String(args.session_id || '').trim();
        const query = String(args.query || '');
        if (!sessionId || !query) throw new Error('session_id and query are required.');
        if (query.length > 256) throw new Error('Search query exceeds 256 characters.');
        const explicitMode =
          args.mode === 'fuzzy' || args.mode === 'regex' || args.mode === 'substring' ? args.mode : undefined;
        const mode = explicitMode ?? (args.is_regex ? 'regex' : 'substring');
        const isRegex = mode === 'regex';
        const maxMatches = Math.min(200, Math.max(1, Math.floor(Number(args.max_matches) || 50)));
        const contextLines = Math.min(5, Math.max(0, Math.floor(Number(args.context_lines) || 0)));
        const readRes = ctx.pty.readSession(sessionId, {
          offset: 0,
          maxChars: 256_000,
          strip: true,
          allowLargeRead: true,
        });
        const lines = String(readRes.output ?? '').split(/\r?\n/);
        /** @type {Array<{ lineNumber: number, text: string, before?: string[], after?: string[] }>} */
        const matches = [];
        /** @type {number[]} */
        let hitIndices;
        if (mode === 'regex') {
          hitIndices = await runRegexSearchInWorker(query, lines, maxMatches);
        } else if (mode === 'fuzzy') {
          const indexed = lines.map((text, idx) => ({ idx, text }));
          const fuzzyHits = fuzzySearchItems(query, indexed, (item) => item.text, { limit: maxMatches });
          hitIndices = fuzzyHits.map((h) => h.item.idx);
        } else {
          hitIndices = [];
          const needle = query.toLowerCase();
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(needle)) {
              hitIndices.push(i);
              if (hitIndices.length >= maxMatches) break;
            }
          }
        }
        for (const i of hitIndices) {
          const line = lines[i];
          const redacted = redactInlineCredentials(line);
          /** @type {{ lineNumber: number, text: string, before?: string[], after?: string[] }} */
          const item = { lineNumber: i + 1, text: redacted };
          if (contextLines > 0) {
            item.before = lines.slice(Math.max(0, i - contextLines), i).map((l) => redactInlineCredentials(l));
            item.after = lines.slice(i + 1, i + 1 + contextLines).map((l) => redactInlineCredentials(l));
          }
          matches.push(item);
        }
        return {
          sessionId,
          query,
          mode,
          isRegex,
          matchCount: matches.length,
          truncated: matches.length >= maxMatches,
          matches,
        };
      },
    },
    {
      name: 'terminal_export_transcript',
      category: 'read',
      requiredScope: 'terminal:read',
      readOnlyAllowed: true,
      description: 'Export a terminal session scrollback transcript as redacted plain text or asciicast v2 JSONL.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          session_id: z.string().min(1),
          format: z.enum(['text', 'asciicast']).optional(),
          max_bytes: z.number().int().min(1024).max(262144).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          format: { type: 'string', enum: ['text', 'asciicast'], description: 'Export format (default: text).' },
          max_bytes: { type: 'number', description: 'Max transcript bytes (default: 131072, max: 262144).' },
        },
        required: ['session_id'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          format: { type: 'string' },
          bytes: { type: 'number' },
          transcript: { type: 'string' },
        },
        required: ['sessionId', 'format', 'bytes', 'transcript'],
      },
      handler: async (args, ctx) => {
        const sessionId = String(args.session_id || '').trim();
        if (!sessionId) throw new Error('session_id is required.');
        const format = args.format === 'asciicast' ? 'asciicast' : 'text';
        const maxBytes = Math.min(262_144, Math.max(1024, Math.floor(Number(args.max_bytes) || 131_072)));
        const readRes = ctx.pty.readSession(sessionId, {
          offset: 0,
          maxChars: maxBytes,
          strip: format === 'text',
          allowLargeRead: true,
        });
        const clean = truncateUtf8(redactInlineCredentials(String(readRes.output ?? '')), maxBytes);
        if (format === 'asciicast') {
          const info = ctx.pty.listSessions().find((/** @type {{ id: string }} */ s) => s.id === sessionId);
          const header = JSON.stringify({
            version: 2,
            width: info?.cols ?? 120,
            height: info?.rows ?? 30,
            timestamp: Math.floor(Date.now() / 1000),
            title: `local-terminal:${sessionId}`,
          });
          const event = JSON.stringify([0.0, 'o', clean]);
          const transcript = `${header}\n${event}\n`;
          return { sessionId, format, bytes: Buffer.byteLength(transcript, 'utf8'), transcript };
        }
        return { sessionId, format, bytes: Buffer.byteLength(clean, 'utf8'), transcript: clean };
      },
    },
  ];
}
