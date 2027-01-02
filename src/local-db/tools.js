// @ts-check
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import pLimit from 'p-limit';
import Papa from 'papaparse';
import { createTtlCache } from '../shared/cache.js';
import { checkSecretGuard } from '../local-folder/secret-guard.js';
import { scrubSecretsDeep } from '../shared/audit-log.js';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { classifySql, validateReadOnlySql } from '../shared/sql-guard.js';
import {
  classifyRedisCommand,
  describeDbTable,
  executeDbTransaction,
  executeDbWrite,
  executeRedisDbCommand,
  explainDb,
  isTableBlocked,
  listDbSchemas,
  MAX_EXPORT_ROWS,
  MAX_QUERY_ROWS,
  queryDb,
  scanRedisDb,
  testDbConnection,
  withDbAuthCooldown,
} from './drivers/driver-manager.js';

const MAX_EXPORT_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_SAVED_QUERIES = 200;
const MAX_SAVED_QUERY_SQL_BYTES = 32 * 1024; // 32 KiB

/**
 * Neutralises spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) when `escapeFormulas` is enabled.
 *
 * @param {unknown} val
 * @param {boolean} escapeFormulas
 * @returns {unknown}
 */
function sanitizeSpreadsheetCell(val, escapeFormulas) {
  if (val === null || val === undefined) return '';
  const out = typeof val === 'object' ? JSON.stringify(val) : val;
  if (escapeFormulas && typeof out === 'string' && /^[=+\-@\t\r]/.test(out)) {
    return `'${out}`;
  }
  return out;
}

/**
 * Serialises rows to RFC 4180 CSV or TSV text via `papaparse`.
 *
 * @param {string[]} columns
 * @param {Array<Record<string, unknown>>} rows
 * @param {{ delimiter?: string, escapeFormulas?: boolean }} [opts]
 * @returns {string}
 */
function rowsToDelimited(columns, rows, opts = {}) {
  const delimiter = opts.delimiter ?? ',';
  const escapeFormulas = opts.escapeFormulas !== false;
  const data = rows.map((row) => columns.map((c) => sanitizeSpreadsheetCell(row[c], escapeFormulas)));
  const safeFields = columns.map((c) => (escapeFormulas && /^[=+\-@\t\r]/.test(c) ? `'${c}` : c));
  return `${Papa.unparse({ fields: safeFields, data }, { delimiter, newline: '\n' })}\n`;
}

/**
 * Serialises rows to newline-delimited JSON (JSONL).
 *
 * @param {Array<Record<string, unknown>>} rows
 * @returns {string}
 */
function rowsToJsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '');
}

/**
 * Resolves an enabled `DbConnection` by ID, throwing a clean error if missing or disabled.
 *
 * @param {import('./connection-store.js').DbConnectionStore} store
 * @param {string} connectionId
 * @returns {import('../shared/settings-store.js').DbConnection}
 */
function requireEnabledConnection(store, connectionId, ctx = undefined, enforceRemoteTargetOptIn = true) {
  const conn = store.getFull(connectionId);
  if (!conn || !isTargetAllowedForCaller(conn, ctx, { enforceRemoteTargetOptIn, defaultAllow: false })) {
    throw new Error(`Database connection "${connectionId}" not found or not available to remote clients.`);
  }
  if (!conn.enabled) {
    throw new Error(`Database connection "${conn.id}" is currently disabled.`);
  }
  return conn;
}

/**
 * Creates all 10 MCP tools for `Local DB`.
 *
 * @param {{
 *   getStore: () => import('./connection-store.js').DbConnectionStore,
 *   getReadOnly: () => boolean,
 *   isEnforceRemoteTargetOptIn?: () => boolean,
 *   getAuthCooldown?: () => import('../shared/auth-cooldown.js').AuthCooldownTracker | null,
 *   getFolderMounts?: () => import('../local-folder/mount-manager.js').MountManager | null,
 *   getFolderReadOnly?: () => boolean,
 *   schemaCache?: ReturnType<typeof createTtlCache<string, any>>,
 *   savedQueryStore?: {
 *     load?: () => Array<{ id: string, connectionId: string, name: string, sql: string, description: string, updatedAt: string }>,
 *     save?: (queries: Array<{ id: string, connectionId: string, name: string, sql: string, description: string, updatedAt: string }>) => Promise<void> | void,
 *   } | null,
 *   onMetric?: (kind: 'query' | 'write' | 'writeBlocked' | 'approvalRequested' | 'export') => void,
 * }} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createDbTools(deps) {
  const schemaCache = deps.schemaCache ?? createTtlCache({ max: 64, ttlMs: 15_000 });
  /** @type {Map<string, { id: string, connectionId: string, name: string, sql: string, description: string, updatedAt: string }>} */
  const savedQueries = new Map();
  if (deps.savedQueryStore?.load) {
    try {
      for (const q of deps.savedQueryStore.load()) {
        if (savedQueries.size >= MAX_SAVED_QUERIES) break;
        if (q && q.id && q.connectionId && q.sql && Buffer.byteLength(q.sql, 'utf8') <= MAX_SAVED_QUERY_SQL_BYTES) {
          savedQueries.set(q.id, q);
        }
      }
    } catch {
      // Ignore corrupt saved query state and start empty.
    }
  }
  const persistSavedQueries = async () => {
    if (deps.savedQueryStore?.save) {
      await deps.savedQueryStore.save([...savedQueries.values()]);
    }
  };
  const {
    getStore,
    getReadOnly,
    isEnforceRemoteTargetOptIn = () => true,
    getAuthCooldown = () => null,
    getFolderMounts,
    getFolderReadOnly,
    onMetric = () => {},
  } = deps;
  const getMountedRootPaths = () => {
    const mm = getFolderMounts ? getFolderMounts() : null;
    if (!mm || typeof mm.listMounts !== 'function') return [];
    return mm
      .listMounts()
      .map((m) => String(m.rootPath || ''))
      .filter(Boolean);
  };

  return [
    {
      name: 'db_list_connections',
      title: 'List Database Connections',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description:
        'List all configured Local DB connections with driver type, safety limits, and health status (credentials are never returned).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      zodSchema: z.object({}),
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      handler: async (_args, ctx) => {
        const enforceRemote = isEnforceRemoteTargetOptIn();
        const connections = getStore()
          .listPublic()
          .filter((c) =>
            isTargetAllowedForCaller(c, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
          );
        return {
          count: connections.length,
          readOnly: getReadOnly(),
          connections,
        };
      },
    },

    {
      name: 'db_test_connection',
      title: 'Test Database Connection',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description:
        'Run a read-only connectivity check against a named database connection and return server version and latency.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Connection slug ID (from db_list_connections).' },
        },
        required: ['connection_id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        try {
          const res = await withDbAuthCooldown(conn, getAuthCooldown(), () => testDbConnection(conn));
          store.recordTestResult(conn.id, true, null, res.version);
          return { connectionId: conn.id, driver: conn.driver, ...res };
        } catch (err) {
          const msg = String(
            scrubSecretsDeep(err instanceof Error ? err.message : String(err), store.getAllSecretValues(), {
              minLen: 4,
              redactInline: true,
            })
          );
          store.recordTestResult(conn.id, false, msg);
          throw new Error(`Connection test failed for "${conn.id}": ${msg}`);
        }
      },
    },

    {
      name: 'db_list_schemas',
      title: 'List Database Tables & Views',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description: 'List tables and views in a named database connection (excluding any configured blockedTables).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Connection slug ID.' },
        },
        required: ['connection_id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        const cacheKey = `${conn.id}:schemas`;
        let objects = /** @type {Awaited<ReturnType<typeof listDbSchemas>> | undefined} */ (schemaCache.get(cacheKey));
        const cached = objects !== undefined;
        if (!objects) {
          objects = await withDbAuthCooldown(conn, getAuthCooldown(), () => listDbSchemas(conn));
          schemaCache.set(cacheKey, objects);
        }
        const blocked = new Set((conn.blockedTables ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
        const visibleObjects =
          blocked.size > 0 ? objects.filter((item) => !isTableBlocked(blocked, item.name, item.schema)) : objects;
        store.recordUse(conn.id);
        onMetric('query');
        return {
          connectionId: conn.id,
          driver: conn.driver,
          count: visibleObjects.length,
          cached,
          objects: visibleObjects,
        };
      },
    },

    {
      name: 'db_describe_table',
      title: 'Describe Database Table',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description: 'Inspect columns, data types, nullability, primary keys, and indexes for a table or view.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
        table: z.string().min(1).max(128),
        schema: z.string().min(1).max(128).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Connection slug ID.' },
          table: { type: 'string', description: 'Table or view name.' },
          schema: {
            type: 'string',
            description: 'Optional schema name (defaults to public on Postgres, main on SQLite).',
          },
        },
        required: ['connection_id', 'table'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        const tableName = String(args.table);
        const schemaName = typeof args.schema === 'string' ? args.schema : undefined;
        const blocked = new Set((conn.blockedTables ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
        const defaultSchema =
          schemaName || (conn.driver === 'postgres' ? 'public' : conn.driver === 'duckdb' ? 'main' : undefined);
        if (isTableBlocked(blocked, tableName, defaultSchema)) {
          throw new Error(`Access denied: table "${tableName}" is in blockedTables for this connection.`);
        }
        const cacheKey = `${conn.id}:table:${schemaName || ''}:${tableName}`;
        let info = /** @type {Awaited<ReturnType<typeof describeDbTable>> | undefined} */ (schemaCache.get(cacheKey));
        const cached = info !== undefined;
        if (!info) {
          info = await withDbAuthCooldown(conn, getAuthCooldown(), () => describeDbTable(conn, tableName, schemaName));
          schemaCache.set(cacheKey, info);
        } else if (isTableBlocked(blocked, info.table, info.schema)) {
          throw new Error(`Access denied: table "${tableName}" is in blockedTables for this connection.`);
        }
        store.recordUse(conn.id);
        onMetric('query');
        return { connectionId: conn.id, driver: conn.driver, cached, ...info };
      },
    },

    {
      name: 'db_query',
      title: 'Run Read-Only SQL Query',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description:
        'Execute a read-only SELECT/WITH SQL query on a named connection. Enforces sql-guard, read-only transactions, blockedTables, redactedColumns, max 1,000 rows, and 64 KiB cap.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
        max_rows: z.number().int().min(1).max(MAX_QUERY_ROWS).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Connection slug ID.' },
          sql: { type: 'string', description: 'Single-statement read-only SELECT or WITH SQL query.' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional query parameters.',
          },
          max_rows: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_QUERY_ROWS,
            description: 'Maximum rows to return (default connection maxRows, cap 1,000).',
          },
        },
        required: ['connection_id', 'sql'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        const res = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          queryDb(conn, String(args.sql), {
            params: Array.isArray(args.params) ? args.params : [],
            maxRows: typeof args.max_rows === 'number' ? args.max_rows : undefined,
            mountedRoots: conn.driver === 'duckdb' && conn.allowMountedFiles ? getMountedRootPaths() : [],
          })
        );
        store.recordUse(conn.id);
        onMetric('query');
        return {
          connectionId: conn.id,
          driver: conn.driver,
          rowCount: res.rows.length,
          ...res,
        };
      },
    },

    {
      name: 'db_explain',
      title: 'Explain SQL Query Plan',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description:
        'Return the query execution plan (EXPLAIN / EXPLAIN QUERY PLAN) for a validated read-only SQL query.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Connection slug ID.' },
          sql: { type: 'string', description: 'Single-statement read-only SELECT or WITH SQL query to explain.' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional query parameters.',
          },
        },
        required: ['connection_id', 'sql'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        const plan = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          explainDb(conn, String(args.sql), Array.isArray(args.params) ? args.params : [], {
            mountedRoots: conn.driver === 'duckdb' && conn.allowMountedFiles ? getMountedRootPaths() : [],
          })
        );
        store.recordUse(conn.id);
        onMetric('query');
        return {
          connectionId: conn.id,
          driver: conn.driver,
          plan,
        };
      },
    },

    {
      name: 'db_execute',
      title: 'Execute Approved SQL Write',
      category: 'write',
      requiredScope: 'db:write',
      readOnlyAllowed: false,
      description:
        'Execute a write or DDL SQL statement on an allowWrites connection. Requires ApprovalQueue approval with SQL preview; destructive DDL (DROP/TRUNCATE/ALTER) cannot be session-granted.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Connection slug ID (must have allowWrites enabled).' },
          sql: { type: 'string', description: 'Single SQL write statement (INSERT, UPDATE, DELETE, CREATE, etc.).' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional parameters.',
          },
        },
        required: ['connection_id', 'sql'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (getReadOnly()) {
          onMetric('writeBlocked');
          throw new Error('Local DB is currently in Read-Only mode. Disable Read-Only mode to execute SQL writes.');
        }
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        if (!conn.allowWrites) {
          onMetric('writeBlocked');
          throw new Error(
            `Connection "${conn.id}" is read-only. Enable "Allow Writes" for this connection in the Local DB dashboard first.`
          );
        }

        const sql = String(args.sql);
        const info = classifySql(sql, { dialect: conn.driver });
        if (info.multiStatement) {
          onMetric('writeBlocked');
          throw new Error('Multi-statement SQL batches are not permitted in db_execute.');
        }
        if (!info.firstKeyword) {
          throw new Error('SQL statement is empty.');
        }
        const isDestructiveDdl =
          info.grantable === false ||
          info.kind === 'ddl' ||
          ['DROP', 'TRUNCATE', 'ALTER'].includes(String(info.firstKeyword || '').toUpperCase());

        if (typeof ctx?.requestApproval !== 'function') {
          onMetric('writeBlocked');
          throw new Error('Operator approval queue is unavailable; refusing unapproved SQL write.');
        }

        onMetric('approvalRequested');
        const decision = await ctx.requestApproval('db_execute', `${conn.id} (${info.firstKeyword || info.kind})`, {
          scopeKey: isDestructiveDdl ? undefined : `db:${conn.id}:write`,
          grantable: !isDestructiveDdl,
          preview: {
            kind: 'sql',
            title: `SQL ${info.kind.toUpperCase()} on ${conn.name} (${conn.id})`,
            language: 'sql',
            sql,
            fields: {
              Connection: `${conn.name} (${conn.id})`,
              Driver: conn.driver,
              Statement: info.firstKeyword || info.kind,
              DestructiveDDL: isDestructiveDdl ? 'Yes (always requires explicit approval)' : 'No',
            },
          },
        });
        if (!decision?.approved) {
          onMetric('writeBlocked');
          const reason = decision?.reason ? `: ${decision.reason}` : '';
          throw new Error(`Operator denied db_execute${reason}`);
        }

        // Re-check live policy & connection flags after operator approval (prevents TOCTOU drift)
        if (getReadOnly()) {
          onMetric('writeBlocked');
          throw new Error('Local DB switched to Read-Only mode while awaiting approval; write aborted.');
        }
        const liveConn = requireEnabledConnection(store, conn.id, ctx, isEnforceRemoteTargetOptIn());
        if (!liveConn.allowWrites) {
          onMetric('writeBlocked');
          throw new Error(`Writes were disabled on "${liveConn.id}" while awaiting approval; write aborted.`);
        }

        const res = await withDbAuthCooldown(liveConn, getAuthCooldown(), () =>
          executeDbWrite(liveConn, sql, Array.isArray(args.params) ? args.params : [])
        );
        schemaCache.deleteByPrefix(`${liveConn.id}:`);
        store.recordUse(conn.id);
        onMetric('write');
        return {
          connectionId: conn.id,
          driver: conn.driver,
          classification: info.kind,
          ...res,
        };
      },
    },

    {
      name: 'db_export',
      title: 'Export Query Results to Local Folder',
      category: 'write',
      requiredScope: 'db:write',
      readOnlyAllowed: false,
      description:
        'Run a validated read-only SQL query and export bounded CSV or JSON results (up to 10,000 rows / 5 MiB) to a validated Local Folder mount.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
        format: z.enum(['csv', 'tsv', 'json', 'jsonl']).optional(),
        escape_formulas: z.boolean().optional(),
        mount: z.string().min(1).max(128),
        path: z.string().min(1).max(1024),
        max_rows: z.number().int().min(1).max(MAX_EXPORT_ROWS).optional(),
        overwrite: z.boolean().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Connection slug ID.' },
          sql: { type: 'string', description: 'Single-statement read-only SELECT or WITH SQL query.' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional parameters.',
          },
          format: {
            type: 'string',
            enum: ['csv', 'tsv', 'json', 'jsonl'],
            description: 'Export format (default: csv).',
          },
          escape_formulas: {
            type: 'boolean',
            description: 'Neutralise spreadsheet formula injection in CSV/TSV cells (default: true).',
          },
          mount: { type: 'string', description: 'Target Local Folder mount name.' },
          path: { type: 'string', description: 'Relative output path inside the mount (e.g. "exports/report.csv").' },
          max_rows: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_EXPORT_ROWS,
            description: 'Maximum rows to export (default 2,000, cap 10,000).',
          },
          overwrite: { type: 'boolean', description: 'Overwrite destination file if it exists (default: false).' },
        },
        required: ['connection_id', 'sql', 'mount', 'path'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (getReadOnly() || (getFolderReadOnly && getFolderReadOnly())) {
          onMetric('writeBlocked');
          throw new Error('Export blocked because Local DB or Local Folder is in Read-Only mode.');
        }
        const mounts = getFolderMounts ? getFolderMounts() : null;
        if (!mounts) {
          throw new Error('Local Folder mounts are unavailable; enable Local Folder with at least one writable mount.');
        }
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        const sql = String(args.sql);
        const check = validateReadOnlySql(sql, {
          allowExplain: false,
          allowMountedFiles: conn.driver === 'duckdb' && Boolean(conn.allowMountedFiles),
          dialect: conn.driver,
        });
        if (!check.ok) {
          throw new Error(check.reason || 'db_export only supports single-statement read-only SELECT / WITH queries.');
        }

        const resolved = await mounts.resolvePath({
          mount: String(args.mount),
          path: String(args.path),
          mustExist: false,
        });
        if (resolved.mount.readOnly) {
          onMetric('writeBlocked');
          throw new Error(`Mount "${resolved.mount.name}" is read-only.`);
        }
        if (checkSecretGuard(resolved.relPath, { isWrite: true }).blocked) {
          throw new Error(`Export refused: "${resolved.relPath}" is protected by SecretGuard.`);
        }
        if (!args.overwrite) {
          try {
            await fs.access(resolved.absPath);
            throw new Error(`Output file "${resolved.relPath}" already exists. Pass overwrite: true to replace it.`);
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
          }
        }
        const maxRows = typeof args.max_rows === 'number' ? Math.min(MAX_EXPORT_ROWS, args.max_rows) : 2000;
        const format = args.format === 'json' || args.format === 'jsonl' || args.format === 'tsv' ? args.format : 'csv';
        const escapeFormulas = args.escape_formulas !== false;

        const result = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          queryDb(conn, sql, {
            params: Array.isArray(args.params) ? args.params : [],
            maxRows,
            maxOutputBytes: MAX_EXPORT_BYTES,
            mountedRoots: conn.driver === 'duckdb' && conn.allowMountedFiles ? getMountedRootPaths() : [],
          })
        );

        const payload =
          format === 'json'
            ? `${JSON.stringify({ columns: result.columns, rows: result.rows, truncated: result.truncated }, null, 2)}\n`
            : format === 'jsonl'
              ? rowsToJsonl(result.rows)
              : format === 'tsv'
                ? rowsToDelimited(result.columns, result.rows, { delimiter: '\t', escapeFormulas })
                : rowsToDelimited(result.columns, result.rows, { delimiter: ',', escapeFormulas });

        const byteLen = Buffer.byteLength(payload, 'utf8');
        if (byteLen > MAX_EXPORT_BYTES) {
          throw new Error(`Exported payload (${byteLen} bytes) exceeds the 5 MiB safety cap.`);
        }

        await mounts.verifyWithinMount(path.dirname(resolved.absPath), resolved.mount.name);
        await fs.mkdir(path.dirname(resolved.absPath), { recursive: true });
        await mounts.verifyWithinMount(resolved.absPath, resolved.mount.name);
        if (!args.overwrite) {
          try {
            await fs.writeFile(resolved.absPath, payload, { encoding: 'utf8', flag: 'wx' });
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') {
              throw new Error(`Output file "${resolved.relPath}" already exists. Pass overwrite: true to replace it.`);
            }
            throw err;
          }
        } else {
          try {
            const existingStat = await fs.lstat(resolved.absPath);
            if (existingStat.isSymbolicLink()) {
              throw new Error(`Output path "${resolved.relPath}" must not be a symbolic link.`);
            }
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') throw err;
          }
          const tmpPath = `${resolved.absPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
          const oNoFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
          const tmpFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | oNoFollow;
          let fh;
          try {
            fh = await fs.open(tmpPath, tmpFlags, 0o600);
            await fh.writeFile(payload, 'utf8');
            await fh.close();
            fh = undefined;
            await mounts.verifyWithinMount(resolved.absPath, resolved.mount.name);
            await fs.rename(tmpPath, resolved.absPath);
          } catch (err) {
            if (fh) await fh.close().catch(() => {});
            await fs.rm(tmpPath, { force: true }).catch(() => {});
            throw err;
          }
        }

        store.recordUse(conn.id);
        onMetric('export');
        return {
          connectionId: conn.id,
          format,
          mount: resolved.mount.name,
          path: resolved.relPath,
          rowCount: result.rows.length,
          bytesWritten: byteLen,
          truncated: result.truncated,
          redactedColumns: result.redactedColumns,
        };
      },
    },

    {
      name: 'db_redis_scan',
      title: 'Scan Redis Keys (Bounded)',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description:
        'Scan keys in a Redis connection using bounded cursor-based SCAN (COUNT <= 200, max 20 iterations, max 1,000 keys) while automatically filtering out configured blockedKeyPrefixes.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
        match: z.string().min(1).max(256).optional(),
        count: z.number().int().min(1).max(200).optional(),
        max_keys: z.number().int().min(1).max(1000).optional(),
        cursor: z.string().min(1).max(64).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Redis connection slug ID.' },
          match: { type: 'string', description: 'Optional glob pattern (default "*").' },
          count: { type: 'integer', minimum: 1, maximum: 200, description: 'Per-iteration SCAN COUNT hint (max 200).' },
          max_keys: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum keys to return (max 1,000).' },
          cursor: { type: 'string', description: 'Optional cursor to resume from a previous scan.' },
        },
        required: ['connection_id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        const res = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          scanRedisDb(conn, {
            match: typeof args.match === 'string' ? args.match : undefined,
            count: typeof args.count === 'number' ? args.count : undefined,
            maxKeys: typeof args.max_keys === 'number' ? args.max_keys : undefined,
            cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
          })
        );
        store.recordUse(conn.id);
        onMetric('query');
        return {
          connectionId: conn.id,
          driver: conn.driver,
          ...res,
        };
      },
    },

    {
      name: 'db_redis_command',
      title: 'Run Policy-Guarded Redis Command',
      category: 'write',
      requiredScope: 'db:read',
      acceptedScopes: ['db:read', 'db:write'],
      readOnlyAllowed: true,
      description:
        'Execute an allowlisted Redis read/write command on a named connection. Enforces blockedKeyPrefixes, safe INFO sections, Read-Only Mode, and ApprovalQueue gating on writes.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).max(64),
        command: z.string().min(1).max(32),
        args: z
          .array(z.union([z.string(), z.number(), z.boolean()]))
          .max(100)
          .optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Redis connection slug ID.' },
          command: {
            type: 'string',
            description:
              'Allowlisted Redis command (read: PING, DBSIZE, INFO, GET, MGET, HGETALL, LRANGE, SMEMBERS, ZRANGE, etc.; write: SET, DEL, EXPIRE, HSET, LPUSH, SADD, ZADD, etc.).',
          },
          args: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean'] },
            description: 'Command arguments.',
          },
        },
        required: ['connection_id', 'command'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connection_id), ctx, isEnforceRemoteTargetOptIn());
        const cmdArgs = Array.isArray(args.args) ? args.args : [];
        const classified = classifyRedisCommand(String(args.command));

        if (classified.kind === 'blocked') {
          onMetric('writeBlocked');
          throw new Error(`Redis command "${classified.command}" is permanently blocked for security.`);
        }
        if (classified.kind === 'unsupported') {
          onMetric('writeBlocked');
          throw new Error(`Redis command "${args.command}" is not in the Local DB allowlist.`);
        }

        if (classified.kind === 'write') {
          const callerScopes = Array.isArray(ctx?.scopes) ? ctx.scopes : [];
          if (!callerScopes.includes('*') && !callerScopes.includes('db:write')) {
            onMetric('writeBlocked');
            throw new Error(`Insufficient scope: Redis write command "${classified.command}" requires "db:write".`);
          }
          if (getReadOnly()) {
            onMetric('writeBlocked');
            throw new Error(
              `Local DB is in Read-Only mode. Disable Read-Only mode to execute Redis write "${classified.command}".`
            );
          }
          if (!conn.allowWrites) {
            onMetric('writeBlocked');
            throw new Error(
              `Connection "${conn.id}" is read-only. Enable "Allow Writes" in the Local DB dashboard first.`
            );
          }
          if (typeof ctx?.requestApproval !== 'function') {
            onMetric('writeBlocked');
            throw new Error('Operator approval queue is unavailable; refusing unapproved Redis write.');
          }
          onMetric('approvalRequested');
          const previewCmd = `${classified.command} ${cmdArgs.slice(0, 6).map(String).join(' ')}`.trim();
          const decision = await ctx.requestApproval('db_redis_command', `${conn.id} (${classified.command})`, {
            scopeKey: `db:${conn.id}:write`,
            grantable: classified.command !== 'DEL',
            preview: {
              kind: 'structured',
              title: `Redis ${classified.command} on ${conn.name} (${conn.id})`,
              fields: {
                Connection: `${conn.name} (${conn.id})`,
                Command: previewCmd.slice(0, 240),
                ArgCount: String(cmdArgs.length),
              },
            },
          });
          if (!decision?.approved) {
            onMetric('writeBlocked');
            const reason = decision?.reason ? `: ${decision.reason}` : '';
            throw new Error(`Operator denied db_redis_command${reason}`);
          }
          if (getReadOnly()) {
            onMetric('writeBlocked');
            throw new Error('Local DB switched to Read-Only mode while awaiting approval; Redis write aborted.');
          }
          const liveConn = requireEnabledConnection(store, conn.id, ctx, isEnforceRemoteTargetOptIn());
          if (!liveConn.allowWrites) {
            onMetric('writeBlocked');
            throw new Error(`Writes were disabled on "${liveConn.id}" while awaiting approval; Redis write aborted.`);
          }
          const res = await withDbAuthCooldown(liveConn, getAuthCooldown(), () =>
            executeRedisDbCommand(liveConn, classified.command, cmdArgs)
          );
          store.recordUse(liveConn.id);
          onMetric('write');
          return { connectionId: liveConn.id, driver: liveConn.driver, ...res };
        }

        const res = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          executeRedisDbCommand(conn, classified.command, cmdArgs)
        );
        store.recordUse(conn.id);
        onMetric('query');
        return { connectionId: conn.id, driver: conn.driver, ...res };
      },
    },
    {
      name: 'db_transaction',
      title: 'Execute Database Transaction',
      category: 'write',
      requiredScope: 'db:write',
      description:
        'Execute multiple SQL statements atomically inside BEGIN/COMMIT with automatic ROLLBACK on error (supports dryRun). Rejects Redis connections.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          connection_id: z.string().min(1).max(64),
          statements: z
            .array(
              z
                .object({
                  sql: z.string().min(1).max(32_768),
                  params: z.array(z.unknown()).max(100).optional(),
                })
                .strict()
            )
            .min(1)
            .max(50),
          dry_run: z.boolean().optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string' },
          statements: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sql: { type: 'string' },
                params: { type: 'array' },
              },
              required: ['sql'],
              additionalProperties: false,
            },
          },
          dry_run: { type: 'boolean', description: 'Execute statements then ROLLBACK without committing.' },
        },
        required: ['connection_id', 'statements'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const dryRun = Boolean(args.dry_run);
        const store = getStore();
        const conn = requireEnabledConnection(
          store,
          String(args.connection_id || ''),
          ctx,
          isEnforceRemoteTargetOptIn()
        );
        if (conn.driver === 'redis') {
          throw new Error('Transactions are not supported for Redis connections; use db_redis_command.');
        }
        const statements = Array.isArray(args.statements)
          ? /** @type {Array<{ sql: string, params?: unknown[] }>} */ (args.statements)
          : [];
        let hasDestructive = false;
        let allReadOnly = true;
        for (const st of statements) {
          const sqlStr = String(st?.sql ?? '');
          const stCls = classifySql(sqlStr, { dialect: conn.driver });
          if (stCls.multiStatement) {
            throw new Error('Multi-statement SQL batches are not permitted inside db_transaction.');
          }
          if (
            stCls.grantable === false ||
            stCls.kind === 'ddl' ||
            ['DROP', 'TRUNCATE', 'ALTER', 'RENAME'].includes(String(stCls.firstKeyword || '').toUpperCase())
          ) {
            hasDestructive = true;
          }
          const roCheck = validateReadOnlySql(sqlStr, {
            allowExplain: true,
            allowMountedFiles: false,
            dialect: conn.driver,
          });
          if (!roCheck.ok) {
            allReadOnly = false;
          }
        }
        const requiresWriteApproval = !dryRun || !allReadOnly;
        if (requiresWriteApproval && getReadOnly()) {
          onMetric('writeBlocked');
          throw new Error(
            dryRun
              ? 'Read-Only Mode is active. db_transaction dry_run with non-read-only statements is blocked.'
              : 'Read-Only Mode is active. db_transaction is blocked.'
          );
        }
        if (requiresWriteApproval && !conn.allowWrites) {
          onMetric('writeBlocked');
          throw new Error(`Writes are disabled on database connection "${conn.id}".`);
        }
        if (dryRun && hasDestructive) {
          throw new Error(
            'DDL, non-grantable, or implicit-commit statements are not permitted in db_transaction dry_run mode.'
          );
        }
        let execConn = conn;
        if (requiresWriteApproval) {
          const PREVIEW_CAP = 4000;
          const formattedStatements = statements.map((s, i) => `-- [${i + 1}] ${String(s?.sql ?? '').trim()}`);
          const fullPreviewSql = formattedStatements.join('\n');
          const isTruncated = fullPreviewSql.length > PREVIEW_CAP;
          let previewSql = fullPreviewSql;
          let omittedStatements = 0;
          if (isTruncated) {
            let offset = 0;
            for (const stmtText of formattedStatements) {
              if (offset >= PREVIEW_CAP) omittedStatements += 1;
              offset += stmtText.length + 1;
            }
            const omittedNote =
              omittedStatements > 0
                ? `; ${omittedStatements} statement(s) omitted`
                : '; final statement partially shown';
            previewSql = `${fullPreviewSql.slice(0, PREVIEW_CAP)}\n-- [TRUNCATED: showing first ${PREVIEW_CAP} of ${fullPreviewSql.length} chars${omittedNote}]`;
          }
          onMetric('approvalRequested');
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'db_transaction',
            summary: `${conn.id}: ${statements.length} statement(s)${dryRun ? ' (dry_run)' : ''}`,
            opts: {
              scopeKey: hasDestructive || isTruncated ? undefined : `db:${conn.id}:write`,
              grantable: !hasDestructive && !isTruncated,
              preview: {
                kind: 'sql',
                title: `SQL Transaction${dryRun ? ' (Dry Run)' : ''} on ${conn.name} (${conn.id})`,
                language: 'sql',
                sql: previewSql,
                fields: {
                  Connection: `${conn.name} (${conn.id})`,
                  Driver: conn.driver,
                  Statements: String(statements.length),
                  DryRun: dryRun ? 'Yes (executes then ROLLBACK)' : 'No',
                  DestructiveDDL: hasDestructive ? 'Yes (always requires explicit approval)' : 'No',
                  ...(isTruncated
                    ? {
                        Truncated: `Yes (showing first ${PREVIEW_CAP} of ${fullPreviewSql.length} chars; explicit approval required)`,
                      }
                    : {}),
                },
              },
            },
            getReadOnly,
            revalidate: () => {
              execConn = requireEnabledConnection(store, conn.id, ctx, isEnforceRemoteTargetOptIn());
              if (!execConn.allowWrites) {
                onMetric('writeBlocked');
                throw new Error(
                  `Writes were disabled on "${execConn.id}" while awaiting approval; transaction aborted.`
                );
              }
            },
          });
        }
        const res = await withDbAuthCooldown(execConn, getAuthCooldown(), () =>
          executeDbTransaction(execConn, statements, { dryRun })
        );
        if (!dryRun) {
          schemaCache.deleteByPrefix(`${execConn.id}:`);
        }
        store.recordUse(execConn.id);
        onMetric(dryRun ? 'query' : 'write');
        return { connectionId: execConn.id, driver: execConn.driver, ...res };
      },
    },
    {
      name: 'db_saved_query_list',
      title: 'List Saved Database Queries',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description: 'List saved parameterised SQL queries, optionally filtered by connectionId.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ connection_id: z.string().max(64).optional() }).strict(),
      inputSchema: {
        type: 'object',
        properties: { connection_id: { type: 'string' } },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const enforceRemote = isEnforceRemoteTargetOptIn();
        const connFilter = typeof args.connection_id === 'string' ? args.connection_id.trim() : '';
        if (connFilter) {
          requireEnabledConnection(store, connFilter, ctx, enforceRemote);
        }
        const list = [...savedQueries.values()].filter((q) => {
          if (connFilter && q.connectionId !== connFilter) return false;
          const c = store.getFull(q.connectionId);
          return Boolean(
            c && isTargetAllowedForCaller(c, ctx, { enforceRemoteTargetOptIn: enforceRemote, defaultAllow: false })
          );
        });
        return { count: list.length, queries: list };
      },
    },
    {
      name: 'db_saved_query_save',
      title: 'Save Database Query',
      category: 'write',
      requiredScope: 'db:write',
      description: 'Save or update a named parameterised SQL query for a database connection.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().max(64).optional(),
          connection_id: z.string().min(1).max(64),
          name: z.string().min(1).max(120),
          sql: z.string().min(1).max(MAX_SAVED_QUERY_SQL_BYTES),
          description: z.string().max(240).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Optional saved query slug ID.' },
          connection_id: { type: 'string' },
          name: { type: 'string' },
          sql: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['connection_id', 'name', 'sql'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (getReadOnly()) throw new Error('Read-Only Mode is active. db_saved_query_save is blocked.');
        const store = getStore();
        const conn = requireEnabledConnection(
          store,
          String(args.connection_id || ''),
          ctx,
          isEnforceRemoteTargetOptIn()
        );
        const name = String(args.name || '')
          .trim()
          .slice(0, 120);
        const sql = String(args.sql || '').trim();
        if (!name || !sql) throw new Error('name and sql are required.');
        if (Buffer.byteLength(sql, 'utf8') > MAX_SAVED_QUERY_SQL_BYTES) {
          throw new Error(`Saved query SQL exceeds the ${MAX_SAVED_QUERY_SQL_BYTES} byte limit.`);
        }
        const id =
          typeof args.id === 'string' && args.id.trim()
            ? args.id
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9_-]/g, '-')
                .slice(0, 48)
            : `q_${crypto.randomBytes(4).toString('hex')}`;
        const existing = savedQueries.get(id);
        if (existing && existing.connectionId !== conn.id) {
          throw new Error(
            `Saved query "${id}" already belongs to connection "${existing.connectionId}"; refusing cross-connection overwrite.`
          );
        }
        if (!existing && savedQueries.size >= MAX_SAVED_QUERIES) {
          throw new Error(`Saved query limit reached (${MAX_SAVED_QUERIES}). Delete an unused query first.`);
        }
        const rec = {
          id,
          connectionId: conn.id,
          name,
          sql,
          description: typeof args.description === 'string' ? args.description.trim().slice(0, 240) : '',
          updatedAt: new Date().toISOString(),
        };
        savedQueries.set(id, rec);
        await persistSavedQueries();
        return { ok: true, query: rec };
      },
    },
    {
      name: 'db_saved_query_delete',
      title: 'Delete Saved Database Query',
      category: 'write',
      requiredScope: 'db:write',
      description: 'Delete a saved SQL query by ID.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ id: z.string().min(1).max(64) }).strict(),
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (getReadOnly()) throw new Error('Read-Only Mode is active. db_saved_query_delete is blocked.');
        const id = String(args.id || '').trim();
        const existing = savedQueries.get(id);
        if (!existing) {
          return { ok: true, id, deleted: false };
        }
        const store = getStore();
        requireEnabledConnection(store, existing.connectionId, ctx, isEnforceRemoteTargetOptIn());
        const deleted = savedQueries.delete(id);
        if (deleted) await persistSavedQueries();
        return { ok: true, id, deleted };
      },
    },
    {
      name: 'db_saved_query_run',
      title: 'Run Saved Database Query',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description: 'Execute a saved SQL query with optional bound parameters (enforces write/read-only guards).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().min(1).max(64),
          params: z.array(z.unknown()).max(100).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          params: { type: 'array' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const id = String(args.id || '').trim();
        const saved = savedQueries.get(id);
        if (!saved) throw new Error(`Saved query "${id}" not found.`);
        const store = getStore();
        const conn = requireEnabledConnection(store, saved.connectionId, ctx, isEnforceRemoteTargetOptIn());
        const params = Array.isArray(args.params) ? args.params : [];
        const cls = classifySql(saved.sql, { dialect: conn.driver });
        if (cls.kind !== 'read' && cls.kind !== 'explain') {
          if (getReadOnly() || !conn.allowWrites) {
            onMetric('writeBlocked');
            throw new Error(`Saved query "${id}" is a write query and writes are blocked.`);
          }
          const rawScopes = ctx?.scopes;
          const scopeSet =
            rawScopes instanceof Set
              ? rawScopes
              : Array.isArray(rawScopes)
                ? new Set(rawScopes.map((s) => String(s)))
                : null;
          if (!scopeSet || (!scopeSet.has('db:write') && !scopeSet.has('*'))) {
            onMetric('writeBlocked');
            throw new Error(`Saved query "${id}" is a write query and requires the "db:write" scope.`);
          }
          const isDestructive =
            cls.grantable === false ||
            cls.kind === 'ddl' ||
            ['DROP', 'TRUNCATE', 'ALTER'].includes(String(cls.firstKeyword || '').toUpperCase());
          let execConn = conn;
          onMetric('approvalRequested');
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'db_saved_query_run',
            summary: `${conn.id}: ${saved.name}`,
            opts: {
              scopeKey: isDestructive ? undefined : `db:${conn.id}:write`,
              grantable: !isDestructive,
              preview: {
                kind: 'sql',
                title: `Saved SQL ${cls.kind.toUpperCase()} "${saved.name}" on ${conn.name} (${conn.id})`,
                language: 'sql',
                sql: saved.sql.slice(0, 4000),
              },
            },
            getReadOnly,
            revalidate: () => {
              execConn = requireEnabledConnection(store, conn.id, ctx, isEnforceRemoteTargetOptIn());
              if (!execConn.allowWrites) {
                onMetric('writeBlocked');
                throw new Error(`Writes were disabled on "${execConn.id}" while awaiting approval; write aborted.`);
              }
            },
          });
          const res = await withDbAuthCooldown(execConn, getAuthCooldown(), () =>
            executeDbWrite(execConn, saved.sql, params)
          );
          schemaCache.deleteByPrefix(`${execConn.id}:`);
          store.recordUse(execConn.id);
          onMetric('write');
          return { ok: true, id, connectionId: execConn.id, readOnly: false, ...res };
        }
        const res = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          queryDb(conn, saved.sql, { params, maxRows: conn.maxRows })
        );
        store.recordUse(conn.id);
        onMetric('query');
        return { ok: true, id, connectionId: conn.id, readOnly: true, ...res };
      },
    },
    {
      name: 'db_schema_diff',
      title: 'Schema Diff & ER Diagram',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description:
        'Introspect one database connection (or diff two connections) and return structured table/column diffs plus a Mermaid erDiagram.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          connection_id: z.string().min(1).max(64),
          compare_connection_id: z.string().min(1).max(64).optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Primary database connection ID.' },
          compare_connection_id: { type: 'string', description: 'Optional second connection ID to diff against.' },
        },
        required: ['connection_id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const connA = requireEnabledConnection(
          store,
          String(args.connection_id || ''),
          ctx,
          isEnforceRemoteTargetOptIn()
        );
        const introspect = async (/** @type {import('../shared/settings-store.js').DbConnection} */ c) => {
          const schemas = await withDbAuthCooldown(c, getAuthCooldown(), () => listDbSchemas(c));
          /** @type {Record<string, Array<{ name: string, type: string, primaryKey: boolean }>>} */
          const tables = {};
          /** @type {Array<{ from: string, to: string, label: string }>} */
          const relations = [];
          const blocked = new Set((c.blockedTables ?? []).map((t) => t.toLowerCase()));
          const targetTables = schemas.slice(0, 60).filter((t) => !isTableBlocked(blocked, t.name, t.schema));
          const limit = pLimit(4);
          const descriptions = await Promise.all(
            targetTables.map((t) =>
              limit(() => withDbAuthCooldown(c, getAuthCooldown(), () => describeDbTable(c, t.name, t.schema)))
            )
          );
          for (let i = 0; i < targetTables.length; i += 1) {
            const t = targetTables[i];
            const desc = descriptions[i];
            tables[t.name] = (desc.columns ?? []).map((/** @type {any} */ col) => ({
              name: String(col.name),
              type: String(col.type || 'TEXT').replace(/\s+/g, '_'),
              primaryKey: Boolean(col.primaryKey),
            }));
            for (const fk of /** @type {any[]} */ (/** @type {any} */ (desc).foreignKeys ?? [])) {
              if (fk.refTable) {
                relations.push({ from: t.name, to: String(fk.refTable), label: String(fk.column || 'fk') });
              }
            }
          }
          return { tables, relations };
        };

        const snapA = await introspect(connA);
        const erLines = ['erDiagram'];
        for (const [tbl, cols] of Object.entries(snapA.tables)) {
          const safeTbl = tbl.replace(/[^A-Za-z0-9_]/g, '_');
          erLines.push(`  ${safeTbl} {`);
          for (const col of cols.slice(0, 30)) {
            const safeType = col.type.replace(/[^A-Za-z0-9_]/g, '_') || 'TEXT';
            const safeCol = col.name.replace(/[^A-Za-z0-9_]/g, '_');
            erLines.push(`    ${safeType} ${safeCol}${col.primaryKey ? ' PK' : ''}`);
          }
          erLines.push('  }');
        }
        for (const rel of snapA.relations) {
          const a = rel.from.replace(/[^A-Za-z0-9_]/g, '_');
          const b = rel.to.replace(/[^A-Za-z0-9_]/g, '_');
          erLines.push(`  ${a} }o--|| ${b} : ${rel.label.replace(/[^A-Za-z0-9_]/g, '_')}`);
        }
        const mermaid = erLines.join('\n');

        if (!args.compare_connection_id) {
          return {
            connectionId: connA.id,
            tableCount: Object.keys(snapA.tables).length,
            tables: snapA.tables,
            mermaid,
          };
        }

        const connB = requireEnabledConnection(
          store,
          String(args.compare_connection_id),
          ctx,
          isEnforceRemoteTargetOptIn()
        );
        const snapB = await introspect(connB);
        const namesA = new Set(Object.keys(snapA.tables));
        const namesB = new Set(Object.keys(snapB.tables));
        const addedTables = [...namesB].filter((n) => !namesA.has(n));
        const removedTables = [...namesA].filter((n) => !namesB.has(n));
        /** @type {Array<{ table: string, addedColumns: string[], removedColumns: string[] }>} */
        const modifiedTables = [];
        for (const name of namesA) {
          if (!namesB.has(name)) continue;
          const colsA = new Set(snapA.tables[name].map((c) => c.name));
          const colsB = new Set(snapB.tables[name].map((c) => c.name));
          const addedColumns = [...colsB].filter((c) => !colsA.has(c));
          const removedColumns = [...colsA].filter((c) => !colsB.has(c));
          if (addedColumns.length > 0 || removedColumns.length > 0) {
            modifiedTables.push({ table: name, addedColumns, removedColumns });
          }
        }
        store.recordUse(connA.id);
        if (connB.id !== connA.id) store.recordUse(connB.id);
        onMetric('query');
        return {
          connectionId: connA.id,
          compareConnectionId: connB.id,
          addedTables,
          removedTables,
          modifiedTables,
          mermaid,
        };
      },
    },
    {
      name: 'db_connection_add',
      title: 'Add Database Connection',
      category: 'write',
      requiredScope: 'db:write',
      description: 'Register or update a database connection (loopback/approval gated; never returns credentials).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().min(1).max(64),
          name: z.string().max(120).optional(),
          driver: z.enum(['sqlite', 'postgres', 'mysql', 'duckdb', 'redis']),
          file_path: z.string().max(1024).optional(),
          host: z.string().max(255).optional(),
          port: z.number().int().min(1).max(65_535).optional(),
          database: z.string().max(128).optional(),
          username: z.string().max(128).optional(),
          allow_writes: z.boolean().optional(),
        })
        .strict(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          driver: { type: 'string', enum: ['sqlite', 'postgres', 'mysql', 'duckdb', 'redis'] },
          file_path: { type: 'string' },
          host: { type: 'string' },
          port: { type: 'number' },
          database: { type: 'string' },
          username: { type: 'string' },
          allow_writes: { type: 'boolean' },
        },
        required: ['id', 'driver'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (getReadOnly()) throw new Error('Read-Only Mode is active. db_connection_add is blocked.');
        if (ctx?.isRemoteClient) {
          throw new Error('db_connection_add is restricted to local loopback callers.');
        }
        onMetric('approvalRequested');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'db_connection_add',
          summary: `Add DB connection "${args.id}" (${args.driver})`,
          opts: { grantable: false },
          getReadOnly,
        });
        const store = getStore();
        const { file_path, allow_writes, ...rest } = args;
        const saved = await store.upsert({
          ...rest,
          ...(file_path !== undefined ? { filePath: file_path } : {}),
          ...(allow_writes !== undefined ? { allowWrites: allow_writes } : {}),
        });
        return { ok: true, connection: saved };
      },
    },
    {
      name: 'db_connection_delete',
      title: 'Delete Database Connection',
      category: 'write',
      requiredScope: 'db:write',
      description: 'Remove a configured database connection by ID (loopback/approval gated).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ id: z.string().min(1).max(64) }).strict(),
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (getReadOnly()) throw new Error('Read-Only Mode is active. db_connection_delete is blocked.');
        if (ctx?.isRemoteClient) {
          throw new Error('db_connection_delete is restricted to local loopback callers.');
        }
        const id = String(args.id || '').trim();
        if (!id) throw new Error('Connection id is required.');
        onMetric('approvalRequested');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'db_connection_delete',
          summary: `Delete DB connection "${id}"`,
          opts: { grantable: false },
          getReadOnly,
        });
        const store = getStore();
        const deleted = (await store.delete(id)).deleted;
        return { ok: true, id, deleted };
      },
    },
  ];
}
