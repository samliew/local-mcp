// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { constants as fsConstants } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resetDbPool } from '../../src/local-db/drivers/driver-manager.js';
import { LocalDbService } from '../../src/local-db/service.js';
import { MountWatcherManager } from '../../src/local-folder/mount-watcher.js';
import { provisionTailscaleMeshCentralCert, resolveMeshCentralPaths } from '../../scripts/setup-meshcentral.mjs';
import { SELF_REPAIR_SERVICE_IDS, SERVICE_LABELS, runServiceSelfRepair } from '../../src/shared/service-self-repair.js';

/**
 * Runs `runServiceSelfRepair` with `isLoopback: true` by default in unit tests.
 *
 * @param {string} id
 * @param {import('../../src/shared/service-self-repair.js').ServiceSelfRepairContext} [ctx]
 * @param {import('../../src/shared/service-self-repair.js').ServiceSelfRepairOptions} [opts]
 */
function repair(id, ctx = {}, opts = {}) {
  return runServiceSelfRepair(id, ctx, { isLoopback: true, ...opts });
}

/**
 * Helper to create a minimal mock service with start/fullRestart/getStatus.
 *
 * @param {string} id
 * @param {{ state?: string, enabled?: boolean, lastError?: string | null }} [init]
 */
function makeMockService(id, init = {}) {
  let state = init.state ?? 'running';
  const enabled = init.enabled ?? true;
  let lastError = init.lastError ?? null;
  let startCalls = 0;
  let fullRestartCalls = 0;
  return {
    get startCalls() {
      return startCalls;
    },
    get fullRestartCalls() {
      return fullRestartCalls;
    },
    async start() {
      startCalls += 1;
      state = 'running';
      lastError = null;
    },
    async fullRestart() {
      fullRestartCalls += 1;
      state = 'running';
      lastError = null;
    },
    getStatus() {
      return { id, enabled, state, lastError };
    },
  };
}

/**
 * Finds a check by id.
 *
 * @param {import('../../src/shared/self-repair.js').ServiceSelfRepairResult} res
 * @param {string} id
 */
function findCheck(res, id) {
  return res.checks.find((c) => c.id === id);
}

describe('service-self-repair', () => {
  it('exports all 9 service IDs and display labels', () => {
    assert.deepEqual(SELF_REPAIR_SERVICE_IDS, [
      'browser',
      'folder',
      'terminal',
      'desktop',
      'download',
      'connector',
      'db',
      'automation',
      'ssh',
    ]);
    for (const id of SELF_REPAIR_SERVICE_IDS) {
      assert.equal(typeof SERVICE_LABELS[id], 'string');
      assert.ok(SERVICE_LABELS[id].length > 0);
    }
  });

  it('returns statusCode 400 for unknown service IDs', async () => {
    const res = await runServiceSelfRepair('unknown-svc', {});
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 400);
    assert.equal(res.checks[0]?.id, 'service_id');
    assert.equal(res.checks[0]?.status, 'failed');
  });

  it('returns statusCode 403 when isLoopback is false or omitted (fail closed)', async () => {
    const resFalse = await runServiceSelfRepair('browser', {}, { isLoopback: false });
    assert.equal(resFalse.ok, false);
    assert.equal(resFalse.statusCode, 403);
    assert.equal(resFalse.checks[0]?.id, 'loopback');
    assert.equal(resFalse.checks[0]?.status, 'failed');

    const resOmitted = await runServiceSelfRepair('browser', {});
    assert.equal(resOmitted.ok, false);
    assert.equal(resOmitted.statusCode, 403);
    assert.equal(resOmitted.checks[0]?.id, 'loopback');
    assert.equal(resOmitted.checks[0]?.status, 'failed');
  });

  describe('browser', () => {
    it('reports ok when port is clear, playwright is running, and service is running', async () => {
      let restarts = 0;
      const playwright = {
        getSnapshot: () => ({ status: 'running', port: 8931, pid: 1001, browserMode: 'profile', cdpEndpoint: null }),
        async restart() {
          restarts += 1;
        },
      };
      const browserService = makeMockService('browser', { state: 'running' });
      const res = await repair('browser', {
        browserService,
        playwright,
        resolvePortConflictFn: async () => ({
          resolved: true,
          check: { id: 'port_conflict', label: 'Playwright MCP Port', status: 'ok', detail: 'Port 8931 is free.' },
        }),
      });
      assert.equal(res.ok, true);
      assert.equal(res.fixedCount, 0);
      assert.equal(res.remainingCount, 0);
      assert.equal(restarts, 0);
      assert.equal(findCheck(res, 'playwright_sidecar')?.status, 'ok');
      assert.equal(findCheck(res, 'browser_service')?.status, 'ok');
    });

    it('matches orphaned playwright processes and restarts sidecar after cleanup', async () => {
      /** @type {((info: { pid: number, name: string, commandLine: string }) => boolean) | undefined} */
      let capturedMatcher;
      let status = 'error';
      let restarts = 0;
      const playwright = {
        getSnapshot: () => ({ status, port: 8931, pid: null, browserMode: 'profile', cdpEndpoint: null }),
        async restart() {
          restarts += 1;
          status = 'running';
        },
      };
      const browserService = makeMockService('browser', { state: 'stopped' });
      const res = await repair('browser', {
        browserService,
        playwright,
        resolvePortConflictFn: async (opts) => {
          capturedMatcher = opts.matchOrphanFn;
          return {
            resolved: true,
            check: {
              id: 'port_conflict',
              label: 'Playwright MCP Port',
              status: 'fixed',
              detail: 'Cleaned orphan process.',
              actionTaken: 'Killed PID 2222.',
            },
          };
        },
      });
      assert.equal(
        capturedMatcher?.({ pid: 2222, name: 'node.exe', commandLine: 'npx @playwright/mcp --port 8931' }),
        true
      );
      assert.equal(
        capturedMatcher?.({ pid: 2223, name: 'node.exe', commandLine: 'node /home/user/playwright-demo/server.js' }),
        false
      );
      assert.equal(capturedMatcher?.({ pid: 3333, name: 'python.exe', commandLine: 'app.py' }), false);
      assert.equal(restarts, 1);
      assert.equal(browserService.startCalls, 1);
      assert.equal(res.ok, true);
      assert.equal(findCheck(res, 'playwright_sidecar')?.status, 'fixed');
      assert.equal(findCheck(res, 'browser_service')?.status, 'fixed');
    });

    it('preserves portConflict and skips sidecar/service restart on unrelated conflict', async () => {
      let restarts = 0;
      const playwright = {
        getSnapshot: () => ({ status: 'error', port: 8931, pid: null, browserMode: 'profile', cdpEndpoint: null }),
        async restart() {
          restarts += 1;
        },
      };
      const browserService = makeMockService('browser', { state: 'stopped' });
      const conflict = {
        serviceId: 'browser',
        port: 8931,
        listeners: [{ pid: 9999, name: 'other.exe', commandLine: 'other --serve', isOrphanedSidecar: false }],
        suggestedPort: 8932,
      };
      const res = await repair('browser', {
        browserService,
        playwright,
        resolvePortConflictFn: async () => ({
          resolved: false,
          portConflict: conflict,
          check: {
            id: 'port_conflict',
            label: 'Playwright MCP Port',
            status: 'action_required',
            detail: 'Port 8931 is held by other.exe (PID 9999).',
          },
        }),
      });
      assert.equal(res.ok, false);
      assert.deepEqual(res.portConflict, conflict);
      assert.equal(restarts, 0);
      assert.equal(browserService.startCalls, 0);
      assert.equal(findCheck(res, 'playwright_sidecar')?.status, 'warn');
      assert.equal(findCheck(res, 'browser_service')?.status, 'warn');
    });

    it('forwards switchPort and forceKillPortConflict to resolvePortConflict', async () => {
      let seenSwitch = false;
      let seenKill = false;
      let switchedTo = null;
      const playwright = {
        getSnapshot: () => ({ status: 'running', port: 8931, pid: 1001, browserMode: 'profile', cdpEndpoint: null }),
        async restart() {},
      };
      const res = await repair(
        'browser',
        {
          browserService: makeMockService('browser'),
          playwright,
          onSwitchPlaywrightPort: (p) => {
            switchedTo = p;
          },
          resolvePortConflictFn: async (opts) => {
            seenSwitch = Boolean(opts.switchPort);
            seenKill = Boolean(opts.forceKillPortConflict);
            await opts.onSwitchPort?.(8932);
            return {
              resolved: true,
              switchedPort: 8932,
              check: {
                id: 'port_conflict',
                label: 'Playwright MCP Port',
                status: 'fixed',
                detail: 'Switched to port 8932.',
              },
            };
          },
        },
        { switchPort: true, forceKillPortConflict: true }
      );
      assert.equal(seenSwitch, true);
      assert.equal(seenKill, true);
      assert.equal(switchedTo, 8932);
      assert.equal(res.ok, true);
    });

    it('probes CDP /json/version endpoint (rewriting localhost to 127.0.0.1) and surfaces Chrome 136+ hint on failure', async () => {
      const server = http.createServer((req, res) => {
        if (req.url === '/json/version') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Browser: 'Chrome/136' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
      try {
        const okRes = await repair('browser', {
          browserService: makeMockService('browser'),
          playwright: {
            getSnapshot: () => ({
              status: 'running',
              port: 8931,
              pid: 1,
              browserMode: 'cdp',
              cdpEndpoint: `http://localhost:${addr.port}`,
            }),
            async restart() {},
          },
          resolvePortConflictFn: async () => ({
            resolved: true,
            check: { id: 'port_conflict', label: 'Port', status: 'ok', detail: 'ok' },
          }),
        });
        assert.equal(findCheck(okRes, 'browser_cdp')?.status, 'ok');
        assert.equal(okRes.manualCommand, undefined);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }

      const failRes = await repair('browser', {
        browserService: makeMockService('browser'),
        playwright: {
          getSnapshot: () => ({
            status: 'running',
            port: 8931,
            pid: 1,
            browserMode: 'cdp',
            cdpEndpoint: 'http://127.0.0.1:9222',
          }),
          async restart() {},
        },
        probeCdpFn: async () => ({ ok: false, detail: 'Connection refused' }),
        resolvePortConflictFn: async () => ({
          resolved: true,
          check: { id: 'port_conflict', label: 'Port', status: 'ok', detail: 'ok' },
        }),
      });
      assert.equal(findCheck(failRes, 'browser_cdp')?.status, 'action_required');
      assert.ok(failRes.manualCommand?.includes('--remote-debugging-port=9222'));
      assert.ok(Array.isArray(failRes.steps) && failRes.steps.length > 0);
    });
  });

  describe('desktop', () => {
    it('starts desktopService and merges remoteDesktopDoctorFn checks and metadata', async () => {
      const desktopService = makeMockService('desktop', { state: 'stopped' });
      /** @type {any} */
      let doctorArgs = null;
      const onSwitch = () => {};
      const conflict = {
        serviceId: 'desktop',
        port: 4430,
        listeners: [{ pid: 4444, name: 'nginx.exe', commandLine: 'nginx', isOrphanedSidecar: false }],
        suggestedPort: 4431,
      };
      const res = await repair(
        'desktop',
        {
          desktopService,
          onSwitchMeshCentralPort: onSwitch,
          remoteDesktopDoctorFn: async (opts) => {
            doctorArgs = opts;
            return {
              serviceId: 'desktop',
              label: 'Local Desktop',
              ok: false,
              summary: 'Conflict found',
              checks: [
                {
                  id: 'port_conflict',
                  label: 'MeshCentral Port',
                  status: 'action_required',
                  detail: 'Port 4430 in use.',
                },
              ],
              fixedCount: 0,
              remainingCount: 1,
              portConflict: conflict,
              manualCommand: 'meshagent.exe -install',
              steps: ['Run as Administrator'],
            };
          },
        },
        { forceKillPortConflict: true, switchPort: false }
      );
      assert.equal(desktopService.startCalls, 1);
      assert.equal(doctorArgs.isLoopback, true);
      assert.equal(doctorArgs.forceKillPortConflict, true);
      assert.equal(doctorArgs.switchPort, false);
      assert.equal(doctorArgs.onSwitchPort, onSwitch);
      assert.equal(findCheck(res, 'desktop_service')?.status, 'fixed');
      assert.equal(findCheck(res, 'port_conflict')?.status, 'action_required');
      assert.deepEqual(res.portConflict, conflict);
      assert.equal(res.manualCommand, 'meshagent.exe -install');
      assert.deepEqual(res.steps, ['Run as Administrator']);
      assert.equal(res.ok, false);
    });
  });

  describe('download', () => {
    it('creates missing download dir, restarts unhealthy installed MDM sidecar, and starts service', async () => {
      const tmpBase = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssr-dl-')));
      try {
        const missingDir = path.join(tmpBase, 'nested-downloads');
        let mdmState = 'error';
        let mdmStopped = 0;
        let mdmRestarted = 0;
        const mdmManager = {
          getSnapshot: () => ({
            state: mdmState,
            enabled: true,
            installed: true,
            version: '1.2.3',
            downloadDir: missingDir,
            lastError: mdmState === 'error' ? 'stale IPC' : null,
          }),
          async stop() {
            mdmStopped += 1;
          },
          async restart() {
            mdmRestarted += 1;
            mdmState = 'running';
          },
        };
        const downloadService = makeMockService('download', { state: 'stopped' });
        const res = await repair('download', { downloadService, mdmManager });
        const st = await stat(missingDir);
        assert.equal(st.isDirectory(), true);
        assert.equal(mdmStopped, 0);
        assert.equal(mdmRestarted, 1);
        assert.equal(downloadService.startCalls, 1);
        assert.equal(findCheck(res, 'download_dir')?.status, 'fixed');
        assert.equal(findCheck(res, 'mdm_sidecar')?.status, 'fixed');
        assert.equal(findCheck(res, 'download_service')?.status, 'fixed');
        assert.equal(res.ok, true);
      } finally {
        await rm(tmpBase, { recursive: true, force: true });
      }
    });

    it('warns without restarting when MDM is not installed', async () => {
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssr-dl2-')));
      try {
        let restarted = 0;
        const res = await repair('download', {
          downloadService: makeMockService('download', { state: 'not_installed' }),
          mdmManager: {
            getSnapshot: () => ({ state: 'stopped', enabled: true, installed: false, downloadDir: tmpDir }),
            async restart() {
              restarted += 1;
            },
          },
        });
        assert.equal(restarted, 0);
        assert.equal(findCheck(res, 'download_dir')?.status, 'ok');
        assert.equal(findCheck(res, 'mdm_sidecar')?.status, 'warn');
        assert.equal(findCheck(res, 'download_service')?.status, 'warn');
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('folder', () => {
    it('warns on missing mount and restarts inactive mount watcher', async () => {
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssr-folder-')));
      try {
        const missingDir = path.join(tmpDir, 'does-not-exist');
        let synced = 0;
        let backend = 'inactive';
        let watchedMounts = 0;
        const folderService = makeMockService('folder', { state: 'running' });
        const res = await repair('folder', {
          folderService,
          mounts: {
            listMounts: () => [
              { name: 'ok-mount', rootPath: tmpDir },
              { name: 'missing-mount', rootPath: missingDir },
            ],
          },
          mountWatcher: {
            getStatus: () => ({ backend, watchedMounts, indexedFiles: 0 }),
            async syncMounts() {
              synced += 1;
              backend = 'parcel';
              watchedMounts = 1;
            },
          },
        });
        assert.equal(synced, 1);
        assert.equal(findCheck(res, 'folder_mounts')?.status, 'warn');
        assert.equal(findCheck(res, 'folder_watcher')?.status, 'fixed');
        assert.equal(findCheck(res, 'folder_service')?.status, 'ok');
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('terminal', () => {
    it('checks node-pty/shell availability, cleans stale sessions, and starts service', async () => {
      /** @type {string[]} */
      const killed = [];
      const terminalService = makeMockService('terminal', { state: 'stopped' });
      const res = await repair('terminal', {
        terminalService,
        checkNodePtyFn: async () => false,
        checkShellFn: async () => true,
        shell: 'powershell.exe',
        pty: {
          listSessions: () => [
            { id: 'live-1', alive: true },
            { id: 'dead-1', alive: false },
            { id: 'dead-2', alive: false },
          ],
          /** @param {string} id */
          async killSession(id) {
            killed.push(id);
            return true;
          },
        },
      });
      assert.deepEqual(killed, ['dead-1', 'dead-2']);
      assert.equal(terminalService.startCalls, 1);
      assert.equal(findCheck(res, 'terminal_runtime')?.status, 'warn');
      assert.equal(findCheck(res, 'terminal_sessions')?.status, 'fixed');
      assert.equal(findCheck(res, 'terminal_service')?.status, 'fixed');
    });

    it('reports failed when configured shell is missing', async () => {
      const res = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        checkNodePtyFn: async () => true,
        checkShellFn: async () => false,
        shell: '/nonexistent/shell',
        pty: { listSessions: () => [] },
      });
      assert.equal(res.ok, false);
      assert.equal(findCheck(res, 'terminal_runtime')?.status, 'failed');
    });
  });

  describe('connector', () => {
    it('validates base URLs, OAuth token health, and failing health without mutating credentials', async () => {
      const now = 1_700_000_000_000;
      const connections = [
        {
          id: 'good-api',
          name: 'Good API',
          kind: 'rest',
          enabled: true,
          baseUrl: 'https://api.example.com',
          auth: { type: 'bearer' },
          health: { lastTestOk: true, lastError: null },
        },
        {
          id: 'bad-url',
          name: 'Bad URL',
          kind: 'rest',
          enabled: true,
          baseUrl: 'https://user:secret@api.example.com',
          auth: { type: 'none' },
          health: { lastTestOk: false, lastError: 'Auth error' },
        },
        {
          id: 'expired-oauth',
          name: 'Expired OAuth',
          kind: 'rest',
          enabled: true,
          baseUrl: 'https://oauth.example.com',
          auth: { type: 'oauth2' },
          oauthConnected: true,
          expiresAt: now - 5_000,
          health: { lastTestOk: null, lastError: null },
        },
        {
          id: 'revoked-oauth',
          name: 'Revoked OAuth',
          kind: 'rest',
          enabled: true,
          baseUrl: 'https://oauth2.example.com',
          auth: { type: 'oauth2' },
          oauthConnected: false,
          health: { lastTestOk: null, lastError: null },
        },
        {
          id: 'disabled-bad',
          name: 'Disabled Bad',
          kind: 'rest',
          enabled: false,
          baseUrl: 'not-a-url',
          auth: { type: 'none' },
          health: { lastTestOk: false, lastError: 'ignored' },
        },
      ];
      const snapshotBefore = JSON.stringify(connections);
      const res = await repair('connector', {
        connectorService: makeMockService('connector', { state: 'error' }),
        connectionStore: { listPublic: () => connections },
        now: () => now,
      });
      assert.equal(JSON.stringify(connections), snapshotBefore);
      assert.equal(findCheck(res, 'connector_config')?.status, 'action_required');
      assert.equal(findCheck(res, 'connector_oauth')?.status, 'action_required');
      assert.equal(findCheck(res, 'connector_health')?.status, 'warn');
      assert.equal(findCheck(res, 'connector_service')?.status, 'fixed');
      assert.ok(!JSON.stringify(res).includes('user:secret'));
    });
  });

  describe('db', () => {
    it('pings enabled connections, resets pool on failure and re-tests once', async () => {
      /** @type {Record<string, number>} */
      const attempts = {};
      let poolResets = 0;
      const dbService = makeMockService('db', { state: 'running' });
      const res = await repair('db', {
        dbService,
        connectionStore: {
          listPublic: () => [
            { id: 'healthy', name: 'Healthy DB', driver: 'sqlite', enabled: true },
            { id: 'flaky', name: 'Flaky PG', driver: 'postgres', enabled: true },
            { id: 'dead', name: 'Dead MySQL', driver: 'mysql', enabled: true },
            { id: 'disabled', name: 'Disabled', driver: 'sqlite', enabled: false },
          ],
        },
        testDbConnectionFn: async (id) => {
          attempts[id] = (attempts[id] ?? 0) + 1;
          if (id === 'flaky' && attempts[id] === 1) throw new Error('ECONNRESET');
          if (id === 'dead') throw new Error('ECONNREFUSED');
          return { ok: true };
        },
        resetDbPoolsFn: async () => {
          poolResets += 1;
        },
      });
      assert.equal(attempts.disabled, undefined);
      assert.equal(attempts.healthy, 1);
      assert.equal(attempts.flaky, 2);
      assert.equal(attempts.dead, 2);
      assert.equal(poolResets, 2);
      assert.equal(findCheck(res, 'db_conn:healthy')?.status, 'ok');
      assert.equal(findCheck(res, 'db_conn:flaky')?.status, 'fixed');
      assert.equal(findCheck(res, 'db_conn:dead')?.status, 'failed');
      assert.equal(findCheck(res, 'db_service')?.status, 'ok');
      assert.equal(res.ok, false);
    });

    it('covers missing/disabled/failed service lifecycle and remaining branch paths', async () => {
      // 1. ensureServiceRunning: missing service, disabled service, no start/restart, start throws, stuck state, download transitions to not_installed
      const noSvc = await repair('connector', { connections: [] });
      assert.equal(findCheck(noSvc, 'connector_service')?.status, 'warn');

      const disabledSvc = await repair('connector', {
        connectorService: makeMockService('connector', { enabled: false, state: 'stopped' }),
        connections: [],
      });
      assert.equal(findCheck(disabledSvc, 'connector_service')?.status, 'warn');

      const noStartSvc = await repair('connector', {
        connectorService: { getStatus: () => ({ id: 'connector', enabled: true, state: 'stopped' }) },
        connections: [],
      });
      assert.equal(findCheck(noStartSvc, 'connector_service')?.status, 'warn');

      let onlyRestartCalls = 0;
      const onlyRestartSvc = await repair('connector', {
        connectorService: {
          getStatus: () => ({
            id: 'connector',
            enabled: true,
            state: onlyRestartCalls > 0 ? 'running' : 'stopped',
          }),
          async fullRestart() {
            onlyRestartCalls += 1;
          },
        },
        connections: [],
      });
      assert.equal(onlyRestartCalls, 1);
      assert.equal(findCheck(onlyRestartSvc, 'connector_service')?.status, 'fixed');

      const throwingSvc = await repair('connector', {
        connectorService: {
          getStatus: () => ({ id: 'connector', enabled: true, state: 'stopped' }),
          async start() {
            throw new Error('boom start');
          },
        },
        connections: [],
      });
      assert.equal(findCheck(throwingSvc, 'connector_service')?.status, 'failed');

      const stuckSvc = await repair('connector', {
        connectorService: {
          getStatus: () => ({ id: 'connector', enabled: true, state: 'error', lastError: 'still broken' }),
          async fullRestart() {},
        },
        connections: [],
      });
      assert.equal(findCheck(stuckSvc, 'connector_service')?.status, 'failed');

      let dlState = 'stopped';
      const dlNotInstalledAfterStart = await repair('download', {
        downloadService: {
          getStatus: () => ({ id: 'download', enabled: true, state: dlState }),
          async start() {
            dlState = 'not_installed';
          },
        },
        downloadDir: os.tmpdir(),
      });
      assert.equal(findCheck(dlNotInstalledAfterStart, 'download_service')?.status, 'fixed');
      assert.equal(findCheck(dlNotInstalledAfterStart, 'mdm_sidecar')?.status, 'warn');

      // 2. browser: CDP probe throws, no playwright manager, playwright restart fails / stays non-running, unexpected runner error
      const brCdpThrow = await repair('browser', {
        browserService: makeMockService('browser'),
        playwright: {
          getSnapshot: () => ({
            status: 'error',
            port: 8931,
            pid: null,
            browserMode: 'cdp',
            cdpEndpoint: 'http://127.0.0.1:9222',
          }),
          async restart() {
            throw new Error('pw crash');
          },
        },
        probeCdpFn: async () => {
          throw new Error('ECONNREFUSED');
        },
        resolvePortConflictFn: async () => ({
          resolved: true,
          check: { id: 'port_conflict', label: 'Port', status: 'ok', detail: 'ok' },
        }),
      });
      assert.equal(findCheck(brCdpThrow, 'browser_cdp')?.status, 'action_required');
      assert.equal(findCheck(brCdpThrow, 'playwright_sidecar')?.status, 'failed');

      const brPwStuck = await repair('browser', {
        browserService: makeMockService('browser'),
        playwright: {
          getSnapshot: () => ({ status: 'error', port: 8931, pid: null, browserMode: 'profile', cdpEndpoint: null }),
          async restart() {},
        },
        resolvePortConflictFn: async () => ({
          resolved: true,
          check: { id: 'port_conflict', label: 'Port', status: 'ok', detail: 'ok' },
        }),
      });
      assert.equal(findCheck(brPwStuck, 'playwright_sidecar')?.status, 'failed');

      const brNoPw = await repair('browser', {
        browserService: makeMockService('browser'),
        resolvePortConflictFn: async () => {
          throw new Error('unexpected boom');
        },
      });
      assert.equal(findCheck(brNoPw, 'browser_unexpected')?.status, 'failed');

      const brNoPwWarn = await repair('browser', {
        browserService: makeMockService('browser'),
        resolvePortConflictFn: async () => ({
          resolved: true,
          check: { id: 'port_conflict', label: 'Port', status: 'ok', detail: 'ok' },
        }),
      });
      assert.equal(findCheck(brNoPwWarn, 'playwright_sidecar')?.status, 'warn');

      // 3. download: ENOTDIR download dir, disabled MDM, healthy MDM, MDM stuck after restart, MDM restart throws
      const tmpBase = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssr-cov-')));
      try {
        const blockerFile = path.join(tmpBase, 'not-a-dir');
        await writeFile(blockerFile, 'x', 'utf8');
        const dlBadDir = await repair('download', {
          downloadService: makeMockService('download'),
          downloadDir: path.join(blockerFile, 'sub'),
          mdmManager: {
            getSnapshot: () => ({
              state: 'stopped',
              enabled: false,
              installed: true,
              downloadDir: path.join(blockerFile, 'sub'),
            }),
          },
        });
        assert.equal(findCheck(dlBadDir, 'download_dir')?.status, 'failed');
        assert.equal(findCheck(dlBadDir, 'mdm_sidecar')?.status, 'warn');

        const dlHealthyMdm = await repair('download', {
          downloadService: makeMockService('download'),
          downloadDir: tmpBase,
          mdmManager: {
            getSnapshot: () => ({
              state: 'running',
              enabled: true,
              installed: true,
              version: '2.0.0',
              downloadDir: tmpBase,
              lastError: null,
            }),
          },
        });
        assert.equal(findCheck(dlHealthyMdm, 'mdm_sidecar')?.status, 'ok');

        const dlStuckMdm = await repair('download', {
          downloadService: makeMockService('download'),
          downloadDir: tmpBase,
          mdmManager: {
            getSnapshot: () => ({
              state: 'error',
              enabled: true,
              installed: true,
              downloadDir: tmpBase,
              lastError: 'bad',
            }),
            async stop() {},
            async restart() {},
          },
        });
        assert.equal(findCheck(dlStuckMdm, 'mdm_sidecar')?.status, 'failed');

        const dlThrowMdm = await repair('download', {
          downloadService: makeMockService('download'),
          downloadDir: tmpBase,
          mdmManager: {
            getSnapshot: () => ({ state: 'error', enabled: true, installed: true, downloadDir: tmpBase }),
            async restart() {
              throw new Error('mdm restart failed');
            },
          },
        });
        assert.equal(findCheck(dlThrowMdm, 'mdm_sidecar')?.status, 'failed');

        let mdmStartOnlyState = 'stopped';
        const dlStartOnlyMdm = await repair('download', {
          downloadService: makeMockService('download'),
          downloadDir: tmpBase,
          mdmManager: {
            getSnapshot: () => ({ state: mdmStartOnlyState, enabled: true, installed: true, downloadDir: tmpBase }),
            async start() {
              mdmStartOnlyState = 'running';
            },
          },
        });
        assert.equal(findCheck(dlStartOnlyMdm, 'mdm_sidecar')?.status, 'fixed');

        // 4. folder: empty mounts, non-dir mount, valid mount + healthy watcher, no watcher, restart throws / stays bad / no restart method
        const folderEmpty = await repair('folder', {
          folderService: makeMockService('folder'),
          mountList: [],
        });
        assert.equal(findCheck(folderEmpty, 'folder_mounts')?.status, 'ok');
        assert.equal(findCheck(folderEmpty, 'folder_watcher')?.status, 'warn');

        const folderFileMount = await repair('folder', {
          folderService: makeMockService('folder'),
          mountList: [
            { name: 'ok', rootPath: tmpBase },
            { name: 'file-not-dir', rootPath: blockerFile },
          ],
          mountWatcher: {
            getStatus: () => ({ backend: 'parcel', watchedMounts: 1 }),
          },
        });
        assert.equal(findCheck(folderFileMount, 'folder_mounts')?.status, 'warn');
        assert.equal(findCheck(folderFileMount, 'folder_watcher')?.status, 'ok');

        const folderAllOk = await repair('folder', {
          folderService: makeMockService('folder'),
          mountList: [{ name: 'ok', rootPath: tmpBase }],
          mountWatcher: {
            getStatus: () => ({ backend: 'inactive', watchedMounts: 0 }),
            async restart() {},
          },
        });
        assert.equal(findCheck(folderAllOk, 'folder_mounts')?.status, 'ok');
        assert.equal(findCheck(folderAllOk, 'folder_watcher')?.status, 'warn');

        const folderWatcherThrow = await repair('folder', {
          folderService: makeMockService('folder'),
          mountList: [{ name: 'ok', rootPath: tmpBase }],
          mountWatcher: {
            getStatus: () => ({ backend: 'inactive', watchedMounts: 0 }),
            async syncMounts() {
              throw new Error('watcher fail');
            },
          },
        });
        assert.equal(findCheck(folderWatcherThrow, 'folder_watcher')?.status, 'failed');

        const folderWatcherNoRestart = await repair('folder', {
          folderService: makeMockService('folder'),
          mountList: [{ name: 'ok', rootPath: tmpBase }],
          mountWatcher: {
            getStatus: () => ({ backend: 'inactive', watchedMounts: 0 }),
          },
        });
        assert.equal(findCheck(folderWatcherNoRestart, 'folder_watcher')?.status, 'warn');
      } finally {
        await rm(tmpBase, { recursive: true, force: true });
      }

      // 5. terminal: node-pty ok, no pty, no stale sessions, cleanupSessionsFn / cleanupStaleSessions / no cleanup / throws
      const termNoPty = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        checkNodePtyFn: async () => true,
        checkShellFn: async () => true,
      });
      assert.equal(findCheck(termNoPty, 'terminal_runtime')?.status, 'ok');
      assert.equal(findCheck(termNoPty, 'terminal_sessions')?.status, 'warn');

      const termNoStale = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        checkNodePtyFn: async () => true,
        checkShellFn: async () => true,
        pty: { listSessions: () => [{ id: 'a', alive: true }] },
      });
      assert.equal(findCheck(termNoStale, 'terminal_sessions')?.status, 'ok');

      const termCustomCleanup = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        checkNodePtyFn: async () => true,
        checkShellFn: async () => true,
        pty: { listSessions: () => [{ id: 'd', alive: false }] },
        cleanupSessionsFn: async (stale) => stale.length,
      });
      assert.equal(findCheck(termCustomCleanup, 'terminal_sessions')?.status, 'fixed');

      const termNoCleanup = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        checkNodePtyFn: async () => true,
        checkShellFn: async () => true,
        pty: { listSessions: () => [{ id: 'd', alive: false }] },
      });
      assert.equal(findCheck(termNoCleanup, 'terminal_sessions')?.status, 'warn');

      const termCleanupThrow = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        checkNodePtyFn: async () => true,
        checkShellFn: async () => true,
        pty: {
          listSessions: () => [{ id: 'd', alive: false }],
          async cleanupStaleSessions() {
            throw new Error('prune error');
          },
        },
      });
      assert.equal(findCheck(termCleanupThrow, 'terminal_sessions')?.status, 'warn');

      const termPruneExited = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        shell: process.execPath,
        pty: {
          listSessions: () => [{ id: 'd', alive: false }],
          async pruneExitedSessions() {
            return 1;
          },
        },
      });
      assert.ok(['ok', 'warn'].includes(findCheck(termPruneExited, 'terminal_runtime')?.status ?? ''));
      assert.equal(findCheck(termPruneExited, 'terminal_sessions')?.status, 'fixed');

      // 6. connector: no store, healthy OAuth + valid URLs
      const connNoStore = await repair('connector', {
        connectorService: makeMockService('connector'),
      });
      assert.equal(findCheck(connNoStore, 'connector_connections')?.status, 'warn');

      const connHealthy = await repair('connector', {
        connectorService: makeMockService('connector'),
        connections: [
          {
            id: 'oa',
            name: 'Healthy OAuth',
            kind: 'rest',
            enabled: true,
            baseUrl: 'https://ok.example.com',
            auth: { type: 'oauth2' },
            oauthConnected: true,
            expiresAt: Date.now() + 60_000,
            health: { lastTestOk: true, lastError: null },
          },
        ],
      });
      assert.equal(findCheck(connHealthy, 'connector_config')?.status, 'ok');
      assert.equal(findCheck(connHealthy, 'connector_oauth')?.status, 'ok');

      // 7. db: empty connections, no tester, per-connection resetDbPoolFn
      const dbEmpty = await repair('db', {
        dbService: makeMockService('db'),
      });
      assert.equal(findCheck(dbEmpty, 'db_connections')?.status, 'ok');

      const dbNoTester = await repair('db', {
        dbService: makeMockService('db'),
        connections: [{ id: 'c1', name: 'C1', driver: 'sqlite', enabled: true }],
      });
      assert.equal(findCheck(dbNoTester, 'db_connections')?.status, 'warn');

      let singleResetCalled = '';
      let calls = 0;
      const dbSingleReset = await repair('db', {
        dbService: makeMockService('db'),
        connections: [{ id: 'pg1', name: 'PG1', driver: 'postgres', enabled: true }],
        testDbConnectionFn: async () => {
          calls += 1;
          if (calls === 1) throw new Error('stale');
          return { ok: true };
        },
        resetDbPoolFn: async (id) => {
          singleResetCalled = id;
        },
      });
      assert.equal(singleResetCalled, 'pg1');
      assert.equal(findCheck(dbSingleReset, 'db_conn:pg1')?.status, 'fixed');
    });

    it('covers review fixes: CDP SSRF/ws, MDM stale lastError, cleanupStaleSessions 0, OAuth refreshToken, SQLite no pool reset, concurrent DB pings, MountWatcher restart, resetDbPool', async () => {
      // 1. CDP SSRF blocked for non-loopback host when allowRemoteCdp is false
      const ssrfRes = await repair('browser', {
        browserService: makeMockService('browser'),
        settings: { allowRemoteCdp: false },
        playwright: {
          getSnapshot: () => ({
            status: 'running',
            port: 8931,
            pid: 1,
            browserMode: 'cdp',
            cdpEndpoint: 'http://169.254.169.254/latest/meta-data',
          }),
          async restart() {},
        },
        resolvePortConflictFn: async () => ({
          resolved: true,
          check: { id: 'port_conflict', label: 'Port', status: 'ok', detail: 'ok' },
        }),
      });
      assert.equal(findCheck(ssrfRes, 'browser_cdp')?.status, 'action_required');
      assert.match(findCheck(ssrfRes, 'browser_cdp')?.detail ?? '', /allowRemoteCdp/i);

      // 2. ws://localhost CDP endpoint maps to http://127.0.0.1/json/version
      const cdpServer = http.createServer((req, res) => {
        if (req.url === '/json/version') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Browser: 'Chrome/136' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((resolve) => cdpServer.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = /** @type {import('node:net').AddressInfo} */ (cdpServer.address());
      try {
        const wsRes = await repair('browser', {
          browserService: makeMockService('browser'),
          playwright: {
            getSnapshot: () => ({
              status: 'running',
              port: 8931,
              pid: 1,
              browserMode: 'cdp',
              cdpEndpoint: `ws://localhost:${addr.port}`,
            }),
            async restart() {},
          },
          resolvePortConflictFn: async () => ({
            resolved: true,
            check: { id: 'port_conflict', label: 'Port', status: 'ok', detail: 'ok' },
          }),
        });
        assert.equal(findCheck(wsRes, 'browser_cdp')?.status, 'ok');
      } finally {
        await new Promise((resolve) => cdpServer.close(resolve));
      }

      // 3. MDM state === 'running' with stale lastError does NOT restart
      const dlDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssr-mdm-')));
      try {
        let mdmRestarts = 0;
        const staleErrRes = await repair('download', {
          downloadService: makeMockService('download'),
          downloadDir: dlDir,
          mdmManager: {
            getSnapshot: () => ({
              state: 'running',
              enabled: true,
              installed: true,
              downloadDir: dlDir,
              lastError: 'previous transient error',
            }),
            async restart() {
              mdmRestarts += 1;
            },
          },
        });
        assert.equal(mdmRestarts, 0);
        assert.equal(findCheck(staleErrRes, 'mdm_sidecar')?.status, 'ok');
      } finally {
        await rm(dlDir, { recursive: true, force: true });
      }

      // 4. cleanupStaleSessions() returning 0 is NOT coerced to stale.length
      const zeroCleanRes = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        checkNodePtyFn: async () => true,
        checkShellFn: async () => true,
        pty: {
          listSessions: () => [{ id: 'dead-1', alive: false }],
          async cleanupStaleSessions() {
            return 0;
          },
        },
      });
      assert.equal(findCheck(zeroCleanRes, 'terminal_sessions')?.status, 'warn');

      // 5. Expired OAuth token with refreshToken downgrades to warn (auto-refresh)
      const now = 1_700_000_000_000;
      const refreshRes = await repair('connector', {
        connectorService: makeMockService('connector'),
        now: () => now,
        connections: [
          {
            id: 'oa-refresh',
            name: 'Auto Refresh API',
            kind: 'rest',
            enabled: true,
            baseUrl: 'https://api.example.com',
            auth: { type: 'oauth2' },
            oauthConnected: true,
            expiresAt: now - 10_000,
            secretsConfigured: { refreshToken: true },
            health: { lastTestOk: true, lastError: null },
          },
        ],
      });
      assert.equal(findCheck(refreshRes, 'connector_oauth')?.status, 'warn');
      assert.match(findCheck(refreshRes, 'connector_oauth')?.detail ?? '', /auto-refresh/i);

      // 6. SQLite failure does NOT reset pools; independent DB pings run concurrently
      let sqlitePoolResets = 0;
      let activePings = 0;
      let maxConcurrentPings = 0;
      /** @type {Array<string>} */
      const resetIds = [];
      const dbRes = await repair('db', {
        dbService: makeMockService('db'),
        connections: [
          { id: 'sq1', name: 'SQLite', driver: 'sqlite', enabled: true },
          { id: 'pg1', name: 'PG1', driver: 'postgres', enabled: true },
          { id: 'pg2', name: 'PG2', driver: 'postgres', enabled: true },
        ],
        testDbConnectionFn: async (id) => {
          activePings += 1;
          maxConcurrentPings = Math.max(maxConcurrentPings, activePings);
          await new Promise((resolve) => setTimeout(resolve, 15));
          activePings -= 1;
          if (id === 'sq1') throw new Error('ENOENT sqlite');
          if (id === 'pg1' && !resetIds.includes('pg1')) throw new Error('ECONNRESET');
          return { ok: true };
        },
        resetDbPoolFn: async (id) => {
          if (id === 'sq1') sqlitePoolResets += 1;
          resetIds.push(id);
        },
      });
      assert.equal(sqlitePoolResets, 0);
      assert.deepEqual(resetIds, ['pg1']);
      assert.ok(maxConcurrentPings >= 2, `Expected concurrent DB pings, got max=${maxConcurrentPings}`);
      assert.equal(findCheck(dbRes, 'db_conn:sq1')?.status, 'failed');
      assert.equal(findCheck(dbRes, 'db_conn:pg1')?.status, 'fixed');
      assert.equal(findCheck(dbRes, 'db_conn:pg2')?.status, 'ok');

      // 7. MountWatcherManager.syncMounts({ restart: true }) recreates live entry and propagates errors
      const watchDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssr-mw-')));
      try {
        let subCount = 0;
        let unsubCount = 0;
        let shouldFail = false;
        const mw = new MountWatcherManager({
          getMounts: () => [{ name: 'w', rootPath: watchDir, readOnly: false, addedAt: new Date().toISOString() }],
          getSecretGuardEnabled: () => false,
          onResourceUpdated: () => {},
          onResourcesListChanged: () => {},
          watcherModule: {
            async subscribe() {
              subCount += 1;
              if (shouldFail) throw new Error('watch limit exceeded');
              return {
                async unsubscribe() {
                  unsubCount += 1;
                },
              };
            },
          },
        });
        await mw.syncMounts();
        assert.equal(subCount, 1);
        assert.equal(mw.getStatus().state, 'running');
        assert.equal(mw.getStatus().lastError, null);

        await mw.syncMounts({ restart: true });
        assert.equal(subCount, 2);
        assert.equal(unsubCount, 1);
        assert.equal(mw.getStatus().state, 'running');

        shouldFail = true;
        await assert.rejects(() => mw.syncMounts({ restart: true }), /watch limit exceeded/);
        assert.equal(mw.getStatus().state, 'error');
        assert.match(mw.getStatus().lastError ?? '', /watch limit exceeded/);
        await mw.stopAll();
      } finally {
        await rm(watchDir, { recursive: true, force: true });
      }

      // 8. resetDbPool(id) and LocalDbService.resetPool(id) are safe no-ops for missing/SQLite connections
      await resetDbPool('nonexistent-pool');
      const dbSvc = new LocalDbService({
        connectionStore: /** @type {any} */ ({
          getFull: (/** @type {string} */ id) => (id === 'sq' ? { id: 'sq', driver: 'sqlite' } : null),
          listPublic: () => [],
          getAllSecretValues: () => [],
        }),
      });
      await dbSvc.resetPool('sq');
      await dbSvc.resetPool('missing-pg');
    });

    it('covers per-service least-privilege EACCES/EPERM handling and manualCommand fallbacks', async () => {
      /** @param {string} code @param {string} msg */
      const mkFsErr = (code, msg) => Object.assign(new Error(msg), { code });

      // 1. browser: propagates manualCommand & steps from resolvePortConflict on EPERM kill
      const brEperm = await repair('browser', {
        browserService: makeMockService('browser'),
        playwright: {
          getSnapshot: () => ({ status: 'error', port: 8931, pid: null, browserMode: 'profile', cdpEndpoint: null }),
          async restart() {},
        },
        resolvePortConflictFn: async () => ({
          resolved: false,
          manualCommand: 'taskkill /PID 5555 /T /F',
          steps: ['Open an Administrator terminal and run the command above.'],
          check: {
            id: 'port_conflict',
            label: 'Playwright MCP Port',
            status: 'action_required',
            detail: 'Access denied killing elevated PID 5555.',
          },
        }),
      });
      assert.equal(brEperm.manualCommand, 'taskkill /PID 5555 /T /F');
      assert.deepEqual(brEperm.steps, ['Open an Administrator terminal and run the command above.']);
      assert.equal(findCheck(brEperm, 'port_conflict')?.status, 'action_required');

      // 2. download: EACCES on existing dir and EPERM on mkdir (POSIX vs win32)
      const dlEaccesPosix = await repair('download', {
        downloadService: makeMockService('download'),
        platform: 'linux',
        downloadDir: '/root/protected-downloads',
        accessFn: async () => {
          throw mkFsErr('EACCES', 'EACCES: permission denied');
        },
      });
      assert.equal(findCheck(dlEaccesPosix, 'download_dir')?.status, 'action_required');
      assert.match(dlEaccesPosix.manualCommand ?? '', /sudo chown -R/);

      const dlMkdirEperm = await repair('download', {
        downloadService: makeMockService('download'),
        platform: 'linux',
        downloadDir: '/root/new-dir',
        accessFn: async () => {
          throw mkFsErr('ENOENT', 'ENOENT');
        },
        mkdirFn: async () => {
          throw mkFsErr('EPERM', 'EPERM: operation not permitted');
        },
      });
      assert.equal(findCheck(dlMkdirEperm, 'download_dir')?.status, 'action_required');
      assert.match(dlMkdirEperm.manualCommand ?? '', /sudo chown -R/);

      const dlEaccesWin = await repair('download', {
        downloadService: makeMockService('download'),
        platform: 'win32',
        downloadDir: 'C:\\Program Files\\locked',
        accessFn: async () => {
          throw mkFsErr('EACCES', 'EACCES: permission denied');
        },
      });
      assert.equal(findCheck(dlEaccesWin, 'download_dir')?.status, 'action_required');
      assert.equal(dlEaccesWin.manualCommand, undefined);
      assert.ok(dlEaccesWin.steps?.some((s) => /Security/i.test(s)));

      // 3. folder: EACCES on darwin (TCC) vs linux/win32
      const folderDarwin = await repair('folder', {
        folderService: makeMockService('folder'),
        platform: 'darwin',
        mountList: [{ name: 'docs', rootPath: '/Users/u/Documents' }],
        statFn: async () => /** @type {any} */ ({ isDirectory: () => true }),
        accessFn: async () => {
          throw mkFsErr('EACCES', 'EACCES: operation not permitted');
        },
      });
      assert.equal(findCheck(folderDarwin, 'folder_mounts')?.status, 'action_required');
      assert.match(findCheck(folderDarwin, 'folder_mounts')?.detail ?? '', /Full Disk Access.*TCC/i);

      const folderLinux = await repair('folder', {
        folderService: makeMockService('folder'),
        platform: 'linux',
        mountList: [{ name: 'data', rootPath: '/srv/data' }],
        statFn: async () => /** @type {any} */ ({ isDirectory: () => true }),
        accessFn: async () => {
          throw mkFsErr('EPERM', 'EPERM: permission denied');
        },
      });
      assert.equal(findCheck(folderLinux, 'folder_mounts')?.status, 'action_required');
      assert.match(findCheck(folderLinux, 'folder_mounts')?.detail ?? '', /ACL\/permissions/i);

      // 4. terminal: POSIX X_OK check + spawn-helper chmod fixed & EPERM manualCommand
      /** @type {Array<number>} */
      const checkedModes = [];
      const termChmodOk = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        platform: 'linux',
        shell: '/bin/bash',
        checkNodePtyFn: async () => true,
        resolveSpawnHelperFn: async () => '/opt/node_modules/node-pty/spawn-helper',
        accessFn: async (p, mode) => {
          checkedModes.push(Number(mode));
          if (String(p).includes('spawn-helper')) throw mkFsErr('EACCES', 'not executable');
        },
        chmodFn: async () => {},
      });
      assert.ok(checkedModes.includes(fsConstants.X_OK));
      assert.equal(findCheck(termChmodOk, 'terminal_runtime')?.status, 'fixed');

      const termChmodEperm = await repair('terminal', {
        terminalService: makeMockService('terminal'),
        platform: 'linux',
        shell: '/bin/bash',
        checkNodePtyFn: async () => true,
        resolveSpawnHelperFn: async () => '/usr/lib/node-pty/spawn-helper',
        accessFn: async (p) => {
          if (String(p).includes('spawn-helper')) throw mkFsErr('EACCES', 'not executable');
        },
        chmodFn: async () => {
          throw mkFsErr('EPERM', 'EPERM: operation not permitted');
        },
      });
      assert.equal(findCheck(termChmodEperm, 'terminal_runtime')?.status, 'action_required');
      assert.equal(termChmodEperm.manualCommand, "sudo chmod 755 '/usr/lib/node-pty/spawn-helper'");

      // 5. connector: EACCES reading connection store
      const connEacces = await repair('connector', {
        connectorService: makeMockService('connector'),
        platform: 'linux',
        dataDir: '/home/u/.local-mcp',
        connectionStore: {
          listPublic() {
            throw mkFsErr('EACCES', 'EACCES: permission denied');
          },
        },
      });
      assert.equal(findCheck(connEacces, 'connector_connections')?.status, 'action_required');
      assert.match(connEacces.manualCommand ?? '', /sudo chown -R/);

      // 6. db: SQLite EACCES/EPERM reports action_required with WAL guidance
      const dbSqliteEacces = await repair('db', {
        dbService: makeMockService('db'),
        connections: [{ id: 'sq1', name: 'App DB', driver: 'sqlite', enabled: true }],
        testDbConnectionFn: async () => {
          throw mkFsErr('EACCES', 'SQLITE_READONLY: attempt to write a readonly database');
        },
      });
      assert.equal(findCheck(dbSqliteEacces, 'db_conn:sq1')?.status, 'action_required');
      assert.match(findCheck(dbSqliteEacces, 'db_conn:sq1')?.detail ?? '', /WAL/i);

      // 7. setup-meshcentral: tailscale cert operator Access denied surfaces manualCommand hint
      const tmpMc = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssr-ts-')));
      try {
        const paths = resolveMeshCentralPaths(tmpMc);
        await mkdir(paths.dataDir, { recursive: true });
        for (const f of [
          'root-cert-public.crt',
          'root-cert-private.key',
          'mpsserver-cert-public.crt',
          'mpsserver-cert-private.key',
          'agentserver-cert-public.crt',
          'agentserver-cert-private.key',
          'codesign-cert-public.crt',
          'codesign-cert-private.key',
        ]) {
          await writeFile(path.join(paths.dataDir, f), 'stub', 'utf8');
        }
        const tsRes = await provisionTailscaleMeshCentralCert({
          paths,
          dnsName: 'host.tailnet.ts.net',
          settings: { externalHost: 'host.tailnet.ts.net' },
          tailscaleBin: 'tailscale',
          force: true,
          execFileFn: async () => {
            throw new Error('Access denied: cert access denied (not operator)');
          },
        });
        assert.equal(tsRes.provisioned, false);
        assert.match(tsRes.reason, /tailscale_cert_failed/);
        assert.ok(tsRes.manualCommand && /operator/i.test(tsRes.manualCommand));
        assert.ok(Array.isArray(tsRes.steps) && tsRes.steps.length > 0);
      } finally {
        await rm(tmpMc, { recursive: true, force: true });
      }
    });
  });

  describe('repairSsh', () => {
    it('reports ok for empty hosts, warns when store missing, and surfaces EACCES guidance', async () => {
      const noStore = await repair('ssh', { sshService: makeMockService('ssh') });
      assert.equal(findCheck(noStore, 'ssh_hosts')?.status, 'warn');

      const emptyRes = await repair('ssh', {
        sshService: makeMockService('ssh'),
        hostStore: {
          listHosts: () => [],
          getSettings: () => ({ knownHostKeys: {} }),
        },
      });
      assert.equal(emptyRes.ok, true);
      assert.equal(findCheck(emptyRes, 'ssh_hosts')?.status, 'ok');

      const eaccesRes = await repair('ssh', {
        sshService: makeMockService('ssh'),
        platform: 'linux',
        dataDir: '/home/u/.local-mcp',
        hostStore: {
          listHosts: () => {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          },
        },
      });
      assert.equal(findCheck(eaccesRes, 'ssh_hosts')?.status, 'action_required');
      assert.match(eaccesRes.manualCommand ?? '', /sudo chown -R/);
    });

    it('probes enabled hosts when testSshHostFn is provided and classifies auth/host-key errors as action_required', async () => {
      const res = await repair('ssh', {
        sshService: makeMockService('ssh'),
        hostStore: {
          listHosts: () => [
            { id: 'ok1', name: 'Prod', host: '10.0.0.1', enabled: true },
            { id: 'auth1', name: 'AuthFail', host: '10.0.0.2', enabled: true },
            { id: 'down1', name: 'Offline', host: '10.0.0.3', enabled: true },
            { id: 'dis1', name: 'Disabled', host: '10.0.0.4', enabled: false },
          ],
          getSettings: () => ({ knownHostKeys: { '10.0.0.1:22': 'SHA256:abc' } }),
        },
        testSshHostFn: async (host) => {
          if (host.id === 'ok1') return { ok: true };
          if (host.id === 'auth1') return { ok: false, error: 'Host key fingerprint mismatch' };
          if (host.id === 'down1') throw new Error('ETIMEDOUT');
          throw new Error('should not probe disabled host');
        },
      });
      assert.equal(findCheck(res, 'ssh_hosts')?.status, 'ok');
      assert.match(findCheck(res, 'ssh_hosts')?.detail ?? '', /4 SSH host\(s\) \(3 enabled, 1 pinned host key/);
      assert.equal(findCheck(res, 'ssh_host:ok1')?.status, 'ok');
      assert.equal(findCheck(res, 'ssh_host:auth1')?.status, 'action_required');
      assert.equal(findCheck(res, 'ssh_host:down1')?.status, 'warn');
      assert.equal(findCheck(res, 'ssh_host:dis1'), undefined);
    });
  });
});
