// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { getSharedOutputSchema, SERVICE_OUTPUT_SCHEMAS } from '../../src/shared/output-schemas.js';
import { ResourceOffloadStore } from '../../src/shared/resource-offload.js';

class TestContractService extends McpServiceBase {
  /** @param {{ toolsetProfile?: 'full' | 'compact' }} [options] */
  constructor(options = {}) {
    super({
      id: 'local-test',
      name: 'Test Service',
      description: 'Test Service',
      routePrefix: '/test',
      scopes: ['test:read'],
      readOnly: false,
      toolsetProfile: options.toolsetProfile,
    });
    this.registerTool({
      name: 'ssh_exec',
      description: 'Execute remote command',
      category: 'read',
      requiredScope: 'test:read',
      compactIncluded: true,
      inputSchema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
      zodSchema: z.object({ host: z.string().min(1) }),
      handler: async (args) => ({ host: String(args.host), stdout: 'ok', stderr: '' }),
    });
    this.registerTool({
      name: 'alpha_tool',
      description: 'Alphabetically first tool',
      category: 'read',
      requiredScope: 'test:read',
      compactIncluded: true,
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ ok: true }),
    });
    this.registerTool({
      name: 'test_open_panel',
      description: 'Open panel UI',
      category: 'read',
      requiredScope: 'test:read',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ opened: true }),
    });
  }
}

describe('Phase 2: MCP 2-aligned contracts, toolsetProfile, outputSchema, and resource offload', () => {
  it('returns deterministically sorted tools and injects shared outputSchema', () => {
    const svc = new TestContractService({ toolsetProfile: 'full' });
    const tools = svc.listActiveTools(['test:read']);
    assert.deepEqual(
      tools.map((t) => t.name),
      ['alpha_tool', 'ssh_exec', 'test_open_panel']
    );
    const sshExec = tools.find((t) => t.name === 'ssh_exec');
    assert.ok(sshExec?.outputSchema);
    assert.equal(sshExec.outputSchema.type, 'object');
  });

  it('hides panel/non-compact tools in compact profile and switches dynamically', () => {
    const svc = new TestContractService({ toolsetProfile: 'compact' });
    const compactNames = svc.listActiveTools(['test:read']).map((t) => t.name);
    assert.deepEqual(compactNames, ['alpha_tool', 'ssh_exec']);
    svc.setToolsetProfile('full');
    assert.equal(svc.listActiveTools(['test:read']).length, 3);
    assert.throws(() => svc.setToolsetProfile(/** @type {any} */ ('bogus')), /Invalid toolsetProfile/);
  });

  it('returns SEP-1303 isError: true on Zod argument validation failure', async () => {
    const svc = new TestContractService();
    const res = await svc._dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ssh_exec', arguments: { host: '' } } },
      { method: 'token', scopes: ['test:read'] },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const result = /** @type {{ isError?: boolean, content?: Array<{ text?: string }> } | undefined} */ (res?.result);
    assert.equal(result?.isError, true);
    assert.match(String(result?.content?.[0]?.text || ''), /Invalid arguments/);
  });

  it('covers all 5 previously uncovered services in SERVICE_OUTPUT_SCHEMAS', () => {
    for (const toolName of [
      'ssh_list_hosts',
      'db_query',
      'connection_call_api',
      'automation_workflow_run',
      'browser_inspect_page',
    ]) {
      const schema = getSharedOutputSchema(toolName);
      assert.ok(schema, `Missing outputSchema for ${toolName}`);
      assert.equal(schema.type, 'object');
      assert.equal(JSON.stringify(schema).includes('$ref'), false);
    }
    assert.ok(Object.keys(SERVICE_OUTPUT_SCHEMAS).length >= 25);
  });

  it('offloads oversized outputs into resource_link blocks and enforces ownership + TTL', () => {
    const store = new ResourceOffloadStore({ thresholdBytes: 1024, ttlMs: 5000, maxEntries: 4 });
    const small = store.maybeOffload({ name: 'small.txt', text: 'hello' });
    assert.equal(small.offloaded, false);

    const bigText = 'A'.repeat(2048);
    const big = store.maybeOffload({
      name: 'snapshot.txt',
      text: bigText,
      mimeType: 'text/plain',
      ownerKey: 'key_1',
      now: 1000,
    });
    assert.equal(big.offloaded, true);
    assert.equal(big.resourceLink.type, 'resource_link');
    assert.equal(big.resourceLink.size, 2048);

    // Wrong owner cannot read
    assert.equal(store.read(big.resourceLink.uri, { ownerKey: 'key_2', now: 2000 }), null);
    // Correct owner can read
    const slice = store.read(big.resourceLink.uri, { ownerKey: 'key_1', offset: 0, maxChars: 512, now: 2000 });
    assert.ok(slice);
    assert.equal(slice.content.length, 512);
    assert.equal(slice.hasMore, true);
    // Expired after TTL
    assert.equal(store.read(big.resourceLink.uri, { ownerKey: 'key_1', now: 7000 }), null);
    store.close();
    assert.equal(store.size, 0);
  });
});
