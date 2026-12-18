// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { computePkceS256, OAuthServer } from '../../src/shared/oauth-server.js';

test('OAuthServer supports RFC 8414/9728 discovery, DCR, PKCE S256 consent, token exchange, and refresh', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-'));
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

    // 4. Approve from dashboard & poll status
    oauth.approvePendingAuthorization(pending.requestId, ['folder:read']);
    const forbiddenStatusRes = await fetch(`${base}/oauth/authorize/status?request_id=${pending.requestId}`);
    assert.equal(forbiddenStatusRes.status, 403);
    const statusRes = await fetch(
      `${base}/oauth/authorize/status?request_id=${pending.requestId}&secret=${encodeURIComponent(pending.statusSecret || '')}`
    );
    const statusData = await statusRes.json();
    assert.equal(statusData.status, 'approved');
    const redirect = new URL(statusData.redirectUrl);
    const code = redirect.searchParams.get('code') || '';
    assert.ok(code.startsWith('lmcp_code_'));
    assert.equal(redirect.searchParams.get('state'), 'xyz123');
    // Second poll should return 404 because authCode is consumed once
    const secondStatusRes = await fetch(
      `${base}/oauth/authorize/status?request_id=${pending.requestId}&secret=${encodeURIComponent(pending.statusSecret || '')}`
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

    // 6. Refresh token flow
    const refRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok.refresh_token,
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

test('OAuthServer rejects removed /<service>/oauth/* endpoints with 404 while supporting root /oauth/*', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-multi-'));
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

test('OAuthServer load() prunes legacy unverified clients with no lastUsedAt and no tokens', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-prune-'));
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

test('OAuthServer refresh_token rotation supports 30s grace window for same client and rejects after revoke', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-grace-'));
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
