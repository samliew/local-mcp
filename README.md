# Local MCP (`local-mcp`)

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENCE)
[![Documentation](https://img.shields.io/badge/docs-GitHub%20Pages-blue)](https://samliew.github.io/local-mcp/)
[![CI](https://github.com/samliew/local-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/samliew/local-mcp/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40samliew%2Flocal-mcp)](https://www.npmjs.com/package/@samliew/local-mcp)

[![Glama](https://glama.ai/mcp/servers/@samliew/local-mcp/badge)](https://glama.ai/mcp/servers/@samliew/local-mcp)
[![Local MCP](https://mcprush.com/badge/samliew-local-mcp/card.svg)](https://mcprush.com/to/samliew-local-mcp)

Expose private local capabilities — **browser**, **files**, **terminal**, **desktop**, **downloads**, **authenticated API/webhook & external MCP connectors**, **local databases**, **scheduled DAG automations**, and **managed SSH/SFTP** — to cloud and local AI clients (Claude Web, ChatGPT, Antigravity, Cursor) through one authenticated [MCP](https://modelcontextprotocol.io) gateway. Publish it over **Tailscale Funnel** or **Cloudflare Tunnel**, or keep it loopback-only, and watch everything from a live local dashboard.

## Contents

- [Screenshots](#screenshots)
- [Features](#features)
- [Tools](#tools)
- [Configuring LLMs for Task Agents](#configuring-llms-for-task-agents)
- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Connecting AI Clients](#connecting-ai-clients)
- [CLI Reference](#cli-reference)
- [Configuration & Data Locations](#configuration--data-locations)
- [Security Model](#security-model)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Screenshots

`local-mcp` ships with a live loopback dashboard (`http://127.0.0.1:8933`) so you can inspect active services, toggle Read-Only Mode or the kill-switch, test tools interactively, and browse the full control API before connecting an AI client.

### Unified Overview & Security Controls

Monitor every service at a glance, toggle **Global Read-Only** or **Pause Access**, switch between local-only and **Tailscale Funnel** / **Cloudflare Tunnel**, and jump anywhere with the **Command Palette** (`Ctrl+K`).

![Local MCP unified dashboard overview showing Security Posture, Access Gateway, Tailscale Funnel controls, and active services](https://raw.githubusercontent.com/samliew/local-mcp/main/docs/screenshots/dashboard-overview.png)

### Service Controls & Live Telemetry

Each service gets its own view (shown: **Local Folder**) with per-service Read-Only and Secret Guard status, lifecycle actions, Task Agent extras, and live request and latency telemetry.

![Local Folder service dashboard showing Read-Only posture, Secret Guard status, Extra Tools, and live telemetry](https://raw.githubusercontent.com/samliew/local-mcp/main/docs/screenshots/dashboard-folder.png)

### Interactive Tool Playground

Test any enabled MCP tool directly from `/hub?tab=playground` using auto-generated parameter forms and inspect the raw JSON response before wiring up an external client.

![Developer Hub Tool Playground executing the read_file tool with live JSON output](https://raw.githubusercontent.com/samliew/local-mcp/main/docs/screenshots/dashboard-playground.png)

### Built-in Dashboard API Reference

Browse, filter, and export all loopback control and telemetry endpoints from `/hub?tab=api`.

![Developer Hub API Reference listing categorized loopback control and telemetry endpoints](https://raw.githubusercontent.com/samliew/local-mcp/main/docs/screenshots/dashboard-api.png)

## Features

| Service | Highlights |
| --- | --- |
| **Local Browser** | Pinned `@playwright/mcp`; Bridge extension auto-detect (`mmlmfjhmonkocbjadbfplnigmagldckm`) with managed Chrome fallback; Read-Only Mode; SSRF/domain guardrails; ApprovalQueue; `sharp` screenshot optimization; behavioral humanization; self-healing recipes; LLM-driven `browser_run_task`. |
| **Local Folder** | Scoped multi-mount filesystem; ripgrep search; hybrid BM25 + optional vector semantic search (`Orama`); read-only `git` tools; code outline tools; safe `batch_edit`; web fetch to Markdown; preset shell commands; resources/prompts; snapshot rollback. |
| **Local Terminal** | Interactive PTY sessions (`node-pty`, `spawn` fallback); batch session reads & command execution; Command Presets; Read-Only Mode; ApprovalQueue (on by default; toggle **Disable ApprovalQueue** in `/terminal`). |
| **Local Desktop** | `clipboard_read`, `clipboard_write` (Read-Only gated), `screen_displays`, token-efficient `screen_capture` (region/active-window crop, cursor/grid overlays, frame deduplication), warm-pooled `screen_ocr`, `active_window`, `window_*`, `desktop_snapshot`, `window_batch_manage`, opt-in native input (`image`/`normalized_1000` coords, `ESC` kill-switch, `(0, 0)` corner failsafe, rate limit, Win32 click-through live HUD overlay), and integrated **MeshCentral** browser Remote Desktop (`remote_desktop_*`, one-click Launch & loopback-only MeshAgent install/uninstall). |
| **Local Download** | Headless **Mister Download Manager** sidecar (`npm run setup:mdm` or one-click loopback install); multi-connection HTTP(S)/FTP(S)/magnet downloads, SSRF + redirect pre-resolution, folder confinement, `yt-dlp`/`ffmpeg` media inspection & download, cross-platform safe `.zip`/`.tar.gz` inspection & extraction, `ApprovalQueue` gates, and `download_run_task`. |
| **Local Connector** | *(Disabled by default)* Authenticated REST/GraphQL APIs, OAuth 2.0 (PKCE S256 & Client Credentials), outbound webhooks, external MCP server federation (Streamable HTTP & opt-in `stdio`), 12 built-in presets, Saved Actions, origin lock, SSRF guards, secret scrubbing, and `connector_run_task`. |
| **Local DB** | *(Disabled by default)* Multi-engine local/remote database access for **SQLite** (`node:sqlite`), **PostgreSQL**, **MySQL**, **DuckDB** (Parquet/CSV/JSON analytics), and **Redis** (`db_redis_command`) with table/column redaction, read-only defaults, and `ApprovalQueue` write gates. |
| **Local Automation** | *(Disabled by default)* Cross-service topological DAG workflows with `{{steps.<id>.output}}` templating, `croner` cron schedules, overlap prevention, per-step read-only/approval enforcement, kill-switch gating, and bounded run history. |
| **Local SSH** | *(Disabled by default)* Managed SSH & SFTP (`ssh2`) with TOFU SHA-256 host-key pinning, `ProxyJump` chaining, `~/.ssh/config` import, multi-host fan-out (`ssh_exec_batch`), mount-confined SFTP transfers (10 MB cap, `~/.local-mcp` blocked), per-host remote-exposure opt-in, Read-Only Mode, and `ApprovalQueue` gates. |

Cross-cutting:

- **Gateway & tunnels**: one shared MCP gateway (`/mcp`) on `127.0.0.1:8932` with Streamable HTTP, Legacy SSE, and opt-in OpenAPI 3.1 / REST Action endpoints; Tailscale Funnel (conflict-checked, surgical teardown) or Cloudflare Tunnel (`cloudflared` quick/named); Brotli/Gzip.
- **Dual auth**: OAuth 2.1 + PKCE + Dynamic Client Registration, or URL + Token using scoped 256-bit keys (`lmcp_…`).
- **Antigravity MCP App Panels**: 10 self-contained `ui://` panels (`aux_pane` + `global` entrypoints) — **Local-MCP Control Center**, **Browser Inspector**, **Local Folder & Mounts**, **Local Terminal**, **Local Desktop & Remote Access**, **Local Download Queue**, **Local Connector**, **Local DB**, **Local Automation**, and **Local SSH**. Mutating controls are restricted to same-machine `localhost` callers when Read-Only Mode is off and the key profile is not `readonly`.
- **Dashboard** (`http://127.0.0.1:8933`, loopback by default with opt-in LAN IP/CIDR allowlist): Overview plus `/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`, `/automation`, `/ssh`, and Developer Hub (`/hub`: Docs, API Reference, Interactive Tool Playground); adaptive left section-navigation rail (collapsing to dots on medium screens and a mobile drawer), native `<dialog>` modals for secondary forms, global **Command Palette** (`Ctrl+K` / `Cmd+K`), **Simple / Advanced Mode** toggle (Simple by default; reveals telemetry, audit logs, per-tool toggles, and developer tabs on demand), MCP Client Config Generator, Per-Tool Access toggles, telemetry, pending approvals, kill-switch pause, searchable audit log, system tray, desktop notifications.

## Tools

### Unified Gateway

| Group | Tools |
| --- | --- |
| MCP App Panel | `lmcp_open_control_center`, `lmcp_control_center_get_state` (internal `app` state) |
| Same-machine Operator (`localhost` only) | `lmcp_operator_status`, `lmcp_decide_approval`, `lmcp_revoke_approval_grant`, `lmcp_update_settings`, `lmcp_set_service_enabled` |

### Local Browser

| Group | Tools |
| --- | --- |
| Core (Playwright MCP) | `browser_navigate`, `browser_navigate_back`, `browser_snapshot`, `browser_take_screenshot`, `browser_click`, `browser_hover`, `browser_drag`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_file_upload`, `browser_handle_dialog`, `browser_tabs`, `browser_wait_for`, `browser_console_messages`, `browser_network_requests`, `browser_evaluate`, `browser_resize`, `browser_pdf_save`, `browser_close` |
| Batch, visual diff & extraction | `browser_batch_steps`, `browser_inspect_page`, `browser_extract`, `browser_scroll_capture`, `browser_screenshot_diff` |
| Profiles, storage states & recipes | `browser_profile_list`, `browser_state_list`, `browser_state_save`, `browser_state_load`, `browser_state_export`, `browser_recipe_list`, `browser_recipe_run`, `browser_recipe_delete` |
| MCP App Panel | `browser_open_monitor`, `browser_app_get_state`, `browser_app_get_screenshot` |
| 🤖 Task agent | `browser_run_task` |

### Local Folder

| Group | Tools |
| --- | --- |
| Mounts & overview | `list_mounts`, `project_summary`, `list_directory`, `list_directories`, `get_file_info`, `batch_stat` |
| Read & search | `read_file`, `read_files`, `read_slices`, `read_document` (PDF/Office/Markdown/OCR), `find_files`, `search_files`, `batch_search`, `semantic_search`, `index_status`, `index_rebuild` |
| Structured data, archives & PDF | `data_inspect`, `data_query` (DuckDB/SQL over CSV/TSV/JSONL/XLSX/Parquet), `archive_list`, `pdf_inspect_form`, `pdf_fill_form`, `pdf_merge`, `pdf_split`, `pdf_stamp` |
| Code intelligence | `file_outline`, `read_symbol`, `ast_search`, `ast_replace` |
| Write & edit | `write_file`, `write_files`, `edit_file`, `apply_patch`, `batch_edit`, `batch_file_ops`, `create_directory`, `move_file`, `delete_file` |
| Git (read-only) | `git_status`, `git_diff`, `git_log`, `git_show`, `git_branches`, `git_inspect` |
| Shell & jobs | `folder_run_preset`, `folder_create_preset`, `folder_run_checks`, `execute_command`, `start_job`, `job_status`, `stop_job`, `list_jobs` |
| Web | `fetch_url` |
| MCP App Panel | `folder_open_panel`, `folder_app_get_state`, `folder_app_list_dir` |
| 🤖 Task agent | `folder_run_task`, `folder_review_diff` |

### Local Terminal

| Group | Tools |
| --- | --- |
| Sessions & batch | `terminal_create`, `terminal_list`, `terminal_read`, `terminal_read_batch`, `terminal_write`, `terminal_resize`, `terminal_signal`, `terminal_kill`, `terminal_exec`, `terminal_exec_batch` |
| Command Presets | `terminal_list_presets`, `terminal_run_preset`, `terminal_create_preset`, `terminal_delete_preset`, `terminal_run_checks` |
| MCP App Panel | `terminal_open_panel`, `terminal_app_get_state` |
| 🤖 Task agent | `terminal_run_task`, `terminal_watch_until`, `terminal_diagnose_failure` |

### Local Desktop

| Group | Tools |
| --- | --- |
| System & batch | `clipboard_read`, `clipboard_write`, `screen_displays`, `screen_capture`, `screen_ocr`, `active_window`, `window_list`, `window_focus`, `window_resize`, `desktop_snapshot`, `window_batch_manage` |
| Native input & co-driving (opt-in) | `desktop_cursor_position`, `desktop_mouse`, `desktop_keyboard` (with compound click-and-type, `clear_first`, `submit`, and clipboard-preserving paste), `desktop_input_batch`, `desktop_act_element` (ephemeral UI tree refs), `desktop_wait`, `desktop_hud` (4-state co-driving pause/resume HUD), semantic `monitor` selectors on `screen_capture`, and opt-in Linux Wayland (`ydotool`/`wtype` + RAM-backed `grim`/`spectacle`) |
| Remote Desktop (MeshCentral) | `remote_desktop_status`, `remote_desktop_devices`, `remote_desktop_inspect_host`, `remote_desktop_events`, `remote_desktop_share_create` (ApprovalQueue gated, 60m `desktop,files`, shell disabled), `remote_desktop_share_list` (metadata only), `remote_desktop_share_revoke` & `remote_desktop_revoke_all` (allowed in Read-Only mode), `remote_desktop_handoff` (ApprovalQueue gated), `remote_desktop_toast`, `remote_desktop_message`, `remote_desktop_open_url` (SSRF + ApprovalQueue gated), `remote_desktop_power` (opt-in OFF by default, ApprovalQueue gated) |
| MCP App Panel | `desktop_open_panel`, `desktop_app_get_state` |
| 🤖 Task agent | `desktop_analyze_screen`, `desktop_watch_screen`, `desktop_run_task` (opt-in vision-action loop, ApprovalQueue gated), `clipboard_transform`, `remote_desktop_guided_handoff` (ApprovalQueue gated), `remote_desktop_diagnose` |

### Local Download

| Group | Tools |
| --- | --- |
| Core MDM | `download_status`, `download_list`, `download_add`, `download_pause` (allowed in Read-Only mode), `download_resume`, `download_remove` (`ApprovalQueue` on `delete_files: true`), `download_queue_control` (`stop` allowed in Read-Only mode), `download_inspect_video`, `download_inspect_torrent` |
| Synthetic & batch workflows | `download_probe_url`, `download_probe_batch`, `download_wait_for`, `download_add_batch`, `download_and_wait`, `download_control_batch` (`ApprovalQueue` on `delete_files: true`), `download_retry_failed`, `download_cleanup`, `download_video`, `download_verify_checksum`, `download_schedule_set`, `download_throttle_set` (`UNSUPPORTED`), `download_transcribe` (`ApprovalQueue` gated), `download_inspect_archive`, `download_extract_archive` (`ApprovalQueue` gated) |
| MCP App Panel | `download_open_panel`, `download_app_get_state` |
| 🤖 Task agent | `download_run_task` (`ApprovalQueue` gated) |

### Local Connector

| Group | Tools |
| --- | --- |
| Connections & presets | `connections_list`, `connection_get`, `connection_presets_list`, `connection_add` (non-secret, `ApprovalQueue`), `connection_update`, `connection_delete`, `connection_toggle`, `connection_webhook_add`, `connection_test` |
| API, GraphQL & webhooks | `connection_call_api`, `connection_graphql`, `connection_paginate`, `connection_batch_call`, `connection_webhook_send` |
| Saved Actions & OAuth 2.0 | `connection_action_list`, `connection_action_run`, `connection_oauth_status`, `connection_oauth_start` |
| External MCP Federation | `connector_mcp_list`, `connector_mcp_inspect`, `connector_mcp_refresh`, `connector_mcp_call`, plus dynamic `mcp_<slug>_<toolName>` tools |
| MCP App Panel | `connector_open_panel`, `connector_app_get_state` |
| 🤖 Task agent | `connector_run_task` (`ApprovalQueue` gated) |

### Local DB

| Group | Tools |
| --- | --- |
| Read & inspect | `db_list_connections`, `db_test_connection`, `db_list_schemas`, `db_describe_table`, `db_query`, `db_explain` |
| Write, Redis & export | `db_execute` (`allowWrites` + `ApprovalQueue` SQL preview), `db_export` (CSV/JSON to `local-folder` mount), `db_redis_scan` (bounded read-only key scan), `db_redis_command` (read-only allowlist by default; writes require `allowWrites` + `ApprovalQueue`) |
| MCP App Panel | `db_open_panel`, `db_app_get_state` |

### Local Automation

| Group | Tools |
| --- | --- |
| Workflows & schedules | `automation_workflow_list`, `automation_workflow_dry_run`, `automation_workflow_run`, `automation_workflow_history`, `automation_schedule_list`, `automation_schedule_toggle`, plus dynamic `macro_<id>` tools |
| MCP App Panel | `automation_open_panel`, `automation_app_get_state` |

### Local SSH

| Group | Tools |
| --- | --- |
| Hosts & execution | `ssh_list_hosts`, `ssh_exec`, `ssh_exec_batch` (multi-host fan-out, Read-Only & `ApprovalQueue` gated) |
| SFTP & file transfer | `ssh_list_dir`, `ssh_read_file`, `ssh_upload_file`, `ssh_download_file` (confined to `Local Folder` mounts, 10 MB cap, `~/.local-mcp` blocked) |
| MCP App Panel | `open_ssh_panel`, `ssh_panel_state` |

## Configuring LLMs for Task Agents

Task-agent tools (🤖 above) use an LLM to plan and act. Each service owns its own **Task Agent** settings (enable, fallback behaviour, provider order), while **providers, models, and API keys are shared** and configured once on the dashboard Overview (`/`, **Shared → LLM Providers**).

**Supported providers**

| Type | Providers |
| --- | --- |
| Local (OpenAI-compatible, auto-detected on default ports) | LM Studio `:1234`, Ollama `:11434`, llama.cpp `:8080`, vLLM `:8000`, Jan `:1337`, LocalAI `:8081`, KoboldCpp `:5001`, TabbyAPI / Text Generation WebUI `:5000`, MLX LM `:8080`, Docker Model Runner, Foundry Local `:5272`, GPT4All `:4891`, Custom Local (any base URL) |
| Cloud | Google AI Studio (Gemini), Google Cloud Vertex AI (API key, OAuth token, or `gcloud auth application-default login`), OpenRouter, OpenAI, Anthropic, Custom Cloud (OpenAI-compatible) |

**Setup**

1. **Local**: start your runner and load a model. It is detected automatically; use **Custom Local** for other URLs (or `--agent-local-url <url>`).
2. **Cloud**: open the dashboard, enter the provider's API key, and pick a model. Keys are stored in `~/.local-mcp/config.json`.
3. Optionally pin a provider/model with `--agent-provider <id>` and `--agent-model <name>` (default provider is `auto`).
4. In each service's **Task Agent** section, enable the agent and adjust fallback order.

**Provider selection order**

1. The explicitly selected provider (if not `auto`).
2. Local runners in the configured local fallback order, then any other ready local runner.
3. Cloud providers in the configured cloud fallback order — only if **cloud fallback** is enabled for that service.

Disable the browser task agent with `--no-agent`, or any service's agent in the dashboard. Limit browser steps with `--agent-max-steps <n>`.

> Cloud fallback sends task context (page content, screenshots, terminal output) to a third party. Turn it off for sensitive work, or prefer local runners.

## Architecture

```mermaid
flowchart LR
    Client["AI client<br/>(Claude, ChatGPT, Cursor, ...)"] -->|HTTPS| Tunnel["Tailscale Funnel /<br/>Cloudflare Tunnel"]
    Tunnel -->|/mcp| Proxy["Auth gateway<br/>127.0.0.1:8932"]
    Local["Local client"] -->|/mcp| Proxy
    Proxy --> B["Local Browser<br/>(Playwright :8931)"]
    Proxy --> F["Local Folder"]
    Proxy --> T["Local Terminal"]
    Proxy --> D["Local Desktop"]
    Proxy --> DL["Local Download<br/>(MDM headless)"]
    Proxy --> CN["Local Connector<br/>(APIs, Webhooks & MCP)"]
    Proxy --> DB["Local DB<br/>(SQLite, PG, MySQL, DuckDB, Redis)"]
    Proxy --> AU["Local Automation<br/>(DAG Workflows & Cron)"]
    Proxy --> SSH["Local SSH<br/>(SSH & SFTP)"]
    Dash["Dashboard<br/>127.0.0.1:8933<br/>(never tunneled)"] -.manages.- Proxy
```

Every request is authenticated, rate-limited, checked against per-service policy, and audit-logged before reaching a service. See [`spec/architecture.md`](spec/architecture.md) for details.

## Prerequisites

- **Node.js ≥ 22.13** (CI verifies Node 22 & Node 24)
- **Chrome or Edge** (Local Browser)
- **Optional**: [Tailscale](https://tailscale.com) with Funnel enabled, or `cloudflared`, for public HTTPS access
- **Platform**: Windows, macOS, and Linux run in CI. `install-startup`/`uninstall-startup` (login autostart) are Windows-only; some desktop features may vary by OS.

## Installation

**From npm (recommended):**

```powershell
npx @samliew/local-mcp doctor   # verify Node, Playwright, sharp, Tailscale, and ports
# or install globally:
npm install -g @samliew/local-mcp
```

**From source:**

```powershell
git clone https://github.com/samliew/local-mcp.git
cd local-mcp
npm install
npm run build
npm run doctor   # verify Node, Playwright, sharp, Tailscale, and ports
```

## Quick Start

```powershell
npx @samliew/local-mcp start              # foreground: Gateway :8932, Dashboard :8933, Playwright :8931
npx @samliew/local-mcp start --no-funnel  # loopback only (no Funnel)
```

Or from a source checkout:

```powershell
npm start                 # foreground: Gateway :8932, Dashboard :8933, Playwright :8931
npm run start:local       # loopback only (no Funnel)
npm run start:daemon      # detached; logs to ~/.local-mcp/logs/daemon.log
npm run status
npm run stop
```

Then open the dashboard at <http://127.0.0.1:8933> to copy your Connector URL, choose the auth mode, and enable/disable services.

### Let your coding agent set this up

Paste this prompt into Claude Code, Codex, or Cursor:

```text
Set up local-mcp on this machine in safe localhost-only mode:
1. Run: npx @samliew/local-mcp init --yes --services folder,terminal --mounts "<workspace-path>" --tool-profile minimal_coding --json
2. Run: npx @samliew/local-mcp doctor --json --fix
3. Verify the JSON output shows ok: true and no critical failures, and confirm whether any existing headless commands (`local-mcp keys`, `local-mcp config`, `local-mcp audit`, `local-mcp logs`) are needed to inspect or adjust setup.
```

> **Note:** Non-interactive `init --yes` defaults to `local-only` (pass `--tunnel` explicitly to enable Tailscale Funnel), merges `--mounts` into existing mounts unless `--reset` is passed, and accepts `--surface` as an alias for `--tool-profile`.

## Connecting AI Clients

1. Start `local-mcp` with a tunnel enabled (omit `--no-funnel`), or use `start:local` for same-machine clients.
2. In the dashboard, copy the shared **Connector URL** (masked by default; click to reveal, or scan the QR code, which hides again after 30s).
3. Add it in your client as a remote MCP server:

| Auth mode | URL shape | Use when |
| --- | --- | --- |
| **URL Only (OAuth 2.1)** | `https://<host>/mcp` | Client supports OAuth discovery (`/.well-known/oauth-authorization-server`). |
| **URL + Token** | `https://<host>/mcp/<TOKEN>` | Client only accepts a URL. Tokens are scoped `lmcp_…` keys. |

All enabled services are exposed through the shared `/mcp` connector (with Legacy SSE available at `/sse` and `/messages`). Run `npm run token` to print the token and `npm run rotate-token` to rotate it (live-reloaded).

## CLI Reference

Run `node bin/local-mcp.js help` for the full list.

| Command | Purpose |
| --- | --- |
| `init` | Interactive onboarding wizard to pick services, folders, auth, tunnel & client config. |
| `client-config` | Generate or print MCP client JSON configs (Claude Desktop, Cursor, Windsurf, VS Code, Antigravity, generic). |
| `start` (default) | Launch Playwright, gateway, dashboard, and Funnel. |
| `status` | Show live status. |
| `doctor` | Diagnose environment, Playwright, sharp, Tailscale, ports (`--json` emits `environment`, `readyTier`, and `recommendations`; see [`AGENT_SETUP.md`](./AGENT_SETUP.md)). |
| `token` / `rotate-token` | Print or rotate the secret token. |
| `stop` | Stop gracefully and remove only our Funnel mount. |
| `restart` | Stop, rebuild assets, and restart the background daemon. |
| `update` | Check for and apply the latest Local MCP release, then restart. |
| `backup <subcmd>` | Export, inspect, or restore AES-256-GCM encrypted backups (`export` / `inspect` / `restore`). |
| `tunnel setup` | Interactive wizard to configure a Cloudflare Named Tunnel. |
| `tui` | Attach the Terminal UI to a running `local-mcp` daemon. |
| `install-startup` / `uninstall-startup` | Windows login autostart. |

Common `start` options:

| Option | Effect |
| --- | --- |
| `--daemon` | Run detached in the background. |
| `--no-funnel` | Stay local-only. |
| `--read-only` | Block mutating browser tools. |
| `--require-approval` | Hold high-risk tools in the Approval Queue. |
| `--allow-domain` / `--block-domain <pattern>` | Restrict or block navigation (repeatable). |
| `--extension` / `--isolated` / `--profile [dir]` / `--headless` | Browser mode. |
| `--proxy-port`, `--dashboard-port`, `--playwright-port` | Override ports (8932 / 8933 / 8931). |
| `--data-dir <dir>` | Custom runtime directory. |
| `--open`, `--no-tray`, `--no-notify` | Dashboard/UX toggles. |
| `--tui` | Launch the interactive Terminal UI in the foreground. |
| `--pick-folder` | Open the interactive Folder Navigator before starting. |
| `--enable-openapi` | Enable opt-in OpenAPI 3.1 / REST Action endpoints on all services. |
| `--tunnel-health-interval <s>` / `--no-tunnel-health-check` | Configure or disable Quick Tunnel HTTP health probing (default `30s`). |
| `--no-update-check` / `--update-check` | Disable or force-enable startup update checks. |

## Configuration & Data Locations

Runtime data lives in `~/.local-mcp/` (override with `--data-dir`).

| Path | Contents |
| --- | --- |
| `config.json` | Settings, including LLM provider secrets. |
| `keys.json` | Master Keyring (mode `0600`). |
| `recipes.json` | Learned browser recipes. |
| `logs/` | `daemon.log` and daily-rotated, secret-redacted JSONL audit logs. |
| `chrome-profile/` | Dedicated browser profile (`--profile`). |
| `meshcentral/` | Isolated MeshCentral runtime (`meshcentral-data/config.json`, owner-only `mcp-loginkey.txt`, `meshcentral-files/`, `meshcentral-backups/`, `installers/`). |
| `download/data/` | Isolated Mister Download Manager runtime (`downloads.json`, `settings.json`, `ipc.json`, logs, helpers). |
| `bin/` | Optional `cloudflared` and managed `mdm/` portable sidecar binaries (`npm run setup:mdm`). |
| `cache/folder-index/` | Optional Local Folder Orama BM25 JSON snapshots and binary `.vec` embedding sidecars (`0600`). |
| `automation/workflows/` | Local Automation YAML/JSON workflow definitions (`0600`; run history stored in SQLite `workflow_runs`). |

> **Optional headless CDP sidecar (`headlessCdpEndpoint`):** Lightweight text-only scraping (`engine: "cdp-headless"`) can opt into a user-installed headless CDP browser binary bound strictly to loopback (`127.0.0.1`, `::1`, or a local Unix socket). External engines are installed and managed separately by the user, preserving `local-mcp`'s MIT licence.

Precedence: CLI flags > `LOCAL_MCP_*` / `LBM_*` environment variables > `config.json` > defaults.

## Security Model

- **Fail closed**: unmatched paths, bad tokens, missing scopes, or foreign origins return `401`/`403`.
- **Constant-time key checks**: SHA-256 with `crypto.timingSafeEqual`.
- **Rate limiting**: per-IP lockout after repeated auth failures (default 20 / 60s, 5m lockout).
- **Loopback-only dashboard**: never tunneled; strict `Host` and `Origin`/`Sec-Fetch-Site` checks (optional LAN binding gated by an explicit IP/CIDR allowlist).
- **Service guardrails**: SSRF/domain controls, per-session `<untrusted-page-content>` wrapping with hidden-text stripping, CSS selector oracle guard, length-only form-input audit redaction, opt-in egress ad/tracker filtering, granular capability scopes (`inspect`/`interact`/`eval`/`storageWrite`/`upload`/`allTabs`), monotonic refs (`STALE_ELEMENT_REF`), and explicit multi-agent `session_id` isolation (browser); mount allowlist, secret-file guard, symlink-escape protection, and `<untrusted-page-content>` wrapping on `fetch_url` (folder); shell allowlist (terminal); screen-capture opt-in plus desktop input `ESC` kill-switch, `(0, 0)` corner failsafe, rolling rate limit, optional `Alt+F4` block, and click-through live HUD overlay (desktop); SSRF + redirect pinning and folder confinement (download); origin lock and secret scrubbing (connector); read-only defaults and table/column redaction (DB); TOFU SHA-256 host-key pinning, per-host remote-exposure opt-in, and mount-confined SFTP with `~/.local-mcp` blocklist (SSH).
- **Per-key tool profiles & Read-Only Mode**: Master Keyring `toolProfile` presets (`all`/`full`, `readonly`, `browser-readonly`, `automation`, `code`, `minimal_coding`, `codex_compat`, `web`, `ops`, `minimal`, `auto`, `custom`) filter `tools/list` and fail closed on `tools/call` with `remediation_hint`, alongside global/per-service Read-Only Mode, `ApprovalQueue`, scoped time-boxed grants (auto-revoked on kill switch or Read-Only toggle), and opt-in Alert Webhooks (`ntfy`, Discord, Telegram, HMAC-SHA256 generic).
- **Kill switch**: Pause returns `503` instantly.
- **Tunnel safety**: Tailscale Funnel state is inspected first; only our own `(port, path)` is removed — never `funnel reset`.

> Treat the Connector URL and tokens like passwords. Prefer read-only mode and approvals when exposing to cloud clients.

> **v3.0.0 breaking default**: New `local-folder` mounts default `allowRemoteMcp` to `false` (fail-closed opt-in for remote/tunneled AI clients, matching other services). Official release tarballs are signed with Ed25519 and verified against the pinned public key in `src/shared/update-manager.js`.

## Troubleshooting

| Symptom | Try |
| --- | --- |
| Anything unexpected | `npm run doctor` |
| Port already in use | Change with `--proxy-port` / `--dashboard-port` / `--playwright-port`. |
| Funnel refuses to enable | An unrelated Funnel mount exists; `local-mcp` will not overwrite it. Check `tailscale funnel status`. |
| Client gets `403` | Wrong/rotated token or service scope; re-copy URL from the dashboard. |
| Client gets `429` | IP locked out after failed auth; wait for the lockout to expire. |
| Client gets `503` | Kill switch is Paused in the dashboard. |
| Browser lacks logins | Install the Bridge extension, or use `--profile` and sign in once. |
| Daemon exited immediately | Read `~/.local-mcp/logs/daemon.log`. |

## Development

```powershell
npm run build       # Bundle MCP App HTML and compile shared CSS
npm run format      # Prettier
npm run typecheck   # // @ts-check + JSDoc + tsc --noEmit
npm test            # Native Node.js unit & security tests
npm run ci          # build:check, check:invariants, lint, format:check, typecheck, test
```

Specs live in [`spec/`](spec/) (`requirements.md`, `architecture.md`, `rules.md`, `task.md`). Contributor and agent conventions are in [`AGENTS.md`](AGENTS.md).

## License

Released under the [MIT License](LICENCE).
