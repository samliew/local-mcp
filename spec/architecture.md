# Architecture & Technical Specification

## 1. Technology Stack
- **Runtime**: Node.js 22+ native ES Modules (`"type": "module"`), pure ES6+ JavaScript with `// @ts-check` and strict JSDoc types.
- **Native Node.js Core**: `node:http`, `node:zlib` (Brotli/Gzip), `node:crypto` (SHA-256 + `timingSafeEqual`), `node:fs/promises`, `node:sqlite`, `node:test`.
- **Key Runtime Dependencies**:
  - Browser & UI: `@playwright/mcp`, `sharp`, `uqr`, `open`, `systray2`, `node-notifier`, `idiomorph`.
  - Local Folder: `@parcel/watcher`, `@vscode/ripgrep`, `tinyglobby`, `ignore`, `diff`, `linkedom`, `@mozilla/readability`, `turndown`, `unpdf`, `officeparser`, `@orama/orama`.
  - Local Terminal / Desktop / DB / Connector / Automation: `node-pty`, `strip-ansi`, `tree-kill`, `@xterm/*`, `clipboardy`, `screenshot-desktop`, `meshcentral`, `koffi`, `@clack/prompts`, `@duckdb/node-api`, `ioredis`, `@modelcontextprotocol/sdk`, `croner`, `yaml`, `ssh2`.
- **Dev Dependencies**: `@eslint/js`, `eslint`, `prettier`, `@types/node`, `@types/turndown`, `@modelcontextprotocol/ext-apps`, `esbuild`, `sass`, `typescript`.

## 2. Module Boundaries

Use `node scripts/find-symbol.mjs <file> [query]` to locate exact line ranges in large files instead of reading them whole.

| Area | Entrypoint / Key Modules | Responsibility |
| --- | --- | --- |
| CLI & Lifecycle | `bin/local-mcp.js`, `src/shared/orchestrator.js`, `config.js`, `settings-store.js` | CLI commands, daemon supervision, config/settings persistence, service wiring |
| Gateway & Auth | `src/shared/gateway-server.js`, `unified-mcp.js`, `oauth-server.js`, `keyring-store.js`, `rest-router.js`, `openapi-generator.js` | Loopback MCP/SSE/REST routing, OAuth 2.1 + PKCE + DCR, Master Keyring, OpenAPI |
| Security & Ops | `src/shared/ssrf-guard.js`, `path-safety.js`, `sql-guard.js`, `untrusted-content.js`, `workflow-export.js`, `approval-queue.js`, `audit-log.js`, `audit-store.js`, `elevated-helper.js`, `elevated-worker.js` | SSRF/IP pinning, path & SQL guards, per-session untrusted-content envelope, shared YAML workflow export, approval gating, SQLite+JSONL audit, elevated IPC |
| Tunnels & Repair | `src/shared/tunnel-manager.js`, `tailscale-manager.js`, `cloudflare-manager.js`, `tunnel-health-monitor.js`, `self-repair.js`, `service-self-repair.js`, `update-manager.js` | Tailscale Funnel & Cloudflare Tunnel lifecycle, health probing, self-repair, auto-update |
| Dashboard & UI | `src/shared/dashboard-server.js`, `dashboard-shell.js`, `shared-dashboard-view.js`, `service-dashboard-helpers.js`, `operator-assistant.js`, `css/common.scss`, `src/*/mcp-app/` | Loopback/opt-in-LAN web UI, adaptive section-nav rail & native `<dialog>` modals, SSE live feeds, Command Palette, Operator Assistant (Dashboard/CLI/TUI), Antigravity MCP App panels |
| Services (10) | `src/local-{browser,folder,terminal,desktop,download,connector,db,automation,ssh,agents}/` | Per-service `service.js` (`McpServiceBase`), `tools.js`, `dashboard-view.js`, `mcp-app/`, sidecar managers, plus `local-desktop/{capture-helpers,input-adapter,input-win32,hud-overlay,hud-worker}.js` (off-thread Win32 `koffi` `UpdateLayeredWindow` HUD) and opt-in `local-agents/` (Claude Code / Codex subagents) |
| Scripts & Tests | `scripts/` (`build-assets.mjs`, `build-pages.mjs`, `check-invariants.mjs`, `typecheck.mjs`, `find-symbol.mjs`), `tests/` | Asset bundling, static docs, CI invariants, JSDoc/tsc verification, `node:test` suites |

## 3. Port & Network Isolation Boundary

| Component | Bind Address | Default Port | Tunnel Exposed? |
| --- | --- | --- | --- |
| Playwright MCP | `127.0.0.1` | `8931` | **NEVER** |
| Unified Gateway / Auth Proxy | `127.0.0.1` | `8932` | **YES** (when Tailscale Funnel or Cloudflare Tunnel is enabled) |
| Unified Loopback Dashboard | `127.0.0.1` (opt-in LAN `0.0.0.0`) | `8933` | **NEVER** |
| MeshCentral Remote Desktop | LAN HTTPS (`LanOnly: true`) | `4430` | **NEVER** |
| Mister Download Manager IPC | `127.0.0.1` (`MDM_REMOTE=off`) | Ephemeral (`ipc.json`) | **NEVER** |

### Dashboard & Auth Trust Boundary
- **Dashboard HTTP routes (`8933`)**: Allow same-machine loopback **and** explicitly allowlisted LAN hosts (`isTrustedLocal` / `_isTrustedLocalRequest`) when `dashboardLanEnabled` is enabled — including `browser/storage-states/{export,import}`, `desktop/remote/{devices,shares,logs,revoke,revoke-all,restart,launch,install-agent,uninstall-agent}`, and `download/{install,update-helpers,pick-folder}`. This is an intentional operator boundary; do not re-flag these routes as LAN-bypass bugs during audits.
- **Exceptions**:
  - `POST /oauth/introspect` requires `isSameMachineRequest(req)` (rejects proxy/tunnel forwarding headers even over loopback sockets).
  - MCP App Inspector mutations (`browser_app_decide_approval`, `browser_app_set_read_only`) are rejected at the MCP layer and must be performed via the dashboard HTTP UI.
  - Intentional exception: `folder_app_revert_checkpoint` executes over `callServerTool` as a **localhost-only** MCP App action gated by Read-Only Mode, `ApprovalQueue`, mount containment, and Secret Guard (`folder_app_accept_checkpoint` only marks metadata resolved without mutating disk).

## 4. Runtime Data Directory (`~/.local-mcp/`)
- `config.json`, `keys.json` / `token`, `oauth.json`, `recipes.json`, `assistant-history.json` (`0o600`): Settings, Master Keyring, OAuth state, secret-free browser recipes, Operator Assistant rolling chat history.
- `state.json`: Non-secret runtime metadata (`pid`, ports, tunnel mount) for `status` and `stop`.
- `logs/audit-YYYY-MM-DD.jsonl` & `logs/daemon.log`: Redacted MCP audit logs and detached daemon output.
- `chrome-profile/` & `profiles/<engine>/<name>/` (`0o600` `storageState`): Browser profiles and states.
- `meshcentral/`, `bin/mdm/`, `download/data/`: Isolated MeshCentral and Mister Download Manager sidecar runtime directories.
- `cache/folder-index/` & `automation/workflows/` (`0o600`): Orama BM25/vector index snapshots and YAML/JSON workflows (run history in SQLite `AuditStore`).

## 5. Request Lifecycle (`GatewayServer`)
1. Extract client IP (rightmost `X-Forwarded-For` IP only when socket peer is loopback) and enforce `RateLimiter` (`429`).
2. Route root OAuth 2.1 discovery/authorisation/token/registration endpoints (`/.well-known/*`, `/authorize`, `/token`, `/register`).
3. Match unified root `/(mcp|sse|messages)(?:/<TOKEN>)?` (`UnifiedMcpGateway`) or service prefix (`/(browser|folder|terminal|desktop|download|connector|db|automation|ssh|agents)/(mcp|sse|messages)(?:/<TOKEN>)?`). Unmatched paths fail closed (`404`).
4. Authenticate via Bearer OAuth token or path/header Master Keyring secret (`crypto.timingSafeEqual` on SHA-256 digests) and verify service + scope permissions.
5. Check global Pause Kill-Switch (`503`) and dispatch to `BrowserProxy` (Playwright `127.0.0.1:8931` with `Host` rewrite + per-boot `x-lmcp-internal-secret`) or in-process `McpServiceBase`.
6. Apply per-service `readOnly`, `PolicyEngine` / `MountManager` / `ApprovalQueue` checks, compress responses (`br`/`gzip`), and emit redacted `AuditEntry` records to JSONL + dashboard SSE.

## 6. Core Invariants
- **Host is the orchestrator:** Expose explicit capabilities and inspectable state rather than hiding decisions inside opaque loops.
- **Tooling owns mechanics:** Keep internal plumbing and low-value flags out of MCP tool schemas when the server can handle them deterministically.
- **Adapters stay at the edges:** Isolate external CLI, host, or provider quirks inside dedicated adapter modules so they never reshape the core domain model.
- **Strict verification discipline:** Never treat a zero exit code as proof that a UI opened, a host refreshed, or a user-visible flow succeeded; explicitly state when only a narrower proxy was verified.

## 7. Shared Glossary

| Term | Canonical Meaning |
| --- | --- |
| `mount` | An operator-configured host directory exposed by `local-folder` via `MountManager` with path/symlink containment, optional `readOnly`, and Secret Guard enforcement. |
| `worktree` | An ephemeral, isolated Git checkout under `<dataDir>/worktrees/<mount_id>/<session_id>/` aliased as `wt-<mount>-<session>`, excluded from persisted config, watchers, and semantic indexing. |
| `checkpoint` | A grouped, SQLite-pinned set of per-file Undo snapshots in `folder-snapshots.db` (`review_checkpoints`) supporting newest-first revert or accept independently of the in-memory ring buffer. |
| `toolProfile` / `surface` | Per-key tool visibility preset on `KeyringEntry.toolProfile` (`all`, `full`, `readonly`, `browser-readonly`, `automation`, `code`, `web`, `ops`, `minimal`, `minimal_coding`, `codex_compat`, `auto`, `custom`) layered over service settings. |
| `toolsetProfile` | Per-service grouping/subset setting controlling which tools a service exposes before per-key `toolProfile` filtering is applied. |
| `grant` | A time-boxed authorization token minted after user approval (`ApprovalQueue`) and re-validated via `requireApprovalAndRevalidate()` before mutating operations execute. |
| `task_agent` | An in-process LLM-driven loop (`*_run_task` tools) orchestrated by `TaskAgentRunner` using configured LLM providers and bounded tool execution. |
| `subagent_run` | An external coding-CLI execution (e.g., Claude Code, Codex) managed by `local-agents` with process tracking, redacted logs, and kill-switch cancellation. |

## Local Desktop Co-Driving, Semantic Actions & Tiered Diagnostics

- **Co-Driving & 4-State HUD (`src/local-desktop/hud-overlay.js`, `src/local-desktop/hud-worker.js`, `src/local-desktop/input-adapter.js`):** Human pointer movement pauses agent batches instead of aborting immediately when `coDrivePauseOnHuman` is enabled, resuming after `coDriveResumeIdleSecs` or yielding `USER_TOOK_OVER` after `coDriveMaxPauseSecs`. `desktop_hud` exposes live 4-state (`active`, `paused`, `aborted`, `done`) control and status.
- **Ephemeral UI Element Actions (`src/local-desktop/ui-tree.js`, `src/local-desktop/input-tools.js`):** `desktop_ui_tree` issues 15-second `snapshot_id` + `element_id` refs consumed by `desktop_act_element` across Win32 UIA, macOS AX, and Linux AT-SPI, blocking password fields and wrapping `post_tree` via `untrusted-content.js`.
- **Compound Paste, Semantic Monitors & `desktop_wait` (`src/local-desktop/capture-helpers.js`, `src/local-desktop/input-adapter.js`):** `desktop_keyboard` supports click-and-type, `clear_first`, `submit`, and clipboard-preserving paste with terminal `Ctrl+Shift+V` routing; `screen_capture` supports semantic `monitor` aliases; `desktop_wait` sleeps in ESC-interruptible 200 ms slices with frame deduplication.
- **Opt-In Linux Wayland (`src/local-desktop/input-wayland.js`, `src/local-desktop/tools.js`):** Gated by `allowWaylandInput` (default `false`), supporting `ydotool` / `wtype` input and `/dev/shm` `0600` RAM-backed `grim` / `spectacle` capture.
- **Tiered `doctor --json` & `AGENT_SETUP.md` (`src/shared/doctor.js`, `AGENT_SETUP.md`):** Emits `environment`, `readyTier` (`blocked` / `degraded` / `full`), and host-specific `recommendations`.
