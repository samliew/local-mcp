# Implementation Plan: Google Search Indexing, GitHub Pages Docs, npm Package, and MCP Registry Publishing

## Goal Description

Make `samliew/local-mcp` discoverable in Google Search and inspectable across npm, the Official MCP Registry (`registry.modelcontextprotocol.io`), and downstream MCP directories (Glama, mcp.so, PulseMCP, Smithery).

This plan covers two coordinated workstreams:
1. **Google Search Indexing & Public Documentation** — Enrich the root `README.md`, publish an auto-built static documentation site on GitHub Pages (project URL under `samliew.github.io` at path `/local-mcp/`) with `sitemap.xml`, `robots.txt`, `llms.txt`, and structured metadata, verify ownership in Google Search Console, and add backlinks from owned sites.
2. **npm & MCP Directory / Registry Publishing** — Prepare `@samliew/local-mcp` for public npm publishing, add a validated `server.json` manifest matching `package.json`'s `mcpName`, automate releases via GitHub Actions, publish to the Official MCP Registry, and claim the listing on Glama.

### URL Placeholders Used in This Plan
- `<REPO_URL>` — GitHub repository URL (`samliew/local-mcp` on GitHub)
- `<PAGES_URL>` — GitHub Pages project URL (`samliew.github.io`, base path `/local-mcp/`)
- `<NPM_URL>` — npm package page for `@samliew/local-mcp`
- `<NPM_REGISTRY_URL>` — Public npm registry origin (`registry.npmjs.org`)
- `<SCHEMA_URL>` — Official MCP Registry `2025-12-11` `server.schema.json` URL on `static.modelcontextprotocol.io`
- `<LOCAL_MCP_URL>` — Local gateway endpoint (HTTP on loopback `127.0.0.1`, port `8932`, path `/mcp`)

---

## Confirmed Design Decisions & Constraints

- **Zero New Runtime Dependencies**: Reuse the existing XSS-safe GFM renderer (`src/shared/markdown-renderer.js`, which already supports `repoBaseUrl` link rewriting) and compiled dashboard stylesheet (`src/shared/css/dist/common.css`) inside a native Node.js 22 build script (`scripts/build-pages.mjs`).
- **Scoped Public npm Package (`@samliew/local-mcp`)**: Avoid unscoped package name collisions on npm by publishing under `@samliew/local-mcp` with `"publishConfig": { "access": "public" }`, removing `"private": true`, and adding a strict `"files"` whitelist.
- **Official MCP Registry Namespace & Schema**:
  - Namespace: `io.github.samliew/local-mcp` (verified via GitHub login or GitHub OIDC).
  - Schema: `2025-12-11` server schema (`<SCHEMA_URL>`).
  - Ownership proof: `package.json` `"mcpName"` MUST exactly match `server.json` `"name"`.
  - Description limit: `server.json` `"description"` MUST be 100 characters or fewer (registry validation rejects longer descriptions).
- **Security & Zero-Secret Hygiene**: Never bundle `spec/`, `tests/`, `.github/`, local runtime state (`~/.local-mcp/`), `local-mcp-settings-*.json`, tokens, or private tunnel URLs into npm tarballs, `dist/pages/`, or `server.json`. Verify with `npm pack --dry-run` before publishing.
- **Repo Standards (`spec/rules.md`)**: Every new `.mjs` script includes `// @ts-check` on line 1, strict JSDoc annotations, and passes `npm run ci`.

---

## Proposed Changes

### Phase 1 — Repository Visibility & Root `README.md` SEO Enrichment

Because GitHub's `robots.txt` disallows directory traversal (`/*/tree/`), search crawlers rely heavily on the repository root homepage (`README.md`) and repository metadata.

#### [MODIFY] `README.md`
- Add top badges and canonical links directly under `# Local MCP (local-mcp)`:
  - Documentation site (`<PAGES_URL>`)
  - CI status badge (`.github/workflows/ci.yml`)
  - MIT Licence badge
  *(Defer the npm badge to Phase 3 and Glama/M8ven badges to Phase 5 so no broken badge images render before those listings are live.)*
- Expand the **Local Browser (`/browser/mcp`)** table under `## Tools` so key Playwright passthrough tools (`browser_navigate`, `browser_navigate_back`, `browser_snapshot`, `browser_take_screenshot`, `browser_click`, `browser_hover`, `browser_drag`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_file_upload`, `browser_handle_dialog`, `browser_tabs`, `browser_wait_for`, `browser_console_messages`, `browser_network_requests`, `browser_evaluate`, `browser_resize`, `browser_pdf_save`, `browser_close`) are listed explicitly rather than truncated with `…`.
- Add an `npx @samliew/local-mcp start` option under `## Installation` / `## Quick Start` once npm publishing is live.

#### Manual / GitHub CLI Checks
1. Confirm `<REPO_URL>` is **Public** in an Incognito window and check page source (`Ctrl + U`) to verify no `<meta name="robots" content="noindex">` tag is present.
2. Update GitHub Repository **About** settings:
   - **Website**: `<PAGES_URL>`
   - **Topics**: `mcp`, `mcp-server`, `model-context-protocol`, `playwright`, `browser-automation`, `nodejs`, `tailscale`, `cloudflare-tunnel`, `local-mcp`

---

### Phase 2 — GitHub Pages Static Documentation Site & Search Console

#### [NEW] `scripts/build-pages.mjs`
- Native Node.js 22 ES module (`// @ts-check` with strict JSDoc) exporting `buildPages(opts)` and runnable directly via `node scripts/build-pages.mjs`.
- Reads `README.md` and `package.json` (`version`, `description`, `homepage`, `repository.url`) and imports `renderMarkdownToHtml` from `../src/shared/markdown-renderer.js` with `repoBaseUrl` derived from `package.json` (defaulting to `<REPO_URL>`) and `repoBranch: 'main'`.
- Derives the canonical `<PAGES_URL>` from `package.json` `homepage` (overridable via `opts` for tests).
- Generates a static site into `dist/pages/` (already covered by `.gitignore`'s `dist/` entry):
  - `index.html`:
    - Semantic HTML5 layout reusing `src/shared/css/dist/common.css` tokens (`dist/pages/assets/common.css`) plus a small docs-layout stylesheet (`dist/pages/assets/docs.css`) for readable prose width, sticky TOC sidebar, and responsive Markdown tables/code blocks.
    - Sticky **On This Page** table of contents built from `rendered.headings` (`H2`/`H3`).
    - `<link rel="canonical" href="<PAGES_URL>">`, `<meta name="description">`, Open Graph (`og:title`, `og:description`, `og:url`, `og:type`), and optional `<meta name="google-site-verification" content="...">` (populated from `GOOGLE_SITE_VERIFICATION` env var or config constant once obtained).
    - JSON-LD `SoftwareApplication` structured data linking `codeRepository` (`<REPO_URL>`), `softwareVersion`, `license`, and `author`.
    - Prominent header links to `<REPO_URL>`, Releases, and `<NPM_URL>` so crawlers follow backlinks directly to the repository.
  - `robots.txt`:
    - `User-agent: *`
    - `Allow: /`
    - `Sitemap: <PAGES_URL>sitemap.xml`
  - `sitemap.xml`: Valid XML sitemap listing `<PAGES_URL>` with ISO `<lastmod>` date.
  - `llms.txt`: Compact Markdown summary of `local-mcp`, its 5 services (`/browser`, `/folder`, `/terminal`, `/desktop`, `/download`), tool summary, and canonical URLs for AI crawlers.
  - `.nojekyll`: Empty marker file so GitHub Pages serves static files directly without Jekyll processing.

#### [MODIFY] `package.json`
- Add script:
  - `"build:pages": "node scripts/build-pages.mjs"`

#### [MODIFY] `eslint.config.mjs` & `.prettierignore`
- Add `'dist/**'` to `eslint.config.mjs` `ignores` and `dist/` to `.prettierignore` so generated Pages output never interferes with `npm run lint` or `npm run format:check`.

#### [NEW] `.github/workflows/pages.yml`
- Triggers on `push` to `main` (paths: `README.md`, `package.json`, `scripts/build-pages.mjs`, `src/shared/markdown-renderer.js`, `src/shared/css/common.scss`, `.github/workflows/pages.yml`) and `workflow_dispatch`.
- Concurrency group `"pages"` with `cancel-in-progress: false`.
- Two-job workflow:
  1. `build` (`ubuntu-latest`, Node 22): `actions/checkout@v4` -> `actions/setup-node@v4` (`cache: npm`) -> `npm ci` -> `npm run build` -> `npm run build:pages` -> `actions/upload-pages-artifact@v3` (`path: dist/pages`).
  2. `deploy` (`needs: build`, `environment: github-pages`, permissions `pages: write` + `id-token: write`): `actions/deploy-pages@v4`.

#### [NEW] `tests/shared/build-pages.test.js`
- Runs `buildPages({ outDir: tempDir })` into a temporary directory and asserts:
  - `index.html`, `assets/common.css`, `assets/docs.css`, `robots.txt`, `sitemap.xml`, `llms.txt`, and `.nojekyll` exist.
  - `index.html` contains canonical URL, JSON-LD `SoftwareApplication`, GitHub repo link, rendered headings/TOC, and optional `google-site-verification` meta tag when provided.
  - `sitemap.xml` and `robots.txt` reference `<PAGES_URL>`.

#### External / Manual Search Console & Backlink Tasks
1. In GitHub repo **Settings -> Pages**, set **Source** to **GitHub Actions** and confirm `<PAGES_URL>` deploys cleanly.
2. In **Google Search Console**, add `<PAGES_URL>` as a **URL-prefix property** and verify via the HTML meta tag (or verification file).
3. Submit `<PAGES_URL>sitemap.xml` under **Sitemaps**, then run **URL Inspection -> Request indexing** for `<PAGES_URL>`.
4. Add backlinks pointing to both `<REPO_URL>` and `<PAGES_URL>` from:
   - `samliew.com` (then request a recrawl of that `samliew.com` page in Search Console),
   - GitHub profile README (`samliew/samliew` repository),
   - Public developer posts (e.g., LinkedIn, Dev.to, or Reddit `r/mcp`).

---

### Phase 3 — npm Public Package Readiness & Publishing

#### [MODIFY] `package.json`
- Update package publishing metadata:
  - `"name": "@samliew/local-mcp"`
  - Remove `"private": true`
  - Add `"publishConfig": { "access": "public" }`
  - Add `"mcpName": "io.github.samliew/local-mcp"`
  - Add `"license": "MIT"`, `"author": "Sam Liew <samliew@gmail.com>"`, `"homepage": "<PAGES_URL>"`
  - Add `"repository": { "type": "git", "url": "<REPO_URL>.git" }`
  - Add `"bugs": { "url": "<REPO_URL>/issues" }`
  - Add `"keywords": ["mcp", "mcp-server", "model-context-protocol", "playwright", "browser-automation", "local-mcp", "tailscale", "cloudflare-tunnel"]`
- Add strict `"files"` whitelist so the npm tarball contains only runtime code, CLI, built assets, docs, licence, and registry manifest:
  ```json
  "files": [
    "bin/",
    "src/",
    "scripts/setup-meshcentral.mjs",
    "scripts/setup-mdm.mjs",
    "LICENCE",
    "README.md",
    "server.json"
  ]
  ```
- Add `"prepublishOnly": "npm run build:check"` (guards manual publishes against stale assets without duplicating `npm run ci` in `release.yml`).
- Keep `"typescript"` in `dependencies` (imported at runtime by `src/local-folder/tools/code-intel.js`).
- Check whether any existing tests assert the literal `package.json` `name` (`local-mcp`) and update them if needed.

#### Packaging Sanity Check (Before First Publish)
1. Run `npm run build && npm pack --dry-run` and inspect the file list to verify:
   - Included: `bin/local-mcp.js`, `src/**/*.js`, `src/shared/css/dist/*.css`, `src/shared/dist/xterm.bundle.js`, all 6 bundled MCP App HTML files, `README.md`, `LICENCE`, `server.json`.
   - Excluded: `spec/`, `tests/`, `.github/`, `.githooks/`, `.agents/`, `dist/`, `*.bat`, `local-mcp-settings-*.json`, secrets.
2. Pack a local tarball (`npm pack`), install it into a clean temporary directory outside the repo, and verify `npx local-mcp --help`, `npx local-mcp doctor`, and a `local-mcp start --no-funnel` startup/stop smoke check run cleanly without repo-relative path assumptions.
3. Publish initial public version (`npm publish --access public`), configure npm Trusted Publishing OIDC for `.github/workflows/release.yml` on npmjs.com, confirm `<NPM_URL>` is live, and add the npm package badge to `README.md`.

---

### Phase 4 — Official MCP Registry (`server.json`) & Release Automation

#### [NEW] `server.json`
- Place at the repository root following the `2025-12-11` MCP Registry schema:
  ```json
  {
    "$schema": "<SCHEMA_URL>",
    "name": "io.github.samliew/local-mcp",
    "title": "Local MCP",
    "description": "Local MCP gateway for browser, files, terminal, desktop, and downloads with OAuth 2.1.",
    "version": "0.10.0",
    "websiteUrl": "<PAGES_URL>",
    "repository": {
      "url": "<REPO_URL>",
      "source": "github"
    },
    "packages": [
      {
        "registryType": "npm",
        "registryBaseUrl": "<NPM_REGISTRY_URL>",
        "identifier": "@samliew/local-mcp",
        "version": "0.10.0",
        "runtimeHint": "npx",
        "packageArguments": [
          {
            "type": "positional",
            "value": "start"
          }
        ],
        "transport": {
          "type": "streamable-http",
          "url": "<LOCAL_MCP_URL>"
        }
      }
    ]
  }
  ```
- Validate exact `transport` and `runtimeHint` rules using `mcp-publisher validate server.json` prior to publishing.

#### [NEW] `tests/shared/registry-manifest.test.js`
- Automated CI parity test checking `package.json` and `server.json` stay in sync:
  - `server.json` is valid JSON with `$schema`, `name`, `description`, `version`, `repository`, and non-empty `packages`.
  - `server.json.description.length <= 100`.
  - `package.json.mcpName === server.json.name` (`io.github.samliew/local-mcp`).
  - `package.json.version === server.json.version`.
  - `server.json.packages[0].identifier === package.json.name`, `server.json.packages[0].version === package.json.version`, `server.json.packages[0].runtimeHint === 'npx'`, and `packageArguments` includes `'start'`.
  - `package.json.private !== true` and `package.json.files` includes `bin/`, `src/`, and `server.json`.

#### [NEW] `.github/workflows/release.yml`
- Triggers on `release: types: [published]` (or manual `workflow_dispatch`) for future version bumps:
  1. Runs `npm ci`, `npm run build`, and `npm run ci`.
  2. Publishes `@samliew/local-mcp` to npm (`npm publish --provenance --access public` via npm Trusted Publishing OIDC with `permissions: id-token: write`).
  3. Downloads `mcp-publisher`, runs `mcp-publisher validate server.json`, authenticates via `mcp-publisher login github-oidc` (`permissions: id-token: write`), and runs `mcp-publisher publish`.

#### First Publish & Verification
1. Install `mcp-publisher` locally (Windows PowerShell release binary).
2. Run `mcp-publisher validate server.json`.
3. Authenticate with `mcp-publisher login github` and publish with `mcp-publisher publish`.
4. Verify live registration against the Official MCP Registry `/v0.1/servers` search endpoint (`search=io.github.samliew/local-mcp`).

---

### Phase 5 — Glama & Downstream MCP Directories

#### [OPTIONAL NEW] `glama.json`
- Add repository-root `glama.json` specifying schema and maintainer (`samliew`) if explicit maintainer metadata is desired (for personal repositories, Glama also grants immediate self-serve ownership via GitHub sign-in).

#### Directory Sync & Claiming Tasks
1. Confirm Glama syncs `io.github.samliew/local-mcp` from the Official MCP Registry (or submit `<REPO_URL>` directly on Glama's **Add MCP Server** page).
2. Sign in to Glama with GitHub, claim the listing via its `/admin` page, and verify tool/metadata inspection passes.
3. Confirm downstream propagation on **mcp.so**, **PulseMCP**, and **Smithery**.
4. Add the Glama badge (and optionally the M8ven Trust Index badge) to `README.md`.
5. Update `spec/architecture.md`, `spec/task.md`, and `spec/context.md` with completed milestone entries.

---

## Task Checklist (Ready for `spec/task.md`)

- [ ] **Phase 1 (Repo & README SEO)**: Verify public visibility and absence of `noindex`, configure GitHub About website/topics, expand Local Browser tools table and badges in `README.md`.
- [ ] **Phase 2 (GitHub Pages & Search Console)**: Implement `scripts/build-pages.mjs`, add `build:pages` script and `.github/workflows/pages.yml`, add `tests/shared/build-pages.test.js`, enable GitHub Pages, verify in Google Search Console, submit `sitemap.xml`, and add owned backlinks (`samliew.com`, GitHub profile README).
- [ ] **Phase 3 (npm Public Package)**: Update `package.json` (`@samliew/local-mcp`, `mcpName`, `files`, `publishConfig`, `prepublishOnly`), verify tarball with `npm pack --dry-run` + clean install test, publish public package to npm.
- [ ] **Phase 4 (Official MCP Registry)**: Create `server.json`, add `tests/shared/registry-manifest.test.js`, add `.github/workflows/release.yml`, validate and publish via `mcp-publisher`, and verify via the Official MCP Registry `/v0.1/servers` search endpoint.
- [ ] **Phase 5 (Glama & Directories)**: Claim listing on Glama, verify downstream propagation (mcp.so, PulseMCP, Smithery), add README badges, and update `spec/architecture.md`, `spec/task.md`, and `spec/context.md`.

---

## Verification Plan

### Automated Verification
1. Run new unit tests:
   ```powershell
   node --test tests/shared/build-pages.test.js tests/shared/registry-manifest.test.js
   ```
2. Build static Pages output and inspect `dist/pages/`:
   ```powershell
   npm run build; npm run build:pages
   ```
3. Verify npm package contents contain zero secrets or dev files:
   ```powershell
   npm pack --dry-run
   ```
4. Validate MCP Registry manifest:
   ```powershell
   mcp-publisher validate server.json
   ```
5. Run full CI verification gate:
   ```powershell
   npm run format; npm run ci
   ```

### Manual Verification
1. Open `<PAGES_URL>` and confirm styles, TOC links, `robots.txt`, `sitemap.xml`, and `llms.txt` load cleanly with `200 OK`.
2. Confirm Google Search Console shows the property verified and `sitemap.xml` accepted without errors.
3. Confirm `<NPM_URL>` displays the full README and installs cleanly via `npx @samliew/local-mcp --help`.
4. Confirm the Official MCP Registry `/v0.1/servers` search endpoint returns the published `0.10.0` metadata and the server appears on Glama.
