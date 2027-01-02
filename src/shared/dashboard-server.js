// @ts-check
import http from 'node:http';
import FindMyWay from 'find-my-way';
import { redactInlineCredentials } from './audit-log.js';
import { createTtlCache } from './cache.js';
import { registerDashboardApiRoutes } from './dashboard-routes/api-routes.js';
import { registerDashboardAssistantRoutes } from './dashboard-routes/assistant-routes.js';
import { handleAuditRoutes } from './dashboard-routes/audit-routes.js';
import { handleAutomationRoutes } from './dashboard-routes/automation-routes.js';
import { handleConnectorRoutes } from './dashboard-routes/connector-routes.js';
import { handleDbRoutes } from './dashboard-routes/db-routes.js';
import { handleDownloadRoutes } from './dashboard-routes/download-routes.js';
import { handleOauthRoutes } from './dashboard-routes/oauth-routes.js';
import { handleSettingsRoutes } from './dashboard-routes/settings-routes.js';
import { handleSshRoutes } from './dashboard-routes/ssh-routes.js';
import { handleTerminalRoutes } from './dashboard-routes/terminal-routes.js';
import {
  getLanDashboardUrls,
  hasExplicitLanAllowlist,
  hasProxyForwardingHeaders,
  isAllowedDashboardClientIp,
  isAllowedDashboardHost,
  isAllowedMutationOrigin,
  isLanMaintenancePostPath,
  isLoopbackOnlyGetApiPath,
  isPrivateLanIp,
  isUiOnlySettingsPatch,
  normalizeIp,
  parseLanAllowlistEntries,
  redactLanStatusPayload,
} from './dashboard-security.js';
import { registerDashboardServiceRoutes } from './dashboard-routes/service-routes.js';
import { buildServiceNavItems, escapeHtml } from './dashboard-shell.js';
import {
  DEFAULT_MAX_JSON_BODY_BYTES,
  formatSafeErrorMessage,
  LARGE_MAX_JSON_BODY_BYTES,
  readJsonBody,
  sendDashboardHtml,
  sendJson,
  serveCachedStaticAsset,
} from './dashboard-static.js';
import { sendCompressedJson } from './http-utils.js';
import { redactToken } from './keyring-store.js';
import { SseEventStore } from './mcp-transport.js';
import { isSameMachineRequest } from './rate-limiter.js';
import { STATIC_ASSET_SPECS } from './static-assets.js';

export {
  getLanDashboardUrls,
  hasExplicitLanAllowlist,
  isAllowedDashboardClientIp,
  isAllowedDashboardHost,
  isAllowedMutationOrigin,
  isPrivateLanIp,
  parseLanAllowlistEntries,
  redactLanStatusPayload,
};

const MAX_SSE_CLIENTS = 50;
const MAX_SSE_CLIENTS_PER_IP = 15;
const MAX_TERMINAL_REPLAY_BYTES = 256 * 1024;
const MAX_SNAPSHOT_DIFF_CACHE_ENTRIES = 48;
const MAX_STREAM_BACKPRESSURE_BYTES = 1024 * 1024;

/**
 * @typedef {Object} DashboardController
 * @property {() => Promise<Record<string, unknown>>} getStatusSnapshot
 * @property {() => Record<string, unknown> | Promise<Record<string, unknown>>} [getMetricsSnapshot]
 * @property {() => string} [getActiveGatewayToken]
 * @property {(paused?: boolean) => Promise<Record<string, unknown>>} setPaused
 * @property {(enabled: boolean) => Promise<Record<string, unknown>>} setFunnelEnabled
 * @property {(enabled: boolean) => Promise<Record<string, unknown>>} [setStartupEnabled]
 * @property {() => Promise<Record<string, unknown>>} rotateToken
 * @property {() => Promise<Record<string, unknown>>} restartPlaywright
 * @property {() => Promise<Record<string, unknown>>} clearAuditLog
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [applySettings]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateSettings]
 * @property {(includeSecrets?: boolean) => Record<string, unknown> | Promise<Record<string, unknown>>} [exportSettings]
 * @property {(force?: boolean) => Promise<import('./llm-providers.js').ProviderProbeSummary>} [getAgentStatus]
 * @property {() => Promise<Record<string, unknown>>} [probeAgent]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateLlmSecrets]
 * @property {(providerId?: import('./settings-store.js').ToggleableProviderId) => Promise<{ ok: boolean, providerId: string | null, model: string | null, latencyMs: number, reply: string | null, error: string | null }>} [testAgent]
 * @property {(id: string, approved: boolean, reason?: string, grantOptions?: import('./approval-queue.js').GrantOptions) => Promise<{ found: boolean, status: Record<string, unknown> }>} [decideApproval]
 * @property {() => Promise<import('./approval-queue.js').ApprovalGrantSnapshot[]>} [listApprovalGrants]
 * @property {(grantId: string) => Promise<{ found: boolean, status: Record<string, unknown> }>} [revokeApprovalGrant]
 * @property {(reason?: string) => Promise<{ revoked: number, status: Record<string, unknown> }>} [revokeAllApprovalGrants]
 * @property {(opts?: { targetId?: string, target?: import('./webhook-notifier.js').WebhookTargetConfig }) => Promise<{ ok: boolean, results: Array<{ id: string, type: string, ok: boolean, status?: number, error?: string }> }>} [testWebhooks]
 * @property {(serviceId?: string) => Promise<Record<string, unknown>>} [clearScreenshots]
 * @property {() => Promise<Record<string, unknown>>} [getSharedDashboardState]
 * @property {() => Promise<Record<string, unknown>>} [getFolderDashboardState]
 * @property {() => Promise<Record<string, unknown>>} [getTerminalDashboardState]
 * @property {() => string} [getDataDir]
 * @property {() => Promise<void>} [stopAllPersistentTerminalSessions]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateTerminalSettings]
 * @property {(presets: Array<Record<string, unknown>>) => Promise<Record<string, unknown>>} [updateTerminalPresets]
 * @property {(presetId: string, cwd?: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>} [runTerminalPreset]
 * @property {(payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [testTerminalPreset]
 * @property {(sessionId: string) => Promise<Record<string, unknown>>} [killTerminalSession]
 * @property {() => Promise<Record<string, unknown>>} [getDesktopDashboardState]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateDesktopSettings]
 * @property {(opts: { requestHost?: string | null, clientIp?: string }) => Promise<Record<string, unknown>>} [launchRemoteDesktop]
 * @property {() => Promise<Record<string, unknown>>} [listRemoteDesktopDevices]
 * @property {() => Promise<Record<string, unknown>>} [listRemoteDesktopShares]
 * @property {(opts: { shareId: string, clientIp?: string }) => Promise<Record<string, unknown>>} [revokeRemoteDesktopShare]
 * @property {(opts?: { limit?: number }) => Promise<Record<string, unknown>> | Record<string, unknown>} [getMeshCentralLogs]
 * @property {(opts: { isLoopback: boolean }) => Promise<Record<string, unknown>>} [installRemoteDesktopAgent]
 * @property {(opts: { isLoopback: boolean }) => Promise<Record<string, unknown>>} [uninstallRemoteDesktopAgent]
 * @property {(opts?: { clientIp?: string }) => Promise<Record<string, unknown>>} [revokeAllRemoteDesktopShares]
 * @property {() => Promise<Record<string, unknown>>} [restartMeshCentral]
 * @property {(opts?: { engine?: string }) => Promise<Record<string, unknown>>} [listBrowserProfiles]
 * @property {(opts?: { engine?: string, name?: string }) => Promise<Record<string, unknown>>} [createBrowserProfile]
 * @property {(opts?: { engine?: string, name?: string }) => Promise<Record<string, unknown>>} [deleteBrowserProfile]
 * @property {(opts?: { isLoopback?: boolean, port?: number }) => Promise<Record<string, unknown>>} [launchLocalChromeCdp]
 * @property {(opts?: { engine?: string }) => Promise<Record<string, unknown>>} [listBrowserStorageStates]
 * @property {(opts?: { engine?: string, name?: string, state?: unknown, isLoopback?: boolean }) => Promise<Record<string, unknown>>} [importBrowserStorageState]
 * @property {(opts?: { engine?: string, name?: string, isLoopback?: boolean }) => Promise<Record<string, unknown>>} [exportBrowserStorageState]
 * @property {(opts?: { engine?: string, name?: string }) => Promise<Record<string, unknown>>} [deleteBrowserStorageState]
 * @property {() => Promise<Record<string, unknown>> | Record<string, unknown>} [listBrowserTraces]
 * @property {(opts: { traceId: string, name?: string, defaultParams?: Record<string, string>, isLoopback?: boolean }) => Promise<Record<string, unknown>>} [exportBrowserTraceAsRecipe]
 * @property {(opts: { traceId: string, id?: string, name?: string, description?: string }) => Promise<Record<string, unknown>>} [exportBrowserTraceAsAutomationYaml]
 * @property {() => Promise<{ browserRecipes: unknown[], browserRecipeFiles: Array<{ id: string, data: Record<string, unknown> }> }>} [exportBrowserRecipesForBackup]
 * @property {(opts: { browserRecipes?: unknown, browserRecipeFiles?: unknown, mode: 'merge' | 'replace' }) => Promise<void>} [restoreBrowserRecipesFromBackup]
 * @property {() => Promise<Record<string, unknown>> | Record<string, unknown>} [listBrowserSessions]
 * @property {(opts: { sessionId: string, isLoopback?: boolean }) => Promise<Record<string, unknown>> | Record<string, unknown>} [closeBrowserSession]
 * @property {() => Promise<Record<string, unknown>>} [getDownloadDashboardState]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateDownloadSettings]
 * @property {(opts?: { isLoopback?: boolean, version?: string }) => Promise<Record<string, unknown>>} [installMdmSidecar]
 * @property {() => Promise<Record<string, unknown>>} [runMdmSelfCheck]
 * @property {(opts?: { isLoopback?: boolean }) => Promise<Record<string, unknown>>} [updateMdmHelpers]
 * @property {() => Promise<Record<string, unknown>>} [restartMdmSidecar]
 * @property {(opts?: { limit?: number }) => Promise<Record<string, unknown>> | Record<string, unknown>} [getMdmLogs]
 * @property {(opts?: { isLoopback?: boolean }) => Promise<Record<string, unknown>>} [pickDownloadFolder]
 * @property {(opts?: { url?: string, name?: string, dir?: string, category?: string, queue?: string, later?: boolean, clientIp?: string }) => Promise<Record<string, unknown>>} [addDownloadFromDashboard]
 * @property {(opts?: { action?: string, ids?: unknown[], clientIp?: string }) => Promise<Record<string, unknown>>} [actDownloadFromDashboard]
 * @property {(opts?: { action?: string, queue?: string, clientIp?: string }) => Promise<Record<string, unknown>>} [controlDownloadQueueFromDashboard]
 * @property {() => Promise<Record<string, unknown>>} [getConnectorDashboardState]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateConnectorSettings]
 * @property {(connInput: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorUpsert]
 * @property {(id: string, secrets: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorSetSecrets]
 * @property {(id: string) => Promise<Record<string, unknown>>} [connectorDelete]
 * @property {(id: string, enabled: boolean) => Promise<Record<string, unknown>>} [connectorToggle]
 * @property {(id: string) => Promise<Record<string, unknown>>} [connectorTest]
 * @property {(payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorActionMutate]
 * @property {(id: string, redirectUri: string) => Promise<{ authorizeUrl: string }>} [connectorOauthStart]
 * @property {(params: { state?: string, code?: string, error?: string, errorDescription?: string }) => Promise<{ connectionId: string }>} [connectorOauthCallback]
 * @property {(id: string) => Promise<Record<string, unknown>>} [connectorOauthDisconnect]
 * @property {() => Promise<Record<string, unknown>>} [getConnectorMcpStatus]
 * @property {(id: string) => Promise<Record<string, unknown>>} [refreshConnectorMcp]
 * @property {(payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorPolicyDryRun]
 * @property {(payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorPlayground]
 * @property {(connectionId?: string) => Promise<Record<string, unknown>>} [connectorClearCache]
 * @property {(connectionId: string) => Promise<Record<string, unknown>>} [connectorResetCircuit]
 * @property {(eventId: string) => Promise<Record<string, unknown>>} [connectorAckWebhookEvent]
 * @property {(eventId: string) => Promise<Record<string, unknown>>} [connectorReplayWebhookEvent]
 * @property {() => Promise<Record<string, unknown>>} [connectorListCredentials]
 * @property {(profile: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorUpsertCredential]
 * @property {(id: string, secrets: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorSetCredentialSecrets]
 * @property {(id: string) => Promise<Record<string, unknown>>} [connectorDeleteCredential]
 * @property {(payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [connectorCreateCredentialFromConnection]
 * @property {(id: string) => Promise<Record<string, unknown>>} [disconnectConnectorMcp]
 * @property {() => Promise<Record<string, unknown>>} [getDbDashboardState]
 * @property {() => Promise<Record<string, unknown>>} [getAgentsDashboardState]
 * @property {() => Promise<Record<string, unknown>>} [getSshDashboardState]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateSshSettings]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateAgentsSettings]
 * @property {(host: Record<string, unknown>) => Promise<Record<string, unknown>>} [sshUpsertHost]
 * @property {(id: string) => Promise<Record<string, unknown>>} [sshDeleteHost]
 * @property {(id: string, secrets: Record<string, unknown>, opts?: { merge?: boolean, clear?: string[] }) => Promise<Record<string, unknown>>} [sshSetSecrets]
 * @property {(id: string, opts?: { pinHostKey?: boolean }) => Promise<Record<string, unknown>>} [sshTestHost]
 * @property {(opts: { format: 'ssh-config' | 'ansible', content?: string }) => Promise<Record<string, unknown>>} [sshImportConfig]
 * @property {(hosts: string[], command: string) => Promise<Record<string, unknown>>} [sshExecBatch]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateDbSettings]
 * @property {(connInput: Record<string, unknown>) => Promise<Record<string, unknown>>} [dbUpsert]
 * @property {(id: string, secrets: Record<string, unknown>) => Promise<Record<string, unknown>>} [dbSetSecrets]
 * @property {(id: string) => Promise<Record<string, unknown>>} [dbDelete]
 * @property {(id: string, enabled: boolean) => Promise<Record<string, unknown>>} [dbToggle]
 * @property {(id: string) => Promise<Record<string, unknown>>} [dbTest]
 * @property {() => Promise<Record<string, unknown>>} [getAutomationDashboardState]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateAutomationSettings]
 * @property {(payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [automationSaveWorkflow]
 * @property {(id: string) => Promise<Record<string, unknown>>} [automationDeleteWorkflow]
 * @property {(id: string) => Promise<{ workflowId: string, secret: string }>} [automationRotateWebhookSecret]
 * @property {(id: string) => Promise<{ workflowId: string, deleted: boolean }>} [automationDeleteWebhookSecret]
 * @property {(id: string, inputs?: Record<string, unknown>) => Promise<Record<string, unknown>>} [automationDryRunWorkflow]
 * @property {(id: string, inputs?: Record<string, unknown>) => Promise<Record<string, unknown>>} [automationRunWorkflow]
 * @property {(runId: string) => Promise<Record<string, unknown>>} [automationCancelRun]
 * @property {(id: string, enabled: boolean) => Promise<Record<string, unknown>>} [automationToggleSchedule]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateSharedSettings]
 * @property {(serviceId: string, enabled: boolean) => Promise<Record<string, unknown>>} [setServiceEnabled]
 * @property {(serviceId: string, mode: 'quick' | 'full') => Promise<Record<string, unknown>>} [restartService]
 * @property {(mode: 'quick' | 'full') => Promise<Record<string, unknown>>} [restartAllServices]
 * @property {(serviceId: string, enabled: boolean) => Promise<Record<string, unknown>>} [setServiceTrayEnabled]
 * @property {(serviceId: string, enabled: boolean, opts?: { persistTask?: boolean, includeTerminal?: boolean }) => Promise<Record<string, unknown>>} [setServiceElevated]
 * @property {(opts: { action: 'install' | 'uninstall', allowElevatedTerminal?: boolean }) => Promise<Record<string, unknown>>} [manageElevatedWorkerTask]
 * @property {(provider: import('./tunnel-manager.js').TunnelProvider, opts?: { cloudflareToken?: string, clearCloudflareToken?: boolean, cloudflareHostname?: string }) => Promise<Record<string, unknown>>} [setTunnelProvider]
 * @property {() => Promise<Record<string, unknown>>} [regenerateTunnel]
 * @property {(requestId: string, approve: boolean, grantedScopes?: string[]) => Promise<Record<string, unknown>>} [decideOAuth]
 * @property {(clientId: string) => Promise<Record<string, unknown>>} [revokeOAuthClient]
 * @property {(keyId?: string, revokeOAuth?: boolean) => Promise<Record<string, unknown>>} [rotateKeyringKey]
 * @property {(name: string, allowedServices?: string[] | null, allowedScopes?: string[] | null, extra?: { toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean, expiresAt?: string | null, rateLimitPerMin?: number | null }) => Promise<Record<string, unknown>>} [addKeyringKey]
 * @property {(keyId: string, patch: { name?: string, allowedServices?: string[] | null, allowedScopes?: string[] | null, toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean, expiresAt?: string | null, rateLimitPerMin?: number | null }) => Promise<Record<string, unknown>>} [updateKeyringKey]
 * @property {(keyId: string) => Promise<Record<string, unknown>>} [setActiveKeyringKey]
 * @property {(keyId: string) => Promise<Record<string, unknown>>} [deleteKeyringKey]
 * @property {() => Promise<Record<string, unknown>>} [pickFolderMount]
 * @property {(dirPath: string, readOnly?: boolean) => Promise<Record<string, unknown>>} [addFolderMount]
 * @property {(name: string) => Promise<Record<string, unknown>>} [removeFolderMount]
 * @property {(service: string, targetId: string) => Record<string, unknown>} [clearAuthCooldown]
 * @property {(name: string, allowRemoteMcp: boolean) => Promise<Record<string, unknown>>} [setFolderMountAllowRemote]
 * @property {(mounts: Array<{ path: string, readOnly?: boolean }>) => Promise<Record<string, unknown>>} [replaceFolderMounts]
 * @property {() => Promise<Array<Record<string, unknown>>>} [listFolderSnapshots]
 * @property {(patch: { readOnly?: boolean, secretGuardEnabled?: boolean, requireWriteApproval?: boolean, shellEnabled?: boolean, enableOpenApi?: boolean, disabledTools?: string[], semanticSearch?: Partial<import('./settings-store.js').FolderSemanticSearchSettings> }) => Promise<Record<string, unknown>>} [updateFolderSecurity]
 * @property {(mountName?: string) => Promise<Record<string, unknown>>} [rebuildFolderIndex]
 * @property {(presets: Array<Record<string, unknown>>) => Promise<Record<string, unknown>>} [updateFolderPresets]
 * @property {(presetId: string, mountName?: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>} [runFolderPreset]
 * @property {(payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [testFolderPreset]
 * @property {(mountName: string) => Promise<Record<string, unknown>>} [suggestFolderPresets]
 * @property {(jobId: string) => Promise<unknown>} [stopFolderJob]
 * @property {(id: string, force?: boolean) => Promise<Record<string, unknown>>} [revertFolderSnapshot]
 * @property {(serviceId: string, opts?: { isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean }) => Promise<Record<string, unknown>>} [runServiceSelfRepair]
 * @property {(opts?: { isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean, serviceId?: string }) => Promise<Record<string, unknown>>} [runSelfRepair]
 * @property {() => Record<string, unknown> | Promise<Record<string, unknown>>} [dismissDiagnostics]
 * @property {() => Promise<void>} requestShutdown
 * @property {() => Promise<void>} [requestRestart]
 * @property {() => Record<string, unknown> | Promise<Record<string, unknown>>} [getUpdateStatus]
 * @property {(opts?: { bypassCache?: boolean }) => Promise<Record<string, unknown>>} [checkForUpdates]
 * @property {(version?: string | null) => Promise<Record<string, unknown>>} [dismissUpdate]
 * @property {(opts?: { auto?: boolean }) => Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, targetVersion?: string, installMethod?: string }>} [requestUpdate]
 * @property {() => Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, installMethod?: string }>} [requestNightlyUpdate]
 * @property {(maxLines?: number) => Promise<{ exists: boolean, lines: string[], text: string, logPath: string }>} [getUpdateLogTail]
 * @property {() => Promise<import('./maintenance-manager.js').MaintenanceStatusSnapshot>} [getMaintenanceStatus]
 * @property {(target: string, opts?: { authorized?: boolean, force?: boolean, clientIp?: string }) => Promise<import('./maintenance-manager.js').MaintenanceInstallResult>} [runMaintenanceInstall]
 * @property {(collectPlaygroundTools?: () => Promise<Array<Record<string, any>>>) => import('./operator-assistant.js').OperatorAssistant} [getOperatorAssistant]
 */

/**
 * @typedef {Object} DashboardServerOptions
 * @property {string} [host]
 * @property {number} listenPort - Loopback port (default 8933, 0 allowed in tests).
 * @property {boolean} [lanEnabled] - Allow opt-in intranet (LAN) access.
 * @property {string} [lanAllowlist] - Optional comma-separated IP/CIDR allowlist.
 * @property {import('./audit-log.js').AuditLog} auditLog
 * @property {import('./approval-queue.js').ApprovalQueue | null} [approvalQueue]
 * @property {import('../local-browser/mcp-transform.js').ScreenshotGallery | null} [screenshotGallery]
 * @property {import('./service-plugin.js').ServiceRegistry | null} [registry]
 * @property {DashboardController} controller
 */

/**
 * Loopback-only local control & live audit dashboard server (NEVER exposed via Tailscale Funnel).
 */
export class DashboardServer {
  /**
   * @param {DashboardServerOptions} options
   */
  constructor(options) {
    this.host = options.host ?? '127.0.0.1';
    this.listenPort = options.listenPort;
    this.lanEnabled = Boolean(options.lanEnabled);
    this.lanAllowlist = typeof options.lanAllowlist === 'string' ? options.lanAllowlist : '';
    this._auditLog = options.auditLog;
    this._approvalQueue = options.approvalQueue ?? null;
    this._screenshotGallery = options.screenshotGallery ?? null;
    this._registry = options.registry ?? null;
    this._controller = options.controller;
    /** @type {http.Server | null} */
    this._server = null;
    /** @type {Set<http.ServerResponse>} */
    this._sseClients = new Set();
    /** @type {WeakSet<http.ServerResponse>} */
    this._lanSseClients = new WeakSet();
    /** @type {Map<string, number>} */
    this._sseClientsByIp = new Map();
    /** @type {Set<http.ServerResponse>} */
    this._terminalStreams = new Set();
    /** @type {Map<string, number>} */
    this._terminalStreamsByIp = new Map();
    /** @type {WeakMap<http.ServerResponse, string>} */
    this._streamClientIps = new WeakMap();
    /** @type {ReturnType<typeof createTtlCache<string, { beforeLen: number, afterLen: number, hash: string, addedLines: number, removedLines: number, diff: string }>>} */
    this._snapshotDiffCache = createTtlCache({ max: MAX_SNAPSHOT_DIFF_CACHE_ENTRIES, ttlMs: 10 * 60_000 });
    /** @type {SseEventStore} */
    this._sseEventStore = new SseEventStore({
      maxEventsPerSession: 200,
      maxSessions: 4,
      ttlMs: Number.MAX_SAFE_INTEGER,
    });
    this._sseEventStore.registerSession('local');
    this._sseEventStore.registerSession('lan');
    /** @type {Set<import('node:net').Socket>} */
    this._sockets = new Set();
    /** @type {ReturnType<typeof setInterval> | null} */
    this._keepaliveTimer = null;

    this._onAuditEntry = (/** @type {import('./audit-log.js').AuditEntry} */ entry) => {
      this._broadcast('entry', entry);
    };
    this._onAuditCleared = () => {
      this._broadcast('cleared', {});
    };
    this._onApprovalRequested = (/** @type {import('./approval-queue.js').PendingApprovalSnapshot} */ item) => {
      this._broadcast('approval_requested', item);
    };
    this._onApprovalResolved = (/** @type {Record<string, unknown>} */ item) => {
      this._broadcast('approval_resolved', item);
    };
    this._onScreenshot = (/** @type {import('../local-browser/mcp-transform.js').ScreenshotMetadata} */ meta) => {
      this._broadcast('screenshot', meta);
    };
    this._router = this._buildRouter();
    this._onScreenshotsCleared = (/** @type {{ serviceId?: string | null } | undefined} */ payload) => {
      this._broadcast('screenshots_cleared', { serviceId: payload?.serviceId ?? null });
    };
  }

  /**
   * Increments the active stream count for `ip`.
   *
   * @param {Map<string, number>} map
   * @param {string} ip
   * @param {http.ServerResponse} res
   */
  _trackStreamClient(map, ip, res) {
    this._streamClientIps.set(res, ip);
    map.set(ip, (map.get(ip) ?? 0) + 1);
  }

  /**
   * Decrements the active stream count for `res`.
   *
   * @param {Map<string, number>} map
   * @param {http.ServerResponse} res
   */
  _releaseStreamClient(map, res) {
    const ip = this._streamClientIps.get(res);
    if (ip === undefined) return;
    this._streamClientIps.delete(res);
    const next = (map.get(ip) ?? 1) - 1;
    if (next <= 0) map.delete(ip);
    else map.set(ip, next);
  }

  /**
   * Builds unified navigation items from the service registry.
   *
   * @returns {import('./dashboard-shell.js').DashboardNavItem[] | undefined}
   */
  _buildNavItems() {
    if (!this._registry) return undefined;
    return buildServiceNavItems(this._registry.list().map((svc) => svc.getStatus()));
  }

  /**
   * Collects enabled tool definitions across all registered in-process services for `/playground`.
   *
   * @returns {Promise<Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>>}
   */
  async _collectPlaygroundTools() {
    if (!this._registry) return [];
    /** @type {Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>} */
    const out = [];
    for (const svc of this._registry.list()) {
      const st = svc.getStatus();
      if (st.enabled === false) continue;
      const maybeBase =
        /** @type {{ listActiveTools?: (scopes: string[]) => Array<Record<string, unknown>>, scopes?: string[] }} */ (
          /** @type {unknown} */ (svc)
        );
      if (typeof maybeBase.listActiveTools === 'function') {
        const list = maybeBase.listActiveTools(svc.scopes ?? []);
        for (const t of list) {
          out.push({
            service: st.id,
            name: String(t.name || ''),
            description: String(t.description || ''),
            inputSchema: /** @type {Record<string, unknown>} */ (t.inputSchema ?? { type: 'object', properties: {} }),
          });
        }
      }
    }
    return out;
  }

  /**
   * Broadcasts an SSE event with a sequential `id:` backed by `SseEventStore`
   * to all connected local dashboard tabs (supporting `Last-Event-ID` replay).
   *
   * @param {string} eventName
   * @param {unknown} payload
   */
  _broadcast(eventName, payload) {
    const localStored = this._sseEventStore.append('local', eventName, payload);
    const frame = localStored.frame;
    /** @type {string | null} */
    let lanFrame = null;
    if (this._sseClients.size === 0) {
      // Keep the LAN ring buffer in sync even when no LAN client is currently attached.
      this._sseEventStore.append('lan', eventName, redactLanStatusPayload(payload));
      return;
    }
    for (const client of this._sseClients) {
      if (client.writableEnded || client.destroyed || client.writableLength > MAX_STREAM_BACKPRESSURE_BYTES) {
        this._sseClients.delete(client);
        this._lanSseClients.delete(client);
        this._releaseStreamClient(this._sseClientsByIp, client);
        if (!client.writableEnded && !client.destroyed) {
          try {
            client.end();
          } catch {
            // Ignore teardown write errors.
          }
        }
        continue;
      }
      try {
        const isLan = this._lanSseClients.has(client);
        if (isLan) {
          if (lanFrame === null) {
            lanFrame = this._sseEventStore.append('lan', eventName, redactLanStatusPayload(payload)).frame;
          }
          client.write(lanFrame);
        } else {
          client.write(frame);
        }
      } catch {
        this._sseClients.delete(client);
        this._lanSseClients.delete(client);
        this._releaseStreamClient(this._sseClientsByIp, client);
      }
    }
    if (lanFrame === null) {
      this._sseEventStore.append('lan', eventName, redactLanStatusPayload(payload));
    }
  }

  /**
   * Returns true when at least one dashboard SSE client is connected.
   *
   * @returns {boolean}
   */
  hasSseClients() {
    return this._sseClients.size > 0;
  }

  /**
   * Pushes a fresh full status snapshot to connected dashboard tabs.
   *
   * @param {Record<string, unknown>} snapshot
   */
  broadcastState(snapshot) {
    if (this._sseClients.size === 0) return;
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
      const rec = /** @type {Record<string, unknown>} */ (snapshot);
      /** @param {unknown} list */
      const stripEntries = (list) =>
        Array.isArray(list)
          ? list.map((item) => {
              if (!item || typeof item !== 'object' || !('argsPayload' in item)) return item;
              const copy = { .../** @type {Record<string, unknown>} */ (item) };
              delete copy.argsPayload;
              return copy;
            })
          : list;
      const stripped = {
        ...rec,
        ...(Array.isArray(rec.entries) ? { entries: stripEntries(rec.entries) } : {}),
        ...(Array.isArray(rec.audit) ? { audit: stripEntries(rec.audit) } : {}),
      };
      this._broadcast('state', stripped);
      return;
    }
    this._broadcast('state', snapshot);
  }

  /**
   * Pushes a named real-time SSE event to all connected dashboard tabs.
   *
   * @param {string} eventName
   * @param {unknown} payload
   */
  broadcastEvent(eventName, payload) {
    this._broadcast(eventName, payload);
  }

  /**
   * Starts listening strictly on `127.0.0.1:<listenPort>`.
   *
   * @returns {Promise<number>}
   */
  async start() {
    if (this._server) return this.getPort();

    this._auditLog.on('entry', this._onAuditEntry);
    this._auditLog.on('cleared', this._onAuditCleared);
    this._approvalQueue?.on('requested', this._onApprovalRequested);
    this._approvalQueue?.on('resolved', this._onApprovalResolved);
    this._screenshotGallery?.on('screenshot', this._onScreenshot);
    this._screenshotGallery?.on('cleared', this._onScreenshotsCleared);

    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 30_000;
    server.on('connection', (socket) => {
      this._sockets.add(socket);
      socket.on('close', () => {
        this._sockets.delete(socket);
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.listenPort, this.host, () => {
        server.off('error', reject);
        resolve(undefined);
      });
    });

    this._keepaliveTimer = setInterval(() => {
      for (const client of this._sseClients) {
        if (client.writableEnded || client.destroyed || client.writableLength > MAX_STREAM_BACKPRESSURE_BYTES) {
          this._sseClients.delete(client);
          this._lanSseClients.delete(client);
          this._releaseStreamClient(this._sseClientsByIp, client);
          if (!client.writableEnded && !client.destroyed) {
            try {
              client.end();
            } catch {
              // Ignore teardown write errors.
            }
          }
          continue;
        }
        try {
          client.write(': keepalive\n\n');
        } catch {
          this._sseClients.delete(client);
          this._lanSseClients.delete(client);
          this._releaseStreamClient(this._sseClientsByIp, client);
        }
      }
      for (const stream of this._terminalStreams) {
        if (stream.writableEnded || stream.destroyed || stream.writableLength > MAX_STREAM_BACKPRESSURE_BYTES) {
          this._terminalStreams.delete(stream);
          this._releaseStreamClient(this._terminalStreamsByIp, stream);
          if (!stream.writableEnded && !stream.destroyed) {
            try {
              stream.end();
            } catch {
              // Ignore teardown write errors.
            }
          }
          continue;
        }
        try {
          stream.write(': keepalive\n\n');
        } catch {
          this._terminalStreams.delete(stream);
          this._releaseStreamClient(this._terminalStreamsByIp, stream);
        }
      }
    }, 20_000);
    if (typeof this._keepaliveTimer.unref === 'function') {
      this._keepaliveTimer.unref();
    }

    this._server = server;
    return this.getPort();
  }

  /**
   * Stops the dashboard server and closes SSE connections cleanly.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this._auditLog.off('entry', this._onAuditEntry);
    this._auditLog.off('cleared', this._onAuditCleared);
    this._approvalQueue?.off('requested', this._onApprovalRequested);
    this._approvalQueue?.off('resolved', this._onApprovalResolved);
    this._screenshotGallery?.off('screenshot', this._onScreenshot);
    this._screenshotGallery?.off('cleared', this._onScreenshotsCleared);

    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }

    for (const client of this._sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already closed streams.
      }
    }
    this._sseClients.clear();
    this._sseClientsByIp.clear();
    for (const stream of this._terminalStreams) {
      try {
        stream.end();
      } catch {
        // Ignore already closed terminal streams.
      }
    }
    this._terminalStreams.clear();
    this._terminalStreamsByIp.clear();

    const server = this._server;
    this._server = null;
    if (!server) return;

    for (const socket of this._sockets) {
      socket.destroy();
    }
    this._sockets.clear();

    await new Promise((resolve) => {
      server.close(() => resolve(undefined));
    });
  }

  /**
   * Updates intranet (LAN) access policy dynamically.
   *
   * @param {{ enabled?: boolean, allowlist?: string }} opts
   */
  setLanAccess(opts) {
    if (typeof opts.enabled === 'boolean') this.lanEnabled = opts.enabled;
    if (typeof opts.allowlist === 'string') this.lanAllowlist = opts.allowlist;
  }

  /**
   * Rebinds the HTTP server to a new listen host (e.g. `127.0.0.1` <-> `0.0.0.0`).
   *
   * @param {string} nextHost
   * @returns {Promise<number>}
   */
  async rebind(nextHost) {
    if (!this._server) {
      this.host = nextHost;
      return this.listenPort;
    }
    if (this.host === nextHost) return this.getPort();
    await this.stop();
    this.host = nextHost;
    return this.start();
  }

  /**
   * Redacts sensitive fields from payloads returned to non-trusted LAN callers.
   *
   * @template T
   * @param {http.IncomingMessage} req
   * @param {T} payload
   * @returns {T}
   */
  _redactForRequest(req, payload) {
    return this._isTrustedLocalRequest(req) ? payload : /** @type {T} */ (redactLanStatusPayload(payload));
  }

  /**
   * Returns true when `req` originates directly from same-machine loopback OR
   * directly from an IP matching an explicitly configured LAN IP/CIDR whitelist
   * (with `this.lanEnabled` ON and no reverse-proxy/tunnel forwarding headers).
   * Explicitly allowlisted LAN clients are treated as trusted loopback for
   * execute, modify, and settings-save operations.
   *
   * @param {http.IncomingMessage} req
   * @returns {boolean}
   */
  _isTrustedLocalRequest(req) {
    if (isSameMachineRequest(req)) return true;
    if (!this.lanEnabled) return false;
    if (hasProxyForwardingHeaders(req)) return false;
    if (!hasExplicitLanAllowlist(this.lanAllowlist)) return false;
    return isAllowedDashboardClientIp(req.socket?.remoteAddress || '', true, this.lanAllowlist);
  }

  /**
   * Returns true when `req` is authorised to execute maintenance or non-destructive
   * LAN UI actions.
   *
   * @param {http.IncomingMessage} req
   * @returns {boolean}
   */
  _isMaintenanceAuthorized(req) {
    if (this._isTrustedLocalRequest(req)) return true;
    if (!this.lanEnabled) return false;
    if (hasProxyForwardingHeaders(req)) return false;
    return isAllowedDashboardClientIp(req.socket?.remoteAddress || '', true, this.lanAllowlist);
  }

  /**
   * Returns the bound TCP port.
   *
   * @returns {number}
   */
  getPort() {
    const addr = this._server?.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return this.listenPort;
  }

  /**
   * Builds the `find-my-way` radix-tree router for all core dashboard page and API routes.
   *
   * @returns {import('find-my-way').Instance<import('find-my-way').HTTPVersion.V1>}
   */
  _buildRouter() {
    const router = FindMyWay({ ignoreTrailingSlash: false });
    /** @type {import('./dashboard-static.js').DashboardRouteRegister} */
    const on = (routeMethod, routePath, handler, aliases = []) => {
      const wrapped = /** @type {import('find-my-way').Handler<import('find-my-way').HTTPVersion.V1>} */ (
        /** @type {unknown} */ (handler)
      );
      router.on(routeMethod, routePath, wrapped);
      for (const alias of aliases) {
        router.on(routeMethod, alias, wrapped);
      }
    };

    registerDashboardServiceRoutes({
      on,
      controller: this._controller,
      registry: this._registry,
      snapshotDiffCache: this._snapshotDiffCache,
      buildNavItems: () => this._buildNavItems(),
      collectPlaygroundTools: () => this._collectPlaygroundTools(),
      getPort: () => this.getPort(),
      isTrustedLocalRequest: (r) => this._isTrustedLocalRequest(r),
      isMaintenanceAuthorized: (r) => this._isMaintenanceAuthorized(r),
      redactForRequest: (r, p) => this._redactForRequest(r, p),
      broadcastState: (snap) => this.broadcastState(snap),
      broadcastEvent: (eventName, payload) => this.broadcastEvent(eventName, payload),
    });

    registerDashboardApiRoutes({
      on,
      controller: this._controller,
      registry: this._registry,
      screenshotGallery: this._screenshotGallery,
      sseClients: this._sseClients,
      lanSseClients: this._lanSseClients,
      sseClientsByIp: this._sseClientsByIp,
      sseEventStore: this._sseEventStore,
      maxSseClients: MAX_SSE_CLIENTS,
      maxSseClientsPerIp: MAX_SSE_CLIENTS_PER_IP,
      collectPlaygroundTools: () => this._collectPlaygroundTools(),
      isTrustedLocalRequest: (r) => this._isTrustedLocalRequest(r),
      isMaintenanceAuthorized: (r) => this._isMaintenanceAuthorized(r),
      redactForRequest: (r, p) => this._redactForRequest(r, p),
      broadcastState: (snap) => this.broadcastState(snap),
      broadcastEvent: (eventName, payload) => this.broadcastEvent(eventName, payload),
      trackStreamClient: (map, ip, s) => this._trackStreamClient(map, ip, s),
      releaseStreamClient: (map, s) => this._releaseStreamClient(map, s),
    });

    registerDashboardAssistantRoutes({
      on,
      getAssistant: () =>
        typeof this._controller?.getOperatorAssistant === 'function'
          ? this._controller.getOperatorAssistant(() => this._collectPlaygroundTools())
          : null,
      isTrustedLocalRequest: (r) => this._isTrustedLocalRequest(r),
      isMaintenanceAuthorized: (r) => this._isMaintenanceAuthorized(r),
    });

    return router;
  }

  /**
   * Routes a dashboard HTTP request with strict loopback Host and CSRF checks.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {Promise<void>}
   */
  async _handleRequest(req, res) {
    if (!isAllowedDashboardClientIp(req.socket?.remoteAddress, this.lanEnabled, this.lanAllowlist)) {
      sendJson(res, 403, { error: 'Forbidden: client IP is not allowed to access the dashboard.' });
      return;
    }
    const boundPort = this.getPort();
    if (!isAllowedDashboardHost(req.headers.host, boundPort, this.lanEnabled, this.lanAllowlist)) {
      sendJson(res, 403, { error: 'Forbidden: invalid Host header for dashboard.' });
      return;
    }

    const method = req.method || 'GET';

    try {
      /** @type {URL} */
      let parsedUrl;
      try {
        parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      } catch (urlErr) {
        if (urlErr instanceof TypeError) {
          const err = new Error('Invalid request URL');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        throw urlErr;
      }
      const pathname = parsedUrl.pathname;

      if (pathname.startsWith('/api/')) {
        const isMutation = method !== 'GET' && method !== 'HEAD';
        const contentLength = Number(req.headers['content-length'] || 0);
        const isBodylessDelete =
          method === 'DELETE' &&
          !req.headers['transfer-encoding'] &&
          (!Number.isFinite(contentLength) || contentLength === 0);
        if (
          !isAllowedMutationOrigin(
            req.headers,
            boundPort,
            isMutation,
            this.lanEnabled,
            !isBodylessDelete,
            this.lanAllowlist
          )
        ) {
          sendJson(res, 403, { error: 'Forbidden: cross-origin or non-JSON API request blocked.' });
          return;
        }
        if (!this._isTrustedLocalRequest(req)) {
          // Non-whitelisted direct LAN clients (blank allowlist, private subnet) may still call
          // maintenance routes, non-destructive UI actions (dismiss banners, probe/test), and
          // UI-only `/api/settings` patches (checked against UI_ONLY_SETTING_KEYS in handler).
          const isLanAllowedPost =
            method === 'POST' &&
            (isLanMaintenancePostPath(pathname) || pathname === '/api/settings') &&
            this._isMaintenanceAuthorized(req);
          if (isMutation && !isLanAllowedPost) {
            sendJson(res, 403, {
              ok: false,
              error: 'Forbidden: dashboard mutations require loopback or an allowlisted LAN IP.',
            });
            return;
          }
          if (isLoopbackOnlyGetApiPath(pathname)) {
            sendJson(res, 403, {
              ok: false,
              error: 'Forbidden: this endpoint requires loopback or an allowlisted LAN IP.',
            });
            return;
          }
        }
      }
      if (method === 'GET') {
        const staticSpec = STATIC_ASSET_SPECS.get(pathname);
        if (staticSpec) {
          await serveCachedStaticAsset(
            req,
            res,
            staticSpec.filePath,
            staticSpec.contentType,
            staticSpec.missingError,
            parsedUrl
          );
          return;
        }
      }

      const sameMachine = this._isTrustedLocalRequest(req);
      /** @param {Record<string, unknown>} payload */
      const maybeRedactSsrState = (payload) =>
        sameMachine ? payload : /** @type {Record<string, unknown>} */ (redactLanStatusPayload(payload));

      if (pathname.includes('%')) {
        try {
          decodeURIComponent(pathname);
        } catch {
          sendJson(res, 400, { error: 'Invalid URL encoding.' });
          return;
        }
      }
      const routeMatch = this._router.find(/** @type {import('find-my-way').HTTPMethod} */ (method), pathname);
      if (routeMatch) {
        const handler = /** @type {(ctx: Record<string, unknown>) => Promise<void> | void} */ (
          /** @type {unknown} */ (routeMatch.handler)
        );
        await handler({
          req,
          res,
          parsedUrl,
          pathname,
          method,
          boundPort,
          sameMachine,
          maybeRedactSsrState,
          routeParams: routeMatch.params,
        });
        return;
      }

      /** @type {import('./dashboard-routes/connector-routes.js').DomainRouteContext} */
      const routeCtx = {
        req,
        res,
        method,
        pathname,
        parsedUrl,
        controller: this._controller,
        broadcastState: (snap) => this.broadcastState(snap),
        readJsonBody,
        sendJson,
        sendCompressedJson,
        formatSafeErrorMessage,
        isSameMachineRequest,
        isTrustedLocalRequest: (r) => this._isTrustedLocalRequest(r),
        isMaintenanceAuthorized: (r) => this._isMaintenanceAuthorized(r),
        redactForRequest: (r, p) => this._redactForRequest(r, p),
        normalizeIp,
        auditLog: this._auditLog,
        registry: this._registry,
        getPort: () => this.getPort(),
        broadcastEvent: (eventName, payload) => this.broadcastEvent(eventName, payload),
        isUiOnlySettingsPatch,
        trackStreamClient: (map, ip, s) => this._trackStreamClient(map, ip, s),
        releaseStreamClient: (map, s) => this._releaseStreamClient(map, s),
        terminalStreams: this._terminalStreams,
        terminalStreamsByIp: this._terminalStreamsByIp,
        maxSseClients: MAX_SSE_CLIENTS,
        maxSseClientsPerIp: MAX_SSE_CLIENTS_PER_IP,
        maxStreamBackpressureBytes: MAX_STREAM_BACKPRESSURE_BYTES,
        maxTerminalReplayBytes: MAX_TERMINAL_REPLAY_BYTES,
        defaultMaxJsonBodyBytes: DEFAULT_MAX_JSON_BODY_BYTES,
        largeMaxJsonBodyBytes: LARGE_MAX_JSON_BODY_BYTES,
        sendDashboardHtml,
        escapeHtml,
      };
      if (await handleOauthRoutes(routeCtx)) return;
      if (await handleSettingsRoutes(routeCtx)) return;
      if (await handleAuditRoutes(routeCtx)) return;
      if (await handleTerminalRoutes(routeCtx)) return;
      if (await handleConnectorRoutes(routeCtx)) return;
      if (await handleDbRoutes(routeCtx)) return;
      if (await handleSshRoutes(routeCtx)) return;
      if (await handleAutomationRoutes(routeCtx)) return;
      if (await handleDownloadRoutes(routeCtx)) return;

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = redactInlineCredentials(redactToken(rawMessage));
      const rawStatus = /** @type {Error & { statusCode?: unknown }} */ (err).statusCode;
      const status =
        typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
          ? rawStatus
          : 500;
      const rawStderr =
        typeof (/** @type {Error & { stderr?: unknown }} */ (err).stderr) === 'string'
          ? /** @type {Error & { stderr: string }} */ (err).stderr.trim()
          : '';
      const rawStdout =
        typeof (/** @type {Error & { stdout?: unknown }} */ (err).stdout) === 'string'
          ? /** @type {Error & { stdout: string }} */ (err).stdout.trim()
          : '';
      const stderr = rawStderr ? redactInlineCredentials(redactToken(rawStderr)).slice(0, 4000) : '';
      const stdout = rawStdout ? redactInlineCredentials(redactToken(rawStdout)).slice(0, 4000) : '';
      const rawSteps = /** @type {Error & { steps?: unknown }} */ (err).steps;
      const steps = Array.isArray(rawSteps)
        ? rawSteps.map((st) => {
            const s = /** @type {Record<string, unknown>} */ (st && typeof st === 'object' ? st : {});
            const stOut =
              typeof s.stdout === 'string' ? redactInlineCredentials(redactToken(s.stdout)).slice(0, 2000) : '';
            const stErr =
              typeof s.stderr === 'string' ? redactInlineCredentials(redactToken(s.stderr)).slice(0, 2000) : '';
            return {
              index: typeof s.index === 'number' ? s.index : 0,
              command: typeof s.command === 'string' ? s.command : '',
              args: Array.isArray(s.args) ? s.args.map((a) => String(a)) : [],
              ...(typeof s.label === 'string' && s.label ? { label: s.label } : {}),
              ok: Boolean(s.ok),
              exitCode: typeof s.exitCode === 'number' ? s.exitCode : null,
              durationMs: typeof s.durationMs === 'number' ? s.durationMs : 0,
              stdout: stOut,
              stderr: stErr,
            };
          })
        : undefined;
      const failedStepIndex =
        typeof (/** @type {Error & { failedStepIndex?: unknown }} */ (err).failedStepIndex) === 'number'
          ? /** @type {Error & { failedStepIndex: number }} */ (err).failedStepIndex
          : undefined;
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, status, {
          error: message,
          ...(stderr ? { stderr } : {}),
          ...(stdout ? { stdout } : {}),
          ...(steps ? { steps } : {}),
          ...(failedStepIndex !== undefined ? { failedStepIndex } : {}),
        });
      }
    }
  }
}
