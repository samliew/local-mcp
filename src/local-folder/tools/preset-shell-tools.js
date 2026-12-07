// @ts-check
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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
 * Builds allowlisted preset runner (`run_preset`) and gated shell/background job tools
 * (`execute_command`, `start_job`, `job_status`, `stop_job`, `list_jobs`).
 *
 * @param {{ getPresets: () => CommandPreset[] }} options
 * @returns {{ tools: import('./fs-tools.js').FolderToolDefinition[], stopAllJobs: () => void, listJobsPublic: () => Array<Omit<BackgroundJobRecord, '_child'>> }}
 */
export function createPresetAndShellTools(options) {
  /** @type {Map<string, BackgroundJobRecord>} */
  const jobs = new Map();

  const listJobsPublic = () => Array.from(jobs.values()).map(({ _child: _unused, ...pub }) => pub);

  const stopAllJobs = () => {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        try {
          job._child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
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
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          presetId: { type: 'string' },
        },
        required: ['mount', 'presetId'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const presetId = String(args.presetId || '').trim();
        const preset = options.getPresets().find((p) => p.id === presetId || p.name === presetId);
        if (!preset) {
          throw new Error(`Unknown command preset "${presetId}".`);
        }
        if (preset.mount && preset.mount !== mount.name) {
          throw new Error(`Preset "${preset.name}" is restricted to mount "${preset.mount}".`);
        }
        const cmd =
          process.platform === 'win32' && (preset.command === 'npm' || preset.command === 'npx')
            ? `${preset.command}.cmd`
            : preset.command;
        const { stdout, stderr } = await execFileAsync(cmd, preset.args, {
          cwd: absPath,
          shell: false,
          windowsHide: true,
          timeout: 60_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return { ok: true, preset: preset.name, mount: mount.name, stdout, stderr };
      },
    },
    {
      name: 'execute_command',
      category: 'shell',
      requiredScope: 'folder:shell',
      description:
        'Execute a shell command inside a mounted folder (OFF by default; requires Shell toggle ON and Read-Only OFF).',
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
        const command = String(args.command || '').trim();
        if (!command) throw new Error('command is required.');
        const timeout = Math.min(120_000, Math.max(1_000, Number(args.timeoutMs) || 30_000));
        const shellBin = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
        const shellArgs = process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-c', command];
        const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
          cwd: absPath,
          shell: false,
          windowsHide: true,
          timeout,
          maxBuffer: 2 * 1024 * 1024,
        });
        return { ok: true, mount: mount.name, stdout, stderr };
      },
    },
    {
      name: 'start_job',
      category: 'shell',
      requiredScope: 'folder:shell',
      description: 'Start a background job in a mounted folder (requires Shell toggle ON).',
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
        const command = String(args.command || '').trim();
        if (!command) throw new Error('command is required.');
        const id = `job_${crypto.randomBytes(5).toString('hex')}`;
        const shellBin = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
        const shellArgs = process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-c', command];
        const child = spawn(shellBin, shellArgs, {
          cwd: absPath,
          shell: false,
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
        const append = (/** @type {Buffer | string} */ chunk) => {
          rec.output = (rec.output + String(chunk)).slice(-32 * 1024);
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);
        child.once('exit', (code) => {
          rec.exitCode = code;
          if (rec.status === 'running') rec.status = 'exited';
        });
        jobs.set(id, rec);
        return { ok: true, jobId: id, mount: mount.name };
      },
    },
    {
      name: 'job_status',
      category: 'shell',
      requiredScope: 'folder:shell',
      description: 'Inspect status and recent output of a background job.',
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
      inputSchema: {
        type: 'object',
        properties: { jobId: { type: 'string' } },
        required: ['jobId'],
      },
      handler: async (args) => {
        const job = jobs.get(String(args.jobId || ''));
        if (!job) throw new Error(`Job "${String(args.jobId)}" not found.`);
        try {
          job._child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
        job.status = 'stopped';
        return { ok: true, jobId: job.id, status: job.status };
      },
    },
    {
      name: 'list_jobs',
      category: 'shell',
      requiredScope: 'folder:shell',
      description: 'List all background jobs started in this session.',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ jobs: listJobsPublic() }),
    },
  ];

  return { tools, stopAllJobs, listJobsPublic };
}
