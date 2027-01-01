// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { AuthProxyServer } from '../../src/local-browser/browser-proxy.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { isSameMachineRequest, RateLimiter } from '../../src/shared/rate-limiter.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';

describe('isSameMachineRequest', () => {
  it('allows direct loopback requests on 127.0.0.1, ::1, and localhost', () => {
    assert.equal(
      isSameMachineRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:8932' } }),
      true
    );
    assert.equal(isSameMachineRequest({ socket: { remoteAddress: '::1' }, headers: { host: 'localhost:8932' } }), true);
    assert.equal(
      isSameMachineRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { host: '[::1]:8932' } }),
      true
    );
  });

  it('rejects remote peers, tunnel forwarding headers, and non-loopback Host headers', () => {
    assert.equal(
      isSameMachineRequest({ socket: { remoteAddress: '192.168.1.50' }, headers: { host: '127.0.0.1:8932' } }),
      false
    );
    assert.equal(
      isSameMachineRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8932', 'x-forwarded-for': '203.0.113.9' },
      }),
      false
    );
    assert.equal(
      isSameMachineRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8932', 'cf-connecting-ip': '203.0.113.9' },
      }),
      false
    );
    assert.equal(
      isSameMachineRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8932', 'tailscale-user-login': 'alice@example.com' },
      }),
      false
    );
    assert.equal(
      isSameMachineRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'mybox.ts.net' },
      }),
      false
    );
  });
});

describe('UnifiedMcpGateway localhost operator tools', () => {
  it('exposes and executes operator tools only for same-machine localhost callers', async () => {
    const registry = new ServiceRegistry();
    const approvalQueue = new ApprovalQueue();
    /** @type {Record<string, unknown>} */
    let lastSettingsPatch = {};
    /** @type {Array<{ serviceId: string, enabled: boolean }>} */
    const serviceToggles = [];

    const gateway = new UnifiedMcpGateway({
      registry,
      operatorController: {
        getOperatorStatus: async () => ({
          readOnlyMode: false,
          services: [{ id: 'browser', enabled: true, state: 'running' }],
          pendingApprovals: approvalQueue.getPending(),
          approvalGrants: approvalQueue.listGrants(),
        }),
        decideApproval: async (id, approved, reason, grantOptions) => ({
          found: approvalQueue.decide(id, approved, reason, grantOptions),
        }),
        revokeApprovalGrant: async (grantId) => ({
          found: approvalQueue.revokeGrant(grantId),
        }),
        revokeAllApprovalGrants: async (reason) => ({
          revoked: approvalQueue.revokeAllGrants(reason),
        }),
        updateSettings: async (patch) => {
          lastSettingsPatch = patch;
          return { readOnlyMode: Boolean(patch.readOnlyMode) };
        },
        setServiceEnabled: async (serviceId, enabled) => {
          serviceToggles.push({ serviceId, enabled });
          return { id: serviceId, enabled };
        },
      },
    });

    const remoteAuth = { method: /** @type {const} */ ('token'), scopes: ['browser:write'], isLocalhost: false };
    const localAuth = { method: /** @type {const} */ ('token'), scopes: ['browser:write'], isLocalhost: true };
    const localReadonlyAuth = {
      method: /** @type {const} */ ('token'),
      scopes: ['browser:read'],
      toolProfile: 'readonly',
      isLocalhost: true,
    };

    const remoteList = await gateway._dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      remoteAuth,
      '203.0.113.5',
      'POST',
      '/mcp'
    );
    const remoteResult = /** @type {{ tools?: Array<{ name: string }> } | undefined} */ (remoteList?.result);
    const remoteNames = (remoteResult?.tools ?? []).map((t) => t.name);
    assert.equal(remoteNames.includes('lmcp_operator_status'), false);
    assert.equal(remoteNames.includes('lmcp_update_settings'), false);

    const remoteCall = await gateway._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'lmcp_update_settings', arguments: { read_only_mode: true } },
      },
      remoteAuth,
      '203.0.113.5',
      'POST',
      '/mcp'
    );
    assert.equal(/** @type {{ isError?: boolean } | undefined} */ (remoteCall?.result)?.isError, true);

    const localList = await gateway._dispatchRpc(
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      localAuth,
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    const localResult = /** @type {{ tools?: Array<{ name: string }> } | undefined} */ (localList?.result);
    const localNames = (localResult?.tools ?? []).map((t) => t.name);
    assert.ok(localNames.includes('lmcp_operator_status'));
    assert.ok(localNames.includes('lmcp_decide_approval'));
    assert.ok(localNames.includes('lmcp_revoke_approval_grant'));
    assert.ok(localNames.includes('lmcp_update_settings'));
    assert.ok(localNames.includes('lmcp_set_service_enabled'));

    const roDeny = await gateway._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'lmcp_update_settings', arguments: { read_only_mode: true } },
      },
      localReadonlyAuth,
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.equal(/** @type {{ isError?: boolean } | undefined} */ (roDeny?.result)?.isError, true);

    const pendingPromise = approvalQueue.requestApproval({
      toolName: 'terminal_exec',
      argsSummary: 'echo hi',
      clientIp: '127.0.0.1',
      timeoutMs: 5000,
    });
    const pendingId = approvalQueue.getPending()[0].id;
    const decideRes = await gateway._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'lmcp_decide_approval',
          arguments: { id: pendingId, approved: true, grant_duration_ms: 900_000, grant_max_uses: 3 },
        },
      },
      localAuth,
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.equal(/** @type {{ isError?: boolean } | undefined} */ (decideRes?.result)?.isError, false);
    const settled = await pendingPromise;
    assert.equal(settled.approved, true);
    assert.ok(settled.grantId);
    assert.equal(approvalQueue.listGrants().length, 1);

    // Revoking single grant via localhost operator tool succeeds; remote caller is blocked
    const remoteRevoke = await gateway._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 51,
        method: 'tools/call',
        params: { name: 'lmcp_revoke_approval_grant', arguments: { all: true } },
      },
      remoteAuth,
      '203.0.113.5',
      'POST',
      '/mcp'
    );
    assert.equal(/** @type {{ isError?: boolean } | undefined} */ (remoteRevoke?.result)?.isError, true);

    const localRevoke = await gateway._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 52,
        method: 'tools/call',
        params: { name: 'lmcp_revoke_approval_grant', arguments: { id: settled.grantId } },
      },
      localAuth,
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.equal(/** @type {{ isError?: boolean } | undefined} */ (localRevoke?.result)?.isError, false);
    assert.equal(approvalQueue.listGrants().length, 0);

    await gateway._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'lmcp_update_settings',
          arguments: {
            read_only_mode: true,
            service: 'terminal',
            service_read_only: true,
            settings_patch: {
              approvalEnabled: false,
              allowRemoteCdp: true,
              tunnelSecrets: { cloudflareToken: 'secret' },
              services: { folder: { secretGuardEnabled: false } },
            },
          },
        },
      },
      localAuth,
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.deepEqual(lastSettingsPatch, { readOnlyMode: true, services: { terminal: { readOnly: true } } });

    await gateway._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'lmcp_set_service_enabled', arguments: { service: 'desktop', enabled: false } },
      },
      localAuth,
      '127.0.0.1',
      'POST',
      '/mcp'
    );
    assert.deepEqual(serviceToggles, [{ serviceId: 'desktop', enabled: false }]);
  });
});

describe('AuthProxyServer localhost app controls', () => {
  it('gates browser_app_decide_approval and browser_app_set_read_only to localhost', async () => {
    const approvalQueue = new ApprovalQueue();
    let browserReadOnly = false;
    const proxy = new AuthProxyServer({
      listenPort: 0,
      upstreamPort: 1,
      getActiveToken: () => 'test-token',
      rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog({ logDir: '' }),
      approvalQueue,
      isGlobalReadOnly: () => false,
      onDecideApproval: async (id, approved, reason) => approvalQueue.decide(id, approved, reason),
      onSetReadOnly: async (readOnly) => {
        browserReadOnly = readOnly;
        return { readOnlyMode: browserReadOnly, globalReadOnly: false };
      },
    });

    await proxy.start();
    try {
      /** @param {Record<string, unknown>} rpc @param {string} localhostHdr @param {boolean} [includeSecret=true] */
      const callProxy = (rpc, localhostHdr, includeSecret = true) =>
        new Promise((resolve, reject) => {
          const body = JSON.stringify(rpc);
          /** @type {Record<string, string | number>} */
          const headers = {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'x-lmcp-localhost': localhostHdr,
          };
          if (includeSecret) {
            headers['x-lmcp-internal-secret'] = proxy.getInternalHeaderSecret();
          }
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: proxy.getPort(),
              path: '/mcp/test-token',
              method: 'POST',
              headers,
            },
            (res) => {
              const chunks = /** @type {Buffer[]} */ ([]);
              res.on('data', (c) => chunks.push(c));
              res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
            }
          );
          req.on('error', reject);
          req.end(body);
        });

      const remoteState = /** @type {any} */ (
        await callProxy(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_app_get_state', arguments: {} } },
          '0'
        )
      );
      assert.equal(remoteState.result.structuredContent.isLocalhost, false);

      // Without the internal shared secret, spoofed x-lmcp-localhost='0' is ignored (falls back to socket loopback)
      const spoofedState = /** @type {any} */ (
        await callProxy(
          { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'browser_app_get_state', arguments: {} } },
          '0',
          false
        )
      );
      assert.equal(spoofedState.result.structuredContent.isLocalhost, true);

      const remoteToggle = /** @type {any} */ (
        await callProxy(
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'browser_app_set_read_only', arguments: { readOnly: true } },
          },
          '0'
        )
      );
      assert.equal(remoteToggle.result.isError, true);
      assert.equal(browserReadOnly, false);

      const localToggle = /** @type {any} */ (
        await callProxy(
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'browser_app_set_read_only', arguments: { readOnly: true } },
          },
          '1'
        )
      );
      assert.equal(localToggle.result.isError, true);
      assert.equal(browserReadOnly, false);

      const pending = approvalQueue.requestApproval({
        toolName: 'browser_click',
        argsSummary: 'button',
        clientIp: '127.0.0.1',
        timeoutMs: 5000,
      });
      const id = approvalQueue.getPending()[0].id;
      const localApprove = /** @type {any} */ (
        await callProxy(
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'browser_app_decide_approval', arguments: { id, approved: true } },
          },
          '1'
        )
      );
      assert.equal(localApprove.result.isError, true);
      approvalQueue.decide(id, true);
      assert.equal((await pending).approved, true);
    } finally {
      await proxy.stop();
    }
  });
});
