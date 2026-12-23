# Local MCP Agent Guide

**`local-mcp`** — Node.js 22+ ESM multi-service MCP gateway (`Local Browser`, `Local Folder`, `Local Terminal`, `Local Desktop`, `Local Download`, `Local Connector`, `Local DB`, `Local Automation`) with OAuth 2.1 / Master Keyring auth, Tailscale/Cloudflare tunnels, LLM task agents, Antigravity MCP App panels, and a loopback-only dashboard (`127.0.0.1:8933`).

## Commands

- Build assets (required after editing `common.scss` or `mcp-app/`): `npm run build`
- Full CI gate (runs `build:check`, `check:invariants`, `lint`, `format:check`, `typecheck`, `test:coverage:ci`): `npm run ci`
- Format: `npm run format`
- Integration tests (when changing Playwright launch, proxy transport, or orchestrator startup/teardown): `npm run test:integration`
- Daemon restart (Windows): Run `node bin/local-mcp.js stop`, start `node bin/local-mcp.js start` as a daemon (never `--daemon` in a non-daemon shell — Windows kills the child tree), then verify `node bin/local-mcp.js status`.

## On-Demand Context Index

Do **not** load all of `spec/` upfront. Read only what matches your task:

| When touching... | Read / Use |
| --- | --- |
| Files over ~500 lines (`orchestrator.js`, `browser-agent.js`, `browser-proxy.js`, `dashboard-server.js`, `settings-store.js`) | Call `file_outline` / `read_symbol` before reading whole files |
| New services, modules, or gateway wiring | `spec/architecture.md` (update only for structural changes) |
| Security boundaries, auth, SSRF, subprocesses, tunnels | `spec/rules.md` §2 |
| Product scope or requirements | `spec/requirements.md` |
| Planning multi-step work or checking active roadmap | `spec/task.md` |
| Recent session history | `spec/context.md` (rolling `<12 KB`; older history in `spec/archive/`) |
| Adding MCP tools, batch tools, or shipping changes | `.agents/skills/local-mcp-dev/SKILL.md` |
| Dashboard CSS/HTML or MCP App panels | `.agents/skills/dashboard-and-mcp-app-ui/SKILL.md` |
| CI debugging / polling | `.agents/skills/github-ci-triage/SKILL.md` |
| Version bump / npm / MCP Registry release | `.agents/skills/release-and-registry/SKILL.md` |

## Repository Map

- `bin/local-mcp.js` — CLI entrypoint
- `src/shared/` — Orchestrator, gateway, OAuth, dashboard server/shell, LLM providers, security guards
- `src/local-{browser,folder,terminal,desktop,download,connector,db,automation}/` — Per-service MCP tools, managers, dashboard views, `mcp-app/` panels
- `scripts/` — `build-assets.mjs`, `build-pages.mjs`, `check-invariants.mjs`, `typecheck.mjs`, setup scripts
- `tests/` — Native `node:test` suites (`npm run test:coverage:ci` gates: 75% lines / 75% branches / 75% functions)
- `.github/workflows/` — `ci.yml` (`ubuntu-latest` + `windows-latest`, Node 22 & 24), `pages.yml`, `release.yml`
- `.githooks/` — Opt-in hooks (`pre-commit`, `commit-msg`)

## Non-Negotiable Rules (Not Fully Caught by CI)

- **Scope & native-first**: Modify only files inside this repo (and `~/.local-mcp/` only when running the CLI). Prefer native Node.js APIs over new dependencies.
- **No silent bypasses**: Never disable checks, security guards, or validation rules. If a check fails 5 times consecutively, stop, log diagnostics in `spec/context.md`, and yield.
- **Lifecycle parity**: When adding/changing a managed child server port, update `state.json` (`_writeStateFile()`), `stop.bat`, and `forceKillPort()` together. Track running bind state separately from mutable `_settings`.
- **Node 22 timer `.unref()`**: Never call `.unref()` on short-lived, `finally`-cleared timers backing an awaited `Promise`.
- **Windows temp paths**: Wrap `mkdtemp(...)` in `await realpath(...)` in tests checking `realpathSync()` or symlink guards.
- **Test & coverage hygiene**: Read constructor/JSDoc contracts before authoring mocks, run `npm run typecheck` (`tsc --noEmit`) on `// @ts-check` tests before pushing, batch coverage additions targeting the lowest-branch modules, and leave headroom above the 75% gate because Node 24 V8 branch coverage fluctuates ±0.1–0.2% across runs. Diff per-file coverage reports when totals unexpectedly stall.
- **Commits & push**: Use the next 5-digit prefix (`node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`). Sub-agents must never commit. Push verified changes (`npm run ci` exit `0`) to `origin main` unless told otherwise, then poll CI until all 4 matrix jobs pass.
