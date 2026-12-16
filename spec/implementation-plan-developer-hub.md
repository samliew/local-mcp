# Developer Hub (`/hub`) Refactor Plan

## Goal Description
Refactor the existing **Tool Playground** (`/playground`) and **API Docs** (`/api-docs`, implemented in commit `ce3980c`) pages into a single unified **Developer Hub** page at `/hub` alongside a new **Documentation** tab that renders `README.md` as HTML. Consolidate the header brand-switcher dropdown so both links are replaced by one **Developer Hub** entry, while redirecting legacy routes (`/playground`, `/api-docs`, `/docs`) to their respective tabs on `/hub`.

## Confirmed Design Decisions
- **Single Dropdown Entry**: Replace `Tool Playground` and `API Docs` in `#brand-switcher-menu` with one link: **Developer Hub** (`/hub`).
- **Top Tab Bar (`?tab=docs|api|playground`)**:
  - **Documentation (`docs`, default)**: Live-parsed `README.md` rendered as XSS-safe HTML with a left sidebar containing auto-generated anchor TOC (`H2`/`H3`), **Quick Links** (GitHub Repo, pre-filled **Report Bug** button, Releases, MCP Spec docs), and a **Runtime & Environment** card (version, Node.js, OS/arch, ports, enabled services + **Copy System Info** button).
  - **API Reference (`api`)**: Reuses the existing `src/shared/api-docs-catalog.js` and `src/shared/dashboard-api-docs.js` UI (collapsible rows, search/filter, Copy JSON, Copy `curl`, Download JSON `/api/docs?download=1`).
  - **Tool Playground (`playground`)**: Reuses the existing `src/shared/dashboard-playground.js` UI.
- **Zero-Dependency Markdown Renderer**: Native XSS-safe GFM Markdown-to-HTML renderer cached by `README.md` `mtimeMs` so edits appear immediately on refresh.

## Proposed Changes

### Navigation Shell
#### [MODIFY] `src/shared/dashboard-shell.js`
- In `renderDashboardShell()`, replace the default appended `playground` and `api-docs` nav items with a single `{ id: 'hub', label: 'Developer Hub', href: '/hub' }` entry (unless already present in `navItems`).

#### [MODIFY] `src/shared/shared-dashboard-view.js`
- Update the quick-start link from `<a href="/playground">Tool Playground</a>` to `<a href="/hub?tab=playground">Tool Playground</a>`.

---

### Native Markdown Renderer
#### [NEW] `src/shared/markdown-renderer.js`
- Zero-dependency `// @ts-check` ES module exporting:
  - `slugifyHeading(text)` — GitHub-compatible anchor slug generator (handles duplicates with `-1`, `-2` suffixes so `README.md` TOC links resolve accurately).
  - `renderMarkdownToHtml(markdown)` — Returns `{ html, headings: Array<{ level: number, text: string, id: string }> }`. Strictly escapes raw HTML first (XSS-safe), then parses GFM fenced code blocks (with copy button wrapper), headings (`H1`–`H6` with `id`), GFM pipe tables (wrapped in `.table-wrap`), unordered/ordered lists, blockquotes, horizontal rules, inline code, bold/italic, and safe links (`http:`, `https:`, `#anchor`, relative paths; blocks `javascript:`).
  - `loadReadmeHtml(readmePath)` — Reads `README.md` and caches `{ mtimeMs, html, headings }` in memory, re-parsing automatically whenever `mtimeMs` changes.

---

### Reusable Tab Parts & Unified Hub View
#### [MODIFY] `src/shared/dashboard-api-docs.js`
- Extract and export `renderApiDocsParts()` returning `{ bodyHtml, scriptHtml }` so `dashboard-hub.js` embeds the API Reference tab without duplicating markup or client JS. Keep `renderApiDocsView()` as a thin wrapper for backward compatibility.

#### [MODIFY] `src/shared/dashboard-playground.js`
- Extract and export `renderPlaygroundParts(tools)` returning `{ bodyHtml, scriptHtml }` so `dashboard-hub.js` embeds the Tool Playground tab without duplicating markup or client JS. Keep `renderPlaygroundView()` as a thin wrapper for backward compatibility.

#### [NEW] `src/shared/dashboard-hub.js`
- Export `renderDeveloperHubView(state)` using `renderDashboardShell({ title: 'Developer Hub', activeId: 'hub', ... })`.
- Render the top tab bar (`Documentation`, `API Reference`, `Tool Playground`) with `role="tablist"` and URL `?tab=` syncing via `history.replaceState`.
- **Documentation tab (`#hub-panel-docs`)**:
  - **Left sidebar**:
    - **Quick Links**: GitHub Repo (`https://github.com/samliew/local-mcp`), **Report Bug** button (pre-filled `https://github.com/samliew/local-mcp/issues/new?title=...&body=...` containing redacted version, Node.js, OS/arch, and enabled services), Releases, and MCP Spec (`https://modelcontextprotocol.io`).
    - **Runtime & Environment** card: Local MCP version (`package.json`), Node.js version, OS/arch, Dashboard & Gateway ports, enabled services count, and a **Copy System Info** button.
    - **On This Page (TOC)**: Auto-generated anchor links from `README.md` `H2`/`H3` headings.
  - **Main panel**: Rendered `README.md` HTML inside `.markdown-body` with copy buttons on fenced code blocks.
- **API Reference tab (`#hub-panel-api`)**: Embeds `renderApiDocsParts()`.
- **Tool Playground tab (`#hub-panel-playground`)**: Embeds `renderPlaygroundParts(state.tools)`.

---

### Dashboard Server Routes
#### [MODIFY] `src/shared/dashboard-server.js`
- Import `renderDeveloperHubView` from `./dashboard-hub.js` and `loadReadmeHtml` from `./markdown-renderer.js`.
- Add `GET /hub` route rendering `renderDeveloperHubView(...)` with `DASHBOARD_HTML_CSP` and standard security headers, reading `?tab=docs|api|playground` (default `docs`).
- Redirect legacy routes cleanly:
  - `GET /playground` → `302 /hub?tab=playground`
  - `GET /api-docs` → `302 /hub?tab=api`
  - `GET /docs` → `302 /hub?tab=docs`
- Keep `GET /api/docs` (JSON + `?download=1`), `GET /api/playground/tools`, and `POST /api/playground/invoke` unchanged.

---

### Shared Stylesheet
#### [MODIFY] `src/shared/css/common.scss`
- Add styles for `.hub-tabs`, `.hub-tab`, `.hub-layout`, `.markdown-body` (headings, tables, blockquotes, code blocks, inline code), `.hub-toc`, `.hub-meta-card`, and responsive breakpoints (`font-size >= 12px`, zero inline `<style>` blocks).
- Rebuild `src/shared/css/dist/common.css` via `npm run build`.

---

### Tests & Documentation
#### [NEW] `tests/shared/markdown-renderer.test.js`
- Test GFM headings + slugify + duplicate slugs, tables, fenced code blocks, lists, inline formatting, XSS escaping (`<script>`, `javascript:` links), and `mtimeMs` caching.

#### [NEW] `tests/shared/dashboard-hub.test.js`
- Verify `GET /hub` (`200`), `GET /playground` (`302` → `/hub?tab=playground`), `GET /api-docs` (`302` → `/hub?tab=api`), `GET /docs` (`302` → `/hub?tab=docs`).
- Verify single **Developer Hub** dropdown entry in `#brand-switcher-menu` (no separate `Tool Playground` or `API Docs` links).
- Verify Documentation tab renders `README.md` headings/TOC, GitHub Repo link, pre-filled Report Bug URL, and Runtime Info.

#### [MODIFY] `tests/shared/dashboard-api-docs.test.js`
- Update the HTTP test for `GET /api-docs` to expect `302` → `/hub?tab=api` (while keeping the CI route-parity test, catalog integrity test, and `GET /api/docs` JSON tests intact).

#### [MODIFY] `spec/architecture.md` & `spec/context.md`
- Document `markdown-renderer.js` and `dashboard-hub.js` in `spec/architecture.md` and append a summary to `spec/context.md`.

## Verification Plan

### Automated Tests
1. Run targeted unit tests:
   ```powershell
   node --test tests/shared/markdown-renderer.test.js tests/shared/dashboard-hub.test.js tests/shared/dashboard-api-docs.test.js tests/shared/dashboard-server.test.js
   ```
2. Rebuild CSS, format, and run full CI gate:
   ```powershell
   npm run build; npm run format; npm run ci
   ```

### Manual Verification
1. Open `http://127.0.0.1:8933/` and confirm the header dropdown has a single **Developer Hub** link.
2. Open `/hub` and verify all three tabs (`Documentation`, `API Reference`, `Tool Playground`), TOC anchor links, pre-filled **Report Bug** link, **Copy System Info**, and legacy redirects (`/playground`, `/api-docs`, `/docs`).
