// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { SettingsPatchSchema, validateWithZod } from '../../src/shared/schemas.js';

describe('Wave 1: Zod Schemas & Tool Validation', () => {
  it('validates partial Settings patches and preserves unknown fields', () => {
    const ok = validateWithZod(SettingsPatchSchema, {
      readOnlyMode: true,
      tunnelProvider: 'tailscale',
      customExtra: 123,
    });
    assert.equal(ok.ok, true);

    const bad = validateWithZod(SettingsPatchSchema, {
      approvalTimeoutMs: 50, // below min 1000
    });
    assert.equal(bad.ok, false);
  });

  it('auto-generates inputSchema from zodSchema and rejects invalid args with -32602', async () => {
    const svc = new McpServiceBase({
      id: 'test',
      name: 'Test Service',
      description: 'Test',
      routePrefix: '/test',
      scopes: ['test:read'],
    });
    svc.registerTool({
      name: 'test_echo',
      category: 'read',
      requiredScope: 'test:read',
      description: 'Echoes text',
      inputSchema: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (undefined)),
      zodSchema: z.object({
        count: z.number().int().min(1).max(10),
        text: z.string().min(1),
      }),
      handler: async (args) => ({ echoed: `${args.text}:${args.count}` }),
    });

    const listRes = await svc._dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { method: 'token', scopes: ['test:read'] },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const tools = /** @type {{ result: { tools: Array<{ name: string, inputSchema: Record<string, unknown> }> } }} */ (
      listRes
    ).result.tools;
    assert.equal(tools[0].inputSchema.type, 'object');

    const badCall = await svc._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'test_echo', arguments: { count: 99, text: '' } },
      },
      { method: 'token', scopes: ['test:read'] },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const badResult = /** @type {{ result: { isError: boolean, content: Array<{ text: string }> } }} */ (badCall)
      .result;
    assert.equal(badResult.isError, true);
    assert.ok(badResult.content[0].text.includes('Invalid arguments'));
  });

  it('auto-derives runtime zodSchema from inputSchema when zodSchema is omitted', async () => {
    const svc = new McpServiceBase({
      id: 'test2',
      name: 'Test Service 2',
      description: 'Test',
      routePrefix: '/test2',
      scopes: ['test:read'],
    });
    svc.registerTool({
      name: 'test_json_schema',
      category: 'read',
      requiredScope: 'test:read',
      description: 'Validates via inputSchema',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['fast', 'full'] },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        required: ['mode'],
      },
      handler: async (args) => ({ ok: true, mode: args.mode }),
    });

    const badCall = await svc._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'test_json_schema', arguments: { mode: 'invalid', limit: 999 } },
      },
      { method: 'token', scopes: ['test:read'] },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const badResult = /** @type {{ result: { isError: boolean, content: Array<{ text: string }> } }} */ (badCall)
      .result;
    assert.equal(badResult.isError, true);
    assert.ok(badResult.content[0].text.includes('Invalid arguments'));

    const okCall = await svc._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'test_json_schema', arguments: { mode: 'fast', limit: 10 } },
      },
      { method: 'token', scopes: ['test:read'] },
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const okResult = /** @type {{ result: { isError?: boolean, structuredContent?: { ok: boolean } } }} */ (okCall)
      .result;
    assert.ok(!okResult.isError);
    assert.equal(okResult.structuredContent?.ok, true);
  });
});
