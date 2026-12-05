// @ts-check
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AuditLog } from './audit-log.js';
import { DashboardServer } from './dashboard-server.js';
import { IdleMonitor } from './idle-monitor.js';
import { PlaywrightManager } from './playwright-manager.js';
import { AuthProxyServer } from './proxy-server.js';
import { RateLimiter } from './rate-limiter.js';
import { TailscaleManager } from './tailscale-manager.js';
import { TokenStore } from './token-store.js';

/**
 * @typedef {Object} OrchestratorOptions
 * @property {import('./config.js').AppConfig} config
 * @property {(line: string) => void} [log]
 * @property {TailscaleManager} [tailscaleManager]
 * @property {PlaywrightManager} [playwrightManager]
 * @property {() => void} [onShutdown]
 */

/**
 * Composes and manages the full lifecycle of Playwright MCP, Auth Proxy, Tailscale Funnel,
 * Idle Auto-Off, and the loopback-only Audit Dashboard.
 */
export class LocalBrowserMcpOrchestrator {
  /**
   * @param {OrchestratorOptions} options
   */
  constructor(options) {
    this.config = options.config;
    this._log = options.log ?? ((line) => console.log(line));
    this._onShutdown = options.onShutdown ?? (() => process.exit(0));
    this.tokenStore = new TokenStore(this.config.tokenFile);
    this.rateLimiter = new RateLimiter({
      maxFailures: this.config.rateLimitMaxFailures,
      windowMs: this.config.rateLimitWindowMs,
      lockoutMs: this.config.rateLimitLockoutMs,
    });
    this.auditLog = new AuditLog(500);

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

    this.idleMonitor = new IdleMonitor({
      timeoutMs: this.config.idleTimeoutMs,
      onIdleTimeout: async () => {
        this._log('[idle] Inactivity timeout reached — disabling Tailscale Funnel (local server remains running).');
        try {
          await this.tailscale.disable();
          this._funnelOwned = false;
          this.dashboard.broadcastState(await this.getStatusSnapshot(false));
        } catch (err) {
          this._log(`[idle] Failed to disable Funnel cleanly: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    this.proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: this.config.proxyPort,
      upstreamPort: this.config.playwrightPort,
      funnelPath: this.config.funnelPath,
      getActiveToken: () => this.tokenStore.getCurrent(),
      rateLimiter: this.rateLimiter,
      auditLog: this.auditLog,
      onActivity: () => {
        this.idleMonitor.touch();
      },
      onPauseChange: () => {
        this._scheduleStateBroadcast();
      },
    });

    this.dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: this.config.dashboardPort,
      auditLog: this.auditLog,
      controller: {
        getStatusSnapshot: () => this.getStatusSnapshot(true),
        setPaused: async (paused) => {
          const next = paused === undefined ? !this.proxy.isPaused() : paused;
          this.proxy.setPaused(next);
          this._log(`[proxy] Kill-Switch ${next ? 'ENGAGED (paused)' : 'RELEASED (resumed)'}.`);
          return this.getStatusSnapshot(false);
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
        requestShutdown: async () => {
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
   * Builds the full dashboard & CLI status snapshot.
   *
   * @param {boolean} [refreshTailscale]
   * @returns {Promise<Record<string, unknown>>}
   */
  async getStatusSnapshot(refreshTailscale = false) {
    const tsSnapshot = refreshTailscale
      ? await this.tailscale.getStatus()
      : (this.tailscale.getLastSnapshot() ?? (await this.tailscale.getStatus()));
    const token = this.tokenStore.getCurrent();
    const publicUrls = this.tailscale.buildPublicUrls(token);
    const proxyPort = this.proxy.getPort();
    const localBase = `http://127.0.0.1:${proxyPort}`;

    return {
      startedAt: this._startedAt,
      pid: process.pid,
      playwright: this.playwright.getSnapshot(),
      proxy: this.proxy.getStats(),
      tailscale: tsSnapshot,
      idle: this.idleMonitor.getSnapshot(),
      rateLimit: this.rateLimiter.getSummary(),
      urls: {
        dashboard: `http://127.0.0.1:${this.dashboard.getPort()}`,
        publicBase: publicUrls.baseUrl,
        publicMcp: publicUrls.mcpUrl,
        publicSse: publicUrls.sseUrl,
        localMcp: `${localBase}/mcp/${token}`,
        localSse: `${localBase}/sse/${token}`,
      },
      audit: this.auditLog.getRecent(150),
    };
  }

  /**
   * Starts every subsystem in safe dependency order:
   * 1. Token store
   * 2. Playwright MCP (127.0.0.1:8931)
   * 3. Auth Reverse Proxy (127.0.0.1:8932)
   * 4. Local Audit Dashboard (127.0.0.1:8933)
   * 5. Tailscale Funnel (if enabled) + Idle Auto-Off monitor
   *
   * @returns {Promise<Record<string, unknown>>}
   */
  async start() {
    this._stopping = false;
    this._stopPromise = null;
    this._startedAt = new Date().toISOString();

    const { created } = await this.tokenStore.ensure();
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

      const proxyPort = await this.proxy.start();
      this._log(`[proxy] Authenticating reverse proxy listening on http://127.0.0.1:${proxyPort}`);
      assertNotStopping();

      const dashPort = await this.dashboard.start();
      this._log(`[dashboard] Local-only audit dashboard listening on http://127.0.0.1:${dashPort}`);
      assertNotStopping();

      if (this.config.funnelEnabled) {
        const tsSnap = await this.tailscale.enable();
        this._funnelOwned = true;
        assertNotStopping();
        this.idleMonitor.arm();
        const mountDesc = `${tsSnap.dnsName ?? '<tailnet-host>'}:${this.config.funnelHttpsPort}${this.config.funnelPath || '/'}`;
        this._log(`[tailscale] Funnel active at https://${mountDesc} -> http://127.0.0.1:${proxyPort}`);
      } else {
        await this.tailscale.getStatus();
        assertNotStopping();
        this._log('[tailscale] Funnel skipped (--no-funnel). Running in local-only mode.');
      }

      await this._writeStateFile();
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
    await mkdir(path.dirname(this.config.stateFile), { recursive: true, mode: 0o700 });
    const payload = {
      pid: process.pid,
      startedAt: this._startedAt,
      playwrightPort: this.config.playwrightPort,
      proxyPort: this.proxy.getPort(),
      dashboardPort: this.dashboard.getPort(),
      funnelHttpsPort: this.config.funnelHttpsPort,
      funnelPath: this.config.funnelPath,
    };
    await writeFile(this.config.stateFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  /**
   * Idempotent graceful shutdown: deduplicates concurrent callers via `_stopPromise` so
   * signal handlers always wait until Funnel teardown and Playwright cleanup complete.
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
    if (this._stateBroadcastTimer) {
      clearTimeout(this._stateBroadcastTimer);
      this._stateBroadcastTimer = null;
    }

    if (this._funnelOwned) {
      this._funnelOwned = false;
      try {
        await this.tailscale.disable();
        this._log('[tailscale] Funnel mount disabled cleanly.');
      } catch (err) {
        this._log(`[tailscale] Warning while disabling Funnel: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    await this.dashboard.stop();
    await this.proxy.stop();
    await this.playwright.stop();

    try {
      await unlink(this.config.stateFile);
    } catch {
      // Ignore if already absent.
    }
  }
}
