// @ts-check
import crypto from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { chmodSync, constants as fsConstants } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const COMPRESSED_PREFIX = 'deflate64:';
export const DEFAULT_MAX_PENDING_CHECKPOINTS = 50;
export const DEFAULT_MAX_CHECKPOINT_BYTES = 50 * 1024 * 1024;
const MAX_REVERT_READ_BYTES = 10 * 1024 * 1024;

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
 * @param {number} maxOutputLength
 * @returns {string | null}
 */
function decompressSnapshotText(raw, maxOutputLength) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw);
  if (str.startsWith(COMPRESSED_PREFIX)) {
    return zlib
      .inflateRawSync(Buffer.from(str.slice(COMPRESSED_PREFIX.length), 'base64'), {
        maxOutputLength,
      })
      .toString('utf8');
  }
  return str;
}

/**
 * Reads a UTF-8 file safely without following a trailing symlink, enforcing a size cap.
 *
 * @param {string} absPath
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
async function readUtf8NoFollow(absPath, maxBytes = MAX_REVERT_READ_BYTES) {
  const fh = await open(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Snapshot target is not a regular file: ${absPath}`);
    }
    if (st.size > maxBytes) {
      throw new Error(`Snapshot target exceeds max conflict-check size (${maxBytes} bytes): ${absPath}`);
    }
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}

/**
 * Rejects an existing symbolic link at `targetAbsPath`.
 *
 * @param {string} targetAbsPath
 */
async function assertNotSymlink(targetAbsPath) {
  try {
    const lst = await lstat(targetAbsPath);
    if (lst.isSymbolicLink()) {
      throw new Error('Blocked revert on symbolic link.');
    }
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return;
    throw err;
  }
}

/**
 * Streams a regular file from `srcAbs` to `dstAbs` without following symlinks.
 * When `force` is false, opens `dstAbs` directly with `O_CREAT | O_EXCL | O_NOFOLLOW`.
 * When `force` is true, writes to a same-dir exclusive temp file and atomically renames.
 *
 * @param {string} srcAbs
 * @param {string} dstAbs
 * @param {boolean} force
 */
async function copyFileNoFollow(srcAbs, dstAbs, force) {
  const srcFh = await open(srcAbs, fsConstants.O_RDONLY | O_NOFOLLOW);
  const outPath = force ? `${dstAbs}.lmcp-move-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp` : dstAbs;
  /** @type {import('node:fs/promises').FileHandle | undefined} */
  let dstFh;
  let dstCreated = false;
  try {
    const st = await srcFh.stat();
    if (!st.isFile()) {
      throw new Error(`Snapshot source is not a regular file: ${srcAbs}`);
    }
    dstFh = await open(outPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
    dstCreated = true;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await srcFh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await dstFh.write(chunk, offset, bytesRead - offset, null);
        offset += bytesWritten;
      }
    }
    await dstFh.close();
    dstFh = undefined;
    if (force) {
      await assertNotSymlink(dstAbs);
      await rename(outPath, dstAbs);
      dstCreated = false;
    }
  } catch (err) {
    if (dstFh) await dstFh.close().catch(() => {});
    if (dstCreated) await unlink(outPath).catch(() => {});
    throw err;
  } finally {
    await srcFh.close().catch(() => {});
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
 * @property {boolean} [pinned]
 */

/**
 * @typedef {Object} CheckpointFileEntry
 * @property {string} snapshotId
 * @property {string} mount
 * @property {string} path
 * @property {string} tool
 * @property {string} timestamp
 * @property {boolean} existedBefore
 * @property {number} byteSize
 * @property {boolean} reverted
 */

/**
 * @typedef {'pending' | 'accepted' | 'reverted'} CheckpointStatus
 */

/**
 * @typedef {Object} ReviewCheckpointRecord
 * @property {string} checkpointId
 * @property {string} mount
 * @property {string | null} worktreeId
 * @property {string} title
 * @property {string} createdAt
 * @property {CheckpointStatus} status
 * @property {CheckpointFileEntry[]} files
 * @property {number} byteSize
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
   * @param {{
   *   maxEntries?: number,
   *   maxBytes?: number,
   *   maxPendingCheckpoints?: number,
   *   maxCheckpointBytes?: number,
   *   dbPath?: string | null,
   * }} [options]
   */
  constructor(options = {}) {
    this.maxEntries = options.maxEntries ?? 100;
    this.maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
    this.maxPendingCheckpoints = options.maxPendingCheckpoints ?? DEFAULT_MAX_PENDING_CHECKPOINTS;
    this.maxCheckpointBytes = options.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES;
    this.dbPath = options.dbPath ?? null;
    /** @type {FileSnapshotRecord[]} */
    this._entries = [];
    /** @type {Set<string>} */
    this._reverting = new Set();
    /** @type {Set<string>} */
    this._revertingCheckpoints = new Set();
    /** @type {DatabaseSync | null} */
    this._db = null;

    this.open();
  }

  /**
   * Opens (or reopens after `close()`) the SQLite backing store and hydrates recent snapshots.
   */
  open() {
    if (!this.dbPath || this._db) return;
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
        reverted INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS review_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        mount TEXT NOT NULL,
        worktree_id TEXT,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'reverted')),
        files_json TEXT NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Backfill `pinned` column on pre-existing databases.
    const cols = /** @type {Array<{ name?: string }>} */ (this._db.prepare('PRAGMA table_info(snapshots)').all());
    if (!cols.some((c) => c.name === 'pinned')) {
      this._db.exec('ALTER TABLE snapshots ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;');
    }
    this._entries = [];
    this._hydrateFromDb();
  }

  /**
   * Executes a synchronous SQLite callback inside an immediate transaction.
   *
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  _withTransaction(fn) {
    if (!this._db) {
      throw new Error('SQLite database is not open.');
    }
    this._db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this._db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this._db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when connection is already aborted.
      }
      throw err;
    }
  }

  /**
   * Maps a SQLite `snapshots` row into a `FileSnapshotRecord`.
   *
   * @param {Record<string, unknown>} row
   * @returns {FileSnapshotRecord}
   */
  _rowToSnapshot(row) {
    const maxOutputLength = Math.max(this.maxBytes, 1024 * 1024);
    return {
      id: String(row.id),
      timestamp: String(row.timestamp),
      tool: String(row.tool),
      mountName: String(row.mount_name),
      relPath: String(row.rel_path),
      absPath: String(row.abs_path),
      movedFromAbs: row.moved_from_abs !== null ? String(row.moved_from_abs) : null,
      movedFromMountName: row.moved_from_mount_name !== null ? String(row.moved_from_mount_name) : null,
      existedBefore: Boolean(row.existed_before),
      beforeContent: decompressSnapshotText(row.before_content, maxOutputLength),
      afterContent: decompressSnapshotText(row.after_content, maxOutputLength),
      afterSha256: row.after_sha256 !== null ? String(row.after_sha256) : null,
      byteSize: Number(row.byte_size) || 0,
      reverted: Boolean(row.reverted),
      pinned: Boolean(row.pinned),
    };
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
                  existed_before, before_content, after_content, after_sha256, byte_size, reverted, pinned
           FROM snapshots WHERE pinned = 0 ORDER BY seq DESC LIMIT ?`
        )
        .all(this.maxEntries)
    );
    let totalBytes = 0;
    for (const row of rows) {
      const byteSize = Number(row.byte_size) || 0;
      if (this._entries.length >= 1 && totalBytes + byteSize > this.maxBytes) break;
      try {
        const rec = this._rowToSnapshot(row);
        totalBytes += byteSize;
        this._entries.push(rec);
      } catch (err) {
        console.warn(
          `[snapshot-store] skipped corrupt snapshot row "${String(row.id ?? '')}": ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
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
      const db = this._db;
      const keepIds = this._entries.map((e) => e.id);
      this._withTransaction(() => {
        db.prepare(
          `INSERT INTO snapshots (
            id, timestamp, tool, mount_name, rel_path, abs_path, moved_from_abs, moved_from_mount_name,
            existed_before, before_content, after_content, after_sha256, byte_size, reverted
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        ).run(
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
        if (keepIds.length > 0 && keepIds.length <= 900) {
          const placeholders = keepIds.map(() => '?').join(', ');
          db.prepare(`DELETE FROM snapshots WHERE pinned = 0 AND id NOT IN (${placeholders})`).run(...keepIds);
        } else if (keepIds.length > 900) {
          const keepSet = new Set(keepIds);
          const allRows = /** @type {Array<{ id: string }>} */ (
            db.prepare('SELECT id FROM snapshots WHERE pinned = 0').all()
          );
          const toDelete = allRows.map((r) => r.id).filter((id) => !keepSet.has(id));
          for (let i = 0; i < toDelete.length; i += 500) {
            const batch = toDelete.slice(i, i + 500);
            const placeholders = batch.map(() => '?').join(', ');
            db.prepare(`DELETE FROM snapshots WHERE pinned = 0 AND id IN (${placeholders})`).run(...batch);
          }
        }
      });
    }
    return rec;
  }

  /**
   * Clears recorded non-pinned Undo snapshots. By default preserves pinned checkpoint rows in SQLite.
   *
   * @param {{ preservePinned?: boolean }} [options]
   */
  clear(options = {}) {
    const preservePinned = options.preservePinned ?? true;
    this._entries = [];
    if (this._db) {
      if (preservePinned) {
        this._db.exec('DELETE FROM snapshots WHERE pinned = 0');
      } else {
        this._db.exec('DELETE FROM snapshots; DELETE FROM review_checkpoints;');
      }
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
   * Finds a snapshot by ID (checks in-memory ring buffer first, then SQLite for pinned checkpoint rows).
   *
   * @param {string} id
   * @returns {FileSnapshotRecord | null}
   */
  get(id) {
    const inMem = this._entries.find((e) => e.id === id);
    if (inMem) return inMem;
    if (!this._db) return null;
    const row = /** @type {Record<string, unknown> | undefined} */ (
      this._db
        .prepare(
          `SELECT id, timestamp, tool, mount_name, rel_path, abs_path, moved_from_abs, moved_from_mount_name,
                  existed_before, before_content, after_content, after_sha256, byte_size, reverted, pinned
           FROM snapshots WHERE id = ?`
        )
        .get(id)
    );
    return row ? this._rowToSnapshot(row) : null;
  }

  /**
   * Returns current pinned checkpoint storage metrics.
   *
   * @returns {{ pendingCheckpoints: number, pinnedSnapshots: number, pinnedBytes: number }}
   */
  getPinnedStats() {
    if (!this._db) {
      return { pendingCheckpoints: 0, pinnedSnapshots: 0, pinnedBytes: 0 };
    }
    const pendingRow = /** @type {{ cnt?: number } | undefined} */ (
      this._db.prepare("SELECT COUNT(*) AS cnt FROM review_checkpoints WHERE status = 'pending'").get()
    );
    const snapRow = /** @type {{ cnt?: number, bytes?: number } | undefined} */ (
      this._db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_size), 0) AS bytes FROM snapshots WHERE pinned = 1')
        .get()
    );
    return {
      pendingCheckpoints: Number(pendingRow?.cnt ?? 0),
      pinnedSnapshots: Number(snapRow?.cnt ?? 0),
      pinnedBytes: Number(snapRow?.bytes ?? 0),
    };
  }

  /**
   * Unpins any snapshot IDs that are no longer referenced by a pending checkpoint.
   *
   * @param {string[]} candidateIds
   * @param {boolean} [deferMemorySync]
   * @returns {string[]}
   */
  _unpinUnreferenced(candidateIds, deferMemorySync = false) {
    if (!this._db || candidateIds.length === 0) return [];
    const pendingRows = /** @type {Array<{ files_json: string }>} */ (
      this._db.prepare("SELECT files_json FROM review_checkpoints WHERE status = 'pending'").all()
    );
    /** @type {Set<string>} */
    const stillReferenced = new Set();
    for (const row of pendingRows) {
      try {
        const files = /** @type {CheckpointFileEntry[]} */ (JSON.parse(row.files_json));
        for (const f of files) {
          if (f?.snapshotId) stillReferenced.add(f.snapshotId);
        }
      } catch {
        // Ignore malformed historical rows.
      }
    }
    const toUnpin = candidateIds.filter((id) => !stillReferenced.has(id));
    if (toUnpin.length === 0) return [];
    const placeholders = toUnpin.map(() => '?').join(', ');
    this._db.prepare(`UPDATE snapshots SET pinned = 0 WHERE id IN (${placeholders})`).run(...toUnpin);
    if (!deferMemorySync) {
      this._markUnpinnedInMemory(toUnpin);
    }
    return toUnpin;
  }

  /**
   * @param {string[]} ids
   */
  _markUnpinnedInMemory(ids) {
    if (ids.length === 0) return;
    const unpinnedSet = new Set(ids);
    for (const entry of this._entries) {
      if (unpinnedSet.has(entry.id)) {
        entry.pinned = false;
      }
    }
  }

  /**
   * Creates a persisted review checkpoint pinning the referenced snapshot IDs in SQLite only.
   *
   * @param {{ mount: string, title: string, snapshotIds: string[], worktreeId?: string | null }} input
   * @returns {ReviewCheckpointRecord}
   */
  createCheckpoint(input) {
    if (!this._db) {
      throw new Error('Review checkpoints require a SQLite-backed SnapshotStore (dbPath).');
    }
    const db = this._db;
    const mount = String(input.mount || '').trim();
    const title = String(input.title || '').trim();
    if (!mount) throw new Error('Checkpoint mount is required.');
    if (!title) throw new Error('Checkpoint title is required.');
    const uniqueIds = [...new Set((input.snapshotIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      throw new Error('Checkpoint requires at least one snapshot_id.');
    }

    const checkpointId = `ckpt_${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const worktreeId = input.worktreeId ? String(input.worktreeId).trim() : null;

    const { files, checkpointBytes } = this._withTransaction(() => {
      const stats = this.getPinnedStats();
      if (stats.pendingCheckpoints >= this.maxPendingCheckpoints) {
        throw new Error(
          `Checkpoint quota exceeded: max ${this.maxPendingCheckpoints} pending checkpoints reached. Accept or revert an existing checkpoint first.`
        );
      }

      /** @type {CheckpointFileEntry[]} */
      const collectedFiles = [];
      let totalBytes = 0;
      let newlyPinnedBytes = 0;
      for (const snapId of uniqueIds) {
        const rec = this.get(snapId);
        if (!rec) {
          throw new Error(`Snapshot "${snapId}" not found.`);
        }
        if (rec.mountName !== mount) {
          throw new Error(`Snapshot "${snapId}" belongs to mount "${rec.mountName}", not "${mount}".`);
        }
        totalBytes += rec.byteSize;
        if (!rec.pinned) {
          newlyPinnedBytes += rec.byteSize;
        }
        collectedFiles.push({
          snapshotId: rec.id,
          mount: rec.mountName,
          path: rec.relPath,
          tool: rec.tool,
          timestamp: rec.timestamp,
          existedBefore: rec.existedBefore,
          byteSize: rec.byteSize,
          reverted: rec.reverted,
        });
      }

      if (stats.pinnedBytes + newlyPinnedBytes > this.maxCheckpointBytes) {
        throw new Error(
          `Checkpoint storage quota exceeded (${Math.round(this.maxCheckpointBytes / (1024 * 1024))} MB limit). Accept or revert pending checkpoints first.`
        );
      }

      const placeholders = uniqueIds.map(() => '?').join(', ');
      db.prepare(`UPDATE snapshots SET pinned = 1 WHERE id IN (${placeholders})`).run(...uniqueIds);
      db.prepare(
        `INSERT INTO review_checkpoints (checkpoint_id, mount, worktree_id, title, created_at, status, files_json, byte_size)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
      ).run(checkpointId, mount, worktreeId, title, createdAt, JSON.stringify(collectedFiles), totalBytes);

      return { files: collectedFiles, checkpointBytes: totalBytes };
    });

    // Update in-memory flags only after the SQLite transaction commits.
    const uniqueSet = new Set(uniqueIds);
    for (const entry of this._entries) {
      if (uniqueSet.has(entry.id)) entry.pinned = true;
    }

    return {
      checkpointId,
      mount,
      worktreeId,
      title,
      createdAt,
      status: 'pending',
      files,
      byteSize: checkpointBytes,
    };
  }

  /**
   * Lists persisted review checkpoints (newest first).
   *
   * @param {{ mount?: string, status?: CheckpointStatus, limit?: number }} [filters]
   * @returns {ReviewCheckpointRecord[]}
   */
  listCheckpoints(filters = {}) {
    if (!this._db) return [];
    const limit = Math.min(200, Math.max(1, Number(filters.limit) || 50));
    /** @type {string[]} */
    const clauses = [];
    /** @type {Array<string | number>} */
    const params = [];
    if (filters.mount) {
      clauses.push('mount = ?');
      params.push(filters.mount);
    }
    if (filters.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = /** @type {Array<Record<string, unknown>>} */ (
      this._db
        .prepare(
          `SELECT checkpoint_id, mount, worktree_id, title, created_at, status, files_json, byte_size
           FROM review_checkpoints ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`
        )
        .all(...params, limit)
    );
    return rows.map((row) => this._rowToCheckpoint(row));
  }

  /**
   * Finds a persisted review checkpoint by ID.
   *
   * @param {string} checkpointId
   * @returns {ReviewCheckpointRecord | null}
   */
  getCheckpoint(checkpointId) {
    if (!this._db) return null;
    const row = /** @type {Record<string, unknown> | undefined} */ (
      this._db
        .prepare(
          `SELECT checkpoint_id, mount, worktree_id, title, created_at, status, files_json, byte_size
           FROM review_checkpoints WHERE checkpoint_id = ?`
        )
        .get(checkpointId)
    );
    return row ? this._rowToCheckpoint(row) : null;
  }

  /**
   * @param {Record<string, unknown>} row
   * @returns {ReviewCheckpointRecord}
   */
  _rowToCheckpoint(row) {
    /** @type {CheckpointFileEntry[]} */
    let files = [];
    try {
      const parsed = JSON.parse(String(row.files_json || '[]'));
      if (Array.isArray(parsed)) files = parsed;
    } catch {
      files = [];
    }
    return {
      checkpointId: String(row.checkpoint_id),
      mount: String(row.mount),
      worktreeId: row.worktree_id !== null ? String(row.worktree_id) : null,
      title: String(row.title),
      createdAt: String(row.created_at),
      status: /** @type {CheckpointStatus} */ (String(row.status)),
      files,
      byteSize: Number(row.byte_size) || 0,
    };
  }

  /**
   * Marks a checkpoint accepted without modifying files on disk.
   *
   * @param {string} checkpointId
   * @returns {ReviewCheckpointRecord}
   */
  acceptCheckpoint(checkpointId) {
    if (!this._db) throw new Error('Review checkpoints require a SQLite-backed SnapshotStore.');
    const db = this._db;
    const { ckpt, unpinned } = this._withTransaction(() => {
      const existing = this.getCheckpoint(checkpointId);
      if (!existing) throw new Error(`Checkpoint "${checkpointId}" not found.`);
      if (existing.status !== 'pending') {
        throw new Error(`Checkpoint "${checkpointId}" is already ${existing.status}.`);
      }
      const res = db
        .prepare("UPDATE review_checkpoints SET status = 'accepted' WHERE checkpoint_id = ? AND status = 'pending'")
        .run(checkpointId);
      if (Number(res.changes) !== 1) {
        throw new Error(`Checkpoint "${checkpointId}" is no longer pending.`);
      }
      const ids = this._unpinUnreferenced(
        existing.files.map((f) => f.snapshotId),
        true
      );
      return { ckpt: existing, unpinned: ids };
    });
    this._markUnpinnedInMemory(unpinned);
    return { ...ckpt, status: 'accepted' };
  }

  /**
   * Reverts all snapshots in a pending checkpoint in **newest-first** order so repeated
   * edits to the same file pass SHA-256 conflict checks cleanly.
   *
   * @param {string} checkpointId
   * @param {{ force?: boolean, verifyPath?: (absPath: string, mountName: string) => Promise<void> }} [options]
   * @returns {Promise<{
   *   ok: true,
   *   checkpointId: string,
   *   status: 'reverted',
   *   reverted: Array<{ id: string, action: string }>,
   * }>}
   */
  async revertCheckpoint(checkpointId, options = {}) {
    if (!this._db) throw new Error('Review checkpoints require a SQLite-backed SnapshotStore.');
    if (this._revertingCheckpoints.has(checkpointId)) {
      throw new Error(`Checkpoint "${checkpointId}" revert is already in progress.`);
    }
    const ckpt = this.getCheckpoint(checkpointId);
    if (!ckpt) throw new Error(`Checkpoint "${checkpointId}" not found.`);
    if (ckpt.status !== 'pending') {
      throw new Error(`Checkpoint "${checkpointId}" is already ${ckpt.status}.`);
    }

    this._revertingCheckpoints.add(checkpointId);
    try {
      const snapIds = [...new Set(ckpt.files.map((f) => f.snapshotId))];
      const placeholders = snapIds.map(() => '?').join(', ');
      const orderedRows = /** @type {Array<{ id: string, seq: number }>} */ (
        this._db
          .prepare(`SELECT id, seq FROM snapshots WHERE id IN (${placeholders}) ORDER BY seq DESC`)
          .all(...snapIds)
      );
      if (orderedRows.length !== snapIds.length) {
        const present = new Set(orderedRows.map((r) => r.id));
        const missing = snapIds.filter((id) => !present.has(id));
        throw new Error(`Snapshot(s) referenced by checkpoint "${checkpointId}" are missing: ${missing.join(', ')}.`);
      }
      const orderedIds = orderedRows.map((r) => r.id);

      /** @type {Array<{ id: string, action: string }>} */
      const reverted = [];
      for (const snapId of orderedIds) {
        const rec = this.get(snapId);
        if (!rec) {
          throw new Error(`Snapshot "${snapId}" referenced by checkpoint "${checkpointId}" is missing.`);
        }
        if (rec.reverted) continue;
        const res = await this.revert(snapId, options);
        reverted.push({ id: res.id, action: res.action });
      }

      const db = this._db;
      if (!db) throw new Error('Review checkpoints require a SQLite-backed SnapshotStore.');
      const unpinned = this._withTransaction(() => {
        const res = db
          .prepare("UPDATE review_checkpoints SET status = 'reverted' WHERE checkpoint_id = ? AND status = 'pending'")
          .run(checkpointId);
        if (Number(res.changes) !== 1) {
          throw new Error(`Checkpoint "${checkpointId}" is no longer pending.`);
        }
        return this._unpinUnreferenced(snapIds, true);
      });
      this._markUnpinnedInMemory(unpinned);
      return {
        ok: true,
        checkpointId,
        status: 'reverted',
        reverted,
      };
    } finally {
      this._revertingCheckpoints.delete(checkpointId);
    }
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
          await assertNotSymlink(p);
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
        await mkdir(path.dirname(rec.movedFromAbs), { recursive: true });
        if (!options.force) {
          // Use link()+unlink() so POSIX never silently overwrites a concurrently created target.
          try {
            await link(rec.absPath, rec.movedFromAbs);
            await unlink(rec.absPath);
          } catch (err) {
            const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
            if (code === 'EEXIST') {
              throw new Error('Conflict: source path already exists. Pass force=true to overwrite.');
            }
            if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
              await copyFileNoFollow(rec.absPath, rec.movedFromAbs, false);
              await unlink(rec.absPath);
            } else {
              throw err;
            }
          }
        } else {
          await assertNotSymlink(rec.movedFromAbs);
          try {
            await rename(rec.absPath, rec.movedFromAbs);
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'EXDEV') {
              await copyFileNoFollow(rec.absPath, rec.movedFromAbs, true);
              await unlink(rec.absPath);
            } else {
              throw err;
            }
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
        /** @type {import('node:fs/promises').FileHandle | undefined} */
        let fh;
        try {
          fh = await open(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
          await fh.writeFile(rec.beforeContent, 'utf8');
          await fh.close();
          fh = undefined;
          await assertNotSymlink(rec.absPath);
          await rename(tmpPath, rec.absPath);
        } catch (err) {
          if (fh) await fh.close().catch(() => {});
          await unlink(tmpPath).catch(() => {});
          throw err;
        }
        rec.reverted = true;
        this._db?.prepare('UPDATE snapshots SET reverted = 1 WHERE id = ?').run(rec.id);
        return { ok: true, id: rec.id, action: 'restored' };
      } else {
        if (existsSync(rec.absPath)) {
          await assertNotSymlink(rec.absPath);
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
