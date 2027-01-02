// @ts-check
import path from 'node:path';
import { SERVICE_CATALOG, SERVICE_IDS } from './service-catalog.js';
import { resolveTaskAgentSettings } from './settings-store.js';

/** @typedef {import('./orchestrator.js').LocalBrowserMcpOrchestrator} LocalBrowserMcpOrchestrator */
/** @typedef {import('../local-desktop/meshcentral-manager.js').MeshCentralManager} MeshCentralManager */
/** @typedef {import('../local-download/mdm-manager.js').MdmManager} MdmManager */

/**
 * Returns status objects for all catalog services, substituting lightweight
 * stopped placeholders for disabled services that have not been lazily loaded yet.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @returns {Array<import('./service-plugin.js').ServiceHealthStatus>}
 */
export function getServiceStatuses(orch) {
  const servicesCfg = /** @type {Record<string, any>} */ (orch.settingsStore.getReadOnly().services ?? {});
  return SERVICE_CATALOG.map((meta) => {
    const registered = orch.registry.get(meta.id);
    if (registered) {
      return registered.getStatus();
    }
    const cfg = servicesCfg[meta.id] ?? {};
    return {
      id: meta.id,
      name: meta.label,
      enabled: Boolean(cfg.enabled),
      state: 'stopped',
      port: null,
      routePrefix: meta.mcpPath,
      dashboardPath: meta.route,
      trayEnabled: Boolean(cfg.trayEnabled),
      lastError: null,
      totalRequests: 0,
      activeSessions: 0,
    };
  });
}

/**
 * Attaches state/restart event listeners to a MeshCentral manager instance.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {MeshCentralManager} mgr
 */
export function bindMeshCentralListeners(orch, mgr) {
  mgr.on('state', (/** @type {unknown} */ snapshot) => {
    orch.dashboard?.broadcastEvent('meshcentral_status', snapshot ?? mgr.getSnapshot());
    orch._scheduleStateBroadcast();
    if (orch._startedAt && !orch._stopping) {
      void orch._writeStateFile().catch(() => {});
    }
  });
  mgr.on('restarting', (/** @type {{ attempt: number, delayMs: number }} */ info) => {
    orch.notifier.notify('mc_restart', 'MeshCentral Crashed', `Auto-restarting (attempt #${info.attempt})...`);
  });
}

/**
 * Attaches state/restart event listeners to an MDM manager instance.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {MdmManager} mgr
 */
export function bindMdmListeners(orch, mgr) {
  mgr.on('state', () => {
    orch._syncTray();
    orch._scheduleStateBroadcast();
    if (orch._startedAt && !orch._stopping) {
      void orch._writeStateFile().catch(() => {});
    }
  });
  mgr.on('restarting', (/** @type {{ attempt: number, delayMs: number }} */ info) => {
    orch.notifier.notify('mdm_restart', 'Download Sidecar Crashed', `Auto-restarting (attempt #${info.attempt})...`);
  });
}

/**
 * Lazily imports and constructs the MeshCentral manager if not already created.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @returns {Promise<MeshCentralManager>}
 */
export async function ensureMeshCentralManager(orch) {
  if (orch.meshcentral) {
    return orch.meshcentral;
  }
  if (!orch._meshcentralLoadPromise) {
    orch._meshcentralLoadPromise = (async () => {
      const s = orch.settingsStore.get();
      const { MeshCentralManager } = await import('../local-desktop/meshcentral-manager.js');
      const mgr =
        orch._meshcentralManagerOption ??
        new MeshCentralManager({
          baseDir: orch.config.meshcentralDir,
          settings: s.services.desktop.meshcentral,
          tailscaleBin: orch.config.tailscaleBin,
          log: (line) => orch._log(`[meshcentral] ${line}`),
        });
      orch._bindMeshCentralListeners(mgr);
      orch.meshcentral = mgr;
      return mgr;
    })().finally(() => {
      orch._meshcentralLoadPromise = null;
    });
  }
  return orch._meshcentralLoadPromise;
}

/**
 * Lazily imports and constructs the MDM manager if not already created.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @returns {Promise<MdmManager>}
 */
export async function ensureMdmManager(orch) {
  if (orch.mdmManager) {
    return orch.mdmManager;
  }
  if (!orch._mdmLoadPromise) {
    orch._mdmLoadPromise = (async () => {
      const s = orch.settingsStore.get();
      const { MdmManager } = await import('../local-download/mdm-manager.js');
      const mgr =
        orch._mdmManagerOption ??
        new MdmManager({
          binDir: orch.config.mdmBinDir,
          dataDir: path.join(orch.config.downloadDir, 'data'),
          settings: s.services.download,
          log: (line) => orch._log(`[download] ${line}`),
        });
      orch._bindMdmListeners(mgr);
      orch.mdmManager = mgr;
      return mgr;
    })().finally(() => {
      orch._mdmLoadPromise = null;
    });
  }
  return orch._mdmLoadPromise;
}

/**
 * Lazily imports, instantiates, and registers a single service plugin by ID.
 * Deduplicates concurrent loads via `_serviceLoadPromises`.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {import('./service-catalog.js').ServiceId} serviceId
 * @returns {Promise<import('./service-plugin.js').McpServicePlugin>}
 */
export async function ensureService(orch, serviceId) {
  const existing = orch.registry.get(serviceId);
  if (existing) {
    return existing;
  }
  const inflight = orch._serviceLoadPromises.get(serviceId);
  if (inflight) {
    return inflight;
  }
  const promise = orch._loadServiceInternal(serviceId).finally(() => {
    orch._serviceLoadPromises.delete(serviceId);
  });
  orch._serviceLoadPromises.set(serviceId, promise);
  return promise;
}

/**
 * Lazily loads all catalog services (used by test helpers or full inspection paths).
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @returns {Promise<void>}
 */
export async function ensureAllServices(orch) {
  for (const id of SERVICE_IDS) {
    await orch.ensureService(id);
  }
}

/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {import('./service-catalog.js').ServiceId} serviceId
 * @returns {Promise<import('./service-plugin.js').McpServicePlugin>}
 */
export async function loadServiceInternal(orch, serviceId) {
  const s = orch.settingsStore.get();
  /** @type {import('./service-plugin.js').McpServicePlugin} */
  let svc;

  switch (serviceId) {
    case 'browser': {
      const { LocalBrowserService } = await import('../local-browser/service.js');
      const inst = new LocalBrowserService({
        playwright: orch.playwright,
        proxy: orch.proxy,
        getActiveToken: () => (orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : ''),
        enabled: s.services.browser.enabled,
        trayEnabled: s.services.browser.trayEnabled,
        isReadOnly: () =>
          Boolean(
            orch.settingsStore.getReadOnly().services?.browser?.readOnly ||
            orch.settingsStore.getReadOnly().readOnlyMode
          ),
        onQuickRestart: () => {
          orch.rateLimiter.clearAll();
          orch.approvalQueue.rejectAll('Service quick restart.');
        },
        onFullRestart: () => orch.playwright.restart(),
      });
      orch.browserService = inst;
      svc = inst;
      break;
    }
    case 'folder': {
      const { LocalFolderService } = await import('../local-folder/service.js');
      const inst = new LocalFolderService({
        enabled: s.services.folder.enabled,
        trayEnabled: s.services.folder.trayEnabled,
        readOnly: s.services.folder.readOnly,
        secretGuardEnabled: s.services.folder.secretGuardEnabled,
        requireWriteApproval: Boolean(s.services.folder.requireWriteApproval),
        shellEnabled: s.services.folder.shellEnabled,
        approvalQueue: orch.approvalQueue,
        approvalTimeoutMs: s.approvalTimeoutMs,
        disabledTools: s.services.folder.disabledTools,
        auditLog: orch.auditLog,
        llmRouter: orch.llmRouter,
        getTaskAgentSettings: () => resolveTaskAgentSettings(orch.settingsStore.getReadOnly(), 'folder'),
        getSemanticSearchSettings: () =>
          orch.settingsStore.getReadOnly().services.folder.semanticSearch ?? {
            enabled: true,
            embeddingsMode: 'none',
            embeddingModel: '',
            maxChunksPerFile: 200,
          },
        semanticIndexCacheDir: path.join(orch.config.dataDir, 'cache', 'folder-index'),
        snapshotDbPath: path.join(orch.config.dataDir, 'folder-snapshots.db'),
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
        isEnforceRemoteTargetOptIn: () => orch.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
        addPreset: async (preset) => {
          if (!orch.folderService) return;
          orch.folderService.presets.push(preset);
          await orch._persistFolderSettings();
          orch._scheduleStateBroadcast();
        },
        onJobComplete: (job) => {
          const exitLabel = job.exitCode === 0 ? 'succeeded' : `exited with code ${job.exitCode ?? 'unknown'}`;
          orch.webhookNotifier.notify(
            'job_completed',
            `job_${job.id}`,
            `Background Job Finished (${job.mountName})`,
            `Job ${job.id} (${job.command.slice(0, 120)}) ${exitLabel}.`
          );
          orch._scheduleStateBroadcast();
        },
      });
      for (const m of s.services.folder.mounts ?? []) {
        try {
          inst.mounts.addMount(m.path, { readOnly: m.readOnly });
        } catch {
          // Skip missing/unavailable mount path on load.
        }
      }
      inst.presets = (s.services.folder.presets ?? []).map((p, idx) => ({
        id: `preset_${idx}_${p.name}`,
        name: p.name,
        command: p.command,
        args: p.args,
        ...(Array.isArray(p.steps) && p.steps.length > 1
          ? {
              steps: p.steps.map((st) => ({
                command: st.command,
                args: [...st.args],
                ...(st.label ? { label: st.label } : {}),
                ...(st.continueOnError ? { continueOnError: true } : {}),
              })),
            }
          : {}),
        ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
        mount: p.mountName ?? null,
      }));
      orch.folderService = inst;
      svc = inst;
      break;
    }
    case 'terminal': {
      const { LocalTerminalService } = await import('../local-terminal/service.js');
      const inst = new LocalTerminalService({
        enabled: s.services.terminal.enabled,
        trayEnabled: s.services.terminal.trayEnabled,
        readOnly: s.services.terminal.readOnly,
        approvalRequired: s.services.terminal.approvalRequired,
        allowElevated: false,
        persistSessionsAcrossRestarts: Boolean(s.services.terminal.persistSessionsAcrossRestarts),
        dataDir: orch.config.dataDir,
        elevatedHelper: orch.elevatedHelper,
        maxSessions: s.services.terminal.maxSessions,
        idleTimeoutMs: s.services.terminal.idleTimeoutMs,
        allowedShells: s.services.terminal.allowedShells,
        presets: (s.services.terminal.presets ?? []).map((p, idx) => ({
          id: `preset_${idx}_${p.name}`,
          name: p.name,
          command: p.command,
          args: [...(p.args ?? [])],
          ...(Array.isArray(p.steps) && p.steps.length > 1
            ? {
                steps: p.steps.map((st) => ({
                  command: st.command,
                  args: [...st.args],
                  ...(st.label ? { label: st.label } : {}),
                  ...(st.continueOnError ? { continueOnError: true } : {}),
                })),
              }
            : {}),
          ...(p.cwd ? { cwd: p.cwd } : {}),
          ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
        })),
        addPreset: async (preset) => {
          if (!orch.terminalService) return;
          orch.terminalService.presets.push(preset);
          await orch.settingsStore.update({
            services: /** @type {any} */ ({
              terminal: {
                presets: orch.terminalService.presets.map((p) => ({
                  name: p.name,
                  command: p.command,
                  args: [...(p.args ?? [])],
                  ...(Array.isArray(p.steps) && p.steps.length > 1 ? { steps: p.steps } : {}),
                  ...(p.cwd ? { cwd: p.cwd } : {}),
                  ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
                })),
              },
            }),
          });
          orch.gateway.getUnifiedMcp().notifyToolsListChanged();
          orch._scheduleStateBroadcast();
        },
        disabledTools: s.services.terminal.disabledTools,
        auditLog: orch.auditLog,
        approvalQueue: orch.approvalQueue,
        llmRouter: orch.llmRouter,
        getTaskAgentSettings: () => resolveTaskAgentSettings(orch.settingsStore.getReadOnly(), 'terminal'),
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
      });
      orch.terminalService = inst;
      svc = inst;
      break;
    }
    case 'desktop': {
      const meshcentral = await orch._ensureMeshCentralManager();
      const { LocalDesktopService } = await import('../local-desktop/service.js');
      const inst = new LocalDesktopService({
        enabled: s.services.desktop.enabled,
        trayEnabled: s.services.desktop.trayEnabled,
        readOnly: s.services.desktop.readOnly,
        allowScreenCapture: s.services.desktop.allowScreenCapture,
        allowClipboardWrite: s.services.desktop.allowClipboardWrite,
        allowDesktopInput: s.services.desktop.allowDesktopInput,
        allowElevated: false,
        hudOverlayEnabled: s.services.desktop.hudOverlayEnabled,
        cornerFailsafeEnabled: s.services.desktop.cornerFailsafeEnabled,
        escapeKillSwitchEnabled: s.services.desktop.escapeKillSwitchEnabled,
        blockAltF4: s.services.desktop.blockAltF4,
        maxInputActionsPerMinute: s.services.desktop.maxInputActionsPerMinute,
        coDrivePauseOnHuman: s.services.desktop.coDrivePauseOnHuman,
        allowWaylandInput: Boolean(s.services.desktop.allowWaylandInput),
        coDriveResumeIdleSecs: s.services.desktop.coDriveResumeIdleSecs,
        coDriveMaxPauseSecs: s.services.desktop.coDriveMaxPauseSecs,
        elevatedHelper: orch.elevatedHelper,
        maxImageWidth: s.services.desktop.maxImageWidth,
        imageQuality: s.services.desktop.imageQuality,
        disabledTools: s.services.desktop.disabledTools,
        auditLog: orch.auditLog,
        approvalQueue: orch.approvalQueue,
        screenshotGallery: orch.screenshotGallery,
        llmRouter: orch.llmRouter,
        meshcentralManager: meshcentral,
        getMeshCentralSettings: () => orch.settingsStore.getReadOnly().services.desktop.meshcentral,
        getTaskAgentSettings: () => resolveTaskAgentSettings(orch.settingsStore.getReadOnly(), 'desktop'),
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
      });
      orch.desktopService = inst;
      svc = inst;
      break;
    }
    case 'download': {
      const mdmManager = await orch._ensureMdmManager();
      const { LocalDownloadService } = await import('../local-download/service.js');
      const inst = new LocalDownloadService({
        enabled: s.services.download.enabled,
        trayEnabled: s.services.download.trayEnabled,
        readOnly: s.services.download.readOnly,
        disabledTools: s.services.download.disabledTools,
        auditLog: orch.auditLog,
        approvalQueue: orch.approvalQueue,
        llmRouter: orch.llmRouter,
        mdmManager,
        getDownloadSettings: () => orch.settingsStore.getReadOnly().services.download,
        schedule: s.services.download.schedule ?? undefined,
        onScheduleChange: (schedule) => {
          void orch.settingsStore
            .update({
              services: { download: { schedule } },
            })
            .catch((err) => {
              orch._log(
                `[download] Failed to persist schedule change: ${err instanceof Error ? err.message : String(err)}`
              );
            });
        },
        getTaskAgentSettings: () => resolveTaskAgentSettings(orch.settingsStore.getReadOnly(), 'download'),
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
      });
      orch.downloadService = inst;
      svc = inst;
      break;
    }
    case 'connector': {
      const { LocalConnectorService } = await import('../local-connector/service.js');
      const inst = new LocalConnectorService({
        enabled: s.services.connector.enabled,
        authCooldown: orch.authCooldown,
        trayEnabled: s.services.connector.trayEnabled,
        readOnly: s.services.connector.readOnly,
        disabledTools: s.services.connector.disabledTools,
        auditLog: orch.auditLog,
        auditStore: /** @type {any} */ (orch.auditLog)._store ?? null,
        getAuditStore: () => /** @type {any} */ (orch.auditLog)._store ?? null,
        approvalQueue: orch.approvalQueue,
        llmRouter: orch.llmRouter,
        settingsStore: orch.settingsStore,
        getConnectorSettings: () => orch.settingsStore.getReadOnly().services.connector,
        getTaskAgentSettings: () => resolveTaskAgentSettings(orch.settingsStore.getReadOnly(), 'connector'),
        getBlockedLocalPorts: () => {
          /** @type {number[]} */
          const ports = [
            orch.gateway?.port || orch.config.proxyPort,
            orch.proxy?.getPort?.(),
            orch.dashboard?.getPort() || orch.config.dashboardPort,
            orch.config.playwrightPort,
            orch.meshcentral?.getSnapshot?.()?.port ||
              orch.settingsStore.get().services.desktop.meshcentral?.port ||
              4430,
          ];
          const mdmIpcPort = orch.mdmManager?.getSnapshot?.()?.ipcPort;
          if (typeof mdmIpcPort === 'number' && mdmIpcPort > 0) ports.push(mdmIpcPort);
          return ports.filter((/** @type {number} */ p) => typeof p === 'number' && p > 0);
        },
        getDashboardUrl: () => `http://127.0.0.1:${orch.dashboard?.getPort() || orch.config.dashboardPort}`,
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
        isEnforceRemoteTargetOptIn: () => orch.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
        folderMountResolver: {
          resolvePath: (input) => {
            if (!orch.folderService) {
              throw new Error('Local Folder service is not loaded.');
            }
            return orch.folderService.mounts.resolvePath(input);
          },
          isFolderReadOnly: () =>
            Boolean(orch.folderService?.readOnly || orch.settingsStore.getReadOnly().readOnlyMode),
          isSecretGuardEnabled: () => Boolean(orch.folderService?.secretGuardEnabled),
        },
      });
      orch.connectorService = inst;
      svc = inst;
      break;
    }
    case 'db': {
      const { LocalDbService } = await import('../local-db/service.js');
      const inst = new LocalDbService({
        enabled: s.services.db.enabled,
        authCooldown: orch.authCooldown,
        trayEnabled: s.services.db.trayEnabled,
        readOnly: s.services.db.readOnly,
        disabledTools: s.services.db.disabledTools,
        auditLog: orch.auditLog,
        approvalQueue: orch.approvalQueue,
        settingsStore: orch.settingsStore,
        getDbSettings: () => orch.settingsStore.getReadOnly().services.db,
        getFolderMounts: () => /** @type {any} */ (orch.folderService?.mounts ?? null),
        getFolderReadOnly: () => Boolean(orch.folderService?.readOnly || orch.settingsStore.getReadOnly().readOnlyMode),
        getDashboardUrl: () => `http://127.0.0.1:${orch.dashboard?.getPort() || orch.config.dashboardPort}`,
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
        isEnforceRemoteTargetOptIn: () => orch.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
        onStatusChanged: () => {
          if (!orch._stopping && orch.dbService) {
            orch.dashboard?.broadcastEvent('db_status', orch.dbService.getStatus());
          }
        },
      });
      orch.dbService = inst;
      svc = inst;
      break;
    }
    case 'ssh': {
      const sshCfg = /** @type {any} */ (s.services)?.ssh || {};
      const { LocalSshService } = await import('../local-ssh/service.js');
      const inst = new LocalSshService({
        enabled: Boolean(sshCfg.enabled),
        authCooldown: orch.authCooldown,
        trayEnabled: Boolean(sshCfg.trayEnabled),
        readOnly: Boolean(sshCfg.readOnly),
        disabledTools: Array.isArray(sshCfg.disabledTools) ? sshCfg.disabledTools : [],
        auditLog: orch.auditLog,
        approvalQueue: orch.approvalQueue,
        settingsStore: orch.settingsStore,
        getFolderMounts: () => /** @type {any} */ (orch.folderService?.mounts ?? null),
        getFolderReadOnly: () => Boolean(orch.folderService?.readOnly || orch.settingsStore.getReadOnly().readOnlyMode),
        getDashboardUrl: () => `http://127.0.0.1:${orch.dashboard?.getPort() || orch.config.dashboardPort}`,
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
        isEnforceRemoteTargetOptIn: () => orch.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
        onStatusChanged: () => {
          if (!orch._stopping && orch.sshService) {
            orch.dashboard?.broadcastEvent('ssh_status', orch.sshService.getStatus());
          }
        },
      });
      orch.sshService = inst;
      svc = inst;
      break;
    }
    case 'automation': {
      const { LocalAutomationService } = await import('../local-automation/service.js');
      const { verifyWorkflowApprovalGrant } = await import('../local-automation/workflow-runner.js');
      const inst = new LocalAutomationService({
        enabled: s.services.automation.enabled,
        trayEnabled: s.services.automation.trayEnabled,
        readOnly: s.services.automation.readOnly,
        disabledTools: s.services.automation.disabledTools,
        dataDir: orch.config.dataDir,
        auditLog: orch.auditLog,
        auditStore: /** @type {any} */ (orch.auditLog)._store ?? null,
        getAuditStore: () => /** @type {any} */ (orch.auditLog)._store ?? null,
        approvalQueue: orch.approvalQueue,
        webhookNotifier: orch.webhookNotifier,
        settingsStore: orch.settingsStore,
        getAutomationSettings: () => orch.settingsStore.getReadOnly().services.automation,
        getDashboardUrl: () => `http://127.0.0.1:${orch.dashboard?.getPort() || orch.config.dashboardPort}`,
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
        isEnforceRemoteTargetOptIn: () => orch.settingsStore.getReadOnly().enforceRemoteTargetOptIn !== false,
        isServiceReadOnly: (svcId) => {
          if (!svcId) return false;
          const target = orch.registry.get(svcId);
          return Boolean(target && 'readOnly' in target && /** @type {any} */ (target).readOnly);
        },
        inspectTool: (svcId, toolName) => {
          const target = orch.registry.get(svcId);
          if (!target || typeof (/** @type {any} */ (target).listRegisteredTools) !== 'function') return null;
          const list = /** @type {Array<{ name: string, readOnlyAllowed?: boolean, requiredScope?: string }>} */ (
            /** @type {any} */ (target).listRegisteredTools()
          );
          const found = list.find((t) => t.name === toolName);
          if (!found) return null;
          const isFed = toolName.startsWith('mcp_');
          return {
            isReadOnly: !isFed && Boolean(found.readOnlyAllowed),
            requiredScope: found.requiredScope || `${svcId}:${found.readOnlyAllowed ? 'read' : 'write'}`,
            isFederatedUntrusted: isFed,
          };
        },
        dispatchTool: async (service, tool, args, ctx) => {
          const target = /** @type {any} */ (orch.registry.get(service));
          if (!target) throw new Error(`Target service "${service}" is not registered.`);
          if (!target.enabled) throw new Error(`Target service "${service}" is disabled.`);
          const rpcReq = {
            jsonrpc: '2.0',
            id: `wf_${ctx.workflowRunId}_${ctx.stepId}`,
            method: 'tools/call',
            params: { name: tool, arguments: args },
          };
          const rpcAuth = {
            method: /** @type {'token'} */ ('token'),
            scopes: ctx.scopes,
            .../** @type {any} */ (ctx.isRemoteClient ? { isRemoteClient: true } : {}),
          };
          const invoke = () => {
            const unified = orch.gateway?.getUnifiedMcp?.();
            if (unified && typeof unified._invokePluginRpc === 'function') {
              return unified._invokePluginRpc(target, rpcReq, rpcAuth, '127.0.0.1', 'POST', '/automation', {
                signal: ctx.signal,
              });
            }
            return target._dispatchRpc(rpcReq, rpcAuth, '127.0.0.1', 'POST', '/automation', { signal: ctx.signal });
          };
          const rpcRes =
            ctx.grantToken && verifyWorkflowApprovalGrant(ctx.grantToken, ctx.workflowRunId, ctx.stepId)
              ? await orch.approvalQueue.runWithWorkflowGrant(
                  { runId: ctx.workflowRunId, stepId: ctx.stepId, toolName: tool },
                  invoke
                )
              : await invoke();
          if (rpcRes && typeof rpcRes === 'object' && 'error' in rpcRes && rpcRes.error) {
            const msg = /** @type {any} */ (rpcRes.error).message || JSON.stringify(rpcRes.error);
            throw new Error(String(msg));
          }
          return /** @type {any} */ (rpcRes)?.result ?? rpcRes;
        },
      });
      orch.automationService = inst;
      svc = inst;
      break;
    }
    case 'agents': {
      const { LocalAgentsService } = await import('../local-agents/service.js');
      const agentsSettings = /** @type {any} */ (s.services).agents ?? {};
      const inst = new LocalAgentsService({
        enabled: Boolean(agentsSettings.enabled),
        readOnly: Boolean(agentsSettings.readOnly),
        disabledTools: Array.isArray(agentsSettings.disabledTools) ? agentsSettings.disabledTools : [],
        dataDir: orch.config.dataDir,
        auditLog: orch.auditLog,
        auditStore: /** @type {any} */ (orch.auditLog)._store ?? null,
        keyringStore: orch.keyringStore,
        mountManager: orch.folderService?.mounts ?? null,
        approvalQueue: orch.approvalQueue,
        allowRepoProfiles: Boolean(agentsSettings.allowRepoProfiles),
        toolsetProfile: agentsSettings.toolsetProfile === 'compact' ? 'compact' : 'full',
        maxConcurrentRuns: typeof agentsSettings.maxConcurrentRuns === 'number' ? agentsSettings.maxConcurrentRuns : 2,
        isGlobalReadOnly: () => orch.settingsStore.getReadOnly().readOnlyMode,
      });
      orch.agentsService = inst;
      svc = inst;
      break;
    }
    default: {
      const err = new Error(`Unknown service "${serviceId}".`);
      /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
      throw err;
    }
  }

  if (!orch.registry.get(serviceId)) {
    orch.registry.register(svc);
  }
  return svc;
}
