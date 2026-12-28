// @ts-check
/**
 * MCP tool definitions (18 tools) for `LocalConnectorService`.
 *
 * Every tool declares an explicit runtime `zodSchema`, enforces `policy.decide()`,
 * per-connection rate limits, `ApprovalQueue` scoped grants, and secret scrubbing.
 */
import { z } from 'zod';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { validateOutboundUrl } from '../shared/ssrf-guard.js';
import { CONNECTOR_SLUG_RE, maskWebhookUrl } from './connection-store.js';
import { resolveConnectionUrl } from './http-client.js';
import { decide, isWriteMethod, normalizeRequestPath } from './policy.js';
import { InboundWebhookQueue } from './inbound-webhook-queue.js';
import { parseOpenApiOperations, runBoundedWebSocket } from './openapi-ws-tools.js';
import { getConnectorPreset, listConnectorPresets } from './presets.js';

const HTTP_METHODS = /** @type {const} */ (['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']);

const HeadersSchema = z.record(z.string(), z.string()).optional();
const QuerySchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional();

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
        grant: z.enum(['authorization_code', 'client_credentials']).optional(),
        authorizeUrl: z.string().max(2048).optional(),
        tokenUrl: z.string().max(2048),
        scopes: z.array(z.string().max(120)).max(50).optional(),
        clientId: z.string().max(256).optional(),
        usePkce: z.boolean().optional(),
        tokenAuthMethod: z.enum(['client_secret_post', 'client_secret_basic']).optional(),
        extraAuthParams: z.record(z.string(), z.string()).optional(),
      })
      .strict()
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
          enabledOnly: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        let items = deps
          .getStore()
          .listPublic()
          .filter((c) => isRemoteAllowed(c, ctx));
        if (args.kind) items = items.filter((c) => c.kind === args.kind);
        if (args.enabledOnly) items = items.filter((c) => c.enabled);
        return { count: items.length, connections: items };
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
        return { connection: pub };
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
          presetId: z.string().max(64).optional(),
          kind: z.enum(['rest', 'graphql']).optional(),
          baseUrl: z.string().min(1).max(2048).optional(),
          auth: AuthInputSchema,
          defaultHeaders: HeadersSchema,
          pathAllowlist: z.array(z.string().max(256)).max(100).optional(),
          readOnly: z.boolean().optional(),
          requireApproval: z.enum(['off', 'writes', 'always']).optional(),
          rateLimitPerMin: z.number().int().min(1).max(600).optional(),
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
          presetId: args.presetId ?? 'custom',
          baseUrl: args.baseUrl ?? '',
        });
        if (store.get(String(args.id))) {
          throw new Error(
            `Connection "${args.id}" was created while awaiting approval. Use connection_update to modify it.`
          );
        }
        const saved = await store.upsert(args, { allowSecrets: false });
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
          baseUrl: z.string().min(1).max(2048).optional(),
          auth: AuthInputSchema,
          defaultHeaders: HeadersSchema,
          pathAllowlist: z.array(z.string().max(256)).max(100).optional(),
          readOnly: z.boolean().optional(),
          requireApproval: z.enum(['off', 'writes', 'always']).optional(),
          rateLimitPerMin: z.number().int().min(1).max(600).optional(),
          enabled: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        const existing = getVisibleConn(String(args.id), ctx);
        const fields = Object.keys(args).filter((k) => k !== 'id');
        /** @type {Record<string, { from: unknown, to: unknown }>} */
        const changes = {};
        for (const field of fields) {
          const prevVal = /** @type {Record<string, unknown>} */ (existing)[field];
          const nextVal = /** @type {Record<string, unknown>} */ (args)[field];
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
          ...args,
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
          webhookUrl: z.string().url().max(2048),
          presetId: z.string().max(64).optional(),
          webhookTemplateType: z.enum(['ntfy', 'discord', 'telegram', 'generic']).optional(),
          requireApproval: z.enum(['off', 'writes', 'always']).optional(),
          rateLimitPerMin: z.number().int().min(1).max(600).optional(),
          enabled: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const store = deps.getStore();
        if (store.get(String(args.id))) {
          throw new Error(`Connection "${args.id}" already exists.`);
        }
        const webhookUrl = String(args.webhookUrl).trim();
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
            presetId: args.presetId ?? 'generic-webhook',
            kind: 'webhook',
            baseUrl: '',
            webhookTemplateType: args.webhookTemplateType ?? 'generic',
            auth: { type: 'none' },
            requireApproval: args.requireApproval ?? 'writes',
            rateLimitPerMin: args.rateLimitPerMin,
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
          connectionId: z.string().regex(CONNECTOR_SLUG_RE),
          method: z.enum(HTTP_METHODS).default('GET'),
          path: z.string().min(1).max(2048),
          query: QuerySchema,
          headers: HeadersSchema,
          body: z.unknown().optional(),
          timeoutMs: z.number().int().min(500).max(120_000).optional(),
          maxResponseBytes: z
            .number()
            .int()
            .min(1024)
            .max(10 * 1024 * 1024)
            .optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
        if (conn.kind === 'webhook') {
          throw new Error(`Connection "${conn.id}" is a webhook connection; use connection_webhook_send instead.`);
        }
        const method = String(args.method || 'GET').toUpperCase();
        const reqPath = String(args.path);
        const headersObj = /** @type {Record<string, string> | undefined} */ (args.headers);
        const contentType =
          headersObj && Object.entries(headersObj).find(([k]) => k.toLowerCase() === 'content-type')?.[1];

        await enforcePolicyAndApproval({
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
          conn,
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
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
          ...(typeof args.maxResponseBytes === 'number' ? { maxBytes: args.maxResponseBytes } : {}),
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
          connectionId: z.string().regex(CONNECTOR_SLUG_RE),
          path: z.string().min(1).max(256).optional(),
          query: z.string().min(1).max(65_536),
          variables: z.record(z.string(), z.unknown()).optional(),
          operationName: z.string().max(120).optional(),
          headers: HeadersSchema,
          timeoutMs: z.number().int().min(500).max(120_000).optional(),
          maxResponseBytes: z
            .number()
            .int()
            .min(1024)
            .max(10 * 1024 * 1024)
            .optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
        if (conn.kind === 'webhook') {
          throw new Error(`Connection "${conn.id}" is not an API connection.`);
        }
        const gqlPath = typeof args.path === 'string' && args.path ? args.path : '/graphql';
        const payload = {
          query: String(args.query),
          ...(args.variables ? { variables: args.variables } : {}),
          ...(args.operationName ? { operationName: String(args.operationName) } : {}),
        };

        await enforcePolicyAndApproval({
          conn,
          toolName: 'connection_graphql',
          method: 'POST',
          path: gqlPath,
          body: payload,
          contentType: 'application/json',
          forceGraphql: true,
          ctx,
          summaryExtra: args.operationName ? { operationName: args.operationName } : undefined,
        });

        deps.onMetric?.('apiCall');
        return deps.getHttpClient().executeRequest({
          conn,
          method: 'POST',
          path: gqlPath,
          headers: /** @type {Record<string, string> | undefined} */ (args.headers),
          json: payload,
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
          ...(typeof args.maxResponseBytes === 'number' ? { maxBytes: args.maxResponseBytes } : {}),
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
          connectionId: z.string().regex(CONNECTOR_SLUG_RE),
          path: z.string().min(1).max(2048),
          query: QuerySchema,
          headers: HeadersSchema,
          maxPages: z.number().int().min(1).max(20).default(5),
          nextMode: z.enum(['link_header', 'json_cursor', 'json_next_url']).default('link_header'),
          cursorField: z.string().max(120).optional(),
          cursorParam: z.string().max(120).optional(),
          nextUrlField: z.string().max(120).optional(),
          maxTotalBytes: z
            .number()
            .int()
            .min(1024)
            .max(4 * 1024 * 1024)
            .optional(),
          timeoutMs: z.number().int().min(500).max(120_000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
        if (conn.kind === 'webhook') throw new Error(`Connection "${conn.id}" is not an API connection.`);

        const settings = deps.getSettings();
        const maxPages = Math.max(1, Math.min(20, Number(args.maxPages ?? 5)));
        const aggregateCap = Math.min(
          4 * 1024 * 1024,
          typeof args.maxTotalBytes === 'number' ? args.maxTotalBytes : Math.max(settings.maxResponseBytes, 512 * 1024)
        );
        const baseOrigin = new URL(conn.baseUrl).origin;

        /** @type {Array<{ page: number, status: number, ok: boolean, bytes: number, body: unknown }>} */
        const pages = [];
        let totalBytes = 0;
        let truncatedByCap = false;
        let currentPath = String(args.path);
        /** @type {Record<string, string | number | boolean> | undefined} */
        let currentQuery = args.query
          ? { .../** @type {Record<string, string | number | boolean>} */ (args.query) }
          : undefined;

        for (let page = 1; page <= maxPages; page += 1) {
          if (ctx?.signal?.aborted) throw new Error('Request cancelled.');
          const remainingBytes = aggregateCap - totalBytes;
          if (remainingBytes <= 0) {
            truncatedByCap = true;
            break;
          }

          await enforcePolicyAndApproval({
            conn,
            toolName: 'connection_paginate',
            method: 'GET',
            path: currentPath,
            ctx,
          });

          deps.onMetric?.('apiCall');
          let res;
          try {
            res = await deps.getHttpClient().executeRequest({
              conn,
              method: 'GET',
              path: currentPath,
              query: currentQuery,
              headers: /** @type {Record<string, string> | undefined} */ (args.headers),
              maxBytes: remainingBytes,
              ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
              signal: ctx?.signal,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/Response (?:body )?exceeded/i.test(msg)) {
              truncatedByCap = true;
              break;
            }
            throw err;
          }

          totalBytes += res.bytes;
          pages.push({ page, status: res.status, ok: res.ok, bytes: res.bytes, body: res.body });
          if (!res.ok || page >= maxPages) break;
          if (totalBytes >= aggregateCap) {
            truncatedByCap = true;
            break;
          }

          const mode = String(args.nextMode || 'link_header');
          if (mode === 'link_header') {
            const nextRaw = parseNextLinkHeader(res.headers.link);
            if (!nextRaw) break;
            const nextUrl = new URL(nextRaw, resolveConnectionUrl(conn.baseUrl, currentPath, currentQuery));
            if (nextUrl.origin !== baseOrigin) {
              throw new Error(
                `Pagination next link origin "${nextUrl.origin}" does not match connection origin "${baseOrigin}".`
              );
            }
            const basePathClean = new URL(conn.baseUrl).pathname.replace(/\/+$/, '');
            const relPathname =
              basePathClean && basePathClean !== '/' && nextUrl.pathname.startsWith(basePathClean)
                ? nextUrl.pathname.slice(basePathClean.length) || '/'
                : nextUrl.pathname;
            currentPath = `${relPathname}${nextUrl.search}`;
            currentQuery = undefined;
          } else if (mode === 'json_next_url') {
            const field = typeof args.nextUrlField === 'string' && args.nextUrlField ? args.nextUrlField : 'next';
            const nextRaw = getNestedField(res.body, field);
            if (typeof nextRaw !== 'string' || !nextRaw.trim()) break;
            const nextUrl = new URL(nextRaw.trim(), conn.baseUrl);
            if (nextUrl.origin !== baseOrigin) {
              throw new Error(
                `Pagination next URL origin "${nextUrl.origin}" does not match connection origin "${baseOrigin}".`
              );
            }
            const basePathClean = new URL(conn.baseUrl).pathname.replace(/\/+$/, '');
            const relPathname =
              basePathClean && basePathClean !== '/' && nextUrl.pathname.startsWith(basePathClean)
                ? nextUrl.pathname.slice(basePathClean.length) || '/'
                : nextUrl.pathname;
            currentPath = `${relPathname}${nextUrl.search}`;
            currentQuery = undefined;
          } else {
            const cursorField =
              typeof args.cursorField === 'string' && args.cursorField ? args.cursorField : 'next_cursor';
            const cursorParam = typeof args.cursorParam === 'string' && args.cursorParam ? args.cursorParam : 'cursor';
            const nextCursor = getNestedField(res.body, cursorField);
            if (nextCursor === undefined || nextCursor === null || String(nextCursor) === '') break;
            currentQuery = { ...(currentQuery ?? {}), [cursorParam]: String(nextCursor) };
          }
        }

        return {
          connectionId: conn.id,
          pageCount: pages.length,
          totalBytes,
          truncated: truncatedByCap,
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
                })
                .strict()
            )
            .min(1)
            .max(20),
          concurrency: z.number().int().min(1).max(4).default(4),
          stopOnError: z.boolean().default(false),
          maxTotalBytes: z
            .number()
            .int()
            .min(1024)
            .max(4 * 1024 * 1024)
            .optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const calls = /** @type {Array<Record<string, unknown>>} */ (args.calls);
        const concurrency = Math.max(1, Math.min(4, Number(args.concurrency ?? 4)));
        const stopOnError = Boolean(args.stopOnError);
        const settings = deps.getSettings();
        const aggregateCap = Math.min(
          4 * 1024 * 1024,
          typeof args.maxTotalBytes === 'number'
            ? args.maxTotalBytes
            : Math.max(settings.maxResponseBytes * 2, 1024 * 1024)
        );

        /** @type {Array<Record<string, unknown>>} */
        const results = new Array(calls.length);
        let nextIndex = 0;
        let totalBytes = 0;
        let halted = false;

        const worker = async () => {
          while (!halted) {
            if (ctx?.signal?.aborted) {
              halted = true;
              return;
            }
            const idx = nextIndex;
            if (idx >= calls.length) return;
            nextIndex += 1;

            const item = calls[idx];
            const connId = String(item.connectionId);
            const method = String(item.method || 'GET').toUpperCase();
            const reqPath = String(item.path);

            try {
              const remainingBytes = aggregateCap - totalBytes;
              if (remainingBytes <= 0) {
                results[idx] = {
                  index: idx,
                  connectionId: connId,
                  ok: false,
                  error: 'Aggregate batch byte cap reached.',
                };
                halted = true;
                continue;
              }
              const conn = getVisibleConn(connId, ctx);
              if (conn.kind === 'webhook')
                throw new Error(`Connection "${connId}" is a webhook connection, not an API connection.`);
              const headersObj = /** @type {Record<string, string> | undefined} */ (item.headers);
              const contentType =
                headersObj && Object.entries(headersObj).find(([k]) => k.toLowerCase() === 'content-type')?.[1];

              await enforcePolicyAndApproval({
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
                conn,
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
                maxBytes: Math.max(1, aggregateCap - totalBytes),
                ...(typeof item.timeoutMs === 'number'
                  ? { timeoutMs: item.timeoutMs }
                  : typeof args.timeoutMs === 'number'
                    ? { timeoutMs: args.timeoutMs }
                    : {}),
                signal: ctx?.signal,
              });
              totalBytes += res.bytes;
              results[idx] = { index: idx, connectionId: connId, ...res };
              if (!res.ok && stopOnError) halted = true;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              results[idx] = { index: idx, connectionId: connId, ok: false, error: msg };
              if (stopOnError) halted = true;
            }
          }
        };

        const workers = [];
        for (let i = 0; i < Math.min(concurrency, calls.length); i += 1) {
          workers.push(worker());
        }
        await Promise.all(workers);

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
          connectionId: z.string().regex(CONNECTOR_SLUG_RE),
          mode: z.enum(['raw', 'template']).default('raw'),
          payload: z.unknown().optional(),
          event: z.string().max(120).optional(),
          title: z.string().max(256).optional(),
          summary: z.string().max(2000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
        if (conn.kind !== 'webhook') {
          throw new Error(`Connection "${conn.id}" is not a webhook connection.`);
        }

        await enforcePolicyAndApproval({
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
          conn,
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
      description: 'List dashboard-defined Saved Actions for a connection.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z.object({ connectionId: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
        const actions = Array.isArray(conn.actions) ? conn.actions : [];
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
          connectionId: z.string().regex(CONNECTOR_SLUG_RE),
          actionId: z.string().regex(CONNECTOR_SLUG_RE),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
          query: QuerySchema,
          headers: HeadersSchema,
          body: z.unknown().optional(),
          timeoutMs: z.number().int().min(500).max(120_000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
        if (conn.kind === 'webhook') throw new Error(`Connection "${conn.id}" is not an API connection.`);
        const action = (conn.actions ?? []).find((a) => a.id === args.actionId);
        if (!action) {
          throw new Error(`Saved Action "${args.actionId}" not found on connection "${conn.id}".`);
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

        await enforcePolicyAndApproval({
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
          conn,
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
      zodSchema: z.object({ connectionId: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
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
      zodSchema: z.object({ connectionId: z.string().regex(CONNECTOR_SLUG_RE) }).strict(),
      handler: async (args, ctx) => {
        const conn = getVisibleConn(String(args.connectionId), ctx);
        if (conn.auth.type !== 'oauth2') {
          throw new Error(`Connection "${conn.id}" does not use OAuth 2.0 authentication.`);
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
          connectionId: z.string().regex(CONNECTOR_SLUG_RE).optional(),
          spec: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
          url: z.string().url().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) throw new Error('Read-Only Mode is active. connection_import_openapi is blocked.');
        if (ctx?.requestApproval) {
          const dec = await ctx.requestApproval(
            'connection_import_openapi',
            String(args.url || args.connectionId || 'inline OpenAPI spec')
          );
          if (!dec.approved) throw new Error(dec.reason || 'Operator denied connection_import_openapi.');
        }
        const parsed = await parseOpenApiOperations({
          spec: /** @type {string | Record<string, unknown> | undefined} */ (args.spec),
          url: typeof args.url === 'string' ? args.url : undefined,
        });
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
          maxMessages: z.number().int().min(1).max(100).optional(),
          timeoutMs: z.number().int().min(200).max(60_000).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) throw new Error('Read-Only Mode is active. connection_ws_send is blocked.');
        if (ctx?.requestApproval) {
          const dec = await ctx.requestApproval('connection_ws_send', String(args.url));
          if (!dec.approved) throw new Error(dec.reason || 'Operator denied connection_ws_send.');
        }
        return runBoundedWebSocket({
          url: String(args.url),
          message: String(args.message),
          maxMessages: args.maxMessages !== undefined ? Number(args.maxMessages) : 1,
          timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : 5_000,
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
          maxMessages: z.number().int().min(1).max(100).optional(),
          timeoutMs: z.number().int().min(200).max(60_000).optional(),
        })
        .strict(),
      handler: async (args) => {
        return runBoundedWebSocket({
          url: String(args.url),
          maxMessages: args.maxMessages !== undefined ? Number(args.maxMessages) : 10,
          timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : 5_000,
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
      description: 'List recent HMAC-verified inbound webhook events from the bounded connector ring buffer.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: z
        .object({
          connectionId: z.string().regex(CONNECTOR_SLUG_RE).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .strict(),
      handler: async (args) => {
        const events = webhookQueue.list({
          connectionId: typeof args.connectionId === 'string' ? args.connectionId : undefined,
          limit: args.limit !== undefined ? Number(args.limit) : 50,
        });
        return { count: events.length, events };
      },
    },
  ]);
}
