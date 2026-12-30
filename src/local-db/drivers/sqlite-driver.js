// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkSecretGuard } from '../../local-folder/secret-guard.js';
import { quoteSqliteIdent } from '../../shared/sql-guard.js';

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
 * Opens a read-only `DatabaseSync` connection with `PRAGMA query_only = ON`.
 *
 * @param {string} filePath
 * @param {number} timeoutMs
 * @returns {DatabaseSync}
 */
function openReadOnlyDb(filePath, timeoutMs) {
  const canonical = resolveSafeSqlitePath(filePath);
  const db = new DatabaseSync(canonical, { readOnly: true });
  db.exec('PRAGMA query_only = ON;');
  const sliceMs = Math.min(SQLITE_SYNC_SLICE_MS, Math.max(50, Math.round(timeoutMs || 10_000)));
  db.exec(`PRAGMA busy_timeout = ${sliceMs};`);
  return db;
}

/**
 * Tests connectivity to a SQLite database file and returns the SQLite version.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<{ ok: boolean, version: string, latencyMs: number }>}
 */
export async function testSqliteConnection(conn) {
  const t0 = Date.now();
  return runWithBusyRetry(conn.timeoutMs, () => {
    const db = openReadOnlyDb(conn.filePath, conn.timeoutMs);
    try {
      const row = /** @type {{ version?: string } | undefined} */ (
        db.prepare('SELECT sqlite_version() AS version').get()
      );
      return {
        ok: true,
        version: `SQLite ${row?.version ?? 'unknown'}`,
        latencyMs: Date.now() - t0,
      };
    } finally {
      db.close();
    }
  });
}

/**
 * Lists tables and views in a SQLite database.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<Array<{ schema: string, name: string, type: string }>>}
 */
export async function listSqliteSchemas(conn) {
  return runWithBusyRetry(conn.timeoutMs, () => {
    const db = openReadOnlyDb(conn.filePath, conn.timeoutMs);
    try {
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
    } finally {
      db.close();
    }
  });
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
  return runWithBusyRetry(conn.timeoutMs, () => {
    const db = openReadOnlyDb(conn.filePath, conn.timeoutMs);
    try {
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
    } finally {
      db.close();
    }
  });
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
  return runWithBusyRetry(conn.timeoutMs, () => {
    const db = openReadOnlyDb(conn.filePath, conn.timeoutMs);
    try {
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
      const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
      return { columns, rows, truncated };
    } finally {
      db.close();
    }
  });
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
  return runWithBusyRetry(conn.timeoutMs, () => {
    const db = openReadOnlyDb(conn.filePath, conn.timeoutMs);
    try {
      const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
      const bound = Array.isArray(params) ? params : [];
      const raw = /** @type {Array<Record<string, unknown>>} */ (stmt.all(.../** @type {any[]} */ (bound)));
      return raw.map((r) => {
        /** @type {Record<string, unknown>} */
        const out = {};
        for (const [k, v] of Object.entries(r)) out[k] = normaliseCell(v);
        return out;
      });
    } finally {
      db.close();
    }
  });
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
