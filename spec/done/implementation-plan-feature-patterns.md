# Local MCP: Feature & Engineering Pattern Implementation Plan

> **Status:** Phases 1–4 implemented (`v4.0.0`); pending final CI verification & archival to `spec/done/`.

This document outlines a phased technical implementation plan to introduce six new capabilities and six engineering patterns into **Local MCP** (`samliew/local-mcp`), grounded in the repository's actual module layout, tooling, and security invariants.

All implementations strictly adhere to Local MCP's core stack and security posture:

- **Runtime:** Pure ES6+ ESM JavaScript (`// @ts-check` + JSDoc), Node `22+` (`>=22.13.0`), npm, built-in `node:sqlite`.
- **Security:** Fail-closed OAuth 2.1 (`lmcp_at_`/`lmcp_rt_`/`lmcp_code_`) & Master Keyring scoped keys (43-char base64url secrets), Read-Only Mode, `ApprovalQueue` + time-boxed grants (`requireApprovalAndRevalidate()`), global Kill Switch (`503`), path-blocking Secret Guard + credential/token text redaction, and `MountManager` path/symlink containment.
- **UI:** Loopback dashboard (`127.0.0.1:8933`) and self-contained `ui://` Antigravity panels built via `scripts/build-assets.mjs` (zero React/Vite build steps; no `.innerHTML` in MCP App scripts).

> **Breaking API Change (`v4.0.0` Major Semver Bump):** Phase 1.4 performs a clean-break global `snake_case` migration of all ~143 existing `camelCase` top-level MCP tool input properties across every service with zero legacy aliases. Because current `package.json` is `3.4.0`, shipping this migration requires a major semver bump (`4.0.0`) with matching release notes and `server.json` updates.

---

## Design Decisions Locked In

1. **Repository-grounded paths & breaking change policy:** All paths target real modules under `src/shared/`, `src/local-folder/`, `src/local-automation/`, `src/local-agents/`, `scripts/`, and `tests/`. Global `snake_case` tool-argument migration is a clean break (`v4.0.0`), including bidirectional translation of upstream `@playwright/mcp` `camelCase` inputs in `src/local-browser/mcp-transform.js` so 100% of exposed tools are `snake_case`, plus a `local-mcp doctor` detector for legacy user workflows.
2. **Phase 1.1 (`doc-budget` compliance):** Put **Core Invariants** and **Shared Glossary** in `spec/architecture.md` (currently 6,785 / 12,288 B; also fix stale `oauth-clients.json` → `oauth.json` doc reference) with a 1-line link in `AGENTS.md` (currently 4,881 / 5,120 B — 239 B headroom), preserving the 5,120 B cap and anti-bloat rule. Archive older entries in `spec/context.md` (currently 11,800 / 12,288 B) before logging Phase 1–4 progress.
3. **Phase 1.2 (Data dir standardization):** Standardize on existing `LOCAL_MCP_DATA_DIR` (accept `LOCAL_MCP_HOME` as a lower-precedence alias), audit and fix all runtime `~/.local-mcp` leaks across `src/` (~34+ references across shared, automation, browser, db, folder, ssh, download, desktop), and add `scripts/dev-state.mjs` (`dev:seed` / `dev:reset` / `dev:isolated`) using an explicit **file whitelist** (config + SQLite DBs only — never copying `chrome-profile/`, `bin/mdm/`, `meshcentral/`, or `cache/folder-index/`), with SQLite `-wal`/`-shm` handling and full secret scrubbing. Add `.local-mcp-dev/` to `.gitignore`, `eslint.config.mjs`, and `.prettierignore`.
4. **Phase 1.3 (Oxlint scope & CI wiring):** Add `oxlint` as a dev dependency (with Dependency Analysis) using Oxlint's real built-in `correctness`, `perf` (including `oxc/no-accumulating-spread`), and `suspicious` rules; place custom anti-slop rules (such as `no-reflect-get`) in existing ESLint (`eslint.config.mjs`) or `scripts/check-invariants.mjs` rather than non-existent Oxlint rule names. Wire `npm run lint:ox` into `npm run lint` and `scripts/run-static-checks.mjs` (resolving the native binary cleanly on Windows without `shell: true`).
5. **Phase 1.4 (Clean-break `snake_case` & `remediation_hint`):** Migrate all ~143 existing `camelCase` top-level MCP tool input properties to `snake_case` with zero aliases, and translate upstream `@playwright/mcp` `camelCase` input properties bidirectionally in `src/local-browser/mcp-transform.js` so 100% of exposed tools are `snake_case`. Add `scripts/lint-schemas.mjs` (zero exemptions), add a `local-mcp doctor` detector for legacy `camelCase` workflows in `~/.local-mcp/automation/workflows/`, expand `scripts/check-invariants.mjs` and `scripts/context-budget-report.mjs` globs to include `src/local-*/tools/*.js` and `src/local-*/service.js`, and trim `read_document`'s 266-char description to ≤200 chars. Standardize `remediation_hint` across `mcp-service-base.js`, `approval-guard.js`, `unified-mcp.js` (which already emits `TOOL_PROFILE_DENIED`), `gateway-server.js`, and `rest-router.js`, verifying `structuredContent` compatibility on `isError: true` when `outputSchema` is declared.
6. **Phase 1.5 (Replay harness & temp dir hygiene):** Build JSONL replay recorder/replayer under `tests/replay/` with volatile-field normalization. Keep parallel QA temp dirs in `os.tmpdir()` via `createTempDir()` (Windows 8.3-safe realpath; do **not** put QA temp dirs inside `.local-mcp-dev/qa/`). Add `npm run test:replay` to CI.
7. **Phase 2.1 (Ephemeral Git worktrees):** Store worktrees under `<dataDir>/worktrees/<mount_id>/<session_id>/` with an explicit scoped exception in `validateMountPathSafety` and `isInsideLocalMcpDataDir`. Use collision-free alias `wt-<mount>-<session>`, exclude from `_persistFolderSettings()`, `mountWatcher`, and `semanticIndex`, auto-prune orphaned worktrees on daemon startup (TTL/age or dead-session check) + `git worktree prune` (plus manual prune option), and harden Windows `MAX_PATH`/file locks, `.git` file indirection, and `SAFE_BRANCH_NAME_RE`.
8. **Phase 2.2 (Workspace instructions & opt-in skills):** Extend `project_summary` (`src/local-folder/tools/fs-tools.js`) to surface `AGENTS.md`/`CLAUDE.md` with byte caps and secret redaction via `redactInlineCredentials` + `keyring.redact()` (trusting operator-mounted repos as workspace context; no `wrapUntrustedContent` wrapping). Add opt-in `skill_paths: string[]` to `FolderMountSetting`, strictly confined inside the mount root.
9. **Phase 2.3 (SQLite review checkpoints & `ui://` panel):** Add `review_checkpoints` inside existing `folder-snapshots.db` (`src/local-folder/snapshot-store.js`), store pinned checkpoint snapshots in **SQLite only** under a separate quota/TTL (e.g., 50 pending checkpoints / 50 MB, outside the 100-entry / 20 MB in-memory ring buffer) and preserve pinned rows across `quickRestart()`/`fullRestart()`, record snapshots on `git_diff_apply`, revert newest-first, enforce `sec.readOnly` + `mount.readOnly` + `checkSecretGuard`, and drive panel **Accept**/**Revert** via `folder_app_*` `callServerTool` (localhost-only for Revert; document this intentional exception alongside `local-browser` in `spec/architecture.md`; rebuild `panel.html`).
10. **Phase 3.1 (Unified `KeyringEntry.toolProfile`):** Build on existing `KeyringEntry.toolProfile` (commit `00606` already added `'readonly'`, `'browser-readonly'`, `'automation'`, and fixed `'full'`/`'all'`); preserve `'browser-readonly'` and `'automation'`, fix stale `list_dir` → `list_directory` and `fetch_web_page` → `fetch_url`, tighten `minimal_coding` and `codex_compat` from their current broad service-level stubs to curated low-token tool subsets, and add session-aware `auto` + custom config profiles. Upgrade `apply_patch` to auto-detect single-file unified diff and Codex multi-file `*** Begin Patch` (migrating to `requireApprovalAndRevalidate()` and enforcing `MountManager` + `checkSecretGuard` on every target path). Bind `auto` per MCP session (`Mcp-Session-Id`) using `clientInfo.name`, include resolved surface in `_toolsCache`, enforce `_sessionEnabledTools` in `dynamicTools` `tools/call`, and wire UI into `#sec-keyring` inline `<tfoot>` row + edit dialog + `/api/keyring/{add,update}`.
11. **Phase 3.2 (`init --yes` safe defaults & flags):** Default non-interactive `init --yes` to `local-only` (Tailscale only when `--tunnel` is passed), add `ssh` to `init-wizard.js`, wire `--services`, `--mounts` (merge/append; replace only with `--reset`), `--port` (maps to `proxyPort`), `--read-only`, `--tool-profile` (canonical flag mapping to `toolProfile`, with `--surface` as alias), `--json` (pure JSON on `stdout`, suppressing/routing `@clack/prompts` noise to `stderr`), and add a copyable agent-setup prompt block to `README.md`.
12. **Phase 4.1 (`src/local-agents/` 10th service):** Add full in-process service `src/local-agents/` (`id: 'agents'`, disabled by default) reusing `subprocess-runner.js`, `processRegistry`, `killProcessTree` (Windows shim-safe, no `shell: true`), shared `AuditStore` (`agent_runs` in `audit.db`, including `clear()`/retention/`dev:seed` scrubbing), and `buildMinimalSubprocessEnv` (+ optional per-adapter env allowlist). Load `<dataDir>/agent-profiles/*.md` + opt-in per-mount `.local-mcp/agent-profiles/*.md` (default off). Ship 2 verified MVP adapters (`claude-code.js`, `codex.js`) behind a clean interface. Redact `agent_logs` via `redactInlineCredentials` + `redactToken`. Upgrade Kill Switch (`503` `onPauseChange`) to immediately terminate active subagents and cancel in-flight DAG runs (`workflowRunner.cancelAll()`), updating dashboard warning/tooltip copy. Explicitly block `agent_run` on non-interactive triggers (`cron`/`webhook`/`event`) even when `allowUnattendedWrite: true` (since `workflow-runner.js` auto-mints a grant token for unattended runs).
13. **Phase 4.2 (DAG reuse):** Reuse standard `{ service: 'agents', tool: 'agent_run' | 'agent_wait' }` workflow steps via `Orchestrator`-injected `dispatchTool` (no `nodes.js`; preserves `no-cross-service-import`). Scope the 15-minute step-timeout cap specifically to `agents` (`agent_wait`) steps (keeping other services bounded at `120s`) and raise `MAX_WORKFLOW_TIMEOUT_MS` to 15–30 minutes without building custom DAG resumability yet.

---

## Phased Delivery Roadmap

| Phase       | Focus Area                            | Deliverables                                                                                                      |
| :---------- | :------------------------------------ | :---------------------------------------------------------------------------------------------------------------- |
| **Phase 1** | **Engineering Patterns & QA**         | `spec/architecture.md` invariants & glossary, `dev:seed`/`dev:reset`, Oxlint pass, `snake_case` migration + schema linter, JSONL replay harness |
| **Phase 2** | **Local Folder Enhancements**         | Ephemeral Git worktrees, workspace instruction & opt-in skill discovery, `folder-snapshots.db` checkpoints + `ui://` panel tab |
| **Phase 3** | **Gateway & Onboarding Upgrades**     | Unified `toolProfile` presets + session-aware `auto`, Codex multi-file `apply_patch`, safe `init --yes --json` & README prompt |
| **Phase 4** | **Local Agents & Automation DAG**     | Opt-in `src/local-agents/` service (`claude-code` & `codex` MVP adapters), upgraded Kill Switch, DAG fan-out/fan-in steps |

---

## Phase 1: Engineering Patterns & QA Guardrails

Establish the architectural rules, isolated dev state, linting, schema hygiene, and replay harnesses first so all subsequent feature work lands on a verified foundation.

### 1.1 Core Architectural Invariants & Shared Glossary

- **Target Files:** `spec/architecture.md`, `AGENTS.md`, `spec/context.md`
- **Implementation Steps:**
  1. Add a **Core Invariants** section to `spec/architecture.md` (currently `6,785 / 12,288 B`; also fix stale `oauth-clients.json` → `oauth.json` doc reference while keeping `AGENTS.md` under its `5,120 B` `doc-budget` cap):
     - _Host is the orchestrator:_ Expose explicit capabilities and inspectable state rather than hiding decisions inside opaque loops.
     - _Tooling owns mechanics:_ Keep internal plumbing and low-value flags out of MCP tool schemas when the server can handle them deterministically.
     - _Adapters stay at the edges:_ Isolate external CLI, host, or provider quirks inside dedicated adapter modules so they never reshape the core domain model.
     - _Strict verification discipline:_ Never treat a zero exit code as proof that a UI opened, a host refreshed, or a user-visible flow succeeded; explicitly state when only a narrower proxy was verified.
  2. Add a **Shared Glossary** to `spec/architecture.md` defining canonical terms across all services (`mount`, `worktree`, `checkpoint`, `toolProfile` / `surface`, `toolsetProfile`, `grant`, `task_agent`, `subagent_run`).
  3. Add a single 1-line pointer in `AGENTS.md`'s On-Demand Context Index referencing the new sections in `spec/architecture.md` (trimming equivalent bytes elsewhere in `AGENTS.md` per the anti-bloat rule).
  4. Archive older entries from `spec/context.md` (currently `11,800 / 12,288 B`) into `spec/archive/` so Phase 1–4 session updates stay well under the 12 KB cap.
- **Verification:** `npm run check:invariants` passes `doc-budget` (`AGENTS.md <= 5,120 B`, `spec/architecture.md <= 12,288 B`, `spec/context.md <= 12,288 B`); PR review checklist references the invariants; terms match tool descriptions and dashboard labels.

### 1.2 Isolated Local QA State (`dev:seed` / `dev:reset` / `dev:isolated`)

- **Target Files:** `package.json`, `scripts/dev-state.mjs`, `.gitignore`, `eslint.config.mjs`, `.prettierignore`, `src/shared/config.js`, `src/shared/runtime-info.js`, plus all runtime `~/.local-mcp` call sites across `src/` (~34+ references including `src/shared/{elevated-helper,optional-runtime,elevation,elevated-worker,cloudflare-manager,keyring-store,llm-secrets-store,orchestrator-updates,path-safety,service-self-repair,settings-store}.js`, `src/local-automation/{scheduler,service,webhook-trigger,workflow-store}.js`, `src/local-browser/{browser-proxy,playwright-manager,mcp-transform,browser-agent,egress-proxy,profile-manager,recipe-store}.js`, `src/local-db/drivers/duckdb-driver.js`, `src/local-folder/{semantic-index,tools/snapshot-tools}.js`, `src/local-ssh/tools.js`, `src/local-download/{mdm-installer,mdm-manager}.js`, `src/local-desktop/tools.js`)
- **Implementation Steps:**
  1. Add `.local-mcp-dev/` to `.gitignore`, `eslint.config.mjs` (`ignores`), and `.prettierignore`.
  2. Keep `LOCAL_MCP_DATA_DIR` as the canonical env override in `resolveDataDir()` (`src/shared/config.js`), adding `LOCAL_MCP_HOME` as a lower-precedence alias (`--data-dir` > `LOCAL_MCP_DATA_DIR` / `LBM_DATA_DIR` > `LOCAL_MCP_HOME` > `<installRoot>/data` > `~/.local-mcp`).
  3. Audit and route all runtime `~/.local-mcp` path builders (and direct `LOCAL_MCP_DATA_DIR` reads in `src/local-ssh/tools.js` and `src/local-download/mdm-installer.js`) through the resolved `dataDir` (avoiding module-import-time pinning where `runtime-info.js`'s `DEFAULT_DATA_DIR` would ignore runtime overrides).
  4. Create `scripts/dev-state.mjs` (`// @ts-check`) with two subcommands:
     - `npm run dev:seed`: Copies an **explicit whitelist** of config and SQLite databases (`config.json`, `keys.json`, `oauth.json`, `recipes.json`, `audit.db`, `folder-snapshots.db`, `automation/workflows/`) from `~/.local-mcp/` into `.local-mcp-dev/` — **never** copying `chrome-profile/`, `bin/mdm/`, `meshcentral/`, or `cache/folder-index/`. Handles SQLite `-wal`/`-shm` sidecars cleanly (checkpoint/backup via `node:sqlite` or safe consistent copy) and scrubs sensitive state:
       - Replaces `keys.json` entries with deterministic dev secrets.
       - Strips live clients, tokens, and secrets from `oauth.json`.
       - Clears all reversible secret families enumerated in `src/shared/backup-manager.js` (LLM/agent, DB, connector, SSH, webhook).
     - `npm run dev:reset`: Safely wipes `.local-mcp-dev/` and re-runs seeding when `--reseed` is passed.
  5. Add `npm run dev:isolated` script launching Local MCP with `LOCAL_MCP_DATA_DIR=.local-mcp-dev` (cross-platform via Node wrapper/env).
- **Verification:** Running `npm run dev:seed`, mutating a config/DB table inside `.local-mcp-dev/`, running `npm run dev:isolated`, and running `npm run dev:reset` leaves `~/.local-mcp/` untouched (verified via file mtimes/checksums) and passes `npm run lint` / `npm run format:check`.

### 1.3 Anti-Slop Oxlint Pass

- **Target Files:** `package.json`, `.oxlintrc.json`, `eslint.config.mjs`, `scripts/check-invariants.mjs`, `scripts/run-static-checks.mjs`
- **Implementation Steps:**
  1. Add `oxlint` as a dev dependency (documenting a brief Dependency Analysis per repo guidelines).
  2. Configure `.oxlintrc.json` for pure ES6+ ESM JS (`// @ts-check`), ignoring `.local-mcp-dev/`, `node_modules/`, `coverage/`, `dist/`, `src/shared/dist/`, `src/shared/css/dist/`, `src/shared/client/`, and generated `src/**/mcp-app/*.html`. Enable Oxlint's **real built-in** `correctness`, `perf` (including `oxc/no-accumulating-spread`), and `suspicious` rules — do **not** reference non-existent Oxlint rule names (`no-reflect-get`, `no-reduce-accumulator-copy`, `no-runtime-typeof`).
  3. Enforce custom anti-slop rules not built into Oxlint (such as banning `Reflect.get` / `no-reflect-get`) in existing `eslint.config.mjs` (via `no-restricted-syntax` / `no-restricted-properties`) or `scripts/check-invariants.mjs`.
  4. Add `"lint:ox": "oxlint"` to `package.json`, chain it into `npm run lint`, and add it as a parallel gate in `scripts/run-static-checks.mjs` (resolving the native `oxlint` binary/wrapper cleanly on Windows without `shell: true`).
- **Verification:** `npm run lint:ox` and `npm run lint` pass cleanly on existing `src/` and catch intentional violations (`oxc/no-accumulating-spread`, `Reflect.get`) in unit tests; CI `static-checks` job runs and reports the Oxlint gate on both Ubuntu and Windows.

### 1.4 Clean-Break `snake_case` Migration, Schema Hygiene Linter & Compact Error Hints

- **Target Files:** `scripts/lint-schemas.mjs`, `scripts/check-invariants.mjs`, `scripts/context-budget-report.mjs`, `package.json`, `src/shared/mcp-service-base.js`, `src/shared/approval-guard.js`, `src/shared/unified-mcp.js`, `src/shared/gateway-server.js`, `src/shared/rest-router.js`, `src/shared/doctor.js`, `src/local-browser/mcp-transform.js`, `src/local-folder/tools/doc-tools.js`, plus all service tool definitions/handlers/callers/panels/tests/docs containing `camelCase` input properties
- **Implementation Steps:**
  1. **Global clean-break `snake_case` migration (`v4.0.0`):** Rename all ~143 existing `camelCase` top-level MCP tool input properties across all services (e.g., `connectionId` → `connection_id`, `maxSteps` → `max_steps`, `maxRows` → `max_rows`, `pathPrefix` → `path_prefix`, `dryRun` → `dry_run`, `readOnlyMode` → `read_only_mode`, `approvalTimeoutMs` → `approval_timeout_ms`, `timeoutMs` → `timeout_ms`, `stripAnsi` → `strip_ansi`, `sessionId` → `session_id`, `waitMs` → `wait_ms`, etc.) with **zero legacy aliases**. Update in lockstep:
     - `inputSchema`, `zodSchema`, `outputSchema`, and tool handlers
     - **Upstream `@playwright/mcp` pass-through schemas:** Translate upstream `camelCase` input properties bidirectionally in `src/local-browser/mcp-transform.js` (rewriting `tools/list` schemas to `snake_case` and mapping `tools/call` arguments back to upstream `camelCase` before forwarding to Playwright MCP) so 100% of exposed MCP tools are `snake_case`.
     - Internal callers (`local-automation` workflow fixtures/steps, `task-agent`, `unified-mcp.js` operator tools)
     - MCP App panels (`src/*/mcp-app/*.js`, rebuilt via `npm run build`) and dashboard playground/docs (`src/shared/api-docs-catalog.js`)
     - All unit/integration tests and documentation
  2. **Legacy workflow migration detector (`local-mcp doctor`):** Add a diagnostic check in `doctor` scanning `~/.local-mcp/automation/workflows/` for persisted YAML/JSON workflows referencing legacy `camelCase` tool input arguments and reporting actionable migration guidance.
  3. **Schema linter (`scripts/lint-schemas.mjs`, `// @ts-check`):** Introspect every registered MCP tool across all services (including transformed `browser_*` schemas, filtering out non-tool server metadata names such as `'local-mcp'` in `unified-mcp.js`) with **zero exemptions** and fail CI if:
     - Any tool name or top-level input property is not `snake_case`.
     - Any tool description is missing or exceeds `MAX_TOOL_DESC_CHARS` (`200` chars).
     - Duplicate or overlapping tool names exist.
  4. **Fix existing glob blind spots:** Update `toolDefFiles` in `scripts/check-invariants.mjs` and `scripts/context-budget-report.mjs` to include `src/local-*/tools/*.js` **and** `src/local-*/service.js` (catching `*_open_panel` tools as well as `src/local-folder/tools/*.js`), and tighten `read_document`'s description in `src/local-folder/tools/doc-tools.js` from 266 chars to ≤200 chars.
  5. **Standardize `remediation_hint`:** Add compact, actionable `remediation_hint` output for policy, Read-Only Mode, `ApprovalQueue`, tool-profile denial (already emitted for `TOOL_PROFILE_DENIED` in `unified-mcp.js`), and Kill Switch (`503`) responses across `mcp-service-base.js`, `approval-guard.js`, `unified-mcp.js`, `gateway-server.js`, and `rest-router.js`:
     - MCP `tools/call` responses: return MCP-compliant `{ isError: true, content: [{ type: 'text', text: '<message>\nHint: <remediation_hint>' }], structuredContent: { error: '<message>', code: '<policy_code>', remediation_hint: '<hint>' } }` (verifying `@modelcontextprotocol/sdk` compatibility when a tool declares `outputSchema`, and replacing fragile substring matching in `mcp-service-base.js` `blocked` classification with explicit error codes/classes where practical).
     - REST (`rest-router.js`) and HTTP `503` kill-switch (`gateway-server.js`): include `remediation_hint` in the JSON error payload.
  6. Wire `npm run lint:schemas` into `scripts/run-static-checks.mjs` and `package.json`.
- **Verification:** `npm run lint:schemas` and `npm run check:invariants` pass across 100% of registered tools (0 `camelCase` props including transformed Playwright tools, 0 duplicate names, all descriptions ≤200 chars); `doctor` flags sample legacy `camelCase` workflows; policy/Read-Only/ApprovalQueue tests assert both `structuredContent.remediation_hint` and `content[0].text`.

### 1.5 Deterministic Replay QA Harness & Parallel QA Isolation

- **Target Files:** `tests/replay/recorder.js`, `tests/replay/replayer.js`, `tests/replay/fixtures/*.jsonl`, `tests/replay/replay.test.js`, `package.json`, `.github/workflows/ci.yml`
- **Implementation Steps:**
  1. Implement lightweight JSONL transport recorder/replayer (`// @ts-check`) for MCP JSON-RPC sessions and `*_run_task` Task Agents (reusing mock `llmRouter.completeWithFallback` patterns from `tests/shared/task-agent-runner.test.js`).
  2. Normalize volatile fields during matching (strip `clientInfo.version`, timestamps, and ephemeral request IDs) so recordings remain stable across client updates.
  3. Keep parallel QA temp directory isolation in `os.tmpdir()` via `createTempDir()` from `tests/helpers/test-utils.js` (Windows 8.3-safe `realpath`, enforced by `no-raw-mkdtemp`) — do **not** place QA temp dirs inside `.local-mcp-dev/qa/`. Use `getFreePort()` / `getDistinctFreePorts()` so concurrent runners never collide on SQLite locks or ports.
  4. Add `"test:replay": "node --test --test-timeout=90000 tests/replay/*.test.js"` to `package.json` and run it in CI (noting `scripts/run-tests.mjs` also auto-discovers `tests/replay/*.test.js` during `npm test` / `test:coverage:ci`).
- **Verification:** Multi-step MCP handshake and Task Agent replay flows pass deterministically in CI at zero LLM token cost, with no repo-tree temp artifacts.

---

## Phase 2: Local Folder Enhancements

Upgrade **Local Folder** (`src/local-folder/`) with isolated ephemeral Git worktrees, workspace instruction/opt-in skill discovery, and grouped SQLite review checkpoints surfaced in the `ui://` panel.

### 2.1 Ephemeral Isolated Git Worktree Mode (`git_worktree_*`)

- **Target Files:** `src/local-folder/worktrees.js`, `src/local-folder/tools/worktree-tools.js` (or `src/local-folder/tools/git-tools.js`), `src/local-folder/mount-manager.js`, `src/local-folder/service.js`, `src/local-folder/tools/output-schemas.js`, `src/shared/path-safety.js`, `src/local-folder/tools/snapshot-tools.js`, `src/shared/orchestrator.js`
- **Implementation Steps:**
  1. Store managed ephemeral worktrees under `<dataDir>/worktrees/<mount_id>/<session_id>/` (derived from resolved `dataDir`, never hardcoded `os.homedir()`).
  2. Carve an **explicit scoped exception** solely for `<dataDir>/worktrees/<mount_id>/<session_id>/` in both `validateMountPathSafety` (`src/shared/path-safety.js`) and `isInsideLocalMcpDataDir` (`src/local-folder/tools/snapshot-tools.js`, replacing hardcoded `homedir()/.local-mcp`).
  3. Register each worktree in `MountManager` using a collision-free alias `wt-<mount>-<session>` (preventing `path.basename(canonical)` collisions across mounts sharing a `session_id` on case-insensitive Windows).
  4. Mark worktree mounts **ephemeral**: exclude them from `orch._persistFolderSettings()`, `mountWatcher.syncMounts()`, and `semanticIndex` so they never pollute `config.json`, double-watch files, or exhaust index resources.
  5. **Orphan lifecycle & Git/OS safety:**
     - Auto-prune orphaned `<dataDir>/worktrees/` directories on daemon startup (respecting a configurable TTL/age or dead-session check) followed by `git worktree prune`, and expose a manual prune option.
     - Reuse `runGit` (`shell: false`, `windowsHide: true`, `processRegistry`), validate `branch_name` with `SAFE_BRANCH_NAME_RE` (no leading `-`, `..`, `:`), verify existing `local-folder` Git helpers handle `.git` file indirection (`gitdir: ...` file rather than directory), handle Windows `MAX_PATH`/file locks, and apply `assertMountWritable` + `requireApprovalAndRevalidate` from `src/shared/approval-guard.js`.
  6. Expose four explicit `snake_case` tools (all 4 boolean annotations, ≤200-char descriptions):
     - `git_worktree_create({ mount, branch_name, base_ref, session_id })`
     - `git_worktree_list({ mount })`
     - `git_worktree_diff({ worktree_id, base_ref })`
     - `git_worktree_remove({ worktree_id, force, prune })`
  7. Keep the host in control of merging or discarding changes; never auto-merge on removal.
- **Verification:** Integration tests confirm worktree edits never mutate the primary checkout, worktrees do not appear in persisted `config.json`, orphaned worktrees are pruned on startup/manual prune, Secret Guard blocks `.env` reads inside worktrees, `wt-<mount>-<session>` avoids collisions across mounts, and `git_worktree_remove` cleans up disk and `git worktree list`.

### 2.2 Workspace Instruction & Explicit Skill Discovery

- **Target Files:** `src/local-folder/tools/fs-tools.js` (`project_summary`), `src/shared/settings-store.js`, `src/shared/orchestrator.js`, `src/shared/dashboard-routes/service-routes.js`
- **Implementation Steps:**
  1. Extend `project_summary` (`src/local-folder/tools/fs-tools.js`) to detect and return repo-level instruction files (`AGENTS.md`, `CLAUDE.md`) from the mount root with explicit byte caps. Apply secret redaction via `redactInlineCredentials` (`src/shared/audit-log.js`) + `keyring.redact()` (`src/shared/keyring-store.js`) — noting `src/shared/secret-guard.js` is path-blocking only. *(Trust boundary note: operator-mounted repos are treated as trusted workspace context, so repo instructions and opted-in skills are secret-redacted only and intentionally not wrapped in `wrapUntrustedContent`.)*
  2. Add optional `skill_paths: string[]` (default `[]`, disabled unless opted in) to `FolderMountSetting` in `src/shared/settings-store.js`, propagating it through normalization, `orch._persistFolderSettings()`, and `service-routes.js` so updates never strip it.
  3. When configured, validate every entry in `skill_paths` strictly **inside the mount root** via `resolvePath` + `inspectSafeChild` + symlink-escape checks, scan only those explicit paths for `SKILL.md` frontmatter (`name`, `description`), and return structured metadata in `project_summary`.
- **Verification:** Unit tests verify `AGENTS.md`/`CLAUDE.md` are capped and secret-redacted when present, `skill_paths` persists across settings saves, path traversal/symlinks escaping the mount root are rejected, and skill directories are ignored unless opted in.

### 2.3 Persisted Change-Review Checkpoints

- **Target Files:** `src/local-folder/snapshot-store.js`, `src/local-folder/tools/snapshot-tools.js`, `src/local-folder/tools/git-tools.js`, `src/local-folder/service.js`, `src/shared/orchestrator-dashboard-controller.js`, `src/local-folder/mcp-app/template.html`, `src/local-folder/mcp-app/app.js` (rebuilt via `scripts/build-assets.mjs` → `src/local-folder/mcp-app/panel.html`), `spec/architecture.md`
- **Implementation Steps:**
  1. Add a `review_checkpoints` table inside the existing `folder-snapshots.db` managed by `SnapshotStore` (`src/local-folder/snapshot-store.js`, WAL `node:sqlite`) linking per-file Undo snapshots (`checkpoint_id`, `mount`, `worktree_id`, `title`, `created_at`, `status` [`pending`, `accepted`, `reverted`], `files_json`).
  2. **Snapshot retention, quota & restart safety:**
     - Keep pinned checkpoint snapshots in **SQLite only** under a separate quota/TTL (e.g., max `50` pending checkpoints / `50 MB` total) rather than holding them in the in-memory `100`-entry / `20 MB` `SnapshotStore` ring buffer, so pending checkpoints neither starve normal Undo snapshots nor grow RAM unboundedly.
     - Update `SnapshotStore.clear()` and `LocalFolderService.quickRestart()` / `fullRestart()` (`src/local-folder/service.js`) to preserve checkpoint-referenced SQLite rows instead of wiping them.
  3. Record snapshots on `git_diff_apply` (`src/local-folder/tools/git-tools.js`, currently un-snapshotted).
  4. Enforce **newest-first** revert ordering across multi-file/multi-edit checkpoints so repeated edits to the same file pass SHA-256 conflict checks cleanly. Enforce `sec.readOnly`, `mount.readOnly`, and `checkSecretGuard` on revert in both MCP tools and `revertFolderSnapshot` (`src/shared/orchestrator-dashboard-controller.js`).
  5. Expose three `snake_case` tools:
     - `folder_checkpoint_create({ mount, title, snapshot_ids })`
     - `folder_checkpoint_list({ mount, status })`
     - `folder_checkpoint_resolve({ checkpoint_id, action })` (`accept` | `revert`)
  6. Update `folder_open_panel` Zod `tab` enum (`src/local-folder/service.js`), `initTabs` (`app.js`), and `template.html` to render a **Review Checkpoints** tab with grouped file diffs and **Accept** / **Revert** buttons:
     - Drive actions via new `folder_app_*` tools over `callServerTool` (matching existing panel architecture — **not** direct loopback HTTP fetch from sandboxed iframes).
     - Gate **Revert** as localhost-only (and honor Read-Only / ApprovalQueue / Secret Guard), and explicitly document this intentional MCP-layer exception alongside `local-browser`'s rule in `spec/architecture.md`.
     - Build DOM strictly with `el()`/`clearEl()`/`textContent` from `src/shared/mcp-app-shell.js` (`no-innerhtml-in-mcp-app`).
     - Rebuild `src/local-folder/mcp-app/panel.html` with `npm run build`.
- **Verification:** Multi-edit checkpoints survive ring-buffer pressure and restart without starving Undo RAM; **Revert** restores all files newest-first under Read-Only/Secret Guard enforcement; **Accept** marks resolved without modifying files; `npm run build:check` and `no-innerhtml-in-mcp-app` pass.

---

## Phase 3: Gateway & Onboarding Upgrades

Unify per-key tool-surface profiles to cut prompt token overhead for strict MCP hosts, upgrade `apply_patch` for Codex compatibility, and streamline safe non-interactive setup for humans and coding agents.

### 3.1 Unified `KeyringEntry.toolProfile` & Client-Aware `auto` Selection

- **Target Files:** `src/shared/keyring-store.js`, `src/shared/unified-mcp.js`, `src/shared/oauth-server.js`, `src/shared/gateway-server.js`, `src/shared/mcp-service-base.js`, `src/shared/rest-router.js`, `src/shared/shared-dashboard-view.js`, `src/shared/client/shared-dashboard-client.js`, `src/shared/dashboard-routes/api-routes.js`, `src/shared/orchestrator-dashboard-controller.js`, `src/shared/dashboard-server.js`, `src/local-folder/tools/fs-tools.js`
- **Implementation Steps:**
  1. **Unify on `KeyringEntry.toolProfile`** (no separate `tool_surface` field; layered cleanly atop per-service `disabledTools` and `toolsetProfile`):
     - Preserve existing presets already landed in commit `00606` (`'all'`, `'full'`, `'readonly'`, `'browser-readonly'`, `'automation'`, `'code'`, `'web'`, `'ops'`, `'minimal'`, `'custom'`).
     - Fix stale tool names in `src/shared/unified-mcp.js`: `list_dir` → `list_directory` in `CORE_MINIMAL_TOOLS`, and `fetch_web_page` → `fetch_url` in `'web'` profile.
     - Tighten `minimal_coding` and `codex_compat` from their current broad service-level stubs to curated low-token tool subsets, and add custom config-defined profiles.
  2. **Upgrade `apply_patch`** (`src/local-folder/tools/fs-tools.js`) to auto-detect both single-file unified diff and Codex multi-file `*** Begin Patch` / `*** Update File:` format (with `snake_case` inputs across `apply_patch`, `terminal_exec`, and `terminal_write` from Phase 1.4). Migrate `apply_patch`'s approval check from `ctx.requestApproval` to `requireApprovalAndRevalidate()`, and validate every target path in multi-file patches against `MountManager` + `checkSecretGuard`.
  3. **Client-aware `auto` surface & cache isolation:**
     - Capture `params.clientInfo.name` during `initialize` in `src/shared/mcp-service-base.js`, verifying `Mcp-Session-Id` / `rpcCtx.sessionKey` assignment timing so `clientInfo.name` binds to the exact session ID used by subsequent `tools/list` and `tools/call` requests (noting direct `/browser/mcp` bypasses `McpServiceBase`).
     - Bind `auto` per MCP session (`Mcp-Session-Id`), falling back safely to `'all'` when `initialize` is absent (stateless HTTP / `rest-router.js`).
     - Include resolved surface/session in `_toolsCache` keys (`src/shared/unified-mcp.js`) so sessions sharing a key never collide.
     - Fix the `dynamicTools` `tools/call` check in `src/shared/unified-mcp.js` to enforce `_sessionEnabledTools` (blocking direct calls to un-enabled tools).
  4. **Dashboard UI & API:** Add a **Tool Profile** selector (including `'browser-readonly'`, `'automation'`, `'minimal_coding'`, `'codex_compat'`, `'auto'`, etc.) to the existing `#sec-keyring` inline `<tfoot>` row (no add-key modal exists) plus an edit dialog for existing keys. Update `/api/keyring/add` (accepting `toolProfile`, `allowedTools`, `dynamicTools`, `expiresAt`, `rateLimitPerMin`) and add `/api/keyring/update`. Display the active profile in the Keyring table.
- **Verification:** `tools/list` with `minimal_coding` / `codex_compat` returns only the curated preset subset; `'browser-readonly'` and `'automation'` continue passing; excluded `tools/call` returns MCP `isError: true` with `structuredContent.remediation_hint` (audit `statusCode: 403`), REST returns HTTP `403` with `remediation_hint`; multi-session `auto` isolation and `dynamicTools` enforcement pass unit tests; `npm run build` + Playwright (`1440px` + `390px`) verify `#sec-keyring`.

### 3.2 Flag-Driven Non-Interactive Onboarding (`init --yes --json`)

- **Target Files:** `bin/local-mcp.js`, `src/shared/init-wizard.js`, `src/shared/config.js`, `src/shared/cli-headless.js`, `README.md`
- **Implementation Steps:**
  1. Default non-interactive `init --yes` to **`local-only`** (only enable Tailscale Funnel when `--tunnel` is explicitly passed, replacing the current unsafe auto-enable when `tailscale` is on `PATH`).
  2. Add `'ssh'` to `serviceIds` and the interactive multiselect in `src/shared/init-wizard.js` (bringing parity to all 9 current services, and 10 once `agents` lands in Phase 4).
  3. Wire 1:1 CLI flags in `src/shared/config.js`, `bin/local-mcp.js`, and `src/shared/init-wizard.js`:
     - `--yes` / `-y` / `--non-interactive` (fail fast if required values are missing)
     - `--services <comma-list>` (e.g., `folder,terminal`)
     - `--mounts <path1,path2>` (**merge/append** into existing mounts; replace only when `--reset` is passed; preserve `allowRemoteMcp: false` default)
     - `--port <number>` (maps to `proxyPort`)
     - `--read-only` (wire into `runInitWizard`)
     - `--tool-profile <preset>` (canonical flag mapping to `toolProfile`, with `--surface <preset>` as an alias)
     - `--tunnel` (explicit opt-in for Tailscale Funnel)
     - `--json` (emit pure, parseable JSON on `stdout`, suppressing `@clack/prompts` spinners/ANSI or routing non-JSON logs to `stderr`)
  4. Add a copyable **"Let your coding agent set this up"** prompt block to `README.md` referencing `local-mcp init --yes --json` and `local-mcp doctor --json --fix` (and document existing headless `keys`/`config`/`audit`/`logs` subcommands briefly).
- **Verification:** Running `node bin/local-mcp.js init --yes --services folder --mounts ./tmp --tool-profile minimal_coding --json` with piped stdin in a temp `LOCAL_MCP_DATA_DIR` exits `0`, emits pure valid JSON on `stdout`, stays `local-only` without `--tunnel`, and merges mounts cleanly on re-run without `--reset`.

---

## Phase 4: Local Agents Service & Automation DAG Integration

Introduce opt-in local subagent delegation as a full 10th in-process service wrapped in Local MCP's security model, then invoke it as standard DAG steps inside Local Automation.

### 4.1 Opt-In Local Agents Service (`src/local-agents/`)

- **Target Files:**
  - New service: `src/local-agents/service.js`, `src/local-agents/daemon.js`, `src/local-agents/profiles.js`, `src/local-agents/tools.js`, `src/local-agents/dashboard-view.js`, `src/local-agents/adapters/claude-code.js`, `src/local-agents/adapters/codex.js` (plus adapter interface for future `cursor`, `copilot`, `opencode`, `pi`)
  - Shared wiring: `src/shared/service-catalog.js`, `src/shared/gateway-server.js` (verify dynamic route dispatch), `src/shared/unified-mcp.js` (`VALID_SERVICE_IDS`), `src/shared/orchestrator.js` (`_performStop`, `onPauseChange`), `src/shared/orchestrator-dashboard-controller.js` (`setPaused`), `src/shared/orchestrator-services.js`, `src/shared/settings-store.js`, `src/shared/audit-store.js` (`agent_runs` table in `audit.db` + `clear()`/retention), `src/shared/dashboard-routes/service-routes.js`, `src/shared/shared-dashboard-view.js` (Kill Switch warning copy), `src/shared/css/common.scss` (`[data-service='agents']`), `src/shared/api-docs-catalog.js`, `src/shared/output-schemas.js`, `spec/architecture.md`, `scripts/check-invariants.mjs` (`service-catalog-parity`, `serviceParityViews`), `tests/shared/service-catalog.test.js`, `tests/shared/service-self-repair.test.js`
- **Security Defaults:**
  - **Disabled by default** in service config; requires explicit operator opt-in.
  - No new TCP port needed (in-process service like `local-automation`/`local-ssh`); active child PIDs persist automatically via `processRegistry` → `state.json` → `stop.bat`.
  - Every `agent_run` is gated by **Read-Only Mode** (blocks write-capable profiles when active), `requireApprovalAndRevalidate` (**ApprovalQueue** / time-boxed grants), and **explicitly rejects non-interactive triggers (`cron`/`webhook`/`event`) even when `allowUnattendedWrite: true`** (since `workflow-runner.js` auto-mints a scoped grant token for unattended runs, `requireApprovalAndRevalidate` alone is insufficient).
  - External OS-level CLI processes bypass `MountManager` and `checkSecretGuard`; enforcement relies on adapter-supplied sandbox/read-only flags + launch-time approval.
  - **Global Kill Switch (`503`) upgrade:** Update `setPaused` / `onPauseChange` (`orchestrator-dashboard-controller.js`, `orchestrator.js`) to immediately **terminate** running `local-agents` child processes and **cancel** in-flight `local-automation` DAG runs via `workflowRunner.cancelAll()` (keeping immediate one-click engagement and updating dashboard warning/tooltip copy to state that active subagents and workflows will be terminated).
- **Implementation Steps:**
  1. **Process Daemon Boundary (`src/local-agents/daemon.js`):**
     - Reuse `runStreamingSubprocess` (`src/shared/subprocess-runner.js`), `processRegistry` (`src/shared/process-registry.js`), and `killProcessTree` (`src/shared/force-stop.js`).
     - Resolve real binaries or `node.exe <script>` on Windows (no `shell: true`, avoiding Node 22 `.cmd`/`.bat` `EINVAL`).
     - Manage explicit lifecycle states (`queued`, `running`, `completed`, `failed`, `cancelled`), configurable timeouts, max concurrent runs, and stdout/stderr byte caps.
     - Persist run metadata and truncated logs in the shared `AuditStore` (`audit.db`, new `agent_runs` table — matching `workflow_runs`, no separate `agents.db`), updating `AuditStore.clear()`, retention pruning, and `dev:seed` scrubbing.
  2. **Markdown Agent Profiles (`src/local-agents/profiles.js`):**
     - Load role definitions from `<dataDir>/agent-profiles/*.md`.
     - Support **opt-in per-mount** repo-local `.local-mcp/agent-profiles/*.md` (**default off**, requiring explicit operator opt-in to mitigate prompt injection/escalation).
     - Parse YAML frontmatter (`name`, `adapter`, `read_only`, `max_duration_sec`, `allowed_tools`) and Markdown body (system prompt/instructions).
  3. **Edge CLI Adapters (`src/local-agents/adapters/*.js`):**
     - Define a narrow adapter interface isolating CLI flags, JSON output parsing, read-only/sandbox flags, and exit-code quirks.
     - **MVP ships 2 verified adapters:** `claude-code.js` and `codex.js` (`cursor`, `copilot`, `opencode`, `pi` follow incrementally behind the same interface).
     - Use `buildMinimalSubprocessEnv` (`src/shared/subprocess-env.js`, preserving file-based logins) plus an optional explicit per-adapter env allowlist (never `env: process.env`).
  4. **MCP Tools (`snake_case`, 4 boolean annotations, ≤200-char descriptions):**
     - `agent_profiles_list()` — lists available Markdown profiles and detected local CLI adapters.
     - `agent_run({ profile, prompt, mount, worktree_id })` — starts a bounded subagent run and returns `run_id`.
     - `agent_wait({ run_id, timeout_sec })` — polls/waits for completion and returns structured summary + exit status.
     - `agent_logs({ run_id, tail_lines })` — returns output redacted via `redactInlineCredentials` (`src/shared/audit-log.js`) + `redactToken` (`src/shared/keyring-store.js`).
     - `agent_cancel({ run_id })` — terminates a running subagent cleanly via `killProcessTree`.
  5. **Dashboard & Parity:** Implement `dashboard-view.js` meeting all `dashboard-parity-*` checks (`title: 'Local Agents'`, `#sec-agents-overview`, `globalReadOnly`, `sec-details`/`section-summary`, `aria-label` tables, `role="switch"`, `renderToolTogglesHtml` 5th arg `groups`).
- **Verification:** Replay tests and mock adapter tests verify lifecycle transitions, ApprovalQueue fail-closed blocking, unattended-write blocking, Read-Only Mode flags, `redactInlineCredentials`/`redactToken` log scrubbing, Windows shim-safe resolution, Kill Switch process termination, and full 10-service parity in `check-invariants.mjs`.

### 4.2 Local Automation DAG Integration

- **Target Files:** `src/local-automation/schema.js`, `src/local-automation/workflow-runner.js`, `src/local-automation/workflow-store.js`, `src/local-automation/tools.js`, `src/shared/orchestrator-services.js`
- **Implementation Steps:**
  1. Do **not** build a separate runtime or `nodes.js` (and keep `no-cross-service-import` intact). Enable `supportsWorkflowTarget: true` on `agents` in `SERVICE_CATALOG` so workflows invoke standard `{ service: 'agents', tool: 'agent_run' | 'agent_wait' }` steps via the existing `Orchestrator`-injected `dispatchTool`.
  2. Scope the 15-minute step-timeout cap specifically to `agents` (`agent_wait`) steps (keeping `MAX_STEP_TIMEOUT_MS = 120_000` for all other services) and raise `MAX_WORKFLOW_TIMEOUT_MS` (currently `300_000`) to 15–30 minutes to accommodate bounded subagent waits. Do **not** build custom DAG resumability in this phase.
  3. Support fan-out/fan-in workflows (respecting `MAX_PARALLEL_BRANCHES = 3` and `MAX_WORKFLOW_STEPS = 20`) — e.g., parallel `planner` + `reviewer` subagent steps on isolated Git worktrees followed by `folder_checkpoint_create`.
  4. Inherit existing interactive approval gates (explicitly blocking `agent_run` on `cron`/`webhook`/`event` triggers even under `allowUnattendedWrite`) and the upgraded global Kill Switch cancellation.
- **Verification:** A multi-step DAG executes two parallel mock subagent steps, waits for both, and persists results cleanly in `audit.db`; engaging the global Kill Switch (`503`) mid-DAG cancels the workflow and terminates active child processes; `test:coverage:ci` stays ≥80/80/80 across all 10 services.

---

## Rollout & Verification Checklist

- [ ] **Phase 1:** `spec/architecture.md` invariants & glossary + 1-line `AGENTS.md` link + `spec/context.md` archive (`doc-budget` green); `LOCAL_MCP_DATA_DIR` / `LOCAL_MCP_HOME` alias + all runtime `~/.local-mcp` leaks fixed + whitelist-based `dev:seed`/`dev:reset`/`dev:isolated` verified; `oxlint` built-in rules + ESLint/invariant custom anti-slop rules wired into `npm run lint` and `run-static-checks.mjs`; global `snake_case` migration (`v4.0.0` major bump, including bidirectional `@playwright/mcp` translation in `mcp-transform.js`), `doctor` legacy-workflow detector, `scripts/lint-schemas.mjs` (zero exemptions), `tools/*.js` + `service.js` glob fix + `read_document` trim, and `remediation_hint` contract green; `tests/replay/` (`createTempDir()`) passing in CI.
- [ ] **Phase 2:** Ephemeral `git_worktree_*` tools (`wt-<mount>-<session>`, scoped safety exceptions, startup TTL orphan auto-prune + manual prune, `.git` file indirection), `AGENTS.md`/`CLAUDE.md` redaction + mount-confined `skill_paths`, and `review_checkpoints` in `folder-snapshots.db` (SQLite-only pinned quota/TTL outside RAM ring buffer) + `ui://` panel `folder_app_*` tab (+ `spec/architecture.md` exception) verified.
- [ ] **Phase 3:** Unified `KeyringEntry.toolProfile` (preserving `'browser-readonly'`/`'automation'`, stale names fixed, curated `minimal_coding`/`codex_compat`, `auto` per session, `dynamicTools` call gate, Codex `apply_patch` with `requireApprovalAndRevalidate`, `#sec-keyring` UI) and safe `local-only` `init --yes --tool-profile --json` (alias `--surface`, pure `stdout` JSON) + `README.md` agent prompt verified in non-TTY CI.
- [ ] **Phase 4:** Opt-in 10th service `src/local-agents/` (`claude-code` & `codex` MVP adapters, `agent_runs` in `audit.db` + `clear()`/retention/`dev:seed`, `redactInlineCredentials`/`redactToken`, opt-in repo profiles, immediate Kill Switch termination + updated warning copy, explicit non-interactive trigger block even under `allowUnattendedWrite`) and `local-automation` DAG fan-out/fan-in steps (`agents`-scoped 15m step timeout) verified under Read-Only Mode, ApprovalQueue, and Kill Switch.
- [ ] **Release Gate:** Full `npm run ci` passes locally (`build:check`, `check:invariants`, `lint`, `lint:ox`, `lint:schemas`, `format:check`, `typecheck`, `test:coverage:ci` 80/80/80, `test:replay`), Playwright visual checks (`1440px` + `390px`) pass for UI edits, completed plan archived to `spec/done/`, and all GitHub Actions matrix jobs green.