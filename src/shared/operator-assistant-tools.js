// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { redactInlineCredentials } from './audit-log.js';
import {
  buildClientConfigPayload,
  getDefaultClientConfigPath,
  writeClientConfigFile,
} from './client-config-generator.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { SERVICE_IDS } from './service-catalog.js';
import { PACKAGE_VERSION } from './version.js';

/**
 * @typedef {import('./llm-providers.js').LlmToolSpec} LlmToolSpec
 */

/**
 * @typedef {object} AssistantToolContext
 * @property {'daemon' | 'offline'} mode
 * @property {string} dataDir
 * @property {Record<string, any> | null} [controller]
 * @property {import('./service-plugin.js').ServiceRegistry | null} [registry]
 * @property {import('./llm-providers.js').LlmProviderRouter | null} [llmRouter]
 * @property {import('./settings-store.js').SettingsStore | null} [settingsStore]
 * @property {(() => Promise<Array<Record<string, any>>>) | null} [collectPlaygroundTools]
 * @property {(() => Promise<{ ok: boolean, summary: string }>) | null} [startDaemonFn]
 */

/**
 * @typedef {object} MutatingToolMeta
 * @property {string} name
 * @property {string} label
 * @property {'normal' | 'high'} risk
 * @property {boolean} requiresMaintenance
 * @property {(args: Record<string, unknown>) => string} describe
 * @property {(args: Record<string, unknown>, ctx: AssistantToolContext) => Promise<{ summary: string, details?: unknown }>} execute
 */

const KNOWN_CLIENTS = ['claude-desktop', 'cursor', 'antigravity', 'vscode', 'windsurf', 'generic'];
const MAX_PLAYGROUND_OUTPUT_CHARS = 6000;

/**
 * Redacts potential secrets from arbitrary text or JSON values before sending to an LLM.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function redactAssistantText(value) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? '', null, 2);
  let out = redactInlineCredentials(raw);
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, '$1[REDACTED]');
  out = out.replace(
    /(["']?(?:token|secret|apiKey|api_key|password|authorization)["']?\s*[:=]\s*["']?)([^"'\s,}]{8,})/gi,
    '$1[REDACTED]'
  );
  out = out.replace(/(\/(?:mcp|sse|messages)\/)([A-Za-z0-9_-]{16,})/g, '$1[REDACTED_TOKEN]');
  return out;
}

/**
 * Reads the last N lines of daemon.log (redacted).
 *
 * @param {string} dataDir
 * @param {number} [maxLines=30]
 * @returns {Promise<string[]>}
 */
async function readDaemonLogTail(dataDir, maxLines = 30) {
  const logPath = path.join(dataDir, 'logs', 'daemon.log');
  try {
    const raw = await fs.readFile(logPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.slice(-maxLines).map((l) => redactAssistantText(l));
  } catch {
    return [];
  }
}

/**
 * Checks whether a service ID is valid.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function requireServiceId(raw) {
  const id = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!id || !SERVICE_IDS.includes(/** @type {any} */ (id))) {
    throw new Error(`Invalid serviceId "${id}". Valid services: ${SERVICE_IDS.join(', ')}.`);
  }
  return id;
}

/**
 * Human-readable progress label for any assistant tool.
 *
 * @param {string} toolName
 * @returns {string}
 */
export function getToolProgressLabel(toolName) {
  /** @type {Record<string, string>} */
  const labels = {
    get_status: 'Checking service and gateway status…',
    get_version_and_updates: 'Checking version and available updates…',
    get_connection_guide: 'Building client connection guide…',
    run_diagnostics: 'Running diagnostics and checking recent logs…',
    inspect_service: 'Inspecting service configuration and health…',
    probe_llm_providers: 'Scanning local and configured LLM providers…',
    test_llm_provider: 'Testing LLM provider connectivity…',
    list_mcp_tools: 'Listing enabled read-only MCP tools…',
    invoke_readonly_mcp_tool: 'Running read-only MCP tool test…',
    set_service_enabled: 'Preparing service enable/disable proposal…',
    restart_service: 'Preparing service restart proposal…',
    restart_all_services: 'Preparing restart-all proposal…',
    restart_playwright: 'Preparing Playwright restart proposal…',
    restart_daemon: 'Preparing daemon restart proposal…',
    shutdown_daemon: 'Preparing daemon shutdown proposal…',
    run_repair: 'Preparing self-repair proposal…',
    apply_update: 'Preparing update proposal…',
    set_pause_state: 'Preparing gateway pause/resume proposal…',
    set_tunnel_state: 'Preparing tunnel action proposal…',
    switch_tunnel_provider: 'Preparing tunnel provider switch proposal…',
    set_service_read_only: 'Preparing service read-only toggle proposal…',
    set_global_read_only: 'Preparing global read-only toggle proposal…',
    set_toolset_profile: 'Preparing toolset profile proposal…',
    connect_client: 'Preparing client configuration proposal…',
    add_folder_mount: 'Preparing folder mount proposal…',
    remove_folder_mount: 'Preparing folder unmount proposal…',
    rebuild_folder_index: 'Preparing folder index rebuild proposal…',
    clear_auth_cooldown: 'Preparing auth cooldown reset proposal…',
    set_startup_on_boot: 'Preparing run-on-startup proposal…',
    revoke_all_approval_grants: 'Preparing approval grant revocation proposal…',
    revoke_all_desktop_shares: 'Preparing remote desktop share revocation proposal…',
    clear_screenshots: 'Preparing screenshot gallery cleanup proposal…',
    test_webhook: 'Preparing webhook test proposal…',
    start_daemon: 'Preparing daemon start proposal…',
  };
  return labels[toolName] || `Running ${toolName}…`;
}

/**
 * Returns the sanitized status summary (safe for LLM context).
 *
 * @param {AssistantToolContext} ctx
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeGetStatus(ctx) {
  if (ctx.mode === 'offline' || !ctx.controller) {
    const settings = ctx.settingsStore?.get?.() ?? null;
    const probe = ctx.llmRouter ? await ctx.llmRouter.probeAll({ force: false }).catch(() => null) : null;
    let stateFile = null;
    try {
      stateFile = JSON.parse(await fs.readFile(path.join(ctx.dataDir, 'state.json'), 'utf8'));
    } catch {
      // state.json may not exist while daemon is stopped.
    }
    return {
      mode: 'offline',
      daemonRunning: false,
      version: PACKAGE_VERSION,
      stateFile: stateFile
        ? { pid: stateFile.pid, dashboardPort: stateFile.dashboardPort, gatewayPort: stateFile.gatewayPort }
        : null,
      configuredServices: settings?.services
        ? Object.entries(settings.services).map(([id, cfg]) => ({
            id,
            enabled: Boolean(/** @type {any} */ (cfg)?.enabled),
            readOnly: Boolean(/** @type {any} */ (cfg)?.readOnly),
          }))
        : [],
      llmProviders: probe
        ? {
            localOnline: (probe.localRunners || [])
              .filter((r) => r.online)
              .map((r) => ({ id: r.id, name: r.name, models: r.models?.slice(0, 5) })),
            cloudConfigured: (probe.cloudProviders || [])
              .filter((c) => c.configured)
              .map((c) => ({ id: c.id, name: c.name, model: c.selectedModel })),
          }
        : null,
    };
  }

  const snap = await ctx.controller.getStatusSnapshot();
  const services = Array.isArray(snap?.services)
    ? snap.services.map((/** @type {any} */ s) => ({
        id: s.id,
        name: s.name,
        enabled: Boolean(s.enabled),
        state: s.state,
        healthy: s.healthy !== false && s.state !== 'error',
        readOnly: Boolean(s.readOnly),
        toolCount: s.toolCount ?? s.tools?.length ?? undefined,
        error: s.error ? redactAssistantText(s.error) : undefined,
      }))
    : [];

  return {
    mode: 'daemon',
    daemonRunning: true,
    version: snap?.version || PACKAGE_VERSION,
    paused: Boolean(snap?.proxy?.paused),
    globalReadOnly: Boolean(snap?.settings?.readOnlyMode),
    gatewayPort: snap?.proxy?.port ?? snap?.gateway?.port ?? 8932,
    dashboardPort: snap?.dashboard?.port ?? 8933,
    tunnel: snap?.tunnel
      ? {
          enabled: Boolean(snap.tunnel.enabled || snap.tunnel.active),
          provider: snap.tunnel.provider || 'tailscale',
          state: snap.tunnel.state || (snap.tunnel.active ? 'active' : 'stopped'),
          publicBaseUrl: snap.tunnel.publicBaseUrl ? '[CONFIGURED]' : null,
        }
      : { enabled: false },
    pendingApprovals: Array.isArray(snap?.approvals?.pending) ? snap.approvals.pending.length : 0,
    services,
  };
}

/**
 * Executes `get_version_and_updates`.
 *
 * @param {AssistantToolContext} ctx
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeGetVersionAndUpdates(ctx, args = {}) {
  const forceCheck = args.forceCheck === true;
  let updateStatus = null;
  if (ctx.controller) {
    if (forceCheck && typeof ctx.controller.checkForUpdates === 'function') {
      updateStatus = await ctx.controller.checkForUpdates({ force: true }).catch(() => null);
    }
    if (!updateStatus && typeof ctx.controller.getUpdateStatus === 'function') {
      updateStatus = await ctx.controller.getUpdateStatus();
    }
  }
  return {
    version: PACKAGE_VERSION,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    mode: ctx.mode,
    update: updateStatus
      ? {
          currentVersion: updateStatus.currentVersion || PACKAGE_VERSION,
          latestVersion: updateStatus.latestVersion || null,
          updateAvailable: Boolean(updateStatus.updateAvailable),
          channel: updateStatus.channel || 'stable',
          checkedAt: updateStatus.checkedAt || null,
          inProgress: Boolean(updateStatus.inProgress),
        }
      : {
          updateAvailable: false,
          note:
            ctx.mode === 'offline' ? 'Daemon is stopped; start daemon to check updates.' : 'No update metadata cached.',
        },
  };
}

/**
 * Executes `get_connection_guide`.
 *
 * @param {AssistantToolContext} ctx
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeGetConnectionGuide(ctx, args = {}) {
  const rawClient = typeof args.client === 'string' ? args.client.trim().toLowerCase() : 'generic';
  const client = KNOWN_CLIENTS.includes(rawClient) ? rawClient : 'generic';
  const service =
    typeof args.service === 'string' && args.service.trim() ? args.service.trim().toLowerCase() : 'shared';

  let gatewayPort = 8932;
  let publicBaseUrl = null;
  if (ctx.controller) {
    const snap = await ctx.controller.getStatusSnapshot().catch(() => null);
    gatewayPort = snap?.proxy?.port ?? snap?.gateway?.port ?? 8932;
    publicBaseUrl = snap?.tunnel?.publicBaseUrl ?? snap?.tunnel?.publicUrl ?? null;
  }

  const generated = buildClientConfigPayload({
    client,
    service,
    gatewayPort,
    token: undefined,
    reveal: false,
    publicBaseUrl: publicBaseUrl ? 'https://<your-tunnel-host>' : null,
  });
  const configPath = getDefaultClientConfigPath(client, client === 'cursor' ? { global: true } : undefined);

  return {
    client,
    service,
    gatewayPort,
    defaultConfigPath: configPath || null,
    configSnippet: redactAssistantText(generated),
    note: 'Secrets and bearer tokens are masked for safety. Use the Dashboard "Connect Client" button or ask me to run connect_client (with confirmation) to patch your client config automatically with your active token.',
  };
}

/**
 * Executes `run_diagnostics`.
 *
 * @param {AssistantToolContext} ctx
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeRunDiagnostics(ctx) {
  const doctorReport = await runDoctor(/** @type {any} */ ({ dataDir: ctx.dataDir })).catch((err) => ({
    ok: false,
    checks: [],
    error: err instanceof Error ? err.message : String(err),
  }));
  const formatted =
    doctorReport && Array.isArray(/** @type {any} */ (doctorReport).checks)
      ? redactAssistantText(formatDoctorReport(/** @type {any} */ (doctorReport)))
      : redactAssistantText(doctorReport);
  const logTail = await readDaemonLogTail(ctx.dataDir, 25);
  return {
    ok: Boolean(/** @type {any} */ (doctorReport)?.ok),
    doctorSummary: formatted.slice(0, 4000),
    recentDaemonLog: logTail.slice(-15),
  };
}

/**
 * Executes `inspect_service`.
 *
 * @param {AssistantToolContext} ctx
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeInspectService(ctx, args) {
  const serviceId = requireServiceId(args.serviceId);
  if (ctx.mode === 'offline' || !ctx.controller) {
    const settings = ctx.settingsStore?.get?.();
    const servicesMap = /** @type {Record<string, any>} */ (settings?.services ?? {});
    const svcCfg = servicesMap[serviceId];
    return {
      mode: 'offline',
      serviceId,
      enabled: Boolean(svcCfg?.enabled),
      readOnly: Boolean(svcCfg?.readOnly),
      toolsetProfile: svcCfg?.toolsetProfile || 'standard',
    };
  }
  const snap = await ctx.controller.getStatusSnapshot();
  const svc = Array.isArray(snap?.services) ? snap.services.find((/** @type {any} */ s) => s.id === serviceId) : null;
  if (!svc) {
    throw new Error(`Service "${serviceId}" not found in status snapshot.`);
  }
  return JSON.parse(
    redactAssistantText({
      id: svc.id,
      name: svc.name,
      enabled: Boolean(svc.enabled),
      state: svc.state,
      readOnly: Boolean(svc.readOnly),
      toolsetProfile: svc.toolsetProfile || 'standard',
      toolCount: svc.toolCount ?? svc.tools?.length ?? 0,
      error: svc.error || null,
      details: svc.details || null,
    })
  );
}

/**
 * Executes `list_mcp_tools` (Read-Only Playground Bridge step 1).
 *
 * @param {AssistantToolContext} ctx
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeListMcpTools(ctx, args = {}) {
  if (ctx.mode === 'offline' || !ctx.collectPlaygroundTools) {
    return { tools: [], note: 'Read-only MCP tool testing requires the daemon to be running.' };
  }
  const filterService = typeof args.serviceId === 'string' ? args.serviceId.trim().toLowerCase() : '';
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const allTools = await ctx.collectPlaygroundTools();
  const readOnlyTools = allTools
    .filter((t) => {
      const isReadOnly = t?.annotations?.readOnlyHint === true || t?.readOnly === true;
      if (!isReadOnly) return false;
      if (filterService && String(t.service || '').toLowerCase() !== filterService) return false;
      if (query) {
        const hay = `${t.service || ''} ${t.name || ''} ${t.description || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    })
    .slice(0, 40)
    .map((t) => ({
      serviceId: t.service,
      toolName: t.name,
      description: String(t.description || '').slice(0, 180),
      inputSchema: t.inputSchema || { type: 'object', properties: {} },
    }));

  return {
    count: readOnlyTools.length,
    tools: readOnlyTools,
    note: 'Only enabled tools marked readOnlyHint=true are listed and testable via invoke_readonly_mcp_tool.',
  };
}

/**
 * Executes `invoke_readonly_mcp_tool` (Read-Only Playground Bridge step 2).
 *
 * @param {AssistantToolContext} ctx
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeInvokeReadOnlyMcpTool(ctx, args = {}) {
  if (ctx.mode === 'offline' || !ctx.registry || !ctx.collectPlaygroundTools) {
    throw new Error('Read-only MCP tool testing is only available while the daemon is running.');
  }
  const serviceId = requireServiceId(args.serviceId);
  const toolName = typeof args.toolName === 'string' ? args.toolName.trim() : '';
  if (!toolName) throw new Error('toolName is required.');
  const toolArgs =
    args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
      ? /** @type {Record<string, unknown>} */ (args.arguments)
      : {};

  // Verify the tool is explicitly read-only before invoking.
  const allTools = await ctx.collectPlaygroundTools();
  const match = allTools.find((t) => String(t.service || '').toLowerCase() === serviceId && t.name === toolName);
  if (!match) {
    throw new Error(`Tool "${toolName}" was not found or is not enabled on service "${serviceId}".`);
  }
  const isReadOnly = match?.annotations?.readOnlyHint === true || match?.readOnly === true;
  if (!isReadOnly) {
    throw new Error(
      `Tool "${toolName}" on "${serviceId}" is not marked read-only and cannot be invoked by the assistant.`
    );
  }

  const snap = await ctx.controller?.getStatusSnapshot?.();
  if (snap?.proxy?.paused) {
    throw new Error('Gateway is currently paused by the operator.');
  }

  const svc = ctx.registry.get(serviceId);
  if (!svc) throw new Error(`Service "${serviceId}" is not registered.`);
  const svcStatus = svc.getStatus();
  if (!svcStatus.enabled || svcStatus.state === 'stopped' || svcStatus.state === 'paused') {
    throw new Error(`Service "${serviceId}" is currently ${svcStatus.state || 'disabled'}.`);
  }

  const maybeBase = /** @type {{ _dispatchRpc?: Function, scopes?: string[] }} */ (/** @type {unknown} */ (svc));
  if (typeof maybeBase._dispatchRpc !== 'function') {
    throw new Error(`Direct playground invocation is not supported for "${serviceId}".`);
  }

  const rpcRes = await maybeBase._dispatchRpc(
    {
      jsonrpc: '2.0',
      id: `asst-${crypto.randomUUID()}`,
      method: 'tools/call',
      params: { name: toolName, arguments: toolArgs },
    },
    { method: 'token', scopes: [...(svc.scopes ?? [])] },
    '127.0.0.1',
    'POST',
    '/assistant-playground'
  );

  const redacted = redactAssistantText(rpcRes ?? { error: 'Empty response' });
  return {
    serviceId,
    toolName,
    ok: !rpcRes?.error && !rpcRes?.result?.isError,
    output:
      redacted.length > MAX_PLAYGROUND_OUTPUT_CHARS
        ? `${redacted.slice(0, MAX_PLAYGROUND_OUTPUT_CHARS)}\n…[truncated]`
        : redacted,
  };
}

/**
 * Curated confirmation-gated mutating tools.
 *
 * @type {Map<string, MutatingToolMeta>}
 */
export const MUTATING_TOOLS = new Map([
  [
    'set_service_enabled',
    {
      name: 'set_service_enabled',
      label: 'Enable / Disable Service',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) => `${args.enabled ? 'Enable' : 'Disable'} service "${String(args.serviceId || '')}"`,
      execute: async (args, ctx) => {
        const serviceId = requireServiceId(args.serviceId);
        const enabled = Boolean(args.enabled);
        await ctx.controller?.setServiceEnabled(serviceId, enabled);
        return { summary: `Service "${serviceId}" is now ${enabled ? 'enabled' : 'disabled'}.` };
      },
    },
  ],
  [
    'restart_service',
    {
      name: 'restart_service',
      label: 'Restart Service',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) => `Restart service "${String(args.serviceId || '')}"`,
      execute: async (args, ctx) => {
        const serviceId = requireServiceId(args.serviceId);
        await ctx.controller?.restartService(serviceId);
        return { summary: `Restarted service "${serviceId}".` };
      },
    },
  ],
  [
    'restart_all_services',
    {
      name: 'restart_all_services',
      label: 'Restart All Services',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Restart all enabled services',
      execute: async (_args, ctx) => {
        await ctx.controller?.restartAllServices();
        return { summary: 'Restarted all enabled services.' };
      },
    },
  ],
  [
    'restart_playwright',
    {
      name: 'restart_playwright',
      label: 'Restart Playwright Browser',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Restart the Playwright browser sidecar',
      execute: async (_args, ctx) => {
        await ctx.controller?.restartPlaywright();
        return { summary: 'Restarted Playwright browser sidecar.' };
      },
    },
  ],
  [
    'restart_daemon',
    {
      name: 'restart_daemon',
      label: 'Restart Daemon',
      risk: 'normal',
      requiresMaintenance: true,
      describe: () => 'Restart the local-mcp daemon process',
      execute: async (_args, ctx) => {
        await ctx.controller?.requestRestart();
        return { summary: 'Daemon restart initiated.' };
      },
    },
  ],
  [
    'shutdown_daemon',
    {
      name: 'shutdown_daemon',
      label: 'Shutdown Daemon',
      risk: 'high',
      requiresMaintenance: true,
      describe: () => 'Shut down the local-mcp daemon and dashboard (will stop all services)',
      execute: async (_args, ctx) => {
        await ctx.controller?.requestShutdown();
        return { summary: 'Daemon shutdown initiated.' };
      },
    },
  ],
  [
    'run_repair',
    {
      name: 'run_repair',
      label: 'Run Self-Repair',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) => {
        const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : 'core';
        return `Run self-repair for ${scope === 'core' ? 'core runtime' : `service "${scope}"`}${args.dryRun ? ' (dry-run)' : ''}`;
      },
      execute: async (args, ctx) => {
        const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim().toLowerCase() : 'core';
        const dryRun = args.dryRun === true;
        if (scope === 'core') {
          const res = await ctx.controller?.runSelfRepair({ dryRun });
          return { summary: `Core self-repair completed${dryRun ? ' (dry-run)' : ''}.`, details: res };
        }
        const serviceId = requireServiceId(scope);
        const res = await ctx.controller?.runServiceSelfRepair(serviceId, { dryRun });
        return { summary: `Self-repair for "${serviceId}" completed${dryRun ? ' (dry-run)' : ''}.`, details: res };
      },
    },
  ],
  [
    'apply_update',
    {
      name: 'apply_update',
      label: 'Apply Update',
      risk: 'normal',
      requiresMaintenance: true,
      describe: () => 'Download and apply the latest local-mcp update',
      execute: async (_args, ctx) => {
        const res = await ctx.controller?.requestUpdate({});
        return { summary: 'Update process started.', details: res };
      },
    },
  ],
  [
    'set_pause_state',
    {
      name: 'set_pause_state',
      label: 'Pause / Resume Gateway',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) => `${args.paused ? 'Pause' : 'Resume'} incoming MCP traffic on the gateway`,
      execute: async (args, ctx) => {
        const paused = Boolean(args.paused);
        await ctx.controller?.setPaused(paused);
        return { summary: paused ? 'Gateway paused.' : 'Gateway resumed.' };
      },
    },
  ],
  [
    'set_tunnel_state',
    {
      name: 'set_tunnel_state',
      label: 'Manage Tunnel',
      risk: 'normal',
      requiresMaintenance: true,
      describe: (args) => {
        const action = String(args.action || 'start');
        return `${action === 'stop' ? 'Stop' : action === 'regenerate' ? 'Regenerate URL for' : 'Start'} the remote tunnel`;
      },
      execute: async (args, ctx) => {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'start';
        if (action === 'regenerate') {
          await ctx.controller?.regenerateTunnel();
          return { summary: 'Tunnel URL regenerated.' };
        }
        const enable = action !== 'stop';
        await ctx.controller?.setFunnelEnabled(enable);
        return { summary: enable ? 'Remote tunnel enabled.' : 'Remote tunnel stopped.' };
      },
    },
  ],
  [
    'switch_tunnel_provider',
    {
      name: 'switch_tunnel_provider',
      label: 'Switch Tunnel Provider',
      risk: 'normal',
      requiresMaintenance: true,
      describe: (args) => `Switch tunnel provider to "${String(args.provider || 'tailscale')}"`,
      execute: async (args, ctx) => {
        const provider = typeof args.provider === 'string' ? args.provider.trim().toLowerCase() : '';
        if (provider !== 'tailscale' && provider !== 'cloudflare') {
          throw new Error('provider must be "tailscale" or "cloudflare".');
        }
        await ctx.controller?.setTunnelProvider(provider);
        return { summary: `Tunnel provider switched to "${provider}".` };
      },
    },
  ],
  [
    'set_service_read_only',
    {
      name: 'set_service_read_only',
      label: 'Toggle Service Read-Only',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) =>
        `Set service "${String(args.serviceId || '')}" read-only mode to ${args.readOnly ? 'ON' : 'OFF'}`,
      execute: async (args, ctx) => {
        const serviceId = requireServiceId(args.serviceId);
        const readOnly = Boolean(args.readOnly);
        await ctx.controller?.applySettings({ services: { [serviceId]: { readOnly } } });
        return { summary: `Service "${serviceId}" read-only mode is now ${readOnly ? 'ON' : 'OFF'}.` };
      },
    },
  ],
  [
    'set_global_read_only',
    {
      name: 'set_global_read_only',
      label: 'Toggle Global Read-Only',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) => `Set Global Read-Only mode to ${args.readOnly ? 'ON' : 'OFF'}`,
      execute: async (args, ctx) => {
        const readOnly = Boolean(args.readOnly);
        await ctx.controller?.updateSharedSettings({ readOnlyMode: readOnly });
        return { summary: `Global Read-Only mode is now ${readOnly ? 'ON' : 'OFF'}.` };
      },
    },
  ],
  [
    'set_toolset_profile',
    {
      name: 'set_toolset_profile',
      label: 'Change Toolset Profile',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) =>
        `Set toolset profile for "${String(args.serviceId || '')}" to "${String(args.profile || 'standard')}"`,
      execute: async (args, ctx) => {
        const serviceId = requireServiceId(args.serviceId);
        const profile = typeof args.profile === 'string' ? args.profile.trim().toLowerCase() : 'standard';
        await ctx.controller?.applySettings({ services: { [serviceId]: { toolsetProfile: profile } } });
        return { summary: `Toolset profile for "${serviceId}" set to "${profile}".` };
      },
    },
  ],
  [
    'connect_client',
    {
      name: 'connect_client',
      label: 'Auto-Configure MCP Client',
      risk: 'normal',
      requiresMaintenance: false,
      describe: (args) => `Write local-mcp connection config for "${String(args.client || '')}"`,
      execute: async (args, ctx) => {
        const client = typeof args.client === 'string' ? args.client.trim().toLowerCase() : '';
        const service =
          typeof args.service === 'string' && args.service.trim() ? args.service.trim().toLowerCase() : 'shared';
        if (!client || !KNOWN_CLIENTS.includes(client) || client === 'generic') {
          throw new Error(
            `Unsupported auto-connect client "${client}". Supported: claude-desktop, cursor, antigravity, vscode, windsurf.`
          );
        }
        const targetPath = getDefaultClientConfigPath(client, client === 'cursor' ? { global: true } : undefined);
        if (!targetPath) {
          throw new Error(`No default config file path found for "${client}".`);
        }
        const snap = await ctx.controller?.getStatusSnapshot();
        const gatewayPort = snap?.proxy?.port ?? snap?.gateway?.port ?? 8932;
        const publicBaseUrl = snap?.tunnel?.publicBaseUrl ?? snap?.tunnel?.publicUrl ?? null;
        const activeToken =
          typeof ctx.controller?.getActiveGatewayToken === 'function'
            ? ctx.controller.getActiveGatewayToken()
            : undefined;
        const generated = buildClientConfigPayload({
          client,
          service,
          gatewayPort,
          token: activeToken || undefined,
          reveal: true,
          publicBaseUrl,
        });
        await writeClientConfigFile({
          targetPath,
          client,
          serverName: generated.serverName,
          rootKey: generated.rootKey,
          payload: generated.payload,
          reveal: true,
        });
        return { summary: `Updated ${client} MCP configuration at ${targetPath}.` };
      },
    },
  ],
  [
    'add_folder_mount',
    {
      name: 'add_folder_mount',
      label: 'Add Local Folder Mount',
      risk: 'high',
      requiresMaintenance: false,
      describe: (args) =>
        `Mount host folder "${String(args.path || '')}"${args.readOnly ? ' (read-only)' : ' (read-write)'}`,
      execute: async (args, ctx) => {
        const dirPath = typeof args.path === 'string' ? args.path.trim() : '';
        if (!dirPath) throw new Error('Folder path is required.');
        const readOnly = Boolean(args.readOnly);
        await ctx.controller?.addFolderMount(dirPath, readOnly);
        return { summary: `Mounted "${dirPath}" (${readOnly ? 'read-only' : 'read-write'}).` };
      },
    },
  ],
  [
    'remove_folder_mount',
    {
      name: 'remove_folder_mount',
      label: 'Remove Local Folder Mount',
      risk: 'high',
      requiresMaintenance: false,
      describe: (args) => `Remove Local Folder mount "${String(args.name || args.path || '')}"`,
      execute: async (args, ctx) => {
        const target =
          typeof args.name === 'string' && args.name.trim()
            ? args.name.trim()
            : typeof args.path === 'string'
              ? args.path.trim()
              : '';
        if (!target) throw new Error('Mount name or path is required.');
        await ctx.controller?.removeFolderMount(target);
        return { summary: `Removed Local Folder mount "${target}".` };
      },
    },
  ],
  [
    'rebuild_folder_index',
    {
      name: 'rebuild_folder_index',
      label: 'Rebuild Folder Index',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Rebuild the Local Folder search index',
      execute: async (args, ctx) => {
        const mountName =
          typeof args.mountName === 'string' && args.mountName.trim() ? args.mountName.trim() : undefined;
        await ctx.controller?.rebuildFolderIndex(mountName);
        return { summary: 'Local Folder search index rebuild started.' };
      },
    },
  ],
  [
    'clear_auth_cooldown',
    {
      name: 'clear_auth_cooldown',
      label: 'Clear Auth Cooldown',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Clear authentication rate-limit / lockout cooldowns',
      execute: async (_args, ctx) => {
        await ctx.controller?.clearAuthCooldown();
        return { summary: 'Authentication cooldown cleared.' };
      },
    },
  ],
  [
    'set_startup_on_boot',
    {
      name: 'set_startup_on_boot',
      label: 'Toggle Run on Startup',
      risk: 'normal',
      requiresMaintenance: true,
      describe: (args) => `${args.enabled ? 'Enable' : 'Disable'} starting local-mcp automatically on login`,
      execute: async (args, ctx) => {
        const enabled = Boolean(args.enabled);
        await ctx.controller?.setStartupEnabled(enabled);
        return { summary: `Run on startup ${enabled ? 'enabled' : 'disabled'}.` };
      },
    },
  ],
  [
    'revoke_all_approval_grants',
    {
      name: 'revoke_all_approval_grants',
      label: 'Revoke All Approval Grants',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Revoke all active temporary approval grants',
      execute: async (_args, ctx) => {
        await ctx.controller?.revokeAllApprovalGrants('Revoked via Operator Assistant');
        return { summary: 'All temporary approval grants revoked.' };
      },
    },
  ],
  [
    'revoke_all_desktop_shares',
    {
      name: 'revoke_all_desktop_shares',
      label: 'Revoke All Desktop Shares',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Revoke all active remote desktop shares',
      execute: async (_args, ctx) => {
        await ctx.controller?.revokeAllRemoteDesktopShares({ clientIp: '127.0.0.1' });
        return { summary: 'All active remote desktop shares revoked.' };
      },
    },
  ],
  [
    'clear_screenshots',
    {
      name: 'clear_screenshots',
      label: 'Clear Screenshots',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Clear the dashboard screenshot gallery',
      execute: async (_args, ctx) => {
        await ctx.controller?.clearScreenshots();
        return { summary: 'Screenshot gallery cleared.' };
      },
    },
  ],
  [
    'test_webhook',
    {
      name: 'test_webhook',
      label: 'Send Test Webhook',
      risk: 'normal',
      requiresMaintenance: false,
      describe: () => 'Send a test notification to the configured webhook',
      execute: async (_args, ctx) => {
        const res = await ctx.controller?.testWebhooks({});
        return { summary: 'Test webhook sent.', details: res };
      },
    },
  ],
  [
    'start_daemon',
    {
      name: 'start_daemon',
      label: 'Start Local MCP Daemon',
      risk: 'normal',
      requiresMaintenance: true,
      describe: () => 'Start the local-mcp background daemon',
      execute: async (_args, ctx) => {
        if (typeof ctx.startDaemonFn !== 'function') {
          throw new Error('Starting the daemon is only supported from CLI offline mode.');
        }
        return await ctx.startDaemonFn();
      },
    },
  ],
]);

/**
 * Builds the LLM tool specifications available for the current mode (`daemon` vs `offline`).
 *
 * @param {'daemon' | 'offline'} mode
 * @returns {LlmToolSpec[]}
 */
export function buildAssistantToolSpecs(mode) {
  /** @type {LlmToolSpec[]} */
  const readOnlySpecs = [
    {
      name: 'get_status',
      description: 'Get live status of local-mcp services, ports, tunnel, pause state, and pending approvals.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'get_version_and_updates',
      description: 'Check current local-mcp version, Node.js version, platform, and update availability.',
      parameters: {
        type: 'object',
        properties: {
          forceCheck: { type: 'boolean', description: 'Set true to fetch latest release info now.' },
        },
      },
    },
    {
      name: 'get_connection_guide',
      description: 'Generate masked MCP connection configuration and setup instructions for a client.',
      parameters: {
        type: 'object',
        properties: {
          client: {
            type: 'string',
            enum: KNOWN_CLIENTS,
            description: 'Target MCP client (claude-desktop, cursor, antigravity, vscode, windsurf, generic).',
          },
          service: {
            type: 'string',
            description: 'Service scope ("shared" for unified gateway or a specific service ID).',
          },
        },
      },
    },
    {
      name: 'run_diagnostics',
      description: 'Run local-mcp doctor health checks and inspect recent redacted daemon log lines.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'inspect_service',
      description: 'Inspect detailed configuration, toolset profile, and status of a specific service.',
      parameters: {
        type: 'object',
        properties: {
          serviceId: { type: 'string', enum: [...SERVICE_IDS], description: 'Service ID to inspect.' },
        },
        required: ['serviceId'],
      },
    },
    {
      name: 'probe_llm_providers',
      description: 'Scan local LLM runners (Ollama, LM Studio, etc.) and configured cloud providers.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'test_llm_provider',
      description: 'Run a quick connectivity test against a specific LLM provider or the default chain.',
      parameters: {
        type: 'object',
        properties: {
          providerId: { type: 'string', description: 'Optional provider ID to test.' },
        },
      },
    },
  ];

  if (mode === 'offline') {
    return [
      ...readOnlySpecs,
      {
        name: 'start_daemon',
        description: 'Propose starting the local-mcp background daemon (requires operator confirmation).',
        parameters: { type: 'object', properties: {} },
      },
    ];
  }

  /** @type {LlmToolSpec[]} */
  const daemonSpecs = [
    ...readOnlySpecs,
    {
      name: 'list_mcp_tools',
      description: 'List enabled read-only MCP tools across running services for testing.',
      parameters: {
        type: 'object',
        properties: {
          serviceId: { type: 'string', enum: [...SERVICE_IDS], description: 'Optional service filter.' },
          query: { type: 'string', description: 'Optional keyword filter.' },
        },
      },
    },
    {
      name: 'invoke_readonly_mcp_tool',
      description: 'Invoke a single enabled read-only MCP tool (readOnlyHint=true) for testing purposes.',
      parameters: {
        type: 'object',
        properties: {
          serviceId: { type: 'string', enum: [...SERVICE_IDS] },
          toolName: { type: 'string', description: 'Exact MCP tool name from list_mcp_tools.' },
          arguments: { type: 'object', description: 'Tool arguments object.' },
        },
        required: ['serviceId', 'toolName'],
      },
    },
    {
      name: 'set_service_enabled',
      description: 'Propose enabling or disabling a service (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: {
          serviceId: { type: 'string', enum: [...SERVICE_IDS] },
          enabled: { type: 'boolean' },
        },
        required: ['serviceId', 'enabled'],
      },
    },
    {
      name: 'restart_service',
      description: 'Propose restarting a specific service (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: { serviceId: { type: 'string', enum: [...SERVICE_IDS] } },
        required: ['serviceId'],
      },
    },
    {
      name: 'restart_all_services',
      description: 'Propose restarting all enabled services (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'restart_playwright',
      description: 'Propose restarting the Playwright browser sidecar (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'restart_daemon',
      description: 'Propose restarting the local-mcp daemon (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'shutdown_daemon',
      description: 'Propose shutting down the local-mcp daemon (high-risk; requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'run_repair',
      description: 'Propose running self-repair for core or a specific service (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: '"core" or a serviceId.' },
          dryRun: { type: 'boolean' },
        },
      },
    },
    {
      name: 'apply_update',
      description: 'Propose downloading and applying an available local-mcp update (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'set_pause_state',
      description: 'Propose pausing or resuming incoming MCP traffic (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: { paused: { type: 'boolean' } },
        required: ['paused'],
      },
    },
    {
      name: 'set_tunnel_state',
      description: 'Propose starting, stopping, or regenerating the remote tunnel (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['start', 'stop', 'regenerate'] } },
        required: ['action'],
      },
    },
    {
      name: 'switch_tunnel_provider',
      description:
        'Propose switching tunnel provider between tailscale and cloudflare (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: { provider: { type: 'string', enum: ['tailscale', 'cloudflare'] } },
        required: ['provider'],
      },
    },
    {
      name: 'set_service_read_only',
      description: 'Propose toggling read-only mode on a specific service (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: {
          serviceId: { type: 'string', enum: [...SERVICE_IDS] },
          readOnly: { type: 'boolean' },
        },
        required: ['serviceId', 'readOnly'],
      },
    },
    {
      name: 'set_global_read_only',
      description: 'Propose toggling Global Read-Only mode (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: { readOnly: { type: 'boolean' } },
        required: ['readOnly'],
      },
    },
    {
      name: 'set_toolset_profile',
      description: 'Propose changing the toolset profile of a service (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: {
          serviceId: { type: 'string', enum: [...SERVICE_IDS] },
          profile: { type: 'string', description: 'Profile name (e.g. minimal, standard, full).' },
        },
        required: ['serviceId', 'profile'],
      },
    },
    {
      name: 'connect_client',
      description: 'Propose auto-configuring an MCP client config file (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: {
          client: { type: 'string', enum: ['claude-desktop', 'cursor', 'antigravity', 'vscode', 'windsurf'] },
          service: { type: 'string', description: 'Optional service scope (default "shared").' },
        },
        required: ['client'],
      },
    },
    {
      name: 'add_folder_mount',
      description: 'Propose adding a Local Folder host directory mount (high-risk; requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute directory path on the host.' },
          readOnly: { type: 'boolean', description: 'Whether the mount should be read-only.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'remove_folder_mount',
      description: 'Propose removing a Local Folder mount (high-risk; requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Mount name or path to remove.' },
        },
        required: ['name'],
      },
    },
    {
      name: 'rebuild_folder_index',
      description: 'Propose rebuilding the Local Folder search index (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: { mountName: { type: 'string' } },
      },
    },
    {
      name: 'clear_auth_cooldown',
      description: 'Propose clearing authentication rate-limit cooldowns (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'set_startup_on_boot',
      description: 'Propose enabling or disabling run-on-startup at login (requires operator confirmation).',
      parameters: {
        type: 'object',
        properties: { enabled: { type: 'boolean' } },
        required: ['enabled'],
      },
    },
    {
      name: 'revoke_all_approval_grants',
      description: 'Propose revoking all temporary approval grants (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'revoke_all_desktop_shares',
      description: 'Propose revoking all active remote desktop shares (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'clear_screenshots',
      description: 'Propose clearing the dashboard screenshot gallery (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'test_webhook',
      description: 'Propose sending a test webhook notification (requires operator confirmation).',
      parameters: { type: 'object', properties: {} },
    },
  ];
  return daemonSpecs;
}
