# Local MCP v1.3.0 — Comprehensive Audit & Remediation Plan

- **Baseline Commit:** `1d9d19e` (`v1.3.0`)
- **Audit Date:** 2026-12-20
- **Companion Patch:** `00248-phase1-p0-security.patch` (covers core Phase 1 P0 security & sidecar fixes across 12 files)
- **Scope:** Core backend & services (`src/shared/`, `src/local-*`, `bin/`, `*.bat`), deep-dive of `orchestrator.js`, `browser-agent.js`, `browser-proxy.js`, `meshcentral-manager.js`, `meshctrl-client.js`, `mdm-manager.js`, `mdm-client.js`, test suite (`tests/`, CI workflows), and dashboard/MCP App frontend UI/UX.

---

## 1. Core Codebase & Deep-Dive Findings

### 1.1 Security

#### High
1. **Cross-origin redirects leak custom `apiKey` headers** *(Fixed in `00248`)*
   - **Files:** `src/shared/ssrf-guard.js:637,772-781`, `src/local-connector/http-client.js:424`
   - **Issue:** `stripCrossOriginAuthHeaders` only stripped `authorization`, `cookie`, and `proxy-authorization`; custom API key headers (`X-API-Key`, etc.) survived cross-origin 3xx redirects.
   - **Remediation:** Pass injected header names via `stripAuthHeaders` into `pinnedFetch` and strip them on cross-origin hops.
2. **Saved Action `readOnly` and `requireApproval` overrides bypassed** *(Fixed in `00248`)*
   - **Files:** `src/local-connector/policy.js:437-438`, `src/local-connector/tools.js:144-156,1109-1118`
   - **Issue:** `enforcePolicyAndApproval` never forwarded `action` to `decide()`, and `connection_action_run` did not pass `action`.
   - **Remediation:** Thread `action` (and re-fetched `liveAction` post-approval) into both `decide()` calls.
3. **Unvalidated OAuth `extraAuthParams` can override PKCE and `state`** *(Fixed in `00248`)*
   - **Files:** `src/local-connector/connection-store.js:417-420`, `src/local-connector/oauth.js:122-138`
   - **Issue:** `extraAuthParams` was unvalidated and applied *after* standard OAuth/PKCE parameters.
   - **Remediation:** Reject reserved OAuth parameter keys and non-string/control-char values in `connection-store.js`, and apply `extraAuthParams` *before* standard OAuth params in `oauth.js`.
4. **`folder_create_preset` (`fromSuggested`) + `folder_run_preset` bypasses `shellEnabled` / `folder:shell`** *(Fixed in `00248`)*
   - **Files:** `src/local-folder/tools/preset-shell-tools.js:28-53,108-141,179-187`
   - **Issue:** Callers with `folder:write` could edit `package.json` scripts, register a suggested preset without `folder:shell` or `shellEnabled`, and execute arbitrary commands.
   - **Remediation:** Enforce `sec.shellEnabled` and `folder:shell` scope for both suggested and arbitrary preset creation.
5. **Approval `scopeKey` derivation bypass via first-URL regex & summary truncation** *(Deep-dive)*
   - **Files:** `src/local-browser/browser-proxy.js:1211-1219`, `src/local-browser/browser-agent.js:1120,1180-1188`
   - **Issue:** Regex-matching the first `https?://` URL in serialised args (or a 220-char truncated summary) lets an earlier benign URL hijack domain-scoped approvals for `browser_evaluate` or multi-URL calls.
   - **Remediation:** Derive `scopeKey` strictly from canonical structured `url` fields on navigation tools; default to per-tool/per-call or multi-origin keys for `browser_evaluate`, `browser_run_code`, and batches.
6. **Oversized SSE frames bypass `transformMcpResponsePayload` filtering** *(Deep-dive)*
   - **Files:** `src/local-browser/browser-proxy.js:2159-2163`
   - **Issue:** Buffers exceeding `MAX_TRANSFORM_RESPONSE_BYTES` flush raw untransformed bytes directly to the client, bypassing `readOnlyMode` and `disabledTools` filtering and corrupting SSE framing.
   - **Remediation:** Fail closed on oversized SSE frames (emit a JSON-RPC error event or abort the stream with an audit entry).
7. **Unauthenticated trust of internal `x-lmcp-localhost` / `x-lmcp-*` headers** *(Deep-dive)*
   - **Files:** `src/local-browser/browser-proxy.js:2695-2700` (and lines `1130,1409-1414,1861`)
   - **Issue:** While `gateway-server.js` and `local-browser/service.js` strip incoming `x-lmcp-*`, any local caller reaching `AuthProxyServer` directly with a valid path token can assert `x-lmcp-localhost: 1` to invoke operator-only tools (`browser_app_decide_approval`, `browser_app_set_read_only`).
   - **Remediation:** Require a per-boot random internal shared secret header (compared with `crypto.timingSafeEqual`) before trusting `x-lmcp-*`.
8. **Unvalidated `requestHost` allows Host-header redirection of live MeshCentral share bearer URLs** *(Deep-dive)*
   - **Files:** `src/local-desktop/meshctrl-client.js:163-174,253-258`
   - **Issue:** When `externalHost` is unset, `rewriteShareUrl()` writes an arbitrary HTTP `Host` header into `https://.../?share=<bearer-token>` without an allowlist.
   - **Remediation:** Validate `reqHostname` against an explicit allowlist (`127.0.0.1`, `localhost`, `[::1]`, host LAN IPs, or configured `externalHost`) and strict IP/RFC 1123 syntax.
9. **Host-pinning bypass and missing CLI flag-injection guards in `MeshCtrlClient`** *(Deep-dive)*
   - **Files:** `src/local-desktop/meshctrl-client.js:711-728,760-762,821-825,836-840,869-873,937-941`
   - **Issue:** `createShare`, `listShares`, `sendToast`, `getDeviceInfo`, and `listEvents` accept arbitrary `nodeId` without verifying host-pinning, and do not reject leading `-` on `nodeId`, `guestName`, `message`, or `title`.
   - **Remediation:** Enforce local-host node verification on all methods and reject leading `-` via an `assertSafeCliArg` helper.
10. **Full parent `process.env` inherited by MDM sidecar and CLI subprocesses** *(Deep-dive)*
    - **Files:** `src/local-download/mdm-manager.js:139-147`, `src/local-download/mdm-client.js:723-728`
    - **Issue:** Leaks parent secrets/API keys to `misterdownloadmanager`, `misterdownloadmanager-cli`, `yt-dlp`, and `ffmpeg`.
    - **Remediation:** Build a minimal allowlisted environment plus explicit `MDM_*` variables.
11. **One failing share revocation aborts revocation of all remaining active bearer links** *(Fixed in `00248`)*
    - **Files:** `src/local-desktop/meshcentral-manager.js:712-723`
    - **Issue:** Missing per-item `try/catch` inside the revocation loop left subsequent remote-desktop share links active on shutdown/restart.
    - **Remediation:** Catch per-share errors and continue revoking all remaining share IDs.

#### Medium
- **`apiKey` header name skips forbidden-header checks and allows duplicate-case headers** *(Fixed in `00248`)* (`src/local-connector/connection-store.js:69,389-391`, `src/local-connector/http-client.js:424`).
- **OAuth 2.1 server hardening** *(Partially fixed in `00248`: `response_type=code`, `timingSafeEqual` PKCE, `capMap` on client promotion)* (`src/shared/oauth-server.js:722-753,850-875,1044,1068-1089,1167-1172`): Remaining work — require `client_id` binding on refresh, tighten 30s refresh reuse grace window, and add per-authorisation CSRF token on `POST /oauth/authorize/complete`.
- **POSIX `forceKillPidIfNameMatches` matches `args=` substring instead of `comm=`** (`src/shared/force-stop.js:143-148`).
- **Wildcard CORS on non-OAuth gateway routes & `server.requestTimeout = 0`** (`src/shared/gateway-server.js:120,174-190`).
- **Unvalidated `cwd` in `runTerminalPreset`** (`src/shared/orchestrator.js:980-1001`): Canonicalise via `fs.realpath` and restrict to approved workspace roots.
- **Missing post-approval policy re-check in `runExtract` and `runScrollCapture`** (`src/local-browser/browser-agent.js:2361-2453,2575-2670`).
- **Incomplete secret redaction in `redactSecretsInText`** (`src/local-browser/browser-agent.js:580-596`): Add JSON-escaped and HTML-entity-encoded variants.
- **Short-hostname prefix matching allows cross-domain MeshCentral device misidentification** (`src/local-desktop/meshcentral-manager.js:324-334`, `src/local-desktop/meshctrl-client.js:101-114,643-648`).
- **Missing path-traversal / separator / leading-`-` validation on `opts.name` in `MdmCliClient.videoGet()`** (`src/local-download/mdm-client.js:947-952`).
- **Payload can overwrite `endpoint.token` in `MdmIpcClient._sendRawOnce()`** *(Fixed in `00248`)* (`src/local-download/mdm-client.js:301`).
- **Log redaction gap in `redactMeshCentralLog()`** (`src/local-desktop/meshcentral-manager.js:92-103`): Also scrub `--loginkey`, `Cookie`/`Set-Cookie`/`Authorization`, and JSON secret fields.

---

### 1.2 Bugs, Reliability, Performance & Connectivity

#### High
- **`MdmManager.restart()` never incremented `_stopGeneration`** *(Fixed in `00248`)* (`src/local-download/mdm-manager.js:977-1001`).
- **Unguarded `this._killTree(pid)` in `MeshCentralManager._stopUnlocked()` strands stale running state** (`src/local-desktop/meshcentral-manager.js:1228-1256`): Move state cleanup into `finally` and guard `_killTree`.

#### Medium
- **`local-connector/tools.js` silently drops `timeoutMs`, `maxResponseBytes`, and webhook override params** across 6 handlers (`596-602,629-642,664-670,699-706,737,780-787,863,944-957,1004-1006,1029-1043,1083,1122-1135`).
- **`enforcePolicyAndApproval` burned rate-limit before approval and re-checked stale `conn`** *(Fixed in `00248`)* (`src/local-connector/tools.js:163,174,193-202`).
- **`connection_paginate` and `connection_batch_call` can overshoot `aggregateCap`** (`src/local-connector/tools.js:765-787,913-958`): Pass `maxBytes: Math.min(perRequestCap, remainingBytes)`.
- **`rateLimitPerMin` Zod max `6000` vs store clamp `600`** (`src/local-connector/tools.js:323,368`, `connection-store.js:451`).
- **`pinnedFetch` retries next resolved IP on timeout/abort/`maxBytes` overflow** (`src/shared/ssrf-guard.js:660-681`): Restrict IP failover strictly to pre-response TCP/TLS connection errors.
- **`McpSseSessionManager.add` can fire `onClose` up to 3x and ignores `res.write()` backpressure** (`src/shared/mcp-transport.js:129-158,189,210`).
- **`killProcessTree` timer leak race** (`src/shared/force-stop.js:225-242`): Guard callback with `if (settled) return;`.
- **`cloudflare-manager.js` false-positive active state after 1500ms, premature kill on transient `ERR Failed`, and unbounded binary download** (`src/shared/cloudflare-manager.js:149-165,349,360-367`).
- **`orchestrator.js` `start()` lacks concurrency/re-entrancy guard** (`src/shared/orchestrator.js:3380-3385`).
- **`_performStop()` disables tunnel even when `_funnelOwned` is `false`** (`src/shared/orchestrator.js:3769-3777`).
- **Unserialized tunnel mutations across `applySettings`, `setFunnelEnabled`, and `setTunnelProvider`** (`src/shared/orchestrator.js:703-722,2110-2136,2756-2776`).
- **LLM loop stuck-state and `isError` reporting gaps in `browser-agent.js` `runTask`** (`src/local-browser/browser-agent.js:2897,3100-3114,3391-3398,3510-3516`).
- **Legacy SSE `rewriter` stream leak and `_legacySseSessions` eviction/delete race** (`src/local-browser/browser-proxy.js:1760-1766,1886-1949`).
- **`_activeAgentByRequestId` collision on reused JSON-RPC `id`** (`src/local-browser/browser-proxy.js:1472-1479,3089-3095,3341-3343`).
- **Orphan MDM instance ignoring `requestExit()` is never killed before spawning replacement** (`src/local-download/mdm-manager.js:509-544,566-578`).
- **`MdmManager` emits spurious `'stopped'` state during `restart()`** (`src/local-download/mdm-manager.js:802-804`).
- **Intermediate progress event with `event.path` overwrites `doneEvent` in `videoGet()`** (`src/local-download/mdm-client.js:1063-1064`).
- **Off-by-one crash-recovery threshold** (`meshcentral-manager.js:766` `> 5` vs `mdm-manager.js:615` `>= 5`).
- **Concurrent `downloadAgent()` calls delete each other's files** (`src/local-desktop/meshctrl-client.js:1078-1087`).
- **MeshCentral readiness check is TCP-only (port collision false positive)** (`src/local-desktop/meshcentral-manager.js:194-248,974-979`).

#### Low
- `resizeDesktopWindow` on Linux ignores `AbortSignal` (`src/local-desktop/tools.js:293-308`).
- `restart.bat:6` hardcodes `%USERPROFILE%\.local-mcp\last-build-error.json` instead of honouring `LOCAL_MCP_DATA_DIR` / `LBM_DATA_DIR`.
- `cloudflare-manager.js:418-421` nulls `_child` before exit.
- `pty-manager.js:191-193,290-302` O(N) `Buffer.byteLength` and `getSession()` full scan.
- `local-connector/policy.js:278-297,516-561` uncached `compilePathGlob` (multi-`**` backtracking) and unbounded `TokenBucketLimiter._buckets`.
- Unguarded `sseTargetRes.write()` and missing SSE keepalive in `browser-proxy.js:3003-3311`; un-unref'd `deadlineTimer` (`browser-agent.js:2814`) and polling timers (`meshcentral-manager.js:242,745`); per-attempt `busy` retry timeout without total budget (`mdm-client.js:476-524`); `stat`+`readFile` TOCTOU on `ipc.json` (`mdm-client.js:209`); unvalidated `installFlags`/`agentType` (`meshctrl-client.js:1073,1089-1092`).

---

## 2. Test Suite Audit Summary

- **Baseline:** 133 `src/**/*.js` files, 102 `tests/**/*.test.js` files (34,349 lines, 532–556 cases), 71 `setTimeout`/sleep hits across 21 files, 26 `process.env` mutations across 6 files, only **1/102** files importing `tests/helpers/test-utils.js`.
- **High-priority fixes:**
  1. Remove host `~/.local-mcp` mutation (`tests/shared/tui-folder-navigator.test.js:43-44`).
  2. Fix missing `screen_ocr` assertion and silent Linux pass (`tests/security/code-review-regressions.test.js:640-649`).
  3. Replace silent symlink `catch` passes with `t.skip()` (`download-tools.test.js:228-234`, `tui-folder-navigator.test.js:46-51`).
  4. Add real behavioural tests for `ssrf-guard.js` `pinnedFetch` (allowed requests, redirects, custom auth header stripping, no-retry-on-timeout) and `preset-runner.js` child-tree kill/timeout.
  5. Consolidate duplicated helpers (`getFreePort`, `mkUrl`, `rawReq`, `createFakeChild`, `withTempDir`) into `tests/helpers/test-utils.js` and prefer `server.listen(0)` over `getFreePort()`.
  6. Replace blind `setTimeout` sleeps (notably `sdk-conformance.test.js`, `dashboard-server.test.js`, `playwright-manager.test.js`) with event-driven latches so `--test-timeout` can drop from `90000` to `30000`.
  7. Replace brittle HTML substring/regex checks with `linkedom` DOM assertions and migrate `code-review-fixes.test.js` / `code-review-regressions.test.js` into owning module tests.
  8. Add unit tests for `rest-router.js`, `local-connector/presets.js`, `tunnel-health-monitor.js` timers, concurrent OAuth code/refresh redemption, and an end-to-end `Orchestrator` ↔ `DashboardServer` connector test. Align CI matrix (`Node 22 + 24`, consistent `--test-timeout`).

---

## 3. Dashboard & MCP App Frontend UI/UX Audit Summary

- **Verified Clean:** 0 undocumented static `/api/*` routes, 0 broken frontend-to-backend endpoints, 0 native dialogs, 0 clipboard bypasses, `innerHTML = 0` across all 6 MCP App panels.
- **High-priority fixes:**
  1. Replace destructive `cur.replaceWith(next)` on `/` with shared Idiomorph morphing (`src/shared/shared-dashboard-view.js:702-716`), and add `dialog[open]` + multi-`<details>` guards in `service-dashboard-helpers.js:1507-1545`.
  2. Fix WCAG AA contrast failures on `.btn.primary` (4.10:1) and `.btn.danger:hover` (3.76:1) and add `color-scheme: dark` on `:root` (`src/shared/css/common.scss:4-21,349-366`).
  3. Fix `local-browser` parity traps: pass `paused` prop to `renderDashboardShell` (`dashboard-ui.js:1150-1157`), switch hardcoded audit transport blocklist (`dashboard-ui.js:1044`) to allowlist (`tr && tr !== 'browser'`), eliminate `renderToolTogglesHtml.toString()` (`dashboard-ui.js:578`), and plan migration to `src/local-browser/dashboard-view.js`.
  4. Extract `sendHtml()` in `dashboard-server.js` (restoring CSP on `/connector/oauth/start` 400 error); share `lmcpMaskConnectorUrl` (including `openapi.json`) and `resolveServiceStatusPill`; use `dashboard-datetime.js` for settings export (`shared-dashboard-view.js:1065`); bump `mcp-app-shell.js:238` version to `1.3.0`; add dark-mode fallback and `textarea`/`search`/`password` styles to `mcp-app-base.css`; add listbox keyboard navigation in `dashboard-playground.js` and `aria-pressed` in `dashboard-api-docs.js`; remove dead wrappers (`renderApiDocsView`, `renderPlaygroundView`, `safeParseEvent`).

---

## 4. Phased Implementation Roadmap

| Phase | Priority | Focus | Status |
|---|---|---|---|
| **Phase 1A** | P0 | Core security & sidecar fixes (`ssrf-guard`, `local-connector`, `preset-shell-tools`, `oauth-server`, `meshcentral-manager`, `mdm-client`, `mdm-manager`) | **Completed (`00248`)** |
| **Phase 1B** | P0 | Deep-dive security fixes (`browser-proxy` `scopeKey` & SSE fail-closed, `browser-agent` `scopeKey` & post-approval policy re-check, `meshctrl-client` host allowlist/host-pinning/CLI guards, `meshcentral-manager` `_killTree` teardown guard, `mdm-*` minimal spawn env & `opts.name` validation, plus `x-lmcp-*` shared secret, `oauth-server` CSRF token, and `gateway-server` CORS/timeout) | **Completed (`00249`, `00255`)** |
| **Phase 2** | P1 | Functional bugs, reliability & connectivity (`local-connector` params/aggregateCap/rateLimit, `ssrf-guard` connect-only IP retry, `mcp-transport` idempotent SSE close, `force-stop` timer/comm, `cloudflare-manager` stop `_child` guard, `orchestrator` start lock & `_funnelOwned` gate, `browser-agent` loop circuit-breaker/unref, `browser-proxy` SSE cleanup, `meshcentral` timers/crash limit, `local-desktop` AbortSignal, `restart.bat` data dir) | **Completed (`00250`)** |
| **Phase 3** | P2 | Dashboard UI/UX, WCAG contrast (`.btn.primary`/`.btn.danger:hover`), `color-scheme: dark`, `mcp-app-base.css` dark fallback & inputs, Idiomorph on `/` + `dialog[open]`/multi-`<details>` guards, `/browser` `paused` & allowlist, CSP on OAuth error HTML, `aria-pressed`, `escapeUi` `'`, shared `lmcpMaskConnectorUrl`, local export date, MCP App `1.3.0` | **Completed (`00251`)** (deferred: `/browser` migration to `dashboard-view.js`, dead wrapper removal, listbox arrow nav) |
| **Phase 4** | P3 | Test suite stabilisation (isolated `~/.local-mcp` test, `screen_ocr` + Linux window ID assertions, `t.skip()` on symlinks, `pinnedFetch` redirect/maxBytes & `spawnWithTreeTimeout` timeout tests, `withTempDir` helper, `test:coverage` timeout, CI Node 22+24 matrix) | **Completed (`00252`)** (deferred: broad `linkedom` migration & sleep-to-latch refactors across remaining 80+ files) |
| **Phase 5** | P4 | Performance polish (`pty-manager` O(1) lookup/incremental bytes, `policy.js` glob cache & bucket eviction, warm OCR worker pool, parallel `read_slices` & `download_add_batch` validation, 2s `listDevices` cache, pre-parsed `parseMcpRpcSummary`) + 6 new batch tools + CI fixes | **Completed (`00254`, `00256`)** |

### Verification Commands (Run Locally on Node 24)
```bash
git am 00248-phase1-p0-security.patch
npm run format && npm run build && npm run lint && npm run typecheck && npm run ci
```
