// @ts-check
import { DatabaseSync } from 'node:sqlite';
import { computeCredentialFingerprint, isDbAuthFailureError } from '../../shared/auth-cooldown.js';
import {
  classifySql,
  extractSqlIdentifiers,
  FORBIDDEN_READ_FUNCTIONS,
  lexSql,
  validateReadOnlySql,
} from '../../shared/sql-guard.js';
import {
  closeDuckDbPool,
  closeDuckDbPools,
  describeDuckDbTable,
  executeDuckDbTransaction,
  executeDuckDbWrite,
  explainDuckDb,
  listDuckDbSchemas,
  queryDuckDb,
  testDuckDbConnection,
} from './duckdb-driver.js';
import {
  classifyRedisCommand,
  closeRedisPool,
  closeRedisPools,
  executeRedisCommand,
  scanRedisKeys,
  testRedisConnection,
} from './redis-driver.js';
import {
  closeMysqlPool,
  closeMysqlPools,
  describeMysqlTable,
  executeMysqlTransaction,
  executeMysqlWrite,
  explainMysql,
  listMysqlSchemas,
  queryMysql,
  testMysqlConnection,
} from './mysql-driver.js';
import {
  closePostgresPool,
  closePostgresPools,
  describePostgresTable,
  executePostgresTransaction,
  executePostgresWrite,
  explainPostgres,
  listPostgresSchemas,
  queryPostgres,
  testPostgresConnection,
} from './postgres-driver.js';
import {
  closeSqliteHandles,
  describeSqliteTable,
  executeSqliteWrite,
  explainSqlite,
  invalidateSqliteHandle,
  listSqliteSchemas,
  querySqlite,
  resolveSafeSqlitePath,
  runWithBusyRetry,
  testSqliteConnection,
} from './sqlite-driver.js';

export const MAX_QUERY_OUTPUT_BYTES = 64 * 1024;
export const MAX_QUERY_ROWS = 1000;
export const MAX_EXPORT_ROWS = 10_000;

/**
 * Computes a credential fingerprint for network-authenticated DB drivers (`postgres`, `mysql`, `redis`).
 * Returns `null` for embedded local file drivers (`sqlite`, `duckdb`).
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {string | null}
 */
export function computeDbCredentialFingerprint(conn) {
  if (conn.driver !== 'postgres' && conn.driver !== 'mysql' && conn.driver !== 'redis') return null;
  const s = conn.secrets ?? {};
  return computeCredentialFingerprint([
    conn.driver,
    conn.host,
    conn.port,
    conn.database,
    conn.username,
    s.password,
    s.connectionString,
  ]);
}

/**
 * Runs a DB driver operation guarded by the failed-auth cooldown tracker.
 *
 * @template T
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {import('../../shared/auth-cooldown.js').AuthCooldownTracker | null | undefined} authCooldown
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withDbAuthCooldown(conn, authCooldown, fn) {
  const fp = computeDbCredentialFingerprint(conn);
  if (!authCooldown || !fp) {
    return fn();
  }
  return authCooldown.run('db', conn.id, fp, (err) => isDbAuthFailureError(conn.driver, err), fn, conn.name || conn.id);
}

/**
 * Closes any cached PostgreSQL and MySQL pools cleanly on service shutdown.
 */
export async function closeAllDbPools() {
  closeSqliteHandles();
  await Promise.all([closePostgresPools(), closeMysqlPools(), closeDuckDbPools(), closeRedisPools()]);
}

/**
 * Closes the cached pool for a single connection ID without disrupting other connections.
 *
 * @param {string} id
 */
export async function resetDbPool(id) {
  await Promise.all([closePostgresPool(id), closeMysqlPool(id), closeDuckDbPool(id), closeRedisPool(id)]);
}

/**
 * Matches an unqualified or schema-qualified table reference against a connection's `blockedTables` list.
 *
 * @param {Set<string>} blocked
 * @param {string} tableName
 * @param {string} [schemaName]
 * @returns {boolean}
 */
export function isTableBlocked(blocked, tableName, schemaName) {
  const tbl = String(tableName || '')
    .trim()
    .toLowerCase();
  if (!tbl) return false;
  if (blocked.has(tbl)) return true;
  if (schemaName) {
    const qualified = `${String(schemaName).trim().toLowerCase()}.${tbl}`;
    if (blocked.has(qualified)) return true;
  }
  const dotIdx = tbl.lastIndexOf('.');
  if (dotIdx !== -1 && blocked.has(tbl.slice(dotIdx + 1))) return true;
  return false;
}

/**
 * Checks if any identifier token (unqualified or schema-qualified) in a SQL query references a blocked table.
 *
 * @param {string} sql
 * @param {string[]} blockedTables
 * @param {'sqlite' | 'postgres' | 'mysql' | 'duckdb' | 'redis'} [dialect]
 * @param {string} [defaultSchema]
 */
export function assertNoBlockedTablesInSql(sql, blockedTables, dialect, defaultSchema) {
  if (!Array.isArray(blockedTables) || blockedTables.length === 0) return;
  const blocked = new Set(blockedTables.map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (blocked.size === 0) return;
  const resolvedDefaultSchema =
    defaultSchema ||
    (dialect === 'postgres' ? 'public' : dialect === 'sqlite' || dialect === 'duckdb' ? 'main' : undefined);
  const idents = extractSqlIdentifiers(sql, dialect ? { dialect } : undefined);
  for (let i = 0; i < idents.length; i += 1) {
    const ident = idents[i];
    if (isTableBlocked(blocked, ident, resolvedDefaultSchema)) {
      throw new Error(`Access denied: table "${ident}" is in blockedTables for this connection.`);
    }
    if (i + 1 < idents.length) {
      const pair = `${ident}.${idents[i + 1]}`;
      if (blocked.has(pair)) {
        throw new Error(`Access denied: table "${pair}" is in blockedTables for this connection.`);
      }
    }
  }
}

/**
 * Redacts configured columns in query result rows and enforces the 64 KiB output cap.
 *
 * @param {string[]} columns
 * @param {Array<Record<string, unknown>>} rows
 * @param {string[]} redactedColumns
 * @param {boolean} alreadyTruncated
 * @param {number} [maxOutputBytes=MAX_QUERY_OUTPUT_BYTES]
 * @returns {{ columns: string[], rows: Array<Record<string, unknown>>, truncated: boolean, redactedColumns: string[] }}
 */
export function sanitizeAndCapRows(
  columns,
  rows,
  redactedColumns,
  alreadyTruncated,
  maxOutputBytes = MAX_QUERY_OUTPUT_BYTES
) {
  const redactSet = new Set((redactedColumns ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean));
  /** @type {Set<string>} */
  const appliedRedactions = new Set();

  /** @type {Array<Record<string, unknown>>} */
  const outRows = [];
  let bytes = 2;
  let truncated = alreadyTruncated;

  for (const row of rows) {
    /** @type {Record<string, unknown>} */
    const cleanRow = {};
    for (const [k, v] of Object.entries(row)) {
      if (redactSet.has(k.toLowerCase())) {
        cleanRow[k] = '[REDACTED]';
        appliedRedactions.add(k);
      } else if (typeof v === 'bigint') {
        cleanRow[k] = v.toString();
      } else {
        cleanRow[k] = v;
      }
    }
    const rowBytes = Buffer.byteLength(JSON.stringify(cleanRow), 'utf8') + 1;
    if (bytes + rowBytes > maxOutputBytes) {
      if (outRows.length === 0) {
        /** @type {Record<string, unknown>} */
        const cappedRow = {};
        const perFieldBudget = Math.max(
          64,
          Math.floor((maxOutputBytes - 256) / Math.max(1, Object.keys(cleanRow).length))
        );
        const truncateUtf8 = (/** @type {string} */ str, /** @type {number} */ budget) => {
          if (Buffer.byteLength(str, 'utf8') <= budget) return str;
          let out = '';
          let used = 0;
          for (const ch of str) {
            const cb = Buffer.byteLength(ch, 'utf8');
            if (used + cb > budget) break;
            out += ch;
            used += cb;
          }
          return `${out}... [truncated]`;
        };
        for (const [k, v] of Object.entries(cleanRow)) {
          if (typeof v === 'string') {
            cappedRow[k] = truncateUtf8(v, perFieldBudget);
          } else {
            const serialized = JSON.stringify(v);
            if (serialized && Buffer.byteLength(serialized, 'utf8') > perFieldBudget) {
              cappedRow[k] = truncateUtf8(serialized, perFieldBudget);
            } else {
              cappedRow[k] = v;
            }
          }
        }
        if (bytes + Buffer.byteLength(JSON.stringify(cappedRow), 'utf8') + 1 <= maxOutputBytes) {
          outRows.push(cappedRow);
        } else {
          outRows.push({ _truncated: true, _note: 'Single row exceeded maxOutputBytes budget.' });
        }
      }
      truncated = true;
      break;
    }
    bytes += rowBytes;
    outRows.push(cleanRow);
  }

  return {
    columns,
    rows: outRows,
    truncated,
    redactedColumns: [...appliedRedactions],
  };
}

/**
 * Tests connectivity for any supported database driver.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
export async function testDbConnection(conn) {
  if (conn.driver === 'sqlite') return testSqliteConnection(conn);
  if (conn.driver === 'postgres') return testPostgresConnection(conn);
  if (conn.driver === 'mysql') return testMysqlConnection(conn);
  if (conn.driver === 'duckdb') return testDuckDbConnection(conn);
  if (conn.driver === 'redis') return testRedisConnection(conn);
  throw new Error(`Unsupported driver "${conn.driver}".`);
}

/**
 * Lists schemas/tables/views while filtering out `conn.blockedTables`.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
export async function listDbSchemas(conn) {
  let items;
  if (conn.driver === 'sqlite') items = await listSqliteSchemas(conn);
  else if (conn.driver === 'postgres') items = await listPostgresSchemas(conn);
  else if (conn.driver === 'mysql') items = await listMysqlSchemas(conn);
  else if (conn.driver === 'duckdb') items = await listDuckDbSchemas(conn);
  else if (conn.driver === 'redis')
    throw new Error('Redis connections do not use SQL schemas; use db_redis_scan instead.');
  else throw new Error(`Unsupported driver "${conn.driver}".`);

  const blocked = new Set((conn.blockedTables ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
  return items.filter((item) => !isTableBlocked(blocked, item.name, item.schema));
}

/**
 * Describes a single table or view, refusing if it is in `conn.blockedTables`.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} tableName
 * @param {string} [schemaName]
 */
export async function describeDbTable(conn, tableName, schemaName) {
  const blocked = new Set((conn.blockedTables ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
  const defaultSchema =
    schemaName || (conn.driver === 'postgres' ? 'public' : conn.driver === 'duckdb' ? 'main' : undefined);
  if (isTableBlocked(blocked, tableName, defaultSchema)) {
    throw new Error(`Access denied: table "${tableName}" is in blockedTables for this connection.`);
  }
  if (conn.driver === 'sqlite') return describeSqliteTable(conn, tableName);
  if (conn.driver === 'postgres') return describePostgresTable(conn, tableName, schemaName || 'public');
  if (conn.driver === 'mysql') return describeMysqlTable(conn, tableName, schemaName);
  if (conn.driver === 'duckdb') return describeDuckDbTable(conn, tableName, schemaName || 'main');
  if (conn.driver === 'redis')
    throw new Error('Redis connections do not use SQL tables; use db_redis_command with TYPE/HKEYS/etc.');
  throw new Error(`Unsupported driver "${conn.driver}".`);
}

/**
 * Runs a validated read-only SQL query across any supported driver.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {{ params?: unknown[], maxRows?: number, maxOutputBytes?: number, mountedRoots?: string[] }} [opts]
 */
export async function queryDb(conn, sql, opts = {}) {
  if (conn.driver === 'redis') {
    throw new Error('Redis connections do not support SQL queries; use db_redis_scan or db_redis_command.');
  }
  const check = validateReadOnlySql(sql, {
    allowExplain: false,
    allowMountedFiles: conn.driver === 'duckdb' && Boolean(conn.allowMountedFiles),
    dialect: conn.driver,
  });
  if (!check.ok) {
    throw new Error(check.reason || 'Only single-statement read-only SELECT / WITH queries are permitted.');
  }
  assertNoBlockedTablesInSql(sql, conn.blockedTables, conn.driver, conn.database);

  const limitCap =
    opts.maxOutputBytes && opts.maxOutputBytes > MAX_QUERY_OUTPUT_BYTES ? MAX_EXPORT_ROWS : MAX_QUERY_ROWS;
  const connMax = Math.min(limitCap, Math.max(1, conn.maxRows || 200));
  const requested =
    typeof opts.maxRows === 'number' && Number.isFinite(opts.maxRows) ? Math.round(opts.maxRows) : connMax;
  const maxRows = Math.min(limitCap, Math.max(1, requested));
  const params = Array.isArray(opts.params) ? opts.params : [];

  let raw;
  if (conn.driver === 'sqlite') raw = await querySqlite(conn, sql, params, maxRows);
  else if (conn.driver === 'postgres') raw = await queryPostgres(conn, sql, params, maxRows);
  else if (conn.driver === 'mysql') raw = await queryMysql(conn, sql, params, maxRows);
  else if (conn.driver === 'duckdb')
    raw = await queryDuckDb(conn, sql, params, maxRows, { mountedRoots: opts.mountedRoots });
  else throw new Error(`Unsupported driver "${conn.driver}".`);

  return sanitizeAndCapRows(
    raw.columns,
    raw.rows,
    conn.redactedColumns,
    raw.truncated,
    opts.maxOutputBytes ?? MAX_QUERY_OUTPUT_BYTES
  );
}

/**
 * Runs `EXPLAIN` / `EXPLAIN QUERY PLAN` on a validated read-only query.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} [params]
 * @param {{ mountedRoots?: string[] }} [opts]
 */
export async function explainDb(conn, sql, params = [], opts = {}) {
  if (conn.driver === 'redis') {
    throw new Error('Redis connections do not support SQL EXPLAIN.');
  }
  const check = validateReadOnlySql(sql, {
    allowExplain: false,
    allowMountedFiles: conn.driver === 'duckdb' && Boolean(conn.allowMountedFiles),
    dialect: conn.driver,
  });
  if (!check.ok) {
    throw new Error(check.reason || 'Only single-statement read-only SELECT / WITH queries can be explained.');
  }
  assertNoBlockedTablesInSql(sql, conn.blockedTables, conn.driver, conn.database);

  if (conn.driver === 'sqlite') return explainSqlite(conn, sql, params);
  if (conn.driver === 'postgres') return explainPostgres(conn, sql, params);
  if (conn.driver === 'mysql') return explainMysql(conn, sql, params);
  if (conn.driver === 'duckdb') return explainDuckDb(conn, sql, params, { mountedRoots: opts.mountedRoots });
  throw new Error(`Unsupported driver "${conn.driver}".`);
}

/**
 * Classifies and executes an operator-approved write statement.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} [params]
 */
export async function executeDbWrite(conn, sql, params = []) {
  if (!conn.allowWrites) {
    throw new Error(`Connection "${conn.id}" is read-only (allowWrites is disabled).`);
  }
  const info = classifySql(sql, { dialect: conn.driver });
  if (info.multiStatement) {
    throw new Error('Multi-statement SQL batches are not permitted.');
  }
  if (!info.firstKeyword) {
    throw new Error('SQL statement is empty.');
  }
  assertNoBlockedTablesInSql(sql, conn.blockedTables, conn.driver, conn.database);

  if (conn.driver === 'sqlite') return executeSqliteWrite(conn, sql, params);
  if (conn.driver === 'postgres') return executePostgresWrite(conn, sql, params);
  if (conn.driver === 'mysql') return executeMysqlWrite(conn, sql, params);
  if (conn.driver === 'duckdb') return executeDuckDbWrite(conn, sql, params);
  if (conn.driver === 'redis') throw new Error('Redis connections use db_redis_command for writes, not db_execute.');
  throw new Error(`Unsupported driver "${conn.driver}".`);
}

/**
 * Runs a bounded Redis `SCAN` on a Redis connection.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {{ match?: string, count?: number, maxKeys?: number, cursor?: string }} [opts]
 */
export async function scanRedisDb(conn, opts = {}) {
  if (conn.driver !== 'redis') {
    throw new Error(`Connection "${conn.id}" uses driver "${conn.driver}", not redis.`);
  }
  return scanRedisKeys(conn, opts);
}

/**
 * Executes a validated Redis command on a Redis connection.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} command
 * @param {unknown[]} [args]
 */
export async function executeRedisDbCommand(conn, command, args = []) {
  if (conn.driver !== 'redis') {
    throw new Error(`Connection "${conn.id}" uses driver "${conn.driver}", not redis.`);
  }
  return executeRedisCommand(conn, command, args);
}

const DRY_RUN_BLOCKED_KEYWORDS = new Set([
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'REINDEX',
  'DROP',
  'TRUNCATE',
  'ALTER',
  'CREATE',
  'RENAME',
  'GRANT',
  'REVOKE',
  'LOCK',
  'UNLOCK',
  'CALL',
  'EXEC',
  'EXECUTE',
  'SET',
  'USE',
  'BEGIN',
  'START',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'LOAD',
  'INSTALL',
  'COPY',
  'EXPORT',
  'IMPORT',
  'ANALYZE',
  'OPTIMIZE',
  'REPAIR',
  'FLUSH',
  'RESET',
  'HANDLER',
  'DO',
]);

const DRY_RUN_SIDE_EFFECT_FUNCTIONS = new Set([
  ...FORBIDDEN_READ_FUNCTIONS,
  'NEXTVAL',
  'SETVAL',
  'LO_UNLINK',
  'PG_ADVISORY_LOCK',
  'PG_TRY_ADVISORY_LOCK',
  'GET_LOCK',
  'RELEASE_LOCK',
]);

/**
 * Executes an atomic multi-statement SQL transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * Rejects Redis connections cleanly. Supports `dryRun: true` (executes then rolls back).
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {Array<{ sql: string, params?: unknown[] }>} statements
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {Promise<{ committed: boolean, dryRun: boolean, statementCount: number, results: Array<{ index: number, changes?: number, rows?: number }> }>}
 */
export async function executeDbTransaction(conn, statements, opts = {}) {
  if (conn.driver === 'redis') {
    throw new Error('Transactions are not supported for Redis connections; use db_redis_command.');
  }
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new Error('Transaction requires at least one SQL statement.');
  }
  if (statements.length > 50) {
    throw new Error('Transaction exceeds maximum of 50 statements.');
  }
  const dryRun = Boolean(opts.dryRun);
  for (const st of statements) {
    if (!st || typeof st.sql !== 'string' || !st.sql.trim()) {
      throw new Error('Every transaction statement must have a non-empty sql string.');
    }
    const cls = classifySql(st.sql, { dialect: conn.driver });
    if (cls.multiStatement) {
      throw new Error('Multi-statement SQL batches are not permitted inside db_transaction.');
    }
    if (!cls.firstKeyword) {
      throw new Error('SQL statement is empty.');
    }
    assertNoBlockedTablesInSql(st.sql, conn.blockedTables, conn.driver, conn.database);
    if (dryRun) {
      const kw = String(cls.firstKeyword || '').toUpperCase();
      if (cls.kind === 'read' || cls.kind === 'explain') {
        const roCheck = validateReadOnlySql(st.sql, {
          allowExplain: true,
          allowMountedFiles: false,
          dialect: conn.driver,
        });
        if (!roCheck.ok) {
          throw new Error(roCheck.reason || `Statement "${kw}" cannot be safely rolled back in dryRun mode.`);
        }
      } else if (cls.grantable === false || cls.kind === 'ddl' || DRY_RUN_BLOCKED_KEYWORDS.has(kw)) {
        throw new Error(`Statement "${kw}" cannot be safely rolled back in dryRun mode.`);
      }
      const { tokens } = lexSql(st.sql, { dialect: conn.driver });
      for (const tok of tokens) {
        if (DRY_RUN_SIDE_EFFECT_FUNCTIONS.has(tok)) {
          throw new Error(`Function "${tok}" has side effects and cannot run in dryRun mode.`);
        }
      }
    }
  }

  if (conn.driver === 'sqlite') {
    const safePath = resolveSafeSqlitePath(conn.filePath);
    return runWithBusyRetry(conn.timeoutMs, () => {
      if (!dryRun) invalidateSqliteHandle(safePath);
      const db = new DatabaseSync(safePath);
      /** @type {Array<{ index: number, changes?: number, rows?: number }>} */
      const results = [];
      try {
        const busyMs = Math.max(250, Math.min(30_000, Math.round(conn.timeoutMs || 5_000)));
        db.exec(`PRAGMA busy_timeout = ${busyMs}`);
        db.exec('BEGIN IMMEDIATE');
        for (let i = 0; i < statements.length; i++) {
          const st = statements[i];
          const params = Array.isArray(st.params) ? st.params : [];
          const prepared = db.prepare(st.sql);
          const cls = classifySql(st.sql, { dialect: 'sqlite' });
          if (cls.kind === 'read' || cls.kind === 'explain') {
            const rows = prepared.all(.../** @type {any[]} */ (params));
            results.push({ index: i, rows: rows.length });
          } else {
            const info = prepared.run(.../** @type {any[]} */ (params));
            results.push({ index: i, changes: Number(info.changes ?? 0) });
          }
        }
        if (dryRun) {
          db.exec('ROLLBACK');
        } else {
          db.exec('COMMIT');
        }
        return { committed: !dryRun, dryRun, statementCount: statements.length, results };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if not in active transaction
        }
        throw err;
      } finally {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    });
  }

  const annotated = statements.map((st) => {
    const cls = classifySql(st.sql, { dialect: conn.driver });
    return {
      sql: st.sql,
      params: Array.isArray(st.params) ? st.params : [],
      isRead: cls.kind === 'read' || cls.kind === 'explain',
    };
  });

  if (conn.driver === 'postgres') {
    return executePostgresTransaction(conn, annotated, { dryRun });
  }
  if (conn.driver === 'mysql') {
    return executeMysqlTransaction(conn, annotated, { dryRun });
  }
  if (conn.driver === 'duckdb') {
    return executeDuckDbTransaction(conn, annotated, { dryRun });
  }

  throw new Error(`Unsupported transaction driver "${conn.driver}".`);
}

export { classifyRedisCommand };
