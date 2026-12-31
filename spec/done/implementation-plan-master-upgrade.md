# Master Upgrade Execution Plan (All 9 Services & Shared Core)

Consolidated execution roadmap across the 10 signed-off `v3.4.0` (`00563`) upgrade plans in `spec/`. This document coordinates shared edits, ordering dependencies, canonical naming, and milestone boundaries so cross-cutting work lands once instead of across 10 overlapping service passes.

## 1. Status & Active Spec Index

| Plan File | Area | Phases | Milestone Split |
| --- | --- | ---: | --- |
| `spec/done/implementation-plan-shared-core-upgrade.md` | Shared core & Control Center | 5 | P1–P3 → M1; P4–P5 → M1/M2 |
| `spec/done/implementation-plan-local-automation-upgrade.md` | Local Automation | 5 | P1, P3 → M1; P2, P4–P5 → M2 |
| `spec/done/implementation-plan-local-browser-upgrade.md` | Local Browser | 6 | P1–P3 → M1; P4–P6 → M2 |
| `spec/done/implementation-plan-local-connector-upgrade-audit.md` | Local Connector | 5 | P1, P3 → M1; P2, P4–P5 → M2 |
| `spec/done/implementation-plan-local-db-upgrade.md` | Local DB | 6 | P1–P2, P4 → M1; P3, P5–P6 → M2 |
| `spec/done/implementation-plan-local-desktop-upgrade.md` | Local Desktop | 6 | P1–P3 → M1; P4–P6 → M2 |
| `spec/done/implementation-plan-local-download-upgrade.md` | Local Download | 6 | P1–P3 → M1; P4–P6 → M2 |
| `spec/done/implementation-plan-local-folder-upgrade.md` | Local Folder | 6 | P1–P3 → M1; P4–P6 → M2 |
| `spec/done/implementation-plan-local-ssh-upgrade.md` | Local SSH | 5 | P1, P3 (+ P2 `forwardFactory`) → M1; rest P2, P4–P5 → M2 |
| `spec/done/implementation-plan-local-terminal-upgrade.md` | Local Terminal | 6 | P1–P3 → M1; P4–P6 → M2 |

Prior completed plan archived to `spec/done/implementation-plan-quick-wins-and-mcp2-prep.md`.

## 2. Locked-In Cross-Plan Standards

### Security & Architecture Boundaries
- **Unified whitelisted-LAN dashboard policy** (documented in `spec/architecture.md`): allow loopback and explicitly allowlisted LAN hosts (`isTrustedLocal` / `_isTrustedLocalRequest`) across dashboard HTTP routes — including `browser/storage-states/{export,import}` (overrides `local-browser` Phase 1's planned tightening to `isSameMachineRequest`), `desktop/remote/*` (`devices`, `shares`, `logs`, `revoke`, `revoke-all`, `restart`, `launch`, `install-agent`, `uninstall-agent`), and `download/{install,update-helpers,pick-folder}` (updating `pick-folder` in `src/shared/dashboard-routes/download-routes.js` to match).
- **Preserved exceptions**:
  - `POST /oauth/introspect` requires `isSameMachineRequest(req)` (rejects proxy/tunnel forwarding headers even over loopback).
  - MCP App Inspector mutations (`browser_app_decide_approval`, `browser_app_set_read_only`) are rejected at the MCP layer and delegated to the dashboard HTTP UI.
- **Approval & TOCTOU contract**: introduce one small shared approval/read-only guard helper and a `scripts/check-invariants.mjs` rule flagging bare optional `if (ctx?.requestApproval)` before fixing the 8 services.
- **OAuth & ApprovalQueue (`shared-core` P1)**: fail closed (throw/reject) on invalid `grantOptions.maxUses` (`0`, negative, or non-integer); add `'referrer-policy': 'no-referrer'` and `X-Consent-Secret` header support (keeping existing param as fallback).
- **`download_throttle_set`**: confirmed `src/local-download/mdm-client.js` has no throttle/bandwidth IPC endpoint — keep the tool registered returning an explicit `UNSUPPORTED` `isError: true` error instead of fake `{ ok: true }`.
- **Monolith scope**: `src/shared/dashboard-server.js` route extraction (`shared-core` P2) is **in scope** for Wave 2. `src/shared/orchestrator.js` `DashboardController` extraction is **out of scope** (targeted P1/P2 fixes only).
- **Dependencies**: zero new runtime dependencies (implemented zero-dep pure-JS `src/local-browser/visual-diff.js` over raw `sharp` RGBA buffers + `xxhash-wasm` frame skip instead of adding `pixelmatch`).

### Canonical Shared UI, CSS & MCP App Conventions (Wave 3)
- **Screen-reader utility**: migrate `src/shared/service-dashboard-helpers.js:1679` to **`.visually-hidden`** (already defined at `src/shared/css/common.scss:837`; do **not** add an `.sr-only` alias).
- **MCP App row utility class**: **`.kv-list-row`** (unifies `.safety-row` / `.kv-list-row`).
- **Read-Only card data attrs**: **`data-ro-off-label`** / **`data-ro-off-class`** in `src/shared/client/service-dashboard-client.js` (unifies `data-normal-*` / `data-ro-off-*`).
- **MCP App touch & baseline sizing (`src/shared/mcp-app-base.css`)**: desktop `button.sm` `min-height: 28px`, `@media (pointer: coarse)` `44×44px` on `button`, `button.sm`, `input`, `select`, `.tab-btn`, and `@media (max-width: 640px)` `font-size: 16px` on form controls.
- **MCP App version source**: inject **once at build time from `package.json`** into `src/shared/mcp-app-shell.js` and remove hardcoded `'3.2.0'` across the 5 service `mcp-app/app.js` files (`browser`, `db`, `desktop`, `folder`, `terminal`).
- **`common.scss` cleanup**: include **both** 3-tier breakpoint consolidation (`640px / 1023px / 1439px`) **and** semantic hex-to-CSS-token promotion inside Wave 3.
- **Path note for `local-db` plan**: `src/shared/dashboard/common.scss` → `src/shared/css/common.scss`; `src/shared/mcp-app/mcp-app-base.css` → `src/shared/mcp-app-base.css`.

### Workflow & Delivery Policy
- **Milestone 1 (ship first)**: Waves 0–3 (housekeeping, shared + per-service security/stability, single shared UI/CSS/MCP App pass).
- **Milestone 2 (follow-up)**: Wave 4 (remaining P2/P4 feature upgrades, zero-dep `visual-diff.js` + `xxhash-wasm` frame skip, splitting the 5 monolithic test files, ratcheting `test:coverage:ci` from `75/75/75` → `80/80/80` for now per user direction).
- Land waves sequentially on `main` (or one branch per wave) using the next 5-digit commit prefix, running local `npm run ci` and polling all 4 GitHub Actions matrix jobs after each wave.

---

## 3. Ordered Execution Waves

### - [x] Wave 0 — Housekeeping & Green Baseline
- Archive `spec/implementation-plan-quick-wins-and-mcp2-prep.md` → `spec/done/`.
- Create this master execution doc (`spec/implementation-plan-master-upgrade.md`).
- Document unified whitelisted-LAN dashboard policy and exceptions in `spec/architecture.md`; update `spec/task.md`.
- Raise `MAX_ACTIVE_PLANS` in `scripts/check-invariants.mjs` (`4` → `12`) and extract `checkActivePlans()` with temp-fixture tests in `tests/shared/check-invariants.test.js`.
- Verify `npm run ci`, commit (`00564`), push to `origin main`, and confirm green CI.

### - [x] Wave 1 — Shared Core Security & Guard Primitives (Milestone 1)
- `shared-core` P1: `oauth-server.js` (`isSameMachineRequest` on `/oauth/introspect`, revoke rotation eviction, rate limiting, `referrer-policy: no-referrer`, `X-Consent-Secret`), `oauth-cimd.js` (64 KiB streaming cap, `signal`, `[::1]`), `approval-queue.js` (fail-closed `maxUses`, linear PEM scan, `filePath` redaction, SQL budget), `audit-store.js` (`disableFts: true` core statements), `orchestrator.js` (await `keyring.flush()` + `oauthServer.flush()` in `_performStop()`).
- Combined `src/shared/ssrf-guard.js:950-969`: abort/destroy unconsumed `res.body` in `pinnedFetchStream()` (`shared-core` + `connector`).
- Combined `src/shared/sql-guard.js:52-96, 170-180`: sticky `/y` dollar-quote lexer, gate dollar-quoting to `postgres`/`duckdb` only, and block MySQL `SLEEP`/`BENCHMARK` (`shared-core` + `db`).
- `src/shared/secret-guard.js:38-46`: dot/space-stripped Windows normalisation before `storageState` regex (`shared-core`) + direct `tests/security/secret-guard.test.js`.
- `src/shared/orchestrator.js:1294-1316`: extract shared `validateMountPathSafety` for `local-terminal`.
- `src/shared/archive-utils.js:813-979`: add `validateEntry` Secret Guard callback (`folder`) + `tests/shared/archive-utils.test.js` (`shared-core`).
- Add shared fail-closed approval/read-only guard helper + `scripts/check-invariants.mjs` rule flagging bare optional `if (ctx?.requestApproval)`.
- `src/shared/remote-exposure.js`: fail closed when caller locality flags are omitted, **paired in the same commit** with `buildContext()` caller propagation in `local-connector` and `local-folder`.

### - [x] Wave 2 — Dashboard Perf, Route Extraction & Cross-Service Security Sweep (Milestone 1)
- Small `dashboard-server.js` & `download-routes.js` updates first:
  - Keep `browser/storage-states/{export,import}` on `_isTrustedLocalRequest` (aligned with `spec/architecture.md`).
  - Align `download-routes.js:200-215` (`/api/download/pick-folder`) to `isTrustedLocal` (and rename misleading `isLoopback` variables/messages).
  - Cap `GET /api/folder/snapshots/diff` at `MAX_SNAPSHOT_DIFF_BYTES` (`256 KB`).
  - Test/verify `desktop/remote/*` trusted-LAN policy.
- `shared-core` P2: extract `terminal`, `audit`, `settings`, and `oauth` routes into `src/shared/dashboard-routes/`; migrate high-payload `GET`s to async `sendCompressedJson()`; replace custom CIDR helpers with `node:net` `BlockList`; dedup static-asset compression + `mtimeMs`/`size` cache invalidation; `createTtlCache()` replacements; centralise `package.json` version helper; `TelemetryTracker` `Int32Array` ring buffer (`p50Ms`/`p95Ms`/`p99Ms`); resumable `/api/events` (`Last-Event-ID`).
- Cross-service P1/reliability sweep (using the shared approval/read-only helper):
  - **`local-automation` P1 first** (unattended-write gate, `_isReadOnly()`, `file_watch` glob/event filter, true `trigger` attribution, `requireTimestamp` default, approval TOCTOU, remote visibility, DAG cycle checks, template parser, scheduler resilience) **before** `local-download` P2 enables `emitDownloadEvent()`.
  - **`local-ssh` P1 + P2 `forwardFactory`** (`ctx.requireApproval` + TOCTOU, root-delete bypass, `O_NOFOLLOW` sync dir, `ssh_read_batch` byte budget, credential fingerprint, `evictHost(id)` in `orchestrator.js`, `forwardFactory` tunnel backend) **before** remote DB tunnel checks.
  - `local-browser` P1 + P2 (`egress-proxy.js`, Inspector read-only boundary, `playwrightExtraArgs`, nested URL/secret redaction, constant-time token check, `_clientInitCache` scoping, upstream POST timeout, SSE guards, extension restart-loop fix, state-list size cap).
  - `local-connector` P1 (`undici` pinned WS + binary `maxBytes`, webhook visibility, `mcp-federation` exposure, `credential_delete` referential check, OAuth `profileId`, `O_NOFOLLOW` upload / atomic download, `batch_call` cap).
  - `local-db` P1 + P2 (SQLite & non-SQLite pinned transactions + `dryRun` rollback, cold pool dedup, SQLite timeout, Redis `SCAN` cursor, DuckDB streaming, `grantable` + `db:write` scope + fail-closed approval + TOCTOU, strict schemas).
  - `local-desktop` P1 + P2 (`desktop_click_text`, `allowWindowControl`, batch hotkey pre-flight, `abortAll` mutex, minimal env, `revokeAllShares`, default redaction, display cache memoisation, OCR/capture timeouts + `terminateOcrWorkers`, `hud-overlay` worker cleanup, `ui-tree.js` Win32/macOS fixes).
  - `local-download` P1 + P2 (`download_transcribe` allowlist/approval/abort, `download_schedule_set` + `download_throttle_set` explicit `UNSUPPORTED`, `download_add_batch` post-approval checks, `orchestrator.js` URL redaction + `statfs` fallback, `SHA256SUMS.txt` 512 KiB cap, GitHub release origin pinning, stale child `exit` race, `emitDownloadEvent()`, `recentThroughputKbps`).
  - `local-folder` P1 + P2 (`semantic_search` `allowedMounts`, Secret Guard on `archive_extract`/`git_diff_apply`/`snapshot_revert`, `git_*` `mount.readOnly` + TOCTOU, `O_NOFOLLOW` everywhere, async/worker zip + `tar -T -`, gzipped semantic index + awaited `stop()`, `batch_delete` doc alignment, snapshot compression).
  - `local-terminal` P1 + P2 (`terminal_delete_preset` + preset approval/cwd, worker-timeout regex search, `allowedShells` forwarding, canonical `BLOCKED_CALLER_ENV_KEYS`, credential redaction on `resources/read`/task-agent, `'powershell'` `-NoProfile -Command`, `strip:` + 256 KiB scrollback + UTF-8 truncation, `loadNodePty` caching, `killSession` cleanup, `deletePreset` persistence, supervisor `args`).

### - [x] Wave 3 — Single Consolidated Shared UI, CSS & MCP App Pass (Milestone 1)
- One coordinated edit across:
  - `src/shared/css/common.scss`: 3-tier breakpoints (`640px / 1023px / 1439px`), semantic hex → `:root` tokens, full `@media (pointer: coarse)` 44×44 px coverage (`.lmcp-tab-btn`, `.tool-toggle-item.pill`, `.inline-toggle`, `.lightbox-close`, `.section-rail-*`, `.lmcp-diff-close-btn`, `.chip-check`, `button.pill`, inputs, `.brand-h1-btn`, `.brand-menu-item`, `.footer-version-link`), mobile wrapping/widths (`.row-actions`, `.row-inline`, `.max-w-160`/`.row-form`, `.xterm-search`/`.xterm-container`, `<dialog class="lightbox">`).
  - `src/shared/mcp-app-base.css`: `:root` light defaults + contrast-safe dark fallbacks, desktop `button.sm` `min-height: 28px`, `@media (pointer: coarse)` 44×44 px, mobile `16px` input font-size, `.kv-list-row`, `overflow-x: clip`, `.title-wrap`/`.clip-bar` wrapping, `:focus-visible`.
  - `src/shared/service-dashboard-helpers.js`: migrate line 1679 to `.visually-hidden`, deterministic `id`/`for=` in `renderToolTogglesHtml()`, modal `<h3>`→`<h2>`, Service Status `aria-label`, sparkline `aria-hidden` fix, remove duplicate `lmcpRenderFallbackOrderList`.
  - `src/shared/client/service-dashboard-client.js`: `lmcpSyncReadOnlyCard(false)` using `data-ro-off-label`/`data-ro-off-class`, sparkline `aria-hidden` fix, `toggle-tool` `prevDisabled`, canonical `lmcpRenderFallbackOrderList`.
  - `src/shared/dashboard-shell-client.js`: `prefers-reduced-motion` guard on `scrollIntoView`, approval preview `aria-label`, hoist `select[data-toolset-profile-service]` handler out of all 9 services.
  - `src/shared/mcp-app-shell.js`: build-time version injection from `package.json`.
- Per-service `dashboard-view.js` & `mcp-app/` updates:
  - Replace hardcoded `'3.2.0'` in `browser`, `db`, `desktop`, `folder`, `terminal` MCP Apps.
  - `<nav class="tabs" role="tablist">` → `<div class="tabs" role="tablist">`, `<main>` landmarks, `aria-label` on tables + keyboard-scrollable `.table-wrap`, 2-step confirms (`desktop` `Revoke`, `terminal` `End`), `startAutoRefresh` (`browser`, `connector`, `download`, `terminal`), form `<form>` wrappers, duplicate-error/focus/label fixes, schedule status fix (`automation`).
- **Single build + verification**: run `npm run build && npm run build:check` (1 CSS bundle + 10 MCP App HTML bundles) and one consolidated Playwright + `axe-core` audit across Control Center and all 9 services (`375px / 768px / 1280px+`).

### - [x] Wave 4 — Milestone 2: Service Features, Test Refactors & 80/80/80 Gate
- Remaining P2/P4 feature upgrades across all 9 services (including zero-dep pure-JS `src/local-browser/visual-diff.js` over raw `sharp` RGBA buffers + `xxhash-wasm` frame skip in `local-browser` Phase 4.4, `state-recipe-tools` wiring, `local-db` `savedQueries` + `p-limit` schema diff + `papaparse` export, `local-folder` `archive_list` + DuckDB + `read_document` MD/OCR + `pdf_split` + `file_outline`, `local-ssh` sync download + SSH Agent + ProxyJump pooling + glob `Include`, `local-terminal` `terminal_signal` + fuzzy search + Live toolbar, `local-connector` YAML OpenAPI + `items.*.id` + pagination, `local-download` `croner` schedule + `download_verify_checksum`, `local-automation` `retryBackoffMs`/`forEach`/`onErrorStepId`, `local-desktop` `webp`/OCR/`deltaX`/`ui-tree`).
- Shared test hygiene: extract `buildTestZip` to `tests/helpers/`, migrate remaining raw `mkdtemp` → `createTempDir(prefix, t)`, remove fixed `setTimeout` sleeps and hardcoded ports, split the 5 monolithic test files (`browser-agent`, `browser-proxy`, `local-folder`, `connector-tools`, `download-tools`), and lift per-file coverage.
- Ratchet `package.json` `test:coverage:ci` from `75/75/75` → `80/80/80` (for now, per user direction), sync `README.md`, and verify local CI green (visual diff uses raw `sharp` RGBA buffers in offline sandbox).
