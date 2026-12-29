# Implementation Plan: Local Connector Enhancements (Items 1–6)

## Overview

This plan covers six substantial upgrades to `local-connector` in `@samliew/local-mcp`, ordered into **three incremental phases** so each phase delivers standalone value, passes all CI gates (`lines >= 75%`, `branches >= 75%`, `functions >= 75%` with headroom for Node 24 V8 variance), and stays backwards-compatible with existing connections:

- **Phase 1 — Reliability & Performance (Items 3 & 4):** Conditional HTTP GET caching (`ETag` / `If-None-Match` / `Last-Modified`), per-connection circuit breaker, jittered `Retry-After` backoff (extending existing `computeRetryDelayMs()`), and optional `Idempotency-Key` support for safe write retries.
- **Phase 2 — Durable Events & Schema Safety (Items 2 & 5):** SQLite-backed persistent inbound webhook queue with an HTTP receiver route, replay/acknowledgement, and status tracking bridged onto the existing `sharedEventBus` + `AutomationEventTriggerManager` flow, plus OpenAPI action persistence, ReDoS-safe pre-flight schema validation, and response field projection.
- **Phase 3 — Shared Credentials & File Bridge (Items 1 & 6):** Reusable credential profiles decoupled from single-origin connections (including `credentialId`-targeted OAuth callbacks), and a streaming multipart upload / download bridge built on new streaming SSRF-guarded primitives (`pinnedFetchStream()`) and injected `local-folder` mount resolvers.

All six items reuse packages already installed in the repository (`lru-cache`, `zod`, `node:sqlite`, `node:crypto`, `node:fs`) and require **zero new runtime dependencies**.

---

## Cross-Cutting Architectural Invariants

Before implementing any phase, every change must respect these repository invariants:

1. **Shared persistence whitelisting (`src/shared/settings-store.js`):**
   - `SettingsStore` strictly whitelists persisted fields in `mergeConnectorSettings()`, `normalizeConnectorAction()`, `mergeConnectorSecrets()`, and `toPublicConnectorConnection()`. Every new config/action/credential field must be added to `settings-store.js` and its JSDoc typedefs so fields survive save/reload and pass `tsc --noEmit`.
   - Connector and credential secrets are persisted in `settings.json` with `0o600` file permissions and stripped from all public snapshots, tool outputs, and audit logs (not encrypted at rest).
2. **Zero cross-service imports (`check-invariants.mjs` `no-cross-service-import`):**
   - Never import directly across `src/local-<A>/` and `src/local-<B>/`.
   - Wire `local-automation` and `local-folder` interactions strictly through `src/shared/orchestrator.js` dependency injection or `src/shared/internal-event-bus.js`, and import `checkSecretGuard` from `src/shared/secret-guard.js`.
3. **Strict MCP tool schemas & scope enforcement:**
   - Update `.strict()` Zod schemas (`connection_add`, `connection_update`, `connection_call_api`, etc.) in `src/local-connector/tools.js` whenever new config/request fields are introduced.
   - Because `McpServiceBase` enforces a single `requiredScope` (or OR-list `acceptedScopes`), cross-service file tools (Item 6) must explicitly verify `folder:read` / `folder:write` in `ctx.scopes` (matching `src/local-folder/service.js`) in addition to `connector:*` scopes.
   - Update `renderToolTogglesHtml()` category groups in `src/local-connector/dashboard-view.js` if any new tool category is added.
4. **Dashboard API routes & controller wiring:**
   - Add all new dashboard endpoints to `src/shared/dashboard-routes/connector-routes.js` and their controller methods to `src/shared/orchestrator.js`, preserving the strict separation between non-secret config (`/api/connector/connections`) and credentials (`/api/connector/secrets`).

---

## Dependency & Architecture Map

| Item | Primary Modules | Shared / Orchestrator Wiring | New Dependencies |
| --- | --- | --- | --- |
| 1. Shared credential profiles | `connection-store.js`, `credential-store.js`, `oauth.js`, `http-client.js`, `tools.js`, `dashboard-view.js` | `settings-store.js`, `connector-routes.js`, `orchestrator.js`, `dashboard-server.js` (OAuth callback) | None |
| 2. Persistent inbound webhooks + automation bridge | `inbound-webhook-queue.js`, `service.js`, `tools.js`, `dashboard-view.js`, `src/local-automation/event-trigger-manager.js` | `audit-store.js`, `internal-event-bus.js`, `gateway-server.js` / `rest-router.js`, `connector-routes.js`, `orchestrator.js` | None (`node:sqlite`) |
| 3. Conditional HTTP GET caching | `http-client.js`, `connection-store.js`, `tools.js`, `dashboard-view.js` | `settings-store.js`, `connector-routes.js`, `orchestrator.js` | None (`lru-cache`) |
| 4. Circuit breaker & safe write retries | `http-client.js`, `connection-store.js`, `policy.js`, `tools.js`, `dashboard-view.js` | `settings-store.js`, `connector-routes.js`, `orchestrator.js` | None |
| 5. OpenAPI pre-flight validation & response projection | `openapi-ws-tools.js`, `connection-store.js`, `http-client.js`, `tools.js` | `settings-store.js` (`normalizeConnectorAction`) | None |
| 6. Streaming file upload / download bridge | `http-client.js`, `tools.js`, `policy.js`, `service.js` | `ssrf-guard.js` (`pinnedFetchStream`), `secret-guard.js`, `orchestrator.js` (inject `local-folder` mount resolver) | None (`node:fs` streams) |

---

## Phase 1: Reliability & Performance (Items 3 & 4)

### Item 3 — Conditional HTTP Caching (`ETag` / `If-None-Match` / `Last-Modified`)

**Goal:** Cut redundant upstream payload transfers, latency, and API rate-limit usage for repeated `GET`/`HEAD` requests without risking stale writes or cross-credential cache leaks.

#### Changes

1. **Shared persistence & connection config (`src/shared/settings-store.js`, `src/local-connector/connection-store.js`, `src/local-connector/tools.js`):**
   - Add an optional `httpCache` config block to `ConnectorConnection` typedefs, `mergeConnectorSettings()`, `toPublicConnectorConnection()`, `ConnectionStore.upsert()`, and `connection_add` / `connection_update` Zod schemas (defaulting to disabled for backwards compatibility):
     - `enabled: boolean` (default `false`)
     - `ttlMs: number` (default `60_000`, clamped `1_000`..`3_600_000`)
     - `maxEntries: number` (default `100`, clamped `10`..`500`)
     - `maxEntryBytes: number` (default `256 * 1024`, max `2 * 1024 * 1024`)
     - `respectCacheControl: boolean` (default `true`)
   - Invalidate a connection's HTTP cache whenever the connection is updated, toggled, deleted, or its secrets/tokens change.

2. **Cache layer (`src/local-connector/http-client.js`):**
   - Maintain a `Map<string, LRUCache<string, CachedHttpEntry>>` keyed by `connectionId` (using `lru-cache`).
   - Compute a dedicated **cache credential fingerprint** covering **all** auth types — including hashing the active OAuth 2.0 `accessToken` (or `credentialId` + token hash) rather than relying on `_staticAuthFingerprint()` (which returns `null` for `oauth2`).
   - Build deterministic cache keys from: `method | normalizedOriginAndPath | sortedQueryParams | acceptHeader | cacheCredentialFingerprint`.
   - Store `{ status, headers, contentType, body, etag, lastModified, expiresAt, cachedAt, bytes }` (storing the already-scrubbed shaped response so secrets are never cached unredacted).
   - On `GET`/`HEAD` requests when enabled:
     - Skip caching if request has `Cache-Control: no-store` or `req.bypassCache === true`.
     - If a fresh cached entry exists (`Date.now() < entry.expiresAt`), return it immediately with top-level `cache: 'HIT'` (keeping the existing flat return shape of `executeRequest()` backwards-compatible).
     - If stale but has `etag` or `lastModified`, attach `If-None-Match` / `If-Modified-Since`. On `304 Not Modified`, refresh `expiresAt` from the response's `Cache-Control` `max-age` (or fallback `ttlMs`), return the cached body, and set `cache: 'REVALIDATED'`.
     - On `200`, skip storing if response has `Vary: *`, `Cache-Control` contains `no-store` or `private` (when `respectCacheControl` is true), or byte length exceeds `maxEntryBytes`.
   - Never cache non-idempotent methods (`POST`, `PUT`, `PATCH`, `DELETE`).
   - Add `clearCache(connectionId?)` on `ConnectorHttpClient`.

3. **Tools, routes & dashboard UI (`src/local-connector/tools.js`, `src/shared/dashboard-routes/connector-routes.js`, `src/shared/orchestrator.js`, `src/local-connector/dashboard-view.js`):**
   - Add optional `bypassCache?: boolean` on `connection_call_api`.
   - Surface top-level `cache?: 'HIT' | 'REVALIDATED' | 'MISS' | 'BYPASS'` on `executeRequest()` results when caching is enabled or bypassed.
   - Add `POST /api/connector/cache/clear` in `connector-routes.js` + `connectorClearCache(id?)` in `orchestrator.js`.
   - Add a compact cache toggle + TTL field and a `"Clear Cache"` button in the connection editor modal.

4. **Tests (`tests/local-connector/`):**
   - Fresh cache hit avoids network call (`cache: 'HIT'`).
   - Expired entry sends `If-None-Match` / `If-Modified-Since` and serves cached body on `304` (`cache: 'REVALIDATED'`).
   - `Cache-Control: no-store`, `private`, and `Vary: *` bypass cache storage.
   - Both static credential changes and OAuth 2.0 access token changes isolate cache entries.
   - `POST` requests never hit or populate cache.
   - `bypassCache: true` forces a live fetch (`cache: 'BYPASS'`).

---

### Item 4 — Circuit Breaker, `Retry-After` Backoff & `Idempotency-Key`

**Goal:** Prevent cascading hangs/retries when upstream APIs are degraded, obey server-directed rate-limit pauses, and make retried writes safe against duplicate side effects.

#### Changes

1. **Shared persistence & connection config (`src/shared/settings-store.js`, `src/local-connector/connection-store.js`, `src/local-connector/tools.js`):**
   - Add optional `idempotency?: { autoHeader?: boolean, headerName?: string }` (default `headerName: 'Idempotency-Key'`, `autoHeader: false`, validated via `HEADER_NAME_RE` and forbidden header checks) and optional `circuitBreaker?: { failureThreshold?: number, openDurationMs?: number }` to `ConnectorConnection` typedefs, `mergeConnectorSettings()`, `ConnectionStore.upsert()`, and `connection_add` / `connection_update` Zod schemas.

2. **Circuit breaker class (`src/local-connector/http-client.js`):**
   - Add a lightweight per-connection `CircuitBreaker` (`closed` → `open` → `half_open`):
     - `failureThreshold` (default `5` consecutive terminal `5xx` / `429` / network / timeout failures; `4xx` other than `429` does **not** trip the breaker).
     - `openDurationMs` (default `30_000`, clamped `5_000`..`300_000`).
     - `halfOpenMaxProbes` (default `1`).
   - Record a breaker failure only when an `executeRequest()` call **terminally fails** after retries are exhausted (an intermediate `429` that succeeds after obeying `Retry-After` resets consecutive failures rather than tripping the breaker).
   - When `open`, fail fast with a structured error (`code: 'CIRCUIT_OPEN'`, `retryAfterMs`) without calling `pinnedFetch`.
   - Reset to `closed` on the first successful probe in `half_open`, or re-open on failure.
   - Expose `getCircuitState(connectionId)` and `resetCircuit(connectionId)` on `ConnectorHttpClient`.

3. **`Retry-After` & jittered backoff (`src/local-connector/http-client.js`):**
   - Refactor/extend the existing `computeRetryDelayMs(rawHeader, attempt, maxCapMs = 30_000)` (replacing the `5_000 ms` cap with `30_000 ms`) to parse both delta-seconds and HTTP-date `Retry-After` headers and apply ±25% full jitter while respecting caller `AbortSignal`.
   - If a server-supplied `Retry-After` exceeds the remaining request `timeoutMs` budget, fail fast with a clear rate-limit error instead of sleeping until timeout.
   - Retry on `429` and transient `502`/`503`/`504` for safe methods (`GET`/`HEAD`/`OPTIONS`), and for `POST`/`PATCH` **only** when an `idempotencyKey` is present.
   - Preserve the existing single `401` OAuth refresh-and-retry path as distinct from transient backoff retries.

4. **Optional `Idempotency-Key` support (`src/local-connector/http-client.js`, `src/local-connector/tools.js`):**
   - Accept an optional `idempotencyKey?: string` parameter on `POST`/`PATCH` calls in `connection_call_api` and `connection_batch_call` (or auto-generate `crypto.randomUUID()` once per logical request when `conn.idempotency?.autoHeader` is `true`, reusing that exact key across retries).
   - Refuse to auto-retry `POST`/`PATCH` on `5xx`/network errors unless an `idempotencyKey` is present.

5. **Dashboard, routes & MCP status (`src/shared/dashboard-routes/connector-routes.js`, `src/shared/orchestrator.js`, `src/local-connector/tools.js`, `src/local-connector/dashboard-view.js`):**
   - Add `POST /api/connector/circuit/reset` in `connector-routes.js` + `connectorResetCircuit(id)` in `orchestrator.js`.
   - Include circuit state (`state`, `consecutiveFailures`, `retryAfterMs`) in `connection_get` / `connections_list` and show a badge + `"Reset Circuit"` button on open circuits in `dashboard-view.js`.

6. **Tests (`tests/local-connector/`):**
   - Trips after N consecutive terminal `5xx`/network failures; ignores `400`/`404`; does not trip on a `429` that recovers on retry.
   - Fails fast while `open`, allows one probe in `half_open`, resets on `200`, re-opens on `503`.
   - `computeRetryDelayMs()` handles integer seconds, HTTP-date, invalid strings, jitter bounds, and `30_000 ms` cap.
   - Reuses the exact `Idempotency-Key` across retried `POST` requests; refuses to retry non-idempotent `POST` without a key.

---

## Phase 2: Durable Events & Schema Safety (Items 2 & 5)

### Item 2 — Persistent Inbound Webhook Queue & `local-automation` Trigger Bridge

**Goal:** Ensure HMAC-verified inbound webhooks can be received over HTTP (`202 Accepted`), survive process restarts in SQLite, support replay/acknowledgement, and track dispatch outcomes through the existing `sharedEventBus` → `local-automation` trigger pipeline without duplicate firing.

#### Changes

1. **SQLite persistence (`src/shared/audit-store.js` & `src/local-connector/inbound-webhook-queue.js`):**
   - Add an `inbound_webhook_events` table in `AuditStore` (migrated idempotently in `_initSchema()`):
     - `id TEXT PRIMARY KEY`
     - `connection_id TEXT NOT NULL`
     - `event_type TEXT`
     - `headers_json TEXT NOT NULL` (redacted, allowlisted safe headers only — never raw `Authorization`/`Cookie`)
     - `payload_json TEXT NOT NULL` (capped at `MAX_INBOUND_WEBHOOK_BYTES = 64 * 1024`)
     - `signature_valid INTEGER NOT NULL`
     - `status TEXT NOT NULL DEFAULT 'pending'` (`pending` | `dispatched` | `failed` | `dead_letter` | `acked`)
     - `attempts INTEGER NOT NULL DEFAULT 0`
     - `last_error TEXT`
     - `received_at INTEGER NOT NULL`
     - `processed_at INTEGER`
   - Add indexed queries (`idx_inbound_wh_conn_status_time`) and retention pruning (default: keep latest 2,000 events / 14 days).
   - Keep `InboundWebhookQueue`'s existing public interface, adding optional `store` (`AuditStore`) injection so unit tests can run purely in-memory while runtime instances persist to SQLite.
   - Add `ack(eventId)`, `markDispatched(eventId)`, `markFailed(eventId, err, maxRetries)`, `get(eventId)`, and filtered `list({ connectionId, status, sinceMs, limit })` methods.
   - Hydrate recent unacknowledged counts on startup.

2. **Shared queue ownership & HTTP inbound receiver (`src/local-connector/service.js`, `src/local-connector/tools.js`, `src/shared/gateway-server.js` / `src/shared/rest-router.js`, `src/shared/orchestrator.js`):**
   - Instantiate a single shared `InboundWebhookQueue` on `LocalConnectorService` (backed by `auditStore` when provided) and pass it into `createConnectorTools({ ..., webhookQueue })` (eliminating the disconnected fallback queue in `tools.js`).
   - Add an HTTP inbound webhook receiver route (e.g. `POST /connector/webhooks/:connectionId/inbound`) with per-connection rate limiting, `64 KiB` body cap, constant-time HMAC-SHA256 verification against the connection's `secrets.webhookSecret`, immediate SQLite persistence (`pending`), and fast `202 Accepted` response `{ ok: true, eventId }`.

3. **Status-tracked `local-automation` trigger bridge (`src/local-automation/event-trigger-manager.js`, `src/shared/internal-event-bus.js`):**
   - Reuse the **existing** `sharedEventBus` `'connector_webhook'` publication in `InboundWebhookQueue.ingest()` and subscription in `AutomationEventTriggerManager` (avoiding a second parallel trigger path that would double-fire workflows or bypass `allowUnattendedWrite` and concurrency caps).
   - Extend `AutomationEventTriggerManager._handleConnectorWebhook()` to support optional `eventType` filtering on workflow triggers and publish/report dispatch outcome (`connector_webhook_result` or injected `onWebhookDispatchResult(eventId, { ok, error })` callback via `orchestrator.js`) so `InboundWebhookQueue` updates `status` (`dispatched` / `failed` / `dead_letter` once `attempts > maxRetries`) and `last_error`.
   - Respect `local-connector` / global read-only mode (persist event safely as `pending`, hold workflow dispatch until read-only mode is lifted or replay is requested).

4. **Tools, routes & dashboard UI (`src/local-connector/tools.js`, `src/shared/dashboard-routes/connector-routes.js`, `src/shared/orchestrator.js`, `src/local-connector/dashboard-view.js`):**
   - Extend `connection_webhook_events_list` with optional `status`, `eventType`, and `sinceMs` filters.
   - Add `connection_webhook_event_ack` and `connection_webhook_event_replay` (write-gated, `connector:write`) to acknowledge or re-publish `failed`/`dead_letter`/`pending` events.
   - Add `POST /api/connector/webhooks/ack` and `POST /api/connector/webhooks/replay` in `connector-routes.js` + `orchestrator.js`.
   - Add a collapsible Inbound Webhooks panel in `dashboard-view.js` with status pills (`pending`/`dispatched`/`dead_letter`/`acked`) and Ack/Replay actions (following dashboard parity rules: `sec-details`, `section-summary`, accessible `<table>` with `aria-label`).

5. **Tests (`tests/local-connector/`, `tests/local-automation/`):**
   - Events persist across closing and reopening `AuditStore` / `InboundWebhookQueue`.
   - HTTP inbound receiver verifies HMAC-SHA256, rejects invalid/oversized payloads, and returns `202 Accepted`.
   - Redacted headers strip `Authorization` / `Cookie` / secret headers.
   - Existing `AutomationEventTriggerManager` dispatches matching `eventType` only once (no duplicate dispatch), marks `dead_letter` after `maxRetries`, respects Read-Only mode, and replays cleanly.
   - Retention pruning keeps row count bounded.

---

### Item 5 — OpenAPI Pre-Flight Schema Validation & Response Projection

**Goal:** Persist imported OpenAPI actions with compact parameter/body schemas, catch invalid requests *before* hitting upstream APIs, and let agents project/trim large JSON responses to protect LLM context budgets.

#### Changes

1. **Preserve compact schemas during import (`src/local-connector/openapi-ws-tools.js`, `src/shared/settings-store.js`, `src/local-connector/connection-store.js`):**
   - Extend `parseOpenApiOperations()` so each imported action stores (capped at 16 KiB serialized per action, dereferencing local `#/components/schemas/...` refs up to depth 4 while rejecting circular refs):
     - `pathParams`: `Array<{ name: string, required: boolean, schema?: Record<string, unknown> }>`
     - `queryParams`: `Array<{ name: string, required: boolean, schema?: Record<string, unknown> }>`
     - `requestBodySchema`: compact JSON Schema subset (`type`, `required`, `properties`, `items`, `enum`, `minLength`, `maxLength`, `minimum`, `maximum`, `pattern`, `additionalProperties`).
   - Update `ConnectorAction` typedefs + `normalizeConnectorAction()` in `src/shared/settings-store.js` and `validateConnectorAction()` in `src/local-connector/connection-store.js` to preserve and size-cap `pathParams`, `queryParams`, and `requestBodySchema`.
   - Update `connection_import_openapi` in `src/local-connector/tools.js`: when `connectionId` and `save: true` (default `true` when `connectionId` is passed) are provided, persist imported actions onto the connection via `ConnectionStore`, reconciling the cap between `MAX_OPENAPI_ACTIONS` (`100`) and `MAX_ACTIONS_PER_CONNECTION` (`50`) by truncating to `MAX_ACTIONS_PER_CONNECTION` (or raising `MAX_ACTIONS_PER_CONNECTION` consistently across `settings-store.js` and `connection-store.js`) and returning `savedCount` + `truncated`.
   - Implement a deterministic recursive validator (~120 lines) covering the JSON Schema subset above, returning exact field paths on mismatch (e.g. `body.items[0].quantity: expected number >= 1`). Guard `pattern` against ReDoS by capping pattern length (e.g. `<= 256` chars), rejecting nested quantifiers / backreferences, and failing safely on invalid regexes.

2. **Pre-flight validation in `connection_action_run` (`src/local-connector/tools.js`):**
   - Validate `params` (path parameters), `query`, and `body` against the action's stored schemas *before* calling `httpClient.executeRequest()`.
   - On validation failure, throw/return a structured error listing every missing/invalid field and expected schema constraint — **zero outbound HTTP call made**.
   - Add optional `skipValidation?: boolean` escape hatch on `connection_action_run` for APIs with incomplete/drifted OpenAPI specs.

3. **Response field projection (`src/local-connector/http-client.js` & `src/local-connector/tools.js`):**
   - Add optional `select?: string[]` (dot/bracket field paths, e.g. `['id', 'name', 'items[].url']`, max 50 paths) and `maxItems?: number` (truncate arrays with `{ _truncated: true, originalLength }`) on `connection_call_api`, `connection_action_run`, `connection_graphql`, and `connection_paginate`.
   - Implement `projectResponse(data, select, maxItems)` as a pure, prototype-pollution-safe helper (reject `__proto__`, `constructor`, `prototype` segments; use `Object.create(null)` or `Object.defineProperty` when constructing projected objects).
   - Run `projectResponse()` strictly **after** `_shapeResponse()` / `scrubSecretsDeep()` so secret scrubbing always executes across the full payload first.

4. **Tests (`tests/local-connector/`):**
   - Dereferences `#/components/schemas/...` safely and rejects circular `$ref`.
   - `connection_import_openapi` persists action schemas onto `connectionId` and round-trips through `SettingsStore`.
   - Blocks malformed `connection_action_run` calls before network dispatch with accurate field-path errors; `skipValidation: true` bypasses local validation.
   - Rejects unsafe/ReDoS `pattern` regexes cleanly.
   - `projectResponse()` selects nested paths and array wildcards, truncates oversized arrays, and rejects `__proto__` / `constructor` / `prototype` segments.

---

## Phase 3: Shared Credentials & File Bridge (Items 1 & 6)

### Item 1 — Shared / Reusable Credential Profiles

**Goal:** Decouple authentication credentials from single-origin connections so multiple isolated API connections (e.g. `gcp-compute`, `gcp-storage`, `github-org-a`, `github-org-b`) can share one credential / OAuth token cache while keeping independent `baseUrl`, `pathAllowlist`, `rateLimitPerMin`, and approval policies.

#### Changes

1. **Shared persistence & credential store (`src/shared/settings-store.js`, `src/local-connector/credential-store.js`, `src/local-connector/connection-store.js`):**
   - Add `ConnectorCredentialProfile` / `PublicConnectorCredentialProfile` typedefs and `credentialProfiles: ConnectorCredentialProfile[]` to `ConnectorServiceSettings` in `src/shared/settings-store.js`, plus optional `credentialId?: string` on `ConnectorConnection`.
   - Profile schema:
     - `id: string` (slug matching `CONNECTOR_SLUG_RE`)
     - `name: string`
     - `auth: ConnectorAuth` (non-secret metadata: `apiKey` location/name/prefix, `oauth2` URLs/scopes/grant/clientId/serviceAccountEmail/subject/privateKeyId)
     - `allowedTokenOrigins?: string[]` (HTTPS origin / `https://*.domain` allowlist preventing attaching a credential profile to an unapproved third-party host)
     - `secrets: ConnectorSecrets` (persisted in `settings.json` with `0o600` permissions, redacted in `toPublicConnectorCredentialProfile()` identically to connection secrets)
     - `createdAt`, `updatedAt`
   - Add `setConnectorCredentialSecrets(profileId, secretPatch)` on `SettingsStore`.
   - When `conn.credentialId` is set:
     - Resolve effective `auth` and `secrets` from the referenced credential profile.
     - Validate `conn.baseUrl`'s origin (and any `conn.allowedOrigins`) against the profile's `allowedTokenOrigins` (if configured) before saving or executing a request.
     - Block deletion of a credential profile while any connection still references it, returning the list of dependent connection IDs.

2. **Token cache sharing & OAuth callbacks (`src/local-connector/oauth.js`, `src/shared/orchestrator.js`, `src/shared/dashboard-server.js`):**
   - Support both `connectionId` and `credentialId` targets in `ConnectorOAuthManager`:
     - Key single-flight refresh locks (`_refreshInFlight`) and cached `accessToken` / `refreshToken` / `expiresAt` by `cred:${profileId}` when `conn.credentialId` is set (falling back to `conn.id` for inline credentials).
     - Update `startAuthorization()` / `handleCallback()` and `/connector/oauth/callback` to handle pending states targeting a `credentialId` directly, persisting tokens via `setConnectorCredentialSecrets()`.
   - Rotating or updating a credential profile automatically invalidates `scrubList` caches and `httpCache` entries for all referencing connections, and clears cached `accessToken`/`expiresAt` when OAuth config/keys change.
   - Include all credential profile secrets in `getAllSecretValues()` so `RestRouter` / gateway error redaction covers them too.

3. **Backwards compatibility & migration:**
   - Existing inline `conn.auth` + `conn.secrets` continue to work unchanged with zero forced migration.
   - Provide `credential_create_from_connection` (and a dashboard `"Extract to Shared Credential"` button) to promote an existing connection's auth + secrets into a reusable profile atomically.

4. **Tools, routes & dashboard UI (`src/local-connector/tools.js`, `src/shared/dashboard-routes/connector-routes.js`, `src/shared/orchestrator.js`, `src/local-connector/dashboard-view.js`):**
   - Add `credentials_list`, `credential_add`, `credential_update`, `credential_delete`, and `credential_create_from_connection` (all write-gated except `credentials_list`, secrets never returned in plaintext).
   - Add `/api/connector/credentials` (`POST` upsert), `/api/connector/credentials/secrets`, `/api/connector/credentials/delete`, and `/api/connector/credentials/extract` in `connector-routes.js` + `orchestrator.js`.
   - In the connection create/edit modal, add a toggle between **Inline Credentials** and **Shared Credential Profile**, and add a Credential Profiles table showing referencing connection counts.

5. **Tests (`tests/local-connector/`, `tests/shared/`):**
   - `SettingsStore` round-trips `credentialProfiles` and `conn.credentialId` and never exposes profile secrets in `getPublic()`.
   - Two connections referencing one `credentialId` reuse a single OAuth access token and single-flight refresh lock.
   - `authorization_code` OAuth callback updates the credential profile directly.
   - `allowedTokenOrigins` blocks attaching or calling a credential profile against an unapproved host.
   - Deleting a referenced profile fails with dependent connection IDs.
   - Rotating a profile secret invalidates both `scrubList` and `httpCache` across dependent connections.

---

### Item 6 — Streaming File Upload / Download Bridge with `local-folder`

**Goal:** Upload files (multipart/form-data or raw binary) from mounted `local-folder` paths and stream large API downloads directly to disk without buffering megabytes into heap memory or LLM context, while preserving full SSRF DNS-pinning and `local-folder` mount/Secret Guard boundaries.

#### Changes

1. **Streaming SSRF-guarded HTTP primitive (`src/shared/ssrf-guard.js`):**
   - Extend `src/shared/ssrf-guard.js` with `pinnedFetchStream(rawUrl, options)` (reusing the exact same `validateOutboundUrl()`, DNS-pinning, redirect hop re-validation, `stripCrossOriginAuthHeaders()`, `blockedLocalPorts`, and `blockMetadataIps` logic as `pinnedFetch()`):
     - Accepts streaming request bodies (`Readable` / `AsyncIterable` / `Buffer` / `string`) with explicit `content-length` or chunked framing (`duplex: 'half'`), disallowing cross-origin 307/308 redirects on streaming bodies.
     - Streams the response body via an `onResponseStream(meta, readable)` callback (or returns a bounded readable stream) enforcing `maxBytes` incrementally without buffering the full payload in memory.

2. **Mount boundary, scope & Read-Only verification (`src/local-connector/service.js`, `src/local-connector/tools.js`, `src/local-connector/policy.js`, `src/shared/orchestrator.js`):**
   - Inject a mount-resolver adapter from `local-folder`'s `MountManager` into `LocalConnectorService` via `src/shared/orchestrator.js` (zero direct cross-service import from `src/local-folder/`).
   - Enforce **both** scopes explicitly:
     - `connection_upload_file`: requires `connector:write` **and** `folder:read` (checked explicitly against `ctx.scopes` in the handler).
     - `connection_download_file`: requires `connector:read` **and** `folder:write` (checked explicitly against `ctx.scopes` in the handler).
   - Enforce Read-Only boundaries:
     - Uploads respect `local-connector` / global Read-Only mode and `ApprovalQueue` write gating.
     - Downloads respect `local-folder` Read-Only mode (`isFolderReadOnly()`) **and** global Read-Only mode (fail closed if either is active).
   - Re-verify `realpath` mount containment and `checkSecretGuard()` (imported from `src/shared/secret-guard.js`) to block `.env`, private keys, and credential files before opening any file handle.

3. **Streaming uploads (`src/local-connector/http-client.js`, `src/local-connector/tools.js`):**
   - Add `connection_upload_file` (and `executeStreamUpload()` on `ConnectorHttpClient`):
     - Inputs: `connectionId`, `path`, `method` (`POST`/`PUT`/`PATCH`, default `POST`), `localPath`, `mode: 'multipart' | 'binary'`, `fieldName` (default `'file'`), optional `contentType`, optional `fields` (extra multipart text fields), optional `idempotencyKey`.
     - Enforce configurable `maxUploadBytes` (default `50 MiB`).
     - Stream file bytes via `fs.createReadStream(canonicalPath)` (for binary mode) or a lightweight streaming multipart/form-data generator wrapping `fs.createReadStream()` with an accurately computed `Content-Length` header, sent through `pinnedFetchStream()`.
     - Scrub auth headers and error messages normally; support single `401` OAuth refresh + retry by recreating the file read stream.

4. **Streaming downloads (`src/local-connector/http-client.js`, `src/local-connector/tools.js`):**
   - Add `connection_download_file` (and `executeStreamDownload()` on `ConnectorHttpClient`):
     - Inputs: `connectionId`, `path`, `query`, `headers`, `saveToPath`, `overwrite` (default `false`), `maxDownloadBytes` (default `100 MiB`).
     - Resolve and validate parent directory containment inside a mounted folder; refuse symlink targets and enforce `overwrite: false` by default (`O_EXCL` / pre-check).
     - Stream response bytes from `pinnedFetchStream()` into a temporary sibling file (`.part-<uuid>`), enforcing `maxDownloadBytes` incrementally, computing SHA-256 on the fly via `crypto.createHash('sha256')`, and atomically renaming to the final path on completion.
     - Clean up the `.part-<uuid>` file on error, abort, or size-limit overflow.
     - Return compact metadata only: `{ ok, status, savedPath, bytes, contentType, sha256 }` (never dump binary bytes into tool output).

5. **Tests (`tests/local-connector/`, `tests/shared/`):**
   - `pinnedFetchStream()` enforces SSRF DNS-pinning, blocked local ports, IMDS IP blocking, and `maxBytes` without buffering full payloads.
   - Multipart upload sends correct boundary, field name, extra fields, filename, `Content-Length`, and exact byte payload.
   - Binary `PUT` streams exact file bytes and rejects files exceeding `maxUploadBytes`.
   - Download writes atomically, returns accurate SHA-256, refuses overwrite when `overwrite: false`, and cleans up `.part-*` files on abort/overflow/network error.
   - Blocks paths outside mounted folders, symlink escapes, Secret Guard matches (`.env`, `*.pem`), `local-folder` Read-Only mode on downloads, and missing `folder:read` / `folder:write` scopes.

---

## Post-Implementation Validation Specification

Every phase must pass **all five validation layers** below before merging/pushing. Do not mark a phase complete with any skipped or failing check.

### 1. Static, Build, Invariant & Coverage Gates (Per Phase)

Run the full CI suite locally and confirm exit code `0`:

```bash
npm run build:check
npm run check:invariants
npm run lint
npm run format:check
npm run typecheck
npm run test:coverage:ci
```

- **Coverage headroom:** Keep overall lines, branches, and functions comfortably above the `75% / 75% / 75%` CI thresholds (`>= 76%` recommended to absorb ±0.1–0.2% Node 24 V8 branch variance).
- **Invariant checks:** Confirm `no-cross-service-import`, dashboard table `aria-label`/`<caption>`, and no fragmented `*-edge.test.js` files pass `check:invariants`.
- **Diff hygiene:** Review `git diff --stat` to verify zero accidental secrets, stray fixtures, or unrelated changes.

### 2. Per-Phase Functional & Integration Validation Matrix

Run deterministic local HTTP mock server integration tests (using `createTempDir()` and `waitFor()` from `tests/helpers/test-utils.js`, zero fixed `setTimeout` polling) verifying end-to-end behavior:

| Phase | Scenario | Expected Verification Outcome |
| --- | --- | --- |
| **Phase 1 (Item 3)** | Repeat `GET` against local mock server returning `ETag: "v1"` + `Cache-Control: max-age=60` | 1st call: `cache: 'MISS'`, upstream hit count = 1. 2nd call: `cache: 'HIT'`, upstream hit count still = 1. After expiry: sends `If-None-Match: "v1"`, receives `304`, returns cached body with `cache: 'REVALIDATED'`. |
| **Phase 1 (Item 3)** | OAuth token refresh or credential rotation between two `GET` calls | Cache key changes; second call is a `MISS` and never serves the prior identity's cached payload. |
| **Phase 1 (Item 3)** | `POST /api/connector/cache/clear` + connection update/toggle | Immediately evicts cached entries for that connection. |
| **Phase 1 (Item 4)** | Mock server returns `429` with `Retry-After: 1` on attempt 1, `200` on attempt 2 | Succeeds on attempt 2; circuit breaker remains `closed` (`consecutiveFailures === 0`). |
| **Phase 1 (Item 4)** | Mock server returns 5 consecutive `503` responses (after retries) | Breaker transitions `closed` → `open`; 6th request fails fast with `CIRCUIT_OPEN` without hitting upstream; after `openDurationMs`, 1 probe enters `half_open`, succeeds on `200`, and resets to `closed`. |
| **Phase 1 (Item 4)** | `POST` with `idempotencyKey` vs. without `idempotencyKey` on `503` | With key: retries and sends identical `Idempotency-Key` header on every attempt. Without key: does **not** retry. |
| **Phase 2 (Item 2)** | `POST /connector/webhooks/:id/inbound` with valid HMAC-SHA256 | Returns `202 Accepted` immediately; row exists in SQLite `inbound_webhook_events`; survives `AuditStore` close + reopen; `AutomationEventTriggerManager` triggers matching workflow exactly once and updates row status to `dispatched`. |
| **Phase 2 (Item 2)** | Failing workflow + replay + ack | Exceeding `maxRetries` transitions row to `dead_letter` with `last_error`; `connection_webhook_event_replay` re-dispatches; `connection_webhook_event_ack` marks `acked`. Invalid HMAC or >64 KiB payload returns `401`/`413` with zero rows written. |
| **Phase 2 (Item 5)** | `connection_import_openapi` with `#/components/schemas/$ref` + `save: true` | Actions persist onto connection and survive `SettingsStore` reload; `connection_action_run` with invalid body/query fails pre-flight with exact field paths and **0 upstream hits**; `skipValidation: true` reaches upstream. |
| **Phase 2 (Item 5)** | `connection_call_api` with `select: ['id', 'items[].url']`, `maxItems: 2` | Secret scrubbing runs on full response first, then projection returns only selected fields + `{ _truncated: true, originalLength }`; `__proto__` path rejected. |
| **Phase 3 (Item 1)** | Two connections (`conn-a`, `conn-b`) sharing one OAuth `credentialId` | Concurrent calls share a single-flight token fetch (1 token endpoint POST); token cached under `cred:<id>`; attaching `credentialId` to a host outside `allowedTokenOrigins` is rejected; deleting referenced profile returns `['conn-a', 'conn-b']`. |
| **Phase 3 (Item 6)** | `connection_upload_file` (multipart + binary) & `connection_download_file` | Streams multi-MiB test file through `pinnedFetchStream()` with exact byte & SHA-256 parity; `.part-*` temp file is atomically renamed on success and removed on abort/overflow; symlink escape, `.env` file, missing `folder:read`/`folder:write` scope, and `local-folder` Read-Only mode are all blocked. |

### 3. Security & Secret-Leakage Audit Checklist (Per Phase)

Verify explicitly via automated assertions and manual diff review:

- [ ] `settingsStore.getPublic()` and `connectionStore.listPublic()` never contain `privateKey`, `clientSecret`, `accessToken`, `refreshToken`, `webhookSecret`, or credential profile secrets.
- [ ] Error messages, audit log entries (`sanitizeConnectorArgsForAudit()`), and cached HTTP responses scrub all connection and credential profile secrets.
- [ ] `pinnedFetchStream()` blocks loopback self-ports (`8931`, `8932`, `8933`, `4430`), cloud metadata IPs (`169.254.169.254`), and strips `Authorization` on cross-origin redirects.
- [ ] Inbound webhook headers stored in SQLite exclude `authorization`, `cookie`, and `x-api-key` / secret headers.
- [ ] OpenAPI JSON Schema `pattern` validator rejects ReDoS patterns without hanging the event loop.

### 4. Dashboard Visual, Interactive & Accessibility Validation (Every Phase Touching `dashboard-view.js`)

Run a headless Playwright verification against the live loopback dashboard (`/connector`) at **both desktop (`1440x900`) and mobile (`390x844`)** viewports:

- [ ] Capture screenshots of the Local Connector dashboard, Connection Editor modal (cache/idempotency controls, Inline vs. Shared Credential toggle), Inbound Webhooks panel, and Credential Profiles table.
- [ ] Assert **zero horizontal overflow** (`document.documentElement.scrollWidth <= window.innerWidth`) at both `1440px` and `390px`.
- [ ] Assert **zero console errors** and **zero uncaught page errors** while opening modals, toggling controls, and triggering `Clear Cache` / `Reset Circuit` / `Ack` / `Replay`.
- [ ] Verify accessibility parity: all tables have `aria-label` / `<caption>`, all toggles use shared `.toggle-list`/`.switch` controls, sections use `sec-details` / `section-summary` without double carets, and keyboard focus/Escape works inside modals.

### 5. Remote CI Matrix Verification (After Push)

After pushing each phase to `origin main`, poll GitHub Actions until all **4 CI matrix jobs** (`ubuntu-latest` + `windows-latest` × Node `22` + Node `24`) pass green.

---

## Sequencing Summary

1. **Phase 1 (Items 3 & 4):** Highest immediate reliability/latency win with the smallest blast radius (`settings-store.js` + `http-client.js` + `connection-store.js` + `connector-routes.js`).
2. **Phase 2 (Items 2 & 5):** Durable event pipeline and schema safety (`audit-store.js` + `inbound-webhook-queue.js` + `event-trigger-manager.js` + `openapi-ws-tools.js`).
3. **Phase 3 (Items 1 & 6):** Cross-cutting auth reuse and streaming file I/O (`settings-store.js` + `credential-store.js` + `oauth.js` + `ssrf-guard.js` + `local-folder` mount adapter).
