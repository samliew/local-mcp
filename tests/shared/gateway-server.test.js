// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';

test('GatewayServer routes /<service>/mcp and unified /mcp, rejects unknown routes, and does not strike on unauthenticated 401 probes', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-gw-'));
  /** @type {GatewayServer | null} */
  let gateway = null;
  try {
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    const { activeKey } = await keyring.ensure();
    const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
    const rateLimiter = new RateLimiter({ maxFailures: 2, windowMs: 60_000, lockoutMs: 60_000 });
    const registry = new ServiceRegistry();

    registry.register({
      id: 'folder',
      name: 'Local Folder',
      description: 'Test folder service',
      routePrefix: '/folder',
      dashboardPath: '/folder',
      scopes: ['folder:read', 'folder:write'],
      start: async () => {},
      stop: async () => {},
      quickRestart: async () => {},
      fullRestart: async () => {},
      getStatus: () => ({
        id: 'folder',
        name: 'Local Folder',
        enabled: true,
        state: 'running',
        port: null,
        routePrefix: '/folder',
        dashboardPath: '/folder',
        trayEnabled: true,
      }),
      handleMcpRequest: async (_req, res, subPath, authContext) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, subPath, method: authContext.method }));
      },
    });

    gateway = new GatewayServer({
      port: 0,
      registry,
      keyring,
      oauth,
      rateLimiter,
      getPublicBaseUrl: () => 'https://sam-pc.pigeon-adelie.ts.net',
    });
    const port = await gateway.start();
    const base = `http://127.0.0.1:${port}`;

    // Unknown root routes must fail closed (404), while unauthenticated /mcp returns 401 for OAuth discovery
    const unknownRes = await fetch(`${base}/unknown/mcp`);
    assert.equal(unknownRes.status, 404);
    const bareRes = await fetch(`${base}/mcp`);
    assert.equal(bareRes.status, 401);

    // Unauthenticated probe -> 401 + WWW-Authenticate, NO brute-force strike even after 3 probes
    for (let i = 0; i < 3; i++) {
      const probeRes = await fetch(`${base}/folder/mcp`);
      assert.equal(probeRes.status, 401);
      assert.match(
        probeRes.headers.get('www-authenticate') || '',
        /resource_metadata="https:\/\/sam-pc\.pigeon-adelie\.ts\.net\/\.well-known\/oauth-protected-resource\/folder\/mcp"/
      );
    }

    // Valid path-token auth succeeds
    const okRes = await fetch(`${base}/folder/mcp/${activeKey.secret}`);
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.ok, true);
    assert.equal(okData.subPath, '/mcp');
    assert.equal(okData.method, 'token');

    // Invalid token triggers lockout after 2 strikes
    const bad1 = await fetch(`${base}/folder/mcp/invalid_token_1234567890`);
    assert.equal(bad1.status, 403);
    const bad2 = await fetch(`${base}/folder/mcp/invalid_token_1234567890`);
    assert.equal(bad2.status, 403);
    const locked = await fetch(`${base}/folder/mcp/${activeKey.secret}`);
    assert.equal(locked.status, 429);
  } finally {
    if (gateway) await gateway.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('GatewayServer strips external x-lmcp-* headers, handles OPTIONS/malformed URLs/pause, and enforces scopes without strike', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-gw-sec-'));
  /** @type {GatewayServer | null} */
  let gateway = null;
  try {
    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const browserOnly = await keyring.createKey({
      name: 'Browser Only',
      allowedServices: ['browser'],
      allowedScopes: ['browser:read'],
    });
    const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
    const rateLimiter = new RateLimiter({ maxFailures: 2, windowMs: 60_000, lockoutMs: 60_000 });
    const registry = new ServiceRegistry();
    let paused = false;

    /** @type {Record<string, string | string[] | undefined>} */
    let capturedHeaders = {};
    registry.register({
      id: 'folder',
      name: 'Local Folder',
      description: 'Test folder service',
      routePrefix: '/folder',
      dashboardPath: '/folder',
      scopes: ['folder:read', 'folder:write'],
      start: async () => {},
      stop: async () => {},
      quickRestart: async () => {},
      fullRestart: async () => {},
      getStatus: () => ({
        id: 'folder',
        name: 'Local Folder',
        enabled: true,
        state: 'running',
        port: null,
        routePrefix: '/folder',
        dashboardPath: '/folder',
        trayEnabled: true,
      }),
      handleMcpRequest: async (req, res) => {
        capturedHeaders = { ...req.headers };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      },
    });

    gateway = new GatewayServer({
      port: 0,
      registry,
      keyring,
      oauth,
      rateLimiter,
      getPublicBaseUrl: () => 'https://sam-pc.pigeon-adelie.ts.net',
      isPaused: () => paused,
    });
    const port = await gateway.start();
    const base = `http://127.0.0.1:${port}`;

    // OPTIONS CORS preflight returns 204
    const optRes = await fetch(`${base}/folder/mcp`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);

    // Malformed percent encoding returns 400
    const badPct = await fetch(`${base}/folder/mcp/%ZZ`);
    assert.equal(badPct.status, 400);

    // Wrong-service keyring key returns 403 insufficient_scope WITHOUT brute-force strike
    for (let i = 0; i < 4; i++) {
      const scopeDenied = await fetch(`${base}/folder/mcp/${browserOnly.secret}`);
      assert.equal(scopeDenied.status, 403);
    }

    // External x-lmcp-* headers are stripped before reaching backend
    const activeSecret = keyring.getActiveSecret();
    const okRes = await fetch(`${base}/folder/mcp`, {
      headers: {
        authorization: `Bearer ${activeSecret}`,
        'x-lmcp-read-only': '0',
        'x-lmcp-auth-method': 'spoofed',
      },
    });
    assert.equal(okRes.status, 200);
    assert.equal(capturedHeaders['x-lmcp-auth-method'], undefined);
    assert.equal(capturedHeaders['x-lmcp-read-only'], undefined);

    // Global pause returns 503
    paused = true;
    const pausedRes = await fetch(`${base}/folder/mcp`, {
      headers: { authorization: `Bearer ${activeSecret}` },
    });
    assert.equal(pausedRes.status, 503);
    paused = false;

    // Per-service OAuth discovery, CORS preflight, SSE WWW-Authenticate, and 403 resource_metadata
    const sseProbe = await fetch(`${base}/folder/sse`);
    assert.equal(sseProbe.status, 401);
    assert.match(
      sseProbe.headers.get('www-authenticate') || '',
      /resource_metadata="https:\/\/sam-pc\.pigeon-adelie\.ts\.net\/\.well-known\/oauth-protected-resource\/folder\/sse"/
    );

    const svcAsRes = await fetch(`${base}/folder/.well-known/oauth-authorization-server`);
    assert.equal(svcAsRes.status, 200);
    const svcAs = await svcAsRes.json();
    assert.equal(svcAs.issuer, 'https://sam-pc.pigeon-adelie.ts.net/folder');
    assert.equal(svcAs.registration_endpoint, 'https://sam-pc.pigeon-adelie.ts.net/folder/oauth/register');

    const svcTokenOpt = await fetch(`${base}/folder/oauth/token`, { method: 'OPTIONS' });
    assert.equal(svcTokenOpt.status, 204);
    assert.equal(svcTokenOpt.headers.get('access-control-allow-origin'), null);

    const svcRegRes = await fetch(`${base}/folder/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Gateway Folder Client',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      }),
    });
    assert.equal(svcRegRes.status, 201);

    const browserOAuthTok = await oauth._issueTokenPair('lmcp_client_test', ['browser:read'], null);
    const wrongOAuthScope = await fetch(`${base}/folder/mcp`, {
      headers: { authorization: `Bearer ${browserOAuthTok.access_token}` },
    });
    assert.equal(wrongOAuthScope.status, 403);
    assert.match(
      wrongOAuthScope.headers.get('www-authenticate') || '',
      /resource_metadata="https:\/\/sam-pc\.pigeon-adelie\.ts\.net\/\.well-known\/oauth-protected-resource\/folder\/mcp"/
    );
  } finally {
    if (gateway) await gateway.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
