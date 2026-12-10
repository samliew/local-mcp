# Session Context & Chronological Log

## 2026-12-05 — Project Bootstrap & Architecture Alignment
- Initialized `local-browser-mcp` repository on branch `main` and created private GitHub repository `https://github.com/samliew/local-browser-mcp`.
- Audited live host Tailscale Funnel status: confirmed `https://sam-pc.pigeon-adelie.ts.net/` (port `443` `/` → `http://127.0.0.1:9494`) is actively used by an existing root service. Designed `local-browser-mcp` to default to `--https=443 --set-path=/browser` with conflict checking and surgical teardown so existing root mounts are never disturbed.
- Aligned design requirements:
  - `--extension` mode by default for `@playwright/mcp` with `--isolated` and `--profile` options.
  - Strict path-token authentication (`/mcp/<TOKEN>`, `/sse/<TOKEN>`, `/messages/<TOKEN>`) with persistent 256-bit token in `~/.local-browser-mcp/token` and SSE `endpoint` URL rewriting.
  - Unified CLI orchestrator + separate loopback-only live audit dashboard (`127.0.0.1:8933`).
  - Guardrails: per-IP failed-auth rate limiting & lockout (`429`), live MCP JSON-RPC audit log + instant Pause/Kill-Switch (`503`), and configurable Tailscale Funnel idle auto-off (`30m` default).
  - Zero runtime dependencies; `typescript` + `@types/node` as devDependencies for strict `tsc --noEmit`.
- Bootstrapped `AGENTS.md`, `spec/` files, and `scripts/typecheck.mjs` following `../puzzles` conventions.

## 2026-12-05 — MVP Implementation & Verification (`00001`)
- Implemented full zero-runtime-dependency MVP across `src/` and `bin/local-browser-mcp.js`:
  - `src/config.js`, `src/token-store.js`, `src/rate-limiter.js`, `src/audit-log.js`
  - `src/proxy-server.js` (fail-closed path-token auth on `/mcp/<TOKEN>`, `/sse/<TOKEN>`, `/messages/<TOKEN>` with optional `/browser` mount prefix, constant-time SHA-256 verification, `Host` rewrite to `127.0.0.1:<playwrightPort>`, per-IP `429` lockout, Pause Kill-Switch `503`, and chunk-safe legacy SSE `endpoint` URL rewriting)
  - `src/playwright-manager.js` (`--extension` default, `--isolated`/`--profile`/`--headless`/`--shared-browser-context`, blocked unsafe `--host`/`--allowed-hosts *`, Windows process-tree teardown via `taskkill /T /F`)
  - `src/tailscale-manager.js` (JSON status inspection, conflict guard refusing to overwrite an existing root mount on `/`, surgical `--https=<port> --set-path=<path> off`, never `reset`)
  - `src/idle-monitor.js` (configurable Tailscale Funnel inactivity auto-off while keeping local proxy/browser alive)
  - `src/dashboard-ui.js` & `src/dashboard-server.js` (hardened loopback-only `127.0.0.1:8933` control & SSE live audit dashboard with `Host` and `Origin`/`Sec-Fetch-Site` CSRF/DNS-rebinding protection)
  - `src/orchestrator.js` & `bin/local-browser-mcp.js` (`start`, `status`, `token`, `rotate-token`, `stop`, `help`)
- Verification results:
  - `npm run ci` exited `0`: `scripts/typecheck.mjs` verified 22 files with `// @ts-check` + JSDoc contracts, `tsc --noEmit` (`strict: true`, `noImplicitAny: true`) passed with 0 errors, and `node --test` passed 29/29 tests across 9 suites.
  - Live smoke test against real `@playwright/mcp@latest` (`--no-funnel --isolated --headless`) verified: `403` on unauthenticated `/mcp`, `200` on authenticated MCP `initialize` (`serverInfo.name = "Playwright"`), redacted audit recording, clean `stop` shutdown, and `tailscale funnel status` confirmed existing `/` -> `http://127.0.0.1:9494` remained completely untouched.

## 2026-12-05 — Security, Reliability & Connectivity Code Review (`00002`)
- Conducted full line-by-line audit of `src/` and `bin/` and fixed all identified issues:
  - **Rate-limiter XFF spoofing & eviction (`src/rate-limiter.js`)**: Switched `extractClientIp` from leftmost to rightmost `X-Forwarded-For` IP (appended directly by Tailscale Funnel's local hop) to prevent trivial XFF spoofing, and prioritized evicting unlocked buckets before locked buckets under IP-spray load.
  - **Dashboard CSRF & cross-site isolation (`src/dashboard-server.js`, `src/dashboard-ui.js`)**: Extended `Origin`/`Sec-Fetch-Site` checks to all `/api/*` endpoints (including `GET /api/status` and `/api/events`), required `Content-Type: application/json` on all `POST /api/*` mutations, disabled Node's 5m `requestTimeout` while keeping `headersTimeout = 30s`, escaped `'` in UI HTML escaping, and allowlisted outcome CSS classes.
  - **Windows `cmd.exe` elimination & process safety (`src/playwright-manager.js`)**: Spawned `node.exe` directly on `npx-cli.js` (`shell: false`) on Windows, hardened `.cmd`/`.bat` fallback quoting, added pre-spawn loopback port collision detection, added 500ms connect probe timeouts, serialized `start`/`stop`/`restart` with a lifecycle lock, and preserved `_lastError` on failed startup.
  - **Tailscale coexistence & activation check (`src/tailscale-manager.js`)**: Normalized `localhost`/trailing-slash targets, verified `after.active === true` in `enable()`, and added foreign-mount protection in `disable()` so `stop` never removes a mount owned by another service.
  - **Proxy reliability & connectivity (`src/proxy-server.js`)**: Added `upstreamRes` and SSE `rewriter` error handlers, early client-disconnect abort (`res.once('close')`), Node 22 `requestTimeout = 0` + `headersTimeout = 30s` for long-lived SSE streams, `Cookie` header stripping, absolute loopback SSE `endpoint` URL rewriting, and immediate `503` abort of in-flight requests when Kill-Switch engages.
  - **Orchestrator & CLI lifecycle (`src/orchestrator.js`, `bin/local-browser-mcp.js`, `src/config.js`, `src/token-store.js`)**: Deduplicated concurrent `stop()` via `_stopPromise`, added startup-abort checks between async phases, added throttled live dashboard state broadcasts on audit events, validated rate-limit/timeout minimums and `LBM_BROWSER_MODE`, distinguished unreachable vs HTTP errors in CLI API calls, added `SIGBREAK`/`SIGHUP`/`uncaughtException`/`unhandledRejection` teardown handlers, and redacted URL-encoded active tokens.
- Verified with `npm run ci` (22 files typechecked with 0 errors, **32/32** tests passing across 9 suites) and live Windows smoke test confirming direct `node npx-cli.js` spawn and clean shutdown.

## 2026-12-05 — `v0.2.0` Usability, Guardrails, Performance & Desktop UX (`00003`)
- Added 5 vetted runtime packages with first-party built-in `.d.ts` types: `@playwright/mcp`, `uqr`, `open`, `systray2`, and `node-notifier` (0 vulnerabilities). Kept single shared `~/.local-browser-mcp/token`.
- Implemented:
  - `src/settings-store.js` & `src/config.js`: Persistent atomic `~/.local-browser-mcp/config.json` with CLI > env > config.json > defaults precedence and live editing via Dashboard Settings UI (`POST /api/settings`).
  - `src/policy-engine.js`: Proxy-level Read-Only Mode (`-32001`), SSRF/internal-URL blocking ON by default (`localhost`, `127.0.0.1`, RFC1918, `169.254.169.254`, `*.ts.net`, `file://`, `chrome://`), and wildcard `blockedDomains` / `allowedDomains`.
  - `src/approval-queue.js`: Opt-in Interactive Tool Approval Queue for high-risk tools (`browser_evaluate`, `browser_run_code`, `browser_file_upload`, `browser_fill_form`) with live Dashboard Approve/Deny (`POST /api/approvals/:id/decide`) and desktop toast alerts.
  - `src/proxy-server.js`: Integrated policy guardrails + approvals, loopback `http.Agent({ keepAlive: true })` pooling, and native `node:zlib` Brotli/Gzip response compression for non-SSE responses `>= 1024B`.
  - `src/audit-log.js`: Daily-rotated persistent JSONL logs under `~/.local-browser-mcp/logs/`, startup hydration, retention pruning, and JSONL/CSV export (`GET /api/audit/export`).
  - `src/playwright-manager.js`: Direct local pinned `@playwright/mcp` `cli.js` launch (<500ms) + exponential-backoff crash auto-restart.
  - `src/notifier.js`, `src/desktop-tray.js`, `bin/local-browser-mcp.js`: Desktop toast notifications, system tray quick controls, `--open` auto-launch dashboard, and detached `--daemon` background mode (`npm run start:daemon`).
  - `src/dashboard-server.js` & `src/dashboard-ui.js`: QR code SVG (`GET /api/qr` via `uqr`), tabbed copyable client snippets (Claude Web/ChatGPT, Claude Desktop `mcp-remote`, Cursor, cURL), Pending Approvals banner, Settings panel, and searchable audit log with JSONL/CSV export.
- Verified:
  - `npm run ci` exited `0`: 30 files verified with `// @ts-check` + strict `tsc --noEmit`, and **41/41** tests passing across 12 suites.
  - Live `--daemon` smoke test confirmed 794ms cold startup via local `node cli.js`, valid SVG QR endpoint, clean `stop`, and existing `/` Funnel mount untouched.

## 2026-12-05 — `v0.2.0` Security, Reliability, Performance & Connectivity Audit (`00004`)
- Fixed all findings from adversarial `v0.2.0` code review:
  - **JSON-RPC batching bypass (`src/policy-engine.js`, `src/proxy-server.js`)**: Evaluated every `tools/call` element inside JSON-RPC batch arrays (blocking the entire batch on any policy violation and prompting sequentially if any item requires approval).
  - **IPv6-mapped IPv4, trailing-dot & DNS-based SSRF (`src/policy-engine.js`)**: Handled hex IPv4-mapped IPv6 (`[::ffff:7f00:1]` from Node's `URL` parser), stripped trailing dots (`localhost.`), and added 60s-cached async `dns.lookup()` SSRF checking (`checkUrlPolicyAsync` / `evaluateToolCallPolicyAsync`) to block domains like `localtest.me` / `127.0.0.1.nip.io` resolving to private/loopback IPs.
  - **ApprovalQueue client disconnect leak (`src/approval-queue.js`, `src/proxy-server.js`)**: Added `AbortSignal` cancellation wired to `res.once('close')` so dropped HTTP clients immediately clear pending Dashboard approvals.
  - **HTTP compression & destroyed-response guards (`src/proxy-server.js`)**: Honored `Accept-Encoding` `;q=0` exclusions, disabled compression on `HEAD`/`1xx`/`204`/`304`, and guarded `res.writeHead` if the client disconnected before upstream headers arrived.
  - **CSV formula injection (`src/audit-log.js`)**: Neutralized leading `[=+\-@\t\r]` spreadsheet formulas with leading `'` in `csvCell()`.
  - **Dashboard QR masking & non-clobbering approval countdown (`src/dashboard-ui.js`)**: Hid QR code (and deferred `/api/qr` fetch) until "Reveal Token" is active; updated only `.approval-ttl` text nodes on the 1s timer so Approve/Deny clicks are never swallowed by `innerHTML` rebuilds.
  - **Playwright crash retry, Settings NTFS race & daemon fast-fail (`src/playwright-manager.js`, `src/settings-store.js`, `src/orchestrator.js`, `bin/local-browser-mcp.js`)**: Continued exponential backoff when an auto-restart attempt fails, added 250ms port-release grace on Windows restart, serialized `SettingsStore.save()` via `_saveQueue`, synced `auditRetentionDays` live, and made `--daemon` detect immediate child exit and print `daemon.log` tail instead of waiting 30s.
- Verified with `npm run ci`: 30 files verified (`scripts/typecheck.mjs` + strict `tsc --noEmit`), **42/42** tests passing across 12 suites.

## 2026-12-05 — `v0.3.0` MCP Intelligence, Visual Telemetry & Operator Diagnostics (`00005`)
- Installed `sharp` (`^0.35.6`, built-in `.d.mts` types, 0 vulnerabilities).
- Implemented:
  - `src/mcp-transform.js`: Filters mutating tools out of `tools/list` in Read-Only Mode (both `application/json` and Streamable HTTP `text/event-stream`), optimizes base64 screenshots to resized JPEG/WebP via `sharp` (default max 1280px, JPEG q80), and maintains a 10-item `ScreenshotGallery` ring buffer.
  - `src/telemetry.js`: Tracks `p50`/`p95` request latencies, HTTP Brotli/Gzip + `sharp` screenshot bandwidth savings, per-tool call frequency, and auto-recovered stale MCP sessions.
  - `src/proxy-server.js`: Added transparent stale-session auto-recovery (caches `initialize`, maps `clientSessionId -> upstreamSessionId`, re-initializes + replays once on `400`/`404 Session not found`), integrated `transformMcpResponsePayload` and `TelemetryTracker`.
  - `src/idle-monitor.js`, `src/dashboard-server.js`, `src/dashboard-ui.js`, `src/desktop-tray.js`: Added quick Funnel extend (`+15m`, `+30m`, `+1h` in dashboard + `Extend Funnel +30m` in system tray), live "What the AI Sees" screenshot preview strip + lightbox (`GET /api/screenshots/:id`), Telemetry card, and Screenshot/Session-Recovery Settings.
  - `src/doctor.js` & `src/startup-installer.js`: Added `npm run doctor` environment/Tailscale/port diagnostics and `npm run install-startup` / `uninstall-startup` Windows Startup VBS autostart (starts `--daemon` with Funnel ON by default).
- Verified:
  - `npm run ci` exited `0`: 36 files verified (`scripts/typecheck.mjs` + strict `tsc --noEmit`), **48/48** tests passing across 14 suites.
  - Live `npm run doctor` reported `Overall: READY` (all 8 checks `[PASS]`).

## 2026-12-05 — `v0.4.0` Local & Cloud LLM Browser Task Agent (`00006`)
- Implemented enabled-by-default, auto-detecting local & cloud LLM task agent (`browser_run_task`) with zero new runtime dependencies:
  - `src/llm-secrets-store.js`: Dedicated `0o600` atomic `~/.local-browser-mcp/llm-secrets.json` store with env-var precedence and masked metadata summaries (never returning plaintext keys).
  - `src/llm-providers.js`: Parallel auto-detection across 14 local runners (`lmstudio`, `ollama`, `llamacpp`, `vllm`, `jan`, `localai`, `koboldcpp`, `tabbyapi`, `oobabooga`, `mlx`, `docker`, `foundry`, `gpt4all`, `custom_local`), 6 cloud fallback providers (`google_ai_studio`, `openrouter`, `openai`, `google_vertex` with API key or cached `gcloud` ADC token, `anthropic`, `custom_cloud`), per-provider dynamic enable/disable (`agentDisabledProviders`), and automatic local-first failover on offline/error/timeout.
  - `src/browser-agent.js`: `browser_run_task` multi-step ReAct sub-agent with `{{key}}` secret placeholder substitution only at Playwright dispatch, full `PolicyEngine` + `ApprovalQueue` + `AuditLog` enforcement on every sub-step, and accessibility-first + optional `sharp` vision fallback.
  - `src/mcp-transform.js`, `src/policy-engine.js`, `src/audit-log.js`, `src/proxy-server.js`: Dynamic `tools/list` visibility (shown only when an enabled runner/cloud key is available), `browser_run_task` interception with Streamable HTTP SSE `notifications/progress` streaming, and inline credential redaction.
  - `src/dashboard-server.js`, `src/dashboard-ui.js`, `src/doctor.js`, `src/orchestrator.js`, `bin/local-browser-mcp.js`: Task Agent status card, per-provider on/off toggle switches, Re-scan/Test LLM controls, write-only API key forms, and `doctor` diagnostics.
- Verified:
  - `npm run ci` exited `0`: 42 files verified (`scripts/typecheck.mjs` + strict `tsc --noEmit`), **56/56** tests passing across 17 suites.
  - Live `npm run doctor` reported `Overall: READY` (all 9 checks `[PASS]`, detecting live LM Studio) and `tailscale funnel status` confirmed existing `/` -> `http://127.0.0.1:9494` untouched.

## 2026-12-05 — Per-Runner Discovered Model Selector (`00007`)
- Added `agentLocalModels: Record<string, string>` to `src/settings-store.js`, `src/config.js`, `src/orchestrator.js`, and `src/doctor.js`.
- Updated `src/llm-providers.js` so LM Studio (`/api/v0/models`) and all other local runners expose all discovered non-embedding models (with loaded chat models ranked first) and honor per-runner `agentLocalModels[id]` overrides.
- Added live model selector dropdowns (`<select data-select-model>`) inside online local runner cards in `src/dashboard-ui.js` (with `Auto (<recommended>)` + all discovered models), persisting immediately via `POST /api/settings`.
- Verified with `npm run ci` (42 files typechecked, **56/56** tests passing) and `npm run doctor` (`Overall: READY`).

## 2026-12-05 — `v0.4.0` Full Code Review & Hardening (`00008`)
- Completed full line-by-line audit of all 23 files in `src/` and `bin/` and resolved all 19 findings:
  - **LLM secrets & protocol security (`src/llm-providers.js`)**: Switched Google AI Studio & Vertex API keys from `?key=` query params to `x-goog-api-key` headers, scrubbed all active `LlmSecretsStore` secrets + `?key=` strings from thrown/returned errors, fixed Windows `gcloud` ADC execution via `cmd.exe /d /s /c` with 60s negative caching, stripped `imageBase64` when failing over to non-vision models, scoped global `agentModel` away from non-selected local runners, deduplicated shared-port local candidates by `(baseUrl, model)`, and exposed `secrets` summary on `ProviderProbeSummary`.
  - **Agent secret redaction, Read-Only & deadlines (`src/browser-agent.js`)**: Added recursive `redactSecretsInValue()` for `extractedData` / `extra`, redacted policy block reasons, filtered upstream & fallback tools via `READ_ONLY_ALLOWED_TOOLS` in Read-Only Mode, and enforced task-level `agentTimeoutMs` with a task `AbortController`.
  - **SSRF & Windows startup hardening (`src/policy-engine.js`, `src/startup-installer.js`)**: Blocked protocol-relative (`//...`) and malformed URLs when `blockInternalUrls` / `allowedDomains` are active, expanded `isPrivateIpv4()` for `192.0.0.0/24`, `198.18.0.0/15`, and `224.0.0.0/4`–`255.255.255.255`, and rejected `[\r\n\0]` in `buildStartupVbsContent()`.
  - **Proxy, Tailscale & CLI reliability (`src/proxy-server.js`, `src/tailscale-manager.js`, `bin/local-browser-mcp.js`)**: Added `AbortSignal` + timeouts to `_internalUpstreamPost()` so Pause Kill-Switch / disconnects abort in-flight `browser_run_task` Playwright calls, deduplicated concurrent session recoveries via `_recoverUpstreamSession()`, bounded `_sessionMap` consistently, guarded `sendJson()` and post-`await` `res.writeHead()`, added 15s timeout + `_withLock()` serialization to `TailscaleManager`, and polled dashboard port teardown in `stop`.
  - **Dashboard, performance & housekeeping (`src/dashboard-server.js`, `src/dashboard-ui.js`, `src/audit-log.js`, `src/notifier.js`, `src/telemetry.js`, `src/config.js`, `src/orchestrator.js`, `package.json`)**: Returned `400`/`413` on malformed/oversized JSON in Dashboard, fixed `custom_local` secret badge lookup, memoized dashboard grids/screenshots/approvals to prevent SSE DOM thrashing and `<select>` resets, cached `AuditLog` directory creation, bounded `DesktopNotifier` & `TelemetryTracker` maps, validated env custom LLM URLs, and bumped version strings to `0.4.0`.
- Verified:
  - `npm run ci` exited `0`: 42 files typechecked (`scripts/typecheck.mjs` + strict `tsc --noEmit`) with 0 errors, and **59/59** tests passing across 17 suites.
  - `npm run doctor` reported `Overall: READY` (all 9 checks `[PASS]`, detecting live LM Studio) and `tailscale funnel status` confirmed existing `/` -> `http://127.0.0.1:9494` remained untouched.

## 2026-12-05 — Performance Optimizations & Zero-LLM `browser_batch_steps` (`00009`)
- Implemented 5 high-impact local execution speedups across `src/browser-agent.js`, `src/policy-engine.js`, and `src/proxy-server.js`:
  1. **Embedded ARIA Snapshot Reuse (`extractEmbeddedSnapshot`)**: Reuses the ARIA snapshot already returned inside `@playwright/mcp` action responses (`browser_navigate`, `browser_click`, `browser_type`, `browser_fill_form`) to skip redundant `browser_snapshot` round-trips.
  2. **Multi-Action Batching per LLM Turn**: Updated agent prompting and batch loop execution so multiple ordered actions (e.g. form-fill + click) run in 1 LLM turn (halting the batch on failure/block/denial).
  3. **KV-Cache Prefix Reuse + Tool/Snapshot Compaction (`compactAriaSnapshot`, `selectCompactToolSpecs`)**: Cached upstream `tools/list` (60s TTL), pruned schemas to core high-signal Playwright tools (~14 core + task-matched extras), compacted ARIA trees, and switched to append-only multi-turn conversation messages so local/cloud LLMs hit KV-cache prefix reuse.
  4. **Parallel Sub-Steps (`Promise.all`) & Fast VLM Vision Encoding**: Parallelized initial `startUrl` navigation + tool schema fetch + provider resolution, parallelized `browser_snapshot` + `browser_take_screenshot` when `useVision: true`, and encoded VLM images at `768px` JPEG q65.
  5. **Deterministic Zero-LLM Batch Tool (`browser_batch_steps`)**: Always exposed in `tools/list` (even when all LLMs are offline), executes 1–30 Playwright steps in a single MCP round-trip with consecutive `parallel: true` groups running concurrently via `Promise.all`, `{{key}}` secret substitution, and full `PolicyEngine`/`ApprovalQueue`/`AuditLog` enforcement.
- Verified:
  - `npm run ci` exited `0`: 42 files verified (`scripts/typecheck.mjs` + strict `tsc --noEmit`), **61/61** tests passing across 17 suites.

## 2026-12-05 — `v0.5.0` Dev Workflow, CI/CD & Testing Strategy (`00010`)
- Added ESLint + Prettier devDependencies (`eslint`, `@eslint/js`, `globals`, `prettier`, 0 vulnerabilities) with `eslint.config.mjs`, `.prettierrc`, and `.prettierignore`, and cleaned up all 15 lint findings across `src/` and `tests/`.
- Added `.github/workflows/ci.yml` (`ubuntu-latest` + `windows-latest` Node 22 matrix running `npm run lint`, `npm run format:check`, `npm run ci`, and `npm audit --audit-level=high`) and opt-in `.githooks/pre-commit` (`typecheck` + `lint`).
- Expanded the testing pyramid:
  - `tests/security/adversarial.test.js`: Dedicated adversarial suite (SSRF bypasses, DNS rebinding, CSRF/Origin, XFF spoofing, CSV formula injection, secret redaction, VBS/cmd/Playwright injection).
  - `tests/integration/playwright-mcp.test.js`: Opt-in real `@playwright/mcp` headless integration suite (`npm run test:integration`, `--isolated --headless --no-funnel`).
  - `tests/unit/dashboard-ui.test.js`: Inline `<script>` syntax validation (`vm.Script`) and DOM contract checks for `renderDashboardHtml()`.
  - Added `npm run test:coverage` (`node --test --experimental-test-coverage`) and updated `npm run ci` to run `lint && format:check && typecheck && test`.
- Updated `AGENTS.md`, `spec/architecture.md`, `spec/rules.md`, `spec/task.md`, and `spec/context.md`.
- Verified:
  - `npm run ci` exited `0`: 0 lint errors, 100% Prettier-formatted, 45 files typechecked (`scripts/typecheck.mjs` + strict `tsc --noEmit`), and **67/67** unit + security tests passing across 19 suites.
  - `npm run test:coverage`: **91.24%** line coverage, **76.27%** branch coverage, **85.36%** function coverage.
  - `npm run test:integration`: **1/1** live `@playwright/mcp` headless integration test passing (~500ms).
  - `npm audit --audit-level=high`: **0 vulnerabilities**.

## 2026-12-05 — Deterministic-First Fast-Path, Semantic `match` & Self-Healing Recipes (`00011`)
- Added two zero-dependency modules and integrated all 4 zero-LLM fast-path upgrades into `src/browser-agent.js`, `src/config.js`, and `src/orchestrator.js`:
  - `src/aria-resolver.js`: `<1ms` ARIA tree parser (`parseAriaNodes`, `findNodeByRef`), semantic role+text matcher (`resolveAriaMatch` with pipe alternatives, `index`, and ambiguity detection), and plain-language deterministic fast-path compiler (`compileFastPathPlan`) that escalates complex/reasoning tasks straight to the LLM.
  - `src/recipe-store.js`: Owner-only (`0o600`) atomic LRU store (`~/.local-browser-mcp/recipes.json`) for self-healing semantic browser recipes with strict raw-secret rejection.
  - Upgraded `browser_batch_steps`: supports dynamic `match: { role?, text?, index?, exact? }` ref resolution across page navigations, `optional: true` skipping, `waitMs` snapshot polling, consecutive `parallel: true` groups, and `fallbackToAgent: true` automatic escalation to the local/cloud LLM.
  - Upgraded `browser_run_task`: runs cached semantic recipe replay (Stage A) and deterministic fast-path compilation (Stage B) with **0 LLM calls**, seamlessly preserving progress and escalating to the LLM (Stage C) on ambiguity, complex instructions, or UI changes (self-healing the recipe on completion).
- Verified:
  - `npm run ci` exited `0`: 0 lint errors, 100% Prettier-formatted, 49 files verified (`scripts/typecheck.mjs` + strict `tsc --noEmit`), and **72/72** unit + security tests passing across 21 suites.

## 2026-12-05 — MCP Protocol Compliance & SEP-1865 MCP App (`ui://`) Support (`00012`)
- Audited and upgraded MCP protocol & MCP Apps compliance across `src/mcp-transform.js`, `src/proxy-server.js`, `src/browser-agent.js`, `src/policy-engine.js`, and `src/dashboard-ui.js`:
  - **Bundled MCP App UI (`src/mcp-app/`, `scripts/build-mcp-app.mjs`)**: Built a self-contained, host-themed (`applyDocumentTheme` / `applyHostStyleVariables`) single-file HTML inspector (`src/mcp-app/inspector.html`, ~663 KB) using `@modelcontextprotocol/ext-apps` + `esbuild` (`devDependencies`, 0 runtime dependencies), with `build:app:check` enforced in `npm run ci`.
  - **Protocol & Resource Support (`src/proxy-server.js`, `src/mcp-transform.js`)**: Injected `capabilities.resources = { listChanged: false }` into `initialize` responses, implemented `resources/list`, `resources/read` (`text/html;profile=mcp-app`), and `resources/templates/list` for `ui://local-browser-mcp/inspector.html` (returning `-32002` for unknown URIs).
  - **Tool Metadata, Annotations & `structuredContent` (`src/browser-agent.js`, `src/policy-engine.js`)**: Added `title`, `annotations`, `_meta.ui.resourceUri`, and redacted `structuredContent` to `browser_run_task` and `browser_batch_steps`; added `browser_open_monitor` (Antigravity `aux_pane` + `global` entrypoints, all-optional args) and read-only `visibility: ['app']` tools (`browser_app_get_state`, `browser_app_get_screenshot`) added to `READ_ONLY_ALLOWED_TOOLS`. Mutating operator controls remain strictly on the loopback dashboard.
- Verified:
  - `npm run ci` exited `0`: `build:app:check` passed, 0 lint errors, 100% Prettier-formatted, 52 files typechecked (`scripts/typecheck.mjs` + strict `tsc --noEmit`), and **77/77** unit + security tests passing across 21 suites.
  - `npm run test:integration` exited `0` (**1/1** live `@playwright/mcp` headless smoke test passing).
  - `npm audit --audit-level=high` reported **0 vulnerabilities**.

## 2026-12-05 — Session Learnings & Guardrails (`00013`)
- Persisted approved `/learn` + `/grill-me` guardrails across global (`~/.gemini/GEMINI.md`) and project (`AGENTS.md`, `spec/rules.md`) rules:
  - Added `npm run format` before CI verification in `AGENTS.md` and `spec/rules.md`.
  - Documented `127.0.0.1` IPv4 loopback probing, `NON_CHAT_MODEL_RE` non-chat model filtering, and deterministic-first / secret-free `recipes.json` invariants in `spec/rules.md`.
  - Added Windows PowerShell 5.1, `127.0.0.1` IPv4 probing, shebang + `// @ts-check` line 2 placement, and format-before-CI hygiene to global `GEMINI.md`.

## 2026-12-05 — Persist MCP App Guardrails (`00013`)
- Updated `spec/rules.md` with permanent guardrails for MCP App bundle synchronization (`npm run build:app`, `() => safeJs` replacer, `.prettierignore`/ESLint ignores, `devDependencies`-only bundling) and the Read-Only `visibility: ['app']` security boundary.

## 2026-12-05 — Dashboard UX Overhaul, Drag-and-Drop Fallback & Kill-Switch Responsiveness (`00014`)
- Implemented all 9 operator dashboard improvements across `src/dashboard-ui.js`, `src/settings-store.js`, `src/config.js`, `src/llm-providers.js`, `src/orchestrator.js`, `src/doctor.js`, and unit tests:
  - Added sticky floating `.sticky-header` with title, live SSE badge, quick action controls, and `.section-nav` jump links (auto-opening target `<details>`).
  - Reordered sections into 3 top-level cards: `#sec-security` (Security Guardrails) → `#sec-agent` (Task Agent) → `#sec-api-keys` (Write-Only API Keys), with `Save`/`Clear` buttons grouped directly to the right of each password input.
  - Replaced raw checkboxes with `.switch` on/off toggles and added `.field-desc` descriptions below every toggle.
  - Moved per-provider model/endpoint configuration directly onto each local/cloud service card with auto-save on change, removing duplicate model inputs from the bottom settings grid.
  - Added `agentLocalFallbackOrder` (`src/settings-store.js`, `src/config.js`, `src/llm-providers.js`) and replaced the comma-separated fallback text field with two HTML5 drag-and-drop sortable lists (`#local-fallback-order`, `#cloud-fallback-order`) showing only enabled services.
  - Upgraded `showToast()` with `10000ms` error duration, error styling, and dismiss button (`×`), plus an inline `#agent-test-result` banner on the Task Agent card.
  - Fixed Pause Proxy (Kill-Switch) lag by adding `LlmProviderRouter.getLastProbeSummary()` and `getStatusSnapshot(refreshTailscale, refreshAgent)` so fast control mutations no longer block on 14-runner LLM probes, plus client-side `pauseBusy` in-flight guards.
- Verified:
  - `npm run ci` exited `0`: `build:app:check` passed, 0 lint errors, 100% Prettier-formatted, 52 files typechecked (`scripts/typecheck.mjs` + strict `tsc --noEmit`), and **77/77** unit + security tests passing across 21 suites.
  - Live browser verification on `http://127.0.0.1:8933` confirmed all layout, toggle, drag-and-drop, Test LLM, and single-click Kill-Switch behaviors.

## 2026-12-06 — Dedicated Funnel Port `8443` Default & Live Funnel Settings (`00015`)
- Changed default `funnelHttpsPort` from `443` to `8443` (`src/settings-store.js`, `src/config.js`) so `local-browser-mcp` uses a separate origin (`https://<host>:8443/browser/...`) from any existing `:443/` mount, preventing MCP client `/.well-known/oauth-*` discovery from hitting another service's OAuth endpoints.
- Added **Funnel HTTPS Port** (`#set-funnel-port`: `8443`, `10000`, `443`) and **Funnel Path** (`#set-funnel-path`) to Security Guardrails in `src/dashboard-ui.js`, with live Funnel mount migration in `src/orchestrator.js` `updateSettings` and `state.json` sync.
- Made `tests/unit/config.test.js` hermetic against user `config.json` and updated `tests/unit/dashboard-ui.test.js`.
- Verified with `npm run ci` (**77/77** tests passing across 21 suites) and live browser check at `http://127.0.0.1:8933` (`sam-pc.pigeon-adelie.ts.net:8443/browser`).

## 2026-12-06 — Playwright Extension Auto-Detection & Managed Profile Fallback (`00016`)
- Added `PLAYWRIGHT_EXTENSION_ID` (`mmlmfjhmonkocbjadbfplnigmagldckm`), `getDefaultBrowserUserDataDirs()`, and `isPlaywrightExtensionInstalled()` in `src/playwright-manager.js`.
- Updated `PlaywrightManager._startUnlocked()` so when `browserMode === 'extension'` and the Playwright Extension is not detected in Chrome/Edge profiles, it automatically falls back to launching `@playwright/mcp` in managed `profile` mode (`--user-data-dir ~/.local-browser-mcp/chrome-profile`), preventing 60s `browser_navigate` timeouts.
- Updated `src/orchestrator.js` to log the fallback and added unit tests in `tests/unit/config.test.js`.
- Verified with `npm run ci` (**78/78** tests passing across 21 suites), `npm run test:integration` (**1/1** passing), and live `npm start` + `npm run status` (`mode=profile`).

## 2026-12-06 — Background Managed Profile Warmup (`00018`)
- Added `PlaywrightManager.warmupProfile()` (`src/playwright-manager.js`) and wired it in the background during `Orchestrator.start()` (`src/orchestrator.js`) when running in `profile` mode so `--user-data-dir` is initialized and warmed up immediately on startup without delaying `READY` or causing a 60s cold-start timeout on the first remote `browser_navigate`.
- Added unit test in `tests/unit/config.test.js` and verified `npm run ci` (**78/78** passing) and `npm run test:integration` (**1/1** passing).

## 2026-12-06 — Fix 60s `roots/list` Stall on `browser_navigate` (`00019`)
- Diagnosed root cause of 65s `browser_navigate` timeouts from cloud MCP clients (`Gemini`): clients advertising `capabilities.roots` in `initialize` caused `@playwright/mcp` to issue a server-to-client `roots/list` request and block `tools/call` for 60s waiting for a response over stateless HTTP streams.
- Added `stripUnsupportedClientCapabilities()` in `src/proxy-server.js` to strip `params.capabilities.roots` on `initialize` (including before caching `_lastInitBody` for session recovery) and added a unit test in `tests/unit/proxy-server.test.js`.
- Verified with `npm run ci` (**79/79** tests passing across 21 suites), `npm run test:integration` (**1/1** passing), and live proxy test using `capabilities: { roots: { listChanged: true }, sampling: {} }`, which completed `browser_navigate` to `https://samliew.com` in **776 ms**.

## 2026-12-06 — Enable `--shared-browser-context` for Managed Profile Mode (`00020`)
- Enabled `--shared-browser-context` automatically in `buildPlaywrightArgs()` (`src/playwright-manager.js`) when `browserMode === 'profile'` and updated `DEFAULT_USER_SETTINGS.sharedBrowserContext` to `true` (`src/settings-store.js`) so multi-session / re-initialized cloud MCP requests share the same browser tab and never collide with `Browser is already in use for chrome-profile` or reset to `about:blank`.
- Verified with `npm run ci` (**79/79** passing), `npm run test:integration` (**1/1** passing), and a live two-session test (`S1` `browser_navigate` → `S2` `browser_evaluate` returning `https://samliew.com/` and `Sam Liew / samliew – Personal Website`).

## 2026-12-06 — Configurable `@playwright/mcp` Reliability & Hygiene Defaults (`00021`)
- Added persistent `@playwright/mcp` browser options to `src/settings-store.js`, `src/config.js`, `src/playwright-manager.js`, `src/doctor.js`, and `src/orchestrator.js`:
  - Defaults: `--ignore-roots`, `--output-dir ~/.local-browser-mcp/output`, `--timeout-navigation 30000`, `--timeout-action 5000`, `--timeout-settle 250`, `--caps vision,pdf`, `--viewport-size 1280x800`, `--console-level warning`, `--redact-url-params access_token,code,token,key,secret,api_key,apikey,password`, and toggleable `--block-service-workers` (off by default).
- Exposed all Playwright browser options in the **Security Guardrails** section of `src/dashboard-ui.js`, with automatic `PlaywrightManager.restart()` when changed in `Orchestrator.updateSettings()`.
- Updated `tests/unit/config.test.js` and `tests/unit/dashboard-ui.test.js`, and verified `npm run ci` (**79/79** passing) + `npm run test:integration` (**1/1** passing).

## 2026-12-06 — Extension `--background` & `--no-tab-group` Options (`00022`)
- Added `playwrightBackground` (`--background`, default `true`) and `playwrightNoTabGroup` (`--no-tab-group`, default `true`) to `src/settings-store.js`, `src/config.js`, `src/playwright-manager.js` (emitted when `browserMode === 'extension'`), `src/doctor.js`, `src/orchestrator.js`, and `src/dashboard-ui.js`.
- Verified with `npm run ci` (**79/79** passing) and `npm run test:integration` (**1/1** passing).

## 2026-12-06 — Hydrate Saved Screenshot Files for Remote Callers (`00023`)
- Updated `transformRpcObject()` in `src/mcp-transform.js` so when `browser_take_screenshot` is called with a `filename` (causing `@playwright/mcp` to return only a markdown file link without an inline `image` block), `readSavedScreenshotFromText()` safely reads the file (strictly within `process.cwd()`, `~/.local-browser-mcp`, or `os.tmpdir()`), optimizes it with `sharp`, records it in `ScreenshotGallery`, and appends the inline base64 `{ type: 'image', data, mimeType }` block for remote callers.
- Added unit test in `tests/unit/mcp-transform.test.js` and verified `npm run ci` (**80/80** passing) plus live `browser_take_screenshot` with `filename: 'test-shot.png'` returning `image/jpeg` (`106,296` bytes).

## 2026-12-06 — Inline Saved `.yml` ARIA Snapshots on `browser_navigate` (`00024`)
- Added `inlineSavedSnapshotsInText()` in `src/mcp-transform.js` so whenever `browser_navigate` (or any `tools/call`) returns a `- [Snapshot](...yml)` file link without inline YAML, the `.yml` ARIA snapshot (strictly within `process.cwd()`, `~/.local-browser-mcp`, or `os.tmpdir()`, capped at 60,000 chars) is inlined directly into the response `text` block.
- Added unit test in `tests/unit/mcp-transform.test.js` and verified `npm run ci` (**81/81** passing) plus live `browser_navigate` to `https://samliew.com` returning the full inline `yaml` ARIA snapshot (`7,752` bytes).

## 2026-12-06 — Combo Tools (`browser_inspect_page`, `browser_extract`, `browser_scroll_capture`) & Console Log Inlining (`00025`)
- Added 3 read-only combo tools across `src/browser-agent.js`, `src/policy-engine.js`, and `src/proxy-server.js`:
  - `browser_inspect_page`: Optional navigate + parallel ARIA snapshot, optimized `sharp` screenshot, console messages, and network requests in 1 call.
  - `browser_extract`: Optional navigate + selector wait + structured DOM extraction (meta tags, CSS selector map, links, tables, body text).
  - `browser_scroll_capture`: Optional navigate + incremental viewport scrolling for lazy-loaded pages + full-page optimized screenshot & snapshot.
- Added `includeFinalScreenshot` and `extractJs` options to `browser_batch_steps`.
- Extended `inlineSavedSnapshotsInText()` in `src/mcp-transform.js` to also inline `- New console entries: ...log#L...` snippets (up to 25 lines / 6,000 chars within allowed roots).
- Added unit tests in `tests/unit/browser-agent.test.js` and `tests/unit/mcp-transform.test.js`, and verified `npm run ci` (**82/82** passing) + `npm run test:integration` (**1/1** passing).

## 2026-12-06 — Dashboard Setup Guide, Bridge Extension Link, Collapsible Sections & Auto-Save (`00026`)
- Added persistent dashboard UI settings (`dashboardCollapsedSections` defaulting to `{ 'sec-logs': true }`, `dashboardSetupDismissed`, `dashboardSetupSteps`) across `src/settings-store.js`, `src/config.js`, `src/doctor.js`, and `src/orchestrator.js` (skipping redundant LLM router cache invalidation/probing for `dashboard*` setting patches).
- Added the Chrome Web Store link for **Playwright MCP Bridge** (`https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm`) and a 5-step **Setup Guide (Recommended)** section to `README.md`.
- Updated `src/dashboard-ui.js`:
  - Added interactive `#sec-setup` **Setup Guide** card (5 steps including Bridge extension installation) with per-step `Done` / `Skip` / `Undo` actions, `Close` dismiss button, and `#nav-setup` header nav re-open link.
  - Added `Install Bridge Extension ↗` link on the Playwright MCP status card.
  - Wrapped all 8 main dashboard sections in uniform `<details class="sec-details" data-section-id="...">` collapsible sections that persist across restarts via `config.json` and auto-expand when targeted by header nav links.
  - Grouped **Security Guardrails** (`#sec-security`) into 3 sub-panels (**Access, Network & Funnel Guardrails**, **Screenshots, Sessions & Desktop**, **Playwright Browser Options**) and wired `wireAutoSave()` for immediate save on checkbox/`<select>` changes and 700ms debounced save on text/number inputs with live `#autosave-pill` status (`Auto-save ON` / `Saving…` / `Saved & Applied`).
- Updated `tests/unit/dashboard-ui.test.js` and `tests/unit/settings-store.test.js`, formatted with `npm run format`, and verified `npm run ci` (**82/82** passing), `npm run test:integration` (**1/1** passing), and live Chrome UI verification on `http://127.0.0.1:8933`.

## 2026-12-06 — Dashboard Export / Import Settings Section (`00027`)
- Added `#sec-settings-io` (**Export / Import Settings**) at the bottom of `src/dashboard-ui.js` (after `#sec-logs`, intentionally excluded from `.section-nav`):
  - **Export Settings JSON** (`#btn-export-settings`): Downloads `state.settings` (`config.json` settings, excluding `agent.secrets.json` API keys and `token.json` auth tokens) as `local-browser-mcp-settings-YYYY-MM-DD.json`.
  - **Import Settings JSON…** (`#btn-import-settings` + `#import-settings-file`): Parses uploaded `.json` files (supporting both raw `UserSettings` objects and `{ settings: ... }` wrappers), validates non-empty object shape, and applies them immediately via `saveSettingPatch()` (`POST /api/settings`).
- Updated `tests/unit/dashboard-ui.test.js` to verify the new controls and confirm `href="#sec-settings-io"` is excluded from the header nav.
- Verified with `npm run format`, `npm run ci` (**82/82** passing), and live browser verification on `http://127.0.0.1:8933`.

## 2026-12-06 — Standard Uncompressed 32-bit BGRA Windows Tray ICO (`00028`)
- Replaced PNG-compressed ICO wrapping in `buildIcoBase64()` (`src/desktop-tray.js`) with a standard uncompressed 16×16 32-bit BGRA BMP-in-ICO (`BITMAPINFOHEADER` + XOR pixels + AND mask) so Win32 `LoadImage` in `systray2`'s `tray_windows_release.exe` renders a bright cyan/white tray icon reliably on Windows 10/11.
- Verified with `npm run format` and `npm run ci` (**82/82** passing).

## 2026-12-06 — Dashboard Windows Startup Autostart Toggle (`00029`)
- Added `getWindowsStartupStatus()` in `src/startup-installer.js` to inspect `process.platform === 'win32'` and whether `LocalBrowserMCP.vbs` exists in the per-user Windows Startup folder.
- Exposed `startup` status in `LocalBrowserMcpOrchestrator.getStatusSnapshot()` and added `setStartupEnabled` in `src/orchestrator.js` (installing/removing `LocalBrowserMCP.vbs` targeting `bin/local-browser-mcp.js` in `--daemon` mode with Funnel ON by default).
- Added `POST /api/startup` in `src/dashboard-server.js` and a **Launch at Windows Startup** toggle (`#set-startup`) in the **Screenshots, Sessions & Desktop** sub-panel of `src/dashboard-ui.js` (skipped by `wireAutoSave()` via `data-no-autosave`, disabled with a platform note on non-Windows).
- Added unit tests in `tests/unit/doctor-startup.test.js`, `tests/unit/dashboard-server.test.js`, and `tests/unit/dashboard-ui.test.js`.
- Verified with `npm run format` and `npm run ci` (52 files typechecked, **83/83** tests passing across 21 suites).

## 2026-12-06 — Dashboard Detailed Getting Started, One-Click Funnel Setup & Minimum 12px Font Sizes (`00030`)
- Updated `src/dashboard-ui.js`:
  - Replaced `Verify Funnel (:8443)` in Getting Started (`#sec-setup`) with **Setup Tailscale Funnel** (`setup_funnel`), including step-by-step Tailscale + Admin Console HTTPS/Funnel instructions, the exact CLI command for the configured port/path, and a one-click **Enable Funnel Now (One-Click)** button (`POST /api/funnel { enabled: true }`).
  - Expanded all 5 Getting Started steps into detailed numbered sub-steps with one-click action buttons (**Restart Playwright**, **Enable Funnel Now**, **Copy MCP URL**, **Re-scan Runners**) and widened `.setup-steps` grid (`minmax(340px, 1fr)`).
  - Increased dashboard font sizes across `src/dashboard-ui.js` (body `15px`, headings/metrics `22px`/`20px`, buttons/inputs `14px`, secondary labels/tables `13px`, and smallest pills/hints/captions raised from `11px` to `12px` minimum).
- Updated `tests/unit/dashboard-ui.test.js` to assert the new `Setup Tailscale Funnel` guide, `data-setup-action="enable-funnel"`, removal of `Verify Funnel`, and that every CSS `font-size` is `>= 12px`.
- Verified with `npm run format` and `npm run ci` (0 lint errors, 100% Prettier-formatted, 52 files typechecked, **83/83** tests passing across 21 suites).

## 2026-12-06 — Increase Dashboard Minimum Font Size to 14px (`00031`)
- Raised all dashboard typography in `src/dashboard-ui.js` so the minimum font size is `14px` (body `16px`, headings/metrics `24px`/`22px`, buttons/inputs/titles `15px`, and all labels, descriptions, pills, chips, setup sub-steps, and table cells at least `14px`).
- Updated `tests/unit/dashboard-ui.test.js` to assert every CSS `font-size` is `>= 14px`.
- Verified with `npm run format` and `npm run ci` (0 lint errors, 100% Prettier-formatted, 52 files typechecked, **83/83** tests passing across 21 suites).

## 2026-12-06 — Windows Theme-Aware Tray Icon (`00029`)
- Added `detectWindowsDarkTheme()` in `src/desktop-tray.js` (queries `HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize\SystemUsesLightTheme`) and updated `buildIcoBase64(lightIcon)` to render a crisp monochrome browser-window silhouette: white (`#FFFFFF`) on transparent background when Windows uses Dark theme (`SystemUsesLightTheme === 0`), or dark slate (`#1E293B`) when Windows uses Light theme (`1`).
- Added unit tests in `tests/unit/desktop-tray.test.js` and verified `npm run format` + `npm run ci` (**85/85** passing).

## 2026-12-06 — Default MCP `serverInfo.name` Rebranded to "Local Browser" (`00032`)
- Added `DEFAULT_MCP_SERVER_NAME = 'Local Browser'` in `src/mcp-transform.js` and updated `transformRpcObject()` on `initialize` responses to rewrite `result.serverInfo.name` (and `result.serverInfo.title` if present) to `ctx.serverName || DEFAULT_MCP_SERVER_NAME` instead of exposing `"Playwright"`.
- Updated `tests/unit/mcp-app.test.js` and `tests/integration/playwright-mcp.test.js` to assert `serverInfo.name === 'Local Browser'`.
- Verified with `npm run format` and `npm run ci` (53 files typechecked, **85/85** tests passing across 22 suites).

## 2026-12-06 — Immediate Provider Card Update on Dashboard Toggle (`00033`)
- Fixed `renderProviderCards()` in `src/dashboard-ui.js` so the `document.activeElement` focus guard only skips re-rendering for `<select>` and non-checkbox `<input>` elements (`activeEl.type !== 'checkbox'`), instead of blocking re-renders when a provider toggle checkbox (`data-toggle-provider`) is focused, and restored focus to the toggled checkbox after re-render.
- Updated `toggleProviderEnabled()` in `src/dashboard-ui.js` to optimistically update `state.settings.agentDisabledProviders` and `item.enabled` and call `renderAgentSection()` immediately before awaiting `saveSettingPatch()`, so card opacity (`.disabled`), status text, and fallback order lists update instantly on click.
- Added assertion in `tests/unit/dashboard-ui.test.js` and verified with `npm run format` + `npm run ci` (**85/85** passing).

## 2026-12-06 — Overview Synthetic MCP Tools Card (`00034`)
- Added `AuthProxyServer.getSyntheticToolsStatus(agentAvailable)` in `src/proxy-server.js` to report all 8 synthetic MCP tools (`browser_batch_steps`, `browser_inspect_page`, `browser_extract`, `browser_scroll_capture`, `browser_run_task`, `browser_open_monitor`, `browser_app_get_state`, `browser_app_get_screenshot`) with `injected` status and exclusion reason.
- Included `syntheticTools` in `LocalBrowserMcpOrchestrator.getStatusSnapshot()` (`src/orchestrator.js`).
- Added a **Synthetic MCP Tools** card (`#synthetic-tools-list`) inside `#sec-overview` in `src/dashboard-ui.js` showing each tool with a live status dot and `Injected` / `Excluded` badge (plus hover reason tooltip).
- Added unit tests in `tests/unit/proxy-server.test.js` and `tests/unit/dashboard-ui.test.js`, and verified with `npm run format` + `npm run ci` (**85/85** passing).

## 2026-12-06 — Consolidate LLM API Secrets into `config.json` & Portable Settings Export/Import (`00035`)
- Migrated local `~/.local-browser-mcp/llm-secrets.json` into `~/.local-browser-mcp/config.json` and removed `llm-secrets.json`.
- Added `agentSecrets` (validated against `SECRET_PROVIDER_IDS`, merged per-key on update/import) plus `getPublic()` and `exportSettings(includeSecrets)` to `SettingsStore` (`src/settings-store.js`), and rewrote `LlmSecretsStore` (`src/llm-secrets-store.js`) to read/write `agentSecrets` via `SettingsStore` while preserving env-var precedence and masked summaries.
- Removed `llmSecretsFile` from `src/config.js`, `src/doctor.js`, and `src/orchestrator.js`; kept `agentSecrets` stripped from `/api/status` & SSE (`this.settingsStore.getPublic()`), added `GET /api/settings/export?includeSecrets=1|0` in `src/dashboard-server.js`, and re-probed `llmRouter` when imported settings include `agentSecrets`.
- Updated the dashboard **Export / Import Settings** section (`src/dashboard-ui.js`) with an **Include LLM API keys in export** checkbox (checked by default) using `/api/settings/export` and updated API Keys panel copy to reference `config.json`.
- Updated unit tests (`settings-store`, `llm-secrets-store`, `dashboard-server`, `dashboard-ui`, `llm-providers`, `browser-agent`, `proxy-server`) and `spec/architecture.md`; verified with `npm run format && npm run ci` (**85/85** passing).

## 2026-12-06 — Track `package-lock.json` to Fix GitHub Actions CI (`00034`)
- Diagnosed failing `.github/workflows/ci.yml` runs on GitHub Actions (`actions/setup-node@v4` with `cache: npm` and `npm ci` failed because `/package-lock.json` was listed in `.gitignore` and missing from `origin/main`).
- Removed `/package-lock.json` from `.gitignore` so `package-lock.json` is tracked in git (already listed in `.prettierignore`).
- Verified locally with `npm run format` and `npm run ci` (**85/85** tests passing) plus `npm audit --audit-level=high` (0 vulnerabilities).

## 2026-12-06 — Enforce LF Line Endings via `.gitattributes` for Windows CI (`00035`)
- `Verify (ubuntu-latest, Node 22)` passed all steps on GitHub Actions, while `Verify (windows-latest, Node 22)` failed `npm run format:check` because `windows-latest` checked out files with CRLF against `.prettierrc`'s `"endOfLine": "lf"`.
- Added `.gitattributes` (`* text=auto eol=lf`) so `windows-latest` checks out text files with LF line endings.
- Verified locally with `npm run format` and `npm run ci` (**85/85** tests passing).

## 2026-12-06 — Fix Windows `ENOTEMPTY` Cleanup Race in `mcp-app.test.js` (`00036`)
- `Verify (windows-latest, Node 22)` passed lint, format check, and 84/85 tests, failing only `tests/unit/mcp-app.test.js` (`ENOTEMPTY` on `fs.rm(tmpDir)` racing with `AuditLog`'s async `_writeQueue`).
- Updated `tests/unit/mcp-app.test.js` to `await auditLog.flush()` and pass `{ maxRetries: 5, retryDelay: 50 }` to `fs.rm()`.
- Verified locally with `npm run format` and `npm run ci` (**85/85** tests passing).

## 2026-12-06 — Behavioral Humanization Engine (`src/local-browser/humanize.js`) & Agent Integration (`00037`)
- Ported pure-JS MIT-licensed behavioral humanization primitives from `CloakHQ/CloakBrowser` into `src/local-browser/humanize.js` (zero new dependencies):
  - `default` and `careful` presets (`resolveHumanConfig`), Box-Muller `gauss()`, clipped log-normal `randLog()` / `randLognormal()`, `AbortSignal`-aware `sleepHuman()`, cubic-Bézier + minimum-jerk `planStroke()`, CHI-2018 keystroke cadence `gapFactor()` / `keyGap()` / `planTypingSequence()` with digit-safe `NEARBY_KEYS` typo simulation, and notch-based wheel scrolling (`planScrollNotches()`, `buildHumanScrollEvalScript()`).
- Added `humanizeMode` (`'off' | 'default' | 'careful'`, defaulting to `'careful'`) across `src/shared/settings-store.js`, `src/shared/config.js` (`LBM_HUMANIZE_MODE`), `src/shared/orchestrator.js`, `src/shared/doctor.js`, and `src/shared/dashboard-ui.js` (`#set-humanize-mode` in Task Agent `#sec-agent`).
- Integrated `_resolveHumanizeConfig()` and `_executeHumanizedTool()` into `src/local-browser/browser-agent.js` for `browser_batch_steps`, `browser_run_task` (Stage A/B/C), and `browser_scroll_capture` (notch-based `WheelEvent` scrolling), keeping `{{secret}}` inputs un-fragmented via `browser_type({ slowly: true })` and decomposing multi-field `browser_fill_form` calls with `field_switch_delay` pauses.
- Added `tests/local-browser/humanize.test.js` and extended `settings-store.test.js`, `browser-agent.test.js`, and `dashboard-ui.test.js`; updated `spec/architecture.md`.

## 2026-12-06 — Comprehensive Security, Reliability, Performance & UI Hardening (`00038`)
- Conducted an end-to-end code review across all runtime modules (`bin/`, `src/`) and tests (`tests/`) and fixed security, policy, process lifecycle, proxy/LLM routing, agent, orchestrator, and dashboard/MCP App issues (private IPv6/NAT64/6to4 blocking, `resolveSafePathWithinRoots` output containment, `VALID_VERTEX_LOCATION_RE`, `0o700`/`0o600` atomic writes, `checkConflictFor()` Funnel pre-check + rollback, `inspectRpcBatch`, SSE `StringDecoder`, `Agent` recursion/secret hardening, and dashboard CSP/resync).

## 2026-12-07 — Multi-Service `local-mcp` Platform, Root OAuth 2.1, `local-folder`, & Unified Dashboard
- **Project Rename & Restructure:** Renamed package and CLI to `local-mcp` (`v0.5.0`, `bin/local-mcp.js`, runtime dir `~/.local-mcp/`, Windows Startup `LocalMCP.vbs`). Reorganized `src/` and `tests/` into `shared/`, `local-browser/`, and `local-folder/`. Added `sass` (`devDependencies`) and unified `scripts/build-assets.mjs` compiling `src/shared/css/common.scss` (all `font-size >= 14px`) alongside `src/local-browser/mcp-app/inspector.html`.
- **Root OAuth 2.1, Master Keyring & Multi-Tunnel Gateway:** Implemented `src/shared/service-plugin.js` (`ServiceRegistry`), `src/shared/keyring-store.js` (`~/.local-mcp/keys.json` named keys with optional service/scope restrictions), `src/shared/oauth-server.js` (RFC 8414/9728 metadata at `/`, RFC 7591 DCR, PKCE `S256`, 6-char dashboard consent + Master Token fallback, `lmcp_at_*`/`lmcp_rt_*`), `src/shared/cloudflare-manager.js`, `src/shared/tunnel-manager.js`, and `src/shared/gateway-server.js` (strict `/<service>/(mcp|sse|messages)[/<token>]` routing, no bare `/mcp`, unauthenticated `401` discovery without brute-force strikes).
- **Clean-Room `local-folder` Service:** Implemented `src/local-folder/mount-manager.js` (multi-mount workspace jail, starts empty, rejects duplicate basenames, traversal/symlink/NTFS ADS protection), `secret-guard.js`, `snapshot-store.js` (conflict-checked 1-click Undo), `folder-picker.js`, `tools/fs-tools.js`, `tools/git-tools.js`, `tools/preset-shell-tools.js` (Shell OFF by default), `tools/web-tools.js` (DNS-pinned SSRF guard via `src/shared/ssrf-guard.js`), and `service.js` (`LocalFolderService`).
- **Unified Dashboard & Per-Service Trays:** Implemented `src/shared/dashboard-shell.js` (clickable top-left `<h1>` service-selector dropdown), `src/shared/shared-dashboard-view.js`, `src/local-folder/dashboard-view.js`, and `src/shared/tray-manager.js` (one independent tray icon per active service, individually toggleable).
- **Merge & End-to-End Runtime Wiring (`00039`):** Merged `origin/main` (`00037` behavioral humanization engine + `00038` hardening) cleanly into the multi-service layout (relocating `humanize.js` and `humanize.test.js` to `local-browser/`). Added `src/local-browser/service.js` (`LocalBrowserService`), wired `GatewayServer`, `ServiceRegistry`, `KeyringStore`, `OAuthServer`, `TunnelManager`, `LocalBrowserService`, `LocalFolderService`, and `TrayManager` live into `src/shared/orchestrator.js`, and wired `/`, `/browser`, `/folder`, `/assets/common.css`, and all shared/folder APIs into `src/shared/dashboard-server.js` + clickable `<h1>` switcher in `src/shared/dashboard-ui.js`.
- **Verification:** `npm run format`, `npm run ci` (`build:check`, `eslint`, `prettier --check`, `typecheck` across 82 files + `tsc --noEmit`, **133/133** unit & security tests passing), and `npm run test:integration` (**1/1** live `@playwright/mcp` smoke test passing).

## 2026-12-07 — Comprehensive Security, Functional & Test Hardening (`00040`)

- **Keyring & Auth Unification:** Removed legacy `src/shared/token-store.js` and `tests/shared/token-store.test.js`, unifying token generation, constant-time verification, atomic `_saveQueue` persistence, and multi-secret/OAuth redaction (`lmcp_at_`/`lmcp_rt_`/`lmcp_code_`) into `src/shared/keyring-store.js`. Updated `bin/local-mcp.js`, `src/shared/doctor.js`, `src/shared/config.js`, `src/shared/settings-store.js`, and `src/shared/orchestrator.js`.
- **Gateway, OAuth 2.1, SSRF & Tunnel Hardening:** Hardened `GatewayServer` (`x-lmcp-*` header stripping, `OPTIONS` CORS preflight, malformed URL `400`, global pause `503`, Keyring/OAuth `403 insufficient_scope` without brute-force strikes), `OAuthServer` (60s auth codes, hyphenated `XXX-YYY` user codes, RFC 8252 `redirect_uri` validation, `RateLimiter` protection, CSP/frame headers, `PKCE_VERIFIER_RE`, scope intersection), `ssrf-guard.js` (NAT64/6to4/IPv4-mapped/`.ts.net`/`.internal` + DNS-pinned `pinnedFetch`), `LocalBrowserService`/`AuthProxyServer` (`x-lmcp-read-only` & Bearer SSE endpoint rewriting), and `CloudflareManager` (`TUNNEL_TOKEN` env var, binary path hardening).
- **Local Folder Security & Transport:** Hardened `MountManager` (dangling symlink `lstat`, intra-mount symlink canonical `SecretGuard`, trailing `[. ]` blocking), `SnapshotStore` (30-entry / 20 MiB cap, `move_file` undo), `git-tools.js` (`--no-pager`, `SAFE_GIT_REF_RE`, pathspec `:(` block, diff/status `SecretGuard` filtering), `fs-tools.js` (3-pass `edit_file`, batch `edits[]`, line/byte caps), `preset-shell-tools.js` (scrubbed env, process-tree cleanup, Windows `.cmd` support), and `LocalFolderService` (`GET /folder/sse`, `POST /folder/messages`, `DELETE /folder/mcp`, `ping`, notifications, batch RPC).
- **Unified Dashboard & Tray:** Eliminated inline `onclick`/`onchange` handlers across `shared-dashboard-view.js` and `local-folder/dashboard-view.js` in favor of `data-*` delegated listeners, wired `/api/events` SSE + global OAuth/approval banners in `dashboard-shell.js` and `dashboard-ui.js`, and added distinct `folder` tray icons in `desktop-tray.js`.
- **Verification:** `npm run build`, `npm run format`, `npm run ci` (139/139 unit/security tests, `tsc --noEmit`, `eslint`, `prettier`), `npm run test:coverage` (89.07% lines, 76.92% branches, 79.60% functions), and `npm run test:integration` (1/1) all exited `0`.

## 2026-12-09 — Full Codebase Review & Hardening (`00042`)
- Conducted a comprehensive code review across `src/shared/`, `src/local-browser/`, `src/local-folder/`, and `bin/local-mcp.js` and fixed all identified bugs, security gaps, reliability, performance, and connectivity issues:
  - **Shared Platform, OAuth & Gateway (`src/shared/`):**
    - Bound `GET /oauth/authorize/status` to a per-request `statusSecret` (`timingSafeEqual`) and cleared `authCode` / deleted `pendingAuths` after one-time delivery; added `Sec-Fetch-Site` / `Origin` checks and `try/catch` to `POST /oauth/authorize/complete`.
    - Fixed expired OAuth access token brute-force lockout mismatch (`verifyAccessToken` returns `code: 'expired'`, matched in `GatewayServer`).
    - Fixed `POST /oauth/register` and `GET /oauth/authorize` unconditionally calling `recordFailure` on valid requests.
    - Wrapped `GatewayServer` URL parsing in `try/catch` (returning `400` instead of `500`) and restricted permissive `OPTIONS` CORS headers away from `/oauth/authorize*` and `/oauth/token`.
    - Fixed `getSharedDashboardState().urls` schema mismatch so Shared Dashboard service cards render active Connector URLs, rolled back `setServiceEnabled` on failure, persisted valid mounts on import, and attached `statusCode` (`400`/`404`) to controller errors.
    - Added multi-IP fallback in `pinnedFetch` (`ssrf-guard.js`), 10s body-read timeout in `DashboardServer`, `activeKeyId` lookup in `doctor.js`, `tray.onExit` cleanup in `desktop-tray.js`, bounded tail hydration in `AuditLog.init()`, and `servicePrefix` support in `TailscaleManager.buildPublicUrls()`.
  - **Local Browser (`src/local-browser/`):**
    - Honored explicit `settings.agentProvider` priority in `LlmProviderRouter._buildCandidatesFromProbe()`.
    - Substituted `{{secret}}` placeholders in `browser_run_task` / `browser_batch_steps` `startUrl` during `extractToolCallItems` policy evaluation.
    - Used `_getApprovalTimeoutMs()`, post-approval pause/abort checks, and telemetry in `runExtract` / `runScrollCapture`; cleared stale `latestSnapshot` and fixed `interactiveStepCount` in `_executeDeterministicPlan`; preserved `includeFinalScreenshot` on `browser_batch_steps` `fallbackToAgent`.
    - Fixed `PlaywrightManager` `_startAbortRequested` lock race and `warmupProfile` response body cleanup, `LocalBrowserService` `writableEnded`/`req` error guards, `AuthProxyServer` client-abort audit classification, and `mcp-transform.js` `..` prefix check.
  - **Local Folder & CLI (`src/local-folder/`, `bin/local-mcp.js`):**
    - Added UTF-8 fatal/NUL binary detection (`readSnapshotTextIfSafe`) so binary files are never corrupted by snapshot capture/undo.
    - Prevented silent overwrites in `move_file` and `SnapshotStore.revert()` (`move_file` / `delete_file` conflict checks), restricted `move_file` to regular files, and validated overlapping `lineEdits` and alternation ReDoS in `fs-tools.js`.
    - Fixed `git_status` rename both-side Secret Guard check, `git_diff` post-resolve `:` pathspec check, and `git_show` `--patch` output.
    - Fixed `LocalFolderService.listActiveTools()` `folder:shell` visibility for `run_preset`, `/folder/messages` `404` / `try-catch` SSE write guards, POSIX process-group cleanup + `job.status === 'running'` guard + Windows `.cmd` PATH shim resolution in `preset-shell-tools.js`, `globalReadOnly` in `local-folder/dashboard-view.js`, and multi-service `status` / shutdown timeout in `bin/local-mcp.js`.
- **Verification:** `npm run build`, `npm run format`, `npm run ci` (`build:check`, `eslint`, `prettier --check`, `typecheck` across 84 files + `tsc --noEmit`, **151/151** unit & security tests passing across 28 suites) and `npm run test:integration` exited `0`.

## 2026-12-09 — Legacy SSE Interception, Incremental Streaming & CLI Hardening (`00043`)
- Implemented remaining architectural & connectivity improvements in `src/local-browser/browser-proxy.js`, `src/local-browser/browser-agent.js`, `src/local-browser/llm-providers.js`, and `bin/local-mcp.js`:
  - **Legacy SSE (`/sse` + `/messages`) Full Interception (`src/local-browser/browser-proxy.js`):** Tracked active legacy SSE sessions via `createSseEndpointRewriter`, transformed `event: message` JSON-RPC frames on `GET /sse` asynchronously (`tools/list` Read-Only filtering, synthetic tool injection, `ui://` capabilities, `sharp` screenshot optimization), and routed `POST /messages` `resources/*` and synthetic `tools/call` responses back over the active SSE stream (`202 Accepted` on POST).
  - **Incremental `text/event-stream` Streaming & Per-Session Init Cache (`src/local-browser/browser-proxy.js`):** Streamed `200 text/event-stream` `POST /mcp` responses incrementally frame-by-frame instead of buffering until EOF, and added bounded per-session `_sessionInitCache` so concurrent clients never overwrite each other's stale-session recovery payloads.
  - **Agent & CLI Polish (`src/local-browser/browser-agent.js`, `src/local-browser/llm-providers.js`, `bin/local-mcp.js`):** Executed `extractJs` after `browser_batch_steps` `fallbackToAgent` escalation, prioritized vision-capable candidates when `request.preferVision` is set in `completeWithFallback`, checked `stateFile` and terminated unresponsive daemon children on `launchDaemon` timeout, and exited non-zero if `stop` times out.
- **Verification:** `npm run format`, `npm run ci` (`build:check`, `eslint`, `prettier --check`, `typecheck` across 84 files + `tsc --noEmit`, **151/151** tests passing across 28 suites) and `npm run test:integration` exited `0`.

## 2026-12-09 — Full Security, Reliability, UI/UX, Accessibility & CSS Audit (`00044`)
- Conducted a comprehensive code review plus dashboard UI/UX, WCAG 2.1 AA accessibility, and `common.scss` CSS audit across `src/shared/`, `src/local-browser/`, `src/local-folder/`, and `src/local-browser/mcp-app/`:
  - **Shared Platform, OAuth & Gateway (`src/shared/`):** Added creation rate limiting & non-evicting `503` caps on `POST /oauth/register` and `GET /oauth/authorize`, disabled `X-Forwarded-Host`/`X-Forwarded-Proto` trust when no tunnel is active, required absolute resolved path in `CloudflareManager.ensureBinary()`, serialized `TrayManager.stopAll()` against in-flight `setServiceTrayEnabled()`, persisted `funnelEnabled`/`tunnelProvider` on tray toggle, made `doctor` Tailscale check tunnel-provider-aware, preserved saved Cloudflare tokens on empty string, handled premature `close` in `pinnedHttpGet`, and added `aria-label`/live-region/poll-cap hardening to OAuth consent HTML.
  - **Local Browser (`src/local-browser/`):** Forwarded legacy SSE synthetic tool errors & disabled-agent errors to `sseTargetRes`, fixed `sseTargetRes` `'close'` listener leak, added error guards & `drain` backpressure to incremental Streamable HTTP SSE, cached only the single `initialize` item in `_sessionInitCache`, fixed `includeFinalScreenshot` in `browser_batch_steps` fallback, wrapped `runExtract`/`runScrollCapture` `upstreamCall` in `try/catch`, skipped persisting stale `fields[i].ref` in `browser_fill_form` recipes, used `isVisionCapableModel` in `completeWithFallback`, and aligned `policy-engine.js` `{{secret}}` regex.
  - **Local Folder (`src/local-folder/`):** Scoped `git_status` and `git_show` (`--relative`, `-- .`) to the mount and filtered `--stat` lines against Secret Guard, added structural ReDoS + 16 KB line-cap protection in `search_files`, enforced fatal UTF-8 / NUL-byte checks and strict edit validation in `edit_file`, validated positive line bounds in `read_file`, skipped unreadable dirs in `find_files`/`search_files`, replaced HTML `<script>`/`<style>` regexes with linear scanning in `web-tools.js`, serialized `SnapshotStore.revert()` with `_reverting`, switched `run_preset`/`execute_command` to `spawnWithTreeTimeout` with expanded `buildScrubbedEnv`, and hardened `LocalFolderService` SSE cleanup and JSON-RPC batch validation.
  - **Dashboard UI/UX, Accessibility & CSS (`common.scss`, `dashboard-shell.js`, `shared-dashboard-view.js`, `dashboard-ui.js`, `local-folder/dashboard-view.js`, `mcp-app/template.html` & `app.js`):** Deduplicated collapsible-section rules and removed dead classes in `common.scss`, raised `.lightbox` `z-index` to `150` (above `.topbar`), added `:focus-visible` & switch focus rings, standardized `>= 12px` minimum font-size, fixed `<h1>`-in-`<button>` & added `Escape`/`Arrow` keyboard navigation in `#brand-switcher-btn`, converted `.shot-card` & `.preset-editable` to `<button type="button">`, added dialog/tab/live-region ARIA semantics, unified `showToast(msg, opts)` in `dashboard-shell.js`, replaced `location.reload()` with in-place DOM updates, wrapped all tables in `.table-wrap`, and restricted long-press click suppression to touch.
- **Verification:** `npm run build`, `npm run format`, `npm run ci` (`build:check`, `eslint`, `prettier --check`, `typecheck` across 84 files + `tsc --noEmit`, **152/152** unit & security tests passing across 28 suites) and `npm run test:integration` (**1/1** passing) all exited `0`. Live Chrome DevTools verification was skipped because `chrome-devtools-mcp` timed out waiting for the user's remote debugging prompt.

## 2026-12-09 — MCP Tooling, Code Intelligence & Persistence Upgrades (`00045`–`00048`)
- Implemented and verified Recommendations 1–4 sequentially on `main`:
  - **`00045` (`.gitignore`, Globs & Unified Diffs):** Integrated `ignore` for spec-compliant `.gitignore` filtering (including negations), `tinyglobby` for dynamic globbing in `find_files`, and `diff` (`createTwoFilesPatch` / `applyPatch`) for unified diff output in `edit_file` plus the new `apply_patch` tool (`src/local-folder/tools/fs-tools.js`).
  - **`00046` (Readable Markdown `fetch_url`):** Integrated `linkedom`, `@mozilla/readability`, and `turndown` (with `@types/turndown`) in `src/local-folder/tools/web-tools.js` (`extractReadableContent`) so `fetch_url` returns clean article Markdown or plain text with linear fallback.
  - **`00047` (Ripgrep Search & AST `read_symbol`):** Integrated `@vscode/ripgrep` (`rg --json` with `--no-require-git` and Secret Guard / containment checks) in `search_files` and added `src/local-folder/tools/code-intel.js` using `typescript` AST + Markdown heading parsing for accurate `file_outline` and the new `read_symbol` tool.
  - **`00048` (`node:sqlite` Undo Persistence & Compressed RPC):** Added optional `node:sqlite` (`DatabaseSync` WAL mode) persistence to `SnapshotStore` (`src/local-folder/snapshot-store.js`, wired to `folder-snapshots.db` in `src/shared/orchestrator.js`), plus compact JSON and `node:zlib` Brotli/Gzip response compression in `LocalFolderService` (`src/local-folder/service.js`).
- **Verification:** `npm run format` and `npm run ci` exited `0` at every commit (finishing at **156/156** tests passing across 28 suites).

## 00049–00055 — MCP protocol surface (local-folder)
- 00049: `@modelcontextprotocol/sdk` (devDependency) conformance test (`tests/local-folder/sdk-conformance.test.js`); `initialize` negotiates 2025-06-18 / 2025-03-26 / 2024-11-05.
- 00050: `outputSchema` + `structuredContent` for read_file, find_files, search_files, file_outline, read_symbol, edit_file, batch_edit (`tools/output-schemas.js`).
- 00051: `notifications/progress` (POST SSE or legacy SSE), `notifications/cancelled`, abort on disconnect, ripgrep `signal`.
- 00052: `resources/list|templates/list|read|subscribe|unsubscribe` (`resources.js`, `lmcp-folder:///{mount}/{+path}`), `completion/complete`, `GET /folder/mcp` server SSE stream, `resources/list_changed` on mount changes.
- 00053: `prompts/list|get` (`prompts.js`: review_diff, summarize_mount, explain_symbol) and `completions` capability.
- 00054: `logging/setLevel` + `notifications/message` (RFC 5424 levels).
- 00055: opaque cursors (`cursor.js`) for `tools/list` and `find_files`; mtime-keyed LRU for file_outline/read_symbol and 60s TTL cache for fetch_url (`perf.js`); `Semaphore(8)` tool limiter; `batch_edit` (`tools/batch-tools.js`).
- Verified: `npm run ci` exit 0 (164/164) at each commit. Not done: progress/cancel for browser tools, search_files cursor, fetch_url ETag revalidation, per-session subscriptions/log levels (broadcast to all streams).

## 00057 — Finish MCP gap items (search_files cursor, ETag revalidation, browser cancel, per-session log level)
- `src/local-folder/tools/fs-tools.js` & `output-schemas.js`: added opaque `cursor` / `nextCursor` pagination to `search_files` (both ripgrep and JS fallback).
- `src/shared/ssrf-guard.js` & `src/local-folder/tools/web-tools.js`: added `etag` + `AbortSignal` support in `pinnedFetch`/`pinnedHttpGet` and ETag `If-None-Match` / `304` revalidation in `fetch_url`.
- `src/local-browser/browser-proxy.js`: tracked active synthetic agent `AbortController`s by session + request ID and aborted them on `notifications/cancelled`.
- `src/local-folder/service.js`: isolated `logging/setLevel` per session (`sseSessionId` / `Mcp-Session-Id` / `keyId` / IP).

## 00058 — Shared MCP Protocol Base, Local Terminal & Local Desktop
- Extracted `McpServiceBase` (`src/shared/mcp-service-base.js`), `src/shared/cursor.js`, and `src/shared/perf.js`; refactored `LocalFolderService` to extend `McpServiceBase` and `AuthProxyServer` (`src/local-browser/browser-proxy.js`) to reuse `selectResponseEncoding`.
- Implemented `LocalTerminalService` (`src/local-terminal/`: `PtyManager` using `node-pty` + `spawn` fallback, `strip-ansi`, `tree-kill`, `ApprovalQueue` gating, `/terminal` dashboard view) and `tests/local-terminal/terminal.test.js`.
- Implemented `LocalDesktopService` (`src/local-desktop/`: `clipboardy`, `screenshot-desktop` + `sharp`, active-window inspection, `/desktop` dashboard view) and `tests/local-desktop/desktop.test.js`.
- Wired `terminal` and `desktop` into `settings-store.js`, `orchestrator.js`, `dashboard-server.js`, and `package.json` test scripts.

## 00059 — Completeness fixes & Dashboard UI parity (Terminal, Desktop, Browser auto-save)
- Fixed completeness gaps from `00058`: restored `raceAbort` in `LocalFolderService.callTool`; persisted `terminal`/`desktop` in `setServiceEnabled`; added Terminal/Desktop URLs to `_buildServiceUrls` and `/api/qr`; added per-service Read-Only tray parity in `_buildTrayConfig`/`_syncTray`; rendered Keyring service checkboxes dynamically from `state.services` in `shared-dashboard-view.js`; added `disabledTools` + `idleTimeoutMs` persistence in `updateTerminalSettings`/`updateDesktopSettings`.
- Removed `"Apply Now"` (`#btn-save-settings`) from `src/shared/dashboard-ui.js` (Browser UI already auto-saves).
- Extracted `src/shared/service-dashboard-helpers.js` and aligned `src/local-terminal/dashboard-view.js` and `src/local-desktop/dashboard-view.js` with Browser/Folder UI (collapsible sections, 4-card Overview with Security Posture first, Telemetry, Connection/QR/Snippet tabs, auto-saving `.switch` & numeric controls with zero Save buttons, per-tool toggles, filtered/exportable Audit Log, and live `lmcp:state` SSE refresh).

## 00060 — Shared Dashboard support for Desktop & Terminal
- Updated `getSharedDashboardState` (`src/shared/orchestrator.js`) to build `urls` dynamically across all registered services (`browser`, `folder`, `terminal`, `desktop`).
- Updated `src/shared/shared-dashboard-view.js` to fall back to `localUrl` on service cards when public tunnel URLs are absent, refresh service card status/buttons live on `lmcp:state`, update Setup/Security copy to include Terminal & Desktop, and auto-save Cloudflare Named Tunnel fields without a Save button.
- Added coverage in `tests/shared/shared-dashboard-view.test.js`.

## 00061 — AGENTS.md Daemon Lifecycle Rule & Path Hygiene
- Updated `AGENTS.md` to fix stale `~/.local-browser-mcp/` and `bin/local-browser-mcp.js` references to `~/.local-mcp/` and `bin/local-mcp.js`.
- Added Section 8 (`Daemon & Service Lifecycle`) documenting that `node bin/local-mcp.js start --daemon` must not be used inside non-daemon `run_command` calls on Windows (job-object termination kills the detached child) and specifying `node bin/local-mcp.js start` with `IsDaemon: true` + `node bin/local-mcp.js status` verification.

## 00062 — Expanded Browser Dashboard Telemetry
- Extended `TelemetryTracker` (`src/shared/telemetry.js`) with `totalRequests`, request outcomes (`allowedCount`, `errorCount`, `blockedCount`, `rateLimitedCount`), `cancelledRequests`, `httpCompressionPct`, `screenshotCount` / `screenshotBytesBefore` / `screenshotCompressionPct`, and Task Agent counters (`agentRuns`, `agentFastPathHits`, `agentRecipeHits`, `agentLlmCalls`, `agentVisionFallbacks`, `agentHandoffs`, `agentTimeouts`).
- Wired `browser-proxy.js` (`activeSessions` in `getStats()`, `recordOutcome` on 429/403/503/upstream responses, `recordCancelled` on `notifications/cancelled`) and `browser-agent.js` (`recordAgentLlmCall`, `recordAgentRun`, `originalBytes` in `recordScreenshotSavings`).
- Updated `#sec-telemetry` and live `state` rendering in `src/shared/dashboard-ui.js` to display Total Requests & Outcomes, Latency & Cancelled/Restarts, Active/Auto-Recovered MCP Sessions, Total Bandwidth Saved (HTTP % & Screenshot count/%), Task Agent Runs breakdown, and Top MCP Tools.
- Added `tests/shared/telemetry.test.js` and updated `tests/shared/dashboard-ui.test.js`.

## 00063 — Dashboard UI Cleanup & Read-Only Toggle Sync
- **Master Keyring & Shared Dashboard**: Added `maskKeySecret()` (`${secret.slice(0, 6)}…`) in `src/shared/keyring-store.js` and updated `src/shared/shared-dashboard-view.js` to display the masked key prefix instead of SHA-256 fingerprint, style `Rotate` as a `.btn.danger` button, and remove `Copy JSON` from service cards.
- **Global Dashboard Cleanup**: Added `.btn.btn-icon` in `src/shared/css/common.scss` (rebuilt via `npm run build`) and exported `COPY_ICON_SVG` from `src/shared/dashboard-shell.js`; shortened URL Copy buttons to SVG icon buttons across Shared, Browser, Folder, Terminal, and Desktop dashboards; removed `Reveal Token`, `Rotate Token`, and `Copy Snippet` buttons; renamed `Clear View` to `Clear Log` and `cURL Test` to `cURL`; hid `Install Bridge Extension` (`#btn-install-bridge` and Setup step 1 link) when `pw.browserMode === 'extension'`.
- **Terminal & Desktop Read-Only Toggle**: Added `sec-terminal-settings` and `sec-desktop-settings` to `refreshSectionIds` and guarded `refreshView()` in `src/shared/service-dashboard-helpers.js` against replacing sections containing focused non-checkbox inputs so the Overview `Read-Only` button and Security & Guardrails switch/tool toggles stay in sync.
- **Verification**: Updated `tests/shared/keyring-store.test.js`, `tests/shared/shared-dashboard-view.test.js`, `tests/local-folder/local-folder.test.js`, and `tests/shared/dashboard-ui.test.js`; `npm run ci` exited 0.
- **Setup Guide, Overview & Telemetry Alignment**: Added Setup Guide (`#sec-setup` + `#btn-reopen-setup` via `renderSetupSection`/`renderReopenSetupButton` in `src/shared/service-dashboard-helpers.js` and `settings.dashboardSetupDismissed`/`dashboardSetupSteps` in `src/shared/orchestrator.js`) to Local Terminal and Local Desktop; removed `Commands & Latency` (Terminal Overview), `Usage & Latency` (Desktop Overview), and `Jobs & Snapshots` (Folder Overview); added `Jobs (Running / Total)` (`#tel-jobs`) to Folder Telemetry.


### Session Update (`00064` — Dashboard Controls, Layout & Token Masking)
- **Terminal (`Disable ApprovalQueue` & Read-Only sync)**: Flipped `services.terminal.approvalRequired` default to `true` (`src/shared/settings-store.js`, `src/local-terminal/service.js`), updated the Terminal UI toggle to `Disable ApprovalQueue` with `data-autosave-invert="true"`, and fixed `refreshSectionIds` (`sec-terminal-settings` -> `sec-terminal-security`) so toggling Read-Only Mode immediately syncs Write tool checkboxes (`src/local-terminal/dashboard-view.js`).
- **Desktop (`Read-Only` & `Allow Screen Capture` sync, remove `Allow Clipboard Write`)**: Removed the redundant `Allow Clipboard Write` UI toggle and `allowClipboardWrite` gate in `src/local-desktop/tools.js` (handled by `Read-Only Mode` + Per-Tool Access), fixed `refreshSectionIds` (`sec-desktop-settings` -> `sec-desktop-security`), and extended `renderToolTogglesHtml(..., blockedTools)` in `src/shared/service-dashboard-helpers.js` so `Allow Screen Capture` OFF disables/unchecks `screen_capture` and `screen_displays` (`src/local-desktop/dashboard-view.js`).
- **Browser (Task Agent reorder)**: Moved `.settings-grid` and `.fallback-lists` above `#local-runners-grid` and `#cloud-providers-grid` inside `#sec-agent` (`src/shared/dashboard-ui.js`).
- **Shared & Service Dashboards (Connector URL masking & 30s QR reveal)**: Exported `maskConnectorUrl()` in `src/shared/dashboard-shell.js` and masked Connector URL inputs in `src/shared/shared-dashboard-view.js` while keeping full URLs on Copy buttons; made masked QR placeholders clickable (`role="button"`, `.qr-placeholder[role='button']` in `src/shared/css/common.scss`) to reveal the QR code for 30 seconds across Browser, Folder, Terminal, and Desktop (`src/shared/dashboard-ui.js`, `src/local-folder/dashboard-view.js`, `src/shared/service-dashboard-helpers.js`).
- **Verification**: Updated `tests/local-desktop/desktop.test.js`, `tests/local-terminal/terminal.test.js`, `tests/shared/shared-dashboard-view.test.js`, and `tests/shared/dashboard-ui.test.js`. `npm run build && npm run format && npm run ci` exited `0` (`173/173` tests passed, `106` files typechecked).