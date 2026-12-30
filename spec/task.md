# Task Tracking & Active Roadmap

Completed historical milestones (`v0.1.0` – `v1.7.0`) are archived in `spec/archive/roadmap-v0.1-v1.7.md`; completed implementation plans live in `spec/done/`.

## Active / Queued Work

- [/] **Quick Wins, Token Efficiency, Service Power-Ups & MCP 2 Prep**: Executing the 12-phase plan in `spec/implementation-plan-quick-wins-and-mcp2-prep.md` (per-token `toolsetProfile` & MCP 2 contracts, OAuth/CIMD & API key TTL/quotas, observability/OTel, `local-folder`/`local-browser`/`local-terminal`/`local-db`/`local-ssh`/`local-connector`/`local-download`/`local-automation`/`local-desktop` extensions, cross-platform startup & headless CLI, and Dashboard/MCP App parity).
- [ ] **Coverage 85/85 Gate**: Raise remaining branch (**80.16% → ≥85%**) and function (**82.04% → ≥85%**) coverage across `orchestrator.js`, `browser-proxy.js`, `browser-agent.js`, and `local-desktop/tools.js`, then ratchet `package.json` `test:coverage:ci` from `75/75/75` to `85/85/85`.
- [ ] **Monolith Modularisation**: Extract `DashboardController` wiring from `src/shared/orchestrator.js` into `src/shared/orchestrator-controller.js` and split domain route handlers out of `src/shared/dashboard-server.js`.
- [ ] **Rust Browser Backends (Draft)**: Evaluate `spec/drafts/implementation-plan-rust-browser-backends.md`.
