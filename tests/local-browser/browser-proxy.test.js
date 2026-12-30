// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { BrowserTaskAgent } from '../../src/local-browser/browser-agent.js';
import { LlmProviderRouter } from '../../src/shared/llm-providers.js';
import { LlmSecretsStore } from '../../src/shared/llm-secrets-store.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import {
  AuthProxyServer,
  createSseEndpointRewriter,
  inspectRpcBatch,
  parseProxyPath,
  selectResponseEncoding,
  stripUnsupportedClientCapabilities,
} from '../../src/local-browser/browser-proxy.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';
import { generateToken } from '../../src/shared/keyring-store.js';

/**
 * Helper to issue raw HTTP requests against the loopback proxy (allowing custom Host/XFF headers).
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {Record<string, string>} [headers]
 * @param {string} [body]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string, rawBody: Buffer }>}
 */
function rawRequest(port, method, reqPath, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            rawBody: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('AuthProxyServer', () => {
  /** @type {http.Server} */
  let mockUpstream;
  let upstreamPort = 0;
  /** @type {AuthProxyServer} */
  let proxy;
  let proxyPort = 0;
  /** @type {RateLimiter} */
  let rateLimiter;
  /** @type {AuditLog} */
  let auditLog;
  /** @type {ApprovalQueue} */
  let approvalQueue;
  /** @type {TelemetryTracker} */
  let telemetry;
  /** @type {ScreenshotGallery} */
  let gallery;
  let activeToken = generateToken();
  let currentValidSession = 'mock-session-1';
  let activityCount = 0;
  /** @type {import('../../src/local-browser/policy-engine.js').ToolPolicyConfig} */
  const activePolicy = {
    readOnlyMode: false,
    blockInternalUrls: true,
    blockedDomains: ['*.blocked.test'],
    allowedDomains: [],
    approvalEnabled: false,
    approvalTools: ['browser_evaluate'],
  };

  /** @type {{ method: string, url: string, host: string | undefined, cookie: string | undefined, sessionId: string | undefined, body: string }[]} */
  const upstreamHits = [];

  before(async () => {
    mockUpstream = http.createServer(async (req, res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = Buffer.concat(chunks).toString('utf8');
      upstreamHits.push({
        method: req.method || 'GET',
        url: req.url || '/',
        host: req.headers.host,
        cookie: req.headers.cookie,
        sessionId: typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined,
        body,
      });

      if (req.url === '/mcp?slow=1') {
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"slow":true}');
          }
        }, 5000);
        res.on('close', () => clearTimeout(t));
        return;
      }

      if (req.url === '/sse' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('event: endpoint\n');
        res.write('data: /messages?sessionId=sess-99\n\n');
        res.write('event: message\n');
        res.write('data: {"ok":true}\n\n');
        res.end();
        return;
      }

      if (req.url?.startsWith('/messages')) {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, url: req.url, host: req.headers.host }));
        return;
      }

      if (req.url === '/mcp?nocontent=1') {
        res.writeHead(204, { 'content-type': 'application/json' });
        res.end();
        return;
      }

      if (req.url === '/mcp?large=1') {
        const bigPayload = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tree: 'A'.repeat(4000) } });
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(bigPayload)),
        });
        res.end(bigPayload);
        return;
      }

      if (req.url === '/mcp') {
        /** @type {Record<string, unknown>} */
        let rpc = {};
        try {
          rpc = JSON.parse(body || '{}');
        } catch {
          // ignore
        }

        if (rpc.method === 'initialize') {
          currentValidSession = `mock-session-${upstreamHits.length}`;
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': currentValidSession,
          });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result: { protocolVersion: '2025-03-26' } }));
          return;
        }

        if (rpc.method === 'notifications/initialized') {
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }

        if (req.headers['mcp-session-id'] === 'stale-session-id') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Session not found' }));
          return;
        }

        if (rpc.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mock-session-1' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id ?? 1,
              result: {
                tools: [{ name: 'browser_snapshot' }, { name: 'browser_click' }, { name: 'browser_evaluate' }],
              },
            })
          );
          return;
        }

        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': 'mock-session-1',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id ?? 1,
            result: { hostSeen: req.headers.host, sessionUsed: req.headers['mcp-session-id'] },
          })
        );
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => {
      mockUpstream.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    const upAddr = mockUpstream.address();
    assert.ok(upAddr && typeof upAddr === 'object');
    upstreamPort = upAddr.port;

    rateLimiter = new RateLimiter({ maxFailures: 3, windowMs: 60_000, lockoutMs: 60_000 });
    auditLog = new AuditLog(100);
    approvalQueue = new ApprovalQueue();
    telemetry = new TelemetryTracker(100);
    gallery = new ScreenshotGallery(5);

    proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort,
      getActiveToken: () => activeToken,
      rateLimiter,
      auditLog,
      approvalQueue,
      screenshotGallery: gallery,
      telemetry,
      getPolicy: () => activePolicy,
      getApprovalTimeoutMs: () => 5_000,
      onActivity: () => {
        activityCount++;
      },
    });
    proxyPort = await proxy.start();
  });

  after(async () => {
    await proxy.stop();
    await new Promise((resolve) => mockUpstream.close(() => resolve(undefined)));
  });

  it('parseProxyPath enforces strict path-token grammar', () => {
    assert.deepEqual(parseProxyPath('/browser/mcp/abc123', '/browser'), {
      endpoint: 'mcp',
      token: 'abc123',
      search: '',
      hadMountPrefix: true,
    });
    assert.deepEqual(parseProxyPath('/sse/abc123?foo=1', '/browser'), {
      endpoint: 'sse',
      token: 'abc123',
      search: '?foo=1',
      hadMountPrefix: false,
    });
    assert.equal(parseProxyPath('/', '/browser'), null);
    assert.equal(parseProxyPath('/mcp', '/browser'), null);
    assert.equal(parseProxyPath('/mcp/abc123/extra', '/browser'), null);
    assert.equal(parseProxyPath('/browser/dashboard', '/browser'), null);
  });

  it('rejects missing/wrong tokens and unknown paths with 403 Forbidden', async () => {
    const paths = ['/', '/mcp', '/browser/mcp', '/browser/mcp/wrong-token', `/mcp/${activeToken}/extra`, '/dashboard'];
    for (const p of paths) {
      const res = await rawRequest(proxyPort, 'GET', p, { 'x-forwarded-for': '203.0.113.10' });
      assert.ok(res.statusCode === 403 || res.statusCode === 429, `Expected 403/429 for ${p}, got ${res.statusCode}`);
    }
    rateLimiter.clearAll();
  });

  it('forwards valid Streamable HTTP /mcp/<TOKEN> with rewritten Host and records tool audit', async () => {
    upstreamHits.length = 0;
    const prevActivity = activityCount;

    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'browser_snapshot', arguments: { full: true } },
    });

    const res = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      {
        host: 'sam-pc.pigeon-adelie.ts.net',
        cookie: 'session_cookie=should_be_stripped',
        'content-type': 'application/json',
        'mcp-session-id': 'client-sess-7',
        'x-forwarded-for': '198.51.100.25',
      },
      rpcBody
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['mcp-session-id'], 'mock-session-1');
    const json = JSON.parse(res.body);
    assert.equal(json.result.hostSeen, `127.0.0.1:${upstreamPort}`);

    assert.equal(upstreamHits.length, 1);
    assert.equal(upstreamHits[0].url, '/mcp');
    assert.equal(upstreamHits[0].host, `127.0.0.1:${upstreamPort}`);
    assert.equal(upstreamHits[0].cookie, undefined);
    assert.equal(upstreamHits[0].sessionId, 'client-sess-7');
    assert.ok(activityCount > prevActivity);

    const latest = auditLog.getRecent(1)[0];
    assert.equal(latest.outcome, 'allowed');
    assert.equal(latest.rpcMethod, 'tools/call');
    assert.equal(latest.toolName, 'browser_snapshot');
    assert.equal(latest.path.includes(activeToken), false);
  });

  it('rewrites legacy SSE endpoint URLs with token and forwards /messages', async () => {
    const sseRes = await rawRequest(proxyPort, 'GET', `/sse/${activeToken}`, {
      host: 'sam-pc.pigeon-adelie.ts.net',
      'x-forwarded-for': '198.51.100.26',
    });

    assert.equal(sseRes.statusCode, 200);
    assert.match(sseRes.body, new RegExp(`data: /messages/${activeToken}\\?sessionId=sess-99`));
    assert.match(sseRes.body, /data: \{"ok":true\}/);

    // Follow-up POST to the rewritten messages URL reaches upstream /messages?sessionId=sess-99
    const msgRes = await rawRequest(
      proxyPort,
      'POST',
      `/messages/${activeToken}?sessionId=sess-99`,
      { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.26' },
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    );
    assert.equal(msgRes.statusCode, 202);
    const parsed = JSON.parse(msgRes.body);
    assert.equal(parsed.url, '/messages?sessionId=sess-99');
    assert.equal(parsed.host, `127.0.0.1:${upstreamPort}`);
  });

  it('rewrites SSE endpoint chunked across TCP boundaries cleanly', async () => {
    const rewriter = createSseEndpointRewriter('/browser', 'TOK_ABC');
    /** @type {string[]} */
    const out = [];
    rewriter.on('data', (c) => out.push(String(c)));
    const done = new Promise((resolve) => rewriter.on('end', () => resolve(undefined)));

    rewriter.write('event: end');
    rewriter.write('point\nda');
    rewriter.write('ta: http://127.0.0.1:8931/sse?sessionId=42\n\n');
    rewriter.end();
    await done;

    assert.equal(out.join(''), 'event: endpoint\ndata: /browser/sse/TOK_ABC?sessionId=42\n\n');
  });

  it('preserves multi-byte UTF-8 across chunk splits and rewrites [::1] SSE endpoints', async () => {
    const rewriter = createSseEndpointRewriter('/browser', 'TOK_V6');
    /** @type {string[]} */
    const out = [];
    rewriter.on('data', (c) => out.push(String(c)));
    const done = new Promise((resolve) => rewriter.on('end', () => resolve(undefined)));

    const payloadBuf = Buffer.from(
      'event: endpoint\ndata: http://[::1]:8931/sse?sessionId=v6\n\nevent: message\ndata: {"text":"🚀日本語"}\n\n',
      'utf8'
    );
    // Split 1 byte at a time so multi-byte UTF-8 sequences are split across writes
    for (let i = 0; i < payloadBuf.length; i += 1) {
      rewriter.write(payloadBuf.subarray(i, i + 1));
    }
    rewriter.end();
    await done;

    const joined = out.join('');
    assert.equal(joined.includes('\uFFFD'), false);
    assert.equal(
      joined,
      'event: endpoint\ndata: /browser/sse/TOK_V6?sessionId=v6\n\nevent: message\ndata: {"text":"🚀日本語"}\n\n'
    );
  });

  it('inspects JSON-RPC batch arrays and single payloads via inspectRpcBatch', () => {
    assert.deepEqual(inspectRpcBatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })), {
      hasInitialize: true,
      hasToolsList: false,
      hasToolsCall: false,
      hasResourceMethod: false,
      isBatch: false,
    });
    assert.deepEqual(
      inspectRpcBatch(
        JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'browser://screenshots/1' } },
        ])
      ),
      {
        hasInitialize: true,
        hasToolsList: true,
        hasToolsCall: false,
        hasResourceMethod: true,
        isBatch: true,
      }
    );
  });

  it('strips capabilities.roots from initialize payloads to prevent 60s roots/list stalls', () => {
    const raw = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: { roots: { listChanged: true }, sampling: {} },
        clientInfo: { name: 'Gemini', version: '1.0.0' },
      },
    });
    const stripped = stripUnsupportedClientCapabilities(raw);
    assert.ok(stripped);
    const parsed = JSON.parse(stripped);
    assert.equal('roots' in parsed.params.capabilities, false);
    assert.deepEqual(parsed.params.capabilities.sampling, {});

    // Unchanged when roots is absent
    assert.equal(stripUnsupportedClientCapabilities(stripped), null);
  });

  it('aborts in-flight requests immediately with 503 when Kill-Switch engages', async () => {
    const slowReqPromise = rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}?slow=1`,
      { 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'browser_wait' } })
    );
    await new Promise((r) => setTimeout(r, 40));
    proxy.setPaused(true);
    const slowRes = await slowReqPromise;
    assert.equal(slowRes.statusCode, 503);
    proxy.setPaused(false);
  });

  it('enforces Pause Kill-Switch with 503 JSON-RPC error without touching upstream', async () => {
    upstreamHits.length = 0;
    proxy.setPaused(true);

    const pausedRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'browser_click' } })
    );

    assert.equal(pausedRes.statusCode, 503);
    const payload = JSON.parse(pausedRes.body);
    assert.equal(payload.id, 9);
    assert.equal(payload.error.code, -32000);
    assert.equal(upstreamHits.length, 0);

    proxy.setPaused(false);
    const resumedRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' })
    );
    assert.equal(resumedRes.statusCode, 200);
    assert.equal(upstreamHits.length, 1);
  });

  it('enforces per-IP 429 lockout and live token rotation', async () => {
    rateLimiter.clearAll();
    const attackerIp = '203.0.113.99';
    for (let i = 0; i < 3; i++) {
      const r = await rawRequest(proxyPort, 'GET', '/mcp/wrong', { 'x-forwarded-for': attackerIp });
      assert.equal(r.statusCode, 403);
    }
    const locked = await rawRequest(proxyPort, 'GET', `/mcp/${activeToken}`, { 'x-forwarded-for': attackerIp });
    assert.equal(locked.statusCode, 429);
    assert.ok(locked.headers['retry-after']);

    rateLimiter.clearAll();
    const oldToken = activeToken;
    activeToken = generateToken();

    const oldRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${oldToken}`,
      { 'x-forwarded-for': '198.51.100.30' },
      '{}'
    );
    assert.equal(oldRes.statusCode, 403);

    const newRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'x-forwarded-for': '198.51.100.30' },
      '{}'
    );
    assert.equal(newRes.statusCode, 200);
  });

  it('enforces Read-Only Mode, SSRF blocking, interactive approvals, and Brotli/Gzip compression', async () => {
    // 1. SSRF block on browser_navigate to 127.0.0.1
    const ssrfRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:8933/' } },
      })
    );
    assert.equal(ssrfRes.statusCode, 403);
    assert.equal(JSON.parse(ssrfRes.body).error.code, -32001);

    // 2. Read-Only mode blocks browser_click
    activePolicy.readOnlyMode = true;
    const roRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { ref: 'e1' } },
      })
    );
    assert.equal(roRes.statusCode, 403);
    assert.match(JSON.parse(roRes.body).error.message, /Read-Only/);
    activePolicy.readOnlyMode = false;

    // 3. Interactive approval queue holds browser_evaluate until approved
    activePolicy.approvalEnabled = true;
    /** @type {string} */
    let approvalId = '';
    approvalQueue.once('requested', (item) => {
      approvalId = item.id;
      setTimeout(() => approvalQueue.decide(approvalId, true), 25);
    });
    const appRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: { name: 'browser_evaluate', arguments: { fn: '1+1' } },
      })
    );
    assert.equal(appRes.statusCode, 200);
    assert.ok(approvalId);
    activePolicy.approvalEnabled = false;

    // 4. Brotli compression on large JSON responses
    const compRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}?large=1`,
      { 'content-type': 'application/json', 'accept-encoding': 'gzip, br' },
      '{}'
    );
    assert.equal(compRes.statusCode, 200);
    assert.equal(compRes.headers['content-encoding'], 'br');
    const inflated = zlib.brotliDecompressSync(compRes.rawBody).toString('utf8');
    assert.equal(JSON.parse(inflated).result.tree.length, 4000);

    // 5. Accept-Encoding q=0 respected and 204 No Content never compressed
    assert.equal(selectResponseEncoding('br;q=0, gzip;q=1'), 'gzip');
    assert.equal(selectResponseEncoding('br;q=0, gzip;q=0'), null);
    const noContentRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}?nocontent=1`,
      { 'content-type': 'application/json', 'accept-encoding': 'br, gzip' },
      '{}'
    );
    assert.equal(noContentRes.statusCode, 204);
    assert.equal(noContentRes.headers['content-encoding'], undefined);
    assert.equal(noContentRes.rawBody.length, 0);

    // 6. Batched JSON-RPC SSRF at index 1 blocked with 403
    const batchSsrf = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_navigate', arguments: { url: 'http://[::ffff:127.0.0.1]:8933/' } },
        },
      ])
    );
    assert.equal(batchSsrf.statusCode, 403);

    // 7. Read-Only tools/list filters mutating tools end-to-end
    activePolicy.readOnlyMode = true;
    const listRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 201, method: 'tools/list' })
    );
    assert.equal(listRes.statusCode, 200);
    const listParsed = JSON.parse(listRes.body);
    assert.deepEqual(
      listParsed.result.tools.map((/** @type {{ name: string }} */ t) => t.name),
      [
        'browser_snapshot',
        'browser_open_monitor',
        'browser_app_get_state',
        'browser_app_get_screenshot',
        'browser_screenshot_diff',
        'browser_profile_list',
        'browser_state_list',
        'browser_state_export',
        'browser_recipe_list',
      ]
    );
    activePolicy.readOnlyMode = false;

    // 8. Transparent stale-session auto-recovery on 404 "Session not found"
    await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 300, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    );
    const recoveredRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${activeToken}`,
      { 'content-type': 'application/json', 'mcp-session-id': 'stale-session-id' },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 301,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      })
    );
    assert.equal(recoveredRes.statusCode, 200);
    assert.equal(recoveredRes.headers['mcp-session-id'], 'stale-session-id');
    assert.equal(telemetry.getSnapshot().sessionsRecovered, 1);
  });

  it('dynamically exposes browser_run_task in tools/list and streams SSE progress on execution', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-proxy-agent-'));
    let runnerOnline = false;
    let agentSettings = mergeUserSettings({ agentMaxSteps: 5 }, DEFAULT_USER_SETTINGS);
    let llmStep = 0;

    const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
    await secretsStore.load();

    const router = new LlmProviderRouter({
      getSettings: () => agentSettings,
      secretsStore,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          if (!runnerOnline) throw new Error('ECONNREFUSED');
          return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          llmStep += 1;
          const toolCalls =
            llmStep === 1
              ? [
                  {
                    id: 'tc1',
                    type: 'function',
                    function: { name: 'browser_click', arguments: JSON.stringify({ ref: 'e4' }) },
                  },
                ]
              : [
                  {
                    id: 'tc2',
                    type: 'function',
                    function: {
                      name: 'agent_complete',
                      arguments: JSON.stringify({ summary: 'Clicked button via proxy' }),
                    },
                  },
                ];
          return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: toolCalls } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`ECONNREFUSED ${url}`);
      },
    });

    /** @type {AuthProxyServer} */
    // eslint-disable-next-line prefer-const
    let agentProxy;

    const browserAgent = new BrowserTaskAgent({
      llmRouter: router,
      getSettings: () => agentSettings,
      getPolicy: () => activePolicy,
      getApprovalTimeoutMs: () => 5000,
      getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
      approvalQueue,
      auditLog,
      screenshotGallery: gallery,
      telemetry,
      isPaused: () => agentProxy.isPaused(),
    });

    agentProxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort,
      getActiveToken: () => activeToken,
      rateLimiter,
      auditLog,
      approvalQueue,
      screenshotGallery: gallery,
      telemetry,
      llmRouter: router,
      browserAgent,
      isAgentEnabled: () => agentSettings.agentEnabled,
      getPolicy: () => activePolicy,
      getApprovalTimeoutMs: () => 5000,
    });

    try {
      const agentProxyPort = await agentProxy.start();

      // 1. Runner offline -> browser_run_task hidden, while zero-LLM browser_batch_steps is available
      const listOffline = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({ jsonrpc: '2.0', id: 500, method: 'tools/list' })
      );
      assert.equal(listOffline.statusCode, 200);
      const offlineToolNames = JSON.parse(listOffline.body).result.tools.map(
        (/** @type {{ name: string }} */ t) => t.name
      );
      assert.equal(offlineToolNames.includes('browser_run_task'), false);
      assert.equal(offlineToolNames.includes('browser_batch_steps'), true);

      // Zero-LLM browser_batch_steps works even with all LLMs offline
      const batchCall = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 5001,
          method: 'tools/call',
          params: {
            name: 'browser_batch_steps',
            arguments: {
              steps: [
                { tool: 'browser_snapshot', arguments: {}, parallel: true },
                { tool: 'browser_click', arguments: { ref: 'e4' }, parallel: true },
              ],
            },
          },
        })
      );
      assert.equal(batchCall.statusCode, 200);
      assert.equal(JSON.parse(JSON.parse(batchCall.body).result.content[0].text).status, 'completed');

      // 2. Runner online -> browser_run_task dynamically exposed
      runnerOnline = true;
      router.invalidateCache();
      const listOnline = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({ jsonrpc: '2.0', id: 501, method: 'tools/list' })
      );
      assert.equal(listOnline.statusCode, 200);
      assert.equal(
        JSON.parse(listOnline.body).result.tools.some(
          (/** @type {{ name: string }} */ t) => t.name === 'browser_run_task'
        ),
        true
      );

      // 3. Call browser_run_task with Accept: text/event-stream -> streams progress + final result
      const runSse = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': 'client-sess-9',
        },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 502,
          method: 'tools/call',
          params: {
            name: 'browser_run_task',
            arguments: { task: 'Click the submit button' },
            _meta: { progressToken: 'prog-1' },
          },
        })
      );
      assert.equal(runSse.statusCode, 200);
      assert.match(String(runSse.headers['content-type']), /text\/event-stream/);
      assert.match(runSse.body, /notifications\/progress/);
      assert.match(runSse.body, /Clicked button via proxy/);

      // 4. Disable lmstudio via per-provider toggle -> browser_run_task hidden again
      agentSettings = mergeUserSettings({ agentDisabledProviders: ['lmstudio'] }, agentSettings);
      router.invalidateCache();
      const listDisabled = await rawRequest(
        agentProxyPort,
        'POST',
        `/mcp/${activeToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({ jsonrpc: '2.0', id: 503, method: 'tools/list' })
      );
      assert.equal(
        JSON.parse(listDisabled.body).result.tools.some(
          (/** @type {{ name: string }} */ t) => t.name === 'browser_run_task'
        ),
        false
      );

      // 5. Kill-Switch aborts in-flight browser_run_task upstream Playwright call
      agentSettings = mergeUserSettings({ agentDisabledProviders: [] }, agentSettings);
      router.invalidateCache();
      llmStep = 0;

      // Custom slow upstream just for this check
      const slowServer = http.createServer((req, res) => {
        req.resume();
        if (req.url === '/mcp') {
          const t = setTimeout(() => {
            if (!res.writableEnded) res.end('{}');
          }, 5000);
          res.on('close', () => clearTimeout(t));
        }
      });
      await new Promise((r) => slowServer.listen(0, '127.0.0.1', () => r(undefined)));
      const slowAddr = slowServer.address();
      assert.ok(slowAddr && typeof slowAddr === 'object');
      /** @type {AuthProxyServer} */
      const slowProxy = new AuthProxyServer({
        host: '127.0.0.1',
        listenPort: 0,
        upstreamPort: slowAddr.port,
        getActiveToken: () => activeToken,
        rateLimiter,
        auditLog,
        llmRouter: router,
        browserAgent: new BrowserTaskAgent({
          llmRouter: router,
          getSettings: () => agentSettings,
          getPolicy: () => activePolicy,
          getApprovalTimeoutMs: () => 5000,
          getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
          approvalQueue: null,
          auditLog,
          screenshotGallery: null,
          telemetry: null,
          isPaused: () => slowProxy.isPaused(),
        }),
        isAgentEnabled: () => true,
        getPolicy: () => activePolicy,
      });
      try {
        const spPort = await slowProxy.start();
        const callPromise = rawRequest(
          spPort,
          'POST',
          `/mcp/${activeToken}`,
          { 'content-type': 'application/json' },
          JSON.stringify({
            jsonrpc: '2.0',
            id: 504,
            method: 'tools/call',
            params: { name: 'browser_run_task', arguments: { task: 'Check slow page' } },
          })
        );
        await new Promise((r) => setTimeout(r, 40));
        slowProxy.setPaused(true);
        const abortedRes = await callPromise;
        assert.equal(abortedRes.statusCode, 200);
        const abortedRpc = JSON.parse(abortedRes.body);
        assert.equal(JSON.parse(abortedRpc.result.content[0].text).status, 'aborted');

        // Verify getSyntheticToolsStatus reports all 19 synthetic tools accurately
        const statusAll = slowProxy.getSyntheticToolsStatus(true);
        assert.equal(statusAll.length, 19);
        assert.equal(
          statusAll.every((t) => t.injected === true),
          true
        );
        const statusNoLlm = slowProxy.getSyntheticToolsStatus(false);
        const runTaskNoLlm = statusNoLlm.find((t) => t.name === 'browser_run_task');
        assert.equal(runTaskNoLlm?.injected, false);
        assert.equal(runTaskNoLlm?.reason, 'No enabled LLM runner or key');
      } finally {
        await slowProxy.stop();
        await new Promise((r) => slowServer.close(() => r(undefined)));
      }
    } finally {
      await agentProxy.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('transforms batched RPC arrays, wires getDashboardPort, compresses resources/read, and re-checks pause/token after approval', async () => {
    const bigPng = await sharp(crypto.randomBytes(300 * 300 * 3), {
      raw: { width: 300, height: 300, channels: 3 },
    })
      .png()
      .toBuffer();
    const bigPngBase64 = bigPng.toString('base64');

    /** @type {unknown[]} */
    const seenBatchPayloads = [];
    let evalUpstreamCalls = 0;

    const batchServer = http.createServer((req, res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
        if (Array.isArray(parsed)) {
          seenBatchPayloads.push(parsed);
          const responses = parsed.map((item) => {
            if (item.method === 'initialize') {
              return {
                jsonrpc: '2.0',
                id: item.id,
                result: { capabilities: { tools: {} }, serverInfo: { name: 'playwright-mcp', version: '1.0' } },
              };
            }
            if (item.method === 'tools/list') {
              return {
                jsonrpc: '2.0',
                id: item.id,
                result: { tools: [{ name: 'browser_snapshot' }, { name: 'browser_click' }] },
              };
            }
            return { jsonrpc: '2.0', id: item.id, result: { content: [] } };
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(responses));
          return;
        }
        if (parsed?.method === 'tools/call' && parsed?.params?.name === 'browser_take_screenshot') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { content: [{ type: 'image', mimeType: 'image/png', data: bigPngBase64 }] },
            })
          );
          return;
        }
        if (parsed?.method === 'tools/call' && parsed?.params?.name === 'browser_evaluate') {
          evalUpstreamCalls += 1;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? 1, result: { ok: true } }));
      });
    });
    await new Promise((r) => batchServer.listen(0, '127.0.0.1', () => r(undefined)));
    const batchAddr = batchServer.address();
    assert.ok(batchAddr && typeof batchAddr === 'object');

    let localToken = generateToken();
    /** @type {import('../../src/local-browser/policy-engine.js').ToolPolicyConfig} */
    const localPolicy = {
      readOnlyMode: true,
      blockInternalUrls: false,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: ['browser_evaluate'],
    };
    const localGallery = new ScreenshotGallery(5);
    const localTelemetry = new TelemetryTracker(50);
    const localQueue = new ApprovalQueue(() => 5000);
    const localProxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort: batchAddr.port,
      getActiveToken: () => localToken,
      rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 10_000, lockoutMs: 10_000 }),
      auditLog,
      approvalQueue: localQueue,
      screenshotGallery: localGallery,
      telemetry: localTelemetry,
      getScreenshotOptions: () => ({ enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 }),
      getDashboardPort: () => 42999,
      getPolicy: () => localPolicy,
    });

    try {
      const port = await localProxy.start();

      // 1. Batched initialize + tools/list strips capabilities.roots, injects resources, and filters read-only tools
      const batchRes = await rawRequest(
        port,
        'POST',
        `/mcp/${localToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true }, sampling: {} } },
          },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        ])
      );
      assert.equal(batchRes.statusCode, 200);
      assert.equal(seenBatchPayloads.length, 1);
      const forwardedInit = /** @type {any[]} */ (seenBatchPayloads[0])[0];
      assert.equal('roots' in forwardedInit.params.capabilities, false);
      assert.deepEqual(forwardedInit.params.capabilities.sampling, {});

      const batchParsed = JSON.parse(batchRes.body);
      assert.equal(Array.isArray(batchParsed), true);
      assert.equal(batchParsed[0].result.serverInfo.name, 'Local Browser');
      assert.deepEqual(batchParsed[0].result.capabilities.resources, { listChanged: false });
      const toolNames = batchParsed[1].result.tools.map((/** @type {{ name: string }} */ t) => t.name);
      assert.equal(toolNames.includes('browser_click'), false);
      assert.equal(toolNames.includes('browser_snapshot'), true);

      // 2. getDashboardPort reflected in browser_app_get_state
      localPolicy.readOnlyMode = false;
      const stateRes = await rawRequest(
        port,
        'POST',
        `/mcp/${localToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'browser_app_get_state', arguments: {} },
        })
      );
      assert.equal(stateRes.statusCode, 200);
      const statePayload = JSON.parse(JSON.parse(stateRes.body).result.content[0].text);
      assert.equal(statePayload.dashboardUrl, 'http://127.0.0.1:42999/');

      // 3. Store screenshot into gallery via tools/call, then compress resources/read response with Brotli
      const shotRes = await rawRequest(
        port,
        'POST',
        `/mcp/${localToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'browser_take_screenshot', arguments: {} },
        })
      );
      assert.equal(shotRes.statusCode, 200);
      const listRes = await rawRequest(
        port,
        'POST',
        `/mcp/${localToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'resources/list' })
      );
      const resources = JSON.parse(listRes.body).result.resources;
      assert.ok(resources.length >= 1);

      const readRes = await rawRequest(
        port,
        'POST',
        `/mcp/${localToken}`,
        { 'content-type': 'application/json', 'accept-encoding': 'br, gzip' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'resources/read',
          params: { uri: resources[0].uri },
        })
      );
      assert.equal(readRes.statusCode, 200);
      assert.equal(readRes.headers['content-encoding'], 'br');
      const inflated = zlib.brotliDecompressSync(readRes.rawBody).toString('utf8');
      assert.ok(JSON.parse(inflated).result.contents[0].text.length > 1000);
      assert.ok(localTelemetry.getSnapshot().httpBytesSaved > 0);

      // 4. Re-checks paused and active token AFTER ApprovalQueue grants approval
      localPolicy.approvalEnabled = true;
      localQueue.once('requested', (item) => {
        localQueue.decide(item.id, true);
        localProxy.setPaused(true);
      });
      const pausedAfterApprove = await rawRequest(
        port,
        'POST',
        `/mcp/${localToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'browser_evaluate', arguments: { function: '() => 1' } },
        })
      );
      assert.equal(pausedAfterApprove.statusCode, 503);
      assert.equal(evalUpstreamCalls, 0);

      localProxy.setPaused(false);
      const staleToken = localToken;
      localQueue.once('requested', (item) => {
        localToken = generateToken();
        localQueue.decide(item.id, true);
      });
      const rotatedAfterApprove = await rawRequest(
        port,
        'POST',
        `/mcp/${staleToken}`,
        { 'content-type': 'application/json' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'browser_evaluate', arguments: { function: '() => 2' } },
        })
      );
      assert.equal(rotatedAfterApprove.statusCode, 403);
      assert.equal(evalUpstreamCalls, 0);
    } finally {
      await localProxy.stop();
      await new Promise((r) => batchServer.close(() => r(undefined)));
    }
  });

  it('aborts active synthetic agent controllers when notifications/cancelled arrives', async () => {
    const mockUpstream = http.createServer((_req, res) => {
      res.writeHead(202);
      res.end();
    });
    await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', () => r(undefined)));
    const upPort = /** @type {import('node:net').AddressInfo} */ (mockUpstream.address()).port;

    const token = generateToken();
    const localProxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort: upPort,
      getActiveToken: () => token,
      rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 10_000, lockoutMs: 10_000 }),
      auditLog: new AuditLog(),
      approvalQueue: new ApprovalQueue(() => 5000),
      screenshotGallery: new ScreenshotGallery(5),
      telemetry: new TelemetryTracker(50),
      getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
      getDashboardPort: () => 42999,
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }),
    });
    const port = await localProxy.start();
    try {
      const ac = new AbortController();
      localProxy._activeAgentByRequestId.set('sess-cancel:42', ac);
      const res = await rawRequest(
        port,
        'POST',
        `/mcp/${token}`,
        { 'content-type': 'application/json', 'mcp-session-id': 'sess-cancel' },
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 } })
      );
      assert.equal(res.statusCode, 202);
      assert.equal(ac.signal.aborted, true);
    } finally {
      await localProxy.stop();
      await new Promise((r) => mockUpstream.close(() => r(undefined)));
    }
  });

  it('parseProxyPath, stripUnsupportedClientCapabilities, and inspectRpcBatch handle edge cases', () => {
    assert.equal(parseProxyPath('/invalid-path'), null);

    const stripped = stripUnsupportedClientCapabilities(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: { roots: {} } } })
    );
    assert.ok(stripped && stripped.includes('initialize') && !stripped.includes('roots'));

    const batch = inspectRpcBatch(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]));
    assert.equal(batch.hasToolsList, true);
    assert.equal(batch.isBatch, true);
  });
});

describe('browser-proxy pure helpers branch coverage', () => {
  it('covers parseProxyPath with/without funnel prefix, query strings, and invalid routes', () => {
    assert.deepEqual(parseProxyPath('/mcp/tok_1?a=1'), {
      endpoint: 'mcp',
      token: 'tok_1',
      search: '?a=1',
      hadMountPrefix: false,
    });
    assert.deepEqual(parseProxyPath('/browser/sse/tok_2', '/browser'), {
      endpoint: 'sse',
      token: 'tok_2',
      search: '',
      hadMountPrefix: true,
    });
    assert.equal(parseProxyPath('/browser', '/browser'), null);
    assert.equal(parseProxyPath('/unknown/tok'), null);
  });

  it('covers stripUnsupportedClientCapabilities on single, batch, unchanged, and invalid JSON', () => {
    const single = JSON.stringify({ method: 'initialize', params: { capabilities: { roots: {}, sampling: {} } } });
    const stripped = stripUnsupportedClientCapabilities(single);
    assert.ok(stripped);
    assert.equal(JSON.parse(stripped).params.capabilities.roots, undefined);

    const batch = JSON.stringify([
      null,
      { method: 'tools/list' },
      { method: 'initialize', params: { capabilities: { roots: {} } } },
    ]);
    assert.ok(stripUnsupportedClientCapabilities(batch));
    assert.equal(stripUnsupportedClientCapabilities(JSON.stringify({ method: 'tools/list' })), null);
    assert.equal(stripUnsupportedClientCapabilities('{bad json'), null);
  });

  it('covers inspectRpcBatch across single, batch, resource methods, empty, and malformed payloads', () => {
    assert.equal(inspectRpcBatch('').isBatch, false);
    assert.equal(inspectRpcBatch('{invalid').hasInitialize, false);
    const batchRes = inspectRpcBatch(
      JSON.stringify([
        null,
        { method: 'initialize' },
        { method: 'tools/list' },
        { method: 'tools/call' },
        { method: 'resources/read' },
      ])
    );
    assert.deepEqual(batchRes, {
      hasInitialize: true,
      hasToolsList: true,
      hasToolsCall: true,
      hasResourceMethod: true,
      isBatch: true,
    });
  });

  it('covers createSseEndpointRewriter across CRLF, LF, chunk splits, tokenless, and flush tail', async () => {
    /** @type {string[]} */
    const seenSessions = [];
    const rw = createSseEndpointRewriter('/browser', 'tok123', (sid) => seenSessions.push(sid));
    let out = '';
    rw.on('data', (chunk) => {
      out += String(chunk);
    });
    const done = new Promise((resolve) => rw.on('end', resolve));

    rw.write('event: endpoint\r\n');
    rw.write(Buffer.from('data: http://127.0.0.1:8931/messages?sessionId=s1\r\n\r\n'));
    rw.write('event: message\ndata: {"ok":true}\n');
    // Unterminated final line to exercise flush()
    rw.end('event: endpoint\ndata: /sse');
    await done;

    assert.deepEqual(seenSessions, ['s1']);
    assert.match(out, /data: \/browser\/messages\/tok123\?sessionId=s1/);
    assert.match(out, /data: \/browser\/sse\/tok123/);
  });
});
