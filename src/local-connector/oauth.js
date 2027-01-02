// @ts-check
import crypto from 'node:crypto';
import { pinnedFetch } from '../shared/ssrf-guard.js';
import { getConnectorPreset } from './presets.js';

const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING_STATES = 20;
const REFRESH_SKEW_MS = 60_000;

/**
 * Encodes a buffer to base64url without padding.
 *
 * @param {Buffer} buf
 * @returns {string}
 */
function base64UrlEncode(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Constant-time string comparison.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Manages OAuth 2.0 Authorization Code (+ PKCE S256) and Client Credentials flows
 * for Local Connector connections, with single-flight token refresh locking.
 */

/**
 * Signs an RFC 7523 RS256 JWT bearer assertion for Google Service Accounts using Node's `node:crypto`.
 *
 * @param {{
 *   clientEmail: string,
 *   privateKey: string,
 *   privateKeyId?: string,
 *   tokenUrl: string,
 *   scopes: string[],
 *   subject?: string,
 *   nowSec?: number,
 * }} opts
 * @returns {string}
 */
export function signJwtBearerAssertion(opts) {
  const now = opts.nowSec !== undefined ? Math.floor(opts.nowSec) : Math.floor(Date.now() / 1000);
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(opts.privateKeyId ? { kid: opts.privateKeyId } : {}),
  };
  const payload = {
    iss: opts.clientEmail,
    scope: opts.scopes.join(' '),
    aud: opts.tokenUrl,
    iat: now,
    exp: now + 3600,
    ...(opts.subject ? { sub: opts.subject } : {}),
  };
  const headerB64 = base64UrlEncode(Buffer.from(JSON.stringify(header), 'utf8'));
  const payloadB64 = base64UrlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(opts.privateKey);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export class ConnectorOAuthManager {
  /**
   * @param {{
   *   connectionStore: import('./connection-store.js').ConnectionStore,
   *   credentialStore?: import('./credential-store.js').CredentialProfileStore | null,
   *   getBlockedLocalPorts?: () => Set<number>,
   *   fetchFn?: typeof pinnedFetch,
   *   now?: () => number,
   *   onTokenRefreshed?: (connId: string) => void,
   * }} options
   */
  constructor(options) {
    this._store = options.connectionStore;
    this._credentialStore = options.credentialStore ?? null;
    this._getBlockedLocalPorts = options.getBlockedLocalPorts;
    this._fetchFn = options.fetchFn ?? pinnedFetch;
    this._now = options.now ?? (() => Date.now());
    this._onTokenRefreshed = options.onTokenRefreshed ?? (() => {});
    /** @type {Map<string, { connectionId: string, profileId?: string, verifier?: string, redirectUri: string, expiresAt: number }>} */
    this._pending = new Map();
    /** @type {Map<string, Promise<string>>} */
    this._refreshInFlight = new Map();
  }

  /**
   * Resolves the effective OAuth auth/secrets target and single-flight lock key for a connection.
   * When `conn.credentialId` is set, locks and persists against `cred:${profileId}`.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {{
   *   lockKey: string,
   *   profileId: string | null,
   *   effectiveConn: import('../shared/settings-store.js').ConnectorConnection,
   * }}
   */
  _resolveOAuthTarget(conn) {
    const latest = this._store.get(conn.id) ?? conn;
    if (latest.credentialId && this._credentialStore) {
      const profile = this._credentialStore.get(latest.credentialId);
      if (!profile) {
        throw new Error(`Credential profile "${latest.credentialId}" referenced by "${latest.id}" not found.`);
      }
      return {
        lockKey: `cred:${profile.id}`,
        profileId: profile.id,
        effectiveConn: {
          ...latest,
          auth: profile.auth,
          secrets: {
            ...(latest.secrets ?? {}),
            ...(profile.secrets ?? {}),
          },
        },
      };
    }
    return {
      lockKey: latest.id,
      profileId: null,
      effectiveConn: latest,
    };
  }

  /**
   * Purges expired pending OAuth state entries.
   */
  _prunePending() {
    const now = this._now();
    for (const [k, entry] of this._pending.entries()) {
      if (entry.expiresAt <= now) {
        this._pending.delete(k);
      }
    }
  }

  /**
   * Starts an OAuth 2.0 Authorization Code (+ optional PKCE S256) flow for `conn`.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @param {string} redirectUri
   * @returns {{ url: string, state: string }}
   */
  startAuthorization(conn, redirectUri) {
    const target = this._resolveOAuthTarget(conn);
    const effective = target.effectiveConn;
    if (effective.auth.type !== 'oauth2' || !effective.auth.oauth2) {
      throw new Error(`Connection "${conn.id}" is not configured for OAuth 2.0.`);
    }
    const oa = effective.auth.oauth2;
    if (oa.grant !== 'authorization_code') {
      throw new Error(`Connection "${conn.id}" uses "${oa.grant}" grant; browser authorization is not required.`);
    }
    if (!oa.authorizeUrl || !oa.clientId) {
      throw new Error(`Connection "${conn.id}" is missing oauth2.authorizeUrl or oauth2.clientId.`);
    }

    this._prunePending();
    // Max 1 pending state per connection
    for (const [existingState, entry] of this._pending.entries()) {
      if (entry.connectionId === conn.id) {
        this._pending.delete(existingState);
      }
    }
    // Enforce global pending cap
    while (this._pending.size >= MAX_PENDING_STATES) {
      const oldest = this._pending.keys().next().value;
      if (oldest === undefined) break;
      this._pending.delete(oldest);
    }

    const state = base64UrlEncode(crypto.randomBytes(32));
    /** @type {string | undefined} */
    let verifier;
    /** @type {string | undefined} */
    let challenge;
    if (oa.usePkce) {
      verifier = base64UrlEncode(crypto.randomBytes(32));
      challenge = base64UrlEncode(crypto.createHash('sha256').update(verifier).digest());
    }

    this._pending.set(state, {
      connectionId: conn.id,
      ...(target.profileId ? { profileId: target.profileId } : {}),
      ...(verifier ? { verifier } : {}),
      redirectUri,
      expiresAt: this._now() + PENDING_TTL_MS,
    });

    const authUrl = new URL(oa.authorizeUrl);
    const isLoopbackAuth =
      authUrl.hostname === '127.0.0.1' || authUrl.hostname === 'localhost' || authUrl.hostname === '[::1]';
    if (authUrl.protocol !== 'https:' && !(authUrl.protocol === 'http:' && isLoopbackAuth)) {
      this._pending.delete(state);
      throw new Error(`Connector OAuth authorizeUrl must use https:// (got ${authUrl.protocol}).`);
    }
    const reservedParams = new Set([
      'response_type',
      'client_id',
      'redirect_uri',
      'state',
      'scope',
      'code_challenge',
      'code_challenge_method',
    ]);
    if (oa.extraAuthParams) {
      for (const [k, v] of Object.entries(oa.extraAuthParams)) {
        if (reservedParams.has(k.toLowerCase()) || typeof v !== 'string') continue;
        authUrl.searchParams.set(k, v);
      }
    }
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', oa.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('state', state);
    if (oa.scopes.length > 0) {
      authUrl.searchParams.set('scope', oa.scopes.join(' '));
    }
    if (challenge) {
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
    }

    return { url: authUrl.toString(), state };
  }

  /**
   * Handles the OAuth 2.0 loopback callback, validates `state` in constant time,
   * exchanges the authorization code for tokens, and persists them atomically.
   *
   * @param {{ code?: string, state?: string, error?: string, errorDescription?: string }} params
   * @returns {Promise<{ ok: true, connectionId: string } | { ok: false, error: string, connectionId?: string }>}
   */
  async handleCallback(params) {
    this._prunePending();
    const rawState = String(params.state || '').trim();
    if (!rawState) {
      return { ok: false, error: 'Missing OAuth state parameter.' };
    }

    /** @type {string | null} */
    let matchedKey = null;
    for (const key of this._pending.keys()) {
      if (timingSafeEqualStr(key, rawState) && matchedKey === null) {
        matchedKey = key;
      }
    }
    if (!matchedKey) {
      return { ok: false, error: 'Invalid or expired OAuth state parameter.' };
    }
    const pending = this._pending.get(matchedKey);
    // Single-use removal immediately
    this._pending.delete(matchedKey);
    if (!pending) {
      return { ok: false, error: 'Invalid or expired OAuth state parameter.' };
    }

    if (params.error) {
      const desc = params.errorDescription ? `: ${params.errorDescription}` : '';
      return {
        ok: false,
        error: `Provider denied authorization (${params.error}${desc}).`,
        connectionId: pending.connectionId,
      };
    }
    const code = String(params.code || '').trim();
    if (!code) {
      return { ok: false, error: 'Missing authorization code.', connectionId: pending.connectionId };
    }

    const conn = this._store.get(pending.connectionId);
    if (!conn) {
      return { ok: false, error: `Connection "${pending.connectionId}" no longer exists.` };
    }
    let target;
    try {
      target = this._resolveOAuthTarget(conn);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), connectionId: conn.id };
    }
    const effective = target.effectiveConn;
    if (effective.auth.type !== 'oauth2' || !effective.auth.oauth2) {
      return { ok: false, error: `Connection "${pending.connectionId}" is not configured for OAuth 2.0.` };
    }

    try {
      const tokenPayload = await this._exchangeToken(effective, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        ...(pending.verifier ? { code_verifier: pending.verifier } : {}),
      });
      const profileId = pending.profileId ?? target.profileId;
      if (profileId && this._credentialStore) {
        await this._credentialStore.setSecrets(profileId, tokenPayload);
        this._onTokenRefreshed(`cred:${profileId}`);
      } else {
        await this._store.setSecrets(conn.id, tokenPayload);
        this._onTokenRefreshed(conn.id);
      }
      return { ok: true, connectionId: conn.id };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        connectionId: conn.id,
      };
    }
  }

  /**
   * Returns a valid access token for `conn`, automatically refreshing or fetching
   * via Client Credentials when expired or within 60 s of expiry.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {Promise<string>}
   */
  async getAccessToken(conn) {
    const target = this._resolveOAuthTarget(conn);
    const effective = target.effectiveConn;
    if (effective.auth.type !== 'oauth2' || !effective.auth.oauth2) {
      throw new Error(`Connection "${conn.id}" is not configured for OAuth 2.0.`);
    }
    const accessToken = effective.secrets?.accessToken;
    const expiresAt = effective.secrets?.expiresAt;
    const now = this._now();
    if (accessToken && (!expiresAt || expiresAt - REFRESH_SKEW_MS > now)) {
      return accessToken;
    }
    return this.forceRefresh(conn);
  }

  /**
   * Forces an OAuth token refresh (or Client Credentials fetch) using single-flight locking
   * so concurrent requests for the same connection or shared credential profile share a single refresh call.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {Promise<string>}
   */
  async forceRefresh(conn) {
    const initialTarget = this._resolveOAuthTarget(conn);
    const lockKey = initialTarget.lockKey;
    const existingFlight = this._refreshInFlight.get(lockKey);
    if (existingFlight) return existingFlight;

    const flight = (async () => {
      const target = this._resolveOAuthTarget(conn);
      const latest = target.effectiveConn;
      const oa = latest.auth.oauth2;
      if (!oa) {
        throw new Error(`Connection "${conn.id}" is missing oauth2 configuration.`);
      }
      /** @type {Record<string, string>} */
      let formParams;
      if (oa.grant === 'jwt_bearer') {
        if (!oa.serviceAccountEmail) {
          throw new Error(`Connection "${conn.id}" is missing oauth2.serviceAccountEmail for jwt_bearer grant.`);
        }
        const privateKey = latest.secrets?.privateKey;
        if (!privateKey) {
          throw new Error(`Connection "${conn.id}" is missing privateKey secret for jwt_bearer grant.`);
        }
        if (!Array.isArray(oa.scopes) || oa.scopes.length === 0) {
          throw new Error(`Connection "${conn.id}" requires at least one OAuth scope for jwt_bearer grant.`);
        }
        const assertion = signJwtBearerAssertion({
          clientEmail: oa.serviceAccountEmail,
          privateKey,
          privateKeyId: oa.privateKeyId,
          tokenUrl: oa.tokenUrl,
          scopes: oa.scopes,
          subject: oa.subject,
          nowSec: Math.floor(this._now() / 1000),
        });
        formParams = {
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        };
      } else if (oa.grant === 'client_credentials') {
        formParams = {
          grant_type: 'client_credentials',
          ...(oa.scopes.length > 0 ? { scope: oa.scopes.join(' ') } : {}),
        };
      } else {
        const refreshToken = latest.secrets?.refreshToken;
        if (!refreshToken) {
          throw new Error(
            `OAuth access token for "${conn.id}" is missing or expired and no refresh token is stored. Reconnect in the dashboard.`
          );
        }
        formParams = {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        };
      }
      const tokenPatch = await this._exchangeToken(latest, formParams);
      if (target.profileId && this._credentialStore) {
        await this._credentialStore.setSecrets(target.profileId, tokenPatch);
        this._onTokenRefreshed(`cred:${target.profileId}`);
      } else {
        await this._store.setSecrets(latest.id, tokenPatch);
        this._onTokenRefreshed(latest.id);
      }
      if (!tokenPatch.accessToken) {
        throw new Error(`OAuth token exchange for "${latest.id}" did not return an access_token.`);
      }
      return tokenPatch.accessToken;
    })().finally(() => {
      this._refreshInFlight.delete(lockKey);
    });

    this._refreshInFlight.set(lockKey, flight);
    return flight;
  }

  /**
   * Disconnects OAuth for `conn`: performs best-effort provider revocation when the preset
   * defines `revokeUrl`, then clears local `accessToken`, `refreshToken`, and `expiresAt`.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {Promise<{ ok: true, revokedRemotely: boolean, note?: string }>}
   */
  async disconnect(conn) {
    const target = this._resolveOAuthTarget(conn);
    const effective = target.effectiveConn;
    const preset = getConnectorPreset(effective.presetId);
    const revokeUrl = preset?.oauth2?.revokeUrl;
    const tokenToRevoke = effective.secrets?.refreshToken || effective.secrets?.accessToken;
    let revokedRemotely = false;
    if (revokeUrl && tokenToRevoke && effective.auth?.oauth2?.grant !== 'jwt_bearer') {
      try {
        const parsedRevoke = new URL(revokeUrl);
        const isLoopbackRevoke =
          parsedRevoke.hostname === '127.0.0.1' ||
          parsedRevoke.hostname === 'localhost' ||
          parsedRevoke.hostname === '[::1]';
        if (parsedRevoke.protocol !== 'https:' && !(parsedRevoke.protocol === 'http:' && isLoopbackRevoke)) {
          throw new Error(`Connector OAuth revokeUrl must use https:// (got ${parsedRevoke.protocol}).`);
        }
        const body = new URLSearchParams({ token: tokenToRevoke }).toString();
        const res = await this._fetchFn(revokeUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body,
          timeoutMs: 10_000,
          maxBytes: 64 * 1024,
          maxRedirects: 0,
          allowPrivate: effective.allowPrivate === true,
          blockedLocalPorts: this._getBlockedLocalPorts,
          blockMetadataIps: true,
        });
        revokedRemotely = res.status >= 200 && res.status < 300;
      } catch {
        revokedRemotely = false;
      }
    }
    const cleared = {
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
    };
    if (target.profileId && this._credentialStore) {
      await this._credentialStore.setSecrets(target.profileId, cleared);
    } else {
      await this._store.setSecrets(effective.id, cleared);
    }
    return {
      ok: true,
      revokedRemotely,
      ...(!revokedRemotely
        ? {
            note: 'Local tokens cleared. Remote revocation was unavailable or skipped; revoke access in the provider console if needed.',
          }
        : {}),
    };
  }

  /**
   * Executes a token endpoint POST and parses provider-specific quirks (Slack, Notion, GitHub).
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @param {Record<string, string>} formParams
   * @returns {Promise<{ accessToken: string, refreshToken?: string, expiresAt?: number }>}
   */
  async _exchangeToken(conn, formParams) {
    const oa = conn.auth.oauth2;
    if (!oa || !oa.tokenUrl) {
      throw new Error(`Connection "${conn.id}" is missing oauth2.tokenUrl.`);
    }
    const parsedTokenUrl = new URL(oa.tokenUrl);
    const isLoopbackToken =
      parsedTokenUrl.hostname === '127.0.0.1' ||
      parsedTokenUrl.hostname === 'localhost' ||
      parsedTokenUrl.hostname === '[::1]';
    if (parsedTokenUrl.protocol !== 'https:' && !(parsedTokenUrl.protocol === 'http:' && isLoopbackToken)) {
      throw new Error(`Connector OAuth tokenUrl must use https:// (got ${parsedTokenUrl.protocol}).`);
    }
    const params = new URLSearchParams(formParams);
    /** @type {Record<string, string>} */
    const headers = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    const clientSecret = conn.secrets?.clientSecret || '';
    if (oa.grant !== 'jwt_bearer') {
      if (oa.tokenAuthMethod === 'client_secret_basic') {
        const encoded = Buffer.from(`${oa.clientId}:${clientSecret}`, 'utf8').toString('base64');
        headers.authorization = `Basic ${encoded}`;
      } else {
        if (oa.clientId) params.set('client_id', oa.clientId);
        if (clientSecret) params.set('client_secret', clientSecret);
      }
    }

    const res = await this._fetchFn(oa.tokenUrl, {
      method: 'POST',
      headers,
      body: params.toString(),
      timeoutMs: 15_000,
      maxBytes: 256 * 1024,
      maxRedirects: 0,
      allowPrivate: conn.allowPrivate === true,
      blockedLocalPorts: this._getBlockedLocalPorts,
      blockMetadataIps: true,
    });

    const rawText = res.body.toString('utf8');
    /** @type {Record<string, unknown>} */
    let data;
    try {
      data = /** @type {Record<string, unknown>} */ (JSON.parse(rawText));
    } catch {
      // Some providers (e.g. legacy GitHub) may return form-urlencoded
      const parsed = new URLSearchParams(rawText);
      data = Object.fromEntries(parsed.entries());
    }

    if (res.status < 200 || res.status >= 300) {
      let errCode = String(data.error_description || data.error || `HTTP ${res.status}`);
      for (const secretVal of [
        clientSecret,
        conn.secrets?.privateKey,
        formParams.assertion,
        formParams.refresh_token,
        formParams.code,
        formParams.code_verifier,
      ]) {
        if (typeof secretVal === 'string' && secretVal.length >= 4 && errCode.includes(secretVal)) {
          errCode = errCode.split(secretVal).join('[REDACTED]');
        }
      }
      errCode = errCode.replace(
        /\b(?:Bearer|access_token|refresh_token)\s*[:=]?\s*[A-Za-z0-9._~+/-]{12,}\b/gi,
        '[REDACTED]'
      );
      throw new Error(`OAuth token request failed (${res.status}): ${errCode}`);
    }

    // Slack returns HTTP 200 with { ok: false, error: '...' }
    if (data.ok === false) {
      throw new Error(`OAuth provider error: ${String(data.error || 'unknown_error')}`);
    }

    const authedUser =
      data.authed_user && typeof data.authed_user === 'object'
        ? /** @type {Record<string, unknown>} */ (data.authed_user)
        : null;
    const accessToken = String(data.access_token || authedUser?.access_token || '').trim();
    if (!accessToken) {
      const errCode = String(data.error_description || data.error || 'Missing access_token in response');
      throw new Error(`OAuth token exchange failed: ${errCode}`);
    }

    const refreshToken =
      typeof data.refresh_token === 'string' && data.refresh_token.trim()
        ? data.refresh_token.trim()
        : typeof authedUser?.refresh_token === 'string' && authedUser.refresh_token.trim()
          ? authedUser.refresh_token.trim()
          : undefined;

    const rawExpiresIn = Number(data.expires_in ?? authedUser?.expires_in);
    const expiresAt =
      Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? this._now() + Math.round(rawExpiresIn * 1000) : undefined;

    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      expiresAt: expiresAt ?? 0,
    };
  }
}
