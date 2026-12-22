// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { computePkceS256, isValidRedirectUri, OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';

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

  it('covers GET/POST /oauth/authorize error paths, CSRF mismatch, invalid master token, and scope intersection', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-br-'));
    const tmpDir = await realpath(rawTmp);
    /** @type {http.Server | null} */
    let server = null;
    try {
      const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
      await keyring.ensure();
      const restrictedKey = await keyring.createKey({
        name: 'Download Only',
        allowedServices: ['download'],
        allowedScopes: ['download:read'],
      });

      const rateLimiter = new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 });
      const oauth = new OAuthServer({
        oauthFile: path.join(tmpDir, 'oauth.json'),
        keyring,
        rateLimiter,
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
      server?.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
