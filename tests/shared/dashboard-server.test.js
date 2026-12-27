// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import {
  DashboardServer,
  isAllowedDashboardClientIp,
  isAllowedDashboardHost,
  isAllowedMutationOrigin,
} from '../../src/shared/dashboard-server.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';

/**
 * Helper to issue raw HTTP requests with explicit Host/Origin/Sec-Fetch-Site headers.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {Record<string, string>} [headers]
 * @param {string} [body]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function rawReq(port, method, reqPath, headers = {}, body = '') {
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
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('DashboardServer', () => {
  /** @type {AuditLog} */
  let auditLog;
  /** @type {ScreenshotGallery} */
  let gallery;
  /** @type {DashboardServer} */
  let dashboard;
  let port = 0;

  let paused = false;
  let funnelEnabled = false;
  let startupEnabled = false;
  let readOnlyMode = false;
  let tokenVersion = 1;
  /** @type {string[]} */
  let disabledProviders = [];
  let storedOpenRouterMasked = /** @type {string | null} */ (null);

  const makeSnapshot = () => ({
    settings: { readOnlyMode, agentDisabledProviders: disabledProviders },
    proxy: { paused, running: true, port: 8932 },
    tailscale: { active: funnelEnabled, httpsPort: 443, funnelPath: '/browser' },
    startup: { supported: true, enabled: startupEnabled, scriptPath: 'C:\\Startup\\LocalBrowserMCP.vbs' },
    urls: {
      sharedPublicMcp: 'https://sam-pc.pigeon-adelie.ts.net/mcp/TEST_TOKEN_123456789012345678901234',
      sharedLocalMcp: 'http://127.0.0.1:8932/mcp/TEST_TOKEN_123456789012345678901234',
    },
    agent: {
      agentEnabled: true,
      available: !disabledProviders.includes('lmstudio'),
      activeProvider: disabledProviders.includes('lmstudio') ? null : 'lmstudio',
      activeModel: disabledProviders.includes('lmstudio') ? null : 'qwen2.5-7b',
      localRunners: [
        {
          id: 'lmstudio',
          name: 'LM Studio',
          kind: 'local',
          enabled: !disabledProviders.includes('lmstudio'),
          online: true,
          baseUrl: 'http://127.0.0.1:1234/v1',
          models: ['qwen2.5-7b'],
          selectedModel: 'qwen2.5-7b',
          error: null,
        },
      ],
      cloudProviders: [
        {
          id: 'openrouter',
          name: 'OpenRouter',
          kind: 'cloud',
          enabled: !disabledProviders.includes('openrouter'),
          configured: Boolean(storedOpenRouterMasked),
          authSource: storedOpenRouterMasked ? 'file' : 'none',
          maskedSecret: storedOpenRouterMasked,
          selectedModel: 'google/gemini-2.5-flash',
          error: storedOpenRouterMasked ? null : 'API key not set',
        },
      ],
    },
    tokenVersion,
    audit: auditLog.getRecent(50),
  });

  before(async () => {
    auditLog = new AuditLog(100);
    gallery = new ScreenshotGallery(5);
    dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog,
      screenshotGallery: gallery,
      controller: {
        getStatusSnapshot: async () => makeSnapshot(),
        setPaused: async (next) => {
          paused = next === undefined ? !paused : next;
          return makeSnapshot();
        },
        setFunnelEnabled: async (enabled) => {
          funnelEnabled = enabled;
          return makeSnapshot();
        },
        setStartupEnabled: async (enabled) => {
          startupEnabled = enabled;
          return makeSnapshot();
        },
        rotateToken: async () => {
          tokenVersion++;
          return makeSnapshot();
        },
        restartPlaywright: async () => makeSnapshot(),
        clearAuditLog: async () => {
          auditLog.clear();
          return makeSnapshot();
        },
        exportSettings: (includeSecrets = true) => ({
          readOnlyMode,
          ...(includeSecrets ? { agentSecrets: { openrouter: 'sk-or-export-secret-9999' } } : {}),
        }),
        applySettings: async (patch) => {
          if (typeof patch.readOnlyMode === 'boolean') readOnlyMode = patch.readOnlyMode;
          if (Array.isArray(patch.agentDisabledProviders)) {
            disabledProviders = patch.agentDisabledProviders.map(String);
          }
          return makeSnapshot();
        },
        updateSettings: async (patch) => {
          if (typeof patch.readOnlyMode === 'boolean') readOnlyMode = patch.readOnlyMode;
          if (Array.isArray(patch.agentDisabledProviders)) {
            disabledProviders = patch.agentDisabledProviders.map(String);
          }
          return makeSnapshot();
        },
        getAgentStatus: async () =>
          /** @type {import('../../src/shared/llm-providers.js').ProviderProbeSummary} */ (
            /** @type {unknown} */ (makeSnapshot().agent)
          ),
        probeAgent: async () => makeSnapshot(),
        updateLlmSecrets: async (patch) => {
          if (typeof patch.openrouter === 'string' && patch.openrouter) {
            storedOpenRouterMasked = 'sk-o...9999';
          } else if (patch.openrouter === '') {
            storedOpenRouterMasked = null;
          }
          return makeSnapshot();
        },
        testAgent: async (providerId) => ({
          ok: true,
          providerId: providerId || 'lmstudio',
          model: 'qwen2.5-7b',
          latencyMs: 42,
          reply: 'OK',
          error: null,
        }),
        decideApproval: async (id, _approved) => ({
          found: id === 'valid-id',
          status: makeSnapshot(),
        }),
        clearScreenshots: async () => {
          gallery.clear();
          return makeSnapshot();
        },
        requestShutdown: async () => {},
      },
    });
    port = await dashboard.start();
  });

  after(async () => {
    await dashboard.stop();
  });

  it('enforces loopback Host and Origin/Sec-Fetch-Site CSRF guards', async () => {
    assert.equal(isAllowedDashboardHost(`127.0.0.1:${port}`, port), true);
    assert.equal(isAllowedDashboardHost(`localhost:${port}`, port), true);
    assert.equal(isAllowedDashboardHost('evil.example:8933', port), false);
    assert.equal(
      isAllowedMutationOrigin({ origin: 'https://evil.example', 'content-type': 'application/json' }, port),
      false
    );
    assert.equal(
      isAllowedMutationOrigin({ 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, port),
      false
    );
    assert.equal(isAllowedMutationOrigin({ 'content-type': 'text/plain' }, port, true), false);

    // DNS rebinding attempt blocked
    const rebind = await rawReq(port, 'GET', '/api/status', { host: 'attacker.com' });
    assert.equal(rebind.statusCode, 403);

    // Cross-site GET /api/status blocked
    const crossGet = await rawReq(port, 'GET', '/api/status', {
      host: `127.0.0.1:${port}`,
      'sec-fetch-site': 'cross-site',
    });
    assert.equal(crossGet.statusCode, 403);

    // Simple form POST (non-JSON Content-Type) blocked against CSRF
    const formCsrf = await rawReq(
      port,
      'POST',
      '/api/pause',
      {
        host: `127.0.0.1:${port}`,
        'content-type': 'text/plain',
      },
      '{"paused":true}'
    );
    assert.equal(formCsrf.statusCode, 403);

    // Cross-origin POST blocked
    const csrf = await rawReq(
      port,
      'POST',
      '/api/pause',
      {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      JSON.stringify({ paused: true })
    );
    assert.equal(csrf.statusCode, 403);
  });

  it('serves dashboard HTML, status API, and control mutations over loopback', async () => {
    const htmlRes = await rawReq(port, 'GET', '/', { host: `127.0.0.1:${port}` });
    assert.equal(htmlRes.statusCode, 200);
    assert.match(htmlRes.body, /Local Browser/);
    assert.match(htmlRes.body, /local-fallback-order/);

    // Settings export endpoint respects includeSecrets query flag
    const expWithSecrets = await rawReq(port, 'GET', '/api/settings/export?includeSecrets=1', {
      host: `127.0.0.1:${port}`,
    });
    assert.equal(expWithSecrets.statusCode, 200);
    assert.deepEqual(JSON.parse(expWithSecrets.body).agentSecrets, { openrouter: 'sk-or-export-secret-9999' });

    const expNoSecrets = await rawReq(port, 'GET', '/api/settings/export?includeSecrets=0', {
      host: `127.0.0.1:${port}`,
    });
    assert.equal(expNoSecrets.statusCode, 200);
    assert.equal('agentSecrets' in JSON.parse(expNoSecrets.body), false);

    const pauseRes = await rawReq(
      port,
      'POST',
      '/api/pause',
      {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      JSON.stringify({ paused: true })
    );
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(JSON.parse(pauseRes.body).status.proxy.paused, true);

    const funnelRes = await rawReq(
      port,
      'POST',
      '/api/funnel',
      {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        'content-type': 'application/json',
      },
      JSON.stringify({ enabled: true })
    );
    assert.equal(funnelRes.statusCode, 200);
    assert.equal(JSON.parse(funnelRes.body).status.tailscale.active, true);

    const rotRes = await rawReq(
      port,
      'POST',
      '/api/token/rotate',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      '{}'
    );
    assert.equal(rotRes.statusCode, 200);
    assert.equal(JSON.parse(rotRes.body).status.tokenVersion, 2);

    // QR code SVG endpoint (shared targets only; legacy per-service targets rejected)
    const qrRes = await rawReq(port, 'GET', '/api/qr?target=sharedPublicMcp', { host: `127.0.0.1:${port}` });
    assert.equal(qrRes.statusCode, 200);
    assert.match(String(qrRes.headers['content-type']), /image\/svg\+xml/);
    assert.match(qrRes.body, /<svg/);
    const legacyQrRes = await rawReq(port, 'GET', '/api/qr?target=publicMcp', { host: `127.0.0.1:${port}` });
    assert.equal(legacyQrRes.statusCode, 400);

    // Settings update & approval decision endpoints
    const setRes = await rawReq(
      port,
      'POST',
      '/api/settings',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ readOnlyMode: true })
    );
    assert.equal(setRes.statusCode, 200);
    assert.equal(JSON.parse(setRes.body).status.settings.readOnlyMode, true);

    const appRes = await rawReq(
      port,
      'POST',
      '/api/approvals/valid-id/decide',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ approved: true })
    );
    assert.equal(appRes.statusCode, 200);

    // Audit CSV export
    const csvRes = await rawReq(port, 'GET', '/api/audit/export?format=csv', { host: `127.0.0.1:${port}` });
    assert.equal(csvRes.statusCode, 200);
    assert.match(csvRes.body, /^id,timestamp,outcome,/);

    // Screenshot gallery fetch + removed legacy endpoints + POST /api/settings/import
    const shotMeta = gallery.add({
      toolName: 'browser_take_screenshot',
      mimeType: 'image/jpeg',
      buffer: Buffer.from([0xff, 0xd8, 0xff]),
      originalBytes: 1000,
      optimizedBytes: 3,
    });
    const shotRes = await rawReq(port, 'GET', `/api/screenshots/${shotMeta.id}`, { host: `127.0.0.1:${port}` });
    assert.equal(shotRes.statusCode, 200);
    assert.equal(shotRes.headers['content-type'], 'image/jpeg');

    const extRes = await rawReq(
      port,
      'POST',
      '/api/idle/extend',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ minutes: 30 })
    );
    assert.equal(extRes.statusCode, 404);

    const rlClearRes = await rawReq(
      port,
      'POST',
      '/api/rate-limit/clear',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      '{}'
    );
    assert.equal(rlClearRes.statusCode, 404);

    const importRes = await rawReq(
      port,
      'POST',
      '/api/settings/import',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ readOnlyMode: false })
    );
    assert.equal(importRes.statusCode, 200);
    assert.equal(JSON.parse(importRes.body).status.settings.readOnlyMode, false);

    const importBadRes = await rawReq(
      port,
      'POST',
      '/api/settings/import',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      '[1, 2, 3]'
    );
    assert.equal(importBadRes.statusCode, 400);

    const importTooBigRes = await rawReq(
      port,
      'POST',
      '/api/settings/import',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ pad: 'x'.repeat(5 * 1024 * 1024 + 1024) })
    );
    assert.equal(importTooBigRes.statusCode, 413);

    // Task agent endpoints (status, probe, write-only secrets, per-provider toggle, test)
    const agentStatus = await rawReq(port, 'GET', '/api/agent/status', { host: `127.0.0.1:${port}` });
    assert.equal(agentStatus.statusCode, 200);
    assert.equal(JSON.parse(agentStatus.body).agent.activeProvider, 'lmstudio');

    const secSave = await rawReq(
      port,
      'POST',
      '/api/agent/secrets',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ openrouter: 'sk-or-secret-value-9999' })
    );
    assert.equal(secSave.statusCode, 200);
    assert.equal(secSave.body.includes('sk-or-secret-value-9999'), false, 'Plaintext API key must never be returned');
    assert.equal(JSON.parse(secSave.body).status.agent.cloudProviders[0].maskedSecret, 'sk-o...9999');

    const toggleRes = await rawReq(
      port,
      'POST',
      '/api/settings',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ agentDisabledProviders: ['lmstudio'] })
    );
    assert.equal(toggleRes.statusCode, 200);
    assert.equal(JSON.parse(toggleRes.body).status.agent.available, false);

    const testRes = await rawReq(
      port,
      'POST',
      '/api/agent/test',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ providerId: 'lmstudio' })
    );
    assert.equal(testRes.statusCode, 200);
    assert.equal(JSON.parse(testRes.body).reply, 'OK');

    // Malformed JSON -> 400; Oversized body -> 413
    const badJson = await rawReq(
      port,
      'POST',
      '/api/pause',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      '{not-json'
    );
    assert.equal(badJson.statusCode, 400);

    const tooBig = await rawReq(
      port,
      'POST',
      '/api/settings',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      JSON.stringify({ pad: 'x'.repeat(70 * 1024) })
    );
    assert.equal(tooBig.statusCode, 413);
  });

  it('streams live audit entries over /api/events SSE', async () => {
    const received = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/events',
          headers: { host: `127.0.0.1:${port}` },
        },
        (res) => {
          let buf = '';
          res.on('data', (chunk) => {
            buf += Buffer.from(chunk).toString('utf8');
            if (buf.includes('event: entry')) {
              req.destroy();
              resolve(buf);
            }
          });
          setTimeout(() => {
            auditLog.record({
              clientIp: '198.51.100.7',
              httpMethod: 'POST',
              transport: 'mcp',
              path: '/browser/mcp/[REDACTED]',
              rpcMethod: 'tools/call',
              toolName: 'browser_navigate',
              argsSummary: '{"url":"https://example.com"}',
              statusCode: 200,
              durationMs: 14,
              outcome: 'allowed',
              note: null,
            });
          }, 30);
        }
      );
      req.on('error', (err) => {
        // Ignore ECONNRESET after manual destroy()
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ECONNRESET') {
          reject(err);
        }
      });
    });

    assert.match(String(received), /event: entry/);
    assert.match(String(received), /browser_navigate/);
  });

  it('toggles Windows startup autostart via POST /api/startup and validates payload', async () => {
    const bad = await rawReq(
      port,
      'POST',
      '/api/startup',
      {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      JSON.stringify({ enabled: 'yes' })
    );
    assert.equal(bad.statusCode, 400);

    const enableRes = await rawReq(
      port,
      'POST',
      '/api/startup',
      {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      JSON.stringify({ enabled: true })
    );
    assert.equal(enableRes.statusCode, 200);
    assert.equal(JSON.parse(enableRes.body).status.startup.enabled, true);

    const disableRes = await rawReq(
      port,
      'POST',
      '/api/startup',
      {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      JSON.stringify({ enabled: false })
    );
    assert.equal(disableRes.statusCode, 200);
    assert.equal(JSON.parse(disableRes.body).status.startup.enabled, false);
  });

  it('normalizes sec-fetch-site, rejects non-object JSON bodies, handles malformed URLs, and enforces CSP/MIME headers', async () => {
    assert.equal(
      isAllowedMutationOrigin({ 'sec-fetch-site': ' SAME-ORIGIN ', 'content-type': 'application/json' }, port, true),
      true
    );
    assert.equal(
      isAllowedMutationOrigin({ 'sec-fetch-site': ' None ', 'content-type': 'application/json' }, port, false),
      true
    );
    assert.equal(
      isAllowedMutationOrigin({ 'sec-fetch-site': ' Cross-Site ', 'content-type': 'application/json' }, port, false),
      false
    );

    const mixedCaseAllowed = await rawReq(port, 'GET', '/api/status', {
      host: `127.0.0.1:${port}`,
      'sec-fetch-site': ' Same-Origin ',
    });
    assert.equal(mixedCaseAllowed.statusCode, 200);

    for (const payload of ['[1, 2, 3]', '"hello"', '42', 'null', 'true']) {
      const nonObjRes = await rawReq(
        port,
        'POST',
        '/api/settings',
        { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
        payload
      );
      assert.equal(nonObjRes.statusCode, 400, `Expected 400 for non-object JSON body: ${payload}`);
      assert.match(JSON.parse(nonObjRes.body).error, /expected a JSON object/);
    }

    // Malformed URL hitting _handleRequest directly must convert TypeError to 400 instead of unhandledRejection
    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fakeReq = /** @type {http.IncomingMessage} */ (
        /** @type {unknown} */ ({
          method: 'GET',
          url: 'http://[::bad',
          headers: { host: `127.0.0.1:${port}` },
          socket: { remoteAddress: '127.0.0.1' },
        })
      );
      let statusSent = 0;
      let bodySent = '';
      const resStub = {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        /** @param {number} code */
        writeHead(code) {
          statusSent = code;
          resStub.headersSent = true;
        },
        /** @param {string} data */
        end(data) {
          bodySent = data;
          resStub.writableEnded = true;
        },
      };
      await dashboard._handleRequest(fakeReq, /** @type {http.ServerResponse} */ (/** @type {unknown} */ (resStub)));
      assert.equal(statusSent, 400);
      assert.equal(JSON.parse(bodySent).error, 'Invalid request URL');

      // sendJson guard must skip writing if headersSent/writableEnded/destroyed is already true
      const alreadySentRes = /** @type {http.ServerResponse} */ (
        /** @type {unknown} */ ({
          writableEnded: false,
          destroyed: false,
          headersSent: true,
          writeHead() {
            throw new Error('Should not writeHead after headersSent');
          },
          end() {
            throw new Error('Should not end after headersSent');
          },
        })
      );
      await dashboard._handleRequest(fakeReq, alreadySentRes);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.equal(unhandled, false);

    // Also test malformed URL over real loopback HTTP socket
    const badUrlHttp = await rawReq(port, 'GET', '//[::bad', { host: `127.0.0.1:${port}` });
    assert.equal(badUrlHttp.statusCode, 400);
    assert.equal(JSON.parse(badUrlHttp.body).error, 'Invalid request URL');

    // QR endpoint sets default-src 'none' CSP
    const qrRes = await rawReq(port, 'GET', '/api/qr?target=sharedPublicMcp', { host: `127.0.0.1:${port}` });
    assert.equal(qrRes.statusCode, 200);
    assert.equal(qrRes.headers['content-security-policy'], "default-src 'none'");

    // Screenshot endpoint sets sandboxed CSP and blocks disallowed MIME types with 415
    const validShot = gallery.add({
      toolName: 'browser_take_screenshot',
      mimeType: 'image/png',
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      originalBytes: 100,
      optimizedBytes: 4,
    });
    const validShotRes = await rawReq(port, 'GET', `/api/screenshots/${validShot.id}`, {
      host: `127.0.0.1:${port}`,
    });
    assert.equal(validShotRes.statusCode, 200);
    assert.equal(validShotRes.headers['content-security-policy'], "default-src 'none'; sandbox");

    const svgShot = gallery.add({
      toolName: 'browser_take_screenshot',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      originalBytes: 45,
      optimizedBytes: 45,
    });
    const svgShotRes = await rawReq(port, 'GET', `/api/screenshots/${svgShot.id}`, {
      host: `127.0.0.1:${port}`,
    });
    assert.equal(svgShotRes.statusCode, 415);
    assert.match(JSON.parse(svgShotRes.body).error, /Unsupported screenshot media type/);
  });

  it('caps SSE clients per IP at MAX_SSE_CLIENTS_PER_IP (15), cleans up closed clients, and ignores dead clients on broadcast', async () => {
    /** @type {http.ClientRequest[]} */
    const openReqs = [];
    /** @returns {Promise<{ req: http.ClientRequest, statusCode: number, headers: http.IncomingHttpHeaders }>} */
    const openSse = () =>
      new Promise((resolve, reject) => {
        const req = http.get(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/events',
            agent: false,
            headers: { host: `127.0.0.1:${port}` },
          },
          (res) => {
            resolve({ req, statusCode: res.statusCode ?? 0, headers: res.headers });
          }
        );
        req.on('error', (err) => {
          if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ECONNRESET') {
            reject(err);
          }
        });
      });

    try {
      for (let i = 0; i < 15; i++) {
        const conn = await openSse();
        assert.equal(conn.statusCode, 200);
        openReqs.push(conn.req);
      }

      const rejected = await rawReq(port, 'GET', '/api/events', { host: `127.0.0.1:${port}` });
      assert.equal(rejected.statusCode, 503);
      assert.match(JSON.parse(rejected.body).error, /Too many SSE clients/);

      // Inject an ended fake SSE client into _sseClients after releasing one real client
      const released = openReqs.pop();
      released?.destroy();
      for (let i = 0; i < 20 && dashboard._sseClients.size >= 15; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(dashboard._sseClients.size < 15, 'Closed SSE client should be cleaned up');

      const deadClient = /** @type {http.ServerResponse} */ (
        /** @type {unknown} */ ({
          writableEnded: true,
          destroyed: false,
          write() {
            throw new Error('Should not write to ended client');
          },
          end() {},
        })
      );
      dashboard._sseClients.add(deadClient);
      dashboard.broadcastState({ ok: true });
      assert.equal(dashboard._sseClients.has(deadClient), false);

      const replacement = await openSse();
      assert.equal(replacement.statusCode, 200);
      assert.equal(replacement.headers['x-content-type-options'], 'nosniff');
      assert.equal(replacement.headers['cache-control'], 'no-cache, no-transform');
      openReqs.push(replacement.req);
    } finally {
      for (const req of openReqs) {
        req.destroy();
      }
      for (let i = 0; i < 20 && dashboard._sseClients.size > 0; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
  });

  it('catches rejected and thrown errors from requestShutdown on POST /api/shutdown', async () => {
    for (const failingShutdown of [
      () => Promise.reject(new Error('async shutdown error')),
      () => {
        throw new Error('sync shutdown error');
      },
    ]) {
      const localAudit = new AuditLog(10);
      const localDashboard = new DashboardServer({
        host: '127.0.0.1',
        listenPort: 0,
        auditLog: localAudit,
        controller: {
          getStatusSnapshot: async () => ({}),
          setPaused: async () => ({}),
          setFunnelEnabled: async () => ({}),
          rotateToken: async () => ({}),
          restartPlaywright: async () => ({}),
          clearAuditLog: async () => ({}),
          requestShutdown: failingShutdown,
        },
      });
      const localPort = await localDashboard.start();
      let unhandled = false;
      const onUnhandled = () => {
        unhandled = true;
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const res = await rawReq(
          localPort,
          'POST',
          '/api/shutdown',
          { host: `127.0.0.1:${localPort}`, 'content-type': 'application/json' },
          '{}'
        );
        assert.equal(res.statusCode, 200);
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(unhandled, false);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await localDashboard.stop();
      }
    }
  });

  it('handles POST /api/restart (501 when unsupported, 200 and invokes requestRestart when configured)', async () => {
    const localAudit = new AuditLog(10);
    const noRestartDash = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: localAudit,
      controller: {
        getStatusSnapshot: async () => ({}),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({}),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
      },
    });
    const noRestartPort = await noRestartDash.start();
    try {
      const res501 = await rawReq(
        noRestartPort,
        'POST',
        '/api/restart',
        { host: `127.0.0.1:${noRestartPort}`, 'content-type': 'application/json' },
        '{}'
      );
      assert.equal(res501.statusCode, 501);
    } finally {
      await noRestartDash.stop();
    }

    let restartCalled = 0;
    const withRestartDash = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: localAudit,
      controller: {
        getStatusSnapshot: async () => ({}),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({}),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
        requestRestart: async () => {
          restartCalled++;
        },
      },
    });
    const withRestartPort = await withRestartDash.start();
    try {
      const res200 = await rawReq(
        withRestartPort,
        'POST',
        '/api/restart',
        { host: `127.0.0.1:${withRestartPort}`, 'content-type': 'application/json' },
        '{}'
      );
      assert.equal(res200.statusCode, 200);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(restartCalled, 1);
    } finally {
      await withRestartDash.stop();
    }
  });

  it('handles POST /api/self-repair and POST /api/diagnostics/dismiss (501 when unsupported, 200 when configured)', async () => {
    const localAudit = new AuditLog(10);
    const unsupportedDash = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: localAudit,
      controller: {
        getStatusSnapshot: async () => ({}),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({}),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
      },
    });
    const unsupportedPort = await unsupportedDash.start();
    try {
      const repair501 = await rawReq(
        unsupportedPort,
        'POST',
        '/api/self-repair',
        { host: `127.0.0.1:${unsupportedPort}`, 'content-type': 'application/json' },
        '{}'
      );
      assert.equal(repair501.statusCode, 501);
      const dismiss501 = await rawReq(
        unsupportedPort,
        'POST',
        '/api/diagnostics/dismiss',
        { host: `127.0.0.1:${unsupportedPort}`, 'content-type': 'application/json' },
        '{}'
      );
      assert.equal(dismiss501.statusCode, 501);
    } finally {
      await unsupportedDash.stop();
    }

    let repairCalls = 0;
    let dismissCalls = 0;
    const supportedDash = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: localAudit,
      controller: {
        getStatusSnapshot: async () => ({}),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({}),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
        runSelfRepair: async () => {
          repairCalls += 1;
          return { ok: true, repaired: [], degraded: [], diagnostics: [] };
        },
        dismissDiagnostics: () => {
          dismissCalls += 1;
          return { ok: true, diagnostics: [] };
        },
      },
    });
    const supportedPort = await supportedDash.start();
    try {
      const repair200 = await rawReq(
        supportedPort,
        'POST',
        '/api/self-repair',
        { host: `127.0.0.1:${supportedPort}`, 'content-type': 'application/json' },
        '{}'
      );
      assert.equal(repair200.statusCode, 200);
      assert.equal(JSON.parse(repair200.body).ok, true);
      assert.equal(repairCalls, 1);

      const dismiss200 = await rawReq(
        supportedPort,
        'POST',
        '/api/diagnostics/dismiss',
        { host: `127.0.0.1:${supportedPort}`, 'content-type': 'application/json' },
        '{}'
      );
      assert.equal(dismiss200.statusCode, 200);
      assert.deepEqual(JSON.parse(dismiss200.body).diagnostics, []);
      assert.equal(dismissCalls, 1);
    } finally {
      await supportedDash.stop();
    }
  });

  it('enforces LAN IP/CIDR allowlist, LAN Host/Origin rules, and live rebind()', async () => {
    assert.equal(isAllowedDashboardClientIp('127.0.0.1', false, ''), true);
    assert.equal(isAllowedDashboardClientIp('::ffff:127.0.0.1', false, ''), true);
    assert.equal(isAllowedDashboardClientIp('192.168.4.50', false, ''), false);
    assert.equal(isAllowedDashboardClientIp('192.168.4.50', true, ''), true);
    assert.equal(isAllowedDashboardClientIp('::ffff:10.0.0.15', true, ''), true);
    assert.equal(isAllowedDashboardClientIp('100.64.1.2', true, ''), true);
    assert.equal(isAllowedDashboardClientIp('203.0.113.5', true, ''), false);
    assert.equal(isAllowedDashboardClientIp('192.168.4.50', true, '192.168.4.0/24'), true);
    assert.equal(isAllowedDashboardClientIp('192.168.5.50', true, '192.168.4.0/24'), false);
    assert.equal(isAllowedDashboardClientIp('127.0.0.1', true, '192.168.4.0/24'), true);

    assert.equal(isAllowedDashboardHost('192.168.4.72:8933', 8933, false), false);
    assert.equal(isAllowedDashboardHost('192.168.4.72:8933', 8933, true), true);
    assert.equal(isAllowedDashboardHost('203.0.113.5:8933', 8933, true), false);
    assert.equal(isAllowedDashboardHost('evil.example:8933', 8933, true), false);
    assert.equal(
      isAllowedMutationOrigin(
        { host: '192.168.4.72:8933', origin: 'http://192.168.4.72:8933', 'content-type': 'application/json' },
        8933,
        true,
        true
      ),
      true
    );
    assert.equal(
      isAllowedMutationOrigin(
        { host: '192.168.4.72:8933', origin: 'http://192.168.4.99:8933', 'content-type': 'application/json' },
        8933,
        true,
        true
      ),
      false
    );

    const tmpAudit = new AuditLog(10);
    const lanDash = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      lanEnabled: false,
      auditLog: tmpAudit,
      controller: {
        getStatusSnapshot: async () => ({}),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({}),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
      },
    });
    const p1 = await lanDash.start();
    try {
      const blocked = await rawReq(p1, 'GET', '/api/status', { host: `192.168.4.72:${p1}` });
      assert.equal(blocked.statusCode, 403);

      lanDash.setLanAccess({ enabled: true, allowlist: '192.168.4.0/24' });
      const p2 = await lanDash.rebind('0.0.0.0');
      assert.equal(lanDash.host, '0.0.0.0');
      const allowed = await rawReq(p2, 'GET', '/api/status', { host: `192.168.4.72:${p2}` });
      assert.equal(allowed.statusCode, 200);
    } finally {
      await lanDash.stop();
    }
  });

  it('serves GET /, /hub, /api/status, /api/audit, /api/approvals, POST /api/pause, and 404 for unknown routes/assets', async () => {
    const localAudit = new AuditLog(50);
    const localDash = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: localAudit,
      controller: {
        getStatusSnapshot: async () => ({
          proxy: { paused: false, running: true, port: 8932 },
          settings: { readOnlyMode: false },
          services: [],
        }),
        setPaused: async (paused) => ({ paused }),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({ secret: null }),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
      },
    });
    const localPort = await localDash.start();
    try {
      const hostHeader = { host: `127.0.0.1:${localPort}` };
      const home = await rawReq(localPort, 'GET', '/', hostHeader);
      assert.equal(home.statusCode, 200);
      assert.match(home.body, /<!DOCTYPE html>/i);

      const hub = await rawReq(localPort, 'GET', '/hub', hostHeader);
      assert.equal(hub.statusCode, 200);

      const status = await rawReq(localPort, 'GET', '/api/status', hostHeader);
      assert.equal(status.statusCode, 200);
      assert.equal(JSON.parse(status.body).proxy.running, true);

      const audit = await rawReq(localPort, 'GET', '/api/audit', hostHeader);
      assert.equal(audit.statusCode, 200);

      const approvals = await rawReq(localPort, 'GET', '/api/approvals', hostHeader);
      assert.equal(approvals.statusCode, 200);

      const pauseRes = await rawReq(
        localPort,
        'POST',
        '/api/pause',
        { ...hostHeader, 'content-type': 'application/json' },
        JSON.stringify({ paused: true })
      );
      assert.equal(pauseRes.statusCode, 200);

      const missingAsset = await rawReq(localPort, 'GET', '/assets/does-not-exist.css', hostHeader);
      assert.equal(missingAsset.statusCode, 404);

      const css1 = await rawReq(localPort, 'GET', '/assets/common.css', hostHeader);
      assert.equal(css1.statusCode, 200);
      assert.ok(typeof css1.headers.etag === 'string' && css1.headers.etag.length > 0);
      const css304 = await rawReq(localPort, 'GET', '/assets/common.css', {
        ...hostHeader,
        'if-none-match': String(css1.headers.etag),
      });
      assert.equal(css304.statusCode, 304);
      assert.equal(css304.body, '');

      for (const disabledRoute of ['/folder', '/terminal', '/desktop', '/download', '/connector', '/db']) {
        const res501 = await rawReq(localPort, 'GET', disabledRoute, hostHeader);
        assert.equal(res501.statusCode, 501);
        assert.match(String(res501.headers['content-type'] || ''), /text\/html/i);
        assert.match(res501.body, /<!DOCTYPE html>/i);
        assert.match(res501.body, /href="\/"/);
      }

      const notFound = await rawReq(localPort, 'GET', '/no-such-route', hostHeader);
      assert.equal(notFound.statusCode, 404);
    } finally {
      await localDash.stop();
    }
  });

  it('supports scoped approval grant minting, listing, validation, and revocation routes', async () => {
    const aq = new ApprovalQueue();
    const localAudit = new AuditLog(50);
    const makeSnap = () => ({
      approvals: aq.getPending(),
      approvalGrants: aq.listGrants(),
    });
    const localDash = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: localAudit,
      controller: {
        getStatusSnapshot: async () => makeSnap(),
        setPaused: async (paused) => ({ paused }),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({ secret: null }),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
        decideApproval: async (id, approved, reason, grantOptions) => ({
          found: aq.decide(id, approved, reason, grantOptions),
          status: makeSnap(),
        }),
        listApprovalGrants: async () => aq.listGrants(),
        revokeApprovalGrant: async (grantId) => ({
          found: aq.revokeGrant(grantId),
          status: makeSnap(),
        }),
        revokeAllApprovalGrants: async (reason) => ({
          revoked: aq.revokeAllGrants(reason),
          status: makeSnap(),
        }),
        testWebhooks: async (opts) => ({
          ok: true,
          results: [{ id: opts?.targetId || 'wh_all', type: 'ntfy', ok: true, status: 200 }],
        }),
      },
    });
    const localPort = await localDash.start();
    try {
      const hostHeader = { host: `127.0.0.1:${localPort}` };
      const jsonHeaders = { ...hostHeader, 'content-type': 'application/json' };

      const pendingPromise = aq.requestApproval({
        toolName: 'terminal_exec',
        argsSummary: 'npm test',
        clientIp: '127.0.0.1',
        timeoutMs: 5_000,
        scopeKey: 'cwd:/repo',
      });
      const pendingId = aq.getPending()[0].id;

      // Invalid grantDurationMs rejected with 400
      const badDur = await rawReq(
        localPort,
        'POST',
        `/api/approvals/${pendingId}/decide`,
        jsonHeaders,
        JSON.stringify({ approved: true, grantDurationMs: 1000 })
      );
      assert.equal(badDur.statusCode, 400);

      // Invalid grantMaxUses rejected with 400
      const badUses = await rawReq(
        localPort,
        'POST',
        `/api/approvals/${pendingId}/decide`,
        jsonHeaders,
        JSON.stringify({ approved: true, grantDurationMs: 900_000, grantMaxUses: 0 })
      );
      assert.equal(badUses.statusCode, 400);

      // Valid decide with 15m grant succeeds and appears in GET /api/approvals and GET /api/approvals/grants
      const okDecide = await rawReq(
        localPort,
        'POST',
        `/api/approvals/${pendingId}/decide`,
        jsonHeaders,
        JSON.stringify({ approved: true, grantDurationMs: 900_000, grantMaxUses: 5 })
      );
      assert.equal(okDecide.statusCode, 200);
      const decision = await pendingPromise;
      assert.equal(decision.approved, true);
      assert.ok(decision.grantId);

      const listAll = await rawReq(localPort, 'GET', '/api/approvals', hostHeader);
      assert.equal(listAll.statusCode, 200);
      assert.equal(JSON.parse(listAll.body).grants.length, 1);

      const listGrants = await rawReq(localPort, 'GET', '/api/approvals/grants', hostHeader);
      assert.equal(listGrants.statusCode, 200);
      const grantId = JSON.parse(listGrants.body).grants[0].id;

      // Single revoke + 404 on second revoke
      const rev1 = await rawReq(localPort, 'POST', `/api/approvals/grants/${grantId}/revoke`, jsonHeaders, '{}');
      assert.equal(rev1.statusCode, 200);
      const rev2 = await rawReq(localPort, 'POST', `/api/approvals/grants/${grantId}/revoke`, jsonHeaders, '{}');
      assert.equal(rev2.statusCode, 404);

      // Revoke-all clears active grants
      const p2 = aq.requestApproval({
        toolName: 'browser_click',
        argsSummary: 'btn',
        clientIp: '127.0.0.1',
        timeoutMs: 5_000,
        scopeKey: 'domain:example.com',
      });
      aq.decide(aq.getPending()[0].id, true, undefined, { durationMs: 900_000 });
      await p2;
      const revAll = await rawReq(localPort, 'POST', '/api/approvals/grants/revoke-all', jsonHeaders, '{}');
      assert.equal(revAll.statusCode, 200);
      assert.equal(JSON.parse(revAll.body).revoked, 1);
      assert.equal(aq.listGrants().length, 0);

      // Loopback POST /api/webhooks/test returns delivery results
      const whTest = await rawReq(
        localPort,
        'POST',
        '/api/webhooks/test',
        jsonHeaders,
        JSON.stringify({ targetId: 'wh_1' })
      );
      assert.equal(whTest.statusCode, 200);
      assert.equal(JSON.parse(whTest.body).ok, true);
      assert.equal(JSON.parse(whTest.body).results[0].id, 'wh_1');
    } finally {
      await localDash.stop();
    }
  });
});
