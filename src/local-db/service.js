// @ts-check
/**
 * `Local DB` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Read-first, approval-gated write database inspector supporting built-in `node:sqlite`
 * plus lazy-loaded PostgreSQL (`pg`) and MySQL (`mysql2`), with encrypted credential
 * isolation, `sql-guard`, `blockedTables`, `redactedColumns`, and bounded `local-folder` exports.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { scrubSecretsDeep } from '../shared/audit-log.js';
import { createTtlCache } from '../shared/cache.js';
import { createPanelHtmlLoader, McpServiceBase } from '../shared/mcp-service-base.js';
import { DEFAULT_DB_SETTINGS } from '../shared/settings-store.js';
import { DbConnectionStore } from './connection-store.js';
import { closeAllDbPools, resetDbPool, testDbConnection, withDbAuthCooldown } from './drivers/driver-manager.js';
import { createDbTools } from './tools.js';

export const MCP_APP_DB_PANEL_URI = 'ui://local-db/panel.html';

const loadDbPanelHtml = createPanelHtmlLoader(import.meta.url, 'mcp-app/panel.html');

/**
 * `Local DB` MCP service (`id: 'db'`, `routePrefix: '/db'`).
 */
export class LocalDbService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   toolsetProfile?: 'full' | 'compact',
   *   disabledTools?: string[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   settingsStore?: import('../shared/settings-store.js').SettingsStore | null,
   *   connectionStore?: DbConnectionStore | null,
   *   getDbSettings?: () => import('../shared/settings-store.js').DbServiceSettings,
   *   getFolderMounts?: () => import('../local-folder/mount-manager.js').MountManager | null,
   *   getFolderReadOnly?: () => boolean,
   *   getDashboardUrl?: () => string,
   *   isGlobalReadOnly?: () => boolean,
   *   isEnforceRemoteTargetOptIn?: () => boolean,
   *   authCooldown?: import('../shared/auth-cooldown.js').AuthCooldownTracker | null,
   *   onStatusChanged?: () => void,
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'db',
      name: 'Local DB',
      description:
        'Read-first SQLite, DuckDB, PostgreSQL, MySQL, and Redis inspector with approval-gated writes and bounded exports.',
      routePrefix: '/db',
      dashboardPath: '/db',
      scopes: ['db:read', 'db:write'],
      enabled: options.enabled ?? false,
      trayEnabled: options.trayEnabled ?? false,
      readOnly: options.readOnly ?? false,
      toolsetProfile: options.toolsetProfile,
      isGlobalReadOnly: options.isGlobalReadOnly,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
    });

    this._settingsStore = options.settingsStore ?? null;
    this._authCooldown = options.authCooldown ?? null;
    this._getDbSettings =
      options.getDbSettings ?? (() => this._settingsStore?.get().services?.db ?? DEFAULT_DB_SETTINGS);
    this._getFolderMounts = options.getFolderMounts;
    this._getFolderReadOnly = options.getFolderReadOnly;
    this._getDashboardUrl = options.getDashboardUrl ?? (() => 'http://127.0.0.1:8933');
    this._onStatusChanged = options.onStatusChanged ?? (() => {});

    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.disabledTools = new Set(options.disabledTools ?? []);
    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = this.enabled ? 'running' : 'stopped';
    /** @type {ReturnType<typeof createTtlCache<string, any>>} */
    this._schemaCache = createTtlCache({ max: 64, ttlMs: 15_000 });

    this._telemetry = {
      totalRequests: 0,
      queriesRun: 0,
      writesExecuted: 0,
      writesBlocked: 0,
      approvalsRequested: 0,
      exportsRun: 0,
    };

    const notifyChange = (/** @type {string | undefined} */ connId) => {
      this.invalidateSchemaCache(connId);
      this.notifyToolsListChanged();
      this._onStatusChanged();
    };

    this._connectionStore =
      options.connectionStore ??
      (this._settingsStore
        ? new DbConnectionStore({ settingsStore: this._settingsStore, onChanged: notifyChange })
        : new DbConnectionStore({
            settingsStore: /** @type {any} */ ({
              get: () => ({ services: { db: this._getDbSettings() } }),
              update: async () => {},
              setDbSecrets: async () => {
                throw new Error('SettingsStore not configured');
              },
            }),
            onChanged: notifyChange,
          }));

    const savedQueriesPath =
      this._settingsStore && typeof (/** @type {any} */ (this._settingsStore).filePath) === 'string'
        ? path.join(path.dirname(/** @type {any} */ (this._settingsStore).filePath), 'db-saved-queries.json')
        : null;
    const savedQueryStore = savedQueriesPath
      ? {
          load: () => {
            try {
              if (!fs.existsSync(savedQueriesPath)) return [];
              const parsed = JSON.parse(fs.readFileSync(savedQueriesPath, 'utf8'));
              return Array.isArray(parsed) ? parsed : [];
            } catch {
              return [];
            }
          },
          save: async (/** @type {Array<Record<string, unknown>>} */ queries) => {
            const dir = path.dirname(savedQueriesPath);
            await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
            const tmp = `${savedQueriesPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
            await fsp.writeFile(tmp, JSON.stringify(queries, null, 2), { encoding: 'utf8', mode: 0o600 });
            await fsp.rename(tmp, savedQueriesPath);
          },
        }
      : null;

    for (const t of createDbTools({
      getStore: () => this._connectionStore,
      getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
      isEnforceRemoteTargetOptIn: () => this._isEnforceRemoteTargetOptIn(),
      getAuthCooldown: () => this._authCooldown,
      getFolderMounts: this._getFolderMounts,
      getFolderReadOnly: this._getFolderReadOnly,
      schemaCache: this._schemaCache,
      savedQueryStore,
      onMetric: (kind) => {
        if (kind === 'query') this._telemetry.queriesRun += 1;
        else if (kind === 'write') this._telemetry.writesExecuted += 1;
        else if (kind === 'writeBlocked') this._telemetry.writesBlocked += 1;
        else if (kind === 'approvalRequested') this._telemetry.approvalsRequested += 1;
        else if (kind === 'export') this._telemetry.exportsRun += 1;
      },
    })) {
      this.registerTool(t);
    }

    this.registerUiResource({
      uri: MCP_APP_DB_PANEL_URI,
      name: 'Local DB',
      title: 'Local DB',
      description: 'Interactive Local DB panel for inspecting database connections, health status, and safety limits.',
      loadHtml: loadDbPanelHtml,
    });

    const buildPanelState = (
      /** @type {Record<string, unknown>} */ ctx,
      /** @type {string | undefined} */ activeTab
    ) => {
      const cfg = this._getDbSettings();
      const dashBase =
        typeof ctx.dashboardUrl === 'string' && ctx.dashboardUrl ? ctx.dashboardUrl : this._getDashboardUrl();
      return {
        isLocalhost: Boolean(ctx.isLocalhost),
        ...(typeof ctx.toolProfile === 'string' ? { toolProfile: ctx.toolProfile } : {}),
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        state: this.state,
        dashboardUrl: `${dashBase.replace(/\/+$/, '')}/db`,
        settings: {
          defaultMaxRows: cfg.defaultMaxRows,
          defaultTimeoutMs: cfg.defaultTimeoutMs,
        },
        connections: this._connectionStore.listPublic(),
        ...(activeTab ? { activeTab } : {}),
      };
    };

    this.registerTool({
      name: 'db_open_panel',
      title: 'Local DB',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description:
        'Open the interactive Local DB panel to inspect configured database connections, health, and safety limits.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: MCP_APP_DB_PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Local DB' },
            { type: 'global', title: 'Local DB' },
          ],
        },
      },
      zodSchema: z.object({
        tab: z.enum(['connections', 'safety']).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['connections', 'safety'],
            description: 'Optional initial tab to open inside the Local DB panel.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => buildPanelState(ctx, typeof args?.tab === 'string' ? args.tab : undefined),
    });

    this.registerTool({
      name: 'db_app_get_state',
      title: 'Get Local DB Panel State',
      category: 'read',
      requiredScope: 'db:read',
      readOnlyAllowed: true,
      description: 'Internal read-only state query for the Local DB panel.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({}),
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      handler: async (_args, ctx) => buildPanelState(ctx, undefined),
    });
  }

  /** @returns {DbConnectionStore} */
  getConnectionStore() {
    return this._connectionStore;
  }

  /**
   * Invalidates cached schema/table metadata for a connection (or all connections when omitted).
   *
   * @param {string} [connId]
   */
  invalidateSchemaCache(connId) {
    if (connId) {
      const normalized = String(connId).trim().toLowerCase();
      if (normalized) {
        this._schemaCache.deleteByPrefix(`${normalized}:`);
        return;
      }
    }
    this._schemaCache.clear();
  }

  /**
   * Tests a named connection and updates in-memory health.
   *
   * @param {string} id
   */
  async testConnection(id) {
    const conn = this._connectionStore.getFull(id);
    if (!conn) throw new Error(`Database connection "${id}" not found.`);
    try {
      const res = await withDbAuthCooldown(conn, this._authCooldown, () => testDbConnection(conn));
      this._connectionStore.recordTestResult(conn.id, true, null, res.version);
      this._onStatusChanged();
      return { connectionId: conn.id, driver: conn.driver, ...res };
    } catch (err) {
      const msg = String(
        scrubSecretsDeep(err instanceof Error ? err.message : String(err), this.getRedactSecrets(), {
          minLen: 4,
          redactInline: true,
        })
      );
      this._connectionStore.recordTestResult(conn.id, false, msg);
      this._onStatusChanged();
      throw new Error(msg);
    }
  }

  /**
   * Resets the cached connection pool for a single connection without dropping other pools.
   * Also invalidates the connection's cached schema metadata. No-op pool close for SQLite.
   *
   * @param {string} id
   */
  async resetPool(id) {
    this.invalidateSchemaCache(id);
    const conn = this._connectionStore.getFull(id);
    if (conn && conn.driver === 'sqlite') return;
    await resetDbPool(id);
  }

  async start() {
    this.enabled = true;
    this.state = 'running';
    this._onStatusChanged();
  }

  /**
   * Returns all active database secrets for gateway error and audit redaction.
   *
   * @returns {string[]}
   */
  getRedactSecrets() {
    return this._connectionStore.getAllSecretValues();
  }

  /**
   * Strips configured database secrets and inline credentials from audit payloads.
   *
   * @override
   * @param {string} _toolName
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  _sanitizeAuditArgs(_toolName, args) {
    return /** @type {Record<string, unknown>} */ (
      scrubSecretsDeep(args ?? {}, this.getRedactSecrets(), { minLen: 4, maxDepth: 8, redactInline: true })
    );
  }

  async stop() {
    await closeAllDbPools();
    await super.stop();
    this._onStatusChanged();
  }

  /**
   * @override
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} _tool
   * @param {unknown} _result
   */
  _onToolExecuted(_tool, _result) {
    this._telemetry.totalRequests += 1;
  }

  /**
   * Wires `ApprovalQueue` with SQL preview support for `db_execute` and propagates real `runtime.clientIp`.
   *
   * @override
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, scopes?: string[], isLocalhost?: boolean, toolProfile?: string, clientIp?: string }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    return {
      ...super._buildToolContext(runtime),
      requestApproval: this._createApprovalRequester(runtime),
    };
  }

  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...snap,
      ...this._telemetry,
    };
  }

  /**
   * Returns a safe public status snapshot for `/api/status`, `/api/db/state`, and `db_status` SSE.
   */
  getStatus() {
    const cfg = this._getDbSettings();
    const connections = this._connectionStore.listPublic();
    return {
      ...super.getStatus(),
      readOnly: this.readOnly || this._isGlobalReadOnly(),
      serviceReadOnly: this.readOnly,
      defaultMaxRows: cfg.defaultMaxRows,
      defaultTimeoutMs: cfg.defaultTimeoutMs,
      connectionCount: connections.length,
      enabledConnectionCount: connections.filter((c) => c.enabled).length,
      writableConnectionCount: connections.filter((c) => c.enabled && c.allowWrites).length,
      connections,
      telemetry: this.getTelemetry(),
    };
  }
}
