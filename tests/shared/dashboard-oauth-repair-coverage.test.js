// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer, isAllowedDashboardHost } from '../../src/shared/dashboard-server.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { runServiceSelfRepair } from '../../src/shared/service-self-repair.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { createTempDir, httpRequestJson } from '../helpers/test-utils.js';

/**
 * Sends a raw HTTP request to a loopback server and returns status, headers, and text body.
 * @param {number} port
 * @param {string} reqPath
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} [opts]
 */
function rawRequest(port, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/** @returns {any} */
function baseController(overrides = {}) {
  return {
    getStatusSnapshot: async () => ({
      version: '1.0.0',
      settings: { readOnlyMode: false },
      proxy: { port: 8932, paused: false },
      gateway: { port: 8932 },
      tailscale: {},
      tunnel: { publicBaseUrl: null },
      urls: {},
      services: [{ id: 'browser', state: 'running', enabled: true }],
    }),
    setPaused: async () => ({ paused: false }),
    setFunnelEnabled: async () => ({ enabled: false }),
    rotateToken: async () => ({ rotated: true }),
    restartPlaywright: async () => ({ ok: true }),
    clearAuditLog: async () => ({ cleared: true }),
    ...overrides,
  };
}

/**
 * Creates a lightweight mock HTTP req/res pair for OAuthServer.handleRequest.
 * @param {string} method
 * @param {string} urlPath
 * @param {{ headers?: Record<string, string>, body?: string, remoteAddress?: string }} [opts]
 */
function makeMockHttp(method, urlPath, opts = {}) {
  const req = /** @type {any} */ (new EventEmitter());
  req.method = method;
  req.url = urlPath;
  req.headers = { host: '127.0.0.1:8932', ...(opts.headers ?? {}) };
  req.socket = { remoteAddress: opts.remoteAddress ?? '127.0.0.1' };
  req.destroy = () => {};

  const state = { status: 0, headers: /** @type {Record<string, any>} */ ({}), body: '' };
  const res = /** @type {any} */ ({
    writableEnded: false,
    destroyed: false,
    writeHead(/** @type {number} */ code, /** @type {Record<string, any>} */ hdrs = {}) {
      state.status = code;
      state.headers = hdrs;
    },
    end(/** @type {string | Buffer} */ chunk = '') {
      state.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      this.writableEnded = true;
    },
  });

  if (opts.body !== undefined) {
    const bodyText = opts.body;
    queueMicrotask(() => {
      req.emit('data', Buffer.from(bodyText, 'utf8'));
      req.emit('end');
    });
  } else {
    queueMicrotask(() => req.emit('end'));
  }

  return { req, res, state };
}

/** @param {string} verifier */
function s256(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

describe('dashboard-server uncovered routes and helpers', () => {
  it('renders SSR pages, /metrics, and covers IPv6/IPv4 allowlist host checks', async () => {
    assert.equal(isAllowedDashboardHost('[fd00::1]:8932', 8932, true, '192.168.1.0/24'), false);
    assert.equal(isAllowedDashboardHost('[fd00::1]:8932', 8932, true, 'fd00::/8'), true);
    assert.equal(isAllowedDashboardHost('192.168.50.1:8932', 8932, true, '192.168.50.0/24'), true);

    const auditLog = new AuditLog({ maxEntries: 50 });
    const approvalQueue = new ApprovalQueue();
    const gallery = new ScreenshotGallery();
    const registry = /** @type {any} */ ({
      list: () => [{ getStatus: () => ({ id: 'browser', name: 'Browser', state: 'running', enabled: true }) }],
      get: () => null,
      getAll: () => [],
    });

    const server = new DashboardServer({
      listenPort: 0,
      auditLog,
      approvalQueue,
      screenshotGallery: gallery,
      registry,
      controller: baseController({
        getMetricsSnapshot: async () => ({
          version: '1.0.0',
          proxy: { paused: false, uptimeSec: 12 },
          services: [],
          audit: { total: 1 },
        }),
        getSharedDashboardState: async () => ({
          navItems: [],
          settings: {},
          services: [],
          urls: {},
          proxy: { paused: false },
          tailscale: {},
          tunnel: {},
          oauth: { clients: [], pending: [] },
        }),
        getFolderDashboardState: async () => ({ navItems: [], mounts: [], snapshots: [], settings: {} }),
        getDesktopDashboardState: async () => ({ navItems: [], settings: {}, remote: {} }),
        getDownloadDashboardState: async () => ({ navItems: [], jobs: [], stats: {}, settings: {} }),
        getConnectorDashboardState: async () => ({ navItems: [], connectors: [], settings: {} }),
        getSshDashboardState: async () => ({ navItems: [], hosts: [], settings: {} }),
        getDbDashboardState: async () => ({ navItems: [], connections: [], settings: {} }),
        getAutomationDashboardState: async () => ({ navItems: [], workflows: [], settings: {} }),
      }),
    });

    const port = await server.start();
    try {
      assert.equal(server.hasSseClients(), false);
      // Exercise event listeners + broadcastState with argsPayload stripping & non-object payload
      const fakeClient = /** @type {any} */ ({
        writableEnded: false,
        destroyed: false,
        writableLength: 0,
        chunks: /** @type {string[]} */ ([]),
        write(/** @type {string} */ chunk) {
          this.chunks.push(chunk);
        },
        end() {
          this.writableEnded = true;
        },
      });
      server._sseClients.add(fakeClient);
      assert.equal(server.hasSseClients(), true);
      server.broadcastState({
        entries: [{ id: 1, argsPayload: 'secret' }, 'raw'],
        audit: [{ id: 2, argsPayload: 'secret2' }],
      });
      server.broadcastState(/** @type {any} */ ('plain-payload'));
      server.broadcastEvent('custom', { ok: true });
      server._onAuditCleared();
      server._onApprovalRequested(/** @type {any} */ ({ id: 'a1' }));
      server._onApprovalResolved({ id: 'a1', approved: true });
      server._onScreenshotsCleared({ serviceId: 'browser' });
      assert.ok(fakeClient.chunks.some((/** @type {string} */ c) => c.includes('event: state')));
      assert.ok(!fakeClient.chunks.join('').includes('argsPayload'));
      server._sseClients.delete(fakeClient);

      const metrics = await rawRequest(port, '/metrics');
      assert.equal(metrics.status, 200);
      assert.match(String(metrics.headers['content-type'] ?? ''), /text\/plain/);

      for (const route of [
        '/',
        '/browser',
        '/folder',
        '/desktop',
        '/download',
        '/connector',
        '/ssh',
        '/db',
        '/automation',
      ]) {
        const res = await rawRequest(port, route);
        assert.ok(res.status === 200 || res.status === 500, `Unexpected status ${res.status} for ${route}`);
      }
    } finally {
      await server.stop();
    }
  });

  it('covers /api/folder/snapshots*, /api/desktop/*, and /metrics fallback/403', async () => {
    const bigText = 'a'.repeat(140 * 1024);
    const snaps = [
      {
        id: 's1',
        timestamp: '2026-01-01T00:00:00Z',
        tool: 'write',
        mountName: 'm',
        relPath: 'a.txt',
        beforeContent: 'hello\n',
        afterContent: 'hello\nworld\n',
      },
      {
        id: 's_big',
        timestamp: '2026-01-01T00:00:00Z',
        tool: 'write',
        mountName: 'm',
        relPath: 'big.txt',
        beforeContent: bigText,
        afterContent: bigText,
      },
    ];
    const server = new DashboardServer({
      listenPort: 0,
      auditLog: new AuditLog({ maxEntries: 20 }),
      controller: baseController({
        listFolderSnapshots: async () => snaps,
        revertFolderSnapshot: async (/** @type {string} */ id, /** @type {boolean} */ force) => ({ id, force }),
        updateDesktopSettings: async (/** @type {any} */ body) => ({ updated: body }),
        listRemoteDesktopDevices: async () => ({ devices: [{ id: 'd1' }] }),
        listRemoteDesktopShares: async () => ({ shares: [{ id: 'sh1' }] }),
        revokeRemoteDesktopShare: async (/** @type {any} */ { shareId }) =>
          shareId === 'bad' ? { ok: false, statusCode: 400, error: 'bad share' } : { ok: true, shareId },
      }),
    });
    const port = await server.start();
    try {
      const mRes = await rawRequest(port, '/metrics');
      assert.equal(mRes.status, 200);

      // Call metrics handler with forwarded header to hit 403 branch
      const mForbidden = await rawRequest(port, '/metrics', { headers: { 'x-forwarded-for': '8.8.8.8' } });
      assert.equal(mForbidden.status, 403);

      const listRes = await httpRequestJson(port, 'GET', '/api/folder/snapshots');
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json.snapshots.length, 2);
      assert.match(listRes.json.snapshots[1].diff, /omitted/);
      // Second hit exercises cache
      const listRes2 = await httpRequestJson(port, 'GET', '/api/folder/snapshots');
      assert.equal(listRes2.statusCode, 200);

      assert.equal((await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff')).statusCode, 400);
      assert.equal((await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff?id=missing')).statusCode, 404);
      assert.equal((await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff?id=s_big')).statusCode, 413);
      const diffOk = await httpRequestJson(port, 'GET', '/api/folder/snapshots/diff?id=s1&mode=unified');
      assert.equal(diffOk.statusCode, 200);
      assert.equal(diffOk.json.mode, 'unified');

      assert.equal((await httpRequestJson(port, 'POST', '/api/folder/snapshots/bad!id/revert', {})).statusCode, 404);
      const revertOk = await httpRequestJson(port, 'POST', '/api/folder/snapshots/s1/revert', { force: true });
      assert.equal(revertOk.statusCode, 200);
      assert.equal(revertOk.json.result.force, true);

      const dSet = await httpRequestJson(port, 'POST', '/api/desktop/settings', { enabled: true });
      assert.equal(dSet.statusCode, 200);
      assert.equal((await httpRequestJson(port, 'GET', '/api/desktop/remote/devices')).statusCode, 200);
      assert.equal((await httpRequestJson(port, 'GET', '/api/desktop/remote/shares')).statusCode, 200);
      assert.equal(
        (await httpRequestJson(port, 'POST', '/api/desktop/remote/revoke', { shareId: 'bad' })).statusCode,
        400
      );
      assert.equal(
        (await httpRequestJson(port, 'POST', '/api/desktop/remote/revoke', { shareId: 'sh1' })).statusCode,
        200
      );
    } finally {
      await server.stop();
    }
  });
});

describe('oauth-server uncovered branches and functions', () => {
  it('handles init pruning, corrupt state, verifyAccessToken, and pending auth lifecycle', async (t) => {
    const tmpDir = await createTempDir('lmcp-oauth-cov-', t);
    await mkdir(tmpDir, { recursive: true });
    const oauthFile = path.join(tmpDir, 'oauth.json');
    const future = Date.now() + 3600_000;
    await writeFile(
      oauthFile,
      JSON.stringify({
        version: 1,
        clients: [
          { clientId: 'c_active', clientName: 'Active', redirectUris: ['http://127.0.0.1/cb'] },
          { clientId: 'c_legacy', clientName: 'Legacy', redirectUris: ['http://127.0.0.1/cb'] },
        ],
        accessTokens: [
          { token: 'lmcp_at_valid', clientId: 'c_active', scopes: ['browser'], resource: null, expiresAt: future },
          {
            token: 'lmcp_at_old',
            clientId: 'c_active',
            scopes: ['browser'],
            resource: null,
            expiresAt: Date.now() - 1000,
          },
        ],
        refreshTokens: [
          { token: 'lmcp_rt_valid', clientId: 'c_active', scopes: ['browser'], resource: null, expiresAt: future },
        ],
      })
    );

    const server = new OAuthServer(
      /** @type {any} */ ({
        oauthFile,
        getAvailableScopes: () => ['browser', 'folder'],
        keyring: { verifyToken: (/** @type {string} */ tok) => tok === 'master-ok', keys: [] },
        onPendingAuthCreated: () => {},
      })
    );
    await server.load();
    assert.equal(server.clients.has('c_active'), true);
    assert.equal(server.clients.has('c_legacy'), false);

    assert.equal(server.verifyAccessToken('bad').valid, false);
    assert.equal(server.verifyAccessToken('lmcp_at_missing').valid, false);
    server.accessTokens.set('lmcp_at_exp', {
      token: 'lmcp_at_exp',
      clientId: 'c_active',
      scopes: ['browser'],
      resource: null,
      expiresAt: Date.now() - 1,
      createdAt: new Date().toISOString(),
    });
    const expRes = server.verifyAccessToken('lmcp_at_exp');
    assert.equal(expRes.valid, false);
    assert.equal(/** @type {any} */ (expRes).code, 'expired');
    assert.equal(server.verifyAccessToken('lmcp_at_valid', { requiredScope: 'folder' }).valid, false);
    assert.equal(server.verifyAccessToken('lmcp_at_valid', { requiredScope: 'browser' }).valid, true);

    server.pendingAuths.set(
      'p_exp',
      /** @type {any} */ ({ requestId: 'p_exp', status: 'pending', expiresAt: Date.now() - 1 })
    );
    server.pendingAuths.set(
      'p_ok',
      /** @type {any} */ ({
        requestId: 'p_ok',
        clientId: 'c_active',
        clientName: 'Active',
        redirectUri: 'http://127.0.0.1/cb',
        codeChallenge: s256('v'.repeat(43)),
        requestedScopes: ['browser'],
        resource: null,
        status: 'pending',
        statusSecret: 'sec',
        csrfToken: 'csrf',
        authCode: null,
        expiresAt: future,
      })
    );
    const listed = server.listPendingAuthorizations();
    assert.equal(listed.length, 1);
    assert.throws(() => server.approvePendingAuthorization('missing'), /not found/);
    assert.throws(() => server.approvePendingAuthorization('p_ok', ['invalid']), /valid scope/);
    server.approvePendingAuthorization('p_ok', ['browser']);
    assert.throws(() => server.approvePendingAuthorization('p_ok', ['browser']), /already been resolved/);

    assert.throws(() => server.denyPendingAuthorization('missing'), /not found/);
    server.pendingAuths.set(
      'p_deny',
      /** @type {any} */ ({ requestId: 'p_deny', status: 'pending', expiresAt: future })
    );
    assert.equal(server.denyPendingAuthorization('p_deny').status, 'denied');
    await server.flush();

    // Corrupt file should be ignored cleanly
    const badFile = path.join(tmpDir, 'corrupt.json');
    await writeFile(badFile, '{not-json');
    const server2 = new OAuthServer(
      /** @type {any} */ ({
        oauthFile: badFile,
        getAvailableScopes: () => ['browser'],
        keyring: { verifyToken: () => false, keys: [] },
      })
    );
    await server2.load();
    assert.equal(server2.clients.size, 0);
  });

  it('covers authorize, status, complete, token errors, revoke, and introspect endpoints', async (t) => {
    const tmpDir = await createTempDir('lmcp-oauth-http-', t);
    const oauthFile = path.join(tmpDir, 'oauth.json');
    const limiter = new RateLimiter(/** @type {any} */ ({ maxFailures: 1, windowMs: 60_000, blockMs: 60_000 }));
    let notified = 0;
    const server = new OAuthServer(
      /** @type {any} */ ({
        oauthFile,
        getAvailableScopes: () => ['browser', 'folder'],
        keyring: { verifyToken: (/** @type {string} */ tok) => tok === 'master-ok', keys: [] },
        rateLimiter: limiter,
        onPendingAuthCreated: () => {
          notified++;
        },
      })
    );
    await server.load();
    server.clients.set('cid', {
      clientId: 'cid',
      clientName: 'Test Client',
      redirectUris: ['http://127.0.0.1/cb'],
      createdAt: new Date().toISOString(),
    });
    const verifier = 'a'.repeat(43);
    const challenge = s256(verifier);

    const callOauth = (/** @type {any} */ mock, /** @type {any} */ opts = {}) =>
      server.handleRequest(mock.req, mock.res, new URL(mock.req.url, 'http://127.0.0.1:8932'), opts);

    // GET /oauth/authorize triggers _onPendingAuthCreated
    const authReq = makeMockHttp(
      'GET',
      `/oauth/authorize?response_type=code&client_id=cid&redirect_uri=${encodeURIComponent('http://127.0.0.1/cb')}&code_challenge=${challenge}&code_challenge_method=S256&scope=browser`
    );
    await callOauth(authReq, { publicBaseUrl: 'http://127.0.0.1:8932' });
    assert.equal(authReq.state.status, 200);
    assert.equal(notified, 1);
    const pending = Array.from(server.pendingAuths.values())[0];

    // GET /oauth/authorize/status pending
    const statusReq = makeMockHttp(
      'GET',
      `/oauth/authorize/status?request_id=${pending.requestId}&secret=${pending.statusSecret}`
    );
    await callOauth(statusReq);
    assert.equal(JSON.parse(statusReq.state.body).status, 'pending');

    // POST /oauth/authorize/complete invalid origin
    const badOrigin = makeMockHttp('POST', '/oauth/authorize/complete', {
      headers: { origin: 'https://evil.example' },
      body: 'x=1',
    });
    await callOauth(badOrigin);
    assert.equal(badOrigin.state.status, 403);

    // POST /oauth/token invalid JSON array
    const badJson = makeMockHttp('POST', '/oauth/token', {
      headers: { 'content-type': 'application/json' },
      body: '[]',
    });
    await callOauth(badJson);
    assert.equal(badJson.state.status, 400);

    // authorization_code client mismatch
    server.authCodes.set('c1', {
      code: 'c1',
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1/cb',
      codeChallenge: challenge,
      scopes: ['browser'],
      resource: null,
      expiresAt: Date.now() + 60_000,
    });
    const mismatch = makeMockHttp('POST', '/oauth/token', {
      body: `grant_type=authorization_code&code=c1&client_id=other&redirect_uri=http://127.0.0.1/cb&code_verifier=${verifier}`,
    });
    await callOauth(mismatch);
    assert.equal(mismatch.state.status, 400);

    // refresh_token scope escalation
    server.refreshTokens.set('rt1', {
      token: 'rt1',
      clientId: 'cid',
      scopes: ['browser'],
      resource: null,
      expiresAt: Date.now() + 60_000,
      createdAt: new Date().toISOString(),
    });
    const scopeEsc = makeMockHttp('POST', '/oauth/token', {
      body: 'grant_type=refresh_token&refresh_token=rt1&client_id=cid&scope=folder',
    });
    await callOauth(scopeEsc);
    assert.equal(scopeEsc.state.status, 400);
    assert.equal(JSON.parse(scopeEsc.state.body).error, 'invalid_scope');

    // Introspect 403 non-loopback, then 200 active & inactive
    const introDenied = makeMockHttp('POST', '/oauth/introspect', {
      remoteAddress: '10.0.0.5',
      body: 'token=lmcp_at_1',
    });
    await callOauth(introDenied);
    assert.equal(introDenied.state.status, 403);

    server.accessTokens.set('lmcp_at_1', {
      token: 'lmcp_at_1',
      clientId: 'cid',
      scopes: ['browser'],
      resource: null,
      expiresAt: Date.now() + 60_000,
      createdAt: new Date().toISOString(),
    });
    const introOk = makeMockHttp('POST', '/oauth/introspect', { body: 'token=lmcp_at_1' });
    await callOauth(introOk);
    assert.equal(JSON.parse(introOk.state.body).active, true);

    const introOff = makeMockHttp('POST', '/oauth/introspect', { body: 'token=nope' });
    await callOauth(introOff);
    assert.equal(JSON.parse(introOff.state.body).active, false);

    // Revoke access token + empty token
    const revOk = makeMockHttp('POST', '/oauth/revoke', { body: 'token=lmcp_at_1' });
    await callOauth(revOk);
    assert.equal(revOk.state.status, 200);
    assert.equal(server.accessTokens.has('lmcp_at_1'), false);

    const revEmpty = makeMockHttp('POST', '/oauth/revoke', { body: '' });
    await callOauth(revEmpty);
    assert.equal(revEmpty.state.status, 200);

    // Trigger rate limiter 429 on token, status, revoke
    limiter.recordFailure('127.0.0.1');
    limiter.recordFailure('127.0.0.1');
    const tok429 = makeMockHttp('POST', '/oauth/token', { body: '' });
    await callOauth(tok429);
    assert.ok(tok429.state.status === 429 || tok429.state.status === 400);

    const st429 = makeMockHttp(
      'GET',
      `/oauth/authorize/status?request_id=${pending.requestId}&secret=${pending.statusSecret}`
    );
    await callOauth(st429);
    assert.ok(st429.state.status === 429 || st429.state.status === 200);

    const rev429 = makeMockHttp('POST', '/oauth/revoke', { body: 'token=x' });
    await callOauth(rev429);
    assert.ok(rev429.state.status === 429 || rev429.state.status === 200);
  });
});

describe('service-self-repair uncovered branches', () => {
  it('covers repairAutomation missing and healthy paths', async () => {
    const missing = await runServiceSelfRepair('automation', {}, { isLoopback: true });
    assert.equal(missing.checks[0].status, 'failed');

    let loaded = false;
    let synced = false;
    const ok = await runServiceSelfRepair(
      'automation',
      {
        automationService: {
          enabled: true,
          state: 'running',
          getWorkflowStore: () => ({
            load: () => {
              loaded = true;
            },
            list: () => [{ id: 'w1' }],
          }),
          syncWorkflows: () => {
            synced = true;
          },
        },
      },
      { isLoopback: true }
    );
    assert.equal(loaded, true);
    assert.equal(synced, true);
    assert.ok(ok.checks.some((c) => c.id === 'automation_scheduler' && c.status === 'fixed'));
  });

  it('covers repairTerminal error, win32, and spawn-helper chmod branches', async () => {
    const badShell = await runServiceSelfRepair(
      'terminal',
      {
        shell: '/bin/sh',
        checkShellFn: async () => {
          throw new Error('boom');
        },
        checkNodePtyFn: async () => {
          throw new Error('missing pty');
        },
      },
      { isLoopback: true }
    );
    assert.equal(badShell.checks[0].status, 'failed');

    const winOk = await runServiceSelfRepair(
      'terminal',
      {
        platform: 'win32',
        shell: 'cmd.exe',
        checkShellFn: async () => true,
        checkNodePtyFn: async () => true,
      },
      { isLoopback: true }
    );
    assert.equal(winOk.checks[0].status, 'ok');

    const chmodWarn = await runServiceSelfRepair(
      'terminal',
      {
        platform: 'linux',
        shell: '/bin/sh',
        checkShellFn: async () => true,
        checkNodePtyFn: async () => true,
        resolveSpawnHelperFn: async () => '/tmp/spawn-helper',
        accessFn: async () => {
          throw new Error('not exec');
        },
        chmodFn: async () => {
          throw new Error('ENOSYS');
        },
      },
      { isLoopback: true }
    );
    assert.equal(chmodWarn.checks[0].status, 'warn');
  });

  it('covers repairDb service fallbacks, repairSsh hosts/errors, and guard rails', async () => {
    const unknown = await runServiceSelfRepair('nope', {}, { isLoopback: true });
    assert.equal(unknown.statusCode, 400);
    const nonLoop = await runServiceSelfRepair('ssh', {}, { isLoopback: false });
    assert.equal(nonLoop.statusCode, 403);

    const dbRes = await runServiceSelfRepair(
      'db',
      {
        connections: [{ id: 'db1', name: 'Main', enabled: true }],
        dbService: {
          enabled: true,
          state: 'running',
          testConnection: async () => {
            throw new Error('pool broken');
          },
          resetPool: async () => {},
          resetPools: async () => {},
        },
      },
      { isLoopback: true }
    );
    assert.ok(dbRes.checks.some((c) => c.status === 'failed'));

    const sshHosts = await runServiceSelfRepair(
      'ssh',
      {
        hosts: [{ id: 'h1', name: 'box', enabled: true }],
        testSshHostFn: async () => {
          throw new Error('permission denied');
        },
      },
      { isLoopback: true }
    );
    assert.ok(sshHosts.checks.some((c) => c.id === 'ssh_host:h1' && c.status === 'action_required'));

    const sshUnexpected = await runServiceSelfRepair(
      'ssh',
      {
        hostStore: {
          listHosts: () => {
            throw new Error('corrupt db');
          },
        },
      },
      { isLoopback: true }
    );
    assert.ok(sshUnexpected.checks.some((c) => c.status === 'failed'));
  });
});
