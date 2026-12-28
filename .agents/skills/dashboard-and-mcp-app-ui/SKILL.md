---
name: dashboard-and-mcp-app-ui
description: Build, edit, or audit local-mcp loopback dashboard views, shared SCSS/CSS, and Antigravity MCP App panels. Use when modifying common.scss, dashboard-shell.js, service-dashboard-helpers.js, any service dashboard-view.js, dashboard-server.js routes, or any src/*/mcp-app/ panel.
---

# Dashboard and MCP App UI

Maintain visual consistency, accessibility, Idiomorph morph safety, and bundle sync across all `local-mcp` dashboards and MCP App panels.

## When to Use

- Editing `src/shared/css/common.scss`, `dashboard-shell.js`, `service-dashboard-helpers.js`, `dashboard-server.js`, or any dashboard view (`/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`, `/automation`, `/ssh`, `/hub`)
- Modifying any Antigravity MCP App panel under `src/*/mcp-app/` or loopback `/api/*` endpoints

## Steps

1. **Styles & bundles:** Put CSS in `src/shared/css/common.scss` (no inline `<style>`). Keep `font-weight <= 500`, `font-size >= 12px`, `color-scheme: dark`, AA contrast on `.btn.primary`/`.btn.danger:hover`, and run `npm run build` after `common.scss` or `mcp-app/` edits.
   - **Mobile (`<=640px`) & touch:** Compact single-row topbar, no double-padding on `.sec-body`, `16px` mobile inputs, larger hit areas under `@media (pointer: coarse)`.
   - **Icons, tooltips & colour:** Use `dashboard-icons.js` (`renderIconButton`) for `.btn-icon` row actions. Use `popover="hint"` tooltips, `--svc-accent`, `.overview-card.status-{ok,warn,err}`, `.btn-danger-hover`, `.nav-status-dot`, `.lock-hint`, compact `<details>` Setup Guide, and flat `.tool-toggle-grid` (keep `.pill.disabled`).
2. **Idiomorph morph safety:** Refreshes use `window.Idiomorph.morph` via `refreshView()`. Client widgets inside refreshed sections must listen to `lmcp:view-refreshed` (with `WeakSet` listener guards), check `el.children.length > 0` in signature caches, preserve open `<dialog open>` / `<details>`, avoid morphing active inputs, and add `data-idiomorph-ignore` on live panes/stateful buttons.
3. **Shared helpers, modals, toasts & copy:**
   - Use `window.lmcpPostJson`, `window.lmcpConfirm`/`window.lmcpPrompt`, `window.lmcpCopyWithToast(text, { successMessage, errorMessage })`, and `renderLocalTimestampAttrs()`/`window.lmcpLocalizeTimestamps`.
   - Keep `#toast` as `popover="manual"` (`showPopover()`/`hidePopover()`, `inset: auto 20px 20px auto; margin: 0;`) so toasts render above `<dialog>`.
   - Omit duplicate **Close** buttons in `renderFormModalHtml` footers (keep **Cancel**). Add `required`, inline `role="alert"` error box, client checks, server-error catch, and clear on `input`.
   - Prefer `.tool-toggle-grid` + `.chip-check` with **Select All** `.switch.switch-sm` over comma-separated inputs.
   - Confirm-gated checkboxes: `data-no-autosave="true"`, prompt only `false -> true`, revert on cancel/POST failure.
   - Double-escape regex classes (`\\s+`, `\\d`) and newlines (`\\n`) in inline `<script>` templates; verify with `tests/shared/dashboard-script-syntax.test.js`.
   - Use plain English for Security Posture labels/tooltips (avoid jargon like `IMDS`, `TOFU`, `worker`).
4. **MCP App safety, live refresh & LAN visibility:** Never use `innerHTML` in `src/*/mcp-app/app.js` (use `mcp-app-shell.js` builders); gate mutations via `canMutate()`; use `startAutoRefresh(fn, intervalMs)` (pauses on `document.hidden`, guards in-flight overlap, stops in `onClose`). Pass `isSameMachine: sameMachine` into SSR views: hide host-screen buttons when `false`, keep headless actions visible, and show `install-meshagent`/`uninstall-meshagent` when `elevatedHelper.taskInstalled` or `method === 'scheduled-task'`.
5. **API catalog, CSP & checks:** Sync `api-docs-catalog.js` with `/api/*`. Send HTML via `sendHtml()`/`sendDashboardHtml()`, scoping `HUB_HTML_CSP` (`img-src https:`) to `/hub`. Check `1440px` + `390px` after CSS/view edits.

## Gotchas

- **9-service dedicated views & shared helpers:** All 9 services (including `src/local-browser/dashboard-view.js`, typing `navItems` as `Parameters<typeof renderDashboardHtml>[0]`) have dedicated `dashboard-view.js` modules. Use `renderToolsetProfileControlHtml` (`44px` target, `role="status"`, `WeakSet` guard) and place `renderTelemetrySparklineHtml` directly after `renderTelemetrySection(...)` (service views close cards with `</details>`, not `</section>`).
- **Stale bundles:** Editing `common.scss` or `mcp-app/app.js` without `npm run build` fails `build:check`.
- **Read-Only pill state:** Compute effective Read-Only as `service.readOnly || settings.readOnlyMode`, disable toggle when Global Read-Only is ON, and mark disabled tools `.pill tool-toggle-item disabled`.
- **Browser SSE filter:** Use allowlist `tr && tr !== 'browser'` for `/browser` audit events.
- **Per-Tool Access, carets & toggles:** Always pass explicit `groups` to `renderToolTogglesHtml()`. Use `sec-details` + `section-summary`, `.toggle-list`/`.switch`, and `title: 'Local <Name>'`.
- **Duplicate `beforeunload`:** `dashboard-shell.js` owns SSE `beforeunload` cleanup; avoid redundant `beforeunload` listeners.
