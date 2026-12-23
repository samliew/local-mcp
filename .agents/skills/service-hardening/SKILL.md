---
name: service-hardening
description: >-
  Security, lifecycle, task-agent, and Windows/Node 22 reliability checklist for
  building, wiring, or auditing local-mcp services, gateways, and sidecars.
  Activate when adding or auditing MCP tools, URL/SSRF policies, OAuth or proxy
  auth boundaries, task-agent loops, orchestrator settings/install handlers,
  child-process streamers, or dashboard API routes.
---

# Local-MCP Service Hardening Checklist

Apply this checklist when implementing, reviewing, or auditing any `local-mcp` service, gateway route, sidecar manager, task agent, or dashboard controller.

## 1. Auth, SSRF, Redirect & Input Policy

- **Internal Proxy & OAuth Boundaries:** Require a per-boot random `x-lmcp-internal-secret` (compared via `crypto.timingSafeEqual`) before trusting internal proxy headers (`x-lmcp-*`). Require per-authorisation CSRF tokens on OAuth consent POST endpoints, bind refresh tokens to `client_id`, deduplicate concurrent `refresh_token` rotations in flight during async `persist()`, enforce `oauthRes.record.allowedServices` on both MCP and REST/OpenAPI routes (`403` on mismatch), point REST/OpenAPI `401` `resource_metadata` to root `/.well-known/oauth-protected-resource`, and restrict wildcard CORS strictly to public OAuth discovery/token endpoints.
- **Gateway SSE Timeouts, SQL & Path Guards:** Exempt `/mcp/<token>` SSE paths (in addition to `/sse` and `/mcp`) from the 120s gateway request timeout. In `sql-guard.js`, handle MySQL backslash escapes (`\'`, `\"`) in `lexSql()` and block `OUTFILE`/`DUMPFILE` in read-only queries. In `path-safety.js`, canonicalize `homeDir` via `realpathSync.native()` before containment checks.
- **Fail Closed on Redirect Probes & Auth Headers:** When `resolveRedirects` is enabled, any error from `pinnedProbe()` (including timeouts and connection resets) must reject the URL - never fall back to the unprobed initial URL. Pass custom auth header names (`stripAuthHeaders`, including `apiKey` headers) to `pinnedFetch()` so they are stripped on cross-origin 3xx redirects.
- **Connect-Only IP Failover:** Restrict `pinnedFetch()` DNS/IP failover strictly to pre-response TCP/TLS connection errors - never retry the next IP after a timeout, abort, or `maxBytes` overflow. Enforce aggregate byte caps across paginated and batched calls.
- **Re-Validate Redirect Targets & CLI URLs:** After `pinnedProbe()` returns `finalUrl`, reject embedded `username`/`password` credentials on `finalUrl` in addition to re-running `validateOutboundUrl()`. Pass `resolveRedirects: true` (when internal URL blocking is active) before handing URLs to external CLI tools such as `yt-dlp` or `ffmpeg`.
- **CLI Flag-Injection, Zero-Floor & Control-Char Guards:** Validate CLI arguments against leading `-` flag injection (`assertSafeCliArg`) and path traversal. Enforce `minFreeDiskBytes` whenever `freeBytes >= 0 && freeBytes < floor` (do not skip `0`); reject all ASCII control characters (`charCode < 32 || charCode === 127`) in filenames.
- **Complete Audit Redaction:** Strip both `?query` and `#hash` fragments in audit URL sanitizers, redact embedded URLs inside `task` strings, and sanitize URLs echoed in validation error messages.
- **Explicit Strict `zodSchema` on Every MCP Tool:** Attach an explicit strict `zodSchema` (and matching `inputSchema`) to all MCP tools, including Task Agent tools in `task-agent.js`. Although `McpServiceBase.registerTool()` auto-derives a fallback via `jsonSchemaToZod()`, explicit schemas are required for `.refine()`, tight numeric/string bounds, and clear validation errors.
- **Fail Closed on Oversized SSE Frames:** Never flush raw untransformed bytes when an SSE frame exceeds `MAX_TRANSFORM_RESPONSE_BYTES`; emit a JSON-RPC error or abort the stream with an audit entry.

## 2. Task-Agent & Approval Guardrails

- **Live Policy & Read-Only Re-Check (Post-Approval):** Re-check live policy, `deps.getReadOnly()`, and Saved Action overrides _after_ operator approval resolves and before every inner mutating tool call so toggling Read-Only or updating policy mid-task blocks writes immediately.
- **Canonical `scopeKey` & Non-Grantable Destructive Tools:** Derive approval `scopeKey` from canonical structured fields (never regex-scanning truncated summaries), and set `grantable: false` on destructive or power-control actions (`remote_desktop_power`, `download_remove` with `delete_files: true`).
- **Propagate `AbortSignal` to Approvals & Handlers:** Wrap both `ctx.requestApproval` and `entry.handler(validatedArgs, innerCtx)` with the inner loop's `deadline.signal` (`Promise.race` + `signal.aborted` check) so timeouts abort pending approvals and stalled handlers promptly.
- **ApprovalQueue Single-Prompt, 200-Char Summary & Early Fail-Closed:** Check `if (!ctx.requestApproval)` fail-closed _before_ expensive screen capture or LLM calls; place short/critical fields (`durationMinutes`, `interactive`) first and cap long strings so `LocalDesktopService._buildToolContext()`'s 200-char `argsSummary` truncation does not clip them; and pass `{ ...ctx, requestApproval: undefined }` when invoking an approval-gated inner tool (e.g., `window_focus`) after the outer tool was already approved.
- **Verify Inner-Tool Results, Host Scope & Scoped `nodeId` Caching:** Check explicit success flags returned by inner tools (e.g., `focusRes?.focused === true`) rather than assuming non-throwing equals success; exclude non-local (`!isLocalHost`) device metadata from LLM diagnostic bundles; and never globally cache `listDevices()` or `resolvePath()` - scope short-TTL caching strictly to redundant within-operation verification (e.g., `_resolveVerifiedNodeId(requestedNodeId)`).

## 3. Orchestrator, Sidecar & Dashboard Wiring

- **Minimal Allowlisted Subprocess Environment:** Never pass raw `process.env` into sidecars, CLIs, or shell runners; build a minimal allowlisted environment plus explicit service variables (`buildScrubbedEnv()`).
- **Resilient Teardown & Revocation Loops:** Kill process trees and clean up running state inside `finally` blocks, and wrap per-item share/grant/session revocation calls in `try/catch` so one failure never leaves remaining bearer links active.
- **Sync `McpServiceBase` on Enable Toggle:** In per-service `update<Svc>Settings()`, call `service.start()` / `service.stop()` when `enabled` changes (matching `_applySettings()`), not just `service.enabled = ...`.
- **Install/Restart Mutex:** Guard `restart*` and `update*Settings` against in-flight installer promises (`_mdmInstallPromise` / `state === 'installing'`) so a sidecar is never spawned mid-extraction; return HTTP `409` on conflict.
- **Structured `400`/`403`/`503` Responses & Error Toasts:** Validate dashboard action payloads (`action`, integer `ids`) and map client/IPC `invalid_argument` errors to `400` instead of letting them bubble as `500`. Give every dashboard `fetch()` handler a `catch` block that surfaces network/JSON errors via `window.showToast(..., { type: 'error' })`, and guard percentage math with `Number.isFinite(...)`.
- **Confirm-Gated Toggles (`data-no-autosave` + Dependent Rollback):** Checkboxes requiring `window.lmcpConfirm` before enabling must use `data-no-autosave="true"` (never `data-autosave-key`, which persists before the async modal resolves), prompt only on `false -> true`, revert `.checked` on cancel, and snapshot/roll back dependent controls (`disabled`, `checked`, `title`, `.danger-state`) if the manual `POST` fails.

## 4. Windows & Node 22 Stream, Timer & Process Hygiene

- **UTF-8 Chunk Decoding:** Decode chunked `stdout`/`stderr` NDJSON streams with `new StringDecoder('utf8')` and flush `.end()` on `close` - never decode arbitrary `data` chunks independently with `.toString('utf8')`.
- **Hidden Process-Tree Teardown (`killProcessTree`):** Use shared `killProcessTree()` from `src/shared/force-stop.js` (hidden `taskkill /PID <pid> /T /F` on Windows; `SIGTERM` -> `SIGKILL` on POSIX) rather than raw `tree-kill`, and await pending kill promises in `stopActiveProcesses()`.
- **No `.unref()` on Bounded Awaited Timers (Node 22):** Never call `.unref()` on short-lived, `finally`-cleared timers that back an awaited `Promise` (e.g., task deadlines, port-polling retries, `_runWithTimeout`), as Node 22's `node:test` exits early with `Promise resolution is still pending but the event loop has already resolved`. Reserve `.unref()` strictly for long-lived background intervals and idle-eviction timers.
- **Windows 8.3 Temp-Path Canonicalisation:** Wrap `mkdtemp(path.join(os.tmpdir(), ...))` in `await realpath(...)` in tests comparing paths against `realpathSync()` or symlink-escape guards so Windows `RUNNER~1` short paths match canonical paths.
- **Close Write Streams Before `rm()` & Atomic Binary Swap:** On stream abort/error, await `ws.once('close', ...)` after `ws.destroy()` before deleting temporary files to prevent Windows `EBUSY`/`EPERM` cleanup failures. Move existing managed binaries to a staging backup directory before moving new binaries in, and restore on error.

## Verification

After applying changes to any service or sidecar:

1. Run `npm run format` (and `npm run build` if `src/shared/css/common.scss` or MCP App sources changed).
2. Run `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test:coverage:ci`) and confirm exit code `0` across Ubuntu and Windows on Node 22 and 24.
3. When unit-testing tools via `svc.callTool(...)`, assert on the raw handler return object directly (`.structuredContent` is only added by `_formatToolResult()` during JSON-RPC dispatch).
