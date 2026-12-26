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
   - **Mobile (`<=640px`) & touch:** Compact single-row topbar, no double-padding on `.sec-body`, `16px` mobile inputs (no iOS auto-zoom), larger hit areas under `@media (pointer: coarse)`.
   - **Icons, tooltips & color:** Use `src/shared/dashboard-icons.js` (`renderIconButton`) for `.btn-icon` row actions and responsive card buttons (icon+label desktop, icon-only `<=640px`). Use `popover="hint"` tooltips (`[title]`/`[data-tooltip]`), `--svc-accent`, `.overview-card.status-{ok,warn,err}`, `.btn-danger-hover` on routine destructive actions, `.nav-status-dot`, `.lock-hint` (`Loopback only`/`RO`), compact `<details>` Setup Guide, and flat `.tool-toggle-grid` (keep `.pill.disabled`).
2. **Idiomorph morph safety:** Refreshes use `window.Idiomorph.morph` via `refreshView()`. Client-populated widgets inside refreshed sections must listen to `lmcp:view-refreshed`, include `el.children.length > 0` in signature-cache early returns, preserve open `<dialog open>` / `<details>` states, avoid morphing active inputs, and put `data-idiomorph-ignore` on live output panes or stateful action buttons. Keep `refreshSectionIds` complete.
3. **Shared helpers, modals, toasts & copy:**
   - Use `window.lmcpPostJson`, `window.lmcpConfirm`/`window.lmcpPrompt` (no native dialogs), `window.lmcpCopyWithToast(text, { successMessage, errorMessage })` (never a raw string 2nd arg), and `renderLocalTimestampAttrs()`/`window.lmcpLocalizeTimestamps`.
   - Keep `#toast` as `popover="manual"` promoted via `showPopover()`/`hidePopover()` (hide first if open) with `inset: auto 20px 20px auto; margin: 0;` in `.toast` so notifications render above `<dialog>` modals.
   - Omit duplicate **Close** buttons from `renderFormModalHtml` footers (keep **Cancel** for forms/destructive dialogs). For modal forms, add `required`, an inline `<div class="svc-note svc-note-error mt-10 hidden" role="alert" aria-live="assertive">`, client-side checks, server-error catch, and clear on `input`.
   - For multi-select lists (e.g. hosts), prefer `.tool-toggle-grid` + `.chip-check` with a **Select All** `.switch.switch-sm` (`checked`/`indeterminate`) over comma-separated inputs.
   - For confirm-gated checkboxes: set `data-no-autosave="true"`, prompt only `false -> true`, revert `.checked` on cancel, and roll back dependent controls on POST failure.
   - Double-escape regex classes (`\\s+`, `\\d`) and newlines (`\\n`, `/\\r?\\n/`) in template literals; verify with `tests/shared/dashboard-script-syntax.test.js`.
   - Write Security Posture labels/tooltips in plain English (e.g. `Changes require approval`, `Checks permissions first`, `Host keys pinned`, `Admin mode enabled on-demand`) — avoid jargon (`IMDS`, `TOFU`, `fail-closed cron writes`, `static scope preflight`, `worker`).
4. **MCP App safety & LAN visibility:** Never use `innerHTML` in `src/*/mcp-app/app.js` (use `mcp-app-shell.js` builders); gate mutations via `canMutate()`. Pass `isSameMachine: sameMachine` into SSR views: when `false`, hide host-screen-only buttons (`toggle-tray`, `pick-folder`, `pick-download-folder`, `#btn-elevated-task-{install,uninstall}`); keep headless user-space actions visible (`install-mdm`, `mdm-update-helpers`, `launch-remote-desktop`, `revoke-all-remote-shares`), and show `install-meshagent`/`uninstall-meshagent` when `elevatedHelper.taskInstalled` or `method === 'scheduled-task'`.
5. **API catalog, CSP & checks:** Sync `api-docs-catalog.js` with `/api/*`. Send HTML via `sendHtml()`/`sendDashboardHtml()`, scoping `HUB_HTML_CSP` (`img-src https:`) to `/hub`. Check `1440px` + `390px` after CSS/view edits.

## Gotchas

- **Stale bundles:** Editing `common.scss` or `mcp-app/app.js` without `npm run build` fails `build:check`.
- **Read-Only pill state:** Compute effective Read-Only as `service.readOnly || settings.readOnlyMode`, disable the toggle when Global Read-Only is ON, and mark disabled tools `.pill tool-toggle-item disabled`.
- **Browser SSE filter:** Use allowlist `tr && tr !== 'browser'` for `/browser` audit events.
- **Per-Tool Access, carets & toggles:** Always pass explicit `groups` to `renderToolTogglesHtml()` covering all tool categories. Use `sec-details` + `section-summary`, `.toggle-list`/`.switch`, and `title: 'Local <Name>'`.
- **Duplicate `beforeunload`:** `dashboard-shell.js` owns SSE `beforeunload` cleanup; avoid redundant `beforeunload` listeners in service views.
