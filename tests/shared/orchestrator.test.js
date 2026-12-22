// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getFreePort } from '../helpers/test-utils.js';
import { parseConfig } from '../../src/shared/config.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { buildRestartDaemonArgs, LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { writeLastBuildError } from '../../src/shared/self-repair.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

describe('LocalBrowserMcpOrchestrator end-to-end', () => {
  it('orchestrates child MCP process, auth proxy, dashboard, state.json, and idle Funnel auto-off', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-'));
    const [playwrightPort, proxyPort, dashboardPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
    const mockServerScript = path.join(tmpDir, 'mock-playwright-mcp.mjs');

    // Minimal loopback mock MCP HTTP server accepting --port <n> --host 127.0.0.1
    await writeFile(
      mockServerScript,
      `
import http from 'node:http';
const portIdx = process.argv.indexOf('--port');
const port = Number(process.argv[portIdx + 1]);
const server = http.createServer((req, res) => {
  if (req.url === '/mcp' && req.headers.host === '127.0.0.1:' + port) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    return;
  }
  res.writeHead(403);
  res.end('invalid host or path');
});
server.listen(port, '127.0.0.1', () => {
  console.log('Mock Playwright MCP listening on http://127.0.0.1:' + port);
});
`,
      'utf8'
    );

    let funnelOn = false;

    /** @type {import('../../src/shared/tailscale-manager.js').ExecFileRunner} */
    const fakeTailscaleExec = async (_file, args) => {
      if (args[0] === 'funnel' && args[1] === 'status') {
        const handlers = funnelOn
          ? {
              '/': { Proxy: 'http://127.0.0.1:9494' },
              '/browser': { Proxy: `http://127.0.0.1:${proxyPort}` },
            }
          : {
              '/': { Proxy: 'http://127.0.0.1:9494' },
            };
        return {
          stdout: JSON.stringify({
            Web: { 'sam-pc.pigeon-adelie.ts.net:443': { Handlers: handlers } },
            AllowFunnel: { 'sam-pc.pigeon-adelie.ts.net:443': true },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.pigeon-adelie.ts.net.' } }), stderr: '' };
      }
      if (args.includes('off')) {
        funnelOn = false;
        return { stdout: '', stderr: '' };
      }
      funnelOn = true;
      return { stdout: '', stderr: '' };
    };

    const config = parseConfig(
      [
        'start',
        '--no-tray',
        '--no-notify',
        '--playwright-port',
        String(playwrightPort),
        '--proxy-port',
        String(proxyPort),
        '--dashboard-port',
        String(dashboardPort),
        '--data-dir',
        tmpDir,
        '--playwright-cmd',
        mockServerScript,
      ],
      {}
    );

    const tsMgr = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '/browser',
      proxyPort,
      execFileFn: fakeTailscaleExec,
    });

    const mcMgr = new MeshCentralManager({
      baseDir: config.meshcentralDir,
      settings: { enabled: false },
      bootstrapFn: async () => ({ skipped: true }),
    });

    const orchestrator = new LocalBrowserMcpOrchestrator({
      config,
      tailscaleManager: tsMgr,
      meshcentralManager: mcMgr,
      log: () => {},
    });

    try {
      const snap = await orchestrator.start();
      const urls = /** @type {Record<string, string>} */ (snap.urls);
      assert.equal(funnelOn, true);
      assert.equal(existsSync(config.stateFile), true);

      // Unknown routes fail closed with 404; unauthenticated /mcp returns 401 + OAuth WWW-Authenticate
      const unknown = await fetch(`http://127.0.0.1:${proxyPort}/unknown/mcp`);
      assert.equal(unknown.status, 404);
      const unauthUnified = await fetch(`http://127.0.0.1:${proxyPort}/mcp`);
      assert.equal(unauthUnified.status, 401);

      // Removed per-service /browser/mcp returns 404
      const removedBrowser = await fetch(`http://127.0.0.1:${proxyPort}/browser/mcp`);
      assert.equal(removedBrowser.status, 404);

      // Authenticated unified /mcp request lists tools from both Local Browser and Local Folder
      const okRes = await fetch(urls.sharedLocalMcp, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      assert.equal(okRes.status, 200);
      const okJson = /** @type {{ result: { serverInfo: { name: string } } }} */ (await okRes.json());
      assert.equal(okJson.result.serverInfo.name, 'local-mcp');

      const toolsRes = await fetch(urls.sharedLocalMcp, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      assert.equal(toolsRes.status, 200);
      const toolsJson = /** @type {{ result: { tools: Array<{ name: string }> } }} */ (await toolsRes.json());
      assert.ok(toolsJson.result.tools.some((t) => t.name === 'list_mounts'));

      // Unified Dashboard routes (/, /browser, /folder, /assets/common.css, /api/status) all respond 200
      const dashRes = await fetch(`http://127.0.0.1:${dashboardPort}/api/status`);
      assert.equal(dashRes.status, 200);
      const sharedHtml = await (await fetch(`http://127.0.0.1:${dashboardPort}/`)).text();
      assert.match(sharedHtml, /brand-switcher-btn/);
      assert.match(sharedHtml, /id="sec-setup"/);
      assert.match(sharedHtml, /id="sec-overview"/);
      assert.match(sharedHtml, /id="sec-shared-connector"/);
      assert.match(sharedHtml, /id="sec-settings-io"/);
      const browserHtml = await (await fetch(`http://127.0.0.1:${dashboardPort}/browser`)).text();
      assert.match(browserHtml, /brand-switcher-btn/);
      assert.doesNotMatch(browserHtml, /id="sec-connector"/);
      const folderHtml = await (await fetch(`http://127.0.0.1:${dashboardPort}/folder`)).text();
      assert.match(folderHtml, /Mounted Folders/);
      assert.match(folderHtml, /id="sec-telemetry"/);
      assert.doesNotMatch(folderHtml, /id="sec-connector"/);
      const cssRes = await fetch(`http://127.0.0.1:${dashboardPort}/assets/common.css`);
      assert.equal(cssRes.status, 200);

      const stillAlive = await fetch(urls.sharedLocalMcp, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      assert.equal(stillAlive.status, 200);
    } finally {
      await orchestrator.stop();
      assert.equal(existsSync(config.stateFile), false);
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips LLM re-probe on non-agent patches and applies imported settings via POST /api/settings/import', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-settings-'));
    const mockServerScript = path.join(tmpDir, 'mock-playwright-mcp.mjs');

    await writeFile(
      mockServerScript,
      `
import http from 'node:http';
const portIdx = process.argv.indexOf('--port');
const port = Number(process.argv[portIdx + 1]);
const server = http.createServer((req, res) => {
  if (req.url === '/mcp' && req.headers.host === '127.0.0.1:' + port) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(port, '127.0.0.1', () => {
  console.log('Mock Playwright MCP listening on http://127.0.0.1:' + port);
});
`,
      'utf8'
    );

    let funnelOn = false;

    /** @type {import('../../src/shared/tailscale-manager.js').ExecFileRunner} */
    const fakeTailscaleExec = async (_file, args) => {
      if (args[0] === 'funnel' && args[1] === 'status') {
        const handlers = funnelOn
          ? {
              '/': { Proxy: 'http://127.0.0.1:9494' },
              '/browser': { Proxy: 'http://127.0.0.1:18942' },
            }
          : {
              '/': { Proxy: 'http://127.0.0.1:9494' },
            };
        return {
          stdout: JSON.stringify({
            Web: { 'sam-pc.pigeon-adelie.ts.net:443': { Handlers: handlers } },
            AllowFunnel: { 'sam-pc.pigeon-adelie.ts.net:443': true },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.pigeon-adelie.ts.net.' } }), stderr: '' };
      }
      if (args.includes('off')) {
        funnelOn = false;
        return { stdout: '', stderr: '' };
      }
      funnelOn = true;
      return { stdout: '', stderr: '' };
    };

    const config = parseConfig(
      [
        'start',
        '--no-tray',
        '--no-notify',
        '--playwright-port',
        '18941',
        '--proxy-port',
        '18942',
        '--dashboard-port',
        '18943',
        '--data-dir',
        tmpDir,
        '--playwright-cmd',
        mockServerScript,
      ],
      {}
    );

    const tsMgr = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '/browser',
      proxyPort: 18942,
      execFileFn: fakeTailscaleExec,
    });

    const mcMgr = new MeshCentralManager({
      baseDir: config.meshcentralDir,
      settings: { enabled: false },
      bootstrapFn: async () => ({ skipped: true }),
    });

    const orchestrator = new LocalBrowserMcpOrchestrator({
      config,
      tailscaleManager: tsMgr,
      meshcentralManager: mcMgr,
      llmFetchFn: async () => new Response('', { status: 404 }),
      log: () => {},
    });

    try {
      await orchestrator.start();
      assert.equal(funnelOn, true);
      await orchestrator.llmRouter.probeAll({ force: false });

      let probeCallsAfterStart = 0;
      let invalidateCallsAfterStart = 0;
      const origProbeAll = orchestrator.llmRouter.probeAll.bind(orchestrator.llmRouter);
      const origInvalidateCache = orchestrator.llmRouter.invalidateCache.bind(orchestrator.llmRouter);
      orchestrator.llmRouter.probeAll = async (opts) => {
        probeCallsAfterStart++;
        return origProbeAll(opts);
      };
      orchestrator.llmRouter.invalidateCache = () => {
        invalidateCallsAfterStart++;
        origInvalidateCache();
      };

      // Non-agent settings update must not invalidate LLM cache or trigger probeAll
      const roRes = await fetch('http://127.0.0.1:18943/api/settings', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1:18943',
        },
        body: JSON.stringify({ readOnlyMode: true }),
      });
      assert.equal(roRes.status, 200);
      const roJson = /** @type {{ ok: boolean; status: { settings?: { readOnlyMode?: boolean } } }} */ (
        await roRes.json()
      );
      assert.equal(roJson.ok, true);
      assert.equal(roJson.status?.settings?.readOnlyMode, true);
      assert.equal(probeCallsAfterStart, 0);
      assert.equal(invalidateCallsAfterStart, 0);

      // POST /api/settings/import applies and syncs settings (e.g. services.folder)
      const importRes = await fetch('http://127.0.0.1:18943/api/settings/import', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1:18943',
        },
        body: JSON.stringify({
          readOnlyMode: false,
          services: {
            folder: {
              readOnly: true,
              disabledTools: ['write_file'],
            },
          },
        }),
      });
      assert.equal(importRes.status, 200);
      const importJson = /** @type {{ ok: boolean; status: { settings?: { readOnlyMode?: boolean } } }} */ (
        await importRes.json()
      );
      assert.equal(importJson.ok, true);
      assert.equal(importJson.status?.settings?.readOnlyMode, false);
      assert.equal(orchestrator.folderService.readOnly, true);
      assert.equal(orchestrator.folderService.disabledTools.has('write_file'), true);
    } finally {
      await orchestrator.stop();
      assert.equal(existsSync(config.stateFile), false);
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('starts best-effort when one service and tunnel fail, surfaces last-build-error.json warning, and supports self-repair', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-degraded-'));
    await writeLastBuildError(tmpDir, { exitCode: 1, message: 'synthetic scss failure' });

    /** @type {import('../../src/shared/tailscale-manager.js').ExecFileRunner} */
    const failingTailscaleExec = async (_file, args) => {
      if (args[0] === 'funnel' && args[1] === 'status') {
        return { stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }), stderr: '' };
      }
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.pigeon-adelie.ts.net.' } }), stderr: '' };
      }
      throw new Error('tailscale funnel permission denied');
    };

    const config = parseConfig(
      [
        'start',
        '--no-tray',
        '--no-notify',
        '--playwright-port',
        '18951',
        '--proxy-port',
        '18952',
        '--dashboard-port',
        '18953',
        '--data-dir',
        tmpDir,
      ],
      {}
    );
    config.services.browser.enabled = false;
    config.services.desktop.enabled = false;
    config.services.download.enabled = false;

    const tsMgr = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '/browser',
      proxyPort: 18952,
      execFileFn: failingTailscaleExec,
    });
    const mcMgr = new MeshCentralManager({
      baseDir: config.meshcentralDir,
      settings: { enabled: false },
      bootstrapFn: async () => ({ skipped: true }),
    });

    const orchestrator = new LocalBrowserMcpOrchestrator({
      config,
      tailscaleManager: tsMgr,
      meshcentralManager: mcMgr,
      llmFetchFn: async () => new Response('', { status: 404 }),
      log: () => {},
    });

    // Simulate terminalService failing on startup while folderService stays healthy
    let failTerminal = true;
    const origTermStart = orchestrator.terminalService.start.bind(orchestrator.terminalService);
    orchestrator.terminalService.start = async () => {
      if (failTerminal) throw new Error('simulated terminal startup crash');
      return origTermStart();
    };

    try {
      const snap = await orchestrator.start();
      const diagnostics = /** @type {Array<{ component: string, severity: string, message: string }>} */ (
        snap.diagnostics
      );
      assert.ok(Array.isArray(diagnostics));
      assert.ok(diagnostics.some((d) => d.component === 'build' && d.severity === 'warning'));
      assert.ok(diagnostics.some((d) => d.component === 'service:terminal' && d.severity === 'degraded'));
      assert.ok(diagnostics.some((d) => d.component === 'tunnel:tailscale' && d.severity === 'degraded'));

      // Healthy services, gateway, and dashboard must still be online
      assert.equal(orchestrator.folderService.getStatus().state, 'running');
      const dashRes = await fetch('http://127.0.0.1:18953/api/status');
      assert.equal(dashRes.status, 200);

      // Now allow terminalService to recover and trigger POST /api/self-repair
      failTerminal = false;
      const repairRes = await fetch('http://127.0.0.1:18953/api/self-repair', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:18953' },
        body: '{}',
      });
      assert.equal(repairRes.status, 200);
      const repairJson =
        /** @type {{ repaired: Array<{ component: string }>, degraded: Array<{ component: string }> }} */ (
          await repairRes.json()
        );
      assert.ok(repairJson.repaired.some((d) => d.component === 'service:terminal'));
      assert.equal(orchestrator.terminalService.getStatus().state, 'running');

      // Dismiss diagnostics
      const dismissRes = await fetch('http://127.0.0.1:18953/api/diagnostics/dismiss', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:18953' },
        body: '{}',
      });
      assert.equal(dismissRes.status, 200);
      const dismissJson = /** @type {{ ok: boolean, diagnostics: unknown[] }} */ (await dismissRes.json());
      assert.equal(dismissJson.ok, true);
      assert.deepEqual(dismissJson.diagnostics, []);
    } finally {
      await orchestrator.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds hidden restart worker args preserving flags and passthrough args', () => {
    const cli = '/app/bin/local-mcp.js';
    assert.deepEqual(buildRestartDaemonArgs(['start', '--daemon', '--no-funnel'], cli), [
      cli,
      'restart',
      '--no-funnel',
      '--daemon-child',
    ]);
    assert.deepEqual(
      buildRestartDaemonArgs(['restart', '--daemon-child', '--data-dir', '/tmp/d', '--', '--headless'], cli),
      [cli, 'restart', '--data-dir', '/tmp/d', '--daemon-child', '--', '--headless']
    );
    assert.deepEqual(buildRestartDaemonArgs(['--no-tray'], cli), [cli, 'restart', '--no-tray', '--daemon-child']);
  });

  it('spawns a single hidden detached Node.js restart worker without cmd.exe or shell', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-restart-'));
    const config = parseConfig(['start', '--no-tray', '--no-notify', '--no-funnel', '--data-dir', tmpDir], {});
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
      tailscaleManager: mockTs,
      meshcentralManager: mockMc,
      log: () => {},
    });

    /** @type {Array<{ cmd: string, args: string[], opts: Record<string, unknown> }>} */
    const calls = [];
    let unrefCalled = false;
    const mockSpawn = /** @type {typeof import('node:child_process').spawn} */ (
      /** @type {unknown} */ (
        (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {Record<string, unknown>} */ opts) => {
          calls.push({ cmd, args, opts });
          return {
            unref() {
              unrefCalled = true;
            },
          };
        }
      )
    );

    try {
      await orchestrator._spawnRestartDaemon(mockSpawn);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, process.execPath);
      assert.equal(calls[0].args[1], 'restart');
      assert.ok(calls[0].args.includes('--daemon-child'));
      assert.equal(calls[0].opts.detached, true);
      assert.equal(calls[0].opts.shell, false);
      assert.equal(calls[0].opts.windowsHide, true);
      assert.equal(unrefCalled, true);
    } finally {
      await orchestrator.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('_writeStateFile and stop handle unstarted state cleanly', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-orch-cov-'));
    try {
      const config = parseConfig(['--data-dir', tempDir, '--no-tray', '--no-notify', '--no-funnel'], {});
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
      const orch = new LocalBrowserMcpOrchestrator({
        config,
        tailscaleManager: mockTs,
        meshcentralManager: mockMc,
        log: () => {},
      });

      await orch._writeStateFile();
      assert.equal(existsSync(config.stateFile), true);
      const state = JSON.parse(await readFile(config.stateFile, 'utf8'));
      assert.equal(state.pid, process.pid);

      await orch.stop();
      assert.equal(orch.config.dataDir, tempDir);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('starts and stops cleanly with dynamic ephemeral ports and --no-funnel', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-orch-life-'));
    const pwPort = await getFreePort();
    const proxyPort = await getFreePort();
    const dashPort = await getFreePort();
    try {
      const config = parseConfig(
        [
          'start',
          '--no-tray',
          '--no-notify',
          '--data-dir',
          tempDir,
          '--playwright-port',
          String(pwPort),
          '--proxy-port',
          String(proxyPort),
          '--dashboard-port',
          String(dashPort),
          '--no-funnel',
        ],
        {}
      );
      config.services.browser.enabled = false;
      config.services.desktop.enabled = false;
      config.services.download.enabled = false;

      const mockTs = new TailscaleManager({
        httpsPort: 443,
        funnelPath: '/',
        proxyPort,
        execFileFn: async () => ({ stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }), stderr: '' }),
      });
      const mockMc = new MeshCentralManager({
        baseDir: config.meshcentralDir,
        settings: { enabled: false },
        bootstrapFn: async () => ({ skipped: true }),
      });
      const orch = new LocalBrowserMcpOrchestrator({
        config,
        tailscaleManager: mockTs,
        meshcentralManager: mockMc,
        llmFetchFn: async () => new Response('', { status: 404 }),
        log: () => {},
      });
      await orch.start();
      try {
        assert.equal(existsSync(config.stateFile), true);
      } finally {
        await orch.stop();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('persists webhooks via /api/shared/settings across restarts and revokes grants on Global Read-Only or service disable', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-orch-wh-grants-'));
    const pwPort = await getFreePort();
    const proxyPort = await getFreePort();
    const dashPort = await getFreePort();
    const hookUrl = ['https:', '//', 'ntfy.example.test/orch-alerts'].join('');
    try {
      const makeOrch = () => {
        const cfg = parseConfig(
          [
            'start',
            '--no-tray',
            '--no-notify',
            '--data-dir',
            tempDir,
            '--playwright-port',
            String(pwPort),
            '--proxy-port',
            String(proxyPort),
            '--dashboard-port',
            String(dashPort),
            '--no-funnel',
          ],
          {}
        );
        cfg.services.browser.enabled = false;
        cfg.services.desktop.enabled = false;
        cfg.services.download.enabled = false;
        const mockTs = new TailscaleManager({
          httpsPort: 443,
          funnelPath: '/',
          proxyPort,
          execFileFn: async () => ({ stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }), stderr: '' }),
        });
        const mockMc = new MeshCentralManager({
          baseDir: cfg.meshcentralDir,
          settings: { enabled: false },
          bootstrapFn: async () => ({ skipped: true }),
        });
        return new LocalBrowserMcpOrchestrator({
          config: cfg,
          tailscaleManager: mockTs,
          meshcentralManager: mockMc,
          llmFetchFn: async () => new Response('', { status: 404 }),
          log: () => {},
        });
      };

      const orch1 = makeOrch();
      await orch1.start();
      try {
        const base = `http://127.0.0.1:${dashPort}`;
        const headers = { 'content-type': 'application/json', origin: base };

        // 1. Update webhooks through POST /api/shared/settings
        const whRes = await fetch(`${base}/api/shared/settings`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            webhooks: {
              enabled: true,
              events: ['approval_requested', 'tunnel_failed'],
              targets: [{ id: 'wh_orch', type: 'ntfy', url: hookUrl, secret: 'wh_secret_123', enabled: true }],
            },
          }),
        });
        assert.equal(whRes.status, 200);
        assert.equal(orch1.settingsStore.get().webhooks?.enabled, true);
        assert.equal(orch1.settingsStore.get().webhooks?.targets[0].secret, 'wh_secret_123');
        assert.equal(orch1.settingsStore.getPublic().webhooks.targets[0].secretConfigured, true);

        // 2. Mint an approval grant, then enable Global Read-Only via /api/shared/settings -> revokes grants
        const p1 = orch1.approvalQueue.requestApproval({
          toolName: 'terminal_exec',
          argsSummary: 'echo 1',
          clientIp: '127.0.0.1',
          timeoutMs: 5_000,
          scopeKey: 'cwd:/repo',
        });
        orch1.approvalQueue.decide(orch1.approvalQueue.getPending()[0].id, true, undefined, { durationMs: 900_000 });
        await p1;
        assert.equal(orch1.approvalQueue.listGrants().length, 1);

        const roOnRes = await fetch(`${base}/api/shared/settings`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ readOnlyMode: true }),
        });
        assert.equal(roOnRes.status, 200);
        assert.equal(orch1.approvalQueue.listGrants().length, 0);

        // 3. Mint another grant, then disable terminal service -> revokes grants
        const p2 = orch1.approvalQueue.requestApproval({
          toolName: 'terminal_exec',
          argsSummary: 'echo 2',
          clientIp: '127.0.0.1',
          timeoutMs: 5_000,
          scopeKey: 'cwd:/repo',
        });
        orch1.approvalQueue.decide(orch1.approvalQueue.getPending()[0].id, true, undefined, { durationMs: 900_000 });
        await p2;
        assert.equal(orch1.approvalQueue.listGrants().length, 1);

        const disRes = await fetch(`${base}/api/services/terminal/enable`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ enabled: false }),
        });
        assert.equal(disRes.status, 200);
        assert.equal(orch1.approvalQueue.listGrants().length, 0);
      } finally {
        await orch1.stop();
      }

      // 4. Restarting Orchestrator preserves persisted webhooks + secret from config.json
      const orch2 = makeOrch();
      try {
        const loaded = orch2.settingsStore.get();
        assert.equal(loaded.webhooks?.enabled, true);
        assert.deepEqual(loaded.webhooks?.events, ['approval_requested', 'tunnel_failed']);
        assert.equal(loaded.webhooks?.targets.length, 1);
        assert.equal(loaded.webhooks?.targets[0].id, 'wh_orch');
        assert.equal(loaded.webhooks?.targets[0].secret, 'wh_secret_123');
      } finally {
        await orch2.stop();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('reports stopped gateway as failed, preserves other diagnostics on single-service runSelfRepair, enforces download mutex (409), and rolls back failed MeshCentral port switch', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-sr-'));
    const [pwPort, proxyPort, dashPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
    const makeConfig = () =>
      parseConfig(
        [
          'start',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--data-dir',
          tmpDir,
          '--playwright-port',
          String(pwPort),
          '--proxy-port',
          String(proxyPort),
          '--dashboard-port',
          String(dashPort),
        ],
        {}
      );

    const meshcentralBaseDir = path.join(tmpDir, 'meshcentral');
    const orch = new LocalBrowserMcpOrchestrator({
      config: makeConfig(),
      meshcentralManager: new MeshCentralManager({
        baseDir: meshcentralBaseDir,
        log: () => {},
      }),
      log: () => {},
    });

    try {
      // 1. Stopped gateway with non-zero configured port must report core:gateway as failed
      orch.gateway.port = 18999;
      orch.gateway._server = null;
      orch._startupDiagnostics = [
        {
          component: 'service:terminal',
          severity: 'degraded',
          message: 'Terminal previously degraded.',
          timestamp: new Date().toISOString(),
        },
        {
          component: 'service:desktop',
          severity: 'degraded',
          message: 'Desktop previously degraded.',
          timestamp: new Date().toISOString(),
        },
      ];

      // 2. Single-service runSelfRepair({ serviceId: 'desktop' }) must preserve service:terminal diagnostic
      await orch.settingsStore.update({
        services: /** @type {any} */ ({
          desktop: { enabled: true, meshcentral: { enabled: false, port: 4430 } },
        }),
      });
      const singleRes = await orch.runSelfRepair({ isLoopback: true, serviceId: 'desktop' });
      const gwCheck = singleRes.checks.find((c) => c.id === 'core:gateway');
      assert.ok(gwCheck, 'Expected core:gateway check');
      assert.equal(gwCheck.status, 'failed');
      assert.equal(singleRes.ok, false);
      assert.ok(
        singleRes.diagnostics.some((d) => d.component === 'service:terminal' && d.severity === 'degraded'),
        'Expected service:terminal diagnostic to be preserved'
      );

      // 3. Concurrent download self-repair mutex returns 409
      /** @type {() => void} */
      let releaseDownload = () => {};
      const origStart = orch.downloadService.start.bind(orch.downloadService);
      orch.downloadService.state = 'stopped';
      orch.downloadService.start = async () => {
        await new Promise((resolve) => {
          releaseDownload = () => resolve(undefined);
        });
        return origStart();
      };
      const firstDl = orch.runServiceSelfRepair('download', { isLoopback: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const secondDl = await orch.runServiceSelfRepair('download', { isLoopback: true });
      assert.equal(secondDl.ok, false);
      assert.equal(secondDl.statusCode, 409);
      assert.ok(secondDl.checks.some((c) => c.id === 'download_mutex'));
      releaseDownload();
      await firstDl;
      assert.equal(orch._downloadOpPromise, null);
      orch.downloadService.start = origStart;

      // Also returns 409 when _mdmInstallPromise is active
      orch._mdmInstallPromise = Promise.resolve({});
      const thirdDl = await orch.runServiceSelfRepair('download', { isLoopback: true });
      assert.equal(thirdDl.statusCode, 409);
      orch._mdmInstallPromise = null;

      // 4. MeshCentral port switch config write failure rolls back settingsStore port and reports failed
      const mcPaths = orch.meshcentral.getPaths();
      assert.ok(mcPaths.baseDir.startsWith(tmpDir), 'MeshCentral test paths must be isolated in tmpDir');
      // Pre-create valid loginKey + make configFile a directory so config validation passes or syncMeshCentralConfigFile throws
      await mkdir(mcPaths.dataDir, { recursive: true });
      await writeFile(mcPaths.loginKeyFile, 'a'.repeat(160), 'utf8');
      await mkdir(mcPaths.configFile, { recursive: true });
      const prevPort = orch.settingsStore.get().services.desktop.meshcentral.port;
      await orch.settingsStore.update({
        services: /** @type {any} */ ({
          desktop: { enabled: true, meshcentral: { enabled: true, port: prevPort } },
        }),
      });
      const origGetSnapshot = orch.meshcentral.getSnapshot.bind(orch.meshcentral);
      orch.meshcentral.getSnapshot = () => ({
        ...origGetSnapshot(),
        installed: true,
        state: 'stopped',
        port: prevPort,
      });
      const mcSwitchRes = await orch.runServiceSelfRepair('desktop', { isLoopback: true, switchPort: true });
      orch.meshcentral.getSnapshot = origGetSnapshot;
      assert.equal(mcSwitchRes.ok, false);
      const portCheck = mcSwitchRes.checks.find((c) => c.id === 'port_conflict');
      assert.ok(portCheck, 'Expected port_conflict check');
      assert.equal(portCheck.status, 'failed');
      assert.equal(
        orch.settingsStore.get().services.desktop.meshcentral.port,
        prevPort,
        'Expected settingsStore port rollback when config.json write fails'
      );
    } finally {
      await orch.stop();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
