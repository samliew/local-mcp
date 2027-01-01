// @ts-check
import crypto from 'node:crypto';
import { AssistantHistoryStore } from './assistant-history-store.js';
import {
  buildAssistantToolSpecs,
  executeGetConnectionGuide,
  executeGetStatus,
  executeGetVersionAndUpdates,
  executeInspectService,
  executeInvokeReadOnlyMcpTool,
  executeListMcpTools,
  executeRunDiagnostics,
  getToolProgressLabel,
  MUTATING_TOOLS,
  redactAssistantText,
} from './operator-assistant-tools.js';
import { runLlmToolLoop } from './task-agent-runner.js';

/**
 * @typedef {import('./assistant-history-store.js').AssistantHistoryEntry} AssistantHistoryEntry
 * @typedef {import('./assistant-history-store.js').AssistantProposalRecord} AssistantProposalRecord
 * @typedef {import('./assistant-history-store.js').AssistantToolStep} AssistantToolStep
 * @typedef {import('./operator-assistant-tools.js').AssistantToolContext} AssistantToolContext
 */

/**
 * @typedef {object} PendingProposal
 * @property {string} actionId
 * @property {string} tool
 * @property {Record<string, unknown>} args
 * @property {string} summary
 * @property {'normal' | 'high'} risk
 * @property {boolean} requiresMaintenance
 * @property {number} expiresAt
 */

/**
 * @typedef {object} AssistantChatProgressEvent
 * @property {'progress' | 'proposal'} type
 * @property {string} [tool]
 * @property {string} [label]
 * @property {'start' | 'end'} [phase]
 * @property {boolean} [ok]
 * @property {AssistantProposalRecord} [proposal]
 */

const PROPOSAL_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_PROPOSALS = 20;
const ASSISTANT_MAX_STEPS = 6;
const ASSISTANT_TIMEOUT_MS = 45_000;

export const SLASH_COMMANDS = [
  { command: '/status', description: 'Show services, gateway, tunnel, and approval status' },
  { command: '/doctor', description: 'Run health diagnostics and inspect recent daemon logs' },
  { command: '/version', description: 'Show version and check for available updates' },
  {
    command: '/setup [client]',
    description: 'Show MCP client connection instructions (cursor, claude-desktop, vscode, antigravity, windsurf)',
  },
  { command: '/repair [core|service]', description: 'Propose a confirmation-gated self-repair run' },
  { command: '/clear', description: 'Clear persisted assistant conversation history' },
  { command: '/help', description: 'List slash commands and example questions' },
];

/**
 * Operator AI Assistant engine shared by the Dashboard, CLI, and TUI.
 */
export class OperatorAssistant {
  /**
   * @param {{
   *   dataDir: string,
   *   mode?: 'daemon' | 'offline',
   *   controller?: Record<string, any> | null,
   *   registry?: import('./service-plugin.js').ServiceRegistry | null,
   *   llmRouter?: import('./llm-providers.js').LlmProviderRouter | null,
   *   settingsStore?: import('./settings-store.js').SettingsStore | null,
   *   historyStore?: AssistantHistoryStore | null,
   *   collectPlaygroundTools?: (() => Promise<Array<Record<string, any>>>) | null,
   *   startDaemonFn?: (() => Promise<{ ok: boolean, summary: string }>) | null,
   * }} opts
   */
  constructor(opts) {
    this._dataDir = opts.dataDir;
    this._mode = opts.mode ?? 'daemon';
    this._controller = opts.controller ?? null;
    this._registry = opts.registry ?? null;
    this._llmRouter = opts.llmRouter ?? null;
    this._settingsStore = opts.settingsStore ?? null;
    this._historyStore = opts.historyStore ?? new AssistantHistoryStore(opts.dataDir);
    this._collectPlaygroundTools = opts.collectPlaygroundTools ?? null;
    this._startDaemonFn = opts.startDaemonFn ?? null;
    /** @type {Map<string, PendingProposal>} */
    this._pendingProposals = new Map();
  }

  /** @returns {AssistantToolContext} */
  _getToolContext() {
    return {
      mode: this._mode,
      dataDir: this._dataDir,
      controller: this._controller,
      registry: this._registry,
      llmRouter: this._llmRouter,
      settingsStore: this._settingsStore,
      collectPlaygroundTools: this._collectPlaygroundTools,
      startDaemonFn: this._startDaemonFn,
    };
  }

  /**
   * Returns current assistant availability, active LLM provider/model, and slash commands.
   *
   * @param {{ canRunMaintenance?: boolean }} [authContext]
   * @returns {Promise<Record<string, unknown>>}
   */
  async getInfo(authContext = {}) {
    const settings = this._settingsStore?.get?.() ?? null;
    let available = false;
    /** @type {string | null} */
    let providerId = null;
    /** @type {string | null} */
    let providerName = null;
    /** @type {string | null} */
    let model = null;
    /** @type {'local' | 'cloud' | null} */
    let kind = null;

    if (this._llmRouter) {
      const candidates = await this._llmRouter.resolveCandidates({ serviceId: 'assistant' }).catch(() => []);
      if (candidates.length > 0) {
        available = true;
        providerId = candidates[0].id;
        providerName = candidates[0].name;
        model = candidates[0].model;
        kind = candidates[0].kind;
      }
    }

    return {
      available,
      mode: this._mode,
      providerId,
      providerName,
      model,
      kind,
      assistantProvider: settings?.assistantProvider || 'auto',
      assistantModel: settings?.assistantModel || '',
      canRunMaintenance: authContext.canRunMaintenance !== false,
      slashCommands: SLASH_COMMANDS,
    };
  }

  /**
   * Returns persisted history entries along with still-active pending proposals.
   *
   * @returns {Promise<{ entries: AssistantHistoryEntry[], pendingProposals: AssistantProposalRecord[] }>}
   */
  async getHistory() {
    this._pruneExpiredProposals();
    const entries = await this._historyStore.load();
    /** @type {AssistantProposalRecord[]} */
    const pendingProposals = [];
    for (const p of this._pendingProposals.values()) {
      pendingProposals.push({
        actionId: p.actionId,
        tool: p.tool,
        summary: p.summary,
        risk: p.risk,
        requiresMaintenance: p.requiresMaintenance,
        status: 'pending',
      });
    }
    return { entries, pendingProposals };
  }

  /**
   * Clears persisted history and pending proposals.
   *
   * @returns {Promise<{ ok: boolean }>}
   */
  async reset() {
    this._pendingProposals.clear();
    await this._historyStore.clear();
    return { ok: true };
  }

  /**
   * Runs one operator chat turn (slash command or LLM tool loop).
   *
   * @param {string} rawMessage
   * @param {{
   *   signal?: AbortSignal,
   *   onProgress?: (ev: AssistantChatProgressEvent) => void,
   * }} [opts]
   * @returns {Promise<{
   *   ok: boolean,
   *   userEntry: AssistantHistoryEntry,
   *   assistantEntry: AssistantHistoryEntry,
   *   proposals: AssistantProposalRecord[],
   * }>}
   */
  async chat(rawMessage, opts = {}) {
    const message = String(rawMessage ?? '').trim();
    if (!message) {
      throw new Error('Message cannot be empty.');
    }
    this._pruneExpiredProposals();
    await this._historyStore.load();

    // Handle /clear directly without storing a stale user turn.
    if (/^\/clear(?:\s|$)/i.test(message)) {
      await this.reset();
      const userEntry = {
        id: crypto.randomBytes(8).toString('hex'),
        role: /** @type {const} */ ('user'),
        content: message,
        createdAt: new Date().toISOString(),
      };
      const assistantEntry = {
        id: crypto.randomBytes(8).toString('hex'),
        role: /** @type {const} */ ('assistant'),
        content: 'Conversation history cleared.',
        createdAt: new Date().toISOString(),
        kind: /** @type {const} */ ('offline'),
      };
      return { ok: true, userEntry, assistantEntry, proposals: [] };
    }

    const priorHistory = this._historyStore.getRecentForLlm(10);
    const userEntry = await this._historyStore.append({ role: 'user', content: message });

    // 1. Deterministic slash commands work with or without an LLM provider.
    if (message.startsWith('/')) {
      const slashRes = await this._handleSlashCommand(message, opts.onProgress);
      const assistantEntry = await this._historyStore.append({
        role: 'assistant',
        content: slashRes.content,
        provider: 'Built-in',
        model: null,
        kind: 'offline',
        toolSteps: slashRes.toolSteps,
        proposals: slashRes.proposals,
      });
      return { ok: true, userEntry, assistantEntry, proposals: slashRes.proposals };
    }

    // 2. Check LLM availability.
    const candidates = this._llmRouter
      ? await this._llmRouter.resolveCandidates({ serviceId: 'assistant' }).catch(() => [])
      : [];
    if (!this._llmRouter || candidates.length === 0) {
      const fallbackText = this._buildNoLlmGuide();
      const assistantEntry = await this._historyStore.append({
        role: 'assistant',
        content: fallbackText,
        provider: 'Offline Guide',
        model: null,
        kind: 'offline',
      });
      return { ok: true, userEntry, assistantEntry, proposals: [] };
    }

    // 3. Run LLM tool loop.
    /** @type {AssistantProposalRecord[]} */
    const turnProposals = [];
    /** @type {AssistantToolStep[]} */
    const toolSteps = [];
    const ctx = this._getToolContext();
    const tools = buildAssistantToolSpecs(this._mode);

    const systemPrompt = this._buildSystemPrompt();

    const loopResult = await runLlmToolLoop({
      llmRouter: this._llmRouter,
      serviceId: 'assistant',
      systemPrompt,
      userPrompt: message,
      history: priorHistory,
      tools,
      maxSteps: ASSISTANT_MAX_STEPS,
      timeoutMs: ASSISTANT_TIMEOUT_MS,
      signal: opts.signal,
      onProgress: (ev) => {
        const label = getToolProgressLabel(ev.tool);
        opts.onProgress?.({ type: 'progress', tool: ev.tool, label, phase: ev.phase, ok: ev.ok });
        if (ev.phase === 'end') {
          toolSteps.push({ tool: ev.tool, label, ok: ev.ok !== false });
        }
      },
      executeTool: async (toolName, args) => {
        // Mutating tools create a pending confirmation proposal instead of executing immediately.
        const mutating = MUTATING_TOOLS.get(toolName);
        if (mutating) {
          if (this._mode === 'offline' && toolName !== 'start_daemon') {
            throw new Error(`Action "${toolName}" requires the daemon to be running.`);
          }
          const proposal = this._queueProposal(mutating, args);
          turnProposals.push(proposal);
          opts.onProgress?.({ type: 'proposal', proposal });
          return {
            queuedForConfirmation: true,
            actionId: proposal.actionId,
            summary: proposal.summary,
            risk: proposal.risk,
            requiresMaintenance: proposal.requiresMaintenance,
            instruction: 'Tell the operator what this action will do and ask them to confirm or cancel it.',
          };
        }

        // Read-only tools execute immediately.
        if (toolName === 'get_status') return await executeGetStatus(ctx);
        if (toolName === 'get_version_and_updates') return await executeGetVersionAndUpdates(ctx, args);
        if (toolName === 'get_connection_guide') return await executeGetConnectionGuide(ctx, args);
        if (toolName === 'run_diagnostics') return await executeRunDiagnostics(ctx);
        if (toolName === 'inspect_service') return await executeInspectService(ctx, args);
        if (toolName === 'probe_llm_providers') {
          if (!this._llmRouter) throw new Error('LLM router is unavailable.');
          const probe = await this._llmRouter.probeAll({ force: true });
          return JSON.parse(
            redactAssistantText({
              localRunners: (probe.localRunners || []).map((r) => ({
                id: r.id,
                name: r.name,
                online: r.online,
                models: r.models?.slice(0, 6),
              })),
              cloudProviders: (probe.cloudProviders || []).map((c) => ({
                id: c.id,
                name: c.name,
                configured: c.configured,
                selectedModel: c.selectedModel,
              })),
            })
          );
        }
        if (toolName === 'test_llm_provider') {
          if (!this._llmRouter) throw new Error('LLM router is unavailable.');
          const pid =
            typeof args.providerId === 'string' && args.providerId.trim() ? args.providerId.trim() : undefined;
          return await this._llmRouter.testProvider(/** @type {any} */ (pid));
        }
        if (toolName === 'list_mcp_tools') return await executeListMcpTools(ctx, args);
        if (toolName === 'invoke_readonly_mcp_tool') return await executeInvokeReadOnlyMcpTool(ctx, args);

        throw new Error(`Unknown assistant tool: ${toolName}`);
      },
    });

    const assistantEntry = await this._historyStore.append({
      role: 'assistant',
      content: redactAssistantText(loopResult.summary),
      provider: loopResult.providerId,
      model: loopResult.model,
      kind: loopResult.kind,
      toolSteps,
      proposals: turnProposals,
    });

    return { ok: true, userEntry, assistantEntry, proposals: turnProposals };
  }

  /**
   * Executes or cancels a pending confirmation-gated action proposal.
   *
   * @param {string} actionId
   * @param {boolean} approved
   * @param {{ canRunMaintenance?: boolean }} [authContext]
   * @returns {Promise<{ ok: boolean, status: 'executed' | 'cancelled' | 'expired' | 'forbidden', summary: string, details?: unknown }>}
   */
  async confirmAction(actionId, approved, authContext = {}) {
    this._pruneExpiredProposals();
    const id = String(actionId ?? '').trim();
    const pending = this._pendingProposals.get(id);
    if (!pending) {
      await this._historyStore.updateProposalStatus(id, 'expired', 'Action expired or not found.');
      return { ok: false, status: 'expired', summary: 'Action proposal expired or was already handled.' };
    }

    if (!approved) {
      this._pendingProposals.delete(id);
      await this._historyStore.updateProposalStatus(id, 'cancelled', 'Cancelled by operator.');
      return { ok: true, status: 'cancelled', summary: `Cancelled: ${pending.summary}` };
    }

    if (pending.requiresMaintenance && authContext.canRunMaintenance === false) {
      return {
        ok: false,
        status: 'forbidden',
        summary: 'This host-level action requires local maintenance authorization.',
      };
    }

    const meta = MUTATING_TOOLS.get(pending.tool);
    if (!meta) {
      this._pendingProposals.delete(id);
      return { ok: false, status: 'expired', summary: `Unknown action "${pending.tool}".` };
    }

    this._pendingProposals.delete(id);
    const result = await meta.execute(pending.args, this._getToolContext());
    const safeSummary = redactAssistantText(result.summary || `Completed: ${pending.summary}`);
    await this._historyStore.updateProposalStatus(id, 'executed', safeSummary);
    return { ok: true, status: 'executed', summary: safeSummary, details: result.details };
  }

  /**
   * @param {import('./operator-assistant-tools.js').MutatingToolMeta} meta
   * @param {Record<string, unknown>} args
   * @returns {AssistantProposalRecord}
   */
  _queueProposal(meta, args) {
    this._pruneExpiredProposals();
    if (this._pendingProposals.size >= MAX_PENDING_PROPOSALS) {
      const oldestKey = this._pendingProposals.keys().next().value;
      if (oldestKey) this._pendingProposals.delete(oldestKey);
    }
    const actionId = `act_${crypto.randomBytes(6).toString('hex')}`;
    const summary = redactAssistantText(meta.describe(args));
    /** @type {PendingProposal} */
    const pending = {
      actionId,
      tool: meta.name,
      args: { ...args },
      summary,
      risk: meta.risk,
      requiresMaintenance: meta.requiresMaintenance,
      expiresAt: Date.now() + PROPOSAL_TTL_MS,
    };
    this._pendingProposals.set(actionId, pending);
    return {
      actionId,
      tool: meta.name,
      summary,
      risk: meta.risk,
      requiresMaintenance: meta.requiresMaintenance,
      status: 'pending',
    };
  }

  _pruneExpiredProposals() {
    const now = Date.now();
    for (const [id, p] of this._pendingProposals.entries()) {
      if (p.expiresAt <= now) {
        this._pendingProposals.delete(id);
      }
    }
  }

  /**
   * Handles deterministic slash commands without requiring an LLM.
   *
   * @param {string} message
   * @param {((ev: AssistantChatProgressEvent) => void) | undefined} onProgress
   * @returns {Promise<{ content: string, toolSteps: AssistantToolStep[], proposals: AssistantProposalRecord[] }>}
   */
  async _handleSlashCommand(message, onProgress) {
    const parts = message.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg1 = parts[1] || '';
    const ctx = this._getToolContext();
    /** @type {AssistantToolStep[]} */
    const toolSteps = [];
    /** @type {AssistantProposalRecord[]} */
    const proposals = [];

    if (cmd === '/help') {
      const lines = [
        '### Operator Assistant Commands',
        '',
        ...SLASH_COMMANDS.map((c) => `- \`${c.command}\` — ${c.description}`),
        '',
        'You can also ask natural-language questions when a local or cloud LLM provider is configured (e.g., *"Why is Local Browser unhealthy?"*, *"Connect Cursor for me"*, *"Test a read-only folder tool"*).',
      ];
      return { content: lines.join('\n'), toolSteps, proposals };
    }

    if (cmd === '/status') {
      const label = getToolProgressLabel('get_status');
      onProgress?.({ type: 'progress', tool: 'get_status', label, phase: 'start' });
      const data = await executeGetStatus(ctx);
      onProgress?.({ type: 'progress', tool: 'get_status', label, phase: 'end', ok: true });
      toolSteps.push({ tool: 'get_status', label, ok: true });

      if (data.mode === 'offline') {
        const lines = [
          `### Local MCP Status (Offline — v${data.version})`,
          '- **Daemon**: Stopped',
          `- **Configured Services**: ${
            Array.isArray(data.configuredServices)
              ? data.configuredServices
                  .filter((/** @type {any} */ s) => s.enabled)
                  .map((/** @type {any} */ s) => s.id)
                  .join(', ') || 'none'
              : 'unknown'
          }`,
          '',
          'Run `local-mcp start` or ask me to start the daemon.',
        ];
        return { content: lines.join('\n'), toolSteps, proposals };
      }

      const svcList = Array.isArray(data.services) ? data.services : [];
      const lines = [
        `### Local MCP Status (v${data.version})`,
        `- **Gateway**: \`127.0.0.1:${data.gatewayPort}\` (${data.paused ? 'PAUSED' : 'Active'})`,
        `- **Dashboard**: \`127.0.0.1:${data.dashboardPort}\``,
        `- **Global Read-Only**: ${data.globalReadOnly ? 'ON' : 'OFF'}`,
        `- **Tunnel**: ${/** @type {any} */ (data.tunnel)?.enabled ? `${/** @type {any} */ (data.tunnel).provider} (${/** @type {any} */ (data.tunnel).state})` : 'Disabled'}`,
        `- **Pending Approvals**: ${data.pendingApprovals}`,
        '',
        '#### Services',
        ...svcList.map(
          (/** @type {any} */ s) =>
            `- **${s.name || s.id}** (\`${s.id}\`): ${s.enabled ? s.state || 'running' : 'disabled'}${s.readOnly ? ' · Read-Only' : ''}${s.error ? ` — _${s.error}_` : ''}`
        ),
      ];
      return { content: lines.join('\n'), toolSteps, proposals };
    }

    if (cmd === '/doctor') {
      const label = getToolProgressLabel('run_diagnostics');
      onProgress?.({ type: 'progress', tool: 'run_diagnostics', label, phase: 'start' });
      const data = await executeRunDiagnostics(ctx);
      onProgress?.({ type: 'progress', tool: 'run_diagnostics', label, phase: 'end', ok: true });
      toolSteps.push({ tool: 'run_diagnostics', label, ok: true });
      const lines = [
        `### Diagnostics (${data.ok ? 'Healthy' : 'Issues Detected'})`,
        '```text',
        String(data.doctorSummary || 'No output'),
        '```',
      ];
      if (Array.isArray(data.recentDaemonLog) && data.recentDaemonLog.length > 0) {
        lines.push('', '#### Recent Daemon Log', '```text', ...data.recentDaemonLog.slice(-10), '```');
      }
      return { content: lines.join('\n'), toolSteps, proposals };
    }

    if (cmd === '/version') {
      const label = getToolProgressLabel('get_version_and_updates');
      onProgress?.({ type: 'progress', tool: 'get_version_and_updates', label, phase: 'start' });
      const data = await executeGetVersionAndUpdates(ctx, { forceCheck: arg1 === '--check' });
      onProgress?.({ type: 'progress', tool: 'get_version_and_updates', label, phase: 'end', ok: true });
      toolSteps.push({ tool: 'get_version_and_updates', label, ok: true });
      const upd = /** @type {any} */ (data.update);
      const lines = [
        `### Local MCP v${data.version}`,
        `- **Runtime**: Node ${data.nodeVersion} (${data.platform}/${data.arch})`,
        `- **Update Status**: ${upd?.updateAvailable ? `Update available (**v${upd.latestVersion}**)` : 'Up to date'}`,
      ];
      return { content: lines.join('\n'), toolSteps, proposals };
    }

    if (cmd === '/setup') {
      const label = getToolProgressLabel('get_connection_guide');
      onProgress?.({ type: 'progress', tool: 'get_connection_guide', label, phase: 'start' });
      const data = await executeGetConnectionGuide(ctx, { client: arg1 || 'generic' });
      onProgress?.({ type: 'progress', tool: 'get_connection_guide', label, phase: 'end', ok: true });
      toolSteps.push({ tool: 'get_connection_guide', label, ok: true });
      const lines = [
        `### Connection Setup (${data.client})`,
        data.defaultConfigPath ? `- **Config path**: \`${data.defaultConfigPath}\`` : '',
        '```json',
        String(data.configSnippet || '{}'),
        '```',
        String(data.note || ''),
      ].filter(Boolean);
      return { content: lines.join('\n'), toolSteps, proposals };
    }

    if (cmd === '/repair') {
      if (this._mode === 'offline') {
        return {
          content: 'Self-repair requires the daemon to be running. Run `local-mcp doctor` or start the daemon first.',
          toolSteps,
          proposals,
        };
      }
      const scope = arg1 || 'core';
      const meta = MUTATING_TOOLS.get('run_repair');
      if (meta) {
        const proposal = this._queueProposal(meta, { scope });
        proposals.push(proposal);
        onProgress?.({ type: 'proposal', proposal });
        return {
          content: `Queued self-repair for **${scope}**. Confirm the action below to execute it.`,
          toolSteps,
          proposals,
        };
      }
    }

    return {
      content: `Unknown command \`${cmd}\`. Type \`/help\` to see available slash commands.`,
      toolSteps,
      proposals,
    };
  }

  /** @returns {string} */
  _buildNoLlmGuide() {
    return [
      'No local or cloud LLM provider is currently available for natural-language chat.',
      '',
      '**You can still use built-in offline commands right now:**',
      ...SLASH_COMMANDS.map((c) => `- \`${c.command}\` — ${c.description}`),
      '',
      '**To enable AI chat:** Start a local runner (Ollama or LM Studio) or configure an API key under **Dashboard → Settings → Task Agent & LLM Providers**.',
    ].join('\n');
  }

  /** @returns {string} */
  _buildSystemPrompt() {
    return [
      'You are the built-in Operator Assistant for local-mcp (a multi-service local MCP gateway with 9 services: browser, folder, terminal, desktop, download, connector, db, automation, ssh).',
      `Current runtime mode: ${this._mode === 'offline' ? 'OFFLINE (daemon is currently stopped; you can diagnose issues and propose starting the daemon)' : 'DAEMON (connected to live local-mcp instance)'}.`,
      'Guidelines:',
      '- Be concise, practical, and accurate for a human operator.',
      '- Always call read-only tools (get_status, run_diagnostics, get_version_and_updates, get_connection_guide, inspect_service) to verify live facts before guessing.',
      '- Never invent or ask the user to paste API keys, tokens, or secrets into chat.',
      '- For state-changing operations, call the matching mutating tool — it will automatically queue a confirmation card for the operator rather than executing immediately. Clearly explain what the proposed action will do.',
      '- You can test enabled read-only MCP tools using list_mcp_tools followed by invoke_readonly_mcp_tool.',
      '- Format responses in clean Markdown.',
    ].join('\n');
  }
}
