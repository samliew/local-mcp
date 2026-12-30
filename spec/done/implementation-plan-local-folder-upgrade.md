# Implementation Plan: Local Folder Upgrade

## Executive Summary & Baseline

A 4-track read-only audit of Local Folder (`src/local-folder/**`, shared archive/dashboard/MCP App surfaces, and `tests/local-folder/**`) at `v3.4.0` (`13a13d8`, `00563`) identified **4 high-severity security vulnerabilities**, **7 medium-severity security/reliability bugs**, **3 high-severity accessibility/touch-target defects**, **8 zero-new-dependency feature & performance upgrades**, and **critical test coverage/assertion gaps** (notably `archive-tools.js` and `snapshot-tools.js` at 33.33% branch coverage).

### Baseline Metrics (`v3.4.0`, `main` @ `00563`)

- **Test command**: `node --test --experimental-test-coverage --test-coverage-include='src/local-folder/**' tests/local-folder/*.test.js`
- **Test result**: 90 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo across 19 suites in 11.996 s (`11,995.62 ms`).
- **Aggregate Local Folder coverage**: **89.94% lines / 71.48% branches / 82.11% functions**.
- **Notable per-file coverage gaps (below 80% branch or line)**:
  - `tools/archive-tools.js`: 86.77% L / **33.33% B** / 85.71% F
  - `tools/snapshot-tools.js`: 92.35% L / **33.33% B** / 100.00% F
  - `tools/git-tools.js`: 91.71% L / **58.85% B** / 87.18% F
  - `semantic-index.js`: **79.64% L** / **59.04% B** / **72.22% F**
  - `tools/fs-tools.js`: 81.86% L / **62.03% B** / 86.36% F
  - `folder-picker.js`: 94.37% L / **66.67% B** / 100.00% F
  - `tools/batch-tools.js`: 95.52% L / **67.22% B** / 96.30% F
  - `tools/doc-tools.js`: 90.37% L / **69.57% B** / **66.67% F**
  - `tools/preset-shell-tools.js`: 94.20% L / **70.25% B** / 82.14% F
  - `dashboard-view.js`: 96.00% L / 75.21% B / **60.00% F**
  - 100% L/B/F files: `cursor.js`, `perf.js`, `secret-guard.js`, `tools/output-schemas.js` (`search-tools.js` 100/96.30/100).

### Deduplicated Finding Summary

| Track | High | Medium | Low | Highlights |
| --- | ---: | ---: | ---: | --- |
| A: Code, Security, Reliability & Perf | 4 | 7 | 3 | Remote opt-in bypass in `semantic_search`/`index_*`, caller scope/remote bypass in `folder_run_task`/`folder_review_diff`, Secret Guard bypass in `archive_extract` & `git_diff_apply`, `git_*` ignoring `mount.readOnly` + post-approval TOCTOU, `snapshot_revert` symlink escape, `archive_create` sync zip DoS & Windows arg limit, unbounded snapshot diff HTML |
| B: Test Suite Audit | 3 | 6 | 3 | 33.33% branch coverage on `archive-tools.js` & `snapshot-tools.js`, `svc.stop()` outside `finally`, flaky wall-clock TTL sleeps, false-advertising security tests (`readOnly: false`, missing `edit_file`), unasserted `git_unstage`, raw `mkdtemp()` across 10 test files, duplicate `data-tools` tests in `pdf-tools.test.js` |
| C: UI/UX, WCAG 2.2 AA & Mobile | 3 | 7 | 4 | Zero `@media (pointer: coarse)` 44×44px rules in `mcp-app-base.css`, `.tool-toggle-item.pill` clipping switch tap target, unlabeled MCP App tables, duplicate `"Mounted folders"` table label, mobile `.row` crowding on `/folder`, optimistic posture flash (`PROTECTED` → `STANDARD`), missing Browse loading/`aria-live`/refresh, double-click `view-snapshot-diff` |
| D: Feature & OSS Discovery | — | — | — | 8 ranked **zero-new-dep** improvements: wire `archive_list` + worker zip, DuckDB fast path in `data-tools`, `read_document` Markdown/fast-read/OCR, snapshot `maxEntries` + `zlib` compression, MCP App size/mtime/preview/search + version fix, gzipped worker-offloaded semantic index persistence, `pdf_split`, JSON/YAML/basic code outlines |

---

## Assumptions & Resolved Defaults

### Signed-Off Architectural Decisions (No Open Blockers)

1. **Semantic Index persistence & remote scoping (`1a` — Signed Off)**: Keep the single on-disk index and enforce query-time `allowedMounts` filtering via `ctx.mounts.listMounts()` in `search()`, `getStatus()`, and `rebuildAll()` (zero cache-format migration; remote callers only see opted-in mounts).
2. **`batch_delete` `recursive: true` contract (`2a` — Signed Off)**: Remove ignored `recursive: true` from `src/local-folder/tools/batch-tools.js:673` and document non-recursive behaviour (matches `deleteTool.handler`, avoids widening blast radius).
3. **Data Query DuckDB fast path (`3a` — Signed Off)**: Auto-route large CSV/JSONL/Parquet queries (`> 5 MiB` or Parquet) through already-installed `@duckdb/node-api` (`^2.0.1-r.2`) in `data-worker-tasks.js`, falling back transparently to `node:sqlite` if the native DuckDB module is unavailable.

### Resolved Defaults

- **Zero new dependencies**: All 8 Phase 4 feature and performance upgrades reuse built-in Node/OS APIs (`node:zlib`, `node:sqlite`, `node:fs`) and already-installed `package.json` packages (`@duckdb/node-api`, `officeparser`, `unpdf`, `tesseract.js`, `pdf-lib`, `yaml`, `jsonc-parser`). No optional `@ast-grep/lang-*` packs are added unless separately requested.
- **Scope**: `src/local-folder/**`, `tests/local-folder/**`, plus strictly minimal shared files directly implicated by Local Folder findings (`src/shared/archive-utils.js`, `src/shared/dashboard-server.js`, `src/shared/client/service-dashboard-client.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, `src/shared/dashboard-shell.js`, `src/shared/workers/cpu-worker.js`, `src/shared/workers/data-worker-tasks.js`, `src/shared/workers/pdf-worker-tasks.js`).
- **Backwards compatibility**: Keep existing tool names and JSON shapes intact; `archive_list`, `pdf_split`, `format: 'markdown'`, and `ocr: boolean` are strictly additive.
- **Coverage bar**: Lift `src/local-folder/**` aggregate coverage from `89.94% L / 71.48% B / 82.11% F` to `>= 92% L / >= 80% B / >= 86% F`, and raise `archive-tools.js` & `snapshot-tools.js` branch coverage above `75%`.

---

## Ordered Atomic Phases

### - [ ] Phase 1: Security, Scoping, Secret Guard & Symlink Hardening

**Goal**: Close all 4 high-severity security issues, `git_*` read-only/TOCTOU gaps, `snapshot_revert` symlink escape, `O_NOFOLLOW` gaps, and unbounded snapshot diff rendering.

**Files & Exact Changes**:
- `src/local-folder/tools/search-tools.js` (`:66-82, 103-109, 138-147`) & `src/local-folder/semantic-index.js`:
  - Resolve mounts exclusively through `ctx.mounts.listMounts()` / `ctx.mounts.getMount()` and pass `allowedMounts` into `semanticIndex.search()`, `getStatus()`, and `rebuildAll()` so remote clients cannot access or rebuild non-opted-in mounts.
- `src/local-folder/service.js` (`:211`) & `src/local-folder/task-agent.js` (`:170, 216`):
  - Change `buildContext` signature to `(signal, parentCtx)` and forward `isRemoteClient`, `isLocalhost`, `scopes`, `toolProfile`, and `clientIp` into `folder_run_task` and `folder_review_diff` sub-tool executions.
- `src/local-folder/tools/archive-tools.js` (`:266-271, 292-297`) & `src/shared/archive-utils.js` (`:813-979`):
  - Pass a `validateEntry` callback into `extractArchiveSafely` (and re-check inside `verifyExtractedTree`) calling `checkSecretGuard(rel, { isWrite: true, shellEnabled: sec.shellEnabled, enabled: sgEnabled })` on both the archive-entry relative path and `path.posix.join(outResolved.relPath, rel)`.
- `src/local-folder/tools/git-tools.js` (`:553-770`):
  - Enforce `if (mount.readOnly) throw new Error(...)` across `git_stage`, `git_unstage`, `git_commit`, `git_checkout`, `git_stash` (exempting `list`), and `git_diff_apply` (exempting `checkOnly: true`).
  - Re-check live `sec.readOnly`, `mount.readOnly`, and `checkSecretGuard` after `ctx.requestApproval(...)` resolves (closing the TOCTOU window).
  - In `git_diff_apply` (`:748-759`): pass `{ isWrite: true, shellEnabled: sec.shellEnabled, enabled: sgEnabled }` to `checkSecretGuard`; validate `diff --git`, `rename from/to`, and `copy from/to` headers; reject symlink mode `120000`; strip trailing `\t...` timestamp suffixes; reject backslashes, drive letters, and `..` traversal segments.
- `src/local-folder/tools/snapshot-tools.js` (`:138-145, 171-183`) & `src/local-folder/snapshot-store.js` (`:157-216, 270-286`):
  - Call `await ctx.mounts.verifyWithinMount(absPath, mountName)` inside `verifyPath` (eliminating symlink escape when `verifyPath` overrides the built-in `lstat` check).
  - Enforce `checkSecretGuard(relPath, { isWrite: true, shellEnabled: sec.shellEnabled, enabled: sgEnabled })` on both destination and `rec.movedFromAbs` during `snapshot_revert`.
  - Open `tmpPath` and `rec.absPath` with `O_NOFOLLOW` (where supported) and verify via `fstat` / `verifyWithinMount`.
- `src/shared/dashboard-server.js` (`:3657-3681`):
  - Enforce `MAX_SNAPSHOT_DIFF_BYTES` (256 KB, matching `GET /api/folder/snapshots` at `:3610`) inside `GET /api/folder/snapshots/diff` before calling `renderStructuredDiffHtml` / `createTwoFilesPatch`, returning a truncated placeholder or `413`.
- `src/local-folder/tools/code-intel.js` (`:122-155`) & `src/local-folder/tools/fs-tools.js` (`:705-751`):
  - Derive ripgrep `--iglob` and `find_files` `ignore` exclusions from the shared Secret Guard definitions in `src/shared/secret-guard.js` (covering `meshcentral-*`, `secrets.json`, `credentials.json`, `oauth.json`, `keyring.json`, `mcp-loginkey.txt`, `ipc.json`, `aria2-secret`, `webhook-secrets.json`, `elevated-bootstrap.json`, `worker-policy.json`, and browser `states/*.json`).

**Acceptance Criteria**:
- Remote clients cannot query, inspect, or rebuild non-opted-in mounts via `semantic_search`, `index_status`, `index_rebuild`, `folder_run_task`, or `folder_review_diff`.
- Archives containing `.env`, `.ssh/authorized_keys`, `.git/hooks/*`, or `.npmrc` are rejected during `archive_extract`.
- `git_diff_apply` rejects `.git/` writes (when shell disabled), symlink mode `120000`, rename/copy escapes, and backslash/drive-letter traversal; all `git_*` write ops reject `mount.readOnly` and revalidate post-approval.
- `snapshot_revert` blocks symlink swaps and Secret Guard violations on `movedFromAbs`.
- `GET /api/folder/snapshots/diff` refuses/truncates payloads exceeding `MAX_SNAPSHOT_DIFF_BYTES`.

**Verification Commands**:
```bash
node --test tests/local-folder/fs-tools-security.test.js tests/local-folder/snapshot-archive-git.test.js tests/local-folder/semantic-index.test.js tests/security/code-review-fixes.test.js
npm run check:invariants
```

---

### - [ ] Phase 2: Reliability, Performance & Resource-Leak Fixes

**Goal**: Eliminate `archive_create` event-loop/heap DoS and Windows arg limits, semantic index symlink races and unawaited shutdown persistence, silent index overflow, swallowed picker errors, and the `batch_delete` `recursive` mismatch.

**Files & Exact Changes**:
- `src/local-folder/tools/archive-tools.js` (`:25-90, 198-220`) & `src/shared/workers/cpu-worker.js` (`:180-184`):
  - Replace synchronous `zlib.deflateRawSync` + 100 MiB heap buffering in `buildZipBuffer` with async streaming `zlib.createDeflateRaw()` (or offload to `src/shared/worker-pool.js`).
  - Switch `archive_extract` for `.zip` from `useWorker: false` to `useWorker: true` (reusing existing `extractZip` in `cpu-worker.js`).
  - Pass `tar` file lists via stdin (`-T -` / `--files-from=-`) instead of spreading up to 1,000 relative paths onto the CLI (avoids Windows 32 KB `ENAMETOOLONG`).
  - Open archived source files with `O_NOFOLLOW` and re-verify mount containment before reading.
- `src/local-folder/semantic-index.js` (`:672, 1132-1172, 1284-1301, 1326-1384`):
  - Use `O_NOFOLLOW` + `fstat` inside `_indexSingleFile`.
  - Enforce a byte-size limit before `JSON.parse` inside `_loadPersistedState`.
  - Gzip persisted `.json` caches with built-in `node:zlib` (keeping backward-compatible plain-JSON read fallback) and offload large serialization/compression to `worker-pool.js`.
  - `await this._persistState(state)` during `stop()` (with timeout/error logging) instead of unawaited `void ...`.
- `src/local-folder/tools/batch-tools.js` (`:673`):
  - Remove ignored `recursive: true` arg passed to `deleteTool.handler` (Decision `2a`) and clarify non-recursive semantics in tool description.
- `src/local-folder/mount-watcher.js` (`:480-554`):
  - Log a rate-limited structured warning per mount when `entry.overflowed` transitions to `true`.
- `src/local-folder/folder-picker.js` (`:44, 57, 68`):
  - Distinguish user cancel exit codes from missing-binary / permission execution errors; log or surface details on non-cancel failures.
- `src/local-folder/snapshot-store.js` (`:46, 78-79, 172-173`) & `src/local-folder/tools/snapshot-tools.js` (`:44-48`):
  - Align `SnapshotStore` default `maxEntries` (`30`) with `snapshot_list` (`1–100`).
  - Compress snapshot `beforeContent`/`afterContent` payloads with built-in `node:zlib` (`deflateRaw`/`inflateRaw`) to stretch the 20 MiB retention budget 3–5×.

**Acceptance Criteria**:
- Creating a large zip does not block the event loop or trigger `ENAMETOOLONG` for 1,000-file tarballs.
- `semantic-index.js` shuts down cleanly with awaited gzipped persistence and refuses oversized cache loads.
- `batch_delete` description matches actual non-recursive behaviour.
- `folder-picker.js` surfaces non-cancel errors without crashing on cancel.
- Snapshot compression reduces in-memory/SQLite payload size while remaining backwards-compatible with uncompressed existing rows.

**Verification Commands**:
```bash
node --test tests/local-folder/snapshot-archive-git.test.js tests/local-folder/semantic-index.test.js tests/local-folder/mount-watcher.test.js tests/local-folder/folder-picker.test.js tests/local-folder/batch-and-preset-tools.test.js
```

---

### - [ ] Phase 3: Shared Dashboard UI, WCAG 2.2 AA & Mobile Polish

**Goal**: Fix high-severity coarse-pointer touch-target defects and unlabeled tables, remove duplicate/conflicting ARIA labels, polish 375 px / 768 px / 1280 px+ forms, and improve MCP App Browse/Safety UX.

**Files & Exact Changes**:
- `src/shared/mcp-app-base.css` (`:93-97, 139-194`):
  - Add `@media (pointer: coarse)` setting `min-height: 44px;` on `button`, `button.sm`, `.tab-btn`, and `select` (and `min-width: 44px;` on compact icon/directory buttons).
  - Add `flex-wrap: wrap; min-width: 0;` to `.title-wrap` so titles and badges wrap cleanly at ~375 px.
  - Add `.safety-row` class using `var(--color-border-primary)` (removing undefined `--border` inline style from `mcp-app/app.js`).
- `src/shared/css/common.scss` (`:3606-3616, 3988-3990, 4633-4637, 5066-5113`) & recompile CSS:
  - Add `.tool-toggle-item.pill` and `.inline-toggle` to the `min-height: 44px;` selector list inside `@media (pointer: coarse)` (or move `overflow: hidden` to the inner `.mono` span) so `.switch.switch-sm::after` tap targets are not clipped.
  - Add `.lmcp-diff-close-btn` (`src/shared/dashboard-shell.js:248`) to the `44×44px` coarse-pointer rule block (`:5090-5099`).
  - Override `.max-w-160 { max-width: none; }` inside `@media (max-width: 640px)` (or add `.row-form`) so mobile add-bar inputs expand full width cleanly.
- `src/shared/client/service-dashboard-client.js` (`:1013`):
  - Preserve non-read-only posture label/class (`data-normal-label` / `data-normal-class`) inside `lmcpSyncReadOnlyCard(false)` so toggling `set-folder-readonly` OFF does not flash `'STANDARD'` before flipping back to `'PROTECTED'`.
- `src/local-folder/dashboard-view.js` (`:148, 187-189, 211-212, 413-418, 523-529, 721, 852-877`):
  - `:148`: Rename duplicate table `aria-label="Mounted folders"` to `aria-label="Semantic index mounts"`.
  - `:187-189`: Remove double-bordered pill-in-button chrome on `toggle-mount-remote` (use `btn-ghost` around `.pill`).
  - `:211-212`: Add explicit `aria-label` (and full-command `aria-description`/tooltip) on `.preset-editable` inline-edit buttons.
  - `:413-418, 523-529`: Add `.row-form` / `.field` wrappers on Mounted Folders and Command Presets add bars for clean 375 px stacking.
  - `:721, 852-877`: Add `'view-snapshot-diff'` to `disableDuring` to prevent duplicate `/api/folder/snapshots/diff` requests on double-click.
- `src/local-folder/mcp-app/app.js` (`:127, 153-163, 172-230, 245, 263`) & `src/local-folder/mcp-app/template.html` (`:78-85`):
  - `:127, 219`: Add `{ 'aria-label': 'Mounted folders' }` and `{ 'aria-label': 'Directory contents' }` to both tables.
  - `:153-163`: Use `.safety-row` and semantic badge tones (`ok`/`warn`/`err`) for Safety ON/OFF states.
  - `:172-230, 245` & `template.html:78-85`: Toggle `aria-busy="true"` during `loadDirectory`, add `aria-live="polite"` to `#current-path`, make `#btn-refresh` reload the active directory when `panel-browse` is open, and add an `<h2>Browse</h2>` heading.
  - `:263`: Replace hardcoded `version: '3.2.0'` with the current package version source (`3.4.0` / dynamic constant).

**Acceptance Criteria**:
- All interactive controls in `/folder` and Local Folder MCP App meet `44×44px` under `@media (pointer: coarse)` with zero clipped switch hit areas.
- Zero duplicate or missing table `aria-label`s across dashboard and MCP App.
- Toggling Read-Only OFF preserves `'PROTECTED'` posture without flashing `'STANDARD'`.
- Double-clicking `view-snapshot-diff` dispatches a single request.

**Verification Commands**:
```bash
npm run build:css
npm run build:check
node --test tests/shared/dashboard-ui.test.js tests/shared/mcp-app-panels.test.js tests/local-folder/
```

---

### - [ ] Phase 4: Zero-New-Dep High-Impact Features

**Goal**: Unlock unwired helpers and existing `package.json` dependencies across archive, data query, document reading, PDF splitting, code outlines, and MCP App file browsing.

**Files & Exact Changes**:
- **4.1 Wire `archive_list`** (`S` / `High`, 0 new deps):
  - `src/local-folder/tools/archive-tools.js` & `src/shared/archive-utils.js:503`: Expose read-only `archive_list` wrapping the existing `listArchiveEntries()` helper (applying Secret Guard visibility annotation where appropriate).
- **4.2 DuckDB fast path in `data-tools`** (`M` / `High`, 0 new deps — reuses `@duckdb/node-api ^2.0.1-r.2`):
  - `src/local-folder/tools/data-tools.js:9-10` & `src/shared/workers/data-worker-tasks.js:6, 479`: Route large CSV/JSONL/Parquet queries through lazy-loaded `@duckdb/node-api` (matching `src/local-db/drivers/duckdb-driver.js:69-75`), keeping `node:sqlite` as automatic fallback if the native module is unavailable.
- **4.3 `read_document` Markdown mode, bounded plain-text reads & opt-in OCR** (`M` / `High`, 0 new deps — reuses `officeparser`, `unpdf`, `tesseract.js`):
  - `src/local-folder/tools/doc-tools.js:175-189` & `src/shared/workers/cpu-worker.js:130-151`: Add optional `format: 'text' | 'markdown'` (using `ast.to('markdown')`), slice plain-text reads via bounded file descriptor read (`maxChars` + small slack instead of reading full 25 MiB), apply `pageStart`/`pageEnd` early for PDFs where supported, and add optional `ocr: boolean` fallback using installed `tesseract.js` (`^7.0.0`) for empty scanned PDFs.
- **4.4 `pdf_split` tool** (`S` / `Med`, 0 new deps — reuses `pdf-lib`):
  - `src/shared/workers/pdf-worker-tasks.js` & `src/local-folder/tools/pdf-tools.js`: Add `pdfSplit` reusing `copyPages`, `loadValidatedPdf`, `maybeApprovePdfWrite`, and `writeBytesAtomically`.
- **4.5 MCP App Browse metadata, preview & quick search** (`S–M` / `Med-High`, 0 new deps):
  - `src/local-folder/service.js:227-242, 309-340` & `src/local-folder/mcp-app/app.js:196-223`: Surface file size and mtime in `folder_app_list_dir`, add click-to-preview for small text/MD files, and display compact `index_status` + quick `semantic_search` input.
- **4.6 Broaden `file_outline` / `read_symbol` coverage** (`S` / `Med`, 0 new deps — reuses `yaml ^2.9.1`, `jsonc-parser ^3.3.1`):
  - `src/local-folder/tools/code-intel.js:54-55, 503-520, 605-653`: Add structured key outlines for JSON/JSONC (`jsonc-parser`), YAML (`yaml`), and basic regex/indent outlines for Python/Go/Rust.

**Acceptance Criteria**:
- `archive_list` returns member metadata for `.zip`/`.tar`/`.tar.gz` without extracting.
- Large CSV/JSONL/Parquet queries accelerate via DuckDB while gracefully falling back to `node:sqlite`.
- `read_document` supports `format: 'markdown'`, avoids reading full 25 MiB plain-text files when `maxChars` is small, and handles opt-in `ocr: true` on scanned PDFs.
- `pdf_split` extracts specified 1-based page ranges atomically with mount/Secret Guard/approval enforcement.
- `file_outline` returns structured entries for `.json`, `.jsonc`, `.yaml`, `.yml`, `.py`, `.go`, and `.rs`.

**Verification Commands**:
```bash
node --test tests/local-folder/
npm run check:invariants
```

---

### - [ ] Phase 5: Test Suite Hardening, Flakiness Fixes & Coverage Gaps

**Goal**: Close the 33.33% branch coverage gaps in `archive-tools.js` and `snapshot-tools.js`, fix false-advertising security tests and timing flakes, migrate raw `mkdtemp()` calls to `createTempDir(prefix, t)`, and deduplicate/split monolithic suites.

**Files & Exact Changes**:
- `tests/local-folder/snapshot-archive-git.test.js`:
  - Move `await svc.stop()` into `finally` / `t.after(() => svc.stop())` (`:80, 158`).
  - Add tests for `archive_list`, `archive_extract` Secret Guard/zip-slip rejections, `tar.gz` create/extract, read-only rejections, and `snapshot_get`/`snapshot_revert` missing-ID, non-existent file, symlink-swap, `movedFromAbs` Secret Guard, and read-only guard paths.
  - Assert `app.txt` is actually unstaged between `git_unstage` (`:124`) and re-stage (`:125`), and add `git_*` `mount.readOnly` + `git_diff_apply` malicious-patch tests.
- `tests/local-folder/fs-tools-security.test.js`:
  - `:10-44`: Actually test a `readOnly: true` mount in `move_file` and tighten `assert.ok(moved)` (`:39`) to `assert.equal(moved.ok, true)`.
  - `:46-82`: Add missing `edit_file` scope-rejection assertion and assert/remove unused `sub/bin.dat` fixture (`:50`).
- `tests/local-folder/local-folder.test.js` (`:1486, 1528`) & `tests/local-folder/sdk-conformance.test.js` (`:394, 426`):
  - Replace wall-clock `setTimeout` TTL races (`ttlMs: 5/25` + `setTimeout(15/40)`) with injectable clock / `t.mock.timers.enable({ apis: ['Date'] })`, and deduplicate the repeated ETag/304 test.
- `tests/local-folder/mount-watcher.test.js` (`:249-289`):
  - Remove bare `sleep(100)` warmup where possible and isolate real `@parcel/watcher` rename retries cleanly with deterministic `waitFor()`.
- `tests/local-folder/folder-picker.test.js` (`:6-77`):
  - Add unsupported-platform (`'freebsd'`) and non-cancel error/empty-stdout tests on `win32`/`darwin`.
- `tests/local-folder/pdf-tools.test.js` (`:223, 421-461`) & `tests/local-folder/data-tools.test.js`:
  - Move unique `truncated: true` assertion (`pdf-tools.test.js:460`) into `data-tools.test.js` and remove duplicated `data-tools` tests from `pdf-tools.test.js`. Add `pdf_split` and DuckDB fast-path/fallback tests.
- `tests/local-folder/semantic-index.test.js`:
  - Add tests for remote `allowedMounts` scoping, `O_NOFOLLOW`, oversized cache load rejection, gzipped persistence round-trip, and awaited `stop()` flush.
- **Cleanup across all 10 test files**:
  - Migrate raw `mkdtemp`/`mkdtempSync` calls to `createTempDir(prefix, t)` from `tests/helpers/test-utils.js`.
  - Split monolithic `tests/local-folder/local-folder.test.js` (1,620 lines) by module (`mount-manager`, `secret-guard`, `resources`, `web-tools`, `fs-tools`, `snapshot-store`, `dashboard-view`) and rename `... branch coverage` suites after the behaviour under test.

**Acceptance Criteria**:
- Zero `setTimeout` TTL races and zero raw `mkdtemp`/`mkdtempSync` calls in `tests/local-folder/*.test.js`.
- `src/local-folder/**` aggregate coverage reaches `>= 92% L / >= 80% B / >= 86% F`, with `archive-tools.js` and `snapshot-tools.js` each `>= 75%` branch coverage.

**Verification Commands**:
```bash
node --test --experimental-test-coverage --test-coverage-include='src/local-folder/**' tests/local-folder/*.test.js
```

---

### - [ ] Phase 6: Documentation, Live-Browser Visual/a11y Audit & Full Verification Sweep

**Goal**: Verify live rendered UI/a11y at 375 px, 768 px, and 1280 px+, sync docs/specs with new tools and security boundaries, and confirm full repo CI parity.

**Files & Checks**:
- **Live-Browser Visual & WCAG 2.2 AA Verification** (Playwright + `axe-core` against running `/folder` dashboard and Local Folder MCP App panel at `375×812`, `768×1024`, and `1280×720`):
  - Confirm wrapping/alignment of `.row-form` add bars and `.title-wrap` at 375 px / 768 px with zero horizontal overflow.
  - Confirm computed contrast on disabled states, placeholder text, focus outlines, and sticky `.topbar` overlays.
  - Confirm live screen-reader announcements for `#toast`, `#toolset-profile-status-folder`, and `#current-path`, and `.lmcp-diff-close-btn` rendered touch width at 375 px.
- **Documentation & Spec Sync**:
  - Update `docs/` and relevant `spec/` docs for `archive_list`, `pdf_split`, `read_document` Markdown/OCR modes, `file_outline` languages, remote `semantic_search` scoping, and non-recursive `batch_delete`.
- **Full Repo Verification Sweep**:
  - Run linter, Prettier check, build/bundle parity check, invariants check, and full test + coverage suite.

**Acceptance Criteria**:
- Zero `axe-core` critical/serious issues and zero horizontal overflow at `375×812`, `768×1024`, and `1280×720`.
- `npm run check`, `npm run build:check`, `npm run check:invariants`, and `npm test` pass with zero failures and global coverage above `75/75/75`.

**Verification Commands**:
```bash
npm run check
npm run build:check
npm run check:invariants
npm test
```

---

## Rollback & Risk Notes

| Phase | Primary Risk | Mitigation & Rollback |
| --- | --- | --- |
| Phase 1 | Strict `checkSecretGuard` on `archive_extract` / `git_diff_apply` or `mount.readOnly` on `git_*` may reject workflows that previously slipped past gaps. | Clear, actionable error messages naming the blocked path/reason; exempt `git_stash list` and `git_diff_apply checkOnly: true`. Rollback: `git revert` Phase 1 commit cleanly. |
| Phase 2 | Async/worker zip or gzipped semantic index persistence could introduce subtle Windows path/EOL or legacy-cache issues. | Keep plain-JSON read fallback in `_loadPersistedState`; run Windows-safe path normalization and `tar -T -` stdin tests. Rollback: single-commit revert. |
| Phase 3 | Shared `common.scss`, `mcp-app-base.css`, and `service-dashboard-client.js` edits affect sibling service dashboards/panels. | Run `npm run build:check` + `tests/shared/` and visually inspect sibling dashboards alongside `/folder` in Phase 6. Rollback: revert SCSS + compiled CSS + shared JS commit together. |
| Phase 4 | Adding `archive_list` and `pdf_split` slightly increases MCP tool count; DuckDB native binary loading could fail in constrained environments. | Keep DuckDB strictly lazy-loaded with automatic `node:sqlite` fallback; gate new tools properly under toolset profiles. Rollback: unregister new tools / revert Phase 4 commit. |
| Phase 5 | Splitting `local-folder.test.js` could break hardcoded script/CI paths if any exist. | Grep `package.json` and `.github/workflows/` for `local-folder.test.js` before splitting; keep all files under `tests/local-folder/*.test.js`. |
| Phase 6 | Live-browser Playwright/axe audit requires a local Chromium binary and loopback server. | Run via existing local Playwright binary; document any environment-specific skips clearly. |
