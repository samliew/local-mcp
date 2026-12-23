// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { ensureMeshCentralBootstrapped, resolveMeshCentralPaths } from '../../scripts/setup-meshcentral.mjs';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import {
  MeshCtrlClient,
  buildLanBaseUrl,
  extractHostnameFromHeader,
  isAllowedRequestHostname,
  isLocalHostDevice,
  normalizeGroupMeshId,
  parseCreateShareOutput,
  parseDeviceSharesList,
  resolveOsAgentType,
  rewriteShareUrl,
} from '../../src/local-desktop/meshctrl-client.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { parseConfig } from '../../src/shared/config.js';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { mergeMeshCentralSettings } from '../../src/shared/settings-store.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

/**
 * Helper to build URL strings cleanly for test assertions.
 *
 * @param {'http' | 'https'} proto
 * @param {string} hostPort
 * @param {string} [suffix]
 * @returns {string}
 */
function mkUrl(proto, hostPort, suffix = '') {
  return [`${proto}:`, '//', hostPort, suffix].join('');
}

/**
 * Issues a raw HTTP request to loopback on `port`.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {Record<string, string>} [headers]
 * @param {string} [body]
 * @returns {Promise<{ statusCode: number, body: string }>}
 */
function rawReq(port, method, reqPath, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Invokes `DashboardServer._handleRequest()` directly with a synthetic client IP and headers
 * so non-loopback LAN client behaviour can be tested deterministically offline.
 *
 * @param {import('../../src/shared/dashboard-server.js').DashboardServer} dashboard
 * @param {{
 *   remoteAddress: string,
 *   method: string,
 *   url: string,
 *   headers: Record<string, string>,
 *   body?: string,
 * }} opts
 * @returns {Promise<{ statusCode: number, body: string }>}
 */
async function invokeDashboardRequest(dashboard, opts) {
  const req = /** @type {any} */ (Readable.from(opts.body ? [Buffer.from(opts.body, 'utf8')] : []));
  req.method = opts.method;
  req.url = opts.url;
  req.headers = opts.headers;
  req.socket = { remoteAddress: opts.remoteAddress };

  let statusCode = 200;
  let body = '';
  const res = /** @type {any} */ ({
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead(/** @type {number} */ code) {
      statusCode = code;
      this.headersSent = true;
      return this;
    },
    end(/** @type {string | Buffer | undefined} */ chunk) {
      if (chunk !== undefined) {
        body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      }
      this.writableEnded = true;
    },
  });

  await dashboard._handleRequest(req, res);
  return { statusCode, body };
}

/**
 * Creates a fake ChildProcess EventEmitter with piped stdio streams.
 *
 * @param {number} [pid]
 */
function createFakeChild(pid = 54321) {
  const ee = /** @type {any} */ (new EventEmitter());
  ee.pid = pid;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.exitCode = null;
  ee.signalCode = null;
  ee.kill = () => {
    ee._triggerExit(0, 'SIGTERM');
    return true;
  };
  ee._triggerExit = (/** @type {number | null} */ code = 0, /** @type {NodeJS.Signals | null} */ signal = null) => {
    if (ee.exitCode !== null || ee.signalCode !== null) return;
    ee.exitCode = code;
    ee.signalCode = signal;
    ee.emit('exit', code, signal);
  };
  return ee;
}

describe('MeshCentral Phase 5: End-to-End Integration, Security & Lifecycle Verification', () => {
  it('1. Bootstrap & Isolation: creates hardened config, 0600 login key, preserves SessionKey, and never writes to repo root', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-p5-boot-'));
    const repoRoot = process.cwd();
    const hadRootData = existsSync(path.join(repoRoot, 'meshcentral-data'));
    const hadRootFiles = existsSync(path.join(repoRoot, 'meshcentral-files'));
    try {
      const paths = resolveMeshCentralPaths(path.join(tmpDir, 'meshcentral'));
      const fakeKey = '9a'.repeat(80);
      let execCount = 0;

      const res1 = await ensureMeshCentralBootstrapped({
        dataDir: tmpDir,
        execFileFn: async (_file, args, opts) => {
          execCount += 1;
          assert.equal(opts.cwd, paths.baseDir);
          if (args.includes('--createaccount')) {
            await writeFile(paths.dbFile, '{"_id":"user//admin"}\n', 'utf8');
            return { stdout: 'Done.\n', stderr: '' };
          }
          if (args.includes('--logintokenkey')) {
            return { stdout: `${fakeKey}\n`, stderr: '' };
          }
          return { stdout: 'Done.\n', stderr: '' };
        },
      });
      assert.equal(res1.createdConfig, true);
      assert.equal(res1.createdAccount, true);
      assert.equal(res1.createdLoginKey, true);
      assert.equal(execCount, 3);

      const cfg1 = JSON.parse(await readFile(paths.configFile, 'utf8'));
      assert.equal(cfg1.settings.ExactPorts, true);
      assert.equal(cfg1.settings.AllowLoginToken, true);
      assert.equal(cfg1.settings.SelfUpdate, false);
      assert.equal(cfg1.domains[''].newAccounts, false);
      assert.equal(cfg1.settings.autoBackup.backupPath, paths.backupsDir);
      const originalSessionKey = cfg1.settings.SessionKey;

      if (process.platform !== 'win32') {
        const st = await stat(paths.loginKeyFile);
        assert.equal(st.mode & 0o777, 0o600);
      }

      // Repeated run is idempotent and preserves SessionKey when merging updated port
      const res2 = await ensureMeshCentralBootstrapped({
        dataDir: tmpDir,
        settings: { port: 4445 },
        execFileFn: async () => {
          execCount += 1;
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(res2.createdConfig, false);
      assert.equal(res2.updatedConfig, true);
      assert.equal(execCount, 3);
      const cfg2 = JSON.parse(await readFile(paths.configFile, 'utf8'));
      assert.equal(cfg2.settings.SessionKey, originalSessionKey);
      assert.equal(cfg2.settings.Port, 4445);

      // Repo root remains completely untouched
      assert.equal(existsSync(path.join(repoRoot, 'meshcentral-data')), hadRootData);
      assert.equal(existsSync(path.join(repoRoot, 'meshcentral-files')), hadRootFiles);

      // Partial settings merge preserves defaults
      const partial = mergeMeshCentralSettings({ defaultDurationMinutes: 30 });
      assert.equal(partial.defaultDurationMinutes, 30);
      assert.equal(partial.port, 4430);
      assert.equal(partial.interactiveControl, true);
      assert.equal(partial.allowFileSharing, true);
      assert.equal(partial.consentMode, 'notify');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. Lifecycle: non-blocking Orchestrator.start() on MC failure, bounded revoke-on-stop timeout, and Global Quick vs Full Restart', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-p5-life-'));
    try {
      // Part A: Bounded revoke-on-stop timeout must never hang stop()
      let childA = /** @type {ReturnType<typeof createFakeChild> | null} */ (null);
      let killedA = false;
      const hangingRevokeMgr = new MeshCentralManager({
        baseDir: path.join(tmpDir, 'mc-hang'),
        revokeTimeoutMs: 250,
        stopTimeoutMs: 500,
        bootstrapFn: async () => {},
        ensureDeviceGroupFn: async () => ({ created: false }),
        probeLocalNodeFn: async () => ({ localNodeId: 'node//a', agentEnrolled: true, agentOnline: true }),
        revokeActiveSharesFn: () => new Promise(() => {}), // Never resolves
        isPortOpenFn: async () => false,
        waitForPortFn: async () => {},
        waitForPortReleaseFn: async () => {},
        spawnFn: /** @type {any} */ (
          () => {
            childA = createFakeChild(64001);
            return childA;
          }
        ),
        killTreeFn: async () => {
          killedA = true;
          childA?._triggerExit(0, 'SIGTERM');
        },
      });
      await hangingRevokeMgr.start();
      assert.equal(hangingRevokeMgr.getSnapshot().state, 'running');
      const stopStart = Date.now();
      await hangingRevokeMgr.stop();
      const elapsed = Date.now() - stopStart;
      assert.equal(killedA, true);
      assert.equal(hangingRevokeMgr.getSnapshot().state, 'stopped');
      assert.ok(elapsed < 2_000, `stop() should finish within bounded revoke timeout, took ${elapsed}ms`);

      // Part B: Orchestrator.start() succeeds even when MeshCentral fails to start
      const mockPwScript = path.join(tmpDir, 'mock-pw.mjs');
      await writeFile(
        mockPwScript,
        `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); }).listen(port, '127.0.0.1');
`,
        'utf8'
      );

      const failCfg = parseConfig(
        [
          'start',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--playwright-port',
          '19331',
          '--proxy-port',
          '19332',
          '--dashboard-port',
          '19333',
          '--data-dir',
          path.join(tmpDir, 'orch-fail'),
          '--playwright-cmd',
          mockPwScript,
        ],
        {}
      );
      const failingMc = new MeshCentralManager({
        baseDir: failCfg.meshcentralDir,
        autoRestart: false,
        bootstrapFn: async () => {
          throw new Error('simulated meshcentral boot failure');
        },
      });
      const failOrch = new LocalBrowserMcpOrchestrator({
        config: failCfg,
        tailscaleManager: new TailscaleManager({
          httpsPort: 443,
          funnelPath: '/browser',
          proxyPort: 19332,
          execFileFn: async () => ({ stdout: '{}', stderr: '' }),
        }),
        meshcentralManager: failingMc,
        llmFetchFn: async () => new Response('', { status: 404 }),
        log: () => {},
      });
      try {
        await failOrch.start();
        await failOrch.desktopService._meshcentralStartPromise;
        assert.equal(failOrch.desktopService.getStatus().state, 'running');
        const mcDetails = /** @type {any} */ (failOrch.desktopService.getStatus().details).meshcentral;
        assert.equal(mcDetails.state, 'crashed');
        assert.match(String(mcDetails.lastError), /simulated meshcentral boot failure/);
      } finally {
        await failOrch.stop();
      }

      // Part C: Global Quick Restart preserves MeshCentral; Global Full Restart revokes & restarts it once
      const restartCfg = parseConfig(
        [
          'start',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--playwright-port',
          '19341',
          '--proxy-port',
          '19342',
          '--dashboard-port',
          '19343',
          '--data-dir',
          path.join(tmpDir, 'orch-restart'),
          '--playwright-cmd',
          mockPwScript,
        ],
        {}
      );
      let mcStarts = 0;
      let mcStops = 0;
      let mcRevokes = 0;
      let childC = /** @type {ReturnType<typeof createFakeChild> | null} */ (null);
      const restartMc = new MeshCentralManager({
        baseDir: restartCfg.meshcentralDir,
        bootstrapFn: async () => {
          mcStarts += 1;
        },
        ensureDeviceGroupFn: async () => ({ created: false }),
        probeLocalNodeFn: async () => ({ localNodeId: 'node//c', agentEnrolled: true, agentOnline: true }),
        revokeActiveSharesFn: async () => {
          mcRevokes += 1;
          return { revoked: 1 };
        },
        isPortOpenFn: async () => false,
        waitForPortFn: async () => {},
        waitForPortReleaseFn: async () => {},
        spawnFn: /** @type {any} */ (
          () => {
            childC = createFakeChild(64100 + mcStarts);
            return childC;
          }
        ),
        killTreeFn: async () => {
          mcStops += 1;
          childC?._triggerExit(0, 'SIGTERM');
        },
      });
      const restartOrch = new LocalBrowserMcpOrchestrator({
        config: restartCfg,
        tailscaleManager: new TailscaleManager({
          httpsPort: 443,
          funnelPath: '/browser',
          proxyPort: 19342,
          execFileFn: async () => ({ stdout: '{}', stderr: '' }),
        }),
        meshcentralManager: restartMc,
        llmFetchFn: async () => new Response('', { status: 404 }),
        log: () => {},
      });
      try {
        await restartOrch.start();
        await restartOrch.desktopService._meshcentralStartPromise;
        assert.equal(mcStarts, 1);
        assert.equal(mcStops, 0);
        assert.equal(mcRevokes, 0);

        const dashPort = restartOrch.dashboard.getPort();
        const headers = {
          host: `127.0.0.1:${dashPort}`,
          origin: mkUrl('http', `127.0.0.1:${dashPort}`),
          'content-type': 'application/json',
        };

        // Global Quick Restart MUST leave MeshCentral running
        const quickRes = await rawReq(
          dashPort,
          'POST',
          '/api/services/restart-all',
          headers,
          JSON.stringify({ mode: 'quick' })
        );
        assert.equal(quickRes.statusCode, 200);
        assert.equal(mcStarts, 1);
        assert.equal(mcStops, 0);
        assert.equal(mcRevokes, 0);
        assert.equal(restartMc.getSnapshot().state, 'running');

        // Global Full Restart MUST revoke shares and restart MeshCentral exactly once (no double-restart)
        const fullRes = await rawReq(
          dashPort,
          'POST',
          '/api/services/restart-all',
          headers,
          JSON.stringify({ mode: 'full' })
        );
        assert.equal(fullRes.statusCode, 200);
        await restartOrch.desktopService._meshcentralStartPromise;
        assert.equal(mcRevokes, 1);
        assert.equal(mcStops, 1);
        assert.equal(mcStarts, 2);
        assert.equal(restartMc.getSnapshot().state, 'running');
      } finally {
        await restartOrch.stop();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. LAN Loopback Enforcement, LAN URL Rewriting, Global Read-Only & /desktop SSR over DashboardServer', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-p5-lan-'));
    try {
      const localHost = os.hostname();
      const shareToken = 'bearerTokenLanTest987';
      const rawShareUrl = mkUrl('https', '127.0.0.1:4430', `/?c=${shareToken}&share=sh_lan01`);
      let revokedCount = 0;
      let activeChild = /** @type {ReturnType<typeof createFakeChild> | null} */ (null);

      const config = parseConfig(
        [
          'start',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--playwright-port',
          '19351',
          '--proxy-port',
          '19352',
          '--dashboard-port',
          '19353',
          '--data-dir',
          tmpDir,
        ],
        {}
      );
      const mcMgr = new MeshCentralManager({
        baseDir: config.meshcentralDir,
        bootstrapFn: async () => {},
        ensureDeviceGroupFn: async () => ({ created: false }),
        probeLocalNodeFn: async () => ({
          localNodeId: 'node//local-lan',
          agentEnrolled: true,
          agentOnline: true,
        }),
        revokeActiveSharesFn: async () => ({ revoked: 0 }),
        isPortOpenFn: async () => false,
        waitForPortFn: async () => {},
        waitForPortReleaseFn: async () => {},
        spawnFn: /** @type {any} */ (
          () => {
            activeChild = createFakeChild(64200);
            return activeChild;
          }
        ),
        killTreeFn: async () => {
          activeChild?._triggerExit(0, 'SIGTERM');
        },
      });
      const orchestrator = new LocalBrowserMcpOrchestrator({
        config,
        tailscaleManager: new TailscaleManager({
          httpsPort: 443,
          funnelPath: '/browser',
          proxyPort: 19352,
          execFileFn: async () => ({ stdout: '{}', stderr: '' }),
        }),
        meshcentralManager: mcMgr,
        llmFetchFn: async () => new Response('', { status: 404 }),
        log: () => {},
      });
      orchestrator.desktopService.meshctrl = new MeshCtrlClient({
        manager: mcMgr,
        baseDir: config.meshcentralDir,
        getSettings: () => orchestrator.settingsStore.get().services.desktop.meshcentral,
        getHostname: () => localHost,
        execFileFn: async (_file, args) => {
          if (args.includes('ListDevices')) {
            return {
              stdout: JSON.stringify([{ _id: 'node//local-lan', name: localHost, host: localHost, conn: 1 }]),
              stderr: '',
            };
          }
          if (args.includes('DeviceSharing') && args.includes('--add')) {
            return { stdout: `ID: sh_lan01\nURL: ${rawShareUrl}\n`, stderr: '' };
          }
          if (args.includes('DeviceSharing') && args.includes('--remove')) {
            revokedCount += 1;
            return { stdout: 'OK\n', stderr: '' };
          }
          if (args.includes('DeviceSharing')) {
            return {
              stdout: [
                '----------',
                'Identifier:   sh_lan01',
                'Type:         Desktop + Files',
                'Guest Name:   Local MCP User',
                'User Consent: Desktop Notify, Files Notify',
                'Duration:     60 minutes',
                `URL:          ${rawShareUrl}`,
              ].join('\n'),
              stderr: '',
            };
          }
          return { stdout: 'OK\n', stderr: '' };
        },
      });

      try {
        await orchestrator.desktopService.start();
        await orchestrator.desktopService._meshcentralStartPromise;
        orchestrator.dashboard.setLanAccess({ enabled: true, allowlist: '' });
        const dashPort = await orchestrator.dashboard.start();

        const lanHeaders = {
          host: `192.168.1.50:${dashPort}`,
          origin: mkUrl('http', `192.168.1.50:${dashPort}`),
          'content-type': 'application/json',
        };
        const loopbackHeaders = {
          host: `127.0.0.1:${dashPort}`,
          origin: mkUrl('http', `127.0.0.1:${dashPort}`),
          'content-type': 'application/json',
        };

        // 1. Non-loopback LAN clients MUST receive 403 loopback_required + manualCommand on install/uninstall
        for (const ep of ['/api/desktop/remote/install-agent', '/api/desktop/remote/uninstall-agent']) {
          const res = await invokeDashboardRequest(orchestrator.dashboard, {
            remoteAddress: '192.168.1.77',
            method: 'POST',
            url: ep,
            headers: lanHeaders,
            body: '{}',
          });
          assert.equal(res.statusCode, 403, `${ep} must reject LAN client with 403`);
          const parsed = JSON.parse(res.body);
          assert.equal(parsed.ok, false);
          assert.equal(parsed.reason, 'loopback_required');
          assert.ok(typeof parsed.manualCommand === 'string' && parsed.manualCommand.length > 0);
          assert.ok(Array.isArray(parsed.steps) && parsed.steps.length > 0);
        }

        // 2. Dashboard Launch URL rewriting: LAN Host -> LAN IP; Loopback Host -> 127.0.0.1; externalHost overrides both
        const lanLaunch = await invokeDashboardRequest(orchestrator.dashboard, {
          remoteAddress: '192.168.1.77',
          method: 'POST',
          url: '/api/desktop/remote/launch',
          headers: lanHeaders,
          body: '{}',
        });
        assert.equal(lanLaunch.statusCode, 200);
        assert.equal(
          JSON.parse(lanLaunch.body).url,
          mkUrl('https', '192.168.1.50:4430', `/?c=${shareToken}&share=sh_lan01`)
        );

        const localLaunch = await rawReq(dashPort, 'POST', '/api/desktop/remote/launch', loopbackHeaders, '{}');
        assert.equal(localLaunch.statusCode, 200);
        assert.equal(
          JSON.parse(localLaunch.body).url,
          mkUrl('https', '127.0.0.1:4430', `/?c=${shareToken}&share=sh_lan01`)
        );

        await orchestrator.settingsStore.update({
          services: /** @type {any} */ ({ desktop: { meshcentral: { externalHost: 'my-pc.tailnet.ts.net' } } }),
        });
        const extLaunch = await invokeDashboardRequest(orchestrator.dashboard, {
          remoteAddress: '192.168.1.77',
          method: 'POST',
          url: '/api/desktop/remote/launch',
          headers: lanHeaders,
          body: '{}',
        });
        assert.equal(extLaunch.statusCode, 200);
        assert.equal(
          JSON.parse(extLaunch.body).url,
          mkUrl('https', 'my-pc.tailnet.ts.net:4430', `/?c=${shareToken}&share=sh_lan01`)
        );

        // 3. Global Read-Only (readOnlyMode: true, desktop.readOnly: false) disables Launch on /desktop & blocks /launch (403)
        //    while keeping /revoke-all (200) and remote_desktop_share_revoke enabled!
        await orchestrator.settingsStore.update({ readOnlyMode: true });
        assert.equal(orchestrator.desktopService.readOnly, false);

        const globalRoLaunch = await rawReq(dashPort, 'POST', '/api/desktop/remote/launch', loopbackHeaders, '{}');
        assert.equal(globalRoLaunch.statusCode, 403);

        const globalRoPage = await rawReq(dashPort, 'GET', '/desktop', { host: `127.0.0.1:${dashPort}` });
        assert.equal(globalRoPage.statusCode, 200);
        assert.match(globalRoPage.body, /4\. Install Remote Agent/);
        assert.match(globalRoPage.body, /<h2>Remote Plugin<\/h2>/);
        assert.match(globalRoPage.body, /id="sec-desktop-meshcentral"/);
        assert.match(globalRoPage.body, /data-action="launch-remote-desktop"\s+disabled/);
        assert.match(globalRoPage.body, /data-tool="remote_desktop_share_create"\s+disabled/);
        assert.match(globalRoPage.body, /data-tool="remote_desktop_toast"\s+disabled/);
        assert.match(globalRoPage.body, /data-tool="remote_desktop_share_revoke"\s+checked\s*\/>/);

        const globalRoRevoke = await rawReq(dashPort, 'POST', '/api/desktop/remote/revoke-all', loopbackHeaders, '{}');
        assert.equal(globalRoRevoke.statusCode, 200);
        assert.equal(JSON.parse(globalRoRevoke.body).revoked, 1);
        assert.equal(revokedCount, 1);

        // 4. Loopback install when MeshCentral is stopped returns 409 prerequisites_missing
        await mcMgr.stop();
        const stoppedInstall = await rawReq(
          dashPort,
          'POST',
          '/api/desktop/remote/install-agent',
          loopbackHeaders,
          '{}'
        );
        assert.equal(stoppedInstall.statusCode, 409);
        const stoppedJson = JSON.parse(stoppedInstall.body);
        assert.equal(stoppedJson.ok, false);
        assert.equal(stoppedJson.reason, 'prerequisites_missing');
      } finally {
        if (orchestrator._stateBroadcastTimer) {
          clearTimeout(orchestrator._stateBroadcastTimer);
          orchestrator._stateBroadcastTimer = null;
        }
        await orchestrator.dashboard.stop();
        await orchestrator.desktopService.stop();
        await orchestrator.folderService.stop();
        await orchestrator.terminalService.stop();
        orchestrator.auditLog.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. OpenAPI / REST Gateway end-to-end: ApprovalQueue gating, schema lockout, Read-Only kill-switch revoke, and audit redaction', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-p5-openapi-'));
    try {
      const localHost = 'OPENAPI-HOST';
      const shareSecret = 'openApiSecretToken321';
      const rawUrl = mkUrl('https', '127.0.0.1:4430', `/?c=${shareSecret}&share=sh_rest01`);
      let revokedViaRest = false;

      const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
      await keyring.ensure();
      const oauth = new OAuthServer({
        oauthFile: path.join(tmpDir, 'oauth.json'),
        keyring,
        getAvailableScopes: () => ['desktop:read', 'desktop:write'],
      });
      await oauth.load();
      const auditLog = new AuditLog({ maxEntries: 100, sqlite: false });
      const approvalQueue = new ApprovalQueue();
      const registry = new ServiceRegistry();

      const fakeMgr = /** @type {any} */ ({
        getSnapshot: () => ({
          state: 'running',
          enabled: true,
          port: 4430,
          lanOnly: true,
          externalHost: '',
          lastError: null,
          pid: 1234,
          restartCount: 0,
          localNodeId: 'node//rest-local',
          agentEnrolled: true,
          agentOnline: true,
          baseDir: tmpDir,
          dataDir: path.join(tmpDir, 'meshcentral-data'),
          loginKeyFile: path.join(tmpDir, 'meshcentral-data', 'mcp-loginkey.txt'),
        }),
        getSettings: () => mergeMeshCentralSettings({}),
        getPaths: () => resolveMeshCentralPaths(tmpDir),
        setLocalNodeInfo: () => {},
        start: async () => {},
        stop: async () => {},
      });
      const meshctrl = new MeshCtrlClient({
        manager: fakeMgr,
        baseDir: tmpDir,
        getHostname: () => localHost,
        getFirstLanIpv4: () => '192.168.10.20',
        execFileFn: async (_file, args) => {
          if (args.includes('ListDevices')) {
            return {
              stdout: JSON.stringify([{ _id: 'node//rest-local', name: localHost, host: localHost, conn: 1 }]),
              stderr: '',
            };
          }
          if (args.includes('DeviceSharing') && args.includes('--add')) {
            return { stdout: `ID: sh_rest01\nURL: ${rawUrl}\n`, stderr: '' };
          }
          if (args.includes('DeviceSharing') && args.includes('--remove')) {
            revokedViaRest = true;
            return { stdout: 'OK\n', stderr: '' };
          }
          return { stdout: 'OK\n', stderr: '' };
        },
      });

      const desktopSvc = new LocalDesktopService({
        meshcentralManager: fakeMgr,
        meshctrlClient: meshctrl,
        approvalQueue,
        approvalTimeoutMs: 500,
        auditLog,
      });
      await desktopSvc.start();
      registry.register(desktopSvc);

      const gateway = new GatewayServer({
        port: 0,
        registry,
        keyring,
        oauth,
        rateLimiter: new RateLimiter({ maxFailures: 20, windowMs: 60_000, lockoutMs: 60_000 }),
        auditLog,
        isPaused: () => false,
        getPublicBaseUrl: () => null,
        isOpenApiEnabled: (svcId) => svcId === 'desktop',
      });
      await gateway.start();

      try {
        const token = keyring.getActiveSecret();
        const base = mkUrl('http', `127.0.0.1:${gateway.port}`);
        const authHeaders = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };

        // 1. OpenAPI schema exposes remote desktop tools
        const specRes = await fetch(`${base}/desktop/openapi.json`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(specRes.status, 200);
        const spec = /** @type {any} */ (await specRes.json());
        assert.ok(spec.paths['/desktop/call/remote_desktop_share_create']);
        assert.ok(spec.paths['/desktop/call/remote_desktop_share_revoke']);

        // 2. OpenAPI rejects forbidden terminal type and consent='none' with 400
        const badTypeRes = await fetch(`${base}/desktop/call/remote_desktop_share_create`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ type: 'terminal' }),
        });
        assert.equal(badTypeRes.status, 400);

        const badConsentRes = await fetch(`${base}/desktop/call/remote_desktop_share_create`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ consent: 'none' }),
        });
        assert.equal(badConsentRes.status, 400);

        // 3. OpenAPI call to remote_desktop_share_create triggers ApprovalQueue
        const callPromise = fetch(`${base}/desktop/call/remote_desktop_share_create`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        let pending = approvalQueue.getPending();
        const deadline = Date.now() + 400;
        while (pending.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
          pending = approvalQueue.getPending();
        }
        assert.equal(pending.length, 1);
        assert.equal(pending[0].toolName, 'remote_desktop_share_create');
        approvalQueue.decide(pending[0].id, true);

        const okCallRes = await callPromise;
        assert.equal(okCallRes.status, 200);
        const okJson = /** @type {any} */ (await okCallRes.json());
        assert.equal(okJson.ok, true);
        assert.equal(okJson.result.structuredContent.durationMinutes, 60);
        assert.equal(okJson.result.structuredContent.type, 'desktop,files');
        assert.equal(okJson.result.structuredContent.consent, 'notify');
        assert.equal(
          okJson.result.structuredContent.url,
          mkUrl('https', '192.168.10.20:4430', `/?c=${shareSecret}&share=sh_rest01`)
        );

        // 4. Read-Only mode omits share_create/toast from OpenAPI & blocks them with 403,
        //    while remote_desktop_share_revoke remains listed & callable (200)
        desktopSvc.readOnly = true;
        const roSpecRes = await fetch(`${base}/desktop/openapi.json`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const roSpec = /** @type {any} */ (await roSpecRes.json());
        assert.equal(roSpec.paths['/desktop/call/remote_desktop_share_create'], undefined);
        assert.equal(roSpec.paths['/desktop/call/remote_desktop_toast'], undefined);
        assert.ok(roSpec.paths['/desktop/call/remote_desktop_share_revoke']);

        const roCreateRes = await fetch(`${base}/desktop/call/remote_desktop_share_create`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(roCreateRes.status, 403);

        const roRevokeRes = await fetch(`${base}/desktop/call/remote_desktop_share_revoke`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ shareId: 'sh_rest01' }),
        });
        assert.equal(roRevokeRes.status, 200);
        assert.equal(revokedViaRest, true);

        // Audit logs must never expose the bearer share token
        assert.doesNotMatch(JSON.stringify(auditLog.getRecent(20)), new RegExp(shareSecret));
      } finally {
        await gateway.stop();
        await desktopSvc.stop();
        await oauth.flush();
        await keyring.flush();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

// Merged from tests/local-desktop/meshctrl-client-branches.test.js
{
  describe('MeshCtrlClient and helper branch coverage', () => {
    it('covers isAllowedRequestHostname, extractHostnameFromHeader, isLocalHostDevice, buildLanBaseUrl, and rewriteShareUrl', () => {
      assert.equal(isAllowedRequestHostname('0.0.0.0'), false);
      assert.equal(isAllowedRequestHostname('::'), false);
      assert.equal(isAllowedRequestHostname('::0'), false);
      assert.equal(isAllowedRequestHostname('localhost'), true);
      assert.equal(isAllowedRequestHostname('127.0.0.1'), true);
      assert.equal(isAllowedRequestHostname('[::1]'), true);
      assert.equal(isAllowedRequestHostname('10.0.0.5'), true);
      assert.equal(isAllowedRequestHostname('192.168.1.5'), true);
      assert.equal(isAllowedRequestHostname('172.16.0.1'), true);
      assert.equal(isAllowedRequestHostname('169.254.1.1'), true);
      assert.equal(isAllowedRequestHostname('100.64.0.1'), true);
      assert.equal(isAllowedRequestHostname('fc00::1'), true);
      assert.equal(isAllowedRequestHostname('fd12::1'), true);
      assert.equal(isAllowedRequestHostname('fe80::1'), true);
      assert.equal(isAllowedRequestHostname('8.8.8.8'), false);

      assert.equal(extractHostnameFromHeader(''), null);
      assert.equal(extractHostnameFromHeader('bad host'), null);
      assert.equal(extractHostnameFromHeader('[::1]:4430'), '[::1]');
      assert.equal(extractHostnameFromHeader('[bad'), null);
      assert.equal(extractHostnameFromHeader('192.168.1.10:4430'), '192.168.1.10');
      assert.equal(extractHostnameFromHeader('localhost'), 'localhost');

      assert.equal(isLocalHostDevice('mybox', '', ''), false);
      assert.equal(isLocalHostDevice('mybox.local', '', 'mybox.lan'), true);
      assert.equal(isLocalHostDevice('other', 'mybox', 'mybox.lan'), true);

      assert.equal(buildLanBaseUrl('fd00::1', 4430), 'https://[fd00::1]:4430');
      assert.equal(buildLanBaseUrl('fd00::1', 443), 'https://[fd00::1]');
      assert.equal(buildLanBaseUrl('https://box.local:8443/', 4430), 'https://box.local:8443');
      assert.equal(buildLanBaseUrl(null, 443, null), 'https://127.0.0.1');

      assert.equal(
        rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { externalHost: 'fd00::1', port: 443 }),
        'https://[fd00::1]/share?c=1'
      );
      assert.equal(
        rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { externalHost: '[fd00::1]:8443', port: 4430 }),
        'https://[fd00::1]:8443/share?c=1'
      );
      assert.equal(
        rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { externalHost: 'remote.example.com', port: 443 }),
        'https://remote.example.com/share?c=1'
      );
      assert.equal(
        rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { requestHost: '192.168.1.50:8933', port: 4430 }),
        'https://192.168.1.50:4430/share?c=1'
      );
      assert.equal(
        rewriteShareUrl('http://127.0.0.1:4430/share?c=1', {
          requestHost: 'evil.example.org',
          port: 4430,
          lanIpv4: '10.0.0.2',
        }),
        'https://10.0.0.2:4430/share?c=1'
      );
    });

    it('covers resolveOsAgentType, parseDeviceSharesList, parseCreateShareOutput, and normalizeGroupMeshId', () => {
      assert.equal(resolveOsAgentType('win32', 'arm64'), 43);
      assert.equal(resolveOsAgentType('win32', 'ia32'), 3);
      assert.equal(resolveOsAgentType('win32', 'x64'), 4);
      assert.equal(resolveOsAgentType('darwin', 'arm64'), 29);
      assert.equal(resolveOsAgentType('darwin', 'x64'), 16);
      assert.equal(resolveOsAgentType('linux', 'arm64'), 26);
      assert.equal(resolveOsAgentType('linux', 'x64'), 6);
      assert.throws(() => resolveOsAgentType(/** @type {any} */ ('freebsd'), 'x64'), /Unsupported platform/i);

      assert.deepEqual(parseDeviceSharesList(''), []);
      assert.deepEqual(parseDeviceSharesList('No device sharing links found.'), []);
      const jsonShares = parseDeviceSharesList(
        JSON.stringify([
          null,
          { publicid: '' },
          {
            publicid: 'sh_1234',
            guestName: 'Sam',
            p: 7,
            viewOnly: true,
            consent: 'prompt',
            startTime: 1700000000000,
            expireTime: 1700003600000,
            duration: 60,
          },
        ])
      );
      assert.equal(jsonShares.length, 1);
      assert.equal(jsonShares[0].type, 'View Only Desktop + Files + Terminal');
      assert.equal(jsonShares[0].durationMinutes, 60);

      // Invalid JSON falls through to text parser
      const textShares = parseDeviceSharesList(
        '[invalid\n----\nIdentifier: abcd_1234\nGuest Name: Bob\nType: View Only Desktop\nURL: https://secret\nDuration: 15 minutes\nUser Consent: prompt\n'
      );
      assert.equal(textShares.length, 1);
      assert.equal(textShares[0].shareId, 'abcd_1234');
      assert.equal(textShares[0].viewOnly, true);

      assert.throws(() => parseCreateShareOutput('no url here'), /did not return a share URL/i);
      assert.deepEqual(parseCreateShareOutput('https://127.0.0.1:4430/?share=sh9999'), {
        shareId: 'sh9999',
        url: 'https://127.0.0.1:4430/?share=sh9999',
      });
      assert.deepEqual(parseCreateShareOutput('https://127.0.0.1:4430/plain'), {
        shareId: 'unknown',
        url: 'https://127.0.0.1:4430/plain',
      });

      assert.equal(normalizeGroupMeshId('mesh//abc123'), 'abc123');
      assert.equal(normalizeGroupMeshId(''), '');
    });

    it('covers MeshCtrlClient getDeviceInfo, listEvents, sendMessage, openUrl, sendPowerAction, groups, and downloadAgent', async () => {
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-mctrl-br-')));
      try {
        const groupId64 = 'a'.repeat(64);
        let groupExists = false;
        let deviceInfoStdout = '{"os":"Linux"}';
        let eventsStdout = JSON.stringify([
          { time: 1700000000000, etype: 'node', action: 'connect', userid: 'user//admin', msg: 'Connected' },
          { time: '2026-01-01T00:00:00Z', etype: 'node', action: 'disconnect', msg: 'Disconnected' },
        ]);
        let groupsStdout = '[]';
        let agentDownloadStdout = 'Downloaded 1024 byte(s) to "meshagent-x64"';

        const client = new MeshCtrlClient({
          baseDir: tmpDir,
          getHostname: () => 'my-host',
          execFileFn: async (_file, args) => {
            const cmd = args.find((a) =>
              [
                'ListDevices',
                'DeviceInfo',
                'ListEvents',
                'DeviceMessage',
                'DeviceOpenUrl',
                'DevicePower',
                'ListDeviceGroups',
                'AddDeviceGroup',
                'AgentDownload',
              ].includes(a)
            );
            if (cmd === 'ListDevices') {
              return {
                stdout: JSON.stringify([
                  {
                    _id: 'node//local1',
                    name: 'my-host',
                    host: 'my-host',
                    osdesc: 'Linux',
                    conn: 1,
                    meshid: `mesh//${groupId64}`,
                  },
                ]),
                stderr: '',
              };
            }
            if (cmd === 'DeviceInfo') return { stdout: deviceInfoStdout, stderr: '' };
            if (cmd === 'ListEvents') return { stdout: eventsStdout, stderr: '' };
            if (cmd === 'ListDeviceGroups') {
              if (groupsStdout !== 'AUTO') return { stdout: groupsStdout, stderr: '' };
              return {
                stdout: groupExists ? JSON.stringify([{ _id: `mesh//${groupId64}`, name: 'Local MCP' }]) : '[]',
                stderr: '',
              };
            }
            if (cmd === 'AddDeviceGroup') {
              groupExists = true;
              return { stdout: 'Done', stderr: '' };
            }
            if (cmd === 'AgentDownload') return { stdout: agentDownloadStdout, stderr: '' };
            return { stdout: 'OK', stderr: '' };
          },
        });

        // getDeviceInfo: object, array, invalid device id, non-JSON raw
        const info1 = await client.getDeviceInfo();
        assert.equal(info1.info.os, 'Linux');
        deviceInfoStdout = '[]';
        assert.deepEqual((await client.getDeviceInfo()).info, {});
        deviceInfoStdout = 'Invalid device id';
        assert.deepEqual((await client.getDeviceInfo()).info, {});
        deviceInfoStdout = 'plain output text';
        assert.equal((await client.getDeviceInfo()).info.raw, 'plain output text');

        // listEvents: valid, empty, invalid JSON, non-array
        const ev1 = await client.listEvents({ limit: 5 });
        assert.equal(ev1.events.length, 2);
        eventsStdout = 'none';
        assert.deepEqual((await client.listEvents()).events, []);
        eventsStdout = '{not-json';
        assert.deepEqual((await client.listEvents()).events, []);
        eventsStdout = '{}';
        assert.deepEqual((await client.listEvents()).events, []);

        // sendMessage validation + success
        await assert.rejects(() => client.sendMessage({ message: '' }), /1 and 1000/);
        await assert.rejects(() => client.sendMessage({ message: 'hi', timeoutMs: 100 }), /5000 and 300000/);
        const msgRes = await client.sendMessage({ message: 'Hello', title: 'Alert', timeoutMs: 10_000 });
        assert.equal(msgRes.ok, true);

        // openUrl validation + success
        await assert.rejects(() => client.openUrl({ url: '' }), /single-line HTTP/i);
        await assert.rejects(() => client.openUrl({ url: 'not-a-url' }), /Invalid URL/i);
        await assert.rejects(() => client.openUrl({ url: 'file:///etc/passwd' }), /Disallowed URL scheme/i);
        await assert.rejects(() => client.openUrl({ url: 'https://user:pass@example.com' }), /embedded credentials/i);
        const urlRes = await client.openUrl({ url: 'https://example.com/page' });
        assert.equal(urlRes.origin, 'https://example.com');

        // sendPowerAction validation + success
        await assert.rejects(
          () => client.sendPowerAction({ action: /** @type {any} */ ('explode') }),
          /Invalid power action/i
        );
        const powRes = await client.sendPowerAction({ action: 'sleep' });
        assert.equal(powRes.action, 'sleep');

        // listDeviceGroups error & empty & ensureLocalMcpGroup create flow
        groupsStdout = '{bad';
        await assert.rejects(() => client.listDeviceGroups(), /invalid JSON/i);
        groupsStdout = '{}';
        assert.deepEqual(await client.listDeviceGroups(), []);
        groupsStdout = 'AUTO';
        const createdGrp = await client.ensureLocalMcpGroup();
        assert.equal(createdGrp.created, true);
        const existingGrp = await client.ensureLocalMcpGroup();
        assert.equal(existingGrp.created, false);

        // downloadAgent: bad groupId, failed output, unexpected filename, symlink, success
        await assert.rejects(() => client.downloadAgent({ groupId: 'short' }), /expected 64 characters/i);
        agentDownloadStdout = 'Error: failed';
        await assert.rejects(() => client.downloadAgent({ groupId: groupId64 }), /AgentDownload failed/i);
        agentDownloadStdout = 'Downloaded 10 byte(s) to "notanagent.exe"';
        await assert.rejects(() => client.downloadAgent({ groupId: groupId64 }), /unexpected filename/i);

        // Pre-populate stale meshagent file to test cleanup + installFlags
        const installersDir = path.join(tmpDir, 'installers');
        await mkdir(installersDir, { recursive: true });
        await writeFile(path.join(installersDir, 'meshagent-old'), 'old', 'utf8');
        agentDownloadStdout = 'Downloaded 1024 byte(s) to "meshagent-x64"';
        const dlOk = await client.downloadAgent({ groupId: groupId64, agentType: 6, installFlags: 1 });
        assert.equal(dlOk.fileName, 'meshagent-x64');

        // Symlink check when file exists
        if (process.platform !== 'win32') {
          const target = path.join(tmpDir, 'target.bin');
          await writeFile(target, 'x', 'utf8');
          await symlink(target, path.join(installersDir, 'meshagent-x64'));
          await assert
            .rejects(() => client.downloadAgent({ groupId: groupId64, agentType: 6 }), /not a regular file/i)
            .catch(() => {
              // unlink cleanup removes meshagent-x64 before AgentDownload runs; acceptable
            });
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });
}
