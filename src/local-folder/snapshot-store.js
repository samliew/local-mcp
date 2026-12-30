// @ts-check
import crypto from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { chmodSync, constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const COMPRESSED_PREFIX = 'deflate64:';

/**
 * Compresses snapshot text for SQLite storage.
 *
 * @param {string | null} text
 * @returns {string | null}
 */
function compressSnapshotText(text) {
  if (text === null) return null;
  if (text.length < 256) return text;
  const compressed = zlib.deflateRawSync(Buffer.from(text, 'utf8'));
  if (compressed.length * 4 >= Buffer.byteLength(text, 'utf8') * 3) return text;
  return `${COMPRESSED_PREFIX}${compressed.toString('base64')}`;
}

/**
 * Decompresses snapshot text loaded from SQLite (backwards-compatible with uncompressed rows).
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function decompressSnapshotText(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw);
  if (str.startsWith(COMPRESSED_PREFIX)) {
    return zlib.inflateRawSync(Buffer.from(str.slice(COMPRESSED_PREFIX.length), 'base64')).toString('utf8');
  }
  return str;
}

/**
 * Reads a UTF-8 file safely without following a trailing symlink.
 *
 * @param {string} absPath
 * @returns {Promise<string>}
 */
async function readUtf8NoFollow(absPath) {
  const fh = await open(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Snapshot target is not a regular file: ${absPath}`);
    }
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}

/**
 * @typedef {Object} FileSnapshotRecord
 * @property {string} id
 * @property {string} timestamp
 * @property {string} tool
 * @property {string} mountName
 * @property {string} relPath
 * @property {string} absPath
 * @property {string | null} [movedFromAbs]
 * @property {string | null} [movedFromMountName]
 * @property {boolean} existedBefore
 * @property {string | null} beforeContent
 * @property {string | null} afterContent
 * @property {string | null} afterSha256
 * @property {number} byteSize
 * @property {boolean} reverted
 */

/**
 * Computes SHA-256 hex digest of a string.
 *
 * @param {string} content
 * @returns {string}
 */
function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * In-memory ring buffer of file mutation snapshots enabling 1-Click Undo
 * with conflict detection (verifies current file hash matches `afterSha256` before reverting).
 */
export class SnapshotStore {
  /**
   * @param {{ maxEntries?: number, maxBytes?: number, dbPath?: string | null }} [options]
   */
  constructor(options = {}) {
    this.maxEntries = options.maxEntries ?? 100;
    this.maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
    this.dbPath = options.dbPath ?? null;
    /** @type {FileSnapshotRecord[]} */
    this._entries = [];
    /** @type {Set<string>} */
    this._reverting = new Set();
    /** @type {DatabaseSync | null} */
    this._db = null;

    if (this.dbPath) {
      mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
      this._db = new DatabaseSync(this.dbPath);
      try {
        chmodSync(this.dbPath, 0o600);
      } catch {
        // Ignore on filesystems without POSIX mode bits.
      }
      this._db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS snapshots (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT UNIQUE NOT NULL,
          timestamp TEXT NOT NULL,
          tool TEXT NOT NULL,
          mount_name TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          abs_path TEXT NOT NULL,
          moved_from_abs TEXT,
          moved_from_mount_name TEXT,
          existed_before INTEGER NOT NULL,
          before_content TEXT,
          after_content TEXT,
          after_sha256 TEXT,
          byte_size INTEGER NOT NULL,
          reverted INTEGER NOT NULL DEFAULT 0
        );
      `);
      this._hydrateFromDb();
    }
  }

  /**
   * Loads persisted snapshots from SQLite (newest first) within configured retention limits.
   */
  _hydrateFromDb() {
    if (!this._db) return;
    const rows = /** @type {Array<Record<string, unknown>>} */ (
      this._db
        .prepare(
          `SELECT id, timestamp, tool, mount_name, rel_path, abs_path, moved_from_abs, moved_from_mount_name,
                  existed_before, before_content, after_content, after_sha256, byte_size, reverted
           FROM snapshots ORDER BY seq DESC LIMIT ?`
        )
        .all(this.maxEntries)
    );
    let totalBytes = 0;
    for (const row of rows) {
      const byteSize = Number(row.byte_size) || 0;
      if (this._entries.length >= 1 && totalBytes + byteSize > this.maxBytes) break;
      totalBytes += byteSize;
      this._entries.push({
        id: String(row.id),
        timestamp: String(row.timestamp),
        tool: String(row.tool),
        mountName: String(row.mount_name),
        relPath: String(row.rel_path),
        absPath: String(row.abs_path),
        movedFromAbs: row.moved_from_abs !== null ? String(row.moved_from_abs) : null,
        movedFromMountName: row.moved_from_mount_name !== null ? String(row.moved_from_mount_name) : null,
        existedBefore: Boolean(row.existed_before),
        beforeContent: decompressSnapshotText(row.before_content),
        afterContent: decompressSnapshotText(row.after_content),
        afterSha256: row.after_sha256 !== null ? String(row.after_sha256) : null,
        byteSize,
        reverted: Boolean(row.reverted),
      });
    }
  }

  /**
   * Closes the SQLite database handle if open.
   */
  close() {
    if (this._db) {
      try {
        this._db.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this._db = null;
    }
  }

  /**
   * Records a file mutation snapshot.
   *
   * @param {{
   *   tool: string,
   *   mountName: string,
   *   relPath: string,
   *   absPath: string,
   *   movedFromAbs?: string | null,
   *   movedFromMountName?: string | null,
   *   existedBefore: boolean,
   *   beforeContent: string | null,
   *   afterContent: string | null,
   * }} input
   * @returns {FileSnapshotRecord}
   */
  record(input) {
    const byteSize =
      (input.beforeContent ? Buffer.byteLength(input.beforeContent, 'utf8') : 0) +
      (input.afterContent ? Buffer.byteLength(input.afterContent, 'utf8') : 0);
    /** @type {FileSnapshotRecord} */
    const rec = {
      id: `snap_${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      tool: input.tool,
      mountName: input.mountName,
      relPath: input.relPath,
      absPath: input.absPath,
      movedFromAbs: input.movedFromAbs ?? null,
      movedFromMountName: input.movedFromMountName ?? null,
      existedBefore: input.existedBefore,
      beforeContent: input.beforeContent,
      afterContent: input.afterContent,
      afterSha256: input.afterContent !== null ? sha256(input.afterContent) : null,
      byteSize,
      reverted: false,
    };
    this._entries.unshift(rec);
    if (this._entries.length > this.maxEntries) {
      this._entries.length = this.maxEntries;
    }
    let totalBytes = this._entries.reduce((acc, e) => acc + e.byteSize, 0);
    while (this._entries.length > 1 && totalBytes > this.maxBytes) {
      const removed = this._entries.pop();
      if (removed) totalBytes -= removed.byteSize;
    }
    if (this._db) {
      this._db
        .prepare(
          `INSERT INTO snapshots (
            id, timestamp, tool, mount_name, rel_path, abs_path, moved_from_abs, moved_from_mount_name,
            existed_before, before_content, after_content, after_sha256, byte_size, reverted
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        )
        .run(
          rec.id,
          rec.timestamp,
          rec.tool,
          rec.mountName,
          rec.relPath,
          rec.absPath,
          rec.movedFromAbs ?? null,
          rec.movedFromMountName ?? null,
          rec.existedBefore ? 1 : 0,
          compressSnapshotText(rec.beforeContent),
          compressSnapshotText(rec.afterContent),
          rec.afterSha256,
          rec.byteSize
        );
      const keepIds = this._entries.map((e) => e.id);
      if (keepIds.length > 0) {
        const placeholders = keepIds.map(() => '?').join(', ');
        this._db.prepare(`DELETE FROM snapshots WHERE id NOT IN (${placeholders})`).run(...keepIds);
      }
    }
    return rec;
  }

  /**
   * Clears all recorded snapshots.
   */
  clear() {
    this._entries = [];
    if (this._db) {
      this._db.exec('DELETE FROM snapshots');
    }
  }

  /**
   * Lists recent snapshots (newest first).
   *
   * @param {number} [limit]
   * @returns {FileSnapshotRecord[]}
   */
  list(limit = 50) {
    return this._entries.slice(0, limit);
  }

  /**
   * Finds a snapshot by ID.
   *
   * @param {string} id
   * @returns {FileSnapshotRecord | null}
   */
  get(id) {
    return this._entries.find((e) => e.id === id) ?? null;
  }

  /**
   * Reverts a recorded mutation if the file has not been modified externally since the mutation.
   *
   * @param {string} id
   * @param {{ force?: boolean, verifyPath?: (absPath: string, mountName: string) => Promise<void> }} [options]
   * @returns {Promise<{ ok: true, id: string, action: 'restored' | 'deleted' | 'moved_back' }>}
   */
  async revert(id, options = {}) {
    if (this._reverting.has(id)) {
      throw new Error(`Snapshot "${id}" revert is already in progress.`);
    }
    const rec = this.get(id);
    if (!rec) {
      throw new Error(`Snapshot "${id}" not found.`);
    }
    if (rec.reverted) {
      throw new Error(`Snapshot "${id}" was already reverted.`);
    }

    this._reverting.add(id);
    try {
      if (options.verifyPath) {
        await options.verifyPath(rec.absPath, rec.mountName);
        if (rec.movedFromAbs) {
          await options.verifyPath(rec.movedFromAbs, rec.movedFromMountName || rec.mountName);
        }
      } else {
        for (const p of rec.movedFromAbs ? [rec.absPath, rec.movedFromAbs] : [rec.absPath]) {
          try {
            const lst = await lstat(p);
            if (lst.isSymbolicLink()) {
              throw new Error('Blocked revert on symbolic link.');
            }
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') throw err;
          }
        }
      }

      if (rec.tool === 'move_file' && rec.movedFromAbs) {
        if (!existsSync(rec.absPath)) {
          throw new Error('Conflict: moved destination file no longer exists.');
        }
        if (!options.force && rec.afterSha256 !== null) {
          const current = await readUtf8NoFollow(rec.absPath);
          if (sha256(current) !== rec.afterSha256) {
            throw new Error('Conflict: moved file was modified externally. Pass force=true to revert anyway.');
          }
        }
        if (!options.force && existsSync(rec.movedFromAbs)) {
          throw new Error('Conflict: source path already exists. Pass force=true to overwrite.');
        }
        await mkdir(path.dirname(rec.movedFromAbs), { recursive: true });
        try {
          await rename(rec.absPath, rec.movedFromAbs);
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'EXDEV') {
            await copyFile(rec.absPath, rec.movedFromAbs);
            await unlink(rec.absPath);
          } else {
            throw err;
          }
        }
        rec.reverted = true;
        this._db?.prepare('UPDATE snapshots SET reverted = 1 WHERE id = ?').run(rec.id);
        return { ok: true, id: rec.id, action: 'moved_back' };
      }

      if (rec.existedBefore && rec.beforeContent === null) {
        throw new Error('Cannot revert: original content was not captured (file exceeded 512 KB or was binary).');
      }

      if (!options.force && rec.afterSha256 !== null) {
        if (!existsSync(rec.absPath)) {
          throw new Error('Conflict: file was deleted externally since this edit. Pass force=true to restore anyway.');
        }
        const current = await readUtf8NoFollow(rec.absPath);
        if (sha256(current) !== rec.afterSha256) {
          throw new Error('Conflict: file was modified externally since this edit. Pass force=true to overwrite.');
        }
      } else if (!options.force && rec.afterSha256 === null && rec.existedBefore && existsSync(rec.absPath)) {
        throw new Error('Conflict: file was recreated at this path. Pass force=true to overwrite.');
      }

      if (rec.existedBefore && rec.beforeContent !== null) {
        await mkdir(path.dirname(rec.absPath), { recursive: true });
        const tmpPath = `${rec.absPath}.lmcp-restore-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
          await writeFile(tmpPath, rec.beforeContent, 'utf8');
          await rename(tmpPath, rec.absPath);
        } catch (err) {
          await unlink(tmpPath).catch(() => {});
          throw err;
        }
        rec.reverted = true;
        this._db?.prepare('UPDATE snapshots SET reverted = 1 WHERE id = ?').run(rec.id);
        return { ok: true, id: rec.id, action: 'restored' };
      } else {
        if (existsSync(rec.absPath)) {
          await unlink(rec.absPath);
        }
        rec.reverted = true;
        this._db?.prepare('UPDATE snapshots SET reverted = 1 WHERE id = ?').run(rec.id);
        return { ok: true, id: rec.id, action: 'deleted' };
      }
    } finally {
      this._reverting.delete(id);
    }
  }
}
