// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { WorkflowRunner } from '../../src/local-automation/workflow-runner.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { computeFrameHash, initFrameHasher } from '../../src/local-desktop/capture-helpers.js';
import { ManagedSshClient } from '../../src/local-ssh/ssh-client.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { compressPayload, sendJson } from '../../src/shared/http-utils.js';
import { ChunkedRingBuffer } from '../../src/shared/ndjson-ipc.js';
import { clearDnsCache, evictDnsCache, validateOutboundUrl } from '../../src/shared/ssrf-guard.js';
import { getVersionedAssetUrl } from '../../src/shared/static-assets.js';

describe('Phase 2 (P1) performance optimisations', () => {
  it('supports Zstd/Brotli/Gzip compression and auto-compresses large sendJson payloads', async () => {
    const bigPayload = {
      items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'hello-world-payload-'.repeat(4) })),
    };
    const rawBuf = Buffer.from(JSON.stringify(bigPayload), 'utf8');
    assert.ok(rawBuf.length >= 1024);

    if (typeof zlib.zstdCompress === 'function') {
      const zstdOut = await compressPayload(rawBuf, 'zstd');
      assert.equal(zstdOut.encoding, 'zstd');
      assert.ok(zstdOut.body.length < rawBuf.length);
      assert.equal(zlib.zstdDecompressSync(zstdOut.body).toString('utf8'), rawBuf.toString('utf8'));
    }

    const server = http.createServer((_req, res) => {
      sendJson(res, 200, bigPayload);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    try {
      const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
      const resp = await new Promise((resolve, reject) => {
        const req = http.get(
          { host: '127.0.0.1', port: addr.port, path: '/', headers: { 'accept-encoding': 'gzip' } },
          (res) => {
            /** @type {Buffer[]} */
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
          }
        );
        req.on('error', reject);
      });
      const r = /** @type {{ headers: http.IncomingHttpHeaders, body: Buffer }} */ (resp);
      assert.equal(r.headers['content-encoding'], 'gzip');
      assert.ok(r.body.length < rawBuf.length);
      assert.deepEqual(JSON.parse(zlib.gunzipSync(r.body).toString('utf8')), bigPayload);
    } finally {
      server.close();
    }
  });

  it('serves immutable Cache-Control on versioned ?v= assets, enforces CSRF on find-my-way routes, and skips idle SSE broadcasts', async () => {
    const versioned = getVersionedAssetUrl('/assets/common.css');
    assert.match(versioned, /^\/assets\/common\.css\?v=[0-9a-f]{8}$/);

    const auditLog = new AuditLog();
    const dashboard = new DashboardServer({
      listenPort: 0,
      auditLog,
      controller: /** @type {any} */ ({
        getStatusSnapshot: () => ({
          services: [],
          entries: [{ id: '1', toolName: 'test', argsSummary: 'ok', argsPayload: { secret: 'big' } }],
          audit: [{ id: '2', toolName: 'test', argsSummary: 'ok', argsPayload: { secret: 'big2' } }],
        }),
        getSettings: () => ({}),
        listMcpTools: () => [],
      }),
    });

    // Idle SSE broadcast skip: _sseClients is empty
    assert.equal(dashboard.hasSseClients(), false);
    dashboard.broadcastState({ entries: [{ argsPayload: { x: 1 }, argsSummary: 's' }] });

    // Strip argsPayload when broadcasting to an active SSE client
    /** @type {string[]} */
    const sseWrites = [];
    dashboard._sseClients.add(/** @type {any} */ ({ write: (/** @type {string} */ s) => sseWrites.push(s) }));
    assert.equal(dashboard.hasSseClients(), true);
    dashboard.broadcastState({
      entries: [{ id: 'e1', argsSummary: 'kept', argsPayload: { dropped: true } }],
      audit: [{ id: 'a1', argsSummary: 'kept2', argsPayload: { dropped: true } }],
    });
    assert.equal(sseWrites.length, 1);
    assert.ok(sseWrites[0].includes('kept'));
    assert.ok(!sseWrites[0].includes('dropped'));
    dashboard._sseClients.clear();

    await dashboard.start();
    const port = dashboard.getPort();
    try {
      // Versioned static asset gets immutable Cache-Control
      const assetRes = await fetch(`http://127.0.0.1:${port}${versioned}`);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers.get('cache-control') || '', /immutable/);

      // Unversioned static asset retains no-cache
      const unversionedRes = await fetch(`http://127.0.0.1:${port}/assets/common.css`);
      assert.equal(unversionedRes.status, 200);
      assert.equal(unversionedRes.headers.get('cache-control'), 'no-cache');

      // CSRF guard still blocks cross-site Origin on find-my-way POST route
      const csrfRes = await fetch(`http://127.0.0.1:${port}/api/security/read-only`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ readOnly: true }),
      });
      assert.equal(csrfRes.status, 403);
    } finally {
      await dashboard.stop();
    }
  });

  it('computes deterministic 64-bit frame hashes via xxhash-wasm', async () => {
    await initFrameHasher();
    const bufA = Buffer.from('frame-pixel-data-aaaa-1234567890');
    const bufB = Buffer.from('frame-pixel-data-aaaa-1234567890');
    const bufC = Buffer.from('frame-pixel-data-bbbb-1234567890');
    const hA = computeFrameHash(bufA);
    const hB = computeFrameHash(bufB);
    const hC = computeFrameHash(bufC);
    assert.equal(hA, hB);
    assert.notEqual(hA, hC);
    assert.equal(hA.length, 16);
  });

  it('pools SSH connections and SFTP channels per host and evicts on credential change or closeAll', async () => {
    let connectCount = 0;
    let endCount = 0;
    let sftpCount = 0;

    const host = /** @type {any} */ ({
      id: 'h1',
      name: 'test-host',
      hostname: '10.0.0.1',
      port: 22,
      username: 'alice',
      authType: 'password',
      password: 'pw1',
      hostKeyFingerprint: 'SHA256:abc',
      trustedHostKeys: ['SHA256:abc'],
    });

    const hostStore = /** @type {any} */ ({
      getHost: (/** @type {string} */ id) => (id === 'h1' ? host : null),
      getHostSecrets: () => ({ password: host.password }),
      getKnownHostKey: () => ({ fingerprint: host.hostKeyFingerprint }),
    });

    const client = new ManagedSshClient({
      hostStore,
      poolIdleMs: 60_000,
      clientFactory: () => {
        /** @type {Map<string, Array<(...args: any[]) => void>>} */
        const listeners = new Map();
        const emit = (/** @type {string} */ ev, /** @type {any[]} */ ...args) => {
          for (const fn of listeners.get(ev) ?? []) fn(...args);
        };
        return {
          on(/** @type {string} */ ev, /** @type {(...args: any[]) => void} */ fn) {
            const arr = listeners.get(ev) ?? [];
            arr.push(fn);
            listeners.set(ev, arr);
          },
          once(/** @type {string} */ ev, /** @type {(...args: any[]) => void} */ fn) {
            const wrapper = (/** @type {any[]} */ ...args) => {
              const arr = listeners.get(ev) ?? [];
              const idx = arr.indexOf(wrapper);
              if (idx !== -1) arr.splice(idx, 1);
              fn(...args);
            };
            this.on(ev, wrapper);
          },
          connect() {
            connectCount += 1;
            queueMicrotask(() => emit('ready'));
          },
          end() {
            endCount += 1;
            emit('close');
          },
          sftp(/** @type {(err: null, s: object) => void} */ cb) {
            sftpCount += 1;
            cb(null, { id: sftpCount });
          },
        };
      },
    });

    /** @type {any} */
    let c1;
    /** @type {any} */
    let c2;
    await client.withConnection(host, async (conn) => {
      c1 = conn;
      const s1 = await client.getSftp(conn);
      const s2 = await client.getSftp(conn);
      assert.equal(s1, s2, 'getSftp should reuse cached SFTP subsystem channel');
    });
    await client.withConnection(host, async (conn) => {
      c2 = conn;
    });

    assert.equal(c1, c2, 'second call with same credentials should reuse pooled connection');
    assert.equal(connectCount, 1);
    assert.equal(sftpCount, 1);

    // Credential change forces eviction and reconnect
    host.password = 'pw2';
    /** @type {any} */
    let c3;
    await client.withConnection(host, async (conn) => {
      c3 = conn;
    });
    assert.notEqual(c3, c1);
    assert.equal(connectCount, 2);
    assert.equal(endCount, 1);

    client.closeAll();
    assert.equal(endCount, 2);
  });

  it('bounds and slices UTF-8 data accurately in ChunkedRingBuffer', () => {
    const ring = new ChunkedRingBuffer(16);
    assert.deepEqual(ring.append('hello '), { bufferBytes: 6, droppedChars: 0 });
    assert.deepEqual(ring.append('world!'), { bufferBytes: 12, droppedChars: 0 });
    assert.equal(ring.sliceFrom(6), 'world!');
    assert.equal(ring.toString(), 'hello world!');

    // Overflow trims oldest data cleanly
    const overflow = ring.append('1234567890');
    assert.ok(overflow.droppedChars > 0);
    assert.ok(overflow.bufferBytes <= 16);
    assert.ok(ring.toString().endsWith('1234567890'));
  });

  it('caches DNS lookups in validateOutboundUrl and supports explicit eviction', async () => {
    clearDnsCache();
    let lookupCalls = 0;
    const mockLookup = /** @type {any} */ (
      async () => {
        lookupCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      }
    );

    const r1 = await validateOutboundUrl('https://cached-host.example/a', { lookupFn: mockLookup, useDnsCache: true });
    const r2 = await validateOutboundUrl('https://cached-host.example/b', { lookupFn: mockLookup, useDnsCache: true });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(lookupCalls, 1, 'second lookup should hit 20s DNS cache');

    evictDnsCache('cached-host.example');
    const r3 = await validateOutboundUrl('https://cached-host.example/c', { lookupFn: mockLookup, useDnsCache: true });
    assert.equal(r3.ok, true);
    assert.equal(lookupCalls, 2, 'lookup after evictDnsCache should re-resolve');
    clearDnsCache();
  });

  it('runs ready DAG dependents immediately without waiting for slow sibling steps', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lmcp-p1-wf-'));
    try {
      /** @type {string[]} */
      const timeline = [];
      const store = new WorkflowStore({ dataDir: tmpDir });
      const runner = new WorkflowRunner({
        workflowStore: store,
        maxParallelBranches: 4,
        dispatchTool: async (_svc, tool) => {
          timeline.push(`start:${tool}`);
          if (tool === 'slow_branch') {
            await new Promise((r) => setTimeout(r, 80));
          } else {
            await new Promise((r) => setTimeout(r, 10));
          }
          timeline.push(`end:${tool}`);
          return { ok: true };
        },
      });

      const workflow = /** @type {any} */ ({
        id: 'wf-ready-queue',
        name: 'Ready Queue Test',
        enabled: true,
        inputs: {},
        steps: [
          { id: 'fast', service: 'local-folder', tool: 'fast_branch', args: {}, dependsOn: [], readOnlyHint: true },
          { id: 'slow', service: 'local-folder', tool: 'slow_branch', args: {}, dependsOn: [], readOnlyHint: true },
          {
            id: 'fast_child',
            service: 'local-folder',
            tool: 'fast_child_tool',
            args: {},
            dependsOn: ['fast'],
            readOnlyHint: true,
          },
        ],
      });

      const run = await runner.run(workflow, { trigger: 'manual', callerScopes: ['local-folder:read'] });
      assert.equal(run.status, 'completed');
      const childStartIdx = timeline.indexOf('start:fast_child_tool');
      const slowEndIdx = timeline.indexOf('end:slow_branch');
      assert.ok(childStartIdx !== -1 && slowEndIdx !== -1);
      assert.ok(
        childStartIdx < slowEndIdx,
        `fast_child should start before slow_branch finishes (timeline: ${timeline.join(', ')})`
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
