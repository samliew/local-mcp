---
name: dashboard-and-mcp-app-ui
description: Build, edit, or audit local-mcp loopback dashboard views, shared SCSS/CSS, and Antigravity MCP App panels. Use when modifying common.scss, dashboard-shell.js, service-dashboard-helpers.js, any service dashboard-view.js, dashboard-server.js routes, or any src/*/mcp-app/ panel.
---

# Dashboard and MCP App UI

Maintain visual consistency, accessibility, Idiomorph morph safety, and bundle sync across all `local-mcp` dashboards, guided wizards, and MCP App panels. Static parity checks (including `no-raw-dialog-in-views`, `wizard-a11y-contract`, `no-undefined-wizard-classes`, and `refresh-section-ids-exist`) are enforced by `npm run check:invariants`.

## When to Use

- Editing `src/shared/css/common.scss`, `dashboard-shell.js`, `service-dashboard-helpers.js`, `dashboard-server.js`, or any dashboard view (`/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`, `/automation`, `/ssh`, `/agents`, `/hub`)
- Modifying any Antigravity MCP App panel under `src/*/mcp-app/` or loopback `/api/*` endpoints

## Steps

1. **Styles, mobile & visual tokens:** Put CSS in `src/shared/css/common.scss` and run `npm run build` after SCSS or `mcp-app/` edits (checked by `build:check`). Keep `color-scheme: dark`, AA contrast on `.btn.primary`/`.btn.danger:hover`, compact single-row mobile (`<=640px`) topbar, `16px` mobile inputs, and larger `@media (pointer: coarse)` hit areas. Use `dashboard-icons.js` (`renderIconButton`, `renderSwitchHtml`, `renderToggleFieldHtml`, `renderReadOnlyToggleHtml`, `renderTableWrapHtml`), universal styled tooltips, `--svc-accent`, `.overview-card.status-{ok,warn,err}`, `.btn-danger-hover`, `.nav-status-dot`, `.lock-hint`, compact `<details>` Setup Guide, and flat `.tool-toggle-grid` (keep `.pill.disabled`).
2. **Idiomorph morph safety:** Client widgets inside `refreshView()` sections must listen to `lmcp:view-refreshed` (with `WeakSet` guards), check `el.children.length > 0` in signature caches, preserve open `<dialog open>` / `<details>`, avoid morphing active inputs, and add `data-idiomorph-ignore` on live panes/stateful buttons.
3. **Shared helpers, modals, toasts & Advanced Mode:**
   - Use `window.lmcpPostJson`, `window.lmcpWithButtonLock`, `window.lmcpConfirm`/`window.lmcpPrompt`, `window.lmcpCopyWithToast(text, { successMessage, errorMessage })`, and `renderLocalTimestampAttrs()`/`window.lmcpLocalizeTimestamps`.
   - Gate developer/telemetry sections with `data-advanced-only="true"`, never gate safety-critical controls (Global Pause, Read-Only, approvals, service enable/disable), and auto-enable Advanced Mode when navigating via deep-link hash or Command Palette to a hidden section.
   - Keep `#toast` as `popover="manual"` (`showPopover()`/`hidePopover()`, `inset: auto 20px 20px auto; margin: 0;`) so toasts render above `<dialog>`.
   - **Modals & Guided Wizards:** Always use `renderFormModalHtml({ errorId, footerHtml })` (never raw `<dialog>` or empty `footerHtml` with `.wizard-footer-row` in `bodyHtml`), omit duplicate **Close** buttons (keep **Cancel**), use `.wizard-field-row` (2-col) / `.wizard-summary-grid` (auto-fit cards) instead of `.wizard-policy-grid` / `.wizard-review-grid`, use `.visually-hidden` (never `.sr-only`), include `aria-current="step"`, `role="radiogroup"`/`role="radio"`, and `role="status" aria-live="polite"`, and use non-throwing `fetch` with `X-LMCP-CSRF` when a probe legitimately returns structured JSON on non-2xx (e.g. HTTP `503` `needsPin`).
   - Prefer `.tool-toggle-grid` + `.chip-check` with **Select All** `.switch.switch-sm` over comma-separated inputs.
   - Confirm-gated checkboxes: `data-no-autosave="true"`, prompt only `false -> true`, revert on cancel/POST failure.
   - Double-escape regex classes (`\\s+`, `\\d`) and newlines (`\\n`) in inline `<script>` templates; verify with `tests/shared/dashboard-script-syntax.test.js`.
   - Use plain English for Security Posture labels/tooltips (avoid jargon like `IMDS`, `TOFU`, `worker`).
4. **MCP App live refresh & LAN visibility:** Gate mutations via `canMutate()`; use `startAutoRefresh(fn, intervalMs)` (pauses on `document.hidden`, guards in-flight overlap, stops in `onClose`). Pass `isSameMachine: sameMachine` into SSR views: hide host-screen buttons when `false`, keep headless actions visible, and show `install-meshagent`/`uninstall-meshagent` when `elevatedHelper.taskInstalled` or `method === 'scheduled-task'`.
5. **API catalog & visual check:** Sync `api-docs-catalog.js` with `/api/*`, send HTML via `sendHtml()`/`sendDashboardHtml()`, and check `1440px` + `390px` viewports after CSS/view edits.

## Gotchas

- **10-service views & sparkline placement:** All 10 services (including `/agents`) have dedicated `dashboard-view.js` modules (type `navItems` as `Parameters<typeof renderDashboardHtml>[0]`). Use `renderToolsetProfileControlHtml` (`44px` target, `role="status"`, `WeakSet` guard) and place `renderTelemetrySparklineHtml` directly after `renderTelemetrySection(...)` (cards close with `</details>`, not `</section>`).
- **Read-Only pill & toggle redraws:** Compute effective Read-Only as `service.readOnly || settings.readOnlyMode`, disable toggle when Global Read-Only is ON, mark disabled tools `.pill tool-toggle-item disabled`, and ensure `data-autosave-key="readOnly"` calls `syncToolGroupCheckboxes(document)` on both optimistic apply and rollback while locking dependent controls (`select[data-toolset-profile-service]`).
- **Global paused banner class:** `#global-paused-banner` uses `.banner` (`display: none`) + `.show` (`display: flex`), not `.hidden` — toggle `.show` on pause/resume.
- **Browser SSE filter:** Use allowlist `tr && tr !== 'browser'` for `/browser` audit events.
