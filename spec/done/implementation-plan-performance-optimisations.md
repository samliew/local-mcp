# Implementation Plan: Performance Optimisations (P0 & P1)

## Overview

This plan implements the verified P0 (#1–#8) and P1 performance optimisations across `@samliew/local-mcp` in two sequential, independently verified and committed phases:

- **Phase 1 (P0 #1–#8)**: Cold-start & lazy loading, MCP App HTML bundle slimming (-96% to -98%), zero-clone `SettingsStore` hot reads, `AuditStore` SQLite PRAGMAs/batching/window-function telemetry, native desktop capture & Win32 window calls + UI-tree cache, contiguous unit-normalised `Float32Array` vector search + `piscina` offload, external minified dashboard client bundles, and dependency footprint slimming (`typescript` moved to `devDependencies`; `meshcentral` and `@duckdb/node-api` kept in `dependencies` with lazy imports).
- **Phase 2 (All P1 items)**: Radix HTTP routing (`find-my-way`), automatic JSON compression + Node 22.15+ Zstd + Brotli q9 & `immutable` hashed static assets, SSE broadcast gating & deduplication, `local-ssh` connection/SFTP pooling, desktop/browser image/hashing/RPC pipeline (`xxhash-wasm`, single-pass `sharp`, WebP/fast JPEG, OCR downscale, single JSON-RPC parse), `local-folder` I/O & `p-limit` concurrency + streaming slices + decoupled Orama disk flush, and hot-path optimisations across `local-connector`, `local-terminal`, `local-download`, and `local-automation`.

### Package Changes

| Package | Change | Phase | Purpose |
| --- | --- | --- | --- |
| `typescript` | Move `dependencies` → `devDependencies` | Phase 1 | -23 MB runtime footprint; lazy fallback in `code-intel.js` |
| `node-screenshots` | Add to `optionalDependencies` | Phase 1 | Native DXGI/ScreenCaptureKit/X11-PipeWire capture (fallback: `screenshot-desktop`) |
| `find-my-way` | Add to `dependencies` | Phase 2 | O(1) radix HTTP routing in `dashboard-server.js` |
| `p-limit` | Add to `dependencies` | Phase 2 | Bounded async concurrency in `local-folder` & `local-automation` |
| `xxhash-wasm` | Add to `dependencies` | Phase 2 | Fast frame hashing replacing 524k-iter `BigInt` FNV-1a |

---

## Phase 1: P0 Performance Optimisations (P0 #1–#8)

### P0 #1 & P0 #8 — Cold-Start Latency, Lazy Loading & Dependency Slimming
- **`bin/local-mcp.js`**:
  - Enable Node 22.13+ V8 compile cache at startup via `module.enableCompileCache?.()` wrapped in `try/catch`.
  - Convert top-level static imports of `orchestrator.js`, `update-manager.js`, `startup-installer.js`, `tailscale-manager.js`, `tui/index.js`, `cli-headless.js`, `init-wizard.js`, and `client-config-generator.js` into per-subcommand dynamic `import()` calls so lightweight commands (`help`, `status`, `token`, `keys`, `config`) skip loading the full server graph.
- **`src/shared/orchestrator.js` & heavy addon loaders**:
  - Convert top-level static imports of `sharp` (`src/shared/doctor.js`, `src/shared/workers/cpu-worker.js`, `src/local-browser/mcp-transform.js`, `src/local-desktop/tools.js`), `typescript` and `@ast-grep/napi` (`src/local-folder/tools/code-intel.js`), `ssh2` (`src/local-ssh/ssh-client.js`), `linkedom`/`turndown`/`@mozilla/readability` (`src/local-folder/tools/web-tools.js`), `systray2` (`src/shared/desktop-tray.js`), and `node-notifier` (`src/shared/notifier.js`) into cached lazy `await import(...)` loaders.
  - Move `typescript` from `dependencies` to `devDependencies` in `package.json`; in `code-intel.js`, catch missing `typescript` gracefully and fall back to `@ast-grep/napi`.
  - Ensure `scripts/patch-meshcentral.mjs` exits 0 cleanly if `meshcentral` is absent.
  - Keep `meshcentral` and `@duckdb/node-api` in `dependencies` (already lazily loaded where possible).

### P0 #2 — MCP App HTML Bundle Slimming (~6.84 MB → ~200 KB)
- **`src/shared/mcp-app-shell.js`**:
  - Replace the runtime import of `@modelcontextprotocol/ext-apps` (which pulls 454 KB `zod` + 163 KB `@modelcontextprotocol/client` into each of the 10 single-file HTML bundles) with a lightweight, zero-dependency JSON-RPC 2.0 `window.parent.postMessage` client implementing:
    - `connect()` (`ui/initialize` request + `ui/notifications/initialized` notification)
    - Incoming host notifications: `ui/notifications/tool-input`, `ui/notifications/tool-result`, `ui/notifications/host-context-changed`, `ui/resource-teardown`
    - Outgoing requests: `tools/call`, `ui/open-link`, `ui/message`, `ui/update-model-context`, `notifications/message`
    - Strict `event.source === window.parent` validation, timeout/rejection handling, and `applyDocumentTheme()` / `applyHostStyleVariables()` CSS custom-property helpers.
  - Keep `@modelcontextprotocol/ext-apps` in `devDependencies` for JSDoc/type references and protocol contract tests.
  - Rebuild all 10 git-tracked MCP App HTML bundles (`src/*/mcp-app/*.html` and `src/shared/mcp-app/*.html`) via `npm run build`.

### P0 #3 — `SettingsStore` Zero-Clone Hot Reads
- **`src/shared/settings-store.js`**:
  - Add a recursive `deepFreeze(obj)` helper applied to a cached frozen snapshot (`this._frozenCurrent`) whenever `this._current` is loaded or mutated.
  - Add `getReadOnly()` returning `this._frozenCurrent` directly with zero `structuredClone()` overhead.
  - Add `this._publicCache` in `SettingsStore`, computed once on demand in `getPublic()` and invalidated on every mutation (`load`, `update`, `setConnectorSecrets`, `setDbSecrets`, `setSshSecrets`, `reset`).
- **`src/shared/orchestrator.js`**:
  - Switch hot-path read-only callbacks (`getPolicy`, `getScreenshotOptions`, `isAgentEnabled`, `isGlobalReadOnly`, `getNavigationTimeoutMs`, `getApprovalTimeoutMs`, `isSessionRecoveryEnabled`, `getTaskAgentSettings`, `getDbSettings`, `getConnectorSettings`, `getStatusSnapshot`) from `settingsStore.get()` to `settingsStore.getReadOnly()`.

### P0 #4 — `AuditStore` & `AuditLog` SQLite Performance
- **`src/shared/audit-store.js`**:
  - Add tuning PRAGMAs in `_initSchema()`: `PRAGMA temp_store = MEMORY`, `PRAGMA cache_size = -16384`, and `PRAGMA mmap_size = 67108864` (wrapped in `try/catch`).
  - Add micro-batched transactional writes (`insert()` queues into `_pendingBatch` and flushes via `BEGIN IMMEDIATE ... COMMIT` every 50 ms or 50 entries, with synchronous `flush()` called inside `query()`, `queryToolTelemetry()`, `prune()`, and `close()` so reads and shutdowns are always strongly consistent).
  - Pre-prepare and cache SQLite statements for `saveWorkflowRun`, `listWorkflowRuns`, `prune`, and `getRecent`.
  - Replace the N+1 `durStmt.all()` loop in `queryToolTelemetry()` with a single window-function query (`ROW_NUMBER() OVER (PARTITION BY service, tool_name ORDER BY id DESC)` capped at 200 per tool).
- **`src/shared/audit-log.js`**:
  - In `init()`, hydrate `_entries` directly from `AuditStore.getRecent(this.maxEntries)` when SQLite is enabled and non-empty, falling back to JSONL tailing only when SQLite is unavailable or empty.
  - Ensure `AuditLog.flush()` and `close()` drain both `_pendingLines` and `this._store.flush()`.

### P0 #5 — Native Desktop Capture, Win32 Window Calls & UI-Tree Cache
- **`src/local-desktop/win32-window.js` (new)**:
  - Use the already-installed `koffi` to bind Win32 `user32.dll` (`GetForegroundWindow`, `GetWindowTextW`, `GetWindowRect`, `IsWindowVisible`, `EnumWindows`, `SetForegroundWindow`, `ShowWindow`, `MoveWindow`, `GetWindowThreadProcessId`) for in-process `active_window`, `window_list`, `window_focus`, and `window_resize` on Windows, falling back to PowerShell only if `koffi` bindings are unavailable.
- **`src/local-desktop/tools.js`**:
  - Integrate optional `node-screenshots` for `screen_capture` and `desktop_snapshot` with automatic fallback to `screenshot-desktop`.
  - Cache `listDisplays()` results for 5–10 s (invalidated on display-not-found or capture errors).
- **`src/local-desktop/ui-tree.js`**:
  - Add a 1,000 ms TTL cache keyed by active window handle/title, exposing `invalidateUiTreeCache()` called after input actions (`click`, `type`, `key`, `scroll`, `drag`).

### P0 #6 — `local-folder` Hybrid Vector Search Optimisation
- **`src/local-folder/semantic-index.js` & `src/shared/workers/cpu-worker.js`**:
  - Normalise all embedding vectors to unit length on insert and sidecar load (`normalizeVector()`), storing them in a single contiguous `Float32Array` matrix (`count * dims`) per mount with an `idToIndex` map and `docMetaById` (`Map<string, docMeta>`).
  - Replace the per-query `Math.sqrt` cosine loop with a tight dot-product loop over the contiguous `Float32Array`, and resolve vector-only hits via `docMetaById` instead of N+1 `oramaSearch` calls.
  - Offload dot-product top-K scoring to `piscina` (`scoreVectors` task in `cpu-worker.js`) when a mount exceeds 2,000 embedded chunks (passing the `Float32Array` cleanly without copying where possible).

### P0 #7 — External Minified Dashboard Client Bundles
- **`src/shared/client/` (new) & `scripts/build-assets.mjs`**:
  - Extract the ~391 KB of unminified inline `<script>` blocks from `src/shared/dashboard-shell.js`, `src/shared/dashboard-ui.js`, `src/shared/shared-dashboard-view.js`, and `src/shared/service-dashboard-helpers.js` into proper JS files under `src/shared/client/`, bundled and minified by `esbuild` into `src/shared/dist/` (`dashboard-shell.bundle.js`, `dashboard-ui.bundle.js`, `shared-dashboard.bundle.js`, `service-helpers.bundle.js`).
  - Pass dynamic per-request server configuration into the page via a compact `<script type="application/json" id="lmcp-bootstrap">` payload (safely escaping `</script>`).
  - Serve the extracted bundles through `dashboard-server.js` static asset routes with `data-idiomorph-ignore="true"` so `idiomorph` never re-executes them on morph.
  - Update `scripts/check-invariants.mjs` and dashboard tests to validate the extracted client bundles cleanly.

### Phase 1 Verification Gate
- Run `npm run build`, `npm run format:check`, `npm run build:check`, `npm run check:invariants`, `npm run lint`, `npm run typecheck`, `npm run test:coverage:ci`, and `npm pack --dry-run` (verify tarball size drop from ~6.6 MB MCP App reduction).
- Add/update unit tests for: `SettingsStore.getReadOnly()` / `_publicCache`, `AuditStore` batching + consistency + telemetry window query, MCP App shim contract parity, `semantic-index` contiguous dot-product & `docMetaById`, `win32-window` / `ui-tree` cache, and extracted dashboard client bundles.
- Commit Phase 1 locally before starting Phase 2.

---

## Phase 2: P1 Performance Optimisations (All P1 Items)

### P1-A — HTTP Routing, Automatic Compression & `immutable` Static Assets
- **`src/shared/dashboard-server.js` & `src/shared/gateway-server.js`**:
  - Replace the 120-branch linear `if/else` pathname chain in `dashboard-server.js` with `find-my-way` while preserving CSRF (`Origin`/`Sec-Fetch-Site`/`Content-Type`) and LAN allowlist enforcement as a mandatory pre-routing guard.
  - Replace static asset route branches with an `O(1)` `Map<string, AssetSpec>` and consolidate `readJsonBody()` onto `readBoundedRawBody()` from `src/shared/http-utils.js`.
- **`src/shared/http-utils.js` & `src/shared/dashboard-server.js`**:
  - Automatically compress `sendJson()` responses >= 1,024 bytes when `Accept-Encoding` allows it.
  - Add native Node >= 22.15 `zlib.zstdCompress` support in `compressPayload()` (feature-detected) with `br`/`gzip` fallback.
  - Upgrade `serveCachedStaticAsset()` compression to Brotli `q9` / gzip `level 9`, add startup-computed `?v=<sha256-8>` content-hashed asset URLs serving `Cache-Control: public, max-age=31536000, immutable` when `?v=` matches (retaining `no-cache` on unversioned URLs), and TTL-cache `stat(filePath)` checks (5 s).

### P1-B — SSE Broadcast Gating & Deduplication
- **`src/shared/orchestrator.js`, `src/shared/dashboard-server.js`, `src/shared/mcp-transport.js`**:
  - Gate `_scheduleStateBroadcast()` on `this.dashboard._sseClients.size > 0` before computing `getStatusSnapshot(false)`.
  - Strip `argsPayload` from `state` SSE broadcasts (retain `argsSummary`).
  - Cache `getWindowsStartupStatus()` (invalidated on install/uninstall) and `getLanDashboardUrls()` (20 s TTL).
  - In `McpSseSessionManager.broadcastMessage()`, serialise `JSON.stringify(payload)` once outside the per-session loop and skip regex stripping on freshly formatted frames.

### P1-C — `local-ssh` Connection & SFTP Channel Pooling
- **`src/local-ssh/ssh-client.js` & `src/local-ssh/service.js`**:
  - Implement per-host connection pooling (`_pool: Map<hostId, PoolEntry>`) with credential fingerprint validation, idle eviction timer (90 s, `.unref()`), automatic eviction on `error`/`close`, and a cached reusable SFTP subsystem promise (`getSftp(conn)`).
  - Close all pooled SSH connections cleanly in `LocalSshService.stop()`.

### P1-D — Desktop & Browser Image, Hashing & RPC Pipeline
- **`src/local-desktop/capture-helpers.js`**:
  - Replace the 524k-iteration `BigInt` FNV-1a byte loop with `xxhash-wasm` (`h64Raw`, lazily initialised) with a fast `node:crypto` `sha1` fallback before WASM init completes.
- **`src/local-desktop/tools.js` & `src/local-browser/mcp-transform.js`**:
  - Merge the double `sharp` decode/re-encode pipeline in `local-desktop/tools.js` into a single pipeline, apply resize/compression + frame dedup to `desktop_snapshot`, and switch default vision encoding to `webp({ quality: 75, effort: 2 })` or `jpeg({ quality: 80, mozjpeg: false })`.
  - Downscale/greyscale screenshots (max 1,600 px width) before `tesseract.js` OCR and scale bounding boxes back to screen coordinates in `desktop_click_text`.
- **`src/local-browser/browser-proxy.js` & `src/local-browser/mcp-transform.js`**:
  - Parse JSON-RPC request bodies once in `browser-proxy.js` and pass the parsed object into `stripUnsupportedClientCapabilities` and `inspectRpcBatch`.
  - Parallelise snapshot/log file reads in `inlineSavedSnapshotsInText` and cache `realpath(allowedRoots)`.

### P1-E — `local-folder` I/O, Indexing & Worker Offload
- **`src/local-folder/semantic-index.js`**:
  - Separate the 350 ms in-memory Orama update debounce from a 3,000 ms disk persistence debounce (with explicit flush on `close()`/`stop()`).
  - Parallelise `rebuildMount()` with `p-limit(6)`.
- **`src/local-folder/mount-watcher.js`, `fs-tools.js`, `batch-tools.js`, `code-intel.js`, `data-tools.js`, `pdf-tools.js`**:
  - Cache sorted `entry.files` in `mount-watcher.js` (invalidate on mutation) and index `_subscribedUris` by normalised mount/path key.
  - Stream `read_slices` with `createReadStream` + `readline` (stopping immediately after `endLine`); replace sync `existsSync` with `fs.promises.access`; parallelise `read_files` and `ast_search`/`ast_replace` stat/worker chunks with `p-limit`.
  - Key `code-intel.js` outline cache by `absPath|mtimeMs|size` before SHA-1 hashing and avoid repeated `stdoutBuf.slice()` in ripgrep streaming.
  - Pass validated canonical file paths directly to `piscina` workers in `data-tools.js` and `pdf-tools.js` (re-verifying `realpath` inside the worker) instead of buffering up to 25 MiB on the main thread.

### P1-F — `local-connector`, `local-terminal`, `local-download` & `local-automation`
- **`src/shared/ssrf-guard.js`, `src/local-connector/http-client.js`, `src/local-connector/mcp-federation.js`**:
  - Add a 20 s TTL `lru-cache` DNS lookup cache in `validateOutboundUrl` (still running SSRF IP validation on every call and evicting on connect errors).
  - Remove the duplicate `validateOutboundUrl` pre-check in `mcp-federation.js`'s `_createGuardedFetch()` when delegating to `pinnedFetch`.
  - Memoise `scrubList` per `(connectionId, credentialFingerprint)` in `http-client.js`.
- **`src/local-terminal/pty-manager.js` & `src/local-terminal/pty-supervisor-worker.js`**:
  - Replace concatenated string `session.buffer` with a chunk-array ring buffer (`string[]` + tracked byte size, joining lazily on read).
  - Coalesce outbound NDJSON `data` broadcasts in `pty-supervisor-worker.js` on a 12 ms window (flushing immediately at 32 KiB, on `read`, or before `exit`).
- **`src/local-download/tools.js`**:
  - Eliminate redundant `ipc.list()` calls in `executeSingleAdd` and use adaptive exponential backoff (250 ms → 1 s → 2 s cap) in `waitForDownloads`.
- **`src/local-automation/workflow-runner.js`**:
  - Replace layer-barrier `for (const layer of layers)` execution with a dependency-ready scheduler using `p-limit(this._maxParallel)` so steps start as soon as their own `dependsOn` prerequisites complete.

### Phase 2 Verification Gate
- Run `npm run build`, `npm run format:check`, `npm run build:check`, `npm run check:invariants`, `npm run lint`, `npm run typecheck`, and `npm run test:coverage:ci` (all tests green, coverage above 75/75/75 gates).
- Add targeted unit tests for: `find-my-way` routing + CSRF/LAN guard preservation, Zstd/auto-compressed `sendJson` + `?v=` `immutable` headers, idle SSE broadcast skip, `SshConnectionPool` reuse & eviction, `xxhash-wasm` frame hash, `pty` ring buffer & coalescing, `ssrf-guard` DNS cache + error eviction, and ready-queue DAG execution in `workflow-runner.js`.
- Commit Phase 2 locally and verify clean `git status`.
