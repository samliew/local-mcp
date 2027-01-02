// @ts-check
/**
 * `Local Automation` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Provides cross-service DAG workflows (`WorkflowRunner`), macro tool projection
 * (`macro_<id>`), and a `croner`-backed `CronScheduler` with fail-closed security
 * boundaries (explicit `allowUnattendedWrite`, aggregated `ApprovalQueue` grants,
 * static scope union preflight, and TOCTOU Read-Only checks).
 */
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { createPanelHtmlLoader, McpServiceBase } from '../shared/mcp-service-base.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../shared/settings-store.js';
import { describeCronExpression } from './cron-describe.js';
import { AutomationEventTriggerManager } from './event-trigger-manager.js';
import { CronScheduler } from './scheduler.js';
import { buildMacroTools, createAutomationTools } from './tools.js';
import { handleInboundWebhook, WebhookSecretStore } from './webhook-trigger.js';
import { WorkflowRunner } from './workflow-runner.js';
import { WorkflowStore } from './workflow-store.js';

export const MCP_APP_AUTOMATION_PANEL_URI = 'ui://local-automation/panel.html';

const loadAutomationPanelHtml = createPanelHtmlLoader(import.meta.url, 'mcp-app/panel.html');

/**
 * `Local Automation` MCP service (`id: 'automation'`, `routePrefix: '/automation'`).
 */
export class LocalAutomationService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   toolsetProfile?: 'full' | 'compact',
   *   disabledTools?: string[],
   *   dataDir?: string,
   *   workflowsDir?: string,
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   auditStore?: import('../shared/audit-store.js').AuditStore | null,
   *   getAuditStore?: () => import('../shared/audit-store.js').AuditStore | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   webhookNotifier?: import('../shared/webhook-notifier.js').WebhookNotifier | null,
   *   settingsStore?: import('../shared/settings-store.js').SettingsStore | null,
   *   getAutomationSettings?: () => import('../shared/settings-store.js').AutomationServiceSettings,
   *   getDashboardUrl?: () => string,
   *   isGlobalReadOnly?: () => boolean,
   *   isEnforceRemoteTargetOptIn?: () => boolean,
   *   isServiceReadOnly?: (serviceId?: string) => boolean,
   *   dispatchTool?: import('./workflow-runner.js').DispatchToolFn,
   *   inspectTool?: import('./workflow-runner.js').InspectToolFn | null,
   *   workflowStore?: WorkflowStore | null,
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'automation',
      name: 'Local Automation',
      description: 'Cross-service DAG workflows, macro tools, and built-in cron scheduler.',
      routePrefix: '/automation',
      dashboardPath: '/automation',
      scopes: ['automation:read', 'automation:write'],
      enabled: options.enabled ?? false,
      trayEnabled: options.trayEnabled ?? false,
      readOnly: options.readOnly ?? false,
      toolsetProfile: options.toolsetProfile,
      isGlobalReadOnly: options.isGlobalReadOnly,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
    });

    this._settingsStore = options.settingsStore ?? null;
    this._getAutomationSettings =
      options.getAutomationSettings ??
      (() => this._settingsStore?.get().services?.automation ?? DEFAULT_AUTOMATION_SETTINGS);
    this._getDashboardUrl = options.getDashboardUrl ?? (() => 'http://127.0.0.1:8933');
    this._isServiceReadOnly = options.isServiceReadOnly ?? (() => false);
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.disabledTools = new Set(options.disabledTools ?? []);
    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = this.enabled ? 'running' : 'stopped';

    this._telemetry = {
      totalRequests: 0,
      workflowRuns: 0,
      scheduledRuns: 0,
      failedRuns: 0,
    };

    const dataDir = options.dataDir ?? getDefaultDataDir();

    this._webhookSecrets = new WebhookSecretStore(path.join(dataDir, 'automation', 'webhook-secrets.json'), {
      auditStore: options.auditStore ?? null,
      getAuditStore: options.getAuditStore,
    });
    this._webhookNotifier = options.webhookNotifier ?? null;
    this._webhookInFlight = { count: 0 };
    this._lastSyncedWorkflowVersion = -1;

    this._workflowStore =
      options.workflowStore ??
      new WorkflowStore({
        dataDir,
        workflowsDir: options.workflowsDir,
        auditStore: options.auditStore ?? null,
        getAuditStore: options.getAuditStore,
        onDelete: (id) => {
          this._webhookSecrets.deleteSecret(id);
        },
      });

    /** @type {import('./workflow-runner.js').DispatchToolFn} */
    this._dispatchToolFn =
      options.dispatchTool ??
      (async (service, tool) => {
        throw new Error(`No cross-service dispatcher wired for ${service}.${tool}`);
      });

    /** @type {import('./workflow-runner.js').InspectToolFn | null} */
    this._inspectToolFn = options.inspectTool ?? null;

    const isReadOnlyCheck = (/** @type {string | undefined} */ serviceId) => {
      if (this._isGlobalReadOnly() || this.readOnly) return true;
      if (serviceId && serviceId !== 'automation' && this._isServiceReadOnly(serviceId)) return true;
      return false;
    };

    const origRecordRun = this._workflowStore.recordRun.bind(this._workflowStore);
    this._workflowStore.recordRun = (record) => {
      origRecordRun(record);
      if (record.status !== 'running') {
        this._telemetry.workflowRuns += 1;
        if (record.trigger === 'cron') this._telemetry.scheduledRuns += 1;
        if (record.status === 'failed' || record.status === 'cancelled') this._telemetry.failedRuns += 1;
      }
    };

    this._runner = new WorkflowRunner({
      workflowStore: this._workflowStore,
      dispatchTool: (service, tool, args, ctx) => this._dispatchToolFn(service, tool, args, ctx),
      inspectTool: (serviceId, toolName) => (this._inspectToolFn ? this._inspectToolFn(serviceId, toolName) : null),
      isReadOnly: isReadOnlyCheck,
      approvalQueue: this._approvalQueue,
      auditLog: this._auditLog,
    });

    this._scheduler = new CronScheduler({
      workflowStore: this._workflowStore,
      workflowRunner: this._runner,
      dataDir,
      isReadOnly: isReadOnlyCheck,
      webhookNotifier: options.webhookNotifier ?? null,
      auditLog: this._auditLog,
    });

    this._eventTriggers = new AutomationEventTriggerManager({
      getWorkflows: () => this._workflowStore.list(),
      isReadOnly: () => isReadOnlyCheck('automation'),
      runWorkflow: async (wf, opts) => {
        const analysis = this._runner.analyzeWorkflow(wf);
        if (analysis.writeSteps.length > 0 && opts.allowUnattendedWrite !== true) {
          this._auditLog?.record({
            clientIp: '127.0.0.1',
            httpMethod: 'POST',
            transport: 'automation',
            path: '/automation',
            rpcMethod: `event/${opts.trigger}`,
            toolName: `automation_event:${wf.id}`,
            argsSummary: null,
            outcome: 'policy_blocked',
            statusCode: 403,
            durationMs: 0,
            note: `Blocked unattended ${opts.trigger} run for "${wf.id}": workflow has write steps and allowUnattendedWrite is false.`,
          });
          return {
            status: 'skipped',
            error: `Blocked unattended ${opts.trigger} run for "${wf.id}": workflow has write steps and allowUnattendedWrite is false.`,
          };
        }
        const narrowScopes = analysis.requiredScopes.filter((s) => s !== '*');
        return this._runner.run(wf, {
          trigger: opts.trigger,
          inputs: opts.inputs,
          callerScopes: narrowScopes,
          skipApproval: opts.allowUnattendedWrite === true,
        });
      },
    });

    /** @type {Set<string>} */
    this._projectedMacroNames = new Set();
    /** @type {Map<string, string>} */
    this._macroWorkflowIds = new Map();

    const buildPanelState = () => {
      const cfg = this._getAutomationSettings();
      const workflows = this._workflowStore.list().map((wf) => {
        const analysis = this._runner.analyzeWorkflow(wf);
        return {
          id: wf.id,
          name: wf.name,
          description: wf.description,
          enabled: wf.enabled,
          exposeAsTool: wf.exposeAsTool,
          allowRemoteMcp: Boolean(wf.allowRemoteMcp),
          stepCount: wf.steps.length,
          writeStepCount: analysis.writeSteps.length,
          requiredScopes: analysis.requiredScopes,
          schedule: wf.schedule ?? null,
          scheduleHuman: wf.schedule?.cron ? describeCronExpression(wf.schedule.cron) : null,
          webhook: wf.webhook ?? null,
          webhookSecretConfigured: this._webhookSecrets.hasSecret(wf.id),
        };
      });
      return {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        state: this.state,
        dashboardUrl: `${this._getDashboardUrl().replace(/\/+$/, '')}/automation`,
        settings: cfg,
        workflows,
        schedules: this._scheduler.listSchedules(),
        activeRuns: this._runner.getActiveRuns(),
        recentRuns: this._workflowStore.listRuns({ limit: 15 }),
      };
    };

    for (const tool of createAutomationTools({
      getStore: () => this._workflowStore,
      getRunner: () => this._runner,
      getScheduler: () => this._scheduler,
      isEffectiveReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
      isEnforceRemoteTargetOptIn: () => this._isEnforceRemoteTargetOptIn(),
      requireApproval: async (toolName, summary, opts = {}) => {
        if (!this._approvalQueue) {
          throw new Error(`Approval required for ${toolName}, but approval queue is unavailable (fail closed).`);
        }
        const reqClientIp =
          typeof (/** @type {{ clientIp?: string }} */ (opts).clientIp) === 'string' &&
          /** @type {{ clientIp?: string }} */ (opts).clientIp?.trim()
            ? /** @type {string} */ (/** @type {{ clientIp?: string }} */ (opts).clientIp?.trim())
            : '127.0.0.1';
        const decision = await this._approvalQueue.requestApproval({
          toolName,
          argsSummary: summary,
          clientIp: reqClientIp,
          timeoutMs: this.approvalTimeoutMs,
          signal: opts.signal,
          grantable: opts.grantable ?? false,
          preview: /** @type {any} */ (opts.preview),
        });
        if (!decision.approved) {
          throw new Error(decision.reason || `Operator denied ${toolName}.`);
        }
      },
      onSchedulesChanged: () => {
        this._scheduler.syncSchedules();
      },
      getPanelState: buildPanelState,
    })) {
      this.registerTool(
        /** @type {import('../shared/mcp-service-base.js').McpToolEntry} */ (/** @type {unknown} */ (tool))
      );
    }

    this.registerUiResource({
      uri: MCP_APP_AUTOMATION_PANEL_URI,
      name: 'Local Automation',
      title: 'Local Automation',
      description: 'Interactive Local Automation panel for workflows, cron schedules, and recent runs.',
      loadHtml: loadAutomationPanelHtml,
    });
  }

  /**
   * Wires or updates the cross-service dispatcher and tool inspector (called by Orchestrator).
   *
   * @param {import('./workflow-runner.js').DispatchToolFn} dispatchFn
   * @param {import('./workflow-runner.js').InspectToolFn | null} [inspectFn]
   */
  setDispatcher(dispatchFn, inspectFn = null) {
    this._dispatchToolFn = dispatchFn;
    this._inspectToolFn = inspectFn;
  }

  /** @returns {WorkflowStore} */
  getWorkflowStore() {
    return this._workflowStore;
  }

  /** @returns {WorkflowRunner} */
  getWorkflowRunner() {
    return this._runner;
  }

  /** @returns {CronScheduler} */
  getScheduler() {
    return this._scheduler;
  }

  /**
   * Re-synchronizes dynamically projected `macro_<id>` tools in the registry.
   */
  syncMacroTools() {
    for (const prev of this._projectedMacroNames) {
      this._tools.delete(prev);
    }
    this._projectedMacroNames.clear();
    this._macroWorkflowIds.clear();

    const macros = buildMacroTools({
      getStore: () => this._workflowStore,
      getRunner: () => this._runner,
      isEnforceRemoteTargetOptIn: () => this._isEnforceRemoteTargetOptIn(),
    });
    for (const tool of macros) {
      if (this._tools.has(tool.name)) continue;
      this.registerTool(
        /** @type {import('../shared/mcp-service-base.js').McpToolEntry} */ (/** @type {unknown} */ (tool))
      );
      this._projectedMacroNames.add(tool.name);
      if (typeof tool.workflowId === 'string') {
        this._macroWorkflowIds.set(tool.name, tool.workflowId);
      }
    }
    this._lastSyncedWorkflowVersion = this._workflowStore.version;
  }

  /**
   * Synchronizes both macro tools and cron schedules after a workflow CRUD change.
   */
  syncWorkflows() {
    this.syncMacroTools();
    this._scheduler.syncSchedules();
    this.notifyToolsListChanged();
  }

  /**
   * @override
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   * @param {Record<string, unknown> | undefined} authContext
   */
  _isToolVisibleForCaller(tool, authContext) {
    if (!tool.name.startsWith('macro_') && !this._macroWorkflowIds.has(tool.name)) return true;
    const wfId = this._macroWorkflowIds.get(tool.name);
    if (!wfId) return false;
    const wf = this._workflowStore.get(wfId);
    if (!wf) return false;
    return isTargetAllowedForCaller(wf, authContext, {
      enforceRemoteTargetOptIn: this._isEnforceRemoteTargetOptIn(),
      defaultAllow: false,
    });
  }

  /** @override */
  async _beforeListTools() {
    if (this._lastSyncedWorkflowVersion !== this._workflowStore.version) {
      this.syncMacroTools();
    }
    await super._beforeListTools();
  }

  /** @override */
  async start() {
    await super.start();
    this._workflowStore.load();
    this.syncMacroTools();
    if (this.enabled) {
      this._scheduler.start();
      this._eventTriggers.start();
    }
  }

  /** @override */
  async stop() {
    this._eventTriggers.stop();
    this._scheduler.stop();
    this._runner.cancelAll();
    await this._scheduler.flushState();
    await super.stop();
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    const base = super.getStatus();
    const workflows = this._workflowStore.list();
    const schedules = this._scheduler.listSchedules();
    return {
      ...base,
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        workflows: {
          total: workflows.length,
          enabled: workflows.filter((w) => w.enabled).length,
          macros: workflows.filter((w) => w.enabled && w.exposeAsTool).length,
        },
        schedules: {
          total: schedules.length,
          active: schedules.filter((s) => s.enabled && s.workflowEnabled).length,
        },
        activeRuns: this._runner.getActiveRuns().length,
      },
    };
  }

  /**
   * @returns {{ totalRequests: number, workflowRuns: number, scheduledRuns: number, failedRuns: number, sampleCount: number, p50Ms: number, p95Ms: number, topTools: Array<{ tool: string, count: number }> }}
   */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...snap,
      ...this._telemetry,
    };
  }

  /**
   * @override
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} _tool
   * @param {unknown} _result
   */
  _onToolExecuted(_tool, _result) {
    this._telemetry.totalRequests += 1;
  }

  /**
   * Generates or rotates the HMAC-SHA256 signing secret for `workflowId`.
   *
   * @param {string} workflowId
   * @returns {{ workflowId: string, secret: string }}
   */
  rotateWebhookSecret(workflowId) {
    const wf = this._workflowStore.get(workflowId);
    if (!wf) {
      throw new Error(`Workflow "${workflowId}" not found.`);
    }
    const secret = this._webhookSecrets.generateSecret(wf.id);
    return { workflowId: wf.id, secret };
  }

  /**
   * Deletes the stored webhook secret for `workflowId`.
   *
   * @param {string} workflowId
   * @returns {{ workflowId: string, deleted: boolean }}
   */
  deleteWebhookSecret(workflowId) {
    const deleted = this._webhookSecrets.deleteSecret(workflowId);
    return { workflowId, deleted };
  }

  /**
   * Handles an inbound `POST /automation/hook/:workflowId` webhook request from `GatewayServer`.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} workflowId
   * @param {{
   *   isPaused: () => boolean,
   *   rateLimiter: import('../shared/rate-limiter.js').RateLimiter,
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   sync?: boolean,
   * }} deps
   */
  async handleWebhookRequest(req, res, workflowId, deps) {
    await handleInboundWebhook(req, res, workflowId, {
      isPaused: deps.isPaused,
      rateLimiter: deps.rateLimiter,
      secretStore: this._webhookSecrets,
      getWorkflow: (id) => this._workflowStore.get(id),
      workflowRunner: this._runner,
      webhookNotifier: this._webhookNotifier,
      auditLog: deps.auditLog ?? this._auditLog,
      sync: deps.sync,
      inFlightCounter: this._webhookInFlight,
    });
  }
}
