# Implementation Plan: Local Connector Comprehensive Upgrade (5 Stages)

## Execution Checklist

- [x] **Stage 1:** Dashboard Tabbed-Modal Refactor & Request Playground / Policy Dry-Run
- [x] **Stage 2:** Google Cloud Service Account (JWT Bearer) & Multi-Origin `allowedOrigins`
- [x] **Stage 3:** Reliability & Performance (Conditional HTTP GET Cache, Circuit Breaker, `Retry-After`, `Idempotency-Key`)
- [x] **Stage 4:** Durable Inbound Webhooks (`POST /connector/hook/:connectionId`) & OpenAPI Pre-Flight Validation / Response Projection
- [x] **Stage 5:** Shared Credential Profiles & Streaming `local-folder` Upload/Download Bridge

## Overview

This combined plan sequences three previously drafted `local-connector` plans into **five incremental, independently verifiable stages**, eliminating merge conflicts across shared files (`dashboard-view.js`, `settings-store.js`, `connection-store.js`, `http-client.js`, `tools.js`) and standardising inbound webhooks on a single route (`POST /connector/hook/:connectionId`, mirroring `POST /automation/hook/:workflowId`):

1. **Stage 1 — Dashboard Tabbed-Modal Refactor & Request Playground:** Summary-only `/connector` page, 4-tab Connection Editor modal (`General`, `Auth`, `Reliability`, `Access & Webhooks`), scoped Secrets modal, and Request Playground + Policy Dry-Run (`POST /api/connector/policy/dry-run`, `POST /api/connector/playground`).
2. **Stage 2 — Google Cloud Service Account (JWT Bearer) & Multi-Origin API Support:** RFC 7523 `jwt_bearer` grant via built-in `node:crypto`, `google-cloud-sa` preset + `GOOGLE_SCOPE_PRESETS` (`cloud-platform`, `cloud-platform.read-only`), and HTTPS-only `allowedOrigins` allowlist (`https://*.googleapis.com`).
3. **Stage 3 — Reliability & Performance:** Opt-in conditional HTTP GET caching (`ETag` / `If-None-Match` / `Last-Modified` with OAuth-aware fingerprinting), per-connection `CircuitBreaker`, jittered `Retry-After` backoff (30 s cap), and optional `Idempotency-Key` safe write retries.
4. **Stage 4 — Durable Inbound Webhooks & OpenAPI Schema Safety:** SQLite-backed `InboundWebhookQueue` served on `POST /connector/hook/:connectionId` bridged onto the existing `sharedEventBus` → `AutomationEventTriggerManager` flow with Ack/Replay/Dead-Letter status, plus OpenAPI action persistence, ReDoS-safe pre-flight schema validation, and post-scrubbing response projection (`select`, `maxItems`).
5. **Stage 5 — Shared Credential Profiles & Streaming `local-folder` File Bridge:** Reusable `credentialProfiles` with `allowedTokenOrigins` locking and `credentialId`-targeted OAuth callbacks, plus streaming SSRF-guarded `pinnedFetchStream()` for multipart/binary uploads and atomic `.part-<uuid>` downloads with SHA-256 verification.

All five stages reuse packages already installed in the repository (`lru-cache`, `zod`, `node:sqlite`, `node:crypto`, `node:fs`) and require **zero new runtime dependencies**. *(Note: Discord Ed25519 Bot Webhooks have been deferred to `spec/drafts/implementation-plan-discord-bot-webhooks.md`, while Stage 4's `POST /connector/hook/:connectionId` route keeps the path cleanly compatible if Discord support is added later.)*

---

## Cross-Cutting Architectural Invariants

Every stage must satisfy these repository invariants before committing:

1. **Shared persistence whitelisting (`src/shared/settings-store.js`):**
   - `SettingsStore` strictly whitelists persisted fields in `mergeConnectorSettings()`, `normalizeConnectorAction()`, `mergeConnectorSecrets()`, and `toPublicConnectorConnection()`. Add every new config/action/credential field to `settings-store.js` and its JSDoc typedefs so fields survive save/reload and pass `tsc --noEmit`.
   - Secrets are persisted in `settings.json` with `0o600` permissions (not encrypted at rest) and stripped from all public snapshots, tool outputs, and audit logs.
2. **Strict config vs. secret API boundary:**
   - Keep `POST /api/connector/connections` (`allowSecrets: false`) strictly non-secret. Always post credentials (`privateKey`, `serviceAccountJson`, `clientSecret`, `apiKey`, `webhookSecret`) via `/api/connector/secrets` (or `/api/connector/credentials/secrets` for profiles).
3. **Zero cross-service imports (`check-invariants.mjs` `no-cross-service-import`):**
   - Never import directly across `src/local-<A>/` and `src/local-<B>/`. Wire `local-automation` and `local-folder` interactions strictly through `src/shared/orchestrator.js` dependency injection or `src/shared/internal-event-bus.js`, and import `checkSecretGuard` from `src/shared/secret-guard.js`.
4. **Strict MCP tool schemas & scope enforcement:**
   - Update `.strict()` Zod schemas (`connection_add`, `connection_update`, `connection_call_api`, etc.) in `src/local-connector/tools.js` whenever new fields are added.
   - Explicitly verify dual scopes (`connector:write` + `folder:read` for uploads; `connector:read` + `folder:write` for downloads) against `ctx.scopes` in Stage 5.
   - Keep `renderToolTogglesHtml()` category groups in `src/local-connector/dashboard-view.js` covering 100% of registered tools.
5. **Dashboard parity (`AGENTS.md` & `scripts/check-invariants.mjs`):**
   - Preserve `title: 'Local Connector'`, `#sec-overview` with `globalReadOnly: s.readOnlyMode`, `sec-details`/`section-summary`, `.toggle-list`/`.switch`, `aria-label` or `<caption>` on every `<table>`, and `renderTelemetrySection()`.
6. **Coverage headroom:** Keep overall lines, branches, and functions `>= 76%` (above the `75%` CI gate to absorb Node 24 V8 variance).

---

## Stage Overview & Module Map

| Stage | Scope | Primary Modules | Shared / Orchestrator Wiring |
| --- | --- | --- | --- |
| **Stage 1** | Tabbed-Modal Refactor & Request Playground | `dashboard-view.js` | `common.scss`, `service-dashboard-helpers.js`, `connector-routes.js`, `orchestrator.js` |
| **Stage 2** | GCP Service Account JWT & `allowedOrigins` | `presets.js`, `connection-store.js`, `oauth.js`, `http-client.js`, `policy.js`, `tools.js`, `dashboard-view.js` | `settings-store.js`, `connector-routes.js`, `orchestrator.js` |
| **Stage 3** | HTTP GET Caching, Circuit Breaker, `Retry-After` & `Idempotency-Key` | `http-client.js`, `connection-store.js`, `policy.js`, `tools.js`, `dashboard-view.js` | `settings-store.js`, `connector-routes.js`, `orchestrator.js` |
| **Stage 4** | Persistent Inbound Webhooks (`POST /connector/hook/:connectionId`) & OpenAPI Validation / Projection | `inbound-webhook-queue.js`, `openapi-ws-tools.js`, `connection-store.js`, `http-client.js`, `service.js`, `tools.js`, `dashboard-view.js`, `event-trigger-manager.js` | `audit-store.js`, `settings-store.js`, `internal-event-bus.js`, `gateway-server.js`, `connector-routes.js`, `orchestrator.js` |
| **Stage 5** | Shared Credential Profiles & Streaming `local-folder` File Bridge | `credential-store.js`, `connection-store.js`, `oauth.js`, `http-client.js`, `policy.js`, `service.js`, `tools.js`, `dashboard-view.js` | `settings-store.js`, `ssrf-guard.js` (`pinnedFetchStream`), `secret-guard.js`, `dashboard-server.js`, `connector-routes.js`, `orchestrator.js` |

---

## Stage 1: Dashboard Tabbed-Modal Refactor & Request Playground

**Goal:** Establish a clean, summary-only `/connector` page and 4-tab `#conn-editor-modal` before adding controls from Stages 2–5, plus a safe Request Playground and zero-network Policy Dry-Run modal.

### Implementation Steps

1. **Shared Modal Tab Primitives (`src/shared/css/common.scss`, `src/shared/service-dashboard-helpers.js`):**
   - Add accessible, responsive `.lmcp-modal-tabs`, `.lmcp-tab-btn` (`>= 36px` touch height, active indicator, focus-visible ring, error dot slot), and `.lmcp-tab-panel` / `.lmcp-tab-panel[hidden]` styles in `common.scss` (scrollable horizontally at `390px` with zero page horizontal overflow).
   - Add `renderModalTabsHtml({ groupId, tabs })` emitting WAI-ARIA `role="tablist"`, `role="tab"`, `aria-selected`, `aria-controls`, `tabindex`, and `role="tabpanel"` with `aria-labelledby`.
   - Run `npm run build` to regenerate compiled assets.
2. **Summary-Only Main `/connector` Page (`src/local-connector/dashboard-view.js`):**
   - `#sec-overview`: Security Posture card first (`globalReadOnly: s.readOnlyMode`), connection counts (total/enabled/healthy/failing/open circuits), and quick-action toolbar (`+ Add Connection`, `Built-in Presets`, `Request Playground`, `Credential Profiles`).
   - `#sec-connector-connections`: Compact table (`aria-label="Configured API and webhook connections"`) showing Name/ID/Kind badge, Target (`baseUrl` + `+N origins` chip), Auth & Status pill, Health & Reliability pill, and compact actions (`Test`, `Playground`, `Edit`, `Secrets`, `Actions`, `Connect`/`Disconnect` for `authorization_code` only, `Toggle`, `Delete`).
   - Add collapsible placeholder sections `#sec-connector-credentials` and `#sec-connector-webhooks` (collapsed when empty, populated in Stages 4–5).
   - Preserve `#sec-connector-mcp`, `#sec-connector-settings`, `renderToolTogglesHtml()`, and `renderTelemetrySection()`.
3. **4-Tab Connection Editor Modal (`#conn-editor-modal`):**
   - **Tab 1 — General (`conn-tab-general`):** Preset picker, Connection ID (locked on edit), Display Name, Kind, Base URL (or MCP command/args/cwd), Webhook Template Format, Enabled & Read-Only `.switch` toggles, Approval Policy, Remote MCP Opt-In.
   - **Tab 2 — Auth (`conn-tab-auth`):** Credential source selector (Inline vs. Shared Profile), conditional fields by `auth.type` and `oauth2.grant`.
   - **Tab 3 — Reliability (`conn-tab-reliability`):** Rate Limit (`1..600`), plus clean container slots for HTTP Cache, Circuit Breaker, and `Idempotency-Key` controls wired in Stage 3.
   - **Tab 4 — Access & Webhooks (`conn-tab-access`):** Path Allowlist, Default Headers, MCP Federation tool filters, plus slots for `allowedOrigins` (Stage 2) and Inbound Webhook config (`POST <publicOrigin>/connector/hook/<id>`, Stage 4).
   - **UX & Keyboard:** `ArrowLeft`/`ArrowRight`/`Home`/`End` navigation; clicking Save validates all tabs and auto-switches to the tab with the first invalid field, showing `#conn-editor-error`, an error dot on the tab button, and focusing the input; resets to Tab 1 on open.
4. **Dedicated Secondary Modals (`#conn-playground-modal`, `#conn-secrets-modal`):**
   - Scope `#conn-secrets-modal` dynamically to the connection's `auth.type` and `grant` instead of showing all secret fields at once.
   - Add `#conn-playground-modal` with Connection selector, Method, Path, Query JSON, Headers JSON, Body, optional `select` / `bypassCache`, **Dry-Run Policy** button (`POST /api/connector/policy/dry-run`), **Send Test Request** button (`POST /api/connector/playground`), and **"Save as Action"** button pre-filling `#conn-actions-modal`.
5. **Backend Routes (`src/shared/dashboard-routes/connector-routes.js`, `src/shared/orchestrator.js`):**
   - `POST /api/connector/policy/dry-run` → `controller.connectorPolicyDryRun(payload)`: runs `policy.decide()` and `resolveConnectionUrl()` with **zero network calls** and zero rate-limit consumption.
   - `POST /api/connector/playground` → `controller.connectorPlayground(payload)`: requires trusted local dashboard request, enforces Read-Only mode, `policy.decide()`, origin lock, SSRF guard, secret scrubbing, and audit logging.
6. **Tests:** SSR/ARIA contract tests (`dashboard-view.test.js`) and route/controller tests verifying zero network calls on dry-run, Read-Only blocking on playground writes, and HTML-escaping (`<img src=x onerror=alert(1)>`).

---

## Stage 2: Google Cloud Service Account (JWT Bearer) & Multi-Origin API Support

**Goal:** Enable unattended Google Cloud API access via RFC 7523 `jwt_bearer` using Node's built-in `node:crypto` and reuse one cached Bearer token across multiple Google API subdomains via `allowedOrigins`.

### Implementation Steps

1. **Presets & Scope Definitions (`src/local-connector/presets.js`):**
   - Extend `ConnectorPresetOAuth2.grant` to `'authorization_code' | 'client_credentials' | 'jwt_bearer'` and add optional `allowedOrigins?: string[]` to `ConnectorPreset` (cloned in `listConnectorPresets()`).
   - Add `google-cloud-sa` preset: `baseUrl: 'https://www.googleapis.com'` (editable), `allowedOrigins: ['https://*.googleapis.com']`, `grant: 'jwt_bearer'`, `tokenUrl: 'https://oauth2.googleapis.com/token'`, default scope `['https://www.googleapis.com/auth/cloud-platform.read-only']`, `usePkce: false`.
   - Export frozen `GOOGLE_SCOPE_PRESETS` (`cloud-platform` full GCP umbrella scope, `cloud-platform.read-only`, plus common Workspace chips: `drive.readonly`, `spreadsheets`, `gmail.readonly`, `calendar.readonly`). Keep existing `google` preset intact.
2. **Shared Settings Persistence (`src/shared/settings-store.js`):**
   - Update `ConnectorAuthOAuth2` (`grant` union + `serviceAccountEmail`, `subject`, `privateKeyId`), `ConnectorSecrets` (`privateKey`), and `ConnectorConnection` (`allowedOrigins`).
   - Add `'privateKey'` to `CONNECTOR_SECRET_STRING_KEYS` so `toPublicConnectorConnection()` reports `secretsConfigured.privateKey = true` without exposing the key.
   - Update `normalizeConnectorAuth()`, `mergeConnectorSettings()`, and `toPublicConnectorConnection()` to preserve all new fields cleanly.
3. **Connection Validation & Secret Handling (`src/local-connector/connection-store.js`):**
   - Export `validateAllowedOrigin(entry)`: HTTPS-only; reject embedded credentials, paths, queries, fragments, bare `*`, `https://*`, `https://*.com`, and wildcard ports; allow exact `https://host[:port]` and `https://*.<domain>` (`>= 2` DNS labels); deduplicate, lowercase, cap at 50 entries.
   - Export `parseServiceAccountJson(raw)`: validate `type === 'service_account'`, `client_email`, HTTPS `token_uri` (default `https://oauth2.googleapis.com/token`), and RSA `private_key` via `crypto.createPrivateKey()` (`asymmetricKeyType === 'rsa'`).
   - In `upsert()`: preserve `jwt_bearer`, allow empty `authorizeUrl`/`clientId`, default `usePkce = false`, validate `subject`, normalize `allowedOrigins`.
   - Invalidate cached `accessToken`/`expiresAt` whenever `scopes`, `subject`, `serviceAccountEmail`, `tokenUrl`, `grant`, or `privateKey` changes.
4. **RS256 JWT Signing & Exchange (`src/local-connector/oauth.js`):**
   - Export `signJwtBearerAssertion({ clientEmail, privateKey, privateKeyId, tokenUrl, scopes, subject, nowSec })` using `crypto.createSign('RSA-SHA256')` with 3,600 s expiry.
   - In `forceRefresh()`: add `oa.grant === 'jwt_bearer'` branch requiring `serviceAccountEmail`, `secrets.privateKey`, and `scopes.length > 0`, exchanging `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<jwt>` via `_exchangeToken()`.
   - In `_exchangeToken()`: **skip** `Authorization: Basic` and `client_id`/`client_secret` body params when `oa.grant === 'jwt_bearer'`; redact `formParams.assertion` and `privateKey` from error strings.
   - In `disconnect()`: skip `revokeUrl` POST for `jwt_bearer` and clear cached `accessToken`/`expiresAt`.
5. **Multi-Origin Resolution & Policy (`src/local-connector/http-client.js`, `src/local-connector/policy.js`):**
   - Export `isOriginAllowed(targetOrigin, baseOrigin, allowedOrigins)`: exact match or HTTPS subdomain wildcard without port (rejects lookalike `evil-googleapis.com`, bare apex `googleapis.com`, and scheme downgrades).
   - Update `resolveConnectionUrl(baseUrl, rawPath, query, { allowedOrigins })` and `executeRequest()` to permit absolute `https://` URLs matching `allowedOrigins` while preserving strict single-origin pinning when `allowedOrigins` is empty.
   - Update `policy.decide()` to validate absolute URLs against `allowedOrigins` and match `pathAllowlist` against `parsed.pathname`; redact `privatekey`, `serviceaccountjson`, and `assertion` in `sanitizeConnectorArgsForAudit()`.
6. **MCP Tools, Routes & Dashboard UI (`tools.js`, `connector-routes.js`, `orchestrator.js`, `dashboard-view.js`):**
   - Update `AuthInputSchema`, `connection_add`, `connection_update`, `connection_paginate` (multi-origin `nextUrl`/`Link`), `connection_test` (mint token directly for `jwt_bearer` when no `preset.test.path`), `connection_oauth_start` (reject non-`authorization_code`), and `connection_oauth_status` (`hasPrivateKey`, `serviceAccountEmail`).
   - Support Service Account JSON import via `POST /api/connector/secrets` (or `POST /api/connector/service-account`), updating metadata + storing `privateKey` cleanly.
   - Wire `jwt_bearer` controls into Stage 1's **Auth** tab (JSON upload/paste, `Key stored` badge, Subject, Scope presets with IAM least-privilege note) and `allowedOrigins` into the **Access & Webhooks** tab.
7. **Tests:** RSA keypair JWT verification, RFC 7523 form payload without Basic auth, secret redaction, `isOriginAllowed()` edge cases, multi-origin token reuse + `401` refresh, `connection_paginate` / `connection_test`, and `SettingsStore` round-trip.

---

## Stage 3: Reliability & Performance (HTTP GET Caching, Circuit Breaker, `Retry-After` & `Idempotency-Key`)

**Goal:** Reduce redundant API calls and rate-limit burn with conditional GET caching, fail fast when upstream APIs are down, obey `Retry-After`, and make write retries safe.

### Implementation Steps

1. **Shared Persistence & Config (`src/shared/settings-store.js`, `src/local-connector/connection-store.js`, `src/local-connector/tools.js`):**
   - Add optional `httpCache` (`enabled`, `ttlMs` `1_000..3_600_000`, `maxEntries` `10..500`, `maxEntryBytes` default `256 KiB` / max `2 MiB`, `respectCacheControl`), `circuitBreaker` (`failureThreshold` default `5`, `openDurationMs` `5_000..300_000`), and `idempotency` (`autoHeader` default `false`, `headerName` default `'Idempotency-Key'` validated via `HEADER_NAME_RE`) across `settings-store.js`, `connection-store.js`, and `.strict()` Zod schemas.
2. **Conditional HTTP GET Cache (`src/local-connector/http-client.js`):**
   - Per-connection `LRUCache` (`lru-cache`) keyed by `method | origin+path | sortedQuery | acceptHeader | cacheCredentialFingerprint`.
   - Compute `cacheCredentialFingerprint` across **all** auth types — including hashing the active OAuth 2.0 `accessToken` — so token/user changes never share cached entries.
   - Cache already-scrubbed responses on `GET`/`HEAD` only; return flat top-level `cache: 'HIT' | 'REVALIDATED' | 'MISS' | 'BYPASS'`; send `If-None-Match` / `If-Modified-Since` on stale entries and refresh TTL on `304`; skip `Cache-Control: no-store`/`private`, `Vary: *`, or oversized bodies; expose `clearCache(connectionId?)` and invalidate on connection/secret mutation.
3. **Per-Connection Circuit Breaker & Jittered `Retry-After` (`src/local-connector/http-client.js`):**
   - Add `CircuitBreaker` (`closed` → `open` → `half_open`, `halfOpenMaxProbes = 1`): count **terminal** `5xx`/`429`/network/timeout failures only (never `400`/`404` or intermediate `429`s that recover); fail fast with `{ code: 'CIRCUIT_OPEN', retryAfterMs }` when open; expose `getCircuitState(id)` and `resetCircuit(id)`.
   - Extend `computeRetryDelayMs(rawHeader, attempt, maxCapMs = 30_000)` to parse delta-seconds and HTTP-date `Retry-After` with ±25% jitter, respecting `AbortSignal` and failing fast if `Retry-After` exceeds remaining `timeoutMs`.
4. **Safe Write Retries with `Idempotency-Key` (`src/local-connector/http-client.js`, `tools.js`):**
   - Accept optional `idempotencyKey` on `POST`/`PATCH` in `connection_call_api` and `connection_batch_call` (or auto-generate `crypto.randomUUID()` once per logical request when `conn.idempotency?.autoHeader` is `true`, reusing that exact key across retries).
   - Never auto-retry `POST`/`PATCH` on `5xx`/network errors unless an `idempotencyKey` is present.
5. **Routes, Tools & Dashboard UI (`connector-routes.js`, `orchestrator.js`, `tools.js`, `dashboard-view.js`):**
   - Add `bypassCache` on `connection_call_api`; expose circuit state in `connection_get` / `connections_list`.
   - Add `POST /api/connector/cache/clear` and `POST /api/connector/circuit/reset`.
   - Wire cache, circuit breaker, and idempotency controls + `"Clear Cache"` / `"Reset Circuit"` buttons into Stage 1's **Reliability** tab and connection table badges.
6. **Tests:** Cache HIT/REVALIDATED/MISS/BYPASS, OAuth token isolation, `no-store`/`Vary: *`, breaker open/half-open/reset transitions, `computeRetryDelayMs()` seconds/HTTP-date/jitter/cap, and `Idempotency-Key` reuse vs. unkeyed POST no-retry.

---

## Stage 4: Durable Inbound Webhooks (`POST /connector/hook/:connectionId`) & OpenAPI Schema Safety

**Goal:** Persist HMAC-SHA256 inbound webhooks in SQLite on a single canonical gateway route bridged to `local-automation`, and add OpenAPI action schema persistence, pre-flight validation, and response field projection.

### Implementation Steps

1. **SQLite Persistent Inbound Queue (`src/shared/audit-store.js`, `src/local-connector/inbound-webhook-queue.js`):**
   - Add `inbound_webhook_events` table in `AuditStore._initSchema()` (`id`, `connection_id`, `event_type`, `headers_json` redacted allowlisted headers only, `payload_json` capped at `64 KiB`, `signature_valid`, `status` `pending|dispatched|failed|dead_letter|acked`, `attempts`, `last_error`, `received_at`, `processed_at`) with index `idx_inbound_wh_conn_status_time` and retention pruning (latest 2,000 events / 14 days).
   - Inject optional `AuditStore` into `InboundWebhookQueue` (keeping in-memory fallback for unit tests); add `ack()`, `markDispatched()`, `markFailed(id, err, maxRetries)`, `get()`, and filtered `list({ connectionId, status, eventType, sinceMs, limit })`.
2. **Canonical Public Gateway Route & Shared Queue (`src/shared/gateway-server.js`, `src/local-connector/service.js`, `src/local-connector/tools.js`):**
   - Own a single `this._webhookQueue` on `LocalConnectorService` (backed by `auditStore`) and inject it into `createConnectorTools()`.
   - Add **`POST /connector/hook/:connectionId`** in `gateway-server.js` (mirroring `POST /automation/hook/:workflowId`; `405` on non-POST, `503` when paused, `404` on unknown/disabled connection, per-connection rate limit `429`, hard `64 KiB` raw body cap `413`, constant-time HMAC-SHA256 verification `401`, immediate SQLite persist + `202 Accepted` `{ ok: true, eventId }`).
3. **Status-Tracked `local-automation` Bridge (`src/local-automation/event-trigger-manager.js`, `src/shared/internal-event-bus.js`, `src/shared/orchestrator.js`):**
   - Reuse the **existing** `sharedEventBus` `'connector_webhook'` event (zero duplicate dispatch path, preserving `allowUnattendedWrite` and concurrency caps).
   - Add optional `eventType` filter on workflow triggers and report dispatch outcomes back to `InboundWebhookQueue` via `sharedEventBus` (`connector_webhook_result`) or orchestrator callback so rows transition cleanly to `dispatched` / `failed` / `dead_letter`. Hold dispatch while Read-Only mode is active.
4. **OpenAPI Pre-Flight Schema Validation & Response Projection (`openapi-ws-tools.js`, `settings-store.js`, `connection-store.js`, `http-client.js`, `tools.js`):**
   - Extend `parseOpenApiOperations()` to persist compact `pathParams`, `queryParams`, and `requestBodySchema` (dereferencing local `#/components/schemas/...` up to depth 4, rejecting circular `$ref`, capped at `16 KiB`/action).
   - Whitelist those fields in `settings-store.js` (`normalizeConnectorAction()`) and `connection-store.js` (`validateConnectorAction()`), and have `connection_import_openapi` persist actions onto `connectionId` when `save: true`, reconciling action caps cleanly.
   - Implement a deterministic recursive JSON Schema subset validator (~120 lines) with ReDoS guards on `pattern` (length `<= 256`, reject nested quantifiers/backreferences) invoked before `executeRequest()` in `connection_action_run` (with `skipValidation?: boolean` escape hatch).
   - Implement prototype-pollution-safe `projectResponse(data, select, maxItems)` (rejecting `__proto__`, `constructor`, `prototype`, max 50 paths) running strictly **after** `scrubSecretsDeep()` on `connection_call_api`, `connection_action_run`, `connection_graphql`, and `connection_paginate`.
5. **Tools, Routes & Dashboard UI:**
   - Extend `connection_webhook_events_list` with `status`/`eventType`/`sinceMs`; add `connection_webhook_event_ack` and `connection_webhook_event_replay` (`connector:write`); add `POST /api/connector/webhooks/ack` and `/replay`; populate `#sec-connector-webhooks` and the copyable `POST <publicOrigin>/connector/hook/<id>` field in the **Access & Webhooks** tab.
6. **Tests:** SQLite persistence across reopen, `POST /connector/hook/:id` HMAC/401/413/404/503/202, single workflow dispatch + `dead_letter` + replay + Read-Only hold, OpenAPI `$ref`/circular/ReDoS/pre-flight 0-network-call block, and `projectResponse()` + prototype pollution checks.

---

## Stage 5: Shared Credential Profiles & Streaming `local-folder` File Bridge

**Goal:** Share credentials and OAuth token caches across multiple isolated connections without weakening origin containment, and stream large uploads/downloads directly between APIs and mounted `local-folder` directories.

### Implementation Steps

1. **Shared Credential Profiles (`src/shared/settings-store.js`, `src/local-connector/credential-store.js`, `connection-store.js`, `oauth.js`, `dashboard-server.js`):**
   - Add `credentialProfiles: ConnectorCredentialProfile[]` to `ConnectorServiceSettings` (`id`, `name`, `auth`, `allowedTokenOrigins`, `secrets`, `createdAt`, `updatedAt`) + `setConnectorCredentialSecrets(profileId, patch)` + optional `credentialId` on `ConnectorConnection` (redacted via `toPublicConnectorCredentialProfile()`).
   - Validate `conn.baseUrl` and `conn.allowedOrigins` against `profile.allowedTokenOrigins` on save and before execution; block profile deletion while referenced by any connection (returning dependent IDs).
   - Key `ConnectorOAuthManager` single-flight refresh locks and cached tokens by `cred:${profileId}` when `conn.credentialId` is set; extend `/connector/oauth/callback` to persist tokens to `setConnectorCredentialSecrets()`.
   - Invalidate `scrubList` and `httpCache` across all referencing connections on profile secret rotation; include profile secrets in `getAllSecretValues()`.
   - Add `credentials_list`, `credential_add`, `credential_update`, `credential_delete`, `credential_create_from_connection`, `/api/connector/credentials*` routes, `#conn-credentials-modal`, `#sec-connector-credentials` table, and Inline vs. Shared Profile selector in Stage 1's **Auth** tab.
2. **Streaming SSRF-Guarded HTTP Primitive (`src/shared/ssrf-guard.js`):**
   - Add `pinnedFetchStream(rawUrl, options)` sharing `validateOutboundUrl()`, DNS-pinning, blocked local ports (`8931`, `8932`, `8933`, `4430`), IMDS IP blocking, and `stripCrossOriginAuthHeaders()`.
   - Support streaming request bodies (`Readable` / `AsyncIterable` with `duplex: 'half'`, disallowing cross-origin 307/308 redirects on streaming bodies) and incremental `maxBytes`-bounded response streaming via `onResponseStream(meta, readable)`.
3. **Mount Boundary, Dual-Scope & Streaming Upload/Download (`http-client.js`, `service.js`, `tools.js`, `orchestrator.js`):**
   - Inject a `local-folder` mount-resolver adapter from `orchestrator.js` into `LocalConnectorService` (zero cross-service import).
   - Enforce dual scopes explicitly against `ctx.scopes`: `connection_upload_file` requires `connector:write` + `folder:read`; `connection_download_file` requires `connector:read` + `folder:write`.
   - Enforce Read-Only boundaries (downloads fail closed on either `local-folder` Read-Only or Global Read-Only), `realpath` mount containment, and `checkSecretGuard()` (from `src/shared/secret-guard.js`, blocking `.env`, `*.pem`, credentials).
   - `connection_upload_file` (`multipart` or `binary`, `maxUploadBytes` default `50 MiB`): streams `fs.createReadStream(canonicalPath)` through `pinnedFetchStream()` with exact `Content-Length` and single `401` retry.
   - `connection_download_file` (`maxDownloadBytes` default `100 MiB`, `overwrite: false` default): streams to sibling `.part-<uuid>`, computes SHA-256 on the fly, atomically renames on completion, cleans up `.part-*` on error/abort/overflow, and returns metadata only (`{ ok, status, savedPath, bytes, contentType, sha256 }`).
4. **Tests:** Shared `credentialId` single-flight token reuse, `credentialId` OAuth callback, `allowedTokenOrigins` rejection, delete protection, rotation cache invalidation, `pinnedFetchStream()` SSRF/port/IMDS/size checks, multipart & binary streaming upload, atomic download + SHA-256 + `.part-*` cleanup, symlink/Secret Guard/dual-scope/Read-Only blocks.

---

## Per-Stage Validation Gate

Every stage must pass all five layers before committing and pushing:

1. **Static, Build, Invariant & Coverage Gates:**
   ```bash
   npm run build
   npm run build:check
   npm run check:invariants
   npm run lint
   npm run format:check
   npm run typecheck
   npm run test:coverage:ci
   ```
   Confirm `>= 76%` lines, branches, and functions and clean `git diff --stat`.
2. **Deterministic Integration Tests:** Local mock HTTP servers using `createTempDir()` and `waitFor()` (zero fixed `setTimeout` polling) covering every stage scenario.
3. **Security & Secret-Boundary Audit:** Verify `getPublic()`/`listPublic()` redaction, zero secrets in `POST /api/connector/connections`, error/audit scrubbing, SSRF/origin containment, and Read-Only enforcement.
4. **Headless Playwright Visual & Responsive Validation (`1440x900` + `390x844`):** Zero horizontal overflow (`scrollWidth <= innerWidth`), zero console/page errors, tab keyboard/validation switching, modal Escape/focus trap, and XSS escaping.
5. **Remote CI Matrix:** Poll GitHub Actions after push until all **4 matrix jobs** (`ubuntu-latest` + `windows-latest` × Node `22` + Node `24`) pass green.

## Notes / Deferred

- Discord Ed25519 Bot Webhooks deferred to `spec/drafts/implementation-plan-discord-bot-webhooks.md`.
