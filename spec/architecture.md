# Architecture & Technical Specification

## 1. Technology Stack
- **Runtime**: Node.js 22+ native ES Modules (`"type": "module"`), pure ES6+ JavaScript with `// @ts-check` and strict JSDoc types.
- **Runtime Dependencies**:
  - `@playwright/mcp` (`^0.0.86`): Local pinned Playwright MCP CLI for <500ms offline-capable launch.
  - `uqr` (`^0.1.3`): Pure-ESM SVG QR code generator for dashboard connector URLs.
  - `open` (`^11.0.4`): Cross-platform browser launcher for `--open` and tray `Open Dashboard`.
  - `sharp` (`^0.35.6`): Fast libvips image resizer/encoder for base64 Playwright screenshot optimization (PNG → JPEG/WebP, max 1280px).
  - `systray2` (`^2.1.4`): Cross-platform desktop system tray icon & quick controls.
  - `node-notifier` (`^12.1.0`): Cross-platform desktop toast notifications.
- **Native Node.js Core**: HTTP reverse proxy (`node:http` with `keepAlive` `http.Agent`), Brotli/Gzip response compression (`node:zlib`), constant-time SHA-256 token verification (`node:crypto`), daily-rotated JSONL audit logs & atomic JSON settings (`node:fs/promises`), and native `node:test`.
- **Dev Dependencies**: `typescript` and `@types/node` for strict `tsc --noEmit` verification alongside `scripts/typecheck.mjs`.

## 2. Directory Architecture

```text
/
|-- .gitignore
|-- AGENTS.md                    # Agentic protocol and repository map
|-- README.md                    # Operator quickstart and CLI reference
|-- jsconfig.json                # Editor // @ts-check configuration
|-- tsconfig.json                # Strict tsc --noEmit verification config
|-- package.json                 # ESM package scripts, runtime & dev dependencies
|-- bin/
|   `-- local-browser-mcp.js     # Executable CLI (start, --daemon, status, token, rotate-token, stop, help)
|-- scripts/
|   `-- typecheck.mjs            # Zero-dep // @ts-check, import, and JSDoc contract verifier
|-- spec/
|   |-- requirements.md          # Product scope and security requirements
|   |-- architecture.md          # Technical specification and module map
|   |-- rules.md                 # Permanent guardrails and coding standards
|   |-- task.md                  # Active task roadmap
|   `-- context.md               # Chronological session history
|-- src/
|   |-- config.js                # CLI > env > config.json > defaults parsing and validation
|   |-- settings-store.js        # Atomic persistent ~/.local-browser-mcp/config.json store
|   |-- token-store.js           # Single persistent 256-bit token, rotation, timing-safe check, redaction
|   |-- rate-limiter.js          # Per-IP failed-auth sliding window (rightmost XFF) and 429 lockout
|   |-- policy-engine.js         # Read-Only Mode, SSRF/internal URL blocking, domain blocklist/allowlist
|   |-- approval-queue.js        # Opt-in interactive human-in-the-loop approval queue for high-risk tools
|   |-- audit-log.js             # Ring buffer, daily-rotated JSONL persistence, CSV/JSONL export, SSE emitter
|   |-- mcp-transform.js         # Read-Only tools/list filtering, sharp screenshot optimizer, live gallery
|   |-- telemetry.js             # Latency p50/p95, HTTP/screenshot bandwidth savings, top tools, session recovery
|   |-- doctor.js                # Environment, Playwright, sharp, Tailscale, token, and port diagnostics
|   |-- startup-installer.js     # Windows Startup folder hidden-window VBS login autostart installer
|   |-- proxy-server.js          # Loopback auth proxy (Streamable HTTP + SSE + keep-alive + br/gzip + recovery)
|   |-- playwright-manager.js    # Local @playwright/mcp launcher, port-collision check, crash auto-restart
|   |-- tailscale-manager.js     # Tailscale Funnel JSON inspection, conflict guard, targeted enable/disable
|   |-- idle-monitor.js          # Activity tracker & automatic Tailscale Funnel idle shutoff
|   |-- notifier.js              # Throttled desktop toast wrapper (node-notifier)
|   |-- desktop-tray.js          # Cross-platform system tray controller (systray2)
|   |-- dashboard-ui.js          # Self-contained dark-mode SPA (Approvals, Settings, QR, Snippets, Audit)
|   |-- dashboard-server.js      # Hardened loopback-only HTTP + SSE control/audit server
|   `-- orchestrator.js          # Full runtime composition, state.json tracking, deduplicated shutdown
`-- tests/
    `-- unit/
        |-- approval-queue.test.js
        |-- audit-log.test.js
        |-- config.test.js
        |-- dashboard-server.test.js
        |-- idle-monitor.test.js
        |-- orchestrator.test.js
        |-- policy-engine.test.js
        |-- proxy-server.test.js
        |-- rate-limiter.test.js
        |-- settings-store.test.js
        |-- tailscale-manager.test.js
        `-- token-store.test.js
```

## 3. Port & Network Isolation Boundary

| Component | Bind Address | Default Port | Tailscale Funnel Exposed? |
|-----------|--------------|--------------|---------------------------|
| Playwright MCP | `127.0.0.1` | `8931` | **NEVER** |
| Auth Reverse Proxy | `127.0.0.1` | `8932` | **YES** (strictly via `--https=443 --set-path=/browser` or configured port/path) |
| Local Audit Dashboard | `127.0.0.1` | `8933` | **NEVER** |

## 4. Runtime Data Directory (`~/.local-browser-mcp/`)
- `token`: Single persistent 43-char base64url 256-bit secret token (file mode `0o600`, dir mode `0o700`).
- `config.json`: Persistent user settings & guardrail policies editable from the local dashboard.
- `state.json`: Non-secret runtime metadata (`pid`, `startedAt`, ports, Funnel mount) used by `status` and `stop`.
- `logs/audit-YYYY-MM-DD.jsonl`: Daily-rotated redacted MCP audit logs (default 14-day retention).
- `logs/daemon.log`: Detached `--daemon` stdout/stderr log file.
- `chrome-profile/`: Optional isolated Chromium user data directory when launched with `--profile`.

## 5. Request Lifecycle (Auth Proxy)
1. Extract client IP (rightmost `X-Forwarded-For` IP only when socket peer is loopback; otherwise `socket.remoteAddress`).
2. Check per-IP rate limiter → if locked out, respond `429 Too Many Requests` with `Retry-After`.
3. Normalize optional leading `funnelPath` prefix and match strictly `^/(mcp|sse|messages)/([A-Za-z0-9_-]+)$`.
4. Verify `<TOKEN>` against active token via SHA-256 + `crypto.timingSafeEqual`. Non-match → `403 Forbidden`, record failure strike, emit `denied` audit entry (and desktop toast on lockout).
5. Check Pause Kill-Switch → if paused, respond `503 Service Unavailable` (JSON-RPC error for POSTs), do not forward upstream.
6. Evaluate `PolicyEngine` on `tools/call`:
   - Enforce Read-Only Mode (`-32001`), SSRF/internal-URL blocking (`-32001`), and domain blocklist/allowlist (`-32001`).
   - If Interactive Approval Queue is enabled for the tool, hold request in `ApprovalQueue` (pushing SSE + desktop toast) until approved, denied (`-32002`), or timed out.
7. Touch `IdleMonitor`, strip `Cookie`/hop-by-hop headers, rewrite `Host` strictly to `127.0.0.1:<playwrightPort>`, and forward via keep-alive `http.Agent`.
8. Stream response back: rewrite legacy SSE `event: endpoint` URLs on `/sse`, or compress non-SSE JSON/text responses (`>= 1024B`) with native Brotli (`br`) or `gzip` when accepted by the client.
9. Emit redacted `AuditEntry` to stdout, daily JSONL log, and dashboard SSE subscribers.
