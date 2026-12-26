# Comprehensive Audit Remediation, Tool-Group Toggles & `desktop_run_task` Plan

Created: 2026-12-26  
Scope: Remediate all 37 findings from the Code/Security (`CODE-01`–`CODE-16`), Test Suite (`TEST-01`–`TEST-11`), and Dashboard UI/UX (`UI-01`–`UI-10`) audits, add per-group toggles to **Per-Tool Access** across all 9 services, and add an opt-in, `ApprovalQueue`-gated `desktop_run_task` vision-action loop to **Local Desktop**.

## Execution Rules
- Work through Phases 1–6 strictly in order.
- For each phase: implement, write/update targeted tests, run `npm run build` (when UI/CSS changes), `npm run check:invariants`, `npm run lint`, `npm run format:check`, `npm run typecheck`, and unit tests, then commit and push before starting the next phase.
- Keep `spec/context.md`, `spec/architecture.md`, `spec/requirements.md`, and `README.md` in sync, and archive this plan to `spec/done/` upon completion.

---

## Phase 1 — P1 Security, Bugs & Resource Safety (`CODE-01`–`CODE-06`)
- **`CODE-01`** (`src/shared/update-manager.js`):
  - Default `requireSignedUpdates` to `true` in `executeUpdate()` (fail closed unless explicitly opted out via `requireSignedUpdates: false`).
  - Stop accepting `relAny.publicKeyPem` from untrusted release metadata; use only `opts.publicKeyPem` (operator/test injection) or `PINNED_RELEASE_PUBLIC_KEY_PEM`.
  - Route `sha256SumsUrl` and `signatureUrl` downloads through a bounded redirect-validating helper (`64 KiB` cap, `redirect: 'manual'`, allowed-host check, timeout) instead of raw `fetchFn`.
- **`CODE-02`** (`src/local-automation/workflow-runner.js`, `src/shared/approval-queue.js`):
  - Accept validated `{ label, value }[]` arrays (normalised into key/value entries) in `sanitizeApprovalPreview()` AND emit a clean plain key/value `fields` object from `WorkflowRunner.run()` so Workflow ID, Trigger, Write Steps, and Dynamic Args Warning always render in approval modals.
- **`CODE-03`** (`src/local-ssh/tools.js`):
  - Call `stat(absPath)` and reject non-files or files exceeding `MAX_TRANSFER_BYTES` (10 MB) **before** calling `readFile(absPath)` in `ssh_upload_file`.
- **`CODE-04`** (`src/shared/oauth-server.js`):
  - Track a monotonic revocation epoch (`_revocationEpoch`) and per-client revocation check so `revokeClient()` / `revokeAllSessions()` invalidate any in-flight `_inFlightRefreshRotations` before `_issueTokenPair()` inserts or persists tokens.
- **`CODE-05`** (`src/local-desktop/hud-overlay.js`, `src/local-desktop/hud-worker.js`):
  - Have `hud-worker.js` post `{ type: 'stopped' }` after Win32 `finally` cleanup (`DeleteObject`, `DeleteDC`, `ReleaseDC`, `DestroyWindow`), and have `DesktopHudController.stop()` await `'stopped'` / `'exit'` with a bounded `750 ms` timeout before falling back to `w.terminate()`.
- **`CODE-06`** (`src/local-desktop/input-tools.js`):
  - Add `if (approvedElevated && liveSec?.allowElevated === false)` to the mid-batch policy re-check in `desktop_input_batch`.
- **Tests**: Add targeted regression tests covering `CODE-01`–`CODE-06`.

---

## Phase 2 — P2/P3 Hardening, Connectivity & Performance (`CODE-07`–`CODE-16`)
- **`CODE-07`** (`src/local-ssh/tools.js`): Re-verify `host.enabled`, `cfg.allowAiCommands`/`host.allowAiCommands`, `cfg.allowAiFiles`/`host.allowAiFiles`, `mount.readOnly`, `getFolderReadOnly()`, and `assertNotInsideLocalMcpDataDir(absPath)` immediately after `requestApproval()` resolves.
- **`CODE-08`** (`src/local-ssh/ssh-client.js`): Destroy/close `activeStream` on `onAbort` and when output truncation (`maxBytes`) is reached.
- **`CODE-09`** (`src/shared/oauth-server.js`): Require `client_id` to match `rec.clientId` on `grant_type === 'refresh_token'` (reject omitted/mismatched `client_id` with `invalid_grant`).
- **`CODE-10`** (`src/shared/approval-queue.js`, `src/shared/orchestrator.js`): Bind `wfGrant` in `runWithWorkflowGrant()` to expected `toolName` (and optional `scopeKey`) so nested unexpected mutating calls cannot piggyback on a step grant.
- **`CODE-11`** (`src/local-desktop/hud-worker.js`): Reuse a pre-allocated BGRA buffer when dimensions match and skip full-frame redraw/encode when state & cursor are unchanged.
- **`CODE-12`** (`src/local-connector/http-client.js`): Strip common API-key headers (`x-api-key`, `x-auth-token`, `api-key`, `private-token`) on cross-origin 3xx redirects.
- **`CODE-13`** (`src/local-desktop/input-win32.js`): Memoise `loadWin32Bindings()` at module scope to prevent duplicate `koffi.struct` registration.
- **`CODE-14`** (`src/shared/ssrf-guard.js`): Destroy/cancel 3xx redirect response bodies instead of unbounded `res.body.dump()`, and throw on unknown HTTP methods in `pinnedFetch()`.
- **`CODE-15` & `CODE-16`**:
  - Log caught errors in `scheduler.js` `missedRunPolicy === 'run_once'`.
  - Cap recursive `!` negation depth in `template-engine.js` `evalClause()`.
  - Make `#` comment stripping quote-aware in `local-ssh/config-importer.js`.
  - Zero `decrypted` buffer after `JSON.parse` in `backup-manager.js`.
  - Delete evicted SSE clients from `_lanSseClients` alongside `_sseClients` in `dashboard-server.js`.
  - Sort copies of `scopes`, `allowedServices`, and `allowedTools` in `unified-mcp.js` tool-list cache keys.

---

## Phase 3 — Dashboard Frontend UI/UX, Shared Helpers & Tool-Group Toggles (`UI-01`–`UI-10`)
- **Tool-Group Toggles** (`src/shared/service-dashboard-helpers.js`, `src/shared/dashboard-shell.js`, `src/shared/css/common.scss`):
  - Add a compact `.switch-sm` group toggle (`data-action="toggle-tool-group"`, `data-group="<key>"`) in each `.subpanel-title` header inside `renderToolTogglesHtml()`.
  - Reflect group state accurately: checked when all unlocked tools in the group are enabled, unchecked when all unlocked tools are disabled, indeterminate when mixed, and disabled when every tool in the group is policy-blocked (with explanatory tooltip).
  - Wire delegated `change` handling in `service-dashboard-helpers.js` / `dashboard-shell.js` (and Browser's `dashboard-ui.js`) so toggling a group updates all unlocked tools in that group in one atomic `disabledTools` save (no N separate requests).
- **Fix P1 UI bugs**:
  - `UI-01`: Pass explicit `groups` (`read`, `write`, `combo`, `agent`, `app`) in `src/shared/dashboard-ui.js:1007`.
  - `UI-02`: Replace all 6 `btn sm` typos with `btn btn-sm` (`local-folder`, `local-db`, `local-automation`, `local-ssh`).
- **Fix P2/P3 UI consistency & duplication**:
  - `UI-03`: Pass explicit `groups` in `terminal`, `desktop`, `download`, `connector`, and `db` views; normalise `'unknown'` category in `src/local-terminal/task-agent.js:368`.
  - `UI-04` & `UI-05`: Deduplicate `.mt-0`/`.mt-6`/`.mt-8` and merge `.pill` in `common.scss`; add `.row-select-check` (`UI-08`); replace static `style="display:none;"` / `margin-top:6px` with `hidden` / `.mt-6`.
  - `UI-06` & `UI-10`: Expose `window.lmcpRenderToolTogglesHtml` and `window.lmcpBindOnce` in `service-dashboard-helpers.js`; remove `${renderToolTogglesHtml.toString()}` in `dashboard-ui.js`, local `esc()` in `local-desktop`, and duplicate `blurActiveInSection()` / `bindFormListeners()` in `local-connector` & `local-db`.
  - `UI-07` & `UI-09`: Roll out `lmcpLocalizeTimestamps` / `renderLocalTimestampAttrs` across remaining views and align destructive button variants (`btn-danger-hover` for reversible Disable/Restart/Stop; `btn danger` for irreversible Delete/Reset/Clear).
- **Verification**: `npm run build`, `npm run check:invariants`, `dashboard-ui.test.js`, `dashboard-script-syntax.test.js`, plus headless Chromium check at `390px` & `1440px`.

---

## Phase 4 — High-Value Test Coverage & Quality Hardening (`TEST-01`, `TEST-02`, `TEST-06`, `TEST-07`, `TEST-09`, `TEST-10`)
- Add full route tests for `src/shared/dashboard-routes/ssh-routes.js` (`TEST-01`).
- Add focused unit tests for `src/local-folder/prompts.js`, `src/shared/dashboard-playground.js`, pure helpers in `src/local-terminal/pty-supervisor-worker.js`, and a syntax/smoke check for all 10 `src/*/mcp-app/app.js` panels (`TEST-02`).
- Add explicit assertions to the 4 zero-assertion tests (`TEST-07`), disambiguate the duplicate test title in `drivers-and-dashboard.test.js` (`TEST-09`), prune redundant re-tests in `desktop-tray.test.js` (`TEST-06`), and replace the 9 fixed `setTimeout` sleeps (`50ms`–`2000ms`) with `waitFor()` or deterministic promises (`TEST-10`).

---

## Phase 5 — Test Suite Restructuring & Helper Consolidation (`TEST-03`, `TEST-04`, `TEST-05`, `TEST-08`, `TEST-11`)
- Expand `tests/helpers/test-utils.js` with `createDashboardRouteCtx()` and `createFakeMeshManager()`, and migrate duplicated helpers across test files (`TEST-08`).
- Split `tests/shared/cross-service-edge-cases.test.js` (1,548L) into its 5 owning domain test files and remove it (`TEST-03`).
- Relocate module-specific tests out of `tests/security/wave1..4-*.test.js`, `code-review-fixes.test.js`, and `code-review-regressions.test.js` into their owning module tests while keeping `tests/security/adversarial.test.js` (`TEST-04`).
- Merge the 8 `*-edge.test.js` fragments, 4 `tui-views-*.test.js` files, and 3 `dashboard-server*.test.js` files into their sibling base files (`TEST-05`), and tighten brittle HTML substring checks (`TEST-11`).

---

## Phase 6 — Opt-In `desktop_run_task` Vision-Action Loop (`Local Desktop`)
- Implement `desktop_run_task` in `src/local-desktop/task-agent.js` (wired in `src/local-desktop/service.js`):
  - **Strict Opt-In & Safety Gates**: Requires `allowDesktopInput === true`, `allowScreenCapture === true`, `!readOnly`, and an upfront `ApprovalQueue` confirmation (including `task`, `maxSteps`, `screen`, `activeWindowOnly`, and `elevated` badge when applicable).
  - **Vision-Action Loop**: Captures screenshot (`drawCursor: true`, optional `showGrid`, `activeWindowOnly` / `region`), prompts a vision-capable LLM via `llmRouter` for structured next action (`mouse` / `keyboard` / `wait` / `done` / `handoff`), executes via `DesktopInputAdapter` using `image` or `normalized_1000` coordinates, and repeats up to `maxSteps` (default `10`, max `25`).
  - **Live Safety**: Automatically activates `DesktopHudController` (when `hudOverlayEnabled`), enforces `ESC` kill-switch, top-left `(0, 0)` corner failsafe, rolling 60s rate limit, and mid-loop live policy/Read-Only/Elevated re-checks before every action; cleans up HUD in `finally`.
  - **Audit & Docs**: Redacts typed text in `_sanitizeAuditArgs`, adds unit tests in `tests/local-desktop/desktop.test.js` / `input-tools.test.js`, updates `README.md`, `spec/architecture.md`, `spec/requirements.md`, `spec/context.md`, and moves this plan to `spec/done/`.
