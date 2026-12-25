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

1. **Read contracts before writing code or mocks.** Inspect the exact `@typedef`, security-config property names, and helper signatures in the target service before authoring handlers or unit tests.
2. **Follow the New MCP Tool Checklist.** Whenever adding a tool:

   - Define all four explicit boolean `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
   - Add a strict `zodSchema`, matching `inputSchema`, and unit tests covering happy paths, error capture, Read-Only mode, and approvals.
   - Grep `tests/` for hardcoded tool-count assertions (`tools.length`, `listRegisteredTools`) and update them.
   - **New Service Checklist:** Wire `orchestrator.js` (with `globalReadOnly`), `dashboard-routes/` + `api-docs-catalog.js`, `#sec-overview` + explicit `renderToolTogglesHtml` groups, `remote-exposure.js` + `SettingsStore.getPublic()` secret redaction, `AGENTS.md`, and `tests/local-<service>/*.test.js` across `test`/`test:coverage`/`test:coverage:ci`.
   - Update `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs` (`llms.txt`) in lockstep.

3. **Apply the Batch Tool Standard.** For `*_batch` or `*_snapshot` tools, enforce bounded concurrency, shared character or byte budgets, optional `stopOnError`, `ctx.signal` cancellation, per-item error capture, and a single batched operator approval for mutations.
4. **Run local pre-push verification.** Run `prettier --check .` and `node --check` on every modified `.js` and `.mjs` file. If Node 22+ is available locally, run `npm run ci`.
5. **Commit with the 5-digit sequential prefix.** Run `git fetch origin` first (and re-run `next-commit-prefix.mjs` after any rebase so concurrent pushes never collide on prefix numbers), increment the highest 5-digit prefix (`00XXX`), and push to `origin/main` using an ephemeral `GIT_ASKPASS` script (cleaned up via `trap`) and credentials from memory without echoing secrets.
6. **Verify GitHub Actions.** Poll the CI matrix (`ubuntu-latest` and `windows-latest` on Node 22 and 24) until all jobs pass before concluding.

## Gotchas

- **Node 22 timer `.unref()` trap:** Never call `.unref()` on short-lived, `finally`-cleared timers that back an awaited `Promise`. Node 22's `node:test` exits early with `Promise resolution is still pending but the event loop has already resolved`. Reserve `.unref()` strictly for long-lived background intervals and idle-eviction timers.
- **Windows 8.3 temp paths:** Wrap `mkdtemp(path.join(os.tmpdir(), ...))` in `await realpath(...)` in symlink or `realpathSync` tests so `RUNNER~1` short paths match canonical paths on Windows CI.
- **Test organization & shared helpers:** Do not create separate `*-branches.test.js` or roadmap-named (`wave2-*`, `v17-*`) test files—add branch/edge-case tests to the primary `<module>.test.js` file. Reuse `createTempDir(prefix, t)` (handles `realpath(mkdtemp)` + `t.after` cleanup), `getFreePort()`, and `waitFor()` (instead of hardcoded `setTimeout` sleeps) from `tests/helpers/test-utils.js`.
- **Linux desktop `DISPLAY` isolation in elevation tests:** Tests exercising non-interactive `sudo -n` / `manual_elevation_required` paths must temporarily clear `process.env.DISPLAY` and `process.env.WAYLAND_DISPLAY` in a `try/finally` block, otherwise Linux hosts/VMs with X11/Wayland fall through to `pkexec`.
- **Encode recurring audit bugs as invariants:** When a review or visual test catches a repeatable bug (missing tool categories, raw checkboxes, double carets), add a static/DOM assertion to `tests/` or `scripts/check-invariants.mjs`.
- **Scoped caching only:** Never cache security-sensitive discovery calls (`resolvePath`, `listDevices`) globally; scope short-TTL caches only to redundant within-operation verification.
- **Coverage gates & Node 22 2 MiB JSON limit:** Keep overall coverage comfortably above the CI thresholds (`lines >= 75%`, `branches >= 75%`, `functions >= 75%`). Unit tests run via `scripts/run-tests.mjs` with `"--test-coverage-include=src/**"` to measure source coverage accurately and prevent Node 22's built-in coverage collector from truncating JSON at 2 MiB. Node 24 V8 branch coverage can fluctuate ±0.1–0.2% between runs, so batch targeted tests for the lowest-branch modules in one commit, check constructor JSDoc contracts before mocking, run `npm run typecheck` (`tsc --noEmit`) on `// @ts-check` tests, and diff per-file coverage reports when totals stall.

## Bundled Scripts

- Next 5-digit commit prefix: `node .agents/skills/local-mcp-dev/scripts/next-commit-prefix.mjs`
- Deterministic invariant check (also part of `npm run ci`): `npm run check:invariants`
