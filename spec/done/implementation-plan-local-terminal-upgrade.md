# Implementation Plan: Local Terminal Upgrade

## Executive Summary & Baseline

A 4-track read-only audit of Local Terminal (`src/local-terminal/**`, shared elevated/dashboard/MCP App surfaces, and `tests/local-terminal/**`) at `v3.4.0` (`13a13d8`, `00563`) identified **4 high-severity security bugs**, **6 medium-severity correctness/security issues**, **3 high-severity UI/accessibility defects**, **8 high-impact feature & performance upgrades** (7 requiring zero new dependencies), and **critical test coverage gaps** (4 exported tools with zero unit tests in `tests/local-terminal/tools.test.js`, uncovered `BLOCKED_CALLER_ENV_KEYS` and TOCTOU paths, and `pty-supervisor-worker.js` at 63.08% branch coverage).

### Baseline Metrics (`v3.4.0`, `main` @ `00563`)

- **Test command**: `node --test --experimental-test-coverage --test-coverage-include='src/local-terminal/**' tests/local-terminal/*.test.js`
- **Test result**: 42 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo across 4 suites in 5.23 s (`5,226.04 ms`).
- **Aggregate Local Terminal coverage**: **87.50% lines / 75.00% branches / 68.27% functions**.
- **Per-file coverage baseline**:
  - `dashboard-view.js`: 100.00% L / 85.23% B / 75.00% F
  - `tools.js`: 89.11% L / 81.10% B / 80.00% F
  - `pty-supervisor.js`: 90.38% L / 70.37% B / 75.76% F
  - `task-agent.js`: 82.28% L / 77.78% B / 77.78% F
  - `service.js`: 81.86% L / 80.46% B / **68.75% F**
  - `pty-manager.js`: 84.33% L / **71.97% B** / **66.67% F**
  - `pty-supervisor-worker.js`: **77.85% L** / **63.08% B** / **57.69% F**

### Deduplicated Finding Summary

| Track | High | Medium | Low | Highlights |
| --- | ---: | ---: | ---: | --- |
| A: Code, Security, Reliability & Perf | 4 | 6 | 4 | `terminal_delete_preset` silent approval bypass (`ctx.requestApproval` undefined), `terminal_run_preset`/`terminal_run_checks` unapproved arbitrary `cwd`, `allowedShells` omitted on elevated `terminal.pty.create`, bypassable ReDoS guard, `stripAnsi` vs `strip` mismatch + 64 KiB silent clamp, unredacted `resources/read` & Task Agent outputs, incomplete supervisor `BLOCKED_ENV_KEYS`, `'powershell'` `-c` bug, `killSession` leak on throw |
| B: Test Suite Audit | 4 | 6 | 6 | `BLOCKED_CALLER_ENV_KEYS` 0% covered, missing TOCTOU & `_handleExtendedRpc` scope tests, 4 tools with zero unit tests in `tools.test.js`, weak `typeof` PTY I/O assertions, fixed-timer abort/watch races, untested `task-agent.js` tool-call loop & reaper sweep, duplicate mock factories |
| C: UI/UX, Accessibility & Mobile | 3 | 9 | 4 | Unconfirmed destructive `End` button in MCP App, missing `@media (pointer: coarse)` 44×44 px & 16 px mobile input rules in `mcp-app-base.css`, `.xterm-search` mobile overflow & over-broad `Ctrl/Cmd+F` hijack, missing `aria-pressed` on Elevated toggle, unlabeled MCP App table, Enter-to-submit missing, `#term-host-metrics` 5 s `aria-live` churn |
| D: Feature & OSS Discovery | — | — | — | Fix `strip`/64 KiB clamp & Zod-stripped batch schema fields, add `terminal_signal` (`SIGINT`/`EOF`/`SIGTERM`/`SIGKILL`), MCP App UX upgrade (Enter, Ctrl+C, Clear, search, auto-refresh, version sync), persist `deletePreset` & supervisor `args`, cache `node-pty` import, fast pre-truncation ANSI strip + `@leeoniya/ufuzzy`, Dashboard Live Terminal Reconnect/Ctrl+C/Export toolbar |

---

## Assumptions & Resolved Defaults

### Signed-Off Architectural Decisions (No Open Blockers)

1. **`terminal_run_preset` & preset-only `terminal_run_checks` approval gating (`1a` — Signed Off)**: Require `ctx.requireApproval(...)` + `validateMountPathSafety` on `cwd`, with an explicit per-preset `autoApprove: true` opt-out for operator-trusted presets.
2. **ReDoS mitigation in `terminal_search_scrollback` (`2a` — Signed Off)**: Offload regex matching to `src/shared/worker-pool.js` with a hard timeout and per-line length cap, plus add a linear-time fuzzy search mode powered by already-installed `@leeoniya/ufuzzy` (`^1.0.19`, MIT, zero new dependencies).
3. **Dashboard Live Terminal toolbar (`3a` — Signed Off)**: Ship zero-dependency Reconnect, Ctrl+C, and Export (`.txt`/`.cast`) toolbar upgrades without adding `@xterm/addon-unicode11` or any new npm packages.

### Resolved Defaults

- **Scope**: `src/local-terminal/**`, `tests/local-terminal/**`, plus strictly minimal shared files directly implicated (`src/shared/elevated-worker.js`, `src/shared/subprocess-env.js`, `src/shared/orchestrator.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, `src/shared/service-dashboard-helpers.js`).
- **Backwards compatibility**: Keep existing tool names and JSON shapes intact; `terminal_signal`, `maxTotalChars`, `params`, and fuzzy search mode are strictly additive.
- **Coverage bar**: Lift `src/local-terminal/**` aggregate coverage from `87.50% L / 75.00% B / 68.27% F` to `>= 90% L / >= 82% B / >= 82% F`, bringing `pty-supervisor-worker.js` above `80%` lines and `75%` branches.

---

## Ordered Atomic Phases

### - [ ] Phase 1: Security, Approval, Env & Redaction Hardening

**Goal**: Close all 4 high-severity security vulnerabilities, align supervisor/manager env blocklists, fix credential redaction leaks, and fix the elevated PowerShell argument bug.

**Files & Exact Changes**:
- `src/local-terminal/tools.js`:
  - L666–669: Replace broken `if (ctx.requestApproval)` in `terminal_delete_preset` with `await ctx.requireApproval('terminal_delete_preset', args);`.
  - L310–329, L413–444: Enforce `cwd` safety validation (extracted shared `validateMountPathSafety` + NUL-byte + directory check from `src/shared/orchestrator.js:1294-1316`) and approval gating on `terminal_run_preset` and preset-only `terminal_run_checks` (Decision `1a`).
  - L717–720: Replace brittle regex ReDoS blacklist in `terminal_search_scrollback` with worker-thread execution + hard timeout + per-line length cap (Decision `2a`).
- `src/local-terminal/pty-manager.js`:
  - L582–591: Forward `...(allowedShells.length > 0 ? { allowedShells } : {})` in `this._elevatedHelper.request('terminal.pty.create', ...)` (matching `execOneShot` at L945).
- `src/shared/subprocess-env.js` & `src/local-terminal/pty-supervisor-worker.js` (`:125-134`) & `src/local-terminal/pty-manager.js` (`:42-60`):
  - Export canonical `BLOCKED_CALLER_ENV_KEYS` from `src/shared/subprocess-env.js` and enforce the identical full set (`LD_PRELOAD`, `NODE_EXTRA_CA_CERTS`, `BASH_ENV`, `ENV`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `PROMPT_COMMAND`, `IFS`, `PATH`, `COMSPEC`, `PATHEXT`, `SYSTEMROOT`, `LOCAL_MCP_PTY_SUPERVISOR_*`, etc.) in both `pty-manager.js` and `pty-supervisor-worker.js`.
- `src/local-terminal/service.js` (`:450`) & `src/local-terminal/task-agent.js` (`:184, 277`):
  - Wrap `read.output` in `resources/read`, `outputTail` in `terminal_run_task`, and `matchedOutput` in `terminal_watch_until` with `redactInlineCredentials(...)`.
- `src/shared/elevated-worker.js` (`:816`):
  - Add `lowerShell === 'powershell'` to the PowerShell `-NoProfile -Command` branch so bare `'powershell'` is not invoked with `['-c', command]`.
- `src/local-terminal/pty-supervisor.js` (`:128-137`) & `src/local-terminal/pty-supervisor-worker.js` (`:629`):
  - Replace sync `fs.existsSync` with `await unlink(spawnSocketPath).catch(() => {})` and enforce `chmod(this.metaPath, 0o600)` (or atomic temp-file `0o600` + rename) on POSIX.

**Acceptance Criteria**:
- `terminal_delete_preset` invokes `ctx.requireApproval` when `approvalRequired: true`.
- `terminal_run_preset` and `terminal_run_checks` reject unsafe/NUL-byte `cwd` values and honour the signed-off approval policy.
- `createSession({ elevated: true })` forwards `allowedShells` to the elevated worker; `'powershell'` uses `-NoProfile -Command`.
- `pty-supervisor-worker.js` blocks the full canonical `BLOCKED_CALLER_ENV_KEYS` set.
- `resources/read`, `terminal_run_task`, and `terminal_watch_until` scrub inline credentials.
- Pathological regexes in `terminal_search_scrollback` cannot freeze the event loop.

**Verification Commands**:
```bash
node --test tests/local-terminal/terminal.test.js tests/local-terminal/tools.test.js tests/local-terminal/pty-manager.test.js tests/local-terminal/pty-supervisor.test.js tests/local-terminal/elevated-terminal.test.js
npm run check:invariants
```

---

### - [ ] Phase 2: Correctness, Reliability & Performance Fixes

**Goal**: Fix scrollback option/truncation bugs, Zod-stripped schema fields, `killSession` leaks, preset deletion persistence, and hot-path CPU/import overhead.

**Files & Exact Changes**:
- `src/local-terminal/tools.js`:
  - L77–96, L97–114: Add missing `maxTotalChars: z.number().int().min(2_000).max(200_000).optional()` to `terminalExecBatchSchema` and `params: z.record(z.string(), z.string()).optional()` to `terminalRunChecksSchema` items.
  - L722, L789: Change `stripAnsi:` to `strip:` in `terminal_search_scrollback` and `terminal_export_transcript`, and use full ring-buffer read (`allowLargeRead` / `getRawBuffer`) so up to 256 KiB of scrollback is actually searched/exported and `format: 'asciicast'` preserves ANSI escapes.
  - L788–790: Truncate `terminal_export_transcript` by UTF-8 byte length (backing off continuation bytes `0x80..0xbf`) instead of UTF-16 `.slice(0, maxBytes)`.
- `src/local-terminal/pty-manager.js`:
  - L682–687: Cache dynamic `import('node-pty')` via module-level `loadNodePty()` (mirroring `pty-supervisor-worker.js:103-113`).
  - L856–864: Cap raw slice window before running `stripAnsi` (avoid stripping up to 512 KiB before slicing down to `maxChars`), and support `allowLargeRead` for internal search/export callers.
  - L906–914: Set `s.alive = false` synchronously in `killSession` and wrap `await s.kill()` in `try { ... } finally { this._sessions.delete(id); this._subscribers.delete(id); this._onChange?.(); }`.
  - L958–959: Deduplicate `defaultShell()` call in `execOneShot` and align `allowedShells` fallback/rejection semantics with `service.js:281-286`.
  - L240–301: Log/cap or explicitly document `adoptSupervisorSessions` interaction with `maxSessions`.
- `src/local-terminal/service.js` (`:107-113`), `src/local-terminal/pty-manager.js` (`:629`), `src/local-terminal/pty-supervisor.js` (`:355-360`), `src/local-terminal/pty-supervisor-worker.js` (`:308, 352`):
  - Accept optional `options.deletePreset` persistence callback in `LocalTerminalService` mirroring `options.addPreset` so deleted presets do not reappear after daemon restart.
  - Forward validated `args: string[]` through `PtySupervisorClient.createSession` into `pty-supervisor-worker.js` so sessions with shell args can stay persistent.

**Acceptance Criteria**:
- `terminal_export_transcript` with `format: 'asciicast'` preserves ANSI escape sequences and respects exact UTF-8 `maxBytes` limits.
- `terminal_search_scrollback` searches beyond 64 KiB (up to 256 KiB).
- `terminal_exec_batch` honours `maxTotalChars` and `terminal_run_checks` honours per-item `params`.
- `killSession` always cleans up `_sessions` and `_subscribers` even if `s.kill()` rejects.
- Deleted presets stay deleted across restarts when `options.deletePreset` is provided.

**Verification Commands**:
```bash
node --test tests/local-terminal/
```

---

### - [ ] Phase 3: Dashboard UI, MCP App Accessibility (WCAG 2.2 AA) & Mobile Polish

**Goal**: Gate destructive MCP App `End` clicks behind confirmation, fix coarse-pointer touch targets and iOS zoom in `mcp-app-base.css`, fix `.xterm-search` mobile overflow and `Ctrl/Cmd+F` hijack, and eliminate live-region churn and ARIA gaps.

**Files & Exact Changes**:
- `src/shared/mcp-app-base.css` (`:139-194, 333-346`):
  - Add `@media (pointer: coarse)` enforcing `min-height: 44px` (and `min-width: 44px` on compact actions/tabs) on `button`, `button.sm`, `select`, and inputs.
  - Add `@media (max-width: 640px)` setting `font-size: 16px` on form controls to prevent iOS Safari auto-zoom.
  - Add utility spacing classes to replace inline `style` attributes in `template.html` and `app.js`.
- `src/shared/css/common.scss` (`:2825-2851`) & recompile CSS:
  - Make `.xterm-search` `flex: 1 1 200px; min-width: 0;` with `input { flex: 1 1 auto; min-width: 0; width: auto; }` and `margin-left: 0` under `@media (max-width: 640px)`.
  - Add `max-width: 100%; overflow: hidden;` to `.xterm-container`.
  - Remove `.xterm-search .btn` `min-width: 28px` override so it inherits `.btn.btn-icon`'s `34px` desktop baseline.
- `src/local-terminal/dashboard-view.js`:
  - L105–110: Expose full command text in `.preset-editable` `title="${escapeHtml(fullText)} — Click to edit"`.
  - L108 vs L124: Standardize session row destructive action to `btn btn-sm danger` and align verb (`End`) with modal title `End Terminal Session` (`:424`).
  - L136–138: Add `aria-pressed="${state.allowElevated ? 'true' : 'false'}"` to the `Elevated Access` toggle button.
  - L283–285: Increase spacing (`mt-8`) on `Stop All Persistent Shells` and attach `aria-describedby` pointing to the toggle warning text.
  - L328–332: Wrap Add Preset inputs in `.field` wrappers (`flex: 1 1 160px; min-width: 0;`) with visible `<label>`s.
  - L366–367: Add keyboard focus-escape hint (`aria-describedby`) for `#xterm-mount`; remove `aria-live="polite"` from `#term-host-metrics` (updated every 5 s) to stop continuous screen-reader churn.
  - L751–763: Restrict the `Ctrl/Cmd+F` intercept to `document.activeElement` inside `#xterm-mount` rather than the entire `#sec-terminal-live` card.
- `src/local-terminal/mcp-app/app.js` & `src/local-terminal/mcp-app/template.html`:
  - `app.js:135-162`: Gate `End` (`terminal_kill`) behind an inline two-step confirmation (`Confirm End` with Escape/blur cancel) or native `<dialog>` confirmation.
  - `app.js:172`, `template.html:82, 106`: Replace inline `style` attributes with CSS classes.
  - `app.js:179-192`: Add `{ 'aria-label': 'Terminal Sessions' }` on the sessions `<table>` and `{ tabindex: '0', role: 'region', 'aria-label': 'Terminal Sessions' }` on `.table-wrap`.
  - `app.js:262-304`, `template.html:76, 89-116`: Bind `Enter` key submission on `#input-write` and `#input-exec`; add `role="status" aria-live="polite"` on empty-state `#sessions-wrap`; add `tabindex="0"` and descriptive `aria-label` to `#terminal-output` and `#exec-output`.
  - `app.js:306-334`: Sync hardcoded `version: '3.2.0'` with `package.json` / shell default (`3.4.0`), and wire `startAutoRefresh(() => refreshState(), 15_000)` with `.stop()` in `onClose`.

**Acceptance Criteria**:
- Clicking `End` in the MCP App requires explicit confirmation before calling `terminal_kill`.
- All interactive controls in `/terminal` and the MCP App meet `44×44px` under `@media (pointer: coarse)` and `16px` input font-size on mobile.
- `Ctrl/Cmd+F` inside `#sec-terminal-live` only intercepts when focus is inside `#xterm-mount`.
- `#term-host-metrics` no longer triggers 5-second screen-reader live announcements.

**Verification Commands**:
```bash
npm run build:css
npm run build:check
node --test tests/shared/dashboard-ui.test.js tests/shared/mcp-app-panels.test.js tests/local-terminal/
```

---

### - [ ] Phase 4: High-Impact Local Terminal Features

**Goal**: Add `terminal_signal`, upgrade MCP App and Dashboard Live Terminal toolbars, and add safe fuzzy scrollback search.

**Files & Exact Changes**:
- **4.1 Add `terminal_signal` tool** (`S` / `High`, 0 new deps):
  - `src/local-terminal/tools.js` & `src/local-terminal/pty-manager.js`: Register `terminal_signal` (`sessionId`, `signal: enum['SIGINT','EOF','SIGTERM','SIGKILL']`). Send `\x03` / `ptyProc.kill('SIGINT')` for `SIGINT`, `\x04` for `EOF`, and `ptyProc.kill(sig)` / `child.kill(sig)` for `SIGTERM`/`SIGKILL`, gated by `ctx.requireApproval` and Read-Only checks.
- **4.2 Fuzzy mode in `terminal_search_scrollback`** (`M` / `Med`, 0 new deps — reuses `@leeoniya/ufuzzy ^1.0.19`):
  - `src/local-terminal/tools.js`: Add optional `mode: 'substring' | 'regex' | 'fuzzy'` using already-installed `@leeoniya/ufuzzy` for linear-time fuzzy line matching.
- **4.3 MCP App quick actions** (`M` / `High`, 0 new deps):
  - `src/local-terminal/mcp-app/app.js` & `template.html`: Add `Ctrl+C` (`\x03`), `Clear`, and a compact scrollback search/filter bar backed by `terminal_search_scrollback` in Live Output.
- **4.4 Dashboard Live Terminal toolbar upgrades** (`M` / `Med`, 0 new deps; optional `@xterm/addon-unicode11` per Decision 3):
  - `src/local-terminal/dashboard-view.js` (`:353-365`) & `src/local-terminal/xterm-client.js`: Add **Reconnect** (re-open `EventSource`), **Ctrl+C** (POST `\x03` to `/api/terminal/input`), and **Export** (`.txt` / `.cast` download from existing session buffer) toolbar buttons.

**Acceptance Criteria**:
- `terminal_signal` interrupts foreground commands (`SIGINT`) or sends `EOF` without tearing down the PTY session or losing scrollback.
- `terminal_search_scrollback` supports `mode: 'fuzzy'` in linear time via `@leeoniya/ufuzzy`.
- Dashboard Live Terminal toolbar supports Reconnect, Ctrl+C, and `.txt`/`.cast` Export.

**Verification Commands**:
```bash
node --test tests/local-terminal/
npm run check:invariants
```

---

### - [ ] Phase 5: Test Suite Hardening, Flakiness Fixes & Coverage Gaps

**Goal**: Close all 4 high-severity coverage gaps, strengthen weak PTY assertions, remove wall-clock timing flakes, consolidate duplicate mock factories, and lift `pty-supervisor-worker.js` coverage.

**Files & Exact Changes**:
- `tests/local-terminal/pty-manager.test.js`:
  - Add unit tests for `BLOCKED_CALLER_ENV_KEYS` (mixed casing, safe passthrough), `killSession` throw cleanup, `allowedShells` forwarding on elevated `terminal.pty.create`, `loadNodePty` caching, and `_reap` eviction of expired/exited sessions (`:129-144, 285-291`).
  - `:183-209`: Replace weak `typeof` assertions with `waitFor(() => readSession(...).includes('hello-pty'))`, `assert.ok(received.includes('hello-pty'))`, and assert the throwing subscriber executed without breaking other subscribers.
  - `:211-219, 264-283`: Deduplicate the timeout test and synchronize abort on first stdout chunk (`READY`) instead of a 50 ms wall-clock race.
  - `:98-103, 294`: Assert subscriber delivery on `chunks` (or remove dead array), move `EventEmitter` to top-level imports, and normalize mixed `test()`/`describe()` style.
- `tests/local-terminal/terminal.test.js`:
  - Add TOCTOU tests flipping `svc.readOnly = true` and mutating `svc.allowedShells` mid-approval (`service.js:281-286, 340-352`).
  - `:316-372`: Test `_handleExtendedRpc` missing `terminal:read` scope rejection and live-session `resources/read` (including credential redaction), `resources/subscribe`, and `resources/unsubscribe` with explicit assertions.
  - `:160-224, 482-596`: Add multi-turn `toolCalls` loop, `AbortSignal`, and exited-session `watch_until` tests for `task-agent.js`, and replace the 900 ms wall-clock `watch_until` timeout wait (`:570-575`) with a mock clock / fast interval.
  - `:106`: Remove duplicate dynamic `import` of `renderTerminalDashboardView`.
- `tests/local-terminal/tools.test.js`:
  - Consolidate duplicate `makeMockContext` (`:13-61`) and `makeTerminalHarness` (`:260-309`) into one accurate harness; fix `{ data: 'ls\n' }` → `{ input: 'ls\n' }` (`:177`).
  - Add handler unit tests for `terminal_list_presets`, `terminal_delete_preset` (including `requireApproval`), `terminal_search_scrollback` (regex timeout, fuzzy mode, >64 KiB scrollback), `terminal_export_transcript` (`asciicast` ANSI preservation + UTF-8 byte cap), `terminal_signal`, `terminal_exec_batch` (`maxTotalChars`), and `terminal_run_checks` (`params` + `cwd` validation).
- `tests/local-terminal/pty-supervisor.test.js`:
  - Add tests for oversized/invalid JSON IPC frames, `resize`/`read`/`kill` on unknown/exited session IDs, `shutdownSupervisor`, forwarded `args`, and full `BLOCKED_CALLER_ENV_KEYS` parity; replace the fixed 1,500 ms wait (`:159`) with a deterministic close promise.
- `tests/local-terminal/elevated-terminal.test.js` (`:146-152`) & `tests/security/code-review-fixes.test.js` (`:77`):
  - Wire `isActive` into `createFakeElevatedHelper()` status transitions; migrate raw `mkdtemp` at `code-review-fixes.test.js:77` to `createTempDir(prefix, t)`.

**Acceptance Criteria**:
- Zero fixed-timer abort/watch flakes in `tests/local-terminal/`.
- All 4 previously untested tools + `terminal_signal` have direct handler unit tests.
- `src/local-terminal/**` aggregate coverage reaches `>= 90% L / >= 82% B / >= 82% F`, with `pty-supervisor-worker.js` `>= 80% L / >= 75% B`.

**Verification Commands**:
```bash
node --test --experimental-test-coverage --test-coverage-include='src/local-terminal/**' tests/local-terminal/*.test.js
```

---

### - [ ] Phase 6: Documentation, Live-Browser Visual/a11y Audit & Full Verification Sweep

**Goal**: Verify live rendered `/terminal` dashboard and MCP App panel across 375 px, 768 px, and 1280 px+ viewports, sync docs/specs with new tools and security boundaries, and confirm full repo CI parity.

**Files & Checks**:
- **Live-Browser Visual & WCAG 2.2 AA Verification** (Playwright + `axe-core` at `375×812`, `768×1024`, `1280×720`):
  - Verify zero horizontal overflow on `/terminal` (especially `.xterm-toolbar`, `.xterm-search`, and `#xterm-mount` after `FitAddon.fit()`).
  - Verify `xterm.js` canvas text contrast, cursor visibility, and `WebglAddon` fallback rendering.
  - Verify `Tab`/`Shift+Tab` keyboard flow into and out of `#xterm-mount`, and `Escape` in `#xterm-search-input` returning focus cleanly.
  - Verify `src/local-terminal/mcp-app/panel.html` in light and dark host themes at `320px–375px` widths, plus `>= 44×44px` touch targets under emulated `pointer: coarse`.
- **Documentation & Spec Sync**:
  - Update `docs/` and relevant `spec/` docs for `terminal_signal`, `terminal_search_scrollback` fuzzy mode & worker timeout, `terminal_run_preset` `cwd`/approval policy, and `terminal_export_transcript` `asciicast` ANSI preservation.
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
| Phase 1 | Adding approval gating to `terminal_run_preset`/`terminal_run_checks` or redacting `resources/read` could alter existing automated workflows. | Provide explicit per-preset `autoApprove` opt-out (Decision `1a`) and clear approval metadata; keep `redactInlineCredentials` targeted to secret patterns. Rollback: `git revert` Phase 1 commit cleanly. |
| Phase 2 | Raising scrollback search/export window from 64 KiB to 256 KiB increases per-call payload size; `deletePreset` persistence changes daemon state file writes. | Enforce UTF-8 byte caps on export and bounded match caps on search; write preset state atomically. Rollback: single-commit revert. |
| Phase 3 | Shared `mcp-app-base.css` and `common.scss` edits affect sibling MCP App panels and dashboards. | Run `npm run build:check` + `tests/shared/` and visually inspect sibling panels in Phase 6. Rollback: revert SCSS/CSS + view commit together. |
| Phase 4 | Adding `terminal_signal` adds 1 MCP tool to `tools/list`; worker-thread regex offload adds minor startup latency on first search. | Gate `terminal_signal` properly under toolset profiles and reuse the warm shared `worker-pool.js`. Rollback: unregister tool / revert Phase 4 commit. |
| Phase 5 | Switching PTY I/O assertions from `typeof` to content checks could expose slow CI PTY startup if timeout is too tight. | Use generous `waitFor` polling (`3_000 ms`+) with deterministic markers (`READY`, `hello-pty`). |
| Phase 6 | Live-browser `xterm.js` WebGL/canvas audit requires a local Chromium binary and running loopback server. | Run via existing local Playwright binary; document any headless WebGL fallback behaviour clearly. |
