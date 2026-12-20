# Local Connector Service — Implementation Plan

## Goal
Add a sixth service, **Local Connector** (`id: connector`, route `/connector`, dashboard `/connector`, scopes `connector:read` / `connector:write`). It stores connections to third-party REST, GraphQL and webhook APIs (Discord, Zapier, Make, n8n, Google APIs, GitHub, Slack, Notion, Airtable, or a custom API) that authenticate with an API key, bearer token, basic auth or OAuth 2.0. AI clients use these connections through MCP tools. The service and each connection can be turned on/off from the dashboard.

**Feasibility: high.** The service plugs into the existing `McpServiceBase` + `ServiceRegistry` pattern. Gateway routing (`resolveByPath`) and OAuth scope aggregation (`getAllScopes`) are already dynamic. The task agent reuses `runLlmToolLoop()`. Outbound HTTP reuses `pinnedFetch`, which needs a small extension.

## Decisions agreed during the interview

| # | Decision |
|---|----------|
| Q1 | Secrets stored **in plaintext** in `config.json` → `services.connector.connections[].secrets`, the same way `agentSecrets` is stored. They are stripped from public snapshots. |
| Q2 | Private, LAN and loopback targets are **allowed** (e.g. a self-hosted n8n). See the hard guard below. |
| Q3 | `connection_add` over MCP creates the connection but **does not accept secrets**. It returns a dashboard link for entering them. The call needs approval. |
| Q4 | OAuth: **Authorization Code + PKCE** using a loopback dashboard redirect, plus **Client Credentials**. Refresh tokens are rotated automatically. |
| Q5 | Presets: Discord, Zapier, Make, n8n, Google APIs, GitHub, Slack, Notion, Airtable, Generic REST, Generic GraphQL (plus Generic Webhook). Each has a **Test** button. |
| Q6 | Read-Only allows only GET/HEAD/OPTIONS and GraphQL queries. Each connection has its own `readOnly` and `requireApproval: 'off' \| 'writes' (default) \| 'always'`. An optional `pathAllowlist` **bypasses the connection's `readOnly` and `requireApproval` only**. Service-level and Global Read-Only still apply. |
| Q7 | Tools: core, helper, synthetic and task-agent tools (listed below). No MCP App panel and no `describe_api` in v1. |
| Q7b | `connection_webhook_add` accepts the webhook URL over MCP (needs approval). The URL is stored as a secret and masked as host + `/…` in output and audit entries. |
| Q8 | Naming and dashboard sections as listed in Q8. |
| Q9 | Response cap 1 MB (configurable up to 10 MB), 30 s timeout, `Set-Cookie` dropped, secret values scrubbed from responses, 60 requests/min per connection by default. |

## User Review Required

> [!WARNING]
> **Hard guard (not optional):** even though private targets are allowed, `connection_call_api` will **reject loopback targets on local-mcp's own ports**: gateway `8932`, dashboard `8933`, Playwright `8931`, MeshCentral `4430`, and the MDM IPC port taken from `state.json`. Without this, a remote MCP client over Funnel could use Connector to reach the loopback-only dashboard API and get around its trust boundary. The blocked ports are worked out from the live config, not hardcoded.

> [!IMPORTANT]
> **Default state:** the service ships **disabled** (`enabled: false`) and has to be turned on from `/` or `/connector`. This matches the Download service's opt-in posture.

> [!NOTE]
> The OAuth redirect URI shown in the dashboard is `http://127.0.0.1:<dashboardPort>/connector/oauth/callback`. You need to register it in each provider's developer console (Google "Desktop/Web" client, Discord, GitHub, Slack, Notion, Airtable). OAuth start/callback only works from the host machine because those routes are loopback-only.

## Open Questions
None blocking. Provider header versions (e.g. `Notion-Version`, `X-GitHub-Api-Version`) and OAuth endpoint URLs will be checked with Context7 / the provider docs during implementation.

---

## Architecture

```mermaid
flowchart LR
  C["MCP client"] --> G["Gateway :8932 /connector/mcp"]
  G --> S["LocalConnectorService"]
  S --> T["tools.js / task-agent.js"]
  T --> P["policy.js (write detection, allowlist, approval)"]
  T --> H["http-client.js (auth injection, caps, scrub)"]
  H --> O["oauth.js (refresh single-flight)"]
  H --> F["ssrf-guard pinnedFetch (allowPrivate + self-port block)"]
  F --> API["Third-party API"]
  D["Dashboard :8933 /connector"] --> CS["connection-store.js"]
  D -->|"/connector/oauth/start, /callback"| O
  CS --> SS["settings-store services.connector"]
```

### Call decision order (`policy.decide()`)
1. Connection missing or `enabled: false` → error.
2. `isWrite` = method not in {GET, HEAD, OPTIONS}, or the GraphQL document contains a `mutation` or `subscription` operation (comments and strings are stripped before the keyword scan).
3. `isWrite && (globalReadOnly || service.readOnly)` → blocked.
4. `allowlisted = matchAllowlist(conn.pathAllowlist, method, path)`. Entries look like `GET /users/*` or `* /channels/123/messages`. `*` matches one path segment and `**` matches any number of segments.
5. `isWrite && conn.readOnly && !allowlisted` → blocked.
6. `!allowlisted && (requireApproval === 'always' || (requireApproval === 'writes' && isWrite))` → `ctx.requestApproval()`.
7. Per-connection token-bucket rate limit → `429`-style error.

---

## Proposed Changes

### Data model — `settings-store.js` [MODIFY]

```js
/**
 * @typedef {Object} ConnectorConnection
 * @property {string} id                     // slug ^[a-z0-9][a-z0-9-]{0,47}$
 * @property {string} name
 * @property {string} presetId               // 'discord' | ... | 'generic-rest' | 'generic-graphql' | 'generic-webhook'
 * @property {'rest'|'graphql'|'webhook'} kind
 * @property {string} baseUrl                // http(s) only, no credentials in URL
 * @property {boolean} enabled
 * @property {boolean} readOnly
 * @property {'off'|'writes'|'always'} requireApproval
 * @property {string[]} pathAllowlist
 * @property {Record<string,string>} defaultHeaders   // non-secret only; Authorization/Cookie rejected
 * @property {number} rateLimitPerMin
 * @property {ConnectorAuth} auth
 * @property {ConnectorSecrets} secrets      // stripped from public snapshot
 * @property {string} createdAt
 * @property {string} updatedAt
 *
 * @typedef {{ type: 'none'|'apiKey'|'bearer'|'basic'|'oauth2',
 *   apiKey?: { in: 'header'|'query', name: string, prefix?: string },
 *   oauth2?: { grant: 'authorization_code'|'client_credentials', authorizeUrl?: string, tokenUrl: string,
 *              scopes: string[], clientId: string, usePkce: boolean,
 *              tokenAuthMethod: 'client_secret_post'|'client_secret_basic',
 *              extraAuthParams?: Record<string,string> } }} ConnectorAuth
 *
 * @typedef {{ apiKey?: string, username?: string, password?: string, clientSecret?: string,
 *   accessToken?: string, refreshToken?: string, expiresAt?: number, webhookUrl?: string }} ConnectorSecrets
 *
 * @typedef {Object} ConnectorServiceSettings
 * @property {boolean} enabled  @property {boolean} trayEnabled  @property {boolean} readOnly
 * @property {string[]} disabledTools  @property {boolean} enableOpenApi
 * @property {number} maxResponseBytes  // default 1_048_576, clamp 16 KB..10 MB
 * @property {number} timeoutMs         // default 30_000, clamp 1 s..120 s
 * @property {number} defaultRateLimitPerMin // default 60
 * @property {TaskAgentSettings} [taskAgent]
 * @property {ConnectorConnection[]} connections // max 100
 */
```

- Add `DEFAULT_CONNECTOR_SETTINGS`, `mergeConnectorSettings()`, `services.connector` to defaults, merging and patching, and `'connector'` to `VALID_SETUP_PAGE_IDS`.
- `getPublic()` / redacted snapshot: replace each `secrets` with `secretsConfigured: { apiKey: true, ... }` (booleans only), and add `oauthConnected` plus `expiresAt`.
- Secret patches only via a dedicated `setConnectorSecrets(id, patch)`. An empty string clears a secret; `undefined` leaves it unchanged (same as the `agentSecrets` semantics).

### Outbound HTTP — `ssrf-guard.js` [MODIFY]
> [!NOTE]
> This file has uncommitted local changes. The edits will be layered on top of them.

- `pinnedFetch` / `pinnedHttpGet`: widen `method` to `'GET'|'HEAD'|'POST'|'PUT'|'PATCH'|'DELETE'|'OPTIONS'`. Return response `headers` (filtered). Redirects: follow for GET/HEAD only; 307/308 re-send the body only to the same origin.
- New options: `allowPrivate?: boolean` (skips the private-IP rejection but keeps DNS pinning) and `blockedLoopbackPorts?: Set<number>` (rejects when a resolved IP is loopback or a host-local interface **and** the port is in the set). Both are checked again on every redirect hop.
- Existing callers are unaffected because the defaults stay as they are.

---

### New module — `src/local-connector/`

#### [NEW] presets.js
A frozen `CONNECTOR_PRESETS` catalog. Each entry has `{ id, name, kind, baseUrl, baseUrlEditable, authTypes[], apiKey?, oauth2?, defaultHeaders, test?: { method, path }, docsUrl, graphqlPath? }`.

| Preset | Base URL | Auth | Test |
|---|---|---|---|
| discord | `https://discord.com/api/v10` | bearer `Bot ` prefix / OAuth2 (`identify guilds`) | `GET /users/@me` |
| zapier | webhook `hooks.zapier.com` | webhook URL | — |
| make | `https://{zone}.make.com/api/v2` (editable) + webhook | apiKey `Authorization: Token …` | `GET /users/me` |
| n8n | `http://127.0.0.1:5678/api/v1` (editable) + webhook | apiKey `X-N8N-API-KEY` | `GET /workflows?limit=1` |
| google | `https://www.googleapis.com` | OAuth2 (`access_type=offline`, `prompt=consent`) / apiKey query `key` | `GET /oauth2/v3/userinfo` |
| github | `https://api.github.com` (+ `/graphql`) | bearer / OAuth2 | `GET /user` |
| slack | `https://slack.com/api` | bearer / OAuth2 v2 | `GET /auth.test` |
| notion | `https://api.notion.com/v1` + `Notion-Version` | bearer / OAuth2 (basic token auth) | `GET /users/me` |
| airtable | `https://api.airtable.com/v0` | bearer PAT / OAuth2 (PKCE) | `GET /meta/whoami` |
| generic-rest / generic-graphql / generic-webhook | user | any | optional |

#### [NEW] connection-store.js
CRUD over `settingsStore.update({ services: { connector } })`, with validation: slug ids, unique names, http(s) URLs only, no userinfo in URLs, header names and values free of CR/LF and control characters, forbidden header names (`Authorization`, `Cookie`, `Host`, `Proxy-*`), and caps on list lengths. Also provides `toPublic(conn)` (redacted) and `maskWebhookUrl(url)` → `https://hooks.zapier.com/…`.

#### [NEW] policy.js
`isWriteMethod()`, `detectGraphqlOperationType(doc)`, `matchAllowlist()`, `decide({ conn, method, path, isGraphqlMutation, serviceReadOnly, globalReadOnly })` → `{ allowed, reason?, needsApproval, isWrite, allowlisted }`, `sanitizeConnectorArgsForAudit()`, and `TokenBucket`.

#### [NEW] oauth.js
- `startAuthorization(conn, redirectUri)` → `{ url, state }`. Creates a 32-byte `state` and a PKCE S256 verifier, kept in an in-memory `Map` with a 10-minute TTL (max 20 pending). Only one pending flow per connection.
- `handleCallback({ code, state, error })` checks `state` with constant-time compare and removes it after use, then exchanges the code through `pinnedFetch` POST form (`client_secret_post` / `_basic`) and stores the tokens.
- `getAccessToken(conn)` refreshes when `expiresAt - 60 s < now`, using a single-flight `Map<connId, Promise>`, and stores any rotated refresh token. For client credentials, it fetches the token on demand and caches it.
- `http-client` retries once after a forced refresh if the API returns `401`.

#### [NEW] http-client.js
`executeRequest({ conn, method, path, query, headers, body, json, signal })`:
- Joins `baseUrl` and `path`. The resolved URL **must keep the connection's origin**; absolute URLs and `..` escapes are rejected.
- Injects auth (header, query, basic or bearer from the OAuth token). Merges `defaultHeaders`, then the caller's headers (forbidden names rejected).
- Calls `pinnedFetch` with `allowPrivate: true`, `blockedLoopbackPorts`, `maxBytes`, `timeoutMs` and `signal`.
- Shapes the response as `{ status, ok, headers (no set-cookie), contentType, body: parsed JSON | text (truncated with marker) | base64 summary for binary, truncated, bytes, durationMs }`.
- Scrubs every secret value of 8+ characters from the body and headers, replacing it with `[REDACTED]`.

#### [NEW] tools.js — `createConnectorTools(deps)`

| Tool | Cat. | Scope | RO-allowed | Notes |
|---|---|---|---|---|
| `connections_list` | read | read | ✓ | redacted, filter by enabled/preset |
| `connection_get` | read | read | ✓ | redacted, includes OAuth status and allowlist |
| `connection_presets_list` | read | read | ✓ | catalog |
| `connection_add` | write | write | ✗ | no secrets; approval; returns `dashboardUrl` to finish setup |
| `connection_update` | write | write | ✗ | non-secret fields only; approval |
| `connection_delete` | write | write | ✗ | approval, `destructiveHint` |
| `connection_toggle` | write | write | ✗ | approval |
| `connection_webhook_add` | write | write | ✗ | accepts URL; approval; stored as secret; masked |
| `connection_test` | read | read | ✓ | runs the preset test endpoint (GET) |
| `connection_call_api` | write | write | conditional | `policy.decide()`; in RO only GET/HEAD/OPTIONS |
| `connection_graphql` | write | write | conditional | `{ query, variables, operationName }`; mutations are writes |
| `connection_paginate` | read* | read | conditional | follows `Link rel=next`, `next`/`cursor` JSON fields or `page` param; `maxPages ≤ 20`; GET only |
| `connection_batch_call` | write | write | conditional | ≤ 20 calls, concurrency 4, each one passes through `decide()` separately |
| `connection_webhook_send` | write | write | ✗ | POST JSON to a webhook connection (counts as a write) |
| `connection_oauth_status` | read | read | ✓ | connected/expired/scopes |
| `connection_oauth_start` | read | read | ✓ | returns `http://127.0.0.1:<port>/connector?connect=<id>` (no secrets) |

#### [NEW] task-agent.js — `connector_run_task`
Copied from the `download_run_task` pattern. The outer call requires approval. Inner tools: `connections_list, connection_get, connection_presets_list, connection_test, connection_oauth_status, connection_call_api, connection_graphql, connection_paginate, connection_batch_call, connection_webhook_send`. Tools that change configuration (add, update, delete, toggle, webhook_add, oauth_start) are **excluded**. Unlike Download, inner calls **still apply each connection's `requireApproval`** and are not auto-approved.

#### [NEW] service.js — `LocalConnectorService extends McpServiceBase`
Same shape as `LocalDownloadService`: `_sanitizeAuditArgs` (headers/body/webhook URL masked), telemetry (`totalRequests, apiCalls, writesBlocked, approvalsRequested, oauthRefreshes, bytesIn`), and `getStatus().details.connections` (count enabled/total).

#### [NEW] dashboard-view.js — `renderConnectorDashboardView()`
Sections: Setup Guide · Overview (Security Posture first) · Connections (table: name/preset/kind/enabled toggle/RO/approval/OAuth state; Add/Edit form; Test, Connect (OAuth), Disconnect and Delete buttons; secret inputs are write-only `type=password` showing "configured") · Presets · Security (caps, rate limit, read-only) · Per-Tool Access · Task Agent (`renderTaskAgentSectionHtml()`) · Audit (`.table-wrap`). Styles are added only to `common.scss`. Client widgets listen for `lmcp:view-refreshed`.

---

### Wiring [MODIFY]

| File | Change |
|---|---|
| `orchestrator.js` | Construct and register `LocalConnectorService`. Provide `getConnectorDashboardState`, `updateConnectorSettings`, `connectorUpsert`, `connectorSetSecrets`, `connectorDelete`, `connectorToggle`, `connectorTest`, `connectorOauthStart/Callback/Disconnect`. Compute `blockedLoopbackPorts` from config and state. `notifyToolsListChanged()` on changes. |
| `dashboard-server.js` | `GET /connector`; `GET /api/connector/state`; `POST /api/connector/{settings,connections,secrets,delete,toggle,test,oauth/disconnect}`; `GET /connector/oauth/start?id=`, `GET /connector/oauth/callback` (loopback-only, CSRF/origin checks matching existing POST routes). |
| `api-docs-catalog.js` | Add all new `/api/connector/*` routes (required by the CI route-parity test). |
| `dashboard-shell.js` | Nav entry for Local Connector (if the nav list is hardcoded). |
| `unified-mcp.js` | `VALID_SERVICE_IDS += 'connector'`; tool-profile mapping (counted as network/open-world, like browser/download). |
| `audit-formatter.js` | Prefix regex adds `connection\|connector`. |
| `doctor.js`, `tui/views/overview.js`, `bin/local-mcp.js` status | Include `connector`. |
| `shared-dashboard-view.js` | Overview card + enable toggle for the new service. |
| `scripts/build-pages.mjs`, `README.md`, `spec/architecture.md`, `spec/requirements.md` | Docs. |
| `tests/shared/desktop-tray.test.js` | Add `connector` to the service list. |

No new npm dependencies (native `crypto`, `fetch`-free pinned `node:https`, `zod` already in use).

---

## Verification Plan

### Automated Tests (new `tests/local-connector/`)
- `policy.test.js`: write detection, GraphQL mutation detection (including comments and strings), allowlist globbing, the full `decide()` precedence table (global RO > service RO > allowlist > conn RO > approval).
- `http-client.test.js`: a local `node:http` server on an ephemeral port covers auth injection for each type, origin-escape rejection, forbidden headers, the response cap and truncation marker, `Set-Cookie` removal, secret scrubbing, rejection of self-port loopback targets (8932/8933 equivalents passed in), cross-origin redirect stripping auth, and the timeout.
- `oauth.test.js`: a mock token server covers PKCE S256, state TTL and one-time use, code exchange (post/basic), refresh single-flight with concurrent calls, rotated refresh token persistence, and 401 → refresh → retry once.
- `connector-tools.test.js`: CRUD tools redact secrets, `connection_add` refuses secret fields, `webhook_add` masking, RO-mode visibility, approval gating, `batch_call` / `paginate` bounds, `connector_run_task` inner-tool allowlist.
- `connector-dashboard.test.js`: view render, API routes, loopback-only OAuth routes, public snapshot never contains secrets.
- Extend `tests/security/adversarial.test.js`: secret leak checks across `/api/settings`, audit entries and tool outputs.

Commands:
```powershell
node --test tests/local-connector/
npm run format; npm run build; npm run ci
```

### Manual Verification
1. Enable Local Connector on `/`, then open `/connector`.
2. Add a GitHub connection with a PAT, click **Test** and confirm `200` with your login.
3. Add a Google connection with a client ID and secret, register the shown redirect URI, click **Connect**, and confirm "Connected". Call `GET /oauth2/v3/userinfo` through `connection_call_api`.
4. Add a Discord webhook through `connection_webhook_add`, send a message, and confirm the audit log shows a masked URL.
5. Turn on service Read-Only and confirm a POST is blocked while GET still works.

## Delivery phases
1. Settings model and redaction, plus the `pinnedFetch` extension (with tests).
2. `policy.js`, `http-client.js`, `connection-store.js`, `presets.js` (with tests).
3. `oauth.js` and the dashboard OAuth routes (with tests).
4. `tools.js`, `task-agent.js`, `service.js`, orchestrator wiring.
5. Dashboard view, API catalog, nav/overview/doctor/TUI/docs.
6. `npm run ci`, `spec/context.md` entry, commit `00242 Add Local Connector service`, push.
