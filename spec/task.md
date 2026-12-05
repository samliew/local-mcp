# Task Tracking & Implementation Roadmap

## Active Milestone: MVP Release (`v0.1.0`) — COMPLETED

- [x] Initialize git repository (`main`), create private GitHub repo `samliew/local-browser-mcp`, configure `package.json`, `tsconfig.json`, `jsconfig.json`, `.gitignore`, `README.md`
- [x] Bootstrap `AGENTS.md`, `spec/*`, and `scripts/typecheck.mjs` adapted from `../puzzles`
- [x] Implement core modules: `src/config.js`, `src/token-store.js`, `src/rate-limiter.js`, `src/audit-log.js`
- [x] Implement authenticating reverse proxy: `src/proxy-server.js` (Streamable HTTP + legacy SSE rewriting + rate limit + pause kill-switch)
- [x] Implement process & tunnel managers: `src/playwright-manager.js`, `src/tailscale-manager.js`, `src/idle-monitor.js`
- [x] Implement loopback-only audit dashboard, orchestrator, and CLI: `src/dashboard-ui.js`, `src/dashboard-server.js`, `src/orchestrator.js`, `bin/local-browser-mcp.js`
- [x] Implement unit and HTTP integration test suite under `tests/unit/` (9 suites, 29 tests)
- [x] Run `npm run ci`, perform live local smoke check against real `@playwright/mcp@latest`, verify Easy MCP Funnel mount untouched, commit `00001`, and push to `origin main`
