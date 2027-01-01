# Implementation Plan: Security, Reliability, Dashboard Parity & Test Suite Hardening

Comprehensive remediation plan addressing all findings from the `v4.0.0` (`cae9959`) code, security, reliability, connectivity, dashboard UI/UX, and test suite audit.

## Phases Overview

| Phase | Focus | Finding IDs |
| :--- | :--- | :--- |
| **Phase 1** | P1 Security Fixes & P1 Coverage (`local-agents`, headless CDP) | `CODE-01`–`CODE-05`, `CODE-09`, `TEST-01`, `TEST-02` |
| **Phase 2** | Dashboard UI/UX, Accessibility, Parity & Shared Reuse | `UI-01`–`UI-12` |
| **Phase 3** | P2 & P3 Code Security, Reliability & Connectivity Hardening | `CODE-06`–`CODE-08`, `CODE-10`–`CODE-15` |
| **Phase 4** | Test Suite Hardening, Restructuring & Full CI Verification | `TEST-03`–`TEST-14` |

## Phase 1: P1 Security Fixes & P1 Test Coverage

### Scope
1. **`CODE-01` — Headless CDP URL/SSRF/domain policy guard (`src/local-browser/browser-agent.js`, `src/local-browser/playwright-manager.js`)**
   - Validate `url` against effective browser policy (`http:`/`https:` only, domain allow/deny rules, and `ssrf-guard` check) before calling `_executeHeadlessCdpExtract` in `browser-agent.js`.
   - Reject non-`http:`/`https:` schemes inside `executeHeadlessCdpExtract` as defence-in-depth.
2. **`CODE-02` — Require explicit `mount` or `worktree_id` in `agent_run` (`src/local-agents/tools.js`)**
   - Remove the `process.cwd()` fallback and throw an explicit validation error when neither `mount` nor `worktree_id` is supplied.
3. **`CODE-03` — CLI flag injection guard in agent adapters (`src/local-agents/adapters/claude-code.js`, `src/local-agents/adapters/codex.js`)**
   - Insert `'--'` option terminator immediately before positional `prompt` in both adapters.
   - Pass `--append-system-prompt=${profile.instructions}` as a single `--flag=value` argument in `claude-code.js`.
4. **`CODE-04` — Include redacted `prompt` preview in `agent_run` approval (`src/local-agents/tools.js`)**
   - Scrub `args.prompt` with `redactAgentOutput(..., deps.getActiveTokens())`, include `prompt_preview` (capped at 2,000 chars) in `summary`, and pass redacted `preview` (capped at 16 KB) to `requireApprovalAndRevalidate`.
5. **`CODE-05` — Confine `unix://` / `ws+unix://` endpoints in `validateHeadlessCdpEndpoint` (`src/local-browser/playwright-manager.js`)**
   - Verify resolved `fs.realpathSync` resides inside an allowlisted parent directory (`os.tmpdir()` or configured `dataDir/cdp`) and `stat.isSocket()` is true, rejecting arbitrary system sockets (e.g. `/var/run/docker.sock`).
6. **`CODE-09` — Fail-fast pending CDP commands on WebSocket `close`/`error` (`src/local-browser/playwright-manager.js`)**
   - Guard `sendCmd` against `ws.readyState !== WebSocket.OPEN` and attach `close`/`error` handlers calling a shared `failAllPending(err)` helper that clears all command timers immediately.
7. **`TEST-01` — `local-agents` unit & integration coverage (`tests/local-agents/`)**
   - Add `tests/local-agents/adapters.test.js` covering `claude-code.js` and `codex.js` argv construction, `--` separator, and output parsing.
   - Add `tests/local-agents/daemon.test.js` covering `buildAdapterEnv`, timeouts, eviction, and cancellation.
   - Expand `tests/local-agents/agents-service.test.js` to test `agent_cancel`, missing `mount`/`worktree_id` rejection, approval `prompt_preview`, and bump fixture version to `'4.0.0'`.
8. **`TEST-02` — `executeHeadlessCdpExtract` loopback mock CDP tests (`tests/local-browser/playwright-manager.test.js`)**
   - Add ephemeral loopback HTTP + WebSocket CDP mock server tests covering happy-path extraction, non-`http(s):` rejection, non-loopback `webSocketDebuggerUrl` rejection, HTTP non-200 `/json/new`, malformed frames, `Runtime.evaluate` exceptions, and WebSocket close fail-fast.

### Phase 1 Verification
- Run `tests/local-agents/*.test.js`, `tests/local-browser/playwright-manager.test.js`, and `tests/local-browser/browser-agent.test.js` (plus `npm run lint` and `npm run typecheck`).
- Commit locally with sequential prefix `00613`.

## Phase 2: Dashboard UI/UX, Accessibility, Parity & Component Reuse

### Scope
1. **`UI-01` — Wire `POST /api/agents/settings` & `#agents-allow-mount-profiles` (`src/shared/dashboard-routes/service-routes.js`, `src/shared/api-docs-catalog.js`, `src/local-agents/dashboard-view.js`, `src/shared/orchestrator*.js`)**
   - Register `POST /api/agents/settings` in `service-routes.js`, wire it to update `agents` settings (`readOnly`, `allowMountProfiles`, `disabledTools`, `toolsetProfile`, etc.) via `controller`, and document it in `src/shared/api-docs-catalog.js`.
   - Add `data-autosave-key="allowMountProfiles"` (and `disabled` when `effectiveReadOnly`) to `#agents-allow-mount-profiles`.
2. **`UI-02` — Add `onClose` teardown in `local-browser/mcp-app/app.js` & `pagehide` fallback (`src/local-browser/mcp-app/app.js`, `src/shared/mcp-app-shell.js`)**
   - Register `onClose` in `local-browser/mcp-app/app.js` to stop `autoRefreshHandle`.
   - Add `pagehide` cleanup fallback in `startAutoRefresh` inside `src/shared/mcp-app-shell.js`.
3. **`UI-03` — Bring `local-agents/dashboard-view.js` to full dashboard parity**
   - Rename `sec-agents-overview` → `sec-overview`.
   - Render `renderTelemetrySparklineHtml(...)` directly after `renderTelemetrySection(...)`.
   - Pass `globalReadOnly: Boolean(state.globalReadOnly)` to `renderToolTogglesHtml(...)`.
   - Render `started_at` via `renderLocalTimestampAttrs()`.
4. **`UI-04` — Remove unhardened HTML fallback in `src/shared/dashboard-routes/oauth-routes.js`**
   - Always send HTML responses via `sendDashboardHtml` (or include shared CSP/security headers) so CSP/security headers are never dropped.
5. **`UI-05` — Fix unconditional `cb.disabled = false` in `src/shared/client/browser-dashboard-client.js`**
   - Re-check live read-only state (`state?.settings?.readOnlyMode || state?.settings?.services?.browser?.readOnly`) in `finally` before re-enabling child tool checkboxes.
6. **`UI-06` — Localise raw timestamps across service views**
   - Audit and migrate raw timestamp cells in `terminal`, `download`, `connector`, `db`, `ssh`, `agents`, and `browser` views to `renderLocalTimestampAttrs()`.
7. **`UI-07` — Verify and enforce 100% tool category coverage in `renderToolTogglesHtml`**
   - Verify actual registered tool categories for `connector` and `terminal` (and all other services), fix any omitted categories, and add a unit test asserting every service's `dashboard-view.js` covers 100% of its registered tool categories.
8. **`UI-08` — Add `role="status" aria-live="polite"` to dynamic empty-state/status banners**
   - Add `role="status" aria-live="polite"` to dynamic status/empty-state containers across service dashboard views.
9. **`UI-09`, `UI-10`, `UI-11`, `UI-12` — CSS consolidation, cleanup & catalog parity**
   - Consolidate duplicated top-level selector blocks in `src/shared/css/common.scss` (`.metric`, `.btn`, `.chevron`, `.controls`, `.mono`, `.section-rail-*`).
   - Remove redundant `typeof window.lmcpEmptyTableRow === 'function'` fallbacks in `desktop` and `download` views.
   - Verify `oauth-server.js` standalone style CSP compliance and confirm `api-docs-catalog.js` parity passes CI route-parity tests.
   - Run `npm run build` to rebuild CSS and client bundles.

### Phase 2 Verification
- Run `npm run build:check`, `npm run check:invariants`, dashboard & route-parity tests (`tests/shared/dashboard-*.test.js`, `tests/shared/unified-dashboard.test.js`, `tests/local-agents/*.test.js`).
- Commit locally with sequential prefix `00614`.

## Phase 3: P2 & P3 Code Security, Reliability & Connectivity Hardening

### Scope
1. **`CODE-06` — Symlink containment & anti-shadowing for mount agent profiles (`src/local-agents/profiles.js`)**
   - Resolve `fs.realpathSync` for both `mountRoot` and `mountProfDir` and reject any directory escaping `mountRoot`.
   - Prevent mount profiles from overwriting existing global `dataDir` profiles (`if (!byName.has(prof.name))`).
2. **`CODE-07` — Multi-file `apply_patch` rollback & delete symlink re-check (`src/local-folder/tools/fs-tools.js`)**
   - Record completed mutations in `applied[]` and roll them back in `catch` if any later operation fails.
   - Re-verify non-symlink parent/leaf containment immediately before `unlink(item.absPath)` regardless of `sec.requireWriteApproval`.
3. **`CODE-08` — Scrub agent outputs at ingestion with active keyring tokens (`src/local-agents/daemon.js`, `src/local-agents/service.js`, `src/shared/audit-store.js`)**
   - Pass `getActiveTokens` into `AgentDaemon` and scrub `prompt`, `stdout`, `stderr`, and `summary` before storing in `_runs` or calling `auditStore.saveAgentRun`.
4. **`CODE-10` & `CODE-14` — IP failover & hop-by-hop header stripping (`src/local-browser/egress-proxy.js`)**
   - Loop over `verdict.resolvedIps` (bounded to max 4 attempts and an aggregate connect timeout) on pre-response connect errors for both HTTP and `CONNECT`.
   - Strip RFC 9110 hop-by-hop headers (plus any listed in `Connection`) before `res.writeHead`.
5. **`CODE-11` & `CODE-15` — Persistent ephemeral worktree state & Windows key normalisation (`src/local-folder/worktrees.js`)**
   - Persist active worktree metadata to a JSON state file under the worktrees root and reconcile against disk on startup.
   - Normalise `worktreeId` map keys on `win32` (or enforce lowercase ASCII `worktreeId`).
6. **`CODE-12` & `CODE-13` — `AgentDaemon` eviction safety & dead `pid` cleanup (`src/local-agents/daemon.js`)**
   - Skip keys in `this._active` during FIFO eviction in `_runs`, return a synthetic `{ run_id: id, status: 'running' }` object if `getRun(id)` is null on timeout, and remove dead `activeEntry.pid` code.
7. **Targeted regression tests** for all Phase 3 fixes across `tests/local-agents/`, `tests/local-folder/`, and `tests/local-browser/`.

### Phase 3 Verification
- Run affected unit tests across `local-agents`, `local-folder`, `local-browser`, and `shared`, plus `npm run ci:static`.
- Commit locally with sequential prefix `00615`.

## Phase 4: Test Suite Hardening, Restructuring & Full CI Verification

### Scope
1. **`TEST-03` & `TEST-09` — Test runner & real-service replay (`scripts/run-tests.mjs`, `tests/replay/replay.test.js`)**
   - Exclude `replay` from `scripts/run-tests.mjs` so it is not double-executed in `npm test` and `npm run test:replay`.
   - Lower default unit `--test-timeout` to `30000` (keeping `90000` for integration/replay) and forward `--concurrency` / `--shard` flags cleanly.
   - Add a real-service replay test wiring `replayMcpSession` against a live `LocalFolderService` in a temp directory.
2. **`TEST-04` & `TEST-05` — Static invariant promotion & naming ratchet (`scripts/check-invariants.mjs`, `tests/shared/`)**
   - Promote static CSS/token/`style=` checks out of `tests/shared/dashboard-ui.test.js` into `scripts/check-invariants.mjs` (paired with unit tests in `tests/shared/check-invariants.test.js`).
   - Remove duplicate `innerHTML` check from `tests/local-desktop/desktop.test.js`.
   - Add a naming ratchet in `scripts/check-invariants.mjs` blocking new `*-coverage.test.js` and `wave\d-*.test.js` files (with an explicit grandfathered allowlist for existing files).
   - Replace brittle internal-variable regexes in `tests/shared/unified-dashboard.test.js` with `dom-harness.js` behavioural tests.
3. **`TEST-06` & `TEST-07` — Reduce fixed `setTimeout` sleeps & clean up dangling timers**
   - Migrate top sleep-heavy test files (`orchestrator-deep-coverage.test.js`, `dashboard-server.test.js`, `dashboard-ui.test.js`, `mount-watcher.test.js`, `mdm-manager.test.js`, `pty-manager.test.js`) to `waitFor()` / `t.mock.timers` and `t.after(() => clearTimeout(...))`.
4. **`TEST-08`, `TEST-11`, `TEST-12`, `TEST-14` — Tighten assertions, helper adoption & missing unit suites**
   - Tighten shallow `assert.ok(...)` assertions in `semantic-fs-deep-coverage.test.js`, `local-folder-fs.test.js`, and `dag-client.test.js`.
   - Migrate `dag-client.test.js` to `tests/helpers/dom-harness.js` and remove local `sleep()` in `mount-watcher.test.js`.
   - Add `tests/local-folder/archive-tools.test.js` (zip-slip, decompression bomb cap, symlink rejection, reusing `tests/helpers/zip.js`) and `tests/local-folder/prompts.test.js`.
   - Add `dom-harness.js` behavioural tests for `service-dashboard-client.js` / `dashboard-shell-client.js` toggle/rollback flows.

### Phase 4 Verification & Release Gate
- Run full `npm run ci` (`build:check`, `check:invariants`, `lint`, `lint:ox`, `lint:schemas`, `format:check`, `typecheck`, `test:coverage:ci`) and `npm run test:replay` locally with zero failures and all coverage thresholds green.
- Commit locally with sequential prefix `00616`.
- Push branch `fix/audit-hardening` to `samliew/local-mcp` via GitHub Git Data API, open a PR (or verify branch push), and poll GitHub Actions CI matrix (`ubuntu-latest` + `windows-latest`, Node 22 + 24) until all 4 jobs pass.
