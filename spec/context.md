# Session Context & Chronological Log

## 2026-12-05 — Project Bootstrap & Architecture Alignment
- Initialized `local-browser-mcp` repository on branch `main` and created private GitHub repository `https://github.com/samliew/local-browser-mcp`.
- Audited live host Tailscale Funnel status: confirmed `https://sam-pc.pigeon-adelie.ts.net/` (port `443` `/` → `http://127.0.0.1:9494`) is actively used by Easy MCP. Designed `local-browser-mcp` to default to `--https=443 --set-path=/browser` with conflict checking and surgical teardown so Easy MCP is never disturbed.
- Aligned design requirements:
  - `--extension` mode by default for `@playwright/mcp` with `--isolated` and `--profile` options.
  - Strict path-token authentication (`/mcp/<TOKEN>`, `/sse/<TOKEN>`, `/messages/<TOKEN>`) with persistent 256-bit token in `~/.local-browser-mcp/token` and SSE `endpoint` URL rewriting.
  - Unified CLI orchestrator + separate loopback-only live audit dashboard (`127.0.0.1:8933`).
  - Guardrails: per-IP failed-auth rate limiting & lockout (`429`), live MCP JSON-RPC audit log + instant Pause/Kill-Switch (`503`), and configurable Tailscale Funnel idle auto-off (`30m` default).
  - Zero runtime dependencies; `typescript` + `@types/node` as devDependencies for strict `tsc --noEmit`.
- Bootstrapped `AGENTS.md`, `spec/` files, and `scripts/typecheck.mjs` following `../puzzles` conventions.

## 2026-12-05 — MVP Implementation & Verification (`00001`)
- Implemented full zero-runtime-dependency MVP across `src/` and `bin/local-browser-mcp.js`:
  - `src/config.js`, `src/token-store.js`, `src/rate-limiter.js`, `src/audit-log.js`
  - `src/proxy-server.js` (fail-closed path-token auth on `/mcp/<TOKEN>`, `/sse/<TOKEN>`, `/messages/<TOKEN>` with optional `/browser` mount prefix, constant-time SHA-256 verification, `Host` rewrite to `127.0.0.1:<playwrightPort>`, per-IP `429` lockout, Pause Kill-Switch `503`, and chunk-safe legacy SSE `endpoint` URL rewriting)
  - `src/playwright-manager.js` (`--extension` default, `--isolated`/`--profile`/`--headless`/`--shared-browser-context`, blocked unsafe `--host`/`--allowed-hosts *`, Windows process-tree teardown via `taskkill /T /F`)
  - `src/tailscale-manager.js` (JSON status inspection, conflict guard refusing to overwrite Easy MCP on `/`, surgical `--https=<port> --set-path=<path> off`, never `reset`)
  - `src/idle-monitor.js` (configurable Tailscale Funnel inactivity auto-off while keeping local proxy/browser alive)
  - `src/dashboard-ui.js` & `src/dashboard-server.js` (hardened loopback-only `127.0.0.1:8933` control & SSE live audit dashboard with `Host` and `Origin`/`Sec-Fetch-Site` CSRF/DNS-rebinding protection)
  - `src/orchestrator.js` & `bin/local-browser-mcp.js` (`start`, `status`, `token`, `rotate-token`, `stop`, `help`)
- Verification results:
  - `npm run ci` exited `0`: `scripts/typecheck.mjs` verified 22 files with `// @ts-check` + JSDoc contracts, `tsc --noEmit` (`strict: true`, `noImplicitAny: true`) passed with 0 errors, and `node --test` passed 29/29 tests across 9 suites.
  - Live smoke test against real `@playwright/mcp@latest` (`--no-funnel --isolated --headless`) verified: `403` on unauthenticated `/mcp`, `200` on authenticated MCP `initialize` (`serverInfo.name = "Playwright"`), redacted audit recording, clean `stop` shutdown, and `tailscale funnel status` confirmed Easy MCP `/` -> `http://127.0.0.1:9494` remained completely untouched.
