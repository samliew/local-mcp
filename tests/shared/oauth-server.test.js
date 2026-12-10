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
  try {
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();

    const oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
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

    // 1. Metadata discovery
    const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.issuer, 'https://example.ts.net');
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);

    const prRes = await fetch(`${base}/.well-known/oauth-protected-resource/folder/mcp`);
    assert.equal(prRes.status, 200);
    const pr = await prRes.json();
    assert.equal(pr.resource, 'https://example.ts.net/folder/mcp');
    assert.deepEqual(pr.authorization_servers, ['https://example.ts.net/folder']);
    assert.ok(pr.scopes_supported.includes('folder:read'));
    assert.ok(!pr.scopes_supported.includes('browser:read'));

    // Per-service RFC 8414 path-inserted & prefixed metadata discovery
    for (const metaPath of [
      '/.well-known/oauth-authorization-server/folder',
      '/folder/.well-known/oauth-authorization-server',
    ]) {
      const svcMetaRes = await fetch(`${base}${metaPath}`);
      assert.equal(svcMetaRes.status, 200);
      const svcMeta = await svcMetaRes.json();
      assert.equal(svcMeta.issuer, 'https://example.ts.net/folder');
      assert.equal(svcMeta.authorization_endpoint, 'https://example.ts.net/folder/oauth/authorize');
      assert.equal(svcMeta.token_endpoint, 'https://example.ts.net/folder/oauth/token');
      assert.equal(svcMeta.registration_endpoint, 'https://example.ts.net/folder/oauth/register');
      assert.ok(svcMeta.scopes_supported.includes('folder:read'));
      assert.ok(!svcMeta.scopes_supported.includes('browser:read'));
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
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('OAuthServer isolates multiple services via /<service>/oauth/* endpoints without cross-service scope leakage', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-multi-'));
  /** @type {http.Server | null} */
  let server = null;
  try {
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();

    const oauth = new OAuthServer({
      oauthFile: path.join(tmpDir, 'oauth.json'),
      keyring,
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

    /** @type {Record<string, string>} */
    const tokens = {};
    for (const svc of ['browser', 'folder']) {
      const regRes = await fetch(`${base}/${svc}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: `Client ${svc}`,
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        }),
      });
      assert.equal(regRes.status, 201);
      const reg = await regRes.json();

      const verifier = `verifier_for_${svc}_0123456789abcdefghijklmnopqrstuvwxyz`;
      const authUrl = new URL(`${base}/${svc}/oauth/authorize`);
      authUrl.searchParams.set('client_id', reg.client_id);
      authUrl.searchParams.set('redirect_uri', 'https://claude.ai/api/mcp/auth_callback');
      authUrl.searchParams.set('code_challenge', computePkceS256(verifier));
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', `state_${svc}`);

      const pageRes = await fetch(authUrl);
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      assert.ok(html.includes(`/${svc}/oauth/authorize/complete`));
      assert.ok(html.includes(`/${svc}/oauth/authorize/status`));

      const pending = oauth.listPendingAuthorizations().find((p) => p.clientId === reg.client_id);
      assert.ok(pending);
      assert.ok(pending.requestedScopes.every((s) => s.startsWith(`${svc}:`)));

      oauth.approvePendingAuthorization(pending.requestId);
      const statusRes = await fetch(
        `${base}/${svc}/oauth/authorize/status?request_id=${pending.requestId}&secret=${encodeURIComponent(pending.statusSecret || '')}`
      );
      const statusData = await statusRes.json();
      const code = new URL(statusData.redirectUrl).searchParams.get('code') || '';

      const tokRes = await fetch(`${base}/${svc}/oauth/token`, {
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
      tokens[svc] = tok.access_token;
    }

    assert.equal(oauth.verifyAccessToken(tokens.browser, { requiredScope: 'browser:read' }).valid, true);
    assert.equal(oauth.verifyAccessToken(tokens.browser, { requiredScope: 'folder:read' }).valid, false);
    assert.equal(oauth.verifyAccessToken(tokens.folder, { requiredScope: 'folder:read' }).valid, true);
    assert.equal(oauth.verifyAccessToken(tokens.folder, { requiredScope: 'browser:read' }).valid, false);
  } finally {
    if (server) await new Promise((r) => server?.close(() => r(undefined)));
    await rm(tmpDir, { recursive: true, force: true });
  }
});
