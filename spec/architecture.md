# Architecture & Technical Specification

## 1. Technology Stack
- **Runtime**: Node.js 22+ native ES Modules (`"type": "module"`), pure ES6+ JavaScript with `// @ts-check` and strict JSDoc types.
- **Runtime Dependencies**: Zero (`dependencies: {}`). Uses only Node.js built-ins (`node:http`, `node:net`, `node:crypto`, `node:child_process`, `node:fs/promises`, `node:os`, `node:path`, `node:url`, `node:stream`, `node:events`).
- **Dev Dependencies**: `typescript` and `@types/node` for `tsc --noEmit` static verification alongside `scripts/typecheck.mjs` and native `node:test`.
- **External Tools Orchestrated**:
  - `@playwright/mcp` spawned via `npx --yes @playwright/mcp@latest` (overridable via `--playwright-cmd`).
  - `tailscale` CLI invoked via `child_process.execFile` (no shell interpolation).

## 2. Directory Architecture

```text
/
|-- .gitignore
|-- AGENTS.md                    # Agentic protocol and repository map
|-- README.md                    # Operator quickstart and CLI reference
|-- jsconfig.json                # Editor // @ts-check configuration
|-- tsconfig.json                # Strict tsc --noEmit verification config
|-- package.json                 # ESM package scripts and devDependencies
|-- bin/
|   `-- local-browser-mcp.js     # Executable CLI (start, status, token, rotate-token, stop, help)
|-- scripts/
|   `-- typecheck.mjs            # Zero-dep // @ts-check, import, and JSDoc contract verifier
|-- spec/
|   |-- requirements.md          # Product scope and security requirements
|   |-- architecture.md          # Technical specification and module map
|   |-- rules.md                 # Permanent guardrails and coding standards
|   |-- task.md                  # Active task roadmap
|   `-- context.md               # Chronological session history
|-- src/
|   |-- config.js                # CLI/env parsing, defaults, and loopback/port validation
|   |-- token-store.js           # 256-bit secret token persistence, rotation, timing-safe check, redaction
|   |-- rate-limiter.js          # Per-IP failed-auth sliding window and 429 lockout
|   |-- audit-log.js             # Ring buffer, JSON-RPC tool inspector, redaction, live event emitter
|   |-- proxy-server.js          # Loopback auth reverse proxy (Streamable HTTP + SSE rewriting + kill-switch)
|   |-- playwright-manager.js    # @playwright/mcp child process lifecycle, Windows tree-kill, TCP readiness probe
|   |-- tailscale-manager.js     # Tailscale Funnel JSON status inspection, conflict guard, targeted enable/disable
|   |-- idle-monitor.js          # Activity tracker & automatic Tailscale Funnel idle shutoff
|   |-- dashboard-ui.js          # Zero-build self-contained dark-mode SPA HTML/CSS/JS
|   |-- dashboard-server.js      # Hardened loopback-only HTTP + SSE control/audit server
|   `-- orchestrator.js          # Full runtime composition, state.json tracking, graceful shutdown
`-- tests/
    `-- unit/
        |-- config.test.js
        |-- token-store.test.js
        |-- rate-limiter.test.js
        |-- audit-log.test.js
        |-- idle-monitor.test.js
        |-- tailscale-manager.test.js
        |-- proxy-server.test.js
        `-- dashboard-server.test.js
```

## 3. Port & Network Isolation Boundary

| Component | Bind Address | Default Port | Tailscale Funnel Exposed? |
|-----------|--------------|--------------|---------------------------|
| Playwright MCP | `127.0.0.1` | `8931` | **NEVER** |
| Auth Reverse Proxy | `127.0.0.1` | `8932` | **YES** (strictly via `--https=443 --set-path=/browser` or configured port/path) |
| Local Audit Dashboard | `127.0.0.1` | `8933` | **NEVER** |

## 4. Runtime Data Directory (`~/.local-browser-mcp/`)
- `token`: 43-char base64url 256-bit secret token (file mode `0o600`, dir mode `0o700`).
- `state.json`: Non-secret runtime metadata (`pid`, `startedAt`, `playwrightPort`, `proxyPort`, `dashboardPort`, `funnelHttpsPort`, `funnelPath`) used by `status` and `stop` subcommands.
- `chrome-profile/`: Optional isolated Chromium user data directory when launched with `--profile`.

## 5. Request Lifecycle (Auth Proxy)
1. Extract client IP (`X-Forwarded-For` leftmost IP only when socket peer is loopback; otherwise `socket.remoteAddress`).
2. Check per-IP rate limiter → if locked out, respond `429 Too Many Requests` with `Retry-After`.
3. Normalize optional leading `funnelPath` prefix and match strictly `^/(mcp|sse|messages)/([A-Za-z0-9_-]+)$`.
4. Verify `<TOKEN>` against active token via SHA-256 + `crypto.timingSafeEqual`. Non-match → `403 Forbidden`, record failure strike, emit `denied` audit entry.
5. Check Pause Kill-Switch → if paused, respond `503 Service Unavailable` (JSON-RPC error for POSTs), emit `paused` audit entry, do not forward upstream.
6. Touch `IdleMonitor` to reset Funnel inactivity timer and clear IP failure streak.
7. Forward to `http://127.0.0.1:<playwrightPort>/${endpoint}${search}` with `Host: 127.0.0.1:<playwrightPort>`.
8. If `GET /sse` returns `text/event-stream`, rewrite `event: endpoint` `data:` relative URLs to include the public prefix (when accessed via Funnel) and `/<TOKEN>`.
9. Emit redacted `AuditEntry` (with JSON-RPC method/tool/args summary, status code, duration) to stdout and dashboard SSE subscribers.
