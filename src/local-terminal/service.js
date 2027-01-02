// @ts-check
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { formatApprovalArgsSummary, redactInlineCredentials } from '../shared/audit-log.js';
import { McpServiceBase, createPanelHtmlLoader } from '../shared/mcp-service-base.js';
import { PtyManager, defaultShell } from './pty-manager.js';
import { PtySupervisorClient } from './pty-supervisor.js';
import { createTerminalTaskAgentTools } from './task-agent.js';
import { createTerminalTools } from './tools.js';
import { DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';

export const MCP_APP_TERMINAL_PANEL_URI = 'ui://local-terminal/panel.html';

const loadTerminalPanelHtml = createPanelHtmlLoader(import.meta.url, path.join('mcp-app', 'panel.html'));

/**
 * `Local Terminal` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Exposes interactive PTY sessions (`node-pty` with `spawn` fallback), ANSI stripping,
 * process-tree cleanup (`tree-kill`), and `ApprovalQueue` gating over `/terminal/mcp`.
 */
export class LocalTerminalService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   toolsetProfile?: 'full' | 'compact',
   *   approvalRequired?: boolean,
   *   allowElevated?: boolean,
   *   persistSessionsAcrossRestarts?: boolean,
   *   dataDir?: string | null,
   *   elevatedHelper?: import('../shared/elevated-helper.js').ElevatedHelper | null,
   *   approvalTimeoutMs?: number,
   *   maxSessions?: number,
   *   idleTimeoutMs?: number,
   *   allowedShells?: string[],
   *   presets?: import('./tools.js').TerminalPreset[],
   *   addPreset?: (preset: import('./tools.js').TerminalPreset) => Promise<void> | void,
   *   deletePreset?: (id: string) => Promise<boolean> | boolean,
   *   disabledTools?: string[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null,
   *   getTaskAgentSettings?: () => import('../shared/settings-store.js').TaskAgentSettings,
   *   isGlobalReadOnly?: () => boolean,
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'terminal',
      name: 'Local Terminal',
      description: 'Interactive PTY shell sessions, ANSI-clean output, and gated command execution.',
      routePrefix: '/terminal',
      dashboardPath: '/terminal',
      scopes: ['terminal:read', 'terminal:write'],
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

    this.approvalRequired = options.approvalRequired ?? true;
    this.allowElevated = options.allowElevated ?? false;
    this.persistSessionsAcrossRestarts = options.persistSessionsAcrossRestarts ?? false;
    this._supervisor = options.dataDir ? new PtySupervisorClient({ dataDir: options.dataDir }) : null;
    this._elevatedHelper = options.elevatedHelper ?? null;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.allowedShells = options.allowedShells ? [...options.allowedShells] : [];
    /** @type {import('./tools.js').TerminalPreset[]} */
    this.presets = options.presets ? [...options.presets] : [];
    this.disabledTools = new Set(options.disabledTools ?? []);
    this.state = /** @type {'stopped'} */ ('stopped');

    this.pty = new PtyManager({
      maxSessions: options.maxSessions,
      idleTimeoutMs: options.idleTimeoutMs,
      getAllowedShells: () => this.allowedShells,
      elevatedHelper: this._elevatedHelper,
      supervisor: this._supervisor,
      isPersistEnabled: () => this.persistSessionsAcrossRestarts,
      onChange: () => this.notifyResourcesListChanged(),
    });

    this._telemetry = {
      totalRequests: 0,
      sessionsCreated: 0,
      commandsExecuted: 0,
    };

    for (const t of [
      ...createTerminalTools({
        getPresets: () => this.presets,
        addPreset: async (preset) => {
          if (options.addPreset) {
            await options.addPreset(preset);
          } else {
            this.presets.push(preset);
          }
          this.notifyToolsListChanged();
        },
        deletePreset: async (id) => {
          const idx = this.presets.findIndex((p) => p.id === id);
          if (idx === -1) return false;
          if (options.deletePreset) {
            const persisted = await options.deletePreset(id);
            if (persisted === false) return false;
          }
          const curIdx = this.presets.findIndex((p) => p.id === id);
          if (curIdx !== -1) this.presets.splice(curIdx, 1);
          this.notifyToolsListChanged();
          return true;
        },
      }),
      ...createTerminalTaskAgentTools({
        getLlmRouter: () => this._llmRouter,
        getTaskAgentSettings: () => this._getTaskAgentSettings(),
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
      uri: MCP_APP_TERMINAL_PANEL_URI,
      name: 'Local Terminal',
      title: 'Local Terminal',
      description: 'Interactive Local Terminal panel for managing sessions, live output, and quick commands.',
      loadHtml: loadTerminalPanelHtml,
    });

    const buildPanelState = (
      /** @type {Record<string, unknown>} */ ctx,
      /** @type {string | undefined} */ activeTab
    ) => ({
      isLocalhost: Boolean(ctx.isLocalhost),
      ...(typeof ctx.toolProfile === 'string' ? { toolProfile: ctx.toolProfile } : {}),
      readOnly: this.readOnly || this._isGlobalReadOnly(),
      approvalRequired: this.approvalRequired,
      allowElevated: this.allowElevated,
      elevatedHelperActive: Boolean(this._elevatedHelper?.getStatus().active),
      maxSessions: this.pty.maxSessions,
      sessions: this.pty.listSessions(),
      dashboardUrl:
        typeof ctx.dashboardUrl === 'string' && ctx.dashboardUrl
          ? `${ctx.dashboardUrl}/terminal`
          : 'http://127.0.0.1:8933/terminal',
      ...(activeTab ? { activeTab } : {}),
    });

    this.registerTool({
      name: 'terminal_open_panel',
      title: 'Local Terminal',
      category: 'read',
      requiredScope: 'terminal:read',
      readOnlyAllowed: true,
      description: 'Open the interactive Local Terminal panel to view sessions, inspect live output, and run commands.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: MCP_APP_TERMINAL_PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Local Terminal', hideFloatingComposer: true },
            { type: 'global', title: 'Local Terminal' },
          ],
        },
      },
      zodSchema: z.object({
        tab: z.enum(['sessions', 'output', 'exec']).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['sessions', 'output', 'exec'],
            description: 'Optional initial tab to open inside the Local Terminal panel.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => buildPanelState(ctx, typeof args?.tab === 'string' ? args.tab : undefined),
    });

    this.registerTool({
      name: 'terminal_app_get_state',
      title: 'Get Local Terminal Panel State',
      category: 'read',
      requiredScope: 'terminal:read',
      readOnlyAllowed: true,
      description: 'Internal read-only state query for the Local Terminal panel.',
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

  /** @returns {Promise<void>} */
  async start() {
    await super.start();
    if (this.persistSessionsAcrossRestarts) {
      await this.pty.adoptSupervisorSessions().catch((err) => {
        console.warn(
          '[local-terminal] Failed to adopt persistent PTY sessions:',
          err instanceof Error ? err.message : String(err)
        );
      });
    }
  }

  /**
   * @param {{ keepPersistent?: boolean }} [opts]
   * @returns {Promise<void>}
   */
  async stop(opts = {}) {
    await this.pty.stopAll({ keepPersistent: Boolean(opts.keepPersistent) });
    await super.stop();
    this.state = 'stopped';
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    const sessions = this.pty.listSessions();
    return {
      ...super.getStatus(),
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        approvalRequired: this.approvalRequired,
        allowElevated: this.allowElevated,
        elevatedHelperActive: Boolean(this._elevatedHelper?.getStatus().active),
        maxSessions: this.pty.maxSessions,
        activeSessions: sessions.filter((s) => s.alive).length,
      },
    };
  }

  /** @returns {{ totalRequests: number, sessionsCreated: number, commandsExecuted: number, sampleCount: number, p50Ms: number, p95Ms: number, topTools: Array<{ tool: string, count: number }> }} */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...snap,
      ...this._telemetry,
    };
  }

  /** @returns {Record<string, unknown>} */
  _getServerCapabilities() {
    return {
      tools: { listChanged: true },
      resources: { subscribe: false, listChanged: true },
      logging: {},
    };
  }

  /**
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    return {
      ...super._buildToolContext(runtime),
      pty: this.pty,
      requireApproval: async (/** @type {string} */ toolName, /** @type {Record<string, unknown>} */ args) => {
        if (toolName === 'terminal_create' && this.allowedShells.length > 0) {
          const effectiveShell = typeof args.shell === 'string' && args.shell ? args.shell : defaultShell();
          if (!this.allowedShells.includes(effectiveShell)) {
            throw new Error(`Shell "${effectiveShell}" is not in the allowedShells list.`);
          }
        }
        const isElevated =
          Boolean(args.elevated) ||
          ((toolName === 'terminal_write' || toolName === 'terminal_signal') &&
            typeof args.session_id === 'string' &&
            this.pty.isElevatedSession(args.session_id)) ||
          (toolName === 'terminal_exec_batch' &&
            Array.isArray(args.commands) &&
            args.commands.some((c) => Boolean(c && typeof c === 'object' && /** @type {any} */ (c).elevated)));

        if (isElevated && !this.allowElevated) {
          throw new Error(
            'Elevated Terminal execution is disabled. Enable "Elevated Access" for Local Terminal in the dashboard first.'
          );
        }
        if (!this.approvalRequired && !isElevated) return;
        if (!this._approvalQueue) {
          throw new Error(`Tool "${toolName}" requires operator approval, but approval queue is unavailable.`);
        }
        let scopeKey = `terminal:${toolName}`;
        if (toolName === 'terminal_write' || toolName === 'terminal_signal') {
          const sid =
            typeof args.session_id === 'string' && args.session_id.trim() ? args.session_id.trim() : 'unknown';
          scopeKey = `session:${sid}`;
        } else if (toolName === 'terminal_delete_preset') {
          const presetId =
            typeof args.preset_id === 'string' && args.preset_id.trim()
              ? args.preset_id.trim()
              : typeof args.presetId === 'string' && args.presetId.trim()
                ? args.presetId.trim()
                : 'unknown';
          scopeKey = `preset:${presetId}`;
        } else if (toolName === 'terminal_exec' || toolName === 'terminal_create') {
          const resolvedCwd = path.resolve(
            typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : os.homedir()
          );
          scopeKey = `cwd:${resolvedCwd}`;
        }
        const nonGrantableTools = new Set([
          'terminal_exec',
          'terminal_exec_batch',
          'terminal_run_task',
          'terminal_run_checks',
          'terminal_create_preset',
          'terminal_delete_preset',
          'terminal_signal',
        ]);
        const grantable = !isElevated && !nonGrantableTools.has(toolName);
        const decision = await this._approvalQueue.requestApproval({
          toolName,
          argsSummary: formatApprovalArgsSummary(args, {
            priorityKeys: ['elevated', 'session_id', 'shell', 'cwd', 'command', 'name'],
            maxLen: 200,
          }),
          clientIp: 'mcp',
          timeoutMs: this.approvalTimeoutMs,
          signal: runtime.signal,
          scopeKey,
          grantable,
          ...(isElevated ? { elevated: true, badge: 'ADMINISTRATOR' } : {}),
        });
        if (!decision.approved) {
          throw new Error(`Approval denied for "${toolName}": ${decision.reason}`);
        }
        if (this.readOnly || this._isGlobalReadOnly()) {
          throw new Error(`Tool "${toolName}" is blocked: Local Terminal is now in Read-Only mode.`);
        }
        if (isElevated && !this.allowElevated) {
          throw new Error(
            `Tool "${toolName}" is blocked: Elevated Terminal access was disabled while awaiting approval.`
          );
        }
        if (toolName === 'terminal_create' && this.allowedShells.length > 0) {
          const effectiveShell = typeof args.shell === 'string' && args.shell ? args.shell : defaultShell();
          if (!this.allowedShells.includes(effectiveShell)) {
            throw new Error(`Shell "${effectiveShell}" is no longer in the allowedShells list.`);
          }
        }
      },
    };
  }

  /**
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} t
   * @param {string[] | undefined} grantedScopes
   * @returns {boolean}
   */
  _isToolVisible(t, grantedScopes) {
    if (t.name === 'terminal_run_preset' && this.presets.length === 0) return false;
    return super._isToolVisible(t, grantedScopes);
  }

  /**
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   */
  _onToolExecuted(tool) {
    this._telemetry.totalRequests += 1;
    if (tool.name === 'terminal_create') this._telemetry.sessionsCreated += 1;
    if (
      tool.name === 'terminal_write' ||
      tool.name === 'terminal_exec' ||
      tool.name === 'terminal_run_preset' ||
      tool.name === 'terminal_run_checks'
    ) {
      this._telemetry.commandsExecuted += 1;
    }
  }

  /**
   * @param {unknown} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[] }} authContext
   * @returns {Promise<Record<string, unknown> | undefined>}
   */
  async _handleExtendedRpc(id, method, params, authContext) {
    if (method === 'resources/templates/list') {
      if (!authContext.scopes.includes('terminal:read')) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Insufficient scope: resources require "terminal:read".' },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resourceTemplates: [
            {
              uriTemplate: 'lmcp-terminal:///sessions/{sessionId}',
              name: 'Terminal session buffer',
              description: 'Buffered output from an active Local Terminal session.',
            },
          ],
        },
      };
    }

    if (method === 'resources/list') {
      if (!authContext.scopes.includes('terminal:read')) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Insufficient scope: resources require "terminal:read".' },
        };
      }
      const sessionResources = this.pty.listSessions().map((s) => ({
        uri: `lmcp-terminal:///sessions/${encodeURIComponent(s.id)}`,
        name: `${s.shell} (${s.id})`,
        description: `cwd=${s.cwd}, alive=${s.alive}`,
        mimeType: 'text/plain',
      }));
      return { jsonrpc: '2.0', id, result: { resources: [...this._listUiResources(), ...sessionResources] } };
    }

    if (method === 'resources/read') {
      if (!authContext.scopes.includes('terminal:read')) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Insufficient scope: resources require "terminal:read".' },
        };
      }
      const uri = String(params.uri ?? '');
      const uiRes = this._readUiResource(uri);
      if (uiRes) {
        if (!uiRes.ok) {
          return { jsonrpc: '2.0', id, error: { code: uiRes.code, message: uiRes.message } };
        }
        return { jsonrpc: '2.0', id, result: { contents: uiRes.contents } };
      }
      const m = /^lmcp-terminal:\/\/\/sessions\/([^/?#]+)$/.exec(uri);
      if (!m) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid terminal resource URI.' } };
      try {
        const read = this.pty.readSession(decodeURIComponent(m[1]), { strip: true });
        return {
          jsonrpc: '2.0',
          id,
          result: { contents: [{ uri, mimeType: 'text/plain', text: redactInlineCredentials(read.output) }] },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    return undefined;
  }
}
