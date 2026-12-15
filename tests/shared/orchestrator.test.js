// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

describe('LocalBrowserMcpOrchestrator end-to-end', () => {
  it('orchestrates child MCP process, auth proxy, dashboard, state.json, and idle Funnel auto-off', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-orch-'));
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
              '/browser': { Proxy: 'http://127.0.0.1:18932' },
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
        '18931',
        '--proxy-port',
        '18932',
        '--dashboard-port',
        '18933',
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
      proxyPort: 18932,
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
      const unknown = await fetch('http://127.0.0.1:18932/unknown/mcp');
      assert.equal(unknown.status, 404);
      const unauthUnified = await fetch('http://127.0.0.1:18932/mcp');
      assert.equal(unauthUnified.status, 401);

      // Removed per-service /browser/mcp returns 404
      const removedBrowser = await fetch('http://127.0.0.1:18932/browser/mcp');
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
      const dashRes = await fetch('http://127.0.0.1:18933/api/status');
      assert.equal(dashRes.status, 200);
      const sharedHtml = await (await fetch('http://127.0.0.1:18933/')).text();
      assert.match(sharedHtml, /brand-switcher-btn/);
      assert.match(sharedHtml, /id="sec-setup"/);
      assert.match(sharedHtml, /id="sec-overview"/);
      assert.match(sharedHtml, /id="sec-shared-connector"/);
      assert.match(sharedHtml, /id="sec-settings-io"/);
      const browserHtml = await (await fetch('http://127.0.0.1:18933/browser')).text();
      assert.match(browserHtml, /brand-switcher-btn/);
      assert.doesNotMatch(browserHtml, /id="sec-connector"/);
      const folderHtml = await (await fetch('http://127.0.0.1:18933/folder')).text();
      assert.match(folderHtml, /Mounted Folders/);
      assert.match(folderHtml, /id="sec-telemetry"/);
      assert.doesNotMatch(folderHtml, /id="sec-connector"/);
      const cssRes = await fetch('http://127.0.0.1:18933/assets/common.css');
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
});
