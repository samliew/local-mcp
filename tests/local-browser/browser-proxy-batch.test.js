// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';
import {
  AuthProxyServer,
  createSseEndpointRewriter,
  inspectRpcBatch,
  parseProxyPath,
  stripUnsupportedClientCapabilities,
} from '../../src/local-browser/browser-proxy.js';
import { generateToken } from '../../src/shared/keyring-store.js';
import { createProxyTestFixture, rawRequest } from './_proxy-test-helper.js';

describe('AuthProxyServer (batch & cancellation)', () => {
  /** @type {Awaited<ReturnType<typeof createProxyTestFixture>>} */
  let fx;
  /** @type {import('../../src/shared/audit-log.js').AuditLog} */
  let auditLog;

  before(async () => {
    fx = await createProxyTestFixture();
    auditLog = fx.auditLog;
  });

  after(async () => {
    await fx.close();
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
      /** @type {any} */ (localPolicy).capabilities = { eval: true };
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
