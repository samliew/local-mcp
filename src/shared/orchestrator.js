// @ts-check
import crypto from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import open from 'open';
import { ApprovalQueue } from './approval-queue.js';
import { AuditLog } from './audit-log.js';
import { AuthCooldownTracker } from './auth-cooldown.js';
import { BrowserTaskAgent } from '../local-browser/browser-agent.js';
import { CloudflareManager } from './cloudflare-manager.js';
import { DashboardServer, getLanDashboardUrls } from './dashboard-server.js';
import { ElevatedHelper } from './elevated-helper.js';
import { GatewayServer } from './gateway-server.js';
import { forceKillPort } from './force-stop.js';
import { KeyringStore } from './keyring-store.js';
import { MaintenanceManager } from './maintenance-manager.js';
import { processRegistry } from './process-registry.js';
import { LlmProviderRouter } from './llm-providers.js';
import { LlmSecretsStore } from './llm-secrets-store.js';
import { ScreenshotGallery } from '../local-browser/mcp-transform.js';
import { resolveNamedProfileDir, resolveStorageStatePath } from '../local-browser/profile-manager.js';
import { closePinnedFetchAgent } from './ssrf-guard.js';
import { destroyWorkerPool } from './worker-pool.js';
import { DesktopNotifier } from './notifier.js';
import { WebhookNotifier } from './webhook-notifier.js';
import { OAuthServer } from './oauth-server.js';
import { PlaywrightManager } from '../local-browser/playwright-manager.js';
import { AuthProxyServer } from '../local-browser/browser-proxy.js';
import { RateLimiter } from './rate-limiter.js';
import { validateMountPathSafety } from './path-safety.js';
export { validateMountPathSafety } from './path-safety.js';
import { RecipeStore } from '../local-browser/recipe-store.js';
import {
  consumeLastBuildError,
  readLastUpdateErrorDiagnostic,
  restoreTunnelWithRenewal,
  runBoundedStep,
} from './self-repair.js';
import { detectInstallMethod, readLastUpdateError } from './update-manager.js';
import { SERVICE_IDS } from './service-catalog.js';
import { ServiceRegistry } from './service-plugin.js';
import { resolveTaskAgentSettings, SettingsStore } from './settings-store.js';
import { getWindowsStartupStatus } from './startup-installer.js';
import { TailscaleManager } from './tailscale-manager.js';
import { TelemetryTracker } from './telemetry.js';
import { TrayManager } from './tray-manager.js';
import { TunnelManager } from './tunnel-manager.js';
import { createDashboardController } from './orchestrator-dashboard-controller.js';
import {
  runSelfRepair as runSelfRepairImpl,
  runServiceSelfRepair as runServiceSelfRepairImpl,
} from './orchestrator-repair.js';
import {
  bindMdmListeners,
  bindMeshCentralListeners,
  ensureAllServices,
  ensureMdmManager,
  ensureMeshCentralManager,
  ensureService as ensureServiceImpl,
  getServiceStatuses,
  loadServiceInternal,
} from './orchestrator-services.js';
import {
  CLI_SCRIPT_PATH,
  cachedOrchestratorPkgVersion,
  checkForUpdates as checkForUpdatesImpl,
  dismissUpdate as dismissUpdateImpl,
  getUpdateLogTail as getUpdateLogTailImpl,
  getUpdateStatus as getUpdateStatusImpl,
  isIdleForAutoUpdate,
  maybeTriggerAutoUpdate,
  requestNightlyUpdate as requestNightlyUpdateImpl,
  requestUpdate as requestUpdateImpl,
  schedulePeriodicAutoUpdate,
  spawnRestartDaemon,
  spawnUpdateDaemon,
} from './orchestrator-updates.js';
export { buildRestartDaemonArgs, buildUpdateDaemonArgs } from './orchestrator-updates.js';

/** @typedef {import('../local-browser/service.js').LocalBrowserService} LocalBrowserService */
/** @typedef {import('../local-folder/service.js').LocalFolderService} LocalFolderService */
/** @typedef {import('../local-terminal/service.js').LocalTerminalService} LocalTerminalService */
/** @typedef {import('../local-desktop/service.js').LocalDesktopService} LocalDesktopService */
/** @typedef {import('../local-desktop/meshcentral-manager.js').MeshCentralManager} MeshCentralManager */
/** @typedef {import('../local-download/service.js').LocalDownloadService} LocalDownloadService */
/** @typedef {import('../local-download/mdm-manager.js').MdmManager} MdmManager */
/** @typedef {import('../local-connector/service.js').LocalConnectorService} LocalConnectorService */
/** @typedef {import('../local-db/service.js').LocalDbService} LocalDbService */
/** @typedef {import('../local-ssh/service.js').LocalSshService} LocalSshService */
/** @typedef {import('../local-automation/service.js').LocalAutomationService} LocalAutomationService */

/**
 * @typedef {Object} OrchestratorOptions
 * @property {import('./config.js').AppConfig} config
 * @property {(line: string) => void} [log]
 * @property {TailscaleManager} [tailscaleManager]
 * @property {PlaywrightManager} [playwrightManager]
 * @property {MeshCentralManager} [meshcentralManager]
 * @property {MdmManager} [mdmManager]
 * @property {typeof fetch} [llmFetchFn]
 * @property {() => void} [onShutdown]
 * @property {() => Promise<void> | void} [onRestart]
 */

/**
 * Composes and manages the full lifecycle of Playwright MCP, Auth Proxy, Tool Guardrails,
 * Approval Queue, Tailscale Funnel, Idle Auto-Off, Desktop Tray/Notifications, and Audit Dashboard.
 */
export class LocalBrowserMcpOrchestrator {
  /**
   * @param {OrchestratorOptions} options
   */
  constructor(options) {
    this.config = options.config;
    this._log = options.log ?? ((line) => console.log(line));
    this._onShutdown = options.onShutdown ?? (() => process.exit(0));
    this._onRestart = options.onRestart ?? null;
    this._restarting = false;

    this.settingsStore = new SettingsStore(this.config.configFile, {
      funnelEnabled: this.config.funnelEnabled,
      linkMode: this.config.linkMode,
      tunnelProvider: this.config.tunnelProvider,
      cloudflareHostname: this.config.cloudflareHostname,
      tunnelSecrets: this.config.tunnelSecrets,
      tunnel: {
        healthIntervalMs: this.config.tunnelHealthIntervalMs,
        maxConsecutiveFailures: this.config.tunnelMaxConsecutiveFailures,
      },
      services: this.config.services,
      browserMode: this.config.browserMode,
      browserEngine: this.config.browserEngine ?? 'chrome',
      browserProfileName: this.config.browserProfileName ?? 'default',
      stealthPreset: this.config.stealthPreset ?? 'standard',
      storageStateName: this.config.storageStateName ?? null,
      cdpEndpoint: this.config.cdpEndpoint ?? null,
      allowRemoteCdp: Boolean(this.config.allowRemoteCdp),
      headless: this.config.headless,
      sharedBrowserContext: this.config.sharedBrowserContext,
      readOnlyMode: this.config.readOnlyMode,
      blockInternalUrls: this.config.blockInternalUrls,
      blockedDomains: this.config.blockedDomains,
      allowedDomains: this.config.allowedDomains,
      blockAdsAndTrackers: false,
      blockHeavyResourcesInTextMode: false,
      adBlockBypassDomains: [],
      approvalEnabled: this.config.approvalEnabled,
      approvalTools: this.config.approvalTools,
      approvalTimeoutMs: this.config.approvalTimeoutMs,
      autoRestartPlaywright: this.config.autoRestartPlaywright,
      auditRetentionDays: this.config.auditRetentionDays,
      screenshotOptimize: this.config.screenshotOptimize,
      stripHiddenText: true,
      screenshotFormat: this.config.screenshotFormat,
      screenshotMaxWidth: this.config.screenshotMaxWidth,
      screenshotQuality: this.config.screenshotQuality,
      sessionRecovery: this.config.sessionRecovery,
      trayEnabled: this.config.trayEnabled,
      notifyEnabled: this.config.notifyEnabled,
      webhooks: this.config.webhooks,
      autoOpenDashboard: this.config.autoOpenDashboard,
      dashboardLanEnabled: this.config.dashboardLanEnabled,
      dashboardLanAllowlist: this.config.dashboardLanAllowlist,
      agentEnabled: this.config.agentEnabled,
      agentProvider: this.config.agentProvider,
      agentModel: this.config.agentModel,
      agentMaxSteps: this.config.agentMaxSteps,
      agentTimeoutMs: this.config.agentTimeoutMs,
      agentLlmTimeoutMs: this.config.agentLlmTimeoutMs,
      agentVisionFallback: this.config.agentVisionFallback,
      humanizeMode: this.config.humanizeMode,
      agentFallbackEnabled: this.config.agentFallbackEnabled,
      agentDisabledProviders: this.config.agentDisabledProviders,
      agentLocalModels: this.config.agentLocalModels,
      agentLocalFallbackOrder: this.config.agentLocalFallbackOrder,
      agentCloudFallbackOrder: this.config.agentCloudFallbackOrder,
      agentCustomLocalUrl: this.config.agentCustomLocalUrl,
      agentCustomLocalModel: this.config.agentCustomLocalModel,
      agentCustomCloudUrl: this.config.agentCustomCloudUrl,
      agentCustomCloudModel: this.config.agentCustomCloudModel,
      agentOpenRouterModel: this.config.agentOpenRouterModel,
      agentOpenAiModel: this.config.agentOpenAiModel,
      agentGoogleAiModel: this.config.agentGoogleAiModel,
      agentVertexProject: this.config.agentVertexProject,
      agentVertexLocation: this.config.agentVertexLocation,
      agentVertexModel: this.config.agentVertexModel,
      agentAnthropicModel: this.config.agentAnthropicModel,
      agentSecrets: this.config.agentSecrets,
      playwrightIgnoreRoots: this.config.playwrightIgnoreRoots,
      playwrightNavigationTimeoutMs: this.config.playwrightNavigationTimeoutMs,
      playwrightActionTimeoutMs: this.config.playwrightActionTimeoutMs,
      playwrightSettleTimeoutMs: this.config.playwrightSettleTimeoutMs,
      playwrightCaps: this.config.playwrightCaps,
      playwrightViewportSize: this.config.playwrightViewportSize,
      playwrightConsoleLevel: this.config.playwrightConsoleLevel,
      playwrightRedactUrlParams: this.config.playwrightRedactUrlParams,
      playwrightBlockServiceWorkers: this.config.playwrightBlockServiceWorkers,
      playwrightBackground: this.config.playwrightBackground,
      playwrightNoTabGroup: this.config.playwrightNoTabGroup,
      playwrightExtensionToken: this.config.playwrightExtensionToken,
      playwrightOutputDir: this.config.playwrightOutputDir,
      dashboardCollapsedSections: this.config.dashboardCollapsedSections,
      dashboardAdvancedMode: Boolean(this.config.dashboardAdvancedMode),
      dashboardSetupDismissed: this.config.dashboardSetupDismissed,
      dashboardSetupDismissedPages: this.config.dashboardSetupDismissedPages,
      dashboardSetupSteps: this.config.dashboardSetupSteps,
      updateCheckEnabled: this.config.updateCheckEnabled,
      autoUpdateEnabled: this.config.autoUpdateEnabled,
      dismissedUpdateVersion: null,
    });

    this.llmSecretsStore = new LlmSecretsStore(this.settingsStore);
    this.recipeStore = new RecipeStore(this.config.recipesFile);
    this.keyringStore = new KeyringStore(this.config.keysFile);
    this.rateLimiter = new RateLimiter({
      maxFailures: this.config.rateLimitMaxFailures,
      windowMs: this.config.rateLimitWindowMs,
      lockoutMs: this.config.rateLimitLockoutMs,
    });
    this.registry = new ServiceRegistry();
    this.oauthServer = new OAuthServer({
      oauthFile: this.config.oauthFile,
      keyring: this.keyringStore,
      rateLimiter: this.rateLimiter,
      getAvailableScopes: () => {
        /** @type {string[]} */
        const scopes = [];
        for (const svc of this.registry.list()) {
          if (svc.getStatus().enabled) {
            scopes.push(...svc.scopes);
          }
        }
        return scopes.length > 0
          ? scopes
          : ['browser:read', 'browser:write', 'folder:read', 'folder:write', 'folder:shell'];
      },
      onPendingAuthCreated: (pending) => {
        this.notifier.notify(
          `oauth_${pending.requestId}`,
          'OAuth Authorization Request',
          `${pending.clientName} requests access (code ${pending.userCode}). Open Dashboard to approve.`
        );
        this._scheduleStateBroadcast();
      },
    });
    this.trayManager = new TrayManager({ log: (msg) => this._log(msg) });
    this.auditLog = new AuditLog({
      maxEntries: 500,
      logDir: this.config.logsDir,
      retentionDays: this.config.auditRetentionDays,
      sqlite: true,
    });
    this.approvalQueue = new ApprovalQueue();
    this.screenshotGallery = new ScreenshotGallery(10);
    this.telemetry = new TelemetryTracker(400);
    this.notifier = new DesktopNotifier({ enabled: this.config.notifyEnabled });
    this.webhookNotifier = new WebhookNotifier({
      settings: this.settingsStore.get().webhooks,
      log: (msg) => this._log(msg),
    });

    const getPolicy = () => {
      const s = this.settingsStore.getReadOnly();
      return {
        readOnlyMode: Boolean(s.services?.browser?.readOnly || s.readOnlyMode),
        blockInternalUrls: s.blockInternalUrls,
        blockedDomains: s.blockedDomains,
        allowedDomains: s.allowedDomains,
        blockAdsAndTrackers: Boolean(s.blockAdsAndTrackers),
        blockHeavyResourcesInTextMode: Boolean(s.blockHeavyResourcesInTextMode),
        adBlockBypassDomains: s.adBlockBypassDomains ?? [],
        approvalEnabled: s.approvalEnabled,
        approvalTools: s.approvalTools,
        disabledTools: s.services?.browser?.disabledTools ?? [],
        uploadAllowlistDirs: s.services?.browser?.uploadAllowlistDirs ?? [],
        capabilities: s.services?.browser?.capabilities ?? {
          inspect: true,
          interact: true,
          eval: false,
          storageWrite: false,
          upload: false,
          allTabs: false,
        },
      };
    };

    const getScreenshotOptions = () => {
      const s = this.settingsStore.getReadOnly();
      return {
        enabled: s.screenshotOptimize,
        format: s.screenshotFormat,
        maxWidth: s.screenshotMaxWidth,
        quality: s.screenshotQuality,
      };
    };

    this.llmRouter = new LlmProviderRouter({
      getSettings: () => this.settingsStore.getReadOnly(),
      secretsStore: this.llmSecretsStore,
      fetchFn: options.llmFetchFn,
    });
    /** @type {import('./operator-assistant.js').OperatorAssistant | null} */
    this.operatorAssistant = null;

    this.browserAgent = new BrowserTaskAgent({
      llmRouter: this.llmRouter,
      getSettings: () => this.settingsStore.getReadOnly(),
      getPolicy,
      getApprovalTimeoutMs: () => this.settingsStore.getReadOnly().approvalTimeoutMs,
      getScreenshotOptions,
      getPlaywrightOutputDir: () => this.playwright.options.playwrightOutputDir || this.config.playwrightOutputDir,
      approvalQueue: this.approvalQueue,
      auditLog: this.auditLog,
      screenshotGallery: this.screenshotGallery,
      telemetry: this.telemetry,
      recipeStore: this.recipeStore,
      getBlockedRequestStats: () => this.playwright.getBlockedRequestStats(),
      getHeadlessCdpEndpoint: () => this.playwright.getHeadlessCdpEndpoint(),
      withTextMode: (fn) => this.playwright.withTextMode(fn),
      executeHeadlessCdpExtract: (opts) => this.playwright.executeHeadlessCdpExtract(opts),
      isPaused: /** @returns {boolean} */ () => (this.proxy ? this.proxy.isPaused() : false),
    });

    this.playwright =
      options.playwrightManager ??
      new PlaywrightManager({
        port: this.config.playwrightPort,
        browserMode: this.config.browserMode,
        browserEngine: this.config.browserEngine,
        cdpEndpoint: this.config.cdpEndpoint,
        allowRemoteCdp: this.config.allowRemoteCdp,
        headlessCdpEndpoint: this.settingsStore.getReadOnly().headlessCdpEndpoint ?? null,
        maxSessions: this.settingsStore.getReadOnly().services?.browser?.maxSessions,
        blockInternalUrls: Boolean(this.settingsStore.getReadOnly().blockInternalUrls),
        getPolicy,
        stealthPreset: this.config.stealthPreset,
        storageStatePath: this.config.storageStateName
          ? resolveStorageStatePath(
              this.config.dataDir,
              this.config.browserEngine ?? 'chrome',
              this.config.storageStateName
            )
          : null,
        profileDir:
          (this.config.browserProfileName ?? 'default') !== 'default'
            ? resolveNamedProfileDir(
                this.config.dataDir,
                this.config.browserEngine ?? 'chrome',
                this.config.browserProfileName
              )
            : this.config.profileDir,
        headless: this.config.headless,
        sharedBrowserContext: this.config.sharedBrowserContext,
        startupTimeoutMs: this.config.playwrightStartupTimeoutMs,
        playwrightCmd: this.config.playwrightCmd,
        playwrightExtraArgs: this.config.playwrightExtraArgs,
        playwrightIgnoreRoots: this.config.playwrightIgnoreRoots,
        playwrightNavigationTimeoutMs: this.config.playwrightNavigationTimeoutMs,
        playwrightActionTimeoutMs: this.config.playwrightActionTimeoutMs,
        playwrightSettleTimeoutMs: this.config.playwrightSettleTimeoutMs,
        playwrightCaps: this.config.playwrightCaps,
        playwrightViewportSize: this.config.playwrightViewportSize,
        playwrightConsoleLevel: this.config.playwrightConsoleLevel,
        playwrightRedactUrlParams: this.config.playwrightRedactUrlParams,
        playwrightBlockServiceWorkers: this.config.playwrightBlockServiceWorkers,
        playwrightBackground: this.config.playwrightBackground,
        playwrightNoTabGroup: this.config.playwrightNoTabGroup,
        playwrightExtensionToken: this.config.playwrightExtensionToken,
        playwrightOutputDir: this.config.playwrightOutputDir,
        autoRestart: this.config.autoRestartPlaywright,
        getActiveToken: () => (this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : ''),
      });

    this.tailscale =
      options.tailscaleManager ??
      new TailscaleManager({
        tailscaleBin: this.config.tailscaleBin,
        proxyPort: this.config.proxyPort,
      });

    this.cloudflare = new CloudflareManager({
      proxyPort: this.config.proxyPort,
      binDir: this.config.binDir,
    });

    this.tunnelManager = new TunnelManager({
      tailscale: this.tailscale,
      cloudflare: this.cloudflare,
      initialProvider: this.config.funnelEnabled ? 'tailscale' : 'none',
      healthIntervalMs: this.config.tunnelHealthIntervalMs,
      maxConsecutiveFailures: this.config.tunnelMaxConsecutiveFailures,
    });

    this.tunnelManager.on('recovery', async ({ oldUrl, newUrl, manual }) => {
      this._log(
        `[tunnel] Quick Tunnel ${manual ? 'regenerated' : 'auto-recovered'}: ${oldUrl ?? 'none'} -> ${newUrl ?? 'none'}`
      );
      this.notifier.notify(
        'tunnel_recovery',
        manual ? 'Quick Tunnel Regenerated' : 'Quick Tunnel Recovered',
        newUrl ? `Active URL: ${newUrl}` : 'Quick tunnel restarted.'
      );
      this.auditLog.record(
        {
          clientIp: '127.0.0.1',
          httpMethod: 'INTERNAL',
          transport: 'tunnel',
          path: '/tunnel/recovery',
          rpcMethod: null,
          toolName: null,
          argsSummary: null,
          statusCode: 200,
          durationMs: 0,
          outcome: 'allowed',
          note: manual
            ? `Quick tunnel regenerated (${newUrl ?? 'none'})`
            : `Quick tunnel auto-recovered (${newUrl ?? 'none'})`,
        },
        this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
      );
      try {
        if (this.dashboard && this.dashboard._sseClients.size > 0)
          this.dashboard.broadcastState(await this.getStatusSnapshot(false, false));
      } catch {
        // Ignore broadcast errors during startup/shutdown.
      }
    });

    this.tunnelManager.on('health', async () => {
      try {
        if (this.dashboard && this.dashboard._sseClients.size > 0)
          this.dashboard.broadcastState(await this.getStatusSnapshot(false, false));
      } catch {
        // Ignore broadcast errors during startup/shutdown.
      }
    });

    this.tunnelManager.on('recovery-failed', ({ error, attempt }) => {
      this._log(`[tunnel] Quick Tunnel recovery attempt ${attempt + 1} failed: ${error}`);
      this.notifier.notify('tunnel_recovery_failed', 'Quick Tunnel Recovery Failed', error);
      this.webhookNotifier.notify(
        'tunnel_failed',
        'tunnel_recovery_failed',
        'Quick Tunnel Recovery Failed',
        `Attempt #${attempt + 1} failed: ${error}`
      );
      this.auditLog.record(
        {
          clientIp: '127.0.0.1',
          httpMethod: 'INTERNAL',
          transport: 'tunnel',
          path: '/tunnel/recovery',
          rpcMethod: null,
          toolName: null,
          argsSummary: null,
          statusCode: 503,
          durationMs: 0,
          outcome: 'error',
          note: `Quick tunnel recovery failed: ${error}`,
        },
        this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
      );
    });

    /**
     * Substitutes `{{placeholder}}` templates in recipe step arguments and match specs.
     *
     * @param {unknown} value
     * @param {Record<string, unknown>} params
     * @returns {unknown}
     */
    const substituteRecipeParams = (value, params) => {
      if (typeof value === 'string') {
        return value.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (match, key) =>
          Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match
        );
      }
      if (Array.isArray(value)) {
        return value.map((item) => substituteRecipeParams(item, params));
      }
      if (value && typeof value === 'object') {
        /** @type {Record<string, unknown>} */
        const out = {};
        for (const [k, v] of Object.entries(value)) {
          out[k] = substituteRecipeParams(v, params);
        }
        return out;
      }
      return value;
    };

    /**
     * Opens a short-lived loopback MCP session against upstream `@playwright/mcp`
     * for live storage-state capture and semantic recipe replay.
     *
     * @param {AbortSignal} signal
     * @returns {Promise<(rpcPayload: Record<string, unknown>) => Promise<Record<string, unknown>>>}
     */
    const openUpstreamBrowserSession = async (signal) => {
      const timeoutMs = Math.max(60_000, this.settingsStore.getReadOnly().playwrightNavigationTimeoutMs + 30_000);
      const initBuf = Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'local-mcp-orchestrator', version: cachedOrchestratorPkgVersion },
          },
        }),
        'utf8'
      );
      const initResp = await this.proxy._internalUpstreamPost(
        initBuf,
        {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        { signal, timeoutMs }
      );
      const rawSid = initResp.headers['mcp-session-id'];
      const sid = Array.isArray(rawSid) ? rawSid[0] : rawSid;
      /** @type {import('node:http').OutgoingHttpHeaders} */
      const baseHeaders = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (sid) {
        baseHeaders['mcp-session-id'] = sid;
        const notifBuf = Buffer.from(
          JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
          'utf8'
        );
        await this.proxy._internalUpstreamPost(notifBuf, baseHeaders, { signal, timeoutMs }).catch(() => {});
      }
      return async (rpcPayload) => {
        const resp = await this.proxy._internalUpstreamPost(
          Buffer.from(JSON.stringify(rpcPayload), 'utf8'),
          baseHeaders,
          { signal, timeoutMs }
        );
        return this.proxy._parseMcpRpcResponse(resp.body, String(resp.headers['content-type'] ?? 'application/json'));
      };
    };

    /** @type {AuthProxyServer} */
    this.proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort: this.config.playwrightPort,
      getActiveToken: () => (this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : ''),
      getDashboardPort: () => this.dashboard.getPort(),
      getPlaywrightOutputDir: () => this.playwright.options.playwrightOutputDir || this.config.playwrightOutputDir,
      getBrowserCapabilities: () => this.playwright.getSnapshot().capabilities,
      getNavigationTimeoutMs: () => this.settingsStore.getReadOnly().playwrightNavigationTimeoutMs,
      isStripHiddenTextEnabled: () => this.settingsStore.getReadOnly().stripHiddenText !== false,
      rateLimiter: this.rateLimiter,
      auditLog: this.auditLog,
      approvalQueue: this.approvalQueue,
      screenshotGallery: this.screenshotGallery,
      telemetry: this.telemetry,
      llmRouter: this.llmRouter,
      browserAgent: this.browserAgent,
      dataDir: this.config.dataDir,
      getBrowserEngine: () => this.settingsStore.getReadOnly().browserEngine || 'chrome',
      getBrowserMode: () => this.settingsStore.getReadOnly().browserMode || 'extension',
      getRecipeStore: () => this.recipeStore,
      sessionRegistry: this.playwright.sessionRegistry,
      getHeadlessCdpEndpoint: () => this.playwright.getHeadlessCdpEndpoint(),
      onApplyStorageState: async (name) => {
        await this.applySettings({ storageStateName: name });
        return true;
      },
      onCaptureStorageState: async () => {
        if (this.playwright.getSnapshot().status !== 'running') {
          throw new Error('Cannot capture live browser storage state: Playwright MCP is not running.');
        }
        const signal = AbortSignal.timeout(30_000);
        const upstreamCall = await openUpstreamBrowserSession(signal);
        const rpcResp = await upstreamCall({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'browser_evaluate',
            arguments: {
              function:
                '() => ({ origin: location.origin, cookie: document.cookie, localStorage: Object.entries(localStorage).map(([name, value]) => ({ name, value })) })',
            },
          },
        });
        const rpcErr = /** @type {any} */ (rpcResp)?.error;
        if (rpcErr) {
          throw new Error(`browser_evaluate failed: ${rpcErr.message || String(rpcErr)}`);
        }
        const rpcResult = /** @type {any} */ (rpcResp)?.result;
        if (rpcResult?.isError) {
          const errText = Array.isArray(rpcResult.content)
            ? rpcResult.content
                .map((/** @type {any} */ c) => c?.text || '')
                .join('\n')
                .trim()
            : 'browser_evaluate returned an error.';
          throw new Error(`Cannot capture live browser storage state: ${errText}`);
        }
        const text = Array.isArray(rpcResult?.content)
          ? rpcResult.content.map((/** @type {any} */ c) => (c?.type === 'text' ? c.text : '')).join('\n')
          : '';
        const resultHeading = text.match(/###\s*Result\s*\r?\n([\s\S]*?)(?=\r?\n###\s|$)/i);
        const resultText = (resultHeading ? resultHeading[1] : text).trim();
        const jsonMatch = /\{[\s\S]*\}/.exec(resultText);
        if (!jsonMatch) {
          throw new Error('Cannot capture live browser storage state: unparseable browser_evaluate output.');
        }
        const parsed =
          /** @type {{ origin?: string, cookie?: string, localStorage?: Array<{ name: string, value: string }> }} */ (
            JSON.parse(jsonMatch[0])
          );
        const origin = typeof parsed.origin === 'string' && parsed.origin !== 'null' ? parsed.origin : '';
        /** @type {Array<{ name: string, value: string, domain: string, path: string }>} */
        const cookies = [];
        if (origin && typeof parsed.cookie === 'string' && parsed.cookie.trim()) {
          let domain;
          try {
            domain = new URL(origin).hostname;
          } catch {
            domain = '';
          }
          if (domain) {
            for (const pair of parsed.cookie.split(';')) {
              const eq = pair.indexOf('=');
              if (eq === -1) continue;
              const cookieName = pair.slice(0, eq).trim();
              const cookieValue = pair.slice(eq + 1).trim();
              if (cookieName) {
                cookies.push({ name: cookieName, value: cookieValue, domain, path: '/' });
              }
            }
          }
        }
        const localStorageItems = Array.isArray(parsed.localStorage)
          ? parsed.localStorage.filter(
              (item) => item && typeof item.name === 'string' && typeof item.value === 'string'
            )
          : [];
        const origins = origin && localStorageItems.length > 0 ? [{ origin, localStorage: localStorageItems }] : [];
        return { cookies, origins };
      },
      onRunRecipe: async (recipe, params) => {
        if (this.playwright.getSnapshot().status !== 'running') {
          throw new Error('Cannot run browser recipe: Playwright MCP is not running.');
        }
        const timeoutMs = Math.max(60_000, this.settingsStore.getReadOnly().playwrightNavigationTimeoutMs + 30_000);
        const signal = AbortSignal.timeout(timeoutMs);
        const upstreamCall = await openUpstreamBrowserSession(signal);
        const steps = recipe.steps.map((step) => ({
          ...step,
          arguments: /** @type {Record<string, unknown>} */ (substituteRecipeParams(step.arguments ?? {}, params)),
          ...(step.match
            ? {
                match: /** @type {import('../local-browser/aria-resolver.js').AriaMatchSpec} */ (
                  substituteRecipeParams(step.match, params)
                ),
              }
            : {}),
        }));
        const res = await this.browserAgent.runBatchSteps({
          args: { steps, stopOnError: true, taskDescription: recipe.taskNormalized },
          clientIp: '127.0.0.1',
          activeToken: this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '',
          upstreamCall,
          signal,
        });
        if (res.isError) {
          const msg = res.content
            .map((c) => (c.type === 'text' ? c.text : ''))
            .filter(Boolean)
            .join('\n')
            .trim();
          throw new Error(msg || `Recipe "${recipe.key}" failed.`);
        }
        return res.structuredContent ?? { ok: true, content: res.content };
      },
      onSelfHealRecipe: async (recipe, error, params) => {
        if (this.playwright.getSnapshot().status !== 'running') {
          throw new Error('Cannot self-heal browser recipe: Playwright MCP is not running.');
        }
        const timeoutMs = Math.max(60_000, this.settingsStore.getReadOnly().playwrightNavigationTimeoutMs + 30_000);
        const signal = AbortSignal.timeout(timeoutMs);
        const upstreamCall = await openUpstreamBrowserSession(signal);
        return await this.browserAgent.healFailedRecipeStep({
          recipe,
          errorMessage: error.message,
          params,
          clientIp: '127.0.0.1',
          activeToken: this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '',
          upstreamCall,
          signal,
        });
      },
      isAgentEnabled: () => resolveTaskAgentSettings(this.settingsStore.getReadOnly(), 'browser').enabled,
      getPolicy,
      isGlobalReadOnly: () => Boolean(this.settingsStore.getReadOnly().readOnlyMode),
      onDecideApproval: async (id, approved, reason) => {
        const found = this.approvalQueue.decide(id, approved, reason);
        if (found) {
          this._scheduleStateBroadcast();
        }
        return found;
      },
      onSetReadOnly: async (readOnly, scope = 'browser') => {
        const patch = scope === 'global' ? { readOnlyMode: readOnly } : { services: { browser: { readOnly } } };
        await this.applySettings(patch);
        this.gateway.getUnifiedMcp().notifyToolsListChanged();
        this._scheduleStateBroadcast();
        const s = this.settingsStore.get();
        return {
          readOnlyMode: Boolean(s.readOnlyMode || s.services?.browser?.readOnly),
          globalReadOnly: Boolean(s.readOnlyMode),
        };
      },
      getApprovalTimeoutMs: () => this.settingsStore.getReadOnly().approvalTimeoutMs,
      getScreenshotOptions,
      isSessionRecoveryEnabled: () => this.settingsStore.getReadOnly().sessionRecovery,
      onPauseChange: () => {
        if (this.proxy?.isPaused()) {
          void this.agentsService?.cancelAllRuns?.();
          void this.automationService?.getWorkflowRunner?.()?.cancelAll?.();
        }
        this._syncTray();
        this._scheduleStateBroadcast();
      },
      onRateLimitLockout: (ip, retryAfterSec) => {
        this.notifier.notify(
          'rate_limit',
          'IP Rate-Limited',
          `Locked out ${ip} for ${retryAfterSec}s after failed auths.`
        );
      },
    });

    const initialSettings = this.settingsStore.get();
    /** @type {LocalBrowserService} */
    this.browserService = /** @type {any} */ (null);
    /** @type {LocalFolderService} */
    this.folderService = /** @type {any} */ (null);
    this.elevatedHelper = new ElevatedHelper();
    this.elevatedHelper.on('stopped', () => {
      let changed = false;
      if (this.desktopService?.allowElevated) {
        this.desktopService.allowElevated = false;
        void this.desktopService.inputAdapter?.abortAll?.().catch(() => {});
        changed = true;
      }
      if (this.terminalService?.allowElevated) {
        this.terminalService.allowElevated = false;
        void this.terminalService.pty?.killElevatedSessions?.().catch(() => {});
        changed = true;
      }
      if (changed) {
        this._scheduleStateBroadcast();
      }
    });
    /** @type {LocalTerminalService} */
    this.terminalService = /** @type {any} */ (null);
    /** @type {MeshCentralManager | null} */
    this._meshcentralManagerOption = options.meshcentralManager ?? null;
    /** @type {MeshCentralManager} */
    this.meshcentral = /** @type {any} */ (options.meshcentralManager ?? null);
    /** @type {Promise<MeshCentralManager> | null} */
    this._meshcentralLoadPromise = null;
    /** @type {LocalDesktopService} */
    this.desktopService = /** @type {any} */ (null);
    /** @type {MdmManager | null} */
    this._mdmManagerOption = options.mdmManager ?? null;
    /** @type {MdmManager} */
    this.mdmManager = /** @type {any} */ (options.mdmManager ?? null);
    /** @type {Promise<MdmManager> | null} */
    this._mdmLoadPromise = null;
    /** @type {Promise<Record<string, unknown>> | null} */
    this._mdmInstallPromise = null;
    /** @type {Promise<unknown> | null} */
    this._downloadOpPromise = null;
    /** @type {Promise<unknown> | null} */
    this._desktopOpPromise = null;
    /** @type {LocalDownloadService} */
    this.downloadService = /** @type {any} */ (null);
    /** @type {AuthCooldownTracker} */
    this.authCooldown = new AuthCooldownTracker({
      cooldownMs: initialSettings.authCooldownMs,
      onCooldownTriggered: (entry) => {
        this.auditLog.record({
          clientIp: '127.0.0.1',
          httpMethod: 'INTERNAL',
          transport: 'internal',
          path: `/${entry.serviceId}/auth-cooldown`,
          rpcMethod: 'auth_cooldown_triggered',
          toolName: `${entry.serviceId}:auth_cooldown`,
          argsSummary: `targetId=${entry.targetId}`,
          statusCode: 429,
          durationMs: 0,
          outcome: 'denied',
          note: `Paused target "${entry.targetId}" until ${entry.expiresAt}: ${entry.reason}`,
        });
      },
    });
    /** @type {LocalConnectorService} */
    this.connectorService = /** @type {any} */ (null);
    /** @type {LocalDbService} */
    this.dbService = /** @type {any} */ (null);
    /** @type {LocalSshService} */
    this.sshService = /** @type {any} */ (null);
    /** @type {LocalAutomationService} */
    this.automationService = /** @type {any} */ (null);
    /** @type {any} */
    this.agentsService = /** @type {any} */ (null);
    /** @type {Map<string, Promise<import('./service-plugin.js').McpServicePlugin>>} */
    this._serviceLoadPromises = new Map();

    /** @type {GatewayServer} */
    this.gateway = new GatewayServer({
      host: '127.0.0.1',
      port: this.config.proxyPort,
      registry: this.registry,
      keyring: this.keyringStore,
      oauth: this.oauthServer,
      rateLimiter: this.rateLimiter,
      auditLog: this.auditLog,
      getExtraRedactSecrets: () => [
        ...(this.connectorService?.getRedactSecrets() ?? []),
        ...(this.dbService?.getRedactSecrets() ?? []),
      ],
      isPaused: () => this.proxy.isPaused(),
      getPublicBaseUrl: () => this._getPublicBaseUrl(),
      isOpenApiEnabled: (serviceId) => {
        const services = /** @type {Record<string, { enableOpenApi?: boolean } | undefined>} */ (
          this.settingsStore.get().services
        );
        return Boolean(services?.[serviceId]?.enableOpenApi);
      },
      onRateLimitLockout: (ip, retryAfterSec) => {
        this.notifier.notify(
          'rate_limit',
          'IP Rate-Limited',
          `Locked out ${ip} for ${retryAfterSec}s after failed auths.`
        );
      },
      operatorController: {
        getOperatorStatus: async () => {
          const s = this.settingsStore.getPublic();
          const dashPort = this.dashboard?.getPort() || this.config.dashboardPort;
          return {
            paused: this.proxy.isPaused(),
            readOnlyMode: Boolean(s.readOnlyMode),
            humanizeMode: s.humanizeMode,
            blockInternalUrls: Boolean(s.blockInternalUrls),
            approvalTimeoutMs: s.approvalTimeoutMs,
            dashboardUrl: `http://127.0.0.1:${dashPort}`,
            services: this._getServiceStatuses(),
            pendingApprovals: this.approvalQueue.getPending(),
            approvalGrants: this.approvalQueue.listGrants(),
          };
        },
        decideApproval: async (id, approved, reason, grantOptions) => {
          const found = this.approvalQueue.decide(id, approved, reason, grantOptions);
          if (found) {
            this._scheduleStateBroadcast();
          }
          return { found };
        },
        revokeApprovalGrant: async (grantId) => {
          const found = this.approvalQueue.revokeGrant(grantId);
          if (found) {
            this._scheduleStateBroadcast();
          }
          return { found };
        },
        revokeAllApprovalGrants: async (reason) => {
          const revoked = this.approvalQueue.revokeAllGrants(reason);
          if (revoked > 0) {
            this._scheduleStateBroadcast();
          }
          return { revoked };
        },
        updateSettings: async (patch) => {
          await this.applySettings(patch);
          this._scheduleStateBroadcast();
          const s = this.settingsStore.getPublic();
          return {
            readOnlyMode: Boolean(s.readOnlyMode),
            humanizeMode: s.humanizeMode,
            blockInternalUrls: Boolean(s.blockInternalUrls),
            approvalTimeoutMs: s.approvalTimeoutMs,
            services: this._getServiceStatuses(),
          };
        },
        setServiceEnabled: async (serviceId, enabled) => {
          const typedServiceId = /** @type {import('./service-catalog.js').ServiceId} */ (serviceId);
          if (!SERVICE_IDS.includes(typedServiceId)) {
            throw new Error(`Unknown service "${serviceId}".`);
          }
          await this.applySettings({ services: { [typedServiceId]: { enabled } } });
          const svc = this.registry.get(typedServiceId) ?? (enabled ? await this.ensureService(typedServiceId) : null);
          this.gateway.getUnifiedMcp().clearBridgeSessions();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          this._scheduleStateBroadcast();
          return {
            id: serviceId,
            enabled,
            status: svc ? svc.getStatus() : { id: serviceId, enabled: Boolean(enabled), state: 'stopped' },
          };
        },
      },
    });

    /** @type {DashboardServer} */
    this.dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: this.config.dashboardPort,
      auditLog: this.auditLog,
      approvalQueue: this.approvalQueue,
      screenshotGallery: this.screenshotGallery,
      registry: this.registry,
      controller: createDashboardController(this),
    });

    this._funnelOwned = false;
    this._startedAt = '';
    this._stopping = false;
    /** @type {import('./self-repair.js').DiagnosticEntry[]} */
    this._startupDiagnostics = [];
    /** @type {Promise<void> | null} */
    this._stopPromise = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._stateBroadcastTimer = null;
    this._packageRoot = path.dirname(path.dirname(CLI_SCRIPT_PATH));
    this._installMethod = detectInstallMethod(this._packageRoot);
    this.maintenanceManager = new MaintenanceManager({
      packageRoot: this._packageRoot,
      auditLog: this.auditLog,
      getMdmStatus: () => {
        const snap = this.mdmManager?.getSnapshot?.() ?? { installed: false, state: 'stopped', version: null };
        return {
          installed: Boolean(snap.installed),
          version: snap.version || null,
          detail: snap.installed
            ? `${snap.state === 'running' ? 'Running' : 'Installed'}${snap.version ? ` (v${snap.version})` : ''}`
            : 'Not installed',
          supported: true,
        };
      },
      installMdm: async ({ isLoopback }) => {
        const ctrl = /** @type {any} */ (this.dashboard)._controller;
        return ctrl.installMdmSidecar({ isLoopback });
      },
      updateMdmHelpers: async ({ isLoopback }) => {
        const ctrl = /** @type {any} */ (this.dashboard)._controller;
        return ctrl.updateMdmHelpers({ isLoopback });
      },
      getMeshAgentStatus: () => {
        const snap = this.meshcentral?.getSnapshot?.() ?? {
          enabled: false,
          state: 'stopped',
          port: null,
        };
        return {
          installed: Boolean(snap.state === 'running' || snap.enabled),
          version: null,
          detail:
            snap.state === 'running'
              ? `MeshCentral running${snap.port ? ` (port ${snap.port})` : ''}`
              : snap.enabled
                ? `MeshCentral ${snap.state}`
                : 'Remote Desktop disabled',
          supported: true,
        };
      },
      installMeshAgent: async ({ isLoopback }) => {
        const ctrl = /** @type {any} */ (this.dashboard)._controller;
        return ctrl.installRemoteDesktopAgent({ isLoopback });
      },
      getCloudflaredStatus: () => {
        const snap = this.cloudflare.getStatus();
        const binPath = snap.binaryPath || null;
        const installed = Boolean(binPath && path.isAbsolute(binPath) && existsSync(binPath));
        return { installed, binaryPath: installed ? binPath : null, active: snap.active };
      },
      installCloudflared: async ({ force } = {}) => {
        const binaryPath = await this.cloudflare.ensureBinary({ force: Boolean(force) });
        return { binaryPath };
      },
    });
    /** @type {import('./update-manager.js').UpdateCheckResult | null} */
    this._updateCheckResult = null;
    this._updateChecking = false;
    /** @type {Promise<Record<string, unknown>> | null} */
    this._updateCheckInFlight = null;
    this._updating = false;
    /** @type {import('./update-manager.js').LastUpdateError | null} */
    this._lastUpdateError = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    this._updateCheckTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._updateRetryTimer = null;

    this.playwright.on('state', () => {
      this._scheduleStateBroadcast();
    });
    this.playwright.on('restarting', (/** @type {{ attempt: number, delayMs: number }} */ info) => {
      this.notifier.notify('pw_restart', 'Playwright MCP Crashed', `Auto-restarting (attempt #${info.attempt})...`);
    });
    if (this.meshcentral) {
      this._bindMeshCentralListeners(this.meshcentral);
    }
    if (this.mdmManager) {
      this._bindMdmListeners(this.mdmManager);
    }
    this.approvalQueue.on('requested', (/** @type {import('./approval-queue.js').PendingApprovalSnapshot} */ item) => {
      this.notifier.notify(
        `approval_${item.id}`,
        'Tool Approval Required',
        `${item.toolName} requested from ${item.clientIp}. Open Dashboard to approve/deny.`
      );
      this.webhookNotifier.notify(
        'approval_requested',
        `approval_${item.id}`,
        'Tool Approval Required',
        `${item.toolName} (${item.scopeKey}) requested from ${item.clientIp}.`
      );
      this._scheduleStateBroadcast();
    });
    this.approvalQueue.on('resolved', () => {
      this._scheduleStateBroadcast();
    });
    this.approvalQueue.on('grant_created', () => {
      this._scheduleStateBroadcast();
    });
    this.approvalQueue.on('grant_revoked', () => {
      this._scheduleStateBroadcast();
    });
    this.approvalQueue.on('grants_cleared', () => {
      this._scheduleStateBroadcast();
    });
    this.approvalQueue.on(
      'grant_used',
      (
        /** @type {import('./approval-queue.js').ApprovalGrantSnapshot & { clientIp?: string, argsSummary?: string | null }} */ info
      ) => {
        this.auditLog.record(
          {
            clientIp: info.clientIp || 'mcp',
            httpMethod: 'POST',
            transport: 'mcp',
            path: '/mcp',
            rpcMethod: 'tools/call',
            toolName: info.toolName,
            argsSummary: info.argsSummary ?? null,
            statusCode: 200,
            durationMs: 0,
            outcome: 'allowed',
            note: `Auto-approved by grant ${info.id} (${info.scopeKey})`,
          },
          this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
        );
        this._scheduleStateBroadcast();
      }
    );

    this.auditLog.on('entry', (/** @type {import('./audit-log.js').AuditEntry} */ entry) => {
      const label = entry.toolName
        ? `${entry.rpcMethod}:${entry.toolName}`
        : entry.rpcMethod || `${entry.httpMethod} ${entry.path}`;
      this._log(
        `[audit] ${entry.outcome.toUpperCase()} ${entry.statusCode} ${entry.clientIp} ${entry.transport} ${label} (${entry.durationMs}ms)`
      );
      this._scheduleStateBroadcast();
    });
  }

  /**
   * Persists a partial or imported UserSettings patch and synchronizes all runtime subsystems
   * (Playwright, Local Folder, Local Browser, Tunnel, Notifier, Tray, LLM Router, Audit Log).
   *
   * @param {Record<string, unknown>} patch
   * @returns {Promise<Record<string, unknown>>}
   */
  async applySettings(patch) {
    /** @type {Promise<unknown>} */
    const prev = this._applySettingsChain ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._applySettingsSerialized(patch));
    /** @type {Promise<unknown>} */
    this._applySettingsChain = run;
    return run;
  }

  /**
   * Serialised implementation of `applySettings`.
   *
   * @param {Record<string, unknown>} patch
   * @returns {Promise<Record<string, unknown>>}
   */
  async _applySettingsSerialized(patch) {
    const prevSettings = this.settingsStore.getReadOnly();
    const prevNeedsEgress = Boolean(
      prevSettings.blockInternalUrls || prevSettings.blockAdsAndTrackers || prevSettings.blockHeavyResourcesInTextMode
    );
    const updated = await this.settingsStore.update(patch);
    const nextNeedsEgress = Boolean(
      updated.blockInternalUrls || updated.blockAdsAndTrackers || updated.blockHeavyResourcesInTextMode
    );

    this.playwright.setAutoRestart(updated.autoRestartPlaywright);
    const pwOptsChanged =
      prevNeedsEgress !== nextNeedsEgress ||
      this.playwright.options.browserMode !== updated.browserMode ||
      (this.playwright.options.browserEngine ?? 'chrome') !== updated.browserEngine ||
      (this.playwright.options.cdpEndpoint ?? null) !== updated.cdpEndpoint ||
      Boolean(this.playwright.options.allowRemoteCdp) !== updated.allowRemoteCdp ||
      Boolean(this.playwright.options.blockInternalUrls) !== Boolean(updated.blockInternalUrls) ||
      (this.playwright.options.stealthPreset ?? 'standard') !== updated.stealthPreset ||
      ((updated.browserProfileName ?? 'default') !== 'default'
        ? resolveNamedProfileDir(this.config.dataDir, updated.browserEngine, updated.browserProfileName)
        : this.config.profileDir) !== this.playwright.options.profileDir ||
      (updated.storageStateName
        ? resolveStorageStatePath(this.config.dataDir, updated.browserEngine, updated.storageStateName)
        : null) !== (this.playwright.options.storageStatePath ?? null) ||
      this.playwright.options.headless !== updated.headless ||
      this.playwright.options.sharedBrowserContext !== updated.sharedBrowserContext ||
      this.playwright.options.playwrightIgnoreRoots !== updated.playwrightIgnoreRoots ||
      this.playwright.options.playwrightNavigationTimeoutMs !== updated.playwrightNavigationTimeoutMs ||
      this.playwright.options.playwrightActionTimeoutMs !== updated.playwrightActionTimeoutMs ||
      this.playwright.options.playwrightSettleTimeoutMs !== updated.playwrightSettleTimeoutMs ||
      this.playwright.options.playwrightCaps !== updated.playwrightCaps ||
      this.playwright.options.playwrightViewportSize !== updated.playwrightViewportSize ||
      this.playwright.options.playwrightConsoleLevel !== updated.playwrightConsoleLevel ||
      this.playwright.options.playwrightRedactUrlParams !== updated.playwrightRedactUrlParams ||
      this.playwright.options.playwrightBlockServiceWorkers !== updated.playwrightBlockServiceWorkers ||
      this.playwright.options.playwrightBackground !== updated.playwrightBackground ||
      this.playwright.options.playwrightNoTabGroup !== updated.playwrightNoTabGroup ||
      (this.playwright.options.playwrightExtensionToken || '') !== updated.playwrightExtensionToken ||
      (updated.playwrightOutputDir || this.config.playwrightOutputDir) !== this.playwright.options.playwrightOutputDir;
    if (pwOptsChanged) {
      this.playwright.options.browserMode = updated.browserMode;
      this.playwright.options.browserEngine = updated.browserEngine;
      this.playwright.options.cdpEndpoint = updated.cdpEndpoint;
      this.playwright.options.allowRemoteCdp = updated.allowRemoteCdp;
      this.playwright.options.blockInternalUrls = Boolean(updated.blockInternalUrls);
      this.playwright.options.stealthPreset = updated.stealthPreset;
      this.playwright.options.profileDir =
        (updated.browserProfileName ?? 'default') !== 'default'
          ? resolveNamedProfileDir(this.config.dataDir, updated.browserEngine, updated.browserProfileName)
          : this.config.profileDir;
      this.playwright.options.storageStatePath = updated.storageStateName
        ? resolveStorageStatePath(this.config.dataDir, updated.browserEngine, updated.storageStateName)
        : null;
      this.playwright.options.headless = updated.headless;
      this.playwright.options.sharedBrowserContext = updated.sharedBrowserContext;
      this.playwright.options.playwrightIgnoreRoots = updated.playwrightIgnoreRoots;
      this.playwright.options.playwrightNavigationTimeoutMs = updated.playwrightNavigationTimeoutMs;
      this.playwright.options.playwrightActionTimeoutMs = updated.playwrightActionTimeoutMs;
      this.playwright.options.playwrightSettleTimeoutMs = updated.playwrightSettleTimeoutMs;
      this.playwright.options.playwrightCaps = updated.playwrightCaps;
      this.playwright.options.playwrightViewportSize = updated.playwrightViewportSize;
      this.playwright.options.playwrightConsoleLevel = updated.playwrightConsoleLevel;
      this.playwright.options.playwrightRedactUrlParams = updated.playwrightRedactUrlParams;
      this.playwright.options.playwrightBlockServiceWorkers = updated.playwrightBlockServiceWorkers;
      this.playwright.options.playwrightBackground = updated.playwrightBackground;
      this.playwright.options.playwrightNoTabGroup = updated.playwrightNoTabGroup;
      this.playwright.options.playwrightExtensionToken = updated.playwrightExtensionToken;
      this.playwright.options.playwrightOutputDir = updated.playwrightOutputDir || this.config.playwrightOutputDir;
      if (updated.services.browser.enabled) {
        this._log('[playwright] Browser options changed; restarting @playwright/mcp...');
        await this.playwright.restart();
      }
    }

    const patchObj = patch && typeof patch === 'object' ? patch : {};
    const patchKeys = Object.keys(patchObj);

    if (updated.readOnlyMode) {
      this.approvalQueue.revokeAllGrants('Global Read-Only mode enabled.');
      await this.desktopService?.inputAdapter?.abortAll?.().catch(() => {});
      this.desktopService?.hudController?.stop?.();
      await this.elevatedHelper.onGlobalReadOnly();
    }

    if ('services' in patchObj && patchObj.services && typeof patchObj.services === 'object') {
      const svcPatch = /** @type {Record<string, unknown>} */ (patchObj.services);

      if (updated.services.browser.enabled && !this.browserService) {
        await this.ensureService('browser');
      }
      if (this.browserService) {
        this.browserService.enabled = updated.services.browser.enabled;
        this.browserService.trayEnabled = updated.services.browser.trayEnabled;
        const browserWithProfile = /** @type {{ setToolsetProfile?: (profile: 'full' | 'compact') => void }} */ (
          /** @type {unknown} */ (this.browserService)
        );
        if (
          typeof updated.services.browser.toolsetProfile === 'string' &&
          typeof browserWithProfile.setToolsetProfile === 'function'
        ) {
          browserWithProfile.setToolsetProfile(
            updated.services.browser.toolsetProfile === 'compact' ? 'compact' : 'full'
          );
        }
        if (updated.services.browser.enabled && this.browserService.getStatus().state !== 'running') {
          await this.browserService.start().catch(() => {});
        } else if (!updated.services.browser.enabled && this.browserService.getStatus().state === 'running') {
          await this.browserService.stop().catch(() => {});
        }
      }

      if (updated.services.folder.enabled && !this.folderService) {
        await this.ensureService('folder');
      }
      if (this.folderService) {
        this.folderService.enabled = updated.services.folder.enabled;
        this.folderService.trayEnabled = updated.services.folder.trayEnabled;
        this.folderService.readOnly = updated.services.folder.readOnly;
        if (
          typeof updated.services.folder.toolsetProfile === 'string' &&
          typeof this.folderService.setToolsetProfile === 'function'
        ) {
          this.folderService.setToolsetProfile(
            updated.services.folder.toolsetProfile === 'compact' ? 'compact' : 'full'
          );
        }
        if (this.folderService.secretGuardEnabled !== updated.services.folder.secretGuardEnabled) {
          this.folderService.secretGuardEnabled = updated.services.folder.secretGuardEnabled;
          this.folderService.mountWatcher.invalidateMount();
        }
        this.folderService.shellEnabled = updated.services.folder.shellEnabled;
        this.folderService.disabledTools = new Set(updated.services.folder.disabledTools);

        const folderPatch =
          svcPatch.folder && typeof svcPatch.folder === 'object'
            ? /** @type {Record<string, unknown>} */ (svcPatch.folder)
            : null;
        if (folderPatch && Array.isArray(folderPatch.mounts)) {
          /** @type {import('./settings-store.js').FolderMountSetting[]} */
          const validMounts = [];
          for (const m of updated.services.folder.mounts) {
            const check = validateMountPathSafety(m.path);
            if (!check.safe) {
              this._log(`[folder] Skipped unsafe imported mount path: ${check.reason || m.path}`);
              continue;
            }
            try {
              if (statSync(check.resolvedPath).isDirectory()) {
                validMounts.push(m);
              }
            } catch {
              // Skip missing mount path during import.
            }
          }
          if (validMounts.length > 0 || updated.services.folder.mounts.length === 0) {
            for (const existing of this.folderService.mounts.listMounts()) {
              this.folderService.mounts.removeMount(existing.name);
            }
            for (const m of validMounts) {
              try {
                this.folderService.mounts.addMount(m.path, { readOnly: m.readOnly });
              } catch {
                // Skip missing or invalid mount path during import.
              }
            }
          } else {
            this._log('[folder] Imported mounts had no valid directories; keeping existing mounts.');
          }
          await this._persistFolderSettings();
        }
        if (folderPatch && Array.isArray(folderPatch.presets)) {
          this.folderService.presets = updated.services.folder.presets.map((p, idx) => ({
            id: `preset_${idx}_${p.name}`,
            name: p.name,
            command: p.command,
            args: p.args,
            ...(Array.isArray(p.steps) && p.steps.length > 1
              ? {
                  steps: p.steps.map((st) => ({
                    command: st.command,
                    args: [...st.args],
                    ...(st.label ? { label: st.label } : {}),
                    ...(st.continueOnError ? { continueOnError: true } : {}),
                  })),
                }
              : {}),
            ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
            mount: p.mountName ?? null,
          }));
        }
        if (updated.services.folder.enabled && this.folderService.getStatus().state !== 'running') {
          await this.folderService.start().catch(() => {});
        } else if (!updated.services.folder.enabled && this.folderService.getStatus().state === 'running') {
          await this.folderService.stop().catch(() => {});
        }
        this.folderService.notifyToolsListChanged();
      }

      if (updated.services.terminal.enabled && !this.terminalService) {
        await this.ensureService('terminal');
      }
      if (this.terminalService) {
        this.terminalService.enabled = updated.services.terminal.enabled;
        this.terminalService.trayEnabled = updated.services.terminal.trayEnabled;
        this.terminalService.readOnly = updated.services.terminal.readOnly;
        this.terminalService.approvalRequired = updated.services.terminal.approvalRequired;
        if (
          typeof updated.services.terminal.toolsetProfile === 'string' &&
          typeof this.terminalService.setToolsetProfile === 'function'
        ) {
          this.terminalService.setToolsetProfile(
            updated.services.terminal.toolsetProfile === 'compact' ? 'compact' : 'full'
          );
        }
        if (!updated.services.terminal.allowElevated && this.terminalService.allowElevated) {
          this.terminalService.allowElevated = false;
          await this.terminalService.pty.killElevatedSessions().catch(() => {});
          await this.elevatedHelper.disableForService('terminal').catch((err) => {
            this._log(
              `[elevated] Failed to disable terminal elevation: ${err instanceof Error ? err.message : String(err)}`
            );
          });
        }
        this.terminalService.disabledTools = new Set(updated.services.terminal.disabledTools);
        const terminalPatch =
          svcPatch.terminal && typeof svcPatch.terminal === 'object'
            ? /** @type {Record<string, unknown>} */ (svcPatch.terminal)
            : null;
        if (terminalPatch && Array.isArray(terminalPatch.presets)) {
          this.terminalService.presets = (updated.services.terminal.presets ?? []).map((p, idx) => ({
            id: `preset_${idx}_${p.name}`,
            name: p.name,
            command: p.command,
            args: [...(p.args ?? [])],
            ...(Array.isArray(p.steps) && p.steps.length > 1
              ? {
                  steps: p.steps.map((st) => ({
                    command: st.command,
                    args: [...st.args],
                    ...(st.label ? { label: st.label } : {}),
                    ...(st.continueOnError ? { continueOnError: true } : {}),
                  })),
                }
              : {}),
            ...(p.cwd ? { cwd: p.cwd } : {}),
            ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
          }));
        }
        if (updated.services.terminal.enabled && this.terminalService.getStatus().state !== 'running') {
          await this.terminalService.start().catch(() => {});
        } else if (!updated.services.terminal.enabled && this.terminalService.getStatus().state === 'running') {
          await this.terminalService.stop().catch(() => {});
        }
        this.terminalService.notifyToolsListChanged();
      }

      if (updated.services.desktop.enabled && !this.desktopService) {
        await this.ensureService('desktop');
      }
      if (this.desktopService) {
        this.desktopService.enabled = updated.services.desktop.enabled;
        this.desktopService.trayEnabled = updated.services.desktop.trayEnabled;
        this.desktopService.readOnly = updated.services.desktop.readOnly;
        this.desktopService.allowScreenCapture = updated.services.desktop.allowScreenCapture;
        this.desktopService.allowClipboardWrite = updated.services.desktop.allowClipboardWrite;
        this.desktopService.allowDesktopInput = updated.services.desktop.allowDesktopInput;
        this.desktopService.allowWindowControl = updated.services.desktop.allowDesktopInput;
        this.desktopService.hudOverlayEnabled = updated.services.desktop.hudOverlayEnabled;
        this.desktopService.cornerFailsafeEnabled = updated.services.desktop.cornerFailsafeEnabled;
        this.desktopService.escapeKillSwitchEnabled = updated.services.desktop.escapeKillSwitchEnabled;
        this.desktopService.blockAltF4 = updated.services.desktop.blockAltF4;
        this.desktopService.maxInputActionsPerMinute = updated.services.desktop.maxInputActionsPerMinute;
        this.desktopService.coDrivePauseOnHuman = updated.services.desktop.coDrivePauseOnHuman;
        this.desktopService.allowWaylandInput = Boolean(updated.services.desktop.allowWaylandInput);
        this.desktopService.coDriveResumeIdleSecs = updated.services.desktop.coDriveResumeIdleSecs;
        this.desktopService.coDriveMaxPauseSecs = updated.services.desktop.coDriveMaxPauseSecs;
        if (
          typeof updated.services.desktop.toolsetProfile === 'string' &&
          typeof this.desktopService.setToolsetProfile === 'function'
        ) {
          this.desktopService.setToolsetProfile(
            updated.services.desktop.toolsetProfile === 'compact' ? 'compact' : 'full'
          );
        }
        this.desktopService.syncInputSafetySettings();
        if (!updated.services.desktop.allowDesktopInput || updated.services.desktop.readOnly || updated.readOnlyMode) {
          await this.desktopService.inputAdapter.abortAll().catch(() => {});
          this.desktopService.hudController.stop();
        }
        if (!updated.services.desktop.allowElevated && this.desktopService.allowElevated) {
          this.desktopService.allowElevated = false;
          await this.desktopService.inputAdapter.abortAll().catch(() => {});
          await this.elevatedHelper.disableForService('desktop').catch((err) => {
            this._log(
              `[elevated] Failed to disable desktop elevation: ${err instanceof Error ? err.message : String(err)}`
            );
          });
        }
        this.desktopService.maxImageWidth = updated.services.desktop.maxImageWidth;
        this.desktopService.imageQuality = updated.services.desktop.imageQuality;
        this.desktopService.disabledTools = new Set(updated.services.desktop.disabledTools);
        const meshcentral = this.meshcentral ?? (await this._ensureMeshCentralManager());
        const { serverSettingsChanged } = meshcentral.updateSettings(updated.services.desktop.meshcentral);
        const desktopWasRunning = this.desktopService.getStatus().state === 'running';
        if (updated.services.desktop.enabled && !desktopWasRunning) {
          await this.desktopService.start().catch(() => {});
        } else if (!updated.services.desktop.enabled && desktopWasRunning) {
          await this.desktopService.stop().catch(() => {});
        } else if (updated.services.desktop.enabled && serverSettingsChanged) {
          if (!updated.services.desktop.meshcentral.enabled) {
            await meshcentral.stop().catch(() => {});
          } else if (!this._desktopOpPromise) {
            this._log('[meshcentral] Server settings changed; restarting MeshCentral...');
            const op = meshcentral.restart();
            this._desktopOpPromise = op;
            try {
              await op;
            } catch {
              // Best-effort restart.
            } finally {
              if (this._desktopOpPromise === op) this._desktopOpPromise = null;
            }
          }
        }
        this.desktopService.notifyToolsListChanged();
      }

      if (updated.services.download.enabled && !this.downloadService) {
        await this.ensureService('download');
      }
      if (this.downloadService) {
        this.downloadService.enabled = updated.services.download.enabled;
        this.downloadService.trayEnabled = updated.services.download.trayEnabled;
        this.downloadService.readOnly = updated.services.download.readOnly;
        this.downloadService.disabledTools = new Set(updated.services.download.disabledTools);
        if (
          typeof updated.services.download.toolsetProfile === 'string' &&
          typeof this.downloadService.setToolsetProfile === 'function'
        ) {
          this.downloadService.setToolsetProfile(
            updated.services.download.toolsetProfile === 'compact' ? 'compact' : 'full'
          );
        }
        const mdmManager = this.mdmManager ?? (await this._ensureMdmManager());
        const { runtimeSettingsChanged: mdmSettingsChanged } = mdmManager.updateSettings(updated.services.download);
        const dlWasRunning = this.downloadService.state !== 'stopped';
        if (updated.services.download.enabled && !dlWasRunning) {
          await this.downloadService.start().catch(() => {});
        } else if (!updated.services.download.enabled && dlWasRunning) {
          await this.downloadService.stop().catch(() => {});
        } else if (updated.services.download.enabled && mdmSettingsChanged) {
          if (!updated.services.download.autoStartSidecar) {
            await mdmManager.stop().catch(() => {});
          } else if (!this._mdmInstallPromise && mdmManager.getSnapshot().state !== 'installing') {
            this._log('[download] Sidecar settings changed; restarting MDM...');
            await mdmManager.restart().catch(() => {});
          }
        }
        this.downloadService.notifyToolsListChanged();
      }

      /** @type {Record<import('./service-catalog.js').ServiceId, any>} */
      const serviceInstances = {
        browser: this.browserService,
        folder: this.folderService,
        terminal: this.terminalService,
        desktop: this.desktopService,
        download: this.downloadService,
        connector: this.connectorService,
        db: this.dbService,
        automation: this.automationService,
        ssh: this.sshService,
        agents: this.agentsService,
      };
      for (const svcId of SERVICE_IDS) {
        if (
          svcId === 'browser' ||
          svcId === 'folder' ||
          svcId === 'terminal' ||
          svcId === 'desktop' ||
          svcId === 'download'
        ) {
          continue;
        }
        const svc = serviceInstances[svcId];
        const cfg = /** @type {Record<string, any>} */ (updated.services)[svcId];
        if (!svc || !cfg) continue;
        svc.enabled = Boolean(cfg.enabled);
        svc.trayEnabled = Boolean(cfg.trayEnabled);
        svc.readOnly = Boolean(cfg.readOnly);
        svc.disabledTools = new Set(Array.isArray(cfg.disabledTools) ? cfg.disabledTools : []);
        if (typeof cfg.toolsetProfile === 'string' && typeof svc.setToolsetProfile === 'function') {
          svc.setToolsetProfile(cfg.toolsetProfile === 'compact' ? 'compact' : 'full');
        }
        if (
          svcId === 'agents' &&
          typeof cfg.allowRepoProfiles === 'boolean' &&
          typeof svc.updateSettings === 'function'
        ) {
          svc.updateSettings({ allowMountProfiles: cfg.allowRepoProfiles });
        }
        const wasRunning = svc.state !== 'stopped';
        if (cfg.enabled && !wasRunning) {
          await svc.start().catch(() => {});
        } else if (!cfg.enabled && wasRunning) {
          await svc.stop().catch(() => {});
        }
        svc.notifyToolsListChanged();
      }
      this.gateway.getUnifiedMcp().clearBridgeSessions();
    }

    if (
      'tunnelProvider' in patchObj ||
      'funnelEnabled' in patchObj ||
      'cloudflareHostname' in patchObj ||
      'tunnelSecrets' in patchObj
    ) {
      if (updated.funnelEnabled && updated.tunnelProvider !== 'none') {
        try {
          const snap = await this.tunnelManager.enable(updated.tunnelProvider, {
            cloudflareToken: updated.tunnelSecrets.cloudflareToken,
            cloudflareHostname: updated.cloudflareHostname || null,
          });
          this._funnelOwned = updated.tunnelProvider === 'tailscale' && snap.active;
        } catch {
          // Keep settings persisted even if tunnel binary is unavailable.
        }
      } else {
        await this.tunnelManager.disable().catch(() => {});
        this._funnelOwned = false;
      }
    }

    this.notifier.setEnabled(updated.notifyEnabled);
    this.webhookNotifier.updateSettings(updated.webhooks);
    this.auditLog.retentionDays = updated.auditRetentionDays;
    this.config.trayEnabled = updated.trayEnabled;

    if ('trayEnabled' in patchObj || 'services' in patchObj) {
      for (const svc of this.registry.list()) {
        const shouldShow = updated.trayEnabled && svc.getStatus().trayEnabled;
        await this.trayManager.setServiceTrayEnabled(svc.id, shouldShow, this._buildTrayConfig(svc)).catch(() => {});
      }
    }

    const uiOnlyPatch = patchKeys.every((k) => k.startsWith('dashboard'));
    const agentChanged = patchKeys.some((k) => k.startsWith('agent')) || 'services' in patchObj;
    if (agentChanged) {
      this.llmRouter.invalidateCache();
      const hasSecretsPatch = 'agentSecrets' in patchObj;
      await this.llmRouter.probeAll({ force: hasSecretsPatch }).catch(() => {});
      this.folderService?.notifyToolsListChanged();
      this.terminalService?.notifyToolsListChanged();
      this.desktopService?.notifyToolsListChanged();
      this.downloadService?.notifyToolsListChanged();
      this.connectorService?.notifyToolsListChanged();
      this.dbService?.notifyToolsListChanged();
      this.automationService?.notifyToolsListChanged();
      this.sshService?.notifyToolsListChanged();
      this.agentsService?.notifyToolsListChanged();
    }
    if ('dashboardLanEnabled' in patchObj || 'dashboardLanAllowlist' in patchObj) {
      this._syncDashboardLan(updated);
    }
    if (!uiOnlyPatch) {
      this._syncTray();
      this._log('[settings] Applied settings in config.json.');
    }
    return this.getStatusSnapshot(false);
  }

  /**
   * Updates DashboardServer LAN access policy and schedules a live rebind if the
   * listen host changed (after the current HTTP response flushes).
   *
   * @param {import('./settings-store.js').UserSettings} updated
   * @returns {void}
   */
  _syncDashboardLan(updated) {
    this.dashboard.setLanAccess({
      enabled: updated.dashboardLanEnabled,
      allowlist: updated.dashboardLanAllowlist,
    });
    const targetHost = updated.dashboardLanEnabled ? '0.0.0.0' : '127.0.0.1';
    if (this.dashboard.host !== targetHost) {
      setTimeout(() => {
        if (this._stopping) return;
        const latestHost = this.settingsStore.get().dashboardLanEnabled ? '0.0.0.0' : '127.0.0.1';
        this._lanRebindChain = (this._lanRebindChain ?? Promise.resolve())
          .catch(() => {})
          .then(async () => {
            if (this._stopping || this.dashboard.host === latestHost) return;
            const port = await this.dashboard.rebind(latestHost);
            this._log(
              `[dashboard] Rebound dashboard server to http://${latestHost}:${port} (LAN=${latestHost === '0.0.0.0'})`
            );
          })
          .catch((/** @type {unknown} */ err) => {
            this._log(
              `[dashboard] Failed to rebind dashboard server: ${err instanceof Error ? err.message : String(err)}`
            );
          });
      }, 50).unref?.();
    }
  }

  /**
   * Builds per-service `ServiceTrayConfig` wired to orchestrator actions.
   *
   * @param {import('./service-plugin.js').McpServicePlugin} svc
   * @returns {import('./tray-manager.js').ServiceTrayConfig}
   */
  _buildTrayConfig(svc) {
    const dashPort = this.dashboard.getPort();
    const s = this.settingsStore.get();
    return {
      id: svc.id,
      name: svc.name,
      dashboardUrl: `http://127.0.0.1:${dashPort}${svc.dashboardPath}`,
      enabled: this.config.trayEnabled && svc.getStatus().trayEnabled,
      initialState: {
        paused: this.proxy.isPaused(),
        readOnlyMode: Boolean(s.readOnlyMode),
        serviceReadOnly:
          svc.id === 'folder'
            ? this.folderService.readOnly
            : svc.id === 'terminal'
              ? this.terminalService.readOnly
              : svc.id === 'desktop'
                ? this.desktopService.readOnly
                : svc.id === 'download'
                  ? this.downloadService.readOnly
                  : Boolean(s.services?.browser?.readOnly),
        funnelActive: Boolean(this.tunnelManager.getStatus().active),
      },
      callbacks: {
        onOpenDashboard: async () => {
          await open(`http://127.0.0.1:${this.dashboard.getPort()}${svc.dashboardPath}`).catch(() => {});
        },
        onOpenSharedSettings: async () => {
          await open(`http://127.0.0.1:${this.dashboard.getPort()}/`).catch(() => {});
        },
        onToggleServiceReadOnly: async () => {
          if (this.settingsStore.get().readOnlyMode) {
            return;
          }
          if (svc.id === 'folder') {
            this.folderService.readOnly = !this.folderService.readOnly;
            await this._persistFolderSettings();
            this.folderService.notifyToolsListChanged();
          } else if (svc.id === 'terminal') {
            this.terminalService.readOnly = !this.terminalService.readOnly;
            await this.settingsStore.update({
              services: /** @type {any} */ ({ terminal: { readOnly: this.terminalService.readOnly } }),
            });
            this.terminalService.notifyToolsListChanged();
          } else if (svc.id === 'desktop') {
            this.desktopService.readOnly = !this.desktopService.readOnly;
            await this.settingsStore.update({
              services: /** @type {any} */ ({ desktop: { readOnly: this.desktopService.readOnly } }),
            });
            this.desktopService.notifyToolsListChanged();
          } else if (svc.id === 'download') {
            this.downloadService.readOnly = !this.downloadService.readOnly;
            await this.settingsStore.update({
              services: /** @type {any} */ ({ download: { readOnly: this.downloadService.readOnly } }),
            });
            this.downloadService.notifyToolsListChanged();
          } else {
            const cur = Boolean(this.settingsStore.get().services?.browser?.readOnly);
            await this.settingsStore.update({
              services: /** @type {any} */ ({ browser: { readOnly: !cur } }),
            });
          }
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          this._syncTray();
          this._scheduleStateBroadcast();
        },
        onDisableService: async () => {
          /** @type {{ enabled?: boolean }} */ (svc).enabled = false;
          this.approvalQueue.revokeAllGrants(`Service "${svc.id}" disabled.`);
          await this._updateServicesSettings((cur) => {
            const target = /** @type {Record<string, { enabled?: boolean }>} */ (/** @type {unknown} */ (cur))[svc.id];
            if (target) target.enabled = false;
          });
          await svc.stop();
          await this.trayManager.setServiceTrayEnabled(svc.id, false).catch(() => {});
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          this._syncTray();
          this._scheduleStateBroadcast();
        },
        onTogglePause: () => {
          const next = !this.proxy.isPaused();
          this.proxy.setPaused(next);
          this._syncTray();
          this._scheduleStateBroadcast();
        },
        onToggleReadOnly: async () => {
          const next = !this.settingsStore.get().readOnlyMode;
          await this.settingsStore.update({ readOnlyMode: next });
          if (next) {
            this.approvalQueue.revokeAllGrants('Global Read-Only mode enabled.');
            await this.elevatedHelper.onGlobalReadOnly();
          }
          this.folderService.notifyToolsListChanged();
          this.terminalService.notifyToolsListChanged();
          this.desktopService.notifyToolsListChanged();
          this.downloadService.notifyToolsListChanged();
          this.connectorService.notifyToolsListChanged();
          this.dbService.notifyToolsListChanged();
          this.automationService.notifyToolsListChanged();
          this.sshService.notifyToolsListChanged();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          this._syncTray();
          this._scheduleStateBroadcast();
        },
        onToggleFunnel: async () => {
          const cur = this.settingsStore.get();
          if (this.tunnelManager.getStatus().active) {
            await this.tunnelManager.disable();
            this._funnelOwned = false;
            await this.settingsStore.update({ funnelEnabled: false });
          } else {
            const prov = cur.tunnelProvider === 'none' ? 'tailscale' : cur.tunnelProvider;
            const snap = await this.tunnelManager.enable(prov, {
              cloudflareToken: cur.tunnelSecrets.cloudflareToken,
              cloudflareHostname: cur.cloudflareHostname || null,
            });
            this._funnelOwned = prov === 'tailscale' && snap.active;
            await this.settingsStore.update({ funnelEnabled: snap.active, tunnelProvider: prov });
          }
          this._syncTray();
          this._scheduleStateBroadcast();
        },
        onQuickRestart: async () => {
          await svc.quickRestart();
          this._scheduleStateBroadcast();
        },
        onQuit: async () => {
          try {
            await this.stop();
          } finally {
            this._onShutdown();
          }
        },
      },
    };
  }

  /**
   * Serializes read-modify-write updates to `settingsStore.services` to prevent lost-update races.
   *
   * @param {(services: import('./settings-store.js').UserSettings['services']) => void} mutator
   * @returns {Promise<void>}
   */
  _updateServicesSettings(mutator) {
    const run = async () => {
      const cur = this.settingsStore.get().services;
      mutator(cur);
      await this.settingsStore.update({ services: cur });
    };
    /** @type {Promise<void>} */
    const prev = this._servicesUpdateQueue ?? Promise.resolve();
    /** @type {Promise<void>} */
    const next = prev.then(run, run);
    this._servicesUpdateQueue = next.catch(() => {});
    return next;
  }

  /**
   * Persists current `folderService` mounts, presets, and security flags to `config.json`.
   */
  async _persistFolderSettings() {
    await this._updateServicesSettings((cur) => {
      cur.folder = {
        ...cur.folder,
        enabled: this.folderService.enabled,
        trayEnabled: this.folderService.trayEnabled,
        readOnly: this.folderService.readOnly,
        secretGuardEnabled: this.folderService.secretGuardEnabled,
        requireWriteApproval: this.folderService.requireWriteApproval,
        shellEnabled: this.folderService.shellEnabled,
        mounts: this.folderService.mounts
          .listMounts()
          .filter((m) => !(/** @type {{ ephemeral?: boolean }} */ (m).ephemeral))
          .map((m) => {
            const skillPaths = /** @type {{ skill_paths?: string[] }} */ (m).skill_paths;
            return {
              name: m.name,
              path: m.rootPath,
              readOnly: m.readOnly,
              ...(Array.isArray(skillPaths) ? { skill_paths: [...skillPaths] } : {}),
            };
          }),
        presets: this.folderService.presets.map((p) => ({
          name: p.name,
          command: p.command,
          args: p.args,
          ...(Array.isArray(p.steps) && p.steps.length > 1 ? { steps: p.steps } : {}),
          ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
          ...(p.mount ? { mountName: p.mount } : {}),
        })),
        disabledTools: Array.from(this.folderService.disabledTools),
      };
    });
  }

  /**
   * Builds local and public connector URLs respecting `linkMode` and active tunnel base URL.
   *
   * @param {string} activeSecret
   * @returns {Record<string, string | null>}
   */
  _buildServiceUrls(activeSecret) {
    const gatewayPort = this.gateway.port || this.proxy.getPort();
    const localBase = `http://127.0.0.1:${gatewayPort}`;
    const publicBase = this._getPublicBaseUrl();
    const linkMode = this.settingsStore.get().linkMode;
    const tokenSuffix = linkMode === 'token' && activeSecret ? `/${activeSecret}` : '';
    const openApiOrigin = publicBase || localBase;
    return {
      dashboard: `http://127.0.0.1:${this.dashboard.getPort()}`,
      publicBase,
      sharedPublicMcp: publicBase ? `${publicBase}/mcp${tokenSuffix}` : null,
      sharedPublicSse: publicBase ? `${publicBase}/sse${tokenSuffix}` : null,
      sharedLocalMcp: `${localBase}/mcp${activeSecret ? `/${activeSecret}` : ''}`,
      browserOpenApiUrl: `${openApiOrigin}/browser/openapi.json${tokenSuffix}`,
      folderOpenApiUrl: `${openApiOrigin}/folder/openapi.json${tokenSuffix}`,
      terminalOpenApiUrl: `${openApiOrigin}/terminal/openapi.json${tokenSuffix}`,
      desktopOpenApiUrl: `${openApiOrigin}/desktop/openapi.json${tokenSuffix}`,
      downloadOpenApiUrl: `${openApiOrigin}/download/openapi.json${tokenSuffix}`,
      connectorOpenApiUrl: `${openApiOrigin}/connector/openapi.json${tokenSuffix}`,
      dbOpenApiUrl: `${openApiOrigin}/db/openapi.json${tokenSuffix}`,
      automationOpenApiUrl: `${openApiOrigin}/automation/openapi.json${tokenSuffix}`,
      sshOpenApiUrl: `${openApiOrigin}/ssh/openapi.json${tokenSuffix}`,
      agentsOpenApiUrl: `${openApiOrigin}/agents/openapi.json${tokenSuffix}`,
    };
  }

  /**
   * Synchronizes system tray menu items with live state.
   */
  _syncTray() {
    const s = this.settingsStore.get();
    const tunnelActive = Boolean(this.tunnelManager.getStatus().active);
    this.trayManager.updateAllStates((svcId) => ({
      paused: this.proxy.isPaused(),
      readOnlyMode: Boolean(s.readOnlyMode),
      serviceReadOnly:
        svcId === 'folder'
          ? this.folderService.readOnly
          : svcId === 'terminal'
            ? this.terminalService.readOnly
            : svcId === 'desktop'
              ? this.desktopService.readOnly
              : svcId === 'download'
                ? this.downloadService.readOnly
                : svcId === 'connector'
                  ? this.connectorService.readOnly
                  : svcId === 'db'
                    ? this.dbService.readOnly
                    : svcId === 'automation'
                      ? this.automationService.readOnly
                      : svcId === 'ssh'
                        ? this.sshService.readOnly
                        : Boolean(s.services?.browser?.readOnly),
      serviceState: this.registry.get(svcId)?.getStatus().state,
      funnelActive: tunnelActive,
    }));
  }

  /**
   * Coalesces frequent live telemetry updates into throttled dashboard SSE `state` broadcasts.
   */
  _scheduleStateBroadcast() {
    if (this._stopping || this._stateBroadcastTimer) return;
    if (!this.dashboard || this.dashboard._sseClients.size === 0) return;
    this._stateBroadcastTimer = setTimeout(() => {
      this._stateBroadcastTimer = null;
      if (this._stopping || !this.dashboard || this.dashboard._sseClients.size === 0) return;
      void this.getStatusSnapshot(false)
        .then((snap) => {
          if (!this._stopping && this.dashboard && this.dashboard._sseClients.size > 0) {
            this.dashboard.broadcastState(snap);
          }
        })
        .catch(() => {});
    }, 250);
    if (typeof this._stateBroadcastTimer.unref === 'function') {
      this._stateBroadcastTimer.unref();
    }
  }

  /**
   * Resolves the current public base URL from the active tunnel (or Tailscale snapshot).
   *
   * @returns {string | null}
   */
  _getPublicBaseUrl() {
    const tunnelUrl = this.tunnelManager.getStatus().publicBaseUrl;
    if (tunnelUrl) return tunnelUrl;
    if (this.tunnelManager.provider === 'tailscale') {
      const ts = this.tailscale.getLastSnapshot();
      if (ts?.active && ts?.dnsName) {
        const portSuffix = ts.httpsPort && ts.httpsPort !== 443 ? `:${ts.httpsPort}` : '';
        return `https://${ts.dnsName}${portSuffix}`;
      }
    }
    return null;
  }

  /**
   * Builds the full dashboard & CLI status snapshot.
   *
   * @param {boolean} [refreshTailscale]
   * @param {boolean} [refreshAgent]
   * @param {{ skipAgentProbe?: boolean }} [opts]
   * @returns {Promise<Record<string, unknown>>}
   */
  async getStatusSnapshot(refreshTailscale = false, refreshAgent = false, opts = {}) {
    const tsSnapshot = refreshTailscale
      ? await this.tailscale.getStatus()
      : (this.tailscale.getLastSnapshot() ?? (await this.tailscale.getStatus()));
    const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
    const gatewayPort = this.gateway.port || this.proxy.getPort();
    const cachedAgent = !refreshAgent ? this.llmRouter.getLastProbeSummary() : null;
    const agentSummary = cachedAgent ?? (opts.skipAgentProbe ? null : await this.llmRouter.probeAll({ force: false }));

    const currentSettings = this.settingsStore.getPublic();
    return {
      startedAt: this._startedAt,
      pid: process.pid,
      settings: currentSettings,
      dashboardLanUrls: currentSettings.dashboardLanEnabled ? getLanDashboardUrls(this.dashboard.getPort()) : [],
      services: this._getServiceStatuses(),
      tunnel: this.tunnelManager.getStatus(),
      playwright: this.playwright.getSnapshot(),
      meshcentral: this.meshcentral?.getSnapshot() ?? {
        state: 'stopped',
        installed: false,
        enabled: false,
        port: currentSettings.services.desktop.meshcentral?.port ?? 4430,
      },
      mdm: this.mdmManager?.getSnapshot() ?? { state: 'stopped', installed: false, enabled: false, ipcPort: null },
      proxy: { ...this.proxy.getStats(), port: gatewayPort },
      tailscale: tsSnapshot,
      startup: getWindowsStartupStatus(),
      rateLimit: this.rateLimiter.getSummary(),
      approvals: this.approvalQueue.getPending(),
      approvalGrants: this.approvalQueue.listGrants(),
      pendingOAuth: this.oauthServer.listPendingAuthorizations(),
      oauthClients: this.oauthServer.listClients(),
      keys: this.keyringStore.listPublicKeys(),
      telemetry: this.telemetry.getSnapshot(),
      screenshots: this.screenshotGallery.list('browser'),
      desktopScreenshots: this.screenshotGallery.list('desktop'),
      agent: agentSummary,
      browserTools: this.proxy.getRegisteredTools(),
      syntheticTools: this.proxy.getSyntheticToolsStatus(Boolean(agentSummary?.available)),
      urls: this._buildServiceUrls(activeSecret),
      audit: this.auditLog.getRecent(150),
      diagnostics: [...this._startupDiagnostics],
      update: this.getUpdateStatus(),
    };
  }

  /**
   * Returns a lightweight, purely in-memory snapshot for Prometheus `/metrics` scraping
   * (zero external CLI calls or LLM health probes).
   *
   * @returns {Record<string, unknown>}
   */
  getMetricsSnapshot() {
    const services = this._getServiceStatuses().map((status) => {
      const s = this.registry.get(status.id);
      const maybeSvc = /** @type {{ getTelemetry?: () => Record<string, unknown> }} */ (/** @type {unknown} */ (s));
      const tel = maybeSvc && typeof maybeSvc.getTelemetry === 'function' ? maybeSvc.getTelemetry() : undefined;
      return tel ? { ...status, telemetry: tel } : status;
    });
    return {
      services,
      proxy: this.proxy.getStats(),
      approvals: this.approvalQueue.getPending(),
      telemetry: this.telemetry.getSnapshot(),
    };
  }

  /**
   * Attempts to free a busy TCP port by force-killing stale listeners on that port.
   *
   * @param {number} port
   * @param {string} label
   * @returns {Promise<number[]>}
   */
  async _ensurePortFree(port, label) {
    if (!Number.isInteger(port) || port <= 0) return [];
    const killed = await forceKillPort(port).catch(() => []);
    if (killed.length > 0) {
      this._log(`[self-repair] Freed port ${port} for ${label} (killed PIDs: ${killed.join(', ')}).`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return killed;
  }

  /**
   * Starts a core HTTP server (`proxy`, `gateway`, `dashboard`) with single-retry `EADDRINUSE` self-repair.
   *
   * @template T
   * @param {string} label
   * @param {number} port
   * @param {() => Promise<T>} startFn
   * @returns {Promise<T>}
   */
  async _startServerWithPortRepair(label, port, startFn) {
    try {
      return await startFn();
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code === 'EADDRINUSE' && Number.isInteger(port) && port > 0) {
        const killed = await this._ensurePortFree(port, label);
        const result = await startFn();
        this._startupDiagnostics.push({
          component: label,
          severity: 'repaired',
          message: `Port ${port} was occupied on startup; cleared stale listener and started ${label}.`,
          repairAction:
            killed.length > 0
              ? `Force-stopped stale PID(s) ${killed.join(', ')} on port ${port} and retried.`
              : `Retried binding ${label} on port ${port}.`,
          timestamp: new Date().toISOString(),
        });
        return result;
      }
      throw err;
    }
  }

  /**
   * Dismisses the current startup/self-repair diagnostics list and notifies connected dashboards.
   *
   * @returns {{ ok: boolean, diagnostics: import('./self-repair.js').DiagnosticEntry[] }}
   */
  dismissDiagnostics() {
    this._startupDiagnostics = [];
    this._scheduleStateBroadcast();
    return { ok: true, diagnostics: [] };
  }

  /**
   * Runs deep diagnostics and auto-repair for a single service.
   *
   * @param {string} serviceId
   * @param {{ isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean, _skipDiagnosticsUpdate?: boolean, _skipAudit?: boolean }} [opts]
   * @returns {Promise<import('./self-repair.js').ServiceSelfRepairResult>}
   */
  async runServiceSelfRepair(serviceId, opts = {}) {
    return runServiceSelfRepairImpl(this, serviceId, opts);
  }

  /**
   * Re-checks all enabled services, renews any inactive/unhealthy enabled public tunnel,
   * and checks core gateway/proxy/LLM health.
   *
   * @param {{ isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean, serviceId?: string }} [opts]
   */
  async runSelfRepair(opts = {}) {
    return runSelfRepairImpl(this, opts);
  }

  /**
   * Returns status objects for all catalog services, substituting lightweight
   * stopped placeholders for disabled services that have not been lazily loaded yet.
   *
   * @returns {Array<import('./service-plugin.js').ServiceHealthStatus>}
   */
  _getServiceStatuses() {
    return getServiceStatuses(this);
  }

  /**
   * @param {MeshCentralManager} mgr
   */
  _bindMeshCentralListeners(mgr) {
    return bindMeshCentralListeners(this, mgr);
  }

  /**
   * @param {MdmManager} mgr
   */
  _bindMdmListeners(mgr) {
    return bindMdmListeners(this, mgr);
  }

  /**
   * @returns {Promise<MeshCentralManager>}
   */
  async _ensureMeshCentralManager() {
    return ensureMeshCentralManager(this);
  }

  /**
   * @returns {Promise<MdmManager>}
   */
  async _ensureMdmManager() {
    return ensureMdmManager(this);
  }

  /**
   * @param {import('./service-catalog.js').ServiceId} serviceId
   * @returns {Promise<import('./service-plugin.js').McpServicePlugin>}
   */
  async ensureService(serviceId) {
    return ensureServiceImpl(this, serviceId);
  }

  /**
   * @returns {Promise<void>}
   */
  async _ensureAllServices() {
    return ensureAllServices(this);
  }

  /**
   * @param {import('./service-catalog.js').ServiceId} serviceId
   * @returns {Promise<import('./service-plugin.js').McpServicePlugin>}
   */
  async _loadServiceInternal(serviceId) {
    return loadServiceInternal(this, serviceId);
  }

  /**
   * Starts every subsystem in safe dependency order.
   *
   * @returns {Promise<Record<string, unknown>>}
   */
  async start() {
    if (this._startPromise) {
      return this._startPromise;
    }
    if (this._stopPromise) {
      await this._stopPromise;
    }
    this._startPromise = this._startInternal().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async _startInternal() {
    this._stopping = false;
    this._stopPromise = null;
    this._startedAt = new Date().toISOString();
    this._startupDiagnostics = [];

    const buildWarning = await consumeLastBuildError(this.config.dataDir);
    if (buildWarning) {
      this._startupDiagnostics.push(buildWarning);
      this._log(`[build] WARNING: ${buildWarning.message}`);
    }
    this._lastUpdateError = await readLastUpdateError(this.config.dataDir);
    const updateWarning = await readLastUpdateErrorDiagnostic(this.config.dataDir);
    if (updateWarning) {
      this._startupDiagnostics.push(updateWarning);
      this._log(`[update] WARNING: ${updateWarning.message}`);
    }

    await this.auditLog.init();
    await this.recipeStore.load();
    const { created } = await this.keyringStore.ensure();
    await this.oauthServer.load();
    this._log(
      created
        ? `[auth] Generated new 256-bit Master Key in ${this.config.keysFile}`
        : `[auth] Loaded persistent Master Keyring from ${this.config.keysFile}`
    );

    // Hydrate persisted settings only for enabled services (lazy-loaded on demand)
    const loadedSettings = this.settingsStore.get();

    const assertNotStopping = () => {
      if (this._stopping) {
        throw new Error('Startup aborted due to shutdown request.');
      }
    };

    try {
      const internalProxyPort = await this._startServerWithPortRepair('proxy', this.proxy.getPort(), () =>
        this.proxy.start()
      );
      assertNotStopping();

      let pwSnap = null;
      if (loadedSettings.services.browser.enabled) {
        const browserSvc = /** @type {LocalBrowserService} */ (await this.ensureService('browser'));
        browserSvc.enabled = loadedSettings.services.browser.enabled;
        browserSvc.trayEnabled = loadedSettings.services.browser.trayEnabled;
        const browserRes = await runBoundedStep({
          component: 'service:browser',
          startFn: async () => {
            await this.playwright.start();
            assertNotStopping();
            await browserSvc.start();
            return this.playwright.getSnapshot();
          },
          repairFn: async () => {
            await browserSvc.stop().catch(() => {});
            await this.playwright.stop().catch(() => {});
            await this._ensurePortFree(this.config.playwrightPort, 'playwright');
            return 'Cleared Playwright process/port and retried Local Browser startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (browserRes.diagnostic) this._startupDiagnostics.push(browserRes.diagnostic);
        if (browserRes.ok) {
          pwSnap = this.playwright.getSnapshot();
          if (pwSnap.browserMode !== this.config.browserMode) {
            this._log(
              `[playwright] Bridge extension not detected; launched managed ${pwSnap.browserMode} browser window.`
            );
          }
        } else {
          this._log(`[startup] Local Browser degraded: ${browserRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      if (loadedSettings.services.folder.enabled) {
        const folderSvc = /** @type {LocalFolderService} */ (await this.ensureService('folder'));
        const folderRes = await runBoundedStep({
          component: 'service:folder',
          startFn: () => folderSvc.start(),
          repairFn: async () => {
            await folderSvc.stop().catch(() => {});
            return 'Stopped Local Folder service and retried startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (folderRes.diagnostic) this._startupDiagnostics.push(folderRes.diagnostic);
        if (!folderRes.ok) {
          this._log(`[startup] Local Folder degraded: ${folderRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      if (loadedSettings.services.terminal.enabled) {
        const termSvc = /** @type {LocalTerminalService} */ (await this.ensureService('terminal'));
        const termRes = await runBoundedStep({
          component: 'service:terminal',
          startFn: () => termSvc.start(),
          repairFn: async () => {
            await termSvc.stop().catch(() => {});
            return 'Stopped Local Terminal service and retried startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (termRes.diagnostic) this._startupDiagnostics.push(termRes.diagnostic);
        if (!termRes.ok) {
          this._log(`[startup] Local Terminal degraded: ${termRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      void (async () => {
        try {
          if (this._stopping) return;
          await this.elevatedHelper.refreshTaskStatus();
          if (this._stopping) return;
          if (
            !loadedSettings.readOnlyMode &&
            (loadedSettings.services.desktop.allowElevated || loadedSettings.services.terminal.allowElevated)
          ) {
            const autoSt = await this.elevatedHelper.autoStartIfConfigured({
              desktop: loadedSettings.services.desktop.allowElevated,
              terminal: loadedSettings.services.terminal.allowElevated,
            });
            if (this._stopping) return;
            if (this.desktopService) {
              this.desktopService.allowElevated = Boolean(autoSt.services.desktop);
            }
            if (this.terminalService) {
              this.terminalService.allowElevated = Boolean(autoSt.services.terminal);
            }
          }
          if (!this._stopping) this._scheduleStateBroadcast();
        } catch (err) {
          this._log(
            `[elevated] Background refresh/auto-start failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })();

      if (loadedSettings.services.desktop.enabled) {
        const deskSvc = /** @type {LocalDesktopService} */ (await this.ensureService('desktop'));
        const meshcentral = await this._ensureMeshCentralManager();
        meshcentral.updateSettings(loadedSettings.services.desktop.meshcentral);
        const deskRes = await runBoundedStep({
          component: 'service:desktop',
          startFn: () => deskSvc.start(),
          repairFn: async () => {
            await deskSvc.stop().catch(() => {});
            await this._ensurePortFree(meshcentral.getSnapshot().port, 'meshcentral');
            return 'Cleared MeshCentral port and retried Local Desktop startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (deskRes.diagnostic) this._startupDiagnostics.push(deskRes.diagnostic);
        if (!deskRes.ok) {
          this._log(`[startup] Local Desktop degraded: ${deskRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      if (loadedSettings.services.download.enabled) {
        const dlSvc = /** @type {LocalDownloadService} */ (await this.ensureService('download'));
        const mdmManager = await this._ensureMdmManager();
        mdmManager.updateSettings(loadedSettings.services.download);
        const dlRes = await runBoundedStep({
          component: 'service:download',
          startFn: () => dlSvc.start(),
          repairFn: async () => {
            await dlSvc.stop().catch(() => {});
            return 'Stopped MDM sidecar and retried Local Download startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (dlRes.diagnostic) this._startupDiagnostics.push(dlRes.diagnostic);
        if (!dlRes.ok) {
          this._log(`[startup] Local Download degraded: ${dlRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      if (loadedSettings.services.connector?.enabled) {
        const connSvc = /** @type {LocalConnectorService} */ (await this.ensureService('connector'));
        const connRes = await runBoundedStep({
          component: 'service:connector',
          startFn: () => connSvc.start(),
          repairFn: async () => {
            await connSvc.stop().catch(() => {});
            return 'Stopped Local Connector service and retried startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (connRes.diagnostic) this._startupDiagnostics.push(connRes.diagnostic);
        if (!connRes.ok) {
          this._log(`[startup] Local Connector degraded: ${connRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      if (loadedSettings.services.db?.enabled) {
        const dbSvc = /** @type {LocalDbService} */ (await this.ensureService('db'));
        const dbRes = await runBoundedStep({
          component: 'service:db',
          startFn: () => dbSvc.start(),
          repairFn: async () => {
            await dbSvc.stop().catch(() => {});
            return 'Stopped Local DB service and retried startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (dbRes.diagnostic) this._startupDiagnostics.push(dbRes.diagnostic);
        if (!dbRes.ok) {
          this._log(`[startup] Local DB degraded: ${dbRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      if (loadedSettings.services.automation?.enabled) {
        const autoSvc = /** @type {LocalAutomationService} */ (await this.ensureService('automation'));
        const autoRes = await runBoundedStep({
          component: 'service:automation',
          startFn: () => autoSvc.start(),
          repairFn: async () => {
            await autoSvc.stop().catch(() => {});
            return 'Stopped Local Automation service and retried startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (autoRes.diagnostic) this._startupDiagnostics.push(autoRes.diagnostic);
        if (!autoRes.ok) {
          this._log(`[startup] Local Automation degraded: ${autoRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      if (loadedSettings.services.ssh?.enabled) {
        const sshSvc = /** @type {LocalSshService} */ (await this.ensureService('ssh'));
        const sshRes = await runBoundedStep({
          component: 'service:ssh',
          startFn: () => sshSvc.start(),
          repairFn: async () => {
            await sshSvc.stop().catch(() => {});
            return 'Stopped Local SSH service and retried startup.';
          },
          maxRetries: 1,
          log: this._log,
        });
        if (sshRes.diagnostic) this._startupDiagnostics.push(sshRes.diagnostic);
        if (!sshRes.ok) {
          this._log(`[startup] Local SSH degraded: ${sshRes.error?.message ?? 'unknown error'}`);
        }
      }
      assertNotStopping();

      const gatewayPort = await this._startServerWithPortRepair('gateway', this.config.proxyPort, () =>
        this.gateway.start()
      );
      this._log(
        `[gateway] Multi-service gateway listening on http://127.0.0.1:${gatewayPort} (browser proxy internal :${internalProxyPort})`
      );
      assertNotStopping();

      this.dashboard.host = loadedSettings.dashboardLanEnabled ? '0.0.0.0' : '127.0.0.1';
      this.dashboard.setLanAccess({
        enabled: loadedSettings.dashboardLanEnabled,
        allowlist: loadedSettings.dashboardLanAllowlist,
      });
      const dashPort = await this._startServerWithPortRepair('dashboard', this.config.dashboardPort, () =>
        this.dashboard.start()
      );
      this._log(
        `[dashboard] Unified dashboard listening on http://${this.dashboard.host}:${dashPort}${loadedSettings.dashboardLanEnabled ? ' (LAN enabled)' : ''}`
      );
      assertNotStopping();

      if (this.config.funnelEnabled && loadedSettings.tunnelProvider !== 'none') {
        const prov = loadedSettings.tunnelProvider || 'tailscale';
        const tunnelRes = await restoreTunnelWithRenewal({
          provider: prov,
          tunnelManager: this.tunnelManager,
          tailscale: this.tailscale,
          cloudflare: this.cloudflare,
          options: {
            cloudflareToken: loadedSettings.tunnelSecrets.cloudflareToken,
            cloudflareHostname: loadedSettings.cloudflareHostname || null,
          },
          log: this._log,
        });
        if (tunnelRes.diagnostic) this._startupDiagnostics.push(tunnelRes.diagnostic);
        this._funnelOwned = prov === 'tailscale' && Boolean(tunnelRes.snapshot?.active);
        assertNotStopping();
        if (tunnelRes.ok) {
          this._log(
            `[tunnel] ${prov} active at ${tunnelRes.snapshot?.publicBaseUrl ?? '<pending>'} -> http://127.0.0.1:${gatewayPort}`
          );
        } else {
          this._log(
            `[tunnel] Public tunnel (${prov}) degraded (${tunnelRes.diagnostic?.message ?? 'unavailable'}); daemon remains online locally.`
          );
        }
      } else {
        await this.tailscale.getStatus().catch(() => {});
        assertNotStopping();
        this._log('[tunnel] Public tunnel skipped (--no-funnel or provider=none). Running in local-only mode.');
      }

      if (this.config.trayEnabled) {
        for (const svc of this.registry.list()) {
          await this.trayManager.registerService(this._buildTrayConfig(svc));
        }
      }
      assertNotStopping();

      await this._writeStateFile();

      this._unsubscribeProcessRegistry?.();
      this._unsubscribeProcessRegistry = processRegistry.onChange(() => {
        if (!this._startedAt || this._stopping) return;
        if (this._statePersistTimer) return;
        this._statePersistTimer = setTimeout(() => {
          this._statePersistTimer = null;
          if (!this._startedAt || this._stopping) return;
          void this._writeStateFile().catch(() => {});
        }, 150);
        this._statePersistTimer.unref?.();
      });

      // Run initial LLM runner probe in background so startup stays sub-second
      void this.llmRouter
        .probeAll({ force: true })
        .then((snap) => {
          if (snap.activeProvider) {
            this._log(`[agent] Task agent ready (${snap.activeProvider}: ${snap.activeModel || 'default'}).`);
          } else {
            this._log('[agent] No local runner or cloud key detected yet (browser_run_task hidden until available).');
          }
          this._scheduleStateBroadcast();
        })
        .catch(() => {});

      if (pwSnap?.browserMode === 'profile' && !this.config.playwrightCmd) {
        void this.playwright
          .warmupProfile()
          .then((ok) => {
            if (ok) {
              this._log('[playwright] Managed browser profile initialized and ready.');
            }
          })
          .catch(() => {});
      }

      if (this.config.autoOpenDashboard) {
        void open(`http://127.0.0.1:${dashPort}`).catch(() => {});
      }

      if (this.config.updateCheckEnabled && this.settingsStore.get().updateCheckEnabled !== false) {
        void this.checkForUpdates({ bypassCache: false })
          .then((res) => {
            if (res.updateAvailable && this.settingsStore.get().autoUpdateEnabled) {
              void this._maybeTriggerAutoUpdate(res);
            }
          })
          .catch(() => {});
      }
      this._schedulePeriodicAutoUpdate();

      return this.getStatusSnapshot(false, false, { skipAgentProbe: true });
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  /**
   * Writes non-secret runtime metadata to `state.json` so `status` and `stop` can find this instance.
   * Serialized to prevent concurrent `rename()` `EPERM` races on Windows.
   *
   * @returns {Promise<void>}
   */
  _writeStateFile() {
    const run = () => this._writeStateFileNow();
    /** @type {Promise<void>} */
    const prev = this._stateWriteQueue ?? Promise.resolve();
    /** @type {Promise<void>} */
    const next = prev.then(run, run);
    this._stateWriteQueue = next.catch(() => {});
    return next;
  }

  /**
   * Performs a single atomic `state.json` write with transient Windows `EPERM`/`EBUSY` rename retries.
   *
   * @returns {Promise<void>}
   */
  async _writeStateFileNow() {
    if (this._stopping) {
      return;
    }
    const stateDir = path.dirname(this.config.stateFile);
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await chmod(stateDir, 0o700).catch(() => {});
    const mdmSnap = this.mdmManager?.getSnapshot() ?? { pid: null, ipcPort: null };
    const cfSnap = this.cloudflare.getStatus();
    const payload = {
      pid: process.pid,
      startedAt: this._startedAt,
      playwrightPort: this.config.playwrightPort,
      proxyPort: this.gateway.port || this.proxy.getPort(),
      internalProxyPort: this.proxy.getPort(),
      dashboardPort: this.dashboard.getPort(),
      funnelHttpsPort: this.tailscale.httpsPort,
      funnelPath: this.tailscale.funnelPath,
      meshcentralPort:
        this.meshcentral?.getSnapshot().port ??
        this.settingsStore.getReadOnly().services.desktop.meshcentral?.port ??
        4430,
      mdmPid: mdmSnap.pid,
      mdmIpcPort: mdmSnap.ipcPort,
      cloudflaredPid: cfSnap.pid,
      trackedProcesses: processRegistry.listActive().map((p) => ({
        pid: p.pid,
        name: p.name,
        label: p.label,
      })),
    };
    const tmpFile = `${this.config.stateFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (this._stopping) {
        await unlink(tmpFile).catch(() => {});
        return;
      }
      for (let attempt = 1; ; attempt += 1) {
        try {
          await rename(tmpFile, this.config.stateFile);
          break;
        } catch (err) {
          const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
          if (attempt < 5 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
            await new Promise((resolve) => setTimeout(resolve, attempt * 25));
            continue;
          }
          throw err;
        }
      }
      await chmod(this.config.stateFile, 0o600).catch(() => {});
    } catch (err) {
      await unlink(tmpFile).catch(() => {});
      throw err;
    }
  }

  /**
   * Idempotent graceful shutdown deduplicated via `_stopPromise`.
   *
   * @returns {Promise<void>}
   */
  stop() {
    if (this._stopPromise) {
      return this._stopPromise;
    }
    this._stopping = true;
    this._stopPromise = this._performStop();
    return this._stopPromise;
  }

  /**
   * Internal teardown routine.
   *
   * @returns {Promise<void>}
   */
  async _performStop() {
    this.approvalQueue.rejectAll('Server shutting down.');
    if (this._stateBroadcastTimer) {
      clearTimeout(this._stateBroadcastTimer);
      this._stateBroadcastTimer = null;
    }
    if (this._statePersistTimer) {
      clearTimeout(this._statePersistTimer);
      this._statePersistTimer = null;
    }
    if (this._updateCheckTimer) {
      clearInterval(this._updateCheckTimer);
      this._updateCheckTimer = null;
    }
    if (this._updateRetryTimer) {
      clearTimeout(this._updateRetryTimer);
      this._updateRetryTimer = null;
    }
    this._unsubscribeProcessRegistry?.();
    this._unsubscribeProcessRegistry = null;

    const safeStop = async (/** @type {string} */ label, /** @type {() => Promise<unknown>} */ fn) => {
      try {
        await fn();
      } catch (err) {
        this._log(`[shutdown] Warning stopping ${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    await safeStop('trayManager', () => this.trayManager.stopAll());

    const activeTunnelProvider = this.tunnelManager?.provider;
    const isCloudflareActive =
      activeTunnelProvider === 'cloudflare-quick' || activeTunnelProvider === 'cloudflare-named';
    if (this._funnelOwned || isCloudflareActive) {
      this._funnelOwned = false;
      try {
        await this.tunnelManager.disable();
        this._log('[tunnel] Public tunnel disabled cleanly.');
      } catch (err) {
        this._log(`[tunnel] Warning while disabling tunnel: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    await safeStop('gateway', () => this.gateway.stop());
    if (this.automationService) await safeStop('automationService', () => this.automationService.stop());
    if (this.agentsService) await safeStop('agentsService', () => this.agentsService.stop());
    if (this.dbService) await safeStop('dbService', () => this.dbService.stop());
    if (this.sshService) await safeStop('sshService', () => this.sshService.stop());
    if (this.connectorService) await safeStop('connectorService', () => this.connectorService.stop());
    if (this.folderService) await safeStop('folderService', () => this.folderService.stop());
    if (this.terminalService) {
      await safeStop('terminalService', () =>
        this.terminalService.stop({ keepPersistent: this.terminalService.persistSessionsAcrossRestarts })
      );
    }
    if (this.desktopService) await safeStop('desktopService', () => this.desktopService.stop());
    if (this.downloadService) await safeStop('downloadService', () => this.downloadService.stop());
    if (this.browserService) await safeStop('browserService', () => this.browserService.stop());
    await safeStop('dashboard', () => this.dashboard.stop());
    await safeStop('proxy', () => this.proxy.stop());
    await safeStop('playwright', () => this.playwright.stop());
    await safeStop('elevatedHelper', () => this.elevatedHelper.shutdown());
    await safeStop('processRegistry', () => processRegistry.killAll());
    await safeStop('auditLog', async () => {
      await this.auditLog.flush();
      this.auditLog.close();
    });
    await safeStop('pinnedFetchPool', () => closePinnedFetchAgent());
    await safeStop('workerPool', () => destroyWorkerPool());

    await safeStop('keyringStore', () => this.keyringStore.flush());
    await safeStop('oauthServer', () => this.oauthServer.flush());

    if (this._stateWriteQueue) {
      await this._stateWriteQueue.catch(() => {});
    }

    try {
      await unlink(this.config.stateFile);
    } catch {
      // Ignore if already absent.
    }
  }

  /**
   * Returns the current software update status snapshot for dashboard, SSE, and CLI.
   *
   * @returns {Record<string, unknown>}
   */
  getUpdateStatus() {
    return getUpdateStatusImpl(this);
  }

  /**
   * @param {{ bypassCache?: boolean }} [opts]
   * @returns {Promise<Record<string, unknown>>}
   */
  async checkForUpdates(opts = {}) {
    return checkForUpdatesImpl(this, opts);
  }

  /**
   * @param {string | null} [version]
   * @returns {Promise<Record<string, unknown>>}
   */
  async dismissUpdate(version) {
    return dismissUpdateImpl(this, version);
  }

  /**
   * @param {number} [maxLines]
   */
  async getUpdateLogTail(maxLines = 150) {
    return getUpdateLogTailImpl(this, maxLines);
  }

  /**
   * @returns {boolean}
   */
  _isIdleForAutoUpdate() {
    return isIdleForAutoUpdate(this);
  }

  _schedulePeriodicAutoUpdate() {
    return schedulePeriodicAutoUpdate(this);
  }

  /**
   * @param {Record<string, unknown>} status
   */
  async _maybeTriggerAutoUpdate(status) {
    return maybeTriggerAutoUpdate(this, status);
  }

  /**
   * @param {{ auto?: boolean }} [opts]
   */
  async requestUpdate(opts = {}) {
    return requestUpdateImpl(this, opts);
  }

  async requestNightlyUpdate() {
    return requestNightlyUpdateImpl(this);
  }

  /**
   * @param {{ targetVersion?: string, forceCleanGit?: boolean, nightly?: boolean }} [opts]
   * @param {typeof import('node:child_process').spawn} [spawnFn]
   * @returns {Promise<void>}
   */
  async _spawnUpdateDaemon(opts = {}, spawnFn) {
    return spawnUpdateDaemon(this, opts, spawnFn);
  }

  /**
   * @param {typeof import('node:child_process').spawn} [spawnFn]
   * @returns {Promise<void>}
   */
  async _spawnRestartDaemon(spawnFn) {
    return spawnRestartDaemon(this, spawnFn);
  }
}

export const LocalMcpOrchestrator = LocalBrowserMcpOrchestrator;
