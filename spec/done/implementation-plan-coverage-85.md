# Implementation Plan: Test Suite Refactor & 85% Branch/Function Coverage

**Target Repo:** `samliew/local-mcp` (Node.js `>=22.13.0` ESM, `// @ts-check`)  
**Status:** Completed (Archived 24 Dec 2026 — checkpoint at 92.08% lines / 80.69% branches / 82.42% functions; `package.json` gates remain at `75/75/75` until branches and functions cross `85/85`)  
**Baseline (24 Dec 2026, `npm run ci`):** 91.19% lines | **79.99% branches** | **81.90% functions** (997 passed, 1 skipped, 0 failed across 149 test files)  
**Target:** **≥ 85.00% branches** (+5.01 pp) and **≥ 85.00% functions** (+3.10 pp), keeping lines ≥ 91%, zero flaky tests, and cleaner file boundaries.

## Why Refactor First

A targeted refactor pays for itself immediately before adding new tests because:
- **Oversized monoliths**: Several target files already sit at **1,225–2,236 lines** (`download-tools.test.js` 2,236, `browser-agent.test.js` 1,864, `orchestrator.test.js` 1,609, `dashboard-ui.test.js` 1,585, `cross-service-edge-cases.test.js` 1,548, `local-folder.test.js` 1,535). Appending Phase 1–4 tests directly would push them past 2,500 lines and slow down navigation and reviews.
- **Hidden domain overlap**: `tests/shared/cross-service-edge-cases.test.js` (1,548 lines) mixes Automation, WorkflowRunner, MCP Federation, DuckDB, Redis, Semantic Index, Init Wizard, and Client Config tests, making it hard to see what is already covered before writing new tests.
- **Inconsistent cleanup & timing**: **74 of 149 files** still use raw `mkdtemp` instead of `createTempDir()` (Windows 8.3 `realpath`-safe + auto-cleanup), and **26 files** use bare `new Promise((r) => setTimeout(r, N))` sleeps instead of `waitFor()`.
- **Duplicate helpers**: Local `createMockRes` copies remain in `tests/shared/http-utils-perf.test.js` and `tests/shared/http-utils.test.js` despite `tests/helpers/test-utils.js` already exporting it.

Keep the refactor **pragmatic and incremental**: do **not** rewrite working tests from scratch or change `src/` solely for refactoring. Extract shared helpers, decompose `cross-service-edge-cases.test.js`, and place new Phase 1–4 coverage tests into focused sibling files.

---

## Coverage Impact Ranking (Baseline Snapshot)

| Priority | File | LOC | Line % | Branch % | Func % | Primary Gap |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| **P0** | `src/shared/orchestrator.js` | 5,375 | 70.66 | 63.60 | 57.11 | Lifecycle, LAN rebind, tray/update/backup callbacks, error paths |
| **P0** | `src/shared/dashboard-server.js` | 3,851 | 70.27 | 86.63 | 74.67 | Uncovered route handlers (`POST`/`DELETE` mutators, SSE/terminal stream, LAN default-deny) |
| **P1** | `src/local-browser/browser-proxy.js` | 3,468 | 82.81 | 75.26 | 79.41 | Legacy SSE framing/backpressure, multi-line `data:`, stale-session recovery |
| **P1** | `src/local-browser/browser-agent.js` | 3,667 | 86.17 | 77.11 | 88.71 | Mid-loop policy changes, `browser_fill_form`, extraction/scroll error branches |
| **P1** | `src/local-folder/tools/fs-tools.js` | 1,607 | 85.75 | 64.62 | 87.50 | `move_file`/edit edge cases, `SecretGuard`, symlink/TOCTOU branches |
| **P1** | `src/local-download/tools.js` | 1,876 | 94.51 | 70.44 | 89.86 | Post-approval TOCTOU, batch/archive validation, retry/abort branches |
| **P1** | `src/shared/update-manager.js` | 1,371 | 84.46 | 67.37 | 79.17 | Tarball extraction errors, lockfile races, git preflight & fallback paths |
| **P1** | `src/shared/llm-providers.js` | 2,043 | 89.38 | 78.56 | 79.27 | `embedTexts` SSRF/error handling, fallback provider branches, timeouts |
| **P2** | `src/local-desktop/tools.js` | 1,113 | 72.78 | 66.19 | 64.29 | Window/clipboard/OCR error paths, platform guards, batch management |
| **P2** | `src/shared/elevated-worker.js` | 1,029 | 72.89 | 64.84 | 58.21 | Capability-gate rejections, RPC dispatch errors, shutdown/cleanup |
| **P2** | `src/shared/oauth-server.js` | 1,360 | 89.34 | 72.90 | 72.92 | Expired-token pruning before eviction, error/revocation/consent edge cases |
| **P2** | `src/shared/config.js` | 1,087 | 83.16 | 66.38 | 100.00 | CLI flag combinations, env overrides, malformed `config.json` fallbacks |
| **P2** | `src/local-download/mdm-manager.js` | 1,055 | 88.34 | 71.04 | 70.31 | Restart/crash backoff, IPC recovery, stop/cleanup branches |
| **P2** | `src/local-download/mdm-installer.js` | 674 | 90.50 | 70.83 | 60.87 | Platform selection, checksum/extract error handling |
| **P3** | `src/local-terminal/pty-manager.js` | 814 | 79.98 | 68.99 | 66.67 | Spawn/resize/kill error handling, subscriber cleanup, exit propagation |
| **P3** | `src/local-desktop/input-tools.js` | 317 | 82.65 | 42.55 | 81.82 | Validation errors, `desktop_input_batch` mid-batch policy/kill-switch aborts |
| **P3** | `src/shared/desktop-tray.js` | 441 | 78.68 | 87.21 | 35.00 | Tray menu callbacks and state update handlers via mocked tray handle |
| **P3** | `src/shared/audit-log.js` | 650 | 89.85 | 78.81 | 67.57 | Rotation, pruning, export, and disabled-store fallback paths |

---

## Phased Execution Plan

### Phase 0: Targeted Test Suite Refactor (No Coverage-Goal Change Yet)

1. **Decompose `tests/shared/cross-service-edge-cases.test.js` (1,548 lines)** into canonical domain suites (keeping every existing assertion intact):
   - Automation & WorkflowRunner cases → `tests/local-automation/workflow-runner.test.js` and `tests/local-automation/scheduler-and-service.test.js`
   - MCP Federation cases → `tests/local-connector/mcp-federation.test.js`
   - DuckDB & Redis cases → `tests/local-db/duckdb-and-redis.test.js`
   - Semantic Index cases → `tests/local-folder/semantic-index.test.js`
   - Init Wizard & Client Config cases → `tests/shared/init-wizard.test.js` and `tests/shared/client-config-generator.test.js`
   - Delete `cross-service-edge-cases.test.js` once empty and confirm test count parity.
2. **Deduplicate shared mock & fixture helpers** in `tests/helpers/test-utils.js`:
   - Remove local `createMockRes` copies in `tests/shared/http-utils-perf.test.js` and `tests/shared/http-utils.test.js` in favour of `tests/helpers/test-utils.js`.
   - Extract shared lightweight fixture factories for the two biggest test hubs: `createOrchestratorHarness()` (for `orchestrator*.test.js`) and `createDashboardServerHarness()` (for `dashboard-server*.test.js`) so new coverage files stay concise and consistent.
3. **Standardise temp dirs and async waits (for files touched in Phases 1–4 first, then sweep remaining)**:
   - Migrate raw `mkdtemp` → `createTempDir()` across Phase 1–4 target files (with an optional follow-up sweep for the remaining files in the 74-file list).
   - Replace bare `new Promise((r) => setTimeout(r, N))` sleeps with `waitFor()` where waiting on an observable state change.

### Phase 1: `orchestrator.js` & `dashboard-server.js` (Estimated: +2.0–2.5 pp branches, +1.5 pp functions)

Place new tests in focused sibling files rather than growing `orchestrator.test.js` (1,609 lines) or `dashboard-server.test.js` (1,225 lines):

1. **`tests/shared/orchestrator-lifecycle-and-security.test.js`** (reusing `createOrchestratorHarness()`):
   - Serialised `applySettings` and `_syncDashboardLan` concurrent calls (ordering & no double-rebind race).
   - `requestUpdate` lock release inside shutdown callback, Global Read-Only / tray toggle calling `elevatedHelper.onGlobalReadOnly()`, and `runTerminalPreset` `cwd` validation rejections.
   - Custom `--profile` directory preservation and service start/stop/restart error recovery paths.
   - Target: `orchestrator.js` **63.60% / 57.11%** → **≥ 76% branches / ≥ 72% functions**.
2. **`tests/shared/dashboard-server-lan-and-errors.test.js`** (reusing `createDashboardServerHarness()`):
   - Non-loopback LAN default-deny across `POST`/`PUT`/`PATCH`/`DELETE` mutations, secret/keyring `GET` routes, `/api/playground/invoke`, `/api/terminal/stream`, and `/api/approvals/:id/decide`, plus the explicit `/api/desktop/remote/{launch,install-agent,uninstall-agent}` passthroughs.
   - Bearer-token redaction on LAN `/api/status`, `/api/shared/status`, and LAN SSE broadcasts.
   - Catch-block `formatSafeErrorMessage(err)` redaction and SSE 1 MiB backpressure drop.
   - Target: `dashboard-server.js` **74.67% funcs** → **≥ 85% funcs** (and lines 70.27% → ≥ 82%).

### Phase 2: High-Volume Service Modules (Estimated: +1.5–1.8 pp branches, +0.8 pp functions)

Add focused sibling files where existing suites already exceed 1,300 lines:

1. **`tests/local-browser/browser-proxy-sse.test.js`** & **`tests/local-browser/browser-agent-policies.test.js`**:
   - Multi-line SSE `data:` frame joining, legacy SSE >25 MiB abort/error, stale-session replay re-checking pause & token validity, and `cancelKey` scoping without bare `clientIp`.
   - `browser_extract` / `browser_scroll_capture` distinct `scopeKey`s and post-approval `disabledTools` checks, plus `browser_fill_form` mid-loop pause/block/newly-enabled-approval aborts.
2. **`tests/local-folder/fs-tools-security.test.js`**:
   - `SecretGuard` checks before `stat` in `move_file`, post-approval TOCTOU re-checks on write/edit/patch/delete, `folder:shell` fail-closed when `ctx.scopes` is omitted, and Git `--no-textconv` / `-c core.attributesfile=/dev/null` args.
3. **`tests/local-download/download-tools-edge.test.js`**:
   - Post-approval TOCTOU re-checks, streaming `gunzip` byte-cap rejection in `archive.js`, and batch/abort edge paths.
4. **`tests/shared/update-manager.test.js`** & **`tests/shared/llm-providers.test.js`** (append in place; both are moderate size):
   - Async `gunzip` error cleanup, Windows npm fallback resolution, and `embedTexts` SSRF rejection / `getPinnedPool` error paths.
   - Target: lift all six Phase 2 modules above **78% branches / 84% functions**.

### Phase 3: Desktop, Elevated Worker, OAuth & Config (Estimated: +1.0–1.3 pp branches, +0.9 pp functions)

1. **`tests/local-desktop/input-tools.test.js`** & **`tests/local-desktop/desktop.test.js`**:
   - Expand `input-tools.js` (**42.55% branches** — steepest single-file branch gap) for coordinate/hotkey validation, `cmd`+held-`down` bypass rejection, `desktop_input_batch` mid-batch policy flips, and kill-switch aborts.
   - Cover non-happy-path OCR, clipboard cap, and window focus/resize validation in `local-desktop/tools.js`.
2. **`tests/shared/elevated-helper.test.js`**:
   - Test `elevated-worker.js` capability-gate denials, `onGlobalReadOnly` fail-closed worker shutdown on timeout/error, and malformed RPC dispatch paths.
3. **`tests/shared/oauth-server.test.js`** & **`tests/shared/config.test.js`**:
   - Test `_pruneExpired()` before `capMap` eviction and consent/token error scrubbing in `oauth-server.js`.
   - Test remaining CLI flags, env overrides, invalid values, and partial `config.json` recovery branches in `config.js`.
4. **`tests/local-download/mdm-manager.test.js`** & **`tests/local-download/mdm-installer.test.js`**:
   - Exercise IPC retry/error branches, crash-backoff halt, and platform asset/checksum failure branches.

### Phase 4: Targeted Low-Function Quick Wins (Estimated: +0.5 pp branches, +0.5 pp functions)

1. **`tests/shared/desktop-tray.test.js`**: Invoke registered menu-item click callbacks and state-update handlers on the mocked tray handle (`35.00%` → `≥ 80% funcs`).
2. **`tests/shared/audit-log.test.js`**: Cover disabled-SQLite fallback, retention pruning, and CSV/JSONL export error paths (`67.57%` → `≥ 82% funcs`).
3. **`tests/local-terminal/pty-manager.test.js`**: Cover subscriber error isolation, resize/write on exited sessions, and spawn failure cleanup (`66.67%` → `≥ 80% funcs`).
4. **`tests/shared/worker-pool.test.js`**: Cover timeout rejection and aborted-signal cancellation (`60.00%` → `≥ 85% funcs`).

### Phase 5: Gate Ratchet & Verification

1. Run full `npm run format && npm run ci` and confirm aggregate coverage reaches **≥ 85.00% branches** and **≥ 85.00% functions** across all suites with 0 failures and test-count parity for Phase 0 moves.
2. Only once green, raise the CI gate in `package.json` `test:coverage:ci` from `75/75/75` to **`85/85/85`** (or `88/85/85` for lines/branches/functions) so regressions are caught automatically.
3. Optionally finish migrating the remaining raw `mkdtemp` and bare `setTimeout` test files as a low-risk hygiene follow-up.

---

## Guardrails

- **No coverage gaming**: Every added test must assert real observable behaviour (HTTP status codes, rejected errors, state transitions, redacted outputs, or revoked capabilities) — never bare imports or constant snapshots.
- **No production churn**: Only touch `src/` if a newly written test uncovers a real bug or genuinely unreachable dead code that should be removed.
- **No lost assertions during Phase 0**: Verify the total test count before and after splitting `cross-service-edge-cases.test.js` matches exactly.
- **Platform honesty**: Keep genuine OS-specific code paths (`win32` named-pipe APIs, macOS CoreGraphics koffi bindings, X11 bindings) tested via dependency injection rather than weakening assertions or excluding files from coverage.
