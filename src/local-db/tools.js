// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createTtlCache } from '../shared/cache.js';
import { checkSecretGuard } from '../local-folder/secret-guard.js';
import { scrubSecretsDeep } from '../shared/audit-log.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { classifySql, validateReadOnlySql } from '../shared/sql-guard.js';
import {
  classifyRedisCommand,
  describeDbTable,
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

/**
 * Escapes a single CSV cell per RFC 4180.
 *
 * @param {unknown} val
 * @returns {string}
 */
function csvCell(val) {
  if (val === null || val === undefined) return '';
  const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialises rows to CSV text.
 *
 * @param {string[]} columns
 * @param {Array<Record<string, unknown>>} rows
 * @returns {string}
 */
function rowsToCsv(columns, rows) {
  const header = columns.map(csvCell).join(',');
  const lines = [header];
  for (const row of rows) {
    lines.push(columns.map((c) => csvCell(row[c])).join(','));
  }
  return `${lines.join('\n')}\n`;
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
 *   onMetric?: (kind: 'query' | 'write' | 'writeBlocked' | 'approvalRequested' | 'export') => void,
 * }} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createDbTools(deps) {
  const schemaCache = deps.schemaCache ?? createTtlCache({ max: 64, ttlMs: 15_000 });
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
        connectionId: z.string().min(1).max(64),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Connection slug ID (from db_list_connections).' },
        },
        required: ['connectionId'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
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
        connectionId: z.string().min(1).max(64),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Connection slug ID.' },
        },
        required: ['connectionId'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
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
        connectionId: z.string().min(1).max(64),
        table: z.string().min(1).max(128),
        schema: z.string().min(1).max(128).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Connection slug ID.' },
          table: { type: 'string', description: 'Table or view name.' },
          schema: {
            type: 'string',
            description: 'Optional schema name (defaults to public on Postgres, main on SQLite).',
          },
        },
        required: ['connectionId', 'table'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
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
        'Execute a single read-only SELECT / WITH SQL query against a named connection. Enforces sql-guard, read-only transactions, blockedTables, redactedColumns, row caps (max 1,000), and a 64 KiB output cap.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connectionId: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
        maxRows: z.number().int().min(1).max(MAX_QUERY_ROWS).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Connection slug ID.' },
          sql: { type: 'string', description: 'Single-statement read-only SELECT or WITH SQL query.' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional query parameters.',
          },
          maxRows: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_QUERY_ROWS,
            description: 'Maximum rows to return (default connection maxRows, cap 1,000).',
          },
        },
        required: ['connectionId', 'sql'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
        const res = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          queryDb(conn, String(args.sql), {
            params: Array.isArray(args.params) ? args.params : [],
            maxRows: typeof args.maxRows === 'number' ? args.maxRows : undefined,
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
        connectionId: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Connection slug ID.' },
          sql: { type: 'string', description: 'Single-statement read-only SELECT or WITH SQL query to explain.' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional query parameters.',
          },
        },
        required: ['connectionId', 'sql'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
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
        'Execute a single write or DDL SQL statement against a connection that has allowWrites enabled. Always requires explicit operator approval via ApprovalQueue with an SQL preview; destructive DDL (DROP, TRUNCATE, ALTER) cannot be session-granted.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connectionId: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Connection slug ID (must have allowWrites enabled).' },
          sql: { type: 'string', description: 'Single SQL write statement (INSERT, UPDATE, DELETE, CREATE, etc.).' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional parameters.',
          },
        },
        required: ['connectionId', 'sql'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (getReadOnly()) {
          onMetric('writeBlocked');
          throw new Error('Local DB is currently in Read-Only mode. Disable Read-Only mode to execute SQL writes.');
        }
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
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
          info.kind === 'ddl' || ['DROP', 'TRUNCATE', 'ALTER'].includes(String(info.firstKeyword || '').toUpperCase());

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
        connectionId: z.string().min(1).max(64),
        sql: z.string().min(1).max(32_768),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .max(100)
          .optional(),
        format: z.enum(['csv', 'json']).optional(),
        mount: z.string().min(1).max(128),
        path: z.string().min(1).max(1024),
        maxRows: z.number().int().min(1).max(MAX_EXPORT_ROWS).optional(),
        overwrite: z.boolean().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Connection slug ID.' },
          sql: { type: 'string', description: 'Single-statement read-only SELECT or WITH SQL query.' },
          params: {
            type: 'array',
            items: { type: ['string', 'number', 'boolean', 'null'] },
            description: 'Optional positional parameters.',
          },
          format: { type: 'string', enum: ['csv', 'json'], description: 'Export format (default: csv).' },
          mount: { type: 'string', description: 'Target Local Folder mount name.' },
          path: { type: 'string', description: 'Relative output path inside the mount (e.g. "exports/report.csv").' },
          maxRows: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_EXPORT_ROWS,
            description: 'Maximum rows to export (default 2,000, cap 10,000).',
          },
          overwrite: { type: 'boolean', description: 'Overwrite destination file if it exists (default: false).' },
        },
        required: ['connectionId', 'sql', 'mount', 'path'],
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
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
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
        const maxRows = typeof args.maxRows === 'number' ? Math.min(MAX_EXPORT_ROWS, args.maxRows) : 2000;
        const format = args.format === 'json' ? 'json' : 'csv';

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
            : rowsToCsv(result.columns, result.rows);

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
          const tmpPath = `${resolved.absPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
          try {
            await fs.writeFile(tmpPath, payload, 'utf8');
            await mounts.verifyWithinMount(resolved.absPath, resolved.mount.name);
            await fs.rename(tmpPath, resolved.absPath);
          } catch (err) {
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
        connectionId: z.string().min(1).max(64),
        match: z.string().min(1).max(256).optional(),
        count: z.number().int().min(1).max(200).optional(),
        maxKeys: z.number().int().min(1).max(1000).optional(),
        cursor: z.string().min(1).max(64).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Redis connection slug ID.' },
          match: { type: 'string', description: 'Optional glob pattern (default "*").' },
          count: { type: 'integer', minimum: 1, maximum: 200, description: 'Per-iteration SCAN COUNT hint (max 200).' },
          maxKeys: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum keys to return (max 1,000).' },
          cursor: { type: 'string', description: 'Optional cursor to resume from a previous scan.' },
        },
        required: ['connectionId'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
        const res = await withDbAuthCooldown(conn, getAuthCooldown(), () =>
          scanRedisDb(conn, {
            match: typeof args.match === 'string' ? args.match : undefined,
            count: typeof args.count === 'number' ? args.count : undefined,
            maxKeys: typeof args.maxKeys === 'number' ? args.maxKeys : undefined,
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
        'Execute a strictly allowlisted Redis read or write command against a named Redis connection. Enforces blockedKeyPrefixes on all key arguments, safe INFO sections only, Read-Only Mode, and ApprovalQueue gating on writes.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connectionId: z.string().min(1).max(64),
        command: z.string().min(1).max(32),
        args: z
          .array(z.union([z.string(), z.number(), z.boolean()]))
          .max(100)
          .optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'Redis connection slug ID.' },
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
        required: ['connectionId', 'command'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const store = getStore();
        const conn = requireEnabledConnection(store, String(args.connectionId), ctx, isEnforceRemoteTargetOptIn());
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
  ];
}
