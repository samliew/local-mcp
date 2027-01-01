// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  BUILTIN_AD_TRACKER_DOMAINS,
  evaluateEgressRequestPolicy,
  isDomainInSet,
  isHeavyResourceRequest,
  loadAdTrackerBlocklist,
  parseEasyListDomains,
  startEgressProxy,
} from '../../src/local-browser/egress-proxy.js';
import { shouldStartEgressProxy } from '../../src/local-browser/playwright-manager.js';
import {
  BROWSER_STATE_RECIPE_TOOL_DEFS,
  BROWSER_STATE_RECIPE_TOOL_NAMES,
  executeBrowserStateRecipeTool,
} from '../../src/local-browser/state-recipe-tools.js';
import { renderBrowserDashboardView } from '../../src/local-browser/dashboard-view.js';
import { resolveStorageStatePath } from '../../src/local-browser/profile-manager.js';

/**
 * Sends a raw HTTP request directly to the proxy socket so we can send absolute URLs,
 * CONNECT requests, and malformed authorities cleanly.
 *
 * @param {number} port
 * @param {string} rawRequest
 * @returns {Promise<string>}
 */
function rawProxyRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest);
    });
    /** @type {Buffer[]} */
    const chunks = [];
    sock.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
}

/**
 * Sends an HTTP request through the proxy using `http.request`.
 *
 * @param {number} port
 * @param {string} urlPath
 * @param {Record<string, string>} [headers]
 * @returns {Promise<{ statusCode: number, body: string }>}
 */
function proxyHttpGet(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: urlPath, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('local-browser egress-proxy coverage', () => {
  it('blocks malformed URLs, forbidden schemes, internal hostnames, private IPs, and domain rules', async (t) => {
    let policy = /** @type {{ blockedDomains?: string[], allowedDomains?: string[] } | null} */ ({
      blockedDomains: ['blocked.example.com'],
      allowedDomains: ['allowed.example.com', '203.0.113.10'],
    });
    const proxy = await startEgressProxy({
      connectTimeoutMs: 250,
      getPolicy: () => policy,
      lookupFn: async (hostname) => {
        if (hostname === 'allowed.example.com') {
          return [{ address: '203.0.113.10', family: 4 }];
        }
        if (hostname === 'blocked.example.com' || hostname === 'other.example.com') {
          return [{ address: '93.184.216.34', family: 4 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    t.after(async () => {
      await proxy.close();
      await proxy.close(); // verify idempotent close
    });

    assert.equal(proxy.url, `http://127.0.0.1:${proxy.port}`);
    assert.ok(proxy.port > 0);

    // Malformed URL
    const badUrl = await proxyHttpGet(proxy.port, '/relative-only');
    assert.equal(badUrl.statusCode, 400);
    assert.match(badUrl.body, /Bad Request/i);

    // Disallowed scheme
    const ftpRes = await proxyHttpGet(proxy.port, 'ftp://allowed.example.com/file');
    assert.equal(ftpRes.statusCode, 403);
    assert.match(ftpRes.body, /Forbidden scheme/i);

    // Internal hostnames
    for (const internalHost of ['localhost', 'sub.localhost', 'printer.local', 'db.internal', 'box.ts.net']) {
      const res = await proxyHttpGet(proxy.port, `http://${internalHost}:8080/`);
      assert.equal(res.statusCode, 403, `Expected 403 for ${internalHost}`);
      assert.match(res.body, /Blocked (?:SSRF\/)?internal/i);
    }

    // Blocked domain rule
    const blockedRes = await proxyHttpGet(proxy.port, 'http://blocked.example.com/');
    assert.equal(blockedRes.statusCode, 403);
    assert.match(blockedRes.body, /blocked domain rule/i);

    // Not in allowedDomains
    const notAllowedRes = await proxyHttpGet(proxy.port, 'http://other.example.com/');
    assert.equal(notAllowedRes.statusCode, 403);
    assert.match(notAllowedRes.body, /allowedDomains/i);

    // Clear policy to reach private IP literal & DNS-resolved private IP paths
    policy = null;
    const privIp = await proxyHttpGet(proxy.port, 'http://127.0.0.1:8080/');
    assert.equal(privIp.statusCode, 403);
    assert.match(privIp.body, /private(?:\/internal)? IP/i);

    const privIp10 = await proxyHttpGet(proxy.port, 'http://10.0.0.5/');
    assert.equal(privIp10.statusCode, 403);

    const privDns = await proxyHttpGet(proxy.port, 'http://rebind.example.com/');
    assert.equal(privDns.statusCode, 403);

    // Public/reserved IP literal blocked when SSRF rules consider TEST-NET reserved
    const pubIp = await proxyHttpGet(proxy.port, 'http://203.0.113.10:1/', {
      'Proxy-Connection': 'keep-alive',
      'Proxy-Authorization': 'Basic abc',
    });
    assert.ok(pubIp.statusCode === 403 || pubIp.statusCode === 502);

    // Allowed host with custom lookupFn (and default port 80)
    policy = { allowedDomains: ['allowed.example.com'] };
    const pubHost = await proxyHttpGet(proxy.port, 'http://allowed.example.com/test?q=1');
    assert.ok(pubHost.statusCode === 403 || pubHost.statusCode === 502);
  });

  it('filters ad/tracker domains, supports EasyList files, bypasses listed domains without bypassing SSRF, and blocks heavy resources in text mode', async (t) => {
    const tmpDir = await createTempDir('lmcp-adblock-', t);
    const listFile = path.join(tmpDir, 'adblock-domains.txt');
    await writeFile(
      listFile,
      [
        '! Comment line',
        '[Adblock Plus 2.0]',
        '@@||allowed-exception.example^',
        'example.com##.banner',
        '||custom-tracker.example^$third-party',
        'metrics.vendor.example',
      ].join('\n'),
      'utf8'
    );

    assert.deepEqual(parseEasyListDomains('||ads.example^$third-party\n! skip\n@@||ok.example^\ntracker.example'), [
      'ads.example',
      'tracker.example',
    ]);
    const blocklist = loadAdTrackerBlocklist(listFile);
    assert.equal(blocklist.has(BUILTIN_AD_TRACKER_DOMAINS[0]), true);
    assert.equal(isDomainInSet('sub.doubleclick.net', blocklist), true);
    assert.equal(isDomainInSet('sub.custom-tracker.example', blocklist), true);
    assert.equal(isDomainInSet('metrics.vendor.example', blocklist), true);
    assert.equal(isDomainInSet('docs.example.org', blocklist), false);

    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];

    // SSRF runs first and CANNOT be bypassed by adBlockBypassDomains
    const ssrfLiteral = await evaluateEgressRequestPolicy({
      url: 'http://127.0.0.1:8080/secret',
      policy: { blockAdsAndTrackers: true, adBlockBypassDomains: ['127.0.0.1', 'localhost', '*.example.com'] },
      blocklist,
      lookupFn: publicLookup,
    });
    assert.equal(ssrfLiteral.allowed, false);
    assert.equal(ssrfLiteral.category, 'ssrf');

    const ssrfDns = await evaluateEgressRequestPolicy({
      url: 'https://doubleclick.net/pixel',
      policy: { blockAdsAndTrackers: true, adBlockBypassDomains: ['doubleclick.net'] },
      blocklist,
      lookupFn: privateLookup,
    });
    assert.equal(ssrfDns.allowed, false);
    assert.equal(ssrfDns.category, 'ssrf');

    // Ad/tracker blocked when enabled and not bypassed
    const adBlocked = await evaluateEgressRequestPolicy({
      url: 'https://stats.doubleclick.net/track.js',
      policy: { blockAdsAndTrackers: true },
      blocklist,
      lookupFn: publicLookup,
    });
    assert.equal(adBlocked.allowed, false);
    assert.equal(adBlocked.category, 'ad_tracker');

    // Bypassed by target domain or initiator Referer host
    const adBypassTarget = await evaluateEgressRequestPolicy({
      url: 'https://stats.doubleclick.net/track.js',
      policy: { blockAdsAndTrackers: true, adBlockBypassDomains: ['doubleclick.net'] },
      blocklist,
      lookupFn: publicLookup,
    });
    assert.equal(adBypassTarget.allowed, true);

    const adBypassReferer = await evaluateEgressRequestPolicy({
      url: 'https://stats.doubleclick.net/track.js',
      headers: { referer: 'https://news.publisher.example/article' },
      policy: { blockAdsAndTrackers: true, adBlockBypassDomains: ['*.publisher.example'] },
      blocklist,
      lookupFn: publicLookup,
    });
    assert.equal(adBypassReferer.allowed, true);

    // Heavy resources blocked in text mode only
    assert.equal(isHeavyResourceRequest('https://cdn.example.org/hero.webp'), true);
    assert.equal(isHeavyResourceRequest('https://cdn.example.org/asset', { 'sec-fetch-dest': 'font' }), true);
    assert.equal(isHeavyResourceRequest('https://cdn.example.org/app.js'), false);

    const heavyBlocked = await evaluateEgressRequestPolicy({
      url: 'https://cdn.example.org/hero.png',
      policy: { blockHeavyResourcesInTextMode: true },
      textMode: true,
      blocklist,
      lookupFn: publicLookup,
    });
    assert.equal(heavyBlocked.allowed, false);
    assert.equal(heavyBlocked.category, 'heavy_resource');

    const heavyAllowedNormal = await evaluateEgressRequestPolicy({
      url: 'https://cdn.example.org/hero.png',
      policy: { blockHeavyResourcesInTextMode: true },
      textMode: false,
      blocklist,
      lookupFn: publicLookup,
    });
    assert.equal(heavyAllowedNormal.allowed, true);

    // End-to-end proxy fails fast without issuing DNS lookup / outbound request? Wait: SSRF DNS runs first,
    // verify zero outbound sockets & blocked-request stats incremented accurately.
    const proxy = await startEgressProxy({
      getPolicy: () => ({ blockAdsAndTrackers: true, blockHeavyResourcesInTextMode: true }),
      blocklist,
      isTextMode: () => true,
      lookupFn: publicLookup,
    });
    t.after(() => proxy.close());

    const rAd = await proxyHttpGet(proxy.port, 'http://ads.doubleclick.net/banner.js');
    assert.equal(rAd.statusCode, 403);
    const rImg = await proxyHttpGet(proxy.port, 'http://cdn.example.org/photo.jpg');
    assert.equal(rImg.statusCode, 403);
    const rSsrf = await proxyHttpGet(proxy.port, 'http://127.0.0.1:9999/');
    assert.equal(rSsrf.statusCode, 403);
    assert.deepEqual(proxy.getStats(), {
      totalBlocked: 3,
      ssrfBlocked: 1,
      domainBlocked: 0,
      adTrackerBlocked: 1,
      heavyResourceBlocked: 1,
    });
    proxy.resetStats();
    assert.equal(proxy.getStats().totalBlocked, 0);

    // Bridge-attached extension profiles stay untouched unless explicitly opted in
    assert.equal(
      shouldStartEgressProxy('extension', { blockInternalUrls: true }, { blockAdsAndTrackers: true }),
      false
    );
    assert.equal(
      shouldStartEgressProxy(
        'extension',
        { blockInternalUrls: true, adBlockOnExtension: true },
        { blockAdsAndTrackers: true }
      ),
      true
    );
    assert.equal(shouldStartEgressProxy('cdp', { blockInternalUrls: true }, { blockAdsAndTrackers: true }), false);
    assert.equal(shouldStartEgressProxy('isolated', { blockInternalUrls: false }, { blockAdsAndTrackers: true }), true);
    assert.equal(
      shouldStartEgressProxy('isolated', { blockInternalUrls: false }, { blockAdsAndTrackers: false }),
      false
    );

    // Dashboard renders Phase 1.3 ad-block controls
    const dashHtml = renderBrowserDashboardView([], { settings: {} });
    assert.match(dashHtml, /id="set-block-ads"/);
    assert.match(dashHtml, /id="set-block-heavy"/);
    assert.match(dashHtml, /id="set-adblock-bypass"/);
  });

  it('handles CONNECT malformed authorities, SSRF blocks, IPv6 brackets, and upstream errors', async (t) => {
    const proxy = await startEgressProxy({
      connectTimeoutMs: 250,
      getPolicy: () => null,
      lookupFn: async (hostname) => {
        if (hostname === 'public.example.com') {
          return [{ address: '203.0.113.20', family: 4 }];
        }
        return [{ address: '192.168.1.10', family: 4 }];
      },
    });
    t.after(async () => {
      await proxy.close();
    });

    // Malformed CONNECT authorities
    for (const auth of ['[::1', '[::1]:99999', ':443', 'bad:0', 'bad:abc']) {
      const resp = await rawProxyRequest(proxy.port, `CONNECT ${auth} HTTP/1.1\r\nHost: x\r\n\r\n`);
      assert.match(resp, /400 Bad Request/, `Expected 400 for CONNECT "${auth}"`);
    }

    // Blocked internal CONNECT
    const intResp = await rawProxyRequest(proxy.port, 'CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n');
    assert.match(intResp, /403 Forbidden/);

    // Blocked IPv6 private CONNECT (default port)
    const v6Resp = await rawProxyRequest(proxy.port, 'CONNECT [::1] HTTP/1.1\r\nHost: [::1]\r\n\r\n');
    assert.match(v6Resp, /403 Forbidden/);

    // Blocked private DNS CONNECT (no port -> defaults to 443)
    const privDnsResp = await rawProxyRequest(
      proxy.port,
      'CONNECT private.example.com HTTP/1.1\r\nHost: private.example.com\r\n\r\n'
    );
    assert.match(privDnsResp, /403 Forbidden/);

    // Public/TEST-NET CONNECT reaches SSRF guard (403) or upstream socket error/timeout (502)
    const pubResp = await rawProxyRequest(
      proxy.port,
      'CONNECT public.example.com:1 HTTP/1.1\r\nHost: public.example.com:1\r\n\r\n'
    );
    assert.match(pubResp, /502 Bad Gateway|403 Forbidden/);
  });

  it('handles HTTP client abort and public IPv6 CONNECT without crashing', async (t) => {
    const proxy = await startEgressProxy({
      connectTimeoutMs: 400,
      getPolicy: () => undefined,
      lookupFn: async () => [{ address: '203.0.113.30', family: 4 }],
    });
    t.after(async () => {
      await proxy.close();
    });

    // Abort an in-flight request quickly
    await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: proxy.port,
        method: 'GET',
        path: 'http://203.0.113.30:1/slow',
      });
      req.on('error', () => resolve(undefined));
      req.flushHeaders();
      setTimeout(() => {
        req.destroy();
        resolve(undefined);
      }, 20);
    });

    // Public IPv6 bracketed CONNECT with valid port
    const v6Pub = await rawProxyRequest(
      proxy.port,
      'CONNECT [2001:db8::1]:1 HTTP/1.1\r\nHost: [2001:db8::1]:1\r\n\r\n'
    );
    assert.match(v6Pub, /502 Bad Gateway|403 Forbidden/);
  });
});

describe('local-browser state-recipe-tools coverage', () => {
  it('exports expected tool definitions and names', () => {
    assert.ok(BROWSER_STATE_RECIPE_TOOL_DEFS.length >= 8);
    assert.ok(BROWSER_STATE_RECIPE_TOOL_NAMES.has('browser_state_save'));
    assert.ok(BROWSER_STATE_RECIPE_TOOL_NAMES.has('browser_recipe_run'));
  });

  it('lists profiles and states including corrupt and oversized files', async (t) => {
    const dataDir = await createTempDir('lmcp-browser-state-', t);
    const profiles = await executeBrowserStateRecipeTool('browser_profile_list', { engine: 'firefox' }, { dataDir });
    assert.equal(profiles.engine, 'firefox');
    assert.ok(Array.isArray(profiles.profiles));

    // Create a valid state, a corrupt state, and an oversized state (>10 MiB)
    const validRes = await executeBrowserStateRecipeTool(
      'browser_state_save',
      {
        name: 'alpha',
        state: {
          cookies: [{ name: 'sid', domain: 'example.com' }, { name: 'dup', domain: 'example.com' }, null],
          origins: [{ origin: 'https://example.com', localStorage: [] }, null],
        },
      },
      { dataDir, requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(validRes.ok, true);
    assert.equal(validRes.cookieCount, 3);
    assert.equal(validRes.originCount, 2);

    const corruptPath = resolveStorageStatePath(dataDir, 'chrome', 'corrupt');
    await mkdir(path.dirname(corruptPath), { recursive: true });
    await writeFile(corruptPath, '{not json', 'utf8');

    const bigPath = resolveStorageStatePath(dataDir, 'chrome', 'huge');
    await writeFile(bigPath, Buffer.alloc(10 * 1024 * 1024 + 1, 0x20));

    const listRes = await executeBrowserStateRecipeTool('browser_state_list', {}, { dataDir });
    assert.equal(listRes.count, 3);
    const states = /** @type {Array<Record<string, unknown>>} */ (listRes.states);
    assert.ok(states.some((s) => s.name === 'alpha' && s.cookieCount === 3 && s.originCount === 2));
    assert.ok(states.some((s) => s.name === 'corrupt' && s.cookieCount === 0));
    assert.ok(states.some((s) => s.name === 'huge' && s.oversized === true));
  });

  it('covers state save, load, and export guard branches', async (t) => {
    const dataDir = await createTempDir('lmcp-browser-guards-', t);

    // Save: read-only, invalid name, approval denial, capture callback, empty fallback
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_state_save', { name: 's1' }, { dataDir, readOnly: true }),
      /Read-Only/
    );
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_state_save', { name: 'Bad Name!' }, { dataDir }),
      /Invalid storage state name/
    );
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_state_save',
          { name: 's1' },
          { dataDir, requestApproval: async () => ({ approved: false, reason: 'denied by operator' }) }
        ),
      /denied/i
    );

    const approve = async () => ({ approved: true });
    const captured = await executeBrowserStateRecipeTool(
      'browser_state_save',
      { name: 'captured' },
      {
        dataDir,
        requestApproval: approve,
        onCaptureStorageState: async () => ({
          cookies: [{ name: 'c1', domain: 'app.test' }],
          origins: [{ origin: 'https://app.test' }],
        }),
      }
    );
    assert.equal(captured.cookieCount, 1);

    const empty = await executeBrowserStateRecipeTool(
      'browser_state_save',
      { name: 'empty' },
      { dataDir, requestApproval: approve }
    );
    assert.equal(empty.cookieCount, 0);
    assert.equal(empty.originCount, 0);

    // Non-array state fields normalize to empty arrays
    const normalized = await executeBrowserStateRecipeTool(
      'browser_state_save',
      { name: 'norm', state: { cookies: 'nope', origins: 123 } },
      { dataDir, requestApproval: approve }
    );
    assert.equal(normalized.cookieCount, 0);
    assert.equal(normalized.originCount, 0);

    // Load: read-only, invalid name, approval denial, missing state, with/without callback
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_state_load', { name: 'captured' }, { dataDir, readOnly: true }),
      /Read-Only/
    );
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_state_load', { name: '../bad' }, { dataDir }),
      /Invalid storage state name/
    );
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_state_load',
          { name: 'captured' },
          { dataDir, requestApproval: async () => ({ approved: false, reason: 'no' }) }
        ),
      /no|denied/i
    );
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_state_load',
          { name: 'does-not-exist' },
          { dataDir, requestApproval: approve }
        ),
      /not found|ENOENT/i
    );

    const loadedNoCb = await executeBrowserStateRecipeTool(
      'browser_state_load',
      { name: 'captured' },
      { dataDir, requestApproval: approve }
    );
    assert.equal(loadedNoCb.applied, false);

    const loadedWithCb = await executeBrowserStateRecipeTool(
      'browser_state_load',
      { name: 'captured' },
      { dataDir, requestApproval: approve, onApplyStorageState: async () => true }
    );
    assert.equal(loadedWithCb.applied, true);
    assert.equal(loadedWithCb.cookieCount, 1);

    // Export: invalid name, remote secret block, redacted, approval denial, revalidate flip, approved raw
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_state_export', { name: 'BAD!' }, { dataDir }),
      /Invalid storage state name/
    );
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_state_export',
          { name: 'captured', include_secrets: true },
          { dataDir, isRemoteClient: true }
        ),
      /remote AI clients/
    );

    const redacted = await executeBrowserStateRecipeTool(
      'browser_state_export',
      { name: 'captured', include_secrets: false },
      { dataDir }
    );
    assert.equal(redacted.redacted, true);
    assert.deepEqual(redacted.domains, ['app.test']);
    assert.deepEqual(redacted.origins, ['https://app.test']);

    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_state_export',
          { name: 'captured', include_secrets: true },
          { dataDir, requestApproval: async () => ({ approved: false, reason: 'nope' }) }
        ),
      /nope|denied/i
    );

    // Flip isRemoteClient during approval to trigger revalidate branch
    const flippedDeps = {
      dataDir,
      isRemoteClient: false,
      requestApproval: async () => {
        flippedDeps.isRemoteClient = true;
        return { approved: true };
      },
    };
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool('browser_state_export', { name: 'captured', include_secrets: true }, flippedDeps),
      /remote AI clients/
    );

    const raw = await executeBrowserStateRecipeTool(
      'browser_state_export',
      { name: 'captured', include_secrets: true },
      { dataDir, requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(raw.redacted, false);
    assert.ok(raw.state);
  });

  it('covers recipe list, run, delete, and unknown tool branches', async (t) => {
    const dataDir = await createTempDir('lmcp-browser-recipes-', t);
    const recipes = [
      {
        key: 'r1',
        domain: 'Example.com',
        taskNormalized: 'sign in',
        steps: [{ action: 'click' }],
        hits: 3,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        key: 'r2',
        domain: 'other.org',
        taskNormalized: 'search',
        steps: [],
        hits: 1,
        updatedAt: '2026-01-02T00:00:00Z',
      },
    ];
    const mockStore = /** @type {any} */ ({
      list: () => recipes,
      deleteRecipe: async (/** @type {string} */ k) => k === 'r1',
    });

    // List with no store
    const emptyList = await executeBrowserStateRecipeTool('browser_recipe_list', {}, { dataDir, recipeStore: null });
    assert.equal(emptyList.count, 0);

    // List unfiltered and filtered
    const allList = await executeBrowserStateRecipeTool('browser_recipe_list', {}, { dataDir, recipeStore: mockStore });
    assert.equal(allList.count, 2);
    const filteredList = await executeBrowserStateRecipeTool(
      'browser_recipe_list',
      { domain: 'EXAMPLE' },
      { dataDir, recipeStore: mockStore }
    );
    assert.equal(filteredList.count, 1);

    // Run guards
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_recipe_run',
          { key: 'r1' },
          { dataDir, readOnly: true, recipeStore: mockStore }
        ),
      /Read-Only/
    );
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_recipe_run', { key: '' }, { dataDir, recipeStore: mockStore }),
      /required/
    );
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool('browser_recipe_run', { key: 'missing' }, { dataDir, recipeStore: mockStore }),
      /not found/
    );
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_recipe_run',
          { key: 'r1' },
          { dataDir, recipeStore: mockStore, requestApproval: async () => ({ approved: false, reason: 'blocked' }) }
        ),
      /blocked|denied/i
    );

    const approve = async () => ({ approved: true });
    const simRun = await executeBrowserStateRecipeTool(
      'browser_recipe_run',
      { key: 'r1', params: ['not-an-object'] },
      { dataDir, recipeStore: mockStore, requestApproval: approve }
    );
    assert.equal(simRun.ok, true);
    assert.deepEqual(simRun.result, { simulated: true });

    const realRun = await executeBrowserStateRecipeTool(
      'browser_recipe_run',
      { key: 'r1', params: { user: 'alice' } },
      { dataDir, recipeStore: mockStore, requestApproval: approve, onRunRecipe: async (_r, p) => ({ ranWith: p }) }
    );
    assert.deepEqual(realRun.result, { ranWith: { user: 'alice' } });

    // Delete guards
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_recipe_delete',
          { key: 'r1' },
          { dataDir, readOnly: true, recipeStore: mockStore }
        ),
      /Read-Only/
    );
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_recipe_delete', { key: '  ' }, { dataDir, recipeStore: mockStore }),
      /required/
    );
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_recipe_delete',
          { key: 'r1' },
          { dataDir, recipeStore: mockStore, requestApproval: async () => ({ approved: false, reason: 'no' }) }
        ),
      /no|denied/i
    );

    const delOk = await executeBrowserStateRecipeTool(
      'browser_recipe_delete',
      { key: 'r1' },
      { dataDir, recipeStore: mockStore, requestApproval: approve }
    );
    assert.equal(delOk.deleted, true);

    const delMissing = await executeBrowserStateRecipeTool(
      'browser_recipe_delete',
      { key: 'r1' },
      { dataDir, recipeStore: null, requestApproval: approve }
    );
    assert.equal(delMissing.deleted, false);

    // Unknown tool
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_unknown_tool', {}, { dataDir }),
      /Unknown browser state\/recipe tool/
    );
  });
});

describe('local-browser dashboard-view coverage', () => {
  it('renders dedicated browser view across full/compact, read-only, paused, disabled, and error states', () => {
    const navItems = [
      { id: 'browser', label: 'Browser', href: '/browser', icon: 'globe', state: 'running', enabled: true },
      { id: 'ssh', label: 'SSH', href: '/ssh', icon: 'terminal', state: 'stopped', enabled: false },
    ];

    const defaultHtml = renderBrowserDashboardView(navItems);
    assert.match(defaultHtml, /data-browser-dedicated-view="true"/);
    assert.match(defaultHtml, /browser-profile-bar/);

    const compactReadOnlyHtml = renderBrowserDashboardView(navItems, {
      paused: true,
      lastError: 'Browser launch failed',
      tunnelUrl: 'https://demo.trycloudflare.com',
      settings: {
        readOnlyMode: true,
        services: {
          browser: { toolsetProfile: 'compact', readOnly: true, enabled: false },
        },
      },
      profiles: ['default', 'work'],
      recipes: [{ key: 'r1', domain: 'example.com' }],
    });
    assert.match(compactReadOnlyHtml, /data-browser-dedicated-view="true"/);
    assert.match(compactReadOnlyHtml, /compact/i);

    const svcReadOnlyHtml = renderBrowserDashboardView(navItems, {
      settings: {
        readOnlyMode: false,
        services: {
          browser: { toolsetProfile: 'full', readOnly: true },
        },
      },
    });
    assert.match(svcReadOnlyHtml, /browser-profile-bar/);
  });
});
