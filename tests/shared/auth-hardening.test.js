// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import {
  clearCimdCache,
  fetchClientMetadataDocument,
  formatInsufficientScopeHeader,
  isClientMetadataUrl,
} from '../../src/shared/oauth-cimd.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';

describe('Phase 3: API key TTL/rate limits/usage & OAuth RFC 7009/7662/CIMD', () => {
  it('enforces KeyringStore expiresAt, per-key rate limits, and usage counters', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-phase3-keys-'));
    try {
      const store = new KeyringStore(path.join(dir, 'keys.json'));
      await store.ensure();

      const expiredKey = await store.createKey({
        name: 'Expired Temp Key',
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      const vExpired = store.verify(expiredKey.secret);
      assert.equal(vExpired.valid, false);
      assert.match(vExpired.reason, /expired/i);

      const limitedKey = await store.createKey({
        name: 'Rate Limited Key',
        expiresAt: '2099-01-01T00:00:00.000Z',
        rateLimitPerMin: 2,
      });
      assert.equal(store.verify(limitedKey.secret).valid, true);
      assert.equal(store.checkRateLimit(limitedKey.id, 1000).allowed, true);
      assert.equal(store.checkRateLimit(limitedKey.id, 2000).allowed, true);
      const blocked = store.checkRateLimit(limitedKey.id, 3000);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.remaining, 0);

      store.recordUsage(limitedKey.id, 'ok');
      store.recordUsage(limitedKey.id, 'error');
      const pub = store.listPublicKeys().find((k) => k.id === limitedKey.id);
      assert.ok(pub);
      assert.equal(pub.expired, false);
      assert.equal(pub.rateLimitPerMin, 2);
      assert.equal(pub.usage?.errors, 1);
      assert.equal(pub.usage?.rateLimited, 1);
      await store.flush();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });

  it('validates SEP-991 CIMD documents and formats SEP-835 incremental scope headers', async () => {
    clearCimdCache();
    assert.equal(isClientMetadataUrl('http://example.com/client.json'), false);
    assert.equal(isClientMetadataUrl('https://example.com/client.json'), true);

    const url = 'https://app.example.com/oauth/client.json';
    /** @type {typeof fetch} */
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          client_id: url,
          client_name: 'Example App',
          redirect_uris: ['https://app.example.com/callback'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const doc = await fetchClientMetadataDocument(url, { fetchImpl: mockFetch, now: 1000 });
    assert.equal(doc.client_id, url);
    assert.equal(doc.client_name, 'Example App');

    // Mismatched client_id must be rejected
    clearCimdCache();
    /** @type {typeof fetch} */
    const badFetch = async () =>
      new Response(
        JSON.stringify({
          client_id: 'https://evil.example.com/other.json',
          redirect_uris: ['https://app.example.com/callback'],
        }),
        { status: 200 }
      );
    await assert.rejects(() => fetchClientMetadataDocument(url, { fetchImpl: badFetch, now: 1000 }), /does not match/i);

    const hdr = formatInsufficientScopeHeader(['folder:write', 'ssh:exec'], 'https://mcp.example.com');
    assert.match(hdr, /error="insufficient_scope"/);
    assert.match(hdr, /scope="folder:write ssh:exec"/);
    assert.match(hdr, /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource"/);
  });

  it('serves RFC 8414 metadata, POST /oauth/revoke, and POST /oauth/introspect', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-phase3-oauth-'));
    const kr = new KeyringStore(path.join(dir, 'keys.json'));
    await kr.ensure();
    const oauth = new OAuthServer({
      oauthFile: path.join(dir, 'oauth.json'),
      keyring: kr,
      getAvailableScopes: () => ['folder:read'],
    });
    await oauth.load();
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const handled = await oauth.handleRequest(req, res, url, { publicBaseUrl: null });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
      const meta = /** @type {Record<string, unknown>} */ (await metaRes.json());
      assert.equal(meta.revocation_endpoint, `${base}/oauth/revoke`);
      assert.equal(meta.introspection_endpoint, `${base}/oauth/introspect`);
      assert.equal(meta.client_id_metadata_document_supported, true);
      assert.equal(meta.authorization_response_iss_parameter_supported, true);

      // Issue a test access token directly via internal map and introspect + revoke it
      const tok = 'lmcp_at_phase3testtoken1234567890';
      oauth.accessTokens.set(tok, {
        token: tok,
        clientId: 'client_test',
        scopes: ['folder:read'],
        resource: null,
        createdAt: new Date().toISOString(),
        expiresAt: Date.now() + 60_000,
      });

      const intro1 = await fetch(`${base}/oauth/introspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `token=${encodeURIComponent(tok)}`,
      });
      const body1 = /** @type {Record<string, unknown>} */ (await intro1.json());
      assert.equal(body1.active, true);
      assert.equal(body1.client_id, 'client_test');

      const revRes = await fetch(`${base}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `token=${encodeURIComponent(tok)}`,
      });
      assert.equal(revRes.status, 200);

      const intro2 = await fetch(`${base}/oauth/introspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `token=${encodeURIComponent(tok)}`,
      });
      const body2 = /** @type {Record<string, unknown>} */ (await intro2.json());
      assert.equal(body2.active, false);

      // Proxied / tunnel requests to /oauth/introspect must be rejected
      const proxiedIntro = await fetch(`${base}/oauth/introspect`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': '203.0.113.10',
        },
        body: `token=${encodeURIComponent(tok)}`,
      });
      assert.equal(proxiedIntro.status, 403);

      // /oauth/revoke evicts matching _recentRefreshRotations entries and bumps _revocationEpoch
      const epochBefore = oauth._revocationEpoch;
      oauth._recentRefreshRotations.set('lmcp_rt_old_1', {
        clientId: 'client_test',
        response: {
          access_token: 'lmcp_at_new_1',
          refresh_token: 'lmcp_rt_new_1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'folder:read',
        },
        expiresAt: Date.now() + 30_000,
      });
      const revRotRes = await fetch(`${base}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'token=lmcp_at_new_1',
      });
      assert.equal(revRotRes.status, 200);
      assert.equal(oauth._recentRefreshRotations.has('lmcp_rt_old_1'), false);
      assert.equal(oauth._revocationEpoch, epochBefore + 1);

      // Consent HTML sets referrer-policy: no-referrer and /oauth/authorize/status accepts X-Consent-Secret header
      const reqId = 'req_wave1_test';
      const statusSecret = 'sec_wave1_test';
      oauth.pendingAuths.set(reqId, {
        requestId: reqId,
        userCode: 'ABC123',
        clientId: 'client_test',
        clientName: 'Test Client',
        redirectUri: 'http://127.0.0.1:9999/cb',
        state: 'st1',
        codeChallenge: 'a'.repeat(43),
        codeChallengeMethod: 'S256',
        requestedScopes: ['folder:read'],
        resource: null,
        status: 'pending',
        grantedScopes: [],
        authCode: null,
        statusSecret,
        csrfToken: 'csrf_1',
        expiresAt: Date.now() + 60_000,
        createdAt: new Date().toISOString(),
      });
      const statusHdrRes = await fetch(`${base}/oauth/authorize/status?request_id=${reqId}`, {
        headers: { 'X-Consent-Secret': statusSecret },
      });
      assert.equal(statusHdrRes.status, 200);
      assert.equal((await statusHdrRes.json()).status, 'pending');

      const statusQryRes = await fetch(`${base}/oauth/authorize/status?request_id=${reqId}&secret=${statusSecret}`);
      assert.equal(statusQryRes.status, 200);
      assert.equal((await statusQryRes.json()).status, 'pending');
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });

  it('enforces streaming 64 KiB cap and accepts IPv6 loopback redirect URI in CIMD', async () => {
    clearCimdCache();
    const url = 'https://app.example.com/oauth/ipv6-client.json';
    /** @type {typeof fetch} */
    const ipv6Fetch = async () =>
      new Response(
        JSON.stringify({
          client_id: url,
          redirect_uris: ['http://[::1]:54321/callback'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const doc = await fetchClientMetadataDocument(url, { fetchImpl: ipv6Fetch, now: 1000 });
    assert.deepEqual(doc.redirect_uris, ['http://[::1]:54321/callback']);

    clearCimdCache();
    const bigUrl = 'https://app.example.com/oauth/big-client.json';
    let cancelled = false;
    let pullCount = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(new Uint8Array(40 * 1024));
        if (pullCount > 5) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    /** @type {typeof fetch} */
    const bigFetch = async () => new Response(stream, { status: 200 });
    await assert.rejects(() => fetchClientMetadataDocument(bigUrl, { fetchImpl: bigFetch, now: 1000 }), /64 KiB/i);
    assert.equal(cancelled, true);
  });

  it('sets referrer-policy: no-referrer on consent HTML response', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-wave1-consent-'));
    const kr = new KeyringStore(path.join(dir, 'keys.json'));
    await kr.ensure();
    const oauth = new OAuthServer({
      oauthFile: path.join(dir, 'oauth.json'),
      keyring: kr,
      getAvailableScopes: () => ['folder:read'],
    });
    await oauth.load();
    oauth.clients.set('c_wave1', {
      clientId: 'c_wave1',
      clientName: 'Wave1 Client',
      redirectUris: ['http://127.0.0.1:9999/cb'],
      createdAt: new Date().toISOString(),
    });
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const handled = await oauth.handleRequest(req, res, url, { publicBaseUrl: null });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const authUrl = `${base}/oauth/authorize?response_type=code&client_id=c_wave1&redirect_uri=${encodeURIComponent(
        'http://127.0.0.1:9999/cb'
      )}&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256&scope=folder:read`;
      const res = await fetch(authUrl);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      const html = await res.text();
      assert.match(html, /X-Consent-Secret/);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });
});
