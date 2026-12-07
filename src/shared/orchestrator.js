// @ts-check
import crypto from 'node:crypto';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import open from 'open';
import { ApprovalQueue } from './approval-queue.js';
import { AuditLog } from './audit-log.js';
import { BrowserTaskAgent } from '../local-browser/browser-agent.js';
import { CloudflareManager } from './cloudflare-manager.js';
import { DashboardServer } from './dashboard-server.js';
import { DesktopTray } from './desktop-tray.js';
import { GatewayServer } from './gateway-server.js';
import { IdleMonitor } from './idle-monitor.js';
import { KeyringStore } from './keyring-store.js';
import { LlmProviderRouter } from '../local-browser/llm-providers.js';
import { LlmSecretsStore } from '../local-browser/llm-secrets-store.js';
import { ScreenshotGallery } from '../local-browser/mcp-transform.js';
import { LocalBrowserService } from '../local-browser/service.js';
import { pickFolderNative } from '../local-folder/folder-picker.js';
import { LocalFolderService } from '../local-folder/service.js';
import { DesktopNotifier } from './notifier.js';
import { OAuthServer } from './oauth-server.js';
import { PlaywrightManager } from '../local-browser/playwright-manager.js';
import { AuthProxyServer } from '../local-browser/browser-proxy.js';
import { RateLimiter } from './rate-limiter.js';
import { RecipeStore } from '../local-browser/recipe-store.js';
import { ServiceRegistry } from './service-plugin.js';
import { mergeUserSettings, SettingsStore } from './settings-store.js';
import { getWindowsStartupStatus, installWindowsStartup, uninstallWindowsStartup } from './startup-installer.js';
import { TailscaleManager } from './tailscale-manager.js';
import { TelemetryTracker } from './telemetry.js';
import { TokenStore } from './token-store.js';
import { TrayManager } from './tray-manager.js';
import { TunnelManager } from './tunnel-manager.js';

const CLI_SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'local-mcp.js');

/**
 * @typedef {Object} OrchestratorOptions
 * @property {import('./config.js').AppConfig} config
 * @property {(line: string) => void} [log]
 * @property {TailscaleManager} [tailscaleManager]
 * @property {PlaywrightManager} [playwrightManager]
 * @property {typeof fetch} [llmFetchFn]
 * @property {() => void} [onShutdown]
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

    this.settingsStore = new SettingsStore(this.config.configFile, {
      funnelEnabled: this.config.funnelEnabled,
      funnelHttpsPort: this.config.funnelHttpsPort,
      funnelPath: this.config.funnelPath,
      browserMode: this.config.browserMode,
      headless: this.config.headless,
      sharedBrowserContext: this.config.sharedBrowserContext,
      idleTimeoutMs: this.config.idleTimeoutMs,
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
      autoOpenDashboard: this.config.autoOpenDashboard,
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
      playwrightOutputDir: this.config.playwrightOutputDir,
      dashboardCollapsedSections: this.config.dashboardCollapsedSections,
      dashboardSetupDismissed: this.config.dashboardSetupDismissed,
      dashboardSetupSteps: this.config.dashboardSetupSteps,
    });

    this.llmSecretsStore = new LlmSecretsStore(this.settingsStore);
    this.recipeStore = new RecipeStore(this.config.recipesFile);
    this.tokenStore = new TokenStore(this.config.tokenFile);
    this.keyringStore = new KeyringStore(this.config.keysFile);
    this.oauthServer = new OAuthServer({
      oauthFile: this.config.oauthFile,
      keyring: this.keyringStore,
    });
    this.registry = new ServiceRegistry();
    this.trayManager = new TrayManager();
    /** @type {'oauth' | 'token'} */
    this._linkMode = 'oauth';
    this.rateLimiter = new RateLimiter({
      maxFailures: this.config.rateLimitMaxFailures,
      windowMs: this.config.rateLimitWindowMs,
      lockoutMs: this.config.rateLimitLockoutMs,
    });
    this.auditLog = new AuditLog({
      maxEntries: 500,
      logDir: this.config.logsDir,
      retentionDays: this.config.auditRetentionDays,
    });
    this.approvalQueue = new ApprovalQueue();
    this.screenshotGallery = new ScreenshotGallery(10);
    this.telemetry = new TelemetryTracker(400);
    this.notifier = new DesktopNotifier({ enabled: this.config.notifyEnabled });

    const getPolicy = () => {
      const s = this.settingsStore.get();
      return {
        readOnlyMode: s.readOnlyMode,
        blockInternalUrls: s.blockInternalUrls,
        blockedDomains: s.blockedDomains,
        allowedDomains: s.allowedDomains,
        approvalEnabled: s.approvalEnabled,
        approvalTools: s.approvalTools,
      };
    };

    const getScreenshotOptions = () => {
      const s = this.settingsStore.get();
      return {
        enabled: s.screenshotOptimize,
        format: s.screenshotFormat,
        maxWidth: s.screenshotMaxWidth,
        quality: s.screenshotQuality,
      };
    };

    this.llmRouter = new LlmProviderRouter({
      getSettings: () => this.settingsStore.get(),
      secretsStore: this.llmSecretsStore,
      fetchFn: options.llmFetchFn,
    });

    this.browserAgent = new BrowserTaskAgent({
      llmRouter: this.llmRouter,
      getSettings: () => this.settingsStore.get(),
      getPolicy,
      getApprovalTimeoutMs: () => this.settingsStore.get().approvalTimeoutMs,
      getScreenshotOptions,
      getPlaywrightOutputDir: () => this.playwright.options.playwrightOutputDir || this.config.playwrightOutputDir,
      approvalQueue: this.approvalQueue,
      auditLog: this.auditLog,
      screenshotGallery: this.screenshotGallery,
      telemetry: this.telemetry,
      recipeStore: this.recipeStore,
      isPaused: () => this.proxy.isPaused(),
    });

    this.playwright =
      options.playwrightManager ??
      new PlaywrightManager({
        port: this.config.playwrightPort,
        browserMode: this.config.browserMode,
        profileDir: this.config.profileDir,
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
        playwrightOutputDir: this.config.playwrightOutputDir,
        autoRestart: this.config.autoRestartPlaywright,
        getActiveToken: () => this.tokenStore.getCurrent(),
      });

    this.tailscale =
      options.tailscaleManager ??
      new TailscaleManager({
        tailscaleBin: this.config.tailscaleBin,
        httpsPort: this.config.funnelHttpsPort,
        funnelPath: this.config.funnelPath,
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
    });

    this.idleMonitor = new IdleMonitor({
      timeoutMs: this.config.idleTimeoutMs,
      onIdleTimeout: async () => {
        this._log('[idle] Inactivity timeout reached — disabling Tailscale Funnel (local server remains running).');
        this.notifier.notify('idle_off', 'Tailscale Funnel Auto-Off', 'Disabled public Funnel after inactivity.');
        try {
          await this.tailscale.disable();
          this._funnelOwned = false;
          this._syncTray();
          this.dashboard.broadcastState(await this.getStatusSnapshot(false));
        } catch (err) {
          this._log(`[idle] Failed to disable Funnel cleanly: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    this.proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort: this.config.playwrightPort,
      funnelPath: this.config.funnelPath,
      getActiveToken: () => this.tokenStore.getCurrent(),
      getDashboardPort: () => this.dashboard.getPort(),
      getPlaywrightOutputDir: () => this.playwright.options.playwrightOutputDir || this.config.playwrightOutputDir,
      getNavigationTimeoutMs: () => this.settingsStore.get().playwrightNavigationTimeoutMs,
      rateLimiter: this.rateLimiter,
      auditLog: this.auditLog,
      approvalQueue: this.approvalQueue,
      screenshotGallery: this.screenshotGallery,
      telemetry: this.telemetry,
      llmRouter: this.llmRouter,
      browserAgent: this.browserAgent,
      isAgentEnabled: () => this.settingsStore.get().agentEnabled,
      getPolicy,
      getApprovalTimeoutMs: () => this.settingsStore.get().approvalTimeoutMs,
      getScreenshotOptions,
      isSessionRecoveryEnabled: () => this.settingsStore.get().sessionRecovery,
      onActivity: () => {
        this.idleMonitor.touch();
      },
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

    this.browserService = new LocalBrowserService({
      playwright: this.playwright,
      proxy: this.proxy,
      getActiveToken: () => this.tokenStore.getCurrent(),
      enabled: true,
      trayEnabled: this.config.trayEnabled,
      onQuickRestart: () => {
        this.rateLimiter.clearAll();
        this.approvalQueue.rejectAll('Service quick restart.');
      },
      onFullRestart: () => this.playwright.restart(),
    });
    this.folderService = new LocalFolderService({
      enabled: true,
      trayEnabled: this.config.trayEnabled,
      auditLog: this.auditLog,
    });
    this.registry.register(this.browserService);
    this.registry.register(this.folderService);

    this.gateway = new GatewayServer({
      host: '127.0.0.1',
      port: this.config.proxyPort,
      registry: this.registry,
      keyring: this.keyringStore,
      oauth: this.oauthServer,
      rateLimiter: this.rateLimiter,
      getPublicBaseUrl: () => this._getPublicBaseUrl(),
      onActivity: () => {
        this.idleMonitor.touch();
      },
    });

    this.dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: this.config.dashboardPort,
      auditLog: this.auditLog,
      approvalQueue: this.approvalQueue,
      screenshotGallery: this.screenshotGallery,
      controller: {
        getStatusSnapshot: () => this.getStatusSnapshot(true, true),
        setPaused: async (paused) => {
          const next = paused === undefined ? !this.proxy.isPaused() : paused;
          this.proxy.setPaused(next);
          this._syncTray();
          this._log(`[proxy] Kill-Switch ${next ? 'ENGAGED (paused)' : 'RELEASED (resumed)'}.`);
          return this.getStatusSnapshot(false, false);
        },
        setFunnelEnabled: async (enabled) => {
          if (enabled) {
            await this.tailscale.enable();
            this._funnelOwned = true;
            this.idleMonitor.arm();
            this._log('[tailscale] Funnel enabled.');
          } else {
            await this.tailscale.disable();
            this._funnelOwned = false;
            this.idleMonitor.disarm();
            this._log('[tailscale] Funnel disabled.');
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
        updateSettings: async (patch) => {
          const candidate = mergeUserSettings(patch, this.settingsStore.get());
          const prevPort = this.tailscale.httpsPort;
          const prevPath = this.tailscale.funnelPath;
          const wasActive = this._funnelOwned || Boolean(this.tailscale.getLastSnapshot()?.active);
          const funnelPatchRequested = Boolean(
            patch && typeof patch === 'object' && ('funnelHttpsPort' in patch || 'funnelPath' in patch)
          );
          const funnelMountChanging =
            funnelPatchRequested && (candidate.funnelHttpsPort !== prevPort || candidate.funnelPath !== prevPath);
          if (funnelMountChanging) {
            try {
              const check = await this.tailscale.checkConflictFor(candidate.funnelHttpsPort, candidate.funnelPath);
              if (check.conflict) {
                throw new Error(check.conflict);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (wasActive || !/Tailscale CLI is unavailable/i.test(msg)) {
                throw err;
              }
            }
          }

          const updated = await this.settingsStore.update(patch);
          this.idleMonitor.timeoutMs = updated.idleTimeoutMs;
          if (this._funnelOwned) {
            if (updated.idleTimeoutMs > 0) this.idleMonitor.arm();
            else this.idleMonitor.disarm();
          }
          if (funnelMountChanging) {
            if (wasActive) {
              await this.tailscale.disable();
            }
            this.tailscale.httpsPort = updated.funnelHttpsPort;
            this.tailscale.funnelPath = updated.funnelPath;
            this.proxy.funnelPath = updated.funnelPath;
            this.config.funnelHttpsPort = updated.funnelHttpsPort;
            this.config.funnelPath = updated.funnelPath;
            if (wasActive) {
              try {
                await this.tailscale.enable();
                this._funnelOwned = true;
                this._log(`[tailscale] Moved Funnel mount to :${updated.funnelHttpsPort}${updated.funnelPath || '/'}.`);
              } catch (enableErr) {
                this.tailscale.httpsPort = prevPort;
                this.tailscale.funnelPath = prevPath;
                this.proxy.funnelPath = prevPath;
                this.config.funnelHttpsPort = prevPort;
                this.config.funnelPath = prevPath;
                await this.tailscale.enable().catch(() => {});
                await this.settingsStore.update({ funnelHttpsPort: prevPort, funnelPath: prevPath }).catch(() => {});
                throw enableErr;
              }
            } else {
              await this.tailscale.getStatus();
            }
            await this._writeStateFile();
          }
          this.playwright.setAutoRestart(updated.autoRestartPlaywright);
          const pwOptsChanged =
            this.playwright.options.browserMode !== updated.browserMode ||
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
            (updated.playwrightOutputDir || this.config.playwrightOutputDir) !==
              this.playwright.options.playwrightOutputDir;
          if (pwOptsChanged) {
            this.playwright.options.browserMode = updated.browserMode;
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
            this.playwright.options.playwrightOutputDir =
              updated.playwrightOutputDir || this.config.playwrightOutputDir;
            this._log('[playwright] Browser options changed; restarting @playwright/mcp...');
            await this.playwright.restart();
          }
          this.notifier.setEnabled(updated.notifyEnabled);
          this.auditLog.retentionDays = updated.auditRetentionDays;
          const patchKeys = Object.keys(patch || {});
          const uiOnlyPatch = patchKeys.every((k) => k.startsWith('dashboard'));
          const agentChanged = patchKeys.some((k) => k.startsWith('agent'));
          if (agentChanged) {
            this.llmRouter.invalidateCache();
            const hasSecretsPatch = Boolean(patch && typeof patch === 'object' && 'agentSecrets' in patch);
            await this.llmRouter.probeAll({ force: hasSecretsPatch }).catch(() => {});
          }
          if (!uiOnlyPatch) {
            this._syncTray();
            this._log('[settings] Updated guardrails/settings in config.json.');
          }
          return this.getStatusSnapshot(false);
        },
        getAgentStatus: async (force = false) => {
          return this.llmRouter.probeAll({ force });
        },
        probeAgent: async () => {
          await this.llmRouter.probeAll({ force: true });
          this._log('[agent] Re-scanned local & cloud LLM providers.');
          return this.getStatusSnapshot(false);
        },
        updateLlmSecrets: async (patch) => {
          await this.llmSecretsStore.update(patch);
          this.llmRouter.invalidateCache();
          await this.llmRouter.probeAll({ force: true }).catch(() => {});
          this._log('[agent] Updated LLM provider API keys in config.json.');
          return this.getStatusSnapshot(false);
        },
        testAgent: async (providerId) => {
          return this.llmRouter.testProvider(providerId);
        },
        decideApproval: async (id, approved, reason) => {
          const found = this.approvalQueue.decide(id, approved, reason);
          const status = await this.getStatusSnapshot(false);
          return { found, status };
        },
        extendIdle: async (extraMs) => {
          if (!this._funnelOwned && !this.tailscale.getLastSnapshot()?.active) {
            await this.tailscale.enable();
            this._funnelOwned = true;
          }
          this.idleMonitor.extend(extraMs);
          this._syncTray();
          this._log(`[idle] Extended Funnel auto-off timer by +${Math.round(extraMs / 60_000)}m.`);
          return this.getStatusSnapshot(false);
        },
        clearScreenshots: async () => {
          this.screenshotGallery.clear();
          return this.getStatusSnapshot(false);
        },
        rotateToken: async () => {
          await this.tokenStore.rotate();
          this._log('[auth] Secret token rotated live (previous URLs immediately return 403).');
          return this.getStatusSnapshot(false);
        },
        restartPlaywright: async () => {
          this._log('[playwright] Restarting Playwright MCP...');
          await this.playwright.restart();
          return this.getStatusSnapshot(false);
        },
        clearRateLimits: async () => {
          this.rateLimiter.clearAll();
          this._log('[security] Cleared all rate-limit lockouts.');
          return this.getStatusSnapshot(false);
        },
        clearAuditLog: async () => {
          this.auditLog.clear();
          return this.getStatusSnapshot(false);
        },
        getSharedDashboardState: async () => ({
          services: this.registry.list().map((s) => s.getStatus()),
          tunnel: this.tunnelManager.getStatus(),
          linkMode: this._linkMode,
          keys: this.keyringStore.listPublicKeys(),
          pendingOAuth: this.oauthServer.listPendingAuthorizations(),
          oauthClients: this.oauthServer.listClients(),
        }),
        getFolderDashboardState: async () => ({
          services: this.registry.list().map((s) => s.getStatus()),
          mounts: this.folderService.mounts.listMounts(),
          snapshots: this.folderService.snapshots.list(),
          presets: this.folderService.presets,
          readOnly: this.folderService.readOnly,
          shellEnabled: this.folderService.shellEnabled,
        }),
        updateSharedSettings: async (patch) => {
          if (patch.linkMode === 'oauth' || patch.linkMode === 'token') {
            this._linkMode = patch.linkMode;
          }
          return { linkMode: this._linkMode };
        },
        restartService: async (serviceId, mode) => {
          const svc = this.registry.get(serviceId);
          if (!svc) {
            const err = new Error(`Unknown service "${serviceId}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          if (mode === 'full') {
            await svc.fullRestart();
          } else {
            await svc.quickRestart();
          }
          return { id: serviceId, mode, status: svc.getStatus() };
        },
        restartAllServices: async (mode) => {
          const results = [];
          for (const svc of this.registry.list()) {
            if (mode === 'full') {
              await svc.fullRestart();
            } else {
              await svc.quickRestart();
            }
            results.push(svc.getStatus());
          }
          return { mode, services: results };
        },
        setServiceTrayEnabled: async (serviceId, enabled) => {
          const svc = this.registry.get(serviceId);
          if (!svc) {
            const err = new Error(`Unknown service "${serviceId}".`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
            throw err;
          }
          if (svc === this.browserService) {
            this.browserService.trayEnabled = enabled;
          } else if (svc === this.folderService) {
            this.folderService.trayEnabled = enabled;
          }
          await this.trayManager.setServiceTrayEnabled(serviceId, enabled, {
            id: svc.id,
            name: svc.name,
            dashboardUrl: `http://127.0.0.1:${this.dashboard.getPort()}${svc.dashboardPath}`,
            enabled,
          });
          return { id: serviceId, trayEnabled: enabled };
        },
        setTunnelProvider: async (provider) => {
          const snap = await this.tunnelManager.enable(provider);
          this._funnelOwned = provider === 'tailscale' && snap.active;
          return snap;
        },
        decideOAuth: async (requestId, approve) => {
          if (approve) {
            const res = this.oauthServer.approvePendingAuthorization(requestId);
            return { ok: Boolean(res), approved: true };
          }
          const denied = this.oauthServer.denyPendingAuthorization(requestId);
          return { ok: denied, approved: false };
        },
        revokeOAuthClient: async (clientId) => {
          const revoked = await this.oauthServer.revokeClient(clientId);
          return { revoked };
        },
        rotateKeyringKey: async (keyId) => {
          const targetId = keyId || this.keyringStore.getActiveKey().id;
          const rotated = await this.keyringStore.rotateKey(targetId);
          return { id: rotated.id, name: rotated.name };
        },
        addKeyringKey: async (name, allowedServices) => {
          const entry = await this.keyringStore.createKey({
            name,
            allowedServices: allowedServices ?? null,
          });
          return { id: entry.id, name: entry.name };
        },
        pickFolderMount: async () => {
          const chosen = await pickFolderNative();
          if (!chosen) return { cancelled: true };
          const mount = await this.folderService.mounts.addMount(chosen);
          return { cancelled: false, mount };
        },
        addFolderMount: async (dirPath, readOnly = false) => {
          const mount = await this.folderService.mounts.addMount(dirPath, { readOnly });
          return { mount };
        },
        removeFolderMount: async (name) => {
          const removed = this.folderService.mounts.removeMount(name);
          return { removed };
        },
        updateFolderSecurity: async (patch) => {
          if (typeof patch.readOnly === 'boolean') this.folderService.readOnly = patch.readOnly;
          if (typeof patch.shellEnabled === 'boolean') this.folderService.shellEnabled = patch.shellEnabled;
          return {
            readOnly: this.folderService.readOnly,
            shellEnabled: this.folderService.shellEnabled,
          };
        },
        revertFolderSnapshot: async (id) => {
          return this.folderService.snapshots.revert(id);
        },
        requestShutdown: async () => {
          try {
            await this.stop();
          } finally {
            this._onShutdown();
          }
        },
      },
    });

    this.tray = new DesktopTray({
      enabled: this.config.trayEnabled,
      log: (msg) => this._log(msg),
      callbacks: {
        onOpenDashboard: async () => {
          try {
            await open(`http://127.0.0.1:${this.dashboard.getPort()}`);
          } catch {
            // Ignore browser launch errors.
          }
        },
        onTogglePause: () => {
          const next = !this.proxy.isPaused();
          this.proxy.setPaused(next);
          this._log(`[tray] Kill-Switch ${next ? 'ENGAGED' : 'RELEASED'}.`);
        },
        onToggleReadOnly: async () => {
          const next = !this.settingsStore.get().readOnlyMode;
          await this.settingsStore.update({ readOnlyMode: next });
          this._syncTray();
          this._scheduleStateBroadcast();
          this._log(`[tray] Read-Only Mode ${next ? 'ON' : 'OFF'}.`);
        },
        onToggleFunnel: async () => {
          try {
            const active = Boolean(this.tailscale.getLastSnapshot()?.active);
            if (active) {
              await this.tailscale.disable();
              this._funnelOwned = false;
              this.idleMonitor.disarm();
            } else {
              await this.tailscale.enable();
              this._funnelOwned = true;
              this.idleMonitor.arm();
            }
            this._syncTray();
            this._scheduleStateBroadcast();
          } catch (err) {
            this._log(`[tray] Funnel toggle failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        },
        onExtendFunnel30m: async () => {
          try {
            if (!this._funnelOwned && !this.tailscale.getLastSnapshot()?.active) {
              await this.tailscale.enable();
              this._funnelOwned = true;
            }
            this.idleMonitor.extend(30 * 60_000);
            this._syncTray();
            this._scheduleStateBroadcast();
            this._log('[tray] Extended Funnel timer by +30m.');
          } catch (err) {
            this._log(`[tray] Extend Funnel failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        },
        onQuit: async () => {
          try {
            await this.stop();
          } finally {
            this._onShutdown();
          }
        },
      },
    });

    this._funnelOwned = false;
    this._startedAt = '';
    this._stopping = false;
    /** @type {Promise<void> | null} */
    this._stopPromise = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._stateBroadcastTimer = null;

    this.playwright.on('state', () => {
      this._scheduleStateBroadcast();
    });
    this.playwright.on('restarting', (/** @type {{ attempt: number, delayMs: number }} */ info) => {
      this.notifier.notify('pw_restart', 'Playwright MCP Crashed', `Auto-restarting (attempt #${info.attempt})...`);
    });
    this.approvalQueue.on('requested', (/** @type {import('./approval-queue.js').PendingApprovalSnapshot} */ item) => {
      this.notifier.notify(
        `approval_${item.id}`,
        'Tool Approval Required',
        `${item.toolName} requested from ${item.clientIp}. Open Dashboard to approve/deny.`
      );
      this._scheduleStateBroadcast();
    });
    this.approvalQueue.on('resolved', () => {
      this._scheduleStateBroadcast();
    });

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
   * Synchronizes system tray menu items with live state.
   */
  _syncTray() {
    this.tray.updateState({
      paused: this.proxy.isPaused(),
      readOnlyMode: this.settingsStore.get().readOnlyMode,
      funnelActive: Boolean(this.tailscale.getLastSnapshot()?.active),
    });
  }

  /**
   * Coalesces frequent live telemetry updates into throttled dashboard SSE `state` broadcasts.
   */
  _scheduleStateBroadcast() {
    if (this._stopping || this._stateBroadcastTimer) return;
    this._stateBroadcastTimer = setTimeout(() => {
      this._stateBroadcastTimer = null;
      if (this._stopping) return;
      void this.getStatusSnapshot(false)
        .then((snap) => {
          if (!this._stopping) {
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
    const ts = this.tailscale.getLastSnapshot();
    if (ts?.dnsName) {
      const portSuffix = ts.httpsPort && ts.httpsPort !== 443 ? `:${ts.httpsPort}` : '';
      return `https://${ts.dnsName}${portSuffix}`;
    }
    return null;
  }

  /**
   * Builds the full dashboard & CLI status snapshot.
   *
   * @param {boolean} [refreshTailscale]
   * @param {boolean} [refreshAgent]
   * @returns {Promise<Record<string, unknown>>}
   */
  async getStatusSnapshot(refreshTailscale = false, refreshAgent = false) {
    const tsSnapshot = refreshTailscale
      ? await this.tailscale.getStatus()
      : (this.tailscale.getLastSnapshot() ?? (await this.tailscale.getStatus()));
    const activeSecret =
      this.keyringStore.keys.length > 0 ? this.keyringStore.getActiveSecret() : this.tokenStore.getCurrent();
    const publicUrls = this.tailscale.buildPublicUrls(activeSecret);
    const gatewayPort = this.gateway.port || this.proxy.getPort();
    const localBase = `http://127.0.0.1:${gatewayPort}`;
    const cachedAgent = !refreshAgent ? this.llmRouter.getLastProbeSummary() : null;
    const agentSummary = cachedAgent ?? (await this.llmRouter.probeAll({ force: false }));

    return {
      startedAt: this._startedAt,
      pid: process.pid,
      settings: this.settingsStore.getPublic(),
      services: this.registry.list().map((s) => s.getStatus()),
      tunnel: this.tunnelManager.getStatus(),
      playwright: this.playwright.getSnapshot(),
      proxy: this.proxy.getStats(),
      tailscale: tsSnapshot,
      startup: getWindowsStartupStatus(),
      idle: this.idleMonitor.getSnapshot(),
      rateLimit: this.rateLimiter.getSummary(),
      approvals: this.approvalQueue.getPending(),
      telemetry: this.telemetry.getSnapshot(),
      screenshots: this.screenshotGallery.list(),
      agent: agentSummary,
      syntheticTools: this.proxy.getSyntheticToolsStatus(Boolean(agentSummary?.available)),
      urls: {
        dashboard: `http://127.0.0.1:${this.dashboard.getPort()}`,
        publicBase: publicUrls.baseUrl,
        publicMcp: publicUrls.mcpUrl,
        publicSse: publicUrls.sseUrl,
        localMcp: `${localBase}/browser/mcp/${activeSecret}`,
        localSse: `${localBase}/browser/sse/${activeSecret}`,
        localFolderMcp: `${localBase}/folder/mcp/${activeSecret}`,
      },
      audit: this.auditLog.getRecent(150),
    };
  }

  /**
   * Starts every subsystem in safe dependency order.
   *
   * @returns {Promise<Record<string, unknown>>}
   */
  async start() {
    this._stopping = false;
    this._stopPromise = null;
    this._startedAt = new Date().toISOString();

    await this.auditLog.init();
    await this.recipeStore.load();
    const { token: primaryToken, created } = await this.tokenStore.ensure();
    await this.keyringStore.ensure(primaryToken);
    await this.oauthServer.load();
    this._log(
      created
        ? `[auth] Generated new 256-bit secret token in ${this.config.tokenFile}`
        : `[auth] Loaded persistent secret token from ${this.config.tokenFile}`
    );

    const assertNotStopping = () => {
      if (this._stopping) {
        throw new Error('Startup aborted due to shutdown request.');
      }
    };

    try {
      await this.playwright.start();
      assertNotStopping();
      const pwSnap = this.playwright.getSnapshot();
      if (pwSnap.browserMode !== this.config.browserMode) {
        this._log(`[playwright] Bridge extension not detected; launched managed ${pwSnap.browserMode} browser window.`);
      }

      const internalProxyPort = await this.proxy.start();
      await this.browserService.start();
      await this.folderService.start();
      const gatewayPort = await this.gateway.start();
      this._log(
        `[gateway] Multi-service gateway listening on http://127.0.0.1:${gatewayPort} (browser proxy internal :${internalProxyPort})`
      );
      assertNotStopping();

      const dashPort = await this.dashboard.start();
      this._log(`[dashboard] Unified loopback dashboard listening on http://127.0.0.1:${dashPort}`);
      assertNotStopping();

      if (this.config.funnelEnabled) {
        const tsSnap = await this.tailscale.enable();
        this._funnelOwned = true;
        assertNotStopping();
        this.idleMonitor.arm();
        const mountDesc = `${tsSnap.dnsName ?? '<tailnet-host>'}:${this.config.funnelHttpsPort}${this.config.funnelPath || '/'}`;
        this._log(`[tailscale] Funnel active at https://${mountDesc} -> http://127.0.0.1:${gatewayPort}`);
      } else {
        await this.tailscale.getStatus();
        assertNotStopping();
        this._log('[tailscale] Funnel skipped (--no-funnel). Running in local-only mode.');
      }

      await this.tray.start({
        paused: this.proxy.isPaused(),
        readOnlyMode: this.settingsStore.get().readOnlyMode,
        funnelActive: Boolean(this.tailscale.getLastSnapshot()?.active),
      });
      assertNotStopping();

      await this._writeStateFile();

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

      if (pwSnap.browserMode === 'profile' && !this.config.playwrightCmd) {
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

      return this.getStatusSnapshot(false);
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  /**
   * Writes non-secret runtime metadata to `state.json` so `status` and `stop` can find this instance.
   *
   * @returns {Promise<void>}
   */
  async _writeStateFile() {
    const stateDir = path.dirname(this.config.stateFile);
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await chmod(stateDir, 0o700).catch(() => {});
    const payload = {
      pid: process.pid,
      startedAt: this._startedAt,
      playwrightPort: this.config.playwrightPort,
      proxyPort: this.gateway.port || this.proxy.getPort(),
      dashboardPort: this.dashboard.getPort(),
      funnelHttpsPort: this.config.funnelHttpsPort,
      funnelPath: this.config.funnelPath,
    };
    const tmpFile = `${this.config.stateFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpFile, this.config.stateFile);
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
    this.idleMonitor.disarm();
    this.approvalQueue.rejectAll('Server shutting down.');
    if (this._stateBroadcastTimer) {
      clearTimeout(this._stateBroadcastTimer);
      this._stateBroadcastTimer = null;
    }

    await this.trayManager.stopAll();
    await this.tray.stop();

    if (this._funnelOwned) {
      this._funnelOwned = false;
      try {
        await this.tailscale.disable();
        this._log('[tailscale] Funnel mount disabled cleanly.');
      } catch (err) {
        this._log(`[tailscale] Warning while disabling Funnel: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    await this.gateway.stop();
    await this.folderService.stop();
    await this.browserService.stop();
    await this.dashboard.stop();
    await this.proxy.stop();
    await this.playwright.stop();
    await this.auditLog.flush();

    try {
      await unlink(this.config.stateFile);
    } catch {
      // Ignore if already absent.
    }
  }
}

export const LocalMcpOrchestrator = LocalBrowserMcpOrchestrator;
