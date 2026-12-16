# Implementation Plan: Mister Download Manager Integration as Local Download

This plan integrates **Mister Download Manager** (`anefzaoui/misterdownloadmanager`, v0.6.0, GPL-3.0) into `local-mcp` as a new first-class **Local Download** service (`src/local-download/`, `/download/mcp`), using **Option A (Native `McpServiceBase` over MDM's local TCP JSON-line Automation API + bounded JSON CLI)**.

It is tailored to `local-mcp`'s existing architecture: Node.js 22+ native ESM, `// @ts-check` + strict JSDoc, `zod`, `tree-kill`, isolated `<config.dataDir>` runtime storage, unified `/mcp` gateway, `ssrf-guard.js`, `ApprovalQueue`, loopback/LAN dashboard, and `npm run ci`.

---

## Dependency & Licence Analysis (`spec/rules.md` Compliance)

| Component | Why Native Node.js Is Insufficient | Weight, Maintenance & Security | Licence & Type Safety (`@ts-check`) |
| --- | --- | --- | --- |
| **Mister Download Manager (`misterdownloadmanager`)** (External sidecar binary, **not** an npm package) | Provides a pure-Rust multi-connection HTTP(S)/FTP(S) download engine (up to 128 segments), crash-safe atomic resume, queues, speed limits, checksum verification, BitTorrent/magnet (`librqbit`), and `yt-dlp`/`ffmpeg` inspection. Re-implementing a segmented resumable download engine natively in Node.js is out of scope. | **Zero new npm dependencies.** Official portable archives (`portable.zip` on Windows, `linux-*.tar.gz` on Linux) are downloaded on demand at runtime into `<config.binDir>/mdm/` and verified against the release's `SHA256SUMS.txt` using native `node:crypto` before extraction. Note: Windows v0.6.0 binaries are currently unsigned upstream; SmartScreen/AV notices are documented in the Setup Guide. | **GPL-3.0 / MIT boundary preserved:** No MDM source code or binaries are committed into `local-mcp` (MIT). `local-mcp` downloads official release binaries at runtime and communicates strictly out-of-process over local loopback TCP sockets (`node:net`) and CLI arguments (`child_process.execFile` / `spawn`, `shell: false`). Zero `@ts-check` friction. |
| **Archive inspection & extraction** (Zero-dep pure-JS ZIP + OS `tar`) | Needed to unpack MDM's portable `.zip` (Windows) and `.tar.gz` (Linux), and to power the `download_inspect_archive` / `download_extract_archive` MCP tools cross-platform. Note: GNU `tar` on Linux does **not** support `.zip` files, and `tar -tf` omits uncompressed sizes and symlink types. | Zero extra npm dependencies. Shared `src/local-download/archive.js` implements a compact pure-JS ZIP Central Directory reader/extractor (`node:fs` + `node:zlib.inflateRaw`) for `.zip` on all platforms, and uses verbose `tar -tvf` / `tar -tvzf` (`shell: false`, cross-platform BSD/GNU parser) for `.tar`/`.tar.gz`/`.tgz`. Rejects Zip-Slip / Tar-Slip paths (`..`, absolute paths, drive letters), all symlinks/hardlinks/device nodes, and uncompressed size/entry-count bombs **before** extracting. | Pure-JS ZIP + `execFile('tar', [...], { shell: false })` (with `--no-same-owner --no-same-permissions` on POSIX). Fully typed with JSDoc. |

---

## Goals & Required Defaults

| Requirement | Default / Behaviour |
| --- | --- |
| **Service Identity** | `id: 'download'`, `name: 'Local Download'`, `routePrefix: '/download'`, `dashboardPath: '/download'`, OAuth 2.1 scopes `['download:read', 'download:write']`. Matches `local-mcp`'s singular service naming (`browser`, `folder`, `terminal`, `desktop`, `download`). |
| **Sidecar Installation & Isolation** | Portable MDM binaries live in `<config.binDir>/mdm/` (`~/.local-mcp/bin/mdm/`, overridable via `LOCAL_MCP_MDM_BIN_DIR` or `services.download.binaryPath`). Runtime state lives strictly in `<config.dataDir>/download/data/` (`downloads.json`, `settings.json`, `ipc.json`, logs, helpers; overridable via `LOCAL_MCP_DOWNLOAD_DIR`). Zero registry writes; `%APPDATA%` is never touched. |
| **Checksum-Verified Download** | Auto-installer (`src/local-download/mdm-installer.js` & `scripts/setup-mdm.mjs`) fetches the pinned or latest official GitHub release archive plus `SHA256SUMS.txt`, verifies the SHA-256 digest before extraction, blocks archive path traversal, and runs `misterdownloadmanager --self-check`. |
| **Headless Loopback-Only Daemon** | Spawned with `['--headless', '--data', dataDir, '--downloads', defaultDownloadDir]` and `env: { MDM_REMOTE: 'off', MDM_ARIA2: 'off', MDM_DATA_DIR: dataDir, MDM_DOWNLOADS: defaultDownloadDir }`. Disabling `MDM_REMOTE` prevents MDM from opening its LAN HTTPS server on port `8463`. |
| **Automation API Handshake** | After `data/ipc.json` appears, `MdmManager` connects to `127.0.0.1:<port>` and explicitly sends `{"token": "<token>", "api": true}` (ensuring the Automation API is active in `--headless` mode), then confirms readiness with `{"token": "<token>", "query": "list"}`. |
| **Download Folder Confinement** | `defaultDownloadDir` defaults to `path.join(os.homedir(), 'Downloads')` and is validated with `validateMountPathSafety()` (moved to `src/shared/path-safety.js` and re-exported by `src/local-folder/mount-manager.js` to avoid `shared -> local-folder` coupling), blocking filesystem roots, OS system directories, `~/.local-mcp`, UNC network shares, and raw user home. If the runtime default `~/Downloads` fails validation (e.g. symlink/junction to `D:\` or UNC share, or missing on headless Linux), startup degrades gracefully with a Setup Guide warning and blocks MCP additions until a valid folder is configured. MCP callers may only target `defaultDownloadDir`, configured `allowedDownloadDirs`, or subdirectories within them — never arbitrary disk paths. |
| **SSRF & Protocol Guardrails** | `blockInternalUrls: true` by default: every `http:`/`https:` URL (and `referer`) is validated via `validateOutboundUrl()` in `src/shared/ssrf-guard.js`, and redirects are pre-resolved in Node.js via `pinnedProbe()` (validating every hop and handing the final validated URL to MDM so a public URL cannot 302-redirect MDM to loopback/metadata). Residual DNS-rebinding window and `yt-dlp` media-playlist redirects are documented. `allowFtp: false` and `allowTorrents: false` by default (opt-in per-service toggles); FTP(S) enforces an explicit hostname blocklist + DNS + `isPrivateIp()` check since `validateOutboundUrl()` is HTTP(S)-only. |
| **Disk-Space Safety Guardrail** | `minFreeDiskBytes` defaults to `1 GiB` (`1073741824`; `0` disables) and is checked against MDM's reported `list().free` bytes before `download_add`, `download_add_batch`, and `download_video` to prevent disk-exhaustion DoS. |
| **Read-Only Mode & Emergency Kill Switch** | Effective Read-Only = `services.download.readOnly \|\| settings.readOnlyMode`. Blocks mutating tools (`download_add`, `download_add_batch`, `download_and_wait`, `download_video`, `download_resume`, `download_retry_failed`, `download_remove`, `download_cleanup`, `download_queue_control` `start`, `download_extract_archive`, `download_run_task`) and write dashboard endpoints. **Kill-switch exception:** `download_pause`, `download_queue_control` (`action: 'stop'`), `POST /api/download/action` (`pause`), and `POST /api/download/queue` (`stop_queue`) remain **allowed** even when Read-Only Mode is ON so runaway transfers can always be halted (including over OpenAPI via `readOnlyAllowed` alignment in `openapi-generator.js`). Fast kill-switch/status tools bypass long-running wait semaphores so active waits can never starve `download_pause`. **Global Pause (`/api/pause`)** blocks new MCP/OpenAPI calls while leaving in-flight MDM transfers running unless the operator pauses them explicitly. |
| **MCP Approval Gate** | `download_remove` (`delete_files: true`), `download_extract_archive`, `download_run_task`, and `magnet:` additions **always** require human approval via `ApprovalQueue` (`ctx.requestApproval`) when called via MCP/OpenAPI. Optional `requireApprovalForAdd` toggle (default `false`) can also hold all new MCP download additions (`download_add`, `download_add_batch`, `download_and_wait`, `download_video`) in `ApprovalQueue`. Dashboard UI actions skip `ApprovalQueue` because the operator triggers them directly. |
| **Task Agent Integration** | Owns `services.download.taskAgent` settings (`DEFAULT_TASK_AGENT_SETTINGS`) and `#sec-download-agent` section via `renderTaskAgentSectionHtml()` / `renderTaskAgentClientScript()`, backed by the shared `LlmProviderRouter` for `download_run_task`. |
| **Secret & Signed-URL Redaction** | Adds a `_sanitizeAuditArgs(toolName, args)` hook in `McpServiceBase` (and `plugin.sanitizeAuditArgs?.()` in `RestRouter`) plus sanitized `ApprovalQueue` `argsSummary` so `redactUrlsInAudit: true` strips arbitrary query strings and embedded URL credentials across direct MCP, unified `/mcp`, OpenAPI REST, SQLite, SSE, and approval feeds; redacts `ipc.json` tokens and `Cookie` headers from sidecar logs; blocks `ipc.json` + `aria2-secret` in `src/local-folder/secret-guard.js`. |
| **Lifecycle & Restarts** | Non-blocking background start on `local-mcp` startup (never blocks `/mcp` or dashboard startup if MDM is not installed yet or fails to start). `Orchestrator` re-writes `state.json` on every `MdmManager` state transition (`running`/`stopped`/`crashed`) so `mdmPid` and `mdmIpcPort` stay accurate, with `data/ipc.json` fallback in CLI/batch stop scripts. **Quick Restart** reloads service config/tools and leaves MDM running so active downloads are not interrupted; **Full Restart** and graceful `local-mcp stop` send `{"exit": true}` over IPC (bounded timeout) so MDM flushes `downloads.json` cleanly before `tree-kill` fallback, and also terminate any in-flight `video-get` CLI child trees. |
| **OpenAPI & Unified `/mcp` Exposure** | Follows `services.download.enableOpenApi` (inheriting Read-Only, disabled-tool, and `ApprovalQueue` checks) and registers automatically with `ServiceRegistry` and `UnifiedMcpGateway`. |

---

## Rollout Order

| Phase | Scope | Primary Files |
| --- | --- | --- |
| **Phase 1** | Config, settings schema, shared path-safety & `pinnedProbe`, Secret Guard, cross-platform safe archive helper & checksum-verified portable installer | `src/shared/config.js`, `src/shared/path-safety.js`, `src/local-folder/mount-manager.js`, `src/shared/settings-store.js`, `src/shared/ssrf-guard.js`, `src/local-folder/secret-guard.js`, `src/local-download/archive.js`, `src/local-download/mdm-installer.js`, `scripts/setup-mdm.mjs`, `package.json` |
| **Phase 2** | Native TCP JSON-line IPC client, bounded/streaming JSON CLI runner & MDM process supervisor | `src/local-download/mdm-client.js`, `src/local-download/mdm-manager.js` |
| **Phase 3** | Download security policy, 19 v1 MCP tools (core + synthetic + Task Agent), `LocalDownloadService` & cross-cutting orchestrator/audit/OpenAPI/CLI/TUI/shutdown wiring | `src/local-download/policy.js`, `src/local-download/tools.js`, `src/local-download/task-agent.js`, `src/local-download/service.js`, `src/shared/mcp-service-base.js`, `src/shared/rest-router.js`, `src/shared/openapi-generator.js`, `src/shared/orchestrator.js`, `src/shared/audit-store.js`, `src/shared/audit-log.js`, `src/shared/audit-formatter.js`, `src/shared/unified-mcp.js`, `src/shared/doctor.js`, `src/shared/tui/views/overview.js`, `bin/local-mcp.js`, `stop.bat` |
| **Phase 4** | `/download` dashboard view (incl. `#sec-download-agent`), `/api/download/*` routes & shared SCSS | `src/local-download/dashboard-view.js`, `src/shared/dashboard-server.js`, `src/shared/dashboard-ui.js`, `src/shared/css/common.scss` |
| **Phase 5** | Unit, security & opt-in live integration tests, docs & CI verification | `tests/local-download/*.test.js`, `tests/integration/local-download.test.js`, `spec/architecture.md`, `spec/requirements.md`, `spec/task.md`, `README.md`, `npm run ci` |

---

## Phase 1: Config, Settings, Secret Guard & Portable Sidecar Installer

### 1.1 Supported Release Assets (Verified Against v0.6.0 `SHA256SUMS.txt`)

| Platform & Arch | Official Release Asset | Binary Layout |
| --- | --- | --- |
| `win32:x64` | `MisterDownloadManager-<ver>-portable.zip` | `misterdownloadmanager.exe`, `misterdownloadmanager-cli.exe`, bundled `ffmpeg/` |
| `win32:arm64` | `MisterDownloadManager-<ver>-portable-arm64.zip` | `misterdownloadmanager.exe`, `misterdownloadmanager-cli.exe`, bundled `ffmpeg/` |
| `win32:ia32` | `MisterDownloadManager-<ver>-portable-x86.zip` | `misterdownloadmanager.exe`, `misterdownloadmanager-cli.exe`, bundled `ffmpeg/` |
| `linux:x64` | `MisterDownloadManager-<ver>-linux-x86_64.tar.gz` | `misterdownloadmanager`, `misterdownloadmanager-cli` |
| `linux:arm64` | `MisterDownloadManager-<ver>-linux-arm64.tar.gz` | `misterdownloadmanager`, `misterdownloadmanager-cli` |
| `darwin:*` | `.dmg` only upstream (experimental, un-notarised) | Auto-download returns a clear error instructing the operator to install MDM manually and point `services.download.binaryPath` to `/Applications/Mister Download Manager.app/Contents/MacOS/misterdownloadmanager`. |

> **Version pinning:** Default `DEFAULT_MDM_VERSION = '0.6.0'` (tested release) with an optional `version: 'latest'` mode that resolves the latest GitHub tag via redirect (`https://github.com/anefzaoui/misterdownloadmanager/releases/latest`) before fetching `SHA256SUMS.txt` from that exact tag URL.

### 1.2 New Modules: `src/local-download/archive.js`, `src/local-download/mdm-installer.js` & CLI Script `scripts/setup-mdm.mjs`

0. **`src/local-download/archive.js` (shared cross-platform safe archive inspection & extraction):**
   * **`.zip` handling (pure JS, zero deps):** Implements a compact ZIP Central Directory parser & streaming extractor (`node:fs` + `node:zlib.inflateRaw`) so `.zip` inspection and extraction work identically on Windows, Linux (where GNU `tar` does **not** support `.zip`), and macOS, while providing exact uncompressed byte sizes and Unix mode/symlink flags before any bytes are written.
   * **`.tar` / `.tar.gz` / `.tgz` handling (OS `tar`):** Uses verbose listing (`tar -tvf` / `tar -tvzf`, `shell: false`, `windowsHide: true`, with a cross-platform parser handling both BSD `bsdtar` and GNU `tar` columns) so entry types and uncompressed sizes are validated *before* extraction.
   * `listArchiveEntries(archivePath, { execFileFn, maxEntries })` — inspects `.zip`, `.tar`, `.tar.gz`, and `.tgz`, validating every entry against Zip-Slip / Tar-Slip (`..`, leading `/` or `\`, Windows drive letters, UNC paths, NUL bytes) and flagging any non-regular-file/non-directory entry (symlinks `l`, hardlinks `h`, device nodes, FIFOs), returning `{ format, entryCount, totalUncompressedBytes, truncated, unsafeEntries, entries }`.
   * `extractArchiveSafely(archivePath, destDir, { execFileFn, maxEntries, maxTotalBytes })` — runs `listArchiveEntries()` first, **refuses extraction before touching disk** if any unsafe entry (traversal, symlink, hardlink, special file) is detected or if `entryCount > maxEntries` / `totalUncompressedBytes > maxTotalBytes` (defeating zip bombs and symlink-chain writes), extracts into a staging directory inside `destDir` (passing `--no-same-owner --no-same-permissions` to `tar` on POSIX; enforcing streaming byte caps during ZIP inflate), re-verifies extracted paths stay within `destDir`, and returns extracted paths and counts. Reused by both `mdm-installer.js` and the `download_inspect_archive` / `download_extract_archive` MCP tools.

Export testable installer functions (injectable `fetchFn`, `execFileFn`, `platform`, `arch`) following `src/shared/cloudflare-manager.js` and `scripts/setup-meshcentral.mjs`:

1. **`resolveMdmBinaries({ binDir, binaryPath, platform })`**:
   * Checks explicit `binaryPath` first (if configured), then `<binDir>/misterdownloadmanager[.exe]` and `<binDir>/misterdownloadmanager-cli[.exe]`.
   * Reads `<binDir>/version.json` if present (`{ version, asset, sha256, installedAt }`).
2. **`installMdmPortable({ binDir, version, fetchFn, execFileFn, signal })`**:
   * Downloads `SHA256SUMS.txt` from `https://github.com/anefzaoui/misterdownloadmanager/releases/download/v<ver>/SHA256SUMS.txt` and parses the exact 64-char hex SHA-256 for the platform asset.
   * Streams the archive to a temporary file inside `<binDir>` (`<asset>.tmp-<pid>-<rand>`), computing SHA-256 on the fly and failing closed if the digest does not match `SHA256SUMS.txt`.
   * Extracts into a clean staging folder (`<binDir>/.staging-<rand>`) via `extractArchiveSafely()` (using pure-JS ZIP on Windows and `tar -tvzf`/`-xzf` on Linux), rejecting traversal/symlink entries and flattening any single top-level directory if present.
   * Ensures executable bits (`0o755`) on POSIX, removes any bundled empty `data/` folder inside `<binDir>` (so portable state stays strictly in `<config.dataDir>/download/data/` via `--data`), writes `version.json`, and swaps binaries into `<binDir>`. **Windows upgrade safety:** callers (`Orchestrator.installMdmSidecar` / `setup-mdm.mjs`) must stop any running `MdmManager` instance and wait for full process exit before calling `installMdmPortable()` (avoiding `EPERM`/`EBUSY` on locked `.exe` files), guarded by a single-flight install lock.
   * Runs `runMdmSelfCheck(appBin)` and returns `{ ok, version, appBin, cliBin, sha256, selfCheck }`.
3. **`runMdmSelfCheck(appBin, { execFileFn, timeoutMs })`**:
   * Executes `appBin` with `['--self-check']` (`shell: false`, `windowsHide: true`, timeout `15_000` ms).
   * Parses `mdm-self-check/1 code=<n> missing=<list> runtime=<st> libraries=<st> renderer=<st> helpers=<st>`.
   * Maps exit codes to clear operator diagnostics (`0` = ready; `10` = missing Microsoft Visual C++ Redistributable on Windows; `11` = missing Linux shared library; `12` = renderer unavailable — note `--headless` does not open windows, so code `12` is surfaced as a non-fatal warning for headless mode; `20` = check timed out).
4. **`scripts/setup-mdm.mjs`** + `package.json` `"setup:mdm": "node scripts/setup-mdm.mjs"`:
   * Standalone idempotent CLI entrypoint (no `postinstall` hook, matching MeshCentral's policy so `npm install` and CI stay fast and offline-safe).

### 1.3 Config, Shared Path Safety, SSRF Probe, Settings & Secret Guard

* **Extract `src/shared/path-safety.js` (re-exported by `src/local-folder/mount-manager.js`):**
  * Move `validateMountPathSafety()` out of `src/local-folder/mount-manager.js` into `src/shared/path-safety.js` (preserving the existing export from `mount-manager.js`) so `src/shared/settings-store.js` and `src/local-download/policy.js` can use it without introducing a `shared -> local-folder` runtime dependency.
* **Update `src/shared/ssrf-guard.js`:**
  * Add `pinnedProbe(rawUrl, { timeoutMs, maxRedirects, headers, lookupFn, signal })`: performs an IP-pinned `HEAD` request (re-validating every redirect hop via `validateOutboundUrl()`, stripping auth headers on cross-origin hops) with a `GET` + `Range: bytes=0-0` fallback when `HEAD` returns `405`/`501` or omits `Content-Length`. Immediately destroys the response stream without buffering the body if a server ignores `Range` and returns `200 OK`. Returns `{ finalUrl, status, contentType, contentDisposition, contentLength, acceptRanges, etag, lastModified }`.
* **Update `src/shared/config.js`:**
  * Resolve `downloadDir` from `LOCAL_MCP_DOWNLOAD_DIR || path.join(dataDir, 'download')` (holds `data/`).
  * Resolve `mdmBinDir` from `LOCAL_MCP_MDM_BIN_DIR || path.join(binDir, 'mdm')`.
  * Propagate `--enable-openapi` to `services.download.enableOpenApi`.
* **Update `src/shared/settings-store.js`:**
  * Add `DownloadServiceSettings` `@typedef` and `DEFAULT_DOWNLOAD_SETTINGS` under `services.download`:
    ```js
    download: {
      enabled: true,
      trayEnabled: false,             // Off by default to avoid tray clutter; toggleable in Shared Settings
      readOnly: false,
      enableOpenApi: false,
      autoStartSidecar: true,         // Start MDM --headless automatically when installed
      binaryPath: '',                 // Optional manual override; empty = use ~/.local-mcp/bin/mdm/
      defaultDownloadDir: '',         // Empty resolves at runtime to path.join(os.homedir(), 'Downloads')
      allowedDownloadDirs: [],        // Extra allowlisted save roots (validated via validateMountPathSafety)
      minFreeDiskBytes: 1024 * 1024 * 1024, // 1 GiB minimum free disk floor before adding downloads (0 disables)
      blockInternalUrls: true,        // Enforce src/shared/ssrf-guard.js validateOutboundUrl() + redirect walk
      allowFtp: false,                // Opt-in ftp:// and ftps:// downloads
      allowTorrents: false,           // Opt-in magnet: links and torrent-info
      allowMediaInspect: true,        // Allow video-info / playlist-info CLI inspection
      allowMediaDownload: false,      // Opt-in download_video via yt-dlp / ffmpeg
      allowArchiveExtract: true,      // Allow download_extract_archive (still ApprovalQueue-gated via MCP)
      allowCustomHeaders: false,      // Opt-in custom Referer / User-Agent headers on MCP add (cookies excluded from MCP)
      requireApprovalForAdd: false,   // Optional ApprovalQueue gate on all MCP download additions
      redactUrlsInAudit: true,        // Strip URL query strings and credentials in audit & approval entries
      disabledTools: [],
      taskAgent: { ...DEFAULT_TASK_AGENT_SETTINGS },
    }
    ```
  * Add `mergeDownloadSettings(patch, base)` mirroring `mergeMeshCentralSettings()` (calling `mergeTaskAgentSettings()` for `taskAgent`) so partial updates never clobber defaults, and validate all fields (including `validateMountPathSafety()` checks on non-empty `defaultDownloadDir` and `allowedDownloadDirs`, and non-negative integer check on `minFreeDiskBytes`).
* **Update `src/local-folder/secret-guard.js`:**
  * Add `'ipc.json'` and `'aria2-secret'` to `SENSITIVE_BASENAMES` so Local Folder tools can never read MDM's local authentication secrets.

---

## Phase 2: Native IPC Client, CLI Wrapper & MDM Process Supervisor

### 2.1 New Module: `src/local-download/mdm-client.js`

Implements two clean, injectable clients with zero external dependencies:

1. **`MdmIpcClient` (native `node:net` TCP JSON-line client against `automation-api.schema.json`):**
   * **Endpoint loading:** Reads `{ port, token }` from `<dataDir>/ipc.json` (validating `1 <= port <= 65535` and non-empty string `token`). Caches the parsed object alongside `mtimeMs`, automatically refreshing from disk if a request receives `denied` or `ECONNREFUSED` (handles MDM restarts seamlessly).
   * **Single-request framing:** Connects strictly to `127.0.0.1:<port>`, writes `JSON.stringify({ token, ...payload }) + '\n'`, reads one newline-delimited response line (hard cap `4 MiB`, default timeout `10_000` ms), and closes the socket cleanly.
   * **Idempotency & busy retries:**
     * Automatically attaches a random `id` (`crypto.randomUUID()`, <= 64 chars) to `ok`-returning commands (`add`, `exit`) per MDM's deduplication spec.
     * Retries up to 3 times with short jittered backoff (`150ms`, `350ms`, `700ms`) when MDM responds `busy`.
   * **Structured error mapping:** Translates raw responses (`denied`, `busy`, `{"error": "...", "code": "api-off"}`, `{"error": "...", "code": "unknown-queue"}`, `ECONNREFUSED`) into typed `MdmIpcError` instances (never including the raw IPC token in error messages).
   * **Typed operations:**
     * `setApiEnabled(enabled: boolean)` -> `{ api: boolean }`
     * `list()` -> `ListAnswer` (`downloads`, `speed`, `queues`, `categories`, `free`)
     * `add(params)` -> `AddAnswer | { ok: true }` (`url`, `dir`, `name`, `category`, `queue`, `checksum`, `referer`, `user_agent`, `later`, `silent: true`; `cookies` is intentionally **not** exposed to MCP callers, and all header strings reject `\r`/`\n`/NUL CRLF injection)
     * `act(action: 'pause' | 'start' | 'remove' | 'delete', ids: number[])` -> `{ done: number[], skipped: Array<{ id: number, why: string }> }`
     * `queueControl(action: 'start_queue' | 'stop_queue', queue?: string)` -> `{ done: number[], skipped: Array<{ id: number, why: string }> }`
     * `requestExit()` -> `void` (`{ exit: true }`)

2. **`MdmCliClient` (bounded/streaming `misterdownloadmanager-cli --json` runner):**
   * Short inspection calls run via `execFile(cliBin, ['--json', ...args], { shell: false, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, MDM_DATA_DIR: dataDir } })`.
   * Streaming download calls (`videoGet`) run via `spawn(cliBin, ['--json', ...args], { shell: false, windowsHide: true, env: { ...process.env, MDM_DATA_DIR: dataDir } })`, parsing NDJSON progress lines (`quality`, `progress`, `note`, `done`, `error`) to emit MCP `notifications/progress`, enforcing a hard timeout cap (default `15m`, max `60m`), tracking active child PIDs in a `Set` so `stopActiveProcesses()` terminates in-flight `video-get` / `yt-dlp` / `ffmpeg` process trees via `tree-kill` on `AbortSignal`, timeout, or service stop.
   * Prevents CLI flag injection by rejecting leading `-` in user-supplied `format`/`subs`/URL values and passing `--` before positional URLs (or `--flag=value` syntax). Never passes secrets on the command line.
   * Methods:
     * `videoInfo(url)` -> parses JSON `{ title, choices, subtitles, declared }`
     * `playlistInfo(url, { from, count })` -> parses NDJSON playlist entries (bounded `count <= 50`)
     * `videoGet(url, opts, { onProgress, signal, timeoutMs })` -> runs `video-get` with quality/format/subtitle/container flags and streams progress events until `done` or error
     * `torrentInfo(source)` -> parses JSON `{ name, info_hash, size, files }`
     * `updateHelpers()` -> dashboard-only operator helper maintenance (`POST /api/download/update-helpers`, loopback-only; not exposed to MCP clients)
     * `stopActiveProcesses()` -> terminates all tracked streaming CLI child trees via `tree-kill`

### 2.2 New Module: `src/local-download/mdm-manager.js`

Mirrors `src/local-desktop/meshcentral-manager.js` (EventEmitter + serialised lifecycle queue):

* **State machine:** `'not_installed' | 'installing' | 'stopped' | 'starting' | 'running' | 'restarting' | 'crashed'` (emits `'state'` on every transition so `Orchestrator` persists fresh `mdmPid` / `mdmIpcPort` to `state.json`).
* **Runtime-vs-settings separation (`AGENTS.md` Section 8):** Track active `_runningPid`, `_runningIpcPort`, `_runningDataDir`, and `_runningDownloadDir` separately from mutable `_settings` so `stop()` and `restart()` always target the currently running child cleanly.
* **`redactMdmLog(rawText, extraSecrets)`:** Redacts IPC tokens, `token=...`, `Cookie:`/`Authorization:` headers, query-string signatures (`sig`, `signature`, `x-amz-signature`, `token`, `key`), and hex secrets (`>= 32` chars) from buffered log lines (ring buffer of last `250` lines).
* **`start()`:**
  1. Resolve binary via `resolveMdmBinaries()`. If missing, transition cleanly to `'not_installed'` with an actionable message (`"Mister Download Manager is not installed. Click Install MDM in /download or run npm run setup:mdm."`) and return without throwing during background startup.
  2. Ensure `<dataDir>` (`mode: 0o700`) exists. Resolve `defaultDownloadDir` safely; if it fails `validateMountPathSafety()` (e.g. symlinked to a drive root or UNC share), record a `configWarning` rather than throwing, and fall back to `<dataDir>/downloads-staging` only for MDM's `--downloads` flag while blocking MCP additions until a valid folder is configured.
  3. **Orphan check:** If `<dataDir>/ipc.json` already exists, probe `127.0.0.1:<port>` first. If an orphaned MDM instance is already running on this `dataDir`, send best-effort `requestExit()` and wait briefly for exit (preventing MDM's single-instance lock from causing the newly spawned child to exit immediately without updating `ipc.json`). Record the pre-existing `ipc.json` token/mtime so readiness polling waits for the **new** instance's `ipc.json`.
  4. Spawn `appBin` with `['--headless', '--data', dataDir, '--downloads', effectiveDownloadDir]`, `{ shell: false, windowsHide: true, cwd: dataDir, env: { ...process.env, MDM_REMOTE: 'off', MDM_ARIA2: 'off', MDM_DATA_DIR: dataDir, MDM_DOWNLOADS: effectiveDownloadDir } }`.
  5. Pipe stdout/stderr through `redactMdmLog()` into the ring buffer and `local-mcp` logger.
  6. Poll until fresh `ipc.json` appears (tolerating transient `SyntaxError`/`EBUSY`/`EPERM` on Windows while MDM writes the file) and TCP handshake succeeds (timeout `15_000` ms).
  7. Send `client.setApiEnabled(true)` and verify `client.list()`. Transition to `'running'`, record `_runningIpcPort` + `_runningPid`, and emit `'state'`.
* **`stop()`:**
  1. Terminate any active streaming CLI child trees (`cliClient.stopActiveProcesses()`).
  2. Best-effort `client.requestExit()` (bounded `4_000` ms wait for graceful process exit so MDM saves `downloads.json` and active torrent states).
  3. If still alive, terminate the entire process tree via `tree-kill` (already in `package.json`) and wait for exit.
  4. Clear `_runningPid` / `_runningIpcPort`, transition to `'stopped'`, and emit `'state'`.
* **`restart()`:** Serialised `stop()` -> `start()` promise chain.
* **Crash protection:** Bounded exponential-backoff auto-restart on unexpected exits (stopping after 5 crashes within 5 minutes and transitioning to `'crashed'` with `lastError`).

---

## Phase 3: Security Policy, MCP Tools, Service Plugin & Cross-Cutting Wiring

### 3.1 New Module: `src/local-download/policy.js`

Centralises every guardrail checked before any IPC/CLI call executes:

1. **`validateDownloadUrl(rawUrl, settings, { lookupFn, probeFn, resolveRedirects })`:**
   * Parses URL; rejects whitespace, control characters, and embedded credentials (`username`/`password`).
   * Enforces protocol allowlist:
     * `http:` / `https:` — always allowed; when `settings.blockInternalUrls` is `true`, calls `validateOutboundUrl(rawUrl, { lookupFn })` from `src/shared/ssrf-guard.js`. When `resolveRedirects: true` (used before handing a URL to MDM for `download_add` / `download_add_batch` / `download_and_wait`), pre-resolves HTTP redirects via `pinnedProbe()` so every redirect hop is SSRF-validated and the final validated URL is passed to MDM (mitigating 302-to-loopback bypasses; residual DNS-rebinding window is documented).
     * `ftp:` / `ftps:` — allowed only when `settings.allowFtp === true`. Because `validateOutboundUrl()` rejects non-HTTP(S) schemes, explicitly checks the hostname blocklist (`localhost`, `.localhost`, `.local`, `.internal`, `.ts.net`) plus `dns.lookup` and `isPrivateIp()` from `src/shared/ssrf-guard.js`.
     * `magnet:` — allowed only when `settings.allowTorrents === true`; validates `xt=urn:btih:` (40-char hex or 32-char Base32) or `xt=urn:btmh:` structure and length cap (`<= 8192` chars).
     * Rejects `file:`, `data:`, `javascript:`, `smb:`, etc.
2. **`validateCustomHeaders({ referer, user_agent }, settings, { lookupFn })`:**
   * Rejects `\r`, `\n`, and NUL characters in any header value (preventing CRLF injection) and validates `referer` via `validateDownloadUrl()`.
3. **`resolveAllowedDownloadDir(requestedDir, settings)`:**
   * Builds canonical allowed roots from `[resolvedDefaultDownloadDir, ...settings.allowedDownloadDirs]`, each verified via `validateMountPathSafety()` (from `src/shared/path-safety.js`). If no valid root exists (e.g. default `~/Downloads` failed safety validation and no override is set), returns `{ ok: false, reason }` cleanly without crashing startup.
   * When `requestedDir` is omitted, returns `resolvedDefaultDownloadDir`.
   * When provided, resolves canonical realpath (walking up to the nearest existing ancestor for not-yet-created subdirectories), verifies it stays strictly inside one of the allowed roots (case-insensitive on Windows, symlink-safe), and rejects UNC shares, `\\?\` prefixes, and `..` escapes.
4. **`validateDownloadFilename(rawName)`:**
   * Rejects path separators (`/` or `\`), `..`, leading/trailing dots/spaces on Windows, NUL/control characters, Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`), and names exceeding 200 characters.
5. **`checkMinFreeDisk(freeBytes, settings)`:**
   * Rejects new download additions when `settings.minFreeDiskBytes > 0` and MDM's reported `free` disk space is below the configured floor.
6. **`sanitizeUrlForAudit(rawUrl)` & `sanitizeDownloadArgsForAudit(toolArgs, settings)`:**
   * Strips query parameters and userinfo (`https://cdn.example.com/file.zip?[REDACTED_QUERY]`) recursively across `url`, `urls`, `referer`, and `source` fields when `settings.redactUrlsInAudit` is `true`, invoked by `McpServiceBase._sanitizeAuditArgs()`, `RestRouter`, and `ApprovalQueue` `argsSummary` so pre-signed download tokens never land in `audit-*.jsonl`, SQLite, SSE feeds, or approval notifications.

### 3.2 New Modules: `src/local-download/tools.js` & `src/local-download/task-agent.js`

Registers **19 v1 native MCP tools** on `LocalDownloadService` (9 core MDM tools + 9 zero-LLM synthetic tools + 1 Task Agent tool) with `zod` validation, `outputSchema`, and standard `McpToolEntry` fields (`category: 'read' | 'write'`, `requiredScope: 'download:read' | 'download:write'`, `readOnlyAllowed?: boolean`, `isTaskAgentTool?: boolean`):

#### Core MDM Tools (9)

| Tool Name | Category & Scope | Underlying Interface | Description & Policy |
| --- | --- | --- | --- |
| `download_status` | `read` (`download:read`) | `MdmManager.getSnapshot()` + IPC `query: "list"` | Returns sidecar state, installed version, active/queued/complete/error counts, total speed (bytes/s), free disk space, available queues, categories, and configured default download folder. |
| `download_list` | `read` (`download:read`) | IPC `query: "list"` | Lists downloads (newest first) with optional filters: `id`, `status` (`Queued \| Downloading \| Stopped \| Complete \| Error`), `search`, `category`, `queue`, and `limit` (default `50`, max `200`). Strips credentials/query tokens when `redactUrlsInAudit` is active. |
| `download_add` | `write` (`download:write`) | IPC `url` command (`silent: true`) | Adds a validated URL to MDM (starts immediately or queues with `later: true`). Pre-resolves HTTP redirects when `blockInternalUrls` is ON, enforces `minFreeDiskBytes`, and supports `dir` (confined to allowed roots), `name` (plain filename), `category`, `queue`, `checksum`, and (only when `allowCustomHeaders` is ON) CRLF-validated `referer` / `user_agent` (`cookies` not exposed via MCP). Blocked in Read-Only mode. Held in `ApprovalQueue` when `requireApprovalForAdd` is ON or when adding a `magnet:` link. |
| `download_pause` | `write` (`download:write`, **`readOnlyAllowed: true`**) | IPC `action: "pause"` | Pauses running downloads by `ids` (or all currently `Downloading` items when `all: true`). Returns `{ done, skipped }`. **Remains allowed even when Read-Only Mode is ON** as an emergency stop switch and bypasses blocking-tool semaphores so active waits can never starve it. |
| `download_resume` | `write` (`download:write`) | IPC `action: "start"` | Starts or resumes stopped, queued, or failed downloads by `ids`. Returns `{ done, skipped }`. Blocked in Read-Only mode. |
| `download_remove` | `write` (`download:write`) | IPC `action: "remove"` or `"delete"` (optional pre-pause) | Removes downloads by `ids`. Default `delete_files: false` keeps files on disk; `delete_files: true` deletes files and **always requires `ApprovalQueue` confirmation** (`ctx.requestApproval`). Supports `pause_first: true` to pause active downloads before removing. Blocked in Read-Only mode. |
| `download_queue_control` | `write` (`download:write`, **`readOnlyAllowed: true`** for `stop` only) | IPC `action: "start_queue"` or `"stop_queue"` | Starts or stops a download queue (`action: 'start' \| 'stop'`, optional `queue` name defaulting to main queue). `action: 'stop'` remains allowed in Read-Only mode as a kill switch (matching Dashboard `/api/download/queue`), while `action: 'start'` is rejected in Read-Only mode. |
| `download_inspect_video` | `read` (`download:read`) | CLI `--json video-info` / `playlist-info` | Inspects a video or playlist URL (`mode: 'video' \| 'playlist'`, optional `from`/`count` for playlists) and returns available qualities, codecs, sizes, and subtitles without downloading. Enforces SSRF guard; gated by `allowMediaInspect`. |
| `download_inspect_torrent` | `read` (`download:read`) | CLI `--json torrent-info` | Inspects a `magnet:` link or a `.torrent` file inside an allowed download directory, returning name, `info_hash`, total size, and numbered file list. Gated by `allowTorrents`. |

#### Synthetic Value-Add Tools (9)

| Tool Name | Category & Scope | Underlying Interface | Description & Policy |
| --- | --- | --- | --- |
| `download_probe_url` | `read` (`download:read`) | `ssrf-guard.js` `pinnedProbe()` (`HEAD` / `Range: bytes=0-0`) + IPC `list` (`free`) | Pre-flight inspection of an HTTP(S) URL before adding to MDM. Returns final redirected URL (sanitised), suggested filename (`Content-Disposition`), MIME type, `contentLength`, `resumable` (`Accept-Ranges`), `etag`/`lastModified`, and `fitsOnDisk` vs MDM's reported free bytes. |
| `download_wait_for` | `read` (`download:read`) | IPC `query: "list"` polling + MCP `notifications/progress` | Waits for one or more download `ids` to reach a terminal state (`Complete`, `Error`, `Stopped`), emitting live MCP `notifications/progress` updates (`downloaded`, `size`, `speed`, `left`). Bounded `timeout_ms` (default `120_000`, max `600_000`) and `poll_interval_ms` (default `1_000`, min `500`), abortable via `ctx.signal`, and capped by a dedicated blocking-tool semaphore (`maxConcurrentBlocking = 4`) so waits cannot starve `download_pause`. |
| `download_add_batch` | `write` (`download:write`) | `policy.js` + IPC `list` + IPC `url` | Adds up to `50` URLs in one call with shared defaults (`dir`, `category`, `queue`, `later`, `skip_existing: true`). Runs SSRF/protocol validation (with redirect pre-resolution) and `minFreeDiskBytes` check on every URL, skips duplicates whose normalised URL already exists in MDM with status `Queued \| Downloading \| Stopped \| Complete` (never skipping `Error` entries) when `skip_existing` is true, and returns `{ added, duplicates, blocked, errors }`. Blocked in Read-Only mode; `ApprovalQueue`-gated if `requireApprovalForAdd` is ON or any entry is a `magnet:` link. |
| `download_and_wait` | `write` (`download:write`) | `download_add` + `download_wait_for` | Single-call composite workflow: validates and adds a URL, waits for completion (streaming `notifications/progress`), and returns the final download record (`id`, `status`, `path`, `size`, `error`). Aborting `ctx.signal` stops waiting cleanly without pausing the underlying MDM transfer unless `pause_on_abort: true` is passed. Blocked in Read-Only mode; inherits `download_add` `ApprovalQueue` rules. |
| `download_retry_failed` | `write` (`download:write`) | IPC `query: "list"` + IPC `action: "start"` | Finds all downloads currently in `Error` state (optionally filtered by `ids`, `category`, or `queue`) and triggers IPC `start` on them in one call. Returns `{ retried, skipped, totalFailed }`. Blocked in Read-Only mode. |
| `download_cleanup` | `write` (`download:write`) | IPC `query: "list"` + IPC `action: "remove"` | Safe **list-only** maintenance (never deletes files on disk): `mode: 'completed'` (removes `Complete` entries), `'missing'` (removes `Complete` entries where `exists === false`), or `'errors'` (removes `Error` entries), with optional `category` filter and `dry_run: true` preview. Blocked in Read-Only mode. |
| `download_video` | `write` (`download:write`) | CLI `--json video-get` + MCP `notifications/progress` | Downloads video, audio, or subtitles via MDM's `yt-dlp`/`ffmpeg` pipeline with presets (`quality: 'best' \| '2160' \| '1440' \| '1080' \| '720' \| '480' \| 'compatible' \| 'audio_mp3' \| 'audio_opus' \| 'audio_flac' \| 'subs_only'`, or explicit `format` selector from `download_inspect_video`), plus `dir`, `subs`, `auto_subs`, `embed_subs`, `split_chapters`, `timeout_ms` (default `900_000`, max `3_600_000`), and `container: 'mp4' \| 'mkv'`. Gated by `allowMediaDownload`, SSRF guard, flag-injection validation, `minFreeDiskBytes`, folder confinement, Read-Only mode, `requireApprovalForAdd`, and `tree-kill` cleanup on abort/stop. |
| `download_inspect_archive` | `read` (`download:read`) | IPC `list` + `archive.js` (`listArchiveEntries`) | Inspects a completed `.zip`, `.tar`, `.tar.gz`, or `.tgz` download by `id` (verifying `exists === true`, `lstat` non-symlink check, and allowed-dir confinement) without extracting. Returns `{ format, entryCount, totalUncompressedBytes, truncated, unsafeEntries, entries }` so callers can preview contents and verify archive safety cross-platform. |
| `download_extract_archive` | `write` (`download:write`) | IPC `list` + `archive.js` (`extractArchiveSafely`) | Safely extracts a completed archive download (by `id`, verifying `lstat` + allowed-dir confinement) into a clean subfolder inside an allowed download root after passing Zip-Slip/Tar-Slip, symlink/hardlink rejection, and entry-count/uncompressed-size caps (`maxEntries: 2000`, `maxTotalBytes: 2 GiB`). Gated by `allowArchiveExtract`, blocked in Read-Only mode, and **always requires `ApprovalQueue` confirmation** via MCP/OpenAPI. |

#### Task Agent Tool (1) — `src/local-download/task-agent.js`

| Tool Name | Category & Scope | Underlying Interface | Description & Policy |
| --- | --- | --- | --- |
| `download_run_task` | `write` (`download:write`, `isTaskAgentTool: true`) | `runLlmToolLoop()` (`src/shared/task-agent-runner.js`) | Autonomous local/cloud LLM sub-agent over safe download tools (`download_status`, `download_list`, `download_probe_url`, `download_inspect_video`, `download_inspect_torrent`, `download_inspect_archive`, `download_add`, `download_wait_for`, `download_video`, `download_pause`, `download_resume`) to complete multi-step goals (e.g. inspect formats, pick best compatible stream, download, and wait). Blocked in Read-Only mode; **always requires `ApprovalQueue` confirmation** (`ctx.requestApproval`), matching `terminal_run_task`. Its `executeTool` callback explicitly runs `validateWithZod()` on every inner tool call and retains `ctx.requestApproval` for high-risk inner actions (`magnet:` additions, `download_video`). |

> **Headless magnet note (to verify in Phase 5 live test):** MDM's `docs/ai-assistants.md` notes that `add_download` with a magnet link opens **Add torrent** in desktop mode, whereas `docs/server.md` notes that `--headless` never opens windows and applies settings automatically. Phase 5 will verify `--headless` magnet behaviour directly; if IPC `add` defers magnet links in headless mode, `download_add` for magnets will either fall back cleanly to `misterdownloadmanager-cli --json torrent-get` or document the exact behaviour.

### 3.3 New Module: `src/local-download/service.js`

* `export class LocalDownloadService extends McpServiceBase` (mirroring `src/local-desktop/service.js`):
  * Accepts `llmRouter` and `getTaskAgentSettings` alongside `mdmManager`, `ipcClient`, and `cliClient`.
  * Registers all 19 v1 tools from `createDownloadTools(...)` and `createDownloadTaskAgentTools(...)`.
  * **Non-blocking `start()`:** Marks the service running and kicks off `this._mdm.start()` in the background when `enabled && autoStartSidecar` (never blocks `/mcp` or dashboard startup).
  * **Kill-switch concurrency isolation:** Overrides concurrency gating so long-running blocking tools (`download_wait_for`, `download_and_wait`, `download_video`, `download_run_task`) share a dedicated `Semaphore(4)` (`_blockingLimiter`), while fast kill-switch/status tools (`download_pause`, `download_queue_control` `stop`, `download_status`, `download_list`) bypass `_toolLimiter` and can never be starved.
  * **Audit & Approval sanitization:** Implements `_sanitizeAuditArgs(toolName, args)` (and public `sanitizeAuditArgs`) using `sanitizeDownloadArgsForAudit()`, and sanitizes URLs before building `ApprovalQueue` `argsSummary`.
  * **`stop()`:** Calls `await super.stop()` and `await this._mdm.stop()` (which also terminates any active `video-get` CLI child trees).
  * **`quickRestart()`:** Calls `await super.quickRestart()` and **leaves MDM running** so in-flight transfers are not dropped.
  * **`fullRestart()`:** Relies on `McpServiceBase.fullRestart()` (`stop()` -> `start()`) so MDM restarts cleanly once.
  * **Telemetry:** Tracks `totalRequests`, `downloadsAdded`, `downloadsPaused`, `downloadsRemoved`, `inspectionsRun`, `archivesExtracted`, plus `McpServiceBase` latency percentiles (`p50Ms`, `p95Ms`, `topTools`).
  * **`getStatus()`:** Exposes `details: { readOnly, mdm: this._mdm.getSnapshot() }`.

### 3.4 Cross-Cutting Wiring Across `local-mcp`

1. **`src/shared/mcp-service-base.js`, `src/shared/rest-router.js` & `src/shared/openapi-generator.js`:**
   * Add a virtual `_sanitizeAuditArgs(_toolName, args)` hook on `McpServiceBase` (default identity) called before `formatAuditArgs(toolArgs)` in `_dispatchRpc()`, and expose `sanitizeAuditArgs(toolName, args)` so `RestRouter._recordRestAudit()` also applies per-service URL redaction.
   * Update `openapi-generator.js` to honour `readOnlyAllowed` (alongside `annotations?.readOnlyHint`) so `download_pause` remains available in OpenAPI specs when Read-Only Mode is ON.
2. **`src/shared/orchestrator.js`:**
   * Instantiate `MdmManager` with `binDir: config.mdmBinDir`, `dataDir: path.join(config.downloadDir, 'data')`, and `settings: initialSettings.services.download`.
   * Subscribe to `MdmManager` `'state'` events to re-run `_writeStateFile()` whenever MDM transitions (`running`, `stopped`, `crashed`) so `state.json` never holds `null` or stale `mdmPid`/`mdmIpcPort`.
   * Instantiate `LocalDownloadService` and register it with `this.registry` and `this.trayManager`.
   * Wire `_applySettings()` to update `LocalDownloadService` security flags/disabled tools immediately and restart `MdmManager` only when runtime-level settings (`enabled`, `autoStartSidecar`, `binaryPath`, `defaultDownloadDir`) change.
   * Guard `installMdmSidecar` with a single-flight lock that stops `MdmManager` (and waits for exit) before swapping binaries on Windows, then starts MDM if enabled.
   * **Shutdown & state parity (`AGENTS.md` Section 8):** Persist `mdmPid` and `mdmIpcPort` in `_writeStateFile()` (`state.json`).
   * Add dashboard controller methods (`getDownloadDashboardState`, `updateDownloadSettings`, `installMdmSidecar`, `runMdmSelfCheck`, `updateMdmHelpers`, `restartMdmSidecar`, `getMdmLogs`, `pickDownloadFolder`, `addDownloadFromDashboard`, `actDownloadFromDashboard`, `controlDownloadQueueFromDashboard`).
3. **`src/shared/audit-store.js`, `src/shared/audit-log.js` & `src/shared/audit-formatter.js`:**
   * Update `inferService(toolName, reqPath)` in `audit-store.js` to return `'download'` when `toolName` starts with `'download_'` or `reqPath` contains `'/download'`.
   * Extend `INLINE_CREDENTIAL_PATTERNS` in `audit-log.js` to redact common pre-signed download query parameters (`sig`, `signature`, `x-amz-signature`, `x-amz-security-token`, `x-goog-signature`).
   * Update `audit-formatter.js` (both server-side and inline client regex `^(?:folder|browser|terminal|desktop|download)_`) and add concise summary formatting for `download_*` tools.
4. **`src/shared/unified-mcp.js`:** Add `'download'` to the `'ops'` and `'web'` `toolProfile` checks (while keeping `'all'` inclusive and `'minimal'` unchanged).
5. **`src/shared/doctor.js` & `src/shared/tui/views/overview.js`:**
   * Add a **Local Download (MDM)** check in `doctor.js` reporting binary presence, installed version from `version.json`, `--self-check` result, and whether `data/ipc.json` is reachable; also include `'download'` in the Task Agent LLM probe list (`['browser', 'folder', 'terminal', 'desktop', 'download']`).
   * Add an MDM sidecar status line in `src/shared/tui/views/overview.js` alongside MeshCentral for TUI parity.
6. **`bin/local-mcp.js` & `stop.bat`:**
   * In `bin/local-mcp.js` `status`: print a concise `MDM Sidecar` summary line (state, version, IPC port, active downloads, or `not-installed`).
   * In `bin/local-mcp.js` `stopRunningInstance()`: read `mdmIpcPort` from `state.json` **or** `<dataDir>/download/data/ipc.json` fallback, include it in `forceKillPort()`, and only force-kill `state?.mdmPid` if its running process name matches `misterdownloadmanager` (preventing PID-reuse kills).
   * In `stop.bat`: extend the PowerShell safety-net snippet to read `mdmIpcPort` from `%USERPROFILE%\.local-mcp\state.json` and `%USERPROFILE%\.local-mcp\download\data\ipc.json` (when present) and terminate any orphaned MDM listener.

---

## Phase 4: Local Download Dashboard UI & API Routes

### 4.1 Dashboard API Endpoints (`src/shared/dashboard-server.js`)

Protected by the existing loopback/LAN allowlist, `Host`, `Origin`/`Sec-Fetch-Site`, and JSON `Content-Type` middleware:

* `GET /download` — Renders `renderDownloadDashboardView(state)`.
* `GET /api/download/status` — Returns MDM sidecar snapshot, live download list (from IPC `list()`), queues, categories, and free disk space.
* `GET /api/download/logs` — Returns the redacted ring buffer of MDM sidecar log lines (`?limit=100`).
* `POST /api/download/settings` — Validates via `mergeDownloadSettings()`, persists to `SettingsStore`, and restarts MDM only if runtime-level settings changed (or `restartMdm: true`).
* `POST /api/download/install` — **Loopback-only** (`403` from LAN with `{ ok: false, reason: 'loopback_required', manualCommand: 'npm run setup:mdm' }`). Single-flight locked; stops any running MDM instance before swapping binaries, downloads, SHA-256 verifies, extracts, runs `--self-check`, and starts MDM if enabled.
* `POST /api/download/self-check` — Runs `misterdownloadmanager --self-check` and returns structured check results.
* `POST /api/download/update-helpers` — **Loopback-only** operator action invoking `MdmCliClient.updateHelpers()` (`yt-dlp` / `ffmpeg` maintenance).
* `POST /api/download/restart` — Restarts only the MDM child process.
* `POST /api/download/pick-folder` — **Loopback-only** native OS folder picker (reusing `pickFolderNative()` from `src/local-folder/folder-picker.js`) validated with `validateMountPathSafety()`.
* `POST /api/download/add` — Direct human download submission (`403` when Read-Only is ON; still enforces SSRF guard and allowed folder confinement; skips `ApprovalQueue`).
* `POST /api/download/action` — Direct `pause` / `start` / `remove` / `delete` on download IDs (`pause` allowed in Read-Only mode as a kill switch; all other actions `403` in Read-Only mode; `delete` requires a confirmation modal in UI).
* `POST /api/download/queue` — Direct `start_queue` / `stop_queue` (`stop_queue` allowed in Read-Only mode; `start_queue` `403` in Read-Only mode).

### 4.2 Dashboard View (`src/local-download/dashboard-view.js`, `src/shared/dashboard-ui.js`, `src/shared/css/common.scss`)

Follows `AGENTS.md` Section 7 strictly (all styles in `src/shared/css/common.scss`, rebuilt with `npm run build`, zero inline `<style>`, double-escaped regexes in `<script>` literals, `lmcp:view-refreshed` listeners on client-populated widgets):

1. **Setup Guide (`#sec-setup`):**
   * Step 1: **Install & Verify MDM Sidecar** (one-click **Install MDM** button; auto-done once binary is installed and `--self-check` passes; opens manual command modal if clicked from LAN).
   * Step 2: **Configure Download Folder & Guardrails** (links to `#sec-download-sidecar` and `#sec-download-security`).
   * Step 3: **Connect MCP Client** (links to `/#sec-shared-connector`; auto-done when `totalRequests > 0`).
2. **Overview Cards (`.overview-grid`):**
   * **Security Posture** card first (effective Read-Only button, SSRF Guard, Torrents/FTP status, Approval status).
   * **MDM Sidecar** card (status pill, version, active downloads count, total transfer speed, free disk space, **Install MDM** or **Pause All** + **Restart MDM** buttons).
   * **Telemetry & Tools** card (requests, p50/p95 latency, downloads added, active tools count).
3. **Downloads & Queue (`#sec-download-queue`):**
   * Compact **Add Download** bar (URL input, optional filename, **Queue Later** checkbox, **Download** button — disabled in Read-Only mode).
   * Live downloads table (file name, status pill, progress bar / downloaded vs total, speed, category, per-row **Pause**, **Resume**, **Remove**, and confirmation-gated **Delete File** buttons) + **Start Main Queue** / **Stop Main Queue** buttons.
   * Listens to `lmcp:view-refreshed` and polls `/api/download/status` softly when active downloads are in progress.
4. **Sidecar Runtime & Logs (`#sec-download-sidecar`):**
   * Binary path & installed version badge, **Install / Update MDM**, **Run Self-Check**, **Update Helpers (`yt-dlp` / `ffmpeg`)**, **Restart MDM**.
   * **Default Download Folder** input with **Browse…** picker button (displaying a clear warning if the runtime default `~/Downloads` failed safety validation), plus **Allowed Download Folders** list and **Minimum Free Disk Space (MiB)** floor.
   * **Auto-Start Sidecar** toggle and optional **Custom Binary Path** override.
   * Collapsible **Redacted Sidecar Logs** viewer (reusing the `.log-viewer` styles introduced for MeshCentral).
5. **Security & Per-Tool Access (`#sec-download-security`):**
   * Per-service **Read-Only Mode** toggle (disabled when Global Read-Only is ON).
   * Toggles: **SSRF Protection (Block Internal URLs)**, **Allow FTP / FTPS**, **Allow Torrents / Magnet Links**, **Allow Video Inspection (`yt-dlp`)**, **Allow Video Downloads (`yt-dlp` / `ffmpeg`)**, **Allow Safe Archive Extraction**, **Allow Custom Request Headers**, **Require Approval for All New Downloads**, **Redact Query Strings in Audit Logs**, and `renderOpenApiToggleHtml(...)`.
   * **Per-Tool Access** pills via `renderToolTogglesHtml(...)` (all disabled/blocked tools carry `.pill.disabled`; `download_pause` and `download_queue_control` remain unblocked in Read-Only via `readOnlyAllowed: true`).
6. **Task Agent (`#sec-download-agent`):**
   * Standard per-service Task Agent section rendered via `renderTaskAgentSectionHtml()` / `renderTaskAgentClientScript()` (for `download_run_task`), referencing Shared LLM Providers on `/`.
7. **Audit Log (`#sec-audit`):** Shared 7-column audit table filtered to `download`.
8. **Browser SSE Filter (`src/shared/dashboard-ui.js`):** Add `'download'` to the excluded transport list in Browser's SSE audit listener so `/download` events do not pollute `/browser`'s live audit table.

---

## Phase 5: Verification & Testing Plan

Add offline unit, security, and dashboard suites under `tests/local-download/` (added to `npm test` and `npm run test:coverage` in `package.json`), plus an opt-in real-binary integration test:

1. **`tests/local-download/mdm-installer.test.js`:**
   * Platform asset selection across `win32` (`x64`/`arm64`/`ia32`), `linux` (`x64`/`arm64`), and `darwin` (clear manual guidance).
   * `SHA256SUMS.txt` parsing and hard rejection on mismatched checksums (temp file cleaned up).
   * Cross-platform `archive.js` tests: pure-JS `.zip` inspection/extraction (works on Linux & Windows) and BSD/GNU `tar -tvf` parsing, rejecting Zip-Slip / Tar-Slip (`../evil.exe`, `/etc/passwd`, `C:\Windows\foo`), pre-extraction symlink/hardlink/symlink-chain entries, and uncompressed zip-bomb size/entry-count caps.
   * `--self-check` output parsing for codes `0`, `10`, `11`, `12`, `20`.
2. **`tests/local-download/mdm-client.test.js`:**
   * Real loopback `node:net` mock IPC server verifying `ipc.json` loading, token authentication, `list`, `add` (with idempotency `id` and CRLF rejection on custom headers), `pause`/`start`/`remove`/`delete`, `start_queue`/`stop_queue`, `api: true`, `exit: true`.
   * Automatic `ipc.json` reload after simulated MDM restart (`denied` / `ECONNREFUSED`), `busy` retry with backoff, oversized line rejection, CLI `--json` parsing (`video-info`, `torrent-info`), flag-injection rejection (`-o`/`--foo`), and `stopActiveProcesses()` `tree-kill` teardown.
3. **`tests/local-download/mdm-manager.test.js`:**
   * Lifecycle state transitions (`not_installed` -> `starting` -> `running` -> `stopped`) emitting `'state'` events, orphan `ipc.json` pre-exit check, transient `SyntaxError`/`EBUSY` tolerance while polling `ipc.json`, `MDM_REMOTE=off` + `MDM_ARIA2=off` env enforcement, `api: true` startup handshake, graceful `exit` + CLI child cleanup before `tree-kill` fallback, runtime-vs-settings separation, graceful startup when `~/Downloads` fails `validateMountPathSafety()`, crash backoff cap, and `redactMdmLog()` secret stripping.
4. **`tests/local-download/download-tools.test.js`:**
   * All 19 v1 MCP tools via `LocalDownloadService` (`McpServiceBase`):
     * Scope enforcement (`download:read` vs `download:write`).
     * SSRF blocking (loopback `127.0.0.1`, cloud metadata `169.254.169.254`, RFC 1918 `10.0.0.1`, DNS rebinding to private IP, **302 redirect to loopback/private IP**, FTP private-IP blocking, `file:` protocol, embedded credentials) across `download_add`, `download_add_batch`, `download_probe_url`, `download_inspect_video`, and `download_video`.
     * Directory confinement (blocks `..`, symlink escape, system dirs, `~/.local-mcp`, UNC paths), `minFreeDiskBytes` floor enforcement, and filename validation (`CON`, `../a.zip`).
     * Synthetic workflows: `download_probe_url` (`pinnedProbe()` `HEAD` + `Range: bytes=0-0` fallback + immediate stream abort on `200 OK` + `fitsOnDisk`), `download_wait_for` / `download_and_wait` (progress notifications + abort/timeout without cancelling MDM transfer unless `pause_on_abort: true`), `download_add_batch` (normalised URL dedupe excluding `Error` + per-URL report + cap), `download_retry_failed`, `download_cleanup` (list-only + `dry_run`), `download_video` (presets + `allowMediaDownload` gate + flag-injection rejection), `download_inspect_archive` / `download_extract_archive` (pure-JS ZIP + `tar -tvf` Zip-Slip/symlink/zip-bomb rejection + `ApprovalQueue`), and `download_run_task` (mocked LLM loop + inner `validateWithZod` + high-risk inner `ApprovalQueue` + Read-Only block).
     * Kill-switch resilience: Read-Only Mode blocks mutating tools while keeping `download_pause` and `download_queue_control` (`action: 'stop'`) callable (and exposed via OpenAPI), and concurrent `download_wait_for` calls cannot starve `download_pause`.
     * `ApprovalQueue` holds `download_remove` (`delete_files: true`), `download_extract_archive`, `download_run_task`, magnet adds, and new downloads when `requireApprovalForAdd` is enabled — with query-stripped URLs in `argsSummary`.
     * Pre-signed URL query strings redacted across MCP (`_sanitizeAuditArgs`), REST (`RestRouter`), SQLite, and SSE audit entries.
5. **`tests/local-download/download-dashboard.test.js`:**
   * Renders `/download` HTML cleanly, verifies Security Posture card appears first and `#sec-download-agent` renders properly, tests `/api/download/*` routes (loopback-only enforcement on `/install`, `/update-helpers`, and `/pick-folder`; single-flight stop-before-swap on `/install`; Read-Only `403` on writes vs `200` on pause/stop-queue kill switches), and verifies `Orchestrator` updates `state.json` on MDM state transitions, `quickRestart()` keeps MDM running, and `fullRestart()` restarts it once.
6. **`tests/integration/local-download.test.js` (opt-in via `LOCAL_MCP_TEST_MDM=1`):**
   * Downloads real MDM v0.6.0 portable archive into a temp directory, verifies `SHA256SUMS.txt`, runs `--self-check`, boots `--headless` with `MDM_REMOTE=off`, verifies `ipc.json`, `api: true`, `list`, downloads a file from a local loopback test server (with SSRF guard bypassed strictly for the integration harness), pauses/resumes/removes it, and verifies clean `exit` shutdown with zero orphaned processes.
7. **Full CI Gate:**
   * Run `npm run build && npm run format && npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test`) and update `spec/architecture.md`, `spec/requirements.md`, `spec/task.md`, `spec/context.md`, and `README.md`.

---

## Roadmap: v2 Tools & Enhancements (Deferred Post-v1)

The following 4 value-add tools (plus global/per-download bandwidth capping) are scoped for **v2** once v1 ships and stabilises:

| Tool / Feature | Category & Scope | Underlying Interface | Planned Scope & Guardrails |
| --- | --- | --- | --- |
| `download_diagnose_failure` | `read` (`download:read`, `isTaskAgentTool: true`) | `runSingleLlmTurn()` + IPC `list` + `MdmManager` redacted log tail + `download_probe_url` | Task Agent counterpart to `terminal_diagnose_failure`: collects failed download `error`, sanitised URL, MDM log tail, free disk space, and optional live probe result to produce structured root-cause analysis and remediation steps. |
| `download_with_mirrors` | `write` (`download:write`) | CLI `--json get --mirror <url>...` | Multi-mirror accelerated file download (e.g. Linux ISOs, large release assets). Validates primary and every mirror URL through `ssrf-guard.js`, confines save folder, streams `notifications/progress`, and returns MDM's per-mirror byte summary (`sources`). |
| `download_verify_file` | `read` (`download:read`) | IPC `list` + native `node:crypto` streaming hash | Computes `sha256`, `sha512`, `sha1`, or `md5` of a completed download (by `id`, checking `exists === true` and allowed-dir confinement) and compares against an optional `expected_hash` or companion checksum line. |
| `download_playlist` | `write` (`download:write`) | CLI `--json playlist-get` + MCP `notifications/progress` | Downloads a video/audio playlist or channel slice via MDM with mandatory `count` cap (e.g. `<= 25`), `from`, `name_template`, quality preset, and subtitle/container options. Gated by `allowMediaDownload`, SSRF guard, Read-Only mode, and `ApprovalQueue` for multi-item runs. |
| **Bandwidth Cap (`speedLimitBytesPerSec`)** | Dashboard / Sidecar setting | MDM settings / CLI speed limit | Optional global transfer-rate ceiling so agent-initiated downloads cannot saturate the host's uplink or Tailscale tunnel. |

---

## Post-Implementation Audit: Findings & Remediation Plan

**Audited at:** Commit `6ab0d6b` (`00144`) on `2026-12-16`
**Implementation status:** All 5 phases of this plan are implemented on `main`. `npm run build:check`, `npm run lint`, `npm run format:check`, `npm run typecheck` (`173` files), and targeted Local Download / Local Desktop / shared test suites (`68/68`) pass.

### Summary of Findings

| ID | Severity | Area | Finding | Remediation Priority |
| --- | --- | --- | --- | --- |
| **F-1** | **High** | `src/local-download/tools.js` | Five approval-gated paths check `&& ctx?.requestApproval` and fail open if `approvalQueue` is absent. | **Resolved** |
| **F-2** | **Medium** | `src/local-download/task-agent.js` | `download_run_task` passes `requestApproval: undefined` on `innerCtx`, bypassing inner approval for high-risk actions (`magnet:` additions, `download_video`) and conflicting with F-1 fail-closed checks. | **Resolved** |
| **F-3** | **Medium** | `src/local-download/dashboard-view.js` | `renderToolTogglesHtml()` is called without `blockedTools`, so tools gated by disabled feature toggles still appear enabled in `/download`. | **Resolved** |
| **F-4** | **Low** | `src/shared/orchestrator.js` | `addDownloadFromDashboard()` (`POST /api/download/add`) skips `checkMinFreeDisk()`. | **Resolved** |
| **F-5** | **Low** | `tests/integration/local-download.test.js` | Opt-in live MDM harness (`LOCAL_MCP_TEST_MDM=1`) does not yet verify `--headless` `magnet:` behaviour noted in Phase 3. | Next live MDM run |

---

### Remediation Plan

#### 1. Fail-Closed `ApprovalQueue` Gates (`F-1`) & Coordinated Inner Task Agent Approval (`F-2`)
* **Files:** `src/local-download/tools.js`, `src/local-download/task-agent.js`, `tests/local-download/download-tools.test.js`
* **Changes in `src/local-download/tools.js`:**
  * Replace fail-open `&& ctx?.requestApproval` checks with explicit fail-closed guards (`if (!ctx?.requestApproval) throw new Error('Operator approval queue is required for <tool>.');`) across all five approval-gated paths:
    1. `download_remove` when `delete_files === true`
    2. `download_extract_archive` (always)
    3. `executeSingleAdd` (`download_add` and `download_and_wait`) when `urlCheck.isMagnet || settings.requireApprovalForAdd`
    4. `download_add_batch` when `validItems.length > 0 && (hasMagnet || settings.requireApprovalForAdd)`
    5. `download_video` when `settings.requireApprovalForAdd`
* **Changes in `src/local-download/task-agent.js`:**
  * Because `F-1` fails closed whenever `ctx.requestApproval` is undefined, replace `requestApproval: undefined` on `innerCtx` with a selective approval wrapper:
    * Auto-approve routine inner `download_add` calls (non-magnet) because the operator already approved the outer `download_run_task` goal.
    * Forward high-risk inner actions (`magnet:` additions where `approvalArgs.protocol === 'magnet:'`, and `download_video`) to the outer `ctx.requestApproval`, racing against `signal` with `finally` listener cleanup so cancelled tasks never leak listeners.
* **Tests:**
  * Add unit tests in `tests/local-download/download-tools.test.js` verifying each of the five gated paths throws when `LocalDownloadService` is constructed with `approvalQueue: null`.
  * Update the `download_run_task` approval test to confirm routine `download_add` does not double-prompt while inner `magnet:` / `download_video` calls still invoke `ctx.requestApproval`.

#### 2. Reflect Disabled Feature Toggles in `/download` Per-Tool Access Pills (`F-3`)
* **Files:** `src/local-download/dashboard-view.js`, `tests/local-download/download-dashboard.test.js`
* **Changes:**
  * Compute `blockedTools` from `dlSettings` and pass it as the fourth argument to `renderToolTogglesHtml(allRegistered, state.disabledTools ?? [], effectiveRo, blockedTools)` (matching `src/local-desktop/dashboard-view.js`):
    * `!dlSettings.allowTorrents` -> `'download_inspect_torrent'`
    * `!dlSettings.allowMediaInspect` -> `'download_inspect_video'`
    * `!dlSettings.allowMediaDownload` -> `'download_video'`
    * `!dlSettings.allowArchiveExtract` -> `'download_extract_archive'`
* **Tests:**
  * Extend `tests/local-download/download-dashboard.test.js` to assert that disabled feature toggles render their corresponding tool pills with `disabled` / `.pill.disabled` and re-enable them when toggled on.

#### 3. Enforce `minFreeDiskBytes` Floor on Dashboard Submissions (`F-4`)
* **Files:** `src/shared/orchestrator.js`, `tests/local-download/download-dashboard.test.js`
* **Changes:**
  * In `addDownloadFromDashboard()`, when `dl.minFreeDiskBytes > 0`, query `this.mdmManager.getIpcClient().list()` and enforce `checkMinFreeDisk(listRes.free, dl)`, returning HTTP `400` with the policy reason if free space is below the configured floor.
* **Tests:**
  * Add a test case in `tests/local-download/download-dashboard.test.js` verifying `POST /api/download/add` returns `400` when free disk bytes fall below `minFreeDiskBytes`.

#### 4. Verify `--headless` `magnet:` Handling in Live Integration Harness (`F-5`)
* **Files:** `tests/integration/local-download.test.js` (and `src/local-download/tools.js` only if a fallback is needed)
* **Changes:**
  * Add an assertion block inside the opt-in `LOCAL_MCP_TEST_MDM=1` test that submits a synthetic `magnet:` URI via `ipc.add({ url, dir: dlDir, later: true, silent: true })`, verifies whether MDM accepts and queues it headlessly without blocking on a GUI dialog, and immediately removes the test entry.
  * If MDM v0.6.0 defers or rejects `magnet:` over headless IPC, document the exact behaviour in Section 3.2 or add a clean `misterdownloadmanager-cli --json torrent-get` fallback.

### Verification & Exit Criteria
1. Run `npm run build && npm run format && npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test`) and confirm zero errors.
2. Run `LOCAL_MCP_TEST_MDM=1 npm run test:integration` locally to verify `F-5` against the real MDM v0.6.0 binary.

