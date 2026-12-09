// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
