// @ts-check
import { z } from 'zod';
import { createPanelHtmlLoader, McpServiceBase } from '../shared/mcp-service-base.js';
import { formatApprovalArgsSummary } from '../shared/audit-log.js';
import { DEFAULT_SSH_SETTINGS, SshHostStore } from './host-store.js';
import { ManagedSshClient } from './ssh-client.js';
import { createSshTools } from './tools.js';
import { SshTunnelManager } from './tunnel-manager.js';

export const MCP_APP_SSH_PANEL_URI = 'ui://local-ssh/panel.html';

const loadSshPanelHtml = createPanelHtmlLoader(import.meta.url, './mcp-app/panel.html');

/**
 * `Local SSH` MCP service (`id: 'ssh'`, `routePrefix: '/ssh'`).
 */
export class LocalSshService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   disabledTools?: string[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   settingsStore?: import('../shared/settings-store.js').SettingsStore | null,
   *   hostStore?: SshHostStore | null,
   *   sshClient?: ManagedSshClient | null,
   *   tunnelManager?: SshTunnelManager | null,
   *   getSshSettings?: () => import('./host-store.js').SshServiceSettings,
   *   getFolderMounts?: () => import('../local-folder/mount-manager.js').MountManager | null,
   *   getFolderReadOnly?: () => boolean,
   *   getDashboardUrl?: () => string,
   *   isGlobalReadOnly?: () => boolean,
   *   isEnforceRemoteTargetOptIn?: () => boolean,
   *   authCooldown?: import('../shared/auth-cooldown.js').AuthCooldownTracker | null,
   *   onStatusChanged?: () => void,
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'ssh',
      name: 'Local SSH',
      description:
        'Managed SSH and SFTP execution with TOFU host-key pinning, ProxyJump chaining, ~/.ssh/config import, and multi-host fan-out.',
      routePrefix: '/ssh',
      dashboardPath: '/ssh',
      scopes: ['ssh:read', 'ssh:exec', 'ssh:write'],
      enabled: options.enabled ?? false,
      trayEnabled: options.trayEnabled ?? false,
      readOnly: options.readOnly ?? false,
      isGlobalReadOnly: options.isGlobalReadOnly,
      isEnforceRemoteTargetOptIn: options.isEnforceRemoteTargetOptIn,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
    });

    this._settingsStore = options.settingsStore ?? null;
    this._authCooldown = options.authCooldown ?? null;
    this._getSshSettings =
      options.getSshSettings ??
      (() => {
        const raw = /** @type {Record<string, unknown>} */ (this._settingsStore?.get().services || {}).ssh;
        return { ...DEFAULT_SSH_SETTINGS, .../** @type {any} */ (raw || {}) };
      });
    this._getFolderMounts = options.getFolderMounts;
    this._getFolderReadOnly = options.getFolderReadOnly;
    this._getDashboardUrl = options.getDashboardUrl ?? (() => 'http://127.0.0.1:8933');
    this._onStatusChanged = options.onStatusChanged ?? (() => {});

    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.disabledTools = new Set(options.disabledTools ?? []);
    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = this.enabled ? 'running' : 'stopped';

    this._telemetry = {
      totalRequests: 0,
      commandsExecuted: 0,
      sftpReads: 0,
      sftpWrites: 0,
      blockedRequests: 0,
    };

    const notifyChange = () => {
      this.notifyToolsListChanged();
      this._onStatusChanged();
    };

    this._hostStore =
      options.hostStore ??
      (this._settingsStore
        ? new SshHostStore({ settingsStore: this._settingsStore, onChanged: notifyChange })
        : new SshHostStore({
            settingsStore: /** @type {any} */ ({
              get: () => ({ services: { ssh: this._getSshSettings() }, sshSecrets: {} }),
              update: async () => {},
            }),
            onChanged: notifyChange,
          }));

    this._sshClient =
      options.sshClient ??
      new ManagedSshClient({
        hostStore: this._hostStore,
        authCooldown: this._authCooldown,
      });

    this._tunnelManager =
      options.tunnelManager ??
      new SshTunnelManager({
        forwardFactory: async ({ hostId, remoteHost, remotePort, clientSocket }) => {
          const host = this._hostStore.resolveHost(hostId);
          if (!host) throw new Error(`SSH host "${hostId}" not found.`);
          const forwardTimeoutMs = 15_000;
          return this._sshClient.withConnection(
            host,
            (conn) =>
              new Promise((resolve, reject) => {
                let settled = false;
                /** @param {Error | null} err @param {any} [stream] */
                const finish = (err, stream) => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  if (err) reject(err);
                  else resolve(stream);
                };
                const timer = setTimeout(() => {
                  finish(
                    new Error(`SSH forwardOut to ${remoteHost}:${remotePort} timed out after ${forwardTimeoutMs}ms`)
                  );
                }, forwardTimeoutMs);
                try {
                  conn.forwardOut(
                    '127.0.0.1',
                    0,
                    remoteHost,
                    remotePort,
                    (/** @type {Error | null | undefined} */ err, /** @type {any} */ stream) => {
                      if (settled) {
                        try {
                          stream?.destroy?.();
                        } catch {
                          // Ignore late forwarded stream destroy errors.
                        }
                        return;
                      }
                      if (err) {
                        finish(err);
                        return;
                      }
                      if (clientSocket?.destroyed) {
                        try {
                          stream?.destroy?.();
                        } catch {
                          // Ignore destroy errors.
                        }
                        finish(new Error('SSH tunnel client socket closed before forwardOut completed.'));
                        return;
                      }
                      this._sshClient.trackTunnelStream?.(host.id, conn, stream);
                      finish(null, stream);
                    }
                  );
                } catch (fwdErr) {
                  finish(fwdErr instanceof Error ? fwdErr : new Error(String(fwdErr)));
                }
              })
          );
        },
      });

    for (const t of createSshTools({
      getHostStore: () => this._hostStore,
      getClient: () => this._sshClient,
      getTunnelManager: () => this._tunnelManager,
      getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
      isEnforceRemoteTargetOptIn: () => this._isEnforceRemoteTargetOptIn(),
      getFolderMounts: this._getFolderMounts,
      getFolderReadOnly: this._getFolderReadOnly,
      onMetric: (kind) => {
        this._telemetry.totalRequests += 1;
        if (kind === 'exec') this._telemetry.commandsExecuted += 1;
        else if (kind === 'sftpRead') this._telemetry.sftpReads += 1;
        else if (kind === 'sftpWrite') this._telemetry.sftpWrites += 1;
        else if (kind === 'blocked') this._telemetry.blockedRequests += 1;
      },
    })) {
      this.registerTool(t);
    }

    this.registerUiResource({
      uri: MCP_APP_SSH_PANEL_URI,
      name: 'Local SSH',
      title: 'Local SSH',
      description: 'Interactive Local SSH panel for inspecting managed hosts, host-key pins, and AI permissions.',
      loadHtml: loadSshPanelHtml,
    });

    const buildPanelState = (/** @type {Record<string, unknown>} */ ctx) => {
      const cfg = this._getSshSettings();
      const dashBase =
        typeof ctx.dashboardUrl === 'string' && ctx.dashboardUrl ? ctx.dashboardUrl : this._getDashboardUrl();
      const activeTunnels = this._tunnelManager.listTunnels();
      const pooledConnectionCount = this._sshClient.getPooledConnectionCount?.() ?? 0;
      return {
        isLocalhost: Boolean(ctx.isLocalhost),
        ...(typeof ctx.toolProfile === 'string' ? { toolProfile: ctx.toolProfile } : {}),
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        state: this.state,
        dashboardUrl: `${dashBase.replace(/\/+$/, '')}/ssh`,
        activeTunnelCount: activeTunnels.length,
        activeTunnels,
        pooledConnectionCount,
        settings: {
          allowAiCommands: Boolean(cfg.allowAiCommands),
          allowAiFiles: Boolean(cfg.allowAiFiles),
          defaultTimeoutMs: cfg.defaultTimeoutMs,
        },
        hosts: this._hostStore.listHosts({
          forAi: true,
          isRemoteClient: Boolean(ctx.isRemoteClient),
          enforceRemoteTargetOptIn: this._isEnforceRemoteTargetOptIn(),
        }),
      };
    };

    const panelArgsSchema = z.object({});
    this.registerTool({
      name: 'open_ssh_panel',
      category: 'ui',
      readOnlyAllowed: true,
      requiredScope: 'ssh:read',
      description: 'Open the interactive Local SSH MCP App panel.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: panelArgsSchema,
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { resourceUri: MCP_APP_SSH_PANEL_URI } },
      handler: async (_args, ctx) => buildPanelState(ctx),
    });

    this.registerTool({
      name: 'ssh_panel_state',
      category: 'ui',
      readOnlyAllowed: true,
      requiredScope: 'ssh:read',
      description: 'Internal refresh tool for the Local SSH MCP App panel.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: panelArgsSchema,
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
      handler: async (_args, ctx) => buildPanelState(ctx),
    });
  }

  /**
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    return {
      ...super._buildToolContext(runtime),
      requireApproval: async (/** @type {string} */ toolName, /** @type {Record<string, unknown>} */ args) => {
        if (!this._approvalQueue) {
          throw new Error(`Tool "${toolName}" requires operator approval, but approval queue is unavailable.`);
        }
        const hostLabel =
          typeof args.host === 'string' && args.host.trim()
            ? args.host.trim()
            : Array.isArray(args.hosts)
              ? args.hosts.join(',')
              : 'ssh';
        const decision = await this._approvalQueue.requestApproval({
          toolName,
          argsSummary: formatApprovalArgsSummary(args, {
            priorityKeys: ['host', 'hosts', 'mount', 'localPath', 'remotePath', 'command'],
            maxLen: 200,
          }),
          clientIp: 'mcp',
          timeoutMs: this.approvalTimeoutMs,
          signal: runtime.signal,
          scopeKey: `ssh:${toolName}:${hostLabel}`,
          grantable: false,
        });
        if (!decision.approved) {
          throw new Error(`Approval denied for "${toolName}": ${decision.reason}`);
        }
        if (this.readOnly || this._isGlobalReadOnly()) {
          throw new Error(`Tool "${toolName}" is blocked: Local SSH is now in Read-Only mode.`);
        }
      },
    };
  }

  /** @returns {SshHostStore} */
  get hostStore() {
    return this._hostStore;
  }

  /** @returns {ManagedSshClient} */
  get sshClient() {
    return this._sshClient;
  }

  async start() {
    this.state = this.enabled ? 'running' : 'stopped';
  }

  async stop() {
    this._sshClient.closeAll?.();
    await this._tunnelManager.closeAll();
    this.state = 'stopped';
  }

  /**
   * Combines `TelemetryTracker` latency/outcome metrics with SSH operation counters so
   * `totalRequests` stays accurate whether invoked via MCP RPC, direct tool call, or batch API.
   */
  _getTelemetrySnapshot() {
    const trackerSnap = this._telemetryTracker.getSnapshot();
    const opTotal =
      this._telemetry.commandsExecuted +
      this._telemetry.sftpReads +
      this._telemetry.sftpWrites +
      this._telemetry.blockedRequests;
    const totalRequests = Math.max(
      this._totalRequests,
      trackerSnap.totalRequests,
      this._telemetry.totalRequests,
      opTotal
    );
    return {
      ...trackerSnap,
      ...this._telemetry,
      totalRequests,
    };
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getHealth() {
    const cfg = this._getSshSettings();
    const telemetry = this._getTelemetrySnapshot();
    const activeTunnels = this._tunnelManager.listTunnels();
    const pooledConnectionCount = this._sshClient.getPooledConnectionCount?.() ?? 0;
    return {
      id: this.id,
      name: this.name,
      routePrefix: this.routePrefix,
      port: null,
      dashboardPath: this.dashboardPath,
      enabled: this.enabled,
      trayEnabled: this.trayEnabled,
      state: this.state,
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        hostCount: cfg.hosts.length,
        pinnedHostCount: Object.keys(cfg.knownHostKeys || {}).length,
        allowAiCommands: Boolean(cfg.allowAiCommands),
        allowAiFiles: Boolean(cfg.allowAiFiles),
        activeTunnelCount: activeTunnels.length,
        activeTunnels,
        pooledConnectionCount,
        telemetry,
      },
    };
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    const cfg = this._getSshSettings();
    const telemetry = this._getTelemetrySnapshot();
    const activeTunnels = this._tunnelManager.listTunnels();
    const pooledConnectionCount = this._sshClient.getPooledConnectionCount?.() ?? 0;
    return {
      ...super.getStatus(),
      totalRequests: telemetry.totalRequests,
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        toolsetProfile: this.toolsetProfile,
        hostCount: cfg.hosts.length,
        pinnedHostCount: Object.keys(cfg.knownHostKeys || {}).length,
        allowAiCommands: Boolean(cfg.allowAiCommands),
        allowAiFiles: Boolean(cfg.allowAiFiles),
        activeTunnelCount: activeTunnels.length,
        activeTunnels,
        pooledConnectionCount,
        telemetry,
      },
    };
  }
}
