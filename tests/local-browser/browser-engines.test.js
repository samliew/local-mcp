// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { selectCompactToolSpecs } from '../../src/local-browser/browser-agent.js';
import { transformMcpResponsePayload } from '../../src/local-browser/mcp-transform.js';
import {
  buildPlaywrightArgs,
  getBrowserCapabilities,
  getChrome136CdpLaunchHint,
  validateCdpEndpoint,
} from '../../src/local-browser/playwright-manager.js';
import { evaluateToolCallPolicy, extractToolCallItems } from '../../src/local-browser/policy-engine.js';
import { defaultProfileDirForEngine } from '../../src/shared/config.js';

const BASE_PW_OPTS = {
  port: 8931,
  browserMode: /** @type {const} */ ('profile'),
  profileDir: '/tmp/test-profile',
  headless: false,
  sharedBrowserContext: false,
  playwrightExtraArgs: [],
};

describe('defaultProfileDirForEngine', () => {
  it('namespaces profile directories by engine while preserving chrome-profile', () => {
    const base = '/tmp/lmcp';
    assert.equal(defaultProfileDirForEngine(base, 'chrome'), path.join(base, 'chrome-profile'));
    assert.equal(defaultProfileDirForEngine(base, 'chromium'), path.join(base, 'chrome-profile'));
    assert.equal(defaultProfileDirForEngine(base, 'msedge'), path.join(base, 'msedge-profile'));
    assert.equal(defaultProfileDirForEngine(base, 'firefox'), path.join(base, 'firefox-profile'));
    assert.equal(defaultProfileDirForEngine(base, 'webkit'), path.join(base, 'webkit-profile'));
  });
});

describe('getBrowserCapabilities', () => {
  it('reports supportsExtension and supportsPdf accurately per engine and mode', () => {
    assert.deepEqual(getBrowserCapabilities('chrome', 'extension'), { supportsExtension: true, supportsPdf: true });
    assert.deepEqual(getBrowserCapabilities('msedge', 'profile'), { supportsExtension: true, supportsPdf: true });
    assert.deepEqual(getBrowserCapabilities('chromium', 'isolated'), { supportsExtension: false, supportsPdf: true });
    assert.deepEqual(getBrowserCapabilities('chrome', 'cdp'), { supportsExtension: false, supportsPdf: true });
    assert.deepEqual(getBrowserCapabilities('firefox', 'profile'), { supportsExtension: false, supportsPdf: false });
    assert.deepEqual(getBrowserCapabilities('webkit', 'isolated'), { supportsExtension: false, supportsPdf: false });
  });
});

describe('validateCdpEndpoint', () => {
  it('accepts valid loopback http, https, ws, and wss endpoints', () => {
    assert.equal(validateCdpEndpoint('http://127.0.0.1:9222'), 'http://127.0.0.1:9222');
    assert.equal(
      validateCdpEndpoint('ws://localhost:9222/devtools/browser/abc'),
      'ws://localhost:9222/devtools/browser/abc'
    );
    assert.equal(validateCdpEndpoint('wss://[::1]:9222/devtools'), 'wss://[::1]:9222/devtools');
    assert.equal(validateCdpEndpoint('https://127.0.0.1:9222'), 'https://127.0.0.1:9222');
  });

  it('rejects empty, unsupported schemes, credentials, whitespace, control chars, and shell metacharacters', () => {
    assert.throws(() => validateCdpEndpoint(''), /non-empty/);
    assert.throws(() => validateCdpEndpoint('file:///etc/passwd'), /scheme/);
    assert.throws(() => validateCdpEndpoint('ftp://127.0.0.1:9222'), /scheme/);
    assert.throws(() => validateCdpEndpoint('http://user:pass@127.0.0.1:9222'), /credentials/);
    assert.throws(() => validateCdpEndpoint('http://127.0.0.1:9222/bad path'), /whitespace/);
    assert.throws(() => validateCdpEndpoint('http://127.0.0.1:9222/\n'), /whitespace|control/);
    assert.throws(() => validateCdpEndpoint('http://127.0.0.1:9222/?a=1&b=2'), /metacharacters/);
    assert.throws(() => validateCdpEndpoint('http://127.0.0.1:9222/|calc'), /metacharacters/);
  });

  it('blocks non-loopback hosts unless allowRemoteCdp is true', () => {
    assert.throws(() => validateCdpEndpoint('http://192.168.1.50:9222'), /loopback/);
    assert.equal(validateCdpEndpoint('http://192.168.1.50:9222', { allowRemoteCdp: true }), 'http://192.168.1.50:9222');
  });
});

describe('buildPlaywrightArgs multi-engine & CDP mode', () => {
  it('emits --browser=<engine> for non-CDP modes', () => {
    const args = buildPlaywrightArgs({ ...BASE_PW_OPTS, browserEngine: 'firefox', browserMode: 'profile' });
    assert.ok(args.includes('--browser'));
    assert.equal(args[args.indexOf('--browser') + 1], 'firefox');
    assert.ok(args.includes('--user-data-dir'));
    assert.ok(!args.includes('--cdp-endpoint'));
  });

  it('emits --cdp-endpoint and suppresses launch/profile flags in CDP mode', () => {
    const args = buildPlaywrightArgs({
      ...BASE_PW_OPTS,
      browserMode: 'cdp',
      browserEngine: 'chrome',
      cdpEndpoint: 'http://127.0.0.1:9222',
      headless: true,
      sharedBrowserContext: true,
      playwrightViewportSize: '1280x720',
      playwrightBackground: true,
      playwrightNoTabGroup: true,
    });
    assert.ok(args.includes('--cdp-endpoint'));
    assert.equal(args[args.indexOf('--cdp-endpoint') + 1], 'http://127.0.0.1:9222');
    for (const forbidden of [
      '--browser',
      '--extension',
      '--user-data-dir',
      '--isolated',
      '--headless',
      '--shared-browser-context',
      '--viewport-size',
      '--background',
      '--no-tab-group',
    ]) {
      assert.ok(!args.includes(forbidden), `Expected ${forbidden} to be suppressed in CDP mode`);
    }
  });

  it('rejects unsupported browserEngine values', () => {
    assert.throws(
      () => buildPlaywrightArgs({ ...BASE_PW_OPTS, browserEngine: /** @type {any} */ ('safari-legacy') }),
      /Invalid browserEngine/
    );
  });

  it('provides a Chrome 136+ launch hint referencing chrome-cdp-profile', () => {
    const hint = getChrome136CdpLaunchHint('/tmp/lmcp');
    assert.ok(hint.includes('--remote-debugging-port=9222'));
    assert.ok(hint.includes('chrome-cdp-profile'));
  });
});

describe('nested-URL SSRF policy extraction', () => {
  it('extracts URLs from arbitrary nested objects, arrays, and urls lists', () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'browser_scout',
        arguments: {
          config: {
            targets: [{ targetUrl: 'http://169.254.169.254/latest/meta-data/' }],
            urls: ['https://example.com', 'http://127.0.0.1:8933/admin'],
          },
        },
      },
    });
    const items = extractToolCallItems(body);
    assert.equal(items.length, 1);
    assert.ok(items[0].urls.includes('http://169.254.169.254/latest/meta-data/'));
    assert.ok(items[0].urls.includes('https://example.com'));
    assert.ok(items[0].urls.includes('http://127.0.0.1:8933/admin'));

    const decision = evaluateToolCallPolicy(body, {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
      disabledTools: [],
    });
    assert.equal(decision.action, 'block');
  });
});

describe('browser_pdf_save capability gating', () => {
  it('filters browser_pdf_save out of tools/list when supportsPdf is false', async () => {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        tools: [
          { name: 'browser_navigate', description: 'nav' },
          { name: 'browser_pdf_save', description: 'pdf' },
        ],
      },
    });
    const res = await transformMcpResponsePayload(payload, 'application/json', {
      readOnlyMode: false,
      disabledTools: [],
      rpcMethod: 'tools/list',
      toolName: null,
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery: null,
      supportsPdf: false,
    });
    assert.equal(res.modified, true);
    assert.equal(res.toolsFiltered, 1);
    const parsed = JSON.parse(res.text);
    assert.deepEqual(
      parsed.result.tools.map((/** @type {any} */ t) => t.name),
      ['browser_navigate']
    );
  });

  it('omits browser_pdf_save from selectCompactToolSpecs when supportsPdf is false', () => {
    const tools = [
      { name: 'browser_navigate', description: 'Navigate', parameters: {} },
      { name: 'browser_pdf_save', description: 'Save PDF', parameters: {} },
    ];
    const selected = selectCompactToolSpecs(tools, 'Export this invoice as a PDF', { supportsPdf: false });
    assert.ok(!selected.some((t) => t.name === 'browser_pdf_save'));
    const selectedChrome = selectCompactToolSpecs(tools, 'Export this invoice as a PDF', { supportsPdf: true });
    assert.ok(selectedChrome.some((t) => t.name === 'browser_pdf_save'));
  });
});
