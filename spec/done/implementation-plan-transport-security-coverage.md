# Implementation Plan: HTTP Security Header Standardization, Unified MCP Transport, and CI Coverage Gate

## Goal Description
Implement three coordinated architectural and quality improvements across `local-mcp`:
1. **Standardize HTTP security headers & JSON/body helpers (`src/shared/http-utils.js`)**: Ensure every JSON, compressed JSON, and HTML response across `GatewayServer`, `OAuthServer`, `RestRouter`, `DashboardServer`, `McpServiceBase`, and `LocalBrowserService` consistently emits `x-content-type-options: nosniff`, `cache-control: no-store`, and (where appropriate) `x-frame-options: DENY`, while unifying bounded request-body parsing (`413 Payload Too Large` on overflow).
2. **Unify `LocalBrowserService` / `AuthProxyServer` transport primitives with `McpServiceBase` (`src/shared/mcp-transport.js`)**: Extract protocol-version negotiation, `Accept-Encoding` selection, JSON-RPC error formatting, and SSE session/backpressure management into a shared transport module used by both `McpServiceBase` and `AuthProxyServer`.
3. **Enforce CI coverage thresholds & expand low-branch tests**: Add a Node `--experimental-test-coverage` threshold gate to CI and add targeted branch tests for `http-utils.js`, `gateway-server.js`, `oauth-server.js`, and `dashboard-server.js` (currently at `73.84%` overall branch coverage).

## Proposed Changes
1. **New `src/shared/http-utils.js`**: `DEFAULT_SECURITY_HEADERS`, `PayloadTooLargeError`, `sendJson`, `sendCompressedJson`, `readBoundedBody`; adopt in `gateway-server.js`, `oauth-server.js`, `rest-router.js`, `dashboard-server.js`, `mcp-service-base.js`, and `local-browser/service.js`.
2. **New `src/shared/mcp-transport.js`**: `SUPPORTED_PROTOCOL_VERSIONS`, `negotiateProtocolVersion`, `selectResponseEncoding`, `formatJsonRpcError`, and `McpSseSessionManager`; adopt in `mcp-service-base.js` and `local-browser/browser-proxy.js`.
3. **CI Coverage Gate & Branch Tests**: Add `test:coverage:ci` (`--test-coverage-lines=88 --test-coverage-branches=75 --test-coverage-functions=78`) in `package.json`, add `tests/shared/http-utils.test.js`, and expand branch tests in `tests/shared/gateway-server.test.js`, `tests/shared/oauth-server.test.js`, and `tests/shared/dashboard-server.test.js`.
4. **Fix Antigravity Same-Machine Remote Detection**: Update `buildSharedSnippet` (`src/shared/shared-dashboard-view.js`) and `buildSnippet` (`src/shared/service-dashboard-helpers.js`) so `cursor` (`Antigravity / Cursor / Windsurf`) and `desktop` (`Claude Desktop`) snippets use the local loopback URL instead of `publicMcp` when a tunnel is active, and clarify `renderReadOnlyNotice` in `src/shared/mcp-app-shell.js` (plus tests).

## Verification Plan
- `npm run format`
- `npm run ci` (including `test:coverage:ci`)
