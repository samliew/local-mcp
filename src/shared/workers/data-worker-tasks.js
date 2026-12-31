// @ts-check
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadOptionalPackage } from '../optional-runtime.js';
import { quoteSqliteIdent, validateReadOnlySql } from '../sql-guard.js';

const MAX_PARSE_ROWS = 100_000;
const DEFAULT_SAMPLE_ROWS = 10;
const MAX_SAMPLE_ROWS = 50;
const DEFAULT_QUERY_ROWS = 200;
const MAX_QUERY_ROWS = 1_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
export const DUCKDB_FAST_PATH_BYTES = 5 * 1024 * 1024; // 5 MiB

/** @type {Promise<any> | null} */
let _duckdbPromise = null;

/**
 * Lazy-loads `@duckdb/node-api` on first use. Clears the cached promise on failure so later calls can retry.
 *
 * @returns {Promise<any>}
 */
async function loadDuckDb() {
  if (!_duckdbPromise) {
    _duckdbPromise = loadOptionalPackage('@duckdb/node-api', { autoInstall: false }).catch((err) => {
      _duckdbPromise = null;
      throw err;
    });
  }
  return _duckdbPromise;
}

/**
 * Converts a `Uint8Array` or `ArrayBuffer` into an exact-length `Uint8Array`.
 *
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {Uint8Array}
 */
/**
 * Reads a file inside the worker thread after re-verifying `realpath` containment within `mountRoot`.
 *
 * @param {string} filePath
 * @param {string} mountRoot
 * @param {number} [maxBytes=26214400]
 * @returns {Promise<Uint8Array>}
 */
async function readVerifiedFileInWorker(filePath, mountRoot, maxBytes = 25 * 1024 * 1024) {
  const [realRoot, realFile] = await Promise.all([realpath(mountRoot), realpath(filePath)]);
  const rel = path.relative(realRoot, realFile);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('File path escaped mounted root during worker verification.');
  }
  const info = await stat(realFile);
  if (!info.isFile()) {
    throw new Error('Target path is not a regular file.');
  }
  if (info.size > maxBytes) {
    throw new Error(`File exceeds ${maxBytes} byte limit (${info.size} bytes).`);
  }
  const buf = await readFile(realFile);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Resolves a worker input buffer or verified file path to a `Uint8Array`.
 *
 * @param {{ buffer?: Uint8Array | ArrayBuffer, filePath?: string, mountRoot?: string, maxBytes?: number }} input
 * @returns {Promise<Uint8Array>}
 */
async function resolveWorkerBytes(input) {
  if (input.buffer) {
    return toUint8Array(input.buffer);
  }
  if (input.filePath && input.mountRoot) {
    return readVerifiedFileInWorker(input.filePath, input.mountRoot, input.maxBytes);
  }
  throw new Error('Worker task requires either buffer or filePath + mountRoot.');
}

/**
 * Converts a `Uint8Array` or `ArrayBuffer` into an exact-length `Uint8Array`.
 *
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {Uint8Array}
 */
function toUint8Array(input) {
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

/**
 * Returns an exact-length `ArrayBuffer` slice for APIs such as `hyparquet`.
 *
 * @param {Uint8Array} u8
 * @returns {ArrayBuffer}
 */
function toExactArrayBuffer(u8) {
  if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength && u8.buffer instanceof ArrayBuffer) {
    return u8.buffer;
  }
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

/**
 * Normalises a cell value to a JSON-safe scalar for inspection and SQLite insertion.
 *
 * @param {unknown} val
 * @returns {string | number | boolean | null}
 */
function normaliseScalar(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string') {
    return val;
  }
  if (typeof val === 'bigint') {
    const asNum = Number(val);
    return Number.isSafeInteger(asNum) ? asNum : val.toString();
  }
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

/**
 * Normalises a scalar into a value accepted by `node:sqlite` prepared statement parameters.
 *
 * @param {string | number | boolean | null} val
 * @returns {string | number | null}
 */
function toSqliteParam(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  return val;
}

/**
 * Infers a column type from observed non-null values.
 *
 * @param {unknown[]} values
 * @returns {'integer' | 'real' | 'boolean' | 'date' | 'string' | 'null' | 'mixed'}
 */
function inferColumnType(values) {
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of values) {
    if (raw === null || raw === undefined || raw === '') continue;
    if (typeof raw === 'boolean') {
      seen.add('boolean');
    } else if (typeof raw === 'number') {
      seen.add(Number.isInteger(raw) ? 'integer' : 'real');
    } else if (typeof raw === 'bigint') {
      seen.add('integer');
    } else if (raw instanceof Date) {
      seen.add('date');
    } else {
      seen.add('string');
    }
    if (seen.size > 2) return 'mixed';
  }
  if (seen.size === 0) return 'null';
  if (seen.size === 1) {
    return /** @type {'integer' | 'real' | 'boolean' | 'date' | 'string'} */ ([...seen][0]);
  }
  if (seen.has('integer') && seen.has('real') && seen.size === 2) {
    return 'real';
  }
  return 'mixed';
}

/**
 * Maps an inferred column type to a SQLite column affinity.
 *
 * @param {string} inferredType
 * @returns {'INTEGER' | 'REAL' | 'TEXT'}
 */
function toSqliteAffinity(inferredType) {
  if (inferredType === 'integer' || inferredType === 'boolean') return 'INTEGER';
  if (inferredType === 'real') return 'REAL';
  return 'TEXT';
}

/**
 * Ensures every column name is non-empty and unique.
 *
 * @param {string[]} rawNames
 * @returns {string[]}
 */
function deduplicateColumns(rawNames) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  return rawNames.map((raw, idx) => {
    const base = String(raw ?? '').trim() || `col_${idx + 1}`;
    const prev = counts.get(base) ?? 0;
    counts.set(base, prev + 1);
    return prev === 0 ? base : `${base}_${prev + 1}`;
  });
}

/**
 * Parses a tabular file buffer into rows, column names, and format metadata.
 *
 * @param {{
 *   buffer?: Uint8Array | ArrayBuffer,
 *   filePath?: string,
 *   mountRoot?: string,
 *   maxBytes?: number,
 *   format: 'csv' | 'tsv' | 'jsonl' | 'xlsx' | 'parquet',
 *   sheet?: string,
 *   delimiter?: string,
 *   maxRows?: number,
 * }} opts
 * @returns {Promise<{
 *   format: string,
 *   sheetNames?: string[],
 *   selectedSheet?: string,
 *   columns: string[],
 *   rows: Array<Record<string, string | number | boolean | null>>,
 *   totalRows: number,
 *   truncated: boolean,
 * }>}
 */
export async function parseTabularBuffer(opts) {
  const u8 = await resolveWorkerBytes(opts);
  const rowCap = Math.min(MAX_PARSE_ROWS, Math.max(1, Number(opts.maxRows ?? MAX_PARSE_ROWS)));

  if (opts.format === 'csv' || opts.format === 'tsv') {
    const papaMod = await import('papaparse');
    const Papa = /** @type {typeof import('papaparse')} */ (papaMod.default ?? papaMod);
    const text = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('utf8');
    const parsed = Papa.parse(text, {
      header: true,
      dynamicTyping: true,
      skipEmptyLines: 'greedy',
      delimiter: opts.delimiter ?? (opts.format === 'tsv' ? '\t' : ''),
    });
    const rawRows = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(parsed.data) ? parsed.data : []);
    const rawCols =
      Array.isArray(parsed.meta?.fields) && parsed.meta.fields.length > 0
        ? parsed.meta.fields
        : rawRows[0]
          ? Object.keys(rawRows[0])
          : [];
    const columns = deduplicateColumns(rawCols);
    const truncated = rawRows.length > rowCap;
    const sliced = rawRows.slice(0, rowCap).map((r) => {
      /** @type {Record<string, string | number | boolean | null>} */
      const out = {};
      for (let i = 0; i < columns.length; i += 1) {
        const srcKey = rawCols[i] ?? columns[i];
        out[columns[i]] = normaliseScalar(r?.[srcKey]);
      }
      return out;
    });
    return {
      format: opts.format,
      columns,
      rows: sliced,
      totalRows: rawRows.length,
      truncated,
    };
  }

  if (opts.format === 'jsonl') {
    const text = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('utf8');
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    /** @type {Set<string>} */
    const colSet = new Set();
    /** @type {Array<Record<string, unknown>>} */
    const parsedRows = [];
    const limit = Math.min(lines.length, rowCap);
    for (let i = 0; i < limit; i += 1) {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const k of Object.keys(obj)) colSet.add(k);
        parsedRows.push(/** @type {Record<string, unknown>} */ (obj));
      } else {
        colSet.add('value');
        parsedRows.push({ value: obj });
      }
    }
    const columns = [...colSet];
    const rows = parsedRows.map((r) => {
      /** @type {Record<string, string | number | boolean | null>} */
      const out = {};
      for (const col of columns) {
        out[col] = normaliseScalar(r[col]);
      }
      return out;
    });
    return {
      format: 'jsonl',
      columns,
      rows,
      totalRows: lines.length,
      truncated: lines.length > rowCap,
    };
  }

  if (opts.format === 'xlsx') {
    const { default: readXlsxFile } = await import('read-excel-file/node');
    const buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
    const sheets = await readXlsxFile(buf);
    if (!Array.isArray(sheets) || sheets.length === 0) {
      return {
        format: 'xlsx',
        sheetNames: [],
        selectedSheet: undefined,
        columns: [],
        rows: [],
        totalRows: 0,
        truncated: false,
      };
    }
    const sheetNames = sheets.map((s) => String(s.sheet));
    const chosen = opts.sheet ? sheets.find((s) => String(s.sheet) === opts.sheet) : sheets[0];
    if (!chosen) {
      throw new Error(`Sheet "${opts.sheet}" not found. Available sheets: ${sheetNames.join(', ')}`);
    }
    const grid = Array.isArray(chosen.data) ? chosen.data : [];
    if (grid.length === 0) {
      return {
        format: 'xlsx',
        sheetNames,
        selectedSheet: String(chosen.sheet),
        columns: [],
        rows: [],
        totalRows: 0,
        truncated: false,
      };
    }
    const headerRow = grid[0].map((cell, idx) =>
      cell === null || cell === undefined ? `col_${idx + 1}` : String(cell)
    );
    const columns = deduplicateColumns(headerRow);
    const dataRows = grid.slice(1);
    const truncated = dataRows.length > rowCap;
    const rows = dataRows.slice(0, rowCap).map((arr) => {
      /** @type {Record<string, string | number | boolean | null>} */
      const out = {};
      for (let i = 0; i < columns.length; i += 1) {
        out[columns[i]] = normaliseScalar(arr[i]);
      }
      return out;
    });
    return {
      format: 'xlsx',
      sheetNames,
      selectedSheet: String(chosen.sheet),
      columns,
      rows,
      totalRows: dataRows.length,
      truncated,
    };
  }

  if (opts.format === 'parquet') {
    const { parquetMetadata, parquetReadObjects } = await import('hyparquet');
    const ab = toExactArrayBuffer(u8);
    const meta = parquetMetadata(ab);
    const totalRows = Number(meta.num_rows ?? 0);
    const readEnd = Math.min(totalRows, rowCap);
    const rawObjects = readEnd > 0 ? await parquetReadObjects({ file: ab, rowStart: 0, rowEnd: readEnd }) : [];
    const schemaCols = Array.isArray(meta.schema)
      ? meta.schema
          .slice(1)
          .filter((el) => el.name && !el.num_children)
          .map((el) => el.name)
      : [];
    const rawCols = schemaCols.length > 0 ? schemaCols : rawObjects[0] ? Object.keys(rawObjects[0]) : [];
    const columns = deduplicateColumns(rawCols);
    const rows = rawObjects.map((r) => {
      /** @type {Record<string, string | number | boolean | null>} */
      const out = {};
      for (let i = 0; i < columns.length; i += 1) {
        const srcKey = rawCols[i] ?? columns[i];
        out[columns[i]] = normaliseScalar(r?.[srcKey]);
      }
      return out;
    });
    return {
      format: 'parquet',
      columns,
      rows,
      totalRows,
      truncated: totalRows > rowCap,
    };
  }

  throw new Error(`Unsupported tabular format: ${String(opts.format)}`);
}

/**
 * Inspects a tabular file buffer, returning schema, inferred column types, sheet names (`.xlsx`),
 * row count, and bounded sample rows.
 *
 * @param {{
 *   buffer?: Uint8Array | ArrayBuffer,
 *   filePath?: string,
 *   mountRoot?: string,
 *   maxBytes?: number,
 *   format: 'csv' | 'tsv' | 'jsonl' | 'xlsx' | 'parquet',
 *   sheet?: string,
 *   delimiter?: string,
 *   sampleRows?: number,
 * }} payload
 * @returns {Promise<{
 *   format: string,
 *   sheetNames?: string[],
 *   selectedSheet?: string,
 *   rowCount: number,
 *   truncated: boolean,
 *   columns: Array<{ name: string, type: string, nonNullCount: number }>,
 *   sampleRows: Array<Record<string, string | number | boolean | null>>,
 * }>}
 */
export async function dataInspect(payload) {
  const sampleLimit = Math.min(MAX_SAMPLE_ROWS, Math.max(0, Number(payload.sampleRows ?? DEFAULT_SAMPLE_ROWS)));
  const parsed = await parseTabularBuffer({
    buffer: payload.buffer,
    filePath: payload.filePath,
    mountRoot: payload.mountRoot,
    maxBytes: payload.maxBytes,
    format: payload.format,
    sheet: payload.sheet,
    delimiter: payload.delimiter,
  });

  const columns = parsed.columns.map((name) => {
    const values = parsed.rows.map((r) => r[name]);
    let nonNullCount = 0;
    for (const v of values) {
      if (v !== null && v !== undefined && v !== '') nonNullCount += 1;
    }
    return {
      name,
      type: inferColumnType(values),
      nonNullCount,
    };
  });

  return {
    format: parsed.format,
    ...(parsed.sheetNames ? { sheetNames: parsed.sheetNames } : {}),
    ...(parsed.selectedSheet ? { selectedSheet: parsed.selectedSheet } : {}),
    rowCount: parsed.totalRows,
    truncated: parsed.truncated,
    columns,
    sampleRows: parsed.rows.slice(0, sampleLimit),
  };
}

/**
 * Escapes a string literal for DuckDB single-quoted SQL paths and options.
 *
 * @param {string} val
 * @returns {string}
 */
function escapeDuckDbLiteral(val) {
  return `'${String(val).replace(/\\/g, '/').replace(/'/g, "''")}'`;
}

/**
 * Verifies a file path inside the worker without reading the entire file into memory.
 *
 * @param {string} filePath
 * @param {string} mountRoot
 * @param {number} [maxBytes=26214400]
 * @returns {Promise<{ realFile: string, size: number }>}
 */
async function verifyFilePathInWorker(filePath, mountRoot, maxBytes = 25 * 1024 * 1024) {
  const [realRoot, realFile] = await Promise.all([realpath(mountRoot), realpath(filePath)]);
  const rel = path.relative(realRoot, realFile);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('File path escaped mounted root during worker verification.');
  }
  const info = await stat(realFile);
  if (!info.isFile()) {
    throw new Error('Target path is not a regular file.');
  }
  if (info.size > maxBytes) {
    throw new Error(`File exceeds ${maxBytes} byte limit (${info.size} bytes).`);
  }
  return { realFile, size: info.size };
}

/**
 * Converts a DuckDB result cell into a JSON-safe scalar value.
 *
 * @param {unknown} val
 * @returns {unknown}
 */
function normaliseDuckDbValue(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') {
    const asNum = Number(val);
    return Number.isSafeInteger(asNum) ? asNum : val.toString();
  }
  if (typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string') {
    return val;
  }
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  if (typeof val === 'object') {
    if (typeof (/** @type {any} */ (val).toString) === 'function' && val.constructor?.name?.startsWith('DuckDB')) {
      return String(val);
    }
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
  return String(val);
}

/**
 * Determines whether a `dataQuery` call should auto-route through DuckDB.
 *
 * @param {Array<{ format: string, filePath?: string, mountRoot?: string, sizeBytes?: number }>} tables
 * @returns {boolean}
 */
export function shouldUseDuckDbFastPath(tables) {
  if (!Array.isArray(tables) || tables.length === 0) return false;
  const allSupported = tables.every(
    (t) =>
      Boolean(t.filePath && t.mountRoot) &&
      (t.format === 'csv' || t.format === 'tsv' || t.format === 'jsonl' || t.format === 'parquet')
  );
  if (!allSupported) return false;
  return tables.some(
    (t) => t.format === 'parquet' || (Number.isFinite(t.sizeBytes) && Number(t.sizeBytes) > DUCKDB_FAST_PATH_BYTES)
  );
}

/**
 * Executes a validated read-only SQL query over mounted files using an ephemeral in-memory DuckDB instance.
 *
 * @param {{
 *   tables: Array<{
 *     name: string,
 *     filePath?: string,
 *     mountRoot?: string,
 *     maxBytes?: number,
 *     sizeBytes?: number,
 *     format: 'csv' | 'tsv' | 'jsonl' | 'xlsx' | 'parquet',
 *     sheet?: string,
 *     delimiter?: string,
 *   }>,
 * }} payload
 * @param {string} sql
 * @param {number} maxRows
 * @param {number} maxOutputBytes
 * @param {number} start
 */
async function runDuckDbQuery(payload, sql, maxRows, maxOutputBytes, start) {
  const duckdb = await loadDuckDb();
  const instance = await duckdb.DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  try {
    /** @type {Array<{ name: string, format: string, rowCount: number, columns: string[] }>} */
    const boundTables = [];
    for (const tbl of payload.tables) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tbl.name)) {
        throw new Error(`Invalid SQL table name "${tbl.name}". Use letters, digits, and underscores only.`);
      }
      if (!tbl.filePath || !tbl.mountRoot) {
        throw new Error('DuckDB fast path requires filePath and mountRoot.');
      }
      const { realFile } = await verifyFilePathInWorker(tbl.filePath, tbl.mountRoot, tbl.maxBytes);
      const quotedPath = escapeDuckDbLiteral(realFile);
      const ident = quoteSqliteIdent(tbl.name);

      if (tbl.format === 'parquet') {
        await conn.run(`CREATE TABLE ${ident} AS SELECT * FROM read_parquet(${quotedPath})`);
      } else if (tbl.format === 'jsonl') {
        await conn.run(`CREATE TABLE ${ident} AS SELECT * FROM read_json_auto(${quotedPath})`);
      } else if (tbl.format === 'csv' || tbl.format === 'tsv') {
        const delim = tbl.delimiter ?? (tbl.format === 'tsv' ? '\t' : '');
        const opts = delim
          ? `read_csv_auto(${quotedPath}, header=true, delim=${escapeDuckDbLiteral(delim)})`
          : `read_csv_auto(${quotedPath}, header=true)`;
        await conn.run(`CREATE TABLE ${ident} AS SELECT * FROM ${opts}`);
      } else {
        throw new Error(`Unsupported DuckDB fast-path format: ${tbl.format}`);
      }

      const descReader = await conn.runAndReadAll(`DESCRIBE ${ident}`);
      const cols = descReader.getRowObjects().map((/** @type {Record<string, unknown>} */ r) => String(r.column_name));
      const countReader = await conn.runAndReadAll(`SELECT COUNT(*) AS _c FROM ${ident}`);
      const countRows = countReader.getRowObjects();
      const rowCount = countRows[0]?._c !== undefined ? Number(countRows[0]._c) : 0;

      boundTables.push({
        name: tbl.name,
        format: tbl.format,
        rowCount: Number.isFinite(rowCount) ? rowCount : 0,
        columns: cols,
      });
    }

    // Lock down external access after binding validated views so DuckDB replacement scans
    // (e.g. SELECT * FROM '/etc/passwd') cannot read arbitrary host files.
    await conn.run('SET enable_external_access = false');

    const wrappedSql = `SELECT * FROM (${sql}) AS _lmcp_q LIMIT ${maxRows + 1}`;
    const reader = await conn.runAndReadAll(wrappedSql);
    const columns = reader.columnNames();
    const rawRows = reader.getRowObjects();

    /** @type {Array<Record<string, unknown>>} */
    const outRows = [];
    let truncated = false;
    let usedBytes = 2; // []

    for (const rawRow of rawRows) {
      if (outRows.length >= maxRows) {
        truncated = true;
        break;
      }
      /** @type {Record<string, unknown>} */
      const plain = {};
      for (const [k, v] of Object.entries(rawRow)) {
        plain[k] = normaliseDuckDbValue(v);
      }
      const encodedLen = Buffer.byteLength(JSON.stringify(plain), 'utf8') + 1;
      if (outRows.length > 0 && usedBytes + encodedLen > maxOutputBytes) {
        truncated = true;
        break;
      }
      usedBytes += encodedLen;
      outRows.push(plain);
    }

    return {
      engine: /** @type {'duckdb-memory'} */ ('duckdb-memory'),
      tables: boundTables,
      columns,
      rows: outRows,
      rowCount: outRows.length,
      truncated,
      elapsedMs: Date.now() - start,
    };
  } finally {
    conn.closeSync?.();
    instance.closeSync?.();
  }
}

/**
 * Executes a validated read-only SQL query over one or more tabular buffers.
 * Automatically routes Parquet and large (> 5 MiB) CSV/JSONL files through lazy-loaded
 * `@duckdb/node-api`, falling back transparently to in-memory `node:sqlite` if unavailable or failing.
 *
 * @param {{
 *   tables: Array<{
 *     name: string,
 *     buffer?: Uint8Array | ArrayBuffer,
 *     filePath?: string,
 *     mountRoot?: string,
 *     maxBytes?: number,
 *     sizeBytes?: number,
 *     format: 'csv' | 'tsv' | 'jsonl' | 'xlsx' | 'parquet',
 *     sheet?: string,
 *     delimiter?: string,
 *   }>,
 *   sql: string,
 *   maxRows?: number,
 *   maxOutputBytes?: number,
 *   engine?: 'auto' | 'sqlite' | 'duckdb',
 * }} payload
 * @returns {Promise<{
 *   engine: 'sqlite-memory' | 'duckdb-memory',
 *   tables: Array<{ name: string, format: string, rowCount: number, columns: string[] }>,
 *   columns: string[],
 *   rows: Array<Record<string, unknown>>,
 *   rowCount: number,
 *   truncated: boolean,
 *   elapsedMs: number,
 * }>}
 */
export async function dataQuery(payload) {
  const start = Date.now();
  const check = validateReadOnlySql(payload.sql, { allowExplain: false });
  if (!check.ok) {
    throw new Error(check.reason);
  }
  const maxRows = Math.min(MAX_QUERY_ROWS, Math.max(1, Number(payload.maxRows ?? DEFAULT_QUERY_ROWS)));
  const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, Math.max(1024, Number(payload.maxOutputBytes ?? MAX_OUTPUT_BYTES)));

  const requestedEngine = payload.engine ?? 'auto';
  const tryDuckDb =
    requestedEngine === 'duckdb' || (requestedEngine === 'auto' && shouldUseDuckDbFastPath(payload.tables));

  if (tryDuckDb) {
    try {
      return await runDuckDbQuery(payload, check.sql, maxRows, maxOutputBytes, start);
    } catch {
      // Transparently fall back to node:sqlite when DuckDB is unavailable or fails on a query.
    }
  }

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    /** @type {Array<{ name: string, format: string, rowCount: number, columns: string[] }>} */
    const boundTables = [];

    for (const tbl of payload.tables) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tbl.name)) {
        throw new Error(`Invalid SQL table name "${tbl.name}". Use letters, digits, and underscores only.`);
      }
      const parsed = await parseTabularBuffer({
        buffer: tbl.buffer,
        filePath: tbl.filePath,
        mountRoot: tbl.mountRoot,
        maxBytes: tbl.maxBytes,
        format: tbl.format,
        sheet: tbl.sheet,
        delimiter: tbl.delimiter,
      });
      const cols = parsed.columns.length > 0 ? parsed.columns : ['_empty'];
      const colDefs = cols.map((col) => {
        const inferred = inferColumnType(parsed.rows.slice(0, 500).map((r) => r[col]));
        return `${quoteSqliteIdent(col)} ${toSqliteAffinity(inferred)}`;
      });
      db.exec(`CREATE TABLE ${quoteSqliteIdent(tbl.name)} (${colDefs.join(', ')})`);

      if (parsed.rows.length > 0 && parsed.columns.length > 0) {
        const placeholders = cols.map(() => '?').join(', ');
        const insertStmt = db.prepare(
          `INSERT INTO ${quoteSqliteIdent(tbl.name)} (${cols.map(quoteSqliteIdent).join(', ')}) VALUES (${placeholders})`
        );
        db.exec('BEGIN');
        try {
          for (const row of parsed.rows) {
            insertStmt.run(...cols.map((c) => toSqliteParam(row[c])));
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }

      boundTables.push({
        name: tbl.name,
        format: parsed.format,
        rowCount: parsed.rows.length,
        columns: parsed.columns,
      });
    }

    db.exec('PRAGMA query_only = ON');

    const stmt = db.prepare(check.sql);

    /** @type {Array<Record<string, unknown>>} */
    const outRows = [];
    /** @type {string[]} */
    let columns = [];
    let truncated = false;
    let usedBytes = 2; // []

    for (const rawRow of stmt.iterate()) {
      const rowObj = /** @type {Record<string, unknown>} */ (rawRow);
      if (columns.length === 0) {
        columns = Object.keys(rowObj);
      }
      if (outRows.length >= maxRows) {
        truncated = true;
        break;
      }
      /** @type {Record<string, unknown>} */
      const plain = {};
      for (const [k, v] of Object.entries(rowObj)) {
        plain[k] = typeof v === 'bigint' ? (Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()) : v;
      }
      const encodedLen = Buffer.byteLength(JSON.stringify(plain), 'utf8') + 1;
      if (outRows.length > 0 && usedBytes + encodedLen > maxOutputBytes) {
        truncated = true;
        break;
      }
      usedBytes += encodedLen;
      outRows.push(plain);
    }
    return {
      engine: 'sqlite-memory',
      tables: boundTables,
      columns,
      rows: outRows,
      rowCount: outRows.length,
      truncated,
      elapsedMs: Date.now() - start,
    };
  } finally {
    db.close();
  }
}
