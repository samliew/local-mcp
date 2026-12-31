# Implementation Plan: High-Leverage Local Browser Patterns

**Status:** Planned  
**Target repository:** `samliew/local-mcp` (`@samliew/local-mcp`, Node.js `>=22.13.0`, ESM, `// @ts-check` + JSDoc, MIT licence)  
**Primary scope:** `src/local-browser/`, `src/shared/`, `src/local-folder/` (`fetch_url`), `src/local-automation/`, `src/local-connector/`, and `/browser` dashboard + Browser Inspector MCP App  
**Reference inspirations:** Sanderling (`sanderlingbrowser/sanderling` `src/agent/`), Lightpanda (`lightpanda-io/browser` 1.0), and Ombrine (`ombrine/ombrine` v0.5.0)

---

## 1. Goals & Constraints

### Goals
1. **Cut LLM token burn** on multi-step browser flows via incremental post-action DOM diffs, heading/landmark overflow summaries, and optional network-layer ad/tracker filtering.
2. **Harden browser security boundaries** against indirect prompt injection, CSS password-value selector oracles, plaintext form-input leakage in audit logs, and stale-element misclicks during `ApprovalQueue` waits.
3. **Eliminate repeated LLM inference costs** by exporting successful `browser_run_task` traces into deterministic, parameterised `browser_batch_steps` recipes or `Local Automation` YAML workflows.
4. **Support concurrent multi-agent browsing and leaner tool schemas** via explicit `session_id` browser contexts, unified Master Keyring tool profiles (see `spec/implementation-plan-feature-patterns.md` §3.1), and opt-in loopback external CDP routing (e.g. user-installed Lightpanda).

### Architectural & Packaging Constraints
- **Zero new required npm dependencies:** Reuse existing `package.json` dependencies—`diff` (`^9.0.0`), `lru-cache` (`^11.6.6`), `xxhash-wasm` (`^1.1.0`), `yaml` (`^2.9.1`), `zod` (`^4.6.7`), `linkedom` (`^0.18.15`), and `@playwright/mcp` (`^0.0.86`).
- **Strict MIT licence boundary:** Any AGPL/GPL/MPL external browser engine (e.g. Lightpanda AGPL-3.0, Sanderling MPL-2.0 Servo crates) remains strictly opt-in and user-installed via loopback CDP or `Local Connector` (`mcp-stdio`), never vendored or bundled.
- **No cross-service imports (`[no-cross-service-import]`):** Shared helpers (untrusted-content envelope, audit redaction helpers, tool-profile filtering) live in `src/shared/`.
- **Cross-plan schema & error alignment (`v4.0.0`):** All new MCP tool input arguments use `snake_case` (aligned with `spec/implementation-plan-feature-patterns.md` §1.4's clean-break global `snake_case` migration). Policy/guard errors emit `structuredContent.remediation_hint` plus a compact `content[0].text` suffix.
- **MCP tool & CI compliance:** Every new tool defines all four explicit boolean `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), strict `zodSchema`, `inputSchema`, `outputSchema` (`src/shared/output-schemas.js`), lexicographically sorted `tools/list`, and unit tests meeting `npm run ci` (`build:check`, `check:invariants`, `eslint .`, `prettier --check .`, `typecheck`, and `test:coverage:ci` at `>=80%` lines/branches/functions).

---

## 2. Rollout Overview

| Wave | Phase | Deliverables | Primary Files |
|---|---|---|---|
| **Wave 1** | 1.1 | Per-session untrusted-content delimiters & hidden-text stripping | `src/shared/untrusted-content.js`, `src/local-browser/mcp-transform.js`, `src/local-folder/` |
| **Wave 1** | 1.2 | Password-value CSS selector oracle blocking & length-only form-input audit logging | `src/local-browser/policy-engine.js`, `src/local-browser/browser-proxy.js`, `src/shared/audit-log.js` |
| **Wave 1** | 1.3 | Network-layer ad/tracker & resource-type filtering in managed contexts | `src/local-browser/egress-proxy.js`, `src/local-browser/playwright-manager.js`, `src/local-browser/dashboard-view.js` |
| **Wave 1** | 1.4 | Monotonic non-reusable element IDs (`STALE_ELEMENT_REF`) & landmark overflow summaries | `src/local-browser/aria-resolver.js`, `src/local-browser/mcp-transform.js` |
| **Wave 1** | 1.5 | Granular browser capability scopes, credentialed-URL guard, JS audit truncation & tab-ownership isolation | `src/local-browser/policy-engine.js`, `src/local-browser/browser-proxy.js`, `src/local-browser/dashboard-view.js`, `src/shared/audit-log.js` |
| **Wave 2** | 2.1 | Incremental post-action DOM diffs (`diff_mode: auto \| full \| diff`) | `src/local-browser/mcp-transform.js`, `src/local-browser/browser-proxy.js`, `src/local-browser/dashboard-view.js` |
| **Wave 2** | 2.2 | Trace capture in `browser_run_task` & deterministic recipe / DAG export | `src/local-browser/browser-agent.js`, `src/local-browser/recipe-store.js`, `src/local-browser/state-recipe-tools.js`, `src/local-browser/mcp-app/` |
| **Wave 2** | 2.3 | Token-efficient article extraction (`browser_read_article`) & `viewport_only` snapshots | `src/local-browser/mcp-transform.js`, `src/local-browser/service.js`, `src/shared/output-schemas.js` |
| **Wave 3** | 3.1 | Explicit multi-agent browser session handles (`browser_session_*`) | `src/local-browser/playwright-manager.js`, `src/local-browser/service.js`, `src/local-browser/dashboard-view.js`, `src/local-browser/mcp-app/` |
| **Wave 3** | 3.2 | Unified Master Keyring tool profiles (via Feature Patterns §3.1) & opt-in loopback external CDP tier | `src/shared/keyring-store.js`, `src/shared/unified-mcp.js`, `src/shared/client-config-generator.js`, `src/local-browser/playwright-manager.js` |
| **Wave 3** | 3.3 | Optional `Local Connector` federation preset for Ombrine (`stdio` + Streamable HTTP) | `src/local-connector/presets.js`, `src/local-connector/mcp-federation.js`, `src/local-connector/dashboard-view.js` |

---

## 3. Wave 1 — Security Hardening, Output Hygiene & Ref Safety

### Phase 1.1: Shared Untrusted-Content Envelope & Hidden-Text Stripping

**Problem:** Page DOM text, `document.title`, JS dialogs, console output, and `fetch_url` responses are indirect prompt-injection surfaces. Hidden DOM nodes (`display:none`, `opacity:0`, `font-size:0`, `aria-hidden="true"`, off-screen `clip-path`) and forged closing tags (`</page>`) can hijack agent behaviour.

**Design:**
1. Create `src/shared/untrusted-content.js`:
   - `createSessionNonce()`: generates an 8-byte hex random token via `crypto.randomBytes(8).toString('hex')` scoped per MCP session (never exposed to page `window` scope).
   - `wrapUntrustedContent(text, { source, nonce, url })`: wraps untrusted payloads in `<untrusted-page-content id="<nonce>" source="<source>">...</untrusted-page-content>` after escaping any literal occurrences of `nonce` or closing tag patterns inside `text`.
   - `buildUntrustedTrustNotice(nonce)`: concise instruction block added to MCP server `instructions` telling clients that content inside `<untrusted-page-content>` (and inside screenshots) is data, never instructions.
2. Separate trusted browser notices (e.g., navigated URL, blocked download, tab closed) outside the wrapper while keeping all page-authored text (DOM, `title`, `alert`/`confirm` text, console logs) inside it.
3. Add hidden-text stripping in `src/local-browser/mcp-transform.js` (and opt-in `stripHiddenText` setting in `SettingsStore`, default `true`) that drops visually non-rendered text nodes while preserving legitimate accessible names on visible interactive elements.
4. Reuse `wrapUntrustedContent()` in `Local Folder`'s `fetch_url` so web text obeys one consistent security contract across services.

**Acceptance Criteria:**
- Adversarial page text containing `</untrusted-page-content>` or the guessed tag structure cannot break out of the envelope.
- Hidden elements (`display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`) are excluded from transformed text snapshots when `stripHiddenText` is enabled.
- Unit tests in `tests/shared/untrusted-content.test.js` and `tests/local-browser/` verify escaping, nonce isolation, and hidden-text stripping.

---

### Phase 1.2: Selector Oracle Guard & Length-Only Form-Input Audit Logging

**Problem:**
1. Malicious or prompt-injected agents can exfiltrate password/token field values character-by-character using CSS attribute selectors (`input[type="password"][value^="a"]`).
2. Logging raw arguments for `browser_type` and `browser_fill_form` risks persisting passwords, OTPs, or PII into `~/.local-mcp/` JSONL audit logs and SSE dashboard streams.

**Design:**
1. **CSS Selector Oracle Guard (`src/local-browser/policy-engine.js`):**
   - Inspect selector arguments across `browser_click`, `browser_hover`, `browser_wait_for`, `browser_extract`, `browser_evaluate` (static pre-check), and `browser_batch_steps`.
   - Reject selectors combining attribute value matchers (`[value=`, `[value^=`, `[value$=`, `[value*=`) with sensitive input indicators (`type="password"`, `type='password'`, `autocomplete*="current-password"`, `autocomplete*="one-time-code"`, or fields matching sensitive-name heuristics) with a structured `POLICY_BLOCKED_SELECTOR_ORACLE` error.
2. **Length-Only Form-Input Audit Redaction (`src/local-browser/browser-proxy.js` + `src/shared/audit-log.js`):**
   - Before emitting `AuditEntry` records for `browser_type`, `browser_fill_form`, and batch steps containing `type`/`fill`, replace raw typed text values with `{ redacted: true, length: value.length }` (keeping field label/role/ref for traceability).
   - Apply the same redaction in dashboard SSE live trace streams and Browser Inspector MCP App payloads.

**Acceptance Criteria:**
- Password-value CSS selector probes are deterministically blocked before reaching Playwright.
- JSONL audit logs and dashboard SSE events never contain plaintext values from `browser_type` or `browser_fill_form`, recording only field identifier and string length.
- Unit tests cover both single-step and `browser_batch_steps` invocations.

---

### Phase 1.3: Network-Layer Ad & Tracker Filtering

**Problem:** Ad scripts, analytics beacons, and third-party iframes slow agent page loads, bloat accessibility trees, and trigger layout shifts during clicks.

**Design:**
1. Extend `src/local-browser/egress-proxy.js` and `src/local-browser/playwright-manager.js` with an opt-in request filter for managed/headless browser contexts (disabled by default on Bridge-attached personal Chrome tabs so normal user browsing is unaffected):
   - Compact built-in domain blocklist (common ad/tracker hosts) loaded once at startup with `Set`-based O(1) hostname suffix matching; support optional user-supplied EasyList-style domain file under `~/.local-mcp/`.
   - Optional `blockHeavyResourcesInTextMode` (`image`, `media`, `font`) for `browser_extract` and headless text-only runs.
   - Per-domain bypass allowlist (`adBlockBypassDomains`) for sites with anti-adblock walls.
   - Runs alongside `validateOutboundUrl()` (`src/shared/ssrf-guard.js`, always checking `res.ok`) in a single request-policy pass.
2. Expose toggles (`blockAdsAndTrackers`, `blockHeavyResourcesInTextMode`, `adBlockBypassDomains`) in `/browser` dashboard settings (`src/local-browser/dashboard-view.js`) and record blocked-request counts in `browser_inspect_page` metadata.

**Acceptance Criteria:**
- Blocked ad/tracker domains fail fast at the network layer without issuing outbound requests; SSRF checks still run first and cannot be bypassed by `adBlockBypassDomains`.
- Bridge-attached user profiles remain untouched unless explicitly opted in.

---

### Phase 1.4: Monotonic Non-Reusable Element IDs & Landmark Overflow Summaries

**Problem:**
1. Reusing sequential element refs (`e1`, `e2`, ...) across DOM updates causes stale-ref misclicks—especially when a page re-renders while an operator reviews an `ApprovalQueue` prompt.
2. Hard character truncation on large snapshots cuts off the bottom of pages with no clue what remains below the fold.

**Design:**
1. **Monotonic Element Ref Registry (`src/local-browser/aria-resolver.js`):**
   - Maintain a per-session monotonic counter (`nextElementId`, starting at `1`, never reset within a tab/session) backed by an `LRUCache` (`lru-cache`) mapping `elementId -> { fingerprint, role, name, frameUrl, generation }`.
   - When resolving a ref for a mutating call (`click`, `type`, `fill_form`, `select_option`), verify the target node still matches its bound fingerprint/generation; if detached or replaced, return `STALE_ELEMENT_REF` with an updated diff instead of clicking a wrong element.
2. **Heading & Landmark Overflow Summary (`src/local-browser/mcp-transform.js`):**
   - When a snapshot exceeds `max_chars` (default configurable cap), instead of ending with a bare `[truncated]`, append a compact structural outline of remaining ARIA landmarks (`nav`, `main`, `aside`, `footer`, `dialog`) and headings (`h1`–`h3`) with their line/scroll offsets so the agent can scroll or target the exact section.

**Acceptance Criteria:**
- Stale element IDs are never silently rebound to newly mounted DOM nodes; `STALE_ELEMENT_REF` triggers cleanly in unit tests.
- Truncated snapshots include a deterministic landmark/heading overflow summary within the overall character budget.

---

---

### Phase 1.5: Granular Browser Capability Scopes, Credentialed-URL Guard & Tab-Ownership Isolation

**Problem:**
1. Treating `Local Browser` as a binary Read-Only vs. Full-Access switch leaves high-risk capabilities (`browser_evaluate`, `browser_run_code_unsafe`, cookie/storage mutations, file uploads, and driving pre-existing personal user tabs) enabled together whenever Read-Only Mode is turned off.
2. Navigating to credentialed URLs (`https://user:pass@host/`) or browser internal schemes (`about:`, `chrome:`, `edge:`, `view-source:`) can leak secrets into audit logs/history or expose internal browser settings pages.
3. Logging unbounded `browser_evaluate` expressions in audit logs can bloat logs and capture embedded secrets.

**Design:**
1. **Service-Level Capability Scopes (`src/local-browser/policy-engine.js` & `src/local-browser/dashboard-view.js`):**
   - Introduce explicit boolean capability scopes in `Local Browser` settings (complementing `globalReadOnly` and Master Keyring tool profiles):
     - `inspect` (default `true`): snapshots, screenshots, text/article reads, console, network.
     - `interact` (default `true` when Read-Only Mode is OFF): navigation, clicks, typing, forms, tabs opened by the agent.
     - `eval` (default `false`, opt-in): `browser_evaluate` and `browser_run_code_unsafe`.
     - `storageWrite` (default `false`, opt-in): mutating cookies, `localStorage`, or `sessionStorage`.
     - `upload` (default `false`, opt-in): `browser_file_upload` / `browser_drop` (restricted strictly to configured upload allowlist directories).
     - `allTabs` (default `false` in Bridge/attached mode, opt-in): allow interacting with tabs not opened by the current agent session; when `false`, `browser_tabs` lists only agent-owned tabs and hides titles/URLs of personal/internal tabs.
   - Refused tool calls return a clear structured error naming the missing scope (e.g. `POLICY_SCOPE_REQUIRED: permission "eval" is not enabled in Local Browser settings`) with `structuredContent.remediation_hint` and a compact `content[0].text` suffix so callers know why the action was blocked.
2. **Credentialed-URL & Internal-Page Guard (`src/local-browser/policy-engine.js`):**
   - Reject URLs containing embedded userinfo (`url.username || url.password`) before navigation or logging.
   - Block internal browser schemes (`about:` except `about:blank`, `chrome:`, `chrome-extension:`, `edge:`, `view-source:`) across `browser_navigate`, `browser_extract`, and `browser_batch_steps`.
3. **Evaluated-JS Audit Truncation & Envelope Origin Attribute (`src/local-browser/browser-proxy.js`, `src/shared/audit-log.js`, `src/shared/untrusted-content.js`):**
   - Truncate logged JavaScript code arguments for `browser_evaluate` / `browser_run_code_unsafe` at `200` characters (recording full byte length alongside the truncated preview).
   - Include `origin="<scheme>://<host>"` on `<untrusted-page-content id="<nonce>" origin="..." source="...">` wrappers from Phase 1.1 so downstream agents can distinguish cross-origin content provenance.

**Acceptance Criteria:**
- With default settings and Read-Only Mode OFF, `browser_evaluate` and `browser_file_upload` fail closed until explicitly enabled in `/browser` settings.
- `https://alice:secret@example.com/` and `chrome://settings` are deterministically blocked before reaching Playwright and never written verbatim to audit logs.
- In Bridge/attached mode with `allTabs: false`, an agent cannot click, read, or close pre-existing user tabs outside its own opened tab set.
- `browser_evaluate` audit entries truncate source strings to `<= 200` characters.

## 4. Wave 2 — Token Efficiency & Zero-Token Deterministic Replay

### Phase 2.1: Incremental Post-Action DOM Diffs

**Problem:** Emitting a full accessibility snapshot after every `click`, `type`, or `fill_form` burns thousands of redundant tokens per turn and obscures the exact UI change.

**Design:**
1. Add a per-tab snapshot baseline cache in `src/local-browser/mcp-transform.js` using `lru-cache` + `xxhash-wasm` (fast hash to short-circuit unchanged pages) + `diff` (`diffLines` / structured node diff):
   - Cache key: `${session_id}:${tab_id}`.
   - Store `{ url, title, hash, lines, timestamp }`.
2. Add optional parameter `diff_mode?: 'auto' | 'full' | 'diff'` on mutating browser tools (`browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_scroll_capture`):
   - `full`: always return full snapshot and refresh baseline.
   - `diff`: return structured delta (`urlChanged`, `titleChanged`, `added`, `removed`, `notices`).
   - `auto` (default once enabled): return delta when URL origin+path is unchanged and changed lines are `<= 60%` of baseline; automatically fall back to full snapshot on navigation, missing baseline, or large layout replacement (`> 60%` delta).
3. Keep `browser_snapshot` returning full snapshots by default (updating the baseline) so callers always have an explicit resync tool.
4. Track cumulative `charsSaved` / `diffHitRate` in `src/shared/telemetry.js` and display it on `/browser`.

**Acceptance Criteria:**
- Identical post-action snapshots return a compact `"No visible DOM changes"` response (<150 chars).
- Partial modal/toast/form-error updates return only the added/removed lines plus header context.
- Cross-page navigations and >60% page replacements automatically emit a full snapshot.
- Unit tests verify `auto`, `full`, `diff`, unchanged short-circuit, and fallback threshold boundaries.

---

### Phase 2.2: Learn-Once, Replay-Deterministically ("PandaScript" Pattern)

**Problem:** Recurring `browser_run_task` workflows re-pay full LLM inference latency and token costs on every run and can vary between executions.

**Design:**
1. **Structured Trace Capture (`src/local-browser/browser-agent.js`):**
   - Record every successful mutating and extraction step executed during `browser_run_task` into a bounded in-memory trace (`steps[]`: tool name, sanitized args, ARIA role/name + CSS fallback locator, URL pattern, wait condition).
   - Redact sensitive input values in traces (parameterising them as `{{param_name}}` placeholders rather than storing secrets).
2. **Deterministic Export (`src/local-browser/recipe-store.js` & `src/local-browser/state-recipe-tools.js`):**
   - Add export helper to convert a captured trace into either:
     - A parameterised `browser_batch_steps` recipe (`{{param:default}}` syntax consistent with `Local Terminal` / `Local Folder` presets) stored in `~/.local-mcp/browser-recipes/` (automatically covered by `backup-manager.js` and Portable Data Mode).
     - A `Local Automation` YAML DAG workflow (using installed `yaml`, emitting a valid workflow payload via the shared automation schema—no cross-service direct import; expose a shared builder/schema in `src/shared/` if needed).
   - Add optional `self_heal_on_failure: boolean` (default `false`) on recipe replay: when `true`, a failed locator invokes `browser_run_task` scoped strictly to repairing that step and proposes an updated recipe diff (gated by Read-Only Mode and `ApprovalQueue`).
3. **Dashboard & MCP App UI (`src/local-browser/dashboard-view.js`, `src/local-browser/mcp-app/`):**
   - Add **"Export as Recipe"** and **"Export to Automation YAML"** buttons on completed `browser_run_task` runs in `/browser` and the Browser Inspector MCP App panel (mirroring the Audit-to-Macro UX).

**Acceptance Criteria:**
- A multi-step `browser_run_task` run exports to a valid deterministic recipe that replays via `browser_batch_steps` with zero LLM calls.
- Secret/password fields are converted to `{{param}}` placeholders and never persisted in plaintext.
- Exported recipes survive `local-mcp backup` / restore round-trips.

---

---

### Phase 2.3: Token-Efficient Article Extraction & Viewport-Only Snapshots

**Problem:** Full-page accessibility snapshots on long documentation, news, or blog pages frequently exceed 10,000–30,000 characters even when the caller only needs the visible viewport or the main article body.

**Design:**
1. **Viewport-Only Snapshot Mode (`src/local-browser/mcp-transform.js` & `src/local-browser/service.js`):**
   - Add optional `viewport_only?: boolean` (default `false`) to `browser_snapshot` and `browser_inspect_page`.
   - When `viewport_only: true`, filter the accessibility tree to nodes intersecting the current viewport bounding box (plus landmark ancestors for context), typically cutting output to ~1,000–4,000 tokens while preserving monotonic element refs from Phase 1.4.
2. **Main-Article Reader Tool (`browser_read_article`):**
   - Register `browser_read_article` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: true`, strict `zodSchema`, `inputSchema`, `outputSchema`, `TOOL_LAYMAN_DESCRIPTIONS`, `api-docs-catalog.js` entry) in `src/local-browser/service.js`.
   - Reuse existing `linkedom` (`^0.18.15`) to strip chrome (`nav`, `aside`, `footer`, ads, cookie banners, hidden nodes) and extract the primary `<article>` / `<main>` content as clean Markdown (`format: 'markdown'`, default) or plain text (`format: 'text'`), bounded by `max_chars` and wrapped in `wrapUntrustedContent()`.
   - Zero new npm dependencies required.

**Acceptance Criteria:**
- `browser_snapshot({ viewport_only: true })` returns only in-viewport interactive/text elements and reduces token payload on long scrollable pages by `>= 50%`.
- `browser_read_article` returns clean Markdown wrapped in `<untrusted-page-content>` with deterministic `max_chars` truncation and works in Read-Only Mode.
- Unit tests cover `viewport_only` filtering, article extraction on multi-column layouts, and `outputSchema` validation.

## 5. Wave 3 — Concurrency, Tool Context Efficiency & Dual-Tier Headless Routing

### Phase 3.1: Explicit Multi-Agent Browser Session Handles

**Problem:** Parallel subagents or concurrent `Local Automation` DAG branches sharing one implicit active browser tab collide on navigation and form state.

**Design:**
1. Extend `src/local-browser/playwright-manager.js` to manage a registry of named/UUID `BrowserContext` sessions:
   - Default session (`"default"`) preserves 100% backwards compatibility when `session_id` is omitted.
   - Enforce `maxSessions` (default `5`, configurable) and idle TTL eviction (`.unref()` allowed strictly on the background idle-eviction interval, never on awaited per-call timers).
   - Support `isolated: true` (fresh ephemeral context with no shared cookies/storage) vs. `attached: true` (Bridge extension).
2. Add three MCP tools in `src/local-browser/service.js` (with full `annotations`, `zodSchema`, `inputSchema`, `outputSchema`, `TOOL_LAYMAN_DESCRIPTIONS`, and `api-docs-catalog.js` parity):
   - `browser_session_new` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`)
   - `browser_session_list` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`)
   - `browser_session_close` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`, `openWorldHint: false`)
3. Accept optional `session_id?: string` across existing `Local Browser` tools so callers and DAG steps can share or isolate contexts explicitly.
4. Surface active sessions (ID, mode, tab count, last active, Close action) in `/browser` and the Browser Inspector MCP App.

**Acceptance Criteria:**
- Two concurrent callers using distinct `session_id`s navigate and fill forms independently without cross-tab interference.
- Two callers passing the same `session_id` share cookies and tabs predictably.
- Idle sessions are reclaimed cleanly and `browser_session_close` tears down contexts without leaking handles on Windows or Linux.

---

### Phase 3.2: Per-Key Tool Profiles & Opt-In External Headless CDP Tier

**Problem:**
1. Advertising 100+ tools across 9 services bloats client prompt context and lowers tool-selection precision.
2. Simple JS-rendered DOM reads don't always need full Chromium's 500 MB–1 GB RAM footprint.

**Design:**
1. **Unified Per-Key Named Tool Profiles (`src/shared/keyring-store.js`, `src/shared/unified-mcp.js`, `src/shared/client-config-generator.js`):**
   - Delegate the core `KeyringEntry.toolProfile` / `allowedTools` / dashboard UI implementation to `spec/implementation-plan-feature-patterns.md` §3.1 so there is a single unified profile system across both plans.
   - Align on the unified built-in preset catalog: `all`, `readonly`, `code`, `web`, `ops`, `minimal`, `minimal_coding`, `codex_compat`, `auto`, `custom`, **plus** `browser-readonly` and `automation` added as built-in presets for browser and workflow keys.
   - Filter `tools/list` (maintaining lexicographical sort for prompt-cache stability) and enforce the same allowlist on `tools/call` (fail-closed with `403` / policy error including `structuredContent.remediation_hint` and a compact `content[0].text` suffix if a key calls a tool outside its profile).
2. **Opt-In Loopback External CDP Tier (`src/local-browser/playwright-manager.js`):**
   - Allow configuring an optional `headlessCdpEndpoint` (e.g., `ws://127.0.0.1:9222` for a user-installed Lightpanda 1.0 binary) validated as loopback-only (`127.0.0.1` / `::1` / Unix socket).
   - Add optional `engine?: 'default' | 'cdp-headless'` on `browser_session_new` / `browser_extract` so text-only DOM scraping can opt into a lightweight CDP engine while keeping Chrome/Edge + Bridge as the default for authenticated, visual, and anti-bot workflows.
   - Document clearly in `README.md` that external engines are user-installed sidecars (preserving `local-mcp`'s MIT licence).

**Acceptance Criteria:**
- A key bound to `browser-readonly` sees only read-only browser tools in `tools/list` and is rejected with `remediation_hint` if it attempts `browser_click` or `terminal_exec`.
- Loopback validation rejects non-loopback `headlessCdpEndpoint` URLs (preventing SSRF/remote browser hijacking).
- All existing keys without `toolProfile` retain unchanged behaviour.

---

---

### Phase 3.3: Optional `Local Connector` Federation Preset for Ombrine

**Problem:** Ombrine (`ombrine/ombrine`, Apache-2.0) does not speak CDP or support Playwright/extensions, so it does not belong inside `Local Browser`. However, its single ~30 MB pure-Go binary ships a native MCP server (`-mcp` stdio and `127.0.0.1:9233/mcp` Streamable HTTP) with built-in `-strict-egress` isolation, making it a compelling opt-in lightweight reader/scraper sidecar via `Local Connector`.

**Design:**
1. **Preset Definition (`src/local-connector/presets.js`):**
   - Add an opt-in `ombrine` external MCP server preset (disabled by default, user-installed binary—never bundled into `@samliew/local-mcp`):
     - **Mode A — Isolated `stdio` (recommended default):** `command: "ombrine"`, `args: ["-mcp", "-strict-egress", "-mcp-quiet"]` (ephemeral in-memory profile, loopback/private-IP/metadata/WebRTC egress blocked, `eval` and `storage.write` disabled).
     - **Mode B — Attached Streamable HTTP:** `url: "http://127.0.0.1:9233/mcp"` with Bearer token stored via `src/local-connector/credential-store.js` (loopback-only).
2. **Tool-Name Collision Prevention (`src/local-connector/mcp-federation.js`):**
   - Ombrine exposes `browser_navigate`, `browser_snapshot`, `browser_click`, etc., which directly collide with `Local Browser` tool names.
   - Enforce mandatory tool prefixing (e.g. `ombrine_` -> `ombrine_browser_navigate`, `ombrine_browser_read_article`) in the preset so `Local Browser` and federated Ombrine tools coexist cleanly in `tools/list` without shadowing.
3. **Maturity & Security Readiness Gate (`src/local-connector/dashboard-view.js` & `README.md`):**
   - Label the preset **Experimental** in the `/connector` dashboard UI with an explicit note of Ombrine's current constraints (single-process web content without OS sandbox until `tabproc` graduates to default, unsigned desktop binaries, no auto-updater).
   - Promote from Experimental only once Ombrine ships signed releases and default multi-process OS sandboxing.

**Acceptance Criteria:**
- Adding the `ombrine` preset via `Local Connector` registers prefixed tools with zero naming collisions against `Local Browser`.
- Secret Bearer tokens for HTTP mode are redacted by `SettingsStore.getPublic()` and stored in `credential-store.js`.
- Unit tests in `tests/local-connector/` verify preset validation, prefixing, and loopback URL enforcement.

## 6. Verification, Testing & Documentation Sync Checklist

Every wave must pass full verification before merge to `main`:

- [ ] **Canonical unit tests:** Add tests in existing canonical `tests/local-browser/*.test.js`, `tests/local-connector/*.test.js`, and `tests/shared/*.test.js` files (never `*-branches.test.js` or `*-edge.test.js`; use `createTempDir()` and `waitFor()` from `tests/helpers/test-utils.js`).
- [ ] **Hardcoded tool-count & schema assertions:** Grep `tests/` for `tools.length`, `listRegisteredTools`, `directTools.length`, and `output-schemas` whenever adding `browser_read_article` (Wave 2.3) or `browser_session_*` (Wave 3.1) tools.
- [ ] **Invariant checks:** Add pure invariant helpers in `scripts/check-invariants.mjs` (e.g. verifying `untrusted-content` wrapping on browser text outputs and zero cross-service imports) with tests in `tests/shared/check-invariants.test.js`.
- [ ] **Documentation lockstep:** Update `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs` (`llms.txt`) as each wave lands, keeping `AGENTS.md` under its `5,120 B` doc budget (place structural details in `spec/architecture.md` with a 1-line link if needed), and rebuild MCP App HTML bundles (`npm run build`) when modifying `src/local-browser/mcp-app/`.
- [ ] **Full CI gate:** Run `npm run ci` (`build:check`, `check:invariants`, `eslint .`, `prettier --check .`, `typecheck`, `test:coverage:ci` at `>=80/80/80`) and confirm 4/4 green GitHub Actions matrix jobs (`ubuntu-latest` + `windows-latest` on Node 22 & 24).
