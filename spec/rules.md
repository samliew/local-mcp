# Coding Standards & Security Guardrails

Automated invariants (doc size caps, `// @ts-check`, JSDoc syntax, forbidden `tailscale funnel reset` / `shell: true` / inline `<style>` / `font-size < 12px` / `timeout /t`, and MCP tool boolean annotations) are enforced by `npm run check:invariants`, `npm run lint`, and `npm run typecheck`. Commit prefix format is enforced by `.githooks/commit-msg`.

## 1. Architecture & Type Safety
- Use native ES Modules (`import`/`export`) targeting Node.js 22 LTS+. Justify any new runtime dependency before installing.
- Document exported functions, classes, and complex payloads with JSDoc (`@param`, `@returns`, `@type`, `@typedef`).
- Keep `src/local-browser/mcp-app/inspector.html` ignored in `.prettierignore` and `eslint.config.mjs`, keep `@modelcontextprotocol/ext-apps` and `esbuild` in `devDependencies`, and use a function replacer (`() => safeJs`) when bundling JS into HTML.
- New MCP tools require `zodSchema`, `inputSchema`, unit tests, and lockstep updates to hardcoded tool-count tests, `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs`.
- Batch tools (`*_batch`, `*_snapshot`) require bounded concurrency, shared char/byte budgets, optional `stopOnError`, `ctx.signal` cancellation, per-item error capture, and a single batched approval for mutations.
- **No Cross-Service Imports**: Service directories (`src/local-*/`) must never import from another service directory. Promote reusable primitives into `src/shared/` and re-export from the original path.
- **MCP 2-Aligned Tool Contracts**: Every MCP tool requires `zodSchema`, `inputSchema`, `outputSchema` (direct or via `src/shared/output-schemas.js`), and all 4 literal boolean `annotations`. `tools/list` is deterministically sorted lexicographically for prompt-cache stability.
- **CLI Flag Parsing**: Never skip `parseConfig` flag parsing for commands that accept global flags (such as `doctor --no-funnel --data-dir`). Register command-specific flags (`--json`, `--fix`) explicitly in `src/shared/config.js`.
- **Deterministic vs. Task-Agent Services**: `local-db`, `local-automation`, and `local-ssh` are purely deterministic and intentionally omit LLM Task Agent tools and dashboard settings cards (unlike `browser`, `folder`, `terminal`, `desktop`, `download`, and `connector`).

## 2. Security Guardrails (Non-Negotiable)
- **Strict Loopback Binding**: Playwright MCP (`8931`) and Gateway (`8932`) MUST bind strictly to `127.0.0.1`. Dashboard (`8933`) defaults to `127.0.0.1` and only binds `0.0.0.0` when `dashboardLanEnabled` is explicitly enabled with private-subnet/allowlist + `Host`/`Origin` checks.
- **Constant-Time Auth & Fail-Closed Routing**: Verify tokens via `crypto.timingSafeEqual` over equal-length SHA-256 digests. Reject unmatched paths and invalid tokens with `403 Forbidden`.
- **Host Header Rewrite**: Rewrite upstream `Host` to `127.0.0.1:<playwrightPort>` when proxying to Playwright MCP.
- **Zero Secret Leakage**: Never log, print to audit feeds, or persist raw secret tokens or `agentSecrets` in `state.json`. Redact with `redactToken()` / `maskConnectorUrl()`.
- **Tailscale Coexistence Safety**: Inspect `tailscale funnel status --json` before enabling, refuse to clobber unrelated mounts, and tear down only our `(port, path)` with `off`.
- **Dashboard Hardening**: Never expose port `8933` via tunnel. Validate `Host` on every request and `Origin` / `Sec-Fetch-Site` on every `POST`.
- **SSRF Guard Return Contract**: `validateOutboundUrl()` (`src/shared/ssrf-guard.js`) returns `{ ok, reason }` and does not throw; always check `res.ok` explicitly.
- **Minimal Subprocess Environment & No Shell Injection**: Invoke external binaries with `execFile`/`spawn` (`shell: false`, explicit arg arrays) and a minimal allowlisted env (never raw `process.env`).
- **Scoped Verification Caching**: Never cache security-sensitive discovery (`resolvePath`, `listDevices`) globally; limit short-TTL caches to within-operation verification.
- **Local LLM Probing & Secret-Free Recipes**: Probe local runners strictly on `127.0.0.1`, filter non-chat models via `NON_CHAT_MODEL_RE`, and never persist resolved `{{secretKey}}` values in `recipes.json`.
- **MCP App Read-Only Boundary**: Keep `*_app_get_state` / `*_app_get_screenshot` read-only and redacted; restrict mutating operator controls (`browser_app_decide_approval`, `browser_app_set_read_only`, `lmcp_*`) to same-machine localhost (`isSameMachineRequest(req)`) or the loopback dashboard.
- **Scoped CSP & Secret Isolation**: Operational service dashboards MUST keep `img-src 'self' data:`; only documentation views (`/hub`) may opt into `HUB_HTML_CSP` (`img-src 'self' data: https:`) via `sendDashboardHtml(..., { csp })`. Keep reversible secrets (`sshSecrets`, connector tokens) out of `SettingsStore.getPublic()` and preserve target SSH TOFU `knownHostKeys` additively during backup restore.
