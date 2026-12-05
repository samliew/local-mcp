# Coding Standards & Permanent Guardrails

## 1. Syntax & Modular Architecture
- Use modern native ES Modules (`import`/`export`) targeting Node.js 22 LTS+.
- Keep runtime dependencies strictly at zero unless approved with a full Dependency Analysis.
- Avoid `var`, legacy callback pyramids, and shell string interpolation when spawning external commands.

## 2. Type Safety, Linting & JSDoc
- Include `// @ts-check` on line 1 (or line 2 directly after `#!/usr/bin/env node`) of every `.js` and `.mjs` file.
- Document every exported function, class, parameter, return type, and complex payload with strict JSDoc tags (`@param`, `@returns`, `@type`, `@typedef`).
- Run `npm run format` before verification; all code must pass `npm run ci`: ESLint (`npm run lint`), Prettier (`npm run format:check`), `node scripts/typecheck.mjs`, `tsc --noEmit` (`strict: true`, `noImplicitAny: true`), and `tests/unit/` + `tests/security/` suites.
- Run `npm run test:integration` when modifying Playwright process launch, proxy transport, or orchestrator startup/teardown.
- **MCP App Bundle Sync**: Rebuild `src/mcp-app/inspector.html` via `npm run build:app` after any edit to `src/mcp-app/app.js` or `src/mcp-app/template.html` (and after `npm run format` if Prettier reformats `template.html`). Keep `src/mcp-app/inspector.html` in `.prettierignore` and `eslint.config.mjs` `ignores`, keep `@modelcontextprotocol/ext-apps` and `esbuild` strictly in `devDependencies`, and always use a function replacer (`() => safeJs`) in `String.prototype.replace` when injecting bundled JS into HTML so minified `$&`/`$'`/`$$` sequences are not interpreted.

## 3. Security Guardrails (Non-Negotiable)
- **Strict Loopback Binding**: Playwright MCP, the Auth Reverse Proxy, and the Local Dashboard MUST bind strictly to `127.0.0.1`. Never bind to `0.0.0.0` or pass `--allowed-hosts '*'` to Playwright MCP.
- **Constant-Time Auth & Fail-Closed Routing**: Verify path tokens using `crypto.timingSafeEqual` over equal-length SHA-256 digests. Reject all unmatched paths and invalid tokens with `403 Forbidden`.
- **Host Header Rewrite**: Always rewrite the upstream `Host` header to `127.0.0.1:<playwrightPort>` when proxying to Playwright MCP.
- **Zero Secret Leakage**: Never log, print to audit feeds, or persist in `state.json` the secret access token (except explicit `token` / `rotate-token` CLI output or explicit reveal/copy in the loopback-only dashboard). Always pass error messages and URLs through `redactToken()`.
- **Tailscale Coexistence Safety**: Never invoke `tailscale funnel reset`. Always inspect `tailscale funnel status --json` before enabling, refuse to clobber a different service on the same `(port, path)`, and tear down only our specific `(port, path)` with `off`.
- **Dashboard Hardening**: Never expose the dashboard port via Funnel. Validate `Host` (`127.0.0.1:<port>` / `localhost:<port>`) on every request and validate `Origin` / `Sec-Fetch-Site` on every `POST` mutation to prevent DNS rebinding and CSRF.
- **No Shell Injection**: Invoke `tailscale` via `child_process.execFile` with explicit argument arrays.
- **Local LLM Probing & Model Filtering**: Probe local runners strictly via `127.0.0.1` IPv4 loopback (never `localhost`) and filter out non-chat models (image, embedding, audio, TTS, whisper) via `NON_CHAT_MODEL_RE` when auto-selecting models.
- **Deterministic-First & Secret-Free Recipes**: Keep `browser_run_task` deterministic-first (recipe replay -> fast-path -> LLM) and never persist raw secrets or resolved `{{secretKey}}` values in `recipes.json`.
- **MCP App Read-Only Boundary**: Keep all `visibility: ['app']` MCP App tools strictly read-only (mutating operator controls like approvals and policy toggles remain exclusively on the loopback dashboard), register read-only inspector/app tools in `READ_ONLY_ALLOWED_TOOLS`, and keep `structuredContent` compact (well under 1 MiB, secret-redacted) with screenshots fetched lazily via app-only tools.

## 4. Automated Version Control
- All commits must use the 5-digit padded sequence format:
  `git commit -m "XXXXX Commit title" -m "Details of changes"`
- Scan prior commits for the highest 5-digit prefix and increment it (start at `00001`).
- Sub-agents must never run git commands.
- Commit and push verified changes (`npm run ci` exits `0`) to `origin main` unless explicitly told otherwise.

## 5. Operational Boundaries & Context Logging
- Append new completed phases and verification results to the end of `spec/context.md` in chronological order.
- Update `spec/architecture.md` and `spec/task.md` whenever modules or requirements change.
