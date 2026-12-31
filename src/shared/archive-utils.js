// @ts-check
/**
 * Cross-platform safe archive inspection and extraction for `local-download`.
 *
 * - `.zip`: Zero-dependency pure-JS Central Directory reader & streaming extractor
 *   (`node:fs` + `node:zlib.inflateRaw` + `node:zlib.crc32`) — works identically on
 *   Windows, Linux (where GNU `tar` does not support `.zip`), and macOS.
 * - `.tar`, `.tar.gz`, `.tgz`: Invokes OS `tar` (`shell: false`, `windowsHide: true`)
 *   with verbose listing (`-tvf` / `-tvzf`) parsed across GNU tar and BSD `bsdtar`.
 *
 * Enforces pre-extraction Zip-Slip / Tar-Slip path checks, rejects symlinks, hardlinks,
 * device nodes, FIFOs, encrypted entries, and enforces entry-count & uncompressed byte caps.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { killProcessTree } from './force-stop.js';
import { runCpuTask } from './worker-pool.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_ARCHIVE_ENTRIES = 2_000;
export const DEFAULT_MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_INSPECT_MAX_RETURNED_ENTRIES = 500;
const TAR_EXEC_TIMEOUT_MS = 60_000;
const TAR_MAX_BUFFER = 16 * 1024 * 1024;

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;
const ZIP_MAX_EOCD_SEARCH = 65_535 + 22;

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * @typedef {'zip' | 'tar' | 'tar.gz'} ArchiveFormat
 */

/**
 * @typedef {'file' | 'directory' | 'symlink' | 'hardlink' | 'special'} ArchiveEntryType
 */

/**
 * @typedef {Object} ArchiveEntryInfo
 * @property {string} path
 * @property {ArchiveEntryType} type
 * @property {number} size
 * @property {boolean} safe
 * @property {string | null} [reason]
 */

/**
 * @typedef {Object} ArchiveInspectionResult
 * @property {ArchiveFormat} format
 * @property {number} entryCount
 * @property {number} totalUncompressedBytes
 * @property {boolean} truncated
 * @property {Array<{ path: string, type: ArchiveEntryType, reason: string }>} unsafeEntries
 * @property {ArchiveEntryInfo[]} entries
 */

/**
 * @typedef {Object} ZipCentralEntry
 * @property {string} rawName
 * @property {string} normalizedPath
 * @property {ArchiveEntryType} type
 * @property {number} compressionMethod
 * @property {number} flags
 * @property {number} crc32
 * @property {number} compressedSize
 * @property {number} uncompressedSize
 * @property {number} localHeaderOffset
 * @property {number} unixMode
 * @property {boolean} safe
 * @property {string | null} reason
 */

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, env?: NodeJS.ProcessEnv }
 * ) => Promise<{ stdout: string, stderr: string }>} ArchiveExecFileFn
 */

/** @type {ArchiveExecFileFn} */
const defaultExecFile = (file, args, options) =>
  execFileAsync(file, args, { ...options, encoding: 'utf8' }).then((res) => ({
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  }));

/**
 * Detects supported archive format from filename extension.
 *
 * @param {string} archivePath
 * @returns {ArchiveFormat | null}
 */
export function detectArchiveFormat(archivePath) {
  const lower = String(archivePath ?? '')
    .trim()
    .toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar')) return 'tar';
  return null;
}

/**
 * Validates an archive member path against Zip-Slip / Tar-Slip traversal,
 * absolute paths, Windows drive letters, UNC paths, NUL/control characters,
 * and Windows reserved device names.
 *
 * @param {string} rawPath
 * @returns {{ safe: true, normalized: string } | { safe: false, normalized: string, reason: string }}
 */
export function validateArchiveEntryPath(rawPath) {
  const raw = String(rawPath ?? '');
  let hasCtrl = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127) {
      hasCtrl = true;
      break;
    }
  }
  if (!raw || hasCtrl) {
    return { safe: false, normalized: raw, reason: 'Archive entry path contains empty or control characters.' };
  }
  if (raw.length > 1024) {
    return { safe: false, normalized: raw.slice(0, 128), reason: 'Archive entry path exceeds 1024 characters.' };
  }
  if (raw.startsWith('/') || raw.startsWith('\\')) {
    return { safe: false, normalized: raw, reason: `Absolute archive entry path "${raw}" is blocked.` };
  }
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) {
    return { safe: false, normalized: raw, reason: `Drive or UNC archive entry path "${raw}" is blocked.` };
  }

  // Strip leading "./" prefixes used by GNU/BSD tar when archiving directories.
  let unified = raw.replace(/\\/g, '/');
  while (unified.startsWith('./')) {
    unified = unified.slice(2);
  }
  const withoutTrailingSlash = unified.replace(/\/+$/, '');
  if (!withoutTrailingSlash || withoutTrailingSlash === '.') {
    return { safe: true, normalized: '' };
  }

  const segments = withoutTrailingSlash.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { safe: true, normalized: '' };
  }

  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return {
        safe: false,
        normalized: withoutTrailingSlash,
        reason: `Path traversal segment in "${raw}" is blocked.`,
      };
    }
    if (seg.includes(':')) {
      return { safe: false, normalized: withoutTrailingSlash, reason: `Colon/ADS character in "${raw}" is blocked.` };
    }
    if (/[. ]$/.test(seg)) {
      return {
        safe: false,
        normalized: withoutTrailingSlash,
        reason: `Trailing dot or space in "${seg}" ("${raw}") is blocked.`,
      };
    }
    if (WINDOWS_RESERVED_RE.test(seg)) {
      return {
        safe: false,
        normalized: withoutTrailingSlash,
        reason: `Windows reserved device name "${seg}" in "${raw}" is blocked.`,
      };
    }
  }

  return { safe: true, normalized: segments.join('/') };
}

/**
 * Parses a single line of verbose `tar -tvf` / `tar -tvzf` output across GNU tar and BSD `bsdtar`.
 *
 * @param {string} line
 * @returns {{ type: ArchiveEntryType, size: number, rawPath: string, parseError?: string } | null}
 */
export function parseTarVerboseLine(line) {
  const trimmed = line.replace(/\r$/, '');
  if (!trimmed.trim()) return null;

  const modeChar = trimmed[0];
  /** @type {ArchiveEntryType} */
  let type;
  if (modeChar === '-') {
    type = 'file';
  } else if (modeChar === 'd') {
    type = 'directory';
  } else if (modeChar === 'l') {
    type = 'symlink';
  } else if (modeChar === 'h') {
    type = 'hardlink';
  } else if (modeChar === 'b' || modeChar === 'c' || modeChar === 'p' || modeChar === 's') {
    type = 'special';
  } else {
    return {
      type: 'special',
      size: 0,
      rawPath: trimmed.slice(0, 120),
      parseError: `Unrecognised tar mode line: "${trimmed.slice(0, 80)}"`,
    };
  }

  // GNU tar: "-rwxr-xr-x user/group  12345 2026-12-15 06:00 path/to/file"
  const gnuMatch =
    /^[a-zA-Z-][rwxstST-]{9}[.+@]?\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/.exec(trimmed);
  // BSD tar (macOS / Windows bsdtar): "-rwxr-xr-x  0 user group  12345 Dec 15 06:00 path" or "15 Dec  2026 path"
  const bsdMatch =
    /^[a-zA-Z-][rwxstST-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(?:[A-Za-z]{3}\s+\d{1,2}|\d{1,2}\s+[A-Za-z]{3})\s+(?:\d{2}:\d{2}|\d{4})\s+(.+)$/.exec(
      trimmed
    );
  // Device nodes may show "major, minor" instead of a single byte size; treat as special (already flagged unsafe).
  const deviceMatch =
    /^[bcps][rwxstST-]{9}[.+@]?\s+\S+(?:\s+\S+){0,2}\s+\d+,\s*\d+\s+(?:\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?|(?:[A-Za-z]{3}\s+\d{1,2}|\d{1,2}\s+[A-Za-z]{3})\s+(?:\d{2}:\d{2}|\d{4}))\s+(.+)$/.exec(
      trimmed
    );

  /** @type {number} */
  let size;
  /** @type {string} */
  let rawName;
  if (gnuMatch) {
    size = Number(gnuMatch[1]);
    rawName = gnuMatch[2];
  } else if (bsdMatch) {
    size = Number(bsdMatch[1]);
    rawName = bsdMatch[2];
  } else if (deviceMatch) {
    size = 0;
    rawName = deviceMatch[1];
  } else {
    return {
      type: 'special',
      size: 0,
      rawPath: trimmed.slice(0, 120),
      parseError: `Unable to parse verbose tar entry: "${trimmed.slice(0, 80)}"`,
    };
  }

  if (!Number.isSafeInteger(size) || size < 0) {
    return {
      type: 'special',
      size: 0,
      rawPath: rawName,
      parseError: `Invalid uncompressed size for tar entry "${rawName}".`,
    };
  }

  if (type === 'symlink') {
    const arrowIdx = rawName.indexOf(' -> ');
    if (arrowIdx !== -1) rawName = rawName.slice(0, arrowIdx);
  } else if (type === 'hardlink') {
    const linkIdx = rawName.indexOf(' link to ');
    if (linkIdx !== -1) rawName = rawName.slice(0, linkIdx);
  }

  return { type, size, rawPath: rawName };
}

/**
 * Reads the ZIP Central Directory entries from `archivePath` without extracting any bytes.
 *
 * @param {string} archivePath
 * @returns {Promise<ZipCentralEntry[]>}
 */
async function readZipCentralDirectory(archivePath) {
  const fh = await open(archivePath, 'r');
  try {
    const st = await fh.stat();
    const fileSize = st.size;
    if (fileSize < 22) {
      throw new Error('Invalid ZIP archive: file is smaller than 22-byte EOCD minimum.');
    }

    const tailLen = Math.min(fileSize, ZIP_MAX_EOCD_SEARCH);
    const tailOffset = fileSize - tailLen;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const { bytesRead } = await fh.read(tailBuf, 0, tailLen, tailOffset);
    const tail = tailBuf.subarray(0, bytesRead);

    let eocdPos = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === ZIP_EOCD_SIG) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tail.length) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos === -1) {
      throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
    }

    let entryCount = tail.readUInt16LE(eocdPos + 10);
    let cdSize = tail.readUInt32LE(eocdPos + 12);
    let cdOffset = tail.readUInt32LE(eocdPos + 16);

    // Handle ZIP64 EOCD if any standard field is saturated.
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorPos = eocdPos - 20;
      if (locatorPos >= 0 && tail.readUInt32LE(locatorPos) === ZIP64_EOCD_LOCATOR_SIG) {
        const zip64OffsetBig = tail.readBigUInt64LE(locatorPos + 8);
        const zip64Offset = Number(zip64OffsetBig);
        if (!Number.isSafeInteger(zip64Offset) || zip64Offset < 0 || zip64Offset + 56 > fileSize) {
          throw new Error('Invalid ZIP64 archive: EOCD offset out of bounds.');
        }
        const z64Buf = Buffer.allocUnsafe(56);
        await fh.read(z64Buf, 0, 56, zip64Offset);
        if (z64Buf.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
          throw new Error('Invalid ZIP64 archive: EOCD signature mismatch.');
        }
        entryCount = Number(z64Buf.readBigUInt64LE(32));
        cdSize = Number(z64Buf.readBigUInt64LE(40));
        cdOffset = Number(z64Buf.readBigUInt64LE(48));
      }
    }

    if (
      !Number.isSafeInteger(cdOffset) ||
      !Number.isSafeInteger(cdSize) ||
      cdOffset < 0 ||
      cdSize < 0 ||
      cdOffset + cdSize > fileSize
    ) {
      throw new Error('Invalid ZIP archive: Central Directory range exceeds file size.');
    }

    if (cdSize > 64 * 1024 * 1024) {
      throw new Error('ZIP Central Directory exceeds 64 MiB safety limit.');
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    if (cdSize > 0) {
      let readTotal = 0;
      while (readTotal < cdSize) {
        const chunk = await fh.read(cdBuf, readTotal, cdSize - readTotal, cdOffset + readTotal);
        if (chunk.bytesRead === 0) break;
        readTotal += chunk.bytesRead;
      }
      if (readTotal !== cdSize) {
        throw new Error('Invalid ZIP archive: truncated Central Directory.');
      }
    }

    /** @type {ZipCentralEntry[]} */
    const entries = [];
    let pos = 0;
    while (pos + 46 <= cdBuf.length) {
      if (cdBuf.readUInt32LE(pos) !== ZIP_CD_SIG) {
        throw new Error(`Invalid ZIP archive: bad Central Directory header signature at offset ${pos}.`);
      }
      const flags = cdBuf.readUInt16LE(pos + 8);
      const compressionMethod = cdBuf.readUInt16LE(pos + 10);
      const crc32 = cdBuf.readUInt32LE(pos + 16);
      let compressedSize = cdBuf.readUInt32LE(pos + 20);
      let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const fileNameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttrs = cdBuf.readUInt32LE(pos + 38);
      let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

      const headerEnd = pos + 46 + fileNameLen + extraLen + commentLen;
      if (headerEnd > cdBuf.length) {
        throw new Error('Invalid ZIP archive: Central Directory entry extends past directory end.');
      }

      const nameBuf = cdBuf.subarray(pos + 46, pos + 46 + fileNameLen);
      const rawName = nameBuf.toString('utf8');
      const extraBuf = cdBuf.subarray(pos + 46 + fileNameLen, pos + 46 + fileNameLen + extraLen);

      // Parse ZIP64 extra field (0x0001) when any 32-bit field is saturated.
      if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        let ep = 0;
        while (ep + 4 <= extraBuf.length) {
          const headerId = extraBuf.readUInt16LE(ep);
          const dataSize = extraBuf.readUInt16LE(ep + 2);
          ep += 4;
          if (ep + dataSize > extraBuf.length) break;
          if (headerId === 0x0001) {
            let fieldPos = ep;
            if (uncompressedSize === 0xffffffff && fieldPos + 8 <= ep + dataSize) {
              uncompressedSize = Number(extraBuf.readBigUInt64LE(fieldPos));
              fieldPos += 8;
            }
            if (compressedSize === 0xffffffff && fieldPos + 8 <= ep + dataSize) {
              compressedSize = Number(extraBuf.readBigUInt64LE(fieldPos));
              fieldPos += 8;
            }
            if (localHeaderOffset === 0xffffffff && fieldPos + 8 <= ep + dataSize) {
              localHeaderOffset = Number(extraBuf.readBigUInt64LE(fieldPos));
            }
            break;
          }
          ep += dataSize;
        }
      }

      const unixMode = (externalAttrs >>> 16) & 0xffff;
      const unixType = unixMode & 0o170000;
      /** @type {ArchiveEntryType} */
      let type = 'file';
      if (unixType === 0o120000) {
        type = 'symlink';
      } else if (unixType === 0o060000 || unixType === 0o020000 || unixType === 0o010000 || unixType === 0o140000) {
        type = 'special';
      } else if (unixType === 0o040000 || rawName.endsWith('/') || rawName.endsWith('\\')) {
        type = 'directory';
      }

      const pathCheck = validateArchiveEntryPath(rawName);
      let safe = pathCheck.safe;
      /** @type {string | null} */
      let reason = pathCheck.safe ? null : pathCheck.reason;

      if (safe && type === 'symlink') {
        safe = false;
        reason = `Symlink entry "${rawName}" is blocked.`;
      } else if (safe && type === 'special') {
        safe = false;
        reason = `Special file entry "${rawName}" is blocked.`;
      } else if (safe && (flags & 0x0001) !== 0) {
        safe = false;
        reason = `Encrypted ZIP entry "${rawName}" is not supported.`;
      } else if (safe && type === 'file' && compressionMethod !== 0 && compressionMethod !== 8) {
        safe = false;
        reason = `Unsupported ZIP compression method (${compressionMethod}) on "${rawName}".`;
      } else if (
        safe &&
        (!Number.isSafeInteger(uncompressedSize) ||
          uncompressedSize < 0 ||
          !Number.isSafeInteger(compressedSize) ||
          compressedSize < 0 ||
          !Number.isSafeInteger(localHeaderOffset) ||
          localHeaderOffset < 0)
      ) {
        safe = false;
        reason = `Invalid ZIP size or offset metadata on "${rawName}".`;
      }

      entries.push({
        rawName,
        normalizedPath: pathCheck.normalized,
        type,
        compressionMethod,
        flags,
        crc32,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        unixMode,
        safe,
        reason,
      });

      pos = headerEnd;
    }

    if (entries.length !== entryCount) {
      throw new Error(`Invalid ZIP archive: EOCD declared ${entryCount} entries, found ${entries.length}.`);
    }

    return entries;
  } finally {
    await fh.close();
  }
}

/**
 * Inspects a `.zip`, `.tar`, `.tar.gz`, or `.tgz` archive without extracting any files.
 * Validates every entry against Zip-Slip / Tar-Slip traversal, symlinks, hardlinks,
 * and special file nodes, and sums total uncompressed bytes.
 *
 * @param {string} archivePath
 * @param {{
 *   execFileFn?: ArchiveExecFileFn,
 *   maxEntries?: number,
 * }} [options]
 * @returns {Promise<ArchiveInspectionResult>}
 */
export async function listArchiveEntries(archivePath, options = {}) {
  const format = detectArchiveFormat(archivePath);
  if (!format) {
    throw new Error(
      `Unsupported archive format for "${path.basename(archivePath)}". Supported: .zip, .tar, .tar.gz, .tgz.`
    );
  }

  const maxReturned = Math.max(1, options.maxEntries ?? DEFAULT_INSPECT_MAX_RETURNED_ENTRIES);
  /** @type {ArchiveEntryInfo[]} */
  const entries = [];
  /** @type {Array<{ path: string, type: ArchiveEntryType, reason: string }>} */
  const unsafeEntries = [];
  let entryCount = 0;
  let totalUncompressedBytes = 0;

  if (format === 'zip') {
    const zipEntries = await readZipCentralDirectory(archivePath);
    for (const ze of zipEntries) {
      // Skip bare root "." directory entries.
      if (ze.safe && ze.type === 'directory' && ze.normalizedPath === '') continue;
      entryCount++;
      totalUncompressedBytes += ze.uncompressedSize;
      if (!ze.safe) {
        unsafeEntries.push({
          path: ze.rawName,
          type: ze.type,
          reason: ze.reason ?? 'Unsafe archive entry.',
        });
      }
      if (entries.length < maxReturned) {
        entries.push({
          path: ze.safe ? ze.normalizedPath : ze.rawName,
          type: ze.type,
          size: ze.uncompressedSize,
          safe: ze.safe,
          ...(ze.reason ? { reason: ze.reason } : {}),
        });
      }
    }
  } else {
    const execFn = options.execFileFn ?? defaultExecFile;
    const listFlag = format === 'tar.gz' ? '-tvzf' : '-tvf';
    const listArgs = [listFlag, path.resolve(archivePath)];
    if (process.platform === 'linux') listArgs.push('--force-local');
    const { stdout } = await execFn('tar', listArgs, {
      timeout: TAR_EXEC_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: TAR_MAX_BUFFER,
      env: { ...process.env, LC_ALL: 'C' },
    });
    for (const line of stdout.split('\n')) {
      const parsed = parseTarVerboseLine(line);
      if (!parsed) continue;
      const pathCheck = validateArchiveEntryPath(parsed.rawPath);
      if (pathCheck.safe && parsed.type === 'directory' && pathCheck.normalized === '' && !parsed.parseError) {
        continue;
      }
      entryCount++;
      totalUncompressedBytes += parsed.size;

      let safe = pathCheck.safe && !parsed.parseError;
      /** @type {string | null} */
      let reason = parsed.parseError ?? (pathCheck.safe ? null : pathCheck.reason);

      if (safe && (parsed.type === 'symlink' || parsed.type === 'hardlink' || parsed.type === 'special')) {
        safe = false;
        reason = `Non-regular archive entry (${parsed.type}) "${parsed.rawPath}" is blocked.`;
      }

      if (!safe) {
        unsafeEntries.push({
          path: parsed.rawPath,
          type: parsed.type,
          reason: reason ?? 'Unsafe tar entry.',
        });
      }
      if (entries.length < maxReturned) {
        entries.push({
          path: safe ? pathCheck.normalized : parsed.rawPath,
          type: parsed.type,
          size: parsed.size,
          safe,
          ...(reason ? { reason } : {}),
        });
      }
    }
  }

  return {
    format,
    entryCount,
    totalUncompressedBytes,
    truncated: entryCount > entries.length,
    unsafeEntries,
    entries,
  };
}

/**
 * Verifies that a target path stays strictly inside `rootRealPath`.
 *
 * @param {string} rootRealPath
 * @param {string} candidatePath
 * @returns {boolean}
 */
function isWithinRoot(rootRealPath, candidatePath) {
  const normRoot = process.platform === 'win32' ? rootRealPath.toLowerCase() : rootRealPath;
  const normCand = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  if (normCand === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCand.startsWith(prefix);
}

/**
 * Walks an extracted staging directory to verify no symlinks, no path escapes,
 * and total on-disk bytes remain within `maxTotalBytes`.
 *
 * @param {string} stagingDir
 * @param {number} maxTotalBytes
 * @param {((entry: ArchiveEntryInfo) => { blocked: boolean, reason?: string } | void)} [validateEntry]
 * @returns {Promise<{ files: string[], totalBytes: number }>}
 */
async function verifyExtractedTree(stagingDir, maxTotalBytes, validateEntry) {
  const stagingReal = await realpath(stagingDir);
  /** @type {string[]} */
  const files = [];
  let totalBytes = 0;

  /**
   * @param {string} dir
   * @param {string} relPrefix
   */
  async function walk(dir, relPrefix) {
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      const full = path.join(dir, d.name);
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const lst = await lstat(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`Archive extraction blocked: unexpected symlink "${rel}" found.`);
      }
      const real = await realpath(full);
      if (!isWithinRoot(stagingReal, real)) {
        throw new Error(`Archive extraction blocked: "${rel}" resolved outside staging directory.`);
      }
      if (lst.isDirectory()) {
        await walk(full, rel);
      } else if (lst.isFile()) {
        totalBytes += lst.size;
        if (totalBytes > maxTotalBytes) {
          throw new Error(`Archive extraction aborted: extracted bytes exceed ${maxTotalBytes} byte limit.`);
        }
        if (validateEntry) {
          const check = validateEntry({ path: rel, type: 'file', size: lst.size, safe: true });
          if (check && check.blocked) {
            throw new Error(
              `Archive extraction blocked after unpack: ${check.reason || `entry "${rel}" failed validation.`}`
            );
          }
        }
        files.push(rel);
      } else {
        throw new Error(`Archive extraction blocked: non-regular node "${rel}" found.`);
      }
    }
  }

  await walk(stagingDir, '');
  return { files, totalBytes };
}

/**
 * Extracts a verified ZIP archive into `stagingDir` using pure JS + streaming `zlib.createInflateRaw`
 * with hard per-entry and cumulative byte caps plus CRC-32 validation.
 *
 * @param {string} archivePath
 * @param {string} stagingDir
 * @param {number} maxTotalBytes
 * @returns {Promise<void>}
 */
export async function extractZipToStaging(archivePath, stagingDir, maxTotalBytes) {
  const zipEntries = await readZipCentralDirectory(archivePath);
  const stagingReal = await realpath(stagingDir);
  const archiveStat = await stat(archivePath);
  const fh = await open(archivePath, 'r');
  let cumulativeBytes = 0;

  try {
    for (const entry of zipEntries) {
      if (!entry.safe) {
        throw new Error(entry.reason ?? `Unsafe ZIP entry "${entry.rawName}".`);
      }
      if (!entry.normalizedPath) continue;

      const targetPath = path.resolve(stagingReal, ...entry.normalizedPath.split('/'));
      if (!isWithinRoot(stagingReal, targetPath)) {
        throw new Error(`ZIP entry "${entry.rawName}" escapes staging root.`);
      }

      if (entry.type === 'directory') {
        await mkdir(targetPath, { recursive: true });
        continue;
      }

      const parentDir = path.dirname(targetPath);
      await mkdir(parentDir, { recursive: true });
      const parentReal = await realpath(parentDir);
      if (!isWithinRoot(stagingReal, parentReal)) {
        throw new Error(`ZIP entry parent "${entry.rawName}" escapes staging root.`);
      }

      // Read Local File Header (30 bytes minimum) to compute exact compressed data offset.
      if (entry.localHeaderOffset + 30 > archiveStat.size) {
        throw new Error(`ZIP local header out of bounds for "${entry.rawName}".`);
      }
      const lfh = Buffer.allocUnsafe(30);
      await fh.read(lfh, 0, 30, entry.localHeaderOffset);
      if (lfh.readUInt32LE(0) !== ZIP_LFH_SIG) {
        throw new Error(`ZIP local header signature mismatch for "${entry.rawName}".`);
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataEnd > archiveStat.size) {
        throw new Error(`ZIP compressed payload out of bounds for "${entry.rawName}".`);
      }

      if (entry.compressedSize === 0) {
        if (entry.uncompressedSize !== 0) {
          throw new Error(`ZIP entry "${entry.rawName}" claims non-zero size with empty payload.`);
        }
        const emptyHandle = await open(targetPath, 'w', 0o644);
        await emptyHandle.close();
      } else {
        if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
          throw new Error(`Unsupported ZIP compression method (${entry.compressionMethod}) on "${entry.rawName}".`);
        }
        const readStream = createReadStream(archivePath, { start: dataStart, end: dataEnd - 1 });
        const writeStream = createWriteStream(targetPath, { mode: 0o644 });
        let entryBytes = 0;
        let runningCrc = 0;

        const guardTransform = new Transform({
          transform(chunk, _encoding, callback) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            entryBytes += buf.length;
            cumulativeBytes += buf.length;
            if (entryBytes > entry.uncompressedSize) {
              callback(new Error(`ZIP bomb detected: "${entry.rawName}" expanded beyond declared size.`));
              return;
            }
            if (cumulativeBytes > maxTotalBytes) {
              callback(new Error(`ZIP extraction aborted: exceeded ${maxTotalBytes} byte uncompressed limit.`));
              return;
            }
            runningCrc = zlib.crc32(buf, runningCrc);
            callback(null, buf);
          },
        });

        try {
          if (entry.compressionMethod === 0) {
            await pipeline(readStream, guardTransform, writeStream);
          } else {
            const inflate = zlib.createInflateRaw();
            await pipeline(readStream, inflate, guardTransform, writeStream);
          }
        } catch (err) {
          if (!writeStream.closed) {
            writeStream.destroy();
            await new Promise((resolve) => {
              const t = setTimeout(() => resolve(undefined), 1500);
              writeStream.once('close', () => {
                clearTimeout(t);
                resolve(undefined);
              });
            });
          }
          throw err;
        }

        if (entryBytes !== entry.uncompressedSize) {
          throw new Error(
            `ZIP entry "${entry.rawName}" size mismatch (declared ${entry.uncompressedSize}, got ${entryBytes}).`
          );
        }
        if (runningCrc >>> 0 !== entry.crc32 >>> 0) {
          throw new Error(`ZIP CRC-32 mismatch on "${entry.rawName}".`);
        }
      }

      // Preserve only safe POSIX execute bit (never setuid/setgid/sticky).
      if (process.platform !== 'win32' && (entry.unixMode & 0o111) !== 0) {
        await chmod(targetPath, 0o755);
      }
    }
  } finally {
    await fh.close();
  }
}

/**
 * Safely inspects and extracts a `.zip`, `.tar`, `.tar.gz`, or `.tgz` archive into `destDir`.
 * Refuses extraction before touching disk if any traversal, symlink, hardlink, special node,
 * entry-count cap, or uncompressed byte-size cap is violated.
 *
 * @param {string} archivePath
 * @param {string} destDir
 * @param {{
 *   execFileFn?: ArchiveExecFileFn,
 *   maxEntries?: number,
 *   maxTotalBytes?: number,
 *   signal?: AbortSignal,
 *   useWorker?: boolean,
 *   validateEntry?: (entry: ArchiveEntryInfo) => { blocked: boolean, reason?: string } | void,
 * }} [options]
 * @returns {Promise<{ format: ArchiveFormat, destDir: string, entryCount: number, totalBytes: number, files: string[] }>}
 */
export async function extractArchiveSafely(archivePath, destDir, options = {}) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;

  // 1. Pre-extraction audit (touches zero destination files on failure).
  const inspection = await listArchiveEntries(archivePath, {
    execFileFn: options.execFileFn,
    maxEntries: options.validateEntry ? maxEntries : Math.min(maxEntries, DEFAULT_INSPECT_MAX_RETURNED_ENTRIES),
  });

  if (inspection.unsafeEntries.length > 0) {
    const first = inspection.unsafeEntries[0];
    throw new Error(`Archive rejected before extraction: ${first.reason}`);
  }
  if (inspection.entryCount > maxEntries) {
    throw new Error(
      `Archive rejected before extraction: ${inspection.entryCount} entries exceeds limit (${maxEntries}).`
    );
  }
  if (inspection.totalUncompressedBytes > maxTotalBytes) {
    throw new Error(
      `Archive rejected before extraction: declared uncompressed size (${inspection.totalUncompressedBytes} bytes) exceeds limit (${maxTotalBytes} bytes).`
    );
  }
  if (options.validateEntry) {
    for (const entry of inspection.entries) {
      if (entry.type === 'directory') continue;
      const check = options.validateEntry(entry);
      if (check && check.blocked) {
        throw new Error(
          `Archive rejected before extraction: ${check.reason || `entry "${entry.path}" failed validation.`}`
        );
      }
    }
  }

  // 2. Extract into isolated staging folder inside destDir so partial failures never pollute destDir.
  const resolvedDest = path.resolve(destDir);
  await mkdir(resolvedDest, { recursive: true });
  const stagingDir = path.join(
    resolvedDest,
    `.extract-staging-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  );
  await mkdir(stagingDir, { recursive: true });

  try {
    if (inspection.format === 'zip') {
      if (options.useWorker === false) {
        await extractZipToStaging(archivePath, stagingDir, maxTotalBytes);
      } else {
        await runCpuTask('extractZip', { archivePath, stagingDir, maxTotalBytes }, { signal: options.signal });
      }
    } else if (!options.execFileFn && inspection.format === 'tar.gz') {
      const tarArgs = ['-xf', '-', '-C', stagingDir];
      if (process.platform === 'linux') {
        tarArgs.push('--force-local');
      }
      if (process.platform !== 'win32') {
        tarArgs.push('--no-same-owner', '--no-same-permissions');
      }
      const streamByteLimit = maxTotalBytes + Math.min(maxTotalBytes, 64 * 1024 * 1024);
      await new Promise((resolve, reject) => {
        const child = spawn('tar', tarArgs, {
          windowsHide: true,
          stdio: ['pipe', 'ignore', 'pipe'],
          env: { ...process.env, LC_ALL: 'C' },
        });
        const src = createReadStream(path.resolve(archivePath));
        const gunzip = zlib.createGunzip({ maxOutputLength: streamByteLimit });
        let streamedBytes = 0;
        let stderr = '';
        let settled = false;
        const onAbort = () => fail(new Error('Archive extraction aborted.'));
        const fail = (/** @type {Error} */ err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          src.destroy();
          gunzip.destroy();
          if (typeof child.pid === 'number' && child.pid > 0) {
            void killProcessTree(child.pid).catch(() => {
              try {
                child.kill();
              } catch {
                // Ignore if already exited.
              }
            });
          } else {
            child.kill();
          }
          reject(err);
        };
        const timer = setTimeout(() => fail(new Error('tar extraction timed out.')), TAR_EXEC_TIMEOUT_MS);
        timer.unref?.();
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });
        child.stderr?.on('data', (d) => {
          if (stderr.length < 2048) stderr += String(d);
        });
        gunzip.on('data', (chunk) => {
          streamedBytes += chunk.length;
          if (streamedBytes > streamByteLimit) {
            fail(new Error(`Archive decompressed stream exceeds ${maxTotalBytes} byte cap.`));
          }
        });
        src.on('error', fail);
        gunzip.on('error', fail);
        child.on('error', fail);
        child.stdin?.on('error', () => {
          // Ignore EPIPE when child exits early; close handler reports exit status.
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          if (code === 0) resolve(undefined);
          else reject(new Error(`tar exited with code ${code}: ${stderr.trim()}`));
        });
        src.pipe(gunzip).pipe(child.stdin);
      });
    } else {
      const execFn = options.execFileFn ?? defaultExecFile;
      const extractFlag = inspection.format === 'tar.gz' ? '-xzf' : '-xf';
      const args = [extractFlag, path.resolve(archivePath), '-C', stagingDir];
      if (process.platform === 'linux') {
        args.push('--force-local');
      }
      if (process.platform !== 'win32') {
        args.push('--no-same-owner', '--no-same-permissions');
      }
      await execFn('tar', args, {
        timeout: TAR_EXEC_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: TAR_MAX_BUFFER,
        env: { ...process.env, LC_ALL: 'C' },
      });
    }

    // 3. Post-extraction tree verification (zero symlinks, zero escapes, actual bytes <= cap).
    const verified = await verifyExtractedTree(stagingDir, maxTotalBytes, options.validateEntry);

    // 4. Merge staged entries into destDir without wiping unrelated files in existing subdirectories.
    const mergeDir = async (/** @type {string} */ srcDir, /** @type {string} */ dstDir) => {
      await mkdir(dstDir, { recursive: true });
      const entries = await readdir(srcDir, { withFileTypes: true });
      for (const entry of entries) {
        const src = path.join(srcDir, entry.name);
        const dst = path.join(dstDir, entry.name);
        if (entry.isDirectory()) {
          const dstInfo = await lstat(dst).catch(() => null);
          if (dstInfo && !dstInfo.isDirectory()) {
            await rm(dst, { recursive: true, force: true });
          }
          await mergeDir(src, dst);
        } else {
          await rm(dst, { recursive: true, force: true });
          await rename(src, dst);
        }
      }
    };
    await mergeDir(stagingDir, resolvedDest);

    return {
      format: inspection.format,
      destDir: resolvedDest,
      entryCount: inspection.entryCount,
      totalBytes: verified.totalBytes,
      files: verified.files,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
