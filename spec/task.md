# Task Tracking & Active Roadmap

Completed historical milestones (`v0.1.0` – `v1.7.0`) are archived in `spec/archive/roadmap-v0.1-v1.7.md`; completed implementation plans live in `spec/done/`.

## Active / Queued Work
- [x] **Comprehensive Code, Test Suite & Frontend UI/UX Audit Remediation**: Completed all 7 waves of `spec/implementation-plan-code-test-ui-audit.md` (`00460`–`00467`, CI green across all 4 matrix jobs).
- [ ] **UX, Usability & Performance Enhancements (Quick Wins + High-Impact UX)**: Execute the 7-phase plan in `spec/implementation-plan-ux-and-performance.md` (`@leeoniya/ufuzzy`, `cronstrue`, `lru-cache` + pre-compressed `.br` assets + `AuditStore` percentiles, `jsonc-parser` one-click client connect, CodeMirror 6 lazy editor, side-by-side diff viewer, `@dagrejs/dagre` workflow DAG visualiser).
- [ ] **Coverage 85/85 Gate**: Raise remaining branch (**80.16% → ≥85%**) and function (**82.04% → ≥85%**) coverage across `orchestrator.js`, `browser-proxy.js`, `browser-agent.js`, and `local-desktop/tools.js`, then ratchet `package.json` `test:coverage:ci` from `75/75/75` to `85/85/85`.
- [ ] **Monolith Modularisation**: Extract `DashboardController` wiring from `src/shared/orchestrator.js` into `src/shared/orchestrator-controller.js` and split domain route handlers out of `src/shared/dashboard-server.js`.
- [ ] **MCP Toolset Profiles**: Add `compact` vs `full` per-service toolset profiles to trim live per-turn `inputSchema` token overhead on `/mcp`.
- [ ] **Rust Browser Backends (Draft)**: Evaluate `spec/drafts/implementation-plan-rust-browser-backends.md`.
