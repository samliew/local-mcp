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
import { DEFAULT_SECURITY_HEADERS, PayloadTooLargeError, readBoundedRawBody, sendJson } from '../shared/http-utils.js';
import { createPanelHtmlLoader, McpServiceBase } from '../shared/mcp-service-base.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { DEFAULT_CONNECTOR_SETTINGS, DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';
import { ConnectionStore, parseServiceAccountJson } from './connection-store.js';
import { CredentialProfileStore } from './credential-store.js';
import { ConnectorHttpClient, resolveConnectionUrl } from './http-client.js';
import { InboundWebhookQueue, MAX_INBOUND_WEBHOOK_BYTES } from './inbound-webhook-queue.js';
import { ConnectorOAuthManager } from './oauth.js';
import { decide, sanitizeConnectorArgsForAudit, TokenBucketLimiter } from './policy.js';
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
   *   auditStore?: import('../shared/audit-store.js').AuditStore | null,
   *   getAuditStore?: () => import('../shared/audit-store.js').AuditStore | null,
   *   webhookQueue?: InboundWebhookQueue | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null,
   *   settingsStore?: import('../shared/settings-store.js').SettingsStore | null,
   *   connectionStore?: ConnectionStore | null,
   *   credentialStore?: CredentialProfileStore | null,
   *   folderMountResolver?: {
   *     resolvePath: (input: { mount?: string, path?: string, mustExist?: boolean }) => Promise<{ mount: { name: string, readOnly: boolean, allowRemoteMcp?: boolean }, absPath: string, relPath: string }>,
   *     isFolderReadOnly?: () => boolean,
   *     isSecretGuardEnabled?: () => boolean,
   *   } | null,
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

    this._folderMountResolver = options.folderMountResolver ?? null;
    this._credentialStore =
      options.credentialStore ??
      new CredentialProfileStore({
        settingsStore: this._settingsStore,
        onChange: ({ profileId }) => {
          const refs = this._connectionStore ? this._connectionStore.getReferencingConnections(profileId) : [];
          for (const cid of refs) {
            this._httpClient?.clearCache(cid);
            this._httpClient?.invalidateScrubList(cid);
          }
          if (refs.length === 0) {
            this._httpClient?.invalidateScrubList();
          }
          this.notifyToolsListChanged();
        },
      });

    this._connectionStore =
      options.connectionStore ??
      (this._settingsStore
        ? new ConnectionStore({
            settingsStore: this._settingsStore,
            credentialStore: this._credentialStore,
            onChanged: () => {
              this._httpClient?.clearCache();
              this._httpClient?.invalidateScrubList();
              this.notifyToolsListChanged();
            },
          })
        : new ConnectionStore({
            settingsStore: /** @type {any} */ ({
              get: () => ({ services: { connector: this._getConnectorSettings() } }),
              update: async () => {},
              setConnectorSecrets: async () => {},
              setConnectorCredentialSecrets: async () => {},
            }),
            credentialStore: this._credentialStore,
            onChanged: () => {
              this._httpClient?.clearCache();
              this._httpClient?.invalidateScrubList();
              this.notifyToolsListChanged();
            },
          }));
    if (options.connectionStore && typeof options.connectionStore.setCredentialStore === 'function') {
      options.connectionStore.setCredentialStore(this._credentialStore);
    }

    const getBlockedPortSet = () => new Set(this._getBlockedLocalPorts());

    this._oauthManager =
      options.oauthManager ??
      new ConnectorOAuthManager({
        connectionStore: this._connectionStore,
        credentialStore: this._credentialStore,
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
        lookupFn: options.lookupFn,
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

    this._webhookQueue =
      options.webhookQueue ??
      new InboundWebhookQueue({
        auditStore: options.auditStore ?? null,
        getAuditStore:
          options.getAuditStore ?? (() => options.auditStore ?? /** @type {any} */ (this._auditLog)?._store ?? null),
      });

    for (const t of [
      ...createConnectorTools({
        getStore: () => this._connectionStore,
        getCredentialStore: () => this._credentialStore,
        getFolderMountResolver: () => this._folderMountResolver,
        webhookQueue: this._webhookQueue,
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
        buildContext: (signal, callerCtx) =>
          this._buildToolContext({
            signal,
            ...(Array.isArray(callerCtx?.scopes) ? { scopes: callerCtx.scopes } : {}),
            ...(typeof callerCtx?.isLocalhost === 'boolean' ? { isLocalhost: callerCtx.isLocalhost } : {}),
            ...(typeof callerCtx?.isRemoteClient === 'boolean' ? { isRemoteClient: callerCtx.isRemoteClient } : {}),
            ...(typeof callerCtx?.toolProfile === 'string' ? { toolProfile: callerCtx.toolProfile } : {}),
            ...(typeof callerCtx?.clientIp === 'string' ? { clientIp: callerCtx.clientIp } : {}),
          }),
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

  /**
   * Returns the shared `CredentialProfileStore`.
   *
   * @returns {CredentialProfileStore}
   */
  getCredentialStore() {
    return this._credentialStore;
  }

  /**
   * Sets the `local-folder` mount resolver adapter (injected by orchestrator).
   *
   * @param {{
   *   resolvePath: (input: { mount?: string, path?: string, mustExist?: boolean }) => Promise<{ mount: { name: string, readOnly: boolean, allowRemoteMcp?: boolean }, absPath: string, relPath: string }>,
   *   isFolderReadOnly?: () => boolean,
   *     isSecretGuardEnabled?: () => boolean,
   * } | null} resolver
   */
  setFolderMountResolver(resolver) {
    this._folderMountResolver = resolver;
  }

  /**
   * Lists all shared credential profiles in public (redacted) form along with referencing connection IDs.
   */
  listCredentialProfiles() {
    return this._credentialStore.listPublic().map((p) => ({
      ...p,
      connectionIds: this._connectionStore.getReferencingConnections(p.id),
    }));
  }

  /**
   * Creates or updates a shared credential profile and re-validates referencing connections.
   *
   * @param {Record<string, unknown>} input
   */
  async upsertCredentialProfile(input) {
    const updated = await this._credentialStore.upsert(input);
    const refs = this._connectionStore.getReferencingConnections(updated.id);
    for (const cid of refs) {
      this._httpClient?.clearCache(cid);
      this._httpClient?.invalidateScrubList(cid);
    }
    return {
      ...updated,
      connectionIds: refs,
    };
  }

  /**
   * Updates secrets on a shared credential profile and invalidates caches/scrub lists across all referencing connections.
   *
   * @param {string} id
   * @param {Partial<import('../shared/settings-store.js').ConnectorSecrets>} secretPatch
   */
  async setCredentialProfileSecrets(id, secretPatch) {
    if (
      secretPatch &&
      typeof secretPatch === 'object' &&
      'serviceAccountJson' in secretPatch &&
      /** @type {Record<string, unknown>} */ (secretPatch).serviceAccountJson
    ) {
      return this.importCredentialServiceAccountJson(
        id,
        /** @type {string | Record<string, unknown>} */ (
          /** @type {Record<string, unknown>} */ (secretPatch).serviceAccountJson
        )
      );
    }
    const updated = await this._credentialStore.setSecrets(id, secretPatch);
    const refs = this._connectionStore.getReferencingConnections(updated.id);
    for (const cid of refs) {
      this._httpClient?.clearCache(cid);
      this._httpClient?.invalidateScrubList(cid);
    }
    return {
      ...updated,
      connectionIds: refs,
    };
  }

  /**
   * Imports a Google Service Account JSON key into a shared credential profile, updating OAuth metadata
   * and persisting `privateKey` in profile secrets (invalidating caches across all referencing connections).
   *
   * @param {string} id
   * @param {string | Record<string, unknown>} rawJson
   */
  async importCredentialServiceAccountJson(id, rawJson) {
    const existing = this._credentialStore.get(id);
    if (!existing) throw new Error(`Credential profile "${id}" not found.`);
    const parsed = parseServiceAccountJson(rawJson);
    const existingOa = existing.auth?.oauth2;
    const origins =
      Array.isArray(existing.allowedTokenOrigins) && existing.allowedTokenOrigins.length > 0
        ? existing.allowedTokenOrigins
        : ['https://*.googleapis.com'];
    await this._credentialStore.upsert({
      id: existing.id,
      name: existing.name,
      allowedTokenOrigins: origins,
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'jwt_bearer',
          tokenUrl: parsed.tokenUrl,
          scopes: existingOa?.scopes?.length
            ? existingOa.scopes
            : ['https://www.googleapis.com/auth/cloud-platform.read-only'],
          usePkce: false,
          tokenAuthMethod: 'client_secret_post',
          serviceAccountEmail: parsed.serviceAccountEmail,
          ...(parsed.privateKeyId ? { privateKeyId: parsed.privateKeyId } : {}),
          ...(existingOa?.subject ? { subject: existingOa.subject } : {}),
        },
      },
    });
    const updated = await this._credentialStore.setSecrets(existing.id, {
      privateKey: parsed.privateKey,
      accessToken: '',
      expiresAt: 0,
    });
    const refs = this._connectionStore.getReferencingConnections(updated.id);
    for (const cid of refs) {
      this._httpClient?.clearCache(cid);
      this._httpClient?.invalidateScrubList(cid);
    }
    return {
      ...updated,
      connectionIds: refs,
    };
  }

  /**
   * Deletes a shared credential profile unless still referenced by one or more connections.
   *
   * @param {string} id
   */
  async deleteCredentialProfile(id) {
    const refs = this._connectionStore.getReferencingConnections(id);
    return this._credentialStore.delete(id, refs);
  }

  /**
   * Promotes a connection's inline auth & secrets into a new shared credential profile
   * and binds the connection to it via `credentialId`.
   *
   * @param {string} connectionId
   * @param {{ id?: string, name?: string, allowedTokenOrigins?: string[], bindSourceConnection?: boolean }} [opts]
   */
  async createCredentialProfileFromConnection(connectionId, opts = {}) {
    const conn = this._connectionStore.get(connectionId);
    if (!conn) {
      throw new Error(`Connection "${connectionId}" not found.`);
    }
    if (conn.credentialId) {
      throw new Error(`Connection "${connectionId}" already uses shared credential profile "${conn.credentialId}".`);
    }
    if (!conn.auth || conn.auth.type === 'none') {
      throw new Error(`Connection "${connectionId}" has no authentication configured to copy.`);
    }
    const profileId = String(opts.id || `${conn.id}-cred`)
      .trim()
      .toLowerCase();
    if (this._credentialStore.get(profileId)) {
      throw new Error(`Credential profile "${profileId}" already exists.`);
    }
    const profileName = String(opts.name || `${conn.name} Credentials`).trim();
    /** @type {string[]} */
    const derivedOrigins = [];
    if (Array.isArray(opts.allowedTokenOrigins) && opts.allowedTokenOrigins.length > 0) {
      derivedOrigins.push(...opts.allowedTokenOrigins);
    } else {
      if (conn.baseUrl) {
        try {
          derivedOrigins.push(new URL(conn.baseUrl).origin);
        } catch {
          // ignore
        }
      }
      if (Array.isArray(conn.allowedOrigins)) {
        derivedOrigins.push(...conn.allowedOrigins);
      }
    }
    const created = await this._credentialStore.upsert({
      id: profileId,
      name: profileName,
      auth: conn.auth,
      allowedTokenOrigins: derivedOrigins,
      secrets: conn.secrets,
    });
    const bindSource = opts.bindSourceConnection !== false;
    if (bindSource) {
      await this._connectionStore.upsert({ id: conn.id, credentialId: created.id }, { allowSecrets: false });
      await this._connectionStore.setSecrets(conn.id, {
        apiKey: '',
        username: '',
        password: '',
        clientSecret: '',
        privateKey: '',
        accessToken: '',
        refreshToken: '',
        expiresAt: 0,
      });
    }
    return {
      profile: {
        ...created,
        connectionIds: this._connectionStore.getReferencingConnections(created.id),
      },
      connectionId: conn.id,
    };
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
    this._webhookQueue?.dispose();
    await this._mcpFederation.stopAll();
    await super.stop();
  }

  /** @returns {InboundWebhookQueue} */
  getWebhookQueue() {
    return this._webhookQueue;
  }

  /**
   * Lists persisted inbound webhook events.
   *
   * @param {{ connectionId?: string, status?: string, eventType?: string, sinceMs?: number, limit?: number }} [opts]
   */
  listInboundWebhookEvents(opts = {}) {
    return this._webhookQueue.list(opts);
  }

  /**
   * Marks an inbound webhook event as acknowledged.
   *
   * @param {string} id
   */
  ackInboundWebhookEvent(id) {
    const updated = this._webhookQueue.ack(id);
    if (!updated) throw new Error(`Inbound webhook event "${id}" not found.`);
    return updated;
  }

  /**
   * Replays a stored inbound webhook event onto the internal event bus.
   *
   * @param {string} id
   */
  replayInboundWebhookEvent(id) {
    if (this.readOnly || this._isGlobalReadOnly()) {
      throw new Error('Read-Only Mode is active. Replaying inbound webhook events is blocked.');
    }
    const updated = this._webhookQueue.replay(id);
    if (!updated) throw new Error(`Inbound webhook event "${id}" not found.`);
    return updated;
  }

  /**
   * Handles an inbound `POST /connector/hook/:connectionId` webhook request from `GatewayServer`.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} connectionId
   * @param {{
   *   isPaused: () => boolean,
   *   rateLimiter?: import('../shared/rate-limiter.js').RateLimiter,
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   * }} deps
   */
  async handleInboundWebhookRequest(req, res, connectionId, deps) {
    const startedMs = Date.now();
    const audit = deps.auditLog ?? this._auditLog;
    if (!this.enabled || this.state === 'stopped') {
      sendJson(res, 404, { ok: false, error: 'Local Connector service is not running.' }, DEFAULT_SECURITY_HEADERS);
      return;
    }
    if (deps.isPaused && deps.isPaused()) {
      sendJson(res, 503, { ok: false, error: 'Local MCP is paused (Kill Switch active).' }, DEFAULT_SECURITY_HEADERS);
      return;
    }
    const rawConn = this._connectionStore.get(connectionId);
    if (!rawConn || !rawConn.enabled) {
      sendJson(
        res,
        404,
        { ok: false, error: `Connection "${connectionId}" not found or disabled.` },
        DEFAULT_SECURITY_HEADERS
      );
      return;
    }
    const conn = this._connectionStore.resolveEffective(rawConn);
    const limitCheck = this._rateLimiter.consume(`inbound:${conn.id}`, conn.rateLimitPerMin || 60);
    if (!limitCheck.allowed) {
      const retrySec = Math.max(1, Math.ceil((limitCheck.retryAfterMs || 1000) / 1000));
      sendJson(
        res,
        429,
        { ok: false, error: `Rate limit exceeded for connection "${conn.id}".` },
        { ...DEFAULT_SECURITY_HEADERS, 'Retry-After': String(retrySec) }
      );
      return;
    }
    const secret = conn.secrets?.webhookSecret ?? '';
    if (!secret) {
      sendJson(
        res,
        401,
        { ok: false, error: 'Inbound webhook secret is not configured for this connection.' },
        DEFAULT_SECURITY_HEADERS
      );
      return;
    }
    /** @type {Buffer} */
    let rawBody;
    try {
      rawBody = await readBoundedRawBody(req, MAX_INBOUND_WEBHOOK_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(
          res,
          413,
          { ok: false, error: `Inbound webhook payload exceeds ${MAX_INBOUND_WEBHOOK_BYTES} bytes cap.` },
          DEFAULT_SECURITY_HEADERS
        );
        return;
      }
      sendJson(res, 400, { ok: false, error: 'Failed to read request body.' }, DEFAULT_SECURITY_HEADERS);
      return;
    }

    const hdrs = /** @type {Record<string, unknown>} */ (req.headers ?? {});
    const sigRaw =
      hdrs['x-hub-signature-256'] ?? hdrs['x-signature-256'] ?? hdrs['x-webhook-signature'] ?? hdrs['x-signature'];
    const signatureHeader = Array.isArray(sigRaw) ? sigRaw[0] : typeof sigRaw === 'string' ? sigRaw : '';

    try {
      const evt = this._webhookQueue.ingest({
        connectionId: conn.id,
        rawBody,
        secret,
        signatureHeader,
        headers: hdrs,
      });
      audit?.record({
        clientIp: req.socket?.remoteAddress || '127.0.0.1',
        httpMethod: 'POST',
        transport: 'connector',
        path: `/connector/hook/${conn.id}`,
        rpcMethod: 'webhook',
        toolName: 'connector_inbound_webhook',
        argsSummary: `connectionId=${conn.id} eventId=${evt.id} eventType=${evt.eventType || 'none'}`,
        statusCode: 202,
        durationMs: Date.now() - startedMs,
        outcome: 'allowed',
        note: null,
      });
      sendJson(res, 202, { ok: true, eventId: evt.id }, DEFAULT_SECURITY_HEADERS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unauthorized';
      audit?.record({
        clientIp: req.socket?.remoteAddress || '127.0.0.1',
        httpMethod: 'POST',
        transport: 'connector',
        path: `/connector/hook/${conn.id}`,
        rpcMethod: 'webhook',
        toolName: 'connector_inbound_webhook',
        argsSummary: `connectionId=${conn.id}`,
        statusCode: 401,
        durationMs: Date.now() - startedMs,
        outcome: 'denied',
        note: msg,
      });
      sendJson(res, 401, { ok: false, error: msg }, DEFAULT_SECURITY_HEADERS);
    }
  }

  /**
   * Returns all active connector secrets for `RestRouter` / gateway error redaction.
   *
   * @returns {string[]}
   */
  getRedactSecrets() {
    return this._connectionStore.getAllSecretValues();
  }

  /**
   * Clears cached HTTP GET/HEAD responses for one connection or all connections.
   *
   * @param {string} [connectionId]
   * @returns {{ ok: true, cleared: string }}
   */
  clearHttpCache(connectionId) {
    const id = typeof connectionId === 'string' && connectionId.trim() ? connectionId.trim() : undefined;
    this._httpClient.clearCache(id);
    return { ok: true, cleared: id ?? 'all' };
  }

  /**
   * Returns current circuit breaker state for a connection.
   *
   * @param {string} connectionId
   * @returns {{ state: 'closed' | 'open' | 'half_open', failures: number, retryAfterMs: number }}
   */
  getCircuitState(connectionId) {
    return this._httpClient.getCircuitState(connectionId);
  }

  /**
   * Resets the circuit breaker for a connection back to `closed`.
   *
   * @param {string} connectionId
   * @returns {{ ok: true, connectionId: string, circuit: { state: 'closed' | 'open' | 'half_open', failures: number, retryAfterMs: number } }}
   */
  resetCircuit(connectionId) {
    const id = String(connectionId || '').trim();
    if (!id) throw new Error('connectionId is required.');
    this._httpClient.resetCircuit(id);
    return { ok: true, connectionId: id, circuit: this._httpClient.getCircuitState(id) };
  }

  /**
   * Evaluates policy and URL resolution for a hypothetical request with zero network calls
   * and zero rate-limit consumption.
   *
   * @param {{
   *   connectionId?: string,
   *   method?: string,
   *   path?: string,
   *   query?: Record<string, string | number | boolean>,
   *   headers?: Record<string, string>,
   *   body?: unknown,
   *   actionId?: string,
   * }} payload
   * @returns {Record<string, unknown>}
   */

  /**
   * Imports a Google Service Account JSON key into a connection, updating OAuth metadata
   * and persisting `privateKey` in connection secrets (invalidating any cached access token).
   *
   * @param {string} id
   * @param {string | Record<string, unknown>} rawJson
   * @returns {Promise<import('../shared/settings-store.js').ConnectorConnection>}
   */
  async importServiceAccountJson(id, rawJson) {
    const conn = this._connectionStore.get(id);
    if (!conn) throw new Error(`Connection "${id}" not found.`);
    const parsed = parseServiceAccountJson(rawJson);
    const existingOa = conn.auth?.oauth2;
    await this._connectionStore.upsert({
      id: conn.id,
      name: conn.name,
      presetId: conn.presetId,
      kind: conn.kind,
      baseUrl: conn.baseUrl,
      allowedOrigins: conn.allowedOrigins,
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'jwt_bearer',
          tokenUrl: parsed.tokenUrl,
          scopes: existingOa?.scopes?.length
            ? existingOa.scopes
            : ['https://www.googleapis.com/auth/cloud-platform.read-only'],
          usePkce: false,
          tokenAuthMethod: 'client_secret_post',
          serviceAccountEmail: parsed.serviceAccountEmail,
          ...(parsed.privateKeyId ? { privateKeyId: parsed.privateKeyId } : {}),
          ...(existingOa?.subject ? { subject: existingOa.subject } : {}),
        },
      },
    });
    return this._connectionStore.setSecrets(conn.id, {
      privateKey: parsed.privateKey,
      accessToken: '',
      expiresAt: 0,
    });
  }

  /**
   * Run policy evaluation and URL resolution with zero network calls.
   * @param {Record<string, any>} payload
   */
  policyDryRun(payload) {
    const connId = typeof payload?.connectionId === 'string' ? payload.connectionId.trim() : '';
    if (!connId) throw new Error('connectionId is required.');
    const conn = this._connectionStore.get(connId);
    if (!conn) throw new Error(`Connection "${connId}" not found.`);
    const actionId = typeof payload?.actionId === 'string' ? payload.actionId.trim() : '';
    const action = actionId ? (conn.actions ?? []).find((a) => a.id === actionId) : undefined;
    if (actionId && !action) throw new Error(`Saved action "${actionId}" not found on "${connId}".`);

    const method = String(
      payload?.method || action?.method || (conn.kind === 'graphql' ? 'POST' : 'GET')
    ).toUpperCase();
    const rawPath =
      typeof payload?.path === 'string' && payload.path.trim() ? payload.path.trim() : action?.pathTemplate || '/';
    const headers =
      payload?.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers)
        ? /** @type {Record<string, string>} */ (payload.headers)
        : {};
    const contentType = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';

    const decision = decide({
      conn,
      action,
      method,
      path: rawPath,
      body: payload?.body,
      contentType,
      serviceReadOnly: this.readOnly,
      globalReadOnly: this._isGlobalReadOnly(),
      forceGraphql: conn.kind === 'graphql',
    });

    /** @type {string | null} */
    let resolvedUrl = null;
    /** @type {string | null} */
    let urlError = null;
    if (conn.kind !== 'webhook' && conn.kind !== 'mcp-stdio') {
      try {
        const query =
          payload?.query && typeof payload.query === 'object' && !Array.isArray(payload.query)
            ? /** @type {Record<string, string | number | boolean>} */ (payload.query)
            : undefined;
        resolvedUrl = resolveConnectionUrl(conn.baseUrl, rawPath, query, {
          allowedOrigins: conn.allowedOrigins,
        }).toString();
      } catch (err) {
        urlError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      ok: true,
      connectionId: conn.id,
      kind: conn.kind,
      method,
      path: rawPath,
      resolvedUrl,
      urlError,
      allowed: decision.allowed && !urlError,
      reason: urlError ? urlError : decision.reason,
      needsApproval: decision.needsApproval,
      isWrite: decision.isWrite,
      allowlisted: decision.allowlisted,
      scopeKey: decision.scopeKey,
      normalizedPath: decision.normalizedPath,
      readOnly: this.readOnly || this._isGlobalReadOnly() || Boolean(conn.readOnly),
    };
  }

  /**
   * Executes a live test request from the trusted local dashboard Request Playground.
   * Enforces Read-Only mode, policy rules, origin lock, SSRF guard, secret scrubbing, and audit logging.
   *
   * @param {{
   *   connectionId?: string,
   *   method?: string,
   *   path?: string,
   *   query?: Record<string, string | number | boolean>,
   *   headers?: Record<string, string>,
   *   body?: unknown,
   *   bypassCache?: boolean,
   *   select?: string[],
   *   maxItems?: number,
   * }} payload
   * @returns {Promise<Record<string, unknown>>}
   */
  async executePlaygroundRequest(payload) {
    const dryRun = this.policyDryRun(payload);
    const connId = String(dryRun.connectionId);
    const conn = this._connectionStore.get(connId);
    if (!conn) throw new Error(`Connection "${connId}" not found.`);
    if (conn.kind === 'webhook' || conn.kind === 'mcp-stdio' || conn.kind === 'mcp-http') {
      throw new Error(`Request Playground supports REST and GraphQL connections (not "${conn.kind}").`);
    }
    if (!dryRun.allowed) {
      if (dryRun.isWrite) this._telemetry.writesBlocked += 1;
      return {
        ok: false,
        blocked: true,
        error: String(dryRun.reason || 'Request blocked by connection policy.'),
        decision: dryRun,
      };
    }

    const settings = this._getConnectorSettings();
    const method = String(dryRun.method || 'GET');
    const reqPath = String(dryRun.path || '/');
    const query =
      payload?.query && typeof payload.query === 'object' && !Array.isArray(payload.query)
        ? /** @type {Record<string, string | number | boolean>} */ (payload.query)
        : undefined;
    const headers =
      payload?.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers)
        ? /** @type {Record<string, string>} */ (payload.headers)
        : undefined;
    const select = Array.isArray(payload?.select)
      ? payload.select
          .map((s) => String(s).trim())
          .filter(Boolean)
          .slice(0, 50)
      : undefined;
    const maxItems =
      typeof payload?.maxItems === 'number' && Number.isFinite(payload.maxItems) && payload.maxItems > 0
        ? Math.min(10_000, Math.floor(payload.maxItems))
        : undefined;

    const started = Date.now();
    try {
      const bodyStr =
        payload?.body === undefined || payload?.body === null
          ? undefined
          : typeof payload.body === 'string'
            ? payload.body
            : JSON.stringify(payload.body);
      const response = await this._httpClient.executeRequest({
        conn,
        method: /** @type {any} */ (method),
        path: reqPath,
        query,
        headers,
        body: bodyStr,
        timeoutMs: settings.timeoutMs,
        maxBytes: settings.maxResponseBytes,
        ...(payload?.bypassCache ? { bypassCache: true } : {}),
        ...(select && select.length > 0 ? { select } : {}),
        ...(maxItems !== undefined ? { maxItems } : {}),
      });
      this._telemetry.apiCalls += 1;
      this._auditLog?.record({
        clientIp: '127.0.0.1',
        httpMethod: method,
        transport: 'connector',
        path: reqPath,
        rpcMethod: 'playground',
        toolName: 'connector_playground',
        argsSummary: formatConnectorApprovalSummary(
          'connector_playground',
          this._sanitizeAuditArgs('connector_playground', { connectionId: connId, method, path: reqPath })
        ),
        statusCode: response.status,
        durationMs: Date.now() - started,
        outcome: response.ok ? 'allowed' : 'error',
        note: null,
      });
      return {
        ok: true,
        decision: dryRun,
        response,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this._auditLog?.record({
        clientIp: '127.0.0.1',
        httpMethod: method,
        transport: 'connector',
        path: reqPath,
        rpcMethod: 'playground',
        toolName: 'connector_playground',
        argsSummary: formatConnectorApprovalSummary(
          'connector_playground',
          this._sanitizeAuditArgs('connector_playground', { connectionId: connId, method, path: reqPath })
        ),
        statusCode: 500,
        durationMs: Date.now() - started,
        outcome: 'error',
        note: msg,
      });
      throw err;
    }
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
    let matched;
    if (explicitOwnerId) {
      const candidate = this._connectionStore.get(explicitOwnerId);
      if (candidate && (candidate.kind === 'mcp-stdio' || candidate.kind === 'mcp-http')) {
        matched = candidate;
      }
    } else if (this._projectedMcpToolNames.has(tool.name)) {
      return false;
    } else {
      const conns = this._connectionStore.list().filter((c) => c.kind === 'mcp-stdio' || c.kind === 'mcp-http');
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
      ...(typeof runtime.clientIp === 'string' && runtime.clientIp ? { clientIp: runtime.clientIp } : {}),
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
