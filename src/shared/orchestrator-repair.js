// @ts-check
import { restoreTunnelWithRenewal } from './self-repair.js';
import {
  SELF_REPAIR_SERVICE_IDS,
  SERVICE_LABELS,
  runServiceSelfRepair as runServiceSelfRepairImpl,
} from './service-self-repair.js';

/** @typedef {import('./orchestrator.js').LocalBrowserMcpOrchestrator} LocalBrowserMcpOrchestrator */

/**
 * Runs deep diagnostics and auto-repair for a single service (`browser`, `folder`, `terminal`,
 * `desktop`, `download`, `connector`, or `db`).
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {string} serviceId
 * @param {{ isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean, _skipDiagnosticsUpdate?: boolean, _skipAudit?: boolean }} [opts]
 * @returns {Promise<import('./self-repair.js').ServiceSelfRepairResult>}
 */
export async function runServiceSelfRepair(orch, serviceId, opts = {}) {
  const startedAt = Date.now();
  const isLoopback = opts.isLoopback !== false;
  const clientIp = typeof opts.clientIp === 'string' && opts.clientIp ? opts.clientIp : '127.0.0.1';
  const label = SERVICE_LABELS[serviceId] ?? serviceId;

  if (!SELF_REPAIR_SERVICE_IDS.includes(/** @type {any} */ (serviceId))) {
    return {
      serviceId,
      label,
      ok: false,
      statusCode: 400,
      summary: `Unknown service "${serviceId}".`,
      checks: [
        {
          id: 'service_id',
          label: 'Service ID',
          status: 'failed',
          detail: `Unsupported service "${serviceId}". Expected one of: ${SELF_REPAIR_SERVICE_IDS.join(', ')}.`,
        },
      ],
      fixedCount: 0,
      remainingCount: 1,
    };
  }

  if (!isLoopback) {
    return {
      serviceId,
      label,
      ok: false,
      statusCode: 403,
      summary: `Loopback access required for ${label} self-repair.`,
      checks: [
        {
          id: 'loopback',
          label: 'Loopback Access',
          status: 'failed',
          detail: 'Service self-repair is restricted to same-machine loopback access.',
        },
      ],
      fixedCount: 0,
      remainingCount: 1,
    };
  }

  if (serviceId === 'desktop' && orch._desktopOpPromise) {
    return {
      serviceId,
      label,
      ok: false,
      statusCode: 409,
      summary: 'Another Remote Desktop operation is already in progress. Please wait and retry.',
      checks: [
        {
          id: 'desktop_mutex',
          label: 'Operation Lock',
          status: 'action_required',
          detail: 'Another Remote Desktop operation is already in progress.',
        },
      ],
      fixedCount: 0,
      remainingCount: 1,
    };
  }

  if (
    serviceId === 'download' &&
    (orch._downloadOpPromise || orch._mdmInstallPromise || orch.mdmManager?.getSnapshot?.().state === 'installing')
  ) {
    return {
      serviceId,
      label,
      ok: false,
      statusCode: 409,
      summary: 'Another Local Download operation is already in progress. Please wait and retry.',
      checks: [
        {
          id: 'download_mutex',
          label: 'Operation Lock',
          status: 'action_required',
          detail: 'Another Local Download or MDM sidecar operation is already in progress.',
        },
      ],
      fixedCount: 0,
      remainingCount: 1,
    };
  }

  const loadedSettings = orch.settingsStore.get();
  /** @type {Record<string, any>} */
  const serviceMap = {
    browser: orch.browserService,
    folder: orch.folderService,
    terminal: orch.terminalService,
    desktop: orch.desktopService,
    download: orch.downloadService,
    connector: orch.connectorService,
    db: orch.dbService,
    automation: orch.automationService,
    ssh: orch.sshService,
  };

  const runOp = async () => {
    /** @type {import('./service-self-repair.js').ServiceSelfRepairContext} */
    const ctx = {
      service: serviceMap[serviceId],
      browserService: orch.browserService,
      folderService: orch.folderService,
      terminalService: orch.terminalService,
      desktopService: orch.desktopService,
      downloadService: orch.downloadService,
      connectorService: orch.connectorService,
      dbService: orch.dbService,
      automationService: orch.automationService,
      sshService: orch.sshService,
      playwright: orch.playwright,
      playwrightManager: orch.playwright,
      playwrightPort: orch.playwright.options?.port || orch.config.playwrightPort,
      meshcentral: orch.meshcentral,
      meshcentralManager: orch.meshcentral,
      meshcentralClient: orch.desktopService?.meshctrl,
      meshcentralPaths: orch.meshcentral?.getPaths?.(),
      mdm: orch.mdmManager,
      mdmManager: orch.mdmManager,
      mounts: orch.folderService?.mounts,
      dataDir: orch.config.dataDir,
      downloadDir: loadedSettings.services.download.defaultDownloadDir || undefined,
      settings:
        serviceId === 'desktop'
          ? loadedSettings.services.desktop.meshcentral
          : serviceId === 'download'
            ? loadedSettings.services.download
            : serviceId === 'browser'
              ? loadedSettings
              : loadedSettings.services[/** @type {keyof typeof loadedSettings.services} */ (serviceId)],
      doctorOpts: {
        dashboardPort: orch.dashboard.getPort() || orch.config.dashboardPort,
        tailscaleBin: orch.config.tailscaleBin,
      },
      onSwitchPlaywrightPort: async (nextPort) => {
        orch.config.playwrightPort = nextPort;
        if (orch.playwright.options) {
          orch.playwright.options.port = nextPort;
        }
        orch.proxy.upstreamPort = nextPort;
        if (orch._startedAt && !orch._stopping) {
          await orch._writeStateFile().catch(() => {});
        }
        orch._log(
          `[self-repair] Switched Playwright MCP port to ${nextPort} (in-memory for this daemon session only).`
        );
      },
      onSwitchMeshCentralPort: async (nextPort) => {
        const prevPort = orch.settingsStore.get().services.desktop.meshcentral.port;
        const updated = await orch.settingsStore.update({
          services: /** @type {any} */ ({
            desktop: {
              meshcentral: { port: nextPort },
            },
          }),
        });
        orch.meshcentral.updateSettings(updated.services.desktop.meshcentral);
        try {
          const { syncMeshCentralConfigFile } = await import('../../scripts/setup-meshcentral.mjs');
          await syncMeshCentralConfigFile(orch.meshcentral.getPaths(), updated.services.desktop.meshcentral);
        } catch (err) {
          const rolled = await orch.settingsStore
            .update({
              services: /** @type {any} */ ({
                desktop: {
                  meshcentral: { port: prevPort },
                },
              }),
            })
            .catch(() => null);
          if (rolled) {
            orch.meshcentral.updateSettings(rolled.services.desktop.meshcentral);
          }
          throw err;
        }
        orch._log(`[self-repair] Switched MeshCentral port to ${nextPort}.`);
      },
    };

    return runServiceSelfRepairImpl(serviceId, ctx, {
      isLoopback: Boolean(isLoopback),
      clientIp,
      forceKillPortConflict: Boolean(opts.forceKillPortConflict),
      switchPort: Boolean(opts.switchPort),
    });
  };

  /** @type {import('./self-repair.js').ServiceSelfRepairResult} */
  let result;
  if (serviceId === 'desktop') {
    const op = runOp();
    orch._desktopOpPromise = op;
    try {
      result = await op;
    } finally {
      if (orch._desktopOpPromise === op) orch._desktopOpPromise = null;
    }
  } else if (serviceId === 'download') {
    const op = runOp();
    orch._downloadOpPromise = op;
    try {
      result = await op;
    } finally {
      if (orch._downloadOpPromise === op) orch._downloadOpPromise = null;
    }
  } else {
    result = await runOp();
  }

  if (!opts._skipDiagnosticsUpdate) {
    const component = `service:${serviceId}`;
    const kept = orch._startupDiagnostics.filter((d) => d.component !== component);
    const timestamp = new Date().toISOString();
    if (!result.ok) {
      kept.push({
        component,
        severity: 'degraded',
        message: result.summary,
        repairAction:
          result.checks
            .filter((c) => c.status === 'failed' || c.status === 'action_required')
            .map((c) => c.detail)
            .join(' ') || undefined,
        timestamp,
      });
    } else if (result.fixedCount > 0) {
      kept.push({
        component,
        severity: 'repaired',
        message: result.summary,
        repairAction:
          result.checks
            .filter((c) => c.status === 'fixed')
            .map((c) => c.actionTaken || c.detail)
            .join(' ') || undefined,
        timestamp,
      });
    }
    orch._startupDiagnostics = kept;
    if (orch._startedAt && !orch._stopping) {
      await orch._writeStateFile().catch(() => {});
    }
  }

  if (!opts._skipAudit) {
    orch.auditLog.record(
      {
        clientIp,
        httpMethod: 'POST',
        transport: 'dashboard',
        path: `/api/services/${serviceId}/self-repair`,
        rpcMethod: null,
        toolName: 'service_self_repair',
        argsSummary: serviceId,
        statusCode: result.statusCode ?? 200,
        durationMs: Date.now() - startedAt,
        outcome: result.ok ? 'allowed' : 'error',
        note: result.summary,
      },
      orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
    );
  }

  if (serviceId === 'db' && orch.dbService) {
    orch.dashboard?.broadcastEvent('db_status', orch.dbService.getStatus());
  } else if (serviceId === 'desktop' && orch.meshcentral) {
    orch.dashboard?.broadcastEvent('meshcentral_status', orch.meshcentral.getSnapshot());
  }
  orch._scheduleStateBroadcast();
  return result;
}

/**
 * Re-checks all enabled services (deep per-service self-repair across all 7 services),
 * renews any inactive/unhealthy enabled public tunnel, and checks core gateway/proxy/LLM health.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {{ isLoopback?: boolean, clientIp?: string, forceKillPortConflict?: boolean, switchPort?: boolean, serviceId?: string }} [opts]
 * @returns {Promise<{ ok: boolean, statusCode?: number, repaired: import('./self-repair.js').DiagnosticEntry[], degraded: import('./self-repair.js').DiagnosticEntry[], diagnostics: import('./self-repair.js').DiagnosticEntry[], services: import('./self-repair.js').ServiceSelfRepairResult[], checks: import('./self-repair.js').SelfRepairCheck[], portConflicts: import('./self-repair.js').PortConflictInfo[], fixedCount: number, remainingCount: number, summary: string }>}
 */
export async function runSelfRepair(orch, opts = {}) {
  const startedAt = Date.now();
  const isLoopback = opts.isLoopback !== false;
  const clientIp = typeof opts.clientIp === 'string' && opts.clientIp ? opts.clientIp : '127.0.0.1';

  if (!isLoopback) {
    return {
      ok: false,
      statusCode: 403,
      repaired: [],
      degraded: [],
      diagnostics: [...orch._startupDiagnostics],
      services: [],
      checks: [
        {
          id: 'loopback',
          label: 'Loopback Access',
          status: 'failed',
          detail: 'Self-repair is restricted to same-machine loopback access.',
        },
      ],
      portConflicts: [],
      fixedCount: 0,
      remainingCount: 1,
      summary: 'Loopback access required for self-repair.',
    };
  }

  const loadedSettings = orch.settingsStore.get();
  /** @type {import('./self-repair.js').DiagnosticEntry[]} */
  const repaired = [];
  /** @type {import('./self-repair.js').DiagnosticEntry[]} */
  const degraded = [];
  /** @type {import('./self-repair.js').ServiceSelfRepairResult[]} */
  const services = [];
  /** @type {import('./self-repair.js').SelfRepairCheck[]} */
  const checks = [];
  /** @type {import('./self-repair.js').PortConflictInfo[]} */
  const portConflicts = [];
  const preservedWarnings = orch._startupDiagnostics.filter((d) => d.severity === 'warning');

  const targetIds =
    typeof opts.serviceId === 'string' && SELF_REPAIR_SERVICE_IDS.includes(/** @type {any} */ (opts.serviceId))
      ? [opts.serviceId]
      : SELF_REPAIR_SERVICE_IDS.filter(
          (id) => loadedSettings.services[/** @type {keyof typeof loadedSettings.services} */ (id)]?.enabled
        );

  const forwardPortFlags = Boolean(opts.serviceId) || targetIds.length === 1;
  for (const id of targetIds) {
    const label = SERVICE_LABELS[id] ?? id;
    /** @type {import('./self-repair.js').ServiceSelfRepairResult} */
    let svcRes;
    try {
      svcRes = await orch.runServiceSelfRepair(id, {
        isLoopback,
        clientIp,
        forceKillPortConflict: forwardPortFlags && Boolean(opts.forceKillPortConflict),
        switchPort: forwardPortFlags && Boolean(opts.switchPort),
        _skipDiagnosticsUpdate: true,
        _skipAudit: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      svcRes = {
        serviceId: id,
        label,
        ok: false,
        summary: `${label} self-repair threw an error: ${msg}`,
        checks: [{ id: `${id}_error`, label: `${label} Self-Repair`, status: 'failed', detail: msg }],
        fixedCount: 0,
        remainingCount: 1,
      };
    }
    services.push(svcRes);
    if (svcRes.portConflict) {
      portConflicts.push(svcRes.portConflict);
    }
    const timestamp = new Date().toISOString();
    if (svcRes.fixedCount > 0) {
      repaired.push({
        component: `service:${id}`,
        severity: 'repaired',
        message: svcRes.summary,
        repairAction:
          svcRes.checks
            .filter((c) => c.status === 'fixed')
            .map((c) => c.actionTaken || c.detail)
            .join(' ') || undefined,
        timestamp,
      });
    }
    if (!svcRes.ok) {
      degraded.push({
        component: `service:${id}`,
        severity: 'degraded',
        message: svcRes.summary,
        repairAction:
          svcRes.checks
            .filter((c) => c.status === 'failed' || c.status === 'action_required')
            .map((c) => c.detail)
            .join(' ') || undefined,
        timestamp,
      });
    }
  }

  if (loadedSettings.funnelEnabled && loadedSettings.tunnelProvider !== 'none') {
    const prov = loadedSettings.tunnelProvider || 'tailscale';
    const curTunnel = orch.tunnelManager.getStatus();
    const healthState = /** @type {{ state?: string } | null} */ (curTunnel.details?.health ?? null)?.state;
    const needsTunnelRepair = !curTunnel.active || healthState === 'unhealthy' || healthState === 'failed';
    if (needsTunnelRepair) {
      const tunnelRes = await restoreTunnelWithRenewal({
        provider: prov,
        tunnelManager: orch.tunnelManager,
        tailscale: orch.tailscale,
        cloudflare: orch.cloudflare,
        options: {
          cloudflareToken: loadedSettings.tunnelSecrets.cloudflareToken,
          cloudflareHostname: loadedSettings.cloudflareHostname || null,
        },
        log: orch._log,
      });
      orch._funnelOwned = prov === 'tailscale' && Boolean(tunnelRes.snapshot?.active);
      if (tunnelRes.ok) {
        const entry = tunnelRes.diagnostic ?? {
          component: `tunnel:${prov}`,
          severity: 'repaired',
          message: `Public tunnel (${prov}) restored.`,
          repairAction: `Re-enabled ${prov} tunnel.`,
          timestamp: new Date().toISOString(),
        };
        repaired.push(entry);
        checks.push({
          id: `tunnel:${prov}`,
          label: `Public Tunnel (${prov})`,
          status: 'fixed',
          detail: entry.message,
          actionTaken: entry.repairAction,
        });
      } else {
        const entry = tunnelRes.diagnostic ?? {
          component: `tunnel:${prov}`,
          severity: 'degraded',
          message: `Public tunnel (${prov}) could not be restored.`,
          timestamp: new Date().toISOString(),
        };
        degraded.push(entry);
        checks.push({
          id: `tunnel:${prov}`,
          label: `Public Tunnel (${prov})`,
          status: 'failed',
          detail: entry.message,
        });
      }
    } else {
      checks.push({
        id: `tunnel:${prov}`,
        label: `Public Tunnel (${prov})`,
        status: 'ok',
        detail: curTunnel.publicBaseUrl ? `Active at ${curTunnel.publicBaseUrl}.` : `Active (${prov}).`,
      });
    }
  }

  // Core runtime checks: Gateway, Auth Proxy, and Task Agent LLM router.
  const gwPort = orch.gateway.port || 0;
  const gwRunning = Boolean(orch.gateway._server?.listening);
  checks.push({
    id: 'core:gateway',
    label: 'MCP Gateway',
    status: gwRunning ? 'ok' : 'failed',
    detail: gwRunning ? `Listening on 127.0.0.1:${gwPort}.` : 'Gateway HTTP server is not listening.',
  });

  const proxyStats = orch.proxy.getStats();
  checks.push({
    id: 'core:proxy',
    label: 'Browser Auth Proxy',
    status: proxyStats.running ? 'ok' : 'warn',
    detail: proxyStats.running
      ? `Listening on 127.0.0.1:${proxyStats.port} (upstream ${proxyStats.upstreamPort}).`
      : 'Internal Auth Proxy server is not running.',
  });

  try {
    const probe = await orch.llmRouter.probeAll({ force: false });
    checks.push({
      id: 'core:llm_router',
      label: 'Task Agent LLM Router',
      status: probe?.available ? 'ok' : 'warn',
      detail: probe?.available
        ? `Available (${probe.activeProvider ?? 'configured'}).`
        : 'No active LLM provider available (Task Agent features optional).',
    });
  } catch (err) {
    checks.push({
      id: 'core:llm_router',
      label: 'Task Agent LLM Router',
      status: 'warn',
      detail: `Probe failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const coreFixed = checks.filter((c) => c.status === 'fixed').length;
  const coreRemaining = checks.filter((c) => c.status === 'failed' || c.status === 'action_required').length;
  const fixedCount = services.reduce((sum, s) => sum + s.fixedCount, 0) + coreFixed;
  const remainingCount = services.reduce((sum, s) => sum + s.remainingCount, 0) + coreRemaining;
  const ok = degraded.length === 0 && remainingCount === 0;
  const summary = `Checked ${services.length} service${services.length === 1 ? '' : 's'}: ${fixedCount} fixed, ${remainingCount} remaining issue${remainingCount === 1 ? '' : 's'}.`;

  if (opts.serviceId) {
    const touchedComponents = new Set([
      `service:${opts.serviceId}`,
      ...repaired.map((d) => d.component),
      ...degraded.map((d) => d.component),
    ]);
    const kept = orch._startupDiagnostics.filter((d) => !touchedComponents.has(d.component));
    orch._startupDiagnostics = [...kept, ...repaired, ...degraded];
  } else {
    orch._startupDiagnostics = [...preservedWarnings, ...repaired, ...degraded];
  }
  orch.auditLog.record(
    {
      clientIp,
      httpMethod: 'POST',
      transport: 'dashboard',
      path: '/api/self-repair',
      rpcMethod: null,
      toolName: 'self_repair',
      argsSummary: opts.serviceId || `${services.length} services`,
      statusCode: 200,
      durationMs: Date.now() - startedAt,
      outcome: ok ? 'allowed' : 'error',
      note: summary,
    },
    orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
  );
  if (orch._startedAt && !orch._stopping) {
    await orch._writeStateFile().catch(() => {});
  }
  orch._scheduleStateBroadcast();
  return {
    ok,
    repaired,
    degraded,
    diagnostics: [...orch._startupDiagnostics],
    services,
    checks,
    portConflicts,
    fixedCount,
    remainingCount,
    summary,
  };
}
