# Implementation Plan — Dashboard UI/UX, Toggle Redraws, Mobile & Accessibility Remediation

**Date:** 2026-12-27  
**Baseline:** `main` at `00540` (`e954d3b0a74bb823e4c708e9737c37a9730be3e9`, release `v3.2.0`)  
**Scope:** Shared Dashboard (`/`), Developer Hub (`/hub`), API Docs, Playground, all 9 service dashboards, `src/shared/dashboard-shell.js`, `src/shared/service-dashboard-helpers.js`, `src/shared/dashboard-icons.js`, `src/shared/dashboard-ui.js`, and `src/shared/css/common.scss`.

---

## Executive Summary

A three-track frontend audit covering (1) cross-service UI/UX consistency and shared-component reuse, (2) toggle buttons, switch redraws, rollback/in-flight guards, and Idiomorph morph safety, and (3) mobile responsiveness and WCAG 2.1 AA accessibility identified concrete bugs, contrast failures, touch-target gaps, listener leaks across partial morphs, and opportunities to consolidate duplicated helpers and styles.

This plan groups all fixes into three sequential, CI-verified phases:

| Phase | Commit | Focus | Key Outcomes |
| :--- | :--- | :--- | :--- |
| **Phase A** | `00541` | High-severity runtime bugs, WCAG AA contrast, mobile grids, touch targets & mismatched ARIA labels | Fix broken `/browser` enable toggle (`ReferenceError`), loopback-locked elevated toggle override, 4 mismatched `<table aria-label>`s, duplicate repair button/label drift, `.pill.disabled` contrast failure, 6 `<44px` coarse-pointer targets, and bare `1fr` mobile grid overflows. |
| **Phase B** | `00542` | Toggle redraws, rollback/in-flight guards & Idiomorph morph safety | Fix stale `.tool-toggle-item.disabled` on `/browser` RO toggle, optimistic RO/pause/elevated/service redraws, `prevDisabled` & parent-RO preservation in `finally` blocks, `WeakSet` listener guards in `dashboard-shell.js` and modal views, open `<dialog open>` morph protection, and `lmcp:view-refreshed` post-render ordering. |
| **Phase C** | `00543` | Shared component reuse, live regions & CSS/JS polish | Add `role="status" aria-live="polite"` / `role="alert"` live regions, adopt `renderFormModalErrorHtml`, `ICONS.chevronUp`/`chevronDown`, `renderTableWrapHtml`, and `window.lmcpEmptyTableRow`, consolidate split `.audit-summary-text`/`.status-set` SCSS rules, and replace inline `style.display` toggles with `.hidden`. |

---

## Phase A — High-Severity Bugs, Contrast, Mobile Grids & Touch Targets (`00541`)

### A1. Broken `/browser` Enable/Disable Toggle (`ReferenceError`)
- **File:** `src/shared/dashboard-ui.js:1528`
- **Issue:** `#btn-browser-toggle` calls undefined `render(state);` after `POST /api/services/browser/enable` succeeds, throwing a `ReferenceError` that jumps to `catch`, rolls back the toggle, and displays a false error toast.
- **Fix:** Replace `render(state);` with `renderState();`.

### A2. Loopback-Locked Elevated Toggle Re-Enabled by State Sync
- **File:** `src/shared/shared-dashboard-view.js:1323`
- **Issue:** `applySharedState` sets `elevBtn.disabled = svcRo;`, ignoring `data-loopback-locked="true"` when a service is locked to loopback.
- **Fix:** Set `elevBtn.disabled = svcRo || elevBtn.getAttribute('data-loopback-locked') === 'true';`.

### A3. Four Mismatched `<table aria-label>` Attributes
- **Files:**
  - `src/local-connector/dashboard-view.js:952`: `"Connector actions"` inside `region aria-label="External MCP Servers"` → `"External MCP Servers"`.
  - `src/local-connector/dashboard-view.js:1009`: `"OpenAPI endpoints"` inside `region aria-label="Built-in Presets"` → `"Built-in Presets"`.
  - `src/local-desktop/dashboard-view.js:962`: `"Connected remote devices"` inside `region aria-label="Active Remote Sessions"` → `"Active Remote Sessions"`.
  - `src/local-automation/dashboard-view.js:534`: `"Saved workflow snapshots"` inside `region aria-label="Recent Tool Calls for Macro Builder"` → `"Recent Tool Calls for Macro Builder"`.

### A4. Duplicate `self-repair-service` Controls & Label Drift
- **Files:** `src/local-download/dashboard-view.js:706,734`, `src/local-desktop/dashboard-view.js:711,720,731,949`, `src/local-folder/dashboard-view.js:356`
- **Issue:** `local-download` renders two identical `data-action="self-repair-service" data-service="download"` buttons (`Repair` in Service Status and `Self-Repair` in Downloader Plugin), `local-desktop` repeats `self-repair-service` three times, and `repairLabel` drifts between `'Self-Repair'` (`folder`, `desktop`) and `'Repair'` (all other 7 services).
- **Fix:** Deduplicate redundant plugin-card repair buttons where not required by error-state tests, and standardise `repairLabel` to `'Repair'` (updating any affected unit test expectations explicitly if safe).

### A5. WCAG AA Contrast Failure on `.pill.disabled`
- **File:** `src/shared/css/common.scss:317-321`
- **Issue:** `.pill.disabled` applies `opacity: 0.48` on `--muted` (`#93a3ba`) over `--surface` (`#131924`), yielding ~2.56:1 contrast (fails WCAG 2.1 AA 4.5:1).
- **Fix:** Replace `opacity: 0.48` with explicit muted surface/border/text styling (`background: transparent; border-color: var(--border); color: var(--muted); opacity: 1;`) so text meets ≥ 4.5:1 contrast while remaining visually distinct from active pills.

### A6. Coarse-Pointer Touch Targets (`< 44px`)
- **File:** `src/shared/css/common.scss:4817-4858`
- **Issue:** `@media (pointer: coarse)` omits 6 interactive controls that fall below 44×44 CSS px: `.audit-payload-link`, `.inline-test-close`, `.fallback-arrows button`, `.hub-tab`, `.setup-compact-summary`, and `.lmcp-section-drawer-item`.
- **Fix:** Add `min-height: 44px` to all 6 selectors inside `@media (pointer: coarse)` (and `min-width: 44px` on `.inline-test-close` and `.fallback-arrows button`).

### A7. Mobile Grid `1fr` Overflow, Long Diff Titles & DAG Focus Ring
- **File:** `src/shared/css/common.scss`
- **Fix:**
  - Replace bare `1fr` tracks with `minmax(0, 1fr)` on `.dl-add-bar`, `.grid-3col`, `.grid-2col-sm`, `.grid-2col`, `.url-row` (`<=640px`), and `.hub-quick-links` (`<=420px`).
  - Add `overflow-wrap: anywhere` to `.lmcp-diff-title`.
  - Allow `.url-val` to wrap or scroll cleanly on `<=640px`.
  - Add a distinct `:focus-visible` outline (`outline: 2px solid var(--accent); outline-offset: 2px`) on `.lmcp-dag-node`.

### A8. Phase A Verification
- Run `npm run build`, Prettier, `npm run build:check`, `npm run check:invariants`, `npm run lint`, `npm run format:check`, `npm run typecheck`.
- Add regression unit tests in `tests/shared/dashboard-ui.test.js` and `tests/shared/shared-dashboard-view.test.js`.
- Push commit `00541` via Python Git Data API and verify 4/4 GitHub Actions CI matrix jobs pass.

---

## Phase B — Toggle Redraws, Rollback/In-Flight Guards & Idiomorph Morph Safety (`00542`)

### B1. `/browser` Dashboard Toggle Redraw & In-Flight Guards
- **File:** `src/shared/dashboard-ui.js`
- **Fixes:**
  - `applyBrowserReadOnlyCard` (`L1438-1455`): Change `if (item && next) item.classList.add('disabled')` to `if (item) item.classList.toggle('disabled', Boolean(next))` so turning Read-Only Mode off clears stale `.disabled` styling.
  - `wireAutoSave` (`L839-874`) and `toggle-tool-group` (`L1213-1254`): Add in-flight `disabled = true` / `finally` restoration guards to prevent double-submission races.

### B2. Shared Dashboard Toggle Redraws, Ordering & Guards
- **File:** `src/shared/shared-dashboard-view.js`
- **Fixes:**
  - `refreshSharedView` (`L875-884`, `L958-965`): Dispatch `lmcp:view-refreshed` *after* `renderSharedProviderGrids()` and `renderSharedConnector()` complete.
  - `toggle-global-setting` (`readOnlyMode`, `L1635-1676`): Optimistically disable/restore `[data-action="toggle-elevated"]` while respecting `data-loopback-locked="true"`.
  - `toggle-pause` (`L1621-1625`): Optimistically update `#global-paused-banner` visibility/state and roll back on error.
  - `toggle-funnel` (`L1626-1630`): Refresh canonical `'sec-shared-connector'` instead of non-canonical `'sec-tunnel-link'`.
  - `set-startup` (`L1988`): Preserve and restore `prevDisabled` in `finally`.
  - `data-shared-setting` (`L2012-2025`): Track `el.dataset.prevValue` instead of stale `el.defaultValue` for rollback.
  - `toggleProviderEnabled` (`L2759-2785`) and `toggle-webhook-event` (`L1940-1966`): Add in-flight disable guards.

### B3. Service Dashboard Helper Toggle Redraws & Guards
- **File:** `src/shared/service-dashboard-helpers.js`
- **Fixes:**
  - `applyReadOnlyOverviewState` (`L1982-2015`): Optimistically toggle write-tool `.tool-toggle-item.disabled` state and restore cleanly on rollback.
  - `lmcp:view-refreshed` listener (`L1643-1646`): Invoke `syncTaskAgentInputs()` so task-agent toggle controls stay in sync after partial morphs.
  - `toggle-tool-group` (`L2321-2359`): Preserve parent Read-Only gating in `finally` and roll back only tools captured in `prevStates`.
  - `data-autosave-key` (`L2360-2388`), `toggle-readonly-btn` (`L2487-2504`), and `toggle-service` (`L2511-2599`): Preserve `prevDisabled` / Global RO gating in `finally`, and fix class name `'btn-danger-hover'` at `L2542`.
  - `dismiss-setup`, `reopen-setup`, `setup-step` (`L2651-2687`): Add in-flight disable guards.

### B4. Idiomorph Morph Safety & Service-Specific Toggle Guards
- **Files:**
  - `src/shared/dashboard-shell.js:1216-1251`: Replace `data-collapse-bound="1"` / `data-no-toggle-bound="1"` DOM attributes (which Idiomorph strips during morphs) with `WeakSet`s so listeners are never duplicated.
  - `src/local-ssh/dashboard-view.js:535-581`, `src/local-db/dashboard-view.js:254-288`, `src/local-connector/dashboard-view.js:354-411`: Replace `dataset.lmcpBound`/`dataset.lmcpCloseBound` with `WeakSet`s and skip morphing open `<dialog open>` elements.
  - `src/local-automation/dashboard-view.js:474-526,657-668,1091-1097`: Add `data-idiomorph-ignore="true"` to `#wf-output-preview`, skip morphing while `#wf-webhook-secret-dialog` is open, and remove redundant nested IDs from `refreshSectionIds`.
  - `src/local-desktop/dashboard-view.js:368-376,1240,1324,1421,1446`, `src/local-folder/dashboard-view.js:667`, `src/local-ssh/dashboard-view.js:618`, `src/local-terminal/dashboard-view.js:870`, `src/local-download/dashboard-view.js:438-445,501-523,1102-1339`: Call `loadRemoteDevices()` on `lmcp:view-refreshed` in `local-desktop`, preserve `prevDisabled`/parent gating in `finally` blocks, and decouple `local-download` danger-state rollback.

### B5. Phase B Verification
- Add regression unit tests for morph safety, RO rollback, and in-flight guards.
- Run Prettier, `npm run build:check`, `npm run check:invariants`, `npm run lint`, `npm run format:check`, `npm run typecheck`, and targeted `node --test` suites.
- Push commit `00542` via Python Git Data API and verify 4/4 GitHub Actions CI matrix jobs pass.

---

## Phase C — Shared Component Reuse, Live Regions & CSS Polish (`00543`)

### C1. Screen-Reader Live Regions (`role="status"` & `role="alert"`)
- Add `role="status" aria-live="polite"` to dynamic empty/status containers:
  - `src/shared/dashboard-api-docs.js:349` (`.apidocs-empty`)
  - `src/shared/dashboard-playground.js:30` (`#pg-empty`)
  - `src/shared/dashboard-hub.js:150` (`.hub-toc-empty`)
  - `src/shared/shared-dashboard-view.js:410` (`#agent-test-result-text`)
  - `src/shared/service-dashboard-helpers.js:37,148,315` (`.svc-log-empty`, `#*shots-empty`)
- Add `role="alert"` to error callouts (`.svc-note-error`) in `src/local-desktop/dashboard-view.js:935` and `src/local-download/dashboard-view.js:947-948`.

### C2. Shared Component & Icon Helper Adoption
- `src/shared/service-dashboard-helpers.js:1229`: Call `renderFormModalErrorHtml(opts.errorId)` inside `renderFormModalHtml` instead of duplicating inline error markup.
- `src/shared/dashboard-icons.js` & `src/local-terminal/dashboard-view.js:347-349`: Add `chevronUp` and `chevronDown` to `ICONS` and replace the 3 inline `<svg>` chevrons in `local-terminal`.
- `src/shared/dashboard-shell.js`: Export `window.lmcpEmptyTableRow(colspan, message)` and adopt it in `local-desktop`, `local-download`, and `shared-dashboard-view` client-side empty table renders.
- Migrate remaining hand-rolled `.table-wrap` blocks to `renderTableWrapHtml` where safe without breaking existing snapshot/string assertions.

### C3. CSS Consolidation & Visibility Class Cleanup
- `src/shared/css/common.scss`: Consolidate split `.audit-summary-text` (`L85`, `L602`) and `.status-set` (`L326`, `L1898`) rule blocks.
- Replace ad-hoc `el.style.display = 'none' | ''` visibility toggles in touched dashboard scripts with `el.classList.toggle('hidden', ...)` where clean and non-breaking.

### C4. Phase C Verification
- Add regression unit tests for live regions, `renderFormModalErrorHtml`, `ICONS.chevronUp/Down`, and `lmcpEmptyTableRow`.
- Run `npm run build`, Prettier, `npm run build:check`, `npm run check:invariants`, `npm run lint`, `npm run format:check`, `npm run typecheck`, and targeted `node --test` suites.
- Push commit `00543` via Python Git Data API and verify 4/4 GitHub Actions CI matrix jobs pass.
