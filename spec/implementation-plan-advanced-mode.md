# Implementation Plan: Dashboard Advanced Mode Toggle

## Goal

Add a persistent, global **Advanced Mode** setting (`dashboardAdvancedMode`, default `false`) that simplifies the `local-mcp` dashboard for non-technical and first-time users by hiding power-user sections, granular tool grids, telemetry, and developer tabs while keeping **all available services**, **System** (`/hub?tab=system`), **Documentation** (`/hub?tab=docs`), and **all active safety/approval banners** visible at all times.

## Design Principles

1. **Declarative CSS-driven visibility (zero template forks)**:
   - Reflect the active mode on `<html>` during SSR (`<html lang="en" data-advanced="true">` when enabled) and update `document.documentElement.dataset.advanced` live on toggle or SSE `state` broadcast.
   - Mark power-user elements (sections, overview cards, form rows, hub tabs) with `data-advanced-only="true"`.
   - Enforce visibility via one shared rule in `src/shared/css/common.scss`:
     ```scss
     html:not([data-advanced='true']) [data-advanced-only='true'] {
       display: none !important;
     }
     ```
   - Hidden inputs remain in the DOM with their persisted or default values, so existing auto-save and form-serialization handlers continue working untouched.
2. **Never hide services, System, or active safety state**:
   - All 10 service cards on `/` and all service items in the topbar switcher remain visible in Simple mode.
   - `/hub?tab=system` (Runtime, Software Updates, Release Notes, Update Log) and `/hub?tab=docs` (Documentation), plus the footer version link, remain visible in Simple mode.
   - Global banners (`#global-paused-banner`, `#global-oauth-banner`, `#global-approval-banner`, `#global-diagnostics-banner`, `#global-update-banner`) are never hidden by Simple mode.
3. **Zero dead ends**:
   - Direct URL visits to `/hub?tab=api` or `/hub?tab=playground` while in Simple mode still render the requested tab content (with a compact inline notice offering to turn on Advanced Mode) rather than a blank page.
   - Selecting an advanced destination from the Command Palette (`Ctrl+K`) automatically enables Advanced Mode (with a toast) before scrolling or navigating.

---

## Phase 1: Settings Schema, Persistence, API & Security Allowlist

Wire `dashboardAdvancedMode` end-to-end as a first-class persisted boolean setting (default `false`), following the exact pattern of `dashboardCollapsedSections`.

### Files to Update
- `src/shared/settings-store.js`:
  - Add `@property {boolean} dashboardAdvancedMode` to the settings JSDoc typedef.
  - Set default `dashboardAdvancedMode: false` in `DEFAULT_SETTINGS`.
  - Normalize/clone `Boolean(base.dashboardAdvancedMode)` in `normalizeSettings()` and accept boolean `patch.dashboardAdvancedMode` in `applySettingsPatch()`.
- `src/shared/config.js`:
  - Thread `dashboardAdvancedMode` through `parseConfig()` and the resolved config object.
- `src/shared/dashboard-security.js`:
  - Add `'dashboardAdvancedMode'` to the allowed `POST /api/settings` patch key allowlist (alongside `'dashboardCollapsedSections'`).
- `src/shared/orchestrator.js` & `src/shared/orchestrator-dashboard-controller.js`:
  - Include `dashboardAdvancedMode` in status/shared-status snapshots and SSE `state` payloads so open tabs stay in sync.
- `src/shared/api-docs-catalog.js`:
  - Document `dashboardAdvancedMode` in the `POST /api/settings` description/example.

### Verification
- Unit tests in `tests/shared/settings-store.test.js` and `tests/shared/dashboard-routes.test.js` covering default `false`, `POST /api/settings` toggle `true`/`false`, persistence across reload, and invalid non-boolean coercion/rejection.

---

## Phase 2: Shared Shell, CSS, Topbar Toggle, Section Rail & Command Palette

Add the global toggle, SSR `data-advanced` attribute, live SSE sync, adaptive left section rail filtering, and Command Palette integration.

### Files to Update
- `src/shared/css/common.scss` (and rebuild `src/shared/css/dist/common.css` via `npm run build:assets`):
  - Add `html:not([data-advanced='true']) [data-advanced-only='true'] { display: none !important; }`.
  - Style the compact topbar toggle button (`#lmcp-advanced-toggle`) with clear active/inactive visual state and mobile-friendly label collapsing (`.btn-label-hide-sm`).
- `src/shared/dashboard-shell.js`:
  - Accept `advancedMode?: boolean` in `renderDashboardShell(options)`.
  - Emit `<html lang="en"${options.advancedMode ? ' data-advanced="true"' : ''}>` during SSR to prevent any flash of hidden content on page load.
  - Add a compact **Advanced** toggle button (`id="lmcp-advanced-toggle"`, `aria-pressed="${options.advancedMode ? 'true' : 'false'}"`) in `.topbar-actions` next to the Command Palette / Operator Assistant buttons.
- `src/shared/dashboard-server.js` (and view callers passing options into `renderDashboardShell`):
  - Pass `advancedMode: Boolean(settings.dashboardAdvancedMode)` into every `renderDashboardShell()` call across `/`, `/hub`, `/browser`, and all service views.
- `src/shared/client/dashboard-shell-client.js` (and rebuild `dashboard-shell.bundle.js`):
  - Bind `#lmcp-advanced-toggle` click handler: optimistically flip `document.documentElement.dataset.advanced`, update `aria-pressed`, dispatch a custom `lmcp:advanced-mode-changed` event, persist via `window.lmcpPostJson('/api/settings', { dashboardAdvancedMode: next })`, and roll back with a toast on failure.
  - Sync `document.documentElement.dataset.advanced` and `#lmcp-advanced-toggle` whenever SSE `state` delivers `settings.dashboardAdvancedMode`.
  - Update the left section-navigation rail (`renderNavLists` / section discovery) to skip sections with `[data-advanced-only="true"]` (or inside an advanced-only container) when Simple mode is active, and re-run rail discovery on `lmcp:advanced-mode-changed`.
- `src/shared/dashboard-command-palette.js`:
  - Add a **Toggle Advanced Mode** action in the palette.
  - Tag advanced palette entries (e.g. `API Reference`, `Tool Playground`, `Keyring`, `Telemetry`, `Audit Log`) with `advancedOnly: true` and render a subtle `Advanced` hint pill when Simple mode is active.
  - When a user selects an `advancedOnly` entry while in Simple mode, automatically enable `dashboardAdvancedMode` (persisting via `/api/settings` + toast) before executing the jump/navigation.

### Verification
- Unit/DOM tests in `tests/shared/dashboard-ui.test.js` and `tests/shared/dashboard-command-palette.test.js` verifying SSR `data-advanced` attribute, topbar toggle state & persistence, section-rail filtering, and Command Palette auto-enable behavior.

---

## Phase 3: Shared Overview (`/`) & Developer Hub (`/hub`) Tagging

Apply `data-advanced-only="true"` cleanly to the shared dashboard overview and Developer Hub while keeping **all services**, **Documentation**, and **System** visible.

### Shared Overview (`src/shared/shared-dashboard-view.js` & `src/shared/client/shared-dashboard-client.js`)
- **Always visible in Simple mode**:
  - Getting Started Setup Guide (`#sec-setup`)
  - Overview (`#sec-overview`): `Security Posture` (`Global Read-Only`), `Access Gateway` (`Pause Access`), `Tailscale Funnel` / `Cloudflare Tunnel` (`Enable Public Access`), `Active Services` count
  - Services (`#sec-services`): **all available services** remain visible
  - Connection / MCP Client Config Generator (`#sec-shared-connector`)
  - Core Shared Settings (`#sec-shared-settings`): `Advanced Mode` switch (mirrored with topbar toggle), Global Read-Only, Tunnel provider, basic LAN toggle
- **Tagged `data-advanced-only="true"`**:
  - Overview cards: `Master Controls` (`Restart Local MCP` / `Run Self-Repair`), `Task Agent` card, and `Regenerate` button inside the Tunnel card
  - Full sections: `sec-shared-providers` (AI Providers & Fallback Order), `sec-oauth-clients` (OAuth Clients), `sec-keyring` (Scoped Keys / Keyring), `sec-shared-telemetry` (Telemetry charts & latency), `sec-shared-audit` (Global Audit Log), `sec-settings-io` (Import/Export & Backup)
  - Granular tuning fields inside `sec-shared-settings` (rate limits, OTel tracing, Prometheus metrics, webhook notifications, low-level HTTP/proxy options)

### Developer Hub (`src/shared/dashboard-hub.js`)
- **Always visible in Simple mode**:
  - `Documentation` (`docs`) tab and panel
  - `System` (`system`) tab and panel (Runtime & Environment, Software Updates, Release Notes, Update Log)
- **Tagged `data-advanced-only="true"`**:
  - `API Reference` (`api`) tab button
  - `Tool Playground` (`playground`) tab button
- **Deep-link safeguard**:
  - If `/hub?tab=api` or `/hub?tab=playground` is opened directly while `dashboardAdvancedMode === false`, keep the active tab panel visible and show a small info banner (`"You're viewing an Advanced tab. Enable Advanced Mode to keep Developer tools visible in navigation."` with an **Enable Advanced Mode** button).

### Verification
- Update/add tests in `tests/shared/shared-dashboard-view.test.js` and `tests/shared/dashboard-hub.test.js` confirming that all service cards, Documentation, and System remain untagged, while advanced sections and `api`/`playground` tab buttons carry `data-advanced-only="true"`.

---

## Phase 4: Service Dashboard Views Tagging

Use shared helpers first so all 10 service dashboards get consistent Simple/Advanced behavior with minimal per-service repetition.

### Shared Service Helpers (`src/shared/service-dashboard-helpers.js`)
- Add `advancedOnly?: boolean` support to shared section renderers and set sensible defaults:
  - `renderTelemetrySection()` -> default `data-advanced-only="true"`
  - `renderToolTogglesSection()` (Per-Tool Access 70+ tool grids) -> default `data-advanced-only="true"`
  - `renderTaskAgentSection()` -> default `data-advanced-only="true"`
  - `renderAuditSection()` -> default `data-advanced-only="true"`
  - Shared `Extra Tools` card/table -> `data-advanced-only="true"`
  - Service header `Reload` / `Restart` / `Repair` secondary maintenance buttons -> keep `Enable`/`Disable` always visible; tag `Repair` (and `Full Restart` where separate from basic `Restart`) as `data-advanced-only="true"` (except when the service is in an `ERROR` / degraded state, where `Repair` stays visible).

### Per-Service Views
- **Local Browser (`src/shared/dashboard-ui.js`)**:
  - Keep visible: Overview (Security Posture / Read-Only, Service Status, basic Browser Engine/Mode selector), Setup Guide, Connection.
  - Tag `data-advanced-only="true"`: `sec-browser-engine-controls` (CDP endpoint, stealth preset, storage states, timeouts, viewport, console level, capabilities, URL redaction), `Extra Tools`, `Per-Tool Access`, `Task Agent`, `Telemetry`, `Audit Log`, and low-level security/policy fields (blocked/allowed domains, adblock bypass, screenshot optimization knobs).
- **Local Folder (`src/local-folder/dashboard-view.js`)**:
  - Keep visible: Overview (Security Posture, Service Status, Mounted Folders count), Mounted Folders management, Connection.
  - Tag `data-advanced-only="true"`: Telemetry, Extra Tools, Per-Tool Access, Task Agent, Semantic Index / Snapshot / Shell Preset tuning, Audit Log.
- **Local Terminal (`src/local-terminal/dashboard-view.js`)**:
  - Keep visible: Overview, Active Sessions / live terminal, Command Presets, Connection.
  - Tag `data-advanced-only="true"`: Telemetry, Per-Tool Access, Task Agent, raw PTY/supervisor tuning, Audit Log.
- **Local Desktop, Download, Connector, DB, Automation, SSH, Agents (`src/local-*/dashboard-view.js`)**:
  - Keep visible: Service Overview, primary resource management (e.g. MeshCentral quick launch in `/desktop`, Download queue & add bar in `/download`, Connections list in `/connector`, Database connections in `/db`, Workflows & schedules in `/automation`, SSH hosts in `/ssh`, Agent runs in `/agents`), and Connection.
  - Tag `data-advanced-only="true"`: Telemetry, Per-Tool Access, Task Agent, Audit Log, raw log viewers, and granular policy/protocol subpanels (e.g. webhook/federation internals, SQL guard limits, raw SSH tunnel/TOFU internals).

### Verification
- Run `npm run build:assets` and verify bundle parity (`npm run build:check`).
- Add a repository-wide test in `tests/shared/dashboard-advanced-mode.test.js` that renders `/`, `/hub`, `/browser`, and every service dashboard in both `dashboardAdvancedMode: false` and `true` states, verifying:
  - `data-advanced="true"` is absent when `false` and present when `true`.
  - All services and `/hub?tab=system` are never marked `data-advanced-only="true"`.
  - Global approval/OAuth/diagnostics/update/paused banners are never marked `data-advanced-only="true"`.
  - Every `data-advanced-only="true"` section is excluded from the Simple-mode section rail.

---

## Phase 5: Final Verification, Visual QA & Documentation

1. Run full static checks: `npm run ci:static` (`build:check`, `check:invariants`, `lint`, `lint:ox`, `lint:schemas`, `format:check`, `typecheck`).
2. Run targeted dashboard test suite and full coverage suite: `npm run test:coverage:ci` and `npm run test:replay`.
3. Capture and visually inspect headless Chromium screenshots of `/` and `/folder` in both Simple mode (default) and Advanced mode to confirm clean spacing, balanced grids (no awkward orphaned cards), and crisp topbar alignment on desktop (1440px) and mobile (390px).
4. Update `README.md` (Dashboard bullet under Features) to note the Simple/Advanced Mode toggle.
