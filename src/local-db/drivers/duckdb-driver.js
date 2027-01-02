// @ts-check
/**
 * Lazy-loaded DuckDB driver (`@duckdb/node-api`) for `Local DB`.
 *
 * Security & lifecycle invariants:
 * - Disallows `:memory:` paths; requires a persistent local file path checked against `SecretGuard`.
 * - Single-writer pooling: maintains at most one `DuckDBInstance` + `DuckDBConnection` per resolved
 *   canonical file path so same-process `READ_ONLY` + `READ_WRITE` conflicts never occur.
 * - Explicit handle teardown via `closeDuckDbPool(idOrPath)` and `closeDuckDbPools()` (critical on Windows).
 * - Hard-blocks `ATTACH`, `COPY`, `EXPORT`, `INSTALL`, and `LOAD` in both read and write statements.
 * - Keeps `enable_external_access = false` by default. When `conn.allowMountedFiles` is true and
 *   mounted roots are provided, validates every `read_parquet`/`read_csv_auto`/`read_json_auto` call
 *   strictly against static single-quoted path literals resolved inside mounted roots.
 */
import fs from 'node:fs';
import path from 'node:path';
import { checkSecretGuard } from '../../local-folder/secret-guard.js';
import { loadOptionalPackage } from '../../shared/optional-runtime.js';
import { lexSql, quoteSqliteIdent } from '../../shared/sql-guard.js';

const HARD_BLOCKED_DUCKDB_KEYWORDS = new Set([
  'ATTACH',
  'DETACH',
  'COPY',
  'EXPORT',
  'IMPORT',
  'INSTALL',
  'LOAD',
  'READ_TEXT',
  'READ_BLOB',
  'PARQUET_METADATA',
  'PARQUET_SCHEMA',
  'PARQUET_FILE_METADATA',
  'PARQUET_KV_METADATA',
  'SNIFF_CSV',
  'SQLITE_SCAN',
  'SQLITE_ATTACH',
  'DUCKDB_SECRETS',
  'WHICH_SECRET',
  'ICEBERG_SCAN',
  'DELTA_SCAN',
]);
const MOUNTED_FILE_FUNCTIONS = new Set([
  'READ_PARQUET',
  'PARQUET_SCAN',
  'READ_CSV',
  'READ_CSV_AUTO',
  'CSV_SCAN',
  'READ_JSON',
  'READ_JSON_AUTO',
  'JSON_SCAN',
  'READ_NDJSON',
  'READ_NDJSON_AUTO',
  'READ_JSON_OBJECTS',
  'READ_JSON_OBJECTS_AUTO',
  'READ_NDJSON_OBJECTS',
  'READ_XLSX',
]);

/** @type {Map<string, { instance: any, connection: any, filePath: string, connIds: Set<string>, externalAccess: boolean }>} */
const poolByPath = new Map();

/** @type {Map<string, string>} */
const pathByConnId = new Map();

/** @type {Promise<any> | null} */
let duckdbModulePromise = null;

/**
 * Lazy-loads `@duckdb/node-api` on first use (auto-installing into
 * `~/.local-mcp/optional-deps/` when absent).
 *
 * @returns {Promise<any>}
 */
async function loadDuckDbModule() {
  if (!duckdbModulePromise) {
    duckdbModulePromise = loadOptionalPackage('@duckdb/node-api', { autoInstall: true }).catch((err) => {
      duckdbModulePromise = null;
      throw err;
    });
  }
  return duckdbModulePromise;
}

/** @type {Map<string, Promise<unknown>>} */
const pathLocks = new Map();

/**
 * Serialises DuckDB operations per database file path so `SET allowed_paths`
 * and pool reopens never race across concurrent queries.
 *
 * @template T
 * @param {string} resolvedPath
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withDuckDbPathLock(resolvedPath, fn) {
  const prev = pathLocks.get(resolvedPath) ?? Promise.resolve();
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((r) => {
    release = () => r(undefined);
  });
  const tail = prev.catch(() => {}).then(() => gate);
  pathLocks.set(resolvedPath, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (pathLocks.get(resolvedPath) === tail) {
      pathLocks.delete(resolvedPath);
    }
  }
}

/**
 * Normalises a DuckDB cell value to a JSON-safe scalar.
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
  if (val instanceof Date) return val.toISOString();
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return `<BLOB ${val.byteLength} bytes>`;
  }
  if (typeof val === 'object') {
    try {
      return JSON.parse(
        JSON.stringify(val, (_k, v) =>
          typeof v === 'bigint' ? (Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()) : v
        )
      );
    } catch {
      return String(val);
    }
  }
  return val;
}

/**
 * Resolves and validates a DuckDB file path using `SecretGuard`.
 * Disallows `:memory:` and control characters. If the file exists, validates canonical `realpathSync.native`.
 *
 * @param {string} filePath
 * @param {{ mustExist?: boolean }} [opts]
 * @returns {string}
 */
export function resolveSafeDuckDbPath(filePath, opts = {}) {
  const trimmed = String(filePath ?? '').trim();
  if (!trimmed) {
    throw new Error('DuckDB connection is missing filePath.');
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('DuckDB filePath contains forbidden control characters.');
  }
  if (trimmed === ':memory:' || trimmed.toLowerCase().startsWith(':memory:')) {
    throw new Error('In-memory ":memory:" DuckDB paths are not allowed as persistent connections.');
  }
  let resolved;
  if (fs.existsSync(trimmed)) {
    resolved = fs.realpathSync.native(trimmed);
    const st = fs.statSync(resolved);
    if (!st.isFile()) {
      throw new Error(`DuckDB path "${path.basename(resolved)}" is not a regular file.`);
    }
  } else {
    if (opts.mustExist) {
      throw new Error(`DuckDB file "${path.basename(trimmed)}" does not exist.`);
    }
    resolved = canonicalizePathWithExistingAncestor(trimmed);
  }
  if (checkSecretGuard(resolved).blocked) {
    throw new Error(`Access denied: "${path.basename(resolved)}" is blocked by SecretGuard.`);
  }
  return resolved;
}

/**
 * Canonicalizes a path via `realpathSync.native`, walking up to the nearest existing
 * ancestor when the leaf does not exist yet (ensures Windows 8.3 short paths match
 * canonical mount roots).
 *
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalizePathWithExistingAncestor(targetPath) {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return fs.realpathSync.native(abs);
  }
  /** @type {string[]} */
  const suffixParts = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffixParts.unshift(path.basename(cursor));
    cursor = parent;
    if (fs.existsSync(cursor)) {
      return path.join(fs.realpathSync.native(cursor), ...suffixParts);
    }
  }
  return abs;
}

/**
 * Checks whether a canonical path sits strictly inside one of the allowed mounted root paths.
 *
 * @param {string} candidatePath
 * @param {string[]} mountedRoots
 * @returns {boolean}
 */
function isInsideMountedRoots(candidatePath, mountedRoots) {
  const canonicalCandidate = canonicalizePathWithExistingAncestor(candidatePath);
  for (const root of mountedRoots) {
    if (!root) continue;
    const canonicalRoot = canonicalizePathWithExistingAncestor(root);
    const rel = path.relative(canonicalRoot, canonicalCandidate);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return true;
    }
    if (rel === '') return true;
  }
  return false;
}

/**
 * Validates DuckDB SQL against hard-blocked statements (`ATTACH`, `COPY`, `EXPORT`, `INSTALL`, `LOAD`)
 * and, when `allowMountedFiles` is enabled, strictly enforces that any `read_parquet`/`read_csv_auto`/
 * `read_json_auto` call uses a static single-quoted path literal inside mounted folder roots (no `glob()`
 * or dynamic string concatenation).
 *
 * @param {string} sql
 * @param {{ allowMountedFiles?: boolean, mountedRoots?: string[] }} [opts]
 * @returns {{ usesMountedFiles: boolean, allowedPaths: string[] }}
 */
export function validateDuckDbSqlPolicy(sql, opts = {}) {
  const { tokens, strippedSql } = lexSql(sql, { dialect: 'duckdb' });
  for (const tok of tokens) {
    if (HARD_BLOCKED_DUCKDB_KEYWORDS.has(tok)) {
      throw new Error(`DuckDB statement keyword "${tok}" is permanently blocked for security.`);
    }
    if (tok === 'GLOB') {
      throw new Error('DuckDB function "GLOB" is blocked for security.');
    }
  }

  // Reject DuckDB replacement-scan string-literal table sources (e.g. FROM '/etc/passwd' or JOIN 'file.csv')
  const withoutComments = strippedSql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (/\b(?:FROM|JOIN)\s+'[^']*'/i.test(withoutComments)) {
    throw new Error(
      "DuckDB string-literal table replacement scans (FROM/JOIN 'path') are blocked; use validated mounted file functions."
    );
  }

  let usesMountedFiles = false;
  /** @type {string[]} */
  const allowedPaths = [];
  const hasMountedFn = tokens.some((t) => MOUNTED_FILE_FUNCTIONS.has(t));
  if (!hasMountedFn) {
    return { usesMountedFiles: false, allowedPaths };
  }

  if (!opts.allowMountedFiles) {
    throw new Error(
      'Mounted file functions (read_parquet, read_csv_auto, read_json_auto) are disabled on this DuckDB connection.'
    );
  }
  const roots = Array.isArray(opts.mountedRoots) ? opts.mountedRoots.filter(Boolean) : [];
  if (roots.length === 0) {
    throw new Error('Mounted file functions require at least one Local Folder mount.');
  }

  // Use lexer-stripped SQL so string literals containing "--" or "/*" are preserved intact
  const uncommented = strippedSql;

  const fnAlternation = Array.from(MOUNTED_FILE_FUNCTIONS)
    .map((f) => f.toLowerCase())
    .join('|');
  const fnRe = new RegExp(`\\b(${fnAlternation})\\s*\\(([^)]*)\\)`, 'gi');
  let matchCount = 0;
  let m;
  while ((m = fnRe.exec(uncommented)) !== null) {
    matchCount += 1;
    const fnName = m[1];
    const argBody = m[2].trim();
    // First argument must be a single static single-quoted literal (no concatenation ||, no variables, no list/glob)
    const firstArgMatch = /^'((?:''|[^'])*)'(?:\s*,|$)/.exec(argBody);
    if (!firstArgMatch) {
      throw new Error(
        `DuckDB ${fnName}() requires a static single-quoted file path literal (no expressions, lists, or concatenation).`
      );
    }
    const rawLit = firstArgMatch[1].replace(/''/g, "'");
    if (!rawLit || /[\r\n\0*?[\]]/.test(rawLit)) {
      throw new Error(`DuckDB ${fnName}() path literal must not contain wildcards or control characters.`);
    }
    if (/^[a-z]+:\/\//i.test(rawLit)) {
      throw new Error(`DuckDB ${fnName}() remote URLs are not permitted; only local mounted files are allowed.`);
    }
    const resolved = path.resolve(rawLit);
    if (!isInsideMountedRoots(resolved, roots)) {
      throw new Error(`Access denied: "${path.basename(resolved)}" is outside configured Local Folder mounts.`);
    }
    if (checkSecretGuard(resolved).blocked) {
      throw new Error(`Access denied: "${path.basename(resolved)}" is blocked by SecretGuard.`);
    }
    /** @type {string} */
    let canonical;
    try {
      canonical = fs.realpathSync.native(resolved);
    } catch {
      throw new Error(`Access denied: "${path.basename(resolved)}" does not exist or is a dangling symlink.`);
    }
    let st;
    try {
      st = fs.statSync(canonical);
    } catch {
      throw new Error(`Access denied: "${path.basename(resolved)}" cannot be inspected.`);
    }
    if (!st.isFile()) {
      throw new Error(`Access denied: "${path.basename(resolved)}" is not a regular file.`);
    }
    if (checkSecretGuard(canonical).blocked) {
      throw new Error(`Access denied: "${path.basename(canonical)}" is blocked by SecretGuard.`);
    }
    if (!isInsideMountedRoots(canonical, roots)) {
      throw new Error(`Access denied: "${path.basename(resolved)}" is outside configured Local Folder mounts.`);
    }
    usesMountedFiles = true;
    if (!allowedPaths.includes(canonical)) allowedPaths.push(canonical);
  }

  // Ensure every token occurrence was matched by the strict call-site regex
  const tokenCount = tokens.filter((t) => MOUNTED_FILE_FUNCTIONS.has(t)).length;
  if (matchCount !== tokenCount) {
    throw new Error('DuckDB mounted file function call must use simple static single-quoted path arguments.');
  }

  return { usesMountedFiles, allowedPaths };
}

/** @type {Map<string, Promise<any>>} */
const inflightPoolCreates = new Map();
/** @type {Map<string, string>} */
const inflightConnPaths = new Map();
/** @type {Map<string, number>} */
const duckDbConnGen = new Map();

/**
 * Increments and returns the monotonic generation counter for a DuckDB connection ID.
 *
 * @param {string} id
 * @returns {number}
 */
function nextDuckDbConnGen(id) {
  const next = (duckDbConnGen.get(id) ?? 0) + 1;
  duckDbConnGen.set(id, next);
  return next;
}

/**
 * Acquires (or reuses) the single-writer pooled DuckDB connection for a resolved file path.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {{ requireExternalAccess?: boolean, allowedPaths?: string[] }} [opts]
 * @returns {Promise<{ instance: any, connection: any, filePath: string }>}
 */
async function acquireDuckDbPool(conn, opts = {}) {
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  const wantExternal = Boolean(opts.requireExternalAccess && conn.allowMountedFiles);
  const allowedPaths = Array.isArray(opts.allowedPaths) ? opts.allowedPaths : [];
  const genAtStart = duckDbConnGen.get(conn.id) ?? 0;

  inflightConnPaths.set(conn.id, resolvedPath);
  try {
    // Wait for any in-flight open on the same file path (Windows enforces exclusive per-file locks)
    while (inflightPoolCreates.has(resolvedPath)) {
      try {
        await inflightPoolCreates.get(resolvedPath);
      } catch {
        // ignore prior failed open and retry below
      }
    }

    if ((duckDbConnGen.get(conn.id) ?? 0) !== genAtStart) {
      throw new Error('DuckDB connection was closed during open.');
    }

    let entry = poolByPath.get(resolvedPath);
    if (entry && entry.externalAccess !== wantExternal) {
      // Close the existing handle before reopening with the requested enable_external_access mode
      closeEntry(resolvedPath, entry);
      entry = undefined;
    }

    if (!entry) {
      const pending = (async () => {
        const mod = await loadDuckDbModule();
        /** @type {any} */
        let instance = null;
        /** @type {any} */
        let connection = null;
        try {
          instance = await mod.DuckDBInstance.create(resolvedPath, {
            enable_external_access: wantExternal ? 'true' : 'false',
            autoinstall_known_extensions: 'false',
            autoload_known_extensions: 'false',
          });
          connection = await instance.connect();
          if (wantExternal) {
            await connection.run("SET disabled_filesystems = 'HTTPFileSystem'");
          }
        } catch (err) {
          try {
            if (typeof connection?.closeSync === 'function') connection.closeSync();
            else if (typeof connection?.disconnectSync === 'function') connection.disconnectSync();
          } catch {
            // ignore teardown error
          }
          try {
            if (typeof instance?.closeSync === 'function') instance.closeSync();
          } catch {
            // ignore teardown error
          }
          throw err;
        }
        const created = {
          instance,
          connection,
          filePath: resolvedPath,
          connIds: new Set(),
          externalAccess: wantExternal,
        };
        poolByPath.set(resolvedPath, created);
        return created;
      })();
      inflightPoolCreates.set(resolvedPath, pending);
      try {
        entry = await pending;
      } finally {
        inflightPoolCreates.delete(resolvedPath);
      }
    }

    if (!entry) throw new Error(`Failed to acquire DuckDB pool for ${resolvedPath}`);
    if ((duckDbConnGen.get(conn.id) ?? 0) !== genAtStart) {
      if (entry.connIds.size === 0) closeEntry(resolvedPath, entry);
      throw new Error('DuckDB connection was closed during open.');
    }
    if (wantExternal) {
      try {
        const quoted = allowedPaths.map((p) => `'${p.replace(/'/g, "''")}'`).join(', ');
        await entry.connection.run('SET allowed_directories = []');
        await entry.connection.run(`SET allowed_paths = [${quoted}]`);
      } catch (err) {
        closeEntry(resolvedPath, entry);
        throw err;
      }
    }
    if ((duckDbConnGen.get(conn.id) ?? 0) !== genAtStart) {
      if (entry.connIds.size === 0) closeEntry(resolvedPath, entry);
      throw new Error('DuckDB connection was closed during open.');
    }
    entry.connIds.add(conn.id);
    pathByConnId.set(conn.id, resolvedPath);
    return entry;
  } finally {
    if (inflightConnPaths.get(conn.id) === resolvedPath) {
      inflightConnPaths.delete(conn.id);
    }
  }
}

/**
 * Safely closes a pooled DuckDB instance and connection.
 *
 * @param {string} resolvedPath
 * @param {{ instance: any, connection: any, connIds: Set<string> }} entry
 */
function closeEntry(resolvedPath, entry) {
  poolByPath.delete(resolvedPath);
  for (const id of entry.connIds) {
    if (pathByConnId.get(id) === resolvedPath) {
      pathByConnId.delete(id);
    }
  }
  try {
    if (typeof entry.connection?.closeSync === 'function') entry.connection.closeSync();
    else if (typeof entry.connection?.disconnectSync === 'function') entry.connection.disconnectSync();
  } catch {
    // ignore teardown error
  }
  try {
    if (typeof entry.instance?.closeSync === 'function') entry.instance.closeSync();
  } catch {
    // ignore teardown error
  }
}

/**
 * Closes the pooled DuckDB handle for a given connection ID or file path.
 * For connection IDs, ref-counts `entry.connIds` so sibling connections sharing
 * the same DuckDB file remain open until the last referencing connection closes.
 *
 * @param {string} idOrPath
 */
export async function closeDuckDbPool(idOrPath) {
  /** @type {string | null} */
  let targetPath = pathByConnId.get(idOrPath) ?? inflightConnPaths.get(idOrPath) ?? null;
  const isConnId = targetPath !== null;
  if (isConnId) {
    nextDuckDbConnGen(idOrPath);
  }
  if (!targetPath) {
    if (poolByPath.has(idOrPath) || inflightPoolCreates.has(idOrPath)) {
      targetPath = idOrPath;
    } else {
      try {
        const canonical = resolveSafeDuckDbPath(idOrPath);
        if (poolByPath.has(canonical) || inflightPoolCreates.has(canonical)) {
          targetPath = canonical;
        }
      } catch {
        // Not a valid or active DuckDB path — safe no-op
      }
    }
  }
  if (!targetPath) return;

  await withDuckDbPathLock(targetPath, async () => {
    while (inflightPoolCreates.has(targetPath)) {
      try {
        await inflightPoolCreates.get(targetPath);
      } catch {
        // ignore failed open during close
      }
    }
    const currentPath = isConnId ? (pathByConnId.get(idOrPath) ?? targetPath) : targetPath;
    const entry = poolByPath.get(currentPath);
    if (!entry) {
      if (isConnId && pathByConnId.get(idOrPath) === currentPath) {
        pathByConnId.delete(idOrPath);
      }
      return;
    }
    if (isConnId) {
      entry.connIds.delete(idOrPath);
      if (pathByConnId.get(idOrPath) === currentPath) {
        pathByConnId.delete(idOrPath);
      }
      if (entry.connIds.size === 0) {
        closeEntry(currentPath, entry);
      }
      return;
    }
    closeEntry(currentPath, entry);
  });
}

/**
 * Closes all pooled DuckDB handles (critical for clean shutdown and Windows temp-dir cleanup).
 */
export async function closeDuckDbPools() {
  for (const id of new Set([...pathByConnId.keys(), ...inflightConnPaths.keys()])) {
    nextDuckDbConnGen(id);
  }
  const paths = new Set([
    ...poolByPath.keys(),
    ...inflightPoolCreates.keys(),
    ...pathByConnId.values(),
    ...inflightConnPaths.values(),
  ]);
  await Promise.all(
    [...paths].map((resolvedPath) =>
      withDuckDbPathLock(resolvedPath, async () => {
        while (inflightPoolCreates.has(resolvedPath)) {
          try {
            await inflightPoolCreates.get(resolvedPath);
          } catch {
            // ignore failed open during shutdown
          }
        }
        const entry = poolByPath.get(resolvedPath);
        if (entry) {
          closeEntry(resolvedPath, entry);
        }
      })
    )
  );
  while (inflightPoolCreates.size > 0) {
    await Promise.allSettled([...inflightPoolCreates.values()]);
  }
  for (const [resolvedPath, entry] of [...poolByPath.entries()]) {
    closeEntry(resolvedPath, entry);
  }
  poolByPath.clear();
  pathByConnId.clear();
}

/**
 * Reads rows from a DuckDB query into normalised JS objects, streaming with early cap
 * via `connection.stream()` when available and falling back to `runAndReadAll()`.
 *
 * @param {any} connection
 * @param {string} sql
 * @param {unknown[]} [params]
 * @param {number} [timeoutMs]
 * @param {number} [maxRows]
 * @returns {Promise<{ columns: string[], rows: Array<Record<string, unknown>> }>}
 */
async function runDuckDbQuery(connection, sql, params = [], timeoutMs = 10_000, maxRows = Infinity) {
  const boundedTimeout = Math.max(1000, Math.min(60_000, Math.round(timeoutMs || 10_000)));
  const rowCap = Number.isFinite(maxRows) && maxRows > 0 ? Math.floor(maxRows) : Infinity;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (typeof connection.interrupt === 'function') connection.interrupt();
    } catch {
      // Ignore interrupt errors on already-closed connections.
    }
  }, boundedTimeout);
  try {
    if (typeof connection.stream === 'function') {
      const result =
        Array.isArray(params) && params.length > 0
          ? await connection.stream(sql, params)
          : await connection.stream(sql);
      const columns = typeof result?.columnNames === 'function' ? result.columnNames().map(String) : [];
      /** @type {Array<Record<string, unknown>>} */
      const rows = [];
      if (typeof result?.fetchChunk === 'function') {
        try {
          while (rows.length < rowCap) {
            const chunk = await result.fetchChunk();
            if (!chunk || !chunk.rowCount) break;
            const rawChunkRows = typeof chunk.getRows === 'function' ? chunk.getRows() : [];
            for (const arr of rawChunkRows) {
              if (rows.length >= rowCap) break;
              /** @type {Record<string, unknown>} */
              const clean = {};
              for (let i = 0; i < columns.length; i += 1) {
                clean[columns[i]] = normaliseCell(arr[i]);
              }
              rows.push(clean);
            }
          }
          return { columns, rows };
        } finally {
          if (typeof result.closeSync === 'function') {
            try {
              result.closeSync();
            } catch {
              // Ignore closeSync errors on already-closed result streams.
            }
          }
        }
      }
      if (result && Symbol.asyncIterator in result) {
        for await (const rawRow of result) {
          if (rows.length >= rowCap) break;
          /** @type {Record<string, unknown>} */
          const clean = {};
          for (const col of columns) {
            clean[col] = normaliseCell(rawRow[col]);
          }
          rows.push(clean);
        }
        return { columns, rows };
      }
    }
    const reader =
      Array.isArray(params) && params.length > 0
        ? await connection.runAndReadAll(sql, params)
        : await connection.runAndReadAll(sql);
    const columns = typeof reader.columnNames === 'function' ? reader.columnNames().map(String) : [];
    const rawRows =
      typeof reader.getRowObjectsJS === 'function'
        ? reader.getRowObjectsJS()
        : typeof reader.getRowObjects === 'function'
          ? reader.getRowObjects()
          : [];
    const bounded = Number.isFinite(rowCap) ? rawRows.slice(0, rowCap) : rawRows;
    const rows = bounded.map((/** @type {Record<string, unknown>} */ rawRow) => {
      /** @type {Record<string, unknown>} */
      const clean = {};
      for (const col of columns) {
        clean[col] = normaliseCell(rawRow[col]);
      }
      return clean;
    });
    return { columns, rows };
  } catch (err) {
    if (timedOut) {
      throw new Error(`DuckDB query timed out after ${boundedTimeout}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tests connectivity to a DuckDB database file and returns the DuckDB version.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<{ ok: boolean, version: string, latencyMs: number }>}
 */
export async function testDuckDbConnection(conn) {
  const t0 = Date.now();
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  return withDuckDbPathLock(resolvedPath, async () => {
    const { connection } = await acquireDuckDbPool(conn);
    const res = await runDuckDbQuery(connection, 'SELECT version() AS version', [], conn.timeoutMs);
    const ver = res.rows[0]?.version ?? 'unknown';
    return {
      ok: true,
      version: `DuckDB ${ver}`,
      latencyMs: Date.now() - t0,
    };
  });
}

/**
 * Lists tables and views in a DuckDB database.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<Array<{ schema: string, name: string, type: string }>>}
 */
export async function listDuckDbSchemas(conn) {
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  return withDuckDbPathLock(resolvedPath, async () => {
    const { connection } = await acquireDuckDbPool(conn);
    const res = await runDuckDbQuery(
      connection,
      "SELECT table_schema AS schema_name, table_name AS name, CASE WHEN table_type = 'VIEW' THEN 'view' ELSE 'table' END AS type FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name",
      [],
      conn.timeoutMs
    );
    return res.rows.map((r) => ({
      schema: String(r.schema_name ?? 'main'),
      name: String(r.name ?? ''),
      type: String(r.type ?? 'table'),
    }));
  });
}

/**
 * Describes columns for a DuckDB table or view.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} tableName
 * @param {string} [schemaName='main']
 */
export async function describeDuckDbTable(conn, tableName, schemaName = 'main') {
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  return withDuckDbPathLock(resolvedPath, async () => {
    const { connection } = await acquireDuckDbPool(conn);
    const schema = schemaName || 'main';
    const exists = await runDuckDbQuery(
      connection,
      'SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_name = ?',
      [schema, tableName],
      conn.timeoutMs
    );
    if (exists.rows.length === 0) {
      throw new Error(`Table or view "${tableName}" not found in schema "${schema}".`);
    }
    const cols = await runDuckDbQuery(
      connection,
      'SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
      [schema, tableName],
      conn.timeoutMs
    );
    return {
      schema,
      table: tableName,
      columns: cols.rows.map((c) => ({
        name: String(c.column_name ?? ''),
        type: String(c.data_type ?? ''),
        nullable: String(c.is_nullable ?? 'YES').toUpperCase() !== 'NO',
        defaultValue: c.column_default ?? null,
        primaryKey: false,
      })),
      indexes: [],
    };
  });
}

/**
 * Executes a validated read-only SQL query against a DuckDB database.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} params
 * @param {number} maxRows
 * @param {{ mountedRoots?: string[] }} [opts]
 * @returns {Promise<{ columns: string[], rows: Array<Record<string, unknown>>, truncated: boolean }>}
 */
export async function queryDuckDb(conn, sql, params, maxRows, opts = {}) {
  const policy = validateDuckDbSqlPolicy(sql, {
    allowMountedFiles: Boolean(conn.allowMountedFiles),
    mountedRoots: opts.mountedRoots ?? [],
  });
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  return withDuckDbPathLock(resolvedPath, async () => {
    const { connection } = await acquireDuckDbPool(conn, {
      requireExternalAccess: policy.usesMountedFiles,
      allowedPaths: policy.allowedPaths,
    });
    const cleanSql = sql.trim().replace(/;+\s*$/, '');
    const strippedLead = cleanSql.replace(/^(?:\s|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)+/, '');
    const isSelectLike = /^(?:SELECT|WITH)\b/i.test(strippedLead);
    const rowLimit = Math.max(1, Math.round(maxRows)) + 1;
    const boundedSql = isSelectLike ? `SELECT * FROM (${cleanSql}\n) AS _lmcp_q LIMIT ${rowLimit}` : cleanSql;
    const res = await runDuckDbQuery(connection, boundedSql, params, conn.timeoutMs, rowLimit);
    const truncated = res.rows.length > maxRows;
    return {
      columns: res.columns,
      rows: truncated ? res.rows.slice(0, maxRows) : res.rows,
      truncated,
    };
  });
}

/**
 * Runs `EXPLAIN` on a validated read-only DuckDB query.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} [params]
 * @param {{ mountedRoots?: string[] }} [opts]
 */
export async function explainDuckDb(conn, sql, params = [], opts = {}) {
  const policy = validateDuckDbSqlPolicy(sql, {
    allowMountedFiles: Boolean(conn.allowMountedFiles),
    mountedRoots: opts.mountedRoots ?? [],
  });
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  return withDuckDbPathLock(resolvedPath, async () => {
    const { connection } = await acquireDuckDbPool(conn, {
      requireExternalAccess: policy.usesMountedFiles,
      allowedPaths: policy.allowedPaths,
    });
    const res = await runDuckDbQuery(connection, `EXPLAIN ${sql}`, params, conn.timeoutMs);
    return res.rows;
  });
}

/**
 * Executes an operator-approved write statement inside a DuckDB transaction.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} sql
 * @param {unknown[]} [params]
 */
export async function executeDuckDbWrite(conn, sql, params = []) {
  validateDuckDbSqlPolicy(sql, { allowMountedFiles: false, mountedRoots: [] });
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  return withDuckDbPathLock(resolvedPath, async () => {
    const { connection } = await acquireDuckDbPool(conn, { requireExternalAccess: false });
    await connection.run('BEGIN TRANSACTION');
    try {
      const res = await runDuckDbQuery(connection, sql, params, conn.timeoutMs);
      await connection.run('COMMIT');
      const firstVal = res.rows[0] ? Object.values(res.rows[0])[0] : 0;
      const changes = typeof firstVal === 'bigint' ? Number(firstVal) : Number(firstVal || 0);
      return {
        changes: Number.isFinite(changes) ? changes : 0,
        lastInsertRowid: null,
      };
    } catch (err) {
      try {
        await connection.run('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  });
}

/**
 * @param {any} conn
 * @param {Array<{ sql: string, params?: unknown[], isRead?: boolean }>} statements
 * @param {{ dryRun?: boolean }} [opts]
 */
export async function executeDuckDbTransaction(conn, statements, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  for (const st of statements) {
    validateDuckDbSqlPolicy(st.sql, { allowMountedFiles: false, mountedRoots: [] });
  }
  const resolvedPath = resolveSafeDuckDbPath(conn.filePath);
  return withDuckDbPathLock(resolvedPath, async () => {
    const { connection } = await acquireDuckDbPool(conn, { requireExternalAccess: false });
    /** @type {Array<{ index: number, changes?: number, rows?: number }>} */
    const results = [];
    await connection.run('BEGIN TRANSACTION');
    try {
      for (let i = 0; i < statements.length; i++) {
        const st = statements[i];
        const params = Array.isArray(st.params) ? st.params : [];
        const res = await runDuckDbQuery(connection, st.sql, params, conn.timeoutMs);
        if (st.isRead) {
          results.push({ index: i, rows: res.rows.length });
        } else {
          const firstVal = res.rows[0] ? Object.values(res.rows[0])[0] : 0;
          const changes = typeof firstVal === 'bigint' ? Number(firstVal) : Number(firstVal || 0);
          results.push({ index: i, changes: Number.isFinite(changes) ? changes : 0 });
        }
      }
      if (dryRun) {
        await connection.run('ROLLBACK');
      } else {
        await connection.run('COMMIT');
      }
      return { committed: !dryRun, dryRun, statementCount: statements.length, results };
    } catch (err) {
      try {
        await connection.run('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  });
}

export { quoteSqliteIdent };
