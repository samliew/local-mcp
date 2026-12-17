// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkSecretGuard } from '../secret-guard.js';

const execFileAsync = promisify(execFile);
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^@-]+(?::[^\s]+)?$/;

/**
 * Executes a read-only `git` command in a mounted folder using `shell: false`.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function runGit(cwd, args, signal) {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args],
    {
      cwd,
      shell: false,
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    }
  );
  return stdout;
}

/**
 * Strips optional surrounding double quotes and unescapes Git C-quoted characters.
 *
 * @param {string} raw
 * @returns {string}
 */
function unquoteGitPath(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

/**
 * Filters `diff --git a/... b/...` blocks to exclude files blocked by Secret Guard.
 *
 * @param {string} diffText
 * @param {boolean} secretGuardEnabled
 * @returns {string}
 */
function filterDiffBySecretGuard(diffText, secretGuardEnabled) {
  if (!secretGuardEnabled) return diffText;
  const blocks = diffText.split(/(?=^diff --git )/m);
  return blocks
    .filter((block) => {
      if (!block.startsWith('diff --git ')) return true;
      const firstLine = block.split(/\r?\n/, 1)[0] || '';
      const quoted = /^diff --git "(?:a\/)?(.+?)" "(?:b\/)?(.+?)"$/.exec(firstLine);
      if (quoted) {
        const p1 = unquoteGitPath(`"${quoted[1]}"`);
        const p2 = unquoteGitPath(`"${quoted[2]}"`);
        return !checkSecretGuard(p1).blocked && !checkSecretGuard(p2).blocked;
      }
      const unquoted = /^diff --git a\/(.+?) b\/(.+?)$/.exec(firstLine);
      if (unquoted) {
        return !checkSecretGuard(unquoted[1]).blocked && !checkSecretGuard(unquoted[2]).blocked;
      }
      // Fail closed if diff header cannot be parsed cleanly.
      return false;
    })
    .map((block) => {
      if (block.startsWith('diff --git ')) return block;
      return block
        .split(/\r?\n/)
        .filter((line) => {
          const statMatch = /^\s*(.+?)\s+\|\s+(?:\d+|Bin)\b/.exec(line);
          if (!statMatch) return true;
          const filePart = statMatch[1].trim();
          const renameParts = filePart.split(' => ').map((p) => p.trim());
          return renameParts.every((p) => !checkSecretGuard(unquoteGitPath(p)).blocked);
        })
        .join('\n');
    })
    .join('');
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { mount: { type: 'string' } },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const raw = await runGit(absPath, ['status', '--short', '--branch', '--', '.']);
        const output = sgEnabled
          ? raw
              .split(/\r?\n/)
              .filter((line) => {
                if (!line || line.startsWith('##')) return true;
                const parts = line.slice(3).trim().split(' -> ');
                return parts.every((p) => {
                  const clean = unquoteGitPath(p);
                  return !clean.startsWith('../') && !clean.startsWith('..\\') && !checkSecretGuard(clean).blocked;
                });
              })
              .join('\n')
          : raw;
        return { mount: mount.name, output };
      },
    },
    {
      name: 'git_diff',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'Show unstaged or staged git diff for a mounted folder.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          staged: { type: 'boolean' },
          ref: { type: 'string', description: 'Optional git ref or range to diff against.' },
          path: { type: 'string' },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const gitArgs = ['diff', '--no-ext-diff', '--relative'];
        if (args.staged) gitArgs.push('--staged');
        if (typeof args.ref === 'string' && args.ref.trim()) {
          const ref = args.ref.trim();
          if (ref.startsWith('-') || /^:\d+:/.test(ref) || !SAFE_GIT_REF_RE.test(ref)) {
            throw new Error(`Invalid git ref "${ref}".`);
          }
          const colonIdx = ref.lastIndexOf(':');
          if (colonIdx !== -1) {
            const blobPath = ref.slice(colonIdx + 1);
            const resolved = await ctx.mounts.resolvePath({ mount: mount.name, path: blobPath });
            if (sgEnabled && checkSecretGuard(resolved.relPath).blocked) {
              throw new Error('Secret Guard blocked git_diff on sensitive path.');
            }
          }
          gitArgs.push(ref);
        }
        if (typeof args.path === 'string' && args.path.trim()) {
          const rawPath = args.path.trim();
          if (rawPath.startsWith(':(')) {
            throw new Error('Git pathspec magic syntax is not allowed.');
          }
          const resolved = await ctx.mounts.resolvePath({ mount: mount.name, path: rawPath });
          if (resolved.relPath.startsWith(':')) {
            throw new Error('Git pathspec magic syntax is not allowed.');
          }
          if (sgEnabled && checkSecretGuard(resolved.relPath).blocked) {
            throw new Error('Secret Guard blocked git_diff on sensitive path.');
          }
          gitArgs.push('--', resolved.relPath);
        }
        const rawOutput = await runGit(absPath, gitArgs);
        const output = filterDiffBySecretGuard(rawOutput, sgEnabled);
        return { mount: mount.name, output: output.slice(0, 64 * 1024) };
      },
    },
    {
      name: 'git_log',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'Show recent git commits in a mounted folder.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          ref: { type: 'string' },
        },
        required: ['mount', 'ref'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const ref = String(args.ref || 'HEAD').trim();
        if (ref.startsWith('-') || /^:\d+:/.test(ref) || !SAFE_GIT_REF_RE.test(ref)) {
          throw new Error('Invalid git ref.');
        }
        const colonIdx = ref.lastIndexOf(':');
        if (colonIdx !== -1) {
          const blobPath = ref.slice(colonIdx + 1);
          const resolved = await ctx.mounts.resolvePath({ mount: mount.name, path: blobPath });
          if (sgEnabled && checkSecretGuard(resolved.relPath).blocked) {
            throw new Error('Secret Guard blocked git_show on sensitive path.');
          }
        }
        const rawOutput = await runGit(
          absPath,
          ['show', '--no-ext-diff', '--stat', '--patch', '--relative', ref, '--', '.'],
          ctx.signal
        );
        const output = filterDiffBySecretGuard(rawOutput, sgEnabled);
        return { mount: mount.name, output: output.slice(0, 64 * 1024) };
      },
    },
    {
      name: 'git_branches',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'List git branches in a mounted folder.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
