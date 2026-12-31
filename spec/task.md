# Task Tracking & Active Roadmap

Completed historical milestones (`v0.1.0` – `v1.7.0`) are archived in `spec/archive/roadmap-v0.1-v1.7.md`; completed implementation plans live in `spec/done/`.

## Active / Queued Work

- [x] **Quick Wins, Token Efficiency, Service Power-Ups & MCP 2 Prep**: Completed and archived to `spec/done/implementation-plan-quick-wins-and-mcp2-prep.md`.
- [x] **Master Upgrade Campaign (Waves 0–4)**: Completed across all 9 services and shared core (security/guards, dashboard route extraction & perf, consolidated UI/CSS/MCP App pass, Wave 4 features, monolithic test splits, shared dynamic footer, startup runtime cache, and `test:coverage:ci` ratcheted from `75/75/75` to `80/80/80` at 93.76% L / 82.62% B / 85.98% F); archived to `spec/done/implementation-plan-master-upgrade.md` and per-service plans in `spec/done/`.
- [ ] **Coverage 85/85/85 Follow-Up**: Lift remaining branch coverage above 85% and ratchet `package.json` `test:coverage:ci` from `80/80/80` to `85/85/85`.
- [ ] **Monolith Modularisation**: `dashboard-server.js` route extraction is complete; `DashboardController` extraction from `src/shared/orchestrator.js` remains deferred.
- [ ] **Rust Browser Backends (Draft)**: Evaluate `spec/drafts/implementation-plan-rust-browser-backends.md`.
