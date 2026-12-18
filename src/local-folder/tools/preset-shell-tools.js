// @ts-check
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const MAX_ACTIVE_JOBS = 20;

/**
 * Returns a scrubbed copy of `process.env` stripping API keys, secrets, tokens, passwords, and cloud/MCP vars
 * before spawning child presets or shell jobs.
 *
 * @returns {NodeJS.ProcessEnv}
 */
export function buildScrubbedEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      /(_API_KEY|_SECRET|_TOKEN|_PASSWORD|_CREDENTIALS|^PGPASSWORD$|^MYSQL_PWD$|^DATABASE_URL$|^GOOGLE_APPLICATION_CREDENTIALS$|^LBM_|^LOCAL_MCP_|^AWS_|^AZURE_|^CLOUDFLARE_|^SSH_AUTH_SOCK$)/i.test(
        k
      )
    ) {
      continue;
    }
    env[k] = v;
  }
  return env;
}

/**
 * Executes a child process with full process-tree termination on timeout and capped output buffers.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, maxBuffer: number, signal?: AbortSignal }} opts
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function spawnWithTreeTimeout(bin, args, opts) {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('Command aborted by caller.'));
      return;
    }
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let settled = false;
    /** @param {Error | null} err */
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };
    const onAbort = () => {
      killProcessTree(child);
      finish(new Error('Command aborted by caller.'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(new Error(`Command timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);
    timer.unref?.();

    const appendChunk = (/** @type {'stdout' | 'stderr'} */ stream, /** @type {string} */ s) => {
      if (!s) return;
      totalBytes += Buffer.byteLength(s, 'utf8');
      if (totalBytes > opts.maxBuffer) {
        killProcessTree(child);
        finish(new Error(`Command output exceeded ${opts.maxBuffer} byte limit`));
        return;
      }
      if (stream === 'stdout') stdout += s;
      else stderr += s;
    };

    child.stdout?.on('data', (chunk) => {
      appendChunk('stdout', Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      appendChunk('stderr', Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk));
    });
    child.stdout?.on('close', () => appendChunk('stdout', stdoutDecoder.end()));
    child.stderr?.on('close', () => appendChunk('stderr', stderrDecoder.end()));
    child.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    child.on('close', (code) => {
      if (code === 0) finish(null);
      else
        finish(new Error(`Command exited with code ${code ?? 'unknown'}${stderr ? `: ${stderr.slice(0, 500)}` : ''}`));
    });
  });
}

/**
 * Kills a spawned process tree cleanly on both Windows (`taskkill /T /F`) and POSIX.
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function killProcessTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      const pid = child.pid;
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      const forceTimer = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }, 1500);
      forceTimer.unref?.();
    }
  } catch {
    // Ignore already exited processes.
  }
}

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
 * Builds allowlisted preset runner (`run_preset`, `run_checks`), preset creator (`create_preset`),
 * and gated shell/background job tools (`execute_command`, `start_job`, `job_status`, `stop_job`, `list_jobs`).
 *
 * @param {{ getPresets: () => CommandPreset[], addPreset?: (preset: CommandPreset) => Promise<void> | void }} options
 * @returns {{ tools: import('./fs-tools.js').FolderToolDefinition[], stopAllJobs: () => void, listJobsPublic: () => Array<Omit<BackgroundJobRecord, '_child'>> }}
 */
export function createPresetAndShellTools(options) {
  /** @type {Map<string, BackgroundJobRecord>} */
  const jobs = new Map();

  const listJobsPublic = () => Array.from(jobs.values()).map(({ _child: _unused, ...pub }) => pub);

  const stopAllJobs = () => {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        killProcessTree(job._child);
        job.status = 'stopped';
      }
    }
  };

  /** @type {import('./fs-tools.js').FolderToolDefinition[]} */
  const tools = [
    {
      name: 'run_preset',
      category: 'preset',
      requiredScope: 'folder:write',
      description: 'Run an operator-allowlisted command preset inside a mounted folder (shell: false).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          presetId: { type: 'string' },
        },
        required: ['mount', 'presetId'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Command presets are blocked in Read-Only mode.');
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const presetId = String(args.presetId || '').trim();
        const preset = options.getPresets().find((p) => p.id === presetId || p.name === presetId);
        if (!preset) {
          throw new Error(`Unknown command preset "${presetId}".`);
        }
        if (preset.mount && preset.mount !== mount.name) {
          throw new Error(`Preset "${preset.name}" is restricted to mount "${preset.mount}".`);
        }
        const env = buildScrubbedEnv();
        const winShimExt =
          process.platform === 'win32'
            ? /\.(cmd|bat)$/i.test(preset.command)
              ? ''
              : preset.command === 'npm' || preset.command === 'npx'
                ? '.cmd'
                : !path.isAbsolute(preset.command) && !/\.exe$/i.test(preset.command)
                  ? (() => {
                      const pathEnv = Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1] || '';
                      for (const dir of pathEnv.split(path.delimiter)) {
                        if (!dir) continue;
                        if (existsSync(path.join(dir, `${preset.command}.cmd`))) return '.cmd';
                        if (existsSync(path.join(dir, `${preset.command}.bat`))) return '.bat';
                      }
                      return null;
                    })()
                  : null
            : null;
        const isWinCmdShim = winShimExt !== null;
        let execBin = preset.command;
        let execArgs = preset.args;
        if (isWinCmdShim) {
          // Prefer invoking npm-cli.js / npx-cli.js directly via Node to bypass cmd.exe completely.
          const nodeDir = path.dirname(process.execPath);
          const npmCli =
            preset.command === 'npm'
              ? path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
              : preset.command === 'npx'
                ? path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js')
                : null;
          if (npmCli && existsSync(npmCli)) {
            execBin = process.execPath;
            execArgs = [npmCli, ...preset.args];
          } else {
            for (const a of [preset.command, ...preset.args]) {
              if (/[\r\n\0"&|<>^%!\s()]/.test(a)) {
                throw new Error('Preset arguments contain disallowed Windows cmd.exe metacharacters.');
              }
            }
            execBin = process.env.ComSpec || 'cmd.exe';
            execArgs = ['/d', '/s', '/c', `${preset.command}${winShimExt}`, ...preset.args];
          }
        }
        const { stdout, stderr } = await spawnWithTreeTimeout(execBin, execArgs, {
          cwd: absPath,
          env,
          timeoutMs: 60_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: ctx.signal,
        });
        return { ok: true, preset: preset.name, mount: mount.name, stdout, stderr };
      },
    },
    {
      name: 'create_preset',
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
          fromSuggested: { type: 'string', description: 'Exact name of a preset returned by suggestPresetsForMount.' },
          restrictToMount: {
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

        const fromSuggested = typeof args.fromSuggested === 'string' ? args.fromSuggested.trim() : '';
        /** @type {string} */
        let name;
        /** @type {string} */
        let command;
        /** @type {string[]} */
        let cmdArgs;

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
          const scopes = /** @type {{ scopes?: string[] }} */ (ctx).scopes;
          if (!sec.shellEnabled) {
            throw new Error('Arbitrary preset creation requires Shell execution enabled in Local Folder settings.');
          }
          if (Array.isArray(scopes) && !scopes.includes('folder:shell')) {
            throw new Error('Insufficient scope: arbitrary preset creation requires "folder:shell".');
          }
          name = String(args.name || '').trim();
          command = String(args.command || '').trim();
          cmdArgs = Array.isArray(args.args) ? args.args.map((a) => String(a)) : [];
          if (!name) throw new Error('Preset name is required.');
          if (!command) throw new Error('Preset command is required.');
        }

        const existing = options.getPresets();
        if (existing.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
          throw new Error(`A preset named "${name}" already exists.`);
        }

        const restrictToMount = args.restrictToMount !== false;
        /** @type {CommandPreset} */
        const preset = {
          id: `preset_${crypto.randomBytes(4).toString('hex')}`,
          name,
          command,
          args: cmdArgs,
          mount: restrictToMount ? mount.name : null,
        };
        if (options.addPreset) {
          await options.addPreset(preset);
        }
        return { ok: true, preset, suggested: Boolean(fromSuggested) };
      },
    },
    {
      name: 'run_checks',
      category: 'preset',
      requiredScope: 'folder:write',
      description:
        'Run 1-12 presetId entries and/or raw commands concurrently (default concurrency: 4). Raw commands require Shell toggle ON and folder:shell scope.',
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
                presetId: { type: 'string' },
                mount: { type: 'string' },
                command: { type: 'string' },
                args: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          concurrency: { type: 'number', description: 'Max concurrent checks (1-8, default: 4).' },
          timeoutMs: { type: 'number', description: 'Per-check timeout in ms (1000-120000, default: 60000).' },
          outputMode: { type: 'string', enum: ['compact', 'full'] },
        },
        required: ['checks'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('run_checks is blocked in Read-Only mode.');
        const checks = Array.isArray(args.checks) ? args.checks : [];
        if (checks.length === 0) throw new Error('checks must be a non-empty array.');
        if (checks.length > 12) throw new Error('run_checks supports at most 12 checks per call.');

        const defaultMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : '';
        const concurrency = Math.min(8, Math.max(1, Number(args.concurrency) || 4));
        const timeoutMs = Math.min(120_000, Math.max(1_000, Number(args.timeoutMs) || 60_000));
        const outputMode = args.outputMode === 'full' ? 'full' : 'compact';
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

          if (typeof item.presetId === 'string' && item.presetId.trim()) {
            const presetId = item.presetId.trim();
            const preset = presets.find((p) => p.id === presetId || p.name === presetId);
            if (!preset) throw new Error(`Unknown command preset "${presetId}".`);
            if (preset.mount && preset.mount !== mount.name) {
              throw new Error(`Preset "${preset.name}" is restricted to mount "${preset.mount}".`);
            }
            planned.push({
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : preset.name,
              bin: preset.command,
              args: [...preset.args],
              cwd: absPath,
            });
          } else {
            if (!sec.shellEnabled) {
              throw new Error('Raw commands in run_checks require Shell execution enabled in Local Folder settings.');
            }
            if (Array.isArray(scopes) && !scopes.includes('folder:shell')) {
              throw new Error('Insufficient scope: raw commands in run_checks require "folder:shell".');
            }
            const command = String(item.command || '').trim();
            if (!command) throw new Error('Each check requires either presetId or command.');
            const cmdArgs = Array.isArray(item.args) ? item.args.map((a) => String(a)) : [];
            planned.push({
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : command,
              bin: command,
              args: cmdArgs,
              cwd: absPath,
            });
          }
        }

        const env = buildScrubbedEnv();
        /** @type {Array<{ name: string, ok: boolean, exitCode: number, durationMs: number, summary: string, stdout?: string, stderr?: string }>} */
        const results = new Array(planned.length);
        let nextIdx = 0;
        const workers = Math.min(concurrency, planned.length);
        await Promise.all(
          Array.from({ length: workers }, async () => {
            while (nextIdx < planned.length) {
              const idx = nextIdx++;
              const job = planned[idx];
              const started = Date.now();
              try {
                const { stdout, stderr } = await spawnWithTreeTimeout(job.bin, job.args, {
                  cwd: job.cwd,
                  env,
                  timeoutMs,
                  maxBuffer: 2 * 1024 * 1024,
                  signal: ctx.signal,
                });
                const durationMs = Date.now() - started;
                const summary = (stdout || stderr || 'ok').trim().split(/\r?\n/).slice(-1)[0].slice(0, 200);
                results[idx] = {
                  name: job.name,
                  ok: true,
                  exitCode: 0,
                  durationMs,
                  summary,
                  ...(outputMode === 'full' ? { stdout, stderr } : {}),
                };
              } catch (err) {
                const durationMs = Date.now() - started;
                const msg = err instanceof Error ? err.message : String(err);
                const codeMatch = /exited with code (\d+)/.exec(msg);
                const exitCode = codeMatch ? Number(codeMatch[1]) : 1;
                results[idx] = {
                  name: job.name,
                  ok: false,
                  exitCode,
                  durationMs,
                  summary: msg.slice(0, 200),
                  ...(outputMode === 'full' ? { stderr: msg } : {}),
                };
              }
            }
          })
        );

        const passed = results.filter((r) => r.ok).length;
        const failed = results.length - passed;
        return { ok: failed === 0, passed, failed, results };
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
          timeoutMs: { type: 'number' },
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
        const timeout = Math.min(120_000, Math.max(1_000, Number(args.timeoutMs) || 30_000));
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
        child.once('error', (err) => {
          append(`\n[spawn error] ${err.message}\n`);
          if (rec.status === 'running') rec.status = 'exited';
        });
        child.once('close', (code) => {
          rec.exitCode = code;
          if (rec.status === 'running') rec.status = 'exited';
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
      description: 'Inspect status and recent output of a background job.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { jobId: { type: 'string' } },
        required: ['jobId'],
      },
      handler: async (args) => {
        const job = jobs.get(String(args.jobId || ''));
        if (!job) throw new Error(`Job "${String(args.jobId)}" not found.`);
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
        properties: { jobId: { type: 'string' } },
        required: ['jobId'],
      },
      handler: async (args) => {
        const job = jobs.get(String(args.jobId || ''));
        if (!job) throw new Error(`Job "${String(args.jobId)}" not found.`);
        if (job.status === 'running') {
          killProcessTree(job._child);
          job.status = 'stopped';
        }
        return { ok: true, jobId: job.id, status: job.status };
      },
    },
    {
      name: 'list_jobs',
      category: 'shell',
      requiredScope: 'folder:shell',
      description: 'List all background jobs started in this session.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ jobs: listJobsPublic() }),
    },
  ];

  return { tools, stopAllJobs, listJobsPublic };
}
