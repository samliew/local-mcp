// @ts-check
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('GatewayServer + OAuth + REST + LocalFolderService loopback E2E', () => {
  it('routes authenticated OpenAPI spec and tool calls end-to-end and enforces OAuth allowedServices', async (t) => {
    const tmpDir = await createTempDir('lmcp-e2e-', t);
    const mountDir = await createTempDir('lmcp-e2e-mount-', t);
    await writeFile(path.join(mountDir, 'hello.txt'), 'hello-e2e\n', 'utf8');

    const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
    await keyring.ensure();
    const key = await keyring.createKey({ name: 'E2E Key', allowedServices: ['folder'] });

    const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
    await oauth.load();
    const rateLimiter = new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 });
    const registry = new ServiceRegistry();

    const folderSvc = new LocalFolderService({
      enabled: true,
      readOnly: true,
    });
    const mount = folderSvc.mounts.addMount(mountDir, { readOnly: true });
    await folderSvc.start();
    registry.register(folderSvc);

    const gateway = new GatewayServer({
      port: 0,
      registry,
      keyring,
      oauth,
      rateLimiter,
      getPublicBaseUrl: () => null,
      isOpenApiEnabled: (svcId) => svcId === 'folder',
      isPaused: () => false,
    });
    const port = await gateway.start();
    t.after(async () => {
      await gateway.stop();
      await folderSvc.stop();
      await oauth.flush();
      await keyring.flush();
    });

    const base = `http://127.0.0.1:${port}`;

    // 1. Unauthenticated OpenAPI request returns 401 with root resource_metadata
    const unauth = await fetch(`${base}/folder/openapi.json`);
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate') || '', /\/\.well-known\/oauth-protected-resource"/);

    // 2. Authenticated OpenAPI spec returns 200 with folder tools
    const specRes = await fetch(`${base}/folder/openapi.json`, {
      headers: { authorization: `Bearer ${key.secret}` },
    });
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths && Object.keys(spec.paths).length > 0);

    // 3. Authenticated REST tool call reads the mounted file end-to-end
    const callRes = await fetch(`${base}/folder/call`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'read_file',
        arguments: { mount: mount.name, path: 'hello.txt' },
      }),
    });
    assert.equal(callRes.status, 200);
    const callJson = await callRes.json();
    assert.equal(callJson.ok, true);
    assert.match(JSON.stringify(callJson.result), /hello-e2e/);

    // 4. OAuth token restricted to a different service is denied with 403
    const deniedTok = await oauth._issueTokenPair('lmcp_e2e_client', ['folder:read'], null, {
      allowedServices: ['db'],
    });
    const deniedRes = await fetch(`${base}/folder/openapi.json`, {
      headers: { authorization: `Bearer ${deniedTok.access_token}` },
    });
    assert.equal(deniedRes.status, 403);
  });
});
