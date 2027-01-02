// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from '../shared/force-stop.js';
import { processRegistry } from '../shared/process-registry.js';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';

export const SAFE_BRANCH_NAME_RE = /^[A-Za-z0-9._/@-]+$/;
export const SAFE_WORKTREE_ID_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const DEFAULT_WORKTREE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * @typedef {Object} ManagedWorktree
 * @property {string} worktree_id - Stable identifier (`wt-<mount>-<session>`).
 * @property {string} mount - Source mount alias.
 * @property {string} session_id - Session identifier.
 * @property {string} branch_name - Git branch checked out in the worktree.
 * @property {string} base_ref - Starting ref/commit SHA.
 * @property {string} path - Absolute filesystem path inside `<dataDir>/worktrees/<mount_id>/<session_id>/`.
 * @property {string} created_at - ISO-8601 creation timestamp.
 */

/**
 * Validates a Git branch/ref name against injection and traversal patterns.
 *
 * @param {string} raw
 * @param {string} [label]
 * @returns {string}
 */
export function assertSafeBranchName(raw, label = 'branch_name') {
  const name = String(raw ?? '').trim();
  if (
    !name ||
    name.startsWith('-') ||
    name.includes('..') ||
    name.includes(':') ||
    name.includes('@{') ||
    name.endsWith('.lock') ||
    !SAFE_BRANCH_NAME_RE.test(name)
  ) {
    throw new Error(`Invalid ${label} "${name}".`);
  }
  return name;
}

/**
 * Sanitizes a mount or session identifier into a safe path segment.
 *
 * @param {string} raw
 * @param {string} label
 * @returns {string}
 */
export function sanitizeWorktreeSegment(raw, label) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || !SAFE_WORKTREE_ID_SEGMENT_RE.test(cleaned)) {
    throw new Error(`Invalid ${label} "${raw}".`);
  }
  return cleaned;
}

/**
 * Builds a collision-free ephemeral mount alias `wt-<mount>-<session>` so two
 * mounts sharing a `session_id` never collide (including case-insensitive Windows).
 *
 * @param {string} mountName
 * @param {string} sessionId
 * @returns {string}
 */
export function buildWorktreeMountAlias(mountName, sessionId) {
  const m = sanitizeWorktreeSegment(mountName, 'mount');
  const s = sanitizeWorktreeSegment(sessionId, 'session_id');
  return `wt-${m}-${s}`;
}

/**
 * Returns `true` when `dirPath` contains a `.git` directory OR a `.git` file
 * using `gitdir: ...` indirection (standard for linked Git worktrees).
 *
 * @param {string} dirPath
 * @returns {boolean}
 */
export function isGitRepoOrWorktree(dirPath) {
  const gitEntry = path.join(dirPath, '.git');
  try {
    const st = fs.lstatSync(gitEntry);
    if (st.isDirectory()) return true;
    if (st.isFile()) {
      const text = fs.readFileSync(gitEntry, 'utf8').trim();
      return /^gitdir:\s*\S+/i.test(text);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Executes a `git` command safely (`shell: false`, `windowsHide: true`, minimal env,
 * hooks and external diff disabled, tracked via `processRegistry`, full tree kill on timeout/abort).
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
export async function runGit(cwd, args, signal) {
  if (signal?.aborted) {
    throw new Error(`git ${args[0]} aborted.`);
  }
  const MAX_BUFFER = 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    /** @type {() => void} */
    let unregister = () => {};
    let settled = false;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const safeArgs =
      args[0] === 'diff' || args[0] === 'show' || args[0] === 'log'
        ? [args[0], '--no-ext-diff', '--no-textconv', ...args.slice(1)]
        : args;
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
        'core.hooksPath=/dev/null',
        '-c',
        'diff.textconv=',
        ...safeArgs,
      ],
      {
        cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: buildMinimalSubprocessEnv({ GIT_TERMINAL_PROMPT: '0' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    if (child.pid) {
      unregister = processRegistry.registerPid(child.pid, { name: 'git', label: `git-worktree:${args[0]}` });
    }

    const terminate = () => {
      if (child.pid) {
        void killProcessTree(child.pid).catch(() => {});
      } else {
        try {
          child.kill();
        } catch {
          // Ignore kill failures on already-exited child.
        }
      }
    };

    const finish = (/** @type {Error | null} */ err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      unregister();
      if (err) reject(err);
      else resolve(stdout);
    };

    const onAbort = () => {
      terminate();
      finish(new Error(`git ${args[0]} failed: aborted.`));
    };

    const timer = setTimeout(() => {
      terminate();
      finish(new Error(`git ${args[0]} failed: timed out.`));
    }, 30_000);

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_BUFFER) {
        terminate();
        finish(new Error(`git ${args[0]} failed: stdout exceeded maxBuffer.`));
        return;
      }
      stdout += stdoutDecoder.write(buf);
    });
    child.stderr?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes += buf.length;
      if (stderrBytes <= MAX_BUFFER) {
        stderr += stderrDecoder.write(buf);
      }
    });
    child.once('error', (err) => {
      finish(new Error(`git ${args[0]} failed: ${err.message}`));
    });
    child.once('close', (code) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (code === 0) {
        finish(null);
      } else {
        const detail = stderr.trim() || `exited with code ${code}`;
        finish(new Error(`git ${args[0]} failed: ${detail}`));
      }
    });
  });
}

/**
 * Removes a directory cleanly with short retries on Windows `EBUSY`/`EPERM` file locks.
 *
 * @param {string} dirPath
 */
async function removeDirWithRetry(dirPath) {
  const maxAttempts = process.platform === 'win32' ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fsp.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if (attempt < maxAttempts && (code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY')) {
        await new Promise((r) => setTimeout(r, 80 * attempt));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Manages isolated ephemeral Git worktrees stored under `<dataDir>/worktrees/<mount_id>/<session_id>/`.
 * Worktrees are registered as `ephemeral: true` mounts with collision-free `wt-<mount>-<session>`
 * aliases and are never auto-merged on removal.
 */
export class WorktreeManager {
  /**
   * @param {{
   *   mountManager: import('./mount-manager.js').MountManager,
   *   getDataDir?: () => string,
   *   dataDir?: string,
   * }} options
   */
  constructor(options) {
    this._mounts = options.mountManager;
    this._getDataDir = options.getDataDir ?? (() => options.dataDir ?? getDefaultDataDir());
    /** @type {Map<string, ManagedWorktree>} */
    this._worktrees = new Map();
    this._loadPersistedState();
  }

  /** @param {string} id */
  _key(id) {
    const clean = String(id ?? '').trim();
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  }

  _stateFilePath() {
    return path.join(this.getWorktreesRoot(), '.worktrees-state.json');
  }

  _loadPersistedState() {
    try {
      const stateFile = this._stateFilePath();
      if (!fs.existsSync(stateFile)) return;
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!Array.isArray(parsed)) return;
      for (const rec of parsed) {
        if (!rec || typeof rec.worktree_id !== 'string' || typeof rec.path !== 'string') continue;
        if (!fs.existsSync(rec.path)) continue;
        this._worktrees.set(this._key(rec.worktree_id), rec);
        if (!this._mounts.getMount(rec.worktree_id)) {
          const parent = this._mounts.getMount(rec.mount);
          try {
            this._mounts.addMount(rec.path, {
              name: rec.worktree_id,
              readOnly: parent ? parent.readOnly : true,
              allowRemoteMcp: false,
              ephemeral: true,
              worktreeId: rec.worktree_id,
              parentMount: rec.mount,
              dataDir: path.resolve(this._getDataDir()),
            });
          } catch {
            // Skip mount re-registration if conflicting.
          }
        }
      }
    } catch {
      // Ignore corrupt or missing state file.
    }
  }

  _savePersistedState() {
    try {
      const stateFile = this._stateFilePath();
      fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(stateFile, JSON.stringify(Array.from(this._worktrees.values()), null, 2), 'utf8');
    } catch {
      // Best-effort persistence.
    }
  }

  /**
   * Resolves the current worktrees root directory `<dataDir>/worktrees`.
   *
   * @returns {string}
   */
  getWorktreesRoot() {
    return path.join(path.resolve(this._getDataDir()), 'worktrees');
  }

  /**
   * Creates an isolated Git worktree for `mount`, checks out a branch, and registers
   * it as an ephemeral mount `wt-<mount>-<session>`.
   *
   * @param {{
   *   mount: string,
   *   branch_name?: string,
   *   base_ref?: string,
   *   session_id?: string,
   *   signal?: AbortSignal,
   * }} params
   * @returns {Promise<ManagedWorktree>}
   */
  async createWorktree(params) {
    const sourceMount = this._mounts.getMount(params.mount);
    if (!sourceMount) {
      throw new Error(`Unknown mount "${params.mount}".`);
    }
    if (sourceMount.ephemeral) {
      throw new Error(`Cannot create a nested worktree from ephemeral mount "${sourceMount.name}".`);
    }
    if (!isGitRepoOrWorktree(sourceMount.rootPath)) {
      throw new Error(`Mount "${sourceMount.name}" is not a Git repository.`);
    }

    const sessionId = params.session_id
      ? sanitizeWorktreeSegment(params.session_id, 'session_id')
      : crypto.randomBytes(6).toString('hex');
    const mountSeg = sanitizeWorktreeSegment(sourceMount.name, 'mount');
    const worktreeId = buildWorktreeMountAlias(mountSeg, sessionId);

    if (this._worktrees.has(this._key(worktreeId)) || this._mounts.getMount(worktreeId)) {
      throw new Error(`Worktree "${worktreeId}" already exists.`);
    }

    const branchName = params.branch_name
      ? assertSafeBranchName(params.branch_name, 'branch_name')
      : assertSafeBranchName(`wt/${mountSeg}-${sessionId}`, 'branch_name');
    const baseRef = params.base_ref ? assertSafeBranchName(params.base_ref, 'base_ref') : 'HEAD';

    const dataDir = path.resolve(this._getDataDir());
    const targetPath = path.join(dataDir, 'worktrees', mountSeg, sessionId);
    if (fs.existsSync(targetPath)) {
      throw new Error(`Worktree directory already exists: ${targetPath}`);
    }

    await fsp.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });

    // Create branch at baseRef and add worktree cleanly (never mutating primary checkout).
    await runGit(sourceMount.rootPath, ['worktree', 'add', '-b', branchName, targetPath, baseRef], params.signal);

    let canonicalTarget = targetPath;
    try {
      canonicalTarget = fs.realpathSync.native(targetPath);
    } catch {
      // Keep resolved path
    }

    try {
      this._mounts.addMount(canonicalTarget, {
        name: worktreeId,
        readOnly: sourceMount.readOnly,
        allowRemoteMcp: false,
        ephemeral: true,
        worktreeId,
        parentMount: sourceMount.name,
        dataDir,
      });
    } catch (err) {
      // Roll back worktree on mount registration failure.
      await runGit(sourceMount.rootPath, ['worktree', 'remove', '--force', targetPath]).catch(() => {});
      await removeDirWithRetry(targetPath).catch(() => {});
      throw err;
    }

    /** @type {ManagedWorktree} */
    const record = {
      worktree_id: worktreeId,
      mount: sourceMount.name,
      session_id: sessionId,
      branch_name: branchName,
      base_ref: baseRef,
      path: canonicalTarget,
      created_at: new Date().toISOString(),
    };
    this._worktrees.set(this._key(worktreeId), record);
    this._savePersistedState();
    return { ...record };
  }

  /**
   * Lists active managed worktrees (optionally filtered by source mount).
   *
   * @param {{ mount?: string }} [params]
   * @returns {ManagedWorktree[]}
   */
  listWorktrees(params = {}) {
    const filterMount = params.mount ? params.mount.trim() : '';
    const normFilter = process.platform === 'win32' ? filterMount.toLowerCase() : filterMount;
    const items = [];
    for (const wt of this._worktrees.values()) {
      if (filterMount) {
        const normWt = process.platform === 'win32' ? wt.mount.toLowerCase() : wt.mount;
        if (normWt !== normFilter) continue;
      }
      items.push({ ...wt });
    }
    return items;
  }

  /**
   * Returns a managed worktree record by `worktree_id`.
   *
   * @param {string} worktreeId
   * @returns {ManagedWorktree | null}
   */
  getWorktree(worktreeId) {
    const wt = this._worktrees.get(this._key(worktreeId));
    return wt ? { ...wt } : null;
  }

  /**
   * Computes `git status --short` and `git diff` against `base_ref` inside the worktree.
   *
   * @param {{ worktree_id: string, base_ref?: string, signal?: AbortSignal }} params
   * @returns {Promise<{ worktree_id: string, mount: string, branch_name: string, base_ref: string, status: string, diff: string }>}
   */
  async diffWorktree(params) {
    const wt = this._worktrees.get(this._key(params.worktree_id));
    if (!wt) {
      throw new Error(`Unknown worktree "${params.worktree_id}".`);
    }
    const baseRef = params.base_ref ? assertSafeBranchName(params.base_ref, 'base_ref') : wt.base_ref || 'HEAD';
    const [status, diff] = await Promise.all([
      runGit(wt.path, ['status', '--short'], params.signal),
      runGit(wt.path, ['diff', baseRef], params.signal),
    ]);
    return {
      worktree_id: wt.worktree_id,
      mount: wt.mount,
      branch_name: wt.branch_name,
      base_ref: baseRef,
      status: status.trim(),
      diff,
    };
  }

  /**
   * Removes a managed worktree without auto-merging, unregisters its ephemeral mount,
   * cleans up disk, and optionally prunes stale Git worktree metadata.
   *
   * @param {{ worktree_id: string, force?: boolean, prune?: boolean, signal?: AbortSignal }} params
   * @returns {Promise<{ ok: true, worktree_id: string, removed_path: string, pruned: boolean }>}
   */
  async removeWorktree(params) {
    const id = String(params.worktree_id ?? '').trim();
    const wt = this._worktrees.get(this._key(id));
    if (!wt) {
      throw new Error(`Unknown worktree "${id}".`);
    }

    const sourceMount = this._mounts.getMount(wt.mount);
    const removeArgs = ['worktree', 'remove', ...(params.force ? ['--force'] : []), wt.path];
    if (sourceMount && fs.existsSync(sourceMount.rootPath)) {
      try {
        await runGit(sourceMount.rootPath, removeArgs, params.signal);
      } catch (err) {
        if (!params.force) throw err;
        await removeDirWithRetry(wt.path).catch(() => {});
      }
      if (params.prune !== false) {
        await runGit(sourceMount.rootPath, ['worktree', 'prune'], params.signal).catch(() => {});
      }
    } else {
      await removeDirWithRetry(wt.path);
    }

    this._mounts.removeMount(wt.worktree_id);
    this._worktrees.delete(this._key(wt.worktree_id));
    this._savePersistedState();

    // Clean up empty `<dataDir>/worktrees/<mount_id>` parent dir best-effort.
    const mountParent = path.dirname(wt.path);
    try {
      const remaining = await fsp.readdir(mountParent);
      if (remaining.length === 0) {
        await fsp.rmdir(mountParent);
      }
    } catch {
      // Ignore non-empty or already-removed parent dir.
    }

    return {
      ok: true,
      worktree_id: wt.worktree_id,
      removed_path: wt.path,
      pruned: params.prune !== false,
    };
  }

  /**
   * Prunes orphaned `<dataDir>/worktrees/<mount_id>/<session_id>/` directories older
   * than `maxAgeMs` (or not tracked in memory) and runs `git worktree prune` on all
   * persistent Git mounts. Safe to invoke on daemon startup.
   *
   * @param {{ maxAgeMs?: number, nowMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ removed: string[], pruned_mounts: string[] }>}
   */
  async pruneOrphanedWorktrees(options = {}) {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_WORKTREE_MAX_AGE_MS;
    const nowMs = options.nowMs ?? Date.now();
    const wtRoot = this.getWorktreesRoot();
    /** @type {string[]} */
    const removed = [];
    /** @type {string[]} */
    const prunedMounts = [];

    if (fs.existsSync(wtRoot)) {
      const mountDirs = await fsp.readdir(wtRoot, { withFileTypes: true }).catch(() => []);
      for (const mEntry of mountDirs) {
        if (!mEntry.isDirectory() || mEntry.isSymbolicLink()) continue;
        const mountDirPath = path.join(wtRoot, mEntry.name);
        const sessionDirs = await fsp.readdir(mountDirPath, { withFileTypes: true }).catch(() => []);
        for (const sEntry of sessionDirs) {
          if (!sEntry.isDirectory() || sEntry.isSymbolicLink()) continue;
          const sessionDirPath = path.join(mountDirPath, sEntry.name);
          const alias = `wt-${mEntry.name}-${sEntry.name}`;
          if (this._worktrees.has(this._key(alias))) continue;
          try {
            const st = await fsp.stat(sessionDirPath);
            if (maxAgeMs <= 0 || nowMs - st.mtimeMs >= maxAgeMs) {
              await removeDirWithRetry(sessionDirPath);
              removed.push(sessionDirPath);
            }
          } catch {
            // Skip unreadable entry.
          }
        }
        try {
          const left = await fsp.readdir(mountDirPath);
          if (left.length === 0) {
            await fsp.rmdir(mountDirPath);
          }
        } catch {
          // Ignore.
        }
      }
    }

    for (const mount of this._mounts.listPersistentMounts()) {
      if (!isGitRepoOrWorktree(mount.rootPath)) continue;
      try {
        await runGit(mount.rootPath, ['worktree', 'prune'], options.signal);
        prunedMounts.push(mount.name);
      } catch {
        // Ignore transient git prune failures on individual mounts.
      }
    }

    return { removed, pruned_mounts: prunedMounts };
  }
}
