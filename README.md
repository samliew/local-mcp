# Local MCP (`local-mcp`)

Expose local private MCP services — **Local Browser** (`@playwright/mcp`), **Local Folder**, **Local Terminal**, and **Local Desktop** — to cloud and local AI clients (Claude Web, ChatGPT, Antigravity, Cursor) over a unified authenticating gateway (`127.0.0.1:8932`), **Tailscale Funnel** or **Cloudflare Tunnel** HTTPS URLs, and a loopback-only live dashboard (`127.0.0.1:8933`).

## Services

- **Local Browser (`/browser/mcp`)**: Wraps pinned `@playwright/mcp` with Bridge extension auto-detection (`mmlmfjhmonkocbjadbfplnigmagldckm`) + managed Chrome fallback, Read-Only Mode, SSRF/domain guardrails, interactive ApprovalQueue, `sharp` screenshot optimization, behavioral humanization, zero-LLM fast-path + self-healing semantic recipes, and local/cloud LLM `browser_run_task`.
- **Local Folder (`/folder/mcp`)**: Scoped multi-mount filesystem, `@vscode/ripgrep` search, `git` read/inspect tools, code-intel/outline tools, safe `batch_edit`, web fetch/markdown extraction (`linkedom` + `@mozilla/readability` + `turndown`), preset shell commands, resources/prompts, and snapshot rollback.
- **Local Terminal (`/terminal/mcp`)**: Interactive PTY sessions (`node-pty` with `spawn` fallback, `strip-ansi`, `tree-kill`), Read-Only Mode, and **ApprovalQueue** gating (enabled by default; toggle **Disable ApprovalQueue** in `/terminal`).
- **Local Desktop (`/desktop/mcp`)**: System clipboard (`clipboard_read`, `clipboard_write` gated by Read-Only Mode), display listing (`screen_displays`), `sharp`-compressed screenshots (`screen_capture` gated by **Allow Screen Capture**), and active window metadata (`active_window`).

## Key Features

- **Unified Gateway & Tunnels**: Multi-service router (`127.0.0.1:8932`) with **Tailscale Funnel** (conflict-checked, surgical `off` teardown) or **Cloudflare Tunnel** (`cloudflared` quick/named tunnels), Brotli/Gzip compression, and idle Funnel auto-off.
- **Dual Auth Modes**:
  - **URL Only (OAuth 2.1)**: Root OAuth 2.1 + PKCE + Dynamic Client Registration (`/.well-known/oauth-authorization-server`).
  - **URL + Token (Master Keyring)**: Scoped 256-bit keys (`lmcp_…`) verified via SHA-256 `crypto.timingSafeEqual`, with masked Connector URLs and click-to-reveal (30s) QR codes.
- **Unified Loopback Dashboard (`http://127.0.0.1:8933`)**: Shared Overview (`/`) plus dedicated `/browser`, `/folder`, `/terminal`, and `/desktop` views with auto-saving settings, Per-Tool Access toggles, Telemetry, Pending Approvals, Kill-Switch Pause, searchable daily-rotated JSONL Audit Log, system tray (`systray2`), and desktop notifications (`node-notifier`).

## Quick Start

```powershell
# Foreground launch (Gateway :8932, Dashboard :8933, Playwright :8931)
npm start

# Start detached in the background (logs to ~/.local-mcp/logs/daemon.log)
npm run start:daemon

# Local-only mode (no Tailscale Funnel exposure)
npm run start:local

# Check status, run diagnostics, inspect/rotate token, or stop cleanly
npm run status
npm run doctor
npm run token
npm run rotate-token
npm run stop

# Register/remove Windows login autostart
npm run install-startup
npm run uninstall-startup
```

## Development & Verification

```powershell
npm run build       # Bundle MCP App HTML and compile shared CSS (common.scss -> dist/common.css)
npm run format      # Format with Prettier
npm run typecheck   # // @ts-check + JSDoc verifier + strict tsc --noEmit
npm test            # Native Node.js unit & security tests
npm run ci          # Full verification pipeline (build:check, lint, format:check, typecheck, test)
```
