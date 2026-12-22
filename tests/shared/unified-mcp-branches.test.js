// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';

/**
 * Helper to invoke `_handleToolCall` or `tools/call` directly on a `UnifiedMcpGateway`.
 *
 * @param {UnifiedMcpGateway} gw
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {Partial<import('../../src/shared/unified-mcp.js').UnifiedAuthContext>} [authOverrides]
 */
async function callOperatorTool(gw, name, args = {}, authOverrides = {}) {
  const auth = /** @type {import('../../src/shared/unified-mcp.js').UnifiedAuthContext} */ ({
    method: 'token',
    scopes: ['operator:read', 'operator:write', '*'],
    isLocalhost: true,
    ...authOverrides,
  });
  return /** @type {any} */ (gw)._executeOperatorTool(name, args, auth);
}

describe('UnifiedMcpGateway operator & branch coverage', () => {
  it('covers operator tool validation, grants, revocation, settings patch, and error capture', async () => {
    /** @type {boolean} */
    let shouldThrow = false;
    /** @type {boolean} */
    let includeRevoke = true;
    /** @type {Array<Record<string, unknown>>} */
    const receivedPatches = [];

    const registry = new ServiceRegistry();
    const makeController = () => ({
      getOperatorStatus: async () => {
        if (shouldThrow) throw new Error('status boom');
        return { ok: true, services: [] };
      },
      decideApproval: async (
        /** @type {string} */ id,
        /** @type {boolean} */ approved,
        /** @type {string | undefined} */ _reason,
        /** @type {Record<string, unknown> | undefined} */ grantOptions
      ) => ({
        found: id !== 'missing',
        approved,
        grantOptions,
      }),
      ...(includeRevoke
        ? {
            revokeAllApprovalGrants: async () => ({ revoked: 2 }),
            revokeApprovalGrant: async (/** @type {string} */ id) => ({ found: id !== 'missing' }),
          }
        : {}),
      updateSettings: async (/** @type {Record<string, unknown>} */ patch) => {
        receivedPatches.push(patch);
        return patch;
      },
      setServiceEnabled: async (/** @type {string} */ service, /** @type {boolean} */ enabled) => ({
        service,
        enabled,
      }),
    });

    const gw = new UnifiedMcpGateway({
      registry,
      operatorController: /** @type {any} */ (makeController()),
    });

    // Readonly profile blocks mutating operator tools
    const roDenied = await callOperatorTool(
      gw,
      'lmcp_set_service_enabled',
      { service: 'folder', enabled: true },
      { toolProfile: 'readonly' }
    );
    assert.equal(roDenied.isError, true);

    // Operator status OK + error catch
    const statusOk = await callOperatorTool(gw, 'lmcp_operator_status', {}, { toolProfile: 'readonly' });
    assert.equal(statusOk.isError, false);
    shouldThrow = true;
    const statusErr = await callOperatorTool(gw, 'lmcp_operator_status', {});
    assert.equal(statusErr.isError, true);
    assert.match(statusErr.content[0].text, /status boom/);
    shouldThrow = false;

    // lmcp_decide_approval branches
    assert.equal((await callOperatorTool(gw, 'lmcp_decide_approval', {})).isError, true);
    assert.equal(
      (await callOperatorTool(gw, 'lmcp_decide_approval', { id: 'a1', approved: true, grantDurationMs: 1000 })).isError,
      true
    );
    assert.equal(
      (
        await callOperatorTool(gw, 'lmcp_decide_approval', {
          id: 'a1',
          approved: true,
          grantDurationMs: 60_000,
          grantMaxUses: 0,
        })
      ).isError,
      true
    );
    assert.equal(
      (await callOperatorTool(gw, 'lmcp_decide_approval', { id: 'missing', approved: false })).isError,
      true
    );
    const decideOk = await callOperatorTool(gw, 'lmcp_decide_approval', {
      id: 'a1',
      approved: true,
      reason: 'looks good',
      grantDurationMs: 120_000,
      grantMaxUses: 5,
    });
    assert.equal(decideOk.isError, false);
    assert.equal(decideOk.structuredContent.approved, true);

    // lmcp_revoke_approval_grant branches (enabled)
    assert.equal((await callOperatorTool(gw, 'lmcp_revoke_approval_grant', {})).isError, true);
    assert.equal((await callOperatorTool(gw, 'lmcp_revoke_approval_grant', { id: 'missing' })).isError, true);
    assert.equal((await callOperatorTool(gw, 'lmcp_revoke_approval_grant', { id: 'g1' })).isError, false);
    const revAll = await callOperatorTool(gw, 'lmcp_revoke_approval_grant', { all: true, reason: 'cleanup' });
    assert.equal(revAll.isError, false);
    assert.equal(revAll.structuredContent.revoked, 2);

    // lmcp_revoke_approval_grant branches (disabled)
    includeRevoke = false;
    const gwNoRev = new UnifiedMcpGateway({
      registry,
      operatorController: /** @type {any} */ (makeController()),
    });
    assert.equal((await callOperatorTool(gwNoRev, 'lmcp_revoke_approval_grant', { all: true })).isError, true);
    assert.equal((await callOperatorTool(gwNoRev, 'lmcp_revoke_approval_grant', { id: 'g1' })).isError, true);

    // lmcp_update_settings branches (empty + nested services + top-level service)
    assert.equal((await callOperatorTool(gw, 'lmcp_update_settings', {})).isError, true);
    const updOk = await callOperatorTool(gw, 'lmcp_update_settings', {
      services: {
        folder: { readOnly: true, disabledTools: ['write_file'], ignoredKey: 123 },
      },
      service: 'download',
      serviceReadOnly: true,
      disabledTools: ['download_add'],
      enableOpenApi: false,
    });
    assert.equal(updOk.isError, false);
    assert.equal(receivedPatches.length, 1);

    // lmcp_set_service_enabled branches
    assert.equal(
      (await callOperatorTool(gw, 'lmcp_set_service_enabled', { service: 'unknown', enabled: true })).isError,
      true
    );
    const svcOk = await callOperatorTool(gw, 'lmcp_set_service_enabled', { service: 'folder', enabled: false });
    assert.equal(svcOk.isError, false);

    // Unknown operator tool
    assert.equal((await callOperatorTool(gw, 'lmcp_nonexistent', {})).isError, true);

    gw.clearBridgeSessions();
  });
});
