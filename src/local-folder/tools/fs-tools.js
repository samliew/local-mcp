// @ts-check
import { constants as fsConstants } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { applyPatch, createTwoFilesPatch } from 'diff';
import ignore from 'ignore';
import pLimit from 'p-limit';
import { glob, isDynamicPattern } from 'tinyglobby';
import { requireApprovalAndRevalidate } from '../../shared/approval-guard.js';
import { redactInlineCredentials } from '../../shared/audit-log.js';
import { checkSecretGuard, SECRET_GUARD_IGNORE_GLOBS } from '../secret-guard.js';
import { extractAstOutline, extractSymbolBodies, searchWithRipgrep } from './code-intel.js';
import { decodeCursor, encodeCursor } from '../cursor.js';
import { fileIntelCache } from '../perf.js';

/**
 * Non-blocking existence check using `fs.promises.access`.
 *
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomically opens a file for writing with `O_NOFOLLOW` (when supported) to prevent symlink races.
 *
 * @param {string} targetPath
 * @param {string} content
 */
async function writeFileNoFollow(targetPath, content) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
  const fh = await open(targetPath, flags, 0o644);
  try {
    await fh.writeFile(content, 'utf8');
  } finally {
    await fh.close();
  }
}

/**
 * @typedef {Object} FolderToolContext
 * @property {import('../mount-manager.js').MountManager} mounts
 * @property {import('../snapshot-store.js').SnapshotStore} snapshots
 * @property {() => { readOnly: boolean, shellEnabled: boolean, secretGuardEnabled?: boolean, requireWriteApproval?: boolean }} getSecurity
 * @property {(toolName: string, argsSummary: string | null, opts?: { scopeKey?: string, grantable?: boolean, preview?: import('../../shared/approval-queue.js').ApprovalPreview | null }) => Promise<import('../../shared/approval-queue.js').ApprovalResult>} [requestApproval]
 * @property {(mountName: string, options?: { reportProgress?: (progress: number, total?: number, message?: string) => void, signal?: AbortSignal }) => Promise<string[] | null>} [getIndexedFiles]
 * @property {AbortSignal} [signal] Aborted when the client cancels the request or disconnects.
 * @property {(progress: number, total?: number, message?: string) => void} [reportProgress] Emits `notifications/progress` when the client sent a progressToken.
 * @property {string} [sessionNonce] Per-session nonce for untrusted-content envelopes.
 * @property {{ redact?: (input: string) => string } | null} [keyring] Optional keyring for secret redaction.
 */

/**
 * @typedef {Object} FolderToolDefinition
 * @property {string} name
 * @property {'read' | 'write' | 'git' | 'preset' | 'shell' | 'web'} category
 * @property {string} requiredScope
 * @property {string} description
 * @property {{ readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean }} [annotations]
 * @property {boolean} [readOnlyAllowed]
 * @property {import('zod').ZodTypeAny} [zodSchema]
 * @property {Record<string, unknown>} inputSchema
 * @property {(args: Record<string, unknown>, ctx: FolderToolContext) => Promise<unknown>} handler
 */

export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  '__pycache__',
  '.venv',
]);
const READ_FILE_MAX_BYTES = 256 * 1024;
const MAX_SAFE_READ_BYTES = 5 * 1024 * 1024;
const READ_FILES_TOTAL_BUDGET = 1024 * 1024;
const INSTRUCTION_FILENAMES = ['AGENTS.md', 'CLAUDE.md'];
const INSTRUCTIONS_MAX_BYTES = 16 * 1024;
const SKILL_MD_MAX_BYTES = 16 * 1024;

/**
 * Redacts inline credentials and keyring secrets from trusted workspace context text.
 * Intentionally does NOT wrap in `wrapUntrustedContent` (operator-mounted repos are trusted context).
 *
 * @param {string} text
 * @param {FolderToolContext} ctx
 * @returns {string}
 */
function redactWorkspaceText(text, ctx) {
  let out = redactInlineCredentials(text);
  if (typeof ctx.keyring?.redact === 'function') {
    out = ctx.keyring.redact(out);
  }
  return out;
}

/**
 * Checks whether `candidateReal` is strictly inside or equal to `rootReal`.
 *
 * @param {string} rootReal
 * @param {string} candidateReal
 * @returns {boolean}
 */
function isPathInsideRoot(rootReal, candidateReal) {
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const normCand = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const rel = path.relative(normRoot, normCand);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Parses `name` and `description` from simple YAML frontmatter in a `SKILL.md` file.
 *
 * @param {string} raw
 * @returns {{ name: string, description: string }}
 */
function parseSkillFrontmatter(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  let name = '';
  let description = '';
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([a-zA-Z_][a-zA-Z0-9_-]*):\s*(.*)$/.exec(line.trim());
      if (!kv) continue;
      const val = kv[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
      if (kv[1] === 'name') name = val;
      if (kv[1] === 'description') description = val;
    }
  }
  return { name, description };
}

/**
 * Discovers, caps, and secret-redacts repo-level instruction files (`AGENTS.md`, `CLAUDE.md`).
 *
 * @param {string} mountRoot
 * @param {boolean} sgEnabled
 * @param {FolderToolContext} ctx
 * @returns {Promise<Array<{ file: string, content: string, bytes: number, truncated: boolean }>>}
 */
async function discoverWorkspaceInstructions(mountRoot, sgEnabled, ctx) {
  /** @type {Array<{ file: string, content: string, bytes: number, truncated: boolean }>} */
  const out = [];
  const rootReal = await realpath(mountRoot).catch(() => mountRoot);
  for (const filename of INSTRUCTION_FILENAMES) {
    const candidate = path.join(mountRoot, filename);
    const safe = await inspectSafeChild(mountRoot, candidate, sgEnabled);
    if (!safe.ok || safe.isDir) continue;
    try {
      const real = await realpath(candidate);
      if (!isPathInsideRoot(rootReal, real)) continue;
      const buf = await readFile(real);
      const totalBytes = buf.byteLength;
      const truncated = totalBytes > INSTRUCTIONS_MAX_BYTES;
      const rawText = (truncated ? buf.subarray(0, INSTRUCTIONS_MAX_BYTES) : buf).toString('utf8');
      out.push({
        file: filename,
        content: redactWorkspaceText(rawText, ctx),
        bytes: totalBytes,
        truncated,
      });
    } catch {
      // Skip unreadable instruction files cleanly.
    }
  }
  return out;
}

/**
 * Scans ONLY explicitly opted-in `skill_paths` strictly inside the mount root for `SKILL.md` metadata.
 *
 * @param {{ name: string, rootPath: string, skill_paths?: string[] }} mount
 * @param {boolean} sgEnabled
 * @param {FolderToolContext} ctx
 * @returns {Promise<Array<{ path: string, name: string, description: string }>>}
 */
async function discoverOptInSkills(mount, sgEnabled, ctx) {
  const configured = Array.isArray(mount.skill_paths) ? mount.skill_paths : [];
  if (configured.length === 0) return [];
  /** @type {Array<{ path: string, name: string, description: string }>} */
  const skills = [];
  const rootReal = await realpath(mount.rootPath).catch(() => mount.rootPath);

  for (const rawEntry of configured) {
    const entry = typeof rawEntry === 'string' ? rawEntry.trim() : '';
    if (!entry || /[\r\n\0]/.test(entry)) continue;
    if (path.isAbsolute(entry)) continue;
    const normEntry = entry.replace(/\\/g, '/');
    if (normEntry.split('/').includes('..')) continue;

    try {
      const resolved = await ctx.mounts.resolvePath({ mount: mount.name, path: entry, mustExist: true });
      const safe = await inspectSafeChild(mount.rootPath, resolved.absPath, sgEnabled);
      if (!safe.ok) continue;

      const candidateReal = await realpath(resolved.absPath);
      if (!isPathInsideRoot(rootReal, candidateReal)) continue;

      const skillFile = safe.isDir ? path.join(candidateReal, 'SKILL.md') : candidateReal;
      const safeFile = await inspectSafeChild(mount.rootPath, skillFile, sgEnabled);
      if (!safeFile.ok || safeFile.isDir) continue;
      const skillFileReal = await realpath(skillFile);
      if (!isPathInsideRoot(rootReal, skillFileReal)) continue;

      const buf = await readFile(skillFileReal);
      const rawText = (buf.byteLength > SKILL_MD_MAX_BYTES ? buf.subarray(0, SKILL_MD_MAX_BYTES) : buf).toString(
        'utf8'
      );
      const parsed = parseSkillFrontmatter(rawText);
      const relPath = path.relative(rootReal, skillFileReal).replace(/\\/g, '/');
      skills.push({
        path: relPath,
        name: redactWorkspaceText(parsed.name || path.basename(path.dirname(skillFileReal)), ctx),
        description: redactWorkspaceText(parsed.description, ctx),
      });
    } catch {
      // Reject escaping, missing, or unreadable skill paths without failing project_summary.
    }
  }
  return skills;
}
const SNAPSHOT_MAX_BYTES = 512 * 1024;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Reads an existing file as UTF-8 text for undo snapshot capture, returning `null`
 * if the file exceeds `maxBytes`, is not a regular file, contains NUL bytes, or is invalid UTF-8.
 *
 * @param {string} absPath
 * @param {number} [maxBytes]
 * @returns {Promise<string | null>}
 */
async function readSnapshotTextIfSafe(absPath, maxBytes = SNAPSHOT_MAX_BYTES) {
  try {
    const st = await lstat(absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    const buf = await readFile(absPath);
    if (buf.includes(0)) return null;
    return utf8FatalDecoder.decode(buf);
  } catch {
    return null;
  }
}
export const WALK_MAX_DEPTH = 20;
export const WALK_MAX_FILES = 5_000;
export const WALK_TIMEOUT_MS = 5_000;
const READ_FILE_MAX_LINES = 2000;

/**
 * Safely resolves a directory entry (following symlinks only if inside `mountRoot` and allowed by Secret Guard).
 *
 * @param {string} mountRoot
 * @param {string} fullPath
 * @param {boolean} secretGuardEnabled
 * @returns {Promise<{ ok: true, realPath: string, canonicalRel: string, isDir: boolean, isFile: boolean } | { ok: false }>}
 */
export async function inspectSafeChild(mountRoot, fullPath, secretGuardEnabled) {
  try {
    const lst = await lstat(fullPath);
    const realPath = lst.isSymbolicLink() ? await realpath(fullPath) : fullPath;
    const rel = path.relative(mountRoot, realPath);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return { ok: false };
    }
    const canonicalRel = rel.split(path.sep).join('/');
    if (checkSecretGuard(canonicalRel, { enabled: secretGuardEnabled }).blocked) {
      return { ok: false };
    }
    const st = lst.isSymbolicLink() ? await stat(realPath) : lst;
    return { ok: true, realPath, canonicalRel, isDir: st.isDirectory(), isFile: st.isFile() };
  } catch {
    return { ok: false };
  }
}

/**
 * Loads `.gitignore` rules from a mount root using the `ignore` spec parser
 * (supporting negations `!`, `**`, and directory-only rules).
 *
 * @param {string} rootPath
 * @returns {Promise<(relPath: string, isDir?: boolean) => boolean>}
 */
export async function loadGitignoreFilter(rootPath) {
  try {
    const raw = await readFile(path.join(rootPath, '.gitignore'), 'utf8');
    const ig = ignore().add(raw);
    return (relPath, isDir = false) => {
      const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!norm || !ignore.isPathValid(norm)) return false;
      return ig.ignores(isDir ? `${norm}/` : norm);
    };
  } catch {
    return () => false;
  }
}

/**
 * Applies a single search/replace edit with 3-pass fallback (exact -> CRLF-normalized -> trimmed line match)
 * and ambiguity rejection unless `replaceAll` is true.
 *
 * @param {string} source
 * @param {string} oldText
 * @param {string} newText
 * @param {boolean} replaceAll
 * @returns {string}
 */
function applyTextEdit(source, oldText, newText, replaceAll) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const normNew = eol === '\r\n' ? newText.replace(/\r?\n/g, '\r\n') : newText.replace(/\r\n/g, '\n');

  // Pass 1: exact match
  if (source.includes(oldText)) {
    const first = source.indexOf(oldText);
    const second = source.indexOf(oldText, first + oldText.length);
    if (second !== -1 && !replaceAll) {
      throw new Error('oldText matched multiple locations; provide more context or set replaceAll=true.');
    }
    return replaceAll
      ? source.split(oldText).join(normNew)
      : source.slice(0, first) + normNew + source.slice(first + oldText.length);
  }

  // Pass 2: CRLF-normalized match
  const normSrc = source.replace(/\r\n/g, '\n');
  const normOld = oldText.replace(/\r\n/g, '\n');
  if (normSrc.includes(normOld)) {
    const first = normSrc.indexOf(normOld);
    const second = normSrc.indexOf(normOld, first + normOld.length);
    if (second !== -1 && !replaceAll) {
      throw new Error('oldText matched multiple locations; provide more context or set replaceAll=true.');
    }
    const lfNew = newText.replace(/\r\n/g, '\n');
    const replaced = replaceAll
      ? normSrc.split(normOld).join(lfNew)
      : normSrc.slice(0, first) + lfNew + normSrc.slice(first + normOld.length);
    return eol === '\r\n' ? replaced.replace(/\n/g, '\r\n') : replaced;
  }

  // Pass 3: trimmed line-block match
  const srcLines = normSrc.split('\n');
  const oldLines = normOld.split('\n').map((l) => l.trim());
  if (oldLines.length > 0 && oldLines.some(Boolean)) {
    /** @type {number[]} */
    const matchStarts = [];
    for (let i = 0; i <= srcLines.length - oldLines.length; i++) {
      let allMatch = true;
      for (let j = 0; j < oldLines.length; j++) {
        if (srcLines[i + j].trim() !== oldLines[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) matchStarts.push(i);
    }
    if (matchStarts.length > 1 && !replaceAll) {
      throw new Error('oldText matched multiple locations (trimmed); provide more context or set replaceAll=true.');
    }
    if (matchStarts.length >= 1) {
      const lfNewLines = newText.replace(/\r\n/g, '\n').split('\n');
      for (let k = matchStarts.length - 1; k >= 0; k--) {
        srcLines.splice(matchStarts[k], oldLines.length, ...lfNewLines);
      }
      const joined = srcLines.join('\n');
      return eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined;
    }
  }

  throw new Error('oldText not found in file.');
}

/**
 * Builds all filesystem read & write tools for `local-folder`.
 *
 * @returns {FolderToolDefinition[]}
 */
/**
 * Re-validates live readOnly, mount writability, symlink confinement, and SecretGuard
 * after an operator approval resolves (closes approval-wait TOCTOU).
 *
 * @param {any} ctx
 * @param {string | undefined} mountName
 * @param {string} targetPath
 * @param {{ mustExist?: boolean }} [opts]
 */
async function revalidateWriteAfterApproval(ctx, mountName, targetPath, opts = {}) {
  const liveSec = ctx.getSecurity();
  if (liveSec.readOnly) {
    throw new Error('Local Folder entered Read-Only mode while awaiting approval.');
  }
  const resolved = await ctx.mounts.resolvePath({
    mount: mountName,
    path: targetPath,
    ...(opts.mustExist ? { mustExist: true } : {}),
  });
  if (resolved.mount.readOnly) {
    throw new Error(`Mount "${resolved.mount.name}" became read-only while awaiting approval.`);
  }
  const liveGuard = checkSecretGuard(resolved.relPath, {
    isWrite: true,
    shellEnabled: liveSec.shellEnabled,
    enabled: liveSec.secretGuardEnabled !== false,
  });
  if (liveGuard.blocked) throw new Error(liveGuard.reason);
  return resolved;
}

/**
 * Parses a Codex multi-file patch (`*** Begin Patch` ... `*** End Patch`) into
 * structured add/update/delete file operations.
 *
 * @param {string} patchText
 * @returns {Array<{ kind: 'add' | 'update' | 'delete', path: string, lines: string[] }>}
 */
function parseCodexPatch(patchText) {
  const rawLines = patchText.replace(/\r\n/g, '\n').split('\n');
  const startIdx = rawLines.findIndex((l) => l.trim() === '*** Begin Patch');
  const endIdx = rawLines.findIndex((l, i) => i > startIdx && l.trim() === '*** End Patch');
  if (startIdx === -1 || endIdx === -1) {
    throw new Error('Malformed Codex patch: missing "*** Begin Patch" or "*** End Patch" marker.');
  }
  /** @type {Array<{ kind: 'add' | 'update' | 'delete', path: string, lines: string[] }>} */
  const ops = [];
  /** @type {{ kind: 'add' | 'update' | 'delete', path: string, lines: string[] } | null} */
  let current = null;
  for (let i = startIdx + 1; i < endIdx; i += 1) {
    const line = rawLines[i];
    const addMatch = /^\*\*\*\s+Add File:\s*(.+)$/.exec(line);
    const updateMatch = /^\*\*\*\s+Update File:\s*(.+)$/.exec(line);
    const deleteMatch = /^\*\*\*\s+Delete File:\s*(.+)$/.exec(line);
    if (addMatch) {
      if (current) ops.push(current);
      current = { kind: 'add', path: addMatch[1].trim(), lines: [] };
    } else if (updateMatch) {
      if (current) ops.push(current);
      current = { kind: 'update', path: updateMatch[1].trim(), lines: [] };
    } else if (deleteMatch) {
      if (current) ops.push(current);
      current = { kind: 'delete', path: deleteMatch[1].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) ops.push(current);
  if (ops.length === 0) {
    throw new Error('Codex patch contains no file operations.');
  }
  return ops;
}

/**
 * Applies Codex `@@` hunk lines to `beforeContent`.
 *
 * @param {string} beforeContent
 * @param {string[]} hunkLines
 * @returns {string}
 */
function applyCodexUpdateLines(beforeContent, hunkLines) {
  const eol = beforeContent.includes('\r\n') ? '\r\n' : '\n';
  let resultLines = beforeContent.replace(/\r\n/g, '\n').split('\n');
  /** @type {string[][]} */
  const hunks = [];
  /** @type {string[]} */
  let cur = [];
  for (const line of hunkLines) {
    if (line.startsWith('@@')) {
      if (cur.length > 0) hunks.push(cur);
      cur = [];
      continue;
    }
    if (line === '*** End of File') continue;
    if (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')) {
      cur.push(line);
    }
  }
  if (cur.length > 0) hunks.push(cur);

  let searchFrom = 0;
  for (const hunk of hunks) {
    const oldLines = hunk.filter((l) => l.startsWith(' ') || l.startsWith('-')).map((l) => l.slice(1));
    const newLines = hunk.filter((l) => l.startsWith(' ') || l.startsWith('+')).map((l) => l.slice(1));
    if (oldLines.length === 0) {
      resultLines = resultLines.concat(newLines);
      continue;
    }
    let matchIdx = -1;
    for (let i = searchFrom; i <= resultLines.length - oldLines.length; i += 1) {
      let ok = true;
      for (let j = 0; j < oldLines.length; j += 1) {
        if (resultLines[i + j] !== oldLines[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matchIdx = i;
        break;
      }
    }
    if (matchIdx === -1) {
      throw new Error(`Codex patch hunk failed to match: "${oldLines[0]}"`);
    }
    resultLines.splice(matchIdx, oldLines.length, ...newLines);
    searchFrom = matchIdx + newLines.length;
  }
  return resultLines.join(eol);
}

/**
 * @returns {FolderToolDefinition[]}
 */
export function createFsTools() {
  /** @type {FolderToolDefinition[]} */
  return [
    {
      name: 'list_mounts',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'List all currently mounted local folders and their workspace names.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        const mounts = ctx.mounts.listMounts();
        return {
          mounts: mounts.map((m) => ({
            name: m.name,
            readOnly: m.readOnly,
            addedAt: m.addedAt,
          })),
        };
      },
    },
    {
      name: 'project_summary',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Summarize top-level structure and key manifest files of a mounted folder.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Mounted folder name (see list_mounts).' },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const entries = await readdir(absPath, { withFileTypes: true });
        const topLevel = [];
        for (const e of entries) {
          if (IGNORED_DIRS.has(e.name)) continue;
          const safe = await inspectSafeChild(mount.rootPath, path.join(absPath, e.name), sgEnabled);
          if (!safe.ok) continue;
          topLevel.push({ name: e.name, type: safe.isDir ? 'dir' : 'file' });
          if (topLevel.length >= 100) break;
        }
        const [instructions, skills] = await Promise.all([
          discoverWorkspaceInstructions(mount.rootPath, sgEnabled, ctx),
          discoverOptInSkills(/** @type {any} */ (mount), sgEnabled, ctx),
        ]);
        return { mount: mount.name, entryCount: entries.length, topLevel, instructions, skills };
      },
    },
    {
      name: 'list_directory',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'List files and subdirectories inside a mounted folder path.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
        },
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: typeof args.path === 'string' ? args.path : '',
          mustExist: true,
        });
        const entries = await readdir(absPath, { withFileTypes: true });
        const items = [];
        for (const e of entries) {
          const safe = await inspectSafeChild(mount.rootPath, path.join(absPath, e.name), sgEnabled);
          if (!safe.ok) continue;
          items.push({ name: e.name, type: safe.isDir ? 'dir' : 'file' });
        }
        return { mount: mount.name, path: relPath, items };
      },
    },
    {
      name: 'get_file_info',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Return size, type, and modification timestamp for a file or directory.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        const guard = checkSecretGuard(relPath, { enabled: sec.secretGuardEnabled !== false });
        if (guard.blocked) throw new Error(guard.reason);
        const st = await stat(absPath);
        return {
          mount: mount.name,
          path: relPath,
          type: st.isDirectory() ? 'dir' : 'file',
          size: st.size,
          mtime: st.mtime.toISOString(),
        };
      },
    },
    {
      name: 'read_file',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Read a text file with optional 1-based startLine and endLine range.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          start_line: { type: 'number' },
          end_line: { type: 'number' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        const guard = checkSecretGuard(relPath, { enabled: sec.secretGuardEnabled !== false });
        if (guard.blocked) throw new Error(guard.reason);
        const st = await stat(absPath);
        if (st.size > MAX_SAFE_READ_BYTES) {
          throw new Error(`File exceeds maximum safe read size (${MAX_SAFE_READ_BYTES} bytes).`);
        }
        const rawBuf = await readFile(absPath);
        if (rawBuf.includes(0)) {
          throw new Error(`Binary file detected: ${relPath}`);
        }
        const raw = rawBuf.toString('utf8');
        const lines = raw.split(/\r?\n/);
        let start = 1;
        if (args.start_line !== undefined) {
          const n = Number(args.start_line);
          if (!Number.isInteger(n) || n < 1) {
            throw new Error('start_line must be a positive integer >= 1.');
          }
          start = n;
        }
        let requestedEnd = lines.length;
        if (args.end_line !== undefined) {
          const n = Number(args.end_line);
          if (!Number.isInteger(n) || n < 1) {
            throw new Error('end_line must be a positive integer >= 1.');
          }
          if (n < start) {
            throw new Error(`end_line (${n}) must be >= start_line (${start}).`);
          }
          requestedEnd = Math.min(lines.length, n);
        }
        const cappedEnd = Math.min(requestedEnd, start + READ_FILE_MAX_LINES - 1);
        /** @type {string[]} */
        const outLines = [];
        let bytes = 0;
        let actualEnd = start > lines.length ? start : start - 1;
        let truncatedByLineBytes = false;
        for (let i = start - 1; i < cappedEnd; i++) {
          let lineText = lines[i];
          const lineBytes = Buffer.byteLength(lineText, 'utf8') + 1;
          if (outLines.length === 0 && lineBytes > READ_FILE_MAX_BYTES) {
            lineText = Buffer.from(lineText, 'utf8').subarray(0, READ_FILE_MAX_BYTES).toString('utf8');
            truncatedByLineBytes = true;
            outLines.push(lineText);
            actualEnd = i + 1;
            break;
          }
          if (outLines.length > 0 && bytes + lineBytes > READ_FILE_MAX_BYTES) {
            break;
          }
          outLines.push(lineText);
          bytes += lineBytes;
          actualEnd = i + 1;
        }
        const truncated =
          truncatedByLineBytes || (actualEnd < lines.length && (!args.end_line || actualEnd < requestedEnd));
        return {
          mount: mount.name,
          path: relPath,
          totalLines: lines.length,
          startLine: start,
          endLine: actualEnd,
          truncated,
          ...(truncated ? { nextStartLine: actualEnd + 1 } : {}),
          content: outLines.join('\n'),
        };
      },
    },
    {
      name: 'read_files',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Read multiple text files (strings or { path, startLine, endLine } objects) in one call.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          paths: {
            type: 'array',
            items: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: { path: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' } },
                  required: ['path'],
                },
              ],
            },
          },
        },
        required: ['paths'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const entries = Array.isArray(args.paths) ? args.paths.slice(0, 20) : [];
        const limit = pLimit(8);
        const rawResults = await Promise.all(
          entries.map((item) =>
            limit(async () => {
              const p = typeof item === 'string' ? item : String(item?.path ?? '');
              const rawStart =
                typeof item === 'object' && item && item.startLine !== undefined ? Number(item.startLine) : 1;
              const rawEnd = typeof item === 'object' && item && item.endLine !== undefined ? Number(item.endLine) : 0;
              if (!Number.isInteger(rawStart) || rawStart < 1) {
                return { path: p, error: 'startLine must be a positive integer >= 1.' };
              }
              if (rawEnd !== 0 && (!Number.isInteger(rawEnd) || rawEnd < rawStart)) {
                return { path: p, error: 'endLine must be a positive integer >= startLine.' };
              }
              const startLine = rawStart;
              const endLine = rawEnd;
              try {
                const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
                  mount: typeof args.mount === 'string' ? args.mount : undefined,
                  path: p,
                  mustExist: true,
                });
                const guard = checkSecretGuard(relPath, { enabled: sgEnabled });
                if (guard.blocked) {
                  return { path: p, error: guard.reason };
                }
                const st = await stat(absPath);
                if (st.size > MAX_SAFE_READ_BYTES) {
                  return { path: p, error: `File exceeds maximum safe read size (${MAX_SAFE_READ_BYTES} bytes).` };
                }
                const rawBuf = await readFile(absPath);
                if (rawBuf.includes(0)) {
                  return { path: p, error: 'Binary file detected (contains NUL bytes).' };
                }
                const raw = rawBuf.toString('utf8');
                let content = raw;
                if (startLine > 1 || endLine > 0) {
                  const lines = raw.split(/\r?\n/);
                  const end = endLine > 0 ? Math.min(lines.length, endLine) : lines.length;
                  content = lines.slice(Math.max(0, startLine - 1), end).join('\n');
                }
                return { mount: mount.name, path: relPath, content, byteLen: Buffer.byteLength(content, 'utf8') };
              } catch (err) {
                return { path: p, error: err instanceof Error ? err.message : String(err) };
              }
            })
          )
        );
        const results = [];
        let totalBudgetUsed = 0;
        for (const res of rawResults) {
          if ('error' in res) {
            results.push(res);
            continue;
          }
          if (totalBudgetUsed + res.byteLen > READ_FILES_TOTAL_BUDGET) {
            results.push({
              path: res.path,
              error: `Response byte budget (${READ_FILES_TOTAL_BUDGET} bytes) exceeded.`,
            });
            continue;
          }
          totalBudgetUsed += res.byteLen;
          results.push({ mount: res.mount, path: res.path, content: res.content });
        }
        return { files: results };
      },
    },
    {
      name: 'file_outline',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Return symbol/heading line numbers for a source or markdown file.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        const guard = checkSecretGuard(relPath, { enabled: sec.secretGuardEnabled !== false });
        if (guard.blocked) throw new Error(guard.reason);
        const st = await stat(absPath);
        if (st.size > MAX_SAFE_READ_BYTES) {
          throw new Error(`File exceeds maximum safe outline size (${MAX_SAFE_READ_BYTES} bytes).`);
        }
        const outlineKey = `outline|${absPath}|${st.mtimeMs}|${st.size}`;
        const cachedOutline = /** @type {unknown[] | undefined} */ (fileIntelCache.get(outlineKey));
        if (cachedOutline) return { mount: mount.name, path: relPath, symbols: cachedOutline };
        const content = await readFile(absPath, 'utf8');
        const symbols = extractAstOutline(content, relPath, { absPath, mtimeMs: st.mtimeMs, size: st.size });
        fileIntelCache.set(outlineKey, symbols);
        return { mount: mount.name, path: relPath, symbols };
      },
    },
    {
      name: 'read_symbol',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Read the exact source lines of a named symbol (function, class, method, type, or Markdown heading) without reading the entire file.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          symbol: { type: 'string' },
        },
        required: ['path', 'symbol'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        const guard = checkSecretGuard(relPath, { enabled: sec.secretGuardEnabled !== false });
        if (guard.blocked) throw new Error(guard.reason);
        const symbol = String(args.symbol || '').trim();
        if (!symbol) throw new Error('symbol is required.');
        const st = await stat(absPath);
        if (st.size > MAX_SAFE_READ_BYTES) {
          throw new Error(`File exceeds maximum safe symbol read size (${MAX_SAFE_READ_BYTES} bytes).`);
        }
        const symbolKey = `symbol|${absPath}|${st.mtimeMs}|${st.size}|${symbol}`;
        let matches = /** @type {ReturnType<typeof extractSymbolBodies> | undefined} */ (fileIntelCache.get(symbolKey));
        if (!matches) {
          const rawBuf = await readFile(absPath);
          if (rawBuf.includes(0)) throw new Error('Cannot read symbols from binary file (contains NUL bytes).');
          const content = utf8FatalDecoder.decode(rawBuf);
          matches = extractSymbolBodies(content, relPath, symbol, { absPath, mtimeMs: st.mtimeMs, size: st.size });
          fileIntelCache.set(symbolKey, matches);
        }
        return { mount: mount.name, path: relPath, symbol, matches };
      },
    },
    {
      name: 'find_files',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Find files matching a glob pattern (e.g. "src/**/*.js") or case-insensitive substring within a mount (.gitignore & Secret Guard enforced).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          pattern: { type: 'string' },
          max_results: { type: 'number' },
          cursor: { type: 'string', description: 'Opaque nextCursor from a previous find_files result.' },
        },
        required: ['mount', 'pattern'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const subPath = typeof args.path === 'string' ? args.path : '';
        const {
          mount,
          absPath,
          relPath: baseRel,
        } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: subPath });
        const rawPattern = String(args.pattern || '').trim();
        const maxResults = Math.min(200, Math.max(1, Number(args.max_results) || 50));
        const offset = decodeCursor(args.cursor);
        const cap = offset + maxResults + 1;
        /** @param {string[]} all */
        const finishPage = (all) => ({
          mount: mount.name,
          matches: all.slice(offset, offset + maxResults),
          ...(all.length > offset + maxResults ? { nextCursor: encodeCursor(offset + maxResults) } : {}),
        });
        /** @type {string[]} */
        const matches = [];

        if (rawPattern && isDynamicPattern(rawPattern)) {
          if (path.isAbsolute(rawPattern) || rawPattern.split(/[\\/]/).includes('..')) {
            throw new Error('Glob pattern must be relative and cannot contain ".." segments.');
          }
          const isGitignored = await loadGitignoreFilter(mount.rootPath);
          const globIgnore = [
            ...Array.from(IGNORED_DIRS).map((d) => `**/${d}/**`),
            ...(sgEnabled ? SECRET_GUARD_IGNORE_GLOBS : []),
          ];
          const globAc = new AbortController();
          const globTimer = setTimeout(() => globAc.abort(), WALK_TIMEOUT_MS);
          const onCallerAbort = () => globAc.abort();
          ctx.signal?.addEventListener('abort', onCallerAbort, { once: true });
          try {
            const candidates = await Promise.race([
              glob(rawPattern, {
                cwd: absPath,
                dot: true,
                onlyFiles: true,
                followSymbolicLinks: false,
                deep: 12,
                ignore: globIgnore,
                signal: globAc.signal,
              }),
              new Promise((_resolve, reject) => {
                globAc.signal.addEventListener(
                  'abort',
                  () => reject(new Error('find_files glob timed out or aborted.')),
                  {
                    once: true,
                  }
                );
              }),
            ]);
            let scanned = 0;
            for (const rel of /** @type {string[]} */ (candidates)) {
              if (matches.length >= cap || scanned >= WALK_MAX_FILES || ctx.signal?.aborted) break;
              scanned += 1;
              const full = path.join(absPath, rel);
              const safe = await inspectSafeChild(mount.rootPath, full, sgEnabled);
              if (!safe.ok || !safe.isFile) continue;
              if (isGitignored(safe.canonicalRel, false)) continue;
              matches.push(safe.canonicalRel);
            }
          } finally {
            clearTimeout(globTimer);
            ctx.signal?.removeEventListener('abort', onCallerAbort);
          }
          return finishPage(matches);
        }

        const needle = rawPattern.toLowerCase();
        if (typeof ctx.getIndexedFiles === 'function') {
          const indexed = await ctx.getIndexedFiles(mount.name, { signal: ctx.signal });
          if (indexed !== null) {
            const basePrefix = baseRel ? `${baseRel}/` : '';
            let scanned = 0;
            for (const rel of indexed) {
              if (ctx.signal?.aborted) throw new Error('Request cancelled.');
              if (matches.length >= cap) break;
              if (basePrefix && rel !== baseRel && !rel.startsWith(basePrefix)) continue;
              scanned += 1;
              if (scanned % 500 === 0) ctx.reportProgress?.(scanned, undefined, 'Scanning files');
              if (checkSecretGuard(rel, { enabled: sgEnabled }).blocked) continue;
              if (!needle || rel.toLowerCase().includes(needle)) {
                matches.push(rel);
              }
            }
            return finishPage(matches);
          }
        }
        const isGitignored = await loadGitignoreFilter(mount.rootPath);
        /** @type {Set<string>} */
        const visitedRealDirs = new Set([absPath]);
        const deadline = Date.now() + WALK_TIMEOUT_MS;
        let filesScanned = 0;

        /** @param {string} dir @param {string} rel @param {number} depth */
        async function walk(dir, rel, depth) {
          if (
            matches.length >= cap ||
            depth > WALK_MAX_DEPTH ||
            filesScanned >= WALK_MAX_FILES ||
            Date.now() > deadline
          ) {
            return;
          }
          /** @type {import('node:fs').Dirent[]} */
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch (err) {
            const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
            if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') return;
            throw err;
          }
          for (const e of entries) {
            if (matches.length >= cap || filesScanned >= WALK_MAX_FILES || Date.now() > deadline) return;
            if (IGNORED_DIRS.has(e.name)) continue;
            const full = path.join(dir, e.name);
            if (ctx.signal?.aborted) throw new Error('Request cancelled.');
            const safe = await inspectSafeChild(mount.rootPath, full, sgEnabled);
            if (!safe.ok) continue;
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            if (isGitignored(safe.canonicalRel, safe.isDir)) continue;
            if (safe.isDir) {
              if (visitedRealDirs.has(safe.realPath)) continue;
              visitedRealDirs.add(safe.realPath);
              await walk(safe.realPath, childRel, depth + 1);
            } else {
              filesScanned += 1;
              if (filesScanned % 500 === 0) ctx.reportProgress?.(filesScanned, undefined, 'Scanning files');
              if (!needle || childRel.toLowerCase().includes(needle)) {
                matches.push(safe.canonicalRel || childRel);
              }
            }
          }
        }
        await walk(absPath, baseRel, 0);
        return finishPage(matches);
      },
    },
    {
      name: 'search_files',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Search text or regex across files in a mounted folder (Secret Guard & .gitignore enforced).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          query: { type: 'string' },
          is_regex: { type: 'boolean' },
          case_sensitive: { type: 'boolean' },
          context_lines: { type: 'number' },
          max_results: { type: 'number' },
          cursor: { type: 'string', description: 'Opaque nextCursor from a previous search_files result.' },
        },
        required: ['mount', 'query'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const query = String(args.query || '');
        if (!query) throw new Error('query is required');
        const caseSensitive = args.case_sensitive !== false;
        const isRegex = Boolean(args.is_regex);
        const contextLines = Math.min(5, Math.max(0, Number(args.context_lines) || 0));
        /** @type {RegExp | null} */
        let regex = null;
        if (isRegex) {
          if (query.length > 256) {
            throw new Error('Regex query exceeds maximum length (256 characters).');
          }
          if (/\\[1-9]/.test(query) || /\(\?[=!<]/.test(query)) {
            throw new Error('Regex backreferences and lookarounds are not supported in search_files.');
          }
          // Structural nested/adjacent quantifier check to prevent catastrophic ReDoS.
          /** @type {boolean[]} */
          const groupHasQuantOrAlt = [];
          let inCharClass = false;
          let escaped = false;
          let prevWasQuantifier = false;
          for (let qi = 0; qi < query.length; qi++) {
            const ch = query[qi];
            if (escaped) {
              escaped = false;
              prevWasQuantifier = false;
              continue;
            }
            if (ch === '\\') {
              escaped = true;
              continue;
            }
            if (inCharClass) {
              if (ch === ']') inCharClass = false;
              continue;
            }
            if (ch === '[') {
              inCharClass = true;
              prevWasQuantifier = false;
              continue;
            }
            if (ch === '(') {
              groupHasQuantOrAlt.push(false);
              prevWasQuantifier = false;
              continue;
            }
            if (ch === ')') {
              const innerComplex = groupHasQuantOrAlt.pop() ?? false;
              const nextCh = query[qi + 1] || '';
              const nextIsQuant = nextCh === '*' || nextCh === '+' || nextCh === '?' || nextCh === '{';
              if (innerComplex && nextIsQuant) {
                throw new Error('Potentially catastrophic nested-quantifier regex rejected.');
              }
              if (innerComplex && groupHasQuantOrAlt.length > 0) {
                groupHasQuantOrAlt[groupHasQuantOrAlt.length - 1] = true;
              }
              prevWasQuantifier = false;
              continue;
            }
            const isQuant = ch === '*' || ch === '+' || ch === '{';
            if (isQuant || ch === '|') {
              for (let g = 0; g < groupHasQuantOrAlt.length; g++) {
                groupHasQuantOrAlt[g] = true;
              }
            }
            if (isQuant && prevWasQuantifier) {
              throw new Error('Adjacent unbounded quantifiers in regex rejected.');
            }
            prevWasQuantifier = isQuant;
          }
          try {
            regex = new RegExp(query, caseSensitive ? '' : 'i');
          } catch (err) {
            throw new Error(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const needle = caseSensitive ? query : query.toLowerCase();
        const maxResults = Math.min(100, Math.max(1, Number(args.max_results) || 30));
        const searchOffset = decodeCursor(args.cursor);
        const searchCap = searchOffset + maxResults + 1;
        /** @param {Array<{ path: string, line: number, text: string, context?: string[] }>} allHits @param {string} [engine] */
        const finishSearchPage = (allHits, engine) => ({
          mount: mount.name,
          hits: allHits.slice(searchOffset, searchOffset + maxResults),
          ...(allHits.length > searchOffset + maxResults
            ? { nextCursor: encodeCursor(searchOffset + maxResults) }
            : {}),
          ...(engine ? { engine } : {}),
        });
        const rgHits = await searchWithRipgrep({
          mountRoot: mount.rootPath,
          searchRoot: absPath,
          query,
          isRegex,
          caseSensitive,
          contextLines,
          maxResults: searchCap,
          secretGuardEnabled: sgEnabled,
          ignoredDirs: IGNORED_DIRS,
          timeoutMs: WALK_TIMEOUT_MS,
          signal: ctx.signal,
        });
        if (ctx.signal?.aborted) throw new Error('Request cancelled.');
        if (rgHits !== null) {
          return finishSearchPage(rgHits, 'ripgrep');
        }
        const isGitignored = await loadGitignoreFilter(mount.rootPath);
        /** @type {Array<{ path: string, line: number, text: string, context?: string[] }>} */
        const hits = [];
        /** @type {Set<string>} */
        const visitedRealDirs = new Set([mount.rootPath]);
        const deadline = Date.now() + WALK_TIMEOUT_MS;
        let filesScanned = 0;

        /** @param {string} dir @param {string} rel @param {number} depth */
        async function walk(dir, rel, depth) {
          if (
            hits.length >= searchCap ||
            depth > WALK_MAX_DEPTH ||
            filesScanned >= WALK_MAX_FILES ||
            Date.now() > deadline
          ) {
            return;
          }
          /** @type {import('node:fs').Dirent[]} */
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch (err) {
            const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
            if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') return;
            throw err;
          }
          for (const e of entries) {
            if (hits.length >= searchCap || filesScanned >= WALK_MAX_FILES || Date.now() > deadline) return;
            if (IGNORED_DIRS.has(e.name)) continue;
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            const full = path.join(dir, e.name);
            const safe = await inspectSafeChild(mount.rootPath, full, sgEnabled);
            if (!safe.ok) continue;
            if (isGitignored(safe.canonicalRel, safe.isDir)) continue;
            if (safe.isDir) {
              if (visitedRealDirs.has(safe.realPath)) continue;
              visitedRealDirs.add(safe.realPath);
              await walk(safe.realPath, childRel, depth + 1);
            } else {
              filesScanned += 1;
              try {
                const st = await stat(safe.realPath);
                if (st.size > 512 * 1024) continue;
                const text = await readFile(safe.realPath, 'utf8');
                if (text.includes('\0')) continue;
                const lines = text.split(/\r?\n/);
                for (let i = 0; i < lines.length && hits.length < searchCap; i++) {
                  if (Date.now() > deadline) return;
                  const matched = regex
                    ? lines[i].length <= 16_384 && regex.test(lines[i])
                    : (caseSensitive ? lines[i] : lines[i].toLowerCase()).includes(needle);
                  if (matched) {
                    /** @type {{ path: string, line: number, text: string, context?: string[] }} */
                    const hit = { path: childRel, line: i + 1, text: lines[i].trim().slice(0, 160) };
                    if (contextLines > 0) {
                      const ctxStart = Math.max(0, i - contextLines);
                      const ctxEnd = Math.min(lines.length, i + contextLines + 1);
                      hit.context = lines.slice(ctxStart, ctxEnd).map((l) => l.slice(0, 160));
                    }
                    hits.push(hit);
                  }
                }
              } catch {
                // Skip unreadable files.
              }
            }
          }
        }
        await walk(absPath, '', 0);
        return finishSearchPage(hits);
      },
    },
    {
      name: 'write_file',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Create or overwrite a file inside a mounted folder (records a 1-click Undo snapshot).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, {
          isWrite: true,
          shellEnabled: sec.shellEnabled,
          enabled: sec.secretGuardEnabled !== false,
        });
        if (guard.blocked) throw new Error(guard.reason);

        const existedBefore = await pathExists(absPath);
        const beforeContent = existedBefore ? await readSnapshotTextIfSafe(absPath) : null;
        const afterContent = String(args.content ?? '');
        let targetAbsPath = absPath;
        if (sec.requireWriteApproval) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "write_file" requires operator approval, but approval queue is unavailable.'
            );
          }
          const fullDiff = createTwoFilesPatch(
            relPath,
            relPath,
            beforeContent ?? '',
            afterContent,
            existedBefore ? 'before' : '(new file)',
            'after',
            { context: 3 }
          );
          const decision = await ctx.requestApproval('write_file', `${mount.name}:${relPath}`, {
            scopeKey: `folder:${mount.name}:${relPath}`,
            preview: {
              kind: 'diff',
              title: `${existedBefore ? 'Overwrite' : 'Create'} ${relPath}`,
              filePath: `${mount.name}/${relPath}`,
              language: path.extname(relPath).replace(/^\./, '') || 'text',
              unifiedDiff: fullDiff,
            },
          });
          if (!decision.approved) {
            throw new Error(`Operator denied write_file: ${decision.reason}`);
          }
          const revalidated = await revalidateWriteAfterApproval(
            ctx,
            typeof args.mount === 'string' ? args.mount : undefined,
            String(args.path || '')
          );
          targetAbsPath = revalidated.absPath;
        }
        await mkdir(path.dirname(targetAbsPath), { recursive: true });
        await writeFileNoFollow(targetAbsPath, afterContent);
        const snap = ctx.snapshots.record({
          tool: 'write_file',
          mountName: mount.name,
          relPath,
          absPath,
          existedBefore,
          beforeContent,
          afterContent,
        });
        return { ok: true, mount: mount.name, path: relPath, snapshotId: snap.id };
      },
    },
    {
      name: 'write_files',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Write multiple files in one call (records a 1-click Undo snapshot per file).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
              required: ['path', 'content'],
            },
          },
        },
        required: ['files'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const files = Array.isArray(args.files) ? args.files : [];
        if (files.length > 20) {
          throw new Error(`write_files accepts at most 20 files per call (received ${files.length}).`);
        }
        if (sec.requireWriteApproval && files.length > 0) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "write_files" requires operator approval, but approval queue is unavailable.'
            );
          }
          const pathsPreview = files.map((f) => String(f?.path || '')).join(', ');
          const decision = await ctx.requestApproval(
            'write_files',
            `${files.length} file(s): ${pathsPreview.slice(0, 160)}`,
            {
              grantable: false,
            }
          );
          if (!decision.approved) {
            throw new Error(`Operator denied write_files: ${decision.reason}`);
          }
          if (ctx.getSecurity().readOnly) {
            throw new Error('Local Folder entered Read-Only mode while awaiting approval.');
          }
        }
        const written = [];
        for (const item of files) {
          if (ctx.signal?.aborted) {
            throw new Error('write_files aborted by caller.');
          }
          const liveSec = ctx.getSecurity();
          if (liveSec.readOnly) {
            throw new Error('Local Folder entered Read-Only mode while writing files.');
          }
          const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
            mount: typeof args.mount === 'string' ? args.mount : undefined,
            path: String(item.path || ''),
          });
          if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
          const guard = checkSecretGuard(relPath, {
            isWrite: true,
            shellEnabled: liveSec.shellEnabled,
            enabled: liveSec.secretGuardEnabled !== false,
          });
          if (guard.blocked) throw new Error(guard.reason);
          const existedBefore = await pathExists(absPath);
          const beforeContent = existedBefore ? await readSnapshotTextIfSafe(absPath) : null;
          const afterContent = String(item.content ?? '');
          await mkdir(path.dirname(absPath), { recursive: true });
          await writeFileNoFollow(absPath, afterContent);
          const snap = ctx.snapshots.record({
            tool: 'write_files',
            mountName: mount.name,
            relPath,
            absPath,
            existedBefore,
            beforeContent,
            afterContent,
          });
          written.push({ mount: mount.name, path: relPath, snapshotId: snap.id });
        }
        return { ok: true, written };
      },
    },
    {
      name: 'edit_file',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Edit a file using exact/fuzzy search-replace, batched edits[], or 1-based line-range replacement (records 1-click Undo snapshot).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          old_text: { type: 'string' },
          new_text: { type: 'string' },
          replace_all: { type: 'boolean' },
          start_line: { type: 'number' },
          end_line: { type: 'number' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                oldText: { type: 'string' },
                newText: { type: 'string' },
                replaceAll: { type: 'boolean' },
                startLine: { type: 'number' },
                endLine: { type: 'number' },
              },
              required: ['newText'],
            },
          },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, {
          isWrite: true,
          shellEnabled: sec.shellEnabled,
          enabled: sec.secretGuardEnabled !== false,
        });
        if (guard.blocked) throw new Error(guard.reason);

        const st = await stat(absPath);
        if (st.size > MAX_SAFE_READ_BYTES) {
          throw new Error(`File exceeds maximum safe edit size (${MAX_SAFE_READ_BYTES} bytes).`);
        }
        const rawBuf = await readFile(absPath);
        if (rawBuf.includes(0)) {
          throw new Error('Cannot edit binary file (contains NUL bytes).');
        }
        let beforeContent;
        try {
          beforeContent = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
        } catch {
          throw new Error('Cannot edit non-UTF-8 binary file.');
        }
        let afterContent = beforeContent;
        const editList = Array.isArray(args.edits)
          ? /** @type {Array<Record<string, unknown>>} */ (args.edits)
          : [
              {
                oldText: args.old_text,
                newText: args.new_text,
                replaceAll: args.replace_all,
                startLine: args.start_line,
                endLine: args.end_line,
              },
            ];

        // Validate every edit entry and apply line-range edits bottom-up to preserve line numbers.
        for (const e of editList) {
          const hasLine = typeof e.startLine === 'number' && typeof e.endLine === 'number';
          const hasText = typeof e.oldText === 'string' && e.oldText.length > 0;
          if (!hasLine && !hasText) {
            throw new Error('Each edit entry must provide oldText+newText or startLine+endLine+newText.');
          }
          if (hasLine && hasText) {
            throw new Error('An edit entry cannot combine startLine/endLine with oldText.');
          }
          if (typeof e.newText !== 'string') {
            throw new Error('Each edit entry must provide a string newText.');
          }
        }
        const lineEdits = editList
          .filter((e) => typeof e.startLine === 'number' && typeof e.endLine === 'number')
          .sort((a, b) => Number(b.startLine) - Number(a.startLine));
        const textEdits = editList.filter((e) => typeof e.oldText === 'string' && e.oldText.length > 0);

        if (lineEdits.length === 0 && textEdits.length === 0) {
          throw new Error('Provide oldText+newText, startLine+endLine+newText, or edits[].');
        }

        if (lineEdits.length > 0) {
          const eol = afterContent.includes('\r\n') ? '\r\n' : '\n';
          const lines = afterContent.split(/\r?\n/);
          let prevStart = Infinity;
          for (const e of lineEdits) {
            const sLine = Number(e.startLine);
            const eLine = Number(e.endLine);
            if (!Number.isInteger(sLine) || !Number.isInteger(eLine) || sLine < 1 || eLine < sLine) {
              throw new Error(
                `Invalid line range: startLine=${e.startLine}, endLine=${e.endLine} (must be 1-based integers with endLine >= startLine).`
              );
            }
            if (sLine > lines.length) {
              throw new Error(`Invalid line range: startLine=${sLine} exceeds file length (${lines.length} lines).`);
            }
            if (eLine >= prevStart) {
              throw new Error(`Overlapping lineEdits are not allowed (${sLine}-${eLine} overlaps with ${prevStart}).`);
            }
            prevStart = sLine;
            const startIdx = sLine - 1;
            const count = eLine - sLine + 1;
            lines.splice(startIdx, count, ...String(e.newText ?? '').split(/\r?\n/));
          }
          afterContent = lines.join(eol);
        }

        for (const e of textEdits) {
          afterContent = applyTextEdit(afterContent, String(e.oldText), String(e.newText ?? ''), Boolean(e.replaceAll));
        }

        const fullDiff = createTwoFilesPatch(relPath, relPath, beforeContent, afterContent, 'before', 'after', {
          context: 3,
        });
        let targetAbsPath = absPath;
        if (sec.requireWriteApproval) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "edit_file" requires operator approval, but approval queue is unavailable.'
            );
          }
          const decision = await ctx.requestApproval('edit_file', `${mount.name}:${relPath}`, {
            scopeKey: `folder:${mount.name}:${relPath}`,
            preview: {
              kind: 'diff',
              title: `Edit ${relPath}`,
              filePath: `${mount.name}/${relPath}`,
              language: path.extname(relPath).replace(/^\./, '') || 'text',
              unifiedDiff: fullDiff,
            },
          });
          if (!decision.approved) {
            throw new Error(`Operator denied edit_file: ${decision.reason}`);
          }
          const revalidated = await revalidateWriteAfterApproval(
            ctx,
            typeof args.mount === 'string' ? args.mount : undefined,
            String(args.path || ''),
            { mustExist: true }
          );
          targetAbsPath = revalidated.absPath;
          const postBuf = await readFile(targetAbsPath);
          if (utf8FatalDecoder.decode(postBuf) !== beforeContent) {
            throw new Error(`File "${relPath}" changed on disk while awaiting approval; edit aborted.`);
          }
        }
        await writeFileNoFollow(targetAbsPath, afterContent);
        const snap = ctx.snapshots.record({
          tool: 'edit_file',
          mountName: mount.name,
          relPath,
          absPath,
          existedBefore: true,
          beforeContent,
          afterContent,
        });
        const diffTruncated = fullDiff.length > 16_000;
        return {
          ok: true,
          mount: mount.name,
          path: relPath,
          snapshotId: snap.id,
          diff: diffTruncated ? fullDiff.slice(0, 16_000) : fullDiff,
          ...(diffTruncated ? { diffTruncated: true } : {}),
        };
      },
    },
    {
      name: 'apply_patch',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Apply a unified diff or Codex multi-file `*** Begin Patch` patch inside mounted folders (records Undo snapshots).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: {
            type: 'string',
            description: 'Required for single-file unified diff; omitted for Codex multi-file patches.',
          },
          patch: { type: 'string' },
        },
        required: ['patch'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const patchText = String(args.patch || '');
        if (!patchText.trim()) throw new Error('patch is required.');

        // Auto-detect Codex multi-file patch format (`*** Begin Patch` ... `*** End Patch`).
        if (patchText.includes('*** Begin Patch')) {
          const ops = parseCodexPatch(patchText);
          const defaultMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
          /** @type {Array<{ op: typeof ops[number], mount: import('../mount-manager.js').FolderMount, absPath: string, relPath: string, existedBefore: boolean, beforeContent: string | null, afterContent: string | null, diff: string }>} */
          const planned = [];
          for (const op of ops) {
            const mustExist = op.kind !== 'add';
            const resolved = await ctx.mounts.resolvePath({
              mount: defaultMount,
              path: op.path,
              mustExist,
            });
            if (resolved.mount.readOnly) throw new Error(`Mount "${resolved.mount.name}" is read-only.`);
            const guard = checkSecretGuard(resolved.relPath, {
              isWrite: true,
              shellEnabled: sec.shellEnabled,
              enabled: sec.secretGuardEnabled !== false,
            });
            if (guard.blocked) throw new Error(guard.reason);

            if (op.kind === 'add') {
              const afterContent = op.lines
                .filter((l) => l.startsWith('+'))
                .map((l) => l.slice(1))
                .join('\n');
              let existedBefore = false;
              /** @type {string | null} */
              let beforeContent = null;
              try {
                const raw = await readFile(resolved.absPath);
                if (raw.includes(0)) throw new Error(`Cannot patch binary file "${resolved.relPath}".`);
                beforeContent = utf8FatalDecoder.decode(raw);
                existedBefore = true;
              } catch (err) {
                if (/** @type {{ code?: string }} */ (err)?.code !== 'ENOENT') throw err;
              }
              const diff = createTwoFilesPatch(
                resolved.relPath,
                resolved.relPath,
                beforeContent ?? '',
                afterContent,
                'before',
                'after',
                { context: 3 }
              );
              planned.push({ op, ...resolved, existedBefore, beforeContent, afterContent, diff });
            } else if (op.kind === 'delete') {
              const raw = await readFile(resolved.absPath);
              if (raw.includes(0)) throw new Error(`Cannot delete binary file via patch "${resolved.relPath}".`);
              const beforeContent = utf8FatalDecoder.decode(raw);
              const diff = createTwoFilesPatch(resolved.relPath, '/dev/null', beforeContent, '', 'before', 'deleted', {
                context: 3,
              });
              planned.push({ op, ...resolved, existedBefore: true, beforeContent, afterContent: null, diff });
            } else {
              const st = await stat(resolved.absPath);
              if (st.size > MAX_SAFE_READ_BYTES) {
                throw new Error(
                  `File "${resolved.relPath}" exceeds maximum safe edit size (${MAX_SAFE_READ_BYTES} bytes).`
                );
              }
              const raw = await readFile(resolved.absPath);
              if (raw.includes(0)) throw new Error(`Cannot patch binary file "${resolved.relPath}".`);
              const beforeContent = utf8FatalDecoder.decode(raw);
              const afterContent = applyCodexUpdateLines(beforeContent, op.lines);
              const diff = createTwoFilesPatch(
                resolved.relPath,
                resolved.relPath,
                beforeContent,
                afterContent,
                'before',
                'after',
                { context: 3 }
              );
              planned.push({ op, ...resolved, existedBefore: true, beforeContent, afterContent, diff });
            }
          }

          if (sec.requireWriteApproval) {
            const combinedDiff = planned.map((p) => p.diff).join('\n');
            await requireApprovalAndRevalidate({
              ctx,
              toolName: 'apply_patch',
              summary: {
                format: 'codex',
                fileCount: planned.length,
                files: planned.map((p) => `${p.op.kind}:${p.mount.name}/${p.relPath}`),
              },
              opts: {
                scopeKey: `folder:codex-patch:${planned.map((p) => `${p.mount.name}:${p.relPath}`).join(',')}`,
                preview: {
                  kind: 'diff',
                  title: `Codex patch (${planned.length} file${planned.length === 1 ? '' : 's'})`,
                  filePath: planned.map((p) => `${p.mount.name}/${p.relPath}`).join(', '),
                  language: 'diff',
                  unifiedDiff: combinedDiff,
                },
              },
              getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
              revalidate: async () => {
                for (const item of planned) {
                  const reval = await revalidateWriteAfterApproval(ctx, item.mount.name, item.relPath, {
                    mustExist: item.op.kind !== 'add',
                  });
                  item.absPath = reval.absPath;
                  if (item.existedBefore && item.beforeContent !== null) {
                    const postBuf = await readFile(reval.absPath);
                    if (utf8FatalDecoder.decode(postBuf) !== item.beforeContent) {
                      throw new Error(`File "${item.relPath}" changed on disk while awaiting approval; patch aborted.`);
                    }
                  }
                }
              },
            });
          }

          /** @type {Array<{ op: string, mount: string, path: string, snapshotId: string }>} */
          const results = [];
          /** @type {Array<{ absPath: string, existedBefore: boolean, beforeContent: string | null }>} */
          const applied = [];
          try {
            for (const item of planned) {
              if (item.op.kind === 'delete') {
                // Always re-verify non-symlink containment immediately before unlink (even if approval is off).
                const reval = await revalidateWriteAfterApproval(ctx, item.mount.name, item.relPath, {
                  mustExist: true,
                });
                item.absPath = reval.absPath;
                await unlink(item.absPath);
                applied.push({ absPath: item.absPath, existedBefore: true, beforeContent: item.beforeContent ?? '' });
                const snap = ctx.snapshots.record({
                  tool: 'apply_patch',
                  mountName: item.mount.name,
                  relPath: item.relPath,
                  absPath: item.absPath,
                  existedBefore: true,
                  beforeContent: item.beforeContent ?? '',
                  afterContent: null,
                });
                results.push({ op: 'delete', mount: item.mount.name, path: item.relPath, snapshotId: snap.id });
              } else {
                await mkdir(path.dirname(item.absPath), { recursive: true });
                applied.push({
                  absPath: item.absPath,
                  existedBefore: item.existedBefore,
                  beforeContent: item.beforeContent,
                });
                await writeFileNoFollow(item.absPath, item.afterContent ?? '');
                const snap = ctx.snapshots.record({
                  tool: 'apply_patch',
                  mountName: item.mount.name,
                  relPath: item.relPath,
                  absPath: item.absPath,
                  existedBefore: item.existedBefore,
                  beforeContent: item.beforeContent ?? '',
                  afterContent: item.afterContent ?? '',
                });
                results.push({ op: item.op.kind, mount: item.mount.name, path: item.relPath, snapshotId: snap.id });
              }
            }
          } catch (patchErr) {
            for (let i = applied.length - 1; i >= 0; i--) {
              const prev = applied[i];
              try {
                if (prev.existedBefore && prev.beforeContent !== null) {
                  await mkdir(path.dirname(prev.absPath), { recursive: true });
                  await writeFileNoFollow(prev.absPath, prev.beforeContent);
                } else if (!prev.existedBefore) {
                  await unlink(prev.absPath);
                }
              } catch {
                // Best-effort rollback for earlier files in batch.
              }
            }
            throw patchErr;
          }
          return {
            ok: true,
            format: 'codex',
            filesChanged: results.length,
            results,
          };
        }

        // Single-file unified diff path.
        if (typeof args.path !== 'string' || !args.path.trim()) {
          throw new Error('path is required for single-file unified diff patches.');
        }
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path),
          mustExist: true,
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, {
          isWrite: true,
          shellEnabled: sec.shellEnabled,
          enabled: sec.secretGuardEnabled !== false,
        });
        if (guard.blocked) throw new Error(guard.reason);

        const st = await stat(absPath);
        if (st.size > MAX_SAFE_READ_BYTES) {
          throw new Error(`File exceeds maximum safe edit size (${MAX_SAFE_READ_BYTES} bytes).`);
        }
        const rawBuf = await readFile(absPath);
        if (rawBuf.includes(0)) {
          throw new Error('Cannot patch binary file (contains NUL bytes).');
        }
        let beforeContent;
        try {
          beforeContent = utf8FatalDecoder.decode(rawBuf);
        } catch {
          throw new Error('Cannot patch non-UTF-8 binary file.');
        }

        const patched = applyPatch(beforeContent, patchText);
        if (patched === false) {
          throw new Error('Patch failed to apply cleanly against current file contents.');
        }
        const fullDiff = createTwoFilesPatch(relPath, relPath, beforeContent, patched, 'before', 'after', {
          context: 3,
        });
        let targetAbsPath = absPath;
        if (sec.requireWriteApproval) {
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'apply_patch',
            summary: `${mount.name}:${relPath}`,
            opts: {
              scopeKey: `folder:${mount.name}:${relPath}`,
              preview: {
                kind: 'diff',
                title: `Patch ${relPath}`,
                filePath: `${mount.name}/${relPath}`,
                language: path.extname(relPath).replace(/^\./, '') || 'text',
                unifiedDiff: fullDiff,
              },
            },
            getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
            revalidate: async () => {
              const revalidated = await revalidateWriteAfterApproval(
                ctx,
                typeof args.mount === 'string' ? args.mount : undefined,
                String(args.path || ''),
                { mustExist: true }
              );
              targetAbsPath = revalidated.absPath;
              const postBuf = await readFile(targetAbsPath);
              if (utf8FatalDecoder.decode(postBuf) !== beforeContent) {
                throw new Error(`File "${relPath}" changed on disk while awaiting approval; patch aborted.`);
              }
            },
          });
        }
        await writeFileNoFollow(targetAbsPath, patched);
        const snap = ctx.snapshots.record({
          tool: 'apply_patch',
          mountName: mount.name,
          relPath,
          absPath,
          existedBefore: true,
          beforeContent,
          afterContent: patched,
        });
        const diffTruncated = fullDiff.length > 16_000;
        return {
          ok: true,
          mount: mount.name,
          path: relPath,
          snapshotId: snap.id,
          diff: diffTruncated ? fullDiff.slice(0, 16_000) : fullDiff,
          ...(diffTruncated ? { diffTruncated: true } : {}),
        };
      },
    },
    {
      name: 'create_directory',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Create a directory (recursively) inside a mounted folder.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { mount: { type: 'string' }, path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, {
          isWrite: true,
          shellEnabled: sec.shellEnabled,
          enabled: sec.secretGuardEnabled !== false,
        });
        if (guard.blocked) throw new Error(guard.reason);
        let targetAbsPath = absPath;
        if (sec.requireWriteApproval) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "create_directory" requires operator approval, but approval queue is unavailable.'
            );
          }
          const decision = await ctx.requestApproval('create_directory', `${mount.name}:${relPath}`, {
            scopeKey: `folder:${mount.name}:${relPath}`,
          });
          if (!decision.approved) {
            throw new Error(`Operator denied create_directory: ${decision.reason}`);
          }
          const revalidated = await revalidateWriteAfterApproval(
            ctx,
            typeof args.mount === 'string' ? args.mount : undefined,
            String(args.path || '')
          );
          targetAbsPath = revalidated.absPath;
        }
        await mkdir(targetAbsPath, { recursive: true });
        return { ok: true, mount: mount.name, path: relPath };
      },
    },
    {
      name: 'move_file',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Move or rename a file within mounted folders.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          from: { type: 'string' },
          to: { type: 'string' },
        },
        required: ['from', 'to'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const src = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.from || ''),
          mustExist: true,
        });
        const dst = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.to || ''),
        });
        if (src.mount.readOnly || dst.mount.readOnly) throw new Error('Mount is read-only.');
        const sgOpts = { isWrite: true, shellEnabled: sec.shellEnabled, enabled: sec.secretGuardEnabled !== false };
        if (checkSecretGuard(src.relPath, sgOpts).blocked) {
          throw new Error('Secret Guard blocked source path.');
        }
        if (checkSecretGuard(dst.relPath, sgOpts).blocked) {
          throw new Error('Secret Guard blocked destination path.');
        }
        const srcStat = await stat(src.absPath);
        if (!srcStat.isFile()) {
          throw new Error('move_file only supports regular files, not directories.');
        }
        let dstExists = false;
        try {
          await lstat(dst.absPath);
          dstExists = true;
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') throw err;
        }
        if (dstExists) {
          throw new Error(`Destination "${dst.relPath}" already exists.`);
        }
        let finalSrcAbs = src.absPath;
        let finalDstAbs = dst.absPath;
        if (sec.requireWriteApproval) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "move_file" requires operator approval, but approval queue is unavailable.'
            );
          }
          const decision = await ctx.requestApproval(
            'move_file',
            `${src.mount.name}:${src.relPath} -> ${dst.mount.name}:${dst.relPath}`,
            { grantable: false }
          );
          if (!decision.approved) {
            throw new Error(`Operator denied move_file: ${decision.reason}`);
          }
          const revalidatedSrc = await revalidateWriteAfterApproval(
            ctx,
            typeof args.mount === 'string' ? args.mount : undefined,
            String(args.from || ''),
            { mustExist: true }
          );
          const revalidatedDst = await revalidateWriteAfterApproval(
            ctx,
            typeof args.mount === 'string' ? args.mount : undefined,
            String(args.to || '')
          );
          finalSrcAbs = revalidatedSrc.absPath;
          finalDstAbs = revalidatedDst.absPath;
          let postDstExists = false;
          try {
            await lstat(finalDstAbs);
            postDstExists = true;
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') throw err;
          }
          if (postDstExists) {
            throw new Error(`Destination "${dst.relPath}" was created while awaiting approval; move aborted.`);
          }
        }
        await mkdir(path.dirname(finalDstAbs), { recursive: true });
        try {
          await rename(finalSrcAbs, finalDstAbs);
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'EXDEV') {
            await copyFile(finalSrcAbs, finalDstAbs);
            await unlink(finalSrcAbs);
          } else {
            throw err;
          }
        }
        const snap = ctx.snapshots.record({
          tool: 'move_file',
          mountName: dst.mount.name,
          relPath: dst.relPath,
          absPath: dst.absPath,
          movedFromAbs: src.absPath,
          movedFromMountName: src.mount.name,
          existedBefore: false,
          beforeContent: null,
          afterContent: null,
        });
        return {
          ok: true,
          from: `${src.mount.name}/${src.relPath}`,
          to: `${dst.mount.name}/${dst.relPath}`,
          snapshotId: snap.id,
        };
      },
    },
    {
      name: 'delete_file',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Delete a file inside a mounted folder (records a 1-click Undo snapshot for text files).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { mount: { type: 'string' }, path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, {
          isWrite: true,
          shellEnabled: sec.shellEnabled,
          enabled: sec.secretGuardEnabled !== false,
        });
        if (guard.blocked) throw new Error(guard.reason);
        let targetAbsPath = absPath;
        if (sec.requireWriteApproval) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "delete_file" requires operator approval, but approval queue is unavailable.'
            );
          }
          const decision = await ctx.requestApproval('delete_file', `${mount.name}:${relPath}`, {
            grantable: false,
          });
          if (!decision.approved) {
            throw new Error(`Operator denied delete_file: ${decision.reason}`);
          }
          const revalidated = await revalidateWriteAfterApproval(
            ctx,
            typeof args.mount === 'string' ? args.mount : undefined,
            String(args.path || ''),
            { mustExist: true }
          );
          targetAbsPath = revalidated.absPath;
        }
        const beforeContent = await readSnapshotTextIfSafe(targetAbsPath);
        await rm(targetAbsPath, { recursive: false, force: false });
        const snap = ctx.snapshots.record({
          tool: 'delete_file',
          mountName: mount.name,
          relPath,
          absPath,
          existedBefore: true,
          beforeContent,
          afterContent: null,
        });
        return { ok: true, mount: mount.name, path: relPath, snapshotId: snap.id };
      },
    },
  ];
}
