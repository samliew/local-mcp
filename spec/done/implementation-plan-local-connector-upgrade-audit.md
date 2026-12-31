# Local Connector Upgrade Plan

**Mode:** Read-only audit across `src/local-connector/**`, `src/shared/remote-exposure.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, and `tests/local-connector/**` (`v3.4.0` @ `00563`, `13a13d8`). Only this plan file is written.

## Executive Summary & Baseline

- **Baseline test run:** `node --test --experimental-test-coverage --test-coverage-include='src/local-connector/**' tests/local-connector/*.test.js`
  - **Exit:** `0` — **80 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** across **17 suites** in **10,581.29 ms** (~10.58 s).
  - **Aggregate coverage:** **90.19% lines / 72.04% branches / 83.62% functions**.
  - **Lowest files (L / B / F):** `credential-store.js` (82.57 / **41.89** / 80.95), `mcp-federation-tools.js` (91.14 / **58.57** / 100), `openapi-ws-tools.js` (**75.14 / 60.10** / 80.00), `mcp-federation.js` (**74.81 / 60.42** / 81.63), `service.js` (88.90 / **62.12** / 74.53), `inbound-webhook-queue.js` (91.94 / **64.17** / 84.21), `tools.js` (88.67 / **69.09** / 74.58).
- **Top risks (merged across Tracks A–D):**
  1. **Remote-caller privilege bypass in `connector_run_task`** (`service.js:293`, `task-agent.js:168`, `src/shared/remote-exposure.js:28-32, 58`): `deps.buildContext(signal)` drops caller `scopes`, `isLocalhost`, `isRemoteClient`, `toolProfile`, and `clientIp`; `isRemoteCallerContext` treats omitted flags as local, letting remote callers invoke inner tools without `allowRemoteMcp`.
  2. **WebSocket SSRF & byte-cap bypass** (`openapi-ws-tools.js:624-640, 655-666, 703`): `validateWebSocketUrl` omits `blockedLocalPorts`, `new WebSocket(...)` re-resolves DNS (TOCTOU SSRF), and measuring `String(evt.data)` turns binary `Blob`/`ArrayBuffer` into `"[object Blob]"` bypassing `maxBytes`.
  3. **Inbound webhook visibility bypass & silent form bugs:** `connection_webhook_events_list`, `connection_webhook_event_ack`, and `connection_webhook_event_replay` skip `isRemoteAllowed` / `getVisibleConn` (`tools.js:1643-1717`). In the dashboard, editing Connection B after Connection A leaks Connection A's `credentialId` (`dashboard-view.js:344, 389-462`), and Reliability tab renders invalid nested `<label>` elements with undefined `.switch-row` styling (`dashboard-view.js:1069-1116`).
  4. **Weak/mock-only test coverage on high-risk paths:** `openapi-ws-and-events.test.js:10-41` claims `"enforces 100-action cap"` with only 2 operations, `credential-store.js` sits at **41.89% branches**, WebSocket exchange is 0% tested, and `mcp-federation.js` stdio/HTTP transports are mock-only.

## Assumptions & Resolved Defaults

- **Resolved defaults (non-blocking):**
  - Prefer existing repo dependencies (`yaml`, `p-limit`, `lru-cache`, `@leeoniya/ufuzzy`, `undici`) with zero new runtime npm packages.
  - Keep existing tool names and response envelopes backward-compatible while closing SSRF, remote-exposure, and TOCTOU gaps.
  - Keep `src/shared/css/common.scss` and `src/shared/mcp-app-base.css` fixes minimal and scoped to tokens/classes referenced by Local Connector (and shared safely across other services).
  - Note: `npm run check:invariants` currently warns `[active-plan-count] Found >4 active plans in spec/` due to stacked read-only audit plans; do not archive or remove unrelated plans during implementation unless instructed.
- **Signed-off decisions (`1a, 2a, 3a` — approved 2026-12-30):**
  1. **WebSocket transport implementation:**
     - **1a. Switch `openapi-ws-tools.js` to `undici` `WebSocket` with pinned/validated connector, `blockedLocalPorts`, connection-bound auth headers, and binary byte-length counting (Recommended)** — *Fixes DNS-rebind TOCTOU SSRF, unlocks authenticated connection-bound WS headers, and reuses `undici` already in the repo.*
     - **1b. Keep global `WebSocket`, add `blockedLocalPorts`, and measure binary `Blob`/`ArrayBuffer` byte lengths only** — *Smallest diff, but leaves DNS-rebind TOCTOU SSRF open and cannot attach auth headers.*
  2. **OpenAPI YAML import scope:**
     - **2a. Add YAML OpenAPI 3.x parsing (`yaml ^2.9.1`, `maxAliasCount` cap) plus `pathPrefix`/`tag`/`methods` import filters and `servers[0].url` resolution (Recommended)** — *Unlocks real-world OpenAPI specs safely while guarding against YAML alias bombs.*
     - **2b. Keep JSON-only OpenAPI import and add only `pathPrefix`/`tag`/`methods` filters** — *Avoids YAML parsing surface, though many real API specs ship as YAML.*
  3. **Credential deletion referential integrity (`credential_delete`):**
     - **3a. Refuse `credential_delete` when `referencingConnectionIds` is non-empty unless `force: true` is passed (Recommended)** — *Prevents silently breaking active connections while still allowing intentional forced cleanup.*
     - **3b. Cascade-clear `credentialId` on referencing connections during `credential_delete`** — *Allows one-step deletion, but silently leaves connections unauthenticated.*

## Ordered Atomic Phases

### - [ ] Phase 1: Remote Exposure, SSRF, TOCTOU & File-I/O Hardening
- **Files:**
  - `src/local-connector/service.js`
  - `src/local-connector/task-agent.js`
  - `src/shared/remote-exposure.js`
  - `src/local-connector/openapi-ws-tools.js`
  - `src/local-connector/tools.js`
  - `src/local-connector/mcp-federation-tools.js`
  - `src/local-connector/mcp-federation.js`
  - `src/local-connector/oauth.js`
  - `src/local-connector/http-client.js`
  - `src/shared/ssrf-guard.js`
- **Specs:**
  - Propagate caller `scopes`, `isLocalhost`, `isRemoteClient`, `toolProfile`, and `clientIp` through `connector_run_task` (`service.js:293`, `task-agent.js:168`); make `isRemoteCallerContext` (`src/shared/remote-exposure.js:28-32, 58`) fail closed when caller locality flags are omitted.
  - Enforce `isRemoteAllowed` / `getVisibleConn` on `connection_webhook_events_list`, `connection_webhook_event_ack`, and `connection_webhook_event_replay` (`tools.js:1643-1717`).
  - Pass `blockedLocalPorts` in `validateWebSocketUrl` (`openapi-ws-tools.js:541, 624-640`) and `assertNoRecursiveRefs` (`openapi-ws-tools.js:38-75`) must also traverse `#/components/parameters/` and `#/components/requestBodies/`.
  - Fix WebSocket binary `maxBytes` counting (`openapi-ws-tools.js:703`) for `Blob`, `ArrayBuffer`, and `ArrayBufferView` instead of `String(evt.data)`; adopt `undici` `WebSocket` with pinned DNS lookup and connection-bound auth headers under `1a` (or keep global WS under `1b`).
  - Destructure and forward `isEnforceRemoteTargetOptIn` in `mcp-federation-tools.js:178-179, 367-368, 393-394, 433-434`; fix `ctx?.authContext?.scopes` → `ctx?.scopes` (`:347`); pass `defaultAllow: false` post-approval (`:134-138`).
  - Pass structured approval previews and add post-approval TOCTOU re-checks in `connection_import_openapi` and `connection_ws_send` (`tools.js:1532-1538, 1605-1608`).
  - Check `referencingConnectionIds` in `credential_delete` (`tools.js:1834`, per decision `3a`/`3b`).
  - Add post-approval check, orphan-profile rollback on failure, and guard `new URL(conn.baseUrl)` against `mcp-stdio` connections in `credential_create_from_connection` (`tools.js:1882-1891`).
  - Fix `connection_oauth_status` to call `resolveEffective` and `connection_oauth_disconnect` to clear `target.profileId` instead of `conn.id` (`tools.js:1464-1479`, `oauth.js:438-487`).
  - Pass `resolveEffective` and `lookupFn` in `executeWebhookSend` (`http-client.js:1047, 1057-1061, 1096-1107`).
  - Close symlink-swap TOCTOU in `connection_upload_file` using `O_NOFOLLOW` fd (`http-client.js:1176, 1205, 1231`), fix `overwrite: false` download race using atomic `fsp.link` + `unlink` (`http-client.js:1364-1375, 1488`), and drain/cancel unconsumed `res.body` sockets on `retry401: true` (`http-client.js:1407`, `ssrf-guard.js:950-969`).
  - Fix concurrent `aggregateCap` overshoot in `connection_batch_call` (`tools.js:1174-1226`).
  - Surface/log errors in `refreshTools`, `disconnect`, and safely serialise stderr chunks without brittle `JSON.stringify` (`mcp-federation.js:537, 730, 830`).
- **Acceptance criteria:**
  - Remote callers invoking `connector_run_task` cannot reach non-remote-allowed inner tools or bypass scope checks.
  - WebSocket URLs targeting `blockedLocalPorts` or DNS-rebound private IPs are rejected, and oversized binary frames abort accurately.
  - Webhook event tools enforce owning-connection visibility, and upload/download races fail cleanly with no leaked sockets.
- **Verification commands:**
  - `node --test tests/local-connector/connector-tools.test.js tests/local-connector/mcp-federation.test.js tests/local-connector/oauth.test.js tests/local-connector/openapi-ws-and-events.test.js`

### - [ ] Phase 2: High-Impact Connector Usability & Performance Features
- **Files:**
  - `src/local-connector/openapi-ws-tools.js`
  - `src/local-connector/tools.js`
  - `src/local-connector/mcp-federation-tools.js`
  - `src/local-connector/mcp-federation.js`
  - `src/local-connector/http-client.js`
- **Specs:**
  - Support YAML OpenAPI 3.x import (`yaml ^2.9.1`, bounded `maxAliasCount`) plus `pathPrefix`, `tag`, and `methods` filters and `servers[0].url` resolution (per decision `2a`).
  - Add array wildcard projection (`items.*.id`) in `projectResponse`.
  - Add `select` / `maxItems` and `p-limit` bounded concurrency to `connection_batch_call` alongside the atomic byte-cap fix from Phase 1.
  - Add `offset`/`limit` and `page`/`pageSize` pagination helpers with `itemsField` flattening and `hasMore` reporting.
  - Cache compiled JSON Schema regexes via `lru-cache`.
  - Add fuzzy filtering (`@leeoniya/ufuzzy`) to `connection_action_list` (and dashboard search in Phase 3).
  - Add `query` / `includeSchemas` filtering and upstream `resources`/`prompts` forwarding for federated MCP servers.
- **Acceptance criteria:**
  - YAML OpenAPI specs import cleanly with alias-bomb protection and filter flags reduce imported action count accurately.
  - `projectResponse` extracts nested array fields via `items.*.id`.
  - `connection_batch_call` respects `maxItems`, `select`, concurrency, and aggregate byte cap deterministically.
- **Verification commands:**
  - `node --test tests/local-connector/openapi-ws-and-events.test.js tests/local-connector/connector-tools.test.js tests/local-connector/mcp-federation.test.js`

### - [ ] Phase 3: Dashboard & MCP App UI, Accessibility & Touch Targets
- **Files:**
  - `src/local-connector/dashboard-view.js`
  - `src/local-connector/mcp-app/app.js`
  - `src/shared/css/common.scss`
  - `src/shared/mcp-app-base.css`
- **Specs:**
  - **High-severity fixes:**
    - Replace all three invalid nested `<label class="switch-row">` blocks (`dashboard-view.js:1069-1072, 1089-1092, 1113-1116`) with `.toggle-list` / `.toggle-field` / `.toggle-row` (`common.scss:941-954`).
    - Fix `populateConnectionForm` (`dashboard-view.js:344, 389-462`): set `conn-credential-id` to `''` in `!conn` branch and `conn.credentialId || ''` in edit branch so editing Connection B never leaks Connection A's credential profile.
    - Replace missing classes in `dashboard-view.js:1394, 1402, 1412, 1441-1456`: pass `errorId: 'conn-cred-error'` to `renderFormModalHtml`, change `btn-danger` → `danger`, and change `badge`/`badge-ok`/`badge-err`/`badge-warn` → `pill`/`pill ok`/`pill err`/`pill warn`.
    - Add `@media (pointer: coarse)` 44×44 px touch targets to `src/shared/mcp-app-base.css:139-180` and add `.lmcp-tab-btn` to the `min-height: 44px` coarse-pointer selector list in `src/shared/css/common.scss:5066-5078`.
  - **Medium-severity fixes:**
    - Wire `#conn-credentials-modal` into `handleModalInputClear` (`dashboard-view.js:555-563`), add `required` / `pattern="[a-z0-9][a-z0-9-]{0,47}"`, and add `focusId` support to `setErr` (`:2225-2250`).
    - Add `'sec-connector-credentials'` and `'sec-connector-webhooks'` to `refreshSectionIds` (`:1642-1652`), replace `window.apiFetch` (`:2303`) with `window.lmcpPostJson`, change toast `type: 'ok'` → `'success'` (`:2309`), and replace all three `window.location.reload()` calls (`:2267, 2289, 2303-2310`) with `await refreshView()`.
    - Add entity-identifying `aria-label`s to repeated table action buttons in `dashboard-view.js:113-116, 1400-1404, 1458-1459, 1515-1516, 1557` and `mcp-app/app.js:102-123, 218-243`.
    - Add `aria-label` to both MCP App `<table>` elements (`mcp-app/app.js:178, 259`).
    - Fix dark-mode fallback `#6b7280` (3.69:1 on `#0f172a`) in `mcp-app-base.css:219, 239, 292, 297` to use contrast-safe `--color-text-secondary` fallbacks.
    - Validate `conn-cache-ttl`, `conn-cache-max-entries`, `conn-cache-max-bytes`, `conn-cb-threshold`, and `conn-cb-open-ms` against declared `min`/`max` (`dashboard-view.js:1949-1963`) instead of silently coercing to defaults.
  - **Low-severity cleanups:**
    - Hydrate `connState` once from `#connector-page-meta` and drop duplicate `initialJson` (`dashboard-view.js:138-142` vs `707-713`).
    - Remove duplicate footer `Close` button on `conn-playground-modal` (`:1352`); add `required` to `#conn-pg-path` (`:1311-1312`).
    - Use `data-local-ts` / `renderLocalTimestampAttrs()` for Inbound Webhook Events (`:1447`).
    - Replace `sel.innerHTML` option building (`:236`) with `createElement('option')` + `replaceChildren`.
    - Move inline `safety-rows` style (`mcp-app/app.js:305`) to `.kv-list-row` in `mcp-app-base.css`; wire `startAutoRefresh` (`mcp-app/app.js:1-15, 314-359`) with cleanup in `onClose`.
    - Standardise `title=` → `data-tooltip=` (`dashboard-view.js:76, 102, 394, 1412, 1582`) and hide `#conn-inbound-webhook-slot` for `mcp-stdio`/`mcp-http` connections in `updateAuthVisibility()` (`:499-520`).
  - **`[Live-Browser Check]`** Verify horizontal overflow on `body` and inside `<dialog>` modals (`conn-editor-modal`, `conn-playground-modal`, `conn-credentials-modal`), `.row-actions` scrolling, `.lmcp-modal-tabs` wrapping at `<=600px`, and touch-target hit-boxes at 375 px, 768 px, and 1280 px+.
- **Acceptance criteria:**
  - Zero invalid nested `<label>` elements, zero undefined CSS classes (`switch-row`, `lmcp-modal-error`, `btn-danger`, `badge*`).
  - Editing Connection B after Connection A shows Connection B's exact `credentialId`.
  - All repeated table action buttons and MCP App tables have unambiguous accessible names.
- **Verification commands:**
  - `node --test tests/local-connector/connector-dashboard.test.js`
  - Run repo stylesheet build/check script configured in `package.json`.

### - [ ] Phase 4: Test Suite Hardening & Coverage Closure
- **Files:**
  - `tests/local-connector/openapi-ws-and-events.test.js`
  - `tests/local-connector/credential-store.test.js` (or matching credential test file)
  - `tests/local-connector/mcp-federation.test.js`
  - `tests/local-connector/oauth.test.js`
  - `tests/local-connector/connector-dashboard.test.js`
  - `tests/local-connector/connector-tools.test.js` (split logically if touched during hardening)
- **Specs:**
  - Fix misleading `"enforces 100-action cap"` test (`openapi-ws-and-events.test.js:10-41`) to actually supply >100 operations and assert the cap.
  - Add real WebSocket exchange, binary `maxBytes`, `blockedLocalPorts`, and schema validation tests (`openapi-ws-tools.js:269-325, 345-363, 656-724`).
  - Lift `credential-store.js` branch coverage from **41.89%** above **75%** (`allowedOrigins`, secret extraction, delete/update, referencing-connection denial).
  - Add real local loopback stdio/HTTP transport tests for `mcp-federation.js:782-882, 892-935` instead of mock-only tests.
  - Replace `setTimeout(30)` (`mcp-federation.test.js:361`) and `setTimeout(25)` (`oauth.test.js:65-74`) with deterministic barriers; replace raw `mkdtemp`/`rm` with shared temp-dir helper; move `emitDownloadEvent` test out of `openapi-ws-and-events.test.js:7, 72-82`; replace brittle 42 flat `html.includes(...)` assertions in `connector-dashboard.test.js` with structured DOM/attribute checks; replace hardcoded mock port literals with ephemeral `0`.
  - Optionally split the 1,429-line `connector-tools.test.js` and rename `stage4-*`/`stage5-*` milestone test files in a clean follow-up commit if low risk.
- **Acceptance criteria:**
  - Zero timer-based flakiness, zero hardcoded ports, zero misleading test titles.
  - `credential-store.js`, `mcp-federation-tools.js`, `openapi-ws-tools.js`, `mcp-federation.js`, `service.js`, and `inbound-webhook-queue.js` all meet `>= 75%` L/B/F coverage.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-connector/**' tests/local-connector/*.test.js`

### - [ ] Phase 5: Docs & Final Verification Sweep
- **Files:**
  - `README.md` or Local Connector docs (only where behaviour changed: YAML OpenAPI import, `items.*.id` projection, `credential_delete` `force` flag, remote-caller fail-closed semantics)
  - `spec/implementation-plan-local-connector-upgrade.md` (check off completed phases and record final baseline)
- **Specs:**
  - Run full Local Connector suite with coverage gates (`>= 75/75/75`), Prettier check, and `npm run check:invariants`.
- **Acceptance criteria:**
  - Full Local Connector suite green, coverage `>= 75%` L/B/F, diff strictly scoped to planned files.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-connector/**' tests/local-connector/*.test.js`
  - `npx prettier --check spec/implementation-plan-local-connector-upgrade.md`
  - `npm run check:invariants`

## Rollback & Risk Notes

- **Remote-caller fail-closed tightening:** Internal helpers or tests invoking `connector_run_task` without explicit `isLocalhost`/`isRemoteClient` fields will now be treated as remote and blocked unless `allowRemoteMcp` is enabled. Audit internal callers in Phase 1.
- **Shared CSS blast radius:** Changes to `src/shared/css/common.scss` (`.lmcp-tab-btn` coarse-pointer sizing) and `src/shared/mcp-app-base.css` (coarse-pointer targets, dark-mode contrast fallback) affect all services sharing those stylesheets; visually spot-check one other MCP App panel alongside Local Connector.
- **Rollback strategy:** Each phase is atomic and independently revertible via `git revert <sha>`. Keep `credential_delete` `force: true` opt-in so rollback does not alter stored credential schemas.
- **Pre-existing invariant note:** `npm run check:invariants` flags active plan count (`>4` in `spec/`) while read-only audit plans coexist; this is not a code defect from Local Connector.
