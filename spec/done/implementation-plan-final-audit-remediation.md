# Implementation Plan: Final Code, Test Suite & Dashboard UI/UX Audit Remediation (Pass 1 + Pass 2)

**Target Repo:** `samliew/local-mcp` (Node.js `>=22.13.0` ESM, `// @ts-check`)  
**Status:** Completed

## Goal Description

Resolve all verified findings from Pass 1 and Pass 2 of the comprehensive code review, test suite audit, and frontend dashboard/MCP App UI/UX audit in six structured phases without introducing new runtime dependencies:

1. **Critical & High Security Hardening (Pass 1 + Pass 2)**:
   - **Pass 1**: Close inbound webhook replay bypass, DuckDB symlink `SecretGuard` bypass, DNS-based self-federation bypass, `custom_cloud` embeddings SSRF, Windows Named Pipe peer-verification TOCTOU, unconstrained `desktop.meshagent.exec` path validation, and silent capability-revocation failures.
   - **Pass 2**: Default-deny non-loopback LAN access on all privileged/secret/execution/approval routes in `dashboard-server.js` (and redact bearer tokens from LAN status payloads, stop hardcoding `'127.0.0.1'` in `/api/playground/invoke`); fix tray & `applySettings` Read-Only / disable revocation & serialisation gaps in `orchestrator.js`; block Git `textconv` RCE; enforce `requireWriteApproval` across all `local-folder` write tools; add post-approval TOCTOU re-checks in `local-folder`, `local-download`, and `local-automation`; fail closed in `workflow-runner.js` when `_approvalQueue` is null; fix macOS Retina DPI mismatch, `isBlockedHotkey` bypass (`'cmd'` + held `'down'` keys), `desktop_input_batch` mid-batch TOCTOU & kill-switch bypass, `window_focus`/`window_resize` guards, and overly broad remote-desktop `scopeKey`s; fix `browser_extract`/`browser_scroll_capture` shared `scopeKey`, legacy SSE >25 MiB untransformed bypass, and leaf-only symlink checks in `profile-manager.js`.
2. **Medium Security Hardening (Pass 1 + Pass 2)**:
   - **Pass 1**: Expand `SecretGuard` credential basenames, unify DuckDB forbidden read functions in `sql-guard.js`, harden `matchesToolGlob` against ReDoS, strip `proxy-authorization` on cross-origin federation requests, scope `CF-Connecting-IP` trust, and redact echoed secrets in OAuth errors.
   - **Pass 2**: Redact raw `err.message` in `dashboard-server.js` catch blocks; validate `cwd` in `runTerminalPreset`; fix `globToRegExp` ReDoS in `semantic-index.js`; remove 200-char `argsSummary` truncation hiding commands in `local-terminal`; fail closed on `folder:shell` when `ctx.scopes` is omitted; enforce `SecretGuard` before `stat` in `move_file`; block `__proto__` assignment in `workflow-runner.js`; cap `desktop_snapshot` `includeClipboard`; redact `loginpass` in `meshcentral-manager.js`; tighten `browser-proxy.js` `domain:<host>` `scopeKey` and stale-session recovery checks; fix `browser_fill_form` `preAuthorized` loop; redact `playwrightExtensionToken` in `_appendLog`; make `policy-engine.js` `approvalTools` case-insensitive.
3. **Reliability, Performance & Connectivity Fixes (Pass 1 + Pass 2)**:
   - **Pass 1**: Eliminate DuckDB/Redis pool races, add `SQLITE_BUSY` retries to SQLite metadata paths, fix `TunnelHealthMonitor` cancel/restart races, replace blocking `zlib.gunzipSync` and Windows `npm.cmd` `EINVAL` in `update-manager.js`, prune expired OAuth tokens before eviction, isolate `UnifiedMcpGateway` per-session caches/bridges, harden `ElevatedHelper` write-error cleanup, and enforce SSE keepalive/replay backpressure.
   - **Pass 2**: Stream SQLite `dataQuery` via `stmt.iterate()` and add Piscina `resourceLimits` + per-task timeouts; bound SSE/terminal stream buffering in `dashboard-server.js`; fix `_syncDashboardLan` rebind race and `requestUpdate` lock-release TOCTOU; stream-cap `cloudflare-manager.js` binary downloads and validate `publicHostname` / redact `rollingErr`; fix `tailscale-manager.js` conflict detection when `dnsName` is null; redact Master Key URLs in `bin/local-mcp.js status`; enforce streaming byte cap on `tar` extraction in `archive.js`; fix `input-adapter.js` stuck key/button race on `abortAll()` and `isElevated` mismatch; join multi-line SSE `data:` frames in `browser-proxy.js`.
4. **Frontend Dashboard & MCP App UI/UX Fixes**: Fix the `local-desktop` Idiomorph dropdown guard, eliminate false-positive clipboard toasts in `local-automation`, add `lmcp:view-refreshed` parity, fix the dark-mode border fallback in `local-folder` MCP App, and consolidate duplicated client helpers (`esc`, `fmtBytes`, `blurActiveInSection`).
5. **Test Suite Coverage & Determinism**: Add route-level integration tests for high-risk untested `/api/*` endpoints (including LAN default-deny), add targeted tests for all Pass 1 + Pass 2 security/reliability fixes, replace bare fixed `setTimeout` sleeps with `waitFor()`, migrate raw `mkdtemp()` calls to `createTempDir()` (`realpath`-safe for Windows 8.3 paths), tighten `local-mcp-cli.test.js`, and add `--test-timeout=90000` to `test:integration`.
6. **Test Suite Consolidation & Cleanup**: Decompose the 1,548-line `cross-service-edge-cases.test.js` grab-bag into canonical domain suites, merge fragmented/duplicate test files, share mock HTTP helpers in `tests/helpers/test-utils.js`, and replace trivial constant-only assertions with behavioural checks.

---

## Behavioural Defaults Changed for Security

- **LAN Dashboard Access (`src/shared/dashboard-server.js`)**: Non-loopback LAN clients are strictly read-only on non-secret status/view routes. All mutations, secret/keyring endpoints, `/api/playground/invoke`, `/api/terminal/stream`, and `/api/approvals/:id/decide` require `isSameMachineRequest(req)`, and LAN `/api/status` / `/api/shared/status` payloads redact raw bearer tokens.
- **Inbound Webhooks (`src/local-automation/webhook-trigger.js`)**: `requireTimestamp` defaults to `true` for native `X-LMCP-Signature` webhooks so unsigned delivery-header stripping cannot bypass replay protection.
- **Elevated Capability Revocation (`src/shared/elevated-helper.js`)**: If `setCapabilities` fails or times out during `disableForService()`, the helper fails closed by shutting down the elevated worker process rather than silently marking privileges as revoked.
- **Remote Desktop & Browser Approval Scopes**: Remote desktop share/handoff tools use `grantable: false`; `browser_extract` and `browser_scroll_capture` use distinct `scopeKey`s separate from `browser:browser_evaluate`.

---

## Proposed Changes

### Phase 1: Critical & High Security Hardening

#### [MODIFY] `src/shared/dashboard-server.js`
- Default-deny non-loopback (`!isSameMachineRequest(req)`) requests across all mutating (`POST`/`PUT`/`PATCH`/`DELETE`), secret-bearing, `/api/playground/invoke`, `/api/terminal/stream`, `/api/approvals` (`approvalGrants` stripped on LAN), and `/api/approvals/:id/decide` routes.
- Redact bearer tokens in `urls.sharedPublicMcp`, `urls.sharedPublicSse`, and `urls.sharedLocalMcp` when serving `GET /api/status` and `GET /api/shared/status` to non-loopback LAN clients.
- Pass the real remote client IP (`req.socket?.remoteAddress`) instead of hardcoded `'127.0.0.1'` in `/api/playground/invoke`.

#### [MODIFY] `src/shared/orchestrator.js`
- Route tray `onToggleReadOnly` (`:3641–3651`) through `updateSharedSettings({ readOnlyMode: next })` so grants are revoked and `elevatedHelper.onGlobalReadOnly()` runs.
- Call `elevatedHelper.onGlobalReadOnly()` in `applySettings` (`:3264–3266`) whenever `readOnlyMode` becomes `true`.
- Route tray `onDisableService` (`:3626–3634`) through `setServiceEnabled(id, false)`.
- Add a serialisation mutex around `applySettings` (`:3197–3390`) and preserve explicit CLI `--profile <dir>` when Playwright options change.
- Log and surface errors from `elevatedHelper.disableForService(...)` instead of swallowing them with `.catch(() => {})` (`:3349, 3380`).

#### [MODIFY] `src/local-automation/webhook-trigger.js` & `src/local-automation/workflow-runner.js` & `src/local-automation/tools.js`
- `webhook-trigger.js`: Default `requireTimestamp` to `true` for native `X-LMCP-Signature` requests and bind `x-lmcp-delivery` into the signed input when present.
- `workflow-runner.js`: Fail closed when interactive approval is required and `_approvalQueue` is `null` (`:408–457`); block `__proto__`/`constructor`/`prototype` key assignment in `resolveInputs` (`:264–283`).
- `local-automation/tools.js`: Add post-approval TOCTOU re-checks (`:214–228`) for live `readOnly` and service enabled state.

#### [MODIFY] `src/local-db/drivers/duckdb-driver.js`
- Resolve `fs.realpathSync(resolved)` before running `checkSecretGuard(...)` on both lexical and canonical paths; reject dangling symlinks and non-regular files.

#### [MODIFY] `src/local-connector/mcp-federation.js`
- Pass `blockedLocalPorts` into `validateOutboundUrl`/`pinnedFetch` and check resolved IPs against self-federation rules; remove redundant double `validateOutboundUrl` call.

#### [MODIFY] `src/shared/llm-providers.js`
- Enforce `validateOutboundUrl` + `getPinnedPool` + `redirect: 'error'` in `embedTexts` for `custom_cloud` endpoints.

#### [MODIFY] `src/shared/elevated-worker.js` & `src/shared/elevated-helper.js`
- `elevated-worker.js`: Verify peer PID on the actual connected Windows pipe socket before sending `auth`; require `lstat` non-symlink + `realpath` containment inside allowed MeshAgent install directories for `desktop.meshagent.exec`.
- `elevated-helper.js`: Fail closed (`await this.shutdown()`) if `setCapabilities` fails/times out in `disableForService`.

#### [MODIFY] `src/local-folder/tools/git-tools.js`, `fs-tools.js`, `batch-tools.js` & `src/local-download/tools.js`
- `git-tools.js`: Pass `--no-textconv` and `-c core.attributesfile=/dev/null` to `git_diff`, `git_show`, and `git_inspect`.
- `fs-tools.js` & `batch-tools.js`: Enforce `sec.requireWriteApproval && ctx.requestApproval` in `write_files`, `create_directory`, `move_file`, `delete_file`, and `batch_file_ops`.
- `fs-tools.js` & `local-download/tools.js`: Add post-approval TOCTOU re-checks (live `readOnly`, mount writability, `SecretGuard`, symlink confinement, feature flags).

#### [MODIFY] `src/local-desktop/` (`input-darwin.js`, `input-adapter.js`, `input-tools.js`, `tools.js`, `remote-desktop-tools.js`)
- `input-darwin.js` & `input-adapter.js`: Normalise macOS Retina `virtualBounds` to logical points to match `CGEventGetLocation`.
- `input-adapter.js`: Add `'cmd'` to `hasMeta`, track held modifiers across `down`/`up`, and enforce `isBlockedHotkey` on `down`/`press` as well as `hotkey`.
- `input-tools.js`: Re-check live security/readOnly gates per step in `desktop_input_batch`, always halt on `PHYSICAL_TAKEOVER` or corner kill-switch even when `stopOnError: false`, and update `lastExpectedPos` on `scroll`.
- `tools.js`: Enforce `allowWindowControl` and pre/post-approval `readOnly` in `window_focus` and `window_resize`.
- `remote-desktop-tools.js`: Set `grantable: false` on share/handoff approvals and origin-scope (or mark `grantable: false`) `open_url`.

#### [MODIFY] `src/local-browser/` (`browser-agent.js`, `browser-proxy.js`, `profile-manager.js`)
- `browser-agent.js`: Give `browser_extract` and `browser_scroll_capture` their own `scopeKey` (`browser:browser_extract`, `browser:browser_scroll_capture`) and check each tool's own name in `disabledTools` post-approval.
- `browser-proxy.js`: Abort/error legacy SSE frames exceeding 25 MiB instead of forwarding raw untransformed data.
- `profile-manager.js`: Verify `realpath` containment against `<dataDir>` for the full directory chain, not only leaf entries.

---

### Phase 2: Medium Security Hardening

- `src/local-folder/secret-guard.js`: Add `oauth.json`, `keyring.json`, `elevated-bootstrap.json`, `worker-policy.json`, `secrets.json`, `credentials.json` to `SENSITIVE_BASENAMES`.
- `src/shared/sql-guard.js` & `duckdb-driver.js`: Unify DuckDB forbidden read function blocklist.
- `src/local-connector/mcp-federation.js`: Collapse consecutive `*` in `matchesToolGlob` and strip `proxy-authorization` on cross-origin requests.
- `src/shared/rate-limiter.js`: Strictly gate `CF-Connecting-IP` on active Cloudflare tunnel provider.
- `src/local-connector/oauth.js`: Scrub `clientSecret` and tokens from provider error bodies.
- `src/shared/dashboard-server.js`: Route local `catch` error messages through `redactSensitiveText(...)` so raw credentials never leak.
- `src/shared/orchestrator.js`: Validate `cwd` in `runTerminalPreset` against allowed roots.
- `src/local-folder/semantic-index.js`: Collapse consecutive `*` / bound quantifiers in `globToRegExp` against ReDoS.
- `src/local-terminal/service.js`: Avoid 200-char `argsSummary` truncation that hides trailing command payloads in approval prompts (show bounded head + tail or full command up to safe cap with explicit truncation marker).
- `src/local-folder/tools/preset-shell-tools.js`: Fail closed on `folder:shell` when `ctx.scopes` is omitted.
- `src/local-folder/tools/fs-tools.js`: Run `SecretGuard` before `stat` in `move_file`.
- `src/local-desktop/tools.js`: Cap `desktop_snapshot` `includeClipboard` output size.
- `src/local-desktop/meshcentral-manager.js`: Redact JSON `loginpass` fields in logs/errors.
- `src/local-browser/browser-proxy.js`: Scope `scopeKey` by tool + host (not bare `domain:<host>`), re-check pause/token/policy on stale-session recovery, avoid `clientIp`-only fallback for cancel/init cache.
- `src/local-browser/browser-agent.js`: Respect mid-loop `require_approval` in `browser_fill_form`.
- `src/local-browser/playwright-manager.js`: Redact `playwrightExtensionToken` in `_appendLog` and avoid leaking sensitive parent `process.env` vars.
- `src/local-browser/policy-engine.js`: Make `approvalTools` matching case-insensitive.

---

### Phase 3: Reliability, Performance & Connectivity Fixes

- `src/local-db/drivers/duckdb-driver.js`: Use SQL lexer for comment stripping; key `poolByPath` by `${resolvedPath}\0${externalAccess ? 'ext' : 'noext'}` with in-flight promise deduplication.
- `src/local-db/drivers/redis-driver.js`: Deduplicate concurrent `acquireRedisClient` connects; enforce `MAX_REDIS_OUTPUT_BYTES` by UTF-8 byte length.
- `src/local-db/drivers/sqlite-driver.js`: Wrap metadata methods in `runWithBusyRetry`.
- `src/shared/tunnel-health-monitor.js`: Increment `_recoveryGen` in `stop()` and only transition to `HEALTHY` when `_onRecover()` returns a valid URL.
- `src/shared/update-manager.js`: Fix Windows `resolveNpmInvocation` (`npm-cli.js` / `cmd.exe`) and replace `zlib.gunzipSync` with async `promisify(zlib.gunzip)`.
- `src/shared/oauth-server.js`: Call `_pruneExpired()` before `capMap(...)` in `_issueTokenPair`.
- `src/shared/unified-mcp.js`: Attach `.catch(() => {})` on `callPluginViaHttpBridge` timeout race; scope `sessionCacheKey` by caller identity; distinguish `allowedServices: null` (`'*'`) vs `[]` (`''`); scope `tools_enable` invalidation/notification to the requesting session.
- `src/shared/elevated-helper.js` & `elevated-worker.js`: Guard destroyed socket + `try/catch` around `socket.write`; enforce exact `EXEC_OUTPUT_MAX_BYTES` and `CONTROL_FRAME_MAX_BYTES` before concatenation.
- `src/shared/mcp-transport.js`: Strip multiline `id:` headers with `/^id:[^\r\n]*\r?\n/gim`; return `{ ok: false }` on owner mismatch in `registerSession`; enforce 1 MiB backpressure cap on keepalive and replay writes.
- `src/shared/workers/data-worker-tasks.js` & `src/shared/worker-pool.js`: Stream SQLite `dataQuery` via `stmt.iterate()`; configure Piscina `resourceLimits` and default per-task abort timeout.
- `src/shared/dashboard-server.js`: Enforce backpressure/buffer cap on SSE and terminal stream writes.
- `src/shared/orchestrator.js`: Serialise `_syncDashboardLan` rebinds and eliminate `requestUpdate` 150 ms lock-release race.
- `src/shared/cloudflare-manager.js`: Stream-enforce the 120 MiB download cap, validate `publicHostname`, and redact `rollingErr`.
- `src/shared/tailscale-manager.js`: Handle conflict detection when `dnsName` is `null`.
- `bin/local-mcp.js`: Redact Master Key URLs in `status` output and avoid unconditionally force-killing port `4430` if PID is unknown.
- `src/local-folder/tools/archive.js`: Enforce streaming byte cap on `tar` extraction.
- `src/local-desktop/input-adapter.js`: Fix stuck key/button race on `abortAll()` during `'down'` and align `isElevated` check.
- `src/local-browser/browser-proxy.js`: Join multi-line SSE `data:` frames with `\n` per SSE spec.

---

### Phase 4: Frontend Dashboard & MCP App UI/UX Fixes

- `src/local-desktop/dashboard-view.js:173`: Add `&& sel.children.length > 0` to `renderTargetDeviceSelect()`.
- `src/local-automation/dashboard-view.js`: Replace raw `window.lmcpCopyText` with `window.lmcpCopyWithToast` and add `lmcp:view-refreshed` listener.
- `src/local-folder/mcp-app/app.js:151`: Replace light-mode inline border fallback with dark-mode CSS class/variable and rebuild via `npm run build`.
- `src/shared/service-dashboard-helpers.js` & service views: Deduplicate `lmcpEscapeHtml`, `lmcpFmtBytes`, and `lmcpBlurActiveInSection`, and standardise `data-local-ts` on timestamp cells.

---

### Phase 5: Test Suite Coverage & Determinism

- Export shared `createMockRes()` and `createMockStream()` in `tests/helpers/test-utils.js`.
- Add route-level integration tests for untested `/api/*` endpoints and LAN default-deny / bearer redaction rules.
- Add targeted unit tests for all Phase 1–3 Pass 1 + Pass 2 fixes.
- Replace fixed `setTimeout` sleeps with `waitFor()` in `mount-watcher.test.js`, `dashboard-server.test.js`, `elevated-helper.test.js`, `playwright-manager.test.js`, `notifier-perf.test.js`.
- Migrate raw `mkdtemp(...)` calls to `createTempDir(...)`.
- Tighten `tests/shared/local-mcp-cli.test.js:42` and add `--test-timeout=90000` to `test:integration` in `package.json`.

---

### Phase 6: Test Suite Consolidation & Cleanup

- Decompose `tests/shared/cross-service-edge-cases.test.js` into canonical domain suites and delete the grab-bag file.
- Merge `http-utils-perf.test.js` into `http-utils.test.js`, the 4 `tui-views-*.test.js` files into `tui-views.test.js`, `sqlite-driver.test.js` into `drivers-and-dashboard.test.js`, and `sse-event-store.test.js` into `mcp-transport.test.js`.
- Replace trivial constant-only checks in `scripts-setup-meshcentral.test.js`, `cursor.test.js`, and `scripts-setup-mdm.test.js` with behavioural assertions.

---

## Verification Plan

1. **Local CI Gate (Node 22+)**:
   ```bash
   npm run format && npm run build && npm run ci
   ```
   - `build:check`, `check:invariants`, `lint` (0 errors/warnings), `format:check`, `typecheck` (`tsc --noEmit` + `// @ts-check`), and `test:coverage:ci` (`lines >= 90%`, `branches >= 80%`, `functions >= 80%`).
2. **GitHub Actions 4-Job Matrix**:
   - Push to `main` via GitHub Git Data API and verify `CI` passes across all 4 jobs (`ubuntu-latest` Node 22 & 24, `windows-latest` Node 22 & 24) plus `Deploy GitHub Pages`.
