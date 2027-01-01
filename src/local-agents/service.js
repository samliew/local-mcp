// @ts-check
import { McpServiceBase } from '../shared/mcp-service-base.js';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { claudeCodeAdapter } from './adapters/claude-code.js';
import { codexAdapter } from './adapters/codex.js';
import { AgentDaemon } from './daemon.js';
import { loadAgentProfiles } from './profiles.js';
import { createAgentsTools } from './tools.js';

/**
 * `Local Agents` in-process MCP service (`id: 'agents'`, `routePrefix: '/agents'`).
 * Disabled by default; delegates bounded coding tasks to local CLI subagents
 * (`claude-code`, `codex`) behind Read-Only Mode, `ApprovalQueue`, and explicit
 * blocking of unattended (`cron`/`webhook`/`event`) triggers.
 */
export class LocalAgentsService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   disabledTools?: string[],
   *   toolsetProfile?: 'full' | 'compact',
   *   allowMountProfiles?: boolean,
   *   allowRepoProfiles?: boolean,
   *   maxConcurrent?: number,
   *   maxConcurrentRuns?: number,
   *   dataDir?: string,
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   auditStore?: {
   *     saveAgentRun?: (record: import('./daemon.js').AgentRunRecord) => void,
   *     getAgentRun?: (runId: string) => import('./daemon.js').AgentRunRecord | null,
   *     listAgentRuns?: (opts?: { limit?: number, status?: string }) => import('./daemon.js').AgentRunRecord[],
   *   } | null,
   *   keyringStore?: import('../shared/keyring-store.js').KeyringStore | null,
   *   mountManager?: import('../local-folder/mount-manager.js').MountManager | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   isGlobalReadOnly?: () => boolean,
   *   adapters?: import('./daemon.js').AgentAdapter[],
   *   onStatusChanged?: () => void,
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'agents',
      name: 'Local Agents',
      description: 'Opt-in bounded local CLI subagent delegation (Claude Code, Codex) with Read-Only & approval gates.',
      routePrefix: '/agents',
      dashboardPath: '/agents',
      scopes: ['agents:read', 'agents:write'],
      enabled: options.enabled ?? false,
      readOnly: options.readOnly ?? false,
      toolsetProfile: options.toolsetProfile,
      isGlobalReadOnly: options.isGlobalReadOnly,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
    });

    this._dataDir = options.dataDir ?? null;
    this._allowMountProfiles = Boolean(options.allowMountProfiles ?? options.allowRepoProfiles);
    this._keyringStore = options.keyringStore ?? null;
    this._mountManager = options.mountManager ?? null;
    this._approvalQueue = options.approvalQueue ?? null;
    this._approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this._onStatusChanged = options.onStatusChanged ?? (() => {});
    if (Array.isArray(options.disabledTools)) {
      this.disabledTools = new Set(options.disabledTools);
    }

    this.daemon = new AgentDaemon({
      adapters: options.adapters ?? [claudeCodeAdapter, codexAdapter],
      auditStore: options.auditStore ?? null,
      getActiveTokens: () => /** @type {any} */ (this._keyringStore)?.getAllSecrets?.() ?? [],
      maxConcurrent: options.maxConcurrent ?? options.maxConcurrentRuns,
    });

    const tools = createAgentsTools({
      daemon: this.daemon,
      getDataDir: () => this._dataDir ?? getDefaultDataDir(),
      getAllowMountProfiles: () => this._allowMountProfiles,
      getMountManager: () => this._mountManager,
      getActiveTokens: () => /** @type {any} */ (this._keyringStore)?.getAllSecrets?.() ?? [],
      isReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
      getApprovalQueue: () => this._approvalQueue,
      getApprovalTimeoutMs: () => this._approvalTimeoutMs,
    });
    for (const tool of tools) {
      this.registerTool(/** @type {any} */ (tool));
    }
  }

  /**
   * Terminates all active subagent runs immediately (called by Kill Switch `503` and `stop()`).
   *
   * @returns {Promise<{ cancelled: number }>}
   */
  async cancelAllRuns() {
    const res = await this.daemon.cancelAll();
    this._onStatusChanged();
    return res;
  }

  /**
   * Updates mutable service settings (`allowMountProfiles` / `allowRepoProfiles`, `readOnly`, `disabledTools`, `toolsetProfile`).
   *
   * @param {{ allowMountProfiles?: boolean, allowRepoProfiles?: boolean, readOnly?: boolean, disabledTools?: string[], toolsetProfile?: 'full' | 'compact' }} patch
   */
  updateSettings(patch) {
    const allowProfiles =
      typeof patch.allowMountProfiles === 'boolean'
        ? patch.allowMountProfiles
        : typeof patch.allowRepoProfiles === 'boolean'
          ? patch.allowRepoProfiles
          : undefined;
    if (typeof allowProfiles === 'boolean') {
      this._allowMountProfiles = allowProfiles;
    }
    if (typeof patch.readOnly === 'boolean') {
      this.readOnly = patch.readOnly;
    }
    if (Array.isArray(patch.disabledTools)) {
      this.disabledTools = new Set(patch.disabledTools);
    }
    if (patch.toolsetProfile === 'full' || patch.toolsetProfile === 'compact') {
      this.setToolsetProfile(patch.toolsetProfile);
    }
    this._onStatusChanged();
  }

  /**
   * Returns a compact SSR snapshot for `/agents`.
   */
  async getDashboardState() {
    const dataDir = this._dataDir ?? getDefaultDataDir();
    const profiles = loadAgentProfiles({ dataDir, allowMountProfiles: false });
    const adapters = await this.daemon.listAdapters();
    return {
      id: this.id,
      enabled: this.enabled,
      running: this.state === 'running',
      state: this.state,
      readOnly: this.readOnly,
      allowMountProfiles: this._allowMountProfiles,
      toolsetProfile: this.toolsetProfile,
      profiles,
      adapters,
      runs: this.daemon.listRuns({ limit: 50 }),
      tools: Array.from(this._tools.values()).map((t) => ({
        name: t.name,
        description: t.description,
        category: t.category,
        readOnlyAllowed: Boolean(t.readOnlyAllowed),
      })),
      disabledTools: Array.from(this.disabledTools),
    };
  }

  /**
   * Enforces the non-interactive trigger block (`cron`/`webhook`/`event`) at the service
   * boundary before `McpServiceBase.callTool()` strips custom fields from `authContext`.
   *
   * @param {string} name
   * @param {unknown} args
   * @param {Record<string, unknown>} [authContext]
   * @param {Record<string, unknown>} [runtime]
   */
  async callTool(name, args, authContext, runtime = {}) {
    if (name === 'agent_run') {
      const trigger = String(authContext?.trigger ?? runtime?.trigger ?? '')
        .trim()
        .toLowerCase();
      if (trigger === 'cron' || trigger === 'webhook' || trigger === 'event') {
        throw new Error(
          `agent_run is strictly blocked on non-interactive trigger "${trigger}" (even when allowUnattendedWrite is enabled).`
        );
      }
    }
    return super.callTool(
      name,
      /** @type {Record<string, unknown>} */ (args),
      /** @type {any} */ (authContext),
      runtime
    );
  }

  /** @returns {Promise<void>} */
  async stop() {
    await this.daemon.cancelAll().catch(() => {});
    await super.stop();
  }
}
