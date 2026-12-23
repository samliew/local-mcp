// @ts-check
import { classifySql, extractSqlIdentifiers, validateReadOnlySql } from '../../shared/sql-guard.js';
import {
  closeMysqlPool,
  closeMysqlPools,
  describeMysqlTable,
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
  executePostgresWrite,
  explainPostgres,
  listPostgresSchemas,
  queryPostgres,
  testPostgresConnection,
} from './postgres-driver.js';
import {
  describeSqliteTable,
  executeSqliteWrite,
  explainSqlite,
  listSqliteSchemas,
  querySqlite,
  testSqliteConnection,
} from './sqlite-driver.js';

export const MAX_QUERY_OUTPUT_BYTES = 64 * 1024;
export const MAX_QUERY_ROWS = 1000;
export const MAX_EXPORT_ROWS = 10_000;

/**
 * Closes any cached PostgreSQL and MySQL pools cleanly on service shutdown.
 */
export async function closeAllDbPools() {
  await Promise.all([closePostgresPools(), closeMysqlPools()]);
}

/**
 * Closes the cached pool for a single connection ID without disrupting other connections.
 *
 * @param {string} id
 */
export async function resetDbPool(id) {
  await Promise.all([closePostgresPool(id), closeMysqlPool(id)]);
}

/**
 * Checks if any identifier token in a SQL query references a blocked table.
 *
 * @param {string} sql
 * @param {string[]} blockedTables
 */
export function assertNoBlockedTablesInSql(sql, blockedTables) {
  if (!Array.isArray(blockedTables) || blockedTables.length === 0) return;
  const blocked = new Set(blockedTables.map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (blocked.size === 0) return;
  for (const ident of extractSqlIdentifiers(sql)) {
    if (blocked.has(ident)) {
      throw new Error(`Access denied: table "${ident}" is in blockedTables for this connection.`);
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
      } else {
        cleanRow[k] = v;
      }
    }
    const rowBytes = Buffer.byteLength(JSON.stringify(cleanRow), 'utf8') + 1;
    if (outRows.length > 0 && bytes + rowBytes > maxOutputBytes) {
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
  else throw new Error(`Unsupported driver "${conn.driver}".`);

  const blocked = new Set((conn.blockedTables ?? []).map((t) => t.trim().toLowerCase()));
  return items.filter((item) => !blocked.has(item.name.toLowerCase()));
}

/**
 * Describes a single table or view, refusing if it is in `conn.blockedTables`.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} tableName
 * @param {string} [schemaName]
 */
export async function describeDbTable(conn, tableName, schemaName) {
  const blocked = new Set((conn.blockedTables ?? []).map((t) => t.trim().toLowerCase()));
  if (blocked.has(tableName.trim().toLowerCase())) {
    throw new Error(`Access denied: table "${tableName}" is in blockedTables for this connection.`);
  }
  if (conn.driver === 'sqlite') return describeSqliteTable(conn, tableName);
  if (conn.driver === 'postgres') return describePostgresTable(conn, tableName, schemaName || 'public');
  if (conn.driver === 'mysql') return describeMysqlTable(conn, tableName, schemaName);
  throw new Error(`Unsupported driver "${conn.driver}".`);
}

/**
 * Runs a validated read-only SQL query across any supported driver.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {{ params?: unknown[], maxRows?: number, maxOutputBytes?: number }} [opts]
 */
export async function queryDb(conn, sql, opts = {}) {
  const check = validateReadOnlySql(sql, { allowExplain: false, dialect: conn.driver });
  if (!check.ok) {
    throw new Error(check.reason || 'Only single-statement read-only SELECT / WITH queries are permitted.');
  }
  assertNoBlockedTablesInSql(sql, conn.blockedTables);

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
 */
export async function explainDb(conn, sql, params = []) {
  const check = validateReadOnlySql(sql, { allowExplain: false, dialect: conn.driver });
  if (!check.ok) {
    throw new Error(check.reason || 'Only single-statement read-only SELECT / WITH queries can be explained.');
  }
  assertNoBlockedTablesInSql(sql, conn.blockedTables);

  if (conn.driver === 'sqlite') return explainSqlite(conn, sql, params);
  if (conn.driver === 'postgres') return explainPostgres(conn, sql, params);
  if (conn.driver === 'mysql') return explainMysql(conn, sql, params);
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
  assertNoBlockedTablesInSql(sql, conn.blockedTables);

  if (conn.driver === 'sqlite') return executeSqliteWrite(conn, sql, params);
  if (conn.driver === 'postgres') return executePostgresWrite(conn, sql, params);
  if (conn.driver === 'mysql') return executeMysqlWrite(conn, sql, params);
  throw new Error(`Unsupported driver "${conn.driver}".`);
}
