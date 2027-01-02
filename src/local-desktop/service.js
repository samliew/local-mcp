// @ts-check
import { z } from 'zod';
import { formatApprovalArgsSummary } from '../shared/audit-log.js';
import { createPanelHtmlLoader, McpServiceBase } from '../shared/mcp-service-base.js';
import { MeshCtrlClient } from './meshctrl-client.js';
import { DesktopHudController } from './hud-overlay.js';
import { DesktopInputAdapter } from './input-adapter.js';
import { createDesktopInputTools } from './input-tools.js';
import { createRemoteDesktopTools } from './remote-desktop-tools.js';
import { createDesktopTaskAgentTools } from './task-agent.js';
import clipboard from 'clipboardy';
import { createDesktopTools, queryActiveWindow, terminateOcrWorkers } from './tools.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';

export const MCP_APP_DESKTOP_PANEL_URI = 'ui://local-desktop/panel.html';

const loadDesktopPanelHtml = createPanelHtmlLoader(import.meta.url, './mcp-app/panel.html');

/**
 * `Local Desktop` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Exposes clipboard access (`clipboardy`), display/screenshot capture (`screenshot-desktop` + `sharp`),
 * and active-window inspection over `/desktop/mcp`.
 */
export class LocalDesktopService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   toolsetProfile?: 'full' | 'compact',
   *   allowScreenCapture?: boolean,
   *   allowClipboardWrite?: boolean,
   *   allowDesktopInput?: boolean,
   *   allowWindowControl?: boolean,
   *   allowElevated?: boolean,
   *   hudOverlayEnabled?: boolean,
   *   cornerFailsafeEnabled?: boolean,
   *   escapeKillSwitchEnabled?: boolean,
   *   blockAltF4?: boolean,
   *   maxInputActionsPerMinute?: number,
   *   coDrivePauseOnHuman?: boolean,
   *   coDriveResumeIdleSecs?: number,
   *   coDriveMaxPauseSecs?: number,
   *   allowWaylandInput?: boolean,
   *   preferWaylandInput?: boolean,
   *   hudController?: DesktopHudController | null,
   *   elevatedHelper?: import('../shared/elevated-helper.js').ElevatedHelper | null,
   *   inputAdapter?: DesktopInputAdapter | null,
   *   maxImageWidth?: number,
   *   imageQuality?: number,
   *   disabledTools?: string[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   approvalRequired?: boolean,
   *   screenshotGallery?: import('../local-browser/mcp-transform.js').ScreenshotGallery | null,
   *   llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null,
   *   meshcentralManager?: import('./meshcentral-manager.js').MeshCentralManager | null,
   *   meshctrlClient?: MeshCtrlClient | null,
   *   getMeshCentralSettings?: () => import('../shared/settings-store.js').MeshCentralSettings,
   *   getTaskAgentSettings?: () => import('../shared/settings-store.js').TaskAgentSettings,
   *   isGlobalReadOnly?: () => boolean,
   *   providers?: Parameters<typeof createDesktopTools>[0],
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'desktop',
      name: 'Local Desktop',
      description: 'System clipboard, sharp-optimized screen capture, and active window inspection.',
      routePrefix: '/desktop',
      dashboardPath: '/desktop',
      scopes: ['desktop:read', 'desktop:write'],
      enabled: options.enabled ?? true,
      trayEnabled: options.trayEnabled ?? true,
      readOnly: options.readOnly ?? false,
      toolsetProfile: options.toolsetProfile,
      isGlobalReadOnly: options.isGlobalReadOnly,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
      llmRouter: options.llmRouter ?? null,
    });
    this._getTaskAgentSettings = options.getTaskAgentSettings ?? (() => DEFAULT_TASK_AGENT_SETTINGS);
    this._meshcentral = options.meshcentralManager ?? null;
    this._getMeshCentralSettings =
      options.getMeshCentralSettings ?? (() => this._meshcentral?.getSettings() ?? DEFAULT_MESHCENTRAL_SETTINGS);
    this.meshctrl =
      options.meshctrlClient ??
      (this._meshcentral
        ? new MeshCtrlClient({
            manager: this._meshcentral,
            getSettings: () => this._getMeshCentralSettings(),
          })
        : null);
    /** @type {Promise<void> | null} */
    this._meshcentralStartPromise = null;

    this.allowScreenCapture = options.allowScreenCapture ?? true;
    this.allowClipboardWrite = options.allowClipboardWrite ?? false;
    this.allowDesktopInput = options.allowDesktopInput ?? false;
    this._hasExplicitAllowWindowControl = options.allowWindowControl !== undefined;
    this.allowWindowControl = options.allowWindowControl ?? this.allowDesktopInput;
    this.allowElevated = options.allowElevated ?? false;
    this.hudOverlayEnabled = options.hudOverlayEnabled ?? true;
    this.cornerFailsafeEnabled = options.cornerFailsafeEnabled ?? true;
    this.escapeKillSwitchEnabled = options.escapeKillSwitchEnabled ?? true;
    this.blockAltF4 = options.blockAltF4 ?? false;
    this.maxInputActionsPerMinute = options.maxInputActionsPerMinute ?? 300;
    this.coDrivePauseOnHuman = options.coDrivePauseOnHuman ?? true;
    this.coDriveResumeIdleSecs = options.coDriveResumeIdleSecs ?? 15;
    this.coDriveMaxPauseSecs = options.coDriveMaxPauseSecs ?? 60;
    this.allowWaylandInput = options.allowWaylandInput ?? false;
    this.preferWaylandInput = options.preferWaylandInput ?? false;
    this._elevatedHelper = options.elevatedHelper ?? null;
    this.inputAdapter =
      options.inputAdapter ??
      new DesktopInputAdapter({
        elevatedHelper: this._elevatedHelper,
        allowWaylandInput: this.allowWaylandInput,
        preferWaylandInput: this.preferWaylandInput,
      });
    this.inputAdapter.setPasteHelpers({
      clipboard: {
        readText: () =>
          typeof options.providers?.clipboard?.read === 'function'
            ? options.providers.clipboard.read()
            : clipboard.read(),
        writeText: (text) =>
          typeof options.providers?.clipboard?.write === 'function'
            ? options.providers.clipboard.write(text)
            : clipboard.write(text),
      },
      getActiveWindow: () =>
        typeof options.providers?.activeWindow === 'function' ? options.providers.activeWindow() : queryActiveWindow(),
    });
    this.hudController =
      options.hudController ??
      new DesktopHudController({
        enabled: this.hudOverlayEnabled,
        onEscape: () => {
          void this.inputAdapter.abortAll();
        },
      });
    this.inputAdapter.setHudController(this.hudController);
    this.syncInputSafetySettings();
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this._approvalRequired = options.approvalRequired !== false;
    this._screenshotGallery = options.screenshotGallery ?? null;
    this.maxImageWidth = options.maxImageWidth ?? 1280;
    this.imageQuality = options.imageQuality ?? 80;
    this.disabledTools = new Set(options.disabledTools ?? []);
    this.state = /** @type {'stopped'} */ ('stopped');

    this._telemetry = {
      totalRequests: 0,
      clipboardReads: 0,
      clipboardWrites: 0,
      screenshotsCaptured: 0,
      remoteSessionsCreated: 0,
      remoteToastsSent: 0,
      remoteHandoffsCreated: 0,
      remoteMessagesSent: 0,
      remoteUrlsOpened: 0,
      remotePowerActions: 0,
      inputActions: 0,
    };

    for (const t of [
      ...createDesktopTools(options.providers),
      ...createDesktopInputTools({
        getAdapter: () => this.inputAdapter,
        getHudController: () => this.hudController,
        captureScreen: async (shotArgs, ctx) => {
          const scTool = this._tools.get('screen_capture');
          if (!scTool) throw new Error('screen_capture tool is unavailable.');
          return /** @type {Promise<Record<string, any>>} */ (scTool.handler(shotArgs, ctx));
        },
      }),
      ...createRemoteDesktopTools({
        getManager: () => this._meshcentral,
        getClient: () => this.meshctrl,
        getSettings: () => this._getMeshCentralSettings(),
        getToolsMap: () => this._tools,
        getDisabledTools: () => this.disabledTools,
        buildContext: (signal) => this._buildToolContext({ signal }),
      }),
      ...createDesktopTaskAgentTools({
        getLlmRouter: () => this._llmRouter,
        getTaskAgentSettings: () => this._getTaskAgentSettings(),
        getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
        getDisabledTools: () => this.disabledTools,
        getToolsMap: () => this._tools,
        buildContext: (signal) => this._buildToolContext({ signal }),
        getTelemetry: () => this._telemetryTracker,
        getMeshCentralManager: () => this._meshcentral,
        getMeshCtrlClient: () => this.meshctrl,
        getMeshCentralSettings: () => this._getMeshCentralSettings(),
        getInputAdapter: () => this.inputAdapter,
        getHudController: () => this.hudController,
      }),
    ]) {
      this.registerTool(t);
    }

    this.registerUiResource({
      uri: MCP_APP_DESKTOP_PANEL_URI,
      name: 'Local Desktop & Remote Access',
      title: 'Local Desktop & Remote Access',
      description:
        'Interactive Local Desktop & Remote Access panel for clipboard, capture settings, and Remote Plugin sessions.',
      loadHtml: loadDesktopPanelHtml,
    });

    const buildPanelState = async (
      /** @type {Record<string, unknown>} */ ctx,
      /** @type {string | undefined} */ activeTab
    ) => {
      const mcSnap = this._meshcentral?.getSnapshot() ?? null;
      /** @type {Array<Record<string, unknown>>} */
      let shares = [];
      if (mcSnap?.state === 'running' && mcSnap.localNodeId && this.meshctrl) {
        try {
          const listRes = await this.meshctrl.listShares({
            nodeId: mcSnap.localNodeId,
            signal: /** @type {AbortSignal | undefined} */ (ctx.signal),
          });
          if (Array.isArray(listRes)) {
            shares = listRes;
          } else if (listRes && Array.isArray(listRes.shares)) {
            shares = listRes.shares;
          }
        } catch {
          // Ignore transient MeshCtrl errors in panel state query.
        }
      }
      return {
        isLocalhost: Boolean(ctx.isLocalhost),
        ...(typeof ctx.toolProfile === 'string' ? { toolProfile: ctx.toolProfile } : {}),
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        allowScreenCapture: this.allowScreenCapture,
        allowClipboardWrite: this.allowClipboardWrite,
        allowDesktopInput: this.allowDesktopInput,
        allowElevated: this.allowElevated,
        hudOverlayEnabled: this.hudOverlayEnabled,
        hudStatus: this.hudController.getStatus(),
        cornerFailsafeEnabled: this.cornerFailsafeEnabled,
        escapeKillSwitchEnabled: this.escapeKillSwitchEnabled,
        blockAltF4: this.blockAltF4,
        maxInputActionsPerMinute: this.maxInputActionsPerMinute,
        elevatedHelperActive: Boolean(this._elevatedHelper?.getStatus().active),
        inputBackend: this.inputAdapter.backendName,
        maxImageWidth: this.maxImageWidth,
        imageQuality: this.imageQuality,
        dashboardUrl:
          typeof ctx.dashboardUrl === 'string' && ctx.dashboardUrl
            ? `${ctx.dashboardUrl}/desktop`
            : 'http://127.0.0.1:8933/desktop',
        remotePlugin: mcSnap
          ? {
              state: mcSnap.state,
              installed: mcSnap.installed,
              port: mcSnap.port,
              agentEnrolled: mcSnap.agentEnrolled,
              agentOnline: mcSnap.agentOnline,
            }
          : { state: 'stopped', installed: false, port: 4430, agentEnrolled: false, agentOnline: false },
        shares,
        ...(activeTab ? { activeTab } : {}),
      };
    };

    this.registerTool({
      name: 'desktop_open_panel',
      title: 'Local Desktop & Remote Access',
      category: 'read',
      requiredScope: 'desktop:read',
      readOnlyAllowed: true,
      description:
        'Open the interactive Local Desktop & Remote Access panel to inspect capture settings, clipboard, and Remote Plugin sessions.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: MCP_APP_DESKTOP_PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Local Desktop & Remote Access' },
            { type: 'global', title: 'Local Desktop & Remote Access' },
          ],
        },
      },
      zodSchema: z.object({
        tab: z.enum(['overview', 'clipboard', 'remote']).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['overview', 'clipboard', 'remote'],
            description: 'Optional initial tab to open inside the Local Desktop panel.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => buildPanelState(ctx, typeof args?.tab === 'string' ? args.tab : undefined),
    });

    this.registerTool({
      name: 'desktop_app_get_state',
      title: 'Get Local Desktop Panel State',
      category: 'read',
      requiredScope: 'desktop:read',
      readOnlyAllowed: true,
      description: 'Internal read-only state query for the Local Desktop & Remote Access panel.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({}),
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      handler: async (_args, ctx) => buildPanelState(ctx, undefined),
    });
  }

  /**
   * Starts Local Desktop immediately and kicks off MeshCentral in the background
   * when enabled so MeshCentral startup latency or failure never blocks `/mcp` or the dashboard.
   *
   * @returns {Promise<void>}
   */
  async start() {
    await super.start();
    if (!this.enabled || !this._meshcentral) return;
    const mcSettings = this._getMeshCentralSettings();
    if (!mcSettings.enabled) return;
    const startPromise = this._meshcentral.start().catch(() => {
      // Non-blocking background start: error is surfaced via meshcentralManager.getSnapshot().lastError.
    });
    this._meshcentralStartPromise = startPromise;
    void startPromise.finally(() => {
      if (this._meshcentralStartPromise === startPromise) {
        this._meshcentralStartPromise = null;
      }
    });
  }

  /**
   * Stops Local Desktop and cleanly stops the MeshCentral sidecar (revoking active shares first).
   *
   * @returns {Promise<void>}
   */
  /** Synchronises safety & HUD settings onto `inputAdapter` and `hudController`. */
  syncInputSafetySettings() {
    if (!this._hasExplicitAllowWindowControl) {
      this.allowWindowControl = this.allowDesktopInput;
    }
    this.inputAdapter.setSafetyConfig({
      cornerFailsafeEnabled: this.cornerFailsafeEnabled,
      escapeKillSwitchEnabled: this.escapeKillSwitchEnabled,
      blockAltF4: this.blockAltF4,
      maxActionsPerMinute: this.maxInputActionsPerMinute,
      coDrivePauseOnHuman: this.coDrivePauseOnHuman,
      coDriveResumeIdleSecs: this.coDriveResumeIdleSecs,
      coDriveMaxPauseSecs: this.coDriveMaxPauseSecs,
      allowWaylandInput: this.allowWaylandInput,
    });
    this.hudController.setEnabled(this.allowDesktopInput && this.hudOverlayEnabled);
  }

  async stop() {
    this.hudController.stop();
    await this.inputAdapter.abortAll();
    await terminateOcrWorkers();
    await super.stop();
    if (this._meshcentral) {
      await this._meshcentral.stop();
    }
  }

  /**
   * Lightweight restart: reloads desktop state/tools while leaving MeshCentral running
   * so active remote desktop sessions are preserved.
   *
   * @returns {Promise<void>}
   */
  async quickRestart() {
    await super.quickRestart();
  }

  /**
   * Full cold restart: revokes active shares and stops MeshCentral once via `stop()`,
   * then restarts the service and kicks off MeshCentral once via `start()`.
   *
   * @returns {Promise<void>}
   */
  async fullRestart() {
    await this.stop();
    await this.start();
    this.notifyToolsListChanged();
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    const mcSnap = this._meshcentral?.getSnapshot() ?? null;
    return {
      ...super.getStatus(),
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        allowScreenCapture: this.allowScreenCapture,
        allowClipboardWrite: this.allowClipboardWrite,
        allowDesktopInput: this.allowDesktopInput,
        allowElevated: this.allowElevated,
        elevatedHelperActive: Boolean(this._elevatedHelper?.getStatus().active),
        inputBackend: this.inputAdapter.backendName,
        maxImageWidth: this.maxImageWidth,
        imageQuality: this.imageQuality,
        ...(mcSnap
          ? {
              meshcentral: {
                state: mcSnap.state,
                enabled: mcSnap.enabled,
                installed: mcSnap.installed,
                port: mcSnap.port,
                lanOnly: mcSnap.lanOnly,
                lastError: mcSnap.lastError,
                localNodeId: mcSnap.localNodeId,
                agentEnrolled: mcSnap.agentEnrolled,
                agentOnline: mcSnap.agentOnline,
              },
            }
          : {}),
      },
    };
  }

  /** @returns {{ totalRequests: number, clipboardReads: number, clipboardWrites: number, screenshotsCaptured: number, remoteSessionsCreated: number, remoteToastsSent: number, remoteHandoffsCreated: number, remoteMessagesSent: number, remoteUrlsOpened: number, remotePowerActions: number, inputActions: number, sampleCount: number, p50Ms: number, p95Ms: number, topTools: Array<{ tool: string, count: number }> }} */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...snap,
      ...this._telemetry,
    };
  }

  /**
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, clientIp?: string }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    const aq = this._approvalQueue;
    const clientIp =
      typeof runtime?.clientIp === 'string' && runtime.clientIp.trim() ? runtime.clientIp.trim() : '127.0.0.1';
    return {
      ...super._buildToolContext(runtime),
      approvalRequired: this._approvalRequired,
      inputAdapter: this.inputAdapter,
      elevatedHelper: this._elevatedHelper,
      getDesktopSecurity: () => ({
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        allowScreenCapture: this.allowScreenCapture,
        allowClipboardWrite: this.allowClipboardWrite,
        allowDesktopInput: this.allowDesktopInput,
        allowWindowControl: this.allowWindowControl,
        allowElevated: this.allowElevated,
        maxImageWidth: this.maxImageWidth,
        imageQuality: this.imageQuality,
      }),
      recordScreenshot: this._screenshotGallery
        ? (
            /** @type {{ toolName: string, mimeType: string, buffer: Buffer, originalBytes: number, optimizedBytes: number }} */ item
          ) => {
            this._screenshotGallery?.add({ ...item, serviceId: 'desktop' });
          }
        : undefined,
      requestApproval: aq
        ? async (
            /** @type {string} */ toolName,
            /** @type {Record<string, unknown>} */ args,
            /** @type {{ grantable?: boolean, elevated?: boolean, badge?: string, scopeKey?: string, maxGrantTtlMs?: number, signal?: AbortSignal, timeoutMs?: number, preview?: import('../shared/approval-queue.js').ApprovalPreview | null } | undefined} */ opts
          ) => {
            const sanitized = this._sanitizeAuditArgs(toolName, args);
            return aq.requestApproval({
              toolName,
              argsSummary: formatApprovalArgsSummary(sanitized, {
                priorityKeys: [
                  'action',
                  'maxSteps',
                  'screen',
                  'elevated',
                  'button',
                  'x',
                  'y',
                  'url',
                  'durationMinutes',
                  'count',
                ],
              }),
              clientIp,
              timeoutMs: opts?.timeoutMs ?? this.approvalTimeoutMs,
              signal: opts?.signal ?? runtime.signal,
              scopeKey: opts?.scopeKey ?? `desktop:${toolName}`,
              grantable: opts?.grantable !== undefined ? opts.grantable : toolName !== 'remote_desktop_power',
              ...(opts?.maxGrantTtlMs !== undefined ? { maxGrantTtlMs: opts.maxGrantTtlMs } : {}),
              ...(opts?.elevated ? { elevated: true } : {}),
              ...(opts?.badge ? { badge: opts.badge } : {}),
              ...(opts?.preview !== undefined ? { preview: opts.preview } : {}),
            });
          }
        : undefined,
    };
  }

  /**
   * Hides opt-in `remote_desktop_power` from `tools/list` and OpenAPI whenever `allowPowerActions` is OFF.
   *
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   * @param {string[] | undefined} grantedScopes
   * @returns {boolean}
   */
  _isToolVisible(tool, grantedScopes) {
    if (!super._isToolVisible(tool, grantedScopes)) return false;
    if (tool.name === 'remote_desktop_power' && !this._getMeshCentralSettings().allowPowerActions) {
      return false;
    }
    if (
      (tool.name === 'desktop_mouse' ||
        tool.name === 'desktop_keyboard' ||
        tool.name === 'desktop_input_batch' ||
        tool.name === 'desktop_click_text' ||
        tool.name === 'desktop_act_element') &&
      !this.allowDesktopInput
    ) {
      return false;
    }
    if (tool.name === 'desktop_run_task' && (!this.allowDesktopInput || !this.allowScreenCapture)) {
      return false;
    }
    return true;
  }

  /**
   * Strips query strings and embedded credentials from `remote_desktop_open_url` arguments
   * before recording into `AuditLog`, SQLite `args_payload`, or live SSE feeds.
   *
   * @param {string} toolName
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  _sanitizeAuditArgs(toolName, args) {
    if (!args || typeof args !== 'object') return args;
    const scrubUrl = (/** @type {string} */ raw) => {
      try {
        const parsed = new URL(raw.trim());
        const suffix = `${parsed.search ? '?[REDACTED]' : ''}${parsed.hash ? '#[REDACTED_HASH]' : ''}`;
        return `${parsed.origin}${parsed.pathname}${suffix}`;
      } catch {
        return '[INVALID_URL]';
      }
    };
    const scrubTextUrls = (/** @type {string} */ text) =>
      text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => scrubUrl(match));

    /** @type {Record<string, unknown>} */
    const next = { ...args };
    if (toolName === 'remote_desktop_open_url' && typeof next.url === 'string') {
      next.url = scrubUrl(next.url);
    }
    if (toolName === 'clipboard_write' && typeof next.text === 'string') {
      next.text = `[REDACTED_CLIPBOARD_TEXT (${next.text.length} chars)]`;
    }
    if (toolName === 'desktop_keyboard' && typeof next.text === 'string') {
      next.text = `[REDACTED_TYPED_TEXT (${next.text.length} chars)]`;
    }
    if (toolName === 'desktop_act_element' && typeof next.value === 'string') {
      next.value = `[REDACTED_ELEMENT_VALUE (${next.value.length} chars)]`;
    }
    if (toolName === 'desktop_input_batch' && Array.isArray(next.steps)) {
      next.steps = next.steps.map((step) => {
        if (
          step &&
          typeof step === 'object' &&
          typeof (/** @type {Record<string, unknown>} */ (step).text) === 'string'
        ) {
          const s = /** @type {Record<string, unknown>} */ (step);
          return { ...s, text: `[REDACTED_TYPED_TEXT (${String(s.text).length} chars)]` };
        }
        return step;
      });
    }
    for (const key of [
      'goal',
      'reason',
      'context',
      'question',
      'instruction',
      'condition',
      'message',
      'title',
      'guestName',
      'summary',
      'suggestedAction',
    ]) {
      if (typeof next[key] === 'string') {
        next[key] = scrubTextUrls(/** @type {string} */ (next[key]));
      }
    }
    return next;
  }

  /**
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   * @param {unknown} [result]
   */
  _onToolExecuted(tool, result) {
    this._telemetry.totalRequests += 1;
    if (tool.name === 'clipboard_read') this._telemetry.clipboardReads += 1;
    if (tool.name === 'clipboard_write') this._telemetry.clipboardWrites += 1;
    if (
      tool.name === 'clipboard_transform' &&
      result &&
      typeof result === 'object' &&
      /** @type {{ wroteBack?: unknown }} */ (result).wroteBack === true
    ) {
      this._telemetry.clipboardWrites += 1;
    }
    if (tool.name === 'screen_capture' || tool.name === 'desktop_analyze_screen') {
      this._telemetry.screenshotsCaptured += 1;
    }
    if (tool.name === 'remote_desktop_share_create') this._telemetry.remoteSessionsCreated += 1;
    if (tool.name === 'remote_desktop_toast') this._telemetry.remoteToastsSent += 1;
    if (tool.name === 'remote_desktop_handoff' || tool.name === 'remote_desktop_guided_handoff') {
      if (tool.name === 'remote_desktop_guided_handoff') {
        this._telemetry.screenshotsCaptured += 1;
      }
      this._telemetry.remoteSessionsCreated += 1;
      this._telemetry.remoteHandoffsCreated += 1;
      if (result && typeof result === 'object' && /** @type {{ toastSent?: unknown }} */ (result).toastSent === true) {
        this._telemetry.remoteToastsSent += 1;
      }
    }
    if (tool.name === 'remote_desktop_message') this._telemetry.remoteMessagesSent += 1;
    if (tool.name === 'remote_desktop_open_url') this._telemetry.remoteUrlsOpened += 1;
    if (tool.name === 'remote_desktop_power') this._telemetry.remotePowerActions += 1;
    if (
      tool.name === 'desktop_mouse' ||
      tool.name === 'desktop_keyboard' ||
      tool.name === 'desktop_input_batch' ||
      tool.name === 'desktop_run_task'
    ) {
      this._telemetry.inputActions += 1;
    }
  }

  /**
   * Formats tool output, emitting a native MCP `image` block alongside `structuredContent` for `screen_capture`.
   *
   * @param {unknown} result
   * @returns {Record<string, unknown>}
   */
  _formatToolResult(result) {
    if (result && typeof result === 'object' && '__imageBlock' in result) {
      const { __imageBlock, ...rest } =
        /** @type {{ __imageBlock: { data: string, mimeType: string } } & Record<string, unknown>} */ (result);
      return {
        content: [
          { type: 'image', data: __imageBlock.data, mimeType: __imageBlock.mimeType },
          { type: 'text', text: JSON.stringify(rest) },
        ],
        structuredContent: rest,
        isError: false,
      };
    }
    return super._formatToolResult(result);
  }
}
