// @ts-check
import { McpServiceBase } from '../shared/mcp-service-base.js';
import { PtyManager, defaultShell } from './pty-manager.js';
import { createTerminalTaskAgentTools } from './task-agent.js';
import { createTerminalTools } from './tools.js';
import { DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';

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
   *   approvalRequired?: boolean,
   *   approvalTimeoutMs?: number,
   *   maxSessions?: number,
   *   idleTimeoutMs?: number,
   *   allowedShells?: string[],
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
      isGlobalReadOnly: options.isGlobalReadOnly,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
      llmRouter: options.llmRouter ?? null,
    });
    this._getTaskAgentSettings = options.getTaskAgentSettings ?? (() => DEFAULT_TASK_AGENT_SETTINGS);

    this.approvalRequired = options.approvalRequired ?? true;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.allowedShells = options.allowedShells ? [...options.allowedShells] : [];
    this.disabledTools = new Set(options.disabledTools ?? []);
    this.state = /** @type {'stopped'} */ ('stopped');

    this.pty = new PtyManager({
      maxSessions: options.maxSessions,
      idleTimeoutMs: options.idleTimeoutMs,
      getAllowedShells: () => this.allowedShells,
      onChange: () => this.notifyResourcesListChanged(),
    });

    this._telemetry = {
      totalRequests: 0,
      sessionsCreated: 0,
      commandsExecuted: 0,
    };

    for (const t of [
      ...createTerminalTools(),
      ...createTerminalTaskAgentTools({
        getLlmRouter: () => this._llmRouter,
        getTaskAgentSettings: () => this._getTaskAgentSettings(),
        getDisabledTools: () => this.disabledTools,
        getToolsMap: () => this._tools,
        buildContext: (signal) => this._buildToolContext({ signal }),
      }),
    ]) {
      this.registerTool(t);
    }
  }

  /** @returns {Promise<void>} */
  async stop() {
    await this.pty.stopAll();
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
        maxSessions: this.pty.maxSessions,
        activeSessions: sessions.filter((s) => s.alive).length,
      },
    };
  }

  /** @returns {{ totalRequests: number, sessionsCreated: number, commandsExecuted: number, sampleCount: number, p50Ms: number, p95Ms: number, topTools: Array<{ tool: string, count: number }> }} */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...this._telemetry,
      sampleCount: snap.sampleCount,
      p50Ms: snap.p50Ms,
      p95Ms: snap.p95Ms,
      topTools: snap.topTools,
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
        if (!this.approvalRequired || !this._approvalQueue) return;
        const decision = await this._approvalQueue.requestApproval({
          toolName,
          argsSummary: JSON.stringify(args).slice(0, 200),
          clientIp: 'mcp',
          timeoutMs: this.approvalTimeoutMs,
          signal: runtime.signal,
        });
        if (!decision.approved) {
          throw new Error(`Approval denied for "${toolName}": ${decision.reason}`);
        }
      },
    };
  }

  /**
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   */
  _onToolExecuted(tool) {
    this._telemetry.totalRequests += 1;
    if (tool.name === 'terminal_create') this._telemetry.sessionsCreated += 1;
    if (tool.name === 'terminal_write' || tool.name === 'terminal_exec') this._telemetry.commandsExecuted += 1;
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
      const resources = this.pty.listSessions().map((s) => ({
        uri: `lmcp-terminal:///sessions/${encodeURIComponent(s.id)}`,
        name: `${s.shell} (${s.id})`,
        description: `cwd=${s.cwd}, alive=${s.alive}`,
        mimeType: 'text/plain',
      }));
      return { jsonrpc: '2.0', id, result: { resources } };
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
      const m = /^lmcp-terminal:\/\/\/sessions\/([^/?#]+)$/.exec(uri);
      if (!m) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid terminal resource URI: ${uri}` } };
      try {
        const read = this.pty.readSession(decodeURIComponent(m[1]), { strip: true });
        return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'text/plain', text: read.output }] } };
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
