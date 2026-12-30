// @ts-check
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  computeConfigDiff,
  parseKeyExpiry,
  readCliFlag,
  redactSecretsInObject,
  runAuditCommand,
  runConfigCommand,
  runDoctorCommand,
  runKeysCommand,
  runLogsCommand,
} from '../../src/shared/cli-headless.js';
import {
  detectPlaywrightBrowserCache,
  formatMaintenanceOutput,
  MaintenanceManager,
  resolvePlaywrightCliPath,
} from '../../src/shared/maintenance-manager.js';
import { ResourceOffloadStore } from '../../src/shared/resource-offload.js';
import {
  clearCimdCache,
  fetchClientMetadataDocument,
  formatInsufficientScopeHeader,
  isClientMetadataUrl,
} from '../../src/shared/oauth-cimd.js';
import {
  buildSafeSpanAttributes,
  parseTraceContext,
  scrubBaggageForUpstream,
  startChildSpanContext,
} from '../../src/shared/otel-tracing.js';
import {
  $,
  App,
  appendKv,
  applyDocumentTheme,
  applyHostStyleVariables,
  canMutate,
  clearEl,
  disablePanelActions,
  el,
  extractStructured,
  extractToolError,
  fmtBytes,
  getMcpAppVersion,
  initTabs,
  renderReadOnlyNotice,
  setBadge,
  showToast,
  startAutoRefresh,
} from '../../src/shared/mcp-app-shell.js';
import {
  destroyEditor,
  enhanceAll,
  lintYamlText,
  mountEditor,
  syncFromTextarea,
} from '../../src/shared/editor-client.js';
import { renderWorkflowDag, updateRunStatuses } from '../../src/shared/dag-client.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('cli-headless coverage', () => {
  it('parses flags, expiry, redaction, and diffs', () => {
    assert.equal(readCliFlag(['--name', 'foo', '--limit=10'], '--name'), 'foo');
    assert.equal(readCliFlag(['--name', 'foo', '--limit=10'], '--limit'), '10');
    assert.equal(readCliFlag(['--flag', '--other'], '--flag'), null);

    assert.ok(Date.parse(parseKeyExpiry('2d')) > Date.now());
    assert.ok(Date.parse(parseKeyExpiry('1h')) > Date.now());
    assert.equal(parseKeyExpiry('2027-01-01T00:00:00Z'), '2027-01-01T00:00:00.000Z');
    assert.throws(() => parseKeyExpiry('not-a-date'), /Invalid --expires/);

    const redacted = /** @type {any} */ (
      redactSecretsInObject({ apiKey: 'abc', nested: { password: { a: 1 } }, list: [{ token: 't' }, 'ok'] })
    );
    assert.equal(redacted.apiKey, '[REDACTED]');
    assert.equal(redacted.nested.password, '[REDACTED_OBJECT]');
    assert.equal(redacted.list[0].token, '[REDACTED]');
    assert.equal(redacted.list[1], 'ok');

    const diffs = computeConfigDiff({ a: { b: 2 }, apiKey: 'secret', extra: true }, { a: { b: 1 }, apiKey: '' });
    assert.ok(diffs.some((d) => d.key === 'a.b' && d.value === 2));
    assert.ok(diffs.some((d) => d.key === 'apiKey' && d.value === '[REDACTED]'));
    assert.ok(diffs.some((d) => d.key === 'extra'));
  });

  it('runs keys, config, audit, logs, and doctor subcommands', async (t) => {
    const dir = await createTempDir('lmcp-cli-cov-', t);
    const keysFile = path.join(dir, 'keys.json');
    const configFile = path.join(dir, 'settings.json');
    const logsDir = path.join(dir, 'logs');
    await mkdir(logsDir, { recursive: true });

    const listInitial = await runKeysCommand(['keys', 'list'], { keysFile });
    assert.match(listInitial.output, /Default Master Key/);
    const createdJson = await runKeysCommand(
      ['keys', 'create', '--name', 'k1', '--expires', '7d', '--services', 'fs,term', '--rate-limit', '30', '--json'],
      { keysFile }
    );
    const createdId = JSON.parse(createdJson.output).key.id;
    const createdText = await runKeysCommand(['keys', 'create', '--name', 'k2'], { keysFile });
    assert.match(createdText.output, /Created key/);
    const listText = await runKeysCommand(['keys', 'list'], { keysFile });
    assert.match(listText.output, /k1/);
    const listJson = await runKeysCommand(['keys', 'list', '--json'], { keysFile });
    assert.equal(JSON.parse(listJson.output).keys.length, 3);
    const revoked = await runKeysCommand(['keys', 'revoke', createdId, '--json'], { keysFile });
    assert.equal(JSON.parse(revoked.output).revokedId, createdId);
    await assert.rejects(() => runKeysCommand(['keys', 'revoke'], { keysFile }), /Usage:/);
    await assert.rejects(() => runKeysCommand(['keys', 'bogus'], { keysFile }), /Unknown keys/);

    const diffEmpty = await runConfigCommand(['config', 'diff'], { configFile });
    assert.ok(diffEmpty.ok);
    await runConfigCommand(['config', 'set', 'readOnlyMode', 'true', '--json'], { configFile });
    await runConfigCommand(['config', 'set', 'maxConcurrent', '4'], { configFile });
    await runConfigCommand(['config', 'set', 'custom.arr', '[1,2]'], { configFile });
    await runConfigCommand(['config', 'set', 'custom.bad', '{bad'], { configFile });
    await runConfigCommand(['config', 'set', 'apiKey', 'topsecret'], { configFile });
    const getRedacted = await runConfigCommand(['config', 'get', 'apiKey'], { configFile });
    assert.equal(getRedacted.output, '[REDACTED]');
    const getJson = await runConfigCommand(['config', 'get', 'readOnlyMode', '--json'], { configFile });
    assert.equal(JSON.parse(getJson.output).value, true);
    const getMissing = await runConfigCommand(['config', 'get', 'does.not.exist'], { configFile });
    assert.equal(getMissing.output, 'undefined');
    const diffJson = await runConfigCommand(['config', 'diff', '--json'], { configFile });
    assert.ok(Array.isArray(JSON.parse(diffJson.output).diffs));
    const profList = await runConfigCommand(['config', 'profile', 'list', '--json'], { configFile });
    assert.ok(JSON.parse(profList.output).profiles.includes('compact'));
    const profApply = await runConfigCommand(['config', 'profile', 'apply', 'compact'], { configFile });
    assert.match(profApply.output, /compact/);
    await assert.rejects(() => runConfigCommand(['config', 'get'], { configFile }), /Usage:/);
    await assert.rejects(() => runConfigCommand(['config', 'set', 'a'], { configFile }), /Usage:/);
    await assert.rejects(() => runConfigCommand(['config', 'profile', 'apply', 'bad'], { configFile }), /Usage:/);
    await assert.rejects(
      () => runConfigCommand(['config', 'profile', 'bad'], { configFile }),
      /Unknown config profile/
    );
    await assert.rejects(() => runConfigCommand(['config', 'bogus'], { configFile }), /Unknown config/);

    const auditEmpty = await runAuditCommand(['audit'], { logsDir });
    assert.match(auditEmpty.output, /No matching/);
    const auditCsv = await runAuditCommand(['audit', '--format', 'csv', '--limit', '10'], { logsDir });
    assert.equal(auditCsv.ok, true);
    const auditJsonl = await runAuditCommand(['audit', '--json'], { logsDir });
    assert.equal(auditJsonl.ok, true);

    const logMiss = await runLogsCommand(['logs', '--service', 'fs', '--json'], { logsDir });
    assert.equal(JSON.parse(logMiss.output).missing, true);
    await writeFile(path.join(logsDir, 'daemon.log'), 'line1\nline2\n', 'utf8');
    const logHit = await runLogsCommand(['logs', '--lines', '1'], { logsDir });
    assert.equal(logHit.output, 'line2');
    const logHitJson = await runLogsCommand(['logs', '--json'], { logsDir });
    assert.equal(JSON.parse(logHitJson.output).lines.length, 2);

    const cfg = /** @type {any} */ ({
      dataDir: path.join(dir, 'data'),
      logsDir,
      host: '127.0.0.1',
      playwrightPort: 59991,
      proxyPort: 59992,
      dashboardPort: 59993,
      keysFile,
      configFile,
      meshcentralDir: path.join(dir, 'meshcentral'),
      mdmBinDir: path.join(dir, 'mdm'),
    });
    const docJson = await runDoctorCommand(['doctor', '--fix', '--json'], cfg);
    assert.ok(JSON.parse(docJson.output).fixesApplied.length === 1);
    const docText = await runDoctorCommand(['doctor', '--fix'], cfg);
    assert.match(docText.output, /Fixes applied/);
  });
});

describe('maintenance-manager coverage', () => {
  it('formats output and detects playwright paths across platforms', () => {
    assert.equal(formatMaintenanceOutput('', ''), '');
    const longOut = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n');
    const trimmed = formatMaintenanceOutput(longOut, 'err');
    assert.match(trimmed, /earlier lines omitted/);

    assert.equal(
      resolvePlaywrightCliPath('/pkg', (p) => p.includes('playwright-core')),
      path.join('/pkg', 'node_modules', 'playwright-core', 'cli.js')
    );
    assert.equal(
      resolvePlaywrightCliPath('/pkg', () => false),
      null
    );

    assert.equal(
      detectPlaywrightBrowserCache({ env: { PLAYWRIGHT_BROWSERS_PATH: '/custom' }, existsFn: () => true }).exists,
      true
    );
    assert.match(
      detectPlaywrightBrowserCache({
        platform: 'win32',
        env: {},
        homedirFn: () => 'C:\\Users\\a',
        existsFn: () => false,
      }).cacheDir,
      /ms-playwright/
    );
    assert.match(
      detectPlaywrightBrowserCache({ platform: 'darwin', env: {}, homedirFn: () => '/Users/a', existsFn: () => false })
        .cacheDir,
      /Caches/
    );
    assert.match(
      detectPlaywrightBrowserCache({ platform: 'linux', env: {}, homedirFn: () => '/home/a', existsFn: () => false })
        .cacheDir,
      /\.cache/
    );
  });

  it('exercises all targets, mutex lock, 403/400/501/500 paths, and audit logging', async () => {
    /** @type {any[]} */
    const audits = [];
    const bare = new MaintenanceManager({
      packageRoot: '/nonexistent',
      existsFn: () => false,
      readFileFn: /** @type {any} */ (
        async () => {
          throw new Error('no pkg');
        }
      ),
    });
    const stBare = await bare.getStatus();
    assert.equal(stBare.targets.length, 6);
    assert.equal((await bare.runInstall('mdm')).statusCode, 403);
    assert.equal((await bare.runInstall('nope', { authorized: true })).statusCode, 400);
    for (const id of ['mdm', 'mdm-helpers', 'meshagent', 'cloudflared']) {
      assert.equal((await bare.runInstall(id, { authorized: true })).statusCode, 501);
    }
    assert.equal((await bare.runInstall('playwright', { authorized: true })).statusCode, 400);

    /** @type {any} */
    let releaseMdm = null;
    const full = new MaintenanceManager({
      packageRoot: '/pkg',
      existsFn: (p) => p.includes('node_modules') || p.includes('ms-playwright'),
      readFileFn: /** @type {any} */ (
        async () => JSON.stringify({ version: '2.0.0', dependencies: { playwright: '1.0.0' } })
      ),
      getMdmStatus: async () => ({ installed: true, version: '1.0' }),
      installMdm: () =>
        new Promise((resolve) => {
          releaseMdm = () => resolve({ ok: true });
        }),
      updateMdmHelpers: async () => ({ ok: true, output: 'updated' }),
      getMeshAgentStatus: async () => ({ installed: true, version: '3.0' }),
      installMeshAgent: async () => ({ ok: false, error: 'boom' }),
      getCloudflaredStatus: () => ({ installed: true, binaryPath: '/bin/cf' }),
      installCloudflared: async () => ({ binaryPath: '/bin/cf' }),
      execFileFn: async (_f, args) => {
        if (args.includes('install')) return { stdout: 'ok', stderr: '' };
        throw new Error('fail');
      },
      auditLog: /** @type {any} */ ({ record: (/** @type {any} */ e) => audits.push(e) }),
    });
    const stFull = await full.getStatus();
    assert.ok(stFull.targets.every((x) => x.installed));

    const p1 = full.runInstall('mdm', { authorized: true, force: true });
    const busy = await full.runInstall('cloudflared', { authorized: true });
    assert.equal(busy.statusCode, 409);
    releaseMdm?.();
    assert.equal((await p1).ok, true);
    assert.equal((await full.runInstall('mdm-helpers', { authorized: true })).ok, true);
    assert.equal((await full.runInstall('meshagent', { authorized: true })).ok, false);
    assert.equal((await full.runInstall('cloudflared', { authorized: true })).ok, true);
    assert.equal((await full.runInstall('npm-deps', { authorized: true })).ok, true);
    assert.equal((await full.runInstall('playwright', { authorized: true })).ok, true);
    assert.ok(audits.length >= 6);

    const errMgr = new MaintenanceManager({
      packageRoot: '/pkg',
      existsFn: () => true,
      execFileFn: async () => {
        throw new Error('exec fail');
      },
      installCloudflared: async () => {
        throw new Error('cf boom');
      },
    });
    assert.equal((await errMgr.runInstall('npm-deps', { authorized: true })).statusCode, 500);
    assert.equal((await errMgr.runInstall('cloudflared', { authorized: true })).statusCode, 500);
  });
});

describe('resource-offload, oauth-cimd, and otel-tracing coverage', () => {
  it('offloads, prunes, enforces ownership, paginates, and closes', () => {
    const store = new ResourceOffloadStore({ thresholdBytes: 1024, ttlMs: 1000, maxEntries: 2, maxTotalBytes: 4096 });
    assert.equal(store.maybeOffload({ name: 'small.txt', text: 'hi' }).offloaded, false);
    const big1 = 'a'.repeat(1500);
    const r1 = store.maybeOffload({ name: 'one file.txt', text: big1, ownerKey: 'u1', now: 100 });
    assert.equal(r1.offloaded, true);
    if (!r1.offloaded) return;
    assert.equal(store.read(r1.entry.uri, { ownerKey: 'u2', now: 200 }), null);
    const slice = store.read(r1.entry.id, { ownerKey: 'u1', offset: 0, maxChars: 256, now: 200 });
    assert.equal(slice?.hasMore, true);
    assert.equal(store.read('missing', { now: 200 }), null);
    // Prune via maxEntries & maxTotalBytes
    store.maybeOffload({ name: '2.txt', text: 'b'.repeat(1500), now: 200 });
    store.maybeOffload({ name: '3.txt', text: 'c'.repeat(1500), now: 200 });
    assert.equal(store.read(r1.entry.id, { now: 200 }), null);
    // Prune via TTL
    store.prune(5000);
    assert.equal(store.size, 0);
    store.close();
  });

  it('validates and caches CIMD documents and formats WWW-Authenticate', async () => {
    clearCimdCache();
    assert.equal(isClientMetadataUrl('http://example.com/app.json'), false);
    assert.equal(isClientMetadataUrl('https://example.com/'), false);
    assert.equal(isClientMetadataUrl('https://user:pass@example.com/app.json'), false);
    assert.equal(isClientMetadataUrl('https://example.com/app.json'), true);

    const url = 'https://example.com/client.json';
    await assert.rejects(() => fetchClientMetadataDocument('http://bad'), /valid https/);
    await assert.rejects(
      () => fetchClientMetadataDocument(url, { fetchImpl: async () => new Response('no', { status: 404 }) }),
      /HTTP 404/
    );
    await assert.rejects(
      () => fetchClientMetadataDocument(url, { fetchImpl: async () => new Response('{bad', { status: 200 }) }),
      /valid JSON/
    );
    await assert.rejects(
      () => fetchClientMetadataDocument(url, { fetchImpl: async () => new Response('[]', { status: 200 }) }),
      /JSON object/
    );
    await assert.rejects(
      () =>
        fetchClientMetadataDocument(url, {
          fetchImpl: async () => new Response(JSON.stringify({ client_id: 'https://other/x' }), { status: 200 }),
        }),
      /verbatim/
    );
    await assert.rejects(
      () =>
        fetchClientMetadataDocument(url, {
          fetchImpl: async () =>
            new Response(JSON.stringify({ client_id: url, redirect_uris: ['ftp://bad'] }), { status: 200 }),
        }),
      /redirect_uri/
    );
    await assert.rejects(
      () =>
        fetchClientMetadataDocument(url, {
          fetchImpl: async () => new Response('x'.repeat(70 * 1024), { status: 200 }),
        }),
      /64 KiB/
    );
    const doc = await fetchClientMetadataDocument(url, {
      now: 1000,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            client_id: url,
            client_name: 'Test App',
            redirect_uris: ['http://127.0.0.1:8080/cb'],
            grant_types: ['authorization_code'],
            token_endpoint_auth_method: 'none',
          }),
          { status: 200 }
        ),
    });
    assert.equal(doc.client_name, 'Test App');
    const cached = await fetchClientMetadataDocument(url, { now: 1500 });
    assert.equal(cached.client_id, url);
    clearCimdCache();

    const hdr = formatInsufficientScopeHeader(['read', 'write"'], 'https://api.example.com');
    assert.match(hdr, /scope="read write"/);
  });

  it('handles W3C traceparent parsing, child spans, baggage scrubbing, and attributes', () => {
    assert.equal(parseTraceContext(null), null);
    assert.equal(parseTraceContext('bad'), null);
    assert.equal(parseTraceContext('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);
    const ctx = parseTraceContext('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'vendor=1');
    assert.equal(ctx?.tracestate, 'vendor=1');
    const child = startChildSpanContext(ctx);
    assert.equal(child.traceId, ctx?.traceId);
    assert.equal(child.tracestate, 'vendor=1');
    const root = startChildSpanContext(null);
    assert.equal(root.parentSpanId, null);

    const scrubbed = scrubBaggageForUpstream({ baggage: 'keep=1, secret=2', traceparent: 'x' }, ['keep']);
    assert.equal(scrubbed.baggage, 'keep=1');
    assert.equal(scrubBaggageForUpstream({ baggage: 'secret=2' }).baggage, undefined);

    const attrs = buildSafeSpanAttributes({
      service: 'fs',
      tool: 'read',
      outcome: 'ok',
      durationMs: 12.345,
      keyId: 'k1',
    });
    assert.equal(attrs['mcp.duration_ms'], 12.35);
    assert.equal(attrs['mcp.key_id'], 'k1');
  });
});

/**
 * Creates a minimal DOM stub for exercising UI helper modules in Node.
 */
function makeDomStub() {
  /** @type {Map<string, any>} */
  const byId = new Map();
  /** @type {Map<string, any[]>} */
  const listeners = new Map();
  const makeNode = (/** @type {string} */ tag = 'div', /** @type {string} */ id = '') => {
    /** @type {Set<string>} */
    const classes = new Set();
    /** @type {Map<string, string>} */
    const attrs = new Map();
    /** @type {Map<string, Array<(ev: any) => void>>} */
    const nodeListeners = new Map();
    /** @type {any[]} */
    const children = [];
    const node = /** @type {any} */ ({
      tagName: tag.toUpperCase(),
      id,
      className: '',
      textContent: '',
      innerHTML: '',
      disabled: false,
      style: /** @type {any} */ ({
        colorScheme: '',
        height: '',
        transform: '',
        transformOrigin: '',
        setProperty(/** @type {string} */ k, /** @type {string} */ v) {
          this[k] = v;
        },
      }),
      classList: {
        add: (/** @type {string} */ c) => classes.add(c),
        remove: (/** @type {string} */ c) => classes.delete(c),
        toggle: (/** @type {string} */ c, /** @type {boolean | undefined} */ force) => {
          const next = force === undefined ? !classes.has(c) : force;
          if (next) classes.add(c);
          else classes.delete(c);
          return next;
        },
        contains: (/** @type {string} */ c) => classes.has(c),
      },
      setAttribute: (/** @type {string} */ k, /** @type {string} */ v) => attrs.set(k, v),
      getAttribute: (/** @type {string} */ k) => attrs.get(k) ?? null,
      addEventListener: (/** @type {string} */ ev, /** @type {(e: any) => void} */ fn, /** @type {any} */ opts) => {
        const arr = nodeListeners.get(ev) ?? [];
        arr.push(fn);
        nodeListeners.set(ev, arr);
        opts?.signal?.addEventListener('abort', () => {
          const cur = nodeListeners.get(ev) ?? [];
          nodeListeners.set(
            ev,
            cur.filter((x) => x !== fn)
          );
        });
      },
      dispatch: (/** @type {string} */ ev, /** @type {any} */ payload) => {
        for (const fn of nodeListeners.get(ev) ?? []) fn(payload);
      },
      appendChild: (/** @type {any} */ child) => {
        children.push(child);
        return child;
      },
      removeChild: (/** @type {any} */ child) => {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
      },
      get firstChild() {
        return children[0] ?? null;
      },
      focus: () => {
        doc.activeElement = node;
      },
      getBoundingClientRect: () => ({ width: 300, height: 200 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
    });
    if (id) byId.set(id, node);
    return node;
  };
  const root = makeNode('html');
  const body = makeNode('body');
  const doc = /** @type {any} */ ({
    documentElement: root,
    body,
    hidden: false,
    activeElement: null,
    getElementById: (/** @type {string} */ id) => byId.get(id) ?? null,
    createElement: (/** @type {string} */ tag) => makeNode(tag),
    createTextNode: (/** @type {string} */ text) => ({ textContent: text }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (/** @type {string} */ ev, /** @type {any} */ fn) => {
      const arr = listeners.get(ev) ?? [];
      arr.push(fn);
      listeners.set(ev, arr);
    },
    removeEventListener: (/** @type {string} */ ev, /** @type {any} */ fn) => {
      const arr = listeners.get(ev) ?? [];
      listeners.set(
        ev,
        arr.filter((x) => x !== fn)
      );
    },
  });
  return { doc, makeNode, byId, listeners };
}

describe('mcp-app-shell, editor-client, and dag-client coverage', () => {
  it('covers mcp-app-shell helpers and App lifecycle', async () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const { doc, makeNode } = makeDomStub();
    const tablist = makeNode('div');
    const tabA = makeNode('button', 'tab-btn-a');
    tabA.setAttribute('role', 'tab');
    makeNode('button', 'tab-btn-b');
    const panelA = makeNode('div', 'panel-a');
    const panelB = makeNode('div', 'panel-b');
    const toast = makeNode('div', 'toast');
    const actionBtn = makeNode('button', 'act');
    doc.querySelector = (/** @type {string} */ sel) => (sel.includes('tablist') ? tablist : null);
    doc.querySelectorAll = () => [tabA, actionBtn];
    /** @type {any[]} */
    const winListeners = [];
    const posted = /** @type {any[]} */ ([]);
    const fakeWin = /** @type {any} */ ({
      innerWidth: 800,
      parent: null,
      addEventListener: (/** @type {string} */ ev, /** @type {any} */ fn) => winListeners.push({ ev, fn }),
      removeEventListener: (/** @type {string} */ ev, /** @type {any} */ fn) => {
        const i = winListeners.findIndex((x) => x.ev === ev && x.fn === fn);
        if (i >= 0) winListeners.splice(i, 1);
      },
      postMessage: (/** @type {any} */ payload) => {
        posted.push(payload);
        if (payload.method === 'ui/initialize') {
          queueMicrotask(() => {
            for (const l of winListeners) {
              if (l.ev === 'message') {
                l.fn({
                  source: fakeWin,
                  data: {
                    jsonrpc: '2.0',
                    id: payload.id,
                    result: { hostInfo: { name: 'h' }, hostCapabilities: {}, hostContext: { theme: 'dark' } },
                  },
                });
              }
            }
          });
        } else if (payload.id !== undefined && payload.method) {
          queueMicrotask(() => {
            for (const l of winListeners) {
              if (l.ev === 'message') {
                l.fn({
                  source: fakeWin,
                  data: {
                    jsonrpc: '2.0',
                    id: payload.id,
                    result: { content: [{ type: 'text', text: '{"ok":true}' }] },
                  },
                });
              }
            }
          });
        }
      },
    });
    globalThis.document = doc;
    globalThis.window = fakeWin;
    try {
      applyDocumentTheme('dark');
      applyHostStyleVariables({ '--fg': '#fff', '--skip': undefined });
      assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
      assert.equal($('toast'), toast);
      assert.equal(fmtBytes(500), '500 B');
      assert.equal(fmtBytes(2048), '2 KB');
      assert.equal(fmtBytes(2 * 1024 * 1024), '2.0 MB');
      assert.equal(fmtBytes(2 * 1024 * 1024 * 1024), '2.00 GB');

      const node = /** @type {HTMLButtonElement} */ (
        el('button', { className: 'b', disabled: true, 'data-x': true, onClick: () => {} }, [
          'hi',
          null,
          el('span', {}, ['s']),
        ])
      );
      assert.equal(node.disabled, true);
      setBadge(node, 'OK', 'ok');
      appendKv(node, 'K', 'V');
      clearEl(node);
      assert.equal(node.firstChild, null);
      showToast('saved');
      assert.equal(toast.textContent, 'saved');

      assert.deepEqual(extractStructured({ structuredContent: { a: 1 } }), { a: 1 });
      assert.deepEqual(extractStructured({ content: [{ type: 'text', text: '{"b":2}' }] }), { b: 2 });
      assert.deepEqual(extractStructured({ content: [{ type: 'text', text: 'raw' }] }), { text: 'raw' });
      assert.equal(extractStructured(null), null);
      assert.equal(extractToolError({ structuredContent: { error: 'bad' } }), 'bad');
      assert.equal(extractToolError({ content: [{ type: 'text', text: '{"message":"m"}' }] }), 'm');
      assert.equal(extractToolError({ content: [{ type: 'text', text: 'oops' }] }), 'oops');
      assert.equal(extractToolError(null), 'Tool call failed');

      assert.equal(canMutate(null), false);
      assert.equal(canMutate({ isLocalhost: false }), false);
      assert.equal(canMutate({ isLocalhost: true, readOnlyMode: true }), false);
      assert.equal(canMutate({ isLocalhost: true, toolProfile: 'readonly' }), false);
      assert.equal(canMutate({ isLocalhost: true }), true);
      const notice = makeNode('div');
      renderReadOnlyNotice(notice, { isLocalhost: false });
      renderReadOnlyNotice(notice, { isLocalhost: true, toolProfile: 'readonly' });
      renderReadOnlyNotice(notice, { isLocalhost: true, readOnlyMode: true });
      renderReadOnlyNotice(notice, { isLocalhost: true });

      const tabs = initTabs(['a', 'b'], () => {});
      tabs.selectTab('b');
      assert.equal(panelA.classList.contains('hidden'), true);
      assert.equal(panelB.classList.contains('hidden'), false);
      doc.activeElement = tabA;
      tablist.dispatch('keydown', { key: 'ArrowRight', preventDefault: () => {} });
      tablist.dispatch('keydown', { key: 'Home', preventDefault: () => {} });
      tablist.dispatch('keydown', { key: 'End', preventDefault: () => {} });
      disablePanelActions();
      assert.equal(actionBtn.disabled, true);
      assert.equal(tabA.disabled, false);
      assert.equal(typeof getMcpAppVersion(), 'string');

      const app = new App(
        { name: 'test', version: '1.0' },
        {},
        { autoResize: false, targetWindow: fakeWin, requestTimeoutMs: 500 }
      );
      await app.connect();
      assert.equal(app.getHostVersion()?.name, 'h');
      assert.ok(app.getHostCapabilities());
      assert.ok(app.getHostContext());
      await assert.rejects(() => app.connect(), /already connected/);
      await assert.rejects(() => app.callServerTool(/** @type {any} */ ('str')), /expects/);
      await app.callServerTool({ name: 'ping' });
      await app.openLink({ url: 'https://example.com' });
      await app.sendMessage({ text: 'hi' });
      app.sendLog({ data: 'log' });
      await app.updateModelContext({ a: 1 });
      app.sendSizeChanged({ width: 10, height: 10 });
      const msgFn = winListeners.find((x) => x.ev === 'message')?.fn;
      msgFn?.({ source: fakeWin, data: { jsonrpc: '2.0', id: 99, method: 'ping' } });
      msgFn?.({ source: fakeWin, data: { jsonrpc: '2.0', id: 100, method: 'unknown' } });
      msgFn?.({
        source: fakeWin,
        data: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } },
      });
      msgFn?.({ source: fakeWin, data: { jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: {} } });
      msgFn?.({ source: fakeWin, data: { jsonrpc: '2.0', method: 'ui/notifications/tool-input-partial', params: {} } });
      msgFn?.({ source: fakeWin, data: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {} } });
      msgFn?.({ source: fakeWin, data: { jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: {} } });
      msgFn?.({ source: fakeWin, data: { jsonrpc: '2.0', id: 101, method: 'ui/resource-teardown' } });
      app.close();

      let ticks = 0;
      const loop = startAutoRefresh(async () => {
        ticks += 1;
      }, 5000);
      await loop.trigger();
      assert.equal(ticks, 1);
      doc.hidden = true;
      await loop.trigger();
      assert.equal(ticks, 1);
      loop.stop();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });

  it('covers editor-client lint/guards and dag-client render/update', () => {
    assert.equal(lintYamlText('a: 1\n  b: 2').length, 0);
    assert.equal(lintYamlText('\tbad: 1').length, 1);
    assert.equal(lintYamlText('script: |\n  line1\n\tindented\n\nnext: 1').length, 1);
    assert.equal(lintYamlText('comment: # ok\n  # indented\na: >2\n  hello').length, 0);
    assert.equal(destroyEditor(null), false);
    assert.equal(syncFromTextarea(null), false);
    assert.equal(mountEditor(/** @type {any} */ (null)), null);
    assert.equal(enhanceAll(/** @type {any} */ (null)), 0);

    const { makeNode } = makeDomStub();
    const container = makeNode('div');
    const svg = makeNode('svg');
    const nodeEl = makeNode('g');
    nodeEl.setAttribute('data-step-id', 's1');
    nodeEl.setAttribute('data-tool', 'fs:read');
    const pill = makeNode('text');
    nodeEl.querySelector = (/** @type {string} */ sel) => (sel.includes('pill') ? pill : null);
    container.querySelector = () => svg;
    container.querySelectorAll = () => [nodeEl];

    const prevElement = globalThis.Element;
    /** @type {any} */
    class FakeEl {}
    globalThis.Element = /** @type {any} */ (FakeEl);
    try {
      assert.equal(renderWorkflowDag(/** @type {any} */ (null), {}), null);
      /** @type {string[]} */
      const selected = [];
      const res = renderWorkflowDag(
        container,
        { name: 'wf', steps: [{ id: 's1', tool: 'fs:read' }] },
        { s1: { status: 'idle' } },
        { onSelectStep: (id) => selected.push(id) }
      );
      assert.ok(res?.layout);
      const zoomBtn = Object.assign(new FakeEl(), {
        closest: (/** @type {string} */ sel) => (sel.includes('zoom') ? { getAttribute: () => 'in' } : null),
      });
      container.dispatch('click', { target: zoomBtn });
      const nodeTarget = Object.assign(new FakeEl(), {
        closest: (/** @type {string} */ sel) => (sel.includes('node') ? { getAttribute: () => 's1' } : null),
      });
      container.dispatch('click', { target: nodeTarget });
      container.dispatch('keydown', { key: 'Enter', target: nodeTarget, preventDefault: () => {} });
      assert.deepEqual(selected, ['s1', 's1']);
      updateRunStatuses(/** @type {any} */ (null), {});
      updateRunStatuses(container, { s1: { status: 'succeeded' } });
      assert.equal(pill.textContent, 'succeeded');
      res?.destroy();
    } finally {
      globalThis.Element = prevElement;
    }
  });
});
