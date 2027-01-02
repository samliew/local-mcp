---
name: local-mcp-dev
description: Develop, test, document, and ship changes to Sam's local-mcp repository. Use when adding MCP tools, batch tools, performance optimisations, bug fixes, or documentation updates in local-mcp, or when preparing commits and pushes to samliew/local-mcp.
---

# Local MCP Dev

Guide development, pre-push verification, documentation sync, and commit workflows for `samliew/local-mcp`.

## When to Use

- Adding or editing MCP tools, batch tools, or services in `local-mcp`
- Refactoring performance, security guardrails, or dashboard views
- Updating `README.md`, `spec/`, or `scripts/build-pages.mjs` after feature changes
- Committing and pushing changes to `main` on `samliew/local-mcp`

## Steps

1. **Read contracts first.** Inspect `@typedef`, security-config keys, and helper signatures before writing handlers or mocks. Use `node scripts/find-symbol.mjs <file> [query]` on files >500 lines.
2. **New MCP Tool & Service Checklist** (canonical contracts in `spec/rules.md` §1):
   - Add unit tests covering happy path, error capture, Read-Only Mode, and approvals (including non-grantable password-element approval where applicable).
   - Grep `tests/` for hardcoded tool-count/list assertions (`tools.length`, `listRegisteredTools`, `directTools.length`) and update them.
   - **New Service:** Wire `orchestrator.js` (`globalReadOnly`), `dashboard-routes/` + `api-docs-catalog.js`, `#sec-overview` + explicit `renderToolTogglesHtml` groups, `remote-exposure.js` + `SettingsStore.getPublic()` secret redaction, `AGENTS.md`, and `tests/local-<service>/*.test.js` in `package.json`.
   - Sync `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs` (`buildLlmsTxt()`) in lockstep.
3. **Wiring & Parity Audit (especially after multi-phase plans):** Before archiving a plan to `spec/done/`, verify 1-to-1 that every new helper is wired into `service.js`/`tools.js` (not only called by tests), every new `settings-store.js` field is merged and propagated, inline `outputSchema` matches `src/shared/output-schemas.js`, every new inline-script endpoint/key, non-2xx handler, and `refreshSectionIds` target is verified, and `scripts/build-pages.mjs` (`buildLlmsTxt()`) is updated.
4. **Full local verification:** Run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` on Node 22+ and resolve every failure before pushing.
5. **Commit with 5-digit sequential prefix:** Run `next-commit-prefix.mjs` (or verify remote `HEAD` via API), increment `00XXX`, and push to `origin/main` (use `.agents/skills/github-ci-triage/scripts/gh-api-push.py` in sandboxed environments, or replay local commits via `git rev-list --reverse <base>..HEAD` over the Git Data API).
6. **Verify GitHub Actions:** Poll the sharded CI matrix (`Static checks` + `ubuntu-latest` Node 22/24 + `windows-latest` Node 22/24 shards 1/2 & 2/2) until all jobs pass.

## Gotchas

- **Linux `DISPLAY` isolation:** Clear `DISPLAY` and `WAYLAND_DISPLAY` in `try/finally` for non-interactive `sudo -n` / `manual_elevation_required` tests so Linux hosts do not fall through to `pkexec`.
- **Encode recurring audit bugs as invariants:** Prefer adding a static/DOM check in `scripts/check-invariants.mjs` or `tests/` over adding prose to rules/skills.
- **Attribute-order-independent SSR tests:** When testing HTML emitted by shared builders (`renderSwitchHtml`, `renderTableWrapHtml`, etc.), assert individual attributes (`includes('id="x"')`, `includes('role="switch"')`) rather than exact attribute-order regexes.
- **Coverage gates (80/80/80):** Tests run via `scripts/run-tests.mjs` (`--test-coverage-include=src/**`, avoiding Node 22's 2 MiB JSON truncation). Leave headroom for ±0.2% Node 24 branch jitter.

## Bundled Scripts

- Pre-ship check: `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs [--full-ci | --test <path>]`
- Next 5-digit commit prefix: `node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`
- Compact coverage summary: `node .agents/skills/local-mcp-dev/scripts/coverage-summary.mjs`
