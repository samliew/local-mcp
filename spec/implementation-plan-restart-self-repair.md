# Implementation Plan: Resilient "Restart Local MCP" & Automated Self-Repair

## Goal

Harden the **"Restart Local MCP"** flow (`POST /api/restart`, `restart.bat`, `bin/local-mcp.js restart`, and `Orchestrator.start()`) so that every restart:

1. **Shuts down all managed processes cleanly** (including `cloudflared`, MDM/download sidecar, MeshCentral, Playwright, gateway, dashboard, and tray) with port-release verification and pre-start `EADDRINUSE` self-repair.
2. **Performs a full rebuild (`npm run build`)** to pick up changed assets and reloads all `.js` modules in a fresh Node process — falling back gracefully to last-built assets with a dashboard warning if the build fails so the user is never locked out.
3. **Restores all enabled services and the enabled public proxy (Tailscale / Cloudflare) on a best-effort basis**, renewing stale/conflicting tunnels automatically without letting a single failing service or tunnel tear down the entire daemon.
4. **Runs bounded automated diagnosis and self-repair** on startup and on demand via a new `POST /api/self-repair` endpoint, surfaced through a dismissible **Startup Diagnostics** banner in the global shell and a **Run Self-Repair** button on the Shared overview card.

---

## Current Gaps Identified

- **`Orchestrator.start()` is all-or-nothing** (`src/shared/orchestrator.js`): if any enabled service (`browser`, `folder`, `terminal`, `desktop`, `download`) or `tunnelManager.enable()` throws, `start()` catches the error and calls `this.stop()`, killing the entire daemon.
- **Build failure kills the restart** (`restart.bat`, `Orchestrator._spawnRestartDaemon()`, `bin/local-mcp.js`): if `npm run build` exits non-zero, the restart aborts and leaves the daemon stopped.
- **Incomplete orphan cleanup** (`stop.bat`, `bin/local-mcp.js`, `state.json`): `cloudflared` PID is not persisted in `state.json`, `stop.bat` does not sweep `mdmPid`/`cloudflaredPid` directly, and `Orchestrator.start()` has no pre-start `EADDRINUSE` self-repair.
- **No startup tunnel renewal**: `tunnelManager.enable()` runs once; stale Tailscale Funnel mounts or hung `cloudflared` processes are not automatically cleared and retried.
- **Restart UI race**: `shared-dashboard-view.js` polls `/api/status` after 800 ms without checking that `startedAt` changed, so it can falsely resolve against the old daemon before shutdown completes.

---

## Proposed Changes

### 1. Process Teardown, State Tracking & Port-Conflict Self-Repair

#### [MODIFY] `src/shared/orchestrator.js`
- Persist `cloudflaredPid` (from `CloudflareManager`) in `_writeStateFileNow()` alongside `pid`, `playwrightPort`, `proxyPort`, `dashboardPort`, `meshcentralPort`, `mdmPid`, and `mdmIpcPort`.
- Add a bounded pre-start port-cleanup helper (`_ensurePortFree(port, label)`) invoked when `proxy`, `gateway`, or `dashboard` hits `EADDRINUSE` during `start()`, force-killing stale listeners on that port and retrying once.

#### [MODIFY] `stop.bat`
- Extend the PowerShell safety net to also read `mdmPid` and `cloudflaredPid` from `%USERPROFILE%\.local-mcp\state.json`, force-stop those PIDs if still alive, and poll briefly (up to 3 s) until managed ports are no longer listening.

#### [MODIFY] `bin/local-mcp.js`
- In `stopRunningInstance()`, also clean up `state.mdmPid` and `state.cloudflaredPid` if still alive after graceful shutdown.

---

### 2. Full Rebuild with Non-Fatal Fallback

#### [MODIFY] `restart.bat`
- Run `call npm run build` and capture output/exit code.
- On success: delete `%USERPROFILE%\.local-mcp\last-build-error.json` if present.
- On failure: write `%USERPROFILE%\.local-mcp\last-build-error.json` (with timestamp, exit code, and error summary) and **continue** to `call "%~dp0start.bat"` so the daemon still starts with last-built assets.

#### [MODIFY] `src/shared/orchestrator.js`
- Mirror the same non-fatal build fallback in `_spawnRestartDaemon()` for the non-Windows `/bin/sh` path.
- During `start()`, check for `last-build-error.json`; if present, record a `warning` entry in `this._startupDiagnostics` (and clear the file once consumed or after next clean build).

#### [MODIFY] `bin/local-mcp.js`
- In the `restart` command, catch `runProjectBuild()` errors, write `last-build-error.json`, log a clear warning, and still proceed to `launchDaemon()`.

---

### 3. Best-Effort Service Restoration, Tunnel Renewal & Self-Repair Engine

#### [NEW] `src/shared/self-repair.js`
- Small, pure-Node ESM helper module with `// @ts-check` and strict JSDoc typedefs:
  - `DiagnosticEntry` (`{ component, severity: 'repaired' | 'degraded' | 'warning', message, repairAction?, timestamp }`).
  - `runBoundedStep({ component, startFn, repairFn, maxRetries })` for isolated best-effort service startup + single-retry self-repair.
  - `restoreTunnelWithRenewal({ provider, tunnelManager, tailscale, cloudflare, options, log })`:
    - **Tailscale**: attempts `tunnelManager.enable('tailscale', ...)`; on failure/conflict, runs `tailscale.disable()` to clear stale Funnel mounts and retries once with backoff.
    - **Cloudflare**: attempts `tunnelManager.enable('cloudflare', ...)`; on failure, stops any stale `cloudflared` process and calls `tunnelManager.regenerateTunnel()` / retries once with backoff.
    - Returns `{ ok, repaired, snapshot, diagnostic }`.

#### [MODIFY] `src/shared/orchestrator.js`
- Refactor `start()` so:
  - Core servers (`proxy`, `gateway`, `dashboard`) start with `EADDRINUSE` self-repair.
  - Each enabled service (`browser`/Playwright, `folder`, `terminal`, `desktop`/MeshCentral, `download`/MDM) starts via `runBoundedStep()` so a single service failure never aborts the daemon.
  - Enabled public proxy (`tailscale` or `cloudflare`) restores via `restoreTunnelWithRenewal()`; if still down after renewal, the daemon stays up locally and records a `degraded` diagnostic.
- Add `async runSelfRepair()` on `Orchestrator`:
  - Re-checks all enabled services that are not `running` and any enabled tunnel that is inactive/unhealthy.
  - Runs bounded repair for each, updates `this._startupDiagnostics`, broadcasts SSE state, and returns `{ ok, repaired, degraded, diagnostics }`.
- Expose `diagnostics: this._startupDiagnostics` in `getStatusSnapshot()` and `getSharedDashboardState()`.

---

### 4. Dashboard API & UI

#### [MODIFY] `src/shared/dashboard-server.js`
- Add `POST /api/self-repair` calling `this._controller.runSelfRepair()`.
- Add `POST /api/diagnostics/dismiss` to clear/dismiss current startup diagnostics.

#### [MODIFY] `src/shared/dashboard-shell.js`
- Add `#global-diagnostics-banner` alongside the existing global banners (`#global-paused-banner`, `#global-oauth-banner`, `#global-approval-banner`) so any build warning, auto-repaired item, or degraded service/tunnel is visible across all views, with **Run Self-Repair** and **Dismiss** buttons.

#### [MODIFY] `src/shared/shared-dashboard-view.js`
- Add a **Run Self-Repair** button on the Shared overview card next to **Restart Local MCP**.
- Update the `restart-daemon` client handler to capture the current `startedAt` before calling `POST /api/restart`, poll `/api/status` (up to 45 s) until `startedAt` changes (confirming the new daemon is live), and then refresh the view so any diagnostics banner appears immediately.

#### [MODIFY] `src/shared/css/common.scss`
- Add styling for `#global-diagnostics-banner` (warning/degraded/repaired states, `font-size >= 12px`), then rebuild `src/shared/css/dist/common.css` via `npm run build`.

---

## Verification Plan

### Automated Tests
- **New unit tests** (`tests/shared/self-repair.test.js`):
  - `runBoundedStep()` succeeds on first try, recovers on second try after `repairFn`, and returns `degraded` without throwing when both fail.
  - `restoreTunnelWithRenewal()` handles Tailscale stale-mount reset + retry and Cloudflare stale-process stop + regenerate.
- **Orchestrator & Dashboard tests** (`tests/shared/orchestrator.test.js`, `tests/shared/dashboard-server.test.js`):
  - Best-effort `start()` keeps gateway, dashboard, and healthy services running when one enabled service or the tunnel fails.
  - `last-build-error.json` surfaces as a `warning` diagnostic on startup.
  - `POST /api/self-repair` and `POST /api/diagnostics/dismiss` return expected JSON payloads.
- **Full CI gate**:
  - `npm run format`
  - `npm run build`
  - `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test`)

### Live End-to-End Verification
- Trigger a real restart via `POST /api/restart` (or `node bin/local-mcp.js restart`) against the local instance, verify `node bin/local-mcp.js status` reports `Local MCP: RUNNING`, confirm `http://127.0.0.1:8933` is listening with a new `startedAt`, and verify all enabled services and the enabled public proxy are restored.
