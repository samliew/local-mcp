# Comprehensive Code, Test Suite & Dashboard UI/UX Audit — Implementation Plan

## Goal Description

Address all verified bugs, security vulnerabilities, reliability/platform issues, performance/connectivity flaws, test-suite defects/noise, dashboard UI/UX inconsistencies/duplications, and CI/tooling mismatches identified during a full repository audit of `@samliew/local-mcp` (v1.2.0, 77.5k lines across `src/`/`bin/`/`scripts/`, 148 test files / 32.3k lines).

### Audit Summary Scorecard

| Area | Critical | High | Medium | Low | Highlights |
| --- | :---: | :---: | :---: | :---: | --- |
| Core Runtime, Security & Connectivity | 0 | 4 | 18 | 19 | Quick Tunnel HEAD 404 loop, OAuth Master Token privilege escalation, Control Center/Operator authz bypass, `isSameMachineRequest()` fail-open + 5 routes |
| 5 Sub-Services & Task Agents | 0 | 8 | 24 | 10 | Truncate-before-redact secret leak, post-approval & `preAuthorized` policy bypasses, Legacy SSE cancel mismatch, 40 missing `zodSchema`s, unawaited `killChildProcessTree`, fail-open Terminal approval, unscrubbed PTY env |
| Recent Commits (00215–00222) & CI/Tooling | 0 | 2 | 6 | 5 | `force-stop.js` dead `taskkill` catch & Linux 15-char truncation, `stop.bat` empty-name wildcard & hardcoded data dir, `process-registry.js` PID-reuse delete race, Node 22 vs 24 mismatch, duplicate CI steps |
| Dashboard UI/UX & MCP Apps | 0 | 6 | 25 | 18 | Dead Regenerate tunnel button, `'cautious'` vs `'careful'` enum mismatch, unstyled `.pill.bad`, missing confirms on 2 risky toggles, `#cf-token` input autosave, SSE wiping task-agent fallback lists, ~250L audit-formatter duplication |
| Test Suite Quality & Coverage | 0 | 3 | 10 | 6 | 4 literal copy-paste `unified-mcp-coverage*.test.js` files, 9 pure-noise/duplicate files, 3 stacked bugs in `tools-coverage2.test.js`, missing `.flush()` & hardcoded ports, zero tests for 3 new preset HTTP routes & `preset-runner.js` |

> [!NOTE]
> **Verified Sound Areas (No Changes Needed):** `ssrf-guard.js` IPv4/IPv6/DNS-pinned undici Pool & `pinnedProbe` redirect safety; `path-safety.js` blocklist; `keyring-store.js` SHA-256 + `timingSafeEqual` verification; `rate-limiter.js` rightmost-XFF parsing; `tailscale-manager.js` conflict-safe surgical off; `archive.js` Zip-Slip/symlink/CRC/cap guards; `mdm-installer.js` stream close-before-rm & binary backup/rollback; `mdm-client.js` `_pendingKills` tracking; dashboard `font-size >= 12px`, `font-weight <= 500`, zero raw `confirm()`/`alert()`/`prompt()`, zero inline `<style>` in dashboard views, clean `dashboard-clipboard.js` / `dashboard-datetime.js` adoption, and 83/83 `api-docs-catalog.js` route parity.

---

## User Review Required

> [!IMPORTANT]
> **1. Node.js Engine Version Target (22 vs 24)**
> `package.json:40` requires `"engines": { "node": ">=24.0.0" }` and `.github/workflows/release.yml:22` runs Node 24, whereas `.github/workflows/ci.yml:18`, `.github/workflows/pages.yml:33`, `AGENTS.md`, `spec/rules.md`, and `spec/architecture.md` target Node 22 (and this VM runs v22.23.5). Because `node:sqlite` (`DatabaseSync`) is unflagged in Node 22.13+/24, please confirm whether to standardize on `>=22.13.0` / Node 22 or upgrade CI/docs/Pages to Node 24.

> [!WARNING]
> **2. Scrubbing `process.env` in Interactive PTY Sessions (`local-terminal`)**
> `src/local-terminal/pty-manager.js:331, 375, 547` passes full `process.env` (including `*_API_KEY`, `*_TOKEN`, `LOCAL_MCP_*`) to `node-pty`, fallback spawn, and `execOneShot`. Scrubbing via `buildScrubbedEnv()` is strongly recommended for security, but could hide an env var a developer intentionally expects inside an interactive terminal. Plan default: always scrub `execOneShot` and scrub sensitive keys in PTY sessions (optionally gated by a setting if you need raw inheritance).

> [!CAUTION]
> **3. Opt-in LAN Dashboard Authentication (`dashboardLanEnabled`)**
> When `dashboardLanEnabled = true`, any IP matching the default RFC1918/Tailscale/ULA/link-local allowlist can currently call `GET /api/settings/export?includeSecrets=1`, `POST /api/terminal/input`, `POST /api/token/rotate`, and `POST /api/shutdown` without auth. Plan proposes blocking `includeSecrets=1` and non-loopback `terminal/input` / `shutdown` / `token/rotate` by default (or adding a LAN bearer/session token) alongside fixing IPv6 CIDR/bracket matching.

> [!NOTE]
> **4. Scope of Phase 5 (UI Deduplication) & Phase 6 (Test Consolidation)**
> Phase 5 (`audit-formatter.js` ~250L sharing, migrating `local-browser/mcp-app/` onto `mcp-app-base.css`/`mcp-app-shell.js`, migrating `/browser` and `/folder` onto shared dashboard helpers) and Phase 6 (merging ~40 `*-coverage*.test.js` files into canonical test files) are larger structural refactors with zero intended behavior change. Confirm whether to execute them in this pass or defer Phase 5 to a dedicated refactor PR after Phases 1–4 + 6.

### Open Questions (Resolved)

1. **Node target (Resolved — Option 1):** Standardize on Node 22 (`>=22.13.0`) across `package.json` and `.github/workflows/release.yml` (matching `ci.yml`, `pages.yml`, `AGENTS.md`, `spec/rules.md`, and `spec/architecture.md`).
2. **LAN dashboard hardening (Resolved — Option 1):** Block `GET /api/settings/export?includeSecrets=1`, `POST /api/terminal/input`, `POST /api/token/rotate`, and `POST /api/shutdown` outright for non-loopback LAN clients (loopback-only), alongside fixing IPv6 CIDR/bracket matching.
3. **Interactive PTY env (Resolved — Option 1):** Always scrub both `execOneShot` and interactive PTY sessions with `buildScrubbedEnv()` (no raw-inheritance toggle).
4. **Dashboard section order (Resolved — Option 2):** Keep primary widgets before Security Settings across all service pages (and update the `local-download/dashboard-view.js:7` docstring and spec); on `/terminal`, order sections **Telemetry → Terminal Sessions → Command Presets → Security Settings** (then Live Terminal).
5. **Phase 5 & coverage-file merges (Resolved — Option 1):** Ship **Phases 1–4**, **high-priority Phase 6** (delete noise files, fix broken/flaky tests, add missing preset & regression tests), and **Phase 7** in this pass. **Defer Phase 5** (UI deduplication) and full `*-coverage*.test.js` merging to a dedicated follow-up refactor pass.

---

## Proposed Changes

### Phase 1 — Critical Security & Auth Boundary Fixes

High-severity security vulnerabilities, fail-open approval paths, privilege escalation, and secret-redaction leaks.

#### `[MODIFY]` `oauth-server.js`

- **Propagate Master Key restrictions (`:862-887`):** Persist `allowedServices`, `toolProfile`, `allowedTools`, and `dynamicTools` on `AuthCodeRecord`, `OAuthAccessTokenRecord`, and `OAuthRefreshTokenRecord` when approving with a Master Key (instead of dropping tool-level restrictions).
- **Support `HEAD` on discovery (`:570-573`):** Match `method === 'GET' || method === 'HEAD'`, omitting the JSON body on `HEAD` (fixes Phase 2 Quick Tunnel loop as well).
- **OAuth DoS & minor hardening (`:634-657, 703, 709-751, 789, 1148-1161`):**
  - Separate `pendingClients` from verified clients with oldest-entry eviction so unverified DCRs cannot exhaust `MAX_CLIENTS` and lock out legitimate clients.
  - Coalesce/rate-limit desktop notifications for pending auth requests.
  - Validate S256 `code_challenge` format (43-char base64url).
  - Call `recordFailure()` on invalid status secret (`:789`).
  - Display `redirectUri` in the consent HTML (`:1148-1161`).

#### `[MODIFY]` `gateway-server.js`

- **Propagate OAuth tool restrictions (`:399-404`):** Populate `allowedServices`, `toolProfile`, `allowedTools`, and `dynamicTools` from `oauthRes.record` into `authContext`.
- **Audit denied scopes (`:384-443`):** Record an audit entry on scope-denied 403 responses.
- **Request timeout (`:113`):** Pass explicit body read timeout (e.g., `30_000` ms) to `readBoundedBody()` instead of leaving slowloris POSTs open indefinitely with `server.requestTimeout = 0`.

#### `[MODIFY]` `unified-mcp.js`

- **Control Center & Operator authz + audit (`:1011-1059, 1226-1233, 1307-1316`):**
  - Enforce `_isToolAllowedByProfile()` on both `CONTROL_CENTER_PANEL_TOOLS` and `LOCALHOST_OPERATOR_TOOLS` in `tools/call` and filter them in `tools/list`.
  - Filter remote Control Center services and global settings payloads by `allowedServices`/scopes (or restrict Control Center exposure appropriately).
  - Emit audit log entries for all `lmcp_*` tool calls and unknown/unauthorized tool probes.
- **Allowlist `sanitizeOperatorSettingsPatch()` (`:333-340`):** Replace `servicesOut[svcId] = { ...svcVal }` with an explicit per-service allowlist (`enabled`, `readOnly`, `disabledTools`, `enableOpenApi`, etc.) so callers cannot tamper with `binaryPath`, `mounts`, `shellEnabled`, `lanOnly`, `allowDestructivePower`, `blockInternalUrls`, or `approvalRequired`.
- **Fix `parseBridgedMcpResponse()` fallback (`:408-432`):** Stop returning an unrelated SSE notification when the response matching `expectedId` is missing.
- **Remove hardcoded dashboard port (`:1043`):** Read the configured/bound dashboard URL instead of `'http://127.0.0.1:8933'`.

#### `[MODIFY]` `rate-limiter.js`

- **Fail closed in `isSameMachineRequest()` (`:67-87, 107-141`):** Return `false` whenever `x-forwarded-for` contains a non-IP/malformed rightmost token or `x-forwarded-proto` is present (never fall back to `127.0.0.1` peer address when proxy headers are present).

#### `[MODIFY]` `dashboard-server.js`

- Replace 5 `isLoopbackIp` checks with `isSameMachineRequest(req)` at `:1983-1985`, `:2002-2004`, `:2105-2108`, `:2139-2141`, `:2179-2181` (`install-agent`, `uninstall-agent`, `download/install`, `download/update-helpers`, `download/pick-folder`).
- **Pause/enabled gate on Playground (`:970-1006`):** Return 503 from `POST /api/playground/invoke` when global Pause Kill-Switch is active or target service is disabled/stopped.
- **IPv6 CIDR & LAN guard (`:242-256, 1074-1088, 1196-1213, 1414-1420, 2270-2292`):** Strip brackets from IPv6 literals, implement IPv6 CIDR matching in `isAllowedDashboardClientIp()`, and enforce the approved LAN restriction for sensitive routes (`includeSecrets=1`, `terminal/input`, `token/rotate`, `shutdown`).
- **Redact global error responses (`:2295-2301`):** Pass `err.message` through `redactToken()` / inline credential redaction before returning JSON.
- **CSP hardening (`:30-31`):** Add `base-uri 'self'; form-action 'self'; object-src 'none'` to `DASHBOARD_HTML_CSP` and send `Referrer-Policy: no-referrer`.

#### `[MODIFY]` `http-utils.js`

- **Body read timeout (`:102-162`):** Add optional `timeoutMs = 30_000` parameter to `readBoundedBody()`, rejecting with a 408 error and destroying the stream if stalled.

#### `[MODIFY]` `mcp-service-base.js`

- **SSE `/messages` owner verification (`:928-933`):** Compute `callerIdentity` before looking up `sseSessionId` and return 403/404 if `owner && owner !== callerIdentity`.
- **Active secret redaction (`:791-805, 823-837`):** Pass active keyring tokens into `formatAuditArgs()` / `this._auditLog?.record(...)`.
- Pass timeout to `readBoundedBody()` (`:910`), use `crypto.randomUUID()`-safe IDs, remove abort listener in `finally` (`:767`), cap `_sessionLogLevels` (`:726`), guard final SSE `res.write()` (`:1043-1046`), and include `DEFAULT_SECURITY_HEADERS` on 202 (`:1051`).

#### `[MODIFY]` `keyring-store.js`

- **Prevent silent data loss in `ensure()` (`:155-186`):** On unexpected I/O error, throw instead of overwriting `keys.json`; on corrupt JSON, back up to `keys.json.corrupt.<timestamp>` before regenerating.
- **Extend path-token redaction regex (`:66`):** Include `/openapi.json/<token>` alongside `/(mcp|sse|messages)/<token>`.

#### `[MODIFY]` `audit-log.js` & `audit-store.js`

- Expand URL query/hash redaction (`audit-log.js:69`): Redact `access_token`, `apikey`, `api_key`, `auth`, `secret`, `password`, `code`, and strip `#hash` fragments.
- Clear pending queue in `AuditLog.clear()` (`:415-425`): Clear `this._pendingLines` so microtask-queued pre-clear entries cannot flush back to disk after clearing.
- Periodic pruning (`audit-log.js:304-308, audit-store.js:300-305`): Add an `.unref()`ed daily prune timer.
- Restrict `audit.db` permissions (`audit-store.js:72`): `chmod(dbPath, 0o600)` on open/create.
- In-memory `query()` parity (`audit-log.js:529-560`): Apply `service`, `from`, `to`, and `argsPayload` filters when SQLite is absent.

#### `[MODIFY]` `task-agent-runner.js`

- Redact active keyring secrets before LLM (`:20-25`): Accept optional `activeSecrets` in `sanitizeToolOutputForLlm()` and run `redactToken()` alongside `redactInlineCredentials()`.

#### `[MODIFY]` `browser-agent.js` & `browser-proxy.js`

- Fix truncate-before-redact (`browser-agent.js:1120, 1313`):

```js
// Before
const redactedSummary = redactSecretsInText(
  JSON.stringify(rawArgs).slice(0, 220),
  secrets,
  activeToken,
);

// After
const redactedSummary = redactSecretsInText(
  JSON.stringify(rawArgs),
  secrets,
  activeToken,
).slice(0, 220);
```

- Re-check policy after approval wait (`browser-proxy.js:1217-1273, browser-agent.js:1214-1224`): Re-run `evaluateToolCallPolicyAsync` / `_getEffectivePolicy()` (`readOnlyMode`, `disabledTools`) after `approvalQueue.requestApproval()` resolves.
- Live policy check on `preAuthorized: true` (`browser-agent.js:958-1026`): Re-check live `readOnlyMode` and `disabledTools` inside `_executeGuardedTool()` even when `preAuthorized` is `true` (without re-prompting approval).
- Use `Object.create(null)` for secrets maps (`browser-agent.js:1799, 2700`).
- Redact fallback navigation errors & `params.uri` (`browser-agent.js:2084, 2197, 2460; browser-proxy.js:2493, 2540`).

#### `[MODIFY]` `local-terminal/service.js` & `pty-manager.js`

- Fail closed when `approvalQueue` is missing (`service.js:264`): Throw when `this.approvalRequired && !this._approvalQueue`.
- Scrub `process.env` (`pty-manager.js:331, 375, 547`): Use `buildScrubbedEnv()` from `src/shared/preset-runner.js` (per Open Question 3 for interactive PTYs).

#### `[MODIFY]` `local-desktop/tools.js`

- Fail closed on `window_focus`/`window_resize` (`:590, 635`): Throw if approval is required and `ctx.requestApproval` is absent.

#### `[MODIFY]` `local-download/task-agent.js`, `mdm-client.js`, `policy.js` & `ssrf-guard.js`

- `download_run_task` inner guardrails (`task-agent.js:79-83, 85, 131, 163`): Re-check `deps.getReadOnly()` after outer approval resolves; query `deps.getDisabledTools?.()` live per tool call; route inner approval through `baseCtx.requestApproval` bound to `deadline.signal`.
- Redact error URLs (`mdm-client.js:1114, 1118; policy.js:246, 268, 279-280; ssrf-guard.js:271`): Run error text through `redactMdmLog` / URL query+hash+credential stripping before throwing; redact `rawUrl` in `ssrf-guard.js:271`.
- `pinnedProbe()` error handling (`ssrf-guard.js:820-829`): Fail closed on DNS/network redirect errors instead of falling back to `head.result`.

---

### Phase 2 — Connectivity, Process Lifecycle & Platform Reliability Fixes

#### `[MODIFY]` `tunnel-health-monitor.js`

- Align `_probeUrl` reset at `:284` with `/.well-known/oauth-authorization-server` (`:187`), and pair with `oauth-server.js` `HEAD` support (Phase 1) to eliminate the infinite ~90s Quick Tunnel kill/regenerate loop.

#### `[MODIFY]` `browser-proxy.js`

- Fix Legacy SSE `notifications/cancelled` key (`:1379-1380` vs `:2948-2950`): Use `clientSessionId ?? mappedSessionId ?? legacySseSessionId ?? clientIp` consistently.
- Prevent hung upstream SSE POST (`:2053-2072`): Attach `upstreamRes.once('close', ...)` settling with error if `!settled && !upstreamRes.complete`.
- Add backpressure to Legacy SSE `msgTransformer` (`:1656-1695`): Mirror `_forwardBufferedMcpPost`'s `pendingFrames` pause/resume cap.
- Cancel stale-session recovery on disconnect (`:2131`): Thread an `AbortController` tied to `res.once('close')`.
- Audit/telemetry on batch rejection (`:1401-1428`), remove duplicate `_buildInjectedTools()` (`:2237-2256`), scope `_lastInitBody` per session/client (`:1285-1304, 2127`), and update JSDoc (`:2814`).

#### `[MODIFY]` `force-stop.js`

- Windows `taskkill` fallback (`:10-15, 143-154`): Allow `killProcessTree` / `forceKillPidIfNameMatches` to detect non-zero exit (pass an exec helper returning `{ ok, stdout }` or reject on error) so `process.kill(pid, 'SIGKILL')` fallback is actually reachable and `forceKillPidIfNameMatches` does not return `true` when `taskkill` fails.
- Linux 15-char `comm=` truncation (`:119-121`): Compare against `ps -p <pid> -o args=` (or `/proc/<pid>/cmdline`, falling back to `expected.slice(0, 15)` on `comm=`) so `misterdownloadmanager` (21 chars) matches on Linux.
- POSIX `SIGKILL` escalation (`:179-190`): Do not cancel `fallbackTimer` in `tree-kill`'s `SIGTERM` callback; poll `process.kill(pid, 0)` until exit or escalate to `SIGKILL`.
- Tighten `parseNetstatListeners` (`:31`): Avoid treating non-listening `BOUND`/`CLOSED` sockets with `0.0.0.0:0` as listeners.

#### `[MODIFY]` `process-registry.js`

- Prevent PID-reuse deletion race (`:82-91, 126-133`): Tag each entry with a monotonic token/symbol (or object reference) so a delayed `close` event from an older child cannot delete a newer entry that reused the same PID.
- Empty `meta.name` fallback (`:107-109`): Use `meta.name || spawnfile` instead of `??`.
- Clean up listeners on unregister (`:111-116`): Detach `exit`/`close`/`error` listeners once any fires or `unregister()` is called.

#### `[MODIFY]` `preset-runner.js` & `preset-shell-tools.js`

- Reuse `killProcessTree()` / return Promise (`preset-runner.js:36-64, preset-shell-tools.js:89-96, 457, local-folder/service.js:286`): Replace fire-and-forget `killChildProcessTree` with an awaited Promise (clear `forceTimer` when child exits) and await it in `stopAllJobs()`, `stop_job`, and `LocalFolderService.stop()`.
- Guard `appendChunk` after settled (`preset-runner.js:114-124`).
- Fix Windows `PATH` lookup order (`preset-runner.js:160-169`): Skip `./CWD` entries, check `.exe` ahead of `.cmd`/`.bat` in the same directory (respecting `PATHEXT`), and return the resolved absolute path for `.cmd`/`.bat` shims.
- Preserve full stderr on failed checks in `outputMode: 'full'` (`preset-runner.js:249-278`).
- Broaden `buildScrubbedEnv()` (`preset-runner.js:19-23`): Also strip exact `API_KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PRIVATE_KEY`, `ACCESS_KEY`, `SIGNING_KEY`, and `LOCALMCP_` prefixes.

#### `[MODIFY]` `stop.bat` & `local-mcp.js`

- `stop.bat:7`:
  - Require `$t.name` to be non-empty before killing by PID (eliminate PID-reuse wildcard kill).
  - Respect `LOCAL_MCP_DATA_DIR` / `LBM_DATA_DIR` / `LOCAL_MCP_DOWNLOAD_DIR` when locating `state.json` and `ipc.json`.
  - Only delete `state.json` when no Local MCP port remains listening (or `STOP_EXIT == 0`).
- `bin/local-mcp.js:457, 496-502`: Use `state?.playwrightPort ?? config.playwrightPort`, add `playwrightPort` to `readStateFile` JSDoc, and run `forceKillPort()` on recorded ports when the dashboard is unreachable.

#### `[MODIFY]` `cloudflare-manager.js`

- Tree-kill & `_stopPromise` (`:377-407`): Use `killProcessTree(child.pid)` and serialize concurrent `stop()` calls via `_stopPromise`.
- Single-release download & SHA regex (`:125-158`): Download from `metaJson.assets[].browser_download_url` (pinning the exact tag) and widen the SHA-256 regex to match `sha256: <64-hex>`.
- Named tunnel env & readiness (`:323, 329-334`): Use `buildScrubbedEnv()` and monitor early exit/stderr instead of declaring active blindly after 1.5s.

#### `[MODIFY]` `orchestrator.js`

- Fix `runSelfRepair()` stale CLI flag (`:3024`): Check `loadedSettings.funnelEnabled` instead of `this.config.funnelEnabled`.
- Check `_desktopOpPromise` before mutating (`:961-1000`): Move the 409 mutex guard above `this.desktopService.*` and `settingsStore.update()`.
- Refresh unified `/mcp` tool cache on Read-Only changes (`:1750, 2582, 2632`): Call `this.gateway.getUnifiedMcp().notifyToolsListChanged()` (and notify `browserService`).
- Pass active keyring tokens to `auditLog.record(...)` (`:1060, 1197, 1304, 1622, 1670, 1712`).
- Fix `_getPublicBaseUrl()` stale Tailscale snapshot (`:2800-2809`): Only fall back to `tailscale.getLastSnapshot()` when `tunnelManager.provider === 'tailscale'`.
- Gate `applySettings()` Playwright restart on `services.browser.enabled` (`:2307-2326`).
- Gate `setServiceTrayEnabled()` on global `trayEnabled` (`:1888`).
- Validate imported folder mounts before wiping existing mounts (`:2353-2365`).

#### `[MODIFY]` `dashboard-server.js`, `rest-router.js` & `tailscale-manager.js`

- Separate `_terminalStreams` from `_sseClients` (`dashboard-server.js:515-529, 1029, 1047`) so terminal xterm streams do not receive unrelated dashboard state events.
- Monotonic/UUID JSON-RPC IDs (`rest-router.js:295, dashboard-server.js:995`) replacing `Date.now()`.
- Clamp `cols`/`rows` in `POST /api/terminal/resize` (`dashboard-server.js:1093-1094`).
- Audit paused 503s in `rest-router.js:206-209`.
- Update `_cachedDnsNameAt` (`tailscale-manager.js:305`).
- Performance (`dashboard-server.js:1791-1823, audit-store.js:223`): Avoid synchronous full-snapshot diff generation on every list call (diff lazily or via worker pool) and note/cap `args_payload LIKE` scans with a time/limit guard.

#### `[MODIFY]` Single-Line Stream Buffer Caps & Service Reliability

- Cap `stdoutBuf`/`stderrBuf` (e.g., 64 KiB) when `\n` is absent in:
  - `playwright-manager.js` (`:760-777`)
  - `code-intel.js` (`:145-186`, also cap buffered `-C 5` events)
  - `meshcentral-manager.js` (`:907-926`)
  - `mdm-manager.js` (`:737-756`)
- `local-folder`: Close `fs.watch` subscriptions on mount removal (`service.js:628-657`); forward `recursive` in `batch_file_ops` (`batch-tools.js:540, 575`); `chmod 0o600` & atomic temp-write/rename in `snapshot-store.js` (`:57, 328`) and `ast_replace` (`code-intel.js:721`); use `lstat` for symlink deletion snapshot & remove TOCTOU `existsSync` in `fs-tools.js` (`:1323, 1389-1390`); register `runGit` with `processRegistry` (`git-tools.js:18`); add timeout/worker guard for `unpdf` in `doc-tools.js:84`; hash/strip query secrets in `fetch_url` LRU cache key (`web-tools.js:130`); allow `job_status`/`list_jobs` read-only inspection (`preset-shell-tools.js:425-471`); fix `totalRequests` increment timing (`service.js:439`), raw `uri` echo (`resources.js:86`), and duplicate `checkSecretGuard` (`:146-148`).
- `local-terminal`: Break early in `terminal_watch_until` once `!snap.alive` and unread output is drained (`task-agent.js:231-266`); call `child.kill()` if `!child.pid` on `execOneShot` timeout (`pty-manager.js:577-580`); redact raw `uri` (`service.js:373`); align min/max ranges between `tools.js` and `pty-manager.js`; use `validated.sessionId` (`task-agent.js:154`) and add `.max(600_000)` (`task-agent.js:193`).
- `local-desktop`: Wrap `clipboard_transform` inner handlers in `raceAbort` (`task-agent.js:365, 394`); propagate abort errors in `remote_desktop_diagnose` (`:650`); remove dead `if (!this._approvalQueue)` branches in `local-desktop/service.js:373` and `local-download/service.js:442`.
- Dynamic `dashboardUrl`: Replace hardcoded `'http://127.0.0.1:8933/...'` in `local-folder/service.js:177`, `local-terminal/service.js:138`, `local-desktop/service.js:171`, `local-download/service.js:167`.
- `scripts/setup-meshcentral.mjs:607-608`: Make TLS cert+key replacement safer with backup/rollback if the second `rename()` fails.

---

### Phase 3 — Runtime `zodSchema` Validation & Policy Hardening

- **`local-folder` (40/46 tools missing `zodSchema`):** Attach strict `zodSchema` (deriving `inputSchema` via `zodToToolInputSchema`) in:
  - `src/local-folder/task-agent.js` (2 tools; also validate `git_status`/`git_diff` calls in `folder_review_diff`)
  - `src/local-folder/tools/fs-tools.js` (17 tools)
  - `src/local-folder/tools/git-tools.js` (6 tools)
  - `src/local-folder/tools/preset-shell-tools.js` (8 tools)
  - `src/local-folder/tools/batch-tools.js` (6 tools)
  - `src/local-folder/tools/web-tools.js` (1 tool)
- **`local-browser`:** Add Zod validation for synthetic tools in `browser-agent.js:61-510`; recursively inspect `args.steps[].arguments` URLs in `policy-engine.js:315`; fail closed on unparseable URLs when `blockedDomains.length > 0` (`policy-engine.js:172-175`), fail closed on transient DNS errors when `blockInternalUrls` is ON (`:264`), lowercase `disabledTools` (`:358`); check `browser_evaluate` policy/approval before navigating in `browser_extract`/`browser_scroll_capture` (`browser-agent.js:2185-2568`); exclude `browser_evaluate`/`browser_run_code` and sensitive query params from saved recipes (`browser-agent.js:3025, 3377-3395`); isolate `latestSnapshot` or restrict `parallel: true` in `browser_batch_steps` (`:1682-1742`).
- **Secret Guard & ripgrep parity:** Expand `secret-guard.js` (`.gnupg`, `.kube/config`, `.docker/config.json`, `.git-credentials`, `.envrc`, `.htpasswd`, `*.ppk`, `*.p8`, `*.ovpn`, `*.der`, consider blocking `.git/config` reads); expand brace renames (`dir/{a => b}`) in `git-tools.js:79-84`; sync `--iglob` exclusions & count matches after Secret Guard filtering in `code-intel.js:93-114, 173, 266`; reject `..`/absolute globs in `find_files` (`fs-tools.js:626-666`).
- **`local-desktop` `wmctrl`:** Reject leading `-` and ASCII control chars on window ID/title selectors and thread `AbortSignal` into `listDesktopWindows` (`local-desktop/tools.js:104-160, 221-288`).
- **`local-download`:** Reject all ASCII control chars in `MdmCliClient.videoGet` (`mdm-client.js:947`); strip full `?query` and `#hash` in `redactMdmLog` (`mdm-manager.js:111-114`); bound `SHA256SUMS.txt` download size (`mdm-installer.js:536`).
- **`openapi-generator.js:81`:** Align Read-Only filtering with `McpServiceBase._isToolVisible()` (`mcp-service-base.js:456`).
- **`local-browser/mcp-transform.js:248-295, 578`:** Add total byte cap to `ScreenshotGallery` and pre-decode base64 size cap.

---

### Phase 4 — Dashboard UI/UX Fixes, Consistency & Accessibility

#### `[MODIFY]` `shared-dashboard-view.js`

- Fix dead Regenerate tunnel button: add `|| action === 'regenerate-tunnel'` on line `:1029`.
- Add `data-no-autosave="true"` + `window.lmcpConfirm` (with rollback on cancel/error) on `#set-shared-lan` (`:415, 1297`).
- Save `#cf-token` on `change` (or explicit Save button) instead of 500ms `input` debounce and clear input after success (`:1381-1409`).
- Fix SSE `pillClass` ordering (`:893-899`): check `if (paused || !enabled) pillClass = 'warn'` before `rawState === 'ERROR'`.
- Align tunnel online predicate (`active && publicBaseUrl` vs `||` at `:93, 744, 831`) and derive tunnel card title (`:292`) from `state.tunnel.provider`.
- Roll back `set-tunnel-provider` and `[data-shared-setting]` on POST failure (`:1274-1315`), and read `min`/`max` from the element instead of hardcoding `14` / `1..365` (`:1304-1306`).
- Copy SSR `<thead>` classes into `renderOAuthClients()` (`:1508`), add dismiss button to `#new-key-reveal` (`:1150-1159`), align LAN empty message wording (`:418` vs `:945`), and align Setup Guide `'Mark Done'`/`'Done'` text.

#### `[MODIFY]` `common.scss`

- Rebuild `src/shared/css/dist/common.css` via `npm run build` after changes.
- Add `@media (prefers-reduced-motion: reduce)` resetting `scroll-behavior: auto` and transitions (`:29, 1299, 1759, 2737`).
- Replace inline `style=` attributes across views with utility classes where touched.

#### `[MODIFY]` `dashboard-shell.js`

- Fix SSE `pillClass` ordering (`:1047-1052`) to match SSR `resolveServiceStatusPill()`.

#### `[MODIFY]` `service-dashboard-helpers.js`

- Update `#${sid}-agent-status` and `#${sid}-agent-meta` live inside `renderTaskAgentOrders` (`:1062-1066, 1123-1131`).
- Prevent `renderServiceClientScript` (`:1511-1513`, and `local-folder/dashboard-view.js:549`) from replacing `#sec-*-agent` fallback list DOM on every SSE state push.
- Roll back `[data-autosave-key]`, `toggle-readonly-btn`, and `dismiss-setup`/`reopen-setup` on failed POST (`:1416-1425, 1765-1788`).
- Guard empty numeric inputs against sending `0` (`:1096, 1459`), re-query `#${SERVICE_ID}-qr-caption` in 30s timer (`:1618-1624`), disable `toggle-readonly-btn`/`clear-audit`/`setup-step` while in flight, unify Screenshot Gallery savings math with `Number.isFinite` + `window.lmcpConfirm` on Clear Gallery, extract a single shared client-snippet builder (`cursor` / `web`), and support `?service=` filtering on audit export (`:855-856` + `dashboard-server.js`).

#### `[MODIFY]` Per-Service Views

- **`local-desktop/dashboard-view.js`:** Change `'bad'` → `'err'` (`:443`); add `data-tooltip` on Enable/Disable (`:566`); guard empty port input (`:1231`); remove duplicate `title`+`data-tooltip` (`:581, 720`).
- **`local-download/dashboard-view.js`:** Change `'bad'` → `'err'` (`:85, 200, 427`); fix contradictory Read-Only copy (`:622` — pause kill switches stay enabled); roll back `#set-dl-ssrf`, `#set-dl-allowed-dirs`, `#set-dl-min-free-mib` on error & validate `NaN` + dispatch `lmcp:request-refresh` (`:311-368`); remove Node-only `pollTimer.unref()` (`:381`); add `aria-label`/`data-tooltip` parity in `renderDownloadsTable()` (`:231-271`) & Enable/Disable (`:513`); add success toast after item actions (`:1158`).
- **`local-folder/dashboard-view.js`:** Fix undo-snapshot cancel throwing into error toast (`:848` → `return;`); include `'pick-folder'`/`'toggle-security'` in `disableDuringAction` (`:592`); disable Suggest from Mount when no mounts exist (`:456`).
- **`local-terminal/dashboard-view.js`:** Add `data-no-autosave="true"` + `window.lmcpConfirm` (with rollback) on `#set-term-approval` (`:225-227`); add `data-tooltip` on Enable/Disable (`:173`); hide/disable Kill & filter exited sessions (`!s.alive`), preserve `(${s.shell})` labels in `syncSessionDropdown`, add `ResizeObserver` / `<details>` toggle / `beforeunload` cleanup (`:107, 576-635`), and surface fetch errors on `term.onData`/`onResize`.
- **`dashboard-ui.js`:** Switch browser audit filter from exclusion list to inclusion list (`:1119-1120`); add `window.lmcpConfirm` + pending disable + `Number.isFinite` on Clear Gallery (`:621, 1232-1235`); convert Per-Tool Access checkboxes to `.switch.switch-sm` (`:984-989`); resolve touch tooltip shadowing (`:53, 863`); remove dead variables (`:412, 414, 416, 423, 568, 1104`).
- **`dashboard-server.js`:** Call `this.broadcastState(...)` after `POST /api/self-repair` and `POST /api/diagnostics/dismiss` (`:1256-1269, 2250-2268`); support `?service=` on `GET /api/audit/export`; document `/api/folder/snapshots/:id/rollback` alias in `api-docs-catalog.js`.

#### `[MODIFY]` MCP Apps & Hub Components

- **`src/shared/mcp-app/app.js`:** Fix `humanizeMode` `'cautious'` → `'careful'` (`:242, 248`); wrap mutating buttons in `try/catch` + `showToast` + pending disable (`:161, 176, 210, 236`).
- Wrap mutating buttons in `try/catch` + pending disable in `local-desktop/mcp-app/app.js:130-135`, `local-download/mcp-app/app.js:95, 106-147` (+ `Number.isFinite` progress clamp), `local-terminal/mcp-app/app.js:129, 208, 220, 233`, and `local-browser/mcp-app/app.js:500-515`.
- **A11y:** Add `aria-label` + Enter submit on `#input-clip`, `#input-dl-url`, `#input-write`, `#input-exec`; wrap MCP App tables in `overflow-x: auto`; add `tabindex="0" role="region" aria-label="..."` on dashboard `.table-wrap` containers; change `<dialog id="lmcp-payload-dialog">` `<h1>` → `<h2>` (`audit-formatter.js:709`); add `aria-pressed` / `aria-current="true"` in `dashboard-api-docs.js:138-158, 336-344`; preserve Markdown link/image titles (`markdown-renderer.js:145, 157`).
- **Tool Playground (`dashboard-playground.js`):** Include unchecked booleans as `false` (`:215`), guard `res.json()` (`:254`), match `tool.service + tool.name` (`:91`), allowlist `image/(png|jpeg|webp|gif)` data URIs (`:263`).
- **Section order & `.settings-grid`:** Align Security Settings grid classes (`local-terminal`, `local-desktop`, `local-download`) and section order per Open Question 4.

---

### Phase 5 — UI & Formatting Deduplication (Deferred to Follow-Up Refactor Pass)

- `src/shared/audit-formatter.js`: Deduplicate ~250 lines of verbatim SSR vs client JS formatting (`summarizeParsedJson` / `summarizeParsedAuditJson`, `summarizeAuditPayload` / `summarizeAuditEntryClient`, `renderAuditRowHtml` / `lmcpRenderAuditRows`).
- `src/local-browser/mcp-app/`: Replace 210 lines of inline CSS with `/* <!--BASE_CSS--> */` and reuse `src/shared/mcp-app-shell.js` helpers.
- Migrate `/browser` (`dashboard-ui.js`) & `/folder` (`local-folder/dashboard-view.js`) onto `renderTaskAgentSectionHtml()` / `renderTaskAgentClientScript()`, `renderToolTogglesHtml()`, `renderScreenshotGalleryClientScript()`, and `renderServiceClientScript()`.
- Extract shared preset editor client JS helper used by `/folder` and `/terminal`.
- Standardize raw `fetch()` calls onto `window.lmcpPostJson`, copy wrappers (`dashboard-hub.js:312-322`) onto `window.lmcpCopyWithToast`, and local HTML escape wrappers onto `window.escapeHtml`.

---

### Phase 6 — Test Suite Remediation, Consolidation & Coverage Gaps

#### `[DELETE]` Pure-Noise / Duplicate Test Files (~350L)

- `tests/shared/unified-mcp-coverage.test.js`, `unified-mcp-coverage2.test.js`, `unified-mcp-coverage3.test.js`, `unified-mcp-coverage4.test.js` (4 identical copy-pastes)
- `tests/shared/desktop-tray-coverage2.test.js` (duplicate ending in `assert.ok(tray)`)
- `tests/shared/orchestrator-coverage2.test.js` (duplicate + swallowed errors + `length >= 0` tautologies)
- `tests/shared/dashboard-server-coverage2.test.js` (`statusCode >= 200 && statusCode < 600` across non-existent routes)
- `tests/shared/tui-client-coverage.test.js` (discarded returns + timeout fallback + `assert.ok(true)`)
- `tests/shared/scripts-build-assets.test.js` (type-only checks — replace with a real check if needed)

#### `[MODIFY]` Fix Accuracy Bugs & Flakiness

- `tests/local-download/tools-coverage2.test.js`: Fix 3 stacked bugs (test Read-Only rejection on `download_resume`/`download_add` instead of `readOnlyAllowed` `download_pause`; pass `ids: [1]` with a mock IPC client; pass `task` instead of `goal` in `download_run_task`) — or fold directly into `download-tools.test.js`.
- Add missing `.flush()` before `rm(tmpDir)`: `tests/security/code-review-regressions.test.js` (`KeyringStore` at `:337, 422`; `OAuthServer` at `:339, 424, 563`) and `tests/shared/tunnel-health.test.js` (`KeyringStore` at `:205`).
- **`[NEW]` `tests/helpers/`:** Extract shared `getFreePort()`, `request()`, `rawReq()`, `createFakeChild()`, and `mkUrl()` helpers. Replace hardcoded ports in `orchestrator-coverage.test.js`, `orchestrator.test.js`, `doctor-startup.test.js`, `meshcentral.test.js`, `meshcentral-manager.test.js`, and `meshcentral-dashboard.test.js`.
- Fix singleton flake: `tests/shared/process-registry.test.js:108-133` (scope assertions to the spawned child instead of filtering global `processRegistry` by `label === 'preset'`).
- Fix silent platform skip: `tests/local-desktop/task-agent-branch-coverage.test.js:129-139` → `{ skip: process.platform !== 'win32' }`.
- Bound keypress polling: Add timeout cap to `waitForKeypressListener` in `tests/shared/tui-index.test.js:147` and `tests/shared/tui-index-coverage.test.js:91, 152`.
- Fix weak assertions: Strengthen or remove `dashboard-server-coverage.test.js:105, 108`, `browser-proxy-coverage.test.js:14-17`, `tui-index-coverage.test.js:98-109`, `code-intel-coverage2.test.js:89-102`, `doc-git-coverage2.test.js`, `doctor-coverage*.test.js`, `meshctrl-coverage.test.js`, `local-terminal/service-coverage.test.js`, `local-terminal/tools-coverage.test.js`.
- Soften copy-fragile SSR regexes across `dashboard-ui.test.js`, `shared-dashboard-view.test.js`, `download-dashboard.test.js`, and `meshcentral-dashboard.test.js` to assert semantic IDs/attributes/security invariants instead of numbered headings.

#### `[NEW]` Missing High-Value Tests & Regressions

- `tests/shared/preset-runner.test.js`: Test `resolvePresetExecSpec` (`.exe` vs `.cmd`/`.bat` order, CWD safety, metacharacter rejection), `spawnWithTreeTimeout`, `killChildProcessTree` (awaited exit), `runChecksBatch` (concurrency, full stderr on failure), and `buildScrubbedEnv`.
- Preset HTTP route tests (in `dashboard-server.test.js`): Test `POST /api/folder/presets/run`, `POST /api/terminal/presets`, and `POST /api/terminal/presets/run` (400 validation, 501 disabled, 200 success, auth/CSRF).
- `tests/shared/force-stop.test.js`: Add POSIX `SIGTERM` → `SIGKILL` escalation, `taskkill` non-zero fallback, and Linux >15-char name matching tests.
- `tests/shared/orchestrator.test.js` / `local-mcp-cli.test.js`: Test `runProjectBuild()`, `restart --daemon-child`, `state.playwrightPort`, unreachable-dashboard `forceKillPort()`, and `trackedProcesses` stop cleanup.
- Phase 1–4 regression tests:
  - `tunnel-health.test.js`: `HEAD /.well-known/oauth-authorization-server` returns 200 with empty body.
  - `oauth-server.test.js`: Master Key `toolProfile`/`allowedTools`/`dynamicTools` preserved on access tokens + `pendingClients` isolation.
  - `unified-mcp.test.js`: `lmcp_*` enforces `toolProfile`/`allowedTools`, records audit logs, and allowlists `sanitizeOperatorSettingsPatch()`.
  - `rate-limiter.test.js`: `isSameMachineRequest()` fails closed on malformed XFF / `X-Forwarded-Proto`.
  - `browser-agent.test.js` / `browser-proxy.test.js`: redact-before-truncate, post-approval & `preAuthorized` Read-Only re-check, Legacy SSE cancel key match.
  - `local-folder`: `zodSchema` rejection tests, Secret Guard brace-rename & ripgrep post-filter count, awaited `stopAllJobs`.
  - `local-terminal`: fail-closed `requireApproval` when queue is null, scrubbed `execOneShot` env, `terminal_watch_until` exit.
  - `local-download`: `download_run_task` live Read-Only / `disabledTools` / `deadline.signal`, redacted error URLs.
  - Dashboard UI: `#btn-regenerate-tunnel` handler reachable, `humanizeMode === 'careful'`, no `.pill.bad`, SSE paused+ERROR → `warn`.

#### Consolidation & Move (Full Merges Deferred to Follow-Up Refactor Pass)

- Move `tests/shared/folder-picker.test.js` → `tests/local-folder/folder-picker.test.js`. *(Included in this pass)*
- Merge `tests/shared/oauth-server-coverage.test.js` → `tests/shared/oauth-server.test.js` and progressively consolidate remaining `*-coverage*.test.js` / `*-branch-coverage.test.js` files into canonical module test files (preserving real tests; dropping duplicate/weak ones). *(Deferred to follow-up refactor pass)*

---

### Phase 7 — CI, Tooling & Documentation Alignment

- **Node version alignment:** Align `package.json:40`, `.github/workflows/ci.yml:18`, `.github/workflows/pages.yml:33`, `.github/workflows/release.yml:22`, `AGENTS.md`, `spec/rules.md`, and `spec/architecture.md` per Open Question 1.
- **`.github/workflows/ci.yml`:** Remove duplicate `npm run lint` and `npm run format:check` steps since `npm run ci` already executes both.
- **`.github/workflows/release.yml`:** Pin `mcp-publisher` version and verify its SHA-256 checksum instead of piping unverified `releases/latest` into `tar -xz`.
- **`eslint.config.mjs`:** Apply the repository's custom rules (`no-var`, `prefer-const`, `eqeqeq`, `no-unused-vars`, `no-empty`) to `src/**/mcp-app/**/*.js` and `src/shared/mcp-app-shell.js` as well (`:21-30`).
- **`package.json`:** Deduplicate `build:app`/`build:app:check` aliases if unused; ensure test scripts don't silently skip future `tests/local-*/` directories.
- **`scripts/typecheck.mjs`:** Check `export default` in `extractDefinedTypesAndExports` (optional hardening).
- **Docs:** Update stale test counts in `spec/architecture.md:133-141` and append verified summary to `spec/context.md`.

---

## Verification Plan

### Automated Tests

> Note: `node_modules` is not currently installed in this VM; run `npm ci` first when executing locally.

```bash
npm run build            # Rebuild common.css & all MCP App HTML bundles
npm run format           # Prettier formatting
npm run ci               # build:check + lint + format:check + typecheck + test:coverage:ci (87/73/76+)
npm run test:integration # Required because Playwright launch, proxy transport, and orchestrator teardown change
npm audit --omit=optional --audit-level=high
```

### Manual Verification

- **Quick Tunnel stability:** Start with Cloudflare Quick Tunnel enabled; wait >3 minutes and confirm `TunnelHealthMonitor` reports `HEALTHY` with zero spurious regenerations, and click Regenerate on `/` to confirm `#btn-regenerate-tunnel` fires.
- **Control Center & Dashboard UX:** Open `control-center.html` and confirm Browser Humanize Mode shows/persists Careful (`careful`); inspect `/desktop` and `/download` crashed/error pills render red (`.pill.err`); cancel Force Revert on `/folder` (no error toast); toggle `#set-term-approval` and `#set-shared-lan` (confirm modal appears and Cancel reverts).
- **Drag-and-drop & Live Terminal:** On `/folder`, `/terminal`, `/desktop`, `/download`, reorder a Task Agent fallback provider while SSE events arrive and confirm the list is not wiped; exit a terminal session and confirm Kill disables and dropdown excludes/marks exited sessions.
- **Windows `stop.bat` & `local-mcp stop`:** Verify `trackedProcesses` with empty name are NOT wildcard-killed, custom `LOCAL_MCP_DATA_DIR` is honored, and orphaned ports are released even when the dashboard is unresponsive.
- **Commit & Push:** Follow `AGENTS.md` §5 (`git commit -m "XXXXX ..."`), push only after `npm run ci` exits `0`.
