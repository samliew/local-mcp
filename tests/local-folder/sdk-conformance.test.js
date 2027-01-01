// @ts-check
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createTempDir, waitFor } from '../helpers/test-utils.js';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LocalFolderService } from '../../src/local-folder/service.js';

/**
 * Starts a LocalFolderService behind a bare HTTP server and connects the official MCP SDK client to it.
 *
 * @param {import('node:test').TestContext} t
 * @returns {Promise<{ client: Client, svc: LocalFolderService, dir: string, mountName: string }>}
 */
export async function connectSdkClient(t) {
  const dir = await createTempDir('lmcp-sdk-');
  await writeFile(path.join(dir, 'a.js'), 'export function hello() {\n  return 1;\n}\n', 'utf8');
  await writeFile(path.join(dir, 'b.md'), '# Title\n\nbody\n', 'utf8');
  const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
  await svc.start();
  const mount = svc.mounts.addMount(dir, { readOnly: false });
  const server = http.createServer((req, res) => {
    void svc.handleMcpRequest(req, res, '/mcp', {
      method: 'token',
      scopes: ['folder:read', 'folder:write'],
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const client = new Client({ name: 'sdk-conformance', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`));
  await client.connect(transport);
  t.after(async () => {
    await client.close().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await svc.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { client, svc, dir, mountName: mount.name };
}

test('official MCP SDK client negotiates protocol, lists tools and calls a tool', async (t) => {
  const { client, mountName } = await connectSdkClient(t);
  assert.equal(client.getServerVersion()?.name, 'Local Folder');
  const { tools } = await client.listTools();
  assert.ok(tools.some((x) => x.name === 'find_files'));
  const res = await client.callTool({ name: 'find_files', arguments: { mount: mountName, pattern: '*.js' } });
  assert.ok(!res.isError);
  assert.ok(Array.isArray(res.content));
  await client.ping();
});

test('tools expose outputSchema and return schema-valid structuredContent (validated by the SDK client)', async (t) => {
  const { client, mountName } = await connectSdkClient(t);
  const { tools } = await client.listTools();
  for (const name of ['read_file', 'find_files', 'search_files', 'file_outline', 'read_symbol', 'edit_file']) {
    assert.ok(tools.find((x) => x.name === name)?.outputSchema, `${name} outputSchema`);
  }
  const rf = await client.callTool({ name: 'read_file', arguments: { mount: mountName, path: 'a.js' } });
  assert.equal(/** @type {any} */ (rf.structuredContent).totalLines, 4);
  const ff = await client.callTool({ name: 'find_files', arguments: { mount: mountName, pattern: '*.md' } });
  assert.deepEqual(/** @type {any} */ (ff.structuredContent).matches, ['b.md']);
  const fo = await client.callTool({ name: 'file_outline', arguments: { mount: mountName, path: 'a.js' } });
  assert.ok(Array.isArray(/** @type {any} */ (fo.structuredContent).symbols));
  const rs = await client.callTool({
    name: 'read_symbol',
    arguments: { mount: mountName, path: 'a.js', symbol: 'hello' },
  });
  assert.ok(/** @type {any} */ (rs.structuredContent).matches.length >= 1);
  const sf = await client.callTool({ name: 'search_files', arguments: { mount: mountName, query: 'hello' } });
  assert.ok(/** @type {any} */ (sf.structuredContent).hits.length >= 1);
  const ef = await client.callTool({
    name: 'edit_file',
    arguments: { mount: mountName, path: 'a.js', old_text: 'return 1', new_text: 'return 2' },
  });
  assert.equal(/** @type {any} */ (ef.structuredContent).ok, true);
});

test('progress notifications stream during find_files and cancellation aborts in-flight calls', async (t) => {
  const { client, svc, dir, mountName } = await connectSdkClient(t);
  await mkdir(path.join(dir, 'many'));
  await Promise.all(
    Array.from({ length: 1200 }, (_, i) => writeFile(path.join(dir, 'many', `f${i}.txt`), 'x', 'utf8'))
  );
  /** @type {number[]} */
  const seen = [];
  const res = await client.callTool(
    { name: 'find_files', arguments: { mount: mountName, pattern: 'zzz-no-match' } },
    undefined,
    { onprogress: (p) => seen.push(p.progress) }
  );
  assert.ok(!res.isError);
  assert.ok(seen.length >= 2, `expected >=2 progress events, got ${seen.length}`);
  assert.deepEqual(seen.slice(0, 2), [500, 1000]);

  // Pre-aborted request yields a cancelled error without leaking in-flight state.
  const ac = new AbortController();
  ac.abort();
  const reply = await svc._dispatchRpc(
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'find_files', arguments: { mount: mountName, pattern: 'f' } },
    },
    { method: 'token', scopes: ['folder:read'] },
    '127.0.0.1',
    'POST',
    '/folder/mcp',
    { sessionKey: 's', signal: ac.signal }
  );
  assert.equal(/** @type {any} */ (reply).result.isError, true);
  assert.match(/** @type {any} */ (reply).result.content[0].text, /cancelled/i);
  assert.equal(svc._inflight.size, 0);

  // notifications/cancelled aborts the matching in-flight controller.
  const controller = new AbortController();
  svc._inflight.set('s:9', controller);
  await svc._dispatchRpc(
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } },
    { method: 'token', scopes: ['folder:read'] },
    '127.0.0.1',
    'POST',
    '/folder/mcp',
    { sessionKey: 's' }
  );
  assert.equal(controller.signal.aborted, true);
});

test('resources: list, templates, read, secret guard, completion and subscriptions', async (t) => {
  const { client, svc, dir, mountName } = await connectSdkClient(t);
  await writeFile(path.join(dir, '.env'), 'SECRET=1', 'utf8');
  const caps = client.getServerCapabilities();
  assert.equal(caps?.resources?.subscribe, true);

  const { resources } = await client.listResources();
  const uris = resources.map((r) => r.uri);
  assert.ok(uris.some((u) => u.endsWith('/a.js')));
  assert.ok(!uris.some((u) => u.endsWith('/.env')), 'secret files are not listed');

  const { resourceTemplates } = await client.listResourceTemplates();
  assert.match(resourceTemplates[0].uriTemplate, /\{mount\}/);

  const aUri = uris.find((u) => u.endsWith('/a.js')) ?? '';
  const read = await client.readResource({ uri: aUri });
  assert.match(String(/** @type {{ text?: string }} */ (read.contents[0]).text), /hello/);
  const dir0 = await client.readResource({ uri: uris[0] });
  assert.match(String(/** @type {{ text?: string }} */ (dir0.contents[0]).text), /a\.js/);

  await assert.rejects(client.readResource({ uri: aUri.replace('a.js', '.env') }), /Secret Guard|secret|blocked/i);
  await assert.rejects(client.readResource({ uri: aUri.replace('a.js', '../../etc/passwd') }));

  const completion = await client.complete({
    ref: { type: 'ref/resource', uri: 'lmcp-folder:///{mount}/{+path}' },
    argument: { name: 'path', value: 'a' },
    context: { arguments: { mount: mountName } },
  });
  assert.deepEqual(completion.completion.values, ['a.js']);
  const mc = await client.complete({
    ref: { type: 'ref/resource', uri: 'lmcp-folder:///{mount}/{+path}' },
    argument: { name: 'mount', value: mountName.slice(0, 4) },
  });
  assert.ok(mc.completion.values.includes(mountName));

  /** @type {string[]} */
  const updated = [];
  /** @type {number} */
  let listChanged = 0;
  const { ResourceUpdatedNotificationSchema, ResourceListChangedNotificationSchema } =
    await import('@modelcontextprotocol/sdk/types.js');
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => {
    updated.push(n.params.uri);
  });
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
    listChanged += 1;
  });
  await client.subscribeResource({ uri: aUri });
  await waitFor(() => svc._sseManager.size > 0, {
    timeoutMs: 3000,
    intervalMs: 15,
    message: 'SSE stream did not attach',
  });
  await writeFile(path.join(dir, 'a.js'), 'export const x = 2;\n', 'utf8');
  await waitFor(() => updated.length > 0, {
    timeoutMs: 4000,
    intervalMs: 25,
    message: 'resources/updated not received',
  });
  assert.ok(updated.includes(aUri), 'resources/updated received');
  await client.unsubscribeResource({ uri: aUri });
  assert.equal(svc._subscriptions.size, 0);

  const extra = await createTempDir('lmcp-extra-');
  t.after(() => rm(extra, { recursive: true, force: true }));
  svc.mounts.addMount(extra, { readOnly: true });
  await waitFor(() => listChanged > 0, {
    timeoutMs: 4000,
    intervalMs: 25,
    message: 'resources/list_changed not received',
  });
  assert.ok(listChanged >= 1, 'resources/list_changed received');
});

test('prompts: list, get with validation, and prompt argument completion', async (t) => {
  const { client, mountName } = await connectSdkClient(t);
  assert.ok(client.getServerCapabilities()?.prompts);
  assert.ok(client.getServerCapabilities()?.completions);
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), ['explain_symbol', 'review_diff', 'summarize_mount']);
  const got = await client.getPrompt({ name: 'summarize_mount', arguments: { mount: mountName } });
  assert.match(/** @type {any} */ (got.messages[0].content).text, new RegExp(mountName));
  await assert.rejects(client.getPrompt({ name: 'explain_symbol', arguments: { mount: mountName } }), /required/i);
  await assert.rejects(client.getPrompt({ name: 'nope' }), /Unknown prompt/);
  const c = await client.complete({
    ref: { type: 'ref/prompt', name: 'explain_symbol' },
    argument: { name: 'path', value: 'b' },
    context: { arguments: { mount: mountName } },
  });
  assert.deepEqual(c.completion.values, ['b.md']);
});

test('logging: setLevel filters notifications/message pushed over the server SSE stream', async (t) => {
  const { client, mountName, svc } = await connectSdkClient(t);
  assert.ok(client.getServerCapabilities()?.logging);
  const { LoggingMessageNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
  /** @type {Array<{ level: string, data: unknown }>} */
  const logs = [];
  client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
    logs.push({ level: n.params.level, data: n.params.data });
  });
  await waitFor(() => svc._sseManager.size > 0, {
    timeoutMs: 3000,
    intervalMs: 15,
    message: 'SSE stream did not attach',
  });
  await client.callTool({ name: 'find_files', arguments: { mount: mountName, pattern: 'a' } });
  assert.equal(logs.length, 0, 'debug logs suppressed at default info level');

  await client.setLoggingLevel('debug');
  await client.callTool({ name: 'find_files', arguments: { mount: mountName, pattern: 'a' } });
  await waitFor(() => logs.length > 0, {
    timeoutMs: 3000,
    intervalMs: 25,
    message: 'debug log notification not received',
  });
  assert.ok(logs.some((l) => l.level === 'debug' && /find_files ok/.test(String(l.data))));

  logs.length = 0;
  await client.callTool({ name: 'read_file', arguments: { mount: mountName, path: 'missing.txt' } });
  await waitFor(() => logs.length > 0, {
    timeoutMs: 3000,
    intervalMs: 25,
    message: 'error log notification not received',
  });
  assert.ok(logs.some((l) => l.level === 'error' && /read_file failed/.test(String(l.data))));
});

test('pagination: tools/list and find_files cursors walk every item exactly once', async (t) => {
  const { client, svc, dir, mountName } = await connectSdkClient(t);
  svc.toolsPageSize = 5;
  const total = svc.listActiveTools(['folder:read', 'folder:write']).length;
  /** @type {string[]} */
  const names = [];
  /** @type {string | undefined} */
  let cursor;
  let pages = 0;
  do {
    const r = await client.listTools(cursor ? { cursor } : undefined);
    names.push(...r.tools.map((x) => x.name));
    cursor = r.nextCursor;
    pages += 1;
  } while (cursor);
  assert.ok(pages > 1);
  assert.equal(names.length, total);
  assert.equal(new Set(names).size, total);
  await assert.rejects(client.listTools({ cursor: 'not-a-cursor!!' }));

  await mkdir(path.join(dir, 'pg'));
  for (let i = 0; i < 7; i++) await writeFile(path.join(dir, 'pg', `p${i}.txt`), 'x', 'utf8');
  /** @type {string[]} */
  const found = [];
  /** @type {string | undefined} */
  let fc;
  do {
    const r = await client.callTool({
      name: 'find_files',
      arguments: { mount: mountName, pattern: 'pg/p', max_results: 3, ...(fc ? { cursor: fc } : {}) },
    });
    const sc = /** @type {{ matches: string[], nextCursor?: string }} */ (r.structuredContent);
    found.push(...sc.matches);
    fc = sc.nextCursor;
  } while (fc);
  assert.equal(found.length, 7);
  assert.equal(new Set(found).size, 7);
});

test('caching, concurrency limit and batch_edit', async (t) => {
  const { client, dir, mountName } = await connectSdkClient(t);
  const { fileIntelCache, Semaphore } = await import('../../src/local-folder/perf.js');
  fileIntelCache.clear();
  await client.callTool({ name: 'file_outline', arguments: { mount: mountName, path: 'a.js' } });
  await client.callTool({ name: 'read_symbol', arguments: { mount: mountName, path: 'a.js', symbol: 'hello' } });
  assert.equal(fileIntelCache.size, 2);
  await writeFile(path.join(dir, 'a.js'), 'export function hello() {\n  return 3;\n}\n// changed\n', 'utf8');
  const again = await client.callTool({
    name: 'read_symbol',
    arguments: { mount: mountName, path: 'a.js', symbol: 'hello' },
  });
  assert.match(JSON.stringify(again.structuredContent), /return 3/, 'cache invalidates on mtime/size change');

  const sem = new Semaphore(2);
  let running = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      sem.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 10));
        running -= 1;
      })
    )
  );
  assert.equal(peak, 2);
  assert.equal(sem.active, 0);

  /** @type {number[]} */
  const progress = [];
  const ok = await client.callTool(
    {
      name: 'batch_edit',
      arguments: {
        files: [
          { mount: mountName, path: 'a.js', old_text: 'return 3', new_text: 'return 4' },
          { mount: mountName, path: 'b.md', old_text: 'body', new_text: 'text' },
        ],
      },
    },
    undefined,
    { onprogress: (p) => progress.push(p.progress) }
  );
  const okSc = /** @type {{ ok: boolean, applied: number }} */ (ok.structuredContent);
  assert.equal(okSc.ok, true);
  assert.equal(okSc.applied, 2);
  assert.deepEqual(progress, [1, 2]);

  const partial = await client.callTool({
    name: 'batch_edit',
    arguments: {
      continue_on_error: true,
      files: [
        { mount: mountName, path: 'b.md', old_text: 'NOT-THERE', new_text: 'x' },
        { mount: mountName, path: 'a.js', old_text: 'return 4', new_text: 'return 5' },
      ],
    },
  });
  const ps = /** @type {{ ok: boolean, applied: number, failed: number }} */ (partial.structuredContent);
  assert.deepEqual([ps.ok, ps.applied, ps.failed], [false, 1, 1]);
});

test('search_files cursor pagination, fetch_url ETag revalidation, and per-session log levels', async (t) => {
  const { client, svc, dir, mountName } = await connectSdkClient(t);

  // 1. search_files cursor pagination walks all hits without duplicates
  await writeFile(path.join(dir, 'hits.txt'), Array.from({ length: 7 }, (_, i) => `needle_${i}`).join('\n'), 'utf8');
  /** @type {Array<{ path: string, line: number, text: string }>} */
  const hits = [];
  /** @type {string | undefined} */
  let sc;
  do {
    const r = await client.callTool({
      name: 'search_files',
      arguments: { mount: mountName, query: 'needle_', max_results: 3, ...(sc ? { cursor: sc } : {}) },
    });
    const out = /** @type {{ hits: Array<{ path: string, line: number, text: string }>, nextCursor?: string }} */ (
      r.structuredContent
    );
    hits.push(...out.hits);
    sc = out.nextCursor;
  } while (sc);
  assert.equal(hits.length, 7);
  assert.equal(new Set(hits.map((h) => `${h.path}:${h.line}`)).size, 7);

  // 2. fetch_url ETag caching and 304 revalidation
  const { createWebTools } = await import('../../src/local-folder/tools/web-tools.js');
  let fetchCalls = 0;
  let sawIfNoneMatch = '';
  const [fetchTool] = createWebTools({
    ttlMs: 25,
    fetchFn: async (_url, opts) => {
      fetchCalls += 1;
      sawIfNoneMatch = opts?.headers?.['if-none-match'] ?? '';
      if (fetchCalls === 1) {
        return {
          finalUrl: 'https://example.test/doc',
          status: 200,
          contentType: 'text/plain',
          etag: '"v1"',
          body: Buffer.from('hello world', 'utf8'),
        };
      }
      return {
        finalUrl: 'https://example.test/doc',
        status: 304,
        contentType: 'text/plain',
        etag: '"v1"',
        body: Buffer.alloc(0),
      };
    },
  });
  const ctx = {
    mounts: svc.mounts,
    snapshots: svc.snapshots,
    getSecurity: () => ({ readOnly: false, shellEnabled: false, secretGuardEnabled: true }),
    sessionNonce: '0011223344556677',
  };
  const r1 = /** @type {any} */ (await fetchTool.handler({ url: 'https://example.test/doc' }, ctx));
  assert.equal(
    r1.text,
    '<untrusted-page-content id="0011223344556677" origin="https://example.test" source="fetch_url">\nhello world\n</untrusted-page-content>'
  );
  const r2 = /** @type {any} */ (await fetchTool.handler({ url: 'https://example.test/doc' }, ctx));
  assert.equal(r2.cached, true);
  assert.equal(fetchCalls, 1);
  await new Promise((r) => setTimeout(r, 40));
  const r3 = /** @type {any} */ (await fetchTool.handler({ url: 'https://example.test/doc' }, ctx));
  assert.equal(fetchCalls, 2);
  assert.equal(sawIfNoneMatch, '"v1"');
  assert.equal(r3.cached, true);
  assert.equal(r3.revalidated, true);
  assert.equal(
    r3.text,
    '<untrusted-page-content id="0011223344556677" origin="https://example.test" source="fetch_url">\nhello world\n</untrusted-page-content>'
  );

  // 3. Per-session log levels isolate session A from session B
  await svc._dispatchRpc(
    { jsonrpc: '2.0', id: 10, method: 'logging/setLevel', params: { level: 'debug' } },
    { method: 'token', scopes: ['folder:read'] },
    '127.0.0.1',
    'POST',
    '/folder/mcp',
    { sessionKey: 'sess-a' }
  );
  assert.equal(svc._sessionLogLevels.get('sess-a'), 'debug');
  assert.equal(svc._sessionLogLevels.get('sess-b'), undefined);
});
