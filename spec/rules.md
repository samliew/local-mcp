# Coding Standards & Security Guardrails

Mechanical invariants (doc budgets, `// @ts-check`, security, UI/wizard parity, `desktop-wiring-required`, `.bat` safety, and MCP tool contracts — see `scripts/check-invariants.mjs`) are enforced by `npm run check:invariants`, `npm run lint`, and `npm run typecheck`. Commit prefixes are enforced by `.githooks/commit-msg`.

## 1. Architecture & Type Safety

- Use native ES Modules (`import`/`export`) targeting Node.js 22 LTS+ with JSDoc (`@param`, `@returns`, `@type`, `@typedef`) on exported APIs. Justify any new runtime dependency before installing.
- Keep `src/local-browser/mcp-app/inspector.html` ignored in `.prettierignore` and `eslint.config.mjs`, keep `@modelcontextprotocol/ext-apps` and `esbuild` in `devDependencies`, and use a function replacer (`() => safeJs`) when bundling JS into HTML.
- **MCP Tool Contracts**: Every MCP tool requires strict `zodSchema`, matching `inputSchema`, `outputSchema` (kept 1-to-1 with `src/shared/output-schemas.js` when registered there), all 4 literal boolean `annotations`, concise description (`<= 200` chars), unit tests, and lockstep updates to tool-count tests, `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs`. `tools/list` is sorted lexicographically.
- **Batch Tool Standard**: `*_batch` / `*_snapshot` tools require bounded concurrency, shared char/byte budgets, optional `stopOnError`, `ctx.signal` cancellation, per-item error capture, a single batched approval for mutations, and step-schema parity with delegated single-tool parameters.
- **CLI Flag Parsing**: Never blanket-skip `parseConfig` flag parsing for commands combining global flags (`--no-funnel`, `--data-dir`) with subcommand flags (`--json`, `--fix`); register command flags explicitly in `src/shared/config.js`.
- **Single Source of Truth for Constants & Schemas**: Import canonical provider/secret IDs (`VALID_CLOUD_PROVIDER_IDS`, `SECRET_PROVIDER_IDS`) and preset step/timeout limits instead of duplicating string or numeric literals across stores, orchestrators, tools, and inline scripts.
- **Deterministic vs. Task-Agent Services**: `local-db`, `local-automation`, and `local-ssh` are deterministic and intentionally omit LLM Task Agent tools and dashboard settings cards.

## 2. Security Guardrails (Non-Negotiable)

- **Strict Loopback Binding**: Playwright MCP (`8931`) and Gateway (`8932`) MUST bind strictly to `127.0.0.1`. Dashboard (`8933`) defaults to `127.0.0.1` and binds `0.0.0.0` only when `dashboardLanEnabled` is explicitly enabled with private-subnet/allowlist + `Host`/`Origin` checks.
- **Constant-Time Auth & Fail-Closed Routing**: Verify tokens via `crypto.timingSafeEqual` over equal-length SHA-256 digests. Reject unmatched paths and invalid tokens with `403 Forbidden`.
- **Host Header Rewrite**: Rewrite upstream `Host` to `127.0.0.1:<playwrightPort>` when proxying to Playwright MCP.
- **Zero Secret Leakage**: Never log, print to audit feeds, or persist raw tokens or `agentSecrets` in `state.json`. Redact with `redactToken()` / `maskConnectorUrl()`.
- **Tailscale Coexistence**: Inspect `tailscale funnel status --json` before enabling, refuse to clobber unrelated mounts, and tear down only our `(port, path)` with `off`.
- **Dashboard Hardening**: Never expose port `8933` via tunnel. Validate `Host` on every request and `Origin` / `Sec-Fetch-Site` on every `POST`.
- **Minimal Subprocess Env & No Shell Injection**: Invoke external binaries with `execFile`/`spawn` (`shell: false`, explicit arg arrays) and a minimal allowlisted env.
- **Scoped Verification Caching**: Never cache security-sensitive discovery (`resolvePath`, `listDevices`) globally; limit short-TTL caches to within-operation verification.
- **Local LLM Probing & Secret-Free Recipes**: Probe local runners strictly on `127.0.0.1`, filter non-chat models via `NON_CHAT_MODEL_RE`, and never persist resolved `{{secretKey}}` values in `recipes.json`.
- **MCP App Read-Only Boundary**: Keep `*_app_get_state` / `*_app_get_screenshot` read-only and redacted; restrict mutating operator controls (`browser_app_*`, `lmcp_*`) to same-machine localhost (`isSameMachineRequest(req)`) or the loopback dashboard.
- **Mandatory Non-Grantable Password Approval**: Desktop/UI actions targeting password elements (`isPassword: true`) must always require explicit per-action approval (non-grantable) even when `approvalRequired` is `false`, failing closed (`PASSWORD_ELEMENT_BLOCKED`) if no approval callback is wired.
- **Scoped CSP & Secret Isolation**: Operational service dashboards keep `img-src 'self' data:`; only `/hub` opts into `HUB_HTML_CSP` (`img-src 'self' data: https:`) via `sendDashboardHtml(..., { csp })`. Keep reversible secrets (`sshSecrets`, connector tokens) out of `SettingsStore.getPublic()` and preserve SSH TOFU `knownHostKeys` additively on restore.
