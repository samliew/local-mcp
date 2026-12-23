# Architecture & Technical Specification

## 1. Technology Stack
- **Runtime**: Node.js 22+ native ES Modules (`"type": "module"`), pure ES6+ JavaScript with `// @ts-check` and strict JSDoc types.
- **Runtime Dependencies**:
  - `@playwright/mcp`, `sharp`, `uqr`, `open`, `systray2`, `node-notifier`, `idiomorph` (Browser, gateway UI morphing, media, tray & desktop UX).
  - `@parcel/watcher`, `@vscode/ripgrep`, `tinyglobby`, `ignore`, `diff`, `linkedom`, `@mozilla/readability`, `turndown`, `unpdf`, `officeparser` (Local Folder live mount watching, search, editing, PDF/Office document extraction & web extraction).
  - `node-pty`, `strip-ansi`, `tree-kill`, `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-search`, `@xterm/addon-web-links`, `@xterm/addon-webgl` (Local Terminal PTY management & Live Terminal dashboard).
  - `clipboardy`, `screenshot-desktop`, `meshcentral`, `koffi` (Local Desktop clipboard, screen capture & integrated remote desktop sidecar).
  - `@clack/prompts` (interactive `local-mcp init` CLI wizard), `@duckdb/node-api` & `ioredis` (Local DB DuckDB & Redis drivers), `@orama/orama` (Local Folder hybrid BM25/vector search), `@modelcontextprotocol/sdk` (Local Connector external MCP server federation), `croner` & `yaml` (Local Automation cron scheduler & YAML workflows).
  - `typescript` (pinned for runtime/tooling checks alongside dev tooling).
- **Native Node.js Core**: `node:http`, `node:zlib` (Brotli/Gzip), `node:crypto` (SHA-256 + `timingSafeEqual`), `node:fs/promises`, `node:sqlite`, `node:test`.
- **Dev Dependencies**: `@eslint/js`, `eslint`, `prettier`, `@types/node`, `@types/turndown`, `@modelcontextprotocol/ext-apps`, `@modelcontextprotocol/sdk`, `esbuild`, `sass`.

## 2. Directory Architecture

```text
/
|-- .github/workflows/ci.yml        # Ubuntu + Windows Node 22 & 24 CI
|-- .githooks/pre-commit            # Opt-in pre-commit hook (typecheck + lint)
|-- bin/local-mcp.js                # Unified CLI entrypoint
|-- scripts/
|   |-- build-assets.mjs            # Bundles all 9 MCP App HTMLs + Xterm/Idiomorph + compiles shared SCSS (`--check` in CI)
|   |-- build-pages.mjs             # Builds GitHub Pages static docs (`index.html`, `llms.txt`, `sitemap.xml`, `robots.txt`)
|   |-- patch-meshcentral.mjs       # `postinstall` compatibility patch for MeshCentral optional deps
|   |-- setup-mdm.mjs               # Idempotent checksum-verified portable MDM installer (`npm run setup:mdm`)
|   |-- setup-meshcentral.mjs       # Idempotent MeshCentral bootstrap & config sync (`npm run setup:meshcentral`)
|   `-- typecheck.mjs               # Zero-dep // @ts-check, import, and JSDoc verifier
|-- spec/                           # requirements.md, architecture.md, rules.md, task.md, context.md
|-- src/
|   |-- shared/
|   |   |-- css/common.scss         # Single shared dashboard stylesheet (compiled to dist/common.css)
|   |   |-- api-docs-catalog.js     # Machine-readable catalog of all loopback Dashboard `/api/*` endpoints (enforced by CI route-parity test)
|   |   |-- approval-queue.js       # Interactive operator approval queue
|   |   |-- audit-formatter.js      # Shared Audit Log 7-column renderer, tool-aware JSON summaries, and payload modal script
|   |   |-- audit-log.js            # Ring buffer, daily JSONL persistence, CSV/JSONL export, SSE, redaction, argsPayload, pre-parsed RPC summary
|   |   |-- audit-store.js          # `node:sqlite` WAL audit persistence with optional FTS5 search & automatic LIKE fallback
|   |   |-- client-config-generator.js # OS-aware MCP client config generator (`local-mcp client-config`)
|   |   |-- cloudflare-manager.js   # Cloudflare Tunnel quick/named lifecycle
|   |   |-- config.js               # CLI > env > config.json > defaults resolution
|   |   |-- cursor.js               # Shared opaque pagination cursor helpers
|   |   |-- dashboard-api-docs.js   # Reusable Dashboard API Reference parts (`renderApiDocsParts()`, embedded in `/hub?tab=api`)
|   |   |-- dashboard-clipboard.js  # Shared client-side clipboard helper (`window.lmcpCopyText` / `window.lmcpCopyWithToast` with `execCommand` + `<dialog open>` fallback)
|   |   |-- dashboard-command-palette.js # `Ctrl+K` / `Cmd+K` Command Palette overlay & fuzzy matcher
|   |   |-- dashboard-datetime.js   # Shared SSR + client-side local-browser-time formatter (`renderLocalTimestampAttrs()`, `window.lmcpFormatLocalDateTime`, `window.lmcpLocalizeTimestamps`)
|   |   |-- dashboard-hub.js        # Unified Developer Hub (`/hub`: Documentation `README.md`, API Reference, Tool Playground)
|   |   |-- dashboard-playground.js # Reusable MCP Tool Playground parts (`renderPlaygroundParts()`, embedded in `/hub?tab=playground`)
|   |   |-- dashboard-server.js     # Hardened HTTP + SSE control/API/QR server (`127.0.0.1:8933`, opt-in LAN `0.0.0.0` with IP/CIDR allowlist)
|   |   |-- dashboard-shell.js      # Shared HTML shell, nav switcher, global banners, `maskConnectorUrl()`
|   |   |-- dashboard-ui.js         # Local Browser dashboard view (`/browser`)
|   |   |-- desktop-tray.js         # System tray controller (`systray2`)
|   |   |-- force-stop.js           # Cross-platform hidden process-tree teardown & port-cleanup helpers
|   |   |-- doctor.js               # Environment, tunnel, port, Playwright, LLM diagnostics
|   |   |-- gateway-server.js       # Root OAuth 2.1 + multi-service HTTP/SSE gateway (`127.0.0.1:8932`)
|   |   |-- init-wizard.js          # Interactive `@clack/prompts` onboarding wizard (`local-mcp init`)
|   |   |-- keyring-store.js        # Master Keyring (`lmcp_…` keys, masking, scopes, services)
|   |   |-- llm-providers.js        # Auto-detect 14 local runners + 6 cloud providers, per-service fallback chains
|   |   |-- llm-secrets-store.js    # LLM API keys backed by `config.json` + env precedence
|   |   |-- elevation.js            # Shared cross-platform elevation helper (`isElevated`, `isInteractiveSession`, `runElevated` UAC/`sudo -n`/`pkexec`/`osascript`, escaping)
|   |   |-- markdown-renderer.js    # Zero-dependency XSS-safe GFM Markdown-to-HTML renderer with `mtimeMs` cache for `README.md`
|   |   |-- mcp-app/                # Control Center MCP App (`app.js`, `template.html`, `control-center.html`)
|   |   |-- mcp-app-base.css        # Shared MCP App base stylesheet using Antigravity host CSS variables
|   |   |-- mcp-app-shell.js        # Shared `@modelcontextprotocol/ext-apps` bootstrap, `canMutate()`, tabs & DOM helpers
|   |   |-- mcp-service-base.js     # Shared MCP protocol base (`McpServiceBase`, `registerUiResource()`, `isLocalhost`/`toolProfile` context, compression, negotiation)
|   |   |-- mcp-transport.js        # Shared SSE session manager with idempotent close & backpressure handling
|   |   |-- notifier.js             # Throttled desktop toast wrapper
|   |   |-- oauth-server.js         # OAuth 2.1 + PKCE + DCR provider
|   |   |-- openapi-generator.js    # Dynamic OpenAPI 3.1 schema generator from live MCP tools
|   |   |-- orchestrator.js         # Full runtime composition, service registry, state.json, shutdown
|   |   |-- path-safety.js          # Shared `validateMountPathSafety()` blocklist (re-exported by `mount-manager.js`)
|   |   |-- perf.js                 # Shared `LruCache` and `Semaphore`
|   |   |-- preset-runner.js        # Shared allowlisted preset & concurrent check executor (`buildScrubbedEnv`, `resolvePresetExecSpec`, `runPresetProcess`, `runChecksBatch`)
|   |   |-- process-registry.js     # Central subprocess registry (`ProcessRegistry`, `processRegistry`) persisted to `state.json` and swept on stop/restart/`stop.bat`
|   |   |-- rate-limiter.js         # Per-IP failed-auth sliding window (429 lockout)
|   |   |-- rest-router.js          # Opt-in `/<svc>/openapi.json` & `/<svc>/call` REST router
|   |   |-- schemas.js              # Zod validation helpers & `jsonSchemaToZod()` runtime schema derivation
|   |   |-- self-repair.js          # Bounded startup self-repair, TOCTOU-safe port-conflict resolver (`resolvePortConflict`), tunnel renewal & build-error markers
|   |   |-- service-self-repair.js  # Per-service deep self-repair runners for all 8 services (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`, `db`, `automation`)
|   |   |-- service-dashboard-helpers.js # Shared Telemetry, Screenshot Gallery, Connection/QR, Setup Guide, Tool Toggles, Task Agent Fallback UI, Audit UI
|   |   |-- service-plugin.js       # Service registry & health status contract
|   |   |-- settings-store.js       # Atomic persistent `~/.local-mcp/config.json` store (incl. per-service `taskAgent`)
|   |   |-- shared-dashboard-view.js# Shared Settings, Local/Cloud LLM Providers & Multi-Service Overview (`/`)
|   |   |-- sql-guard.js            # Lexer-based read-only SQL classifier & identifier quoting
|   |   |-- ssrf-guard.js           # Shared IPv4/IPv6/DNS SSRF guard, `pinnedFetch` & `pinnedProbe`
|   |   |-- startup-installer.js    # Windows Startup autostart installer
|   |   |-- tailscale-manager.js    # Tailscale Funnel inspection, conflict guard & surgical `off`
|   |   |-- task-agent-runner.js    # Shared bounded LLM tool-calling loop & single-turn vision/text runner
|   |   |-- telemetry.js            # Latency p50/p95, bandwidth savings, tool counts
|   |   |-- tray-manager.js         # Per-service tray coordinator
|   |   |-- tunnel-health-monitor.js# Quick-Tunnel HTTP liveness prober & exponential backoff recovery
|   |   |-- tunnel-manager.js       # Unified Tailscale / Cloudflare tunnel abstraction
|   |   |-- tunnel-setup.js         # Interactive `local-mcp tunnel setup` Named Tunnel wizard
|   |   |-- tui/                    # Terminal UI (`index.js`, `client.js`, `ansi.js`, `views/*`)
|   |   |-- unified-mcp.js          # Root `/mcp` aggregator across all enabled & authorized services
|   |   |-- webhook-notifier.js     # Opt-in Alert Webhooks (`ntfy`, Discord, Telegram, HMAC-SHA256 generic) with SSRF & cooldown guards
|   |   |-- worker-pool.js          # `piscina` CPU worker pool with zero-copy `transferList` support
|   |   `-- workers/                # `cpu-worker.js`, `data-worker-tasks.js`, `pdf-worker-tasks.js` (offloaded PDF/Office/tabular/ZIP/AST tasks)
|   |-- local-browser/
|   |   |-- aria-resolver.js        # ARIA tree parser, semantic matcher & zero-LLM fast-path compiler
|   |   |-- browser-agent.js        # `browser_run_task` & `browser_batch_steps`
|   |   |-- browser-proxy.js        # Playwright MCP authenticating proxy & SSE rewriter
|   |   |-- humanize.js             # Behavioral timing, Bezier mouse & notch scroll
|   |   |-- mcp-app/                # SEP-1865 Inspector MCP App (`app.js`, `template.html`, `inspector.html`)
|   |   |-- mcp-transform.js        # Capability injection, Read-Only filter, `sharp` optimization
|   |   |-- playwright-manager.js   # Local `@playwright/mcp` launcher & auto-restart
|   |   |-- policy-engine.js        # Browser Read-Only, SSRF & domain allow/block guardrails
|   |   |-- recipe-store.js         # Secret-free self-healing semantic recipe LRU cache
|   |   `-- service.js              # `LocalBrowserService` plugin wrapper
|   |-- local-folder/
|   |   |-- cursor.js, perf.js      # Re-exports from `src/shared/`
|   |   |-- dashboard-view.js       # `/folder` dashboard view
|   |   |-- folder-picker.js        # Native OS folder picker helper
|   |   |-- mount-manager.js        # Multi-root path validation & symlink guard
|   |   |-- mount-watcher.js        # `@parcel/watcher` recursive mount watcher & bounded file index
|   |   |-- prompts.js, resources.js# MCP prompts & filesystem resources
|   |   |-- mcp-app/                # Local Folder & Mounts MCP App (`app.js`, `template.html`, `panel.html`)
|   |   |-- secret-guard.js         # Sensitive file/pattern redaction & blocking
|   |   |-- semantic-index.js       # Orama BM25 + optional binary `.vec` vector hybrid search index
|   |   |-- service.js              # `LocalFolderService` (`extends McpServiceBase`)
|   |   |-- snapshot-store.js       # Pre-edit file snapshots & rollback
|   |   |-- task-agent.js           # `folder_run_task` & `folder_review_diff`
|   |   `-- tools/                  # `fs-tools.js`, `git-tools.js` (+ `git_inspect`), `code-intel.js` (`file_outline`, `read_symbol`, `ast_search`, `ast_replace`), `doc-tools.js` (`read_document` PDF/Office), `data-tools.js` (`data_inspect`, `data_query`), `pdf-tools.js` (`pdf_inspect_form`, `pdf_fill_form`, `pdf_merge`, `pdf_stamp`), `batch-tools.js` (`batch_edit`, `batch_search`, parallel `read_slices`, `batch_stat`, `list_directories`, `batch_file_ops`), `preset-shell-tools.js` (`folder_run_preset`, `folder_create_preset`, `folder_run_checks`, shell/jobs), `web-tools.js`, `output-schemas.js`
|   |-- local-terminal/
|   |   |-- dashboard-view.js       # `/terminal` dashboard view (incl. `#sec-terminal-presets` Command Presets card)
|   |   |-- mcp-app/                # Local Terminal MCP App (`app.js`, `template.html`, `panel.html`; `hideFloatingComposer`)
|   |   |-- pty-manager.js          # `node-pty` + `spawn` fallback, `strip-ansi`, `tree-kill`
|   |   |-- service.js              # `LocalTerminalService` (`extends McpServiceBase`)
|   |   |-- task-agent.js           # `terminal_run_task`, `terminal_watch_until`, `terminal_diagnose_failure`
|   |   `-- tools.js                # `terminal_list/read/read_batch/create/write/resize/kill/exec/exec_batch`, `terminal_run_preset`, `terminal_create_preset`, `terminal_run_checks`
|   |-- local-desktop/
|   |   |-- dashboard-view.js       # `/desktop` dashboard view (`#sec-desktop-meshcentral`, Overview card, Setup Guide)
|   |   |-- mcp-app/                # Local Desktop & Remote Access MCP App (`app.js`, `template.html`, `panel.html`)
|   |   |-- meshagent-installer.js  # Loopback-only MeshAgent `-fullinstall`/`-fulluninstall` via `elevation.js`, `realpath` containment & manual guidance
|   |   |-- remote-desktop-doctor.js # Deep MeshCentral/MeshAgent self-repair doctor (config/key/0600, Tailscale TLS, port `4430`, elevated service start/install)
|   |   |-- meshcentral-manager.js  # Supervised MeshCentral child process, revoke-on-stop & crash backoff
|   |   |-- meshctrl-client.js      # Safe `meshctrl.js` wrapper (host-pinned node resolution, 2s `listDevices` cache, Host allowlist, CLI flag guards, redaction)
|   |   |-- remote-desktop-tools.js # 13 MeshCentral remote desktop MCP tools (`remote_desktop_*`, `readOnlyAllowed` kill switches, SSRF/power gates)
|   |   |-- service.js              # `LocalDesktopService` (`extends McpServiceBase`, power visibility & URL audit redaction)
|   |   |-- task-agent.js           # `desktop_analyze_screen`, `desktop_watch_screen`, `clipboard_transform`, `remote_desktop_guided_handoff`, `remote_desktop_diagnose`
|   |   `-- tools.js                # `clipboard_read/write`, `screen_displays/capture`, warm-pooled `screen_ocr`, `active_window`, `window_list/focus/resize`, `desktop_snapshot`, `window_batch_manage`
|   |-- local-download/
|   |   |-- archive.js              # Cross-platform pure-JS ZIP + verbose `tar -tvf` safe archive inspection & extraction
|   |   |-- dashboard-view.js       # `/download` dashboard view (Setup Guide, Overview, Downloads & Queue, Sidecar & Logs, Security, Task Agent, Audit)
|   |   |-- mcp-app/                # Local Download Queue MCP App (`app.js`, `template.html`, `panel.html`)
|   |   |-- mdm-client.js           # Native `node:net` TCP JSON-line IPC client (`MdmIpcClient`) & bounded/streaming JSON CLI runner (`MdmCliClient`)
|   |   |-- mdm-installer.js        # Checksum-verified (`SHA256SUMS.txt`) portable MDM downloader, binary resolver & `--self-check`
|   |   |-- mdm-manager.js          # Headless MDM sidecar process supervisor (`MdmManager`, orphan recovery, redacted logs, crash backoff)
|   |   |-- policy.js               # SSRF/redirect pre-resolution, FTP/magnet gates, folder confinement, disk floor & audit URL redaction
|   |   |-- service.js              # `LocalDownloadService` (`extends McpServiceBase`, non-blocking start, kill-switch limiter isolation)
|   |   |-- task-agent.js           # Autonomous `download_run_task` LLM sub-agent over safe download tools
|   |   `-- tools.js                # 20 core, synthetic & batch MCP tools (`download_*`, `download_probe_batch`, `download_control_batch`, `readOnlyAllowed` kill switches, `ApprovalQueue`)
|   |-- local-connector/
|   |   |-- connection-store.js     # Connection profiles (HTTP/GraphQL/webhook + external `mcp` servers), Saved Actions, OAuth/API-key metadata
|   |   |-- dashboard-view.js       # `/connector` dashboard view (Connections, External MCP Servers, Presets, OAuth 2.0, Saved Actions, Security, Task Agent, Audit)
|   |   |-- http-client.js          # Origin-locked HTTP/GraphQL/webhook client with cross-origin auth-header stripping & secret scrubbing
|   |   |-- mcp-app/                # Local Connector MCP App (`app.js`, `template.html`, `panel.html`)
|   |   |-- mcp-federation.js       # `McpFederationManager` (`mcp-stdio` & `mcp-http`, SSRF/self-federation guards, `ProcessRegistry`, idle teardown)
|   |   |-- mcp-federation-tools.js # `connector_mcp_list/inspect/refresh/call` & dynamic `mcp_<slug>_<toolName>` projection
|   |   |-- oauth.js                # OAuth 2.0 PKCE S256 & Client Credentials flow manager with single-flight refresh
|   |   |-- policy.js               # Path-traversal & GraphQL fail-closed mutation detection, cached glob allowlists & bounded `TokenBucketLimiter`
|   |   |-- presets.js              # 12 built-in service connector presets
|   |   |-- service.js              # `LocalConnectorService` (`extends McpServiceBase`, disabled by default)
|   |   |-- task-agent.js           # Autonomous `connector_run_task` LLM sub-agent
|   |   `-- tools.js                # Zod-validated MCP tools (HTTP/GraphQL/webhooks, Saved Actions & OAuth)
|   |-- local-db/
|   |   |-- connection-store.js     # Named SQLite/PostgreSQL/MySQL/DuckDB/Redis profiles, `blockedTables`, `redactedColumns` & write-only secrets
|   |   |-- dashboard-view.js       # `/db` dashboard view (Connections, Safety Limits, Tools, Telemetry, Audit)
|   |   |-- drivers/                # `driver-manager.js`, `sqlite-driver.js`, `postgres-driver.js`, `mysql-driver.js`, lazy `duckdb-driver.js` & `redis-driver.js`
|   |   |-- mcp-app/                # Local DB MCP App (`app.js`, `template.html`, `panel.html`)
|   |   |-- service.js              # `LocalDbService` (`extends McpServiceBase`, disabled by default)
|   |   `-- tools.js                # 10 Zod-validated MCP tools (`db_list_connections`, `db_test_connection`, `db_list_schemas`, `db_describe_table`, `db_query`, `db_explain`, `db_execute`, `db_export`, `db_redis_scan`, `db_redis_command`)
|   `-- local-automation/
|       |-- dashboard-view.js       # `/automation` dashboard view (Workflows, Audit-to-Macro Builder, Cron Schedules, Active & Recent Runs, Security, Tools, Audit)
|       |-- mcp-app/                # Local Automation MCP App (`app.js`, `template.html`, `panel.html`)
|       |-- scheduler.js            # `croner`-backed cron scheduler with timezone support, `lastScheduledSlot` dedupe & fail-closed unattended write gating
|       |-- schema.js               # Zod schemas and YAML/JSON workflow parser/serializer
|       |-- service.js              # `LocalAutomationService` (`extends McpServiceBase`, disabled by default)
|       |-- template-engine.js      # Safe `{{ inputs.* }}` / `{{ steps.* }}` / `{{ trigger.* }}` evaluator (no `eval`, prototype-pollution blocked)
|       |-- tools.js                # 8 Zod-validated MCP tools (`automation_workflow_list/dry_run/run/history`, `automation_schedule_list/toggle`, panel tools) + dynamic `macro_<id>`
|       |-- workflow-runner.js      # Topological DAG executor with static scope-union preflight, aggregated `ApprovalQueue` & unforgeable in-process grants
|       `-- workflow-store.js       # Atomic `0o600` YAML/JSON workflows under `automation/workflows/` + SQLite `workflow_runs` in `AuditStore`
`-- tests/
    |-- helpers/                    # Shared test utilities (`test-utils.js`)
    |-- shared/                     # Shared gateway, auth, UI, Command Palette, onboarding, client-config, TUI, tunnel & orchestrator suites
    |-- local-browser/              # Browser proxy, agent, humanize, MCP app & policy suites
    |-- local-folder/               # Folder, SDK conformance, batch/preset, wave2, hybrid/semantic search, picker & mount-watcher suites
    |-- local-terminal/             # Terminal, PTY manager & tools suites
    |-- local-desktop/              # Desktop, MeshCentral setup/manager/dashboard, native input, synthetic tools & E2E suites
    |-- local-download/             # MDM installer, client, manager, download tools & dashboard suites
    |-- local-connector/            # Connection store, policy, HTTP client, OAuth, tools & external MCP federation suites
    |-- local-db/                   # Connection store, SQLite, DuckDB, Redis & service tools suites
    |-- local-automation/           # Workflow store, DAG runner, cron scheduler & service/tools suites
    |-- security/                   # Adversarial, code-review & regression suites
    `-- integration/                # Opt-in live integration suites (`playwright-mcp.test.js`, `local-download.test.js` via `npm run test:integration`)
```

## 3. Port & Network Isolation Boundary

| Component | Bind Address | Default Port | Tunnel Exposed? |
|-----------|--------------|--------------|-----------------|
| Playwright MCP | `127.0.0.1` | `8931` | **NEVER** |
| Unified Gateway / Auth Proxy | `127.0.0.1` | `8932` | **YES** (when Tailscale Funnel or Cloudflare Tunnel is enabled) |
| Unified Loopback Dashboard | `127.0.0.1` (opt-in LAN `0.0.0.0`) | `8933` | **NEVER** |
| MeshCentral Remote Desktop | LAN HTTPS (`LanOnly: true`) | `4430` | **NEVER** |
| Mister Download Manager IPC | `127.0.0.1` (`MDM_REMOTE=off`) | Ephemeral (`ipc.json`) | **NEVER** |

## 4. Runtime Data Directory (`~/.local-mcp/`)
- `config.json` (`0o600`): Persistent settings, service configs, presets, and `agentSecrets`.
- `keys.json` / `token` (`0o600`): Master Keyring keys (`lmcp_…`) and legacy path-token store.
- `oauth-clients.json` (`0o600`): Registered OAuth 2.1 clients and active tokens.
- `recipes.json` (`0o600`): Secret-free semantic browser recipe cache.
- `state.json`: Non-secret runtime metadata (`pid`, ports, tunnel mount) for `status` and `stop`.
- `logs/audit-YYYY-MM-DD.jsonl` & `logs/daemon.log`: Redacted MCP audit logs and detached daemon output.
- `chrome-profile/`: Managed Chromium user data directory when Browser runs in `profile` mode.
- `profiles/<engine>/<name>/` & `profiles/<engine>/states/<name>.json` (`0o600`): Named per-engine browser profiles and Secret-Guard-protected `storageState` files (default Chrome profile remains `chrome-profile/`; `cdp` mode attaches externally via loopback-only CDP without killing the user browser, and `stealthPreset: "reduced-fingerprint"` adds Chromium automation-signal reduction).
- `meshcentral/`: Local MeshCentral runtime directory (`meshcentral-data/config.json`, `meshcentral-data/meshcentral.db`, owner-only `meshcentral-data/mcp-loginkey.txt`, `meshcentral-files/`, and `meshcentral-backups/`).
- `bin/mdm/`: Managed portable Mister Download Manager binaries (`misterdownloadmanager[.exe]`, `misterdownloadmanager-cli[.exe]`, `version.json`).
- `download/data/`: Isolated Mister Download Manager runtime state (`downloads.json`, `settings.json`, `ipc.json`, logs, helpers).
- `cache/folder-index/`: Optional Local Folder Orama BM25 JSON snapshots and binary `.vec` embedding sidecars (`<mountHash>.json` / `.vec`, `0o600`).
- `automation/workflows/`: Local Automation YAML/JSON workflow definitions (`0o600`; bounded execution history stored in SQLite `workflow_runs` in `AuditStore`).

## 5. Request Lifecycle (`GatewayServer`)
1. Extract client IP (rightmost `X-Forwarded-For` IP only when socket peer is loopback) and enforce `RateLimiter` (`429`).
2. Route root OAuth 2.1 discovery/authorization/token/registration endpoints (`/.well-known/*`, `/authorize`, `/token`, `/register`).
3. Match unified root `/(mcp|sse|messages)(?:/<TOKEN>)?` (via `UnifiedMcpGateway`) or service prefix (`/(browser|folder|terminal|desktop|download|connector|db|automation)/(mcp|sse|messages)(?:/<TOKEN>)?`). Unmatched paths fail closed (`404`).
4. Authenticate via Bearer OAuth access token or path/header Master Keyring secret (`crypto.timingSafeEqual` on SHA-256 digests) and verify service + scope permissions.
5. Check global Pause Kill-Switch (`503`) and dispatch to the target service (`BrowserProxy` → Playwright `127.0.0.1:8931` with `Host` rewrite and per-boot `x-lmcp-internal-secret`, or in-process `McpServiceBase` for Folder/Terminal/Desktop/Download/Connector/DB/Automation).
6. Apply per-service `readOnly`, `PolicyEngine` / `MountManager` / `ApprovalQueue` checks, compress responses (`br`/`gzip`), and emit redacted `AuditEntry` records to JSONL + dashboard SSE.
