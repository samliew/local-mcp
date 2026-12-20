# Coding Standards & Permanent Guardrails

## 1. Syntax & Modular Architecture
- Use modern native ES Modules (`import`/`export`) targeting Node.js 22 LTS+.
- Prioritize native Node.js APIs; justify any new runtime dependency with a Dependency Analysis before installing.
- Avoid `var`, legacy callback pyramids, and shell string interpolation when spawning external commands.

## 2. Type Safety, Linting & JSDoc
- Include `// @ts-check` on line 1 (or line 2 directly after `#!/usr/bin/env node`) of every `.js` and `.mjs` file.
- Document every exported function, class, parameter, return type, and complex payload with strict JSDoc tags (`@param`, `@returns`, `@type`, `@typedef`).
- Put all dashboard styles in `src/shared/css/common.scss` and rebuild `src/shared/css/dist/common.css` + `src/local-browser/mcp-app/inspector.html` via `npm run build` before `npm run ci`.
- Run `npm run format` before verification; all code must pass `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test`).
- Run `npm run test:integration` when modifying Playwright process launch, proxy transport, or orchestrator startup/teardown.
- **MCP App Bundle Sync**: Keep `src/local-browser/mcp-app/inspector.html` in `.prettierignore` and `eslint.config.mjs` `ignores`, keep `@modelcontextprotocol/ext-apps` and `esbuild` in `devDependencies`, and use a function replacer (`() => safeJs`) in `String.prototype.replace` when bundling JS into HTML.
- **Timer `.unref()` Guardrail (Node 22 Compatibility)**: Never call `.unref()` on bounded, `finally`-cleared timers that back an awaited `Promise` (e.g., task deadlines, port-polling retries, or `_runWithTimeout`), as Node 22's `node:test` runner exits early with `Promise resolution is still pending but the event loop has already resolved`. Reserve `.unref()` strictly for long-lived background intervals and idle-eviction timers (e.g., OCR worker eviction or daily audit pruning).
- **Windows Temp-Path Canonicalisation**: In tests comparing `os.tmpdir()` paths against `realpathSync()` or symlink-escape guards, wrap `mkdtemp(...)` in `await realpath(...)` so Windows 8.3 short paths (`RUNNER~1`) match canonical paths.
- **New MCP Tool Checklist**: Every new MCP tool must define all four explicit boolean `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), a strict `zodSchema`, `inputSchema`, unit tests, and lockstep updates to hardcoded tool-count assertions (`tests/local-terminal/tools.test.js`, `tests/local-download/download-tools.test.js`), `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs` (`llms.txt`).

## 3. Security Guardrails (Non-Negotiable)
- **Strict Loopback Binding**: Playwright MCP (`8931`) and Gateway (`8932`) MUST bind strictly to `127.0.0.1`. Never bind them to `0.0.0.0` or pass `--allowed-hosts '*'` to Playwright MCP. Dashboard (`8933`) defaults to strict `127.0.0.1` binding and may only bind `0.0.0.0` when `dashboardLanEnabled` is explicitly enabled, gated by private-subnet/custom IP/CIDR allowlist and strict `Host`/`Origin` checks.
- **Constant-Time Auth & Fail-Closed Routing**: Verify tokens using `crypto.timingSafeEqual` over equal-length SHA-256 digests. Reject unmatched paths and invalid tokens with `403 Forbidden`.
- **Host Header Rewrite**: Always rewrite the upstream `Host` header to `127.0.0.1:<playwrightPort>` when proxying to Playwright MCP.
- **Zero Secret Leakage**: Never log, print to audit feeds, or persist in `state.json` raw secret tokens or `agentSecrets`. Always redact secrets with `redactToken()` / `maskConnectorUrl()`.
- **Tailscale Coexistence Safety**: Never invoke `tailscale funnel reset`. Inspect `tailscale funnel status --json` before enabling, refuse to clobber unrelated mounts, and tear down only our `(port, path)` with `off`.
- **Dashboard Hardening**: Never expose the dashboard port (`8933`) via tunnel. Validate `Host` on every request and `Origin` / `Sec-Fetch-Site` on every `POST` mutation.
- **No Shell Injection**: Invoke `tailscale` and external binaries via `execFile` / `spawn` with explicit argument arrays (`shell: false`).
- **Minimal Subprocess Environment**: Never pass raw `process.env` into sidecars, CLIs, or shell runners; build a minimal allowlisted environment plus explicit service variables.
- **Scoped Verification Caching**: Never cache security-sensitive discovery calls globally (`resolvePath`, `listDevices`); restrict short-TTL caches strictly to redundant within-operation verification (e.g., `_resolveVerifiedNodeId`).
- **Local LLM Probing & Secret-Free Recipes**: Probe local runners strictly via `127.0.0.1`, filter non-chat models via `NON_CHAT_MODEL_RE`, and never persist resolved `{{secretKey}}` values in `recipes.json`.
- **MCP App Read-Only Boundary**: Keep `browser_app_get_state` / `browser_app_get_screenshot` read-only and payloads compact/redacted; mutating MCP App / unified operator controls (`browser_app_decide_approval`, `browser_app_set_read_only`, `lmcp_*`) are restricted to same-machine localhost (`isSameMachineRequest(req)`) or the loopback dashboard.

## 4. Automated Version Control
- Commit using the next 5-digit padded prefix from git history:
  `git commit -m "XXXXX Commit title" -m "Details of changes"`
- Sub-agents must never run git commands.
- Commit and push verified changes (`npm run ci` exits `0`) to `origin main` unless told otherwise.

## 5. Operational Boundaries & Context Logging
- Keep `spec/context.md` concise and updated in chronological order after verified work.
- Update `README.md`, `spec/architecture.md`, and `spec/task.md` whenever services, modules, or requirements change.
