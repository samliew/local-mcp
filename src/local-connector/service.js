// @ts-check
/**
 * `Local Connector` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Bridges local/LAN/cloud REST APIs, GraphQL endpoints, OAuth 2.0 services, and
 * outbound webhooks with per-connection allowlists, origin locking, self-port &
 * IMDS protection, `ApprovalQueue` scoped grants, and secret scrubbing.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { createPanelHtmlLoader, McpServiceBase } from '../shared/mcp-service-base.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { DEFAULT_CONNECTOR_SETTINGS, DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';
import { ConnectionStore } from './connection-store.js';
import { ConnectorHttpClient } from './http-client.js';
import { ConnectorOAuthManager } from './oauth.js';
import { sanitizeConnectorArgsForAudit, TokenBucketLimiter } from './policy.js';
import { createConnectorTaskAgentTools } from './task-agent.js';
import { McpFederationManager } from './mcp-federation.js';
import { buildProjectedMcpTools, createMcpFederationTools } from './mcp-federation-tools.js';
import { createConnectorTools } from './tools.js';

export const MCP_APP_CONNECTOR_PANEL_URI = 'ui://local-connector/panel.html';

const loadConnectorPanelHtml = createPanelHtmlLoader(import.meta.url, 'mcp-app/panel.html');

/**
 * Formats an approval summary with short critical fields first (within 200 chars).
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
export function formatConnectorApprovalSummary(toolName, args) {
  /** @type {string[]} */
  const parts = [];
  const priorityKeys = ['connectionId', 'id', 'method', 'path', 'actionId', 'mode', 'preset', 'name', 'enabled'];
  const seen = new Set();
  for (const key of priorityKeys) {
    if (args[key] !== undefined && args[key] !== '') {
      parts.push(`${key}=${typeof args[key] === 'string' ? args[key] : JSON.stringify(args[key])}`);
      seen.add(key);
    }
  }
  for (const [k, v] of Object.entries(args)) {
    if (seen.has(k) || v === undefined || v === '') continue;
    parts.push(`${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  }
  const summary = parts.length > 0 ? `${toolName}: ${parts.join(' ')}` : toolName;
  return summary.length > 200 ? `${summary.slice(0, 197)}...` : summary;
}

/**
 * `Local Connector` MCP service (`id: 'connector'`, `routePrefix: '/connector'`).
 */
export class LocalConnectorService extends McpServiceBase {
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
   *   llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null,
   *   settingsStore?: import('../shared/settings-store.js').SettingsStore | null,
   *   connectionStore?: ConnectionStore | null,
   *   oauthManager?: ConnectorOAuthManager | null,
   *   httpClient?: ConnectorHttpClient | null,
   *   getConnectorSettings?: () => import('../shared/settings-store.js').ConnectorServiceSettings,
   *   getTaskAgentSettings?: () => import('../shared/settings-store.js').TaskAgentSettings,
   *   getBlockedLocalPorts?: () => number[],
   *   getDashboardUrl?: () => string,
   *   isGlobalReadOnly?: () => boolean,
   *   isEnforceRemoteTargetOptIn?: () => boolean,
   *   lookupFn?: import('node:dns/promises').lookup,
   *   authCooldown?: import('../shared/auth-cooldown.js').AuthCooldownTracker | null,
   *   fetchFn?: typeof import('../shared/ssrf-guard.js').pinnedFetch,
   *   mcpClientFactory?: ConstructorParameters<typeof McpFederationManager>[0]['clientFactory'],
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'connector',
      name: 'Local Connector',
      description: 'Authenticated REST/GraphQL APIs, OAuth 2.0 services, Saved Actions, and outbound webhooks.',
      routePrefix: '/connector',
      dashboardPath: '/connector',
      scopes: ['connector:read', 'connector:write'],
      enabled: options.enabled ?? false,
      trayEnabled: options.trayEnabled ?? false,
      readOnly: options.readOnly ?? false,
      toolsetProfile: options.toolsetProfile,
      isGlobalReadOnly: options.isGlobalReadOnly,
      isEnforceRemoteTargetOptIn: options.isEnforceRemoteTargetOptIn,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
      llmRouter: options.llmRouter ?? null,
    });

    /** @type {AsyncLocalStorage<string>} */
    this._requestClientIp = new AsyncLocalStorage();
    this._settingsStore = options.settingsStore ?? null;
    this._authCooldown = options.authCooldown ?? null;
    this._getConnectorSettings =
      options.getConnectorSettings ??
      (() => this._settingsStore?.get().services?.connector ?? DEFAULT_CONNECTOR_SETTINGS);
    this._getTaskAgentSettings = options.getTaskAgentSettings ?? (() => DEFAULT_TASK_AGENT_SETTINGS);
    this._getBlockedLocalPorts = options.getBlockedLocalPorts ?? (() => [8931, 8932, 8933, 4430]);
    this._getDashboardUrl = options.getDashboardUrl ?? (() => 'http://127.0.0.1:8933');
    this._lookupFn = options.lookupFn;

    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.disabledTools = new Set(options.disabledTools ?? []);
    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = this.enabled ? 'running' : 'stopped';

    this._telemetry = {
      totalRequests: 0,
      apiCalls: 0,
      writesBlocked: 0,
      approvalsRequested: 0,
      oauthRefreshes: 0,
      bytesIn: 0,
    };

    this._connectionStore =
      options.connectionStore ??
      (this._settingsStore
        ? new ConnectionStore({
            settingsStore: this._settingsStore,
            onChanged: () => this.notifyToolsListChanged(),
          })
        : new ConnectionStore({
            settingsStore: /** @type {any} */ ({
              get: () => ({ services: { connector: this._getConnectorSettings() } }),
              update: async () => {},
              setConnectorSecrets: async () => {},
            }),
            onChanged: () => this.notifyToolsListChanged(),
          }));

    const getBlockedPortSet = () => new Set(this._getBlockedLocalPorts());

    this._oauthManager =
      options.oauthManager ??
      new ConnectorOAuthManager({
        connectionStore: this._connectionStore,
        getBlockedLocalPorts: getBlockedPortSet,
        fetchFn: options.fetchFn,
        onTokenRefreshed: () => {
          this._telemetry.oauthRefreshes += 1;
        },
      });

    this._httpClient =
      options.httpClient ??
      new ConnectorHttpClient({
        connectionStore: this._connectionStore,
        oauthManager: this._oauthManager,
        getBlockedLocalPorts: getBlockedPortSet,
        onBytesIn: (n) => {
          this._telemetry.bytesIn += n;
        },
        authCooldown: this._authCooldown,
        fetchFn: options.fetchFn,
      });

    this._rateLimiter = new TokenBucketLimiter();
    /** @type {Set<string>} */
    this._projectedMcpToolNames = new Set();
    /** @type {Map<string, string>} */
    this._projectedMcpToolOwners = new Map();

    this._mcpFederation = new McpFederationManager({
      connectionStore: this._connectionStore,
      oauthManager: this._oauthManager,
      getBlockedLocalPorts: getBlockedPortSet,
      lookupFn: options.lookupFn,
      fetchFn: options.fetchFn,
      clientFactory: options.mcpClientFactory,
      onToolsChanged: () => {
        this._syncProjectedMcpTools();
        this.notifyToolsListChanged();
      },
    });

    for (const t of [
      ...createConnectorTools({
        getStore: () => this._connectionStore,
        getHttpClient: () => this._httpClient,
        getOAuthManager: () => this._oauthManager,
        getRateLimiter: () => this._rateLimiter,
        getSettings: () => this._getConnectorSettings(),
        getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
        isEnforceRemoteTargetOptIn: () => this._isEnforceRemoteTargetOptIn(),
        getBlockedLocalPorts: () => this._getBlockedLocalPorts(),
        getDashboardUrl: () => this._getDashboardUrl(),
        getLookupFn: () => this._lookupFn,
        onMetric: (kind) => {
          if (kind === 'apiCall') this._telemetry.apiCalls += 1;
          else if (kind === 'writeBlocked') this._telemetry.writesBlocked += 1;
          else if (kind === 'approvalRequested') this._telemetry.approvalsRequested += 1;
        },
        onConnectionsChanged: () => this.notifyToolsListChanged(),
        onConnectionDeleted: async (id) => {
          await this._mcpFederation.disconnect(id).catch(() => {});
          if (typeof (/** @type {any} */ (this._rateLimiter).reset) === 'function') {
            /** @type {any} */ (this._rateLimiter).reset(id);
          } else if (/** @type {any} */ (this._rateLimiter)._buckets instanceof Map) {
            /** @type {any} */ (this._rateLimiter)._buckets.delete(id);
          }
        },
      }),
      ...createMcpFederationTools({
        getStore: () => this._connectionStore,
        getFederation: () => this._mcpFederation,
        getRateLimiter: () => this._rateLimiter,
        isEffectiveReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
        isEnforceRemoteTargetOptIn: () => this._isEnforceRemoteTargetOptIn(),
        requireApproval: (toolName, summary, opts) => this._requestFederatedApproval(toolName, summary, opts),
        onApiCall: () => {
          this._telemetry.apiCalls += 1;
        },
        onWriteBlocked: () => {
          this._telemetry.writesBlocked += 1;
        },
      }),
      ...createConnectorTaskAgentTools({
        getLlmRouter: () => this._llmRouter,
        getTaskAgentSettings: () => this._getTaskAgentSettings(),
        getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
        getDisabledTools: () => this.disabledTools,
        getToolsMap: () => this._tools,
        buildContext: (signal) => this._buildToolContext({ signal }),
        getTelemetry: () => this._telemetryTracker,
      }),
    ]) {
      this.registerTool(t);
    }

    this.registerUiResource({
      uri: MCP_APP_CONNECTOR_PANEL_URI,
      name: 'Local Connector',
      title: 'Local Connector',
      description: 'Interactive Local Connector panel for inspecting connections, health status, and service limits.',
      loadHtml: loadConnectorPanelHtml,
    });

    const buildPanelState = (
      /** @type {Record<string, unknown>} */ ctx,
      /** @type {string | undefined} */ activeTab
    ) => {
      const cfg = this._getConnectorSettings();
      const dashBase =
        typeof ctx.dashboardUrl === 'string' && ctx.dashboardUrl ? ctx.dashboardUrl : this._getDashboardUrl();
      return {
        isLocalhost: Boolean(ctx.isLocalhost),
        ...(typeof ctx.toolProfile === 'string' ? { toolProfile: ctx.toolProfile } : {}),
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        state: this.state,
        dashboardUrl: `${dashBase.replace(/\/+$/, '')}/connector`,
        settings: {
          maxResponseBytes: cfg.maxResponseBytes,
          timeoutMs: cfg.timeoutMs,
          defaultRateLimitPerMin: cfg.defaultRateLimitPerMin,
        },
        connections: this._connectionStore.listPublic(),
        federatedServers: this._mcpFederation.getStatus(),
        ...(activeTab ? { activeTab } : {}),
      };
    };

    this.registerTool({
      name: 'connector_open_panel',
      title: 'Local Connector',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'Open the interactive Local Connector panel to inspect configured API/webhook connections, health, and limits.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: MCP_APP_CONNECTOR_PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Local Connector' },
            { type: 'global', title: 'Local Connector' },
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
            description: 'Optional initial tab to open inside the Local Connector panel.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => buildPanelState(ctx, typeof args?.tab === 'string' ? args.tab : undefined),
    });

    this.registerTool({
      name: 'connector_app_get_state',
      title: 'Get Local Connector Panel State',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description: 'Internal read-only state query for the Local Connector panel.',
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

  /** @returns {ConnectionStore} */
  getConnectionStore() {
    return this._connectionStore;
  }

  /** @returns {ConnectorOAuthManager} */
  getOAuthManager() {
    return this._oauthManager;
  }

  /** @returns {ConnectorHttpClient} */
  getHttpClient() {
    return this._httpClient;
  }

  /** @returns {McpFederationManager} */
  getMcpFederation() {
    return this._mcpFederation;
  }

  /**
   * Requests operator approval for federated MCP tool calls, propagating caller `clientIp`
   * (via explicit `opts.clientIp` or request-scoped `AsyncLocalStorage`) and honoring `opts.grantable`.
   *
   * @param {string} toolName
   * @param {string} summary
   * @param {{ grantScopeKey?: string, grantable?: boolean, clientIp?: string, preview?: Record<string, unknown>, signal?: AbortSignal }} [opts]
   */
  async _requestFederatedApproval(toolName, summary, opts = {}) {
    if (!this._approvalQueue) {
      throw new Error(`Approval required for ${toolName}, but approval queue is unavailable (fail closed).`);
    }
    this._telemetry.approvalsRequested += 1;
    const rawIp = opts.clientIp ?? this._requestClientIp.getStore();
    const requestApproval = this._createApprovalRequester(
      { clientIp: rawIp, signal: opts.signal },
      { timeoutMs: this.approvalTimeoutMs }
    );
    const decision = await requestApproval(toolName, summary, {
      scopeKey: opts.grantScopeKey,
      grantable: opts.grantable ?? true,
      preview: /** @type {any} */ (opts.preview),
      signal: opts.signal,
    });
    if (!decision.approved) {
      throw new Error(decision.reason || `Operator denied ${toolName}.`);
    }
  }

  /**
   * Re-synchronizes dynamically projected `mcp_<slug>_<toolName>` tools in the registry.
   */
  _syncProjectedMcpTools() {
    for (const prevName of this._projectedMcpToolNames) {
      this._tools.delete(prevName);
    }
    this._projectedMcpToolNames.clear();
    this._projectedMcpToolOwners.clear();
    /** @type {Map<string, string>} */
    const ownerByExposedName = new Map();
    for (const entry of this._mcpFederation.getProjectedTools()) {
      ownerByExposedName.set(entry.tool.exposedName, entry.connection.id);
    }
    const projected = buildProjectedMcpTools({
      getStore: () => this._connectionStore,
      getFederation: () => this._mcpFederation,
      getRateLimiter: () => this._rateLimiter,
      isEffectiveReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
      isEnforceRemoteTargetOptIn: () => this._isEnforceRemoteTargetOptIn(),
      requireApproval: (toolName, summary, opts) => this._requestFederatedApproval(toolName, summary, opts),
      onApiCall: () => {
        this._telemetry.apiCalls += 1;
      },
      onWriteBlocked: () => {
        this._telemetry.writesBlocked += 1;
      },
    });
    for (const tool of projected) {
      if (this._tools.has(tool.name)) continue; // never collide with built-in tools
      const ownerId = ownerByExposedName.get(tool.name);
      if (ownerId) {
        /** @type {any} */ (tool).connectionId = ownerId;
        this._projectedMcpToolOwners.set(tool.name, ownerId);
      }
      this.registerTool(tool);
      this._projectedMcpToolNames.add(tool.name);
    }
  }

  /**
   * @override
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ scopes: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string }} authContext
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, clientIp?: string }} [runtime]
   * @returns {Promise<unknown>}
   */
  callTool(name, args, authContext, runtime = {}) {
    const clientIp =
      typeof runtime.clientIp === 'string' && runtime.clientIp.trim() ? runtime.clientIp.trim() : undefined;
    if (!clientIp) return super.callTool(name, args, authContext, runtime);
    return this._requestClientIp.run(clientIp, () => super.callTool(name, args, authContext, runtime));
  }

  /** @override */
  async _beforeListTools() {
    this._syncProjectedMcpTools();
    await super._beforeListTools();
  }

  /** @override */
  async stop() {
    await this._mcpFederation.stopAll();
    await super.stop();
  }

  /**
   * Returns all active connector secrets for `RestRouter` / gateway error redaction.
   *
   * @returns {string[]}
   */
  getRedactSecrets() {
    return this._connectionStore.getAllSecretValues();
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    const base = super.getStatus();
    const conns = this._connectionStore.listPublic();
    return {
      ...base,
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        connections: {
          total: conns.length,
          enabled: conns.filter((c) => c.enabled).length,
          healthy: conns.filter((c) => c.health.lastTestOk === true).length,
          failing: conns.filter((c) => c.health.lastTestOk === false).length,
        },
      },
    };
  }

  /**
   * @returns {{ totalRequests: number, apiCalls: number, writesBlocked: number, approvalsRequested: number, oauthRefreshes: number, bytesIn: number, sampleCount: number, p50Ms: number, p95Ms: number, topTools: Array<{ tool: string, count: number }> }}
   */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...snap,
      ...this._telemetry,
    };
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
   * Strips any connector secrets and sensitive headers before recording audit entries.
   *
   * @override
   * @param {string} toolName
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  _sanitizeAuditArgs(toolName, args) {
    return sanitizeConnectorArgsForAudit(toolName, args, this.getRedactSecrets());
  }

  /**
   * Checks whether a projected federated `mcp_*` tool is visible to the caller.
   * Matches by explicit `connectionId` first (preventing prefix collisions like `foo` vs `foo-bar`),
   * falls back to longest-prefix matching for unowned entries, and fails closed when unmatched.
   *
   * @override
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   * @param {Record<string, unknown> | undefined} authContext
   */
  _isToolVisibleForCaller(tool, authContext) {
    if (!tool.name.startsWith('mcp_')) return true;
    const rawOwnerId = /** @type {{ connectionId?: unknown }} */ (/** @type {unknown} */ (tool)).connectionId;
    const explicitOwnerId =
      typeof rawOwnerId === 'string' && rawOwnerId ? rawOwnerId : this._projectedMcpToolOwners.get(tool.name);
    const conns = this._connectionStore.list().filter((c) => c.kind === 'mcp-stdio' || c.kind === 'mcp-http');
    let matched;
    if (explicitOwnerId) {
      matched = conns.find((c) => c.id === explicitOwnerId);
    } else if (this._projectedMcpToolNames.has(tool.name)) {
      return false;
    } else {
      const sorted = [...conns].sort((a, b) => b.id.length - a.id.length);
      matched = sorted.find(
        (c) => tool.name.startsWith(`mcp_${c.id}_`) || tool.name.startsWith(`mcp_${c.id.replace(/-/g, '_')}_`)
      );
    }
    if (!matched) return false;
    return isTargetAllowedForCaller(matched, authContext, {
      enforceRemoteTargetOptIn: this._isEnforceRemoteTargetOptIn(),
      defaultAllow: false,
    });
  }

  /**
   * Wires `ApprovalQueue` with `scopeKey` / `grantable` and short-field-first summaries.
   *
   * @override
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, scopes?: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string, clientIp?: string }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    const base = super._buildToolContext(runtime);
    const requestApproval = this._createApprovalRequester(runtime, {
      timeoutMs: this.approvalTimeoutMs,
      grantable: false,
    });
    return {
      ...base,
      requestApproval: async (
        /** @type {string} */ toolName,
        /** @type {Record<string, unknown>} */ args,
        /** @type {{ scopeKey?: string, grantable?: boolean, preview?: import('../shared/approval-queue.js').ApprovalPreview | null }} */ opts = {}
      ) => {
        const sanitized = this._sanitizeAuditArgs(toolName, args);
        const argsSummary = formatConnectorApprovalSummary(toolName, sanitized);
        return requestApproval(toolName, argsSummary, opts);
      },
    };
  }
}
