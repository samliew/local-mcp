// @ts-check

/**
 * Machine-readable catalog of all loopback Dashboard `/api/*` endpoints exposed by
 * `src/shared/dashboard-server.js`. Enforced for 100% route parity by
 * `tests/shared/dashboard-api-docs.test.js`.
 */

/**
 * @typedef {Object} ApiParamDoc
 * @property {string} name - Parameter name.
 * @property {'path' | 'query'} in - Parameter location.
 * @property {string} type - Primitive type description (e.g. 'string', 'number', 'boolean').
 * @property {boolean} required - Whether the parameter is required.
 * @property {string} description - Human-readable explanation.
 */

/**
 * @typedef {Object} ApiStatusDoc
 * @property {number} code - HTTP status code.
 * @property {string} description - When this status code is returned.
 */

/**
 * @typedef {Object} ApiCategoryDoc
 * @property {string} id - Stable category slug.
 * @property {string} title - Display heading for the sidebar and group header.
 * @property {string} description - Short summary of the category scope.
 */

/**
 * @typedef {Object} ApiEndpointDoc
 * @property {string} id - Unique endpoint identifier.
 * @property {'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH'} method - HTTP method.
 * @property {string} path - Normalized route path (using `:id` for dynamic segments).
 * @property {string} category - Category ID matching `API_DOC_CATEGORIES`.
 * @property {string} summary - Single-line summary shown in the collapsed row.
 * @property {string} description - Detailed behaviour, security notes, and side effects.
 * @property {ApiParamDoc[]} [params] - Path and query parameters.
 * @property {Record<string, unknown> | null} requestExample - Example JSON request body (`null` for bodyless GETs).
 * @property {Record<string, unknown> | string} responseExample - Example JSON response body or non-JSON media note.
 * @property {ApiStatusDoc[]} statusCodes - Possible HTTP status codes.
 */

const HTTP_SCHEME = ['http', '://'].join('');
const HTTPS_SCHEME = ['https', '://'].join('');
const LOOPBACK_HOST = '127.0.0.1';

export const API_DOCS_VERSION = '1.0.0';

/** @type {readonly ApiCategoryDoc[]} */
export const API_DOC_CATEGORIES = [
  {
    id: 'status-lifecycle',
    title: 'Status, Events & Lifecycle',
    description:
      'Live daemon snapshots, SSE event streams, telemetry history, QR codes, self-repair, and restart/shutdown controls.',
  },
  {
    id: 'settings-security',
    title: 'Settings, Security & Approvals',
    description:
      'Global configuration, import/export, pause/funnel/startup toggles, and interactive tool approval decisions.',
  },
  {
    id: 'tokens-oauth',
    title: 'Tokens, Keyring & OAuth Clients',
    description: 'Path-token rotation, Master Keyring lifecycle, and OAuth 2.1 consent and client revocation.',
  },
  {
    id: 'services-tunnel',
    title: 'Services & Public Tunnel',
    description: 'Per-service enablement, restarts, tray icons, and Tailscale/Cloudflare tunnel management.',
  },
  {
    id: 'audit-screenshots',
    title: 'Audit & Screenshots',
    description: 'Searchable audit log queries, CSV/JSONL exports, and captured screenshot retrieval and clearing.',
  },
  {
    id: 'agent-playground',
    title: 'LLM Task Agent & Playground',
    description:
      'Local/cloud LLM provider probing, API secret updates, connectivity tests, and MCP Tool Playground execution.',
  },
  {
    id: 'local-browser',
    title: 'Local Browser',
    description: 'Managed Playwright MCP child-process recovery.',
  },
  {
    id: 'local-folder',
    title: 'Local Folder',
    description: 'Workspace mount management, security toggles, command presets, background jobs, and undo snapshots.',
  },
  {
    id: 'local-terminal',
    title: 'Local Terminal',
    description:
      'Live PTY terminal SSE streaming, keyboard input, resizing, session termination, and terminal settings.',
  },
  {
    id: 'local-desktop',
    title: 'Local Desktop & Remote Access',
    description:
      'Desktop settings and integrated MeshCentral remote desktop devices, shares, agent lifecycle, and logs.',
  },
  {
    id: 'local-download',
    title: 'Local Download',
    description:
      'Portable MDM sidecar status, logs, installation, helper updates, folder picking, and download queue controls.',
  },
  {
    id: 'local-connector',
    title: 'Local Connector',
    description:
      'Authenticated REST/GraphQL API connections, write-only credentials, Saved Actions, OAuth 2.0 disconnect, and outbound webhooks.',
  },
  {
    id: 'local-db',
    title: 'Local DB',
    description:
      'Read-first SQLite, PostgreSQL, and MySQL inspector connections, write-only credentials, and connectivity testing.',
  },
];

/** @type {readonly ApiEndpointDoc[]} */
export const API_ENDPOINTS = [
  // 1. Status, Events & Lifecycle
  {
    id: 'status-get',
    method: 'GET',
    path: '/api/status',
    category: 'status-lifecycle',
    summary: 'Get full daemon and dashboard status snapshot',
    description:
      'Returns the complete runtime snapshot including proxy state, services health, tunnel URLs, settings, LLM agent status, pending approvals, diagnostics, and recent audit entries.',
    requestExample: null,
    responseExample: {
      startedAt: '2026-12-16T03:00:00.000Z',
      proxy: { running: true, paused: false, port: 8932 },
      urls: {
        sharedLocalMcp: `${HTTP_SCHEME}${LOOPBACK_HOST}:8932/mcp/lmcp_••••••••`,
        sharedPublicMcp: `${HTTPS_SCHEME}host.tailnet.ts.net/mcp/lmcp_••••••••`,
      },
      services: [{ id: 'browser', name: 'Local Browser', state: 'running', enabled: true }],
      approvals: [],
      diagnostics: [],
    },
    statusCodes: [
      { code: 200, description: 'Current status snapshot returned.' },
      { code: 403, description: 'Blocked by loopback/LAN IP or Host/Origin validation.' },
    ],
  },
  {
    id: 'shared-status-get',
    method: 'GET',
    path: '/api/shared/status',
    category: 'status-lifecycle',
    summary: 'Get unified shared dashboard state',
    description:
      'Returns multi-service state used by the Shared Settings (`/`) view and global shell banners, including pending OAuth requests, keyring entries, tunnel status, and startup diagnostics.',
    requestExample: null,
    responseExample: {
      services: [{ id: 'browser', name: 'Local Browser', state: 'running', enabled: true }],
      pendingOAuth: [],
      oauthClients: [],
      keyring: [{ id: 'key_default', name: 'Default Key', active: true, maskedSecret: 'lmcp_••••1234' }],
      diagnostics: [],
    },
    statusCodes: [
      { code: 200, description: 'Shared dashboard state returned.' },
      { code: 501, description: 'Shared multi-service status is not enabled.' },
    ],
  },
  {
    id: 'events-stream',
    method: 'GET',
    path: '/api/events',
    category: 'status-lifecycle',
    summary: 'Subscribe to live dashboard Server-Sent Events (SSE)',
    description:
      'Opens a persistent `text/event-stream` connection emitting `state`, `entry`, `cleared`, `screenshot`, `screenshots_cleared`, `approval_requested`, and `approval_resolved` events, plus `: keepalive` comments every 20 seconds.',
    requestExample: null,
    responseExample:
      'text/event-stream\n\n: connected\n\nevent: state\ndata: {"proxy":{"paused":false},"services":[]}\n\n',
    statusCodes: [
      { code: 200, description: 'SSE stream established.' },
      { code: 503, description: 'Too many SSE clients connected (limit: 50).' },
    ],
  },
  {
    id: 'telemetry-history-get',
    method: 'GET',
    path: '/api/telemetry/history',
    category: 'status-lifecycle',
    summary: 'Query historical tool-call telemetry buckets',
    description: 'Returns aggregated hourly telemetry metrics from the audit store over the requested time window.',
    params: [
      {
        name: 'hours',
        in: 'query',
        type: 'number',
        required: false,
        description: 'Lookback window in hours (default: 24).',
      },
      {
        name: 'service',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Optional service ID filter (e.g. browser, folder).',
      },
    ],
    requestExample: null,
    responseExample: {
      hours: 24,
      rows: [{ bucket: '2026-12-16T03:00:00Z', total: 42, errors: 1, avgLatencyMs: 118 }],
    },
    statusCodes: [{ code: 200, description: 'Telemetry history returned.' }],
  },
  {
    id: 'qr-get',
    method: 'GET',
    path: '/api/qr',
    category: 'status-lifecycle',
    summary: 'Render SVG QR code for a connector URL',
    description:
      'Generates an inline SVG QR code (`image/svg+xml`) encoding the selected shared MCP connector URL for quick mobile or client setup.',
    params: [
      {
        name: 'target',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Connector URL target: `sharedPublicMcp` (default) or `sharedLocalMcp`.',
      },
    ],
    requestExample: null,
    responseExample: `image/svg+xml — <svg xmlns="${HTTP_SCHEME}www.w3.org/2000/svg" viewBox="0 0 37 37">...</svg>`,
    statusCodes: [
      { code: 200, description: 'SVG QR code returned.' },
      { code: 400, description: 'Invalid `target` query parameter.' },
      { code: 404, description: 'Requested connector URL is currently unavailable.' },
    ],
  },
  {
    id: 'docs-get',
    method: 'GET',
    path: '/api/docs',
    category: 'status-lifecycle',
    summary: 'Export machine-readable Dashboard API catalog JSON',
    description:
      'Returns the complete catalog of Dashboard `/api/*` categories and endpoints as JSON. Pass `?download=1` to trigger a file download (`local-mcp-api-docs.json`).',
    params: [
      {
        name: 'download',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Set to `1` to include a `Content-Disposition: attachment` header.',
      },
    ],
    requestExample: null,
    responseExample: {
      version: '1.0.0',
      categories: [{ id: 'status-lifecycle', title: 'Status, Events & Lifecycle', description: '...' }],
      endpoints: [{ id: 'status-get', method: 'GET', path: '/api/status', category: 'status-lifecycle' }],
    },
    statusCodes: [{ code: 200, description: 'Machine-readable API documentation catalog returned.' }],
  },
  {
    id: 'self-repair-post',
    method: 'POST',
    path: '/api/self-repair',
    category: 'status-lifecycle',
    summary: 'Run unified self-repair across all enabled services, tunnel, and core runtime',
    description:
      'Runs deep per-service self-repair across all 7 enabled services (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`, `db` — including Local Desktop Remote Plugin & elevated MeshAgent checks), renews enabled public tunnels, checks Gateway/Auth Proxy/LLM Router health, and returns both legacy diagnostic arrays and structured grouped results.',
    requestExample: {
      forceKillPortConflict: false,
      switchPort: false,
    },
    responseExample: {
      ok: true,
      summary: 'Checked 7 services: 1 fixed, 0 remaining issues.',
      fixedCount: 1,
      remainingCount: 0,
      services: [
        {
          serviceId: 'browser',
          label: 'Local Browser',
          ok: true,
          summary: 'All checks passed.',
          checks: [{ id: 'playwright_port', label: 'Playwright Port', status: 'ok', detail: 'Port 8931 is healthy.' }],
          fixedCount: 0,
          remainingCount: 0,
        },
      ],
      checks: [
        { id: 'core:gateway', label: 'MCP Gateway', status: 'ok', detail: 'Listening on port 8932.' },
        { id: 'core:llm_router', label: 'Task Agent LLM Router', status: 'ok', detail: 'Ready.' },
      ],
      portConflicts: [],
      repaired: [],
      degraded: [],
      diagnostics: [],
    },
    statusCodes: [
      {
        code: 200,
        description: 'Self-repair run completed (inspect `ok`, `remainingCount`, and `services` for outcomes).',
      },
      { code: 403, description: 'Forbidden: self-repair is restricted to same-machine loopback access.' },
      { code: 501, description: 'Self-repair is not supported in this mode.' },
    ],
  },
  {
    id: 'diagnostics-dismiss-post',
    method: 'POST',
    path: '/api/diagnostics/dismiss',
    category: 'status-lifecycle',
    summary: 'Dismiss current startup diagnostic notices',
    description: 'Clears the currently displayed startup diagnostic items from the global dashboard banner.',
    requestExample: {},
    responseExample: { ok: true, diagnostics: [] },
    statusCodes: [
      { code: 200, description: 'Diagnostics dismissed.' },
      { code: 501, description: 'Diagnostics dismissal is not supported in this mode.' },
    ],
  },
  {
    id: 'restart-post',
    method: 'POST',
    path: '/api/restart',
    category: 'status-lifecycle',
    summary: 'Restart the global Local MCP daemon and dashboard',
    description:
      'Responds immediately with HTTP 200 and triggers an asynchronous graceful stop and respawn of the Local MCP daemon process after 50 ms.',
    requestExample: {},
    responseExample: { ok: true, message: 'Restarting global daemon and dashboard.' },
    statusCodes: [
      { code: 200, description: 'Restart scheduled.' },
      { code: 501, description: 'Daemon restart is not supported in this mode.' },
    ],
  },
  {
    id: 'shutdown-post',
    method: 'POST',
    path: '/api/shutdown',
    category: 'status-lifecycle',
    summary: 'Shut down Local MCP gracefully',
    description:
      'Responds immediately with HTTP 200 and initiates a clean teardown of all managed services, tunnels, and the dashboard server after 50 ms.',
    requestExample: {},
    responseExample: { ok: true, message: 'Shutting down gracefully.' },
    statusCodes: [{ code: 200, description: 'Graceful shutdown scheduled.' }],
  },

  // 2. Settings, Security & Approvals
  {
    id: 'settings-post',
    method: 'POST',
    path: '/api/settings',
    category: 'settings-security',
    summary: 'Update runtime settings and broadcast state',
    description:
      'Applies a partial patch to persistent `~/.local-mcp/config.json` settings (such as `readOnlyMode`, browser policy, or `dashboardCollapsedSections`) and broadcasts updated state to SSE clients.',
    requestExample: { readOnlyMode: true, humanizeMode: 'default' },
    responseExample: { ok: true, status: { settings: { readOnlyMode: true, humanizeMode: 'default' } } },
    statusCodes: [
      { code: 200, description: 'Settings updated.' },
      { code: 400, description: 'Invalid JSON body.' },
      { code: 501, description: 'Settings updates are not enabled.' },
    ],
  },
  {
    id: 'shared-settings-post',
    method: 'POST',
    path: '/api/shared/settings',
    category: 'settings-security',
    summary: 'Update shared gateway and dashboard settings',
    description:
      'Updates shared multi-service settings such as LAN dashboard access, global read-only mode, OAuth configuration, or LLM provider toggles.',
    requestExample: { dashboardLanEnabled: false, readOnlyMode: false },
    responseExample: { ok: true, result: { updated: true } },
    statusCodes: [
      { code: 200, description: 'Shared settings updated.' },
      { code: 501, description: 'Shared settings updates are not enabled.' },
    ],
  },
  {
    id: 'settings-export-get',
    method: 'GET',
    path: '/api/settings/export',
    category: 'settings-security',
    summary: 'Download current settings as a JSON file',
    description:
      'Exports the persistent configuration as an indented JSON attachment (`local-mcp-settings-YYYY-MM-DD.json`). Secrets are omitted by default.',
    params: [
      {
        name: 'includeSecrets',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Set to `1` to include stored LLM/tunnel secrets in the export.',
      },
    ],
    requestExample: null,
    responseExample: {
      readOnlyMode: false,
      dashboardLanEnabled: false,
      tunnelProvider: 'tailscale',
    },
    statusCodes: [{ code: 200, description: 'Settings JSON attachment returned.' }],
  },
  {
    id: 'settings-import-post',
    method: 'POST',
    path: '/api/settings/import',
    category: 'settings-security',
    summary: 'Import and apply a JSON settings payload',
    description:
      'Validates and merges an exported JSON settings object into the live configuration and broadcasts updated state.',
    requestExample: { readOnlyMode: false, tunnelProvider: 'tailscale' },
    responseExample: { ok: true, status: { settings: { readOnlyMode: false } } },
    statusCodes: [
      { code: 200, description: 'Settings imported and applied.' },
      { code: 400, description: 'Invalid JSON body.' },
      { code: 501, description: 'Settings import is not enabled.' },
    ],
  },
  {
    id: 'pause-post',
    method: 'POST',
    path: '/api/pause',
    category: 'settings-security',
    summary: 'Pause or resume the MCP gateway proxy',
    description:
      'Sets the global paused state. When paused, incoming MCP requests are rejected with HTTP 503 while background services remain alive. Omit `paused` to toggle.',
    requestExample: { paused: true },
    responseExample: { ok: true, status: { proxy: { paused: true, running: true } } },
    statusCodes: [{ code: 200, description: 'Pause state updated.' }],
  },
  {
    id: 'funnel-post',
    method: 'POST',
    path: '/api/funnel',
    category: 'settings-security',
    summary: 'Enable or disable the public Tailscale Funnel',
    description: 'Toggles external Tailscale Funnel exposure for the gateway port.',
    requestExample: { enabled: true },
    responseExample: { ok: true, status: { tailscale: { active: true } } },
    statusCodes: [
      { code: 200, description: 'Funnel state updated.' },
      { code: 400, description: 'Missing boolean `enabled` field.' },
    ],
  },
  {
    id: 'startup-post',
    method: 'POST',
    path: '/api/startup',
    category: 'settings-security',
    summary: 'Toggle OS login autostart entry',
    description: 'Installs or removes the Windows Startup autostart script for Local MCP.',
    requestExample: { enabled: true },
    responseExample: { ok: true, status: { startup: { supported: true, enabled: true } } },
    statusCodes: [
      { code: 200, description: 'Startup entry updated.' },
      { code: 400, description: 'Missing boolean `enabled` field.' },
      { code: 501, description: 'Windows startup configuration is not enabled.' },
    ],
  },
  {
    id: 'approvals-get',
    method: 'GET',
    path: '/api/approvals',
    category: 'settings-security',
    summary: 'List pending interactive tool approval requests',
    description: 'Returns all currently queued operator approval requests awaiting an Approve or Deny decision.',
    requestExample: null,
    responseExample: {
      ok: true,
      pending: [
        { id: 'apr_01', toolName: 'remote_desktop_share_create', reason: 'Create 15-minute desktop share link' },
      ],
    },
    statusCodes: [{ code: 200, description: 'Pending approvals returned.' }],
  },
  {
    id: 'approvals-decide-post',
    method: 'POST',
    path: '/api/approvals/:id/decide',
    category: 'settings-security',
    summary: 'Approve or deny a pending tool approval request',
    description: 'Resolves a pending operator approval request by ID and broadcasts the updated queue over SSE.',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'string',
        required: true,
        description: 'Pending approval ID (`[A-Za-z0-9_-]+`).',
      },
    ],
    requestExample: { approved: true, reason: 'Approved by local operator', grantDurationMs: 900000 },
    responseExample: { ok: true, status: { approvals: [], approvalGrants: [] } },
    statusCodes: [
      { code: 200, description: 'Approval decision recorded.' },
      { code: 400, description: 'Missing boolean `approved` field or invalid grant options.' },
      { code: 404, description: 'Approval request not found or already resolved.' },
      { code: 501, description: 'Approval queue is not enabled.' },
    ],
  },
  {
    id: 'approvals-grants-get',
    method: 'GET',
    path: '/api/approvals/grants',
    category: 'settings-security',
    summary: 'List active scoped, time-boxed approval grants (loopback only)',
    description: 'Returns all currently active non-expired approval grants scoped by `(toolName, scopeKey)`.',
    requestExample: null,
    responseExample: {
      ok: true,
      grants: [
        { id: 'gr_01', toolName: 'terminal_exec', scopeKey: 'cwd:/repo', remainingMs: 840000, uses: 1, maxUses: null },
      ],
    },
    statusCodes: [
      { code: 200, description: 'Active approval grants returned.' },
      { code: 403, description: 'Restricted to same-machine loopback access.' },
    ],
  },
  {
    id: 'approvals-grant-revoke-post',
    method: 'POST',
    path: '/api/approvals/grants/:id/revoke',
    category: 'settings-security',
    summary: 'Revoke a single active approval grant (loopback only)',
    description: 'Immediately revokes an active scoped approval grant by ID and broadcasts updated state over SSE.',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'string',
        required: true,
        description: 'Approval grant ID (`[A-Za-z0-9_-]+`).',
      },
    ],
    requestExample: {},
    responseExample: { ok: true, status: { approvalGrants: [] } },
    statusCodes: [
      { code: 200, description: 'Grant revoked.' },
      { code: 403, description: 'Restricted to same-machine loopback access.' },
      { code: 404, description: 'Approval grant not found or already expired.' },
      { code: 501, description: 'Approval grants are not enabled.' },
    ],
  },
  {
    id: 'approvals-grants-revoke-all-post',
    method: 'POST',
    path: '/api/approvals/grants/revoke-all',
    category: 'settings-security',
    summary: 'Revoke all active approval grants (loopback only)',
    description: 'Immediately revokes all active scoped approval grants across every service.',
    requestExample: { reason: 'Operator cleared all grants' },
    responseExample: { ok: true, revoked: 2, status: { approvalGrants: [] } },
    statusCodes: [
      { code: 200, description: 'All active grants revoked.' },
      { code: 403, description: 'Restricted to same-machine loopback access.' },
      { code: 501, description: 'Approval grants are not enabled.' },
    ],
  },
  {
    id: 'webhooks-test-post',
    method: 'POST',
    path: '/api/webhooks/test',
    category: 'settings-security',
    summary: 'Send a test alert to configured webhook target(s) (loopback only)',
    description:
      'Sends a test notification via SSRF-hardened pinnedFetch to a specific `targetId` or all enabled alert webhook targets and returns delivery status with redacted errors.',
    requestExample: { targetId: 'wh_01' },
    responseExample: { ok: true, results: [{ id: 'wh_01', type: 'ntfy', ok: true, status: 200 }] },
    statusCodes: [
      { code: 200, description: 'Test alert delivery results returned.' },
      { code: 403, description: 'Restricted to same-machine loopback access.' },
      { code: 501, description: 'Webhook alerts are not enabled.' },
    ],
  },

  // 3. Tokens, Keyring & OAuth Clients
  {
    id: 'token-rotate-post',
    method: 'POST',
    path: '/api/token/rotate',
    category: 'tokens-oauth',
    summary: 'Rotate the legacy path authentication token',
    description:
      'Generates a new high-entropy path token, updates active connector URLs, and returns the newly minted secret once.',
    requestExample: {},
    responseExample: { ok: true, secret: 'lmcp_new_secret_token', status: { tokenVersion: 2 } },
    statusCodes: [{ code: 200, description: 'Token rotated.' }],
  },
  {
    id: 'keyring-rotate-post',
    method: 'POST',
    path: '/api/keyring/rotate',
    category: 'tokens-oauth',
    summary: 'Rotate a Master Keyring key',
    description:
      'Rotates the specified (or active) Master Keyring key secret and optionally revokes existing OAuth sessions.',
    requestExample: { keyId: 'key_default', revokeOAuth: false },
    responseExample: { ok: true, result: { id: 'key_default', secret: 'lmcp_rotated_secret' } },
    statusCodes: [
      { code: 200, description: 'Keyring key rotated.' },
      { code: 501, description: 'Keyring management is not enabled.' },
    ],
  },
  {
    id: 'keyring-add-post',
    method: 'POST',
    path: '/api/keyring/add',
    category: 'tokens-oauth',
    summary: 'Create a new scoped Master Keyring key',
    description: 'Mints a new `lmcp_…` key with optional service and scope restrictions.',
    requestExample: { name: 'CI Read-Only Key', allowedServices: ['folder'], allowedScopes: ['folder:read'] },
    responseExample: { ok: true, result: { id: 'key_2', name: 'CI Read-Only Key', secret: 'lmcp_new_key' } },
    statusCodes: [
      { code: 200, description: 'Keyring key created.' },
      { code: 501, description: 'Keyring management is not enabled.' },
    ],
  },
  {
    id: 'keyring-active-post',
    method: 'POST',
    path: '/api/keyring/active',
    category: 'tokens-oauth',
    summary: 'Set the active primary Master Keyring key',
    description: 'Marks the specified `keyId` as the active default key displayed in connector URLs.',
    requestExample: { keyId: 'key_2' },
    responseExample: { ok: true, result: { activeKeyId: 'key_2' } },
    statusCodes: [
      { code: 200, description: 'Active key updated.' },
      { code: 400, description: 'Missing `keyId` field.' },
      { code: 501, description: 'Keyring management is not enabled.' },
    ],
  },
  {
    id: 'keyring-delete-post',
    method: 'POST',
    path: '/api/keyring/delete',
    category: 'tokens-oauth',
    summary: 'Delete a Master Keyring key',
    description: 'Permanently revokes and removes the specified key from the Master Keyring.',
    requestExample: { keyId: 'key_2' },
    responseExample: { ok: true, result: { deleted: true } },
    statusCodes: [
      { code: 200, description: 'Keyring key deleted.' },
      { code: 400, description: 'Missing `keyId` field.' },
      { code: 501, description: 'Keyring management is not enabled.' },
    ],
  },
  {
    id: 'oauth-pending-decide-post',
    method: 'POST',
    path: '/api/oauth/pending/:id',
    category: 'tokens-oauth',
    summary: 'Approve or deny a pending OAuth 2.1 authorization request',
    description: 'Resolves an awaiting OAuth 2.1 PKCE consent request and optionally narrows the granted scopes.',
    params: [{ name: 'id', in: 'path', type: 'string', required: true, description: 'Pending OAuth request ID.' }],
    requestExample: { approve: true, grantedScopes: ['browser:read', 'folder:read'] },
    responseExample: { ok: true, result: { requestId: 'req_01', approved: true } },
    statusCodes: [
      { code: 200, description: 'OAuth request resolved.' },
      { code: 400, description: 'Missing boolean `approve` field.' },
      { code: 501, description: 'OAuth server is not enabled.' },
    ],
  },
  {
    id: 'oauth-clients-revoke-post',
    method: 'POST',
    path: '/api/oauth/clients/:id/revoke',
    category: 'tokens-oauth',
    summary: 'Revoke an authorized OAuth 2.1 client',
    description: 'Revokes all tokens and client registration state for the specified OAuth client ID.',
    params: [{ name: 'id', in: 'path', type: 'string', required: true, description: 'Registered OAuth client ID.' }],
    requestExample: {},
    responseExample: { ok: true, result: { clientId: 'cli_01', revoked: true } },
    statusCodes: [
      { code: 200, description: 'OAuth client revoked.' },
      { code: 501, description: 'OAuth server is not enabled.' },
    ],
  },

  // 4. Services & Public Tunnel
  {
    id: 'services-enable-post',
    method: 'POST',
    path: '/api/services/:id/enable',
    category: 'services-tunnel',
    summary: 'Enable or disable an individual MCP service',
    description:
      'Starts or stops the specified service plugin (`browser`, `folder`, `terminal`, `desktop`, `download`) and persists its enabled state.',
    params: [{ name: 'id', in: 'path', type: 'string', required: true, description: 'Service ID (`[a-z0-9-]+`).' }],
    requestExample: { enabled: true },
    responseExample: { ok: true, result: { id: 'folder', enabled: true, state: 'running' } },
    statusCodes: [
      { code: 200, description: 'Service enable state updated.' },
      { code: 400, description: 'Missing boolean `enabled` field.' },
      { code: 501, description: 'Service orchestration is not enabled.' },
    ],
  },
  {
    id: 'services-restart-post',
    method: 'POST',
    path: '/api/services/:id/restart',
    category: 'services-tunnel',
    summary: 'Restart an individual MCP service',
    description: 'Restarts a single service in `quick` (default) or `full` mode.',
    params: [{ name: 'id', in: 'path', type: 'string', required: true, description: 'Service ID (`[a-z0-9-]+`).' }],
    requestExample: { mode: 'quick' },
    responseExample: { ok: true, result: { id: 'browser', restarted: true, mode: 'quick' } },
    statusCodes: [
      { code: 200, description: 'Service restarted.' },
      { code: 501, description: 'Service orchestration is not enabled.' },
    ],
  },
  {
    id: 'service-self-repair-post',
    method: 'POST',
    path: '/api/services/:id/self-repair',
    category: 'services-tunnel',
    summary: 'Run deep self-repair for a single MCP service',
    description:
      'Inspects and auto-repairs a single service (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`, or `db`), including sidecar ports, configs/TLS, mounts/watchers, stale sessions, and database/connector health. Allowed even when Read-Only Mode is active. Requires same-machine loopback access.',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'string',
        required: true,
        description: 'Service ID (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`, or `db`).',
      },
    ],
    requestExample: {
      forceKillPortConflict: false,
      switchPort: false,
    },
    responseExample: {
      serviceId: 'desktop',
      label: 'Local Desktop',
      ok: true,
      summary: 'Repaired 1 issue; all checks healthy.',
      checks: [
        {
          id: 'port_conflict',
          label: 'MeshCentral Port 4430',
          status: 'fixed',
          detail: 'Terminated orphaned MeshCentral listener on port 4430.',
          actionTaken: 'Killed orphaned PID 12345.',
        },
      ],
      fixedCount: 1,
      remainingCount: 0,
    },
    statusCodes: [
      { code: 200, description: 'Service self-repair completed (inspect `ok`, `checks`, and `portConflict`).' },
      { code: 400, description: 'Unknown service ID.' },
      { code: 403, description: 'Forbidden: service self-repair is restricted to same-machine loopback access.' },
      { code: 409, description: 'Another Desktop or Download sidecar operation is already in progress.' },
      { code: 501, description: 'Service self-repair is not supported in this mode.' },
    ],
  },
  {
    id: 'services-tray-post',
    method: 'POST',
    path: '/api/services/:id/tray',
    category: 'services-tunnel',
    summary: 'Toggle the system tray icon for a service',
    description: 'Enables or disables the per-service desktop tray icon.',
    params: [{ name: 'id', in: 'path', type: 'string', required: true, description: 'Service ID (`[a-z0-9-]+`).' }],
    requestExample: { enabled: true },
    responseExample: { ok: true, result: { id: 'browser', trayEnabled: true } },
    statusCodes: [
      { code: 200, description: 'Tray preference updated.' },
      { code: 400, description: 'Missing boolean `enabled` field.' },
      { code: 501, description: 'Per-service tray management is not enabled.' },
    ],
  },
  {
    id: 'services-elevated-post',
    method: 'POST',
    path: '/api/services/:id/elevated',
    category: 'services-tunnel',
    summary: 'Toggle Elevated (Administrator) Access for Desktop or Terminal',
    description:
      'Enables or disables Elevated Access (`desktop.input` or `terminal.exec` + `terminal.pty`) via the shared `ElevatedHelper` worker. Strictly restricted to same-machine loopback requests.',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'string',
        required: true,
        description: 'Service ID (`desktop` or `terminal`).',
      },
    ],
    requestExample: { enabled: true, persistTask: false, includeTerminal: false },
    responseExample: {
      ok: true,
      result: { id: 'desktop', allowElevated: true, elevatedHelper: { active: true, method: 'scheduled-task' } },
    },
    statusCodes: [
      { code: 200, description: 'Elevated Access updated.' },
      { code: 400, description: 'Unsupported service ID or missing boolean `enabled` field.' },
      { code: 403, description: 'Forbidden: restricted to same-machine loopback access.' },
      { code: 409, description: 'Cannot enable Elevated Access while Global Read-Only mode is active.' },
      { code: 501, description: 'Elevated Access management is not enabled.' },
    ],
  },
  {
    id: 'elevated-worker-task-post',
    method: 'POST',
    path: '/api/elevated-worker/task',
    category: 'services-tunnel',
    summary: 'Install or remove the prompt-free Windows Elevated Worker Scheduled Task',
    description:
      'Installs or removes the optional Windows Scheduled Task (`LocalMCP-ElevatedWorker`) and Admin-only `worker-policy.json` ceiling. Strictly restricted to Windows same-machine loopback requests.',
    requestExample: { action: 'install', allowElevatedTerminal: false },
    responseExample: {
      ok: true,
      result: { action: 'install', elevatedHelper: { active: false, method: 'none', taskInstalled: true } },
    },
    statusCodes: [
      { code: 200, description: 'Scheduled Task updated.' },
      { code: 400, description: 'Unsupported platform or invalid `action` field.' },
      { code: 403, description: 'Forbidden: restricted to same-machine loopback access.' },
      { code: 409, description: 'Cannot install while Global Read-Only mode is active.' },
      { code: 501, description: 'Elevated Worker Scheduled Task management is not enabled.' },
    ],
  },
  {
    id: 'services-restart-all-post',
    method: 'POST',
    path: '/api/services/restart-all',
    category: 'services-tunnel',
    summary: 'Restart all enabled MCP services',
    description: 'Performs a coordinated `quick` (default) or `full` restart of every enabled service.',
    requestExample: { mode: 'quick' },
    responseExample: { ok: true, result: { mode: 'quick', restarted: ['browser', 'folder', 'terminal'] } },
    statusCodes: [
      { code: 200, description: 'All enabled services restarted.' },
      { code: 501, description: 'Service orchestration is not enabled.' },
    ],
  },
  {
    id: 'tunnel-provider-post',
    method: 'POST',
    path: '/api/tunnel/provider',
    category: 'services-tunnel',
    summary: 'Switch the active public tunnel provider',
    description:
      'Switches between `tailscale`, `cloudflare-quick`, `cloudflare-named`, and `none`. Supports optional Cloudflare Named Tunnel token and hostname updates.',
    requestExample: {
      provider: 'cloudflare-named',
      cloudflareHostname: 'mcp.example.com',
      clearCloudflareToken: false,
    },
    responseExample: {
      ok: true,
      result: { provider: 'cloudflare-named', publicUrl: `${HTTPS_SCHEME}mcp.example.com` },
    },
    statusCodes: [
      { code: 200, description: 'Tunnel provider switched.' },
      { code: 400, description: 'Invalid tunnel provider.' },
      { code: 501, description: 'Tunnel provider switching is not enabled.' },
    ],
  },
  {
    id: 'tunnel-regenerate-post',
    method: 'POST',
    path: '/api/tunnel/regenerate',
    category: 'services-tunnel',
    summary: 'Regenerate the active Quick Tunnel URL',
    description: 'Restarts the active tunnel to mint a fresh public URL (primarily for Cloudflare Quick Tunnels).',
    requestExample: {},
    responseExample: { ok: true, result: { publicUrl: `${HTTPS_SCHEME}random-words.trycloudflare.com` } },
    statusCodes: [
      { code: 200, description: 'Tunnel regenerated.' },
      { code: 501, description: 'Tunnel regeneration is not enabled.' },
    ],
  },

  // 5. Audit & Screenshots
  {
    id: 'telemetry-tools-get',
    method: 'GET',
    path: '/api/telemetry/tools',
    category: 'status-lifecycle',
    summary: 'Query per-tool telemetry aggregates',
    description:
      'Returns per-tool call counts, error rates, average/p95/max latency, and average payload size over the requested time window.',
    params: [
      {
        name: 'hours',
        in: 'query',
        type: 'number',
        required: false,
        description: 'Lookback window in hours (1–720, default 24).',
      },
      {
        name: 'service',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Optional service filter (e.g. browser, folder, terminal, desktop).',
      },
      {
        name: 'limit',
        in: 'query',
        type: 'number',
        required: false,
        description: 'Maximum number of tools to return (1–100, default 15).',
      },
    ],
    requestExample: null,
    responseExample: {
      hours: 24,
      totalCalls: 42,
      totalErrors: 1,
      tools: [
        {
          service: 'folder',
          toolName: 'read_files',
          calls: 18,
          errors: 0,
          errorRate: 0,
          avgMs: 12.4,
          p95Ms: 28.1,
          maxMs: 35,
          avgPayloadBytes: 64,
        },
      ],
    },
    statusCodes: [{ code: 200, description: 'Per-tool telemetry rollups returned.' }],
  },
  {
    id: 'audit-get',
    method: 'GET',
    path: '/api/audit',
    category: 'audit-screenshots',
    summary: 'Query structured audit log entries',
    description: 'Filters and paginates recorded MCP tool calls and security events from the audit log.',
    params: [
      { name: 'service', in: 'query', type: 'string', required: false, description: 'Filter by service ID.' },
      { name: 'tool', in: 'query', type: 'string', required: false, description: 'Filter by tool name.' },
      {
        name: 'outcome',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Filter by outcome (e.g. ok, blocked, error).',
      },
      { name: 'status', in: 'query', type: 'string', required: false, description: 'Filter by HTTP/RPC status.' },
      { name: 'q', in: 'query', type: 'string', required: false, description: 'Free-text search substring.' },
      { name: 'from', in: 'query', type: 'string', required: false, description: 'ISO-8601 start timestamp.' },
      { name: 'to', in: 'query', type: 'string', required: false, description: 'ISO-8601 end timestamp.' },
      { name: 'limit', in: 'query', type: 'number', required: false, description: 'Maximum entries to return.' },
      { name: 'offset', in: 'query', type: 'number', required: false, description: 'Pagination offset.' },
    ],
    requestExample: null,
    responseExample: {
      total: 120,
      entries: [
        {
          id: 'aud_01',
          timestamp: '2026-12-16T03:15:00.000Z',
          service: 'folder',
          tool: 'read_file',
          outcome: 'ok',
          latencyMs: 14,
        },
      ],
    },
    statusCodes: [{ code: 200, description: 'Matching audit entries returned.' }],
  },
  {
    id: 'audit-export-get',
    method: 'GET',
    path: '/api/audit/export',
    category: 'audit-screenshots',
    summary: 'Download audit log as JSONL or CSV',
    description: 'Exports the audit log as an attachment (`local-mcp-audit.jsonl` or `local-mcp-audit.csv`).',
    params: [
      { name: 'format', in: 'query', type: 'string', required: false, description: '`jsonl` (default) or `csv`.' },
    ],
    requestExample: null,
    responseExample: 'application/x-ndjson (or text/csv) attachment containing redacted audit entries.',
    statusCodes: [{ code: 200, description: 'Audit export file returned.' }],
  },
  {
    id: 'audit-clear-post',
    method: 'POST',
    path: '/api/audit/clear',
    category: 'audit-screenshots',
    summary: 'Clear in-memory audit log entries',
    description: 'Clears the active dashboard audit ring buffer and broadcasts a `cleared` SSE event.',
    requestExample: {},
    responseExample: { ok: true, status: { audit: [] } },
    statusCodes: [{ code: 200, description: 'Audit log cleared.' }],
  },
  {
    id: 'screenshots-get',
    method: 'GET',
    path: '/api/screenshots/:id',
    category: 'audit-screenshots',
    summary: 'Fetch a captured screenshot image by ID',
    description:
      'Serves a stored PNG, JPEG, or WebP screenshot from the in-memory Screenshot Gallery with sandboxed CSP headers.',
    params: [
      { name: 'id', in: 'path', type: 'string', required: true, description: 'Screenshot ID (`[A-Za-z0-9_-]+`).' },
    ],
    requestExample: null,
    responseExample: 'Binary image stream (`image/png`, `image/jpeg`, or `image/webp`).',
    statusCodes: [
      { code: 200, description: 'Image bytes returned.' },
      { code: 404, description: 'Screenshot not found.' },
      { code: 415, description: 'Unsupported screenshot media type.' },
    ],
  },
  {
    id: 'screenshots-clear-post',
    method: 'POST',
    path: '/api/screenshots/clear',
    category: 'audit-screenshots',
    summary: 'Clear captured screenshots',
    description: 'Clears all screenshots or only those belonging to `browser` or `desktop`.',
    requestExample: { serviceId: 'browser' },
    responseExample: { ok: true, status: { screenshots: [] } },
    statusCodes: [
      { code: 200, description: 'Screenshots cleared.' },
      { code: 501, description: 'Screenshot gallery is not enabled.' },
    ],
  },

  // 6. LLM Task Agent & Playground
  {
    id: 'agent-status-get',
    method: 'GET',
    path: '/api/agent/status',
    category: 'agent-playground',
    summary: 'Get LLM Task Agent provider availability',
    description: 'Returns cached (or freshly probed when `?force=1`) local runner and cloud LLM provider statuses.',
    params: [
      {
        name: 'force',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Set to `1` to bypass the probe cache.',
      },
    ],
    requestExample: null,
    responseExample: {
      ok: true,
      agent: {
        available: true,
        activeProvider: 'lmstudio',
        activeModel: 'qwen2.5-7b',
        localRunners: [],
        cloudProviders: [],
      },
    },
    statusCodes: [
      { code: 200, description: 'Agent status returned.' },
      { code: 501, description: 'Task agent is not enabled.' },
    ],
  },
  {
    id: 'agent-probe-post',
    method: 'POST',
    path: '/api/agent/probe',
    category: 'agent-playground',
    summary: 'Trigger a fresh probe of local and cloud LLM providers',
    description: 'Re-scans loopback local LLM runners and configured cloud providers, then broadcasts updated status.',
    requestExample: {},
    responseExample: { ok: true, status: { agent: { available: true, activeProvider: 'ollama' } } },
    statusCodes: [
      { code: 200, description: 'Probe completed.' },
      { code: 501, description: 'Task agent is not enabled.' },
    ],
  },
  {
    id: 'agent-secrets-post',
    method: 'POST',
    path: '/api/agent/secrets',
    category: 'agent-playground',
    summary: 'Save or clear cloud LLM provider API keys',
    description:
      'Persists or clears cloud LLM API keys in `~/.local-mcp/config.json`; responses only expose masked values.',
    requestExample: { openrouter: 'sk-or-v1-...', openai: '' },
    responseExample: { ok: true, status: { agent: { cloudProviders: [{ id: 'openrouter', configured: true }] } } },
    statusCodes: [
      { code: 200, description: 'LLM secrets updated.' },
      { code: 501, description: 'LLM secrets management is not enabled.' },
    ],
  },
  {
    id: 'agent-test-post',
    method: 'POST',
    path: '/api/agent/test',
    category: 'agent-playground',
    summary: 'Run a live completion test against an LLM provider',
    description:
      'Sends a lightweight test prompt to the specified `providerId` (or active fallback provider) and measures latency.',
    requestExample: { providerId: 'lmstudio' },
    responseExample: {
      ok: true,
      providerId: 'lmstudio',
      model: 'qwen2.5-7b',
      latencyMs: 312,
      reply: 'OK',
      error: null,
    },
    statusCodes: [
      { code: 200, description: 'Test result returned.' },
      { code: 400, description: 'Unknown `providerId`.' },
      { code: 501, description: 'Task agent testing is not enabled.' },
    ],
  },
  {
    id: 'playground-tools-get',
    method: 'GET',
    path: '/api/playground/tools',
    category: 'agent-playground',
    summary: 'List active MCP tools available in Tool Playground',
    description: 'Collects tool definitions and JSON input schemas from all enabled in-process MCP services.',
    requestExample: null,
    responseExample: {
      tools: [
        {
          service: 'folder',
          name: 'list_mounts',
          description: 'List all currently mounted local folders.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    },
    statusCodes: [{ code: 200, description: 'Tool list returned.' }],
  },
  {
    id: 'playground-invoke-post',
    method: 'POST',
    path: '/api/playground/invoke',
    category: 'agent-playground',
    summary: 'Invoke an MCP tool from Tool Playground',
    description:
      'Dispatches a JSON-RPC `tools/call` request directly to the specified service with loopback operator scopes.',
    requestExample: { service: 'folder', tool: 'list_mounts', arguments: {} },
    responseExample: {
      jsonrpc: '2.0',
      id: 'pg-1765854000000',
      result: { content: [{ type: 'text', text: '{"mounts":[]}' }] },
    },
    statusCodes: [
      { code: 200, description: 'JSON-RPC tool response returned.' },
      { code: 400, description: '`service` and `tool` are required.' },
      { code: 404, description: 'Service not found.' },
      { code: 501, description: 'Playground invocation is not supported for this service.' },
    ],
  },

  // 7. Local Browser
  {
    id: 'playwright-restart-post',
    method: 'POST',
    path: '/api/playwright/restart',
    category: 'local-browser',
    summary: 'Restart the managed Playwright MCP browser process',
    description: 'Stops and respawns the local `@playwright/mcp` child process and broadcasts updated browser status.',
    requestExample: {},
    responseExample: { ok: true, status: { playwright: { running: true, port: 8931 } } },
    statusCodes: [{ code: 200, description: 'Playwright MCP restarted.' }],
  },
  {
    id: 'browser-profiles-get',
    method: 'GET',
    path: '/api/browser/profiles',
    category: 'local-browser',
    summary: 'List named browser profiles for the selected engine',
    description:
      'Lists confined per-engine browser profile directories under `~/.local-mcp/profiles/<engine>/` plus the default profile.',
    requestExample: null,
    responseExample: {
      ok: true,
      engine: 'chrome',
      activeProfile: 'default',
      profiles: [{ name: 'default', path: '~/.local-mcp/chrome-profile', exists: true }],
    },
    statusCodes: [
      { code: 200, description: 'Profiles listed.' },
      { code: 501, description: 'Browser profile management is not enabled.' },
    ],
  },
  {
    id: 'browser-profiles-post',
    method: 'POST',
    path: '/api/browser/profiles',
    category: 'local-browser',
    summary: 'Create a named browser profile for an engine',
    description:
      'Creates a confined, owner-only (`0o700`) named browser profile directory for the specified Playwright engine.',
    requestExample: { engine: 'chrome', name: 'work' },
    responseExample: {
      ok: true,
      engine: 'chrome',
      name: 'work',
      path: '~/.local-mcp/profiles/chrome/work',
      profiles: [],
    },
    statusCodes: [
      { code: 200, description: 'Profile created.' },
      { code: 400, description: 'Invalid engine or profile name.' },
      { code: 501, description: 'Browser profile management is not enabled.' },
    ],
  },
  {
    id: 'browser-profiles-delete-post',
    method: 'POST',
    path: '/api/browser/profiles/delete',
    category: 'local-browser',
    summary: 'Delete a non-default named browser profile',
    description:
      'Deletes a confined non-default named browser profile directory for the specified engine and resets active profile to `default` if it was in use.',
    requestExample: { engine: 'chrome', name: 'work' },
    responseExample: {
      ok: true,
      engine: 'chrome',
      name: 'work',
      deleted: true,
      profiles: [{ name: 'default', path: '~/.local-mcp/chrome-profile', exists: true }],
    },
    statusCodes: [
      { code: 200, description: 'Profile deleted.' },
      { code: 400, description: 'Invalid engine or attempt to delete default profile.' },
      { code: 501, description: 'Browser profile management is not enabled.' },
    ],
  },
  {
    id: 'browser-profiles-delete-by-name',
    method: 'DELETE',
    path: '/api/browser/profiles/:id',
    category: 'local-browser',
    summary: 'Delete a non-default named browser profile by path parameter',
    description:
      'REST alias for `POST /api/browser/profiles/delete`. Deletes a confined non-default named browser profile for the optional `engine` query parameter.',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'string',
        required: true,
        description: 'URL-encoded browser profile name to delete.',
      },
      {
        name: 'engine',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Browser engine (e.g. `chrome`, `edge`, `chromium`).',
      },
    ],
    requestExample: null,
    responseExample: {
      ok: true,
      engine: 'chrome',
      name: 'work',
      deleted: true,
      profiles: [{ name: 'default', path: '~/.local-mcp/chrome-profile', exists: true }],
    },
    statusCodes: [
      { code: 200, description: 'Profile deleted.' },
      { code: 400, description: 'Malformed URL encoding, invalid engine, or attempt to delete default profile.' },
      { code: 501, description: 'Browser profile management is not enabled.' },
    ],
  },
  {
    id: 'browser-launch-cdp-post',
    method: 'POST',
    path: '/api/browser/launch-cdp',
    category: 'local-browser',
    summary: 'Launch local Chrome/Edge detached for CDP attachment',
    description:
      'Loopback-only helper that launches installed Chrome/Edge with `--remote-debugging-port` and a dedicated Chrome 136+-compatible `--user-data-dir`.',
    requestExample: { port: 9222 },
    responseExample: {
      ok: true,
      launched: true,
      pid: 12345,
      endpoint: 'http://127.0.0.1:9222',
    },
    statusCodes: [
      { code: 200, description: 'Launcher executed.' },
      { code: 400, description: 'Invalid CDP port.' },
      { code: 403, description: 'Restricted to loopback requests.' },
      { code: 501, description: 'CDP launcher is not enabled.' },
    ],
  },
  {
    id: 'browser-storage-states-get',
    method: 'GET',
    path: '/api/browser/storage-states',
    category: 'local-browser',
    summary: 'List saved Playwright storageState session files for an engine',
    description:
      'Lists confined `0o600` Playwright `storageState` JSON files stored under `~/.local-mcp/profiles/<engine>/states/`.',
    requestExample: null,
    responseExample: {
      ok: true,
      engine: 'chrome',
      activeStorageState: 'work-auth',
      states: [{ name: 'work-auth', path: '~/.local-mcp/profiles/chrome/states/work-auth.json', sizeBytes: 1024 }],
    },
    statusCodes: [
      { code: 200, description: 'Saved storage states listed.' },
      { code: 501, description: 'Browser storage state management is not enabled.' },
    ],
  },
  {
    id: 'browser-storage-states-export-get',
    method: 'GET',
    path: '/api/browser/storage-states/export',
    category: 'local-browser',
    summary: 'Export a saved Playwright storageState JSON file (loopback only)',
    description:
      'Reads and returns a confined `0o600` Playwright `storageState` JSON object. Restricted to same-machine loopback callers.',
    requestExample: null,
    responseExample: {
      ok: true,
      engine: 'chrome',
      name: 'work-auth',
      state: { cookies: [], origins: [] },
    },
    statusCodes: [
      { code: 200, description: 'Storage state exported.' },
      { code: 400, description: 'Invalid or missing storage state.' },
      { code: 403, description: 'Blocked for non-loopback requests.' },
      { code: 501, description: 'Browser storage state management is not enabled.' },
    ],
  },
  {
    id: 'browser-storage-states-import-post',
    method: 'POST',
    path: '/api/browser/storage-states/import',
    category: 'local-browser',
    summary: 'Import a Playwright storageState JSON session file (loopback only)',
    description:
      'Saves a validated Playwright `storageState` JSON object with `0o600` permissions. Restricted to same-machine loopback callers.',
    requestExample: { engine: 'chrome', name: 'work-auth', state: { cookies: [], origins: [] } },
    responseExample: {
      ok: true,
      engine: 'chrome',
      name: 'work-auth',
      states: [{ name: 'work-auth', path: '~/.local-mcp/profiles/chrome/states/work-auth.json', sizeBytes: 28 }],
    },
    statusCodes: [
      { code: 200, description: 'Storage state imported.' },
      { code: 400, description: 'Invalid engine, name, or JSON state object.' },
      { code: 403, description: 'Blocked for non-loopback requests.' },
      { code: 501, description: 'Browser storage state management is not enabled.' },
    ],
  },
  {
    id: 'browser-storage-states-delete-post',
    method: 'POST',
    path: '/api/browser/storage-states/delete',
    category: 'local-browser',
    summary: 'Delete a saved Playwright storageState session file',
    description:
      'Deletes a confined `storageState` JSON file for the specified engine and clears `storageStateName` if it was active.',
    requestExample: { engine: 'chrome', name: 'work-auth' },
    responseExample: {
      ok: true,
      engine: 'chrome',
      name: 'work-auth',
      deleted: true,
      states: [],
    },
    statusCodes: [
      { code: 200, description: 'Storage state deleted.' },
      { code: 400, description: 'Invalid engine or state name.' },
      { code: 501, description: 'Browser storage state management is not enabled.' },
    ],
  },

  // 8. Local Folder
  {
    id: 'folder-mounts-replace-post',
    method: 'POST',
    path: '/api/folder/mounts',
    category: 'local-folder',
    summary: 'Replace the full list of mounted folders',
    description: 'Replaces all configured Local Folder mounts after path-safety validation.',
    requestExample: { mounts: [{ path: 'C:\\Projects\\local-mcp', readOnly: false }] },
    responseExample: { ok: true, result: { mounts: [{ name: 'local-mcp', readOnly: false }] } },
    statusCodes: [
      { code: 200, description: 'Mounts replaced.' },
      { code: 400, description: 'Missing `mounts` array.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-mounts-pick-post',
    method: 'POST',
    path: '/api/folder/mounts/pick',
    category: 'local-folder',
    summary: 'Open the native OS folder picker to add a mount',
    description:
      'Launches the desktop folder chooser dialog on the host machine and adds the selected directory if confirmed.',
    requestExample: {},
    responseExample: { ok: true, result: { cancelled: false, added: { name: 'my-repo', readOnly: false } } },
    statusCodes: [
      { code: 200, description: 'Folder picker completed.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-mounts-add-post',
    method: 'POST',
    path: '/api/folder/mounts/add',
    category: 'local-folder',
    summary: 'Mount a local directory by path',
    description: 'Validates and adds a local filesystem path as a named workspace mount.',
    requestExample: { path: 'C:\\Projects\\demo', readOnly: true },
    responseExample: { ok: true, result: { name: 'demo', readOnly: true } },
    statusCodes: [
      { code: 200, description: 'Folder mount added.' },
      { code: 400, description: 'Missing `path` field.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-mounts-remove-post',
    method: 'POST',
    path: '/api/folder/mounts/remove',
    category: 'local-folder',
    summary: 'Remove a mounted folder by name',
    description: 'Unmounts the named folder from Local Folder without deleting any files on disk.',
    requestExample: { name: 'demo' },
    responseExample: { ok: true, result: { removed: 'demo' } },
    statusCodes: [
      { code: 200, description: 'Folder mount removed.' },
      { code: 400, description: 'Missing `name` field.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-security-post',
    method: 'POST',
    path: '/api/folder/security',
    category: 'local-folder',
    summary: 'Update Local Folder security settings',
    description:
      'Updates `readOnly`, `secretGuardEnabled`, `shellEnabled`, `enableOpenApi`, and `disabledTools` for Local Folder.',
    requestExample: { readOnly: false, secretGuardEnabled: true, shellEnabled: false, disabledTools: [] },
    responseExample: { ok: true, result: { readOnly: false, secretGuardEnabled: true } },
    statusCodes: [
      { code: 200, description: 'Folder security settings updated.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-presets-post',
    method: 'POST',
    path: '/api/folder/presets',
    category: 'local-folder',
    summary: 'Save operator-allowlisted command presets',
    description: 'Replaces the allowlisted `folder_run_preset` command list for Local Folder.',
    requestExample: { presets: [{ id: 'test', label: 'Run Tests', command: 'npm', args: ['test'] }] },
    responseExample: { ok: true, result: { count: 1 } },
    statusCodes: [
      { code: 200, description: 'Presets saved.' },
      { code: 400, description: 'Missing `presets` array.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-presets-run-post',
    method: 'POST',
    path: '/api/folder/presets/run',
    category: 'local-folder',
    summary: 'Run an operator-allowlisted Local Folder preset',
    description: 'Executes a saved Local Folder command preset from the dashboard (`shell: false`).',
    requestExample: { presetId: 'preset_test', mount: 'repo' },
    responseExample: { ok: true, result: { ok: true, preset: 'test', mount: 'repo', stdout: '', stderr: '' } },
    statusCodes: [
      { code: 200, description: 'Preset executed.' },
      { code: 400, description: 'Missing `presetId` or no mounted folder available.' },
      { code: 403, description: 'Blocked in Read-Only mode.' },
      { code: 404, description: 'Preset not found.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-presets-suggest-get',
    method: 'GET',
    path: '/api/folder/presets/suggest',
    category: 'local-folder',
    summary: 'Suggest command presets from a mounted project',
    description:
      'Inspects manifest files (such as `package.json`) in the specified mount to suggest safe preset commands.',
    params: [{ name: 'mount', in: 'query', type: 'string', required: false, description: 'Mount name to inspect.' }],
    requestExample: null,
    responseExample: { ok: true, result: { suggestions: [{ id: 'ci', command: 'npm', args: ['run', 'ci'] }] } },
    statusCodes: [
      { code: 200, description: 'Preset suggestions returned.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-jobs-stop-post',
    method: 'POST',
    path: '/api/folder/jobs/:id/stop',
    category: 'local-folder',
    summary: 'Stop a running Local Folder preset job',
    description: 'Terminates an active background preset execution by job ID.',
    params: [
      { name: 'id', in: 'path', type: 'string', required: true, description: 'Running job ID (`[A-Za-z0-9_-]+`).' },
    ],
    requestExample: {},
    responseExample: { ok: true, result: { stopped: true } },
    statusCodes: [
      { code: 200, description: 'Job stop requested.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-index-rebuild',
    method: 'POST',
    path: '/api/folder/index/rebuild',
    category: 'local-folder',
    summary: 'Rebuild Local Folder semantic search index',
    description: 'Rebuilds the Local Folder BM25 + optional vector semantic search index for one mount or all mounts.',
    requestExample: { mount: 'my-repo' },
    responseExample: { ok: true, result: { enabled: true, embeddingsMode: 'none', mounts: [] } },
    statusCodes: [
      { code: 200, description: 'Index rebuilt.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-snapshots-get',
    method: 'GET',
    path: '/api/folder/snapshots',
    category: 'local-folder',
    summary: 'List pre-edit Undo snapshots with unified diffs',
    description:
      'Returns recent file-modification snapshots along with computed added/removed line counts and unified diff patches.',
    requestExample: null,
    responseExample: {
      snapshots: [
        {
          id: 'snap_01',
          timestamp: '2026-12-16T03:20:00.000Z',
          tool: 'edit_file',
          mountName: 'local-mcp',
          relPath: 'README.md',
          reverted: false,
          addedLines: 3,
          removedLines: 1,
          diff: '--- local-mcp/README.md\n+++ local-mcp/README.md\n...',
        },
      ],
    },
    statusCodes: [
      { code: 200, description: 'Snapshot list returned.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },
  {
    id: 'folder-snapshots-revert-post',
    method: 'POST',
    path: '/api/folder/snapshots/:id/revert',
    category: 'local-folder',
    summary: 'Revert a file to a recorded pre-edit snapshot',
    description:
      'Restores the file captured by snapshot `:id` (also accepts the alias `/api/folder/snapshots/:id/rollback`). Pass `force: true` to overwrite even if the file changed since the edit.',
    params: [
      { name: 'id', in: 'path', type: 'string', required: true, description: 'Snapshot ID (`[A-Za-z0-9_-]+`).' },
    ],
    requestExample: { force: false },
    responseExample: { ok: true, result: { id: 'snap_01', reverted: true } },
    statusCodes: [
      { code: 200, description: 'Snapshot reverted.' },
      { code: 501, description: 'Local Folder service is not enabled.' },
    ],
  },

  // 9. Local Terminal
  {
    id: 'terminal-stream-get',
    method: 'GET',
    path: '/api/terminal/stream',
    category: 'local-terminal',
    summary: 'Stream live PTY output over SSE',
    description:
      'Replays the buffered PTY output for session `id` and streams live output chunks as `event: data` SSE frames.',
    params: [
      { name: 'id', in: 'query', type: 'string', required: true, description: 'Active PTY terminal session ID.' },
    ],
    requestExample: null,
    responseExample: 'text/event-stream\n\nevent: data\ndata: {"chunk":"PS C:\\\\> "}\n\n',
    statusCodes: [
      { code: 200, description: 'Terminal SSE stream established.' },
      { code: 404, description: 'Terminal session not found.' },
      { code: 503, description: 'Too many SSE clients connected.' },
    ],
  },
  {
    id: 'terminal-input-post',
    method: 'POST',
    path: '/api/terminal/input',
    category: 'local-terminal',
    summary: 'Write raw keyboard input to a PTY session',
    description: 'Sends keystrokes or command text to an active interactive terminal session.',
    requestExample: { id: 'term_01', data: 'npm test\r' },
    responseExample: { ok: true },
    statusCodes: [
      { code: 200, description: 'Input written.' },
      { code: 404, description: 'Terminal session not found.' },
    ],
  },
  {
    id: 'terminal-resize-post',
    method: 'POST',
    path: '/api/terminal/resize',
    category: 'local-terminal',
    summary: 'Resize an active PTY terminal session',
    description: 'Updates the columns and rows of the specified PTY session (defaults: 120×32).',
    requestExample: { id: 'term_01', cols: 120, rows: 32 },
    responseExample: { ok: true },
    statusCodes: [
      { code: 200, description: 'Terminal resized.' },
      { code: 404, description: 'Terminal session not found.' },
    ],
  },
  {
    id: 'terminal-settings-post',
    method: 'POST',
    path: '/api/terminal/settings',
    category: 'local-terminal',
    summary: 'Update Local Terminal settings',
    description: 'Updates Local Terminal security, read-only, default shell, and task-agent settings.',
    requestExample: { readOnly: false, disabledTools: [] },
    responseExample: { ok: true, result: { readOnly: false } },
    statusCodes: [
      { code: 200, description: 'Terminal settings updated.' },
      { code: 501, description: 'Local Terminal service is not enabled.' },
    ],
  },
  {
    id: 'terminal-presets-post',
    method: 'POST',
    path: '/api/terminal/presets',
    category: 'local-terminal',
    summary: 'Save operator-allowlisted Local Terminal command presets',
    description: 'Replaces the allowlisted `terminal_run_preset` command list for Local Terminal.',
    requestExample: { presets: [{ id: 'preset_test', name: 'test', command: 'npm', args: ['test'] }] },
    responseExample: { ok: true, result: { presets: [] } },
    statusCodes: [
      { code: 200, description: 'Presets saved.' },
      { code: 400, description: 'Missing `presets` array or invalid/duplicate preset.' },
      { code: 501, description: 'Local Terminal service is not enabled.' },
    ],
  },
  {
    id: 'terminal-presets-run-post',
    method: 'POST',
    path: '/api/terminal/presets/run',
    category: 'local-terminal',
    summary: 'Run an operator-allowlisted Local Terminal preset',
    description: 'Executes a saved Local Terminal command preset from the dashboard (`shell: false`).',
    requestExample: { presetId: 'preset_test' },
    responseExample: { ok: true, result: { ok: true, preset: 'test', cwd: '.', stdout: '', stderr: '' } },
    statusCodes: [
      { code: 200, description: 'Preset executed.' },
      { code: 400, description: 'Missing `presetId`.' },
      { code: 403, description: 'Blocked in Read-Only mode.' },
      { code: 404, description: 'Preset not found.' },
      { code: 501, description: 'Local Terminal service is not enabled.' },
    ],
  },
  {
    id: 'terminal-sessions-kill-post',
    method: 'POST',
    path: '/api/terminal/sessions/kill',
    category: 'local-terminal',
    summary: 'Terminate an active terminal session',
    description: 'Kills the specified PTY session and its entire child process tree.',
    requestExample: { sessionId: 'term_01' },
    responseExample: { ok: true, result: { killed: true } },
    statusCodes: [
      { code: 200, description: 'Terminal session terminated.' },
      { code: 501, description: 'Local Terminal service is not enabled.' },
    ],
  },

  // 10. Local Desktop & Remote Access
  {
    id: 'desktop-settings-post',
    method: 'POST',
    path: '/api/desktop/settings',
    category: 'local-desktop',
    summary: 'Update Local Desktop and MeshCentral settings',
    description:
      'Persists Local Desktop settings including Read-Only mode, tool toggles, and nested `meshcentral` remote-access configuration.',
    requestExample: { readOnly: false, meshcentral: { enabled: true, defaultDurationMinutes: 60 } },
    responseExample: { ok: true, result: { readOnly: false } },
    statusCodes: [
      { code: 200, description: 'Desktop settings updated.' },
      { code: 501, description: 'Local Desktop service is not enabled.' },
    ],
  },
  {
    id: 'desktop-remote-devices-get',
    method: 'GET',
    path: '/api/desktop/remote/devices',
    category: 'local-desktop',
    summary: 'List enrolled MeshCentral devices',
    description: 'Returns enrolled MeshAgent devices and identifies which node corresponds to the local host.',
    requestExample: null,
    responseExample: {
      agentEnrolled: true,
      agentOnline: true,
      localNodeId: 'node//local-host-id',
      devices: [{ nodeId: 'node//local-host-id', name: 'WORKSTATION', online: true, isLocalHost: true }],
    },
    statusCodes: [
      { code: 200, description: 'Device list returned.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
    ],
  },
  {
    id: 'desktop-remote-shares-get',
    method: 'GET',
    path: '/api/desktop/remote/shares',
    category: 'local-desktop',
    summary: 'List active remote desktop share links',
    description:
      'Returns metadata for active MeshCentral share links on this host (bearer URLs and tokens are omitted).',
    requestExample: null,
    responseExample: {
      nodeId: 'node//local-host-id',
      shares: [{ shareId: 'shr_01', guestName: 'Local MCP User', expiresAt: '2026-12-16T04:30:00.000Z' }],
    },
    statusCodes: [
      { code: 200, description: 'Active shares returned.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
    ],
  },
  {
    id: 'desktop-remote-logs-get',
    method: 'GET',
    path: '/api/desktop/remote/logs',
    category: 'local-desktop',
    summary: 'Fetch recent redacted MeshCentral process logs',
    description: 'Returns up to 200 recent redacted log lines from the supervised MeshCentral sidecar.',
    params: [
      {
        name: 'limit',
        in: 'query',
        type: 'number',
        required: false,
        description: 'Number of log lines (1–200, default: 100).',
      },
    ],
    requestExample: null,
    responseExample: { ok: true, lines: ['[info] MeshCentral HTTP/HTTPS server running on port 4430'] },
    statusCodes: [
      { code: 200, description: 'Logs returned.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
    ],
  },
  {
    id: 'desktop-remote-launch-post',
    method: 'POST',
    path: '/api/desktop/remote/launch',
    category: 'local-desktop',
    summary: 'Mint a browser remote-desktop share link',
    description:
      'Creates an auto-login MeshCentral browser share URL pinned to this local host. Blocked when Read-Only Mode is active.',
    requestExample: {},
    responseExample: {
      ok: true,
      shareId: 'shr_01',
      url: `${HTTPS_SCHEME}${LOOPBACK_HOST}:4430/meshrelay.ashx?...`,
      expiresAt: '2026-12-16T04:30:00.000Z',
    },
    statusCodes: [
      { code: 200, description: 'Share link minted.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
      { code: 503, description: 'MeshCentral sidecar or local agent unavailable.' },
    ],
  },
  {
    id: 'desktop-remote-revoke-post',
    method: 'POST',
    path: '/api/desktop/remote/revoke',
    category: 'local-desktop',
    summary: 'Revoke a single remote desktop share link',
    description:
      'Immediately revokes an active MeshCentral share by `shareId`. Allowed even in Read-Only Mode as a kill switch.',
    requestExample: { shareId: 'shr_01' },
    responseExample: { ok: true, shareId: 'shr_01' },
    statusCodes: [
      { code: 200, description: 'Share revoked.' },
      { code: 400, description: 'Invalid or missing `shareId`.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
    ],
  },
  {
    id: 'desktop-remote-revoke-all-post',
    method: 'POST',
    path: '/api/desktop/remote/revoke-all',
    category: 'local-desktop',
    summary: 'Revoke all active remote desktop share links',
    description:
      'Emergency kill switch that revokes every active MeshCentral share link on this host. Allowed in Read-Only Mode.',
    requestExample: {},
    responseExample: { ok: true, revoked: 2 },
    statusCodes: [
      { code: 200, description: 'All shares revoked.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
      { code: 503, description: 'MeshCentral unavailable.' },
    ],
  },
  {
    id: 'desktop-remote-restart-post',
    method: 'POST',
    path: '/api/desktop/remote/restart',
    category: 'local-desktop',
    summary: 'Restart the MeshCentral sidecar process',
    description: 'Revokes active shares, stops MeshCentral, waits for port release, and restarts the sidecar.',
    requestExample: {},
    responseExample: { ok: true, state: 'running', port: 4430 },
    statusCodes: [
      { code: 200, description: 'MeshCentral restarted.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
      { code: 503, description: 'Failed to restart MeshCentral.' },
    ],
  },
  {
    id: 'desktop-remote-install-agent-post',
    method: 'POST',
    path: '/api/desktop/remote/install-agent',
    category: 'local-desktop',
    summary: 'Install the local MeshAgent service',
    description: 'Loopback-only one-click installer that enrols this host with the local MeshCentral server.',
    requestExample: {},
    responseExample: { ok: true, installed: true },
    statusCodes: [
      { code: 200, description: 'MeshAgent installed.' },
      { code: 400, description: 'Blocked from non-loopback client or installation failed.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
    ],
  },
  {
    id: 'desktop-remote-uninstall-agent-post',
    method: 'POST',
    path: '/api/desktop/remote/uninstall-agent',
    category: 'local-desktop',
    summary: 'Uninstall the local MeshAgent service',
    description: 'Loopback-only uninstaller that removes the local MeshAgent service from this host.',
    requestExample: {},
    responseExample: { ok: true, uninstalled: true },
    statusCodes: [
      { code: 200, description: 'MeshAgent uninstalled.' },
      { code: 400, description: 'Blocked from non-loopback client or uninstall failed.' },
      { code: 501, description: 'Remote Desktop (MeshCentral) is not enabled.' },
    ],
  },

  // 11. Local Download
  {
    id: 'download-status-get',
    method: 'GET',
    path: '/api/download/status',
    category: 'local-download',
    summary: 'Get Local Download sidecar and queue status',
    description:
      'Returns MDM sidecar health, active downloads, aggregate speed, queues, categories, free disk space, and Read-Only status.',
    requestExample: null,
    responseExample: {
      ok: true,
      mdm: { state: 'running', installed: true },
      downloads: [],
      speed: 0,
      queues: [],
      categories: [],
      freeDiskBytes: 128849018880,
      readOnly: false,
    },
    statusCodes: [
      { code: 200, description: 'Download status returned.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-logs-get',
    method: 'GET',
    path: '/api/download/logs',
    category: 'local-download',
    summary: 'Fetch recent redacted MDM sidecar logs',
    description: 'Returns up to 250 recent redacted log lines from the managed MDM sidecar.',
    params: [
      {
        name: 'limit',
        in: 'query',
        type: 'number',
        required: false,
        description: 'Number of log lines (1–250, default: 100).',
      },
    ],
    requestExample: null,
    responseExample: { ok: true, lines: [`[mdm] IPC listener ready on ${LOOPBACK_HOST}:49152`] },
    statusCodes: [
      { code: 200, description: 'MDM logs returned.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-settings-post',
    method: 'POST',
    path: '/api/download/settings',
    category: 'local-download',
    summary: 'Update Local Download settings',
    description:
      'Persists Local Download settings (default folder, allowed folders, protocol gates, disk floor, read-only, tool toggles).',
    requestExample: { readOnly: false, defaultDir: 'C:\\Users\\User\\Downloads' },
    responseExample: { ok: true, result: { ok: true } },
    statusCodes: [
      { code: 200, description: 'Download settings updated.' },
      { code: 400, description: 'Validation failed.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-install-post',
    method: 'POST',
    path: '/api/download/install',
    category: 'local-download',
    summary: 'Install or update the portable MDM sidecar',
    description: 'Loopback-only checksum-verified downloader that installs the portable MDM binary.',
    requestExample: { version: 'latest' },
    responseExample: { ok: true, installedPath: '~/.local-mcp/bin/mdm/mdm.exe' },
    statusCodes: [
      { code: 200, description: 'MDM sidecar installed.' },
      { code: 400, description: 'Blocked from non-loopback client or install failed.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-self-check-post',
    method: 'POST',
    path: '/api/download/self-check',
    category: 'local-download',
    summary: 'Run MDM binary self-check diagnostics',
    description: 'Executes `mdm --self-check` to verify binary integrity, helper tools, and IPC readiness.',
    requestExample: {},
    responseExample: { ok: true, checks: { binary: 'ok', helpers: 'ok' } },
    statusCodes: [
      { code: 200, description: 'Self-check completed.' },
      { code: 400, description: 'Self-check reported an error.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-update-helpers-post',
    method: 'POST',
    path: '/api/download/update-helpers',
    category: 'local-download',
    summary: 'Update MDM media and archive helper binaries',
    description: 'Loopback-only trigger to update optional MDM helper binaries.',
    requestExample: {},
    responseExample: { ok: true, updated: true },
    statusCodes: [
      { code: 200, description: 'Helpers updated.' },
      { code: 400, description: 'Blocked from non-loopback client or update failed.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-restart-post',
    method: 'POST',
    path: '/api/download/restart',
    category: 'local-download',
    summary: 'Restart the MDM sidecar process',
    description: 'Stops and restarts the managed MDM sidecar and broadcasts updated download state.',
    requestExample: {},
    responseExample: { ok: true, state: 'running' },
    statusCodes: [
      { code: 200, description: 'MDM sidecar restarted.' },
      { code: 400, description: 'Restart rejected.' },
      { code: 500, description: 'Unexpected restart failure.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-pick-folder-post',
    method: 'POST',
    path: '/api/download/pick-folder',
    category: 'local-download',
    summary: 'Open the native OS folder picker for download destination',
    description: 'Loopback-only native folder chooser returning the selected directory path for download settings.',
    requestExample: {},
    responseExample: { ok: true, path: 'C:\\Users\\User\\Downloads' },
    statusCodes: [
      { code: 200, description: 'Folder selection returned.' },
      { code: 400, description: 'Blocked from non-loopback client or cancelled.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-add-post',
    method: 'POST',
    path: '/api/download/add',
    category: 'local-download',
    summary: 'Queue a new download from the dashboard',
    description: 'Validates URL safety and destination confinement, then adds a download job to MDM.',
    requestExample: {
      url: `${HTTPS_SCHEME}example.com/archive.zip`,
      name: 'archive.zip',
      category: 'Compressed',
      later: false,
    },
    responseExample: { ok: true, id: 'dl_01' },
    statusCodes: [
      { code: 200, description: 'Download queued.' },
      { code: 400, description: 'Invalid URL, disallowed destination, or Read-Only Mode active.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-action-post',
    method: 'POST',
    path: '/api/download/action',
    category: 'local-download',
    summary: 'Perform an action on one or more downloads',
    description:
      'Executes a control action (such as `pause`, `resume`, `cancel`, or `remove`) on the specified download IDs.',
    requestExample: { action: 'pause', ids: ['dl_01'] },
    responseExample: { ok: true, action: 'pause', ids: ['dl_01'] },
    statusCodes: [
      { code: 200, description: 'Action executed.' },
      { code: 400, description: 'Invalid action or IDs.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  {
    id: 'download-queue-post',
    method: 'POST',
    path: '/api/download/queue',
    category: 'local-download',
    summary: 'Control a download queue (start or stop)',
    description: 'Starts or stops the named (or default) MDM download queue.',
    requestExample: { action: 'start', queue: 'default' },
    responseExample: { ok: true, action: 'start', queue: 'default' },
    statusCodes: [
      { code: 200, description: 'Queue command executed.' },
      { code: 400, description: 'Invalid queue action.' },
      { code: 501, description: 'Local Download service is not enabled.' },
    ],
  },
  // 12. Local Connector
  {
    id: 'connector-state-get',
    method: 'GET',
    path: '/api/connector/state',
    category: 'local-connector',
    summary: 'Get Local Connector dashboard state',
    description: 'Returns redacted connections, health badges, telemetry, settings, and active tool metadata.',
    requestExample: null,
    responseExample: { ok: true, enabled: false, connections: [] },
    statusCodes: [
      { code: 200, description: 'Connector state returned.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-settings-post',
    method: 'POST',
    path: '/api/connector/settings',
    category: 'local-connector',
    summary: 'Update Local Connector service settings',
    description:
      'Updates service-level Local Connector settings (readOnly, defaultTimeoutMs, maxResponseBytes, defaultRateLimitPerMin, maxRetries, disabledTools, enableOpenApi, taskAgent).',
    requestExample: { readOnly: true, defaultTimeoutMs: 15000 },
    responseExample: { ok: true, result: { ok: true } },
    statusCodes: [
      { code: 200, description: 'Connector settings updated.' },
      { code: 400, description: 'Invalid settings payload.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-connections-post',
    method: 'POST',
    path: '/api/connector/connections',
    category: 'local-connector',
    summary: 'Create or update a Local Connector connection (non-secret fields)',
    description: 'Upserts non-secret connection configuration while preserving any stored secrets.',
    requestExample: {
      id: 'github',
      name: 'GitHub',
      preset: 'github',
      kind: 'api',
      baseUrl: `${HTTPS_SCHEME}api.github.com`,
    },
    responseExample: { ok: true, connection: { id: 'github', name: 'GitHub' } },
    statusCodes: [
      { code: 200, description: 'Connection saved.' },
      { code: 400, description: 'Invalid connection configuration.' },
      { code: 403, description: 'Blocked local port or metadata target.' },
      { code: 409, description: 'Connection conflict.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-secrets-post',
    method: 'POST',
    path: '/api/connector/secrets',
    category: 'local-connector',
    summary: 'Set or replace write-only credentials for a connection',
    description:
      'Stores API tokens, Basic Auth credentials, OAuth client secrets, or webhook URLs without echoing secrets back.',
    requestExample: { id: 'github', secrets: { token: 'ghp_example' } },
    responseExample: { ok: true, connection: { id: 'github', hasSecret: true } },
    statusCodes: [
      { code: 200, description: 'Secrets updated.' },
      { code: 400, description: 'Invalid connection ID or secret payload.' },
      { code: 403, description: 'Blocked webhook URL.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-delete-post',
    method: 'POST',
    path: '/api/connector/delete',
    category: 'local-connector',
    summary: 'Delete a Local Connector connection',
    description: 'Permanently removes a connection and its stored credentials.',
    requestExample: { id: 'github' },
    responseExample: { ok: true, deleted: true, id: 'github' },
    statusCodes: [
      { code: 200, description: 'Connection deleted.' },
      { code: 400, description: 'Unknown connection ID.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-toggle-post',
    method: 'POST',
    path: '/api/connector/toggle',
    category: 'local-connector',
    summary: 'Enable or disable a Local Connector connection',
    description: 'Toggles whether a configured connection can be invoked by MCP tools.',
    requestExample: { id: 'github', enabled: true },
    responseExample: { ok: true, connection: { id: 'github', enabled: true } },
    statusCodes: [
      { code: 200, description: 'Connection toggled.' },
      { code: 400, description: 'Unknown connection ID.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-test-post',
    method: 'POST',
    path: '/api/connector/test',
    category: 'local-connector',
    summary: 'Test a Local Connector connection',
    description:
      'Runs a read-only GET connectivity check (or webhook URL validation) and updates the live health badge.',
    requestExample: { id: 'github' },
    responseExample: { ok: true, id: 'github', status: 200, durationMs: 120 },
    statusCodes: [
      { code: 200, description: 'Connection test succeeded.' },
      { code: 503, description: 'Connection test failed.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-actions-post',
    method: 'POST',
    path: '/api/connector/actions',
    category: 'local-connector',
    summary: 'Upsert or delete a Saved Action on a connection',
    description: 'Adds, updates, or deletes a named Saved Action template for `connection_action_run`.',
    requestExample: {
      connectionId: 'github',
      op: 'upsert',
      action: { id: 'list-issues', name: 'List Issues', method: 'GET', pathTemplate: '/repos/{owner}/{repo}/issues' },
    },
    responseExample: { ok: true, connection: { id: 'github' } },
    statusCodes: [
      { code: 200, description: 'Saved Action updated.' },
      { code: 400, description: 'Invalid Saved Action or connection ID.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-oauth-disconnect-post',
    method: 'POST',
    path: '/api/connector/oauth/disconnect',
    category: 'local-connector',
    summary: 'Disconnect OAuth 2.0 tokens for a connection',
    description: 'Performs best-effort provider token revocation and clears stored OAuth tokens locally.',
    requestExample: { id: 'google' },
    responseExample: { ok: true, disconnected: true, id: 'google' },
    statusCodes: [
      { code: 200, description: 'OAuth disconnected.' },
      { code: 400, description: 'Unknown connection ID.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-mcp-status-get',
    method: 'GET',
    path: '/api/connector/mcp/status',
    category: 'local-connector',
    summary: 'List federated external MCP servers and live connection states',
    description:
      'Returns runtime status, tool counts, and restart telemetry for all configured mcp-stdio and mcp-http connections.',
    requestExample: null,
    responseExample: {
      ok: true,
      servers: [{ id: 'github-mcp', kind: 'mcp-stdio', state: 'connected', toolCount: 12 }],
    },
    statusCodes: [
      { code: 200, description: 'Federated MCP server status returned.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-mcp-refresh-post',
    method: 'POST',
    path: '/api/connector/mcp/refresh',
    category: 'local-connector',
    summary: 'Refresh tool catalogue for a federated external MCP server',
    description:
      'Connects (if idle) and re-fetches tools/list from the specified external MCP server, rebuilding projected tools.',
    requestExample: { id: 'github-mcp' },
    responseExample: { ok: true, id: 'github-mcp', toolCount: 12 },
    statusCodes: [
      { code: 200, description: 'MCP tool catalogue refreshed.' },
      { code: 400, description: 'Invalid connection ID or upstream failure.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  {
    id: 'connector-mcp-disconnect-post',
    method: 'POST',
    path: '/api/connector/mcp/disconnect',
    category: 'local-connector',
    summary: 'Disconnect an active federated external MCP server',
    description: 'Closes the upstream MCP transport and terminates any stdio child process tree.',
    requestExample: { id: 'github-mcp' },
    responseExample: { ok: true, disconnected: true, id: 'github-mcp' },
    statusCodes: [
      { code: 200, description: 'Federated MCP server disconnected.' },
      { code: 400, description: 'Invalid connection ID.' },
      { code: 501, description: 'Local Connector service is not enabled.' },
    ],
  },
  // 13. Local DB
  {
    id: 'db-state-get',
    method: 'GET',
    path: '/api/db/state',
    category: 'local-db',
    summary: 'Get Local DB dashboard state',
    description: 'Returns redacted database connections, health badges, telemetry, settings, and active tool metadata.',
    requestExample: null,
    responseExample: { ok: true, enabled: false, connections: [] },
    statusCodes: [
      { code: 200, description: 'Local DB state returned.' },
      { code: 501, description: 'Local DB service is not enabled.' },
    ],
  },
  {
    id: 'db-settings-post',
    method: 'POST',
    path: '/api/db/settings',
    category: 'local-db',
    summary: 'Update Local DB service settings',
    description:
      'Updates service-level Local DB settings (enabled, readOnly, defaultMaxRows, defaultTimeoutMs, disabledTools, enableOpenApi).',
    requestExample: { readOnly: true, defaultMaxRows: 200 },
    responseExample: { ok: true, result: { ok: true } },
    statusCodes: [
      { code: 200, description: 'Local DB settings updated.' },
      { code: 400, description: 'Invalid settings payload.' },
      { code: 501, description: 'Local DB service is not enabled.' },
    ],
  },
  {
    id: 'db-connections-post',
    method: 'POST',
    path: '/api/db/connections',
    category: 'local-db',
    summary: 'Create or update a Local DB connection',
    description: 'Upserts a SQLite, PostgreSQL, or MySQL connection configuration while preserving any stored secrets.',
    requestExample: { id: 'analytics', name: 'Analytics SQLite', driver: 'sqlite', filePath: '/data/analytics.db' },
    responseExample: { ok: true, connection: { id: 'analytics', driver: 'sqlite' } },
    statusCodes: [
      { code: 200, description: 'Database connection saved.' },
      { code: 400, description: 'Invalid connection configuration.' },
      { code: 501, description: 'Local DB service is not enabled.' },
    ],
  },
  {
    id: 'db-secrets-post',
    method: 'POST',
    path: '/api/db/secrets',
    category: 'local-db',
    summary: 'Set or replace write-only credentials for a database connection',
    description: 'Updates write-only password or connectionString secrets for a named PostgreSQL or MySQL connection.',
    requestExample: { id: 'pg-main', secrets: { password: 'example-password' } },
    responseExample: {
      ok: true,
      connection: { id: 'pg-main', secretsConfigured: { password: true, connectionString: false } },
    },
    statusCodes: [
      { code: 200, description: 'Database secrets updated.' },
      { code: 400, description: 'Invalid connection ID or secret payload.' },
      { code: 501, description: 'Local DB service is not enabled.' },
    ],
  },
  {
    id: 'db-delete-post',
    method: 'POST',
    path: '/api/db/delete',
    category: 'local-db',
    summary: 'Delete a Local DB connection',
    description: 'Removes a configured database connection and its stored secrets.',
    requestExample: { id: 'analytics' },
    responseExample: { ok: true, deleted: true, id: 'analytics' },
    statusCodes: [
      { code: 200, description: 'Database connection deleted.' },
      { code: 400, description: 'Invalid request.' },
      { code: 501, description: 'Local DB service is not enabled.' },
    ],
  },
  {
    id: 'db-toggle-post',
    method: 'POST',
    path: '/api/db/toggle',
    category: 'local-db',
    summary: 'Enable or disable a Local DB connection',
    description: 'Toggles whether agents may query a named database connection.',
    requestExample: { id: 'analytics', enabled: true },
    responseExample: { ok: true, connection: { id: 'analytics', enabled: true } },
    statusCodes: [
      { code: 200, description: 'Database connection toggled.' },
      { code: 400, description: 'Connection not found.' },
      { code: 501, description: 'Local DB service is not enabled.' },
    ],
  },
  {
    id: 'db-test-post',
    method: 'POST',
    path: '/api/db/test',
    category: 'local-db',
    summary: 'Test connectivity for a Local DB connection',
    description: 'Runs a read-only connectivity check and returns server version and latency.',
    requestExample: { id: 'analytics' },
    responseExample: { ok: true, connectionId: 'analytics', driver: 'sqlite', version: 'SQLite 3.49.0', latencyMs: 2 },
    statusCodes: [
      { code: 200, description: 'Database connection succeeded.' },
      { code: 501, description: 'Local DB service is not enabled.' },
      { code: 503, description: 'Database connection test failed.' },
    ],
  },
];
