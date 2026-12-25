// @ts-check
import { execFile } from 'node:child_process';
import { processRegistry } from '../../shared/process-registry.js';
import { buildMinimalSubprocessEnv } from '../../shared/subprocess-env.js';
import { checkSecretGuard } from '../secret-guard.js';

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
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [
        '--no-pager',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotepath=false',
        '-c',
        'core.attributesfile=/dev/null',
        '-c',
        'diff.textconv=',
        ...args,
      ],
      {
        cwd,
        shell: false,
        windowsHide: true,
        env: buildMinimalSubprocessEnv({ GIT_TERMINAL_PROMPT: '0' }),
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout ?? ''));
      }
    );
    processRegistry.registerChild(child, { name: 'git', label: 'folder-git' });
  });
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
          const braceMatch = /^(.*?)\{([^{}]*?) => ([^{}]*?)\}(.*)$/.exec(filePart);
          const renameParts = braceMatch
            ? [
                `${braceMatch[1]}${braceMatch[2]}${braceMatch[4]}`.replace(/\/+/g, '/'),
                `${braceMatch[1]}${braceMatch[3]}${braceMatch[4]}`.replace(/\/+/g, '/'),
              ]
            : filePart.split(' => ').map((p) => p.trim());
          return renameParts.every((p) => !checkSecretGuard(unquoteGitPath(p)).blocked);
        })
        .join('\n');
    })
    .join('');
}

/**
 * Validates a git ref/range and checks any embedded `:path` blob specifiers against Secret Guard.
 *
 * @param {string} ref
 * @param {string} mountName
 * @param {import('./fs-tools.js').FolderToolContext} ctx
 * @param {boolean} sgEnabled
 * @param {string} toolName
 */
async function validateGitRef(ref, mountName, ctx, sgEnabled, toolName) {
  if (ref.startsWith('-') || /^:\d+:/.test(ref) || !SAFE_GIT_REF_RE.test(ref)) {
    throw new Error(`Invalid git ref "${ref}".`);
  }
  const parts = ref.split(/\.{2,3}/);
  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) continue;
    const blobPath = part.slice(colonIdx + 1);
    if (blobPath.includes(':')) {
      throw new Error(`Invalid git ref "${ref}".`);
    }
    const resolved = await ctx.mounts.resolvePath({ mount: mountName, path: blobPath });
    if (checkSecretGuard(resolved.relPath, { enabled: sgEnabled }).blocked) {
      throw new Error(`Secret Guard blocked ${toolName} on sensitive path.`);
    }
  }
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
        const raw = await runGit(absPath, ['status', '--short', '--branch', '--', '.'], ctx.signal);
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
        const gitArgs = ['diff', '--no-ext-diff', '--no-textconv', '--relative'];
        if (args.staged) gitArgs.push('--staged');
        if (typeof args.ref === 'string' && args.ref.trim()) {
          const ref = args.ref.trim();
          await validateGitRef(ref, mount.name, ctx, sgEnabled, 'git_diff');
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
          if (checkSecretGuard(resolved.relPath, { enabled: sgEnabled }).blocked) {
            throw new Error('Secret Guard blocked git_diff on sensitive path.');
          }
          gitArgs.push('--', resolved.relPath);
        }
        const rawOutput = await runGit(absPath, gitArgs, ctx.signal);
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
        const output = await runGit(absPath, ['log', `-n`, String(limit), '--oneline'], ctx.signal);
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
        if (ref.includes(':')) {
          throw new Error('git_show only accepts commit references; blob specifiers (":") are blocked.');
        }
        await validateGitRef(ref, mount.name, ctx, sgEnabled, 'git_show');
        const resolvedCommit = (
          await runGit(absPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], ctx.signal)
        ).trim();
        if (!/^[0-9a-f]{40,64}$/i.test(resolvedCommit)) {
          throw new Error(`git_show ref "${ref}" did not resolve to a valid commit object.`);
        }
        const rawOutput = await runGit(
          absPath,
          ['show', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--relative', resolvedCommit, '--', '.'],
          ctx.signal
        );
        if (!rawOutput.startsWith('commit ')) {
          throw new Error(`git_show refused non-commit output for ref "${ref}".`);
        }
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
        const output = await runGit(absPath, ['branch', '-a'], ctx.signal);
        return { mount: mount.name, output };
      },
    },
    {
      name: 'git_inspect',
      category: 'git',
      requiredScope: 'folder:read',
      description: 'Return combined git status, diff (stat or scoped patch), log, and optional branches in one call.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          ref: { type: 'string', description: 'Optional git ref or range to diff against.' },
          statOnly: { type: 'boolean', description: 'Return diff --stat summary only (default: true).' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Optional paths to scope the diff.' },
          logLimit: { type: 'number', description: 'Number of recent commits to include (1-50, default: 5).' },
          includeBranches: { type: 'boolean', description: 'Include git branch -a output (default: true).' },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const statOnly = args.statOnly !== false;
        const includeBranches = args.includeBranches !== false;
        const logLimit = Math.min(50, Math.max(1, Number(args.logLimit) || 5));

        const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--relative'];
        if (statOnly) diffArgs.push('--stat');
        if (typeof args.ref === 'string' && args.ref.trim()) {
          const ref = args.ref.trim();
          await validateGitRef(ref, mount.name, ctx, sgEnabled, 'git_inspect');
          diffArgs.push(ref);
        }
        if (Array.isArray(args.paths) && args.paths.length > 0) {
          /** @type {string[]} */
          const safePaths = [];
          for (const raw of args.paths) {
            const rawPath = String(raw || '').trim();
            if (!rawPath) continue;
            if (rawPath.startsWith(':(')) {
              throw new Error('Git pathspec magic syntax is not allowed.');
            }
            const resolved = await ctx.mounts.resolvePath({ mount: mount.name, path: rawPath });
            if (resolved.relPath.startsWith(':')) {
              throw new Error('Git pathspec magic syntax is not allowed.');
            }
            if (checkSecretGuard(resolved.relPath, { enabled: sgEnabled }).blocked) {
              throw new Error('Secret Guard blocked git_inspect on sensitive path.');
            }
            safePaths.push(resolved.relPath);
          }
          if (safePaths.length > 0) diffArgs.push('--', ...safePaths);
        }

        const [rawStatus, rawDiff, logOut, branchesOut] = await Promise.all([
          runGit(absPath, ['status', '--short', '--branch', '--', '.'], ctx.signal),
          runGit(absPath, diffArgs, ctx.signal),
          runGit(absPath, ['log', '-n', String(logLimit), '--oneline'], ctx.signal),
          includeBranches ? runGit(absPath, ['branch', '-a'], ctx.signal) : Promise.resolve(undefined),
        ]);

        const status = sgEnabled
          ? rawStatus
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
          : rawStatus;

        const diff = filterDiffBySecretGuard(rawDiff, sgEnabled).slice(0, 64 * 1024);

        return {
          mount: mount.name,
          status,
          diff,
          log: logOut,
          ...(includeBranches ? { branches: branchesOut } : {}),
        };
      },
    },
  ];
}
