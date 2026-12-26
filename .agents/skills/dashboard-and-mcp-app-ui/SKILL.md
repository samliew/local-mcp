---
name: dashboard-and-mcp-app-ui
description: Build, edit, or audit local-mcp loopback dashboard views, shared SCSS/CSS, and Antigravity MCP App panels. Use when modifying common.scss, dashboard-shell.js, service-dashboard-helpers.js, any service dashboard-view.js, dashboard-server.js routes, or any src/*/mcp-app/ panel.
---

# Dashboard and MCP App UI

Maintain visual consistency, accessibility, Idiomorph morph safety, and bundle sync across all `local-mcp` dashboard views and Antigravity MCP App panels.

## When to Use

- Editing `src/shared/css/common.scss` or any dashboard view (`/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`, `/automation`, `/ssh`, `/hub`)
- Updating `src/shared/dashboard-shell.js`, `src/shared/service-dashboard-helpers.js`, or `src/shared/dashboard-server.js`
- Building or modifying any of the 10 Antigravity MCP App panels under `src/*/mcp-app/`
- Adding or changing loopback `/api/*` endpoints used by dashboard views

## Steps

1. **Keep styles in `common.scss` and rebuild bundles.** Put dashboard CSS in `src/shared/css/common.scss` (no inline `<style>`). Keep `font-weight <= 500`, `font-size >= 12px`, `color-scheme: dark`, and AA contrast on `.btn.primary`/`.btn.danger:hover`. Run `npm run build` after `common.scss` or `mcp-app/` edits.
   - **Mobile (`<=640px`) & touch hygiene:** Keep the single-row sticky topbar compact, avoid double-padding on `.sec-body`, keep mobile inputs at `16px` (prevents iOS Safari auto-zoom), and expand hit areas under `@media (pointer: coarse)`.
   - **Icons, tooltips, color & de-pilling:** Use `src/shared/dashboard-icons.js` (`renderIconButton`) for icon-only table row actions (`.btn-icon`) and responsive card/section buttons (icon+label on desktop, icon-only on `<=640px`). Rely on the shell's universal top-layer `popover="hint"` tooltip engine (`[title]` / `[data-tooltip]` on hover, `:focus-visible`, and touch-hold). Use per-service `--svc-accent` colors, status-tinted `.overview-card.status-{ok,warn,err}`, `.btn-danger-hover` for routine destructive actions, `.nav-status-dot` in the nav picker, inline `.lock-hint` (`Loopback only`/`RO`) on locked controls, a 1-line compact `<details>` Setup Guide, and flat `.tool-toggle-grid` (retaining `.pill.disabled` on disabled items).
2. **Preserve Idiomorph morph state.** Dashboard refreshes use `window.Idiomorph.morph` via `refreshView()`. Any client-populated widget inside a refreshed section must:

   - Listen to `lmcp:view-refreshed` and re-hydrate if needed.
   - Include `el.children.length > 0` in signature-cache early returns so DOM replacement never leaves empty containers.
   - Preserve open `<dialog open>` modals and multiple `<details>` states across morphs.
   - Skip morphing or restore focus on active inputs/checkboxes inside refreshed sections, and keep `refreshSectionIds` complete for every dynamic card.

3. **Follow shared client helper conventions:**

   - Use `window.lmcpPostJson` for POST calls, `window.lmcpConfirm` / `window.lmcpPrompt` instead of native `confirm()`/`prompt()`, `window.lmcpCopyWithToast(text, { successMessage, errorMessage })` for copy buttons (never pass a raw string as the 2nd arg — it is silently ignored), and `renderLocalTimestampAttrs()` / `window.lmcpLocalizeTimestamps` for timestamps.
   - For confirm-gated checkboxes, set `data-no-autosave="true"` (never `data-autosave-key`), prompt only on `false -> true`, revert `.checked` on cancel, and roll back dependent controls if the POST fails.
   - Double-escape regex character classes (`\\s+`, `\\d`) and newline literals (`\\n`, `/\\r?\\n/`) inside JS template literals that emit inline `<script>` tags, and verify with `node --test tests/shared/dashboard-script-syntax.test.js`.

4. **Enforce MCP App panel safety.** Never use `innerHTML` in `src/*/mcp-app/app.js` (use `mcp-app-shell.js` builders). Gate mutations via `canMutate()` (`localhost`, Read-Only OFF, non-`readonly` key). Keep `mcp-app-base.css` dark-mode fallback.

- **LAN visibility:** Pass `isSameMachine: sameMachine` into SSR views. When `false`, hide host-screen-only buttons (`toggle-tray`, `pick-folder`, `pick-download-folder`, `#btn-elevated-task-{install,uninstall}`). Keep headless user-space actions visible (`install-mdm`, `mdm-update-helpers`, `launch-remote-desktop`, `revoke-all-remote-shares`), and show `install-meshagent`/`uninstall-meshagent` when `elevatedHelper.taskInstalled` or `method === 'scheduled-task'`.

5. **Maintain API catalog, CSP parity, and visual checks.** Keep `api-docs-catalog.js` synced with `/api/*`. Send HTML via `sendHtml()`/`sendDashboardHtml()`, scoping `HUB_HTML_CSP` (`img-src https:`) to `/hub`. Verify `1440px` + `390px` in Playwright after CSS/view edits.

## Gotchas

- **Stale bundled HTML/CSS:** Editing `common.scss` or `mcp-app/app.js` without running `npm run build` fails `npm run build:check` in CI.
- **Hidden `readonly` pill state:** Every sub-service (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`, `db`, `automation`, `ssh`) must compute effective Read-Only as `service.readOnly || settings.readOnlyMode`, disable its Read-Only toggle when Global Read-Only is ON, and mark disabled tools with `.pill tool-toggle-item disabled` (preserving `.pill.disabled`).
- **Browser SSE transport filtering:** Use an allowlist check (`tr && tr !== 'browser'`) rather than a hardcoded service blocklist when filtering audit events on `/browser`.
- **Inline `<script>` template escaping:** Unescaped `\n` inside single-quoted strings or `/\r?\n/` in JS template literals compiles in Node but throws a browser `SyntaxError`. Always keep `tests/shared/dashboard-script-syntax.test.js` green.
- **Per-Tool Access, carets & toggles:** Always pass explicit `groups` to `renderToolTogglesHtml()` covering all tool categories (`exec`, `ui`, `automation`, `macro`, `panel`, etc.) or tools are silently hidden. Use `class="sec-details"` + `class="section-summary"` (prevents double carets), `.toggle-list`/`.switch` (no raw checkboxes), and `title: 'Local <Name>'`.
