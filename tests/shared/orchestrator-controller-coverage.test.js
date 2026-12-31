// @ts-check
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

/**
 * Creates a lightweight LocalBrowserMcpOrchestrator wired to temp dirs and stubbed managers.
 * @param {import('node:test').TestContext} t
 */
async function createTestOrchestrator(t) {
  const tmpDir = await createTempDir('lmcp-orch-ctrl-');
  const [playwrightPort, proxyPort, dashboardPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
  const config = parseConfig(
    [
      'start',
      '--no-tray',
      '--no-notify',
      '--playwright-port',
      String(playwrightPort),
      '--proxy-port',
      String(proxyPort),
      '--dashboard-port',
      String(dashboardPort),
      '--data-dir',
      tmpDir,
    ],
    {}
  );
  const tsMgr = new TailscaleManager({
    httpsPort: 443,
    funnelPath: '/browser',
    proxyPort,
    execFileFn: async (_f, args) =>
      args[0] === 'status'
        ? { stdout: JSON.stringify({ Self: { DNSName: 'ctrl-node.ts.net.' } }), stderr: '' }
        : { stdout: JSON.stringify({ Web: {}, AllowFunnel: {} }), stderr: '' },
  });
  const mcMgr = new MeshCentralManager({
    baseDir: config.meshcentralDir,
    settings: { enabled: false },
    bootstrapFn: async () => ({ skipped: true }),
  });
  const orch = new LocalBrowserMcpOrchestrator({
    config,
    tailscaleManager: tsMgr,
    meshcentralManager: mcMgr,
    log: () => {},
  });
  await orch.settingsStore.load();
  await orch._ensureAllServices();
  if (orch.keyringStore.keys.length === 0) await orch.keyringStore.rotateKey();
  t.after(async () => {
    for (const timer of [orch._updateCheckTimer, orch._updateRetryTimer, orch._stateBroadcastTimer]) {
      if (timer) clearTimeout(timer);
    }
    orch._updateCheckTimer = null;
    orch._updateRetryTimer = null;
    orch._stateBroadcastTimer = null;
    await orch.stop().catch(() => {});
    orch.folderService?.snapshots?.close?.();
    orch.auditLog?.close?.();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  return { orch, tmpDir, ctrl: /** @type {any} */ (orch.dashboard)._controller };
}

describe('orchestrator dashboard controller coverage', () => {
  it('exercises gateway token, funnel, agent, webhook, and playwright restart callbacks', async (t) => {
    const { orch, ctrl } = await createTestOrchestrator(t);

    assert.equal(typeof ctrl.getActiveGatewayToken(), 'string');
    assert.ok(ctrl.getActiveGatewayToken().length > 0);

    // setFunnelEnabled enable & disable with stubbed tunnelManager
    /** @type {Array<{ op: string, provider?: string }>} */
    const tunnelCalls = [];
    orch.tunnelManager.enable = async (prov) => {
      tunnelCalls.push({ op: 'enable', provider: prov });
      return /** @type {any} */ ({ active: true, provider: prov, publicUrl: 'https://ctrl.ts.net/browser' });
    };
    orch.tunnelManager.disable = async () => {
      tunnelCalls.push({ op: 'disable' });
      return /** @type {any} */ ({ active: false, provider: 'none', publicUrl: null });
    };
    orch.tunnelManager.regenerateTunnel = async () => {
      tunnelCalls.push({ op: 'regenerate' });
      return /** @type {any} */ ({ active: true, provider: 'cloudflare', publicUrl: 'https://new.trycloudflare.com' });
    };

    await orch.settingsStore.update({ tunnelProvider: 'none' });
    await ctrl.setFunnelEnabled(true);
    assert.equal(orch.settingsStore.get().funnelEnabled, true);
    assert.equal(orch.settingsStore.get().tunnelProvider, 'tailscale');
    await ctrl.setFunnelEnabled(false);
    assert.equal(orch.settingsStore.get().funnelEnabled, false);

    // setTunnelProvider variants: token, clearCloudflareToken, none
    await ctrl.setTunnelProvider('cloudflare', {
      cloudflareToken: '  cf-tok-123  ',
      cloudflareHostname: 'mcp.example.com',
    });
    assert.equal(orch.settingsStore.get().tunnelSecrets.cloudflareToken, 'cf-tok-123');
    await ctrl.setTunnelProvider('cloudflare', { clearCloudflareToken: true });
    assert.ok(!orch.settingsStore.get().tunnelSecrets.cloudflareToken);
    await ctrl.setTunnelProvider('none');
    assert.equal(orch.settingsStore.get().funnelEnabled, false);
    const regen = await ctrl.regenerateTunnel();
    assert.equal(regen.publicUrl, 'https://new.trycloudflare.com');
    assert.ok(tunnelCalls.length >= 6);

    // Agent callbacks
    orch.llmRouter.probeAll = async () => /** @type {any} */ ({ providers: [], active: null });
    orch.llmRouter.invalidateCache = () => {};
    orch.llmRouter.testProvider = async (id) => /** @type {any} */ ({ ok: true, providerId: id });
    await ctrl.probeAgent();
    await ctrl.updateLlmSecrets({ openaiApiKey: 'sk-test-stub' });
    const tested = await ctrl.testAgent('openai');
    assert.equal(tested.ok, true);

    // Webhooks & playwright restart
    orch.webhookNotifier.sendTest = async (opts) => /** @type {any} */ ({ ok: true, sent: 1, opts });
    const whRes = await ctrl.testWebhooks({ target: 'all' });
    assert.equal(whRes.ok, true);

    let restarted = false;
    orch.playwright.restart = async () => {
      restarted = true;
      return /** @type {any} */ (undefined);
    };
    await ctrl.restartPlaywright();
    assert.equal(restarted, true);
  });

  it('exercises DB and SSH controller callbacks including error and import paths', async (t) => {
    const { orch, ctrl } = await createTestOrchestrator(t);

    // DB callbacks
    const dbStore = orch.dbService.getConnectionStore();
    dbStore.setSecrets = async (id, secrets) => /** @type {any} */ ({ id, hasSecrets: Boolean(secrets) });
    orch.dbService.testConnection = async (id) => /** @type {any} */ ({ ok: true, id });
    const dbSec = await ctrl.dbSetSecrets('db1', { password: 'pw' });
    assert.equal(dbSec.connection.id, 'db1');
    const dbTest = await ctrl.dbTest('db1');
    assert.equal(dbTest.ok, true);

    // SSH callbacks
    await ctrl.updateSshSettings({ maxSessions: 4 });
    const hostStore = orch.sshService.hostStore;
    hostStore.upsertHost = async (h) => /** @type {any} */ ({ ...h, id: h.id || 'h1' });
    hostStore.deleteHost = async (id) => /** @type {any} */ ({ deleted: true, id });
    hostStore.setHostSecrets = async () => /** @type {any} */ (undefined);
    hostStore.resolveHost = (id) => (id === 'h1' ? /** @type {any} */ ({ id: 'h1', host: '127.0.0.1' }) : null);
    hostStore.importHosts = async (hosts) => /** @type {any} */ ({ imported: hosts.length });
    orch.sshService.sshClient.testConnection = async () => /** @type {any} */ ({ ok: true, latencyMs: 5 });
    orch.sshService.sshClient.evictHost = () => {};

    const up = await ctrl.sshUpsertHost({ id: 'h1', host: '10.0.0.1', username: 'dev' });
    assert.equal(up.id, 'h1');
    await ctrl.sshSetSecrets('h1', { password: 'secret' }, {});
    const sshTestOk = await ctrl.sshTestHost('h1', {});
    assert.equal(sshTestOk.ok, true);
    await assert.rejects(() => ctrl.sshTestHost('missing-host', {}), /Unknown SSH host/);
    await ctrl.sshDeleteHost('h1');

    // sshImportConfig branches
    await assert.rejects(() => ctrl.sshImportConfig({ format: 'ansible', content: '' }), /No SSH config/);
    const ans = await ctrl.sshImportConfig({
      format: 'ansible',
      content: '[web]\nweb1 ansible_host=10.0.0.2 ansible_user=ubuntu\n',
    });
    assert.equal(ans.imported, 1);
    const sshCfg = await ctrl.sshImportConfig({
      format: 'ssh-config',
      content: 'Host box1\n  HostName 10.0.0.3\n  User admin\n',
    });
    assert.equal(sshCfg.imported, 1);
  });

  it('exercises automation controller callbacks and error branches', async (t) => {
    const { orch, ctrl } = await createTestOrchestrator(t);

    await ctrl.updateAutomationSettings({ enabled: true });
    const wfStore = orch.automationService.getWorkflowStore();
    const runner = orch.automationService.getWorkflowRunner();
    /** @type {Map<string, any>} */
    const wfMap = new Map();
    wfStore.upsert = (src, opts) => {
      const wf = /** @type {any} */ ({
        id: 'wf1',
        name: 'Test WF',
        schedule: opts?.format === 'json' ? { cron: '* * * * *', enabled: false } : null,
        src,
      });
      wfMap.set(wf.id, wf);
      return wf;
    };
    wfStore.get = (id) => wfMap.get(id) ?? null;
    wfStore.delete = (id) => wfMap.delete(id);
    wfStore.updateSchedule = (id, patch) => {
      const wf = wfMap.get(id);
      wf.schedule = { ...wf.schedule, ...patch };
      return wf;
    };
    runner.dryRun = (wf, inputs) => /** @type {any} */ ({ workflowId: wf.id, inputs, steps: [] });
    runner.analyzeWorkflow = () => /** @type {any} */ ({ requiredScopes: ['folder:read'] });
    runner.run = async (wf, opts) => /** @type {any} */ ({ id: 'run1', workflowId: wf.id, trigger: opts?.trigger });
    runner.cancelRun = (id) => id === 'run1';
    orch.automationService.syncWorkflows = () => {};
    orch.automationService.rotateWebhookSecret = (id) => /** @type {any} */ ({ id, secret: 'wh-rot' });
    orch.automationService.deleteWebhookSecret = () => /** @type {any} */ ({ deleted: true });

    await ctrl.automationSaveWorkflow({ format: 'yaml', source: 'id: wf1' });
    await assert.rejects(() => ctrl.automationToggleSchedule('wf1', true), /does not define a schedule/);
    await ctrl.automationSaveWorkflow({ format: 'json', workflow: { id: 'wf1' } });
    const toggled = await ctrl.automationToggleSchedule('wf1', true);
    assert.equal(toggled.enabled, true);

    assert.equal((await ctrl.automationRotateWebhookSecret('wf1')).secret, 'wh-rot');
    await ctrl.automationDeleteWebhookSecret('wf1');
    assert.equal((await ctrl.automationDryRunWorkflow('wf1', { a: 1 })).plan.workflowId, 'wf1');
    assert.equal((await ctrl.automationRunWorkflow('wf1', { a: 1 })).run.id, 'run1');
    assert.equal((await ctrl.automationCancelRun('run1')).cancelled, true);

    await assert.rejects(() => ctrl.automationDryRunWorkflow('missing'), /not found/);
    await assert.rejects(() => ctrl.automationRunWorkflow('missing'), /not found/);
    await assert.rejects(() => ctrl.automationToggleSchedule('missing', true), /not found/);

    const del = await ctrl.automationDeleteWorkflow('wf1');
    assert.equal(del.deleted, true);

    // When automationService is null
    const origAuto = orch.automationService;
    orch.automationService = /** @type {any} */ (null);
    await assert.rejects(() => ctrl.automationRotateWebhookSecret('wf1'), /not enabled/);
    await assert.rejects(() => ctrl.automationDeleteWebhookSecret('wf1'), /not enabled/);
    orch.automationService = origAuto;
  });

  it('exercises connector controller callbacks (OAuth, MCP, policy, webhooks, credentials)', async (t) => {
    const { orch, ctrl } = await createTestOrchestrator(t);
    const svc = orch.connectorService;

    svc.callTool = async (name, args) => /** @type {any} */ ({ ok: true, name, args });
    assert.equal((await ctrl.connectorTest('c1')).ok, true);

    // OAuth callback ok & fail
    svc.getOAuthManager = () =>
      /** @type {any} */ ({
        handleCallback: async (/** @type {any} */ params) =>
          params.ok ? { ok: true, connectionId: 'c1' } : { ok: false, error: 'bad state' },
        startAuthorization: () => ({ url: 'https://auth.example.com' }),
        disconnect: async () => {},
      });
    assert.equal((await ctrl.connectorOauthCallback({ ok: true })).connectionId, 'c1');
    await assert.rejects(() => ctrl.connectorOauthCallback({ ok: false }), /bad state/);

    // MCP federation refresh
    svc.getMcpFederation = () =>
      /** @type {any} */ ({
        refreshTools: async () => [{ upstreamName: 'ping' }],
        getStatus: () => [],
        disconnect: async () => {},
      });
    svc._syncProjectedMcpTools = () => {};
    const ref = await ctrl.refreshConnectorMcp('srv1');
    assert.equal(ref.toolCount, 1);

    // Policy dry run & playground
    svc.policyDryRun = (p) => /** @type {any} */ ({ allowed: true, p });
    svc.executePlaygroundRequest = async (p) => /** @type {any} */ ({ status: 200, p });
    assert.equal((await ctrl.connectorPolicyDryRun({ action: 'read' })).allowed, true);
    assert.equal((await ctrl.connectorPlayground({ url: 'https://example.com' })).status, 200);

    // Inbound webhook ack & replay
    svc.ackInboundWebhookEvent = (id) => (id === 'ev1' ? /** @type {any} */ ({ id, acked: true }) : null);
    svc.replayInboundWebhookEvent = (id) => (id === 'ev1' ? /** @type {any} */ ({ id, replayed: true }) : null);
    assert.equal((await ctrl.connectorAckWebhookEvent('ev1')).event.acked, true);
    assert.equal((await ctrl.connectorReplayWebhookEvent('ev1')).event.replayed, true);
    await assert.rejects(() => ctrl.connectorAckWebhookEvent('missing'), /not found/);
    await assert.rejects(() => ctrl.connectorReplayWebhookEvent('missing'), /not found/);

    // Credential profiles CRUD
    svc.upsertCredentialProfile = async (p) => /** @type {any} */ ({ id: 'cred1', ...p });
    svc.setCredentialProfileSecrets = async (id) => /** @type {any} */ ({ id, hasSecrets: true });
    svc.deleteCredentialProfile = async () => /** @type {any} */ (undefined);
    svc.createCredentialProfileFromConnection = async (connId, opts) =>
      /** @type {any} */ ({ connectionId: connId, ...opts });

    assert.equal((await ctrl.connectorUpsertCredential({ name: 'Main' })).credentialProfile.id, 'cred1');
    assert.equal((await ctrl.connectorSetCredentialSecrets('cred1', { k: 'v' })).credentialProfile.hasSecrets, true);
    assert.equal((await ctrl.connectorDeleteCredential('cred1')).deleted, true);
    const created = await ctrl.connectorCreateCredentialFromConnection({
      connectionId: 'c1',
      profileId: 'p1',
      profileName: 'P1',
      allowedTokenOrigins: ['https://api.example.com'],
    });
    assert.equal(created.connectionId, 'c1');
    assert.equal(created.id, 'p1');
    const createdAlt = await ctrl.connectorCreateCredentialFromConnection({
      connectionId: 'c2',
      id: 'p2',
      name: 'P2',
    });
    assert.equal(createdAlt.id, 'p2');
    assert.equal(createdAlt.name, 'P2');
  });

  it('exercises elevated access, worker task, folder presets/security, and snapshot revert', async (t) => {
    const { orch, tmpDir, ctrl } = await createTestOrchestrator(t);

    // setServiceElevated error branches
    await assert.rejects(
      () => ctrl.setServiceElevated('folder', true),
      (err) => /** @type {any} */ (err).statusCode === 400
    );
    await orch.settingsStore.update({ readOnlyMode: true });
    await assert.rejects(
      () => ctrl.setServiceElevated('desktop', true),
      (err) => /** @type {any} */ (err).statusCode === 409
    );
    await assert.rejects(
      () => ctrl.manageElevatedWorkerTask({ action: 'install' }),
      (err) => /** @type {any} */ (err).statusCode === 409
    );
    await orch.settingsStore.update({ readOnlyMode: false });

    // Stub elevatedHelper
    orch.elevatedHelper.enableForService = async (svcId) =>
      svcId === 'desktop'
        ? /** @type {any} */ ({ ok: true })
        : /** @type {any} */ ({ ok: false, errorKind: 'policy_blocked', error: 'blocked' });
    orch.elevatedHelper.disableForService = async () => /** @type {any} */ ({ ok: true });
    orch.elevatedHelper.installTask = async () => /** @type {any} */ ({ ok: true, installed: true });
    orch.elevatedHelper.uninstallTask = async () => /** @type {any} */ ({ ok: true, installed: false });

    const enDesk = await ctrl.setServiceElevated('desktop', true, { persistTask: true });
    assert.equal(enDesk.allowElevated, true);
    await assert.rejects(
      () => ctrl.setServiceElevated('terminal', true),
      (err) => /** @type {any} */ (err).statusCode === 409
    );
    const disDesk = await ctrl.setServiceElevated('desktop', false);
    assert.equal(disDesk.allowElevated, false);
    const disTerm = await ctrl.setServiceElevated('terminal', false);
    assert.equal(disTerm.allowElevated, false);

    assert.equal((await ctrl.manageElevatedWorkerTask({ action: 'install' })).action, 'install');
    assert.equal((await ctrl.manageElevatedWorkerTask({ action: 'uninstall' })).action, 'uninstall');
    await assert.rejects(
      () => ctrl.manageElevatedWorkerTask({ action: 'bogus' }),
      (err) => /** @type {any} */ (err).statusCode === 400
    );

    // Folder mount allow remote, security, presets
    const mountDir = path.join(tmpDir, 'ws-mount');
    await mkdir(mountDir, { recursive: true });
    await writeFile(path.join(mountDir, 'a.txt'), 'hello', 'utf8');
    await ctrl.addFolderMount(mountDir, false);
    const mountName = orch.folderService.mounts.listMounts()[0].name;

    const allowRem = await ctrl.setFolderMountAllowRemote(mountName, true);
    assert.equal(allowRem.mount.allowRemoteMcp, true);
    await assert.rejects(
      () => ctrl.setFolderMountAllowRemote('no-such-mount', true),
      (err) => /** @type {any} */ (err).statusCode === 404
    );

    await orch.settingsStore.update({ readOnlyMode: true });
    await assert.rejects(
      () => ctrl.updateFolderSecurity({ readOnly: false }),
      (err) => /** @type {any} */ (err).statusCode === 409
    );
    await assert.rejects(
      () => ctrl.runFolderPreset('missing'),
      (err) => /** @type {any} */ (err).statusCode === 403
    );
    await orch.settingsStore.update({ readOnlyMode: false });

    const sec = await ctrl.updateFolderSecurity({
      readOnly: false,
      secretGuardEnabled: true,
      shellEnabled: true,
      disabledTools: ['folder_delete'],
      enableOpenApi: true,
      semanticSearch: { enabled: false, embeddingsMode: 'none', embeddingModel: '', maxChunksPerFile: 50 },
    });
    assert.equal(sec.enableOpenApi, true);

    await assert.rejects(() => ctrl.updateFolderPresets([{ name: '', command: 'echo' }]), /cannot be empty/);
    await assert.rejects(() => ctrl.updateFolderPresets([{ name: 'p1', command: '' }]), /cannot be empty/);
    await assert.rejects(
      () =>
        ctrl.updateFolderPresets([
          { name: 'p1', command: 'echo' },
          { name: 'P1', command: 'echo' },
        ]),
      /Duplicate preset/
    );
    const updatedPresets = await ctrl.updateFolderPresets([
      { id: 'p_echo', name: 'Echo', command: 'echo', args: ['hi'], mount: mountName },
    ]);
    assert.equal(updatedPresets.presets.length, 1);

    await assert.rejects(
      () => ctrl.runFolderPreset('unknown-preset'),
      (err) => /** @type {any} */ (err).statusCode === 404
    );

    // Restrict preset to different mount -> 400
    const roDir = path.join(tmpDir, 'ro-mount');
    await mkdir(roDir, { recursive: true });
    await ctrl.addFolderMount(roDir, true);
    const roMountName = orch.folderService.mounts.listMounts().find((m) => m.readOnly)?.name;
    await assert.rejects(
      () => ctrl.runFolderPreset('p_echo', roMountName),
      (err) => /** @type {any} */ (err).statusCode === 403
    );

    // rebuildFolderIndex & revertFolderSnapshot error
    orch.folderService.callTool = async (name) => /** @type {any} */ ({ ok: true, name });
    assert.equal((await ctrl.rebuildFolderIndex(mountName)).ok, true);
    await assert.rejects(
      () => ctrl.revertFolderSnapshot('missing-snap'),
      (err) => /** @type {any} */ (err).statusCode === 404
    );
  });

  it('exercises MDM helpers, maintenanceManager callbacks, requestShutdown, and requestRestart', async (t) => {
    const { orch, ctrl } = await createTestOrchestrator(t);

    // MDM branches
    orch.mdmManager.getSnapshot = () =>
      /** @type {any} */ ({ installed: false, state: 'stopped', version: null, appBin: null });
    assert.equal((await ctrl.runMdmSelfCheck()).statusCode, 404);
    assert.equal((await ctrl.updateMdmHelpers({ isLoopback: false })).statusCode, 403);
    orch.mdmManager.getCliClient = () =>
      /** @type {any} */ ({
        updateHelpers: async () => ({ ok: true, updated: ['yt-dlp'] }),
      });
    assert.equal((await ctrl.updateMdmHelpers({ isLoopback: true })).statusCode, 200);
    orch.mdmManager.getCliClient = () =>
      /** @type {any} */ ({
        updateHelpers: async () => {
          throw new Error('helper boom');
        },
      });
    assert.equal((await ctrl.updateMdmHelpers({ isLoopback: true })).statusCode, 500);

    // restartMdmSidecar
    orch.mdmManager.restart = async () => {};
    assert.equal((await ctrl.restartMdmSidecar()).statusCode, 200);
    orch.mdmManager.restart = async () => {
      throw new Error('restart boom');
    };
    assert.equal((await ctrl.restartMdmSidecar()).statusCode, 400);

    // getMdmLogs
    orch.mdmManager.getLogs = () => [{ timestamp: '2026-01-01T00:00:00Z', stream: 'stdout', text: 'ready token=abc' }];
    const logs = await ctrl.getMdmLogs({ limit: 5 });
    assert.equal(logs.total, 1);

    // maintenanceManager callbacks
    const mm = /** @type {any} */ (orch.maintenanceManager);
    const mdmStat = mm._getMdmStatus();
    assert.equal(typeof mdmStat.installed, 'boolean');
    const meshStat = mm._getMeshAgentStatus();
    assert.equal(typeof meshStat.installed, 'boolean');
    const cfStat = mm._getCloudflaredStatus();
    assert.equal(typeof cfStat.installed, 'boolean');
    assert.equal((await mm._installMdm({ isLoopback: false })).statusCode, 403);
    assert.equal((await mm._updateMdmHelpers({ isLoopback: false })).statusCode, 403);
    assert.equal((await mm._installMeshAgent({ isLoopback: false })).statusCode, 403);
    orch.cloudflare.ensureBinary = async () => '/stub/cloudflared';
    assert.equal((await mm._installCloudflared({ force: false })).binaryPath, '/stub/cloudflared');
    assert.ok(ctrl.getMaintenanceStatus());

    // requestShutdown & requestRestart
    let shutdownCalls = 0;
    let restartCalls = 0;
    orch._onShutdown = () => {
      shutdownCalls += 1;
    };
    orch._onRestart = async () => {
      restartCalls += 1;
    };
    await ctrl.requestShutdown();
    assert.equal(shutdownCalls, 1);
    await ctrl.requestRestart();
    assert.equal(restartCalls, 1);
    assert.equal(shutdownCalls, 2);
    // Re-entry guard
    await ctrl.requestRestart();
    assert.equal(restartCalls, 1);
  });

  it('exercises addDownloadFromDashboard, actDownloadFromDashboard, controlDownloadQueueFromDashboard, and updateDownloadSettings', async (t) => {
    const { orch, tmpDir, ctrl } = await createTestOrchestrator(t);
    const dlDir = path.join(tmpDir, 'downloads');
    await mkdir(dlDir, { recursive: true });

    // updateDownloadSettings validation errors
    await assert.rejects(
      () => ctrl.updateDownloadSettings({ defaultDownloadDir: 'bad\npath' }),
      (err) => /** @type {any} */ (err).statusCode === 400
    );
    await assert.rejects(
      () => ctrl.updateDownloadSettings({ allowedDownloadDirs: ['bad\0entry'] }),
      (err) => /** @type {any} */ (err).statusCode === 400
    );

    // updateDownloadSettings enable/disable & runtime restart warning
    orch.downloadService.start = async () => {};
    orch.downloadService.stop = async () => {};
    orch.mdmManager.updateSettings = () => /** @type {any} */ ({ runtimeSettingsChanged: true });
    orch.mdmManager.restart = async () => {
      throw new Error('mdm restart warn');
    };
    const updWarn = await ctrl.updateDownloadSettings({
      enabled: true,
      autoStartSidecar: true,
      defaultDownloadDir: dlDir,
      allowedDownloadDirs: [dlDir],
      restartMdm: true,
    });
    assert.equal(updWarn.ok, true);
    assert.match(String(updWarn.warning || ''), /mdm restart warn/);

    await ctrl.updateDownloadSettings({ enabled: false, autoStartSidecar: false });

    // addDownloadFromDashboard readOnly, stopped, invalid URL, success
    orch.downloadService.readOnly = true;
    assert.equal((await ctrl.addDownloadFromDashboard({ url: 'https://example.com/a.zip' })).statusCode, 403);
    orch.downloadService.readOnly = false;

    orch.mdmManager.getSnapshot = () => /** @type {any} */ ({ installed: true, state: 'stopped' });
    assert.equal((await ctrl.addDownloadFromDashboard({ url: 'https://example.com/a.zip' })).statusCode, 503);

    await orch.settingsStore.update({
      services: /** @type {any} */ ({
        download: {
          ...orch.settingsStore.get().services.download,
          blockInternalUrls: false,
          allowedDownloadDirs: [dlDir],
          defaultDownloadDir: dlDir,
          minFreeDiskBytes: 1024,
        },
      }),
    });
    orch.mdmManager.getSnapshot = () => /** @type {any} */ ({ installed: true, state: 'running' });
    assert.equal((await ctrl.addDownloadFromDashboard({ url: 'not-a-url' })).statusCode, 400);

    orch.mdmManager.getIpcClient = () =>
      /** @type {any} */ ({
        list: async () => ({ free: 50 * 1024 * 1024 * 1024, items: [] }),
        add: async (/** @type {any} */ args) => ({ id: 1, ...args }),
        act: async (/** @type {any} */ action, /** @type {any} */ ids) => ({ ok: true, action, ids }),
        queueControl: async (/** @type {any} */ action, /** @type {any} */ queue) => ({ ok: true, action, queue }),
      });

    // Invalid dir / filename / success
    assert.equal(
      (await ctrl.addDownloadFromDashboard({ url: 'https://example.com/file.zip', dir: '/etc', name: 'a.zip' }))
        .statusCode,
      400
    );
    assert.equal(
      (await ctrl.addDownloadFromDashboard({ url: 'https://example.com/file.zip', dir: dlDir, name: '../evil.zip' }))
        .statusCode,
      400
    );
    assert.equal(
      (
        await ctrl.addDownloadFromDashboard({
          url: 'https://example.com/file.zip',
          dir: dlDir,
          name: 'ok.zip',
          category: 'gen',
          queue: 'main',
          later: true,
        })
      ).statusCode,
      200
    );

    // actDownloadFromDashboard branches
    assert.equal((await ctrl.actDownloadFromDashboard({ action: 'bogus', ids: [1] })).statusCode, 400);
    assert.equal((await ctrl.actDownloadFromDashboard({ action: 'pause', ids: [] })).statusCode, 400);
    orch.downloadService.readOnly = true;
    assert.equal((await ctrl.actDownloadFromDashboard({ action: 'start', ids: [1] })).statusCode, 403);
    orch.downloadService.readOnly = false;
    assert.equal((await ctrl.actDownloadFromDashboard({ action: 'start', ids: [1] })).statusCode, 200);
    orch.mdmManager.getIpcClient = () =>
      /** @type {any} */ ({
        act: async () => {
          throw Object.assign(new Error('bad arg'), { code: 'invalid_argument' });
        },
        queueControl: async () => {
          throw Object.assign(new Error('ipc down'), { code: 'io_error' });
        },
      });
    assert.equal((await ctrl.actDownloadFromDashboard({ action: 'pause', ids: [1] })).statusCode, 400);

    // controlDownloadQueueFromDashboard branches
    assert.equal((await ctrl.controlDownloadQueueFromDashboard({ action: 'bogus' })).statusCode, 400);
    orch.downloadService.readOnly = true;
    assert.equal((await ctrl.controlDownloadQueueFromDashboard({ action: 'start_queue' })).statusCode, 403);
    orch.downloadService.readOnly = false;
    assert.equal(
      (await ctrl.controlDownloadQueueFromDashboard({ action: 'start_queue', queue: 'main' })).statusCode,
      502
    );
    orch.mdmManager.getSnapshot = () => /** @type {any} */ ({ installed: true, state: 'stopped' });
    assert.equal((await ctrl.actDownloadFromDashboard({ action: 'pause', ids: [1] })).statusCode, 503);
    assert.equal((await ctrl.controlDownloadQueueFromDashboard({ action: 'stop_queue' })).statusCode, 503);
  });

  it('exercises setServiceEnabled rollback, restartService full, restartAllServices, and setServiceTrayEnabled', async (t) => {
    const { orch, ctrl } = await createTestOrchestrator(t);

    // setServiceEnabled rollback on error
    const origStart = orch.downloadService.start.bind(orch.downloadService);
    orch.downloadService.enabled = false;
    orch.downloadService.start = async () => {
      throw new Error('start failed');
    };
    orch.mdmManager.getSnapshot = () => /** @type {any} */ ({ installed: false, state: 'stopped' });
    await assert.rejects(() => ctrl.setServiceEnabled('download', true), /start failed/);
    assert.equal(orch.downloadService.enabled, false);
    orch.downloadService.start = origStart;

    // restartService full & restartAllServices
    for (const svc of orch.registry.list()) {
      svc.fullRestart = async () => {};
      svc.quickRestart = async () => {};
    }
    const rsFull = await ctrl.restartService('folder', 'full');
    assert.equal(rsFull.mode, 'full');
    const raQuick = await ctrl.restartAllServices('quick');
    assert.equal(raQuick.mode, 'quick');
    const raFull = await ctrl.restartAllServices('full');
    assert.equal(raFull.mode, 'full');

    // installing 409 guard
    orch.mdmManager.getSnapshot = () => /** @type {any} */ ({ installed: false, state: 'installing' });
    await assert.rejects(
      () => ctrl.restartAllServices('full'),
      (err) => /** @type {any} */ (err).statusCode === 409
    );
    orch.mdmManager.getSnapshot = () => /** @type {any} */ ({ installed: false, state: 'stopped' });

    // setServiceTrayEnabled across all 6 services
    orch.trayManager.setServiceTrayEnabled = async () => /** @type {any} */ (undefined);
    for (const id of ['browser', 'folder', 'terminal', 'desktop', 'download', 'connector']) {
      const res = await ctrl.setServiceTrayEnabled(id, false);
      assert.equal(res.id, id);
    }
    await assert.rejects(
      () => ctrl.setServiceTrayEnabled('unknown-svc', true),
      (err) => /** @type {any} */ (err).statusCode === 404
    );
  });
});
