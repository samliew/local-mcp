// @ts-check
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {Object} FileSnapshotRecord
 * @property {string} id
 * @property {string} timestamp
 * @property {string} tool
 * @property {string} mountName
 * @property {string} relPath
 * @property {string} absPath
 * @property {boolean} existedBefore
 * @property {string | null} beforeContent
 * @property {string | null} afterContent
 * @property {string | null} afterSha256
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
   * @param {{ maxEntries?: number }} [options]
   */
  constructor(options = {}) {
    this.maxEntries = options.maxEntries ?? 200;
    /** @type {FileSnapshotRecord[]} */
    this._entries = [];
  }

  /**
   * Records a file mutation snapshot.
   *
   * @param {{
   *   tool: string,
   *   mountName: string,
   *   relPath: string,
   *   absPath: string,
   *   existedBefore: boolean,
   *   beforeContent: string | null,
   *   afterContent: string | null,
   * }} input
   * @returns {FileSnapshotRecord}
   */
  record(input) {
    /** @type {FileSnapshotRecord} */
    const rec = {
      id: `snap_${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      tool: input.tool,
      mountName: input.mountName,
      relPath: input.relPath,
      absPath: input.absPath,
      existedBefore: input.existedBefore,
      beforeContent: input.beforeContent,
      afterContent: input.afterContent,
      afterSha256: input.afterContent !== null ? sha256(input.afterContent) : null,
      reverted: false,
    };
    this._entries.unshift(rec);
    if (this._entries.length > this.maxEntries) {
      this._entries.length = this.maxEntries;
    }
    return rec;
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
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ ok: true, id: string, action: 'restored' | 'deleted' }>}
   */
  async revert(id, options = {}) {
    const rec = this.get(id);
    if (!rec) {
      throw new Error(`Snapshot "${id}" not found.`);
    }
    if (rec.reverted) {
      throw new Error(`Snapshot "${id}" was already reverted.`);
    }

    if (!options.force && rec.afterSha256 !== null) {
      if (!existsSync(rec.absPath)) {
        throw new Error('Conflict: file was deleted externally since this edit. Pass force=true to restore anyway.');
      }
      const current = await readFile(rec.absPath, 'utf8');
      if (sha256(current) !== rec.afterSha256) {
        throw new Error('Conflict: file was modified externally since this edit. Pass force=true to overwrite.');
      }
    }

    if (rec.existedBefore && rec.beforeContent !== null) {
      await mkdir(path.dirname(rec.absPath), { recursive: true });
      await writeFile(rec.absPath, rec.beforeContent, 'utf8');
      rec.reverted = true;
      return { ok: true, id: rec.id, action: 'restored' };
    } else {
      if (existsSync(rec.absPath)) {
        await unlink(rec.absPath);
      }
      rec.reverted = true;
      return { ok: true, id: rec.id, action: 'deleted' };
    }
  }
}
