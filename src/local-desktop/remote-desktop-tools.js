// @ts-check
import { z } from 'zod';
import { inspectMeshCentralWebCert } from '../../scripts/setup-meshcentral.mjs';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../shared/settings-store.js';
import { validateOutboundUrl } from '../shared/ssrf-guard.js';
import { redactMeshCentralLog } from './meshcentral-manager.js';
import { buildLanBaseUrl, getFirstLanIpv4 } from './meshctrl-client.js';

const EmptyArgsSchema = z.object({}).strict();

const ShareCreateArgsSchema = z
  .object({
    guestName: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe('Display name shown on the local desktop consent banner (default: "Local MCP User").')
      .optional(),
    durationMinutes: z
      .number()
      .int()
      .min(5)
      .max(480)
      .describe('Session duration in minutes (5–480; defaults to MeshCentral Settings, 60 min).')
      .optional(),
    interactive: z
      .boolean()
      .describe('Allow mouse/keyboard control (defaults to MeshCentral Settings, true; false = view-only).')
      .optional(),
    fileSharing: z
      .boolean()
      .describe('Allow file transfer alongside desktop (defaults to MeshCentral Settings, true).')
      .optional(),
    type: z
      .enum(['desktop', 'desktop,files'])
      .describe('Allowed guest share types: "desktop" or "desktop,files" (shell/terminal is disabled).')
      .optional(),
    consent: z
      .enum(['notify', 'prompt'])
      .describe('Desktop user consent banner mode ("notify" or "prompt"; silent "none" is disallowed).')
      .optional(),
  })
  .strict();

const ShareRevokeArgsSchema = z
  .object({
    shareId: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9_-]{4,64}$/,
        'Must be a valid MeshCentral share ID (4–64 alphanumeric/hyphen/underscore chars).'
      )
      .describe('Share identifier returned by remote_desktop_share_create or remote_desktop_share_list.'),
  })
  .strict();

const ToastArgsSchema = z
  .object({
    message: z.string().trim().min(1).max(500).describe('Notification body text displayed on the local desktop.'),
    title: z.string().trim().min(1).max(120).describe('Optional toast title (default: "Local MCP").').optional(),
  })
  .strict();

const InspectHostArgsSchema = z
  .object({
    includeRecentLogs: z
      .boolean()
      .describe('Include recent redacted MeshCentral process log lines (default: true).')
      .optional(),
    logLimit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .describe('Maximum number of recent redacted process log lines to include (1–50, default: 10).')
      .optional(),
  })
  .strict();

const EventsArgsSchema = z
  .object({
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .describe('Maximum number of MeshCentral device events to return (1–100, default: 25).')
      .optional(),
    includeProcessLogs: z
      .boolean()
      .describe('Also include recent redacted MeshCentral process logs (default: true).')
      .optional(),
  })
  .strict();

const HandoffArgsSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe('Concise explanation of why human intervention is needed (shown in toast and approval banner).'),
    guestName: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe('Display name shown on the local desktop consent banner (default: "Local MCP Handoff").')
      .optional(),
    durationMinutes: z
      .number()
      .int()
      .min(5)
      .max(60)
      .describe('Short-lived handoff session duration in minutes (5–60, default: 15).')
      .optional(),
    interactive: z.boolean().describe('Allow mouse/keyboard control (default: true; false = view-only).').optional(),
    fileSharing: z
      .boolean()
      .describe('Allow file transfer alongside desktop (default: false for least-privilege handoffs).')
      .optional(),
    consent: z
      .enum(['notify', 'prompt'])
      .describe('Desktop user consent banner mode ("notify" or "prompt"; silent "none" is disallowed).')
      .optional(),
    windowId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.:-]{1,64}$/, 'Must be a valid window handle/ID.')
      .describe('Optional window handle/ID from window_list to focus before notifying the operator.')
      .optional(),
    windowTitle: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Optional case-insensitive window title substring to focus before notifying the operator.')
      .optional(),
  })
  .strict();

const MessageArgsSchema = z
  .object({
    message: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .describe('Message body displayed in an on-screen dialog box on this local host.'),
    title: z.string().trim().min(1).max(120).describe('Optional dialog title (default: "Local MCP").').optional(),
    timeoutMs: z
      .number()
      .int()
      .min(5_000)
      .max(300_000)
      .describe('Auto-dismiss timeout in milliseconds (5000–300000, default: 120000).')
      .optional(),
  })
  .strict();

const OpenUrlArgsSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .describe('Public http:// or https:// URL to open in this local host browser (SSRF-checked; requires approval).'),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Optional explanation shown in the operator approval prompt.')
      .optional(),
  })
  .strict();

const PowerArgsSchema = z
  .object({
    action: z
      .enum(['sleep', 'reset', 'off'])
      .describe(
        'Power action to execute on this host ("sleep" requires allowPowerActions; "reset"/"off" also require allowDestructivePower).'
      ),
    reason: z.string().trim().min(1).max(200).describe('Explanation shown in the operator approval prompt.'),
    confirmAction: z
      .enum(['sleep', 'reset', 'off'])
      .describe('Must exactly match "action" to prevent accidental power transitions.'),
  })
  .strict();

/**
 * Verifies MeshCentral is currently running (when a manager is attached) before executing a MeshCtrl call.
 *
 * @param {import('./meshcentral-manager.js').MeshCentralManager | null} manager
 */
function assertMeshCentralRunning(manager) {
  if (!manager) return;
  const snap = manager.getSnapshot();
  if (!snap.enabled) {
    throw new Error('MeshCentral Remote Desktop is disabled in Local Desktop settings.');
  }
  if (snap.state === 'not_installed' || snap.installed === false) {
    throw new Error(
      'MeshCentral Remote Desktop is not installed (run npm install to install the meshcentral package).'
    );
  }
  if (snap.state !== 'running') {
    const detail = snap.lastError ? ` (${snap.lastError})` : '';
    throw new Error(`MeshCentral Remote Desktop is not running (state: ${snap.state})${detail}.`);
  }
}

/**
 * Creates the MeshCentral remote-desktop MCP tools for `LocalDesktopService`.
 *
 * Uses standard `McpToolEntry` fields (`category: 'read' | 'write'`, plus `readOnlyAllowed: true`
 * on `remote_desktop_share_revoke` and `remote_desktop_revoke_all` so active sessions can always
 * be terminated in Read-Only mode).
 *
 * @param {{
 *   getManager: () => import('./meshcentral-manager.js').MeshCentralManager | null,
 *   getClient: () => import('./meshctrl-client.js').MeshCtrlClient | null,
 *   getSettings: () => import('../shared/settings-store.js').MeshCentralSettings,
 *   getFirstLanIpv4?: () => string | null,
 *   getToolsMap?: () => Map<string, import('../shared/mcp-service-base.js').McpToolEntry>,
 *   getDisabledTools?: () => Set<string>,
 *   buildContext?: (signal?: AbortSignal) => Record<string, unknown>,
 *   validateOutboundUrlFn?: typeof validateOutboundUrl,
 * }} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createRemoteDesktopTools(deps) {
  const getLanIp = deps.getFirstLanIpv4 ?? getFirstLanIpv4;
  const checkOutboundUrl = deps.validateOutboundUrlFn ?? validateOutboundUrl;

  const requireClient = () => {
    const client = deps.getClient();
    if (!client) {
      throw new Error('MeshCentral client is not configured on Local Desktop.');
    }
    return client;
  };

  return [
    {
      name: 'remote_desktop_status',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'Check MeshCentral remote desktop process state, port, LAN URL, local host MeshAgent enrollment/online status, and active share count.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: EmptyArgsSchema,
      inputSchema: zodToToolInputSchema(EmptyArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          state: { type: 'string' },
          enabled: { type: 'boolean' },
          port: { type: 'integer' },
          lanOnly: { type: 'boolean' },
          lanUrl: { type: 'string' },
          agentEnrolled: { type: 'boolean' },
          agentOnline: { type: 'boolean' },
          localNodeId: { type: ['string', 'null'] },
          activeShareCount: { type: 'integer' },
          lastError: { type: ['string', 'null'] },
          serverVersion: { type: ['string', 'null'] },
        },
        required: [
          'state',
          'enabled',
          'port',
          'lanOnly',
          'lanUrl',
          'agentEnrolled',
          'agentOnline',
          'localNodeId',
          'activeShareCount',
          'lastError',
        ],
      },
      handler: async (_args, ctx) => {
        const manager = deps.getManager();
        const client = deps.getClient();
        const settings = mergeMeshCentralSettings(deps.getSettings(), DEFAULT_MESHCENTRAL_SETTINGS);
        const snap = manager?.getSnapshot() ?? null;
        const state = snap ? snap.state : client ? 'running' : 'stopped';
        const port = snap ? snap.port : settings.port;
        const lanUrl = client ? client.getLanBaseUrl() : buildLanBaseUrl(settings.externalHost, port, getLanIp());

        let agentEnrolled = snap?.agentEnrolled ?? false;
        let agentOnline = snap?.agentOnline ?? false;
        let localNodeId = snap?.localNodeId ?? null;
        let activeShareCount = 0;
        /** @type {string | null} */
        let serverVersion = null;

        if (client && state === 'running') {
          try {
            const [serverInfo, devices] = await Promise.all([
              client.getServerInfo({ signal: ctx.signal }).catch(() => /** @type {Record<string, unknown>} */ ({})),
              client.listDevices({ signal: ctx.signal }).catch(() => []),
            ]);
            if (typeof serverInfo.version === 'string') {
              serverVersion = serverInfo.version;
            }
            const localDevices = devices.filter((d) => d.isLocalHost);
            const onlineLocal = localDevices.find((d) => d.online);
            agentEnrolled = localDevices.length > 0;
            agentOnline = Boolean(onlineLocal);
            localNodeId = (onlineLocal ?? localDevices[0])?.nodeId ?? null;

            if (localNodeId) {
              const shareRes = await client
                .listShares({ nodeId: localNodeId, signal: ctx.signal })
                .catch(() => ({ shares: [] }));
              activeShareCount = shareRes.shares.length;
            }
          } catch {
            // Keep snapshot status if transient MeshCtrl query fails.
          }
        }

        return {
          state,
          enabled: snap ? snap.enabled : settings.enabled,
          port,
          lanOnly: snap ? snap.lanOnly : settings.lanOnly,
          lanUrl,
          agentEnrolled,
          agentOnline,
          localNodeId,
          activeShareCount,
          lastError: snap?.lastError ?? null,
          serverVersion,
        };
      },
    },
    {
      name: 'remote_desktop_devices',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'List enrolled MeshAgent devices (node ID, hostname, OS, online status, and whether each node matches this local host).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: EmptyArgsSchema,
      inputSchema: zodToToolInputSchema(EmptyArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          devices: { type: 'array' },
          localNodeId: { type: ['string', 'null'] },
          agentEnrolled: { type: 'boolean' },
          agentOnline: { type: 'boolean' },
        },
        required: ['devices', 'localNodeId', 'agentEnrolled', 'agentOnline'],
      },
      handler: async (_args, ctx) => {
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();
        const devices = await client.listDevices({ signal: ctx.signal });
        const localDevices = devices.filter((d) => d.isLocalHost);
        const onlineLocal = localDevices.find((d) => d.online);
        return {
          devices: devices.map((d) => ({
            nodeId: d.nodeId,
            name: d.name,
            host: d.host,
            os: d.os,
            online: d.online,
            groupName: d.groupName,
            isLocalHost: d.isLocalHost,
          })),
          localNodeId: (onlineLocal ?? localDevices[0])?.nodeId ?? null,
          agentEnrolled: localDevices.length > 0,
          agentOnline: Boolean(onlineLocal),
        };
      },
    },
    {
      name: 'remote_desktop_share_create',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Create an auto-login MeshCentral browser remote-desktop share link pinned strictly to this local host (defaults: 60 min, desktop+files, interactive, notify consent; shell disabled; requires operator approval via ApprovalQueue).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: ShareCreateArgsSchema,
      inputSchema: zodToToolInputSchema(ShareCreateArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          shareId: { type: 'string' },
          url: { type: 'string' },
          nodeId: { type: 'string' },
          guestName: { type: 'string' },
          durationMinutes: { type: 'integer' },
          expiresAt: { type: 'string' },
          type: { type: 'string' },
          interactive: { type: 'boolean' },
          consent: { type: 'string' },
        },
        required: [
          'shareId',
          'url',
          'nodeId',
          'guestName',
          'durationMinutes',
          'expiresAt',
          'type',
          'interactive',
          'consent',
        ],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "remote_desktop_share_create" is blocked in Read-Only mode.');
        }
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();
        const settings = mergeMeshCentralSettings(deps.getSettings(), DEFAULT_MESHCENTRAL_SETTINGS);

        const durationMinutes =
          typeof args.durationMinutes === 'number' ? args.durationMinutes : settings.defaultDurationMinutes;
        const interactive = typeof args.interactive === 'boolean' ? args.interactive : settings.interactiveControl;
        const fileSharing = typeof args.fileSharing === 'boolean' ? args.fileSharing : settings.allowFileSharing;
        const shareType = typeof args.type === 'string' ? args.type : fileSharing ? 'desktop,files' : 'desktop';
        if (
          typeof args.fileSharing === 'boolean' &&
          typeof args.type === 'string' &&
          args.fileSharing === false &&
          args.type.includes('files')
        ) {
          throw new Error(
            'Conflicting share options: fileSharing is false, but type includes "files". Omit fileSharing or set it to true.'
          );
        }
        const consent = typeof args.consent === 'string' ? args.consent : settings.consentMode;
        const guestName = typeof args.guestName === 'string' ? args.guestName : 'Local MCP User';

        // Always require operator approval via ApprovalQueue when called by an MCP/OpenAPI client.
        if (!ctx.requestApproval) {
          throw new Error('Operator approval queue is required for remote_desktop_share_create.');
        }
        const decision = await ctx.requestApproval(
          'remote_desktop_share_create',
          {
            guestName,
            durationMinutes,
            type: shareType,
            interactive,
            consent,
          },
          { grantable: false }
        );
        if (!decision.approved) {
          throw new Error(decision.reason || 'Approval denied by operator.');
        }
        if (ctx.getDesktopSecurity().readOnly) {
          throw new Error('Tool "remote_desktop_share_create" is blocked: Read-Only mode was enabled.');
        }
        assertMeshCentralRunning(deps.getManager());

        return client.createShare({
          guestName,
          durationMinutes,
          interactive,
          fileSharing,
          type: shareType,
          consent,
          signal: ctx.signal,
        });
      },
    },
    {
      name: 'remote_desktop_share_list',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'List active remote-desktop sharing links on this local host (returns metadata only: shareId, name, expiresAt, type, consent — bearer URLs/tokens are omitted).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: EmptyArgsSchema,
      inputSchema: zodToToolInputSchema(EmptyArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          shares: { type: 'array' },
        },
        required: ['nodeId', 'shares'],
      },
      handler: async (_args, ctx) => {
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();
        const res = await client.listShares({ signal: ctx.signal });
        // Explicitly project metadata-only fields so bearer URLs/tokens can never be leaked.
        return {
          nodeId: res.nodeId,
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
      },
    },
    {
      name: 'remote_desktop_share_revoke',
      category: 'write',
      readOnlyAllowed: true,
      requiredScope: 'desktop:write',
      description:
        'Immediately revoke an active remote-desktop sharing link on this local host. Remains allowed even when Read-Only Mode is ON as an emergency kill switch.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: ShareRevokeArgsSchema,
      inputSchema: zodToToolInputSchema(ShareRevokeArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          nodeId: { type: 'string' },
          shareId: { type: 'string' },
        },
        required: ['ok', 'nodeId', 'shareId'],
      },
      handler: async (args, ctx) => {
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();
        return client.revokeShare(String(args.shareId ?? ''), { signal: ctx.signal });
      },
    },
    {
      name: 'remote_desktop_toast',
      category: 'write',
      requiredScope: 'desktop:write',
      description: 'Display a desktop toast notification on this local host via MeshAgent.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: ToastArgsSchema,
      inputSchema: zodToToolInputSchema(ToastArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          nodeId: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['ok', 'nodeId', 'title'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "remote_desktop_toast" is blocked in Read-Only mode.');
        }
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();
        return client.sendToast({
          message: String(args.message ?? ''),
          title: typeof args.title === 'string' ? args.title : undefined,
          signal: ctx.signal,
        });
      },
    },
    {
      name: 'remote_desktop_revoke_all',
      category: 'write',
      readOnlyAllowed: true,
      requiredScope: 'desktop:write',
      description:
        'Immediately revoke all active remote-desktop sharing links on this local host in a single call. Remains allowed even when Read-Only Mode is ON as an emergency kill switch.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: EmptyArgsSchema,
      inputSchema: zodToToolInputSchema(EmptyArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          nodeId: { type: 'string' },
          revoked: { type: 'integer' },
        },
        required: ['ok', 'nodeId', 'revoked'],
      },
      handler: async (_args, ctx) => {
        const manager = deps.getManager();
        assertMeshCentralRunning(manager);
        const client = requireClient();
        try {
          const res = await client.revokeAllShares({ signal: ctx.signal });
          return {
            ok: true,
            nodeId: res.nodeId ?? manager?.getSnapshot().localNodeId ?? '',
            revoked: res.revoked,
          };
        } catch (err) {
          if (ctx.signal?.aborted) {
            throw err;
          }
          if (manager && typeof manager.revokeAllActiveShares === 'function') {
            const fallback = await manager.revokeAllActiveShares();
            return {
              ok: true,
              nodeId: manager.getSnapshot().localNodeId ?? '',
              revoked: fallback.revoked,
            };
          }
          throw err;
        }
      },
    },
    {
      name: 'remote_desktop_inspect_host',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'Return a comprehensive health snapshot of this host in one call: MeshCentral state, ServerInfo, DeviceInfo, active share metadata, Tailscale/TLS certificate status, and recent redacted logs.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: InspectHostArgsSchema,
      inputSchema: zodToToolInputSchema(InspectHostArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          state: { type: 'string' },
          enabled: { type: 'boolean' },
          port: { type: 'integer' },
          lanUrl: { type: 'string' },
          localNodeId: { type: ['string', 'null'] },
          agentEnrolled: { type: 'boolean' },
          agentOnline: { type: 'boolean' },
          tls: { type: ['object', 'null'] },
          serverVersion: { type: ['string', 'null'] },
          deviceInfo: { type: 'object' },
          activeShareCount: { type: 'integer' },
          shares: { type: 'array' },
          recentLogs: { type: 'array' },
          lastError: { type: ['string', 'null'] },
        },
        required: [
          'state',
          'enabled',
          'port',
          'lanUrl',
          'localNodeId',
          'agentEnrolled',
          'agentOnline',
          'tls',
          'deviceInfo',
          'activeShareCount',
          'shares',
          'recentLogs',
          'lastError',
        ],
      },
      handler: async (args, ctx) => {
        const manager = deps.getManager();
        const client = deps.getClient();
        const settings = mergeMeshCentralSettings(deps.getSettings(), DEFAULT_MESHCENTRAL_SETTINGS);
        const snap = manager?.getSnapshot() ?? null;
        const state = snap ? snap.state : client ? 'running' : 'stopped';
        const port = snap ? snap.port : settings.port;
        const lanUrl = client ? client.getLanBaseUrl() : buildLanBaseUrl(settings.externalHost, port, getLanIp());
        const includeRecentLogs = args.includeRecentLogs !== false;
        const logLimit = typeof args.logLimit === 'number' ? Math.min(50, Math.max(1, Math.round(args.logLimit))) : 10;

        const tls = manager ? inspectMeshCentralWebCert(manager.getPaths()) : null;
        const keyFile = manager ? manager.getPaths().loginKeyFile : '';
        const recentLogs =
          includeRecentLogs && manager
            ? manager
                .getLogs()
                .slice(-logLimit)
                .map((e) => ({
                  timestamp: e.timestamp,
                  stream: e.stream,
                  text: redactMeshCentralLog(e.text, keyFile ? [keyFile] : []),
                }))
            : [];

        let agentEnrolled = snap?.agentEnrolled ?? false;
        let agentOnline = snap?.agentOnline ?? false;
        let localNodeId = snap?.localNodeId ?? null;
        /** @type {string | null} */
        let serverVersion = null;
        /** @type {Record<string, unknown>} */
        let deviceInfo = {};
        /** @type {Array<Record<string, unknown>>} */
        let shares = [];

        if (client && state === 'running') {
          const [serverInfo, devices] = await Promise.all([
            client.getServerInfo({ signal: ctx.signal }).catch(() => /** @type {Record<string, unknown>} */ ({})),
            client.listDevices({ signal: ctx.signal }).catch(() => []),
          ]);

          if (typeof serverInfo.version === 'string') {
            serverVersion = serverInfo.version;
          }
          const localDevices = devices.filter((d) => d.isLocalHost);
          const onlineLocal = localDevices.find((d) => d.online);
          const resolvedNodeId = (onlineLocal ?? localDevices[0])?.nodeId ?? null;
          if (localDevices.length > 0) {
            agentEnrolled = true;
            agentOnline = Boolean(onlineLocal);
            localNodeId = resolvedNodeId;
          }

          if (resolvedNodeId) {
            const [devInfoRes, shareRes] = await Promise.all([
              client
                .getDeviceInfo({ nodeId: resolvedNodeId, signal: ctx.signal })
                .catch(() => ({ nodeId: resolvedNodeId, info: {} })),
              client
                .listShares({ nodeId: resolvedNodeId, signal: ctx.signal })
                .catch(() => ({ nodeId: resolvedNodeId, shares: [] })),
            ]);
            deviceInfo = devInfoRes.info ?? {};
            shares = (shareRes.shares ?? []).map((s) => ({
              shareId: s.shareId,
              name: s.name,
              type: s.type,
              viewOnly: s.viewOnly,
              consent: s.consent,
              startTime: s.startTime,
              expiresAt: s.expiresAt,
              durationMinutes: s.durationMinutes,
            }));
          }
        }

        return {
          state,
          enabled: snap ? snap.enabled : settings.enabled,
          port,
          lanUrl,
          localNodeId,
          agentEnrolled,
          agentOnline,
          tls,
          serverVersion,
          deviceInfo,
          activeShareCount: shares.length,
          shares,
          recentLogs,
          lastError: snap?.lastError ?? null,
        };
      },
    },
    {
      name: 'remote_desktop_events',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'Retrieve recent redacted MeshCentral device events (connects, disconnects, shares, consent) and optional process logs for this local host.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: EventsArgsSchema,
      inputSchema: zodToToolInputSchema(EventsArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          nodeId: { type: ['string', 'null'] },
          events: { type: 'array' },
          processLogs: { type: 'array' },
        },
        required: ['nodeId', 'events', 'processLogs'],
      },
      handler: async (args, ctx) => {
        const manager = deps.getManager();
        const client = deps.getClient();
        const limit = typeof args.limit === 'number' ? Math.min(100, Math.max(1, Math.round(args.limit))) : 25;
        const includeProcessLogs = args.includeProcessLogs !== false;
        const keyFile = manager ? manager.getPaths().loginKeyFile : '';
        const processLogs =
          includeProcessLogs && manager
            ? manager
                .getLogs()
                .slice(-Math.min(50, limit))
                .map((e) => ({
                  timestamp: e.timestamp,
                  stream: e.stream,
                  text: redactMeshCentralLog(e.text, keyFile ? [keyFile] : []),
                }))
            : [];

        const snap = manager?.getSnapshot() ?? null;
        const state = snap ? snap.state : client ? 'running' : 'stopped';
        if (!client || state !== 'running') {
          return {
            nodeId: snap?.localNodeId ?? null,
            events: [],
            processLogs,
          };
        }

        const res = await client.listEvents({ limit, signal: ctx.signal }).catch(() => ({
          nodeId: snap?.localNodeId ?? null,
          events: [],
        }));
        return {
          nodeId: res.nodeId || snap?.localNodeId || null,
          events: res.events,
          processLogs,
        };
      },
    },
    {
      name: 'remote_desktop_handoff',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Request human intervention on this local host in one step: requires operator approval, optionally focuses a blocking window, displays a desktop toast with the reason, and creates a short-lived remote desktop share link (default 15 min, desktop-only).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: HandoffArgsSchema,
      inputSchema: zodToToolInputSchema(HandoffArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          shareId: { type: 'string' },
          url: { type: 'string' },
          expiresAt: { type: 'string' },
          nodeId: { type: 'string' },
          reason: { type: 'string' },
          focusedWindow: { type: 'boolean' },
          toastSent: { type: 'boolean' },
        },
        required: ['shareId', 'url', 'expiresAt', 'nodeId', 'reason', 'focusedWindow', 'toastSent'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "remote_desktop_handoff" is blocked in Read-Only mode.');
        }
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();
        const settings = mergeMeshCentralSettings(deps.getSettings(), DEFAULT_MESHCENTRAL_SETTINGS);

        const reason = String(args.reason ?? '').trim();
        const guestName = typeof args.guestName === 'string' ? args.guestName : 'Local MCP Handoff';
        const durationMinutes = typeof args.durationMinutes === 'number' ? args.durationMinutes : 15;
        const interactive = typeof args.interactive === 'boolean' ? args.interactive : true;
        const fileSharing = typeof args.fileSharing === 'boolean' ? args.fileSharing : false;
        const consent = typeof args.consent === 'string' ? args.consent : settings.consentMode;

        if (!ctx.requestApproval) {
          throw new Error('Operator approval queue is required for "remote_desktop_handoff" but is unavailable.');
        }
        const decision = await ctx.requestApproval(
          'remote_desktop_handoff',
          {
            durationMinutes,
            interactive,
            fileSharing,
            consent,
            reason: reason.slice(0, 120),
            ...(typeof args.windowId === 'string' && args.windowId ? { windowId: args.windowId } : {}),
            ...(typeof args.windowTitle === 'string' && args.windowTitle ? { windowTitle: args.windowTitle } : {}),
          },
          { grantable: false }
        );
        if (!decision.approved) {
          throw new Error(decision.reason || 'Approval denied by operator.');
        }
        if (ctx.getDesktopSecurity().readOnly) {
          throw new Error('Tool "remote_desktop_handoff" is blocked: Read-Only mode was enabled.');
        }
        assertMeshCentralRunning(deps.getManager());

        let focusedWindow = false;
        if (args.windowId || args.windowTitle) {
          const disabled = deps.getDisabledTools?.();
          const toolsMap = deps.getToolsMap?.();
          const focusTool = disabled?.has('window_focus') ? null : toolsMap?.get('window_focus');
          if (focusTool) {
            const subCtx = deps.buildContext
              ? {
                  ...deps.buildContext(ctx.signal),
                  approvalRequired: false,
                  elevatedHelper: null,
                  requestApproval: undefined,
                }
              : { ...ctx, approvalRequired: false, elevatedHelper: null, requestApproval: undefined };
            const focusArgs = {
              ...(typeof args.windowId === 'string' ? { id: args.windowId } : {}),
              ...(typeof args.windowTitle === 'string' ? { title: args.windowTitle } : {}),
            };
            await focusTool
              .handler(focusArgs, subCtx)
              .then((focusRes) => {
                focusedWindow = Boolean(
                  focusRes && typeof focusRes === 'object' && /** @type {{ focused?: unknown }} */ (focusRes).focused
                );
              })
              .catch((err) => {
                if (ctx.signal?.aborted) throw err;
                focusedWindow = false;
              });
          }
        }

        const localNode = await client.resolveLocalHostNode({ requireOnline: true, signal: ctx.signal });

        let toastSent = false;
        await client
          .sendToast({
            nodeId: localNode.nodeId,
            title: 'Human Handoff Requested',
            message: reason,
            signal: ctx.signal,
          })
          .then(() => {
            toastSent = true;
          })
          .catch((err) => {
            if (ctx.signal?.aborted) throw err;
            toastSent = false;
          });

        const share = await client.createShare({
          nodeId: localNode.nodeId,
          guestName,
          durationMinutes,
          interactive,
          fileSharing,
          type: fileSharing ? 'desktop,files' : 'desktop',
          consent,
          signal: ctx.signal,
        });

        return {
          shareId: share.shareId,
          url: share.url,
          expiresAt: share.expiresAt,
          nodeId: share.nodeId,
          reason,
          focusedWindow,
          toastSent,
        };
      },
    },
    {
      name: 'remote_desktop_message',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Display a persistent on-screen message box on this local host via MeshAgent (auto-dismisses after timeoutMs, 5000–300000 ms).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: MessageArgsSchema,
      inputSchema: zodToToolInputSchema(MessageArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          nodeId: { type: 'string' },
          title: { type: 'string' },
          timeoutMs: { type: 'integer' },
        },
        required: ['ok', 'nodeId', 'title', 'timeoutMs'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "remote_desktop_message" is blocked in Read-Only mode.');
        }
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();
        return client.sendMessage({
          message: String(args.message ?? ''),
          title: typeof args.title === 'string' ? args.title : undefined,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          signal: ctx.signal,
        });
      },
    },
    {
      name: 'remote_desktop_open_url',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Open a validated public http:// or https:// URL in this local host default browser via MeshAgent (SSRF-protected; requires operator approval via ApprovalQueue).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: OpenUrlArgsSchema,
      inputSchema: zodToToolInputSchema(OpenUrlArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          nodeId: { type: 'string' },
          origin: { type: 'string' },
        },
        required: ['ok', 'nodeId', 'origin'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "remote_desktop_open_url" is blocked in Read-Only mode.');
        }
        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();

        const rawUrl = String(args.url ?? '').trim();
        /** @type {URL} */
        let parsed;
        try {
          parsed = new URL(rawUrl);
        } catch {
          throw new Error('Invalid URL format.');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`Disallowed URL scheme "${parsed.protocol}". Only http: and https: are allowed.`);
        }
        if (parsed.username || parsed.password) {
          throw new Error('URLs with embedded credentials are not allowed.');
        }

        const ssrfCheck = await checkOutboundUrl(rawUrl);
        if (!ssrfCheck.ok) {
          throw new Error(ssrfCheck.reason);
        }

        if (!ctx.requestApproval) {
          throw new Error('Operator approval queue is required for "remote_desktop_open_url" but is unavailable.');
        }
        let querySuffix = '';
        if (parsed.search) {
          const safeParams = new URLSearchParams(parsed.search);
          const sensitiveKeyRe =
            /^(?:access_?token|refresh_?token|id_?token|token|api_?key|key|auth|sig|signature|code|secret|password)$/i;
          for (const k of Array.from(safeParams.keys())) {
            if (sensitiveKeyRe.test(k)) safeParams.set(k, '[REDACTED]');
          }
          const qs = safeParams.toString();
          if (qs) querySuffix = `?${qs}`;
        }
        const safeApprovalUrl = `${parsed.origin}${parsed.pathname}${querySuffix}`.slice(0, 110);
        const decision = await ctx.requestApproval(
          'remote_desktop_open_url',
          {
            url: safeApprovalUrl,
            ...(typeof args.reason === 'string' ? { reason: args.reason.slice(0, 70) } : {}),
          },
          { grantable: false, scopeKey: `desktop:open_url:${parsed.origin}` }
        );
        if (!decision.approved) {
          throw new Error(decision.reason || 'Approval denied by operator.');
        }
        if (ctx.getDesktopSecurity().readOnly) {
          throw new Error('Tool "remote_desktop_open_url" is blocked: Read-Only mode was enabled.');
        }
        assertMeshCentralRunning(deps.getManager());

        const postApprovalSsrf = await checkOutboundUrl(parsed.toString());
        if (!postApprovalSsrf.ok) {
          throw new Error(postApprovalSsrf.reason);
        }

        return client.openUrl({ url: parsed.toString(), signal: ctx.signal });
      },
    },
    {
      name: 'remote_desktop_power',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Execute a host-pinned power action on this local host (sleep, reset, or off). Disabled by default; requires opt-in MeshCentral power settings, matching confirmAction, and operator approval via ApprovalQueue.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: PowerArgsSchema,
      inputSchema: zodToToolInputSchema(PowerArgsSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          nodeId: { type: 'string' },
          action: { type: 'string' },
        },
        required: ['ok', 'nodeId', 'action'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "remote_desktop_power" is blocked in Read-Only mode.');
        }
        const action = /** @type {'sleep' | 'reset' | 'off'} */ (args.action);
        const confirmAction = /** @type {'sleep' | 'reset' | 'off'} */ (args.confirmAction);
        if (action !== confirmAction) {
          throw new Error(
            `Power action confirmation mismatch: action="${action}" !== confirmAction="${confirmAction}".`
          );
        }

        const settings = mergeMeshCentralSettings(deps.getSettings(), DEFAULT_MESHCENTRAL_SETTINGS);
        if (!settings.allowPowerActions) {
          throw new Error(
            'Remote power actions are disabled in MeshCentral settings (enable "Allow Remote Power Actions (Sleep)" first).'
          );
        }
        if ((action === 'reset' || action === 'off') && !settings.allowDestructivePower) {
          throw new Error(
            `Destructive power action "${action}" is disabled in MeshCentral settings (enable "Allow Reboot / Shutdown" first).`
          );
        }

        assertMeshCentralRunning(deps.getManager());
        const client = requireClient();

        if (!ctx.requestApproval) {
          throw new Error('Operator approval queue is required for "remote_desktop_power" but is unavailable.');
        }
        const decision = await ctx.requestApproval(
          'remote_desktop_power',
          {
            action,
            reason: String(args.reason ?? '').slice(0, 120),
          },
          { grantable: false }
        );
        if (!decision.approved) {
          throw new Error(decision.reason || 'Approval denied by operator.');
        }
        if (ctx.getDesktopSecurity().readOnly) {
          throw new Error('Tool "remote_desktop_power" is blocked: Read-Only mode was enabled.');
        }
        const latestSettings = mergeMeshCentralSettings(deps.getSettings(), DEFAULT_MESHCENTRAL_SETTINGS);
        if (!latestSettings.allowPowerActions) {
          throw new Error('Remote power actions were disabled in MeshCentral settings while approval was pending.');
        }
        if ((action === 'reset' || action === 'off') && !latestSettings.allowDestructivePower) {
          throw new Error(
            `Destructive power action "${action}" was disabled in MeshCentral settings while approval was pending.`
          );
        }
        assertMeshCentralRunning(deps.getManager());

        return client.sendPowerAction({ action, signal: ctx.signal });
      },
    },
  ];
}
