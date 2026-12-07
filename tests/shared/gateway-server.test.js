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

test('GatewayServer routes /<service>/mcp, rejects bare /mcp, and does not strike on unauthenticated 401 probes', async () => {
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

    // Bare /mcp must fail closed (404)
    const bareRes = await fetch(`${base}/mcp`);
    assert.equal(bareRes.status, 404);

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
