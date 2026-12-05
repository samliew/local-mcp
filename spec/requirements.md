# Product Requirements & Project Scope

## 1. Overview
`local-browser-mcp` exposes a local private `@playwright/mcp` server to cloud-hosted web AI clients (such as Claude Web, ChatGPT, and Gemini Web) over a persistent Tailscale Funnel HTTPS URL, mirroring Easy MCP's security and usability model while enforcing strict authentication, security guardrails, and loopback-only operator observability.

## 2. Core Requirements

### 2.1 Tailscale Funnel Exposure & Coexistence
- **Coexistence with Easy MCP**: The host machine already runs Easy MCP on `https://<node>.ts.net/` (port `443` → `http://127.0.0.1:9494`). By default, `local-browser-mcp` mounts exclusively at sub-path `/browser` on port `443` (`https://<node>.ts.net/browser/mcp/<TOKEN>`), with configurable `--funnel-path` and `--funnel-port` (`443`, `8443`, or `10000`).
- **Conflict Guard**: Before enabling Funnel, inspect `tailscale funnel status --json` and refuse to overwrite an existing mount that points to a different target.
- **Surgical Teardown**: Turning Funnel off MUST only remove our specific `(port, path)` mount (`tailscale funnel --https=<port> --set-path=<path> off`). Never execute `tailscale funnel reset`.

### 2.2 Playwright MCP Browser Launch & Isolation
- **Loopback Only**: Always launch `@playwright/mcp` bound strictly to `127.0.0.1:<playwrightPort>` (default `8931`), never `0.0.0.0` and never `--allowed-hosts '*'`.
- **Default Extension Mode**: Launch with `--extension` by default so Playwright MCP attaches to an existing local Chrome/Edge session with manual tab approval.
- **Alternative Modes**: Support `--isolated` (ephemeral clean browser), `--profile [dir]` (dedicated persistent `--user-data-dir`, default `~/.local-browser-mcp/chrome-profile`), `--headless`, `--shared-browser-context`, and pass-through arguments after `--`.

### 2.3 Path-Token Authentication & MCP Transports
- **Path-Token Auth Only**: Match Easy MCP's URL-only connector pattern strictly. Accept requests only on:
  - Streamable HTTP: `/mcp/<TOKEN>` (optionally prefixed by `--funnel-path`)
  - Legacy SSE: `/sse/<TOKEN>` and `/messages/<TOKEN>` (optionally prefixed by `--funnel-path`)
- **Fail Closed**: Every other path (including `/`, `/mcp`, `/sse`, wrong tokens, extra trailing segments, or probing paths) MUST return `403 Forbidden`.
- **Persistent 256-Bit Secret Token**: Stored in `~/.local-browser-mcp/token` with owner-only permissions (`0o600`), verified via constant-time comparison (`crypto.timingSafeEqual` on SHA-256 digests), with live rotation via CLI (`rotate-token`) or local dashboard without restarting Playwright MCP.
- **Host Header Rewrite**: Rewrite forwarded `Host` header strictly to `127.0.0.1:<playwrightPort>` so Playwright MCP's built-in DNS rebinding protection stays active.
- **Legacy SSE Endpoint Rewriting**: Rewrite `event: endpoint` `data:` URLs emitted by Playwright MCP on `/sse` so follow-up POST requests from SSE clients include the public mount prefix (when accessed via Funnel) and `/<TOKEN>`.

### 2.4 Security Guardrails
- **Rate Limiting & Brute-Force Lockout**: Track failed authentication attempts (`403`) per client IP over a sliding window and return `429 Too Many Requests` with `Retry-After` once threshold is exceeded.
- **Live MCP JSON-RPC Audit Log**: Inspect incoming JSON-RPC payloads to record method, tool name (`tools/call`), sanitized/truncated argument summary, HTTP status, latency, and client IP. Secret tokens and sensitive keys MUST always be redacted.
- **Instant Pause / Kill-Switch**: Operator can pause the proxy instantly from the local dashboard; paused proxy immediately rejects authenticated MCP traffic with `503 Service Unavailable` (JSON-RPC error payload for POSTs) without closing Chrome or terminating Playwright MCP.
- **Idle Auto-Off for Tailscale Funnel**: Configurable inactivity timeout (default `30m`, `0` disables) automatically disables Tailscale Funnel when no valid authenticated MCP traffic arrives within the window, keeping the local server running so the operator can re-enable Funnel anytime.

### 2.5 Unified CLI & Loopback-Only Web Dashboard
- **CLI Orchestrator**: Single command (`local-browser-mcp start` / `npm start`) orchestrates Playwright MCP, Auth Proxy (`127.0.0.1:8932`), Local Dashboard (`127.0.0.1:8933`), and Tailscale Funnel, with clean `SIGINT`/`SIGTERM` teardown. Subcommands: `start`, `status`, `token`, `rotate-token`, `stop`, `help`.
- **Loopback-Only Dashboard**: Runs on a dedicated loopback port (`127.0.0.1:8933`) that is never exposed via Tailscale Funnel, hardened with strict `Host` and `Origin`/`Sec-Fetch-Site` checks against DNS rebinding and CSRF. Provides live status cards, Funnel toggle, Pause/Kill-Switch, token display/copy/rotate, rate-limit lockout reset, Playwright process logs, and a real-time SSE MCP audit feed.
