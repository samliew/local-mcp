# Implementation Plan: Local Connector Dashboard Tabbed-Modal Refactor & UX Architecture

## Overview

Refactor the `/connector` loopback dashboard (`src/local-connector/dashboard-view.js`) so that adding advanced features (GCP Service Account JWT, `allowedOrigins`, HTTP GET caching, circuit breakers, `Idempotency-Key`, persistent inbound webhooks, shared credential profiles, and streaming file bridge) never clutters the primary dashboard page or bloats modal height.

The refactor preserves `local-connector`'s existing `renderFormModalHtml()` dialog pattern while introducing:

1. **Summary-only main `/connector` page** — compact, scannable status tables and action triggers (Connections, Credential Profiles, Inbound Webhooks, External MCP Servers) with zero inline multi-field edit forms.
2. **Tabbed Connection Editor modal (`#conn-editor-modal`)** — progressive disclosure across 4 focused tabs (`General`, `Auth`, `Reliability`, `Access & Webhooks`) so simple connections only require the first tab while power-user settings remain cleanly organized.
3. **Dedicated workflow modals** — separate, single-purpose modals for Credentials (`#conn-secrets-modal`), Saved Actions (`#conn-actions-modal`), Shared Credential Profiles (`#conn-credentials-modal`), and a **Request Playground & Policy Dry-Run** (`#conn-playground-modal`) with one-click `"Save as Action"`.

This plan requires **zero new runtime dependencies** and reuses shared styles/helpers in `src/shared/css/common.scss` and `src/shared/service-dashboard-helpers.js`.

---

## Non-Goals

- Rewriting the dashboard with a frontend SPA framework (keep native SSR HTML + lightweight vanilla JS consistent with all other `local-mcp` service views).
- Changing backend persistence schemas beyond adding the read-only Policy Dry-Run / Playground preview endpoints (domain feature schemas live in their respective plans).
- Breaking any existing `data-action`, `data-conn-id`, or `#conn-*` DOM IDs depended on by existing unit/integration tests without updating those tests in lockstep.

---

## Design Decisions

| Area | Decision | Rationale |
| --- | --- | --- |
| Primary page layout | Compact summary tables + concise status pills (Health, Auth, Circuit State, Cache) | Keeps `/connector` readable at `1440px` and `390px` regardless of how many advanced connection options exist |
| Editor organization | 4-tab layout inside `#conn-editor-modal` (`role="tablist"` / `role="tab"` / `role="tabpanel"`) | Keeps basic connection creation to ~5 visible fields while accommodating OAuth2/JWT, caching, circuit breaker, `allowedOrigins`, and inbound webhooks without vertical scrolling fatigue |
| Validation across tabs | Client-side validation auto-switches to the tab containing the first invalid field and focuses it | Prevents hidden validation errors when a user clicks Save while on a different tab |
| Shared CSS primitives | Add reusable `.lmcp-modal-tabs`, `.lmcp-tab-btn`, `.lmcp-tab-panel` classes to `src/shared/css/common.scss` | Reusable across other service dashboards (`local-db`, `local-automation`, `local-ssh`) and built via `npm run build` |
| Playground safety | Request Playground executes through `ConnectorHttpClient` + `policy.decide()` with full secret scrubbing and Read-Only enforcement; Policy Dry-Run makes zero network calls | Lets operators debug `pathAllowlist`, `allowedOrigins`, and auth without bypassing any guardrail |
| Dashboard parity | Preserve `title: 'Local Connector'`, `#sec-overview` with `globalReadOnly: s.readOnlyMode`, `sec-details`/`section-summary`, `.toggle-list`/`.switch`, `aria-label` on every `<table>`, and `renderTelemetrySection()` | Satisfies `AGENTS.md` and `scripts/check-invariants.mjs` |

---

## Implementation Steps

### Step 1: Shared Modal Tab Primitives (`src/shared/css/common.scss` & `src/shared/service-dashboard-helpers.js`)

- Add accessible, responsive modal tab styling to `src/shared/css/common.scss`:
  - `.lmcp-modal-tabs` (horizontal scrollable tab bar on mobile `390px` with zero page horizontal overflow, bottom border separator).
  - `.lmcp-tab-btn` (clear active indicator, focus-visible ring, minimum `36px` touch target height, badge slot for error/active count indicators).
  - `.lmcp-tab-panel` / `.lmcp-tab-panel[hidden]`.
- Add a lightweight SSR helper `renderModalTabsHtml({ groupId, tabs })` in `src/shared/service-dashboard-helpers.js` (or alongside `renderFormModalHtml()`) that emits WAI-ARIA compliant markup:
  - `role="tablist"` with `aria-label`.
  - `role="tab"`, `aria-selected`, `aria-controls`, `tabindex` (`0` for active, `-1` for inactive).
  - `role="tabpanel"`, `aria-labelledby`, `hidden` on inactive panels.
- Run `npm run build` to regenerate compiled CSS/JS assets verified by `npm run build:check`.

### Step 2: Summary-Only Main `/connector` Page (`src/local-connector/dashboard-view.js`)

Keep the main page strictly scannable:

- **`#sec-overview`:** Keep Security Posture card first (`globalReadOnly: s.readOnlyMode`), connection counts (total/enabled/healthy/failing/open circuits), and quick-action toolbar (`+ Add Connection`, `Built-in Presets`, `Request Playground`, `Credential Profiles`).
- **`#sec-connector-connections`:** Compact table (`aria-label="Configured API and webhook connections"`) showing:
  - Name & ID + Kind badge (`REST`, `GraphQL`, `Webhook`, `MCP`)
  - Target (`baseUrl` or masked webhook URL + `+N origins` chip when `allowedOrigins` is non-empty)
  - Auth & Status pill (`OAuth Connected`, `JWT Key Stored`, `Shared: <profile>`, `API Key`, `None`)
  - Health & Reliability pill (`Healthy`, `HTTP 401`, `Circuit Open` + quick Reset icon, `Cache On`)
  - Compact icon/button actions (`Test`, `Playground`, `Edit`, `Secrets`, `Actions`, `Connect`/`Disconnect` only for `authorization_code`, `Toggle`, `Delete`).
- **`#sec-connector-credentials` (collapsed by default when empty):** Summary table of Shared Credential Profiles (`aria-label="Shared credential profiles"`) with referencing connection count badge and `Edit` / `Secrets` / `Delete` actions (populated when Phase 3 Item 1 ships; clean empty state with `+ Add Profile` button).
- **`#sec-connector-webhooks` (collapsed by default when empty):** Summary table of recent Inbound Webhook Events (`aria-label="Inbound webhook events"`) with status pills (`pending`, `dispatched`, `failed`, `dead_letter`, `acked`), source connection, event type, timestamp, and `Ack` / `Replay` actions.
- Keep `#sec-connector-mcp`, `#sec-connector-settings`, tool toggles (`renderToolTogglesHtml()` covering 100% of registered tool categories), and `renderTelemetrySection()` intact.

### Step 3: Tabbed Connection Editor Modal (`#conn-editor-modal` in `src/local-connector/dashboard-view.js`)

Refactor `#conn-editor-modal` body into 4 tabs using `renderModalTabsHtml()`:

1. **Tab 1 — General (`conn-tab-general`):**
   - Preset picker, Connection ID (locked on edit), Display Name, Kind (`rest`, `graphql`, `webhook`, `mcp-stdio`, `mcp-http`), Base URL (or MCP command/args/cwd when `mcp-stdio`), Webhook Template Format (when `webhook`), Enabled & Read-Only switches (`.toggle-list` / `.switch`), Approval Policy (`off` / `writes` / `always`), Remote MCP Opt-In switch.
2. **Tab 2 — Auth (`conn-tab-auth`):**
   - Credential Source selector (`Inline Credentials` vs. `Shared Credential Profile` dropdown when profiles exist, plus `"Extract to Shared Credential"` button on existing inline connections).
   - Conditional auth fields by `auth.type`:
     - `apiKey`: location (`header`/`query`), name, prefix.
     - `oauth2`: Grant Type (`authorization_code`, `client_credentials`, `jwt_bearer`), conditionally hiding irrelevant fields (e.g. hide Redirect URI, `authorizeUrl`, `clientId`, `tokenAuthMethod` for `jwt_bearer`; show Service Account JSON upload/paste + `Key stored` badge + Subject + Scope preset chips).
     - `bearer` / `basic` / `none`: clear hint pointing to the Secrets modal for credential entry.
   - Note: Never post secrets to `/api/connector/connections`; if Service Account JSON is provided in the Auth tab, save non-secret config to `/api/connector/connections` first and then post the key to `/api/connector/secrets`.
3. **Tab 3 — Reliability (`conn-tab-reliability`):**
   - Rate Limit (`rateLimitPerMin`, `1..600`).
   - HTTP GET Cache toggle (`.switch`), TTL (ms), Max Entries, Respect `Cache-Control` toggle, and `"Clear Cache"` button (on edit).
   - Circuit Breaker failure threshold, open duration (ms), live state indicator, and `"Reset Circuit"` button (on edit).
   - `Idempotency-Key` auto-header toggle and custom header name input.
4. **Tab 4 — Access & Webhooks (`conn-tab-access`):**
   - Path Allowlist textarea (one method/glob pattern per line).
   - Allowed Origins textarea (one `https://origin` or `https://*.googleapis.com` pattern per line).
   - Default Headers editor (key/value rows or newline `Header: Value`, validating forbidden headers client- and server-side).
   - Inbound Webhook receiver config (read-only copyable webhook URL `POST <publicBaseUrl>/connector/hook/<id>`, signature verification scheme selector, public key / replay window fields when applicable).
   - MCP Federation tool filters (`allowedTools`, `blockedTools`, `maxTools`, `timeoutMs`) shown only when `kind` is `mcp-stdio` or `mcp-http`.

**Tab UX & Keyboard Behavior:**
- ArrowLeft / ArrowRight / Home / End keyboard navigation across tabs (WAI-ARIA Tabs pattern).
- Clicking `Save Connection` validates all tabs; if a field in an inactive tab fails validation, automatically activate that tab, display the inline modal error banner (`#conn-editor-error`), show an error dot on the failing tab button, and focus the offending input.
- Reset to Tab 1 (`General`) whenever opening the modal for a new or edited connection.

### Step 4: Dedicated Secondary Modals (`#conn-playground-modal` & `#conn-credentials-modal`)

1. **Request Playground & Policy Dry-Run Modal (`#conn-playground-modal`):**
   - Connection selector (pre-selected when launched from a row's Playground button), HTTP Method, Path / allowed-origin URL, Query params JSON, Request Headers JSON, Body JSON/text, optional `select` projection paths, and `bypassCache` toggle.
   - Two action buttons:
     - **Dry-Run Policy** (`POST /api/connector/policy/dry-run`): makes **zero outbound network requests**; runs `policy.decide()` + `resolveConnectionUrl()` + rate-limit/circuit-state inspection and displays `{ allowed, needsApproval, isWrite, allowlisted, resolvedUrl, circuitState, reason }`.
     - **Send Test Request** (`POST /api/connector/playground`): executes via `ConnectorHttpClient.executeRequest()` (enforcing Read-Only mode, policy, origin lock, SSRF guard, and secret scrubbing; writes blocked when global/service/connection Read-Only is active) and renders status badge, duration, cache status (`HIT`/`MISS`/`REVALIDATED`), scrubbed response headers, and formatted JSON/text body.
   - **"Save as Action" button:** pre-fills `#conn-actions-modal` with the current connection, method, path, and headers so working requests become reusable Saved Actions in one click.
2. **Credential Profile Modal (`#conn-credentials-modal`) & Secrets Modal (`#conn-secrets-modal`):**
   - Keep `#conn-secrets-modal` dynamically scoped to the selected connection's `auth.type` and `grant` (showing only relevant secret inputs instead of all 6 fields at once, e.g. only Service Account JSON for `jwt_bearer`, only Webhook URL/Secret for `webhook`, only API Key for `apiKey`).
   - Provide `#conn-credentials-modal` for creating/editing shared credential profiles (non-secret metadata + `allowedTokenOrigins`) with a separate secret-update flow via `/api/connector/credentials/secrets`.

### Step 5: Dashboard Backend Routes (`src/shared/dashboard-routes/connector-routes.js` & `src/shared/orchestrator.js`)

- Add `POST /api/connector/policy/dry-run` → `controller.connectorPolicyDryRun(payload)`:
  - Validates `connectionId`, `method`, `path`, optional `body`/`contentType`.
  - Runs `policy.decide()` and `resolveConnectionUrl()` without making any network call or consuming rate-limit tokens.
  - Returns `{ ok: true, allowed, needsApproval, isWrite, allowlisted, normalizedPath, resolvedUrl, reason, circuitState }`.
- Add `POST /api/connector/playground` → `controller.connectorPlayground(payload)`:
  - Requires same-machine / trusted local dashboard request (enforced by dashboard route middleware).
  - Enforces `policy.decide()` (respecting global, service, and connection Read-Only modes — never bypasses Read-Only) and `ConnectorHttpClient.executeRequest()` with full secret scrubbing.
  - Records audit entry with `sanitizeConnectorArgsForAudit()`.
- Ensure all error responses use `formatSafeErrorMessage(err)` and never echo secrets.

### Step 6: Automated Tests (`tests/local-connector/` & `tests/shared/`)

- **SSR & Contract Tests (`tests/local-connector/dashboard-view.test.js`):**
  - Verify `#conn-editor-modal` renders all 4 tabs with matching `aria-controls` / `aria-labelledby`, `role="tablist"`, `role="tab"`, `role="tabpanel"`.
  - Verify `#conn-playground-modal` and `#conn-secrets-modal` render with proper labels, ARIA attributes, and zero raw `<input type="checkbox">` (uses shared `.switch`).
  - Verify all `<table>` elements have `aria-label` or `<caption>`.
  - Verify inline script syntax check passes (`new Function(...)`) and escapes all user-controlled values via `escapeHtml` / `window.escapeHtml`.
- **Route & Controller Tests (`tests/shared/dashboard-routes.test.js` / `tests/local-connector/`):**
  - `POST /api/connector/policy/dry-run` returns accurate allow/deny/needsApproval/resolvedUrl results with zero outbound `fetchFn` calls.
  - `POST /api/connector/playground` enforces Read-Only mode on writes, scrubs secrets from response body/headers, and rejects disallowed origins.

---

## Post-Implementation Validation Specification

Every item below must pass before committing and pushing.

### 1. Static, Build, Invariant & Coverage Gates

```bash
npm run build
npm run build:check
npm run check:invariants
npm run lint
npm run format:check
npm run typecheck
npm run test:coverage:ci
```

- **Build parity:** Confirm compiled CSS/JS bundles are freshly built and `npm run build:check` exits `0`.
- **Invariants:** Confirm `check-invariants.mjs` passes all dashboard parity rules (title `'Local Connector'`, `#sec-overview` with `globalReadOnly`, `sec-details`/`section-summary`, accessible tables, 100% tool toggle group coverage, no cross-service imports).
- **Coverage:** Maintain `>= 76%` lines, branches, and functions (leaving headroom above the `75%` CI gate).

### 2. Headless Playwright Visual, Responsive & Interaction Validation

Run a headless Playwright script against a live local `local-mcp` dashboard (`http://127.0.0.1:8933/connector`) at **both `1440x900` (desktop) and `390x844` (mobile)** viewports and assert every check programmatically:

| Check | Desktop (`1440x900`) | Mobile (`390x844`) | Pass Criteria |
| --- | --- | --- | --- |
| Main `/connector` page layout | Capture screenshot | Capture screenshot | `document.documentElement.scrollWidth <= window.innerWidth` (0px horizontal overflow); 0 console errors; 0 uncaught page errors |
| `#conn-editor-modal` Tab 1–4 switching | Click & keyboard (`ArrowRight`/`ArrowLeft`) through all 4 tabs | Scroll/tap all 4 tabs | Only 1 `tabpanel` visible at a time; `aria-selected="true"` matches active tab; modal stays within viewport height without body overflow |
| Cross-tab validation focus | Enter invalid URL on Tab 1, switch to Tab 3, click Save | Same | Modal auto-switches back to Tab 1, displays `#conn-editor-error`, and focuses the invalid input |
| Conditional auth fields | Toggle `none` → `apiKey` → `oauth2` (`authorization_code` vs `client_credentials` vs `jwt_bearer`) | Same | Only relevant fields are visible for each mode; no orphaned labels or empty rows |
| `#conn-secrets-modal` scoping | Open Secrets for an `apiKey` connection vs `oauth2` vs `webhook` connection | Same | Only relevant credential fields shown; fields clear after save; stored secrets never rendered in DOM |
| `#conn-playground-modal` | Run Policy Dry-Run (`GET /users/@me` and `POST /blocked`) + click `"Save as Action"` | Same | Dry-run badge renders accurately with 0 network calls; `"Save as Action"` pre-populates `#conn-actions-modal` |
| Modal Escape & Focus Trap | Press `Escape` on each open modal | Same | Modal closes cleanly and restores focus to trigger button |

### 3. Security & Secret-Boundary Validation Checklist

- [ ] Saving `#conn-editor-modal` never includes `secrets` or `privateKey` in the `POST /api/connector/connections` network payload (verified in Playwright network trace).
- [ ] `POST /api/connector/policy/dry-run` performs zero outbound HTTP requests and does not mutate rate-limit buckets or connection health.
- [ ] `POST /api/connector/playground` blocks write methods when Global Read-Only, Service Read-Only, or Connection Read-Only is enabled, and scrubs all connection secrets from returned headers and body.
- [ ] All rendered connection names, URLs, headers, and error messages are HTML-escaped (test with a connection named `<img src=x onerror=alert(1)>` and assert zero script execution / escaped text).

### 4. Remote CI Matrix Verification

After pushing to `origin main`, poll GitHub Actions until all **4 CI matrix jobs** (`ubuntu-latest` + `windows-latest` × Node `22` + Node `24`) complete green.
