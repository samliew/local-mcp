# Implementation Plan — Dashboard UI/UX/Accessibility & Trusted LAN/Tailscale Access

## Goal

Resolve all findings from the nine-service dashboard UI/UX/accessibility audit and extend trusted-local (`_isTrustedLocalRequest`) authorisation so explicitly whitelisted LAN/Tailscale IP addresses can run auto-repair and other headless host-management actions without hitting `loopback_required` blocks.

## Scope & Ordering Rationale

Phases are ordered from foundational CSS/shared helpers and backend LAN authorisation through per-service parity, toggle/redraw standardisation, sparkline hydration, and mobile/accessibility verification, so each phase builds cleanly on the previous one and remains independently testable and committable.

- **Phase 1**: Shared CSS & Read-Only Indicator Cleanup (`common.scss`, remove lingering `RO` / `.lock-hint` indicators, remove inline `style="..."` hacks).
- **Phase 2**: Trusted LAN / Tailscale Management Authorisation (`dashboard-server.js`, `download-routes.js`, `service-self-repair.js`, `remote-desktop-doctor.js`, `isTrustedLocal` vs `isSameMachine` view flags).
- **Phase 3**: Shared Toggle, Switch Redraw & Confirm-Gated Control Pipeline (`service-dashboard-helpers.js`, `local-folder`, `local-ssh`, `local-browser`, `dashboard-ui.js`).
- **Phase 4**: Nine-Service `toolsetProfile` UI Parity & Morph Guard Alignment (all 9 `dashboard-view.js` files + `service-dashboard-helpers.js`).
- **Phase 5**: Telemetry Sparkline Hydration & Accessibility (`dashboard-shell.js`, `service-dashboard-helpers.js`, `dashboard-server.js`, `download`, `db`, `automation`).
- **Phase 6**: Mobile Viewport (`375px`–`640px`), Wrapping & Coarse-Pointer Polish (`common.scss`).
- **Phase 7**: Full Verification, Tests & CI Gate Check.

---

## Phase 1 — Shared CSS & Read-Only Indicator Cleanup

### Objectives
1. Add missing CSS definitions in `src/shared/css/common.scss` for all Phase 12 classes:
   - `.toolset-profile-control`
   - `.toolset-profile-label`
   - `.toolset-profile-select`
   - `.browser-profile-bar`
   - `.telemetry-sparkline-card`
   - `.telemetry-sparkline-head`
   - `.telemetry-sparkline-canvas`
2. Remove the inline `style="min-height:44px"` attribute in `src/shared/service-dashboard-helpers.js:3106` and replace it with proper base + `@media (pointer: coarse)` styling in `common.scss`.
3. Replace dynamic inline `style="width:..."` on `.telemetry-bar-fill` (`src/shared/shared-dashboard-view.js:2620`) and `.dl-progress-fill` (`src/local-download/dashboard-view.js:121, 341`) with CSS custom properties (`--pct` / `--progress`) or document why dynamic percentage custom properties are used.
4. Remove all lingering read-only `RO` / `.lock-hint` indicators (per project UI rule: omit lock icon and `RO` indicator when a service is read-only):
   - `src/shared/dashboard-ui.js:936–948` (stop injecting `<span class="lock-hint">RO</span>` next to `#btn-readonly`).
   - `src/shared/service-dashboard-helpers.js:1178` (remove `<span class="lock-hint" ...>RO</span>`).
   - `src/local-connector/dashboard-view.js:98` (remove `<span class="pill warn">RO</span>`).
   - `src/local-ssh/dashboard-view.js:390, 397, 404` (remove `.lock-hint` badges on Read-Only, Global Allow AI Commands, and Global Allow AI SFTP toggles).

### Verification
- Run `npm run build:css` and confirm zero SCSS compilation warnings.
- Grep `src/` to verify zero `.lock-hint` `RO` emissions and zero `style="min-height:44px"` inline styles remain.
- Run `npm run lint` and `npm test` (affected UI tests).

---

## Phase 2 — Trusted LAN / Tailscale Management Authorisation

### Objectives
Ensure explicitly whitelisted LAN/Tailscale clients (`this._isTrustedLocalRequest(req)` — requires `lanEnabled: true`, an explicit non-empty `lanAllowlist`, matching client IP, and no proxy-forwarding headers) can execute headless remote-management actions, while keeping physical-host GUI/browser-redirect actions strictly same-machine loopback (`isSameMachineRequest(req)`).

#### Enabled for Explicitly Whitelisted LAN / Tailscale IPs (`_isTrustedLocalRequest`)
1. **Auto-Repair**:
   - `src/shared/dashboard-server.js:3148` (`POST /api/services/:id/self-repair`): pass `isLoopback: this._isTrustedLocalRequest(req)`.
   - `src/shared/dashboard-server.js:4015` (`POST /api/self-repair`): pass `isLoopback: this._isTrustedLocalRequest(req)`.
   - Verify `src/shared/service-self-repair.js:1568` and `src/local-desktop/remote-desktop-doctor.js:581` accept the trusted-local boolean cleanly and log the originating `clientIp` in audit entries.
2. **Nightly Git Updates**:
   - `src/shared/dashboard-server.js:4180` (`POST /api/update/nightly`): switch from `isSameMachineRequest(req)` to `this._isTrustedLocalRequest(req)` for parity with `/api/update/apply` (`L4153`) and `/api/maintenance/install` (`L4123`).
3. **Downloader Sidecar Install & Helper Updates**:
   - `src/shared/dashboard-server.js:3982` & `src/shared/dashboard-routes/download-routes.js:101, 111, 152` (`POST /api/download/install`, `POST /api/download/update-helpers`): pass `isTrustedLocalRequest` into `download-routes.js` and use it for both endpoints (matching the existing `403` message).
4. **Remote Desktop MeshAgent Install & Uninstall**:
   - `src/shared/dashboard-server.js:3895, 3919` (`POST /api/desktop/remote/install-agent`, `POST /api/desktop/remote/uninstall-agent`): pass `isLoopback: this._isTrustedLocalRequest(req)` so the installer payload matches the route guards at `L3883` and `L3907`.
5. **Client Config Token Reveal**:
   - `src/shared/dashboard-server.js:2500, 2513` (`POST /api/clients/connect`): use `this._isTrustedLocalRequest(req)` for `activeToken` and `reveal` so they match the route guard at `L2471`.
6. **Rendered Dashboard UI Lock Flag Separation (`isTrustedLocal` vs `isSameMachine`)**:
   - `src/shared/dashboard-server.js:1643–1835` (`GET /`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/ssh`, `/db`, `/automation`): pass `isLoopback: this._isTrustedLocalRequest(req)` for maintenance/repair/install/toggle UI enablement and a separate `isSameMachine: isSameMachineRequest(req)` flag for strictly physical-host controls (such as Connector OAuth `Connect`, Download folder picker, and Chrome CDP launch).

#### Kept Strictly Same-Machine Loopback Only (`isSameMachineRequest`)
- `POST /api/download/pick-folder` (`src/shared/dashboard-routes/download-routes.js:193` — native host OS folder dialog).
- `GET /connector/oauth/start` & `GET /connector/oauth/callback` (`src/shared/dashboard-server.js:1844, 1879` — `127.0.0.1` OAuth browser redirect).
- `POST /api/browser/launch-cdp` (`src/shared/dashboard-server.js:2920` — launches visible Chrome window on host desktop; explicitly excluded from LAN access).

### Verification
- Add unit/integration tests in `test/` verifying:
  - Direct loopback client (`127.0.0.1`) is allowed for all actions.
  - Explicitly whitelisted Tailscale/LAN IP (`100.64.x.y` with `lanEnabled: true` and `lanAllowlist: '100.64.0.0/10'`) succeeds on `/api/self-repair`, `/api/services/:id/self-repair`, `/api/update/nightly`, `/api/download/install`, `/api/download/update-helpers`, `/api/desktop/remote/install-agent`, `/api/desktop/remote/uninstall-agent`, and `/api/clients/connect`, and receives `isLoopback: true` + `isSameMachine: false` in rendered dashboard views.
  - Non-whitelisted LAN IP (blank allowlist or IP outside allowlist) and forwarded requests (`X-Forwarded-For`) remain blocked (`403`).
  - `POST /api/download/pick-folder`, `GET /connector/oauth/start`, `GET /connector/oauth/callback`, and `POST /api/browser/launch-cdp` remain blocked (`403`) for non-loopback LAN IPs even when whitelisted.

---

## Phase 3 — Toggle Buttons & Switch Redraw Standardisation

### Objectives
Eliminate stale UI states and unconditional `el.disabled = false` bugs across all toggle and switch handlers:

1. **Extract a shared confirm-gated toggle helper (`data-confirm-toggle`)** in `src/shared/service-dashboard-helpers.js`:
   - Capture `const prevDisabled = el.disabled` before disabling during the request.
   - Support optional confirmation prompt, optimistic visual sync, automatic checkbox rollback on cancel/error, and deterministic `await refreshView()` on success.
   - Restore `el.disabled = prevDisabled` on error/cancel (never unconditionally unlocking a read-only-locked control).
2. **Migrate `/folder` security toggles** (`src/local-folder/dashboard-view.js:635–670`) onto the shared helper / `data-autosave-key` pipeline; add `WeakSet` listener guard and `lmcp:view-refreshed` hook.
3. **Migrate `/ssh` Global AI Commands & SFTP toggles** (`src/local-ssh/dashboard-view.js:587–621`) onto the shared pipeline (calling `refreshView()` instead of custom `refreshSshView()` and preserving `effectiveReadOnly` lock state); replace custom `handleModalInputClear` / `fetchJsonWithTimeout` (`L623–631`) with `window.lmcpPostJson` and `window.lmcpSetModalError`.
4. **Fix `/browser` `toolsetProfile` select and Playwright controls** (`src/local-browser/dashboard-view.js:46–67` and `src/shared/dashboard-ui.js:1770–1868`):
   - Trigger a deterministic status/tool-list refresh after `toolsetProfile` and Playwright setting mutations so visible tool pills, counts, Overview, and Security Posture cards redraw immediately.
   - Capture `prevDisabled` (respecting `readOnlyMode`) instead of unconditionally setting `disabled = false` in `finally`.

### Verification
- Add/update DOM and client-script unit tests confirming:
  - Toggling a switch under read-only/error rollback preserves `disabled` state.
  - Successful toggle mutations invoke `refreshView()` (or status refresh on `/browser`) and redraw dependent elements.

---

## Phase 4 — Nine-Service `toolsetProfile` Parity & Morph Guard Alignment

### Objectives
1. Move the `WeakSet`-guarded `toolsetProfile` change handler into `renderServiceClientScript()` in `src/shared/service-dashboard-helpers.js` (calling `await refreshView()` and preserving `prevDisabled`).
2. Render `renderToolsetProfileControlHtml()` inside `#sec-*-tools` across all 8 remaining services (`folder`, `terminal`, `desktop`, `download`, `connector`, `db`, `automation`, `ssh`) so all 9 services expose consistent `Full` / `Compact` profile switching.
3. Add consistent `WeakSet` listener guards and `lmcp:view-refreshed` re-bind hooks to `folder`, `terminal`, `desktop`, `download`, and `automation` so all 9 services survive `Idiomorph` refreshes cleanly without duplicate listeners.

### Verification
- Add a parity test asserting all 9 service dashboard views render `.toolset-profile-control` with matching `<label for="...">` and `role="status" aria-live="polite"`.
- Verify `POST /api/settings` with `{ toolsetProfile }` updates and redraws tool counts on every service view.

---

## Phase 5 — Telemetry Sparkline Hydration & Accessibility

### Objectives
1. Add a single `WeakSet`-guarded `lmcpInitSparklines()` helper in `src/shared/dashboard-shell.js` (or `service-dashboard-helpers.js`) that hydrates any `[data-sparkline-id]` element with `uPlot`, attaches a `ResizeObserver` for responsive resizing, and re-hydrates on `lmcp:view-refreshed`.
2. Wire real telemetry series arrays from `dashboard-server.js` into `local-download`, `local-db`, and `local-automation` (and optionally the remaining services where telemetry history exists) so sparklines render live charts instead of `values: []`.
3. **Accessibility fix**: omit `role="img"` (and set `aria-hidden="true"`) on `.telemetry-sparkline-canvas` when no data points are present, adding `role="img"` + descriptive `aria-label` only once hydrated with real data.

### Verification
- Verify sparkline markup tests pass for both empty-state (no `role="img"`) and populated-state (`role="img"` + `aria-label`).
- Verify `uPlot` initialisation guard prevents duplicate canvas instances across repeated `lmcp:view-refreshed` events.

---

## Phase 6 — Mobile Viewport (`375px`–`640px`), Wrapping & Coarse-Pointer Polish

### Objectives
Update `src/shared/css/common.scss` and rebuild `common.css`:
1. **`.btn` overflow protection**: add `max-width: 100%; overflow: hidden; text-overflow: ellipsis;` on `.btn` (or inside `<=640px`) so long labels cannot overflow `375px`–`390px` containers.
2. **Table readability & scroll-hint on mobile**:
   - Add `<=640px` relaxed `min-width` overrides for `.col-sm`, `.col-badges`, `.col-md`, `.col-host`, `.col-name`, `.col-lg`, `.col-xl`.
   - Add a subtle right-edge horizontal scroll fade indicator on `.table-wrap` at `<=640px` (matching `.hub-tabs` at `L4799–4800`).
3. **`.tool-toggle-item.pill` width guard**: add `max-width: 100%; overflow: hidden; text-overflow: ellipsis;` so long tool names (e.g., `automation_webhook_configure`) truncate cleanly inside mobile `.tool-toggle-grid` columns.
4. **`.toggle-field` / `.toggle-row` wrapping**: ensure `.toggle-title` wraps cleanly without stranding inline badges or `(ON — High Risk)` suffixes on orphan lines next to switches at `375px`.
5. **`.apidocs-method-group` grid guard**: change `grid-template-columns: repeat(2, 1fr)` (`L4808–4810`) to `repeat(2, minmax(0, 1fr))` at `<=640px`.
6. **Coarse-pointer `44px` touch targets**: include `select` and `.toolset-profile-select` in `@media (pointer: coarse)` (`L4838–4848`).

### Verification
- Run `npm run build:css`.
- Verify zero horizontal page overflow (`scrollWidth <= innerWidth`) and clean wrapping at `375px`, `390px`, and `640px` viewports.

---

## Phase 7 — Full Verification & CI Gate Check

### Objectives
1. Run full local verification suite:
   - `npm run build:css`
   - `npm run lint`
   - `npm run typecheck`
   - `npm test`
   - `npm run ci` (confirm all tests pass and coverage stays above the 75%/75%/75% thresholds)
2. Review `git diff` across all modified files to confirm no regressions, no unintended file changes, and complete alignment with `spec/rules.md`.
