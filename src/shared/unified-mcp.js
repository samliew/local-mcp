// @ts-check
import { fuzzySearchItems } from './fuzzy-search.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { McpServiceBase, negotiateProtocolVersion } from './mcp-service-base.js';
import { paginate } from './cursor.js';
import { normalizeCallerFlags } from './remote-exposure.js';
import { buildUntrustedTrustNotice } from './untrusted-content.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONTROL_CENTER_HTML_PATH = path.join(__dirname, 'mcp-app', 'control-center.html');

export const MCP_APP_CONTROL_CENTER_URI = 'ui://local-mcp/control-center.html';

/** @type {string | null | undefined} */
let cachedControlCenterHtml;
function loadControlCenterHtml() {
  if (cachedControlCenterHtml !== undefined) return cachedControlCenterHtml;
  try {
    cachedControlCenterHtml = fs.readFileSync(CONTROL_CENTER_HTML_PATH, 'utf8');
  } catch {
    cachedControlCenterHtml = null;
  }
  return cachedControlCenterHtml;
}

const brotliDecompressAsync = promisify(zlib.brotliDecompress);
const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024;
const MAX_RESOURCE_OWNERS = 2000;
const ROUTE_CACHE_TTL_MS = 30_000;
const MAX_ROUTE_CACHE_ENTRIES = 100;
const UNIFIED_TOOLS_PAGE_SIZE = 500;
const DISCOVERY_BRIDGE_TIMEOUT_MS = 5_000;
const DISCOVERY_RPC_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
]);

const BROWSER_READ_ONLY_SAFE_TOOLS = new Set([
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_network_requests',
  'browser_network_request',
  'browser_inspect_page',
  'browser_extract',
  'browser_read_article',
  'browser_find',
  'browser_pdf_save',
  'browser_screenshot_diff',
  'browser_profile_list',
  'browser_state_list',
  'browser_state_export',
  'browser_recipe_list',
  'browser_session_list',
  'browser_open_monitor',
  'browser_app_get_state',
  'browser_app_get_screenshot',
  'browser_tab_list',
]);

const CORE_MINIMAL_TOOLS = new Set([
  'browser_navigate',
  'browser_snapshot',
  'read_file',
  'list_directory',
  'search_files',
  'terminal_list',
  'terminal_exec',
  'active_window',
]);

const MINIMAL_CODING_TOOLS = new Set([
  'read_file',
  'read_files',
  'read_slices',
  'write_file',
  'edit_file',
  'apply_patch',
  'list_directory',
  'find_files',
  'search_files',
  'git_status',
  'git_diff',
  'git_log',
  'terminal_exec',
  'terminal_list',
  'terminal_read',
  'terminal_write',
]);

const CODEX_COMPAT_TOOLS = new Set([
  'apply_patch',
  'read_file',
  'list_directory',
  'find_files',
  'search_files',
  'git_status',
  'git_diff',
  'terminal_exec',
  'terminal_write',
  'terminal_read',
  'terminal_list',
]);

const DYNAMIC_META_TOOLS = [
  {
    name: 'tools_search',
    description:
      'Search all authorized tools across enabled services by keyword when dynamic tool discovery is active.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword to filter tool names and descriptions.' },
      },
    },
  },
  {
    name: 'tools_enable',
    description: 'Activate one or more tools discovered via tools_search for the current MCP session.',
    inputSchema: {
      type: 'object',
      properties: {
        tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact tool names to enable for this session.',
        },
      },
      required: ['tools'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

/**
 * @template T
 * @param {Map<string, { expiresAt: number, value: T }>} cache
 * @param {string} key
 * @param {T} value
 */
function setBoundedRouteCache(cache, key, value) {
  const now = Date.now();
  for (const [k, entry] of cache.entries()) {
    if (entry.expiresAt <= now) cache.delete(k);
  }
  if (!cache.has(key) && cache.size >= MAX_ROUTE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { expiresAt: now + ROUTE_CACHE_TTL_MS, value });
}

/**
 * @typedef {Object} OperatorController
 * @property {() => Promise<Record<string, unknown>>} getOperatorStatus
 * @property {(id: string, approved: boolean, reason?: string, grantOptions?: import('./approval-queue.js').GrantOptions) => Promise<{ found: boolean, status?: Record<string, unknown> }>} decideApproval
 * @property {(grantId: string) => Promise<{ found: boolean }>} [revokeApprovalGrant]
 * @property {(reason?: string) => Promise<{ revoked: number }>} [revokeAllApprovalGrants]
 * @property {(patch: Record<string, unknown>) => Promise<Record<string, unknown>>} updateSettings
 * @property {(serviceId: string, enabled: boolean) => Promise<Record<string, unknown>>} setServiceEnabled
 */

const VALID_SERVICE_IDS = [
  'browser',
  'folder',
  'terminal',
  'desktop',
  'download',
  'connector',
  'db',
  'automation',
  'ssh',
  'agents',
];

const LOCALHOST_OPERATOR_TOOLS = [
  {
    name: 'lmcp_operator_status',
    title: 'Get Local-MCP Operator Status',
    description:
      'Inspect global settings (including readOnlyMode), per-service status/settings, and pending blocked-call approvals (same-machine localhost only).',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'lmcp_decide_approval',
    title: 'Approve or Deny Blocked Tool Call',
    description:
      'Approve or deny a pending blocked tool call across any local-mcp service (same-machine localhost only).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Pending approval request ID from lmcp_operator_status or browser_open_monitor.',
        },
        approved: { type: 'boolean', description: 'True to approve, false to deny.' },
        reason: { type: 'string', description: 'Optional operator decision reason.' },
        grant_duration_ms: {
          type: 'integer',
          minimum: 60000,
          maximum: 3600000,
          description:
            'Optional scoped grant duration in milliseconds (60000–3600000) when approving a grantable tool.',
        },
        grant_max_uses: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Optional maximum auto-approvals for the minted grant (1–100).',
        },
      },
      required: ['id', 'approved'],
      additionalProperties: false,
    },
  },
  {
    name: 'lmcp_revoke_approval_grant',
    title: 'Revoke Scoped Approval Grant',
    description:
      'Revoke one or all active scoped, time-boxed approval grants across local-mcp services (same-machine localhost only).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Grant ID to revoke (omit when all=true).' },
        all: { type: 'boolean', description: 'Set true to revoke all active approval grants.' },
        reason: { type: 'string', description: 'Optional revocation reason.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lmcp_update_settings',
    title: 'Update Local-MCP Settings',
    description:
      'Toggle global or per-service Read-Only Mode and update safe operational/service settings across all local-mcp services (same-machine localhost only).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        read_only_mode: { type: 'boolean', description: 'Global Read-Only Mode across all services.' },
        humanize_mode: { type: 'string', enum: ['off', 'default', 'careful'], description: 'Browser humanize mode.' },
        block_internal_urls: { type: 'boolean', description: 'Block internal/localhost/file:// URLs in browser.' },
        approval_timeout_ms: { type: 'number', description: 'Approval timeout in ms (5000-300000).' },
        service: {
          type: 'string',
          enum: VALID_SERVICE_IDS,
          description: 'Optional target service for per-service settings.',
        },
        service_read_only: { type: 'boolean', description: 'Per-service Read-Only Mode for `service`.' },
        disabled_tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Per-service disabled tool names for `service`.',
        },
        enable_open_api: { type: 'boolean', description: 'Enable OpenAPI/REST endpoints for `service`.' },
        settings_patch: {
          type: 'object',
          description: 'Optional partial settings object (global operational flags and/or `services.<id>` settings).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lmcp_set_service_enabled',
    title: 'Enable or Disable Local-MCP Service',
    description: 'Start/enable or stop/disable a local-mcp service plugin (same-machine localhost only).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', enum: VALID_SERVICE_IDS, description: 'Target service ID.' },
        enabled: { type: 'boolean', description: 'True to enable and start, false to disable and stop.' },
      },
      required: ['service', 'enabled'],
      additionalProperties: false,
    },
  },
];

const CONTROL_CENTER_PANEL_TOOLS = [
  {
    name: 'lmcp_open_control_center',
    title: 'Local-MCP Control Center',
    description:
      'Open the interactive Local-MCP Control Center panel to monitor services, manage global Read-Only Mode, and approve or deny pending tool requests.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: MCP_APP_CONTROL_CENTER_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Local-MCP Control Center' },
          { type: 'global', title: 'Local-MCP Control Center' },
        ],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['services', 'approvals', 'settings'],
          description: 'Optional initial tab to open inside the Control Center (default: services).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lmcp_control_center_get_state',
    title: 'Get Control Center State',
    description: 'Internal read-only state query for the Local-MCP Control Center panel.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

const CONTROL_CENTER_PANEL_TOOL_NAMES = new Set(CONTROL_CENTER_PANEL_TOOLS.map((t) => t.name));

const LOCALHOST_OPERATOR_TOOL_NAMES = new Set(LOCALHOST_OPERATOR_TOOLS.map((t) => t.name));

const ALLOWED_GLOBAL_SETTING_KEYS = new Set([
  'readOnlyMode',
  'humanizeMode',
  'blockInternalUrls',
  'approvalTimeoutMs',
  'notifyEnabled',
  'trayEnabled',
  'autoOpenDashboard',
  'sessionRecovery',
  'autoRestartPlaywright',
  'headless',
  'browserMode',
  'browserEngine',
  'cdpEndpoint',
  'browserProfileName',
  'stealthPreset',
  'storageStateName',
  'sharedBrowserContext',
]);

const ALLOWED_SERVICE_SETTING_KEYS = new Set([
  'enabled',
  'trayEnabled',
  'readOnly',
  'enableOpenApi',
  'disabledTools',
  'allowScreenCapture',
  'allowClipboardWrite',
  'hudOverlayEnabled',
  'cornerFailsafeEnabled',
  'escapeKillSwitchEnabled',
  'blockAltF4',
  'maxInputActionsPerMinute',
  'maxImageWidth',
  'imageQuality',
  'maxSessions',
  'idleTimeoutMs',
]);

/**
 * Sanitizes an operator settings patch so localhost MCP callers can toggle Read-Only Mode,
 * per-service settings, and operational flags without touching secrets, binary paths, mounts,
 * shell/LAN permissions, or tunnel bindings.
 *
 * @param {Record<string, unknown>} raw
 * @returns {Record<string, unknown>}
 */
function sanitizeOperatorSettingsPatch(raw) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const base =
    raw.settings_patch && typeof raw.settings_patch === 'object' && !Array.isArray(raw.settings_patch)
      ? /** @type {Record<string, unknown>} */ (raw.settings_patch)
      : {};
  /** @type {Record<string, unknown>} */
  const mappedTopLevel = {};
  if (raw.read_only_mode !== undefined) mappedTopLevel.readOnlyMode = raw.read_only_mode;
  if (raw.humanize_mode !== undefined) mappedTopLevel.humanizeMode = raw.humanize_mode;
  if (raw.block_internal_urls !== undefined) mappedTopLevel.blockInternalUrls = raw.block_internal_urls;
  if (raw.approval_timeout_ms !== undefined) mappedTopLevel.approvalTimeoutMs = raw.approval_timeout_ms;
  if (raw.service !== undefined) mappedTopLevel.service = raw.service;
  if (raw.service_read_only !== undefined) mappedTopLevel.serviceReadOnly = raw.service_read_only;
  if (raw.disabled_tools !== undefined) mappedTopLevel.disabledTools = raw.disabled_tools;
  if (raw.enable_open_api !== undefined) mappedTopLevel.enableOpenApi = raw.enable_open_api;
  const merged = { ...base, ...mappedTopLevel };

  for (const key of ALLOWED_GLOBAL_SETTING_KEYS) {
    if (key in merged && merged[key] !== undefined) {
      out[key] = merged[key];
    }
  }

  /** @type {Record<string, Record<string, unknown>>} */
  const servicesOut = {};
  if (merged.services && typeof merged.services === 'object' && !Array.isArray(merged.services)) {
    for (const svcId of VALID_SERVICE_IDS) {
      const svcVal = /** @type {Record<string, unknown>} */ (merged.services)[svcId];
      if (svcVal && typeof svcVal === 'object' && !Array.isArray(svcVal)) {
        /** @type {Record<string, unknown>} */
        const cleanSvc = {};
        for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (svcVal))) {
          if (!ALLOWED_SERVICE_SETTING_KEYS.has(k) || v === undefined) continue;
          if (k === 'disabledTools') {
            if (Array.isArray(v)) cleanSvc.disabledTools = v.map(String);
          } else {
            cleanSvc[k] = v;
          }
        }
        if (Object.keys(cleanSvc).length > 0) {
          servicesOut[svcId] = cleanSvc;
        }
      }
    }
  }

  if (typeof merged.service === 'string' && VALID_SERVICE_IDS.includes(merged.service)) {
    const svcPatch = servicesOut[merged.service] ?? {};
    if (typeof merged.serviceReadOnly === 'boolean') svcPatch.readOnly = merged.serviceReadOnly;
    if (Array.isArray(merged.disabledTools)) svcPatch.disabledTools = merged.disabledTools.map(String);
    if (typeof merged.enableOpenApi === 'boolean') svcPatch.enableOpenApi = merged.enableOpenApi;
    if (Object.keys(svcPatch).length > 0) {
      servicesOut[merged.service] = svcPatch;
    }
  }

  if (Object.keys(servicesOut).length > 0) {
    out.services = servicesOut;
  }
  return out;
}

/**
 * @typedef {import('./service-plugin.js').McpServicePlugin} McpServicePlugin
 * @typedef {import('./service-plugin.js').ServiceRegistry} ServiceRegistry
 * @typedef {{
 *   method: 'oauth' | 'token',
 *   scopes: string[],
 *   keyId?: string,
 *   clientId?: string,
 *   allowedServices?: string[] | null,
 *   toolProfile?: string,
 *   allowedTools?: string[] | null,
 *   dynamicTools?: boolean,
 *   unrestrictedMasterKey?: boolean,
 *   pathToken?: string,
 *   isLocalhost?: boolean,
 *   isRemoteClient?: boolean,
 * }} UnifiedAuthContext
 */

/**
 * Decodes a buffered HTTP response body (supporting `br`, `gzip`, `deflate`)
 * and extracts the JSON-RPC message matching `expectedId` from either
 * `application/json` or `text/event-stream` (`data: ...`) responses.
 *
 * @param {Buffer} rawBuf
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {string | number | null} expectedId
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function parseBridgedMcpResponse(rawBuf, headers, expectedId) {
  const enc = String(headers['content-encoding'] || '')
    .trim()
    .toLowerCase();
  /** @type {Buffer} */
  let buf = rawBuf;
  if (buf.length > 0) {
    try {
      if (enc === 'br') {
        buf = await brotliDecompressAsync(buf, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      } else if (enc === 'gzip') {
        buf = await gunzipAsync(buf, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      } else if (enc === 'deflate') {
        buf = await inflateAsync(buf, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      }
    } catch {
      return null;
    }
  }
  const text = buf.toString('utf8').trim();
  if (!text) return null;

  const contentType = String(headers['content-type'] || '').toLowerCase();
  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    const blocks = text.split(/\r?\n\r?\n/);
    /** @type {Record<string, unknown> | null} */
    let fallback = null;
    for (const block of blocks) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n');
      try {
        const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(payload));
        if (expectedId !== null && parsed && typeof parsed === 'object' && parsed.id === expectedId) {
          return parsed;
        }
        if (expectedId === null && parsed && typeof parsed === 'object') {
          fallback = parsed;
        }
      } catch {
        // Ignore non-JSON SSE keepalive/comment frames
      }
    }
    return expectedId !== null ? null : fallback;
  }

  try {
    const parsed = /** @type {unknown} */ (JSON.parse(text));
    if (Array.isArray(parsed)) {
      return (
        /** @type {Record<string, unknown> | undefined} */ (
          parsed.find((item) => item && typeof item === 'object' && item.id === expectedId)
        ) ?? /** @type {Record<string, unknown> | null} */ (parsed[0] ?? null)
      );
    }
    return parsed && typeof parsed === 'object' ? /** @type {Record<string, unknown>} */ (parsed) : null;
  } catch {
    return null;
  }
}

/**
 * Invokes `plugin.handleMcpRequest` in-memory over a synthetic `POST /mcp`
 * stream pair so HTTP-proxied plugins (such as `LocalBrowserService`) can be
 * aggregated alongside in-process `McpServiceBase` plugins.
 *
 * @param {McpServicePlugin} plugin
 * @param {Record<string, unknown>} rpc
 * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }} authContext
 * @param {string | null} sessionId
 * @param {number} [timeoutMs]
 * @param {string} [clientIp]
 * @returns {Promise<{ statusCode: number, headers: Record<string, string | string[] | undefined>, body: Record<string, unknown> | null }>}
 */
async function callPluginViaHttpBridge(plugin, rpc, authContext, sessionId, timeoutMs = 0, clientIp = '127.0.0.1') {
  const payload = JSON.stringify(rpc);
  const reqStream = new PassThrough();
  const req = /** @type {import('node:http').IncomingMessage & PassThrough} */ (/** @type {unknown} */ (reqStream));
  req.method = 'POST';
  req.url = '/mcp';
  req.socket = /** @type {import('node:net').Socket} */ (
    /** @type {unknown} */ ({ remoteAddress: clientIp || '127.0.0.1' })
  );
  req.headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'content-length': String(Buffer.byteLength(payload)),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  };

  /** @type {Buffer[]} */
  const chunks = [];
  let statusCode = 200;
  /** @type {Record<string, string | string[] | undefined>} */
  const resHeaders = {};

  const resEmitter = new EventEmitter();
  const res = /** @type {import('node:http').ServerResponse & EventEmitter} */ (
    /** @type {unknown} */ (
      Object.assign(resEmitter, {
        statusCode: 200,
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setTimeout() {
          return this;
        },
        setHeader(/** @type {string} */ k, /** @type {string | string[]} */ v) {
          resHeaders[k.toLowerCase()] = v;
        },
        getHeader(/** @type {string} */ k) {
          return resHeaders[k.toLowerCase()];
        },
        writeHead(/** @type {number} */ code, /** @type {Record<string, string | string[]>} */ hdrs) {
          statusCode = code;
          this.statusCode = code;
          this.headersSent = true;
          if (hdrs && typeof hdrs === 'object') {
            for (const [k, v] of Object.entries(hdrs)) {
              resHeaders[k.toLowerCase()] = v;
            }
          }
          return this;
        },
        write(/** @type {Buffer | string} */ chunk) {
          if (this.destroyed || this.writableEnded) return false;
          if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
          return true;
        },
        end(/** @type {Buffer | string} */ chunk) {
          if (this.destroyed || this.writableEnded) return this;
          if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
          this.writableEnded = true;
          resEmitter.emit('finish');
          return this;
        },
      })
    )
  );

  const reqPromise = Promise.resolve(plugin.handleMcpRequest(req, res, '/mcp', authContext));
  reqStream.end(payload);
  if (timeoutMs > 0) {
    reqPromise.catch(() => {});
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    try {
      await Promise.race([
        reqPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            res.destroyed = true;
            chunks.length = 0;
            resEmitter.emit('close');
            reject(new Error(`Plugin "${plugin.id}" timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } else {
    await reqPromise;
  }

  const expectedId = rpc.id === undefined ? null : /** @type {string | number | null} */ (rpc.id);
  const body = await parseBridgedMcpResponse(Buffer.concat(chunks), resHeaders, expectedId);
  return { statusCode, headers: resHeaders, body };
}

/**
 * Unified root MCP aggregator (`/mcp`, `/sse`, `/messages`) that exposes
 * tools, resources, and prompts across all enabled and caller-authorized
 * services in {@link ServiceRegistry}.
 */
export class UnifiedMcpGateway extends McpServiceBase {
  /**
   * @param {{
   *   registry: ServiceRegistry,
   *   auditLog?: import('./audit-log.js').AuditLog | null,
   *   telemetryTracker?: import('./telemetry.js').TelemetryTracker | null,
   *   serverVersion?: string,
   *   dashboardUrl?: string,
   *   operatorController?: OperatorController,
   * }} options
   */
  constructor(options) {
    super({
      id: 'shared',
      name: 'local-mcp',
      description: 'Unified MCP gateway exposing all enabled and authorized local services.',
      routePrefix: '',
      dashboardPath: '/',
      scopes: [],
      auditLog: options.auditLog ?? null,
      version: options.serverVersion ?? '1.0.0',
      toolsPageSize: UNIFIED_TOOLS_PAGE_SIZE,
    });
    this._registry = options.registry;
    this._operatorController = options.operatorController ?? null;
    this._dashboardUrl = options.dashboardUrl ?? null;
    if (this._operatorController) {
      this.registerUiResource({
        uri: MCP_APP_CONTROL_CENTER_URI,
        name: 'Local-MCP Control Center',
        title: 'Local-MCP Control Center',
        description: 'Interactive Local-MCP Control Center for services, approvals, and global safety settings.',
        loadHtml: loadControlCenterHtml,
      });
    }
    /** @type {Map<string, string>} */
    this._bridgeSessions = new Map();
    /** @type {Map<string, Promise<string | null>>} */
    this._pendingSessions = new Map();
    /** @type {Map<string, string>} */
    this._resourceOwners = new Map();
    /** @type {Map<string, { expiresAt: number, value: Awaited<ReturnType<UnifiedMcpGateway['_collectTools']>> }>} */
    this._toolsCache = new Map();
    /** @type {Map<string, Set<string>>} */
    this._sessionEnabledTools = new Map();
    /** @type {Map<string, { expiresAt: number, value: Awaited<ReturnType<UnifiedMcpGateway['_collectPrompts']>> }>} */
    this._promptsCache = new Map();
  }

  /**
   * Returns per-session untrusted-content boundary instructions for unified `/mcp` clients.
   *
   * @override
   * @param {string} [sessionKey]
   * @returns {string}
   */
  _getServerInstructions(sessionKey) {
    return buildUntrustedTrustNotice(this._getOrCreateSessionNonce(sessionKey));
  }

  /**
   * Clears cached HTTP bridge sessions and tool/prompt routing caches.
   */
  clearBridgeSessions() {
    this._bridgeSessions.clear();
    this._pendingSessions.clear();
    this._resourceOwners.clear();
    this._toolsCache.clear();
    this._promptsCache.clear();
  }

  /**
   * @override
   */
  notifyToolsListChanged() {
    this._toolsCache.clear();
    super.notifyToolsListChanged();
  }

  /**
   * Clears cached prompt routing and notifies connected clients that prompts changed.
   */
  notifyPromptsListChanged() {
    this._promptsCache.clear();
    this._broadcast({ jsonrpc: '2.0', method: 'notifications/prompts/list_changed' });
  }

  /**
   * @override
   * @returns {Record<string, unknown>}
   */
  _getServerCapabilities() {
    return {
      tools: { listChanged: true },
      resources: { subscribe: false, listChanged: true },
      prompts: { listChanged: false },
      logging: {},
    };
  }

  /**
   * Returns all enabled, running services that the caller is authorized to access,
   * paired with each service's narrowed `authContext`.
   *
   * @param {UnifiedAuthContext} authContext
   * @returns {Array<{ plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string, isLocalhost?: boolean, isRemoteClient?: boolean } }>}
   */
  _getAuthorizedPlugins(authContext) {
    /** @type {Array<{ plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string, isLocalhost?: boolean, isRemoteClient?: boolean } }>} */
    const out = [];
    for (const plugin of this._registry.list()) {
      const status = plugin.getStatus();
      if (!status.enabled || status.state === 'stopped' || status.state === 'paused') {
        continue;
      }
      if (authContext.allowedServices && !authContext.allowedServices.includes(plugin.id)) {
        continue;
      }
      const svcScopes = plugin.scopes.filter((s) => authContext.scopes.includes(s));
      if (svcScopes.length === 0) {
        continue;
      }
      out.push({
        plugin,
        svcAuthContext: {
          method: authContext.method,
          scopes: svcScopes,
          keyId: authContext.keyId,
          clientId: authContext.clientId,
          pathToken: authContext.pathToken,
          ...normalizeCallerFlags(authContext),
          ...(authContext.toolProfile ? { toolProfile: authContext.toolProfile } : {}),
        },
      });
    }
    return out;
  }

  /**
   * Dispatches a JSON-RPC request to a target plugin, either directly in-process
   * (`McpServiceBase._dispatchRpc`) or via the HTTP bridge (`handleMcpRequest`).
   *
   * @param {McpServicePlugin} plugin
   * @param {Record<string, unknown>} rpc
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string, isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string }} svcAuthContext
   * @param {string} clientIp
   * @param {string} httpMethod
   * @param {string} rawPath
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} [rpcCtx]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async _invokePluginRpc(plugin, rpc, svcAuthContext, clientIp, httpMethod, rawPath, rpcCtx = {}) {
    const maybeBase = /** @type {{ _dispatchRpc?: Function }} */ (/** @type {unknown} */ (plugin));
    if (typeof maybeBase._dispatchRpc === 'function') {
      return /** @type {Promise<Record<string, unknown> | null>} */ (
        maybeBase._dispatchRpc(rpc, svcAuthContext, clientIp, httpMethod, rawPath, rpcCtx)
      );
    }

    const writeScope = plugin.scopes.find((s) => s.endsWith(':write'));
    const isReadOnly = writeScope ? !svcAuthContext.scopes.includes(writeScope) : false;
    const callerId = svcAuthContext.keyId ?? svcAuthContext.clientId ?? 'anon';
    const sessionCacheKey = `${plugin.id}:${callerId}:${isReadOnly ? 'ro' : 'rw'}`;

    const ensureSession = async () => {
      const existing = this._bridgeSessions.get(sessionCacheKey) ?? null;
      if (existing) return existing;
      const inflight = this._pendingSessions.get(sessionCacheKey);
      if (inflight) return inflight;
      const initPromise = (async () => {
        const initRes = await callPluginViaHttpBridge(
          plugin,
          {
            jsonrpc: '2.0',
            id: 'lmcp-init',
            method: 'initialize',
            params: {
              protocolVersion: negotiateProtocolVersion(undefined),
              capabilities: {},
              clientInfo: { name: 'local-mcp-unified', version: this.serverVersion },
            },
          },
          svcAuthContext,
          null,
          DISCOVERY_BRIDGE_TIMEOUT_MS,
          clientIp
        );
        const rawSid = initRes.headers['mcp-session-id'];
        const sid = Array.isArray(rawSid) ? rawSid[0] : (rawSid ?? null);
        if (sid) {
          this._bridgeSessions.set(sessionCacheKey, sid);
          await callPluginViaHttpBridge(
            plugin,
            { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
            svcAuthContext,
            sid,
            DISCOVERY_BRIDGE_TIMEOUT_MS,
            clientIp
          ).catch(() => {});
        }
        return sid;
      })().finally(() => {
        this._pendingSessions.delete(sessionCacheKey);
      });
      this._pendingSessions.set(sessionCacheKey, initPromise);
      return initPromise;
    };

    const bridgeTimeoutMs = DISCOVERY_RPC_METHODS.has(String(rpc.method || '')) ? DISCOVERY_BRIDGE_TIMEOUT_MS : 0;
    let sid = await ensureSession();
    let resp = await callPluginViaHttpBridge(plugin, rpc, svcAuthContext, sid, bridgeTimeoutMs, clientIp);
    const errObj = /** @type {Record<string, unknown> | undefined} */ (resp.body?.error);
    const errCode = typeof errObj?.code === 'number' ? errObj.code : null;
    const errMsg = String(errObj?.message ?? '').trim();
    const isSessionMissingHttp = resp.statusCode === 404 && Boolean(sid);
    const isTransportNotInitialized =
      rpc.method !== 'tools/call' &&
      (errCode === -32000 || errCode === -32001 || errCode === -32600) &&
      /^(?:session not found|unknown session|invalid or expired session|mcp session (?:not found|expired)|server not initialized)\b/i.test(
        errMsg
      );
    if (isSessionMissingHttp || isTransportNotInitialized) {
      this._bridgeSessions.delete(sessionCacheKey);
      sid = await ensureSession();
      resp = await callPluginViaHttpBridge(plugin, rpc, svcAuthContext, sid, bridgeTimeoutMs, clientIp);
    }
    return resp.body;
  }

  /**
   * Collects all tools across authorized plugins, disambiguating collisions
   * with `<serviceId>_<toolName>` while preserving uncollided names.
   *
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} rpcCtx
   * @returns {Promise<{ tools: Array<Record<string, unknown>>, routeMap: Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }> }>}
   */
  async _collectTools(authContext, clientIp, rpcCtx) {
    const authorized = this._getAuthorizedPlugins(authContext);
    const settled = await Promise.allSettled(
      authorized.map(async ({ plugin, svcAuthContext }) => {
        /** @type {Array<Record<string, unknown>>} */
        const collected = [];
        /** @type {string | undefined} */
        let cursor;
        for (let page = 0; page < 10; page += 1) {
          const reply = await this._invokePluginRpc(
            plugin,
            {
              jsonrpc: '2.0',
              id: `tools-${plugin.id}-${page}`,
              method: 'tools/list',
              params: cursor ? { cursor } : {},
            },
            svcAuthContext,
            clientIp,
            'POST',
            '/mcp',
            rpcCtx
          );
          const result = /** @type {{ tools?: Array<Record<string, unknown>>, nextCursor?: string } | undefined} */ (
            reply?.result
          );
          if (Array.isArray(result?.tools)) {
            collected.push(...result.tools);
          }
          if (!result?.nextCursor) break;
          cursor = result.nextCursor;
        }
        return { plugin, svcAuthContext, tools: collected };
      })
    );
    const perPlugin = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);

    /** @type {Map<string, number>} */
    const nameCounts = new Map();
    for (const entry of perPlugin) {
      for (const tool of entry.tools) {
        const name = String(tool.name || '');
        if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      }
    }

    /** @type {Array<Record<string, unknown>>} */
    const tools = [];
    /** @type {Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }>} */
    const routeMap = new Map();

    for (const entry of perPlugin) {
      for (const tool of entry.tools) {
        const originalName = String(tool.name || '');
        if (!originalName) continue;
        const collides = (nameCounts.get(originalName) ?? 0) > 1;
        const exposedName = collides ? `${entry.plugin.id}_${originalName}` : originalName;
        if (
          !this._isToolAllowedByProfile(
            exposedName,
            originalName,
            entry.plugin.id,
            authContext,
            tool,
            rpcCtx.sessionKey
          )
        ) {
          continue;
        }
        tools.push(collides ? { ...tool, name: exposedName } : tool);
        routeMap.set(exposedName, {
          plugin: entry.plugin,
          svcAuthContext: entry.svcAuthContext,
          originalName,
        });
      }
    }

    return { tools, routeMap };
  }

  /**
   * Resolves the effective tool profile for a caller/session (`auto` maps clientInfo.name per session).
   *
   * @param {UnifiedAuthContext} authContext
   * @param {string | undefined} [sessionKey]
   * @returns {string}
   */
  _resolveEffectiveProfile(authContext, sessionKey) {
    const profile = authContext.toolProfile || 'all';
    if (profile !== 'auto') return profile;
    const clientName = this.getSessionClientName(sessionKey);
    if (clientName && /codex/i.test(clientName)) {
      return 'codex_compat';
    }
    return 'all';
  }

  /**
   * Builds the cache key for `_toolsCache`, isolating resolved `auto` profiles per session.
   *
   * @param {UnifiedAuthContext} authContext
   * @param {string | undefined} [sessionKey]
   * @returns {string}
   */
  _buildToolsCacheKey(authContext, sessionKey) {
    const rawProfile = authContext.toolProfile ?? 'all';
    const effectiveProfile = this._resolveEffectiveProfile(authContext, sessionKey);
    const profileSegment =
      rawProfile === 'auto' ? `auto:${effectiveProfile}:${sessionKey ?? 'stateless'}` : effectiveProfile;
    return `${authContext.keyId ?? authContext.clientId ?? 'anon'}:${[...(authContext.scopes ?? [])].sort().join(',')}:${Array.isArray(authContext.allowedServices) ? [...authContext.allowedServices].sort().join(',') : '*'}:${profileSegment}:${Array.isArray(authContext.allowedTools) ? [...authContext.allowedTools].sort().join(',') : '*'}:${authContext.isLocalhost ? 'local' : 'remote'}`;
  }

  /**
   * Checks whether a tool passes the caller's `toolProfile` / `allowedTools` policy.
   *
   * @param {string} exposedName
   * @param {string} originalName
   * @param {string} pluginId
   * @param {UnifiedAuthContext} authContext
   * @param {Record<string, unknown>} [tool]
   * @param {string | undefined} [sessionKey]
   * @returns {boolean}
   */
  _isToolAllowedByProfile(exposedName, originalName, pluginId, authContext, tool, sessionKey) {
    const profile = this._resolveEffectiveProfile(authContext, sessionKey);
    const allowList = authContext.allowedTools;
    if (profile === 'custom') {
      return Array.isArray(allowList) && (allowList.includes(exposedName) || allowList.includes(originalName));
    }
    if (profile === 'all' || profile === 'full') {
      if (Array.isArray(allowList) && allowList.length > 0) {
        return allowList.includes(exposedName) || allowList.includes(originalName);
      }
      return true;
    }
    if (profile === 'readonly') {
      const annotations =
        tool && typeof tool === 'object'
          ? /** @type {{ readOnlyHint?: boolean } | undefined} */ (tool.annotations)
          : undefined;
      return Boolean(annotations?.readOnlyHint);
    }
    if (profile === 'browser-readonly') {
      if (pluginId !== 'browser') return false;
      const annotations =
        tool && typeof tool === 'object'
          ? /** @type {{ readOnlyHint?: boolean } | undefined} */ (tool.annotations)
          : undefined;
      if (annotations && typeof annotations.readOnlyHint === 'boolean') {
        return annotations.readOnlyHint;
      }
      return BROWSER_READ_ONLY_SAFE_TOOLS.has(originalName);
    }
    if (profile === 'automation') {
      return (
        pluginId === 'automation' ||
        originalName.startsWith('automation_') ||
        originalName.startsWith('workflow_') ||
        originalName.startsWith('macro_') ||
        originalName.startsWith('browser_recipe_') ||
        originalName === 'browser_batch_steps'
      );
    }
    if (profile === 'code') {
      return pluginId === 'folder' || pluginId === 'terminal';
    }
    if (profile === 'minimal_coding') {
      return MINIMAL_CODING_TOOLS.has(originalName) || MINIMAL_CODING_TOOLS.has(exposedName);
    }
    if (profile === 'codex_compat') {
      return CODEX_COMPAT_TOOLS.has(originalName) || CODEX_COMPAT_TOOLS.has(exposedName);
    }
    if (profile === 'web') {
      return pluginId === 'browser' || pluginId === 'download' || originalName === 'fetch_url';
    }
    if (profile === 'ops') {
      return (
        pluginId === 'terminal' ||
        pluginId === 'desktop' ||
        pluginId === 'download' ||
        pluginId === 'connector' ||
        pluginId === 'db' ||
        pluginId === 'ssh' ||
        pluginId === 'automation' ||
        pluginId === 'agents'
      );
    }
    if (profile === 'minimal') {
      return CORE_MINIMAL_TOOLS.has(originalName) || CORE_MINIMAL_TOOLS.has(exposedName);
    }
    return false;
  }

  /**
   * Collects resources or resourceTemplates across authorized plugins.
   *
   * @param {'resources/list' | 'resources/templates/list'} method
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} rpcCtx
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async _collectResources(method, authContext, clientIp, rpcCtx) {
    const authorized = this._getAuthorizedPlugins(authContext);
    const key = method === 'resources/templates/list' ? 'resourceTemplates' : 'resources';
    const items = [];
    const settled = await Promise.allSettled(
      authorized.map(async ({ plugin, svcAuthContext }) => {
        const reply = await this._invokePluginRpc(
          plugin,
          { jsonrpc: '2.0', id: `${method}-${plugin.id}`, method, params: {} },
          svcAuthContext,
          clientIp,
          'POST',
          '/mcp',
          rpcCtx
        );
        return { plugin, list: /** @type {Record<string, unknown> | undefined} */ (reply?.result)?.[key] };
      })
    );
    for (const res of settled) {
      if (res.status !== 'fulfilled') continue;
      const { plugin, list } = res.value;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === 'object') {
            if (typeof item.uri === 'string') {
              if (!this._resourceOwners.has(item.uri) && this._resourceOwners.size >= MAX_RESOURCE_OWNERS) {
                const oldestUri = this._resourceOwners.keys().next().value;
                if (oldestUri !== undefined) this._resourceOwners.delete(oldestUri);
              }
              this._resourceOwners.set(item.uri, plugin.id);
            }
            items.push(item);
          }
        }
      }
    }
    return items;
  }

  /**
   * Collects prompts across authorized plugins, disambiguating collisions.
   *
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} rpcCtx
   * @returns {Promise<{ prompts: Array<Record<string, unknown>>, routeMap: Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }> }>}
   */
  async _collectPrompts(authContext, clientIp, rpcCtx) {
    const authorized = this._getAuthorizedPlugins(authContext);
    const settled = await Promise.allSettled(
      authorized.map(async ({ plugin, svcAuthContext }) => {
        const reply = await this._invokePluginRpc(
          plugin,
          { jsonrpc: '2.0', id: `prompts-${plugin.id}`, method: 'prompts/list', params: {} },
          svcAuthContext,
          clientIp,
          'POST',
          '/mcp',
          rpcCtx
        );
        const list = /** @type {{ prompts?: Array<Record<string, unknown>> } | undefined} */ (reply?.result)?.prompts;
        return { plugin, svcAuthContext, prompts: Array.isArray(list) ? list : [] };
      })
    );
    const perPlugin = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);

    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const entry of perPlugin) {
      for (const p of entry.prompts) {
        const n = String(p.name || '');
        if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
      }
    }

    /** @type {Array<Record<string, unknown>>} */
    const prompts = [];
    /** @type {Map<string, { plugin: McpServicePlugin, svcAuthContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }, originalName: string }>} */
    const routeMap = new Map();
    for (const entry of perPlugin) {
      for (const p of entry.prompts) {
        const originalName = String(p.name || '');
        if (!originalName) continue;
        const collides = (counts.get(originalName) ?? 0) > 1;
        const exposedName = collides ? `${entry.plugin.id}_${originalName}` : originalName;
        prompts.push(collides ? { ...p, name: exposedName } : p);
        routeMap.set(exposedName, {
          plugin: entry.plugin,
          svcAuthContext: entry.svcAuthContext,
          originalName,
        });
      }
    }
    return { prompts, routeMap };
  }

  /**
   * Returns gateway-level extra tools for display in the Shared Dashboard Overview card.
   *
   * @returns {Array<{ name: string, title: string, category: 'combo' | 'agent', active: boolean, reason: string }>}
   */
  getExtraToolsStatus() {
    return [];
  }

  /**
   * Returns the localhost-only operator tools visible for this caller.
   *
   * @param {UnifiedAuthContext} authContext
   * @returns {Array<Record<string, unknown>>}
   */
  /**
   * Returns true only when the caller holds an unrestricted loopback Master Key
   * or wildcard (`*`) scope (never read-only or single-service-scoped tokens).
   *
   * @param {UnifiedAuthContext} authContext
   * @returns {boolean}
   */
  _isUnrestrictedOperatorCaller(authContext) {
    if (!authContext.isLocalhost) return false;
    if (authContext.toolProfile === 'readonly' || authContext.toolProfile === 'browser-readonly') return false;
    if (Array.isArray(authContext.allowedServices)) return false;
    if (Array.isArray(authContext.allowedTools)) return false;
    const scopes = Array.isArray(authContext.scopes) ? authContext.scopes : [];
    if (scopes.includes('*')) return true;
    if (authContext.method !== 'token') return false;
    if (authContext.unrestrictedMasterKey === false) return false;
    if (authContext.unrestrictedMasterKey === true) return true;
    const enabledWriteScopes = this._registry
      .list()
      .map((p) => p.scopes.find((sc) => sc.endsWith(':write')))
      .filter((sc) => typeof sc === 'string');
    if (enabledWriteScopes.length > 0) {
      return enabledWriteScopes.every((sc) => scopes.includes(sc));
    }
    return scopes.some((sc) => sc.endsWith(':write'));
  }

  /**
   * Returns operator tools visible to the given caller.
   *
   * @param {UnifiedAuthContext} authContext
   */
  _getLocalhostOperatorTools(authContext) {
    if (!this._operatorController) return [];
    const panelTools = (loadControlCenterHtml() ? CONTROL_CENTER_PANEL_TOOLS : []).filter((t) =>
      this._isToolAllowedByProfile(t.name, t.name, 'gateway', authContext, t)
    );
    if (!authContext.isLocalhost) return panelTools;
    const canMutateOperator = this._isUnrestrictedOperatorCaller(authContext);
    const allowedOpTools = LOCALHOST_OPERATOR_TOOLS.filter((t) => {
      if (t.name !== 'lmcp_operator_status' && !canMutateOperator) return false;
      return this._isToolAllowedByProfile(t.name, t.name, 'gateway', authContext, t);
    });
    return [...panelTools, ...allowedOpTools];
  }

  /**
   * Executes a Control Center panel tool (`lmcp_open_control_center` / `lmcp_control_center_get_state`).
   *
   * @param {string} toolName
   * @param {Record<string, unknown>} toolArgs
   * @param {UnifiedAuthContext} authContext
   * @returns {Promise<{ isError: boolean, content: Array<{ type: 'text', text: string }>, structuredContent?: Record<string, unknown> }>}
   */
  async _executeControlCenterPanelTool(toolName, toolArgs, authContext) {
    if (!this._operatorController) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Control Center is not enabled on this gateway.' }],
      };
    }
    const toolDef = CONTROL_CENTER_PANEL_TOOLS.find((t) => t.name === toolName);
    if (!this._isToolAllowedByProfile(toolName, toolName, 'gateway', authContext, toolDef)) {
      const profile = authContext.toolProfile || 'all';
      const hint = `Update the key's toolProfile (currently "${profile}") or allowedTools in the dashboard to permit "${toolName}".`;
      return {
        isError: true,
        content: [
          { type: 'text', text: `Tool "${toolName}" is not permitted by caller profile "${profile}". Hint: ${hint}` },
        ],
        structuredContent: { code: 'TOOL_PROFILE_DENIED', remediation_hint: hint },
      };
    }
    try {
      const status = await this._operatorController.getOperatorStatus();
      const allowedSet = Array.isArray(authContext.allowedServices) ? new Set(authContext.allowedServices) : null;
      const filteredServices = Array.isArray(status.services)
        ? status.services.filter((s) => {
            if (!allowedSet) return true;
            const id = s && typeof s === 'object' ? String(/** @type {Record<string, unknown>} */ (s).id || '') : '';
            return allowedSet.has(id);
          })
        : status.services;
      const safeStatus = authContext.isLocalhost
        ? { ...status, services: filteredServices }
        : {
            paused: status.paused,
            readOnlyMode: status.readOnlyMode,
            services: filteredServices,
            pendingApprovals: [],
            approvalGrants: [],
          };
      const resolvedDashboardUrl =
        (typeof status.dashboardUrl === 'string' && status.dashboardUrl) ||
        this._dashboardUrl ||
        'http://127.0.0.1:8933';
      const payload = {
        ...safeStatus,
        isLocalhost: Boolean(authContext.isLocalhost),
        ...(authContext.toolProfile ? { toolProfile: authContext.toolProfile } : {}),
        dashboardUrl: resolvedDashboardUrl,
        ...(toolName === 'lmcp_open_control_center' && typeof toolArgs.tab === 'string'
          ? { activeTab: toolArgs.tab }
          : {}),
      };
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }

  /**
   * Executes a localhost-only operator tool (`lmcp_*`).
   *
   * @param {string} toolName
   * @param {Record<string, unknown>} toolArgs
   * @param {UnifiedAuthContext} authContext
   * @returns {Promise<{ isError: boolean, content: Array<{ type: 'text', text: string }>, structuredContent?: Record<string, unknown> }>}
   */
  async _executeOperatorTool(toolName, toolArgs, authContext) {
    if (!this._operatorController) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Operator controls are not enabled on this gateway.' }],
      };
    }
    if (!authContext.isLocalhost) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Operator controls are restricted to same-machine localhost or the loopback dashboard.',
          },
        ],
      };
    }
    const opToolDef = LOCALHOST_OPERATOR_TOOLS.find((t) => t.name === toolName);
    if (!this._isToolAllowedByProfile(toolName, toolName, 'gateway', authContext, opToolDef)) {
      const profile = authContext.toolProfile || 'all';
      const hint = `Update the key's toolProfile (currently "${profile}") or allowedTools in the dashboard to permit "${toolName}".`;
      return {
        isError: true,
        content: [
          { type: 'text', text: `Tool "${toolName}" is not permitted by caller profile "${profile}". Hint: ${hint}` },
        ],
        structuredContent: { code: 'TOOL_PROFILE_DENIED', remediation_hint: hint },
      };
    }
    if (toolName !== 'lmcp_operator_status' && !this._isUnrestrictedOperatorCaller(authContext)) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Mutating operator controls require an unrestricted loopback Master Key or wildcard (*) scope.',
          },
        ],
      };
    }

    try {
      if (toolName === 'lmcp_operator_status') {
        const rawStatus = await this._operatorController.getOperatorStatus();
        const allowedSet = Array.isArray(authContext.allowedServices) ? new Set(authContext.allowedServices) : null;
        const status = allowedSet
          ? {
              ...rawStatus,
              services: Array.isArray(rawStatus.services)
                ? rawStatus.services.filter((svc) => {
                    const id =
                      svc && typeof svc === 'object'
                        ? String(/** @type {Record<string, unknown>} */ (svc).id || '')
                        : '';
                    return allowedSet.has(id);
                  })
                : rawStatus.services,
            }
          : rawStatus;
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
          structuredContent: status,
        };
      }
      if (toolName === 'lmcp_decide_approval') {
        const id = typeof toolArgs.id === 'string' ? toolArgs.id.trim() : '';
        if (!id || typeof toolArgs.approved !== 'boolean') {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Missing required "id" (string) or "approved" (boolean).' }],
          };
        }
        const reason = typeof toolArgs.reason === 'string' ? toolArgs.reason : undefined;
        /** @type {import('./approval-queue.js').GrantOptions | undefined} */
        let grantOptions;
        if (toolArgs.grant_duration_ms !== undefined) {
          const dur = Number(toolArgs.grant_duration_ms);
          if (!Number.isInteger(dur) || dur < 60_000 || dur > 3_600_000) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'grant_duration_ms must be an integer between 60000 and 3600000.' }],
            };
          }
          /** @type {number | undefined} */
          let maxUses;
          if (toolArgs.grant_max_uses !== undefined && toolArgs.grant_max_uses !== null) {
            const mu = Number(toolArgs.grant_max_uses);
            if (!Number.isInteger(mu) || mu < 1 || mu > 100) {
              return {
                isError: true,
                content: [{ type: 'text', text: 'grant_max_uses must be an integer between 1 and 100.' }],
              };
            }
            maxUses = mu;
          }
          grantOptions = { durationMs: dur, ...(maxUses !== undefined ? { maxUses } : {}) };
        }
        const result = await this._operatorController.decideApproval(id, toolArgs.approved, reason, grantOptions);
        if (!result.found) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Approval request "${id}" not found or already resolved.` }],
          };
        }
        return {
          isError: false,
          content: [{ type: 'text', text: `Approval "${id}" ${toolArgs.approved ? 'approved' : 'denied'}.` }],
          structuredContent: { ok: true, id, approved: toolArgs.approved },
        };
      }
      if (toolName === 'lmcp_revoke_approval_grant') {
        if (toolArgs.all === true) {
          if (!this._operatorController.revokeAllApprovalGrants) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'Approval grant revocation is not enabled.' }],
            };
          }
          const reason = typeof toolArgs.reason === 'string' ? toolArgs.reason : undefined;
          const res = await this._operatorController.revokeAllApprovalGrants(reason);
          return {
            isError: false,
            content: [{ type: 'text', text: `Revoked ${res.revoked} active approval grant(s).` }],
            structuredContent: { ok: true, revoked: res.revoked },
          };
        }
        const grantId = typeof toolArgs.id === 'string' ? toolArgs.id.trim() : '';
        if (!grantId) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Provide either "id" (grant ID) or "all": true.' }],
          };
        }
        if (!this._operatorController.revokeApprovalGrant) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Approval grant revocation is not enabled.' }],
          };
        }
        const res = await this._operatorController.revokeApprovalGrant(grantId);
        if (!res.found) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Approval grant "${grantId}" not found or already expired.` }],
          };
        }
        return {
          isError: false,
          content: [{ type: 'text', text: `Revoked approval grant "${grantId}".` }],
          structuredContent: { ok: true, id: grantId },
        };
      }
      if (toolName === 'lmcp_update_settings') {
        const patch = sanitizeOperatorSettingsPatch(toolArgs);
        if (Object.keys(patch).length === 0) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'No valid settings fields provided to update.' }],
          };
        }
        const updated = await this._operatorController.updateSettings(patch);
        this.notifyToolsListChanged();
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, updated }, null, 2) }],
          structuredContent: { ok: true, updated },
        };
      }
      if (toolName === 'lmcp_set_service_enabled') {
        const service = typeof toolArgs.service === 'string' ? toolArgs.service.trim() : '';
        if (!VALID_SERVICE_IDS.includes(service) || typeof toolArgs.enabled !== 'boolean') {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Invalid "service" or missing boolean "enabled".' }],
          };
        }
        const result = await this._operatorController.setServiceEnabled(service, toolArgs.enabled);
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }, null, 2) }],
          structuredContent: { ok: true, ...result },
        };
      }
      return { isError: true, content: [{ type: 'text', text: `Unknown operator tool: ${toolName}` }] };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }

  /**
   * @override
   * @param {Record<string, unknown>} rpc
   * @param {UnifiedAuthContext} authContext
   * @param {string} clientIp
   * @param {string} httpMethod
   * @param {string} rawPath
   * @param {{ sessionKey?: string, signal?: AbortSignal, notify?: (msg: Record<string, unknown>) => void }} [rpcCtx]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async _dispatchRpc(rpc, authContext, clientIp, httpMethod, rawPath, rpcCtx = {}) {
    const id = rpc.id ?? null;
    const method = String(rpc.method || '');
    const params = /** @type {Record<string, unknown>} */ (rpc.params ?? {});

    if (method === 'tools/list') {
      try {
        const cacheKey = this._buildToolsCacheKey(authContext, rpcCtx.sessionKey);
        const cached = this._toolsCache.get(cacheKey);
        let collected = cached && cached.expiresAt > Date.now() ? cached.value : null;
        if (!collected) {
          collected = await this._collectTools(authContext, clientIp, rpcCtx);
          setBoundedRouteCache(this._toolsCache, cacheKey, collected);
        }
        const operatorTools = this._getLocalhostOperatorTools(authContext);
        const tools = [...collected.tools, ...operatorTools];
        let visibleTools = tools;
        if (authContext.dynamicTools) {
          const sessionId = rpcCtx.sessionKey || authContext.keyId || 'default';
          const enabledSet = this._sessionEnabledTools.get(sessionId);
          visibleTools = [
            ...collected.tools.filter((t) => {
              const tName = String(t.name || '');
              return CORE_MINIMAL_TOOLS.has(tName) || Boolean(enabledSet?.has(tName));
            }),
            ...operatorTools,
            ...DYNAMIC_META_TOOLS,
          ];
        }
        visibleTools = [...visibleTools].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en'));
        const page = paginate(
          visibleTools,
          typeof params.cursor === 'string' ? params.cursor : undefined,
          this.toolsPageSize
        );
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    if (method === 'tools/call') {
      const toolName = String(params.name || '');
      const toolArgs = /** @type {Record<string, unknown>} */ (params.arguments ?? {});
      const callStartedAt = Date.now();
      const redactTokens = authContext.pathToken ? [authContext.pathToken] : undefined;
      if (CONTROL_CENTER_PANEL_TOOL_NAMES.has(toolName)) {
        const panelResult = await this._executeControlCenterPanelTool(toolName, toolArgs, authContext);
        this._auditLog?.record(
          {
            clientIp,
            httpMethod,
            transport: 'gateway',
            path: rawPath,
            rpcMethod: 'tools/call',
            toolName,
            argsSummary: null,
            statusCode: panelResult.isError ? 403 : 200,
            durationMs: Date.now() - callStartedAt,
            outcome: panelResult.isError ? 'denied' : 'allowed',
            note: panelResult.isError ? (panelResult.content[0]?.text ?? 'Panel call denied') : null,
          },
          redactTokens
        );
        return { jsonrpc: '2.0', id, result: panelResult };
      }
      if (LOCALHOST_OPERATOR_TOOL_NAMES.has(toolName)) {
        const opResult = await this._executeOperatorTool(toolName, toolArgs, authContext);
        this._auditLog?.record(
          {
            clientIp,
            httpMethod,
            transport: 'gateway',
            path: rawPath,
            rpcMethod: 'tools/call',
            toolName,
            argsSummary: null,
            statusCode: opResult.isError ? 403 : 200,
            durationMs: Date.now() - callStartedAt,
            outcome: opResult.isError ? 'denied' : 'allowed',
            note: opResult.isError ? (opResult.content[0]?.text ?? 'Operator call denied') : null,
          },
          redactTokens
        );
        return { jsonrpc: '2.0', id, result: opResult };
      }
      if (authContext.dynamicTools && (toolName === 'tools_search' || toolName === 'tools_enable')) {
        const { tools } = await this._collectTools(authContext, clientIp, rpcCtx);
        if (toolName === 'tools_search') {
          const q = String(toolArgs.query || '').trim();
          const ranked = fuzzySearchItems(q, tools, (t) => `${String(t.name || '')} ${String(t.description || '')}`, {
            limit: 25,
            getPrimary: (t) => String(t.name || ''),
          });
          const matches = ranked.map(({ item: t }) => ({
            name: t.name,
            description: String(t.description || '').slice(0, 200),
          }));
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ count: matches.length, tools: matches }) }],
              structuredContent: { count: matches.length, tools: matches },
            },
          };
        }
        const requested = Array.isArray(toolArgs.tools) ? toolArgs.tools.map(String) : [];
        const sessionId = rpcCtx.sessionKey || authContext.keyId || 'default';
        let set = this._sessionEnabledTools.get(sessionId);
        if (!set) {
          if (this._sessionEnabledTools.size >= 500) {
            const oldest = this._sessionEnabledTools.keys().next().value;
            if (oldest !== undefined) this._sessionEnabledTools.delete(oldest);
          }
          set = new Set();
          this._sessionEnabledTools.set(sessionId, set);
        }
        const available = new Set(tools.map((t) => String(t.name || '')));
        const activated = [];
        for (const name of requested) {
          if (available.has(name)) {
            set.add(name);
            activated.push(name);
          }
        }
        if (activated.length > 0) {
          if (rpcCtx.sessionKey && this._sseManager?.has?.(rpcCtx.sessionKey)) {
            this._sseManager.sendMessage(rpcCtx.sessionKey, {
              jsonrpc: '2.0',
              method: 'notifications/tools/list_changed',
            });
          } else {
            this.notifyToolsListChanged();
          }
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ activated, totalEnabled: set.size }) }],
            structuredContent: { activated, totalEnabled: set.size },
          },
        };
      }
      const cacheKey = this._buildToolsCacheKey(authContext, rpcCtx.sessionKey);
      const cached = this._toolsCache.get(cacheKey);
      let collected = cached && cached.expiresAt > Date.now() ? cached.value : null;
      if (!collected) {
        collected = await this._collectTools(authContext, clientIp, rpcCtx);
        setBoundedRouteCache(this._toolsCache, cacheKey, collected);
      }
      if (authContext.dynamicTools) {
        const sessionId = rpcCtx.sessionKey || authContext.keyId || 'default';
        const enabledSet = this._sessionEnabledTools.get(sessionId);
        if (!CORE_MINIMAL_TOOLS.has(toolName) && !enabledSet?.has(toolName)) {
          this._auditLog?.record(
            {
              clientIp,
              httpMethod,
              transport: 'gateway',
              path: rawPath,
              rpcMethod: 'tools/call',
              toolName,
              argsSummary: null,
              statusCode: 403,
              durationMs: Date.now() - callStartedAt,
              outcome: 'denied',
              note: `Tool not enabled in dynamic session: ${toolName}`,
            },
            redactTokens
          );
          const hint = `Call tools_enable with { "tools": ["${toolName}"] } before invoking it in this dynamicTools session.`;
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Tool "${toolName}" is not enabled in this session. Hint: ${hint}` }],
              structuredContent: { code: 'TOOL_NOT_ENABLED', remediation_hint: hint },
              isError: true,
            },
          };
        }
      }
      let target = collected.routeMap.get(toolName);
      if (!target && cached) {
        // Cache miss on tool name: refresh once in case a plugin just registered a new tool
        collected = await this._collectTools(authContext, clientIp, rpcCtx);
        setBoundedRouteCache(this._toolsCache, cacheKey, collected);
        target = collected.routeMap.get(toolName);
      }
      if (!target) {
        this._auditLog?.record(
          {
            clientIp,
            httpMethod,
            transport: 'gateway',
            path: rawPath,
            rpcMethod: 'tools/call',
            toolName,
            argsSummary: null,
            statusCode: 403,
            durationMs: Date.now() - callStartedAt,
            outcome: 'denied',
            note: `Unknown or unauthorized tool: ${toolName}`,
          },
          redactTokens
        );
        const profile = authContext.toolProfile || 'all';
        const hint = `Update the key's toolProfile (currently "${profile}") or allowedTools in the dashboard to permit "${toolName}".`;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Unknown or unauthorized tool: ${toolName}. Hint: ${hint}` }],
            structuredContent: { code: 'TOOL_PROFILE_DENIED', remediation_hint: hint },
            isError: true,
          },
        };
      }
      const forwarded = await this._invokePluginRpc(
        target.plugin,
        { ...rpc, params: { ...params, name: target.originalName } },
        {
          ...target.svcAuthContext,
          ...normalizeCallerFlags(authContext),
          ...(authContext.toolProfile ? { toolProfile: authContext.toolProfile } : {}),
        },
        clientIp,
        httpMethod,
        rawPath,
        rpcCtx
      );
      return forwarded
        ? { ...forwarded, id }
        : { jsonrpc: '2.0', id, error: { code: -32603, message: `Empty response from "${target.plugin.id}".` } };
    }

    if (method === 'resources/list') {
      const pluginResources = await this._collectResources('resources/list', authContext, clientIp, rpcCtx);
      const resources = [...this._listUiResources(), ...pluginResources];
      const page = paginate(
        resources,
        typeof params.cursor === 'string' ? params.cursor : undefined,
        this.toolsPageSize
      );
      return {
        jsonrpc: '2.0',
        id,
        result: { resources: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      };
    }

    if (method === 'resources/templates/list') {
      const templates = await this._collectResources('resources/templates/list', authContext, clientIp, rpcCtx);
      const page = paginate(
        templates,
        typeof params.cursor === 'string' ? params.cursor : undefined,
        this.toolsPageSize
      );
      return {
        jsonrpc: '2.0',
        id,
        result: { resourceTemplates: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      };
    }

    if (method === 'resources/read') {
      const uri = String(params.uri || '');
      const localUi = this._readUiResource(uri);
      if (localUi) {
        if (!localUi.ok) {
          return { jsonrpc: '2.0', id, error: { code: localUi.code, message: localUi.message } };
        }
        return { jsonrpc: '2.0', id, result: { contents: localUi.contents } };
      }
      const authorized = this._getAuthorizedPlugins(authContext);
      let ownerId = this._resourceOwners.get(uri) ?? null;
      if (!ownerId) {
        await this._collectResources('resources/list', authContext, clientIp, rpcCtx);
        ownerId = this._resourceOwners.get(uri) ?? null;
      }
      const candidates = ownerId ? authorized.filter((a) => a.plugin.id === ownerId) : authorized;
      for (const { plugin, svcAuthContext } of candidates) {
        const reply = await this._invokePluginRpc(plugin, rpc, svcAuthContext, clientIp, httpMethod, rawPath, rpcCtx);
        if (reply && !reply.error) {
          return { ...reply, id };
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Resource not found or unauthorized: ${uri}` },
      };
    }

    if (method === 'prompts/list') {
      const { prompts } = await this._collectPrompts(authContext, clientIp, rpcCtx);
      const page = paginate(prompts, typeof params.cursor === 'string' ? params.cursor : undefined, this.toolsPageSize);
      return {
        jsonrpc: '2.0',
        id,
        result: { prompts: page.page, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      };
    }

    if (method === 'prompts/get') {
      const promptName = String(params.name || '');
      const cacheKey = `${authContext.keyId ?? authContext.clientId ?? 'anon'}:${(authContext.scopes ?? []).join(',')}:${Array.isArray(authContext.allowedServices) ? authContext.allowedServices.join(',') : '*'}`;
      const cached = this._promptsCache.get(cacheKey);
      let collected = cached && cached.expiresAt > Date.now() ? cached.value : null;
      if (!collected) {
        collected = await this._collectPrompts(authContext, clientIp, rpcCtx);
        setBoundedRouteCache(this._promptsCache, cacheKey, collected);
      }
      let target = collected.routeMap.get(promptName);
      if (!target && cached) {
        collected = await this._collectPrompts(authContext, clientIp, rpcCtx);
        setBoundedRouteCache(this._promptsCache, cacheKey, collected);
        target = collected.routeMap.get(promptName);
      }
      if (!target) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown or unauthorized prompt: ${promptName}` },
        };
      }
      const reply = await this._invokePluginRpc(
        target.plugin,
        { ...rpc, params: { ...params, name: target.originalName } },
        target.svcAuthContext,
        clientIp,
        httpMethod,
        rawPath,
        rpcCtx
      );
      return reply
        ? { ...reply, id }
        : { jsonrpc: '2.0', id, error: { code: -32603, message: `Empty response from "${target.plugin.id}".` } };
    }

    return super._dispatchRpc(rpc, authContext, clientIp, httpMethod, rawPath, rpcCtx);
  }
}
