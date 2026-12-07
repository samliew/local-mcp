// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/orchestrator.js';
import { TailscaleManager } from '../../src/tailscale-manager.js';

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
    let disableCalls = 0;

    /** @type {import('../../src/tailscale-manager.js').ExecFileRunner} */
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
        disableCalls++;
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
        '--idle-timeout',
        '120ms',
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

    const orchestrator = new LocalBrowserMcpOrchestrator({
      config,
      tailscaleManager: tsMgr,
      log: () => {},
    });

    try {
      const snap = await orchestrator.start();
      const urls = /** @type {Record<string, string>} */ (snap.urls);
      assert.equal(funnelOn, true);
      assert.equal(existsSync(config.stateFile), true);

      // Unauthenticated request rejected with 403
      const denied = await fetch('http://127.0.0.1:18932/mcp');
      assert.equal(denied.status, 403);

      // Authenticated request forwarded with Host: 127.0.0.1:18931
      const okRes = await fetch(urls.localMcp, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      assert.equal(okRes.status, 200);
      const okJson = /** @type {{ result: { ok: boolean } }} */ (await okRes.json());
      assert.equal(okJson.result.ok, true);

      // Dashboard status responds cleanly
      const dashRes = await fetch('http://127.0.0.1:18933/api/status');
      assert.equal(dashRes.status, 200);

      // Wait for idle auto-off (120ms) to disable Funnel while keeping local proxy alive
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(funnelOn, false);
      assert.ok(disableCalls >= 1);

      const stillAlive = await fetch(urls.localMcp, {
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

  it('rejects conflicting Funnel updates without disrupting active Funnel and skips LLM re-probe on non-agent patches', async () => {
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
    let disableCalls = 0;

    /** @type {import('../../src/tailscale-manager.js').ExecFileRunner} */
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
        disableCalls++;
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
        '--funnel-port',
        '443',
        '--playwright-port',
        '18941',
        '--proxy-port',
        '18942',
        '--dashboard-port',
        '18943',
        '--idle-timeout',
        '60000',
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

    const orchestrator = new LocalBrowserMcpOrchestrator({
      config,
      tailscaleManager: tsMgr,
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

      // Updating Funnel to '/' (already owned by 127.0.0.1:9494) must fail BEFORE disabling /browser
      const conflictRes = await fetch('http://127.0.0.1:18943/api/settings', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1:18943',
        },
        body: JSON.stringify({ funnelHttpsPort: 443, funnelPath: '/' }),
      });
      assert.equal(conflictRes.ok, false);
      const conflictJson = /** @type {{ error?: string }} */ (await conflictRes.json());
      assert.match(conflictJson.error ?? '', /9494|conflict|in use|occupied|already/i);
      assert.equal(disableCalls, 0);
      assert.equal(funnelOn, true);
      assert.equal(orchestrator.config.funnelPath, '/browser');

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
    } finally {
      await orchestrator.stop();
      assert.equal(existsSync(config.stateFile), false);
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
