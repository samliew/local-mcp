// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

/**
 * Allocates an ephemeral free loopback TCP port.
 *
 * @returns {Promise<number>}
 */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Parses an MCP HTTP response body that may be `application/json` or `text/event-stream`.
 *
 * @param {Response} res
 * @returns {Promise<Record<string, unknown>>}
 */
async function parseMcpHttpResponse(res) {
  const ct = String(res.headers.get('content-type') ?? '').toLowerCase();
  const text = await res.text();
  if (ct.includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw.startsWith('{')) {
        return /** @type {Record<string, unknown>} */ (JSON.parse(raw));
      }
    }
    throw new Error(`No JSON data frame found in SSE response: ${text.slice(0, 200)}`);
  }
  return /** @type {Record<string, unknown>} */ (JSON.parse(text));
}

describe('Real @playwright/mcp Headless Integration', () => {
  it('enforces 403 unauthenticated, completes live MCP initialize + tools/list, and shuts down cleanly', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-int-'));
    const pwPort = await getFreePort();
    const proxyPort = await getFreePort();
    const dashPort = await getFreePort();

    const config = parseConfig(
      [
        'start',
        '--no-funnel',
        '--isolated',
        '--headless',
        '--no-tray',
        '--no-notify',
        '--no-agent',
        '--playwright-port',
        String(pwPort),
        '--proxy-port',
        String(proxyPort),
        '--dashboard-port',
        String(dashPort),
        '--data-dir',
        tmpDir,
      ],
      {}
    );

    const mockTs = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '/browser',
      proxyPort,
      execFileFn: async () => ({
        stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }),
        stderr: '',
      }),
    });

    const orchestrator = new LocalBrowserMcpOrchestrator({
      config,
      tailscaleManager: mockTs,
      log: () => {},
      onShutdown: () => {},
    });

    try {
      const snap = await orchestrator.start();
      const urls = /** @type {Record<string, string>} */ (snap.urls);
      assert.ok(urls.localMcp);

      // 1. Unauthenticated /mcp must return 401 (OAuth discovery) and unknown routes must fail closed with 404
      const unauth = await fetch(`http://127.0.0.1:${proxyPort}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(unauth.status, 401);

      const unknown = await fetch(`http://127.0.0.1:${proxyPort}/unknown/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(unknown.status, 404);

      // 2. Authenticated MCP initialize against real @playwright/mcp
      const initRes = await fetch(urls.localMcp, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'integration-test', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initRes.status, 200);
      const sessionId = initRes.headers.get('mcp-session-id');
      const initJson = await parseMcpHttpResponse(initRes);
      const initResult = /** @type {Record<string, unknown>} */ (initJson.result);
      const serverInfo = /** @type {Record<string, unknown>} */ (initResult.serverInfo);
      assert.equal(serverInfo.name, 'Local Browser');

      /** @type {Record<string, string>} */
      const sessionHeaders = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      };

      // 3. Send notifications/initialized + tools/list
      await fetch(urls.localMcp, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });

      const listRes = await fetch(urls.localMcp, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listRes.status, 200);
      const listJson = await parseMcpHttpResponse(listRes);
      const tools = /** @type {Array<{ name: string }>} */ (
        /** @type {Record<string, unknown>} */ (listJson.result).tools
      );
      assert.ok(
        tools.some((t) => t.name === 'browser_snapshot'),
        'Expected browser_snapshot in live tools/list'
      );
    } finally {
      await orchestrator.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
