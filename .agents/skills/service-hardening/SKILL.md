---
name: service-hardening
description: >-
  Security, lifecycle, task-agent, and Windows reliability checklist for
  building, wiring, or reviewing local-mcp services and sidecars. Activate when
  adding or auditing MCP tools, URL/SSRF policies, task-agent loops,
  orchestrator settings/install handlers, child-process streamers, or dashboard
  API routes.
---

# Local-MCP Service Hardening Checklist

Apply this checklist when implementing or reviewing any `local-mcp` service,
sidecar manager, task agent, or dashboard controller.

## 1. SSRF, Redirect & Input Policy

- **Fail Closed on Redirect Probes:** When `resolveRedirects` is enabled, any
  error from `pinnedProbe()` (including timeouts and connection resets) must
  reject the URL — never fall back to the unprobed initial URL.
- **Re-Validate Redirect Targets:** After `pinnedProbe()` returns `finalUrl`,
  reject embedded `username`/`password` credentials on `finalUrl` in addition to
  re-running `validateOutboundUrl()`.
- **Pre-Validate CLI Media URLs:** Pass `resolveRedirects: true` (when internal
  URL blocking is active) before handing URLs to external CLI tools such as
  `yt-dlp` or `ffmpeg`.
- **Zero-Floor & Control-Char Guards:** Enforce `minFreeDiskBytes` whenever
  `freeBytes >= 0 && freeBytes < floor` (do not skip `0`); reject all ASCII
  control characters (`charCode < 32 || charCode === 127`) in filenames.
- **Complete Audit Redaction:** Strip both `?query` and `#hash` fragments in
  audit URL sanitizers, redact embedded URLs inside `task` strings, and sanitize
  URLs echoed in validation error messages.

## 2. Task-Agent Inner Tool Guardrails

- **Live Read-Only Re-Check:** Inside `executeTool`, re-check
  `deps.getReadOnly()` before every inner mutating tool call so toggling
  Read-Only mid-task blocks subsequent writes immediately.
- **Propagate `AbortSignal` to Approvals & Handlers:** Wrap both
  `ctx.requestApproval` and `entry.handler(validatedArgs, innerCtx)` with the
  inner loop's `deadline.signal` (`Promise.race` + `signal.aborted` check) so
  timeouts abort pending approvals and stalled handlers promptly.

## 3. Orchestrator, Sidecar & Dashboard Wiring

- **Sync `McpServiceBase` on Enable Toggle:** In per-service
  `update<Svc>Settings()`, call `service.start()` / `service.stop()` when
  `enabled` changes (matching `_applySettings()`), not just `service.enabled = ...`.
- **Install/Restart Mutex:** Guard `restart*` and `update*Settings` against
  in-flight installer promises (`_mdmInstallPromise` / `state === 'installing'`)
  so a sidecar is never spawned mid-extraction; return HTTP `409` on conflict.
- **Structured `400`/`403`/`503` Responses:** Validate dashboard action payloads
  (`action`, integer `ids`) and map client/IPC `invalid_argument` errors to
  `400` instead of letting them bubble as `500`.
- **Dashboard `fetch()` Error Toasts:** Give every dashboard `fetch()` handler a
  `catch` block that surfaces network/JSON errors via `window.showToast(..., { type: 'error' })`,
  and guard percentage math with `Number.isFinite(...)`.

## 4. Windows Stream, Installer & Child-Tree Hygiene

- **UTF-8 Chunk Decoding:** Decode chunked `stdout`/`stderr` NDJSON streams with
  `new StringDecoder('utf8')` and flush `.end()` on `close` — never decode
  arbitrary `data` chunks independently with `.toString('utf8')`.
- **Await Pending `tree-kill` Promises:** Track active `tree-kill` promises in a
  `Set` and await them in `stopActiveProcesses()` even after a child has already
  been removed from `_activeChildren` on timeout or abort.
- **Close Write Streams Before `rm()`:** On stream abort/error, await
  `ws.once('close', ...)` after `ws.destroy()` before deleting temporary files
  to prevent Windows `EBUSY`/`EPERM` cleanup failures.
- **Backup & Rollback on Binary Swap:** Move existing managed binaries to a
  staging backup directory before moving new binaries in, and restore on error.

## Verification

After applying changes to any service or sidecar:

1. Run `npm run format` (and `npm run build` if `src/shared/css/common.scss` changed).
2. Run `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `npm test`) and confirm exit code `0`.
