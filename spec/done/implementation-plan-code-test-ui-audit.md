# Comprehensive Code, Test Suite & Frontend UI/UX Audit — Remediation Implementation Plan

> **Status**: Planned (Design Decisions Locked via `/grill-me`)
> **Date**: 2026-12-25
> **Scope**: 167 verified findings across Shared Core (`SH-01`–`SH-20`), Core Services (`SC-01`–`SC-61`), Extended Services (`SE-01`–`SE-31`), Dashboard & MCP App UI/UX (`UI-01`–`UI-32`), and the Test Suite (`TS-01`–`TS-23`).

---

## 1. Summary & Locked Design Decisions

| Audit Pillar | Critical | High | Medium | Low | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Shared Core, Gateway, OAuth, Orchestrator & CLI (`SH-01`–`SH-20`) | 5 | 8 | 5 | 2 | **20** |
| Core Services: Browser, Folder, Terminal, Desktop (`SC-01`–`SC-61`) | 5 | 23 | 21 | 12 | **61** |
| Extended Services: Download, Connector, DB, Automation (`SE-01`–`SE-31`) | 5 | 11 | 11 | 4 | **31** |
| Dashboard & 9 Antigravity MCP App Panels (`UI-01`–`UI-32`) | 5 | 12 | 11 | 4 | **32** |
| Test Suite (165 files, 63,961 LOC, 1,086 tests) (`TS-01`–`TS-23`) | 0 | 9 | 11 | 3 | **23** |
| **Total** | **20** | **63** | **59** | **25** | **167** |

### Locked Design Decisions

1. **Full 7-Wave Scope**: Execute all 7 waves sequentially; each wave lands as **one verified 5-digit-prefixed commit** pushed to `origin/main` with GitHub Actions CI matrix polled green before starting the next wave.
2. **Strict Fail-Closed Policy**: Enforce fail-closed security and strict Zod/schema validation immediately with no legacy bypass toggles.
3. **Localhost Operator Tools (`SH-01`)**: Mutating `lmcp_*` tools (`lmcp_update_settings`, `lmcp_decide_approval`, `lmcp_revoke_approval_grant`, `lmcp_set_service_enabled`) require an unrestricted Master Key or wildcard (`*`) scope on loopback; block read-only and single-service-scoped tokens. Filter `lmcp_operator_status` by `allowedServices`.
4. **Non-Grantable Tools (`SC-07`, `SE-12`)**:
   - **Non-grantable (`grantable: false`)**: `terminal_exec`, `terminal_exec_batch`, `terminal_run_task`, `terminal_create_preset`, `browser_evaluate`, `browser_run_code`, `browser_file_upload`, `browser_install`, `browser_close`, `remote_desktop_guided_handoff`, `download_control_batch` (when `delete_files: true`), `download_extract_archive`, `download_run_task`, magnet downloads, `ast_replace`, and `batch_file_ops` recursive deletes.
   - **Keep grantable**: `terminal_write` (to an already-approved PTY session) and `terminal_run_checks` remain grantable when non-elevated.
5. **`terminal_kill` in Read-Only Mode (`SC-11`)**: Block `terminal_kill` completely in Read-Only mode (remove `readOnlyAllowed: true`).
6. **`git_show` Confinement (`SC-05`)**: Restrict `git_show` strictly to commit objects (`git rev-parse --verify <ref>^{commit}`) and reject `:` blob specifiers altogether.
7. **`update-manager.js` Integrity (`SH-13`)**: Harden `syncStagedDir()` against pre-existing directory symlinks and verify npm `dist.integrity` / release checksum when available without breaking manual updates that lack a checksum asset.
8. **`db_redis_command` Scope (`SE-03`)**: Keep single tool `db_redis_command` with `acceptedScopes: ['db:read', 'db:write']` and enforce `db:write` (or `*`) in `ctx.scopes` before write commands.
9. **`batch_file_ops` `recursive` (`SC-22`)**: Implement explicit recursive directory deletion in `batch_file_ops` with `grantable: false` and full path/destination/recursive approval summaries.
10. **Frontend UI/UX (`UI-18`–`UI-32`)**: Consolidate shared dashboard helpers, apply `var(--svc-accent)` subtly on sub-service pages, and migrate `openLmcpModal()` and screenshot lightbox to native `<dialog closedby="any">`.
11. **Coverage Gate**: Keep CI gate at `75/75/75` during Waves 1–7; keep the `85/85/85` ratchet as a separate follow-up in `spec/task.md`.

---

## 1b. Implementation Safeguards & Risk Mitigations

1. **Test Fixture Updates in Same Wave (Waves 1–2)**: Update affected unit-test mocks alongside each fail-closed change (introduce reusable `makeApprovedCtx()` / `makeMasterAuthContext()` helpers early rather than deferring to Wave 7). For `git_show` (`SC-05`), update tool/schema descriptions to document commit-only `^{commit}` semantics and add rejection tests for `HEAD:path`.
2. **LAN SSR State Redaction Safety (Wave 1, `SH-02`)**: Keep `redactLanStatusPayload()` strictly on JSON-serialisable payloads and add a test invoking every `get*DashboardState()` with a non-loopback LAN `req` to verify `structuredClone()` never throws. Tighten URL redaction so only credentialed URLs (`token=`, `/t/`, `/mcp/`, `/sse/`, `/messages/`, `user:pass@`) are scrubbed without breaking benign UI links or `canRunMaintenance` state.
3. **DuckDB Config Immutability & Windows Locking (Waves 2 & 4, `SE-04`, `SE-14`)**: Pass `allowed_directories`/`allowed_paths`, `enable_external_access`, `autoinstall_known_extensions: 'false'`, and `autoload_known_extensions: 'false'` at `DuckDBInstance.create()` time; store a canonical mounted-roots fingerprint on pool entries and call `closeDuckDbPool(filePath)` before recreating if settings/roots change. Use a per-path promise chain with `finally` settlement and bounded `connection.interrupt()` timeouts.
4. **Windows-Safe Subprocess Env Allowlist (Wave 2, `SC-10`, `SC-12`, `SH-09`)**: Centralise `buildMinimalSubprocessEnv({ extraKeys, overrides })` in `src/shared/` preserving cross-platform essentials (`PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`) and Windows essentials (`SystemRoot`, `WINDIR`, `ComSpec`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `TEMP`, `TMP`, `ProgramData`, `ProgramFiles`, `ProgramFiles(x86)`, `NUMBER_OF_PROCESSORS`), while stripping `GIT_*` (setting `GIT_TERMINAL_PROMPT=0` for git) and `NODE_OPTIONS`/`LD_*`/`DYLD_*`.
5. **Non-Blocking Service Startup & Clean Teardown (Wave 3, `SH-03`)**: Gate `connectorService`, `dbService`, and `automationService` in `_startInternal()` behind `loadedSettings.services.<id>.enabled` and `runBoundedStep(..., { maxRetries: 1 })`, keeping startup non-blocking for remote I/O; stop all cron timers, DB pools, and federated clients with bounded timeouts in `_performStop()` and verify clean exit via `npm run test:integration`.
6. **Leak-Free Timer Cleanup on `.unref()` Removal (Wave 3, `SH-07`)**: Pair every removed `.unref()` across all 25 awaited-timer sites with unconditional `clearTimeout(timer)` in `finally` (and `AbortSignal` listener cleanup) so no leaked timers hang shutdown or CI workers.
7. **Branch Coverage Headroom Across Waves 1–4**: Pair every new defensive branch and schema check with targeted unit tests in the same wave, keeping local branch coverage comfortably above ~76% before pushing so Node 24 V8 variance (±0.1–0.2%) never trips the 75% CI gate.
8. **Frontend Lock, `<dialog>` Fallback & Asset Builds (Waves 5–6)**: Enforce `canRunMaintenance` in both `renderMaintenanceStatus()` and the click handler `finally` block in `dashboard-hub.js` (`UI-15`); pair `<dialog closedby="any">` with a lightweight `if (ev.target === dialog) dialog.close()` backdrop fallback (`UI-19`); run `npm run build`, `dashboard-script-syntax.test.js`, and `ship-check.mjs --full-ci` after every UI wave.
9. **Staged Wave 7 Test Refactor**: Execute Wave 7 in 4 clean internal passes—(a) helpers & `mkdtemp` → `createTempDir`, (b) `setTimeout` → event-driven `waitFor()`, (c) file merges/splits verifying full test discovery and zero silent test drops, (d) new route, MCP App, and integration suites—fixing any real production timing race exposed by removing fixed sleeps.

---

## 2. Dependency Flow

```mermaid
flowchart TD
    W1["Wave 1: P0 Security — Auth, Scopes, Approvals & LAN Redaction"]
    W2["Wave 2: P0/P1 Security — SSRF, SQL, DuckDB, Path/Git, CLI & Env Scrubbing"]
    W3["Wave 3: P0/P1 Orchestrator Boot/Stop, Lifecycle Parity & Node 22 Timers"]
    W4["Wave 4: P1/P2 Service Bugs, Connectivity & Performance (All 8 Services)"]
    W5["Wave 5: Dashboard & MCP App P0/P1 Bug Fixes (UI-01..UI-17)"]
    W6["Wave 6: Dashboard Consolidation, Native Dialogs & A11y (UI-18..UI-32)"]
    W7["Wave 7: Test Suite Restructuring, Flakiness Removal & Coverage Expansion (TS-01..TS-23)"]

    W1 --> W2 --> W3 --> W4 --> W5 --> W6 --> W7
```

---

## 3. Wave-by-Wave Implementation Plan

---

### Wave 1 — P0 Security: Auth, Scopes, Read-Only, Approvals & LAN Redaction

#### Shared Core & Gateway
- **`src/shared/unified-mcp.js`** (`SH-01`, `SH-12`):
  - `L1088-1099`, `L1176-1215`: Enforce unrestricted Master Key or wildcard (`*`) scope on loopback for mutating `lmcp_*` operator tools; filter `lmcp_operator_status` by `authContext.allowedServices`.
  - `L530-542`, `L769-834`: Forward `clientIp` into `callPluginViaHttpBridge()` and attach `req.socket = { remoteAddress: clientIp || '127.0.0.1' }`.
- **`src/shared/dashboard-server.js`** (`SH-02`, `SH-17`):
  - `L1296-1418`: Wrap all SSR `get*DashboardState()` payloads with `redactLanStatusPayload()` when `!isSameMachineRequest(req)`.
  - `L1793-1817`: Gate `GET /api/qr` behind `isSameMachineRequest(req)` (return `403` on LAN).
  - `L444-447`: Replace `ip.startsWith('fc') || ip.startsWith('fd')` in `isPrivateLanIp()` with `matchesIpv6Cidr(ip, 'fc00::/7') || matchesIpv6Cidr(ip, 'fe80::/10')`.

#### Core Services (`local-browser`, `local-folder`, `local-terminal`, `local-desktop`)
- **`src/local-browser/browser-proxy.js`**, **`policy-engine.js`**, **`browser-agent.js`**, **`mcp-transform.js`** (`SC-01`, `SC-06`, `SC-07`, `SC-30`, `SC-31`, `SC-32`, `SC-50`):
  - Filter `this._screenshotGallery?.list?.('browser')` and assert `shot.serviceId === 'browser'` in `browser_app_get_screenshot`.
  - Restrict `browser_app_get_state` / `browser_app_decide_approval` pending list & decide to browser-owned items (`scopeKey.startsWith('browser:') || toolName.startsWith('browser_')`).
  - Track `callerReadOnly = headers['x-lmcp-read-only'] === '1'` separately from `basePolicy.readOnlyMode` and block mutating inspector tools when `callerReadOnly === true`.
  - In JSON-RPC batch arrays, extract per-item structured arguments and redacted summaries; check `caps.supportsPdf` on every item and build each item's `scopeKey`/`argsSummary` from its own arguments.
  - Pass `grantable: false` for `browser_evaluate`, `browser_run_code`, `browser_file_upload`, `browser_install`, `browser_close` in both proxy and agent.
  - Lowercase-normalize `disabledTools` and `approvalTools` checks across `browser-agent.js`, `mcp-transform.js`, and `browser-proxy.js`; strip `authorization` in `buildUpstreamHeaders()`; unify `buildBrowserScopeKey(toolName, args)`; use `verifyToken()` in `_hasTrustedInternalHeaders()` and re-verify token rotation after `_recoverUpstreamSession()`.
- **`src/local-folder/service.js`**, **`tools/fs-tools.js`**, **`tools/batch-tools.js`**, **`tools/pdf-tools.js`**, **`tools/code-intel.js`**, **`task-agent.js`** (`SC-02`, `SC-03`, `SC-04`, `SC-13`):
  - Compute `readOnly: this.readOnly || this._isGlobalReadOnly()` live inside `getSecurity()`.
  - Return `{ approved: false, reason: 'Approval queue unavailable (fail closed).' }` when `!this._approvalQueue`, and throw fail-closed in all write tools when `sec.requireWriteApproval && typeof ctx.requestApproval !== 'function'`.
  - Add single batched approval (`grantable: false`) + post-approval live `readOnly`, mount writability, Secret Guard, and `verifyWithinMount()` re-checks to `ast_replace`.
  - Use re-resolved `absPath` from `revalidateWriteAfterApproval()` in `fs-tools.js`; add post-approval `verifyWithinMount()` in `maybeApprovePdfWrite()`; re-read live `ctx.getSecurity()` in `write_files`; re-check file hash/mtime in `edit_file`/`apply_patch` and `dstExists` in `move_file`; require upfront fail-closed approval + post-approval `getReadOnly()` re-check in `folder_run_task` when `allowWrite: true`.
- **`src/local-terminal/tools.js`**, **`service.js`**, **`task-agent.js`** (`SC-07`, `SC-11`):
  - Remove `readOnlyAllowed: true` from `terminal_kill`.
  - Set `grantable: false` on `terminal_exec`, `terminal_exec_batch`, `terminal_run_task`, and `terminal_create_preset` (keeping non-elevated `terminal_write` and `terminal_run_checks` grantable).
  - Redact inline secrets/tokens in `argsSummary` (`service.js:306`); re-check `allowedShells` post-approval.
- **`src/local-desktop/input-tools.js`**, **`tools.js`**, **`task-agent.js`**, **`service.js`**, **`input-adapter.js`**, **`remote-desktop-tools.js`** (`SC-07`, `SC-08`, `SC-35`):
  - Fail closed when `!ctx.requestApproval` on mutating input and window tools.
  - Re-check `if (!isElevated && adapter.isElevated)` post-approval and per batch step; pass `allowElevated: isElevated` into `DesktopInputAdapter`.
  - Pass `{ grantable: false }` and post-approval `disabledTools` re-check on `remote_desktop_guided_handoff`; add `summary` and `suggestedAction` to `_sanitizeAuditArgs`.
  - Fix order-dependent `isBlockedHotkey()` (`new Set([...modifiers, key])`) and normalize `_heldKeys`; disclose `windowId`/`windowTitle` and elevated badge (or strip `elevatedHelper: null`) in `remote_desktop_handoff`.

#### Extended Services (`local-connector`, `local-db`, `local-download`, `local-automation`)
- **`src/local-connector/policy.js`**, **`mcp-federation-tools.js`**, **`service.js`**, **`tools.js`** (`SE-01`, `SE-02`, `SE-06`, `SE-17`):
  - Restrict GraphQL read-only classification to `isGraphqlConn || ct.includes('application/graphql')` on `POST`/`GET` and reject unexpected top-level keys outside `{ query, variables, operationName, extensions }`.
  - Read `ctx?.scopes` (fail-closed) in `connector_mcp_call` and check `effectiveReadOnly` after `refreshTools()`.
  - Fail closed when `approvalQueue` is unavailable; return and use `liveConn` from `enforcePolicyAndApproval()`; add post-approval `getReadOnly()` and live-record merge on config-mutating tools.
- **`src/local-db/tools.js`** (`SE-03`): Set `acceptedScopes: ['db:read', 'db:write']` on `db_redis_command` and enforce `db:write` (or `*`) in `ctx.scopes` for write commands.
- **`src/local-download/service.js`**, **`tools.js`** (`SE-12`, `SE-17`): Force `grantable: false` for `download_control_batch` (`deleteIds?.length > 0`), `download_extract_archive`, `download_run_task`, and magnet downloads; add post-approval `allowTorrents` / `checkMinFreeDisk()` / path re-checks and `signal` propagation.
- **`src/local-automation/service.js`** (`SE-06`): Fail closed on `automation_schedule_toggle` when `!this._approvalQueue`.

---

### Wave 2 — P0/P1 Security: SSRF, SQL, DuckDB, Path/Git, CLI Args & Subprocess Env Scrubbing

- **SQL & DB Drivers** (`SH-08`, `SE-04`, `SE-05`, `SE-15`, `SE-31`):
  - `src/shared/sql-guard.js`: Add `PG_STAT_FILE`, `LO_IMPORT`, `LO_EXPORT`, `LO_GET`, `LO_FROM_BYTEA`, `DBLINK`, `DBLINK_EXEC`, `DBLINK_CONNECT` to `FORBIDDEN_READ_FUNCTIONS`; make `extractSqlIdentifiers(sql, { dialect })` dialect-aware (MySQL `/*!...*/`, `#`, `\'`/`\"`).
  - `src/local-db/drivers/driver-manager.js`: Pass `{ dialect: conn.driver }` to `extractSqlIdentifiers()` and match both unqualified and schema-qualified `blockedTables` across SQL checks, `listDbSchemas()`, and `describeDbTable()`.
  - `src/local-db/drivers/duckdb-driver.js`: Enforce native DuckDB `allowed_paths`/`allowed_directories` restricted to validated mounted files, disable replacement scans & `httpfs`, and reject string-literal table sources outside validated file functions.
  - `src/local-db/drivers/mysql-driver.js`: Reject `multipleStatements`, `localInfile`, `flags`, and weak/JSON `ssl` query parameters in `validateMysqlConnectionString()`.
  - `src/local-db/tools.js`: Call `mounts.verifyWithinMount()` before `fs.mkdir()` and enforce `overwrite: false` atomically in `db_export`.
- **SSRF, Redirects & Webhooks** (`SH-06`, `SH-11`, `SE-07`, `SE-10`, `SE-23`):
  - `src/shared/ssrf-guard.js`: Thread `allowPrivate`, `blockedLocalPorts`, and `blockMetadataIps` through `pinnedProbe()` and `walkPinnedProbe()`.
  - `src/local-download/policy.js`: Pass `allowPrivate: !blockInternal` (keeping `blockMetadataIps: true`) to `pinnedProbe()`.
  - `src/shared/llm-providers.js`: Validate `agentCustomLocalUrl` via `validateOutboundUrl(url, { allowPrivate: true, blockMetadataIps: true, blockedLocalPorts })` and enforce `redirect: 'error'` on `custom_local` chat & embedding requests.
  - `src/local-connector/mcp-federation.js`: Pass `blockedLocalPorts` and `blockMetadataIps: true` to `validateOutboundUrl()` and `pinnedFetch()`, and reuse `isLocalHostIp()` in `isSelfFederationUrl()`.
  - `src/local-automation/webhook-trigger.js`: Key replay detection on the signed timestamp/signature tuple so unsigned `X-Hub-Delivery`/`X-LMCP-Delivery` cannot bypass replay protection.
- **Git, Secret Guard, Subprocess Env & CLI Hardening** (`SC-05`, `SC-09`, `SC-10`, `SC-12`, `SC-14`, `SC-31`, `SC-54`, `SE-27`, `SH-09`, `SH-10`, `SH-13`, `SH-20`):
  - `src/local-folder/tools/git-tools.js`: Restrict `git_show` strictly to commit objects (`git rev-parse --verify <ref>^{commit}`), reject `:` blob specifiers, and fail closed if output lacks a commit header.
  - `src/local-folder/tools/doc-tools.js`, `git-tools.js`: Always call `checkSecretGuard(p, { enabled: sgEnabled })` unconditionally.
  - `src/local-folder/semantic-index.js`: Filter `search()` hits through `checkSecretGuard(..., { enabled: this._getSecretGuardEnabled() })` and persist `secretGuardEnabled` in snapshot metadata so enabling Secret Guard triggers a rebuild.
  - Switch `buildPlaywrightEnv()` (`playwright-manager.js`) to a strict OS allowlist, pass it to `launchLocalChromeForCdp()` + attach `child.on('error')`, reject `--cdp-endpoint` in `playwrightExtraArgs`, and pass scrubbed/allowlisted `env` to all `git`, `rg`, `folder-picker`, and `local-desktop` subprocesses (stripping `GIT_*` + setting `GIT_TERMINAL_PROMPT=0` for git).
  - `src/local-browser/profile-manager.js`: Add `lstatSync` in `assertConfined` and `assertNotSymlink` in `createNamedProfile`/`deleteStorageState`.
  - `src/local-desktop/{meshctrl-client,remote-desktop-tools,meshcentral-manager}.js`: Anchor `VALID_SHARE_ID_RE` to `/^[A-Za-z0-9_][A-Za-z0-9_-]{3,63}$/` across all 3 files and enforce `assertSafeCliArg` on `shareId`, `nodeId`, `loginUser`, and `groupId`.
  - `src/local-download/{mdm-client,archive}.js`, `src/local-db/service.js`, `src/local-connector/{mcp-federation,http-client}.js`: Reject all ASCII control chars (`< 32 || === 127`); pass `--force-local` to GNU `tar` on Linux; redact `testConnection()` errors, recursively scrub nested audit args, and include all secrets/`secrets.env` in connector scrubbing.
  - `src/shared/{elevated-worker,elevated-helper,update-manager}.js`: Execute `canonicalBin` and `realpath()` `allowedDirsRaw` in `elevated-worker.js`; resolve current user SID/`os.userInfo().username` fail-closed in `elevated-helper.js`; check `lstat(to)` on directories in `update-manager.js:syncStagedDir()` and verify npm `dist.integrity` / release checksum when available.

---

### Wave 3 — P0/P1 Orchestrator Boot/Stop, Lifecycle Parity & Node 22 `.unref()` Remediation

- **Orchestrator & CLI Lifecycle** (`SH-03`, `SH-04`, `SH-05`, `SH-14`, `SH-15`, `SH-16`, `SH-18`, `SH-19`):
  - `src/shared/orchestrator.js`:
    - Start `connectorService`, `dbService`, and `automationService` in `_startInternal()` (guarded by `loadedSettings.services.<id>.enabled` and `runBoundedStep`) and stop all three in `_performStop()`.
    - Pass lazy getter `getAuditStore: () => this.auditLog._store` to `LocalAutomationService` and route `dispatchTool` through `UnifiedMcpGateway._invokePluginRpc()` so `service: 'browser'` workflow steps succeed.
    - Include `this.dbService.getRedactSecrets()` in `getExtraRedactSecrets()`; call `notifyToolsListChanged()` on `connectorService`, `dbService`, and `automationService` in `updateSharedSettings()` and `applySettings()`.
  - `src/shared/orchestrator.js`, `bin/local-mcp.js`, `stop.bat`: Record and stop `internalProxyPort` in `state.json` for full lifecycle parity.
  - `src/shared/llm-providers.js`: Resolve `gcloud.cmd`/`gcloud.exe` from `PATH` (excluding CWD) instead of `cmd.exe /c` on Windows.
  - `src/shared/audit-store.js`, `src/shared/config.js`: Escape `%`, `_`, `\` in `AuditStore.query()` `filter.tool`; add unprefixed `local-folder` tool names to `inferService()`; fix `--data-dir` preserving `defaultProfileDirForEngine(dir, browserEngine)` in `config.js:833`.
- **Remove All 25 Node 22 `.unref()` Awaited-Timer Traps** (`SH-07`, `SC-24`, `SE-13`, `SE-19`):
  - `src/shared/`: `http-utils.js:286`, `llm-providers.js:438,1979`, `preset-runner.js:72`, `cloudflare-manager.js:496`, `desktop-tray.js:337`
  - `src/local-browser/`: `policy-engine.js:108`, `browser-proxy.js:832-834`, `playwright-manager.js:1180,1188-1190,1208-1210,1263`
  - `src/local-folder/`: `tools/doc-tools.js:54-58`
  - `src/local-terminal/`: `pty-manager.js:744`
  - `src/local-desktop/`: `meshcentral-manager.js:266-269,875-878,1252-1255`
  - `src/local-download/`: `policy.js:44-60` (also add missing `await` on `Promise.race`), `mdm-client.js:336,517,1090`, `mdm-manager.js:234,1002`, `archive.js:764`, `mdm-installer.js:475`

---

### Wave 4 — P1/P2 Service Bugs, Connectivity & Performance (All 8 Services)

- **`local-automation`** (`SE-08`, `SE-09`, `SE-11`, `SE-18`, `SE-26`, `SE-29`, `SE-30`):
  - Pass `callerScopes: analysis.requiredScopes.filter((s) => s !== '*')` in `webhook-trigger.js:369-375`.
  - Check `rawResult?.isError === true` in `WorkflowRunner.run()` and throw; call `runController.abort()` on fatal parallel step error and skip retries on payload-cap/abort errors.
  - Generate `inputSchema` from `zodSchema` (remove empty `{ type: 'object', properties: {} }`) in `local-automation/tools.js` and fix `ctx?.sendProgress` → `ctx?.reportProgress`.
  - Return Promise from `Cron` callback (`scheduler.js`) so `protect: true` works; compute missed slot for `missedRunPolicy: 'run_once'`; use random suffix in `_saveState()` temp path.
  - Fix `template-engine.js` quoted operators / `===` / `!==` / `null` coercion; wire `_telemetry.scheduledRuns`/`failedRuns` and align `webhook-secrets.json` path.
- **`local-db`** (`SE-14`, `SE-16`, `SE-24`, `SE-25`, `SE-28`, `SE-30`):
  - Validate Redis `connectionString` scheme/TLS and omit `host`/`port`/`db`/`username`/`password` from options when `connectionString` is set.
  - Serialize DuckDB access per file path, wrap read queries in `SELECT * FROM (${cleanSql}\n) AS _lmcp_q LIMIT ${maxRows + 1}`, and enforce `conn.timeoutMs` via `connection.interrupt()`.
  - Clear rejected module import caches; destroy dirty Postgres/MySQL connections on rollback failure; call `pool.end()` on eviction and `resetDbPool(id)` on connection delete/upsert; cap row 0 / item 0 in `sanitizeAndCapRows` & `capRedisOutput`; add `\n` before `)` in Postgres/MySQL `LIMIT` wrappers; keep Redis `blockedKeyPrefixes` case-sensitive.
- **`local-connector`** (`SE-20`, `SE-21`, `SE-22`, `SE-25`, `SE-26`):
  - Strip `basePathClean` prefix in `connection_paginate` to prevent `/v1/v1/...` doubling.
  - Wire `item.timeoutMs`, `args.timeoutMs`, `args.body ?? action.defaultBody`, and single batched approval in `connection_batch_call`; prune unsupported schema fields from `connection_webhook_send`.
  - Set `expiresAt: expiresAt ?? 0` in `oauth.js:_exchangeToken()`, inject refreshed OAuth headers dynamically in `_createGuardedFetch()`, fix `apiKey.prefix` double-space & `bearer` `accessToken`, use `killProcessTree()` + `StringDecoder('utf8')` in `_connectStdio()`, disconnect federated clients & clear rate limits on `connection_delete`, and cap serialized JSON size in `_shapeResponse()`.
- **`local-browser`** (`SC-19`, `SC-20`, `SC-23`, `SC-29`, `SC-32`, `SC-33`, `SC-34`, `SC-51`–`SC-53`):
  - Track `recipeRecordable` in `browser-agent.js` so `browser_fill_form` / unlabeled refs never save broken recipes; forward `supportsPdf` to `selectCompactToolSpecs` & `_authorizeToolCall`; skip `browser_type` typo chunking when `text` contains any `ctx.secrets` value; bound `browser_batch_steps` concurrency (4) + char budget + propagate `!evalRes.ok`; cap `browser_extract` selectors/cells/output.
  - Fix `PlaywrightManager._startUnlocked()` (`_requestedMode` vs `_effectiveBrowserMode`, stop before restart, update state post-spawn), delegate `_stopUnlocked` to `killProcessTree()`, and move `DELETE /mcp` into `finally` in `warmupProfile()`.
  - Fix `browser-proxy.js` SSE async listener-attachment & oversized-frame ordering races and legacy `/messages` batch handling; map `pw.status` in `LocalBrowserService.getStatus()`; fix `profile-manager.js:writeStorageState()` temp collisions and `mcp-transform.js:inlineSavedSnapshotsInText`.
- **`local-folder`** (`SC-21`, `SC-22`, `SC-25`, `SC-41`–`SC-47`, `SC-55`–`SC-58`):
  - Pass `kind: ext === '.pdf' ? 'pdf' : 'office'` in `semantic-index.js:_indexSingleFile()`; return plain objects from `search-tools.js`; add `SnapshotStore.open()` & `MountSemanticIndex.start()` for `fullRestart()`; delete failed/aborted index state & race `existing.buildPromise` with `signal`; track `fileBytes` on removal; use Orama `getByID`; fix `globToRegExp` `**/` & ReDoS cap.
  - Attach strict `zodSchema` (+ `write_file` byte cap) to all 37 `local-folder` tools; implement single batched approval in `batch_edit`, `glob` in `search_files`, explicit `recursive` delete (`grantable: false` + full summary) in `batch_file_ops`, and concurrency/caps in `read_slices`/`batch_stat`/`list_directories`/`pdf-tools`.
  - Honor `readOnlyAllowed` on `job_status`/`list_jobs`; fix `stop_job` status race, `stripHtmlBlockTag`, `read_file` UTF-8/pagination, `file_outline` binary check, `search_files`/`find_files` abort & deterministic sorting, `MountWatcherManager` `.gitignore` dir-rules + `notifyFileChange`, atomic text writes + `SNAPSHOT_MAX_BYTES`, `realpath.native` in `MountManager`, `applyTextEdit` Pass 3 overlap, and `ast_search`/`ast_replace` `..foo.js` & `.gitignore`.
- **`local-desktop` & `local-terminal`** (`SC-15`–`SC-18`, `SC-26`–`SC-28`, `SC-36`–`SC-40`, `SC-48`, `SC-49`, `SC-59`–`SC-61`):
  - Fix `window_batch_manage` (`sec.allowWindowControl === false`, `focused`/`resized` checks, `ctx.signal`, `elevatedHelper`), `DesktopInputAdapter` held-key release & pre-aborted `AbortSignal`, `remote_desktop_share_create` default `fileSharing`/`type` conflict, Linux `systemctl` `err.stdout`, `desktop_snapshot` `sharp` resize/compress + string display IDs + `allowScreenCapture` gate, OCR worker pool `inFlight`/LRU/`stop()` teardown, `await inputAdapter.abortAll()`, `revokeAllShares` per-item `try/catch`, `listDevices` signal decoupling, macOS drag/`double_click`/`queryActiveWindow`/`listDesktopWindows`, module-cached `koffi` structs, modifier enum parity (`cmd`/`super`), `parseDeviceSharesList` ISO dates, and `diagnoseAndFixRemoteDesktop` `elevatedHelper` forwarding.
  - Fix `PtyManager` `elevatedHelper` listener cleanup in `stopAll()`, `writeSession` `AbortSignal`, `terminal_exec_batch` shared `maxTotalChars` budget, `readSession`/`cols`/`rows` bounds, `terminal_watch_until` final sleep clamp, and `commandsExecuted` telemetry.

---

### Wave 5 — Dashboard & MCP App P0/P1 Bug Fixes (`UI-01`–`UI-17`)

- **P0 Broken Controls (`UI-01`–`UI-05`)**:
  - `dashboard-shell.js:1626`: Add `[data-global-grant-revoke],[data-global-grants-revoke-all]` to click delegation selector.
  - `dashboard-command-palette.js:164-166`: POST `{ approved: decision === 'approve' }` to `/api/approvals/:id/decide`.
  - `local-automation/dashboard-view.js:888-891`: Send `'content-type': 'application/json'` + `body: '{}'` via shared `window.lmcpDeleteJson()`.
  - `local-folder/dashboard-view.js:616-658`: Move `save-semantic-settings` out of `toggle-security-switch` into top-level `extraChangeJs` and remove duplicate `lmcp:view-refreshed` listener.
  - `dashboard-shell.js:2008-2020`: Rewrite `highlightCodeLine()` as a single-pass tokenizer so `class` inside injected spans is never re-matched.
- **P1 Morph, Tooltip, SSE & Hydration Fixes (`UI-06`–`UI-16`)**:
  - `service-dashboard-helpers.js`: Skip `cb.disabled` (or read authoritative JSON payload) in `refreshView()` so Read-Only blocked write tools are never saved as permanently disabled (`UI-06`); update `#${prefix}agent-status`, `#${prefix}agent-meta`, and `syncTaskAgentInputs()` on `lmcp:state` (`UI-13`).
  - `dashboard-shell.js`, `dashboard-datetime.js`, `audit-formatter.js`, `dashboard-ui.js`, `local-desktop/dashboard-view.js`: Always remove `title` in `promoteTitle()`, stop emitting `title` alongside `data-tooltip`, clear `data-tooltip` when unlocking, guard `focusin` with `:focus-visible` (`UI-07`); preserve `.sse-pill` on connect/error (`UI-08`).
  - `shared-dashboard-view.js`, `local-terminal/dashboard-view.js`, `service-dashboard-helpers.js`, `local-connector/dashboard-view.js`: Rename `confirmText` → `confirmLabel` (`UI-09`); update inner label `<span>` instead of `btn.textContent`, preserve `.btn-danger-hover`, query `h2 .svc-card-link > span` for Self-Repair modal (`UI-10`); unify Global Read-Only / `paused` / Tunnel heading / `svc.name` across shell nav, `_buildNavItems()`, and `/` Overview (`UI-16`).
  - `local-automation/dashboard-view.js`: Use `class="lmcp-payload-dialog"` on webhook secret `<dialog>` (`UI-11`).
  - `dashboard-ui.js`: Trigger `refreshStorageStates(activeEngine)` on initial `/browser` load (`UI-12`).
  - `local-desktop/dashboard-view.js`: Cache `cachedDevices` and re-render `#set-mc-target-device` on `lmcp:view-refreshed` (`UI-14`).
  - `dashboard-hub.js`: Persist and honor `canRunMaintenance` lock on maintenance refresh (`UI-15`).
- **All 9 MCP App Panels & `mcp-app-base.css` (`UI-17`, `UI-32`)**:
  - Add initial `refreshState()` on `local-connector/mcp-app/app.js` and `.catch()` on `connectApp()` across all 9 panels.
  - Wrap all `callServerTool` actions in `try/catch/finally` with button disable/re-enable.
  - Gate `local-browser/mcp-app/app.js:243` Approve/Deny on `canMutate` (not `isLocal`).
  - Style `'running'`/`'cancelled'` automation runs as `badge warn`.
  - Complete dark-mode `@media (prefers-color-scheme: dark)` variables, `@media (prefers-reduced-motion: reduce)`, and `.table-wrap { overflow-x: auto; }` in `src/shared/mcp-app-base.css`.

---

### Wave 6 — Dashboard Component Consolidation, Native Dialogs & A11y (`UI-18`–`UI-32`)

- Extract `renderServiceOverviewCards()` in `service-dashboard-helpers.js` for consistent `.status-{ok,warn,err}`, `ICONS.*` + `.btn-label-hide-sm`, `.btn-danger-hover`, `.lock-hint` (passing `isSameMachine` to all views), and `isPaused` > `!enabled` precedence (`UI-18`).
- Adopt `ICONS` + `renderIconButton()` everywhere; remove `COPY_ICON_SVG`/`REFRESH_ICON_SVG`; unify `formatBytes`, `maskConnectorUrl`, and `window.lmcpBuildClientSnippet()`; extract `renderDashboardErrorHtml()` in `dashboard-server.js` for Connector OAuth errors (`UI-21`, `UI-23`, `UI-29`).
- Replace 60+ inline `style="..."` attributes with utility classes in `src/shared/css/common.scss` and apply `var(--svc-accent)` subtly on sub-service pages (`UI-21`, `UI-22`).
- Migrate `openLmcpModal()` and screenshot lightbox to native `<dialog closedby="any">` with `overscroll-behavior: contain` and `!ev.isComposing` Enter guards; close Approval Preview immediately on decision & clear state on `close`; restore visible focus ring on `.cmd-palette-input` (`UI-19`).
- Add `lmcpConfirm({ danger: true })` to `conn-action-delete` and disabling `set-dl-ssrf`; align YAML webhook snippet to `requireTimestamp: true`; add `DELETE` filter button in `dashboard-api-docs.js`; wire `window.__lmcpExpandHashTarget` in Command Palette section jump; fix `/automation` timestamp spacing & `escapeHtml`, `/folder` `renderLocalTimestampAttrs()`, and `/browser` initial `setupDismissed` (`UI-20`, `UI-24`, `UI-25`, `UI-27`, `UI-28`).
- Add skip-to-main link, conditional `role="alert"` on banners, semantic `<button>`/`<progress>`/`<main>`/`aria-label` across dashboard, MCP App `template.html` files, and `oauth-server.js`; standardize `.table-wrap` regions + `<th scope="col">`; inject package version into MCP Apps via `build-assets.mjs`; escape `<` in `oauth-server.js` inline JSON (`UI-26`, `UI-30`, `UI-31`).
- Run `npm run build` so `npm run build:check` passes.

---

### Wave 7 — Test Suite Restructuring, Flakiness Elimination & Coverage Expansion (`TS-01`–`TS-23`)

1. **Shared Helpers & Cross-Platform Determinism (`TS-06`, `TS-16`–`TS-19`)**:
   - Add `httpRequestJson()`, `waitForPendingApproval()`, `createFakeChildProcess()`, and `createSettingsStub()` (using `readOnlyMode`) to `tests/helpers/test-utils.js`.
   - Migrate all 48 raw `mkdtemp` files to `createTempDir(prefix, t)` (resolving Windows 8.3 `realpath` & 8 bare `rmSync` `EBUSY` flakes).
   - Replace all 62 hardcoded `setTimeout` sleeps with `waitFor()` / `waitForPendingApproval()` / event-driven waits.
   - Replace hardcoded port `59999` in `local-mcp-cli.test.js`, inject mock `execFileFn` in `folder-picker.test.js` (no `process.env.PATH = ''`), and mock OS calls in `desktop.test.js:580-588`.
2. **Fix Broken, Stale & Tautological Assertions (`TS-07`, `TS-08`, `TS-11`–`TS-15`)**:
   - Fix wrong payload keys & `statusCode < 500` in `dashboard-server-routes-full.test.js`; fix stale setting keys & `.catch()` swallowing in `orchestrator.test.js` and `connector-tools.test.js`; fix `desktop-tray-callbacks.test.js` tautology and `meshcentral.test.js:1082-1086` swallowed symlink rejection.
   - Expand `tool-annotations.test.js` to all 8 services (including `local-connector`, `local-db`, `local-automation`, `data-tools`, `pdf-tools`, `input-tools`) and `mcp-app-panels.test.js` to all 9 panels at runtime.
   - Add error matchers to all 7 unconstrained `assert.rejects` sites and replace bare `return` skips with `t.skip(...)`.
3. **Structural Consolidation (`TS-01`–`TS-05`, `TS-09`, `TS-10`)**:
   - Dissolve and delete `tests/shared/cross-service-edge-cases.test.js` into owning test files.
   - Merge 11 `*-edge`/`*-diff`/`*-callbacks`/`*-cache`/`*-perf` micro-files and 4 `tui-views-*.test.js` + `tui-state.test.js` into primary `<module>.test.js` files.
   - Unwrap all 15 mechanical `{ describe('... branch coverage') }` blocks; relocate misplaced `AuditStore` & `webhook-notifier` tests; prune duplicate `DesktopNotifier`/`update-manager`/`ssrf-guard` tests.
   - Split `tests/local-download/download-tools.test.js` (`policy.test.js`, `task-agent.test.js`, `tools.test.js`) and `tests/local-folder/local-folder.test.js` (`mount-and-secret-guard.test.js`, `fs-tools.test.js`, `resources-and-web.test.js`, `service.test.js`).
   - Move static `font-weight <= 500` & no-`location.reload()` checks from `dashboard-ui.test.js` into `scripts/check-invariants.mjs`; clean `Wave`/`Phase` labels; update `.agents/skills/local-mcp-dev/SKILL.md:25`.
4. **High-Value Coverage Expansion (`TS-20`–`TS-23`)**:
   - Add unit tests for all 4 `src/shared/dashboard-routes/*.js` modules, `src/shared/mcp-app-shell.js` (+ `vm.Script` syntax checks for all 9 `mcp-app/app.js`), `src/local-automation/tools.js`, and `src/shared/dashboard-playground.js`.
   - Expand `tests/integration/` with live OAuth 2.1 PKCE + `allowedServices`, Unified `/mcp` multi-service + live approval resolution, and `LocalAutomationService` → `LocalFolderService`/`LocalDbService` E2E tests.
   - Add regression tests for all Critical/High findings fixed in Waves 1–6.

---

## 4. Verification Checklist (Per Wave)

1. `npm run build` (required after CSS/MCP App edits in Waves 5–6).
2. `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` (format, build check, invariants, lint, typecheck, `test:coverage:ci` with `>= 75%` lines/branches/functions + headroom for Node 24 V8 variance).
3. `node --test tests/shared/dashboard-script-syntax.test.js` (Waves 5–6).
4. `npm run test:integration` (Waves 3, 4, 7).
5. Commit with next 5-digit sequential prefix (`node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`), push to `origin/main`, and poll GitHub Actions CI (`ubuntu-latest` + `windows-latest`, Node 22 & 24) until all 4 jobs pass.
