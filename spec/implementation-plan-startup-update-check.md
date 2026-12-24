# Startup Update Check, Auto-Update System & Developer Hub `System` Tab

## Goal Description

Add a startup and periodic (6-hour idle) update check & auto-update system to `local-mcp` that queries GitHub Releases (with npm registry fallback), surfaces an unobtrusive global update banner linking to release notes, adds a **4th `System` tab** in **Developer Hub** (`/hub?tab=system`) hosting **Runtime & Environment**, manual **Check for Updates**, **Auto-Update toggles**, **Release Notes preview**, and **Update Log viewer**, adds a clickable **version footer** across the dashboard linking to `/hub?tab=system`, and provides a platform-agnostic one-click **Update Now** workflow that works regardless of install method (`git`, `npm`, or manual build).

### Agreed Design Decisions (from `/grill-me`)

1. **Update source**: GitHub Releases API (`https://api.github.com/repos/samliew/local-mcp/releases/latest`) primary, with npm registry fallback (`https://registry.npmjs.org/@samliew/local-mcp/latest`) when GitHub is rate-limited or unreachable.
2. **Install methods & execution**:
   - **`git` clone**: Normally refuses dirty working tree or non-`main`/`master` branch with a clear actionable error; runs `git pull --ff-only` -> `npm install` -> `npm run build` (when `scripts/build-assets.mjs` exists).
   - **>1 week old dirty-git force rule**: If the newer release's `publishedAt` is **more than 7 days old** and the git working tree is dirty (on `main`/`master`), save a safety backup patch (`git diff HEAD` + untracked file list) to `~/.local-mcp/logs/pre-update-dirty.patch`, then run `git fetch` -> `git reset --hard origin/<branch>` -> `git clean -fd` -> `npm install` -> `npm run build`.
   - **`npm` install**: `npm install -g @samliew/local-mcp@<version>` (or local package dir update if installed in local `node_modules`).
   - **`manual` build**: Download validated GitHub release tarball (or npm tarball fallback), extract over the install directory via pure Node.js (`node:zlib` + USTAR/PAX tar reader with path-traversal protection, zero new dependencies), preserving `~/.local-mcp` data and `.env`, then run `npm install` (omitting dev deps only if `scripts/build-assets.mjs` is absent) and `npm run build` if present.
3. **Settings & Auto-Update**:
   - **Two separate toggles** (persisted in `settings.json`, shown in Developer Hub `System` tab):
     - **Check for updates on startup** (`updateCheckEnabled`, default `true`; also overridable via `--no-update-check` and `LOCAL_MCP_NO_UPDATE_CHECK=1`).
     - **Auto-install updates** (`autoUpdateEnabled`, default `false` — opt-in unattended apply + restart).
   - **Auto-update cadence & idle guard**: When `autoUpdateEnabled` is ON, checks on startup **and** periodically every **6 hours** while **idle** (no active in-flight MCP requests). Installs any newer stable release immediately (skips if the exact same version already failed once). If busy when the 6h timer fires, retries after 60s.
   - **Global Read-Only Mode**: Manual and automatic updates remain **allowed** even when `readOnlyMode` is ON (`POST /api/update/apply` still enforces `isSameMachineRequest(req)`).
4. **UI Placement & Surfaces**:
   - **Global top banner** (`#global-update-banner`, all pages): Message, Release Notes link, one-click **Update Now** button, and **Dismiss** button.
   - **Global footer** (all pages via `dashboard-shell.js`): Displays `Local MCP v<version>` (with subtle update indicator dot when available); clicking navigates to `/hub?tab=system`.
   - **Overview (`/`)**: Keep clean — only the global banner and global version footer.
   - **Developer Hub (`/hub?tab=system`)**: New 4th `System` tab with moved **Runtime & Environment** card, **Software Updates** card (status, install method, Check for Updates, Update Now, both toggles), **Release Notes Preview** (sanitized Markdown), and **Update Log Viewer** (`update.log` tail).
   - **CLI Ready Banner**: One-line update notice if resolved before startup banner prints.
5. **Detached Updater Worker & Caching**:
   - Pre-flight checks while live -> detached hidden worker (`bin/local-mcp.js update --daemon-child ...`) stops running instance (unlocking Windows native addons), applies update, logs to `~/.local-mcp/logs/update.log`, writes/clears `~/.local-mcp/last-update-error.json`, and boots the newly updated entrypoint as a daemon.
   - 1-hour on-disk TTL cache (`~/.local-mcp/update-check-cache.json`), bypassed by manual checks and 6-hour periodic checks.

---

## Proposed Changes

1. **[NEW] `src/shared/update-manager.js`** — semver compare, 7-day release age helper, install method detection (`git`/`npm`/`manual`), GitHub primary + npm fallback check with 1h cache, pre-flight checks (including >7d dirty git `forceCleanGit`), pure-Node safe `.tar.gz` extractor, `executeUpdate` (with `pre-update-dirty.patch` backup on force-clean), `last-update-error.json` helpers, and `readUpdateLogTail`.
2. **[MODIFY] `src/shared/settings-store.js`** — add `updateCheckEnabled` (default `true`), `autoUpdateEnabled` (default `false`), and `dismissedUpdateVersion` (default `null`).
3. **[MODIFY] `src/shared/config.js`** — add `update` subcommand, `--no-update-check` / `--update-check`, `LOCAL_MCP_NO_UPDATE_CHECK=1`, and update flags.
4. **[MODIFY] `src/shared/gateway-server.js`** — track in-flight `activeRequests` and expose `getActiveRequestCount()` for 6-hour idle auto-update detection.
5. **[MODIFY] `bin/local-mcp.js`** — add `update` command (interactive + detached `--daemon-child` worker that stops old instance, applies update, logs to `update.log`, and boots fresh updated daemon); add update notice to `printReadyBanner`.
6. **[MODIFY] `src/shared/orchestrator.js`** — startup check, 6-hour periodic idle auto-update loop, `checkForUpdates`, `dismissUpdate`, `requestUpdate`, `getUpdateLogTail`, `_spawnUpdateDaemon`, and `update` state in snapshots/SSE.
7. **[MODIFY] `src/shared/dashboard-server.js` & `src/shared/api-docs-catalog.js`** — add `GET /api/update/status`, `GET /api/update/log`, `POST /api/update/check`, `POST /api/update/dismiss`, and loopback-only `POST /api/update/apply`; wire `/hub?tab=system` data and footer version.
8. **[MODIFY] `src/shared/dashboard-hub.js`** — add 4th `System` tab (`/hub?tab=system`), move `Runtime & Environment` onto it, add `Software Updates` card (controls + both toggles), `Release Notes Preview`, and `Update Log` viewer.
9. **[MODIFY] `src/shared/dashboard-shell.js` & `src/shared/css/common.scss`** — add `#global-update-banner` and clickable `.dashboard-footer` version link to `/hub?tab=system`; compile assets via `npm run build`.

---

## Verification Plan

- **Unit tests**: `tests/shared/update-manager.test.js` (semver, 7-day age rule, install detection, GitHub/npm fallback + cache, pre-flight + dirty-git force-clean backup patch, safe `.tar.gz` extraction, `executeUpdate`, log tail).
- **API & UI tests**: `tests/shared/update-api.test.js` (`/api/update/*` routes, loopback 403, pre-flight 409, Read-Only allowance, `/hub?tab=system` 4th tab + moved Runtime card, global banner & clickable version footer).
- **CI gate**: `npm run build`, `npm run format`, `npm run ci`.
