// @ts-check
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { escapeHtml } from './audit-formatter.js';
import { renderDashboardFooterHtml } from './dashboard-shell.js';
import { DEFAULT_SECURITY_HEADERS, PayloadTooLargeError, readBoundedBody } from './http-utils.js';
import { fetchClientMetadataDocument, isClientMetadataUrl } from './oauth-cimd.js';
import { extractClientIp, isLoopbackAddress, isSameMachineRequest, RateLimiter } from './rate-limiter.js';

/**
 * @typedef {Object} OAuthClientRecord
 * @property {string} clientId
 * @property {string} clientName
 * @property {string[]} redirectUris
 * @property {string} createdAt
 * @property {string | null} [lastUsedAt]
 */

/**
 * @typedef {Object} OAuthAccessTokenRecord
 * @property {string} token
 * @property {string} clientId
 * @property {string[]} scopes
 * @property {string | null} resource
 * @property {string[] | null} [allowedServices]
 * @property {string} [toolProfile]
 * @property {string[] | null} [allowedTools]
 * @property {boolean} [dynamicTools]
 * @property {number} expiresAt
 * @property {string} createdAt
 */

/**
 * @typedef {Object} OAuthRefreshTokenRecord
 * @property {string} token
 * @property {string} clientId
 * @property {string[]} scopes
 * @property {string | null} resource
 * @property {string[] | null} [allowedServices]
 * @property {string} [toolProfile]
 * @property {string[] | null} [allowedTools]
 * @property {boolean} [dynamicTools]
 * @property {number} expiresAt
 * @property {string} createdAt
 */

/**
 * @typedef {Object} PendingAuthorization
 * @property {string} requestId
 * @property {string} userCode - 6-character uppercase verification code (e.g. 'A7K9M2').
 * @property {string} clientId
 * @property {string} clientName
 * @property {string} redirectUri
 * @property {string} state
 * @property {string} codeChallenge
 * @property {'S256'} codeChallengeMethod
 * @property {string[]} requestedScopes
 * @property {string | null} resource
 * @property {'pending' | 'approved' | 'denied'} status
 * @property {string[]} grantedScopes
 * @property {string | null} authCode
 * @property {string} [statusSecret]
 * @property {string} [csrfToken]
 * @property {number} expiresAt
 * @property {string} createdAt
 */

/**
 * @typedef {Object} AuthCodeRecord
 * @property {string} code
 * @property {string} clientId
 * @property {string} redirectUri
 * @property {string} codeChallenge
 * @property {string[]} scopes
 * @property {string | null} resource
 * @property {string[] | null} [allowedServices]
 * @property {string} [toolProfile]
 * @property {string[] | null} [allowedTools]
 * @property {boolean} [dynamicTools]
 * @property {number} expiresAt
 */

const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const REFRESH_ROTATION_GRACE_MS = 30 * 1000; // 30 seconds for concurrent multi-node refreshes
const AUTH_CODE_TTL_MS = 60 * 1000; // 60 seconds
const PENDING_AUTH_TTL_MS = 10 * 60 * 1000; // 10 minutes
const UNVERIFIED_CLIENT_TTL_MS = 15 * 60 * 1000; // 15 minutes
const PENDING_NOTIFY_COOLDOWN_MS = 10 * 1000; // Rate-limit duplicate desktop toasts per client
const MAX_CLIENTS = 100;
const MAX_PENDING_CLIENTS = 100;
const MAX_PENDING_AUTHS = 50;
const MAX_AUTH_CODES = 100;
const MAX_ACCESS_TOKENS = 500;
const MAX_REFRESH_TOKENS = 500;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Generates a 6-character human-readable hyphenated verification code (`XXX-YYY`, no ambiguous 0/O/1/I).
 *
 * @returns {string}
 */
function generateUserCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    if (i === 3) out += '-';
    out += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
  }
  return out;
}

/**
 * Validates an OAuth 2.1 `redirect_uri` per RFC 8252:
 * must be a valid URL without fragment, using `https:` or loopback `http:` (`127.0.0.1`, `[::1]`, `localhost`).
 *
 * @param {string} raw
 * @returns {boolean}
 */
export function isValidRedirectUri(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') {
    const h = parsed.hostname.toLowerCase();
    return h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === 'localhost';
  }
  return false;
}

/**
 * Evicts oldest entries from a Map when size reaches `limit`.
 *
 * @template K, V
 * @param {Map<K, V>} map
 * @param {number} limit
 */
function capMap(map, limit) {
  while (map.size >= limit) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

/**
 * Computes RFC 7636 S256 code challenge from a PKCE code_verifier.
 *
 * @param {string} verifier
 * @returns {string}
 */
export function computePkceS256(verifier) {
  return crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/**
 * Reads an HTTP request body up to `maxBytes`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
async function readBody(req, maxBytes = 64 * 1024) {
  try {
    return await readBoundedBody(req, maxBytes, {
      tooLargeMessage: 'Request body too large',
      timeoutMs: 30_000,
    });
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      throw new Error('Request body too large');
    }
    throw err;
  }
}

/**
 * Root OAuth 2.1 Authorization Server for `local-mcp`.
 * Serves RFC 8414/9728 metadata, RFC 7591 dynamic client registration,
 * PKCE S256 authorization with 6-char dashboard consent + Master Token fallback,
 * and service-scoped `lmcp_at_*` / `lmcp_rt_*` tokens.
 */
export class OAuthServer {
  /**
   * @param {{
   *   oauthFile: string,
   *   keyring: import('./keyring-store.js').KeyringStore,
   *   rateLimiter?: import('./rate-limiter.js').RateLimiter | null,
   *   getAvailableScopes?: () => string[],
   *   onPendingAuthCreated?: (pending: PendingAuthorization) => void,
   * }} options
   */
  constructor(options) {
    this.oauthFile = options.oauthFile;
    this.keyring = options.keyring;
    this.rateLimiter = options.rateLimiter ?? null;
    this._registerLimiter = new RateLimiter({ maxFailures: 20, windowMs: 60_000, lockoutMs: 5 * 60_000 });
    this._registerCreateLimiter = new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 5 * 60_000 });
    this._authorizeLimiter = new RateLimiter({ maxFailures: 30, windowMs: 60_000, lockoutMs: 5 * 60_000 });
    this._authorizeCreateLimiter = new RateLimiter({ maxFailures: 30, windowMs: 60_000, lockoutMs: 5 * 60_000 });
    this._revokeLimiter = new RateLimiter({ maxFailures: 30, windowMs: 60_000, lockoutMs: 5 * 60_000 });
    this._getAvailableScopes =
      options.getAvailableScopes ??
      (() => ['browser:read', 'browser:write', 'folder:read', 'folder:write', 'folder:shell']);
    this._onPendingAuthCreated = options.onPendingAuthCreated ?? null;

    /** @type {Map<string, OAuthClientRecord>} */
    this.clients = new Map();
    /** @type {Map<string, OAuthClientRecord & { expiresAt: number }>} */
    this.pendingClients = new Map();
    /** @type {Map<string, OAuthAccessTokenRecord>} */
    this.accessTokens = new Map();
    /** @type {Map<string, OAuthRefreshTokenRecord>} */
    this.refreshTokens = new Map();
    /** @type {Map<string, PendingAuthorization>} */
    this.pendingAuths = new Map();
    /** @type {Map<string, AuthCodeRecord>} */
    this.authCodes = new Map();
    /** @type {Map<string, { clientId: string, response: Record<string, unknown>, expiresAt: number }>} */
    this._recentRefreshRotations = new Map();
    /** @type {Map<string, { clientId: string, promise: Promise<Record<string, unknown>> }>} */
    this._inFlightRefreshRotations = new Map();
    this._revocationEpoch = 0;
    /** @type {Promise<void>} */
    this._persistQueue = Promise.resolve();
    this._lastUsedPersistAt = 0;
    /** @type {Map<string, number>} */
    this._lastPendingNotifyByClient = new Map();
  }

  /**
   * Loads persisted OAuth clients and tokens from disk.
   *
   * @returns {Promise<void>}
   */
  async load() {
    if (!existsSync(this.oauthFile)) return;
    try {
      const raw = await readFile(this.oauthFile, 'utf8');
      const parsed = JSON.parse(raw);
      const now = Date.now();
      if (Array.isArray(parsed.accessTokens)) {
        for (const t of parsed.accessTokens) {
          if (t && typeof t.token === 'string' && t.expiresAt > now) this.accessTokens.set(t.token, t);
        }
      }
      if (Array.isArray(parsed.refreshTokens)) {
        for (const r of parsed.refreshTokens) {
          if (r && typeof r.token === 'string' && r.expiresAt > now) this.refreshTokens.set(r.token, r);
        }
      }
      if (Array.isArray(parsed.clients)) {
        let prunedLegacy = false;
        for (const c of parsed.clients) {
          if (!c || typeof c.clientId !== 'string') continue;
          const hasActiveToken =
            Array.from(this.accessTokens.values()).some((t) => t.clientId === c.clientId) ||
            Array.from(this.refreshTokens.values()).some((r) => r.clientId === c.clientId);
          // Prune legacy unverified DCR registrations that never obtained a token.
          if (!c.lastUsedAt && !hasActiveToken) {
            prunedLegacy = true;
            continue;
          }
          this.clients.set(c.clientId, c);
        }
        if (prunedLegacy) {
          await this.persist().catch(() => {});
        }
      }
    } catch {
      // Ignore corrupt state file and start clean.
    }
  }

  /**
   * Atomically persists clients and non-expired tokens to `oauth.json` (`0o600`),
   * serialized to prevent concurrent rename races.
   *
   * @returns {Promise<void>}
   */
  persist() {
    const now = Date.now();
    const payload = {
      version: 1,
      clients: Array.from(this.clients.values()),
      accessTokens: Array.from(this.accessTokens.values()).filter((t) => t.expiresAt > now),
      refreshTokens: Array.from(this.refreshTokens.values()).filter((r) => r.expiresAt > now),
    };
    const snapshot = `${JSON.stringify(payload, null, 2)}\n`;
    const run = async () => {
      const dir = path.dirname(this.oauthFile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
      const tmpPath = `${this.oauthFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        await writeFile(tmpPath, snapshot, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpPath, 0o600).catch(() => {});
        await rename(tmpPath, this.oauthFile);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
      await chmod(this.oauthFile, 0o600).catch(() => {});
    };
    const next = this._persistQueue.then(run, run);
    this._persistQueue = next.catch(() => {});
    return next;
  }

  /**
   * Waits for any in-flight background OAuth state persistence to finish.
   *
   * @returns {Promise<void>}
   */
  async flush() {
    await this._persistQueue;
  }

  /**
   * Updates `lastUsedAt` for an OAuth client and throttles background disk persistence.
   *
   * @param {string} clientId
   * @param {boolean} [skipPersist]
   */
  _touchClientLastUsed(clientId, skipPersist = false) {
    const client = this.clients.get(clientId);
    if (!client) return;
    const now = Date.now();
    client.lastUsedAt = new Date(now).toISOString();
    if (!skipPersist && now - this._lastUsedPersistAt >= 60_000) {
      this._lastUsedPersistAt = now;
      void this.persist().catch(() => {});
    }
  }

  /**
   * Verifies a Bearer OAuth access token (`lmcp_at_*`).
   *
   * @param {string} token
   * @param {{ requiredScope?: string }} [context]
   * @returns {{ valid: true, record: OAuthAccessTokenRecord } | { valid: false, reason: string, code?: 'expired' }}
   */
  verifyAccessToken(token, context = {}) {
    if (typeof token !== 'string' || !token.startsWith('lmcp_at_')) {
      return { valid: false, reason: 'Invalid OAuth access token format' };
    }
    const rec = this.accessTokens.get(token);
    if (!rec) {
      return { valid: false, reason: 'Unknown OAuth access token' };
    }
    if (rec.expiresAt <= Date.now()) {
      this.accessTokens.delete(token);
      return { valid: false, reason: 'OAuth access token expired', code: 'expired' };
    }
    if (context.requiredScope && !rec.scopes.includes(context.requiredScope)) {
      return { valid: false, reason: `Token missing required scope "${context.requiredScope}"` };
    }
    this._touchClientLastUsed(rec.clientId);
    return { valid: true, record: rec };
  }

  /**
   * Lists non-expired pending dashboard consent requests with internal secrets stripped.
   *
   * @returns {Array<Omit<PendingAuthorization, 'statusSecret' | 'csrfToken' | 'authCode' | 'codeChallenge'>>}
   */
  listPendingAuthorizations() {
    const now = Date.now();
    /** @type {Array<Omit<PendingAuthorization, 'statusSecret' | 'csrfToken' | 'authCode' | 'codeChallenge'>>} */
    const list = [];
    for (const [id, p] of this.pendingAuths.entries()) {
      if (p.expiresAt <= now) {
        this.pendingAuths.delete(id);
      } else if (p.status === 'pending') {
        const { statusSecret: _ss, csrfToken: _ct, authCode: _ac, codeChallenge: _cc, ...publicPending } = p;
        void _ss;
        void _ct;
        void _ac;
        void _cc;
        list.push(publicPending);
      }
    }
    return list;
  }

  /**
   * Approves a pending OAuth authorization request (from loopback dashboard or Master Token).
   *
   * @param {string} requestId
   * @param {string[]} [grantedScopes]
   * @param {{ allowedServices?: string[] | null, toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean }} [restrictions]
   * @returns {PendingAuthorization}
   */
  approvePendingAuthorization(requestId, grantedScopes, restrictions = {}) {
    const pending = this.pendingAuths.get(requestId);
    if (!pending || pending.expiresAt <= Date.now()) {
      throw new Error('Authorization request not found or expired.');
    }
    if (pending.status !== 'pending') {
      throw new Error('Authorization request has already been resolved.');
    }
    const available = this._getAvailableScopes();
    const scopes =
      grantedScopes !== undefined && grantedScopes !== null
        ? Array.isArray(grantedScopes)
          ? grantedScopes.filter((s) => available.includes(s))
          : []
        : [...pending.requestedScopes];
    if (scopes.length === 0) {
      throw new Error('At least one valid scope must be granted.');
    }
    if (!this.clients.has(pending.clientId) && !this.pendingClients.has(pending.clientId)) {
      this.pendingAuths.delete(requestId);
      throw new Error('OAuth client has been revoked.');
    }
    capMap(this.authCodes, MAX_AUTH_CODES);
    const code = `lmcp_code_${crypto.randomBytes(24).toString('base64url')}`;
    this.authCodes.set(code, {
      code,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes,
      resource: pending.resource,
      ...(restrictions.allowedServices !== undefined ? { allowedServices: restrictions.allowedServices } : {}),
      ...(restrictions.toolProfile !== undefined ? { toolProfile: restrictions.toolProfile } : {}),
      ...(restrictions.allowedTools !== undefined ? { allowedTools: restrictions.allowedTools } : {}),
      ...(restrictions.dynamicTools !== undefined ? { dynamicTools: Boolean(restrictions.dynamicTools) } : {}),
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });
    pending.status = 'approved';
    pending.grantedScopes = scopes;
    pending.authCode = code;
    return pending;
  }

  /**
   * Denies a pending OAuth authorization request.
   *
   * @param {string} requestId
   * @returns {PendingAuthorization}
   */
  denyPendingAuthorization(requestId) {
    const pending = this.pendingAuths.get(requestId);
    if (!pending) {
      throw new Error('Authorization request not found.');
    }
    pending.status = 'denied';
    return pending;
  }

  /**
   * Lists registered OAuth clients and their active token counts.
   *
   * @returns {Array<OAuthClientRecord & { activeTokens: number }>}
   */
  listClients() {
    const now = Date.now();
    return Array.from(this.clients.values()).map((c) => {
      let activeTokens = 0;
      for (const t of this.accessTokens.values()) {
        if (t.clientId === c.clientId && t.expiresAt > now) activeTokens++;
      }
      return { ...c, lastUsedAt: c.lastUsedAt ?? null, activeTokens };
    });
  }

  /**
   * Revokes a client and all its issued access/refresh tokens.
   *
   * @param {string} clientId
   * @returns {Promise<void>}
   */
  async revokeClient(clientId) {
    this._revocationEpoch += 1;
    this.clients.delete(clientId);
    this.pendingClients.delete(clientId);
    for (const [reqId, pending] of this.pendingAuths.entries()) {
      if (pending.clientId === clientId) this.pendingAuths.delete(reqId);
    }
    for (const [code, rec] of this.authCodes.entries()) {
      if (rec.clientId === clientId) this.authCodes.delete(code);
    }
    for (const [tok, rec] of this.accessTokens.entries()) {
      if (rec.clientId === clientId) this.accessTokens.delete(tok);
    }
    for (const [tok, rec] of this.refreshTokens.entries()) {
      if (rec.clientId === clientId) this.refreshTokens.delete(tok);
    }
    for (const [tok, rec] of this._recentRefreshRotations.entries()) {
      if (rec.clientId === clientId) this._recentRefreshRotations.delete(tok);
    }
    await this.persist();
  }

  /**
   * Revokes all active OAuth access and refresh tokens (e.g. on Master Key rotation).
   *
   * @returns {Promise<void>}
   */
  async revokeAllSessions() {
    this._revocationEpoch += 1;
    this.accessTokens.clear();
    this.refreshTokens.clear();
    this._recentRefreshRotations.clear();
    this.authCodes.clear();
    await this.persist();
  }

  /**
   * Prunes expired pending authorizations, auth codes, and tokens.
   *
   * @param {number} [now]
   */
  _pruneExpired(now = Date.now()) {
    for (const [id, c] of this.pendingClients.entries()) {
      if (c.expiresAt <= now) this.pendingClients.delete(id);
    }
    for (const [id, p] of this.pendingAuths.entries()) {
      if (p.expiresAt <= now) this.pendingAuths.delete(id);
    }
    for (const [code, c] of this.authCodes.entries()) {
      if (c.expiresAt <= now) this.authCodes.delete(code);
    }
    for (const [tok, t] of this.accessTokens.entries()) {
      if (t.expiresAt <= now) this.accessTokens.delete(tok);
    }
    for (const [tok, r] of this.refreshTokens.entries()) {
      if (r.expiresAt <= now) this.refreshTokens.delete(tok);
    }
    for (const [tok, r] of this._recentRefreshRotations.entries()) {
      if (r.expiresAt <= now) this._recentRefreshRotations.delete(tok);
    }
  }

  /**
   * Resolves the public origin (`https://...` or `http://...`) for metadata URLs.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {string | null} [publicBaseUrl]
   * @returns {string}
   */
  _resolveOrigin(req, publicBaseUrl = null) {
    if (publicBaseUrl) {
      return publicBaseUrl.replace(/\/+$/, '');
    }
    const fallbackPort = 8932;
    const rawHost = String(req.headers.host || '');
    const hostCandidate = rawHost.split(',')[0].trim();
    if (/^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(hostCandidate)) {
      return `http://${hostCandidate}`;
    }
    return `http://127.0.0.1:${fallbackPort}`;
  }

  /**
   * Handles root `/.well-known/*` and `/oauth/*` HTTP requests.
   * Returns `true` if the request was handled, `false` otherwise.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {{ publicBaseUrl?: string | null }} [opts]
   * @returns {Promise<boolean>}
   */
  /**
   * Handles incoming OAuth 2.1 / OIDC / Protected Resource HTTP requests.
   * Supports both root endpoints (`/oauth/*`, `/.well-known/*`) and per-service
   * isolated endpoints (`/<service>/oauth/*`, `/.well-known/oauth-authorization-server/<service>`).
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {{ publicBaseUrl?: string | null, auditLog?: import('./audit-log.js').AuditLog | null }} [opts]
   * @returns {Promise<boolean>} True if the request matched an OAuth route and was handled.
   */
  async handleRequest(req, res, url, opts = {}) {
    const rawPathname = url.pathname;
    const method = req.method || 'GET';
    const origin = this._resolveOrigin(req, opts.publicBaseUrl ?? null);

    // 1. RFC 8414 Authorization Server Metadata (+ OIDC alias)
    if (
      (method === 'GET' || method === 'HEAD') &&
      /^\/\.well-known\/(?:oauth-authorization-server|openid-configuration)(?:\/(?:mcp|sse))?\/?$/.test(rawPathname)
    ) {
      const allScopes = this._getAvailableScopes();
      this._sendJson(
        res,
        200,
        {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          revocation_endpoint: `${origin}/oauth/revoke`,
          introspection_endpoint: `${origin}/oauth/introspect`,
          client_id_metadata_document_supported: true,
          authorization_response_iss_parameter_supported: true,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: allScopes,
        },
        method === 'HEAD'
      );
      return true;
    }

    // 2. RFC 9728 Protected Resource Metadata (root or /.well-known/oauth-protected-resource/(mcp|sse|messages))
    if (
      (method === 'GET' || method === 'HEAD') &&
      /^\/\.well-known\/oauth-protected-resource(?:\/(?:mcp|sse|messages))?\/?$/.test(rawPathname)
    ) {
      const suffix = rawPathname.slice('/.well-known/oauth-protected-resource'.length);
      const resourcePath = suffix && suffix !== '/' ? suffix : '';
      const allScopes = this._getAvailableScopes();
      this._sendJson(
        res,
        200,
        {
          resource: `${origin}${resourcePath}`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          scopes_supported: allScopes,
        },
        method === 'HEAD'
      );
      return true;
    }

    const pathname = rawPathname;
    const oauthBasePath = '/oauth';

    // 3. RFC 7591 Dynamic Client Registration
    if (method === 'POST' && pathname === '/oauth/register') {
      const clientIp = extractClientIp(req);
      const regLock = this._registerLimiter.check(clientIp);
      const createLock = this._registerCreateLimiter.check(clientIp);
      if (!regLock.allowed || !createLock.allowed) {
        const retryAfter = Math.max(regLock.retryAfterSec ?? 0, createLock.retryAfterSec ?? 0);
        this._sendJson(res, 429, { error: 'too_many_requests', retry_after: retryAfter });
        return true;
      }
      try {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const redirectUris = Array.isArray(body.redirect_uris)
          ? body.redirect_uris.filter((/** @type {unknown} */ u) => typeof u === 'string' && isValidRedirectUri(u))
          : [];
        if (redirectUris.length === 0) {
          this._registerLimiter.recordFailure(clientIp);
          this._sendJson(res, 400, {
            error: 'invalid_client_metadata',
            error_description: 'Valid https:// or loopback http:// redirect_uris required',
          });
          return true;
        }
        this._pruneExpired();
        if (this.clients.size >= MAX_CLIENTS) {
          this._sendJson(res, 503, {
            error: 'temporarily_unavailable',
            error_description: 'Maximum registered OAuth clients reached.',
          });
          return true;
        }
        capMap(this.pendingClients, MAX_PENDING_CLIENTS);
        this._registerCreateLimiter.recordFailure(clientIp);
        const clientId = `lmcp_client_${crypto.randomBytes(12).toString('hex')}`;
        const clientName =
          typeof body.client_name === 'string' && body.client_name.trim()
            ? body.client_name.trim().slice(0, 80)
            : 'MCP Client';
        /** @type {OAuthClientRecord} */
        const rec = {
          clientId,
          clientName,
          redirectUris,
          createdAt: new Date().toISOString(),
        };
        this.pendingClients.set(clientId, {
          ...rec,
          expiresAt: Date.now() + UNVERIFIED_CLIENT_TTL_MS,
        });
        this._sendJson(res, 201, {
          client_id: rec.clientId,
          client_name: rec.clientName,
          redirect_uris: rec.redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        });
      } catch (err) {
        this._registerLimiter.recordFailure(clientIp);
        const msg = err instanceof Error ? err.message : String(err);
        const isTooLarge = msg.includes('too large');
        this._sendJson(res, isTooLarge ? 413 : 400, {
          error: isTooLarge ? 'payload_too_large' : 'invalid_client_metadata',
          error_description: msg,
        });
      }
      return true;
    }

    // 4. GET /oauth/authorize — Interactive consent page (6-char code + Master Token fallback)
    if (method === 'GET' && pathname === '/oauth/authorize') {
      const clientIp = extractClientIp(req);
      const authLock = this._authorizeLimiter.check(clientIp);
      const authCreateLock = this._authorizeCreateLimiter.check(clientIp);
      if (!authLock.allowed || !authCreateLock.allowed) {
        const retryAfter = Math.max(authLock.retryAfterSec ?? 0, authCreateLock.retryAfterSec ?? 0);
        this._sendJson(res, 429, { error: 'too_many_requests', retry_after: retryAfter });
        return true;
      }
      const responseType = url.searchParams.get('response_type') || '';
      if (responseType !== 'code') {
        this._authorizeLimiter.recordFailure(clientIp);
        this._sendJson(res, 400, {
          error: 'unsupported_response_type',
          error_description: 'Only response_type=code is supported',
        });
        return true;
      }
      const clientId = url.searchParams.get('client_id') || '';
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const state = url.searchParams.get('state') || '';
      const codeChallenge = url.searchParams.get('code_challenge') || '';
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'S256';
      const resource = url.searchParams.get('resource');
      const scopeParam = url.searchParams.get('scope') || '';

      this._pruneExpired();
      let client = this.clients.get(clientId) || this.pendingClients.get(clientId);
      if (!client && isClientMetadataUrl(clientId)) {
        try {
          const doc = await fetchClientMetadataDocument(clientId, { isValidRedirectUri });
          capMap(this.pendingClients, MAX_PENDING_CLIENTS);
          const cimdClient = {
            clientId: doc.client_id,
            clientName:
              typeof doc.client_name === 'string' && doc.client_name.trim()
                ? doc.client_name.trim().slice(0, 80)
                : new URL(doc.client_id).hostname,
            redirectUris: doc.redirect_uris,
            createdAt: new Date().toISOString(),
            expiresAt: Date.now() + UNVERIFIED_CLIENT_TTL_MS,
          };
          this.pendingClients.set(clientId, cimdClient);
          client = cimdClient;
        } catch (err) {
          this._authorizeLimiter.recordFailure(clientIp);
          this._sendJson(res, 400, {
            error: 'invalid_client',
            error_description: err instanceof Error ? err.message : 'Invalid Client ID Metadata Document',
          });
          return true;
        }
      }
      if (!client || !client.redirectUris.includes(redirectUri)) {
        this._authorizeLimiter.recordFailure(clientIp);
        this._sendJson(res, 400, { error: 'invalid_request', error_description: 'Unknown client_id or redirect_uri' });
        return true;
      }
      if (codeChallengeMethod !== 'S256' || !PKCE_S256_CHALLENGE_RE.test(codeChallenge)) {
        this._authorizeLimiter.recordFailure(clientIp);
        this._sendJson(res, 400, {
          error: 'invalid_request',
          error_description: 'Valid 43-character base64url PKCE S256 code_challenge required',
        });
        return true;
      }
      this._pruneExpired();
      if (this.pendingAuths.size >= MAX_PENDING_AUTHS) {
        this._sendJson(res, 503, {
          error: 'temporarily_unavailable',
          error_description: 'Too many pending authorization requests.',
        });
        return true;
      }
      this._authorizeCreateLimiter.recordFailure(clientIp);

      const available = this._getAvailableScopes();
      const defaultScopes = available;
      const requestedScopes = scopeParam
        ? scopeParam
            .split(/\s+/)
            .map((s) => s.trim())
            .filter((s) => available.includes(s))
        : defaultScopes;

      const requestId = `req_${crypto.randomBytes(12).toString('hex')}`;
      const statusSecret = crypto.randomBytes(16).toString('hex');
      const csrfToken = crypto.randomBytes(16).toString('hex');
      /** @type {PendingAuthorization} */
      const pending = {
        requestId,
        userCode: generateUserCode(),
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod: 'S256',
        requestedScopes: requestedScopes.length > 0 ? requestedScopes : defaultScopes,
        resource,
        status: 'pending',
        grantedScopes: [],
        authCode: null,
        statusSecret,
        csrfToken,
        expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
        createdAt: new Date().toISOString(),
      };
      this.pendingAuths.set(requestId, pending);
      if (this._onPendingAuthCreated) {
        const nowTs = Date.now();
        const lastNotifyAt = this._lastPendingNotifyByClient.get(pending.clientId) ?? 0;
        if (nowTs - lastNotifyAt >= PENDING_NOTIFY_COOLDOWN_MS) {
          capMap(this._lastPendingNotifyByClient, 500);
          this._lastPendingNotifyByClient.set(pending.clientId, nowTs);
          this._onPendingAuthCreated(pending);
        }
      }

      const html = this._renderConsentHtml(pending, oauthBasePath);
      res.writeHead(200, {
        ...DEFAULT_SECURITY_HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'",
      });
      res.end(html);
      return true;
    }

    // 5. GET /oauth/authorize/status — Poll for dashboard approval (bound to consent secret)
    if (method === 'GET' && pathname === '/oauth/authorize/status') {
      const clientIp = extractClientIp(req);
      if (this.rateLimiter) {
        const lock = this.rateLimiter.check(clientIp);
        if (!lock.allowed) {
          this._sendJson(res, 429, { error: 'too_many_requests', retry_after: lock.retryAfterSec });
          return true;
        }
      }
      const requestId = url.searchParams.get('request_id') || '';
      const headerSecret = req.headers['x-consent-secret'];
      const secret = (typeof headerSecret === 'string' && headerSecret.trim()) || url.searchParams.get('secret') || '';
      const pending = this.pendingAuths.get(requestId);
      if (!pending || pending.expiresAt <= Date.now()) {
        this._sendJson(res, 404, { status: 'expired' });
        return true;
      }
      const expectedSecret = pending.statusSecret || '';
      const secretBuf = Buffer.from(secret);
      const expectedBuf = Buffer.from(expectedSecret);
      if (
        !expectedSecret ||
        secretBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(secretBuf, expectedBuf)
      ) {
        this.rateLimiter?.recordFailure(clientIp);
        this._sendJson(res, 403, { status: 'forbidden' });
        return true;
      }
      if (pending.status === 'approved' && pending.authCode) {
        const redirect = new URL(pending.redirectUri);
        redirect.searchParams.set('code', pending.authCode);
        if (pending.state) redirect.searchParams.set('state', pending.state);
        pending.authCode = null;
        this.pendingAuths.delete(requestId);
        this._sendJson(res, 200, { status: 'approved', redirectUrl: redirect.toString() });
        return true;
      }
      this._sendJson(res, 200, { status: pending.status });
      return true;
    }

    // 6. POST /oauth/authorize/complete — Master Token fallback approval
    if (method === 'POST' && pathname === '/oauth/authorize/complete') {
      const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        this._sendJson(res, 403, { error: 'access_denied', error_description: 'Cross-site request blocked' });
        return true;
      }
      const originHeader = String(req.headers.origin || '');
      if (originHeader === 'null') {
        this._sendJson(res, 403, { error: 'access_denied', error_description: 'Null origin blocked' });
        return true;
      }
      if (originHeader) {
        const expectedHost = String(req.headers.host || '').toLowerCase();
        const trustForwardedProto = isLoopbackAddress(req.socket?.remoteAddress || '');
        const forwardedProto = trustForwardedProto
          ? String(req.headers['x-forwarded-proto'] || '')
              .split(',')[0]
              .trim()
              .toLowerCase()
          : '';
        let originMatches = false;
        try {
          const parsedOrigin = new URL(originHeader);
          const originHost = parsedOrigin.host.toLowerCase();
          const protoOk = !forwardedProto || parsedOrigin.protocol === `${forwardedProto}:`;
          if (expectedHost && originHost === expectedHost && protoOk) originMatches = true;
          if (opts.publicBaseUrl && new URL(opts.publicBaseUrl).origin === parsedOrigin.origin) originMatches = true;
        } catch {
          originMatches = false;
        }
        if (!originMatches) {
          this._sendJson(res, 403, { error: 'access_denied', error_description: 'Origin mismatch' });
          return true;
        }
      }
      const clientIp = extractClientIp(req);
      if (this.rateLimiter) {
        const lock = this.rateLimiter.check(clientIp);
        if (!lock.allowed) {
          this._sendJson(res, 429, { error: 'too_many_requests', retry_after: lock.retryAfterSec });
          return true;
        }
      }
      let raw;
      try {
        raw = await readBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this._sendJson(res, msg === 'Request body too large' ? 413 : 400, {
          error: 'invalid_request',
          error_description: msg,
        });
        return true;
      }
      const params = new URLSearchParams(raw);
      const requestId = params.get('request_id') || '';
      const csrfToken = params.get('csrf_token') || '';
      const masterToken = params.get('master_token') || '';
      const pending = this.pendingAuths.get(requestId);
      if (!pending || pending.expiresAt <= Date.now() || pending.status !== 'pending') {
        this._sendJson(res, 400, {
          error: 'invalid_request',
          error_description: 'Authorization request expired or already used',
        });
        return true;
      }
      const expectedCsrf = pending.csrfToken || '';
      const csrfBuf = Buffer.from(csrfToken, 'utf8');
      const expectedCsrfBuf = Buffer.from(expectedCsrf, 'utf8');
      if (
        !expectedCsrf ||
        csrfBuf.length !== expectedCsrfBuf.length ||
        !crypto.timingSafeEqual(csrfBuf, expectedCsrfBuf)
      ) {
        this.rateLimiter?.recordFailure(clientIp);
        this._sendJson(res, 403, { error: 'access_denied', error_description: 'Invalid or missing CSRF token' });
        return true;
      }
      const verified = this.keyring.verify(masterToken);
      if (!verified.valid) {
        this.rateLimiter?.recordFailure(clientIp);
        this._sendJson(res, 403, { error: 'access_denied', error_description: 'Invalid Master Token' });
        return true;
      }
      let effectiveScopes = [...pending.requestedScopes];
      if (verified.key.allowedServices) {
        const allowedSvcs = new Set(verified.key.allowedServices);
        effectiveScopes = effectiveScopes.filter((s) => allowedSvcs.has(s.split(':')[0]));
      }
      if (verified.key.allowedScopes) {
        const allowedSet = new Set(verified.key.allowedScopes);
        effectiveScopes = effectiveScopes.filter((s) => allowedSet.has(s));
      }
      if (effectiveScopes.length === 0) {
        this._sendJson(res, 403, {
          error: 'access_denied',
          error_description: 'Master Key is not authorized for the requested scopes.',
        });
        return true;
      }
      this.rateLimiter?.recordSuccess(clientIp);
      let approved;
      try {
        approved = this.approvePendingAuthorization(requestId, effectiveScopes, {
          allowedServices: verified.key.allowedServices ?? null,
          toolProfile: verified.key.toolProfile ?? 'all',
          allowedTools: verified.key.allowedTools ?? null,
          dynamicTools: Boolean(verified.key.dynamicTools),
        });
      } catch (err) {
        this._sendJson(res, 400, {
          error: 'invalid_request',
          error_description: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
      const redirect = new URL(approved.redirectUri);
      redirect.searchParams.set('code', approved.authCode || '');
      if (approved.state) redirect.searchParams.set('state', approved.state);
      approved.authCode = null;
      this.pendingAuths.delete(requestId);
      res.writeHead(302, {
        ...DEFAULT_SECURITY_HEADERS,
        location: redirect.toString(),
      });
      res.end();
      return true;
    }

    // 7. POST /oauth/token — Token exchange (authorization_code + refresh_token)
    if (method === 'POST' && pathname === '/oauth/token') {
      const clientIp = extractClientIp(req);
      /** @param {number} statusCode @param {string} note */
      const recordTokenFailure = (statusCode, note) => {
        opts.auditLog?.record(
          {
            clientIp,
            httpMethod: method,
            transport: 'gateway',
            path: pathname,
            rpcMethod: null,
            toolName: null,
            argsSummary: null,
            statusCode,
            durationMs: 0,
            outcome: statusCode === 429 ? 'rate_limited' : 'denied',
            note,
          },
          this.keyring?.keys?.map((k) => k.secret).filter(Boolean)
        );
      };
      if (this.rateLimiter) {
        const lock = this.rateLimiter.check(clientIp);
        if (!lock.allowed) {
          recordTokenFailure(429, 'OAuth token endpoint rate limited');
          this._sendJson(res, 429, { error: 'too_many_requests', retry_after: lock.retryAfterSec });
          return true;
        }
      }
      let raw;
      try {
        raw = await readBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this._sendJson(res, msg === 'Request body too large' ? 413 : 400, {
          error: 'invalid_request',
          error_description: msg,
        });
        return true;
      }
      const contentType = String(req.headers['content-type'] || '');
      /** @type {Record<string, string>} */
      let params;
      if (contentType.includes('application/json')) {
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            this._sendJson(res, 400, { error: 'invalid_request' });
            return true;
          }
          params = parsed;
        } catch {
          this._sendJson(res, 400, { error: 'invalid_request' });
          return true;
        }
      } else {
        params = Object.fromEntries(new URLSearchParams(raw).entries());
      }

      const grantType = params.grant_type;
      if (grantType === 'authorization_code') {
        const code = params.code || '';
        const verifier = params.code_verifier || '';
        const clientId = params.client_id || '';
        const redirectUri = params.redirect_uri || '';

        const rec = this.authCodes.get(code);
        this.authCodes.delete(code); // single-use
        if (!rec || rec.expiresAt <= Date.now()) {
          this.rateLimiter?.recordFailure(clientIp);
          recordTokenFailure(400, 'OAuth authorization_code failed: Invalid or expired code');
          this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired code' });
          return true;
        }
        if (rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
          this.rateLimiter?.recordFailure(clientIp);
          recordTokenFailure(400, 'OAuth authorization_code failed: Client or redirect_uri mismatch');
          this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch' });
          return true;
        }
        if (!this.clients.has(rec.clientId) && !this.pendingClients.has(rec.clientId)) {
          this.rateLimiter?.recordFailure(clientIp);
          recordTokenFailure(400, 'OAuth authorization_code failed: OAuth client has been revoked');
          this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'OAuth client has been revoked' });
          return true;
        }
        const computedChallengeBuf = Buffer.from(
          PKCE_VERIFIER_RE.test(verifier) ? computePkceS256(verifier) : '',
          'utf8'
        );
        const expectedChallengeBuf = Buffer.from(rec.codeChallenge || '', 'utf8');
        const pkceMatch =
          PKCE_VERIFIER_RE.test(verifier) &&
          computedChallengeBuf.length === expectedChallengeBuf.length &&
          crypto.timingSafeEqual(computedChallengeBuf, expectedChallengeBuf);
        if (!pkceMatch) {
          this.rateLimiter?.recordFailure(clientIp);
          recordTokenFailure(400, 'OAuth authorization_code failed: PKCE verification failed');
          this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
          return true;
        }

        this.rateLimiter?.recordSuccess(clientIp);
        const revocationEpochAtStart = this._revocationEpoch;
        let issued;
        try {
          issued = await this._issueTokenPair(rec.clientId, rec.scopes, rec.resource, {
            allowedServices: rec.allowedServices,
            toolProfile: rec.toolProfile,
            allowedTools: rec.allowedTools,
            dynamicTools: rec.dynamicTools,
            revocationEpochAtStart,
          });
        } catch (err) {
          if (err && /** @type {any} */ (err).code === 'OAUTH_REVOKED') {
            recordTokenFailure(400, 'OAuth authorization_code failed: Session revoked during exchange');
            this._sendJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'Session was revoked',
            });
            return true;
          }
          recordTokenFailure(
            500,
            `OAuth authorization_code failed: ${err instanceof Error ? err.message : String(err)}`
          );
          this._sendJson(res, 500, { error: 'server_error', error_description: 'Token exchange failed' });
          return true;
        }
        if (this._revocationEpoch !== revocationEpochAtStart) {
          this.accessTokens.delete(issued.access_token);
          this.refreshTokens.delete(issued.refresh_token);
          recordTokenFailure(400, 'OAuth authorization_code failed: Session revoked during exchange');
          this._sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'Session was revoked',
          });
          return true;
        }
        this._sendJson(res, 200, issued);
        return true;
      }

      if (grantType === 'refresh_token') {
        const refreshToken = params.refresh_token || '';
        const now = Date.now();
        const inFlight = this._inFlightRefreshRotations.get(refreshToken);
        if (inFlight) {
          if (!params.client_id || params.client_id !== inFlight.clientId) {
            this.rateLimiter?.recordFailure(clientIp);
            recordTokenFailure(400, 'OAuth refresh_token failed: client_id mismatch');
            this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' });
            return true;
          }
          try {
            const issued = await inFlight.promise;
            this.rateLimiter?.recordSuccess(clientIp);
            this._sendJson(res, 200, issued);
          } catch (err) {
            if (err && /** @type {any} */ (err).code === 'OAUTH_REVOKED') {
              recordTokenFailure(400, 'OAuth refresh_token failed: Session revoked during rotation');
              this._sendJson(res, 400, {
                error: 'invalid_grant',
                error_description: 'Session was revoked',
              });
              return true;
            }
            recordTokenFailure(500, `OAuth refresh_token failed: ${err instanceof Error ? err.message : String(err)}`);
            this._sendJson(res, 500, { error: 'server_error', error_description: 'Token refresh failed' });
          }
          return true;
        }
        const rec = this.refreshTokens.get(refreshToken);
        if (!rec || rec.expiresAt <= now) {
          if (rec) this.refreshTokens.delete(refreshToken);
          const recent = this._recentRefreshRotations.get(refreshToken);
          if (recent && recent.expiresAt > now) {
            if (!params.client_id || params.client_id !== recent.clientId) {
              this.rateLimiter?.recordFailure(clientIp);
              recordTokenFailure(400, 'OAuth refresh_token failed: client_id mismatch');
              this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' });
              return true;
            }
            this.rateLimiter?.recordSuccess(clientIp);
            this._sendJson(res, 200, recent.response);
            return true;
          }
          if (recent) this._recentRefreshRotations.delete(refreshToken);
          this.rateLimiter?.recordFailure(clientIp);
          recordTokenFailure(400, 'OAuth refresh_token failed: Invalid or expired refresh_token');
          this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired refresh_token' });
          return true;
        }
        if (!params.client_id || params.client_id !== rec.clientId) {
          this.rateLimiter?.recordFailure(clientIp);
          recordTokenFailure(400, 'OAuth refresh_token failed: client_id mismatch');
          this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' });
          return true;
        }
        let grantedScopes = [...rec.scopes];
        if (typeof params.scope === 'string' && params.scope.trim()) {
          const requested = params.scope.trim().split(/\s+/);
          if (requested.some((s) => !rec.scopes.includes(s))) {
            recordTokenFailure(400, 'OAuth refresh_token failed: Requested scope exceeds original grant');
            this._sendJson(res, 400, {
              error: 'invalid_scope',
              error_description: 'Requested scope exceeds original grant',
            });
            return true;
          }
          grantedScopes = requested;
        }
        this.refreshTokens.delete(refreshToken);
        this.rateLimiter?.recordSuccess(clientIp);
        const revocationEpochAtStart = this._revocationEpoch;
        const rotationPromise = this._issueTokenPair(rec.clientId, grantedScopes, rec.resource, {
          allowedServices: rec.allowedServices,
          toolProfile: rec.toolProfile,
          allowedTools: rec.allowedTools,
          dynamicTools: rec.dynamicTools,
          revocationEpochAtStart,
        });
        this._inFlightRefreshRotations.set(refreshToken, { clientId: rec.clientId, promise: rotationPromise });
        let issued;
        try {
          issued = await rotationPromise;
        } catch (err) {
          if (err && /** @type {any} */ (err).code === 'OAUTH_REVOKED') {
            recordTokenFailure(400, 'OAuth refresh_token failed: Session revoked during rotation');
            this._sendJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'Session was revoked',
            });
            return true;
          }
          if (this._revocationEpoch === revocationEpochAtStart) {
            this.refreshTokens.set(refreshToken, rec);
          }
          recordTokenFailure(500, `OAuth refresh_token failed: ${err instanceof Error ? err.message : String(err)}`);
          this._sendJson(res, 500, { error: 'server_error', error_description: 'Token refresh failed' });
          return true;
        } finally {
          this._inFlightRefreshRotations.delete(refreshToken);
        }
        if (this._revocationEpoch !== revocationEpochAtStart) {
          this.accessTokens.delete(issued.access_token);
          this.refreshTokens.delete(issued.refresh_token);
          recordTokenFailure(400, 'OAuth refresh_token failed: Session revoked during rotation');
          this._sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'Session was revoked',
          });
          return true;
        }
        capMap(this._recentRefreshRotations, MAX_REFRESH_TOKENS);
        this._recentRefreshRotations.set(refreshToken, {
          clientId: rec.clientId,
          response: issued,
          expiresAt: Date.now() + REFRESH_ROTATION_GRACE_MS,
        });
        this._sendJson(res, 200, issued);
        return true;
      }

      recordTokenFailure(400, `OAuth token failed: unsupported_grant_type (${String(grantType || 'missing')})`);
      this._sendJson(res, 400, { error: 'unsupported_grant_type' });
      return true;
    }

    // 6. RFC 7009 Token Revocation
    if (method === 'POST' && rawPathname === '/oauth/revoke') {
      const clientIp = extractClientIp(req);
      if (this.rateLimiter) {
        const lock = this.rateLimiter.check(clientIp);
        if (!lock.allowed) {
          this._sendJson(res, 429, { error: 'too_many_requests', retry_after: lock.retryAfterSec });
          return true;
        }
      }
      const revokeLock = this._revokeLimiter.check(clientIp);
      if (!revokeLock.allowed) {
        this._sendJson(res, 429, { error: 'too_many_requests', retry_after: revokeLock.retryAfterSec });
        return true;
      }
      this._revokeLimiter.recordFailure(clientIp);
      const rawBody = await readBody(req, 16 * 1024).catch(() => '');
      const params = Object.fromEntries(new URLSearchParams(rawBody));
      const token = String(params.token || '').trim();
      if (token) {
        let changed = false;
        if (this.accessTokens.delete(token)) changed = true;
        if (this.refreshTokens.delete(token)) changed = true;
        for (const [rotToken, rotRec] of this._recentRefreshRotations.entries()) {
          const rotAccess = typeof rotRec.response?.access_token === 'string' ? rotRec.response.access_token : '';
          const rotRefresh = typeof rotRec.response?.refresh_token === 'string' ? rotRec.response.refresh_token : '';
          if (rotToken === token || rotAccess === token || rotRefresh === token) {
            this._recentRefreshRotations.delete(rotToken);
            if (rotAccess) this.accessTokens.delete(rotAccess);
            if (rotRefresh) this.refreshTokens.delete(rotRefresh);
            changed = true;
          }
        }
        if (changed) {
          this._revocationEpoch += 1;
          await this.persist().catch(() => {});
        }
      }
      this._sendJson(res, 200, { revoked: true });
      return true;
    }

    // 7. RFC 7662 Token Introspection (same-machine loopback only, rejects proxied/tunnel requests)
    if (method === 'POST' && rawPathname === '/oauth/introspect') {
      if (!isSameMachineRequest(req)) {
        this._sendJson(res, 403, {
          error: 'access_denied',
          error_description: 'Introspection requires loopback access.',
        });
        return true;
      }
      const rawBody = await readBody(req, 16 * 1024).catch(() => '');
      const params = Object.fromEntries(new URLSearchParams(rawBody));
      const token = String(params.token || '').trim();
      const now = Date.now();
      this._pruneExpired(now);
      const access = token ? this.accessTokens.get(token) : null;
      if (access && access.expiresAt > now) {
        this._sendJson(res, 200, {
          active: true,
          scope: access.scopes.join(' '),
          client_id: access.clientId,
          token_type: 'Bearer',
          exp: Math.floor(access.expiresAt / 1000),
          iss: origin,
        });
        return true;
      }
      this._sendJson(res, 200, { active: false });
      return true;
    }

    return false;
  }

  /**
   * @param {string} clientId
   * @param {string[]} scopes
   * @param {string | null} resource
   * @param {{ allowedServices?: string[] | null, toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean, revocationEpochAtStart?: number }} [restrictions]
   */
  async _issueTokenPair(clientId, scopes, resource, restrictions = {}) {
    if (
      typeof restrictions.revocationEpochAtStart === 'number' &&
      this._revocationEpoch !== restrictions.revocationEpochAtStart
    ) {
      const revokedErr = Object.assign(new Error('OAuth session was revoked'), { code: 'OAUTH_REVOKED' });
      throw revokedErr;
    }
    const now = Date.now();
    this._pruneExpired(now);
    const existingClient = this.clients.get(clientId) ?? this.pendingClients.get(clientId);
    const prevClientLastUsed = existingClient ? existingClient.lastUsedAt : undefined;
    const prevLastUsedPersistAt = this._lastUsedPersistAt;

    capMap(this.accessTokens, MAX_ACCESS_TOKENS);
    capMap(this.refreshTokens, MAX_REFRESH_TOKENS);
    const accessToken = `lmcp_at_${crypto.randomBytes(32).toString('base64url')}`;
    const refreshToken = `lmcp_rt_${crypto.randomBytes(32).toString('base64url')}`;
    const restrictionFields = {
      ...(restrictions.allowedServices !== undefined ? { allowedServices: restrictions.allowedServices } : {}),
      ...(restrictions.toolProfile !== undefined ? { toolProfile: restrictions.toolProfile } : {}),
      ...(restrictions.allowedTools !== undefined ? { allowedTools: restrictions.allowedTools } : {}),
      ...(restrictions.dynamicTools !== undefined ? { dynamicTools: Boolean(restrictions.dynamicTools) } : {}),
    };
    this.accessTokens.set(accessToken, {
      token: accessToken,
      clientId,
      scopes,
      resource,
      ...restrictionFields,
      expiresAt: now + ACCESS_TOKEN_TTL_MS,
      createdAt: new Date(now).toISOString(),
    });
    this.refreshTokens.set(refreshToken, {
      token: refreshToken,
      clientId,
      scopes,
      resource,
      ...restrictionFields,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
      createdAt: new Date(now).toISOString(),
    });
    const pendingClient = this.pendingClients.get(clientId);
    const hadPermanentClient = this.clients.has(clientId);
    if (pendingClient) {
      this.pendingClients.delete(clientId);
      const { expiresAt: _expiresAt, ...promoted } = pendingClient;
      if (!hadPermanentClient && this.clients.size >= MAX_CLIENTS) {
        capMap(this.clients, MAX_CLIENTS - 1);
      }
      this.clients.set(clientId, promoted);
    }
    this._touchClientLastUsed(clientId, true);
    this._lastUsedPersistAt = now;
    try {
      await this.persist();
    } catch (err) {
      const revokedDuringPersist =
        typeof restrictions.revocationEpochAtStart === 'number' &&
        this._revocationEpoch !== restrictions.revocationEpochAtStart;
      // Roll back only this invocation's mutations so concurrent token issuances are never clobbered.
      this.accessTokens.delete(accessToken);
      this.refreshTokens.delete(refreshToken);
      if (!revokedDuringPersist) {
        if (pendingClient) {
          if (!hadPermanentClient) {
            this.clients.delete(clientId);
          }
          if (!this.pendingClients.has(clientId)) {
            this.pendingClients.set(clientId, pendingClient);
          }
        }
        if (existingClient) {
          existingClient.lastUsedAt = prevClientLastUsed;
        }
        if (this._lastUsedPersistAt === now) {
          this._lastUsedPersistAt = prevLastUsedPersistAt;
        }
      }
      throw err;
    }
    if (
      typeof restrictions.revocationEpochAtStart === 'number' &&
      this._revocationEpoch !== restrictions.revocationEpochAtStart
    ) {
      this.accessTokens.delete(accessToken);
      this.refreshTokens.delete(refreshToken);
      await this.persist().catch(() => {});
      const revokedErr = Object.assign(new Error('OAuth session was revoked'), { code: 'OAUTH_REVOKED' });
      throw revokedErr;
    }
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope: scopes.join(' '),
    };
  }

  /**
   * @param {PendingAuthorization} pending
   * @returns {string}
   */
  /**
   * @param {PendingAuthorization} pending
   * @param {string} [oauthBasePath='/oauth']
   * @returns {string}
   */
  _renderConsentHtml(pending, oauthBasePath = '/oauth') {
    const scopesHtml = pending.requestedScopes.map((s) => `<span class="scope">${escapeHtml(s)}</span>`).join(' ');
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Authorize Local MCP</title>
<style>
  body { margin: 0; padding: 16px; box-sizing: border-box; font-family: system-ui, sans-serif; background: #0b0e14; color: #e6ecf5; display: grid; place-items: center; min-height: 100vh; font-size: 15px; }
  strong, b, th, h1, h2, h3, h4, h5, h6 { font-weight: 500; }
  .box { box-sizing: border-box; background: #131924; border: 1px solid #253045; border-radius: 14px; padding: 28px; max-width: 460px; width: 100%; }
  @media (max-width: 480px) { .box { padding: 20px; } .code { font-size: 26px; letter-spacing: 4px; } }
  h1 { margin: 0 0 8px; font-size: 20px; }
  .code { font-family: ui-monospace, monospace; font-size: 32px; letter-spacing: 6px; font-weight: 500; text-align: center; background: #0b0e14; border: 1px solid #38bdf8; border-radius: 10px; padding: 14px; margin: 18px 0; color: #7dd3fc; }
  .scope { display: inline-block; background: #192130; border: 1px solid #253045; border-radius: 999px; padding: 3px 10px; margin: 3px; font-size: 14px; }
  details { margin-top: 18px; border-top: 1px solid #253045; padding-top: 12px; }
  input { width: 100%; box-sizing: border-box; padding: 10px; margin: 10px 0; background: #0b0e14; color: #e6ecf5; border: 1px solid #253045; border-radius: 8px; font-size: 14px; }
  button { width: 100%; padding: 10px; background: #0369a1; color: #fff; border: none; border-radius: 8px; font-size: 15px; font-weight: 500; cursor: pointer; }
  button:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid #38bdf8; outline-offset: 2px; }
  .dashboard-footer { margin-top: 18px; text-align: center; font-size: 13px; color: #93a3ba; }
  .footer-version-link { display: inline-flex; align-items: center; gap: 6px; color: inherit; text-decoration: none; }
  .footer-version-link:hover { color: #e6ecf5; text-decoration: underline; }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="box">
    <h1>Authorize ${escapeHtml(pending.clientName)}</h1>
    <p>Confirm this 6-character code in your Local MCP Dashboard to approve access:</p>
    <div class="code">${escapeHtml(pending.userCode)}</div>
    <p style="font-size:13px;color:#93a3ba;word-break:break-all;margin:0 0 12px;"><strong>Redirect URI:</strong> ${escapeHtml(pending.redirectUri)}</p>
    <div><strong>Requested scopes:</strong><br/>${scopesHtml}</div>
    <p id="status" role="status" aria-live="polite" style="color:#93a3ba;margin-top:14px;">Waiting for approval in Local MCP Dashboard...</p>
    <details>
      <summary style="cursor:pointer;color:#93a3ba;">Or authorize with Master Token</summary>
      <form method="POST" action="${escapeHtml(oauthBasePath)}/authorize/complete">
        <input type="hidden" name="request_id" value="${escapeHtml(pending.requestId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(pending.csrfToken || '')}" />
        <input type="password" name="master_token" autocomplete="off" aria-label="Master Token" placeholder="Paste Master Token" required />
        <button type="submit">Approve with Master Token</button>
      </form>
    </details>
    ${renderDashboardFooterHtml()}
  </div>
  <script>
    const reqId = ${JSON.stringify(pending.requestId).replace(/</g, '\\u003c')};
    const statusSecret = ${JSON.stringify(pending.statusSecret || '').replace(/</g, '\\u003c')};
    let pollCount = 0;
    let errorCount = 0;
    let polling = false;
    const MAX_POLLS = 120;
    const pollTimer = setInterval(async () => {
      if (polling) return;
      pollCount += 1;
      if (pollCount > MAX_POLLS) {
        clearInterval(pollTimer);
        document.getElementById('status').textContent = 'Authorization status polling timed out. Refresh to retry.';
        return;
      }
      polling = true;
      try {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined;
        const res = await fetch(
          ${JSON.stringify(`${oauthBasePath}/authorize/status`).replace(/</g, '\\u003c')} + '?request_id=' + encodeURIComponent(reqId),
          { headers: { 'X-Consent-Secret': statusSecret }, ...(signal ? { signal } : {}) }
        );
        if (!res.ok) throw new Error('HTTP ' + res.status);
        errorCount = 0;
        const data = await res.json();
        if (data.status === 'approved' && data.redirectUrl) {
          clearInterval(pollTimer);
          window.location.href = data.redirectUrl;
        } else if (data.status === 'denied') {
          clearInterval(pollTimer);
          document.getElementById('status').textContent = 'Authorization was denied.';
        } else if (data.status === 'expired') {
          clearInterval(pollTimer);
          document.getElementById('status').textContent = 'Authorization request expired.';
        }
      } catch {
        errorCount += 1;
        if (errorCount >= 5) {
          clearInterval(pollTimer);
          document.getElementById('status').textContent = 'Lost connection while checking authorization status.';
        }
      } finally {
        polling = false;
      }
    }, 1500);
    window.addEventListener('pagehide', () => clearInterval(pollTimer));
  </script>
</body>
</html>`;
  }

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {Record<string, unknown>} data
   * @param {boolean} [headOnly]
   */
  _sendJson(res, status, data, headOnly = false) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      ...DEFAULT_SECURITY_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(body)),
    });
    res.end(headOnly ? undefined : body);
  }
}
