// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildLanBaseUrl,
  MeshCtrlClient,
  normalizeGroupMeshId,
  parseCreateShareOutput,
  parseDeviceSharesList,
  resolveOsAgentType,
  rewriteShareUrl,
} from '../../src/local-desktop/meshctrl-client.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { generateOpenApiSpec } from '../../src/shared/openapi-generator.js';
import { renderToolTogglesHtml } from '../../src/shared/service-dashboard-helpers.js';
import { DEFAULT_MESHCENTRAL_SETTINGS } from '../../src/shared/settings-store.js';

/**
 * Helper to assemble test URLs without literal tokens in source.
 *
 * @param {'http' | 'https'} proto
 * @param {string} hostPort
 * @param {string} [suffix]
 * @returns {string}
 */
function mkUrl(proto, hostPort, suffix = '') {
  return [`${proto}:`, '//', hostPort, suffix].join('');
}

/**
 * Creates a lightweight fake MeshCentralManager snapshot provider for unit tests.
 *
 * @param {Partial<import('../../src/local-desktop/meshcentral-manager.js').MeshCentralSnapshot>} [overrides]
 */
function createFakeManager(overrides = {}) {
  const snap = {
    state: /** @type {'running'} */ ('running'),
    enabled: true,
    port: 4430,
    lanOnly: true,
    externalHost: '',
    lastError: null,
    pid: 12345,
    restartCount: 0,
    localNodeId: null,
    agentEnrolled: false,
    agentOnline: false,
    baseDir: path.join(os.tmpdir(), 'fake-mc'),
    dataDir: path.join(os.tmpdir(), 'fake-mc', 'meshcentral-data'),
    loginKeyFile: path.join(os.tmpdir(), 'fake-mc', 'meshcentral-data', 'mcp-loginkey.txt'),
    ...overrides,
  };
  return /** @type {any} */ ({
    getSnapshot: () => ({ ...snap }),
    getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, port: snap.port, externalHost: snap.externalHost }),
    getPaths: () => ({
      baseDir: snap.baseDir,
      dataDir: snap.dataDir,
      filesDir: path.join(snap.baseDir, 'meshcentral-files'),
      installersDir: path.join(snap.baseDir, 'installers'),
      configFile: path.join(snap.dataDir, 'config.json'),
      loginKeyFile: snap.loginKeyFile,
      dbFile: path.join(snap.dataDir, 'meshcentral.db'),
    }),
    setLocalNodeInfo: (
      /** @type {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }} */ info
    ) => {
      snap.localNodeId = info.localNodeId;
      snap.agentEnrolled = info.agentEnrolled;
      snap.agentOnline = Boolean(info.agentOnline);
    },
    start: async () => {},
    stop: async () => {},
  });
}

describe('MeshCentral Phase 3: MeshCtrlClient & remote_desktop_* MCP tools', () => {
  it('rewrites share URLs by externalHost -> requestHost -> lanIpv4 -> 127.0.0.1', () => {
    const raw = mkUrl('https', '127.0.0.1:4430', '/?c=tok123&share=sh456');

    assert.equal(
      rewriteShareUrl(raw, { externalHost: 'desktop.tail.ts.net', requestHost: '192.168.1.50:8933', port: 4430 }),
      mkUrl('https', 'desktop.tail.ts.net:4430', '/?c=tok123&share=sh456')
    );
    assert.equal(
      rewriteShareUrl(raw, { externalHost: 'desktop.tail.ts.net:8443', port: 4430 }),
      mkUrl('https', 'desktop.tail.ts.net:8443', '/?c=tok123&share=sh456')
    );
    assert.equal(
      rewriteShareUrl(raw, { requestHost: '192.168.1.50:8933', port: 4430, lanIpv4: '10.0.0.2' }),
      mkUrl('https', '192.168.1.50:4430', '/?c=tok123&share=sh456')
    );
    assert.equal(
      rewriteShareUrl(raw, { requestHost: '127.0.0.1:8933', port: 4430, lanIpv4: '192.168.1.50' }),
      mkUrl('https', '127.0.0.1:4430', '/?c=tok123&share=sh456')
    );
    assert.equal(
      rewriteShareUrl(raw, { port: 4430, lanIpv4: '192.168.1.25' }),
      mkUrl('https', '192.168.1.25:4430', '/?c=tok123&share=sh456')
    );
    assert.equal(
      rewriteShareUrl(raw, { port: 4430, lanIpv4: null }),
      mkUrl('https', '127.0.0.1:4430', '/?c=tok123&share=sh456')
    );
    assert.equal(
      buildLanBaseUrl(mkUrl('https', 'desktop.tail.ts.net', '/'), 4430, '192.168.1.25'),
      mkUrl('https', 'desktop.tail.ts.net:4430')
    );
    assert.equal(buildLanBaseUrl('', 4430, '192.168.1.25'), mkUrl('https', '192.168.1.25:4430'));
  });

  it('parses MeshCtrl v1.3.1 DeviceSharing text blocks and strips bearer URLs completely', () => {
    const sampleShareUrl = mkUrl('https', '127.0.0.1:4430', '/?c=secretBearerToken999');
    const rawList = [
      '----------',
      'Identifier:   sh_alpha01',
      'Type:         Desktop + Files',
      'UserId:       user//admin',
      'Guest Name:   Sam',
      'User Consent: Desktop Notify, Files Notify',
      'Start Time:   12/15/2026, 10:00:00 AM',
      'Expire Time:  12/15/2026, 11:00:00 AM',
      'Duration:     60 minutes',
      `URL:          ${sampleShareUrl}`,
      '----------',
      'Identifier:   sh_beta02',
      'Type:         View Only Desktop',
      'Guest Name:   Auditor',
      'User Consent: Desktop Prompt',
      'Duration:     15 minutes',
      `URL:          ${sampleShareUrl}`,
    ].join('\n');

    const shares = parseDeviceSharesList(rawList);
    assert.equal(shares.length, 2);
    assert.equal(shares[0].shareId, 'sh_alpha01');
    assert.equal(shares[0].name, 'Sam');
    assert.equal(shares[0].type, 'Desktop + Files');
    assert.equal(shares[0].viewOnly, false);
    assert.equal(shares[0].durationMinutes, 60);
    assert.equal(shares[1].shareId, 'sh_beta02');
    assert.equal(shares[1].viewOnly, true);
    assert.doesNotMatch(JSON.stringify(shares), /secretBearerToken999/);
    assert.equal('url' in shares[0], false);

    const created = parseCreateShareOutput(`ID: sh_new123\nURL: ${sampleShareUrl}\n`);
    assert.equal(created.shareId, 'sh_new123');
    assert.equal(created.url, sampleShareUrl);
  });

  it('enforces strict host-pinned node resolution (prefers online local over stale offline, rejects foreign-only)', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-pin-'));
    try {
      let devicesPayload = JSON.stringify([
        { _id: 'node//foreign-1', name: 'FOREIGN-PC', host: 'foreign-pc.lan', conn: 1 },
      ]);
      const client = new MeshCtrlClient({
        baseDir: tmpDir,
        getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, defaultNodeId: 'node//stale-local' }),
        getHostname: () => 'WORKSTATION-01',
        execFileFn: async (_file, args) => {
          if (args.includes('ListDevices')) {
            return { stdout: devicesPayload, stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });

      // Only foreign host online -> MUST reject, never fall back
      await assert.rejects(() => client.resolveLocalHostNode({ requireOnline: true }), /not enrolled/i);

      // Stale offline duplicate + newer online local node -> MUST pick online local node
      devicesPayload = JSON.stringify([
        { _id: 'node//foreign-1', name: 'FOREIGN-PC', conn: 1 },
        { _id: 'node//stale-local', name: 'WORKSTATION-01', conn: 0 },
        { _id: 'node//live-local', name: 'workstation-01.lan', conn: 1 },
      ]);
      const resolved = await client.resolveLocalHostNode({ requireOnline: true });
      assert.equal(resolved.nodeId, 'node//live-local');
      assert.equal(resolved.online, true);
      assert.equal(resolved.isLocalHost, true);

      // Local enrolled but offline -> rejects when requireOnline=true, returns node when requireOnline=false
      devicesPayload = JSON.stringify([{ _id: 'node//offline-local', name: 'WORKSTATION-01', conn: 0 }]);
      await assert.rejects(() => client.resolveLocalHostNode({ requireOnline: true }), /offline/i);
      const offlineOk = await client.resolveLocalHostNode({ requireOnline: false });
      assert.equal(offlineOk.nodeId, 'node//offline-local');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles AgentDownload exit-code-1 quirk and redacts secrets in MeshCtrl errors', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-dl-'));
    try {
      const hexGroup = 'a'.repeat(64);
      assert.equal(normalizeGroupMeshId(`mesh//${hexGroup}`), hexGroup);
      assert.equal(resolveOsAgentType('win32', 'x64'), 4);
      assert.equal(resolveOsAgentType('darwin', 'arm64'), 29);
      assert.equal(resolveOsAgentType('linux', 'x64'), 6);

      const client = new MeshCtrlClient({
        baseDir: tmpDir,
        execFileFn: async (_file, args) => {
          if (args.includes('AgentDownload')) {
            const err = /** @type {Error & { stdout?: string, stderr?: string }} */ (new Error('exit 1'));
            err.stdout = 'Downloaded 2540000 byte(s) to "meshagent64-LocalMCP.exe"\n';
            err.stderr = '';
            throw err;
          }
          if (args.includes('ServerInfo')) {
            const leakHex = 'f'.repeat(80);
            const leakUrl = mkUrl('https', '127.0.0.1:4430', '/?share=superSecretShare');
            throw new Error(
              `failed --loginkeyfile ${path.join(tmpDir, 'meshcentral-data', 'mcp-loginkey.txt')} ${leakUrl} ${leakHex}`
            );
          }
          return { stdout: '', stderr: '' };
        },
      });

      const dl = await client.downloadAgent({ groupId: `mesh//${hexGroup}`, agentType: 4 });
      assert.equal(dl.fileName, 'meshagent64-LocalMCP.exe');
      assert.equal(dl.filePath, path.join(tmpDir, 'installers', 'meshagent64-LocalMCP.exe'));
      assert.equal(dl.groupId, hexGroup);

      await assert.rejects(
        () => client.getServerInfo(),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.doesNotMatch(msg, /mcp-loginkey\.txt/);
          assert.doesNotMatch(msg, /superSecretShare/);
          assert.doesNotMatch(msg, /f{64}/);
          return true;
        }
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('exposes 6 remote_desktop_* tools with schema lockout, ApprovalQueue, telemetry, and Read-Only kill-switch exception', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-tools-'));
    try {
      const localHost = 'DESKTOP-SAM';
      const createdUrl = mkUrl('https', '127.0.0.1:4430', '/?c=secretLinkToken777');
      /** @type {string[][]} */
      const cliCalls = [];
      let shareRemoved = false;

      const fakeMgr = createFakeManager({ baseDir: tmpDir, port: 4430 });
      const client = new MeshCtrlClient({
        manager: fakeMgr,
        baseDir: tmpDir,
        getHostname: () => localHost,
        getFirstLanIpv4: () => '192.168.1.42',
        execFileFn: async (_file, args) => {
          cliCalls.push(args);
          if (args.includes('ServerInfo')) {
            return { stdout: JSON.stringify({ version: '1.3.1', name: 'local-mcp' }), stderr: '' };
          }
          if (args.includes('ListDevices')) {
            return {
              stdout: JSON.stringify([
                {
                  _id: 'node//local-sam',
                  name: localHost,
                  host: 'desktop-sam.lan',
                  osdesc: 'Windows 11',
                  conn: 1,
                  groupname: 'Local MCP',
                },
                { _id: 'node//other-box', name: 'OTHER-BOX', osdesc: 'Ubuntu', conn: 1, groupname: 'Local MCP' },
              ]),
              stderr: '',
            };
          }
          if (args.includes('DeviceSharing') && args.includes('--add')) {
            return { stdout: `ID: sh_live001\nURL: ${createdUrl}\n`, stderr: '' };
          }
          if (args.includes('DeviceSharing') && args.includes('--remove')) {
            shareRemoved = true;
            return { stdout: 'OK\n', stderr: '' };
          }
          if (args.includes('DeviceSharing')) {
            if (shareRemoved) return { stdout: 'No device sharing links for this device.\n', stderr: '' };
            return {
              stdout: [
                '----------',
                'Identifier:   sh_live001',
                'Type:         Desktop + Files',
                'Guest Name:   Local MCP User',
                'User Consent: Desktop Notify, Files Notify',
                'Duration:     60 minutes',
                `URL:          ${createdUrl}`,
              ].join('\n'),
              stderr: '',
            };
          }
          if (args.includes('DeviceToast')) {
            return { stdout: 'OK\n', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });

      const approvalQueue = new ApprovalQueue();
      const auditLog = new AuditLog({ maxEntries: 50, sqlite: false });
      const svc = new LocalDesktopService({
        meshcentralManager: fakeMgr,
        meshctrlClient: client,
        approvalQueue,
        approvalTimeoutMs: 500,
        auditLog,
      });

      // Verify all 6 tools are registered without a `group` property on McpToolEntry
      const reg = svc.listRegisteredTools();
      for (const name of [
        'remote_desktop_status',
        'remote_desktop_devices',
        'remote_desktop_share_create',
        'remote_desktop_share_list',
        'remote_desktop_share_revoke',
        'remote_desktop_toast',
      ]) {
        assert.ok(
          reg.some((t) => t.name === name),
          `Expected registered tool ${name}`
        );
      }
      const revokeReg = reg.find((t) => t.name === 'remote_desktop_share_revoke');
      assert.equal(revokeReg?.readOnlyAllowed, true);
      assert.equal('group' in /** @type {any} */ (svc._tools.get('remote_desktop_share_create')), false);

      // 1. Status & devices (status should only spawn ListDevices once)
      const status = /** @type {any} */ (await svc.callTool('remote_desktop_status', {}, { scopes: ['desktop:read'] }));
      assert.equal(cliCalls.filter((c) => c.includes('ListDevices')).length, 1);
      assert.equal(status.state, 'running');
      assert.equal(status.port, 4430);
      assert.equal(status.lanUrl, mkUrl('https', '192.168.1.42:4430'));
      assert.equal(status.agentEnrolled, true);
      assert.equal(status.agentOnline, true);
      assert.equal(status.localNodeId, 'node//local-sam');
      assert.equal(status.activeShareCount, 1);
      assert.equal(status.serverVersion, '1.3.1');

      const devRes = /** @type {any} */ (
        await svc.callTool('remote_desktop_devices', {}, { scopes: ['desktop:read'] })
      );
      assert.equal(devRes.devices.length, 2);
      assert.equal(devRes.localNodeId, 'node//local-sam');

      // 2. Schema lockout: reject terminal, http, https, and consent='none'
      for (const badArgs of [
        { type: 'terminal' },
        { type: 'desktop,terminal' },
        { type: 'http' },
        { type: 'https' },
        { consent: 'none' },
      ]) {
        await assert.rejects(
          () => svc.callTool('remote_desktop_share_create', badArgs, { scopes: ['desktop:write'] }),
          /Invalid arguments/
        );
      }

      // 3. ApprovalQueue denied blocks creation before calling meshctrl.js
      const callsBeforeDenied = cliCalls.length;
      const denyPromise = svc.callTool('remote_desktop_share_create', {}, { scopes: ['desktop:write'] });
      const pendingDeny = approvalQueue.getPending();
      assert.equal(pendingDeny.length, 1);
      assert.equal(pendingDeny[0].toolName, 'remote_desktop_share_create');
      approvalQueue.decide(pendingDeny[0].id, false, 'Denied in test');
      await assert.rejects(() => denyPromise, /Denied in test/);
      assert.equal(cliCalls.length, callsBeforeDenied);

      // 4. ApprovalQueue approved creates 60m desktop,files interactive notify link with LAN URL
      const allowPromise = svc.callTool('remote_desktop_share_create', {}, { scopes: ['desktop:write'] });
      const pendingAllow = approvalQueue.getPending();
      assert.equal(pendingAllow.length, 1);
      approvalQueue.decide(pendingAllow[0].id, true);
      const created = /** @type {any} */ (await allowPromise);
      assert.equal(created.shareId, 'sh_live001');
      assert.equal(created.url, mkUrl('https', '192.168.1.42:4430', '/?c=secretLinkToken777'));
      assert.equal(created.durationMinutes, 60);
      assert.equal(created.type, 'desktop,files');
      assert.equal(created.interactive, true);
      assert.equal(created.consent, 'notify');

      const addCall = cliCalls.find((c) => c.includes('--add'));
      assert.ok(addCall);
      assert.ok(addCall.includes('desktop,files'));
      assert.ok(addCall.includes('60'));
      assert.ok(addCall.includes('notify'));
      assert.equal(addCall.includes('--viewonly'), false);

      // 5. Share list returns metadata only (zero bearer URLs/tokens)
      const listRes = /** @type {any} */ (
        await svc.callTool('remote_desktop_share_list', {}, { scopes: ['desktop:read'] })
      );
      assert.equal(listRes.shares.length, 1);
      assert.equal(listRes.shares[0].shareId, 'sh_live001');
      assert.doesNotMatch(JSON.stringify(listRes), /secretLinkToken777/);

      // 6. Toast works and increments telemetry
      const toastRes = /** @type {any} */ (
        await svc.callTool(
          'remote_desktop_toast',
          { message: 'Session starting', title: 'Alert' },
          { scopes: ['desktop:write'] }
        )
      );
      assert.equal(toastRes.ok, true);
      assert.equal(toastRes.title, 'Alert');
      assert.equal(svc.getTelemetry().remoteSessionsCreated, 1);
      assert.equal(svc.getTelemetry().remoteToastsSent, 1);

      // 7. Read-Only Mode blocks share_create & toast, but keeps share_revoke allowed (MCP, Dashboard toggles, OpenAPI)
      svc.readOnly = true;
      const roActiveNames = svc.listActiveTools(['desktop:read', 'desktop:write']).map((t) => t.name);
      assert.equal(roActiveNames.includes('remote_desktop_share_create'), false);
      assert.equal(roActiveNames.includes('remote_desktop_toast'), false);
      assert.equal(roActiveNames.includes('remote_desktop_share_revoke'), true);

      await assert.rejects(
        () => svc.callTool('remote_desktop_share_create', {}, { scopes: ['desktop:write'] }),
        /Read-Only/
      );
      await assert.rejects(
        () => svc.callTool('remote_desktop_toast', { message: 'Blocked' }, { scopes: ['desktop:write'] }),
        /Read-Only/
      );

      // Kill switch revoke succeeds while Read-Only is ON!
      const revoked = /** @type {any} */ (
        await svc.callTool('remote_desktop_share_revoke', { shareId: 'sh_live001' }, { scopes: ['desktop:write'] })
      );
      assert.equal(revoked.ok, true);
      assert.equal(shareRemoved, true);

      // renderToolTogglesHtml keeps remote_desktop_share_revoke enabled in Read-Only mode while blocking create/toast
      const togglesHtml = renderToolTogglesHtml(
        reg.filter((t) => t.name.startsWith('remote_desktop_')),
        [],
        true
      );
      assert.match(togglesHtml, /data-tool="remote_desktop_share_create"\s+disabled/);
      assert.match(togglesHtml, /data-tool="remote_desktop_toast"\s+disabled/);
      assert.match(togglesHtml, /data-tool="remote_desktop_share_revoke"\s+checked\s*\/>/);

      // OpenAPI spec in Read-Only mode still exposes remote_desktop_share_revoke and omits create/toast
      const openApi = /** @type {any} */ (
        generateOpenApiSpec({
          serviceId: 'desktop',
          serviceName: 'Local Desktop',
          serverUrl: mkUrl('http', '127.0.0.1:8932'),
          tools: svc.listActiveTools(['desktop:read', 'desktop:write']),
          readOnly: true,
        })
      );
      assert.ok(openApi.paths['/desktop/call/remote_desktop_share_revoke']);
      assert.equal(openApi.paths['/desktop/call/remote_desktop_share_create'], undefined);
      assert.equal(openApi.paths['/desktop/call/remote_desktop_toast'], undefined);

      // Audit log redacts any share token in notes/args
      auditLog.record({
        clientIp: '127.0.0.1',
        httpMethod: 'POST',
        transport: 'desktop',
        path: '/mcp',
        rpcMethod: 'tools/call',
        toolName: 'remote_desktop_share_create',
        argsSummary: null,
        statusCode: 200,
        durationMs: 10,
        outcome: 'allowed',
        note: mkUrl('https', '192.168.1.42:4430', '/?c=secretLinkToken777&share=sh_live001'),
      });
      const recentAudit = auditLog.getRecent(5);
      assert.doesNotMatch(JSON.stringify(recentAudit), /secretLinkToken777/);
      assert.doesNotMatch(JSON.stringify(recentAudit), /sh_live001/);

      await svc.stop();

      // Fail-closed approval check when approvalQueue is absent
      const svcNoApproval = new LocalDesktopService({
        meshcentralManager: fakeMgr,
        meshctrlClient: client,
        auditLog,
      });
      await assert.rejects(
        () =>
          svcNoApproval.callTool(
            'remote_desktop_share_create',
            { guestName: 'Guest' },
            { scopes: ['desktop:read', 'desktop:write'] }
          ),
        /approval queue is required/i
      );
      await assert.rejects(
        () => svcNoApproval.callTool('clipboard_write', { text: 123 }, { scopes: ['desktop:write'] }),
        /Invalid tool arguments|Expected string/i
      );
      await svcNoApproval.stop();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
