// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';

/**
 * @param {string} verifier
 * @returns {string}
 */
function s256(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

test('OAuthServer POST /oauth/consent security checks, master token verification, and 302 redirect', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-cov-'));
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
    // 1. Register client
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

    // 2. GET /oauth/authorize to create pending auth
    const verifier = 'v'.repeat(43);
    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/cb');
    authUrl.searchParams.set('code_challenge', s256(verifier));
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('scope', 'browser:read');
    authUrl.searchParams.set('state', 'st-1');
    const authRes = await fetch(authUrl.toString());
    assert.equal(authRes.status, 200);
    const html = await authRes.text();
    const reqIdMatch = /name="request_id"\s+value="([^"]+)"/.exec(html);
    assert.ok(reqIdMatch?.[1]);
    const requestId = reqIdMatch[1];

    // 3. Cross-site sec-fetch-site blocked
    const crossSiteRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${masterToken}`,
    });
    assert.equal(crossSiteRes.status, 403);

    // 4. Null origin blocked
    const nullOriginRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { origin: 'null', 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${masterToken}`,
    });
    assert.equal(nullOriginRes.status, 403);

    // 5. Origin mismatch blocked
    const badOriginRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${masterToken}`,
    });
    assert.equal(badOriginRes.status, 403);

    // 6. Invalid master token -> 403
    const badTokRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=wrong-token`,
    });
    assert.equal(badTokRes.status, 403);

    // 7. Valid consent -> 302 redirect with code & state
    const okRes = await fetch(`${baseUrl}/oauth/authorize/complete`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: baseUrl, 'content-type': 'application/x-www-form-urlencoded' },
      body: `request_id=${requestId}&master_token=${encodeURIComponent(masterToken)}`,
    });
    if (okRes.status !== 302) {
      assert.fail(`Expected 302, got ${okRes.status}: ${await okRes.text()}`);
    }
    const location = new URL(okRes.headers.get('location') || '');
    const code = location.searchParams.get('code') || '';
    assert.ok(code.length > 0);
    assert.equal(location.searchParams.get('state'), 'st-1');

    // 8. Token endpoint error branches: invalid JSON, bad PKCE, expired/invalid code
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

    // Code was single-use, so reusing it returns 400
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
