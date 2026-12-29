# Implementation Plan: Pre-Release Hardening, Test Restructuring & Dashboard UI Parity

## Objective
Address all actionable findings from the pre-release code, test-suite, and dashboard UI/UX audits in six sequential, locally tested and committed phases (without pushing to remote):

1. Backend security, reliability, and defence-in-depth hardening.
2. Dashboard UI/UX correctness (`prevDisabled` preservation, Idiomorph morph safety, shared client helpers, Browser `toolsetProfile` deduplication).
3. Dashboard cross-service parity (9-service telemetry sparklines, plain-English copy, `common.scss` selector deduplication).
4. Test-suite consolidation (eliminate chronological `phase*` naming sprawl and duplicate test helpers).
5. Behavioural test upgrades (replace brittle source-regex tests, reduce fixed sleeps, and expand route/UI behavioural coverage).
6. Full pre-release verification (`build:check`, `check:invariants`, `lint`, `format:check`, `typecheck`, `test:coverage:ci`).

---

## Phase 1 — Backend Security, Reliability & Defence-in-Depth Hardening

### Scope
1. **Route-local trust guards in `src/shared/dashboard-routes/download-routes.js`**:
   - Add explicit `if (!isTrustedLocal(req))` 403 guards at the top of mutating handlers (`POST /api/download/settings`, `POST /api/download/update-helpers`, `POST /api/download/restart`, `POST /api/download/pick-folder`) so they do not rely solely on the global `/api/*` guard.
2. **Loopback peer check on `X-Forwarded-Proto` in `src/shared/oauth-server.js`**:
   - In `POST /oauth/authorize/complete`, only trust `x-forwarded-proto` when `isLoopbackAddress(req.socket?.remoteAddress)` is true.
3. **Accurate error messages on trusted-LAN routes in `src/shared/dashboard-server.js`**:
   - Update `GET /metrics` and `POST /api/shutdown` 403 error strings to reflect `"same-machine loopback or allowlisted LAN IP"`.
4. **Tighten `Host` header validation in `src/shared/dashboard-server.js`**:
   - In `isAllowedDashboardHost(hostHeader, { lanEnabled, lanAllowlist })`, when `lanEnabled` is true and a non-empty `lanAllowlist` is configured, continue allowing loopback hosts and `os.hostname()`, and allow private/Tailscale IP literals when they match the configured allowlist or local host interfaces.
5. **Process-tree cleanup and deterministic locale for `tar` in `src/shared/archive-utils.js`**:
   - Set `LC_ALL: 'C'` in the `tar` subprocess environment for deterministic verbose output parsing across locales.
   - Use `killProcessTree(child.pid)` (with fallback to `child.kill()`) on timeout/abort during streaming `tar.gz` extraction.
6. **Redact `pwArgs` in `src/local-browser/playwright-manager.js`**:
   - Pass logged `pwArgs.join(' ')` strings through `redactInlineCredentials` before writing to logs.

### Verification
- Run targeted tests: `tests/shared/dashboard-routes.test.js`, `tests/shared/oauth-server.test.js`, `tests/shared/dashboard-server.test.js`, `tests/shared/lan-trusted-actions.test.js`, `tests/local-download/archive.test.js`, `tests/local-browser/playwright-manager.test.js`.
- Run `npm run lint && npm run typecheck`.

---

## Phase 2 — Dashboard UI/UX Correctness, Idiomorph Safety & Shared Helpers

### Scope
1. **Preserve `prevDisabled` in `finally` blocks**:
   - `src/local-terminal/dashboard-view.js`: capture `prevDisabled` on `set-term-approval` before disabling in-flight.
   - `src/local-download/dashboard-view.js`: capture `prevDisabled` on `set-dl-allowed-dirs` and `set-dl-min-free-mib`.
   - `src/local-folder/dashboard-view.js`: capture `prevDisabled` on `modeEl` and `modelEl` in the search-index handler.
2. **Idiomorph morph safety**:
   - Add `data-idiomorph-ignore` to `#sec-terminal-live` (or its live terminal output pane) in `src/local-terminal/dashboard-view.js` so background refreshes never clobber an active xterm canvas.
3. **Shared client helpers in `src/shared/service-dashboard-helpers.js`**:
   - Add `window.lmcpWithButtonLock(btn, asyncFn)` (captures `prevDisabled`, runs `asyncFn`, restores `prevDisabled` in `finally`) and `window.lmcpGetJson(url, opts)` (consistent JSON GET parsing + error formatting).
   - Replace raw POST `fetch()` calls in `src/local-browser/dashboard-view.js`, `src/local-automation/dashboard-view.js`, and `src/local-ssh/dashboard-view.js` with `window.lmcpPostJson`.
4. **Browser `toolsetProfile` placement & deduplication**:
   - Move `renderToolsetProfileControlHtml` in `src/local-browser/dashboard-view.js` into Browser's Security / Per-Tool Access section (with fallback if marker absent) and reuse `window.lmcpPostJson` with shared `WeakSet`-guarded change handling.

### Verification
- Run `tests/shared/dashboard-ui.test.js`, `tests/shared/dashboard-scripts-syntax.test.js`, `tests/shared/phase12-ui-and-mcp-apps.test.js`, `tests/local-terminal/terminal.test.js`, `tests/local-folder/local-folder.test.js`.

---

## Phase 3 — Dashboard Cross-Service Parity, Copy & SCSS Cleanup

### Scope
1. **9-service telemetry sparkline parity**:
   - Wire `renderTelemetrySparklineHtml(...)` into the 6 remaining service dashboards (`browser`, `folder`, `terminal`, `desktop`, `connector`, `ssh`) using each service's telemetry series so all 9 services render sparklines consistently.
2. **Plain-English copy cleanup**:
   - Map `state.inputBackend` in `src/local-desktop/dashboard-view.js` Security Posture to a plain-English label (e.g., `Windows native input`, `macOS CoreGraphics`, `Linux X11`).
   - Add a plain-English parenthetical hint alongside `Authorization Code + PKCE` in `src/local-connector/dashboard-view.js`.
3. **Deduplicate CSS selectors in `src/shared/css/common.scss`**:
   - Merge duplicate declarations for `&::-webkit-details-marker`, `.section-rail-dot`, `.sse-label-text`, and `.summary-left`.
   - Rebuild assets with `npm run build`.

### Verification
- Run `npm run build:check && npm run check:invariants && npm run lint && npm run format:check`.
- Run `tests/shared/dashboard-ui.test.js`, `tests/shared/unified-dashboard.test.js`, `tests/shared/dashboard-scripts-syntax.test.js`.

---

## Phase 4 — Test Suite Consolidation & Shared Helper Refactoring

### Scope
1. **Eliminate chronological `phase*` test filenames** by moving/renaming all 11 `phase*.test.js` files to descriptive domain-aligned filenames (preserving every test case):
   - `tests/local-folder/phase5-snapshot-archive-git.test.js` -> `tests/local-folder/snapshot-archive-git.test.js`
   - `tests/local-ssh/phase7-tunnels-and-fs.test.js` -> `tests/local-ssh/tunnels-and-fs.test.js`
   - `tests/local-automation/phase9-triggers-control-flow-authoring.test.js` -> `tests/local-automation/triggers-and-control-flow.test.js`
   - `tests/local-desktop/phase10-ui-tree-click-text.test.js` -> `tests/local-desktop/ui-tree.test.js`
   - `tests/shared/phase2-mcp-contracts.test.js` -> `tests/shared/mcp-contracts.test.js`
   - `tests/shared/phase3-auth-hardening.test.js` -> `tests/shared/auth-hardening.test.js`
   - `tests/shared/phase4-observability.test.js` -> `tests/shared/observability.test.js`
   - `tests/shared/phase6-browser-terminal-db.test.js` -> `tests/shared/state-presets-transactions.test.js`
   - `tests/shared/phase8-connector-download.test.js` -> `tests/local-connector/openapi-ws-and-events.test.js`
   - `tests/shared/phase11-startup-and-cli.test.js` -> `tests/shared/cli-headless.test.js`
   - `tests/shared/phase12-ui-and-mcp-apps.test.js` -> `tests/shared/dashboard-sparklines-and-profiles.test.js`
2. **Consolidate duplicated test helpers**:
   - Export `mkUrl` from `tests/helpers/test-utils.js` and reuse `createFakeChildProcess` in `tests/local-desktop/meshcentral-dashboard.test.js`, `tests/local-desktop/meshcentral-manager.test.js`, `tests/local-desktop/meshcentral.test.js`, and `tests/local-download/mdm-manager.test.js` where drop-in compatible.

### Verification
- Run `npm run check:invariants && npm run lint && npm run typecheck`.
- Run all moved/refactored test suites via `node --test`.

---

## Phase 5 — Behavioural Test Upgrades & Coverage Gap Closure

### Scope
1. **Rewrite brittle source-regex tests in `tests/shared/dashboard-wave6.test.js`**:
   - Replace `mcp-app-shell.js` source regex check with a behavioural test exercising `callTool()` / `extractToolError` error propagation.
   - Replace `collectAutoSavePatch` source regex check with a behavioural VM/DOM execution test verifying disabled non-checkbox inputs and empty number inputs are skipped.
   - Replace fixed `setTimeout(..., 20)` sleeps in the 8-service harness loop with deterministic microtask/condition waits (`waitFor`).
2. **Expand `tests/shared/dashboard-routes.test.js`**:
   - Add negative/malformed-body, 403 trust-guard, and error-propagation tests across `automation-routes.js`, `connector-routes.js`, `db-routes.js`, and `download-routes.js`.
3. **Add behavioural tests for Phase 2–3 UI additions**:
   - Test `window.lmcpWithButtonLock` (`prevDisabled` restoration on success and error), `window.lmcpInitSparklines` (SVG polyline fallback & empty-state a11y), and 9-service sparkline parity in `tests/shared/dashboard-sparklines-and-profiles.test.js`.

### Verification
- Run `node --test tests/shared/dashboard-wave6.test.js tests/shared/dashboard-routes.test.js tests/shared/dashboard-sparklines-and-profiles.test.js`.

---

## Phase 6 — Full Pre-Release Verification & Clean-Tree Audit

### Scope
- Run `npm run build:check`.
- Run `npm run check:invariants`.
- Run `npm run lint`.
- Run `npm run format:check`.
- Run `npm run typecheck`.
- Run `npm run test:coverage:ci` and verify 0 failures and >= 75/75/75 coverage gates.
- Confirm `git status` is clean and all phases are committed locally on `main` (without pushing to remote).
