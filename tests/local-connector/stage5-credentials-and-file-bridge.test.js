// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { pinnedFetchStream } from '../../src/shared/ssrf-guard.js';
import { normalizeAllowedTokenOrigin, originMatchesTokenPattern } from '../../src/local-connector/credential-store.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Starts a local HTTP server for Stage 5 integration tests.
 *
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void} handler
 * @returns {Promise<{ server: http.Server, port: number, origin: string, close: () => Promise<void> }>}
 */
async function startMockServer(handler) {
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => handler(req, res, Buffer.concat(chunks)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    server,
    port: addr.port,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

describe('Stage 5: Shared Credential Profiles & Streaming File Bridge', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let mountDir;
  /** @type {string} */
  let outsideDir;
  /** @type {SettingsStore} */
  let settingsStore;
  /** @type {MountManager} */
  let mounts;
  /** @type {LocalConnectorService} */
  let service;
  /** @type {{ server: http.Server, port: number, origin: string, close: () => Promise<void> }} */
  let apiServer;

  let oauthTokenMints = 0;
  let lastAuthHeader = '';
  /** @type {Buffer} */
  let lastUploadBody = Buffer.alloc(0);
  let lastUploadHeaders = /** @type {http.IncomingHttpHeaders} */ ({});
  let folderReadOnly = false;
  /** @param {string} name @param {Record<string, unknown>} args @param {any} ctx @returns {Promise<any>} */
  const callTool = (name, args, ctx) => service.callTool(name, args, ctx);
  const globalReadOnly = false;

  before(async () => {
    tmpDir = await createTempDir('stage5-connector-');
    mountDir = path.join(tmpDir, 'mount');
    outsideDir = path.join(tmpDir, 'outside');
    await fs.mkdir(mountDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await fs.writeFile(path.join(mountDir, 'sample.txt'), 'hello streaming world\n', 'utf8');
    await fs.writeFile(path.join(mountDir, '.env'), 'TOP_SECRET=should_never_upload\n', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'escape.txt'), 'outside mount secret\n', 'utf8');
    try {
      await fs.symlink(path.join(outsideDir, 'escape.txt'), path.join(mountDir, 'link-out.txt'));
    } catch {
      // Symlinks may require elevated privileges on some Windows setups.
    }

    apiServer = await startMockServer((req, res, body) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/oauth/token') {
        oauthTokenMints += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `shared_tok_${oauthTokenMints}_secret_val`,
            refresh_token: `shared_ref_${oauthTokenMints}`,
            expires_in: 3600,
          })
        );
        return;
      }
      if (url.pathname === '/api/ping') {
        lastAuthHeader = String(req.headers.authorization || '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echoed: lastAuthHeader }));
        return;
      }
      if (url.pathname === '/api/upload') {
        lastAuthHeader = String(req.headers.authorization || '');
        lastUploadHeaders = req.headers;
        lastUploadBody = body;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ uploaded: true, receivedBytes: body.length }));
        return;
      }
      if (url.pathname === '/api/download') {
        const payload = Buffer.from('downloaded-binary-payload-0123456789', 'utf8');
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payload.length),
        });
        res.end(payload);
        return;
      }
      if (url.pathname === '/api/download-huge') {
        const payload = Buffer.alloc(64 * 1024, 0x41);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payload.length),
        });
        res.end(payload);
        return;
      }
      if (url.pathname === '/api/download-fail') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('upstream error');
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    settingsStore = new SettingsStore(path.join(tmpDir, 'cfg'));
    await settingsStore.load();
    mounts = new MountManager();
    mounts.addMount(mountDir, { readOnly: false });

    service = new LocalConnectorService({
      enabled: true,
      settingsStore,
      getConnectorSettings: () => settingsStore.getReadOnly().services.connector,
      getBlockedLocalPorts: () => [8931, 8932, 8933, 4430],
      getDashboardUrl: () => 'http://127.0.0.1:8932',
      isGlobalReadOnly: () => globalReadOnly,
      folderMountResolver: {
        resolvePath: (input) => mounts.resolvePath(input),
        isFolderReadOnly: () => folderReadOnly || globalReadOnly,
        isSecretGuardEnabled: () => true,
      },
    });
  });

  after(async () => {
    await apiServer.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('creates shared credential profile, enforces allowedTokenOrigins, shares single-flight OAuth token, and blocks delete while in use', async () => {
    const profile = await service.upsertCredentialProfile({
      id: 'shared-oauth',
      name: 'Shared OAuth Profile',
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'client_credentials',
          tokenUrl: `${apiServer.origin}/oauth/token`,
          clientId: 'cid-shared',
          scopes: ['read'],
        },
      },
      allowedTokenOrigins: [apiServer.origin],
    });
    assert.equal(profile.id, 'shared-oauth');
    await service.setCredentialProfileSecrets('shared-oauth', { clientSecret: 'super-secret-client-xyz' });

    // Wildcard allowedTokenOrigins rejects custom ports (matching Stage 2 validateAllowedOrigin)
    assert.equal(normalizeAllowedTokenOrigin('https://*.googleapis.com'), 'https://*.googleapis.com');
    assert.equal(originMatchesTokenPattern('https://storage.googleapis.com', 'https://*.googleapis.com'), true);
    assert.equal(originMatchesTokenPattern('https://storage.googleapis.com:8443', 'https://*.googleapis.com'), false);
    assert.throws(() => normalizeAllowedTokenOrigin('https://*.googleapis.com:8443'), /Invalid allowedTokenOrigins/i);

    // Reject connection whose baseUrl is outside allowedTokenOrigins
    await assert.rejects(
      () =>
        service.getConnectionStore().upsert(
          {
            id: 'bad-origin-conn',
            name: 'Bad Origin',
            kind: 'rest',
            baseUrl: 'https://evil.example.com',
            credentialId: 'shared-oauth',
            requireApproval: 'off',
          },
          { allowSecrets: false }
        ),
      /not permitted by credential profile/i
    );

    // Two isolated connections sharing the same credential profile
    await service.getConnectionStore().upsert(
      {
        id: 'svc-a',
        name: 'Service A',
        kind: 'rest',
        baseUrl: apiServer.origin,
        allowPrivate: true,
        credentialId: 'shared-oauth',
        requireApproval: 'off',
        httpCache: { enabled: true, ttlMs: 60_000 },
      },
      { allowSecrets: false }
    );
    await service.getConnectionStore().upsert(
      {
        id: 'svc-b',
        name: 'Service B',
        kind: 'rest',
        baseUrl: apiServer.origin,
        allowPrivate: true,
        credentialId: 'shared-oauth',
        requireApproval: 'off',
      },
      { allowSecrets: false }
    );

    // Concurrent requests across svc-a and svc-b share a single OAuth token mint
    oauthTokenMints = 0;
    const [r1, r2] = /** @type {[any, any]} */ (
      await Promise.all([
        service.callTool(
          'connection_call_api',
          { connection_id: 'svc-a', method: 'GET', path: '/api/ping' },
          { scopes: ['connector:write'] }
        ),
        service.callTool(
          'connection_call_api',
          { connection_id: 'svc-b', method: 'GET', path: '/api/ping' },
          { scopes: ['connector:write'] }
        ),
      ])
    );
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(oauthTokenMints, 1);
    // Secret scrubbing must redact the shared access token from echoed response
    assert.ok(!JSON.stringify(r1).includes('shared_tok_1_secret_val'));

    // Profile delete must be blocked while referenced by svc-a and svc-b
    await assert.rejects(
      () => service.deleteCredentialProfile('shared-oauth'),
      (/** @type {any} */ err) => {
        assert.equal(err.code, 'CREDENTIAL_IN_USE');
        assert.equal(err.statusCode, 409);
        assert.deepEqual(err.dependentIds.sort(), ['svc-a', 'svc-b']);
        return true;
      }
    );

    // Secret rotation invalidates HTTP cache and scrub list on referencing connections
    const cachedHit = await callTool(
      'connection_call_api',
      { connection_id: 'svc-a', method: 'GET', path: '/api/ping' },
      { scopes: ['connector:write'] }
    );
    assert.equal(cachedHit.cache, 'HIT');
    await service.setCredentialProfileSecrets('shared-oauth', { clientSecret: 'rotated-secret-999' });
    const postRotate = await callTool(
      'connection_call_api',
      { connection_id: 'svc-a', method: 'GET', path: '/api/ping' },
      { scopes: ['connector:write'] }
    );
    assert.equal(postRotate.cache, 'MISS');

    // Public list redacts secrets and includes dependentIds
    const listRes = await callTool('credentials_list', {}, { scopes: ['connector:read'] });
    assert.equal(listRes.count, 1);
    assert.equal(listRes.credentialProfiles[0].secretsConfigured.clientSecret, true);
    assert.equal('secrets' in listRes.credentialProfiles[0], false);
    assert.deepEqual(listRes.credentialProfiles[0].dependentIds.sort(), ['svc-a', 'svc-b']);
  });

  it('pinnedFetchStream blocks IMDS IP, blocked local ports, and enforces maxBytes', async () => {
    await assert.rejects(
      () =>
        pinnedFetchStream('http://169.254.169.254/latest/meta-data', { allowPrivate: true, blockMetadataIps: true }),
      /metadata/i
    );
    await assert.rejects(
      () =>
        pinnedFetchStream('http://127.0.0.1:8932/api/status', {
          allowPrivate: true,
          blockedLocalPorts: new Set([8931, 8932, 8933, 4430]),
        }),
      /internal port 8932/i
    );
    await assert.rejects(
      () => pinnedFetchStream(`${apiServer.origin}/api/download-huge`, { allowPrivate: true, maxBytes: 1024 }),
      /exceeded 1024 byte limit/i
    );
  });

  it('streams multipart and binary uploads and enforces dual scopes, Secret Guard, and symlink containment', async () => {
    // Missing folder:read scope must fail closed
    await assert.rejects(
      () =>
        service.callTool(
          'connection_upload_file',
          { connection_id: 'svc-a', path: '/api/upload', mount: 'mount', file_path: 'sample.txt', mode: 'binary' },
          { scopes: ['connector:write'] }
        ),
      /requires scopes \[connector:write, folder:read\]/i
    );

    // Secret Guard blocks .env
    await assert.rejects(
      () =>
        service.callTool(
          'connection_upload_file',
          { connection_id: 'svc-a', path: '/api/upload', mount: 'mount', file_path: '.env', mode: 'binary' },
          { scopes: ['connector:write', 'folder:read'] }
        ),
      /secret/i
    );

    // Symlink escape outside mount is blocked
    let hasSymlink = false;
    try {
      await fs.lstat(path.join(mountDir, 'link-out.txt'));
      hasSymlink = true;
    } catch {
      // ignore if symlink not created
    }
    if (hasSymlink) {
      await assert.rejects(
        () =>
          service.callTool(
            'connection_upload_file',
            { connection_id: 'svc-a', path: '/api/upload', mount: 'mount', file_path: 'link-out.txt', mode: 'binary' },
            { scopes: ['connector:write', 'folder:read'] }
          ),
        /outside|escape|mount/i
      );
    }

    // Binary streaming upload succeeds with exact Content-Length
    const binRes = await callTool(
      'connection_upload_file',
      { connection_id: 'svc-a', path: '/api/upload', mount: 'mount', file_path: 'sample.txt', mode: 'binary' },
      { scopes: ['connector:write', 'folder:read'] }
    );
    assert.equal(binRes.ok, true);
    assert.equal(binRes.status, 201);
    assert.equal(binRes.uploadedBytes, 22);
    assert.equal(lastUploadHeaders['content-length'], '22');
    assert.equal(lastUploadBody.toString('utf8'), 'hello streaming world\n');

    // Multipart streaming upload succeeds with boundary and file payload
    const mpRes = await callTool(
      'connection_upload_file',
      {
        connection_id: 'svc-a',
        path: '/api/upload',
        mount: 'mount',
        file_path: 'sample.txt',
        mode: 'multipart',
        field_name: 'document',
        extra_fields: { tag: 'v1' },
      },
      { scopes: ['connector:write', 'folder:read'] }
    );
    assert.equal(mpRes.ok, true);
    assert.match(String(lastUploadHeaders['content-type']), /^multipart\/form-data; boundary=/);
    assert.ok(lastUploadBody.toString('utf8').includes('hello streaming world\n'));
    assert.ok(lastUploadBody.toString('utf8').includes('name="tag"'));
  });

  it('streams atomic downloads with SHA-256, cleans up .part-* on failure/overflow, and enforces Read-Only & dual scopes', async () => {
    // Missing folder:write scope must fail closed
    await assert.rejects(
      () =>
        service.callTool(
          'connection_download_file',
          { connection_id: 'svc-a', path: '/api/download', mount: 'mount', file_path: 'out.bin' },
          { scopes: ['connector:read'] }
        ),
      /requires scopes \[connector:read, folder:write\]/i
    );

    // Folder Read-Only blocks downloads
    folderReadOnly = true;
    await assert.rejects(
      () =>
        service.callTool(
          'connection_download_file',
          { connection_id: 'svc-a', path: '/api/download', mount: 'mount', file_path: 'out.bin' },
          { scopes: ['connector:read', 'folder:write'] }
        ),
      /Read-Only Mode/i
    );
    folderReadOnly = false;

    // Secret Guard blocks writing .env
    await assert.rejects(
      () =>
        service.callTool(
          'connection_download_file',
          { connection_id: 'svc-a', path: '/api/download', mount: 'mount', file_path: '.env', overwrite: true },
          { scopes: ['connector:read', 'folder:write'] }
        ),
      /secret/i
    );

    // Successful atomic download returns metadata + exact SHA-256
    const dlRes = await callTool(
      'connection_download_file',
      { connection_id: 'svc-a', path: '/api/download', mount: 'mount', file_path: 'nested/out.bin' },
      { scopes: ['connector:read', 'folder:write'] }
    );
    const expectedPayload = Buffer.from('downloaded-binary-payload-0123456789', 'utf8');
    const expectedHash = crypto.createHash('sha256').update(expectedPayload).digest('hex');
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.bytes, expectedPayload.length);
    assert.equal(dlRes.sha256, expectedHash);
    assert.deepEqual(await fs.readFile(path.join(mountDir, 'nested/out.bin')), expectedPayload);

    // Default overwrite: false blocks overwriting existing file
    await assert.rejects(
      () =>
        service.callTool(
          'connection_download_file',
          { connection_id: 'svc-a', path: '/api/download', mount: 'mount', file_path: 'nested/out.bin' },
          { scopes: ['connector:read', 'folder:write'] }
        ),
      /already exists/i
    );

    // Overflow cleans up .part-* temp files
    await assert.rejects(
      () =>
        service.callTool(
          'connection_download_file',
          {
            connection_id: 'svc-a',
            path: '/api/download-huge',
            mount: 'mount',
            file_path: 'nested/huge.bin',
            max_download_bytes: 1024,
          },
          { scopes: ['connector:read', 'folder:write'] }
        ),
      /exceeded 1024 byte limit/i
    );
    const entries = await fs.readdir(path.join(mountDir, 'nested'));
    assert.equal(
      entries.some((f) => f.startsWith('.part-')),
      false
    );

    // Non-2xx returns ok: false without leaving .part-*
    const failRes = await callTool(
      'connection_download_file',
      { connection_id: 'svc-a', path: '/api/download-fail', mount: 'mount', file_path: 'nested/fail.bin' },
      { scopes: ['connector:read', 'folder:write'] }
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, 500);
  });
});
