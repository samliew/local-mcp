// @ts-check
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  buildScrubbedEnv,
  killChildProcessTree,
  normalizePresetSteps,
  resolvePresetArgs,
  runChecksBatch,
  runPresetProcess,
  spawnWithTreeTimeout,
} from '../../shared/preset-runner.js';
import { processRegistry } from '../../shared/process-registry.js';

export { buildScrubbedEnv };

const MAX_ACTIVE_JOBS = 20;

/**
 * Inspects a mounted directory's manifest files (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`)
 * and returns suggested read-only/test/build command presets.
 *
 * @param {string} absPath
 * @returns {Promise<Array<{ name: string, command: string, args: string[] }>>}
 */
export async function suggestPresetsForMount(absPath) {
  /** @type {Array<{ name: string, command: string, args: string[] }>} */
  const suggestions = [];
  const pkgPath = path.join(absPath, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
      for (const s of scripts.slice(0, 6)) {
        suggestions.push({ name: `npm:${s}`, command: 'npm', args: ['run', s] });
      }
    } catch {
      // Ignore invalid package.json.
    }
  }
  if (existsSync(path.join(absPath, 'Cargo.toml'))) {
    suggestions.push({ name: 'cargo:test', command: 'cargo', args: ['test'] });
  }
  if (existsSync(path.join(absPath, 'pyproject.toml'))) {
    suggestions.push({ name: 'pytest', command: 'pytest', args: [] });
  }
  if (existsSync(path.join(absPath, 'Makefile'))) {
    suggestions.push({ name: 'make:test', command: 'make', args: ['test'] });
  }
  return suggestions;
}

/**
 * @typedef {Object} CommandPreset
 * @property {string} id
 * @property {string} name
 * @property {string} command - Executable name (e.g. 'npm', 'node', 'pytest').
 * @property {string[]} args - Fixed argument array (executed with `shell: false`).
 * @property {import('../../shared/preset-runner.js').PresetStep[]} [steps] - Optional multi-step sequence (`shell: false`).
 * @property {number} [timeoutMs] - Optional per-step timeout cap in milliseconds.
 * @property {string | null} [mount] - Optional mount restriction (null = any mount).
 */

/**
 * @typedef {Object} BackgroundJobRecord
 * @property {string} id
 * @property {string} mountName
 * @property {string} command
 * @property {'running' | 'exited' | 'stopped'} status
 * @property {number | null} exitCode
 * @property {string} output
 * @property {string} startedAt
 * @property {import('node:child_process').ChildProcess} _child
 */

/**
 * Builds allowlisted preset runner (`folder_run_preset`, `folder_run_checks`), preset creator (`folder_create_preset`),
 * and gated shell/background job tools (`execute_command`, `start_job`, `job_status`, `stop_job`, `list_jobs`).
 *
 * @param {{
 *   getPresets: () => CommandPreset[],
 *   addPreset?: (preset: CommandPreset) => Promise<void> | void,
 *   onJobComplete?: (job: Omit<BackgroundJobRecord, '_child'>) => void,
 * }} options
 * @returns {{ tools: import('./fs-tools.js').FolderToolDefinition[], stopAllJobs: () => Promise<void>, listJobsPublic: () => Array<Omit<BackgroundJobRecord, '_child'>> }}
 */
export function createPresetAndShellTools(options) {
  /** @type {Map<string, BackgroundJobRecord>} */
  const jobs = new Map();

  const listJobsPublic = () => Array.from(jobs.values()).map(({ _child: _unused, ...pub }) => pub);

  const stopAllJobs = async () => {
    /** @type {Promise<void>[]} */
    const kills = [];
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        kills.push(killChildProcessTree(job._child));
        job.status = 'stopped';
      }
    }
    await Promise.all(kills);
  };

  /** @type {import('./fs-tools.js').FolderToolDefinition[]} */
  const tools = [
    {
      name: 'folder_run_preset',
      category: 'preset',
      requiredScope: 'folder:write',
      description: 'Run an operator-allowlisted command preset inside a mounted folder (shell: false).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          preset_id: { type: 'string' },
          params: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional parameter values for {{name}} or {{name:default}} placeholders in preset args.',
          },
        },
        required: ['mount', 'preset_id'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Command presets are blocked in Read-Only mode.');
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const presetId = String(args.preset_id || '').trim();
        const preset = options.getPresets().find((p) => p.id === presetId || p.name === presetId);
        if (!preset) {
          throw new Error(`Unknown command preset "${presetId}".`);
        }
        if (preset.mount && preset.mount !== mount.name) {
          throw new Error(`Preset "${preset.name}" is restricted to mount "${preset.mount}".`);
        }
        const presetParams =
          args.params && typeof args.params === 'object' && !Array.isArray(args.params)
            ? /** @type {Record<string, unknown>} */ (args.params)
            : undefined;
        const { stdout, stderr, steps } = await runPresetProcess(preset, {
          cwd: absPath,
          timeoutMs: typeof preset.timeoutMs === 'number' && preset.timeoutMs >= 1_000 ? preset.timeoutMs : 60_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: ctx.signal,
          params: presetParams,
        });
        return { ok: true, preset: preset.name, mount: mount.name, stdout, stderr, ...(steps ? { steps } : {}) };
      },
    },
    {
      name: 'folder_create_preset',
      category: 'preset',
      requiredScope: 'folder:write',
      description:
        'Create and persist a command preset. Presets matching suggestPresetsForMount are allowed with folder:write; arbitrary commands require Shell toggle ON and folder:shell scope.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          name: { type: 'string' },
          command: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                command: { type: 'string' },
                args: { type: 'array', items: { type: 'string' } },
                label: { type: 'string' },
                continueOnError: { type: 'boolean' },
              },
              required: ['command'],
            },
          },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 120000 },
          from_suggested: { type: 'string', description: 'Exact name of a preset returned by suggestPresetsForMount.' },
          restrict_to_mount: {
            type: 'boolean',
            description: 'Restrict the preset to the specified mount (default: true).',
          },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Creating presets is blocked in Read-Only mode.');
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);

        const fromSuggested = typeof args.from_suggested === 'string' ? args.from_suggested.trim() : '';
        /** @type {string} */
        let name;
        /** @type {string} */
        let command;
        /** @type {string[]} */
        let cmdArgs;
        /** @type {import('../../shared/preset-runner.js').PresetStep[] | undefined} */
        let normalizedSteps;

        const scopes = /** @type {{ scopes?: string[] }} */ (ctx).scopes;
        if (!sec.shellEnabled) {
          throw new Error('Preset creation requires Shell execution enabled in Local Folder settings.');
        }
        if (!Array.isArray(scopes) || !scopes.includes('folder:shell')) {
          throw new Error('Insufficient scope: preset creation requires "folder:shell".');
        }
        if (fromSuggested) {
          const suggestedList = await suggestPresetsForMount(absPath);
          const match = suggestedList.find((s) => s.name.toLowerCase() === fromSuggested.toLowerCase());
          if (!match) {
            throw new Error(`Suggested preset "${fromSuggested}" not found for mount "${mount.name}".`);
          }
          name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : match.name;
          command = match.command;
          cmdArgs = [...match.args];
        } else {
          name = String(args.name || '').trim();
          if (!name) throw new Error('Preset name is required.');
          const parsedSteps = normalizePresetSteps({
            command: typeof args.command === 'string' ? args.command : '',
            args: Array.isArray(args.args) ? args.args.map((a) => String(a)) : [],
            steps: Array.isArray(args.steps)
              ? /** @type {import('../../shared/preset-runner.js').PresetStep[]} */ (args.steps)
              : undefined,
          });
          if (parsedSteps.length === 0) throw new Error('Preset command is required.');
          command = parsedSteps[0].command;
          cmdArgs = [...parsedSteps[0].args];
          if (parsedSteps.length > 1) normalizedSteps = parsedSteps;
        }

        const existing = options.getPresets();
        if (existing.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
          throw new Error(`A preset named "${name}" already exists.`);
        }

        const restrictToMount = args.restrict_to_mount !== false;
        const timeoutMs =
          typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
            ? Math.max(1_000, Math.min(120_000, Math.round(args.timeout_ms)))
            : undefined;
        /** @type {CommandPreset} */
        const preset = {
          id: `preset_${crypto.randomBytes(4).toString('hex')}`,
          name,
          command,
          args: cmdArgs,
          ...(normalizedSteps ? { steps: normalizedSteps } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          mount: restrictToMount ? mount.name : null,
        };
        if (options.addPreset) {
          await options.addPreset(preset);
        }
        return { ok: true, preset, suggested: Boolean(fromSuggested) };
      },
    },
    {
      name: 'folder_run_checks',
      category: 'preset',
      requiredScope: 'folder:write',
      description:
        'Run 1-12 preset_id entries and/or raw commands concurrently (default concurrency: 4). Raw commands require Shell toggle ON and folder:shell scope.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          checks: {
            type: 'array',
            maxItems: 12,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                preset_id: { type: 'string' },
                params: {
                  type: 'object',
                  additionalProperties: { type: 'string' },
                  description:
                    'Optional parameter values for {{name}} or {{name:default}} placeholders in preset args.',
                },
                mount: { type: 'string' },
                command: { type: 'string' },
                args: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          concurrency: { type: 'number', description: 'Max concurrent checks (1-8, default: 4).' },
          timeout_ms: { type: 'number', description: 'Per-check timeout in ms (1000-120000, default: 60000).' },
          output_mode: { type: 'string', enum: ['compact', 'full'] },
        },
        required: ['checks'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('folder_run_checks is blocked in Read-Only mode.');
        const checks = Array.isArray(args.checks) ? args.checks : [];
        if (checks.length === 0) throw new Error('checks must be a non-empty array.');
        if (checks.length > 12) throw new Error('folder_run_checks supports at most 12 checks per call.');

        const defaultMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : '';
        const concurrency = Math.min(8, Math.max(1, Number(args.concurrency) || 4));
        const timeoutMs = Math.min(120_000, Math.max(1_000, Number(args.timeout_ms) || 60_000));
        const outputMode = args.output_mode === 'full' ? 'full' : 'compact';
        const scopes = /** @type {{ scopes?: string[] }} */ (ctx).scopes;
        const presets = options.getPresets();

        // Validate all checks upfront before spawning any process
        /** @type {Array<{ name: string, bin: string, args: string[], cwd: string }>} */
        const planned = [];
        for (const raw of checks) {
          const item = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const mountName = typeof item.mount === 'string' && item.mount.trim() ? item.mount.trim() : defaultMount;
          const { mount, absPath } = await ctx.mounts.resolvePath({ mount: mountName, path: '' });
          if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);

          if (typeof item.preset_id === 'string' && item.preset_id.trim()) {
            const presetId = item.preset_id.trim();
            const preset = presets.find((p) => p.id === presetId || p.name === presetId);
            if (!preset) throw new Error(`Unknown command preset "${presetId}".`);
            if (preset.mount && preset.mount !== mount.name) {
              throw new Error(`Preset "${preset.name}" is restricted to mount "${preset.mount}".`);
            }
            const rawItemParams =
              item.params && typeof item.params === 'object' && !Array.isArray(item.params)
                ? /** @type {Record<string, unknown>} */ (item.params)
                : {};
            const resolvedArgs = resolvePresetArgs(preset.args, rawItemParams, /** @type {any} */ (preset).params);
            planned.push({
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : preset.name,
              bin: preset.command,
              args: resolvedArgs,
              cwd: absPath,
            });
          } else {
            if (!sec.shellEnabled) {
              throw new Error(
                'Raw commands in folder_run_checks require Shell execution enabled in Local Folder settings.'
              );
            }
            if (!Array.isArray(scopes) || !scopes.includes('folder:shell')) {
              throw new Error('Insufficient scope: raw commands in folder_run_checks require "folder:shell".');
            }
            const command = String(item.command || '').trim();
            if (!command) throw new Error('Each check requires either preset_id or command.');
            const cmdArgs = Array.isArray(item.args) ? item.args.map((a) => String(a)) : [];
            planned.push({
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : command,
              bin: command,
              args: cmdArgs,
              cwd: absPath,
            });
          }
        }

        return runChecksBatch(planned, { concurrency, timeoutMs, outputMode, signal: ctx.signal });
      },
    },
    {
      name: 'execute_command',
      category: 'shell',
      requiredScope: 'folder:shell',
      description:
        'Execute a shell command inside a mounted folder (OFF by default; requires Shell toggle ON and Read-Only OFF).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          command: { type: 'string' },
          timeout_ms: { type: 'number' },
        },
        required: ['mount', 'command'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Shell commands are blocked in Read-Only mode.');
        if (!sec.shellEnabled) throw new Error('Shell execution is disabled in Local Folder security settings.');
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const command = String(args.command || '').trim();
        if (!command) throw new Error('command is required.');
        const timeout = Math.min(120_000, Math.max(1_000, Number(args.timeout_ms) || 30_000));
        const shellBin = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
        const shellArgs = process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-c', command];
        const { stdout, stderr } = await spawnWithTreeTimeout(shellBin, shellArgs, {
          cwd: absPath,
          env: buildScrubbedEnv(),
          timeoutMs: timeout,
          maxBuffer: 2 * 1024 * 1024,
          signal: ctx.signal,
        });
        return { ok: true, mount: mount.name, stdout, stderr };
      },
    },
    {
      name: 'start_job',
      category: 'shell',
      requiredScope: 'folder:shell',
      description: 'Start a background job in a mounted folder (requires Shell toggle ON).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          command: { type: 'string' },
        },
        required: ['mount', 'command'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly || !sec.shellEnabled) {
          throw new Error('Background jobs require Shell enabled and Read-Only OFF.');
        }
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const command = String(args.command || '').trim();
        if (!command) throw new Error('command is required.');
        const runningCount = Array.from(jobs.values()).filter((j) => j.status === 'running').length;
        if (runningCount >= MAX_ACTIVE_JOBS) {
          throw new Error(`Maximum concurrent background jobs (${MAX_ACTIVE_JOBS}) reached.`);
        }
        const id = `job_${crypto.randomBytes(5).toString('hex')}`;
        const shellBin = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
        const shellArgs = process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-c', command];
        const child = spawn(shellBin, shellArgs, {
          cwd: absPath,
          env: buildScrubbedEnv(),
          shell: false,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        processRegistry.registerChild(child, { name: shellBin, label: 'folder-job' });
        /** @type {BackgroundJobRecord} */
        const rec = {
          id,
          mountName: mount.name,
          command,
          status: 'running',
          exitCode: null,
          output: '',
          startedAt: new Date().toISOString(),
          _child: child,
        };
        const outDecoder = new StringDecoder('utf8');
        const errDecoder = new StringDecoder('utf8');
        const append = (/** @type {string} */ str) => {
          if (!str) return;
          rec.output = (rec.output + str).slice(-32 * 1024);
        };
        child.stdout?.on('data', (c) => append(Buffer.isBuffer(c) ? outDecoder.write(c) : String(c)));
        child.stderr?.on('data', (c) => append(Buffer.isBuffer(c) ? errDecoder.write(c) : String(c)));
        child.stdout?.on('close', () => append(outDecoder.end()));
        child.stderr?.on('close', () => append(errDecoder.end()));
        let notifiedComplete = false;
        const notifyComplete = () => {
          if (notifiedComplete) return;
          notifiedComplete = true;
          const { _child: _unused, ...pub } = rec;
          try {
            options.onJobComplete?.(pub);
          } catch {
            // Never crash on job completion listener errors.
          }
        };
        child.once('error', (err) => {
          append(`\n[spawn error] ${err.message}\n`);
          if (rec.status === 'running') {
            rec.status = 'exited';
            notifyComplete();
          }
        });
        child.once('close', (code) => {
          rec.exitCode = code;
          if (rec.status === 'running') {
            rec.status = 'exited';
            notifyComplete();
          }
        });
        jobs.set(id, rec);
        if (jobs.size > 100) {
          for (const [oldId, oldJob] of jobs.entries()) {
            if (oldJob.status !== 'running') {
              jobs.delete(oldId);
              if (jobs.size <= 100) break;
            }
          }
        }
        return { ok: true, jobId: id, mount: mount.name };
      },
    },
    {
      name: 'job_status',
      category: 'shell',
      requiredScope: 'folder:shell',
      readOnlyAllowed: true,
      description: 'Inspect status and recent output of a background job.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { job_id: { type: 'string' } },
        required: ['job_id'],
      },
      handler: async (args) => {
        const job = jobs.get(String(args.job_id || ''));
        if (!job) throw new Error(`Job "${String(args.job_id)}" not found.`);
        const { _child: _unused, ...pub } = job;
        return pub;
      },
    },
    {
      name: 'stop_job',
      category: 'shell',
      requiredScope: 'folder:shell',
      description: 'Stop a running background job.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { job_id: { type: 'string' } },
        required: ['job_id'],
      },
      handler: async (args) => {
        const job = jobs.get(String(args.job_id || ''));
        if (!job) throw new Error(`Job "${String(args.job_id)}" not found.`);
        if (job.status === 'running') {
          job.status = 'stopped';
          await killChildProcessTree(job._child);
        }
        return { ok: true, jobId: job.id, status: job.status };
      },
    },
    {
      name: 'list_jobs',
      category: 'shell',
      requiredScope: 'folder:shell',
      readOnlyAllowed: true,
      description: 'List all background jobs started in this session.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ jobs: listJobsPublic() }),
    },
  ];

  return { tools, stopAllJobs, listJobsPublic };
}
