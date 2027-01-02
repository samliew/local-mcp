// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { createTempDir } from '../helpers/test-utils.js';

test('GatewayServer routes /<service>/mcp and unified /mcp, rejects unknown routes, and does not strike on unauthenticated 401 probes', async (t) => {
  const tmpDir = await createTempDir('lmcp-gw-', t);
  /** @type {GatewayServer | null} */
  let gateway = null;
  /** @type {KeyringStore | null} */
  let keyring = null;
  /** @type {OAuthServer | null} */
  let oauthToFlush = null;
  try {
    keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    const { activeKey } = await keyring.ensure();
    const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
    oauthToFlush = oauth;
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

    // Unknown root routes and removed per-service MCP routes must fail closed (404), while unauthenticated /mcp returns 401 for OAuth discovery
    const unknownRes = await fetch(`${base}/unknown/mcp`);
    assert.equal(unknownRes.status, 404);
    const removedSvcRes = await fetch(`${base}/folder/mcp`);
    assert.equal(removedSvcRes.status, 404);
    const bareRes = await fetch(`${base}/mcp`);
    assert.equal(bareRes.status, 401);

    // Unauthenticated probe -> 401 + WWW-Authenticate, NO brute-force strike even after 3 probes
    for (let i = 0; i < 3; i++) {
      const probeRes = await fetch(`${base}/mcp`);
      assert.equal(probeRes.status, 401);
      assert.match(
        probeRes.headers.get('www-authenticate') || '',
        /resource_metadata="https:\/\/sam-pc\.pigeon-adelie\.ts\.net\/\.well-known\/oauth-protected-resource\/mcp"/
      );
    }

    // Valid path-token auth succeeds on unified /mcp
    const okRes = await fetch(`${base}/mcp/${activeKey.secret}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.ok(Array.isArray(okData.result?.tools));

    // Invalid token triggers lockout after 2 strikes
    const bad1 = await fetch(`${base}/mcp/invalid_token_1234567890`);
    assert.equal(bad1.status, 403);
    const bad2 = await fetch(`${base}/mcp/invalid_token_1234567890`);
    assert.equal(bad2.status, 403);
    const locked = await fetch(`${base}/mcp/${activeKey.secret}`);
    assert.equal(locked.status, 429);

    // Security headers present on 401, 404, and 429 responses
    assert.equal(bareRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(bareRes.headers.get('cache-control'), 'no-store');
    assert.equal(unknownRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(locked.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(locked.headers.get('cache-control'), 'no-store');
  } finally {
    if (gateway) await gateway.stop();
    if (oauthToFlush) await oauthToFlush.flush();
    if (keyring) await keyring.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('GatewayServer strips external x-lmcp-* headers, handles OPTIONS/malformed URLs/pause, and enforces scopes without strike', async (t) => {
  const tmpDir = await createTempDir('lmcp-gw-sec-', t);
  /** @type {GatewayServer | null} */
  let gateway = null;
  /** @type {KeyringStore | null} */
  let keyring = null;
  /** @type {OAuthServer | null} */
  let oauthToFlush = null;
  try {
    keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const browserOnly = await keyring.createKey({
      name: 'Browser Only',
      allowedServices: ['browser'],
      allowedScopes: ['browser:read'],
    });
    const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
    oauthToFlush = oauth;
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
      isOpenApiEnabled: (svcId) => svcId === 'folder',
      isPaused: () => paused,
    });
    const port = await gateway.start();
    const base = `http://127.0.0.1:${port}`;

    // OPTIONS CORS preflight returns 204
    const optRes = await fetch(`${base}/mcp`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);

    // Malformed percent encoding returns 400
    const badPct = await fetch(`${base}/mcp/%ZZ`);
    assert.equal(badPct.status, 400);

    // Per-service /<service>/mcp routes are removed (404).
    assert.equal((await fetch(`${base}/folder/mcp/${browserOnly.secret}`)).status, 404);

    // External x-lmcp-* headers are stripped before reaching backend
    const activeSecret = keyring.getActiveSecret();
    const okRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${activeSecret}`,
        'content-type': 'application/json',
        'x-lmcp-read-only': '0',
        'x-lmcp-auth-method': 'spoofed',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(capturedHeaders['x-lmcp-auth-method'], undefined);
    assert.equal(capturedHeaders['x-lmcp-read-only'], undefined);

    // Global pause returns 503
    paused = true;
    const pausedRes = await fetch(`${base}/mcp`, {
      headers: { authorization: `Bearer ${activeSecret}` },
    });
    assert.equal(pausedRes.status, 503);
    paused = false;

    // Root OAuth discovery, CORS preflight, and SSE WWW-Authenticate
    const sseProbe = await fetch(`${base}/sse`);
    assert.equal(sseProbe.status, 401);
    assert.match(
      sseProbe.headers.get('www-authenticate') || '',
      /resource_metadata="https:\/\/sam-pc\.pigeon-adelie\.ts\.net\/\.well-known\/oauth-protected-resource\/sse"/
    );

    // Per-service OAuth routes return 404
    assert.equal((await fetch(`${base}/folder/.well-known/oauth-authorization-server`)).status, 404);
    assert.equal((await fetch(`${base}/folder/oauth/register`, { method: 'POST' })).status, 404);

    const rootAsRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(rootAsRes.status, 200);
    const rootAs = await rootAsRes.json();
    assert.equal(rootAs.issuer, 'https://sam-pc.pigeon-adelie.ts.net');
    assert.equal(rootAs.registration_endpoint, 'https://sam-pc.pigeon-adelie.ts.net/oauth/register');

    const rootTokenOpt = await fetch(`${base}/oauth/token`, { method: 'OPTIONS' });
    assert.equal(rootTokenOpt.status, 204);
    assert.equal(rootTokenOpt.headers.get('access-control-allow-origin'), null);

    const rootRegisterOpt = await fetch(`${base}/oauth/register`, { method: 'OPTIONS' });
    assert.equal(rootRegisterOpt.status, 204);
    assert.equal(rootRegisterOpt.headers.get('access-control-allow-origin'), null);

    const rootRegRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Gateway Unified Client',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      }),
    });
    assert.equal(rootRegRes.status, 201);

    // OAuth token missing required scope returns 403 on unified /mcp
    const noScopeTok = await oauth._issueTokenPair('lmcp_client_test', ['other:read'], null);
    const wrongOAuthScope = await fetch(`${base}/mcp`, {
      headers: { authorization: `Bearer ${noScopeTok.access_token}` },
    });
    assert.equal(wrongOAuthScope.status, 403);
    assert.match(
      wrongOAuthScope.headers.get('www-authenticate') || '',
      /resource_metadata="https:\/\/sam-pc\.pigeon-adelie\.ts\.net\/\.well-known\/oauth-protected-resource\/mcp"/
    );

    // OAuth token with allowedServices restriction returns 403 when none of the target plugins match
    const restrictedOAuthTok = await oauth._issueTokenPair('lmcp_client_test', ['folder:read', 'browser:read'], null, {
      allowedServices: ['nonexistent-service'],
    });
    const deniedSvcRes = await fetch(`${base}/mcp`, {
      headers: { authorization: `Bearer ${restrictedOAuthTok.access_token}` },
    });
    assert.equal(deniedSvcRes.status, 403);
    assert.match((await deniedSvcRes.json()).error, /not authorized/i);

    // REST/OpenAPI 401 advertises root /.well-known/oauth-protected-resource (never duplicating serviceId)
    const rest401 = await fetch(`${base}/folder/openapi.json`);
    assert.equal(rest401.status, 401);
    assert.match(
      rest401.headers.get('www-authenticate') || '',
      /resource_metadata="https:\/\/sam-pc\.pigeon-adelie\.ts\.net\/\.well-known\/oauth-protected-resource"/
    );

    // GatewayServer sets 300s keepAliveTimeout / 305s headersTimeout and exposes Mcp-Protocol-Version on CORS
    assert.equal(gateway._server?.keepAliveTimeout, 300_000);
    assert.equal(gateway._server?.headersTimeout, 305_000);
    assert.equal(gateway.getUnifiedMcp().toolsPageSize, 500);
    const corsRes = await fetch(`${base}/mcp`, { method: 'OPTIONS' });
    assert.equal(corsRes.status, 204);
    assert.match(corsRes.headers.get('access-control-allow-headers') || '', /Mcp-Protocol-Version/);
    assert.match(corsRes.headers.get('access-control-expose-headers') || '', /Mcp-Session-Id/);
  } finally {
    if (gateway) await gateway.stop();
    if (oauthToFlush) await oauthToFlush.flush();
    if (keyring) await keyring.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('H9: GatewayServer enforces per-key rateLimitPerMin (429 + Retry-After) and calls recordUsage()', async () => {
  const tmpDir = await createTempDir('lmcp-gw-rl-');
  const keysFile = path.join(tmpDir, 'keys.json');
  const keyring = new KeyringStore(keysFile);
  await keyring.ensure();
  const limitedKey = await keyring.createKey({
    name: 'tight-limit',
    allowedServices: ['folder'],
    rateLimitPerMin: 2,
  });

  const registry = new ServiceRegistry();
  registry.register(
    /** @type {any} */ ({
      id: 'folder',
      enabled: true,
      routePrefix: '/folder',
      scopes: ['folder:read'],
      getStatus: () => ({ id: 'folder', name: 'Folder', enabled: true, state: 'running', toolCount: 0 }),
      handleMcpRequest: async (/** @type {any} */ _req, /** @type {any} */ res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
      },
      _dispatchRpc: async (/** @type {any} */ rpc) => ({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } }),
    })
  );

  const oauth = new OAuthServer({
    oauthFile: path.join(tmpDir, 'oauth.json'),
    keyring,
    getAvailableScopes: () => ['folder:read'],
  });
  const gateway = new GatewayServer({
    port: 0,
    registry,
    keyring,
    oauth,
    rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 }),
  });

  try {
    const port = await gateway.start();
    const base = `http://127.0.0.1:${port}`;
    const post = () =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${limitedKey.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });

    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 200);
    const blocked = await post();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '60');

    const stored = keyring.keys.find((k) => k.id === limitedKey.id);
    assert.ok(stored?.usage);
    assert.equal(stored.usage.rateLimited, 1);
    assert.equal(stored.usage.requests >= 3, true);
  } finally {
    await gateway.stop();
    await oauth.flush();
    await keyring.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
