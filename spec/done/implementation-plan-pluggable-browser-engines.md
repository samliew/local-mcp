# Implementation Plan: Pluggable Browser Engines, CDP Mode & Profile/Stealth Flexibility

Status: Completed (Phases 1 & 2 + Dashboard UI)  
Target Repo: `samliew/local-mcp` (`>=1.4.0`, Node.js `>=22.13.0` ESM)  
Scope: Local Browser service (`src/local-browser/`, `src/shared/`, `tests/`)  
Deferred Scope: Rust browser sidecars (`BrowserUpstreamTransport`, `sessfork-mcp`, `moli`, `dual` mode) moved to `spec/drafts/implementation-plan-rust-browser-backends.md`.

---

## 1. Goals & Architectural Principles

1. **Multi-engine & external CDP support with zero new runtime dependencies:** Unlock `chrome`, `chromium`, `msedge`, `firefox`, `webkit`, and external CDP attachment (`browserMode: 'cdp'`) on the existing pinned `@playwright/mcp` runtime.
2. **Pull forward high-value proxy & SSRF hardening:** Consolidate duplicated `tools/list` injection paths in `browser-proxy.js` and add recursive nested-URL extraction in `policy-engine.js` during Phase 1 rather than gating them behind external Rust backends.
3. **Profile & stealth flexibility without risky live-cookie scraping:** Add named per-engine profiles, optional Playwright `storageState.json` import/export, a Chrome 136+ CDP launcher helper, and opt-in reduced-fingerprint presets while keeping `--all-domains` live cookie forking out of scope.
4. **Preserve `local-mcp` invariants:** Maintain the canonical 29-tool browser contract, fail-closed Read-Only Mode, `ApprovalQueue` gating, SSRF/domain guardrails, `~/.local-mcp/` data confinement, and clean Windows/Linux teardown via `process-registry.js` and `stop.bat` (never killing a user's externally launched CDP browser on stop).

---

## 2. Capability & Mode Summary

| Engine / Mode | Default Transport | `browser_pdf_save` | Extension Attach | Screenshots / Monitor | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `playwright` + `chrome` / `chromium` / `msedge` | HTTP (`127.0.0.1:8931`) | Headless (or Chromium CDP) | Chrome & Edge | Full (`sharp`) | Default path; real installed Chrome/Edge channel recommended for stealth. |
| `playwright` + `firefox` / `webkit` | HTTP (`127.0.0.1:8931`) | Unsupported | Unsupported | Full (`sharp`) | Uses per-engine `profileDir`; WebKit on macOS requires macOS 15+. |
| `playwright` + `browserMode: 'cdp'` | HTTP (`127.0.0.1:8931`) | Chromium CDP supported | N/A | Full | Attaches to externally launched browser; loopback-only by default; `local-mcp stop` never kills external browser. |

---

## 3. Phase 1: Multi-Engine Playwright, CDP Mode & Proxy/Policy Hardening

**Goal:** Enable switching Playwright engines (`chrome`, `chromium`, `msedge`, `firefox`, `webkit`), attaching to external CDP endpoints safely (including Chrome 136+ guidance), and hardening `browser-proxy.js` and `policy-engine.js`.

### Tasks

1. **Config & Settings (`src/shared/config.js`, `src/shared/settings-store.js`)**
   - Add `browserEngine` (`'chrome' | 'chromium' | 'msedge' | 'firefox' | 'webkit'`, default `'chrome'`) and `cdpEndpoint` (`string | null`, default `null`) alongside `browserMode`.
   - Add `'cdp'` as a fourth `BrowserMode` (`'extension' | 'isolated' | 'profile' | 'cdp'`).
   - Support `LOCAL_MCP_BROWSER_ENGINE` / `LBM_BROWSER_ENGINE` and `LOCAL_MCP_CDP_ENDPOINT` / `LBM_CDP_ENDPOINT`.
   - When no custom `--profile` / `LBM_PROFILE_DIR` is specified, namespace default profile directories by engine to prevent cross-engine profile corruption:
     - `chrome` / `chromium` → `chrome-profile` (backward compatible)
     - `msedge` → `msedge-profile`
     - `firefox` → `firefox-profile`
     - `webkit` → `webkit-profile`

2. **Launch, CDP Validation & Teardown Safety (`src/local-browser/playwright-manager.js`, `src/local-browser/service.js`)**
   - Pass `--browser=<browserEngine>` when launching `@playwright/mcp`.
   - When `browserMode === 'cdp'`:
     - Validate `cdpEndpoint`: allow only `http:`, `https:`, `ws:`, and `wss:` schemes; reject embedded credentials (`user:pass@`), whitespace, control characters, and Windows `cmd.exe` metacharacters (`quoteWindowsCmdArg`).
     - Restrict `cdpEndpoint` to loopback hosts (`127.0.0.1`, `localhost`, `::1`) unless explicitly opted in via setting/flag.
     - Emit `--cdp-endpoint=<validatedUrl>` and suppress `--extension`, `--user-data-dir`, `--isolated`, `--headless`, and `warmupProfile()`.
     - Ensure `stop()` / `local-mcp stop` terminates only the `@playwright/mcp` wrapper process and **never** sends kill signals to the user's external browser process.
   - Skip Playwright Extension auto-detection whenever `browserEngine` is `'firefox'` or `'webkit'`.
   - Track active `_runningEngine` separately from mutable settings so engine changes trigger a clean teardown and relaunch.

3. **Capability Gating & Proxy Consolidation (`src/local-browser/mcp-transform.js`, `src/local-browser/browser-proxy.js`, `src/local-browser/browser-agent.js`)**
   - Derive `supportsPdf` (true for headless Chromium/Chrome/Edge, and for Chromium targets in `'cdp'` mode) and `supportsExtension` (true only for Chrome/Edge).
   - Consolidate the three duplicated `tools/list` injection sites in `browser-proxy.js` (`_buildInjectedTools`, `_forwardBufferedMcpPost`, `transformLegacySseFrame`) into a single shared helper.
   - Filter `browser_pdf_save` from `tools/list` in `mcp-transform.js` and `selectCompactToolSpecs()` in `browser-agent.js` when unsupported, and return an actionable capability error in `browser-proxy.js` if invoked directly.

4. **Policy & Nested-URL SSRF Hardening (`src/local-browser/policy-engine.js`)**
   - Extend `extractToolCallItems()` to recursively extract URLs from nested arrays and composite step objects (e.g. `browser_batch`, `browser_scout`) so SSRF and domain allow/denylist policies cannot be bypassed via nested parameters.
   - Fail closed (block under Read-Only Mode and require `ApprovalQueue`) for any unrecognised upstream tool name.

5. **Chrome 136+ CDP Helper, Diagnostics & Dashboard UI (`src/shared/doctor.js`, `src/shared/dashboard-ui.js`, `src/shared/css/common.scss`)**
   - Update `local-mcp doctor` to verify the selected Playwright browser binary is installed (printing `npx playwright install <engine>` if missing) and probe `cdpEndpoint` reachability when in `'cdp'` mode.
   - Surface Chrome 136+ guidance in `doctor.js` and the Dashboard when `'cdp'` mode is selected: explain that Chrome 136+ rejects `--remote-debugging-port` on the default user data directory and provide a copyable launch command pointing to `~/.local-mcp/chrome-cdp-profile`.
   - Add `browserEngine` and `cdpEndpoint` controls in the Dashboard following `common.scss` and `lmcp:view-refreshed` conventions (rebuild `common.css` via `npm run build`), and show unsupported tools clearly in Per-Tool Access.

6. **Docs & Tests (`spec/architecture.md`, `tests/local-browser/*.test.js`, `tests/security/*.test.js`, `tests/integration/*.test.js`)**
   - Update `spec/architecture.md` with `browserEngine` and `browserMode: 'cdp'`.
   - Add unit tests for launch arg generation, per-engine `profileDir` isolation, `cdpEndpoint` scheme/credential/loopback validation, `browser_pdf_save` capability gating, consolidated `tools/list` injection, and adversarial nested-URL SSRF checks.
   - Add opt-in Firefox smoke tests under `npm run test:integration` (keeping extra browser binary downloads out of default `npm run ci`).

### Phase 1 Exit Criteria
- `npm run ci` passes across all 4 matrix jobs (`ubuntu-latest` & `windows-latest`, Node 22 & 24).
- `npm run test:integration` passes on Chromium and Firefox.
- Stop/restart cleanly releases port `8931` and child PIDs without killing externally launched CDP browsers.

---

## 4. Phase 2: Named Profiles, Scoped Session Reuse & Opt-In Stealth Presets

**Goal:** Give operators flexible multi-profile workflows and lower bot-detection friction without introducing fragile third-party browser forks or unsafe live-cookie scraping.

### Tasks

1. **Named Per-Engine Profiles (`src/shared/settings-store.js`, `src/local-browser/playwright-manager.js`)**
   - Add `browserProfileName` (default `'default'`, validated against `^[a-z0-9][a-z0-9_-]{0,47}$`) resolving to `~/.local-mcp/profiles/<engine>/<name>` (while preserving `~/.local-mcp/chrome-profile` when `engine === 'chrome'` and `name === 'default'` for full backward compatibility).
   - Add dashboard controls to create, switch, and delete named profiles (with path-confinement validation and restart confirmation when switching active profile).

2. **Scoped `storageState.json` Import / Export (Opt-In)**
   - Allow loading a Playwright `storageState.json` file stored under `~/.local-mcp/profiles/<engine>/states/<name>.json` (`0o600` owner-only) into `'isolated'` or `'profile'` sessions so authenticated workflows can be reproduced cleanly without exposing the user's primary browser profile.
   - Enforce Secret Guard / redaction rules so state files are never exposed via MCP tool outputs or audit logs.

3. **Opt-In Stealth & Real-Channel Launch Presets (`src/local-browser/playwright-manager.js`, `src/shared/settings-store.js`)**
   - Add `stealthPreset: 'standard' | 'reduced-fingerprint'` (default `'standard'`):
     - In `'reduced-fingerprint'` mode (Chromium/Chrome/Edge): prefer the real installed Chrome/Edge channel (`chrome` / `msedge`) over bundled Chromium, pass `--disable-blink-features=AutomationControlled` where supported by `@playwright/mcp`, align viewport/locale/timezone with the host environment, and pair naturally with `src/local-browser/humanize.js`.
   - Provide a one-click **"Launch Local Chrome for CDP"** helper in the Dashboard (loopback-only, similar to `meshagent-installer.js` loopback gating) that launches the user's installed Chrome/Edge with `--remote-debugging-port=9222` and `--user-data-dir=~/.local-mcp/chrome-cdp-profile`—delivering genuine browser TLS/JS fingerprints and native login persistence.
   - Evaluate `patchright` / `rebrowser-playwright` only as a documented future spike if `@playwright/mcp` upstream adds pluggable Playwright driver hooks (avoiding brittle `node_modules` monkey-patching).

4. **Tests & Documentation**
   - Unit-test named profile path confinement (rejecting `..`, separators, invalid characters), `storageState` file permission checks (`0o600`), stealth launch argument assembly, and loopback-only enforcement on the CDP launcher helper.
   - Document profile management, Chrome 136+ CDP usage, and stealth trade-offs in `spec/architecture.md`.

### Phase 2 Exit Criteria
- Operators can switch between named profiles per engine from the Dashboard without corrupting profile data.
- `storageState.json` files remain strictly confined to `~/.local-mcp/` with `0o600` permissions and zero leakage in logs/audit output.
- One-click CDP launcher works on Windows, macOS, and Linux (loopback-only) and passes `npm run ci`.

---

## 5. Risk Register & Mitigations

| Risk | Likelihood | Impact | Mitigation |
| :--- | :--- | :--- | :--- |
| Profile corruption across Playwright engines | Medium | High | Namespace default `profileDir` per engine and named profile (`~/.local-mcp/profiles/<engine>/<name>`). |
| Chrome 136+ rejects `--remote-debugging-port` on default profile | High | Medium | Detect and document in `doctor.js` + Dashboard; default CDP launcher to dedicated `~/.local-mcp/chrome-cdp-profile`. |
| `local-mcp stop` accidentally kills user's external CDP browser | Medium | High | In `'cdp'` mode, register only the `@playwright/mcp` wrapper PID in `processRegistry`; never signal external browser PIDs. |
| Policy / SSRF bypass via nested composite tool arguments | Medium | High | Recursively extract URLs in `policy-engine.js` `extractToolCallItems()` and fail closed on unrecognised tools. |
| Non-loopback CDP exposure (`cdpEndpoint`) | Low | High | Enforce loopback-only hosts by default, validate schemes (`http/https/ws/wss`), reject embedded credentials and shell metacharacters. |
| Cookie/session leakage from `storageState.json` | Low | High | Confine under `~/.local-mcp/` (`0o600`), exclude from backups/logs/audit output, and keep live `--all-domains` cookie forking out of scope. |
