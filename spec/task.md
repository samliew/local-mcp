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
- [x] `v0.1.0` (`00001`, `00002`): Initial MVP bootstrap, authenticating reverse proxy, Tailscale Funnel `/browser` coexistence with existing root mounts, loopback audit dashboard, and full security/reliability code review hardening.

## Milestone: `v0.3.0` — MCP Intelligence, Visual Telemetry & Operator Diagnostics — COMPLETED

- [x] Install `sharp` (`^0.35.6`) for proxy-level base64 PNG → JPEG/WebP screenshot optimization (default 1280px max width, quality 80)
- [x] Implement `src/mcp-transform.js` (Read-Only `tools/list` filtering for JSON + Streamable HTTP SSE, `sharp` optimization, and 10-item `ScreenshotGallery` ring buffer)
- [x] Implement `src/telemetry.js` (`p50`/`p95` latency percentiles, HTTP & screenshot bytes saved, top tools, auto-recovered sessions)
- [x] Upgrade `src/proxy-server.js` with transparent stale-session auto-recovery (`400`/`404 Session not found` → re-initialize + replay)
- [x] Upgrade `src/idle-monitor.js`, `src/dashboard-server.js`, `src/dashboard-ui.js`, and `src/desktop-tray.js` with live "What the AI Sees" screenshot gallery + lightbox, telemetry card, `+15m/+30m/+1h` quick Funnel extend, and screenshot/session-recovery Settings controls
- [x] Implement `src/doctor.js` (`npm run doctor`) and `src/startup-installer.js` (`npm run install-startup` / `uninstall-startup`, starting `--daemon` with Tailscale Funnel ON by default)
- [x] Add comprehensive tests (`mcp-transform.test.js`, `doctor-startup.test.js`, extended `idle-monitor`, `proxy-server`, `dashboard-server`) — 48/48 passing

## Milestone: `v0.4.0` — Local & Cloud LLM Browser Task Agent (`browser_run_task`) — COMPLETED

- [x] Implement `src/llm-secrets-store.js` (`0o600` `~/.local-browser-mcp/llm-secrets.json` + env precedence + masked summaries)
- [x] Implement `src/llm-providers.js` (auto-detect across 14 local runners + 6 cloud fallback providers including Google AI Studio, Google Cloud Vertex AI API/ADC, OpenRouter, OpenAI, Anthropic, Custom Local/Cloud + per-provider dynamic enable/disable)
- [x] Implement `src/browser-agent.js` (`browser_run_task` plain-language multi-step sub-agent with `{{secret}}` substitution, full `PolicyEngine`/`ApprovalQueue`/`AuditLog` checks per sub-step, and accessibility-first + optional vision fallback)
- [x] Integrate dynamic `tools/list` injection, Streamable HTTP SSE progress streaming, and inline credential redaction across `mcp-transform.js`, `policy-engine.js`, `audit-log.js`, `proxy-server.js`, and `orchestrator.js`
- [x] Upgrade `dashboard-server.js`, `dashboard-ui.js`, `doctor.js`, and CLI with Task Agent card, per-provider on/off toggle switches, probe/test buttons, and write-only API key inputs
- [x] Add comprehensive tests (`llm-secrets-store.test.js`, `llm-providers.test.js`, `browser-agent.test.js`, and extended `proxy-server`, `dashboard-server`, `mcp-transform`, `settings-store`, `audit-log`) — 56/56 passing

## Milestone: `v0.5.0` — Dev Workflow, CI/CD & Testing Strategy — COMPLETED

- [x] Install ESLint + Prettier devDependencies and configure `eslint.config.mjs`, `.prettierrc`, and `.prettierignore`
- [x] Add `.github/workflows/ci.yml` (`ubuntu-latest` + `windows-latest` Node 22 matrix running lint, format check, `npm run ci`, and `npm audit --audit-level=high`)
- [x] Add opt-in `.githooks/pre-commit` (`typecheck` + `lint`) and `npm run test:coverage` (`--experimental-test-coverage`)
- [x] Add `tests/security/adversarial.test.js`, `tests/integration/playwright-mcp.test.js` (`npm run test:integration`), and `tests/unit/dashboard-ui.test.js`
- [x] Update `spec/architecture.md`, `spec/rules.md`, `spec/task.md`, `spec/context.md`, and `AGENTS.md`
