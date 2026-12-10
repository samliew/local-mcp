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
   *   auditLog?: import('./audit-log.js').AuditLog | null,
   *   isPaused?: () => boolean,
   *   getPublicBaseUrl?: () => string | null,
   *   onActivity?: () => void,
   *   onRateLimitLockout?: (clientIp: string, retryAfterSec: number) => void,
   * }} options
   */
  constructor(options) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port;
    this.registry = options.registry;
    this.keyring = options.keyring;
    this.oauth = options.oauth;
    this.rateLimiter = options.rateLimiter;
    this._auditLog = options.auditLog ?? null;
    this._isPaused = options.isPaused ?? (() => false);
    this._getPublicBaseUrl = options.getPublicBaseUrl ?? (() => null);
    this._onActivity = options.onActivity ?? null;
    this._onRateLimitLockout = options.onRateLimitLockout ?? null;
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
          const msg = this.keyring.redact(err instanceof Error ? err.message : 'Internal gateway error');
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: msg }));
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
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleRequest(req, res) {
    for (const key of Object.keys(req.headers)) {
      if (key.toLowerCase().startsWith('x-lmcp-')) {
        delete req.headers[key];
      }
    }

    /** @type {URL} */
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Malformed request URL' }));
      return;
    }
    const pathname = url.pathname;

    if ((req.method || 'GET').toUpperCase() === 'OPTIONS') {
      const isSensitiveOAuth = /(?:^|\/)oauth\/(?:authorize|token)(?:\/|$)/.test(pathname);
      /** @type {Record<string, string>} */
      const headers = {
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Last-Event-ID',
        'access-control-max-age': '86400',
      };
      if (!isSensitiveOAuth) {
        headers['access-control-allow-origin'] = '*';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    // 1. Root OAuth 2.1 endpoints
    if (pathname.startsWith('/.well-known/') || pathname.startsWith('/oauth/')) {
      const handled = await this.oauth.handleRequest(req, res, url, {
        publicBaseUrl: this._getPublicBaseUrl(),
      });
      if (handled) return;
    }

    // 2. Service routing: /<service>/(mcp|sse|messages)[/<token>] or /<service>/(oauth|.well-known)/*
    const resolved = this.registry.resolveByPath(pathname);
    if (!resolved) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found. Use /<service>/mcp (e.g. /browser/mcp or /folder/mcp).' }));
      return;
    }

    const { plugin, subPath } = resolved;
    if (subPath.startsWith('/.well-known/') || subPath.startsWith('/oauth/')) {
      const handled = await this.oauth.handleRequest(req, res, url, {
        publicBaseUrl: this._getPublicBaseUrl(),
        serviceId: plugin.id,
      });
      if (handled) return;
    }
    const status = plugin.getStatus();
    if (this._isPaused() || status.state === 'paused') {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Server is paused by operator.' },
        })
      );
      return;
    }
    if (!status.enabled || status.state === 'stopped') {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Service "${plugin.id}" is currently disabled or stopped.` }));
      return;
    }

    // 3. Brute-force lockout check
    const clientIp = extractClientIp(req);
    const lockCheck = this.rateLimiter.check(clientIp);
    if (!lockCheck.allowed) {
      this._auditLog?.record(
        {
          clientIp,
          httpMethod: req.method || 'GET',
          transport: 'gateway',
          path: this.keyring.redact(pathname),
          rpcMethod: null,
          toolName: null,
          argsSummary: null,
          statusCode: 429,
          durationMs: 0,
          outcome: 'rate_limited',
          note: 'Blocked by brute-force IP lockout',
        },
        this.keyring.getActiveSecret()
      );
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
    const resourceEndpoint = cleanSubPath === '/messages' ? '/sse' : cleanSubPath;
    /** @type {string | null} */
    let pathToken = null;
    if (epMatch[2]) {
      try {
        pathToken = decodeURIComponent(epMatch[2]);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Malformed URL token encoding' }));
        return;
      }
    }
    const authHeader = String(req.headers.authorization || '');
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const bearerToken = bearerMatch?.[1]?.trim() ?? null;

    // 4. Missing credentials -> 401 + WWW-Authenticate (NO brute-force strike for OAuth discovery probes!)
    if (!bearerToken && !pathToken) {
      const origin = this._resolveOrigin(req);
      res.writeHead(401, {
        'content-type': 'application/json; charset=utf-8',
        'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/${plugin.id}${resourceEndpoint}"`,
      });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return;
    }

    // 5. Authenticate via OAuth Access Token or Master Keyring
    /** @type {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string } | null} */
    let authContext = null;
    const origin = this._resolveOrigin(req);

    if (bearerToken && bearerToken.startsWith('lmcp_at_')) {
      const oauthRes = this.oauth.verifyAccessToken(bearerToken);
      if (!oauthRes.valid) {
        const isExpired =
          ('code' in oauthRes && oauthRes.code === 'expired') || oauthRes.reason === 'OAuth access token expired';
        if (!isExpired) {
          const lockRes = this.rateLimiter.recordFailure(clientIp);
          if (lockRes.locked && this._onRateLimitLockout) {
            this._onRateLimitLockout(clientIp, lockRes.retryAfterSec);
          }
        }
        this._auditLog?.record(
          {
            clientIp,
            httpMethod: req.method || 'GET',
            transport: 'gateway',
            path: this.keyring.redact(pathname),
            rpcMethod: null,
            toolName: null,
            argsSummary: null,
            statusCode: 401,
            durationMs: 0,
            outcome: 'denied',
            note: `Invalid OAuth token: ${oauthRes.reason}`,
          },
          this.keyring.getActiveSecret()
        );
        res.writeHead(401, {
          'content-type': 'application/json; charset=utf-8',
          'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/${plugin.id}${resourceEndpoint}", error="invalid_token"`,
        });
        res.end(JSON.stringify({ error: oauthRes.reason }));
        return;
      }
      const hasServiceScope = oauthRes.record.scopes.some((s) => plugin.scopes.includes(s));
      if (!hasServiceScope) {
        res.writeHead(403, {
          'content-type': 'application/json; charset=utf-8',
          'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/${plugin.id}${resourceEndpoint}", error="insufficient_scope", scope="${plugin.scopes.join(' ')}"`,
        });
        res.end(JSON.stringify({ error: `OAuth token lacks required scope for "${plugin.id}".` }));
        return;
      }
      authContext = {
        method: 'oauth',
        scopes: oauthRes.record.scopes.filter((s) => plugin.scopes.includes(s)),
        clientId: oauthRes.record.clientId,
      };
    }

    if (!authContext) {
      const candidate = bearerToken || pathToken || '';
      const keyRes = this.keyring.verify(candidate);
      if (keyRes.valid) {
        if (keyRes.key.allowedServices && !keyRes.key.allowedServices.includes(plugin.id)) {
          res.writeHead(403, {
            'content-type': 'application/json; charset=utf-8',
            'www-authenticate': `Bearer error="insufficient_scope", scope="${plugin.scopes.join(' ')}"`,
          });
          res.end(JSON.stringify({ error: `Key "${keyRes.key.name}" is not authorized for service "${plugin.id}".` }));
          return;
        }
        const effectiveScopes = keyRes.key.allowedScopes
          ? plugin.scopes.filter((s) => keyRes.key.allowedScopes?.includes(s))
          : [...plugin.scopes];
        if (effectiveScopes.length === 0) {
          res.writeHead(403, {
            'content-type': 'application/json; charset=utf-8',
            'www-authenticate': `Bearer error="insufficient_scope", scope="${plugin.scopes.join(' ')}"`,
          });
          res.end(JSON.stringify({ error: `Key "${keyRes.key.name}" lacks scopes for service "${plugin.id}".` }));
          return;
        }
        authContext = {
          method: 'token',
          scopes: effectiveScopes,
          keyId: keyRes.key.id,
          pathToken: !bearerToken && pathToken ? pathToken : undefined,
        };
      }
    }

    if (!authContext) {
      const lockRes = this.rateLimiter.recordFailure(clientIp);
      this._auditLog?.record(
        {
          clientIp,
          httpMethod: req.method || 'GET',
          transport: 'gateway',
          path: this.keyring.redact(pathname),
          rpcMethod: null,
          toolName: null,
          argsSummary: null,
          statusCode: 403,
          durationMs: 0,
          outcome: 'denied',
          note: 'Invalid gateway credentials',
        },
        this.keyring.getActiveSecret()
      );
      if (lockRes.locked && this._onRateLimitLockout) {
        this._onRateLimitLockout(clientIp, lockRes.retryAfterSec);
      }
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
    const rawHost = String(req.headers.host || `127.0.0.1:${this.port}`);
    const hostCandidate = rawHost.split(',')[0].trim();
    const host = /^[a-z0-9.\-:[\]]+$/i.test(hostCandidate) ? hostCandidate : `127.0.0.1:${this.port}`;
    return `http://${host}`;
  }
}
