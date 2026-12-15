// @ts-check
import { z } from 'zod';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../shared/settings-store.js';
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
  if (snap.state !== 'running') {
    const detail = snap.lastError ? ` (${snap.lastError})` : '';
    throw new Error(`MeshCentral Remote Desktop is not running (state: ${snap.state})${detail}.`);
  }
}

/**
 * Creates the six MeshCentral remote-desktop MCP tools for `LocalDesktopService`.
 *
 * Uses standard `McpToolEntry` fields (`category: 'read' | 'write'`, plus `readOnlyAllowed: true`
 * on `remote_desktop_share_revoke` so active sessions can always be terminated in Read-Only mode).
 *
 * @param {{
 *   getManager: () => import('./meshcentral-manager.js').MeshCentralManager | null,
 *   getClient: () => import('./meshctrl-client.js').MeshCtrlClient | null,
 *   getSettings: () => import('../shared/settings-store.js').MeshCentralSettings,
 *   getFirstLanIpv4?: () => string | null,
 * }} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createRemoteDesktopTools(deps) {
  const getLanIp = deps.getFirstLanIpv4 ?? getFirstLanIpv4;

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
        const consent = typeof args.consent === 'string' ? args.consent : settings.consentMode;
        const guestName = typeof args.guestName === 'string' ? args.guestName : 'Local MCP User';

        // Always require operator approval via ApprovalQueue when called by an MCP/OpenAPI client.
        if (ctx.requestApproval) {
          const decision = await ctx.requestApproval('remote_desktop_share_create', {
            guestName,
            durationMinutes,
            type: shareType,
            interactive,
            consent,
          });
          if (!decision.approved) {
            throw new Error(decision.reason || 'Approval denied by operator.');
          }
        }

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
  ];
}
