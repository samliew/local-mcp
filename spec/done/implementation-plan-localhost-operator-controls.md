# Implementation Plan: Localhost Operator Controls (Local Browser & All Services)

## Goal
Allow same-machine (`localhost` / `127.0.0.1` / `::1`) MCP clients (such as Antigravity with `local-mcp` installed as a plugin) to approve/deny blocked calls, toggle Read-Only Mode, and manage all services and settings directly — while keeping remote/tunneled clients restricted to the loopback dashboard.

## Changes
1. **Same-Machine Localhost Detection (`src/shared/rate-limiter.js`, `src/shared/gateway-server.js`)**
   - Add `isSameMachineRequest(req)` in `src/shared/rate-limiter.js` verifying loopback socket peer, loopback `extractClientIp(req)`, absence of tunnel forwarding headers (`cf-connecting-ip`, `true-client-ip`, `tailscale-user-login`, `forwarded`, `x-forwarded-host`, non-loopback `x-real-ip`), and loopback `Host` header (`127.0.0.1`, `localhost`, `[::1]`).
   - Attach `isLocalhost: isSameMachineRequest(req)` to `authContext` in `GatewayServer._authenticateGatewayRequest()`.
2. **Local Browser MCP App & App Tools (`src/local-browser/browser-agent.js`, `src/local-browser/policy-engine.js`, `src/local-browser/browser-proxy.js`, `src/local-browser/service.js`, `src/local-browser/mcp-app/template.html`, `src/local-browser/mcp-app/app.js`)**
   - Propagate `x-lmcp-localhost` (`'1'`/`'0'`) from `UnifiedMcpGateway` / `LocalBrowserService` to `AuthProxyServer`.
   - Include `isLocalhost` and `globalReadOnly` in `browser_open_monitor` / `browser_app_get_state`.
   - Add `browser_app_decide_approval` and `browser_app_set_read_only` (`visibility: ['app']`) gated strictly on `isLocalhost === true`.
   - Update `template.html` and `app.js` to render interactive Read-Only toggle and Approve/Deny buttons when `isLocalhost === true`, while preserving the loopback-dashboard-only restriction notice for remote/tunneled clients. Rebuild `inspector.html` via `npm run build`.
3. **Unified Localhost Operator Tools (`src/shared/unified-mcp.js`, `src/shared/gateway-server.js`, `src/shared/orchestrator.js`)**
   - Wire operator callbacks (`getOperatorStatus`, `decideApproval`, `updateSettings`, `setServiceEnabled`) from `Orchestrator` through `GatewayServer` into `UnifiedMcpGateway`.
   - Expose `lmcp_operator_status`, `lmcp_decide_approval`, `lmcp_update_settings`, and `lmcp_set_service_enabled` on `/mcp` **only** when `authContext.isLocalhost === true` (and enforce `isLocalhost` + non-`readonly` profile on `tools/call`).
4. **Tests & Documentation**
   - Add unit/security tests verifying localhost vs remote/tunneled gating, approval decisions, Read-Only Mode toggling, and service/setting updates.
   - Update `spec/rules.md`, `spec/architecture.md`, `spec/context.md`, and move this plan to `spec/done/`.
