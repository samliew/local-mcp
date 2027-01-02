// @ts-check
/**
 * MCP tool definitions (18 tools) for `LocalConnectorService`.
 *
 * Every tool declares an explicit runtime `zodSchema`, enforces `policy.decide()`,
 * per-connection rate limits, `ApprovalQueue` scoped grants, and secret scrubbing.
 */
import pLimit from 'p-limit';
import uFuzzy from '@leeoniya/ufuzzy';
import { z } from 'zod';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { checkSecretGuard } from '../shared/secret-guard.js';
import { validateOutboundUrl } from '../shared/ssrf-guard.js';
import { CONNECTOR_SLUG_RE, maskWebhookUrl } from './connection-store.js';
import { isOriginAllowed, projectResponse, resolveConnectionUrl } from './http-client.js';
import { decide, isWriteMethod, normalizeRequestPath } from './policy.js';
import { InboundWebhookQueue } from './inbound-webhook-queue.js';
import {
  parseOpenApiOperations,
  runBoundedWebSocket,
  toConnectorActionSlug,
  validateAgainstJsonSchema,
} from './openapi-ws-tools.js';
import { getConnectorPreset, listConnectorPresets } from './presets.js';

const HTTP_METHODS = /** @type {const} */ (['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']);

const HeadersSchema = z.record(z.string(), z.string()).optional();
const QuerySchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional();
const SelectSchema = z.array(z.string().min(1).max(120)).max(50).optional();
const MaxItemsSchema = z.number().int().min(1).max(10_000).optional();

const AuthInputSchema = z
  .object({
    type: z.enum(['none', 'apiKey', 'bearer', 'basic', 'oauth2']),
    apiKey: z
      .object({
        in: z.enum(['header', 'query']),
        name: z.string().min(1).max(120),
        prefix: z.string().max(40).optional(),
      })
      .strict()
      .optional(),
    oauth2: z
      .object({
        grant: z.enum(['authorization_code', 'client_credentials', 'jwt_bearer']).optional(),
        authorizeUrl: z.string().max(2048).optional(),
        tokenUrl: z.string().max(2048),
        scopes: z.array(z.string().max(120)).max(50).optional(),
        clientId: z.string().max(256).optional(),
        usePkce: z.boolean().optional(),
        tokenAuthMethod: z.enum(['client_secret_post', 'client_secret_basic']).optional(),
        extraAuthParams: z.record(z.string(), z.string()).optional(),
        serviceAccountEmail: z.string().max(320).optional(),
        subject: z.string().max(320).optional(),
        privateKeyId: z.string().max(128).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();

const HttpCacheInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    ttlMs: z.number().int().min(1_000).max(3_600_000).optional(),
    maxEntries: z.number().int().min(10).max(500).optional(),
    maxEntryBytes: z
      .number()
      .int()
      .min(1024)
      .max(2 * 1024 * 1024)
      .optional(),
    respectCacheControl: z.boolean().optional(),
  })
  .strict()
  .optional();

const CircuitBreakerInputSchema = z
  .object({
    failureThreshold: z.number().int().min(1).max(100).optional(),
    openDurationMs: z.number().int().min(5_000).max(300_000).optional(),
  })
  .strict()
  .optional();

const IdempotencyInputSchema = z
  .object({
    autoHeader: z.boolean().optional(),
    headerName: z
      .string()
      .regex(/^[A-Za-z0-9-]+$/)
      .min(1)
      .max(64)
      .optional(),
  })
  .strict()
  .optional();

/**
 * Resolves a dot-delimited field path from a JSON object (e.g. `pagination.next_cursor`).
 *
 * @param {unknown} obj
 * @param {string} fieldPath
 * @returns {unknown}
 */
function getNestedField(obj, fieldPath) {
  if (!obj || typeof obj !== 'object' || !fieldPath) return undefined;
  const parts = fieldPath.split('.').filter(Boolean);
  /** @type {any} */
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * Extracts `rel="next"` URL from an HTTP `Link` header (RFC 8288).
 *
 * @param {string | undefined} linkHeader
 * @returns {string | null}
 */
function parseNextLinkHeader(linkHeader) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const m = part.match(/<([^>]+)>[^;]*;\s*rel=["']?next["']?/i);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

/**
 * Substitutes `{param}` placeholders in a Saved Action path template.
 * Rejects missing parameters or values containing `/`, `\`, or `..`.
 *
 * @param {string} template
 * @param {Record<string, string | number | boolean> | undefined} params
 * @returns {string}
 */
export function renderActionPath(template, params) {
  const map = params && typeof params === 'object' ? params : {};
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_match, key) => {
    if (!(key in map) || map[key] === undefined || map[key] === null) {
      throw new Error(`Missing required path parameter "{${key}}" for saved action.`);
    }
    const raw = String(map[key]);
    if (raw.includes('/') || raw.includes('\\') || raw.includes('..') || raw.includes('\0')) {
      throw new Error(`Invalid path parameter "${key}": must not contain "/", "\\", "..", or NUL.`);
    }
    return encodeURIComponent(raw);
  });
}

/**
 * @typedef {Object} ConnectorToolsDeps
 * @property {() => import('./connection-store.js').ConnectionStore} getStore
 * @property {() => import('./http-client.js').ConnectorHttpClient} getHttpClient
 * @property {() => import('./oauth.js').ConnectorOAuthManager} getOAuthManager
 * @property {() => import('./policy.js').TokenBucketLimiter} getRateLimiter
 * @property {() => import('../shared/settings-store.js').ConnectorServiceSettings} getSettings
 * @property {() => boolean} getReadOnly
 * @property {() => boolean} [isEnforceRemoteTargetOptIn]
 * @property {() => number[]} getBlockedLocalPorts
 * @property {() => string} getDashboardUrl
 * @property {() => import('node:dns/promises').lookup | undefined} [getLookupFn]
 * @property {(event: 'apiCall' | 'writeBlocked' | 'approvalRequested') => void} [onMetric]
 * @property {() => void} [onConnectionsChanged]
 * @property {(id: string) => Promise<void> | void} [onConnectionDeleted]
 * @property {InboundWebhookQueue} [webhookQueue]
 * @property {() => import('./credential-store.js').CredentialProfileStore} [getCredentialStore]
 * @property {() => {
 *   resolvePath: (input: { mount?: string, path?: string, mustExist?: boolean }) => Promise<{ mount: { name: string, readOnly: boolean, allowRemoteMcp?: boolean }, absPath: string, relPath: string }>,
 *   isFolderReadOnly?: () => boolean,
 *   isSecretGuardEnabled?: () => boolean,
 * } | null} [getFolderMountResolver]
 */

/**
 * Builds the 18 core MCP tools for `LocalConnectorService`.
 *
 * @param {ConnectorToolsDeps} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createConnectorTools(deps) {
  const webhookQueue = /** @type {any} */ (deps).webhookQueue ?? new InboundWebhookQueue();
  const isRemoteAllowed = (
    /** @type {{ allowRemoteMcp?: boolean } | null | undefined} */ conn,
    /** @type {any} */ ctx
  ) =>
    isTargetAllowedForCaller(conn, ctx, {
      enforceRemoteTargetOptIn: deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true,
      defaultAllow: false,
    });
  const getVisibleConn = (/** @type {string} */ id, /** @type {any} */ ctx) => {
    const c = deps.getStore().get(id);
    if (!c || !isRemoteAllowed(c, ctx)) {
      throw new Error(`Connection "${id}" not found or not available to remote clients.`);
    }
    return c;
  };
  /**
   * Enforces policy, rate limiting, and ApprovalQueue for an outbound connection call.
   *
   * @param {{
   *   conn: import('../shared/settings-store.js').ConnectorConnection,
   *   toolName: string,
   *   method: string,
   *   path: string,
   *   body?: unknown,
   *   contentType?: string,
   *   forceGraphql?: boolean,
   *   action?: import('../shared/settings-store.js').ConnectorAction,
   *   ctx: any,
   *   summaryExtra?: Record<string, unknown>,
   * }} opts
   */
  async function enforcePolicyAndApproval(opts) {
    const { conn, toolName, method, path, body, contentType, forceGraphql, action, ctx, summaryExtra } = opts;
    const settings = deps.getSettings();
    const decision = decide({
      conn,
      method,
      path,
      body,
      contentType,
      forceGraphql,
      action,
      globalReadOnly: deps.getReadOnly(),
      serviceReadOnly: Boolean(settings.readOnly),
    });

    if (!decision.allowed) {
      if (decision.isWrite) deps.onMetric?.('writeBlocked');
      throw new Error(decision.reason || 'Request denied by Local Connector policy.');
    }

    let activeConn = conn;
    if (decision.needsApproval) {
      deps.onMetric?.('approvalRequested');
      if (!ctx?.requestApproval) {
        throw new Error(`Approval required for ${toolName} on "${conn.id}", but approval queue is unavailable.`);
      }
      const approval = await ctx.requestApproval(
        toolName,
        {
          connectionId: conn.id,
          method: method.toUpperCase(),
          path,
          ...(summaryExtra ?? {}),
        },
        {
          scopeKey: decision.scopeKey,
          grantable: true,
        }
      );
      if (!approval?.approved) {
        throw new Error(
          `Approval denied for ${toolName} on "${conn.id}"${approval?.reason ? `: ${approval.reason}` : '.'}`
        );
      }
      // Re-fetch live connection and re-check policy & remote exposure after approval wait.
      const liveConn = deps.getStore().get(conn.id);
      if (!liveConn || !liveConn.enabled) {
        throw new Error(`Connection "${conn.id}" was disabled or removed while awaiting approval.`);
      }
      if (!isRemoteAllowed(liveConn, ctx)) {
        throw new Error(`Connection "${conn.id}" is no longer available to remote clients.`);
      }
      activeConn = liveConn;
      const liveAction = action ? ((liveConn.actions ?? []).find((a) => a.id === action.id) ?? action) : undefined;
      const postDecision = decide({
        conn: liveConn,
        method,
        path,
        body,
        contentType,
        forceGraphql,
        action: liveAction,
        globalReadOnly: deps.getReadOnly(),
        serviceReadOnly: Boolean(deps.getSettings().readOnly),
      });
      if (!postDecision.allowed) {
        if (postDecision.isWrite) deps.onMetric?.('writeBlocked');
        throw new Error(postDecision.reason || 'Request denied by Local Connector policy.');
      }
    }

    const rateCheck = deps
      .getRateLimiter()
      .consume(activeConn.id, activeConn.rateLimitPerMin ?? deps.getSettings().defaultRateLimitPerMin);
    if (!rateCheck.allowed) {
      const waitSec = Math.ceil((rateCheck.retryAfterMs ?? 1000) / 1000);
      throw new Error(`Rate limit exceeded for connection "${activeConn.id}". Retry after ${waitSec}s.`);
    }

    return { ...decision, liveConn: activeConn };
  }

  /**
   * Resolves a connection's WebSocket headers, enforcing enabled, kind, readOnly (for send),
   * origin allowlist, case-insensitive header dedup, OAuth token refresh, and secret extraction.
   *
   * @param {string} connectionId
   * @param {string} rawUrl
   * @param {'send' | 'listen'} mode
   * @param {any} ctx
   * @returns {Promise<{ conn: import('../shared/settings-store.js').ConnectorConnection, headers: Record<string, string> | undefined, scrubSecrets: string[], needsApproval: boolean }>}
   */
  async function resolveWsConnHeaders(connectionId, rawUrl, mode, ctx) {
    const rawConn = getVisibleConn(connectionId, ctx);
    if (!rawConn.enabled) {
      throw new Error(`Connection "${rawConn.id}" is disabled.`);
    }
    if (rawConn.kind === 'webhook' || rawConn.kind === 'mcp-stdio' || rawConn.kind === 'mcp-http') {
      throw new Error(`Connection "${rawConn.id}" (kind "${rawConn.kind}") does not support WebSocket tools.`);
    }
    if (mode === 'send' && (deps.getReadOnly() || rawConn.readOnly)) {
      throw new Error(`Connection "${rawConn.id}" is in Read-Only mode. connection_ws_send is blocked.`);
    }
    const store = deps.getStore();
    const conn = typeof store.resolveEffective === 'function' ? store.resolveEffective(rawConn) : rawConn;
    const wsUrl = new URL(rawUrl);
    if (wsUrl.protocol !== 'ws:' && wsUrl.protocol !== 'wss:') {
      throw new Error('WebSocket URL must use ws:// or wss://.');
    }
    if (wsUrl.username || wsUrl.password) {
      throw new Error('WebSocket URL must not contain embedded credentials.');
    }
    const httpEqOrigin = `${wsUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${wsUrl.host}`;
    const baseOrigin = new URL(conn.baseUrl).origin;
    if (!isOriginAllowed(httpEqOrigin, baseOrigin, conn.allowedOrigins)) {
      throw new Error(`WebSocket origin "${wsUrl.origin}" does not match connection "${conn.id}" origin.`);
    }

    /** @type {Record<string, string>} */
    const hdrs = { ...(conn.defaultHeaders ?? {}) };
    const deleteHeaderCI = (/** @type {string} */ target) => {
      const lower = target.toLowerCase();
      for (const k of Object.keys(hdrs)) {
        if (k.toLowerCase() === lower) delete hdrs[k];
      }
    };
    /** @type {string[]} */
    const scrubSecrets = [];
    if (conn.secrets) {
      for (const v of Object.values(conn.secrets)) {
        if (typeof v === 'string' && v.length >= 4) scrubSecrets.push(v);
      }
    }

    if (conn.auth.type === 'bearer' && (conn.secrets?.apiKey || conn.secrets?.accessToken)) {
      deleteHeaderCI('authorization');
      hdrs.authorization = `Bearer ${conn.secrets.apiKey || conn.secrets.accessToken}`;
    } else if (conn.auth.type === 'oauth2') {
      const oauth = deps.getOAuthManager?.();
      const token = oauth ? await oauth.getAccessToken(conn) : (conn.secrets?.accessToken ?? '');
      if (token) {
        if (token.length >= 4) scrubSecrets.push(token);
        deleteHeaderCI('authorization');
        hdrs.authorization = `Bearer ${token}`;
      }
    } else if (conn.auth.type === 'basic' && conn.secrets?.username) {
      const creds = Buffer.from(`${conn.secrets.username}:${conn.secrets.password ?? ''}`).toString('base64');
      if (creds.length >= 4) scrubSecrets.push(creds);
      deleteHeaderCI('authorization');
      hdrs.authorization = `Basic ${creds}`;
    } else if (conn.auth.type === 'apiKey' && (conn.auth.apiKey?.in ?? 'header') === 'header' && conn.secrets?.apiKey) {
      const name = conn.auth.apiKey?.name || 'x-api-key';
      const prefix = conn.auth.apiKey?.prefix || '';
      deleteHeaderCI(name);
      hdrs[name.toLowerCase()] = `${prefix}${conn.secrets.apiKey}`;
    }

    const needsApproval = mode === 'send' ? conn.requireApproval !== 'off' : conn.requireApproval === 'always';
    return {
      conn,
      headers: Object.keys(hdrs).length > 0 ? hdrs : undefined,
      scrubSecrets,
      needsApproval,
    };
  }

  /**
   * Requests a non-grantable approval for config-mutating tools.
   *
   * @param {any} ctx
   * @param {string} toolName
   * @param {Record<string, unknown>} summary
   */
  async function requireConfigApproval(ctx, toolName, summary) {
    deps.onMetric?.('approvalRequested');
    if (!ctx?.requestApproval) {
      throw new Error(`Approval required for ${toolName}, but approval queue is unavailable.`);
    }
    const res = await ctx.requestApproval(toolName, summary, { grantable: false });
    if (!res?.approved) {
      throw new Error(`Approval denied for ${toolName}${res?.reason ? `: ${res.reason}` : '.'}`);
    }
    if (deps.getReadOnly() || Boolean(deps.getSettings().readOnly)) {
      throw new Error(`${toolName} blocked: Local Connector entered Read-Only mode while awaiting approval.`);
    }
  }

  /**
   * Fails closed unless `ctx.scopes` explicitly includes every required scope.
   *
   * @param {any} ctx
   * @param {string[]} requiredScopes
   * @param {string} toolName
   */
  function assertDualScopes(ctx, requiredScopes, toolName) {
    const raw = ctx?.scopes;
    const scopeSet = raw instanceof Set ? raw : Array.isArray(raw) ? new Set(raw.map((s) => String(s))) : new Set();
    const missing = requiredScopes.filter((s) => !scopeSet.has(s));
    if (missing.length > 0) {
      throw new Error(`${toolName} requires scopes [${requiredScopes.join(', ')}] (missing: ${missing.join(', ')}).`);
    }
  }

  /**
   * Ensures the shared CredentialProfileStore is available.
   */
  function requireCredentialStore() {
    const cs = deps.getCredentialStore?.();
    if (!cs) throw new Error('Shared credential profiles are not available in this service instance.');
    return cs;
  }

  /**
   * Attaches `inputSchema` derived from `zodSchema` for every tool entry.
   *
   * @param {Array<Omit<import('../shared/mcp-service-base.js').McpToolEntry, 'inputSchema'> & { zodSchema: import('zod').ZodTypeAny }>} list
   * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
   */
  function finalizeTools(list) {
    return list.map((t) => ({
      ...t,
      inputSchema: zodToToolInputSchema(t.zodSchema),
    }));
  }

  /**
   * Maps snake_case MCP input args for `connection_add` / `connection_update`
   * into the internal camelCase `ConnectorConnection` patch shape.
   *
   * @param {Record<string, unknown>} args
   * @returns {Record<string, unknown>}
   */
  function mapConnectionInputArgs(args) {
    /** @type {Record<string, unknown>} */
    const out = {};
    const keyMap = /** @type {Record<string, string>} */ ({
      preset_id: 'presetId',
      base_url: 'baseUrl',
      credential_id: 'credentialId',
      default_headers: 'defaultHeaders',
      path_allowlist: 'pathAllowlist',
      read_only: 'readOnly',
      require_approval: 'requireApproval',
      rate_limit_per_min: 'rateLimitPerMin',
      allowed_origins: 'allowedOrigins',
      http_cache: 'httpCache',
      circuit_breaker: 'circuitBreaker',
    });
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined) {
        out[keyMap[k] ?? k] = v;
      }
    }
    return out;
  }

  return finalizeTools([
    // 1. connections_list
    {
      name: 'connections_list',
      title: 'List Connections',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'List all configured Local Connector API and webhook connections with redacted auth and health summaries.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          kind: z.enum(['rest', 'graphql', 'webhook']).optional(),
          enabled_only: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        let items = deps
          .getStore()
          .listPublic()
          .filter((c) => isRemoteAllowed(c, ctx));
        if (args.kind) items = items.filter((c) => c.kind === args.kind);
        if (args.enabled_only) items = items.filter((c) => c.enabled);
        const httpClient = deps.getHttpClient();
        const enriched = items.map((c) => ({
          ...c,
          circuit: httpClient.getCircuitState(c.id),
        }));
        return { count: enriched.length, connections: enriched };
      },
    },

    // 2. connection_get
    {
      name: 'connection_get',
      title: 'Get Connection',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'Get details for a single Local Connector connection (redacted credentials, OAuth status, allowlist, and Saved Actions).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ id: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const pub = deps.getStore().getPublic(String(args.id));
        if (!pub || !isRemoteAllowed(pub, ctx)) {
          throw new Error(`Connection "${args.id}" not found or not available to remote clients.`);
        }
        return {
          connection: {
            ...pub,
            circuit: deps.getHttpClient().getCircuitState(pub.id),
          },
        };
      },
    },

    // 3. connection_presets_list
    {
      name: 'connection_presets_list',
      title: 'List Connector Presets',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'List built-in Local Connector presets (GitHub, Google, Notion, Slack, Linear, Stripe, Home Assistant, Ollama, Discord, etc.).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({}).strict(),
      handler: async () => {
        const presets = listConnectorPresets();
        return { count: presets.length, presets };
      },
    },

    // 4. connection_add
    {
      name: 'connection_add',
      title: 'Add Connection',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description:
        'Create a new API connection (non-secret fields only; secrets must be entered in the dashboard). Returns a direct dashboard URL to add credentials.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().regex(CONNECTOR_SLUG_RE),
          name: z.string().min(1).max(120),
          preset_id: z.string().max(64).optional(),
          kind: z.enum(['rest', 'graphql']).optional(),
          base_url: z.string().min(1).max(2048).optional(),
          credential_id: z.string().regex(CONNECTOR_SLUG_RE).nullable().optional(),
          auth: AuthInputSchema,
          default_headers: HeadersSchema,
          path_allowlist: z.array(z.string().max(256)).max(100).optional(),
          read_only: z.boolean().optional(),
          require_approval: z.enum(['off', 'writes', 'always']).optional(),
          rate_limit_per_min: z.number().int().min(1).max(600).optional(),
          allowed_origins: z.array(z.string().max(256)).max(32).optional(),
          http_cache: HttpCacheInputSchema,
          circuit_breaker: CircuitBreakerInputSchema,
          idempotency: IdempotencyInputSchema,
          enabled: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        if (store.get(String(args.id))) {
          throw new Error(`Connection "${args.id}" already exists. Use connection_update to modify it.`);
        }
        await requireConfigApproval(ctx, 'connection_add', {
          id: args.id,
          name: args.name,
          presetId: args.preset_id ?? 'custom',
          baseUrl: args.base_url ?? '',
        });
        if (store.get(String(args.id))) {
          throw new Error(
            `Connection "${args.id}" was created while awaiting approval. Use connection_update to modify it.`
          );
        }
        const saved = await store.upsert(mapConnectionInputArgs(args), { allowSecrets: false });
        deps.onConnectionsChanged?.();
        const dashboardUrl = `${deps.getDashboardUrl().replace(/\/+$/, '')}/connector?edit=${encodeURIComponent(saved.id)}`;
        return {
          connection: store.toPublic(saved),
          dashboardUrl,
          nextStep: 'Open dashboardUrl in your local browser to enter API credentials or complete OAuth sign-in.',
        };
      },
    },

    // 5. connection_update
    {
      name: 'connection_update',
      title: 'Update Connection',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description: 'Update non-secret fields on an existing Local Connector connection.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().regex(CONNECTOR_SLUG_RE),
          name: z.string().min(1).max(120).optional(),
          base_url: z.string().min(1).max(2048).optional(),
          credential_id: z.string().regex(CONNECTOR_SLUG_RE).nullable().optional(),
          auth: AuthInputSchema,
          default_headers: HeadersSchema,
          path_allowlist: z.array(z.string().max(256)).max(100).optional(),
          read_only: z.boolean().optional(),
          require_approval: z.enum(['off', 'writes', 'always']).optional(),
          rate_limit_per_min: z.number().int().min(1).max(600).optional(),
          allowed_origins: z.array(z.string().max(256)).max(32).optional(),
          http_cache: HttpCacheInputSchema,
          circuit_breaker: CircuitBreakerInputSchema,
          idempotency: IdempotencyInputSchema,
          enabled: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        const existing = getVisibleConn(String(args.id), ctx);
        const mappedPatch = mapConnectionInputArgs(args);
        const fields = Object.keys(mappedPatch).filter((k) => k !== 'id');
        /** @type {Record<string, { from: unknown, to: unknown }>} */
        const changes = {};
        for (const field of fields) {
          const prevVal = /** @type {Record<string, unknown>} */ (existing)[field];
          const nextVal = mappedPatch[field];
          if (field === 'defaultHeaders') {
            changes[field] = {
              from:
                prevVal && typeof prevVal === 'object'
                  ? Object.keys(/** @type {Record<string, unknown>} */ (prevVal))
                  : [],
              to:
                nextVal && typeof nextVal === 'object'
                  ? Object.keys(/** @type {Record<string, unknown>} */ (nextVal))
                  : [],
            };
          } else {
            changes[field] = { from: prevVal ?? null, to: nextVal ?? null };
          }
        }
        await requireConfigApproval(ctx, 'connection_update', {
          id: existing.id,
          fields,
          changes,
        });
        const liveConn = store.get(existing.id);
        if (!liveConn || !isRemoteAllowed(liveConn, ctx)) {
          throw new Error(`Connection "${existing.id}" was removed or is no longer available to remote clients.`);
        }
        const merged = {
          ...liveConn,
          ...mappedPatch,
          id: liveConn.id,
        };
        delete (/** @type {Record<string, unknown>} */ (merged).secrets);
        const saved = await store.upsert(merged, { allowSecrets: false });
        deps.onConnectionsChanged?.();
        return { connection: store.toPublic(saved) };
      },
    },

    // 6. connection_delete
    {
      name: 'connection_delete',
      title: 'Delete Connection',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description: 'Permanently delete a Local Connector connection and its stored credentials.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: z.object({ id: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        const existing = getVisibleConn(String(args.id), ctx);
        await requireConfigApproval(ctx, 'connection_delete', { id: existing.id, name: existing.name });
        const liveConn = store.get(existing.id);
        if (!liveConn || !isRemoteAllowed(liveConn, ctx)) {
          throw new Error(`Connection "${existing.id}" was removed or is no longer available to remote clients.`);
        }
        await store.delete(liveConn.id);
        await deps.onConnectionDeleted?.(liveConn.id);
        deps.onConnectionsChanged?.();
        return { deleted: true, id: liveConn.id };
      },
    },

    // 7. connection_toggle
    {
      name: 'connection_toggle',
      title: 'Toggle Connection',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description: 'Enable or disable a Local Connector connection.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().regex(CONNECTOR_SLUG_RE),
          enabled: z.boolean(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        const existing = getVisibleConn(String(args.id), ctx);
        await requireConfigApproval(ctx, 'connection_toggle', { id: existing.id, enabled: Boolean(args.enabled) });
        const liveConn = store.get(existing.id);
        if (!liveConn || !isRemoteAllowed(liveConn, ctx)) {
          throw new Error(`Connection "${existing.id}" was removed or is no longer available to remote clients.`);
        }
        const saved = await store.toggle(liveConn.id, Boolean(args.enabled));
        deps.onConnectionsChanged?.();
        return { connection: store.toPublic(saved) };
      },
    },

    // 8. connection_webhook_add
    {
      name: 'connection_webhook_add',
      title: 'Add Webhook Connection',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description:
        'Create an outbound webhook connection (Discord, Slack, or generic). Validates against blocked local ports and cloud metadata IPs; stores URL as a masked secret.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().regex(CONNECTOR_SLUG_RE),
          name: z.string().min(1).max(120),
          webhook_url: z.string().url().max(2048),
          preset_id: z.string().max(64).optional(),
          webhook_template_type: z.enum(['ntfy', 'discord', 'telegram', 'generic']).optional(),
          require_approval: z.enum(['off', 'writes', 'always']).optional(),
          rate_limit_per_min: z.number().int().min(1).max(600).optional(),
          enabled: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        if (store.get(String(args.id))) {
          throw new Error(`Connection "${args.id}" already exists.`);
        }
        const webhookUrl = String(args.webhook_url).trim();
        const urlCheck = await validateOutboundUrl(webhookUrl, {
          allowPrivate: true,
          blockedLocalPorts: new Set(deps.getBlockedLocalPorts()),
          blockMetadataIps: true,
          lookupFn: deps.getLookupFn?.(),
        });
        if (!urlCheck.ok) {
          throw new Error(urlCheck.reason || 'Webhook URL is not allowed.');
        }
        const masked = maskWebhookUrl(webhookUrl);
        await requireConfigApproval(ctx, 'connection_webhook_add', {
          id: args.id,
          name: args.name,
          webhookUrl: masked,
        });
        if (store.get(String(args.id))) {
          throw new Error(`Connection "${args.id}" was created while awaiting approval.`);
        }
        const saved = await store.upsert(
          {
            id: args.id,
            name: args.name,
            presetId: args.preset_id ?? 'generic-webhook',
            kind: 'webhook',
            baseUrl: '',
            webhookTemplateType: args.webhook_template_type ?? 'generic',
            auth: { type: 'none' },
            requireApproval: args.require_approval ?? 'writes',
            rateLimitPerMin: args.rate_limit_per_min,
            enabled: args.enabled ?? true,
            secrets: { webhookUrl },
          },
          { allowSecrets: true }
        );
        deps.onConnectionsChanged?.();
        return { connection: store.toPublic(saved) };
      },
    },

    // 9. connection_test
    {
      name: 'connection_test',
      title: 'Test Connection',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'Test connectivity and authentication for a configured connection using its preset GET health check.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z.object({ id: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        const conn = getVisibleConn(String(args.id), ctx);

        if (conn.kind === 'webhook') {
          const rawUrl = conn.secrets?.webhookUrl || '';
          if (!rawUrl) {
            store.recordHealth(conn.id, { lastTestOk: false, lastError: 'Webhook URL is not configured.' });
            return { ok: false, id: conn.id, kind: 'webhook', error: 'Webhook URL is not configured.' };
          }
          try {
            const urlCheck = await validateOutboundUrl(rawUrl, {
              allowPrivate: true,
              blockedLocalPorts: new Set(deps.getBlockedLocalPorts()),
              blockMetadataIps: true,
              lookupFn: deps.getLookupFn?.(),
            });
            if (!urlCheck.ok) {
              throw new Error(urlCheck.reason || 'Webhook URL is not allowed.');
            }
            store.recordHealth(conn.id, { lastTestOk: true, lastError: null });
            return {
              ok: true,
              id: conn.id,
              kind: 'webhook',
              maskedUrl: maskWebhookUrl(rawUrl),
              note: 'Webhook URL validated (no test message dispatched).',
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            store.recordHealth(conn.id, { lastTestOk: false, lastError: msg });
            return { ok: false, id: conn.id, kind: 'webhook', error: msg };
          }
        }

        const preset = conn.presetId ? getConnectorPreset(conn.presetId) : null;
        if (conn.auth?.type === 'oauth2' && conn.auth.oauth2?.grant === 'jwt_bearer' && !preset?.test?.path) {
          const started = Date.now();
          try {
            await deps.getOAuthManager().forceRefresh(conn);
            store.recordHealth(conn.id, { lastTestOk: true, lastError: null });
            return {
              ok: true,
              id: conn.id,
              grant: 'jwt_bearer',
              durationMs: Date.now() - started,
              note: 'Service Account JWT assertion signed and access token minted.',
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            store.recordHealth(conn.id, { lastTestOk: false, lastError: msg });
            return { ok: false, id: conn.id, grant: 'jwt_bearer', error: msg };
          }
        }
        const testPath = preset?.test?.path || '/';
        try {
          const res = await deps.getHttpClient().executeRequest({
            conn,
            method: 'GET',
            path: testPath,
            signal: ctx?.signal,
          });
          store.recordHealth(conn.id, {
            lastTestOk: res.ok,
            lastError: res.ok ? null : `HTTP ${res.status}`,
          });
          return {
            ok: res.ok,
            id: conn.id,
            status: res.status,
            testPath,
            durationMs: res.durationMs,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          store.recordHealth(conn.id, { lastTestOk: false, lastError: msg });
          return { ok: false, id: conn.id, testPath, error: msg };
        }
      },
    },

    // 10. connection_call_api
    {
      name: 'connection_call_api',
      title: 'Call Connection API',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: true,
      description:
        'Execute an HTTP request against a configured API connection. Enforces origin lock, allowlist, read-only policy, rate limits, and secret scrubbing.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          method: z.enum(HTTP_METHODS).default('GET'),
          path: z.string().min(1).max(2048),
          query: QuerySchema,
          headers: HeadersSchema,
          body: z.unknown().optional(),
          timeout_ms: z.number().int().min(500).max(120_000).optional(),
          max_response_bytes: z
            .number()
            .int()
            .min(1024)
            .max(10 * 1024 * 1024)
            .optional(),
          bypass_cache: z.boolean().optional(),
          idempotency_key: z.string().min(1).max(256).optional(),
          select: SelectSchema,
          max_items: MaxItemsSchema,
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind === 'webhook') {
          throw new Error(`Connection "${conn.id}" is a webhook connection; use connection_webhook_send instead.`);
        }
        const method = String(args.method || 'GET').toUpperCase();
        const reqPath = String(args.path);
        const headersObj = /** @type {Record<string, string> | undefined} */ (args.headers);
        const contentType =
          headersObj && Object.entries(headersObj).find(([k]) => k.toLowerCase() === 'content-type')?.[1];

        const { liveConn } = await enforcePolicyAndApproval({
          conn,
          toolName: 'connection_call_api',
          method,
          path: reqPath,
          body: args.body,
          contentType,
          ctx,
        });

        deps.onMetric?.('apiCall');
        const isRawBody = typeof args.body === 'string' || Buffer.isBuffer(args.body);
        return deps.getHttpClient().executeRequest({
          conn: liveConn,
          method: /** @type {any} */ (method),
          path: reqPath,
          query: /** @type {Record<string, string | number | boolean> | undefined} */ (args.query),
          headers: headersObj,
          ...(args.body !== undefined
            ? isRawBody
              ? { body: /** @type {string | Buffer} */ (args.body) }
              : { json: args.body }
            : {}),
          contentType,
          ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
          ...(typeof args.max_response_bytes === 'number' ? { maxBytes: args.max_response_bytes } : {}),
          ...(args.bypass_cache ? { bypassCache: true } : {}),
          ...(typeof args.idempotency_key === 'string' ? { idempotencyKey: args.idempotency_key } : {}),
          ...(Array.isArray(args.select) ? { select: /** @type {string[]} */ (args.select) } : {}),
          ...(typeof args.max_items === 'number' ? { maxItems: args.max_items } : {}),
          signal: ctx?.signal,
        });
      },
    },

    // 11. connection_graphql
    {
      name: 'connection_graphql',
      title: 'Call Connection GraphQL',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: true,
      description:
        'Execute a GraphQL query or mutation against a configured API connection. Queries are allowed in Read-Only mode; mutations are blocked.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          path: z.string().min(1).max(256).optional(),
          query: z.string().min(1).max(65_536),
          variables: z.record(z.string(), z.unknown()).optional(),
          operation_name: z.string().max(120).optional(),
          headers: HeadersSchema,
          timeout_ms: z.number().int().min(500).max(120_000).optional(),
          max_response_bytes: z
            .number()
            .int()
            .min(1024)
            .max(10 * 1024 * 1024)
            .optional(),
          select: SelectSchema,
          max_items: MaxItemsSchema,
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind === 'webhook') {
          throw new Error(`Connection "${conn.id}" is not an API connection.`);
        }
        const gqlPath = typeof args.path === 'string' && args.path ? args.path : '/graphql';
        const payload = {
          query: String(args.query),
          ...(args.variables ? { variables: args.variables } : {}),
          ...(args.operation_name ? { operationName: String(args.operation_name) } : {}),
        };

        const { liveConn } = await enforcePolicyAndApproval({
          conn,
          toolName: 'connection_graphql',
          method: 'POST',
          path: gqlPath,
          body: payload,
          contentType: 'application/json',
          forceGraphql: true,
          ctx,
          summaryExtra: args.operation_name ? { operationName: args.operation_name } : undefined,
        });

        deps.onMetric?.('apiCall');
        return deps.getHttpClient().executeRequest({
          conn: liveConn,
          method: 'POST',
          path: gqlPath,
          headers: /** @type {Record<string, string> | undefined} */ (args.headers),
          json: payload,
          ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
          ...(typeof args.max_response_bytes === 'number' ? { maxBytes: args.max_response_bytes } : {}),
          ...(Array.isArray(args.select) ? { select: /** @type {string[]} */ (args.select) } : {}),
          ...(typeof args.max_items === 'number' ? { maxItems: args.max_items } : {}),
          signal: ctx?.signal,
        });
      },
    },

    // 12. connection_paginate
    {
      name: 'connection_paginate',
      title: 'Paginate Connection GET',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'Follow paginated GET requests (RFC 8288 Link header or JSON cursor/nextUrl) with strict same-origin enforcement, maxPages <= 20, and an aggregate byte cap.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          path: z.string().min(1).max(2048),
          query: QuerySchema,
          headers: HeadersSchema,
          max_pages: z.number().int().min(1).max(20).default(5),
          next_mode: z
            .enum(['link_header', 'json_cursor', 'json_next_url', 'offset_limit', 'page_number'])
            .default('link_header'),
          cursor_field: z.string().max(120).optional(),
          cursor_param: z.string().max(120).optional(),
          next_url_field: z.string().max(120).optional(),
          offset_param: z.string().max(120).optional(),
          limit_param: z.string().max(120).optional(),
          page_param: z.string().max(120).optional(),
          page_size_param: z.string().max(120).optional(),
          page_size: z.number().int().min(1).max(1000).optional(),
          items_field: z.string().max(120).optional(),
          max_total_bytes: z
            .number()
            .int()
            .min(1024)
            .max(4 * 1024 * 1024)
            .optional(),
          timeout_ms: z.number().int().min(500).max(120_000).optional(),
          select: SelectSchema,
          max_items: MaxItemsSchema,
        })
        .strict(),
      handler: async (args, ctx) => {
        let conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind === 'webhook') throw new Error(`Connection "${conn.id}" is not an API connection.`);

        const settings = deps.getSettings();
        const maxPages = Math.max(1, Math.min(20, Number(args.max_pages ?? 5)));
        const aggregateCap = Math.min(
          4 * 1024 * 1024,
          typeof args.max_total_bytes === 'number'
            ? args.max_total_bytes
            : Math.max(settings.maxResponseBytes, 512 * 1024)
        );
        /** @type {string} */
        let baseOrigin;
        const mode = String(args.next_mode || 'link_header');
        const pageSize =
          typeof args.page_size === 'number' && Number.isFinite(args.page_size) ? Math.floor(args.page_size) : 50;
        const itemsField =
          typeof args.items_field === 'string' && args.items_field.trim() ? args.items_field.trim() : undefined;

        /** @type {Array<{ page: number, status: number, ok: boolean, bytes: number, body: unknown }>} */
        const pages = [];
        /** @type {unknown[]} */
        const flatItems = [];
        let totalBytes = 0;
        let truncatedByCap = false;
        let hasMore = false;
        let currentPath = String(args.path);
        /** @type {Record<string, string | number | boolean> | undefined} */
        let currentQuery = args.query
          ? { .../** @type {Record<string, string | number | boolean>} */ (args.query) }
          : undefined;
        let currentOffset =
          currentQuery &&
          typeof args.offset_param === 'string' &&
          Number.isFinite(Number(currentQuery[args.offset_param]))
            ? Number(currentQuery[args.offset_param])
            : currentQuery && Number.isFinite(Number(currentQuery.offset))
              ? Number(currentQuery.offset)
              : 0;
        let currentPageNum =
          currentQuery && typeof args.page_param === 'string' && Number.isFinite(Number(currentQuery[args.page_param]))
            ? Number(currentQuery[args.page_param])
            : currentQuery && Number.isFinite(Number(currentQuery.page))
              ? Number(currentQuery.page)
              : 1;

        for (let page = 1; page <= maxPages; page += 1) {
          if (ctx?.signal?.aborted) throw new Error('Request cancelled.');
          const remainingBytes = aggregateCap - totalBytes;
          if (remainingBytes <= 0) {
            truncatedByCap = true;
            hasMore = true;
            break;
          }

          if (mode === 'offset_limit') {
            const oParam = typeof args.offset_param === 'string' && args.offset_param ? args.offset_param : 'offset';
            const lParam = typeof args.limit_param === 'string' && args.limit_param ? args.limit_param : 'limit';
            currentQuery = { ...(currentQuery ?? {}), [oParam]: currentOffset, [lParam]: pageSize };
          } else if (mode === 'page_number') {
            const pParam = typeof args.page_param === 'string' && args.page_param ? args.page_param : 'page';
            const psParam =
              typeof args.page_size_param === 'string' && args.page_size_param ? args.page_size_param : 'pageSize';
            currentQuery = { ...(currentQuery ?? {}), [pParam]: currentPageNum, [psParam]: pageSize };
          }

          const { liveConn } = await enforcePolicyAndApproval({
            conn,
            toolName: 'connection_paginate',
            method: 'GET',
            path: currentPath,
            ctx,
          });
          conn = liveConn;
          baseOrigin = new URL(conn.baseUrl).origin;

          deps.onMetric?.('apiCall');
          let res;
          try {
            res = await deps.getHttpClient().executeRequest({
              conn: liveConn,
              method: 'GET',
              path: currentPath,
              query: currentQuery,
              headers: /** @type {Record<string, string> | undefined} */ (args.headers),
              maxBytes: remainingBytes,
              ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
              signal: ctx?.signal,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/Response (?:body )?exceeded/i.test(msg)) {
              truncatedByCap = true;
              hasMore = true;
              break;
            }
            throw err;
          }

          totalBytes += res.bytes;
          const rawPageItems = itemsField
            ? getNestedField(res.body, itemsField)
            : Array.isArray(res.body)
              ? res.body
              : undefined;
          if (Array.isArray(rawPageItems)) {
            flatItems.push(...rawPageItems);
          }
          const pageBody =
            (Array.isArray(args.select) && args.select.length > 0) || typeof args.max_items === 'number'
              ? projectResponse(
                  res.body,
                  /** @type {string[] | undefined} */ (args.select),
                  /** @type {number | undefined} */ (args.max_items)
                )
              : res.body;
          pages.push({ page, status: res.status, ok: res.ok, bytes: res.bytes, body: pageBody });
          if (!res.ok) break;
          if (totalBytes >= aggregateCap) {
            truncatedByCap = true;
            hasMore = true;
            break;
          }

          if (mode === 'link_header') {
            const nextRaw = parseNextLinkHeader(res.headers.link);
            if (!nextRaw) break;
            if (page >= maxPages) {
              hasMore = true;
              break;
            }
            const nextUrl = new URL(
              nextRaw,
              resolveConnectionUrl(conn.baseUrl, currentPath, currentQuery, { allowedOrigins: conn.allowedOrigins })
            );
            if (!isOriginAllowed(nextUrl.origin, baseOrigin, conn.allowedOrigins)) {
              throw new Error(
                `Pagination next link origin "${nextUrl.origin}" does not match connection origin "${baseOrigin}".`
              );
            }
            if (nextUrl.origin !== baseOrigin) {
              currentPath = nextUrl.toString();
            } else {
              const basePathClean = new URL(conn.baseUrl).pathname.replace(/\/+$/, '');
              const relPathname =
                basePathClean && basePathClean !== '/' && nextUrl.pathname.startsWith(basePathClean)
                  ? nextUrl.pathname.slice(basePathClean.length) || '/'
                  : nextUrl.pathname;
              currentPath = `${relPathname}${nextUrl.search}`;
            }
            currentQuery = undefined;
          } else if (mode === 'json_next_url') {
            const field = typeof args.next_url_field === 'string' && args.next_url_field ? args.next_url_field : 'next';
            const nextRaw = getNestedField(res.body, field);
            if (typeof nextRaw !== 'string' || !nextRaw.trim()) break;
            if (page >= maxPages) {
              hasMore = true;
              break;
            }
            const nextUrl = new URL(nextRaw.trim(), conn.baseUrl);
            if (!isOriginAllowed(nextUrl.origin, baseOrigin, conn.allowedOrigins)) {
              throw new Error(
                `Pagination next URL origin "${nextUrl.origin}" does not match connection origin "${baseOrigin}".`
              );
            }
            if (nextUrl.origin !== baseOrigin) {
              currentPath = nextUrl.toString();
            } else {
              const basePathClean = new URL(conn.baseUrl).pathname.replace(/\/+$/, '');
              const relPathname =
                basePathClean && basePathClean !== '/' && nextUrl.pathname.startsWith(basePathClean)
                  ? nextUrl.pathname.slice(basePathClean.length) || '/'
                  : nextUrl.pathname;
              currentPath = `${relPathname}${nextUrl.search}`;
            }
            currentQuery = undefined;
          } else if (mode === 'offset_limit') {
            const count = Array.isArray(rawPageItems) ? rawPageItems.length : 0;
            if (count < pageSize) break;
            currentOffset += count;
            if (page >= maxPages) {
              hasMore = true;
              break;
            }
          } else if (mode === 'page_number') {
            const count = Array.isArray(rawPageItems) ? rawPageItems.length : 0;
            if (count < pageSize) break;
            currentPageNum += 1;
            if (page >= maxPages) {
              hasMore = true;
              break;
            }
          } else {
            const cursorField =
              typeof args.cursor_field === 'string' && args.cursor_field ? args.cursor_field : 'next_cursor';
            const cursorParam =
              typeof args.cursor_param === 'string' && args.cursor_param ? args.cursor_param : 'cursor';
            const nextCursor = getNestedField(res.body, cursorField);
            if (nextCursor === undefined || nextCursor === null || String(nextCursor) === '') break;
            if (page >= maxPages) {
              hasMore = true;
              break;
            }
            currentQuery = { ...(currentQuery ?? {}), [cursorParam]: String(nextCursor) };
          }
        }

        const projectedItems =
          itemsField && ((Array.isArray(args.select) && args.select.length > 0) || typeof args.max_items === 'number')
            ? projectResponse(
                flatItems,
                /** @type {string[] | undefined} */ (args.select),
                /** @type {number | undefined} */ (args.max_items)
              )
            : flatItems;

        return {
          connectionId: conn.id,
          pageCount: pages.length,
          totalBytes,
          truncated: truncatedByCap,
          hasMore,
          ...(itemsField ? { items: projectedItems } : {}),
          pages,
        };
      },
    },

    // 13. connection_batch_call
    {
      name: 'connection_batch_call',
      title: 'Batch Call Connection APIs',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: true,
      description:
        'Execute up to 20 API calls across connections with bounded concurrency (max 4), per-call policy/rate-limit/approval enforcement, AbortSignal propagation, and an aggregate byte cap.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          calls: z
            .array(
              z
                .object({
                  connectionId: z.string().regex(CONNECTOR_SLUG_RE),
                  method: z.enum(HTTP_METHODS).default('GET'),
                  path: z.string().min(1).max(2048),
                  query: QuerySchema,
                  headers: HeadersSchema,
                  body: z.unknown().optional(),
                  timeoutMs: z.number().int().min(500).max(120_000).optional(),
                  bypassCache: z.boolean().optional(),
                  idempotencyKey: z.string().min(1).max(256).optional(),
                  select: SelectSchema,
                  maxItems: MaxItemsSchema,
                })
                .strict()
            )
            .min(1)
            .max(20),
          concurrency: z.number().int().min(1).max(4).default(4),
          stop_on_error: z.boolean().default(false),
          max_total_bytes: z
            .number()
            .int()
            .min(1024)
            .max(4 * 1024 * 1024)
            .optional(),
          select: SelectSchema,
          max_items: MaxItemsSchema,
        })
        .strict(),
      handler: async (args, ctx) => {
        const calls = /** @type {Array<Record<string, unknown>>} */ (args.calls);
        const concurrency = Math.max(1, Math.min(4, Number(args.concurrency ?? 4)));
        const stopOnError = Boolean(args.stop_on_error);
        const settings = deps.getSettings();
        const aggregateCap = Math.min(
          4 * 1024 * 1024,
          typeof args.max_total_bytes === 'number'
            ? args.max_total_bytes
            : Math.max(settings.maxResponseBytes * 2, 1024 * 1024)
        );
        const limit = pLimit(concurrency);

        /** @type {Array<Record<string, unknown>>} */
        const results = new Array(calls.length);
        let reservedBytes = 0;
        let totalBytes = 0;
        let halted = false;

        await Promise.all(
          calls.map((item, idx) =>
            limit(async () => {
              if (halted) return;
              if (ctx?.signal?.aborted) {
                halted = true;
                return;
              }
              const connId = String(item.connectionId);
              const method = String(item.method || 'GET').toUpperCase();
              const reqPath = String(item.path);
              let reserved = 0;
              let actualBytes = 0;

              try {
                const available = aggregateCap - reservedBytes;
                if (available <= 0) {
                  results[idx] = {
                    index: idx,
                    connectionId: connId,
                    ok: false,
                    error: 'Aggregate batch byte cap reached.',
                  };
                  halted = true;
                  return;
                }
                const remainingCalls = Math.max(1, Math.min(concurrency, calls.length - idx));
                reserved = Math.min(
                  settings.maxResponseBytes ?? 1_048_576,
                  Math.max(1, Math.floor(available / remainingCalls))
                );
                reservedBytes += reserved;

                const conn = getVisibleConn(connId, ctx);
                if (conn.kind === 'webhook')
                  throw new Error(`Connection "${connId}" is a webhook connection, not an API connection.`);
                const headersObj = /** @type {Record<string, string> | undefined} */ (item.headers);
                const contentType =
                  headersObj && Object.entries(headersObj).find(([k]) => k.toLowerCase() === 'content-type')?.[1];

                const { liveConn } = await enforcePolicyAndApproval({
                  conn,
                  toolName: 'connection_batch_call',
                  method,
                  path: reqPath,
                  body: item.body,
                  contentType,
                  ctx,
                });

                deps.onMetric?.('apiCall');
                const isRawBody = typeof item.body === 'string' || Buffer.isBuffer(item.body);
                const res = await deps.getHttpClient().executeRequest({
                  conn: liveConn,
                  method: /** @type {any} */ (method),
                  path: reqPath,
                  query: /** @type {Record<string, string | number | boolean> | undefined} */ (item.query),
                  headers: headersObj,
                  ...(item.body !== undefined
                    ? isRawBody
                      ? { body: /** @type {string | Buffer} */ (item.body) }
                      : { json: item.body }
                    : {}),
                  contentType,
                  maxBytes: reserved,
                  ...(typeof item.timeoutMs === 'number'
                    ? { timeoutMs: item.timeoutMs }
                    : typeof args.timeoutMs === 'number'
                      ? { timeoutMs: args.timeoutMs }
                      : {}),
                  ...(item.bypassCache ? { bypassCache: true } : {}),
                  ...(typeof item.idempotencyKey === 'string' ? { idempotencyKey: item.idempotencyKey } : {}),
                  signal: ctx?.signal,
                });
                actualBytes = Math.min(reserved, Number(res.bytes) || 0);
                totalBytes += Number(res.bytes) || 0;
                const itemSelect =
                  Array.isArray(item.select) && item.select.length > 0
                    ? item.select
                    : Array.isArray(args.select) && args.select.length > 0
                      ? args.select
                      : undefined;
                const itemMaxItems =
                  typeof item.maxItems === 'number'
                    ? item.maxItems
                    : typeof args.max_items === 'number'
                      ? args.max_items
                      : undefined;
                const body =
                  itemSelect || itemMaxItems !== undefined
                    ? projectResponse(res.body, /** @type {string[] | undefined} */ (itemSelect), itemMaxItems)
                    : res.body;
                results[idx] = { index: idx, connectionId: connId, ...res, body };
                if (totalBytes >= aggregateCap) halted = true;
                if (!res.ok && stopOnError) halted = true;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                results[idx] = { index: idx, connectionId: connId, ok: false, error: msg };
                if (stopOnError) halted = true;
              } finally {
                reservedBytes -= reserved - actualBytes;
              }
            })
          )
        );

        return {
          total: calls.length,
          completed: results.filter(Boolean).length,
          totalBytes,
          results: results.map((r, i) => r ?? { index: i, ok: false, error: 'Skipped (batch halted or cancelled).' }),
        };
      },
    },

    // 14. connection_webhook_send
    {
      name: 'connection_webhook_send',
      title: 'Send Webhook Message',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description:
        'Send a raw JSON payload or formatted template message (Discord/Slack/generic) to a configured webhook connection.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          mode: z.enum(['raw', 'template']).default('raw'),
          payload: z.unknown().optional(),
          event: z.string().max(120).optional(),
          title: z.string().max(256).optional(),
          summary: z.string().max(2000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind !== 'webhook') {
          throw new Error(`Connection "${conn.id}" is not a webhook connection.`);
        }

        const { liveConn } = await enforcePolicyAndApproval({
          conn,
          toolName: 'connection_webhook_send',
          method: 'POST',
          path: '/webhook',
          ctx,
          summaryExtra: {
            mode: args.mode ?? 'raw',
            ...(typeof args.title === 'string' ? { title: args.title.slice(0, 80) } : {}),
          },
        });

        deps.onMetric?.('apiCall');
        return deps.getHttpClient().executeWebhookSend({
          conn: liveConn,
          template: args.mode === 'template',
          payload: args.payload,
          title: typeof args.title === 'string' ? args.title : undefined,
          message: typeof args.summary === 'string' ? args.summary : undefined,
          event:
            args.event === 'approval_requested' ||
            args.event === 'tunnel_failed' ||
            args.event === 'job_completed' ||
            args.event === 'test'
              ? args.event
              : undefined,
          signal: ctx?.signal,
        });
      },
    },

    // 15. connection_action_list
    {
      name: 'connection_action_list',
      title: 'List Saved Actions',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description: 'List dashboard-defined Saved Actions for a connection (supports optional fuzzy query filtering).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          query: z.string().max(120).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connection_id), ctx);
        const allActions = Array.isArray(conn.actions) ? conn.actions : [];
        const q = typeof args.query === 'string' ? args.query.trim() : '';
        if (!q || allActions.length === 0) {
          return { connectionId: conn.id, count: allActions.length, actions: allActions };
        }
        const uf = new uFuzzy();
        const haystack = allActions.map(
          (a) => `${a.id} ${a.name || ''} ${a.method || ''} ${a.pathTemplate || ''} ${a.description || ''}`
        );
        const idxs = uf.filter(haystack, q);
        if (!idxs || idxs.length === 0) {
          return { connectionId: conn.id, count: 0, actions: [] };
        }
        const info = uf.info(idxs, haystack, q);
        const order = uf.sort(info, haystack, q);
        const actions = order.map((oi) => allActions[info.idx[oi]]);
        return { connectionId: conn.id, count: actions.length, actions };
      },
    },

    // 16. connection_action_run
    {
      name: 'connection_action_run',
      title: 'Run Saved Action',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: true,
      description:
        'Execute a named Saved Action on a connection, URL-encoding path template parameters and enforcing full policy and origin-lock checks.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          action_id: z.string().regex(CONNECTOR_SLUG_RE),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
          query: QuerySchema,
          headers: HeadersSchema,
          body: z.unknown().optional(),
          timeout_ms: z.number().int().min(500).max(120_000).optional(),
          skip_validation: z.boolean().optional(),
          select: SelectSchema,
          max_items: MaxItemsSchema,
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind === 'webhook') throw new Error(`Connection "${conn.id}" is not an API connection.`);
        const action = (conn.actions ?? []).find((a) => a.id === args.action_id);
        if (!action) {
          throw new Error(`Saved Action "${args.action_id}" not found on connection "${conn.id}".`);
        }

        // Pre-flight OpenAPI schema validation (runs before network/approval)
        if (!args.skip_validation) {
          /** @type {string[]} */
          const validationErrors = [];
          const paramsMap = /** @type {Record<string, unknown>} */ (args.params ?? {});
          const queryMap = /** @type {Record<string, unknown>} */ (args.query ?? {});
          if (action.pathParams && typeof action.pathParams === 'object') {
            for (const [paramName, rawSchema] of Object.entries(action.pathParams)) {
              const pSchema = /** @type {Record<string, unknown>} */ (rawSchema ?? {});
              const val = paramsMap[paramName];
              if (val === undefined) {
                if (pSchema.required === true)
                  validationErrors.push(`params.${paramName}: required path parameter is missing.`);
              } else {
                const res = validateAgainstJsonSchema(val, pSchema, `params.${paramName}`);
                if (!res.ok) validationErrors.push(...res.errors);
              }
            }
          }
          if (action.queryParams && typeof action.queryParams === 'object') {
            for (const [paramName, rawSchema] of Object.entries(action.queryParams)) {
              const qSchema = /** @type {Record<string, unknown>} */ (rawSchema ?? {});
              const val = queryMap[paramName];
              if (val === undefined) {
                if (qSchema.required === true)
                  validationErrors.push(`query.${paramName}: required query parameter is missing.`);
              } else {
                const res = validateAgainstJsonSchema(val, qSchema, `query.${paramName}`);
                if (!res.ok) validationErrors.push(...res.errors);
              }
            }
          }
          if (action.requestBodySchema && typeof action.requestBodySchema === 'object') {
            if (args.body === undefined) {
              if (Array.isArray(action.requestBodySchema.required) && action.requestBodySchema.required.length > 0) {
                validationErrors.push('body: request body is required.');
              }
            } else {
              const res = validateAgainstJsonSchema(args.body, action.requestBodySchema, 'body');
              if (!res.ok) validationErrors.push(...res.errors);
            }
          }
          if (validationErrors.length > 0) {
            throw new Error(`Pre-flight validation failed for action "${action.id}": ${validationErrors.join('; ')}`);
          }
        }

        const renderedPath = renderActionPath(
          action.pathTemplate,
          /** @type {Record<string, string | number | boolean> | undefined} */ (args.params)
        );
        // Verify normalized path does not escape.
        normalizeRequestPath(renderedPath);

        const mergedQuery = /** @type {Record<string, string | number | boolean> | undefined} */ (args.query) ?? {};
        const mergedHeaders = {
          ...(action.defaultHeaders ?? {}),
          .../** @type {Record<string, string> | undefined} */ (args.headers ?? {}),
        };
        const contentType = Object.entries(mergedHeaders).find(([k]) => k.toLowerCase() === 'content-type')?.[1];

        const { liveConn } = await enforcePolicyAndApproval({
          conn,
          toolName: 'connection_action_run',
          method: action.method,
          path: renderedPath,
          body: args.body,
          contentType,
          action,
          ctx,
          summaryExtra: { actionId: action.id },
        });

        deps.onMetric?.('apiCall');
        const isRawBody = typeof args.body === 'string' || Buffer.isBuffer(args.body);
        return deps.getHttpClient().executeRequest({
          conn: liveConn,
          method: /** @type {any} */ (action.method),
          path: renderedPath,
          query: Object.keys(mergedQuery).length > 0 ? mergedQuery : undefined,
          headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
          ...(isWriteMethod(action.method) && args.body !== undefined
            ? isRawBody
              ? { body: /** @type {string | Buffer} */ (args.body) }
              : { json: args.body }
            : {}),
          contentType,
          ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
          ...(Array.isArray(args.select) ? { select: /** @type {string[]} */ (args.select) } : {}),
          ...(typeof args.max_items === 'number' ? { maxItems: args.max_items } : {}),
          signal: ctx?.signal,
        });
      },
    },

    // 17. connection_oauth_status
    {
      name: 'connection_oauth_status',
      title: 'Check OAuth Status',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description: 'Inspect OAuth 2.0 connection status (connected, expiry, scopes) without exposing any tokens.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ connection_id: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const rawConn = getVisibleConn(String(args.connection_id), ctx);
        const store = deps.getStore();
        const conn = typeof store.resolveEffective === 'function' ? store.resolveEffective(rawConn) : rawConn;
        const isOAuth = conn.auth.type === 'oauth2';
        const expiresAt = conn.secrets?.expiresAt ?? null;
        const expired = typeof expiresAt === 'number' ? expiresAt <= Date.now() : false;
        return {
          connectionId: conn.id,
          authType: conn.auth.type,
          connected: isOAuth && Boolean(conn.secrets?.accessToken),
          hasRefreshToken: isOAuth && Boolean(conn.secrets?.refreshToken),
          expiresAt,
          expired,
          scopes: isOAuth ? (conn.auth.oauth2?.scopes ?? []) : [],
          grantType: isOAuth ? (conn.auth.oauth2?.grant ?? 'authorization_code') : null,
          hasPrivateKey: isOAuth && Boolean(conn.secrets?.privateKey),
          serviceAccountEmail: isOAuth ? (conn.auth.oauth2?.serviceAccountEmail ?? null) : null,
        };
      },
    },

    // 18. connection_oauth_start
    {
      name: 'connection_oauth_start',
      title: 'Start OAuth Sign-In',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'Return the live local dashboard URL to initiate an OAuth 2.0 Authorization Code + PKCE sign-in flow for a connection.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ connection_id: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.auth.type !== 'oauth2') {
          throw new Error(`Connection "${conn.id}" does not use OAuth 2.0 authentication.`);
        }
        const grant = conn.auth.oauth2?.grant ?? 'authorization_code';
        if (grant !== 'authorization_code') {
          throw new Error(`Connection "${conn.id}" uses "${grant}" grant; browser sign-in is not required.`);
        }
        const baseDash = deps.getDashboardUrl().replace(/\/+$/, '');
        return {
          connectionId: conn.id,
          authorizeUrl: `${baseDash}/connector?connect=${encodeURIComponent(conn.id)}`,
          redirectUri: `${baseDash}/connector/oauth/callback`,
          instructions: 'Open authorizeUrl in your local browser to complete OAuth 2.0 sign-in.',
        };
      },
    },

    // 19. connection_import_openapi
    {
      name: 'connection_import_openapi',
      title: 'Import OpenAPI Spec',
      category: 'write',
      requiredScope: 'connector:write',
      description:
        'Import safe HTTP action definitions from an OpenAPI 3.x JSON spec or https:// URL (SSRF-guarded, max 2 MiB / 100 actions).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE).optional(),
          spec: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
          url: z.string().url().optional(),
          path_prefix: z.string().max(240).optional(),
          tag: z.string().max(120).optional(),
          methods: z.array(z.enum(HTTP_METHODS)).max(10).optional(),
          save: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) throw new Error('Read-Only Mode is active. connection_import_openapi is blocked.');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'connection_import_openapi',
          summary: String(args.url || args.connection_id || 'inline OpenAPI spec'),
          opts: { grantable: false },
          getReadOnly: () => deps.getReadOnly() || Boolean(deps.getSettings().readOnly),
          revalidate: () => {
            if (args.save && typeof args.connection_id === 'string' && args.connection_id) {
              getVisibleConn(args.connection_id, ctx);
            }
          },
        });
        const parsed = await parseOpenApiOperations({
          spec: /** @type {string | Record<string, unknown> | undefined} */ (args.spec),
          url: typeof args.url === 'string' ? args.url : undefined,
          pathPrefix: typeof args.path_prefix === 'string' ? args.path_prefix : undefined,
          tag: typeof args.tag === 'string' ? args.tag : undefined,
          methods: Array.isArray(args.methods) ? args.methods : undefined,
        });
        if (args.save) {
          if (typeof args.connection_id !== 'string' || !args.connection_id) {
            throw new Error('connection_id is required when save is true.');
          }
          const conn = getVisibleConn(args.connection_id, ctx);
          /** @type {Map<string, import('../shared/settings-store.js').ConnectorAction>} */
          const byId = new Map();
          for (const existing of conn.actions ?? []) {
            byId.set(existing.id, existing);
          }
          let savedCount = 0;
          for (const op of parsed.actions) {
            if (byId.size >= 100) break;
            let slug = toConnectorActionSlug(op.id);
            let suffix = 2;
            while (byId.has(slug) && byId.get(slug)?.pathTemplate !== op.path && suffix < 100) {
              const tail = `-${suffix++}`;
              slug = `${slug.slice(0, 48 - tail.length)}${tail}`;
            }
            const method = /** @type {import('../shared/settings-store.js').ConnectorAction['method']} */ (op.method);
            /** @type {import('../shared/settings-store.js').ConnectorAction} */
            const action = {
              id: slug,
              name: (op.summary || op.id).slice(0, 120),
              ...(op.summary ? { description: op.summary.slice(0, 500) } : {}),
              method,
              pathTemplate: op.path,
              readOnly: method === 'GET' || method === 'HEAD' || method === 'OPTIONS',
              ...(op.pathParams ? { pathParams: op.pathParams } : {}),
              ...(op.queryParams ? { queryParams: op.queryParams } : {}),
              ...(op.requestBodySchema ? { requestBodySchema: op.requestBodySchema } : {}),
            };
            byId.set(slug, action);
            savedCount += 1;
          }
          await deps.getStore().upsert({ id: conn.id, actions: Array.from(byId.values()) }, { allowSecrets: false });
          deps.onConnectionsChanged?.();
          return { ok: true, saved: true, connectionId: conn.id, savedCount, ...parsed };
        }
        return { ok: true, ...parsed };
      },
    },

    // 20. connection_ws_send
    {
      name: 'connection_ws_send',
      title: 'Send WebSocket Message',
      category: 'write',
      requiredScope: 'connector:write',
      description:
        'Send a bounded message over an SSRF-guarded ws:// or wss:// WebSocket connection and collect replies.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          url: z.string().min(1),
          message: z.string(),
          connection_id: z.string().regex(CONNECTOR_SLUG_RE).optional(),
          max_messages: z.number().int().min(1).max(100).optional(),
          timeout_ms: z.number().int().min(200).max(60_000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) throw new Error('Read-Only Mode is active. connection_ws_send is blocked.');
        const rawUrl = String(args.url);
        const connId = typeof args.connection_id === 'string' && args.connection_id ? args.connection_id : null;
        /** @type {Awaited<ReturnType<typeof resolveWsConnHeaders>> | null} */
        let wsCtx = connId ? await resolveWsConnHeaders(connId, rawUrl, 'send', ctx) : null;
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'connection_ws_send',
          summary: rawUrl,
          opts: { grantable: false },
          getReadOnly: () => deps.getReadOnly() || Boolean(deps.getSettings().readOnly),
          revalidate: async () => {
            if (connId) {
              wsCtx = await resolveWsConnHeaders(connId, rawUrl, 'send', ctx);
            }
          },
        });
        if (wsCtx) {
          const rateCheck = deps
            .getRateLimiter()
            .consume(wsCtx.conn.id, wsCtx.conn.rateLimitPerMin ?? deps.getSettings().defaultRateLimitPerMin);
          if (!rateCheck.allowed) {
            const waitSec = Math.ceil((rateCheck.retryAfterMs ?? 1000) / 1000);
            throw new Error(`Rate limit exceeded for connection "${wsCtx.conn.id}". Retry after ${waitSec}s.`);
          }
        }
        return runBoundedWebSocket({
          url: rawUrl,
          message: String(args.message),
          ...(wsCtx?.headers ? { headers: wsCtx.headers } : {}),
          ...(wsCtx?.scrubSecrets?.length ? { scrubSecrets: wsCtx.scrubSecrets } : {}),
          ...(wsCtx ? { allowPrivate: wsCtx.conn.allowPrivate === true } : {}),
          blockedLocalPorts: deps.getBlockedLocalPorts(),
          maxMessages: args.max_messages !== undefined ? Number(args.max_messages) : 1,
          timeoutMs: args.timeout_ms !== undefined ? Number(args.timeout_ms) : 5_000,
          signal: ctx?.signal,
        });
      },
    },

    // 21. connection_ws_listen
    {
      name: 'connection_ws_listen',
      title: 'Listen on WebSocket',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description: 'Listen for bounded messages on an SSRF-guarded ws:// or wss:// WebSocket connection.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z
        .object({
          url: z.string().min(1),
          connection_id: z.string().regex(CONNECTOR_SLUG_RE).optional(),
          max_messages: z.number().int().min(1).max(100).optional(),
          timeout_ms: z.number().int().min(200).max(60_000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const rawUrl = String(args.url);
        const connId = typeof args.connection_id === 'string' && args.connection_id ? args.connection_id : null;
        /** @type {Awaited<ReturnType<typeof resolveWsConnHeaders>> | null} */
        let wsCtx = connId ? await resolveWsConnHeaders(connId, rawUrl, 'listen', ctx) : null;
        if (wsCtx?.needsApproval) {
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'connection_ws_listen',
            summary: rawUrl,
            opts: { grantable: false },
            revalidate: async () => {
              if (connId) {
                wsCtx = await resolveWsConnHeaders(connId, rawUrl, 'listen', ctx);
              }
            },
          });
        }
        if (wsCtx) {
          const rateCheck = deps
            .getRateLimiter()
            .consume(wsCtx.conn.id, wsCtx.conn.rateLimitPerMin ?? deps.getSettings().defaultRateLimitPerMin);
          if (!rateCheck.allowed) {
            const waitSec = Math.ceil((rateCheck.retryAfterMs ?? 1000) / 1000);
            throw new Error(`Rate limit exceeded for connection "${wsCtx.conn.id}". Retry after ${waitSec}s.`);
          }
        }
        return runBoundedWebSocket({
          url: rawUrl,
          ...(wsCtx?.headers ? { headers: wsCtx.headers } : {}),
          ...(wsCtx?.scrubSecrets?.length ? { scrubSecrets: wsCtx.scrubSecrets } : {}),
          ...(wsCtx ? { allowPrivate: wsCtx.conn.allowPrivate === true } : {}),
          blockedLocalPorts: deps.getBlockedLocalPorts(),
          maxMessages: args.max_messages !== undefined ? Number(args.max_messages) : 10,
          timeoutMs: args.timeout_ms !== undefined ? Number(args.timeout_ms) : 5_000,
          signal: ctx?.signal,
        });
      },
    },

    // 22. connection_webhook_events_list
    {
      name: 'connection_webhook_events_list',
      title: 'List Inbound Webhook Events',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'List persisted HMAC-verified inbound webhook events with optional connection, status, eventType, and sinceMs filters.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE).optional(),
          status: z.enum(['pending', 'dispatched', 'failed', 'dead_letter', 'acked']).optional(),
          event_type: z.string().max(120).optional(),
          since_ms: z.number().int().nonnegative().optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const requestedConnId = typeof args.connection_id === 'string' ? args.connection_id : undefined;
        if (requestedConnId) {
          getVisibleConn(requestedConnId, ctx);
        }
        const events = webhookQueue.list({
          connectionId: requestedConnId,
          status: /** @type {any} */ (args.status),
          eventType: typeof args.event_type === 'string' ? args.event_type : undefined,
          sinceMs: typeof args.since_ms === 'number' ? args.since_ms : undefined,
          limit: args.limit !== undefined ? Number(args.limit) : 50,
        });
        const visibleEvents = requestedConnId
          ? events
          : events.filter((/** @type {any} */ ev) => {
              const cid = typeof ev.connectionId === 'string' ? ev.connectionId : '';
              if (!cid) return false;
              const conn = deps.getStore().get(cid);
              return Boolean(
                conn &&
                isTargetAllowedForCaller(conn, ctx, {
                  enforceRemoteTargetOptIn: deps.isEnforceRemoteTargetOptIn ? deps.isEnforceRemoteTargetOptIn() : true,
                  defaultAllow: false,
                })
              );
            });
        return { count: visibleEvents.length, events: visibleEvents };
      },
    },

    // 23. connection_webhook_event_ack
    {
      name: 'connection_webhook_event_ack',
      title: 'Acknowledge Inbound Webhook Event',
      category: 'write',
      requiredScope: 'connector:write',
      description: 'Mark a persisted inbound webhook event as acknowledged (acked).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          event_id: z.string().min(1).max(120),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) throw new Error('Read-Only Mode is active. connection_webhook_event_ack is blocked.');
        const existing = webhookQueue.get?.(String(args.event_id)) ?? null;
        if (!existing) throw new Error(`Inbound webhook event "${args.event_id}" not found.`);
        if (typeof existing.connectionId === 'string' && existing.connectionId) {
          getVisibleConn(existing.connectionId, ctx);
        }
        const updated = webhookQueue.ack(String(args.event_id));
        if (!updated) throw new Error(`Inbound webhook event "${args.event_id}" not found.`);
        return { ok: true, event: updated };
      },
    },

    // 24. connection_webhook_event_replay
    {
      name: 'connection_webhook_event_replay',
      title: 'Replay Inbound Webhook Event',
      category: 'write',
      requiredScope: 'connector:write',
      description:
        'Re-dispatch a persisted inbound webhook event (including dead_letter or failed events) to automation triggers.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          event_id: z.string().min(1).max(120),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) {
          throw new Error('Read-Only Mode is active. connection_webhook_event_replay is blocked.');
        }
        const existing = webhookQueue.get?.(String(args.event_id)) ?? null;
        if (!existing) throw new Error(`Inbound webhook event "${args.event_id}" not found.`);
        if (typeof existing.connectionId === 'string' && existing.connectionId) {
          getVisibleConn(existing.connectionId, ctx);
        }
        const replayed = webhookQueue.replay(String(args.event_id));
        if (!replayed) throw new Error(`Inbound webhook event "${args.event_id}" not found.`);
        return { ok: true, event: replayed };
      },
    },
    // 25. credentials_list
    {
      name: 'credentials_list',
      title: 'List Shared Credential Profiles',
      category: 'read',
      requiredScope: 'connector:read',
      readOnlyAllowed: true,
      description:
        'List all shared Local Connector credential profiles (redacted) with their allowed token origins and dependent connection IDs.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({}).strict(),
      handler: async () => {
        const cs = requireCredentialStore();
        const profiles = cs.listPublic().map((profile) => ({
          ...profile,
          dependentIds: deps.getStore().getReferencingConnections(profile.id),
        }));
        return { count: profiles.length, credentialProfiles: profiles };
      },
    },

    // 26. credential_add
    {
      name: 'credential_add',
      title: 'Add Shared Credential Profile',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description:
        'Create a shared credential profile (non-secret metadata and allowedTokenOrigins only; secrets must be entered in the dashboard).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().regex(CONNECTOR_SLUG_RE),
          name: z.string().min(1).max(120),
          auth: AuthInputSchema,
          allowed_token_origins: z.array(z.string().min(1).max(256)).min(1).max(32),
        })
        .strict(),
      handler: async (args, ctx) => {
        const cs = requireCredentialStore();
        if (cs.get(String(args.id))) {
          throw new Error(`Credential profile "${args.id}" already exists. Use credential_update to modify it.`);
        }
        await requireConfigApproval(ctx, 'credential_add', {
          id: args.id,
          name: args.name,
          allowedTokenOrigins: args.allowed_token_origins,
        });
        if (cs.get(String(args.id))) {
          throw new Error(`Credential profile "${args.id}" was created while awaiting approval.`);
        }
        const saved = await cs.upsert({
          id: args.id,
          name: args.name,
          ...(args.auth !== undefined ? { auth: args.auth } : {}),
          allowedTokenOrigins: args.allowed_token_origins,
        });
        deps.onConnectionsChanged?.();
        const dashboardUrl = `${deps.getDashboardUrl().replace(/\/+$/, '')}/connector#sec-connector-credentials`;
        return {
          credentialProfile: saved,
          dashboardUrl,
          nextStep: 'Open dashboardUrl in your local browser to enter profile secrets or complete OAuth sign-in.',
        };
      },
    },

    // 27. credential_update
    {
      name: 'credential_update',
      title: 'Update Shared Credential Profile',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description: 'Update non-secret fields (name, auth config, allowedTokenOrigins) on a shared credential profile.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          id: z.string().regex(CONNECTOR_SLUG_RE),
          name: z.string().min(1).max(120).optional(),
          auth: AuthInputSchema,
          allowed_token_origins: z.array(z.string().min(1).max(256)).min(1).max(32).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const cs = requireCredentialStore();
        const existing = cs.get(String(args.id));
        if (!existing) throw new Error(`Credential profile "${args.id}" not found.`);
        await requireConfigApproval(ctx, 'credential_update', {
          id: existing.id,
          fields: Object.keys(args).filter((k) => k !== 'id'),
        });
        const merged = {
          id: existing.id,
          name: args.name ?? existing.name,
          auth: args.auth ?? existing.auth,
          allowedTokenOrigins: args.allowed_token_origins ?? existing.allowedTokenOrigins,
        };
        const saved = await cs.upsert(merged);
        deps.onConnectionsChanged?.();
        return { credentialProfile: saved };
      },
    },

    // 28. credential_delete
    {
      name: 'credential_delete',
      title: 'Delete Shared Credential Profile',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description:
        'Delete a shared credential profile. Blocked if any connection still references it (returns dependentIds).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: z.object({ id: z.string().regex(CONNECTOR_SLUG_RE), force: z.boolean().optional() }).strict(),
      handler: async (args, ctx) => {
        const cs = requireCredentialStore();
        const store = deps.getStore();
        const existing = cs.get(String(args.id));
        if (!existing) throw new Error(`Credential profile "${args.id}" not found.`);
        const dependentIds = store.getReferencingConnections(existing.id);
        if (dependentIds.length > 0 && !args.force) {
          throw new Error(
            `Credential profile "${existing.id}" is still referenced by connection(s): ${dependentIds.join(', ')}. Reassign or delete them first, or pass force: true.`
          );
        }
        await requireConfigApproval(ctx, 'credential_delete', {
          id: existing.id,
          name: existing.name,
          ...(dependentIds.length > 0 ? { dependentIds, force: true } : {}),
        });
        const recheckDeps = store.getReferencingConnections(existing.id);
        if (recheckDeps.length > 0 && !args.force) {
          throw new Error(
            `Credential profile "${existing.id}" gained dependent connection(s) while awaiting approval: ${recheckDeps.join(', ')}.`
          );
        }
        await cs.delete(existing.id);
        deps.onConnectionsChanged?.();
        return { deleted: true, id: existing.id };
      },
    },

    // 29. credential_create_from_connection
    {
      name: 'credential_create_from_connection',
      title: 'Promote Connection Credentials to Shared Profile',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description:
        'Promote an existing connection’s inline auth and secrets into a new shared credential profile and link the connection to it.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          profile_id: z.string().regex(CONNECTOR_SLUG_RE),
          profile_name: z.string().min(1).max(120).optional(),
          allowed_token_origins: z.array(z.string().min(1).max(256)).min(1).max(32).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const cs = requireCredentialStore();
        const store = deps.getStore();
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind === 'webhook') {
          throw new Error(
            `Connection "${conn.id}" is a webhook and cannot be promoted to a shared credential profile.`
          );
        }
        if (conn.kind === 'mcp-stdio') {
          throw new Error(
            `Connection "${conn.id}" uses mcp-stdio transport and has no HTTP origin to promote to a shared credential profile.`
          );
        }
        if (conn.credentialId) {
          throw new Error(`Connection "${conn.id}" already references credential profile "${conn.credentialId}".`);
        }
        if (cs.get(String(args.profile_id))) {
          throw new Error(`Credential profile "${args.profile_id}" already exists.`);
        }
        let baseOrigin;
        try {
          baseOrigin = new URL(conn.baseUrl).origin;
        } catch {
          throw new Error(`Connection "${conn.id}" does not have a valid HTTP baseUrl to derive token origins.`);
        }
        await requireConfigApproval(ctx, 'credential_create_from_connection', {
          connectionId: conn.id,
          profileId: args.profile_id,
        });
        const liveConn = getVisibleConn(conn.id, ctx);
        if (liveConn.credentialId) {
          throw new Error(
            `Connection "${liveConn.id}" was already linked to "${liveConn.credentialId}" while awaiting approval.`
          );
        }
        if (cs.get(String(args.profile_id))) {
          throw new Error(`Credential profile "${args.profile_id}" was created while awaiting approval.`);
        }
        const derivedOrigins =
          Array.isArray(args.allowed_token_origins) && args.allowed_token_origins.length > 0
            ? args.allowed_token_origins
            : Array.from(new Set([baseOrigin, ...(liveConn.allowedOrigins ?? [])]));
        const profile = await cs.upsert({
          id: String(args.profile_id),
          name: String(args.profile_name || `${liveConn.name} Credentials`),
          auth: liveConn.auth,
          allowedTokenOrigins: derivedOrigins,
        });
        try {
          if (liveConn.secrets && Object.keys(liveConn.secrets).length > 0) {
            await cs.setSecrets(profile.id, liveConn.secrets);
          }
          const merged = /** @type {Record<string, unknown>} */ ({ ...liveConn, credentialId: profile.id });
          delete merged.secrets;
          const updatedConn = await store.upsert(merged, { allowSecrets: false });
          deps.onConnectionsChanged?.();
          return {
            credentialProfile: cs.listPublic().find((p) => p.id === profile.id) ?? profile,
            connection: store.toPublic(updatedConn),
          };
        } catch (err) {
          await cs.delete(profile.id).catch(() => {});
          throw err;
        }
      },
    },

    // 30. connection_upload_file
    {
      name: 'connection_upload_file',
      title: 'Stream File Upload to Connection',
      category: 'write',
      requiredScope: 'connector:write',
      readOnlyAllowed: false,
      description:
        'Stream a file from a mounted Local Folder directory directly to an API connection endpoint as multipart/form-data or raw binary. Requires both connector:write and folder:read scopes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          method: z.enum(['POST', 'PUT', 'PATCH']).default('POST'),
          path: z.string().min(1).max(2048),
          query: QuerySchema,
          headers: HeadersSchema,
          mount: z.string().min(1).max(120).optional(),
          file_path: z.string().min(1).max(1024),
          mode: z.enum(['multipart', 'binary']).default('multipart'),
          field_name: z.string().min(1).max(120).optional(),
          filename: z.string().min(1).max(255).optional(),
          content_type: z.string().min(1).max(200).optional(),
          extra_fields: z.record(z.string(), z.string()).optional(),
          max_upload_bytes: z
            .number()
            .int()
            .min(1)
            .max(250 * 1024 * 1024)
            .optional(),
          timeout_ms: z.number().int().min(1_000).max(300_000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        assertDualScopes(ctx, ['connector:write', 'folder:read'], 'connection_upload_file');
        const resolver = deps.getFolderMountResolver?.();
        if (!resolver) {
          throw new Error('Local Folder mount bridge is not available.');
        }
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind === 'webhook') {
          throw new Error(`Connection "${conn.id}" is a webhook connection and does not support file uploads.`);
        }

        const validateUploadTarget = async () => {
          const fresh = await resolver.resolvePath({
            mount: typeof args.mount === 'string' ? args.mount : undefined,
            path: String(args.file_path),
            mustExist: true,
          });
          if (!isRemoteAllowed(fresh.mount, ctx)) {
            throw new Error(`Mount "${fresh.mount.name}" is not available to remote clients.`);
          }
          const secretCheck = checkSecretGuard(fresh.relPath, {
            isWrite: false,
            enabled: resolver.isSecretGuardEnabled ? resolver.isSecretGuardEnabled() : true,
          });
          if (secretCheck.blocked) {
            throw new Error(secretCheck.reason || `Secret Guard blocked reading "${fresh.relPath}".`);
          }
          return fresh;
        };

        const resolved = await validateUploadTarget();

        const method = String(args.method || 'POST').toUpperCase();
        const reqPath = String(args.path);
        const { liveConn } = await enforcePolicyAndApproval({
          conn,
          toolName: 'connection_upload_file',
          method,
          path: reqPath,
          ctx,
          summaryExtra: {
            mount: resolved.mount.name,
            filePath: resolved.relPath,
            mode: args.mode ?? 'multipart',
          },
        });

        const postResolved = await validateUploadTarget();

        deps.onMetric?.('apiCall');
        return deps.getHttpClient().executeUploadStream({
          conn: liveConn,
          method: /** @type {'POST' | 'PUT' | 'PATCH'} */ (method),
          path: reqPath,
          query: /** @type {Record<string, string | number | boolean> | undefined} */ (args.query),
          headers: /** @type {Record<string, string> | undefined} */ (args.headers),
          canonicalPath: postResolved.absPath,
          filename: typeof args.filename === 'string' ? args.filename : undefined,
          mode: args.mode === 'binary' ? 'binary' : 'multipart',
          fieldName: typeof args.field_name === 'string' ? args.field_name : undefined,
          contentType: typeof args.content_type === 'string' ? args.content_type : undefined,
          extraFields: /** @type {Record<string, string> | undefined} */ (args.extra_fields),
          maxUploadBytes: typeof args.max_upload_bytes === 'number' ? args.max_upload_bytes : undefined,
          timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
          signal: ctx?.signal,
        });
      },
    },

    // 31. connection_download_file
    {
      name: 'connection_download_file',
      title: 'Stream File Download from Connection',
      category: 'write',
      requiredScope: 'connector:read',
      readOnlyAllowed: false,
      description:
        'Stream an API response directly into a mounted Local Folder path via atomic .part rename, returning metadata and SHA-256 only. Requires both connector:read and folder:write scopes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: z
        .object({
          connection_id: z.string().regex(CONNECTOR_SLUG_RE),
          method: z.enum(['GET', 'POST']).default('GET'),
          path: z.string().min(1).max(2048),
          query: QuerySchema,
          headers: HeadersSchema,
          mount: z.string().min(1).max(120).optional(),
          file_path: z.string().min(1).max(1024),
          overwrite: z.boolean().default(false),
          max_download_bytes: z
            .number()
            .int()
            .min(1)
            .max(500 * 1024 * 1024)
            .optional(),
          timeout_ms: z.number().int().min(1_000).max(300_000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        assertDualScopes(ctx, ['connector:read', 'folder:write'], 'connection_download_file');
        if (deps.getReadOnly()) {
          throw new Error('Read-Only Mode is active. connection_download_file is blocked.');
        }
        const resolver = deps.getFolderMountResolver?.();
        if (!resolver) {
          throw new Error('Local Folder mount bridge is not available.');
        }
        const conn = getVisibleConn(String(args.connection_id), ctx);
        if (conn.kind === 'webhook') {
          throw new Error(`Connection "${conn.id}" is a webhook connection and does not support file downloads.`);
        }

        const validateDownloadTarget = async () => {
          if (deps.getReadOnly()) {
            throw new Error('Read-Only Mode is active. connection_download_file is blocked.');
          }
          if (resolver.isFolderReadOnly?.()) {
            throw new Error('Local Folder Read-Only Mode is active. connection_download_file is blocked.');
          }
          const fresh = await resolver.resolvePath({
            mount: typeof args.mount === 'string' ? args.mount : undefined,
            path: String(args.file_path),
            mustExist: false,
          });
          if (!isRemoteAllowed(fresh.mount, ctx)) {
            throw new Error(`Mount "${fresh.mount.name}" is not available to remote clients.`);
          }
          if (fresh.mount.readOnly) {
            throw new Error(`Mount "${fresh.mount.name}" is read-only. connection_download_file is blocked.`);
          }
          const secretCheck = checkSecretGuard(fresh.relPath, {
            isWrite: true,
            enabled: resolver.isSecretGuardEnabled ? resolver.isSecretGuardEnabled() : true,
          });
          if (secretCheck.blocked) {
            throw new Error(secretCheck.reason || `Secret Guard blocked writing "${fresh.relPath}".`);
          }
          return fresh;
        };

        const resolved = await validateDownloadTarget();

        const method = String(args.method || 'GET').toUpperCase();
        const reqPath = String(args.path);
        const { liveConn } = await enforcePolicyAndApproval({
          conn,
          toolName: 'connection_download_file',
          method,
          path: reqPath,
          ctx,
          summaryExtra: {
            mount: resolved.mount.name,
            filePath: resolved.relPath,
            overwrite: Boolean(args.overwrite),
          },
        });

        const postResolved = await validateDownloadTarget();

        deps.onMetric?.('apiCall');
        return deps.getHttpClient().executeDownloadStream({
          conn: liveConn,
          method: /** @type {'GET' | 'POST'} */ (method),
          path: reqPath,
          query: /** @type {Record<string, string | number | boolean> | undefined} */ (args.query),
          headers: /** @type {Record<string, string> | undefined} */ (args.headers),
          destPath: postResolved.absPath,
          overwrite: Boolean(args.overwrite),
          maxDownloadBytes: typeof args.max_download_bytes === 'number' ? args.max_download_bytes : undefined,
          timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
          signal: ctx?.signal,
        });
      },
    },
  ]);
}
