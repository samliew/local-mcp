// @ts-check
import { createHash } from 'node:crypto';
/**
 * Lazy-loaded PostgreSQL driver (`pg`) with capped pool (`max: 4`),
 * statement timeouts, TLS support, and `BEGIN TRANSACTION READ ONLY` + `ROLLBACK`
 * isolation for all read operations.
 */

/** @type {any} */
let pgModulePromise = null;

async function loadPg() {
  if (!pgModulePromise) {
    const pkg = 'pg';
    pgModulePromise = import(pkg).then((m) => m.default ?? m);
  }
  return pgModulePromise;
}

/**
 * Overrides the lazy-loaded `pg` module in unit tests (pass `null` to reset).
 *
 * @param {any} mod
 */
export function __setPgModuleForTest(mod) {
  pgModulePromise = mod ? Promise.resolve(mod) : null;
}

/**
 * Builds `pg.PoolConfig` from a `DbConnection`.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
/** @type {Map<string, { key: string, pool: any }>} */
const pgPools = new Map();

/**
 * Validates a PostgreSQL connection string for scheme safety and TLS enforcement.
 *
 * @param {string} dsn
 * @param {boolean} requireSsl
 */
export function validatePostgresConnectionString(dsn, requireSsl) {
  let parsed;
  try {
    parsed = new URL(dsn);
  } catch {
    throw new Error('PostgreSQL connectionString is not a valid URL.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported PostgreSQL connectionString scheme "${parsed.protocol}".`);
  }
  if (requireSsl) {
    const sslmode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
    if (sslmode === 'disable' || sslmode === 'allow' || sslmode === 'prefer' || sslmode === 'no-verify') {
      throw new Error(`connectionString sslmode="${sslmode}" conflicts with TLS enabled.`);
    }
  }
  if (parsed.searchParams.has('options')) {
    throw new Error('PostgreSQL connectionString query parameter "options" is not permitted.');
  }
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
function buildPgConfig(conn) {
  const timeoutMs = Math.max(1000, Math.min(30_000, Math.round(conn.timeoutMs || 10_000)));
  /** @type {Record<string, unknown>} */
  const cfg = {
    max: 4,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: Math.min(timeoutMs, 10_000),
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs,
  };
  if (conn.secrets?.connectionString) {
    validatePostgresConnectionString(conn.secrets.connectionString, Boolean(conn.ssl));
    cfg.connectionString = conn.secrets.connectionString;
  } else {
    cfg.host = conn.host || '127.0.0.1';
    cfg.port = conn.port || 5432;
    cfg.database = conn.database || undefined;
    cfg.user = conn.username || undefined;
    if (conn.secrets?.password) cfg.password = conn.secrets.password;
  }
  if (conn.ssl) {
    cfg.ssl = { rejectUnauthorized: true };
  }
  return cfg;
}

/** @type {Map<string, { key: string, gen: number, promise: Promise<any> }>} */
const pgPoolInflight = new Map();
/** @type {Map<string, number>} */
const pgPoolGeneration = new Map();

/**
 * Increments and returns the monotonic pool generation counter for a connection ID.
 *
 * @param {string} id
 * @returns {number}
 */
function nextPgGeneration(id) {
  const next = (pgPoolGeneration.get(id) ?? 0) + 1;
  pgPoolGeneration.set(id, next);
  return next;
}

/**
 * Returns a cached `pg.Pool` keyed by connection config, closing stale pools on config change.
 * Deduplicates concurrent cold pool creation per connection ID and invalidates superseded/closed opens.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 */
async function getOrCreatePgPool(conn) {
  const cfg = buildPgConfig(conn);
  const key = createHash('sha256').update(JSON.stringify(cfg)).digest('hex');
  const existingReady = pgPools.get(conn.id);
  if (existingReady && existingReady.key === key) {
    return existingReady.pool;
  }
  const inflight = pgPoolInflight.get(conn.id);
  if (inflight && inflight.key === key) {
    return inflight.promise;
  }
  const gen = nextPgGeneration(conn.id);
  const promise = (async () => {
    const pg = await loadPg();
    if (pgPoolGeneration.get(conn.id) !== gen) {
      throw new Error('PostgreSQL connection pool was superseded or closed during creation.');
    }
    const existing = pgPools.get(conn.id);
    if (existing && existing.key === key) {
      return existing.pool;
    }
    if (existing) {
      pgPools.delete(conn.id);
      await existing.pool.end().catch(() => {});
    }
    if (pgPoolGeneration.get(conn.id) !== gen) {
      throw new Error('PostgreSQL connection pool was superseded or closed during creation.');
    }
    const pool = new pg.Pool(cfg);
    if (pgPoolGeneration.get(conn.id) !== gen) {
      await pool.end?.().catch(() => {});
      throw new Error('PostgreSQL connection pool was superseded or closed during creation.');
    }
    if (typeof pool.on === 'function') {
      pool.on('error', () => {
        if (pgPools.get(conn.id)?.pool === pool) {
          pgPools.delete(conn.id);
          void pool.end?.().catch(() => {});
        }
      });
    }
    pgPools.set(conn.id, { key, pool });
    return pool;
  })();
  pgPoolInflight.set(conn.id, { key, gen, promise });
  try {
    return await promise;
  } finally {
    if (pgPoolInflight.get(conn.id)?.promise === promise) {
      pgPoolInflight.delete(conn.id);
    }
  }
}

/**
 * Closes a single cached PostgreSQL pool by connection ID, invalidating any in-flight open.
 *
 * @param {string} id
 */
export async function closePostgresPool(id) {
  nextPgGeneration(id);
  const inflight = pgPoolInflight.get(id);
  if (inflight) pgPoolInflight.delete(id);
  const existing = pgPools.get(id);
  if (existing) pgPools.delete(id);
  await Promise.all([
    existing ? existing.pool.end().catch(() => {}) : Promise.resolve(),
    inflight ? inflight.promise.catch(() => {}) : Promise.resolve(),
  ]);
}

/**
 * Closes all cached and in-flight PostgreSQL pools.
 */
export async function closePostgresPools() {
  const ids = new Set([...pgPools.keys(), ...pgPoolInflight.keys()]);
  await Promise.all([...ids].map((id) => closePostgresPool(id)));
}

/**
 * Runs a callback with a checked-out PostgreSQL client inside a read-only transaction.
 *
 * @template T
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {(client: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withReadOnlyPgClient(conn, fn) {
  const pool = await getOrCreatePgPool(conn);
  const client = await pool.connect();
  let dirty = false;
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    try {
      return await fn(client);
    } finally {
      try {
        await client.query('ROLLBACK');
      } catch {
        dirty = true;
      }
    }
  } finally {
    client.release(dirty);
  }
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<{ ok: boolean, version: string, latencyMs: number }>}
 */
export async function testPostgresConnection(conn) {
  const t0 = Date.now();
  return withReadOnlyPgClient(conn, async (client) => {
    const res = await client.query('SELECT version() AS version');
    const fullVer = String(res.rows?.[0]?.version ?? 'PostgreSQL');
    const shortVer = fullVer.split(',')[0].slice(0, 80);
    return { ok: true, version: shortVer, latencyMs: Date.now() - t0 };
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<Array<{ schema: string, name: string, type: string }>>}
 */
export async function listPostgresSchemas(conn) {
  return withReadOnlyPgClient(conn, async (client) => {
    const res = await client.query(
      `SELECT table_schema AS schema, table_name AS name, table_type AS type
       FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_schema, table_name`
    );
    return (res.rows ?? []).map((/** @type {any} */ r) => ({
      schema: String(r.schema),
      name: String(r.name),
      type: String(r.type).toLowerCase().includes('view') ? 'view' : 'table',
    }));
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} tableName
 * @param {string} [schemaName='public']
 */
export async function describePostgresTable(conn, tableName, schemaName = 'public') {
  return withReadOnlyPgClient(conn, async (client) => {
    const colRes = await client.query(
      `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default,
              EXISTS (
                SELECT 1 FROM information_schema.table_constraints tc
                JOIN information_schema.key_column_usage kcu
                  ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
                WHERE tc.constraint_type = 'PRIMARY KEY'
                  AND tc.table_schema = c.table_schema
                  AND tc.table_name = c.table_name
                  AND kcu.column_name = c.column_name
              ) AS is_pk
       FROM information_schema.columns c
       WHERE c.table_schema = $1 AND c.table_name = $2
       ORDER BY c.ordinal_position`,
      [schemaName, tableName]
    );
    if (!colRes.rows || colRes.rows.length === 0) {
      throw new Error(`Table or view "${schemaName}.${tableName}" not found.`);
    }
    const idxRes = await client.query(
      `SELECT indexname AS name, indexdef
       FROM pg_indexes
       WHERE schemaname = $1 AND tablename = $2
       ORDER BY indexname`,
      [schemaName, tableName]
    );
    return {
      schema: schemaName,
      table: tableName,
      columns: colRes.rows.map((/** @type {any} */ c) => ({
        name: String(c.column_name),
        type: String(c.data_type),
        nullable: String(c.is_nullable).toUpperCase() === 'YES',
        defaultValue: c.column_default ?? null,
        primaryKey: Boolean(c.is_pk),
      })),
      indexes: (idxRes.rows ?? []).map((/** @type {any} */ i) => ({
        name: String(i.name),
        unique: /CREATE UNIQUE INDEX/i.test(String(i.indexdef ?? '')),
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
export async function queryPostgres(conn, sql, params, maxRows) {
  return withReadOnlyPgClient(conn, async (client) => {
    const cleanSql = sql.trim().replace(/;+\s*$/, '');
    const boundedSql = `SELECT * FROM (${cleanSql}\n) AS _lmcp_q LIMIT ${Math.max(1, Math.round(maxRows)) + 1}`;
    const res = await client.query(boundedSql, Array.isArray(params) ? params : []);
    const allRows = Array.isArray(res.rows) ? res.rows : [];
    const truncated = allRows.length > maxRows;
    const rows = truncated ? allRows.slice(0, maxRows) : allRows;
    const columns = Array.isArray(res.fields)
      ? res.fields.map((/** @type {any} */ f) => String(f.name))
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
export async function explainPostgres(conn, sql, params) {
  return withReadOnlyPgClient(conn, async (client) => {
    const res = await client.query(`EXPLAIN ${sql}`, Array.isArray(params) ? params : []);
    return Array.isArray(res.rows) ? res.rows : [];
  });
}

/**
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @returns {Promise<{ changes: number, lastInsertRowid: number | string | null }>}
 */
export async function executePostgresWrite(conn, sql, params) {
  const pool = await getOrCreatePgPool(conn);
  const client = await pool.connect();
  let dirty = false;
  try {
    await client.query('BEGIN');
    try {
      const res = await client.query(sql, Array.isArray(params) ? params : []);
      await client.query('COMMIT');
      return { changes: Number(res.rowCount ?? 0), lastInsertRowid: null };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        dirty = true;
      }
      throw err;
    }
  } finally {
    client.release(dirty);
  }
}

/**
 * Executes a multi-statement transaction on a single pinned PostgreSQL client.
 * Always rolls back on `dryRun: true` or error.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {Array<{ sql: string, params?: unknown[], isRead?: boolean }>} statements
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {Promise<{ committed: boolean, dryRun: boolean, statementCount: number, results: Array<{ index: number, changes?: number, rows?: number }> }>}
 */
export async function executePostgresTransaction(conn, statements, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const pool = await getOrCreatePgPool(conn);
  const client = await pool.connect();
  let dirty = false;
  /** @type {Array<{ index: number, changes?: number, rows?: number }>} */
  const results = [];
  try {
    await client.query('BEGIN');
    try {
      for (let i = 0; i < statements.length; i++) {
        const st = statements[i];
        const params = Array.isArray(st.params) ? st.params : [];
        const res = await client.query(st.sql, params);
        if (st.isRead) {
          results.push({ index: i, rows: Array.isArray(res.rows) ? res.rows.length : 0 });
        } else {
          results.push({ index: i, changes: Number(res.rowCount ?? 0) });
        }
      }
      if (dryRun) {
        await client.query('ROLLBACK');
      } else {
        await client.query('COMMIT');
      }
      return { committed: !dryRun, dryRun, statementCount: statements.length, results };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        dirty = true;
      }
      throw err;
    }
  } finally {
    client.release(dirty);
  }
}
