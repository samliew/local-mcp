---
name: service-hardening
description: >-
  Security, lifecycle, task-agent, and Windows/Node 22 reliability checklist for
  building, wiring, or auditing local-mcp services, gateways, and sidecars.
  Activate when adding or auditing MCP tools, URL/SSRF policies, OAuth or proxy
  auth boundaries, task-agent loops, orchestrator handlers, or dashboard routes.
---

# Local-MCP Service Hardening Checklist

Static invariants are enforced by `npm run check:invariants`; canonical security boundaries live in `spec/rules.md` §2. Apply these semantic checks when writing or auditing services:

## 1. Auth, SSRF, Redirect & Input Policy

- **Internal Proxy & OAuth**: Require per-boot `x-lmcp-internal-secret` (`crypto.timingSafeEqual`) before trusting `x-lmcp-*` headers. Require per-auth CSRF tokens on OAuth consent POSTs, bind refresh tokens to `client_id`, deduplicate in-flight `refresh_token` rotations, enforce `allowedServices` on MCP + REST/OpenAPI (`403`), point REST `401` `resource_metadata` to root `/.well-known/oauth-protected-resource`, and limit wildcard CORS to public OAuth discovery/token routes.
- **SSE, SQL & Path Guards**: Exempt `/mcp/<token>` SSE paths from the 120s gateway timeout. Handle MySQL backslash escapes in `sql-guard.js`, block `OUTFILE`/`DUMPFILE`/`SELECT INTO`/`pg_sleep*`/`/*M!...*/` in read-only queries, and strip leading SQL comments before DuckDB `LIMIT` checks. Set `PRAGMA busy_timeout = 5000` on SQLite stores, dispose dirty Postgres/MySQL connections after failed `ROLLBACK`, and hash pool keys with SHA-256. Canonicalise `homeDir` via `realpathSync.native()` in `path-safety.js` and use `O_NOFOLLOW` on file writes/downloads.
- **Fail-Closed Redirects & Auth Headers**: When `resolveRedirects` is enabled, any `pinnedProbe()` error must reject (never fall back to the unprobed URL). Pass `stripAuthHeaders` (including `apiKey` headers) to `pinnedFetch()` so cross-origin 3xx redirects strip credentials. Re-validate `finalUrl` credentials + `validateOutboundUrl()`, and restrict DNS/IP failover strictly to pre-response TCP/TLS connect errors.
- **CLI Args, Disk Floors & Audit Redaction**: Reject leading `-` flags (`assertSafeCliArg`), pass `--force-local` to `tar`, reject ASCII control chars (`< 32 || === 127`) and `freeBytes >= 0 && freeBytes < minFreeDiskBytes`, and block dangerous caller env keys in PTY spawns. Keep secret/URL scrubbers linear-time (no ReDoS on ≥64 KiB payloads), cap persisted outputs at 64 KiB, strip `?query`/`#hash` in audit URL sanitisers, and fail closed on oversized SSE frames (`MAX_TRANSFORM_RESPONSE_BYTES`).

## 2. Task-Agent & Approval Guardrails

- **Post-Approval TOCTOU Re-Check**: Re-check live policy, `deps.getReadOnly()`, and Saved Action overrides _after_ approval resolves and before every inner mutating call.
- **Canonical `scopeKey` & Non-Grantable Destructive Tools**: Derive `scopeKey` from structured fields (never regex over truncated summaries) and set `grantable: false` on destructive/power actions.
- **AbortSignal & Early Fail-Closed**: Propagate `deadline.signal` into `ctx.requestApproval` and inner handlers. Check `if (!ctx.requestApproval)` fail-closed before expensive capture/LLM calls, place short critical args first (200-char `argsSummary` cap), pass `{ ...ctx, requestApproval: undefined }` to already-approved inner tools, and verify explicit inner success flags (`focused === true`).

## 3. Orchestrator, Sidecar & Windows/Node 22 Wiring

- **Teardown & Sync**: Clean up process trees (`killProcessTree()` from `src/shared/force-stop.js`) and state inside `finally`; use fresh `AbortSignal.timeout(...)` on cleanup HTTP calls and aggregate deadline budgets with jitter on multi-request connectors; wrap per-item revocations in `try/catch`. In `update<Svc>Settings()`, call `service.start()`/`stop()` when `enabled` toggles and return `409` on in-flight installer conflicts.
- **Dashboard Errors & UTF-8 Streams**: Map invalid arguments to `400`, catch dashboard `fetch()` errors with `window.showToast(..., { type: 'error' })`, guard percentage math with `Number.isFinite(...)`, use `new StringDecoder('utf8')` (flush `.end()` on `close`), and await `ws.once('close')` after `ws.destroy()` before `rm()` on Windows.
- **Verification**: Run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`. When testing tools via `svc.callTool(...)`, assert on the raw handler return object directly.
