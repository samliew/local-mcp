# Product Requirements & Project Scope

## 1. Overview
`local-mcp` is an extensible multi-service local MCP gateway that exposes local capabilities (**Local Browser**, **Local Folder**, **Local Terminal**, and **Local Desktop**) to cloud-hosted and local AI clients over an authenticating reverse proxy (`127.0.0.1:8932`), optional **Tailscale Funnel** / **Cloudflare Tunnel** HTTPS URLs, and a loopback-only operator dashboard (`127.0.0.1:8933`).

## 2. Core Requirements

### 2.1 Multi-Service Gateway & Tunnel Exposure
- **Service Isolation & Routing**: Route services under dedicated path prefixes (`/browser`, `/folder`, `/terminal`, `/desktop`) behind a single gateway (`127.0.0.1:8932`). Each service can be independently enabled, disabled, quick-restarted, or full-restarted.
- **Tunnel Coexistence & Conflict Guard**: Support **Tailscale Funnel** (`https://<node>.ts.net`) and **Cloudflare Tunnel** (quick `trycloudflare.com` with periodic health probing & auto-recovery, or named tunnel via `local-mcp tunnel setup`). Before enabling Tailscale Funnel, inspect `tailscale funnel status --json` and refuse to clobber unrelated mounts. Tear down only our own `(port, path)` with `off` — never `tailscale funnel reset`.

### 2.2 Authentication & MCP Transports
- **Link Modes**: Support **OAuth 2.1 (`oauth`)** with PKCE + Dynamic Client Registration at root `/` discovery, and **URL + Token (`token`)** backed by the **Master Keyring** (`lmcp_…` keys with per-service and per-scope restrictions).
- **MCP & OpenAPI REST Transports**: Support Streamable HTTP (`/mcp`, `/mcp/<TOKEN>`), Legacy SSE (`/sse`, `/messages`), and opt-in per-service OpenAPI 3.1 / REST Action endpoints (`/<svc>/openapi.json`, `/<svc>/call`, `/<svc>/call/<toolName>`) behind the same auth, policy, and `ApprovalQueue` pipeline.
- **Fail Closed**: Unmatched paths, invalid tokens, missing scopes, or unauthorized origins MUST return `403 Forbidden` (or `401`/`403` per OAuth spec) with constant-time SHA-256 comparison (`crypto.timingSafeEqual`).

### 2.3 Service Capabilities & Security Guardrails
- **Local Browser**: Loopback-only `@playwright/mcp` (`127.0.0.1:8931`), Bridge extension auto-detect with managed Chrome fallback, `Host` header rewrite, Read-Only Mode, SSRF/domain blocking, Interactive `ApprovalQueue`, `sharp` screenshot optimization, behavioral humanization, and local/cloud LLM `browser_run_task`.
- **Local Folder**: Mounted workspace allowlist, secret-file guard, symlink escape protection, `readOnly` enforcement, Per-Tool Access toggles, and `PolicyEngine`/SSRF checks for web tools.
- **Local Terminal**: PTY session limits, `allowedShells`, `Read-Only Mode`, and `ApprovalQueue` gating (enabled by default).
- **Local Desktop**: `Read-Only Mode` (gating `clipboard_write` and mutating tools, with an emergency kill-switch exception for `remote_desktop_share_revoke` and `POST /api/desktop/remote/revoke-all`), `Allow Screen Capture` toggle (gating `screen_capture` and `screen_displays`), `sharp` resolution/quality limits, and integrated **MeshCentral** browser remote desktop (`Port 4430`, `LanOnly`, isolated under `<dataDir>/meshcentral/`, 60-minute auto-login `desktop,files` shares with shell disabled and `notify`/`prompt` consent, strict local-hostname agent pinning, `ApprovalQueue` on MCP/OpenAPI share creation, bearer-token redaction, and loopback-only one-click MeshAgent install/uninstall).
- **Cross-Cutting Controls**: Per-IP `429` rate limiting (rightmost-XFF when behind loopback proxy), instant Pause Kill-Switch (`503`), Funnel idle auto-off, and secret-redacted daily-rotated JSONL audit logs.

### 2.4 CLI & Loopback-Only Unified Dashboard
- **CLI Orchestrator (`bin/local-mcp.js`)**: `start` (`--daemon`, `--no-funnel`, `--open`, `--read-only`, `--tui`, `--pick-folder`, `--enable-openapi`, `--tunnel-health-interval`, `--no-tunnel-health-check`), `tunnel setup`, `tui`, `status`, `doctor`, `token`, `rotate-token`, `stop`, `restart`, `install-startup`, `uninstall-startup`, `help`.
- **Loopback-Only Dashboard & TUI (`127.0.0.1:8933`)**: Never exposed via tunnel; protected by strict `Host`, `Origin`/`Sec-Fetch-Site`, and optional opt-in intranet (LAN) `0.0.0.0` binding gated by a private-subnet/custom IP/CIDR allowlist. Provides Shared Overview (`/`), per-service views (`/browser`, `/folder`, `/terminal`, `/desktop`), Interactive Tool Playground (`/playground`), auto-saving settings, masked Connector URLs, 30s click-to-reveal QR codes, Pending Approvals, real-time SSE audit/telemetry updates, and a terminal-native TUI (`local-mcp tui` / `--tui`) with an interactive Folder Navigator (`--pick-folder` / `[D]`) enforcing a path safety blocklist.
