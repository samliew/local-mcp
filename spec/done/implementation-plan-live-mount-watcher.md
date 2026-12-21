# Implementation Plan — Priority 7: Live Mount Watcher (`@parcel/watcher`) & Per-Mount File Index

**Status:** Completed (`00270`, `00271`)  
**Target Branch:** `main`  
**Scope:** Integrate `@parcel/watcher` into `LocalFolderService` to replace per-file `node:fs.watch` handles with one OS-native recursive watcher per mounted folder, providing:

1. **Atomic-Save-Safe `resources/subscribe` Notifications:** Survive atomic temp-file `rename()` writes (VS Code, Git checkouts, `local-mcp`'s own `edit_file`/`write_file`/`ast_replace`) without losing track of subscribed URIs on POSIX/Windows.
2. **Automatic `notifications/resources/list_changed`:** Emit debounced `notifications/resources/list_changed` when files are created, deleted, or renamed inside a mount (not only when mounts are added or removed).
3. **Incrementally Updated Per-Mount File Index (`MountWatcherManager`):** Maintain a bounded, `.gitignore`- and Secret-Guard-aware in-memory file index per mount so `find_files` (substring and simple glob paths) and `completion/complete` avoid repeated full-disk walks on large repositories, with graceful fallback when `@parcel/watcher` is unavailable or a mount exceeds the index cap.

All changes follow `spec/rules.md` (Node.js `>=22.13.0` native ESM, `// @ts-check` + strict JSDoc types, zero-regression security boundaries, and full `npm run ci` verification).

---

## 1. Package Selection & Fallback Strategy

* **Add dependency (or optionalDependency):** `@parcel/watcher` (`^2.5.x`, MIT, prebuilt NAPI binaries for Windows x64/arm64, Linux x64/arm64, macOS x64/arm64).
  * Uses `ReadDirectoryChangesW` on Windows, FSEvents on macOS, and `inotify` on Linux.
  * Filters `IGNORED_DIRS` (`node_modules`, `.git`, `dist`, `build`, `.next`, `coverage`, `__pycache__`, `.venv`) natively in C++ via `ignore` options before events cross into Node.js.
* **Graceful degradation:** Load `@parcel/watcher` lazily via `await import('@parcel/watcher')` inside a `try/catch` (with an injectable `watcherModule` option for deterministic unit testing). If the native binary is unavailable on an unsupported platform or container, `MountWatcherManager` degrades cleanly:
  * `resources/subscribe` falls back to the existing `node:fs.watch()` per-file watcher.
  * `find_files` falls back directly to the existing `tinyglobby` / `readdir` walk.

---

## 2. Security & Reliability Invariants

* **Zero Secret Guard leakage:**
  * Every watcher event path is canonicalised relative to `mount.rootPath` (using forward slashes) and checked against `checkSecretGuard(relPath, { enabled: getSecretGuardEnabled() })` **before** updating the file index or emitting any MCP notification (`resources/updated` or `resources/list_changed`).
  * Changes to blocked paths (`.env`, `.ssh/*`, `*.pem`, etc.) never enter the index and never trigger `notifications/resources/list_changed`.
* **Symlink & mount-boundary containment:**
  * Events resolving outside `mount.rootPath` (or symlinks pointing outside the mount) are discarded via `realpath` containment checks before indexing or broadcasting.
* **`.gitignore` live reload:**
  * When `<mountRoot>/.gitignore` is created, modified, or deleted, `MountWatcherManager` reloads the `ignore` filter for that mount and marks the mount's file index dirty for lazy rebuild on the next query.
* **Bounded memory & event storm protection:**
  * Cap each mount's in-memory file index at `MAX_INDEXED_FILES = 20_000` entries. If a mount exceeds the cap, mark it `overflowed: true` and fall back to the existing disk walk for that mount rather than consuming unbounded RAM.
  * Debounce `notifications/resources/updated` per subscribed URI (`100ms`) and `notifications/resources/list_changed` globally (`250ms`) so `npm install` or `git checkout` bursts coalesce cleanly into a single notification.
* **Zero handle leaks on unmount, restart, or shutdown:**
  * Removing a mount unsubscribes its `@parcel/watcher` handle immediately, drops its index, and clears any subscribed URIs belonging to that mount.
  * `LocalFolderService.stop()` awaits `this.mountWatcher.stopAll()` (closing all native watcher subscriptions and clearing debounce timers).

---

## 3. Architecture & File Changes

### Phase 1 — New Module: `src/local-folder/mount-watcher.js`

Create `MountWatcherManager` with clean separation of concerns and full dependency injection for testing:

* **Constructor options:**
  * `getMounts: () => import('./mount-manager.js').FolderMount[]`
  * `getSecretGuardEnabled: () => boolean`
  * `onResourceUpdated: (uri: string) => void`
  * `onResourcesListChanged: () => void`
  * `watcherModule?: { subscribe: Function } | null` *(optional test double; lazy-imports `@parcel/watcher` when omitted)*
  * `maxIndexedFiles?: number` *(default `20_000`)*
  * `updateDebounceMs?: number` *(default `100`)*
  * `listChangedDebounceMs?: number` *(default `250`)*
* **Per-mount state (`Map<string, MountWatchEntry>`):**
  * `mountName: string`, `rootPath: string`
  * `subscription: { unsubscribe: () => Promise<void> } | null`
  * `gitignore: ((relPath: string, isDir?: boolean) => boolean) | null`
  * `files: Set<string> | null` *(canonical forward-slash relative paths; `null` until first indexed or while dirty)*
  * `overflowed: boolean`
  * `ready: boolean`
* **Key methods:**
  * `syncMounts(): Promise<void>` — Diffs active watchers against `getMounts()`. Subscribes new mounts with `ignore: [...IGNORED_DIRS]` and unsubscribes removed mounts.
  * `stopAll(): Promise<void>` — Unsubscribes all watchers, clears all debounce timers, and clears all indexes.
  * `subscribeUri(uri: string, mountName: string, relPath: string): void` / `unsubscribeUri(uri: string): void` — Tracks logical URI subscriptions (`Map<string, { mountName: string, relPath: string, normKey: string }>`) backed by the mount's recursive watcher (no extra OS file handle per URI; raises or removes the 100-file OS-handle bottleneck while keeping a sensible logical cap of `500`).
  * `getIndexedFiles(mountName: string): Promise<string[] | null>` — Returns a sorted snapshot of indexed relative paths for `mountName`:
    * Returns `null` if the mount is not actively watched or has `overflowed: true` (signalling `find_files` to use its existing disk walk).
    * Builds the initial `Set<string>` lazily on first call (using the existing bounded walk + `.gitignore` + Secret Guard checks), then keeps it incrementally updated via `create` / `delete` / `update` events.
  * `invalidateMount(mountName?: string): void` — Marks one or all mount indexes dirty (e.g., when `secretGuardEnabled` is toggled on `/folder`).
  * `getStatus(): { backend: 'parcel' | 'fallback' | 'inactive', watchedMounts: number, indexedFiles: number, subscribedUris: number }` — Surfaces lightweight status for `LocalFolderService.getStatus().details`.
* **Event handling (`_handleEvents(mountName, events)`):**
  * For each `{ type: 'create' | 'update' | 'delete', path: absEventPath }`:
    * Compute canonical `relPath` relative to `entry.rootPath`; ignore if outside root or inside `IGNORED_DIRS`.
    * If `relPath === '.gitignore'`: reload `.gitignore` filter, set `entry.files = null`, schedule `onResourcesListChanged()`, and continue.
    * Check `checkSecretGuard(relPath, { enabled: getSecretGuardEnabled() })`; skip completely if blocked.
    * Check `entry.gitignore(relPath, false)`; skip index updates if ignored.
    * **Incremental index update (when `entry.files` is populated):**
      * `type === 'create'`: verify via `lstat`/`realpath` that it is a regular file inside `entry.rootPath`; add `relPath` to `entry.files` (setting `entry.overflowed = true` and `entry.files = null` if `size > maxIndexedFiles`).
      * `type === 'delete'`: delete `relPath` (and any `relPath + '/'` prefix entries if a directory was removed) from `entry.files`.
    * **Subscribed URI matching:**
      * Normalise comparison key (case-insensitive on `win32`).
      * If any subscribed URI matches `(mountName, relPath)`, schedule debounced `onResourceUpdated(uri)`.
    * **Resource list change:**
      * If `type === 'create' || type === 'delete'` and the file is top-level (or matches resource listing visibility), schedule debounced `onResourcesListChanged()`.

---

### Phase 2 — Wire `MountWatcherManager` into `LocalFolderService` (`src/local-folder/service.js`)

* Instantiate `this.mountWatcher = new MountWatcherManager({ ... })` in `LocalFolderService` constructor:
  * `onResourceUpdated: (uri) => this._broadcast({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } })`
  * `onResourcesListChanged: () => this.notifyResourcesListChanged()`
  * Support optional `options.enableWatcher` (default `true`; allows opting out in isolated unit tests if desired) and `options.watcherModule` (for unit tests).
* **Lifecycle hooks:**
  * `start()`: call `await super.start()` and `await this.mountWatcher.syncMounts()` (non-fatal if watcher init fails — logs warning and falls back).
  * `this.mounts.onChange`: prune removed-mount URIs, call `void this.mountWatcher.syncMounts()`, and emit `this.notifyResourcesListChanged()`.
  * `stop()`: `await this.mountWatcher.stopAll()` before `await super.stop()`.
  * Expose `getIndexedFiles: (mountName) => this.mountWatcher.getIndexedFiles(mountName)` in `_buildToolContext(runtime)`.
  * When `secretGuardEnabled` changes (via `orchestrator.js` `applySettings` or `/api/folder/security`), call `this.folderService.mountWatcher.invalidateMount()`.
* **Replace per-file `fs.watch` in `_dispatchResourceSubscription()`:**
  * When `this.mountWatcher.isWatchingMount(parsed.mount)` is `true`, register the URI with `this.mountWatcher.subscribeUri(uri, parsed.mount, relPath)` (no per-file `fs.watch` handle opened).
  * Keep the existing `node:fs.watch` path as an automatic fallback when the mount watcher is inactive or unavailable.
* **Status & telemetry:**
  * Include `watcherBackend` and `indexedFiles` in `LocalFolderService.getStatus().details`.

---

### Phase 3 — Fast-Path `find_files` Using the Per-Mount File Index (`src/local-folder/tools/fs-tools.js`)

* In `find_files` handler (`src/local-folder/tools/fs-tools.js`):
  * When `typeof ctx.getIndexedFiles === 'function'`, attempt `const indexed = await ctx.getIndexedFiles(mount.name)`.
  * If `indexed !== null`:
    * Scope to `baseRel` prefix if `args.path` was provided (`f === baseRel || f.startsWith(baseRel + '/')`).
    * For **substring mode** (`!isDynamicPattern(rawPattern)`): filter `indexed` in memory by `needle` (re-checking `checkSecretGuard` if `sgEnabled` is on) and return `finishPage(matches)` immediately with zero disk I/O.
    * For **glob mode** (`isDynamicPattern(rawPattern)`): keep `tinyglobby` for complex glob syntax (or match against `indexed` using a lightweight glob-to-RegExp / `picomatch` if desired — keeping `tinyglobby` for complex patterns avoids any glob semantics drift while substring queries get an instant in-memory path).
  * If `indexed === null` (watcher inactive, mount not started, or `overflowed`), fall through transparently to the existing `tinyglobby` / `readdir` walk.
  * Ensure progress notification compatibility: existing `sdk-conformance.test.js` tests `onprogress` during `find_files` over 1,200 files — emit progress during initial index build (and/or every 500 scanned entries in the indexed filter loop) so progress events continue firing as expected.

---

### Phase 4 — Tests, Documentation & Verification

* **`tests/local-folder/mount-watcher.test.js` *(new)*:**
  * **Unit tests with mocked `watcherModule`:**
    * Verifies `syncMounts()` subscribes new mounts with `IGNORED_DIRS` and unsubscribes removed mounts cleanly.
    * Verifies `create`, `update`, and `delete` events update the per-mount file index incrementally.
    * Verifies Secret Guard blocks `.env` / `.ssh/id_rsa` events from entering the index or emitting `resources/list_changed`.
    * Verifies `.gitignore` edits reload rules and mark the index dirty.
    * Verifies `maxIndexedFiles` overflow sets `overflowed: true` and returns `null` from `getIndexedFiles()`.
    * Verifies debounce coalesces rapid bursts into a single `resources/updated` / `resources/list_changed` callback.
    * Verifies fallback mode when `watcherModule` throws on load.
  * **Real `@parcel/watcher` integration test (temp dir):**
    * Verifies **atomic save** (write temp file + `rename()` over subscribed `a.js`) still triggers `notifications/resources/updated`.
    * Verifies creating a new file in the mount triggers `notifications/resources/list_changed` and appears immediately in `find_files`.
    * Verifies `svc.stop()` unsubscribes all native handles cleanly without hanging Node's event loop.
* **Existing suites to verify:**
  * `tests/local-folder/sdk-conformance.test.js` (progress notifications, resource subscriptions, `resources/list_changed`)
  * `tests/local-folder/local-folder.test.js` (`.gitignore` negations, `find_files`, Secret Guard)
  * `tests/local-folder/batch-and-preset-tools.test.js` (`batch_search` glob/text parity)
* **Documentation:**
  * Update `spec/architecture.md` (add `@parcel/watcher` under runtime dependencies and `mount-watcher.js` under `src/local-folder/`).
  * Update `spec/context.md` upon completion and archive this plan into `spec/done/`.

---

## 4. Verification Commands

```bash
npm install @parcel/watcher
npm run format
npm run lint
npm run typecheck
node --test tests/local-folder/mount-watcher.test.js tests/local-folder/sdk-conformance.test.js tests/local-folder/local-folder.test.js tests/local-folder/batch-and-preset-tools.test.js
npm run ci
```
