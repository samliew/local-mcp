# Local Browser MCP (`local-browser-mcp`)

Expose a local private **Playwright MCP** server to cloud-hosted web AI clients (Claude Web, ChatGPT, Gemini Web) over a persistent **Tailscale Funnel** HTTPS URL — paired with an authenticating reverse proxy, tool-level security guardrails, Brotli/Gzip compression, desktop tray/notifications, and a loopback-only live audit dashboard.

## Features

- **Tailscale Funnel Coexistence**: Mounts cleanly at `/browser` on port `443` (`https://<node>.ts.net/browser/mcp/<TOKEN>`) with conflict detection and surgical `off` teardown — never disturbing Easy MCP on `/`.
- **Fail-Closed Path-Token Auth**: Single persistent 256-bit secret token in `~/.local-browser-mcp/token`, SHA-256 constant-time verification, `Host` header rewrite to `127.0.0.1:8931`, legacy SSE `endpoint` rewriting, and rightmost-XFF per-IP `429` rate limiting.
- **Proxy-Level Tool Guardrails**:
  - One-click **Read-Only Mode** (blocks mutating tools while permitting snapshots, screenshots, and navigation).
  - **SSRF & Domain Protection** (ON by default: blocks `localhost`, `127.0.0.1`, RFC1918/link-local IPs, `*.ts.net`, `file://`, `chrome://`, plus user-defined `blockedDomains` / `allowedDomains`).
  - Opt-in **Interactive Tool Approval Queue** in the local dashboard for high-risk tools (`browser_evaluate`, `browser_file_upload`, `browser_fill_form`).
- **Performance & Reliability**: Pinned local `@playwright/mcp` binary for <500ms offline-capable launch, exponential-backoff auto-restart on crash, HTTP `keepAlive` loopback pooling, and native Brotli/Gzip response compression for large accessibility snapshots.
- **Loopback-Only Live Dashboard (`127.0.0.1:8933`)**: QR codes (`uqr`), copyable setup snippets (Claude Web/ChatGPT, Claude Desktop `mcp-remote`, Cursor, cURL), live Settings editor (`~/.local-browser-mcp/config.json`), Pending Approvals banner, Pause Kill-Switch, and searchable daily-rotated JSONL audit logs with JSONL/CSV export.
- **Desktop & Background UX**: System tray icon (`systray2`), desktop toast notifications (`node-notifier`), `--open` auto-launch browser (`open`), and detached `--daemon` background mode.

## Quick Start

```powershell
# Foreground launch (Playwright --extension, Proxy :8932, Dashboard :8933, Funnel /browser, Tray + Toasts)
npm start

# Start detached in the background (logs to ~/.local-browser-mcp/logs/daemon.log)
npm run start:daemon

# Local-only mode (no Tailscale Funnel exposure)
npm run start:local

# Start in Read-Only mode and auto-open the dashboard
node bin/local-browser-mcp.js start --read-only --open

# Check status, run diagnostics, rotate token live, or stop cleanly
npm run status
npm run doctor
npm run rotate-token
npm run stop

# Register/remove Windows login autostart (runs --daemon with Funnel ON by default)
npm run install-startup
npm run uninstall-startup
```

## Development & Verification

```powershell
npm run typecheck   # // @ts-check + JSDoc verifier + strict tsc --noEmit
npm test            # Native Node.js unit & HTTP integration tests
npm run ci          # Full verification pipeline
```
