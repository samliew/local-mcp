// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { AuthProxyServer } from '../../src/local-browser/browser-proxy.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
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
export function rawRequest(port, method, reqPath, headers = {}, body = '') {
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

/**
 * Creates a mock upstream MCP server + AuthProxyServer fixture.
 */
export async function createProxyTestFixture() {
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

  const mockUpstream = http.createServer(async (req, res) => {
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
  const upstreamPort = upAddr.port;

  const rateLimiter = new RateLimiter({ maxFailures: 3, windowMs: 60_000, lockoutMs: 60_000 });
  const auditLog = new AuditLog(100);
  const approvalQueue = new ApprovalQueue();
  const telemetry = new TelemetryTracker(100);
  const gallery = new ScreenshotGallery(5);

  const proxy = new AuthProxyServer({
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
  const proxyPort = await proxy.start();

  return {
    mockUpstream,
    upstreamPort,
    proxy,
    proxyPort,
    rateLimiter,
    auditLog,
    approvalQueue,
    telemetry,
    gallery,
    activePolicy,
    upstreamHits,
    getActiveToken: () => activeToken,
    setActiveToken: (/** @type {string} */ t) => {
      activeToken = t;
    },
    getActivityCount: () => activityCount,
    async close() {
      await proxy.stop();
      await new Promise((resolve) => mockUpstream.close(() => resolve(undefined)));
    },
  };
}
