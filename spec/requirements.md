# Product Requirements & Project Scope

## 1. Overview
`local-mcp` is an extensible multi-service local MCP gateway that exposes local capabilities (**Local Browser**, **Local Folder**, **Local Terminal**, and **Local Desktop**) to cloud-hosted and local AI clients over an authenticating reverse proxy (`127.0.0.1:8932`), optional **Tailscale Funnel** / **Cloudflare Tunnel** HTTPS URLs, and a loopback-only operator dashboard (`127.0.0.1:8933`).

## 2. Core Requirements

### 2.1 Multi-Service Gateway & Tunnel Exposure
- **Service Isolation & Routing**: Route services under dedicated path prefixes (`/browser`, `/folder`, `/terminal`, `/desktop`) behind a single gateway (`127.0.0.1:8932`). Each service can be independently enabled, disabled, quick-restarted, or full-restarted.
- **Tunnel Coexistence & Conflict Guard**: Support **Tailscale Funnel** (`https://<node>.ts.net`) and **Cloudflare Tunnel** (quick `trycloudflare.com` or named tunnel). Before enabling Tailscale Funnel, inspect `tailscale funnel status --json` and refuse to clobber unrelated mounts. Tear down only our own `(port, path)` with `off` — never `tailscale funnel reset`.

### 2.2 Authentication & MCP Transports
- **Link Modes**: Support **OAuth 2.1 (`oauth`)** with PKCE + Dynamic Client Registration at root `/` discovery, and **URL + Token (`token`)** backed by the **Master Keyring** (`lmcp_…` keys with per-service and per-scope restrictions).
- **MCP Transports**: Support Streamable HTTP (`/<svc>/mcp` or `/<svc>/mcp/<TOKEN>`) and Legacy SSE (`/<svc>/sse[/<TOKEN>]`, `/<svc>/messages[/<TOKEN>]`).
- **Fail Closed**: Unmatched paths, invalid tokens, missing scopes, or unauthorized origins MUST return `403 Forbidden` (or `401`/`403` per OAuth spec) with constant-time SHA-256 comparison (`crypto.timingSafeEqual`).

### 2.3 Service Capabilities & Security Guardrails
- **Local Browser**: Loopback-only `@playwright/mcp` (`127.0.0.1:8931`), Bridge extension auto-detect with managed Chrome fallback, `Host` header rewrite, Read-Only Mode, SSRF/domain blocking, Interactive `ApprovalQueue`, `sharp` screenshot optimization, behavioral humanization, and local/cloud LLM `browser_run_task`.
- **Local Folder**: Mounted workspace allowlist, secret-file guard, symlink escape protection, `readOnly` enforcement, Per-Tool Access toggles, and `PolicyEngine`/SSRF checks for web tools.
- **Local Terminal**: PTY session limits, `allowedShells`, `Read-Only Mode`, and `ApprovalQueue` gating (enabled by default).
- **Local Desktop**: `Read-Only Mode` (gating `clipboard_write` and mutating tools), `Allow Screen Capture` toggle (gating `screen_capture` and `screen_displays`), and `sharp` resolution/quality limits.
- **Cross-Cutting Controls**: Per-IP `429` rate limiting (rightmost-XFF when behind loopback proxy), instant Pause Kill-Switch (`503`), Funnel idle auto-off, and secret-redacted daily-rotated JSONL audit logs.

### 2.4 CLI & Loopback-Only Unified Dashboard
- **CLI Orchestrator (`bin/local-mcp.js`)**: `start` (`--daemon`, `--no-funnel`, `--open`, `--read-only`), `status`, `doctor`, `token`, `rotate-token`, `stop`, `install-startup`, `uninstall-startup`, `help`.
- **Loopback-Only Dashboard (`127.0.0.1:8933`)**: Never exposed via tunnel; protected by strict `Host` and `Origin`/`Sec-Fetch-Site` checks. Provides Shared Overview (`/`), per-service views (`/browser`, `/folder`, `/terminal`, `/desktop`), auto-saving settings, masked Connector URLs, 30s click-to-reveal QR codes, Pending Approvals, and real-time SSE audit/telemetry updates.
