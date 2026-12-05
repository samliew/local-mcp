# Task Tracking & Implementation Roadmap

## Milestone: `v0.2.0` — Usability, Guardrails, Performance & Desktop UX — COMPLETED

- [x] Install pinned runtime packages (`@playwright/mcp`, `uqr`, `open`, `systray2`, `node-notifier`) with built-in `.d.ts` types
- [x] Implement persistent `config.json` (`src/settings-store.js`) with CLI > env > config.json > defaults precedence
- [x] Implement Proxy-Level Tool Guardrails (`src/policy-engine.js`: Read-Only Mode, SSRF/internal-URL blocking, domain blocklist/allowlist)
- [x] Implement opt-in Interactive Tool Approval Queue (`src/approval-queue.js`) with live dashboard Approve/Deny & desktop toast alerts
- [x] Upgrade `src/proxy-server.js` with policy enforcement, approval holding, loopback HTTP `keepAlive` pooling, and native `node:zlib` Brotli/Gzip response compression
- [x] Upgrade `src/audit-log.js` with daily-rotated persistent JSONL logs, startup hydration, retention pruning, and JSONL/CSV export
- [x] Upgrade `src/playwright-manager.js` to launch local pinned `@playwright/mcp` binary directly (<500ms) with exponential-backoff crash auto-restart
- [x] Add desktop UX (`src/notifier.js`, `src/desktop-tray.js`, `--open`, detached `--daemon` mode)
- [x] Upgrade loopback dashboard (`src/dashboard-server.js`, `src/dashboard-ui.js`) with QR codes (`uqr`), tabbed client snippets, Settings UI, Pending Approvals queue, and audit search/export
- [x] Add comprehensive unit & integration tests (12 suites) and verify `npm run ci` + live local & `--daemon` smoke checks

## Completed Earlier Milestones
- [x] `v0.1.0` (`00001`, `00002`): Initial MVP bootstrap, authenticating reverse proxy, Tailscale Funnel `/browser` coexistence with Easy MCP, loopback audit dashboard, and full security/reliability code review hardening.
