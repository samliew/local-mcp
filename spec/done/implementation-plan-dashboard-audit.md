# Dashboard UI/UX, Security, Reliability & Test Suite Audit — Implementation Plan

> **Status**: Planned (Ready for execution)
> **Date**: 2026-12-27
> **Scope**: All valid **Critical**, **High**, and **Medium** findings across all 11 rendered dashboard views (`/`, `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/ssh`, `/db`, `/automation`, `/hub`), the OAuth consent page (`/oauth/authorize`), shared shell/server/routes/helpers (`src/shared/`), all 10 Antigravity MCP App panels (`src/*/mcp-app/`), `src/shared/css/common.scss`, and dashboard tests (`tests/`).
> **Excluded**: Low-priority polish items are deferred as optional follow-ups in `spec/task.md` once Waves 1–6 land.

---

## 1. Execution Summary & Wave Overview

Each wave lands as **one verified 5-digit-prefixed commit** pushed to `origin/main`, passing `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` (and `npm run build` whenever `common.scss` or `mcp-app/` changes) before starting the next wave.

| Wave | Focus | Severity Mix | Primary Targets |
| --- | --- | --- | --- |
| **Wave 1** | Critical Security, LAN Auth Boundaries & Secret Hygiene | 3 Critical, 14 High, 5 Medium | `dashboard-server.js`, `dashboard-routes/*.js`, `oauth-server.js`, `settings-store.js`, `backup-manager.js`, `dashboard-shell.js`, `dashboard-hub.js`, `shared-dashboard-view.js`, `dashboard-ui.js`, `local-{automation,connector,db,download,desktop,ssh}` |
| **Wave 2** | High-Impact Functional Bugs, MCP App `isError` & Fetch Timeouts | 7 High, 6 Medium | `mcp-app-shell.js`, `mcp-app-base.css`, `src/*/mcp-app/app.js`, `browser-proxy.js`, `local-ssh/service.js`, `dashboard-server.js`, `dashboard-shell.js`, `service-dashboard-helpers.js`, `dashboard-hub.js`, `dashboard-command-palette.js` |
| **Wave 3** | SSE Connectivity, Reconnect Sync & Route Hardening | 4 High, 7 Medium | `dashboard-shell.js`, `dashboard-ui.js`, `service-dashboard-helpers.js`, `shared-dashboard-view.js`, `local-terminal/dashboard-view.js`, `dashboard-hub.js`, `dashboard-routes/*.js`, `dashboard-server.js`, `oauth-server.js` |
| **Wave 4** | Toggle/Switch Reliability, Shared Helpers & Performance | 9 High, 10 Medium | `service-dashboard-helpers.js`, `dashboard-ui.js`, `shared-dashboard-view.js`, `dashboard-hub.js`, `dashboard-playground.js`, `diff-view.js`, `local-{folder,terminal,desktop,download,ssh,automation}` |
| **Wave 5** | Accessibility, Mobile Reflow & Shared UI Consolidation | 6 High, 10 Medium | `common.scss`, `oauth-server.js`, `dashboard-shell.js`, `dashboard-ui.js`, `shared-dashboard-view.js`, `service-dashboard-helpers.js`, `dashboard-icons.js`, `local-*/dashboard-view.js`, `src/*/mcp-app/` |
| **Wave 6** | Test Suite Overhaul, Parity Invariants & Automated Visual/A11y Gate | 3 High, 8 Medium | `scripts/check-invariants.mjs`, `tests/helpers/dom-harness.js`, `tests/shared/*`, `tests/local-*`, `package.json` |

---

## 2. Cross-Wave Safeguards & Constraints

1. **Native-first & no new runtime dependencies**: Keep all fixes in Node.js 22+ ESM and browser platform APIs (`AbortController` / `AbortSignal.timeout`, `<dialog>`, `role="switch"`, `text-wrap`). For `test:visual`, invoke Playwright as an opt-in dev/CI script without bloating runtime dependencies.
2. **No silent bypasses**: Never loosen CSP, `isSameMachineRequest()`, `redactLanStatusPayload()`, or `check-invariants.mjs`. Update test fixtures in the same wave whenever a fail-closed check tightens behavior.
3. **Trust boundary terminology**: Distinguish `sameMachine` (`_isTrustedLocalRequest(req)` — strict loopback or explicitly allowlisted LAN peer) from strict loopback (`isSameMachineRequest(req)` — same host loopback only). Never conflate `canRunMaintenance(req)` with strict loopback.
4. **Bundle sync**: Run `npm run build` in any wave modifying `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, or any `src/*/mcp-app/app.js` / `template.html`.
5. **Idiomorph safety**: Preserve open `<dialog open>` / `<details>` states (keyed by `data-section-id`, not DOM index), check `curEl.closest('dialog[open]')` in addition to `curEl.querySelector('dialog[open]')`, and add `data-idiomorph-ignore` to live log/shares panes.
6. **Coverage headroom**: Maintain >=75% lines / branches / functions across Node 22 & 24 (`npm run test:coverage:ci`) with margin.
7. **Commit discipline**: One commit per wave using `node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`. Poll GitHub Actions until all 4 matrix jobs (`ubuntu-latest` / `windows-latest`, Node 22 / 24) pass after pushing.

---

## 3. Detailed Wave Plan

### Wave 1 — Critical Security, LAN Auth Boundaries & Secret Hygiene

**Goal**: Close all critical LAN secret leaks, remove spoofed/overbroad `isLoopback` and maintenance grants, harden OAuth and backup secret handling, prevent ReDoS, and eliminate client-side secret exposure and injection vectors.

1. **Redact every status/state/SSR/approvals/log response for LAN callers**
   - Files: `src/shared/dashboard-server.js:1478, 1701-1750, 1967, 1983-1992, 2417-2448, 2748, 3703`, `src/shared/dashboard-routes/{connector,db,ssh,automation,download}-routes.js`, `src/shared/settings-store.js:3072`
   - Add `this._redactForRequest(req, payload)` returning `payload` when `this._isTrustedLocalRequest(req)` (`sameMachine` — loopback or explicit LAN allowlist) is true and `redactLanStatusPayload(payload)` otherwise.
   - Apply it to `POST /api/agent/probe` (`:1990`), `POST /api/settings` (`:2432`), `GET /api/approvals` `pending` items (`:2440`), `GET /browser` (`:1478`), `GET /hub` (`:1701-1750`), and `GET /api/update/log` (`:3703`).
   - Pass `redactForRequest` on `DomainRouteContext` and apply it to `GET /api/{connector,db,ssh,automation}/state` and `GET /api/download/{status,logs}` (preventing raw Master Keyring bearer token, pending approvals, and args payload leaks to unallowlisted LAN callers).
   - In `src/shared/settings-store.js:3072`, strip legacy `services.ssh.hosts[i].secrets` inside `getPublic()`.
2. **Eliminate hardcoded `isLoopback: true`, overbroad `_isMaintenanceAuthorized` bypasses, and `canRunMaintenance` UI gaps**
   - Files: `src/shared/dashboard-server.js:910-930, 1259-1264, 1498-1635, 2187-2333, 2844-2849, 3269-3534, 3542, 3559, 3645-3651`, `src/shared/dashboard-routes/download-routes.js:82, 115`
   - Remove `POST /api/desktop/remote/launch` from `isLanMaintenancePostPath()` (`dashboard-server.js:925`) and require `_isTrustedLocalRequest(req)` (or strict loopback `isSameMachineRequest(req)`) at `:3518-3534`.
   - Replace hardcoded `isLoopback: true` at `dashboard-server.js:2845, 3646` with strict loopback `isSameMachineRequest(req)`.
   - Replace `canRunMaintenance(req)` passed as `isLoopback` in `download-routes.js:82, 115` and `dashboard-server.js:3542, 3559` with strict loopback `isSameMachineRequest(req)`.
   - Require `_isTrustedLocalRequest(req)` (loopback or explicit LAN allowlist) for destructive maintenance routes (`/api/update/apply`, `/api/update/nightly`, `/api/maintenance/install`, `/api/download/install`, `/api/desktop/remote/{launch,install-agent,uninstall-agent}`, `/api/self-repair` with `forceKillPortConflict`, `/api/agent/test`, `/api/update/log`) and sensitive reads (`/api/screenshots/:id`, `/api/folder/snapshots`, `/api/folder/snapshots/diff`, `/api/audit`, `/api/audit/export`, `/api/desktop/remote/{shares,logs,devices}`, `/api/browser/{profiles,storage-states}`).
   - Pass `isSameMachine: sameMachine` (`_isTrustedLocalRequest(req)`) into `/connector` (`:1585`), `/browser` (`:1498`), `/ssh` (`:1600`), `/db` (`:1614`), and `/automation` (`:1628`).
   - In `src/local-connector/dashboard-view.js:110`, disable/hide loopback-only OAuth `Connect` button when `isSameMachine === false` (since `/connector/oauth/start` requires strict loopback and returns 403).
   - Enforce `canRunMaintenance` / `data-loopback-locked="true"` in the Global Update Banner (`src/shared/dashboard-shell.js:1438-1495`), Hub update toggles and maintenance buttons (`src/shared/dashboard-hub.js:185, 398, 403, 755, 822-823`), and `src/shared/shared-dashboard-view.js:189-191`. Track `canRunMaintenance` in `dashboard-hub.js` client JS so `refreshMaintenanceStatus()` never re-enables disabled buttons, and only restore `origLabel`/`disabled` on error paths when `renderMaintenanceStatus()` did not run.
3. **Harden `redactLanStatusPayload()`, OAuth server endpoints & `extractBackupSecrets()`**
   - `src/shared/dashboard-server.js:792-831`: Replace unguarded `structuredClone(value)` with a safe recursive clone/scrub helper that never throws `DataCloneError`. Broaden key matching to a case-insensitive regex covering `secret`, `activeSecret`, `token`, `accessToken`, `refreshToken`, `authToken`, `sessionToken`, `apiKey`, `api_key`, `password`, `passwd`, `passphrase`, `privateKey`, `clientSecret`, `webhookSecret`, `cloudflareToken`, `cookie`, `cookies`, `authorization`, `secretKey`, `dsn`, `connectionString`, `approvalGrants`, `authCode`, `statusSecret`, `csrfToken`, and `codeChallenge`. Add `openapi\.json` to the tokenized URL path regex (`/\/(?:t|mcp|sse|messages|openapi\.json)\//i`). Scrub path-embedded webhook secrets (Discord `/api/webhooks/<id>/<token>`, Slack `/services/...`, Telegram `/bot<TOKEN>/...`, private ntfy topics).
   - `src/shared/oauth-server.js:374-386, 765-788`: Project a safe public shape from `OAuthServer.listPendingAuthorizations()` stripping `statusSecret`, `csrfToken`, `authCode`, and `codeChallenge`.
   - `src/shared/oauth-server.js:1083-1088`: Add `revocationEpochAtStart` guard to the OAuth `authorization_code` grant exchange matching `refresh_token`.
   - `src/shared/oauth-server.js:1354, 1371, 1382`: Harden the `/oauth/authorize` consent page — add CSP directives `base-uri 'none'; form-action 'self'; object-src 'none'`, add `autocomplete="off"` on `master_token` (`:1371`), fix mobile overflow (`box-sizing: border-box` + padding, cross-referenced in Wave 5), raise button contrast from `4.11:1` (`#0284c7` -> `#0369a1` at `:1354`, cross-referenced in Wave 5), and add `AbortSignal.timeout` + `pagehide` cleanup for the poll timer (`:1382`, cross-referenced in Wave 3).
   - `src/shared/backup-manager.js:285-292`: Fix `extractBackupSecrets()` to read the real key paths `settings.tunnelSecrets?.cloudflareToken` and `settings.playwrightExtensionToken` instead of nonexistent `settings.cloudflareToken` and `settings.services?.browser?.extensionToken` (retaining legacy fallbacks only if needed).
4. **Fix client injection, secret aliasing, secret bleed, ReDoS, and cleartext exposures**
   - `src/shared/dashboard-shell.js:2163-2164`: Fix ReDoS in `CODE_TOKEN_RE` (eliminate nested/overlapping backtracking quantifiers in quoted-string branches).
   - `src/local-ssh/dashboard-view.js:292, 497-510, 644-679`: Clear plaintext secret inputs (`ssh-secret-password`, `ssh-secret-privatekey`, `ssh-secret-passphrase`) and reset clear-checkboxes on `#ssh-secret-modal` `close` (Cancel/Escape), not only after save.
   - `src/local-automation/dashboard-view.js:690-715, 844-859`: Quote all scalars in `formatDraftMacroYaml()` with `JSON.stringify()` (or safe YAML serializer) and enforce the `allowedServices` allowlist inside client `wf-from-audit`.
   - `src/local-connector/dashboard-view.js:166-201, 1140-1158`: Stop writing `conn-secret-password` into both `secrets.password` and `secrets.clientSecret` (split inputs or branch on `auth.type`). Clear all secret inputs including `conn-secret-username` and `conn-secret-id` on save, reset, and modal `close`. Clear `conn-action-*` fields in `populateConnectionForm(null)`.
   - `src/local-db/dashboard-view.js:210-218, 771-775`: Clear `#db-secret-password` and `#db-secret-dsn` in `focusSecretEditor()`, clear `#db-secret-id` on save, and clear password/DSN inputs on `db-secrets-modal` and `db-editor-modal` `close` events.
   - `src/shared/shared-dashboard-view.js:836-838, 910-916, 1336, 1630-1641, 1741-1747, 1922-1926`: Pass `inputType: 'password'` in `export-encrypted-backup`; add a Dismiss button + 60s auto-clear timer for `#new-key-reveal` (and stop re-injecting after dismiss/expiry); clear `#new-webhook-secret` after successful save; clear `#encrypted-backup-inspect-out` on `#shared-backup-modal` `close`.
   - `src/local-download/dashboard-view.js:194`: Replace pass-through `esc` fallback with full HTML escaping (`&`, `<`, `>`, `"`, `'`).
   - `src/local-desktop/dashboard-view.js:1182-1186`: Parse `data.url` with `new URL()` and reject any protocol other than `http:` or `https:` before assigning `win.location.href` or calling `window.open()`.
   - `src/shared/dashboard-ui.js:710-721`: Clear `#btn-copy-browser-openapi`'s `data-copy-text` when `#browser-openapi-url-row` is hidden.
   - `src/shared/service-dashboard-helpers.js:726-728, 1735, 1750`: Align SSR/client `maskUrl` (include `openapi.json`) and remove the trailing `$` anchor from the QR token-detection regex (or inspect `new URL(url).pathname`).
5. **Server route defense-in-depth**
   - File: `src/shared/dashboard-server.js:1310-1312, 1649-1656, 2592, 2609-2638`
   - Add server-side `authorizeUrl` scheme + CRLF header check before emitting `302` in `/connector/oauth/start` (defense-in-depth alongside `src/local-connector/oauth.js:122-128`, which already validates `https:` or loopback `http:`).
   - Bound `body.port` in `/api/browser/launch-cdp` to `1..65535` (or `1024..65535` if non-privileged).
   - Exempt bodyless `DELETE` routes (e.g. `DELETE /api/browser/profiles/:name` at `:2609`, noting `POST /api/browser/profiles/delete` at `:2592` continues to require JSON) from the JSON `Content-Type` requirement while preserving `Origin` and `Sec-Fetch-Site` checks.

**Verification**:
- Add focused unit tests for `_redactForRequest` (confirming `POST /api/settings`, `POST /api/agent/probe`, `GET /api/approvals`, `GET /api/{connector,db,ssh,automation}/state`, `GET /api/download/{status,logs}`, `GET /browser`, `GET /hub`, and `GET /api/update/log` return zero secrets for non-allowlisted LAN IPs), `redactLanStatusPayload` with nested/OAuth/webhook/non-cloneable values, `OAuthServer.listPendingAuthorizations()` public projection, `authorization_code` `revocationEpochAtStart`, `extractBackupSecrets()` key paths, `settingsStore.getPublic()` SSH secret stripping, `CODE_TOKEN_RE` linear-time matching, `formatDraftMacroYaml` injection payloads, and strict loopback vs `_isTrustedLocalRequest` gating on `/api/desktop/remote/launch` and privileged routes.
- Run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`.

---

### Wave 2 — High-Impact Functional Bugs, MCP App `isError` & Fetch Timeouts

**Goal**: Stop silent failures and permanent deadlocks across MCP App panels and dashboard views, fix broken server/client payload contracts, eliminate crashes and wrong titles/icons, and align body/file-size caps for legitimate backup/import payloads.

1. **MCP App `isError: true` handling, unhandled rejections, read-only auth parity & dark-mode contrast**
   - `src/shared/mcp-app-shell.js:267-270`: In `callTool()`, check `if (res?.isError)`, extract `structuredContent.error` / `.reason` or text content, and throw `new Error(msg)`.
   - `src/local-browser/mcp-app/app.js:273, 363, 403, 491`: Check `res?.isError` and handle errors without clearing UI state or showing false success.
   - Wrap all unhandled async event handlers in `try/catch` with error toasts: `src/shared/mcp-app/app.js:322, 347`, `src/local-desktop/mcp-app/app.js:168`, `src/local-download/mcp-app/app.js:106, 124, 142`. Add `.catch()` on `connectApp()` in `src/local-ssh/mcp-app/app.js:108-114` (and `connector`, `db`, `automation` where errors are swallowed) to set `OFFLINE` badge + toast. Call `refreshState()` in `src/local-connector/mcp-app/app.js:311-314` after connect.
   - `src/local-browser/browser-proxy.js:2878-2888` & `src/local-ssh/service.js:133-152`: Include `toolProfile` (and `callerReadOnly` for browser) in `*_app_get_state` payloads so read-only callers do not see enabled mutation controls or miss the warning banner.
   - `src/shared/mcp-app-base.css:4-14, 76-87, 119-131, 156-161, 223-232, 270-283`: Define dark-mode overrides for `--color-background-inverse`, `--color-text-inverse`, and success/warning/danger variables under both `@media (prefers-color-scheme: dark)` and `:root[data-theme='dark']` (with explicit light defaults under `:root[data-theme='light']`).
2. **Add `AbortController` / timeouts & non-JSON error handling to all dashboard fetches**
   - `src/shared/dashboard-shell.js:389-403`: Add optional `timeoutMs` (default `30_000`) via `AbortSignal.timeout()` / `AbortController` in `window.lmcpPostJson()`. Inspect `content-type` before `res.json()` and include a trimmed text snippet on non-JSON error bodies (`502`/`503` HTML).
   - `src/shared/service-dashboard-helpers.js:1888-2045`: Add `AbortController` timeout (`15_000` ms) to `refreshView()`; merge queued `onlySectionIds` in a `Set` (`null` for full refresh); defer `auditEntries` update when a section is skipped due to open dialog; check `curEl.closest('dialog[open]')` alongside `curEl.querySelector('dialog[open]')`; surface non-OK responses and `catch` errors via a debounced error toast or stale-state indicator instead of failing silently (`:1897, :2036-2038`).
   - Add timeouts and `.json().catch(() => null)` / `res.ok` checks to standalone fetches in:
     - `src/shared/shared-dashboard-view.js:830-936, 1598-1617, 2420-2452` (`refreshSharedView`, `restart-daemon`, `loadTelemetry`, plus monotonic `seq` guards)
     - `src/local-desktop/dashboard-view.js:138-230` (`loadingShares` / `loadingDevices` reset in `finally`)
     - `src/local-folder/dashboard-view.js:802-804, 841-843` (`view-snapshot-diff`, `suggest-presets`)
     - `src/shared/dashboard-command-palette.js:255-258, 331-333` (check `res.ok` before reading `st.settings`, preventing false Enable Read-Only prompts)
     - `src/shared/dashboard-hub.js:679-697` (`btn-hub-refresh-update-log`)
3. **Per-route `readJsonBody()` limits & client file-size checks**
   - Files: `src/shared/dashboard-server.js:659, 2139-2185, 2684-2709`, `src/shared/shared-dashboard-view.js:1940, 1959, 1965-1967, 1982`, `src/shared/dashboard-ui.js:1739-1768`
   - Support `maxBytes` in `readJsonBody(req, { maxBytes })` (keeping 64 KB default for normal mutations; raise to 2–5 MB for `/api/backup/inspect`, `/api/backup/restore`, `/api/settings/import`, `/api/browser/storage-states/import`).
   - In `src/shared/shared-dashboard-view.js`, file inputs are already cleared in `finally` (`:1940, 1959, 1982`) and `#import-settings-file` already enforces a 64 KB cap (`:1965-1967`). Raise that cap to match the server 5 MB limit and add `file.size` checks for backup inspect/restore before calling `file.text()` + `JSON.parse()`.
   - In `src/shared/dashboard-ui.js:1739-1768`, add a 5 MB `file.size` check and `finally { input.value = ''; }` on `#pw-storage-state-file`.
4. **Fix concrete crashes, broken snapshot reads, selectors, icon destruction, and malformed markup**
   - `src/shared/dashboard-server.js:2249-2260`: Fix `POST /api/clients/connect` reading nonexistent `statusSnap.gateway` and `statusSnap.tunnel.publicUrl` (read `proxy?.port`, `tunnel?.publicBaseUrl`, loopback-only gateway token getter, and `global: true` for cursor configs).
   - `src/shared/service-dashboard-helpers.js:2718`: Track parameter index `pIdx` against `seenParams.size` instead of undefined `placeholders`.
   - `src/local-automation/dashboard-view.js:242, 273, 291`: Insert leading space before `${nextRunTs.attrs}` (and matching timestamp attrs). Add `'sec-automation-workflows'` to `refreshSectionIds` (`:654-664`).
   - `src/local-ssh/dashboard-view.js:118-146`: Pass `setupSteps` into `renderSetupSection()`.
   - `src/shared/shared-dashboard-view.js:1567`: Change `querySelector('h2 > span')` to `querySelector('.svc-card-link span')` so the modal title shows the service name, not `"RUNNING Self-Repair"`.
   - `src/shared/dashboard-shell.js:852-874` & `src/shared/shared-dashboard-view.js:1112, 1579, 1621`: Update the inner `<span>` text instead of `btn.textContent` to stop destroying `<svg>` icons inside Repair, Pause/Resume, and Restart Local MCP buttons.
   - `src/shared/dashboard-command-palette.js:195, 201, 209`: Read `ap.argsSummary || ap.toolName || id` and `ap.scopeKey || 'approval'` instead of nonexistent `ap.summary` / `ap.serviceId`.
   - `src/shared/dashboard-hub.js:446, 607`: Wrap `releaseNotesHtml` in `downgradeHeadingsHtml(...)` to prevent duplicate `<h1>` headings.

**Verification**: Run `npm run build` (for `mcp-app-base.css` and `mcp-app/` panels) and `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`.

---

### Wave 3 — SSE Connectivity, Reconnect Sync & Route Hardening

**Goal**: Make real-time updates survive transient disconnects, restarts, and proxy blips across every dashboard view and MCP App panel; harden domain route handlers and stream limits.

1. **Fix `EventSource` lifecycle & reconnect backoff in `dashboard-shell.js`**
   - File: `src/shared/dashboard-shell.js:1971-2010, 2148-2156`
   - Remove the capture-phase `closeEventSource()` on same-origin link clicks (rely on `pagehide`/`beforeunload`).
   - When `es.readyState === EventSource.CLOSED`, schedule `connectEventSource()` with exponential backoff + jitter (reset delay on `onopen`).
   - Wire `online`, `offline`, and `visibilitychange` listeners to update the connection pill and trigger immediate reconnect when closed.
2. **Propagate `lmcp:reconnected` across all services and Unified `/`**
   - Files: `src/shared/service-dashboard-helpers.js`, `src/shared/shared-dashboard-view.js`
   - Register a `lmcp:reconnected` listener inside `renderServiceClientScript()` (automatically covers all 8 services; deduplicate with Desktop's custom handler or call it cleanly) and inside `shared-dashboard-view.js` to refresh stale state after reconnect.
3. **Fix Local Browser init disconnect & initial `storageStates` load**
   - File: `src/shared/dashboard-ui.js:1015-1019, 1508-1583, 1820`
   - Register `connectEvents()` unconditionally (before or in `.finally()` of `loadInitial()`) so an initial `/api/status` failure never permanently disconnects SSE. Add `cache: 'no-store'` and timeout to `loadInitial()`.
   - Trigger `refreshStorageStates(activeEngine)` on initial load alongside `refreshProfiles(activeEngine)`, adding request-sequence counters and in-flight dedup to both.
4. **Fix `local-terminal` `EventSource` switching, server keepalives & SSE limits**
   - `src/local-terminal/dashboard-view.js:476-563`: Guard `data` and `onerror` callbacks with captured `localEs === currentEs && localSid === activeSid`; add `onopen` to restore `'Connected: ' + localSid`; call `term?.reset()` when switching to empty `sid`.
   - `src/shared/dashboard-server.js:178, 1098, 1844-1908, 2351-2378`:
     - Replace global `server.requestTimeout = 0` with a finite timeout (e.g. `30_000` ms) and exempt SSE routes via `req.setTimeout(0)` / `res.setTimeout(0)`.
     - Add a per-IP SSE connection cap (e.g. 10–15) alongside `MAX_SSE_CLIENTS`.
     - Add periodic `: keepalive\n\n` heartbeats to `_terminalStreams` and bound/check initial `replay` buffer before writing.
     - Call `res.end()` in `/api/events` cleanup when not ended; evaluate a small event ring buffer + `id:` / `Last-Event-ID`.
5. **Fix update-reconnect pollers, OAuth consent polling & MCP App disconnect callbacks**
   - `src/shared/dashboard-shell.js:1496-1523` & `src/shared/dashboard-hub.js:642-667`: Replace overlapping `setInterval(..., 1500)` with sequential `setTimeout` + `AbortSignal.timeout(4000)` + `startedAt` comparison; share the poller with `#btn-hub-nightly-update` so the button cannot stay stuck disabled.
   - `src/shared/oauth-server.js:1382` (tracked under Wave 1 OAuth consent finding): Add `AbortSignal.timeout` and `pagehide` cleanup for the `/oauth/authorize` poll `setInterval`.
   - `src/shared/mcp-app-shell.js:237-273` & `src/local-browser/mcp-app/app.js:415-470`: Wire `app.onclose` / `app.onerror` callbacks to switch badges to `DISCONNECTED`/`ERROR` and disable mutating controls.
6. **Harden `src/shared/dashboard-routes/*.js`**
   - `automation-routes.js:78, 85, 95, 102`: Decode `webhookRotateMatch[1]` / `webhookDeleteMatch[1]` with `decodeURIComponent()` inside `try/catch` (returning `400` on malformed encoding).
   - `download-routes.js:36, 57, 68, 84, 101, 116, 151, 166, 189, 208` & `GET .../state` in `automation`, `connector`, `db`, `ssh`: Wrap controller calls and `readJsonBody()` in `try/catch` using `formatSafeErrorMessage()`.
   - Validate array element types and length caps in `ssh-routes.js:88, 145` (`clear`, `hosts`) and `download-routes.js:191` (`ids`).

**Verification**: Run `npm run build` (for `mcp-app-shell.js`) and `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`.

---

### Wave 4 — Toggle/Switch Reliability, Shared Helpers & Performance

**Goal**: Standardize switch markup and toggle rollback semantics, fix autosave/CodeMirror/Task Agent sync bugs, eliminate refresh/render storms and timer leaks, and fix remaining service-view logic bugs.

1. **Extract `renderSwitchHtml()` (replacing 87 copy-pasted `.switch` blocks)**
   - Create shared `renderSwitchHtml({ id, checked, disabled, size, ariaLabel, attrs })` in `src/shared/service-dashboard-helpers.js` (or `dashboard-icons.js` / `dashboard-ui-helpers.js`) emitting `role="switch"` on every `<input type="checkbox">`.
   - Roll out across `dashboard-shell.js`, `shared-dashboard-view.js`, `dashboard-ui.js`, `dashboard-hub.js`, and all 8 service views.
   - Add `aria-pressed` (or `aria-expanded` / `aria-controls` on `#wf-toggle-dag-btn`) to all toggle buttons (`toggle-readonly-btn`, `toggle-service`, `toggle-elevated`, `toggle-tray`, `toggle-mount-remote`, `conn-toggle`, `db-toggle`, `sched-toggle`, `#lmcp-diff-mode-toggle`, `Reveal/Hide`, `btn-funnel`, `btn-global-pause`, `btn-toggle-live-audit`).
   - Standardize Enable/Disable button class (`btn-danger-hover`) across SSR, optimistic clicks, and live SSE updates.
2. **Fix toggle rollback, autosave, Task Agent sync, Read-Only preservation & concurrency bugs**
   - `src/shared/service-dashboard-helpers.js:1868-1886`: In `collectAutoSavePatch()`, skip disabled non-checkbox inputs (not only disabled checkboxes) and skip empty number inputs instead of coercing `Number('')` to `0`.
   - `src/shared/service-dashboard-helpers.js:2018-2027`: Stop dropping Read-Only-locked disabled write tools when rebuilding `currentDisabledTools` on `refreshView`.
   - `src/shared/service-dashboard-helpers.js:2110-2121`: Revert `target.checked` and `.danger-state` (plus dynamic title suffixes) on POST failure for every `[data-autosave-key]` checkbox; send targeted patch rather than clobbering unrelated fields when possible.
   - `src/shared/service-dashboard-helpers.js:1388, 1405-1448, 1476, 1483-1491, 1912`: Fix Task Agent client desync — sequence-guard rollbacks, debounce per field key (instead of single shared `taTimer`), use `lmcpPostJson`, re-sync fallback-order lists and inputs cleanly on `lmcp:state` and server responses (without skipping needed updates when `id === 'sec-' + SERVICE_ID + '-agent'`), and update `#${prefix}agent-status` / `#${prefix}agent-meta` immediately.
   - `src/shared/dashboard-ui.js:702, 907-912`: Clear/update stale Global Read-Only `data-tooltip` alongside `title` and toggle `.lock-hint` visibility on the Browser view when Global Read-Only changes.
   - `src/shared/dashboard-ui.js:764-860, 1120-1184, 1330-1374, 1499, 1722-1731`: Fix dead `catch` on `btn-readonly` (check `const ok = await saveSettingPatch(...)`); sync `#set-readonly` and write tool toggles in `applyBrowserReadOnlyCard`; remove duplicate listener on `#set-readonly`; avoid mutating `state.settings.services.browser.disabledTools` before POST succeeds (and serialize rapid toggles); add fallback redraw in `saveSettingPatch` when `data?.status` is absent; revert `pw-storage-state-select` on failure; debounce/patch only changed fields in `wireAutoSave`.
   - `src/shared/dashboard-hub.js:699-737`: Disable `#toggle-update-check-enabled` and `#toggle-auto-update-enabled` in `try/finally` during POST and refresh dependent update status on change.
   - `src/shared/dashboard-shell.js:1848-1944, 2105-2122`: Bump `bannerSeq` on `approval_requested`, `approval_resolved`, and banner mutations; close `#lmcp-approval-preview-dialog` directly on POST success.
   - `src/shared/dashboard-shell.js:405-456` (`window.lmcpToggleElevated`): Update button text/`data-enabled` properly when `persistTask` succeeds.
   - `src/shared/dashboard-shell.js:1882-1894` & `src/shared/dashboard-ui.js:1499`: Add `lmcpConfirm` before `data-global-grants-revoke-all` and `btn-clear-pw-ext-token` (`dashboard-ui.js:1499`).
   - `src/shared/dashboard-playground.js:134-145, 248-317` (including `:259-261`): Call `window.LmcpEditor?.syncFromTextarea(rawEl)` inside `syncRawFromForm()` so CodeMirror stays in sync with form inputs; abort/sequence-guard invoke on tool switch, add timeout, validate JSON/number inputs, avoid overwriting dirty Raw JSON, and truncate JSON responses >256 KB.
   - Service-specific toggle/state fixes:
     - `src/local-folder/dashboard-view.js:688-705`: Roll back `#folder-embeddings-mode` / `#folder-embedding-model` on POST failure.
     - `src/local-ssh/dashboard-view.js:561-736`: Disable trigger buttons in `try/finally` and add `inFlight` guard for batch runs; clear modal inputs after save.
     - `src/local-desktop/dashboard-view.js:1014-1054`: Toggle `danger-state` dynamically based on state (not hardcoded when off).
     - `src/local-automation/dashboard-view.js:420, 441, 750-778, 871-885, 943-947`: Align `Active Schedules` metric (`active` vs `enabled`); reset DAG state on `wf-edit`; fix YAML step/`dependsOn` parsing; only toast `"Webhook block enabled"` when YAML actually changed.
     - `src/shared/shared-dashboard-view.js:143, 367, 371, 1117, 1135, 1141, 1196, 1514-1548`: Align SSR and `applySharedState` predicates/labels; disable `#set-elevated-task-terminal` & `#btn-elevated-task-install` when Global Read-Only toggles.
3. **Eliminate refresh storms, duplicate renders, leaks & blocking diffs**
   - `src/shared/shared-dashboard-view.js:1483-1552, 2378-2382, 2448`: Remove fall-through duplicate `refreshSharedView()`; merge duplicate `lmcp:view-refreshed` chart listeners.
   - `src/shared/service-dashboard-helpers.js:1758` & `src/shared/shared-dashboard-view.js:978`: Only update `qrImg.src` when target URL, token, or reveal state changes (no `'&v=' + Date.now()` churn).
   - `src/shared/diff-view.js:76` & `src/shared/dashboard-server.js:3275-3298`: Cap `diffLines()` inputs (e.g. 256 KB / 10k lines) and precompute/cache snapshot line-count stats at capture time.
   - `src/local-download/dashboard-view.js:251-379, 462-466`: Store/clear `setInterval` timer ID on `pagehide`, add in-flight guard + `visibilitychange` refresh, and patch changed rows in place instead of full `tbody.innerHTML` thrash.
   - `src/local-terminal/dashboard-view.js:394-403, 521-572, 637-641, 755-781`: Move `renderPresetEditorClientJs` out of click closure into `helperJs`; remove duplicate `beforeunload`; debounce `safeFit()` (100ms + `rAF`); micro-batch keystrokes and toast errors; guard/pause 5s `refreshHostMetrics()` poll when collapsed; dispose `metricsTimer`, `resizeObserver`, `term`, `webglAddon`.
   - `src/shared/service-dashboard-helpers.js:123-184, 227-230, 1945-1954`: Add log viewer sequence guard/timeout, cap `cachedLogs` (e.g. 500), auto-scroll only if near bottom, skip reloading when hidden or collapsed; preserve `<details>` open state by `data-section-id` rather than DOM index.
   - `src/shared/shared-dashboard-view.js:2117-2129` & `src/shared/dashboard-ui.js:1312-1320`: Coalesce SSE `lmcp:entry` audit table rebuilds with `requestAnimationFrame`.
   - **Targeted updates on routine toggles**: Return compact JSON state slices from toggle endpoints (or patch changed DOM nodes directly) so routine toggles stop re-downloading full SSR HTML.
   - **MCP App races & tab snapping**: Add `refreshSeq`/request-id guards across `refreshState()`, `local-folder` `loadDirectory()` (don't mutate `activeRelPath` before fetch succeeds), and `local-terminal` `loadSessionOutput()` (clear output on empty session); disable sibling approval buttons during POST; capture `nextReadOnly` before `await` in `btn-toggle-global-ro`; stop calling `selectTab()` inside `local-db` `render()`.

**Verification**: Run `npm run build` and `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`.

---

### Wave 5 — Accessibility, Mobile Reflow & Shared UI Consolidation

**Goal**: Achieve WCAG 2.2 AA compliance across desktop and mobile (`390px` / `320px`), eliminate horizontal overflow and tiny targets, and consolidate duplicate dashboard UI components.

1. **Mobile overflow, contrast, target size & typography (`src/shared/css/common.scss`, `src/shared/oauth-server.js`)**
   - Fix `/hub?tab=api` `+189px` overflow at `390px`: change `@media (max-width: 900px) { .apidocs-layout { grid-template-columns: minmax(0, 1fr); } }` and add `min-width: 0` on `.apidocs-sidebar` and content track children (`:2126-2136, :2415-2422`).
   - Fix remaining mobile grid blowouts, modal padding, and backdrop clipping: use `minmax(0, 1fr)` on `.split` (`:1463-1474`), `.playground-layout` (`:2020-2035`), and `.hub-layout` (`:2482, 2748-2756`) mobile media queries; remove/fix dead `dialog.lmcp-payload-dialog[open]` mobile padding override (`:623-635, 4719-4723`) so dialog headers/bodies retain clean spacing; fix `.lmcp-modal-backdrop` (`:1599-1615`) clipping tall modals on mobile viewports (`align-items: safe center` / `flex-start` fallback with scrollable overflow).
   - OAuth consent page `/oauth/authorize` (`src/shared/oauth-server.js:1354`, tracked under Wave 1): add `box-sizing: border-box` and mobile viewport padding to prevent overflow, and change button background from `#0284c7` (`4.11:1` contrast) to `#0369a1` (`>=4.5:1`).
   - Fix `/hub` `DELETE` method badge contrast (`4.43:1` -> >=`4.5:1`): change `color: var(--red)` to `color: #fca5a5` in `.apidocs-method.method-delete` (`:2305-2309`).
   - Fix `<24px` interactive targets (WCAG 2.5.8): ensure `.preset-editable`, desktop `.section-summary`, and `.toast-close` have `min-height: 24px` / `min-width: 24px`; expand touch targets under `@media (pointer: coarse)` toward `44×44px` and expand `.switch::after` horizontally (`inset: -12px -8px`).
   - Add `text-wrap: balance` on short headings/summaries and `text-wrap: pretty` on body copy; tighten `320px` wrapping summaries and `390px` topbar truncation (collapse `"Reconnecting"` text gracefully or shorten); balance Services card action buttons so `Repair` does not orphan on a second row at `1440px`.
   - Wrap long unbreakable URLs/paths in `local-connector:490,622`, `local-desktop:569`, and `local-download:112,285`.
   - Consolidate redundant `@media` breakpoints toward standard tokens (`640px`, `900px`, `1024px`).
2. **Keyboard, screen-reader & ARIA fixes**
   - `src/shared/shared-dashboard-view.js:790-793, 807-814`: Replace `<input type="file" hidden>` with `.visually-hidden` (plus `:focus-within` ring on `<label>`) or a real `<button type="button">` invoking `.click()`.
   - `src/shared/dashboard-shell.js:153-156, 2075-2085`: Add `<span class="visually-hidden">` status text inside `.nav-status-wrap` so status dots aren't color-only.
   - `src/shared/dashboard-shell.js:521-528`: Add accessible `<label>` / `aria-label` (and `autocomplete="off"` for password prompts) in `openLmcpModal()`.
   - `src/shared/dashboard-shell.js:263, 335-387`: Switch `#toast` to `role="alert"` for `type === 'error'`.
   - `src/shared/dashboard-shell.js:1299-1306`: Link active tooltip popover `#lmcp-longpress-tooltip` via `aria-describedby`.
   - `src/shared/dashboard-command-palette.js:480-497, 553-564` & `src/shared/dashboard-playground.js:84-89`: Move empty-state `<p>` outside `role="listbox"`, wrap group headers properly, and clear `aria-activedescendant` on close.
   - `src/shared/dashboard-ui.js:433-466`: Add visible `<label>`s or unique `aria-label`s to Browser engine/profile/storage controls and distinguish both `"Delete"` buttons.
   - `src/local-folder/dashboard-view.js:262`: Replace `<a href="#" data-action="view-snapshot-diff">` with `<button type="button">`.
   - `src/local-automation/dashboard-view.js:142, 521`: Wrap `.audit-macro-check` in `.chip-check`; remove duplicate `Close` footer button from `wf-webhook-secret-dialog`.
   - `src/local-download/dashboard-view.js:117, 294`: Add `role="progressbar"`, `aria-valuenow`, `aria-valuemin`, `aria-valuemax`, and preserve `aria-label` in client render.
   - `src/shared/shared-dashboard-view.js:694, 704`: Add `role="img"` to telemetry `<canvas>` elements; add `autocomplete="off"` on `#new-webhook-secret` and `#cf-token`.
   - `src/shared/dashboard-hub.js:437, 458` & `src/shared/dashboard-playground.js:52`: Add `tabindex="0" role="region" aria-label="..."` on scrollable `<pre>` regions.
   - Add inline `<div class="svc-note svc-note-error mt-10 hidden" role="alert" aria-live="assertive">`, `required`, and client validation to form modals in `local-connector`, `local-db`, `local-ssh` (import/secret), and `local-automation`.
   - Add `aria-label` to MCP App inputs (`#input-write`, `#input-exec`, `#input-clip`, `#input-dl-url`) and wrap all 8 shell-based MCP App panel tables in `.table-wrap`; add `flex-wrap: wrap` to `.svc-row`/`.setting-row` in `src/shared/mcp-app/template.html`.
3. **Shared component extraction & copy/jargon cleanup**
   - Extract `renderTableWrapHtml({ label, className, tableHtml })` enforcing `tabindex="0" role="region" aria-label="..."` across `unified`, `folder`, `terminal`, `ssh`, and `api-docs`.
   - Extract `renderFormModalErrorHtml(id)`, `renderPluginOverviewCardHtml()` (desktop + download, restoring `status-*` class), `renderLogPanelHtml()` (desktop + download), and `renderCommandPresetsSectionHtml()` (folder + terminal, reusing `parsePresetCommandLine.toString()`).
   - Migrate `local-folder` telemetry (`:375-421`) to `renderTelemetrySection()`.
   - Replace `COPY_ICON_SVG`/`REFRESH_ICON_SVG` (`dashboard-shell.js:37-44`), `dlIconBtn` (`local-download:196-211`), and unicode `✕`/`↑`/`↓` buttons with `ICONS` / `renderIconButton()`.
   - Deduplicate `resolveServiceStatusPill` (using `svc.name || svc.label || svc.id`), `escapeHtml` (remove unescaped fallback in `renderOAuthClients:2517`), and `scoreCommandMatch` (serialize via `.toString()`).
   - Plain-English copy fixes: remove `TOFU` (`local-ssh:69, 133, 693`), `Win32`/`CGEventSourceKeyState`/`XQueryKeymap` (`local-desktop:799, 810`), `DAG`/`template interpolation` (`local-automation:365, 498, 790`), `ApprovalQueue`/`node:sqlite`/`pg`/`mysql2`/`ioredis` (`local-db:327, 457-461, 559`); fix stale Folder Setup Guide copy (`"Pick Folder…"` -> `"Browse…"`, `"Suggest from Mount"` -> `"Suggest"`, `"apply_patch"` -> `"patch_file"`); fix false SSH `"Host keys pinned"` claim to show `${pinnedCount}/${hosts.length}`.

**Verification**: Run `npm run build`, re-run headless Playwright screenshots & overflow/contrast/a11y checks at `1440×900`, `390×844`, and `320×844` (including `/oauth/authorize`), and run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`.

---

### Wave 6 — Test Suite Overhaul, Parity Invariants & Automated Visual/A11y Gate

**Goal**: Replace brittle string/source-wording tests with genuine behavioral, parity, escaping, and automated visual/a11y checks so regressions in Waves 1–5 cannot return.

1. **Close immediate coverage blind spots**
   - `tests/shared/dashboard-script-syntax.test.js`: Add `renderSshDashboardHtml` and `renderDeveloperHubView` so all 11 views are syntax-checked.
   - `tests/shared/dashboard-ui.test.js:789-952`: Add `ssh` and `automation` to the Self-Repair button test and update its title from `"all 7 service dashboards"` to match all 9 services.
2. **Enforce dashboard parity rules centrally**
   - `scripts/check-invariants.mjs` (or a single parameterized parity test): Loop over all 9 service views enforcing `title: 'Local <Name>'`, `#sec-overview` with `globalReadOnly`, `sec-details` / `section-summary`, `renderToolTogglesHtml` `groups`, `role="switch"` on switches, and zero raw checkboxes outside `.switch`/`.chip-check`/`.row-select-check`.
3. **Consolidate shared DOM test harness & eliminate flakiness**
   - Create `tests/helpers/dom-harness.js` consolidating the duplicated `vm.createContext` fake `document`/`window`/`EventSource` setups from `dashboard-ui.test.js:446, 1131` and sibling tests (avoiding `HTMLElement: Object` distortion).
   - Replace fixed `setTimeout` waits (`dashboard-ui.test.js:489, 604, 609, 621, 633, 682`; `dashboard-server.test.js:719, 747, 789, 856`) with awaited request promises or `node:test` mock timers.
   - Split monolithic `it()` blocks (`dashboard-ui.test.js:223` ~460 lines and `:993` ~475 lines) into focused `it()` blocks sharing a setup helper.
4. **Replace source-wording & markup-only assertions with behavioral tests**
   - Convert `dashboard-ui.test.js:181-190, 204-208` (and similar `match`/`includes` checks in `dashboard-ui.test.js` and `unified-dashboard.test.js`) into interactive DOM tests or invariant rules.
   - Add one parameterized behavioral test suite executing `renderServiceClientScript()` against `dom-harness.js` covering all 8 service views: autosave/`collectAutoSavePatch` ordering (skipping disabled non-checkbox inputs & empty numbers), Task Agent state sync, Read-Only rollback & disabled write-tool preservation, `refreshView()` non-OK/catch error surfacing, `lmcp:reconnected`, `EventSource.CLOSED` backoff reconnect, `visibilitychange`, and open-dialog preservation during Idiomorph morph.
   - Add behavioral tests for:
     - `saveSettingPatch` (success with and without `data.status`, POST failure rollback) and stale Global Read-Only `data-tooltip` / `.lock-hint` updates in Browser
     - Hub update toggles and Global Update Banner (`canRunMaintenance` / `data-loopback-locked`, in-flight disable, cancel, POST failure rollback) in `tests/shared/dashboard-hub.test.js`
     - Playground `syncRawFromForm()` syncing CodeMirror via `window.LmcpEditor?.syncFromTextarea`
     - MCP App `callTool()` throwing on `isError: true` and panel error handling
     - Client-side XSS escaping across `.innerHTML =` rendering paths using hostile `<script>` / quote / event-handler payloads
5. **Add opt-in automated visual, overflow & accessibility check (`test:visual`)**
   - Add `scripts/test-visual.mjs` (or Playwright harness) and npm script `"test:visual"` rendering all 11 views plus `/oauth/authorize` at `1440×900` and `390×844` and failing on horizontal overflow, clipped controls, `<24px` interactive targets, WCAG AA contrast failures, duplicate IDs, orphaned inputs, and missing `role="switch"`. Wire it to one CI job.

**Verification**: Run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` plus `npm run test:visual`, and confirm all 4 GitHub Actions matrix jobs pass.
