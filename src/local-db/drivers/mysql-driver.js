// @ts-check
import { createHash } from 'node:crypto';
/**
 * Lazy-loaded MySQL driver (`mysql2/promise`) with capped pool (`connectionLimit: 4`),
 * query timeouts, TLS support, and `SET TRANSACTION READ ONLY` + `ROLLBACK`
 * isolation for all read operations.
 */

/** @type {any} */
let mysqlModulePromise = null;

async function loadMysql() {
  if (!mysqlModulePromise) {
    const pkg = 'mysql2/promise';
    mysqlModulePromise = import(pkg).then((m) => m.default ?? m);
  }
  return mysqlModulePromise;
}

/**
 * Overrides the lazy-loaded `mysql2/promise` module in unit tests (pass `null` to reset).
 *
 * @param {any} mod
 */
export function __setMysqlModuleForTest(mod) {
  mysqlModulePromise = mod ? Promise.resolve(mod) : null;
}

/**
 * Builds a `mysql2` pool configuration from a `DbConnection`.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
/** @type {Map<string, { key: string, pool: any }>} */
const mysqlPools = new Map();

/**
 * Validates a MySQL connection string for scheme safety and TLS consistency.
 *
 * @param {string} dsn
 * @param {boolean} requireSsl
 */
export function validateMysqlConnectionString(dsn, requireSsl) {
  let parsed;
  try {
    parsed = new URL(dsn);
  } catch {
    throw new Error('MySQL connectionString is not a valid URL.');
  }
  if (parsed.protocol !== 'mysql:') {
    throw new Error(`Unsupported MySQL connectionString scheme "${parsed.protocol}".`);
  }
  const forbiddenParams = new Set(['multiplestatements', 'localinfile', 'flags']);
  for (const [k, rawVal] of parsed.searchParams.entries()) {
    const key = k.toLowerCase();
    if (forbiddenParams.has(key)) {
      throw new Error(`MySQL connectionString parameter "${k}" is forbidden for security.`);
    }
    if (key === 'ssl' || key === 'sslmode') {
      const val = rawVal.trim().toLowerCase();
      if (val.startsWith('{') || val.includes('rejectunauthorized')) {
        throw new Error(`MySQL connectionString parameter "${k}" must not contain JSON or weaken TLS verification.`);
      }
      if (
        requireSsl &&
        (val === 'false' ||
          val === '0' ||
          val === 'disable' ||
          val === 'disabled' ||
          val === 'skip-verify' ||
          val === 'none' ||
          val === 'preferred')
      ) {
        throw new Error(`connectionString ssl="${rawVal}" conflicts with TLS enabled.`);
      }
    }
  }
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
function buildMysqlConfig(conn) {
  const timeoutMs = Math.max(1000, Math.min(30_000, Math.round(conn.timeoutMs || 10_000)));
  if (conn.secrets?.connectionString) {
    validateMysqlConnectionString(conn.secrets.connectionString, Boolean(conn.ssl));
    return {
      uri: conn.secrets.connectionString,
      connectionLimit: 4,
      connectTimeout: Math.min(timeoutMs, 10_000),
      multipleStatements: false,
      ...(conn.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
    };
  }
  return {
    host: conn.host || '127.0.0.1',
    port: conn.port || 3306,
    database: conn.database || undefined,
    user: conn.username || undefined,
    password: conn.secrets?.password || undefined,
    connectionLimit: 4,
    connectTimeout: Math.min(timeoutMs, 10_000),
    multipleStatements: false,
    ...(conn.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
  };
}

/** @type {Map<string, Promise<any>>} */
const mysqlPoolInflight = new Map();

/**
 * Returns a cached MySQL pool keyed by connection config, closing stale pools on config change.
 * Deduplicates concurrent cold pool creation per connection ID.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
async function getOrCreateMysqlPool(conn) {
  const cfg = buildMysqlConfig(conn);
  const key = createHash('sha256').update(JSON.stringify(cfg)).digest('hex');
  const inflightKey = `${conn.id}:${key}`;
  const existingReady = mysqlPools.get(conn.id);
  if (existingReady && existingReady.key === key) {
    return existingReady.pool;
  }
  const inflight = mysqlPoolInflight.get(inflightKey);
  if (inflight) {
    return inflight;
  }
  const promise = (async () => {
    const mysql = await loadMysql();
    const existing = mysqlPools.get(conn.id);
    if (existing && existing.key === key) {
      return existing.pool;
    }
    if (existing) {
      await existing.pool.end().catch(() => {});
    }
    const pool = mysql.createPool(cfg);
    if (typeof pool.on === 'function') {
      pool.on('error', () => {
        if (mysqlPools.get(conn.id)?.pool === pool) {
          mysqlPools.delete(conn.id);
          void pool.end?.().catch(() => {});
        }
      });
    }
    mysqlPools.set(conn.id, { key, pool });
    return pool;
  })();
  mysqlPoolInflight.set(inflightKey, promise);
  try {
    return await promise;
  } finally {
    if (mysqlPoolInflight.get(inflightKey) === promise) {
      mysqlPoolInflight.delete(inflightKey);
    }
  }
}

/**
 * Closes a single cached MySQL pool by connection ID.
 *
 * @param {string} id
 */
export async function closeMysqlPool(id) {
  const existing = mysqlPools.get(id);
  if (!existing) return;
  mysqlPools.delete(id);
  await existing.pool.end().catch(() => {});
}

/**
 * Closes all cached MySQL pools.
 */
export async function closeMysqlPools() {
  const entries = [...mysqlPools.values()];
  mysqlPools.clear();
  await Promise.all(entries.map((e) => e.pool.end().catch(() => {})));
}

/**
 * @template T
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {(connection: any, timeoutMs: number) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withReadOnlyMysqlClient(conn, fn) {
  const timeoutMs = Math.max(1000, Math.min(30_000, Math.round(conn.timeoutMs || 10_000)));
  const pool = await getOrCreateMysqlPool(conn);
  const connection = await pool.getConnection();
  let dirty = false;
  try {
    await connection.query('SET TRANSACTION READ ONLY');
    await connection.beginTransaction();
    try {
      return await fn(connection, timeoutMs);
    } finally {
      try {
        await connection.rollback();
      } catch {
        dirty = true;
      }
    }
  } finally {
    if (dirty && typeof connection.destroy === 'function') {
      connection.destroy();
    } else {
      connection.release();
    }
  }
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<{ ok: boolean, version: string, latencyMs: number }>}
 */
export async function testMysqlConnection(conn) {
  const t0 = Date.now();
  return withReadOnlyMysqlClient(conn, async (connection, timeoutMs) => {
    const [rows] = await connection.query({ sql: 'SELECT VERSION() AS version', timeout: timeoutMs });
    const ver = String(rows?.[0]?.version ?? 'MySQL');
    return { ok: true, version: `MySQL ${ver}`, latencyMs: Date.now() - t0 };
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<Array<{ schema: string, name: string, type: string }>>}
 */
export async function listMysqlSchemas(conn) {
  return withReadOnlyMysqlClient(conn, async (connection, timeoutMs) => {
    const [rows] = await connection.query({
      sql: `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, TABLE_TYPE AS type
            FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = COALESCE(DATABASE(), TABLE_SCHEMA)
              AND TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
            ORDER BY TABLE_SCHEMA, TABLE_NAME`,
      timeout: timeoutMs,
    });
    return (Array.isArray(rows) ? rows : []).map((/** @type {any} */ r) => ({
      schema: String(r.schema),
      name: String(r.name),
      type: String(r.type).toUpperCase().includes('VIEW') ? 'view' : 'table',
    }));
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} tableName
 * @param {string} [schemaName]
 */
export async function describeMysqlTable(conn, tableName, schemaName) {
  return withReadOnlyMysqlClient(conn, async (connection, timeoutMs) => {
    const targetSchema = schemaName || conn.database || '';
    const [cols] = await connection.query({
      sql: `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = COALESCE(NULLIF(?, ''), DATABASE()) AND TABLE_NAME = ?
            ORDER BY ORDINAL_POSITION`,
      values: [targetSchema, tableName],
      timeout: timeoutMs,
    });
    if (!Array.isArray(cols) || cols.length === 0) {
      throw new Error(`Table or view "${tableName}" not found.`);
    }
    const [idxs] = await connection.query({
      sql: `SELECT DISTINCT INDEX_NAME, NON_UNIQUE
            FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = COALESCE(NULLIF(?, ''), DATABASE()) AND TABLE_NAME = ?
            ORDER BY INDEX_NAME`,
      values: [targetSchema, tableName],
      timeout: timeoutMs,
    });
    return {
      schema: targetSchema || 'default',
      table: tableName,
      columns: cols.map((/** @type {any} */ c) => ({
        name: String(c.COLUMN_NAME),
        type: String(c.COLUMN_TYPE),
        nullable: String(c.IS_NULLABLE).toUpperCase() === 'YES',
        defaultValue: c.COLUMN_DEFAULT ?? null,
        primaryKey: String(c.COLUMN_KEY).toUpperCase() === 'PRI',
      })),
      indexes: (Array.isArray(idxs) ? idxs : []).map((/** @type {any} */ i) => ({
        name: String(i.INDEX_NAME),
        unique: Number(i.NON_UNIQUE ?? 1) === 0,
      })),
    };
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @param {number} maxRows
 * @returns {Promise<{ columns: string[], rows: Array<Record<string, unknown>>, truncated: boolean }>}
 */
export async function queryMysql(conn, sql, params, maxRows) {
  return withReadOnlyMysqlClient(conn, async (connection, timeoutMs) => {
    const cleanSql = sql.trim().replace(/;+\s*$/, '');
    const boundedSql = `SELECT * FROM (${cleanSql}\n) AS _lmcp_q LIMIT ${Math.max(1, Math.round(maxRows)) + 1}`;
    const [rawRows, fields] = await connection.query({
      sql: boundedSql,
      values: Array.isArray(params) ? params : [],
      timeout: timeoutMs,
    });
    const allRows = Array.isArray(rawRows) ? rawRows : [];
    const truncated = allRows.length > maxRows;
    const rows = truncated ? allRows.slice(0, maxRows) : allRows;
    const columns = Array.isArray(fields)
      ? fields.map((/** @type {any} */ f) => String(f.name))
      : rows.length > 0
        ? Object.keys(rows[0])
        : [];
    return { columns, rows, truncated };
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function explainMysql(conn, sql, params) {
  return withReadOnlyMysqlClient(conn, async (connection, timeoutMs) => {
    const [rows] = await connection.query({
      sql: `EXPLAIN ${sql}`,
      values: Array.isArray(params) ? params : [],
      timeout: timeoutMs,
    });
    return Array.isArray(rows) ? rows : [];
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @returns {Promise<{ changes: number, lastInsertRowid: number | string | null }>}
 */
export async function executeMysqlWrite(conn, sql, params) {
  const timeoutMs = Math.max(1000, Math.min(30_000, Math.round(conn.timeoutMs || 10_000)));
  const pool = await getOrCreateMysqlPool(conn);
  const connection = await pool.getConnection();
  let dirty = false;
  try {
    await connection.beginTransaction();
    try {
      const [res] = await connection.query({
        sql,
        values: Array.isArray(params) ? params : [],
        timeout: timeoutMs,
      });
      await connection.commit();
      return {
        changes: Number(res?.affectedRows ?? 0),
        lastInsertRowid: res?.insertId !== undefined && res?.insertId !== 0 ? Number(res.insertId) : null,
      };
    } catch (err) {
      try {
        await connection.rollback();
      } catch {
        dirty = true;
      }
      throw err;
    }
  } finally {
    if (dirty && typeof connection.destroy === 'function') {
      connection.destroy();
    } else {
      connection.release();
    }
  }
}

/**
 * Executes a multi-statement transaction on a single pinned MySQL connection.
 * Always rolls back on `dryRun: true` or error.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {Array<{ sql: string, params?: unknown[], isRead?: boolean }>} statements
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {Promise<{ committed: boolean, dryRun: boolean, statementCount: number, results: Array<{ index: number, changes?: number, rows?: number }> }>}
 */
export async function executeMysqlTransaction(conn, statements, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const timeoutMs = Math.max(1000, Math.min(30_000, Math.round(conn.timeoutMs || 10_000)));
  const pool = await getOrCreateMysqlPool(conn);
  const connection = await pool.getConnection();
  let dirty = false;
  /** @type {Array<{ index: number, changes?: number, rows?: number }>} */
  const results = [];
  try {
    await connection.beginTransaction();
    try {
      for (let i = 0; i < statements.length; i++) {
        const st = statements[i];
        const params = Array.isArray(st.params) ? st.params : [];
        const [res] = await connection.query({
          sql: st.sql,
          values: params,
          timeout: timeoutMs,
        });
        if (st.isRead) {
          results.push({ index: i, rows: Array.isArray(res) ? res.length : 0 });
        } else {
          results.push({ index: i, changes: Number(res?.affectedRows ?? 0) });
        }
      }
      if (dryRun) {
        await connection.rollback();
      } else {
        await connection.commit();
      }
      return { committed: !dryRun, dryRun, statementCount: statements.length, results };
    } catch (err) {
      try {
        await connection.rollback();
      } catch {
        dirty = true;
      }
      throw err;
    }
  } finally {
    if (dirty && typeof connection.destroy === 'function') {
      connection.destroy();
    } else {
      connection.release();
    }
  }
}
