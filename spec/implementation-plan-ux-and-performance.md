# Implementation Plan: UX, Usability & Performance Enhancements

**Status**: Proposed (Ready for Execution)  
**Target Baseline**: `@samliew/local-mcp` v2.1.0 (`e98e772`, Node.js 22+ ESM, `// @ts-check`)  
**Scope**: Quick Wins (Phases 1–3) + High-Impact UX (Phases 4–7)

---

## 1. Goals & Architectural Guardrails

This plan upgrades daily operator UX, client onboarding, workflow visibility, and runtime responsiveness across the `local-mcp` gateway, dashboard, CLI, and Antigravity MCP App panels by integrating focused, widely adopted open-source packages while preserving `local-mcp`'s core architecture:

- **Zero heavy frontend frameworks**: All browser-side enhancements compile via the existing `esbuild` pipeline in `scripts/build-assets.mjs` into lazy-loaded IIFE bundles under `src/shared/dist/` and serve via `/assets/*` in `dashboard-server.js`.
- **UI & A11y Invariants**: Every new CSS rule lives in `src/shared/css/common.scss` or `src/shared/mcp-app-base.css`, respects `font-size >= 12px`, `font-weight <= 500`, dark/light `data-theme` variables, `prefers-reduced-motion`, and keyboard accessibility. No inline `<style>` tags in dashboard views.
- **Security & Isolation**: All mutating endpoints (including one-click client config patching) remain strictly loopback-only (`isSameMachineRequest`), preserve CSRF/Host guards, never leak tokens in DOM attributes/logs, and escape all rendered text (no unsanitised `innerHTML`).
- **Cross-Platform CI**: Every phase must pass `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` locally and all 4 GitHub Actions matrix jobs (`ubuntu-latest` & `windows-latest`, Node 22 & 24) with coverage comfortably above `75/75/75`.

---

## 2. External Open-Source Packages to Integrate

| Package | Licence | Role | Footprint / Runtime | Phase |
| --- | --- | --- | --- | --- |
| `@leeoniya/ufuzzy` | MIT | Typo-tolerant fuzzy matching & highlight ranges | ~3 KB, zero deps (Node + browser) | Phase 1 |
| `cronstrue` | MIT | Human-readable English descriptions of cron schedules | ~15 KB, zero deps (Node + browser) | Phase 2 |
| `lru-cache` | ISC | Bounded TTL LRU caching for mounts, `.gitignore`, DB schemas | ~12 KB, zero deps (Node) | Phase 3 |
| `jsonc-parser` | MIT | Comment-preserving JSONC read/modify/applyEdits for IDE configs | ~25 KB, zero deps (Node) | Phase 4 |
| `@codemirror/view`, `@codemirror/state`, `@codemirror/commands`, `@codemirror/language`, `@codemirror/lint`, `@codemirror/lang-yaml`, `@codemirror/lang-sql`, `@codemirror/lang-json`, `@lezer/highlight` | MIT | Lazy-loaded syntax-highlighted editor for YAML/SQL/JSON/scripts | ~120 KB gzipped (lazy browser bundle) | Phase 5 |
| `@codemirror/merge` (or structured renderer on existing `diff` v9) | MIT | Side-by-side & inline diff viewer for Approval Previews & snapshots | ~18 KB incremental over CM6 (or ~0 KB on `diff` v9) | Phase 6 |
| `@dagrejs/dagre` | MIT | Deterministic DAG layout engine for Local Automation workflows | ~35 KB pure JS (lazy browser bundle) | Phase 7 |

---

## 3. Detailed Phase Breakdown

### Phase 1 — Typo-Tolerant Fuzzy Search (`@leeoniya/ufuzzy`)

**Problem**: `dashboard-command-palette.js` (`scoreCommandMatch()`) and `UnifiedMcpGateway` (`tools_search`) use basic substring/token matching, so minor typos (`"kll term"`, `"db qury"`) return zero results and matched characters are not highlighted.

**Implementation**:
1. Install `@leeoniya/ufuzzy` as a runtime dependency.
2. Create `src/shared/fuzzy-search.js` exporting:
   - `fuzzySearchItems(query, items, getText, opts)` returning ranked `{ item, score, ranges }` using `uFuzzy` (`intraMode: 1` for single-typo tolerance) with a clean fallback for empty/very short queries.
   - `highlightRangesHtml(text, ranges, escapeHtml)` wrapping matched character spans in `<mark class="fuzzy-hl">...</mark>` safely after HTML escaping.
3. **Server-side (`src/shared/unified-mcp.js`)**:
   - Upgrade `tools_search` to rank candidate tools across `name`, `description`, and `serviceId` via `fuzzySearchItems`, preserving exact-prefix boost so exact tool names always sort first.
4. **Browser-side (`src/shared/dashboard-command-palette.js` + `scripts/build-assets.mjs`)**:
   - Bundle `@leeoniya/ufuzzy` into a tiny `src/shared/dist/ufuzzy.bundle.js` (or inline into the shared client helper bundle) and expose `window.uFuzzy`.
   - Update `getCommandPaletteClientScript()` to rank commands/routes/tools/services with `uFuzzy` and render highlighted `<mark class="fuzzy-hl">` spans.
   - Add `.fuzzy-hl` styling in `src/shared/css/common.scss` (`background: var(--accent-soft); color: inherit; font-weight: 500; border-radius: 2px;`).

**Verification**:
- Unit tests in `tests/shared/fuzzy-search.test.js` covering typos, exact prefix priority, empty queries, special regex/HTML characters (XSS safety), and Unicode.
- Update `tests/shared/dashboard-command-palette.test.js` and `tests/shared/unified-mcp.test.js` to verify typo-tolerant `tools_search`.

---

### Phase 2 — Human-Readable Cron Schedules & Preset Picker (`cronstrue`)

**Problem**: Raw cron strings (`0 9 * * 1-5`, `*/15 * * * *`) in `/automation`, the Automation MCP App panel, and unattended-write approval dialogs are easy to misread.

**Implementation**:
1. Install `cronstrue`.
2. Add `describeCronExpression(expr, opts)` in `src/local-automation/scheduler.js` (or a dedicated `src/local-automation/cron-describe.js`) wrapping `cronstrue.toString(expr, { use24HourTimeFormat: true, throwExceptionOnParseError: false })` and returning `null` on invalid expressions.
3. **Backend & Approval Summaries**:
   - Include `scheduleHuman` alongside `schedule.cron` in `LocalAutomationService.getDashboardState()`, `buildPanelState()`, and `CronScheduler.listSchedules()`.
   - Update `automation_schedule_toggle` in `src/local-automation/tools.js` so unattended-write approval prompts display both the raw expression and plain-English summary (e.g., `0 9 * * 1-5 ("At 09:00, Monday through Friday", Australia/Perth)`).
4. **Dashboard & MCP App UI**:
   - Display `scheduleHuman` as a muted subtitle under each scheduled workflow in `src/local-automation/dashboard-view.js` and `src/local-automation/mcp-app/app.js`.
   - Add a quick schedule preset selector (`Every 15 min`, `Hourly`, `Daily 09:00`, `Weekdays 09:00`, `Weekly Mon 09:00`, `Custom`) in `/automation` that populates the cron input and previews the live human-readable description via `GET /api/automation/cron-preview?expr=...` (debounced 200ms).

**Verification**:
- Unit tests in `tests/local-automation/scheduler-and-service.test.js` and `tests/local-automation/tools.test.js` asserting `scheduleHuman` output, invalid cron fallback, and approval prompt wording.

---

### Phase 3 — Runtime Caching, Pre-Compressed Static Assets & `AuditStore` Query/Percentile Upgrades

**Problem**:
- Repeated MCP calls re-compile `.gitignore` rules, re-stat mount metadata, and re-query DB schemas (`db_list_schemas`, `db_describe_table`).
- `dashboard-server.js` re-compresses static `/assets/*.bundle.js` and CSS on every request; `mcp-app-base.css` is injected unminified into all 9 MCP App HTML bundles.
- `AuditStore` already uses WAL + FTS5 for free-text search, but `filter.tool` uses `LIKE` scans and `/metrics` does not expose `p50`/`p95`/`p99` tool latency percentiles from SQLite.

**Implementation**:
1. **Bounded LRU Caching (`lru-cache`)**:
   - Install `lru-cache`.
   - Add `src/shared/cache.js` factory (`createTtlCache({ max, ttlMs })`) with hit/miss counters exposed to `Telemetry`.
   - Wire into:
     - `src/local-folder/mount-manager.js` / `mount-watcher.js`: cache compiled `.gitignore` matchers per mount root (`ttlMs: 30_000`), invalidated immediately when `@parcel/watcher` reports a `.gitignore` change.
     - `src/local-db/service.js`: cache `db_list_schemas` and `db_describe_table` results per `connectionId` (`ttlMs: 15_000`, `max: 64`), invalidated on any write query (`db_execute`) or connection update/delete.
2. **Pre-Compressed Static Assets & CSS Minification (`scripts/build-assets.mjs` + `dashboard-server.js`)**:
   - Minify `src/shared/mcp-app-base.css` via `esbuild.transform(css, { loader: 'css', minify: true })` before injecting into the 9 MCP App bundles.
   - Generate deterministic `.br` pre-compressed sidecars (Brotli quality 11) for `src/shared/css/dist/*.css` and `src/shared/dist/*.bundle.js` during `npm run build` (and verify freshness in `npm run build:check`).
   - Update `dashboard-server.js` static asset helper to cache `{ raw, br, etag }` in memory on first read, honour `If-None-Match` (`304 Not Modified`), and serve pre-compressed `.br` directly when `Accept-Encoding` includes `br`.
3. **`AuditStore` Indexing & Latency Percentiles (`src/shared/audit-store.js`)**:
   - Add an index `CREATE INDEX IF NOT EXISTS idx_audit_tool_ts ON audit_entries(tool, timestamp DESC)` and use exact/prefix matching when `filter.tool` has no wildcards.
   - Add `AuditStore.getLatencyPercentiles({ windowMs, service })` computing `p50`, `p95`, `p99`, and `count` per service/overall, and surface them in `/api/metrics` and the `/metrics` dashboard summary strip.

**Verification**:
- Unit tests in `tests/shared/cache.test.js`, `tests/shared/audit-store.test.js` (percentiles + indexed tool filter), and `tests/shared/dashboard-server.test.js` (`304 Not Modified` + `content-encoding: br` on static bundles).
- Verify `npm run build:check` validates pre-compressed sidecars and shrinks MCP App bundle sizes.

---

### Phase 4 — Comment-Preserving One-Click Client Connect (`jsonc-parser`)

**Problem**: `client-config-generator.js` currently uses `parseStrictJsonPreserveSafety()`, which rejects valid JSONC files containing comments or trailing commas (common in VS Code `mcp.json`, Cursor, and Windsurf configs). Operators must also manually copy-paste JSON snippets from the dashboard.

**Implementation**:
1. Install `jsonc-parser`.
2. **Upgrade `src/shared/client-config-generator.js`**:
   - Replace strict `JSON.parse` refusal on comments with `jsonc-parser`'s `parse()` (with `allowTrailingComma: true`) for reading existing client configs, and `modify()` + `applyEdits()` for surgical key insertion/update—preserving all existing comments, formatting, and unrelated MCP servers.
   - Always write a timestamped sibling backup (`<file>.bak.<timestamp>`) on first modification and write atomically via temp file + rename.
   - Preserve existing gitignore/workspace-local safety guards (`isWorkspaceLocalConfigPath` + `isPathGitignored`) so tokens are never written into tracked repo files.
3. **CLI Alias (`bin/local-mcp.js`)**:
   - Add `local-mcp connect <client> [--service all|browser|...] [--profile full|readonly] [--dry-run]` delegating to `runClientConfigCommand()` with clear diff/preview output.
4. **Loopback Dashboard Action (`src/shared/dashboard-server.js` + `src/shared/shared-dashboard-view.js`)**:
   - Add loopback-only (`isSameMachineRequest`) `POST /api/clients/connect` accepting `{ client, service, profile, dryRun }`.
   - On `/` Overview's Client Setup card, add a **"Connect Automatically"** button alongside "Copy Snippet" (disabled with lock tooltip over LAN) that runs a `dryRun` preview in `lmcpConfirm()` showing the exact target file path before writing.

**Verification**:
- Expand `tests/shared/client-config-generator.test.js` with JSONC comments + trailing commas preservation tests, backup file creation, and tracked-file refusal.
- Add loopback-only & LAN-403 tests for `POST /api/clients/connect` in `tests/shared/dashboard-server.test.js`.

---

### Phase 5 — CodeMirror 6 Lazy-Loaded Editor (`codemirror`)

**Problem**: Editing multi-line YAML workflows (`/automation`), SQL/Redis queries (`/db`), JSON tool arguments (`/playground`), and command presets (`/folder`, `/terminal`) in plain `<textarea>` elements causes frequent syntax mistakes and lacks indentation, bracket matching, or `Ctrl+Enter` execution.

**Implementation**:
1. Install `@codemirror/view`, `@codemirror/state`, `@codemirror/commands`, `@codemirror/language`, `@codemirror/lint`, `@codemirror/lang-yaml`, `@codemirror/lang-sql`, `@codemirror/lang-json`, `@lezer/highlight`.
2. **Create `src/shared/editor-client.js`** → bundled by `scripts/build-assets.mjs` into `src/shared/dist/editor.bundle.js` (IIFE exposing `window.LmcpEditor`):
   - `mountEditor(textareaEl, { lang: 'yaml' | 'sql' | 'json' | 'text', readOnly, onSubmit })`:
     - Syncs bi-directionally with the underlying `<textarea>` (`value` + `input`/`change` events) so all existing form handlers and `idiomorph` state work unchanged.
     - Applies a custom `EditorView.theme` bound strictly to `local-mcp` CSS variables (`--bg`, `--surface`, `--text`, `--muted`, `--border`, `--accent`) so dark/light theme toggles update instantaneously and `font-weight` never exceeds `500`.
     - Adds inline JSON linter (`JSON.parse` error line/col markers) and YAML linter (lightweight structural check or server validation error markers).
     - Binds `Mod-Enter` (`Ctrl+Enter` / `Cmd+Enter`) to `onSubmit`.
   - `destroyEditor(textareaEl)` and automatic cleanup before `idiomorph` morphs.
3. **Serve & Lazy-Load**:
   - Serve `/assets/editor.bundle.js` from `dashboard-server.js` (with pre-compressed `.br` + ETag from Phase 3).
   - Lazy-load `/assets/editor.bundle.js` via `window.lmcpLoadEditor()` only on `/automation`, `/db`, `/playground`, `/folder`, and `/terminal`—keeping `/` Overview and `/browser` completely zero-overhead.
   - Graceful fallback: if the bundle fails to load, the native `<textarea>` remains fully functional.

**Verification**:
- Build check (`npm run build:check`) verifies `editor.bundle.js` size (< 450 KB raw / < 140 KB brotli) and `font-weight <= 500`.
- Syntax check (`vm.Script`) in `tests/shared/dashboard-script-syntax.test.js` + unit test for `dashboard-server.js` serving `/assets/editor.bundle.js`.

---

### Phase 6 — Side-by-Side Diff Viewer for Approval Previews & Folder Snapshots

**Problem**: Destructive file edits (`write_file`, `edit_file`, `batch_edit`, `apply_patch`) and `/folder` snapshot diffs are currently displayed as flat monospace text, making it hard to verify exact line changes before approving or reverting.

**Implementation**:
1. Create `src/shared/diff-view.js` (pure JS, built on the already-installed `diff` v9 package—zero extra runtime dependencies, 100% XSS-safe via `escapeHtml`):
   - `renderStructuredDiffHtml(oldText, newText, { mode: 'split' | 'unified', contextLines: 3, maxLines: 400 })`:
     - Computes line-level hunks via `diffLines()` and intra-line character highlights via `diffWordsWithSpace()` for modified line pairs.
     - Collapses large unchanged regions (`… N unchanged lines …`).
     - Renders semantic `<table>` with `old`/`new` line numbers, `+`/`-` gutters, and `.diff-add` / `.diff-del` / `.diff-chg` tokens.
2. **Integrate into Approval Preview Modal (`src/shared/approval-preview.js` + `src/shared/dashboard-shell.js`)**:
   - When an approval preview includes `diff` or `{ before, after }` file changes, render the structured diff with a **Split / Unified** toggle button inside the native `<dialog>`.
3. **Integrate into `/folder` Snapshot History (`src/local-folder/dashboard-view.js`)**:
   - Add a **"View Diff"** button on snapshot rows comparing the snapshot against the current file on disk (via `GET /api/folder/snapshots/diff?id=...`) inside the shared `<dialog>` modal.
4. **Styling (`src/shared/css/common.scss`)**:
   - Add theme-aware `.lmcp-diff`, `.diff-add`, `.diff-del`, `.diff-gutter`, `.diff-split` classes respecting `>= 12px` font size, `font-weight <= 500`, and horizontal scroll via `.table-wrap`.

**Verification**:
- Unit tests in `tests/shared/diff-view.test.js` covering split vs unified modes, context collapsing, line truncation cap (`maxLines`), empty/binary inputs, and HTML escaping (`<script>` payloads).
- Expand `tests/shared/approval-preview.test.js` to assert structured diff rendering.

---

### Phase 7 — Interactive Workflow DAG Visualiser (`@dagrejs/dagre`)

**Problem**: Complex `local-automation` workflows with `dependsOn`, parallel fan-out/fan-in, `if` guards, and `foreach` loops are difficult to understand or debug from raw YAML or flat step lists.

**Implementation**:
1. Install `@dagrejs/dagre`.
2. **Create `src/shared/dag-client.js`** → bundled by `scripts/build-assets.mjs` into `src/shared/dist/dag.bundle.js` (IIFE exposing `window.LmcpDag`):
   - `renderWorkflowDag(containerEl, workflow, runState)`:
     - Builds a directed graph from `workflow.steps` (`dependsOn` edges, plus implicit sequential edges when `dependsOn` is omitted) and computes `(x, y)` coordinates + orthogonal/curved edge paths via `dagre.layout(g)`.
     - Renders an accessible SVG (`role="img"`, `<title>`, keyboard-focusable `<g tabindex="0" role="button">` step nodes) showing step ID, tool name, condition/loop pill (`if`, `foreach`), and live execution status badge (`queued`, `running`, `succeeded`, `failed`, `skipped`, `cancelled`).
     - Clicking or pressing `Enter` on a node opens an inline step inspector drawer displaying resolved inputs, duration, stdout/result JSON, or error message.
     - Includes simple `Fit`, `+`, and `−` zoom controls (no heavy canvas library required).
3. **Integrate into `/automation` (`src/local-automation/dashboard-view.js`) & `dashboard-server.js`**:
   - Serve `/assets/dag.bundle.js` (pre-compressed `.br` + ETag).
   - Add a **Graph / YAML** view toggle on each workflow detail panel and on active/recent run inspection views; update node status classes live on SSE `lmcp:state` events without rebuilding the SVG layout unless the workflow topology changed.

**Verification**:
- Unit tests in `tests/local-automation/dag-layout.test.js` testing linear, diamond fan-out/fan-in, conditional (`if`), `foreach`, and disconnected-step graphs, plus XSS-safe node label rendering.
- Verify `dashboard-script-syntax.test.js` and `build:check` pass cleanly.

---

## 4. Execution Order & Verification Checklist (Per Phase)

Execute phases in order (`Phase 1` → `Phase 7`), committing each phase with the next sequential 5-digit prefix (`00468`+):

1. Install phase dependency (if any) via `npm install --save <pkg>` and verify lockfile cleanliness.
2. Implement code, SCSS (in `src/shared/css/common.scss`), and `scripts/build-assets.mjs` updates.
3. Run `npm run build` so `src/shared/dist/*`, `src/shared/css/dist/*`, and MCP App HTML bundles are up to date.
4. Add/update unit and integration tests for the phase.
5. Run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` (format, build check, invariants, lint, typecheck, coverage `>= 75/75/75`).
6. Commit locally, push to `origin/main` (per phase or batched as requested), and verify all 4 GitHub Actions CI matrix jobs (`ubuntu-latest` + `windows-latest`, Node 22 & 24) pass green.
