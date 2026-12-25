// @ts-check
import http from 'node:http';
import { sendJson } from '../shared/http-utils.js';

/**
 * `Local Browser` MCP service wrapper implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Wraps {@link import('./playwright-manager.js').PlaywrightManager} and
 * {@link import('./browser-proxy.js').AuthProxyServer} so the shared root
 * {@link import('../shared/gateway-server.js').GatewayServer} can route
 * `/browser/(mcp|sse|messages)` alongside other local MCP services.
 */
export class LocalBrowserService {
  /**
   * @param {{
   *   playwright: import('./playwright-manager.js').PlaywrightManager,
   *   proxy: import('./browser-proxy.js').AuthProxyServer,
   *   getActiveToken: () => string,
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   isReadOnly?: () => boolean,
   *   onQuickRestart?: () => Promise<void> | void,
   *   onFullRestart?: () => Promise<void>,
   * }} options
   */
  constructor(options) {
    this.id = 'browser';
    this.name = 'Local Browser';
    this.description = 'Private Playwright browser automation, ARIA snapshots, and LLM task agent.';
    this.routePrefix = '/browser';
    this.dashboardPath = '/browser';
    this.scopes = ['browser:read', 'browser:write'];

    this._playwright = options.playwright;
    this._proxy = options.proxy;
    this._getActiveToken = options.getActiveToken;
    this._isReadOnly = options.isReadOnly ?? (() => false);
    this._onQuickRestart = options.onQuickRestart ?? null;
    this._onFullRestart = options.onFullRestart ?? null;

    this.enabled = options.enabled ?? true;
    this.trayEnabled = options.trayEnabled ?? true;
    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = 'stopped';
    /** @type {string | null} */
    this.lastError = null;
  }

  /**
   * Marks the service running (Playwright + internal AuthProxyServer lifecycle is owned by orchestrator).
   *
   * @returns {Promise<void>}
   */
  async start() {
    this.state = this._proxy.isPaused() ? 'paused' : 'running';
    this.lastError = null;
  }

  /**
   * Marks the service stopped.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this.state = 'stopped';
  }

  /**
   * Lightweight restart: clears sessions/approvals/rate limits without killing Chrome.
   *
   * @returns {Promise<void>}
   */
  async quickRestart() {
    if (this._onQuickRestart) {
      await this._onQuickRestart();
    }
    this.state = this._proxy.isPaused() ? 'paused' : 'running';
  }

  /**
   * Full cold restart of Playwright MCP and browser proxy state.
   *
   * @returns {Promise<void>}
   */
  async fullRestart() {
    this.state = 'starting';
    try {
      if (this._onFullRestart) {
        await this._onFullRestart();
      } else {
        await this._playwright.restart();
      }
      this.state = this._proxy.isPaused() ? 'paused' : 'running';
      this.lastError = null;
    } catch (err) {
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  /**
   * Returns current health status for the unified dashboard.
   *
   * @returns {import('../shared/service-plugin.js').ServiceHealthStatus}
   */
  getStatus() {
    const pw = this._playwright.getSnapshot();
    const proxyStats = this._proxy.getStats();
    const isRunning = pw.status === 'running';
    const effectiveState =
      this.state === 'stopped'
        ? 'stopped'
        : this._proxy.isPaused()
          ? 'paused'
          : pw.status === 'crashed'
            ? 'error'
            : pw.status === 'starting'
              ? 'starting'
              : isRunning
                ? 'running'
                : this.state;
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      state: effectiveState,
      port: this._proxy.getPort(),
      routePrefix: this.routePrefix,
      dashboardPath: this.dashboardPath,
      trayEnabled: this.trayEnabled,
      lastError: this.lastError,
      totalRequests: proxyStats.totalForwarded,
      activeSessions: proxyStats.activeSessions,
      details: {
        browserMode: pw.browserMode,
        browserEngine: pw.browserEngine ?? 'chrome',
        cdpEndpoint: pw.cdpEndpoint ?? null,
        supportsPdf: pw.capabilities?.supportsPdf ?? true,
        supportsExtension: pw.capabilities?.supportsExtension ?? true,
        playwrightPort: pw.port,
        playwrightRunning: isRunning,
        readOnly: Boolean(this._isReadOnly()),
      },
    };
  }

  /**
   * Forwards an authenticated gateway request (`/mcp`, `/sse`, `/messages`) to the internal
   * {@link import('./browser-proxy.js').AuthProxyServer} over loopback.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {string} subPath
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string, isLocalhost?: boolean }} authContext
   * @returns {Promise<void>}
   */
  async handleMcpRequest(req, res, subPath, authContext) {
    const proxyPort = this._proxy.getPort();
    const activeToken = this._getActiveToken();
    if (!proxyPort || !activeToken) {
      sendJson(res, 503, { error: 'Local Browser proxy is not ready.' });
      return;
    }

    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const targetPath = `${subPath}/${encodeURIComponent(activeToken)}${parsed.search}`;

    /** @type {http.OutgoingHttpHeaders} */
    const forwardHeaders = { ...req.headers };
    for (const key of Object.keys(forwardHeaders)) {
      if (key.toLowerCase().startsWith('x-lmcp-')) {
        delete forwardHeaders[key];
      }
    }
    delete forwardHeaders.host;
    delete forwardHeaders.authorization;
    forwardHeaders.host = `127.0.0.1:${proxyPort}`;
    forwardHeaders['x-lmcp-read-only'] = authContext.scopes.includes('browser:write') ? '0' : '1';
    forwardHeaders['x-lmcp-auth-method'] = authContext.method;
    forwardHeaders['x-lmcp-public-prefix'] = this.routePrefix;
    forwardHeaders['x-lmcp-localhost'] = authContext.isLocalhost ? '1' : '0';
    const internalSecret = this._proxy.getInternalHeaderSecret?.();
    if (internalSecret) {
      forwardHeaders['x-lmcp-internal-secret'] = internalSecret;
    }
    if (authContext.pathToken) {
      forwardHeaders['x-lmcp-path-token'] = authContext.pathToken;
    }

    await new Promise((resolve) => {
      const upstreamReq = http.request(
        {
          hostname: '127.0.0.1',
          port: proxyPort,
          path: targetPath,
          method: req.method || 'POST',
          headers: forwardHeaders,
        },
        (upstreamRes) => {
          if (!res.headersSent) {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          }
          upstreamRes.pipe(res);
          upstreamRes.on('end', () => resolve(undefined));
          upstreamRes.on('error', () => {
            if (!res.writableEnded) res.end();
            resolve(undefined);
          });
        }
      );

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          sendJson(res, 502, { error: `Browser upstream error: ${err.message}` });
        } else if (!res.writableEnded) {
          res.end();
        }
        resolve(undefined);
      });

      res.on('close', () => {
        if (!res.writableEnded && !upstreamReq.destroyed) upstreamReq.destroy();
        resolve(undefined);
      });

      req.on('error', () => {
        if (!upstreamReq.destroyed) upstreamReq.destroy();
      });

      req.pipe(upstreamReq);
    });
  }
}
