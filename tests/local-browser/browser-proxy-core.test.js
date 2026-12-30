// @ts-check
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { waitFor } from '../helpers/test-utils.js';
import {
  createSseEndpointRewriter,
  inspectRpcBatch,
  parseProxyPath,
  stripUnsupportedClientCapabilities,
} from '../../src/local-browser/browser-proxy.js';
import { generateToken } from '../../src/shared/keyring-store.js';
import { createProxyTestFixture, rawRequest } from './_proxy-test-helper.js';

describe('AuthProxyServer (core)', () => {
  /** @type {Awaited<ReturnType<typeof createProxyTestFixture>>} */
  let fx;
  /** @type {number} */
  let upstreamPort;
  /** @type {import('../../src/local-browser/browser-proxy.js').AuthProxyServer} */
  let proxy;
  /** @type {number} */
  let proxyPort;
  /** @type {import('../../src/shared/rate-limiter.js').RateLimiter} */
  let rateLimiter;
  /** @type {import('../../src/shared/audit-log.js').AuditLog} */
  let auditLog;
  /** @type {{ method: string, url: string, host: string | undefined, cookie: string | undefined, sessionId: string | undefined, body: string }[]} */
  let upstreamHits;
  let activeToken = '';

  before(async () => {
    fx = await createProxyTestFixture();
    upstreamPort = fx.upstreamPort;
    proxy = fx.proxy;
    proxyPort = fx.proxyPort;
    rateLimiter = fx.rateLimiter;
    auditLog = fx.auditLog;
    upstreamHits = fx.upstreamHits;
    activeToken = fx.getActiveToken();
  });

  after(async () => {
    await fx.close();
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
    const prevActivity = fx.getActivityCount();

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
    assert.ok(fx.getActivityCount() > prevActivity);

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
    await waitFor(() => upstreamHits.some((h) => h.url === '/mcp?slow=1'));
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
    fx.setActiveToken(activeToken);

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
});
