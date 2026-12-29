// @ts-check
import { collectHostMetrics } from './host-metrics.js';
import crypto from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTwoFilesPatch, diffLines } from 'diff';
import { renderSVG } from 'uqr';
import { renderBrowserDashboardView } from '../local-browser/dashboard-view.js';
import { renderConnectorDashboardView } from '../local-connector/dashboard-view.js';
import { renderAutomationDashboardView } from '../local-automation/dashboard-view.js';
import { renderDbDashboardView } from '../local-db/dashboard-view.js';
import { renderDesktopDashboardView } from '../local-desktop/dashboard-view.js';
import { renderDownloadDashboardView } from '../local-download/dashboard-view.js';
import { renderFolderDashboardView } from '../local-folder/dashboard-view.js';
import { renderTerminalDashboardView } from '../local-terminal/dashboard-view.js';
import { API_DOC_CATEGORIES, API_DOCS_VERSION, API_ENDPOINTS } from './api-docs-catalog.js';
import {
  buildBackupInspectManifest,
  decryptBackupBundle,
  encryptBackupBundle,
  prepareBackupRestoreSettings,
} from './backup-manager.js';
import { redactInlineCredentials } from './audit-log.js';
import { GITHUB_REPO_URL, normalizeHubTab, renderDeveloperHubView } from './dashboard-hub.js';
import { handleAutomationRoutes } from './dashboard-routes/automation-routes.js';
import { handleConnectorRoutes } from './dashboard-routes/connector-routes.js';
import { handleDbRoutes } from './dashboard-routes/db-routes.js';
import { handleSshRoutes } from './dashboard-routes/ssh-routes.js';
import { renderSshDashboardHtml } from '../local-ssh/dashboard-view.js';
import { handleDownloadRoutes } from './dashboard-routes/download-routes.js';
import { buildServiceNavItems, escapeHtml } from './dashboard-shell.js';
import {
  buildClientConfigPayload,
  getDefaultClientConfigPath,
  writeClientConfigFile,
} from './client-config-generator.js';
import { renderDashboardHtml } from './dashboard-ui.js';
import { renderStructuredDiffHtml } from './diff-view.js';
import {
  compressPayload,
  computeWeakEtag,
  matchesIfNoneMatch,
  sendCompressedHtml,
  sendCompressedJson,
  sendJson as sendHttpJson,
} from './http-utils.js';
import { redactToken } from './keyring-store.js';
import { loadReadmeHtml, renderMarkdownToHtml } from './markdown-renderer.js';
import { selectResponseEncoding } from './mcp-transport.js';
import { formatPrometheusMetrics } from './metrics-exporter.js';
import { isSameMachineRequest } from './rate-limiter.js';
import { SELF_REPAIR_SERVICE_IDS } from './service-self-repair.js';
import { VALID_TOGGLEABLE_PROVIDER_IDS } from './settings-store.js';
import { renderSharedDashboardView } from './shared-dashboard-view.js';

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SHARED_DIR, '..', '..');
const README_PATH = path.join(REPO_ROOT, 'README.md');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');
const COMMON_CSS_PATH = path.resolve(SHARED_DIR, 'css', 'dist', 'common.css');
const XTERM_CSS_PATH = path.resolve(SHARED_DIR, 'css', 'dist', 'xterm.css');
const XTERM_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'xterm.bundle.js');
const IDIOMORPH_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'idiomorph.bundle.js');
const UFUZZY_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'ufuzzy.bundle.js');
const EDITOR_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'editor.bundle.js');
const DAG_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'dag.bundle.js');
const UPLOT_CSS_PATH = path.resolve(SHARED_DIR, 'css', 'dist', 'uplot.css');
const UPLOT_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'uplot.bundle.js');
const DASHBOARD_SHELL_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'dashboard-shell.bundle.js');
const SHARED_DASHBOARD_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'shared-dashboard.bundle.js');
const BROWSER_DASHBOARD_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'browser-dashboard.bundle.js');
const SERVICE_DASHBOARD_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'service-dashboard.bundle.js');
const DASHBOARD_HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'none'";
const HUB_HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'none'";

/** @type {string | null} */
let cachedPackageVersion = null;

/** @type {Map<string, { mtimeMs: number, size: number, body: Buffer, etag: string, br?: Buffer, gzip?: Buffer }>} */
const staticAssetCache = new Map();

/**
 * Serves a built static dashboard asset with mtime-validated in-memory caching,
 * lazy pre-compressed Brotli/Gzip variants, and RFC 9110 weak `ETag` / `304` support.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} filePath
 * @param {string} contentType
 * @param {string} missingError
 */
async function serveCachedStaticAsset(req, res, filePath, contentType, missingError) {
  try {
    const st = await stat(filePath);
    let entry = staticAssetCache.get(filePath);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
      const body = await readFile(filePath);
      entry = { mtimeMs: st.mtimeMs, size: st.size, body, etag: computeWeakEtag(body) };
      staticAssetCache.set(filePath, entry);
    }
    if (matchesIfNoneMatch(req, entry.etag)) {
      res.writeHead(304, {
        etag: entry.etag,
        vary: 'Accept-Encoding',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      });
      res.end();
      return;
    }
    let out = entry.body;
    /** @type {'br' | 'gzip' | null} */
    let encoding = null;
    if (entry.body.byteLength >= 512) {
      const preferred = selectResponseEncoding(req.headers['accept-encoding']);
      if (preferred === 'br') {
        if (!entry.br) {
          const compressed = await compressPayload(entry.body, 'br', { minCompressBytes: 512, textMode: true });
          entry.br = compressed.encoding === 'br' ? compressed.body : entry.body;
        }
        if (entry.br.byteLength < entry.body.byteLength) {
          out = entry.br;
          encoding = 'br';
        }
      } else if (preferred === 'gzip') {
        if (!entry.gzip) {
          const compressed = await compressPayload(entry.body, 'gzip', { minCompressBytes: 512, textMode: true });
          entry.gzip = compressed.encoding === 'gzip' ? compressed.body : entry.body;
        }
        if (entry.gzip.byteLength < entry.body.byteLength) {
          out = entry.gzip;
          encoding = 'gzip';
        }
      }
    }
    /** @type {Record<string, string>} */
    const headers = {
      'content-type': contentType,
      'content-length': String(out.byteLength),
      etag: entry.etag,
      vary: 'Accept-Encoding',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    };
    if (encoding) {
      headers['content-encoding'] = encoding;
    }
    res.writeHead(200, headers);
    res.end(out);
  } catch {
    sendJson(res, 404, { error: missingError });
  }
}

/**
 * Reads and caches the Local MCP package version from `package.json`.
 *
 * @returns {Promise<string>}
 */
async function getPackageVersion() {
  if (cachedPackageVersion !== null) return cachedPackageVersion;
  try {
    const raw = await readFile(PACKAGE_JSON_PATH, 'utf8');
    const parsed = /** @type {{ version?: unknown }} */ (JSON.parse(raw));
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      cachedPackageVersion = parsed.version.trim();
      return cachedPackageVersion;
    }
    return '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const VALID_PROVIDER_SET = new Set(VALID_TOGGLEABLE_PROVIDER_IDS);
/** @type {Set<string>} */
const VALID_SELF_REPAIR_SERVICES = new Set(SELF_REPAIR_SERVICE_IDS);
const ALLOWED_SCREENSHOT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_SSE_CLIENTS = 50;
const MAX_SSE_CLIENTS_PER_IP = 15;
const MAX_TERMINAL_REPLAY_BYTES = 256 * 1024;
const MAX_SNAPSHOT_DIFF_BYTES = 256 * 1024;
const MAX_SNAPSHOT_DIFF_CACHE_ENTRIES = 48;
const DEFAULT_MAX_JSON_BODY_BYTES = 64 * 1024;
const LARGE_MAX_JSON_BODY_BYTES = 5 * 1024 * 1024;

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
 * @property {(id: string) => Promise<Record<string, unknown>>} [disconnectConnectorMcp]
 * @property {() => Promise<Record<string, unknown>>} [getDbDashboardState]
 * @property {() => Promise<Record<string, unknown>>} [getSshDashboardState]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} [updateSshSettings]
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
 * @property {(name: string, allowedServices?: string[] | null, allowedScopes?: string[] | null) => Promise<Record<string, unknown>>} [addKeyringKey]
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
 * Normalizes a socket or Host IP string (strips IPv6-mapped IPv4 prefix and zone ID).
 *
 * @param {string} rawIp
 * @returns {string}
 */
function normalizeIp(rawIp) {
  let ip = rawIp
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return ip;
}

/**
 * Expands a valid IPv6 address (including `::` compression and embedded IPv4 tails)
 * into a 128-bit unsigned BigInt.
 *
 * @param {string} ip
 * @returns {bigint | null}
 */
function ipv6ToBigInt(ip) {
  if (!net.isIPv6(ip)) return null;
  let work = ip.toLowerCase();
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.includes('.')) {
    const v4Int = ipv4ToInt(work.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  const groups = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out = (out << 16n) | BigInt(`0x${g}`);
  }
  return out;
}

/**
 * Checks whether an IPv6 address falls within an IPv6 CIDR block.
 *
 * @param {string} ip
 * @param {string} cidr
 * @returns {boolean}
 */
function matchesIpv6Cidr(ip, cidr) {
  const slashIdx = cidr.indexOf('/');
  if (slashIdx === -1) {
    const a = ipv6ToBigInt(ip);
    const b = ipv6ToBigInt(cidr);
    return a !== null && b !== null && a === b;
  }
  const netIp = normalizeIp(cidr.slice(0, slashIdx));
  const prefix = Number(cidr.slice(slashIdx + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
  const ipVal = ipv6ToBigInt(ip);
  const netVal = ipv6ToBigInt(netIp);
  if (ipVal === null || netVal === null) return false;
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return ipVal >> shift === netVal >> shift;
}

/**
 * Converts a dotted IPv4 address into an unsigned 32-bit integer.
 *
 * @param {string} ip
 * @returns {number | null}
 */
function ipv4ToInt(ip) {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/**
 * Checks whether an IPv4 address falls within a CIDR block.
 *
 * @param {string} ip
 * @param {string} cidr
 * @returns {boolean}
 */
function matchesIpv4Cidr(ip, cidr) {
  const slashIdx = cidr.indexOf('/');
  if (slashIdx === -1) return ip === cidr;
  const netIp = cidr.slice(0, slashIdx);
  const prefix = Number(cidr.slice(slashIdx + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipInt = ipv4ToInt(ip);
  const netInt = ipv4ToInt(netIp);
  if (ipInt === null || netInt === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

/**
 * Returns true if the normalized IP is a loopback address.
 *
 * @param {string} ip
 * @returns {boolean}
 */
function isLoopbackIp(ip) {
  return ip === '::1' || matchesIpv4Cidr(ip, '127.0.0.0/8');
}

/**
 * Parses a comma/whitespace-separated LAN IP/CIDR allowlist string.
 *
 * @param {string} [allowlist]
 * @returns {string[]}
 */
export function parseLanAllowlistEntries(allowlist = '') {
  return String(allowlist || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const slash = s.indexOf('/');
      if (slash === -1) return normalizeIp(s);
      return `${normalizeIp(s.slice(0, slash))}/${s.slice(slash + 1)}`;
    });
}

/**
 * Returns true when an explicit LAN IP/CIDR whitelist is configured.
 *
 * @param {string} [allowlist]
 * @returns {boolean}
 */
export function hasExplicitLanAllowlist(allowlist = '') {
  return parseLanAllowlistEntries(allowlist).length > 0;
}

/**
 * Returns true if the normalized IP is a private/intranet/Tailscale address.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateLanIp(ip) {
  if (isLoopbackIp(ip)) return true;
  if (net.isIPv4(ip)) {
    return (
      matchesIpv4Cidr(ip, '10.0.0.0/8') ||
      matchesIpv4Cidr(ip, '172.16.0.0/12') ||
      matchesIpv4Cidr(ip, '192.168.0.0/16') ||
      matchesIpv4Cidr(ip, '169.254.0.0/16') ||
      matchesIpv4Cidr(ip, '100.64.0.0/10')
    );
  }
  if (net.isIPv6(ip)) {
    // ULA fc00::/7 and link-local fe80::/10
    return matchesIpv6Cidr(ip, 'fc00::/7') || matchesIpv6Cidr(ip, 'fe80::/10');
  }
  return false;
}

/**
 * Validates whether a remote socket IP is permitted to access the dashboard.
 * Loopback is always allowed; non-loopback requires `lanEnabled` and either
 * matching an explicit IP/CIDR allowlist or (when blank) private/intranet subnets.
 *
 * @param {string | undefined} remoteAddress
 * @param {boolean} [lanEnabled]
 * @param {string} [allowlist]
 * @returns {boolean}
 */
export function isAllowedDashboardClientIp(remoteAddress, lanEnabled = false, allowlist = '') {
  if (!remoteAddress) return false;
  const ip = normalizeIp(remoteAddress);
  if (isLoopbackIp(ip)) return true;
  if (!lanEnabled) return false;

  const entries = parseLanAllowlistEntries(allowlist);
  if (entries.length === 0) {
    return isPrivateLanIp(ip);
  }
  return entries.some((entry) => {
    if (entry.includes('/')) {
      return net.isIPv4(ip) ? matchesIpv4Cidr(ip, entry) : net.isIPv6(ip) ? matchesIpv6Cidr(ip, entry) : false;
    }
    if (net.isIPv6(ip) && net.isIPv6(entry)) {
      return matchesIpv6Cidr(ip, entry);
    }
    return ip === entry;
  });
}

/**
 * Returns sorted LAN dashboard URLs for non-internal IPv4 interfaces.
 *
 * @param {number} port
 * @returns {string[]}
 */
export function getLanDashboardUrls(port) {
  /** @type {string[]} */
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (!info.internal && info.family === 'IPv4' && info.address) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return [...new Set(urls)].sort();
}

/**
 * Returns true if `ip` matches any local host network interface address.
 *
 * @param {string} ip
 * @returns {boolean}
 */
function isLocalHostInterfaceIp(ip) {
  const normalizedTarget = normalizeIp(ip);
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.address && normalizeIp(info.address) === normalizedTarget) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates that the HTTP `Host` header targets loopback (or an allowed LAN host
 * when `lanEnabled` is true) on the bound dashboard port, defending against DNS rebinding.
 *
 * @param {string | undefined} hostHeader
 * @param {number} boundPort
 * @param {boolean} [lanEnabled]
 * @param {string} [lanAllowlist]
 * @returns {boolean}
 */
export function isAllowedDashboardHost(hostHeader, boundPort, lanEnabled = false, lanAllowlist = '') {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (
    normalized === `127.0.0.1:${boundPort}` ||
    normalized === `localhost:${boundPort}` ||
    normalized === `[::1]:${boundPort}`
  ) {
    return true;
  }
  if (!lanEnabled) return false;

  const portSuffix = `:${boundPort}`;
  if (!normalized.endsWith(portSuffix)) return false;
  const hostPart = normalized.slice(0, -portSuffix.length);
  const hasAllowlist = hasExplicitLanAllowlist(lanAllowlist);
  if (hostPart.startsWith('[') && hostPart.endsWith(']')) {
    const inner = normalizeIp(hostPart.slice(1, -1));
    if (!net.isIPv6(inner) || !isPrivateLanIp(inner)) return false;
    return !hasAllowlist || isAllowedDashboardClientIp(inner, true, lanAllowlist) || isLocalHostInterfaceIp(inner);
  }
  if (net.isIPv4(hostPart)) {
    if (!isPrivateLanIp(hostPart)) return false;
    return (
      !hasAllowlist || isAllowedDashboardClientIp(hostPart, true, lanAllowlist) || isLocalHostInterfaceIp(hostPart)
    );
  }
  const machineHost = os.hostname().trim().toLowerCase();
  return Boolean(machineHost) && (hostPart === machineHost || hostPart === `${machineHost}.local`);
}

/**
 * Validates `Origin`, `Sec-Fetch-Site`, and (for JSON mutations) `Content-Type: application/json`
 * headers to prevent cross-site data leaks and browser CSRF attacks.
 *
 * @param {http.IncomingHttpHeaders} headers
 * @param {number} boundPort
 * @param {boolean} [isMutation]
 * @param {boolean} [lanEnabled]
 * @param {boolean} [requireJsonContentType]
 * @param {string} [lanAllowlist]
 * @returns {boolean}
 */
export function isAllowedMutationOrigin(
  headers,
  boundPort,
  isMutation = true,
  lanEnabled = false,
  requireJsonContentType = true,
  lanAllowlist = ''
) {
  const fetchSite = headers['sec-fetch-site'];
  if (typeof fetchSite === 'string') {
    const normalizedFetchSite = fetchSite.trim().toLowerCase();
    if (normalizedFetchSite !== 'same-origin' && normalizedFetchSite !== 'none') {
      return false;
    }
  }
  const origin = headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    const normalized = origin.trim().toLowerCase();
    const isLoopbackOrigin =
      normalized === `http://127.0.0.1:${boundPort}` ||
      normalized === `http://localhost:${boundPort}` ||
      normalized === `http://[::1]:${boundPort}`;
    const hostHeader = typeof headers.host === 'string' ? headers.host.trim().toLowerCase() : '';
    const isSameLanOrigin =
      lanEnabled &&
      isAllowedDashboardHost(hostHeader, boundPort, true, lanAllowlist) &&
      normalized === `http://${hostHeader}`;
    if (!isLoopbackOrigin && !isSameLanOrigin) {
      return false;
    }
  }
  if (isMutation && requireJsonContentType) {
    const ct = String(headers['content-type'] ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return false;
    }
  }
  return true;
}

/**
 * Reads a bounded JSON body from a dashboard request.
 *
 * @param {http.IncomingMessage} req
 * @param {{ maxBytes?: number }} [opts]
 * @returns {Promise<Record<string, unknown>>}
 */
async function readJsonBody(req, opts = {}) {
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : DEFAULT_MAX_JSON_BODY_BYTES;
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    req.destroy(new Error('Request body read timed out'));
  }, 10_000);
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error('Request body too large');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 413;
        throw err;
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error('Request body read timed out');
      /** @type {Error & { statusCode?: number }} */ (timeoutErr).statusCode = 408;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON body');
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
    throw err;
  }
  if (Array.isArray(parsed) || !parsed || typeof parsed !== 'object') {
    const err = new Error('Invalid JSON body: expected a JSON object');
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
    throw err;
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Sends a JSON response with hardened loopback-only headers.
 *
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} data
 */
/**
 * Renders a styled HTML error page when a disabled service dashboard route is visited in a browser.
 *
 * @param {string} serviceName
 * @returns {string}
 */
function renderDisabledServiceHtml(serviceName) {
  const safeName = escapeHtml(serviceName);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — Not Enabled | Local MCP</title>
  <link rel="stylesheet" href="/assets/common.css" />
</head>
<body>
  <main class="container">
    <section class="card">
      <h1>${safeName} is not enabled</h1>
      <p class="muted">This service is currently disabled in your Local MCP configuration. Enable it from the Shared Dashboard or restart with the service enabled.</p>
      <p><a class="btn primary" href="/">Back to Shared Dashboard</a></p>
    </section>
  </main>
</body>
</html>`;
}

/**
 * Sends a compressed dashboard HTML response with CSP, security headers, and optional weak ETag.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {string} html
 * @param {{ etag?: boolean, csp?: string }} [opts]
 */
async function sendDashboardHtml(req, res, statusCode, html, opts = {}) {
  await sendCompressedHtml(req, res, statusCode, html, {
    csp: opts.csp ?? DASHBOARD_HTML_CSP,
    etag: opts.etag ?? statusCode === 200,
  });
}

/**
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} data
 */
function sendJson(res, statusCode, data) {
  sendHttpJson(res, statusCode, data);
}

/**
 * Loopback-only local control & live audit dashboard server (NEVER exposed via Tailscale Funnel).
 */
const MAX_STREAM_BACKPRESSURE_BYTES = 1024 * 1024;

/**
 * Formats an error message with inline credentials and bearer tokens redacted.
 *
 * @param {unknown} err
 * @returns {string}
 */
function formatSafeErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err);
  return redactInlineCredentials(redactToken(raw));
}

/**
 * Maps `PtyManager` session lookup/lifecycle errors to HTTP `404`/`400` status codes.
 * Returns `null` for unexpected internal errors.
 *
 * @param {unknown} err
 * @returns {400 | 404 | null}
 */
function getTerminalSessionErrorStatus(err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(unknown terminal session|not found)\b/i.test(msg)) return 404;
  if (/\b(closed|exited|not alive|invalid|required)\b/i.test(msg)) return 400;
  return null;
}

const SENSITIVE_LAN_KEY_RE =
  /^(?:secret|activeSecret|token|accessToken|refreshToken|authToken|sessionToken|authCode|statusSecret|csrfToken|codeChallenge|apiKey|api_key|password|passwd|passphrase|privateKey|clientSecret|webhookSecret|cloudflareToken|playwrightExtensionToken|extensionToken|cookie|cookies|authorization|secretKey|dsn|connectionString|masterToken|botToken|bearerToken|oauthToken|sshKey|pem|keyPassphrase)$/i;

/**
 * Scrubs tokenized MCP/OpenAPI paths, query-string tokens, and path-embedded webhook secrets from a string.
 *
 * @param {string} val
 * @param {boolean} forceFullRedact
 * @returns {string}
 */
function scrubLanString(val, forceFullRedact) {
  let out = val
    .replace(/([?&](?:token|api_?key|key|secret|access_token)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/(?:t|mcp|sse|messages|openapi\.json)\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/api\/webhooks\/\d+\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/services\/[A-Z0-9]+\/[A-Z0-9]+\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/bot)[^/?#\s]+(\/|$|[?#])/gi, '$1[REDACTED]$2')
    .replace(/((?:^|\/\/)[^/\s]*ntfy\.sh\/)[^/?#\s]+/gi, '$1[REDACTED]');
  if (forceFullRedact || out !== val) {
    out = redactInlineCredentials(redactToken(out));
  }
  return out;
}

/**
 * Redacts raw bearer tokens, webhook secrets, and sensitive grants from status payloads served to
 * non-loopback LAN dashboard clients without relying on `structuredClone()`.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactLanStatusPayload(value) {
  if (!value || typeof value !== 'object') {
    return typeof value === 'string' ? scrubLanString(value, false) : value;
  }
  /** @type {WeakMap<object, unknown>} */
  const seen = new WeakMap();

  /**
   * @param {unknown} node
   * @returns {unknown}
   */
  const cloneAndScrub = (node) => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') return scrubLanString(node, false);
    if (typeof node !== 'object') return node;
    if (node instanceof Date) return new Date(node.getTime());
    if (node instanceof RegExp) return new RegExp(node.source, node.flags);
    if (Buffer.isBuffer(node) || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) return node;
    if (seen.has(node)) return seen.get(node);

    if (Array.isArray(node)) {
      /** @type {unknown[]} */
      const arr = [];
      seen.set(node, arr);
      for (const item of node) {
        arr.push(cloneAndScrub(item));
      }
      return arr;
    }

    if (node instanceof Map) {
      const copy = new Map();
      seen.set(node, copy);
      for (const [k, v] of node.entries()) {
        if (typeof k === 'string' && SENSITIVE_LAN_KEY_RE.test(k)) {
          copy.set(k, typeof v === 'string' && v.length > 0 ? '[REDACTED]' : null);
        } else {
          copy.set(k, cloneAndScrub(v));
        }
      }
      return copy;
    }

    if (node instanceof Set) {
      const copy = new Set();
      seen.set(node, copy);
      for (const item of node.values()) {
        copy.add(cloneAndScrub(item));
      }
      return copy;
    }

    /** @type {Record<string, unknown>} */
    const out = {};
    seen.set(node, out);
    for (const [key, val] of Object.entries(node)) {
      if (key === 'approvalGrants' || key === 'pendingApprovals') {
        out[key] = [];
        continue;
      }
      if (key === 'argsPayload') {
        out[key] = val !== null && val !== undefined && val !== '' ? '[REDACTED]' : val;
        continue;
      }
      if (SENSITIVE_LAN_KEY_RE.test(key)) {
        if (typeof val === 'string' && val.length > 0) {
          out[key] = '[REDACTED]';
        } else if (val && typeof val === 'object') {
          out[key] = '[REDACTED]';
        } else {
          out[key] = val;
        }
        continue;
      }
      if (typeof val === 'string') {
        const lowerKey = key.toLowerCase();
        const isUrlKey = lowerKey.includes('url') || lowerKey.includes('endpoint') || lowerKey.includes('webhook');
        out[key] = scrubLanString(val, isUrlKey);
      } else if (val && typeof val === 'object') {
        out[key] = cloneAndScrub(val);
      } else {
        out[key] = val;
      }
    }
    return out;
  };

  return cloneAndScrub(value);
}

/**
 * Returns true if a GET `/api/*` endpoint exposes secrets, grants, sensitive reads, or live
 * terminal streams and must therefore remain restricted to loopback or explicitly allowlisted LAN.
 *
 * @param {string} pathname
 * @returns {boolean}
 */
function isLoopbackOnlyGetApiPath(pathname) {
  return (
    pathname === '/api/terminal/stream' ||
    pathname === '/api/approvals/grants' ||
    pathname === '/api/settings/export' ||
    pathname === '/api/update/log' ||
    pathname === '/api/folder/snapshots' ||
    pathname.startsWith('/api/folder/snapshots/') ||
    pathname === '/api/audit' ||
    pathname.startsWith('/api/audit/') ||
    pathname.startsWith('/api/screenshots/') ||
    pathname === '/api/desktop/remote/shares' ||
    pathname === '/api/desktop/remote/logs' ||
    pathname === '/api/desktop/remote/devices' ||
    pathname === '/api/browser/profiles' ||
    pathname.startsWith('/api/browser/profiles/') ||
    pathname === '/api/browser/storage-states' ||
    pathname.startsWith('/api/browser/storage-states/') ||
    pathname.startsWith('/api/keyring') ||
    pathname.startsWith('/api/oauth') ||
    pathname.startsWith('/api/connector/secrets') ||
    pathname.startsWith('/api/db/secrets') ||
    pathname.startsWith('/api/ssh/secrets') ||
    pathname.startsWith('/api/agent/secrets') ||
    pathname.startsWith('/api/elevated')
  );
}

/**
 * Returns true if the request carries reverse-proxy or tunnel forwarding headers
 * that disqualify it from direct LAN maintenance authorisation.
 *
 * @param {http.IncomingMessage} req
 * @returns {boolean}
 */
function hasProxyForwardingHeaders(req) {
  const headers = req?.headers || {};
  return Boolean(
    headers['cf-connecting-ip'] ||
    headers['true-client-ip'] ||
    headers['tailscale-user-login'] ||
    headers['forwarded'] ||
    headers['x-forwarded-host'] ||
    headers['x-forwarded-proto'] ||
    headers['x-forwarded-for'] ||
    headers['x-real-ip']
  );
}

/**
 * Non-destructive UI preference keys editable from non-allowlisted LAN clients.
 */
const UI_ONLY_SETTING_KEYS = new Set([
  'dashboardCollapsedSections',
  'dashboardSetupDismissed',
  'dashboardSetupDismissedPages',
  'dashboardSetupSteps',
  'dismissedUpdateVersion',
]);

/**
 * Returns true when a `POST /api/settings` body only touches non-destructive UI preference keys
 * (collapsed sections, setup guide dismissal/progress, update banner dismissal).
 *
 * @param {unknown} body
 * @returns {boolean}
 */
function isUiOnlySettingsPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length > 0 && keys.every((k) => UI_ONLY_SETTING_KEYS.has(k));
}

/**
 * Returns true for non-destructive POST `/api/*` maintenance and UI routes
 * permitted for unallowlisted private-subnet LAN clients when `dashboardLanEnabled` is ON.
 * Destructive/install/launch operations require loopback or explicit LAN allowlist.
 *
 * @param {string} pathname
 * @returns {boolean}
 */
function isLanMaintenancePostPath(pathname) {
  return (
    pathname === '/api/self-repair' ||
    /^\/api\/services\/[a-z0-9-]+\/self-repair$/.test(pathname) ||
    pathname === '/api/diagnostics/dismiss' ||
    pathname === '/api/update/dismiss' ||
    pathname === '/api/update/check' ||
    pathname === '/api/agent/probe' ||
    pathname === '/api/download/self-check'
  );
}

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
    /** @type {Map<string, { beforeLen: number, afterLen: number, hash: string, addedLines: number, removedLines: number, diff: string }>} */
    this._snapshotDiffCache = new Map();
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
   * Broadcasts an SSE event to all connected local dashboard tabs.
   *
   * @param {string} eventName
   * @param {unknown} payload
   */
  _broadcast(eventName, payload) {
    if (this._sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    /** @type {string | null} */
    let lanFrame = null;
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
            lanFrame = `event: ${eventName}\ndata: ${JSON.stringify(redactLanStatusPayload(payload))}\n\n`;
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
  }

  /**
   * Pushes a fresh full status snapshot to connected dashboard tabs.
   *
   * @param {Record<string, unknown>} snapshot
   */
  broadcastState(snapshot) {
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
   * Returns the bound TCP port.
   *
   * @returns {number}
   */
  /**
   * Returns true when `req` is authorised to execute maintenance operations
   * (self-repair, sidecar install/update, dependency install, app update):
   * always allowed on direct same-machine loopback, and allowed from direct
   * allowlisted LAN clients whenever `this.lanEnabled` is true (never via
   * reverse-proxy/tunnel forwarding headers).
   *
   */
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

  getPort() {
    const addr = this._server?.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return this.listenPort;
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
      if (method === 'GET' && pathname === '/assets/common.css') {
        await serveCachedStaticAsset(
          req,
          res,
          COMMON_CSS_PATH,
          'text/css; charset=utf-8',
          'common.css not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/xterm.css') {
        await serveCachedStaticAsset(
          req,
          res,
          XTERM_CSS_PATH,
          'text/css; charset=utf-8',
          'xterm.css not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/xterm.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          XTERM_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'xterm.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/idiomorph.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          IDIOMORPH_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'idiomorph.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/ufuzzy.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          UFUZZY_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'ufuzzy.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/editor.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          EDITOR_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'editor.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/dag.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          DAG_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'dag.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/uplot.css') {
        await serveCachedStaticAsset(
          req,
          res,
          UPLOT_CSS_PATH,
          'text/css; charset=utf-8',
          'uplot.css not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/uplot.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          UPLOT_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'uplot.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/dashboard-shell.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          DASHBOARD_SHELL_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'dashboard-shell.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/shared-dashboard.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          SHARED_DASHBOARD_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'shared-dashboard.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/browser-dashboard.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          BROWSER_DASHBOARD_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'browser-dashboard.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/assets/service-dashboard.bundle.js') {
        await serveCachedStaticAsset(
          req,
          res,
          SERVICE_DASHBOARD_BUNDLE_PATH,
          'application/javascript; charset=utf-8',
          'service-dashboard.bundle.js not found. Run npm run build.'
        );
        return;
      }

      if (method === 'GET' && pathname === '/metrics') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error:
              'Prometheus /metrics endpoint is restricted to same-machine loopback or allowlisted LAN IP requests.',
          });
          return;
        }
        const status = this._controller.getMetricsSnapshot
          ? await this._controller.getMetricsSnapshot()
          : await this._controller.getStatusSnapshot();
        const body = formatPrometheusMetrics(status);
        res.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'content-length': String(Buffer.byteLength(body)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
        });
        res.end(body);
        return;
      }

      const sameMachine = this._isTrustedLocalRequest(req);
      /** @param {Record<string, unknown>} payload */
      const maybeRedactSsrState = (payload) =>
        sameMachine ? payload : /** @type {Record<string, unknown>} */ (redactLanStatusPayload(payload));

      if (method === 'GET' && pathname === '/') {
        const html = this._controller.getSharedDashboardState
          ? renderSharedDashboardView(
              /** @type {Parameters<typeof renderSharedDashboardView>[0]} */ ({
                ...maybeRedactSsrState(await this._controller.getSharedDashboardState()),
                isSameMachine: sameMachine,
                isLoopback: isSameMachineRequest(req),
                canRunMaintenance: this._isMaintenanceAuthorized(req),
                isWindows: process.platform === 'win32',
              })
            )
          : renderDashboardHtml(this._buildNavItems());
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/browser') {
        const snap = maybeRedactSsrState(await this._controller.getStatusSnapshot());
        const proxyInfo = /** @type {{ paused?: boolean } | undefined} */ (snap?.proxy);
        const snapSettings = /** @type {Record<string, unknown> | undefined} */ (snap?.settings);
        const services = Array.isArray(snap?.services)
          ? /** @type {Array<{ id?: string, state?: string, enabled?: boolean, lastError?: unknown }>} */ (
              snap.services
            )
          : [];
        const browserSvc = services.find((svc) => svc?.id === 'browser');
        const serviceEnabled = browserSvc ? browserSvc.enabled !== false : true;
        const serviceStatus =
          typeof browserSvc?.state === 'string' && browserSvc.state
            ? browserSvc.state.toUpperCase()
            : serviceEnabled
              ? 'RUNNING'
              : 'DISABLED';
        const hasIssue = Boolean(
          serviceEnabled && (Boolean(browserSvc?.lastError) || (browserSvc && browserSvc.state !== 'running'))
        );
        const html = renderBrowserDashboardView(
          this._buildNavItems(),
          /** @type {Record<string, unknown>} */ (
            /** @type {unknown} */ ({
              paused: Boolean(proxyInfo?.paused),
              settings: snapSettings,
              serviceStatus,
              serviceEnabled,
              hasIssue,
              globalReadOnly: Boolean(snapSettings?.readOnlyMode),
              isSameMachine: sameMachine,
              isLoopback: isSameMachineRequest(req),
              canRunMaintenance: this._isMaintenanceAuthorized(req),
            })
          )
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/folder') {
        if (!this._controller.getFolderDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Folder service'));
          return;
        }
        const html = renderFolderDashboardView(
          /** @type {Parameters<typeof renderFolderDashboardView>[0]} */ (
            /** @type {unknown} */ ({
              ...maybeRedactSsrState(await this._controller.getFolderDashboardState()),
              isSameMachine: sameMachine,
              isLoopback: isSameMachineRequest(req),
              canRunMaintenance: this._isMaintenanceAuthorized(req),
            })
          )
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/terminal') {
        if (!this._controller.getTerminalDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Terminal service'));
          return;
        }
        const html = renderTerminalDashboardView(
          /** @type {Parameters<typeof renderTerminalDashboardView>[0]} */ (
            /** @type {unknown} */ ({
              ...maybeRedactSsrState(await this._controller.getTerminalDashboardState()),
              isSameMachine: sameMachine,
              isLoopback: isSameMachineRequest(req),
              canRunMaintenance: this._isMaintenanceAuthorized(req),
              isWindows: process.platform === 'win32',
            })
          )
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/desktop') {
        if (!this._controller.getDesktopDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Desktop service'));
          return;
        }
        const html = renderDesktopDashboardView(
          /** @type {Parameters<typeof renderDesktopDashboardView>[0]} */ (
            /** @type {unknown} */ ({
              ...maybeRedactSsrState(await this._controller.getDesktopDashboardState()),
              isSameMachine: sameMachine,
              isLoopback: isSameMachineRequest(req),
              canRunMaintenance: this._isMaintenanceAuthorized(req),
              isWindows: process.platform === 'win32',
            })
          )
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/download') {
        if (!this._controller.getDownloadDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Download service'));
          return;
        }
        const html = renderDownloadDashboardView(
          /** @type {Parameters<typeof renderDownloadDashboardView>[0]} */ (
            /** @type {unknown} */ ({
              ...maybeRedactSsrState(await this._controller.getDownloadDashboardState()),
              isSameMachine: sameMachine,
              isLoopback: isSameMachineRequest(req),
              canRunMaintenance: this._isMaintenanceAuthorized(req),
            })
          )
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/connector') {
        if (!this._controller.getConnectorDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Connector service'));
          return;
        }
        const connectorState = maybeRedactSsrState(await this._controller.getConnectorDashboardState());
        const html = renderConnectorDashboardView(
          /** @type {Parameters<typeof renderConnectorDashboardView>[0]} */ ({
            dashboardBaseUrl: `http://127.0.0.1:${this.getPort()}`,
            ...connectorState,
            isSameMachine: sameMachine,
            isLoopback: isSameMachineRequest(req),
            canRunMaintenance: this._isMaintenanceAuthorized(req),
          })
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/ssh') {
        if (!this._controller.getSshDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local SSH service'));
          return;
        }
        const html = renderSshDashboardHtml(
          /** @type {Parameters<typeof renderSshDashboardHtml>[0]} */ ({
            ...maybeRedactSsrState(await this._controller.getSshDashboardState()),
            isSameMachine: sameMachine,
            isLoopback: isSameMachineRequest(req),
            canRunMaintenance: this._isMaintenanceAuthorized(req),
          })
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/db') {
        if (!this._controller.getDbDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local DB service'));
          return;
        }
        const html = renderDbDashboardView(
          /** @type {Parameters<typeof renderDbDashboardView>[0]} */ (
            /** @type {unknown} */ ({
              ...maybeRedactSsrState(await this._controller.getDbDashboardState()),
              isSameMachine: sameMachine,
              isLoopback: isSameMachineRequest(req),
              canRunMaintenance: this._isMaintenanceAuthorized(req),
            })
          )
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/automation') {
        if (!this._controller.getAutomationDashboardState) {
          await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Automation service'));
          return;
        }
        const html = renderAutomationDashboardView(
          /** @type {Parameters<typeof renderAutomationDashboardView>[0]} */ ({
            ...maybeRedactSsrState(await this._controller.getAutomationDashboardState()),
            isSameMachine: sameMachine,
            isLoopback: isSameMachineRequest(req),
            canRunMaintenance: this._isMaintenanceAuthorized(req),
          })
        );
        await sendDashboardHtml(req, res, 200, html);
        return;
      }

      if (method === 'GET' && pathname === '/connector/oauth/start') {
        if (!isSameMachineRequest(req)) {
          sendJson(res, 403, { error: 'OAuth sign-in is only allowed from this computer (loopback).' });
          return;
        }
        if (!this._controller.connectorOauthStart) {
          sendJson(res, 501, { error: 'Local Connector OAuth is not available.' });
          return;
        }
        const connId = parsedUrl.searchParams.get('id') || '';
        const redirectUri = `http://127.0.0.1:${this.getPort()}/connector/oauth/callback`;
        try {
          const { authorizeUrl } = await this._controller.connectorOauthStart(connId, redirectUri);
          if (typeof authorizeUrl !== 'string' || /[\r\n]/.test(authorizeUrl)) {
            throw new Error('Invalid OAuth authorizeUrl.');
          }
          const parsedAuthUrl = new URL(authorizeUrl);
          if (parsedAuthUrl.protocol !== 'https:' && parsedAuthUrl.protocol !== 'http:') {
            throw new Error('Unsupported OAuth authorizeUrl protocol.');
          }
          res.writeHead(302, {
            location: parsedAuthUrl.toString(),
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
          });
          res.end();
        } catch (err) {
          const msg = formatSafeErrorMessage(err);
          const html = `<!doctype html><meta charset="utf-8"><title>OAuth Error</title><p>${escapeHtml(msg)}</p><p><a href="/connector">Back to Local Connector</a></p>`;
          await sendDashboardHtml(req, res, 400, html);
        }
        return;
      }

      if (method === 'GET' && pathname === '/connector/oauth/callback') {
        if (!isSameMachineRequest(req)) {
          sendJson(res, 403, { error: 'OAuth callback is only allowed from this computer (loopback).' });
          return;
        }
        if (!this._controller.connectorOauthCallback) {
          sendJson(res, 501, { error: 'Local Connector OAuth is not available.' });
          return;
        }
        const stateParam = parsedUrl.searchParams.get('state') || undefined;
        const codeParam = parsedUrl.searchParams.get('code') || undefined;
        const errorParam = parsedUrl.searchParams.get('error') || undefined;
        const errorDescParam = parsedUrl.searchParams.get('error_description') || undefined;
        try {
          const result = await this._controller.connectorOauthCallback({
            state: stateParam,
            code: codeParam,
            error: errorParam,
            errorDescription: errorDescParam,
          });
          this.broadcastState(await this._controller.getStatusSnapshot());
          res.writeHead(302, {
            location: `/connector?oauth=ok&id=${encodeURIComponent(result.connectionId)}`,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
          });
          res.end();
        } catch (err) {
          const msg = formatSafeErrorMessage(err);
          const html = `<!doctype html><meta charset="utf-8"><title>OAuth Sign-In Failed</title><p>OAuth sign-in failed: ${escapeHtml(msg)}</p><p><a href="/connector">Back to Local Connector</a></p>`;
          await sendDashboardHtml(req, res, 400, html);
        }
        return;
      }

      if (method === 'GET' && pathname === '/hub') {
        const services = this._registry ? this._registry.list().map((s) => s.getStatus()) : [];
        const [tools, rawSnapshot, readme, version, updateLog] = await Promise.all([
          this._collectPlaygroundTools(),
          this._controller.getStatusSnapshot(),
          loadReadmeHtml(README_PATH, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }),
          getPackageVersion(),
          sameMachine && this._controller.getUpdateLogTail
            ? this._controller.getUpdateLogTail(150).catch(() => null)
            : Promise.resolve(null),
        ]);
        const snapshot = maybeRedactSsrState(rawSnapshot);
        const rawUpdateStatus = /** @type {Record<string, unknown> | null} */ (
          (this._controller.getUpdateStatus ? await this._controller.getUpdateStatus() : snapshot.update) ?? null
        );
        const updateStatus = rawUpdateStatus ? this._redactForRequest(req, rawUpdateStatus) : null;
        const releaseObj = /** @type {{ releaseNotes?: string } | null | undefined} */ (updateStatus?.release);
        const releaseNotesHtml =
          typeof releaseObj?.releaseNotes === 'string' && releaseObj.releaseNotes.trim()
            ? renderMarkdownToHtml(releaseObj.releaseNotes, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }).html
            : '';
        const proxyObj = /** @type {{ paused?: boolean, port?: number } | undefined} */ (snapshot.proxy);
        const activeTab = normalizeHubTab(parsedUrl.searchParams.get('tab'));
        const maintenanceStatus = this._controller.getMaintenanceStatus
          ? await this._controller.getMaintenanceStatus().catch(() => null)
          : null;
        const html = renderDeveloperHubView({
          services,
          tools,
          activeTab,
          readme,
          runtime: {
            version,
            nodeVersion: process.version,
            osPlatform: os.platform(),
            osArch: os.arch(),
            osRelease: os.release(),
            dashboardPort: this.getPort(),
            gatewayPort: typeof proxyObj?.port === 'number' ? proxyObj.port : null,
            enabledServices: services.filter((s) => s.enabled !== false).map((s) => s.id),
            totalServices: services.length,
            portableMode: Boolean(snapshot.portableMode),
          },
          proxy: proxyObj,
          update: updateStatus,
          releaseNotesHtml,
          updateLog,
          maintenance: maintenanceStatus,
          isSameMachine: sameMachine,
          canRunMaintenance: this._isMaintenanceAuthorized(req),
        });
        await sendDashboardHtml(req, res, 200, html, { csp: HUB_HTML_CSP });
        return;
      }

      if (method === 'GET' && (pathname === '/playground' || pathname === '/api-docs' || pathname === '/docs')) {
        const targetTab = pathname === '/playground' ? 'playground' : pathname === '/api-docs' ? 'api' : 'docs';
        res.writeHead(302, {
          location: `/hub?tab=${targetTab}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
        });
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/api/docs') {
        const payload = {
          version: API_DOCS_VERSION,
          categories: API_DOC_CATEGORIES,
          endpoints: API_ENDPOINTS,
        };
        if (parsedUrl.searchParams.get('download') === '1') {
          const body = `${JSON.stringify(payload, null, 2)}\n`;
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-disposition': 'attachment; filename="local-mcp-api-docs.json"',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'x-frame-options': 'DENY',
          });
          res.end(body);
          return;
        }
        await sendCompressedJson(req, res, 200, payload, { etag: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/playground/tools') {
        const tools = await this._collectPlaygroundTools();
        sendJson(res, 200, { tools });
        return;
      }

      if (method === 'POST' && pathname === '/api/playground/invoke') {
        req.setTimeout?.(0);
        const snap = await this._controller.getStatusSnapshot();
        const proxyInfo = /** @type {{ paused?: boolean } | undefined} */ (snap?.proxy);
        if (proxyInfo?.paused) {
          sendJson(res, 503, { error: 'Server is paused by operator.' });
          return;
        }
        const body = await readJsonBody(req);
        const serviceId = typeof body.service === 'string' ? body.service.trim() : '';
        const toolName = typeof body.tool === 'string' ? body.tool.trim() : '';
        const toolArgs =
          body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
            ? /** @type {Record<string, unknown>} */ (body.arguments)
            : {};
        if (!serviceId || !toolName) {
          sendJson(res, 400, { error: 'service and tool are required.' });
          return;
        }
        const svc = this._registry?.get(serviceId) ?? null;
        if (!svc) {
          sendJson(res, 404, { error: `Service "${serviceId}" not found.` });
          return;
        }
        const svcStatus = svc.getStatus();
        if (!svcStatus.enabled || svcStatus.state === 'stopped' || svcStatus.state === 'paused') {
          sendJson(res, 503, { error: `Service "${serviceId}" is currently ${svcStatus.state || 'disabled'}.` });
          return;
        }
        const maybeBase = /** @type {{ _dispatchRpc?: Function, scopes?: string[] }} */ (/** @type {unknown} */ (svc));
        if (typeof maybeBase._dispatchRpc !== 'function') {
          sendJson(res, 501, { error: `Playground invocation is not supported for "${serviceId}".` });
          return;
        }
        const rpcRes = await maybeBase._dispatchRpc(
          {
            jsonrpc: '2.0',
            id: `pg-${crypto.randomUUID()}`,
            method: 'tools/call',
            params: { name: toolName, arguments: toolArgs },
          },
          { method: 'token', scopes: [...(svc.scopes ?? [])] },
          normalizeIp(req.socket?.remoteAddress || '127.0.0.1'),
          'POST',
          '/playground'
        );
        sendJson(res, 200, rpcRes ?? { error: 'Empty response' });
        return;
      }

      if (method === 'GET' && pathname === '/api/terminal/stream') {
        const streamIp = normalizeIp(req.socket?.remoteAddress || '127.0.0.1');
        if (
          this._terminalStreams.size >= MAX_SSE_CLIENTS ||
          (this._terminalStreamsByIp.get(streamIp) ?? 0) >= MAX_SSE_CLIENTS_PER_IP
        ) {
          sendJson(res, 503, { error: 'Too many terminal streams connected.' });
          return;
        }
        const sid = parsedUrl.searchParams.get('id') || '';
        const termSvc = /** @type {{ pty?: import('../local-terminal/pty-manager.js').PtyManager } | undefined} */ (
          this._registry?.get('terminal')
        );
        if (!termSvc?.pty || !sid) {
          sendJson(res, 404, { error: 'Terminal session not found.' });
          return;
        }
        let replay = '';
        /** @type {() => void} */
        let unsub = () => {};
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          unsub();
          this._terminalStreams.delete(res);
          this._releaseStreamClient(this._terminalStreamsByIp, res);
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.end();
            } catch {
              // Ignore teardown write errors.
            }
          }
        };
        try {
          replay = termSvc.pty.getRawBuffer(sid);
          if (replay && Buffer.byteLength(replay, 'utf8') > MAX_TERMINAL_REPLAY_BYTES) {
            const buf = Buffer.from(replay, 'utf8');
            let start = buf.length - MAX_TERMINAL_REPLAY_BYTES;
            while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
              start += 1;
            }
            replay = buf.subarray(start).toString('utf8');
          }
          req.setTimeout?.(0);
          res.setTimeout(0);
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-content-type-options': 'nosniff',
          });
          this._terminalStreams.add(res);
          this._trackStreamClient(this._terminalStreamsByIp, streamIp, res);
          if (replay) {
            res.write(`event: data\ndata: ${JSON.stringify({ chunk: replay })}\n\n`);
          }
          unsub = termSvc.pty.subscribe(sid, (chunk) => {
            if (cleaned || res.writableEnded || res.destroyed || res.writableLength > MAX_STREAM_BACKPRESSURE_BYTES) {
              cleanup();
              return;
            }
            try {
              res.write(`event: data\ndata: ${JSON.stringify({ chunk })}\n\n`);
            } catch {
              cleanup();
            }
          });
          req.once('close', cleanup);
          res.once('close', cleanup);
          res.once('error', cleanup);
        } catch {
          cleanup();
          if (!res.headersSent) {
            sendJson(res, 404, { error: `Terminal session "${sid}" not found.` });
          }
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/terminal/input') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: terminal input is restricted to same-machine loopback access.' });
          return;
        }
        const body = await readJsonBody(req);
        const sid = typeof body.id === 'string' ? body.id : '';
        const data = typeof body.data === 'string' ? body.data : '';
        const termSvc = /** @type {{ pty?: import('../local-terminal/pty-manager.js').PtyManager } | undefined} */ (
          this._registry?.get('terminal')
        );
        if (!termSvc?.pty || !sid) {
          sendJson(res, 404, { error: 'Terminal session not found.' });
          return;
        }
        try {
          await termSvc.pty.writeSession(sid, data, { waitMs: 0 });
        } catch (err) {
          const status = getTerminalSessionErrorStatus(err);
          if (status !== null) {
            sendJson(res, status, { error: formatSafeErrorMessage(err) });
            return;
          }
          throw err;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/terminal/resize') {
        const body = await readJsonBody(req);
        const sid = typeof body.id === 'string' ? body.id : '';
        const cols = Math.min(500, Math.max(10, Math.floor(Number(body.cols) || 120)));
        const rows = Math.min(200, Math.max(4, Math.floor(Number(body.rows) || 32)));
        const termSvc = /** @type {{ pty?: import('../local-terminal/pty-manager.js').PtyManager } | undefined} */ (
          this._registry?.get('terminal')
        );
        if (!termSvc?.pty || !sid) {
          sendJson(res, 404, { error: 'Terminal session not found.' });
          return;
        }
        try {
          termSvc.pty.resizeSession(sid, cols, rows);
        } catch (err) {
          const status = getTerminalSessionErrorStatus(err);
          if (status !== null) {
            sendJson(res, status, { error: formatSafeErrorMessage(err) });
            return;
          }
          throw err;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const rawStatus = await this._controller.getStatusSnapshot();
        const status = this._isTrustedLocalRequest(req) ? rawStatus : redactLanStatusPayload(rawStatus);
        await sendCompressedJson(req, res, 200, status, { etag: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/agent/status') {
        if (!this._controller.getAgentStatus) {
          sendJson(res, 501, { error: 'Task agent is not enabled.' });
          return;
        }
        const force = parsedUrl.searchParams.get('force') === '1';
        const agent = await this._controller.getAgentStatus(force);
        sendJson(res, 200, { ok: true, agent });
        return;
      }

      if (method === 'POST' && pathname === '/api/agent/probe') {
        if (!this._controller.probeAgent) {
          sendJson(res, 501, { error: 'Task agent is not enabled.' });
          return;
        }
        const status = await this._controller.probeAgent();
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status: this._redactForRequest(req, status) });
        return;
      }

      if (method === 'POST' && pathname === '/api/agent/secrets') {
        if (!this._controller.updateLlmSecrets) {
          sendJson(res, 501, { error: 'LLM secrets management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const status = await this._controller.updateLlmSecrets(body);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/agent/test') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: agent testing requires loopback or an allowlisted LAN IP.' });
          return;
        }
        if (!this._controller.testAgent) {
          sendJson(res, 501, { error: 'Task agent testing is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const rawProvider = typeof body.providerId === 'string' ? body.providerId.trim().toLowerCase() : undefined;
        if (
          rawProvider !== undefined &&
          rawProvider !== '' &&
          !VALID_PROVIDER_SET.has(/** @type {import('./settings-store.js').ToggleableProviderId} */ (rawProvider))
        ) {
          sendJson(res, 400, { error: `Unknown providerId "${rawProvider}".` });
          return;
        }
        const providerId = rawProvider
          ? /** @type {import('./settings-store.js').ToggleableProviderId} */ (rawProvider)
          : undefined;
        const result = await this._controller.testAgent(providerId);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/qr') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: QR code generation for connector URLs is restricted to same-machine loopback access.',
          });
          return;
        }
        const target = parsedUrl.searchParams.get('target') || 'sharedPublicMcp';
        const allowedTargets = new Set(['sharedPublicMcp', 'sharedLocalMcp']);
        if (!allowedTargets.has(target)) {
          sendJson(res, 400, { error: 'Invalid QR target.' });
          return;
        }
        const status = await this._controller.getStatusSnapshot();
        const urls = /** @type {Record<string, string | null> | undefined} */ (status.urls);
        const urlValue = urls?.[target];
        if (!urlValue) {
          sendJson(res, 404, { error: 'Requested connector URL is currently unavailable.' });
          return;
        }
        const svg = renderSVG(urlValue, { ecc: 'M', border: 2 });
        res.writeHead(200, {
          'content-type': 'image/svg+xml; charset=utf-8',
          'content-length': String(Buffer.byteLength(svg)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'",
        });
        res.end(svg);
        return;
      }

      if (method === 'GET' && pathname === '/api/settings/export') {
        const includeSecrets = parsedUrl.searchParams.get('includeSecrets') === '1';
        if (includeSecrets && !this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: exporting settings with secrets is restricted to same-machine loopback access.',
          });
          return;
        }
        const data = this._controller.exportSettings
          ? await this._controller.exportSettings(includeSecrets)
          : /** @type {Record<string, unknown>} */ ((await this._controller.getStatusSnapshot()).settings ?? {});
        const body = `${JSON.stringify(data, null, 2)}\n`;
        const date = new Date().toISOString().slice(0, 10);
        const filename = `local-mcp-settings-${date}.json`;
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}"`,
          'content-length': String(Buffer.byteLength(body)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(body);
        return;
      }

      if (method === 'POST' && pathname === '/api/settings/import') {
        req.setTimeout?.(0);
        const handler = this._controller.applySettings ?? this._controller.updateSettings;
        if (!handler) {
          sendJson(res, 501, { error: 'Settings import is not enabled.' });
          return;
        }
        const body = await readJsonBody(req, { maxBytes: LARGE_MAX_JSON_BODY_BYTES });
        const status = await handler(body);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/export') {
        req.setTimeout?.(0);
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: encrypted backup export is restricted to same-machine loopback access.',
          });
          return;
        }
        const body = await readJsonBody(req);
        const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
        const includeSecrets = body.includeSecrets !== false;
        const snapshot = await this._controller.getStatusSnapshot();
        const settings = this._controller.exportSettings
          ? await this._controller.exportSettings(includeSecrets)
          : /** @type {Record<string, unknown>} */ (snapshot.settings ?? {});
        const appVersion = String(snapshot.version || '0.0.0');
        const knownHostKeys = /** @type {Record<string, any>} */ (settings)?.services?.ssh?.knownHostKeys;
        const envelope = await encryptBackupBundle(
          {
            exportedAt: new Date().toISOString(),
            appVersion,
            settings,
            ...(knownHostKeys && typeof knownHostKeys === 'object' ? { knownHostKeys } : {}),
          },
          passphrase
        );
        const payload = `${JSON.stringify(envelope, null, 2)}
`;
        const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const filename = `local-mcp-backup-${date}.enc.json`;
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}"`,
          'content-length': String(Buffer.byteLength(payload)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/inspect') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: encrypted backup inspection is restricted to same-machine loopback access.',
          });
          return;
        }
        const body = await readJsonBody(req, { maxBytes: LARGE_MAX_JSON_BODY_BYTES });
        const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
        const decrypted = await decryptBackupBundle(body.backup, passphrase);
        const manifest = buildBackupInspectManifest(decrypted, { includeValues: body.includeValues === true });
        sendJson(res, 200, { ok: true, manifest });
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/restore') {
        req.setTimeout?.(0);
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: encrypted backup restore is restricted to same-machine loopback access.',
          });
          return;
        }
        const handler = this._controller.applySettings ?? this._controller.updateSettings;
        if (!handler) {
          sendJson(res, 501, { error: 'Settings restore is not enabled.' });
          return;
        }
        const body = await readJsonBody(req, { maxBytes: LARGE_MAX_JSON_BODY_BYTES });
        const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
        const mode = body.mode === 'replace' ? 'replace' : 'merge';
        const decrypted = await decryptBackupBundle(body.backup, passphrase);
        const currentSettings = /** @type {Record<string, any>} */ (
          this._controller.exportSettings
            ? await this._controller.exportSettings(true)
            : ((await this._controller.getStatusSnapshot()).settings ?? {})
        );
        const nextSettings = prepareBackupRestoreSettings(
          currentSettings,
          /** @type {Record<string, any>} */ (decrypted.settings),
          mode,
          /** @type {Record<string, unknown> | undefined} */ (decrypted.knownHostKeys)
        );
        const status = await handler(nextSettings);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, mode, status });
        return;
      }

      if (method === 'GET' && pathname === '/api/audit') {
        const sp = parsedUrl.searchParams;
        const rawLimit = sp.has('limit') ? Number(sp.get('limit')) : undefined;
        const rawOffset = sp.has('offset') ? Number(sp.get('offset')) : undefined;
        const result = this._auditLog.query({
          service: sp.get('service') || undefined,
          tool: sp.get('tool') || undefined,
          outcome: sp.get('outcome') || undefined,
          status: sp.get('status') || undefined,
          q: sp.get('q') || undefined,
          from: sp.get('from') || undefined,
          to: sp.get('to') || undefined,
          limit: rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : undefined,
          offset: rawOffset !== undefined && Number.isFinite(rawOffset) ? rawOffset : undefined,
        });
        await sendCompressedJson(req, res, 200, result, { etag: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/telemetry/history') {
        const sp = parsedUrl.searchParams;
        const hours = sp.has('hours') ? Number(sp.get('hours')) : 24;
        const service = sp.get('service') || undefined;
        const rows = this._auditLog.queryTelemetryHistory(Number.isFinite(hours) ? hours : 24, service);
        await sendCompressedJson(req, res, 200, { hours: Number.isFinite(hours) ? hours : 24, rows }, { etag: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/telemetry/tools') {
        const sp = parsedUrl.searchParams;
        const hours = sp.has('hours') ? Number(sp.get('hours')) : 24;
        const service = sp.get('service') || undefined;
        const rawLimit = sp.has('limit') ? Number(sp.get('limit')) : 15;
        const hoursVal = Number.isFinite(hours) ? hours : 24;
        const result = this._auditLog.queryToolTelemetry({
          hours: hoursVal,
          service,
          limit: Number.isFinite(rawLimit) ? rawLimit : 15,
        });
        const sinceIso = new Date(Date.now() - Math.max(1, hoursVal) * 3600_000).toISOString();
        const latencyPercentiles = this._auditLog.getLatencyPercentiles({ service, sinceIso });
        await sendCompressedJson(req, res, 200, { ...result, latencyPercentiles }, { etag: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/clients/connect') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'One-click client config patching is restricted to loopback requests only.' });
          return;
        }
        const body = await readJsonBody(req);
        const client = typeof body.client === 'string' ? body.client.trim().toLowerCase() : '';
        const service =
          typeof body.service === 'string' && body.service.trim() ? body.service.trim().toLowerCase() : 'shared';
        const dryRun = body.dryRun !== false;
        const reveal = body.reveal === true;
        if (!client) {
          sendJson(res, 400, {
            error: 'Field "client" is required (e.g. claude-desktop, cursor, vscode, windsurf, antigravity).',
          });
          return;
        }
        const statusSnap = await this._controller.getStatusSnapshot();
        const proxyObj = /** @type {{ port?: number } | undefined} */ (statusSnap.proxy);
        const gatewayObj = /** @type {{ port?: number, token?: string } | undefined} */ (statusSnap.gateway);
        const tunnelObj = /** @type {{ publicBaseUrl?: string | null, publicUrl?: string | null } | undefined} */ (
          statusSnap.tunnel
        );
        const gatewayPort =
          typeof proxyObj?.port === 'number'
            ? proxyObj.port
            : typeof gatewayObj?.port === 'number'
              ? gatewayObj.port
              : 8932;
        const publicBaseUrl = tunnelObj?.publicBaseUrl ?? tunnelObj?.publicUrl ?? null;
        const activeToken = this._isTrustedLocalRequest(req)
          ? typeof this._controller.getActiveGatewayToken === 'function'
            ? this._controller.getActiveGatewayToken()
            : typeof gatewayObj?.token === 'string'
              ? gatewayObj.token
              : undefined
          : undefined;
        try {
          const generated = buildClientConfigPayload({
            client,
            service,
            gatewayPort,
            token: activeToken || undefined,
            reveal: reveal && this._isTrustedLocalRequest(req),
            publicBaseUrl,
          });
          const targetPath = getDefaultClientConfigPath(client, client === 'cursor' ? { global: true } : undefined);
          if (dryRun || !targetPath) {
            sendJson(res, 200, {
              ok: true,
              dryRun: true,
              client,
              service,
              targetPath,
              serverName: generated.serverName,
              snippet: JSON.stringify(generated.payload, null, 2),
            });
            return;
          }
          const written = await writeClientConfigFile({
            targetPath,
            client,
            serverName: generated.serverName,
            rootKey: generated.rootKey,
            payload: generated.payload,
            reveal,
          });
          sendJson(res, 200, {
            ok: true,
            dryRun: false,
            client,
            service,
            targetPath: written.targetPath,
            backupPath: written.backupPath,
            serverName: generated.serverName,
          });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/audit/export') {
        const format = parsedUrl.searchParams.get('format') === 'csv' ? 'csv' : 'jsonl';
        /** @type {import('./audit-store.js').AuditQueryFilter} */
        const exportFilter = {};
        const from = parsedUrl.searchParams.get('from') || parsedUrl.searchParams.get('since');
        const to = parsedUrl.searchParams.get('to') || parsedUrl.searchParams.get('until');
        const service = parsedUrl.searchParams.get('service');
        const outcome = parsedUrl.searchParams.get('outcome');
        const tool = parsedUrl.searchParams.get('tool');
        const q = parsedUrl.searchParams.get('q');
        if (from) exportFilter.from = from;
        if (to) exportFilter.to = to;
        if (service) exportFilter.service = service;
        if (outcome) exportFilter.outcome = outcome;
        if (tool) exportFilter.tool = tool;
        if (q) exportFilter.q = q;
        const body = this._auditLog.exportEntries(format, exportFilter);
        const filename = `local-mcp-audit.${format}`;
        res.writeHead(200, {
          'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}"`,
          'content-length': String(Buffer.byteLength(body)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(body);
        return;
      }

      const screenshotMatch = method === 'GET' ? /^\/api\/screenshots\/([A-Za-z0-9_-]+)$/.exec(pathname) : null;
      if (screenshotMatch) {
        const stored = this._screenshotGallery?.get(screenshotMatch[1]) ?? null;
        if (!stored) {
          sendJson(res, 404, { error: 'Screenshot not found.' });
          return;
        }
        const mimeType = String(stored.mimeType || '').toLowerCase();
        if (!ALLOWED_SCREENSHOT_MIMES.has(mimeType)) {
          sendJson(res, 415, { error: 'Unsupported screenshot media type.' });
          return;
        }
        res.writeHead(200, {
          'content-type': mimeType,
          'content-length': String(stored.buffer.length),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        });
        res.end(stored.buffer);
        return;
      }

      if (method === 'POST' && pathname === '/api/screenshots/clear') {
        if (!this._controller.clearScreenshots) {
          sendJson(res, 501, { error: 'Screenshot gallery is not enabled.' });
          return;
        }
        const body = /** @type {Record<string, unknown>} */ (await readJsonBody(req).catch(() => ({})));
        const serviceId =
          typeof body.serviceId === 'string' && (body.serviceId === 'browser' || body.serviceId === 'desktop')
            ? body.serviceId
            : undefined;
        const status = await this._controller.clearScreenshots(serviceId);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        const sseIp = normalizeIp(req.socket?.remoteAddress || '127.0.0.1');
        if (
          this._sseClients.size >= MAX_SSE_CLIENTS ||
          (this._sseClientsByIp.get(sseIp) ?? 0) >= MAX_SSE_CLIENTS_PER_IP
        ) {
          sendJson(res, 503, { error: 'Too many SSE clients connected.' });
          return;
        }
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          this._sseClients.delete(res);
          this._lanSseClients.delete(res);
          this._releaseStreamClient(this._sseClientsByIp, res);
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.end();
            } catch {
              // Ignore teardown write errors.
            }
          }
        };
        req.once('close', cleanup);
        res.once('close', cleanup);
        res.once('error', cleanup);
        req.setTimeout?.(0);
        res.setTimeout(0);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-content-type-options': 'nosniff',
        });
        res.flushHeaders();
        res.write(': connected\n\n');
        if (!req.destroyed && !res.writableEnded && !res.destroyed) {
          if (!this._isTrustedLocalRequest(req)) {
            this._lanSseClients.add(res);
          }
          this._sseClients.add(res);
          this._trackStreamClient(this._sseClientsByIp, sseIp, res);
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/pause') {
        const body = await readJsonBody(req);
        const paused = typeof body.paused === 'boolean' ? body.paused : undefined;
        const status = await this._controller.setPaused(paused);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/funnel') {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
          return;
        }
        const status = await this._controller.setFunnelEnabled(body.enabled);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/startup') {
        if (!this._controller.setStartupEnabled) {
          sendJson(res, 501, { error: 'Windows startup configuration is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
          return;
        }
        const status = await this._controller.setStartupEnabled(body.enabled);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/settings') {
        if (!this._controller.updateSettings) {
          sendJson(res, 501, { error: 'Settings updates are not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (!this._isTrustedLocalRequest(req) && !isUiOnlySettingsPatch(body)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Forbidden: non-UI settings changes require loopback or an allowlisted LAN IP.',
          });
          return;
        }
        const status = await this._controller.updateSettings(body);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status: this._redactForRequest(req, status) });
        return;
      }

      if (method === 'GET' && pathname === '/api/approvals') {
        const status = await this._controller.getStatusSnapshot();
        const rawPending = Array.isArray(status.approvals) ? status.approvals : [];
        const pending = this._redactForRequest(req, rawPending);
        const grants = !this._isTrustedLocalRequest(req)
          ? []
          : Array.isArray(status.approvalGrants)
            ? status.approvalGrants
            : this._controller.listApprovalGrants
              ? await this._controller.listApprovalGrants()
              : [];
        sendJson(res, 200, { ok: true, pending, grants });
        return;
      }

      if (method === 'GET' && pathname === '/api/approvals/grants') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: approval grants are restricted to same-machine loopback access.' });
          return;
        }
        const grants = this._controller.listApprovalGrants ? await this._controller.listApprovalGrants() : [];
        sendJson(res, 200, { ok: true, grants });
        return;
      }

      if (method === 'POST' && pathname === '/api/approvals/grants/revoke-all') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: revoking approval grants is restricted to same-machine loopback access.',
          });
          return;
        }
        if (!this._controller.revokeAllApprovalGrants) {
          sendJson(res, 501, { error: 'Approval grants are not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
        const result = await this._controller.revokeAllApprovalGrants(reason);
        this.broadcastState(result.status);
        sendJson(res, 200, { ok: true, revoked: result.revoked, status: result.status });
        return;
      }

      const revokeGrantMatch =
        method === 'POST' ? /^\/api\/approvals\/grants\/([A-Za-z0-9_-]+)\/revoke$/.exec(pathname) : null;
      if (revokeGrantMatch) {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: revoking approval grants is restricted to same-machine loopback access.',
          });
          return;
        }
        if (!this._controller.revokeApprovalGrant) {
          sendJson(res, 501, { error: 'Approval grants are not enabled.' });
          return;
        }
        const result = await this._controller.revokeApprovalGrant(revokeGrantMatch[1]);
        if (!result.found) {
          sendJson(res, 404, { error: 'Approval grant not found or already expired.' });
          return;
        }
        this.broadcastState(result.status);
        sendJson(res, 200, { ok: true, status: result.status });
        return;
      }

      const approvalMatch = method === 'POST' ? /^\/api\/approvals\/([A-Za-z0-9_-]+)\/decide$/.exec(pathname) : null;
      if (approvalMatch) {
        if (!this._controller.decideApproval) {
          sendJson(res, 501, { error: 'Approval queue is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.approved !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "approved" field.' });
          return;
        }
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        /** @type {import('./approval-queue.js').GrantOptions | undefined} */
        let grantOptions;
        if (body.grantDurationMs !== undefined) {
          if (
            typeof body.grantDurationMs !== 'number' ||
            !Number.isInteger(body.grantDurationMs) ||
            body.grantDurationMs < 60_000 ||
            body.grantDurationMs > 3_600_000
          ) {
            sendJson(res, 400, { error: 'grantDurationMs must be an integer between 60000 and 3600000.' });
            return;
          }
          /** @type {number | null | undefined} */
          let maxUses;
          if (body.grantMaxUses !== undefined && body.grantMaxUses !== null) {
            if (
              typeof body.grantMaxUses !== 'number' ||
              !Number.isInteger(body.grantMaxUses) ||
              body.grantMaxUses < 1 ||
              body.grantMaxUses > 100
            ) {
              sendJson(res, 400, { error: 'grantMaxUses must be an integer between 1 and 100.' });
              return;
            }
            maxUses = body.grantMaxUses;
          }
          grantOptions = { durationMs: body.grantDurationMs, ...(maxUses !== undefined ? { maxUses } : {}) };
        }
        const result = await this._controller.decideApproval(approvalMatch[1], body.approved, reason, grantOptions);
        if (!result.found) {
          sendJson(res, 404, { error: 'Approval request not found or already resolved.' });
          return;
        }
        this.broadcastState(result.status);
        sendJson(res, 200, { ok: true, status: result.status });
        return;
      }

      if (method === 'POST' && pathname === '/api/token/rotate') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: token rotation is restricted to same-machine loopback access.' });
          return;
        }
        const rotated = await this._controller.rotateToken();
        const status = await this._controller.getStatusSnapshot();
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, secret: rotated.secret ?? null, status });
        return;
      }

      if (method === 'GET' && pathname === '/api/browser/profiles') {
        if (!this._controller.listBrowserProfiles) {
          sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
          return;
        }
        const engine = parsedUrl.searchParams.get('engine') || undefined;
        sendJson(res, 200, await this._controller.listBrowserProfiles({ engine }));
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/profiles') {
        if (!this._controller.createBrowserProfile) {
          sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        try {
          const result = await this._controller.createBrowserProfile({
            engine: typeof body.engine === 'string' ? body.engine : undefined,
            name: typeof body.name === 'string' ? body.name : undefined,
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/profiles/delete') {
        if (!this._controller.deleteBrowserProfile) {
          sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const engine = typeof body.engine === 'string' ? body.engine : undefined;
        const name = typeof body.name === 'string' ? body.name : '';
        try {
          const result = await this._controller.deleteBrowserProfile({ engine, name });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      const deleteBrowserProfileMatch =
        method === 'DELETE' ? /^\/api\/browser\/profiles\/([^/]+)$/.exec(pathname) : null;
      if (deleteBrowserProfileMatch) {
        if (!this._controller.deleteBrowserProfile) {
          sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
          return;
        }
        const engine = parsedUrl.searchParams.get('engine') || undefined;
        try {
          const name = decodeURIComponent(deleteBrowserProfileMatch[1]);
          const result = await this._controller.deleteBrowserProfile({ engine, name });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/launch-cdp') {
        const isLoopback = isSameMachineRequest(req);
        if (!isLoopback) {
          sendJson(res, 403, { error: 'Launching local Chrome for CDP is restricted to loopback requests.' });
          return;
        }
        if (!this._controller.launchLocalChromeCdp) {
          sendJson(res, 501, { error: 'CDP launcher is not enabled.' });
          return;
        }
        const body = /** @type {Record<string, unknown>} */ (await readJsonBody(req).catch(() => ({})));
        let port = 9222;
        if (body.port !== undefined) {
          if (typeof body.port !== 'number' || !Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
            sendJson(res, 400, { error: 'Field "port" must be an integer between 1 and 65535.' });
            return;
          }
          port = body.port;
        }
        try {
          const result = await this._controller.launchLocalChromeCdp({ isLoopback, port });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/browser/storage-states') {
        if (!this._controller.listBrowserStorageStates) {
          sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
          return;
        }
        const engine = parsedUrl.searchParams.get('engine') || undefined;
        try {
          const result = await this._controller.listBrowserStorageStates({ engine });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/browser/storage-states/export') {
        if (!this._controller.exportBrowserStorageState) {
          sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
          return;
        }
        const isLoopback = this._isTrustedLocalRequest(req);
        if (!isLoopback) {
          sendJson(res, 403, { error: 'Exporting browser storage state is restricted to loopback requests.' });
          return;
        }
        const engine = parsedUrl.searchParams.get('engine') || undefined;
        const name = parsedUrl.searchParams.get('name') || '';
        try {
          const result = await this._controller.exportBrowserStorageState({ engine, name, isLoopback });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/storage-states/import') {
        if (!this._controller.importBrowserStorageState) {
          sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
          return;
        }
        const isLoopback = this._isTrustedLocalRequest(req);
        if (!isLoopback) {
          sendJson(res, 403, { error: 'Importing browser storage state is restricted to loopback requests.' });
          return;
        }
        const body = await readJsonBody(req, { maxBytes: LARGE_MAX_JSON_BODY_BYTES });
        const engine = typeof body.engine === 'string' ? body.engine : undefined;
        const name = typeof body.name === 'string' ? body.name : '';
        try {
          const result = await this._controller.importBrowserStorageState({
            engine,
            name,
            state: body.state,
            isLoopback,
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/storage-states/delete') {
        if (!this._controller.deleteBrowserStorageState) {
          sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const engine = typeof body.engine === 'string' ? body.engine : undefined;
        const name = typeof body.name === 'string' ? body.name : '';
        try {
          const result = await this._controller.deleteBrowserStorageState({ engine, name });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: formatSafeErrorMessage(err) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/playwright/restart') {
        const status = await this._controller.restartPlaywright();
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/audit/clear') {
        const status = await this._controller.clearAuditLog();
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'GET' && pathname === '/api/shared/status') {
        if (!this._controller.getSharedDashboardState) {
          sendJson(res, 501, { error: 'Shared multi-service status is not enabled.' });
          return;
        }
        const sharedState = await this._controller.getSharedDashboardState();
        sendJson(res, 200, this._isTrustedLocalRequest(req) ? sharedState : redactLanStatusPayload(sharedState));
        return;
      }

      if (method === 'POST' && pathname === '/api/shared/settings') {
        if (!this._controller.updateSharedSettings) {
          sendJson(res, 501, { error: 'Shared settings updates are not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await this._controller.updateSharedSettings(body);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/webhooks/test') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: webhook testing is restricted to same-machine loopback access.' });
          return;
        }
        if (!this._controller.testWebhooks) {
          sendJson(res, 501, { error: 'Webhook alerts are not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const targetId = typeof body.targetId === 'string' && body.targetId.trim() ? body.targetId.trim() : undefined;
        const result = await this._controller.testWebhooks({ ...(targetId ? { targetId } : {}) });
        sendJson(res, 200, result);
        return;
      }

      const svcEnableMatch = method === 'POST' ? /^\/api\/services\/([a-z0-9-]+)\/enable$/.exec(pathname) : null;
      if (svcEnableMatch) {
        if (!this._controller.setServiceEnabled) {
          sendJson(res, 501, { error: 'Service orchestration is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
          return;
        }
        const result = await this._controller.setServiceEnabled(svcEnableMatch[1], body.enabled);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/services/restart-all') {
        if (!this._controller.restartAllServices) {
          sendJson(res, 501, { error: 'Service orchestration is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const mode = body.mode === 'full' ? 'full' : 'quick';
        const result = await this._controller.restartAllServices(mode);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      const svcRestartMatch = method === 'POST' ? /^\/api\/services\/([a-z0-9-]+)\/restart$/.exec(pathname) : null;
      if (svcRestartMatch) {
        if (!this._controller.restartService) {
          sendJson(res, 501, { error: 'Service orchestration is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const mode = body.mode === 'full' ? 'full' : 'quick';
        const result = await this._controller.restartService(svcRestartMatch[1], mode);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      const svcSelfRepairMatch =
        method === 'POST' ? /^\/api\/services\/([a-z0-9-]+)\/self-repair$/.exec(pathname) : null;
      if (svcSelfRepairMatch) {
        const serviceId = svcSelfRepairMatch[1];
        if (!VALID_SELF_REPAIR_SERVICES.has(serviceId)) {
          sendJson(res, 400, { error: `Unknown service "${serviceId}".` });
          return;
        }
        if (!this._isMaintenanceAuthorized(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: service self-repair requires loopback or enabled LAN access.',
          });
          return;
        }
        if (!this._controller.runServiceSelfRepair) {
          sendJson(res, 501, { error: 'Service self-repair is not supported in this mode.' });
          return;
        }
        const body = await readJsonBody(req);
        const forceKillPortConflict = body.forceKillPortConflict === true;
        if (forceKillPortConflict && !this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Forbidden: force-killing port conflicts requires loopback or an allowlisted LAN IP.',
          });
          return;
        }
        const clientIp = normalizeIp(req.socket.remoteAddress || '');
        const result = await this._controller.runServiceSelfRepair(serviceId, {
          isLoopback: this._isTrustedLocalRequest(req),
          clientIp,
          forceKillPortConflict,
          switchPort: body.switchPort === true,
        });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : 200;
        const payload = { ...result };
        delete payload.statusCode;
        if (statusCode !== 403 && statusCode !== 409) {
          this.broadcastState(await this._controller.getStatusSnapshot());
          this.broadcastEvent('service_self_repair', {
            serviceId,
            ok: Boolean(payload.ok),
            summary: typeof payload.summary === 'string' ? payload.summary : '',
          });
        }
        sendJson(res, statusCode, payload);
        return;
      }

      const svcTrayMatch = method === 'POST' ? /^\/api\/services\/([a-z0-9-]+)\/tray$/.exec(pathname) : null;
      if (svcTrayMatch) {
        if (!this._controller.setServiceTrayEnabled) {
          sendJson(res, 501, { error: 'Per-service tray management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
          return;
        }
        const result = await this._controller.setServiceTrayEnabled(svcTrayMatch[1], body.enabled);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      const svcElevatedMatch = method === 'POST' ? /^\/api\/services\/([a-z0-9-]+)\/elevated$/.exec(pathname) : null;
      if (svcElevatedMatch) {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: toggling Elevated Access is restricted to same-machine loopback access.',
          });
          return;
        }
        if (!this._controller.setServiceElevated) {
          sendJson(res, 501, { error: 'Elevated Access management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
          return;
        }
        const result = await this._controller.setServiceElevated(svcElevatedMatch[1], body.enabled, {
          persistTask: Boolean(body.persistTask),
          includeTerminal: Boolean(body.includeTerminal),
        });
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/elevated-worker/task') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error:
              'Forbidden: managing the Elevated Worker Scheduled Task is restricted to same-machine loopback access.',
          });
          return;
        }
        if (process.platform !== 'win32') {
          sendJson(res, 400, { error: 'Prompt-free Elevated Worker Scheduled Task is only supported on Windows.' });
          return;
        }
        if (!this._controller.manageElevatedWorkerTask) {
          sendJson(res, 501, { error: 'Elevated Worker Scheduled Task management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (body.action !== 'install' && body.action !== 'uninstall') {
          sendJson(res, 400, { error: 'Missing or invalid "action" field ("install" or "uninstall").' });
          return;
        }
        const result = await this._controller.manageElevatedWorkerTask({
          action: body.action,
          allowElevatedTerminal: Boolean(body.allowElevatedTerminal),
        });
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/tunnel/provider') {
        if (!this._controller.setTunnelProvider) {
          sendJson(res, 501, { error: 'Tunnel provider switching is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const provider = String(body.provider ?? '');
        if (
          provider !== 'tailscale' &&
          provider !== 'cloudflare-quick' &&
          provider !== 'cloudflare-named' &&
          provider !== 'none'
        ) {
          sendJson(res, 400, { error: 'Invalid tunnel provider.' });
          return;
        }
        const opts = {
          cloudflareToken:
            typeof body.cloudflareToken === 'string' && body.cloudflareToken.trim().length > 0
              ? body.cloudflareToken.trim()
              : undefined,
          clearCloudflareToken: body.clearCloudflareToken === true,
          cloudflareHostname: typeof body.cloudflareHostname === 'string' ? body.cloudflareHostname : undefined,
        };
        const result = await this._controller.setTunnelProvider(provider, opts);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/tunnel/regenerate') {
        if (!this._controller.regenerateTunnel) {
          sendJson(res, 501, { error: 'Tunnel regeneration is not enabled.' });
          return;
        }
        const result = await this._controller.regenerateTunnel();
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      const oauthDecideMatch = method === 'POST' ? /^\/api\/oauth\/pending\/([A-Za-z0-9_-]+)$/.exec(pathname) : null;
      if (oauthDecideMatch) {
        if (!this._controller.decideOAuth) {
          sendJson(res, 501, { error: 'OAuth server is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.approve !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "approve" field.' });
          return;
        }
        const grantedScopes = Array.isArray(body.grantedScopes) ? body.grantedScopes.map(String) : undefined;
        const result = await this._controller.decideOAuth(oauthDecideMatch[1], body.approve, grantedScopes);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      const oauthRevokeMatch =
        method === 'POST' ? /^\/api\/oauth\/clients\/([A-Za-z0-9_-]+)\/revoke$/.exec(pathname) : null;
      if (oauthRevokeMatch) {
        if (!this._controller.revokeOAuthClient) {
          sendJson(res, 501, { error: 'OAuth server is not enabled.' });
          return;
        }
        const result = await this._controller.revokeOAuthClient(oauthRevokeMatch[1]);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/keyring/rotate') {
        if (!this._controller.rotateKeyringKey) {
          sendJson(res, 501, { error: 'Keyring management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const keyId = typeof body.keyId === 'string' ? body.keyId : undefined;
        const revokeOAuth = Boolean(body.revokeOAuth);
        const result = await this._controller.rotateKeyringKey(keyId, revokeOAuth);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/keyring/add') {
        if (!this._controller.addKeyringKey) {
          sendJson(res, 501, { error: 'Keyring management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Master Key';
        const allowedServices = Array.isArray(body.allowedServices) ? body.allowedServices.map((s) => String(s)) : null;
        const allowedScopes = Array.isArray(body.allowedScopes) ? body.allowedScopes.map((s) => String(s)) : null;
        const result = await this._controller.addKeyringKey(name, allowedServices, allowedScopes);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/keyring/active') {
        if (!this._controller.setActiveKeyringKey) {
          sendJson(res, 501, { error: 'Keyring management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.keyId !== 'string' || !body.keyId.trim()) {
          sendJson(res, 400, { error: 'Missing "keyId" field.' });
          return;
        }
        const result = await this._controller.setActiveKeyringKey(body.keyId.trim());
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/keyring/delete') {
        if (!this._controller.deleteKeyringKey) {
          sendJson(res, 501, { error: 'Keyring management is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.keyId !== 'string' || !body.keyId.trim()) {
          sendJson(res, 400, { error: 'Missing "keyId" field.' });
          return;
        }
        const result = await this._controller.deleteKeyringKey(body.keyId.trim());
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/mounts') {
        if (!this._controller.replaceFolderMounts) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (!Array.isArray(body.mounts)) {
          sendJson(res, 400, { error: 'Missing "mounts" array.' });
          return;
        }
        const mounts = body.mounts
          .filter((m) => m && typeof m === 'object' && typeof m.path === 'string')
          .map((m) => ({
            path: String(m.path).trim(),
            readOnly: Boolean(m.readOnly),
            ...(typeof m.allowRemoteMcp === 'boolean' ? { allowRemoteMcp: m.allowRemoteMcp } : {}),
          }));
        const result = await this._controller.replaceFolderMounts(mounts);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/mounts/pick') {
        if (!this._controller.pickFolderMount) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const result = await this._controller.pickFolderMount();
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/mounts/add') {
        if (!this._controller.addFolderMount) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.path !== 'string' || !body.path.trim()) {
          sendJson(res, 400, { error: 'Missing "path" field.' });
          return;
        }
        const result = await this._controller.addFolderMount(body.path.trim(), Boolean(body.readOnly));
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/mounts/remove') {
        if (!this._controller.removeFolderMount) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.name !== 'string' || !body.name.trim()) {
          sendJson(res, 400, { error: 'Missing "name" field.' });
          return;
        }
        const result = await this._controller.removeFolderMount(body.name.trim());
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/security/auth-cooldown/clear') {
        if (!this._controller.clearAuthCooldown) {
          sendJson(res, 501, { error: 'Auth cooldown guard is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (
          typeof body.service !== 'string' ||
          !body.service.trim() ||
          typeof body.targetId !== 'string' ||
          !body.targetId.trim()
        ) {
          sendJson(res, 400, { error: 'Missing "service" (string) or "targetId" (string) field.' });
          return;
        }
        const result = this._controller.clearAuthCooldown(body.service.trim(), body.targetId.trim());
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/mounts/remote') {
        if (!this._controller.setFolderMountAllowRemote) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.name !== 'string' || !body.name.trim() || typeof body.allowRemoteMcp !== 'boolean') {
          sendJson(res, 400, { error: 'Missing "name" (string) or "allowRemoteMcp" (boolean) field.' });
          return;
        }
        const result = await this._controller.setFolderMountAllowRemote(body.name.trim(), body.allowRemoteMcp);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/security') {
        if (!this._controller.updateFolderSecurity) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        /** @type {{ readOnly?: boolean, secretGuardEnabled?: boolean, requireWriteApproval?: boolean, shellEnabled?: boolean, enableOpenApi?: boolean, disabledTools?: string[] }} */
        const patch = {};
        if (typeof body.readOnly === 'boolean') patch.readOnly = body.readOnly;
        if (typeof body.secretGuardEnabled === 'boolean') patch.secretGuardEnabled = body.secretGuardEnabled;
        if (typeof body.requireWriteApproval === 'boolean') patch.requireWriteApproval = body.requireWriteApproval;
        if (typeof body.shellEnabled === 'boolean') patch.shellEnabled = body.shellEnabled;
        if (typeof body.enableOpenApi === 'boolean') patch.enableOpenApi = body.enableOpenApi;
        if (Array.isArray(body.disabledTools)) patch.disabledTools = body.disabledTools.map(String);
        const result = await this._controller.updateFolderSecurity(patch);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/presets') {
        if (!this._controller.updateFolderPresets) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (!Array.isArray(body.presets)) {
          sendJson(res, 400, { error: 'Missing "presets" array.' });
          return;
        }
        const result = await this._controller.updateFolderPresets(
          /** @type {Array<Record<string, unknown>>} */ (body.presets)
        );
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/presets/run') {
        if (!this._controller.runFolderPreset) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const presetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
        if (!presetId) {
          sendJson(res, 400, { error: 'Missing "presetId".' });
          return;
        }
        const mountName = typeof body.mount === 'string' && body.mount.trim() ? body.mount.trim() : undefined;
        const params =
          body.params && typeof body.params === 'object' && !Array.isArray(body.params)
            ? /** @type {Record<string, unknown>} */ (body.params)
            : undefined;
        const result = await this._controller.runFolderPreset(presetId, mountName, params);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'GET' && pathname === '/api/folder/presets/suggest') {
        if (!this._controller.suggestFolderPresets) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const mountName = parsedUrl.searchParams.get('mount') || '';
        sendJson(res, 200, { ok: true, result: await this._controller.suggestFolderPresets(mountName) });
        return;
      }

      const folderJobStopMatch =
        method === 'POST' ? /^\/api\/folder\/jobs\/([A-Za-z0-9_-]+)\/stop$/.exec(pathname) : null;
      if (folderJobStopMatch) {
        if (!this._controller.stopFolderJob) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const result = await this._controller.stopFolderJob(folderJobStopMatch[1]);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/folder/index/rebuild') {
        if (!this._controller.rebuildFolderIndex) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const mountName = typeof body.mount === 'string' && body.mount.trim() ? body.mount.trim() : undefined;
        const result = await this._controller.rebuildFolderIndex(mountName);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'GET' && pathname === '/api/folder/snapshots') {
        if (!this._controller.listFolderSnapshots) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const rawSnaps = await this._controller.listFolderSnapshots();
        const snapshots = rawSnaps.map((snap) => {
          const snapId = String(snap.id ?? '');
          const before = typeof snap.beforeContent === 'string' ? snap.beforeContent : '';
          const after = typeof snap.afterContent === 'string' ? snap.afterContent : '';
          const hash = crypto.createHash('sha1').update(before).update('\0').update(after).digest('hex').slice(0, 12);
          let cached = snapId ? this._snapshotDiffCache.get(snapId) : undefined;
          if (
            !cached ||
            cached.beforeLen !== before.length ||
            cached.afterLen !== after.length ||
            cached.hash !== hash
          ) {
            let addedLines = typeof snap.addedLines === 'number' ? snap.addedLines : 0;
            let removedLines = typeof snap.removedLines === 'number' ? snap.removedLines : 0;
            /** @type {string} */
            let diffText;
            const totalBytes = Buffer.byteLength(before, 'utf8') + Buffer.byteLength(after, 'utf8');
            if (totalBytes <= MAX_SNAPSHOT_DIFF_BYTES) {
              if (typeof snap.addedLines !== 'number' || typeof snap.removedLines !== 'number') {
                addedLines = 0;
                removedLines = 0;
                for (const part of diffLines(before, after)) {
                  const count = part.count ?? 0;
                  if (part.added) addedLines += count;
                  else if (part.removed) removedLines += count;
                }
              }
              const label = `${snap.mountName || ''}/${snap.relPath || ''}`.replace(/^\/+/, '');
              diffText = createTwoFilesPatch(label || 'before', label || 'after', before, after);
            } else {
              diffText = '(diff omitted: snapshot exceeds 256 KB)';
            }
            cached = {
              beforeLen: before.length,
              afterLen: after.length,
              hash,
              addedLines,
              removedLines,
              diff: diffText,
            };
            if (snapId) {
              if (this._snapshotDiffCache.size >= MAX_SNAPSHOT_DIFF_CACHE_ENTRIES) {
                const oldestKey = this._snapshotDiffCache.keys().next().value;
                if (oldestKey !== undefined) this._snapshotDiffCache.delete(oldestKey);
              }
              this._snapshotDiffCache.set(snapId, cached);
            }
          }
          return {
            id: snap.id,
            timestamp: snap.timestamp,
            tool: snap.tool,
            mountName: snap.mountName,
            relPath: snap.relPath,
            reverted: Boolean(snap.reverted),
            addedLines: cached.addedLines,
            removedLines: cached.removedLines,
            diff: cached.diff,
          };
        });
        sendJson(res, 200, { snapshots });
        return;
      }

      if (method === 'GET' && pathname === '/api/folder/snapshots/diff') {
        if (!this._controller.listFolderSnapshots) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const snapId = (parsedUrl.searchParams.get('id') || '').trim();
        if (!snapId) {
          sendJson(res, 400, { error: 'Query parameter "id" is required.' });
          return;
        }
        const mode = parsedUrl.searchParams.get('mode') === 'unified' ? 'unified' : 'split';
        const rawSnaps = await this._controller.listFolderSnapshots();
        const snap = rawSnaps.find((item) => item.id === snapId);
        if (!snap) {
          sendJson(res, 404, { error: `Snapshot "${snapId}" not found.` });
          return;
        }
        const before = typeof snap.beforeContent === 'string' ? snap.beforeContent : '';
        const after = typeof snap.afterContent === 'string' ? snap.afterContent : '';
        const label = `${snap.mountName || ''}/${snap.relPath || ''}`.replace(/^\/+/, '') || String(snap.id || '');
        const html = renderStructuredDiffHtml(before, after, { mode });
        const diffText = createTwoFilesPatch(label, label, before, after);
        sendJson(res, 200, { ok: true, id: snap.id, mode, label, html, diff: diffText });
        return;
      }

      const folderSnapMatch =
        method === 'POST' ? /^\/api\/folder\/snapshots\/([A-Za-z0-9_-]+)\/(?:revert|rollback)$/.exec(pathname) : null;
      if (folderSnapMatch) {
        if (!this._controller.revertFolderSnapshot) {
          sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await this._controller.revertFolderSnapshot(folderSnapMatch[1], Boolean(body.force));
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'GET' && pathname === '/api/terminal/host-metrics') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: host metrics are restricted to same-machine loopback access.',
          });
          return;
        }
        const metrics = await collectHostMetrics({
          diskPath:
            process.platform === 'win32' && this._controller.getDataDir
              ? path.parse(this._controller.getDataDir()).root
              : undefined,
        });
        sendJson(res, 200, { ok: true, ...metrics });
        return;
      }

      if (method === 'POST' && pathname === '/api/terminal/persistent/stop-all') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: stopping persistent shells requires loopback access.' });
          return;
        }
        if (!this._controller.stopAllPersistentTerminalSessions) {
          sendJson(res, 501, { error: 'Persistent terminal session control is not available.' });
          return;
        }
        await this._controller.stopAllPersistentTerminalSessions();
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/terminal/settings') {
        if (!this._controller.updateTerminalSettings) {
          sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await this._controller.updateTerminalSettings(body);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/terminal/presets') {
        if (!this._controller.updateTerminalPresets) {
          sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        if (!Array.isArray(body.presets)) {
          sendJson(res, 400, { error: 'Missing "presets" array.' });
          return;
        }
        const result = await this._controller.updateTerminalPresets(
          /** @type {Array<Record<string, unknown>>} */ (body.presets)
        );
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/terminal/presets/run') {
        if (!this._controller.runTerminalPreset) {
          sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const presetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
        if (!presetId) {
          sendJson(res, 400, { error: 'Missing "presetId".' });
          return;
        }
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
        const params =
          body.params && typeof body.params === 'object' && !Array.isArray(body.params)
            ? /** @type {Record<string, unknown>} */ (body.params)
            : undefined;
        const result = await this._controller.runTerminalPreset(presetId, cwd, params);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/terminal/sessions/kill') {
        if (!this._controller.killTerminalSession) {
          sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const sid = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!sid) {
          sendJson(res, 400, { error: 'Missing "sessionId".' });
          return;
        }
        /** @type {Record<string, unknown>} */
        let result;
        try {
          result = await this._controller.killTerminalSession(sid);
        } catch (err) {
          const status = getTerminalSessionErrorStatus(err);
          if (status !== null) {
            sendJson(res, status, { error: formatSafeErrorMessage(err) });
            return;
          }
          throw err;
        }
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/desktop/settings') {
        if (!this._controller.updateDesktopSettings) {
          sendJson(res, 501, { error: 'Local Desktop service is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await this._controller.updateDesktopSettings(body);
        this.broadcastState(await this._controller.getStatusSnapshot());
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'GET' && pathname === '/api/desktop/remote/devices') {
        if (!this._controller.listRemoteDesktopDevices) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        const result = await this._controller.listRemoteDesktopDevices();
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/desktop/remote/shares') {
        if (!this._controller.listRemoteDesktopShares) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        const result = await this._controller.listRemoteDesktopShares();
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/desktop/remote/revoke') {
        if (!this._controller.revokeRemoteDesktopShare) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        const body = await readJsonBody(req);
        const shareId = typeof body.shareId === 'string' ? body.shareId.trim() : '';
        const clientIp = normalizeIp(req.socket.remoteAddress || '');
        const result = await this._controller.revokeRemoteDesktopShare({ shareId, clientIp });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
        const payload = { ...result };
        delete payload.statusCode;
        if (statusCode < 400) {
          this._broadcast('remote_shares_changed', { action: 'revoke', shareId });
        }
        sendJson(res, statusCode, payload);
        return;
      }

      if (method === 'GET' && pathname === '/api/desktop/remote/logs') {
        if (!this._controller.getMeshCentralLogs) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        const rawLimit = Number(parsedUrl.searchParams.get('limit') || 100);
        const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.round(rawLimit))) : 100;
        const result = await this._controller.getMeshCentralLogs({ limit });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/desktop/remote/launch') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Forbidden: launching Remote Desktop requires loopback or an allowlisted LAN IP.',
          });
          return;
        }
        if (!this._controller.launchRemoteDesktop) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        await readJsonBody(req);
        const clientIp = normalizeIp(req.socket.remoteAddress || '');
        const result = await this._controller.launchRemoteDesktop({
          requestHost: typeof req.headers.host === 'string' ? req.headers.host : null,
          clientIp,
        });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 503 : 200;
        const payload = { ...result };
        delete payload.statusCode;
        sendJson(res, statusCode, payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/desktop/remote/install-agent') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Forbidden: installing Remote Desktop agent requires loopback or an allowlisted LAN IP.',
          });
          return;
        }
        if (!this._controller.installRemoteDesktopAgent) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        await readJsonBody(req);
        const isLoopback = this._isTrustedLocalRequest(req);
        const result = await this._controller.installRemoteDesktopAgent({ isLoopback });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
        const { statusCode: _statusCode, ...payload } = result;
        if (result.ok) {
          this.broadcastState(await this._controller.getStatusSnapshot());
        }
        sendJson(res, statusCode, payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/desktop/remote/uninstall-agent') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Forbidden: uninstalling Remote Desktop agent requires loopback or an allowlisted LAN IP.',
          });
          return;
        }
        if (!this._controller.uninstallRemoteDesktopAgent) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        await readJsonBody(req);
        const isLoopback = this._isTrustedLocalRequest(req);
        const result = await this._controller.uninstallRemoteDesktopAgent({ isLoopback });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
        const payload = { ...result };
        delete payload.statusCode;
        if (result.ok) {
          this.broadcastState(await this._controller.getStatusSnapshot());
        }
        sendJson(res, statusCode, payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/desktop/remote/revoke-all') {
        if (!this._controller.revokeAllRemoteDesktopShares) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        await readJsonBody(req);
        const clientIp = normalizeIp(req.socket.remoteAddress || '');
        const result = await this._controller.revokeAllRemoteDesktopShares({ clientIp });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 503 : 200;
        const payload = { ...result };
        delete payload.statusCode;
        if (statusCode < 400) {
          this._broadcast('remote_shares_changed', { action: 'revoke_all' });
        }
        sendJson(res, statusCode, payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/desktop/remote/restart') {
        if (!this._controller.restartMeshCentral) {
          sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
          return;
        }
        await readJsonBody(req);
        try {
          const result = await this._controller.restartMeshCentral();
          this.broadcastState(await this._controller.getStatusSnapshot());
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const statusCode =
            err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
              ? err.statusCode
              : 503;
          sendJson(res, statusCode, { ok: false, error: formatSafeErrorMessage(err) });
        }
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
      };
      if (await handleConnectorRoutes(routeCtx)) return;
      if (await handleDbRoutes(routeCtx)) return;
      if (await handleSshRoutes(routeCtx)) return;
      if (await handleAutomationRoutes(routeCtx)) return;
      if (await handleDownloadRoutes(routeCtx)) return;

      if (method === 'POST' && pathname === '/api/self-repair') {
        if (!this._controller.runSelfRepair) {
          sendJson(res, 501, { error: 'Self-repair is not supported in this mode.' });
          return;
        }
        if (!this._isMaintenanceAuthorized(req)) {
          sendJson(res, 403, { error: 'Forbidden: self-repair requires loopback or enabled LAN access.' });
          return;
        }
        const body = await readJsonBody(req);
        const forceKillPortConflict = body.forceKillPortConflict === true;
        if (forceKillPortConflict && !this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Forbidden: force-killing port conflicts requires loopback or an allowlisted LAN IP.',
          });
          return;
        }
        const clientIp = normalizeIp(req.socket.remoteAddress || '');
        const serviceId =
          typeof body.serviceId === 'string' && body.serviceId.trim() ? body.serviceId.trim() : undefined;
        const result = await this._controller.runSelfRepair({
          isLoopback: this._isTrustedLocalRequest(req),
          clientIp,
          forceKillPortConflict,
          switchPort: body.switchPort === true,
          ...(serviceId ? { serviceId } : {}),
        });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : 200;
        const payload = { ...result };
        delete payload.statusCode;
        if (statusCode !== 403 && statusCode !== 409) {
          this.broadcastState(await this._controller.getStatusSnapshot());
        }
        sendJson(res, statusCode, payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/diagnostics/dismiss') {
        if (!this._controller.dismissDiagnostics) {
          sendJson(res, 501, { error: 'Diagnostics dismissal is not supported in this mode.' });
          return;
        }
        const result = await this._controller.dismissDiagnostics();
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/update/status') {
        if (!this._controller.getUpdateStatus) {
          const version = await getPackageVersion();
          sendJson(res, 200, {
            currentVersion: version,
            latestVersion: null,
            updateAvailable: false,
            release: null,
            checkedAt: null,
            fromCache: false,
            error: null,
            installMethod: 'manual',
            checking: false,
            updating: false,
            updateCheckEnabled: true,
            autoUpdateEnabled: false,
            dismissedUpdateVersion: null,
            lastError: null,
          });
          return;
        }
        const status = await this._controller.getUpdateStatus();
        const rel = /** @type {{ releaseNotes?: string } | null | undefined} */ (status?.release);
        const releaseNotesHtml =
          typeof rel?.releaseNotes === 'string' && rel.releaseNotes.trim()
            ? renderMarkdownToHtml(rel.releaseNotes, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }).html
            : '';
        sendJson(res, 200, { ...status, releaseNotesHtml });
        return;
      }

      if (method === 'GET' && pathname === '/api/update/log') {
        if (!this._controller.getUpdateLogTail) {
          sendJson(res, 200, { exists: false, lines: [], text: '', logPath: '' });
          return;
        }
        const rawLines = Number(parsedUrl.searchParams.get('lines') || '150');
        const maxLines = Number.isFinite(rawLines) ? Math.max(1, Math.min(500, Math.floor(rawLines))) : 150;
        const logTail = await this._controller.getUpdateLogTail(maxLines);
        sendJson(res, 200, logTail);
        return;
      }

      if (method === 'POST' && pathname === '/api/update/check') {
        if (!this._controller.checkForUpdates) {
          sendJson(res, 501, { error: 'Update check is not supported in this mode.' });
          return;
        }
        const status = await this._controller.checkForUpdates({ bypassCache: true });
        const rel = /** @type {{ releaseNotes?: string } | null | undefined} */ (status?.release);
        const releaseNotesHtml =
          typeof rel?.releaseNotes === 'string' && rel.releaseNotes.trim()
            ? renderMarkdownToHtml(rel.releaseNotes, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }).html
            : '';
        sendJson(res, 200, { ...status, releaseNotesHtml });
        return;
      }

      if (method === 'POST' && pathname === '/api/update/dismiss') {
        if (!this._controller.dismissUpdate) {
          sendJson(res, 501, { error: 'Update dismissal is not supported in this mode.' });
          return;
        }
        const body = await readJsonBody(req);
        const ver = typeof body?.version === 'string' ? body.version : null;
        const status = await this._controller.dismissUpdate(ver);
        sendJson(res, 200, status);
        return;
      }

      if (method === 'GET' && pathname === '/api/maintenance/status') {
        if (!this._controller.getMaintenanceStatus) {
          sendJson(res, 501, { error: 'Maintenance status is not supported in this mode.' });
          return;
        }
        const status = await this._controller.getMaintenanceStatus();
        sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/maintenance/install') {
        req.setTimeout?.(0);
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Forbidden: maintenance operations require loopback or an allowlisted LAN IP.',
          });
          return;
        }
        if (!this._controller.runMaintenanceInstall) {
          sendJson(res, 501, { ok: false, error: 'Maintenance install is not supported in this mode.' });
          return;
        }
        const body = await readJsonBody(req);
        const target = typeof body.target === 'string' ? body.target.trim() : '';
        const force = body.force === true;
        const clientIp = normalizeIp(req.socket.remoteAddress || '');
        const result = await this._controller.runMaintenanceInstall(target, {
          authorized: true,
          force,
          clientIp,
        });
        const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
        const { statusCode: _sc, ...payload } = result;
        if (result.ok) {
          this.broadcastState(await this._controller.getStatusSnapshot());
        }
        sendJson(res, statusCode, payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/update/apply') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: software updates require loopback or an allowlisted LAN IP.' });
          return;
        }
        if (!this._controller.requestUpdate) {
          sendJson(res, 501, { error: 'Software update is not supported in this mode.' });
          return;
        }
        const result = await this._controller.requestUpdate({ auto: false });
        if (!result.ok) {
          sendJson(res, result.statusCode ?? 409, {
            ok: false,
            reason: result.reason ?? 'preflight_failed',
            error: result.error ?? 'Update could not be started.',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          targetVersion: result.targetVersion,
          installMethod: result.installMethod,
          message: `Updating Local MCP to v${result.targetVersion || 'latest'} and restarting...`,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/update/nightly') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: nightly git updates require loopback or an allowlisted LAN IP.' });
          return;
        }
        if (!this._controller.requestNightlyUpdate) {
          sendJson(res, 501, { error: 'Nightly commit updates are not supported in this mode.' });
          return;
        }
        const result = await this._controller.requestNightlyUpdate();
        if (!result.ok) {
          sendJson(res, result.statusCode ?? 409, {
            ok: false,
            reason: result.reason ?? 'preflight_failed',
            error: result.error ?? 'Nightly update could not be started.',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          installMethod: result.installMethod,
          message: 'Pulling latest commit from origin, rebuilding assets, and restarting...',
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/restart') {
        if (!this._controller.requestRestart) {
          sendJson(res, 501, { error: 'Daemon restart is not supported in this mode.' });
          return;
        }
        sendJson(res, 200, { ok: true, message: 'Restarting global daemon and dashboard.' });
        setTimeout(() => {
          void Promise.resolve()
            .then(() => this._controller.requestRestart?.())
            .catch(() => {});
        }, 50).unref();
        return;
      }

      if (method === 'POST' && pathname === '/api/shutdown') {
        if (!this._isTrustedLocalRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: shutdown is restricted to same-machine loopback or allowlisted LAN IP access.',
          });
          return;
        }
        sendJson(res, 200, { ok: true, message: 'Shutting down gracefully.' });
        setTimeout(() => {
          void Promise.resolve()
            .then(() => this._controller.requestShutdown())
            .catch(() => {});
        }, 50).unref();
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = redactInlineCredentials(redactToken(rawMessage));
      const rawStatus = /** @type {Error & { statusCode?: unknown }} */ (err).statusCode;
      const status =
        typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
          ? rawStatus
          : 500;
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, status, { error: message });
      }
    }
  }
}
