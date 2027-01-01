// @ts-check
import crypto from 'node:crypto';
import { classifyPolicyError } from './approval-guard.js';
import { formatAuditArgs } from './audit-log.js';
import { PayloadTooLargeError, readBoundedBody, sendJson } from './http-utils.js';
import { generateOpenApiSpec } from './openapi-generator.js';
import { extractClientIp } from './rate-limiter.js';
import { normalizeCallerFlags } from './remote-exposure.js';

const MAX_REST_BODY_BYTES = 1024 * 1024; // 1 MB
const OPENAPI_ROUTE_RE = /^\/([a-z0-9-]+)\/openapi\.json(?:\/([^/]+))?\/?$/;
const CALL_ROUTE_RE = /^\/([a-z0-9-]+)\/call(?:\/([A-Za-z0-9_.-]+))?\/?$/;

/**
 * Reads and parses a JSON object request body up to `MAX_REST_BODY_BYTES`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
async function readRestJsonBody(req) {
  const raw = (
    await readBoundedBody(req, MAX_REST_BODY_BYTES, {
      tooLargeMessage: 'Request body exceeds 1 MB limit.',
    })
  ).trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('JSON request body must be an object.');
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
    throw err;
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Maps an MCP tool error message or JSON-RPC error to an HTTP status code.
 *
 * @param {string} msg
 * @param {number} [rpcCode]
 * @returns {{ statusCode: number, outcome: 'policy_blocked' | 'approval_denied' | 'error' }}
 */
function classifyToolError(msg, rpcCode) {
  if (/approval.*timed out|timed out waiting for approval/i.test(msg)) {
    return { statusCode: 504, outcome: 'approval_denied' };
  }
  if (/approval.*denied|denied by operator/i.test(msg)) {
    return { statusCode: 403, outcome: 'approval_denied' };
  }
  if (
    /disabled|read-only|insufficient scope|secret guard|blocked|not allowed|forbidden|permission/i.test(msg) ||
    rpcCode === -32001
  ) {
    return { statusCode: 403, outcome: 'policy_blocked' };
  }
  if (/unknown tool|not found/i.test(msg) || rpcCode === -32601) {
    return { statusCode: 404, outcome: 'error' };
  }
  if (/invalid|validation|required|schema/i.test(msg) || rpcCode === -32602) {
    return { statusCode: 400, outcome: 'error' };
  }
  return { statusCode: 400, outcome: 'error' };
}

/**
 * @typedef {Object} RestRouterOptions
 * @property {import('./service-plugin.js').ServiceRegistry} registry
 * @property {import('./unified-mcp.js').UnifiedMcpGateway} unifiedMcp
 * @property {import('./audit-log.js').AuditLog | null} [auditLog]
 * @property {() => boolean} isPaused
 * @property {(serviceId: string) => boolean} isOpenApiEnabled
 * @property {() => string | null} getPublicBaseUrl
 * @property {() => number} getProxyPort
 * @property {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, pathname: string, cleanSubPath: string, rawPathToken: string | null, target: { serviceId: string | null, plugins: import('./service-plugin.js').McpServicePlugin[] }) => { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, allowedServices?: string[] | null, toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean, pathToken?: string, isLocalhost?: boolean, isRemoteClient?: boolean } | null} authenticate
 * @property {() => string[]} getRedactSecrets
 * @property {() => void} [onActivity]
 */

/**
 * Handles OpenAPI 3.1 schema generation (`GET /<svc>/openapi.json`) and
 * REST tool invocation (`POST /<svc>/call`, `POST /<svc>/call/<toolName>`)
 * with full auth, policy, ApprovalQueue, and audit parity.
 */
export class RestRouter {
  /**
   * @param {RestRouterOptions} options
   */
  constructor(options) {
    this._registry = options.registry;
    this._unifiedMcp = options.unifiedMcp;
    this._auditLog = options.auditLog ?? null;
    this._isPaused = options.isPaused;
    this._isOpenApiEnabled = options.isOpenApiEnabled;
    this._getPublicBaseUrl = options.getPublicBaseUrl;
    this._getProxyPort = options.getProxyPort;
    this._authenticate = options.authenticate;
    this._getRedactSecrets = options.getRedactSecrets;
    this._onActivity = options.onActivity ?? null;
  }

  /**
   * Attempts to handle a gateway HTTP request as an OpenAPI/REST route.
   * Returns `true` if the route matched (and a response was sent), or `false` otherwise.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @returns {Promise<boolean>}
   */
  async handleRequest(req, res, url) {
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const openApiMatch = OPENAPI_ROUTE_RE.exec(pathname);
    if (openApiMatch) {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed. Use GET.' });
        return true;
      }
      await this._handleOpenApiSpec(req, res, pathname, openApiMatch[1], openApiMatch[2] ?? null);
      return true;
    }

    const callMatch = CALL_ROUTE_RE.exec(pathname);
    if (callMatch) {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed. Use POST.' });
        return true;
      }
      await this._handleToolCall(req, res, pathname, callMatch[1], callMatch[2] ?? null);
      return true;
    }

    return false;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} pathname
   * @param {string} serviceId
   * @param {string | null} rawPathToken
   */
  async _handleOpenApiSpec(req, res, pathname, serviceId, rawPathToken) {
    const plugin = this._registry.get(serviceId);
    if (!plugin || !this._isOpenApiEnabled(serviceId)) {
      sendJson(res, 404, { error: `OpenAPI is not enabled for service "${serviceId}".` });
      return;
    }

    const auth = this._authenticate(req, res, pathname, `/${serviceId}/openapi.json`, rawPathToken, {
      serviceId,
      plugins: [plugin],
    });
    if (!auth) return;

    const status = plugin.getStatus();
    if (!status.enabled || status.state === 'stopped') {
      sendJson(res, 503, { error: `Service "${serviceId}" is not running.` });
      return;
    }

    const svcAuthContext = {
      method: auth.method,
      scopes: plugin.scopes.filter((s) => auth.scopes.includes(s)),
      keyId: auth.keyId,
      clientId: auth.clientId,
      allowedServices: auth.allowedServices ?? null,
      pathToken: auth.pathToken,
      ...normalizeCallerFlags(auth),
    };

    const tools = await this._listServiceTools(plugin, svcAuthContext, extractClientIp(req));
    const serverUrl = this._getPublicBaseUrl() || `http://127.0.0.1:${this._getProxyPort()}`;
    const readOnly = Boolean(status.details?.readOnly);

    const spec = generateOpenApiSpec({
      serviceId: plugin.id,
      serviceName: plugin.name,
      serverUrl,
      tools,
      readOnly,
      isToolAllowed: (tool) => this._unifiedMcp._isToolAllowedByProfile(tool.name, tool.name, plugin.id, auth, tool),
    });

    sendJson(res, 200, spec);
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} pathname
   * @param {string} serviceId
   * @param {string | null} pathToolName
   */
  async _handleToolCall(req, res, pathname, serviceId, pathToolName) {
    const startedAt = Date.now();
    const plugin = this._registry.get(serviceId);
    if (!plugin || !this._isOpenApiEnabled(serviceId)) {
      sendJson(res, 404, { error: `OpenAPI REST actions are not enabled for service "${serviceId}".` });
      return;
    }

    const auth = this._authenticate(req, res, pathname, `/${serviceId}/call`, null, {
      serviceId,
      plugins: [plugin],
    });
    if (!auth) return;

    if (this._isPaused()) {
      this._recordRestAudit(
        req,
        pathname,
        '',
        {},
        503,
        Date.now() - startedAt,
        'paused',
        'Server is paused by operator.'
      );
      sendJson(res, 503, {
        error: 'Server is paused by operator.',
        remediation_hint: 'Resume the server from the local-mcp dashboard (127.0.0.1:8933) or CLI.',
      });
      return;
    }

    const status = plugin.getStatus();
    if (!status.enabled || status.state === 'stopped' || status.state === 'paused') {
      sendJson(res, 503, {
        error: `Service "${serviceId}" is currently ${status.state}.`,
        remediation_hint: `Start or enable "${serviceId}" in the local-mcp dashboard.`,
      });
      return;
    }

    /** @type {Record<string, unknown>} */
    let body;
    try {
      body = await readRestJsonBody(req);
    } catch (err) {
      const statusCode =
        err instanceof PayloadTooLargeError ? 413 : (/** @type {{ statusCode?: number }} */ (err)?.statusCode ?? 400);
      sendJson(res, statusCode, { error: err instanceof Error ? err.message : 'Invalid JSON body.' });
      return;
    }

    let toolName = '';
    if (pathToolName) {
      try {
        toolName = decodeURIComponent(pathToolName);
      } catch {
        sendJson(res, 400, { error: 'Malformed tool name encoding.' });
        return;
      }
    } else if (typeof body.tool === 'string') {
      toolName = body.tool.trim();
    }
    if (!toolName) {
      sendJson(res, 400, { error: 'Missing tool name. Use POST /<svc>/call/<toolName> or { "tool": "..." }.' });
      return;
    }

    /** @type {Record<string, unknown>} */
    let toolArgs;
    if (pathToolName) {
      toolArgs = body;
    } else {
      if (
        body.arguments !== undefined &&
        (typeof body.arguments !== 'object' || body.arguments === null || Array.isArray(body.arguments))
      ) {
        sendJson(res, 400, { error: '"arguments" must be a JSON object.' });
        return;
      }
      toolArgs = /** @type {Record<string, unknown>} */ (body.arguments ?? {});
    }

    const svcAuthContext = {
      method: auth.method,
      scopes: plugin.scopes.filter((s) => auth.scopes.includes(s)),
      keyId: auth.keyId,
      clientId: auth.clientId,
      allowedServices: auth.allowedServices ?? null,
      pathToken: auth.pathToken,
      ...normalizeCallerFlags(auth),
    };

    const clientIp = extractClientIp(req);
    let matchedTool;
    if (auth.toolProfile === 'readonly') {
      const tools = await this._listServiceTools(plugin, svcAuthContext, clientIp);
      matchedTool = tools.find((t) => t.name === toolName);
    }

    if (!this._unifiedMcp._isToolAllowedByProfile(toolName, toolName, plugin.id, auth, matchedTool)) {
      this._recordRestAudit(
        req,
        pathname,
        toolName,
        toolArgs,
        403,
        Date.now() - startedAt,
        'policy_blocked',
        'Tool excluded by Keyring toolProfile or allowedTools'
      );
      sendJson(res, 403, {
        error: `Tool "${toolName}" is not permitted by your API key profile.`,
        code: 'TOOL_PROFILE_DENIED',
        remediation_hint: 'Update the API key toolProfile in the Master Keyring to permit this tool.',
      });
      return;
    }

    if (this._onActivity) this._onActivity();

    const reply = await this._unifiedMcp._invokePluginRpc(
      plugin,
      {
        jsonrpc: '2.0',
        id: `rest-${crypto.randomUUID()}`,
        method: 'tools/call',
        params: { name: toolName, arguments: toolArgs },
      },
      svcAuthContext,
      clientIp,
      'POST',
      pathname,
      { sessionKey: `rest:${auth.keyId ?? auth.clientId ?? 'anon'}` }
    );

    const durationMs = Date.now() - startedAt;
    if (!reply) {
      this._recordRestAudit(req, pathname, toolName, toolArgs, 502, durationMs, 'error', 'Empty response from service');
      sendJson(res, 502, { error: 'Empty response from MCP service.' });
      return;
    }

    if (reply.error) {
      const rpcErr = /** @type {{ code?: number, message?: string }} */ (reply.error);
      const msg = String(rpcErr.message ?? 'Tool execution failed');
      const { statusCode, outcome } = classifyToolError(msg, rpcErr.code);
      const classified = classifyPolicyError({ message: msg, code: rpcErr.code });
      this._recordRestAudit(req, pathname, toolName, toolArgs, statusCode, durationMs, outcome, msg);
      sendJson(res, statusCode, {
        ok: false,
        tool: toolName,
        error: msg,
        ...(classified.remediationHint ? { remediation_hint: classified.remediationHint } : {}),
      });
      return;
    }

    const result =
      /** @type {{ isError?: boolean, content?: Array<{ type?: string, text?: string }>, structuredContent?: { remediation_hint?: string } } | undefined} */ (
        reply.result
      );
    if (result?.isError) {
      const firstText = Array.isArray(result.content)
        ? result.content
            .map((c) => c?.text || '')
            .filter(Boolean)
            .join('\n')
        : 'Tool execution failed';
      const { statusCode, outcome } = classifyToolError(firstText);
      const remediationHint =
        result.structuredContent?.remediation_hint ?? classifyPolicyError(firstText).remediationHint;
      this._recordRestAudit(req, pathname, toolName, toolArgs, statusCode, durationMs, outcome, firstText);
      sendJson(res, statusCode, {
        ok: false,
        tool: toolName,
        error: firstText,
        ...(remediationHint ? { remediation_hint: remediationHint } : {}),
        result,
      });
      return;
    }

    this._recordRestAudit(req, pathname, toolName, toolArgs, 200, durationMs, 'allowed', null);
    sendJson(res, 200, { ok: true, tool: toolName, result: result ?? {} });
  }

  /**
   * @param {import('./service-plugin.js').McpServicePlugin} plugin
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }} svcAuthContext
   * @param {string} [clientIp]
   * @returns {Promise<import('./openapi-generator.js').McpToolDefinition[]>}
   */
  async _listServiceTools(plugin, svcAuthContext, clientIp = '127.0.0.1') {
    /** @type {import('./openapi-generator.js').McpToolDefinition[]} */
    const tools = [];
    /** @type {string | undefined} */
    let cursor;
    for (let page = 0; page < 10; page += 1) {
      const reply = await this._unifiedMcp._invokePluginRpc(
        plugin,
        {
          jsonrpc: '2.0',
          id: `openapi-${plugin.id}-${page}`,
          method: 'tools/list',
          params: cursor ? { cursor } : {},
        },
        svcAuthContext,
        clientIp,
        'GET',
        `/${plugin.id}/openapi.json`,
        {}
      );
      const result = /** @type {{ tools?: Array<Record<string, unknown>>, nextCursor?: string } | undefined} */ (
        reply?.result
      );
      if (Array.isArray(result?.tools)) {
        for (const t of result.tools) {
          tools.push({
            name: String(t.name || ''),
            description: typeof t.description === 'string' ? t.description : '',
            inputSchema: /** @type {Record<string, unknown> | undefined} */ (t.inputSchema),
            ...(t.readOnlyAllowed === true ? { readOnlyAllowed: true } : {}),
            annotations:
              /** @type {{ readOnlyHint?: boolean, destructiveHint?: boolean, idempotentHint?: boolean, openWorldHint?: boolean } | undefined} */ (
                t.annotations
              ),
          });
        }
      }
      if (!result?.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {string} pathname
   * @param {string} toolName
   * @param {Record<string, unknown>} toolArgs
   * @param {number} statusCode
   * @param {number} durationMs
   * @param {'allowed' | 'policy_blocked' | 'approval_denied' | 'paused' | 'error'} outcome
   * @param {string | null} note
   */
  _recordRestAudit(req, pathname, toolName, toolArgs, statusCode, durationMs, outcome, note) {
    const secrets = this._getRedactSecrets();
    const serviceMatch = /^\/([a-z0-9-]+)\//.exec(pathname);
    const plugin = serviceMatch ? this._registry.get(serviceMatch[1]) : null;
    const maybeSanitizer =
      /** @type {{ sanitizeAuditArgs?: (name: string, args: Record<string, unknown>) => Record<string, unknown> } | null} */ (
        /** @type {unknown} */ (plugin)
      );
    const sanitizedArgs =
      typeof maybeSanitizer?.sanitizeAuditArgs === 'function'
        ? maybeSanitizer.sanitizeAuditArgs(toolName, toolArgs)
        : toolArgs;
    const formattedArgs = formatAuditArgs(sanitizedArgs, secrets);
    this._auditLog?.record(
      {
        clientIp: extractClientIp(req),
        httpMethod: req.method || 'POST',
        transport: 'rest',
        path: pathname,
        rpcMethod: 'tools/call',
        toolName,
        argsSummary: formattedArgs.argsSummary,
        argsPayload: formattedArgs.argsPayload,
        statusCode,
        durationMs,
        outcome,
        note,
      },
      secrets
    );
  }
}
