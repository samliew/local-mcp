// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { generateToken } from '../../src/shared/keyring-store.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';
import { AuthProxyServer, createSseEndpointRewriter } from '../../src/local-browser/browser-proxy.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';
import { createProxyTestFixture, rawRequest } from './_proxy-test-helper.js';

/** @param {http.Server} server */
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve(undefined)));
}

/** @param {http.Server} server */
async function listenLoopback(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return addr.port;
}

describe('browser-proxy branch coverage: helpers & internal methods', () => {
  it('createSseEndpointRewriter handles flush, CRLF, malformed query, and missing sessionId', async () => {
    /** @type {string[]} */
    const seenSids = [];
    const rewriter = createSseEndpointRewriter('/browser', 'tok-123', (sid) => seenSids.push(sid));
    /** @type {string[]} */
    const chunks = [];
    rewriter.on('data', (c) => chunks.push(c.toString('utf8')));
    await new Promise((resolve, reject) => {
      rewriter.on('end', () => resolve(undefined));
      rewriter.on('error', reject);
      rewriter.write('event: endpoint\r\n');
      rewriter.write('data: /messages?sessionId=s-1\r\n\r\n');
      rewriter.write('event: message\ndata: {"ok":1}\n\n');
      rewriter.write('event: endpoint\ndata: /messages?foo=bar');
      rewriter.end();
    });
    const out = chunks.join('');
    assert.match(out, /\/browser\/messages\/tok-123\?sessionId=s-1/);
    assert.match(out, /\/browser\/messages\/tok-123\?foo=bar/);
    assert.deepEqual(seenSids, ['s-1']);
  });

  it('_parseMcpRpcResponse, _setBoundedInitEntry, and _isLocalhostRequest cover edge branches', async () => {
    const fx = await createProxyTestFixture();
    try {
      const p = /** @type {any} */ (fx.proxy);
      assert.deepEqual(
        p._parseMcpRpcResponse(
          Buffer.from('event: message\ndata: not-json\ndata: [{"id":2}]\n\n'),
          'text/event-stream'
        ),
        { id: 2 }
      );
      assert.deepEqual(
        p._parseMcpRpcResponse(Buffer.from('event: message\ndata: {bad}\n\n'), 'text/event-stream').error.code,
        -32603
      );
      assert.deepEqual(
        p._parseMcpRpcResponse(Buffer.from('plain text failure'), 'application/json').error.code,
        -32603
      );
      assert.deepEqual(p._parseMcpRpcResponse(Buffer.from('42'), 'application/json'), {});

      /** @type {Map<string, { body: Buffer, accept: string }>} */
      const cache = new Map();
      for (let i = 0; i < 105; i++) {
        p._setBoundedInitEntry(cache, `k${i}`, { body: Buffer.from(`${i}`), accept: 'application/json' });
      }
      assert.equal(cache.size, 100);
      assert.equal(cache.has('k0'), false);
      assert.equal(cache.has('k104'), true);

      // Trusted internal localhost header branches
      p._hasTrustedInternalHeaders = () => true;
      assert.equal(p._isLocalhostRequest({ headers: { 'x-lmcp-localhost': '1' } }), true);
      assert.equal(p._isLocalhostRequest({ headers: { 'x-lmcp-localhost': '0' } }), false);
    } finally {
      await fx.close();
    }
  });

  it('_internalUpstreamPost handles pre-aborted signal, timeout, and non-2xx recovery failure', async () => {
    const slowUpstream = http.createServer((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        }
      }, 300);
    });
    const slowPort = await listenLoopback(slowUpstream);
    const token = generateToken();
    const proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort: slowPort,
      getActiveToken: () => token,
      rateLimiter: new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog(50),
      approvalQueue: new ApprovalQueue(),
      screenshotGallery: new ScreenshotGallery(5),
      telemetry: new TelemetryTracker(50),
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: true,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }),
      getApprovalTimeoutMs: () => 500,
    });
    await proxy.start();
    try {
      const p = /** @type {any} */ (proxy);
      const ac = new AbortController();
      ac.abort(new Error('already-aborted'));
      await assert.rejects(
        p._internalUpstreamPost(Buffer.from('{}'), { 'content-type': 'application/json' }, { signal: ac.signal }),
        /already-aborted/
      );
      await assert.rejects(
        p._internalUpstreamPost(Buffer.from('{}'), { 'content-type': 'application/json' }, { timeoutMs: 25 }),
        /timed out/i
      );
      // Concurrent recovery dedupe branch
      p._sessionRecoveryInFlight.set('cid-1', Promise.resolve('deduped-sid'));
      assert.equal(await p._recoverUpstreamSession('cid-1'), 'deduped-sid');
      p._sessionRecoveryInFlight.delete('cid-1');
    } finally {
      await proxy.stop();
      await closeServer(slowUpstream);
    }
  });
});

describe('browser-proxy branch coverage: request, policy, SSE, and agent paths', () => {
  /** @type {Array<() => Promise<void>>} */
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('handles paused kill-switch, PDF capability block, and upstream 502 error', async () => {
    const deadPort = await getFreePort();
    const token = generateToken();
    const proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort: deadPort,
      getActiveToken: () => token,
      rateLimiter: new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog(100),
      approvalQueue: new ApprovalQueue(),
      screenshotGallery: new ScreenshotGallery(5),
      telemetry: new TelemetryTracker(50),
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: true,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }),
      getApprovalTimeoutMs: () => 500,
      getBrowserCapabilities: () => ({ supportsExtension: false, supportsPdf: false }),
    });
    const proxyPort = await proxy.start();
    cleanups.push(() => proxy.stop());

    // PDF blocked on non-PDF engine
    const pdfPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'browser_pdf_save', arguments: {} },
    });
    const pdfRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(pdfPayload)),
      },
      pdfPayload
    );
    assert.equal(pdfRes.statusCode, 400);
    assert.match(pdfRes.body, /browser_pdf_save/);

    // Paused kill-switch GET (non-body) and POST (body)
    proxy.setPaused(true);
    const pausedGet = await rawRequest(proxyPort, 'GET', `/sse/${token}`);
    assert.equal(pausedGet.statusCode, 503);
    const pausedPostBody = JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' });
    const pausedPost = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(pausedPostBody)),
      },
      pausedPostBody
    );
    assert.equal(pausedPost.statusCode, 503);
    assert.match(pausedPost.body, /-32000/);

    // Unpaused -> upstream unavailable 502 on GET /sse
    proxy.setPaused(false);
    const errSse = await rawRequest(proxyPort, 'GET', `/sse/${token}`);
    assert.equal(errSse.statusCode, 502);
  });

  it('handles top-level _handleRequest error fallback and malformed request body error', async () => {
    const fx = await createProxyTestFixture();
    cleanups.push(() => fx.close());
    const p = /** @type {any} */ (fx.proxy);
    const orig = p._handleRequestInner;
    p._handleRequestInner = async () => {
      throw new Error('boom-secret');
    };
    const r = await rawRequest(fx.proxyPort, 'GET', `/mcp/${fx.getActiveToken()}`);
    assert.equal(r.statusCode, 500);
    assert.match(r.body, /Internal proxy error/);
    p._handleRequestInner = orig;

    // Invalid JSON body still parsed gracefully without 500
    const badJson = '{not-json';
    const r2 = await rawRequest(
      fx.proxyPort,
      'POST',
      `/mcp/${fx.getActiveToken()}`,
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(badJson)),
      },
      badJson
    );
    assert.ok(r2.statusCode >= 200 && r2.statusCode < 500);
  });

  it('handles resources/list, resources/templates/list, resources/read, and gzip/br encoding', async () => {
    const fx = await createProxyTestFixture();
    cleanups.push(() => fx.close());
    const tok = fx.getActiveToken();

    for (const [method, params, expected] of /** @type {Array<[string, Record<string, unknown>, string]>} */ ([
      ['resources/list', {}, 'resources'],
      ['resources/templates/list', {}, 'resourceTemplates'],
      ['resources/read', { uri: 'ui://nonexistent' }, 'Resource not found'],
    ])) {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
      const res = await rawRequest(
        fx.proxyPort,
        'POST',
        `/mcp/${tok}`,
        {
          'content-type': 'application/json',
          'accept-encoding': 'gzip',
          'mcp-session-id': 'sess-res-1',
          'content-length': String(Buffer.byteLength(payload)),
        },
        payload
      );
      assert.equal(res.statusCode, 200);
      assert.match(res.body, new RegExp(expected));
    }

    // Read inspector resource via legacy SSE path helper
    const p = /** @type {any} */ (fx.proxy);
    /** @type {string[]} */
    const sseWrites = [];
    const fakeSseTarget = {
      writableEnded: false,
      destroyed: false,
      write: (/** @type {string} */ s) => {
        sseWrites.push(s);
        return true;
      },
    };
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      writeHead: () => {},
      end: () => {
        fakeRes.writableEnded = true;
      },
    };
    const handled = await p._handleMcpResourceRpc({
      res: fakeRes,
      sseTargetRes: fakeSseTarget,
      rpcReq: { jsonrpc: '2.0', id: 9, method: 'resources/list', params: {} },
      rpcMethod: 'resources/list',
      clientSessionId: 's1',
      clientEncoding: null,
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      rawUrl: `/browser/messages/${tok}`,
      activeToken: tok,
      startedAt: Date.now(),
    });
    assert.equal(handled, true);
    assert.equal(sseWrites.length, 1);

    // Non-resource method returns false
    const notHandled = await p._handleMcpResourceRpc({
      res: fakeRes,
      rpcReq: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: {} },
      rpcMethod: 'tools/call',
      clientSessionId: null,
      clientEncoding: null,
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      rawUrl: `/mcp/${tok}`,
      activeToken: tok,
      startedAt: Date.now(),
    });
    assert.equal(notHandled, false);
  });

  it('exercises synthetic inspector, utility, and agent tool call branches (JSON + SSE + error + disabled)', async () => {
    const mockUpstream = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/sse' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('event: endpoint\ndata: /messages?sessionId=legacy-1\n\n');
        res.write(
          'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"browser_snapshot"},{"name":"browser_click"}]}}\n\n'
        );
        res.write('event: message\ndata: not-json\n\n');
        res.write('event: custom\ndata: {"skip":true}\n\n');
        res.end();
        return;
      }
      if (req.url === '/mcp' && body.includes('sse-stream-test')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'mcp-session-id': 'up-sse-1',
        });
        res.write(
          'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"browser_snapshot"}]}}\n\n'
        );
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true, big: 'X'.repeat(1600) } }));
    });
    const upstreamPort = await listenLoopback(mockUpstream);
    cleanups.push(() => closeServer(mockUpstream));

    const token = generateToken();
    let agentEnabled = false;
    let shouldThrow = false;
    const mockAgent = /** @type {any} */ ({
      runWithReadOnly: async (/** @type {boolean} */ _ro, /** @type {() => Promise<unknown>} */ fn) => fn(),
      runBatchSteps: async (/** @type {any} */ ctx) => {
        ctx.onProgress?.({ step: 1, maxSteps: 2, message: 'step 1' });
        if (shouldThrow) throw new Error('agent-boom');
        return { content: [{ type: 'text', text: 'B'.repeat(1400) }], isError: false };
      },
      runInspectPage: async () => ({ content: [{ type: 'text', text: 'inspected' }], isError: false }),
      runExtract: async () => ({ content: [{ type: 'text', text: 'extracted' }], isError: false }),
      runScrollCapture: async () => ({ content: [{ type: 'text', text: 'scrolled' }], isError: false }),
      runTask: async () => ({ content: [{ type: 'text', text: 'task done' }], isError: false }),
    });
    const mockRouter = /** @type {any} */ ({
      hasAvailableProvider: async () => true,
    });

    const tmpDir = await createTempDir('lmcp-proxy-cov-', undefined);
    const proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort,
      getActiveToken: () => token,
      rateLimiter: new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog(100),
      approvalQueue: new ApprovalQueue(),
      screenshotGallery: new ScreenshotGallery(5),
      telemetry: new TelemetryTracker(50),
      browserAgent: mockAgent,
      llmRouter: mockRouter,
      isAgentEnabled: () => agentEnabled,
      getPlaywrightOutputDir: () => tmpDir,
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: true,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }),
      getApprovalTimeoutMs: () => 500,
    });
    const proxyPort = await proxy.start();
    cleanups.push(() => proxy.stop());

    // _buildInjectedTools with agentEnabled=true & llmRouter available
    agentEnabled = true;
    const tools = await /** @type {any} */ (proxy)._buildInjectedTools(true);
    assert.ok(tools.some((/** @type {any} */ t) => t.name === 'browser_run_task'));

    // browser_run_task disabled
    agentEnabled = false;
    const disabledPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'browser_run_task', arguments: { goal: 'test' } },
    });
    const disabledRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(disabledPayload)),
      },
      disabledPayload
    );
    assert.equal(disabledRes.statusCode, 200);
    assert.match(disabledRes.body, /disabled by operator/);

    // Inspector tool over SSE Accept header
    const monPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'browser_app_get_state', arguments: {} },
    });
    const monRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'mcp-session-id': 'sess-mon-1',
        'content-length': String(Buffer.byteLength(monPayload)),
      },
      monPayload
    );
    assert.equal(monRes.statusCode, 200);
    assert.match(monRes.body, /event: message/);

    // Agent batch tool with gzip compression
    const batchPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'browser_batch_steps', arguments: { steps: [] } },
    });
    const batchRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        'accept-encoding': 'gzip',
        'content-length': String(Buffer.byteLength(batchPayload)),
      },
      batchPayload
    );
    assert.equal(batchRes.statusCode, 200);
    assert.equal(batchRes.headers['content-encoding'], 'gzip');

    // Agent batch tool over SSE with progress
    const batchSse = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'mcp-session-id': 'sess-sse-1',
        'content-length': String(Buffer.byteLength(batchPayload)),
      },
      batchPayload
    );
    assert.equal(batchSse.statusCode, 200);
    assert.match(batchSse.body, /notifications\/progress/);

    // Agent error over SSE and JSON
    shouldThrow = true;
    const errSseRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'content-length': String(Buffer.byteLength(batchPayload)),
      },
      batchPayload
    );
    assert.equal(errSseRes.statusCode, 200);
    assert.match(errSseRes.body, /agent-boom/);

    const errJsonRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(batchPayload)),
      },
      batchPayload
    );
    assert.equal(errJsonRes.statusCode, 500);
    assert.match(errJsonRes.body, /agent-boom/);

    // Legacy SSE transform path
    const legacySse = await rawRequest(proxyPort, 'GET', `/sse/${token}`);
    assert.equal(legacySse.statusCode, 200);
    assert.match(legacySse.body, /\/messages\//);

    // Buffered POST receiving upstream text/event-stream response
    const streamPostBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'initialize',
      params: { name: 'sse-stream-test' },
    });
    const streamPostRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(streamPostBody)),
      },
      streamPostBody
    );
    assert.equal(streamPostRes.statusCode, 200);
    assert.match(streamPostRes.body, /browser_snapshot/);
  });

  it('evicts oldest legacy SSE session when cap (100) is reached and handles brotli agent response', async () => {
    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('event: endpoint\ndata: /messages?sessionId=newest-101\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const upstreamPort = await listenLoopback(mockUpstream);
    cleanups.push(() => closeServer(mockUpstream));

    const token = generateToken();
    const mockAgent = /** @type {any} */ ({
      runWithReadOnly: async (/** @type {boolean} */ _ro, /** @type {() => Promise<unknown>} */ fn) => fn(),
      runExtract: async () => ({ content: [{ type: 'text', text: 'Z'.repeat(1400) }], isError: false }),
    });
    const proxy = new AuthProxyServer({
      host: '127.0.0.1',
      listenPort: 0,
      upstreamPort,
      getActiveToken: () => token,
      rateLimiter: new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog(50),
      approvalQueue: new ApprovalQueue(),
      screenshotGallery: new ScreenshotGallery(5),
      telemetry: new TelemetryTracker(50),
      browserAgent: mockAgent,
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: true,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }),
      getApprovalTimeoutMs: () => 500,
    });
    const proxyPort = await proxy.start();
    cleanups.push(() => proxy.stop());

    const p = /** @type {any} */ (proxy);
    let oldEnded = false;
    for (let i = 0; i < 100; i++) {
      p._legacySseSessions.set(`old-${i}`, {
        writableEnded: false,
        destroyed: false,
        end: () => {
          if (i === 0) oldEnded = true;
        },
      });
    }
    const sseRes = await rawRequest(proxyPort, 'GET', `/sse/${token}`);
    assert.equal(sseRes.statusCode, 200);
    assert.equal(oldEnded, true);

    const extractPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'browser_extract', arguments: {} },
    });
    const brRes = await rawRequest(
      proxyPort,
      'POST',
      `/mcp/${token}`,
      {
        'content-type': 'application/json',
        'accept-encoding': 'br',
        'content-length': String(Buffer.byteLength(extractPayload)),
      },
      extractPayload
    );
    assert.equal(brRes.statusCode, 200);
    assert.equal(brRes.headers['content-encoding'], 'br');
  });
});
