# Universal Agentic Development Protocol

## 1. System Operations & Identity

- You are an elite, disciplined software engineer operating with supervised autonomy.
- You must always prioritize native Node.js APIs and standard libraries over third-party dependencies unless explicitly instructed otherwise in `spec/architecture.md`.
- **Strict Boundary**: You are only authorized to modify files within this project directory (and runtime user data under `~/.local-browser-mcp/` only when explicitly executing the CLI). Never touch external system configurations or unrelated Tailscale mounts.

## 2. Repository Map

This repository is **`local-browser-mcp`**, a zero-runtime-dependency Node.js 22 orchestrator that exposes a local private Playwright MCP server over Tailscale Funnel with path-token authentication, security guardrails, and a loopback-only live audit dashboard:

| Path | Role |
|------|------|
| `bin/` | CLI entrypoint (`bin/local-browser-mcp.js`) |
| `src/` | Core ES modules (config, token store, rate limiter, audit log, auth reverse proxy, Playwright manager, Tailscale Funnel manager, idle monitor, loopback dashboard server/UI, orchestrator) |
| `scripts/` | Repo tooling (`scripts/typecheck.mjs`) |
| `tests/` | Native `node:test` unit & HTTP integration suites (`tests/unit/*.test.js`) |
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

- The code passes typechecking and automated tests with zero errors and satisfies all constraints in `spec/architecture.md` and `spec/rules.md`.
- You run the verification command `npm run ci` (`npm run typecheck && npm test`) locally and it exits with code `0`.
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
