# Local DB Upgrade Plan

**Mode:** Read-only audit across `src/local-db/**`, `src/shared/sql-guard.js`, and `tests/local-db/**` (`v3.4.0` @ `00563`, `13a13d8`). Only this plan file is written.

## Executive Summary & Baseline

- **Baseline test run:** `node --test --experimental-test-coverage --test-coverage-include='src/local-db/**' tests/local-db/*.test.js`
  - **Exit:** `0` — **33 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** across **10 suites** (5 files) in **3,962.73 ms** (~3.96 s).
  - **Aggregate coverage:** **88.48% lines / 75.52% branches / 85.82% functions**.
  - **Lowest files (L / B / F):** `driver-manager.js` (**74.51 / 61.90** / 90.91), `tools.js` (**79.01 / 79.29 / 76.19**), `redis-driver.js` (82.34 / **61.40** / 85.00), `duckdb-driver.js` (85.81 / **66.29** / 86.36).
  - **Highest files:** `connection-store.js` (99.51 / 90.00 / 100), `dashboard-view.js` (100 / 82.41 / 100), `sqlite-driver.js` (98.40 / 85.00 / 100), `postgres-driver.js` (96.88 / 82.05 / 82.76), `mysql-driver.js` (94.80 / 72.16 / 85.19).
- **Top risks (merged across Tracks A–D):**
  1. **Non-SQLite `db_transaction` commits permanently even on `dryRun: true` and is non-atomic** (`driver-manager.js:485-507`), while SQLite `db_transaction` bypasses `resolveSafeSqlitePath`, SecretGuard, `query_only`, `busy_timeout`, and approval gates (`tools.js:895-926`, `driver-manager.js:444-483`).
  2. **Approval fail-open and scope bypasses across write/admin tools:** `db_execute` ignores `classifySql().grantable` (`tools.js:480-491`), `db_saved_query_run` never checks `db:write` scope (`tools.js:1025-1069`), and `db_transaction`, `db_saved_query_run`, `db_connection_add`, and `db_connection_delete` fail open when `ctx?.requestApproval` is absent and skip post-approval TOCTOU re-checks (`tools.js:917-929, 1052-1058, 1208-1215, 1237-1244`).
  3. **Zero behavioural test coverage for 8 of 18 tools** (`db_transaction`, `db_saved_query_*`, `db_schema_diff`, `db_connection_add`, `db_connection_delete`) and mock-only coverage for Postgres/MySQL drivers.
  4. **Accessibility and form UX gaps:** missing `.sr-only` helper class in `common.scss`, modal forms lacking `<form>` wrappers (`dashboard-view.js:513-674`), and missing 44×44 px `@media (pointer: coarse)` touch targets in `mcp-app-base.css`.

## Assumptions & Resolved Defaults

- **Resolved defaults (non-blocking):**
  - Keep zero new runtime npm dependencies where existing repo packages (`zod`, `p-limit`, `lru-cache`, `papaparse`) already cover the requirement.
  - Preserve existing tool names and backward-compatible output shapes while tightening validation and approval semantics.
  - Keep Postgres/MySQL real-driver integration tests opt-in via environment variables so default CI stays fast and offline-safe.
  - Dashboard contrast already passes WCAG 2.2 AA; defer colour-token churn.
  - Note: `npm run check:invariants` currently warns `[active-plan-count] Found >4 active plans in spec/` due to stacked read-only audit plans; do not archive or remove unrelated plans during implementation unless instructed.
- **Signed-off decisions (`1a, 2a, 3a` — approved 2026-12-30):**
  1. **Non-SQLite `db_transaction` & `dryRun` behaviour:**
     - **1a. Implement true pinned-client transactions across Postgres, MySQL, and DuckDB, with `ROLLBACK` on `dryRun: true` and strict statement allowlist (Recommended)** — *Fixes the permanent-commit bug and non-atomicity at the root instead of papering over it.*
     - **1b. Disable `dryRun: true` for non-SQLite drivers and restrict `db_transaction` to SQLite only** — *Smaller change, but removes multi-statement atomicity for Postgres/MySQL/DuckDB callers.*
  2. **Saved query persistence (`db_saved_query_*`):**
     - **2a. Persist `savedQueries` in `SettingsStore` capped at 200 entries / 32 KiB SQL per query, scoped to connection ID (Recommended)** — *Stops silent loss across restarts, closes unbounded memory growth, and prevents cross-connection ID overwrite.*
     - **2b. Keep `savedQueries` in-memory only, adding the 200-entry / 32 KiB caps and connection scoping** — *Avoids touching `SettingsStore` schema, but saved queries remain ephemeral.*
  3. **Optional dashboard SQL scratchpad & ER diagram enhancements:**
     - **3a. Defer `@codemirror/lang-sql` and `@dagrejs/dagre` to a follow-up plan; ship only foreign-key/schema-diff improvements and read-only MCP App schema preview now (Recommended)** — *Keeps bundle footprint tight and avoids adding two new frontend dependencies inside a hardening upgrade.*
     - **3b. Include dashboard SQL scratchpad (`@codemirror/lang-sql`) and ER diagram layout (`@dagrejs/dagre`) in this upgrade** — *Richer UX immediately, but adds bundle weight and build/test scope.*

## Ordered Atomic Phases

### - [ ] Phase 1: Transaction Atomicity, SQL Guard & Driver Safety
- **Files:**
  - `src/local-db/driver-manager.js`
  - `src/local-db/tools.js`
  - `src/shared/sql-guard.js`
  - `src/local-db/postgres-driver.js`
  - `src/local-db/mysql-driver.js`
  - `src/local-db/sqlite-driver.js`
  - `src/local-db/duckdb-driver.js`
  - `src/local-db/redis-driver.js`
- **Specs:**
  - Fix SQLite `db_transaction` (`tools.js:895-926`, `driver-manager.js:444-483`) to open via `resolveSafeSqlitePath` / SecretGuard with `query_only` when appropriate, `busy_timeout`, and `runWithBusyRetry`; reject non-rollbackable statements (`ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`) when `dryRun: true`.
  - Fix non-SQLite `db_transaction` (`driver-manager.js:485-507`) to pin a single pooled client/connection for `BEGIN` → statements → `COMMIT` / `ROLLBACK` (always `ROLLBACK` on `dryRun: true` or error) instead of checking out a fresh connection per statement.
  - Gate dollar-quoted lexing (`$tag$...$tag$`, `$$...$$`) in `src/shared/sql-guard.js:170-180` to `postgres`/`duckdb` only so SQLite/MySQL statements are not mis-lexed.
  - Deduplicate cold pool creation in `postgres-driver.js:98-120` and `mysql-driver.js:113-127` with an in-flight `Map<string, Promise<Pool>>` to prevent orphaned pool leaks; attach an `'error'` listener to MySQL pools (`mysql-driver.js:124`).
  - Add CPU execution timeout / interrupt handling for sync SQLite queries (`sqlite-driver.js:211-239`) so runaway queries cannot stall the event loop indefinitely.
  - Validate Redis `SCAN` cursor against `/^\d+$/` (`redis-driver.js:500-514`).
  - Avoid full materialisation of non-SELECT DuckDB results via `runAndReadAll` (`duckdb-driver.js:543-585`); stream rows with early cap (`stream()`).
  - Fix `sanitizeAndCapRows` first-row fallback (`driver-manager.js:198-218`) to slice by UTF-8 bytes / code points safely, handle non-string object fields, and re-check `maxOutputBytes`.
- **Acceptance criteria:**
  - Non-SQLite `dryRun: true` leaves database state unchanged and mid-batch failure rolls back all earlier statements in the transaction.
  - SQLite `db_transaction` rejects blocked paths/SecretGuard matches and non-rollbackable statements in dry-run mode.
  - Concurrent cold calls to Postgres/MySQL create exactly one pool per connection ID.
- **Verification commands:**
  - `node --test tests/local-db/drivers-and-dashboard.test.js tests/local-db/duckdb-and-redis.test.js tests/local-db/service-tools.test.js`

### - [ ] Phase 2: Approval Fail-Closed, Scope Enforcement & Input Validation
- **Files:**
  - `src/local-db/tools.js`
  - `src/local-db/connection-store.js`
- **Specs:**
  - Enforce `classifySql().grantable` in `db_execute` (`tools.js:480-491`) so session-granted normal writes cannot bypass approval for `COPY`, `LOAD`, `INSTALL`, `EXPORT`, `IMPORT`, `PRAGMA`, `CALL`, `EXEC`, `EXECUTE`, or `SET`.
  - Enforce `db:write` scope and write/DDL approval inside `db_saved_query_run` (`tools.js:1025-1069`) before executing saved non-read-only SQL.
  - Fail closed (reject rather than skip approval) when `ctx?.requestApproval` is missing in `db_transaction`, `db_saved_query_run`, `db_connection_add`, and `db_connection_delete` (`tools.js:917-929, 1052-1058, 1208-1215, 1237-1244`).
  - Re-check `getReadOnly()`, `requireEnabledConnection()`, and `allowWrites` after `await ctx.requestApproval(...)` resolves (TOCTOU guard).
  - Align `scopeKey` format to `db:${conn.id}:write` (replacing `db_write:${conn.id}` at `tools.js:919-921, 1053-1055`), set `grantable: false` for destructive DDL, and pass a bounded SQL `preview` payload to `requestApproval`.
  - Enforce `isTargetAllowedForCaller` on `db_saved_query_*` (`tools.js:947-951, 985-1002, 1017-1022`) and prevent cross-connection ID overwrite in `save`.
  - Add strict `zodSchema` + `additionalProperties: false` to `db_connection_add` (`tools.js:1182-1202`) and the remaining unvalidated tools (7 total).
  - Record `store.recordUse()` / `onMetric('query')` in `db_schema_diff` (`tools.js:1088-1179`).
  - Redact short secrets (< 4 chars) carefully or document minimum length invariant in `getAllSecretValues` (`connection-store.js:289-290`) so short passwords cannot leak via unredacted logs.
- **Acceptance criteria:**
  - Every mutating/admin DB tool fails closed without `ctx.requestApproval` and aborts if read-only mode flips during approval wait.
  - Saved write/DDL queries cannot run under a `db:read`-only caller token.
  - Cross-connection saved-query overwrite and disallowed-target access return structured errors.
- **Verification commands:**
  - `node --test tests/local-db/service-tools.test.js tests/local-db/connection-store.test.js`

### - [ ] Phase 3: Persistence, Schema Diff & Export Improvements
- **Files:**
  - `src/local-db/tools.js`
  - `src/local-db/driver-manager.js`
  - `src/local-db/sqlite-driver.js`
  - `src/local-db/postgres-driver.js`
  - `src/local-db/mysql-driver.js`
  - `src/local-db/duckdb-driver.js`
- **Specs:**
  - Persist `savedQueries` in `SettingsStore` (or bounded in-memory map if `2b` is selected) with a hard cap of 200 entries and 32 KiB max SQL per query (`tools.js:97, 983-1002`).
  - Parallelise `db_schema_diff` introspection using existing `p-limit` instead of serial N+1 loops (`tools.js:1103-1116`, currently up to 122 round-trips) and return `foreignKeys` from all 4 SQL drivers plus type/nullable/PK diffs.
  - Cache read-only SQLite handles via `lru-cache` and return column metadata from `stmt.columns()` on empty result sets.
  - Fix subquery-wrapping failures on duplicate JOIN column names.
  - Replace hand-rolled CSV serialisation with `papaparse`, add `jsonl` and `tsv` export formats, and add an `escapeFormulas: true` guard to prevent CSV formula injection.
- **Acceptance criteria:**
  - `db_schema_diff` produces deterministic diffs including foreign keys, column types, nullability, and primary keys without serial N+1 stalls.
  - Saved queries respect the 200-entry / 32 KiB limits and survive restart (under `2a`).
  - CSV exports neutralise leading `=`, `+`, `-`, `@` characters when `escapeFormulas: true`.
- **Verification commands:**
  - `node --test tests/local-db/service-tools.test.js tests/local-db/drivers-and-dashboard.test.js`

### - [ ] Phase 4: Dashboard & MCP App Accessibility, Forms & Mobile UX
- **Files:**
  - `src/shared/dashboard/common.scss` (or shared dashboard stylesheet path)
  - `src/local-db/dashboard-view.js`
  - `src/local-db/mcp-app/app.js`
  - `src/shared/mcp-app/mcp-app-base.css` (or matching base CSS path)
- **Specs:**
  - Add `.sr-only` utility class in `common.scss` (`service-dashboard-helpers.js:1679` already relies on it).
  - Wrap `#db-editor-modal` and `#db-secrets-modal` fields in proper `<form>` elements (`dashboard-view.js:513-674`) so Enter submits and native validation patterns trigger; add required `*` indicators and `aria-invalid` / `aria-describedby` error wiring.
  - Remove `aria-label` override on `#db-allow-remote` (`dashboard-view.js:636-638`) so accessible name matches visible `<label>` (WCAG 2.5.3).
  - Deduplicate modal + toast error announcements (`dashboard-view.js:782-791, 879-888`), move global event listeners inside `renderServiceClientScript` (`:256-292`), and fix `lmcpBlurActiveInSection` (`:939, 958, 982`) so focus returns to a sensible trigger rather than `<body>`.
  - Respect `prefers-reduced-motion` instead of unconditional `scrollIntoView({ behavior: 'smooth' })` inside modals (`dashboard-view.js:238-251`).
  - Replace free-text `#db-secret-id` with a `<select>`/`<datalist>` populated from known secret IDs (`dashboard-view.js:659-660`).
  - Remove duplicate labels on `.table-wrap` / `<table>` (`dashboard-view.js:491-492`).
  - In `mcp-app/app.js`: add accessible caption/label to the connections `<table>` and `role="status"` to `#connections-wrap` (`:72-75, 126`), disable `Test` button in read-only mode, replace jargon in `#safety-rows` (`:90-103, 155-159`), and stop hardcoding `version: '3.2.0'` (`:186`).
  - Add `@media (pointer: coarse)` 44×44 px minimum touch targets in `mcp-app-base.css:139-180`.
  - **`[Live-Browser Check]`** Verify 375 px layout on the 6-column table / 5 action buttons and 768 px scattered breakpoints in a real browser.
- **Acceptance criteria:**
  - Keyboard-only users can submit both modals with Enter, see validation errors announced once, and never lose focus to `<body>`.
  - Touch controls meet 44×44 px under coarse pointer media queries.
  - Read-only mode disables `Test` in the MCP App.
- **Verification commands:**
  - `node --test tests/local-db/drivers-and-dashboard.test.js`
  - Build/lint stylesheet command configured in `package.json` (verify exact script name before running).

### - [ ] Phase 5: Test Suite Hardening & Coverage Closure
- **Files:**
  - `tests/local-db/service-tools.test.js`
  - `tests/local-db/drivers-and-dashboard.test.js`
  - `tests/local-db/duckdb-and-redis.test.js`
  - `tests/local-db/connection-store.test.js`
  - New optional `tests/local-db/integration-live.test.js` (env-gated)
- **Specs:**
  - Add behavioural tests for the 8 previously untested tools: `db_transaction` (SQLite + non-SQLite `dryRun: true` rollback & mid-batch atomicity), `db_saved_query_save/list/run/delete` (including scope & cross-connection overwrite denial), `db_schema_diff` (foreign keys, parallel introspection, metrics), `db_connection_add`, and `db_connection_delete`.
  - Cover approval fail-closed, post-approval TOCTOU, `classifySql().grantable` enforcement, and `service.js`/`driver-manager.js` wrong-driver dispatch branches.
  - Fix flakiness and isolation: replace `setTimeout(..., 80)` lock race (`drivers-and-dashboard.test.js:503-527`) with deterministic promise barrier; isolate `tmpDir`/`orders.db` per test in `service-tools.test.js:18-246`; reset `setRedisClientFactory(null)` in `finally`/`after` (`duckdb-and-redis.test.js:446`); wrap top-level `it()` calls in `describe()` (`duckdb-and-redis.test.js:419-683`); use a shared temp-dir helper instead of raw `mkdtemp` across all 5 files.
  - Strengthen weak `typeof === 'object'` Redis assertions (`duckdb-and-redis.test.js:356-396`) and weak write assertion at `service-tools.test.js:509`.
  - Remove duplicate validation tests (`connection-store.test.js:38-57, 133-200`) and leftover merge block (`service-tools.test.js:248-249`).
  - Add opt-in env-gated Postgres/MySQL integration suite (skips cleanly when DSN env vars are unset).
- **Acceptance criteria:**
  - All 18 Local DB tools have direct behavioural tests.
  - `driver-manager.js`, `redis-driver.js`, and `duckdb-driver.js` branch coverage each rises above 75%.
  - Repeated runs pass with zero shared-state or timer flakiness.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-db/**' tests/local-db/*.test.js`

### - [ ] Phase 6: Docs & Final Verification Sweep
- **Files:**
  - `README.md` or Local DB docs (only where behaviour/formats changed: `jsonl`/`tsv`, `escapeFormulas`, `savedQueries` persistence, approval semantics)
  - `spec/implementation-plan-local-db-upgrade.md` (check off completed phases and record final baseline)
- **Specs:**
  - Confirm Prettier formatting, full Local DB test suite with coverage thresholds (`>= 75%` L/B/F), and `npm run check:invariants` (noting any unrelated pre-existing active-plan-count warning).
- **Acceptance criteria:**
  - Zero regressions in `tests/local-db/*.test.js`, coverage >= 75/75/75, clean diff limited to planned files.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-db/**' tests/local-db/*.test.js`
  - `npx prettier --check spec/implementation-plan-local-db-upgrade.md`
  - `npm run check:invariants`

## Rollback & Risk Notes

- **Transaction pinning risk:** Holding a pooled connection open across a multi-statement `db_transaction` can exhaust small pools under load. Mitigate with a bounded transaction timeout, guaranteed `release()` in `finally`, and rollback-on-error.
- **Approval fail-closed regression:** Callers/scripts invoking mutating tools without a `requestApproval` handler will now receive an explicit denial instead of silently executing. Audit internal callers in Phase 2 before landing.
- **Rollback strategy:** Each phase is atomic and touches disjoint concerns; revert the individual phase commit via `git revert <sha>` if a regression surfaces (for `SettingsStore` persistence in Phase 3, keep an explicit schema fallback so downgrading safely ignores unknown keys).
- **Pre-existing invariant note:** `npm run check:invariants` flags active plan count (`>4` in `spec/`) while read-only audit plans coexist; this is not a code defect from Local DB.
