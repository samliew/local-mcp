---
name: mcp-security-audit
description: Run a structured security, reliability, and boundary audit on MCP servers, gateways, sidecars, and operator dashboards. Use when auditing an MCP codebase before a release, hardening authentication, SSRF, OAuth, or subprocess boundaries, or reviewing tool policy and approval enforcement.
---

# MCP Security Audit

Apply a systematic, prioritised security and reliability checklist to MCP gateways, tool services, sidecar managers, and local dashboards.

## When to Use

- Preparing a major or minor release of an MCP server or gateway
- Reviewing new tools, OAuth flows, proxy routes, or sidecar integrations for security boundaries
- Triaging audit findings into phased remediation plans

## Steps

1. **Map trust boundaries first.** Identify loopback-only ports, tunnel-exposed routes, internal proxy headers, sidecar IPC channels, and file-system mount roots.
2. **Audit authentication and session boundaries:**

   - Verify constant-time secret comparison (`crypto.timingSafeEqual`) on tokens, PKCE verifiers, and internal headers.
   - Require a per-boot random shared secret before trusting internal proxy headers (such as localhost or scope assertions).
   - Require per-authorisation CSRF tokens on OAuth consent POST endpoints and bind refresh tokens to `client_id`.
   - Restrict wildcard CORS to public OAuth discovery/token endpoints only; fail closed on non-OAuth routes.

3. **Audit outbound HTTP, SSRF, and redirects:**

   - Ensure custom authentication headers (including `apiKey` headers) are stripped on cross-origin 3xx redirects.
   - Restrict DNS/IP failover strictly to pre-response TCP/TLS connection errors (never retry next IP after timeout, abort, or `maxBytes` overflow).
   - Enforce aggregate byte caps across paginated and batched calls.

4. **Audit tool policy, approvals, and framing:**

   - Derive approval `scopeKey` from canonical structured fields rather than regex-scanning truncated summaries.
   - Re-check live policy, Read-Only mode, and tool/action overrides _after_ operator approval resolves (preventing TOCTOU drift).
   - Fail closed on oversized SSE frames instead of flushing untransformed bytes.
   - Validate all CLI arguments against leading `-` flag injection and path traversal.

5. **Audit subprocesses and file-system safety:**

   - Pass a minimal allowlisted environment to sidecars, CLIs, and shell runners rather than inheriting raw `process.env`.
   - Ensure teardown kills process trees in `finally` blocks so partial failures do not strand state or active share links.
   - Verify symlink/junction resolution and canonicalise temp paths on Windows (`realpath`).

6. **Deliver phased remediation.** Group findings by severity (P0 security boundaries, P1 reliability/connectivity, P2 UI/UX & CSP, P3 test hardening, P4 performance) with file/line references and targeted regression tests for every fix.

## Gotchas

- **Partial revocation loops:** Always wrap per-item revocation calls (sessions, share links, grants) in `try/catch` so one error does not leave remaining bearer tokens active.
- **Unscoped caches:** Never cache host-pinning or path-resolution results globally across independent requests.
- **Test isolation:** Never allow tests to mutate host home directories (`~/.local-mcp`, live tunnels); isolate with temp directories and mocked managers.
