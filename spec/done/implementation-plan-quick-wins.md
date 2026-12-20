# Implementation Plan — Priority 1–4 Quick Wins

**Status:** Proposed  
**Target Branch:** `main`  
**Scope:** Four high-value, low-effort usability, usefulness, and performance upgrades for `local-mcp`:

1. **Office Document Support in `read_document`** (`officeparser`)
2. **Xterm.js Addons in `/terminal`** (`@xterm/addon-search`, `@xterm/addon-web-links`, `@xterm/addon-webgl`)
3. **Flicker-Free Dashboard Morphing** (`idiomorph`)
4. **SQLite FTS5 Full-Text Audit Search** (`node:sqlite` built-in FTS5 with Node `22.13–22.15` `LIKE` fallback)

All changes follow `spec/rules.md` (Node.js `>=22.13.0` native ESM, `// @ts-check` + JSDoc, zero-regression security boundaries, and full `npm run ci` verification).

---

## Phase 1 — Office Document Support in `read_document`

### Goal
Extend `LocalFolderService`'s `read_document` tool (`src/local-folder/tools/doc-tools.js`) to extract readable text and metadata from common Office documents (`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`) alongside existing `.pdf` (`unpdf`) and plain-text/Markdown support, without weakening Secret Guard, size caps, or timeout/abort safety.

### Package Selection
* **Add dependency:** `officeparser` (v6+ / latest, MIT, zero native addons, supports ESM `OfficeParser.parseOffice(buffer, config)` with `abortSignal` and `ast.toText()`).
* **Keep `unpdf` for `.pdf`:** `unpdf` already supports exact 1-based `pageStart` / `pageEnd` pagination and PDF metadata (`getMeta()`), so `.pdf` continues using `unpdf` with zero behaviour change.

### File Changes
* **`package.json`**: Add `"officeparser"` to `dependencies`.
* **`src/local-folder/tools/doc-tools.js`**:
  * Define an explicit allowlist of supported Office extensions:
    ```js
    const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.rtf']);
    ```
    *(Macro-enabled formats `.docm`/`.xlsm`/`.pptm` are intentionally excluded by default unless opted in, keeping the attack surface narrow.)*
  * Update `read_document` description and `inputSchema` / `zodSchema`:
    * Update description to mention PDF, Office documents (`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`), and text/Markdown files.
    * Keep existing `mount`, `path`, `pageStart`, `pageEnd`, and `maxChars` (`200–200000`, default `30_000`) parameters unchanged for backward compatibility.
  * For files matching `OFFICE_EXTENSIONS`:
    * Enforce existing Secret Guard (`checkSecretGuard(relPath)`), `info.isFile()`, and `MAX_DOCUMENT_BYTES` (`25 MiB`) checks before reading.
    * Read the file buffer and parse via `OfficeParser.parseOffice(buf, { fileType: ext.slice(1), abortSignal })` wrapped in a `15_000ms` timeout + `ctx.signal` abort controller (`AbortController` linked to `ctx.signal` and `setTimeout(...).unref?.()`).
    * Extract text via `ast.toText()` (normalising `\r\n` to `\n` and trimming trailing whitespace).
    * Return `{ mount: mount.name, path: relPath, format: ext.slice(1), totalPages: 1, truncated, text: extracted.slice(0, maxChars), metadata }` (with `metadata` containing safe string fields from `ast.metadata` if present, e.g., `title`, `author`, `subject`).
  * Keep non-PDF, non-Office binary detection (`rawBuf.includes(0)`) intact so arbitrary binaries still throw `Binary file detected`.
* **`tests/local-folder/batch-and-preset-tools.test.js`** (or `tests/local-folder/wave2-tools.test.js`):
  * Generate minimal valid `.docx` / `.xlsx` ZIP fixtures in-memory (or a small test helper) and verify:
    * `read_document` extracts text from `.docx` and `.xlsx`, respects `maxChars` truncation, and returns `format: 'docx'` / `'xlsx'`.
    * Secret Guard blocks sensitive paths even with Office extensions.
    * Oversized or corrupted Office files fail cleanly with an explicit error (no unhandled rejections).
    * Pre-aborted `ctx.signal` rejects with `Request cancelled.`.

---

## Phase 2 — Xterm.js Addons in `/terminal`

### Goal
Upgrade the `/terminal` Live Terminal panel (`src/local-terminal/xterm-client.js` and `src/local-terminal/dashboard-view.js`) with in-terminal search, clickable safe web links, GPU-accelerated WebGL rendering (with automatic fallback), and responsive resizing.

### Package Selection
* **Add dependencies:**
  * `@xterm/addon-search` (MIT, official Xterm.js addon — `SearchAddon`)
  * `@xterm/addon-web-links` (MIT, official Xterm.js addon — `WebLinksAddon`)
  * `@xterm/addon-webgl` (MIT, official Xterm.js addon — `WebglAddon`)

### File Changes
* **`package.json`**: Add `@xterm/addon-search`, `@xterm/addon-web-links`, and `@xterm/addon-webgl` to `dependencies` (matching `@xterm/xterm` `^6.0.0` compatibility).
* **`src/local-terminal/xterm-client.js`**:
  * Import and expose `SearchAddon`, `WebLinksAddon`, and `WebglAddon` alongside `Terminal` and `FitAddon` on `globalThis.LmcpXterm`.
* **`scripts/build-assets.mjs`**:
  * Update `buildXtermAssets()` JSDoc comment to reflect the bundled addons; `npm run build` automatically rebuilds `src/shared/dist/xterm.bundle.js`.
* **`src/local-terminal/dashboard-view.js`**:
  * **Search bar UI in `.xterm-toolbar`:** Add compact controls:
    * `<input type="search" id="xterm-search-input" placeholder="Find in terminal…" aria-label="Search terminal output" data-no-autosave="true" />`
    * Previous (`#xterm-search-prev`, `↑`), Next (`#xterm-search-next`, `↓`), and Clear (`#xterm-search-clear`, `×`) buttons.
  * **Client script wiring:**
    * Instantiate and load `SearchAddon` (`term.loadAddon(searchAddon)`). Bind `input` / `Enter` (`findNext`), `Shift+Enter` (`findPrevious`), Prev/Next buttons, and `Escape` (`clearDecorations()`). Bind `Ctrl+F` / `Cmd+F` when focus is inside `#sec-terminal-live` to focus `#xterm-search-input`.
    * Instantiate and load `WebLinksAddon` with a custom safe click handler that parses `new URL(uri)` and only opens `http:` or `https:` URLs via `window.open(parsed.href, '_blank', 'noopener,noreferrer')` (blocking `javascript:`, `file:`, `data:`, etc.).
    * Instantiate and load `WebglAddon` inside a `try/catch`; register `webglAddon.onContextLoss(() => { webglAddon.dispose(); })` so headless browsers or devices without WebGL2 fall back cleanly to the default renderer without errors.
    * Attach a `ResizeObserver` on `#xterm-mount` (and `<details>` `toggle` listener on `#sec-terminal-live`) to call `fitAddon.fit()` when the terminal container resizes or expands, cleaning up on `beforeunload`.
* **`src/shared/css/common.scss`** (and rebuild `common.css`):
  * Add compact styling for `#xterm-search-input` and toolbar search controls within `.xterm-toolbar` (respecting `font-weight <= 500` and `>= 12px` font size rules).
* **`tests/shared/wave3-dashboard.test.js` & `tests/local-terminal/terminal.test.js`**:
  * Verify `xterm.bundle.js` builds cleanly and exports `SearchAddon`, `WebLinksAddon`, and `WebglAddon`.
  * Verify `/terminal` SSR includes `#xterm-search-input`, `#xterm-search-prev`, `#xterm-search-next`, safe `http:`/`https:` link gating, and `WebglAddon` `onContextLoss` fallback.

---

## Phase 3 — Flicker-Free Dashboard Morphing (`idiomorph`)

### Goal
Replace wholesale `curEl.innerHTML = nextEl.innerHTML` replacements during live SSE `refreshView()` cycles with DOM morphing via **`idiomorph`** (`^0.8.0`, 0BSD licence, zero dependencies, ~3.7 KB min+gz) so scroll positions, text selections, `<details>` states, and active input values are preserved smoothly across updates.

### Package Selection
* **Add dependency:** `idiomorph` (`^0.8.0`, 0BSD, zero dependencies, native ESM `"type": "module"`).

### File Changes
* **`package.json`**: Add `"idiomorph": "^0.8.0"` to `dependencies`.
* **`src/shared/idiomorph-client.js`** *(new)*:
  * Minimal browser entry point:
    ```js
    // @ts-check
    import { Idiomorph } from 'idiomorph';

    /** @type {Record<string, unknown>} */ (globalThis).Idiomorph = Idiomorph;
    ```
* **`scripts/build-assets.mjs`**:
  * Add `IDIOMORPH_ENTRY_PATH` (`src/shared/idiomorph-client.js`) and `IDIOMORPH_BUNDLE_OUT` (`src/shared/dist/idiomorph.bundle.js`).
  * Add `buildIdiomorphAsset()` using `esbuild.build({ format: 'iife', platform: 'browser', target: ['es2022'], minify: true })`.
  * Include `idiomorph.bundle.js` in both `npm run build` and `npm run build:check`.
* **`src/shared/dashboard-server.js`**:
  * Add `IDIOMORPH_BUNDLE_PATH = path.resolve(SHARED_DIR, 'dist', 'idiomorph.bundle.js')`.
  * Serve `GET /assets/idiomorph.bundle.js` with `content-type: application/javascript; charset=utf-8`, `cache-control: no-cache`, and `x-content-type-options: nosniff` (matching `/assets/xterm.bundle.js`).
* **`src/shared/dashboard-shell.js`**:
  * Load `<script src="/assets/idiomorph.bundle.js"></script>` in `renderDashboardShell()` before the inline view scripts so `window.Idiomorph` is available on all dashboard pages (`/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/hub`).
* **`src/shared/service-dashboard-helpers.js`**:
  * In `refreshView()`: when updating each section `curEl` from `nextEl`:
    * If `window.Idiomorph && typeof window.Idiomorph.morph === 'function'`, call:
      ```js
      window.Idiomorph.morph(curEl, nextEl, {
        morphStyle: 'innerHTML',
        ignoreActiveValue: true,
        restoreFocus: true,
        callbacks: {
          beforeNodeMorphed(oldNode, newNode) {
            if (oldNode instanceof HTMLDetailsElement && newNode instanceof HTMLDetailsElement) {
              if (oldNode.open) newNode.setAttribute('open', '');
              else newNode.removeAttribute('open');
            }
            return true;
          },
        },
      });
      ```
    * Otherwise, fall back cleanly to the existing `if (curEl.innerHTML !== nextEl.innerHTML) curEl.innerHTML = nextEl.innerHTML;` path (preserving compatibility with headless/VM unit tests).
* **`tests/shared/dashboard-server.test.js` & `tests/shared/dashboard-ui.test.js`**:
  * Assert `GET /assets/idiomorph.bundle.js` returns `200` with `application/javascript` and non-empty bundle text.
  * Assert `renderDashboardShell()` includes `/assets/idiomorph.bundle.js` and `renderServiceClientScript()` uses `window.Idiomorph.morph` with `ignoreActiveValue: true` and `restoreFocus: true`.

---

## Phase 4 — SQLite FTS5 Audit Search (with Node 22.13–22.15 Fallback)

### Goal
Accelerate full-text `q` queries in `AuditStore` (`src/shared/audit-store.js`) using SQLite's built-in **FTS5** virtual table and triggers on Node `22.16.0+` / Node `24+`, while automatically detecting missing FTS5 (`no such module: fts5`) on Node `22.13–22.15` and falling back transparently to the existing bounded escaped `LIKE` query.

### Design & Compatibility Details
* **Runtime feature detection (zero external dependencies):**
  * In `AuditStore._initSchema()`, run FTS5 setup inside a `try/catch`:
    ```sql
    CREATE VIRTUAL TABLE IF NOT EXISTS audit_entries_fts USING fts5(
      tool_name,
      args_summary,
      args_payload,
      note,
      path,
      content='audit_entries',
      content_rowid='id',
      tokenize='unicode61'
    );
    ```
  * Create sync triggers (`audit_entries_ai`, `audit_entries_ad`, `audit_entries_au`) so `INSERT`, `DELETE` (`prune()` / `clear()`), and `UPDATE` keep `audit_entries_fts` in sync automatically.
  * **Backfill existing databases:** Check whether `audit_entries` has rows while `audit_entries_fts` has not been populated yet (e.g., via a `meta` check or comparing `COUNT(*)` when the FTS table is first created) and run `INSERT INTO audit_entries_fts(audit_entries_fts) VALUES('rebuild');` once.
  * Store `this._ftsEnabled = true` on success, or `this._ftsEnabled = false` if `CREATE VIRTUAL TABLE ... USING fts5` throws (e.g., `no such module: fts5` on Node `22.13–22.15`).
  * Expose a read-only `get ftsEnabled()` getter and optional constructor flag `{ disableFts?: boolean }` so unit tests can exercise both the FTS5 path and the `LIKE` fallback path deterministically on any Node 22+ runtime.
* **Safe FTS5 query builder (`buildFtsMatchQuery(rawQuery)`):**
  * Cap input at `200` chars.
  * Extract Unicode alphanumeric/underscore tokens (or split on whitespace and quote each token with `"` escaped as `""`), capping at `8` tokens.
  * Format as `"token1"* AND "token2"*` so prefix searches (e.g., `read_fi`) and multi-word queries work intuitively without allowing FTS5 operator injection (`OR`, `NOT`, `NEAR`, column filters like `tool_name:`).
  * **Edge-case fallback:** If `rawQuery` contains punctuation/substrings where FTS5 tokenisation would miss mid-token matches (e.g., `.env`, `/api/status`, or symbols-only queries) OR if `MATCH` throws an SQLite error, fall back cleanly to the existing escaped `LIKE` clause so search results are never silently dropped.
  * Specifically: use FTS5 when `this._ftsEnabled` and `rawQuery` consists of whitespace-separated alphanumeric/underscore words (`^[\\p{L}\\p{N}_\\s]+$` with Unicode flag `u`, length `>= 2`); otherwise use the existing escaped `LIKE` clause for substring/path/symbol queries (like `d.js`, `/mcp`, `404`). This guarantees 100% backward compatibility with existing substring expectations (such as `store.query({ q: 'd.js' })`) while giving full FTS5 speed for word/tool/prefix searches.

### File Changes
* **`src/shared/audit-store.js`**:
  * Add `buildFtsMatchQuery(rawQuery)` helper (exported for unit testing).
  * Update `AuditStore` constructor to accept optional `(dbPath, options = {})` (`{ disableFts?: boolean }`).
  * Add `_initFts()` called from `_initSchema()`, plus `get ftsEnabled()`.
  * Update `query(filter)` to use `id IN (SELECT rowid FROM audit_entries_fts WHERE audit_entries_fts MATCH ?)` when `this._ftsEnabled` and `buildFtsMatchQuery(filter.q)` returns a safe FTS query, falling back to escaped `LIKE` otherwise.
* **`tests/shared/audit-store.test.js`**:
  * Verify `store.ftsEnabled` is `true` on Node `>=22.16` (or `boolean` generally) and `false` when `{ disableFts: true }` is passed.
  * Verify FTS5 queries match tool names, prefixes, multi-word queries, and notes; verify `prune()` and `clear()` remove deleted rows from the FTS index.
  * Verify parity between FTS5 mode and `{ disableFts: true }` fallback mode across normal words, punctuation/path substrings (`d.js`, `/mcp`), and FTS5 metacharacters (`"quotes"`, `NOT OR`, `col:val`).
  * Verify upgrade/backfill of a pre-existing legacy SQLite database (rows inserted before `AuditStore` opens it) rebuilds the FTS5 index automatically.

---

## Verification & Rollout Plan

1. **Install packages:**
   ```bash
   npm install officeparser @xterm/addon-search @xterm/addon-web-links @xterm/addon-webgl idiomorph
   ```
2. **Build & static checks:**
   ```bash
   npm run build
   npm run format
   npm run lint
   npm run typecheck
   ```
3. **Targeted test suites:**
   ```bash
   node --test tests/local-folder/batch-and-preset-tools.test.js tests/local-terminal/terminal.test.js tests/shared/wave3-dashboard.test.js tests/shared/dashboard-server.test.js tests/shared/dashboard-ui.test.js tests/shared/audit-store.test.js tests/shared/audit-formatter.test.js
   ```
4. **Full CI gate (locally or via GitHub Actions Ubuntu + Windows Node 22):**
   ```bash
   npm run ci
   ```
5. **Documentation & Commit:**
   * Update `spec/architecture.md` (runtime dependencies, `idiomorph.bundle.js`, `read_document` Office support, FTS5 audit search) and `spec/context.md`.
   * Commit cleanly (either per phase or as a single verified commit) and push to `origin/main`.
