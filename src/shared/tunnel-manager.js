// @ts-check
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

export class TunnelManager {
  /**
   * @param {{
   *   tailscale: import('./tailscale-manager.js').TailscaleManager,
   *   cloudflare: import('./cloudflare-manager.js').CloudflareManager,
   *   initialProvider?: TunnelProvider,
   * }} options
   */
  constructor(options) {
    this.tailscale = options.tailscale;
    this.cloudflare = options.cloudflare;
    /** @type {TunnelProvider} */
    this.provider = options.initialProvider ?? 'none';
    /** @type {string | null} */
    this._publicBaseUrl = null;
    /** @type {string | null} */
    this._lastError = null;
    this._active = false;
    /** @type {Promise<unknown>} */
    this._opChain = Promise.resolve();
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
    }
    return {
      provider: this.provider,
      active: this._active,
      publicBaseUrl: this._publicBaseUrl,
      lastError: this._lastError,
      details: {
        cloudflare: cfStatus,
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
    await this._disableImpl();
    const prevProvider = this.provider;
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
        return this.getStatus();
      }
    } catch (err) {
      this.provider = prevProvider;
      this._active = false;
      this._publicBaseUrl = null;
      this._lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }

    throw new Error(`Unsupported tunnel provider: ${String(provider)}`);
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
    this._active = false;
    this._publicBaseUrl = null;
    try {
      await this.cloudflare.stop();
    } catch {
      // Best-effort cleanup.
    }
    try {
      const tsSnap = await this.tailscale.getStatus();
      if (this.provider === 'tailscale' || tsSnap.active) {
        await this.tailscale.disable();
      }
    } catch {
      // Best-effort cleanup.
    }
  }
}
