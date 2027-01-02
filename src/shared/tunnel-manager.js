// @ts-check
import { EventEmitter } from 'node:events';
import { setTrustCloudflareHeaders } from './rate-limiter.js';
import { TunnelHealthMonitor } from './tunnel-health-monitor.js';

/**
 * Unified tunnel manager supporting Tailscale Funnel (`:443` `/`),
 * Cloudflare Quick Tunnel, Cloudflare Named Tunnel, and Off (local-only).
 */

/**
 * @typedef {'tailscale' | 'cloudflare-quick' | 'cloudflare-named' | 'none'} TunnelProvider
 */

/**
 * @typedef {Object} TunnelStatusSnapshot
 * @property {TunnelProvider} provider
 * @property {boolean} active
 * @property {string | null} publicBaseUrl
 * @property {string | null} lastError
 * @property {Record<string, unknown>} details
 */

export class TunnelManager extends EventEmitter {
  /**
   * @param {{
   *   tailscale: import('./tailscale-manager.js').TailscaleManager,
   *   cloudflare: import('./cloudflare-manager.js').CloudflareManager,
   *   initialProvider?: TunnelProvider,
   *   healthIntervalMs?: number,
   *   maxConsecutiveFailures?: number,
   *   probeTimeoutMs?: number,
   *   fetchFn?: typeof fetch,
   * }} options
   */
  constructor(options) {
    super();
    this.tailscale = options.tailscale;
    this.cloudflare = options.cloudflare;
    /** @type {TunnelProvider} */
    this.provider = options.initialProvider ?? 'none';
    this.healthIntervalMs = options.healthIntervalMs ?? 30_000;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
    this._fetchFn = options.fetchFn ?? fetch;
    /** @type {string | null} */
    this._publicBaseUrl = null;
    /** @type {string | null} */
    this._lastError = null;
    this._active = false;
    /** @type {Promise<unknown>} */
    this._opChain = Promise.resolve();
    /** @type {TunnelHealthMonitor | null} */
    this._healthMonitor = null;
    if (typeof this.cloudflare?.setOnExit === 'function') {
      this.cloudflare.setOnExit(() => {
        if (this.provider === 'cloudflare-quick' || this.provider === 'cloudflare-named') {
          this._active = false;
          this._publicBaseUrl = null;
          setTrustCloudflareHeaders(false);
        }
      });
    }
  }

  /**
   * Returns current Quick Tunnel health monitor status, if active.
   *
   * @returns {import('./tunnel-health-monitor.js').TunnelHealthStatus | null}
   */
  getHealthStatus() {
    return this._healthMonitor ? this._healthMonitor.getStatus() : null;
  }

  /**
   * Updates health probe configuration at runtime.
   *
   * @param {{ healthIntervalMs?: number, maxConsecutiveFailures?: number }} opts
   */
  updateHealthConfig(opts) {
    if (typeof opts.healthIntervalMs === 'number' && Number.isFinite(opts.healthIntervalMs)) {
      this.healthIntervalMs = Math.max(0, opts.healthIntervalMs);
    }
    if (typeof opts.maxConsecutiveFailures === 'number' && Number.isFinite(opts.maxConsecutiveFailures)) {
      this.maxConsecutiveFailures = Math.max(1, Math.round(opts.maxConsecutiveFailures));
    }
    if (this.provider === 'cloudflare-quick' && this._active) {
      this._startHealthMonitor();
    }
  }

  /**
   * Returns current unified tunnel status.
   *
   * @returns {TunnelStatusSnapshot}
   */
  getStatus() {
    const cfStatus = this.cloudflare.getStatus();
    if (this.provider === 'cloudflare-quick' || this.provider === 'cloudflare-named') {
      this._active = cfStatus.active;
      this._publicBaseUrl = cfStatus.active ? cfStatus.publicUrl : null;
      if (!cfStatus.active) {
        setTrustCloudflareHeaders(false);
      }
    }
    return {
      provider: this.provider,
      active: this._active,
      publicBaseUrl: this._publicBaseUrl,
      lastError: this._lastError,
      details: {
        cloudflare: cfStatus,
        health: this.getHealthStatus(),
      },
    };
  }

  /**
   * Enables the selected tunnel provider, tearing down any previous provider first.
   *
   * @param {TunnelProvider} provider
   * @param {{ cloudflareToken?: string, cloudflareHostname?: string | null }} [opts]
   * @returns {Promise<TunnelStatusSnapshot>}
   */
  enable(provider, opts = {}) {
    const run = this._opChain.then(() => this._enableImpl(provider, opts));
    this._opChain = run.catch(() => {});
    return run;
  }

  /**
   * @param {TunnelProvider} provider
   * @param {{ cloudflareToken?: string, cloudflareHostname?: string | null }} [opts]
   * @returns {Promise<TunnelStatusSnapshot>}
   */
  async _enableImpl(provider, opts = {}) {
    if (
      provider !== 'none' &&
      provider !== 'tailscale' &&
      provider !== 'cloudflare-quick' &&
      provider !== 'cloudflare-named'
    ) {
      throw new Error(`Unsupported tunnel provider: ${String(provider)}`);
    }
    await this._disableImpl();
    this._lastError = null;

    if (provider === 'none') {
      this.provider = 'none';
      this._active = false;
      this._publicBaseUrl = null;
      return this.getStatus();
    }

    try {
      if (provider === 'tailscale') {
        const snap = await this.tailscale.enable();
        this.provider = provider;
        this._active = snap.active;
        const portSuffix = snap.httpsPort && snap.httpsPort !== 443 ? `:${snap.httpsPort}` : '';
        this._publicBaseUrl = snap.dnsName ? `https://${snap.dnsName}${portSuffix}` : null;
        return this.getStatus();
      }

      if (provider === 'cloudflare-quick') {
        const snap = await this.cloudflare.startQuickTunnel();
        this.provider = provider;
        this._active = snap.active;
        this._publicBaseUrl = snap.publicUrl;
        setTrustCloudflareHeaders(Boolean(snap.active));
        this._startHealthMonitor();
        return this.getStatus();
      }

      if (provider === 'cloudflare-named') {
        const snap = await this.cloudflare.startNamedTunnel(
          opts.cloudflareToken ?? '',
          opts.cloudflareHostname ?? null
        );
        this.provider = provider;
        this._active = snap.active;
        this._publicBaseUrl = snap.publicUrl;
        setTrustCloudflareHeaders(Boolean(snap.active));
        return this.getStatus();
      }
    } catch (err) {
      this.provider = 'none';
      this._active = false;
      this._publicBaseUrl = null;
      setTrustCloudflareHeaders(false);
      this._lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }

    throw new Error(`Unsupported tunnel provider: ${String(provider)}`);
  }

  /**
   * Regenerates the active Cloudflare Quick Tunnel and returns the updated snapshot.
   *
   * @returns {Promise<TunnelStatusSnapshot>}
   */
  regenerateTunnel() {
    const run = this._opChain.then(() => this._regenerateImpl(true));
    this._opChain = run.catch(() => {});
    return run;
  }

  /**
   * @param {boolean} manual
   * @returns {Promise<TunnelStatusSnapshot>}
   */
  async _regenerateImpl(manual) {
    if (this.provider !== 'cloudflare-quick') {
      throw new Error(`Tunnel regeneration is only supported for cloudflare-quick (current: ${this.provider}).`);
    }
    const oldUrl = this._publicBaseUrl;
    const snap = await this.cloudflare.regenerate();
    this._active = snap.active;
    this._publicBaseUrl = snap.publicUrl;
    this._lastError = null;
    if (manual) {
      if (this._healthMonitor) {
        this._healthMonitor.resetHealthy();
      } else {
        this._startHealthMonitor();
      }
    }
    const status = this.getStatus();
    this.emit('recovery', { oldUrl, newUrl: snap.publicUrl, manual, status });
    return status;
  }

  _startHealthMonitor() {
    this._stopHealthMonitor();
    this._healthMonitor = new TunnelHealthMonitor({
      intervalMs: this.healthIntervalMs,
      probeTimeoutMs: this.probeTimeoutMs,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      fetchFn: this._fetchFn,
      getProbeUrl: () => this._publicBaseUrl,
      onRecover: async () => {
        if (this.provider !== 'cloudflare-quick') return null;
        const run = this._opChain.then(() => {
          if (this.provider !== 'cloudflare-quick') return null;
          return this._regenerateImpl(false);
        });
        this._opChain = run.catch(() => {});
        const snap = await run;
        return snap ? snap.publicBaseUrl : null;
      },
      onStateChange: (healthStatus) => {
        this.emit('health', healthStatus);
      },
      onFailed: (info) => {
        this._lastError = info.error;
        this.emit('recovery-failed', info);
      },
    });
    this._healthMonitor.start();
  }

  _stopHealthMonitor() {
    if (this._healthMonitor) {
      this._healthMonitor.stop();
      this._healthMonitor = null;
    }
  }

  /**
   * Disables whichever tunnel provider is currently active.
   *
   * @returns {Promise<void>}
   */
  disable() {
    const run = this._opChain.then(() => this._disableImpl());
    this._opChain = run.catch(() => {});
    return run;
  }

  /**
   * @returns {Promise<void>}
   */
  async _disableImpl() {
    this._stopHealthMonitor();
    this._active = false;
    this._publicBaseUrl = null;
    setTrustCloudflareHeaders(false);
    try {
      await this.cloudflare.stop();
    } catch {
      // Best-effort cleanup.
    }
    if (this.provider === 'tailscale') {
      try {
        await this.tailscale.disable();
      } catch {
        // Best-effort cleanup.
      }
    }
    this.provider = 'none';
  }
}
