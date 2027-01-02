// @ts-check
import http from 'node:http';
import { DEFAULT_SECURITY_HEADERS, sendJson } from './http-utils.js';
import { extractClientIp, isSameMachineRequest } from './rate-limiter.js';
import { RestRouter } from './rest-router.js';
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
   *   isOpenApiEnabled?: (serviceId: string) => boolean,
   *   unifiedMcp?: UnifiedMcpGateway,
   *   dashboardUrl?: string,
   *   operatorController?: import('./unified-mcp.js').OperatorController,
   *   getExtraRedactSecrets?: () => string[],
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
        dashboardUrl: options.dashboardUrl,
        operatorController: options.operatorController,
      });
    this._getExtraRedactSecrets = options.getExtraRedactSecrets ?? (() => []);
    this._restRouter = new RestRouter({
      registry: this.registry,
      unifiedMcp: this._unifiedMcp,
      auditLog: this._auditLog,
      isPaused: this._isPaused,
      isOpenApiEnabled: options.isOpenApiEnabled ?? (() => false),
      getPublicBaseUrl: this._getPublicBaseUrl,
      getProxyPort: () => this.port,
      authenticate: (req, res, pathname, cleanSubPath, rawPathToken, target) =>
        this._authenticateGatewayRequest(req, res, pathname, cleanSubPath, rawPathToken, target),
      getRedactSecrets: () => [
        ...this.keyring.keys.map((k) => k.secret).filter(Boolean),
        ...this._getExtraRedactSecrets().filter(Boolean),
      ],
      onActivity: this._onActivity ?? undefined,
    });
    /** @type {http.Server | null} */
    this._server = null;
    this._activeRequests = 0;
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
   * Returns the count of currently in-flight non-SSE HTTP/MCP requests.
   * Excludes persistent GET SSE streams so idle auto-update detection works while clients stay connected.
   *
   * @returns {number}
   */
  getActiveRequestCount() {
    return this._activeRequests;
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
        const msg = this.keyring.redact(err instanceof Error ? err.message : 'Internal gateway error');
        this._auditLog?.record(
          {
            clientIp: extractClientIp(req),
            httpMethod: req.method || 'GET',
            transport: 'gateway',
            path: this.keyring.redact(String(req.url || '/')),
            rpcMethod: null,
            toolName: null,
            argsSummary: null,
            statusCode: 500,
            durationMs: 0,
            outcome: 'error',
            note: msg,
          },
          this.keyring.keys.map((k) => k.secret).filter(Boolean)
        );
        if (!res.headersSent) {
          sendJson(res, 500, { error: msg });
        }
      });
    });
    server.requestTimeout = 0;
    server.keepAliveTimeout = 300_000;
    server.headersTimeout = 305_000;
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
    await this._unifiedMcp.stop();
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

    const methodUpper = (req.method || 'GET').toUpperCase();
    const acceptHeader = String(req.headers.accept || '').toLowerCase();
    const isSsePath =
      pathname === '/sse' ||
      pathname.startsWith('/sse/') ||
      pathname === '/mcp' ||
      pathname.startsWith('/mcp/') ||
      /^\/[^/]+\/(?:sse|mcp)$/.test(pathname);
    const isSseStream =
      methodUpper === 'GET' &&
      (pathname === '/sse' ||
        pathname.startsWith('/sse/') ||
        (isSsePath && acceptHeader.includes('text/event-stream')));
    if (!isSseStream) {
      this._activeRequests += 1;
      let decremented = false;
      const decActive = () => {
        if (decremented) return;
        decremented = true;
        this._activeRequests = Math.max(0, this._activeRequests - 1);
      };
      res.once('finish', decActive);
      res.once('close', decActive);
      req.setTimeout(120_000, () => {
        if (!res.headersSent) {
          sendJson(res, 408, { error: 'Request timeout' }, DEFAULT_SECURITY_HEADERS);
        }
        req.destroy();
      });
    }

    if (methodUpper === 'OPTIONS') {
      const isSensitiveOAuth = /(?:^|\/)oauth\/(?:authorize|token|register|revoke)(?:\/|$)/i.test(pathname);
      /** @type {Record<string, string>} */
      const headers = {
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers':
          'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
        'access-control-expose-headers': 'Mcp-Session-Id, Mcp-Protocol-Version',
        'access-control-max-age': '86400',
      };
      if (!isSensitiveOAuth) {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
        if (origin) {
          try {
            const parsedOrigin = new URL(origin);
            const publicBase = this._getPublicBaseUrl();
            const isPublic = publicBase && new URL(publicBase).origin === parsedOrigin.origin;
            const isLoopback =
              parsedOrigin.hostname === '127.0.0.1' ||
              parsedOrigin.hostname === 'localhost' ||
              parsedOrigin.hostname === '::1';
            if ((parsedOrigin.protocol === 'https:' || parsedOrigin.protocol === 'http:') && (isPublic || isLoopback)) {
              headers['access-control-allow-origin'] = parsedOrigin.origin;
              headers.vary = 'Origin';
            }
          } catch {
            // Invalid Origin header; omit ACAO.
          }
        }
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    // 1. Root OAuth 2.1 endpoints
    if (pathname.startsWith('/.well-known/') || pathname.startsWith('/oauth/')) {
      const handled = await this.oauth.handleRequest(req, res, url, {
        publicBaseUrl: this._getPublicBaseUrl(),
        auditLog: this._auditLog,
      });
      if (handled) return;
    }

    // 1b. Inbound HMAC-SHA256 automation webhook trigger: POST /automation/hook/:workflowId
    const webhookMatch = /^\/automation\/hook\/([a-z0-9][a-z0-9_-]{0,63})\/?$/i.exec(pathname);
    if (webhookMatch) {
      if ((req.method || 'GET').toUpperCase() !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Use POST /automation/hook/:workflowId.' }, DEFAULT_SECURITY_HEADERS);
        return;
      }
      const autoPlugin = /** @type {any} */ (this.registry.get('automation'));
      if (!autoPlugin || typeof autoPlugin.handleWebhookRequest !== 'function') {
        sendJson(
          res,
          404,
          { ok: false, error: 'Automation webhook handler is not available.' },
          DEFAULT_SECURITY_HEADERS
        );
        return;
      }
      await autoPlugin.handleWebhookRequest(req, res, webhookMatch[1], {
        isPaused: this._isPaused,
        rateLimiter: this.rateLimiter,
        auditLog: this._auditLog,
        sync: url.searchParams.get('sync') === '1',
      });
      return;
    }

    // 1c. Inbound HMAC-SHA256 connector webhook endpoint: POST /connector/hook/:connectionId
    const connectorHookMatch = /^\/connector\/hook\/([a-z0-9][a-z0-9_-]{0,63})\/?$/i.exec(pathname);
    if (connectorHookMatch) {
      if ((req.method || 'GET').toUpperCase() !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Use POST /connector/hook/:connectionId.' }, DEFAULT_SECURITY_HEADERS);
        return;
      }
      const connPlugin = /** @type {any} */ (this.registry.get('connector'));
      if (!connPlugin || typeof connPlugin.handleInboundWebhookRequest !== 'function') {
        sendJson(
          res,
          404,
          { ok: false, error: 'Connector inbound webhook handler is not available.' },
          DEFAULT_SECURITY_HEADERS
        );
        return;
      }
      await connPlugin.handleInboundWebhookRequest(req, res, connectorHookMatch[1], {
        isPaused: this._isPaused,
        rateLimiter: this.rateLimiter,
        auditLog: this._auditLog,
      });
      return;
    }

    // 2. Unified root MCP routing: /(mcp|sse|messages)[/<token>]
    const rootEpMatch = /^\/(mcp|sse|messages)(?:\/([^/]+))?\/?$/.exec(pathname);
    if (rootEpMatch) {
      if (this._isPaused()) {
        this._auditLog?.record(
          {
            clientIp: extractClientIp(req),
            httpMethod: req.method || 'GET',
            transport: 'gateway',
            path: this.keyring.redact(pathname),
            rpcMethod: null,
            toolName: null,
            argsSummary: null,
            statusCode: 503,
            durationMs: 0,
            outcome: 'error',
            note: 'Server is paused by operator.',
          },
          this.keyring.keys.map((k) => k.secret).filter(Boolean)
        );
        sendJson(
          res,
          503,
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: 'Server is paused by operator.' },
            remediation_hint: 'Resume the server from the local-mcp dashboard (127.0.0.1:8933) or CLI.',
          },
          DEFAULT_SECURITY_HEADERS
        );
        return;
      }
      const enabledPlugins = this.registry.list().filter((p) => {
        const st = p.getStatus();
        return st.enabled && st.state !== 'stopped' && st.state !== 'paused';
      });
      if (enabledPlugins.length === 0) {
        this._auditLog?.record(
          {
            clientIp: extractClientIp(req),
            httpMethod: req.method || 'GET',
            transport: 'gateway',
            path: this.keyring.redact(pathname),
            rpcMethod: null,
            toolName: null,
            argsSummary: null,
            statusCode: 503,
            durationMs: 0,
            outcome: 'error',
            note: 'No enabled MCP services are currently running.',
          },
          this.keyring.keys.map((k) => k.secret).filter(Boolean)
        );
        sendJson(res, 503, {
          error: 'No enabled MCP services are currently running.',
          remediation_hint: 'Enable at least one service in the local-mcp dashboard or config.',
        });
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

    // 3. Per-service OpenAPI 3.1 & REST Action endpoints: /<svc>/openapi.json, /<svc>/call[/:tool]
    if (await this._restRouter.handleRequest(req, res, url)) {
      return;
    }

    // Unknown / non-root route
    sendJson(res, 404, { error: 'Not found. Use /mcp or /sse.' });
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
   * @returns {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, allowedServices?: string[] | null, toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean, unrestrictedMasterKey?: boolean, pathToken?: string, isLocalhost?: boolean, isRemoteClient?: boolean } | null}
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
      sendJson(
        res,
        429,
        { error: 'Too many failed authentication attempts. Try again later.' },
        { 'retry-after': String(lockCheck.retryAfterSec ?? 60) }
      );
      return null;
    }

    const resourceEndpoint = cleanSubPath === '/messages' ? '/sse' : cleanSubPath;
    const isRestResource = resourceEndpoint.endsWith('/openapi.json') || resourceEndpoint.endsWith('/call');
    const origin = this._resolveOrigin(req);
    const resourceMetadataUrl = isRestResource
      ? `${origin}/.well-known/oauth-protected-resource`
      : serviceId
        ? `${origin}/.well-known/oauth-protected-resource/${serviceId}${resourceEndpoint}`
        : `${origin}/.well-known/oauth-protected-resource${resourceEndpoint}`;

    /** @type {string | null} */
    let pathToken = null;
    if (rawPathToken) {
      try {
        pathToken = decodeURIComponent(rawPathToken);
      } catch {
        sendJson(res, 400, { error: 'Malformed URL token encoding' });
        return null;
      }
    }
    const authHeader = String(req.headers.authorization || '');
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const bearerToken = bearerMatch?.[1]?.trim() ?? null;

    if (!bearerToken && !pathToken) {
      sendJson(
        res,
        401,
        { error: 'Authentication required' },
        { 'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"` }
      );
      return null;
    }

    /** @type {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, allowedServices?: string[] | null, toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean, unrestrictedMasterKey?: boolean, pathToken?: string, isLocalhost?: boolean, isRemoteClient?: boolean } | null} */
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
        sendJson(
          res,
          401,
          { error: oauthRes.reason },
          { 'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token"` }
        );
        return null;
      }
      const allowedServices = oauthRes.record.allowedServices ?? null;
      const permittedPlugins = allowedServices ? plugins.filter((p) => allowedServices.includes(p.id)) : plugins;
      if (permittedPlugins.length === 0) {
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
            note: 'OAuth token not authorized for target service',
          },
          this.keyring.keys.map((k) => k.secret).filter(Boolean)
        );
        sendJson(
          res,
          403,
          {
            error: serviceId
              ? `OAuth token is not authorized for service "${serviceId}".`
              : 'OAuth token is not authorized for any enabled service.',
          },
          {
            'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", scope="${allTargetScopes.join(' ')}"`,
          }
        );
        return null;
      }
      const permittedScopes = Array.from(new Set(permittedPlugins.flatMap((p) => p.scopes)));
      const matchedScopes = oauthRes.record.scopes.filter((s) => permittedScopes.includes(s));
      const hasAnyPluginScope = permittedPlugins.some((p) => p.scopes.some((s) => matchedScopes.includes(s)));
      if (!hasAnyPluginScope) {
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
            note: 'OAuth token lacks required scope',
          },
          this.keyring.keys.map((k) => k.secret).filter(Boolean)
        );
        sendJson(
          res,
          403,
          {
            error: serviceId
              ? `OAuth token lacks required scope for "${serviceId}".`
              : 'OAuth token lacks required scope for any enabled service.',
          },
          {
            'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", scope="${allTargetScopes.join(' ')}"`,
          }
        );
        return null;
      }
      authContext = {
        method: 'oauth',
        scopes: matchedScopes,
        clientId: oauthRes.record.clientId,
        allowedServices,
        ...(oauthRes.record.toolProfile !== undefined ? { toolProfile: oauthRes.record.toolProfile } : {}),
        ...(oauthRes.record.allowedTools !== undefined ? { allowedTools: oauthRes.record.allowedTools } : {}),
        ...(oauthRes.record.dynamicTools !== undefined ? { dynamicTools: Boolean(oauthRes.record.dynamicTools) } : {}),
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
              note: `Key "${keyRes.key.name}" not authorized for target service`,
            },
            this.keyring.keys.map((k) => k.secret).filter(Boolean)
          );
          sendJson(
            res,
            403,
            {
              error: serviceId
                ? `Key "${keyRes.key.name}" is not authorized for service "${serviceId}".`
                : `Key "${keyRes.key.name}" is not authorized for any enabled service.`,
            },
            { 'www-authenticate': `Bearer error="insufficient_scope", scope="${allTargetScopes.join(' ')}"` }
          );
          return null;
        }
        const permittedScopes = Array.from(new Set(permittedPlugins.flatMap((p) => p.scopes)));
        const effectiveScopes = keyRes.key.allowedScopes
          ? permittedScopes.filter((s) => keyRes.key.allowedScopes?.includes(s))
          : permittedScopes;
        if (effectiveScopes.length === 0) {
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
              note: `Key "${keyRes.key.name}" lacks required scopes`,
            },
            this.keyring.keys.map((k) => k.secret).filter(Boolean)
          );
          sendJson(
            res,
            403,
            {
              error: serviceId
                ? `Key "${keyRes.key.name}" lacks scopes for service "${serviceId}".`
                : `Key "${keyRes.key.name}" lacks scopes for any enabled service.`,
            },
            { 'www-authenticate': `Bearer error="insufficient_scope", scope="${allTargetScopes.join(' ')}"` }
          );
          return null;
        }
        const rl = this.keyring.checkRateLimit(keyRes.key.id);
        if (!rl.allowed) {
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
              note: `Key "${keyRes.key.name}" exceeded rate limit (${rl.limit}/min)`,
            },
            this.keyring.keys.map((k) => k.secret).filter(Boolean)
          );
          sendJson(res, 429, { error: `Rate limit exceeded for key "${keyRes.key.name}".` }, { 'retry-after': '60' });
          return null;
        }
        const matchedKeyId = keyRes.key.id;
        if (typeof res.once === 'function') {
          let usageRecorded = false;
          res.once('finish', () => {
            if (usageRecorded) return;
            usageRecorded = true;
            this.keyring.recordUsage(matchedKeyId, res.statusCode >= 400 ? 'error' : 'ok');
          });
        } else {
          this.keyring.recordUsage(matchedKeyId, 'ok');
        }
        authContext = {
          method: 'token',
          scopes: effectiveScopes,
          keyId: keyRes.key.id,
          allowedServices: keyRes.key.allowedServices ?? null,
          toolProfile: keyRes.key.toolProfile ?? 'all',
          allowedTools: keyRes.key.allowedTools ?? null,
          dynamicTools: Boolean(keyRes.key.dynamicTools),
          unrestrictedMasterKey:
            !keyRes.key.allowedServices &&
            !keyRes.key.allowedScopes &&
            !keyRes.key.allowedTools &&
            String(keyRes.key.toolProfile ?? 'all') !== 'readonly',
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
      sendJson(res, 403, { error: 'Invalid or unauthorized credentials' });
      return null;
    }

    this.rateLimiter.recordSuccess(clientIp);
    authContext.isLocalhost = isSameMachineRequest(req);
    authContext.isRemoteClient = !authContext.isLocalhost;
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
