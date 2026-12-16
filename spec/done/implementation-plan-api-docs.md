# Dashboard API Documentation Page (`/api-docs`) Implementation Plan

## Goal Description
Add a dedicated **API Docs** page (`/api-docs`) to the Local MCP dashboard that documents every loopback Dashboard `/api/*` endpoint in `src/shared/dashboard-server.js`, with descriptions, parameters, status codes, and realistic example request/response payloads. Add an **API Docs** link immediately after **Tool Playground** in the header brand-switcher menu across all dashboard views, expose a machine-readable `GET /api/docs` JSON endpoint, and enforce 100% route coverage via an automated CI route-parity test.

## Design Decisions (Confirmed)
- **Scope**: Dashboard `/api/*` routes only (loopback dashboard server, including `GET /api/docs` itself); Gateway MCP/REST/OAuth routes are excluded.
- **Interactivity**: Read-only documentation with **Copy JSON** and **Copy `curl`** buttons using the live dashboard origin (`window.location.origin`), keeping mutating endpoints safe.
- **Layout**: Collapsible Swagger-style endpoint rows (method badge + monospace path + 1-line summary visible by default; click to expand description, params, status codes, and request/response payloads), plus **Expand All / Collapse All**, search, HTTP method filter (`All` / `GET` / `POST`), and a category sidebar with live filtered counts.
- **Machine-Readable Export**: `GET /api/docs` JSON endpoint + **Download JSON** button on the page.
- **Drift Prevention**: Automated CI unit test that scans `src/shared/dashboard-server.js` for all `/api/*` routes and fails if any route is missing from or stale in `src/shared/api-docs-catalog.js`.

## Proposed Changes

### Navigation Shell
#### [MODIFY] `src/shared/dashboard-shell.js`
- In `renderDashboardShell()`, right after ensuring `{ id: 'playground', label: 'Tool Playground', href: '/playground' }` is in `navItems`, insert `{ id: 'api-docs', label: 'API Docs', href: '/api-docs' }` immediately after `playground` (if not already present).
- Every dashboard page (`/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/playground`, `/api-docs`) will automatically display **API Docs** right after **Tool Playground** in `#brand-switcher-menu`.

---

### API Endpoint Catalog
#### [NEW] `src/shared/api-docs-catalog.js`
- Create a `// @ts-check` ES module with strict JSDoc `@typedef` definitions (`ApiParamDoc`, `ApiEndpointDoc`, `ApiCategoryDoc`).
- Export `API_DOC_CATEGORIES` and `API_ENDPOINTS` covering all ~80 Dashboard `/api/*` routes grouped into logical categories:
  1. **Status, Events & Lifecycle**: `GET /api/status`, `GET /api/shared/status`, `GET /api/events`, `GET /api/telemetry/history`, `GET /api/qr`, `GET /api/docs`, `POST /api/self-repair`, `POST /api/diagnostics/dismiss`, `POST /api/restart`, `POST /api/shutdown`
  2. **Settings, Security & Approvals**: `POST /api/settings`, `POST /api/shared/settings`, `GET /api/settings/export`, `POST /api/settings/import`, `POST /api/pause`, `POST /api/funnel`, `POST /api/startup`, `GET /api/approvals`, `POST /api/approvals/:id/decide`
  3. **Tokens, Keyring & OAuth Clients**: `POST /api/token/rotate`, `POST /api/keyring/rotate`, `POST /api/keyring/add`, `POST /api/keyring/active`, `POST /api/keyring/delete`, `POST /api/oauth/pending/:id`, `POST /api/oauth/clients/:id/revoke`
  4. **Services & Public Tunnel**: `POST /api/services/:id/enable`, `POST /api/services/:id/restart`, `POST /api/services/:id/tray`, `POST /api/services/restart-all`, `POST /api/tunnel/provider`, `POST /api/tunnel/regenerate`
  5. **Audit & Screenshots**: `GET /api/audit`, `GET /api/audit/export`, `POST /api/audit/clear`, `GET /api/screenshots/:id`, `POST /api/screenshots/clear`
  6. **LLM Task Agent & Playground**: `GET /api/agent/status`, `POST /api/agent/probe`, `POST /api/agent/secrets`, `POST /api/agent/test`, `GET /api/playground/tools`, `POST /api/playground/invoke`
  7. **Local Browser**: `POST /api/playwright/restart`
  8. **Local Folder**: `POST /api/folder/mounts`, `/mounts/pick`, `/mounts/add`, `/mounts/remove`, `/security`, `/presets`, `GET /presets/suggest`, `POST /jobs/:id/stop`, `GET /snapshots`, `POST /snapshots/:id/revert`
  9. **Local Terminal**: `GET /api/terminal/stream`, `POST /api/terminal/input`, `/resize`, `/settings`, `/sessions/kill`
  10. **Local Desktop & Remote Access**: `POST /api/desktop/settings`, `GET /remote/devices`, `/remote/shares`, `/remote/logs`, `POST /remote/launch`, `/remote/revoke`, `/remote/revoke-all`, `/remote/restart`, `/remote/install-agent`, `/remote/uninstall-agent`
  11. **Local Download**: `GET /api/download/status`, `/logs`, `POST /settings`, `/install`, `/self-check`, `/update-helpers`, `/restart`, `/pick-folder`, `/add`, `/action`, `/queue`
- Each endpoint entry includes:
  - `id`, `method` (`'GET' | 'POST'`), `path`, `category`, `summary`, `description`
  - Optional `params` (`name`, `in`: `'path' | 'query'`, `type`, `required`, `description`)
  - `requestExample` (JSON object or `null` for bodyless GETs)
  - `responseExample` (realistic JSON object or string note for SSE/binary streams)
  - `statusCodes` (array of `{ code, description }`)

---

### API Docs View & Server Routes
#### [NEW] `src/shared/dashboard-api-docs.js`
- Export `renderApiDocsView(state)` using `renderDashboardShell()` with `activeId: 'api-docs'`, `title: 'API Docs'`.
- Layout (`.apidocs-layout`):
  - **Left sidebar**: Search input, HTTP method filter (`All`, `GET`, `POST`), and clickable category list with live filtered endpoint counts.
  - **Main toolbar**: Filtered endpoint count, **Expand All / Collapse All** buttons, and **Download JSON** link/button (`/api/docs?download=1`).
  - **Collapsible endpoint rows**: Native `<details class="apidocs-item">` rows showing method badge (`GET` / `POST`), monospace path, and 1-line summary. Expanding reveals:
    - Full description & status code pills
    - Path/query parameters table (when applicable)
    - Side-by-side (or stacked on narrow viewports) **Request Payload** and **Response Payload** `<pre class="snippet">` blocks with **Copy JSON** buttons
    - **Copy `curl`** button generating a ready-to-run `curl` command using `window.location.origin`
- Double-escape regexes inside template-literal `<script>` per `AGENTS.md` Section 7.

#### [MODIFY] `src/shared/dashboard-server.js`
- Import `renderApiDocsView` from `./dashboard-api-docs.js` and `API_DOC_CATEGORIES`, `API_ENDPOINTS` from `./api-docs-catalog.js`.
- Add `GET /api-docs` route right after `GET /playground` with `DASHBOARD_HTML_CSP` and standard security headers.
- Add `GET /api/docs` route returning `{ version, categories: API_DOC_CATEGORIES, endpoints: API_ENDPOINTS }` as JSON (and `Content-Disposition: attachment; filename="local-mcp-api-docs.json"` when `?download=1` is present).

---

### Shared Stylesheet
#### [MODIFY] `src/shared/css/common.scss`
- Add `.apidocs-layout`, `.apidocs-sidebar`, `.apidocs-cat-btn`, `.apidocs-toolbar`, `.apidocs-item`, `.apidocs-summary`, `.apidocs-method` (`.method-get`, `.method-post`), `.apidocs-body`, `.apidocs-payload-grid`, and responsive breakpoints (`font-size >= 12px`, zero inline `<style>` blocks).
- Rebuild `src/shared/css/dist/common.css` with `npm run build`.

---

### Tests & Documentation
#### [NEW] `tests/shared/dashboard-api-docs.test.js`
- **CI Route-Parity Test**: Read `src/shared/dashboard-server.js`, extract every `/api/*` route (exact `pathname === '/api/...'` and regex `^\/api\/...` normalized to `:param` placeholders), and assert 1:1 parity with `API_ENDPOINTS` in `src/shared/api-docs-catalog.js` (zero undocumented routes, zero stale catalog entries).
- **Catalog Integrity Test**: Verify unique IDs, valid categories, non-empty summaries/descriptions, and JSON-serializable examples.
- **View & HTTP Route Tests**: Verify `GET /api-docs` returns `200` `text/html` with `API Docs` immediately after `Tool Playground` in the header menu, and `GET /api/docs` returns `200` JSON (and attachment header on `?download=1`).

#### [MODIFY] `spec/architecture.md` & `spec/context.md`
- Document `src/shared/api-docs-catalog.js` and `src/shared/dashboard-api-docs.js` in `spec/architecture.md` and append a summary to `spec/context.md`.

## Verification Plan

### Automated Tests
1. Run targeted unit tests:
   ```powershell
   node --test tests/shared/dashboard-api-docs.test.js tests/shared/dashboard-server.test.js
   ```
2. Rebuild CSS, format, and run full CI gate:
   ```powershell
   npm run build; npm run format; npm run ci
   ```

### Manual Verification
1. Open `http://127.0.0.1:8933/` and open the header brand-switcher menu to confirm **API Docs** appears immediately after **Tool Playground**.
2. Navigate to `/api-docs` and verify:
   - Endpoints are collapsed by default with method badge, path, and summary; clicking expands full payloads.
   - Search, HTTP method filter, category sidebar, **Expand All / Collapse All**, **Copy JSON**, **Copy `curl`**, and **Download JSON** all work cleanly.
