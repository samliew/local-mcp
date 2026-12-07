// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Executes a read-only `git` command in a mounted folder using `shell: false`.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string>}
 */
async function runGit(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    shell: false,
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Builds read-only Git tools (`git_status`, `git_diff`, `git_log`, `git_show`, `git_branches`).
 *
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createGitTools() {
  return [
    {
      name: 'git_status',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'Show git working tree status for a mounted folder.',
      inputSchema: {
        type: 'object',
        properties: { mount: { type: 'string' } },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const output = await runGit(absPath, ['status', '--short', '--branch']);
        return { mount: mount.name, output };
      },
    },
    {
      name: 'git_diff',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'Show unstaged or staged git diff for a mounted folder.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          staged: { type: 'boolean' },
          path: { type: 'string' },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const gitArgs = ['diff'];
        if (args.staged) gitArgs.push('--staged');
        if (typeof args.path === 'string' && args.path.trim()) {
          gitArgs.push('--', args.path.trim());
        }
        const output = await runGit(absPath, gitArgs);
        return { mount: mount.name, output: output.slice(0, 64 * 1024) };
      },
    },
    {
      name: 'git_log',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'Show recent git commits in a mounted folder.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const limit = Math.min(50, Math.max(1, Number(args.limit) || 15));
        const output = await runGit(absPath, ['log', `-n`, String(limit), '--oneline']);
        return { mount: mount.name, output };
      },
    },
    {
      name: 'git_show',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'Show a specific git commit summary and diff.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          ref: { type: 'string' },
        },
        required: ['mount', 'ref'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const ref = String(args.ref || 'HEAD').trim();
        if (ref.startsWith('-')) throw new Error('Invalid git ref.');
        const output = await runGit(absPath, ['show', '--stat', ref]);
        return { mount: mount.name, output: output.slice(0, 64 * 1024) };
      },
    },
    {
      name: 'git_branches',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'List git branches in a mounted folder.',
      inputSchema: {
        type: 'object',
        properties: { mount: { type: 'string' } },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const output = await runGit(absPath, ['branch', '-a']);
        return { mount: mount.name, output };
      },
    },
  ];
}
