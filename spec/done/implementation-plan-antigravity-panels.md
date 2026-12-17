# Implementation Plan: Antigravity MCP App Plugin Panels

## Goal Description
Add 5 dedicated Antigravity MCP App panels (`ui://` resources + `com.google.antigravity/ui` `aux_pane` and `global` entrypoints) alongside the existing **Browser Inspector**, giving `local-mcp` first-class interactive UI panels inside Antigravity for every service and for the unified gateway:

1. **Local-MCP Control Center** (`ui://local-mcp/control-center.html`, `lmcp_open_control_center`) on `UnifiedMcpGateway`
2. **Local Terminal** (`ui://local-terminal/panel.html`, `terminal_open_panel`, `hideFloatingComposer: true`) on `LocalTerminalService`
3. **Local Download Queue** (`ui://local-download/panel.html`, `download_open_panel`) on `LocalDownloadService`
4. **Local Folder & Mounts** (`ui://local-folder/panel.html`, `folder_open_panel`) on `LocalFolderService`
5. **Local Desktop & Remote Access** (`ui://local-desktop/panel.html`, `desktop_open_panel`) on `LocalDesktopService`

All 5 panels will be built as self-contained single-file HTML documents (`text/html;profile=mcp-app`) using `@modelcontextprotocol/ext-apps`, with mutating actions strictly gated on `isLocalhost && !readOnlyMode && toolProfile !== 'readonly'` (remote/tunneled callers see read-only status/previews only).

## Confirmed Design Decisions
- **Structure:** 5 dedicated panels (Control Center + Terminal, Downloads, Folder, Desktop).
- **Entrypoints:** All 5 panels register both `global` (left sidebar) and `aux_pane` (side-pane `+` menu) entrypoints; **Local Terminal** sets `"hideFloatingComposer": true` on `aux_pane` so bottom terminal controls are never occluded.
- **Security Boundary:** Interactive mutations inside panels require `isLocalhost` + `!readOnlyMode` + non-`readonly` key profile; remote/tunneled clients receive read-only status/previews and a loopback-dashboard notice.

## Proposed Changes

### 1. Shared MCP App Shell & Build Pipeline
- **`src/shared/mcp-app-shell.js` [NEW] & `src/shared/mcp-app-base.css` [NEW]**: Shared `@modelcontextprotocol/ext-apps` bootstrap (`connectApp()`, theme/host CSS variable binding, tab keyboard navigation, KPI/badge helpers, safe DOM helpers) and base stylesheet using host CSS variables.
- **`scripts/build-assets.mjs` [MODIFY]**: Generalize `buildInspectorHtml()` into `buildMcpAppHtml({ templatePath, entryPath, outPath, baseCss })` for all 6 MCP App HTML bundles (`< 10 MiB` each); ignore generated `**/mcp-app/*.html` bundles in `eslint.config.mjs` and `.prettierignore`.

### 2. Shared `McpServiceBase` UI Resource & `isLocalhost` Propagation
- **`src/shared/mcp-service-base.js` [MODIFY]**: Add `registerUiResource({ uri, name, title, description, loadHtml })` on `McpServiceBase`, advertise `resources: { listChanged: true }` when UI resources are registered, serve `resources/list` + `resources/read` in `_handleExtraRpc()`, and propagate `isLocalhost` / `toolProfile` into tool execution context.

### 3. Unified Control Center Panel (`UnifiedMcpGateway`)
- **`src/shared/mcp-app/template.html` [NEW], `src/shared/mcp-app/app.js` [NEW], `src/shared/unified-mcp.js` [MODIFY]**: Register `ui://local-mcp/control-center.html` and `lmcp_open_control_center` (`aux_pane` + `global` entrypoints titled `"Local-MCP Control Center"`), with Services & Mode, Approvals, and Settings tabs; merge `ui://local-mcp/control-center.html` into `UnifiedMcpGateway`'s `resources/list` and `resources/read`.

### 4. Local Terminal Panel
- **`src/local-terminal/mcp-app/template.html` [NEW], `src/local-terminal/mcp-app/app.js` [NEW], `src/local-terminal/service.js` [MODIFY], `src/local-terminal/tools.js` [MODIFY]**: Register `ui://local-terminal/panel.html`, `terminal_open_panel` (`aux_pane` with `hideFloatingComposer: true`, plus `global`), and `visibility: ['app']` `terminal_app_get_state`.

### 5. Local Download Queue Panel
- **`src/local-download/mcp-app/template.html` [NEW], `src/local-download/mcp-app/app.js` [NEW], `src/local-download/service.js` [MODIFY], `src/local-download/tools.js` [MODIFY]**: Register `ui://local-download/panel.html`, `download_open_panel` (`aux_pane` + `global`), and `visibility: ['app']` `download_app_get_state`.

### 6. Local Folder & Mounts Panel
- **`src/local-folder/mcp-app/template.html` [NEW], `src/local-folder/mcp-app/app.js` [NEW], `src/local-folder/service.js` [MODIFY]**: Serve `ui://local-folder/panel.html` alongside `folder://` resources in `_handleExtraRpc()`, register `folder_open_panel` (`aux_pane` + `global`), and add `visibility: ['app']` `folder_app_get_state` + `folder_app_list_dir`.

### 7. Local Desktop & Remote Access Panel
- **`src/local-desktop/mcp-app/template.html` [NEW], `src/local-desktop/mcp-app/app.js` [NEW], `src/local-desktop/service.js` [MODIFY], `src/local-desktop/tools.js` [MODIFY]**: Register `ui://local-desktop/panel.html`, `desktop_open_panel` (`aux_pane` + `global`), and `visibility: ['app']` `desktop_app_get_state`.

## Verification Plan
- `npm run build && npm run build:check`
- `tests/shared/mcp-app-panels.test.js` covering `resources/list`, `resources/read`, entrypoints, `{}` tool invocation, and `isLocalhost` / `readOnlyMode` / `toolProfile: 'readonly'` gating.
- `npm run format && npm run ci`
