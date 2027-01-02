// @ts-check
/**
 * MCP tools for External MCP Server Federation in `Local Connector`:
 * - `connector_mcp_list`
 * - `connector_mcp_inspect`
 * - `connector_mcp_refresh`
 * - `connector_mcp_call`
 * - Dynamic projected `mcp_<slug>_<toolName>` tools
 */
import { z } from 'zod';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { evaluateFederatedToolPolicy } from './mcp-federation.js';

/**
 * Shared policy + approval + TOCTOU + rate-limit execution helper for any federated tool call.
 *
 * @param {{
 *   connectionId: string,
 *   upstreamToolName: string,
 *   args: Record<string, unknown>,
 *   invokedToolName: string,
 *   ctx: any,
 *   getStore: () => import('./connection-store.js').ConnectionStore,
 *   getFederation: () => import('./mcp-federation.js').McpFederationManager,
 *   getRateLimiter: () => import('./policy.js').TokenBucketLimiter,
 *   isEffectiveReadOnly: () => boolean,
 *   isEnforceRemoteTargetOptIn?: () => boolean,
 *   requireApproval?: (toolName: string, summary: string, opts?: { grantScopeKey?: string, preview?: Record<string, unknown>, signal?: AbortSignal }) => Promise<void>,
 *   onApiCall?: () => void,
 *   onWriteBlocked?: () => void,
 * }} opts
 */
async function executeFederatedCall(opts) {
  const {
    connectionId,
    upstreamToolName,
    args,
    invokedToolName,
    ctx,
    getStore,
    getFederation,
    getRateLimiter,
    isEffectiveReadOnly,
    isEnforceRemoteTargetOptIn = () => true,
    requireApproval,
    onApiCall,
    onWriteBlocked,
  } = opts;

  const store = getStore();
  const federation = getFederation();
  const conn = store.get(connectionId);
  if (
    !conn ||
    (conn.kind !== 'mcp-stdio' && conn.kind !== 'mcp-http') ||
    !isTargetAllowedForCaller(conn, ctx, {
      enforceRemoteTargetOptIn: isEnforceRemoteTargetOptIn(),
      defaultAllow: false,
    })
  ) {
    throw new Error(`Federated MCP connection "${connectionId}" not found or not available to remote clients.`);
  }
  if (!conn.enabled) {
    throw new Error(`Federated MCP connection "${connectionId}" is disabled.`);
  }

  // Ensure tools metadata is loaded if not cached yet
  let discovered = federation.getDiscoveredTools(connectionId);
  if (discovered.length === 0) {
    discovered = await federation.refreshTools(connectionId);
  }
  const matched = discovered.find((t) => t.upstreamName === upstreamToolName);
  const policy = evaluateFederatedToolPolicy(conn, upstreamToolName, matched?.upstreamAnnotations);

  if (!policy.allowed) {
    throw new Error(
      `Upstream tool "${upstreamToolName}" on "${connectionId}" is blocked by allowedTools/blockedTools policy.`
    );
  }

  const isWrite = !policy.effectiveReadOnly;
  if (isWrite) {
    const callerScopes = Array.isArray(ctx?.scopes) ? ctx.scopes : null;
    if (callerScopes && !callerScopes.includes('*') && !callerScopes.includes('connector:write')) {
      onWriteBlocked?.();
      throw new Error(
        `Insufficient scope: write-classified federated tool "${upstreamToolName}" on "${connectionId}" requires "connector:write".`
      );
    }
    if (isEffectiveReadOnly() || conn.readOnly) {
      onWriteBlocked?.();
      throw new Error(
        `Blocked write-classified federated tool "${upstreamToolName}" on "${connectionId}": Read-Only Mode is active.`
      );
    }
  }

  // Rate limit check
  const rateLimit = conn.rateLimitPerMin ?? 60;
  const bucket = getRateLimiter().consume(`mcp:${connectionId}`, rateLimit);
  if (!bucket.allowed) {
    throw new Error(`Rate limit exceeded for federated MCP connection "${connectionId}" (${rateLimit}/min).`);
  }

  // ApprovalQueue check (required for writes when requireApproval is 'writes' or 'always', or always when 'always')
  const needsApproval = conn.requireApproval === 'always' || (isWrite && conn.requireApproval !== 'off');
  if (needsApproval) {
    if (!requireApproval) {
      throw new Error(
        `Approval required for federated tool "${upstreamToolName}" on "${connectionId}", but approval queue is unavailable.`
      );
    }
    const summary = `${invokedToolName}: connection=${connectionId} tool=${upstreamToolName}`.slice(0, 200);
    await requireApproval(invokedToolName, summary, {
      grantScopeKey: `connector:mcp:${connectionId}:${upstreamToolName}`,
      preview: {
        kind: 'structured',
        title: `Federated MCP Call: ${conn.name} (${upstreamToolName})`,
        fields: [
          { label: 'Connection', value: `${conn.name} (${connectionId})` },
          { label: 'Upstream Tool', value: upstreamToolName },
          { label: 'Effective Read-Only', value: policy.effectiveReadOnly ? 'Yes' : 'No (Write / Untrusted)' },
        ],
        data: federation.sanitizeArgsForAudit(args),
      },
      signal: ctx?.signal,
    });

    // Post-approval TOCTOU re-check
    const freshConn = store.get(connectionId);
    if (!freshConn || !freshConn.enabled) {
      throw new Error(`Federated MCP connection "${connectionId}" was disabled while awaiting approval.`);
    }
    if (
      !isTargetAllowedForCaller(freshConn, ctx, {
        enforceRemoteTargetOptIn: Boolean(isEnforceRemoteTargetOptIn?.()),
        defaultAllow: false,
      })
    ) {
      throw new Error(`Federated MCP connection "${connectionId}" is no longer enabled for Remote MCP access.`);
    }
    const freshPolicy = evaluateFederatedToolPolicy(freshConn, upstreamToolName, matched?.upstreamAnnotations);
    if (!freshPolicy.allowed) {
      throw new Error(`Upstream tool "${upstreamToolName}" was blocked by policy while awaiting approval.`);
    }
    if (!freshPolicy.effectiveReadOnly && (isEffectiveReadOnly() || freshConn.readOnly)) {
      onWriteBlocked?.();
      throw new Error(`Read-Only Mode was enabled while awaiting approval for "${upstreamToolName}".`);
    }
  }

  onApiCall?.();
  const result = await federation.callTool(connectionId, upstreamToolName, args, { signal: ctx?.signal });
  const content = Array.isArray(result.content)
    ? result.content
    : [{ type: 'text', text: JSON.stringify(result, null, 2) }];
  return {
    ...(result.isError ? { isError: true } : {}),
    ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
    content,
  };
}

/**
 * Creates the 4 static `connector_mcp_*` management and fallback tools.
 *
 * @param {{
 *   getStore: () => import('./connection-store.js').ConnectionStore,
 *   getFederation: () => import('./mcp-federation.js').McpFederationManager,
 *   getRateLimiter: () => import('./policy.js').TokenBucketLimiter,
 *   isEffectiveReadOnly: () => boolean,
 *   isEnforceRemoteTargetOptIn?: () => boolean,
 *   requireApproval?: (toolName: string, summary: string, opts?: { grantScopeKey?: string, preview?: Record<string, unknown>, signal?: AbortSignal }) => Promise<void>,
 *   onApiCall?: () => void,
 *   onWriteBlocked?: () => void,
 * }} deps
 */
export function createMcpFederationTools(deps) {
  const {
    getStore,
    getFederation,
    getRateLimiter,
    isEffectiveReadOnly,
    isEnforceRemoteTargetOptIn,
    requireApproval,
    onApiCall,
    onWriteBlocked,
  } = deps;

  return [
    {
      name: 'connector_mcp_list',
      title: 'List Federated MCP Servers',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'List all configured external federated MCP servers (mcp-stdio and mcp-http), their connection status, restart count, and discovered tool counts.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      zodSchema: z.object({}),
      inputSchema: {
        type: 'object',
        properties: {},
      },
      /**
       * @param {Record<string, unknown>} _args
       * @param {any} ctx
       */
      handler: async (_args, ctx) => {
        const store = getStore();
        const enforceOptIn = isEnforceRemoteTargetOptIn ? isEnforceRemoteTargetOptIn() : true;
        const servers = getFederation()
          .getStatus()
          .filter((s) => {
            const conn = store.get(s.connectionId);
            return Boolean(
              conn &&
              (conn.kind === 'mcp-stdio' || conn.kind === 'mcp-http') &&
              isTargetAllowedForCaller(conn, ctx, {
                enforceRemoteTargetOptIn: enforceOptIn,
                defaultAllow: false,
              })
            );
          })
          .map(({ tools: _tools, stderrTail: _stderr, ...summary }) => summary);
        const payload = { servers, count: servers.length };
        return {
          structuredContent: payload,
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      },
    },
    {
      name: 'connector_mcp_inspect',
      title: 'Inspect Federated MCP Server',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'Return discovered tool schemas, effective Read-Only status, and policy allow/block state for a configured federated MCP server.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).describe('Federated MCP connection ID (slug).'),
        refresh: z.boolean().optional().describe('If true, connect and refresh tools/list from upstream first.'),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Federated MCP connection ID (slug).' },
          refresh: { type: 'boolean', description: 'If true, connect and refresh tools/list from upstream first.' },
        },
        required: ['connection_id'],
      },
      /**
       * @param {Record<string, unknown>} args
       * @param {any} ctx
       */
      handler: async (args, ctx) => {
        const id = String(args.connection_id || '').trim();
        const conn = getStore().get(id);
        const enforceOptIn = isEnforceRemoteTargetOptIn ? isEnforceRemoteTargetOptIn() : true;
        if (
          !conn ||
          (conn.kind !== 'mcp-stdio' && conn.kind !== 'mcp-http') ||
          !isTargetAllowedForCaller(conn, ctx, {
            enforceRemoteTargetOptIn: enforceOptIn,
            defaultAllow: false,
          })
        ) {
          throw new Error(`Federated MCP connection "${id}" not found or not available to remote clients.`);
        }
        const federation = getFederation();
        if (args.refresh === true) {
          await federation.refreshTools(id);
        }
        const snap = federation.getStatus().find((s) => s.connectionId === id);
        if (!snap) {
          throw new Error(`Federated MCP connection "${id}" not found or not available to remote clients.`);
        }
        return {
          structuredContent: snap,
          content: [{ type: 'text', text: JSON.stringify(snap, null, 2) }],
        };
      },
    },
    {
      name: 'connector_mcp_refresh',
      title: 'Refresh Federated MCP Tools',
      category: 'write',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'Connect to an external federated MCP server (if idle), re-fetch its tools/list metadata, and broadcast notifications/tools/list_changed.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).describe('Federated MCP connection ID (slug).'),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Federated MCP connection ID (slug).' },
        },
        required: ['connection_id'],
      },
      /**
       * @param {Record<string, unknown>} args
       * @param {any} ctx
       */
      handler: async (args, ctx) => {
        const id = String(args.connection_id || '').trim();
        const conn = getStore().get(id);
        const enforceOptIn = isEnforceRemoteTargetOptIn ? isEnforceRemoteTargetOptIn() : true;
        if (
          !conn ||
          (conn.kind !== 'mcp-stdio' && conn.kind !== 'mcp-http') ||
          !isTargetAllowedForCaller(conn, ctx, {
            enforceRemoteTargetOptIn: enforceOptIn,
            defaultAllow: false,
          })
        ) {
          throw new Error(`Federated MCP connection "${id}" not found or not available to remote clients.`);
        }
        const tools = await getFederation().refreshTools(id);
        const payload = {
          connectionId: id,
          toolCount: tools.length,
          allowedToolCount: tools.filter((t) => t.allowed).length,
          tools: tools.map((t) => ({
            upstreamName: t.upstreamName,
            exposedName: t.exposedName,
            allowed: t.allowed,
            effectiveReadOnly: t.effectiveReadOnly,
          })),
        };
        return {
          structuredContent: payload,
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      },
    },
    {
      name: 'connector_mcp_call',
      title: 'Call Federated MCP Tool',
      category: 'write',
      requiredScope: 'connector:read',
      acceptedScopes: ['connector:read', 'connector:write'],
      readOnlyAllowed: true,
      description:
        'Invoke a tool on a configured external federated MCP server by connection_id and tool_name. Enforces Read-Only Mode, allowedTools/blockedTools, rate limits, and ApprovalQueue.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      zodSchema: z.object({
        connection_id: z.string().min(1).describe('Federated MCP connection ID (slug).'),
        tool_name: z.string().min(1).describe('Upstream MCP tool name to invoke.'),
        arguments: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Arguments object passed to the upstream tool.'),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          connection_id: { type: 'string', description: 'Federated MCP connection ID (slug).' },
          tool_name: { type: 'string', description: 'Upstream MCP tool name to invoke.' },
          arguments: { type: 'object', description: 'Arguments object passed to the upstream tool.' },
        },
        required: ['connection_id', 'tool_name'],
      },
      /**
       * @param {Record<string, unknown>} args
       * @param {any} ctx
       */
      handler: async (args, ctx) => {
        const connectionId = String(args.connection_id || '').trim();
        const toolName = String(args.tool_name || '').trim();
        const toolArgs =
          args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
            ? /** @type {Record<string, unknown>} */ (args.arguments)
            : {};
        const fed = getFederation();
        const cached = fed ? fed.getDiscoveredTools(connectionId) : [];
        const targetMeta = cached.find((t) => t.upstreamName === toolName);
        const isUpstreamReadOnly = Boolean(targetMeta?.effectiveReadOnly === true);
        const callerScopes = /** @type {string[] | undefined} */ (ctx?.scopes ?? ctx?.authContext?.scopes);
        if (Array.isArray(callerScopes) && callerScopes.length > 0 && !callerScopes.includes('*')) {
          const hasRead = callerScopes.includes('connector:read');
          const hasWrite = callerScopes.includes('connector:write');
          if (isUpstreamReadOnly && !hasRead && !hasWrite) {
            throw new Error(`Scope "connector:read" is required to invoke read-only upstream tool "${toolName}".`);
          }
          if (!isUpstreamReadOnly && !hasWrite) {
            throw new Error(`Scope "connector:write" is required to invoke non-read-only upstream tool "${toolName}".`);
          }
        }
        return executeFederatedCall({
          connectionId,
          upstreamToolName: toolName,
          args: toolArgs,
          invokedToolName: 'connector_mcp_call',
          ctx,
          getStore,
          getFederation,
          getRateLimiter,
          isEffectiveReadOnly,
          isEnforceRemoteTargetOptIn,
          requireApproval,
          onApiCall,
          onWriteBlocked,
        });
      },
    },
  ];
}

/**
 * Builds dynamic projected `mcp_<slug>_<toolName>` tool definitions from currently
 * discovered federated MCP servers.
 *
 * @param {{
 *   getStore: () => import('./connection-store.js').ConnectionStore,
 *   getFederation: () => import('./mcp-federation.js').McpFederationManager,
 *   getRateLimiter: () => import('./policy.js').TokenBucketLimiter,
 *   isEffectiveReadOnly: () => boolean,
 *   isEnforceRemoteTargetOptIn?: () => boolean,
 *   requireApproval?: (toolName: string, summary: string, opts?: { grantScopeKey?: string, preview?: Record<string, unknown>, signal?: AbortSignal }) => Promise<void>,
 *   onApiCall?: () => void,
 *   onWriteBlocked?: () => void,
 * }} deps
 */
export function buildProjectedMcpTools(deps) {
  const {
    getStore,
    getFederation,
    getRateLimiter,
    isEffectiveReadOnly,
    isEnforceRemoteTargetOptIn,
    requireApproval,
    onApiCall,
    onWriteBlocked,
  } = deps;
  const projected = getFederation().getProjectedTools();
  return projected.map(({ connection, tool }) => {
    const isReadOnly = tool.effectiveReadOnly;
    return {
      name: tool.exposedName,
      title: `${connection.name}: ${tool.upstreamName}`,
      category: isReadOnly ? 'read' : 'write',
      requiredScope: isReadOnly ? 'connector:read' : 'connector:write',
      readOnlyAllowed: isReadOnly,
      description: `[Federated MCP: ${connection.name}] ${tool.description || tool.upstreamName}`,
      annotations: isReadOnly
        ? {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
          }
        : {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          },
      inputSchema: tool.inputSchema,
      /**
       * @param {Record<string, unknown>} args
       * @param {any} ctx
       */
      handler: async (args, ctx) =>
        executeFederatedCall({
          connectionId: connection.id,
          upstreamToolName: tool.upstreamName,
          args: args ?? {},
          invokedToolName: tool.exposedName,
          ctx,
          getStore,
          getFederation,
          getRateLimiter,
          isEffectiveReadOnly,
          isEnforceRemoteTargetOptIn,
          requireApproval,
          onApiCall,
          onWriteBlocked,
        }),
    };
  });
}
