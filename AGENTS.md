# Local MCP Agent Guide

**`local-mcp`** — Node.js 22+ ESM multi-service MCP gateway (`Local Browser`, `Local Folder`, `Local Terminal`, `Local Desktop`, `Local Download`, `Local Connector`, `Local DB`, `Local Automation`, `Local SSH`) with OAuth 2.1 / Master Keyring auth, Tailscale/Cloudflare tunnels, LLM task agents, Antigravity MCP App panels, and a loopback-only dashboard (`127.0.0.1:8933`).

## Commands

- Compact pre-ship check (format, build, invariants, lint, typecheck; add `--full-ci` or `--test <path>`): `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs`
- Symbol/route/tool line locator (use before reading files >500 lines): `node scripts/find-symbol.mjs <file> [query]`
- Compact coverage summary: `node .agents/skills/local-mcp-dev/scripts/coverage-summary.mjs`
- Standard npm scripts: `npm run build`, `npm run format`, `npm run ci`, `npm run test:integration`
- Daemon restart (Windows): Run `node bin/local-mcp.js stop`, start `node bin/local-mcp.js start` as a daemon (never `--daemon` in a non-daemon shell — Windows kills the child tree), then verify `node bin/local-mcp.js status`.

## On-Demand Context Index

Do **not** load all of `spec/` upfront. Read only what matches your task:

| When touching... | Read / Use |
| --- | --- |
| Files over ~500 lines (`orchestrator.js`, `browser-agent.js`, `browser-proxy.js`, `dashboard-server.js`, `settings-store.js`) | Run `node scripts/find-symbol.mjs <file> [query]` (or `file_outline` / `read_symbol`) before reading whole files |
| New services, modules, or gateway wiring | `spec/architecture.md` (update only for structural changes) |
| Security boundaries, auth, SSRF, subprocesses, tunnels | `spec/rules.md` §2 + `.agents/skills/service-hardening/SKILL.md` |
| Product scope or requirements | `spec/requirements.md` |
| Active roadmap or multi-step planning | `spec/task.md` (completed history in `spec/archive/`) |
| Recent session history | `spec/context.md` (rolling `<12 KB`; older history in `spec/archive/`) |
| Adding MCP tools, batch tools, or shipping changes | `.agents/skills/local-mcp-dev/SKILL.md` |
| Dashboard CSS/HTML or MCP App panels | `.agents/skills/dashboard-and-mcp-app-ui/SKILL.md` |
| CI debugging / polling | `.agents/skills/github-ci-triage/SKILL.md` |
| Version bump / npm / MCP Registry release | `.agents/skills/release-and-registry/SKILL.md` |

## Repository Map

- `bin/local-mcp.js` — CLI entrypoint
- `src/shared/` — Orchestrator, gateway, OAuth, dashboard server/shell, LLM providers, security guards
- `src/local-{browser,folder,terminal,desktop,download,connector,db,automation,ssh}/` — Per-service MCP tools, managers, dashboard views, `mcp-app/` panels
- `scripts/` — `build-assets.mjs`, `build-pages.mjs`, `check-invariants.mjs`, `typecheck.mjs`, `find-symbol.mjs`, setup scripts
- `tests/` — Native `node:test` suites (`npm run test:coverage:ci` gates: 75% lines / 75% branches / 75% functions)
- `.github/workflows/` — `ci.yml` (`ubuntu-latest` + `windows-latest`, Node 22 & 24), `pages.yml`, `release.yml`
- `.githooks/` — Opt-in hooks (`pre-commit`, `commit-msg`)

## Non-Negotiable Rules (Not Fully Caught by CI)

- **Scope & native-first**: Modify only files inside this repo (and `~/.local-mcp/` only when running the CLI). Prefer native Node.js APIs over new dependencies.
- **No silent bypasses**: Never disable checks, security guards, or validation rules. If a check fails 5 times consecutively, stop, log diagnostics in `spec/context.md`, and yield.
- **Lifecycle parity**: When adding/changing a managed child server port, update `state.json` (`_writeStateFile()`), `stop.bat`, and `forceKillPort()` together. Track running bind state separately from mutable `_settings`.
- **Node 22 timer `.unref()`**: Never call `.unref()` on short-lived, `finally`-cleared timers backing an awaited `Promise`.
- **Deterministic tests & Windows temp paths**: Use `createTempDir()` (wraps `mkdtemp` in `realpath`) and `waitFor()` from `tests/helpers/test-utils.js` — never raw `mkdtempSync` or fixed `setTimeout` polling sleeps. Do not create fragmented `*-edge.test.js` files (enforced by `check-invariants.mjs`).
- **Dashboard parity & visual checks**: Every service view must pass `title: 'Local <Name>'` (never append `— local-mcp`), include `#sec-overview` with `globalReadOnly: s.readOnlyMode`, pass explicit `renderToolTogglesHtml()` `groups` covering 100% of registered tool categories, use `class="sec-details"` / `class="section-summary"` (no double carets), and use shared `.toggle-list`/`.switch` controls (no raw checkboxes), add `aria-label`/`aria-labelledby`/`<caption>` to every `<table>` (enforced by `check-invariants.mjs`), and reuse `renderTelemetrySection()` + `window.escapeHtml`. Run a headless Playwright screenshot & overflow check (`1440px` + `390px`) after CSS or view changes.
- **Test & coverage hygiene**: Read constructor/JSDoc contracts before authoring mocks, run `ship-check.mjs` before pushing, and leave headroom above coverage gates because Node 24 V8 branch coverage fluctuates ±0.1–0.2% across runs.
- **Zero incomplete items & plan hygiene**: Never name implementation plans with version numbers, and never conclude a multi-phase plan with unresolved lint, typecheck, or test items. Always run the full `npm run ci` (`build:check`, `check:invariants`, `eslint .`, `prettier --check .`, `typecheck`, `test:coverage:ci`) and resolve every regression before finishing.
- **Cross-service sharing**: Never import directly across `src/local-<A>/` and `src/local-<B>/` (enforced by `check-invariants.mjs`). Promote shared helpers (e.g. `archive-utils.js`, `secret-guard.js`, `internal-event-bus.js`) into `src/shared/` and re-export from the original path.
- **Commits & push**: Use the next 5-digit prefix (`node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`). Sub-agents must never commit. Push verified changes (`npm run ci` exit `0`) to `origin main` unless told otherwise, then poll CI until all 4 matrix jobs pass.
