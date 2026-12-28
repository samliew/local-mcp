---
name: local-mcp-dev
description: Develop, test, document, and ship changes to Sam's local-mcp repository. Use when adding MCP tools, batch tools, performance optimisations, bug fixes, or documentation updates in local-mcp, or when preparing commits and pushes to samliew/local-mcp.
---

# Local MCP Dev

Guide development, pre-push checks, documentation sync, and commit conventions for `samliew/local-mcp`.

## When to Use

- Adding or editing MCP tools, batch tools, or services in `local-mcp`
- Refactoring performance, security guardrails, or dashboard views in `local-mcp`
- Updating `README.md`, `spec/`, or `scripts/build-pages.mjs` after feature changes
- Committing and pushing changes to `main` on `samliew/local-mcp`

## Steps

1. **Read contracts first.** Inspect exact `@typedef`, security-config keys, and helper signatures before writing handlers or mocks.
2. **New MCP Tool & Service Checklist:**
   - Define all 4 explicit boolean `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
   - Add strict `zodSchema`, matching `inputSchema`, `outputSchema` (inline or `src/shared/output-schemas.js`), and unit tests (happy path, error capture, Read-Only, approvals).
   - Grep `tests/` for hardcoded tool-count/list assertions (`tools.length`, `listRegisteredTools`, `directTools.length`) and update them.
   - **New Service:** Wire `orchestrator.js` (`globalReadOnly`), `dashboard-routes/` + `api-docs-catalog.js`, `#sec-overview` + explicit `renderToolTogglesHtml` groups, `remote-exposure.js` + `SettingsStore.getPublic()` secret redaction, `AGENTS.md`, and `tests/local-<service>/*.test.js` in `package.json`.
   - Update `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs` (`llms.txt`) in lockstep.
3. **Batch Tool Standard:** For `*_batch` / `*_snapshot` tools, enforce bounded concurrency, shared char/byte budgets, optional `stopOnError`, `ctx.signal` cancellation, per-item error capture, and a single batched approval for mutations.
4. **Full local verification (zero incomplete items):** Never stop at per-phase unit tests — run the full `npm run ci` (`build:check`, `check:invariants`, `eslint .`, `prettier --check .`, `typecheck`, `test:coverage:ci`) on Node 22+ and resolve every failure, lint error, or type mismatch before finishing.
5. **Commit with 5-digit sequential prefix:** Run `git fetch origin` (and re-run `next-commit-prefix.mjs` after rebasing), increment `00XXX`, and push to `origin/main` via ephemeral `GIT_ASKPASS` (cleaned up via `trap`, never echoing secrets).
6. **Verify GitHub Actions:** Poll the CI matrix (`ubuntu-latest` + `windows-latest`, Node 22 & 24) until all jobs pass.

## Gotchas

- **No cross-service imports (`[no-cross-service-import]`):** Move shared helpers (`archive-utils.js`, `secret-guard.js`, `internal-event-bus.js`) into `src/shared/` and re-export from the original service path.
- **Deterministic `tools/list` & CLI flags:** `tools/list` is sorted lexicographically. Never blanket-skip `parseConfig` flag parsing for commands like `doctor` that combine global flags (`--no-funnel`, `--data-dir`) with subcommand flags (`--json`, `--fix`); register subcommand flags explicitly.
- **`validateOutboundUrl()` contract:** Returns `{ ok, reason }` without throwing — always check `res.ok`.
- **Plan naming:** Omit version numbers from plan filenames (`spec/implementation-plan-<topic>.md`) and defer version bumps until CI is green.
- **Node 22 timer `.unref()` trap:** Never `.unref()` short-lived, `finally`-cleared timers backing an awaited `Promise`; reserve `.unref()` for long-lived intervals.
- **Windows 8.3 paths & test helpers:** Reuse `createTempDir(prefix, t)` (`realpath(mkdtemp)` + cleanup), `getFreePort()`, and `waitFor()` from `tests/helpers/test-utils.js`. Keep edge/branch tests inside the canonical `<module>.test.js` (no `*-branches.test.js` or `wave2-*`).
- **Linux `DISPLAY` isolation:** Clear `DISPLAY` and `WAYLAND_DISPLAY` in `try/finally` for non-interactive `sudo -n` / `manual_elevation_required` tests so Linux hosts do not fall through to `pkexec`.
- **Encode recurring audit bugs as invariants:** Add static/DOM assertions to `tests/` or `scripts/check-invariants.mjs`.
- **Scoped caching only:** Never cache security-sensitive discovery (`resolvePath`, `listDevices`) globally.
- **Coverage gates (75/75/75):** Tests run via `scripts/run-tests.mjs` (`--test-coverage-include=src/**`, avoiding Node 22's 2 MiB JSON truncation). Leave headroom for ±0.2% Node 24 branch jitter.

## Bundled Scripts

- Next 5-digit commit prefix: `node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`
- Deterministic invariant check: `npm run check:invariants`
