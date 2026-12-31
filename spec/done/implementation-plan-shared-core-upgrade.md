# Shared Core & Control-Center Upgrade Plan

**Mode:** Read-only audit across `src/shared/**`, `tests/shared/**`, and `tests/security/**` (`v3.4.0` @ `00563`, `13a13d8`). Only this plan file is written.

## Executive Summary & Baseline

- **Baseline test run:** `node --test --experimental-test-coverage --test-coverage-include='src/shared/**' --test-coverage-exclude='src/shared/dist/**' tests/shared/*.test.js tests/security/*.test.js`
  - **Node:** `v22.24.0` | **Exit:** `1` — **770 pass, 1 fail, 0 cancelled, 0 skipped, 0 todo** across **155 suites** (120 files) in **78,727.37 ms** (~78.7 s).
  - **Single failure:** `tests/shared/check-invariants.test.js:12-15` (`rule: 'active-plan-count'`, `'Found 10 active plans in spec/ (max 4).'`), because the unit test inspects live `spec/` instead of a controlled fixture.
  - **Aggregate coverage:** **86.55% lines / 76.63% branches / 75.94% functions**.
  - **Lowest files (L / B / F):** `dashboard-routes/ssh-routes.js` (16.91 / 16.67 / 50.00 — tested under `tests/local-ssh/`), `archive-utils.js` (**44.13 / 23.53 / 46.15** — 0 test references repo-wide), `dashboard-routes/connector-routes.js` (**41.48 / 49.38** / 100), `secret-guard.js` (79.21 / **39.29** / 100 in shared/security run), `cli-headless.js` (74.54 / **47.83** / 61.11), `oauth-cimd.js` (80.61 / **48.65** / 87.50), `dashboard-routes/automation-routes.js` (64.25 / **49.15** / 100), `dashboard-server.js` (73.29 / **58.72** / 82.19), `orchestrator.js` (**67.18 / 63.93 / 50.59**).
  - **Highest files (100 / 100 / 100):** `api-docs-catalog.js`, `cursor.js`, `dashboard-clipboard.js`, `dashboard-icons.js`, `openapi-generator.js`, `output-schemas.js`, `service-catalog.js`.
- **Top risks (merged across Tracks A–D):**
  1. **OAuth loopback-proxy bypass & revocation replay (`oauth-server.js:1262-1289`):** `POST /oauth/introspect` checks raw `req.socket?.remoteAddress` instead of `isSameMachineRequest(req)`, allowing reverse-proxy/tunnel traffic (Tailscale Funnel, Cloudflare Tunnel) to probe active access tokens. `POST /oauth/revoke` does not evict `_recentRefreshRotations` (allowing 30s post-revocation replay) and lacks rate limiting.
  2. **Silent `AuditStore` breakage under `disableFts: true` (`audit-store.js:181-194, 350-354, 404-431`):** Early return in `_initFts()` skips preparing core statements (`_getRecentStmt`, `_pruneAuditStmt`, `_saveWorkflowRunStmt`, `_listWorkflowRuns*`), causing `getRecent()` to silently return `[]` and breaking workflow run persistence.
  3. **Approval queue, SSRF pool & SQL/Secret guard edge cases:** `approval-queue.js` coerces invalid `maxUses` (`0`/negative/float) to `null` (unlimited) (`:425-431`), uses backtracking regex on PEM private keys (`:15`), and omits `filePath` redaction (`:96-98`); `pinnedFetchStream` leaks unconsumed `res.body` streams (`ssrf-guard.js:950-969`); `sql-guard.js` omits MySQL `SLEEP`/`BENCHMARK` (`:52-96`); `secret-guard.js` runs `storageState` regex before stripping Windows trailing dots/spaces (`:38-46`).
  4. **Event-loop blocking & control-center scalability:** Synchronous `sendJson()` compression (`zstd`/`br`/`gzip`) is called 491 times vs. 6 uses of async `sendCompressedJson()` (`http-utils.js:130-245`, `dashboard-server.js:836-838`), and `dashboard-server.js` spans 4,400 LOC.
  5. **Coarse-pointer accessibility & missing security unit tests:** Zero `@media (pointer: coarse)` 44×44 px rules in `mcp-app-base.css:139-194`, missing shell controls in `common.scss:5060-5114`, unlabeled `ON`/`OFF` button in `mcp-app/app.js:325-348`, JS `scrollIntoView({ behavior: 'smooth' })` ignoring `prefers-reduced-motion`, and zero direct tests for `archive-utils.js` or `secret-guard.js` in `tests/shared/` / `tests/security/`.

## Assumptions & Resolved Defaults

- **Resolved defaults (non-blocking):**
  - Zero new runtime npm dependencies: use Node 22 built-ins (`node:zlib`, `node:net` `BlockList`, `node:sqlite`) and already-installed packages (`lru-cache`, `find-my-way`, `SseEventStore` pattern).
  - Core colour contrast in `common.scss` (≥ 4.83:1) and `mcp-app-base.css` (≥ 4.63:1) passes WCAG 2.2 AA; only promote duplicated semantic hex values to CSS custom properties where clean.
  - Keep existing HTTP/MCP response schemas backward-compatible.
- **Signed-off decisions (`1a, 2a, 3a` — approved 2026-12-30):**
  1. **`dashboard-server.js` modularisation (`4,400 LOC`) & async compression migration:**
     - **1a. Migrate high-payload `GET` handlers to async `sendCompressedJson()`, replace custom CIDR helpers with `net.BlockList` + `createTtlCache`, and extract remaining route groups (`terminal`, `audit`, `settings`, `oauth`) into `src/shared/dashboard-routes/` (Recommended)** — *Unblocks the event loop and brings `dashboard-server.js` down to maintainable route modules with zero new dependencies.*
     - **1b. Keep `dashboard-server.js` monolithic and migrate only high-payload `GET` handlers + `net.BlockList` CIDR** — *Smaller diff, but retains the 4,400-line file.*
  2. **Control-Center `/api/events` SSE resumption (`Last-Event-ID`):**
     - **2a. Add sequential `id:` fields backed by a bounded ring buffer on `/api/events` (reusing the `SseEventStore` pattern) so browser `EventSource` replays missed approvals/entries across transient disconnects (Recommended)** — *Eliminates missed live approval/audit notifications on reconnect.*
     - **2b. Keep bare `/api/events` with `lmcp:reconnected` full-refresh fallback** — *Simpler server state, at the cost of dropped stream events during brief disconnects.*
  3. **`tests/shared/check-invariants.test.js` active-plan-count failure (`EXIT_CODE=1`):**
     - **3a. Decouple `check-invariants.test.js` to assert `checkInvariants()` against a controlled temp fixture while letting `npm run check:invariants` enforce live `spec/` state (Recommended)** — *Keeps unit test runs green during multi-plan cycles without weakening CI repo-invariant checks.*
     - **3b. Keep `check-invariants.test.js` asserting live `spec/` and archive completed plans or raise the `max 4` cap** — *Keeps unit test tied directly to live repo housekeeping.*

## Ordered Atomic Phases

### - [ ] Phase 1: Security Hardening, AuditStore Correctness & Shutdown Integrity
- **Files:**
  - `src/shared/oauth-server.js`
  - `src/shared/oauth-cimd.js`
  - `src/shared/ssrf-guard.js`
  - `src/shared/approval-queue.js`
  - `src/shared/sql-guard.js`
  - `src/shared/secret-guard.js`
  - `src/shared/audit-store.js`
  - `src/shared/orchestrator.js`
- **Specs:**
  - **OAuth hardening (`oauth-server.js:809-814, 1262-1289, 1487-1488`, `oauth-cimd.js:66-96, 117-120`):**
    - Gate `POST /oauth/introspect` with `isSameMachineRequest(req)` (from `./rate-limiter.js`) instead of raw `req.socket?.remoteAddress`.
    - Evict matching entries from `_recentRefreshRotations` (by token, `response.access_token`, or `response.refresh_token`) in `POST /oauth/revoke`, bump `_revocationEpoch` + persist, and apply rate limiting.
    - Add `'referrer-policy': 'no-referrer'` to consent page HTML responses (and optionally accept status secret via `X-Consent-Secret` header).
    - Enforce streaming 64 KiB byte cap in `oauth-cimd.js` `fetchImpl` branch, forward `signal: controller.signal` into `pinnedFetch`, and include IPv6 loopback (`[::1]`) in `isValidRedirectUri`.
  - **Approval queue & guards (`approval-queue.js:15, 96-98, 114, 297-309, 425-431`, `ssrf-guard.js:950-969`, `sql-guard.js:52-96, 170-180, 435-443`, `secret-guard.js:38-46`):**
    - Clamp or fail closed invalid `grantOptions.maxUses` (`0`, negative, non-integer) instead of coercing to `null` (unlimited).
    - Replace lazy backtracking PEM regex in `PREVIEW_SECRET_PATTERNS[0]` with linear-time `indexOf` scanning; redact `filePath` in `sanitizeApprovalPreview()`; respect remaining `budget` strictly for `sql` previews (no `+1024` overshoot); optionally bind `runWithWorkflowGrant()` to `scopeKey` when provided.
    - Destroy/abort unconsumed `res.body` in a `finally` block inside `pinnedFetchStream()`.
    - Block MySQL `SLEEP` and `BENCHMARK` in `FORBIDDEN_READ_FUNCTIONS` and replace O(N²) `src.slice(i)` dollar-tag lexing with a sticky regex (`/y`).
    - Run `storageState` regex in `checkSecretGuard()` against the dot/space-stripped normalised segment path.
  - **AuditStore & shutdown (`audit-store.js:181-194, 350-354, 404-431`, `orchestrator.js:5581-5596`):**
    - Move non-FTS `PRAGMA mmap_size` and core prepared statements (`_getRecentStmt`, `_pruneAuditStmt`, `_pruneRollupStmt`, `_saveWorkflowRunStmt`, `_pruneWorkflowRunsStmt`, `_listWorkflowRuns*`) out of `_initFts()` so `disableFts: true` works cleanly.
    - Await `this.keyring.flush()` and `this.oauthServer.flush()` inside `orchestrator._performStop()` before unlinking `stateFile`.
- **Acceptance criteria:**
  - `/oauth/introspect` rejects requests carrying proxy/tunnel forwarding headers even over loopback sockets.
  - Revoked refresh tokens cannot replay via `_recentRefreshRotations`.
  - `new AuditStore(dbPath, { disableFts: true })` supports `getRecent()` and workflow run persistence identically to FTS-enabled stores.
  - Invalid `maxUses` never mints an unlimited grant; `pinnedFetchStream` releases sockets on early return.
- **Verification commands:**
  - `node --test tests/shared/auth-hardening.test.js tests/shared/oauth*.test.js tests/shared/approval-queue.test.js tests/shared/audit-store.test.js tests/security/*.test.js`

### - [ ] Phase 2: Event-Loop Performance, Resumable SSE, CIDR & Route Modularisation
- **Files:**
  - `src/shared/dashboard-server.js`
  - `src/shared/dashboard-routes/` (new `terminal-routes.js`, `audit-routes.js`, `settings-routes.js`, `oauth-routes.js` under `1a`)
  - `src/shared/http-utils.js`
  - `src/shared/static-assets.js`
  - `src/shared/telemetry.js`
  - `src/shared/metrics-exporter.js`
  - `src/shared/config.js`
  - `src/shared/dashboard-shell.js`
  - `src/shared/orchestrator.js`
  - `src/shared/client/dashboard-shell-client.js`
- **Specs:**
  - Migrate high-payload `GET` handlers (audit logs, status snapshots, tool catalogs, DB/automation lists) from sync `sendJson()` to async `sendCompressedJson()` (with `etag: true` where appropriate).
  - Replace custom IPv4/IPv6 CIDR helpers (`dashboard-server.js:421-504`) with a cached `node:net` `BlockList` rebuilt only when the LAN `allowlist` changes.
  - Deduplicate concurrent cold/stale static asset reads & compression in `serveCachedStaticAsset()` (`dashboard-server.js:93-113`) via an in-flight `Promise` map, and invalidate `assetVersionCache` in `static-assets.js:125, 144-157` when `mtimeMs`/`size` changes.
  - Replace ad-hoc `lanDashboardUrlsCache` / `_snapshotDiffCache` Maps (`dashboard-server.js:601, 1120`) with `createTtlCache()` from `src/shared/cache.js`.
  - Centralise `package.json` version reading into one cached helper (eliminating 3 sync reads in `config.js:20`, `dashboard-shell.js:19`, `orchestrator.js:109`).
  - Upgrade `TelemetryTracker` (`telemetry.js:49-54, 106-109, 265-266`) to a fixed-size `Int32Array` ring buffer with single-pass sort emitting `p50Ms`, `p95Ms`, and `p99Ms` (already supported by `metrics-exporter.js:142-144`).
  - Per decision `2a`: attach sequential `id:` fields backed by a bounded ring buffer on `/api/events` (reusing `SseEventStore`) so `EventSource` replays missed events via `Last-Event-ID`.
  - Per decision `1a`: extract remaining `terminal`, `audit`, `settings`, and `oauth` route groups from `dashboard-server.js` into `src/shared/dashboard-routes/`.
- **Acceptance criteria:**
  - High-payload `GET` endpoints compress asynchronously with zero behavioural changes to response payloads.
  - `net.BlockList` passes all existing LAN/CIDR allowlist tests.
  - `/api/events` replays missed events when reconnecting with `Last-Event-ID` (under `2a`).
  - `TelemetryTracker.getSnapshot()` emits `p50Ms`, `p95Ms`, and `p99Ms`.
- **Verification commands:**
  - `node --test tests/shared/dashboard-server*.test.js tests/shared/dashboard-routes.test.js tests/shared/telemetry*.test.js tests/shared/metrics*.test.js`

### - [ ] Phase 3: Shared Shell & Control-Center Accessibility, Touch Targets & CSS Cleanup
- **Files:**
  - `src/shared/mcp-app-base.css`
  - `src/shared/css/common.scss`
  - `src/shared/mcp-app/app.js`
  - `src/shared/mcp-app/template.html`
  - `src/shared/client/dashboard-shell-client.js`
  - `src/shared/service-dashboard-helpers.js`
  - `src/shared/dashboard-shell.js`
- **Specs:**
  - **High-severity touch targets:**
    - Add `@media (pointer: coarse)` to `src/shared/mcp-app-base.css:139-194` enforcing `min-height: 44px` on `button, button.sm, input, select, .tab-btn` and `min-width: 44px` on compact/icon actions, then rebuild MCP App bundles.
    - Extend `@media (pointer: coarse)` in `src/shared/css/common.scss:5060-5114` to cover `.lmcp-tab-btn`, `.brand-h1-btn`, `.brand-menu-item`, `.section-rail-toggle`, `.lightbox-close`, `.lmcp-diff-close-btn`, and text/search/number/url/email/password inputs at `min-height: 44px`.
  - **Medium & low accessibility / consistency:**
    - Add `aria-pressed` and descriptive `aria-label` to the Control-Center **Block Internal Network URLs** button (`mcp-app/app.js:325-348`) and entity-identifying `aria-label`s to `Enable`/`Disable` (`:136`), `Approve`/`Deny` (`:195, 229`), and `Revoke` (`:303`); pair `humanizeSelect` (`:360-399`) with an explicit `<label for="...">`.
    - Change `<nav class="tabs" role="tablist">` to `<div class="tabs" role="tablist">` and wrap tabpanels in `<main>` (`mcp-app/template.html:51-116`).
    - Guard JS `scrollIntoView({ behavior: 'smooth' })` (`dashboard-shell-client.js:1822, 3583`) with `prefers-reduced-motion: reduce`.
    - Fix hardcoded `aria-label="Directory diff"` on generic approval preview tables (`dashboard-shell-client.js:3365`) to use `p.title || 'Approval preview details'`.
    - Emit deterministic `id`/`for=` pairs in `renderToolTogglesHtml()` (`service-dashboard-helpers.js:567-586`) and standardise `renderFormModalHtml()` dialog title from `<h3>` to `<h2>` (`:842`).
    - Consolidate the 9 scattered `@media` breakpoints in `common.scss` into shared tier tokens (`mobile: 640px`, `tablet: 1023px`, `laptop: 1439px`), promote duplicated semantic hex colours (`:305, 416, 439, 751-763, 1411-1417, 1542, 5055`) into `:root` tokens, and untangle `<h1>` / `role="menu"` inside `<nav class="brand-switcher">` (`dashboard-shell.js:176-193`).
  - **`[Live-Browser Check]`** Verify at 375 px, 768 px, and 1280 px+ in Playwright: zero horizontal overflow, clean wrapping on `.topbar` / `.brand-h1-btn` / `.banner-row` / `.lmcp-modal-tabs` / `.toolset-profile-control`, sticky topbar anchor offset, and `.lmcp-dag-node:focus-visible` ring visibility.
- **Acceptance criteria:**
  - All shell and MCP App interactive controls meet 44×44 px under coarse pointer media queries.
  - Zero unlabeled `ON`/`OFF` or repeated row buttons in Control Center; zero hardcoded `"Directory diff"` labels on non-diff approval previews.
  - JS smooth scrolling respects `prefers-reduced-motion: reduce`.
- **Verification commands:**
  - `node --test tests/shared/dashboard-ui.test.js tests/shared/dashboard-script-syntax.test.js tests/shared/mcp-app-panels.test.js`
  - Run stylesheet and MCP App bundle build scripts configured in `package.json`.

### - [ ] Phase 4: Shared & Security Test Suite Hardening & Coverage Closure
- **Files:**
  - `tests/shared/check-invariants.test.js`
  - New `tests/security/secret-guard.test.js` (or `tests/shared/secret-guard.test.js`)
  - New `tests/shared/archive-utils.test.js`
  - `tests/shared/auth-hardening.test.js` (or new `tests/shared/oauth-cimd.test.js`)
  - `tests/shared/dashboard-routes.test.js`
  - `tests/shared/dashboard-server.test.js`
  - `tests/shared/elevated-helper.test.js`
  - New focused unit test files for uncovered `orchestrator.js` & `dashboard-server.js` branches (avoid appending to >1,200-line monoliths)
- **Specs:**
  - Per decision `3a`: decouple `tests/shared/check-invariants.test.js:12-15` to run `checkInvariants()` against a controlled temp fixture so unit tests exit `0` independently of live `spec/` housekeeping.
  - Add direct unit tests for `src/shared/secret-guard.js` covering every allow/block rule (`storageState.json`, `.git/` write, `.ssh`/`.gnupg`, `.kube`, `.docker`, `.aws`, `meshcentral-*`, sensitive basenames/extensions, safe `.env.*`, Windows trailing dot/space normalisation).
  - Add `tests/shared/archive-utils.test.js` covering archive creation, extraction, zip-slip / symlink rejection, entry size limits, and malformed archive errors (lifting `archive-utils.js` from 44.13% L / 23.53% B above 75%).
  - Expand `oauth-cimd.js` tests to cover default `pinnedFetch` SSRF path, invalid URLs, 64 KiB cap, non-2xx, invalid JSON/redirect URIs, cache hit/expiry, and 128-entry LRU eviction.
  - Expand route tests for `connector-routes.js`, `automation-routes.js`, `download-routes.js`, and `db-routes.js` (happy path, validation, 5xx errors).
  - Replace fixed `setTimeout` sleeps (`100ms`/`100ms`/`120ms`) in `tests/shared/dashboard-server.test.js:789, 856` and `tests/shared/elevated-helper.test.js:479` with deterministic promise/event synchronisation.
  - Add lightweight DOM-harness smoke tests for key client helpers (`dashboard-shell-client.js`, `service-dashboard-client.js`, `mcp-app/app.js`) and targeted stubbed unit tests for uncovered `orchestrator.js` / `dashboard-server.js` lifecycle branches.
- **Acceptance criteria:**
  - Shared + security test suite exits `0` with zero timer-based sleeps.
  - `secret-guard.js`, `archive-utils.js`, `oauth-cimd.js`, `dashboard-server.js`, and route modules meet `>= 75%` L/B/F coverage.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/shared/**' --test-coverage-exclude='src/shared/dist/**' tests/shared/*.test.js tests/security/*.test.js`

### - [ ] Phase 5: Docs & Final Verification Sweep
- **Files:**
  - `README.md` or architecture docs (only where behaviour changed: `/oauth/introspect` `isSameMachineRequest` check, `/api/events` `Last-Event-ID` resumption, `p99Ms` metrics)
  - `spec/implementation-plan-shared-core-upgrade.md` (check off completed phases and record final baseline)
- **Specs:**
  - Run full shared + security test suite with coverage gates (`>= 75/75/75`), Prettier check, and `npm run check:invariants`.
- **Acceptance criteria:**
  - Exit `0`, zero failures, coverage `>= 75/75/75`, clean diff strictly scoped to planned files.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/shared/**' --test-coverage-exclude='src/shared/dist/**' tests/shared/*.test.js tests/security/*.test.js`
  - `npx prettier --check spec/implementation-plan-shared-core-upgrade.md`
  - `npm run check:invariants`

## Rollback & Risk Notes

- **OAuth `/oauth/introspect` behind proxies:** Local reverse proxies that legitimately forward `/oauth/introspect` with `X-Forwarded-For` will now be blocked by `isSameMachineRequest(req)`; verify no internal local helper relies on proxied introspection before deploying Phase 1.
- **Shared CSS & client blast radius:** Changes to `common.scss`, `mcp-app-base.css`, `dashboard-shell-client.js`, and `service-dashboard-helpers.js` affect all 9 services. Rebuild all MCP App bundles and run `tests/shared/dashboard-ui.test.js` plus `tests/shared/mcp-app-panels.test.js` after Phase 3.
- **Route extraction risk (`1a`):** Extracting route modules out of `dashboard-server.js` touches many endpoints; keep route registration order and middleware (CSRF, rate-limit, loopback-only checks) identical and verify with `dashboard-server*.test.js` after each extracted module.
- **Rollback strategy:** Each phase is atomic and independently revertible via `git revert <sha>`.
