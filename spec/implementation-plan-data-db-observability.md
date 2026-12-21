# Combined Implementation Plan: Structured Data Tooling, `local-db` Service & Dashboard Observability

> **Status:** Completed (`Phase 1`, `Phase 2`, and `Phase 3` implemented & verified)
> **Scope:** Three complementary enhancements to `@samliew/local-mcp`:
> 1. **Dashboard Observability, Approval Diff Previews & Live SSE Log Filtering** (`src/shared/`, `src/local-desktop/`, `src/local-folder/`)
> 2. **Structured Data & PDF Document Tooling** (`src/local-folder/`, `src/shared/workers/cpu-worker.js`)
> 3. **Pluggable Local Database / SQLite Inspector Service** (`src/local-db/`)

---

## 1. Codebase Analysis & Architectural Synergies

Inspecting `local-mcp` (`v1.4.0`, Node `>=22.13.0` ESM) reveals substantial existing infrastructure that unifies these three features:

- **Existing SSE Hub (`/api/events`):** `src/shared/dashboard-server.js` already manages up to `MAX_SSE_CLIENTS = 50` SSE connections and broadcasts `state`, `entry`, `cleared`, `approval_requested`, `approval_resolved`, `screenshot`, and `screenshots_cleared` to `src/shared/dashboard-shell.js`. Extending `/api/events` with `meshcentral_status`, `remote_devices`, `remote_shares`, and `db_status` eliminates redundant polling/re-fetches (`loadRemoteDevices()` / `loadRemoteShares()`) in `src/local-desktop/dashboard-view.js` without adding a duplicate WebSocket server.
- **Existing SQLite Audit & Telemetry Store (`src/shared/audit-store.js`):** `AuditStore` already maintains hourly `telemetry_rollups` (`bucket`, `service`, `calls`, `errors`, `total_ms`, `max_ms`) and optional SQLite FTS5 indexing (`audit_entries_fts`). `GET /api/telemetry/history` is already exposed in `dashboard-server.js` and documented in `src/shared/api-docs-catalog.js`, but not yet visualised in the dashboard UI.
- **Existing Worker Diff Engine (`src/shared/workers/cpu-worker.js`):** `cpu-worker.js` already uses `diff` (`^9.0.0`) via `computeDiff` on the shared `Piscina` worker pool. Adding a structured, secret-redacted `preview` field (`diff | sql | structured`, capped at 64 KB) to `ApprovalQueue.requestApproval()` (`src/shared/approval-queue.js`) enables a single Approval Preview `<dialog>` modal shared by `local-folder` file edits, `pdf-lib` writes, and `local-db` SQL writes.
- **Existing Plugin & Secret Vault Patterns:** `src/shared/service-plugin.js`, `src/shared/mcp-service-base.js`, `src/local-connector/connection-store.js`, and `src/shared/settings-store.js` provide a proven blueprint for `local-db` as the 7th `McpServicePlugin`, ensuring agents reference only `connectionId` slugs and never see raw credentials.

---

## 2. Package Selection & Trade-offs

| Capability | Recommended Approach | Avoid | Rationale |
| :--- | :--- | :--- | :--- |
| Excel (`.xlsx`) | `read-excel-file@^9.3.31` (MIT) | npm `xlsx` (`0.18.5`), `exceljs` (`4.4.0`) | Public npm `xlsx` has unpatched Prototype Pollution/ReDoS CVEs, and `exceljs@4.4.0` pulls in `unzipper <=0.12.4` (2 high-severity Zip Slip CVEs failing `npm audit --audit-level=high`). `read-excel-file` is pure JS, native ESM (`read-excel-file/node`), and passes with 0 CVEs. |
| Tabular SQL (`.csv`, `.parquet`, `.xlsx`) | `papaparse` + `hyparquet` + built-in `node:sqlite` (`:memory:`), with optional `@duckdb/node-api` | Mandatory native `duckdb` | `@duckdb/node-api` adds ~30 MB of native binaries per OS/arch. Lazy-loading it as an `optionalDependency` with a pure-JS fallback guarantees clean cross-platform installs while enabling DuckDB speed when installed. |
| PDF Fill / Merge / Stamp | `pdf-lib` (MIT) | `pdfkit` / native `qpdf` | Pure JS, zero native dependencies, runs cleanly inside `Piscina` (`cpu-worker.js`) for AcroForm inspection/filling, merging, and stamping. |
| Database Drivers | Built-in `node:sqlite` + lazy-loaded `pg` & `mysql2` (MIT) | `better-sqlite3` | `node:sqlite` requires zero dependencies on Node `>=22.13`; `pg` and `mysql2` are pure JS and only loaded when Postgres/MySQL connections are configured. |
| Approval Diff UI | Lightweight syntax-highlighted side-by-side / unified diff renderer (or `diff2html` + `highlight.js/lib/core`) | `shiki` | `shiki` ships multi-MB WASM + TextMate grammars; a zero-WASM CSP-safe renderer keeps bundles small, avoids `unsafe-eval`, and preserves Idiomorph morph safety. |
| Telemetry Charts | Lightweight canvas/SVG time-series charts (`uplot` ~45 KB or zero-dep canvas chart module) | Chart.js / ECharts | Zero heavy runtime dependencies, crisp dark-theme rendering matching `common.scss` CSS variables, and clean resize/morph re-hydration. |

---

## 3. Phased Implementation Plan

### Phase 1 — Dashboard Observability, Approval Diff Modal & Live SSE Filtering (Completed)

1. **Structured Approval Previews (`src/shared/approval-queue.js`, `src/shared/mcp-service-base.js`, `src/local-folder/tools/fs-tools.js`, `src/local-folder/tools/batch-tools.js`):**
   - Extend `PendingApprovalSnapshot` and `requestApproval()` with optional `preview?: { kind: 'diff' | 'sql' | 'structured', title?: string, filePath?: string, unifiedDiff?: string, language?: string, fields?: Record<string, string>, truncated?: boolean }`.
   - Enforce a strict 64 KB byte cap and run secret redaction on `preview` fields before storing or broadcasting over SSE.
   - Populate `preview` with unified diffs (via `diff` / `computeDiff`) in `write_file`, `edit_file`, `apply_patch`, and `batch_edit` before requesting operator approval.
2. **Approval Diff & Preview `<dialog>` Modal (`src/shared/dashboard-shell.js`, `src/shared/css/common.scss`):**
   - Add an **Inspect Diff / Preview** button to `renderGlobalApprovalBanner()` whenever an approval item carries a `preview` payload.
   - Render a syntax-highlighted **Side-by-Side / Unified** diff viewer (and structured/SQL preview renderer) inside a native `<dialog>` modal in `dashboard-shell.js` (preserved across Idiomorph morphs) with Approve, Approve 15m, and Deny actions.
   - Keep all `src/*/mcp-app/` panels strictly free of `innerHTML` (use DOM builders from `src/shared/mcp-app-shell.js`).
3. **Telemetry & Audit Charts (`src/shared/audit-store.js`, `src/shared/dashboard-server.js`, `src/shared/api-docs-catalog.js`, `src/shared/shared-dashboard-view.js`):**
   - Add `queryToolTelemetry({ from, to, service, limit })` to `AuditStore` returning per-tool `calls`, `errors`, `errorRate`, `avgMs`, `maxMs`, `p95Ms`, and `avgPayloadBytes`.
   - Expose `GET /api/telemetry/tools` in `dashboard-server.js` and register it in `src/shared/api-docs-catalog.js`.
   - Add a **Telemetry & Rollups** section on `/` rendering:
     - Calls & Errors over time (canvas time-series chart backed by `GET /api/telemetry/history`),
     - Avg / Max Latency over time,
     - Top Tools latency & error-rate breakdown (backed by `GET /api/telemetry/tools`).
   - Re-hydrate charts safely on `lmcp:view-refreshed` and container resize.
4. **Real-Time SSE Consolidation & Live Log Filtering (`src/shared/dashboard-server.js`, `src/local-desktop/meshcentral-manager.js`, `src/local-desktop/dashboard-view.js`, `src/shared/shared-dashboard-view.js`):**
   - Emit `meshcentral_status`, `remote_devices`, and `remote_shares` over `/api/events` whenever MeshCentral state, enrolled devices, or active shares change.
   - Update `src/local-desktop/dashboard-view.js` to listen for `lmcp:meshcentral-status`, `lmcp:remote-devices`, and `lmcp:remote-shares` SSE events instead of re-fetching on every `lmcp:view-refreshed`.
   - Upgrade the Audit Log panel on `/` with live client-side + FTS5 filtering (service, tool, outcome, text search, Pause/Resume live stream toggle, unread counter) merging `GET /api/audit` history with live `lmcp:entry` SSE events.

### Phase 2 — Structured Data & PDF Document Tooling (`local-folder`) (Implemented)

1. **Worker-Isolated Tabular Engine (`src/shared/workers/cpu-worker.js`, `src/local-folder/tools/data-tools.js`):**
   - `data_inspect` (`folder:read`, `readOnlyHint: true`): Returns schema, inferred column types, sheet names (`.xlsx`), row counts, and bounded sample rows for `.csv`, `.tsv`, `.xlsx`, `.parquet`, and `.jsonl` files inside mounted roots.
   - `data_query` (`folder:read`, `readOnlyHint: true`): Executes read-only SQL (`SELECT` / `WITH` only, single statement, default 200 / max 1,000 rows, 15 s timeout, 64 KB output cap) over mount-validated files using optional `@duckdb/node-api` (hardened with `SET enable_external_access = false` after binding views) or `papaparse` / `read-excel-file` / `hyparquet` loaded into an ephemeral `:memory:` `node:sqlite` instance.
   - `pdf_inspect_form` (`folder:read`, `readOnlyHint: true`): Uses `pdf-lib` in `cpu-worker.js` to return page count, dimensions, and AcroForm fields.
2. **Approval-Gated PDF Write Tools (`src/local-folder/tools/pdf-tools.js`):**
   - `pdf_fill_form`, `pdf_merge`, `pdf_stamp` (`folder:write`, `readOnlyHint: false`): Enforce `local-folder` Read-Only mode, `mount-manager` confinement, `SecretGuard`, `snapshot-store` undo snapshots, atomic writes, and `ApprovalQueue` with `preview: { kind: 'structured', ... }`.

### Phase 3 — Pluggable Local Database Inspector Service (`local-db`) (Implemented)

1. **Service Plugin & Encrypted Vault (`src/local-db/`):**
   - Register `local-db` (`id: 'db'`, `routePrefix: '/db'`, `dashboardPath: '/db'`, scopes `['db:read', 'db:write']`) in `orchestrator.js`, `settings-store.js`, `audit-store.js`, `unified-mcp.js`, and `api-docs-catalog.js`.
   - Store named `sqlite`, `postgres`, and `mysql` connections in `src/local-db/connection-store.js` reusing `local-connector`'s encrypted secret store, `toPublic*` masking, per-connection `allowWrites` (default `false`), `maxRows` (default 200), `timeoutMs` (default 10,000 ms), `blockedTables`, and `redactedColumns`.
2. **Dual-Layer Read-Only Drivers (`src/local-db/drivers/`):**
   - `sql-guard.js`: Lexer-based SQL classifier rejecting multi-statement batches, blocking writes/DDL/PRAGMA-writes on read tools, and marking destructive DDL (`DROP`, `TRUNCATE`, `ALTER`) as `grantable: false`.
   - `sqlite-driver.js`: Built-in `node:sqlite` (`{ readOnly: true }` + `PRAGMA query_only = ON`, canonical `realpathSync` + `SecretGuard`).
   - `postgres-driver.js` (`pg`) & `mysql-driver.js` (`mysql2`): Lazy `import()`, TLS, pool cap (`max: 4`), statement timeouts, and `BEGIN TRANSACTION READ ONLY` + `ROLLBACK`.
3. **MCP Tools & UI (`src/local-db/tools.js`, `dashboard-view.js`, `mcp-app/`):**
   - Read tools: `db_list_connections`, `db_test_connection`, `db_list_schemas`, `db_describe_table`, `db_query`, `db_explain`.
   - Write/export tools: `db_execute` (approval-gated with `preview: { kind: 'sql', ... }`), `db_export` (bounded CSV/JSON export to a validated `local-folder` mount).
   - Dashboard view (`/db`) + DOM-builder-only MCP App panel + `db_status` SSE event.

### Phase 4 — Testing, Invariants & Documentation Sync

- Unit, security, and route-parity tests covering every new helper, endpoint, SQL guard, and tool (`tests/shared/`, `tests/local-folder/`, `tests/local-db/`), maintaining CI coverage gates (`lines >= 87%`, `branches >= 73%`, `functions >= 76%`).
- Sync `src/shared/api-docs-catalog.js`, `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs`, and verify `npm run ci` across all 4 GitHub Actions matrix jobs.

---

## 4. Key Risks & Mitigations

- **DuckDB / SQLite filesystem escape:** Lock DuckDB with `SET enable_external_access = false` immediately after binding mount-validated file views; reject `ATTACH`, `COPY`, `LOAD`, and raw file-function calls in `sql-guard.js`.
- **Approval modal XSS & memory blow-up:** Cap `preview.unifiedDiff` at 64 KB, redact secrets via `SecretGuard` before queueing, escape all rendered HTML tokens, and never use `innerHTML` in `src/*/mcp-app/` panels.
- **Bundle & install bloat:** Avoid WASM grammar packs (`shiki`) and mandatory native binaries (`duckdb`); keep `common.scss` and dashboard JS bundles compact and strictly CSP-safe.
- **Idiomorph morph clobbering:** Keep `<dialog open>` modals in `dashboard-shell.js` outside morphed containers, re-hydrate telemetry canvases on `lmcp:view-refreshed`, and preserve live audit filter state across refreshes.
