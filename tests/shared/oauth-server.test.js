// @ts-check
import assert from 'node:assert/strict';
import { createTempDir } from '../helpers/test-utils.js';
import http from 'node:http';
import { rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import test, { describe, it } from 'node:test';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { computePkceS256, OAuthServer, isValidRedirectUri } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';

test('OAuthServer supports RFC 8414/9728 discovery, DCR, PKCE S256 consent, token exchange, and refresh', async (t) => {
  const tmpDir = await createTempDir('lmcp-oauth-', t);
  /** @type {http.Server | null} */
  let server = null;
  /** @type {OAuthServer | null} */
  let oauthToFlush = null;
  try {
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();

    const oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
    });
    oauthToFlush = oauth;
    await oauth.load();

    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      void oauth.handleRequest(req, res, url, { publicBaseUrl: 'https://example.ts.net' }).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise((resolve) => server?.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    // 1. Metadata discovery
    const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.issuer, 'https://example.ts.net');
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);

    const prRes = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(prRes.status, 200);
    const pr = await prRes.json();
    assert.equal(pr.resource, 'https://example.ts.net/mcp');
    assert.deepEqual(pr.authorization_servers, ['https://example.ts.net']);
    assert.ok(pr.scopes_supported.includes('folder:read'));
    assert.ok(pr.scopes_supported.includes('browser:read'));

    // Per-service RFC 8414 & RFC 9728 discovery routes are removed (404)
    for (const metaPath of [
      '/.well-known/oauth-authorization-server/folder',
      '/folder/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/folder/mcp',
    ]) {
      const svcMetaRes = await fetch(`${base}${metaPath}`);
      assert.equal(svcMetaRes.status, 404);
    }

    // 2. Dynamic Client Registration
    const regRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Test',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = await regRes.json();
    assert.ok(reg.client_id.startsWith('lmcp_client_'));
    assert.equal(oauth.listClients().length, 0, 'Unverified DCR client should not appear before token issuance');

    // 3. Authorize with PKCE S256
    const verifier = 'test_pkce_verifier_string_0123456789abcdef_xyz';
    const challenge = computePkceS256(verifier);
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', reg.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://claude.ai/api/mcp/auth_callback');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('scope', 'folder:read folder:write');
    authUrl.searchParams.set('state', 'xyz123');

    const authPageRes = await fetch(authUrl);
    assert.equal(authPageRes.status, 200);
    // Security headers on consent HTML and JSON metadata responses
    assert.equal(authPageRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(authPageRes.headers.get('cache-control'), 'no-store');
    assert.equal(authPageRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(metaRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(metaRes.headers.get('cache-control'), 'no-store');
    const pendingList = oauth.listPendingAuthorizations();
    assert.equal(pendingList.length, 1);
    const pending = pendingList[0];
    assert.match(pending.userCode, /^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
    assert.equal('statusSecret' in pending, false, 'statusSecret must be stripped from public pending list');
    assert.equal('csrfToken' in pending, false, 'csrfToken must be stripped from public pending list');
    assert.equal('authCode' in pending, false, 'authCode must be stripped from public pending list');
    assert.equal('codeChallenge' in pending, false, 'codeChallenge must be stripped from public pending list');
    const internalPending = oauth.pendingAuths.get(pending.requestId);
    assert.ok(internalPending?.statusSecret, 'Internal pending auth must retain statusSecret');

    // 4. Approve from dashboard & poll status
    oauth.approvePendingAuthorization(pending.requestId, ['folder:read']);
    const forbiddenStatusRes = await fetch(`${base}/oauth/authorize/status?request_id=${pending.requestId}`);
    assert.equal(forbiddenStatusRes.status, 403);
    const statusRes = await fetch(
      `${base}/oauth/authorize/status?request_id=${pending.requestId}&secret=${encodeURIComponent(internalPending.statusSecret)}`
    );
    const statusData = await statusRes.json();
    assert.equal(statusData.status, 'approved');
    const redirect = new URL(statusData.redirectUrl);
    const code = redirect.searchParams.get('code') || '';
    assert.ok(code.startsWith('lmcp_code_'));
    assert.equal(redirect.searchParams.get('state'), 'xyz123');
    // Second poll should return 404 because authCode is consumed once
    const secondStatusRes = await fetch(
      `${base}/oauth/authorize/status?request_id=${pending.requestId}&secret=${encodeURIComponent(internalPending.statusSecret)}`
    );
    assert.equal(secondStatusRes.status, 404);

    // 5. Exchange code for access + refresh token
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: reg.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      }),
    });
    assert.equal(tokRes.status, 200);
    const tok = await tokRes.json();
    assert.ok(tok.access_token.startsWith('lmcp_at_'));
    assert.ok(tok.refresh_token.startsWith('lmcp_rt_'));
    assert.equal(oauth.verifyAccessToken(tok.access_token, { requiredScope: 'folder:read' }).valid, true);
    assert.equal(oauth.verifyAccessToken(tok.access_token, { requiredScope: 'folder:write' }).valid, false);
    const listedAfterUse = oauth.listClients().find((c) => c.clientId === reg.client_id);
    assert.ok(listedAfterUse?.lastUsedAt && !Number.isNaN(Date.parse(listedAfterUse.lastUsedAt)));

    // 6a. Refresh token without client_id must be rejected (CODE-09)
    const missingClientRef = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok.refresh_token,
      }),
    });
    assert.equal(missingClientRef.status, 400);

    // 6b. Refresh token flow with matching client_id
    const refRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok.refresh_token,
        client_id: reg.client_id,
      }),
    });
    assert.equal(refRes.status, 200);
    const refTok = await refRes.json();
    assert.ok(refTok.access_token.startsWith('lmcp_at_'));
    assert.notEqual(refTok.access_token, tok.access_token);

    // 7. Reject invalid redirect_uri, wrong client_id on refresh, and revoke client
    const badReg = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Bad Client',
        redirect_uris: ['http://evil.example/cb'],
      }),
    });
    assert.equal(badReg.status, 400);

    const wrongClientRefresh = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refTok.refresh_token,
        client_id: 'lmcp_client_wrong',
      }),
    });
    assert.equal(wrongClientRefresh.status, 400);

    await oauth.revokeClient(reg.client_id);
    assert.equal(oauth.verifyAccessToken(refTok.access_token, { requiredScope: 'folder:read' }).valid, false);
  } finally {
    if (server) await new Promise((r) => server?.close(() => r(undefined)));
    if (oauthToFlush) await oauthToFlush.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('OAuthServer rejects removed /<service>/oauth/* endpoints with 404 while supporting root /oauth/*', async (t) => {
  const tmpDir = await createTempDir('lmcp-oauth-multi-', t);
  /** @type {http.Server | null} */
  let server = null;
  /** @type {OAuthServer | null} */
  let oauthToFlush = null;
  try {
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();

    const oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
    });
    oauthToFlush = oauth;
    await oauth.load();

    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      void oauth.handleRequest(req, res, url, { publicBaseUrl: 'https://example.ts.net' }).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise((resolve) => server?.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    for (const svc of ['browser', 'folder']) {
      const regRes = await fetch(`${base}/${svc}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: `Client ${svc}`,
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        }),
      });
      assert.equal(regRes.status, 404);
    }

    const rootRegRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Root Unified Client',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      }),
    });
    assert.equal(rootRegRes.status, 201);
  } finally {
    if (server) await new Promise((r) => server?.close(() => r(undefined)));
    if (oauthToFlush) await oauthToFlush.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('OAuthServer load() prunes legacy unverified clients with no lastUsedAt and no tokens', async (t) => {
  const tmpDir = await createTempDir('lmcp-oauth-prune-', t);
  /** @type {OAuthServer | null} */
  let oauthToFlush = null;
  try {
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const oauthFile = path.join(tmpDir, 'oauth.json');
    const { writeFile, readFile } = await import('node:fs/promises');
    await writeFile(
      oauthFile,
      JSON.stringify({
        version: 1,
        clients: [
          {
            clientId: 'lmcp_client_orphan',
            clientName: 'Orphan DCR',
            redirectUris: ['https://example.com/cb'],
            createdAt: '2026-12-13T07:04:01.067Z',
          },
          {
            clientId: 'lmcp_client_verified',
            clientName: 'Verified Client',
            redirectUris: ['https://example.com/cb'],
            createdAt: '2026-12-10T15:43:40.079Z',
            lastUsedAt: '2026-12-14T06:52:17.755Z',
          },
        ],
        accessTokens: [],
        refreshTokens: [],
      }),
      'utf8'
    );

    const oauth = new OAuthServer({ oauthFile, keyring });
    oauthToFlush = oauth;
    await oauth.load();
    const clients = oauth.listClients();
    assert.equal(clients.length, 1);
    assert.equal(clients[0].clientId, 'lmcp_client_verified');

    const persisted = JSON.parse(await readFile(oauthFile, 'utf8'));
    assert.equal(persisted.clients.length, 1);
    assert.equal(persisted.clients[0].clientId, 'lmcp_client_verified');
  } finally {
    if (oauthToFlush) await oauthToFlush.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('OAuthServer refresh_token rotation supports 30s grace window for same client and rejects after revoke', async (t) => {
  const tmpDir = await createTempDir('lmcp-oauth-grace-', t);
  const keysFile = path.join(tmpDir, 'keys.json');
  const oauthFile = path.join(tmpDir, 'oauth.json');
  /** @type {OAuthServer | null} */
  let oauthToFlush = null;
  try {
    const keyring = new KeyringStore(keysFile);
    const oauth = new OAuthServer({ oauthFile, keyring });
    oauthToFlush = oauth;
    await oauth.load();
    const initial = await oauth._issueTokenPair('lmcp_client_multi', ['folder:read', 'terminal:read'], null);

    /** @type {Array<{ statusCode: number, note: string | null }>} */
    const auditEntries = [];
    const fakeAuditLog = /** @type {any} */ ({
      record(/** @type {{ statusCode: number, note: string | null }} */ entry) {
        auditEntries.push(entry);
      },
    });

    const invokeToken = async (/** @type {Record<string, string>} */ body) => {
      const payload = new URLSearchParams(body).toString();
      const { EventEmitter } = await import('node:events');
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded', host: '127.0.0.1:8932' },
        socket: { remoteAddress: '127.0.0.1' },
      });
      let status = 0;
      let raw = '';
      const res = {
        writeHead(/** @type {number} */ code) {
          status = code;
        },
        end(/** @type {string} */ chunk = '') {
          raw += chunk;
        },
      };
      const p = oauth.handleRequest(
        /** @type {any} */ (req),
        /** @type {any} */ (res),
        new URL('http://127.0.0.1:8932/oauth/token'),
        { auditLog: fakeAuditLog }
      );
      req.emit('data', Buffer.from(payload));
      req.emit('end');
      await p;
      return { status, body: JSON.parse(raw) };
    };

    const first = await invokeToken({
      grant_type: 'refresh_token',
      refresh_token: initial.refresh_token,
      client_id: 'lmcp_client_multi',
    });
    assert.equal(first.status, 200);
    assert.ok(first.body.access_token);

    // Concurrent retry from another node of the same client within 30s returns the same token pair
    const retry = await invokeToken({
      grant_type: 'refresh_token',
      refresh_token: initial.refresh_token,
      client_id: 'lmcp_client_multi',
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.access_token, first.body.access_token);
    assert.equal(retry.body.refresh_token, first.body.refresh_token);

    // Different client_id is rejected and audit-logged
    const wrongClient = await invokeToken({
      grant_type: 'refresh_token',
      refresh_token: initial.refresh_token,
      client_id: 'lmcp_client_other',
    });
    assert.equal(wrongClient.status, 400);
    assert.equal(auditEntries.length, 1);
    assert.equal(auditEntries[0].statusCode, 400);

    // After client revocation, the grace entry is cleared
    await oauth.revokeClient('lmcp_client_multi');
    const afterRevoke = await invokeToken({
      grant_type: 'refresh_token',
      refresh_token: initial.refresh_token,
      client_id: 'lmcp_client_multi',
    });
    assert.equal(afterRevoke.status, 400);
  } finally {
    if (oauthToFlush) await oauthToFlush.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('OAuthServer POST /oauth/consent security checks, master token verification, and 302 redirect', async (t) => {
  const tempDir = await createTempDir('lmcp-oauth-cov-', t);
  const keyring = new KeyringStore(path.join(tempDir, 'keyring.json'));
  await keyring.ensure();
  const masterToken = 'valid-master-token';
  const origVerify = keyring.verify.bind(keyring);
  keyring.verify = (tok) =>
    tok === masterToken ? { valid: true, key: /** @type {any} */ ({ id: 'k1', label: 'test' }) } : origVerify(tok);

  const oauth = new OAuthServer({
    oauthFile: path.join(tempDir, 'oauth.json'),
    keyring,
    rateLimiter: new RateLimiter({ maxFailures: 20, windowMs: 60_000, lockoutMs: 60_000 }),
  });
  await oauth.load();

  let baseUrl = '';
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    const handled = await oauth.handleRequest(req, res, url, { publicBaseUrl: baseUrl });
    if (!handled) {
      res.statusCode = 404;
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const dcrRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'CovClient',
        redirect_uris: ['http://127.0.0.1:9999/cb'],
      }),
    });
    assert.equal(dcrRes.status, 201);
    const client = /** @type {{ client_id: string }} */ (await dcrRes.json());

    const verifier = 'v'.repeat(43);
    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/cb');
    authUrl.searchParams.set('code_challenge', computePkceS256(verifier));
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('scope', 'browser:read');
    authUrl.searchParams.set('state', 'st-1');
    const authRes = await fetch(authUrl.toString());
    assert.equal(authRes.status, 200);
    const html = await authRes.text();
    const reqIdMatch = /name="request_id"\s+value="([^"]+)"/.exec(html);
    assert.ok(reqIdMatch?.[1]);
    const requestId = reqIdMatch[1];
    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
    assert.ok(csrfMatch?.[1]);
    const csrfToken = csrfMatch[1];

    const crossSiteRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${masterToken}`,
    });
    assert.equal(crossSiteRes.status, 403);

    const nullOriginRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { origin: 'null', 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${masterToken}`,
    });
    assert.equal(nullOriginRes.status, 403);

    const badOriginRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${masterToken}`,
    });
    assert.equal(badOriginRes.status, 403);

    const missingCsrfRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${encodeURIComponent(masterToken)}`,
    });
    assert.equal(missingCsrfRes.status, 403);

    const badTokRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&csrf_token=${csrfToken}&master_token=wrong-token`,
    });
    assert.equal(badTokRes.status, 403);

    const okRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: baseUrl, 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&csrf_token=${csrfToken}&master_token=${encodeURIComponent(masterToken)}`,
    });
    if (okRes.status !== 302) {
      assert.fail(`Expected 302, got ${okRes.status}: ${await okRes.text()}`);
    }
    const location = new URL(okRes.headers.get('location') || '');
    const code = location.searchParams.get('code') || '';
    assert.ok(code.length > 0);
    assert.equal(location.searchParams.get('state'), 'st-1');

    const badJsonRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad-json',
    });
    assert.equal(badJsonRes.status, 400);

    const badPkceRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        code_verifier: 'wrong-verifier'.repeat(4),
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/cb',
      }),
    });
    assert.equal(badPkceRes.status, 400);

    const reusedCodeRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:9999/cb',
      }),
    });
    assert.equal(reusedCodeRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await oauth.flush();
    await keyring.flush();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('OAuthServer branch coverage', () => {
  it('validates RFC 8252 redirect URIs across allowed and rejected formats', () => {
    assert.equal(isValidRedirectUri(''), false);
    assert.equal(isValidRedirectUri('not-a-url'), false);
    assert.equal(isValidRedirectUri('https://example.com/cb#frag'), false);
    assert.equal(isValidRedirectUri('https://example.com/cb'), true);
    assert.equal(isValidRedirectUri('http://127.0.0.1:8080/cb'), true);
    assert.equal(isValidRedirectUri('http://localhost:3000/cb'), true);
    assert.equal(isValidRedirectUri('http://[::1]:3000/cb'), true);
    assert.equal(isValidRedirectUri('http://evil.example.com/cb'), false);
    assert.equal(isValidRedirectUri('ftp://example.com/cb'), false);
    assert.equal(isValidRedirectUri(`https://example.com/${'a'.repeat(2050)}`), false);
  });

  it('covers GET/POST /oauth/authorize error paths, CSRF mismatch, invalid master token, and scope intersection', async (t) => {
    const rawTmp = await createTempDir('lmcp-oauth-br-', t);
    const tmpDir = await realpath(rawTmp);
    /** @type {http.Server | null} */
    let server = null;
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    const rateLimiter = new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 });
    const oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
      rateLimiter,
    });
    try {
      await keyring.ensure();
      const restrictedKey = await keyring.createKey({
        name: 'Download Only',
        allowedServices: ['download'],
        allowedScopes: ['download:read'],
      });
      await oauth.load();

      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        void oauth.handleRequest(req, res, url, { publicBaseUrl: 'https://example.ts.net' }).then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });

      await new Promise((resolve) => server?.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}`;

      // Register valid client
      const regRes = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Branch Test Client',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        }),
      });
      assert.equal(regRes.status, 201);
      const reg = await regRes.json();

      // Invalid DCR metadata -> 400
      const badReg = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad json',
      });
      assert.equal(badReg.status, 400);

      // GET /oauth/authorize error branches
      const r1 = await fetch(`${base}/oauth/authorize?response_type=token`);
      assert.equal(r1.status, 400);
      assert.equal((await r1.json()).error, 'unsupported_response_type');

      const r2 = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=unknown&redirect_uri=https://claude.ai/api/mcp/auth_callback`
      );
      assert.equal(r2.status, 400);
      assert.equal((await r2.json()).error, 'invalid_request');

      const r3 = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=https://claude.ai/api/mcp/auth_callback&code_challenge=bad&code_challenge_method=plain`
      );
      assert.equal(r3.status, 400);

      // Valid GET /oauth/authorize to create pending auth request
      const challenge = computePkceS256('verifier-value-for-branch-testing-1234567890');
      const authUrl =
        `${base}/oauth/authorize?response_type=code` +
        `&client_id=${encodeURIComponent(reg.client_id)}` +
        `&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}` +
        `&code_challenge=${encodeURIComponent(challenge)}` +
        `&code_challenge_method=S256` +
        `&scope=${encodeURIComponent('folder:read')}`;
      const okPageRes = await fetch(authUrl);
      assert.equal(okPageRes.status, 200);
      const html = await okPageRes.text();
      const reqIdMatch = /name="request_id"\s+value="([^"]+)"/.exec(html);
      const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
      assert.ok(reqIdMatch?.[1] && csrfMatch?.[1]);

      // POST /oauth/authorize expired/unknown request_id -> 400
      const pMissing = await fetch(`${base}/oauth/authorize/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request_id: 'missing-id', csrf_token: 'x', master_token: 'y' }),
      });
      assert.equal(pMissing.status, 400);

      // POST /oauth/authorize invalid CSRF -> 403
      const pCsrf = await fetch(`${base}/oauth/authorize/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request_id: reqIdMatch[1], csrf_token: 'wrong-csrf', master_token: 'y' }),
      });
      assert.equal(pCsrf.status, 403);

      // POST /oauth/authorize invalid master token -> 403
      const pBadKey = await fetch(`${base}/oauth/authorize/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          request_id: reqIdMatch[1],
          csrf_token: csrfMatch[1],
          master_token: 'not-a-valid-key',
        }),
      });
      assert.equal(pBadKey.status, 403);

      // POST /oauth/authorize valid key with non-overlapping scopes -> 403
      const pNoScope = await fetch(`${base}/oauth/authorize/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          request_id: reqIdMatch[1],
          csrf_token: csrfMatch[1],
          master_token: restrictedKey.secret,
        }),
      });
      assert.equal(pNoScope.status, 403);
      assert.match((await pNoScope.json()).error_description, /not authorized/i);
    } finally {
      if (server) {
        await new Promise((resolve) => server?.close(() => resolve(undefined)));
      }
      await oauth.flush();
      await keyring.flush();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('deduplicates concurrent refresh_token rotations while persist() is in flight', async (t) => {
    const tmpDir = await createTempDir('lmcp-oauth-race-', t);
    /** @type {http.Server | null} */
    let server = null;
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    const rateLimiter = new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 });
    const oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
      rateLimiter,
    });
    try {
      await keyring.ensure();
      await oauth.load();
      const initial = await oauth._issueTokenPair('lmcp_client_race', ['browser:read'], null);
      const origPersist = oauth.persist.bind(oauth);
      oauth.persist = async () => {
        await new Promise((r) => setTimeout(r, 40));
        return origPersist();
      };

      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        void oauth.handleRequest(req, res, url, { publicBaseUrl: 'https://example.ts.net' }).then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });
      await new Promise((resolve) => server?.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}`;

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: String(initial.refresh_token),
        client_id: 'lmcp_client_race',
      });
      const [resA, resB] = await Promise.all([
        fetch(`${base}/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
        }),
        fetch(`${base}/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
        }),
      ]);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);
      const jsonA = await resA.json();
      const jsonB = await resB.json();
      assert.equal(jsonA.access_token, jsonB.access_token);
      assert.equal(jsonA.refresh_token, jsonB.refresh_token);
    } finally {
      if (server) {
        await new Promise((resolve) => server?.close(() => resolve(undefined)));
      }
      await oauth.flush();
      await keyring.flush();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('aborts in-flight refresh_token rotation if revokeAllSessions runs concurrently (CODE-04)', async (t) => {
    const tmp = await createTempDir('lmcp-oauth-revoke-race-', t);
    /** @type {http.Server | null} */
    let server = null;
    const keyring = new KeyringStore(path.join(tmp, 'keys.json'));
    const rateLimiter = new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 });
    const oauth = new OAuthServer({
      oauthFile: path.join(tmp, 'oauth.json'),
      keyring,
      rateLimiter,
    });
    try {
      await keyring.ensure();
      await oauth.load();
      const initial = await oauth._issueTokenPair('client-race', ['browser:read'], null);
      const origPersist = oauth.persist.bind(oauth);
      let firstCall = true;
      oauth.persist = async () => {
        if (firstCall) {
          firstCall = false;
          await oauth.revokeAllSessions();
        }
        return origPersist();
      };
      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        void oauth.handleRequest(req, res, url, { publicBaseUrl: 'https://example.ts.net' }).then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });
      await new Promise((resolve) => server?.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const resp = await fetch(`http://127.0.0.1:${port}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: String(initial.refresh_token),
          client_id: 'client-race',
        }),
      });
      assert.equal(resp.status, 400);
      assert.equal(oauth.accessTokens.size, 0);
      assert.equal(oauth.refreshTokens.size, 0);
    } finally {
      if (server) {
        await new Promise((resolve) => server?.close(() => resolve(undefined)));
      }
      await oauth.flush();
      await keyring.flush();
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('maps OAUTH_REVOKED to 400 invalid_grant for concurrent callers and rolls back maps when persist throws', async (t) => {
    const tmp = await createTempDir('lmcp-oauth-w2-', t);
    /** @type {http.Server | null} */
    let server = null;
    const keyring = new KeyringStore(path.join(tmp, 'keys.json'));
    const rateLimiter = new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 });
    const oauth = new OAuthServer({
      oauthFile: path.join(tmp, 'oauth.json'),
      keyring,
      rateLimiter,
    });
    try {
      await keyring.ensure();
      await oauth.load();
      const initial = await oauth._issueTokenPair('client-w2', ['browser:read'], null);
      const origPersist = oauth.persist.bind(oauth);

      // 1. Concurrent callers awaiting inFlight rotation both get 400 invalid_grant on OAUTH_REVOKED
      let revokeOnce = true;
      oauth.persist = async () => {
        if (revokeOnce) {
          revokeOnce = false;
          await new Promise((r) => setTimeout(r, 40));
          await oauth.revokeAllSessions();
        }
        return origPersist();
      };
      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        void oauth.handleRequest(req, res, url, { publicBaseUrl: 'https://example.ts.net' }).then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });
      await new Promise((resolve) => server?.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: String(initial.refresh_token),
        client_id: 'client-w2',
      });
      const [resA, resB] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
        }),
        fetch(`http://127.0.0.1:${port}/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
        }),
      ]);
      assert.equal(resA.status, 400);
      assert.equal(resB.status, 400);
      assert.equal((await resA.json()).error, 'invalid_grant');
      assert.equal((await resB.json()).error, 'invalid_grant');

      // 2. Rollback in _issueTokenPair and refresh_token rotation when persist() fails
      oauth.persist = origPersist;
      const fresh = await oauth._issueTokenPair('client-w2', ['browser:read'], null);
      const beforeAccessCount = oauth.accessTokens.size;
      const beforeRefreshCount = oauth.refreshTokens.size;
      oauth.persist = async () => {
        throw new Error('ENOSPC disk full');
      };
      await assert.rejects(() => oauth._issueTokenPair('client-w2', ['browser:read'], null), /ENOSPC/);
      assert.equal(oauth.accessTokens.size, beforeAccessCount);
      assert.equal(oauth.refreshTokens.size, beforeRefreshCount);
      assert.equal(oauth.refreshTokens.has(String(fresh.refresh_token)), true);

      // Failed refresh_token rotation via HTTP returns 500 server_error and restores the original refresh token
      const failRefreshRes = await fetch(`http://127.0.0.1:${port}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: String(fresh.refresh_token),
          client_id: 'client-w2',
        }),
      });
      assert.equal(failRefreshRes.status, 500);
      assert.equal((await failRefreshRes.json()).error, 'server_error');
      assert.equal(oauth.refreshTokens.has(String(fresh.refresh_token)), true);
      assert.equal(oauth.accessTokens.size, beforeAccessCount);
      oauth.persist = origPersist;
    } finally {
      if (server) {
        await new Promise((resolve) => server?.close(() => resolve(undefined)));
      }
      await oauth.flush();
      await keyring.flush();
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

/**
 * @param {OAuthServer} oauth
 * @param {string} method
 * @param {string} reqPath
 * @param {unknown} [body]
 * @param {string} [contentType]
 */
async function callOAuth(oauth, method, reqPath, body, contentType = 'application/json') {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    void oauth.handleRequest(req, res, url, { publicBaseUrl: 'https://example.ts.net' }).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end('not found');
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  try {
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': contentType } : {},
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON
    }
    return { status: res.status, text, json };
  } finally {
    await new Promise((r) => srv.close(() => r(undefined)));
  }
}

describe('OAuthServer error, validation, and redirect URI edge cases', () => {
  it('validates redirect URIs strictly', () => {
    assert.equal(isValidRedirectUri('http://127.0.0.1:8080/callback'), true);
    assert.equal(isValidRedirectUri('http://localhost:3000/cb'), true);
    assert.equal(isValidRedirectUri('https://claude.ai/api/mcp/auth_callback'), true);
    assert.equal(isValidRedirectUri('javascript:alert(1)'), false);
    assert.equal(isValidRedirectUri('http://evil.example.com/cb'), false);
    assert.equal(isValidRedirectUri('not-a-uri'), false);
    assert.equal(isValidRedirectUri(''), false);
  });

  it('rejects malformed registration and token requests with 400', async (t) => {
    const tmpDir = await createTempDir('lmcp-oauth-edge-', t);
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
    await oauth.load();

    // Missing redirect_uris on register
    const badReg1 = await callOAuth(oauth, 'POST', '/oauth/register', { client_name: 'test' });
    assert.equal(badReg1.status, 400);

    // Invalid redirect_uri scheme
    const badReg2 = await callOAuth(oauth, 'POST', '/oauth/register', {
      client_name: 'bad',
      redirect_uris: ['javascript:alert(1)'],
    });
    assert.equal(badReg2.status, 400);

    // Invalid JSON body on register
    const badReg3 = await callOAuth(oauth, 'POST', '/oauth/register', '{not-json');
    assert.equal(badReg3.status, 400);

    // Unsupported grant_type on token
    const badTok = await callOAuth(
      oauth,
      'POST',
      '/oauth/token',
      'grant_type=client_credentials',
      'application/x-www-form-urlencoded'
    );
    assert.equal(badTok.status, 400);

    // Unhandled route returns 404 from caller
    const miss = await callOAuth(oauth, 'GET', '/some-other-route');
    assert.equal(miss.status, 404);

    // Missing code/client_id on authorize
    const badAuth = await callOAuth(oauth, 'GET', '/oauth/authorize?client_id=nope');
    assert.equal(badAuth.status, 400);
  });

  it('rate-limits POST /oauth/revoke bursts and revokes rotated token pairs when old refresh token is revoked', async (t) => {
    const tmpDir = await createTempDir('lmcp-oauth-revoke-', t);
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
    await oauth.load();

    // Seed an active rotated pair and grace-period entry referencing an old refresh token
    const oldRefresh = 'old-refresh-token-123';
    const newAccess = 'new-access-token-456';
    const newRefresh = 'new-refresh-token-789';
    const future = Date.now() + 60_000;
    oauth.accessTokens.set(newAccess, {
      token: newAccess,
      clientId: 'lmcp_client_rot',
      scopes: ['browser:read'],
      resource: null,
      expiresAt: future,
      createdAt: new Date().toISOString(),
    });
    oauth.refreshTokens.set(newRefresh, {
      token: newRefresh,
      clientId: 'lmcp_client_rot',
      scopes: ['browser:read'],
      resource: null,
      expiresAt: future,
      createdAt: new Date().toISOString(),
    });
    oauth._recentRefreshRotations.set(oldRefresh, {
      clientId: 'lmcp_client_rot',
      response: { access_token: newAccess, refresh_token: newRefresh, token_type: 'Bearer', expires_in: 60 },
      expiresAt: future,
    });

    const revRes = await callOAuth(
      oauth,
      'POST',
      '/oauth/revoke',
      `token=${encodeURIComponent(oldRefresh)}`,
      'application/x-www-form-urlencoded'
    );
    assert.equal(revRes.status, 200);
    assert.equal(oauth._recentRefreshRotations.has(oldRefresh), false);
    assert.equal(oauth.accessTokens.has(newAccess), false);
    assert.equal(oauth.refreshTokens.has(newRefresh), false);

    // Exhaust the 30 req/min burst limiter (1 call already made above)
    let hit429 = false;
    for (let i = 0; i < 31; i += 1) {
      const r = await callOAuth(oauth, 'POST', '/oauth/revoke', 'token=noop', 'application/x-www-form-urlencoded');
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true);
    await oauth.flush();
  });

  it('H8: GET /oauth/authorize attempts SEP-991 CIMD resolution and fails closed with invalid_client', async () => {
    const tmpDir = await createTempDir('lmcp-oauth-cimd-');
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
      getAvailableScopes: () => ['folder:read'],
    });
    const challenge = 'a'.repeat(43);
    const cimdUrl = 'https://127.0.0.1/oauth/client-metadata.json';
    const res = await callOAuth(
      oauth,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(cimdUrl)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/cb')}&code_challenge=${challenge}&code_challenge_method=S256`
    );
    assert.equal(res.status, 400);
    assert.equal(res.json?.error, 'invalid_client');
    await oauth.flush();
    await rm(tmpDir, { recursive: true, force: true });
  });
});
