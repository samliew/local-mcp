// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { LRUCache } from 'lru-cache';
import { DatabaseSync } from 'node:sqlite';
import { checkSecretGuard } from '../../local-folder/secret-guard.js';
import { quoteSqliteIdent } from '../../shared/sql-guard.js';

/** @type {LRUCache<string, { db: DatabaseSync, mtimeMs: number, size: number }>} */
const readOnlyHandleCache = new LRUCache({
  max: 16,
  ttl: 15_000,
  dispose: (entry) => {
    try {
      entry.db.close();
    } catch {
      // Ignore close error on evicted handle.
    }
  },
});

/**
 * Invalidates and closes any cached read-only SQLite handle for `filePath`.
 *
 * @param {string} filePath
 */
export function invalidateSqliteHandle(filePath) {
  let canonical = String(filePath || '').trim();
  if (!canonical) return;
  try {
    canonical = fs.realpathSync.native(canonical);
  } catch {
    // Use raw path as fallback key.
  }
  readOnlyHandleCache.delete(canonical);
}

/**
 * Closes all cached read-only SQLite handles (called on pool shutdown / Windows file cleanup).
 */
export function closeSqliteHandles() {
  readOnlyHandleCache.clear();
}

/**
 * Resolves and validates a SQLite file path using canonical `realpathSync.native`
 * and `SecretGuard` before opening the database.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function resolveSafeSqlitePath(filePath) {
  const trimmed = String(filePath || '').trim();
  if (!trimmed) {
    throw new Error('SQLite connection is missing filePath.');
  }
  const canonical = fs.realpathSync.native(trimmed);
  const st = fs.statSync(canonical);
  if (!st.isFile()) {
    throw new Error(`SQLite path "${path.basename(canonical)}" is not a regular file.`);
  }
  if (checkSecretGuard(canonical).blocked) {
    throw new Error(`Access denied: "${path.basename(canonical)}" is blocked by SecretGuard.`);
  }
  return canonical;
}

/**
 * Normalises a SQLite cell value to a JSON-safe scalar.
 *
 * @param {unknown} val
 * @returns {unknown}
 */
function normaliseCell(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') {
    const n = Number(val);
    return Number.isSafeInteger(n) ? n : val.toString();
  }
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return `<BLOB ${val.byteLength} bytes>`;
  }
  return val;
}

const SQLITE_SYNC_SLICE_MS = 250;

/**
 * Checks whether an error indicates SQLite lock contention (`SQLITE_BUSY` / locked database).
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isSqliteBusyError(err) {
  const code = /** @type {{ code?: string, errstr?: string }} */ (err)?.code || '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return code === 'ERR_SQLITE_ERROR' && /database(?: table)? is locked|SQLITE_BUSY/i.test(msg);
}

/**
 * Runs a short synchronous SQLite operation with bounded per-attempt `busy_timeout`
 * and async retry yields so lock contention never stalls the Node.js event loop for seconds.
 *
 * @template T
 * @param {number | undefined} timeoutMs
 * @param {() => T} fn
 * @returns {Promise<T>}
 */
export async function runWithBusyRetry(timeoutMs, fn) {
  const budgetMs = Math.max(SQLITE_SYNC_SLICE_MS, Math.min(30_000, Math.round(timeoutMs || 10_000)));
  const deadline = Date.now() + budgetMs;
  while (true) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyError(err) || Date.now() >= deadline) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/**
 * Acquires a cached read-only `DatabaseSync` handle validated against `mtimeMs`/`size`
 * with `PRAGMA query_only = ON`, invoking `fn(db)`.
 *
 * @template T
 * @param {string} filePath
 * @param {number} timeoutMs
 * @param {(db: DatabaseSync) => T} fn
 * @returns {T}
 */
function withReadOnlyDb(filePath, timeoutMs, fn) {
  const canonical = resolveSafeSqlitePath(filePath);
  const st = fs.statSync(canonical);
  let entry = readOnlyHandleCache.get(canonical);
  if (entry && (entry.mtimeMs !== st.mtimeMs || entry.size !== st.size)) {
    readOnlyHandleCache.delete(canonical);
    entry = undefined;
  }
  if (!entry) {
    const db = new DatabaseSync(canonical, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
    entry = { db, mtimeMs: st.mtimeMs, size: st.size };
    readOnlyHandleCache.set(canonical, entry);
  }
  const sliceMs = Math.min(SQLITE_SYNC_SLICE_MS, Math.max(50, Math.round(timeoutMs || 10_000)));
  try {
    entry.db.exec(`PRAGMA busy_timeout = ${sliceMs};`);
    return fn(entry.db);
  } catch (err) {
    // Evict handle on error so stale/closed handles never poison the cache.
    if (!isSqliteBusyError(err)) {
      readOnlyHandleCache.delete(canonical);
    }
    throw err;
  }
}

/**
 * Tests connectivity to a SQLite database file and returns the SQLite version.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<{ ok: boolean, version: string, latencyMs: number }>}
 */
export async function testSqliteConnection(conn) {
  const t0 = Date.now();
  return runWithBusyRetry(conn.timeoutMs, () =>
    withReadOnlyDb(conn.filePath, conn.timeoutMs, (db) => {
      const row = /** @type {{ version?: string } | undefined} */ (
        db.prepare('SELECT sqlite_version() AS version').get()
      );
      return {
        ok: true,
        version: `SQLite ${row?.version ?? 'unknown'}`,
        latencyMs: Date.now() - t0,
      };
    })
  );
}

/**
 * Lists tables and views in a SQLite database.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<Array<{ schema: string, name: string, type: string }>>}
 */
export async function listSqliteSchemas(conn) {
  return runWithBusyRetry(conn.timeoutMs, () =>
    withReadOnlyDb(conn.filePath, conn.timeoutMs, (db) => {
      const rows = /** @type {Array<{ name: string, type: string }>} */ (
        db
          .prepare(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
          )
          .all()
      );
      return rows.map((r) => ({
        schema: 'main',
        name: String(r.name),
        type: String(r.type),
      }));
    })
  );
}

/**
 * Describes columns and indexes for a SQLite table or view.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} tableName
 * @returns {Promise<{
 *   schema: string,
 *   table: string,
 *   columns: Array<{ name: string, type: string, nullable: boolean, defaultValue: unknown, primaryKey: boolean }>,
 *   indexes: Array<{ name: string, unique: boolean }>,
 * }>}
 */
export async function describeSqliteTable(conn, tableName) {
  return runWithBusyRetry(conn.timeoutMs, () =>
    withReadOnlyDb(conn.filePath, conn.timeoutMs, (db) => {
      const exists = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
        .get(tableName);
      if (!exists) {
        throw new Error(`Table or view "${tableName}" not found.`);
      }
      const quoted = quoteSqliteIdent(tableName);
      const cols = /** @type {Array<Record<string, unknown>>} */ (db.prepare(`PRAGMA table_info(${quoted})`).all());
      const idxs = /** @type {Array<Record<string, unknown>>} */ (db.prepare(`PRAGMA index_list(${quoted})`).all());
      return {
        schema: 'main',
        table: tableName,
        columns: cols.map((c) => ({
          name: String(c.name ?? ''),
          type: String(c.type ?? ''),
          nullable: Number(c.notnull ?? 0) === 0,
          defaultValue: c.dflt_value ?? null,
          primaryKey: Number(c.pk ?? 0) > 0,
        })),
        indexes: idxs.map((i) => ({
          name: String(i.name ?? ''),
          unique: Number(i.unique ?? 0) === 1,
        })),
      };
    })
  );
}

/**
 * Executes a validated read-only SQL query against a SQLite database.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @param {number} maxRows
 * @returns {Promise<{ columns: string[], rows: Array<Record<string, unknown>>, truncated: boolean }>}
 */
export async function querySqlite(conn, sql, params, maxRows) {
  return runWithBusyRetry(conn.timeoutMs, () =>
    withReadOnlyDb(conn.filePath, conn.timeoutMs, (db) => {
      const stmt = db.prepare(sql);
      const bound = Array.isArray(params) ? params : [];
      /** @type {Array<Record<string, unknown>>} */
      const rows = [];
      let truncated = false;
      const iter = stmt.iterate(.../** @type {any[]} */ (bound));
      for (const rawRow of iter) {
        if (rows.length >= maxRows) {
          truncated = true;
          break;
        }
        /** @type {Record<string, unknown>} */
        const obj = {};
        for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (rawRow))) {
          obj[k] = normaliseCell(v);
        }
        rows.push(obj);
      }
      let columns = rows.length > 0 ? Object.keys(rows[0]) : [];
      if (columns.length === 0 && typeof stmt.columns === 'function') {
        try {
          columns = stmt
            .columns()
            .map((c) => String(c.name ?? ''))
            .filter(Boolean);
        } catch {
          columns = [];
        }
      }
      return { columns, rows, truncated };
    })
  );
}

/**
 * Runs `EXPLAIN QUERY PLAN` on a validated read-only SQLite query.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function explainSqlite(conn, sql, params) {
  return runWithBusyRetry(conn.timeoutMs, () =>
    withReadOnlyDb(conn.filePath, conn.timeoutMs, (db) => {
      const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
      const bound = Array.isArray(params) ? params : [];
      const raw = /** @type {Array<Record<string, unknown>>} */ (stmt.all(.../** @type {any[]} */ (bound)));
      return raw.map((r) => {
        /** @type {Record<string, unknown>} */
        const out = {};
        for (const [k, v] of Object.entries(r)) out[k] = normaliseCell(v);
        return out;
      });
    })
  );
}

/**
 * Executes an operator-approved write statement inside a transaction on SQLite.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @returns {Promise<{ changes: number, lastInsertRowid: number | string | null }>}
 */
export async function executeSqliteWrite(conn, sql, params) {
  return runWithBusyRetry(conn.timeoutMs, () => {
    const canonical = resolveSafeSqlitePath(conn.filePath);
    invalidateSqliteHandle(canonical);
    const db = new DatabaseSync(canonical);
    try {
      const sliceMs = Math.min(SQLITE_SYNC_SLICE_MS, Math.max(50, Math.round(conn.timeoutMs || 10_000)));
      db.exec(`PRAGMA busy_timeout = ${sliceMs};`);
      db.exec('BEGIN IMMEDIATE;');
      try {
        const stmt = db.prepare(sql);
        const bound = Array.isArray(params) ? params : [];
        const res = stmt.run(.../** @type {any[]} */ (bound));
        db.exec('COMMIT;');
        const rowid =
          res.lastInsertRowid === undefined || res.lastInsertRowid === null
            ? null
            : typeof res.lastInsertRowid === 'bigint'
              ? Number.isSafeInteger(Number(res.lastInsertRowid))
                ? Number(res.lastInsertRowid)
                : res.lastInsertRowid.toString()
              : Number(res.lastInsertRowid);
        return {
          changes: Number(res.changes ?? 0),
          lastInsertRowid: rowid,
        };
      } catch (err) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    } finally {
      db.close();
    }
  });
}
