# Implementation Plan: Quick Wins, Token Efficiency, Service Power-Ups & MCP 2 Prep

## 1. Scope, Goals & Guardrails

Deliver high-impact, transport-agnostic improvements, service power-ups, observability, headless CLI tooling, and Dashboard / MCP App parity across `samliew/local-mcp` while aligning every new and existing tool contract with the stateless MCP `2026-07-28` specification (`server/discover` readiness, per-token tool visibility, deterministic `tools/list`, structured `outputSchema`, `isError: true` validation errors, and explicit handles) — **without** performing the `@modelcontextprotocol/server` v2 transport migration yet.

### Non-Goals (Explicitly Out of Scope)
- Migrating gateway transport to `@modelcontextprotocol/server` v2 (`server/discover`, `subscriptions/listen`, MRTR elicitation, `io.modelcontextprotocol/tasks`).
- Deprecated MCP primitives (`roots/list`, `sampling/createMessage`, `logging/setLevel`, new HTTP+SSE or DCR features).
- Monolith splitting (`src/shared/orchestrator.js` 5,869 L, `src/shared/dashboard-server.js` 4,232 L) and Rust browser backends (`spec/drafts/implementation-plan-rust-browser-backends.md`).
- Bumping `package.json`, `package-lock.json`, `server.json`, or `src/shared/mcp-app-shell.js` version numbers until implementation is complete and CI is 4/4 green.

### Cross-Cutting Engineering & Review Rules (Apply to Every Phase)
1. **Type safety:** Every new/edited `.js` file must start with `// @ts-check` and pass `npm run typecheck`.
2. **Explicit handles (MCP 2 readiness):** Never store hidden transport-session state for new tools; return explicit IDs (`profileName`, `snapshotId`, `sessionId`, `workflowId`, `tunnelId`, `queryId`) and require callers to pass them back.
3. **Security boundaries:**
   - Every write/mutating tool must respect `readOnly` (per-service and global), `ApprovalQueue` gating where destructive/external, and `isTargetAllowedForCaller()` (`exposeToLocalAi` / `exposeToRemoteAi`).
   - File/archive/Git/SSH paths must be canonicalised (`realpath`) inside mounted roots and strictly excluded from `~/.local-mcp/` / `LOCAL_MCP_DATA_DIR` (`assertNotInsideLocalMcpDataDir`).
   - Outbound HTTP/WS/CIMD/OpenAPI fetches must go through `pinnedFetch` (`src/shared/ssrf-guard.js`) with bounded timeouts and response byte caps.
   - Secret redaction (`redactToken`, `secret-guard.js`, password-field masking) must apply to logs, errors, scrollback, and UI trees.
4. **No shell interpolation:** Always spawn child processes (`git`, `schtasks`, `launchctl`, `systemctl`, `whisper`, etc.) with `shell: false` and explicit argv arrays, using `--` before user-supplied paths/refs.
5. **Commit & CI discipline:** One clean sequential commit per phase (`00548+`), verified locally via `npm run check:invariants`, `npm run lint`, `npm run format:check`, `npm run typecheck`, targeted `node --test`, and `npm run test:coverage:ci` (plus `npm run build && npm run build:check` whenever dashboard SCSS/JS or MCP App files change), then verified 4/4 green on the GitHub Actions CI matrix (`ubuntu-latest` / `windows-latest` × Node 22 / Node 24).

### Dependency & Ordering Rationale

1. **Foundations first (Phases 1–4):** Plan hygiene, shared MCP tool contracts (`toolsetProfile`, `outputSchema`, `isError: true`), auth/OAuth/key lifecycle, and observability land first so every service feature built afterward inherits them automatically with zero retrofit.
2. **Independent services → dependent services (Phases 5–10):** `local-folder`, `local-browser`, `local-terminal`, and `local-db` land before `local-ssh` (so `local-db` can immediately use loopback SSH tunnels) and before `local-automation` (which consumes `file_watch`, `download_complete`, and inbound webhook events from `local-folder`, `local-download`, and `local-connector`). Platform-native `local-desktop` UI Automation runs isolated after backend services.
3. **Consumers last (Phases 11–12):** Headless CLI subcommands wrap the finalised key/audit/log APIs, and Dashboard / MCP App upgrades build once against the final tool and metric shapes (minimising bundle rebuilds).

---

## Phase 1 — `spec/task.md` Reconciliation & Coverage Baseline

- **Goal:** Clear stale backlog items and establish an exact coverage baseline before ratcheting CI gates.
- **Files & Anchors:**
  - `spec/task.md` (`L7`: unchecked UX/Performance plan; `L8`: 85/85 coverage gate; `L10`: MCP Toolset Profiles)
  - `spec/implementation-plan-ux-and-performance.md` → move to `spec/done/implementation-plan-ux-and-performance.md`
  - `package.json` (`L71`: `test:coverage:ci` currently `--test-coverage-lines=75 --test-coverage-branches=75 --test-coverage-functions=75`)
  - `spec/context.md` (must remain ≤ 12,288 bytes per `scripts/check-invariants.mjs`)
- **Detailed Changes:**
  1. Verify all 7 phases of `spec/implementation-plan-ux-and-performance.md` (`@leeoniya/ufuzzy`, `cronstrue`, `lru-cache`, `jsonc-parser`, CodeMirror 6, side-by-side diff, `@dagrejs/dagre`) exist in `package.json` and `src/shared/`, move the plan to `spec/done/`, and mark it `[x]` in `spec/task.md`.
  2. Link `spec/implementation-plan-quick-wins-and-mcp2-prep.md` under `## Active / Queued Work` in `spec/task.md`.
  3. Run `npm run test:coverage:ci` and log exact line/branch/function percentages for `orchestrator.js`, `browser-proxy.js`, `browser-agent.js`, and `local-desktop/tools.js` into `spec/task.md` so progress toward the `85/85/85` gate is measurable.
- **Review & Verification Criteria:**
  - [ ] `spec/implementation-plan-ux-and-performance.md` moved to `spec/done/` with no broken references.
  - [ ] `npm run check:invariants` passes (including `spec/context.md` byte budget).
  - [ ] Baseline coverage numbers recorded verbatim from `npm run test:coverage:ci`.

---

## Phase 2 — Shared MCP Contracts & Per-Token `toolsetProfile` (`compact` / `full`)

- **Goal:** Establish MCP 2-aligned tool conventions across all 9 services before adding new tools — trimming per-turn `tools/list` schema token overhead cleanly (varying **per auth token / profile**, never per connection/session) with deterministic ordering (`SEP-2549`), structured outputs, and actionable validation errors (`SEP-1303`).
- **Files & Anchors:**
  - `src/shared/mcp-service-base.js` (`L52` `_compactHiddenPrefixes`, `L311`/`L354` `toolsetProfile`, `L572` state export, `L653–675` `setToolsetProfile()` & `_isToolVisible()`)
  - `src/shared/unified-mcp.js` (`tools/list` aggregation, per-key `toolProfile` filtering)
  - `src/shared/settings-store.js` (per-service default `toolsetProfile: 'full' | 'compact'`)
  - `src/local-{browser,folder,terminal,desktop,db,connector,download,automation,ssh}/service.js` (`local-ssh/service.js:298` already wires `toolsetProfile`)
  - `src/local-browser/browser-agent.js`, `src/local-connector/{tools,mcp-federation-tools}.js`, `src/local-db/tools.js`, `src/local-automation/tools.js`, `src/local-ssh/tools.js`
- **Detailed Design:**
  1. **`toolsetProfile` wiring across all 9 services:**
     - Add `toolsetProfile: 'full' | 'compact'` (default `'full'` for backwards compatibility) to each service's settings schema in `settings-store.js` and pass it into all 9 service constructors.
     - Audit every service's tools and tag core high-frequency tools with `compactIncluded: true` (keeping panel/app tools `*_open_panel`, `*_app_*`, and secondary admin/batch tools hidden in `compact`).
     - In `unified-mcp.js`, resolve effective tool visibility strictly from `(service.toolsetProfile, callerKey.toolProfile, callerKey.allowedServices, callerKey.allowedTools, grantedScopes, effectiveReadOnly)` — never from transport session state.
     - Sort `tools/list` output deterministically by `tool.name` (`a.name.localeCompare(b.name, 'en')`) to maximise client cache and LLM prompt-cache hit rates.
  2. **`outputSchema` + `structuredContent` on the 5 remaining services:**
     - Add JSON Schema 2020-12 `outputSchema` (no network `$ref`, no unbounded `allOf`/`oneOf`) and matching `structuredContent` (plus JSON-stringified `content[0].text` fallback for older clients) to core tools in:
       - `local-browser` (`browser_inspect_page`, `browser_extract`, `browser_scroll_capture`, `browser_run_task`)
       - `local-connector` (`connections_list`, `connection_test`, `connection_call_api`, `connection_graphql`, `connector_mcp_list`, `connector_mcp_call`)
       - `local-db` (`db_list_connections`, `db_list_schemas`, `db_describe_table`, `db_query`, `db_explain`, `db_execute`)
       - `local-automation` (`automation_workflow_list`, `automation_workflow_dry_run`, `automation_workflow_run`, `automation_workflow_history`, `automation_schedule_list`)
       - `local-ssh` (`ssh_list_hosts`, `ssh_exec`, `ssh_exec_batch`, `ssh_read_file`, `ssh_list_dir`, `ssh_upload_file`, `ssh_download_file`)
  3. **`SEP-1303` validation error standardisation:**
     - In `McpServiceBase`, catch Zod / argument validation failures inside tool dispatch and return `{ isError: true, content: [{ type: 'text', text: ... }] }` with field-level path & message instead of throwing JSON-RPC `-32602` protocol errors, allowing LLMs to self-correct.
  4. **Large-output `resource_link` offloading:**
     - Add a shared helper in `src/shared/` that writes oversized tool outputs (configurable threshold, e.g. > 64 KiB for browser accessibility snapshots, PDF text dumps, or `db_query`/`db_export` results) to a bounded, TTL-evicted temp artifact directory inside the service's scratch store and returns a `resource_link` block (`uri`, `name`, `mimeType`, `sizeBytes`) plus a short preview and exact read/slice instructions.
  5. **Tool annotations audit:**
     - Verify every tool across all 9 services sets explicit `annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint }`. Treat annotations strictly as UX metadata; server-side `readOnly` and `ApprovalQueue` remain authoritative.
- **Security & Edge-Case Checks:**
  - Changing `toolsetProfile` emits `notifications/tools/list_changed` and rejects invalid values (`!== 'full' && !== 'compact'`).
  - Offloaded `resource_link` artifacts are scoped to the owning key/caller, never written inside user mounts unexpectedly, and purged on TTL expiry and daemon shutdown.
- **Test Plan & Verification:**
  - New/updated tests in `tests/shared/toolset-profile.test.js` and `tests/shared/output-schema-parity.test.js`:
    - Verify `compact` hides `*_open_panel` and `*_app_*` across all 9 services and cuts schema token/byte footprint.
    - Verify `tools/list` order is identical across repeated calls and varies only by auth token/profile.
    - Validate sample `structuredContent` outputs against declared `outputSchema` for all 5 newly covered services.
    - Verify invalid tool arguments return `isError: true` with field paths.
    - Verify oversized output triggers `resource_link` offload and cleans up on TTL.
- **Review Acceptance Criteria:**
  - [ ] All 9 services honour `toolsetProfile` from `settings-store.js`.
  - [ ] Deterministic `tools/list` ordering verified in unit tests.
  - [ ] All 9 services emit `outputSchema` on core tools and `isError: true` on input validation failures.

---

## Phase 3 — Auth, OAuth Hardening & API Key Lifecycle

- **Goal:** Tighten API key lifecycle, blast-radius limits, and OAuth 2.1 standards compliance before building headless CLI commands and new automation triggers.
- **Files & Anchors:**
  - `src/shared/keyring-store.js` (`L71–98` `KeyringEntry` / `PublicKeyringEntry`, `verifyToken()`, `redactToken()`)
  - `src/shared/oauth-server.js` (`L590–635` RFC 8414 & RFC 9728 metadata, `grant_types_supported: ['authorization_code', 'refresh_token']`)
  - `src/shared/gateway-server.js` (per-key rate-limit & quota hook)
- **Detailed Design:**
  1. **API key TTL, quotas & per-key rate limits (`keyring-store.js`):**
     - Extend `KeyringEntry` & `PublicKeyringEntry` with:
       - `expiresAt: string | null` (optional ISO-8601 timestamp; reject expired keys on verification with `401` and log `auth_failed` reason `'key_expired'`).
       - `rateLimitPerMin: number | null` (optional per-key sliding-window override applied alongside existing per-IP rate limiting).
       - `usage: { requests: number, errors: number, rateLimited: number }` (throttled persistence matching existing 60s `lastUsedAt` flush, never slowing hot paths).
     - Ensure `redactToken()` continues redacting all active and expired key secrets from logs/errors.
  2. **OAuth RFC 7009 / RFC 7662 & `client_credentials` (`oauth-server.js`):**
     - `POST /oauth/revoke` (RFC 7009): accept `token` + optional `token_type_hint` (`access_token` | `refresh_token`), revoke matching token/refresh chain, and return `200 OK` even for unknown tokens per RFC 7009 §2.2 (preventing token oracle leaks).
     - `POST /oauth/introspect` (RFC 7662): require authenticated caller (loopback or valid client auth), return `{ active: boolean, scope?, client_id?, exp?, iat?, iss?, token_type? }` (or `{ active: false }` without leaking details).
     - `client_credentials` grant: allow pre-registered confidential M2M clients (explicitly created by operator via dashboard/CLI, never self-registered via DCR) to obtain short-lived scoped access tokens for headless CI/automation.
     - Advertise `revocation_endpoint`, `introspection_endpoint`, `client_id_metadata_document_supported: true`, and `authorization_response_iss_parameter_supported: true` in RFC 8414 metadata (`L599–608`).
  3. **OAuth Security Hardening (`SEP-991` CIMD, `SEP-2468` `iss`, `SEP-2352` issuer binding, `SEP-835` incremental scopes):**
     - **CIMD (`SEP-991`):** When `client_id` is an `https://` URL, fetch client metadata JSON via `pinnedFetch` (SSRF-guarded, ≤ 64 KiB body, ≤ 5s timeout, cached ≤ 24h via `lru-cache`), verify `metadata.client_id === requestedClientId` verbatim, validate `redirect_uris`, and rate-limit metadata fetches. Keep DCR (`/oauth/register`) only as backwards-compat fallback.
     - **RFC 9207 `iss` (`SEP-2468`) & issuer binding (`SEP-2352`):** Include `iss=<origin>` on authorization redirect responses and bind issued codes/tokens to the exact issuer origin.
     - **Incremental scopes (`SEP-835`):** When a valid token lacks a required tool scope, return `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="<needed_scopes>", resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
- **Security & Edge-Case Checks:**
  - CIMD must reject private/loopback IPs, non-HTTPS URLs, redirect chains to private IPs, and mismatched `client_id` fields.
  - Constant-time comparison (`verifyToken` / `crypto.timingSafeEqual`) used for all client secrets and key lookups.
  - Expired keys cannot be used even if marked `active: true`; dashboard/CLI clearly badges expired keys.
- **Test Plan & Verification:**
  - `tests/shared/keyring-store.test.js`: expired key rejection, `expiresAt` serialisation, per-key rate-limit breach (`429`), usage counter increment & persistence.
  - `tests/shared/oauth-server.test.js`: `/oauth/revoke` (valid + unknown token), `/oauth/introspect` (active + revoked + expired), `client_credentials` happy/unauthorised paths, CIMD valid fetch + SSRF private-IP block + `client_id` mismatch rejection, `iss` parameter presence, and `WWW-Authenticate` `insufficient_scope` header format.
- **Review Acceptance Criteria:**
  - [ ] RFC 8414 metadata advertises new endpoints and `client_id_metadata_document_supported`.
  - [ ] CIMD SSRF and `client_id` mismatch tests pass.
  - [ ] Key expiry and per-key rate limits enforced at gateway auth boundary.

---

## Phase 4 — Observability Core (Webhooks, Filtered Audit Export, Prometheus `p99` & OTel)

- **Goal:** Put proactive alerting, filtered forensics, and distributed tracing in place before expanding services and CLI tooling.
- **Files & Anchors:**
  - `src/shared/webhook-notifier.js` (`L5–6` `VALID_WEBHOOK_TYPES`, `VALID_WEBHOOK_EVENTS`)
  - `src/shared/audit-log.js` (`L672–698` `exportEntries(format)`, `L705` `query(filter)`)
  - `src/shared/dashboard-server.js` (`L2551–2564` `GET /api/audit/export`)
  - `src/shared/metrics-exporter.js` (`L130–142` `lmcp_requests_total`, `lmcp_latency_ms`)
  - `src/shared/orchestrator.js` (emit new webhook events & wire OTel context)
- **Detailed Design:**
  1. **Webhook events & Slack target (`webhook-notifier.js`):**
     - Expand `VALID_WEBHOOK_EVENTS` to: `'approval_requested' | 'tunnel_failed' | 'job_completed' | 'service_crashed' | 'rate_limited' | 'auth_failed' | 'token_rotated' | 'update_available'`.
     - Expand `VALID_WEBHOOK_TYPES` to: `'ntfy' | 'discord' | 'telegram' | 'slack' | 'generic'`.
     - Implement Slack Block Kit / mrkdwn payload formatter (respecting `pinnedFetch`, 5s timeout, 10s per-event cooldown deduplication, and token redaction).
     - Wire emissions in `orchestrator.js` / `gateway-server.js` for service crashes, rate-limit bursts, failed auth attempts, token rotations, and detected updates.
  2. **Filtered `GET /api/audit/export` (`audit-log.js` + `dashboard-server.js`):**
     - Update `exportEntries(format, filter)` to reuse `this.query(filter)` (capped at a safe maximum export row count, e.g. `maxLimit = 50_000`) when any filter is provided.
     - Parse `since`, `until`, `service`, `outcome`, `tool`, and `q` query parameters on `GET /api/audit/export` and pass them into `exportEntries(format, filter)`.
     - Preserve existing `csvCell()` CSV formula-injection neutralisation (`=`, `+`, `-`, `@`, `\t`, `\r`), `cache-control: no-store`, and `x-content-type-options: nosniff`.
  3. **Prometheus metrics expansion (`metrics-exporter.js`):**
     - Add `p99` latency gauge (`quantile="0.99"`) alongside `0.5` and `0.95` (extending `AuditStore.getLatencyPercentiles()` if `p99Ms` isn't already returned).
     - Add `lmcp_key_requests_total{key_id, outcome}` (using non-secret `key.id` / fingerprint, never key secrets) and `lmcp_tunnel_status{provider}` / `lmcp_tunnel_reconnects_total{provider}`.
  4. **OpenTelemetry (`SEP-414`) trace propagation:**
     - Parse W3C `traceparent` / `tracestate` from MCP `params._meta` and HTTP headers on inbound requests, creating lightweight spans for gateway dispatch, service tool execution, `local-automation` DAG steps, and federated MCP calls.
     - Optional OTLP/HTTP export configured via settings (`observability.otlpEndpoint`, disabled by default; `pinnedFetch` SSRF-safe for loopback/configured collector).
     - **Strict privacy rule:** Never attach raw tool arguments or tool results to span attributes (only `mcp.service`, `mcp.tool`, `mcp.outcome`, `mcp.duration_ms`, `mcp.key_id`). Explicitly strip/allowlist `baggage` before forwarding headers or `_meta` to external/federated MCP servers.
- **Test Plan & Verification:**
  - `tests/shared/webhook-notifier.test.js`: Slack payload formatting, all 5 new event types, cooldown deduplication, secret redaction.
  - `tests/shared/audit-log.test.js`: filtered CSV & JSONL export by `since`/`until`/`service`/`outcome`/`tool`/`q`, plus CSV formula-injection regression (`=CMD(...)`).
  - `tests/shared/metrics-exporter.test.js`: `quantile="0.99"`, `lmcp_key_requests_total`, tunnel metrics, label escaping.
  - `tests/shared/otel-tracing.test.js`: `traceparent` propagation across internal calls, zero argument/result leakage, `baggage` stripped before federated outbound calls.
- **Review Acceptance Criteria:**
  - [ ] No raw secrets or tool payloads appear in Prometheus metrics, webhooks, or OTel spans.
  - [ ] Filtered audit export matches `GET /api/audit` query semantics.

---

## Phase 5 — `local-folder` Power-Ups (Snapshots, Archives & Gated Git Writes)

- **Goal:** Unlock rollback-safe local file and Git workflows in a single service pass.
- **Files & Anchors:**
  - `src/local-folder/snapshot-store.js` (`L235` `list(limit)`, `L245` `get(id)`, `L256` `revert(id, options)`)
  - `src/local-download/archive.js` (reuse safe zip/tar inspection & extraction primitives)
  - `src/local-folder/tools/` (new `snapshot-tools.js` & `archive-tools.js`, wired into `src/local-folder/service.js`)
  - `src/local-folder/tools/git-tools.js` (currently 6 read-only tools)
- **Detailed Design:**
  1. **Snapshot MCP tools:**
     - `snapshot_list` (`read`, `compactIncluded: false`): `{ limit?: number (1–100), pathPrefix?: string }` → returns snapshot IDs, timestamps, tool names, and affected paths.
     - `snapshot_get` (`read`): `{ id: string }` → returns snapshot metadata and bounded diff preview (never raw binary blobs).
     - `snapshot_revert` (`write`, approval-gated): `{ id: string, dryRun?: boolean }` → verifies target path still resolves inside mounted roots and outside `~/.local-mcp/`, restores file content via `SnapshotStore.revert()`.
  2. **Archive MCP tools:**
     - `archive_create` (`write`, approval-gated): `{ mount: string, paths: string[], outputPath: string, format?: 'zip' | 'tar.gz' }` → enforces mounted-root canonicalisation, file count cap, total uncompressed byte cap, and `secret-guard.js` exclusion (never silently bundle `.env` or private keys unless explicitly permitted by mount policy).
     - `archive_extract` (`write`, approval-gated): `{ mount: string, archivePath: string, outputDir: string, overwrite?: boolean }` → strict zip-slip / symlink-escape rejection, max entry count & decompressed byte cap (zip-bomb protection).
  3. **Gated Git write tools + `git_blame` (`git-tools.js`):**
     - Read-only: `git_blame` (`{ mount, path, startLine?, endLine? }`, bounded line range).
     - Approval-gated writes:
       - `git_stage` (`{ mount, paths: string[] }`)
       - `git_unstage` (`{ mount, paths: string[] }`)
       - `git_commit` (`{ mount, message: string }` — strictly no `--no-verify`, no `--amend` unless explicitly opted in and gated)
       - `git_checkout` (`{ mount, ref: string, createBranch?: boolean }` — rejects refs starting with `-` and control chars)
       - `git_stash` (`{ mount, action: 'list' | 'push' | 'pop', message?: string, ref?: string }`)
       - `git_diff_apply` (`{ mount, patch: string, checkOnly?: boolean }` — validates patch size cap and mounted-root target paths)
     - Every Git invocation uses `execFile('git', args, { shell: false })` with `--` before paths/refs. Never exposes `git push --force` or `git reset --hard`.
- **Security & Edge-Case Checks:**
  - Read-only mode blocks all write tools (`snapshot_revert`, `archive_create`, `archive_extract`, and all Git write tools).
  - Flag injection (`--upload-pack`, `-c`, `--exec`) rejected via regex + `--` separator.
  - Zip-slip entries (`../evil`, absolute paths, symlinks pointing outside `outputDir`) abort extraction cleanly before writing.
- **Test Plan & Verification:**
  - `tests/local-folder/snapshot-archive-tools.test.js`: snapshot record → list → get → dryRun → revert; zip-slip & symlink-escape rejection; zip-bomb byte-cap rejection.
  - `tests/local-folder/git-write-tools.test.js`: temp repo lifecycle (`stage`, `unstage`, `commit`, `checkout -b`, `stash push/list/pop`, `diff_apply --check`, `blame`), read-only blocking, flag-injection rejection (`ref: "--help"`).
- **Review Acceptance Criteria:**
  - [ ] All new tools include `outputSchema`, annotations, and `isError: true` validation.
  - [ ] Zero shell interpolation across all new Git and archive paths.

---

## Phase 6 — `local-browser`, `local-terminal` & `local-db` MCP Tool Extensions

- **Goal:** Ship high-value, self-contained tool additions across three independent services.
- **Files & Anchors:**
  - `src/local-browser/profile-manager.js` (`listNamedProfiles`, `listStorageStates`, `readStorageState`, `writeStorageState`, `deleteStorageState`, `isStorageStateProtectedPath`)
  - `src/local-browser/recipe-store.js` (`list`, `find`, `deleteRecipe`)
  - `src/local-browser/browser-agent.js`
  - `src/local-terminal/tools.js`
  - `src/local-db/tools.js` & `src/local-db/drivers/`
- **Detailed Design:**
  1. **`local-browser` session & recipe tools:**
     - `browser_profile_list` (`read`): lists named profiles and active engine.
     - `browser_state_list` (`read`): lists saved storage state names + metadata (cookie count, origin count, mtime — never raw cookie values).
     - `browser_state_save` (`write`, approval-gated) & `browser_state_load` (`write`, approval-gated): save/restore Playwright storage state by validated `PROFILE_NAME_RE` name.
     - `browser_state_export` (`read`, **strictly local-only / approval-gated**): returns summary by default (`includeSecrets: false`); raw cookie/localStorage export blocked for remote AI (`exposeToRemoteAi` gate) and requires explicit approval + loopback/opt-in flag.
     - `browser_recipe_list` (`read`), `browser_recipe_run` (`write`, approval-gated), `browser_recipe_delete` (`write`, approval-gated).
  2. **`local-terminal` preset CRUD, scrollback search & transcript export:**
     - `terminal_list_presets` (`read`): lists configured command presets with parameter definitions (`{{param:default}}`).
     - `terminal_delete_preset` (`write`, approval-gated): removes a preset by ID.
     - `terminal_search_scrollback` (`read`): `{ sessionId, query, isRegex?: boolean, maxMatches?: number (1–200), contextLines?: number (0–5) }` — ReDoS-bounded regex/substring search with `redactToken()` applied to matches.
     - `terminal_export_transcript` (`read` / optional write to mount): exports session output as plain text or asciicast v2 JSONL (redacted, byte-capped).
  3. **`local-db` transactions, saved queries & schema diff/ER:**
     - `db_transaction` (`write`, approval-gated): `{ connectionId, statements: Array<{ sql: string, params?: unknown[] }>, dryRun?: boolean }` — executes atomically inside `BEGIN`/`COMMIT` with guaranteed `ROLLBACK` on any statement error (SQLite, Postgres, MySQL, DuckDB; rejects Redis clearly with `isError: true`).
     - `db_saved_query_list` (`read`), `db_saved_query_save` (`write`), `db_saved_query_delete` (`write`), `db_saved_query_run` (`read`/`write` based on query classification): persisted per connection with parameterised bindings.
     - `db_schema_diff` (`read`): compares two connections/schemas or introspects one schema to emit structured table/column/FK diff plus a ready-to-render Mermaid `erDiagram` string.
     - `db_connection_add` (`write`, approval-gated, loopback/exposure-checked) & `db_connection_delete` (`write`, approval-gated): manages connections without leaking credentials in tool responses.
- **Test Plan & Verification:**
  - `tests/local-browser/state-recipe-tools.test.js`: profile/state list, remote AI export block, `PROFILE_NAME_RE` validation, recipe list/run/delete.
  - `tests/local-terminal/preset-scrollback-tools.test.js`: preset CRUD, scrollback search match caps & secret redaction, asciicast v2 header/event format.
  - `tests/local-db/transaction-saved-query.test.js`: SQLite multi-statement commit + mid-transaction rollback verification, saved query round-trip, Mermaid ER diagram generation, read-only rejection.
- **Review Acceptance Criteria:**
  - [ ] `browser_state_export` never leaks raw cookies to remote AI callers.
  - [ ] `db_transaction` guarantees rollback on failure and rejects unsupported drivers cleanly with `isError: true`.

---

## Phase 7 — `local-ssh` Tunnels & Remote Filesystem Operations

- **Goal:** Expand `local-ssh` beyond its current 7 tools (`src/local-ssh/tools.js`) so remote hosts behind bastions can be managed and tunnelled cleanly (enabling `local-db` to query remote Postgres/MySQL/Redis over local port forwards).
- **Files & Anchors:**
  - `src/local-ssh/tools.js` (`L11` `MAX_TRANSFER_BYTES = 10 MiB`, `L61` `assertNotInsideLocalMcpDataDir`)
  - `src/local-ssh/ssh-client.js` (TOFU host-key pinning, ProxyJump)
  - `src/local-ssh/host-store.js`
  - `src/local-ssh/service.js` (shutdown lifecycle cleanup)
- **Detailed Design:**
  1. **Loopback-only SSH local port forwarding:**
     - `ssh_tunnel_open` (`write`, approval-gated): `{ host, remoteHost?: '127.0.0.1' | string, remotePort: number (1–65535), localPort?: number (0 = ephemeral), idleTimeoutMs?: number }` → binds strictly to `127.0.0.1` (never `0.0.0.0`), returns `{ tunnelId, localHost: '127.0.0.1', localPort, host, remoteHost, remotePort, createdAt }`. Enforces max concurrent tunnels per host/service (e.g. 10) and auto-closes on idle timeout or daemon shutdown.
     - `ssh_tunnel_list` (`read`): lists active tunnels with bytes transferred and age.
     - `ssh_tunnel_close` (`write`): closes a tunnel by `tunnelId`.
  2. **Remote filesystem ops & batch read:**
     - `ssh_remote_fs` (`read` for `stat`/`tail`, approval-gated `write` for `mkdir`/`rm`/`rename`): validates `remotePath` (rejects NUL/control chars and `/` root deletion), bounds `tail` to max 256 KiB / 500 lines.
     - `ssh_read_batch` (`read`): `{ host, paths: string[] (max 20), maxTotalBytes?: number (≤ 512 KiB) }` using `runWithConcurrency()`.
     - `ssh_sync_dir` (`write`, approval-gated): `{ host, mount, localDir, remoteDir, direction: 'upload' | 'download', dryRun?: boolean, maxFiles?: number (≤ 200), maxTotalBytes?: number (≤ 50 MiB) }` — enforces `assertNotInsideLocalMcpDataDir()`, mounted-root canonicalisation, and `secret-guard.js` exclusion on upload.
- **Security & Edge-Case Checks:**
  - Every tool enforces `isTargetAllowedForCaller()` (`exposeToLocalAi` / `exposeToRemoteAi`) and pinned TOFU host-key verification.
  - `ssh_tunnel_open` rejects non-loopback bind addresses and tears down cleanly when the underlying SSH socket drops.
- **Test Plan & Verification:**
  - `tests/local-ssh/tunnels-and-fs.test.js`: mocked SSH client verifying loopback-only bind, max tunnel cap, idle & shutdown teardown, `ssh_remote_fs` root-`rm` rejection, `ssh_read_batch` byte budget cap, and `ssh_sync_dir` `dryRun` + `~/.local-mcp` exclusion.
- **Review Acceptance Criteria:**
  - [ ] Tunnels strictly bind `127.0.0.1` and leave zero orphaned listeners on service stop.
  - [ ] All 6 new tools expose `outputSchema` and respect per-host exposure gates.

---

## Phase 8 — `local-connector` & `local-download` Extensions

- **Goal:** Add API/protocol ingestion and download controls, emitting clean internal events ready for Phase 9's automation event bus.
- **Files & Anchors:**
  - `src/local-connector/tools.js`, `src/local-connector/http-client.js`, `src/local-connector/service.js`
  - `src/local-download/tools.js`, `src/local-download/service.js`
- **Detailed Design:**
  1. **`local-connector` extensions:**
     - `connection_import_openapi` (`write`, approval-gated): accepts inline JSON/YAML spec or `https://` URL (fetched via `pinnedFetch`, ≤ 2 MiB), extracts safe operation definitions into connection actions (capped at 100 actions per import, rejecting invalid/recursive `$ref` loops).
     - `connection_ws_send` / `connection_ws_listen` (`write` / `read`): bounded WebSocket client enforcing `ws://`/`wss://` SSRF validation via `ssrf-guard.js`, max message cap, max byte cap (256 KiB), and hard timeout (≤ 60s).
     - **Inbound webhook event queue:** bounded ring buffer (e.g. 200 events, ≤ 64 KiB payload each) at `POST /api/connector/webhooks/:id` with mandatory HMAC-SHA256 signature verification, read via `connection_webhook_events_list` (`read`), and emitting `connector_webhook` events onto the internal bus.
  2. **`local-download` extensions:**
     - `download_schedule_set` (`write`, approval-gated): configure active download time-windows (e.g. off-peak hours + timezone) and pause/resume queue automatically at window boundaries.
     - `download_throttle_set` (`write`): set dynamic max bytes/sec limit (`0` = unlimited) applied to active/new downloads.
     - `download_transcribe` (`write`, approval-gated, opt-in): invokes local `whisper` / `whisper-cli` binary if configured and present on PATH (`shell: false`, argv array, mounted/download-dir path verification) to generate `.srt`/`.vtt`/`.txt` transcripts — never auto-downloads models or binaries silently.
     - Emit `download_complete` and `download_failed` events (id, url, outputPath, bytes, mimeType) onto the internal bus.
- **Test Plan & Verification:**
  - `tests/local-connector/openapi-ws-inbound.test.js`: OpenAPI spec parsing + size cap + action cap, WS SSRF private-IP block + timeout, inbound webhook HMAC pass/fail + ring-buffer eviction.
  - `tests/local-download/schedule-throttle-transcribe.test.js`: schedule window transitions, throttle validation, missing-whisper graceful `isError: true` message, event emission on completion/failure.
- **Review Acceptance Criteria:**
  - [ ] Inbound webhooks fail closed when HMAC secret is missing or signature mismatches.
  - [ ] OpenAPI and WebSocket tools enforce `ssrf-guard.js` and byte/time limits.

---

## Phase 9 — `local-automation` Control Flow, Event-Driven Triggers & Authoring Tools

- **Goal:** Expand `local-automation` beyond `cron` + `webhook` + manual runs, wiring the events produced in Phases 5 and 8 and adding safe error-recovery/loop primitives plus MCP authoring tools.
- **Files & Anchors:**
  - `src/local-automation/schema.js` (`L12–18` limits, `L47` `onError`, `L178` `trigger` union)
  - `src/local-automation/workflow-runner.js` (execution engine)
  - `src/local-automation/tools.js` (currently 8 tools + `macro_*`)
  - `src/local-folder/mount-watcher.js` (emit `file_watch` events)
  - `src/shared/orchestrator.js` (shared internal event bus)
- **Detailed Design:**
  1. **Internal event bus & new triggers (`schema.js` + `orchestrator.js`):**
     - Extend `WorkflowRunRecord.trigger` (`schema.js:178`) with `'file_watch' | 'download_complete' | 'connector_webhook'`.
     - Add Zod trigger schemas (`fileWatch: { enabled, mount, glob, events, debounceMs (500–60_000), allowUnattendedWrite: false }`, `downloadComplete: { enabled, status: 'completed' | 'failed', allowUnattendedWrite: false }`, `connectorWebhook: { enabled, connectionId, allowUnattendedWrite: false }`).
     - Enforce **loop suppression** (ignore file-watch events generated by a workflow's own output within a cooldown window + max concurrent triggered runs per workflow = 1–3) and **fail-closed unattended writes** (mirroring existing `WorkflowScheduleSchema.allowUnattendedWrite: false`).
  2. **DAG control flow upgrades (`schema.js` + `workflow-runner.js`):**
     - `onErrorStepId?: string`: optional catch/fallback step ID validated in `superRefine()` (must reference an existing step and remain acyclic).
     - `retryBackoffMs?: number` (0–30_000) with bounded exponential backoff + jitter on `retries` (still capped by `MAX_STEP_RETRIES` & `MAX_WORKFLOW_TIMEOUT_MS`).
     - `forEach?: { items: string, maxItems?: number (1–50), concurrency?: number (1–3) }`: bounded template-resolved array iteration with `{{ item }}` and `{{ index }}` variables, enforcing `MAX_INTERMEDIATE_PAYLOAD_BYTES`.
  3. **Gated workflow authoring MCP tools (`tools.js`):**
     - `automation_workflow_validate` (`read`): parses YAML or JSON, runs `validateWorkflowDefinition()` + Kahn cycle check + static scope preflight, returns structured errors/warnings.
     - `automation_workflow_create` (`write`, approval-gated), `automation_workflow_update` (`write`, approval-gated), `automation_workflow_delete` (`write`, approval-gated), and `automation_webhook_configure` (`write`, approval-gated).
     - Preserve the invariant forbidding recursive `automation_*` / `macro_*` step calls (`schema.js:40–43`).
- **Test Plan & Verification:**
  - `tests/local-automation/event-triggers-and-control-flow.test.js`: `file_watch` debounce & self-loop suppression, `download_complete` trigger firing, unattended write refusal when `allowUnattendedWrite: false`, `onErrorStepId` catch execution, `retryBackoffMs` timing, bounded `forEach` item cap, and authoring CRUD + cycle rejection.
- **Review Acceptance Criteria:**
  - [ ] Event-triggered workflows fail closed on write steps unless explicitly opted in.
  - [ ] `superRefine()` rejects invalid/cyclic `onErrorStepId` references.

---

## Phase 10 — `local-desktop` UI Automation / Accessibility Tree

- **Goal:** Move `local-desktop` beyond pixel/OCR-only control by exposing structured OS accessibility trees and text-anchored clicking.
- **Files & Anchors:**
  - `src/local-desktop/tools.js`
  - `src/local-desktop/input-win32.js`, `src/local-desktop/input-darwin.js`, `src/local-desktop/input-x11.js`
- **Detailed Design:**
  1. **`desktop_ui_tree` (`read`):**
     - Parameters: `{ windowTitle?: string, maxDepth?: number (1–8, default 4), maxNodes?: number (1–500, default 200), includeBounds?: boolean }`.
     - Platform backends:
       - Windows (`win32`): PowerShell / UIAutomationClient (`System.Windows.Automation`) invoked via `execFile` (`shell: false`, `-NoProfile -NonInteractive`).
       - macOS (`darwin`): `AXUIElement` bridge gated by existing `AXIsProcessTrusted()` check.
       - Linux (`linux`): AT-SPI D-Bus / `python3-pyatspi` probe with graceful `isError: true` fallback when unavailable.
     - **Privacy rule:** Mask values of any control with `IsPassword` / `AXSecureTextField` / `ROLE_PASSWORD_TEXT` as `"[REDACTED]"` before returning.
  2. **`desktop_click_text` (`write`, approval-gated matching `desktop_mouse`):**
     - Parameters: `{ text: string, matchMode?: 'exact' | 'contains', button?: 'left' | 'right' | 'double', source?: 'auto' | 'ui_tree' | 'ocr', displayId?: number }`.
     - Resolves target bounding-box centre from `desktop_ui_tree` first (or `screen_ocr` fallback), reports ambiguity cleanly if multiple matches exist (returning candidate bounds rather than guessing silently), and dispatches via existing `desktop_mouse` pipeline.
- **Test Plan & Verification:**
  - `tests/local-desktop/ui-tree-and-click-text.test.js`: mocked Win32/macOS/Linux responses verifying depth/node caps, password-field masking (`[REDACTED]`), permission-denied handling, single-match click dispatch, and multi-match disambiguation output.
- **Review Acceptance Criteria:**
  - [ ] Password/secure text fields are always masked.
  - [ ] Graceful degradation on headless CI runners (Linux/Windows without desktop session).

---

## Phase 11 — Cross-Platform Startup & Headless CLI Subcommands

- **Goal:** Make `local-mcp` first-class for headless macOS/Linux/Windows operators by wrapping the finalised Phase 3 key lifecycle and Phase 4 audit/log APIs.
- **Files & Anchors:**
  - `src/shared/startup-installer.js` (`L202–230` `installWindowsStartup` / `uninstallWindowsStartup`, currently `win32` only)
  - `bin/local-mcp.js` and `src/shared/config.js` (`L31` `CliCommand`)
- **Detailed Design:**
  1. **Cross-platform `install-startup` / `uninstall-startup` (`startup-installer.js`):**
     - **macOS (`darwin`):** Generate valid XML `~/Library/LaunchAgents/com.samliew.local-mcp.plist` (`ProgramArguments`, `RunAtLoad`, `KeepAlive`, `StandardOutPath`/`StandardErrorPath`, XML-escaped paths) and invoke `launchctl load`/`unload` (or `bootstrap`/`bootout`).
     - **Linux (`linux`):** Generate `~/.config/systemd/user/local-mcp.service` (`ExecStart` with systemd-escaped paths containing spaces, `Restart=on-failure`) and run `systemctl --user daemon-reload` + `enable --now` / `disable --now`.
     - **Windows (`win32`):** Keep existing `LocalMCP.vbs` login launcher and add `--scheduler` flag for native Windows Task Scheduler (`schtasks /Create` / `/Delete` with `shell: false`).
  2. **Headless CLI subcommands (`bin/local-mcp.js`):**
     - `local-mcp keys list [--json]` / `keys create --name <n> [--expires <iso|30d>] [--profile <p>] [--services <list>] [--rate-limit <n>]` / `keys revoke <id>`
     - `local-mcp config get <key>` / `config set <key> <value>` / `config diff` (non-default overrides) / `config profile <list|apply>`
     - `local-mcp audit [--since <iso>] [--until <iso>] [--service <s>] [--outcome <o>] [--tool <t>] [--format table|jsonl|csv] [--limit <n>]`
     - `local-mcp logs [--service <s>] [--lines <n>] [--follow]`
     - `local-mcp doctor [--json] [--fix]` (invokes targeted service self-repair headlessly)
     - Never print raw key secrets to stdout unless `keys create` is explicitly invoked (print once with masked reminder).
- **Test Plan & Verification:**
  - `tests/shared/startup-installer.test.js`: unit tests for `plist` XML escaping, `systemd` unit escaping (including paths with spaces & quotes), and Windows VBS/Task Scheduler argument generation across all 3 platforms (using injected temp dirs & mock runners).
  - `tests/shared/cli-headless.test.js`: test `keys`, `config get/set/diff`, `audit` filters, `logs`, and `doctor --json` outputs.
- **Review Acceptance Criteria:**
  - [ ] `install-startup` works cleanly on `win32`, `darwin`, and `linux` with control-character rejection (`CONTROL_CHAR_RE`).
  - [ ] Every new CLI command supports `--json` for scripting and never leaks secrets on `--help` or `config diff`.

---

## Phase 12 — Dashboard UI & MCP App Interactivity Parity

- **Goal:** Build all dashboard UI and MCP App upgrades in one final pass against the finalised tool schemas, profiles, and metrics (minimising SCSS/JS/HTML bundle rebuilds). Note: `src/shared/mcp-app-shell.js` already uses `@modelcontextprotocol/ext-apps`, so this phase focuses on live refresh, rich interactivity, dedicated `/browser` view, and telemetry charts.
- **Files & Anchors:**
  - `src/shared/mcp-app-shell.js` (add opt-in live polling/refresh helper with visibility-pause & teardown cleanup)
  - `src/local-{automation,db,ssh,folder,desktop}/mcp-app/app.js`
  - `src/local-browser/dashboard-view.js` (new dedicated view replacing `shared/shared-dashboard-view.js`)
  - `src/shared/service-dashboard-helpers.js` (`full`/`compact` `toolsetProfile` toggle/selector)
  - `src/shared/uplot-client.js` (wire sparklines in `local-download`, `local-db`, `local-automation`)
  - All 10 rebuilt git-tracked MCP App HTML bundles (`src/*/mcp-app/*.html`, `src/shared/mcp-app/*.html`)
- **Detailed Design:**
  1. **Shared `toolsetProfile` UI control:** Add `Full` / `Compact` switch/selector in `service-dashboard-helpers.js` with optimistic redraw, in-flight guard, error rollback, `role="status"` announcement, and `44px` coarse-pointer touch target.
  2. **MCP App live refresh & interactivity parity:**
     - Add `startAutoRefresh(fn, intervalMs)` helper in `mcp-app-shell.js` (pauses on `document.hidden`, clears on `beforeunload`/`onclose`, guards overlapping in-flight calls).
     - `local-automation/mcp-app/app.js`: add Run button (`automation_workflow_run`), schedule toggle (`automation_schedule_toggle`), and compact DAG preview.
     - `local-db/mcp-app/app.js`: add inline read-only SQL query runner, schema/table browser, and saved-query selector.
     - `local-ssh/mcp-app/app.js`: add host connection test, quick command runner, active tunnel list/close, and SFTP directory browser.
     - `local-folder/mcp-app/app.js`: add file preview, snapshot list/revert button, and Git status summary.
     - `local-desktop/mcp-app/app.js`: add live screenshot thumbnail preview, display selector, and window list/focus buttons.
     - Build all DOM nodes via `el()` / `textContent` (never `innerHTML` with untrusted data).
  3. **Dedicated `local-browser/dashboard-view.js`:** Replace `shared/shared-dashboard-view.js` for `/browser` with live monitor status, named profile manager, storage-state manager, and saved recipes list — reusing shared `service-dashboard-helpers.js` components and `WeakSet` morph listener guards.
  4. **`uplot` telemetry sparklines:** Wire existing `shared/uplot-client.js` into `local-download` (throughput), `local-db` (query latency), and `local-automation` (run duration) with responsive container resize handling and `minmax(0, 1fr)` mobile grids.
- **Test Plan & Verification:**
  - Run `npm run build` and `npm run build:check` (all 10 MCP App HTML bundles in sync).
  - Run `npm run check:invariants` (9-service dashboard parity checks).
  - Verify WCAG AA contrast, `role="status"`/`role="alert"` live regions, `44px` coarse-pointer targets, and zero horizontal overflow at `375px` mobile width.
- **Review Acceptance Criteria:**
  - [ ] All 9 services have dedicated `dashboard-view.js` modules.
  - [ ] All 10 MCP App bundles rebuilt and passing `npm run build:check`.
  - [ ] Zero `innerHTML` XSS vectors and zero duplicate morph listeners (`WeakSet` guarded).

---

## Final Verification & Rollout Checklist

- [ ] All 12 phases implemented and reviewed against their acceptance criteria.
- [ ] `npm run build && npm run build:check` passes cleanly.
- [ ] `npm run check:invariants` passes cleanly (including `spec/context.md` ≤ 12,288 bytes).
- [ ] `npm run lint`, `npm run format:check`, and `npm run typecheck` pass with zero errors.
- [ ] `npm run test:coverage:ci` passes (and evaluate ratcheting `75/75/75` → `85/85/85`).
- [ ] All 4 GitHub Actions CI matrix jobs (`ubuntu-latest` / `windows-latest` × Node 22 / Node 24) pass before any version bump or GitHub Release.
