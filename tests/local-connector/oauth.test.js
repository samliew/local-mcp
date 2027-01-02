// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { ConnectionStore } from '../../src/local-connector/connection-store.js';
import crypto from 'node:crypto';
import { ConnectorOAuthManager, signJwtBearerAssertion } from '../../src/local-connector/oauth.js';
import { DEFAULT_CONNECTOR_SETTINGS } from '../../src/shared/settings-store.js';

/**
 * Creates an in-memory SettingsStore stub for ConnectionStore tests.
 */
function createSettingsStub() {
  let state = structuredClone(DEFAULT_CONNECTOR_SETTINGS);
  return {
    get: () => ({ services: { connector: state } }),
    update: async (/** @type {any} */ patch) => {
      if (patch?.services?.connector) {
        state = { ...state, ...patch.services.connector };
      }
    },
    setConnectorSecrets: async (/** @type {string} */ id, /** @type {any} */ secrets) => {
      state.connections = state.connections.map((c) =>
        c.id === id ? { ...c, secrets: { ...(c.secrets ?? {}), ...secrets } } : c
      );
    },
  };
}

describe('Local Connector OAuth 2.0 manager', () => {
  /** @type {http.Server} */
  let server;
  /** @type {number} */
  let port = 0;
  let refreshCount = 0;
  let lastTokenAuthHeader = '';

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks = /** @type {Buffer[]} */ ([]);
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(body);
        lastTokenAuthHeader = String(req.headers.authorization || '');

        if (req.url === '/token/slack-err') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_code' }));
          return;
        }
        if (params.get('grant_type') === 'authorization_code') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'access-tok-initial-123456',
              refresh_token: 'refresh-tok-initial-123456',
              expires_in: 3600,
            })
          );
          return;
        }
        if (params.get('grant_type') === 'refresh_token') {
          refreshCount += 1;
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: `access-tok-refreshed-${refreshCount}`,
                refresh_token: `refresh-tok-rotated-${refreshCount}`,
                expires_in: 3600,
              })
            );
          }, 25);
          return;
        }
        if (params.get('grant_type') === 'client_credentials') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'cc-token-12345678', expires_in: 1800 }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('completes PKCE S256 auth code flow, rejects replayed state, and supports single-flight refresh + disconnect', async () => {
    const store = new ConnectionStore({ settingsStore: /** @type {any} */ (createSettingsStub()) });
    const conn = await store.upsert({
      id: 'oauth-demo',
      name: 'OAuth Demo',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      allowPrivate: true,
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'authorization_code',
          clientId: 'client-123',
          authorizeUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/token`,
          scopes: ['read', 'write'],
          usePkce: true,
          tokenAuthMethod: 'client_secret_basic',
        },
      },
    });
    await store.setSecrets(conn.id, { clientSecret: 'super-client-secret-999' });

    const oauth = new ConnectorOAuthManager({
      connectionStore: store,
      getBlockedLocalPorts: () => new Set([8932, 8933]),
    });

    const { url, state } = oauth.startAuthorization(
      /** @type {any} */ (store.get(conn.id)),
      'http://127.0.0.1:8933/connector/oauth/callback'
    );
    const parsedUrl = new URL(url);
    assert.equal(parsedUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(parsedUrl.searchParams.get('code_challenge'));
    assert.equal(parsedUrl.searchParams.get('state'), state);

    const cb = await oauth.handleCallback({ code: 'abc123', state });
    assert.equal(cb.ok, true);
    assert.ok(lastTokenAuthHeader.startsWith('Basic '));

    // Replayed state must fail
    const replay = await oauth.handleCallback({ code: 'abc123', state });
    assert.equal(replay.ok, false);

    // Concurrent single-flight refresh should only hit token endpoint once
    refreshCount = 0;
    const latestConn = /** @type {any} */ (store.get(conn.id));
    const [t1, t2] = await Promise.all([oauth.forceRefresh(latestConn), oauth.forceRefresh(latestConn)]);
    assert.equal(t1, t2);
    assert.equal(refreshCount, 1);
    assert.equal(store.get(conn.id)?.secrets?.refreshToken, 'refresh-tok-rotated-1');

    // Disconnect clears tokens while keeping clientSecret
    await oauth.disconnect(/** @type {any} */ (store.get(conn.id)));
    assert.ok(!store.get(conn.id)?.secrets?.accessToken);
    assert.equal(store.get(conn.id)?.secrets?.clientSecret, 'super-client-secret-999');
  });

  it('handles Slack-style 200 { ok: false } errors and Client Credentials grant', async () => {
    const store = new ConnectionStore({ settingsStore: /** @type {any} */ (createSettingsStub()) });
    await store.upsert({
      id: 'slack-err',
      name: 'Slack Err',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      allowPrivate: true,
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'authorization_code',
          clientId: 'c1',
          authorizeUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/token/slack-err`,
          scopes: [],
          usePkce: true,
          tokenAuthMethod: 'client_secret_post',
        },
      },
    });
    const oauth = new ConnectorOAuthManager({
      connectionStore: store,
      getBlockedLocalPorts: () => new Set([8932, 8933]),
    });
    const { state } = oauth.startAuthorization(
      /** @type {any} */ (store.get('slack-err')),
      'http://127.0.0.1:8933/connector/oauth/callback'
    );
    const cb = await oauth.handleCallback({ code: 'bad', state });
    assert.equal(cb.ok, false);
    assert.match(cb.error, /invalid_code/i);

    // Client credentials grant
    await store.upsert({
      id: 'cc-demo',
      name: 'CC Demo',
      kind: 'rest',
      baseUrl: `http://127.0.0.1:${port}`,
      allowPrivate: true,
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'client_credentials',
          clientId: 'cc-id',
          tokenUrl: `http://127.0.0.1:${port}/token`,
          scopes: ['api'],
          usePkce: false,
          tokenAuthMethod: 'client_secret_post',
        },
      },
    });
    await store.setSecrets('cc-demo', { clientSecret: 'cc-secret-123456' });
    const token = await oauth.getAccessToken(/** @type {any} */ (store.get('cc-demo')));
    assert.equal(token, 'cc-token-12345678');
  });

  it('covers OAuth validation errors, callback edge cases, client_secret_basic, and form-urlencoded token responses', async () => {
    const settingsStore = createSettingsStub();
    const store = new ConnectionStore({ settingsStore: /** @type {any} */ (settingsStore) });
    const mockFetch = async (/** @type {string} */ url) => {
      if (url.includes('/form-token')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: Buffer.from('access_token=form-tok-1&refresh_token=form-ref-1&expires_in=3600'),
        };
      }
      if (url.includes('/http-err')) {
        return {
          status: 400,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ error: 'invalid_grant', error_description: 'Bad grant' })),
        };
      }
      if (url.includes('/missing-tok')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ ok: true })),
        };
      }
      return { status: 200, headers: {}, body: Buffer.from('{}') };
    };
    const oauth = new ConnectorOAuthManager({
      connectionStore: store,
      fetchFn: /** @type {any} */ (mockFetch),
      getBlockedLocalPorts: () => new Set(),
    });

    // Non-oauth connection throws
    await store.upsert({ id: 'plain', name: 'Plain', kind: 'rest', baseUrl: 'https://example.com' });
    assert.throws(() => oauth.startAuthorization(/** @type {any} */ (store.get('plain')), 'http://127.0.0.1/cb'));
    await assert.rejects(() => oauth.getAccessToken(/** @type {any} */ (store.get('plain'))));

    // Client credentials throws on startAuthorization
    await store.upsert({
      id: 'cc-only',
      name: 'CC Only',
      kind: 'rest',
      baseUrl: 'https://example.com',
      auth: {
        type: 'oauth2',
        oauth2: { grant: 'client_credentials', clientId: 'c', tokenUrl: 'https://example.com/token' },
      },
    });
    assert.throws(() => oauth.startAuthorization(/** @type {any} */ (store.get('cc-only')), 'http://127.0.0.1/cb'));

    // Missing authorizeUrl/clientId
    await store.upsert({
      id: 'oa-miss',
      name: 'OA Miss',
      kind: 'rest',
      baseUrl: 'https://example.com',
      auth: { type: 'oauth2', oauth2: { grant: 'authorization_code', tokenUrl: 'https://example.com/token' } },
    });
    assert.throws(() => oauth.startAuthorization(/** @type {any} */ (store.get('oa-miss')), 'http://127.0.0.1/cb'));

    // Missing state, provider error, missing code
    assert.equal((await oauth.handleCallback({})).ok, false);

    await store.upsert({
      id: 'oa-basic',
      name: 'OA Basic',
      kind: 'rest',
      baseUrl: 'https://example.com',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'authorization_code',
          clientId: 'cid',
          authorizeUrl: 'https://auth.example.com/auth',
          tokenUrl: 'https://auth.example.com/form-token',
          scopes: ['read'],
          usePkce: false,
          tokenAuthMethod: 'client_secret_basic',
          extraAuthParams: { prompt: 'consent' },
        },
      },
    });
    await store.setSecrets('oa-basic', { clientSecret: 'sec' });

    const s1 = oauth.startAuthorization(/** @type {any} */ (store.get('oa-basic')), 'http://127.0.0.1/cb');
    assert.ok(s1.url.includes('prompt=consent'));
    const errCb = await oauth.handleCallback({ state: s1.state, error: 'access_denied', errorDescription: 'No' });
    assert.equal(errCb.ok, false);

    const s2 = oauth.startAuthorization(/** @type {any} */ (store.get('oa-basic')), 'http://127.0.0.1/cb');
    const noCodeCb = await oauth.handleCallback({ state: s2.state });
    assert.equal(noCodeCb.ok, false);

    // Form-urlencoded response + client_secret_basic
    const s3 = oauth.startAuthorization(/** @type {any} */ (store.get('oa-basic')), 'http://127.0.0.1/cb');
    const okCb = await oauth.handleCallback({ state: s3.state, code: 'abc' });
    assert.equal(okCb.ok, true);
    assert.equal(store.get('oa-basic')?.secrets?.accessToken, 'form-tok-1');

    // Missing refresh token on expired token
    await store.setSecrets('oa-basic', { accessToken: '', refreshToken: '', expiresAt: 1 });
    await assert.rejects(() => oauth.getAccessToken(/** @type {any} */ (store.get('oa-basic'))), /no refresh token/i);

    // HTTP 400 and missing access_token
    await store.upsert({
      id: 'oa-400',
      name: 'OA 400',
      kind: 'rest',
      baseUrl: 'https://example.com',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'client_credentials',
          clientId: 'cid',
          tokenUrl: 'https://auth.example.com/http-err',
        },
      },
    });
    await assert.rejects(() => oauth.getAccessToken(/** @type {any} */ (store.get('oa-400'))), /Bad grant/i);

    await store.upsert({
      id: 'oa-notok',
      name: 'OA NoTok',
      kind: 'rest',
      baseUrl: 'https://example.com',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'client_credentials',
          clientId: 'cid',
          tokenUrl: 'https://auth.example.com/missing-tok',
        },
      },
    });
    await assert.rejects(
      () => oauth.getAccessToken(/** @type {any} */ (store.get('oa-notok'))),
      /Missing access_token/i
    );
  });

  it('rejects non-HTTPS non-loopback tokenUrl endpoints', async () => {
    const store = new ConnectionStore({ settingsStore: /** @type {any} */ (createSettingsStub()) });
    await store.upsert({
      id: 'oa-http',
      name: 'OA Plain HTTP',
      kind: 'rest',
      baseUrl: 'https://example.com',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'client_credentials',
          clientId: 'cid',
          tokenUrl: 'http://auth.example.com/token',
        },
      },
    });
    const oauth = new ConnectorOAuthManager({
      connectionStore: store,
      fetchFn: /** @type {any} */ (async () => ({ status: 200, headers: {}, body: Buffer.from('{}') })),
      getBlockedLocalPorts: () => new Set(),
    });
    await assert.rejects(() => oauth.getAccessToken(/** @type {any} */ (store.get('oa-http'))), /HTTPS/i);
  });

  it('signs RS256 JWT bearer assertions, exchanges without Basic auth, redacts assertion/key, and skips revoke on disconnect', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const jwt = signJwtBearerAssertion({
      clientEmail: 'bot@my-proj.iam.gserviceaccount.com',
      privateKey,
      privateKeyId: 'kid-123',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: ['https://www.googleapis.com/auth/cloud-platform.read-only'],
      subject: 'admin@example.com',
      nowSec: 1_700_000_000,
    });
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    assert.equal(header.alg, 'RS256');
    assert.equal(header.typ, 'JWT');
    assert.equal(header.kid, 'kid-123');
    assert.equal(claims.iss, 'bot@my-proj.iam.gserviceaccount.com');
    assert.equal(claims.sub, 'admin@example.com');
    assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
    assert.equal(claims.iat, 1_700_000_000);
    assert.equal(claims.exp, 1_700_003_600);

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true);

    const store = new ConnectionStore({ settingsStore: /** @type {any} */ (createSettingsStub()) });
    await store.upsert({
      id: 'gcp-sa',
      name: 'GCP SA',
      kind: 'rest',
      baseUrl: 'https://www.googleapis.com',
      allowedOrigins: ['https://*.googleapis.com'],
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'jwt_bearer',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          revokeUrl: 'https://oauth2.googleapis.com/revoke',
          serviceAccountEmail: 'bot@my-proj.iam.gserviceaccount.com',
          privateKeyId: 'kid-123',
          scopes: ['https://www.googleapis.com/auth/cloud-platform.read-only'],
          tokenAuthMethod: 'client_secret_basic',
        },
      },
    });
    await store.setSecrets('gcp-sa', { privateKey });

    /** @type {any[]} */
    const seen = [];
    let failNext = false;
    const oauth = new ConnectorOAuthManager({
      connectionStore: store,
      fetchFn: /** @type {any} */ (
        async (/** @type {any} */ url, /** @type {any} */ opts) => {
          seen.push({ url, opts });
          if (failNext) {
            return {
              status: 400,
              headers: { 'content-type': 'application/json' },
              body: Buffer.from(
                JSON.stringify({
                  error: 'invalid_grant',
                  error_description: `Bad assertion ${new URLSearchParams(opts.body).get('assertion')} key ${privateKey}`,
                })
              ),
            };
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ access_token: 'gcp-tok-1', expires_in: 3600 })),
          };
        }
      ),
      getBlockedLocalPorts: () => new Set(),
    });

    const tok = await oauth.getAccessToken(/** @type {any} */ (store.get('gcp-sa')));
    assert.equal(tok, 'gcp-tok-1');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].opts.headers.Authorization, undefined);
    const form = new URLSearchParams(seen[0].opts.body);
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    assert.equal(form.get('client_id'), null);
    assert.equal(form.get('client_secret'), null);
    assert.ok((form.get('assertion') ?? '').split('.').length === 3);

    // disconnect skips revokeUrl POST for jwt_bearer and clears cached accessToken
    await oauth.disconnect(/** @type {any} */ (store.get('gcp-sa')));
    assert.equal(seen.length, 1);
    assert.equal(store.get('gcp-sa')?.secrets?.accessToken, '');

    // error redacts assertion and privateKey
    failNext = true;
    await assert.rejects(
      () => oauth.forceRefresh(/** @type {any} */ (store.get('gcp-sa'))),
      (/** @type {any} */ err) => {
        const msg = String(err?.message ?? '');
        assert.ok(!msg.includes('BEGIN PRIVATE KEY'));
        assert.ok(msg.includes('[REDACTED]'));
        return true;
      }
    );
  });
});
