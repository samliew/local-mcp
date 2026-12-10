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
- **Dev Dependencies**: `typescript` and `@types/node` for strict `tsc --noEmit` verification alongside `scripts/typecheck.mjs`; `eslint`, `@eslint/js`, `globals`, and `prettier` for AST linting and formatting; Node 22 built-in `node:test` + `--experimental-test-coverage`.

## 2. Directory Architecture

```text
/
|-- .github/
|   `-- workflows/
|       `-- ci.yml               # Ubuntu + Windows Node 22 CI (lint, format:check, ci, npm audit)
|-- .githooks/
|   `-- pre-commit               # Opt-in local pre-commit hook (typecheck + lint)
|-- .gitignore
|-- .prettierrc                  # Prettier formatting rules
|-- .prettierignore
|-- AGENTS.md                    # Agentic protocol and repository map
|-- README.md                    # Operator quickstart and CLI reference
|-- eslint.config.mjs            # ESLint flat config (ESM + Node 22 globals)
|-- jsconfig.json                # Editor // @ts-check configuration
|-- tsconfig.json                # Strict tsc --noEmit verification config
|-- package.json                 # ESM package scripts, runtime & dev dependencies
|-- bin/
|   `-- local-browser-mcp.js     # Executable CLI (start, --daemon, status, token, rotate-token, stop, help)
|-- scripts/
|   |-- build-mcp-app.mjs        # esbuild bundler for self-contained ui://local-browser-mcp/inspector.html (`--check` in CI)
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
|   |-- audit-log.js             # Ring buffer, daily-rotated JSONL persistence, CSV/JSONL export, SSE emitter, inline cred redaction
|   |-- llm-secrets-store.js     # LLM provider secrets view backed by config.json (`agentSecrets`) + env var precedence
|   |-- llm-providers.js         # Auto-detect across 14 local runners + 6 cloud fallback providers + per-provider toggles
|   |-- aria-resolver.js         # <1ms ARIA tree parser, semantic ref matcher, and zero-LLM fast-path task compiler
|   |-- recipe-store.js          # Owner-only 0o600 LRU cache for secret-free self-healing semantic browser recipes
|   |-- humanize.js              # Behavioral humanization (log-normal timing, Bezier mouse, CHI-2018 typing, notch scroll)
|   |-- browser-agent.js         # Deterministic-first + local/cloud LLM browser_run_task & browser_batch_steps with {{secret}} substitution, snapshot reuse & vision fallback
|   |-- mcp-app/
|   |   |-- app.js               # SEP-1865 MCP App UI (@modelcontextprotocol/ext-apps) for live traces, screenshots & status
|   |   |-- template.html        # Self-contained HTML/CSS host-themed shell
|   |   `-- inspector.html       # Compiled single-file MCP App served at ui://local-browser-mcp/inspector.html
|   |-- mcp-transform.js         # initialize capability injection, Read-Only filtering, extraTools, sharp screenshot optimizer
|   |-- telemetry.js             # Latency p50/p95, HTTP/screenshot bandwidth savings, top tools, session recovery
|   |-- doctor.js                # Environment, Playwright, sharp, Tailscale, token, port, and LLM runner diagnostics
|   |-- startup-installer.js     # Windows Startup folder hidden-window VBS login autostart installer
|   |-- proxy-server.js          # Loopback auth proxy (Streamable HTTP + SSE + resources/* + recovery + synthetic tools)
|   |-- playwright-manager.js    # Local @playwright/mcp launcher, port-collision check, crash auto-restart
|   |-- tailscale-manager.js     # Tailscale Funnel JSON inspection, conflict guard, targeted enable/disable
|   |-- idle-monitor.js          # Activity tracker & automatic Tailscale Funnel idle shutoff
|   |-- notifier.js              # Throttled desktop toast wrapper (node-notifier)
|   |-- desktop-tray.js          # Cross-platform system tray controller (systray2)
|   |-- dashboard-ui.js          # Self-contained dark-mode SPA (Approvals, Task Agent toggles/keys, Settings, QR, Snippets, Audit)
|   |-- dashboard-server.js      # Hardened loopback-only HTTP + SSE control/audit/agent server
|   `-- orchestrator.js          # Full runtime composition, state.json tracking, deduplicated shutdown
`-- tests/
    |-- unit/
    |   |-- approval-queue.test.js
    |   |-- audit-log.test.js
    |   |-- browser-agent.test.js
    |   |-- config.test.js
    |   |-- dashboard-server.test.js
    |   |-- dashboard-ui.test.js
    |   |-- doctor-startup.test.js
    |   |-- idle-monitor.test.js
    |   |-- llm-providers.test.js
    |   |-- llm-secrets-store.test.js
    |   |-- mcp-transform.test.js
    |   |-- orchestrator.test.js
    |   |-- policy-engine.test.js
    |   |-- proxy-server.test.js
    |   |-- rate-limiter.test.js
    |   |-- settings-store.test.js
    |   |-- tailscale-manager.test.js
    |   `-- token-store.test.js
    |-- security/
    |   `-- adversarial.test.js      # Dedicated SSRF, CSRF, DNS-rebinding, XFF, redaction & injection suite
    `-- integration/
        `-- playwright-mcp.test.js   # Opt-in live @playwright/mcp headless integration suite (`npm run test:integration`)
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
- `config.json`: Owner-only (`0o600`) persistent user settings and LLM provider API keys (`agentSecrets`, overridden by standard env vars; stripped from `/api/status` & SSE, optionally included via `GET /api/settings/export`).
- `recipes.json`: Owner-only (`0o600`) LRU cache of secret-free semantic browser recipes for zero-LLM replay of repeat workflows.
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

## Local Folder MCP protocol modules
`src/local-folder/`: `resources.js` (resources + completion helpers), `prompts.js` (prompt templates), `cursor.js` (opaque pagination cursors), `perf.js` (`LruCache`, `Semaphore`, shared caches), `tools/output-schemas.js` (tool `outputSchema`s), `tools/batch-tools.js` (`batch_edit`). Dev dependency: `@modelcontextprotocol/sdk` (conformance tests only).

## Shared MCP Protocol Base, Local Terminal & Local Desktop
- `src/shared/mcp-service-base.js`: `McpServiceBase` + shared `SUPPORTED_PROTOCOL_VERSIONS`, `negotiateProtocolVersion`, `selectResponseEncoding`, `sendCompressedJson`, `readJsonBody`, `raceAbort`, `LOG_LEVELS`.
- `src/shared/cursor.js` & `src/shared/perf.js`: Shared pagination cursors, `LruCache`, and `Semaphore`.
- `src/local-terminal/`: `LocalTerminalService` (`/terminal`, `terminal:read`/`terminal:write`), `PtyManager` (`node-pty` with `spawn` fallback, `strip-ansi`, `tree-kill`), `tools.js`, `dashboard-view.js`.
- `src/local-desktop/`: `LocalDesktopService` (`/desktop`, `desktop:read`/`desktop:write`), `tools.js` (`clipboardy`, `screenshot-desktop` + `sharp`, active-window query), `dashboard-view.js`.
- `src/shared/service-dashboard-helpers.js`: Shared telemetry, connector/QR/snippet, per-tool toggle, audit log, and auto-save SSE client helpers for service dashboards.
