# Implementation Plan: Pluggable Browser & Headless Engines

Status: Proposed (validated against prior turn)  
Target Repo: `samliew/local-mcp` (`>=1.2.0`, Node.js `>=24.0.0` ESM)  
Scope: Local Browser service (`src/local-browser/`, `src/shared/`, `scripts/`, `tests/`)

---

## 1. Goals & Architectural Principles

1. **Decouple execution engine from MCP control plane:** Separate the browser engine (Chromium, Edge, Firefox, WebKit, Moli) from the MCP wrapper (`@playwright/mcp` vs. `sessfork-mcp`) behind a shared transport and capability boundary.
2. **Preserve `local-mcp` invariants:** Maintain the canonical 29-tool browser contract, fail-closed Read-Only Mode, ApprovalQueue gating, SSRF/domain guardrails, `~/.local-mcp/` data confinement, and clean Windows/Linux process teardown via `process-registry.js` and `stop.bat`.
3. **Phased, low-risk rollout:**
   - **Phase 1:** Config-driven Playwright multi-engine switching + `'cdp'` mode (zero new runtime dependencies).
   - **Phase 2a:** `BrowserUpstreamTransport` refactor + `SessforkRustAdapter` driving Chrome / `chrome-headless-shell` (`chrome-rust`).
   - **Phase 2b:** Moli (`moli`) and session/domain-routed `dual` mode.
4. **Explicitly out of scope for Phases 1–2b:**
   - **Lightpanda** (AGPL-3.0 licensing, no native Windows binary, text-only PNG/PDF output).
   - **Custom WebDriver BiDi driver for stock Firefox** (covered cleanly by Playwright Firefox without building a custom ARIA serializer).
   - **Servo** (experimental WebDriver Classic, insufficient general web-app compatibility).
   - **Automatic / `--all-domains` live cookie session forking** (`sessfork` state copying remains out of scope until explicitly gated with per-domain allowlists, TTLs, and ApprovalQueue confirmation).

---

## 2. Capability & Mode Summary

| Engine Mode | Default Transport | `browser_pdf_save` | Extension Attach | Screenshots / Monitor | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `playwright` + `chrome` / `chromium` / `msedge` | HTTP (`127.0.0.1:8931`) | Headless only | Chrome & Edge | Full (`sharp`) | Default path. |
| `playwright` + `firefox` / `webkit` | HTTP (`127.0.0.1:8931`) | Unsupported | Unsupported | Full (`sharp`) | Uses per-engine `profileDir`; WebKit on macOS requires macOS 15+. |
| `playwright` + `browserMode: 'cdp'` | HTTP (`127.0.0.1:8931`) | Target-dependent | N/A | Full | Suppresses launch flags; loopback-only unless opted in. |
| `chrome-rust` (Phase 2a) | `stdio` (`sessfork-mcp`) | Headless Chrome CDP | Via external CDP | Full | Runs `browser_evaluate` in isolated CDP world; requires `--ephemeral`. |
| `moli` / `dual` (Phase 2b) | `stdio` (`sessfork-mcp`) + pipe/WS | Verify/gate per policy | N/A | Degraded on `moli`; Chrome for Monitor | Session/domain-routed fallback only; no mid-DOM failover. |

---

## 3. Phase 1: Config-Driven Playwright Multi-Engine Switching & CDP Mode

**Goal:** Enable switching Playwright engines (`chrome`, `chromium`, `msedge`, `firefox`, `webkit`) and attaching to external CDP endpoints on the pinned `@playwright/mcp` runtime.

### Tasks

1. **Config & Settings (`src/shared/config.js`, `src/shared/settings-store.js`)**
   - Add `browserEngine` (`'chrome' | 'chromium' | 'msedge' | 'firefox' | 'webkit'`, default `'chrome'`) and `cdpEndpoint` (`string | null`) at the same level as `browserMode`.
   - Add `'cdp'` as a fourth `BrowserMode` (`'extension' | 'isolated' | 'profile' | 'cdp'`).
   - Support `LOCAL_MCP_BROWSER_ENGINE` / `LBM_BROWSER_ENGINE` and `LOCAL_MCP_CDP_ENDPOINT` / `LBM_CDP_ENDPOINT`.
   - When no custom `--profile` / `LBM_PROFILE_DIR` is specified, namespace default profile directories by engine:
     - `chrome` / `chromium` -> `chrome-profile` (backward compatible)
     - `msedge` -> `msedge-profile`
     - `firefox` -> `firefox-profile`
     - `webkit` -> `webkit-profile`

2. **Launch & Mode Logic (`src/local-browser/playwright-manager.js`, `src/local-browser/service.js`)**
   - Pass `--browser=<browserEngine>` when launching `@playwright/mcp`.
   - When `browserMode === 'cdp'`:
     - Emit `--cdp-endpoint=<validatedUrl>`.
     - Suppress `--extension`, `--user-data-dir`, `--isolated`, `--headless`, and `warmupProfile()`.
     - Validate `cdpEndpoint` against Windows `cmd.exe` metacharacters (`quoteWindowsCmdArg`).
     - Restrict non-loopback hosts (`127.0.0.1`, `localhost`, `::1`) unless explicitly opted in.
   - Skip Playwright Extension auto-detection whenever `browserEngine` is `'firefox'` or `'webkit'`.
   - Track active `_runningEngine` separately from mutable settings so engine changes trigger a clean teardown and relaunch.

3. **Capability Gating (`src/local-browser/mcp-transform.js`, `src/local-browser/browser-proxy.js`, `src/local-browser/browser-agent.js`)**
   - Derive `supportsPdf` (true only for headless Chromium/Chrome/Edge) and `supportsExtension` (true only for Chrome/Edge) from active engine + headless state.
   - Filter `browser_pdf_save` from `tools/list` in `mcp-transform.js` when unsupported.
   - Return an actionable capability error in `browser-proxy.js` if `browser_pdf_save` is invoked directly when unsupported.
   - Exclude `browser_pdf_save` from `selectCompactToolSpecs()` in `browser-agent.js` when unsupported.

4. **Diagnostics & Dashboard UI (`src/shared/doctor.js`, `src/shared/dashboard-ui.js`, `src/shared/css/common.scss`)**
   - Update `local-mcp doctor` to verify the selected Playwright browser binary is installed and output `npx playwright install <engine>` if missing.
   - Add `browserEngine` and `cdpEndpoint` controls in the Dashboard following `common.scss` and `lmcp:view-refreshed` conventions (rebuild `common.css` via `npm run build`).
   - Indicate disabled/unsupported tools cleanly in the Per-Tool Access UI.

5. **Docs & Tests (`spec/architecture.md`, `tests/local-browser/*.test.js`, `tests/security/*.test.js`, `tests/integration/*.test.js`)**
   - Update `spec/architecture.md` with `browserEngine` and `browserMode: 'cdp'`.
   - Add unit tests for launch arg generation, per-engine `profileDir` isolation, `cdpEndpoint` validation/SSRF checks, and `browser_pdf_save` capability gating.
   - Add opt-in Firefox smoke tests under `npm run test:integration` (keep multi-browser binary downloads out of default `npm run ci`).

### Phase 1 Exit Criteria
- `npm run ci` passes (build check, lint, format, typecheck, and configured coverage floors).
- `npm run test:integration` passes on Chromium and Firefox.
- Stop/restart cleanly releases port `8931` and child PIDs on both Windows and Linux.

---

## 4. Phase 2a: `BrowserUpstreamTransport` & `SessforkRustAdapter` (`chrome-rust`)

**Goal:** Abstract `browser-proxy.js` away from direct HTTP port `8931` coupling and integrate `sessfork-mcp` driving local Chrome / `chrome-headless-shell` directly over `stdio`. Validates transport, schema translation, diff-safe agent behavior, and policy hardening on 100%-compatible Chrome before introducing Moli.

### Tasks

1. **Transport Abstraction (`src/local-browser/browser-proxy.js`)**
   - Define `BrowserUpstreamTransport` with `send(rpcPayload)`, `close()`, `getCapabilities()`, and `getToolClassifications()`.
   - Implement `HttpMcpTransport` wrapping the existing `@playwright/mcp` loopback HTTP upstream.
   - Consolidate the three duplicated `tools/list` injection sites (`_buildInjectedTools`, `_forwardBufferedMcpPost`, `transformLegacySseFrame`) into a single shared path.
   - Replace hardcoded `_observedToolNames` with adapter-provided tool metadata.

2. **Policy & SSRF Hardening (`src/local-browser/policy-engine.js`)**
   - Require explicit per-tool / per-action `readOnly` vs. `mutating` classifications from each adapter; default unrecognized tool names to **blocked** under Read-Only Mode and ApprovalQueue.
   - Extend `extractToolCallItems()` to recursively extract URLs from nested arrays and composite step objects (e.g., `browser_batch`, `browser_scout`) for SSRF and domain filtering.

3. **Portable Sidecar Installer (`scripts/setup-sessfork.mjs`, `package.json`, `src/shared/doctor.js`)**
   - Mirror `scripts/setup-mdm.mjs` / `src/local-download/mdm-installer.js`: download version- and `SHA256SUMS.txt`-pinned `sessfork-mcp` binaries into `bin/sessfork/` for `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, and `win32-x64` (no unverified PowerShell bypass scripts).
   - Add `scripts/setup-sessfork.mjs` to `package.json` `"files"` and expose `npm run setup:sessfork`.
   - Extend `doctor.js` to verify sidecar presence and `--version` self-check.

4. **Stdio Adapter & Schema Translation (`src/local-browser/sessfork-adapter.js`, `src/shared/orchestrator.js`)**
   - Implement `StdioMcpTransport` spawning `sessfork-mcp` directly over `stdio` (do **not** use `sessfork-mcp serve-api`, which is a CDP lifecycle REST API, not a Streamable HTTP MCP server).
   - Register the child process via `processRegistry.registerChild(child, { label: 'sessfork-mcp' })` so `local-mcp stop` and `stop.bat` reap it automatically.
   - Launch with `--cdp-url`, `--ephemeral` (enforcing `~/.local-mcp/` data-directory confinement with zero `~/.sessfork/` writes), and `--output-dir <playwrightOutputDir>`.
   - Translate `local-mcp`'s canonical 29-tool contract to `sessfork-mcp` names and parameter schemas (including explicit `UNSUPPORTED` / shim handling for tools without a 1:1 mapping).

5. **Diff-Safe Agent Snapshot Cache (`src/local-browser/browser-agent.js`)**
   - Detect `sessfork-mcp` incremental `+/-` diffs and `WARNING: NO_OP` receipts so `extractEmbeddedSnapshot()` never overwrites `latestSnapshot` with partial fragments and `isSnapshotSparseForVision()` does not falsely trigger vision fallback.
   - Maintain a full snapshot cache for `aria-resolver.js` (`resolveAriaMatch()`, `findNodeByRef()`) and `RecipeStore`.

6. **Config, Docs & Tests (`src/shared/config.js`, `spec/architecture.md`, `tests/local-browser/*.test.js`, `tests/security/*.test.js`)**
   - Add `engineBackend` (`'playwright' | 'sessfork'`) or `browserEngine: 'chrome-rust'`.
   - Update `spec/architecture.md` with the `BrowserUpstreamTransport` diagram and `sessfork-mcp` sidecar entry.
   - Add mocked stdio transport tests, tool/schema translation tests, diff-receipt agent tests, and adversarial nested-URL SSRF tests.

### Phase 2a Exit Criteria
- All 29 canonical browser tools pass contract, Read-Only Mode, and nested-URL SSRF tests on `chrome-rust`.
- Multi-step `browser_run_task` and cached `RecipeStore` workflows succeed with `--compact --diff` enabled.
- Zero surviving `sessfork-mcp` or Chrome child processes after `local-mcp stop` / `stop.bat` on Windows and Linux.
- Zero runtime files created outside `~/.local-mcp/`.

---

## 5. Phase 2b: Moli Engine (`moli`) & Session/Domain-Routed `dual` Mode

**Goal:** Add Moli as an opt-in lightweight Rust headless engine with session/domain-routed fallback to `chrome-headless-shell` for visual fidelity, PDFs, and complex SPAs.

### Tasks

1. **Moli Sidecar Installer (`scripts/setup-moli.mjs`, `package.json`, `src/shared/doctor.js`)**
   - Download version- and SHA-256-pinned `lexmount/moli` binaries into `bin/moli/` for supported platforms (Linux, macOS, Windows; confirm `win32-x64` asset availability before locking exit criteria).
   - Add `scripts/setup-moli.mjs` to `package.json` `"files"`, expose `npm run setup:moli`, and add `--version` verification in `doctor.js`.

2. **Moli & Dual-Mode Routing (`src/local-browser/sessfork-adapter.js`, `src/shared/config.js`, `src/shared/dashboard-ui.js`)**
   - Add `browserEngine: 'moli'` (defaulting to `--layout` so coordinate clicks and screenshots behave predictably; explicitly confirm whether `browser_pdf_save` is gated off for `moli`) and `browserEngine: 'dual'`.
   - Implement **session- and domain-boundary routing** (never fragile mid-DOM failover):
     - Route `browser_open_monitor`, high-fidelity `browser_scroll_capture`, `browser_pdf_save`, and configured Chrome-only domains directly to `chrome-headless-shell`.
     - Trigger explicit session-level fallback to Chrome on Moli navigation hangs or timeouts, warning callers if in-memory DOM state resets.
   - Surface degraded-image notices in the Dashboard when `moli` is selected explicitly.

3. **Concurrency Guardrails (`src/local-browser/sessfork-adapter.js`)**
   - Cap concurrent contexts per Moli worker below 50 to avoid Moli's `FD_SETSIZE` (1,024 open FD) exhaustion, sharding or returning structured diagnostics cleanly.

4. **Regression Validation (`tests/integration/*.test.js`, `spec/architecture.md`)**
   - Run 5–10 representative `browser_run_task` workflows (authenticated SPAs, file downloads, heavy JS sites, `browser_scroll_capture`) on pinned Moli releases to tune hang-detection timeouts.
   - Document known Moli rendering caveats (omitted images, silent video playback issues, heavy-JS hang recovery) in `spec/architecture.md`.

### Phase 2b Exit Criteria
- `dual` mode routes PDF/Monitor/visual workloads cleanly to Chrome without mid-session empty pages.
- Hang timeouts recover deterministically without leaving orphaned `moli` processes.
- All `npm run ci` gates remain green.

---

## 6. Risk Register & Mitigations

| Risk | Likelihood | Impact | Mitigation |
| :--- | :--- | :--- | :--- |
| Upstream churn in `sessfork-mcp` | High | Medium | Keep strictly opt-in, version- and SHA-256-pinned behind `SessforkRustAdapter`; Playwright remains default. |
| Moli hangs on heavy JS SPAs | High | High | Enforce bounded navigation/idle timeouts, reap via `processRegistry`, and fall back to Chrome at session/domain boundary. |
| Image omission & silent video failure in Moli | High | Medium | Route Monitor and visual capture to Chrome in `dual` mode; surface warnings in explicit `moli` mode. |
| Policy / SSRF bypass via composite tools | Medium | High | Block unmapped tools by default; require recursive URL checks and explicit action-level read-only classifications. |
| Profile corruption across Playwright engines | Medium | High | Namespace default `profileDir` per engine (`chrome-profile`, `msedge-profile`, `firefox-profile`, `webkit-profile`). |
| Unintended live cookie exposure | Medium | High | Keep `sessfork` session forking out of scope for Phases 1–2b; if added later, enforce explicit domain allowlists, short TTLs, and ApprovalQueue prompts. |
