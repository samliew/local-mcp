// @ts-check
import http from 'node:http';
import { extractClientIp } from './rate-limiter.js';

/**
 * Root loopback HTTP gateway (`127.0.0.1:8932`) for `local-mcp`.
 *
 * - Serves OAuth 2.1 discovery & consent endpoints at origin root (`/.well-known/*`, `/oauth/*`).
 * - Routes `/<service>/(mcp|sse|messages)[/<token>]` strictly via {@link import('./service-plugin.js').ServiceRegistry}.
 * - Fails closed on bare `/mcp` or unknown root paths (`404`).
 * - Returns `401` + `WWW-Authenticate` without a brute-force strike when credentials are omitted
 *   (allowing standard MCP OAuth discovery probes), while recording strikes on invalid credentials.
 */
export class GatewayServer {
  /**
   * @param {{
   *   host?: '127.0.0.1',
   *   port: number,
   *   registry: import('./service-plugin.js').ServiceRegistry,
   *   keyring: import('./keyring-store.js').KeyringStore,
   *   oauth: import('./oauth-server.js').OAuthServer,
   *   rateLimiter: import('./rate-limiter.js').RateLimiter,
   *   getPublicBaseUrl?: () => string | null,
   *   onActivity?: () => void,
   * }} options
   */
  constructor(options) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port;
    this.registry = options.registry;
    this.keyring = options.keyring;
    this.oauth = options.oauth;
    this.rateLimiter = options.rateLimiter;
    this._getPublicBaseUrl = options.getPublicBaseUrl ?? (() => null);
    this._onActivity = options.onActivity ?? null;
    /** @type {http.Server | null} */
    this._server = null;
  }

  /**
   * Starts listening on `127.0.0.1:<port>`.
   *
   * @returns {Promise<number>}
   */
  async start() {
    if (this._server) return this.port;
    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Internal gateway error' }));
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve(undefined);
      });
    });
    this._server = server;
    return this.port;
  }

  /**
   * Stops the gateway server cleanly.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const server = this._server;
    this._server = null;
    if (!server) return;
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    // 1. Root OAuth 2.1 endpoints
    if (pathname.startsWith('/.well-known/') || pathname.startsWith('/oauth/')) {
      const handled = await this.oauth.handleRequest(req, res, url, {
        publicBaseUrl: this._getPublicBaseUrl(),
      });
      if (handled) return;
    }

    // 2. Service routing: /<service>/(mcp|sse|messages)[/<token>]
    const resolved = this.registry.resolveByPath(pathname);
    if (!resolved) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found. Use /<service>/mcp (e.g. /browser/mcp or /folder/mcp).' }));
      return;
    }

    const { plugin, subPath } = resolved;
    const status = plugin.getStatus();
    if (!status.enabled || status.state === 'stopped') {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Service "${plugin.id}" is currently disabled or stopped.` }));
      return;
    }

    // 3. Brute-force lockout check
    const clientIp = extractClientIp(req);
    const lockCheck = this.rateLimiter.check(clientIp);
    if (!lockCheck.allowed) {
      res.writeHead(429, {
        'content-type': 'application/json; charset=utf-8',
        'retry-after': String(lockCheck.retryAfterSec ?? 60),
      });
      res.end(JSON.stringify({ error: 'Too many failed authentication attempts. Try again later.' }));
      return;
    }

    // Parse endpoint + optional path token: /(mcp|sse|messages)[/<token>]
    const epMatch = /^\/(mcp|sse|messages)(?:\/([^/]+))?\/?$/.exec(subPath);
    if (!epMatch) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Unknown endpoint "${subPath}" on service "${plugin.id}".` }));
      return;
    }

    const cleanSubPath = `/${epMatch[1]}`;
    const pathToken = epMatch[2] ? decodeURIComponent(epMatch[2]) : null;
    const authHeader = String(req.headers.authorization || '');
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const bearerToken = bearerMatch?.[1]?.trim() ?? null;

    // 4. Missing credentials -> 401 + WWW-Authenticate (NO brute-force strike for OAuth discovery probes!)
    if (!bearerToken && !pathToken) {
      const origin = this._resolveOrigin(req);
      res.writeHead(401, {
        'content-type': 'application/json; charset=utf-8',
        'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/${plugin.id}/mcp"`,
      });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return;
    }

    // 5. Authenticate via OAuth Access Token or Master Keyring
    /** @type {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string } | null} */
    let authContext = null;

    if (bearerToken && bearerToken.startsWith('lmcp_at_')) {
      const oauthRes = this.oauth.verifyAccessToken(bearerToken);
      if (oauthRes.valid) {
        authContext = {
          method: 'oauth',
          scopes: oauthRes.record.scopes,
          clientId: oauthRes.record.clientId,
        };
      }
    }

    if (!authContext) {
      const candidate = bearerToken || pathToken || '';
      const keyRes = this.keyring.verify(candidate, { serviceId: plugin.id });
      if (keyRes.valid) {
        authContext = {
          method: 'token',
          scopes: keyRes.key.allowedScopes ?? plugin.scopes,
          keyId: keyRes.key.id,
        };
      }
    }

    if (!authContext) {
      this.rateLimiter.recordFailure(clientIp);
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid or unauthorized credentials' }));
      return;
    }

    this.rateLimiter.recordSuccess(clientIp);
    if (this._onActivity) this._onActivity();

    // 6. Delegate to service plugin
    await plugin.handleMcpRequest(req, res, cleanSubPath, authContext);
  }

  /**
   * @param {http.IncomingMessage} req
   * @returns {string}
   */
  _resolveOrigin(req) {
    const pub = this._getPublicBaseUrl();
    if (pub) return pub.replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || 'http')
      .split(',')[0]
      .trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${this.port}`)
      .split(',')[0]
      .trim();
    return `${proto}://${host}`;
  }
}
