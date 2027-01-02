# Local MCP Agent Guide

**`local-mcp`** — Node.js 22+ ESM multi-service MCP gateway (`Local Browser`, `Local Folder`, `Local Terminal`, `Local Desktop`, `Local Download`, `Local Connector`, `Local DB`, `Local Automation`, `Local SSH`, `Local Agents`) with OAuth 2.1 / Master Keyring auth, Tailscale/Cloudflare tunnels, LLM task agents, Antigravity MCP App panels, and a loopback-only dashboard (`127.0.0.1:8933`).

## Commands

- Pre-ship check (`--full-ci` or `--test <path>`): `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs`
- Symbol/route/tool locator (use before reading files >500 L): `node scripts/find-symbol.mjs <file> [query]`
- Compact coverage / context-budget reports: `node .agents/skills/local-mcp-dev/scripts/coverage-summary.mjs`, `node scripts/context-budget-report.mjs`
- Standard npm scripts: `npm run build`, `npm run format`, `npm run ci`, `npm run test:integration`
- Daemon restart (Windows): `node bin/local-mcp.js stop`, start `node bin/local-mcp.js start` as a daemon (never `--daemon` in a non-daemon shell), then `node bin/local-mcp.js status`.

## On-Demand Context Index

Do **not** load all of `spec/` upfront. Read only what matches your task:

| When touching... | Read / Use |
| --- | --- |
| Files >500 lines (`orchestrator.js`, `browser-agent.js`, `browser-proxy.js`, `dashboard-server.js`, `settings-store.js`) | `node scripts/find-symbol.mjs <file> [query]` before reading whole files |
| New services, modules, or gateway wiring | `spec/architecture.md` (structural changes only) |
| Core invariants or canonical terms | `spec/architecture.md` (§6 Core Invariants, §7 Shared Glossary) |
| Security boundaries, auth, SSRF, subprocesses, tunnels | `spec/rules.md` + `.agents/skills/service-hardening/SKILL.md` |
| Product scope or active roadmap | `spec/requirements.md`, `spec/task.md` (history in `spec/archive/`) |
| Recent session history | `spec/context.md` (rolling `<12 KB`; archive older entries) |
| Adding MCP tools, batch tools, or shipping changes | `.agents/skills/local-mcp-dev/SKILL.md` |
| Dashboard CSS/HTML or MCP App panels | `.agents/skills/dashboard-and-mcp-app-ui/SKILL.md` |
| CI debugging / Git Data API pushes | `.agents/skills/github-ci-triage/SKILL.md` |
| Version bump / npm / MCP Registry release | `.agents/skills/release-and-registry/SKILL.md` |

## Repository Map

- `bin/local-mcp.js` — CLI entrypoint
- `src/shared/` — Orchestrator, gateway, OAuth, dashboard server/shell, LLM providers, security guards
- `src/local-{browser,folder,terminal,desktop,download,connector,db,automation,ssh,agents}/` — Per-service tools, managers, views, `mcp-app/` panels
- `scripts/` — `build-assets.mjs`, `build-pages.mjs`, `check-invariants.mjs`, `context-budget-report.mjs`, `typecheck.mjs`, `find-symbol.mjs`
- `tests/` — Native `node:test` suites (`npm run test:coverage:ci` gates: 80/80/80)
- `.github/workflows/` — `ci.yml` (`ubuntu-latest` + sharded `windows-latest`, Node 22 & 24), `pages.yml`, `release.yml`

## Non-Negotiable Rules (Not Caught by CI)

Automated static rules (doc budgets, security, UI/dashboard parity, `no-raw-ssr-switch`, `table-wrap-a11y`, `no-nested-label`, `no-manual-prev-disabled`, `btn-label-hide-sm-aria-label`, `no-cross-service-import`, `no-edge-test-files`, `no-raw-mkdtemp`, `no-versioned-plan-filename`, `no-innerhtml-in-mcp-app`, `no-duplicate-beforeunload`, `validate-outbound-url-checked`, `desktop-wiring-required`, `.bat`, and MCP tool contracts) are enforced by `npm run check:invariants`.

- **Anti-bloat rule**: Any addition to `AGENTS.md`, `spec/rules.md`, or `.agents/skills/*/SKILL.md` must trim or graduate equal prose elsewhere.
- **Scope & native-first**: Modify only repo files (and `~/.local-mcp/` via CLI). Prefer native Node APIs over new deps.
- **No silent bypasses**: Never disable checks, security guards, or validation rules. After 5 consecutive check failures, stop, log diagnostics in `spec/context.md`, and yield.
- **Lifecycle parity**: When adding/changing a managed child server port, update `state.json` (`_writeStateFile()`), `stop.bat`, and `forceKillPort()` together. Track running bind state separately from mutable `_settings`.
- **Node 22 timer `.unref()`**: Never call `.unref()` on short-lived, `finally`-cleared timers backing an awaited `Promise`.
- **Visual & deterministic test hygiene**: Run headless Playwright checks (`1440px` + `390px`) after CSS or view edits. Read contracts before mocking, use `createTempDir()` and `waitFor()` from `tests/helpers/test-utils.js`, and leave headroom for ±0.2% Node 24 branch jitter.
- **Zero incomplete items & plan audit**: Run full `npm run ci`, audit every planned helper/setting/schema/`llms.txt` item 1-to-1 before archiving plans to `spec/done/`.
- **Commits & push**: Use the next 5-digit prefix (`next-commit-prefix.mjs`). Sub-agents never commit. Push verified changes to `origin main` unless told otherwise, then poll CI until all matrix jobs pass.
- **Desktop:** `desktop_ui_tree`+`desktop_act_element` -> region -> `normalized_1000`; co-drive + `desktop_hud(done)`. Setup: `AGENT_SETUP.md`.
