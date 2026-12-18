# Local Folder Synthetic Batch Tools & `create_preset`

## Goal Description
Reduce MCP round trips and token overhead in `local-folder` by adding 7 synthetic batch/composite tools and a gated `create_preset` tool:

| Tool | Category | Scope | Purpose |
| :--- | :--- | :--- | :--- |
| `batch_search` | `read` | `folder:read` | Run up to 20 `text`/`regex`/`glob` queries concurrently with a shared byte budget. |
| `read_slices` | `read` | `folder:read` | Fetch AST outlines (`outlines[]`), disjoint line ranges (`slices[]` / `lineRanges[]`), and named symbols (`symbols[]`) in one call. |
| `batch_stat` | `read` | `folder:read` | Stat up to 50 paths in one call (existence, type, size, mtime, secret-guard status). |
| `list_directories` | `read` | `folder:read` | List up to 20 directories in one call with shared entry cap. |
| `git_inspect` | `git` | `folder:git` | Return combined `status`, `diff` (stat/scoped), `log`, and `branches` in one call. |
| `batch_file_ops` | `write` | `folder:write` | Sequential `mkdir`/`move`/`delete` (up to 50 ops) with per-op Undo snapshots and `continueOnError`. |
| `run_checks` | `preset` / `shell` | `folder:write` or `folder:shell` | Concurrent execution (default `concurrency: 4`) of `presetId` entries and/or raw commands with compact pass/fail output. |
| `create_preset` | `preset` | `folder:write` or `folder:shell` | Create & persist a command preset: suggested presets allowed without shell; arbitrary commands gated by `shellEnabled` + `folder:shell`. |

## User Review Required
> [!IMPORTANT]
> **Security & Gating Decisions (Confirmed in `/grill-me`)**:
> 1. **`create_preset` Tiered Gating**: Blocked in Read-Only mode (`sec.readOnly` / `mount.readOnly`). Presets matching `suggestPresetsForMount(absPath)` (e.g. `package.json` scripts, `cargo test`, `pytest`, `make test`) are allowed with `folder:write` even when `shellEnabled` is `false`. Arbitrary `{ name, command, args, mount }` presets require `sec.shellEnabled === true` AND `folder:shell` scope.
> 2. **`run_checks` Dual Gating**: `presetId` items are allowed whenever presets exist (even with `shellEnabled: false`, requiring `folder:write` or `folder:shell`); raw `{ command, args }` items require `sec.shellEnabled === true` AND `folder:shell` scope.
> 3. **`batch_file_ops` Failure Mode**: Executes sequentially with per-op Undo snapshots (`SnapshotStore`), stopping on first error unless `continueOnError: true` (matching `batch_edit`).

## Proposed Changes

### 1. Batch Read & Filesystem Tools (`fs-tools.js` & `batch-tools.js`)
#### [MODIFY] [fs-tools.js](file:///c:/Projects/local-mcp/src/local-folder/tools/fs-tools.js)
- Extract reusable single-item helpers from `get_file_info`, `list_directory`, `file_outline`, `read_symbol`, `find_files`, `search_files`, `create_directory`, `move_file`, and `delete_file` (or invoke their handlers directly with a shared byte-budget accumulator).
- Keep all existing single-item tools intact.

#### [MODIFY] [batch-tools.js](file:///c:/Projects/local-mcp/src/local-folder/tools/batch-tools.js)
Add the following tools to `createBatchTools(options)`:
1. **`batch_search`** (`category: 'read'`, `requiredScope: 'folder:read'`):
   - Input: `{ mount?, queries: Array<{ type: 'text' | 'regex' | 'glob', pattern, mount?, path?, glob?, maxResults?, caseSensitive?, contextLines? }>, maxChars? }` (1–20 queries, default `maxChars: 8500`, hard cap `32768`).
   - Runs queries with bounded concurrency (`4`) reusing `find_files` / `search_files` logic (including `secretGuard` and `IGNORED_DIRS`), truncating gracefully when the shared byte budget is reached.
2. **`read_slices`** (`category: 'read'`, `requiredScope: 'folder:read'`):
   - Input: `{ mount?, outlines?: string[], slices?: Array<{ mount?, path, ranges: Array<[number, number]> }>, lineRanges?: string[], symbols?: Array<{ mount?, path, symbol }>, maxBytes? }`.
   - Parses `lineRanges` strings (`"path:start-end,s2-e2"`), enforces `secretGuard`, `MAX_SAFE_READ_BYTES`, NUL-byte binary check, and a shared `maxBytes` budget (default `READ_FILES_TOTAL_BUDGET`).
3. **`batch_stat`** (`category: 'read'`, `requiredScope: 'folder:read'`):
   - Input: `{ mount?, paths: string[] }` (1–50 paths).
   - Returns `{ entries: Array<{ mount?, path, exists, type?, size?, mtimeMs?, secretBlocked?, error? }> }`.
4. **`list_directories`** (`category: 'read'`, `requiredScope: 'folder:read'`):
   - Input: `{ mount?, paths: string[], maxEntriesPerDir?: number }` (1–20 directories).
   - Returns `{ directories: Array<{ mount?, path, entries?, truncated?, error? }> }`.
5. **`batch_file_ops`** (`category: 'write'`, `requiredScope: 'folder:write'`):
   - Input: `{ continueOnError?: boolean, ops: Array<{ op: 'mkdir' | 'move' | 'delete', mount?, path, destination?, recursive? }> }` (1–50 ops).
   - Checks `sec.readOnly`, delegates sequentially to `create_directory` / `move_file` / `delete_file` handlers (preserving `secretGuard`, mount read-only checks, and per-op Undo snapshots), and stops on first error unless `continueOnError: true`.

---

### 2. Git Composite Tool (`git-tools.js`)
#### [MODIFY] [git-tools.js](file:///c:/Projects/local-mcp/src/local-folder/tools/git-tools.js)
- Add **`git_inspect`** (`category: 'git'`, `requiredScope: 'folder:git'`, `readOnlyHint: true`):
  - Input: `{ mount: string, ref?: string, statOnly?: boolean, paths?: string[], logLimit?: number, includeBranches?: boolean }`.
  - Runs `git_status`, `git_diff` (defaulting to `--stat` or bounded diff), `git_log` (default `limit: 5`), and optional `git_branches` concurrently via `Promise.all` inside the resolved mount, returning `{ mount, status, diff, log, branches? }`.

---

### 3. Presets & Concurrent Checks (`preset-shell-tools.js`, `service.js`, `orchestrator.js`)
#### [MODIFY] [preset-shell-tools.js](file:///c:/Projects/local-mcp/src/local-folder/tools/preset-shell-tools.js)
1. **`create_preset`** (`category: 'preset'`, `requiredScope: 'folder:write'`):
   - Input: `{ mount: string, name?: string, command?: string, args?: string[], fromSuggested?: string, restrictToMount?: boolean }`.
   - Security checks:
     - Reject if `sec.readOnly` or `mount.readOnly`.
     - If `fromSuggested` is provided: call `suggestPresetsForMount(absPath)` and find matching suggested preset by `name`. Allowed with `folder:write` even when `sec.shellEnabled === false`.
     - Otherwise (arbitrary `command`/`args`): require `sec.shellEnabled === true` AND `ctx.scopes?.includes('folder:shell')` (throw clear authorization error otherwise).
   - Validates non-empty unique `name` (case-insensitive) and `command`, generates `id: 'preset_' + crypto.randomBytes(4).toString('hex')`, persists via `options.addPreset(preset)`, and returns `{ ok: true, preset, suggested: Boolean(fromSuggested) }`.
2. **`run_checks`** (`category: 'preset'`, `requiredScope: 'folder:write'`):
   - Input: `{ mount?: string, checks: Array<{ name?: string, presetId?: string, mount?: string, command?: string, args?: string[] }>, concurrency?: number, timeoutMs?: number, outputMode?: 'compact' | 'full' }` (1–12 checks, `concurrency` clamped `1..8`, default `4`).
   - Security checks:
     - Reject if `sec.readOnly`.
     - Each `presetId` item resolves against `options.getPresets()` and checks `mount.readOnly` and `preset.mount`.
     - Any raw `command`/`args` item requires `sec.shellEnabled === true` AND `ctx.scopes?.includes('folder:shell')` (validated upfront before spawning).
   - Runs checks with bounded concurrency using `spawnWithTreeTimeout` + `buildScrubbedEnv()`, returning `{ ok, passed, failed, results: Array<{ name, ok, exitCode, durationMs, summary, stdout?, stderr? }> }`.

#### [MODIFY] [service.js](file:///c:/Projects/local-mcp/src/local-folder/service.js) & [orchestrator.js](file:///c:/Projects/local-mcp/src/shared/orchestrator.js)
- Pass `addPreset` callback into `LocalFolderService` from `orchestrator.js` (reusing the same normalization/settings-store persistence as `updateFolderPresets`, plus broadcasting updated dashboard state).
- Update `_isToolVisible` and `callTool` in `service.js`:
  - `run_checks` is visible if `this.presets.length > 0 || this.shellEnabled` (and not read-only).
  - `create_preset` is visible when not read-only (since suggested presets work without `shellEnabled`).
- Add `TOOL_OUTPUT_SCHEMAS` entries in [output-schemas.js](file:///c:/Projects/local-mcp/src/local-folder/tools/output-schemas.js) for the new tools.
- Update `spec/architecture.md` with the new tools.

---

## Verification Plan

### Automated Tests
1. Add unit & security tests in `tests/local-folder/` covering:
   - `batch_search`, `read_slices` (outlines + slices + `lineRanges` + symbols + byte budget), `batch_stat`, `list_directories`, `git_inspect`.
   - `batch_file_ops` (sequential ops, Undo snapshot creation, `continueOnError` false vs true, Read-Only & SecretGuard blocks).
   - `create_preset` (suggested preset allowed without `shellEnabled`, arbitrary preset blocked when `shellEnabled: false` or missing `folder:shell`, duplicate name rejection, Read-Only rejection, persistence).
   - `run_checks` (concurrent preset execution, raw command blocked when `shellEnabled: false` or missing `folder:shell`, `compact` vs `full` output).
2. Run targeted tests: `node --test tests/local-folder/*.test.js`
3. Run full CI gate: `npm run format`, `npm run ci` (`npm run lint && npm run format:check && npm run typecheck && npm test`).

### Manual Verification
- Move `spec/implementation-plan-local-folder-batch-tools-and-create-preset.md` to `spec/done/` on completion.
- Verify `create_preset` updates appear in the Local Folder Dashboard UI (`#sec-folder-presets`).
