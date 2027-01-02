// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { requireApprovalAndRevalidate } from '../../shared/approval-guard.js';
import { extractArchiveSafely, listArchiveEntries } from '../../shared/archive-utils.js';
import { buildMinimalSubprocessEnv } from '../../shared/subprocess-env.js';
import { checkSecretGuard } from '../secret-guard.js';

const deflateRawAsync = promisify(zlib.deflateRaw);
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * Reads a regular file safely without following a trailing symlink.
 *
 * @param {string} absPath
 * @returns {Promise<Buffer>}
 */
async function readFileNoFollow(absPath) {
  const fh = await open(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Archive source is not a regular file: ${absPath}`);
    }
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/**
 * Rejects an existing symbolic link at `targetAbsPath` so archive writes never follow symlinks.
 *
 * @param {string} targetAbsPath
 * @returns {Promise<void>}
 */
async function assertOutputNotSymlink(targetAbsPath) {
  try {
    const st = await lstat(targetAbsPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Archive output path must not be a symbolic link: ${targetAbsPath}`);
    }
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return;
    throw err;
  }
}

/**
 * Atomically writes a buffer to `targetAbsPath` via a same-directory temp file opened with
 * `O_CREAT | O_EXCL | O_NOFOLLOW`, rejecting symlink targets.
 *
 * @param {string} targetAbsPath
 * @param {Buffer} data
 * @returns {Promise<void>}
 */
async function writeFileAtomicNoFollow(targetAbsPath, data) {
  await assertOutputNotSymlink(targetAbsPath);
  const tmpPath = `${targetAbsPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
  let fh;
  try {
    fh = await open(tmpPath, flags, 0o600);
    await fh.writeFile(data);
    await fh.close();
    fh = undefined;
    await assertOutputNotSymlink(targetAbsPath);
    await rename(tmpPath, targetAbsPath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Creates a tar.gz archive reading relative file paths from stdin via `-T -`.
 *
 * @param {string} outAbsPath
 * @param {string} rootAbsPath
 * @param {string[]} relPaths
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
async function runTarCreateFromStdin(outAbsPath, rootAbsPath, relPaths, signal) {
  const safeLines = relPaths.map((p) => {
    if (/[\r\n\0]/.test(p)) {
      throw new Error('Archive source path contains disallowed control characters (newline or NUL).');
    }
    const normalized = p.replace(/\\/g, '/').replace(/^\.\//, '');
    return `./${normalized}`;
  });
  await new Promise((resolve, reject) => {
    const child = spawn('tar', ['-czf', outAbsPath, '-C', rootAbsPath, '-T', '-'], {
      shell: false,
      windowsHide: true,
      env: buildMinimalSubprocessEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(undefined);
      else reject(new Error(`tar failed with exit code ${code}: ${stderr.trim()}`));
    });
    child.stdin?.end(safeLines.join('\n') + '\n', 'utf8');
  });
}

const MAX_ARCHIVE_CREATE_FILES = 1_000;
const MAX_ARCHIVE_CREATE_BYTES = 100 * 1024 * 1024; // 100 MiB
const MAX_ARCHIVE_EXTRACT_ENTRIES = 2_000;
const MAX_ARCHIVE_EXTRACT_BYTES = 200 * 1024 * 1024; // 200 MiB

/**
 * Builds a minimal pure-JS `.zip` buffer asynchronously (deflate/store + CRC32) so `.zip` creation
 * works identically across Windows, macOS, and Linux without blocking the event loop.
 *
 * @param {Array<{ name: string, data: Buffer }>} entries
 * @returns {Promise<Buffer>}
 */
async function buildZipBufferAsync(entries) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const crc = zlib.crc32(entry.data) >>> 0;
    const compressed = /** @type {Buffer} */ (await deflateRawAsync(entry.data));
    const useDeflate = compressed.length < entry.data.length;
    const payload = useDeflate ? compressed : entry.data;
    const method = useDeflate ? 8 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // local file header signature
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // central dir signature
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Recursively collects regular files inside a mounted root while excluding symlinks and Secret Guard paths.
 *
 * @param {string} mountRoot
 * @param {string} absTarget
 * @param {boolean} sgEnabled
 * @param {{ files: Array<{ absPath: string, relPath: string, size: number }>, skippedSecrets: string[], totalBytes: number }} acc
 */
async function collectFilesForArchive(mountRoot, absTarget, sgEnabled, acc) {
  const lst = await lstat(absTarget);
  if (lst.isSymbolicLink()) return;
  const rel = path.relative(mountRoot, absTarget).replace(/\\/g, '/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Archive source path escapes mounted root.');
  }
  if (/[\r\n\0]/.test(rel)) {
    throw new Error('Archive source path contains disallowed control characters (newline or NUL).');
  }
  if (sgEnabled && rel && checkSecretGuard(rel).blocked) {
    acc.skippedSecrets.push(rel);
    return;
  }
  if (lst.isDirectory()) {
    const entries = await readdir(absTarget, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      await collectFilesForArchive(mountRoot, path.join(absTarget, entry.name), sgEnabled, acc);
    }
    return;
  }
  if (!lst.isFile()) return;
  if (acc.files.length >= MAX_ARCHIVE_CREATE_FILES) {
    throw new Error(`Archive file count exceeds limit (${MAX_ARCHIVE_CREATE_FILES}).`);
  }
  if (acc.totalBytes + lst.size > MAX_ARCHIVE_CREATE_BYTES) {
    throw new Error(`Archive total uncompressed size exceeds limit (${MAX_ARCHIVE_CREATE_BYTES} bytes).`);
  }
  acc.totalBytes += lst.size;
  acc.files.push({ absPath: absTarget, relPath: rel, size: lst.size });
}

/**
 * Builds MCP tools for safe archive creation (`archive_create`) and extraction (`archive_extract`).
 *
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createArchiveTools() {
  return [
    {
      name: 'archive_create',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Create a .zip or .tar.gz archive from mounted workspace files (excluding Secret Guard matches).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Mount name.' },
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Relative file or directory paths within the mount to include.',
          },
          output_path: { type: 'string', description: 'Relative output archive path within the mount.' },
          format: { type: 'string', enum: ['zip', 'tar.gz'], description: 'Archive format (default: zip).' },
        },
        required: ['mount', 'paths', 'output_path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Read-Only Mode is active. archive_create is blocked.');
        const sgEnabled = sec.secretGuardEnabled !== false;
        const mountName = String(args.mount || '').trim();
        const rawPaths = Array.isArray(args.paths) ? args.paths.map((p) => String(p || '').trim()).filter(Boolean) : [];
        if (rawPaths.length === 0) throw new Error('At least one source path is required.');
        const rawOutput = String(args.output_path || '').trim();
        if (!rawOutput) throw new Error('output_path is required.');
        const format = args.format === 'tar.gz' || rawOutput.toLowerCase().endsWith('.tar.gz') ? 'tar.gz' : 'zip';

        let rootResolved = await ctx.mounts.resolvePath({ mount: mountName, path: '' });
        let outResolved = await ctx.mounts.resolvePath({ mount: mountName, path: rawOutput });
        if (outResolved.mount.readOnly) {
          throw new Error(`Mount "${outResolved.mount.name}" is read-only. archive_create is blocked.`);
        }
        await assertOutputNotSymlink(path.resolve(rootResolved.absPath, rawOutput));
        if (
          checkSecretGuard(outResolved.relPath, {
            isWrite: true,
            shellEnabled: Boolean(sec.shellEnabled),
            enabled: sgEnabled,
          }).blocked
        ) {
          throw new Error('Secret Guard blocked archive_create outputPath.');
        }

        /** @type {{ files: Array<{ absPath: string, relPath: string, size: number }>, skippedSecrets: string[], totalBytes: number }} */
        const acc = { files: [], skippedSecrets: [], totalBytes: 0 };
        for (const p of rawPaths) {
          const resolved = await ctx.mounts.resolvePath({ mount: mountName, path: p });
          await collectFilesForArchive(rootResolved.absPath, resolved.absPath, sgEnabled, acc);
        }
        if (acc.files.length === 0) {
          throw new Error(
            'No eligible files found to archive (all paths were empty, symlinks, or Secret Guard blocked).'
          );
        }

        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'archive_create',
          summary: `${mountName}:${outResolved.relPath} (${acc.files.length} files, ${format})`,
          opts: { scopeKey: `archive_create:${mountName}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: async () => {
            rootResolved = await ctx.mounts.resolvePath({ mount: mountName, path: '' });
            outResolved = await ctx.mounts.resolvePath({ mount: mountName, path: rawOutput });
            if (outResolved.mount.readOnly) {
              throw new Error(`Mount "${outResolved.mount.name}" is read-only. archive_create aborted after approval.`);
            }
            await assertOutputNotSymlink(path.resolve(rootResolved.absPath, rawOutput));
            const liveSec = ctx.getSecurity();
            if (
              checkSecretGuard(outResolved.relPath, {
                isWrite: true,
                shellEnabled: Boolean(liveSec.shellEnabled),
                enabled: liveSec.secretGuardEnabled !== false,
              }).blocked
            ) {
              throw new Error('Secret Guard blocked archive_create outputPath after approval.');
            }
          },
        });

        await mkdir(path.dirname(outResolved.absPath), { recursive: true });
        if (format === 'zip') {
          const zipEntries = [];
          for (const f of acc.files) {
            const data = await readFileNoFollow(f.absPath);
            zipEntries.push({ name: f.relPath, data });
          }
          await writeFileAtomicNoFollow(outResolved.absPath, await buildZipBufferAsync(zipEntries));
        } else {
          await assertOutputNotSymlink(outResolved.absPath);
          const tmpTarPath = `${outResolved.absPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
          try {
            await runTarCreateFromStdin(
              tmpTarPath,
              rootResolved.absPath,
              acc.files.map((f) => f.relPath),
              ctx.signal
            );
            await assertOutputNotSymlink(outResolved.absPath);
            await rename(tmpTarPath, outResolved.absPath);
          } catch (err) {
            await rm(tmpTarPath, { force: true }).catch(() => {});
            throw err;
          }
        }
        const outStat = await stat(outResolved.absPath);
        return {
          ok: true,
          mount: mountName,
          outputPath: outResolved.relPath,
          format,
          fileCount: acc.files.length,
          uncompressedBytes: acc.totalBytes,
          archiveBytes: outStat.size,
          skippedSecrets: acc.skippedSecrets,
        };
      },
    },
    {
      name: 'archive_extract',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Safely extract a .zip, .tar, or .tar.gz archive into a mounted folder with Zip-Slip, Secret Guard, and size-cap guards.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Mount name.' },
          archive_path: { type: 'string', description: 'Relative path to the archive inside the mount.' },
          output_dir: { type: 'string', description: 'Relative destination directory inside the mount.' },
          max_entries: { type: 'number', description: 'Optional max entries cap (default: 2000).' },
          max_total_bytes: { type: 'number', description: 'Optional max decompressed byte cap (default: 200 MiB).' },
        },
        required: ['mount', 'archive_path', 'output_dir'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Read-Only Mode is active. archive_extract is blocked.');
        const sgEnabled = sec.secretGuardEnabled !== false;
        const shellEnabled = Boolean(sec.shellEnabled);
        const mountName = String(args.mount || '').trim();
        const rawArchivePath = String(args.archive_path || '').trim();
        const rawOutputDir = String(args.output_dir || '').trim();
        let archiveResolved = await ctx.mounts.resolvePath({
          mount: mountName,
          path: rawArchivePath,
        });
        let outResolved = await ctx.mounts.resolvePath({
          mount: mountName,
          path: rawOutputDir,
        });
        if (outResolved.mount.readOnly) {
          throw new Error(`Mount "${outResolved.mount.name}" is read-only. archive_extract is blocked.`);
        }
        if (
          checkSecretGuard(archiveResolved.relPath, { enabled: sgEnabled }).blocked ||
          checkSecretGuard(outResolved.relPath, { isWrite: true, shellEnabled, enabled: sgEnabled }).blocked
        ) {
          throw new Error('Secret Guard blocked archive_extract path.');
        }

        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'archive_extract',
          summary: `${mountName}:${archiveResolved.relPath} -> ${outResolved.relPath}`,
          opts: { scopeKey: `archive_extract:${mountName}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: async () => {
            archiveResolved = await ctx.mounts.resolvePath({
              mount: mountName,
              path: rawArchivePath,
            });
            outResolved = await ctx.mounts.resolvePath({
              mount: mountName,
              path: rawOutputDir,
            });
            if (outResolved.mount.readOnly) {
              throw new Error(
                `Mount "${outResolved.mount.name}" is read-only. archive_extract aborted after approval.`
              );
            }
            const liveSec = ctx.getSecurity();
            const liveSg = liveSec.secretGuardEnabled !== false;
            const liveShell = Boolean(liveSec.shellEnabled);
            if (
              checkSecretGuard(archiveResolved.relPath, { enabled: liveSg }).blocked ||
              checkSecretGuard(outResolved.relPath, { isWrite: true, shellEnabled: liveShell, enabled: liveSg }).blocked
            ) {
              throw new Error('Secret Guard blocked archive_extract path after approval.');
            }
          },
        });

        const maxEntries = Math.min(
          MAX_ARCHIVE_EXTRACT_ENTRIES,
          Math.max(1, Number(args.max_entries) || MAX_ARCHIVE_EXTRACT_ENTRIES)
        );
        const maxTotalBytes = Math.min(
          MAX_ARCHIVE_EXTRACT_BYTES,
          Math.max(1024, Number(args.max_total_bytes) || MAX_ARCHIVE_EXTRACT_BYTES)
        );
        const extracted = await extractArchiveSafely(archiveResolved.absPath, outResolved.absPath, {
          maxEntries,
          maxTotalBytes,
          useWorker: true,
          signal: ctx.signal,
          validateEntry: (entry) => {
            const liveSec = ctx.getSecurity();
            const liveSg = liveSec.secretGuardEnabled !== false;
            const liveShell = Boolean(liveSec.shellEnabled);
            const entryPath = String(entry.path || '').replace(/\\/g, '/');
            const entryRel = path.posix.join(outResolved.relPath.replace(/\\/g, '/'), entryPath);
            const guardOpts = { isWrite: true, shellEnabled: liveShell, enabled: liveSg };
            if (checkSecretGuard(entryRel, guardOpts).blocked || checkSecretGuard(entryPath, guardOpts).blocked) {
              return { blocked: true, reason: `Secret Guard blocked archive entry "${entryPath}".` };
            }
          },
        });
        return {
          ok: true,
          mount: mountName,
          format: extracted.format,
          outputDir: outResolved.relPath,
          entryCount: extracted.entryCount,
          totalBytes: extracted.totalBytes,
          files: extracted.files,
        };
      },
    },
    {
      name: 'archive_list',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description:
        'Safely list entries in a .zip, .tar, .tar.gz, or .tgz archive inside a mounted folder without extracting (with Zip-Slip/Tar-Slip and Secret Guard checks).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Mount name.' },
          archive_path: { type: 'string', description: 'Relative path to the archive inside the mount.' },
          max_entries: { type: 'number', description: 'Optional max entries to return (default: 500, max: 2000).' },
        },
        required: ['mount', 'archive_path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const mountName = String(args.mount || '').trim();
        const archiveResolved = await ctx.mounts.resolvePath({
          mount: mountName,
          path: String(args.archive_path || '').trim(),
        });
        if (sgEnabled && checkSecretGuard(archiveResolved.relPath).blocked) {
          throw new Error('Secret Guard blocked archive_list path.');
        }

        // Reject trailing symlinks and non-regular files before inspecting.
        const mountObj = ctx.mounts?.getMount?.(mountName);
        if (mountObj?.rootPath) {
          const rawCandidate = path.resolve(mountObj.rootPath, String(args.archive_path || '').trim());
          const rawLst = await lstat(rawCandidate).catch(() => null);
          if (rawLst?.isSymbolicLink()) {
            throw new Error(`Archive source must not be a symlink: ${archiveResolved.relPath}`);
          }
        }
        const fh = await open(archiveResolved.absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
        try {
          const st = await fh.stat();
          if (!st.isFile()) {
            throw new Error(`Archive source is not a regular file: ${archiveResolved.relPath}`);
          }
        } finally {
          await fh.close();
        }

        const maxEntries = Math.min(MAX_ARCHIVE_EXTRACT_ENTRIES, Math.max(1, Number(args.max_entries) || 500));
        const inspected = await listArchiveEntries(archiveResolved.absPath, { maxEntries });

        const unsafeEntries = [...inspected.unsafeEntries];
        const entries = inspected.entries.map((entry) => {
          if (!sgEnabled) return entry;
          const entryPath = String(entry.path || '').replace(/\\/g, '/');
          if (checkSecretGuard(entryPath, { enabled: true }).blocked) {
            const reason = `Secret Guard blocked archive entry "${entryPath}".`;
            if (entry.safe) {
              unsafeEntries.push({ path: entryPath, type: entry.type, reason });
            }
            return { ...entry, safe: false, reason };
          }
          return entry;
        });

        return {
          ok: true,
          mount: mountName,
          archivePath: archiveResolved.relPath,
          format: inspected.format,
          entryCount: inspected.entryCount,
          totalUncompressedBytes: inspected.totalUncompressedBytes,
          truncated: inspected.truncated,
          unsafeEntries,
          entries,
        };
      },
    },
  ];
}
