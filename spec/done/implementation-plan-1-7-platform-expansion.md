# Implementation Plan: `v1.7.0` Platform Expansion

Status: Proposed  
Target Repo: `samliew/local-mcp` (`>=1.6.0` -> `v1.7.0`, Node.js `>=22.13.0` ESM, `// @ts-check` + JSDoc)  
CI Gates: `npm run ci` (`build:check`, `check:invariants`, `eslint .`, `prettier --check .`, `typecheck`, `test:coverage:ci` locked at **90% lines / 80% branches / 80% functions** across `ubuntu-latest` and `windows-latest` on Node 22 & 24)

## 1. Executive Summary & Workstream Matrix

This plan details six high-impact platform expansions spanning usefulness, operator UX, and cross-service orchestration while preserving `local-mcp`'s fail-closed security posture (OAuth 2.1, Global Read-Only Mode, `ApprovalQueue`, `SecretGuard`, `ssrf-guard`, and `ProcessRegistry`).

| # | Workstream | Target Area | New / Promoted Packages | Delivery Phase |
|---|---|---|---|---|
| 1 | Dashboard Command Palette (`Ctrl+K`) | `src/shared/` | None (zero-dep fuzzy matcher) | Phase 1 |
| 2 | Interactive CLI Wizard (`local-mcp init`) & Client Config Generator | `bin/`, `src/shared/` | `@clack/prompts` (MIT) | Phase 1 |
| 3 | DuckDB & Redis Drivers | `src/local-db/` | `@duckdb/node-api`, `ioredis` (lazy-loaded) | Phase 2 |
| 4 | Hybrid Keyword + Semantic Search | `src/local-folder/` | `@orama/orama` (MIT); optional `@huggingface/transformers` | Phase 3 |
| 5 | External MCP Server Federation | `src/local-connector/` | Promote `@modelcontextprotocol/sdk` to `dependencies` | Phase 4 |
| 6 | Cron Scheduler & Cross-Service Workflows (`Local Automation`) | `src/local-automation/` (8th service) | `croner` (MIT), `yaml` (MIT) | Phase 5 |

---

## 2. Workstream 1: Dashboard Command Palette (`Ctrl+K`)

### Goals
- Provide instant keyboard-first navigation and operator actions across all services (`/` through `/automation` and `/hub`), pending approvals, and self-repair without hunting through cards.
- Remain 100% Idiomorph-safe and CSP-compliant (zero inline styles, zero CDN dependencies).

### Architecture & Module Layout
- **New `src/shared/dashboard-command-palette.js`**:
  - Exports `renderCommandPaletteHtml()` and `getCommandPaletteClientScript()`.
  - Uses a lightweight scored token/subsequence matcher (~60 lines, zero external packages) supporting aliases (e.g., `ro` -> Toggle Global Read-Only, `sr` -> Self-Repair, `qr` -> Copy Shared MCP URL).
  - Mounted in `src/shared/dashboard-shell.js` as `<dialog id="lmcp-cmd-palette" class="cmd-palette" aria-label="Command palette">` **outside** the Idiomorph-morphed `<main>` container so live `refreshView()` morphs never close or clear it.
- **Top-bar trigger**: Add a compact button (`Search / Actions` with `<kbd>Ctrl+K</kbd>` / `<kbd>⌘K</kbd>` hint) in the dashboard header alongside the service switcher.

### Built-In Command Groups
1. **Navigation**: Shared Dashboard (`/`), all registered services (`/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`, `/automation`), and Developer Hub (`/hub`).
2. **Operator Controls**: Toggle Global Read-Only (routes through `window.lmcpConfirm`), Run Shared Self-Repair (`window.lmcpRunSelfRepair`), Copy Shared Local/Public MCP URL (`window.lmcpCopyWithToast`), Quick Restart, Full Restart, Regenerate Tunnel.
3. **Live Pending Approvals**: Dynamically populated from the active `/api/events` SSE state so operators can inspect, approve, or deny queued actions directly from the palette.
4. **In-Page Sections**: Dynamically indexes visible `section[id]` headings on the current page (e.g., `#sec-security`, `#sec-tools`, `#sec-settings`) for instant smooth scroll.

### UX, Accessibility & Styling
- Keyboard bindings: `Ctrl+K` / `Cmd+K` opens/toggles; **on `/terminal`, yield `Ctrl+K` to xterm.js when the terminal has focus** (`Cmd+K` and the top-bar button still open the palette). `ArrowUp` / `ArrowDown` moves active selection; `Enter` executes; `Escape` closes and restores focus (guarded with `document.contains(prevFocus)`, falling back to the top-bar trigger if Idiomorph replaced the original element).
- Stale approval handling: Gracefully handle `404`/`409` responses when an approval is resolved in another tab or system tray (show a toast and refresh the live list).
- Proper ARIA combobox/listbox semantics (`role="combobox"`, `aria-controls`, `aria-activedescendant`, `role="listbox"`, `role="option"`).
- All styles placed in `src/shared/css/common.scss` (`font-weight <= 500`, `font-size >= 12px` including `<kbd>` hints, `color-scheme: dark`, WCAG AA contrast); rebuild via `npm run build`.

---

## 3. Workstream 2: Interactive CLI Wizard (`local-mcp init`) & Client Config Generator

### Goals
- Take a fresh install from `npm install -g @samliew/local-mcp` to a working, secure `config.json` and configured MCP client in under 60 seconds.
- Eliminate manual JSON editing errors for Claude Desktop, Cursor, Windsurf, VS Code Copilot, and Antigravity.

### Package Selection
- **`@clack/prompts`** (MIT, tiny, zero external dependencies, clean Windows/macOS/Linux TTY rendering).

### Architecture & Module Layout
- **New `src/shared/init-wizard.js`**:
  - `detectEnvironment()`: Non-destructively probes Node version, Playwright Chromium binary, Tailscale CLI (`tailscale status`), `cloudflared`, local LLM endpoints (Ollama `127.0.0.1:11434`, LM Studio `127.0.0.1:1234`), and optional sidecars (MeshCentral, MDM).
  - `runInitWizard({ config, settingsStore, nonInteractive, preset })`:
    1. Displays detected capabilities summary.
    2. Selects services to enable (defaults: Browser + Folder enabled; others opt-in).
    3. Selects initial mounted folders (validated via `validateMountPathSafety()`).
    4. Configures security defaults (Global Read-Only initial state, ApprovalQueue policy).
    5. Chooses exposure mode: `local-only` (`127.0.0.1`), `tailscale-funnel`, or `cloudflare-tunnel`.
    6. Optionally configures local/cloud Task Agent LLM provider.
    7. Atomically persists via `SettingsStore` without clobbering existing tokens/secrets unless `--reset` is passed.
  - Supports `--non-interactive` / `--yes` for scripted or CI setups, and auto-detects non-TTY `process.stdin` to fail/default cleanly without hanging.
- **New `src/shared/client-config-generator.js`**:
  - Generates exact client configuration payloads with OS-aware default paths (`%APPDATA%` on Windows, `~/Library/Application Support` on macOS, `~/.config` on Linux) for:
    - `claude-desktop` (`claude_desktop_config.json`)
    - `cursor` (`.cursor/mcp.json` or global `~/.cursor/mcp.json`)
    - `windsurf` (`~/.codeium/windsurf/mcp_config.json`)
    - `vscode` (`.vscode/mcp.json`)
    - `antigravity` (MCP server entry + UI app support)
    - `generic` (raw Streamable HTTP + SSE URLs & Bearer header snippet)
  - Modes:
    - Default (`--print`): prints redacted config (or full token with `--reveal`).
    - `--write`: strips UTF-8 BOM only and **fails closed on JSONC comments/trailing commas** (never stripping user comments); atomically merges the `local-mcp` server entry into valid JSON after creating a timestamped `.bak` backup and prompting for confirmation unless `--yes` is passed.
    - **Workspace secret-leak guard**: refuses `--write --reveal` into non-gitignored workspace-local files (`.vscode/mcp.json`, `.cursor/mcp.json`) unless `--force` is explicitly passed.
    - `--service <shared|browser|folder|terminal|desktop|download|connector|db|automation>`: targets either the unified gateway or a single service endpoint (warns/exits non-zero if the target service is currently disabled in `config.json`).
- **CLI wiring (`bin/local-mcp.js`, `src/shared/config.js`, `package.json`)**:
  - Add `local-mcp init` and `local-mcp client-config [client]` commands, update `formatHelpText()`, and add `"init": "node bin/local-mcp.js init"` script.

---

## 4. Workstream 3: DuckDB & Redis Drivers (`Local Database`)

### Goals
- Expand `src/local-db/` from 3 drivers (`sqlite`, `postgres`, `mysql`) to 5 (`duckdb`, `redis`) while preserving every existing `local-db` safety invariant (`sql-guard.js`, `blockedTables`, `redactedColumns`, 1,000-row cap, 64 KiB output cap, Read-Only Mode, and `ApprovalQueue`).
- Keep cold-start overhead at zero by lazy-loading `@duckdb/node-api` and `ioredis` strictly on first connection use.

### Package Selection
- **`@duckdb/node-api`** (MIT, required dependency; official DuckDB Node.js N-API client with prebuilt binaries for Windows/Linux/macOS so DuckDB works out of the box everywhere).
- **`ioredis`** (MIT, required dependency; battle-tested Redis client supporting TLS, Sentinel, ACL usernames, and per-command timeouts).

### Architecture & Module Layout
- **Schema & Store (`src/local-db/connection-store.js`, `src/shared/settings-store.js`)**:
  - Expand `VALID_DRIVERS` to `new Set(['sqlite', 'postgres', 'mysql', 'duckdb', 'redis'])`.
  - DuckDB connection fields: `filePath` (persistent local `.duckdb` path only — **disallows `:memory:`** to match `validateSqliteFilePath()`; rejects control chars and passes `checkSecretGuard()`), `allowMountedFiles` (boolean, default `false` — when `true`, allows `read_parquet`/`read_csv_auto`/`read_json_auto` strictly against static single-quoted literals resolved under mounted folder paths).
  - Redis connection fields: `host`, `port` (default `6379`), `db` (`0..15`), `tls` (boolean), `username` (optional ACL user), `password` (stored via `mergeDbSecrets()`, redacted in public views), `blockedKeyPrefixes` (string[], analogous to `blockedTables`).
- **New `src/local-db/drivers/duckdb-driver.js`**:
  - Lazy-loads `@duckdb/node-api` via `await import('@duckdb/node-api')`.
  - **Single-writer pooling**: Maintains **one pooled connection per resolved file path** (avoiding DuckDB's same-process `READ_ONLY` + `READ_WRITE` configuration conflict), enforcing connection/service/global Read-Only policy before dispatching queries and ensuring handles are explicitly closed in `closeDuckDbPool()` / `closeDuckDbPools()` (critical for Windows temp-dir cleanup).
  - **External access & statement guard**: Sets `SET enable_external_access = false` by default and **hard-blocks** `ATTACH`, `COPY`, `EXPORT`, `INSTALL`, and `LOAD`. When `allowMountedFiles: true`, restricts `read_parquet`/`read_csv_auto`/`read_json_auto` to static single-quoted path literals resolved inside mounted roots (no `glob()` or string concatenation bypasses).
  - Implements `testDuckDbConnection`, `listDuckDbSchemas`, `describeDuckDbTable`, `queryDuckDb`, `explainDuckDb`, `executeDuckDbWrite`, `closeDuckDbPool`, `closeDuckDbPools`.
  - Runs all SQL through `validateReadOnlySql()` / `classifySql()` (verifying DuckDB read statements like `SUMMARIZE`, `DESCRIBE`, `SHOW`, `PRAGMA`) and `assertNoBlockedTablesInSql()`, plus `sanitizeAndCapRows()`.
- **New `src/local-db/drivers/redis-driver.js`**:
  - Lazy-loads `ioredis` via `await import('ioredis')` with an injectable client factory for Docker-free CI testing; pools connections per connection ID and tears them down in `closeAllDbPools()` / `resetDbPool(id)`.
  - **Strict Command Policy** (zero raw arbitrary command execution):
    - **Read-only allowlist**: `PING`, `DBSIZE`, `INFO` (**restricted to safe sections**: `server`, `memory`, `keyspace`, `stats`), `TYPE`, `TTL`, `PTTL`, `EXISTS`, `GET`, `MGET`, `STRLEN`, `HGET`, `HMGET`, `HGETALL`, `HKEYS`, `HLEN`, `LRANGE`, `LLEN`, `SMEMBERS`, `SCARD`, `SISMEMBER`, `ZRANGE`, `ZCARD`, `ZSCORE`, `SCAN` (mandatory bounded `COUNT <= 200`, **max 20 iterations**, and max 1,000 keys returned).
    - **Write allowlist** (blocked in Read-Only Mode, gated by `ApprovalQueue`): `SET`, `EXPIRE`, `PERSIST`, `DEL`, `HSET`, `HDEL`, `LPUSH`, `RPUSH`, `SADD`, `SREM`, `ZADD`, `ZREM`.
    - **Hard-blocked commands** (always rejected): `KEYS`, `FLUSHALL`, `FLUSHDB`, `CONFIG`, `EVAL`, `EVALSHA`, `FUNCTION`, `DEBUG`, `SHUTDOWN`, `MODULE`, `MIGRATE`, `ACL`, `CLIENT`, `SLAVEOF`, `REPLICAOF`, `SAVE`, `BGSAVE`.
  - Enforces `blockedKeyPrefixes` on **all** key arguments (including multi-key commands like `MGET`, `DEL`, `EXISTS`) before dispatching and filters `SCAN` results, capping serialised responses at `MAX_QUERY_OUTPUT_BYTES` (64 KiB).
- **Driver Manager & Tools (`src/local-db/drivers/driver-manager.js`, `src/local-db/tools.js`)**:
  - Wire DuckDB seamlessly into existing `db_query`, `db_list_schemas`, `db_describe_table`, `db_explain`, `db_execute`, and `db_test_connection`.
  - Add `db_redis_scan` (`readOnlyHint: true`) and `db_redis_command` (static 4-boolean MCP annotations with `readOnlyHint: false` to satisfy `check-invariants.mjs`, with runtime read/write classification enforced by policy + `ApprovalQueue`), with full `zodSchema` and `inputSchema`.
- **Dashboard & MCP App (`src/local-db/dashboard-view.js`, `src/local-db/mcp-app/app.js`)**:
  - Add DuckDB and Redis options to the Add/Edit Connection form with conditional fields (`filePath` + `allowMountedFiles` for DuckDB; `db`, `tls`, `blockedKeyPrefixes` for Redis).

---

## 5. Workstream 4: Hybrid Keyword + Semantic Search (`Local Folder`)

### Goals
- Add conceptual / natural-language search across mounted folders (source code, Markdown, PDFs, Office docs) alongside existing `@vscode/ripgrep` and `@ast-grep/napi`.
- Stay fast and zero-config out of the box (BM25 full-text works immediately with zero model downloads), while supporting optional vector embeddings via the user's configured Ollama/LM Studio/OpenAI provider or opt-in local `@huggingface/transformers`.

### Package Selection
- **`@orama/orama`** (MIT, zero-dependency in-process hybrid BM25 + vector search engine with fast serialisation).
- **Embeddings**:
  1. **Default**: BM25 keyword mode (zero model download, works everywhere).
  2. **Provider Embeddings (opt-in)**: Add `embedTexts()` and separate embedding-model discovery (distinct from chat-model ranking) to `src/shared/llm-providers.js` (calling Ollama `/api/embed` or OpenAI-compatible `/v1/embeddings`).
  3. **Local Embeddings (opt-in)**: Lazy-loaded `@huggingface/transformers` (`Xenova/bge-small-en-v1.5` or `Xenova/all-MiniLM-L6-v2`, cached under `~/.local-mcp/models/`, never downloaded unless operator opts in).

### Architecture & Module Layout
- **New `src/local-folder/semantic-index.js` (`MountSemanticIndex`)**:
  - Maintains one Orama index per mounted folder with schema: `{ id, mount, relPath, ext, startLine, endLine, heading, content, mtimeMs }`.
  - **Chunking**: Heading-aware Markdown/text chunker and line-window code chunker (target ~600 chars with 100-char overlap, max 200 chunks per file, max file size 2 MB).
  - **Compact Persistence & Bounds**: Every file passes `checkSecretGuard()`, `.gitignore`, and `IGNORED_DIRS` before reading or indexing. Enforces `DEFAULT_MAX_INDEXED_FILES` (20,000 files) and a 50 MB index memory ceiling. Persists the BM25 Orama index atomically under `~/.local-mcp/cache/folder-index/<mountHash>.json` (`0o600`) and stores float32 embeddings separately in a **compact binary sidecar** (`<mountHash>.vec`, capped at **10,000 embedded chunks**) with a `{ embeddingsMode, embeddingModel, dims }` header that auto-invalidates and rebuilds on model/dimension changes. Deletes snapshot + sidecar files and drops in-memory state on unmount.
  - **Incremental Sync**: Add a lightweight change-listener registration API to `MountWatcherManager` (`src/local-folder/mount-watcher.js`, covering both `parcel` and `fallback` backends). Subscribe with a coalescing/bounded debounce queue (preventing `git checkout` / `npm install` re-index storms), re-validating `checkSecretGuard()` and canonical mount-root containment right before reading each changed file, and supporting `AbortController` cancellation for `index_rebuild`.
  - **Worker Offloading**: Runs PDF (`unpdf`) and Office (`officeparser`) text extraction inside the existing `piscina` worker pool (`src/shared/workers/`).
- **New Tools (`src/local-folder/tools/search-tools.js`, registered in `src/local-folder/service.js`)**:
  - `semantic_search` (`readOnlyHint: true`): Parameters `{ query, mount?, mode?: 'hybrid' | 'keyword' | 'vector', glob?, ext?, limit?: 1..25, minScore? }`. Gracefully falls back from `hybrid` to `keyword` (with `modeUsed: 'keyword'` in output) when embeddings are disabled.
  - `index_status` (`readOnlyHint: true`): Returns per-mount indexed file/chunk counts, embedding mode, last updated timestamp, and overflow state.
  - `index_rebuild` (`readOnlyHint: false`, `idempotentHint: true`): Rebuilds the index for one or all mounts (no approval needed when non-destructive cache rebuild; respects `ctx.signal`).
- **Settings & Dashboard (`src/shared/settings-store.js`, `src/local-folder/dashboard-view.js`)**:
  - Add `services.folder.semanticSearch` (`enabled`, `embeddingsMode: 'none' | 'provider' | 'local'`, `embeddingModel`, `maxChunksPerFile`).
  - Add a compact **Search Index** status card on `/folder` with per-mount chunk counts, embedding mode selector, a clear **privacy notice** when `embeddingsMode: 'provider'` targets a non-loopback endpoint, and a `Rebuild Index` button (`POST /api/folder/index/rebuild`).

---

## 6. Workstream 5: External MCP Server Federation (`Local Connector`)

### Goals
- Turn `Local Connector` into a secure bridge not only for REST/GraphQL/webhooks, but also for arbitrary **external stdio and Streamable HTTP / SSE MCP servers** (e.g., GitHub, Obsidian, Linear, Stripe, Blender).
- Give any local stdio-only MCP server automatic remote OAuth 2.1 access, Tailscale/Cloudflare tunneling, Global/Service Read-Only Mode, `ApprovalQueue` + scoped grants, rate limiting, and `SecretGuard`-scrubbed audit logs.

### Package Selection
- Promote **`@modelcontextprotocol/sdk`** (`^1.32.2`, already in `devDependencies`) to `dependencies` to use `Client`, `StdioClientTransport`, and `StreamableHTTPClientTransport`.

### Architecture & Module Layout
- **Connection Schema (`src/local-connector/connection-store.js`, `src/shared/settings-store.js`)**:
  - Add `kind: 'http' | 'mcp-stdio' | 'mcp-http'` to connector definitions (defaults to `'http'` for 100% backwards compatibility).
  - For `mcp-stdio`: `command` (resolved executable via `PATH`/`PATHEXT` on Windows without `shell: true` so `npx`/`uvx` work safely while passing `check-invariants.mjs`; no shell metacharacters), `args` (string[]), `cwd` (optional, validated via `validateMountPathSafety()`), `env` (key-value map stored in encrypted/secret storage, merged onto a minimal allowlisted base env — never raw `process.env`), `idleTimeoutMs` (default 5 min), `maxRestarts` (default 3).
  - For `mcp-http`: `baseUrl` (validated via `ssrf-guard.js` with `allowLoopback` / `allowLan` flags matching existing HTTP connector policy, plus a **self-federation loop guard** rejecting `local-mcp`'s own gateway URL/port or federation depth loops), `auth` (reusing existing Bearer / API key / OAuth 2.0 connector auth).
  - Shared federation policy fields: `toolPrefix` (defaults to connection slug, producing sanitized `mcp_<slug>_<toolName>` restricted to `[a-zA-Z0-9_-]`, capped at **64 chars** with a 6-char deterministic hash suffix on truncation, and guarded against collisions with built-in `connector_*` tools), `exposeToolsDirectly` (boolean, default `true`), `allowedTools` / `blockedTools` (glob patterns), `trustUpstreamAnnotations` (boolean, default `false` — when `false`, all upstream tools are treated as write/approval-gated unless explicitly marked read-only in `readOnlyTools` allowlist!).
- **New `src/local-connector/mcp-federation.js` (`McpFederationManager`)**:
  - Lazy-spawns / connects upstream `Client` instances on first discovery or tool call, registers child PIDs in `ProcessRegistry` (`src/shared/process-registry.js`), captures `stderr` in a bounded redacted buffer (isolating malformed non-JSON-RPC `stdout` lines), and guarantees `tree-kill` teardown on stop/disable/idle timeout.
  - Caches upstream `tools/list` metadata (truncating/sanitizing untrusted descriptions), with manual refresh and **250 ms debounced** `notifications/tools/list_changed` forwarding into `LocalConnectorService` and `unified-mcp.js`.
  - Routes `mcp-http` traffic through a custom `fetch` wrapper around `pinnedFetch` / `ssrf-guard.js` (stripping custom auth headers on cross-origin redirects without buffering SSE streams or dropping `AbortSignal`).
  - Scrubs both arguments and returned content through `sanitizeConnectorArgsForAudit()` / `SecretGuard` and enforces `TokenBucketLimiter` rate limits + 1 MiB response cap (including binary/image payloads).
- **New Tools (`src/local-connector/mcp-federation-tools.js`)**:
  - `connector_mcp_list` (`readOnlyHint: true`): Lists configured federated MCP servers, connection status, and discovered tool counts.
  - `connector_mcp_inspect` (`readOnlyHint: true`): Returns discovered tool schemas, effective Read-Only status, and policy allow/block state for a server.
  - `connector_mcp_refresh` (`readOnlyHint: false`, `idempotentHint: true`): Re-fetches `tools/list` from an upstream server and emits `notifications/tools/list_changed`.
  - `connector_mcp_call` (static 4-boolean MCP annotations with `readOnlyHint: false` to satisfy `check-invariants.mjs`; dynamic runtime read-only/approval check based on target upstream tool policy): Explicit invocation fallback when `exposeToolsDirectly` is `false`.
  - **Dynamic Proxied Tools (`mcp_<slug>_<toolName>`)**: Projected directly into `LocalConnectorService` when `exposeToolsDirectly` is `true`, enforcing Global/Connector Read-Only Mode, `ApprovalQueue` (with post-approval TOCTOU re-check), and per-connection rate limits.
- **Dashboard & MCP App (`src/local-connector/dashboard-view.js`, `src/local-connector/mcp-app/app.js`, `src/shared/dashboard-server.js`)**:
  - Add an **External MCP Servers** section on `/connector` with status pills (`CONNECTED`, `IDLE`, `ERROR`), discovered tool list, Read-Only/allowlist editor, and `Test / Refresh Tools` / `Disconnect` buttons (`/api/connector/mcp/*` + `api-docs-catalog.js` parity).

---

## 7. Workstream 6: Cron Scheduler & Cross-Service Workflows (`Local Automation`)

*(Supersedes and absorbs the former `cross-service-workflows` draft into the 8th first-class MCP service.)*

### Goals
- Introduce **`Local Automation`** (`id: 'automation'`, `routePrefix: '/automation'`, scopes `automation:read` / `automation:write`, disabled by default) to run deterministic multi-service DAG workflows and timezone-aware cron schedules in-process across all 7 other services (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`, `db`) plus optional `TaskAgentRunner` LLM steps.
- Keep intermediate payloads inside the gateway (not bounced through the caller LLM's context window) with strict fail-closed security.

### Package Selection
- **`croner`** (MIT, zero-dependency cron scheduler with IANA timezone support, overrun protection, `nextRun()`, and pause/resume).
- **`yaml`** (MIT, zero-dependency YAML 1.2 parser/stringifier for readable workflow definitions alongside JSON).

### Architecture & Module Layout
```text
src/local-automation/
  schema.js            # Zod schemas for workflows, inputs, DAG steps, schedules, and run records
  template-engine.js   # Safe {{ inputs.* }} / {{ steps.* }} / {{ trigger.* }} evaluator (no eval, blocks __proto__/constructor/prototype)
  workflow-store.js    # Atomic CRUD under ~/.local-mcp/automation/workflows/ (0o700/0o600) + SQLite workflow_runs table in audit-store.js (pruned to last 200 redacted runs)
  workflow-runner.js   # Static scope-union preflight, Kahn DAG scheduler (<=3 parallel), aggregated ApprovalQueue, _dispatchRpc bridge
  scheduler.js         # CronScheduler (croner) with overrun protection, missedRunPolicy, lastScheduledSlot restart dedupe, and webhook-notifier alerts
  tools.js             # automation_* tools + dynamic macro_<id> tool projection
  service.js           # LocalAutomationService extending McpServiceBase (in-process; no new child port)
  dashboard-view.js    # /automation dashboard (Workflows, Schedules, Live Runs, Audit-to-Macro builder)
  mcp-app/             # Antigravity MCP App panel (ui://local-automation/panel.html)
```

### Security & Unattended Scheduling Guardrails
1. **No `eval` or Prototype Traversal**: `template-engine.js` resolves dotted/indexed paths and simple predicates (`==`, `!=`, `!`, `&&`, `||`) strictly on own properties, rejecting `__proto__`, `prototype`, and `constructor`.
2. **No Recursion, Hard Caps & DAG Propagation**: Workflows cannot invoke `automation_*` or `macro_*` tools. Hard caps: max 20 steps, max 3 parallel DAG branches, max 2 retries (read-only/idempotent steps only), per-step timeout default `30 s` / max `120 s`, 5 MB intermediate payload cap, 5-minute total run timeout. When an upstream step is skipped (`when` false) or fails with `onError: 'continue'`, downstream dependents still execute with `steps.<id> = { ok: false, skipped, error }` so their own `when` clause decides whether to proceed.
3. **Interactive Runs (Caller-Scoped & Unforgeable Approval Grants)**:
   - Static preflight checks the caller holds the **union of required scopes** across all steps. Federated `mcp_*` steps whose connector has `trustUpstreamAnnotations: false` are treated as write/approval-gated.
   - Write steps bundle into **one aggregated `ApprovalQueue` prompt** that prominently highlights any dynamic `{{ steps.* }}` interpolated arguments.
   - Once approved, the runner uses an **unforgeable in-process grant** (non-serializable nonce / `WeakMap` entry bound to `{ workflowRunId, allowedStepIds, expiresAt }`, never accepted from external JSON-RPC arguments) for *only* the approved step IDs—never bypassing per-tool policy guards (`SecretGuard`, `ssrf-guard`, or post-approval Global/per-service Read-Only Mode re-checks for TOCTOU protection).
4. **Progress Streaming**: `automation_workflow_run` (and projected `macro_<id>` calls) emits `notifications/progress` per step during execution.
5. **Unattended Cron Runs (Fail-Closed)**:
   - Scheduled workflows containing write steps (including dynamic `{{ steps.* }}` write args) are **blocked by default** unless the operator explicitly enables `allowUnattendedWrite: true` via the loopback `/automation` dashboard (confirm-gated with `window.lmcpConfirm`).
   - Runs under a **narrowly scoped synthetic `authContext`** restricted strictly to the workflow's declared target step scopes (never `*`), re-checking `allowUnattendedWrite` and Read-Only Mode at execution time.
   - Any scheduled run immediately skips/aborts if Global Read-Only Mode, Automation Read-Only Mode, or any target service's Read-Only Mode is active.
   - Persists `lastScheduledSlot` per schedule so daemon restarts within the same minute never double-fire, documents `croner` DST spring-forward/fall-back handling for `missedRunPolicy`, and routes failure/completion alerts through `src/shared/webhook-notifier.js` (respecting SSRF protections).
6. **Forensic Audit Correlation & Clean Shutdown**: Every child step emits an `AuditLog` entry tagged with `workflowRunId` and `trigger: 'manual' | 'mcp' | 'cron' | 'rest'`. `orchestrator.stop()` cancels in-flight runs via `AbortController` and calls `.stop()` on all `croner` jobs so Node exits cleanly (no new child port, so `state.json`, `stop.bat`, and `forceKillPort()` stay unchanged).

### MCP Tools & Dashboard Routes
- **Tools**:
  - `automation_workflow_list` (`readOnlyHint: true`)
  - `automation_workflow_dry_run` (`readOnlyHint: true`)
  - `automation_workflow_run` (static 4-boolean MCP annotations with `readOnlyHint: false` to satisfy `check-invariants.mjs`; runtime read-only/destructive enforcement derived from target workflow; emits `notifications/progress` per step)
  - `automation_workflow_history` (`readOnlyHint: true`)
  - `automation_schedule_list` (`readOnlyHint: true`)
  - `automation_schedule_toggle` (`destructiveHint: false`, approval-gated when enabling an unattended write schedule)
  - `automation_open_panel` / `automation_app_get_state` (`ui://local-automation/panel.html`)
  - Dynamic `macro_<id>` tools for workflows with `exposeAsTool: true` (emitting `notifications/tools/list_changed`).
- **Audit-to-Macro Builder (`/automation` & Audit Log UX)**: Allow operators to select 2+ recent successful tool calls in the Audit Log and click **"Save as Macro"** to generate a pre-filled draft workflow YAML/JSON with placeholder `inputs`.
- **REST & Dashboard Endpoints** (`/api/automation/*`, registered in `dashboard-server.js`, `rest-router.js`, `openapi-generator.js`, and `api-docs-catalog.js`):
  - `GET /api/automation/workflows`, `POST/PUT/DELETE /api/automation/workflows/:id`
  - `POST /api/automation/workflows/:id/dry-run`, `POST /api/automation/workflows/:id/run`, `POST /api/automation/runs/:runId/cancel`
  - `POST /api/automation/schedules/:id/toggle`
- **Cross-Cutting Wiring**: Register `automation` in `orchestrator.js`, `gateway-server.js`, `unified-mcp.js`, `dashboard-ui.js`, `dashboard-shell.js`, `settings-store.js`, `audit-store.js` (new `workflow_runs` table), `audit-formatter.js`, `doctor.js`, `service-self-repair.js`, `tui/views/overview.js`, and `package.json` (`tests/local-automation/*.test.js` in `test`, `test:coverage`, and `test:coverage:ci`).

---

## 8. Phased Execution & Verification Plan

Each phase is self-contained, keeps all CI gates green (`90/80/80` coverage, `build:check`, `check:invariants`, `eslint`, `prettier`, `typecheck`), and ships as its own verified commit(s) on `main` (or a `dev` branch squash-merged if local CI is unavailable):

1. **Phase 1 — Operator UX (`Ctrl+K` Command Palette + `local-mcp init` & `client-config`)**
   - Install `@clack/prompts`.
   - Implement `dashboard-command-palette.js`, wire into `dashboard-shell.js` and `common.scss`, run `npm run build`.
   - Implement `init-wizard.js` and `client-config-generator.js`, wire into `bin/local-mcp.js`.
   - Tests: `tests/shared/dashboard-command-palette.test.js`, `tests/shared/init-wizard.test.js`, `tests/shared/client-config-generator.test.js`.

2. **Phase 2 — `Local Database` DuckDB & Redis Drivers**
   - Install `@duckdb/node-api` and `ioredis` as required dependencies.
   - Implement `duckdb-driver.js` and `redis-driver.js`, wire into `driver-manager.js`, `connection-store.js`, `tools.js`, `/db` dashboard, and MCP App panel.
   - Tests: Add DuckDB (persistent temp `.duckdb` + `:memory:` rejection + mounted Parquet/CSV static-literal guard + `ATTACH`/`COPY`/`INSTALL` lockout + Windows handle cleanup) and mocked/in-memory Redis safe-`INFO`/bounded-`SCAN`/multi-key-prefix tests into `tests/local-db/drivers-and-dashboard.test.js` and `tests/local-db/connection-store.test.js`.

3. **Phase 3 — `Local Folder` Hybrid Keyword + Semantic Search**
   - Install `@orama/orama` (keep `@huggingface/transformers` as an optional peer/dynamic import so base install size stays lean).
   - Add `embedTexts()` + embedding-model discovery to `src/shared/llm-providers.js` and change-listener hooks to `src/local-folder/mount-watcher.js`.
   - Implement `semantic-index.js` (JSON BM25 + binary `.vec` sidecar), wire into `mount-watcher.js`, `service.js`, `tools/search-tools.js`, `/folder` dashboard, and `api-docs-catalog.js`.
   - Tests: `tests/local-folder/semantic-index.test.js` (chunking, SecretGuard/gitignore exclusion, `.vec` sidecar persistence & model-change invalidation, incremental watcher updates, unmount cleanup, BM25 + mocked vector hybrid ranking, graceful fallback).

4. **Phase 4 — `Local Connector` External MCP Server Federation**
   - Promote `@modelcontextprotocol/sdk` to `dependencies`.
   - Implement `mcp-federation.js` and `mcp-federation-tools.js`, wire into `connection-store.js`, `service.js`, `/connector` dashboard, MCP App panel, and `ProcessRegistry`.
   - Tests: `tests/local-connector/mcp-federation.test.js` (mock stdio & HTTP MCP servers, Windows `PATH`/`PATHEXT` resolution, 64-char name sanitization/hash suffix, self-federation loop block, Read-Only lockout, `trustUpstreamAnnotations: false` fail-closed default, approval gating, idle teardown, SSRF redirect stripping).

5. **Phase 5 — `Local Automation` Service (DAG Workflows + Cron Scheduler)**
   - Install `croner` and `yaml`.
   - Implement `src/local-automation/*` (schema, template engine, store + SQLite `workflow_runs`, runner, cron scheduler, tools, service, `/automation` dashboard, MCP App panel) and full cross-cutting platform wiring (including `tests/local-automation/*.test.js` in `package.json` test scripts).
   - Tests: `tests/local-automation/template-and-schema.test.js`, `tests/local-automation/workflow-runner.test.js`, `tests/local-automation/scheduler-and-dashboard.test.js`.

6. **Phase 6 — Documentation, Invariants & Release Readiness (`v1.7.0`)**
   - Update `README.md`, `AGENTS.md` (align coverage note with `90/80/80`), `spec/architecture.md`, `spec/requirements.md`, `spec/task.md`, `spec/context.md`, `scripts/build-pages.mjs` (`llms.txt`), and `server.json`.
   - Run full `npm run ci` locally and verify 4/4 green GitHub Actions matrix jobs (`ubuntu-latest` + `windows-latest`, Node 22 & 24).
