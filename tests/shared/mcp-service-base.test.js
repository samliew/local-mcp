// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  clampInt,
  createPanelHtmlLoader,
  isUnsafeObjectKey,
  McpServiceBase,
  runWithConcurrency,
  sleepAbortable,
} from '../../src/shared/mcp-service-base.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('mcp-service-base shared helpers', () => {
  it('isUnsafeObjectKey detects prototype-pollution keys and ignores safe keys', () => {
    assert.equal(isUnsafeObjectKey('__proto__'), true);
    assert.equal(isUnsafeObjectKey('constructor'), true);
    assert.equal(isUnsafeObjectKey('prototype'), true);
    assert.equal(isUnsafeObjectKey('toString'), false);
    assert.equal(isUnsafeObjectKey('name'), false);
    assert.equal(isUnsafeObjectKey(''), false);
    assert.equal(isUnsafeObjectKey(null), false);
    assert.equal(isUnsafeObjectKey(123), false);
  });

  it('clampInt parses, falls back safely, and clamps to [min, max]', () => {
    assert.equal(clampInt(42, 1, 100, 10), 42);
    assert.equal(clampInt(' 25 ', 1, 100, 10), 25);
    assert.equal(clampInt('19.9', 1, 100, 10), 19);
    assert.equal(clampInt(-5, 1, 100, 10), 1);
    assert.equal(clampInt(999, 1, 100, 10), 100);
    assert.equal(clampInt(Number.NaN, 1, 100, 10), 10);
    assert.equal(clampInt(Number.POSITIVE_INFINITY, 1, 100, 10), 10);
    assert.equal(clampInt('', 1, 100, 10), 10);
    assert.equal(clampInt('   ', 1, 100, 10), 10);
    assert.equal(clampInt('12px', 1, 100, 10), 10);
    assert.equal(clampInt(null, 1, 100, 10), 10);
    assert.equal(clampInt(undefined, 1, 100, 10), 10);
    assert.equal(clampInt(true, 1, 100, 10), 10);
    assert.equal(clampInt(Symbol('x'), 1, 100, 10), 10);
    assert.equal(clampInt({}, 1, 100, 10), 10);
    assert.equal(clampInt('bad', 5, 10, 99), 10);
  });

  it('createPanelHtmlLoader caches HTML relative to import.meta.url and returns null for missing files', async (t) => {
    const dir = await createTempDir('lmcp-panel-loader-', t);
    const fakeModuleUrl = pathToFileURL(path.join(dir, 'service.js')).href;
    const panelPath = path.join(dir, 'mcp-app', 'panel.html');
    await fs.mkdir(path.dirname(panelPath), { recursive: true });
    await fs.writeFile(panelPath, '<div>hello</div>', 'utf8');

    const loadExisting = createPanelHtmlLoader(fakeModuleUrl, 'mcp-app/panel.html');
    assert.equal(loadExisting(), '<div>hello</div>');
    // Cached result survives subsequent mutation/deletion.
    await fs.rm(panelPath);
    assert.equal(loadExisting(), '<div>hello</div>');

    const loadMissing = createPanelHtmlLoader(fakeModuleUrl, 'mcp-app/missing.html');
    assert.equal(loadMissing(), null);
    // Writing later still yields cached null (matches existing service.js contract).
    await fs.writeFile(path.join(dir, 'mcp-app', 'missing.html'), '<div>later</div>', 'utf8');
    assert.equal(loadMissing(), null);
  });

  it('sleepAbortable resolves normally and rejects cleanly on abort', async () => {
    await sleepAbortable(0);
    await sleepAbortable(Number.NaN);
    await sleepAbortable(20);

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(() => sleepAbortable(500, preAborted.signal), /aborted by caller/);

    const customAc = new AbortController();
    const sleepPromise = sleepAbortable(5000, customAc.signal);
    setTimeout(() => customAc.abort(new Error('custom cancel')), 15);
    await assert.rejects(() => sleepPromise, /custom cancel/);

    const midAc = new AbortController();
    const midPromise = sleepAbortable(5000, midAc.signal);
    setTimeout(() => midAc.abort(), 15);
    await assert.rejects(() => midPromise, /aborted by caller/);
  });

  it('runWithConcurrency preserves order, enforces bounds, and handles stopOnError and abort', async () => {
    assert.deepEqual(await runWithConcurrency([], 3, async (x) => x), []);

    let active = 0;
    let peak = 0;
    const delays = [40, 10, 30, 5, 20];
    const results = await runWithConcurrency(delays, 2, async (delay, idx) => {
      active += 1;
      peak = Math.max(peak, active);
      await sleepAbortable(delay);
      active -= 1;
      return `${idx}:${delay}`;
    });
    assert.ok(peak <= 2, `expected peak concurrency <= 2, got ${peak}`);
    assert.deepEqual(results, ['0:40', '1:10', '2:30', '3:5', '4:20']);

    // stopOnError: true stops scheduling subsequent items.
    /** @type {number[]} */
    const startedStop = [];
    await assert.rejects(
      () =>
        runWithConcurrency(
          [0, 1, 2, 3, 4],
          1,
          async (n) => {
            startedStop.push(n);
            if (n === 1) throw new Error('boom-stop');
            return n;
          },
          { stopOnError: true }
        ),
      /boom-stop/
    );
    assert.deepEqual(startedStop, [0, 1]);

    // stopOnError: false runs remaining items and then rejects with first error.
    /** @type {number[]} */
    const startedAll = [];
    await assert.rejects(
      () =>
        runWithConcurrency(
          [0, 1, 2],
          1,
          async (n) => {
            startedAll.push(n);
            if (n === 1) throw new Error('boom-continue');
            return n;
          },
          { stopOnError: false }
        ),
      /boom-continue/
    );
    assert.deepEqual(startedAll, [0, 1, 2]);

    // Pre-aborted signal rejects before starting any worker.
    const preAc = new AbortController();
    preAc.abort(new Error('already-aborted'));
    let called = false;
    await assert.rejects(
      () =>
        runWithConcurrency(
          [1, 2],
          2,
          async (n) => {
            called = true;
            return n;
          },
          { signal: preAc.signal }
        ),
      /already-aborted/
    );
    assert.equal(called, false);

    // Mid-run abort stops scheduling further items.
    const midAc = new AbortController();
    /** @type {number[]} */
    const startedMid = [];
    await assert.rejects(
      () =>
        runWithConcurrency(
          [0, 1, 2],
          1,
          async (n) => {
            startedMid.push(n);
            if (n === 0) midAc.abort(new Error('mid-abort'));
            return n;
          },
          { signal: midAc.signal }
        ),
      /mid-abort/
    );
    assert.deepEqual(startedMid, [0]);
  });

  it('McpServiceBase._createApprovalRequester fails closed and propagates clientIp, signal, and grant options', async () => {
    const noQueueSvc = new McpServiceBase({
      id: 'test',
      name: 'Test Service',
      description: 'Test',
      routePrefix: '/test',
      scopes: ['test:read'],
    });
    const noQueueReq = noQueueSvc._createApprovalRequester({ clientIp: '10.0.0.5' });
    const denied = await noQueueReq('danger', 'summary');
    assert.equal(denied.approved, false);
    assert.match(denied.reason, /unavailable/i);

    /** @type {Record<string, unknown>[]} */
    const calls = [];
    const mockQueue = /** @type {any} */ ({
      requestApproval: async (/** @type {Record<string, unknown>} */ req) => {
        calls.push(req);
        return { approved: true, reason: 'ok', grantId: 'g1' };
      },
    });
    const svc = new McpServiceBase({
      id: 'test',
      name: 'Test Service',
      description: 'Test',
      routePrefix: '/test',
      scopes: ['test:read'],
      approvalQueue: mockQueue,
    });
    const ac = new AbortController();
    const reqWithIp = svc._createApprovalRequester(
      { clientIp: '192.168.1.42', signal: ac.signal },
      { timeoutMs: 12_345, grantable: true, maxGrantTtlMs: 60_000, scopeKey: 'default:scope' }
    );
    const res1 = await reqWithIp('tool_a', 'do A', { scopeKey: 'override:scope' });
    assert.equal(res1.approved, true);
    assert.equal(calls[0].clientIp, '192.168.1.42');
    assert.equal(calls[0].signal, ac.signal);
    assert.equal(calls[0].timeoutMs, 12_345);
    assert.equal(calls[0].grantable, true);
    assert.equal(calls[0].maxGrantTtlMs, 60_000);
    assert.equal(calls[0].scopeKey, 'override:scope');

    // Missing/blank clientIp defaults to '127.0.0.1' (never 'local').
    const reqDefaultIp = svc._createApprovalRequester({ clientIp: '   ' });
    await reqDefaultIp('tool_b', null, { grantable: false });
    assert.equal(calls[1].clientIp, '127.0.0.1');
    assert.equal(calls[1].argsSummary, null);
    assert.equal(calls[1].grantable, false);
    assert.equal(calls[1].timeoutMs, 60_000);

    // _dispatchRpc propagates clientIp into callTool runtime.
    /** @type {string | undefined} */
    let seenClientIp;
    const baseBuild = svc._buildToolContext.bind(svc);
    svc._buildToolContext = (runtime) => {
      seenClientIp = runtime.clientIp;
      return baseBuild(runtime);
    };
    svc.registerTool({
      name: 'echo_ip',
      category: 'read',
      requiredScope: 'test:read',
      description: 'Test tool verifying clientIp propagation.',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ ok: true }),
    });
    const rpcReply = await svc._dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo_ip', arguments: {} } },
      { method: 'token', scopes: ['test:read'] },
      '203.0.113.7',
      'POST',
      '/test/mcp'
    );
    assert.equal(seenClientIp, '203.0.113.7');
    assert.equal(/** @type {any} */ (rpcReply?.result)?.isError, false);
  });
});
