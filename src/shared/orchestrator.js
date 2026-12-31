// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { closeSync, existsSync, openSync, statSync } from 'node:fs';
import { chmod, mkdir, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { runPresetProcess } from './preset-runner.js';
import { processRegistry } from './process-registry.js';
import { LlmProviderRouter } from './llm-providers.js';
import { LlmSecretsStore } from './llm-secrets-store.js';
import { ScreenshotGallery } from '../local-browser/mcp-transform.js';
import {
  createNamedProfile,
  deleteNamedProfile,
  deleteStorageState,
  listNamedProfiles,
  listStorageStates,
  readStorageState,
  resolveNamedProfileDir,
  resolveStorageStatePath,
  writeStorageState,
} from '../local-browser/profile-manager.js';
import { closePinnedFetchAgent } from './ssrf-guard.js';
import { destroyWorkerPool } from './worker-pool.js';
import { DesktopNotifier } from './notifier.js';
import { WebhookNotifier } from './webhook-notifier.js';
import { OAuthServer } from './oauth-server.js';
import { launchLocalChromeForCdp, PlaywrightManager } from '../local-browser/playwright-manager.js';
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
import {
  acquireUpdateLock,
  checkForLatestRelease,
  detectInstallMethod,
  readLastUpdateError,
  readUpdateLogTail,
  releaseUpdateLock,
  runUpdatePreflight,
} from './update-manager.js';
import {
  SELF_REPAIR_SERVICE_IDS,
  SERVICE_LABELS,
  runServiceSelfRepair as runServiceSelfRepairImpl,
} from './service-self-repair.js';
import { runWithConcurrency } from './mcp-service-base.js';
import { SERVICE_CATALOG, SERVICE_IDS } from './service-catalog.js';
import { ServiceRegistry } from './service-plugin.js';
import { resolveTaskAgentSettings, SettingsStore } from './settings-store.js';
import { getWindowsStartupStatus, installWindowsStartup, uninstallWindowsStartup } from './startup-installer.js';
import { TailscaleManager } from './tailscale-manager.js';
import { TelemetryTracker } from './telemetry.js';
import { TrayManager } from './tray-manager.js';
import { TunnelManager } from './tunnel-manager.js';

import { getPackageVersion } from './version.js';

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

const CLI_SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'local-mcp.js');
const AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AUTO_UPDATE_BUSY_RETRY_MS = 60 * 1000;
const cachedOrchestratorPkgVersion = getPackageVersion();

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
      approvalEnabled: this.config.approvalEnabled,
      approvalTools: this.config.approvalTools,
      approvalTimeoutMs: this.config.approvalTimeoutMs,
      autoRestartPlaywright: this.config.autoRestartPlaywright,
      auditRetentionDays: this.config.auditRetentionDays,
      screenshotOptimize: this.config.screenshotOptimize,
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
        approvalEnabled: s.approvalEnabled,
        approvalTools: s.approvalTools,
        disabledTools: s.services?.browser?.disabledTools ?? [],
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
      rateLimiter: this.rateLimiter,
      auditLog: this.auditLog,
      approvalQueue: this.approvalQueue,
      screenshotGallery: this.screenshotGallery,
      telemetry: this.telemetry,
      llmRouter: this.llmRouter,
      browserAgent: this.browserAgent,
      dataDir: this.config.dataDir,
      getBrowserEngine: () => this.settingsStore.getReadOnly().browserEngine || 'chrome',
      getRecipeStore: () => this.recipeStore,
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
          const svc = this.registry.get(serviceId);
          if (!svc) {
            throw new Error(`Unknown service "${serviceId}".`);
          }
          await this.applySettings({ services: { [serviceId]: { enabled } } });
          this.gateway.getUnifiedMcp().clearBridgeSessions();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          this._scheduleStateBroadcast();
          return { id: serviceId, enabled, status: svc.getStatus() };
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
      controller: {
        getStatusSnapshot: () => this.getStatusSnapshot(true, true),
        getMetricsSnapshot: () => this.getMetricsSnapshot(),
        getActiveGatewayToken: () => (this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : ''),
        setPaused: async (paused) => {
          const next = paused === undefined ? !this.proxy.isPaused() : paused;
          this.proxy.setPaused(next);
          this._syncTray();
          this._log(`[proxy] Kill-Switch ${next ? 'ENGAGED (paused)' : 'RELEASED (resumed)'}.`);
          return this.getStatusSnapshot(false, false);
        },
        setFunnelEnabled: async (enabled) => {
          const s = this.settingsStore.get();
          if (enabled) {
            const prov = s.tunnelProvider === 'none' ? 'tailscale' : s.tunnelProvider;
            await this.tunnelManager.enable(prov, {
              cloudflareToken: s.tunnelSecrets.cloudflareToken,
              cloudflareHostname: s.cloudflareHostname || null,
            });
            await this.settingsStore.update({ funnelEnabled: true, tunnelProvider: prov });
            this._funnelOwned = prov === 'tailscale';
            this._log(`[tunnel] Enabled (${prov}).`);
          } else {
            await this.tunnelManager.disable();
            await this.settingsStore.update({ funnelEnabled: false });
            this._funnelOwned = false;
            this._log('[tunnel] Public tunnel disabled.');
          }
          this._syncTray();
          return this.getStatusSnapshot(false);
        },
        setStartupEnabled: async (enabled) => {
          if (enabled) {
            const { scriptPath } = await installWindowsStartup({ cliScript: CLI_SCRIPT_PATH });
            this._log(`[startup] Installed Windows login autostart launcher: ${scriptPath}`);
          } else {
            const { removed, scriptPath } = await uninstallWindowsStartup();
            this._log(
              removed
                ? `[startup] Removed Windows login autostart launcher: ${scriptPath}`
                : `[startup] Windows login autostart launcher already absent (${scriptPath}).`
            );
          }
          return this.getStatusSnapshot(false);
        },
        exportSettings: (includeSecrets = true) => this.settingsStore.exportSettings(includeSecrets),
        applySettings: (patch) => this.applySettings(patch),
        updateSettings: (patch) => this.applySettings(patch),
        getAgentStatus: async (force = false) => {
          return this.llmRouter.probeAll({ force });
        },
        probeAgent: async () => {
          await this.llmRouter.probeAll({ force: true });
          this._log('[agent] Re-scanned local & cloud LLM providers.');
          this._scheduleStateBroadcast();
          return this.getStatusSnapshot(false);
        },
        updateLlmSecrets: async (patch) => {
          await this.llmSecretsStore.update(patch);
          this.llmRouter.invalidateCache();
          await this.llmRouter.probeAll({ force: true }).catch(() => {});
          this._log('[agent] Updated LLM provider API keys in config.json.');
          this._scheduleStateBroadcast();
          return this.getStatusSnapshot(false);
        },
        testAgent: async (providerId) => {
          return this.llmRouter.testProvider(providerId);
        },
        decideApproval: async (id, approved, reason, grantOptions) => {
          const found = this.approvalQueue.decide(id, approved, reason, grantOptions);
          const status = await this.getStatusSnapshot(false);
          return { found, status };
        },
        listApprovalGrants: async () => this.approvalQueue.listGrants(),
        revokeApprovalGrant: async (grantId) => {
          const found = this.approvalQueue.revokeGrant(grantId);
          const status = await this.getStatusSnapshot(false);
          return { found, status };
        },
        revokeAllApprovalGrants: async (reason) => {
          const revoked = this.approvalQueue.revokeAllGrants(reason);
          const status = await this.getStatusSnapshot(false);
          return { revoked, status };
        },
        testWebhooks: async (opts) => this.webhookNotifier.sendTest(opts),
        clearScreenshots: async (serviceId) => {
          this.screenshotGallery.clear(serviceId);
          return this.getStatusSnapshot(false);
        },
        rotateToken: async () => {
          const rotated = await this.keyringStore.rotateKey();
          this._log('[auth] Active Master Key rotated live (previous secret immediately returns 403).');
          return { secret: rotated.secret, status: await this.getStatusSnapshot(false) };
        },
        restartPlaywright: async () => {
          this._log('[playwright] Restarting Playwright MCP...');
          await this.playwright.restart();
          return this.getStatusSnapshot(false);
        },
        clearAuditLog: async () => {
          this.auditLog.clear();
          return this.getStatusSnapshot(false);
        },
        getSharedDashboardState: async () => {
          const s = this.settingsStore.getPublic();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const flatUrls = this._buildServiceUrls(activeSecret);
          return {
            settings: s,
            services: this._getServiceStatuses(),
            tunnel: this.tunnelManager.getStatus(),
            linkMode: s.linkMode,
            keys: this.keyringStore.listPublicKeys(),
            pendingOAuth: this.oauthServer.listPendingAuthorizations(),
            oauthClients: this.oauthServer.listClients(),
            urls: {
              sharedPublicMcp: flatUrls.sharedPublicMcp ?? null,
              sharedPublicSse: flatUrls.sharedPublicSse ?? null,
              sharedLocalMcp: flatUrls.sharedLocalMcp ?? null,
            },
            startup: getWindowsStartupStatus(),
            elevatedHelper: this.elevatedHelper.getStatus(),
            dashboardLanUrls: s.dashboardLanEnabled ? getLanDashboardUrls(this.dashboard.getPort()) : [],
            proxy: this.proxy.getStats(),
            agent: await this.llmRouter.probeAll({ force: false }).catch(() => null),
            extraTools: this.gateway.getUnifiedMcp().getExtraToolsStatus(),
            audit: this.auditLog.getRecent(50),
            diagnostics: [...this._startupDiagnostics],
          };
        },
        getFolderDashboardState: async () => {
          const s = this.settingsStore.get();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          await this.folderService._beforeListTools();
          return {
            services: this._getServiceStatuses(),
            mounts: this.folderService.mounts.listMounts(),
            snapshots: this.folderService.snapshots.list(),
            presets: this.folderService.presets,
            semanticSearch: s.services?.folder?.semanticSearch,
            semanticIndex: this.folderService.semanticIndex?.getStatus() ?? null,
            readOnly: this.folderService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            secretGuardEnabled: this.folderService.secretGuardEnabled,
            requireWriteApproval: this.folderService.requireWriteApproval,
            shellEnabled: this.folderService.shellEnabled,
            enableOpenApi: Boolean(this.settingsStore.get().services?.folder?.enableOpenApi),
            disabledTools: Array.from(this.folderService.disabledTools),
            availableTools: this.folderService.listActiveTools(),
            registeredTools: this.folderService.listRegisteredTools(),
            extraTools: this.folderService.getExtraToolsStatus(),
            jobs: this.folderService.listJobs(),
            audit: this.auditLog.getRecent(80).filter((e) => e.transport === 'folder'),
            urls: {
              publicBase: allUrls.publicBase,
              dashboard: allUrls.dashboard,
              openApiUrl: allUrls.folderOpenApiUrl,
            },
            linkMode: s.linkMode,
            proxy: this.proxy.getStats(),
            tunnel: this.tunnelManager.getStatus(),
            telemetry: this.folderService.getTelemetry(),
            taskAgent: resolveTaskAgentSettings(s, 'folder'),
            agent: await this.llmRouter.probeAll({ force: false, serviceId: 'folder' }).catch(() => null),
            settings: {
              dashboardSetupDismissed: s.dashboardSetupDismissed,
              dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
              dashboardCollapsedSections: s.dashboardCollapsedSections,
              dashboardSetupSteps: s.dashboardSetupSteps,
            },
          };
        },
        getTerminalDashboardState: async () => {
          const s = this.settingsStore.get();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          await this.terminalService._beforeListTools();
          return {
            services: this._getServiceStatuses(),
            sessions: this.terminalService.pty.listSessions(),
            readOnly: this.terminalService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            approvalRequired: this.terminalService.approvalRequired,
            allowElevated: this.terminalService.allowElevated,
            persistSessionsAcrossRestarts: this.terminalService.persistSessionsAcrossRestarts,
            elevatedHelper: this.elevatedHelper.getStatus(),
            enableOpenApi: Boolean(s.services?.terminal?.enableOpenApi),
            maxSessions: this.terminalService.pty.maxSessions,
            idleTimeoutMs: this.terminalService.pty.idleTimeoutMs,
            presets: this.terminalService.presets,
            disabledTools: Array.from(this.terminalService.disabledTools),
            availableTools: this.terminalService.listActiveTools(),
            registeredTools: this.terminalService.listRegisteredTools(),
            extraTools: this.terminalService.getExtraToolsStatus(),
            audit: this.auditLog.getRecent(80).filter((e) => String(e.transport) === 'terminal'),
            urls: {
              sharedPublicMcp: allUrls.sharedPublicMcp,
              sharedLocalMcp: allUrls.sharedLocalMcp,
              openApiUrl: allUrls.terminalOpenApiUrl,
            },
            linkMode: s.linkMode,
            proxy: this.proxy.getStats(),
            telemetry: this.terminalService.getTelemetry(),
            taskAgent: resolveTaskAgentSettings(s, 'terminal'),
            agent: await this.llmRouter.probeAll({ force: false, serviceId: 'terminal' }).catch(() => null),
            settings: {
              dashboardSetupDismissed: s.dashboardSetupDismissed,
              dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
              dashboardSetupSteps: s.dashboardSetupSteps,
              dashboardCollapsedSections: s.dashboardCollapsedSections,
            },
          };
        },
        getDataDir: () => this.config.dataDir,
        stopAllPersistentTerminalSessions: async () => {
          await this.terminalService.pty.stopAllPersistentSessions();
        },
        updateTerminalSettings: async (patch) => {
          if (typeof patch.readOnly === 'boolean') this.terminalService.readOnly = patch.readOnly;
          if (typeof patch.approvalRequired === 'boolean') {
            this.terminalService.approvalRequired = patch.approvalRequired;
          }
          if (typeof patch.persistSessionsAcrossRestarts === 'boolean') {
            this.terminalService.persistSessionsAcrossRestarts = patch.persistSessionsAcrossRestarts;
          }
          if (typeof patch.maxSessions === 'number' && Number.isFinite(patch.maxSessions)) {
            this.terminalService.pty.maxSessions = Math.min(32, Math.max(1, Math.round(patch.maxSessions)));
          }
          if (typeof patch.idleTimeoutMs === 'number' && Number.isFinite(patch.idleTimeoutMs)) {
            this.terminalService.pty.idleTimeoutMs = Math.max(10_000, Math.round(patch.idleTimeoutMs));
          }
          if (Array.isArray(patch.disabledTools)) {
            this.terminalService.disabledTools = new Set(patch.disabledTools.map(String));
          }
          await this.settingsStore.update({
            services: /** @type {any} */ ({
              terminal: {
                readOnly: this.terminalService.readOnly,
                approvalRequired: this.terminalService.approvalRequired,
                persistSessionsAcrossRestarts: this.terminalService.persistSessionsAcrossRestarts,
                maxSessions: this.terminalService.pty.maxSessions,
                idleTimeoutMs: this.terminalService.pty.idleTimeoutMs,
                disabledTools: Array.from(this.terminalService.disabledTools),
                ...(typeof patch.enableOpenApi === 'boolean' ? { enableOpenApi: patch.enableOpenApi } : {}),
              },
            }),
          });
          this.terminalService.notifyToolsListChanged();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return { ok: true };
        },
        killTerminalSession: async (sessionId) => {
          const killed = await this.terminalService.pty.killSession(sessionId);
          return { killed };
        },
        updateTerminalPresets: async (presets) => {
          const list = Array.isArray(presets) ? presets : [];
          const seenNames = new Set();
          /** @type {import('../local-terminal/tools.js').TerminalPreset[]} */
          const normalized = [];
          for (let idx = 0; idx < list.length; idx++) {
            const p = list[idx];
            const name = String(p?.name ?? '').trim();
            if (!name) {
              const err = new Error('Preset name cannot be empty.');
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            const command = String(p?.command ?? '').trim();
            if (!command) {
              const err = new Error(`Preset "${name}" command cannot be empty.`);
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            const key = name.toLowerCase();
            if (seenNames.has(key)) {
              const err = new Error(`Duplicate preset name "${name}".`);
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            seenNames.add(key);
            const rawArgs = Array.isArray(p?.args) ? p.args : [];
            const args = rawArgs.map((/** @type {unknown} */ a) => String(a));
            normalized.push({
              id: typeof p?.id === 'string' && p.id.trim() ? p.id.trim() : `preset_${idx}_${name}`,
              name,
              command,
              args,
            });
          }
          this.terminalService.presets = normalized;
          await this.settingsStore.update({
            services: /** @type {any} */ ({
              terminal: {
                presets: normalized.map((p) => ({ name: p.name, command: p.command, args: [...p.args] })),
              },
            }),
          });
          this.terminalService.notifyToolsListChanged();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return { presets: this.terminalService.presets };
        },
        runTerminalPreset: async (presetId, cwd, params) => {
          if (this.terminalService.readOnly || this.settingsStore.get().readOnlyMode) {
            const err = new Error('Command presets are blocked in Read-Only mode.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
            throw err;
          }
          const key = String(presetId || '').trim();
          const preset = this.terminalService.presets.find((p) => p.id === key || p.name === key);
          if (!preset) {
            const err = new Error(`Unknown command preset "${key}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          let resolvedCwd = process.cwd();
          if (typeof cwd === 'string' && cwd.trim()) {
            const rawCwd = cwd.trim();
            if (rawCwd.includes('\0')) {
              const err = new Error('Invalid working directory.');
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            const candidate = path.resolve(rawCwd);
            const safety = validateMountPathSafety(candidate);
            if (!safety.safe) {
              const err = new Error(`Unsafe working directory: ${safety.reason || candidate}`);
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            let isDir;
            try {
              isDir = statSync(safety.resolvedPath).isDirectory();
            } catch {
              isDir = false;
            }
            if (!isDir) {
              const err = new Error(`Working directory does not exist: ${candidate}`);
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            resolvedCwd = safety.resolvedPath;
          }
          const { stdout, stderr } = await runPresetProcess(preset, {
            cwd: resolvedCwd,
            timeoutMs: 60_000,
            maxBuffer: 2 * 1024 * 1024,
            params,
          });
          this.terminalService._telemetry.commandsExecuted += 1;
          return { ok: true, preset: preset.name, cwd: resolvedCwd, stdout, stderr };
        },
        getDesktopDashboardState: async () => {
          const s = this.settingsStore.get();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          await this.desktopService._beforeListTools();
          return {
            services: this._getServiceStatuses(),
            readOnly: this.desktopService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            allowScreenCapture: this.desktopService.allowScreenCapture,
            allowClipboardWrite: this.desktopService.allowClipboardWrite,
            allowDesktopInput: this.desktopService.allowDesktopInput,
            allowElevated: this.desktopService.allowElevated,
            hudOverlayEnabled: this.desktopService.hudOverlayEnabled,
            hudStatus: this.desktopService.hudController.getStatus(),
            cornerFailsafeEnabled: this.desktopService.cornerFailsafeEnabled,
            escapeKillSwitchEnabled: this.desktopService.escapeKillSwitchEnabled,
            blockAltF4: this.desktopService.blockAltF4,
            maxInputActionsPerMinute: this.desktopService.maxInputActionsPerMinute,
            inputBackend: this.desktopService.inputAdapter.backendName,
            elevatedHelper: this.elevatedHelper.getStatus(),
            enableOpenApi: Boolean(s.services?.desktop?.enableOpenApi),
            maxImageWidth: this.desktopService.maxImageWidth,
            imageQuality: this.desktopService.imageQuality,
            disabledTools: Array.from(this.desktopService.disabledTools),
            availableTools: this.desktopService.listActiveTools(),
            registeredTools: this.desktopService.listRegisteredTools(),
            extraTools: this.desktopService.getExtraToolsStatus(),
            audit: this.auditLog.getRecent(80).filter((e) => String(e.transport) === 'desktop'),
            urls: {
              sharedPublicMcp: allUrls.sharedPublicMcp,
              sharedLocalMcp: allUrls.sharedLocalMcp,
              openApiUrl: allUrls.desktopOpenApiUrl,
            },
            linkMode: s.linkMode,
            proxy: this.proxy.getStats(),
            telemetry: this.desktopService.getTelemetry(),
            screenshots: this.screenshotGallery.list('desktop'),
            meshcentral: this.meshcentral.getSnapshot(),
            meshcentralSettings: s.services.desktop.meshcentral,
            meshcentralCert: (await import('../../scripts/setup-meshcentral.mjs')).inspectMeshCentralWebCert(
              this.meshcentral.getPaths()
            ),
            meshcentralLogs: this.meshcentral.getLogs().slice(-100),
            taskAgent: resolveTaskAgentSettings(s, 'desktop'),
            agent: await this.llmRouter.probeAll({ force: false, serviceId: 'desktop' }).catch(() => null),
            settings: {
              dashboardSetupDismissed: s.dashboardSetupDismissed,
              dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
              dashboardSetupSteps: s.dashboardSetupSteps,
              dashboardCollapsedSections: s.dashboardCollapsedSections,
            },
          };
        },
        updateDesktopSettings: async (patch) => {
          if (patch.meshcentral && typeof patch.meshcentral === 'object' && !Array.isArray(patch.meshcentral)) {
            if (this._desktopOpPromise) {
              const err = new Error('A Remote Desktop operation is already in progress. Please wait and retry.');
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
              throw err;
            }
          }
          const nextDesktopPatch = {
            readOnly: typeof patch.readOnly === 'boolean' ? patch.readOnly : this.desktopService.readOnly,
            allowScreenCapture:
              typeof patch.allowScreenCapture === 'boolean'
                ? patch.allowScreenCapture
                : this.desktopService.allowScreenCapture,
            allowClipboardWrite:
              typeof patch.allowClipboardWrite === 'boolean'
                ? patch.allowClipboardWrite
                : this.desktopService.allowClipboardWrite,
            allowDesktopInput:
              typeof patch.allowDesktopInput === 'boolean'
                ? patch.allowDesktopInput
                : this.desktopService.allowDesktopInput,
            hudOverlayEnabled:
              typeof patch.hudOverlayEnabled === 'boolean'
                ? patch.hudOverlayEnabled
                : this.desktopService.hudOverlayEnabled,
            cornerFailsafeEnabled:
              typeof patch.cornerFailsafeEnabled === 'boolean'
                ? patch.cornerFailsafeEnabled
                : this.desktopService.cornerFailsafeEnabled,
            escapeKillSwitchEnabled:
              typeof patch.escapeKillSwitchEnabled === 'boolean'
                ? patch.escapeKillSwitchEnabled
                : this.desktopService.escapeKillSwitchEnabled,
            blockAltF4: typeof patch.blockAltF4 === 'boolean' ? patch.blockAltF4 : this.desktopService.blockAltF4,
            maxInputActionsPerMinute:
              typeof patch.maxInputActionsPerMinute === 'number' && Number.isFinite(patch.maxInputActionsPerMinute)
                ? Math.min(1000, Math.max(10, Math.round(patch.maxInputActionsPerMinute)))
                : this.desktopService.maxInputActionsPerMinute,
            maxImageWidth:
              typeof patch.maxImageWidth === 'number' && Number.isFinite(patch.maxImageWidth)
                ? Math.min(3840, Math.max(320, Math.round(patch.maxImageWidth)))
                : this.desktopService.maxImageWidth,
            imageQuality:
              typeof patch.imageQuality === 'number' && Number.isFinite(patch.imageQuality)
                ? Math.min(100, Math.max(20, Math.round(patch.imageQuality)))
                : this.desktopService.imageQuality,
            disabledTools: Array.isArray(patch.disabledTools)
              ? patch.disabledTools.map(String)
              : Array.from(this.desktopService.disabledTools),
            ...(typeof patch.enableOpenApi === 'boolean' ? { enableOpenApi: patch.enableOpenApi } : {}),
            ...(patch.meshcentral && typeof patch.meshcentral === 'object' && !Array.isArray(patch.meshcentral)
              ? { meshcentral: patch.meshcentral }
              : {}),
          };
          const updated = await this.settingsStore.update({
            services: /** @type {any} */ ({
              desktop: nextDesktopPatch,
            }),
          });
          const persistedDesktop = updated.services.desktop;
          this.desktopService.readOnly = persistedDesktop.readOnly;
          this.desktopService.allowScreenCapture = persistedDesktop.allowScreenCapture;
          this.desktopService.allowClipboardWrite = persistedDesktop.allowClipboardWrite;
          this.desktopService.allowDesktopInput = persistedDesktop.allowDesktopInput;
          this.desktopService.hudOverlayEnabled = persistedDesktop.hudOverlayEnabled;
          this.desktopService.cornerFailsafeEnabled = persistedDesktop.cornerFailsafeEnabled;
          this.desktopService.escapeKillSwitchEnabled = persistedDesktop.escapeKillSwitchEnabled;
          this.desktopService.blockAltF4 = persistedDesktop.blockAltF4;
          this.desktopService.maxInputActionsPerMinute = persistedDesktop.maxInputActionsPerMinute;
          this.desktopService.maxImageWidth = persistedDesktop.maxImageWidth;
          this.desktopService.imageQuality = persistedDesktop.imageQuality;
          this.desktopService.disabledTools = new Set(persistedDesktop.disabledTools);
          this.desktopService.syncInputSafetySettings();
          if (!persistedDesktop.allowDesktopInput || persistedDesktop.readOnly || updated.readOnlyMode) {
            await this.desktopService.inputAdapter.abortAll().catch(() => {});
            this.desktopService.hudController.stop();
          }
          /** @type {string | undefined} */
          let warning;
          if (patch.meshcentral && typeof patch.meshcentral === 'object' && !Array.isArray(patch.meshcentral)) {
            const { serverSettingsChanged } = this.meshcentral.updateSettings(updated.services.desktop.meshcentral);
            try {
              const { syncMeshCentralConfigFile } = await import('../../scripts/setup-meshcentral.mjs');
              await syncMeshCentralConfigFile(this.meshcentral.getPaths(), updated.services.desktop.meshcentral);
            } catch (syncErr) {
              const syncMsg = syncErr instanceof Error ? syncErr.message : String(syncErr);
              warning = `Failed to sync MeshCentral config.json: ${syncMsg}`;
            }
            if (
              this.desktopService.getStatus().state === 'running' &&
              (serverSettingsChanged || patch.restartMeshCentral === true)
            ) {
              if (!updated.services.desktop.meshcentral.enabled) {
                await this.meshcentral.stop().catch(() => {});
              } else {
                if (this._desktopOpPromise) {
                  await this._desktopOpPromise.catch(() => {});
                }
                this._log('[meshcentral] Server settings changed; restarting MeshCentral...');
                const op = this.meshcentral.restart();
                this._desktopOpPromise = op;
                try {
                  await op;
                } catch (err) {
                  const restartMsg = err instanceof Error ? err.message : String(err);
                  warning = warning ? `${warning}; ${restartMsg}` : restartMsg;
                } finally {
                  if (this._desktopOpPromise === op) this._desktopOpPromise = null;
                }
              }
            }
          }
          this.desktopService.notifyToolsListChanged();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return warning ? { ok: true, warning } : { ok: true };
        },
        launchRemoteDesktop: async ({ requestHost, clientIp }) => {
          const s = this.settingsStore.get();
          const effectiveRo = Boolean(this.desktopService.readOnly || s.readOnlyMode);
          if (effectiveRo) {
            return {
              ok: false,
              statusCode: 403,
              error: 'Launch Remote Desktop is disabled while Read-Only mode is active.',
            };
          }
          const snap = this.meshcentral.getSnapshot();
          if (!snap.enabled || snap.state !== 'running') {
            return {
              ok: false,
              statusCode: 503,
              error: `MeshCentral is not running (state: ${snap.state}).`,
            };
          }
          if (!this.desktopService.meshctrl) {
            return {
              ok: false,
              statusCode: 503,
              error: 'MeshCentral client is not available.',
            };
          }
          const startedAt = Date.now();
          try {
            const created = await this.desktopService.meshctrl.createShare({
              requestHost: requestHost ?? null,
            });
            this.desktopService._telemetry.remoteSessionsCreated += 1;
            this.auditLog.record(
              {
                clientIp: clientIp || '127.0.0.1',
                httpMethod: 'POST',
                transport: 'desktop',
                path: '/api/desktop/remote/launch',
                rpcMethod: 'dashboard/remote_launch',
                toolName: 'remote_desktop_launch',
                argsSummary: JSON.stringify({
                  nodeId: created.nodeId,
                  durationMinutes: created.durationMinutes,
                  type: created.type,
                  interactive: created.interactive,
                  consent: created.consent,
                }),
                statusCode: 200,
                durationMs: Date.now() - startedAt,
                outcome: 'allowed',
                note: `Created share ${created.shareId} (URL redacted)`,
              },
              this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
            );
            return {
              ok: true,
              statusCode: 200,
              url: created.url,
              shareId: created.shareId,
              expiresAt: created.expiresAt,
              nodeId: created.nodeId,
            };
          } catch (err) {
            const { redactMeshCentralLog } = await import('../local-desktop/meshcentral-manager.js');
            const message = redactMeshCentralLog(err instanceof Error ? err.message : String(err), [
              this.meshcentral.getPaths().loginKeyFile,
            ]);
            return {
              ok: false,
              statusCode: 503,
              error: message,
            };
          }
        },
        listRemoteDesktopDevices: async () => {
          const snap = this.meshcentral.getSnapshot();
          if (!snap.enabled || snap.state !== 'running' || !this.desktopService.meshctrl) {
            return {
              ok: true,
              devices: [],
              localNodeId: snap.localNodeId,
              agentEnrolled: snap.agentEnrolled,
              agentOnline: snap.agentOnline,
              meshcentralState: snap.state,
            };
          }
          try {
            const devices = await this.desktopService.meshctrl.listDevices();
            const updatedSnap = this.meshcentral.getSnapshot();
            return {
              ok: true,
              devices,
              localNodeId: updatedSnap.localNodeId,
              agentEnrolled: updatedSnap.agentEnrolled,
              agentOnline: updatedSnap.agentOnline,
              meshcentralState: updatedSnap.state,
            };
          } catch (err) {
            return {
              ok: false,
              devices: [],
              localNodeId: snap.localNodeId,
              agentEnrolled: snap.agentEnrolled,
              agentOnline: snap.agentOnline,
              meshcentralState: snap.state,
              error: (await import('../local-desktop/meshcentral-manager.js')).redactMeshCentralLog(
                err instanceof Error ? err.message : String(err),
                [this.meshcentral.getPaths().loginKeyFile]
              ),
            };
          }
        },
        listRemoteDesktopShares: async () => {
          const snap = this.meshcentral.getSnapshot();
          if (!snap.enabled || snap.state !== 'running' || !this.desktopService.meshctrl) {
            return {
              ok: true,
              shares: [],
              nodeId: snap.localNodeId,
              meshcentralState: snap.state,
            };
          }
          try {
            const res = await this.desktopService.meshctrl.listShares();
            return {
              ok: true,
              nodeId: res.nodeId,
              meshcentralState: snap.state,
              shares: res.shares.map((s) => ({
                shareId: s.shareId,
                name: s.name,
                type: s.type,
                viewOnly: s.viewOnly,
                consent: s.consent,
                startTime: s.startTime,
                expiresAt: s.expiresAt,
                durationMinutes: s.durationMinutes,
              })),
            };
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            if (/not enrolled/i.test(rawMsg)) {
              return {
                ok: true,
                shares: [],
                nodeId: null,
                meshcentralState: snap.state,
              };
            }
            return {
              ok: false,
              shares: [],
              nodeId: snap.localNodeId,
              meshcentralState: snap.state,
              error: (await import('../local-desktop/meshcentral-manager.js')).redactMeshCentralLog(rawMsg, [
                this.meshcentral.getPaths().loginKeyFile,
              ]),
            };
          }
        },
        revokeRemoteDesktopShare: async ({ shareId, clientIp }) => {
          const cleaned = String(shareId ?? '').trim();
          if (!/^[A-Za-z0-9_-]{4,64}$/.test(cleaned)) {
            return {
              ok: false,
              statusCode: 400,
              error: 'Invalid shareId. Must be 4–64 alphanumeric, hyphen, or underscore characters.',
            };
          }
          const snap = this.meshcentral.getSnapshot();
          if (!snap.enabled || snap.state !== 'running' || !this.desktopService.meshctrl) {
            return {
              ok: false,
              statusCode: 503,
              error: `MeshCentral is not running (state: ${snap.state}).`,
            };
          }
          const startedAt = Date.now();
          try {
            const res = await this.desktopService.meshctrl.revokeShare(cleaned);
            this.auditLog.record(
              {
                clientIp: clientIp || '127.0.0.1',
                httpMethod: 'POST',
                transport: 'desktop',
                path: '/api/desktop/remote/revoke',
                rpcMethod: 'dashboard/remote_revoke',
                toolName: 'remote_desktop_share_revoke',
                argsSummary: JSON.stringify({ nodeId: res.nodeId, shareId: res.shareId }),
                statusCode: 200,
                durationMs: Date.now() - startedAt,
                outcome: 'allowed',
                note: `Revoked active share link ${res.shareId}`,
              },
              this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
            );
            return { ok: true, statusCode: 200, shareId: res.shareId, nodeId: res.nodeId };
          } catch (err) {
            const { redactMeshCentralLog } = await import('../local-desktop/meshcentral-manager.js');
            const msg = redactMeshCentralLog(err instanceof Error ? err.message : String(err), [
              this.meshcentral.getPaths().loginKeyFile,
            ]);
            return { ok: false, statusCode: 503, error: msg };
          }
        },
        getMeshCentralLogs: async ({ limit = 100 } = {}) => {
          const { redactMeshCentralLog } = await import('../local-desktop/meshcentral-manager.js');
          const snap = this.meshcentral.getSnapshot();
          const keyFile = this.meshcentral.getPaths().loginKeyFile;
          const allLogs = this.meshcentral.getLogs();
          const sliced = allLogs.slice(-limit).map((entry) => ({
            timestamp: entry.timestamp,
            stream: entry.stream,
            text: redactMeshCentralLog(entry.text, [keyFile]),
          }));
          return {
            ok: true,
            state: snap.state,
            total: allLogs.length,
            logs: sliced,
          };
        },
        installRemoteDesktopAgent: async ({ isLoopback }) => {
          if (this._desktopOpPromise) {
            return {
              ok: false,
              statusCode: 409,
              error: 'Another Remote Desktop operation is already in progress. Please wait and retry.',
            };
          }
          const { installLocalMeshAgent } = await import('../local-desktop/meshagent-installer.js');
          const op = installLocalMeshAgent({
            manager: this.meshcentral,
            client: this.desktopService.meshctrl,
            isLoopback,
            dashboardPort: this.dashboard.getPort() || this.config.dashboardPort,
            tailscaleBin: this.config.tailscaleBin,
            elevatedHelper: this.elevatedHelper,
          });
          this._desktopOpPromise = op;
          try {
            return await op;
          } finally {
            if (this._desktopOpPromise === op) this._desktopOpPromise = null;
          }
        },
        uninstallRemoteDesktopAgent: async ({ isLoopback }) => {
          if (this._desktopOpPromise) {
            return {
              ok: false,
              statusCode: 409,
              error: 'Another Remote Desktop operation is already in progress. Please wait and retry.',
            };
          }
          const { uninstallLocalMeshAgent } = await import('../local-desktop/meshagent-installer.js');
          const op = uninstallLocalMeshAgent({
            manager: this.meshcentral,
            client: this.desktopService.meshctrl,
            isLoopback,
            dashboardPort: this.dashboard.getPort() || this.config.dashboardPort,
            elevatedHelper: this.elevatedHelper,
          });
          this._desktopOpPromise = op;
          try {
            return await op;
          } finally {
            if (this._desktopOpPromise === op) this._desktopOpPromise = null;
          }
        },
        revokeAllRemoteDesktopShares: async ({ clientIp } = {}) => {
          const snap = this.meshcentral.getSnapshot();
          if (!snap.enabled || snap.state !== 'running') {
            return {
              ok: false,
              statusCode: 503,
              error: `MeshCentral is not running (state: ${snap.state}).`,
            };
          }
          const startedAt = Date.now();
          /** @type {number} */
          let revoked;
          /** @type {string | null} */
          let nodeId;
          if (this.desktopService.meshctrl) {
            try {
              const res = await this.desktopService.meshctrl.revokeAllShares();
              revoked = res.revoked;
              nodeId = res.nodeId;
            } catch {
              const fallback = await this.meshcentral.revokeAllActiveShares();
              revoked = fallback.revoked;
              nodeId = this.meshcentral.getSnapshot().localNodeId;
            }
          } else {
            const fallback = await this.meshcentral.revokeAllActiveShares();
            revoked = fallback.revoked;
            nodeId = this.meshcentral.getSnapshot().localNodeId;
          }
          this.auditLog.record(
            {
              clientIp: clientIp || '127.0.0.1',
              httpMethod: 'POST',
              transport: 'desktop',
              path: '/api/desktop/remote/revoke-all',
              rpcMethod: 'dashboard/remote_revoke_all',
              toolName: 'remote_desktop_revoke_all',
              argsSummary: JSON.stringify({ nodeId, revoked }),
              statusCode: 200,
              durationMs: Date.now() - startedAt,
              outcome: 'allowed',
              note: `Revoked ${revoked} active share link(s)`,
            },
            this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
          );
          return { ok: true, statusCode: 200, revoked, nodeId };
        },
        restartMeshCentral: async () => {
          if (this._desktopOpPromise) {
            const err = new Error('Another Remote Desktop operation is already in progress.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
            throw err;
          }
          const op = this.meshcentral.restart();
          this._desktopOpPromise = op;
          try {
            await op;
          } finally {
            if (this._desktopOpPromise === op) this._desktopOpPromise = null;
          }
          return { status: this.meshcentral.getSnapshot() };
        },
        getConnectorDashboardState: async () => {
          const s = this.settingsStore.get();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          await this.connectorService._beforeListTools();
          return {
            services: this._getServiceStatuses(),
            navServices: this._getServiceStatuses(),
            enabled: this.connectorService.enabled,
            state: this.connectorService.state,
            readOnly: this.connectorService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            enableOpenApi: Boolean(s.services?.connector?.enableOpenApi),
            disabledTools: Array.from(this.connectorService.disabledTools),
            tools: this.connectorService.listRegisteredTools(),
            availableTools: this.connectorService.listActiveTools(),
            registeredTools: this.connectorService.listRegisteredTools(),
            extraTools: this.connectorService.getExtraToolsStatus(),
            audit: this.auditLog.getRecent(80).filter((e) => String(e.transport) === 'connector'),
            urls: {
              sharedPublicMcp: allUrls.sharedPublicMcp,
              sharedLocalMcp: allUrls.sharedLocalMcp,
              openApiUrl: allUrls.connectorOpenApiUrl,
            },
            dashboardBaseUrl: allUrls.dashboard,
            linkMode: s.linkMode,
            proxy: this.proxy.getStats(),
            telemetry: this.connectorService.getTelemetry(),
            connectorSettings: this.settingsStore.getPublic().services.connector,
            connections: this.connectorService
              .getConnectionStore()
              .listPublic()
              .map((c) => ({ ...c, circuit: this.connectorService.getCircuitState(c.id) })),
            federatedServers: this.connectorService.getMcpFederation().getStatus(),
            webhookEvents: this.connectorService.listInboundWebhookEvents({ limit: 50 }),
            credentialProfiles: this.connectorService.listCredentialProfiles(),
            publicOrigin: (() => {
              const pubUrl = allUrls.sharedPublicMcp || allUrls.sharedLocalMcp || '';
              try {
                return pubUrl ? new URL(pubUrl).origin : '';
              } catch {
                return '';
              }
            })(),
            taskAgent: resolveTaskAgentSettings(s, 'connector'),
            agent: await this.llmRouter.probeAll({ force: false, serviceId: 'connector' }).catch(() => null),
            userSettings: this.settingsStore.getPublic(),
            collapsedSections: s.dashboardCollapsedSections ?? {},
            paused: this.proxy.isPaused(),
          };
        },
        updateConnectorSettings: async (patch) => {
          await this.applySettings({ services: { connector: patch } });
          return { ok: true, settings: this.settingsStore.getPublic().services.connector };
        },
        connectorUpsert: async (connInput) => {
          const saved = await this.connectorService.getConnectionStore().upsert(connInput, { allowSecrets: false });
          return { connection: this.connectorService.getConnectionStore().toPublic(saved) };
        },
        connectorSetSecrets: async (id, secrets) => {
          if (secrets && typeof secrets === 'object' && 'serviceAccountJson' in secrets && secrets.serviceAccountJson) {
            const saved = await this.connectorService.importServiceAccountJson(
              id,
              /** @type {string | Record<string, unknown>} */ (secrets.serviceAccountJson)
            );
            return { connection: this.connectorService.getConnectionStore().toPublic(saved) };
          }
          const saved = await this.connectorService.getConnectionStore().setSecrets(id, secrets);
          return { connection: this.connectorService.getConnectionStore().toPublic(saved) };
        },
        getDbDashboardState: async () => {
          const s = this.settingsStore.get();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          const status = this.dbService.getStatus();
          return {
            services: this._getServiceStatuses(),
            status,
            enabled: this.dbService.enabled,
            state: this.dbService.state,
            readOnly: this.dbService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            enableOpenApi: Boolean(s.services?.db?.enableOpenApi),
            disabledTools: Array.from(this.dbService.disabledTools),
            settings: this.settingsStore.getPublic(),
            tools: this.dbService.listRegisteredTools(),
            extraTools: this.dbService.getExtraToolsStatus(),
            audit: this.auditLog
              .getRecent(80)
              .filter((e) => String(e.transport) === 'db' || String(e.toolName || '').startsWith('db_')),
            pendingApprovals: this.approvalQueue.getPending(),
            urls: {
              sharedPublicMcp: allUrls.sharedPublicMcp,
              sharedLocalMcp: allUrls.sharedLocalMcp,
              openApiUrl: allUrls.dbOpenApiUrl,
            },
            proxy: this.proxy.getStats(),
            collapsedSections: s.dashboardCollapsedSections ?? {},
            paused: this.proxy.isPaused(),
          };
        },
        updateDbSettings: async (patch) => {
          await this.applySettings({ services: { db: patch } });
          return { ok: true, settings: this.settingsStore.getPublic().services.db };
        },
        dbUpsert: async (connInput) => {
          const connection = await this.dbService.getConnectionStore().upsert(connInput);
          return { connection };
        },
        dbSetSecrets: async (id, secrets) => {
          const connection = await this.dbService.getConnectionStore().setSecrets(id, secrets);
          return { connection };
        },
        dbDelete: async (id) => this.dbService.getConnectionStore().delete(id),
        dbToggle: async (id, enabled) => {
          const connection = await this.dbService.getConnectionStore().toggle(id, enabled);
          return { connection };
        },
        dbTest: async (id) => this.dbService.testConnection(id),
        getSshDashboardState: async () => {
          const s = this.settingsStore.get();
          const sshCfg = this.sshService.hostStore.getSettings();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          return {
            services: this._getServiceStatuses(),
            enabled: this.sshService.enabled,
            state: this.sshService.state,
            readOnly: this.sshService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            openApiEnabled: Boolean(/** @type {any} */ (sshCfg).enableOpenApi),
            openApiUrl: allUrls.sshOpenApiUrl,
            settings: sshCfg,
            sharedSettings: this.settingsStore.getPublic(),
            hosts: this.sshService.hostStore.listHosts({ forAi: false }),
            tools: this.sshService.listRegisteredTools(),
            telemetry: this.sshService.getHealth().details?.telemetry || {},
            auditEntries: this.auditLog
              .getRecent(80)
              .filter((e) => String(e.transport) === 'ssh' || String(e.toolName || '').startsWith('ssh_')),
            dashboardSections: s.dashboardCollapsedSections ?? {},
            paused: this.proxy.isPaused(),
          };
        },
        updateSshSettings: async (patch) => {
          await this.applySettings(/** @type {any} */ ({ services: { ssh: patch } }));
          return { ok: true, settings: this.sshService.hostStore.getSettings() };
        },
        sshUpsertHost: async (host) => {
          const saved = await this.sshService.hostStore.upsertHost(host);
          return /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (saved));
        },
        sshDeleteHost: async (id) => {
          this.authCooldown.clearTarget('ssh', id);
          this.sshService.sshClient.evictHost?.(id);
          return this.sshService.hostStore.deleteHost(id);
        },
        sshSetSecrets: async (id, secrets, opts) => {
          await this.sshService.hostStore.setHostSecrets(id, /** @type {any} */ (secrets), /** @type {any} */ (opts));
          this.authCooldown.clearTarget('ssh', id);
          return { ok: true };
        },
        sshTestHost: async (id, opts) => {
          const host = this.sshService.hostStore.resolveHost(id);
          if (!host) throw new Error(`Unknown SSH host "${id}".`);
          return this.sshService.sshClient.testConnection(host, opts);
        },
        sshImportConfig: async (opts) => {
          let rawText = opts.content;
          if (!rawText && opts.format === 'ssh-config') {
            rawText = await readFile(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
          }
          if (!rawText) throw new Error('No SSH config or Ansible inventory content provided.');
          if (opts.format === 'ansible') {
            const { parseAnsibleInventory } = await import('../local-ssh/config-importer.js');
            const parsed = parseAnsibleInventory(rawText);
            const res = await this.sshService.hostStore.importHosts(parsed.hosts, parsed.groups);
            return { ...res, warnings: parsed.warnings };
          }
          const { parseSshConfig } = await import('../local-ssh/config-importer.js');
          const parsed = await parseSshConfig(rawText);
          const res = await this.sshService.hostStore.importHosts(parsed.hosts);
          return { ...res, warnings: parsed.warnings };
        },
        sshExecBatch: async (hostIds, command) => {
          const startedAt = Date.now();
          if (this.sshService.readOnly || this.settingsStore.get().readOnlyMode) {
            this.sshService._telemetry.blockedRequests += 1;
            const err = new Error('SSH batch execution is blocked while Local SSH or global Read-Only mode is active.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
            throw err;
          }
          const targets = hostIds.slice(0, 10);
          const concurrency = Math.min(3, Math.max(1, targets.length));
          const results = await runWithConcurrency(targets, concurrency, async (ref) => {
            const host = this.sshService.hostStore.resolveHost(ref);
            if (!host) {
              this.sshService._telemetry.blockedRequests += 1;
              return { ok: false, hostId: ref, host: ref, stderr: 'Host not found', exitCode: -1 };
            }
            if (host.enabled === false) {
              this.sshService._telemetry.blockedRequests += 1;
              return { ok: false, hostId: host.id, host: host.name, stderr: 'Host is disabled', exitCode: -1 };
            }
            try {
              const r = await this.sshService.sshClient.execCommand(host, command);
              this.sshService._telemetry.commandsExecuted += 1;
              return { ok: r.exitCode === 0, hostId: host.id, host: host.name, ...r };
            } catch (err) {
              return {
                ok: false,
                hostId: host.id,
                host: host.name,
                stderr: err instanceof Error ? err.message : String(err),
                exitCode: -1,
              };
            }
          });
          const failedHostIds = results.filter((r) => !r.ok).map((r) => String(r.hostId));
          const succeeded = results.length - failedHostIds.length;
          this.auditLog.record({
            toolName: 'dashboard_ssh_exec_batch',
            transport: 'ssh',
            clientIp: '127.0.0.1',
            path: '/api/ssh/exec-batch',
            statusCode: failedHostIds.length === 0 ? 200 : 207,
            httpMethod: 'POST',
            rpcMethod: 'dashboard/ssh_exec_batch',
            argsSummary: `${targets.length} host(s): ${String(command).slice(0, 120)}`,
            outcome: failedHostIds.length === 0 ? 'allowed' : 'error',
            durationMs: Date.now() - startedAt,
            note: `${succeeded}/${results.length} succeeded`,
          });
          return {
            ok: failedHostIds.length === 0,
            total: results.length,
            succeeded,
            failed: failedHostIds.length,
            failedHostIds,
            durationMs: Date.now() - startedAt,
            results,
          };
        },
        getAutomationDashboardState: async () => {
          const s = this.settingsStore.get();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          const status = this.automationService.getStatus();
          const store = this.automationService.getWorkflowStore();
          const runner = this.automationService.getWorkflowRunner();
          const scheduler = this.automationService.getScheduler();
          const { serializeWorkflowDocument } = await import('../local-automation/schema.js');
          const workflows = store.list().map((wf) => {
            const analysis = runner.analyzeWorkflow(wf);
            return {
              id: wf.id,
              name: wf.name,
              description: wf.description,
              enabled: wf.enabled,
              exposeAsTool: wf.exposeAsTool,
              stepCount: wf.steps.length,
              writeStepCount: analysis.writeSteps.length,
              requiredScopes: analysis.requiredScopes,
              schedule: wf.schedule ?? null,
              sourceYaml: serializeWorkflowDocument(wf, 'yaml'),
              definition: wf,
            };
          });
          return {
            services: this._getServiceStatuses(),
            status,
            enabled: this.automationService.enabled,
            state: this.automationService.state,
            readOnly: this.automationService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            enableOpenApi: Boolean(s.services?.automation?.enableOpenApi),
            disabledTools: Array.from(this.automationService.disabledTools),
            settings: this.settingsStore.getPublic(),
            tools: this.automationService.listRegisteredTools(),
            extraTools: this.automationService.getExtraToolsStatus(),
            workflows,
            schedules: scheduler.listSchedules(),
            activeRuns: runner.getActiveRuns(),
            recentRuns: store.listRuns({ limit: 30 }),
            audit: this.auditLog
              .getRecent(80)
              .filter(
                (e) =>
                  String(e.transport) === 'automation' ||
                  String(e.toolName || '').startsWith('automation_') ||
                  String(e.toolName || '').startsWith('macro_')
              ),
            recentToolCalls: this.auditLog
              .getRecent(80)
              .filter(
                (e) =>
                  e.outcome === 'allowed' &&
                  e.toolName &&
                  !String(e.toolName).startsWith('automation_') &&
                  !String(e.toolName).startsWith('macro_')
              )
              .slice(0, 25)
              .map((e, idx) => ({
                id: String(e.id || `call-${idx}`),
                ts: String(e.timestamp || ''),
                timestamp: String(e.timestamp || ''),
                service: String(e.transport || 'browser'),
                transport: String(e.transport || 'browser'),
                toolName: String(e.toolName || ''),
                argsSummary: String(e.argsSummary || ''),
                argsPayload: e.argsPayload,
                outcome: String(e.outcome || ''),
                statusCode: typeof e.statusCode === 'number' ? e.statusCode : undefined,
                clientIp: String(e.clientIp || ''),
                durationMs: typeof e.durationMs === 'number' ? e.durationMs : undefined,
                note: String(e.note || ''),
                rpcMethod: String(e.rpcMethod || ''),
              })),
            pendingApprovals: this.approvalQueue.getPending(),
            openApiUrl: allUrls.automationOpenApiUrl,
            urls: {
              sharedPublicMcp: allUrls.sharedPublicMcp,
              sharedLocalMcp: allUrls.sharedLocalMcp,
              openApiUrl: allUrls.automationOpenApiUrl,
            },
            proxy: this.proxy.getStats(),
            collapsedSections: s.dashboardCollapsedSections ?? {},
            paused: this.proxy.isPaused(),
          };
        },
        updateAutomationSettings: async (patch) => {
          await this.applySettings({ services: { automation: patch } });
          return { ok: true, settings: this.settingsStore.getPublic().services.automation };
        },
        automationSaveWorkflow: async (payload) => {
          const store = this.automationService.getWorkflowStore();
          const format = payload.format === 'json' ? 'json' : 'yaml';
          const saved = store.upsert(
            typeof payload.source === 'string' ? payload.source : (payload.workflow ?? payload),
            { format }
          );
          this.automationService.syncWorkflows();
          return { workflow: saved };
        },
        automationRotateWebhookSecret: async (id) => {
          if (!this.automationService) throw new Error('Local Automation service is not enabled.');
          return this.automationService.rotateWebhookSecret(id);
        },
        automationDeleteWebhookSecret: async (id) => {
          if (!this.automationService) throw new Error('Local Automation service is not enabled.');
          return this.automationService.deleteWebhookSecret(id);
        },
        automationDeleteWorkflow: async (id) => {
          const deleted = this.automationService.getWorkflowStore().delete(id);
          if (deleted) this.automationService.deleteWebhookSecret(id);
          this.automationService.syncWorkflows();
          return { deleted, id };
        },
        automationDryRunWorkflow: async (id, inputs = {}) => {
          const wf = this.automationService.getWorkflowStore().get(id);
          if (!wf) throw new Error(`Workflow "${id}" not found.`);
          const plan = this.automationService.getWorkflowRunner().dryRun(wf, inputs);
          return { plan };
        },
        automationRunWorkflow: async (id, inputs = {}) => {
          const wf = this.automationService.getWorkflowStore().get(id);
          if (!wf) throw new Error(`Workflow "${id}" not found.`);
          const runner = this.automationService.getWorkflowRunner();
          const analysis = runner.analyzeWorkflow(wf);
          const run = await runner.run(wf, {
            inputs,
            trigger: 'manual',
            callerScopes: [...analysis.requiredScopes, 'automation:read', 'automation:write'],
          });
          return { run };
        },
        automationCancelRun: async (runId) => {
          const cancelled = this.automationService.getWorkflowRunner().cancelRun(runId);
          return { cancelled, runId };
        },
        automationToggleSchedule: async (id, enabled) => {
          const store = this.automationService.getWorkflowStore();
          const wf = store.get(id);
          if (!wf) throw new Error(`Workflow "${id}" not found.`);
          if (!wf.schedule) throw new Error(`Workflow "${id}" does not define a schedule.`);
          const updated = store.updateSchedule(id, { enabled: Boolean(enabled) });
          this.automationService.syncWorkflows();
          return { id: updated.id, enabled: Boolean(updated.schedule?.enabled) };
        },
        connectorDelete: async (id) => {
          await this.connectorService.getConnectionStore().delete(id);
          return { deleted: true, id };
        },
        connectorToggle: async (id, enabled) => {
          const saved = await this.connectorService.getConnectionStore().toggle(id, enabled);
          return { connection: this.connectorService.getConnectionStore().toPublic(saved) };
        },
        connectorTest: async (id) => {
          return /** @type {Promise<Record<string, unknown>>} */ (
            this.connectorService.callTool('connection_test', { id }, { scopes: ['connector:read'] })
          );
        },
        connectorActionMutate: async (payload) => {
          const connId = typeof payload.connectionId === 'string' ? payload.connectionId : '';
          const op = payload.op === 'delete' ? 'delete' : 'upsert';
          if (op === 'delete') {
            const actionId = typeof payload.actionId === 'string' ? payload.actionId : '';
            const saved = await this.connectorService.getConnectionStore().deleteAction(connId, actionId);
            return { connection: this.connectorService.getConnectionStore().toPublic(saved) };
          }
          const saved = await this.connectorService
            .getConnectionStore()
            .upsertAction(connId, /** @type {Record<string, unknown>} */ (payload.action ?? {}));
          return { connection: this.connectorService.getConnectionStore().toPublic(saved) };
        },
        connectorOauthStart: async (id, redirectUri) => {
          const conn = this.connectorService.getConnectionStore().get(id);
          if (!conn) throw new Error(`Connection "${id}" not found.`);
          const { url } = this.connectorService.getOAuthManager().startAuthorization(conn, redirectUri);
          return { authorizeUrl: url };
        },
        connectorOauthCallback: async (params) => {
          const res = await this.connectorService.getOAuthManager().handleCallback(params);
          if (!res.ok) {
            throw new Error(res.error || 'OAuth authorization failed.');
          }
          return { connectionId: res.connectionId };
        },
        connectorOauthDisconnect: async (id) => {
          const conn = this.connectorService.getConnectionStore().get(id);
          if (!conn) throw new Error(`Connection "${id}" not found.`);
          await this.connectorService.getOAuthManager().disconnect(conn);
          return { disconnected: true, id };
        },
        getConnectorMcpStatus: async () => {
          return { servers: this.connectorService.getMcpFederation().getStatus() };
        },
        refreshConnectorMcp: async (id) => {
          const tools = await this.connectorService.getMcpFederation().refreshTools(id);
          this.connectorService._syncProjectedMcpTools();
          return { id, toolCount: tools.length, tools: tools.map((t) => t.upstreamName) };
        },
        connectorPolicyDryRun: async (payload) => {
          return this.connectorService.policyDryRun(payload);
        },
        connectorPlayground: async (payload) => {
          return this.connectorService.executePlaygroundRequest(payload);
        },
        connectorClearCache: async (connectionId) => {
          return this.connectorService.clearHttpCache(connectionId);
        },
        connectorResetCircuit: async (connectionId) => {
          return this.connectorService.resetCircuit(connectionId);
        },
        connectorAckWebhookEvent: async (eventId) => {
          const event = this.connectorService.ackInboundWebhookEvent(eventId);
          if (!event) throw new Error(`Inbound webhook event "${eventId}" not found.`);
          return { event };
        },
        connectorReplayWebhookEvent: async (eventId) => {
          const event = this.connectorService.replayInboundWebhookEvent(eventId);
          if (!event) throw new Error(`Inbound webhook event "${eventId}" not found.`);
          return { event };
        },
        connectorListCredentials: async () => {
          return { credentialProfiles: this.connectorService.listCredentialProfiles() };
        },
        connectorUpsertCredential: async (profileInput) => {
          const saved = await this.connectorService.upsertCredentialProfile(profileInput);
          return { credentialProfile: saved };
        },
        connectorSetCredentialSecrets: async (id, secrets) => {
          const saved = await this.connectorService.setCredentialProfileSecrets(id, secrets);
          return { credentialProfile: saved };
        },
        connectorDeleteCredential: async (id) => {
          await this.connectorService.deleteCredentialProfile(id);
          return { deleted: true, id };
        },
        connectorCreateCredentialFromConnection: async (payload) => {
          const connectionId = typeof payload?.connectionId === 'string' ? payload.connectionId : '';
          return this.connectorService.createCredentialProfileFromConnection(connectionId, {
            id:
              typeof payload?.profileId === 'string'
                ? payload.profileId
                : typeof payload?.id === 'string'
                  ? payload.id
                  : undefined,
            name:
              typeof payload?.profileName === 'string'
                ? payload.profileName
                : typeof payload?.name === 'string'
                  ? payload.name
                  : undefined,
            allowedTokenOrigins: Array.isArray(payload?.allowedTokenOrigins)
              ? payload.allowedTokenOrigins.map(String)
              : undefined,
            bindSourceConnection:
              typeof payload?.bindSourceConnection === 'boolean' ? payload.bindSourceConnection : true,
          });
        },
        disconnectConnectorMcp: async (id) => {
          await this.connectorService.getMcpFederation().disconnect(id);
          this.connectorService._syncProjectedMcpTools();
          return { disconnected: true, id };
        },
        getDownloadDashboardState: async () => {
          const s = this.settingsStore.get();
          const activeSecret = this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : '';
          const allUrls = this._buildServiceUrls(activeSecret);
          await this.downloadService._beforeListTools();
          const mdmSnap = this.mdmManager.getSnapshot();
          /** @type {import('../local-download/mdm-client.js').MdmListAnswer} */
          let liveList = { downloads: [], speed: 0, queues: ['main'], categories: [], free: 0 };
          if (mdmSnap.state === 'running') {
            liveList = await this.mdmManager
              .getIpcClient()
              .list()
              .catch(() => liveList);
          }
          return {
            services: this._getServiceStatuses(),
            readOnly: this.downloadService.readOnly || s.readOnlyMode,
            globalReadOnly: s.readOnlyMode,
            enableOpenApi: Boolean(s.services?.download?.enableOpenApi),
            disabledTools: Array.from(this.downloadService.disabledTools),
            availableTools: this.downloadService.listActiveTools(),
            registeredTools: this.downloadService.listRegisteredTools(),
            extraTools: this.downloadService.getExtraToolsStatus(),
            audit: this.auditLog.getRecent(80).filter((e) => String(e.transport) === 'download'),
            urls: {
              sharedPublicMcp: allUrls.sharedPublicMcp,
              sharedLocalMcp: allUrls.sharedLocalMcp,
              openApiUrl: allUrls.downloadOpenApiUrl,
            },
            linkMode: s.linkMode,
            proxy: this.proxy.getStats(),
            telemetry: this.downloadService.getTelemetry(),
            downloadSettings: s.services.download,
            mdm: mdmSnap,
            downloads:
              s.services.download.redactUrlsInAudit !== false
                ? await (async () => {
                    const { sanitizeUrlForAudit } = await import('../local-download/policy.js');
                    return liveList.downloads.map((d) => ({
                      ...d,
                      url: d.url ? sanitizeUrlForAudit(String(d.url)) : d.url,
                    }));
                  })()
                : liveList.downloads,
            speed: liveList.speed,
            queues: liveList.queues,
            categories: liveList.categories,
            freeDiskBytes: liveList.free,
            mdmLogs: this.mdmManager.getLogs(100),
            taskAgent: resolveTaskAgentSettings(s, 'download'),
            agent: await this.llmRouter.probeAll({ force: false, serviceId: 'download' }).catch(() => null),
            settings: {
              dashboardSetupDismissed: s.dashboardSetupDismissed,
              dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
              dashboardSetupSteps: s.dashboardSetupSteps,
              dashboardCollapsedSections: s.dashboardCollapsedSections,
            },
          };
        },
        updateDownloadSettings: async (patch) => {
          if (typeof patch.defaultDownloadDir === 'string') {
            const rawDir = patch.defaultDownloadDir.trim();
            if (rawDir) {
              if (/[\r\n\0]/.test(rawDir)) {
                const err = new Error('Invalid defaultDownloadDir: control characters are not permitted.');
                /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
                throw err;
              }
              const safety = validateMountPathSafety(rawDir);
              if (!safety.safe) {
                const err = new Error(`Unsafe defaultDownloadDir: ${safety.reason || 'path is not permitted.'}`);
                /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
                throw err;
              }
            }
          }
          if (Array.isArray(patch.allowedDownloadDirs)) {
            for (const item of patch.allowedDownloadDirs) {
              if (typeof item !== 'string') continue;
              const rawDir = item.trim();
              if (!rawDir) continue;
              if (/[\r\n\0]/.test(rawDir)) {
                const err = new Error('Invalid allowedDownloadDirs entry: control characters are not permitted.');
                /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
                throw err;
              }
              const safety = validateMountPathSafety(rawDir);
              if (!safety.safe) {
                const err = new Error(
                  `Unsafe allowedDownloadDirs entry "${rawDir}": ${safety.reason || 'path is not permitted.'}`
                );
                /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
                throw err;
              }
            }
          }
          const prevEnabled = Boolean(this.settingsStore.get().services.download?.enabled);
          const updated = await this.settingsStore.update({
            services: /** @type {any} */ ({ download: patch }),
          });
          const dl = updated.services.download;
          this.downloadService.enabled = dl.enabled;
          this.downloadService.trayEnabled = dl.trayEnabled;
          this.downloadService.readOnly = dl.readOnly;
          this.downloadService.disabledTools = new Set(dl.disabledTools);
          const { runtimeSettingsChanged } = this.mdmManager.updateSettings(dl);
          if (dl.enabled && !prevEnabled) {
            await this.downloadService.start().catch(() => {});
          } else if (!dl.enabled && prevEnabled) {
            await this.downloadService.stop().catch(() => {});
          }
          /** @type {string | undefined} */
          let warning;
          if (this._mdmInstallPromise || this.mdmManager.getSnapshot().state === 'installing') {
            warning = 'MDM installation is in progress; restart deferred until install completes.';
          } else if (runtimeSettingsChanged || patch.restartMdm === true) {
            if (!dl.enabled || !dl.autoStartSidecar) {
              await this.mdmManager.stop().catch(() => {});
            } else {
              try {
                await this.mdmManager.restart();
              } catch (err) {
                warning = err instanceof Error ? err.message : String(err);
              }
            }
          }
          this.downloadService.notifyToolsListChanged();
          this.gateway.getUnifiedMcp().clearBridgeSessions();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return warning ? { ok: true, warning } : { ok: true };
        },
        listBrowserProfiles: async ({ engine } = {}) => {
          const settings = this.settingsStore.get();
          const targetEngine =
            typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
          const profiles = await listNamedProfiles(this.config.dataDir, targetEngine);
          return {
            ok: true,
            engine: targetEngine,
            activeProfile: settings.browserProfileName,
            profiles,
          };
        },
        createBrowserProfile: async ({ engine, name } = {}) => {
          const settings = this.settingsStore.get();
          const targetEngine =
            typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
          const profileName = typeof name === 'string' ? name.trim().toLowerCase() : '';
          const dir = await createNamedProfile(this.config.dataDir, targetEngine, profileName);
          const profiles = await listNamedProfiles(this.config.dataDir, targetEngine);
          return { ok: true, engine: targetEngine, name: profileName, path: dir, profiles };
        },
        deleteBrowserProfile: async ({ engine, name } = {}) => {
          const settings = this.settingsStore.get();
          const targetEngine =
            typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
          const profileName = typeof name === 'string' ? name.trim().toLowerCase() : '';
          const deleted = await deleteNamedProfile(this.config.dataDir, targetEngine, profileName);
          if (deleted && settings.browserProfileName === profileName && settings.browserEngine === targetEngine) {
            await this.applySettings({ browserProfileName: 'default' });
          }
          const profiles = await listNamedProfiles(this.config.dataDir, targetEngine);
          return { ok: true, engine: targetEngine, name: profileName, deleted, profiles };
        },
        launchLocalChromeCdp: async ({ isLoopback, port } = {}) => {
          if (!isLoopback) {
            const err = new Error('Launching local Chrome for CDP is restricted to loopback requests.');
            /** @type {any} */ (err).statusCode = 403;
            throw err;
          }
          const parsedPort = Number.isInteger(port) ? Number(port) : 9222;
          const result = launchLocalChromeForCdp({ dataDir: this.config.dataDir, port: parsedPort });
          return { ok: result.launched, ...result };
        },
        listBrowserStorageStates: async ({ engine } = {}) => {
          const settings = this.settingsStore.get();
          const targetEngine =
            typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
          const states = await listStorageStates(this.config.dataDir, targetEngine);
          return {
            ok: true,
            engine: targetEngine,
            activeStorageState: settings.storageStateName || '',
            states,
          };
        },
        importBrowserStorageState: async ({ engine, name, state, isLoopback } = {}) => {
          if (!isLoopback) {
            const err = new Error('Importing browser storage state is restricted to loopback requests.');
            /** @type {any} */ (err).statusCode = 403;
            throw err;
          }
          if (!state || typeof state !== 'object' || Array.isArray(state)) {
            throw new Error('Storage state must be a JSON object.');
          }
          const settings = this.settingsStore.get();
          const targetEngine =
            typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
          const stateName = typeof name === 'string' ? name.trim().toLowerCase() : '';
          await writeStorageState(
            this.config.dataDir,
            targetEngine,
            stateName,
            /** @type {Record<string, unknown>} */ (state)
          );
          const states = await listStorageStates(this.config.dataDir, targetEngine);
          return { ok: true, engine: targetEngine, name: stateName, states };
        },
        exportBrowserStorageState: async ({ engine, name, isLoopback } = {}) => {
          if (!isLoopback) {
            const err = new Error('Exporting browser storage state is restricted to loopback requests.');
            /** @type {any} */ (err).statusCode = 403;
            throw err;
          }
          const settings = this.settingsStore.get();
          const targetEngine =
            typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
          const stateName = typeof name === 'string' ? name.trim().toLowerCase() : '';
          const state = await readStorageState(this.config.dataDir, targetEngine, stateName);
          return { ok: true, engine: targetEngine, name: stateName, state };
        },
        deleteBrowserStorageState: async ({ engine, name } = {}) => {
          const settings = this.settingsStore.get();
          const targetEngine =
            typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
          const stateName = typeof name === 'string' ? name.trim().toLowerCase() : '';
          const deleted = await deleteStorageState(this.config.dataDir, targetEngine, stateName);
          if (deleted && settings.storageStateName === stateName && settings.browserEngine === targetEngine) {
            await this.applySettings({ storageStateName: null });
          }
          const states = await listStorageStates(this.config.dataDir, targetEngine);
          return { ok: true, engine: targetEngine, name: stateName, deleted, states };
        },
        installMdmSidecar: async ({ isLoopback, version } = {}) => {
          if (!isLoopback) {
            return {
              ok: false,
              statusCode: 403,
              reason: 'loopback_required',
              manualCommand: 'npm run setup:mdm',
              error: 'MDM installation must be triggered from loopback (127.0.0.1) or via CLI: npm run setup:mdm',
            };
          }
          if (this._mdmInstallPromise) {
            return this._mdmInstallPromise;
          }
          const runInstall = (async () => {
            const wasRunning = this.mdmManager.getSnapshot().state === 'running';
            await this.mdmManager.stop().catch(() => {});
            this.mdmManager.setInstalling(true);
            try {
              const { installMdmPortable } = await import('../local-download/mdm-installer.js');
              const res = await installMdmPortable({
                binDir: this.config.mdmBinDir,
                ...(typeof version === 'string' && version.trim() ? { version: version.trim() } : {}),
              });
              this.mdmManager.setInstalling(false);
              const dl = this.settingsStore.get().services.download;
              if (dl.enabled && (dl.autoStartSidecar || wasRunning)) {
                await this.mdmManager.start().catch(() => {});
              }
              return { ok: true, statusCode: 200, install: res, mdm: this.mdmManager.getSnapshot() };
            } catch (err) {
              this.mdmManager.setInstalling(false);
              return {
                ok: false,
                statusCode: 500,
                error: err instanceof Error ? err.message : String(err),
                mdm: this.mdmManager.getSnapshot(),
              };
            } finally {
              this._mdmInstallPromise = null;
            }
          })();
          this._mdmInstallPromise = runInstall;
          return runInstall;
        },
        runMdmSelfCheck: async () => {
          const snap = this.mdmManager.getSnapshot();
          if (!snap.installed || !snap.appBin) {
            return { ok: false, statusCode: 404, error: 'Mister Download Manager is not installed yet.' };
          }
          const { runMdmSelfCheck } = await import('../local-download/mdm-installer.js');
          const res = await runMdmSelfCheck(snap.appBin);
          return { ok: res.headlessReady, statusCode: 200, selfCheck: res };
        },
        updateMdmHelpers: async ({ isLoopback } = {}) => {
          if (!isLoopback) {
            return { ok: false, statusCode: 403, error: 'Helper updates must be run from loopback (127.0.0.1).' };
          }
          try {
            const res = await this.mdmManager.getCliClient().updateHelpers();
            return { statusCode: 200, ...res };
          } catch (err) {
            return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
          }
        },
        restartMdmSidecar: async () => {
          if (this._mdmInstallPromise || this.mdmManager.getSnapshot().state === 'installing') {
            return {
              ok: false,
              statusCode: 409,
              error: 'MDM installation is currently in progress. Wait for install to finish before restarting.',
            };
          }
          try {
            await this.mdmManager.restart();
            return { ok: true, statusCode: 200, mdm: this.mdmManager.getSnapshot() };
          } catch (err) {
            return {
              ok: false,
              statusCode: 400,
              error: err instanceof Error ? err.message : String(err),
              mdm: this.mdmManager.getSnapshot(),
            };
          }
        },
        getMdmLogs: async ({ limit = 100 } = {}) => {
          const { redactMdmLog } = await import('../local-download/mdm-manager.js');
          const snap = this.mdmManager.getSnapshot();
          const all = this.mdmManager.getLogs();
          const sliced = all.slice(-limit).map((entry) => ({
            timestamp: entry.timestamp,
            stream: entry.stream,
            text: redactMdmLog(entry.text),
          }));
          return { ok: true, state: snap.state, total: all.length, logs: sliced };
        },
        pickDownloadFolder: async ({ isLoopback } = {}) => {
          if (!isLoopback) {
            return { ok: false, statusCode: 403, error: 'Native folder picker is only available from loopback.' };
          }
          const { pickFolderNative } = await import('../local-folder/folder-picker.js');
          const chosen = await pickFolderNative();
          if (!chosen) return { ok: true, cancelled: true };
          const dl = this.settingsStore.get().services.download;
          const { resolveAllowedDownloadDir } = await import('../local-download/policy.js');
          const dirCheck = resolveAllowedDownloadDir(chosen, { ...dl, defaultDownloadDir: chosen });
          if (!dirCheck.ok) {
            return { ok: false, statusCode: 400, error: dirCheck.reason };
          }
          return { ok: true, cancelled: false, path: dirCheck.dir };
        },
        addDownloadFromDashboard: async ({ url, name, dir, category, queue, later, clientIp } = {}) => {
          const s = this.settingsStore.get();
          const dl = s.services.download;
          if (this.downloadService.readOnly || s.readOnlyMode) {
            return {
              ok: false,
              statusCode: 403,
              error: 'Adding downloads is disabled while Read-Only mode is active.',
            };
          }
          const snap = this.mdmManager.getSnapshot();
          if (snap.state !== 'running') {
            return { ok: false, statusCode: 503, error: `MDM sidecar is not running (state: ${snap.state}).` };
          }
          const { validateDownloadUrl, resolveAllowedDownloadDir, validateDownloadFilename } =
            await import('../local-download/policy.js');
          const urlCheck = await validateDownloadUrl(String(url ?? ''), dl, {
            resolveRedirects: dl.blockInternalUrls !== false,
          });
          if (!urlCheck.ok) {
            return { ok: false, statusCode: 400, error: urlCheck.reason };
          }
          const dirCheck = resolveAllowedDownloadDir(typeof dir === 'string' ? dir : undefined, dl);
          if (!dirCheck.ok) {
            return { ok: false, statusCode: 400, error: dirCheck.reason };
          }
          const nameCheck = validateDownloadFilename(typeof name === 'string' ? name : undefined);
          if (!nameCheck.ok) {
            return { ok: false, statusCode: 400, error: nameCheck.reason };
          }
          if (typeof dl.minFreeDiskBytes === 'number' && dl.minFreeDiskBytes > 0) {
            /** @type {number | null} */
            let freeBytes = null;
            try {
              const listRes = await this.mdmManager.getIpcClient().list();
              if (typeof listRes.free === 'number' && Number.isFinite(listRes.free)) {
                freeBytes = listRes.free;
              }
            } catch {
              try {
                const sf = await statfs(dirCheck.dir);
                freeBytes = Number(sf.bavail) * Number(sf.bsize);
              } catch {
                return {
                  ok: false,
                  statusCode: 503,
                  error: 'Unable to verify free disk space before starting download.',
                };
              }
            }
            const { checkMinFreeDisk } = await import('../local-download/policy.js');
            const diskCheck = checkMinFreeDisk(freeBytes ?? -1, dl);
            if (!diskCheck.ok) {
              return { ok: false, statusCode: 400, error: diskCheck.reason };
            }
          }
          const startedAt = Date.now();
          let res;
          try {
            res = await this.mdmManager.getIpcClient().add({
              url: urlCheck.url,
              dir: dirCheck.dir,
              ...(nameCheck.name ? { name: nameCheck.name } : {}),
              ...(typeof category === 'string' && category ? { category } : {}),
              ...(typeof queue === 'string' && queue ? { queue } : {}),
              ...(typeof later === 'boolean' ? { later } : {}),
              silent: true,
            });
          } catch (err) {
            const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
            const statusCode = code === 'invalid_argument' ? 400 : 502;
            return { ok: false, statusCode, error: err instanceof Error ? err.message : String(err) };
          }
          this.downloadService._telemetry.downloadsAdded += 1;
          const sanitized = this.downloadService.sanitizeAuditArgs('download_add', {
            url: urlCheck.url,
            dir: dirCheck.dir,
          });
          this.auditLog.record(
            {
              clientIp: clientIp || '127.0.0.1',
              httpMethod: 'POST',
              transport: 'download',
              path: '/api/download/add',
              rpcMethod: 'dashboard/download_add',
              toolName: 'download_add',
              argsSummary: JSON.stringify(sanitized).slice(0, 200),
              statusCode: 200,
              durationMs: Date.now() - startedAt,
              outcome: 'allowed',
              note: null,
            },
            this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
          );
          return { ok: true, statusCode: 200, result: res };
        },
        actDownloadFromDashboard: async ({ action, ids, clientIp } = {}) => {
          const validActions = new Set(['pause', 'start', 'remove', 'delete']);
          if (typeof action !== 'string' || !validActions.has(action)) {
            return { ok: false, statusCode: 400, error: `Invalid download action "${String(action ?? '')}".` };
          }
          const numericIds = Array.isArray(ids) ? ids.map(Number) : [];
          if (numericIds.length === 0 || numericIds.some((n) => !Number.isInteger(n) || n < 0)) {
            return { ok: false, statusCode: 400, error: 'ids must be a non-empty array of non-negative integers.' };
          }
          const s = this.settingsStore.get();
          const effectiveRo = Boolean(this.downloadService.readOnly || s.readOnlyMode);
          if (effectiveRo && action !== 'pause') {
            return {
              ok: false,
              statusCode: 403,
              error: `Action "${action}" is blocked while Read-Only mode is active.`,
            };
          }
          const snap = this.mdmManager.getSnapshot();
          if (snap.state !== 'running') {
            return { ok: false, statusCode: 503, error: `MDM sidecar is not running (state: ${snap.state}).` };
          }
          const startedAt = Date.now();
          let res;
          try {
            res = await this.mdmManager
              .getIpcClient()
              .act(/** @type {'pause' | 'start' | 'remove' | 'delete'} */ (action), numericIds);
          } catch (err) {
            const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
            const statusCode = code === 'invalid_argument' ? 400 : 502;
            return { ok: false, statusCode, error: err instanceof Error ? err.message : String(err) };
          }
          this.auditLog.record(
            {
              clientIp: clientIp || '127.0.0.1',
              httpMethod: 'POST',
              transport: 'download',
              path: '/api/download/action',
              rpcMethod: `dashboard/download_${String(action)}`,
              toolName: `download_${String(action)}`,
              argsSummary: JSON.stringify({ action, ids }),
              statusCode: 200,
              durationMs: Date.now() - startedAt,
              outcome: 'allowed',
              note: null,
            },
            this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
          );
          return { ok: true, statusCode: 200, result: res };
        },
        controlDownloadQueueFromDashboard: async ({ action, queue, clientIp } = {}) => {
          if (action !== 'start_queue' && action !== 'stop_queue') {
            return { ok: false, statusCode: 400, error: `Invalid queue action "${String(action ?? '')}".` };
          }
          const s = this.settingsStore.get();
          const effectiveRo = Boolean(this.downloadService.readOnly || s.readOnlyMode);
          if (effectiveRo && action !== 'stop_queue') {
            return { ok: false, statusCode: 403, error: 'Starting queues is blocked while Read-Only mode is active.' };
          }
          const snap = this.mdmManager.getSnapshot();
          if (snap.state !== 'running') {
            return { ok: false, statusCode: 503, error: `MDM sidecar is not running (state: ${snap.state}).` };
          }
          const startedAt = Date.now();
          let res;
          try {
            res = await this.mdmManager
              .getIpcClient()
              .queueControl(
                /** @type {'start_queue' | 'stop_queue'} */ (action),
                typeof queue === 'string' ? queue : undefined
              );
          } catch (err) {
            const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
            const statusCode = code === 'invalid_argument' ? 400 : 502;
            return { ok: false, statusCode, error: err instanceof Error ? err.message : String(err) };
          }
          this.auditLog.record(
            {
              clientIp: clientIp || '127.0.0.1',
              httpMethod: 'POST',
              transport: 'download',
              path: '/api/download/queue',
              rpcMethod: `dashboard/${String(action)}`,
              toolName: 'download_queue_control',
              argsSummary: JSON.stringify({ action, queue }),
              statusCode: 200,
              durationMs: Date.now() - startedAt,
              outcome: 'allowed',
              note: null,
            },
            this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
          );
          return { ok: true, statusCode: 200, result: res };
        },
        updateSharedSettings: async (patch) => {
          const sPatch = /** @type {Record<string, unknown>} */ ({});
          if (patch.linkMode === 'oauth' || patch.linkMode === 'token') sPatch.linkMode = patch.linkMode;
          if (typeof patch.cloudflareHostname === 'string') sPatch.cloudflareHostname = patch.cloudflareHostname;
          if (typeof patch.cloudflareToken === 'string' || patch.cloudflareToken === null) {
            sPatch.tunnelSecrets = { cloudflareToken: patch.cloudflareToken };
          }
          if (typeof patch.readOnlyMode === 'boolean') sPatch.readOnlyMode = patch.readOnlyMode;
          if (typeof patch.notifyEnabled === 'boolean') sPatch.notifyEnabled = patch.notifyEnabled;
          if (patch.webhooks && typeof patch.webhooks === 'object' && !Array.isArray(patch.webhooks)) {
            sPatch.webhooks = patch.webhooks;
          }
          if (typeof patch.trayEnabled === 'boolean') sPatch.trayEnabled = patch.trayEnabled;
          if (typeof patch.autoOpenDashboard === 'boolean') sPatch.autoOpenDashboard = patch.autoOpenDashboard;
          if (typeof patch.updateCheckEnabled === 'boolean') sPatch.updateCheckEnabled = patch.updateCheckEnabled;
          if (typeof patch.autoUpdateEnabled === 'boolean') sPatch.autoUpdateEnabled = patch.autoUpdateEnabled;
          if (typeof patch.dashboardLanEnabled === 'boolean') sPatch.dashboardLanEnabled = patch.dashboardLanEnabled;
          if (typeof patch.dashboardLanAllowlist === 'string')
            sPatch.dashboardLanAllowlist = patch.dashboardLanAllowlist;
          if (
            typeof patch.auditRetentionDays === 'number' &&
            Number.isInteger(patch.auditRetentionDays) &&
            patch.auditRetentionDays >= 1 &&
            patch.auditRetentionDays <= 365
          ) {
            sPatch.auditRetentionDays = patch.auditRetentionDays;
          }
          const updated = await this.settingsStore.update(sPatch);
          if (updated.readOnlyMode) {
            this.approvalQueue.revokeAllGrants('Global Read-Only mode enabled.');
            await this.elevatedHelper.onGlobalReadOnly();
          }
          if (typeof patch.readOnlyMode === 'boolean') {
            this.folderService?.notifyToolsListChanged();
            this.terminalService?.notifyToolsListChanged();
            this.desktopService?.notifyToolsListChanged();
            this.downloadService?.notifyToolsListChanged();
            this.connectorService?.notifyToolsListChanged();
            this.dbService?.notifyToolsListChanged();
            this.automationService?.notifyToolsListChanged();
            this.sshService?.notifyToolsListChanged();
            this.gateway.getUnifiedMcp().notifyToolsListChanged();
          }
          this.notifier.setEnabled(updated.notifyEnabled);
          this.webhookNotifier.updateSettings(updated.webhooks);
          this.auditLog.retentionDays = updated.auditRetentionDays;
          this._syncDashboardLan(updated);
          this._syncTray();
          if (typeof patch.autoUpdateEnabled === 'boolean') {
            this._schedulePeriodicAutoUpdate();
          }
          return {
            linkMode: updated.linkMode,
            cloudflareHostname: updated.cloudflareHostname,
            dashboardLanEnabled: updated.dashboardLanEnabled,
            updateCheckEnabled: updated.updateCheckEnabled,
            autoUpdateEnabled: updated.autoUpdateEnabled,
          };
        },
        setServiceEnabled: async (serviceId, enabled) => {
          const isKnownCatalogService = SERVICE_IDS.includes(
            /** @type {import('./service-catalog.js').ServiceId} */ (serviceId)
          );
          let svc = this.registry.get(serviceId);
          if (!svc && !isKnownCatalogService) {
            const err = new Error(`Unknown service "${serviceId}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          if (
            serviceId === 'download' &&
            (this._mdmInstallPromise || this.mdmManager?.getSnapshot().state === 'installing')
          ) {
            const err = new Error('MDM installation is currently in progress; try again once install completes.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
            throw err;
          }
          const setServiceFlag = (/** @type {Record<string, any>} */ cur, /** @type {boolean} */ value) => {
            if (
              isKnownCatalogService &&
              Object.hasOwn(cur, serviceId) &&
              cur[serviceId] &&
              typeof cur[serviceId] === 'object'
            ) {
              cur[serviceId].enabled = value;
            }
          };
          if (!enabled && !svc) {
            await this._updateServicesSettings((cur) => {
              setServiceFlag(cur, false);
            });
            const status = this._getServiceStatuses().find((s) => s.id === serviceId) ?? null;
            return { id: serviceId, enabled: false, status };
          }
          if (enabled && !svc) {
            svc = await this.ensureService(/** @type {import('./service-catalog.js').ServiceId} */ (serviceId));
          }
          const targetSvc = /** @type {import('./service-plugin.js').McpServicePlugin} */ (svc);
          const prevEnabled = Boolean(/** @type {{ enabled?: boolean }} */ (targetSvc).enabled);
          /** @type {{ enabled?: boolean }} */ (targetSvc).enabled = enabled;
          await this._updateServicesSettings((cur) => {
            setServiceFlag(cur, enabled);
          });
          if (serviceId === 'download' && this.mdmManager) {
            this.mdmManager.updateSettings(this.settingsStore.get().services.download);
          }
          try {
            if (enabled) {
              if (serviceId === 'browser' && this.playwright.getSnapshot().status === 'stopped') {
                await this.playwright.start();
              }
              await targetSvc.start();
            } else {
              this.approvalQueue.revokeAllGrants(`Service "${serviceId}" disabled.`);
              await targetSvc.stop();
            }
          } catch (err) {
            /** @type {{ enabled?: boolean }} */ (targetSvc).enabled = prevEnabled;
            await this._updateServicesSettings((cur) => {
              setServiceFlag(cur, prevEnabled);
            }).catch(() => null);
            if (serviceId === 'download' && this.mdmManager) {
              this.mdmManager.updateSettings(this.settingsStore.get().services.download);
            }
            throw err;
          }
          this.gateway.getUnifiedMcp().clearBridgeSessions();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return { id: serviceId, enabled, status: targetSvc.getStatus() };
        },
        restartService: async (serviceId, mode) => {
          const svc = this.registry.get(serviceId);
          if (!svc) {
            const err = new Error(`Unknown service "${serviceId}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          if (
            serviceId === 'download' &&
            (this._mdmInstallPromise || this.mdmManager.getSnapshot().state === 'installing')
          ) {
            const err = new Error('MDM installation is currently in progress; try again once install completes.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
            throw err;
          }
          if (mode === 'full') {
            await svc.fullRestart();
          } else {
            await svc.quickRestart();
          }
          this.gateway.getUnifiedMcp().clearBridgeSessions();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return { id: serviceId, mode, status: svc.getStatus() };
        },
        restartAllServices: async (mode) => {
          if (mode === 'full' && (this._mdmInstallPromise || this.mdmManager.getSnapshot().state === 'installing')) {
            const err = new Error('MDM installation is currently in progress; try again once install completes.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
            throw err;
          }
          const results = [];
          for (const svc of this.registry.list()) {
            if (mode === 'full') {
              await svc.fullRestart();
            } else {
              await svc.quickRestart();
            }
            results.push(svc.getStatus());
          }
          this.gateway.getUnifiedMcp().clearBridgeSessions();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return { mode, services: results };
        },
        setServiceTrayEnabled: async (serviceId, enabled) => {
          const svc = this.registry.get(serviceId);
          if (!svc) {
            const err = new Error(`Unknown service "${serviceId}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          await this._updateServicesSettings((cur) => {
            if (svc === this.browserService) {
              this.browserService.trayEnabled = enabled;
              cur.browser.trayEnabled = enabled;
            } else if (svc === this.folderService) {
              this.folderService.trayEnabled = enabled;
              cur.folder.trayEnabled = enabled;
            } else if (svc === this.terminalService) {
              this.terminalService.trayEnabled = enabled;
              cur.terminal.trayEnabled = enabled;
            } else if (svc === this.desktopService) {
              this.desktopService.trayEnabled = enabled;
              cur.desktop.trayEnabled = enabled;
            } else if (svc === this.downloadService) {
              this.downloadService.trayEnabled = enabled;
              cur.download.trayEnabled = enabled;
            } else if (svc === this.connectorService) {
              this.connectorService.trayEnabled = enabled;
              cur.connector.trayEnabled = enabled;
            }
          });
          if (enabled && !this.settingsStore.get().trayEnabled) {
            return {
              id: serviceId,
              trayEnabled: enabled,
              warning: 'Global tray icon setting is currently disabled.',
            };
          }
          await this.trayManager.setServiceTrayEnabled(serviceId, enabled, this._buildTrayConfig(svc));
          return { id: serviceId, trayEnabled: enabled };
        },
        setServiceElevated: async (serviceId, enabled, opts = {}) => {
          if (serviceId !== 'desktop' && serviceId !== 'terminal') {
            const err = new Error(
              `Elevated access is only supported for "desktop" and "terminal" (got "${serviceId}").`
            );
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            throw err;
          }
          if (enabled) {
            if (this.settingsStore.get().readOnlyMode) {
              const err = new Error('Cannot enable Elevated Access while Global Read-Only mode is active.');
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
              throw err;
            }
            const status = await this.elevatedHelper.enableForService(serviceId, {
              installTask: Boolean(opts.persistTask),
              includeTerminalInPolicy: Boolean(opts.includeTerminal),
            });
            if (!status.ok) {
              const err = new Error(status.error || `Failed to enable Elevated Access for "${serviceId}".`);
              /** @type {Error & { statusCode?: number }} */ (err).statusCode =
                status.errorKind === 'policy_blocked' || status.errorKind === 'cancelled' ? 409 : 500;
              throw err;
            }
            if (serviceId === 'desktop') {
              this.desktopService.allowElevated = true;
            } else {
              this.terminalService.allowElevated = true;
            }
            await this._updateServicesSettings((cur) => {
              if (serviceId === 'desktop') cur.desktop.allowElevated = true;
              else cur.terminal.allowElevated = true;
            });
            this._scheduleStateBroadcast();
            return { id: serviceId, allowElevated: true, elevatedHelper: status };
          }
          if (serviceId === 'desktop') {
            this.desktopService.allowElevated = false;
            await this.desktopService.inputAdapter.abortAll().catch(() => {});
          } else {
            this.terminalService.allowElevated = false;
            await this.terminalService.pty.killElevatedSessions().catch(() => {});
          }
          const status = await this.elevatedHelper.disableForService(serviceId);
          await this._updateServicesSettings((cur) => {
            if (serviceId === 'desktop') cur.desktop.allowElevated = false;
            else cur.terminal.allowElevated = false;
          });
          this._scheduleStateBroadcast();
          return { id: serviceId, allowElevated: false, elevatedHelper: status };
        },
        manageElevatedWorkerTask: async (opts) => {
          const action = opts.action;
          if (action === 'install') {
            const s = this.settingsStore.get();
            if (s.readOnlyMode) {
              const err = new Error('Cannot install the elevated worker task while Global Read-Only mode is active.');
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
              throw err;
            }
            const status = await this.elevatedHelper.installTask({
              allowElevatedTerminal: Boolean(opts.allowElevatedTerminal),
            });
            this._scheduleStateBroadcast();
            return { action: 'install', elevatedHelper: status };
          }
          if (action === 'uninstall') {
            const status = await this.elevatedHelper.uninstallTask();
            this._scheduleStateBroadcast();
            return { action: 'uninstall', elevatedHelper: status };
          }
          const err = new Error(`Unsupported elevated worker task action "${String(action)}".`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        },
        setTunnelProvider: async (provider, opts = {}) => {
          const s = this.settingsStore.get();
          const hasNonEmptyToken = typeof opts.cloudflareToken === 'string' && opts.cloudflareToken.trim().length > 0;
          const cfToken = hasNonEmptyToken
            ? String(opts.cloudflareToken).trim()
            : opts.clearCloudflareToken
              ? ''
              : s.tunnelSecrets.cloudflareToken;
          const cfHost = typeof opts.cloudflareHostname === 'string' ? opts.cloudflareHostname : s.cloudflareHostname;
          const snap = await this.tunnelManager.enable(provider, {
            cloudflareToken: cfToken,
            cloudflareHostname: cfHost || null,
          });
          this._funnelOwned = provider === 'tailscale' && snap.active;
          await this.settingsStore.update({
            tunnelProvider: provider,
            funnelEnabled: provider !== 'none',
            ...(typeof opts.cloudflareHostname === 'string' ? { cloudflareHostname: opts.cloudflareHostname } : {}),
            ...(hasNonEmptyToken
              ? { tunnelSecrets: { cloudflareToken: String(opts.cloudflareToken).trim() } }
              : opts.clearCloudflareToken
                ? { tunnelSecrets: { cloudflareToken: '' } }
                : {}),
          });
          this._syncTray();
          return snap;
        },
        regenerateTunnel: async () => {
          const snap = await this.tunnelManager.regenerateTunnel();
          this._syncTray();
          return snap;
        },
        decideOAuth: async (requestId, approve, grantedScopes) => {
          try {
            if (approve) {
              const res = this.oauthServer.approvePendingAuthorization(requestId, grantedScopes);
              return { ok: Boolean(res), approved: true };
            }
            const denied = this.oauthServer.denyPendingAuthorization(requestId);
            return { ok: denied, approved: false };
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|expired/i.test(e.message)
              ? 404
              : 400;
            throw e;
          }
        },
        revokeOAuthClient: async (clientId) => {
          await this.oauthServer.revokeClient(clientId);
          return { revoked: true };
        },
        rotateKeyringKey: async (keyId, revokeOAuth = false) => {
          try {
            const targetId = keyId || this.keyringStore.getActiveKey().id;
            const rotated = await this.keyringStore.rotateKey(targetId);
            if (revokeOAuth) {
              await this.oauthServer.revokeAllSessions();
            }
            return { id: rotated.id, name: rotated.name, secret: rotated.secret };
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|unknown/i.test(e.message)
              ? 404
              : 400;
            throw e;
          }
        },
        addKeyringKey: async (name, allowedServices, allowedScopes = null) => {
          const entry = await this.keyringStore.createKey({
            name,
            allowedServices: allowedServices ?? null,
            allowedScopes: allowedScopes ?? null,
          });
          return { id: entry.id, name: entry.name, secret: entry.secret };
        },
        setActiveKeyringKey: async (keyId) => {
          try {
            const active = await this.keyringStore.setActiveKey(keyId);
            return { id: active.id, name: active.name };
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|unknown/i.test(e.message)
              ? 404
              : 400;
            throw e;
          }
        },
        deleteKeyringKey: async (keyId) => {
          try {
            await this.keyringStore.deleteKey(keyId);
            return { deleted: true };
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|unknown/i.test(e.message)
              ? 404
              : 400;
            throw e;
          }
        },
        pickFolderMount: async () => {
          const { pickFolderNative } = await import('../local-folder/folder-picker.js');
          const chosen = await pickFolderNative();
          if (!chosen) return { cancelled: true };
          try {
            const mount = this.folderService.mounts.addMount(chosen);
            await this._persistFolderSettings();
            return { cancelled: false, mount };
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = 400;
            throw e;
          }
        },
        addFolderMount: async (dirPath, readOnly = false) => {
          try {
            const mount = this.folderService.mounts.addMount(dirPath, { readOnly });
            await this._persistFolderSettings();
            return { mount };
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = 400;
            throw e;
          }
        },
        removeFolderMount: async (name) => {
          const removed = this.folderService.mounts.removeMount(name);
          if (!removed) {
            const e = new Error(`Mount "${name}" not found.`);
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = 404;
            throw e;
          }
          await this._persistFolderSettings();
          return { removed };
        },
        clearAuthCooldown: (service, targetId) => {
          const cleared = this.authCooldown.clearTarget(service, targetId);
          return { cleared, activeCooldowns: this.authCooldown.listActiveCooldowns() };
        },
        setFolderMountAllowRemote: async (name, allowRemoteMcp) => {
          try {
            const mount = this.folderService.mounts.setMountAllowRemote(name, allowRemoteMcp);
            await this._persistFolderSettings();
            return { mount };
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            /** @type {Error & { statusCode?: number }} */ (e).statusCode = 404;
            throw e;
          }
        },
        replaceFolderMounts: async (mounts) => {
          try {
            const updated = this.folderService.mounts.replaceMounts(mounts);
            await this._persistFolderSettings();
            return { mounts: updated };
          } catch (err) {
            if (err instanceof Error && !('statusCode' in err)) {
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            }
            throw err;
          }
        },
        listFolderSnapshots: async () => {
          return /** @type {Array<Record<string, unknown>>} */ (
            /** @type {unknown} */ (this.folderService.snapshots.list())
          );
        },
        updateFolderSecurity: async (patch) => {
          if (typeof patch.readOnly === 'boolean') {
            if (!patch.readOnly && this.settingsStore.get().readOnlyMode) {
              const err = new Error('Global Read-Only is ON; turn it OFF on the Shared Dashboard first.');
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
              throw err;
            }
            this.folderService.readOnly = patch.readOnly;
          }
          if (typeof patch.secretGuardEnabled === 'boolean') {
            this.folderService.secretGuardEnabled = patch.secretGuardEnabled;
            this.folderService.mountWatcher.invalidateMount();
          }
          if (typeof patch.shellEnabled === 'boolean') this.folderService.shellEnabled = patch.shellEnabled;
          if (Array.isArray(patch.disabledTools)) {
            this.folderService.disabledTools = new Set(patch.disabledTools.map(String));
          }
          if (typeof patch.enableOpenApi === 'boolean') {
            await this.settingsStore.update({
              services: /** @type {any} */ ({ folder: { enableOpenApi: patch.enableOpenApi } }),
            });
          }
          if (patch.semanticSearch && typeof patch.semanticSearch === 'object') {
            await this.settingsStore.update({
              services: /** @type {any} */ ({ folder: { semanticSearch: patch.semanticSearch } }),
            });
          }
          await this._persistFolderSettings();
          this.folderService.notifyToolsListChanged();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return {
            readOnly: this.folderService.readOnly,
            secretGuardEnabled: this.folderService.secretGuardEnabled,
            requireWriteApproval: this.folderService.requireWriteApproval,
            shellEnabled: this.folderService.shellEnabled,
            enableOpenApi: Boolean(this.settingsStore.get().services?.folder?.enableOpenApi),
            disabledTools: Array.from(this.folderService.disabledTools),
          };
        },
        updateFolderPresets: async (presets) => {
          const list = Array.isArray(presets) ? presets : [];
          const seenNames = new Set();
          /** @type {import('../local-folder/tools/preset-shell-tools.js').CommandPreset[]} */
          const normalized = [];
          for (let idx = 0; idx < list.length; idx++) {
            const p = list[idx];
            const name = String(p?.name ?? '').trim();
            if (!name) {
              const err = new Error('Preset name cannot be empty.');
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            const command = String(p?.command ?? '').trim();
            if (!command) {
              const err = new Error(`Preset "${name}" command cannot be empty.`);
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            const key = name.toLowerCase();
            if (seenNames.has(key)) {
              const err = new Error(`Duplicate preset name "${name}".`);
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
              throw err;
            }
            seenNames.add(key);
            const rawArgs = Array.isArray(p?.args) ? p.args : [];
            const args = rawArgs.map((/** @type {unknown} */ a) => String(a));
            const mountVal =
              typeof p?.mount === 'string' && p.mount.trim()
                ? p.mount.trim()
                : typeof p?.mountName === 'string' && p.mountName.trim()
                  ? p.mountName.trim()
                  : null;
            normalized.push({
              id: typeof p?.id === 'string' && p.id.trim() ? p.id.trim() : `preset_${idx}_${name}`,
              name,
              command,
              args,
              mount: mountVal,
            });
          }
          this.folderService.presets = normalized;
          await this._persistFolderSettings();
          this.folderService.notifyToolsListChanged();
          this.gateway.getUnifiedMcp().notifyToolsListChanged();
          return { presets: this.folderService.presets };
        },
        runFolderPreset: async (presetId, mountName, params) => {
          if (this.folderService.readOnly || this.settingsStore.get().readOnlyMode) {
            const err = new Error('Command presets are blocked in Read-Only mode.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
            throw err;
          }
          const key = String(presetId || '').trim();
          const preset = this.folderService.presets.find((p) => p.id === key || p.name === key);
          if (!preset) {
            const err = new Error(`Unknown command preset "${key}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          const mounts = this.folderService.mounts.listMounts();
          const targetMountName =
            typeof mountName === 'string' && mountName.trim()
              ? mountName.trim()
              : preset.mount || (mounts[0]?.name ?? '');
          if (!targetMountName) {
            const err = new Error('Mount a folder first before running a preset.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            throw err;
          }
          const { mount, absPath } = await this.folderService.mounts.resolvePath({ mount: targetMountName, path: '' });
          if (mount.readOnly) {
            const err = new Error(`Mount "${mount.name}" is read-only.`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
            throw err;
          }
          if (preset.mount && preset.mount !== mount.name) {
            const err = new Error(`Preset "${preset.name}" is restricted to mount "${preset.mount}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            throw err;
          }
          const { stdout, stderr } = await runPresetProcess(preset, {
            cwd: absPath,
            timeoutMs: 60_000,
            maxBuffer: 2 * 1024 * 1024,
            params,
          });
          this.folderService._telemetry.commandsRun += 1;
          return { ok: true, preset: preset.name, mount: mount.name, stdout, stderr };
        },
        suggestFolderPresets: async (mountName) => {
          const m = this.folderService.mounts.getMount(mountName);
          if (!m) {
            const err = new Error(`Unknown mount "${mountName}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          const { suggestPresetsForMount } = await import('../local-folder/tools/preset-shell-tools.js');
          return { suggestions: await suggestPresetsForMount(m.rootPath) };
        },
        stopFolderJob: async (jobId) => {
          return this.folderService.callTool('stop_job', { jobId }, { scopes: ['folder:shell'] });
        },
        rebuildFolderIndex: async (mountName) => {
          return /** @type {Record<string, unknown>} */ (
            await this.folderService.callTool('index_rebuild', mountName ? { mount: mountName } : {}, {
              scopes: ['folder:read'],
            })
          );
        },
        revertFolderSnapshot: async (id, force = false) => {
          try {
            return await this.folderService.snapshots.revert(id, {
              force,
              verifyPath: (absPath, mountName) => this.folderService.mounts.verifyWithinMount(absPath, mountName),
            });
          } catch (err) {
            if (err instanceof Error && !('statusCode' in err)) {
              /** @type {Error & { statusCode?: number }} */ (err).statusCode = err.message.includes('not found')
                ? 404
                : 400;
            }
            throw err;
          }
        },
        runSelfRepair: async (opts) => {
          return this.runSelfRepair(opts);
        },
        runServiceSelfRepair: async (serviceId, opts) => {
          return this.runServiceSelfRepair(serviceId, opts);
        },
        dismissDiagnostics: async () => {
          return this.dismissDiagnostics();
        },
        requestShutdown: async () => {
          try {
            await this.stop();
          } finally {
            this._onShutdown();
          }
        },
        requestRestart: async () => {
          if (this._restarting) return;
          this._restarting = true;
          try {
            await this.stop();
            if (this._onRestart) {
              await this._onRestart();
            } else {
              await this._spawnRestartDaemon();
            }
          } finally {
            this._onShutdown();
          }
        },
        getUpdateStatus: () => this.getUpdateStatus(),
        checkForUpdates: (opts) => this.checkForUpdates(opts),
        dismissUpdate: (version) => this.dismissUpdate(version),
        requestUpdate: (opts) => this.requestUpdate(opts),
        requestNightlyUpdate: () => this.requestNightlyUpdate(),
        getUpdateLogTail: (maxLines) => this.getUpdateLogTail(maxLines),
        getMaintenanceStatus: () => this.maintenanceManager.getStatus(),
        runMaintenanceInstall: (target, opts) => this.maintenanceManager.runInstall(target, opts),
      },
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
        const snap = this.mdmManager.getSnapshot();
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
        const snap = this.meshcentral.getSnapshot();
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
    const updated = await this.settingsStore.update(patch);

    this.playwright.setAutoRestart(updated.autoRestartPlaywright);
    const pwOptsChanged =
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
        this.desktopService.hudOverlayEnabled = updated.services.desktop.hudOverlayEnabled;
        this.desktopService.cornerFailsafeEnabled = updated.services.desktop.cornerFailsafeEnabled;
        this.desktopService.escapeKillSwitchEnabled = updated.services.desktop.escapeKillSwitchEnabled;
        this.desktopService.blockAltF4 = updated.services.desktop.blockAltF4;
        this.desktopService.maxInputActionsPerMinute = updated.services.desktop.maxInputActionsPerMinute;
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
        mounts: this.folderService.mounts.listMounts().map((m) => ({
          name: m.name,
          path: m.rootPath,
          readOnly: m.readOnly,
        })),
        presets: this.folderService.presets.map((p) => ({
          name: p.name,
          command: p.command,
          args: p.args,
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
   * Runs deep diagnostics and auto-repair for a single service (`browser`, `folder`, `terminal`,
   * `desktop`, `download`, `connector`, or `db`).
   *
   * @param {string} serviceId
   * @param {{ isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean, _skipDiagnosticsUpdate?: boolean, _skipAudit?: boolean }} [opts]
   * @returns {Promise<import('./self-repair.js').ServiceSelfRepairResult>}
   */
  async runServiceSelfRepair(serviceId, opts = {}) {
    const startedAt = Date.now();
    const isLoopback = opts.isLoopback !== false;
    const clientIp = typeof opts.clientIp === 'string' && opts.clientIp ? opts.clientIp : '127.0.0.1';
    const label = SERVICE_LABELS[serviceId] ?? serviceId;

    if (!SELF_REPAIR_SERVICE_IDS.includes(/** @type {any} */ (serviceId))) {
      return {
        serviceId,
        label,
        ok: false,
        statusCode: 400,
        summary: `Unknown service "${serviceId}".`,
        checks: [
          {
            id: 'service_id',
            label: 'Service ID',
            status: 'failed',
            detail: `Unsupported service "${serviceId}". Expected one of: ${SELF_REPAIR_SERVICE_IDS.join(', ')}.`,
          },
        ],
        fixedCount: 0,
        remainingCount: 1,
      };
    }

    if (!isLoopback) {
      return {
        serviceId,
        label,
        ok: false,
        statusCode: 403,
        summary: `Loopback access required for ${label} self-repair.`,
        checks: [
          {
            id: 'loopback',
            label: 'Loopback Access',
            status: 'failed',
            detail: 'Service self-repair is restricted to same-machine loopback access.',
          },
        ],
        fixedCount: 0,
        remainingCount: 1,
      };
    }

    if (serviceId === 'desktop' && this._desktopOpPromise) {
      return {
        serviceId,
        label,
        ok: false,
        statusCode: 409,
        summary: 'Another Remote Desktop operation is already in progress. Please wait and retry.',
        checks: [
          {
            id: 'desktop_mutex',
            label: 'Operation Lock',
            status: 'action_required',
            detail: 'Another Remote Desktop operation is already in progress.',
          },
        ],
        fixedCount: 0,
        remainingCount: 1,
      };
    }

    if (
      serviceId === 'download' &&
      (this._downloadOpPromise || this._mdmInstallPromise || this.mdmManager.getSnapshot().state === 'installing')
    ) {
      return {
        serviceId,
        label,
        ok: false,
        statusCode: 409,
        summary: 'Another Local Download operation is already in progress. Please wait and retry.',
        checks: [
          {
            id: 'download_mutex',
            label: 'Operation Lock',
            status: 'action_required',
            detail: 'Another Local Download or MDM sidecar operation is already in progress.',
          },
        ],
        fixedCount: 0,
        remainingCount: 1,
      };
    }

    const loadedSettings = this.settingsStore.get();
    /** @type {Record<string, any>} */
    const serviceMap = {
      browser: this.browserService,
      folder: this.folderService,
      terminal: this.terminalService,
      desktop: this.desktopService,
      download: this.downloadService,
      connector: this.connectorService,
      db: this.dbService,
      automation: this.automationService,
      ssh: this.sshService,
    };

    const runOp = async () => {
      /** @type {import('./service-self-repair.js').ServiceSelfRepairContext} */
      const ctx = {
        service: serviceMap[serviceId],
        browserService: this.browserService,
        folderService: this.folderService,
        terminalService: this.terminalService,
        desktopService: this.desktopService,
        downloadService: this.downloadService,
        connectorService: this.connectorService,
        dbService: this.dbService,
        automationService: this.automationService,
        sshService: this.sshService,
        playwright: this.playwright,
        playwrightManager: this.playwright,
        playwrightPort: this.playwright.options?.port || this.config.playwrightPort,
        meshcentral: this.meshcentral,
        meshcentralManager: this.meshcentral,
        meshcentralClient: this.desktopService.meshctrl,
        meshcentralPaths: this.meshcentral.getPaths(),
        mdm: this.mdmManager,
        mdmManager: this.mdmManager,
        mounts: this.folderService.mounts,
        dataDir: this.config.dataDir,
        downloadDir: loadedSettings.services.download.defaultDownloadDir || undefined,
        settings:
          serviceId === 'desktop'
            ? loadedSettings.services.desktop.meshcentral
            : serviceId === 'download'
              ? loadedSettings.services.download
              : serviceId === 'browser'
                ? loadedSettings
                : loadedSettings.services[/** @type {keyof typeof loadedSettings.services} */ (serviceId)],
        doctorOpts: {
          dashboardPort: this.dashboard.getPort() || this.config.dashboardPort,
          tailscaleBin: this.config.tailscaleBin,
        },
        onSwitchPlaywrightPort: async (nextPort) => {
          this.config.playwrightPort = nextPort;
          if (this.playwright.options) {
            this.playwright.options.port = nextPort;
          }
          this.proxy.upstreamPort = nextPort;
          if (this._startedAt && !this._stopping) {
            await this._writeStateFile().catch(() => {});
          }
          this._log(
            `[self-repair] Switched Playwright MCP port to ${nextPort} (in-memory for this daemon session only).`
          );
        },
        onSwitchMeshCentralPort: async (nextPort) => {
          const prevPort = this.settingsStore.get().services.desktop.meshcentral.port;
          const updated = await this.settingsStore.update({
            services: /** @type {any} */ ({
              desktop: {
                meshcentral: { port: nextPort },
              },
            }),
          });
          this.meshcentral.updateSettings(updated.services.desktop.meshcentral);
          try {
            const { syncMeshCentralConfigFile } = await import('../../scripts/setup-meshcentral.mjs');
            await syncMeshCentralConfigFile(this.meshcentral.getPaths(), updated.services.desktop.meshcentral);
          } catch (err) {
            const rolled = await this.settingsStore
              .update({
                services: /** @type {any} */ ({
                  desktop: {
                    meshcentral: { port: prevPort },
                  },
                }),
              })
              .catch(() => null);
            if (rolled) {
              this.meshcentral.updateSettings(rolled.services.desktop.meshcentral);
            }
            throw err;
          }
          this._log(`[self-repair] Switched MeshCentral port to ${nextPort}.`);
        },
      };

      return runServiceSelfRepairImpl(serviceId, ctx, {
        isLoopback: Boolean(isLoopback),
        clientIp,
        forceKillPortConflict: Boolean(opts.forceKillPortConflict),
        switchPort: Boolean(opts.switchPort),
      });
    };

    /** @type {import('./self-repair.js').ServiceSelfRepairResult} */
    let result;
    if (serviceId === 'desktop') {
      const op = runOp();
      this._desktopOpPromise = op;
      try {
        result = await op;
      } finally {
        if (this._desktopOpPromise === op) this._desktopOpPromise = null;
      }
    } else if (serviceId === 'download') {
      const op = runOp();
      this._downloadOpPromise = op;
      try {
        result = await op;
      } finally {
        if (this._downloadOpPromise === op) this._downloadOpPromise = null;
      }
    } else {
      result = await runOp();
    }

    if (!opts._skipDiagnosticsUpdate) {
      const component = `service:${serviceId}`;
      const kept = this._startupDiagnostics.filter((d) => d.component !== component);
      const timestamp = new Date().toISOString();
      if (!result.ok) {
        kept.push({
          component,
          severity: 'degraded',
          message: result.summary,
          repairAction:
            result.checks
              .filter((c) => c.status === 'failed' || c.status === 'action_required')
              .map((c) => c.detail)
              .join(' ') || undefined,
          timestamp,
        });
      } else if (result.fixedCount > 0) {
        kept.push({
          component,
          severity: 'repaired',
          message: result.summary,
          repairAction:
            result.checks
              .filter((c) => c.status === 'fixed')
              .map((c) => c.actionTaken || c.detail)
              .join(' ') || undefined,
          timestamp,
        });
      }
      this._startupDiagnostics = kept;
      if (this._startedAt && !this._stopping) {
        await this._writeStateFile().catch(() => {});
      }
    }

    if (!opts._skipAudit) {
      this.auditLog.record(
        {
          clientIp,
          httpMethod: 'POST',
          transport: 'dashboard',
          path: `/api/services/${serviceId}/self-repair`,
          rpcMethod: null,
          toolName: 'service_self_repair',
          argsSummary: serviceId,
          statusCode: result.statusCode ?? 200,
          durationMs: Date.now() - startedAt,
          outcome: result.ok ? 'allowed' : 'error',
          note: result.summary,
        },
        this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
      );
    }

    if (serviceId === 'db') {
      this.dashboard?.broadcastEvent('db_status', this.dbService.getStatus());
    } else if (serviceId === 'desktop') {
      this.dashboard?.broadcastEvent('meshcentral_status', this.meshcentral.getSnapshot());
    }
    this._scheduleStateBroadcast();
    return result;
  }

  /**
   * Re-checks all enabled services (deep per-service self-repair across all 7 services),
   * renews any inactive/unhealthy enabled public tunnel, and checks core gateway/proxy/LLM health.
   *
   * @param {{ isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean, serviceId?: string }} [opts]
   * @returns {Promise<{ ok: boolean, statusCode?: number, repaired: import('./self-repair.js').DiagnosticEntry[], degraded: import('./self-repair.js').DiagnosticEntry[], diagnostics: import('./self-repair.js').DiagnosticEntry[], services: import('./self-repair.js').ServiceSelfRepairResult[], checks: import('./self-repair.js').SelfRepairCheck[], portConflicts: import('./self-repair.js').PortConflictInfo[], fixedCount: number, remainingCount: number, summary: string }>}
   */
  async runSelfRepair(opts = {}) {
    const startedAt = Date.now();
    const isLoopback = opts.isLoopback !== false;
    const clientIp = typeof opts.clientIp === 'string' && opts.clientIp ? opts.clientIp : '127.0.0.1';

    if (!isLoopback) {
      return {
        ok: false,
        statusCode: 403,
        repaired: [],
        degraded: [],
        diagnostics: [...this._startupDiagnostics],
        services: [],
        checks: [
          {
            id: 'loopback',
            label: 'Loopback Access',
            status: 'failed',
            detail: 'Self-repair is restricted to same-machine loopback access.',
          },
        ],
        portConflicts: [],
        fixedCount: 0,
        remainingCount: 1,
        summary: 'Loopback access required for self-repair.',
      };
    }

    const loadedSettings = this.settingsStore.get();
    /** @type {import('./self-repair.js').DiagnosticEntry[]} */
    const repaired = [];
    /** @type {import('./self-repair.js').DiagnosticEntry[]} */
    const degraded = [];
    /** @type {import('./self-repair.js').ServiceSelfRepairResult[]} */
    const services = [];
    /** @type {import('./self-repair.js').SelfRepairCheck[]} */
    const checks = [];
    /** @type {import('./self-repair.js').PortConflictInfo[]} */
    const portConflicts = [];
    const preservedWarnings = this._startupDiagnostics.filter((d) => d.severity === 'warning');

    const targetIds =
      typeof opts.serviceId === 'string' && SELF_REPAIR_SERVICE_IDS.includes(/** @type {any} */ (opts.serviceId))
        ? [opts.serviceId]
        : SELF_REPAIR_SERVICE_IDS.filter(
            (id) => loadedSettings.services[/** @type {keyof typeof loadedSettings.services} */ (id)]?.enabled
          );

    const forwardPortFlags = Boolean(opts.serviceId) || targetIds.length === 1;
    for (const id of targetIds) {
      const label = SERVICE_LABELS[id] ?? id;
      /** @type {import('./self-repair.js').ServiceSelfRepairResult} */
      let svcRes;
      try {
        svcRes = await this.runServiceSelfRepair(id, {
          isLoopback,
          clientIp,
          forceKillPortConflict: forwardPortFlags && Boolean(opts.forceKillPortConflict),
          switchPort: forwardPortFlags && Boolean(opts.switchPort),
          _skipDiagnosticsUpdate: true,
          _skipAudit: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        svcRes = {
          serviceId: id,
          label,
          ok: false,
          summary: `${label} self-repair threw an error: ${msg}`,
          checks: [{ id: `${id}_error`, label: `${label} Self-Repair`, status: 'failed', detail: msg }],
          fixedCount: 0,
          remainingCount: 1,
        };
      }
      services.push(svcRes);
      if (svcRes.portConflict) {
        portConflicts.push(svcRes.portConflict);
      }
      const timestamp = new Date().toISOString();
      if (svcRes.fixedCount > 0) {
        repaired.push({
          component: `service:${id}`,
          severity: 'repaired',
          message: svcRes.summary,
          repairAction:
            svcRes.checks
              .filter((c) => c.status === 'fixed')
              .map((c) => c.actionTaken || c.detail)
              .join(' ') || undefined,
          timestamp,
        });
      }
      if (!svcRes.ok) {
        degraded.push({
          component: `service:${id}`,
          severity: 'degraded',
          message: svcRes.summary,
          repairAction:
            svcRes.checks
              .filter((c) => c.status === 'failed' || c.status === 'action_required')
              .map((c) => c.detail)
              .join(' ') || undefined,
          timestamp,
        });
      }
    }

    if (loadedSettings.funnelEnabled && loadedSettings.tunnelProvider !== 'none') {
      const prov = loadedSettings.tunnelProvider || 'tailscale';
      const curTunnel = this.tunnelManager.getStatus();
      const healthState = /** @type {{ state?: string } | null} */ (curTunnel.details?.health ?? null)?.state;
      const needsTunnelRepair = !curTunnel.active || healthState === 'unhealthy' || healthState === 'failed';
      if (needsTunnelRepair) {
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
        this._funnelOwned = prov === 'tailscale' && Boolean(tunnelRes.snapshot?.active);
        if (tunnelRes.ok) {
          const entry = tunnelRes.diagnostic ?? {
            component: `tunnel:${prov}`,
            severity: 'repaired',
            message: `Public tunnel (${prov}) restored.`,
            repairAction: `Re-enabled ${prov} tunnel.`,
            timestamp: new Date().toISOString(),
          };
          repaired.push(entry);
          checks.push({
            id: `tunnel:${prov}`,
            label: `Public Tunnel (${prov})`,
            status: 'fixed',
            detail: entry.message,
            actionTaken: entry.repairAction,
          });
        } else {
          const entry = tunnelRes.diagnostic ?? {
            component: `tunnel:${prov}`,
            severity: 'degraded',
            message: `Public tunnel (${prov}) could not be restored.`,
            timestamp: new Date().toISOString(),
          };
          degraded.push(entry);
          checks.push({
            id: `tunnel:${prov}`,
            label: `Public Tunnel (${prov})`,
            status: 'failed',
            detail: entry.message,
          });
        }
      } else {
        checks.push({
          id: `tunnel:${prov}`,
          label: `Public Tunnel (${prov})`,
          status: 'ok',
          detail: curTunnel.publicBaseUrl ? `Active at ${curTunnel.publicBaseUrl}.` : `Active (${prov}).`,
        });
      }
    }

    // Core runtime checks: Gateway, Auth Proxy, and Task Agent LLM router.
    const gwPort = this.gateway.port || 0;
    const gwRunning = Boolean(this.gateway._server?.listening);
    checks.push({
      id: 'core:gateway',
      label: 'MCP Gateway',
      status: gwRunning ? 'ok' : 'failed',
      detail: gwRunning ? `Listening on 127.0.0.1:${gwPort}.` : 'Gateway HTTP server is not listening.',
    });

    const proxyStats = this.proxy.getStats();
    checks.push({
      id: 'core:proxy',
      label: 'Browser Auth Proxy',
      status: proxyStats.running ? 'ok' : 'warn',
      detail: proxyStats.running
        ? `Listening on 127.0.0.1:${proxyStats.port} (upstream ${proxyStats.upstreamPort}).`
        : 'Internal Auth Proxy server is not running.',
    });

    try {
      const probe = await this.llmRouter.probeAll({ force: false });
      checks.push({
        id: 'core:llm_router',
        label: 'Task Agent LLM Router',
        status: probe?.available ? 'ok' : 'warn',
        detail: probe?.available
          ? `Available (${probe.activeProvider ?? 'configured'}).`
          : 'No active LLM provider available (Task Agent features optional).',
      });
    } catch (err) {
      checks.push({
        id: 'core:llm_router',
        label: 'Task Agent LLM Router',
        status: 'warn',
        detail: `Probe failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    const coreFixed = checks.filter((c) => c.status === 'fixed').length;
    const coreRemaining = checks.filter((c) => c.status === 'failed' || c.status === 'action_required').length;
    const fixedCount = services.reduce((sum, s) => sum + s.fixedCount, 0) + coreFixed;
    const remainingCount = services.reduce((sum, s) => sum + s.remainingCount, 0) + coreRemaining;
    const ok = degraded.length === 0 && remainingCount === 0;
    const summary = `Checked ${services.length} service${services.length === 1 ? '' : 's'}: ${fixedCount} fixed, ${remainingCount} remaining issue${remainingCount === 1 ? '' : 's'}.`;

    if (opts.serviceId) {
      const touchedComponents = new Set([
        `service:${opts.serviceId}`,
        ...repaired.map((d) => d.component),
        ...degraded.map((d) => d.component),
      ]);
      const kept = this._startupDiagnostics.filter((d) => !touchedComponents.has(d.component));
      this._startupDiagnostics = [...kept, ...repaired, ...degraded];
    } else {
      this._startupDiagnostics = [...preservedWarnings, ...repaired, ...degraded];
    }
    this.auditLog.record(
      {
        clientIp,
        httpMethod: 'POST',
        transport: 'dashboard',
        path: '/api/self-repair',
        rpcMethod: null,
        toolName: 'self_repair',
        argsSummary: opts.serviceId || `${services.length} services`,
        statusCode: 200,
        durationMs: Date.now() - startedAt,
        outcome: ok ? 'allowed' : 'error',
        note: summary,
      },
      this.keyringStore.keys.map((k) => k.secret).filter(Boolean)
    );
    if (this._startedAt && !this._stopping) {
      await this._writeStateFile().catch(() => {});
    }
    this._scheduleStateBroadcast();
    return {
      ok,
      repaired,
      degraded,
      diagnostics: [...this._startupDiagnostics],
      services,
      checks,
      portConflicts,
      fixedCount,
      remainingCount,
      summary,
    };
  }

  /**
   * Returns status objects for all catalog services, substituting lightweight
   * stopped placeholders for disabled services that have not been lazily loaded yet.
   *
   * @returns {Array<import('./service-plugin.js').ServiceHealthStatus>}
   */
  _getServiceStatuses() {
    const servicesCfg = /** @type {Record<string, any>} */ (this.settingsStore.getReadOnly().services ?? {});
    return SERVICE_CATALOG.map((meta) => {
      const registered = this.registry.get(meta.id);
      if (registered) {
        return registered.getStatus();
      }
      const cfg = servicesCfg[meta.id] ?? {};
      return {
        id: meta.id,
        name: meta.label,
        enabled: Boolean(cfg.enabled),
        state: 'stopped',
        port: null,
        routePrefix: meta.mcpPath,
        dashboardPath: meta.route,
        trayEnabled: Boolean(cfg.trayEnabled),
        lastError: null,
        totalRequests: 0,
        activeSessions: 0,
      };
    });
  }

  /**
   * Attaches state/restart event listeners to a MeshCentral manager instance.
   *
   * @param {MeshCentralManager} mgr
   */
  _bindMeshCentralListeners(mgr) {
    mgr.on('state', (/** @type {unknown} */ snapshot) => {
      this.dashboard?.broadcastEvent('meshcentral_status', snapshot ?? mgr.getSnapshot());
      this._scheduleStateBroadcast();
      if (this._startedAt && !this._stopping) {
        void this._writeStateFile().catch(() => {});
      }
    });
    mgr.on('restarting', (/** @type {{ attempt: number, delayMs: number }} */ info) => {
      this.notifier.notify('mc_restart', 'MeshCentral Crashed', `Auto-restarting (attempt #${info.attempt})...`);
    });
  }

  /**
   * Attaches state/restart event listeners to an MDM manager instance.
   *
   * @param {MdmManager} mgr
   */
  _bindMdmListeners(mgr) {
    mgr.on('state', () => {
      this._syncTray();
      this._scheduleStateBroadcast();
      if (this._startedAt && !this._stopping) {
        void this._writeStateFile().catch(() => {});
      }
    });
    mgr.on('restarting', (/** @type {{ attempt: number, delayMs: number }} */ info) => {
      this.notifier.notify('mdm_restart', 'Download Sidecar Crashed', `Auto-restarting (attempt #${info.attempt})...`);
    });
  }

  /**
   * Lazily imports and constructs the MeshCentral manager if not already created.
   *
   * @returns {Promise<MeshCentralManager>}
   */
  async _ensureMeshCentralManager() {
    if (this.meshcentral) {
      return this.meshcentral;
    }
    if (!this._meshcentralLoadPromise) {
      this._meshcentralLoadPromise = (async () => {
        const s = this.settingsStore.get();
        const { MeshCentralManager } = await import('../local-desktop/meshcentral-manager.js');
        const mgr =
          this._meshcentralManagerOption ??
          new MeshCentralManager({
            baseDir: this.config.meshcentralDir,
            settings: s.services.desktop.meshcentral,
            tailscaleBin: this.config.tailscaleBin,
            log: (line) => this._log(`[meshcentral] ${line}`),
          });
        this._bindMeshCentralListeners(mgr);
        this.meshcentral = mgr;
        return mgr;
      })().finally(() => {
        this._meshcentralLoadPromise = null;
      });
    }
    return this._meshcentralLoadPromise;
  }

  /**
   * Lazily imports and constructs the MDM manager if not already created.
   *
   * @returns {Promise<MdmManager>}
   */
  async _ensureMdmManager() {
    if (this.mdmManager) {
      return this.mdmManager;
    }
    if (!this._mdmLoadPromise) {
      this._mdmLoadPromise = (async () => {
        const s = this.settingsStore.get();
        const { MdmManager } = await import('../local-download/mdm-manager.js');
        const mgr =
          this._mdmManagerOption ??
          new MdmManager({
            binDir: this.config.mdmBinDir,
            dataDir: path.join(this.config.downloadDir, 'data'),
            settings: s.services.download,
            log: (line) => this._log(`[download] ${line}`),
          });
        this._bindMdmListeners(mgr);
        this.mdmManager = mgr;
        return mgr;
      })().finally(() => {
        this._mdmLoadPromise = null;
      });
    }
    return this._mdmLoadPromise;
  }

  /**
   * Lazily imports, instantiates, and registers a single service plugin by ID.
   * Deduplicates concurrent loads via `_serviceLoadPromises`.
   *
   * @param {import('./service-catalog.js').ServiceId} serviceId
   * @returns {Promise<import('./service-plugin.js').McpServicePlugin>}
   */
  async ensureService(serviceId) {
    const existing = this.registry.get(serviceId);
    if (existing) {
      return existing;
    }
    const inflight = this._serviceLoadPromises.get(serviceId);
    if (inflight) {
      return inflight;
    }
    const promise = this._loadServiceInternal(serviceId).finally(() => {
      this._serviceLoadPromises.delete(serviceId);
    });
    this._serviceLoadPromises.set(serviceId, promise);
    return promise;
  }

  /**
   * Lazily loads all catalog services (used by test helpers or full inspection paths).
   *
   * @returns {Promise<void>}
   */
  async _ensureAllServices() {
    for (const id of SERVICE_IDS) {
      await this.ensureService(id);
    }
  }

  /**
   * @param {import('./service-catalog.js').ServiceId} serviceId
   * @returns {Promise<import('./service-plugin.js').McpServicePlugin>}
   */
  async _loadServiceInternal(serviceId) {
    const s = this.settingsStore.get();
    /** @type {import('./service-plugin.js').McpServicePlugin} */
    let svc;

    switch (serviceId) {
      case 'browser': {
        const { LocalBrowserService } = await import('../local-browser/service.js');
        const inst = new LocalBrowserService({
          playwright: this.playwright,
          proxy: this.proxy,
          getActiveToken: () => (this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : ''),
          enabled: s.services.browser.enabled,
          trayEnabled: s.services.browser.trayEnabled,
          isReadOnly: () =>
            Boolean(
              this.settingsStore.getReadOnly().services?.browser?.readOnly ||
              this.settingsStore.getReadOnly().readOnlyMode
            ),
          onQuickRestart: () => {
            this.rateLimiter.clearAll();
            this.approvalQueue.rejectAll('Service quick restart.');
          },
          onFullRestart: () => this.playwright.restart(),
        });
        this.browserService = inst;
        svc = inst;
        break;
      }
      case 'folder': {
        const { LocalFolderService } = await import('../local-folder/service.js');
        const inst = new LocalFolderService({
          enabled: s.services.folder.enabled,
          trayEnabled: s.services.folder.trayEnabled,
          readOnly: s.services.folder.readOnly,
          secretGuardEnabled: s.services.folder.secretGuardEnabled,
          requireWriteApproval: Boolean(s.services.folder.requireWriteApproval),
          shellEnabled: s.services.folder.shellEnabled,
          approvalQueue: this.approvalQueue,
          approvalTimeoutMs: s.approvalTimeoutMs,
          disabledTools: s.services.folder.disabledTools,
          auditLog: this.auditLog,
          llmRouter: this.llmRouter,
          getTaskAgentSettings: () => resolveTaskAgentSettings(this.settingsStore.getReadOnly(), 'folder'),
          getSemanticSearchSettings: () =>
            this.settingsStore.getReadOnly().services.folder.semanticSearch ?? {
              enabled: true,
              embeddingsMode: 'none',
              embeddingModel: '',
              maxChunksPerFile: 200,
            },
          semanticIndexCacheDir: path.join(this.config.dataDir, 'cache', 'folder-index'),
          snapshotDbPath: path.join(this.config.dataDir, 'folder-snapshots.db'),
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
          isEnforceRemoteTargetOptIn: () => this.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
          addPreset: async (preset) => {
            if (!this.folderService) return;
            this.folderService.presets.push(preset);
            await this._persistFolderSettings();
            this._scheduleStateBroadcast();
          },
          onJobComplete: (job) => {
            const exitLabel = job.exitCode === 0 ? 'succeeded' : `exited with code ${job.exitCode ?? 'unknown'}`;
            this.webhookNotifier.notify(
              'job_completed',
              `job_${job.id}`,
              `Background Job Finished (${job.mountName})`,
              `Job ${job.id} (${job.command.slice(0, 120)}) ${exitLabel}.`
            );
            this._scheduleStateBroadcast();
          },
        });
        for (const m of s.services.folder.mounts ?? []) {
          try {
            inst.mounts.addMount(m.path, { readOnly: m.readOnly });
          } catch {
            // Skip missing/unavailable mount path on load.
          }
        }
        inst.presets = (s.services.folder.presets ?? []).map((p, idx) => ({
          id: `preset_${idx}_${p.name}`,
          name: p.name,
          command: p.command,
          args: p.args,
          mount: p.mountName ?? null,
        }));
        this.folderService = inst;
        svc = inst;
        break;
      }
      case 'terminal': {
        const { LocalTerminalService } = await import('../local-terminal/service.js');
        const inst = new LocalTerminalService({
          enabled: s.services.terminal.enabled,
          trayEnabled: s.services.terminal.trayEnabled,
          readOnly: s.services.terminal.readOnly,
          approvalRequired: s.services.terminal.approvalRequired,
          allowElevated: false,
          persistSessionsAcrossRestarts: Boolean(s.services.terminal.persistSessionsAcrossRestarts),
          dataDir: this.config.dataDir,
          elevatedHelper: this.elevatedHelper,
          maxSessions: s.services.terminal.maxSessions,
          idleTimeoutMs: s.services.terminal.idleTimeoutMs,
          allowedShells: s.services.terminal.allowedShells,
          presets: (s.services.terminal.presets ?? []).map((p, idx) => ({
            id: `preset_${idx}_${p.name}`,
            name: p.name,
            command: p.command,
            args: [...(p.args ?? [])],
          })),
          addPreset: async (preset) => {
            if (!this.terminalService) return;
            this.terminalService.presets.push(preset);
            await this.settingsStore.update({
              services: /** @type {any} */ ({
                terminal: {
                  presets: this.terminalService.presets.map((p) => ({
                    name: p.name,
                    command: p.command,
                    args: [...(p.args ?? [])],
                  })),
                },
              }),
            });
            this.gateway.getUnifiedMcp().notifyToolsListChanged();
            this._scheduleStateBroadcast();
          },
          disabledTools: s.services.terminal.disabledTools,
          auditLog: this.auditLog,
          approvalQueue: this.approvalQueue,
          llmRouter: this.llmRouter,
          getTaskAgentSettings: () => resolveTaskAgentSettings(this.settingsStore.getReadOnly(), 'terminal'),
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
        });
        this.terminalService = inst;
        svc = inst;
        break;
      }
      case 'desktop': {
        const meshcentral = await this._ensureMeshCentralManager();
        const { LocalDesktopService } = await import('../local-desktop/service.js');
        const inst = new LocalDesktopService({
          enabled: s.services.desktop.enabled,
          trayEnabled: s.services.desktop.trayEnabled,
          readOnly: s.services.desktop.readOnly,
          allowScreenCapture: s.services.desktop.allowScreenCapture,
          allowClipboardWrite: s.services.desktop.allowClipboardWrite,
          allowDesktopInput: s.services.desktop.allowDesktopInput,
          allowElevated: false,
          hudOverlayEnabled: s.services.desktop.hudOverlayEnabled,
          cornerFailsafeEnabled: s.services.desktop.cornerFailsafeEnabled,
          escapeKillSwitchEnabled: s.services.desktop.escapeKillSwitchEnabled,
          blockAltF4: s.services.desktop.blockAltF4,
          maxInputActionsPerMinute: s.services.desktop.maxInputActionsPerMinute,
          elevatedHelper: this.elevatedHelper,
          maxImageWidth: s.services.desktop.maxImageWidth,
          imageQuality: s.services.desktop.imageQuality,
          disabledTools: s.services.desktop.disabledTools,
          auditLog: this.auditLog,
          approvalQueue: this.approvalQueue,
          screenshotGallery: this.screenshotGallery,
          llmRouter: this.llmRouter,
          meshcentralManager: meshcentral,
          getMeshCentralSettings: () => this.settingsStore.getReadOnly().services.desktop.meshcentral,
          getTaskAgentSettings: () => resolveTaskAgentSettings(this.settingsStore.getReadOnly(), 'desktop'),
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
        });
        this.desktopService = inst;
        svc = inst;
        break;
      }
      case 'download': {
        const mdmManager = await this._ensureMdmManager();
        const { LocalDownloadService } = await import('../local-download/service.js');
        const inst = new LocalDownloadService({
          enabled: s.services.download.enabled,
          trayEnabled: s.services.download.trayEnabled,
          readOnly: s.services.download.readOnly,
          disabledTools: s.services.download.disabledTools,
          auditLog: this.auditLog,
          approvalQueue: this.approvalQueue,
          llmRouter: this.llmRouter,
          mdmManager,
          getDownloadSettings: () => this.settingsStore.getReadOnly().services.download,
          schedule: s.services.download.schedule ?? undefined,
          onScheduleChange: (schedule) => {
            this.settingsStore.update({
              services: { download: { ...this.settingsStore.getReadOnly().services.download, schedule } },
            });
          },
          getTaskAgentSettings: () => resolveTaskAgentSettings(this.settingsStore.getReadOnly(), 'download'),
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
        });
        this.downloadService = inst;
        svc = inst;
        break;
      }
      case 'connector': {
        const { LocalConnectorService } = await import('../local-connector/service.js');
        const inst = new LocalConnectorService({
          enabled: s.services.connector.enabled,
          authCooldown: this.authCooldown,
          trayEnabled: s.services.connector.trayEnabled,
          readOnly: s.services.connector.readOnly,
          disabledTools: s.services.connector.disabledTools,
          auditLog: this.auditLog,
          auditStore: /** @type {any} */ (this.auditLog)._store ?? null,
          getAuditStore: () => /** @type {any} */ (this.auditLog)._store ?? null,
          approvalQueue: this.approvalQueue,
          llmRouter: this.llmRouter,
          settingsStore: this.settingsStore,
          getConnectorSettings: () => this.settingsStore.getReadOnly().services.connector,
          getTaskAgentSettings: () => resolveTaskAgentSettings(this.settingsStore.getReadOnly(), 'connector'),
          getBlockedLocalPorts: () => {
            /** @type {number[]} */
            const ports = [
              this.gateway?.port || this.config.proxyPort,
              this.dashboard?.getPort() || this.config.dashboardPort,
              this.config.playwrightPort,
              this.meshcentral?.getSnapshot?.()?.port ||
                this.settingsStore.get().services.desktop.meshcentral?.port ||
                4430,
            ];
            const mdmIpcPort = this.mdmManager?.getSnapshot?.()?.ipcPort;
            if (typeof mdmIpcPort === 'number' && mdmIpcPort > 0) ports.push(mdmIpcPort);
            return ports.filter((/** @type {number} */ p) => typeof p === 'number' && p > 0);
          },
          getDashboardUrl: () => `http://127.0.0.1:${this.dashboard?.getPort() || this.config.dashboardPort}`,
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
          isEnforceRemoteTargetOptIn: () => this.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
          folderMountResolver: {
            resolvePath: (input) => {
              if (!this.folderService) {
                throw new Error('Local Folder service is not loaded.');
              }
              return this.folderService.mounts.resolvePath(input);
            },
            isFolderReadOnly: () =>
              Boolean(this.folderService?.readOnly || this.settingsStore.getReadOnly().readOnlyMode),
            isSecretGuardEnabled: () => Boolean(this.folderService?.secretGuardEnabled),
          },
        });
        this.connectorService = inst;
        svc = inst;
        break;
      }
      case 'db': {
        const { LocalDbService } = await import('../local-db/service.js');
        const inst = new LocalDbService({
          enabled: s.services.db.enabled,
          authCooldown: this.authCooldown,
          trayEnabled: s.services.db.trayEnabled,
          readOnly: s.services.db.readOnly,
          disabledTools: s.services.db.disabledTools,
          auditLog: this.auditLog,
          approvalQueue: this.approvalQueue,
          settingsStore: this.settingsStore,
          getDbSettings: () => this.settingsStore.getReadOnly().services.db,
          getFolderMounts: () => /** @type {any} */ (this.folderService?.mounts ?? null),
          getFolderReadOnly: () =>
            Boolean(this.folderService?.readOnly || this.settingsStore.getReadOnly().readOnlyMode),
          getDashboardUrl: () => `http://127.0.0.1:${this.dashboard?.getPort() || this.config.dashboardPort}`,
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
          isEnforceRemoteTargetOptIn: () => this.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
          onStatusChanged: () => {
            if (!this._stopping && this.dbService) {
              this.dashboard?.broadcastEvent('db_status', this.dbService.getStatus());
            }
          },
        });
        this.dbService = inst;
        svc = inst;
        break;
      }
      case 'ssh': {
        const sshCfg = /** @type {any} */ (s.services)?.ssh || {};
        const { LocalSshService } = await import('../local-ssh/service.js');
        const inst = new LocalSshService({
          enabled: Boolean(sshCfg.enabled),
          authCooldown: this.authCooldown,
          trayEnabled: Boolean(sshCfg.trayEnabled),
          readOnly: Boolean(sshCfg.readOnly),
          disabledTools: Array.isArray(sshCfg.disabledTools) ? sshCfg.disabledTools : [],
          auditLog: this.auditLog,
          approvalQueue: this.approvalQueue,
          settingsStore: this.settingsStore,
          getFolderMounts: () => /** @type {any} */ (this.folderService?.mounts ?? null),
          getFolderReadOnly: () =>
            Boolean(this.folderService?.readOnly || this.settingsStore.getReadOnly().readOnlyMode),
          getDashboardUrl: () => `http://127.0.0.1:${this.dashboard?.getPort() || this.config.dashboardPort}`,
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
          isEnforceRemoteTargetOptIn: () => this.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
          onStatusChanged: () => {
            if (!this._stopping && this.sshService) {
              this.dashboard?.broadcastEvent('ssh_status', this.sshService.getStatus());
            }
          },
        });
        this.sshService = inst;
        svc = inst;
        break;
      }
      case 'automation': {
        const { LocalAutomationService } = await import('../local-automation/service.js');
        const { verifyWorkflowApprovalGrant } = await import('../local-automation/workflow-runner.js');
        const inst = new LocalAutomationService({
          enabled: s.services.automation.enabled,
          trayEnabled: s.services.automation.trayEnabled,
          readOnly: s.services.automation.readOnly,
          disabledTools: s.services.automation.disabledTools,
          dataDir: this.config.dataDir,
          auditLog: this.auditLog,
          auditStore: /** @type {any} */ (this.auditLog)._store ?? null,
          getAuditStore: () => /** @type {any} */ (this.auditLog)._store ?? null,
          approvalQueue: this.approvalQueue,
          webhookNotifier: this.webhookNotifier,
          settingsStore: this.settingsStore,
          getAutomationSettings: () => this.settingsStore.getReadOnly().services.automation,
          getDashboardUrl: () => `http://127.0.0.1:${this.dashboard?.getPort() || this.config.dashboardPort}`,
          isGlobalReadOnly: () => this.settingsStore.getReadOnly().readOnlyMode,
          isEnforceRemoteTargetOptIn: () => this.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
          isServiceReadOnly: (svcId) => {
            if (!svcId) return false;
            const target = this.registry.get(svcId);
            return Boolean(target && 'readOnly' in target && /** @type {any} */ (target).readOnly);
          },
          inspectTool: (svcId, toolName) => {
            const target = this.registry.get(svcId);
            if (!target || typeof (/** @type {any} */ (target).listRegisteredTools) !== 'function') return null;
            const list = /** @type {Array<{ name: string, readOnlyAllowed?: boolean, requiredScope?: string }>} */ (
              /** @type {any} */ (target).listRegisteredTools()
            );
            const found = list.find((t) => t.name === toolName);
            if (!found) return null;
            const isFed = toolName.startsWith('mcp_');
            return {
              isReadOnly: !isFed && Boolean(found.readOnlyAllowed),
              requiredScope: found.requiredScope || `${svcId}:${found.readOnlyAllowed ? 'read' : 'write'}`,
              isFederatedUntrusted: isFed,
            };
          },
          dispatchTool: async (service, tool, args, ctx) => {
            const target = /** @type {any} */ (this.registry.get(service));
            if (!target) throw new Error(`Target service "${service}" is not registered.`);
            if (!target.enabled) throw new Error(`Target service "${service}" is disabled.`);
            const rpcReq = {
              jsonrpc: '2.0',
              id: `wf_${ctx.workflowRunId}_${ctx.stepId}`,
              method: 'tools/call',
              params: { name: tool, arguments: args },
            };
            const rpcAuth = {
              method: /** @type {'token'} */ ('token'),
              scopes: ctx.scopes,
              .../** @type {any} */ (ctx.isRemoteClient ? { isRemoteClient: true } : {}),
            };
            const invoke = () => {
              const unified = this.gateway?.getUnifiedMcp?.();
              if (unified && typeof unified._invokePluginRpc === 'function') {
                return unified._invokePluginRpc(target, rpcReq, rpcAuth, '127.0.0.1', 'POST', '/automation', {
                  signal: ctx.signal,
                });
              }
              return target._dispatchRpc(rpcReq, rpcAuth, '127.0.0.1', 'POST', '/automation', { signal: ctx.signal });
            };
            const rpcRes =
              ctx.grantToken && verifyWorkflowApprovalGrant(ctx.grantToken, ctx.workflowRunId, ctx.stepId)
                ? await this.approvalQueue.runWithWorkflowGrant(
                    { runId: ctx.workflowRunId, stepId: ctx.stepId, toolName: tool },
                    invoke
                  )
                : await invoke();
            if (rpcRes && typeof rpcRes === 'object' && 'error' in rpcRes && rpcRes.error) {
              const msg = /** @type {any} */ (rpcRes.error).message || JSON.stringify(rpcRes.error);
              throw new Error(String(msg));
            }
            return /** @type {any} */ (rpcRes)?.result ?? rpcRes;
          },
        });
        this.automationService = inst;
        svc = inst;
        break;
      }
      default: {
        const err = new Error(`Unknown service "${serviceId}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
        throw err;
      }
    }

    if (!this.registry.get(serviceId)) {
      this.registry.register(svc);
    }
    return svc;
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
            this.desktopService.allowElevated = Boolean(autoSt.services.desktop);
            this.terminalService.allowElevated = Boolean(autoSt.services.terminal);
          }
          if (!this._stopping) this._scheduleStateBroadcast();
        } catch {
          // Best-effort background refresh/auto-start.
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

    if (this._funnelOwned) {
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
   * Spawns a single detached, hidden Node.js restart worker (`bin/local-mcp.js restart ... --daemon-child`)
   * after shutdown frees loopback ports, avoiding `cmd.exe` / `.bat` / PowerShell console flashes on Windows.
   *
   * @param {typeof spawn} [spawnFn]
   * @returns {Promise<void>}
   */
  /**
   * Returns the current software update status snapshot for dashboard, SSE, and CLI.
   *
   * @returns {Record<string, unknown>}
   */
  getUpdateStatus() {
    const s = this.settingsStore.get();
    const res = this._updateCheckResult;
    return {
      currentVersion: cachedOrchestratorPkgVersion,
      latestVersion: res?.latestVersion ?? null,
      updateAvailable: Boolean(res?.updateAvailable),
      release: res?.release ?? null,
      checkedAt: res?.checkedAt ?? null,
      fromCache: Boolean(res?.fromCache),
      error: res?.error ?? null,
      installMethod: this._installMethod,
      checking: this._updateChecking,
      updating: this._updating,
      updateCheckEnabled: s.updateCheckEnabled !== false,
      autoUpdateEnabled: Boolean(s.autoUpdateEnabled),
      dismissedUpdateVersion: s.dismissedUpdateVersion ?? null,
      lastError: this._lastUpdateError,
    };
  }

  /**
   * Checks GitHub Releases (with npm fallback) for a newer stable release.
   *
   * @param {{ bypassCache?: boolean }} [opts]
   * @returns {Promise<Record<string, unknown>>}
   */
  async checkForUpdates(opts = {}) {
    if (this._updateCheckInFlight) {
      return this._updateCheckInFlight;
    }
    this._updateChecking = true;
    this._scheduleStateBroadcast();
    const run = (async () => {
      try {
        this._updateCheckResult = await checkForLatestRelease({
          currentVersion: cachedOrchestratorPkgVersion,
          dataDir: this.config.dataDir,
          bypassCache: Boolean(opts.bypassCache),
        });
        this._lastUpdateError = await readLastUpdateError(this.config.dataDir);
        return this.getUpdateStatus();
      } finally {
        this._updateChecking = false;
        this._updateCheckInFlight = null;
        this._scheduleStateBroadcast();
      }
    })();
    this._updateCheckInFlight = run;
    return run;
  }

  /**
   * Persists a dismissed update version so the global banner stays hidden for that version.
   *
   * @param {string | null} [version]
   * @returns {Promise<Record<string, unknown>>}
   */
  async dismissUpdate(version) {
    const target =
      typeof version === 'string' && version.trim() ? version.trim() : (this._updateCheckResult?.latestVersion ?? null);
    await this.settingsStore.update({ dismissedUpdateVersion: target });
    this._scheduleStateBroadcast();
    return this.getUpdateStatus();
  }

  /**
   * Reads the tail of `~/.local-mcp/logs/update.log`.
   *
   * @param {number} [maxLines]
   */
  async getUpdateLogTail(maxLines = 150) {
    return readUpdateLogTail(this.config.logsDir, maxLines);
  }

  /**
   * Returns true when no non-SSE gateway requests, pending approvals, or active automation runs are in flight.
   *
   * @returns {boolean}
   */
  _isIdleForAutoUpdate() {
    if (this.gateway.getActiveRequestCount() > 0) return false;
    if (this.approvalQueue.getPending().length > 0) return false;
    return true;
  }

  /**
   * Schedules (or cancels) the 6-hour periodic idle auto-update loop.
   */
  _schedulePeriodicAutoUpdate() {
    if (this._updateCheckTimer) {
      clearInterval(this._updateCheckTimer);
      this._updateCheckTimer = null;
    }
    if (this._updateRetryTimer) {
      clearTimeout(this._updateRetryTimer);
      this._updateRetryTimer = null;
    }
    if (this._stopping || !this.settingsStore.get().autoUpdateEnabled) return;
    const runCheck = () => {
      if (this._stopping || !this.settingsStore.get().autoUpdateEnabled || this._updating) return;
      if (!this._isIdleForAutoUpdate()) {
        if (!this._updateRetryTimer) {
          this._updateRetryTimer = setTimeout(() => {
            this._updateRetryTimer = null;
            runCheck();
          }, AUTO_UPDATE_BUSY_RETRY_MS);
          this._updateRetryTimer.unref?.();
        }
        return;
      }
      void this.checkForUpdates({ bypassCache: true })
        .then((status) => {
          if (status.updateAvailable) {
            void this._maybeTriggerAutoUpdate(status);
          }
        })
        .catch(() => {});
    };
    this._updateCheckTimer = setInterval(runCheck, AUTO_UPDATE_INTERVAL_MS);
    this._updateCheckTimer.unref?.();
  }

  /**
   * Automatically applies a newer stable release unless the exact same version already failed once.
   *
   * @param {Record<string, unknown>} status
   */
  async _maybeTriggerAutoUpdate(status) {
    if (this._stopping || this._updating || !this.settingsStore.get().autoUpdateEnabled) return;
    const latestVersion = typeof status.latestVersion === 'string' ? status.latestVersion : null;
    if (!latestVersion) return;
    if (this._lastUpdateError?.targetVersion === latestVersion) {
      this._log(`[update] Skipping auto-update to v${latestVersion} because a previous attempt failed.`);
      return;
    }
    if (!this._isIdleForAutoUpdate()) return;
    const res = await this.requestUpdate({ auto: true });
    if (!res.ok) {
      this._log(`[update] Auto-update pre-flight deferred: ${res.error || res.reason || 'unknown'}`);
    }
  }

  /**
   * Runs pre-flight checks while live and launches the detached hidden updater worker.
   *
   * @param {{ auto?: boolean }} [opts]
   * @returns {Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, targetVersion?: string, installMethod?: string }>}
   */
  async requestUpdate(opts = {}) {
    if (this._updating || this._restarting) {
      return {
        ok: false,
        statusCode: 409,
        reason: 'update_in_progress',
        error: 'An update or restart is already in progress.',
      };
    }
    if (!this._updateCheckResult?.release) {
      await this.checkForUpdates({ bypassCache: true });
    }
    const release = this._updateCheckResult?.release ?? null;
    if (!this._updateCheckResult?.updateAvailable || !release) {
      return { ok: false, statusCode: 409, reason: 'up_to_date', error: 'Local MCP is already up to date.' };
    }
    const preflight = await runUpdatePreflight({
      packageRoot: this._packageRoot,
      installMethod: this._installMethod,
      release,
    });
    if (!preflight.ok) {
      return {
        ok: false,
        statusCode: 409,
        reason: preflight.reason ?? 'preflight_failed',
        error: preflight.message ?? 'Update pre-flight check failed.',
      };
    }
    const lock = await acquireUpdateLock(this.config.dataDir);
    if (!lock.acquired) {
      return {
        ok: false,
        statusCode: 409,
        reason: 'update_locked',
        error: `Another update is already running (PID ${lock.existingPid ?? 'unknown'}).`,
      };
    }
    this._updating = true;
    this._scheduleStateBroadcast();
    this._log(`[update] Launching detached updater for v${release.version} (auto=${Boolean(opts.auto)})...`);
    setTimeout(() => {
      void (async () => {
        try {
          await this.stop();
          await this._spawnUpdateDaemon({
            targetVersion: release.version,
            forceCleanGit: Boolean(preflight.forceCleanGit),
          });
        } catch (err) {
          this._log(`[update] Failed to launch detached updater: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          // Release only after spawn succeeds or fails (since update-manager.js checks PID liveness
          // with no handoff token yet, the parent releases right before exiting).
          await releaseUpdateLock(this.config.dataDir).catch(() => {});
          this._onShutdown();
        }
      })();
    }, 150);
    return {
      ok: true,
      targetVersion: release.version,
      installMethod: this._installMethod,
    };
  }

  /**
   * Launches the detached updater worker to pull the latest commit on the current git branch
   * and rebuild project assets (nightly/alpha update).
   *
   * @returns {Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, installMethod?: string }>}
   */
  async requestNightlyUpdate() {
    if (this._installMethod !== 'git') {
      return {
        ok: false,
        statusCode: 409,
        reason: 'not_git_install',
        error: 'Nightly commit updates are only supported for git checkout installs.',
      };
    }
    if (this._updating || this._restarting) {
      return {
        ok: false,
        statusCode: 409,
        reason: 'update_in_progress',
        error: 'An update or restart is already in progress.',
      };
    }
    const lock = await acquireUpdateLock(this.config.dataDir);
    if (!lock.acquired) {
      return {
        ok: false,
        statusCode: 409,
        reason: 'update_locked',
        error: `Another update is already running (PID ${lock.existingPid ?? 'unknown'}).`,
      };
    }
    this._updating = true;
    this._scheduleStateBroadcast();
    this._log('[update] Launching detached nightly updater (git pull --ff-only & rebuild)...');
    setTimeout(() => {
      void (async () => {
        try {
          await this.stop();
          await this._spawnUpdateDaemon({ nightly: true });
        } catch (err) {
          this._log(
            `[update] Failed to launch detached nightly updater: ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          await releaseUpdateLock(this.config.dataDir).catch(() => {});
          this._onShutdown();
        }
      })();
    }, 150);
    return {
      ok: true,
      installMethod: this._installMethod,
    };
  }

  /**
   * Spawns a single detached, hidden Node.js updater worker (`bin/local-mcp.js update ... --daemon-child`).
   *
   * @param {{ targetVersion?: string, forceCleanGit?: boolean, nightly?: boolean }} [opts]
   * @param {typeof spawn} [spawnFn]
   * @returns {Promise<void>}
   */
  async _spawnUpdateDaemon(opts = {}, spawnFn = spawn) {
    await mkdir(this.config.logsDir, { recursive: true, mode: 0o700 });
    const logFile = path.join(this.config.logsDir, 'update.log');
    const childArgs = buildUpdateDaemonArgs(process.argv.slice(2), CLI_SCRIPT_PATH, opts);
    const outFd = openSync(logFile, 'a', 0o600);
    try {
      const child = spawnFn(process.execPath, childArgs, {
        cwd: this._packageRoot,
        detached: true,
        shell: false,
        stdio: ['ignore', outFd, outFd],
        windowsHide: true,
      });
      child.unref();
    } finally {
      closeSync(outFd);
    }
  }

  async _spawnRestartDaemon(spawnFn = spawn) {
    await mkdir(this.config.logsDir, { recursive: true, mode: 0o700 });
    const logFile = path.join(this.config.logsDir, 'daemon.log');
    const projectRoot = path.dirname(path.dirname(CLI_SCRIPT_PATH));
    const childArgs = buildRestartDaemonArgs(process.argv.slice(2), CLI_SCRIPT_PATH);
    const outFd = openSync(logFile, 'a', 0o600);
    try {
      const child = spawnFn(process.execPath, childArgs, {
        cwd: projectRoot,
        detached: true,
        shell: false,
        stdio: ['ignore', outFd, outFd],
        windowsHide: true,
      });
      child.unref();
    } finally {
      closeSync(outFd);
    }
  }
}

/**
 * Builds the `node` argv array for the hidden background restart worker (`bin/local-mcp.js restart ... --daemon-child`).
 * Preserves user CLI flags and `--` Playwright passthrough arguments while stripping any prior subcommand or daemon flags.
 *
 * @param {string[]} rawArgv - Typically `process.argv.slice(2)`.
 * @param {string} [cliScriptPath]
 * @returns {string[]}
 */
export function buildRestartDaemonArgs(rawArgv, cliScriptPath = CLI_SCRIPT_PATH) {
  const passthroughIdx = rawArgv.indexOf('--');
  const rawMainArgs = (passthroughIdx === -1 ? rawArgv : rawArgv.slice(0, passthroughIdx)).filter(
    (a) => a !== '--daemon' && a !== '--daemon-child'
  );
  const mainArgs = rawMainArgs.length > 0 && !rawMainArgs[0].startsWith('-') ? rawMainArgs.slice(1) : rawMainArgs;
  const extraArgs = passthroughIdx === -1 ? [] : rawArgv.slice(passthroughIdx);
  return [cliScriptPath, 'restart', ...mainArgs, '--daemon-child', ...extraArgs];
}

/**
 * Builds the `node` argv array for the hidden background updater worker (`bin/local-mcp.js update ... --daemon-child`).
 *
 * @param {string[]} rawArgv
 * @param {string} [cliScriptPath]
 * @param {{ targetVersion?: string, forceCleanGit?: boolean, nightly?: boolean }} [opts]
 * @returns {string[]}
 */
export function buildUpdateDaemonArgs(rawArgv, cliScriptPath = CLI_SCRIPT_PATH, opts = {}) {
  const passthroughIdx = rawArgv.indexOf('--');
  const rawMainArgs = (passthroughIdx === -1 ? rawArgv : rawArgv.slice(0, passthroughIdx)).filter(
    (a) => a !== '--daemon' && a !== '--daemon-child' && a !== '--force-clean' && a !== '--nightly'
  );
  const mainArgs = rawMainArgs.length > 0 && !rawMainArgs[0].startsWith('-') ? rawMainArgs.slice(1) : rawMainArgs;
  const extraArgs = passthroughIdx === -1 ? [] : rawArgv.slice(passthroughIdx);
  const updateFlags = [];
  if (opts.targetVersion) updateFlags.push('--target-version', opts.targetVersion);
  if (opts.forceCleanGit) updateFlags.push('--force-clean');
  if (opts.nightly) updateFlags.push('--nightly');
  return [cliScriptPath, 'update', ...mainArgs, ...updateFlags, '--daemon-child', ...extraArgs];
}

export const LocalMcpOrchestrator = LocalBrowserMcpOrchestrator;
