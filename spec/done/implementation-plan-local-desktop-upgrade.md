# Implementation Plan: Local Desktop Upgrade

## Executive Summary & Baseline

A 4-track read-only audit of Local Desktop (`src/local-desktop/**`, shared dashboard/MCP App surfaces, and `tests/local-desktop/**`) at `v3.4.0` (`13a13d8`, `00563`) identified **2 high-severity security/correctness bugs** (both breaking production tools or bypassing security gates), **11 medium-severity security/reliability defects**, **5 high-severity UI/WCAG 2.2 AA defects**, **8 zero-new-dependency feature & performance upgrades**, and **major coverage/flakiness gaps** (`desktop_click_text` at 0%, `win32-window.js` at 23.59% L / 0% F, hardcoded ports in MeshCentral integration tests, and 30.17 s suite duration).

### Baseline Metrics (`v3.4.0`, `main` @ `00563`)

- **Test command**: `node --test --experimental-test-coverage --test-coverage-include='src/local-desktop/**' tests/local-desktop/*.test.js`
- **Test result**: 149 passed, 0 failed, 0 cancelled, 1 skipped (`win32-window` on Linux), 0 todo across 18 suites in 30.17 s (`30,167.41 ms`, driven by `meshcentral-manager.test.js` 9.54 s, `meshcentral.test.js` 6.07 s, `meshcentral-dashboard.test.js` 4.78 s).
- **Aggregate Local Desktop coverage**: **87.91% lines / 78.60% branches / 81.61% functions**.
- **Notable per-file coverage gaps**:
  - `win32-window.js`: **23.59% L** / 100.00% B / **0.00% F**
  - `hud-worker.js`: **60.65% L** / 91.41% B / 92.31% F
  - `tools.js`: **71.87% L** / **69.03% B** / **62.26% F** (`desktop_click_text` 0%)
  - `input-win32.js`: **73.83% L** / 78.00% B / 80.00% F
  - `meshcentral-manager.js`: 82.95% L / **69.08% B** / **68.42% F**
  - `hud-overlay.js`: 86.26% L / **71.79% B** / **65.38% F**
  - `ui-tree.js`: 94.44% L / **66.23% B** / 88.89% F
  - `input-darwin.js`: 95.01% L / **67.57% B** / 96.00% F
  - `input-x11.js`: 91.44% L / **69.84% B** / 83.33% F
  - `task-agent.js`: 90.96% L / **69.59% B** / 90.32% F

### Deduplicated Finding Summary

| Track | High | Medium | Low | Highlights |
| --- | ---: | ---: | ---: | --- |
| A: Code, Security, Reliability & Perf | 2 | 11 | 8 | `desktop_click_text` broken + fails open + skips `readOnly`/`allowDesktopInput`, `allowWindowControl` omitted from `getDesktopSecurity()` (breaks `window_batch_manage` & skips TOCTOU), `abortAll` mutex race, batch hotkey pre-flight bypass, 5-min broad batch grant, `_probeLocalNodeBestEffort` env leak, `revokeAllShares` partial abort, OCR/capture missing timeouts, `ui-tree.js` macOS JSON injection & Win32 `Rect.Empty` overflow, `hud-overlay` worker leak |
| B: Test Suite Audit | 3 | 5 | 4 | `desktop_click_text` 0% covered, `win32-window.js` 23.59% L / 0% F, `mcp-app/app.js` substring-only checks, hardcoded ports (`19131–19353`) in MeshCentral E2E tests, `setTimeout(10/15/20)` timing races, 3 slow ~3 s manager tests, `globalThis.setTimeout` monkey-patch |
| C: UI/UX, Accessibility & Mobile | 5 | 8 | 3 | Missing `aria-label` on `<=640px` Service Status icon buttons, missing `44×44px` coarse-pointer & `>=24px` baseline in `mcp-app-base.css`, unconfirmed/identical `Revoke` buttons in MCP App, missing `aria-live` on `#clip-preview` & status transitions, clipped `.tool-toggle-item.pill` switch tap target + missing `.lightbox-close`/input coarse-pointer rules, misleading Read-Only description, missing `<main>` landmark & `aria-describedby` |
| D: Feature & OSS Discovery | — | — | — | 8 ranked **zero-new-dep** improvements: fix `desktop_click_text`, fix defeated 5 s display cache + skip `node-screenshots` PNG round-trip, expose `webp` + emit `__imageBlock` in `desktop_snapshot`, `screen_ocr` crop/word boxes + `terminateOcrWorkers()`, `window_batch_manage` elevated parity + min/max/restore, deepen `ui-tree.js` + `windowTitle` filtering, horizontal scroll (`deltaX`) + X11 non-ASCII fallback & `XCloseDisplay`, MCP App version sync & quick actions |

---

## Assumptions & Resolved Defaults

### Signed-Off Architectural Decisions (No Open Blockers)

1. **`clipboard_read` & `screen_ocr` credential redaction (`1a` — Signed Off)**: Apply `redactInlineCredentials(...)` by default on `clipboard_read` and `screen_ocr` outputs, with an explicit opt-in operator toggle (or `redact: false` behind approval) when raw text is genuinely needed.
2. **`desktop_input_batch` approval grant scope (`2b` — Signed Off)**: Keep 5-minute grants (`grantable: !isElevated`, `maxGrantTtlMs: 300_000`) for non-elevated `desktop_input_batch` calls to minimise approval friction during multi-step GUI automation.
3. **`POST /api/desktop/remote/{revoke,revoke-all,restart}` trust boundary (`3b` — Signed Off)**: Allow allowlisted LAN hosts to call `revoke`, `revoke-all`, and `restart` for remote emergency kill-switch use, keeping `launch`, `install-agent`, and `uninstall-agent` loopback-restricted (and document/test this intentional boundary explicitly).

### Resolved Defaults

- **Zero new dependencies**: All 8 Phase 4 feature and performance upgrades reuse existing `package.json` dependencies (`sharp`, `koffi`, `tesseract.js`, `xxhash-wasm`, `node-screenshots`, `clipboardy`, `zod`) and built-in Node/OS APIs.
- **Scope**: `src/local-desktop/**`, `tests/local-desktop/**`, plus strictly minimal shared files directly implicated (`src/shared/dashboard-server.js`, `src/shared/service-dashboard-helpers.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`).
- **Backwards compatibility**: Keep existing tool names and core JSON shapes intact; `webp` format, `screen_ocr` `region`/`activeWindowOnly`/`includeBoxes`, `minimize`/`maximize`/`restore`, and `deltaX` scroll are strictly additive.
- **Coverage bar**: Lift `src/local-desktop/**` aggregate coverage from `87.91% L / 78.60% B / 81.61% F` to `>= 90% L / >= 83% B / >= 86% F`, raising `tools.js` above `82%` lines and `win32-window.js` above `75%` lines via mock-binding tests.

---

## Ordered Atomic Phases

### - [ ] Phase 1: Security, Auth Gates, Input Safety & Redaction Hardening

**Goal**: Fix both high-severity security/correctness bugs (`desktop_click_text` and `allowWindowControl`), close batch hotkey/grant gaps, scrub subprocess env/clipboard/OCR leaks, and harden MeshCentral/dashboard routes.

**Files & Exact Changes**:
- `src/local-desktop/tools.js` (`:1518-1561`) & `src/local-desktop/service.js` (`:494-509`):
  - Fix `desktop_click_text`: gate on `sec.readOnly` and `sec.allowDesktopInput` both before and after approval; fail closed when `ctx.approvalRequired !== false && !ctx.requestApproval`; pass structured `{ text, matchMode, button, target: target.name, role: target.role, x: target.x, y: target.y }` as `args` to `ctx.requestApproval`; resolve `providers.input ?? ctx?.inputAdapter`; pass `coordinateSpace: 'screen'`; call `invalidateUiTreeCache()` after clicking; hide `desktop_click_text` in `_isToolVisible` when `!this.allowDesktopInput`.
- `src/local-desktop/service.js` (`:433-441`) & `src/local-desktop/tools.js` (`:1034, 1111, 1401-1470`):
  - Populate `allowWindowControl` explicitly in `getDesktopSecurity()`, standardize `window_focus`, `window_resize`, and `window_batch_manage` on `if (!sec.allowWindowControl)`, route `window_batch_manage` through `ctx.elevatedHelper` on Windows, and add post-approval TOCTOU re-checks for `readOnly` and `allowWindowControl`.
- `src/local-desktop/input-adapter.js` (`:121-132, 491-495`):
  - Simulate held keys across batch steps inside `validateBatchSteps` and call `isBlockedHotkey` against them so `down('win')` + `press('l')` is rejected in pre-flight before prompting approval.
  - Serialize `releaseAllHeld()` inside `abortAll()` under `this._withMutex(...)` after aborting `this._activeAbort`.
- `src/local-desktop/meshcentral-manager.js` (`:1126-1135`) & `src/local-desktop/meshctrl-client.js` (`:163, 918-933, 1207-1226`):
  - Pass `env: buildMinimalSubprocessEnv()` in `_probeLocalNodeBestEffort`.
  - Validate `groupId` in `downloadAgent` against `/^[0-9a-f]{64}$/i` + `assertSafeCliArg`.
  - Prefer exact FQDN or node-ID match when domain is present in `isLocalHostDevice`.
  - Wrap each share removal inside `revokeAllShares` in `try/catch` so one failure never leaves remaining active shares unrevoked.
- `src/local-desktop/tools.js` (`:580-610, 1252-1269`) & `src/local-desktop/remote-desktop-tools.js` (`:1032`):
  - Apply `redactInlineCredentials(...)` by default to `clipboard_read` and `screen_ocr` outputs, with an explicit opt-in raw toggle/approval override (Decision `1a`).
  - Redact only sensitive query-string keys (`token`, `key`, `auth`, `sig`, `code`, `secret`) in `remote_desktop_open_url` approval summaries so routing/redirect params remain visible to the operator.
- `src/shared/dashboard-server.js` (`:3850-3867, 3955-3991`):
  - Document and test the intentional LAN kill-switch allowance on `POST /api/desktop/remote/{revoke,revoke-all,restart}` while verifying `launch`/`install-agent`/`uninstall-agent` remain loopback-restricted (Decision `3b`).

**Acceptance Criteria**:
- `desktop_click_text` works end-to-end with `ctx.inputAdapter`, enforces `readOnly`/`allowDesktopInput`/fail-closed approval, and hides when input is disabled.
- `window_batch_manage` works when `allowWindowControl` is true, rejects when false, and re-checks post-approval.
- Batch `down('win')` + `press('l')` fails pre-flight validation; `abortAll` does not race with `_heldKeys`/`_heldButtons`.
- `revokeAllShares` continues revoking remaining shares if one fails; `_probeLocalNodeBestEffort` uses minimal scrubbed env.

**Verification Commands**:
```bash
node --test tests/local-desktop/desktop.test.js tests/local-desktop/input-adapter.test.js tests/local-desktop/meshcentral-hardening.test.js tests/local-desktop/remote-desktop-tools.test.js
npm run check:invariants
```

---

### - [ ] Phase 2: Reliability, Resource-Leak & Cross-Platform Correctness Fixes

**Goal**: Fix OCR/capture/HUD worker leaks and missing timeouts, defeat dead display caching, fix `ui-tree.js` crashes/escaping bugs, and clean up Win32/macOS/X11 edge cases.

**Files & Exact Changes**:
- `src/local-desktop/tools.js` (`:111-206, 461, 485-545, 566, 752, 1298-1325`) & `src/local-desktop/service.js` (`:346-353`):
  - Memoize the `loadScreenshotDesktop()` provider promise at module/factory scope so `withDisplayCache` (`DISPLAY_CACHE_TTL_MS = 5_000`) actually persists across calls (retaining `.invalidate()` on error).
  - Add raw RGBA fast path for `node-screenshots` when available to eliminate redundant PNG encode/decode.
  - Enforce bounded capture timeout + abort check on `scr.capture(...)`, and throw/warn explicitly when a requested `opts.screen` ID matches no monitor (no silent fallback to `monitors[0]`).
  - Add bounded timeouts to `createWorker()` and `worker.recognize()` (terminating/evicting hung OCR workers), and call `await terminateOcrWorkers()` in `LocalDesktopService.stop()`.
  - Fix `desktop_snapshot` to hash raw pixels and store actual `width`/`height` in `lastFrameByKey` (not `height: 0`).
- `src/local-desktop/hud-overlay.js` (`:172-186`):
  - Retain worker reference on `'escaped'` / `'error'` messages and call `worker.terminate()` (with short grace timeout) before clearing `this._worker`.
- `src/local-desktop/ui-tree.js` (`:173, 204-217, 235-244`):
  - Guard `[double]::IsFinite($r.X)` on Win32 before casting to `[int]` (prevents `Rect.Empty` overflow on off-screen controls).
  - Escape/JSON-encode `winTitle` safely on macOS (e.g. JXA/JSON serializer) so quotes/backslashes/newlines never break `JSON.parse`.
- `src/local-desktop/win32-window.js` (`:58-60`), `src/local-desktop/input-darwin.js` (`:300-318, 385-399`), `src/local-desktop/input-x11.js` (`:125`), `src/local-desktop/meshctrl-client.js` (`:625-642`):
  - Clear cached `loadWin32Api()` promise on transient rejection so subsequent calls can retry.
  - Query per-display backing scale factor and live pointer coords on macOS in mixed-DPI setups.
  - Expose `dispose()` in `input-x11.js` calling `XCloseDisplay`.
  - Align `listDevices()` TTL caching with its JSDoc (or update JSDoc).

**Acceptance Criteria**:
- Repeated `screen_displays` calls within 5 s hit the display cache; mismatched `screen` IDs fail loudly.
- Hung OCR workers time out and are evicted; `service.stop()` terminates all warm OCR workers cleanly.
- `hud-overlay.js` never leaks a worker thread on `'error'`/`'escaped'`.
- `ui-tree.js` handles Win32 off-screen `Rect.Empty` and macOS window titles containing `"` / `\` / newlines without throwing.

**Verification Commands**:
```bash
node --test tests/local-desktop/desktop.test.js tests/local-desktop/hud-overlay.test.js tests/local-desktop/input-adapter.test.js
```

---

### - [ ] Phase 3: Shared Dashboard UI, WCAG 2.2 AA & Mobile Responsiveness

**Goal**: Fix all 5 high-severity accessibility/touch-target defects across `/desktop`, shared Service Status/Lightbox components, and the Local Desktop MCP App panel.

**Files & Exact Changes**:
- `src/shared/service-dashboard-helpers.js` (`:730-732`):
  - Add explicit `aria-label` (`Reload ${label}`, `Restart ${label}`, `${repairLabel} ${label}`) to Service Status buttons so icon-only mobile (`<=640px`) buttons retain accessible names.
- `src/shared/mcp-app-base.css` (`:1-21, 139-194`):
  - Declare light tokens on `:root` as default (overridden by dark media/theme) so `.muted` hits `6.87:1` when `data-theme` is unset.
  - Enforce `min-height: 24px` desktop baseline on `button.sm`, add `@media (pointer: coarse)` `min-height: 44px` on `button`, `button.sm`, `input`, `select`, `.tab-btn`, and `@media (max-width: 640px)` `font-size: 16px` on form controls.
  - Extend `:focus-visible` selector to include `a` and `[tabindex]`, add `flex-wrap: wrap` to `.clip-bar`, and add `.safety-row` utility class.
- `src/shared/css/common.scss` (`:1587-1621, 3606-3623, 5066-5112`) & recompile CSS:
  - Add `.tool-toggle-item.pill` `min-height: 44px` (without clipping switch pseudo-elements) and allow `.tool-toggle-item.pill .mono` to wrap on `<=640px`.
  - Add `.lightbox-close` to coarse-pointer `44×44px` block (`:5090-5099`) and text/number/search/password inputs to `:5066-5078`.
  - Align native `<dialog class="lightbox">` viewport reset (`width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; border: 0;`) with `.lmcp-modal-backdrop`.
- `src/local-desktop/dashboard-view.js` (`:280-292, 748-751, 800-907, 974-987, 1020-1134`):
  - `:808`: Update Read-Only Mode description to `"Blocks writing to the system clipboard and desktop mouse/keyboard input."`.
  - `:800-845`: Convert first 4 Security Settings toggles to `.grid-2col` and drop redundant single-item `.toggle-list` wrappers.
  - `:804-907, 1020-1130`: Link `.field-desc` elements via `id` + `aria-describedby`.
  - `:749, 975-987`: Render concise inline status note explaining disabled Remote Plugin actions instead of relying on unreachable `data-tooltip` on disabled buttons; consolidate duplicate Overview/Remote Plugin actions.
  - `:280-292, 1093-1134`: Show `"Unsaved changes — click Save & Restart"` dirty indicator in `Plugin Settings` and use amber `--warn` + icon instead of red error styling for active-risk toggles.
- `src/local-desktop/mcp-app/template.html` (`:25-27, 71-105`) & `src/local-desktop/mcp-app/app.js` (`:76-81, 142, 177-202, 213, 231-244, 253-255, 286`):
  - Wrap tab panels in `<main>`, add `tabindex="0"` to `#panel-overview`, add `role="region" aria-label="Clipboard preview" aria-live="polite"` on `#clip-preview`, and announce `DISCONNECTED`/`ERROR`/`OFFLINE` transitions.
  - Give each `Revoke` button a unique `aria-label` (`Revoke session ${sid || sh.name || 'Guest'}`) and gate behind two-step inline confirmation.
  - Add `tabindex="0" role="region" aria-label="Active Remote Sessions"` on `.table-wrap`, replace inline row style with `.safety-row`, set `disabled` + `aria-busy="true"` on `#btn-refresh` during load, and sync hardcoded `version: '3.2.0'` to `3.4.0`.

**Acceptance Criteria**:
- All mobile icon buttons, MCP App controls, `.tool-toggle-item.pill` switches, inputs, and `.lightbox-close` satisfy WCAG 2.2 AA accessible names and `44×44px` coarse-pointer targets.
- MCP App `Revoke` requires confirmation and announces unique session labels.
- `<main>`, `aria-live`, and `aria-describedby` semantics are complete across dashboard and MCP App.

**Verification Commands**:
```bash
npm run build:css
npm run build:check
node --test tests/shared/dashboard-ui.test.js tests/shared/mcp-app-panels.test.js tests/local-desktop/desktop.test.js
```

---

### - [ ] Phase 4: Zero-New-Dep High-Impact Local Desktop Features

**Goal**: Unlock unreachable/incomplete capabilities across capture, OCR, window control, UI Automation trees, horizontal scrolling, and MCP App quick actions without adding any new npm packages.

**Files & Exact Changes**:
- **4.1 Expose `webp` in `screen_capture` & emit `__imageBlock` in `desktop_snapshot`** (`S` / `High`):
  - `src/local-desktop/tools.js:677, 712, 1326-1332`: Add `'webp'` to `screen_capture` schemas; emit `__imageBlock` from `desktop_snapshot` when `includeScreenshot: true` (matching `screen_capture` + `service.js:627-639`) instead of embedding raw `dataBase64` in JSON text.
- **4.2 Upgrade `screen_ocr` with `region`, `activeWindowOnly` & `includeBoxes`** (`S–M` / `High`):
  - `src/local-desktop/tools.js:513-518, 963-999`: Support cropping before OCR (reusing `screen_capture` crop helpers) and returning Tesseract word/line bounding boxes when `includeBoxes: true`.
- **4.3 Add `minimize`, `maximize`, `restore` to window control** (`M` / `Med`):
  - `src/local-desktop/win32-window.js:46, 267` & `src/local-desktop/tools.js`: Expose `SW_MINIMIZE = 6`, `SW_MAXIMIZE = 3`, `SW_RESTORE = 9` on Win32 (and `wmctrl`/`xdotool` equivalents on Linux).
- **4.4 Honour `windowTitle` & deepen cross-platform `ui-tree.js` traversal** (`M–L` / `High`):
  - `src/local-desktop/ui-tree.js:173, 204-273`: Filter by `windowTitle` across Win32/macOS/Linux backends and add bounded recursive child/bounds extraction.
- **4.5 Horizontal mouse scroll (`deltaX`) & X11 non-ASCII fallback** (`M` / `Med`):
  - `src/local-desktop/input-tools.js:38`, `input-adapter.js`, `input-win32.js` (`MOUSEEVENTF_HWHEEL = 0x01000`), `input-darwin.js` (`CGEventCreateScrollWheelEvent` wheel count `2`), `input-x11.js` (buttons `6`/`7` + clipboard-paste fallback or actionable hint for unmapped non-ASCII keysyms).
- **4.6 MCP App quick preview & window-switcher actions** (`M` / `Med`):
  - `src/local-desktop/mcp-app/app.js` & `template.html`: Add lightweight screenshot preview and window-focus quick actions backed by existing `screen_capture` / `window_list` / `window_focus` tools, and rebuild `panel.html`.

**Acceptance Criteria**:
- `screen_capture` accepts `format: 'webp'`; `desktop_snapshot` returns `__imageBlock` cleanly.
- `screen_ocr` crops by `region` / `activeWindowOnly` and returns bounding boxes when `includeBoxes: true`.
- `window_batch_manage` / window tools support `minimize`, `maximize`, and `restore`.
- `desktop_mouse` supports horizontal `deltaX` across Win32, macOS, and X11.

**Verification Commands**:
```bash
npm run build:check
node --test tests/local-desktop/
npm run check:invariants
```

---

### - [ ] Phase 5: Test Suite Hardening, Flakiness Fixes & Coverage Gaps

**Goal**: Close 0% coverage on `desktop_click_text`, lift `win32-window.js` and `tools.js` coverage via injectable bindings, remove hardcoded ports and timing sleeps, speed up slow MeshCentral tests, and clean up suite layout.

**Files & Exact Changes**:
- **Cover `desktop_click_text` & `tools.js` gaps** (`tests/local-desktop/desktop.test.js` or new `tests/local-desktop/ui-tree.test.js`):
  - Test `desktop_click_text` (unsupported tree, 0 matches, ambiguous multi-match, approval denial, fail-closed missing approval, `readOnly`/`allowDesktopInput` blocks, left/right/double click dispatch, cache invalidation).
  - Inject `execFileFn` / OCR worker factory hooks to cover `listDisplays` caching, macOS/Linux window control, `screen_ocr` crop/boxes/timeout, and `terminateOcrWorkers()` on `stop()`.
- **Add cross-platform mock-binding tests for `win32-window.js`, `input-win32.js`, and `hud-worker.js`**:
  - Add injectable `loadKoffiFn` to `win32-window.js` and test UTF-16 decoding, process name resolution, handle matching, focus/resize/min/max/restore, and error retry.
  - Add injected `koffi`/`parentPort` unit tests for `input-win32.js:188-276` and the extracted `hud-worker.js` message state machine.
- **Add behavioral DOM tests for `src/local-desktop/mcp-app/app.js`** (replacing substring-only checks at `tests/local-desktop/desktop.test.js:1170-1198`):
  - Verify state hydration, safety-toggle updates, two-step `Revoke` confirmation, `aria-live` updates, and XSS-safe rendering.
- **Eliminate port/timer flakes & slow sleeps**:
  - Replace hardcoded ports (`19131–19133`, `19231–19233`, `19331–19333`, `19341–19343`, `19351–19353`) in `meshcentral-dashboard.test.js`, `meshcentral-manager.test.js`, and `meshcentral.test.js` with ephemeral `getFreePort()` / port `0`.
  - Replace fixed `setTimeout(..., 10|15|20)` sleeps in `remote-desktop-synthetic.test.js`, `meshcentral-hardening.test.js`, `meshcentral.test.js`, and `input-adapter.test.js` with deterministic deferred promises / event signals.
  - Inject shorter timeouts/fake timers into the 3 slow ~3 s `meshcentral-manager.test.js` tests (`:99, 231, 341`) and cover uncovered manager error/state-transition branches.
  - Inject `setTimeoutFn` into `DesktopHudController` instead of monkey-patching `globalThis.setTimeout` (`hud-overlay.test.js:117-160`).
- **Suite layout & platform visibility**:
  - Split appended branch-coverage suites into focused files (`meshagent-installer.test.js`, `meshctrl-client.test.js`, `task-agent.test.js`) and convert silent `if (process.platform !== 'win32')` guards into explicit `{ skip: process.platform === 'win32' }` subtests.

**Acceptance Criteria**:
- Zero hardcoded ports (`19131–19353`) and zero `globalThis.setTimeout` monkey-patches in `tests/local-desktop/`.
- `src/local-desktop/**` aggregate coverage reaches `>= 90% L / >= 83% B / >= 86% F`, with `desktop_click_text` `>= 90%`, `tools.js` `>= 82% L`, and `win32-window.js` `>= 75% L`.
- Total `tests/local-desktop/` runtime drops below `15 s`.

**Verification Commands**:
```bash
node --test --experimental-test-coverage --test-coverage-include='src/local-desktop/**' tests/local-desktop/*.test.js
```

---

### - [ ] Phase 6: Documentation, Live-Browser Visual/a11y Audit & Full Verification Sweep

**Goal**: Verify live rendered `/desktop` dashboard and MCP App panel at 375 px, 768 px, and 1280 px+, sync docs/specs, and confirm full repo CI parity.

**Files & Checks**:
- **Live-Browser Visual & WCAG 2.2 AA Verification** (Playwright + `axe-core` at `375×812`, `768×1024`, `1280×720`):
  - Verify `.topbar` truncation at 375 px, `.table-wrap` right-edge fade mask over `Revoke`, native `<dialog class="lightbox">` viewport/backdrop alignment, and `uPlot` sparkline contrast.
  - Verify zero `axe-core` critical/serious violations and `>= 44×44px` touch targets under emulated `pointer: coarse`.
- **Documentation & Spec Sync**:
  - Update `docs/` and relevant `spec/` docs for `desktop_click_text`, `allowWindowControl`, `screen_capture` `webp`, `screen_ocr` crop/boxes, horizontal scroll `deltaX`, and clipboard/OCR redaction policy.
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
| Phase 1 | Fixing `allowWindowControl` and enabling default clipboard/OCR redaction (`1a`) changes runtime behaviour for callers expecting raw secrets. | Clearly document defaults and provide explicit opt-out toggles where signed off; verify all `tests/shared/orchestrator.test.js` assertions. Rollback: `git revert` Phase 1 cleanly. |
| Phase 2 | Switching `node-screenshots` to raw RGBA or adding OCR/capture timeouts could surface platform-specific API quirks on Windows/macOS. | Feature-detect `toRaw` and fall back safely to `toPng()`; use generous configurable default timeouts (e.g., `15–30 s`). Rollback: single-commit revert. |
| Phase 3 | Shared `common.scss`, `mcp-app-base.css`, and `service-dashboard-helpers.js` edits affect sibling services. | Run `npm run build:check` + `tests/shared/` and visually inspect sibling panels/dashboards in Phase 6. Rollback: revert SCSS/CSS + shared helper commit together. |
| Phase 4 | Switching `desktop_snapshot` from inline `dataBase64` JSON to `__imageBlock` alters response shape for callers parsing JSON base64 directly. | Keep image metadata (`width`, `height`, `hash`, `unchanged`) in `structuredContent` and document `__imageBlock` parity with `screen_capture`. Rollback: revert Phase 4 commit. |
| Phase 5 | Splitting branch-coverage suites or adding Win32 mock-binding hooks touches `win32-window.js` exports. | Keep default exports backwards-compatible and verify `tests/shared/` references. |
| Phase 6 | Live-browser Playwright/axe audit requires a local Chromium binary and running loopback server. | Run via existing local Playwright binary; document any headless OS-specific skips clearly. |
