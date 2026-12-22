# Deferred Implementation Plan: `BrowserUpstreamTransport`, `sessfork-mcp` & Moli Rust Browser Backends

Status: Deferred (Draft)  
Target Repo: `samliew/local-mcp` (`>=1.4.0`, Node.js `>=22.13.0` ESM)  
Scope: Local Browser service (`src/local-browser/`, `src/shared/`, `scripts/`, `tests/`)  
Prerequisite: Complete Phases 1 & 2 in `spec/done/implementation-plan-pluggable-browser-engines.md` first.

---

## 1. Review Findings & Rationale for Deferral

During the `v1.4.0` architecture review of `spec/done/implementation-plan-pluggable-browser-engines.md`, the Rust sidecar phases (`sessfork-mcp` + `lexmount/moli`) were intentionally decoupled and deferred from the primary Playwright/CDP roadmap for the following reasons:

1. **Disproportionate maintenance cost vs. practical gain:** Implementing `sessfork-mcp` and `moli` requires a custom `stdio` MCP transport, a 29-tool canonical schema translation layer, incremental `+/-` diff-receipt reconciliation in `browser-agent.js`, two custom platform-pinned binary installers (`setup-sessfork.mjs`, `setup-moli.mjs`), and a session/domain `dual` router. For typical local-assistant workloads, Playwright multi-engine + external CDP attach + named profiles delivers ~85% of the practical value at a fraction of the maintenance surface.
2. **High upstream churn & stability risk:** Both `sessfork-mcp` and `lexmount/moli` are fast-moving niche Rust projects. Moli currently exhibits known rendering limitations (omitted images, silent video playback issues, heavy-JS SPA hangs, and `FD_SETSIZE` 1,024-FD limits per worker) that would force fallback to Chrome anyway for visual/interactive tasks.
3. **High-value security/proxy improvements did not need to wait:** Consolidating the duplicated `tools/list` injection sites in `browser-proxy.js` and adding recursive nested-URL extraction to `policy-engine.js` were extracted into Phase 1 of the main plan so they ship immediately without external binary dependencies.
4. **When to revisit this plan:** Re-activate this draft if `local-mcp` acquires a concrete requirement for high-concurrency (20–50+ simultaneous contexts), ultra-low-RAM headless scraping where Chromium/Firefox memory footprint becomes a proven bottleneck.

---

## 2. Goals & Architectural Principles (When Re-Activated)

1. **Decouple MCP control plane from upstream transport:** Abstract `browser-proxy.js` behind a `BrowserUpstreamTransport` interface supporting both loopback HTTP (`@playwright/mcp`) and `stdio` (`sessfork-mcp`).
2. **Validate on 100%-compatible Chrome first (`chrome-rust`):** Prove transport stability, 29-tool schema translation, diff-safe snapshot caching, and policy enforcement against `chrome-headless-shell` before introducing Moli.
3. **Session/domain-boundary routing only (never mid-DOM failover):** Route visual, PDF, Monitor, and heavy-SPA workloads directly to Chrome in `dual` mode; recover from Moli hangs only at explicit session boundaries.
4. **Explicitly out of scope:**
   - **Lightpanda** (AGPL-3.0 licence incompatibility, no native Windows binary, text-only PNG/PDF output).
   - **Servo** (experimental WebDriver Classic, insufficient general web-app compatibility).
   - **Automatic / `--all-domains` live cookie session forking** (`sessfork` state copying remains disallowed unless explicitly gated with per-domain allowlists, short TTLs, and `ApprovalQueue` confirmation).

---

## 3. Deferred Phase A: `BrowserUpstreamTransport` & `SessforkRustAdapter` (`chrome-rust`)

**Goal:** Abstract `browser-proxy.js` away from direct HTTP port `8931` coupling and integrate `sessfork-mcp` driving local Chrome / `chrome-headless-shell` directly over `stdio`.

### Tasks

1. **Transport Abstraction (`src/local-browser/browser-proxy.js`)**
   - Define `BrowserUpstreamTransport` with `send(rpcPayload)`, `close()`, `getCapabilities()`, and `getToolClassifications()`.
   - Implement `HttpMcpTransport` wrapping the existing `@playwright/mcp` loopback HTTP upstream.
   - Replace hardcoded `_observedToolNames` with adapter-provided tool metadata.

2. **Adapter-Driven Policy Classifications (`src/local-browser/policy-engine.js`)**
   - Require explicit per-tool / per-action `readOnly` vs. `mutating` classifications from each transport adapter; default unrecognised tool names to **blocked** under Read-Only Mode and `ApprovalQueue`.

3. **Portable Sidecar Installer (`scripts/setup-sessfork.mjs`, `package.json`, `src/shared/doctor.js`)**
   - Mirror `scripts/setup-mdm.mjs` / `src/local-download/mdm-installer.js`: download version- and `SHA256SUMS.txt`-pinned `sessfork-mcp` binaries into `bin/sessfork/` for `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, and `win32-x64` (no unverified PowerShell bypass scripts).
   - Add `scripts/setup-sessfork.mjs` to `package.json` `"files"` and expose `npm run setup:sessfork`.
   - Extend `doctor.js` to verify sidecar presence and `--version` self-check.

4. **Stdio Adapter & Schema Translation (`src/local-browser/sessfork-adapter.js`, `src/shared/orchestrator.js`)**
   - Implement `StdioMcpTransport` spawning `sessfork-mcp` directly over `stdio` (do **not** use `sessfork-mcp serve-api`, which is a CDP lifecycle REST API, not a Streamable HTTP MCP server).
   - Register the child process via `processRegistry.registerChild(child, { label: 'sessfork-mcp' })` so `local-mcp stop` and `stop.bat` reap it cleanly.
   - Launch with `--cdp-url`, `--ephemeral` (enforcing `~/.local-mcp/` data confinement with zero `~/.sessfork/` writes), and `--output-dir <playwrightOutputDir>`.
   - Translate `local-mcp`'s canonical 29-tool contract to `sessfork-mcp` names and parameter schemas (including explicit `UNSUPPORTED` / shim handling for tools without a 1:1 mapping).

5. **Diff-Safe Agent Snapshot Cache (`src/local-browser/browser-agent.js`)**
   - Detect `sessfork-mcp` incremental `+/-` diffs and `WARNING: NO_OP` receipts so `extractEmbeddedSnapshot()` never overwrites `latestSnapshot` with partial fragments and `isSnapshotSparseForVision()` does not falsely trigger vision fallback.
   - Maintain a full snapshot cache for `aria-resolver.js` (`resolveAriaMatch()`, `findNodeByRef()`) and `RecipeStore`.

6. **Config, Docs & Tests**
   - Add `engineBackend` (`'playwright' | 'sessfork'`) or `browserEngine: 'chrome-rust'`.
   - Update `spec/architecture.md` with the `BrowserUpstreamTransport` diagram and `sessfork-mcp` sidecar entry.
   - Add mocked `stdio` transport tests, tool/schema translation tests, and diff-receipt agent tests.

### Phase A Exit Criteria
- All 29 canonical browser tools pass contract, Read-Only Mode, and nested-URL SSRF tests on `chrome-rust`.
- Multi-step `browser_run_task` and cached `RecipeStore` workflows succeed with `--compact --diff` enabled.
- Zero surviving `sessfork-mcp` or Chrome child processes after `local-mcp stop` / `stop.bat` on Windows and Linux.
- Zero runtime files created outside `~/.local-mcp/`.

---

## 4. Deferred Phase B: Moli Engine (`moli`) & Session/Domain-Routed `dual` Mode

**Goal:** Add Moli as an opt-in lightweight Rust headless engine with session/domain-routed fallback to `chrome-headless-shell` for visual fidelity, PDFs, and complex SPAs.

### Tasks

1. **Moli Sidecar Installer (`scripts/setup-moli.mjs`, `package.json`, `src/shared/doctor.js`)**
   - Download version- and SHA-256-pinned `lexmount/moli` binaries into `bin/moli/` for supported platforms (confirm `win32-x64` release asset availability before locking exit criteria).
   - Add `scripts/setup-moli.mjs` to `package.json` `"files"`, expose `npm run setup:moli`, and add `--version` verification in `doctor.js`.

2. **Moli & Dual-Mode Routing (`src/local-browser/sessfork-adapter.js`, `src/shared/config.js`, `src/shared/dashboard-ui.js`)**
   - Add `browserEngine: 'moli'` (defaulting to `--layout` so coordinate clicks and screenshots behave predictably; verify whether `browser_pdf_save` must be gated off for `moli`) and `browserEngine: 'dual'`.
   - Implement **session- and domain-boundary routing** (never mid-DOM failover):
     - Route `browser_open_monitor`, high-fidelity `browser_scroll_capture`, `browser_pdf_save`, and configured Chrome-only domains directly to `chrome-headless-shell`.
     - Trigger explicit session-level fallback to Chrome on Moli navigation hangs or timeouts, warning callers if in-memory DOM state resets.
   - Surface degraded-image notices in the Dashboard when `moli` is selected explicitly.

3. **Concurrency Guardrails (`src/local-browser/sessfork-adapter.js`)**
   - Cap concurrent contexts per Moli worker below 50 to avoid Moli's `FD_SETSIZE` (1,024 open FD) exhaustion, sharding or returning structured diagnostics cleanly.

4. **Regression Validation**
   - Run 5–10 representative `browser_run_task` workflows (authenticated SPAs, file downloads, heavy JS sites, `browser_scroll_capture`) on pinned Moli releases to tune hang-detection timeouts.
   - Document known Moli rendering caveats (omitted images, silent video playback issues, heavy-JS hang recovery) in `spec/architecture.md`.

### Phase B Exit Criteria
- `dual` mode routes PDF, Monitor, and visual workloads cleanly to Chrome without mid-session empty pages.
- Hang timeouts recover deterministically without leaving orphaned `moli` processes.
- All `npm run ci` gates remain green across Node 22 & 24 on Ubuntu and Windows.

---

## 5. Risk Register & Mitigations

| Risk | Likelihood | Impact | Mitigation |
| :--- | :--- | :--- | :--- |
| Upstream breaking churn in `sessfork-mcp` | High | Medium | Keep strictly opt-in, version- and SHA-256-pinned behind `SessforkRustAdapter`; Playwright remains the default backend. |
| Moli hangs on heavy JS SPAs | High | High | Enforce bounded navigation/idle timeouts, reap via `processRegistry`, and fall back to Chrome at session/domain boundary. |
| Image omission & silent video failure in Moli | High | Medium | Route Monitor and visual capture to Chrome in `dual` mode; surface clear warnings in explicit `moli` mode. |
| Moli `FD_SETSIZE` (1,024 FD) exhaustion under concurrency | Medium | Medium | Cap concurrent contexts per worker below 50 and shard workers or return structured backpressure diagnostics. |
| Snapshot corruption from incremental `+/-` diff receipts | Medium | High | Maintain full cached snapshot in `browser-agent.js` and detect `WARNING: NO_OP` / partial diffs before invoking `aria-resolver.js`. |
| Missing `win32-x64` prebuilt binaries in Moli releases | Medium | High | Verify Windows release asset availability before committing to cross-platform Phase B exit criteria. |
| Policy / SSRF bypass via unmapped or composite tools | Medium | High | Require explicit adapter tool classifications, block unmapped tools by default, and keep recursive URL checks in `policy-engine.js`. |
| Unintended live cookie exposure via `sessfork` state copying | Medium | High | Keep `--all-domains` session forking out of scope; if ever added, require per-domain allowlists, short TTLs, and `ApprovalQueue` confirmation. |
