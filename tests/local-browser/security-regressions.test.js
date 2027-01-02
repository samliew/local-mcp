// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { BrowserTaskAgent } from '../../src/local-browser/browser-agent.js';
import { AuthProxyServer } from '../../src/local-browser/browser-proxy.js';
import { PlaywrightManager, validateHeadlessCdpEndpoint } from '../../src/local-browser/playwright-manager.js';
import {
  checkCapabilityScopePolicy,
  checkSelectorOraclePolicy,
  evaluateToolCallPolicy,
  NON_GRANTABLE_BROWSER_TOOLS,
  POLICY_SCOPE_REQUIRED,
  POLICY_UPLOAD_PATH_DENIED,
} from '../../src/local-browser/policy-engine.js';
import { executeBrowserStateRecipeTool } from '../../src/local-browser/state-recipe-tools.js';

/** @param {Record<string, unknown>} policyOverrides */
function makeAgent(policyOverrides = {}, extra = {}) {
  return new BrowserTaskAgent({
    llmRouter: /** @type {any} */ ({ hasAvailableProvider: async () => false }),
    getSettings: () => /** @type {any} */ ({ agentEnabled: true, humanizeMode: 'off', maxSteps: 5, timeoutMs: 5000 }),
    getPolicy: () => ({
      readOnlyMode: false,
      blockInternalUrls: false,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
      disabledTools: [],
      capabilities: { inspect: true, interact: true, eval: true },
      ...policyOverrides,
    }),
    getApprovalTimeoutMs: () => 5000,
    getScreenshotOptions: () => ({ enabled: false, format: 'png', maxWidth: 800, quality: 80 }),
    approvalQueue: null,
    auditLog: new AuditLog(50),
    screenshotGallery: null,
    telemetry: null,
    isPaused: () => false,
    ...extra,
  });
}

describe('local-browser security regressions (B-01..B-09)', () => {
  it('B-01 & B-08: read_article, extract, and scroll_capture enforce eval scope, grantable: false, and TOCTOU re-checks', async () => {
    const noEvalAgent = makeAgent({ capabilities: { inspect: true, interact: true, eval: false } });
    const dummyCall = async () => {
      throw new Error('upstream must not be called when eval scope is disabled');
    };

    const art = await noEvalAgent.runReadArticle({
      args: {},
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: dummyCall,
    });
    assert.equal(art.isError, true);
    assert.match(art.content[0].text, new RegExp(POLICY_SCOPE_REQUIRED));

    const ext = await noEvalAgent.runExtract({
      args: {},
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: dummyCall,
    });
    assert.equal(ext.isError, true);
    assert.match(ext.content[0].text, new RegExp(POLICY_SCOPE_REQUIRED));

    const scr = await noEvalAgent.runScrollCapture({
      args: { steps: 1, include_snapshot: false },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: dummyCall,
    });
    assert.equal(scr.isError, true);
    assert.match(/** @type {any} */ (scr.content[0]).text, new RegExp(POLICY_SCOPE_REQUIRED));

    // Verify scroll_capture requests approval with grantable: false and aborts on TOCTOU eval revocation
    let evalCap = true;
    /** @type {any} */
    let capturedReq = null;
    const queue = /** @type {any} */ ({
      requestApproval: async (/** @type {any} */ req) => {
        capturedReq = req;
        evalCap = false;
        return { approved: true };
      },
    });
    const toctouAgent = makeAgent(
      { approvalEnabled: true, approvalTools: ['browser_evaluate'] },
      {
        approvalQueue: queue,
        getPolicy: () => ({
          readOnlyMode: false,
          blockInternalUrls: false,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: true,
          approvalTools: ['browser_evaluate'],
          disabledTools: [],
          capabilities: { inspect: true, interact: true, eval: evalCap },
        }),
      }
    );
    const toctouRes = await toctouAgent.runScrollCapture({
      args: { steps: 1, include_snapshot: false },
      clientIp: '127.0.0.1',
      activeToken: 'tok',
      upstreamCall: dummyCall,
    });
    assert.equal(capturedReq?.grantable, false);
    assert.equal(toctouRes.isError, true);
    assert.match(/** @type {any} */ (toctouRes.content[0]).text, /eval/i);
  });

  it('B-03: browser_state_export(include_secrets: true) honors live getReadOnly getter and AbortSignal', async (t) => {
    const dataDir = await createTempDir('lmcp-b03-', t);
    await executeBrowserStateRecipeTool(
      'browser_state_save',
      { name: 'sess1', state: { cookies: [{ name: 'sid', value: 'secret', domain: 'app.test' }], origins: [] } },
      { dataDir, getReadOnly: () => false, requestApproval: async () => ({ approved: true }) }
    );

    // Policy engine blocks include_secrets in Read-Only Mode
    const policyDecision = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'browser_state_export', arguments: { name: 'sess1', include_secrets: true } },
      }),
      {
        readOnlyMode: true,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }
    );
    assert.equal(policyDecision.action, 'block');

    // Live getReadOnly flipped during approval aborts export
    let ro = false;
    const ac = new AbortController();
    /** @type {AbortSignal | undefined} */
    let seenSignal;
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_state_export',
          { name: 'sess1', include_secrets: true },
          {
            dataDir,
            getReadOnly: () => ro,
            signal: ac.signal,
            requestApproval: async (_t, _s, opts) => {
              seenSignal = opts?.signal;
              ro = true;
              return { approved: true };
            },
          }
        ),
      /Read-Only/i
    );
    assert.equal(seenSignal, ac.signal);
  });

  it('B-04: _recordOwnedTabUpdate decrements indices greater than closed tab index', () => {
    const proxy = /** @type {any} */ (
      new AuthProxyServer(
        /** @type {any} */ ({
          listenPort: 0,
          upstreamPort: 0,
          getActiveToken: () => 'tok',
          getPolicy: () => ({
            readOnlyMode: false,
            blockInternalUrls: false,
            blockedDomains: [],
            allowedDomains: [],
            approvalEnabled: false,
            approvalTools: [],
          }),
          getBrowserMode: () => 'extension',
          auditLog: new AuditLog(20),
          rateLimiter: { check: () => ({ allowed: true }), record: () => {} },
        })
      )
    );
    const owned = proxy._getOrCreateOwnedTabs('sess-a');
    owned.add(1);
    owned.add(3);
    owned.add(5);
    proxy._recordOwnedTabUpdate(
      'sess-a',
      Buffer.from(JSON.stringify({ params: { arguments: { action: 'close', index: 3 } } })),
      ''
    );
    assert.deepEqual(
      [...owned].sort((a, b) => a - b),
      [1, 4]
    );
  });

  it('B-05: rejects unix:///ws+unix:// CDP endpoints and enforces HTTP 405 GET fallback + SSRF block', async (t) => {
    assert.throws(() => validateHeadlessCdpEndpoint('unix:///tmp/cdp.sock'), /not supported/i);
    assert.throws(() => validateHeadlessCdpEndpoint('ws+unix:///tmp/cdp.sock'), /not supported/i);

    /** @type {Array<string | undefined>} */
    const methods = [];
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/json/new')) {
        methods.push(req.method);
        if (req.method === 'PUT') {
          res.writeHead(405);
          res.end('Method Not Allowed');
          return;
        }
        res.writeHead(500);
        res.end('boom');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    t.after(() => server.close());
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());

    const mgr = new PlaywrightManager({
      port: 0,
      browserMode: 'isolated',
      headlessCdpEndpoint: `http://127.0.0.1:${addr.port}`,
      blockInternalUrls: true,
      profileDir: await createTempDir('lmcp-b05-', t),
      headless: true,
      sharedBrowserContext: true,
      startupTimeoutMs: 5000,
      playwrightCmd: null,
      playwrightExtraArgs: [],
    });

    // Private loopback target URL must be blocked before calling /json/new
    await assert.rejects(
      () => mgr.executeHeadlessCdpExtract({ url: 'http://127.0.0.1:8080/secret', expression: '1' }),
      /SSRF/i
    );
    assert.equal(methods.length, 0);

    // HTTP 405 on PUT /json/new falls back cleanly to GET /json/new
    await assert.rejects(() => mgr.executeHeadlessCdpExtract({ expression: '1', timeoutMs: 3000 }), /HTTP 500/i);
    assert.deepEqual(methods, ['PUT', 'GET']);
  });

  it('B-07 & B-09: symlink escape blocked, batch short aliases normalized, nesting depth capped, and NON_GRANTABLE expanded', async (t) => {
    const tmp = await createTempDir('lmcp-b07-', t);
    const allowedDir = path.join(tmp, 'allowed');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const secretFile = path.join(outsideDir, 'id_rsa');
    fs.writeFileSync(secretFile, 'SECRET');
    const symlinkPath = path.join(allowedDir, 'escape.txt');
    try {
      fs.symlinkSync(secretFile, symlinkPath);
      const symlinkHit = checkCapabilityScopePolicy(
        'browser_file_upload',
        { paths: [symlinkPath] },
        {
          readOnlyMode: false,
          blockInternalUrls: false,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: false,
          approvalTools: [],
          capabilities: { upload: true },
          uploadAllowlistDirs: [allowedDir],
        }
      );
      assert.equal(symlinkHit?.code, POLICY_UPLOAD_PATH_DENIED);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'EPERM') throw err;
    }

    // Short alias in browser_batch_steps
    const aliasHit = checkCapabilityScopePolicy(
      'browser_batch_steps',
      { steps: [{ tool: 'evaluate', args: { function: '() => 1' } }] },
      {
        readOnlyMode: false,
        blockInternalUrls: false,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
        capabilities: { eval: false },
      }
    );
    assert.equal(aliasHit?.code, POLICY_SCOPE_REQUIRED);
    assert.equal(aliasHit?.scope, 'eval');

    // Deeply nested batch steps hit recursion depth cap
    /** @type {any} */
    let nested = [{ tool: 'browser_snapshot' }];
    for (let i = 0; i < 12; i += 1) {
      nested = [{ steps: nested }];
    }
    assert.ok(
      checkCapabilityScopePolicy(
        'browser_batch_steps',
        { steps: nested },
        {
          readOnlyMode: false,
          blockInternalUrls: false,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: false,
          approvalTools: [],
        }
      )
    );
    assert.ok(checkSelectorOraclePolicy('browser_batch_steps', { steps: nested }));

    // B-09 tools present in NON_GRANTABLE_BROWSER_TOOLS
    for (const tool of [
      'browser_run_code_unsafe',
      'browser_state_export',
      'browser_state_load',
      'browser_state_save',
      'browser_drop',
      'browser_cookie_set',
      'browser_cookie_delete',
      'browser_cookie_clear',
      'browser_storage_set',
      'browser_storage_delete',
      'browser_storage_clear',
      'browser_localstorage_set',
      'browser_localstorage_delete',
      'browser_localstorage_clear',
      'browser_sessionstorage_set',
      'browser_sessionstorage_delete',
      'browser_sessionstorage_clear',
      'browser_recipe_delete',
    ]) {
      assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has(tool), true, `${tool} must be non-grantable`);
    }
  });
});
