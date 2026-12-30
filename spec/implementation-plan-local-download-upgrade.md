# Implementation Plan: Local Download Upgrade

## Executive Summary & Baseline

A 4-track read-only audit of Local Download (`src/local-download/**`, shared download dashboard routes/orchestrator/MCP App surfaces, and `tests/local-download/**`) at `v3.4.0` (`13a13d8`, `00563`) identified **4 high-severity security/correctness bugs** (broken `download_transcribe` folder allowlist + fail-open approval, no-op `download_schedule_set`/`download_throttle_set` stubs returning `{ ok: true }`, and unredacted download URLs on `/api/download/status` & SSR `/download`), **7 medium-severity reliability/security defects**, **4 high-severity UI/WCAG 2.2 AA defects**, **8 zero-new-dependency feature & performance upgrades**, and **mock-only / uncovered test gaps** (`buildPanelState` at 0%, streaming `maxBytes` installer branches uncovered, and `mdm-manager.test.js` taking 67% of suite runtime).

### Baseline Metrics (`v3.4.0`, `main` @ `00563`)

- **Test command**: `node --test --experimental-test-coverage --test-coverage-include='src/local-download/**' tests/local-download/*.test.js`
- **Test result**: 66 passed, 0 failed, 0 skipped, 0 cancelled, 0 todo across 18 suites in 12.80 s (`12,803.57 ms`; `mdm-manager.test.js` alone took `8,623.41 ms`, ~67%).
- **Opt-in integration test**: `tests/integration/local-download.test.js` (1 test, skipped unless `LOCAL_MCP_TEST_MDM=1`).
- **Aggregate Local Download coverage**: **92.42% lines / 77.40% branches / 78.33% functions**.
- **Per-file coverage baseline**:
  - `archive.js`: 100.00% L / 100.00% B / 100.00% F
  - `dashboard-view.js`: 100.00% L / 89.56% B / 100.00% F
  - `task-agent.js`: 96.26% L / 85.25% B / 75.00% F
  - `policy.js`: 95.21% L / 89.10% B / 95.24% F
  - `tools.js`: 91.93% L / **70.86% B** / 84.93% F
  - `mdm-client.js`: 91.27% L / **75.39% B** / 85.94% F
  - `mdm-installer.js`: 90.00% L / **69.33% B** / **60.87% F**
  - `mdm-manager.js`: 86.99% L / **68.54% B** / **67.19% F**
  - `service.js`: **84.71% L** / 79.82% B / **70.00% F** (`buildPanelState` 0%)

### Deduplicated Finding Summary

| Track | High | Medium | Low | Highlights |
| --- | ---: | ---: | ---: | --- |
| A: Code, Security, Reliability & Perf | 4 | 7 | 3 | `download_transcribe` ignores `defaultDownloadDir`/`allowedDownloadDirs` (`ctx.getSettings` undefined), skips approval when queue absent, calls non-existent `ctx.isReadOnly`, & lacks `AbortSignal`; `download_schedule_set`/`download_throttle_set` are no-op stubs returning `{ ok: true }`; raw unredacted URLs in `/api/download/status` & SSR `/download`; `download_add_batch` misses post-approval `allowTorrents`/`minFreeDiskBytes`; `addDownloadFromDashboard` swallows IPC errors; misleading `isLoopback` on `/install` & `/update-helpers`; stale child `exit` clobbers `MdmManager` state; unbounded `SHA256SUMS.txt` read |
| B: Test Suite Audit | 3 | 6 | 4 | Mock-only security test in `download-dashboard.test.js`, uncovered `streamResponseToFileWithSha256` `maxBytes`/error/fallback branches, `service.js:buildPanelState` 0% covered, 8.36 s flaky crash-backoff test, `setTimeout` timing races, weak 8-outcome inner-loop assertions, stale 19-vs-26 tool titles & duplicate harness, ~20 raw `mkdtemp` calls |
| C: UI/UX, Accessibility & Mobile | 4 | 8 | 4 | Missing `.sr-only` in `common.scss`, missing `@media (pointer: coarse)` 44×44 px rules in `mcp-app-base.css`, inline light-mode border style & unlabeled queue `<table>` in MCP App, missing MCP App auto-refresh, `.dl-add-bar` not a `<form>` (Enter doesn't submit), unconditional `btn.disabled = false` in `finally`, `aria-hidden="true"` hiding `"No data yet"` in sparklines, `Pause All` vs `Stop Queue` label mismatch |
| D: Feature & OSS Discovery | — | — | — | 8 ranked **zero-new-dep** improvements: wire/honestly handle `download_schedule_set` (`croner`) & `download_throttle_set`, fix `download_transcribe`, wire dead `emitDownloadEvent()` to internal event bus, add streaming `download_verify_checksum` (`node:crypto`), populate `recentThroughputKbps` sparkline ring buffer, MCP App live polling/ETA/error/Retry Failed, `download_add_batch` per-item `name`/`checksum` + ID resolution, `cliAvailable` in `download_status` |

---

## Assumptions & Resolved Defaults

### Signed-Off Architectural Decisions (No Open Blockers)

1. **No-op stub tools `download_schedule_set` & `download_throttle_set` (`1a` — Signed Off)**: Wire `download_schedule_set` to persisted `settings-store.js` windows enforced via already-installed `croner` (`^11.2.0`) calling `ipc.queueControl('start_queue' | 'stop_queue')`, and wire `download_throttle_set` to MDM IPC if upstream supports it — otherwise return an explicit `UNSUPPORTED` error (or hide/disable it) rather than returning `{ ok: true }`.
2. **Trusted-LAN boundary on `/api/download/install` & `/api/download/update-helpers` (`2b` — Signed Off)**: Permit allowlisted LAN hosts (`isTrustedLocal(req)`) to trigger `/install` and `/update-helpers`, updating the misleading `isLoopback` variable name and 403 error message to accurately reflect trusted-LAN enforcement (while keeping `/api/download/pick-folder` same-machine loopback-only).
3. **SSRF / DNS-rebinding boundary on sidecar downloads (`3a` — Signed Off)**: Keep Node `pinnedProbe` pre-validation + `ApprovalQueue` for untrusted origins, harden `download_add_batch` post-approval checks and `resolveReleaseVersion` GitHub origin pinning, and document the inherent external-binary TOCTOU boundary clearly in `docs/` and security specs.

### Resolved Defaults

- **Zero new dependencies**: All 8 Phase 4 feature and performance upgrades reuse Node.js built-ins (`node:crypto`, `node:fs`, `node:child_process`) and already-installed `package.json` dependencies (`croner`, `zod`). `MDM_ARIA2=off` and `MDM_REMOTE=off` remain enforced by default.
- **Scope**: `src/local-download/**`, `tests/local-download/**`, `tests/integration/local-download.test.js`, plus strictly minimal shared files directly implicated (`src/shared/dashboard-routes/download-routes.js`, `src/shared/orchestrator.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, `src/shared/service-dashboard-helpers.js`, `src/shared/client/service-dashboard-client.js`).
- **Backwards compatibility**: Keep existing tool names and core JSON shapes intact; `download_verify_checksum`, `download_add_batch` object entries, `recentThroughputKbps`, and `cliAvailable` are strictly additive.
- **Coverage bar**: Lift `src/local-download/**` aggregate coverage from `92.42% L / 77.40% B / 78.33% F` to `>= 94% L / >= 84% B / >= 85% F`, bringing `service.js` above `92% L` and `mdm-installer.js`/`mdm-manager.js` above `78% B`.

---

## Ordered Atomic Phases

### - [ ] Phase 1: Security, Approval, Redaction & Allowlist Hardening

**Goal**: Fix all 4 high-severity security/correctness bugs (`download_transcribe`, stub tools, unredacted dashboard URLs), post-approval batch/disk re-checks, and installer/route trust boundaries.

**Files & Exact Changes**:
- `src/local-download/tools.js`:
  - L1972–2030 (`download_transcribe`): Replace `ctx.getSettings?.() ?? {}` with `deps.getSettings()` + `pathOpts()` (drop unnecessary `await` on sync `resolveAllowedDownloadFile`); replace non-existent `ctx.isReadOnly?.()` with `ctx?.getSecurity?.().readOnly || deps.getSettings().readOnly` (before and after approval); fail closed if `!ctx?.requestApproval`; pass structured `{ filePath: resolvedFile, binary, format }` to `ctx.requestApproval()`; add `.strict()` `zodSchema`; pass `signal: ctx?.signal` to `execFileAsync` (or spawn via `processRegistry` + `killProcessTree`).
  - L1916–1971 (`download_schedule_set`, `download_throttle_set`): Fix `ctx.isReadOnly?.()` → `ctx?.getSecurity?.().readOnly`, pass structured object to `ctx.requestApproval()`, add `.strict()` `zodSchema`, and resolve stub implementation per Decision 1.
  - L1120–1137 (`download_add_batch`): Re-check `liveSettings.allowTorrents` (when `hasMagnet`) and `checkMinFreeDisk(free, liveSettings)` immediately after approval before calling `ipc.add()`.
- `src/shared/orchestrator.js`:
  - L2355 (`getDownloadDashboardState`): Redact `d.url` via `sanitizeUrlForAudit()` whenever `s.services.download.redactUrlsInAudit !== false` (fixes leak in `/api/download/status` and SSR `/download`).
  - L2678–2687 (`addDownloadFromDashboard`): Do not swallow IPC errors during `minFreeDiskBytes` check; fall back to `fs.statfs(dirCheck.dir)` (matching `download_video` at `tools.js:1464-1471`) or fail closed with `502`/`503` when `minFreeDiskBytes > 0`.
- `src/shared/dashboard-routes/download-routes.js` (`:117, 162`):
  - Permit allowlisted LAN hosts (`isTrustedLocal(req)`) on `/api/download/install` and `/api/download/update-helpers`, renaming the misleading `isLoopback` flag and updating the 403 message to match trusted-LAN semantics (Decision `2b`).
- `src/local-download/mdm-installer.js`:
  - L406–419 (`resolveReleaseVersion`): Verify `finalUrl.startsWith(\`https://github.com/${MDM_REPO}/releases/tag/\`)` before extracting the version tag.
  - L539–542: Stream/read `SHA256SUMS.txt` with a hard 512 KiB byte cap instead of buffering full `await sumsRes.text()` before checking size.

**Acceptance Criteria**:
- `download_transcribe` respects configured `defaultDownloadDir`/`allowedDownloadDirs`, fails closed without `requestApproval`, checks Read-Only before & after approval, and aborts `whisper` on `ctx.signal`.
- Neither `download_schedule_set` nor `download_throttle_set` returns fake `{ ok: true }` without real enforcement.
- `/api/download/status` and SSR `/download` redact signed URL query strings/tokens when `redactUrlsInAudit !== false`.
- `download_add_batch` re-checks `allowTorrents` and `minFreeDiskBytes` post-approval; `SHA256SUMS.txt` aborts above 512 KiB without unbounded buffering.

**Verification Commands**:
```bash
node --test tests/local-download/download-tools.test.js tests/local-download/download-dashboard.test.js tests/local-download/mdm-installer.test.js
npm run check:invariants
```

---

### - [ ] Phase 2: Lifecycle Reliability, Performance & Internal Event Bus Fixes

**Goal**: Fix stale child `exit` races, timer leaks, log array churn, dead event-bus wiring, and stale tool-count/diagnostic metadata.

**Files & Exact Changes**:
- `src/local-download/mdm-manager.js`:
  - L231–235 (`delayMs`): Call `t.unref?.()` on `setTimeout` (matching its JSDoc at L226) so shutdown polling never holds the event loop open.
  - L478–496 (`_appendLog`): Trim `this._logs` once after the per-line loop instead of splicing on every line.
  - L837–860 (`child.on('exit')`): Capture `const isCurrentChild = this._child === child;` before clearing `this._child`, and return early (`if (!isCurrentChild) return;`) before calling `_setState` or `_scheduleCrashRecovery` so superseded child exits cannot clobber lifecycle state.
- `src/local-download/tools.js` (`:14-23, 393-401, 1533-1538`):
  - Wire the currently dead `emitDownloadEvent()` helper inside `waitForDownloads()` (deduplicated per ID/run on `'Complete'`/`'Error'`) and on completion/error in `download_video` so `src/shared/internal-event-bus.js` consumers receive `download_complete` and `download_failed` events.
- `src/local-download/service.js` (`:6, 80-87, 319-325`) & `src/local-download/tools.js` (`:3, 188`):
  - Track a bounded ring buffer (last 24–30 samples) of `Math.round(speed / 1024)` whenever `ipc.list()` is polled and expose `recentThroughputKbps` from `getTelemetry()` (feeding the existing sparkline at `dashboard-view.js:778`).
  - Surface `cliAvailable: Boolean(snap?.cliBin)` (and `aria2Disabled: true` / `downloadDirValid`) in `download_status`.
  - Update stale header comments (`18`/`19 v1 MCP tools` → actual 26+ tools).

**Acceptance Criteria**:
- Delayed `exit` from a superseded MDM child process does not flip a newly spawned process's state or trigger crash recovery.
- `emitDownloadEvent()` emits `download_complete` and `download_failed` on the internal event bus.
- `getTelemetry().recentThroughputKbps` populates the dashboard throughput sparkline with multi-sample history.

**Verification Commands**:
```bash
node --test tests/local-download/mdm-manager.test.js tests/local-download/download-tools.test.js
```

---

### - [ ] Phase 3: Shared Dashboard UI, WCAG 2.2 AA & Mobile Polish

**Goal**: Fix all 4 high-severity accessibility/touch-target defects, add Enter-to-submit and safe `finally` button restoration on `/download`, unify duplicate queue labels, and upgrade MCP App queue UX.

**Files & Exact Changes**:
- `src/shared/css/common.scss` (recompile CSS) & `src/shared/mcp-app-base.css` (`:139-180`):
  - Add standard `.sr-only` visually-hidden class to `common.scss` so `#toolset-profile-status-download` never leaks visibly inline next to `<select>`.
  - Add `@media (pointer: coarse)` enforcing `min-height: 44px; min-width: 44px;` on `button`, `button.sm`, `.tab-btn`, and `min-height: 44px;` on inputs/selects in `mcp-app-base.css`, plus `.kv-list-row` utility class using `var(--color-border-primary)`.
  - Ensure `.row-inline` wraps cleanly (`flex-wrap: wrap` / `min-width: 0; flex: 1`) at `<=640px`.
- `src/shared/service-dashboard-helpers.js` (`:1703-1705`) & `src/shared/client/service-dashboard-client.js` (`:1830-1834`):
  - Do not set `aria-hidden="true"` on sparkline containers when rendering `"No data yet"` empty-state text.
- `src/local-download/dashboard-view.js`:
  - L737–756, L803: Unify `Pause All` / `Stop Queue` label for the identical `stop_queue` action and deduplicate/clarify the second `Repair` button.
  - L786–794: Wrap `.dl-add-bar` in a `<form>` that intercepts `submit` so pressing `Enter` in `#dl-add-url` or `#dl-add-name` triggers `add-download`, with accessible labels/hints.
  - L808: Use `renderTableWrapHtml()` consistently and add `role="status" aria-live="polite"` on empty-state rows.
  - L1030: Replace `role="log" aria-live="off"` on `#dl-logs-box` with `role="region" aria-label="Plugin logs"` (avoiding contradictory ARIA semantics).
  - L1326–1361: Capture `const prevDisabled = btn.disabled;` (or re-evaluate `dlMeta` state) in `finally` instead of unconditionally setting `btn.disabled = false`.
  - L70–80 vs L249–290: Consolidate duplicated SSR/client row-rendering/icon helpers where practical.
- `src/local-download/mcp-app/app.js` (`:100-273`) & `src/local-download/mcp-app/template.html` (`:31-75`):
  - L211: Pass `{ 'aria-label': 'Download jobs queue' }` to the queue `<table>` and apply `overflow-wrap: anywhere` on long filename/URL cells (`:194-206`).
  - L248–257: Replace inline light-mode border style with `.kv-list-row`.
  - L100–209, L262–273: Wire `startAutoRefresh(() => refreshState(), 2_500)` (gated on active transfers, stopped on `onClose`/`pagehide`), display `d.error` inline, show `done / size` + ETA (`left / speed`), and add a `Retry Failed` button wired to `download_retry_failed`.

**Acceptance Criteria**:
- Zero visible `.sr-only` text leaks on `/download`.
- All MCP App buttons/tabs/inputs meet `44×44px` under `@media (pointer: coarse)` and queue table has `aria-label="Download jobs queue"`.
- Pressing `Enter` in `#dl-add-url` or `#dl-add-name` submits the download; in-flight actions never re-enable Read-Only-disabled buttons in `finally`.
- MCP App live-refreshes active transfers automatically and surfaces errors, progress totals, ETA, and `Retry Failed`.

**Verification Commands**:
```bash
npm run build:css
npm run build:check
node --test tests/local-download/download-dashboard.test.js tests/shared/mcp-app-panels.test.js tests/shared/dashboard-ui.test.js
```

---

### - [ ] Phase 4: Zero-New-Dep High-Impact Local Download Features

**Goal**: Add streaming checksum verification, upgrade `download_add_batch` with per-item metadata and ID resolution, and complete any remaining signed-off schedule/throttle wiring using only built-in Node APIs and installed `croner`/`zod`.

**Files & Exact Changes**:
- **4.1 Add `download_verify_checksum` tool** (`S` / `Med–High`, 0 new deps — `node:crypto` + `node:fs`):
  - `src/local-download/tools.js`: Register read-only `download_verify_checksum` accepting `{ id }` or `{ filePath }`, `algorithm: 'sha256' | 'sha512' | 'md5'`, and optional `expected` hex digest; confine paths via `resolveAllowedDownloadFile()`, stream with `createReadStream` + `createHash`, compare using `crypto.timingSafeEqual`, and optionally accept `expected_checksum` in `download_and_wait` for automatic post-download verification.
- **4.2 Upgrade `download_add_batch`** (`S` / `Med`, 0 new deps):
  - `src/local-download/tools.js:1022-1029, 1146-1170`: Allow `urls` items to be either `string` (backwards-compatible) or `{ url, name?, checksum? }`, validate `name` via `validateDownloadFilename()`, forward `checksum` to `ipc.add()`, and run one post-batch `ipc.list()` diff against `listBefore.downloads` to resolve any missing `id`s by normalized URL match.
- **4.3 Complete `download_schedule_set` `croner` enforcement** (Decision `1a`, `M` / `High`, 0 new deps — `croner ^11.2.0`):
  - `src/local-download/service.js` & `src/shared/settings-store.js`: Persist schedule windows and run `croner` jobs calling `ipc.queueControl('start_queue' | 'stop_queue')`, tearing down jobs cleanly on `stop()`.

**Acceptance Criteria**:
- `download_verify_checksum` computes and verifies SHA-256/SHA-512/MD5 streams for files inside allowed download dirs with constant-time comparison.
- `download_add_batch` accepts both string URLs and `{ url, name?, checksum? }` objects and populates resolved IDs so callers can chain `download_wait_for`.
- Scheduled download windows persist across restarts and invoke `start_queue`/`stop_queue` via `croner` (Decision `1a`).

**Verification Commands**:
```bash
node --test tests/local-download/download-tools.test.js
npm run check:invariants
```

---

### - [ ] Phase 5: Test Suite Hardening, Flakiness Removal & Coverage Gaps

**Goal**: Replace the mock-only dashboard security test with real route/controller integration, cover `buildPanelState` and installer streaming edge cases, cut the 8.36 s crash-backoff test to `< 100 ms`, strengthen weak assertions, and migrate all raw `mkdtemp` calls.

**Files & Exact Changes**:
- `tests/local-download/download-dashboard.test.js`:
  - L171–312: Wire HTTP requests to real download route handler + controller (mocking only `mdmManager`/`ipcClient`), send both loopback and non-loopback requests, and exercise `/api/download/install`, `/api/download/update-helpers`, `/api/download/pick-folder`, and URL redaction on `/api/download/status` & SSR `/download`.
  - L361–440, L533: Test `addDownloadFromDashboard` via `POST /api/download/add` instead of private `orchestrator.dashboard._controller`, and use public tray status accessor.
- `tests/local-download/mdm-installer.test.js`:
  - Cover `streamResponseToFileWithSha256` (`:443-487`) with mock `ReadableStream` exceeding `maxBytes`, mid-stream chunk error (asserting temp cleanup), `arrayBuffer()` fallback, `tar.gz` extraction, `SHA256SUMS.txt` 512 KiB cap, and `resolveReleaseVersion` origin pinning.
  - Delete redundant trailing weak suite (`:680-714`).
- `tests/local-download/download-tools.test.js`:
  - Cover `service.js:buildPanelState` (`:123-173`) via `download_open_panel` / `download_app_get_state` (signed URL redaction ON/OFF, IPC error fallback to `downloads: []`, `dashboardUrl` fallback).
  - L1508–1532: Strengthen inner tool-loop test to assert exact `res.toolCalls` outcomes (`tool`, `ok`, error substrings) and `requestApproval` invocations for all 8 cases.
  - Add direct tests for `download_transcribe` (allowlist, Read-Only before/after, fail-closed approval, `AbortSignal`), `download_verify_checksum`, `download_add_batch` metadata/ID resolution + post-approval checks, `emitDownloadEvent()`, and `download_schedule_set`/`download_throttle_set`.
  - L37, L297: Fix stale `19 tools` titles/JSDoc, consolidate duplicate `makeHarness` (`:46, 1553`), and split merged monolith into cohesive domain files.
  - L1859: Replace fixed `setTimeout` abort race with deterministic hook inside `ipc.add()`.
- `tests/local-download/mdm-manager.test.js`:
  - L349–417: Inject controllable timer/sleep + promise gates into crash-backoff test (cutting `8.36 s` → `< 100 ms`), remove `setTimeout(5/10/20)` races (`:150-210, 312-318, 379-404`), and add stale child `exit` regression test.
  - L419–488: Delete redundant `mdm-installer` checks and strengthen `buildMdmSpawnEnv` test to assert `'SECRET_KEY' in env === false`, `MDM_REMOTE === 'off'`, and `MDM_ARIA2 === 'off'`.
- `tests/local-download/mdm-client.test.js` & shared test helpers:
  - Remove suite-shared `tmpDir` (`:53-63`) in favour of per-test `createTempDir(prefix, t)`; route private-method tests (`:446, 515, 527-537`) through public `list()`, `videoInfo()`, `torrentInfo()`.
  - Extract shared `buildTestZip` helper to `tests/helpers/` (eliminating duplication between `download-tools.test.js:512-544` and `mdm-installer.test.js:47-115`).
  - Migrate all ~20 raw `mkdtemp` calls across all 5 `tests/local-download/*.test.js` files and `tests/integration/local-download.test.js:23` to `createTempDir(prefix, t)`.

**Acceptance Criteria**:
- Zero raw `mkdtemp` calls and zero wall-clock `setTimeout` races in `tests/local-download/`.
- `src/local-download/**` aggregate coverage reaches `>= 94% L / >= 84% B / >= 85% F`, with `service.js` `>= 92% L`.
- Total `tests/local-download/` runtime drops below `4 s`.

**Verification Commands**:
```bash
node --test --experimental-test-coverage --test-coverage-include='src/local-download/**' tests/local-download/*.test.js
```

---

### - [ ] Phase 6: Documentation, Live-Browser Visual/a11y Audit & Full Verification Sweep

**Goal**: Verify live rendered `/download` dashboard and MCP App panel at 375 px, 768 px, and 1280 px+, sync docs/specs, and confirm full repo CI parity.

**Files & Checks**:
- **Live-Browser Visual & WCAG 2.2 AA Verification** (Playwright + `axe-core` at `375×812`, `768×1024`, `1280×720`):
  - Verify zero horizontal page overflow on `/download`, clean `.dl-add-bar` stacking at `<=820px`, `.row-inline` wrapping at 375 px, `.table-wrap` scroll affordance, and `lmcpConfirm` focus trap/return on `Delete Downloaded File`.
  - Verify `src/local-download/mcp-app/panel.html` in light/dark host themes at ~375 px with long URLs/filenames, arrow-key/Home/End tab switching, and `>= 44×44px` coarse-pointer targets.
- **Documentation & Spec Sync**:
  - Update `docs/` and `spec/` for `download_verify_checksum`, `download_schedule_set`/`download_throttle_set` status, `download_transcribe` allowlist/approval rules, sidecar SSRF/TOCTOU boundary (Decision `3a`), and `download_complete`/`download_failed` internal events.
- **Full Repo Verification Sweep**:
  - Run linter, Prettier check, build/bundle parity check, invariants check, and full test + coverage suite.

**Acceptance Criteria**:
- Zero `axe-core` critical/serious issues and zero horizontal overflow at `375×812`, `768×1024`, and `1280×720`.
- `npm run check`, `npm run build:check`, `npm run check:invariants`, and `npm test` pass with zero failures and global coverage above `75/75/75`.

**Verification Commands**:
```bash
npm run check
npm run build:check
npm run check:invariants
npm test
```

---

## Rollback & Risk Notes

| Phase | Primary Risk | Mitigation & Rollback |
| --- | --- | --- |
| Phase 1 | Fixing `download_transcribe` allowlist/approval and removing/gating stub tools changes behaviour for callers that previously relied on silent `~/Downloads` fallback or fake `{ ok: true }`. | Clear error messages naming configured `allowedDownloadDirs` or unsupported throttle state; verify `tests/shared/` contracts. Rollback: `git revert` Phase 1 cleanly. |
| Phase 2 | Emitting `download_complete`/`download_failed` on the internal event bus activates any dormant automation triggers listening for those events. | Deduplicate per download ID/run so retries or polling never fire duplicate events. Rollback: single-commit revert. |
| Phase 3 | Adding `.sr-only` in `common.scss` and coarse-pointer rules in `mcp-app-base.css` affects sibling dashboards/panels. | Run `npm run build:check` + `tests/shared/` and visually inspect sibling panels in Phase 6. Rollback: revert SCSS/CSS + view commit together. |
| Phase 4 | Adding `download_verify_checksum` adds 1 read-only MCP tool; `croner` schedule persistence adds a new field in `settings-store.js`. | Gate cleanly under toolset profiles and make the new settings field optional with safe defaults. Rollback: revert Phase 4 commit. |
| Phase 5 | Splitting `download-tools.test.js` could break scripts referencing the filename directly. | Grep `package.json` and `.github/workflows/` before splitting; keep all files under `tests/local-download/*.test.js`. |
| Phase 6 | Live-browser Playwright/axe audit requires a local Chromium binary and running loopback server. | Run via existing local Playwright binary; document any environment-specific skips clearly. |
