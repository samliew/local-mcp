# Startup Update Check, Auto-Update System & Developer Hub `System` Tab

## Goal Description

Add a startup and periodic (6-hour idle) update check & auto-update system to `local-mcp` that queries GitHub Releases (with npm registry fallback), surfaces an unobtrusive global update banner linking to release notes, adds a **4th `System` tab** in **Developer Hub** (`/hub?tab=system`) hosting **Runtime & Environment**, manual **Check for Updates**, **Auto-Update toggles**, **Release Notes preview**, and **Update Log viewer**, adds a clickable **version footer** across the dashboard linking to `/hub?tab=system`, and provides a platform-agnostic one-click **Update Now** workflow that works regardless of install method (`git`, `npm`, or manual build).

### Agreed Design Decisions (from `/grill-me` + Pre-Implementation Review)

1. **Update source**: GitHub Releases API (`https://api.github.com/repos/samliew/local-mcp/releases/latest`) primary, with npm registry fallback (`https://registry.npmjs.org/@samliew/local-mcp/latest`) when GitHub is rate-limited or unreachable. Ignore drafts and prereleases; verify stable semver tags.
2. **Install methods & execution**:
   - **Windows-safe `npm` execution & minimal env**: Invoke `npm` via `process.execPath` + resolved `npm-cli.js` (reusing the direct-Node pattern from `src/shared/preset-runner.js`, `shell: false`, `windowsHide: true`) with a minimal allowlisted subprocess environment (`PATH`, `HOME`/`USERPROFILE`, `APPDATA`/`LOCALAPPDATA`, `SystemRoot`, `npm_config_*`).
   - **`git` clone**: Normally refuses dirty working tree or non-`main`/`master` branch with a clear actionable error; runs `git pull --ff-only` -> `npm install` -> `scripts/build-assets.mjs` (when present).
   - **>1 week old dirty-git force rule**: If the newer release's `publishedAt` is **more than 7 days old** and the git working tree is dirty (on `main`/`master`):
     - First check `git rev-list --count @{u}..HEAD` and **refuse** automatic reset if local unpushed commits exist.
     - Save a safety backup patch (`git diff HEAD` + untracked file list) to `~/.local-mcp/logs/pre-update-dirty.patch`, and copy untracked files (excluding `.env*`, `node_modules`, `.git`) into a timestamped backup folder `~/.local-mcp/logs/pre-update-backup-<ts>/`.
     - Run `git fetch` -> `git reset --hard origin/<branch>` -> `git clean -fd -e .env -e .env.*` -> `npm install` -> `scripts/build-assets.mjs` (when present).
   - **`npm` install**: `npm install -g @samliew/local-mcp@<version>` (or local package dir update if installed in local `node_modules`).
   - **`manual` build**:
     - Restrict download URLs and redirects strictly to HTTPS on `api.github.com`, `codeload.github.com`, `github.com`, and `registry.npmjs.org`.
     - Verify npm `dist.integrity` (SHA-512 SRI hash) when falling back to npm tarball.
     - Pure-Node `.tar.gz` extractor (`node:zlib` + USTAR/PAX reader, zero new dependencies) rejecting path traversal, symlinks/hardlinks/device nodes (allowing only regular files `'0'`/`'\0'` and directories `'5'`), and enforcing max file count and max uncompressed byte cap (150 MB).
     - Stage extraction into a temporary directory first, verify `package.json` and `bin/local-mcp.js` exist, then sync over the install directory while preserving `~/.local-mcp` data and `.env*`, then run `npm install` (omitting dev deps only if `scripts/build-assets.mjs` is absent) and `scripts/build-assets.mjs` if present.
3. **Settings & Auto-Update**:
   - **Two separate toggles** (persisted in `settings.json`, shown in Developer Hub `System` tab):
     - **Check for updates on startup** (`updateCheckEnabled`, default `true`; also overridable via `--no-update-check` and `LOCAL_MCP_NO_UPDATE_CHECK=1`).
     - **Auto-install updates** (`autoUpdateEnabled`, default `false` — opt-in unattended apply + restart).
   - **Auto-update cadence & idle guard**: When `autoUpdateEnabled` is ON, checks on startup **and** periodically every **6 hours** while **idle** (no active non-SSE gateway requests, no pending operator approvals, and no active Automation workflow runs). Installs any newer stable release immediately (skips if the exact same version already failed once). If busy when the 6h timer fires, retries after 60s.
   - **Global Read-Only Mode**: Manual and automatic updates remain **allowed** even when `readOnlyMode` is ON (`POST /api/update/apply` still enforces `isSameMachineRequest(req)`).
4. **UI Placement & Surfaces**:
   - **Global top banner** (`#global-update-banner`, all pages): Message, Release Notes link, one-click **Update Now** button (with graceful "Updating and restarting…" polling/reload UX while the daemon restarts), and **Dismiss** button.
   - **Global footer** (all pages via `dashboard-shell.js`): Reads cached `package.json` version directly in `dashboard-shell.js` (optional override) and displays `Local MCP v<version>` (with subtle update indicator dot when available); clicking navigates to `/hub?tab=system`.
   - **Overview (`/`)**: Keep clean — only the global banner and global version footer.
   - **Developer Hub (`/hub?tab=system`)**: New 4th `System` tab with moved **Runtime & Environment** card, **Software Updates** card (status, install method, Check for Updates, Update Now with reconnect polling, both toggles), **Release Notes Preview** (sanitised Markdown capped at 32 KB with GitHub full-notes link), and **Update Log Viewer** (`update.log` tail).
   - **CLI Ready Banner**: One-line update notice if resolved before startup banner prints.
5. **Detached Updater Worker, Locking, Recovery & Caching**:
   - Pre-flight checks while live -> PID-based lockfile (`~/.local-mcp/update.lock` with stale-lock detection) prevents concurrent updates -> detached hidden worker (`bin/local-mcp.js update --daemon-child ...`) stops running instance (unlocking Windows native addons), applies update, logs to `~/.local-mcp/logs/update.log`, writes/clears `~/.local-mcp/last-update-error.json`, and boots the newly updated entrypoint as a daemon.
   - **Failure recovery**: If the update fails after stopping the old instance, log the error, write `last-update-error.json`, and attempt to restart the existing daemon so the service stays available.
   - **Startup diagnostics**: Feed `last-update-error.json` into `self-repair.js` startup diagnostics so unattended update failures surface in the global diagnostics banner as well as `/hub?tab=system`.
   - 1-hour on-disk TTL cache (`~/.local-mcp/update-check-cache.json`), bypassed by manual checks and 6-hour periodic checks.

---

## Proposed Changes

1. **[NEW] `src/shared/update-manager.js`** — semver compare, 7-day release age helper, install method detection (`git`/`npm`/`manual`), GitHub primary + npm fallback check with 1h cache, allowlisted HTTPS download + SRI integrity verification, pure-Node safe `.tar.gz` extractor with staging + zip-bomb/symlink guards, Windows-safe `npm-cli.js` runner with minimal env, pre-flight checks (including >7d dirty git `forceCleanGit` + unpushed-commits guard), `executeUpdate` (with `pre-update-dirty.patch` + untracked backup folder + `.env*` protection), PID lockfile helpers, `last-update-error.json` helpers, and `readUpdateLogTail`.
2. **[MODIFY] `src/shared/settings-store.js`** — add `updateCheckEnabled` (default `true`), `autoUpdateEnabled` (default `false`), and `dismissedUpdateVersion` (default `null`).
3. **[MODIFY] `src/shared/config.js`** — add `update` subcommand, `--no-update-check` / `--update-check`, `LOCAL_MCP_NO_UPDATE_CHECK=1`, and update flags.
4. **[MODIFY] `src/shared/gateway-server.js`** — track in-flight non-SSE `activeRequests` and expose `getActiveRequestCount()` for 6-hour idle auto-update detection.
5. **[MODIFY] `src/shared/self-repair.js`** — consume/surface `last-update-error.json` as a startup warning diagnostic alongside `last-build-error.json`.
6. **[MODIFY] `bin/local-mcp.js`** — add `update` command (interactive + detached `--daemon-child` worker that acquires lock, stops old instance, applies update, logs to `update.log`, restarts existing daemon on failure, and boots fresh updated daemon); add update notice to `printReadyBanner`.
7. **[MODIFY] `src/shared/orchestrator.js`** — startup check, 6-hour periodic idle auto-update loop (checking gateway non-SSE requests, pending approvals, and active automation runs), `checkForUpdates`, `dismissUpdate`, `requestUpdate`, `getUpdateLogTail`, `_spawnUpdateDaemon`, and `update` state in snapshots/SSE.
8. **[MODIFY] `src/shared/dashboard-server.js` & `src/shared/api-docs-catalog.js`** — add `GET /api/update/status`, `GET /api/update/log`, `POST /api/update/check`, `POST /api/update/dismiss`, and loopback-only `POST /api/update/apply`; wire `/hub?tab=system` data (including 32 KB-capped sanitised release notes).
9. **[MODIFY] `src/shared/dashboard-hub.js`** — add 4th `System` tab (`/hub?tab=system`), move `Runtime & Environment` onto it, add `Software Updates` card (controls + reconnect polling + both toggles), `Release Notes Preview`, and `Update Log` viewer.
10. **[MODIFY] `src/shared/dashboard-shell.js` & `src/shared/css/common.scss`** — add `#global-update-banner` (with reconnect polling) and clickable `.dashboard-footer` reading cached `package.json` version linking to `/hub?tab=system`; compile assets via `npm run build`.

---

## Verification Plan

- **Unit tests**: `tests/shared/update-manager.test.js` (semver, 7-day age rule, install detection, GitHub/npm fallback + cache, URL allowlist + SRI check, pre-flight + unpushed-commit refusal + dirty-git force-clean backup patch & `.env` preservation, safe `.tar.gz` extraction with symlink/traversal/size rejection + staging, PID lockfile, `executeUpdate`, log tail).
- **API & UI tests**: `tests/shared/update-api.test.js` (`/api/update/*` routes, loopback 403, pre-flight 409, Read-Only allowance, `/hub?tab=system` 4th tab + moved Runtime card, global banner & clickable version footer).
- **CI gate**: `npm run build`, `npm run format`, `npm run ci`.
