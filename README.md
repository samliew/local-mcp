# Local Browser MCP (`local-browser-mcp`)

Expose a local private **Playwright MCP** server to cloud-hosted web AI clients (Claude Web, ChatGPT, Gemini Web) over a persistent **Tailscale Funnel** HTTPS URL — paired with a zero-dependency authenticating reverse proxy, security guardrails, and a loopback-only live audit dashboard.

## Architecture

```text
Cloud AI Client
   │  HTTPS  https://<host>.ts.net/browser/mcp/<TOKEN>
   ▼
Tailscale Funnel (port 443, --set-path=/browser)  ──► leaves `/` untouched (e.g. Easy MCP)
   │  HTTP   http://127.0.0.1:8932
   ▼
Auth Reverse Proxy (127.0.0.1:8932)
   │  • Constant-time path-token verification (/mcp/<TOKEN>, /sse/<TOKEN>, /messages/<TOKEN>)
   │  • Per-IP failed-auth rate limiting & lockout (429)
   │  • Instant Pause / Kill-Switch (503)
   │  • Host header rewrite to 127.0.0.1:8931 (preserves Playwright DNS-rebinding check)
   │  • Legacy SSE endpoint URL rewriting
   ▼
Playwright MCP (127.0.0.1:8931) ──► Chrome / Edge (--extension by default)

Local Audit Dashboard (127.0.0.1:8933 — loopback ONLY, never exposed via Funnel)
```

## Quick Start

### Prerequisites

- **Node.js 22+**
- **Tailscale** installed and signed in with Funnel enabled on your tailnet
- **Playwright MCP Bridge** browser extension installed in Chrome/Edge (when using the default `--extension` mode)

### Run

```powershell
# Start Playwright MCP (--extension), Auth Proxy (8932), Dashboard (8933), and Tailscale Funnel (/browser)
npm start

# Local-only mode (no Tailscale Funnel exposure)
npm run start:local

# Isolated ephemeral browser instead of attaching to existing Chrome/Edge
node bin/local-browser-mcp.js start --isolated --headless

# Persistent dedicated Chrome profile under ~/.local-browser-mcp/chrome-profile
node bin/local-browser-mcp.js start --profile --shared-browser-context
```

Press `Ctrl+C` (or run `npm run stop`) to cleanly turn off **only** the `/browser` Funnel mount and terminate Playwright MCP.

## Subcommands & Flags

| Command | Description |
|---------|-------------|
| `start` *(default)* | Launches Playwright MCP, Auth Proxy, Local Dashboard, and Tailscale Funnel |
| `status` | Displays status from the running dashboard API (or Tailscale Funnel status) |
| `token` | Prints the persistent secret token from `~/.local-browser-mcp/token` |
| `rotate-token` | Generates a new 256-bit token and live-reloads the running proxy |
| `stop` | Gracefully shuts down the running orchestrator and removes our Funnel mount |
| `help` | Prints CLI usage |

### Common Flags

- `--funnel-path <path>` — Tailscale Funnel sub-path (default: `/browser`; set `/` when using a dedicated `--funnel-port`)
- `--funnel-port <443|8443|10000>` — Tailscale Funnel HTTPS port (default: `443`)
- `--no-funnel` — Run locally without modifying Tailscale Funnel
- `--extension` *(default)* / `--isolated` / `--profile [dir]` — Browser isolation mode
- `--headless` — Launch headless browser (for `--isolated` or `--profile`)
- `--shared-browser-context` — Pass `--shared-browser-context` to Playwright MCP
- `--idle-timeout <duration>` — Auto-disable Funnel after inactivity (default: `30m`; `0` disables; accepts `s`, `m`, `h`)
- `--playwright-port <port>` — Loopback port for Playwright MCP (default: `8931`)
- `--proxy-port <port>` — Loopback port for Auth Reverse Proxy (default: `8932`)
- `--dashboard-port <port>` — Loopback port for Local Dashboard (default: `8933`)
- `-- <args...>` — Pass extra CLI flags directly to `@playwright/mcp` (e.g. `-- --allowed-origins https://example.com`)

## Security Model

- **Loopback-only binding**: Playwright MCP, Auth Proxy, and Local Dashboard strictly bind to `127.0.0.1`.
- **Fail-closed path-token auth**: Only `/mcp/<TOKEN>`, `/sse/<TOKEN>`, and `/messages/<TOKEN>` (optionally prefixed with `--funnel-path`) are accepted via constant-time SHA-256 `timingSafeEqual`; every other path returns `403 Forbidden`.
- **DNS rebinding protection preserved**: The proxy rewrites `Host` to `127.0.0.1:<playwrightPort>` so Playwright MCP never needs `--allowed-hosts '*'`.
- **Coexistence safety**: `TailscaleManager` inspects `tailscale funnel status --json` before mounting, refuses to overwrite another service on the same `(port, path)`, and never executes `tailscale funnel reset`.
- **Dashboard isolation**: The local dashboard runs on a separate loopback port (`8933`), enforces `Host` + `Origin` / `Sec-Fetch-Site` checks against browser DNS rebinding and CSRF, and is never exposed through Funnel.

## Development & Verification

```powershell
npm run typecheck   # // @ts-check + JSDoc verifier + tsc --noEmit
npm test            # Native Node.js unit & HTTP integration tests
npm run ci          # Full verification pipeline
```
