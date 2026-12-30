# Implementation Plan: Local Browser Upgrade

## Executive Summary & Baseline

A 4-track read-only audit of Local Browser (`src/local-browser/`, shared dashboard/MCP App surfaces, `tests/local-browser/`, and `tests/integration/playwright-mcp.test.js`) at `v3.4.0` (`13a13d8`, `00563`) identified **3 high-severity security issues**, **12 medium-severity security/reliability bugs**, **4 high-severity accessibility/layout regressions**, **8 high-impact feature opportunities**, and **critical coverage gaps** across `state-recipe-tools.js`, `browser-proxy.js`, and `playwright-manager.js`.

### Baseline Metrics (`v3.4.0`, `main` @ `00563`)

- **Test command**: `node --test --experimental-test-coverage --test-coverage-include='src/local-browser/**' tests/local-browser/*.test.js`
- **Test result**: 105 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo across 23 suites in 23.43 s (`23,431.31 ms`).
- **Aggregate Local Browser coverage**: **85.72% lines / 75.45% branches / 81.18% functions**.
- **Per-file coverage baseline**:
  - `aria-resolver.js`: 100.00% L / 96.30% B / 100.00% F
  - `humanize.js`: 100.00% L / 91.30% B / 100.00% F
  - `recipe-store.js`: 97.99% L / 92.22% B / 78.26% F
  - `service.js`: 95.30% L / 65.38% B / 80.00% F
  - `policy-engine.js`: 93.20% L / 79.87% B / 87.50% F
  - `profile-manager.js`: 92.97% L / 74.19% B / 100.00% F
  - `mcp-transform.js`: 92.66% L / 75.00% B / 90.32% F
  - `browser-agent.js`: 86.01% L / 76.67% B / 82.61% F
  - `browser-proxy.js`: 78.82% L / 70.46% B / 73.43% F
  - `playwright-manager.js`: 78.37% L / 65.23% B / 76.06% F
  - `state-recipe-tools.js` (415 lines) & `dashboard-view.js` (91 lines): 0% in `tests/local-browser/` (partially exercised only in `tests/shared/`).

### Deduplicated Finding Summary

| Track | High | Medium | Low | Highlights |
| --- | ---: | ---: | ---: | --- |
| A: Code, Security, Reliability & Perf | 3 | 12 | 7 | MCP approval/read-only self-bypass, DNS-rebinding TOCTOU SSRF, `playwrightExtraArgs` confinement escapes, LAN storage-state export, credential redaction gaps, `_clientInitCache` cross-client leak, missing upstream request timeout, extension-mode restart loop |
| B: Test Suite Audit | 3 | 6 | 3 | `state-recipe-tools.js` 0% in `tests/local-browser/`, uncovered SSE/session-recovery/Windows-spawn paths, flaky `setTimeout` sleeps, shared mutable state across tests, raw `mkdtemp()` across 7 test files |
| C: UI/UX, WCAG 2.2 AA & Mobile | 4 | 8 | 7 | Missing `.sr-only` utility class (visible status text), coarse-pointer `<44×44px` touch targets in rail/MCP App/lightbox/footer, focus trap/loss on screenshot click & refresh, duplicated profile-switcher `<script>` |
| D: Feature & OSS Discovery | — | — | — | 8 ranked upgrades: wire unused `state-recipe-tools.js`, expose `@playwright/mcp` v0.0.86 native read tools (with redaction), `reader`/`markdown` mode in `browser_extract`, perceptual diffing (`sharp` + `xxhash-wasm` + `pixelmatch@8.0.0`), CDP preflight, Shadow-DOM/iframe extract, snapshot truncation pointer, visibility-aware MCP App refresh |

---

## Assumptions & Resolved Defaults

### Signed-Off Architectural Decisions (No Open Blockers)

1. **MCP App Inspector mutating controls (`1a` — Signed Off)**: Remove `browser_app_decide_approval` and `browser_app_set_read_only` from `READ_ONLY_ALLOWED_TOOLS` (`src/local-browser/policy-engine.js:96-97`) and reject MCP-layer mutations from clients. Delegate approval decisions and Read-Only Mode toggles strictly to authenticated loopback dashboard HTTP routes, converting the MCP App Inspector panel to a read-only monitor with a validated loopback link to the dashboard.
2. **DNS-rebinding TOCTOU SSRF mitigation (`2a` — Signed Off)**: Fail closed on `ENOTFOUND`/`ENODATA` when `blockInternalUrls` is active, cap/drop untrusted DNS cache TTL (`<= 5_000 ms`), and enforce egress IP pinning via a lightweight local loopback forward proxy passed to Chromium (`--proxy-server`) that validates the resolved socket IP on `connect` before tunnelling.
3. **Perceptual screenshot diffing (`3b` — Signed Off)**: Combine already-installed `sharp` (`^0.35.6`) + `xxhash-wasm` (`^1.1.0`) for fast identical-frame skipping with **`pixelmatch` `8.0.0`** (ISC licence, ~19.4 kB unpacked, 0 known vulnerabilities; pass raw `sharp` RGBA buffers directly to bypass its stale `pngjs` dependency) for pixel-level diff heatmaps and change ratios.

### Resolved Defaults

- **Scope**: Local Browser (`src/local-browser/**`, `tests/local-browser/**`, `tests/integration/playwright-mcp.test.js`) plus strictly minimal shared dashboard/SCSS fixes (`src/shared/dashboard-server.js`, `src/shared/dashboard-ui.js`, `src/shared/dashboard-shell-client.js`, `src/shared/service-dashboard-helpers.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-shell.js`) directly implicated by Local Browser findings.
- **Compatibility**: Keep existing tool names and JSON shapes backwards-compatible; new `browser_extract` modes (`reader`, `markdown`) and `maxDepth` options are strictly additive.
- **Coverage bar**: Maintain CI's `75/75/75` coverage gates globally while lifting `src/local-browser/**` branch coverage above `80%` and closing `0%` gaps on `state-recipe-tools.js` and `dashboard-view.js`.
- **Single-source CSS**: Compile `src/shared/css/common.scss` via the existing SCSS build step; never hand-edit generated CSS outputs.

---

## Ordered Atomic Phases

### - [ ] Phase 1: Security & Auth Boundary Hardening

**Goal**: Close all 3 high-severity security vulnerabilities, LAN storage-state exposure, credential redaction leaks, and non-constant-time token checks before adding any new tools or UI features.

**Files & Exact Changes**:
- `src/local-browser/policy-engine.js`:
  - L96–97: Remove `browser_app_decide_approval` and `browser_app_set_read_only` from `READ_ONLY_ALLOWED_TOOLS` (Decision `1a`).
  - L111, L262–303: Fail closed on `ENOTFOUND`/`ENODATA` when `blockInternalUrls` is enabled; cap/drop untrusted DNS cache TTL (`<= 5_000 ms`) and expose a shared IP-pinning validator for the loopback egress proxy (Decision `2a`).
  - L196–206: Reject malformed/unparseable URLs in `checkUrlPolicy` even when `blockInternalUrls` is false and allow/block lists are empty.
  - L348–380: Expand `collectNestedUrls` beyond the current 6 hardcoded key names to walk arbitrary nested arrays/objects and detect URL-like values (`http://`, `https://`, `file://`, `ws://`, `wss://`, `chrome://`, `javascript:`).
  - L390–393: Replace top-level `safeArgs.secrets` redaction in `argsSummary` with recursive sensitive-key redaction (`secret`, `token`, `password`, `cookie`, `authorization`, `state`, `params`, `code`, `text`) combined with `redactInlineCredentials()`.
- `src/local-browser/egress-proxy.js` (new lightweight local loopback forward proxy, Decision `2a`) & `src/local-browser/playwright-manager.js`:
  - Start an ephemeral loopback HTTP/CONNECT forward proxy bound to `127.0.0.1` whenever `blockInternalUrls` is enabled, resolve the target host once in Node, validate all resolved IPs against the private/loopback/link-local blocklist, and dial the validated IP directly (preventing DNS-rebinding TOCTOU). Pass `--proxy-server=http://127.0.0.1:<port>` to Chromium and tear down cleanly on browser stop/restart.
  - `playwright-manager.js:324`: Harden `validateCdpEndpoint` so hostname `'localhost'` is resolved/verified rather than string-trusted.
  - `playwright-manager.js:485-502, 541-574`: Extend `playwrightExtraArgs` denylist to block `--user-data-dir`, `--storage-state`, `--output-dir`, `--executable-path`, `--browser`, `--init-script`, `--no-sandbox`, `--disable-setuid-sandbox`, `--proxy-server`, and `--allowed-origins` (both `--flag=val` and `--flag val` forms).
  - `playwright-manager.js:761-785`: Apply `redactInlineCredentials(cleaned)` inside `_appendLog`.
  - `playwright-manager.js:1341`: Sanitize `cdpEndpoint` in `getSnapshot()` to strip userinfo and query-string tokens.
- `src/local-browser/browser-proxy.js`:
  - L2905–3005, L3215: Disable MCP-layer execution of `browser_app_decide_approval` and `browser_app_set_read_only` (Decision `1a`), returning a clear directive pointing operators to the authenticated loopback dashboard.
  - L1033, L1160, L1883, L2115, L2466, L3499: Apply `redactInlineCredentials()` alongside `redactToken()` on all error responses and audit notes.
  - L2452: Replace `this._getActiveToken() !== activeToken` with constant-time `!verifyToken(...)`.
- `src/local-browser/mcp-app/template.html` & `src/local-browser/mcp-app/app.js`:
  - Convert the Inspector approvals/read-only controls to read-only status indicators with a validated loopback dashboard link for mutating actions (Decision `1a`).
- `src/local-browser/profile-manager.js`:
  - L142–146: Apply `path.posix.normalize` before evaluating `isStorageStateProtectedPath`.
- `src/shared/dashboard-server.js`:
  - L2946, L2967: Change `GET /api/browser/storage-states/export` and `POST /api/browser/storage-states/import` from `_isTrustedLocalRequest(req)` to `isSameMachineRequest(req)` so allowlisted LAN hosts cannot export/import raw cookies or `localStorage`.

**Acceptance Criteria**:
- Same-machine MCP client with `browser:write` cannot disable Read-Only Mode or self-approve blocked calls; approvals and Read-Only toggles work exclusively via authenticated loopback dashboard routes.
- DNS lookup failures (`ENOTFOUND`/`ENODATA`) fail closed when `blockInternalUrls` is enabled, and the loopback egress proxy blocks DNS-rebinding attempts to RFC1918/loopback/link-local IPs.
- Disallowed `playwrightExtraArgs` flags (including `--proxy-server`, `--user-data-dir`, `--no-sandbox`) are rejected with a clear validation error.
- LAN requests to `/api/browser/storage-states/{export,import}` return `403`.
- Secrets in nested args, logs, error payloads, and `getSnapshot().cdpEndpoint` are redacted.

**Verification Commands**:
```bash
node --test tests/local-browser/policy-engine.test.js tests/local-browser/playwright-manager.test.js tests/local-browser/profile-manager.test.js tests/local-browser/browser-proxy.test.js
npm run check:invariants
```

---

### - [ ] Phase 2: Reliability, Concurrency & Resource-Leak Fixes

**Goal**: Eliminate cross-client cache leaks, hung upstream requests, restart loops, partial temp files, and SSE/snapshot edge-case bugs.

**Files & Exact Changes**:
- `src/local-browser/browser-proxy.js`:
  - L639–648: Clear `_activeAgentByRequestId` inside `_abortInFlight`.
  - L933–939, L1527–1531, L2505–2508: Scope `_clientInitCache` by `clientId`/`keyId` + `mcp-session-id` (never bare `clientIp`, which collides across all `127.0.0.1` clients).
  - L2212–2417: Add an explicit configurable request/headers timeout on `http.request(...)` inside `_forwardBufferedMcpPost` `executeAttempt` with proper `req.destroy()` cleanup so hung upstreams cannot leak sockets or `_inFlight` slots.
  - L2305–2325: Guard SSE `on('data')` with `if (res.writableEnded || res.destroyed) return;` and ensure `finishSse(...)` is called when aborting on SSE frame-cap overflow.
- `src/local-browser/playwright-manager.js`:
  - L866, L899: Store/compare the resolved `effectiveBrowserMode` consistently (or compare requested mode separately from effective mode) so `'extension'` mode does not enter a permanent restart loop when the bridge extension is absent.
- `src/local-browser/browser-agent.js`:
  - L2684, L2706, L2769–2770: Normalize tool names to lowercase when checking `disabledTools` and `approvalTools` for `'browser_evaluate'` inside `runScrollCapture`.
- `src/local-browser/profile-manager.js`:
  - L255–261: Wrap `chmod`/`rename` in `writeStorageState` with `try/catch` that best-effort `unlink`s `tmpPath` on failure.
- `src/local-browser/mcp-transform.js`:
  - L183–187, L220–224: Deduplicate matched links by `r.full` (or use single-pass replacement) in `inlineSavedSnapshotsInText` so duplicate snapshot links do not nest duplicate fenced blocks.
- `src/local-browser/state-recipe-tools.js`:
  - L231–251: Enforce a `fs.stat` size cap (e.g. `10 MiB`) before reading and `JSON.parse`-ing state files in `browser_state_list`.

**Acceptance Criteria**:
- Two distinct clients on `127.0.0.1` do not share `_clientInitCache` entries.
- A stalled upstream MCP POST times out cleanly and decrements `_inFlight`.
- Extension mode without an installed extension starts once in fallback mode without restart loops.
- Duplicate saved-snapshot links in text expand cleanly without nested code fences.
- Oversized state JSON files are skipped/flagged without OOMing `browser_state_list`.

**Verification Commands**:
```bash
node --test tests/local-browser/browser-proxy.test.js tests/local-browser/playwright-manager.test.js tests/local-browser/browser-agent.test.js tests/local-browser/mcp-transform.test.js tests/local-browser/profile-manager.test.js
```

---

### - [ ] Phase 3: Shared Dashboard UI, WCAG 2.2 AA & Mobile Responsiveness

**Goal**: Fix high-severity WCAG 2.2 AA and touch-target failures, remove duplicated inline scripts, and polish 375 px / 768 px / 1280 px+ layouts.

**Files & Exact Changes**:
- `src/shared/css/common.scss` (and recompile CSS bundle):
  - L837: Add `.sr-only` alongside `.visually-hidden` (and standardize `service-dashboard-helpers.js:1679` on `.visually-hidden`) so screen-reader-only toolset profile status text never renders visibly inline.
  - L4119–4120, L4243–4262, L5060–5114: Add `@media (pointer: coarse)` `min-width: 44px; min-height: 44px;` overrides for `.section-rail-item`, `.section-rail-toggle`, `.lightbox-close` (L1587–1621), and `.footer-version-link` (L3700–3710).
- `src/shared/service-dashboard-helpers.js`:
  - L1679: Align class with `.visually-hidden` and ensure clean wrapping of `.toolset-profile-control` on narrow screens.
- `src/shared/dashboard-shell-client.js` & `src/local-browser/dashboard-view.js`:
  - Move the `select[data-toolset-profile-service]` change handler out of the bespoke inline `<script>` (`dashboard-view.js:34-80`, currently duplicated across 9 services) into `dashboard-shell-client.js`.
  - Pass `profileControl` as a structured slot into `renderDashboardHtml` instead of fragile HTML string replacement for `.browser-profile-bar`.
- `src/shared/dashboard-ui.js`:
  - L57–59: Remove unused `_browserToolDescriptions` computation.
  - L173–175: Ensure the 3 adjacent mobile action buttons (`Install Bridge Extension`, `Restart Browser`, `Launch Chrome (CDP)`) keep accessible labels/tooltips or stack cleanly instead of collapsing into ambiguous icon-only buttons under `.btn-label-hide-sm`.
  - L178–181: Render `renderExtraToolsCardHtml()` instead of an empty `#synthetic-tools-list` placeholder.
  - L436–458: Add visible `<label for="...">` elements for Engine/Profile/Session controls and replace rigid `.w-120`/`.min-w-160` widths with responsive flex/min-width rules so 375 px viewports do not crowd or overflow.
- `src/local-browser/mcp-app/inspector.html` (or shared MCP App `BASE_CSS`), `src/local-browser/mcp-app/template.html`, `src/local-browser/mcp-app/app.js`:
  - `inspector.html:8`: Add `@media (pointer: coarse)` `min-height: 44px; min-width: 44px;` touch-target rules for buttons, `.tab-btn`, `select`, and `input`, plus visible `img:focus-visible` ring styling.
  - `template.html:53-56, 109-123, 145, 151-157`: Add `aria-live="polite"` to `#badge-approvals` and `#approvals-list`; add `<caption>` / `aria-label` to the execution steps `<table>`; render `#dashboard-url` as a validated loopback `<a>` with a copy button.
  - `app.js:53`: Replace hardcoded `'3.2.0'` inspector version with the shared package version constant (or injected metadata).
  - `app.js:325, 355-360, 406-409`: Give screenshots descriptive `alt` text (URL/title + timestamp); preserve keyboard focus across gallery refreshes instead of blowing it away with `gridEl.replaceChildren()`; announce screenshot preview load via an `aria-live="polite"` region and style focus cleanly when activating a thumbnail.

**Acceptance Criteria**:
- Zero visible `.sr-only` status leaks on Local Browser dashboard.
- All interactive controls in dashboard rail, lightbox, footer, and MCP App Inspector meet `44×44px` under `@media (pointer: coarse)`.
- Keyboard focus is preserved across MCP App gallery refreshes and visibly indicated on preview images.
- `dashboard-view.js` contains zero inline `<script>` profile-switcher duplication and zero HTML string-replace hacks.

**Verification Commands**:
```bash
npm run build:css
node --test tests/shared/dashboard-ui.test.js tests/shared/service-dashboard-helpers.test.js tests/local-browser/
```

---

### - [ ] Phase 4: High-Impact Local Browser Features & Native Tool Wiring

**Goal**: Unlock already-implemented state/recipe tools, expose high-value `@playwright/mcp` v0.0.86 native read/search tools safely, and upgrade extraction, screenshots (`sharp` + `xxhash-wasm` + `pixelmatch@8.0.0`), CDP diagnostics, and inspector live refresh.

**Files & Exact Changes**:
- **4.1 Wire existing `state-recipe-tools.js` & fix path-description drift** (`S` / `High`, 0 new deps):
  - `src/local-browser/browser-proxy.js` & `src/local-browser/state-recipe-tools.js`: Import and register the 8 tools (`browser_profile_list`, `browser_state_list`, `browser_state_save`, `browser_state_load`, `browser_state_export`, `browser_recipe_list`, `browser_recipe_run`, `browser_recipe_delete`) in `browser-proxy.js` tool listing/dispatch and policy classification (respecting toolset profile filtering).
  - `src/local-browser/state-recipe-tools.js:60`: Fix path description drift (`~/.local-mcp/storage-states/` → actual `profiles/<engine>/states/<name>.json` used by `profile-manager.js:132`).
- **4.2 Expose `@playwright/mcp` v0.0.86 native read/search tools with redaction** (`S` / `High`, 0 new deps):
  - `src/local-browser/mcp-transform.js`: Add header/cookie/auth/body credential redaction for `browser_network_request` responses **before** exposing it.
  - `src/local-browser/policy-engine.js` & `src/local-browser/browser-agent.js`: Add `browser_find`, `browser_network_request`, `browser_verify_*`, `browser_generate_locator`, `browser_route_list`, and `browser_get_config` to `READ_ONLY_ALLOWED_TOOLS` and `CORE_AGENT_TOOLS` as appropriate.
- **4.3 `reader` / `markdown` mode + Shadow-DOM/same-origin `<iframe>` traversal in `browser_extract`** (`S–M` / `High`, 0 new deps):
  - `src/local-browser/browser-agent.js` (and/or shared HTML-to-Markdown helper reusing already-installed `linkedom`, `@mozilla/readability`, `turndown`, `turndown-plugin-gfm`): Add optional `format: 'reader' | 'markdown'` mode and bounded `maxDepth = 3` Shadow-DOM + same-origin `<iframe>` extraction.
- **4.4 Perceptual visual diffing, unchanged-frame skip & diff heatmaps** (`M` / `Med–High`, Decision `3b` — `sharp` + `xxhash-wasm` + `pixelmatch@8.0.0`):
  - `package.json` & `package-lock.json`: Add `pixelmatch@^8.0.0` (ISC licence, ~19.4 kB unpacked; feed raw `sharp` RGBA buffers directly, never importing `pngjs`).
  - `src/local-browser/browser-agent.js` & `src/local-browser/screenshot-gallery.js` (or gallery module): Fast-skip identical consecutive `browser_scroll_capture` frames via `xxhash-wasm`, compute perceptual pixel diff ratio via `pixelmatch` on decoded `sharp` RGBA buffers, and optionally emit compact diff heatmaps + change ratio metadata in `ScreenshotGallery`.
- **4.5 CDP `/json/version` preflight & fast-fail diagnostics** (`M` / `Med`, Node 22 built-in `fetch` + `AbortSignal.timeout`):
  - `src/local-browser/playwright-manager.js`: Preflight validated CDP endpoints (`validateCdpEndpoint()` first) with a short timeout (e.g. `2_500 ms`), returning actionable diagnostics on refusal/timeout while redacting `webSocketDebuggerUrl` tokens.
- **4.6 Structured snapshot truncation hint + `browser_find` pointer** (`S` / `Med`):
  - `src/local-browser/mcp-transform.js:132-188`: When inline ARIA snapshots exceed `MAX_INLINE_SNAPSHOT_CHARS = 60_000`, append a concise structured hint noting truncated byte/char count and recommending `browser_find` to query the full DOM/accessibility tree.
- **4.7 Visibility-aware live refresh in MCP App Inspector** (`S` / `Med`):
  - `src/local-browser/mcp-app/app.js`: Reuse `startAutoRefresh` from `src/shared/mcp-app-shell.js` so polling pauses automatically when `document.hidden` is true and resumes cleanly on focus.

**Acceptance Criteria**:
- All 8 `state-recipe-tools` appear in `tools/list`, enforce Read-Only/approval rules, and accurately report `profiles/<engine>/states/<name>.json`.
- `browser_network_request` strips `Authorization`, `Cookie`, `Set-Cookie`, and inline credential patterns before returning to clients.
- `browser_extract` supports `format: 'markdown'` / `'reader'` and traverses Shadow DOM + same-origin iframes up to `maxDepth = 3`.
- Identical scroll-capture frames are skipped via `xxhash-wasm`, and changed frames record `pixelmatch` diff ratios (and optional diff heatmap PNGs via `sharp`) without importing `pngjs`.
- Unreachable CDP endpoints fail fast (`< 3 s`) with actionable redacted diagnostics.

**Verification Commands**:
```bash
node --test tests/local-browser/
npm run check:invariants
```

---

### - [ ] Phase 5: Test Suite Hardening, Flakiness Removal & Coverage Gaps

**Goal**: Eliminate timing flakiness and shared-state pollution, migrate temp-dir handling to `createTempDir(prefix, t)`, split monolithic test files, and close all critical Local Browser coverage gaps.

**Files & Exact Changes**:
- **New `tests/local-browser/state-recipe-tools.test.js`**: Cover `browser_profile_list`, `browser_state_list` (including oversized file cap), `browser_state_save/load`, local `includeSecrets=true` approval export, `browser_recipe_list/run/delete`, Read-Only blocks, and operator denials.
- **New `tests/local-browser/egress-proxy.test.js`**: Cover DNS-rebinding rejection (RFC1918/loopback/link-local), `ENOTFOUND`/`ENODATA` fail-closed behaviour, and allowed public IP tunnelling (Decision `2a`).
- **Expand `tests/local-browser/browser-proxy.test.js`** (and split into focused suites, e.g. `browser-proxy-core.test.js`, `browser-proxy-sse-session.test.js`, `browser-proxy-auth.test.js`):
  - Cover SSE upstream streaming/transform (L2225–2381), session recovery (L3335–3352), streamed `mcp-session-id` (L2493–2530), non-localhost & MCP mutation rejection guards (L2906, L2960), SSE overflow reset (L1922), `browser_pdf_save` gate (L1213–1242), upstream timeout cleanup, and `_clientInitCache` isolation.
  - Replace `setTimeout(..., 40)` before `proxy.setPaused(true)` (L456, L924) with a deterministic Deferred/Promise gate; replace `setTimeout(..., 15/25)` in approval callbacks with `queueMicrotask`.
  - Isolate `activePolicy`, `activeToken`, and `upstreamHits` via `beforeEach`/`afterEach` (L464, L560–584).
- **Expand `tests/local-browser/playwright-manager.test.js`**:
  - Cover Windows cmd/spawn/taskkill branches, local binary resolution, `--ignore-roots`, `playwrightExtraArgs` denylist, concurrent `restart()` lock serialization, extension-mode fallback (no restart loop), egress proxy lifecycle, and CDP `/json/version` preflight.
  - Replace real-time 30 ms / 50 ms / 120 ms sleeps (L182, L214, L246) with `waitFor()` + explicit readiness events.
- **Expand & split `tests/local-browser/browser-agent.test.js`** (currently 1,864 lines):
  - Cover `disabledTools`/`null approvalQueue`, failed navigation propagation, explicit vision+snapshot parallel branch, abort-before-step, empty `toolCalls`, case-insensitive `browser_evaluate` check, `reader`/`markdown` extraction, Shadow-DOM/iframe traversal, and `xxhash-wasm` + `pixelmatch` perceptual frame diffing.
- **Add DOM harness coverage for `src/local-browser/dashboard-view.js`** (L27–73) & `src/local-browser/mcp-app/app.js` (read-only Inspector mode, focus retention, `aria-live`, visibility-aware refresh).
- **Cleanup across test files**:
  - `tests/integration/playwright-mcp.test.js:36-39`: Replace 3 sequential `getFreePort()` calls with `getDistinctFreePorts(3)` and raw `mkdtemp` with `createTempDir(prefix, t)`.
  - Migrate raw `mkdtemp()` calls across all 7 `tests/local-browser/*.test.js` files (including 13 in `browser-agent.test.js`) to `createTempDir(prefix, t)`.

**Acceptance Criteria**:
- Zero `setTimeout` timing races in `tests/local-browser/browser-proxy.test.js` and `tests/local-browser/playwright-manager.test.js`.
- Zero raw `fs.mkdtemp` calls remaining in `tests/local-browser/*.test.js` and `tests/integration/playwright-mcp.test.js`.
- `src/local-browser/**` aggregate coverage reaches `>= 88%` lines / `>= 80%` branches / `>= 85%` functions, with `state-recipe-tools.js`, `egress-proxy.js`, and `dashboard-view.js` each `>= 80%` lines.

**Verification Commands**:
```bash
node --test --experimental-test-coverage --test-coverage-include='src/local-browser/**' tests/local-browser/*.test.js
node --test tests/integration/playwright-mcp.test.js
```

---

### - [ ] Phase 6: Documentation, Live-Browser Visual/a11y Audit & Full Verification Sweep

**Goal**: Verify live rendered UI/a11y across all 3 responsive breakpoints, sync docs/specs with new tools and security boundaries, and confirm full repo CI parity.

**Files & Checks**:
- **Live-Browser Visual & WCAG 2.2 AA Verification** (Playwright + `axe-core` against running loopback dashboard and MCP App Inspector at `375×812`, `768×1024`, and `1280×720`):
  - Verify zero `axe-core` critical/serious violations (including computed contrast over alpha-gradient surfaces and host CSS variables).
  - Verify `.toolset-profile-control` wrapping, zero horizontal `scrollWidth` overflow, no modal/table clipping, and no sticky `.topbar` focus occlusion during keyboard tabbing.
- **Documentation & Spec Sync**:
  - Update `docs/` and relevant `spec/` service docs for newly wired `state-recipe-tools`, exposed `@playwright/mcp` v0.0.86 read tools, `browser_extract` modes, perceptual diffing, egress proxy SSRF protection, and read-only MCP App Inspector boundary.
  - Ensure `package.json`, manifests, and `CHANGELOG.md` remain consistent if a release follows.
- **Full Repo Verification Sweep**:
  - Run linter, Prettier check, CSS build check, invariants check, and full test + coverage suite.

**Acceptance Criteria**:
- Zero `axe-core` critical/serious issues and zero horizontal overflow at `375×812`, `768×1024`, and `1280×720`.
- `npm run check`, `npm run check:invariants`, and full `npm test` pass with zero failures and coverage above `75/75/75`.

**Verification Commands**:
```bash
npm run check
npm run check:invariants
npm test
```

---

## Rollback & Risk Notes

| Phase | Primary Risk | Mitigation & Rollback |
| --- | --- | --- |
| Phase 1 | Egress proxy + strict `ENOTFOUND` fail-closed could break corporate split-horizon DNS or offline tests; Inspector loses in-panel approve/toggle buttons by design (`1a`). | Support injectable resolver for offline unit tests and explicit `--proxy-bypass-list` only when `blockInternalUrls` is disabled; Inspector links directly to the authenticated loopback dashboard. Rollback: `git revert` Phase 1 cleanly (zero schema migrations). |
| Phase 2 | Aggressive upstream HTTP timeout could abort intentionally slow `browser_run_task` or large PDF renders if misconfigured. | Separate fast control/POST timeout from long-running agent/SSE stream idle timeout; make timeout configurable via options/env. Rollback: single-commit revert. |
| Phase 3 | Shared `common.scss` and `dashboard-shell-client.js` edits affect all 9 service dashboards. | Run `tests/shared/` and visually inspect at least 2 sibling service dashboards alongside Local Browser during Phase 6. Rollback: revert SCSS + compiled CSS + shared JS commit together. |
| Phase 4 | Wiring 8 `state-recipe-tools` + 6+ `@playwright/mcp` read tools increases MCP tool count/token budget; `browser_network_request` could leak headers if redaction misses edge cases; `pixelmatch` adds a transitive `pngjs` dep in `node_modules`. | Gate new tools cleanly behind toolset profiles (`core` vs `full`); ship `browser_network_request` redaction + unit tests in the same commit; pass raw `sharp` RGBA buffers to `pixelmatch` so `pngjs` is never imported at runtime. Rollback: unregister new tools / revert Phase 4 commit. |
| Phase 5 | Splitting large test files may break scripts or CI filters referencing old filenames. | Check `package.json` scripts and `.github/workflows/` for hardcoded test paths before splitting; keep filenames under `tests/local-browser/*.test.js` glob. |
| Phase 6 | Live-browser Playwright/axe audit requires a local Chromium binary and loopback server. | Run via existing local Playwright binary; document any environment-specific skips clearly. |
