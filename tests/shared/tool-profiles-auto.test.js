// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Minimal in-process McpServiceBase test plugin.
 */
class MockPlugin extends McpServiceBase {
  /**
   * @param {string} id
   * @param {Array<{ name: string, category?: 'read' | 'write' }>} tools
   */
  constructor(id, tools) {
    super({
      id,
      name: `Mock ${id}`,
      description: `Mock service ${id}`,
      routePrefix: `/${id}`,
      dashboardPath: `/${id}`,
      scopes: [`${id}:read`, `${id}:write`],
    });
    for (const t of tools) {
      this.registerTool({
        name: t.name,
        description: `${id} ${t.name}`,
        category: t.category ?? 'read',
        requiredScope: `${id}:${t.category ?? 'read'}`,
        inputSchema: { type: 'object', properties: {} },
        handler: async () => ({ content: [{ type: 'text', text: `called:${t.name}` }] }),
      });
    }
  }
}

describe('Phase 3.1 toolProfile, session-aware auto, dynamicTools, and updateKey', () => {
  it('enforces curated minimal_coding and codex_compat subsets and fixes fetch_url / list_directory', () => {
    const gw = new UnifiedMcpGateway({ registry: new ServiceRegistry() });
    const allAuth = /** @type {any} */ ({ method: 'token', scopes: [], toolProfile: 'minimal_coding' });
    assert.equal(gw._isToolAllowedByProfile('apply_patch', 'apply_patch', 'folder', allAuth), true);
    assert.equal(gw._isToolAllowedByProfile('list_directory', 'list_directory', 'folder', allAuth), true);
    assert.equal(gw._isToolAllowedByProfile('delete_file', 'delete_file', 'folder', allAuth), false);

    const codexAuth = /** @type {any} */ ({ method: 'token', scopes: [], toolProfile: 'codex_compat' });
    assert.equal(gw._isToolAllowedByProfile('apply_patch', 'apply_patch', 'folder', codexAuth), true);
    assert.equal(gw._isToolAllowedByProfile('read_file', 'read_file', 'folder', codexAuth), true);
    assert.equal(gw._isToolAllowedByProfile('write_file', 'write_file', 'folder', codexAuth), false);

    const webAuth = /** @type {any} */ ({ method: 'token', scopes: [], toolProfile: 'web' });
    assert.equal(gw._isToolAllowedByProfile('fetch_url', 'fetch_url', 'folder', webAuth), true);
    assert.equal(gw._isToolAllowedByProfile('fetch_web_page', 'fetch_web_page', 'folder', webAuth), false);

    const minAuth = /** @type {any} */ ({ method: 'token', scopes: [], toolProfile: 'minimal' });
    assert.equal(gw._isToolAllowedByProfile('list_directory', 'list_directory', 'folder', minAuth), true);
    assert.equal(gw._isToolAllowedByProfile('list_dir', 'list_dir', 'folder', minAuth), false);

    const brRo = /** @type {any} */ ({ method: 'token', scopes: [], toolProfile: 'browser-readonly' });
    assert.equal(
      gw._isToolAllowedByProfile('browser_snapshot', 'browser_snapshot', 'browser', brRo, {
        annotations: { readOnlyHint: true },
      }),
      true
    );
    assert.equal(
      gw._isToolAllowedByProfile('browser_click', 'browser_click', 'browser', brRo, {
        annotations: { readOnlyHint: false },
      }),
      false
    );
    const autoAuth = /** @type {any} */ ({ method: 'token', scopes: [], toolProfile: 'automation' });
    assert.equal(
      gw._isToolAllowedByProfile('automation_workflow_list', 'automation_workflow_list', 'automation', autoAuth),
      true
    );
    assert.equal(gw._isToolAllowedByProfile('read_file', 'read_file', 'folder', autoAuth), false);
  });

  it('isolates session-aware auto profiles across concurrent sessions sharing a key', async () => {
    const registry = new ServiceRegistry();
    const svc = new MockPlugin('folder', [
      { name: 'read_file', category: 'read' },
      { name: 'apply_patch', category: 'write' },
      { name: 'delete_file', category: 'write' },
    ]);
    await svc.start();
    registry.register(svc);
    const gw = new UnifiedMcpGateway({ registry });
    const auth = /** @type {any} */ ({
      method: 'token',
      keyId: 'k1',
      scopes: ['folder:read', 'folder:write'],
      toolProfile: 'auto',
      isLocalhost: true,
    });

    await gw._dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-cli' } } },
      auth,
      '127.0.0.1',
      'POST',
      '/mcp',
      { sessionKey: 'sess-codex' }
    );
    await gw._dispatchRpc(
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: { clientInfo: { name: 'generic-host' } } },
      auth,
      '127.0.0.1',
      'POST',
      '/mcp',
      { sessionKey: 'sess-generic' }
    );

    const codexList = /** @type {any} */ (
      await gw._dispatchRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, auth, '127.0.0.1', 'POST', '/mcp', {
        sessionKey: 'sess-codex',
      })
    );
    const genericList = /** @type {any} */ (
      await gw._dispatchRpc({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, auth, '127.0.0.1', 'POST', '/mcp', {
        sessionKey: 'sess-generic',
      })
    );

    assert.deepEqual(codexList.result.tools.map((/** @type {any} */ t) => t.name).sort(), ['apply_patch', 'read_file']);
    assert.deepEqual(genericList.result.tools.map((/** @type {any} */ t) => t.name).sort(), [
      'apply_patch',
      'delete_file',
      'read_file',
    ]);
    await svc.stop();
  });

  it('enforces _sessionEnabledTools on dynamicTools tools/call with TOOL_NOT_ENABLED and statusCode 403', async () => {
    /** @type {Array<Record<string, unknown>>} */
    const audits = [];
    const registry = new ServiceRegistry();
    const svc = new MockPlugin('folder', [
      { name: 'read_file', category: 'read' },
      { name: 'delete_file', category: 'write' },
    ]);
    await svc.start();
    registry.register(svc);
    const gw = new UnifiedMcpGateway({
      registry,
      auditLog: /** @type {any} */ ({ record: (/** @type {Record<string, unknown>} */ e) => audits.push(e) }),
    });
    const auth = /** @type {any} */ ({
      method: 'token',
      keyId: 'k-dyn',
      scopes: ['folder:read', 'folder:write'],
      toolProfile: 'all',
      dynamicTools: true,
      isLocalhost: true,
    });

    const denied = /** @type {any} */ (
      await gw._dispatchRpc(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_file', arguments: {} } },
        auth,
        '127.0.0.1',
        'POST',
        '/mcp',
        { sessionKey: 'sess-dyn' }
      )
    );
    assert.equal(denied.result.isError, true);
    assert.equal(denied.result.structuredContent.code, 'TOOL_NOT_ENABLED');
    assert.ok(denied.result.structuredContent.remediation_hint);
    assert.equal(audits.at(-1)?.statusCode, 403);

    await gw._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'tools_enable', arguments: { tools: ['delete_file'] } },
      },
      auth,
      '127.0.0.1',
      'POST',
      '/mcp',
      { sessionKey: 'sess-dyn' }
    );

    const allowed = /** @type {any} */ (
      await gw._dispatchRpc(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'delete_file', arguments: {} } },
        auth,
        '127.0.0.1',
        'POST',
        '/mcp',
        { sessionKey: 'sess-dyn' }
      )
    );
    assert.match(allowed.result.content[0].text, /called:delete_file/);
    await svc.stop();
  });

  it('keyringStore.updateKey persists toolProfile and policy updates without rotating secret', async (t) => {
    const dir = await createTempDir('keyring-upd-', t);
    const store = new KeyringStore(path.join(dir, 'keys.json'));
    await store.ensure();
    const created = await store.createKey({ name: 'Agent Key', toolProfile: 'all' });
    const origSecret = created.secret;

    const updated = await store.updateKey(created.id, {
      name: 'Codex Key',
      toolProfile: 'codex_compat',
      dynamicTools: true,
      rateLimitPerMin: 30,
    });
    assert.ok(updated);
    assert.equal(updated.name, 'Codex Key');
    assert.equal(updated.toolProfile, 'codex_compat');
    assert.equal(updated.dynamicTools, true);
    assert.equal(updated.rateLimitPerMin, 30);

    const missing = await store.updateKey('does-not-exist', { toolProfile: 'readonly' });
    assert.equal(missing, null);

    const reloaded = new KeyringStore(path.join(dir, 'keys.json'));
    await reloaded.ensure();
    const entry = reloaded.keys.find((k) => k.id === created.id);
    assert.ok(entry);
    assert.equal(entry.secret, origSecret);
    assert.equal(entry.toolProfile, 'codex_compat');
  });
});
