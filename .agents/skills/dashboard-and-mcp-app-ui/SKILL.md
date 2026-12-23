---
name: dashboard-and-mcp-app-ui
description: Build, edit, or audit local-mcp loopback dashboard views, shared SCSS/CSS, and Antigravity MCP App panels. Use when modifying common.scss, dashboard-shell.js, service-dashboard-helpers.js, any service dashboard-view.js, dashboard-server.js routes, or any src/*/mcp-app/ panel.
---

# Dashboard and MCP App UI

Maintain visual consistency, accessibility, Idiomorph morph safety, and bundle sync across all `local-mcp` dashboard views and Antigravity MCP App panels.

## When to Use

- Editing `src/shared/css/common.scss` or any dashboard view (`/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`, `/automation`, `/hub`)
- Updating `src/shared/dashboard-shell.js`, `src/shared/service-dashboard-helpers.js`, or `src/shared/dashboard-server.js`
- Building or modifying any of the 9 Antigravity MCP App panels under `src/*/mcp-app/`
- Adding or changing loopback `/api/*` endpoints used by dashboard views

## Steps

1. **Keep styles in `common.scss` and rebuild bundles.** Put all dashboard CSS in `src/shared/css/common.scss` (never inline `<style>` overrides in view modules). Keep `font-weight <= 500`, `font-size >= 12px`, `color-scheme: dark` on `:root`, and WCAG AA contrast on `.btn.primary` and `.btn.danger:hover`. Run `npm run build` whenever `common.scss` or any `mcp-app/` source changes so `build:check` passes in CI.
2. **Preserve Idiomorph morph state.** Dashboard refreshes use `window.Idiomorph.morph` via `refreshView()`. Any client-populated widget inside a refreshed section must:

   - Listen to `lmcp:view-refreshed` and re-hydrate if needed.
   - Include `el.children.length > 0` in signature-cache early returns so DOM replacement never leaves empty containers.
   - Preserve open `<dialog open>` modals and multiple `<details>` states across morphs.

3. **Follow shared client helper conventions:**

   - Use `window.lmcpPostJson` for POST calls, `window.lmcpConfirm` / `window.lmcpPrompt` instead of native `confirm()`/`prompt()`, `window.lmcpCopyWithToast(text, { successMessage, errorMessage })` for copy buttons (never pass a raw string as the 2nd arg — it is silently ignored), and `renderLocalTimestampAttrs()` / `window.lmcpLocalizeTimestamps` for timestamps.
   - For confirm-gated checkboxes, set `data-no-autosave="true"` (never `data-autosave-key`), prompt only on `false -> true`, revert `.checked` on cancel, and roll back dependent controls if the POST fails.
   - Double-escape regex character classes (`\s+`, `\d`) inside JS template literals that emit inline `<script>` tags.

4. **Enforce MCP App panel safety.** Never use `innerHTML` in any `src/*/mcp-app/app.js` panel (use DOM builders from `src/shared/mcp-app-shell.js`). Restrict mutating controls via `canMutate()` (same-machine `localhost`, Read-Only OFF, non-`readonly` key profile). Keep `mcp-app-base.css` dark-mode fallback and input styles intact.
5. **Maintain API catalog and CSP parity.** Whenever adding or removing a `/api/*` route in `dashboard-server.js`, update `src/shared/api-docs-catalog.js` in lockstep (enforced by CI route-parity tests) and send all HTML responses (including error pages) through `sendHtml()` so CSP headers are never dropped.

## Gotchas

- **Stale bundled HTML/CSS:** Editing `common.scss` or `mcp-app/app.js` without running `npm run build` fails `npm run build:check` in CI.
- **Hidden `readonly` pill state:** Every sub-service (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`) must compute effective Read-Only as `service.readOnly || settings.readOnlyMode`, disable its Read-Only toggle when Global Read-Only is ON, and mark disabled tools with `.pill.disabled`.
- **Browser SSE transport filtering:** Use an allowlist check (`tr && tr !== 'browser'`) rather than a hardcoded service blocklist when filtering audit events on `/browser`.
