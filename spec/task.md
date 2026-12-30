# Task Tracking & Active Roadmap

Completed historical milestones (`v0.1.0` – `v1.7.0`) are archived in `spec/archive/roadmap-v0.1-v1.7.md`; completed implementation plans live in `spec/done/`.

## Active / Queued Work

- [x] **Quick Wins, Token Efficiency, Service Power-Ups & MCP 2 Prep**: Completed and archived to `spec/done/implementation-plan-quick-wins-and-mcp2-prep.md`.
- [/] **Master Upgrade Campaign (Waves 0–3, Milestone 1)**: Coordinating all 9 services + shared core in `spec/implementation-plan-master-upgrade.md` (Wave 0 baseline complete; Waves 1–3 cover shared security/guards, dashboard perf & route extraction, and single shared UI/CSS/MCP App pass).
- [ ] **Coverage 85/85 Gate (Wave 4 / Milestone 2)**: Raise remaining branch/function coverage and split monolithic test suites alongside Wave 4 service feature upgrades (`spec/implementation-plan-master-upgrade.md`), then ratchet `package.json` `test:coverage:ci` from `75/75/75` to `85/85/85`.
- [ ] **Monolith Modularisation**: `dashboard-server.js` route extraction is scheduled in Wave 2 (`spec/implementation-plan-master-upgrade.md`); `DashboardController` extraction from `src/shared/orchestrator.js` remains deferred.
- [ ] **Rust Browser Backends (Draft)**: Evaluate `spec/drafts/implementation-plan-rust-browser-backends.md`.
