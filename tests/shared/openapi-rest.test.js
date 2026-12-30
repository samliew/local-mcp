// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import test, { describe, it } from 'node:test';
import { z } from 'zod';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { GatewayServer } from '../../src/shared/gateway-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { renderApiDocsView } from '../../src/shared/dashboard-api-docs.js';
import { generateOpenApiSpec, sanitizeOperationId } from '../../src/shared/openapi-generator.js';
import { createTempDir } from '../helpers/test-utils.js';

class MockOpenApiService extends McpServiceBase {
  /**
   * @param {{ approvalQueue?: ApprovalQueue | null, auditLog?: AuditLog | null }} [opts]
   */
  constructor(opts = {}) {
    super({
      id: 'folder',
      name: 'Mock Folder',
      description: 'Mock folder service for OpenAPI/REST tests',
      routePrefix: '/folder',
      dashboardPath: '/folder',
      scopes: ['folder:read', 'folder:write'],
      approvalQueue: opts.approvalQueue ?? null,
      auditLog: opts.auditLog ?? null,
    });
    this.readOnly = false;
    this.disabledTools = new Set();

    this.registerTool({
      name: 'read_note',
      description: 'Read a note',
      category: 'read',
      requiredScope: 'folder:read',
      zodSchema: z.object({ name: z.string() }),
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
      handler: async (args) => `note:${args.name}`,
    });

    this.registerTool({
      name: 'write_note',
      description: 'Write a note',
      category: 'write',
      requiredScope: 'folder:write',
      zodSchema: z.object({ name: z.string(), body: z.string() }),
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, body: { type: 'string' } },
        required: ['name', 'body'],
      },
      handler: async (args) => `wrote:${args.name}`,
    });

    this.registerTool({
      name: 'risky_delete',
      description: 'Delete a note (requires approval)',
      category: 'write',
      requiredScope: 'folder:write',
      zodSchema: z.object({ name: z.string() }),
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
      handler: async (args) => {
        if (this._approvalQueue) {
          const decision = await this._approvalQueue.requestApproval({
            toolName: 'risky_delete',
            argsSummary: JSON.stringify(args),
            clientIp: '127.0.0.1',
            timeoutMs: 120,
          });
          if (!decision.approved) {
            throw new Error(decision.reason || 'Approval denied by operator.');
          }
        }
        return `deleted:${args.name}`;
      },
    });
  }

  /** @override */
  async _beforeListTools() {
    // No-op.
  }

  /**
   * @override
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string }} authContext
   * @param {{ signal?: AbortSignal, progress?: (value: number, total?: number, message?: string) => void }} [ctx]
   */
  async callTool(name, args, authContext, ctx) {
    if (this.disabledTools.has(name)) {
      throw new Error(`Tool "${name}" is disabled by operator.`);
    }
    const tool = this._tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }
    if (this.readOnly && tool.category !== 'read') {
      throw new Error(`Tool "${name}" blocked in Read-Only Mode.`);
    }
    return super.callTool(name, args, authContext, ctx);
  }
}

/**
 * @param {{ approvalTimeoutMs?: number, openApiEnabled?: boolean, publicBaseUrl?: string | null }} [opts]
 */
async function setupHarness(opts = {}) {
  const tmpDir = await createTempDir('lmcp-openapi-');
  const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
  await keyring.ensure();
  const oauth = new OAuthServer({
    oauthFile: path.join(tmpDir, 'oauth.json'),
    keyring,
    getAvailableScopes: () => ['folder:read', 'folder:write', 'browser:read'],
  });
  await oauth.load();
  const auditLog = new AuditLog({ maxEntries: 100 });
  const timeoutMs = opts.approvalTimeoutMs ?? 150;
  const approvalQueue = new ApprovalQueue(() => timeoutMs);
  const registry = new ServiceRegistry();
  const folderSvc = new MockOpenApiService({ approvalQueue, auditLog });
  await folderSvc.start();
  registry.register(folderSvc);

  let paused = false;
  let openApiEnabled = opts.openApiEnabled ?? true;
  /** @type {string | null} */
  let publicBaseUrl = opts.publicBaseUrl ?? null;

  const gateway = new GatewayServer({
    port: 0,
    registry,
    keyring,
    oauth,
    rateLimiter: new RateLimiter({ maxFailures: 20, windowMs: 60_000, lockoutMs: 60_000 }),
    auditLog,
    isPaused: () => paused,
    getPublicBaseUrl: () => publicBaseUrl,
    isOpenApiEnabled: (svcId) => (svcId === 'folder' ? openApiEnabled : false),
  });
  await gateway.start();
  const baseUrl = `http://127.0.0.1:${gateway.port}`;

  return {
    tmpDir,
    keyring,
    auditLog,
    approvalQueue,
    folderSvc,
    gateway,
    baseUrl,
    /** @param {boolean} v */
    setPaused: (v) => {
      paused = v;
    },
    /** @param {boolean} v */
    setOpenApiEnabled: (v) => {
      openApiEnabled = v;
    },
    /** @param {string | null} v */
    setPublicBaseUrl: (v) => {
      publicBaseUrl = v;
    },
    cleanup: async () => {
      await gateway.stop();
      await folderSvc.stop();
      await oauth.flush();
      await keyring.flush();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('OpenAPI / REST: disabled by default returns 404; enabled serves valid OpenAPI 3.1 schema', async () => {
  const h = await setupHarness({ openApiEnabled: false });
  try {
    const token = h.keyring.getActiveSecret();
    const res404 = await fetch(`${h.baseUrl}/folder/openapi.json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res404.status, 404);

    h.setOpenApiEnabled(true);
    const res200 = await fetch(`${h.baseUrl}/folder/openapi.json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res200.status, 200);
    const spec = /** @type {any} */ (await res200.json());
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.info?.title);
    assert.equal(spec.servers?.[0]?.url, h.baseUrl);
    assert.ok(spec.components?.securitySchemes?.bearerAuth);
    assert.ok(spec.paths['/folder/call/read_note']?.post?.operationId);
    assert.ok(spec.paths['/folder/call/write_note']?.post?.operationId);

    h.setPublicBaseUrl('https://tunnel.example.com');
    const resTunnel = await fetch(`${h.baseUrl}/folder/openapi.json/${token}`);
    assert.equal(resTunnel.status, 200);
    const specTunnel = /** @type {any} */ (await resTunnel.json());
    assert.equal(specTunnel.servers?.[0]?.url, 'https://tunnel.example.com');
  } finally {
    await h.cleanup();
  }
});

test('OpenAPI / REST: enforces 401 unauthenticated and 403 wrong-scope', async () => {
  const h = await setupHarness({ openApiEnabled: true });
  try {
    const resSpec401 = await fetch(`${h.baseUrl}/folder/openapi.json`);
    assert.equal(resSpec401.status, 401);

    const resCall401 = await fetch(`${h.baseUrl}/folder/call/read_note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a' }),
    });
    assert.equal(resCall401.status, 401);

    const wrongScopeKey = await h.keyring.createKey({
      name: 'browser-only',
      allowedServices: ['browser'],
      allowedScopes: ['browser:read'],
    });
    const resSpec403 = await fetch(`${h.baseUrl}/folder/openapi.json`, {
      headers: { Authorization: `Bearer ${wrongScopeKey.secret}` },
    });
    assert.equal(resSpec403.status, 403);

    const resCall403 = await fetch(`${h.baseUrl}/folder/call`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wrongScopeKey.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ tool: 'read_note', arguments: { name: 'a' } }),
    });
    assert.equal(resCall403.status, 403);
  } finally {
    await h.cleanup();
  }
});

test('OpenAPI / REST: omits disabled and Read-Only tools from spec and rejects /call with 403', async () => {
  const h = await setupHarness({ openApiEnabled: true });
  try {
    const token = h.keyring.getActiveSecret();
    h.folderSvc.readOnly = true;
    h.folderSvc.disabledTools.add('read_note');

    const resSpec = await fetch(`${h.baseUrl}/folder/openapi.json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(resSpec.status, 200);
    const spec = /** @type {any} */ (await resSpec.json());
    assert.equal(spec.paths['/folder/call/write_note'], undefined);
    assert.equal(spec.paths['/folder/call/read_note'], undefined);

    const resWrite = await fetch(`${h.baseUrl}/folder/call/write_note`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', body: 'y' }),
    });
    assert.equal(resWrite.status, 403);

    const resDisabled = await fetch(`${h.baseUrl}/folder/call/read_note`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    assert.equal(resDisabled.status, 403);
  } finally {
    await h.cleanup();
  }
});

test('OpenAPI / REST: Kill Switch 503, ApprovalQueue 403/200/504, and audit transport="rest"', async () => {
  const h = await setupHarness({ openApiEnabled: true, approvalTimeoutMs: 120 });
  try {
    const token = h.keyring.getActiveSecret();

    // Direct call via /call/<toolName> and generic /call
    const resOk1 = await fetch(`${h.baseUrl}/folder/call/read_note`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'hello' }),
    });
    assert.equal(resOk1.status, 200);
    const j1 = /** @type {any} */ (await resOk1.json());
    assert.equal(j1.ok, true);
    assert.equal(j1.result?.content?.[0]?.text, JSON.stringify('note:hello'));

    const resOk2 = await fetch(`${h.baseUrl}/folder/call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'write_note', arguments: { name: 'doc', body: '123' } }),
    });
    assert.equal(resOk2.status, 200);

    // Kill Switch
    h.setPaused(true);
    const res503 = await fetch(`${h.baseUrl}/folder/call/read_note`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'hello' }),
    });
    assert.equal(res503.status, 503);
    h.setPaused(false);

    // ApprovalQueue: approve
    const approvePromise = fetch(`${h.baseUrl}/folder/call/risky_delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'tmp' }),
    });
    await new Promise((r) => setTimeout(r, 25));
    const pending1 = h.approvalQueue.getPending();
    assert.equal(pending1.length, 1);
    h.approvalQueue.decide(pending1[0].id, true);
    const resApproved = await approvePromise;
    assert.equal(resApproved.status, 200);

    // ApprovalQueue: deny -> 403
    const denyPromise = fetch(`${h.baseUrl}/folder/call/risky_delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'tmp' }),
    });
    await new Promise((r) => setTimeout(r, 25));
    const pending2 = h.approvalQueue.getPending();
    assert.equal(pending2.length, 1);
    h.approvalQueue.decide(pending2[0].id, false);
    const resDenied = await denyPromise;
    assert.equal(resDenied.status, 403);

    // ApprovalQueue: timeout -> 504
    const resTimeout = await fetch(`${h.baseUrl}/folder/call/risky_delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'tmp' }),
    });
    assert.equal(resTimeout.status, 504);

    // Audit log tagged with transport: 'rest'
    const restEntries = h.auditLog.getRecent(50).filter((e) => e.transport === 'rest');
    assert.ok(restEntries.length >= 4, 'Expected REST audit entries');
  } finally {
    await h.cleanup();
  }
});

// Merged from tests/shared/openapi-generator-branches.test.js
{
  describe('OpenAPI generator branch coverage', () => {
    it('sanitizes operation IDs with special characters', () => {
      assert.equal(sanitizeOperationId('local-folder', 'fs.read/file'), 'local_folder_fs_read_file');
    });

    it('handles schema normalization, readOnly filtering, disabledTools, and isToolAllowed', () => {
      const longDesc = 'First line ' + 'x'.repeat(150) + '\nSecond line details';
      const spec = /** @type {any} */ (
        generateOpenApiSpec({
          serviceId: 'demo',
          serviceName: 'Demo Service',
          serverUrl: 'https://example.ts.net///',
          disabledTools: ['disabled_tool'],
          readOnly: true,
          isToolAllowed: (tool) => tool.name !== 'policy_blocked',
          tools: [
            // Missing name -> skipped
            /** @type {any} */ ({ name: '' }),
            // Disabled -> skipped
            { name: 'disabled_tool', description: 'Skipped' },
            // Blocked by readOnly via readOnlyHint: false
            { name: 'write_hint_false', annotations: { readOnlyHint: false } },
            // Blocked by readOnly via category !== 'read' && !== 'web'
            { name: 'write_category', category: 'write' },
            // Blocked by isToolAllowed callback
            { name: 'policy_blocked', category: 'read' },
            // Allowed via readOnlyAllowed: true despite write category + non-object/array inputSchema
            {
              name: 'explicit_allowed',
              category: 'write',
              readOnlyAllowed: true,
              inputSchema: /** @type {any} */ (['not-an-object']),
            },
            // Allowed via category: 'web' + schema without type or properties + $schema
            {
              name: 'web_tool',
              category: 'web',
              description: longDesc,
              inputSchema: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                required: ['url'],
              },
            },
            // Allowed with non-object schema type (e.g. string) and no description
            {
              name: 'string_schema_tool',
              category: 'read',
              inputSchema: {
                type: 'string',
              },
            },
          ],
        })
      );

      assert.equal(spec.openapi, '3.1.0');
      assert.equal(spec.info.version, '1.0.0');
      assert.equal(spec.servers[0].url, 'https://example.ts.net');

      const pathKeys = Object.keys(spec.paths);
      assert.deepEqual(pathKeys, [
        '/demo/call/explicit_allowed',
        '/demo/call/web_tool',
        '/demo/call/string_schema_tool',
      ]);

      const explicitOp = spec.paths['/demo/call/explicit_allowed'].post;
      assert.equal(explicitOp.summary, 'explicit_allowed');
      assert.equal(explicitOp.description, '');
      assert.equal(explicitOp.requestBody.required, false);
      assert.deepEqual(explicitOp.requestBody.content['application/json'].schema, {
        type: 'object',
        properties: {},
        additionalProperties: true,
      });

      const webOp = spec.paths['/demo/call/web_tool'].post;
      assert.equal(webOp.summary.length, 120);
      assert.equal(webOp.requestBody.required, true);
      const webSchema = webOp.requestBody.content['application/json'].schema;
      assert.equal(webSchema.$schema, undefined);
      assert.equal(webSchema.type, 'object');
      assert.deepEqual(webSchema.properties, {});

      const strOp = spec.paths['/demo/call/string_schema_tool'].post;
      assert.equal(strOp.requestBody.content['application/json'].schema.type, 'string');
      assert.equal(strOp.requestBody.content['application/json'].schema.properties, undefined);
    });
  });

  describe('Dashboard API Docs standalone view', () => {
    it('renders standalone API docs page with dashboard shell', () => {
      const html = renderApiDocsView({ services: [], proxy: { paused: true } });
      assert.ok(html.includes('Dashboard API'));
      assert.ok(html.includes('apidocs-search'));
    });
  });
}
