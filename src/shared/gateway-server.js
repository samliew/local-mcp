// @ts-check
import http from 'node:http';
import { extractClientIp } from './rate-limiter.js';
import { UnifiedMcpGateway } from './unified-mcp.js';

/**
 * Root loopback HTTP gateway (`127.0.0.1:8932`) for `local-mcp`.
 *
 * - Serves OAuth 2.1 discovery & consent endpoints at origin root (`/.well-known/*`, `/oauth/*`).
 * - Routes `/<service>/(mcp|sse|messages)[/<token>]` via {@link import('./service-plugin.js').ServiceRegistry}.
 * - Routes unified `/(mcp|sse|messages)[/<token>]` across all enabled & authorized services via {@link UnifiedMcpGateway}.
 * - Fails closed on unknown root paths (`404`).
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
   *   unifiedMcp?: UnifiedMcpGateway,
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
    this._unifiedMcp =
      options.unifiedMcp ??
      new UnifiedMcpGateway({
        registry: this.registry,
        auditLog: this._auditLog,
      });
    /** @type {http.Server | null} */
    this._server = null;
  }

  /**
   * Returns the unified `/mcp` aggregator instance.
   *
   * @returns {UnifiedMcpGateway}
   */
  getUnifiedMcp() {
    return this._unifiedMcp;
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
    server.requestTimeout = 0;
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

    // 2. Unified root MCP routing: /(mcp|sse|messages)[/<token>]
    const rootEpMatch = /^\/(mcp|sse|messages)(?:\/([^/]+))?\/?$/.exec(pathname);
    if (rootEpMatch) {
      if (this._isPaused()) {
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
      const enabledPlugins = this.registry.list().filter((p) => {
        const st = p.getStatus();
        return st.enabled && st.state !== 'stopped' && st.state !== 'paused';
      });
      if (enabledPlugins.length === 0) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'No enabled MCP services are currently running.' }));
        return;
      }
      const cleanSubPath = `/${rootEpMatch[1]}`;
      const authResult = this._authenticateGatewayRequest(req, res, pathname, cleanSubPath, rootEpMatch[2] ?? null, {
        serviceId: null,
        plugins: enabledPlugins,
      });
      if (!authResult) return;
      if (this._onActivity) this._onActivity();
      await this._unifiedMcp.handleMcpRequest(req, res, cleanSubPath, authResult);
      return;
    }

    // 3. Per-service routing: /<service>/(mcp|sse|messages)[/<token>] or /<service>/(oauth|.well-known)/*
    const resolved = this.registry.resolveByPath(pathname);
    if (!resolved) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found. Use /mcp or /<service>/mcp (e.g. /browser/mcp or /folder/mcp).' }));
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

    // Parse endpoint + optional path token: /(mcp|sse|messages)[/<token>]
    const epMatch = /^\/(mcp|sse|messages)(?:\/([^/]+))?\/?$/.exec(subPath);
    if (!epMatch) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Unknown endpoint "${subPath}" on service "${plugin.id}".` }));
      return;
    }

    const cleanSubPath = `/${epMatch[1]}`;
    const authContext = this._authenticateGatewayRequest(req, res, pathname, cleanSubPath, epMatch[2] ?? null, {
      serviceId: plugin.id,
      plugins: [plugin],
    });
    if (!authContext) return;
    if (this._onActivity) this._onActivity();

    // 6. Delegate to service plugin
    await plugin.handleMcpRequest(req, res, cleanSubPath, authContext);
  }

  /**
   * Enforces IP rate-limiting and authenticates an incoming gateway request
   * against OAuth 2.1 or the Master Keyring for either a single service or
   * the unified `/mcp` endpoint.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {string} pathname
   * @param {string} cleanSubPath
   * @param {string | null} rawPathToken
   * @param {{ serviceId: string | null, plugins: import('./service-plugin.js').McpServicePlugin[] }} target
   * @returns {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, allowedServices?: string[] | null, pathToken?: string } | null}
   */
  _authenticateGatewayRequest(req, res, pathname, cleanSubPath, rawPathToken, target) {
    const { serviceId, plugins } = target;
    const allTargetScopes = Array.from(new Set(plugins.flatMap((p) => p.scopes)));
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
        this.keyring.keys.map((k) => k.secret).filter(Boolean)
      );
      res.writeHead(429, {
        'content-type': 'application/json; charset=utf-8',
        'retry-after': String(lockCheck.retryAfterSec ?? 60),
      });
      res.end(JSON.stringify({ error: 'Too many failed authentication attempts. Try again later.' }));
      return null;
    }

    const resourceEndpoint = cleanSubPath === '/messages' ? '/sse' : cleanSubPath;
    const origin = this._resolveOrigin(req);
    const resourceMetadataUrl = serviceId
      ? `${origin}/.well-known/oauth-protected-resource/${serviceId}${resourceEndpoint}`
      : `${origin}/.well-known/oauth-protected-resource${resourceEndpoint}`;

    /** @type {string | null} */
    let pathToken = null;
    if (rawPathToken) {
      try {
        pathToken = decodeURIComponent(rawPathToken);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Malformed URL token encoding' }));
        return null;
      }
    }
    const authHeader = String(req.headers.authorization || '');
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const bearerToken = bearerMatch?.[1]?.trim() ?? null;

    if (!bearerToken && !pathToken) {
      res.writeHead(401, {
        'content-type': 'application/json; charset=utf-8',
        'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
      });
      res.end(JSON.stringify({ error: 'Authentication required' }));
      return null;
    }

    /** @type {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, allowedServices?: string[] | null, pathToken?: string } | null} */
    let authContext = null;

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
          this.keyring.keys.map((k) => k.secret).filter(Boolean)
        );
        res.writeHead(401, {
          'content-type': 'application/json; charset=utf-8',
          'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token"`,
        });
        res.end(JSON.stringify({ error: oauthRes.reason }));
        return null;
      }
      const matchedScopes = oauthRes.record.scopes.filter((s) => allTargetScopes.includes(s));
      const hasAnyPluginScope = plugins.some((p) => p.scopes.some((s) => matchedScopes.includes(s)));
      if (!hasAnyPluginScope) {
        res.writeHead(403, {
          'content-type': 'application/json; charset=utf-8',
          'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", scope="${allTargetScopes.join(' ')}"`,
        });
        res.end(
          JSON.stringify({
            error: serviceId
              ? `OAuth token lacks required scope for "${serviceId}".`
              : 'OAuth token lacks required scope for any enabled service.',
          })
        );
        return null;
      }
      authContext = {
        method: 'oauth',
        scopes: matchedScopes,
        clientId: oauthRes.record.clientId,
        allowedServices: null,
      };
    }

    if (!authContext) {
      const candidate = bearerToken || pathToken || '';
      const keyRes = this.keyring.verify(candidate);
      if (keyRes.valid) {
        const permittedPlugins = plugins.filter(
          (p) => !keyRes.key.allowedServices || keyRes.key.allowedServices.includes(p.id)
        );
        if (permittedPlugins.length === 0) {
          res.writeHead(403, {
            'content-type': 'application/json; charset=utf-8',
            'www-authenticate': `Bearer error="insufficient_scope", scope="${allTargetScopes.join(' ')}"`,
          });
          res.end(
            JSON.stringify({
              error: serviceId
                ? `Key "${keyRes.key.name}" is not authorized for service "${serviceId}".`
                : `Key "${keyRes.key.name}" is not authorized for any enabled service.`,
            })
          );
          return null;
        }
        const permittedScopes = Array.from(new Set(permittedPlugins.flatMap((p) => p.scopes)));
        const effectiveScopes = keyRes.key.allowedScopes
          ? permittedScopes.filter((s) => keyRes.key.allowedScopes?.includes(s))
          : permittedScopes;
        if (effectiveScopes.length === 0) {
          res.writeHead(403, {
            'content-type': 'application/json; charset=utf-8',
            'www-authenticate': `Bearer error="insufficient_scope", scope="${allTargetScopes.join(' ')}"`,
          });
          res.end(
            JSON.stringify({
              error: serviceId
                ? `Key "${keyRes.key.name}" lacks scopes for service "${serviceId}".`
                : `Key "${keyRes.key.name}" lacks scopes for any enabled service.`,
            })
          );
          return null;
        }
        authContext = {
          method: 'token',
          scopes: effectiveScopes,
          keyId: keyRes.key.id,
          allowedServices: keyRes.key.allowedServices ?? null,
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
        this.keyring.keys.map((k) => k.secret).filter(Boolean)
      );
      if (lockRes.locked && this._onRateLimitLockout) {
        this._onRateLimitLockout(clientIp, lockRes.retryAfterSec);
      }
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid or unauthorized credentials' }));
      return null;
    }

    this.rateLimiter.recordSuccess(clientIp);
    return authContext;
  }

  /**
   * @param {http.IncomingMessage} req
   * @returns {string}
   */
  _resolveOrigin(req) {
    const pub = this._getPublicBaseUrl();
    if (pub) return pub.replace(/\/+$/, '');
    const rawHost = String(req.headers.host || '');
    const hostCandidate = rawHost.split(',')[0].trim();
    if (/^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(hostCandidate)) {
      return `http://${hostCandidate}`;
    }
    return `http://127.0.0.1:${this.port}`;
  }
}
