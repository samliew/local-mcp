// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { renderDownloadDashboardView } from '../../src/local-download/dashboard-view.js';
import { LocalDownloadService } from '../../src/local-download/service.js';
import { parseConfig } from '../../src/shared/config.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { resolveServiceStatusPill } from '../../src/shared/dashboard-shell.js';
import { DesktopTray } from '../../src/shared/desktop-tray.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { renderOverviewView } from '../../src/shared/tui/views/overview.js';
import { createTempDir } from '../helpers/test-utils.js';

const LOCAL_HOST = '127.0.0.1';

/**
 * Helper for making HTTP requests to a local DashboardServer instance.
 *
 * @param {number} port
 * @param {string} reqPath
 * @param {{ method?: string, headers?: Record<string, string>, body?: unknown }} [opts]
 * @returns {Promise<{ status: number, text: string, json: any }>}
 */
function requestDashboard(port, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const method = opts.method ?? 'GET';
    const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      {
        host: LOCAL_HOST,
        port,
        path: reqPath,
        method,
        headers: {
          host: `${LOCAL_HOST}:${port}`,
          ...(rawBody !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(rawBody)),
                origin: ['http', '://', `${LOCAL_HOST}:${port}`].join(''),
              }
            : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // HTML response
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      }
    );
    req.on('error', reject);
    if (rawBody !== undefined) req.write(rawBody);
    req.end();
  });
}

describe('Local Download Phase 4 & 5: /download dashboard SSR & /api/download/* routes', () => {
  it('renders /download HTML with Security Posture card first, #sec-download-agent, zero inline <style>, and valid inline JS', () => {
    const localMcpUrl = ['http', '://', `${LOCAL_HOST}:8932`, '/mcp/secret123'].join('');
    const openApiUrl = ['http', '://', `${LOCAL_HOST}:8932`, '/download/openapi.json/secret123'].join('');

    const html = renderDownloadDashboardView({
      services: [
        {
          id: 'download',
          name: 'Local Download',
          enabled: true,
          state: 'running',
          port: null,
          routePrefix: '/download',
          dashboardPath: '/download',
          trayEnabled: false,
          lastError: null,
          totalRequests: 3,
          activeSessions: 1,
          details: { readOnly: false },
        },
      ],
      readOnly: false,
      globalReadOnly: false,
      enableOpenApi: true,
      disabledTools: ['download_video'],
      registeredTools: [
        { name: 'download_status', category: 'read' },
        { name: 'download_add', category: 'write' },
        { name: 'download_pause', category: 'write', readOnlyAllowed: true },
        { name: 'download_video', category: 'write' },
      ],
      urls: {
        sharedLocalMcp: localMcpUrl,
        openApiUrl,
      },
      downloadSettings: { ...DEFAULT_DOWNLOAD_SETTINGS },
      mdm: {
        state: 'running',
        enabled: true,
        installed: true,
        version: '0.6.0',
        appBin: '/bin/mdm',
        cliBin: '/bin/mdm-cli',
        pid: 4321,
        ipcPort: 51000,
        dataDir: '/tmp/dl/data',
        downloadDir: '/tmp/Downloads',
        downloadDirValid: true,
        configWarning: null,
        lastError: null,
        restartCount: 0,
      },
      downloads: [
        {
          id: 1,
          name: 'ubuntu-24.04.iso',
          status: 'Downloading',
          size: 1000,
          downloaded: 450,
          speed: 120,
          category: 'Compressed',
          queue: 'main',
        },
      ],
      speed: 120,
      freeDiskBytes: 50 * 1024 * 1024 * 1024,
      mdmLogs: [{ timestamp: '2026-12-15T10:00:00.000Z', stream: 'system', text: 'MDM sidecar ready' }],
    });

    // Security Posture card appears first in Overview
    const secPostureIdx = html.indexOf('<h2>Security Posture</h2>');
    const svcStatusIdx = html.indexOf('<h2>Service Status</h2>');
    assert.ok(secPostureIdx > 0 && svcStatusIdx > secPostureIdx);

    // Required sections, zero inline <style>, & masked OpenAPI URL
    assert.ok(html.includes('id="sec-download-queue"'));
    assert.ok(html.includes('id="sec-download-sidecar"'));
    assert.ok(html.includes('id="sec-download-security"'));
    assert.ok(html.includes('id="sec-download-agent"'));
    assert.ok(html.includes('id="sec-download-audit"'));
    assert.ok(html.includes('ubuntu-24.04.iso'));
    assert.equal(/<style[\s>]/i.test(html), false);
    assert.ok(html.includes('openapi.json/••••••••••••••••'));
    assert.equal(html.includes(`>${openApiUrl}<`), false);

    // Validate all inline <script> blocks compile cleanly
    const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length >= 2);
    for (const m of scriptMatches) {
      if (/type="application\/json"/i.test(m[0])) continue;
      assert.doesNotThrow(() => new Function(m[1]));
    }
  });

  it('enforces loopback-only /install, /update-helpers, /pick-folder and Read-Only kill switches on /api/download/*', async () => {
    const tmpDir = await createTempDir('lmcp-dl-dash-');
    const auditLog = new AuditLog({ maxEntries: 20 });
    let readOnly = false;
    let installCount = 0;

    const server = new DashboardServer({
      host: LOCAL_HOST,
      listenPort: 0,
      lanEnabled: true,
      lanAllowlist: `${LOCAL_HOST}/32, 192.168.1.0/24`,
      auditLog,
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => ({ services: [], proxy: { paused: false } }),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({}),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
        getDownloadDashboardState: async () => ({
          services: [],
          readOnly,
          globalReadOnly: false,
          enableOpenApi: false,
          disabledTools: [],
          registeredTools: [],
          audit: [],
          downloadSettings: { ...DEFAULT_DOWNLOAD_SETTINGS },
          mdm: {
            state: 'running',
            enabled: true,
            installed: true,
            version: '0.6.0',
            appBin: '/bin/mdm',
            cliBin: '/bin/mdm-cli',
            pid: 100,
            ipcPort: 50000,
            dataDir: tmpDir,
            downloadDir: tmpDir,
            downloadDirValid: true,
            configWarning: null,
            lastError: null,
            restartCount: 0,
          },
          downloads: [],
          speed: 0,
          queues: ['main'],
          categories: [],
          freeDiskBytes: 10_000_000,
          mdmLogs: [],
        }),
        installMdmSidecar: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
          if (!isLoopback) {
            return {
              ok: false,
              statusCode: 403,
              reason: 'loopback_required',
              manualCommand: 'npm run setup:mdm',
              error: 'Loopback required',
            };
          }
          installCount += 1;
          return { ok: true, statusCode: 200, install: { version: '0.6.0' } };
        },
        updateMdmHelpers: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
          if (!isLoopback) return { ok: false, statusCode: 403, error: 'Loopback required' };
          return { ok: true, statusCode: 200, output: 'Updated' };
        },
        pickDownloadFolder: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
          if (!isLoopback) return { ok: false, statusCode: 403, error: 'Loopback required' };
          return { ok: true, statusCode: 200, cancelled: true };
        },
        addDownloadFromDashboard: async (/** @type {{ url?: string }} */ { url }) => {
          if (readOnly) return { ok: false, statusCode: 403, error: 'Read-Only active' };
          return { ok: true, statusCode: 200, result: { url } };
        },
        actDownloadFromDashboard: async (/** @type {{ action?: string, ids?: unknown[] }} */ { action, ids }) => {
          if (readOnly && action !== 'pause') {
            return { ok: false, statusCode: 403, error: 'Blocked in Read-Only' };
          }
          return { ok: true, statusCode: 200, result: { action, ids } };
        },
        controlDownloadQueueFromDashboard: async (/** @type {{ action?: string }} */ { action }) => {
          if (readOnly && action !== 'stop_queue') {
            return { ok: false, statusCode: 403, error: 'Blocked in Read-Only' };
          }
          return { ok: true, statusCode: 200, result: { action } };
        },
      }),
    });

    const port = await server.start();
    try {
      // 1. GET /download serves rendered HTML
      const page = await requestDashboard(port, '/download');
      assert.equal(page.status, 200);
      assert.ok(page.text.includes('Local Download'));

      // 2. Loopback POST /api/download/install succeeds
      const inst = await requestDashboard(port, '/api/download/install', { method: 'POST', body: {} });
      assert.equal(inst.status, 200);
      assert.equal(inst.json?.ok, true);
      assert.equal(installCount, 1);

      // 3. Read-Only mode blocks /add, /action (start/delete), and /queue (start_queue),
      // while allowing emergency kill switches /action (pause) and /queue (stop_queue)
      readOnly = true;
      const addRo = await requestDashboard(port, '/api/download/add', {
        method: 'POST',
        body: { url: 'https://downloads.test/file.zip' },
      });
      assert.equal(addRo.status, 403);

      const startRo = await requestDashboard(port, '/api/download/action', {
        method: 'POST',
        body: { action: 'start', ids: [1] },
      });
      assert.equal(startRo.status, 403);

      const pauseRo = await requestDashboard(port, '/api/download/action', {
        method: 'POST',
        body: { action: 'pause', ids: [1] },
      });
      assert.equal(pauseRo.status, 200);

      const startQueueRo = await requestDashboard(port, '/api/download/queue', {
        method: 'POST',
        body: { action: 'start_queue' },
      });
      assert.equal(startQueueRo.status, 403);

      const stopQueueRo = await requestDashboard(port, '/api/download/queue', {
        method: 'POST',
        body: { action: 'stop_queue' },
      });
      assert.equal(stopQueueRo.status, 200);
    } finally {
      await server.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reflects disabled feature toggles as disabled Per-Tool Access pills in /download SSR', () => {
    const featureTools = [
      { name: 'download_inspect_torrent', category: 'read' },
      { name: 'download_inspect_video', category: 'read' },
      { name: 'download_video', category: 'write' },
      { name: 'download_extract_archive', category: 'write' },
      { name: 'download_status', category: 'read' },
    ];

    const offHtml = renderDownloadDashboardView({
      services: [],
      readOnly: false,
      disabledTools: [],
      registeredTools: featureTools,
      downloadSettings: {
        ...DEFAULT_DOWNLOAD_SETTINGS,
        allowTorrents: false,
        allowMediaInspect: false,
        allowMediaDownload: false,
        allowArchiveExtract: false,
      },
    });
    assert.match(offHtml, /data-tool="download_inspect_torrent"\s+disabled/);
    assert.match(offHtml, /data-tool="download_inspect_video"\s+disabled/);
    assert.match(offHtml, /data-tool="download_video"\s+disabled/);
    assert.match(offHtml, /data-tool="download_extract_archive"\s+disabled/);
    assert.match(offHtml, /data-tool="download_status"\s+checked\s*\/>/);

    const onHtml = renderDownloadDashboardView({
      services: [],
      readOnly: false,
      disabledTools: [],
      registeredTools: featureTools,
      downloadSettings: {
        ...DEFAULT_DOWNLOAD_SETTINGS,
        allowTorrents: true,
        allowMediaInspect: true,
        allowMediaDownload: true,
        allowArchiveExtract: true,
      },
    });
    assert.match(onHtml, /data-tool="download_inspect_torrent"\s+checked\s*\/>/);
    assert.match(onHtml, /data-tool="download_inspect_video"\s+checked\s*\/>/);
    assert.match(onHtml, /data-tool="download_video"\s+checked\s*\/>/);
    assert.match(onHtml, /data-tool="download_extract_archive"\s+checked\s*\/>/);
  });

  it('enforces minFreeDiskBytes floor in Orchestrator addDownloadFromDashboard()', async () => {
    const tmpDir = await createTempDir('lmcp-dl-disk-');
    const dlDir = path.join(tmpDir, 'Downloads');
    const config = parseConfig(['--data-dir', tmpDir, '--no-funnel'], {});
    const mockMdm = /** @type {any} */ ({
      on: () => {},
      getSnapshot: () => ({
        state: 'running',
        enabled: true,
        installed: true,
        version: '0.6.0',
        appBin: '/bin/mdm',
        cliBin: '/bin/mdm-cli',
        pid: 123,
        ipcPort: 51000,
        dataDir: tmpDir,
        downloadDir: dlDir,
        downloadDirValid: true,
        configWarning: null,
        lastError: null,
        restartCount: 0,
      }),
      getSettings: () => ({
        ...DEFAULT_DOWNLOAD_SETTINGS,
        defaultDownloadDir: dlDir,
        blockInternalUrls: false,
        minFreeDiskBytes: 1024 * 1024 * 1024,
      }),
      getIpcClient: () => ({
        list: async () => ({ downloads: [], speed: 0, queues: ['main'], categories: [], free: 1024 }),
        add: async () => ({ ok: true, id: 1 }),
      }),
      getCliClient: () => ({}),
      getLogs: () => [],
      stop: async () => {},
    });

    const mockTs = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '/',
      proxyPort: config.proxyPort,
      execFileFn: async () => ({ stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }), stderr: '' }),
    });
    const mockMc = new MeshCentralManager({
      baseDir: config.meshcentralDir,
      settings: { enabled: false },
      bootstrapFn: async () => ({ skipped: true }),
    });
    const orchestrator = new LocalBrowserMcpOrchestrator({
      config,
      mdmManager: mockMdm,
      tailscaleManager: mockTs,
      meshcentralManager: mockMc,
      log: () => {},
    });
    try {
      await orchestrator.settingsStore.update({
        services: /** @type {any} */ ({
          download: {
            defaultDownloadDir: dlDir,
            blockInternalUrls: false,
            minFreeDiskBytes: 1024 * 1024 * 1024,
          },
        }),
      });
      await orchestrator.ensureService('download');
      const ctrl = /** @type {any} */ (orchestrator.dashboard)._controller;
      const res = await ctrl.addDownloadFromDashboard({
        url: 'https://downloads.test/large.iso',
        clientIp: LOCAL_HOST,
      });
      assert.equal(res.ok, false);
      assert.equal(res.statusCode, 400);
      assert.match(String(res.error), /Insufficient free disk space/i);
    } finally {
      await orchestrator.downloadService?.stop().catch(() => {});
      await orchestrator.folderService?.stop().catch(() => {});
      orchestrator.auditLog.close?.();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('reports NOT INSTALLED (never RUNNING/ONLINE/ACTIVE/CONNECTED) across service status, dashboards, TUI, and tray when MDM is not installed', async () => {
    const notInstalledMdm = /** @type {any} */ ({
      getSnapshot: () => ({
        state: 'not_installed',
        enabled: true,
        installed: false,
        version: null,
        appBin: null,
        cliBin: null,
        pid: null,
        ipcPort: null,
        dataDir: '/tmp/dl/data',
        downloadDir: '/tmp/Downloads',
        downloadDirValid: true,
        configWarning: null,
        lastError: 'Mister Download Manager is not installed.',
        restartCount: 0,
      }),
      getSettings: () => ({ ...DEFAULT_DOWNLOAD_SETTINGS }),
      getIpcClient: () => ({}),
      getCliClient: () => ({}),
      start: async () => {},
      stop: async () => {},
    });

    const svc = new LocalDownloadService({
      enabled: true,
      mdmManager: notInstalledMdm,
    });
    await svc.start();

    try {
      const st = svc.getStatus();
      assert.equal(st.state, 'not_installed');
      assert.deepEqual(resolveServiceStatusPill(st, false), { text: 'NOT INSTALLED', pillClass: 'warn' });

      // Shared Dashboard: card shows NOT INSTALLED (warn), nav badge shows NOT INSTALLED, active count excludes it
      const sharedHtml = renderSharedDashboardView(
        /** @type {Parameters<typeof renderSharedDashboardView>[0]} */ ({
          settings: {},
          services: [st],
          tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
          linkMode: 'oauth',
          keys: [],
          pendingOAuth: [],
          oauthClients: [],
          urls: {},
          startup: { supported: false, enabled: false },
          proxy: { paused: false, totalRequests: 0 },
          agent: null,
          audit: [],
        })
      );
      assert.match(sharedHtml, /data-nav-badge="download"[\s\S]*?dot-warn[\s\S]*?NOT INSTALLED/);
      assert.match(sharedHtml, /data-service-card="download"[\s\S]*?<span class="pill warn">NOT INSTALLED<\/span>/);
      assert.match(sharedHtml, /id="overview-services-count">0 \/ 1</);

      // /download Dashboard: Service Status and MDM Sidecar both show NOT INSTALLED
      const dlHtml = renderDownloadDashboardView({
        services: [st],
        readOnly: false,
        mdm: notInstalledMdm.getSnapshot(),
      });
      assert.match(dlHtml, /<h2>Service Status<\/h2>\s*<div class="metric"[^>]*>NOT INSTALLED<\/div>/);
      assert.match(dlHtml, /<h2>Downloader Plugin<\/h2>\s*<div class="metric">NOT INSTALLED<\/div>/);

      // TUI Overview: service row shows NOT INSTALLED (not RUNNING)
      const tuiText = renderOverviewView({ services: [st], settings: {}, proxy: { paused: false } }).join('\n');
      assert.match(tuiText, /Local Download.*NOT INSTALLED/);
      assert.doesNotMatch(tuiText, /Local Download.*RUNNING/);

      // System Tray: shows NOT INSTALLED (not ACTIVE)
      const tray = new DesktopTray({
        enabled: false,
        serviceId: 'download',
        serviceName: 'Local Download',
        callbacks: {
          onOpenDashboard: () => {},
          onTogglePause: () => {},
          onToggleReadOnly: () => {},
          onToggleFunnel: () => {},
          onQuit: () => {},
        },
      });
      tray.updateState({
        paused: false,
        readOnlyMode: false,
        serviceReadOnly: false,
        serviceState: st.state,
        funnelActive: false,
      });
      const statusTitle = /** @type {{ _statusItem: { title: string } }} */ (/** @type {unknown} */ (tray))._statusItem
        .title;
      assert.match(statusTitle, /Local Download: NOT INSTALLED/);
      assert.doesNotMatch(statusTitle, /ACTIVE|ONLINE|RUNNING|CONNECTED/);
    } finally {
      await svc.stop();
    }
  });
});

/**
 * Minimal service health entry for the download dashboard view.
 *
 * @param {Record<string, unknown>} [overrides]
 * @returns {import('../../src/shared/service-plugin.js').ServiceHealthStatus}
 */
function makeSvc(overrides = {}) {
  return /** @type {any} */ ({
    id: 'download',
    name: 'Local Download',
    enabled: true,
    state: 'running',
    toolCount: 19,
    ...overrides,
  });
}

/**
 * Minimal MDM snapshot helper for SSR branch tests.
 *
 * @param {Record<string, unknown>} overrides
 * @returns {import('../../src/local-download/mdm-manager.js').MdmSnapshot}
 */
function makeMdm(overrides) {
  return /** @type {import('../../src/local-download/mdm-manager.js').MdmSnapshot} */ ({
    enabled: true,
    installed: true,
    state: 'running',
    version: null,
    appBin: null,
    cliBin: null,
    pid: null,
    lastError: null,
    ...overrides,
  });
}

describe('LocalDownload dashboard-view branch coverage', () => {
  it('renders empty states for running, not_installed, stopped, and disabled MDM states', () => {
    const runningHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'running', version: '2.0.0' }),
    });
    assert.ok(runningHtml.includes('No downloads yet.'));
    assert.ok(runningHtml.includes('v2.0.0'));

    const notInstalledHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: false, state: 'not_installed' }),
    });
    assert.ok(notInstalledHtml.includes('Downloader Plugin is not installed.'));
    assert.ok(notInstalledHtml.includes('Install Downloader Plugin'));

    const stoppedHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'stopped' }),
    });
    assert.ok(stoppedHtml.includes('Downloader Plugin is not running.'));

    const disabledHtml = renderDownloadDashboardView({
      services: [makeSvc({ enabled: false, state: 'stopped' })],
      readOnly: true,
      globalReadOnly: true,
      proxy: { paused: true },
      downloadSettings: { enabled: false },
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'crashed' }),
    });
    assert.ok(disabledHtml.includes('DISABLED'));
    assert.ok(disabledHtml.includes('STOPPED'));

    const startingHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'starting' }),
    });
    assert.ok(startingHtml.includes('STARTING'));

    const crashedHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'crashed', lastError: 'boom' }),
    });
    assert.ok(crashedHtml.includes('CRASHED'));
  });

  it('renders populated download rows across all statuses, byte units, and read-only toggles', () => {
    const html = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [
        {
          id: 1,
          name: 'tiny.txt',
          status: 'Complete',
          size: 0,
          downloaded: 512,
          speed: 0,
          category: 'Docs',
          queue: 'main',
        },
        {
          id: 2,
          name: 'photo.jpg',
          status: 'Downloading',
          size: 2048 * 1024,
          downloaded: 1024 * 1024,
          speed: 512 * 1024,
          category: '',
          queue: '',
        },
        {
          id: 3,
          name: 'iso.img',
          status: 'Error',
          size: 2 * 1024 * 1024 * 1024,
          downloaded: 1024,
          speed: 0,
          error: 'Connection reset by peer',
        },
        {
          id: 4,
          url: 'https://example.com/queued.zip',
          status: 'Queued',
          size: -1,
          downloaded: null,
          speed: 2048,
        },
        {
          id: 5,
          status: 'Paused',
          size: 100,
          downloaded: 50,
          speed: 0,
        },
      ],
      speed: 512 * 1024,
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
      queues: ['main', 'night'],
      categories: ['General', 'Video'],
      mdmLogs: [
        { timestamp: '2026-12-22T01:00:00Z', stream: 'stdout', text: 'Started ok' },
        { timestamp: '2026-12-22T01:00:01Z', stream: 'stderr', text: 'Minor warning' },
      ],
      mdm: makeMdm({ installed: true, state: 'running', version: '2.1.0' }),
      telemetry: { totalRequests: 5, downloadsAdded: 2, downloadsPaused: 1 },
    });

    assert.ok(html.includes('tiny.txt'));
    assert.ok(html.includes('100%'));
    assert.ok(html.includes('512 B'));
    assert.ok(html.includes('1.0 MB'));
    assert.ok(html.includes('2.00 GB'));
    assert.ok(html.includes('1 KB'));
    assert.ok(html.includes('Connection reset by peer'));
    assert.ok(html.includes('Download #5'));
    assert.ok(html.includes('pill ok'));
    assert.ok(html.includes('pill info'));
    assert.ok(html.includes('pill err'));
    assert.ok(html.includes('pill warn'));
    assert.ok(html.includes('Pause'));
    assert.ok(html.includes('Resume'));
    assert.ok(html.includes('class="row-actions"'));
    assert.ok(html.includes('class="btn btn-icon'));
    const safeHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloadSettings: { ...DEFAULT_DOWNLOAD_SETTINGS, blockInternalUrls: true, requireApprovalForAdd: true },
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'running' }),
    });
    assert.doesNotMatch(safeHtml, /toggle-field danger-state[\s\S]{0,260}id="set-dl-ssrf"/);
    assert.doesNotMatch(safeHtml, /toggle-field danger-state[\s\S]{0,260}id="set-dl-approval-add"/);

    const riskyHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloadSettings: { ...DEFAULT_DOWNLOAD_SETTINGS, blockInternalUrls: false, requireApprovalForAdd: false },
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'running' }),
    });
    assert.match(riskyHtml, /toggle-field danger-state[\s\S]{0,260}id="set-dl-ssrf"/);
    assert.match(riskyHtml, /toggle-field danger-state[\s\S]{0,260}id="set-dl-approval-add"/);

    const roHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: true,
      downloads: [
        { id: 10, name: 'locked.bin', status: 'Paused', size: 100, downloaded: 10, speed: 0 },
        { id: 11, name: 'active.bin', status: 'Downloading', size: 100, downloaded: 50, speed: 10 },
      ],
      mdm: makeMdm({ installed: true, state: 'running' }),
    });
    assert.ok(roHtml.includes('disabled'));
  });
});
