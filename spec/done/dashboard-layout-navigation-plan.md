# Dashboard Layout & Same-Page Navigation Implementation Plan

## Objective

Reduce vertical sprawl on long `local-mcp` dashboard pages (`/` at ~5,400 px, `/desktop` at ~4,800 px, `/connector` at ~4,600 px, `/folder` at ~4,350 px, `/browser` at ~3,980 px) and add fast, responsive same-page navigation that respects existing Idiomorph morphing, dark-mode tokens, accessibility (`font-weight <= 500`, `font-size >= 12px`, keyboard focus), and mobile ergonomics.

## Design Principles

- **Zero per-view navigation boilerplate**: Auto-discover top-level sections from `<main id="main-content">` (`[id].card.section`, `<details.sec-details[data-section-id]>`) so every current and future service view participates automatically.
- **Idiomorph-safe by construction**: Mount the desktop rail and mobile section drawer *outside* `#main-content` (same pattern as the Command Palette `<dialog>`), and use native `<dialog>` elements for form/settings modals so `<dialog open>` state survives live SSE morphs.
- **Keep monitoring inline, move CRUD & dense config to modals**: Overview cards, telemetry, status tables, quick toggles, and audit logs remain immediately visible; infrequent Add/Edit/Import forms and 20-item drag-and-drop priority lists move behind clean header trigger buttons.
- **Progressive responsive behaviour**:
  - `>= 1440px` (wide desktop): Sticky left section-nav rail (`204px` expanded), user-collapsible to a compact `32px` dot rail persisted in `localStorage` (`lmcp:nav-rail-collapsed`).
  - `1024px – 1439px` (laptop / medium desktop): Automatically contracts to the `32px` vertical dot rail with active scroll-spy indicator and universal `popover="hint"` hover/focus tooltips (`data-tooltip`). Clicking the rail toggle temporarily expands labels as an overlay.
  - `<= 1023px` (tablet / mobile): Left rail hidden (`display: none`). A compact hamburger / section-jump button in `.topbar-actions` opens a native `<dialog>` slide-over sheet listing the page's sections.

---

## Phase 1 — Shared Left Section-Nav Rail, Dot Contraction & Mobile Section Drawer

### Scope
- `src/shared/dashboard-shell.js`
- `src/shared/css/common.scss` (rebuilt via `npm run build`)
- `tests/shared/dashboard-ui.test.js` & `tests/shared/dashboard-script-syntax.test.js`

### Implementation Details
1. **Shell Markup (`dashboard-shell.js`)**:
   - Wrap `.container` content below `.topbar` in a `.page-layout` grid (with `<aside id="lmcp-section-rail" class="section-rail hidden" aria-label="On this page">` as a sibling *outside* `#main-content`).
   - Add a mobile-only trigger button (`#lmcp-mobile-nav-btn`, `aria-label="Page sections"`, `aria-controls="lmcp-mobile-nav-dialog"`, `hidden` when `< 3` sections) inside `.topbar-actions` (shown at `<= 1023px`).
   - Add `<dialog id="lmcp-mobile-nav-dialog" class="lmcp-section-drawer" aria-modal="true" aria-labelledby="lmcp-mobile-nav-title">` outside `.container` for mobile section navigation.
2. **Client Script (`dashboard-shell.js`)**:
   - `initSectionNav()`:
     - Scans `#main-content > .section[id]` (and `#main-content > .card[id]` with a heading/summary). Skips hidden sections and hides the rail + mobile trigger when fewer than 3 sections exist (e.g. `/hub` tabs).
     - Extracts concise labels from `.section-summary` / `h2` / `summary` (stripping chevron glyphs and trailing count suffixes like `(2)` or `1/3`).
     - Renders desktop rail items (`<button>` / `<a>` with `.section-rail-dot` + `.section-rail-label` + `data-tooltip="<Label>"`) and a collapse/expand toggle button (`#lmcp-rail-toggle`, persisted in `localStorage['lmcp:nav-rail-collapsed']`).
     - Renders matching items inside `#lmcp-mobile-nav-dialog`.
     - Clicking any rail or drawer item calls `window.__lmcpExpandHashTarget(id, true)` (which auto-opens collapsed `<details>` and smooth-scrolls below `--topbar-offset`), updates `history.replaceState` hash, and closes the mobile drawer if open.
     - Tracks the active section via a single `IntersectionObserver` (`rootMargin: '-12% 0px -72% 0px'`, fallback to first section at scroll top / last section near bottom).
     - Listens to `lmcp:view-refreshed` and rebuilds only when the discovered section ID signature changes (preserving active state and zero layout thrash).
3. **Styles (`common.scss`)**:
   - `.container.has-section-rail` widens max-width to `1480px` at `>= 1440px` so `.page-layout` (`204px minmax(0, 1fr)`) keeps `#main-content` at `<= 1240px`.
   - When `.section-rail.is-compact` (either user-collapsed or `@media (min-width: 1024px) and (max-width: 1439px)`), `.page-layout` contracts its first column to `36px`, hiding `.section-rail-label` and centering `.section-rail-dot` with active `--svc-accent` ring/pill highlight.
   - At `@media (max-width: 1023px)`, `.section-rail` is `display: none` and `.mobile-nav-trigger` is displayed in `.topbar-actions`.
   - `.lmcp-section-drawer` renders as a sleek right-aligned mobile sheet (`height: 100dvh; max-height: 100dvh; width: min(300px, 86vw)`).

### Verification
- `npm run build` && `npm run ci` (all unit tests, invariants, lint, format, typecheck, coverage gates).
- Headless Playwright visual test at `1440px` (expanded rail + collapsed dot rail), `1200px` (auto-contracted dot rail), and `390px` (rail hidden + mobile section drawer button, `0px` overflow).
- Commit Phase 1 before starting Phase 2.

---

## Phase 2 — Shared Form Modal Helper & Task Agent Priority Modal

### Scope
- `src/shared/service-dashboard-helpers.js`
- `src/shared/dashboard-shell.js`
- `src/shared/css/common.scss` (rebuilt via `npm run build`)
- `tests/shared/dashboard-ui.test.js`

### Implementation Details
1. **Shared Modal Helpers**:
   - `renderFormModalHtml({ id, title, subtitle, bodyHtml, size })` in `service-dashboard-helpers.js`: emits a standard `<dialog id="..." class="lmcp-form-dialog ...">` with header title, close `×` button (`data-lmcp-modal-close`), scrollable body, and backdrop-click dismiss.
   - `window.lmcpOpenDialog(id)` / `window.lmcpCloseDialog(id)` in `dashboard-shell.js`: opens via `showModal()`, closes on backdrop click or `[data-lmcp-modal-close]`, and restores focus to the trigger button.
   - Idiomorph safety: `dashboard-shell.js` already preserves `<dialog open>` across `refreshView()`. Ensure modals live inside their section or outside morphed regions cleanly without losing input state while open.
2. **Task Agent Provider Priority Modal**:
   - In `renderTaskAgentSectionHtml()`, replace the permanently inline 20-item `Local AI Priority` (14) + `Cloud AI Priority` (6) drag-and-drop lists with:
     - A compact inline **Provider Priority** summary row showing the top enabled local/cloud providers and a `Configure Priority` button (`data-lmcp-modal-open="<prefix>agent-priority-modal"`).
     - A native `<dialog id="<prefix>agent-priority-modal">` housing `renderFallbackOrderListsHtml({ localListId, cloudListId })` so drag-and-drop and up/down reordering work identically inside the modal without adding ~700 px to all 6 Task Agent dashboards (`/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`).
   - Update `renderTaskAgentClientScript()` to also update the compact inline summary pill/text whenever provider order or probe state refreshes.

### Verification
- `npm run build` && `npm run ci`.
- Visual test confirming ~650–750 px height reduction across all 6 Task Agent dashboards and interactive modal open/reorder/close.
- Commit Phase 2 before starting Phase 3.

---

## Phase 3 — Heavy CRUD & Import Form Modal Extraction

### Scope
- `src/local-ssh/dashboard-view.js`: Move `Add SSH Host` and `Import Hosts (~/.ssh/config or Ansible INI)` into `<dialog>` modals triggered by `+ Add Host` and `Import Hosts` buttons in `SSH Host Library` header.
- `src/local-db/dashboard-view.js`: Move `Add / Edit Database Connection` form into a `<dialog>` modal triggered by `+ Add Connection` (and row Edit action).
- `src/local-automation/dashboard-view.js`: Move `Create or Edit Workflow (YAML / JSON)` editor and `Audit-to-Macro Builder` into wide `<dialog>` modals triggered by `+ New Workflow` and `Audit-to-Macro` buttons (with row Edit opening the editor modal pre-populated).
- `src/shared/shared-dashboard-view.js`: Move `Encrypted Backup & Restore` export/import controls into a `<dialog>` modal triggered from Security/Maintenance header (keeping backup status/action cleanly accessible).
- Corresponding tests (`tests/local-ssh/`, `tests/local-db/`, `tests/local-automation/`, `tests/shared/`).

### Verification
- `npm run build` && `npm run ci`.
- Visual test confirming significant page-height reductions across `/ssh`, `/db`, `/automation`, and `/` with zero console errors, zero overflow, and clean modal rendering.
- Commit Phase 3 and push all phases cleanly to `main`, verifying 4/4 GitHub Actions matrix jobs pass.
