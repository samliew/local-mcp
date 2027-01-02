// @ts-check
import { statSync } from 'node:fs';
import { readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getLanDashboardUrls } from './dashboard-server.js';
import { normalizePresetSteps, parseMultiLinePresetCommands, runPresetProcess } from './preset-runner.js';
import {
  createNamedProfile,
  deleteNamedProfile,
  deleteStorageState,
  listNamedProfiles,
  listStorageStates,
  readStorageState,
  writeStorageState,
} from '../local-browser/profile-manager.js';
import { launchLocalChromeForCdp } from '../local-browser/playwright-manager.js';
import {
  exportTraceAsAutomationYaml,
  exportTraceAsRecipe,
  readExportedBrowserRecipeFiles,
  restoreExportedBrowserRecipeFiles,
} from '../local-browser/recipe-store.js';
import { validateMountPathSafety } from './path-safety.js';
import { checkSecretGuard } from './secret-guard.js';
import { runWithConcurrency } from './mcp-service-base.js';
import { SERVICE_IDS } from './service-catalog.js';
import { resolveTaskAgentSettings } from './settings-store.js';
import { getWindowsStartupStatus, installWindowsStartup, uninstallWindowsStartup } from './startup-installer.js';
import { CLI_SCRIPT_PATH } from './orchestrator-updates.js';
import { OperatorAssistant } from './operator-assistant.js';

/** @typedef {import('./orchestrator.js').LocalBrowserMcpOrchestrator} LocalBrowserMcpOrchestrator */
/** @typedef {import('./dashboard-server.js').DashboardController} DashboardController */

/**
 * Builds the DashboardServer controller callbacks wired to the given orchestrator instance.
 *
 * @param {LocalBrowserMcpOrchestrator} orch
 * @returns {DashboardController}
 */
export function createDashboardController(orch) {
  /** @type {DashboardController} */
  const controller = {
    getStatusSnapshot: () => orch.getStatusSnapshot(true, true),
    getAgentsDashboardState: async () => {
      const s = orch.settingsStore.getReadOnly();
      const agentsCfg = /** @type {any} */ (s.services)?.agents ?? {};
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      const svcState = (await orch.agentsService?.getDashboardState?.()) ?? {
        enabled: false,
        state: 'stopped',
        runs: [],
        profiles: [],
        adapters: [],
      };
      const auditEntries = orch.auditLog
        .getRecent(80)
        .filter((e) => String(e.transport) === 'agents' || String(e.toolName || '').startsWith('agent_'));
      const telemetry = orch.agentsService?.getHealth?.()?.details?.telemetry ??
        /** @type {any} */ (svcState).telemetry ?? {
          totalRequests: 0,
          sampleCount: 0,
          p50Ms: 0,
          p95Ms: 0,
          recentLatencyMs: [],
        };
      return {
        ...svcState,
        settings: orch.settingsStore.getPublic(),
        setupDismissed: Boolean(s.dashboardSetupDismissedPages?.agents),
        collapsedSections: s.dashboardCollapsedSections ?? {},
        audit: auditEntries,
        telemetry,
        urls: {
          .../** @type {any} */ (
            (svcState.urls && typeof (/** @type {any} */ (svcState).urls) === 'object'
              ? /** @type {any} */ (svcState).urls
              : {}) || {}
          ),
          openApiUrl: allUrls.agentsOpenApiUrl,
        },
        enableOpenApi: Boolean(agentsCfg.enableOpenApi),
        toolsetProfile:
          orch.agentsService?.toolsetProfile ?? (agentsCfg.toolsetProfile === 'compact' ? 'compact' : 'full'),
        services: orch.registry.list().map((p) => p.getStatus()),
        paused: orch.proxy.isPaused(),
        advancedMode: Boolean(s.dashboardAdvancedMode),
        globalReadOnly: Boolean(s.readOnlyMode),
      };
    },
    updateAgentsSettings: async (patch) => {
      const normalized = { .../** @type {Record<string, unknown>} */ (patch ?? {}) };
      if (typeof normalized.allowMountProfiles === 'boolean') {
        normalized.allowRepoProfiles = normalized.allowMountProfiles;
        delete normalized.allowMountProfiles;
      }
      await orch.applySettings(/** @type {any} */ ({ services: { agents: normalized } }));
      if (orch.agentsService?.updateSettings) {
        orch.agentsService.updateSettings(/** @type {any} */ (normalized));
      }
      return { ok: true };
    },
    getMetricsSnapshot: () => orch.getMetricsSnapshot(),
    getActiveGatewayToken: () => (orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : ''),
    setPaused: async (paused) => {
      const next = paused === undefined ? !orch.proxy.isPaused() : paused;
      orch.proxy.setPaused(next);
      if (next) {
        await Promise.allSettled([
          orch.agentsService?.cancelAllRuns?.(),
          orch.automationService?.getWorkflowRunner?.()?.cancelAll?.(),
        ]);
      }
      orch._syncTray();
      orch._log(
        `[proxy] Kill-Switch ${next ? 'ENGAGED (paused; cancelled active subagents/workflows)' : 'RELEASED (resumed)'}.`
      );
      return orch.getStatusSnapshot(false, false);
    },
    setFunnelEnabled: async (enabled) => {
      const s = orch.settingsStore.get();
      if (enabled) {
        const prov = s.tunnelProvider === 'none' ? 'tailscale' : s.tunnelProvider;
        await orch.tunnelManager.enable(prov, {
          cloudflareToken: s.tunnelSecrets.cloudflareToken,
          cloudflareHostname: s.cloudflareHostname || null,
        });
        await orch.settingsStore.update({ funnelEnabled: true, tunnelProvider: prov });
        orch._funnelOwned = prov === 'tailscale';
        orch._log(`[tunnel] Enabled (${prov}).`);
      } else {
        await orch.tunnelManager.disable();
        await orch.settingsStore.update({ funnelEnabled: false });
        orch._funnelOwned = false;
        orch._log('[tunnel] Public tunnel disabled.');
      }
      orch._syncTray();
      return orch.getStatusSnapshot(false);
    },
    setStartupEnabled: async (enabled) => {
      if (enabled) {
        const { scriptPath } = await installWindowsStartup({ cliScript: CLI_SCRIPT_PATH });
        orch._log(`[startup] Installed Windows login autostart launcher: ${scriptPath}`);
      } else {
        const { removed, scriptPath } = await uninstallWindowsStartup();
        orch._log(
          removed
            ? `[startup] Removed Windows login autostart launcher: ${scriptPath}`
            : `[startup] Windows login autostart launcher already absent (${scriptPath}).`
        );
      }
      return orch.getStatusSnapshot(false);
    },
    exportSettings: (includeSecrets = true) => orch.settingsStore.exportSettings(includeSecrets),
    applySettings: (patch) => orch.applySettings(patch),
    updateSettings: (patch) => orch.applySettings(patch),
    getAgentStatus: async (force = false) => {
      return orch.llmRouter.probeAll({ force });
    },
    probeAgent: async () => {
      await orch.llmRouter.probeAll({ force: true });
      orch._log('[agent] Re-scanned local & cloud LLM providers.');
      orch._scheduleStateBroadcast();
      return orch.getStatusSnapshot(false);
    },
    updateLlmSecrets: async (patch) => {
      await orch.llmSecretsStore.update(patch);
      orch.llmRouter.invalidateCache();
      await orch.llmRouter.probeAll({ force: true }).catch(() => {});
      orch._log('[agent] Updated LLM provider API keys in config.json.');
      orch._scheduleStateBroadcast();
      return orch.getStatusSnapshot(false);
    },
    testAgent: async (providerId) => {
      return orch.llmRouter.testProvider(providerId);
    },
    decideApproval: async (id, approved, reason, grantOptions) => {
      const found = orch.approvalQueue.decide(id, approved, reason, grantOptions);
      const status = await orch.getStatusSnapshot(false);
      return { found, status };
    },
    listApprovalGrants: async () => orch.approvalQueue.listGrants(),
    revokeApprovalGrant: async (grantId) => {
      const found = orch.approvalQueue.revokeGrant(grantId);
      const status = await orch.getStatusSnapshot(false);
      return { found, status };
    },
    revokeAllApprovalGrants: async (reason) => {
      const revoked = orch.approvalQueue.revokeAllGrants(reason);
      const status = await orch.getStatusSnapshot(false);
      return { revoked, status };
    },
    testWebhooks: async (opts) => orch.webhookNotifier.sendTest(opts),
    clearScreenshots: async (serviceId) => {
      orch.screenshotGallery.clear(serviceId);
      return orch.getStatusSnapshot(false);
    },
    rotateToken: async () => {
      const rotated = await orch.keyringStore.rotateKey();
      orch._log('[auth] Active Master Key rotated live (previous secret immediately returns 403).');
      return { secret: rotated.secret, status: await orch.getStatusSnapshot(false) };
    },
    restartPlaywright: async () => {
      orch._log('[playwright] Restarting Playwright MCP...');
      await orch.playwright.restart();
      return orch.getStatusSnapshot(false);
    },
    clearAuditLog: async () => {
      orch.auditLog.clear();
      return orch.getStatusSnapshot(false);
    },
    getSharedDashboardState: async () => {
      const s = orch.settingsStore.getPublic();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const flatUrls = orch._buildServiceUrls(activeSecret);
      return {
        settings: s,
        services: orch._getServiceStatuses(),
        tunnel: orch.tunnelManager.getStatus(),
        linkMode: s.linkMode,
        keys: orch.keyringStore.listPublicKeys(),
        pendingOAuth: orch.oauthServer.listPendingAuthorizations(),
        oauthClients: orch.oauthServer.listClients(),
        urls: {
          sharedPublicMcp: flatUrls.sharedPublicMcp ?? null,
          sharedPublicSse: flatUrls.sharedPublicSse ?? null,
          sharedLocalMcp: flatUrls.sharedLocalMcp ?? null,
        },
        startup: getWindowsStartupStatus(),
        elevatedHelper: orch.elevatedHelper.getStatus(),
        dashboardLanUrls: s.dashboardLanEnabled ? getLanDashboardUrls(orch.dashboard.getPort()) : [],
        proxy: orch.proxy.getStats(),
        agent: await orch.llmRouter.probeAll({ force: false }).catch(() => null),
        extraTools: orch.gateway.getUnifiedMcp().getExtraToolsStatus(),
        audit: orch.auditLog.getRecent(50),
        diagnostics: [...orch._startupDiagnostics],
      };
    },
    getFolderDashboardState: async () => {
      const s = orch.settingsStore.get();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      await orch.folderService._beforeListTools();
      return {
        services: orch._getServiceStatuses(),
        mounts: orch.folderService.mounts.listMounts(),
        snapshots: orch.folderService.snapshots.list(),
        presets: orch.folderService.presets,
        semanticSearch: s.services?.folder?.semanticSearch,
        semanticIndex: orch.folderService.semanticIndex?.getStatus() ?? null,
        readOnly: orch.folderService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        secretGuardEnabled: orch.folderService.secretGuardEnabled,
        requireWriteApproval: orch.folderService.requireWriteApproval,
        shellEnabled: orch.folderService.shellEnabled,
        enableOpenApi: Boolean(orch.settingsStore.get().services?.folder?.enableOpenApi),
        disabledTools: Array.from(orch.folderService.disabledTools),
        availableTools: orch.folderService.listActiveTools(),
        registeredTools: orch.folderService.listRegisteredTools(),
        extraTools: orch.folderService.getExtraToolsStatus(),
        jobs: orch.folderService.listJobs(),
        audit: orch.auditLog.getRecent(80).filter((e) => e.transport === 'folder'),
        urls: {
          publicBase: allUrls.publicBase,
          dashboard: allUrls.dashboard,
          openApiUrl: allUrls.folderOpenApiUrl,
        },
        linkMode: s.linkMode,
        proxy: orch.proxy.getStats(),
        tunnel: orch.tunnelManager.getStatus(),
        telemetry: orch.folderService.getTelemetry(),
        taskAgent: resolveTaskAgentSettings(s, 'folder'),
        agent: await orch.llmRouter.probeAll({ force: false, serviceId: 'folder' }).catch(() => null),
        settings: {
          dashboardSetupDismissed: s.dashboardSetupDismissed,
          dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
          dashboardCollapsedSections: s.dashboardCollapsedSections,
          dashboardAdvancedMode: Boolean(s.dashboardAdvancedMode),
          dashboardSetupSteps: s.dashboardSetupSteps,
        },
      };
    },
    getTerminalDashboardState: async () => {
      const s = orch.settingsStore.get();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      await orch.terminalService._beforeListTools();
      return {
        services: orch._getServiceStatuses(),
        sessions: orch.terminalService.pty.listSessions(),
        readOnly: orch.terminalService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        approvalRequired: orch.terminalService.approvalRequired,
        allowElevated: orch.terminalService.allowElevated,
        persistSessionsAcrossRestarts: orch.terminalService.persistSessionsAcrossRestarts,
        elevatedHelper: orch.elevatedHelper.getStatus(),
        enableOpenApi: Boolean(s.services?.terminal?.enableOpenApi),
        maxSessions: orch.terminalService.pty.maxSessions,
        idleTimeoutMs: orch.terminalService.pty.idleTimeoutMs,
        presets: orch.terminalService.presets,
        disabledTools: Array.from(orch.terminalService.disabledTools),
        availableTools: orch.terminalService.listActiveTools(),
        registeredTools: orch.terminalService.listRegisteredTools(),
        extraTools: orch.terminalService.getExtraToolsStatus(),
        audit: orch.auditLog.getRecent(80).filter((e) => String(e.transport) === 'terminal'),
        urls: {
          sharedPublicMcp: allUrls.sharedPublicMcp,
          sharedLocalMcp: allUrls.sharedLocalMcp,
          openApiUrl: allUrls.terminalOpenApiUrl,
        },
        linkMode: s.linkMode,
        proxy: orch.proxy.getStats(),
        telemetry: orch.terminalService.getTelemetry(),
        taskAgent: resolveTaskAgentSettings(s, 'terminal'),
        agent: await orch.llmRouter.probeAll({ force: false, serviceId: 'terminal' }).catch(() => null),
        settings: {
          dashboardSetupDismissed: s.dashboardSetupDismissed,
          dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
          dashboardSetupSteps: s.dashboardSetupSteps,
          dashboardCollapsedSections: s.dashboardCollapsedSections,
          dashboardAdvancedMode: Boolean(s.dashboardAdvancedMode),
        },
      };
    },
    getDataDir: () => orch.config.dataDir,
    stopAllPersistentTerminalSessions: async () => {
      await orch.terminalService.pty.stopAllPersistentSessions();
    },
    updateTerminalSettings: async (patch) => {
      if (typeof patch.readOnly === 'boolean') orch.terminalService.readOnly = patch.readOnly;
      if (typeof patch.approvalRequired === 'boolean') {
        orch.terminalService.approvalRequired = patch.approvalRequired;
      }
      if (typeof patch.persistSessionsAcrossRestarts === 'boolean') {
        orch.terminalService.persistSessionsAcrossRestarts = patch.persistSessionsAcrossRestarts;
      }
      if (typeof patch.maxSessions === 'number' && Number.isFinite(patch.maxSessions)) {
        orch.terminalService.pty.maxSessions = Math.min(32, Math.max(1, Math.round(patch.maxSessions)));
      }
      if (typeof patch.idleTimeoutMs === 'number' && Number.isFinite(patch.idleTimeoutMs)) {
        orch.terminalService.pty.idleTimeoutMs = Math.max(10_000, Math.round(patch.idleTimeoutMs));
      }
      if (Array.isArray(patch.disabledTools)) {
        orch.terminalService.disabledTools = new Set(patch.disabledTools.map(String));
      }
      await orch.settingsStore.update({
        services: /** @type {any} */ ({
          terminal: {
            readOnly: orch.terminalService.readOnly,
            approvalRequired: orch.terminalService.approvalRequired,
            persistSessionsAcrossRestarts: orch.terminalService.persistSessionsAcrossRestarts,
            maxSessions: orch.terminalService.pty.maxSessions,
            idleTimeoutMs: orch.terminalService.pty.idleTimeoutMs,
            disabledTools: Array.from(orch.terminalService.disabledTools),
            ...(typeof patch.enableOpenApi === 'boolean' ? { enableOpenApi: patch.enableOpenApi } : {}),
          },
        }),
      });
      orch.terminalService.notifyToolsListChanged();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return { ok: true };
    },
    killTerminalSession: async (sessionId) => {
      const killed = await orch.terminalService.pty.killSession(sessionId);
      return { killed };
    },
    updateTerminalPresets: async (presets) => {
      const list = Array.isArray(presets) ? presets : [];
      const seenNames = new Set();
      /** @type {import('../local-terminal/tools.js').TerminalPreset[]} */
      const normalized = [];
      for (let idx = 0; idx < list.length; idx++) {
        const p = list[idx];
        const name = String(p?.name ?? '').trim();
        if (!name) {
          const err = new Error('Preset name cannot be empty.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        const key = name.toLowerCase();
        if (seenNames.has(key)) {
          const err = new Error(`Duplicate preset name "${name}".`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        seenNames.add(key);
        const rawSteps = Array.isArray(p?.steps)
          ? /** @type {import('./preset-runner.js').PresetStep[]} */ (p.steps)
          : typeof p?.commandsText === 'string' && p.commandsText.trim()
            ? parseMultiLinePresetCommands(p.commandsText)
            : undefined;
        let steps;
        try {
          steps = normalizePresetSteps({
            command: String(p?.command ?? '').trim(),
            args: Array.isArray(p?.args) ? p.args.map((/** @type {unknown} */ a) => String(a)) : [],
            steps: rawSteps,
          });
        } catch (stepErr) {
          const err = new Error(stepErr instanceof Error ? stepErr.message : String(stepErr));
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        if (steps.length === 0) {
          const err = new Error(`Preset "${name}" command cannot be empty.`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        const cwdVal = typeof p?.cwd === 'string' && p.cwd.trim() ? p.cwd.trim() : undefined;
        const timeoutMs =
          typeof p?.timeoutMs === 'number' && Number.isFinite(p.timeoutMs)
            ? Math.max(1_000, Math.min(600_000, Math.round(p.timeoutMs)))
            : undefined;
        normalized.push({
          id: typeof p?.id === 'string' && p.id.trim() ? p.id.trim() : `preset_${idx}_${name}`,
          name,
          command: steps[0].command,
          args: [...steps[0].args],
          ...(steps.length > 1 ? { steps } : {}),
          ...(cwdVal ? { cwd: cwdVal } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
      }
      orch.terminalService.presets = normalized;
      await orch.settingsStore.update({
        services: /** @type {any} */ ({
          terminal: {
            presets: normalized.map((p) => ({
              name: p.name,
              command: p.command,
              args: [...p.args],
              ...(Array.isArray(p.steps) && p.steps.length > 1 ? { steps: p.steps } : {}),
              ...(p.cwd ? { cwd: p.cwd } : {}),
              ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
            })),
          },
        }),
      });
      orch.terminalService.notifyToolsListChanged();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return { presets: orch.terminalService.presets };
    },
    runTerminalPreset: async (presetId, cwd, params) => {
      if (orch.terminalService.readOnly || orch.settingsStore.get().readOnlyMode) {
        const err = new Error('Command presets are blocked in Read-Only mode.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
        throw err;
      }
      const key = String(presetId || '').trim();
      const preset = orch.terminalService.presets.find((p) => p.id === key || p.name === key);
      if (!preset) {
        const err = new Error(`Unknown command preset "${key}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
        throw err;
      }
      let resolvedCwd = process.cwd();
      const requestedCwd =
        typeof cwd === 'string' && cwd.trim()
          ? cwd.trim()
          : typeof preset.cwd === 'string' && preset.cwd.trim()
            ? preset.cwd.trim()
            : '';
      if (requestedCwd) {
        if (requestedCwd.includes('\0')) {
          const err = new Error('Invalid working directory.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        const candidate = path.resolve(requestedCwd);
        const safety = validateMountPathSafety(candidate);
        if (!safety.safe) {
          const err = new Error(`Unsafe working directory: ${safety.reason || candidate}`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        let isDir;
        try {
          isDir = statSync(safety.resolvedPath).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) {
          const err = new Error(`Working directory does not exist: ${candidate}`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        resolvedCwd = safety.resolvedPath;
      }
      const { stdout, stderr, steps } = await runPresetProcess(preset, {
        cwd: resolvedCwd,
        timeoutMs: typeof preset.timeoutMs === 'number' && preset.timeoutMs >= 1_000 ? preset.timeoutMs : 60_000,
        maxBuffer: 2 * 1024 * 1024,
        params,
      });
      orch.terminalService._telemetry.commandsExecuted += 1;
      return { ok: true, preset: preset.name, cwd: resolvedCwd, stdout, stderr, ...(steps ? { steps } : {}) };
    },
    testTerminalPreset: async (payload) => {
      if (orch.terminalService.readOnly || orch.settingsStore.get().readOnlyMode) {
        const err = new Error('Command presets are blocked in Read-Only mode.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
        throw err;
      }
      const rawSteps = Array.isArray(payload?.steps)
        ? /** @type {import('./preset-runner.js').PresetStep[]} */ (payload.steps)
        : typeof payload?.commandsText === 'string' && payload.commandsText.trim()
          ? parseMultiLinePresetCommands(payload.commandsText)
          : undefined;
      let steps;
      try {
        steps = normalizePresetSteps({
          command: typeof payload?.command === 'string' ? payload.command : '',
          args: Array.isArray(payload?.args) ? payload.args.map((/** @type {unknown} */ a) => String(a)) : [],
          steps: rawSteps,
        });
      } catch (stepErr) {
        const err = new Error(stepErr instanceof Error ? stepErr.message : String(stepErr));
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      if (steps.length === 0) {
        const err = new Error('Preset command cannot be empty.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      let resolvedCwd = process.cwd();
      const requestedCwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : '';
      if (requestedCwd) {
        if (requestedCwd.includes('\0')) {
          const err = new Error('Invalid working directory.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        const candidate = path.resolve(requestedCwd);
        const safety = validateMountPathSafety(candidate);
        if (!safety.safe) {
          const err = new Error(`Unsafe working directory: ${safety.reason || candidate}`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        let isDir;
        try {
          isDir = statSync(safety.resolvedPath).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) {
          const err = new Error(`Working directory does not exist: ${candidate}`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        resolvedCwd = safety.resolvedPath;
      }
      const timeoutMs =
        typeof payload?.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
          ? Math.max(1_000, Math.min(600_000, Math.round(payload.timeoutMs)))
          : 60_000;
      const params =
        payload?.params && typeof payload.params === 'object' && !Array.isArray(payload.params)
          ? /** @type {Record<string, unknown>} */ (payload.params)
          : undefined;
      const presetName = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : 'Test Preset';
      const {
        stdout,
        stderr,
        steps: stepResults,
      } = await runPresetProcess(
        {
          command: steps[0].command,
          args: [...steps[0].args],
          ...(steps.length > 1 ? { steps } : {}),
        },
        {
          cwd: resolvedCwd,
          timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          params,
        }
      );
      return {
        ok: true,
        preset: presetName,
        cwd: resolvedCwd,
        stdout,
        stderr,
        ...(stepResults ? { steps: stepResults } : {}),
      };
    },
    getDesktopDashboardState: async () => {
      const s = orch.settingsStore.get();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      await orch.desktopService._beforeListTools();
      return {
        services: orch._getServiceStatuses(),
        readOnly: orch.desktopService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        allowScreenCapture: orch.desktopService.allowScreenCapture,
        allowClipboardWrite: orch.desktopService.allowClipboardWrite,
        allowDesktopInput: orch.desktopService.allowDesktopInput,
        allowElevated: orch.desktopService.allowElevated,
        hudOverlayEnabled: orch.desktopService.hudOverlayEnabled,
        hudStatus: orch.desktopService.hudController.getStatus(),
        cornerFailsafeEnabled: orch.desktopService.cornerFailsafeEnabled,
        escapeKillSwitchEnabled: orch.desktopService.escapeKillSwitchEnabled,
        blockAltF4: orch.desktopService.blockAltF4,
        maxInputActionsPerMinute: orch.desktopService.maxInputActionsPerMinute,
        coDrivePauseOnHuman: orch.desktopService.coDrivePauseOnHuman,
        allowWaylandInput: orch.desktopService.allowWaylandInput,
        coDriveResumeIdleSecs: orch.desktopService.coDriveResumeIdleSecs,
        coDriveMaxPauseSecs: orch.desktopService.coDriveMaxPauseSecs,
        inputBackend: orch.desktopService.inputAdapter.backendName,
        elevatedHelper: orch.elevatedHelper.getStatus(),
        enableOpenApi: Boolean(s.services?.desktop?.enableOpenApi),
        maxImageWidth: orch.desktopService.maxImageWidth,
        imageQuality: orch.desktopService.imageQuality,
        disabledTools: Array.from(orch.desktopService.disabledTools),
        availableTools: orch.desktopService.listActiveTools(),
        registeredTools: orch.desktopService.listRegisteredTools(),
        extraTools: orch.desktopService.getExtraToolsStatus(),
        audit: orch.auditLog.getRecent(80).filter((e) => String(e.transport) === 'desktop'),
        urls: {
          sharedPublicMcp: allUrls.sharedPublicMcp,
          sharedLocalMcp: allUrls.sharedLocalMcp,
          openApiUrl: allUrls.desktopOpenApiUrl,
        },
        linkMode: s.linkMode,
        proxy: orch.proxy.getStats(),
        telemetry: orch.desktopService.getTelemetry(),
        screenshots: orch.screenshotGallery.list('desktop'),
        meshcentral: orch.meshcentral.getSnapshot(),
        meshcentralSettings: s.services.desktop.meshcentral,
        meshcentralCert: (await import('../../scripts/setup-meshcentral.mjs')).inspectMeshCentralWebCert(
          orch.meshcentral.getPaths()
        ),
        meshcentralLogs: orch.meshcentral.getLogs().slice(-100),
        taskAgent: resolveTaskAgentSettings(s, 'desktop'),
        agent: await orch.llmRouter.probeAll({ force: false, serviceId: 'desktop' }).catch(() => null),
        settings: {
          dashboardSetupDismissed: s.dashboardSetupDismissed,
          dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
          dashboardSetupSteps: s.dashboardSetupSteps,
          dashboardCollapsedSections: s.dashboardCollapsedSections,
          dashboardAdvancedMode: Boolean(s.dashboardAdvancedMode),
        },
      };
    },
    updateDesktopSettings: async (patch) => {
      if (patch.meshcentral && typeof patch.meshcentral === 'object' && !Array.isArray(patch.meshcentral)) {
        if (orch._desktopOpPromise) {
          const err = new Error('A Remote Desktop operation is already in progress. Please wait and retry.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
          throw err;
        }
      }
      const nextDesktopPatch = {
        readOnly: typeof patch.readOnly === 'boolean' ? patch.readOnly : orch.desktopService.readOnly,
        allowScreenCapture:
          typeof patch.allowScreenCapture === 'boolean'
            ? patch.allowScreenCapture
            : orch.desktopService.allowScreenCapture,
        allowClipboardWrite:
          typeof patch.allowClipboardWrite === 'boolean'
            ? patch.allowClipboardWrite
            : orch.desktopService.allowClipboardWrite,
        allowDesktopInput:
          typeof patch.allowDesktopInput === 'boolean'
            ? patch.allowDesktopInput
            : orch.desktopService.allowDesktopInput,
        hudOverlayEnabled:
          typeof patch.hudOverlayEnabled === 'boolean'
            ? patch.hudOverlayEnabled
            : orch.desktopService.hudOverlayEnabled,
        cornerFailsafeEnabled:
          typeof patch.cornerFailsafeEnabled === 'boolean'
            ? patch.cornerFailsafeEnabled
            : orch.desktopService.cornerFailsafeEnabled,
        escapeKillSwitchEnabled:
          typeof patch.escapeKillSwitchEnabled === 'boolean'
            ? patch.escapeKillSwitchEnabled
            : orch.desktopService.escapeKillSwitchEnabled,
        blockAltF4: typeof patch.blockAltF4 === 'boolean' ? patch.blockAltF4 : orch.desktopService.blockAltF4,
        maxInputActionsPerMinute:
          typeof patch.maxInputActionsPerMinute === 'number' && Number.isFinite(patch.maxInputActionsPerMinute)
            ? Math.min(1000, Math.max(10, Math.round(patch.maxInputActionsPerMinute)))
            : orch.desktopService.maxInputActionsPerMinute,
        coDrivePauseOnHuman:
          typeof patch.coDrivePauseOnHuman === 'boolean'
            ? patch.coDrivePauseOnHuman
            : orch.desktopService.coDrivePauseOnHuman,
        allowWaylandInput:
          typeof patch.allowWaylandInput === 'boolean'
            ? patch.allowWaylandInput
            : orch.desktopService.allowWaylandInput,
        coDriveResumeIdleSecs:
          typeof patch.coDriveResumeIdleSecs === 'number' && Number.isFinite(patch.coDriveResumeIdleSecs)
            ? Math.min(60, Math.max(3, Math.round(patch.coDriveResumeIdleSecs)))
            : orch.desktopService.coDriveResumeIdleSecs,
        coDriveMaxPauseSecs:
          typeof patch.coDriveMaxPauseSecs === 'number' && Number.isFinite(patch.coDriveMaxPauseSecs)
            ? Math.min(300, Math.max(15, Math.round(patch.coDriveMaxPauseSecs)))
            : orch.desktopService.coDriveMaxPauseSecs,
        maxImageWidth:
          typeof patch.maxImageWidth === 'number' && Number.isFinite(patch.maxImageWidth)
            ? Math.min(3840, Math.max(320, Math.round(patch.maxImageWidth)))
            : orch.desktopService.maxImageWidth,
        imageQuality:
          typeof patch.imageQuality === 'number' && Number.isFinite(patch.imageQuality)
            ? Math.min(100, Math.max(20, Math.round(patch.imageQuality)))
            : orch.desktopService.imageQuality,
        disabledTools: Array.isArray(patch.disabledTools)
          ? patch.disabledTools.map(String)
          : Array.from(orch.desktopService.disabledTools),
        ...(typeof patch.enableOpenApi === 'boolean' ? { enableOpenApi: patch.enableOpenApi } : {}),
        ...(patch.meshcentral && typeof patch.meshcentral === 'object' && !Array.isArray(patch.meshcentral)
          ? { meshcentral: patch.meshcentral }
          : {}),
      };
      const updated = await orch.settingsStore.update({
        services: /** @type {any} */ ({
          desktop: nextDesktopPatch,
        }),
      });
      const persistedDesktop = updated.services.desktop;
      orch.desktopService.readOnly = persistedDesktop.readOnly;
      orch.desktopService.allowScreenCapture = persistedDesktop.allowScreenCapture;
      orch.desktopService.allowClipboardWrite = persistedDesktop.allowClipboardWrite;
      orch.desktopService.allowDesktopInput = persistedDesktop.allowDesktopInput;
      orch.desktopService.hudOverlayEnabled = persistedDesktop.hudOverlayEnabled;
      orch.desktopService.cornerFailsafeEnabled = persistedDesktop.cornerFailsafeEnabled;
      orch.desktopService.escapeKillSwitchEnabled = persistedDesktop.escapeKillSwitchEnabled;
      orch.desktopService.blockAltF4 = persistedDesktop.blockAltF4;
      orch.desktopService.maxInputActionsPerMinute = persistedDesktop.maxInputActionsPerMinute;
      orch.desktopService.coDrivePauseOnHuman = persistedDesktop.coDrivePauseOnHuman;
      orch.desktopService.allowWaylandInput = Boolean(persistedDesktop.allowWaylandInput);
      orch.desktopService.coDriveResumeIdleSecs = persistedDesktop.coDriveResumeIdleSecs;
      orch.desktopService.coDriveMaxPauseSecs = persistedDesktop.coDriveMaxPauseSecs;
      orch.desktopService.maxImageWidth = persistedDesktop.maxImageWidth;
      orch.desktopService.imageQuality = persistedDesktop.imageQuality;
      orch.desktopService.disabledTools = new Set(persistedDesktop.disabledTools);
      orch.desktopService.syncInputSafetySettings();
      if (!persistedDesktop.allowDesktopInput || persistedDesktop.readOnly || updated.readOnlyMode) {
        await orch.desktopService.inputAdapter.abortAll().catch(() => {});
        orch.desktopService.hudController.stop();
      }
      /** @type {string | undefined} */
      let warning;
      if (patch.meshcentral && typeof patch.meshcentral === 'object' && !Array.isArray(patch.meshcentral)) {
        const { serverSettingsChanged } = orch.meshcentral.updateSettings(updated.services.desktop.meshcentral);
        try {
          const { syncMeshCentralConfigFile } = await import('../../scripts/setup-meshcentral.mjs');
          await syncMeshCentralConfigFile(orch.meshcentral.getPaths(), updated.services.desktop.meshcentral);
        } catch (syncErr) {
          const syncMsg = syncErr instanceof Error ? syncErr.message : String(syncErr);
          warning = `Failed to sync MeshCentral config.json: ${syncMsg}`;
        }
        if (
          orch.desktopService.getStatus().state === 'running' &&
          (serverSettingsChanged || patch.restartMeshCentral === true)
        ) {
          if (!updated.services.desktop.meshcentral.enabled) {
            await orch.meshcentral.stop().catch(() => {});
          } else {
            if (orch._desktopOpPromise) {
              await orch._desktopOpPromise.catch(() => {});
            }
            orch._log('[meshcentral] Server settings changed; restarting MeshCentral...');
            const op = orch.meshcentral.restart();
            orch._desktopOpPromise = op;
            try {
              await op;
            } catch (err) {
              const restartMsg = err instanceof Error ? err.message : String(err);
              warning = warning ? `${warning}; ${restartMsg}` : restartMsg;
            } finally {
              if (orch._desktopOpPromise === op) orch._desktopOpPromise = null;
            }
          }
        }
      }
      orch.desktopService.notifyToolsListChanged();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return warning ? { ok: true, warning } : { ok: true };
    },
    launchRemoteDesktop: async ({ requestHost, clientIp }) => {
      const s = orch.settingsStore.get();
      const effectiveRo = Boolean(orch.desktopService.readOnly || s.readOnlyMode);
      if (effectiveRo) {
        return {
          ok: false,
          statusCode: 403,
          error: 'Launch Remote Desktop is disabled while Read-Only mode is active.',
        };
      }
      const snap = orch.meshcentral.getSnapshot();
      if (!snap.enabled || snap.state !== 'running') {
        return {
          ok: false,
          statusCode: 503,
          error: `MeshCentral is not running (state: ${snap.state}).`,
        };
      }
      if (!orch.desktopService.meshctrl) {
        return {
          ok: false,
          statusCode: 503,
          error: 'MeshCentral client is not available.',
        };
      }
      const startedAt = Date.now();
      try {
        const created = await orch.desktopService.meshctrl.createShare({
          requestHost: requestHost ?? null,
        });
        orch.desktopService._telemetry.remoteSessionsCreated += 1;
        orch.auditLog.record(
          {
            clientIp: clientIp || '127.0.0.1',
            httpMethod: 'POST',
            transport: 'desktop',
            path: '/api/desktop/remote/launch',
            rpcMethod: 'dashboard/remote_launch',
            toolName: 'remote_desktop_launch',
            argsSummary: JSON.stringify({
              nodeId: created.nodeId,
              durationMinutes: created.durationMinutes,
              type: created.type,
              interactive: created.interactive,
              consent: created.consent,
            }),
            statusCode: 200,
            durationMs: Date.now() - startedAt,
            outcome: 'allowed',
            note: `Created share ${created.shareId} (URL redacted)`,
          },
          orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
        );
        return {
          ok: true,
          statusCode: 200,
          url: created.url,
          shareId: created.shareId,
          expiresAt: created.expiresAt,
          nodeId: created.nodeId,
        };
      } catch (err) {
        const { redactMeshCentralLog } = await import('../local-desktop/meshcentral-manager.js');
        const message = redactMeshCentralLog(err instanceof Error ? err.message : String(err), [
          orch.meshcentral.getPaths().loginKeyFile,
        ]);
        return {
          ok: false,
          statusCode: 503,
          error: message,
        };
      }
    },
    listRemoteDesktopDevices: async () => {
      const snap = orch.meshcentral.getSnapshot();
      if (!snap.enabled || snap.state !== 'running' || !orch.desktopService.meshctrl) {
        return {
          ok: true,
          devices: [],
          localNodeId: snap.localNodeId,
          agentEnrolled: snap.agentEnrolled,
          agentOnline: snap.agentOnline,
          meshcentralState: snap.state,
        };
      }
      try {
        const devices = await orch.desktopService.meshctrl.listDevices();
        const updatedSnap = orch.meshcentral.getSnapshot();
        return {
          ok: true,
          devices,
          localNodeId: updatedSnap.localNodeId,
          agentEnrolled: updatedSnap.agentEnrolled,
          agentOnline: updatedSnap.agentOnline,
          meshcentralState: updatedSnap.state,
        };
      } catch (err) {
        return {
          ok: false,
          devices: [],
          localNodeId: snap.localNodeId,
          agentEnrolled: snap.agentEnrolled,
          agentOnline: snap.agentOnline,
          meshcentralState: snap.state,
          error: (await import('../local-desktop/meshcentral-manager.js')).redactMeshCentralLog(
            err instanceof Error ? err.message : String(err),
            [orch.meshcentral.getPaths().loginKeyFile]
          ),
        };
      }
    },
    listRemoteDesktopShares: async () => {
      const snap = orch.meshcentral.getSnapshot();
      if (!snap.enabled || snap.state !== 'running' || !orch.desktopService.meshctrl) {
        return {
          ok: true,
          shares: [],
          nodeId: snap.localNodeId,
          meshcentralState: snap.state,
        };
      }
      try {
        const res = await orch.desktopService.meshctrl.listShares();
        return {
          ok: true,
          nodeId: res.nodeId,
          meshcentralState: snap.state,
          shares: res.shares.map((s) => ({
            shareId: s.shareId,
            name: s.name,
            type: s.type,
            viewOnly: s.viewOnly,
            consent: s.consent,
            startTime: s.startTime,
            expiresAt: s.expiresAt,
            durationMinutes: s.durationMinutes,
          })),
        };
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        if (/not enrolled/i.test(rawMsg)) {
          return {
            ok: true,
            shares: [],
            nodeId: null,
            meshcentralState: snap.state,
          };
        }
        return {
          ok: false,
          shares: [],
          nodeId: snap.localNodeId,
          meshcentralState: snap.state,
          error: (await import('../local-desktop/meshcentral-manager.js')).redactMeshCentralLog(rawMsg, [
            orch.meshcentral.getPaths().loginKeyFile,
          ]),
        };
      }
    },
    revokeRemoteDesktopShare: async ({ shareId, clientIp }) => {
      const cleaned = String(shareId ?? '').trim();
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(cleaned)) {
        return {
          ok: false,
          statusCode: 400,
          error: 'Invalid shareId. Must be 4–64 alphanumeric, hyphen, or underscore characters.',
        };
      }
      const snap = orch.meshcentral.getSnapshot();
      if (!snap.enabled || snap.state !== 'running' || !orch.desktopService.meshctrl) {
        return {
          ok: false,
          statusCode: 503,
          error: `MeshCentral is not running (state: ${snap.state}).`,
        };
      }
      const startedAt = Date.now();
      try {
        const res = await orch.desktopService.meshctrl.revokeShare(cleaned);
        orch.auditLog.record(
          {
            clientIp: clientIp || '127.0.0.1',
            httpMethod: 'POST',
            transport: 'desktop',
            path: '/api/desktop/remote/revoke',
            rpcMethod: 'dashboard/remote_revoke',
            toolName: 'remote_desktop_share_revoke',
            argsSummary: JSON.stringify({ nodeId: res.nodeId, shareId: res.shareId }),
            statusCode: 200,
            durationMs: Date.now() - startedAt,
            outcome: 'allowed',
            note: `Revoked active share link ${res.shareId}`,
          },
          orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
        );
        return { ok: true, statusCode: 200, shareId: res.shareId, nodeId: res.nodeId };
      } catch (err) {
        const { redactMeshCentralLog } = await import('../local-desktop/meshcentral-manager.js');
        const msg = redactMeshCentralLog(err instanceof Error ? err.message : String(err), [
          orch.meshcentral.getPaths().loginKeyFile,
        ]);
        return { ok: false, statusCode: 503, error: msg };
      }
    },
    getMeshCentralLogs: async ({ limit = 100 } = {}) => {
      const { redactMeshCentralLog } = await import('../local-desktop/meshcentral-manager.js');
      const snap = orch.meshcentral.getSnapshot();
      const keyFile = orch.meshcentral.getPaths().loginKeyFile;
      const allLogs = orch.meshcentral.getLogs();
      const sliced = allLogs.slice(-limit).map((entry) => ({
        timestamp: entry.timestamp,
        stream: entry.stream,
        text: redactMeshCentralLog(entry.text, [keyFile]),
      }));
      return {
        ok: true,
        state: snap.state,
        total: allLogs.length,
        logs: sliced,
      };
    },
    installRemoteDesktopAgent: async ({ isLoopback }) => {
      if (orch._desktopOpPromise) {
        return {
          ok: false,
          statusCode: 409,
          error: 'Another Remote Desktop operation is already in progress. Please wait and retry.',
        };
      }
      const { installLocalMeshAgent } = await import('../local-desktop/meshagent-installer.js');
      const op = installLocalMeshAgent({
        manager: orch.meshcentral,
        client: orch.desktopService.meshctrl,
        isLoopback,
        dashboardPort: orch.dashboard.getPort() || orch.config.dashboardPort,
        tailscaleBin: orch.config.tailscaleBin,
        elevatedHelper: orch.elevatedHelper,
      });
      orch._desktopOpPromise = op;
      try {
        return await op;
      } finally {
        if (orch._desktopOpPromise === op) orch._desktopOpPromise = null;
      }
    },
    uninstallRemoteDesktopAgent: async ({ isLoopback }) => {
      if (orch._desktopOpPromise) {
        return {
          ok: false,
          statusCode: 409,
          error: 'Another Remote Desktop operation is already in progress. Please wait and retry.',
        };
      }
      const { uninstallLocalMeshAgent } = await import('../local-desktop/meshagent-installer.js');
      const op = uninstallLocalMeshAgent({
        manager: orch.meshcentral,
        client: orch.desktopService.meshctrl,
        isLoopback,
        dashboardPort: orch.dashboard.getPort() || orch.config.dashboardPort,
        elevatedHelper: orch.elevatedHelper,
      });
      orch._desktopOpPromise = op;
      try {
        return await op;
      } finally {
        if (orch._desktopOpPromise === op) orch._desktopOpPromise = null;
      }
    },
    revokeAllRemoteDesktopShares: async ({ clientIp } = {}) => {
      const snap = orch.meshcentral.getSnapshot();
      if (!snap.enabled || snap.state !== 'running') {
        return {
          ok: false,
          statusCode: 503,
          error: `MeshCentral is not running (state: ${snap.state}).`,
        };
      }
      const startedAt = Date.now();
      /** @type {number} */
      let revoked;
      /** @type {string | null} */
      let nodeId;
      if (orch.desktopService.meshctrl) {
        try {
          const res = await orch.desktopService.meshctrl.revokeAllShares();
          revoked = res.revoked;
          nodeId = res.nodeId;
        } catch {
          const fallback = await orch.meshcentral.revokeAllActiveShares();
          revoked = fallback.revoked;
          nodeId = orch.meshcentral.getSnapshot().localNodeId;
        }
      } else {
        const fallback = await orch.meshcentral.revokeAllActiveShares();
        revoked = fallback.revoked;
        nodeId = orch.meshcentral.getSnapshot().localNodeId;
      }
      orch.auditLog.record(
        {
          clientIp: clientIp || '127.0.0.1',
          httpMethod: 'POST',
          transport: 'desktop',
          path: '/api/desktop/remote/revoke-all',
          rpcMethod: 'dashboard/remote_revoke_all',
          toolName: 'remote_desktop_revoke_all',
          argsSummary: JSON.stringify({ nodeId, revoked }),
          statusCode: 200,
          durationMs: Date.now() - startedAt,
          outcome: 'allowed',
          note: `Revoked ${revoked} active share link(s)`,
        },
        orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
      );
      return { ok: true, statusCode: 200, revoked, nodeId };
    },
    restartMeshCentral: async () => {
      if (orch._desktopOpPromise) {
        const err = new Error('Another Remote Desktop operation is already in progress.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
        throw err;
      }
      const op = orch.meshcentral.restart();
      orch._desktopOpPromise = op;
      try {
        await op;
      } finally {
        if (orch._desktopOpPromise === op) orch._desktopOpPromise = null;
      }
      return { status: orch.meshcentral.getSnapshot() };
    },
    getConnectorDashboardState: async () => {
      const s = orch.settingsStore.get();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      await orch.connectorService._beforeListTools();
      return {
        services: orch._getServiceStatuses(),
        navServices: orch._getServiceStatuses(),
        enabled: orch.connectorService.enabled,
        state: orch.connectorService.state,
        readOnly: orch.connectorService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        enableOpenApi: Boolean(s.services?.connector?.enableOpenApi),
        disabledTools: Array.from(orch.connectorService.disabledTools),
        tools: orch.connectorService.listRegisteredTools(),
        availableTools: orch.connectorService.listActiveTools(),
        registeredTools: orch.connectorService.listRegisteredTools(),
        extraTools: orch.connectorService.getExtraToolsStatus(),
        audit: orch.auditLog.getRecent(80).filter((e) => String(e.transport) === 'connector'),
        urls: {
          sharedPublicMcp: allUrls.sharedPublicMcp,
          sharedLocalMcp: allUrls.sharedLocalMcp,
          openApiUrl: allUrls.connectorOpenApiUrl,
        },
        dashboardBaseUrl: allUrls.dashboard,
        linkMode: s.linkMode,
        proxy: orch.proxy.getStats(),
        telemetry: orch.connectorService.getTelemetry(),
        connectorSettings: orch.settingsStore.getPublic().services.connector,
        connections: orch.connectorService
          .getConnectionStore()
          .listPublic()
          .map((c) => ({ ...c, circuit: orch.connectorService.getCircuitState(c.id) })),
        federatedServers: orch.connectorService.getMcpFederation().getStatus(),
        webhookEvents: orch.connectorService.listInboundWebhookEvents({ limit: 50 }),
        credentialProfiles: orch.connectorService.listCredentialProfiles(),
        publicOrigin: (() => {
          const pubUrl = allUrls.sharedPublicMcp || allUrls.sharedLocalMcp || '';
          try {
            return pubUrl ? new URL(pubUrl).origin : '';
          } catch {
            return '';
          }
        })(),
        taskAgent: resolveTaskAgentSettings(s, 'connector'),
        agent: await orch.llmRouter.probeAll({ force: false, serviceId: 'connector' }).catch(() => null),
        userSettings: orch.settingsStore.getPublic(),
        collapsedSections: s.dashboardCollapsedSections ?? {},
        paused: orch.proxy.isPaused(),
      };
    },
    updateConnectorSettings: async (patch) => {
      await orch.applySettings({ services: { connector: patch } });
      return { ok: true, settings: orch.settingsStore.getPublic().services.connector };
    },
    connectorUpsert: async (connInput) => {
      const saved = await orch.connectorService.getConnectionStore().upsert(connInput, { allowSecrets: false });
      return { connection: orch.connectorService.getConnectionStore().toPublic(saved) };
    },
    connectorSetSecrets: async (id, secrets) => {
      if (secrets && typeof secrets === 'object' && 'serviceAccountJson' in secrets && secrets.serviceAccountJson) {
        const saved = await orch.connectorService.importServiceAccountJson(
          id,
          /** @type {string | Record<string, unknown>} */ (secrets.serviceAccountJson)
        );
        return { connection: orch.connectorService.getConnectionStore().toPublic(saved) };
      }
      const saved = await orch.connectorService.getConnectionStore().setSecrets(id, secrets);
      return { connection: orch.connectorService.getConnectionStore().toPublic(saved) };
    },
    getDbDashboardState: async () => {
      const s = orch.settingsStore.get();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      const status = orch.dbService.getStatus();
      return {
        services: orch._getServiceStatuses(),
        status,
        enabled: orch.dbService.enabled,
        state: orch.dbService.state,
        readOnly: orch.dbService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        enableOpenApi: Boolean(s.services?.db?.enableOpenApi),
        disabledTools: Array.from(orch.dbService.disabledTools),
        settings: orch.settingsStore.getPublic(),
        tools: orch.dbService.listRegisteredTools(),
        extraTools: orch.dbService.getExtraToolsStatus(),
        audit: orch.auditLog
          .getRecent(80)
          .filter((e) => String(e.transport) === 'db' || String(e.toolName || '').startsWith('db_')),
        pendingApprovals: orch.approvalQueue.getPending(),
        urls: {
          sharedPublicMcp: allUrls.sharedPublicMcp,
          sharedLocalMcp: allUrls.sharedLocalMcp,
          openApiUrl: allUrls.dbOpenApiUrl,
        },
        proxy: orch.proxy.getStats(),
        collapsedSections: s.dashboardCollapsedSections ?? {},
        paused: orch.proxy.isPaused(),
      };
    },
    updateDbSettings: async (patch) => {
      await orch.applySettings({ services: { db: patch } });
      return { ok: true, settings: orch.settingsStore.getPublic().services.db };
    },
    dbUpsert: async (connInput) => {
      const connection = await orch.dbService.getConnectionStore().upsert(connInput);
      return { connection };
    },
    dbSetSecrets: async (id, secrets) => {
      const connection = await orch.dbService.getConnectionStore().setSecrets(id, secrets);
      return { connection };
    },
    dbDelete: async (id) => orch.dbService.getConnectionStore().delete(id),
    dbToggle: async (id, enabled) => {
      const connection = await orch.dbService.getConnectionStore().toggle(id, enabled);
      return { connection };
    },
    dbTest: async (id) => orch.dbService.testConnection(id),
    getSshDashboardState: async () => {
      const s = orch.settingsStore.get();
      const sshCfg = orch.sshService.hostStore.getSettings();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      return {
        services: orch._getServiceStatuses(),
        enabled: orch.sshService.enabled,
        state: orch.sshService.state,
        readOnly: orch.sshService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        openApiEnabled: Boolean(/** @type {any} */ (sshCfg).enableOpenApi),
        openApiUrl: allUrls.sshOpenApiUrl,
        settings: sshCfg,
        sharedSettings: orch.settingsStore.getPublic(),
        hosts: orch.sshService.hostStore.listHosts({ forAi: false }),
        tools: orch.sshService.listRegisteredTools(),
        telemetry: orch.sshService.getHealth().details?.telemetry || {},
        auditEntries: orch.auditLog
          .getRecent(80)
          .filter((e) => String(e.transport) === 'ssh' || String(e.toolName || '').startsWith('ssh_')),
        dashboardSections: s.dashboardCollapsedSections ?? {},
        paused: orch.proxy.isPaused(),
      };
    },
    updateSshSettings: async (patch) => {
      await orch.applySettings(/** @type {any} */ ({ services: { ssh: patch } }));
      return { ok: true, settings: orch.sshService.hostStore.getSettings() };
    },
    sshUpsertHost: async (host) => {
      const saved = await orch.sshService.hostStore.upsertHost(host);
      return /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (saved));
    },
    sshDeleteHost: async (id) => {
      orch.authCooldown.clearTarget('ssh', id);
      orch.sshService.sshClient.evictHost?.(id);
      return orch.sshService.hostStore.deleteHost(id);
    },
    sshSetSecrets: async (id, secrets, opts) => {
      await orch.sshService.hostStore.setHostSecrets(id, /** @type {any} */ (secrets), /** @type {any} */ (opts));
      orch.authCooldown.clearTarget('ssh', id);
      return { ok: true };
    },
    sshTestHost: async (id, opts) => {
      const host = orch.sshService.hostStore.resolveHost(id);
      if (!host) throw new Error(`Unknown SSH host "${id}".`);
      return orch.sshService.sshClient.testConnection(host, opts);
    },
    sshImportConfig: async (opts) => {
      let rawText = opts.content;
      if (!rawText && opts.format === 'ssh-config') {
        rawText = await readFile(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
      }
      if (!rawText) throw new Error('No SSH config or Ansible inventory content provided.');
      if (opts.format === 'ansible') {
        const { parseAnsibleInventory } = await import('../local-ssh/config-importer.js');
        const parsed = parseAnsibleInventory(rawText);
        const res = await orch.sshService.hostStore.importHosts(parsed.hosts, parsed.groups);
        return { ...res, warnings: parsed.warnings };
      }
      const { parseSshConfig } = await import('../local-ssh/config-importer.js');
      const parsed = await parseSshConfig(rawText);
      const res = await orch.sshService.hostStore.importHosts(parsed.hosts);
      return { ...res, warnings: parsed.warnings };
    },
    sshExecBatch: async (hostIds, command) => {
      const startedAt = Date.now();
      if (orch.sshService.readOnly || orch.settingsStore.get().readOnlyMode) {
        orch.sshService._telemetry.blockedRequests += 1;
        const err = new Error('SSH batch execution is blocked while Local SSH or global Read-Only mode is active.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
        throw err;
      }
      const targets = hostIds.slice(0, 10);
      const concurrency = Math.min(3, Math.max(1, targets.length));
      const results = await runWithConcurrency(targets, concurrency, async (ref) => {
        const host = orch.sshService.hostStore.resolveHost(ref);
        if (!host) {
          orch.sshService._telemetry.blockedRequests += 1;
          return { ok: false, hostId: ref, host: ref, stderr: 'Host not found', exitCode: -1 };
        }
        if (host.enabled === false) {
          orch.sshService._telemetry.blockedRequests += 1;
          return { ok: false, hostId: host.id, host: host.name, stderr: 'Host is disabled', exitCode: -1 };
        }
        try {
          const r = await orch.sshService.sshClient.execCommand(host, command);
          orch.sshService._telemetry.commandsExecuted += 1;
          return { ok: r.exitCode === 0, hostId: host.id, host: host.name, ...r };
        } catch (err) {
          return {
            ok: false,
            hostId: host.id,
            host: host.name,
            stderr: err instanceof Error ? err.message : String(err),
            exitCode: -1,
          };
        }
      });
      const failedHostIds = results.filter((r) => !r.ok).map((r) => String(r.hostId));
      const succeeded = results.length - failedHostIds.length;
      orch.auditLog.record({
        toolName: 'dashboard_ssh_exec_batch',
        transport: 'ssh',
        clientIp: '127.0.0.1',
        path: '/api/ssh/exec-batch',
        statusCode: failedHostIds.length === 0 ? 200 : 207,
        httpMethod: 'POST',
        rpcMethod: 'dashboard/ssh_exec_batch',
        argsSummary: `${targets.length} host(s): ${String(command).slice(0, 120)}`,
        outcome: failedHostIds.length === 0 ? 'allowed' : 'error',
        durationMs: Date.now() - startedAt,
        note: `${succeeded}/${results.length} succeeded`,
      });
      return {
        ok: failedHostIds.length === 0,
        total: results.length,
        succeeded,
        failed: failedHostIds.length,
        failedHostIds,
        durationMs: Date.now() - startedAt,
        results,
      };
    },
    getAutomationDashboardState: async () => {
      const s = orch.settingsStore.get();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      const status = orch.automationService.getStatus();
      const store = orch.automationService.getWorkflowStore();
      const runner = orch.automationService.getWorkflowRunner();
      const scheduler = orch.automationService.getScheduler();
      const { serializeWorkflowDocument } = await import('../local-automation/schema.js');
      const workflows = store.list().map((wf) => {
        const analysis = runner.analyzeWorkflow(wf);
        return {
          id: wf.id,
          name: wf.name,
          description: wf.description,
          enabled: wf.enabled,
          exposeAsTool: wf.exposeAsTool,
          stepCount: wf.steps.length,
          writeStepCount: analysis.writeSteps.length,
          requiredScopes: analysis.requiredScopes,
          schedule: wf.schedule ?? null,
          sourceYaml: serializeWorkflowDocument(wf, 'yaml'),
          definition: wf,
        };
      });
      return {
        services: orch._getServiceStatuses(),
        status,
        enabled: orch.automationService.enabled,
        state: orch.automationService.state,
        readOnly: orch.automationService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        enableOpenApi: Boolean(s.services?.automation?.enableOpenApi),
        disabledTools: Array.from(orch.automationService.disabledTools),
        settings: orch.settingsStore.getPublic(),
        tools: orch.automationService.listRegisteredTools(),
        extraTools: orch.automationService.getExtraToolsStatus(),
        workflows,
        schedules: scheduler.listSchedules(),
        activeRuns: runner.getActiveRuns(),
        recentRuns: store.listRuns({ limit: 30 }),
        audit: orch.auditLog
          .getRecent(80)
          .filter(
            (e) =>
              String(e.transport) === 'automation' ||
              String(e.toolName || '').startsWith('automation_') ||
              String(e.toolName || '').startsWith('macro_')
          ),
        recentToolCalls: orch.auditLog
          .getRecent(80)
          .filter(
            (e) =>
              e.outcome === 'allowed' &&
              e.toolName &&
              !String(e.toolName).startsWith('automation_') &&
              !String(e.toolName).startsWith('macro_')
          )
          .slice(0, 25)
          .map((e, idx) => ({
            id: String(e.id || `call-${idx}`),
            ts: String(e.timestamp || ''),
            timestamp: String(e.timestamp || ''),
            service: String(e.transport || 'browser'),
            transport: String(e.transport || 'browser'),
            toolName: String(e.toolName || ''),
            argsSummary: String(e.argsSummary || ''),
            argsPayload: e.argsPayload,
            outcome: String(e.outcome || ''),
            statusCode: typeof e.statusCode === 'number' ? e.statusCode : undefined,
            clientIp: String(e.clientIp || ''),
            durationMs: typeof e.durationMs === 'number' ? e.durationMs : undefined,
            note: String(e.note || ''),
            rpcMethod: String(e.rpcMethod || ''),
          })),
        pendingApprovals: orch.approvalQueue.getPending(),
        openApiUrl: allUrls.automationOpenApiUrl,
        urls: {
          sharedPublicMcp: allUrls.sharedPublicMcp,
          sharedLocalMcp: allUrls.sharedLocalMcp,
          openApiUrl: allUrls.automationOpenApiUrl,
        },
        proxy: orch.proxy.getStats(),
        collapsedSections: s.dashboardCollapsedSections ?? {},
        paused: orch.proxy.isPaused(),
      };
    },
    updateAutomationSettings: async (patch) => {
      await orch.applySettings({ services: { automation: patch } });
      return { ok: true, settings: orch.settingsStore.getPublic().services.automation };
    },
    automationSaveWorkflow: async (payload) => {
      const store = orch.automationService.getWorkflowStore();
      const format = payload.format === 'json' ? 'json' : 'yaml';
      const saved = store.upsert(typeof payload.source === 'string' ? payload.source : (payload.workflow ?? payload), {
        format,
      });
      orch.automationService.syncWorkflows();
      return { workflow: saved };
    },
    automationRotateWebhookSecret: async (id) => {
      if (!orch.automationService) throw new Error('Local Automation service is not enabled.');
      return orch.automationService.rotateWebhookSecret(id);
    },
    automationDeleteWebhookSecret: async (id) => {
      if (!orch.automationService) throw new Error('Local Automation service is not enabled.');
      return orch.automationService.deleteWebhookSecret(id);
    },
    automationDeleteWorkflow: async (id) => {
      const deleted = orch.automationService.getWorkflowStore().delete(id);
      if (deleted) orch.automationService.deleteWebhookSecret(id);
      orch.automationService.syncWorkflows();
      return { deleted, id };
    },
    automationDryRunWorkflow: async (id, inputs = {}) => {
      const wf = orch.automationService.getWorkflowStore().get(id);
      if (!wf) throw new Error(`Workflow "${id}" not found.`);
      const plan = orch.automationService.getWorkflowRunner().dryRun(wf, inputs);
      return { plan };
    },
    automationRunWorkflow: async (id, inputs = {}) => {
      const wf = orch.automationService.getWorkflowStore().get(id);
      if (!wf) throw new Error(`Workflow "${id}" not found.`);
      const runner = orch.automationService.getWorkflowRunner();
      const analysis = runner.analyzeWorkflow(wf);
      const run = await runner.run(wf, {
        inputs,
        trigger: 'manual',
        callerScopes: [...analysis.requiredScopes, 'automation:read', 'automation:write'],
      });
      return { run };
    },
    automationCancelRun: async (runId) => {
      const cancelled = orch.automationService.getWorkflowRunner().cancelRun(runId);
      return { cancelled, runId };
    },
    automationToggleSchedule: async (id, enabled) => {
      const store = orch.automationService.getWorkflowStore();
      const wf = store.get(id);
      if (!wf) throw new Error(`Workflow "${id}" not found.`);
      if (!wf.schedule) throw new Error(`Workflow "${id}" does not define a schedule.`);
      const updated = store.updateSchedule(id, { enabled: Boolean(enabled) });
      orch.automationService.syncWorkflows();
      return { id: updated.id, enabled: Boolean(updated.schedule?.enabled) };
    },
    connectorDelete: async (id) => {
      await orch.connectorService.getConnectionStore().delete(id);
      return { deleted: true, id };
    },
    connectorToggle: async (id, enabled) => {
      const saved = await orch.connectorService.getConnectionStore().toggle(id, enabled);
      return { connection: orch.connectorService.getConnectionStore().toPublic(saved) };
    },
    connectorTest: async (id) => {
      return /** @type {Promise<Record<string, unknown>>} */ (
        orch.connectorService.callTool('connection_test', { id }, { scopes: ['connector:read'] })
      );
    },
    connectorActionMutate: async (payload) => {
      const connId = typeof payload.connectionId === 'string' ? payload.connectionId : '';
      const op = payload.op === 'delete' ? 'delete' : 'upsert';
      if (op === 'delete') {
        const actionId = typeof payload.actionId === 'string' ? payload.actionId : '';
        const saved = await orch.connectorService.getConnectionStore().deleteAction(connId, actionId);
        return { connection: orch.connectorService.getConnectionStore().toPublic(saved) };
      }
      const saved = await orch.connectorService
        .getConnectionStore()
        .upsertAction(connId, /** @type {Record<string, unknown>} */ (payload.action ?? {}));
      return { connection: orch.connectorService.getConnectionStore().toPublic(saved) };
    },
    connectorOauthStart: async (id, redirectUri) => {
      const conn = orch.connectorService.getConnectionStore().get(id);
      if (!conn) throw new Error(`Connection "${id}" not found.`);
      const { url } = orch.connectorService.getOAuthManager().startAuthorization(conn, redirectUri);
      return { authorizeUrl: url };
    },
    connectorOauthCallback: async (params) => {
      const res = await orch.connectorService.getOAuthManager().handleCallback(params);
      if (!res.ok) {
        throw new Error(res.error || 'OAuth authorization failed.');
      }
      return { connectionId: res.connectionId };
    },
    connectorOauthDisconnect: async (id) => {
      const conn = orch.connectorService.getConnectionStore().get(id);
      if (!conn) throw new Error(`Connection "${id}" not found.`);
      await orch.connectorService.getOAuthManager().disconnect(conn);
      return { disconnected: true, id };
    },
    getConnectorMcpStatus: async () => {
      return { servers: orch.connectorService.getMcpFederation().getStatus() };
    },
    refreshConnectorMcp: async (id) => {
      const tools = await orch.connectorService.getMcpFederation().refreshTools(id);
      orch.connectorService._syncProjectedMcpTools();
      return { id, toolCount: tools.length, tools: tools.map((t) => t.upstreamName) };
    },
    connectorPolicyDryRun: async (payload) => {
      return orch.connectorService.policyDryRun(payload);
    },
    connectorPlayground: async (payload) => {
      return orch.connectorService.executePlaygroundRequest(payload);
    },
    connectorClearCache: async (connectionId) => {
      return orch.connectorService.clearHttpCache(connectionId);
    },
    connectorResetCircuit: async (connectionId) => {
      return orch.connectorService.resetCircuit(connectionId);
    },
    connectorAckWebhookEvent: async (eventId) => {
      const event = orch.connectorService.ackInboundWebhookEvent(eventId);
      if (!event) throw new Error(`Inbound webhook event "${eventId}" not found.`);
      return { event };
    },
    connectorReplayWebhookEvent: async (eventId) => {
      const event = orch.connectorService.replayInboundWebhookEvent(eventId);
      if (!event) throw new Error(`Inbound webhook event "${eventId}" not found.`);
      return { event };
    },
    connectorListCredentials: async () => {
      return { credentialProfiles: orch.connectorService.listCredentialProfiles() };
    },
    connectorUpsertCredential: async (profileInput) => {
      const saved = await orch.connectorService.upsertCredentialProfile(profileInput);
      return { credentialProfile: saved };
    },
    connectorSetCredentialSecrets: async (id, secrets) => {
      const saved = await orch.connectorService.setCredentialProfileSecrets(id, secrets);
      return { credentialProfile: saved };
    },
    connectorDeleteCredential: async (id) => {
      await orch.connectorService.deleteCredentialProfile(id);
      return { deleted: true, id };
    },
    connectorCreateCredentialFromConnection: async (payload) => {
      const connectionId = typeof payload?.connectionId === 'string' ? payload.connectionId : '';
      return orch.connectorService.createCredentialProfileFromConnection(connectionId, {
        id:
          typeof payload?.profileId === 'string'
            ? payload.profileId
            : typeof payload?.id === 'string'
              ? payload.id
              : undefined,
        name:
          typeof payload?.profileName === 'string'
            ? payload.profileName
            : typeof payload?.name === 'string'
              ? payload.name
              : undefined,
        allowedTokenOrigins: Array.isArray(payload?.allowedTokenOrigins)
          ? payload.allowedTokenOrigins.map(String)
          : undefined,
        bindSourceConnection: typeof payload?.bindSourceConnection === 'boolean' ? payload.bindSourceConnection : true,
      });
    },
    disconnectConnectorMcp: async (id) => {
      await orch.connectorService.getMcpFederation().disconnect(id);
      orch.connectorService._syncProjectedMcpTools();
      return { disconnected: true, id };
    },
    getDownloadDashboardState: async () => {
      const s = orch.settingsStore.get();
      const activeSecret = orch.keyringStore.keys.length > 0 ? orch.keyringStore.getActiveSecret() : '';
      const allUrls = orch._buildServiceUrls(activeSecret);
      await orch.downloadService._beforeListTools();
      const mdmSnap = orch.mdmManager.getSnapshot();
      /** @type {import('../local-download/mdm-client.js').MdmListAnswer} */
      let liveList = { downloads: [], speed: 0, queues: ['main'], categories: [], free: 0 };
      if (mdmSnap.state === 'running') {
        liveList = await orch.mdmManager
          .getIpcClient()
          .list()
          .catch(() => liveList);
      }
      return {
        services: orch._getServiceStatuses(),
        readOnly: orch.downloadService.readOnly || s.readOnlyMode,
        globalReadOnly: s.readOnlyMode,
        advancedMode: Boolean(s.dashboardAdvancedMode),
        enableOpenApi: Boolean(s.services?.download?.enableOpenApi),
        disabledTools: Array.from(orch.downloadService.disabledTools),
        availableTools: orch.downloadService.listActiveTools(),
        registeredTools: orch.downloadService.listRegisteredTools(),
        extraTools: orch.downloadService.getExtraToolsStatus(),
        audit: orch.auditLog.getRecent(80).filter((e) => String(e.transport) === 'download'),
        urls: {
          sharedPublicMcp: allUrls.sharedPublicMcp,
          sharedLocalMcp: allUrls.sharedLocalMcp,
          openApiUrl: allUrls.downloadOpenApiUrl,
        },
        linkMode: s.linkMode,
        proxy: orch.proxy.getStats(),
        telemetry: orch.downloadService.getTelemetry(),
        downloadSettings: s.services.download,
        mdm: mdmSnap,
        downloads:
          s.services.download.redactUrlsInAudit !== false
            ? await (async () => {
                const { sanitizeUrlForAudit } = await import('../local-download/policy.js');
                return liveList.downloads.map((d) => ({
                  ...d,
                  url: d.url ? sanitizeUrlForAudit(String(d.url)) : d.url,
                }));
              })()
            : liveList.downloads,
        speed: liveList.speed,
        queues: liveList.queues,
        categories: liveList.categories,
        freeDiskBytes: liveList.free,
        mdmLogs: orch.mdmManager.getLogs(100),
        taskAgent: resolveTaskAgentSettings(s, 'download'),
        agent: await orch.llmRouter.probeAll({ force: false, serviceId: 'download' }).catch(() => null),
        settings: {
          dashboardSetupDismissed: s.dashboardSetupDismissed,
          dashboardSetupDismissedPages: s.dashboardSetupDismissedPages,
          dashboardSetupSteps: s.dashboardSetupSteps,
          dashboardCollapsedSections: s.dashboardCollapsedSections,
          dashboardAdvancedMode: Boolean(s.dashboardAdvancedMode),
        },
      };
    },
    updateDownloadSettings: async (patch) => {
      if (typeof patch.defaultDownloadDir === 'string') {
        const rawDir = patch.defaultDownloadDir.trim();
        if (rawDir) {
          if (/[\r\n\0]/.test(rawDir)) {
            const err = new Error('Invalid defaultDownloadDir: control characters are not permitted.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            throw err;
          }
          const safety = validateMountPathSafety(rawDir);
          if (!safety.safe) {
            const err = new Error(`Unsafe defaultDownloadDir: ${safety.reason || 'path is not permitted.'}`);
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            throw err;
          }
        }
      }
      if (Array.isArray(patch.allowedDownloadDirs)) {
        for (const item of patch.allowedDownloadDirs) {
          if (typeof item !== 'string') continue;
          const rawDir = item.trim();
          if (!rawDir) continue;
          if (/[\r\n\0]/.test(rawDir)) {
            const err = new Error('Invalid allowedDownloadDirs entry: control characters are not permitted.');
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            throw err;
          }
          const safety = validateMountPathSafety(rawDir);
          if (!safety.safe) {
            const err = new Error(
              `Unsafe allowedDownloadDirs entry "${rawDir}": ${safety.reason || 'path is not permitted.'}`
            );
            /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
            throw err;
          }
        }
      }
      const prevEnabled = Boolean(orch.settingsStore.get().services.download?.enabled);
      const updated = await orch.settingsStore.update({
        services: /** @type {any} */ ({ download: patch }),
      });
      const dl = updated.services.download;
      orch.downloadService.enabled = dl.enabled;
      orch.downloadService.trayEnabled = dl.trayEnabled;
      orch.downloadService.readOnly = dl.readOnly;
      orch.downloadService.disabledTools = new Set(dl.disabledTools);
      const { runtimeSettingsChanged } = orch.mdmManager.updateSettings(dl);
      if (dl.enabled && !prevEnabled) {
        await orch.downloadService.start().catch(() => {});
      } else if (!dl.enabled && prevEnabled) {
        await orch.downloadService.stop().catch(() => {});
      }
      /** @type {string | undefined} */
      let warning;
      if (orch._mdmInstallPromise || orch.mdmManager.getSnapshot().state === 'installing') {
        warning = 'MDM installation is in progress; restart deferred until install completes.';
      } else if (runtimeSettingsChanged || patch.restartMdm === true) {
        if (!dl.enabled || !dl.autoStartSidecar) {
          await orch.mdmManager.stop().catch(() => {});
        } else {
          try {
            await orch.mdmManager.restart();
          } catch (err) {
            warning = err instanceof Error ? err.message : String(err);
          }
        }
      }
      orch.downloadService.notifyToolsListChanged();
      orch.gateway.getUnifiedMcp().clearBridgeSessions();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return warning ? { ok: true, warning } : { ok: true };
    },
    listBrowserProfiles: async ({ engine } = {}) => {
      const settings = orch.settingsStore.get();
      const targetEngine =
        typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
      const profiles = await listNamedProfiles(orch.config.dataDir, targetEngine);
      return {
        ok: true,
        engine: targetEngine,
        activeProfile: settings.browserProfileName,
        profiles,
      };
    },
    createBrowserProfile: async ({ engine, name } = {}) => {
      const settings = orch.settingsStore.get();
      const targetEngine =
        typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
      const profileName = typeof name === 'string' ? name.trim().toLowerCase() : '';
      const dir = await createNamedProfile(orch.config.dataDir, targetEngine, profileName);
      const profiles = await listNamedProfiles(orch.config.dataDir, targetEngine);
      return { ok: true, engine: targetEngine, name: profileName, path: dir, profiles };
    },
    deleteBrowserProfile: async ({ engine, name } = {}) => {
      const settings = orch.settingsStore.get();
      const targetEngine =
        typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
      const profileName = typeof name === 'string' ? name.trim().toLowerCase() : '';
      const deleted = await deleteNamedProfile(orch.config.dataDir, targetEngine, profileName);
      if (deleted && settings.browserProfileName === profileName && settings.browserEngine === targetEngine) {
        await orch.applySettings({ browserProfileName: 'default' });
      }
      const profiles = await listNamedProfiles(orch.config.dataDir, targetEngine);
      return { ok: true, engine: targetEngine, name: profileName, deleted, profiles };
    },
    launchLocalChromeCdp: async ({ isLoopback, port } = {}) => {
      if (!isLoopback) {
        const err = new Error('Launching local Chrome for CDP is restricted to loopback requests.');
        /** @type {any} */ (err).statusCode = 403;
        throw err;
      }
      const parsedPort = Number.isInteger(port) ? Number(port) : 9222;
      const result = launchLocalChromeForCdp({ dataDir: orch.config.dataDir, port: parsedPort });
      return { ok: result.launched, ...result };
    },
    listBrowserStorageStates: async ({ engine } = {}) => {
      const settings = orch.settingsStore.get();
      const targetEngine =
        typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
      const states = await listStorageStates(orch.config.dataDir, targetEngine);
      return {
        ok: true,
        engine: targetEngine,
        activeStorageState: settings.storageStateName || '',
        states,
      };
    },
    importBrowserStorageState: async ({ engine, name, state, isLoopback } = {}) => {
      if (!isLoopback) {
        const err = new Error('Importing browser storage state is restricted to loopback requests.');
        /** @type {any} */ (err).statusCode = 403;
        throw err;
      }
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw new Error('Storage state must be a JSON object.');
      }
      const settings = orch.settingsStore.get();
      const targetEngine =
        typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
      const stateName = typeof name === 'string' ? name.trim().toLowerCase() : '';
      await writeStorageState(
        orch.config.dataDir,
        targetEngine,
        stateName,
        /** @type {Record<string, unknown>} */ (state)
      );
      const states = await listStorageStates(orch.config.dataDir, targetEngine);
      return { ok: true, engine: targetEngine, name: stateName, states };
    },
    exportBrowserStorageState: async ({ engine, name, isLoopback } = {}) => {
      if (!isLoopback) {
        const err = new Error('Exporting browser storage state is restricted to loopback requests.');
        /** @type {any} */ (err).statusCode = 403;
        throw err;
      }
      const settings = orch.settingsStore.get();
      const targetEngine =
        typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
      const stateName = typeof name === 'string' ? name.trim().toLowerCase() : '';
      const state = await readStorageState(orch.config.dataDir, targetEngine, stateName);
      return { ok: true, engine: targetEngine, name: stateName, state };
    },
    deleteBrowserStorageState: async ({ engine, name } = {}) => {
      const settings = orch.settingsStore.get();
      const targetEngine =
        typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : settings.browserEngine;
      const stateName = typeof name === 'string' ? name.trim().toLowerCase() : '';
      const deleted = await deleteStorageState(orch.config.dataDir, targetEngine, stateName);
      if (deleted && settings.storageStateName === stateName && settings.browserEngine === targetEngine) {
        await orch.applySettings({ storageStateName: null });
      }
      const states = await listStorageStates(orch.config.dataDir, targetEngine);
      return { ok: true, engine: targetEngine, name: stateName, deleted, states };
    },
    listBrowserTraces: () => {
      const traces = orch.browserAgent?.getRecentTraces?.() ?? [];
      return { count: traces.length, traces };
    },
    exportBrowserTraceAsRecipe: async ({ traceId, name, defaultParams, isLoopback }) => {
      if (!isLoopback) {
        const err = new Error('Exporting browser recipes to disk is restricted to loopback requests.');
        /** @type {any} */ (err).statusCode = 403;
        throw err;
      }
      const settings = orch.settingsStore.getReadOnly();
      if (settings.readOnlyMode || settings.services?.browser?.readOnly) {
        const err = new Error('Read-Only Mode is active. Saving exported browser recipes is blocked.');
        /** @type {any} */ (err).statusCode = 403;
        throw err;
      }
      const trace = orch.browserAgent?.getTrace?.(traceId) ?? null;
      if (!trace) {
        const err = new Error(`Browser trace "${traceId}" not found.`);
        /** @type {any} */ (err).statusCode = 404;
        throw err;
      }
      const exported = await exportTraceAsRecipe(trace, {
        name,
        defaultParams,
        recipeStore: orch.recipeStore,
        recipesDir: orch.config.dataDir,
      });
      return { ok: true, ...exported };
    },
    exportBrowserTraceAsAutomationYaml: ({ traceId, id, name, description }) => {
      const trace = orch.browserAgent?.getTrace?.(traceId) ?? null;
      if (!trace) {
        const err = new Error(`Browser trace "${traceId}" not found.`);
        /** @type {any} */ (err).statusCode = 404;
        throw err;
      }
      const exported = exportTraceAsAutomationYaml(trace, { id, name, description });
      return Promise.resolve({ ok: true, ...exported });
    },
    exportBrowserRecipesForBackup: async () => {
      const browserRecipes = orch.recipeStore?.exportAll?.() ?? [];
      const browserRecipeFiles = await readExportedBrowserRecipeFiles(orch.config.dataDir);
      return { browserRecipes, browserRecipeFiles };
    },
    restoreBrowserRecipesFromBackup: async ({ browserRecipes, browserRecipeFiles, mode }) => {
      if (orch.recipeStore) {
        if (mode === 'replace' && Array.isArray(browserRecipes)) {
          await orch.recipeStore.clear();
        }
        if (Array.isArray(browserRecipes)) {
          await orch.recipeStore.importAll(browserRecipes);
        }
      }
      await restoreExportedBrowserRecipeFiles(orch.config.dataDir, browserRecipeFiles, {
        replace: mode === 'replace',
      });
    },
    listBrowserSessions: () => {
      const sessions = orch.playwright.getSessions();
      return { count: sessions.length, sessions };
    },
    closeBrowserSession: ({ sessionId, isLoopback }) => {
      if (!isLoopback) {
        const err = new Error('Closing browser sessions is restricted to loopback requests.');
        /** @type {any} */ (err).statusCode = 403;
        throw err;
      }
      const settings = orch.settingsStore.getReadOnly();
      if (settings.readOnlyMode || settings.services?.browser?.readOnly) {
        const err = new Error('Read-Only Mode is active. Closing browser sessions is blocked.');
        /** @type {any} */ (err).statusCode = 403;
        throw err;
      }
      return orch.playwright.sessionRegistry.closeSession(sessionId);
    },
    installMdmSidecar: async ({ isLoopback, version } = {}) => {
      if (!isLoopback) {
        return {
          ok: false,
          statusCode: 403,
          reason: 'loopback_required',
          manualCommand: 'npm run setup:mdm',
          error: 'MDM installation must be triggered from loopback (127.0.0.1) or via CLI: npm run setup:mdm',
        };
      }
      if (orch._mdmInstallPromise) {
        return orch._mdmInstallPromise;
      }
      const runInstall = (async () => {
        const wasRunning = orch.mdmManager.getSnapshot().state === 'running';
        await orch.mdmManager.stop().catch(() => {});
        orch.mdmManager.setInstalling(true);
        try {
          const { installMdmPortable } = await import('../local-download/mdm-installer.js');
          const res = await installMdmPortable({
            binDir: orch.config.mdmBinDir,
            ...(typeof version === 'string' && version.trim() ? { version: version.trim() } : {}),
          });
          orch.mdmManager.setInstalling(false);
          const dl = orch.settingsStore.get().services.download;
          if (dl.enabled && (dl.autoStartSidecar || wasRunning)) {
            await orch.mdmManager.start().catch(() => {});
          }
          return { ok: true, statusCode: 200, install: res, mdm: orch.mdmManager.getSnapshot() };
        } catch (err) {
          orch.mdmManager.setInstalling(false);
          return {
            ok: false,
            statusCode: 500,
            error: err instanceof Error ? err.message : String(err),
            mdm: orch.mdmManager.getSnapshot(),
          };
        } finally {
          orch._mdmInstallPromise = null;
        }
      })();
      orch._mdmInstallPromise = runInstall;
      return runInstall;
    },
    runMdmSelfCheck: async () => {
      const snap = orch.mdmManager.getSnapshot();
      if (!snap.installed || !snap.appBin) {
        return { ok: false, statusCode: 404, error: 'Mister Download Manager is not installed yet.' };
      }
      const { runMdmSelfCheck } = await import('../local-download/mdm-installer.js');
      const res = await runMdmSelfCheck(snap.appBin);
      return { ok: res.headlessReady, statusCode: 200, selfCheck: res };
    },
    updateMdmHelpers: async ({ isLoopback } = {}) => {
      if (!isLoopback) {
        return { ok: false, statusCode: 403, error: 'Helper updates must be run from loopback (127.0.0.1).' };
      }
      try {
        const res = await orch.mdmManager.getCliClient().updateHelpers();
        return { statusCode: 200, ...res };
      } catch (err) {
        return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
      }
    },
    restartMdmSidecar: async () => {
      if (orch._mdmInstallPromise || orch.mdmManager.getSnapshot().state === 'installing') {
        return {
          ok: false,
          statusCode: 409,
          error: 'MDM installation is currently in progress. Wait for install to finish before restarting.',
        };
      }
      try {
        await orch.mdmManager.restart();
        return { ok: true, statusCode: 200, mdm: orch.mdmManager.getSnapshot() };
      } catch (err) {
        return {
          ok: false,
          statusCode: 400,
          error: err instanceof Error ? err.message : String(err),
          mdm: orch.mdmManager.getSnapshot(),
        };
      }
    },
    getMdmLogs: async ({ limit = 100 } = {}) => {
      const { redactMdmLog } = await import('../local-download/mdm-manager.js');
      const snap = orch.mdmManager.getSnapshot();
      const all = orch.mdmManager.getLogs();
      const sliced = all.slice(-limit).map((entry) => ({
        timestamp: entry.timestamp,
        stream: entry.stream,
        text: redactMdmLog(entry.text),
      }));
      return { ok: true, state: snap.state, total: all.length, logs: sliced };
    },
    pickDownloadFolder: async ({ isLoopback } = {}) => {
      if (!isLoopback) {
        return { ok: false, statusCode: 403, error: 'Native folder picker is only available from loopback.' };
      }
      const { pickFolderNative } = await import('../local-folder/folder-picker.js');
      const chosen = await pickFolderNative();
      if (!chosen) return { ok: true, cancelled: true };
      const dl = orch.settingsStore.get().services.download;
      const { resolveAllowedDownloadDir } = await import('../local-download/policy.js');
      const dirCheck = resolveAllowedDownloadDir(chosen, { ...dl, defaultDownloadDir: chosen });
      if (!dirCheck.ok) {
        return { ok: false, statusCode: 400, error: dirCheck.reason };
      }
      return { ok: true, cancelled: false, path: dirCheck.dir };
    },
    addDownloadFromDashboard: async ({ url, name, dir, category, queue, later, clientIp } = {}) => {
      const s = orch.settingsStore.get();
      const dl = s.services.download;
      if (orch.downloadService.readOnly || s.readOnlyMode) {
        return {
          ok: false,
          statusCode: 403,
          error: 'Adding downloads is disabled while Read-Only mode is active.',
        };
      }
      const snap = orch.mdmManager.getSnapshot();
      if (snap.state !== 'running') {
        return { ok: false, statusCode: 503, error: `MDM sidecar is not running (state: ${snap.state}).` };
      }
      const { validateDownloadUrl, resolveAllowedDownloadDir, validateDownloadFilename } =
        await import('../local-download/policy.js');
      const urlCheck = await validateDownloadUrl(String(url ?? ''), dl, {
        resolveRedirects: dl.blockInternalUrls !== false,
      });
      if (!urlCheck.ok) {
        return { ok: false, statusCode: 400, error: urlCheck.reason };
      }
      const dirCheck = resolveAllowedDownloadDir(typeof dir === 'string' ? dir : undefined, dl);
      if (!dirCheck.ok) {
        return { ok: false, statusCode: 400, error: dirCheck.reason };
      }
      const nameCheck = validateDownloadFilename(typeof name === 'string' ? name : undefined);
      if (!nameCheck.ok) {
        return { ok: false, statusCode: 400, error: nameCheck.reason };
      }
      if (typeof dl.minFreeDiskBytes === 'number' && dl.minFreeDiskBytes > 0) {
        /** @type {number | null} */
        let freeBytes = null;
        try {
          const listRes = await orch.mdmManager.getIpcClient().list();
          if (typeof listRes.free === 'number' && Number.isFinite(listRes.free)) {
            freeBytes = listRes.free;
          }
        } catch {
          try {
            const sf = await statfs(dirCheck.dir);
            freeBytes = Number(sf.bavail) * Number(sf.bsize);
          } catch {
            return {
              ok: false,
              statusCode: 503,
              error: 'Unable to verify free disk space before starting download.',
            };
          }
        }
        const { checkMinFreeDisk } = await import('../local-download/policy.js');
        const diskCheck = checkMinFreeDisk(freeBytes ?? -1, dl);
        if (!diskCheck.ok) {
          return { ok: false, statusCode: 400, error: diskCheck.reason };
        }
      }
      const startedAt = Date.now();
      let res;
      try {
        res = await orch.mdmManager.getIpcClient().add({
          url: urlCheck.url,
          dir: dirCheck.dir,
          ...(nameCheck.name ? { name: nameCheck.name } : {}),
          ...(typeof category === 'string' && category ? { category } : {}),
          ...(typeof queue === 'string' && queue ? { queue } : {}),
          ...(typeof later === 'boolean' ? { later } : {}),
          silent: true,
        });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
        const statusCode = code === 'invalid_argument' ? 400 : 502;
        return { ok: false, statusCode, error: err instanceof Error ? err.message : String(err) };
      }
      orch.downloadService._telemetry.downloadsAdded += 1;
      const sanitized = orch.downloadService.sanitizeAuditArgs('download_add', {
        url: urlCheck.url,
        dir: dirCheck.dir,
      });
      orch.auditLog.record(
        {
          clientIp: clientIp || '127.0.0.1',
          httpMethod: 'POST',
          transport: 'download',
          path: '/api/download/add',
          rpcMethod: 'dashboard/download_add',
          toolName: 'download_add',
          argsSummary: JSON.stringify(sanitized).slice(0, 200),
          statusCode: 200,
          durationMs: Date.now() - startedAt,
          outcome: 'allowed',
          note: null,
        },
        orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
      );
      return { ok: true, statusCode: 200, result: res };
    },
    actDownloadFromDashboard: async ({ action, ids, clientIp } = {}) => {
      const validActions = new Set(['pause', 'start', 'remove', 'delete']);
      if (typeof action !== 'string' || !validActions.has(action)) {
        return { ok: false, statusCode: 400, error: `Invalid download action "${String(action ?? '')}".` };
      }
      const numericIds = Array.isArray(ids) ? ids.map(Number) : [];
      if (numericIds.length === 0 || numericIds.some((n) => !Number.isInteger(n) || n < 0)) {
        return { ok: false, statusCode: 400, error: 'ids must be a non-empty array of non-negative integers.' };
      }
      const s = orch.settingsStore.get();
      const effectiveRo = Boolean(orch.downloadService.readOnly || s.readOnlyMode);
      if (effectiveRo && action !== 'pause') {
        return {
          ok: false,
          statusCode: 403,
          error: `Action "${action}" is blocked while Read-Only mode is active.`,
        };
      }
      const snap = orch.mdmManager.getSnapshot();
      if (snap.state !== 'running') {
        return { ok: false, statusCode: 503, error: `MDM sidecar is not running (state: ${snap.state}).` };
      }
      const startedAt = Date.now();
      let res;
      try {
        res = await orch.mdmManager
          .getIpcClient()
          .act(/** @type {'pause' | 'start' | 'remove' | 'delete'} */ (action), numericIds);
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
        const statusCode = code === 'invalid_argument' ? 400 : 502;
        return { ok: false, statusCode, error: err instanceof Error ? err.message : String(err) };
      }
      orch.auditLog.record(
        {
          clientIp: clientIp || '127.0.0.1',
          httpMethod: 'POST',
          transport: 'download',
          path: '/api/download/action',
          rpcMethod: `dashboard/download_${String(action)}`,
          toolName: `download_${String(action)}`,
          argsSummary: JSON.stringify({ action, ids }),
          statusCode: 200,
          durationMs: Date.now() - startedAt,
          outcome: 'allowed',
          note: null,
        },
        orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
      );
      return { ok: true, statusCode: 200, result: res };
    },
    controlDownloadQueueFromDashboard: async ({ action, queue, clientIp } = {}) => {
      if (action !== 'start_queue' && action !== 'stop_queue') {
        return { ok: false, statusCode: 400, error: `Invalid queue action "${String(action ?? '')}".` };
      }
      const s = orch.settingsStore.get();
      const effectiveRo = Boolean(orch.downloadService.readOnly || s.readOnlyMode);
      if (effectiveRo && action !== 'stop_queue') {
        return { ok: false, statusCode: 403, error: 'Starting queues is blocked while Read-Only mode is active.' };
      }
      const snap = orch.mdmManager.getSnapshot();
      if (snap.state !== 'running') {
        return { ok: false, statusCode: 503, error: `MDM sidecar is not running (state: ${snap.state}).` };
      }
      const startedAt = Date.now();
      let res;
      try {
        res = await orch.mdmManager
          .getIpcClient()
          .queueControl(
            /** @type {'start_queue' | 'stop_queue'} */ (action),
            typeof queue === 'string' ? queue : undefined
          );
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
        const statusCode = code === 'invalid_argument' ? 400 : 502;
        return { ok: false, statusCode, error: err instanceof Error ? err.message : String(err) };
      }
      orch.auditLog.record(
        {
          clientIp: clientIp || '127.0.0.1',
          httpMethod: 'POST',
          transport: 'download',
          path: '/api/download/queue',
          rpcMethod: `dashboard/${String(action)}`,
          toolName: 'download_queue_control',
          argsSummary: JSON.stringify({ action, queue }),
          statusCode: 200,
          durationMs: Date.now() - startedAt,
          outcome: 'allowed',
          note: null,
        },
        orch.keyringStore.keys.map((k) => k.secret).filter(Boolean)
      );
      return { ok: true, statusCode: 200, result: res };
    },
    updateSharedSettings: async (patch) => {
      const sPatch = /** @type {Record<string, unknown>} */ ({});
      if (patch.linkMode === 'oauth' || patch.linkMode === 'token') sPatch.linkMode = patch.linkMode;
      if (typeof patch.cloudflareHostname === 'string') sPatch.cloudflareHostname = patch.cloudflareHostname;
      if (typeof patch.cloudflareToken === 'string' || patch.cloudflareToken === null) {
        sPatch.tunnelSecrets = { cloudflareToken: patch.cloudflareToken };
      }
      if (typeof patch.readOnlyMode === 'boolean') sPatch.readOnlyMode = patch.readOnlyMode;
      if (typeof patch.notifyEnabled === 'boolean') sPatch.notifyEnabled = patch.notifyEnabled;
      if (patch.webhooks && typeof patch.webhooks === 'object' && !Array.isArray(patch.webhooks)) {
        sPatch.webhooks = patch.webhooks;
      }
      if (typeof patch.trayEnabled === 'boolean') sPatch.trayEnabled = patch.trayEnabled;
      if (typeof patch.autoOpenDashboard === 'boolean') sPatch.autoOpenDashboard = patch.autoOpenDashboard;
      if (typeof patch.updateCheckEnabled === 'boolean') sPatch.updateCheckEnabled = patch.updateCheckEnabled;
      if (typeof patch.autoUpdateEnabled === 'boolean') sPatch.autoUpdateEnabled = patch.autoUpdateEnabled;
      if (typeof patch.dashboardLanEnabled === 'boolean') sPatch.dashboardLanEnabled = patch.dashboardLanEnabled;
      if (typeof patch.dashboardLanAllowlist === 'string') sPatch.dashboardLanAllowlist = patch.dashboardLanAllowlist;
      if (
        typeof patch.auditRetentionDays === 'number' &&
        Number.isInteger(patch.auditRetentionDays) &&
        patch.auditRetentionDays >= 1 &&
        patch.auditRetentionDays <= 365
      ) {
        sPatch.auditRetentionDays = patch.auditRetentionDays;
      }
      const updated = await orch.settingsStore.update(sPatch);
      if (updated.readOnlyMode) {
        orch.approvalQueue.revokeAllGrants('Global Read-Only mode enabled.');
        await orch.elevatedHelper.onGlobalReadOnly();
      }
      if (typeof patch.readOnlyMode === 'boolean') {
        orch.folderService?.notifyToolsListChanged();
        orch.terminalService?.notifyToolsListChanged();
        orch.desktopService?.notifyToolsListChanged();
        orch.downloadService?.notifyToolsListChanged();
        orch.connectorService?.notifyToolsListChanged();
        orch.dbService?.notifyToolsListChanged();
        orch.automationService?.notifyToolsListChanged();
        orch.sshService?.notifyToolsListChanged();
        orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      }
      orch.notifier.setEnabled(updated.notifyEnabled);
      orch.webhookNotifier.updateSettings(updated.webhooks);
      orch.auditLog.retentionDays = updated.auditRetentionDays;
      orch._syncDashboardLan(updated);
      orch._syncTray();
      if (typeof patch.autoUpdateEnabled === 'boolean') {
        orch._schedulePeriodicAutoUpdate();
      }
      return {
        linkMode: updated.linkMode,
        cloudflareHostname: updated.cloudflareHostname,
        dashboardLanEnabled: updated.dashboardLanEnabled,
        updateCheckEnabled: updated.updateCheckEnabled,
        autoUpdateEnabled: updated.autoUpdateEnabled,
      };
    },
    setServiceEnabled: async (serviceId, enabled) => {
      const isKnownCatalogService = SERVICE_IDS.includes(
        /** @type {import('./service-catalog.js').ServiceId} */ (serviceId)
      );
      let svc = orch.registry.get(serviceId);
      if (!svc && !isKnownCatalogService) {
        const err = new Error(`Unknown service "${serviceId}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
        throw err;
      }
      if (
        serviceId === 'download' &&
        (orch._mdmInstallPromise || orch.mdmManager?.getSnapshot().state === 'installing')
      ) {
        const err = new Error('MDM installation is currently in progress; try again once install completes.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
        throw err;
      }
      const setServiceFlag = (/** @type {Record<string, any>} */ cur, /** @type {boolean} */ value) => {
        if (
          isKnownCatalogService &&
          Object.hasOwn(cur, serviceId) &&
          cur[serviceId] &&
          typeof cur[serviceId] === 'object'
        ) {
          cur[serviceId].enabled = value;
        }
      };
      if (!enabled && !svc) {
        await orch._updateServicesSettings((cur) => {
          setServiceFlag(cur, false);
        });
        const status = orch._getServiceStatuses().find((s) => s.id === serviceId) ?? null;
        return { id: serviceId, enabled: false, status };
      }
      if (enabled && !svc) {
        svc = await orch.ensureService(/** @type {import('./service-catalog.js').ServiceId} */ (serviceId));
      }
      const targetSvc = /** @type {import('./service-plugin.js').McpServicePlugin} */ (svc);
      const prevEnabled = Boolean(/** @type {{ enabled?: boolean }} */ (targetSvc).enabled);
      /** @type {{ enabled?: boolean }} */ (targetSvc).enabled = enabled;
      await orch._updateServicesSettings((cur) => {
        setServiceFlag(cur, enabled);
      });
      if (serviceId === 'download' && orch.mdmManager) {
        orch.mdmManager.updateSettings(orch.settingsStore.get().services.download);
      }
      try {
        if (enabled) {
          if (serviceId === 'browser' && orch.playwright.getSnapshot().status === 'stopped') {
            await orch.playwright.start();
          }
          await targetSvc.start();
        } else {
          orch.approvalQueue.revokeAllGrants(`Service "${serviceId}" disabled.`);
          await targetSvc.stop();
        }
      } catch (err) {
        /** @type {{ enabled?: boolean }} */ (targetSvc).enabled = prevEnabled;
        await orch
          ._updateServicesSettings((cur) => {
            setServiceFlag(cur, prevEnabled);
          })
          .catch(() => null);
        if (serviceId === 'download' && orch.mdmManager) {
          orch.mdmManager.updateSettings(orch.settingsStore.get().services.download);
        }
        throw err;
      }
      orch.gateway.getUnifiedMcp().clearBridgeSessions();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return { id: serviceId, enabled, status: targetSvc.getStatus() };
    },
    restartService: async (serviceId, mode) => {
      const svc = orch.registry.get(serviceId);
      if (!svc) {
        const err = new Error(`Unknown service "${serviceId}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
        throw err;
      }
      if (
        serviceId === 'download' &&
        (orch._mdmInstallPromise || orch.mdmManager.getSnapshot().state === 'installing')
      ) {
        const err = new Error('MDM installation is currently in progress; try again once install completes.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
        throw err;
      }
      if (mode === 'full') {
        await svc.fullRestart();
      } else {
        await svc.quickRestart();
      }
      orch.gateway.getUnifiedMcp().clearBridgeSessions();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return { id: serviceId, mode, status: svc.getStatus() };
    },
    restartAllServices: async (mode) => {
      if (mode === 'full' && (orch._mdmInstallPromise || orch.mdmManager.getSnapshot().state === 'installing')) {
        const err = new Error('MDM installation is currently in progress; try again once install completes.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
        throw err;
      }
      const results = [];
      for (const svc of orch.registry.list()) {
        if (mode === 'full') {
          await svc.fullRestart();
        } else {
          await svc.quickRestart();
        }
        results.push(svc.getStatus());
      }
      orch.gateway.getUnifiedMcp().clearBridgeSessions();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return { mode, services: results };
    },
    setServiceTrayEnabled: async (serviceId, enabled) => {
      const svc = orch.registry.get(serviceId);
      if (!svc) {
        const err = new Error(`Unknown service "${serviceId}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
        throw err;
      }
      await orch._updateServicesSettings((cur) => {
        if (svc === orch.browserService) {
          orch.browserService.trayEnabled = enabled;
          cur.browser.trayEnabled = enabled;
        } else if (svc === orch.folderService) {
          orch.folderService.trayEnabled = enabled;
          cur.folder.trayEnabled = enabled;
        } else if (svc === orch.terminalService) {
          orch.terminalService.trayEnabled = enabled;
          cur.terminal.trayEnabled = enabled;
        } else if (svc === orch.desktopService) {
          orch.desktopService.trayEnabled = enabled;
          cur.desktop.trayEnabled = enabled;
        } else if (svc === orch.downloadService) {
          orch.downloadService.trayEnabled = enabled;
          cur.download.trayEnabled = enabled;
        } else if (svc === orch.connectorService) {
          orch.connectorService.trayEnabled = enabled;
          cur.connector.trayEnabled = enabled;
        }
      });
      if (enabled && !orch.settingsStore.get().trayEnabled) {
        return {
          id: serviceId,
          trayEnabled: enabled,
          warning: 'Global tray icon setting is currently disabled.',
        };
      }
      await orch.trayManager.setServiceTrayEnabled(serviceId, enabled, orch._buildTrayConfig(svc));
      return { id: serviceId, trayEnabled: enabled };
    },
    setServiceElevated: async (serviceId, enabled, opts = {}) => {
      if (serviceId !== 'desktop' && serviceId !== 'terminal') {
        const err = new Error(`Elevated access is only supported for "desktop" and "terminal" (got "${serviceId}").`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      if (enabled) {
        if (orch.settingsStore.get().readOnlyMode) {
          const err = new Error('Cannot enable Elevated Access while Global Read-Only mode is active.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
          throw err;
        }
        const status = await orch.elevatedHelper.enableForService(serviceId, {
          installTask: Boolean(opts.persistTask),
          includeTerminalInPolicy: Boolean(opts.includeTerminal),
        });
        if (!status.ok) {
          const err = new Error(status.error || `Failed to enable Elevated Access for "${serviceId}".`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode =
            status.errorKind === 'policy_blocked' || status.errorKind === 'cancelled' ? 409 : 500;
          throw err;
        }
        if (serviceId === 'desktop') {
          orch.desktopService.allowElevated = true;
        } else {
          orch.terminalService.allowElevated = true;
        }
        await orch._updateServicesSettings((cur) => {
          if (serviceId === 'desktop') cur.desktop.allowElevated = true;
          else cur.terminal.allowElevated = true;
        });
        orch._scheduleStateBroadcast();
        return { id: serviceId, allowElevated: true, elevatedHelper: status };
      }
      if (serviceId === 'desktop') {
        orch.desktopService.allowElevated = false;
        await orch.desktopService.inputAdapter.abortAll().catch(() => {});
      } else {
        orch.terminalService.allowElevated = false;
        await orch.terminalService.pty.killElevatedSessions().catch(() => {});
      }
      const status = await orch.elevatedHelper.disableForService(serviceId);
      await orch._updateServicesSettings((cur) => {
        if (serviceId === 'desktop') cur.desktop.allowElevated = false;
        else cur.terminal.allowElevated = false;
      });
      orch._scheduleStateBroadcast();
      return { id: serviceId, allowElevated: false, elevatedHelper: status };
    },
    manageElevatedWorkerTask: async (opts) => {
      const action = opts.action;
      if (action === 'install') {
        const s = orch.settingsStore.get();
        if (s.readOnlyMode) {
          const err = new Error('Cannot install the elevated worker task while Global Read-Only mode is active.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
          throw err;
        }
        const status = await orch.elevatedHelper.installTask({
          allowElevatedTerminal: Boolean(opts.allowElevatedTerminal),
        });
        orch._scheduleStateBroadcast();
        return { action: 'install', elevatedHelper: status };
      }
      if (action === 'uninstall') {
        const status = await orch.elevatedHelper.uninstallTask();
        orch._scheduleStateBroadcast();
        return { action: 'uninstall', elevatedHelper: status };
      }
      const err = new Error(`Unsupported elevated worker task action "${String(action)}".`);
      /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
      throw err;
    },
    setTunnelProvider: async (provider, opts = {}) => {
      const s = orch.settingsStore.get();
      const hasNonEmptyToken = typeof opts.cloudflareToken === 'string' && opts.cloudflareToken.trim().length > 0;
      const cfToken = hasNonEmptyToken
        ? String(opts.cloudflareToken).trim()
        : opts.clearCloudflareToken
          ? ''
          : s.tunnelSecrets.cloudflareToken;
      const cfHost = typeof opts.cloudflareHostname === 'string' ? opts.cloudflareHostname : s.cloudflareHostname;
      const snap = await orch.tunnelManager.enable(provider, {
        cloudflareToken: cfToken,
        cloudflareHostname: cfHost || null,
      });
      orch._funnelOwned = provider === 'tailscale' && snap.active;
      await orch.settingsStore.update({
        tunnelProvider: provider,
        funnelEnabled: provider !== 'none',
        ...(typeof opts.cloudflareHostname === 'string' ? { cloudflareHostname: opts.cloudflareHostname } : {}),
        ...(hasNonEmptyToken
          ? { tunnelSecrets: { cloudflareToken: String(opts.cloudflareToken).trim() } }
          : opts.clearCloudflareToken
            ? { tunnelSecrets: { cloudflareToken: '' } }
            : {}),
      });
      orch._syncTray();
      return snap;
    },
    regenerateTunnel: async () => {
      const snap = await orch.tunnelManager.regenerateTunnel();
      orch._syncTray();
      return snap;
    },
    decideOAuth: async (requestId, approve, grantedScopes) => {
      try {
        if (approve) {
          const res = orch.oauthServer.approvePendingAuthorization(requestId, grantedScopes);
          return { ok: Boolean(res), approved: true };
        }
        const denied = orch.oauthServer.denyPendingAuthorization(requestId);
        return { ok: denied, approved: false };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|expired/i.test(e.message)
          ? 404
          : 400;
        throw e;
      }
    },
    revokeOAuthClient: async (clientId) => {
      await orch.oauthServer.revokeClient(clientId);
      return { revoked: true };
    },
    rotateKeyringKey: async (keyId, revokeOAuth = false) => {
      try {
        const targetId = keyId || orch.keyringStore.getActiveKey().id;
        const rotated = await orch.keyringStore.rotateKey(targetId);
        if (revokeOAuth) {
          await orch.oauthServer.revokeAllSessions();
        }
        return { id: rotated.id, name: rotated.name, secret: rotated.secret };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|unknown/i.test(e.message)
          ? 404
          : 400;
        throw e;
      }
    },
    addKeyringKey: async (name, allowedServices, allowedScopes = null, extra = {}) => {
      const entry = await orch.keyringStore.createKey({
        name,
        allowedServices: allowedServices ?? null,
        allowedScopes: allowedScopes ?? null,
        ...(extra.toolProfile !== undefined ? { toolProfile: /** @type {any} */ (extra.toolProfile) } : {}),
        ...(extra.allowedTools !== undefined ? { allowedTools: extra.allowedTools } : {}),
        ...(extra.dynamicTools !== undefined ? { dynamicTools: Boolean(extra.dynamicTools) } : {}),
        ...(extra.expiresAt !== undefined ? { expiresAt: extra.expiresAt } : {}),
        ...(extra.rateLimitPerMin !== undefined ? { rateLimitPerMin: extra.rateLimitPerMin } : {}),
      });
      return {
        id: entry.id,
        name: entry.name,
        secret: entry.secret,
        toolProfile: entry.toolProfile ?? 'all',
        allowedTools: entry.allowedTools ?? null,
        dynamicTools: Boolean(entry.dynamicTools),
      };
    },
    updateKeyringKey: async (keyId, patch) => {
      const updated = await orch.keyringStore.updateKey(keyId, /** @type {any} */ (patch));
      if (!updated) {
        const e = new Error(`Key "${keyId}" not found.`);
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = 404;
        throw e;
      }
      return updated;
    },
    setActiveKeyringKey: async (keyId) => {
      try {
        const active = await orch.keyringStore.setActiveKey(keyId);
        return { id: active.id, name: active.name };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|unknown/i.test(e.message)
          ? 404
          : 400;
        throw e;
      }
    },
    deleteKeyringKey: async (keyId) => {
      try {
        await orch.keyringStore.deleteKey(keyId);
        return { deleted: true };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = /not found|unknown/i.test(e.message)
          ? 404
          : 400;
        throw e;
      }
    },
    pickFolderMount: async () => {
      const { pickFolderNative } = await import('../local-folder/folder-picker.js');
      const chosen = await pickFolderNative();
      if (!chosen) return { cancelled: true };
      try {
        const mount = orch.folderService.mounts.addMount(chosen);
        await orch._persistFolderSettings();
        return { cancelled: false, mount };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = 400;
        throw e;
      }
    },
    addFolderMount: async (dirPath, readOnly = false) => {
      try {
        const mount = orch.folderService.mounts.addMount(dirPath, { readOnly });
        await orch._persistFolderSettings();
        return { mount };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = 400;
        throw e;
      }
    },
    removeFolderMount: async (name) => {
      const removed = orch.folderService.mounts.removeMount(name);
      if (!removed) {
        const e = new Error(`Mount "${name}" not found.`);
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = 404;
        throw e;
      }
      await orch._persistFolderSettings();
      return { removed };
    },
    clearAuthCooldown: (service, targetId) => {
      const cleared = orch.authCooldown.clearTarget(service, targetId);
      return { cleared, activeCooldowns: orch.authCooldown.listActiveCooldowns() };
    },
    setFolderMountAllowRemote: async (name, allowRemoteMcp) => {
      try {
        const mount = orch.folderService.mounts.setMountAllowRemote(name, allowRemoteMcp);
        await orch._persistFolderSettings();
        return { mount };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        /** @type {Error & { statusCode?: number }} */ (e).statusCode = 404;
        throw e;
      }
    },
    replaceFolderMounts: async (mounts) => {
      try {
        const updated = orch.folderService.mounts.replaceMounts(mounts);
        await orch._persistFolderSettings();
        return { mounts: updated };
      } catch (err) {
        if (err instanceof Error && !('statusCode' in err)) {
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        }
        throw err;
      }
    },
    listFolderSnapshots: async () => {
      return /** @type {Array<Record<string, unknown>>} */ (
        /** @type {unknown} */ (orch.folderService.snapshots.list())
      );
    },
    updateFolderSecurity: async (patch) => {
      if (typeof patch.readOnly === 'boolean') {
        if (!patch.readOnly && orch.settingsStore.get().readOnlyMode) {
          const err = new Error('Global Read-Only is ON; turn it OFF on the Shared Dashboard first.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
          throw err;
        }
        orch.folderService.readOnly = patch.readOnly;
      }
      if (typeof patch.secretGuardEnabled === 'boolean') {
        orch.folderService.secretGuardEnabled = patch.secretGuardEnabled;
        orch.folderService.mountWatcher.invalidateMount();
      }
      if (typeof patch.shellEnabled === 'boolean') orch.folderService.shellEnabled = patch.shellEnabled;
      if (Array.isArray(patch.disabledTools)) {
        orch.folderService.disabledTools = new Set(patch.disabledTools.map(String));
      }
      if (typeof patch.enableOpenApi === 'boolean') {
        await orch.settingsStore.update({
          services: /** @type {any} */ ({ folder: { enableOpenApi: patch.enableOpenApi } }),
        });
      }
      if (patch.semanticSearch && typeof patch.semanticSearch === 'object') {
        await orch.settingsStore.update({
          services: /** @type {any} */ ({ folder: { semanticSearch: patch.semanticSearch } }),
        });
      }
      await orch._persistFolderSettings();
      orch.folderService.notifyToolsListChanged();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return {
        readOnly: orch.folderService.readOnly,
        secretGuardEnabled: orch.folderService.secretGuardEnabled,
        requireWriteApproval: orch.folderService.requireWriteApproval,
        shellEnabled: orch.folderService.shellEnabled,
        enableOpenApi: Boolean(orch.settingsStore.get().services?.folder?.enableOpenApi),
        disabledTools: Array.from(orch.folderService.disabledTools),
      };
    },
    updateFolderPresets: async (presets) => {
      const list = Array.isArray(presets) ? presets : [];
      const seenNames = new Set();
      /** @type {import('../local-folder/tools/preset-shell-tools.js').CommandPreset[]} */
      const normalized = [];
      for (let idx = 0; idx < list.length; idx++) {
        const p = list[idx];
        const name = String(p?.name ?? '').trim();
        if (!name) {
          const err = new Error('Preset name cannot be empty.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        const key = name.toLowerCase();
        if (seenNames.has(key)) {
          const err = new Error(`Duplicate preset name "${name}".`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        seenNames.add(key);
        const rawSteps = Array.isArray(p?.steps)
          ? /** @type {import('./preset-runner.js').PresetStep[]} */ (p.steps)
          : typeof p?.commandsText === 'string' && p.commandsText.trim()
            ? parseMultiLinePresetCommands(p.commandsText)
            : undefined;
        let steps;
        try {
          steps = normalizePresetSteps({
            command: String(p?.command ?? '').trim(),
            args: Array.isArray(p?.args) ? p.args.map((/** @type {unknown} */ a) => String(a)) : [],
            steps: rawSteps,
          });
        } catch (stepErr) {
          const err = new Error(stepErr instanceof Error ? stepErr.message : String(stepErr));
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        if (steps.length === 0) {
          const err = new Error(`Preset "${name}" command cannot be empty.`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        const mountVal =
          typeof p?.mount === 'string' && p.mount.trim()
            ? p.mount.trim()
            : typeof p?.mountName === 'string' && p.mountName.trim()
              ? p.mountName.trim()
              : null;
        const timeoutMs =
          typeof p?.timeoutMs === 'number' && Number.isFinite(p.timeoutMs)
            ? Math.max(1_000, Math.min(600_000, Math.round(p.timeoutMs)))
            : undefined;
        normalized.push({
          id: typeof p?.id === 'string' && p.id.trim() ? p.id.trim() : `preset_${idx}_${name}`,
          name,
          command: steps[0].command,
          args: [...steps[0].args],
          ...(steps.length > 1 ? { steps } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          mount: mountVal,
        });
      }
      orch.folderService.presets = normalized;
      await orch._persistFolderSettings();
      orch.folderService.notifyToolsListChanged();
      orch.gateway.getUnifiedMcp().notifyToolsListChanged();
      return { presets: orch.folderService.presets };
    },
    runFolderPreset: async (presetId, mountName, params) => {
      if (orch.folderService.readOnly || orch.settingsStore.get().readOnlyMode) {
        const err = new Error('Command presets are blocked in Read-Only mode.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
        throw err;
      }
      const key = String(presetId || '').trim();
      const preset = orch.folderService.presets.find((p) => p.id === key || p.name === key);
      if (!preset) {
        const err = new Error(`Unknown command preset "${key}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
        throw err;
      }
      const mounts = orch.folderService.mounts.listMounts();
      const targetMountName =
        typeof mountName === 'string' && mountName.trim() ? mountName.trim() : preset.mount || (mounts[0]?.name ?? '');
      if (!targetMountName) {
        const err = new Error('Mount a folder first before running a preset.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      const { mount, absPath } = await orch.folderService.mounts.resolvePath({ mount: targetMountName, path: '' });
      if (mount.readOnly) {
        const err = new Error(`Mount "${mount.name}" is read-only.`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
        throw err;
      }
      if (preset.mount && preset.mount !== mount.name) {
        const err = new Error(`Preset "${preset.name}" is restricted to mount "${preset.mount}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      const { stdout, stderr, steps } = await runPresetProcess(preset, {
        cwd: absPath,
        timeoutMs: typeof preset.timeoutMs === 'number' && preset.timeoutMs >= 1_000 ? preset.timeoutMs : 60_000,
        maxBuffer: 2 * 1024 * 1024,
        params,
      });
      orch.folderService._telemetry.commandsRun += 1;
      return { ok: true, preset: preset.name, mount: mount.name, stdout, stderr, ...(steps ? { steps } : {}) };
    },
    testFolderPreset: async (payload) => {
      if (orch.folderService.readOnly || orch.settingsStore.get().readOnlyMode) {
        const err = new Error('Command presets are blocked in Read-Only mode.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
        throw err;
      }
      const rawSteps = Array.isArray(payload?.steps)
        ? /** @type {import('./preset-runner.js').PresetStep[]} */ (payload.steps)
        : typeof payload?.commandsText === 'string' && payload.commandsText.trim()
          ? parseMultiLinePresetCommands(payload.commandsText)
          : undefined;
      let steps;
      try {
        steps = normalizePresetSteps({
          command: typeof payload?.command === 'string' ? payload.command : '',
          args: Array.isArray(payload?.args) ? payload.args.map((/** @type {unknown} */ a) => String(a)) : [],
          steps: rawSteps,
        });
      } catch (stepErr) {
        const err = new Error(stepErr instanceof Error ? stepErr.message : String(stepErr));
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      if (steps.length === 0) {
        const err = new Error('Preset command cannot be empty.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      const mounts = orch.folderService.mounts.listMounts();
      const targetMountName =
        typeof payload?.mount === 'string' && payload.mount.trim() ? payload.mount.trim() : (mounts[0]?.name ?? '');
      if (!targetMountName) {
        const err = new Error('Mount a folder first before testing a preset.');
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
        throw err;
      }
      const { mount, absPath } = await orch.folderService.mounts.resolvePath({ mount: targetMountName, path: '' });
      if (mount.readOnly) {
        const err = new Error(`Mount "${mount.name}" is read-only.`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
        throw err;
      }
      const timeoutMs =
        typeof payload?.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
          ? Math.max(1_000, Math.min(600_000, Math.round(payload.timeoutMs)))
          : 60_000;
      const params =
        payload?.params && typeof payload.params === 'object' && !Array.isArray(payload.params)
          ? /** @type {Record<string, unknown>} */ (payload.params)
          : undefined;
      const presetName = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : 'Test Preset';
      const {
        stdout,
        stderr,
        steps: stepResults,
      } = await runPresetProcess(
        {
          command: steps[0].command,
          args: [...steps[0].args],
          ...(steps.length > 1 ? { steps } : {}),
        },
        {
          cwd: absPath,
          timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          params,
        }
      );
      return {
        ok: true,
        preset: presetName,
        mount: mount.name,
        stdout,
        stderr,
        ...(stepResults ? { steps: stepResults } : {}),
      };
    },
    suggestFolderPresets: async (mountName) => {
      const m = orch.folderService.mounts.getMount(mountName);
      if (!m) {
        const err = new Error(`Unknown mount "${mountName}".`);
        /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
        throw err;
      }
      const { suggestPresetsForMount } = await import('../local-folder/tools/preset-shell-tools.js');
      return { suggestions: await suggestPresetsForMount(m.rootPath) };
    },
    stopFolderJob: async (jobId) => {
      return orch.folderService.callTool('stop_job', { job_id: jobId }, { scopes: ['folder:shell'] });
    },
    rebuildFolderIndex: async (mountName) => {
      return /** @type {Record<string, unknown>} */ (
        await orch.folderService.callTool('index_rebuild', mountName ? { mount: mountName } : {}, {
          scopes: ['folder:read'],
        })
      );
    },
    revertFolderSnapshot: async (id, force = false) => {
      try {
        const folderSvc = orch.folderService;
        if (folderSvc.readOnly || orch.proxy?.isPaused?.() || orch.settingsStore?.get?.().readOnlyMode) {
          const err = new Error('Read-Only Mode is active. revertFolderSnapshot is blocked.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
          throw err;
        }
        const rec = folderSvc.snapshots.get(id);
        if (!rec) {
          const err = new Error(`Snapshot "${id}" not found.`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 404;
          throw err;
        }
        const mountObj = folderSvc.mounts.listMounts().find((m) => m.name === rec.mountName);
        if (!mountObj) {
          const err = new Error(`Mount "${rec.mountName}" is no longer mounted.`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
          throw err;
        }
        if (mountObj.readOnly) {
          const err = new Error(`Mount "${rec.mountName}" is read-only. revertFolderSnapshot is blocked.`);
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
          throw err;
        }
        const sgEnabled = folderSvc.secretGuardEnabled !== false;
        const shellEnabled = Boolean(folderSvc.shellEnabled);
        if (checkSecretGuard(rec.relPath, { isWrite: true, shellEnabled, enabled: sgEnabled }).blocked) {
          const err = new Error('Secret Guard blocked revertFolderSnapshot on sensitive path.');
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = 403;
          throw err;
        }
        return await folderSvc.snapshots.revert(id, {
          force,
          verifyPath: async (absPath, mountName) => {
            const liveMount = folderSvc.mounts.listMounts().find((m) => m.name === mountName);
            if (!liveMount || liveMount.readOnly) {
              throw new Error(`Mount "${mountName}" is read-only or no longer mounted.`);
            }
            const rel = path.relative(path.resolve(liveMount.rootPath), path.resolve(absPath)).replace(/\\/g, '/');
            if (
              checkSecretGuard(rel, {
                isWrite: true,
                shellEnabled: Boolean(folderSvc.shellEnabled),
                enabled: folderSvc.secretGuardEnabled !== false,
              }).blocked
            ) {
              throw new Error('Secret Guard blocked revertFolderSnapshot on sensitive path.');
            }
            return folderSvc.mounts.verifyWithinMount(absPath, mountName);
          },
        });
      } catch (err) {
        if (err instanceof Error && !('statusCode' in err)) {
          /** @type {Error & { statusCode?: number }} */ (err).statusCode = err.message.includes('not found')
            ? 404
            : 400;
        }
        throw err;
      }
    },
    runSelfRepair: async (opts) => {
      return orch.runSelfRepair(opts);
    },
    runServiceSelfRepair: async (serviceId, opts) => {
      return orch.runServiceSelfRepair(serviceId, opts);
    },
    dismissDiagnostics: async () => {
      return orch.dismissDiagnostics();
    },
    requestShutdown: async () => {
      try {
        await orch.stop();
      } finally {
        orch._onShutdown();
      }
    },
    requestRestart: async () => {
      if (orch._restarting) return;
      orch._restarting = true;
      try {
        await orch.stop();
        if (orch._onRestart) {
          await orch._onRestart();
        } else {
          await orch._spawnRestartDaemon();
        }
      } finally {
        orch._onShutdown();
      }
    },
    getUpdateStatus: () => orch.getUpdateStatus(),
    checkForUpdates: (opts) => orch.checkForUpdates(opts),
    dismissUpdate: (version) => orch.dismissUpdate(version),
    requestUpdate: (opts) => orch.requestUpdate(opts),
    requestNightlyUpdate: () => orch.requestNightlyUpdate(),
    getUpdateLogTail: (maxLines) => orch.getUpdateLogTail(maxLines),
    getMaintenanceStatus: () => orch.maintenanceManager.getStatus(),
    runMaintenanceInstall: (target, opts) => orch.maintenanceManager.runInstall(target, opts),
    getOperatorAssistant: (collectPlaygroundTools) => {
      if (!orch.operatorAssistant) {
        orch.operatorAssistant = new OperatorAssistant({
          dataDir: orch.config.dataDir,
          mode: 'daemon',
          controller,
          registry: orch.registry,
          llmRouter: orch.llmRouter,
          settingsStore: orch.settingsStore,
          collectPlaygroundTools: collectPlaygroundTools ?? null,
        });
      }
      return orch.operatorAssistant;
    },
  };
  return controller;
}
