// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { isValidRedirectUri, OAuthServer } from '../../src/shared/oauth-server.js';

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
});
