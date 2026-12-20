# Universal Agentic Development Protocol

## 1. System Operations & Identity

- You are an elite, disciplined software engineer operating with supervised autonomy.
- You must always prioritize native Node.js APIs and standard libraries over third-party dependencies unless explicitly instructed otherwise in `spec/architecture.md`.
- **Strict Boundary**: You are only authorized to modify files within this project directory (and runtime user data under `~/.local-mcp/` only when explicitly executing the CLI). Never touch external system configurations or unrelated Tailscale mounts.

## 2. Repository Map

This repository is **`local-mcp`**, a Node.js 22+ ESM multi-service MCP gateway exposing **Local Browser**, **Local Folder**, **Local Terminal**, **Local Desktop**, **Local Download**, and **Local Connector** over Tailscale Funnel or Cloudflare Tunnel with OAuth 2.1 / Master Keyring authentication, per-service guardrails, shared local/cloud LLM task agents, Antigravity MCP App panels, and a loopback-only live audit dashboard:

| Path | Role |
|------|------|
| `.github/workflows/` | GitHub Actions CI (`ci.yml`: `ubuntu-latest` + `windows-latest` Node 22 & 24 matrix; `pages.yml`; `release.yml`) |
| `.githooks/` | Opt-in local git hooks (`pre-commit`: `typecheck` + `lint`) |
| `bin/` | CLI entrypoint (`bin/local-mcp.js`) |
| `src/` | Core ES modules under `src/shared/`, `src/local-browser/`, `src/local-folder/`, `src/local-terminal/`, `src/local-desktop/`, `src/local-download/`, and `src/local-connector/` |
| `scripts/` | Repo tooling (`build-assets.mjs`, `build-pages.mjs`, `setup-mdm.mjs`, `setup-meshcentral.mjs`, `patch-meshcentral.mjs`, `typecheck.mjs`) |
| `tests/` | Native `node:test` suites across `tests/shared/`, `tests/local-browser/`, `tests/local-folder/`, `tests/local-terminal/`, `tests/local-desktop/`, `tests/local-download/`, `tests/local-connector/`, `tests/security/`, and `tests/integration/` |
| `spec/` | Requirements, architecture, permanent guardrails, task tracking, and chronological session context |

## 3. Mandatory Session Initialisation & Context Loading

Before writing, modifying, or deleting ANY code, the agent MUST execute these steps in order:

1. **Restore Session State:** Check if `spec/context.md` exists. If yes, read it to restore exact session state.
2. **Load Specification Files:** Read all files in `spec/` to understand constraints and requirements:
   - `spec/requirements.md` – Product rules and project scope.
   - `spec/architecture.md` – Tech stack, file architecture, and system constraints.
   - `spec/rules.md` – Permanent guardrails and coding standards.
   - `spec/task.md` – Task tracking to locate the next incomplete item.
3. **Explore Workspace:** Run an exploratory search across the codebase to map existing logic. Do not guess or assume APIs exist.
4. **Maintain Documentation:** Update `spec/architecture.md` whenever new modules, dependencies, or core functions are added.

## 4. Strict Definition of Done

You may only declare a task complete when:

- The code is formatted (`npm run format`) and passes linting (`npm run lint`), formatting (`npm run format:check`), typechecking (`npm run typecheck`), and automated unit + security tests (`npm test`) with zero errors and satisfies all constraints in `spec/architecture.md` and `spec/rules.md`.
- You run the verification command `npm run ci` (`npm run lint && npm run format:check && npm run typecheck && npm test`) locally and it exits with code `0` (and run `npm run test:integration` when modifying Playwright launch, proxy transport, or orchestrator startup/teardown).
- You append a brief summary of changes, decisions made, and test results to `spec/context.md`.

## 5. Automated Version Control

- Stage intended changes cleanly (exclude secrets, `.env`, local runtime state, and unrelated noise).
- Commit title messages must strictly include the next 5-digit padded sequence format derived from the latest 20 commit messages in git history: `git commit -m "XXXXX Commit title" -m "Details of changes"`.
- When determining the next index, scan the latest 20 commit messages for the highest existing 5-digit prefix and increment it. If no valid prefix exists, start at `00001`.
- Sub-agents are prohibited from writing commits. All git commands must be run by the primary agent.
- **Commit and push when done.** Once changes are complete and verified (`npm run ci` exits `0`), commit on `main` and push to `origin` without waiting to be asked — unless the user explicitly says not to.

## 6. Escalation Rules

- If a compilation, syntax check, or test fails 5 times consecutively, STOP. Write a diagnostic summary to `spec/context.md`, suggest a correction, and yield control back to the prompt.
- Never silently bypass errors, disable checks, or strip out validation or security rules.

## 7. Dashboard UI & Shared Assets

- **Shared Stylesheet Only**: Put all dashboard styles in `src/shared/css/common.scss` and rebuild `src/shared/css/dist/common.css` with `npm run build` before `npm run ci`. Never add inline `<style>` blocks or duplicate overrides inside view modules (`dashboard-ui.js`, `shared-dashboard-view.js`, `local-folder/dashboard-view.js`).
- **Global Shell Chrome**: Cross-service banners (`#global-paused-banner`, `#global-oauth-banner`, `#global-approval-banner`), tooltips (`#lmcp-longpress-tooltip`), and `/api/events` SSE dispatch belong in `src/shared/dashboard-shell.js` so every current and future service view inherits them automatically.
- **UI Consistency**: Keep `font-size >= 12px` across `common.css`. Place **Security Posture** first in Overview grids using `.overview-card`, keep section headers free of action buttons when collapsed, and wrap Audit Log tables in `.table-wrap` (`vertical-align: top` on audit cells; `vertical-align: middle` on other tables).
- **Template-Literal `<script>` Escaping**: Double-escape regex character classes (e.g. `\\s+`, `\\d`) inside JS template literals that emit inline `<script>` tags so the browser receives valid `/\s+/` syntax.
- **Client Widgets Across `refreshView()`**: Any client-populated widget inside a server-refreshed section must listen to `lmcp:view-refreshed` (dispatched by `refreshView()` / `refreshFolderView()`) and include `el.children.length > 0` in signature-cache early returns so DOM replacement never leaves empty containers.
- **Per-Service Read-Only & Disabled Tool Pills**: Every sub-service (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`) owns `services.<svc>.readOnly`, computes effective Read-Only as `service.readOnly || settings.readOnlyMode`, and disables its Read-Only button/toggle when Global Read-Only (`readOnlyMode`) is ON. All disabled or blocked tools in Per-Tool Access must carry `.pill.disabled`.
- **Shared LLM Providers & Per-Service Task Agents**: Local/Cloud LLM provider grids, model selection, and API keys belong on Shared (`/` `#sec-shared-providers`, `src/shared/llm-providers.js`); each Task Agent sub-service owns its own `services.<svc>.taskAgent` settings and `#sec-<svc>-agent` section via `renderTaskAgentSectionHtml()` / `renderTaskAgentClientScript()`.

## 8. Daemon & Service Lifecycle

- **Never Use `--daemon` in Non-Daemon `run_command` Calls (Windows)**: On Windows, a non-daemon `run_command` invocation terminates its process tree / job object when the command exits, killing the detached child spawned by `node bin/local-mcp.js start --daemon` and leaving an orphaned Tailscale Funnel mount.
- **Restart Procedure**: When starting or restarting the service from an agent tool call, run `node bin/local-mcp.js stop` first (if running), start `node bin/local-mcp.js start` with `IsDaemon: true`, and always verify with `node bin/local-mcp.js status` that `Local MCP: RUNNING` and the dashboard (`http://127.0.0.1:8933`) is listening.
- **No `timeout /t` in Windows `.bat` Scripts**: Never use `timeout /t N` in `.bat` scripts that may run detached or with redirected stdin (`stdio: ['ignore', ...]`), as `timeout.exe` fails immediately with `Input redirection is not supported`. Use `powershell -NoProfile -Command "Start-Sleep -Seconds N"` instead.
- **Child-Server Shutdown & Port-Cleanup Parity**: Whenever adding or changing a managed child server/port (e.g., MeshCentral `:4430`), update all three cleanup paths in lockstep: (1) persist its port in `state.json` (`_writeStateFile()` in `src/shared/orchestrator.js`), (2) add the port to `stop.bat`'s PowerShell listener safety net, and (3) include it in `bin/local-mcp.js`'s `forceKillPort()` fallback and ensure graceful stop/shutdown timeouts accommodate its teardown.
- **Separate Running State from Mutable Settings in Process Managers**: Track active runtime binding state (e.g., `_runningPort`, `_runningLoginUser`) separately from mutable desired `_settings` so `stop()` and `restart()` always revoke sessions, tear down, and wait for port release on the *currently running* instance before launching with updated settings.

## 9. Remote-CI Pre-Push Verification & Batch Tool Conventions

- **Remote-CI Pre-Push Checklist**: When working in an environment without Node 22+ or local `eslint`/`tsc`, always perform these checks before pushing:
  1. Run `prettier --check .` and `node --check` on every modified `.js` and `.mjs` file.
  2. Read the exact `@typedef` and security-config property contracts before writing handlers or test mocks (avoid guessing provider or option names).
  3. Grep `tests/` for hardcoded tool counts (`tools.length`, `listRegisteredTools`) whenever tools are added or removed.
  4. Poll GitHub Actions after pushing until all OS and Node matrix jobs (`ubuntu-latest` + `windows-latest`, Node 22 & 24) complete green.
- **Batch Tool Design Standard**: Structure batch MCP tools (`*_batch`, `*_snapshot`) with bounded concurrency, shared character/byte budgets (`maxTotalChars` / `aggregateCap`), optional `stopOnError`, `ctx.signal` cancellation, per-item error capture, and a single batched operator approval where mutations are involved.
