# Local Connector Service — Implementation Plan (v2)

## Goal
Add a sixth service, **Local Connector** (`id: connector`, route `/connector`, dashboard `/connector`, scopes `connector:read` / `connector:write`). It stores connections to third-party REST, GraphQL and webhook APIs (Discord, Zapier, Make, n8n, Google APIs, GitHub, Slack, Notion, Airtable, or a custom API) authenticated with an API key, bearer token, basic auth or OAuth 2.0. AI clients use these connections through MCP tools and dashboard-defined Saved Actions. The service and each connection can be toggled on/off from the dashboard.

**Feasibility: high.** Plugs directly into `McpServiceBase` + `ServiceRegistry`. Gateway routing (`resolveByPath`) and OAuth scope aggregation (`getAllScopes`) are already dynamic. The task agent reuses `runLlmToolLoop()`. Outbound HTTP reuses `pinnedFetch` (with a small scoped extension), approvals reuse `ApprovalQueue` scoped time-boxed grants (`00241`), and webhook formatting/redaction reuses `src/shared/webhook-notifier.js`.

## Decisions agreed during the interviews

| # | Decision |
|---|----------|
| Q1 | Secrets stored **in plaintext** in `config.json` → `services.connector.connections[].secrets`, like `agentSecrets`. Stripped from `getPublic()` snapshots; partial dashboard updates never wipe existing secrets. |
| Q2 | Private, LAN and loopback targets are **allowed** (e.g. self-hosted n8n), subject to the hard guard below. |
| Q3 | `connection_add` over MCP creates the connection but **rejects secret fields**. Returns a dashboard link (built from active dashboard port/origin) to finish setup. Requires approval (`grantable: false`). |
| Q4 | OAuth: **Authorization Code + PKCE** via loopback dashboard redirect, plus **Client Credentials**. Automatic refresh-token rotation with single-flight locking. |
| Q5 | Presets: Discord, Zapier, Make, n8n, Google APIs, GitHub, Slack, Notion, Airtable, Generic REST, Generic GraphQL, Generic Webhook. Each has a **Test** button. |
| Q6 | Read-Only allows GET/HEAD/OPTIONS and GraphQL queries only. Each connection has `readOnly`, `requireApproval: 'off' \| 'writes' (default) \| 'always'`, and an optional `pathAllowlist` that **bypasses only that connection's `readOnly` and `requireApproval`**. Service-level and Global Read-Only always apply. |
| Q7 | Core, helper, synthetic, Saved Action, and task-agent tools (18 tools total + `connector_run_task`). No MCP App panel and no `describe_api` in v1. |
| Q7b | `connection_webhook_add` accepts the webhook URL over MCP (approval-gated, `grantable: false`), stores it as a secret, and masks it with `redactWebhookText()` / host + `/…`. |
| Q8 | Service id `connector`, route `/connector`, dashboard `/connector`, scopes `connector:read` / `connector:write`. |
| Q9 | Response cap 1 MB (configurable 16 KB–10 MB), 30 s timeout, `Set-Cookie` dropped, 60 req/min default per connection. |
| R1 | **Scoped ApprovalQueue grants:** `scopeKey: connector:<connId>:<read|write>`; `connection_add`, `connection_update`, `connection_delete`, `connection_toggle`, and `connection_webhook_add` are **non-grantable** (`grantable: false`). |
| R2 | **Self-port & metadata hard guard:** block local-mcp's own ports (live getter) on loopback (`127.0.0.0/8`, `::1`), wildcard (`0.0.0.0`, `::`), IPv4-mapped IPv6 (`::ffff:127.x.x.x`), and host-local LAN IPs (`os.networkInterfaces()`). **Always** block cloud metadata IPs (`169.254.169.254`, `fd00:ec2::254`). |
| R3 | **Saved Actions:** dashboard-defined `actions[]` per connection (`id`, `name`, `description`, `method`, `pathTemplate`, `defaultHeaders`, `defaultBody`, `readOnly`, `requireApproval`), exposed via `connection_action_list` / `connection_action_run`. |
| R4 | **Reliability & scrubbing:** scrub plain (>=8 chars) **and encoded** secret forms (URL-encoded, Base64 Basic Auth, JSON-escaped); feed connector secrets into `RestRouter`'s `getRedactSecrets`; retry max 2 times (≤ 5 s `Retry-After` / backoff) on `429`/`502`/`503`/`504` for **GET/HEAD/OPTIONS only**; track in-memory health metadata (`lastTestedAt`, `lastTestOk`, `lastUsedAt`, `lastError`). |
| R5 | **Webhook reuse:** `connection_webhook_send` sends raw JSON by default, or optional `template` mode reusing `buildWebhookRequest()` from `src/shared/webhook-notifier.js` (Discord embed, Telegram, ntfy, generic HMAC-SHA256); always reuses `redactWebhookText()`. |
| R6 | **Unified MCP `toolProfile`:** include `connector` in `all`, `readonly` (only `readOnlyHint: true` tools), `ops`, and `custom`; leave `code`, `web`, and `minimal` unchanged. |

## User Review Required

> [!WARNING]
> **Hard guard (non-negotiable):** `allowPrivate: true` rejects (1) cloud metadata IPs (`169.254.169.254`, `fd00:ec2::254`) on all ports, and (2) local-mcp's own live ports (gateway `8932`, dashboard `8933`, Playwright `8931`, MeshCentral `4430`, dynamic MDM IPC port from `state.json`) on loopback, `0.0.0.0`/`::`, IPv4-mapped IPv6, and host LAN IPs (`os.networkInterfaces()`). Checked on **every** DNS resolution, redirect hop, webhook add, and webhook send.

> [!IMPORTANT]
> **Default state:** ships **disabled** (`enabled: false`) until turned on in `/` or `/connector`.

> [!NOTE]
> OAuth redirect URI is `http://127.0.0.1:<dashboardPort>/connector/oauth/callback` (built from live dashboard port). Register it in each provider's console. OAuth start/callback routes are loopback-only.

## Open Questions
None blocking. Provider header versions (`Notion-Version`, `X-GitHub-Api-Version`) and OAuth quirks will be verified via Context7 / provider docs during implementation.

---

## Architecture

```mermaid
flowchart LR
  C["MCP client"] --> G["Gateway :8932 /connector/mcp"]
  G --> S["LocalConnectorService"]
  S --> T["tools.js / task-agent.js"]
  T --> P["policy.js (normalize, GraphQL, allowlist, ApprovalQueue grants)"]
  T --> H["http-client.js (auth, retry GET, caps, encoded scrub)"]
  H --> O["oauth.js (single-flight refresh, provider quirks)"]
  H --> W["webhook-notifier.js (redactWebhookText, buildWebhookRequest)"]
  H --> F["ssrf-guard pinnedFetch (allowPrivate + hostnames + self-ports + IMDS)"]
  F --> API["Third-party / LAN API"]
  D["Dashboard :8933 /connector"] --> CS["connection-store.js"]
  D -->|"/connector/oauth/start, /callback (no CSRF gate on callback)"| O
  CS --> SS["settings-store services.connector"]
```

### Call decision order (`policy.decide()`)
1. Connection missing or `enabled: false` → error.
2. Normalize path (`decodeURIComponent` safely, collapse `//`, resolve `.`/`..`, reject encoded `%2f`/`%5c`/control chars and traversal).
3. `isWrite` = method ∉ `{GET, HEAD, OPTIONS}`, OR body is a GraphQL `mutation`/`subscription` (including GraphQL POSTs sent via `connection_call_api`, batched arrays `[{ query }]`, and `application/graphql`). Comments and strings are stripped before scanning; **unparseable/ambiguous GraphQL fails closed as a write**.
4. `isWrite && (globalReadOnly || service.readOnly)` → blocked.
5. `allowlisted = matchAllowlist(conn.pathAllowlist, method, normalizedPath)` (`*` = 1 segment, `**` = N segments; query strings ignored during matching unless explicitly configured).
6. Effective `connReadOnly` / `connApproval` = action override (for Saved Actions) ?? connection setting.
7. `isWrite && connReadOnly && !allowlisted` → blocked.
8. `!allowlisted && (connApproval === 'always' || (connApproval === 'writes' && isWrite))` → `ctx.requestApproval()` with `scopeKey: connector:<connId>:<isWrite ? 'write' : 'read'>` and short critical fields (`connectionId`, `method`, `path`) **first** in the 200-char `argsSummary`.
9. Per-connection token-bucket rate limit → error.

---

## Proposed Changes

### Data model — `src/shared/settings-store.js` [MODIFY]

```js
/**
 * @typedef {Object} ConnectorAction
 * @property {string} id                 // slug ^[a-z0-9][a-z0-9-]{0,47}$
 * @property {string} name
 * @property {string} [description]
 * @property {'GET'|'HEAD'|'POST'|'PUT'|'PATCH'|'DELETE'|'OPTIONS'} method
 * @property {string} pathTemplate       // e.g. '/channels/{channelId}/messages'
 * @property {Record<string,string>} [defaultHeaders]
 * @property {unknown} [defaultBody]
 * @property {boolean} [readOnly]        // optional override (cannot bypass Global/Service RO)
 * @property {'off'|'writes'|'always'} [requireApproval]
 *
 * @typedef {Object} ConnectorConnection
 * @property {string} id                 // slug ^[a-z0-9][a-z0-9-]{0,47}$
 * @property {string} name
 * @property {string} presetId           // 'discord'|...|'generic-rest'|'generic-graphql'|'generic-webhook'
 * @property {'rest'|'graphql'|'webhook'} kind
 * @property {'ntfy'|'discord'|'telegram'|'generic'} [webhookTemplateType]
 * @property {string} baseUrl            // http(s) only, no credentials in URL
 * @property {boolean} enabled
 * @property {boolean} readOnly
 * @property {'off'|'writes'|'always'} requireApproval
 * @property {string[]} pathAllowlist
 * @property {ConnectorAction[]} actions // max 50 per connection
 * @property {Record<string,string>} defaultHeaders // non-secret; Authorization/Cookie/Host/Proxy-* rejected
 * @property {number} rateLimitPerMin
 * @property {ConnectorAuth} auth
 * @property {ConnectorSecrets} secrets  // stripped from getPublic()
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
 *   accessToken?: string, refreshToken?: string, expiresAt?: number, webhookUrl?: string,
 *   webhookSecret?: string, chatId?: string }} ConnectorSecrets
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

- Add `DEFAULT_CONNECTOR_SETTINGS`, `mergeConnectorSettings()` (preserves existing `secrets` when a patch omits them — never wipes secrets on partial dashboard edits), `'connector'` to `VALID_SETUP_PAGE_IDS`, and `'connector'` support in `resolveTaskAgentSettings()`.
- Update `getPublic()` to strip `services.connector.connections[].secrets` (replacing with `secretsConfigured: Record<string, boolean>`, `oauthConnected`, `expiresAt`) **while preserving existing `webhooks`, `agentSecrets`, `tunnelSecrets`, and `playwrightExtensionToken` stripping**.
- Dedicated atomic secret update helper (`setConnectorSecrets(id, patch)`): empty string clears a field; `undefined` leaves it unchanged. Per-connection merge avoids races between concurrent OAuth token refreshes.

### Outbound HTTP — `src/shared/ssrf-guard.js` [MODIFY]
> [!NOTE]
> Verify current diff in `ssrf-guard.js` before editing and layer cleanly on top of any local changes.

- Widen `method` to `'GET'|'HEAD'|'POST'|'PUT'|'PATCH'|'DELETE'|'OPTIONS'`. Return filtered response `headers` (drop `set-cookie`).
- Redirects: follow for `GET`/`HEAD` only (`307`/`308` re-send body only to same origin; cross-origin strips `authorization`, `cookie`, `proxy-authorization`).
- New options (defaults unchanged so existing callers including `webhook-notifier.js` are unaffected):
  - `allowPrivate?: boolean`: skips private-IP rejection **and** the internal-hostname block (`localhost`, `*.localhost`, `*.local`, `*.internal`, `*.ts.net`), while keeping DNS pinning.
  - `blockedLocalPorts?: Set<number> | (() => Set<number>)`: live getter evaluated on every DNS resolution and redirect hop. Rejects target if port is in the set and any resolved IP is loopback (`127.0.0.0/8`, `::1`), wildcard (`0.0.0.0`, `::`), IPv4-mapped IPv6 of any of those, or any host-local IP returned by `os.networkInterfaces()`.
  - `blockMetadataIps?: boolean` (defaults to `true` when `allowPrivate: true`): always rejects `169.254.169.254` and `fd00:ec2::254` (and IPv4-mapped forms) even with `allowPrivate: true`.
- Sanitize `validateOutboundUrl()` error strings with `redactWebhookText()` so embedded Telegram/Discord/Slack path tokens never leak in errors.

---

### New module — `src/local-connector/`

#### [NEW] `presets.js`
Frozen `CONNECTOR_PRESETS` catalog: `discord`, `zapier`, `make` (`{zone}.make.com`), `n8n` (`http://127.0.0.1:5678/api/v1`), `google` (`access_type=offline`, `prompt=consent`), `github` (+ `/graphql`), `slack` (handles `oauth.v2.access` `{ ok: false }` on HTTP 200), `notion` (`Notion-Version`, basic token auth), `airtable` (PKCE), `generic-rest`, `generic-graphql`, `generic-webhook`. Each defines `{ id, name, kind, baseUrl, baseUrlEditable, authTypes[], apiKey?, oauth2?, defaultHeaders, test?: { method, path }, docsUrl, graphqlPath?, webhookTemplateType? }`.

#### [NEW] `connection-store.js`
CRUD over `settingsStore.update(...)` with strict validation: slug IDs, unique names, `http(s)` URLs only, no userinfo in URLs, header names/values free of CR/LF/control chars, forbidden header names (`Authorization`, `Cookie`, `Host`, `Proxy-*`), `actions[]` caps & `pathTemplate` syntax validation (`{param}` only), list caps, plus `toPublic(conn)` (redacted) and `maskWebhookUrl(url)` (reusing `redactWebhookText()`). Also maintains in-memory `healthMap` (`lastTestedAt`, `lastTestOk`, `lastUsedAt`, `lastError` redacted).

#### [NEW] `policy.js`
- `normalizeRequestPath(rawPath)` (safe decoding, collapse `//`, resolve `.`/`..`, reject encoded slashes/backslashes/control chars/escape).
- `isWriteMethod(method)`.
- `detectGraphqlOperationType(body, contentType)` (strips comments/strings, handles `{ query }`, batched arrays, `application/graphql`, fails closed on ambiguous/malformed input).
- `matchAllowlist(patterns, method, normalizedPath)`.
- `decide({ conn, action, method, path, body, contentType, serviceReadOnly, globalReadOnly })` → `{ allowed, reason?, needsApproval, isWrite, allowlisted, scopeKey }`.
- `sanitizeConnectorArgsForAudit(toolName, args, secrets)` (reuses `redactWebhookText()`, masks headers/body/webhook URLs, puts `connectionId`/`method`/`path` first).
- `TokenBucket` per-connection rate limiter.

#### [NEW] `oauth.js`
- `startAuthorization(conn, redirectUri)` → `{ url, state }` (32-byte CSPRNG `state`, PKCE S256 verifier, in-memory `Map` with 10 min TTL, max 20 pending, 1 pending per connection).
- `handleCallback({ code, state, error })`: constant-time `state` check, single-use removal, token exchange via `pinnedFetch` (`client_secret_post` / `_basic`, `allowPrivate: true`, `blockedLocalPorts`), handles Slack HTTP `200 { ok: false }` & nested `authed_user.access_token`, Notion basic auth, optional missing `refresh_token`. Stores tokens via atomic per-connection secret patch.
- `getAccessToken(conn)` + `forceRefresh(conn)`: refreshes when `expiresAt - 60 s < now` using single-flight `Map<connId, Promise>`, persists rotated refresh token. Client Credentials fetched on demand and cached.
- `disconnect(conn)`: optional best-effort provider revocation (when preset has `revokeUrl`) + clears local tokens (warns if local-only).

#### [NEW] `http-client.js`
`executeRequest({ conn, method, path, query, headers, body, json, contentType, signal, _retried })`:
- Resolves `baseUrl` + normalized `path`; **must stay on connection's exact origin** (reject absolute URLs, protocol-relative `//`, `..` escapes).
- For webhook connections, re-runs `blockedLocalPorts` + IMDS guard at **send** time (and on `connection_webhook_add`).
- Injects auth (API key header/query, Basic, Bearer/OAuth); merges `defaultHeaders` then caller headers (forbidden names rejected).
- Calls `pinnedFetch` with `allowPrivate: true`, live `blockedLocalPorts`, `blockMetadataIps: true`, `maxBytes`, `timeoutMs`, `signal`.
- **Bounded retry:** for `GET`/`HEAD`/`OPTIONS` only, max 2 retries on `429` (respects `Retry-After` capped at 5 s) or `502`/`503`/`504` (short exponential backoff, respects `signal`). On `401` with OAuth, force-refreshes once and retries once (for idempotent or pre-flight-failed calls).
- Shapes response: `{ status, ok, headers (no set-cookie), contentType, body: parsed JSON | text (truncated with marker) | binary summary, truncated, bytes, durationMs }`.
- **Secret scrubbing:** builds scrub list from all `conn.secrets` values (length ≥ 8, plus URL-encoded, JSON-escaped, and Base64 `user:pass` Basic Auth forms) and `redactWebhookText()`. Scrubs response body, headers, and thrown error messages.
- Updates in-memory `healthMap` (`lastUsedAt`, redacted `lastError`).

#### [NEW] `tools.js` — `createConnectorTools(deps)`
Every tool includes an explicit runtime `zodSchema` (per `service-hardening`).

| Tool | Cat. | Scope | RO-allowed | Grantable | Notes |
|---|---|---|---|---|---|
| `connections_list` | read | read | ✓ | — | redacted + health summary |
| `connection_get` | read | read | ✓ | — | redacted, OAuth status, allowlist, actions |
| `connection_presets_list` | read | read | ✓ | — | catalog |
| `connection_add` | write | write | ✗ | **✗** | rejects secrets; returns live `dashboardUrl` |
| `connection_update` | write | write | ✗ | **✗** | non-secret fields only |
| `connection_delete` | write | write | ✗ | **✗** | `destructiveHint` |
| `connection_toggle` | write | write | ✗ | **✗** | enable/disable connection |
| `connection_webhook_add` | write | write | ✗ | **✗** | validates `blockedLocalPorts`/IMDS; stored as secret; masked |
| `connection_test` | read | read | ✓ | — | runs preset GET test; updates `healthMap` |
| `connection_call_api` | write | write | conditional | ✓ (`connector:<id>:<read|write>`) | `policy.decide()` incl. GraphQL POST detection |
| `connection_graphql` | write | write | conditional | ✓ | `{ query, variables, operationName }`; fail-closed write detection |
| `connection_paginate` | read | read | conditional | ✓ | GET only; **same-origin check on every page URL**; `maxPages ≤ 20`; **aggregate byte cap** |
| `connection_batch_call` | write | write | conditional | ✓ | ≤ 20 calls, concurrency 4; each goes through `decide()`, rate limit, `AbortSignal`, aggregate byte cap |
| `connection_webhook_send` | write | write | ✗ | ✓ | raw JSON or `template` mode via `webhook-notifier.js` `buildWebhookRequest()` |
| `connection_action_list` | read | read | ✓ | — | lists dashboard-defined Saved Actions for a connection |
| `connection_action_run` | write | write | conditional | ✓ | URL-encodes `{param}` (rejects `/`, `..`); enforces `decide()`, origin lock, scrub |
| `connection_oauth_status` | read | read | ✓ | — | connected / expired / scopes (no tokens) |
| `connection_oauth_start` | read | read | ✓ | — | returns live `http://127.0.0.1:<port>/connector?connect=<id>` |

#### [NEW] `task-agent.js` — `connector_run_task`
Explicit `zodSchema`. Outer call requires approval (`grantable: false`).
Inner tools: `connections_list`, `connection_get`, `connection_presets_list`, `connection_test`, `connection_oauth_status`, `connection_action_list`, `connection_action_run`, `connection_call_api`, `connection_graphql`, `connection_paginate`, `connection_batch_call`, `connection_webhook_send`.
Excluded: config-mutating tools (`add`, `update`, `delete`, `toggle`, `webhook_add`, `oauth_start`).
Per `service-hardening`: live `deps.getReadOnly()` re-check before every inner call, `AbortSignal` wrapping both `requestApproval` and `entry.handler`, and per-connection `requireApproval` enforced (with scoped grants reducing prompt fatigue).

#### [NEW] `service.js` — `LocalConnectorService extends McpServiceBase`
`_sanitizeAuditArgs`, `_buildToolContext` (wired to `ApprovalQueue` `scopeKey` / `grantable`, short critical fields first in `argsSummary`), `getRedactSecrets()` exposing active connector secrets to `RestRouter`, telemetry (`totalRequests`, `apiCalls`, `writesBlocked`, `approvalsRequested`, `oauthRefreshes`, `bytesIn`), and `getStatus().details.connections`.

#### [NEW] `dashboard-view.js` — `renderConnectorDashboardView()`
Sections: Setup Guide · Overview (Security Posture first, live health counts) · Connections (table with preset/kind/enabled toggle/RO/approval/OAuth/health badge; Add/Edit form; Saved Actions editor; Test, Connect (OAuth), Disconnect, Delete; write-only `type=password` secret inputs showing "configured") · Presets · Security (caps, retries, rate limit, read-only) · Per-Tool Access · Task Agent (`renderTaskAgentSectionHtml()`) · Audit (`.table-wrap`). Styles in `src/shared/css/common.scss` only (rebuild with `npm run build`). Client widgets listen to `lmcp:view-refreshed`. Every `fetch()` has a `catch` toast; confirm-gated toggles use `data-no-autosave="true"`.

---

### Wiring [MODIFY]

| File | Change |
|---|---|
| `src/shared/orchestrator.js` | Register `LocalConnectorService`. Wire dashboard callbacks (`getConnectorDashboardState`, `updateConnectorSettings`, `connectorUpsert`, `connectorSetSecrets`, `connectorDelete`, `connectorToggle`, `connectorTest`, `connectorOauthStart/Callback/Disconnect`, `connectorActionUpsert/Delete`). Pass live `getBlockedLocalPorts()` getter (config ports + `state.json` MDM IPC port). Call `service.start()`/`stop()` when `enabled` toggles and `notifyToolsListChanged()` on changes. Pass connector secrets getter into `GatewayServer` for `RestRouter` redaction. |
| `src/shared/gateway-server.js` | Accept optional extra secret getter (e.g. `getExtraRedactSecrets`) and merge with keyring secrets in `RestRouter`'s `getRedactSecrets`. |
| `src/shared/dashboard-server.js` | `GET /connector`; `GET /api/connector/state`; `POST /api/connector/{settings,connections,secrets,delete,toggle,test,actions,oauth/disconnect}` (with structured `400`/`403`/`409`/`503` mapping); `GET /connector/oauth/start?id=` (explicit `isLoopbackIp` check even when `dashboardLanEnabled` is on); `GET /connector/oauth/callback` (explicit `isLoopbackIp` check, non-`/api/` path so `isAllowedMutationOrigin` / `sec-fetch-site` is bypassed for cross-site OAuth redirects, enforces constant-time `state`, sets `Referrer-Policy: no-referrer`, HTML-escapes all query params). |
| `src/shared/api-docs-catalog.js` | Add all `/api/connector/*` routes (enforced by CI route-parity test). |
| `src/shared/dashboard-shell.js` | Nav entry for Local Connector. |
| `src/shared/unified-mcp.js` | Add `'connector'` to `VALID_SERVICE_IDS` and `toolProfile === 'ops'` (`readonly` works automatically via `readOnlyHint`; `all`/`custom` already work). |
| `src/shared/audit-store.js` | Add `connection_`/`connector_` tool prefixes and `/connector` path to `inferService()`. |
| `src/shared/audit-formatter.js` | Prefix regex adds `connection\|connector`. |
| `src/shared/doctor.js`, `src/shared/tui/views/overview.js`, `bin/local-mcp.js` | Include `connector`. |
| `src/shared/shared-dashboard-view.js` | Overview card + enable toggle. |
| `package.json` | Add `tests/local-connector/*.test.js` to `test`, `test:coverage`, and `test:coverage:ci`. |
| `scripts/build-pages.mjs`, `README.md`, `spec/architecture.md`, `spec/requirements.md` | Docs. |
| `tests/shared/desktop-tray.test.js` | Add `'connector'` to service list. |

No new npm dependencies.

---

## Verification Plan

### Automated Tests (`tests/local-connector/`)
- `policy.test.js`: path normalization & traversal/percent-encoding bypasses, GraphQL fail-closed mutation detection (incl. comments, strings, batched arrays, `application/graphql`, POST via `connection_call_api`), allowlist globbing, full `decide()` precedence table, `scopeKey` / `grantable` flags, 200-char `argsSummary` field ordering.
- `http-client.test.js`: local ephemeral `node:http` server covering auth injection, origin-escape rejection, forbidden headers, response cap + truncation marker, `Set-Cookie` removal, plain + URL-encoded + Base64 Basic + JSON-escaped secret scrubbing, `allowPrivate` hostname bypass (`localhost`), self-port rejection across `127.0.0.1` / `0.0.0.0` / `::1` / `::ffff:127.0.0.1` / host LAN IP, IMDS (`169.254.169.254`) rejection, live dynamic port getter, cross-origin redirect auth stripping, bounded GET-only `429`/`503` retries, timeout, and `healthMap` updates.
- `oauth.test.js`: mock token server covering PKCE S256, state TTL/one-time use, post/basic exchange, Slack `200 { ok: false }` error handling, concurrent single-flight refresh, rotated refresh token persistence (no race clobbering across 2 connections), disconnect, and 401 → refresh → retry once.
- `connector-tools.test.js`: CRUD redaction, `connection_add` rejects secrets, `webhook_add` masking + self-port block, `webhook_send` raw & `template` mode (`webhook-notifier.js` reuse), Saved Actions param encoding & traversal rejection, `paginate` same-origin enforcement + aggregate byte cap, `batch_call` bounds & abort propagation, `connector_run_task` inner allowlist + live Read-Only re-check + `AbortSignal` approval abort.
- `connector-dashboard.test.js`: view render, API routes, partial patch does not wipe secrets, loopback-only OAuth routes, cross-site `sec-fetch-site` allowed on `/connector/oauth/callback` with escaped error HTML & `Referrer-Policy: no-referrer`, `getPublic()` strips both connector & webhook secrets.
- Extend `tests/security/adversarial.test.js`: secret leak checks across `/api/settings`, `/connector/call` REST errors, audit entries, and tool outputs.

Commands:
```powershell
node --test tests/local-connector/
npm run format; npm run build; npm run ci
```

### Manual Verification
1. Enable Local Connector on `/`, open `/connector`.
2. Add a GitHub connection with a PAT, click **Test**, confirm `200` and green health badge.
3. Add a Google connection with client ID/secret, register the shown redirect URI, click **Connect**, confirm "Connected", and call `GET /oauth2/v3/userinfo`.
4. Add a Saved Action on a connection and run it via `connection_action_run` without passing raw paths.
5. Add a Discord webhook via `connection_webhook_add`, send a templated embed via `connection_webhook_send`, and confirm the audit log masks the URL.
6. Enable service Read-Only and confirm POST/GraphQL mutations are blocked while GET/queries work.

## Delivery phases
1. Settings model (`getPublic()` + secret-preserving merge) + `ssrf-guard.js` extension + tests.
2. `presets.js`, `connection-store.js`, `policy.js`, `http-client.js` + tests.
3. `oauth.js` + dashboard OAuth routes + tests.
4. `tools.js`, `task-agent.js`, `service.js`, `orchestrator.js` wiring + tests.
5. `dashboard-view.js`, `common.scss` (`npm run build`), `api-docs-catalog.js`, nav/overview/doctor/TUI/unified-mcp/docs.
6. `npm run format; npm run build; npm run ci`, `spec/context.md` entry, commit `00244 Add Local Connector service`, push.
