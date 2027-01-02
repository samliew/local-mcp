// @ts-check
/**
 * `Local Download` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Wraps the headless Mister Download Manager sidecar (`MdmManager`, `MdmIpcClient`, `MdmCliClient`)
 * with v1 MCP tools, SSRF/redirect/folder/disk guardrails, `ApprovalQueue` gating,
 * kill-switch concurrency isolation, and pre-signed URL audit redaction.
 */
import { z } from 'zod';
import { createPanelHtmlLoader, McpServiceBase, raceAbort } from '../shared/mcp-service-base.js';
import { Semaphore } from '../shared/perf.js';
import { validateWithZod } from '../shared/schemas.js';
import { DEFAULT_DOWNLOAD_SETTINGS, DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';
import { MdmCliClient, MdmIpcClient } from './mdm-client.js';
import { sanitizeDownloadArgsForAudit, sanitizeUrlForAudit } from './policy.js';
import { DownloadScheduler } from './scheduler.js';
import { createDownloadTaskAgentTools } from './task-agent.js';
import { createDownloadTools } from './tools.js';

export const MCP_APP_DOWNLOAD_PANEL_URI = 'ui://local-download/panel.html';

const loadDownloadPanelHtml = createPanelHtmlLoader(import.meta.url, 'mcp-app/panel.html');

const BLOCKING_TOOL_NAMES = new Set(['download_wait_for', 'download_and_wait', 'download_video', 'download_run_task']);
const FAST_BYPASS_TOOL_NAMES = new Set(['download_pause', 'download_status', 'download_list']);

/**
 * `Local Download` MCP service (`id: 'download'`, `routePrefix: '/download'`).
 */
export class LocalDownloadService extends McpServiceBase {
  /**
   * @param {{ enabled?: boolean, trayEnabled?: boolean, readOnly?: boolean, toolsetProfile?: 'full' | 'compact', disabledTools?: string[], auditLog?: import('../shared/audit-log.js').AuditLog | null, approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null, approvalTimeoutMs?: number, llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null, mdmManager?: import('./mdm-manager.js').MdmManager | null, ipcClient?: MdmIpcClient | null, cliClient?: MdmCliClient | null, getDownloadSettings?: () => import('../shared/settings-store.js').DownloadServiceSettings, getTaskAgentSettings?: () => import('../shared/settings-store.js').TaskAgentSettings, isGlobalReadOnly?: () => boolean, lookupFn?: import('node:dns/promises').lookup, probeFn?: typeof import('../shared/ssrf-guard.js').pinnedProbe, archiveExecFileFn?: import('./archive.js').ArchiveExecFileFn, platform?: NodeJS.Platform, homeDir?: string, schedule?: import('./scheduler.js').DownloadScheduleConfig, onScheduleChange?: (schedule: import('./scheduler.js').NormalizedDownloadSchedule) => void | Promise<void> }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'download',
      name: 'Local Download',
      description: 'Multi-connection resumable download manager, media/torrent/archive inspector, and safe extractor.',
      routePrefix: '/download',
      dashboardPath: '/download',
      scopes: ['download:read', 'download:write'],
      enabled: options.enabled ?? true,
      trayEnabled: options.trayEnabled ?? false,
      readOnly: options.readOnly ?? false,
      toolsetProfile: options.toolsetProfile,
      isGlobalReadOnly: options.isGlobalReadOnly,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
      llmRouter: options.llmRouter ?? null,
    });

    this._mdm = options.mdmManager ?? null;
    this._getDownloadSettings =
      options.getDownloadSettings ?? (() => this._mdm?.getSettings() ?? DEFAULT_DOWNLOAD_SETTINGS);
    this._getTaskAgentSettings = options.getTaskAgentSettings ?? (() => DEFAULT_TASK_AGENT_SETTINGS);

    const dataDir = this._mdm?.getSnapshot().dataDir ?? '';
    this._ipcClient =
      options.ipcClient ?? (this._mdm ? this._mdm.getIpcClient() : new MdmIpcClient({ dataDir: dataDir || '.' }));
    this._cliClient =
      options.cliClient ??
      (this._mdm
        ? this._mdm.getCliClient()
        : new MdmCliClient({ cliBin: () => this._mdm?.getSnapshot().cliBin ?? null, dataDir: dataDir || '.' }));

    this._scheduler = new DownloadScheduler({
      queueControl: (action) => this._ipcClient.queueControl(action),
      onPersist: options.onScheduleChange ?? null,
    });
    /** @type {import('./scheduler.js').DownloadScheduleConfig | null} */
    this._initialSchedule = options.schedule ?? null;

    this._lookupFn = options.lookupFn;
    this._probeFn = options.probeFn;
    this._archiveExecFileFn = options.archiveExecFileFn;
    this._platform = options.platform;
    this._homeDir = options.homeDir;

    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.disabledTools = new Set(options.disabledTools ?? []);
    this.state = /** @type {'stopped'} */ ('stopped');

    // Dedicated concurrency pool for long-running blocking tools so waits cannot starve emergency pause.
    this._blockingLimiter = new Semaphore(4);
    /** @type {Promise<void> | null} */
    this._mdmStartPromise = null;
    /** @type {number[]} */
    this._recentThroughputKbps = [];

    this._telemetry = {
      totalRequests: 0,
      downloadsAdded: 0,
      downloadsPaused: 0,
      downloadsRemoved: 0,
      inspectionsRun: 0,
      archivesExtracted: 0,
    };

    for (const t of [
      ...createDownloadTools({
        getManager: () => this._mdm,
        getIpcClient: () => this._ipcClient,
        getCliClient: () => this._cliClient,
        getSettings: () => this._getDownloadSettings(),
        getLookupFn: () => this._lookupFn,
        getProbeFn: () => this._probeFn,
        getArchiveExecFileFn: () => this._archiveExecFileFn,
        getPlatform: () => this._platform ?? process.platform,
        getHomeDir: () => this._homeDir,
        getSchedule: () => this._scheduler.getStatus(),
        setSchedule: (cfg) => this._scheduler.applySchedule(cfg),
        recordThroughputSample: (bps) => this.recordThroughputSample(bps),
      }),
      ...createDownloadTaskAgentTools({
        getLlmRouter: () => this._llmRouter,
        getTaskAgentSettings: () => this._getTaskAgentSettings(),
        getSettings: () => this._getDownloadSettings(),
        getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
        getDisabledTools: () => this.disabledTools,
        getToolsMap: () => this._tools,
        buildContext: (signal) => this._buildToolContext({ signal }),
        getTelemetry: () => this._telemetryTracker,
      }),
    ]) {
      this.registerTool(t);
    }

    this.registerUiResource({
      uri: MCP_APP_DOWNLOAD_PANEL_URI,
      name: 'Local Download Queue',
      title: 'Local Download Queue',
      description: 'Interactive Local Download Queue panel for monitoring transfers and Downloader Plugin status.',
      loadHtml: loadDownloadPanelHtml,
    });

    const buildPanelState = async (
      /** @type {Record<string, unknown>} */ ctx,
      /** @type {string | undefined} */ activeTab
    ) => {
      const mdmSnap = this._mdm?.getSnapshot() ?? null;
      const dlSettings = this._getDownloadSettings();
      /** @type {Array<Record<string, unknown>>} */
      let downloads = [];
      if (mdmSnap?.state === 'running') {
        try {
          const listRes = await this._ipcClient.list();
          this.recordThroughputSample(listRes?.speed ?? 0);
          if (Array.isArray(listRes?.downloads)) {
            const redact = dlSettings.redactUrlsInAudit !== false;
            downloads = redact
              ? listRes.downloads.map((d) =>
                  d && typeof d === 'object' && typeof d.url === 'string'
                    ? { ...d, url: sanitizeUrlForAudit(d.url) }
                    : d
                )
              : listRes.downloads;
          }
        } catch {
          // Ignore transient IPC read errors in panel state query.
        }
      }
      return {
        isLocalhost: Boolean(ctx.isLocalhost),
        ...(typeof ctx.toolProfile === 'string' ? { toolProfile: ctx.toolProfile } : {}),
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        dashboardUrl:
          typeof ctx.dashboardUrl === 'string' && ctx.dashboardUrl
            ? `${ctx.dashboardUrl}/download`
            : 'http://127.0.0.1:8933/download',
        plugin: mdmSnap
          ? {
              state: mdmSnap.state,
              installed: mdmSnap.installed,
              version: mdmSnap.version,
              downloadDir: mdmSnap.downloadDir,
            }
          : { state: 'not_installed', installed: false, version: null, downloadDir: dlSettings.defaultDownloadDir },
        settings: {
          blockInternalUrls: dlSettings.blockInternalUrls,
          allowTorrents: dlSettings.allowTorrents,
          allowFtp: dlSettings.allowFtp,
          allowMediaDownload: dlSettings.allowMediaDownload,
        },
        downloads,
        ...(activeTab ? { activeTab } : {}),
      };
    };

    this.registerTool({
      name: 'download_open_panel',
      title: 'Local Download Queue',
      category: 'read',
      requiredScope: 'download:read',
      readOnlyAllowed: true,
      description:
        'Open the interactive Local Download Queue panel to monitor active transfers and Downloader Plugin status.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: MCP_APP_DOWNLOAD_PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Local Download Queue' },
            { type: 'global', title: 'Local Download Queue' },
          ],
        },
      },
      zodSchema: z.object({
        tab: z.enum(['queue', 'plugin']).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['queue', 'plugin'],
            description: 'Optional initial tab to open inside the Local Download Queue panel.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => buildPanelState(ctx, typeof args?.tab === 'string' ? args.tab : undefined),
    });

    this.registerTool({
      name: 'download_app_get_state',
      title: 'Get Local Download Panel State',
      category: 'read',
      requiredScope: 'download:read',
      readOnlyAllowed: true,
      description: 'Internal read-only state query for the Local Download Queue panel.',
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
   * Starts Local Download immediately and kicks off MDM in the background when
   * `enabled && autoStartSidecar` so sidecar startup never blocks `/mcp` or the dashboard.
   *
   * @returns {Promise<void>}
   */
  async start() {
    await super.start();
    if (!this.enabled) return;
    const dlSettings = this._getDownloadSettings();
    const initialSchedule =
      this._initialSchedule ??
      /** @type {import('./scheduler.js').DownloadScheduleConfig | undefined} */ (
        /** @type {Record<string, unknown>} */ (dlSettings).schedule
      );
    if (initialSchedule && typeof initialSchedule === 'object') {
      await this._scheduler.applySchedule(initialSchedule, { persist: false }).catch(() => {
        // Ignore invalid persisted schedule during startup; operator can overwrite via download_schedule_set.
      });
    }
    if (!this._mdm) return;
    if (!dlSettings.enabled || !dlSettings.autoStartSidecar) return;

    const startPromise = this._mdm.start().catch(() => {
      // Non-blocking background start: surface errors via mdmManager.getSnapshot().lastError.
    });
    this._mdmStartPromise = startPromise;
    void startPromise.finally(() => {
      if (this._mdmStartPromise === startPromise) {
        this._mdmStartPromise = null;
      }
    });
  }

  /**
   * Stops Local Download, tears down active schedule cron jobs, and cleanly stops the MDM sidecar.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this._scheduler.stop();
    await super.stop();
    if (this._mdm) {
      await this._mdm.stop();
    }
  }

  /**
   * Alias for `stop()` to ensure cron jobs and sidecar resources are released.
   *
   * @returns {Promise<void>}
   */
  async close() {
    await this.stop();
  }

  /**
   * Lightweight restart: reloads service config/tools while leaving MDM running
   * so active downloads are not interrupted.
   *
   * @returns {Promise<void>}
   */
  async quickRestart() {
    await super.quickRestart();
  }

  /**
   * Full cold restart: stops MDM cleanly via `stop()`, then restarts once via `start()`.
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
    const base = super.getStatus();
    const mdmSnap = this._mdm?.getSnapshot() ?? null;
    /** @type {import('../shared/service-plugin.js').ServiceHealthStatus['state']} */
    let effectiveState = base.state;
    if (base.enabled && base.state === 'running' && mdmSnap && !mdmSnap.installed) {
      effectiveState = 'not_installed';
    }
    return {
      ...base,
      state: effectiveState,
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        cliAvailable: Boolean(mdmSnap?.cliBin),
        mdm: mdmSnap,
      },
    };
  }

  /**
   * @param {number} bytesPerSec
   */
  recordThroughputSample(bytesPerSec) {
    const kbps = Math.max(0, Math.round((Number(bytesPerSec) || 0) / 1024));
    this._recentThroughputKbps.push(kbps);
    if (this._recentThroughputKbps.length > 24) {
      this._recentThroughputKbps.splice(0, this._recentThroughputKbps.length - 24);
    }
  }

  /**
   * @returns {{ totalRequests: number, downloadsAdded: number, downloadsPaused: number, downloadsRemoved: number, inspectionsRun: number, archivesExtracted: number, recentThroughputKbps: number[], sampleCount: number, p50Ms: number, p95Ms: number, topTools: Array<{ tool: string, count: number }> }}
   */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...snap,
      ...this._telemetry,
      recentThroughputKbps: [...this._recentThroughputKbps],
    };
  }

  /**
   * Strips pre-signed URL query strings and credentials before recording audit entries.
   *
   * @override
   * @param {string} _toolName
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  _sanitizeAuditArgs(_toolName, args) {
    const sanitized = sanitizeDownloadArgsForAudit(args, this._getDownloadSettings());
    return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
      ? /** @type {Record<string, unknown>} */ (sanitized)
      : args;
  }

  /**
   * Executes a single tool by name, routing long-running blocking tools through a dedicated
   * `Semaphore(4)` and allowing fast kill-switch/status tools (`download_pause`, `download_queue_control` `stop`,
   * `download_status`, `download_list`) to bypass `_toolLimiter` so waits cannot starve emergency stops.
   *
   * @override
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ scopes: string[] }} authContext
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void }} [runtime]
   * @returns {Promise<unknown>}
   */
  async callTool(name, args, authContext, runtime = {}) {
    const tool = this._tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool "${name}".`);
    }
    if (this.disabledTools.has(tool.name)) {
      throw new Error(`Tool "${name}" is disabled in ${this.name} settings.`);
    }
    if (tool.isTaskAgentTool && this._llmRouter) {
      const ready = await this._llmRouter.hasAvailableProvider(this.id).catch(() => false);
      if (!ready) {
        throw new Error(`Task Agent is disabled or no LLM provider is available for ${this.name}.`);
      }
    }
    if (!authContext.scopes.includes(tool.requiredScope)) {
      throw new Error(`Insufficient scope: "${name}" requires "${tool.requiredScope}".`);
    }
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    if (effectiveReadOnly && tool.category !== 'read' && tool.category !== 'web' && !tool.readOnlyAllowed) {
      throw new Error(`Tool "${name}" is blocked in Read-Only mode.`);
    }

    let validatedArgs = args;
    if (tool.zodSchema) {
      const check = validateWithZod(tool.zodSchema, args);
      if (!check.ok) {
        const err = new Error(`Invalid arguments for "${name}": ${check.error}`);
        /** @type {Error & { code?: number }} */ (err).code = -32602;
        throw err;
      }
      validatedArgs = /** @type {Record<string, unknown>} */ (check.data);
    }

    const authMeta = /** @type {{ scopes: string[], isLocalhost?: boolean, toolProfile?: string }} */ (authContext);
    const invoke = () =>
      tool.handler(
        validatedArgs,
        this._buildToolContext({
          ...runtime,
          scopes: authMeta.scopes,
          isLocalhost: Boolean(authMeta.isLocalhost),
          toolProfile: authMeta.toolProfile,
        })
      );
    const bypassLimiter =
      FAST_BYPASS_TOOL_NAMES.has(name) || (name === 'download_queue_control' && validatedArgs.action === 'stop');

    /** @type {Promise<unknown>} */
    let running;
    if (bypassLimiter) {
      running = invoke();
    } else if (BLOCKING_TOOL_NAMES.has(name)) {
      running = this._blockingLimiter.run(invoke, runtime.signal);
    } else {
      running = this._toolLimiter.run(invoke, runtime.signal);
    }

    const result = runtime.signal ? await raceAbort(running, runtime.signal) : await running;
    this._onToolExecuted(tool, result);
    return result;
  }

  /**
   * @override
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, scopes?: string[], isLocalhost?: boolean, toolProfile?: string }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    const aq = this._approvalQueue;
    return {
      ...super._buildToolContext(runtime),
      getDownloadSettings: () => this._getDownloadSettings(),
      requestApproval: aq
        ? async (/** @type {string} */ toolName, /** @type {Record<string, unknown>} */ args) => {
            const sanitized = this.sanitizeAuditArgs(toolName, args);
            const urls = Array.isArray(args?.urls) ? args.urls.filter((u) => typeof u === 'string') : [];
            const isUrlMagnet = (/** @type {string} */ u) => u.trim().toLowerCase().startsWith('magnet:');
            const isMagnet =
              args?.protocol === 'magnet:' ||
              (typeof args?.url === 'string' && isUrlMagnet(args.url)) ||
              urls.some(isUrlMagnet);
            let scopeKey = `download:${toolName}`;
            let nonGrantableOrigin = false;
            /** @param {string} rawUrl */
            const resolveOriginScope = (rawUrl) => {
              const parsed = new URL(rawUrl);
              if (parsed.protocol === 'magnet:' || !parsed.host) {
                return null;
              }
              const origin =
                parsed.origin && parsed.origin !== 'null' ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
              return `origin:${origin}`;
            };
            if (typeof args?.url === 'string' && args.url.trim()) {
              try {
                const resolved = resolveOriginScope(args.url);
                if (resolved) {
                  scopeKey = resolved;
                } else {
                  nonGrantableOrigin = true;
                }
              } catch {
                nonGrantableOrigin = true;
              }
            } else if (urls.length > 0) {
              const originSet = new Set();
              for (const u of urls) {
                try {
                  const resolved = resolveOriginScope(u);
                  if (!resolved) {
                    nonGrantableOrigin = true;
                    break;
                  }
                  originSet.add(resolved);
                } catch {
                  nonGrantableOrigin = true;
                  break;
                }
              }
              if (!nonGrantableOrigin && originSet.size === 1) {
                scopeKey = [...originSet][0];
              } else {
                nonGrantableOrigin = true;
              }
            }
            const isBatchDelete =
              toolName === 'download_control_batch' && Array.isArray(args?.deleteIds) && args.deleteIds.length > 0;
            const grantable = !(
              (toolName === 'download_remove' && Boolean(args?.delete_files)) ||
              isBatchDelete ||
              toolName === 'download_extract_archive' ||
              toolName === 'download_run_task' ||
              isMagnet ||
              nonGrantableOrigin
            );
            return aq.requestApproval({
              toolName,
              argsSummary: JSON.stringify(sanitized).slice(0, 200),
              clientIp: 'mcp',
              timeoutMs: this.approvalTimeoutMs,
              signal: runtime.signal,
              scopeKey,
              grantable,
            });
          }
        : undefined,
    };
  }

  /**
   * @override
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   * @param {unknown} result
   */
  _onToolExecuted(tool, result) {
    this._telemetry.totalRequests += 1;
    const resObj = result && typeof result === 'object' ? /** @type {Record<string, unknown>} */ (result) : null;

    if (tool.name === 'download_add' || tool.name === 'download_and_wait' || tool.name === 'download_video') {
      this._telemetry.downloadsAdded += 1;
    } else if (tool.name === 'download_add_batch') {
      const addedList = Array.isArray(resObj?.added) ? resObj.added : [];
      this._telemetry.downloadsAdded += addedList.length;
    } else if (tool.name === 'download_pause') {
      const doneList = Array.isArray(resObj?.done) ? resObj.done : [];
      this._telemetry.downloadsPaused += doneList.length;
    } else if (tool.name === 'download_remove') {
      const doneList = Array.isArray(resObj?.done) ? resObj.done : [];
      this._telemetry.downloadsRemoved += doneList.length;
    } else if (tool.name === 'download_cleanup' && resObj?.dryRun !== true) {
      const removedList = Array.isArray(resObj?.removed) ? resObj.removed : [];
      this._telemetry.downloadsRemoved += removedList.length;
    } else if (
      tool.name === 'download_probe_url' ||
      tool.name === 'download_inspect_video' ||
      tool.name === 'download_inspect_torrent' ||
      tool.name === 'download_inspect_archive'
    ) {
      this._telemetry.inspectionsRun += 1;
    } else if (tool.name === 'download_extract_archive') {
      this._telemetry.archivesExtracted += 1;
    }
  }
}
