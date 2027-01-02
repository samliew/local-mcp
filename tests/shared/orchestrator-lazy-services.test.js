// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

describe('LocalBrowserMcpOrchestrator lazy service loading & hot-enable', () => {
  it('does not load disabled services on startup and hot-loads when toggled ON', async (t) => {
    const tmpDir = await createTempDir('lmcp-orch-lazy-');
    const [playwrightPort, proxyPort, dashboardPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
    const config = parseConfig(
      [
        'start',
        '--no-tray',
        '--no-notify',
        '--no-funnel',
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

    const orch = new LocalBrowserMcpOrchestrator({ config, log: () => {} });
    await orch.settingsStore.update({
      services: /** @type {any} */ ({
        browser: { enabled: false },
        folder: { enabled: false },
        terminal: { enabled: false },
        desktop: { enabled: false },
        download: { enabled: false },
        connector: { enabled: false },
        db: { enabled: false },
        ssh: { enabled: false },
        automation: { enabled: false },
      }),
    });

    t.after(async () => {
      await orch.stop().catch(() => {});
      orch.auditLog?.close?.();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    });

    await orch.start();

    // (a) Disabled services must NOT be instantiated or registered at startup.
    assert.equal(orch.registry.list().length, 0);
    assert.equal(orch.terminalService, null);
    assert.equal(orch.sshService, null);
    assert.equal(orch.folderService, null);
    assert.equal(orch.dbService, null);
    assert.equal(orch.connectorService, null);
    assert.equal(orch.desktopService, null);
    assert.equal(orch.downloadService, null);
    assert.equal(orch.automationService, null);
    assert.equal(orch.agentsService, null);
    assert.equal(orch.browserService, null);

    // Status snapshot still lists all 10 catalog services as stopped & disabled.
    const statusesBefore = orch._getServiceStatuses();
    assert.equal(statusesBefore.length, 10);
    const sshStatusBefore = statusesBefore.find((s) => s.id === 'ssh');
    assert.ok(sshStatusBefore);
    assert.equal(sshStatusBefore.enabled, false);
    assert.equal(sshStatusBefore.state, 'stopped');
    const agentsStatusBefore = statusesBefore.find((s) => s.id === 'agents');
    assert.ok(agentsStatusBefore);
    assert.equal(agentsStatusBefore.enabled, false);
    assert.equal(agentsStatusBefore.state, 'stopped');

    // (b) Toggling a disabled service ON hot-loads, registers, and starts it without restart.
    const ctrl = /** @type {any} */ (orch.dashboard)._controller;
    const toggleRes = await ctrl.setServiceEnabled('terminal', true);
    assert.equal(toggleRes.id, 'terminal');
    assert.equal(toggleRes.enabled, true);
    const termSvc = orch.registry.get('terminal');
    assert.ok(termSvc, 'Expected terminal service to be registered');
    assert.ok(orch.terminalService, 'Expected terminalService to be lazily instantiated');
    assert.equal(termSvc.getStatus().enabled, true);
    assert.equal(termSvc.getStatus().state, 'running');
    assert.equal(orch.registry.list().length, 1);

    // H4: maintenanceManager status callbacks do not throw when mdmManager/meshcentral are null
    const maintStatus = await orch.maintenanceManager.getStatus();
    assert.ok(maintStatus && Array.isArray(maintStatus.targets));
    const mdmTarget = maintStatus.targets.find((tgt) => tgt.id === 'mdm');
    const meshTarget = maintStatus.targets.find((tgt) => tgt.id === 'meshagent');
    assert.equal(mdmTarget?.installed, false);
    assert.equal(mdmTarget?.detail, 'Not installed');
    assert.equal(meshTarget?.installed, false);
    assert.equal(meshTarget?.detail, 'Remote Desktop disabled');

    // UI-H3: getAgentsDashboardState populates settings, setupDismissed, collapsedSections, audit, telemetry, urls.openApiUrl
    const agentsState = await ctrl.getAgentsDashboardState();
    assert.ok(agentsState.settings && typeof agentsState.settings === 'object');
    assert.equal(typeof agentsState.setupDismissed, 'boolean');
    assert.ok(agentsState.collapsedSections && typeof agentsState.collapsedSections === 'object');
    assert.ok(Array.isArray(agentsState.audit));
    assert.ok(agentsState.telemetry && typeof agentsState.telemetry === 'object');
    assert.match(String(agentsState.urls?.openApiUrl ?? ''), /\/agents\/openapi\.json/);

    // H11: state.json persists funnelHttpsPort and funnelPath
    const { readFile } = await import('node:fs/promises');
    const stateRaw = JSON.parse(await readFile(config.stateFile, 'utf8'));
    assert.equal(stateRaw.funnelHttpsPort, orch.tailscale.httpsPort);
    assert.equal(stateRaw.funnelPath, orch.tailscale.funnelPath);

    // H3: setServiceEnabled rejects unknown service IDs cleanly
    await assert.rejects(() => ctrl.setServiceEnabled('not-a-service', true), /Unknown service/);

    // H5: runServiceSelfRepair does not throw when desktop/download/folder/db managers are still null
    const repairRes = await orch.runServiceSelfRepair('download', { isLoopback: true });
    assert.equal(repairRes.serviceId, 'download');
  });
});
