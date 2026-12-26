// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  MeshCtrlClient,
  buildLanBaseUrl,
  extractHostnameFromHeader,
  isLocalHostDevice,
  normalizeGroupMeshId,
  parseCreateShareOutput,
  parseDeviceSharesList,
  resolveOsAgentType,
  rewriteShareUrl,
} from '../../src/local-desktop/meshctrl-client.js';
import { createRemoteDesktopTools } from '../../src/local-desktop/remote-desktop-tools.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { generateOpenApiSpec } from '../../src/shared/openapi-generator.js';
import { renderToolTogglesHtml } from '../../src/shared/service-dashboard-helpers.js';
import { DEFAULT_MESHCENTRAL_SETTINGS } from '../../src/shared/settings-store.js';
import { createDesktopTaskAgentTools } from '../../src/local-desktop/task-agent.js';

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

  it('meshctrl-client helpers handle hostnames, headers, LAN URLs, OS agent types, and share parsing', () => {
    assert.equal(isLocalHostDevice('MYHOST', '', 'myhost'), true);
    assert.equal(isLocalHostDevice('other', 'myhost.local', 'myhost'), true);
    assert.equal(isLocalHostDevice('other', 'remote', 'myhost'), false);

    assert.equal(extractHostnameFromHeader('example.com:8443'), 'example.com');
    assert.equal(extractHostnameFromHeader('[::1]:8443'), '[::1]');
    assert.equal(extractHostnameFromHeader(''), null);

    assert.ok(buildLanBaseUrl('myhost.ts.net', 4430, '192.168.1.10').includes('4430'));
    assert.ok(
      rewriteShareUrl('https://127.0.0.1:4430/device?c=abc', { externalHost: 'myhost.ts.net', port: 4430 }).includes(
        'myhost.ts.net'
      )
    );
    assert.ok(resolveOsAgentType('win32', 'x64') > 0);
    assert.ok(resolveOsAgentType('linux', 'x64') > 0);
    assert.ok(resolveOsAgentType('darwin', 'arm64') > 0);

    assert.ok(Array.isArray(parseDeviceSharesList('Share ID: s1\nShare ID: s2\n')));
    assert.equal(typeof parseCreateShareOutput('https://127.0.0.1:4430/device?c=xyz\n'), 'object');
    assert.equal(normalizeGroupMeshId('mesh//abc'), 'abc');
    assert.equal(normalizeGroupMeshId('abc'), 'abc');
  });

  it('createRemoteDesktopTools covers manager/client guards, null-manager fallbacks, approval/TOCTOU checks, and revoke/handoff error branches', async () => {
    /** @param {Record<string, any>} [overrides] */
    const makeManager = (overrides = {}) => {
      const snap = {
        state: 'running',
        enabled: true,
        installed: true,
        port: 4430,
        lanOnly: true,
        externalHost: '',
        lastError: null,
        localNodeId: 'node//local-1',
        agentEnrolled: true,
        agentOnline: true,
        ...overrides,
      };
      const baseDir = path.join(os.tmpdir(), 'lmcp-rdt-cov');
      return /** @type {any} */ ({
        getSnapshot: () => ({ ...snap }),
        getPaths: () => ({
          baseDir,
          dataDir: path.join(baseDir, 'meshcentral-data'),
          filesDir: path.join(baseDir, 'meshcentral-files'),
          installersDir: path.join(baseDir, 'installers'),
          configFile: path.join(baseDir, 'meshcentral-data', 'config.json'),
          loginKeyFile: path.join(baseDir, 'meshcentral-data', 'mcp-loginkey.txt'),
          dbFile: path.join(baseDir, 'meshcentral-data', 'meshcentral.db'),
        }),
        getLogs: () => [
          { timestamp: '2026-01-01T00:00:00Z', stream: 'stdout', text: 'ready' },
          { timestamp: '2026-01-01T00:00:01Z', stream: 'stderr', text: 'warn' },
        ],
        ...overrides.methods,
      });
    };

    // 1. assertMeshCentralRunning and requireClient guard branches
    /** @type {any} */
    let manager = makeManager({ enabled: false });
    /** @type {any} */
    let client = null;
    const guardTools = new Map(
      createRemoteDesktopTools({
        getManager: () => manager,
        getClient: () => client,
        getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, port: 4444 }),
        getFirstLanIpv4: () => '10.0.0.5',
      }).map((t) => [t.name, t])
    );
    const baseCtx = /** @type {any} */ ({ getDesktopSecurity: () => ({ readOnly: false }) });

    await assert.rejects(
      () => /** @type {any} */ (guardTools.get('remote_desktop_devices')).handler({}, baseCtx),
      /disabled/
    );
    manager = makeManager({ state: 'not_installed', installed: false });
    await assert.rejects(
      () => /** @type {any} */ (guardTools.get('remote_desktop_devices')).handler({}, baseCtx),
      /not installed/
    );
    manager = makeManager({ state: 'crashed', lastError: 'boom' });
    await assert.rejects(
      () => /** @type {any} */ (guardTools.get('remote_desktop_devices')).handler({}, baseCtx),
      /not running \(state: crashed\) \(boom\)/
    );
    manager = makeManager({ state: 'stopped', lastError: null });
    await assert.rejects(
      () => /** @type {any} */ (guardTools.get('remote_desktop_devices')).handler({}, baseCtx),
      /not running \(state: stopped\)\./
    );
    manager = null;
    await assert.rejects(
      () => /** @type {any} */ (guardTools.get('remote_desktop_devices')).handler({}, baseCtx),
      /not configured/
    );
    await assert.rejects(
      () => /** @type {any} */ (guardTools.get('remote_desktop_revoke_all')).handler({}, baseCtx),
      /not configured/i
    );

    // 2. status, inspect_host, and events fallback/null-manager branches
    const statusStopped = await /** @type {any} */ (guardTools.get('remote_desktop_status')).handler({}, baseCtx);
    assert.equal(statusStopped.state, 'stopped');
    assert.equal(statusStopped.port, 4444);
    assert.match(statusStopped.lanUrl, /10\.0\.0\.5:4444/);

    const inspectStopped = await /** @type {any} */ (guardTools.get('remote_desktop_inspect_host')).handler(
      { includeRecentLogs: false },
      baseCtx
    );
    assert.equal(inspectStopped.state, 'stopped');
    assert.equal(inspectStopped.tls, null);
    assert.deepEqual(inspectStopped.recentLogs, []);

    const eventsStopped = await /** @type {any} */ (guardTools.get('remote_desktop_events')).handler(
      { includeProcessLogs: false },
      baseCtx
    );
    assert.equal(eventsStopped.nodeId, null);
    assert.deepEqual(eventsStopped.events, []);
    assert.deepEqual(eventsStopped.processLogs, []);

    client = {
      getLanBaseUrl: () => 'https://10.0.0.5:4444',
      getServerInfo: async () => ({ version: 123 }),
      listDevices: async () => [{ nodeId: 'node//foreign', isLocalHost: false, online: true }],
      listEvents: async () => {
        throw new Error('events failed');
      },
    };
    const statusNoLocal = await /** @type {any} */ (guardTools.get('remote_desktop_status')).handler({}, baseCtx);
    assert.equal(statusNoLocal.state, 'running');
    assert.equal(statusNoLocal.localNodeId, null);
    assert.equal(statusNoLocal.serverVersion, null);

    const inspectNoLocal = await /** @type {any} */ (guardTools.get('remote_desktop_inspect_host')).handler(
      { logLimit: 1 },
      baseCtx
    );
    assert.equal(inspectNoLocal.localNodeId, null);
    assert.equal(inspectNoLocal.activeShareCount, 0);

    manager = makeManager();
    const eventsWithLogs = await /** @type {any} */ (guardTools.get('remote_desktop_events')).handler(
      { limit: 1 },
      baseCtx
    );
    assert.equal(eventsWithLogs.processLogs.length, 1);
    assert.deepEqual(eventsWithLogs.events, []);

    // 3. readOnly, missing requestApproval, approval denied, TOCTOU, URL & power validation
    let readOnly = true;
    const writeTools = new Map(
      createRemoteDesktopTools({
        getManager: () => makeManager(),
        getClient: () =>
          /** @type {any} */ ({
            createShare: async () => ({ shareId: 's1' }),
            sendToast: async () => ({ ok: true }),
            sendMessage: async () => ({ ok: true }),
            openUrl: async () => ({ ok: true }),
            sendPowerAction: async () => ({ ok: true }),
          }),
        getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, allowPowerActions: true, allowDestructivePower: true }),
      }).map((t) => [t.name, t])
    );
    const makeCtx = (withApproval = true) =>
      /** @type {any} */ ({
        getDesktopSecurity: () => ({ readOnly }),
        ...(withApproval ? { requestApproval: async () => ({ approved: false, reason: '' }) } : {}),
      });

    for (const [name, args] of /** @type {const} */ ([
      ['remote_desktop_share_create', {}],
      ['remote_desktop_toast', { message: 'hi' }],
      ['remote_desktop_handoff', { reason: 'help' }],
      ['remote_desktop_message', { message: 'hi' }],
      ['remote_desktop_open_url', { url: 'https://example.com' }],
      ['remote_desktop_power', { action: 'sleep', confirmAction: 'sleep', reason: 'nap' }],
    ])) {
      await assert.rejects(
        () => /** @type {any} */ (writeTools.get(name)).handler(args, makeCtx()),
        /blocked in Read-Only mode/
      );
    }

    readOnly = false;
    for (const [name, args] of /** @type {const} */ ([
      ['remote_desktop_share_create', {}],
      ['remote_desktop_handoff', { reason: 'help' }],
      ['remote_desktop_open_url', { url: 'https://example.com' }],
      ['remote_desktop_power', { action: 'sleep', confirmAction: 'sleep', reason: 'nap' }],
    ])) {
      await assert.rejects(
        () => /** @type {any} */ (writeTools.get(name)).handler(args, makeCtx(false)),
        /approval queue is required/i
      );
      await assert.rejects(
        () => /** @type {any} */ (writeTools.get(name)).handler(args, makeCtx(true)),
        /Approval denied by operator\./
      );
    }

    const flipToReadOnlyCtx = /** @type {any} */ ({
      getDesktopSecurity: () => ({ readOnly }),
      requestApproval: async () => {
        readOnly = true;
        return { approved: true };
      },
    });
    for (const [name, args] of /** @type {const} */ ([
      ['remote_desktop_share_create', {}],
      ['remote_desktop_handoff', { reason: 'help' }],
      ['remote_desktop_open_url', { url: 'https://example.com' }],
      ['remote_desktop_power', { action: 'sleep', confirmAction: 'sleep', reason: 'nap' }],
    ])) {
      readOnly = false;
      await assert.rejects(
        () => /** @type {any} */ (writeTools.get(name)).handler(args, flipToReadOnlyCtx),
        /Read-Only mode was enabled/
      );
    }

    readOnly = false;
    await assert.rejects(
      () => /** @type {any} */ (writeTools.get('remote_desktop_open_url')).handler({ url: 'not a url' }, makeCtx()),
      /Invalid URL format/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (writeTools.get('remote_desktop_open_url')).handler({ url: 'ftp://example.com' }, makeCtx()),
      /Disallowed URL scheme/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (writeTools.get('remote_desktop_open_url')).handler(
          { url: 'https://user:pass@example.com' },
          makeCtx()
        ),
      /embedded credentials/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (writeTools.get('remote_desktop_power')).handler(
          { action: 'sleep', confirmAction: 'reset', reason: 'mismatch' },
          makeCtx()
        ),
      /confirmation mismatch/
    );

    // 4. revoke_all fallback/abort and handoff focus/toast abort & fallback branches
    const controller = new AbortController();
    let fallbackMgr = makeManager({ methods: { revokeAllActiveShares: async () => ({ revoked: 3 }) } });
    let focusErr = /** @type {Error | null} */ (null);
    let toastErr = /** @type {Error | null} */ (null);
    const toolsMap = new Map([
      [
        'window_focus',
        /** @type {any} */ ({
          handler: async () => {
            if (focusErr) throw focusErr;
            return { focused: true };
          },
        }),
      ],
    ]);
    const handoffTools = new Map(
      createRemoteDesktopTools({
        getManager: () => fallbackMgr,
        getClient: () =>
          /** @type {any} */ ({
            revokeAllShares: async () => {
              throw new Error('meshctrl failed');
            },
            resolveLocalHostNode: async () => ({ nodeId: 'node//local-1' }),
            sendToast: async () => {
              if (toastErr) throw toastErr;
              return { ok: true };
            },
            createShare: async (/** @type {any} */ opts) => ({
              shareId: 'sh_1',
              url: 'https://127.0.0.1:4430/?c=1',
              expiresAt: '2026-01-01',
              nodeId: opts.nodeId,
            }),
          }),
        getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS }),
        getToolsMap: () => toolsMap,
        getDisabledTools: () => new Set(),
      }).map((t) => [t.name, t])
    );
    const abortCtx = /** @type {any} */ ({
      signal: controller.signal,
      getDesktopSecurity: () => ({ readOnly: false }),
      requestApproval: async () => ({ approved: true }),
    });

    const revoked = await /** @type {any} */ (handoffTools.get('remote_desktop_revoke_all')).handler({}, abortCtx);
    assert.equal(revoked.revoked, 3);
    assert.equal(revoked.nodeId, 'node//local-1');

    fallbackMgr = makeManager({ methods: {} });
    await assert.rejects(
      () => /** @type {any} */ (handoffTools.get('remote_desktop_revoke_all')).handler({}, abortCtx),
      /meshctrl failed/
    );

    focusErr = new Error('focus failed');
    toastErr = new Error('toast failed');
    const handoffRes = await /** @type {any} */ (handoffTools.get('remote_desktop_handoff')).handler(
      {
        reason: 'check',
        windowTitle: 'Notepad',
        fileSharing: true,
        guestName: 'Sam',
        durationMinutes: 20,
        interactive: false,
        consent: 'prompt',
      },
      abortCtx
    );
    assert.equal(handoffRes.focusedWindow, false);
    assert.equal(handoffRes.toastSent, false);

    controller.abort();
    await assert.rejects(
      () => /** @type {any} */ (handoffTools.get('remote_desktop_revoke_all')).handler({}, abortCtx),
      /meshctrl failed/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (handoffTools.get('remote_desktop_handoff')).handler(
          { reason: 'check', windowId: 'win1' },
          abortCtx
        ),
      /focus failed/
    );
    focusErr = null;
    await assert.rejects(
      () =>
        /** @type {any} */ (handoffTools.get('remote_desktop_handoff')).handler(
          { reason: 'check', windowId: 'win1' },
          abortCtx
        ),
      /toast failed/
    );
  });
});

// Merged from tests/local-desktop/task-agent-branches.test.js
{
  /**
   * Builds a configurable dependency harness for `createDesktopTaskAgentTools()`.
   *
   * @param {object} [opts]
   * @param {boolean} [opts.readOnly]
   * @param {boolean} [opts.hasLlm]
   * @param {string[]} [opts.disabledTools]
   * @param {string} [opts.llmText]
   * @param {boolean} [opts.allowClipboardWrite]
   * @param {boolean} [opts.allowScreenCapture]
   * @param {boolean} [opts.captureReturnsImage]
   * @param {any} [opts.mcSnapshot]
   * @param {boolean} [opts.toastFails]
   */
  function makeDesktopTaskHarness(opts = {}) {
    let readOnly = opts.readOnly ?? false;
    let disabled = new Set(opts.disabledTools ?? []);
    let allowClipboardWrite = opts.allowClipboardWrite ?? true;
    const allowScreenCapture = opts.allowScreenCapture ?? true;
    let llmResponseText = opts.llmText ?? '{"matched":true,"observation":"Done"}';
    let captureCounter = 0;

    const llmRouter =
      opts.hasLlm === false
        ? null
        : /** @type {any} */ ({
            completeWithFallback: async () => ({
              text: llmResponseText,
              providerId: 'mock-llm',
              providerName: 'Mock LLM',
              kind: 'local',
              model: 'mock-vision',
              latencyMs: 12,
            }),
          });

    /** @type {string | null} */
    let writtenClipboard = null;
    const toolsMap = new Map();
    toolsMap.set('screen_capture', {
      name: 'screen_capture',
      handler: async () => {
        captureCounter += 1;
        if (opts.captureReturnsImage === false) return {};
        return {
          __imageBlock: {
            data: Buffer.from(`frame-${captureCounter}`).toString('base64'),
            mimeType: 'image/jpeg',
          },
        };
      },
    });
    toolsMap.set('active_window', {
      name: 'active_window',
      handler: async () => ({ title: 'Editor', app: 'Code' }),
    });
    toolsMap.set('clipboard_read', {
      name: 'clipboard_read',
      handler: async () => ({ text: 'hello,world' }),
    });
    toolsMap.set('clipboard_write', {
      name: 'clipboard_write',
      handler: async (/** @type {{ text: string }} */ a) => {
        writtenClipboard = a.text;
        return { ok: true };
      },
    });

    let mcSnapshot = opts.mcSnapshot ?? {
      enabled: true,
      state: 'running',
      port: 4430,
      lanOnly: true,
      externalHost: null,
      restartCount: 0,
      localNodeId: 'node//1',
      agentEnrolled: true,
      agentOnline: true,
      lastError: null,
    };

    const manager = /** @type {any} */ ({
      getSnapshot: () => mcSnapshot,
      getPaths: () => ({ loginKeyFile: '/tmp/fake.key', dataDir: '/tmp/nonexistent-mc-data' }),
      getLogs: () => [{ timestamp: '2026-01-01T00:00:00Z', stream: 'stdout', text: 'MeshCentral started' }],
    });

    const client = /** @type {any} */ ({
      resolveLocalHostNode: async () => ({ nodeId: 'node//1', name: 'local-host', online: true }),
      sendToast: async () => {
        if (opts.toastFails) throw new Error('toast failed');
      },
      createShare: async () => ({
        shareId: 'sh_1',
        url: 'https://127.0.0.1:4430/share/1',
        expiresAt: '2026-01-01T01:00:00Z',
        nodeId: 'node//1',
      }),
      listDevices: async () => [
        { nodeId: 'node//1', name: 'local', host: 'localhost', os: 'linux', online: true, isLocalHost: true },
        { nodeId: 'node//2', name: 'other', host: 'remote', os: 'win', online: false, isLocalHost: false },
      ],
      listEvents: async () => ({ nodeId: 'node//1', events: [{ time: 1, msg: 'connected' }] }),
    });

    const tools = createDesktopTaskAgentTools({
      getLlmRouter: () => llmRouter,
      getTaskAgentSettings: () => /** @type {any} */ ({ timeoutMs: 10_000, llmTimeoutMs: 5_000 }),
      getReadOnly: () => readOnly,
      getDisabledTools: () => disabled,
      getToolsMap: () => toolsMap,
      buildContext: () => ({
        getDesktopSecurity: () => ({ allowClipboardWrite, allowScreenCapture }),
      }),
      getMeshCentralManager: () => manager,
      getMeshCtrlClient: () => client,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    return {
      byName,
      toolsMap,
      setReadOnly: (/** @type {boolean} */ v) => {
        readOnly = v;
      },
      setDisabled: (/** @type {string[]} */ list) => {
        disabled = new Set(list);
      },
      setAllowClipboardWrite: (/** @type {boolean} */ v) => {
        allowClipboardWrite = v;
      },
      setLlmText: (/** @type {string} */ t) => {
        llmResponseText = t;
      },
      setMcSnapshot: (/** @type {any} */ s) => {
        mcSnapshot = s;
      },
      getWrittenClipboard: () => writtenClipboard,
    };
  }

  describe('local-desktop task-agent branch coverage', () => {
    it('covers desktop_analyze_screen guards, abort, missing image, and happy path', async () => {
      const noLlm = makeDesktopTaskHarness({ hasLlm: false });
      await assert.rejects(
        () => /** @type {any} */ (noLlm.byName.get('desktop_analyze_screen')).handler({ question: 'hi' }, {}),
        /not configured/i
      );

      const h = makeDesktopTaskHarness({ llmText: 'Button says Save' });
      const analyze = /** @type {any} */ (h.byName.get('desktop_analyze_screen'));

      await assert.rejects(() => analyze.handler({ question: '   ' }, {}), /question is required/i);

      h.setDisabled(['screen_capture']);
      await assert.rejects(() => analyze.handler({ question: 'what?' }, {}), /disabled/i);
      h.setDisabled([]);

      // Aborted signal
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() => analyze.handler({ question: 'what?' }, { signal: ac.signal }), /Request cancelled/i);

      // Happy path with optional params
      const res = await analyze.handler({ question: 'What is visible?', screen: '0', maxWidth: 800, quality: 75 }, {});
      assert.equal(res.answer, 'Button says Save');
      assert.equal(res.providerId, 'mock-llm');

      // Missing image data
      const noImg = makeDesktopTaskHarness({ captureReturnsImage: false });
      await assert.rejects(
        () => /** @type {any} */ (noImg.byName.get('desktop_analyze_screen')).handler({ question: 'hi' }, {}),
        /did not return image data/i
      );
    });

    it('covers desktop_watch_screen guards, matched JSON, non-JSON timeout fallback', async () => {
      const h = makeDesktopTaskHarness({ llmText: '{"matched":true,"observation":"Installer finished"}' });
      const watch = /** @type {any} */ (h.byName.get('desktop_watch_screen'));

      await assert.rejects(() => watch.handler({ condition: '  ' }, {}), /condition is required/i);

      h.setDisabled(['screen_capture']);
      await assert.rejects(() => watch.handler({ condition: 'done' }, {}), /disabled/i);
      h.setDisabled([]);

      const matched = await watch.handler({ condition: 'Installer finished', screen: '0', timeoutMs: 2000 }, {});
      assert.equal(matched.matched, true);
      assert.equal(matched.observation, 'Installer finished');

      // Non-JSON response hitting timeout break
      h.setLlmText('still loading...');
      const timedOut = await watch.handler({ condition: 'Done', timeoutMs: 1500, intervalMs: 1500 }, {});
      assert.equal(timedOut.matched, false);
      assert.equal(timedOut.observation, 'still loading...');
    });

    it('covers clipboard_transform guards, scopes, disabled tools, Read-Only, and writeBack', async () => {
      const h = makeDesktopTaskHarness({ llmText: 'HELLO WORLD' });
      const clip = /** @type {any} */ (h.byName.get('clipboard_transform'));

      await assert.rejects(() => clip.handler({ instruction: '' }, {}), /instruction is required/i);

      h.setDisabled(['clipboard_read']);
      await assert.rejects(() => clip.handler({ instruction: 'uppercase' }, {}), /clipboard_read.*disabled/i);
      h.setDisabled([]);

      h.setReadOnly(true);
      await assert.rejects(() => clip.handler({ instruction: 'uppercase', writeBack: true }, {}), /Read-Only/i);
      h.setReadOnly(false);

      await assert.rejects(
        () => clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:read'] }),
        /Insufficient scope/i
      );

      h.setDisabled(['clipboard_write']);
      await assert.rejects(
        () => clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:write'] }),
        /clipboard_write.*disabled/i
      );
      h.setDisabled([]);

      h.setAllowClipboardWrite(false);
      await assert.rejects(
        () => clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:write'] }),
        /Clipboard writes are disabled/i
      );
      h.setAllowClipboardWrite(true);

      // Read-only transform (writeBack false)
      const roRes = await clip.handler({ instruction: 'uppercase', writeBack: false }, {});
      assert.equal(roRes.wroteBack, false);
      assert.equal(roRes.result, 'HELLO WORLD');

      // Write-back transform
      const wbRes = await clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:write'] });
      assert.equal(wbRes.wroteBack, true);
      assert.equal(h.getWrittenClipboard(), 'HELLO WORLD');
    });

    it('covers remote_desktop_guided_handoff guards, approval denial, TOCTOU, toast error, and success', async () => {
      const h = makeDesktopTaskHarness({
        llmText: '{"blocker":"UAC prompt","suggestedAction":"Click Yes"}',
        toastFails: true,
      });
      const handoff = /** @type {any} */ (h.byName.get('remote_desktop_guided_handoff'));

      h.setReadOnly(true);
      await assert.rejects(() => handoff.handler({}, {}), /Read-Only/i);
      h.setReadOnly(false);

      await assert.rejects(() => handoff.handler({}, { scopes: ['desktop:read'] }), /Insufficient scope/i);
      await assert.rejects(() => handoff.handler({}, { scopes: ['desktop:write'] }), /approval queue is required/i);

      // MeshCentral disabled / not running
      h.setMcSnapshot({ enabled: false, state: 'stopped' });
      await assert.rejects(
        () => handoff.handler({}, { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }),
        /disabled/i
      );
      h.setMcSnapshot({ enabled: true, state: 'stopped', lastError: 'crashed' });
      await assert.rejects(
        () => handoff.handler({}, { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }),
        /not running.*crashed/i
      );
      h.setMcSnapshot({ enabled: true, state: 'running', lastError: null });

      // Invalid duration
      await assert.rejects(
        () =>
          handoff.handler(
            { durationMinutes: 2 },
            { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }
          ),
        /durationMinutes/i
      );

      // Approval denied
      await assert.rejects(
        () =>
          handoff.handler(
            { context: 'stuck on login' },
            { scopes: ['desktop:write'], requestApproval: async () => ({ approved: false, reason: 'nope' }) }
          ),
        /nope/i
      );

      // Success (with toastFails=true swallowed gracefully)
      const ok = await handoff.handler(
        { context: 'UAC', durationMinutes: 10, interactive: false, fileSharing: true, screen: '0' },
        { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }
      );
      assert.equal(ok.shareId, 'sh_1');
      assert.equal(ok.toastSent, false);
      assert.equal(ok.summary, 'UAC prompt');
    });

    it('covers remote_desktop_diagnose with JSON and non-JSON LLM outputs', async () => {
      const h = makeDesktopTaskHarness({
        llmText: '{"healthy":true,"summary":"All green","probableCause":null,"recommendedSteps":["None"]}',
      });
      const diag = /** @type {any} */ (h.byName.get('remote_desktop_diagnose'));

      const res = await diag.handler({ question: 'Check TLS and agent' }, {});
      assert.equal(res.healthy, true);
      assert.equal(res.summary, 'All green');
      assert.equal(res.agentOnline, true);
      assert.deepEqual(res.recommendedSteps, ['None']);

      // Non-JSON LLM fallback
      h.setLlmText('Everything looks fine in plain text.');
      const fallback = await diag.handler({}, {});
      assert.equal(fallback.summary, 'Everything looks fine in plain text.');
      assert.equal(fallback.healthy, true);
    });
  });
}
