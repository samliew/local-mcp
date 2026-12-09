// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-sdk-'));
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
    arguments: { mount: mountName, path: 'a.js', oldText: 'return 1', newText: 'return 2' },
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
