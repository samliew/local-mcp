// @ts-check
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDefaultDataDir } from './runtime-info.js';

const POSIX_BLOCKED_PREFIXES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/root',
  '/system',
  '/library',
  '/applications',
  '/private/etc',
  '/private/var',
];

const WIN_SYSTEM_SEGMENTS = new Set(['windows', 'program files', 'program files (x86)', 'programdata']);
const SAFE_WORKTREE_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Checks whether a normalized path resides strictly inside the scoped ephemeral
 * worktree subtree `<dataDir>/worktrees/<mount_id>/<session_id>` (never the
 * data dir root, `worktrees/` itself, or a sibling secrets file).
 *
 * @param {string} normPath
 * @param {string} dataDir
 * @param {typeof path.posix | typeof path.win32} pathApi
 * @param {NodeJS.Platform} platform
 * @returns {boolean}
 */
export function isScopedWorktreeSubpath(normPath, dataDir, pathApi, platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  const wtRoot = pathApi.join(dataDir, 'worktrees');
  const normWtRoot = platform === 'win32' ? wtRoot.toLowerCase().replace(/\/+/g, '\\') : wtRoot.replace(/\/+$/, '');
  if (!normPath.startsWith(`${normWtRoot}${sep}`)) return false;
  const rel = normPath.slice(normWtRoot.length + 1);
  const parts = rel.split(sep).filter(Boolean);
  if (parts.length < 2) return false;
  return SAFE_WORKTREE_SEG_RE.test(parts[0]) && SAFE_WORKTREE_SEG_RE.test(parts[1]);
}

/**
 * Validates that a candidate directory is safe to mount or target for downloads
 * (blocks filesystem roots, OS system directories, `~/.local-mcp` except scoped
 * `<dataDir>/worktrees/<mount_id>/<session_id>/`, UNC roots, and raw user home
 * unless overridden).
 *
 * @param {string} candidatePath
 * @param {{ allowUnsafeHome?: boolean, platform?: NodeJS.Platform, homeDir?: string, dataDir?: string, skipRealpath?: boolean }} [opts]
 * @returns {{ safe: boolean, resolvedPath: string, reason?: string }}
 */
export function validateMountPathSafety(candidatePath, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  let homeDir = pathApi.resolve(opts.homeDir ?? os.homedir());
  if (!opts.skipRealpath && platform === process.platform) {
    try {
      homeDir = realpathSync.native(homeDir);
    } catch {
      // Keep resolved homeDir if realpath fails (e.g., synthetic test path)
    }
  }
  const raw = String(candidatePath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    return { safe: false, resolvedPath: '', reason: 'Invalid or empty directory path.' };
  }

  let resolved = pathApi.resolve(raw);
  if (!opts.skipRealpath && platform === process.platform) {
    const tail = [];
    let probe = resolved;
    while (true) {
      try {
        const realAncestor = realpathSync.native(probe);
        resolved = tail.length > 0 ? pathApi.join(realAncestor, ...tail.reverse()) : realAncestor;
        break;
      } catch {
        const parent = pathApi.dirname(probe);
        if (parent === probe) break;
        tail.push(pathApi.basename(probe));
        probe = parent;
      }
    }
  }

  const norm =
    platform === 'win32' ? resolved.toLowerCase().replace(/\/+/g, '\\') : resolved.replace(/\/+$/, '') || '/';

  // 1. UNC root / network share on Windows
  if (platform === 'win32' && norm.startsWith('\\\\')) {
    return { safe: false, resolvedPath: resolved, reason: 'Mounting UNC network paths is blocked.' };
  }

  // 2. Filesystem root (/ or C:\)
  const parsed = pathApi.parse(resolved);
  if (norm === parsed.root.toLowerCase() || resolved === parsed.root) {
    return { safe: false, resolvedPath: resolved, reason: `Mounting filesystem root "${resolved}" is blocked.` };
  }

  // 3. OS system directories
  if (platform === 'win32') {
    const rest = norm.slice(parsed.root.length);
    const firstSeg = rest.split('\\')[0];
    if (firstSeg && WIN_SYSTEM_SEGMENTS.has(firstSeg)) {
      return { safe: false, resolvedPath: resolved, reason: `Mounting Windows system path "${resolved}" is blocked.` };
    }
  } else {
    const lowerPosix = norm.toLowerCase();
    for (const prefix of POSIX_BLOCKED_PREFIXES) {
      if (lowerPosix === prefix || lowerPosix.startsWith(`${prefix}/`)) {
        return { safe: false, resolvedPath: resolved, reason: `Mounting system path "${resolved}" is blocked.` };
      }
    }
  }

  // 4. ~/.local-mcp (and active data dir override) runtime/secrets directory
  //    Explicit scoped exception solely for <dataDir>/worktrees/<mount_id>/<session_id>/
  const blockedDataDirs = [pathApi.join(homeDir, '.local-mcp')];
  if (opts.dataDir) {
    let customDataDir = pathApi.resolve(opts.dataDir);
    if (!opts.skipRealpath && platform === process.platform) {
      try {
        customDataDir = realpathSync.native(customDataDir);
      } catch {
        // Keep resolved path
      }
    }
    if (!blockedDataDirs.includes(customDataDir)) {
      blockedDataDirs.push(customDataDir);
    }
  }
  if (!opts.homeDir) {
    const activeDataDir = getDefaultDataDir();
    if (activeDataDir && !blockedDataDirs.includes(activeDataDir)) {
      blockedDataDirs.push(activeDataDir);
    }
  }
  const sep = platform === 'win32' ? '\\' : '/';
  for (const lmcpDir of blockedDataDirs) {
    const normLmcp = platform === 'win32' ? lmcpDir.toLowerCase().replace(/\/+/g, '\\') : lmcpDir.replace(/\/+$/, '');
    if (norm === normLmcp || norm.startsWith(`${normLmcp}${sep}`)) {
      if (isScopedWorktreeSubpath(norm, lmcpDir, pathApi, platform)) {
        continue;
      }
      return { safe: false, resolvedPath: resolved, reason: `Mounting "${lmcpDir}" is blocked for security.` };
    }
  }

  // 5. Raw user home directory
  const normHome = platform === 'win32' ? homeDir.toLowerCase() : homeDir;
  if (!opts.allowUnsafeHome && norm === normHome) {
    return {
      safe: false,
      resolvedPath: resolved,
      reason: `Mounting raw user home directory "${homeDir}" is blocked (pick a subdirectory instead).`,
    };
  }

  return { safe: true, resolvedPath: resolved };
}
