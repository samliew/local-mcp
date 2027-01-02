// @ts-check
import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { requireApprovalAndRevalidate } from '../../shared/approval-guard.js';
import { processRegistry } from '../../shared/process-registry.js';
import { buildMinimalSubprocessEnv } from '../../shared/subprocess-env.js';
import { checkSecretGuard } from '../secret-guard.js';

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^@-]+(?::[^\s]+)?$/;
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const MAX_GIT_SNAPSHOT_BYTES = 512 * 1024;

/**
 * Safely reads a UTF-8 snapshot of a regular file inside `repoRoot` without following symlinks.
 *
 * @param {string} repoRoot
 * @param {string} rel
 * @returns {Promise<{ targetAbs: string, existed: boolean, content: string | null } | null>}
 */
async function readGitSnapshotIfSafe(repoRoot, rel) {
  const targetAbs = path.resolve(repoRoot, rel);
  const relCheck = path.relative(repoRoot, targetAbs);
  if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
    return null;
  }
  let fh;
  try {
    fh = await open(targetAbs, fsConstants.O_RDONLY | O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_GIT_SNAPSHOT_BYTES) {
      return { targetAbs, existed: true, content: null };
    }
    const buf = await fh.readFile();
    if (buf.length > MAX_GIT_SNAPSHOT_BYTES || buf.includes(0)) {
      return { targetAbs, existed: true, content: null };
    }
    return { targetAbs, existed: true, content: buf.toString('utf8') };
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === 'ENOENT') {
      return { targetAbs, existed: false, content: null };
    }
    if (code === 'ELOOP') {
      return { targetAbs, existed: true, content: null };
    }
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * Throws if a mounted folder is configured as read-only.
 *
 * @param {{ name: string, readOnly?: boolean }} mount
 * @param {string} toolName
 */
function assertMountWritable(mount, toolName) {
  if (mount.readOnly) {
    throw new Error(`Mount "${mount.name}" is read-only. ${toolName} is blocked.`);
  }
}

/**
 * Strips an optional leading `a/` or `b/` Git diff prefix from an already-unquoted path.
 *
 * @param {string} relPath
 * @returns {string}
 */
function stripGitDiffPrefix(relPath) {
  if (relPath.startsWith('a/') || relPath.startsWith('b/')) {
    return relPath.slice(2);
  }
  return relPath;
}

/**
 * Validates a patch header target path for traversal, drive letters, backslashes, and Secret Guard.
 *
 * @param {string} rawTarget
 * @param {boolean} sgEnabled
 * @param {boolean} [shellEnabled=false]
 * @param {boolean} [stripPrefix=false]
 */
function validatePatchTargetPath(rawTarget, sgEnabled, shellEnabled = false, stripPrefix = false) {
  const noTimestamp = rawTarget.split('\t', 1)[0] ?? '';
  const decoded = unquoteGitPath(noTimestamp);
  if (!decoded || decoded === '/dev/null') return;
  const target = stripPrefix ? stripGitDiffPrefix(decoded) : decoded;
  if (!target || target === '/dev/null') return;
  if (
    target.includes('\\') ||
    /^[A-Za-z]:/.test(target) ||
    target.startsWith('/') ||
    target === '..' ||
    target.startsWith('../') ||
    target.includes('/../') ||
    target.endsWith('/..')
  ) {
    throw new Error(`Patch target "${target}" escapes repository root.`);
  }
  const guard = checkSecretGuard(target, { isWrite: true, shellEnabled, enabled: sgEnabled });
  if (guard.blocked) {
    throw new Error(guard.reason || 'Secret Guard blocked git_diff_apply on sensitive path.');
  }
}

/**
 * Validates unified diff headers for symlink modes, renames/copies, traversal, and Secret Guard paths.
 *
 * @param {string} patch
 * @param {boolean} sgEnabled
 * @param {boolean} [shellEnabled=false]
 */
function validatePatchSafety(patch, sgEnabled, shellEnabled = false) {
  for (const line of patch.split(/\r?\n/)) {
    if (
      /^(?:new file mode|old mode|new mode|deleted file mode)\s+120000\b/.test(line) ||
      /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+120000\b/.test(line)
    ) {
      throw new Error('Patch containing symlink mode 120000 is blocked.');
    }
    const headerMatch = /^(?:\+\+\+|---)\s+(.+)$/.exec(line);
    if (headerMatch) {
      validatePatchTargetPath(headerMatch[1], sgEnabled, shellEnabled, true);
      continue;
    }
    const renameCopyMatch = /^(?:rename from|rename to|copy from|copy to)\s+(.+)$/.exec(line);
    if (renameCopyMatch) {
      validatePatchTargetPath(renameCopyMatch[1], sgEnabled, shellEnabled, false);
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const quoted = /^diff --git "((?:\\.|[^"\\])+)" "((?:\\.|[^"\\])+)"$/.exec(line);
      if (quoted) {
        validatePatchTargetPath(`"${quoted[1]}"`, sgEnabled, shellEnabled, true);
        validatePatchTargetPath(`"${quoted[2]}"`, sgEnabled, shellEnabled, true);
      } else {
        const unquoted = /^diff --git a\/(.+?) b\/(.+?)$/.exec(line);
        if (unquoted) {
          validatePatchTargetPath(unquoted[1], sgEnabled, shellEnabled, false);
          validatePatchTargetPath(unquoted[2], sgEnabled, shellEnabled, false);
        } else {
          // Handle mixed quoted/unquoted or malformed diff --git headers fail-closed.
          throw new Error(`Malformed diff --git header blocked: "${line.slice(0, 120)}"`);
        }
      }
    }
  }
}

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
 * Strips optional surrounding double quotes and fully decodes Git C-style quoting
 * (octal byte escapes `\000`-`\377`, `\a \b \f \n \r \t \v \\ \"`).
 * Fails closed by throwing on unknown escapes or NUL/control characters.
 *
 * @param {string} raw
 * @returns {string}
 */
function unquoteGitPath(raw) {
  const trimmed = raw.trim();
  let decoded = trimmed;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    /** @type {number[]} */
    const bytes = [];
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '\\') {
        const next = inner[i + 1];
        if (next === undefined) {
          throw new Error('Malformed Git C-quoted path: trailing backslash.');
        }
        if (next >= '0' && next <= '3') {
          const oct = inner.slice(i + 1, i + 4);
          if (!/^[0-3][0-7]{2}$/.test(oct)) {
            throw new Error(`Malformed Git octal escape "\\${oct}".`);
          }
          bytes.push(parseInt(oct, 8));
          i += 3;
        } else {
          /** @type {Record<string, number>} */
          const simpleEscapes = {
            a: 0x07,
            b: 0x08,
            f: 0x0c,
            n: 0x0a,
            r: 0x0d,
            t: 0x09,
            v: 0x0b,
            '\\': 0x5c,
            '"': 0x22,
          };
          if (simpleEscapes[next] === undefined) {
            throw new Error(`Unsupported Git escape sequence "\\${next}".`);
          }
          bytes.push(simpleEscapes[next]);
          i += 1;
        }
      } else {
        const code = inner.charCodeAt(i);
        if (code < 0x80) {
          bytes.push(code);
        } else {
          const charBuf = Buffer.from(ch, 'utf8');
          for (const b of charBuf) bytes.push(b);
        }
      }
    }
    decoded = Buffer.from(bytes).toString('utf8');
  }
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error('Git path contains disallowed control character.');
    }
  }
  return decoded;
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
      const quoted = /^diff --git "((?:\\.|[^"\\])+)" "((?:\\.|[^"\\])+)"$/.exec(firstLine);
      if (quoted) {
        try {
          const p1 = stripGitDiffPrefix(unquoteGitPath(`"${quoted[1]}"`));
          const p2 = stripGitDiffPrefix(unquoteGitPath(`"${quoted[2]}"`));
          return !checkSecretGuard(p1).blocked && !checkSecretGuard(p2).blocked;
        } catch {
          return false;
        }
      }
      const unquoted = /^diff --git a\/(.+?) b\/(.+?)$/.exec(firstLine);
      if (unquoted) {
        try {
          const p1 = unquoteGitPath(unquoted[1]);
          const p2 = unquoteGitPath(unquoted[2]);
          return !checkSecretGuard(p1).blocked && !checkSecretGuard(p2).blocked;
        } catch {
          return false;
        }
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
          return renameParts.every((p) => {
            try {
              return !checkSecretGuard(unquoteGitPath(p)).blocked;
            } catch {
              return false;
            }
          });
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

const MAX_PATCH_BYTES = 256 * 1024;
const SAFE_BRANCH_NAME_RE = /^[A-Za-z0-9._/@-]+$/;

/**
 * Executes a `git` command with stdin input (e.g. `git apply`) using `shell: false`.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {string} stdinText
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function runGitWithStdin(cwd, args, stdinText, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(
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
        'core.symlinks=false',
        ...args,
      ],
      {
        cwd,
        shell: false,
        windowsHide: true,
        env: buildMinimalSubprocessEnv({ GIT_TERMINAL_PROMPT: '0' }),
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    processRegistry.registerChild(child, { name: 'git', label: 'folder-git' });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (/** @type {Error | null} */ err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(stdout);
    };
    const onAbort = () => {
      child.kill();
      finish(new Error('Git command aborted.'));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Git command timed out.'));
    }, 15_000);
    timer.unref?.();
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d) => {
      if (stdout.length < 256 * 1024) stdout += String(d);
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < 16 * 1024) stderr += String(d);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) finish(null);
      else finish(new Error(stderr.trim() || `git exited with code ${code}`));
    });
    child.stdin?.end(stdinText, 'utf8');
  });
}

/**
 * Validates and resolves an array of relative paths inside a mount for Git operations.
 *
 * @param {string} mountName
 * @param {unknown} rawPaths
 * @param {import('./fs-tools.js').FolderToolContext} ctx
 * @param {boolean} sgEnabled
 * @param {string} toolName
 * @returns {Promise<string[]>}
 */
async function resolveSafeGitPaths(mountName, rawPaths, ctx, sgEnabled, toolName) {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error(`${toolName} requires a non-empty paths array.`);
  }
  /** @type {string[]} */
  const safePaths = [];
  for (const item of rawPaths) {
    const rawPath = String(item || '').trim();
    if (!rawPath) continue;
    if (rawPath.startsWith(':(') || rawPath.startsWith('-')) {
      throw new Error(`Invalid git pathspec "${rawPath}".`);
    }
    const resolved = await ctx.mounts.resolvePath({ mount: mountName, path: rawPath });
    if (resolved.relPath.startsWith(':')) {
      throw new Error(`Invalid git pathspec "${rawPath}".`);
    }
    if (checkSecretGuard(resolved.relPath, { enabled: sgEnabled }).blocked) {
      throw new Error(`Secret Guard blocked ${toolName} on sensitive path.`);
    }
    safePaths.push(resolved.relPath);
  }
  if (safePaths.length === 0) {
    throw new Error(`${toolName} requires at least one valid path.`);
  }
  return safePaths;
}

/**
 * Builds Git tools (read-only and approval-gated write tools). (`git_status`, `git_diff`, `git_log`, `git_show`, `git_branches`).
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
                  try {
                    const clean = unquoteGitPath(p);
                    return !clean.startsWith('../') && !clean.startsWith('..\\') && !checkSecretGuard(clean).blocked;
                  } catch {
                    return false;
                  }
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
          stat_only: { type: 'boolean', description: 'Return diff --stat summary only (default: true).' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Optional paths to scope the diff.' },
          log_limit: { type: 'number', description: 'Number of recent commits to include (1-50, default: 5).' },
          include_branches: { type: 'boolean', description: 'Include git branch -a output (default: true).' },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const statOnly = args.stat_only !== false;
        const includeBranches = args.include_branches !== false;
        const logLimit = Math.min(50, Math.max(1, Number(args.log_limit) || 5));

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
                  try {
                    const clean = unquoteGitPath(p);
                    return !clean.startsWith('../') && !clean.startsWith('..\\') && !checkSecretGuard(clean).blocked;
                  } catch {
                    return false;
                  }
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
    {
      name: 'git_blame',
      category: 'git',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Show git blame attribution for a file or line range in a mounted folder.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          start_line: { type: 'number', description: '1-based start line (default: 1).' },
          end_line: { type: 'number', description: '1-based end line (capped at 300 lines from start_line).' },
        },
        required: ['mount', 'path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const [relPath] = await resolveSafeGitPaths(mount.name, [args.path], ctx, sgEnabled, 'git_blame');
        const startLine = Math.max(1, Math.floor(Number(args.start_line) || 1));
        const endLine = Math.min(
          startLine + 299,
          Math.max(startLine, Math.floor(Number(args.end_line) || startLine + 99))
        );
        const output = await runGit(
          absPath,
          ['blame', '--line-porcelain', '-L', `${startLine},${endLine}`, '--', relPath],
          ctx.signal
        );
        return { mount: mount.name, path: relPath, startLine, endLine, output: output.slice(0, 64 * 1024) };
      },
    },
    {
      name: 'git_stage',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Stage specific files in a mounted git repository.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
        required: ['mount', 'paths'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Read-Only Mode is active. git_stage is blocked.');
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        assertMountWritable(mount, 'git_stage');
        const safePaths = await resolveSafeGitPaths(mount.name, args.paths, ctx, sgEnabled, 'git_stage');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'git_stage',
          summary: `${mount.name}: ${safePaths.join(', ')}`,
          opts: { scopeKey: `git_write:${mount.name}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: async () => {
            const { mount: liveMount } = await ctx.mounts.resolvePath({ mount: mount.name, path: '' });
            assertMountWritable(liveMount, 'git_stage');
            const liveSg = ctx.getSecurity().secretGuardEnabled !== false;
            if (liveSg && safePaths.some((p) => checkSecretGuard(p).blocked)) {
              throw new Error('Secret Guard blocked git_stage after approval.');
            }
          },
        });
        await runGit(absPath, ['add', '--', ...safePaths], ctx.signal);
        return { ok: true, mount: mount.name, staged: safePaths };
      },
    },
    {
      name: 'git_unstage',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Unstage specific files in a mounted git repository without discarding working tree edits.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
        required: ['mount', 'paths'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Read-Only Mode is active. git_unstage is blocked.');
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        assertMountWritable(mount, 'git_unstage');
        const safePaths = await resolveSafeGitPaths(mount.name, args.paths, ctx, sgEnabled, 'git_unstage');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'git_unstage',
          summary: `${mount.name}: ${safePaths.join(', ')}`,
          opts: { scopeKey: `git_write:${mount.name}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: async () => {
            const { mount: liveMount } = await ctx.mounts.resolvePath({ mount: mount.name, path: '' });
            assertMountWritable(liveMount, 'git_unstage');
            const liveSg = ctx.getSecurity().secretGuardEnabled !== false;
            if (liveSg && safePaths.some((p) => checkSecretGuard(p).blocked)) {
              throw new Error('Secret Guard blocked git_unstage after approval.');
            }
          },
        });
        await runGit(absPath, ['restore', '--staged', '--', ...safePaths], ctx.signal);
        return { ok: true, mount: mount.name, unstaged: safePaths };
      },
    },
    {
      name: 'git_commit',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Create a git commit from currently staged changes in a mounted folder (never bypasses hooks).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          message: { type: 'string', description: 'Commit message (non-empty).' },
        },
        required: ['mount', 'message'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Read-Only Mode is active. git_commit is blocked.');
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        assertMountWritable(mount, 'git_commit');
        const message = String(args.message || '').trim();
        if (!message) throw new Error('Commit message must be non-empty.');
        if (message.length > 4096) throw new Error('Commit message exceeds 4096 characters.');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'git_commit',
          summary: `${mount.name}: ${message.slice(0, 120)}`,
          opts: { scopeKey: `git_write:${mount.name}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: async () => {
            const { mount: liveMount } = await ctx.mounts.resolvePath({ mount: mount.name, path: '' });
            assertMountWritable(liveMount, 'git_commit');
          },
        });
        const output = await runGit(absPath, ['commit', '-m', message], ctx.signal);
        const sha = (await runGit(absPath, ['rev-parse', '--short', 'HEAD'], ctx.signal)).trim();
        return { ok: true, mount: mount.name, sha, output: output.trim() };
      },
    },
    {
      name: 'git_checkout',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Switch branches or create a new branch in a mounted git repository.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          ref: { type: 'string', description: 'Branch name or ref to switch to.' },
          create_branch: { type: 'boolean', description: 'Create a new branch with -b.' },
        },
        required: ['mount', 'ref'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Read-Only Mode is active. git_checkout is blocked.');
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        assertMountWritable(mount, 'git_checkout');
        const ref = String(args.ref || '').trim();
        if (!ref || ref.startsWith('-') || ref.includes('..') || ref.includes(':') || !SAFE_BRANCH_NAME_RE.test(ref)) {
          throw new Error(`Invalid git ref "${ref}".`);
        }
        const createBranch = Boolean(args.create_branch);
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'git_checkout',
          summary: `${mount.name}: ${createBranch ? '-b ' : ''}${ref}`,
          opts: { scopeKey: `git_write:${mount.name}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: async () => {
            const { mount: liveMount } = await ctx.mounts.resolvePath({ mount: mount.name, path: '' });
            assertMountWritable(liveMount, 'git_checkout');
          },
        });
        const gitArgs = createBranch ? ['checkout', '-b', ref] : ['checkout', ref, '--'];
        const output = await runGit(absPath, gitArgs, ctx.signal);
        return { ok: true, mount: mount.name, ref, createBranch, output: output.trim() };
      },
    },
    {
      name: 'git_stash',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'List, push, or pop git stashes in a mounted repository.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          action: { type: 'string', enum: ['list', 'push', 'pop'] },
          message: { type: 'string', description: 'Optional stash message (for push).' },
          ref: { type: 'string', description: 'Optional stash ref like stash@{0} (for pop).' },
        },
        required: ['mount', 'action'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const action = String(args.action || '').trim();
        if (!['list', 'push', 'pop'].includes(action)) {
          throw new Error('git_stash action must be list, push, or pop.');
        }
        if (sec.readOnly && action !== 'list') {
          throw new Error(`Read-Only Mode is active. git_stash ${action} is blocked.`);
        }
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        if (action === 'list') {
          const output = await runGit(absPath, ['stash', 'list'], ctx.signal);
          return { ok: true, mount: mount.name, action, output: output.trim() };
        }
        assertMountWritable(mount, 'git_stash');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'git_stash',
          summary: `${mount.name}: stash ${action}`,
          opts: { scopeKey: `git_write:${mount.name}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: async () => {
            const { mount: liveMount } = await ctx.mounts.resolvePath({ mount: mount.name, path: '' });
            assertMountWritable(liveMount, 'git_stash');
          },
        });
        /** @type {string[]} */
        const gitArgs = ['stash', action];
        if (action === 'push' && typeof args.message === 'string' && args.message.trim()) {
          gitArgs.push('-m', args.message.trim().slice(0, 200));
        } else if (action === 'pop' && typeof args.ref === 'string' && args.ref.trim()) {
          const ref = args.ref.trim();
          if (!/^stash@\{\d+\}$/.test(ref)) {
            throw new Error(`Invalid stash ref "${ref}".`);
          }
          gitArgs.push(ref);
        }
        const output = await runGit(absPath, gitArgs, ctx.signal);
        return { ok: true, mount: mount.name, action, output: output.trim() };
      },
    },
    {
      name: 'git_diff_apply',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Validate or apply a unified diff patch inside a mounted git repository.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          patch: { type: 'string', description: 'Unified diff patch content (max 256 KiB).' },
          check_only: { type: 'boolean', description: 'Dry-run check with git apply --check (default: false).' },
        },
        required: ['mount', 'patch'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const checkOnly = Boolean(args.check_only);
        if (sec.readOnly && !checkOnly) {
          throw new Error('Read-Only Mode is active. git_diff_apply is blocked.');
        }
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        if (!checkOnly) {
          assertMountWritable(mount, 'git_diff_apply');
        }
        const patch = String(args.patch || '');
        if (!patch.trim()) throw new Error('Patch content must be non-empty.');
        if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) {
          throw new Error(`Patch exceeds ${MAX_PATCH_BYTES} bytes limit.`);
        }
        validatePatchSafety(patch, sgEnabled, Boolean(sec.shellEnabled));
        if (!checkOnly) {
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'git_diff_apply',
            summary: `${mount.name} (${patch.length} chars)`,
            opts: { scopeKey: `git_write:${mount.name}` },
            getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
            revalidate: async () => {
              const { mount: liveMount } = await ctx.mounts.resolvePath({ mount: mount.name, path: '' });
              assertMountWritable(liveMount, 'git_diff_apply');
              const liveSec = ctx.getSecurity();
              validatePatchSafety(patch, liveSec.secretGuardEnabled !== false, Boolean(liveSec.shellEnabled));
            },
          });
        }
        const gitArgs = checkOnly ? ['apply', '--check', '-'] : ['apply', '-'];
        /** @type {string[]} */
        const touchedPaths = [];
        /** @type {Map<string, { existedBefore: boolean, beforeContent: string | null }>} */
        const beforeStates = new Map();
        if (!checkOnly && ctx.snapshots) {
          const seen = new Set();
          for (const line of patch.split(/\r?\n/)) {
            const m = /^(?:\+\+\+|---)\s+(.+)$/.exec(line);
            if (!m) continue;
            const rawTarget = (m[1].split('\t', 1)[0] ?? '').trim();
            const decoded = unquoteGitPath(rawTarget);
            if (!decoded || decoded === '/dev/null') continue;
            const rel = stripGitDiffPrefix(decoded);
            if (!rel || rel === '/dev/null' || seen.has(rel)) continue;
            seen.add(rel);
            touchedPaths.push(rel);
          }
          for (const rel of touchedPaths) {
            const snap = await readGitSnapshotIfSafe(absPath, rel);
            if (snap) {
              beforeStates.set(rel, { existedBefore: snap.existed, beforeContent: snap.content });
            }
          }
        }
        const output = await runGitWithStdin(absPath, gitArgs, patch, ctx.signal);
        /** @type {string[]} */
        const snapshotIds = [];
        if (!checkOnly && ctx.snapshots && touchedPaths.length > 0) {
          for (const rel of touchedPaths) {
            const prev = beforeStates.get(rel);
            if (!prev) continue;
            const afterSnap = await readGitSnapshotIfSafe(absPath, rel);
            if (!afterSnap) continue;
            const targetAbs = afterSnap.targetAbs;
            const afterContent = afterSnap.content;
            const snap = ctx.snapshots.record({
              tool: 'git_diff_apply',
              mountName: mount.name,
              relPath: rel,
              absPath: targetAbs,
              existedBefore: prev.existedBefore,
              beforeContent: prev.beforeContent,
              afterContent,
            });
            snapshotIds.push(snap.id);
          }
        }
        return {
          ok: true,
          mount: mount.name,
          checkOnly,
          output: output.trim(),
          ...(snapshotIds.length > 0 ? { snapshot_ids: snapshotIds } : {}),
        };
      },
    },
  ];
}
