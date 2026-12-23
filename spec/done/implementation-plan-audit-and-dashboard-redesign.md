# Unified Implementation Plan — Audit Remediation, Dashboard UX Redesign & Test Consolidation

## Goal Description

This plan combines the verified findings from the **Backend Code Review**, **Loopback Dashboard UI/UX & Mobile (LAN) Audit**, **Sub-Service Parity Audit** (`Local Connector`, `Local DB`, `Local Automation`), and **Test Suite Quality Audit**, incorporating all settled design alignment decisions into a single phased execution roadmap for `local-mcp`.

### Settled Design Alignment
- **Execution Order:** Phase 0 (verify & commit already-applied Connector/DB/Automation parity fixes) → **Phase 1 (Backend)** → **Phase 2 (Dashboard UI/UX & Mobile)** → **Phase 3 (Test Suite Full Consolidation)**.
- **Commit & Push Cadence:** Run `npm run ci` and create **one local commit per phase** (using `node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`); **do not `git push`** until final user review.
- **RFC 9728 Discovery (B6):** Point REST/OpenAPI 401 `resource_metadata` URLs to root `/.well-known/oauth-protected-resource`.
- **Mobile Topbar:** Compact single-row sticky topbar (~46px) that stays permanently visible on `<=640px` (no auto-hide on scroll).
- **Icon Buttons:** Table row actions become icon-only everywhere; card/section actions use icon+label on desktop collapsing to icon-only on mobile (`<=640px`).
- **Tooltips & Locked Controls:** Universal top-layer `popover="hint"` styled tooltips intercepting both `[title]` and `[data-tooltip]` on mouseover, keyboard focus, and touch-hold; locked/disabled controls (Loopback-only on LAN, Global Read-Only) display both a subtle inline hint (`Loopback only` / `Global RO`) and working hover/touch-hold tooltips.
- **Setup Guide & Service Cards:** Default Setup Guide to a compact 1-line progress bar (`Setup: X/Y complete — Expand / Dismiss`) opening on demand; on `/`, make service card headers clickable to open each service dashboard (dropping the separate `Open Dashboard` button) and keep the 4 lifecycle actions in one compact row.
- **Color Hierarchy:** Distinct per-service accent colors + status-tinted Overview cards/metrics + hover-only red (`.btn-danger-hover`) on routine `Disable` / `Full Restart` buttons.
- **Test Consolidation:** Full consolidation — dissolve `v17-branch-coverage.test.js`, rename `wave2`/`wave3`, merge all **27 `*-branches.test.js` files** into their primary module test files, unify helpers with Windows-safe `realpath(mkdtemp(...))`, eliminate flaky `setTimeout` sleeps and zero-assertion checks, simplify `package.json` test globs, and add missing unit + loopback E2E integration tests.

---

## User Review Required

> [!IMPORTANT]
> **Local-only commits:** Each phase will be verified with `npm run ci` and committed locally with the next 5-digit commit prefix, without pushing to `origin main` until reviewed.

> [!WARNING]
> **Phase 3 file churn:** Merging all 27 `*-branches.test.js` files and dissolving `v17-branch-coverage.test.js` will touch ~50 test files. Merges will run in batches by domain (`local-*`, then `shared/`), running `npm run test:coverage:ci` after each batch to preserve headroom above the 75% line/branch/function gate (accounting for Node 24 V8 ±0.2% variance).

---

## Proposed Changes

### Phase 0 — Verify & Commit Sub-Service Dashboard Parity Fixes *(Already Applied)*

All parity edits are already in the working tree (`npm ci && npm run build && npm run format` passed). Verify with `npm run ci` and commit locally before starting Phase 1.

- `src/local-connector/dashboard-view.js` — Fixed unescaped `\n` and `/\r?\n/` browser `SyntaxError`s, added `'sec-connector-mcp'` to `refreshSectionIds`, fixed paused `svcStatusText`, replaced `.pill.bad`/`.empty`/`style="display:none"`, unified `Security Settings` + `Per-Tool Access`.
- `src/local-db/dashboard-view.js` — Added `.mt-0` to table/subpanel controls, updated setup/credentials copy for DuckDB & Redis, unified `Security Settings` + `Per-Tool Access`.
- `src/local-automation/dashboard-view.js` — Fixed unescaped `\n` browser `SyntaxError`, moved `#automation-page-meta` inside refreshed `#sec-automation-workflows-table`, added `'sec-automation-audit-macro'` to `refreshSectionIds`, switched timestamps to `renderLocalTimestampAttrs`, replaced `.code-block`/`.mt-16`, added `svc-table` + ARIA regions, `autoHasIssue`, `btn.disabled` guards, and unified `Security Settings`.
- `src/shared/dashboard-server.js` — Passed bound `dashboardBaseUrl` (`http://127.0.0.1:${this.getPort()}`) to `/connector`.
- `src/shared/css/common.scss` — Added `.mt-0` utility class.
- `tests/local-db/drivers-and-dashboard.test.js` — Updated assertion for merged `Per-Tool Access` inside `sec-db-security`.

---

### Phase 1 — Backend Security, Correctness, Reliability & Connectivity

#### [MODIFY] `src/shared/sql-guard.js`
- **B1 (Critical):** In `lexSql()` (L173–189) and `extractSqlIdentifiers()` (L404–418), when `isMysql` is true, handle backslash escapes (`src[i] === '\\' && i + 1 < src.length` → `i += 2`) inside standard single-quoted `'...'` strings (and double-quoted strings when not in `ANSI_QUOTES` mode) so `SELECT '\''; DROP TABLE users -- '` cannot desync the lexer.
- **B2 (High):** Add `'OUTFILE'` and `'DUMPFILE'` to `FORBIDDEN_READ_KEYWORDS` (L9–43) so `SELECT ... INTO OUTFILE` / `INTO DUMPFILE` is rejected in read-only mode.

#### [MODIFY] `src/shared/gateway-server.js` & `src/shared/rest-router.js`
- **B3 (High):** In `GatewayServer._authenticateGatewayRequest()` (L427–468, OAuth branch), filter target `plugins` against `oauthRes.record.allowedServices` (mirroring the Master Keyring branch at L475–506) and return `403` when no target plugins are permitted. Propagate `allowedServices` in `RestRouter` `svcAuthContext` (`_handleOpenApiSpec` & `_handleToolCall`).
- **B5 (Medium):** Add `pathname.startsWith('/mcp/')` to `isSsePath` (`gateway-server.js:176–193`) so Streamable HTTP `GET /mcp/<token>` SSE streams are exempt from the 120s request timeout.
- **B6 (Medium):** Point REST/OpenAPI 401 `resource_metadata` URLs to `${origin}/.well-known/oauth-protected-resource` (eliminating the duplicated `serviceId` path that always 404s).

#### [MODIFY] `src/shared/oauth-server.js`
- **B4 (High):** Deduplicate concurrent `refresh_token` rotations (L1145–1158) using an in-flight `Map<string, Promise<Record<string, unknown>>>` keyed by `refreshToken` (checked before deleting the token and cleared in `finally`) so concurrent multi-node refresh requests during `await this.persist()` receive the rotated token pair instead of failing with `400 invalid_grant`.

#### [MODIFY] `src/shared/path-safety.js`
- **B7 (Medium):** When `!opts.skipRealpath && platform === process.platform`, canonicalize `homeDir` via `realpathSync.native(homeDir)` (falling back to `pathApi.resolve`) before computing `lmcpDir` and `normHome` so symlinked home directories cannot bypass `~/.local-mcp` or raw-home mount guards.

#### [MODIFY] `src/shared/ssrf-guard.js`, `src/shared/dashboard-server.js`, `src/local-connector/http-client.js`, `src/local-automation/workflow-runner.js`
- **B8 (Medium):** Remove `.unref()` / `.unref?.()` from short-lived `finally`-cleared timers backing awaited promises (`ssrf-guard.js:251, 545, 845`; `dashboard-server.js:546`; `http-client.js:136`; `workflow-runner.js:462, 574`).

#### [MODIFY] Phase 1 Unit Tests
- Add regression tests in `tests/shared/sql-guard.test.js`, `tests/shared/gateway-server.test.js`, `tests/shared/rest-router.test.js`, `tests/shared/oauth-server.test.js`, and `[NEW]` `tests/shared/path-safety.test.js`.

---

### Phase 2 — Loopback Dashboard UI/UX, Mobile Density, Icons, Tooltips & Color

#### [MODIFY] `src/shared/css/common.scss`
1. **CSS Bug Fixes:**
   - Remove `.sec-body { padding: 0 14px 14px; }` inside `@media (max-width: 640px)` (L2835–2837).
   - Fix undefined tokens: `var(--yellow)` → `var(--amber)` (L599, L2158), `var(--mono)` → `var(--font-mono)` (L3087), `var(--card)` → `var(--surface)` (L3103).
   - Alias `.btn.btn-sm` with `.btn.btn-small` (L338).
   - Move `dialog.lmcp-diff-dialog` above `@media (max-width: 640px)` so mobile modal sizing is not overridden (L2858–2876).
   - Add `flex-wrap: wrap; gap: 8px 14px;` to `.cmd-palette-footer` (L3183–3191) and hide keyboard `<kbd>` hints on `@media (pointer: coarse)`.
2. **Mobile Density & Touch Ergonomics (`<=640px` + `pointer: coarse`):**
   - Tighten mobile spacing: `.container` (`0 8px 20px`), `.topbar` (`8px 0; mb: 10px; gap: 6px; flex-wrap: nowrap`), `.section` (`mb: 10px`), `.card` (`10px 12px; mb: 10px`), `.grid` (`gap: 8px; mb: 10px`), `.row`/`.controls` (`gap: 6px`), `.btn` (`6px 10px; fs: 13px`), `.btn.btn-small` (`4px 7px`), `.btn.btn-icon` (`6px; min-w/h: 32px`), `.pill` (`2px 7px; fs: 11.5px`; `12px` on desktop), `.toggle-field`/`table td` (`6px 8px`).
   - Add `@media (max-width: 640px)` `font-size: 16px` on `input, select, textarea, .cmd-palette-input` to prevent iOS Safari auto-zoom.
   - Add `@media (pointer: coarse)` invisible `::after` hit-area expansion (~40–44px) on `.btn-icon`, `.toast-close`, and `.switch` so controls stay visually compact while comfortable to tap.
   - Consolidate scattered breakpoints into clean `<=640px` (mobile) and `<=900px` (tablet) tiers.
3. **Semantic Color, Accents & De-Pilling Styles:**
   - Add per-service accent CSS custom properties (`--svc-accent` via `[data-service="..."]` on service cards & `<body>`: Shared `#38bdf8`, Browser `#60a5fa`, Folder `#f59e0b`, Terminal `#34d399`, Desktop `#a78bfa`, Download `#22d3ee`, Connector `#f472b6`, DB `#818cf8`, Automation `#fb923c`).
   - Add `.overview-card.status-ok` / `.status-warn` / `.status-err` subtle left-border + 4–6% background tints and semantic `.metric` coloring.
   - Add `.btn-danger-hover` (neutral ghost/secondary button that tints red only on `:hover`/`:focus-visible`) for routine `Disable` / `Full Restart` actions.
   - Add `.tool-toggle-grid` (2–3 col flat toggle grid on desktop, 1–2 col on mobile) and `.chip-check` for checkbox lists.
   - Add `.setup-compact-bar` styling for the 1-line default Setup Guide progress bar and `.lock-hint` inline muted badge for `Loopback only` / `Global RO` locked controls.

#### [NEW] `src/shared/dashboard-icons.js`
- Shared inline SVG icon registry (~20 crisp 14×14/16×16 `stroke="currentColor" stroke-width="2"` Lucide-style SVGs): `search`, `refresh`, `copy`, `check`, `rotateCw`, `refreshCcw`, `power`, `wrench`, `pencil`, `trash`, `play`, `pause`, `square`, `download`, `upload`, `shield`, `lock`, `bookOpen`, `externalLink`, `chevronRight`.
- Helper `renderIconBtn({ icon, label, title, className, attrs, hideLabelSm, iconOnly })` to ensure consistent `aria-label`, `data-tooltip`, and responsive `.btn-label-hide-sm` markup.

#### [MODIFY] `src/shared/dashboard-shell.js` & `src/shared/dashboard-command-palette.js`
- **Single-row mobile topbar (~46px):** Collapse `#lmcp-cmd-trigger` to a search icon on `<=640px` (hiding `Ctrl+K` on touch), `#btn-reopen-setup` to a book icon on `<=640px`, and `#shell-sse-pill` `Live` to a pulsing green dot with tooltip (expanding text only when `Reconnecting`/`Offline`).
- **Nav dropdown de-pilling:** Replace uppercase `RUNNING`/`READ-ONLY`/`DISABLED` pills on every nav item with an 8px colored status dot + short muted tag only for non-running states.
- **Universal Styled Tooltips (`initTooltips()`):**
  - Upgrade `#lmcp-tooltip` to use top-layer `popover="hint"` (feature-detected with `popover="manual"` / fixed fallback) and viewport-clamped positioning.
  - Delegate on `document` for **both `[title]` and `[data-tooltip]`**: on interaction, promote `title` → `data-tooltip` (removing `title` so native OS tooltips never collide, and preserving `aria-label` on icon-only controls).
  - Support **all three modes**: desktop mouseover (`220ms` delay, `0ms` warm-start while scrubbing toolbars, hoverable per WCAG 1.4.13), keyboard `:focus-visible` (instant, `Escape`-dismissible), and mobile touch-hold (`400ms` hold, cancel on `>10px` move, suppress click when inspecting).
  - Support locked/disabled controls via wrapper / `aria-disabled="true"` so touch-hold and hover still reveal `Loopback only` / `Global RO` tooltips.
- Replace `.btn-sm` with `.btn-small` in `dashboard-shell.js:193–196` and `dashboard-command-palette.js:75,102`.

#### [MODIFY] `src/shared/service-dashboard-helpers.js`
- Default `renderSetupSection()` to a compact 1-line `<details class="setup-compact-bar">` progress strip (`Setup: X/Y complete — Expand / Dismiss`) when not dismissed.
- Replace Per-Tool `<label class="pill">` walls (`renderToolTogglesHtml`) with `.tool-toggle-grid` flat toggle items.
- Standardize section morphing (`morphStyle: 'outerHTML'` or consistent root attribute sync) so `class`/`hidden`/`data-*` updates morph reliably.
- Shorten repetitive labels (`Latency (p50 / p95)`, concise button labels with `.btn-label-hide-sm` + icons).

#### [MODIFY] `src/shared/shared-dashboard-view.js` & Service Views (`src/shared/dashboard-ui.js`, `src/local-{folder,terminal,desktop,download,connector,db,automation}/dashboard-view.js`)
- **Shared Dashboard (`/`):**
  - Fix focus morph-skip guard (L831) to exclude `checkbox` / `radio` inputs (U1).
  - Make each service card header clickable (`<a class="svc-card-link" href="...">`) to open its dashboard, removing the separate `Open Dashboard` button, and keep the 4 lifecycle actions (`Disable`, `Reload`, `Restart`, `Repair`) in one compact row with `.btn-danger-hover` on `Disable`/`Full Restart` and per-service accent left-border.
  - Merge `ONLINE` + `HEALTH: HEALTHY` pills on the Tunnel card; replace `<label class="pill">` checkbox wrappers with `.chip-check`; tighten Overview card subtitles; add status-tinted Overview cards/metrics; add inline `Loopback only` hints on LAN-locked elevated controls.
- **Local Folder (`src/local-folder/dashboard-view.js`):**
  - Fix `<div class="table-scroll"><table class="data-table">` → `<div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Semantic Index Mounts"><table>` (U2).
  - Migrate Read-Only toggle controls from `toggle-security`/`toggle-security-switch` to shared `toggle-readonly-btn` + `data-autosave-key="readOnly"` (U8).
- **Local Connector (`src/local-connector/dashboard-view.js`):**
  - De-pill connection/preset/MCP tables from 5–7 pills/row down to 0–2 noteworthy status pills + compact muted metadata (`github · rest`, `3 actions`).
- **All Service Views:**
  - Apply status-tinted Overview cards/metrics, `.btn-danger-hover` on `Disable`/`Full Restart`, icon-only `.btn-icon` table row actions (`Test`, `Edit`, `Disable`, `Delete`, `Revoke`, `Kill`, `Copy`, `Run`), icon+`.btn-label-hide-sm` on card/section actions, inline `Loopback only` / `Global RO` hints on locked controls, and tighter copy.

---

### Phase 3 — Test Suite Full Consolidation & Hardening

#### [MODIFY] `tests/helpers/test-utils.js` & `package.json`
- Add `createTempDir(prefix, t)` (always `await realpath(await mkdtemp(...))` + automatic `t.after()` cleanup) and `createOrchestratorFixture()` to `tests/helpers/test-utils.js`.
- Remove the 3 duplicate `getFreePort()` definitions (`doctor-startup.test.js`, `playwright-manager.test.js`, `playwright-mcp.test.js`) and import from `tests/helpers/test-utils.js`.
- Simplify `package.json` `test`, `test:coverage`, and `test:coverage:ci` scripts to use a single recursive discovery pattern/script instead of repeating 10 manual directory globs.

#### [DELETE] / [MODIFY] Full Test Consolidation (30 sprawl files)
- **Dissolve `tests/shared/v17-branch-coverage.test.js`** (1,549 LOC) into its 6 respective domain test files (`local-automation`, `local-connector`, `local-db`, `local-folder`, `shared/client-config-generator`, `shared/init-wizard`).
- **Rename roadmap-named files:** `tests/local-folder/wave2-tools.test.js` → `code-intel-doc-tools.test.js`, `tests/shared/wave3-dashboard.test.js` → `dashboard-playground.test.js`.
- **Merge all 27 `*-branches.test.js` files** into their sibling primary module test files (batching by service directory, then `tests/shared/`), deduplicating harnesses and keeping all unique branch coverage.
- **Move non-security regressions** out of `tests/security/code-review-{fixes,regressions}.test.js` into their owning module tests where appropriate.

#### [MODIFY] Flakiness, Weak Assertions & Coverage Gaps
- Replace hardcoded `setTimeout` sleeps in `sdk-conformance.test.js`, `dashboard-server.test.js`, `playwright-manager.test.js`, `elevated-helper.test.js`, and migrated `v17` workflow tests with `waitFor()` or deterministic deferred promises.
- Replace shallow `typeof x === 'object'` and zero-assertion calls (e.g., `setPaused`, `clearAuditLog`, `exportSettings`, `updateSharedSettings`) in merged orchestrator controller tests with real behavioral assertions.
- Add `[NEW]` fast loopback E2E integration tests in `tests/integration/` covering `GatewayServer` OAuth/REST routing, `local-folder`, `local-db` (SQLite), and `local-automation` end-to-end tool execution.
- Add inline `<script>` JS syntax verification across all rendered dashboard views so unescaped template-literal newlines can never regress.

---

## Verification Plan

### Automated Tests
After **every phase** (and after each Phase 3 domain merge batch):
1. Rebuild bundled assets (whenever `common.scss` or `mcp-app/` changed):
   ```bash
   npm run build
   ```
2. Format and run the full CI gate (`build:check`, `check:invariants`, `lint`, `format:check`, `typecheck`, `test:coverage:ci` with >=75% lines/branches/functions headroom):
   ```bash
   npm run format && npm run ci
   ```
3. Run integration tests after Phase 1 and Phase 3:
   ```bash
   npm run test:integration
   ```
4. Commit locally with the next 5-digit prefix (`node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`). **Do not push.**

### Manual Verification
After Phase 2, start the local dashboard server and verify on desktop (`1280×800`) and mobile (`375×812`) viewports:
- Single-row sticky topbar (~46px) on mobile with zero horizontal page overflow across `/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`, and `/automation`.
- Styled top-layer tooltips appear cleanly on mouseover, keyboard focus (`Tab` / `Escape`), and mobile touch-hold (without native browser tooltip duplication), including on locked `Loopback only` / `Global RO` controls.
- Setup Guide defaults to a 1-line progress bar and expands/dismisses smoothly across SSE Idiomorph refreshes.
- Per-service accents, status-tinted Overview cards, flat `.tool-toggle-grid`, and de-pilled `Local Connector` tables render with WCAG AA contrast and crisp alignment.
