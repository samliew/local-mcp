# Task Tracking & Active Roadmap

Completed historical milestones (`v0.1.0` – `v1.7.0`) are archived in `spec/archive/roadmap-v0.1-v1.7.md`; completed implementation plans live in `spec/done/`.

## Active / Queued Work
- [ ] **Comprehensive Code, Test Suite & Frontend UI/UX Audit Remediation**: Execute the 7-wave remediation plan in `spec/implementation-plan-code-test-ui-audit.md` (167 verified findings: 20 Critical, 63 High, 59 Medium, 25 Low across Shared Core, all 8 services, Dashboard + 9 MCP App panels, and the 165-file test suite).
- [ ] **Coverage 85/85 Gate**: Raise remaining branch (**80.69% → ≥85%**) and function (**82.42% → ≥85%**) coverage across `orchestrator.js`, `browser-proxy.js`, `browser-agent.js`, and `local-desktop/tools.js`, then ratchet `package.json` `test:coverage:ci` from `75/75/75` to `85/85/85`.
- [ ] **Monolith Modularisation**: Extract `DashboardController` wiring from `src/shared/orchestrator.js` into `src/shared/orchestrator-controller.js` and split domain route handlers out of `src/shared/dashboard-server.js`.
- [ ] **MCP Toolset Profiles**: Add `compact` vs `full` per-service toolset profiles to trim live per-turn `inputSchema` token overhead on `/mcp`.
- [ ] **Rust Browser Backends (Draft)**: Evaluate `spec/drafts/implementation-plan-rust-browser-backends.md`.
