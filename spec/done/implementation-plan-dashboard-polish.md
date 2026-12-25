# Dashboard UI Polish Implementation Plan

> Saved from Antigravity plan artifact. Move to `spec/done/` once completed.

## Goal Description

Implement all 15 requested Dashboard UI fixes and polish improvements — plus the closely related bugs uncovered by the read-only Helium (Medium) swarm audit and the two follow-up requests (button emphasis & Browser Engine overview cleanup) — while preserving Idiomorph morph safety, dark-theme contrast, WCAG AA accessibility, inline `<script>` escaping hygiene, and `npm run build` bundle parity.

---

## Aligned Decisions (`/grill-me`)

1. **Security Posture states (3-state standard):** `READ-ONLY` (`status-warn`, amber `#fde68a`), `PROTECTED` (`status-ok`, green `#86efac`), `STANDARD` (`status-info`, blue `#7dd3fc`). Replaces `READ/WRITE`, `READ-FIRST`, `APPROVAL-GATED`, `GATED`, and `CUSTOM`.
2. **High-risk `.toggle-field` `.danger-state`:** Always present permanently in SSR HTML and never removed on toggle — covering all existing `danger-state` toggles **plus** the missing high-risk toggles (`#elevated-task-field` / `#set-elevated-task-terminal`, `#set-browser-openapi`, `#set-folder-write-approval`, `#set-dl-ftp`, `#set-dl-torrents`, `#set-dl-approval-add`, `#set-dl-media-dl`, `#set-dl-archive`, `#set-dl-headers`).
3. **Tool tooltips:** Shared concise layman-terms description map (`src/shared/tool-descriptions.js`) covering all 8 services including Browser, with fallback to the first sentence of MCP `t.description`, plus explicit disabled/blocked reasons (Global Read-Only, Service Read-Only, setting toggle name, or manually disabled).
4. **Bonus audit fixes included:** Un-nest `save-semantic-settings` and `lmcp:view-refreshed` listeners in `local-folder/dashboard-view.js`, preserve `body.semanticSearch` in `POST /api/folder/security`, add missing `status-*` classes to `Service Status` `.overview-card`s, and standardize `.btn-danger-hover` + power icon on Disable/Enable buttons across all services.
5. **Mounted Folders & `activeElement` morph fix:** Replace full-section `continue;` skips in `service-dashboard-helpers.js` and `shared-dashboard-view.js` with selective `beforeNodeMorphed` preservation of the focused input/select/textarea value, selection range, and focus so tables/counts inside the same section update immediately.
6. **Button emphasis & Browser Engine card cleanup:** Make `#btn-restart-daemon` ("Restart Local MCP") `.btn.danger`, remove `.primary` from `#btn-agent-probe` ("Scan AI"), trim excess `.btn.primary` usages across dashboard views so only main Save/Run/Create CTAs remain primary, and collapse/move the Browser Engine overview card's selects/inputs (engine, profile, mode, stealth, storage state, CDP) into a collapsed-by-default `<details>` block inside **Playwright Browser Options**.

---

## Architecture & Swarm Ownership (`gemini-helium-medium`)

- **Component 1 (`impl-css-shared`)**: `src/shared/css/common.scss`, `src/shared/dashboard-command-palette.js`, `src/shared/dashboard-shell.js`
- **Component 2 (`impl-shared-core`)**: `src/shared/tool-descriptions.js` [NEW], `src/shared/mcp-service-base.js`, `src/shared/service-dashboard-helpers.js`, `src/shared/orchestrator.js`, `src/shared/dashboard-server.js`
- **Component 3 (`impl-shared-views`)**: `src/shared/shared-dashboard-view.js`, `src/shared/dashboard-ui.js`
- **Component 4 (`impl-svc-a`)**: `src/local-folder/dashboard-view.js`, `src/local-terminal/dashboard-view.js`, `src/local-desktop/dashboard-view.js`, `src/local-download/dashboard-view.js`
- **Component 5 (`impl-svc-b`)**: `src/local-automation/dashboard-view.js`, `src/local-connector/dashboard-view.js`, `src/local-db/dashboard-view.js`
- **Verifier (`verifier`)**: `npm run format`, `npm run build`, `node --test tests/shared/dashboard-script-syntax.test.js`, `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`

---

## Proposed Changes

### Component 1 — Shared Styles, Palette & Shell (`impl-css-shared`)

#### `src/shared/css/common.scss`
- **`.pill` (L249-263):** Add `font-size: 12px;` and change `font-weight: 500;` → `font-weight: 400;`.
- **`.btn-small` → `.btn-sm` (L338-342, L3487-3491):** Remove `.btn-small` selectors so only `.btn-sm` remains.
- **`.overview-card.status-info` (near L3209-3235):** Add blue state variant (`border-left: 3px solid #38bdf8;`, subtle blue gradient, `.metric { color: #7dd3fc; }`).
- **`.telemetry-tools-table`:** Add explicit `min-width: 680px`, `white-space: nowrap` on numeric columns/cells (`th.num, td.num`), and `.telemetry-calls-cell { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }`.
- **Vertical button alignment:** Ensure `.row` / toolbar button groups vertically center `.btn` and `.btn-sm` controls (`align-items: center`).

#### `src/shared/dashboard-command-palette.js`
- Replace `btn-small` → `btn-sm` at L75 and L103.

#### `src/shared/dashboard-shell.js`
- Replace `btn-small` → `btn-sm` at L224, L225, and L227.

---

### Component 2 — Shared Core Helpers, Tool Descriptions & Backend (`impl-shared-core`)

#### `src/shared/tool-descriptions.js` [NEW]
- ES Module (`// @ts-check` + JSDoc types) exporting `TOOL_LAYMAN_DESCRIPTIONS` (`Record<string, string>`) covering tools across all 8 services in plain, concise layman language, plus `getToolLaymanDescription(name, fallbackDescription)`.

#### `src/shared/mcp-service-base.js`
- In `listRegisteredTools()` (L413-419), include optional `description` (trimmed first sentence of `t.description`) alongside `{ name, category, readOnlyAllowed? }`.

#### `src/shared/service-dashboard-helpers.js`
- Replace `btn-small` → `btn-sm` (L524, L612).
- Remove `mt-10` on `.subpanel` (L768, L821).
- Shorten labels / `.btn-sm`: L257 `Clear Gallery` → `Clear` (`btn-sm`); L598 `Mark Done` → `Done` (`btn-sm`); L881-883 audit toolbar buttons (`btn-sm`).
- `renderToolTogglesHtml` (L793-832): Keep self-contained for `dashboard-ui.js`'s `.toString()` injection. Accept optional 6th argument `options = {}` (`{ globalReadOnly?: boolean, blockedReasons?: Record<string, string>, descriptions?: Record<string, string> }`). Render layman description + disabled reason in `data-tooltip` on `<label class="pill tool-toggle-item ...">`.
- Selective `activeElement` morphing (L1538-1546): Replace whole-section `continue;` skip with `beforeNodeMorphed` preserving the focused input/select/textarea value, selection range, checked state, and focus.
- `toggle-service` click handler (L1766-1784): Update `.btn-label-hide-sm` text without destroying `<svg>`, update `aria-label` and `data-tooltip`, and toggle `btn-danger-hover` instead of `danger`.

#### `src/shared/orchestrator.js`
- In `recentToolCalls` mapping for Automation dashboard (L1837-1853), preserve full audit entry fields (`argsPayload`, `timestamp`, `transport`, `outcome`, `statusCode`, `clientIp`, `durationMs`, `note`, `rpcMethod`) alongside `{ id, ts, service, toolName, argsSummary }`.

#### `src/shared/dashboard-server.js`
- In `POST /api/folder/security` (L2668-2675), forward `body.semanticSearch` when present.

---

### Component 3 — Shared Dashboard & Browser Views (`impl-shared-views`)

#### `src/shared/shared-dashboard-view.js`
- `#elevated-task-status` pill (L450, L1210-1219): Shorten installed label to `'INSTALLED'` (`'NOT INSTALLED'` when absent).
- Services Disable/Enable button (L1127-1129, L1354-1356): Preserve `${ICONS.power}` SVG icon and `<span class="btn-label-hide-sm">`; update only span text, `aria-label`, `data-tooltip`, and toggle `btn-danger-hover` instead of `danger`.
- Replace `btn-small` → `btn-sm` (L167, L189, L195, L198, L199, L200).
- Telemetry tools table (L704-720, L2164-2198): Add `class="telemetry-tools-table"`, `col-md`/`col-sm` min-widths, `num nowrap` on numeric headers/cells, and wrap `Calls` count + `.telemetry-bar-track` inside `<span class="telemetry-calls-cell">`.
- Security Posture (L338-340 + SSE update): `READ-ONLY` (`status-warn`) vs `STANDARD` (`status-info`), updating `#overview-sec-posture` and card class immediately on SSE state updates.
- Permanent `.danger-state`: `#set-shared-lan` (L498, L1186-1187 — remove JS toggle) and `#elevated-task-field` (L447, L454).
- Auto-update gaps: Selective `activeElement` morphing in `refreshSharedView()` (L835-841); refresh telemetry when `sec-shared-telemetry` (`L661`) is open during `refreshSharedView()`.
- Button emphasis & `.btn.primary` reduction:
  - L380 `#btn-restart-daemon` ("Restart Local MCP"): `btn warn` → `btn danger`.
  - L402 `#btn-agent-probe` ("Scan Local AI" → "Scan AI"): `btn primary` → `btn`.
  - L543 `Add Target` → `Add` (`btn`); L652 `Add Key` → `Add` (`btn`); L779 `Export Settings JSON` → `Export JSON` (`btn`, remove `primary`).
- Button labels & `.btn-sm`: L393 `Reload All`; L394 `Restart All`; L402/L560 `Scan AI`; L457 `Update Task` / `Install Task`; L458 `Remove`; L530 `Test Alert` (`btn-sm`); L678 `Refresh` (`btn-sm`); L749 `Pause` (`btn-sm`); L750-752 `Export JSONL`/`Export CSV`/`Clear Log` (`btn-sm`).

#### `src/shared/dashboard-ui.js`
- Security Posture (L51-53, L807-825, L1145-1150): Standardize to `READ-ONLY` (`status-warn`), `PROTECTED` (`status-ok`), `STANDARD` (`status-info`), updating `.overview-card` class immediately on state render / Read-Only toggle.
- Service Status card (L59): Add dynamic `status-ok` / `status-warn` / `status-err` class on state render.
- `#btn-browser-toggle` (L63, L852-853): `btn-danger-hover` + power icon + `<span class="btn-label-hide-sm">`, preserving icon on toggle.
- Permanent `.danger-state` (L200-214, L603-610): SSR `danger-state` on `#set-ssrf`, `#set-approval`, `#set-browser-openapi`; remove JS `classList.toggle('danger-state', ...)`.
- Tool tooltips (L582, L974): Pass `descriptions` (browser subset) and `globalReadOnly` into `renderToolTogglesHtml(...)`.
- Browser Engine overview card cleanup (L69-115, L290+): Move engine/profile/mode/stealth selects, new-profile controls, saved storageState import/export/delete row, and `#pw-cdp-row` into a collapsed-by-default `<details>` toggle (`Engine, Profile & Session Controls`) inside **Playwright Browser Options**.
- `.btn.primary` reduction (L75, L445): Remove `.primary` from `#btn-install-bridge` and `Open Web Store ↗`.

---

### Component 4 — Service Views Batch A (`impl-svc-a`: folder, terminal, desktop, download)

#### `src/local-folder/dashboard-view.js`
- Security Posture (L311-313): `READ-ONLY` (`status-warn`), `PROTECTED` (`status-ok`), `STANDARD` (`status-info`). Add `status-*` to Service Status card (L319).
- Disable/Enable button (L323): `btn-danger-hover` + power icon + `<span class="btn-label-hide-sm">`.
- Permanent `.danger-state` (L459, L466, L477): `#set-folder-secret-guard`, `#set-folder-write-approval`, `#set-folder-shell`.
- Extra bug fix (L615-658): Un-nest `save-semantic-settings` change listener and `lmcp:view-refreshed` listener out of `if (action === 'toggle-security-switch')`.
- Tool tooltips (L252): Pass `descriptions`, `globalReadOnly`, and `blockedReasons`.
- Button labels & `.btn-sm`: L193 preset `Run` (remove `primary`, use `btn-sm`); L214 `Stop`; L324 `Reload`; L325 `Restart`; L398 `Mount`; L399 `Browse…`; L433 `Reindex`; L509 `Add` (remove `primary`); L510 `Suggest` (`btn-sm`).

#### `src/local-terminal/dashboard-view.js`
- Security Posture (L168-170): `READ-ONLY` (`status-warn`), `PROTECTED` (`status-ok`), `STANDARD` (`status-info`). Add `status-*` to Service Status card (L182).
- Disable/Enable button (L186): `btn-danger-hover` + power icon + `<span class="btn-label-hide-sm">`.
- Permanent `.danger-state` (L237, L622-648): `#set-term-approval`.
- Tool tooltips (L258): Pass `descriptions`, `globalReadOnly`, and `blockedReasons`.
- Button labels: L99 preset `Run` (remove `primary`, use `btn-sm`); L187 `Reload`; L188 `Restart`; L273 `Add`.

#### `src/local-desktop/dashboard-view.js`
- Security Posture (L601-603): `READ-ONLY` (`status-warn`) vs `STANDARD` (`status-info`). Add `status-*` to Service Status card (L615).
- Disable/Enable button (L619): `btn-danger-hover` + power icon + `<span class="btn-label-hide-sm">`.
- Permanent `.danger-state` (L876, L887, L905, L916 + JS L264-317): `#set-mc-allow-power`, `#set-mc-allow-destructive-power`, `#set-mc-enabled`, `#set-mc-lan-only`.
- Remove `mt-10` on `.subpanel` (L794, L822, L899, L943).
- Tool tooltips (L741, L966): Pass `descriptions`, `globalReadOnly`, and explicit `blockedReasons`.
- Button labels & `.btn.primary` reduction: L588 `Install Agent` (remove `primary`); L620 `Reload`; L621 `Restart`; L635/L788 `Open Desktop` (remove `primary`); L770 remove redundant `primary`.

#### `src/local-download/dashboard-view.js`
- Security Posture (L495-497): `READ-ONLY` (`status-warn`) vs `STANDARD` (`status-info`). Add `status-*` to Service Status card (L503).
- Disable/Enable button (L507): `btn-danger-hover` + power icon + `<span class="btn-label-hide-sm">`.
- Permanent `.danger-state` (L620, L639, L646, L653, L672, L679, L686 + JS L345-351): `#set-dl-ssrf`, `#set-dl-ftp`, `#set-dl-torrents`, `#set-dl-approval-add`, `#set-dl-media-dl`, `#set-dl-archive`, `#set-dl-headers`.
- Remove `mt-10` on `.subpanel` (L777; check L571 `.svc-subpanel-header.mt-10`).
- Auto-update gaps: Add `await refreshView();` after `set-dl-allowed-dirs` (L315), `set-dl-min-free-mib` (L331), `mdm-self-check` (L892), `mdm-update-helpers` (L922), `pause-all-downloads` (L1036), `control-download-queue` (L1064), `download-item-action` (L1105).
- Tool tooltips (L703): Pass `descriptions`, `globalReadOnly`, and explicit `blockedReasons`.
- Button labels & `.btn-sm` / `.btn.primary` reduction: L122 `Delete`; L453/L727 remove redundant `primary`; L508 `Reload`; L509 `Restart`; L526 `Install Plugin`; L577 `Start Queue`; L578 `Stop Queue`; L729 `Update` (`btn-sm`).

---

### Component 5 — Service Views Batch B (`impl-svc-b`: automation, connector, db)

#### `src/local-automation/dashboard-view.js`
- Audit-to-Macro Builder "View payload" (L122-141, L510 + client JS): render `view-audit-payload` button and register `tbody` via `window.lmcpRegisterAuditEntries(tbody, meta.recentToolCalls)` on load and `lmcp:view-refreshed`.
- Security Posture (L381-383): `READ-ONLY` (`status-warn`) vs `PROTECTED` (`status-ok`) / `STANDARD` (`status-info`).
- Remove `mt-10` on `.subpanel` (L452, L496).
- Auto-update gap (L617): Update `sec-automation-workflows` (or `<summary>` count) on save/delete.
- Tool tooltips (L592): Pass `descriptions`, `globalReadOnly`, and `blockedReasons`.
- Button labels & `.btn-sm`: L394 `Reload`; L395 `Restart`; L396 `Repair`; L404 `Workflows`; L466 `Save`; L467 `Add Webhook` (`btn-sm`); L480 `Copy` (`btn-sm`); L487 `Copy` (`btn-sm`, remove `primary`); L491 `Close` (`btn-sm`); L515 `Save Macro`.

#### `src/local-connector/dashboard-view.js`
- Security Posture (L459-461): `READ-ONLY` (`status-warn`) vs `STANDARD` (`status-info`).
- Replace `btn-small` → `btn-sm` (L99, L100).
- Remove `mt-10` on `.subpanel` (L532, L737, L769).
- Auto-update gap (L970): Add `'sec-connector-presets'` to `refreshSectionIds`.
- Tool tooltips (L939): Pass `descriptions`, `globalReadOnly`, and `blockedReasons`.
- Button labels & `.btn-sm`: L472 `Reload`; L473 `Restart`; L474 `Repair`; L482 `Connections`; L536 `New` (`btn-sm`); L733 `Save`; L765 `Save` (remove `primary`); L807 `Save` (remove `primary`); L808 `Delete`; L897 `Use` (`btn-sm`).

#### `src/local-db/dashboard-view.js`
- Security Posture (L344-346): `READ-ONLY` (`status-warn`) vs `STANDARD` (`status-info`).
- Remove `mt-10` on `.subpanel` (L416, L550).
- Tool tooltips (L601): Pass `descriptions`, `globalReadOnly`, and `blockedReasons`.
- Button labels & `.btn-sm`: L357 `Reload`; L358 `Restart`; L359 `Repair`; L367 `Connections`; L420 `New` (`btn-sm`); L546 `Save`; L568 `Save` (remove `primary`).

---

## Verification Plan

### Automated Tests
1. `npm run format`
2. `npm run build`
3. `node --test tests/shared/dashboard-script-syntax.test.js`
4. `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`
5. Update any test assertions referencing changed labels/classes.
