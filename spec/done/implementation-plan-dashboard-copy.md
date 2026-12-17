# Dashboard Language Simplification & Plugin Standardization Plan

## Goal Description

Audit and simplify all dashboard section titles, card headings, labels, field descriptions, buttons, tooltips, modals, and toast messages across `Shared` (`/`), `Local Browser` (`/browser`), `Local Folder` (`/folder`), `Local Terminal` (`/terminal`), `Local Desktop` (`/desktop`), and `Local Download` (`/download`) so they use clear, concise, plain-English language suitable for the general public.

Per design alignment:
- **UI copy only**: Keep all internal API routes (`/api/desktop/remote/*`, `/api/download/*`), settings keys (`meshcentral.*`, `autoStartSidecar`), MCP tool names, and internal JS symbol names unchanged.
- **Core section titles**: Keep standardized core titles (`Setup Guide`, `Overview`, `Telemetry`, `Security Settings`, `Task Agent`, `Audit Log`) consistent across all services, while simplifying technical jargon in service-specific sections (`Terminal Sessions`, `Downloader Plugin`, `Remote Plugin`, `AI Providers`).
- **Plugin standardization**:
  - Rename `Sidecar Runtime & Logs` / `MDM Sidecar` → **`Downloader Plugin`** (`Plugin Logs`, `Auto-Start Plugin`).
  - Rename `Remote Desktop (MeshCentral)` / `Remote Desktop` card → **`Remote Plugin`** (`Plugin Logs`, `Enable Remote Plugin`).
  - Rename `MeshAgent` → **`Remote Agent`**.
- **Short, context-aware button text**:
  - Inside `Remote Plugin`: `Open Desktop`, `Install Agent`, `Reinstall`, `Uninstall`, `Restart`, `Save & Restart`, `Revoke All`.
  - Inside `Downloader Plugin`: `Install`, `Update`, `Health Check`, `Update Tools`, `Restart`, `Pause All`, `Add`.
  - AI & Browser buttons: `Scan Local AI`, `Test AI`, `Restart Browser`.
  - Outside plugin sections (Overview / Setup Guide): `Install Downloader Plugin`, `Install Remote Agent`, `Open Remote Desktop` where context is needed.
- **Plain-English copy**: Replace `AI app` → `AI services`, and replace backend jargon (`SSRF`, `PTY`, `IPC`, `MeshCentral`, `MeshAgent`, `sidecar`, `egress`, `tools/list`, `ApprovalQueue`, `RFC1918`, `sharp`) with plain English across labels, descriptions, tooltips, modals, and toasts.

---

## Proposed Changes

### 1. Shared Dashboard Helpers & Shell

#### [MODIFY] [service-dashboard-helpers.js](file:///c:/Projects/local-mcp/src/shared/service-dashboard-helpers.js)
- Standardize shared section copy and simplify technical phrasing:
  - `renderSetupSection`: Simplify dismiss/reopen tooltips and step action labels (`Mark Done` / `Skip`).
  - `renderTelemetrySection`: Simplify labels (`Total Requests`, `Response Time (Median / p95)`, `Most Used Tools`).
  - `renderOpenApiToggleHtml`: Simplify `Enable OpenAPI / REST Actions` description (`Lets approved apps call tools over standard HTTP endpoints.`).
  - `renderToolTogglesHtml`: Simplify `Per-Tool Access` description (`Turn individual tools on or off without restarting the service.`) and Read-Only disabled tooltip.
  - `renderTaskAgentSectionHtml`: Simplify `Fallback Order` and `Vision Fallback` descriptions to plain English; link to `Shared → AI Providers`.
  - `renderAuditSection`: Keep `Audit Log` title; simplify search placeholder and empty/clear messages.

#### [MODIFY] [dashboard-shell.js](file:///c:/Projects/local-mcp/src/shared/dashboard-shell.js)
- Audit topbar status labels, global banners, and confirmation modal copy for concise plain-English wording.

---

### 2. Local Download (`/download`)

#### [MODIFY] [dashboard-view.js](file:///c:/Projects/local-mcp/src/local-download/dashboard-view.js)
- **Setup Guide**:
  - Subtitle: concise plain English referencing `Downloader Plugin` and `AI services`.
  - Step 1: `1. Install & Check Downloader Plugin` (link label `Downloader Plugin`, button `Install Downloader Plugin`).
  - Step 2: `2. Connect AI Services` (copy link into your `AI services`).
  - Step 3: `3. Set Allowed Folders & Safety` (mention `Block Internal Network URLs` instead of `SSRF Protection`).
- **Overview**:
  - Card 3 heading: `<h2>MDM Sidecar</h2>` → **`<h2>Downloader Plugin</h2>`** (meta updated to `Downloader Plugin not installed` / `Downloader Plugin not running`).
- **Security Settings**:
  - `Read-Only Mode`: `Blocks adding, pausing, deleting, or changing downloads.`
  - `Disable Approval Queue` → **`Skip Approval Prompts`** (with `(ON — Auto-Run)`).
  - `SSRF Protection (Block Internal URLs)` → **`Block Internal Network URLs`** (`Blocks downloads from localhost, private networks, and local IP addresses.`).
  - `Allow Video & Audio Downloads` / `Allow Torrent & Magnet Links`: concise plain-English descriptions.
- **Downloads & Queue** (`#sec-download-queue`):
  - Simplify helper text and empty/stopped messages (`Downloader Plugin is not installed.` / `Downloader Plugin is not running.`).
- **Downloader Plugin** (`#sec-download-sidecar`):
  - Section title: `Sidecar Runtime & Logs` → **`Downloader Plugin`**.
  - Short context-aware buttons:
    - `Install MDM` / `Reinstall / Update MDM` → **`Install`** / **`Update`** (modal: `Install Downloader Plugin`)
    - `Self-Check` → **`Health Check`**
    - `Update Helpers` → **`Update Tools`**
    - `Restart MDM` → **`Restart`**
  - Settings & Logs:
    - `Auto-Start Sidecar` → **`Auto-Start Plugin`** (`Starts the Downloader Plugin automatically in the background when Local Download starts.`)
    - `Custom MDM Binary Path Override (Optional)` → **`Custom Plugin Path (Optional)`**
    - `Sidecar Logs (Redacted)` → **`Plugin Logs`** (`Recent plugin output and lifecycle events. Sensitive tokens and cookies are hidden automatically.`)
  - Toast & error messages: replace `MDM` / `MDM sidecar` with `Downloader Plugin`.

---

### 3. Local Desktop (`/desktop`)

#### [MODIFY] [dashboard-view.js](file:///c:/Projects/local-mcp/src/local-desktop/dashboard-view.js)
- **Setup Guide**:
  - Subtitle: `Configure screen capture and clipboard safety, tune image quality, set up Remote Agent, and connect your AI services.`
  - Step 1: `1. Review Capture & Read-Only Safety`
  - Step 2: `2. Tune Screenshot Quality & Task Agent`
  - Step 3: `3. Connect AI Services`
  - Step 4: `4. Install Remote Agent` (link label `Remote Plugin`, button `Install Remote Agent`).
- **Overview**:
  - Card 3 (`Capture Profile`): `JPEG Quality: ...% • Image optimization ON` (remove `Sharp optimization`).
  - Card 4 heading: `<h2>Remote Desktop</h2>` → **`<h2>Remote Plugin</h2>`** (meta: `Remote Plugin not installed` / `Port ... • Remote Agent: ...`).
  - Button: `Launch Remote Desktop` → **`Open Remote Desktop`** (tooltip: `Open a Remote Desktop session in a new browser window.`).
- **Security Settings**:
  - `Read-Only Mode`: `Blocks writing to the system clipboard.`
  - `Allow Screen Capture`: `Lets AI services take screenshots and read text from your screen.`
  - `Allow Clipboard Write`: `Lets AI services update your system clipboard.`
  - `Max Screenshot Width (px)` / `JPEG Quality (20–100)`: remove `via sharp`.
- **Remote Plugin** (`#sec-desktop-meshcentral`):
  - Section title: `Remote Desktop (MeshCentral)` → **`Remote Plugin`**.
  - Status badges:
    - `MeshCentral: ...` → **`Remote Plugin: ...`**
    - `Agent Not Enrolled` / `Enrolled (Online)` / `Enrolled (Offline)` → **`Remote Agent: Not Installed`** / **`Remote Agent: Online`** / **`Remote Agent: Offline`**
  - Short context-aware buttons:
    - `Install MeshAgent` / `Reinstall MeshAgent` / `Uninstall MeshAgent` → **`Install Agent`** / **`Reinstall`** / **`Uninstall`** (modals: `Install Remote Agent` / `Reinstall Remote Agent` / `Uninstall Remote Agent`)
    - `Launch Remote Desktop` → **`Open Desktop`**
    - `Restart MeshCentral` → **`Restart`**
    - `Save & Restart MeshCentral` → **`Save & Restart`**
  - Notes & subpanels:
    - `MeshCentral Not Installed` → `Remote Plugin Not Installed`
    - `Last MeshCentral Error` → `Last Plugin Error`
    - TLS note: plain English (`Serves the browser viewer over local HTTPS on port ...` / `Trusted Tailscale HTTPS certificate active for ...`).
    - `Active Remote Sessions`: `Active guest sharing links on this computer (share URLs are never shown). You can revoke sessions even in Read-Only mode.`
    - `Session Defaults (Auto-Saved)` → `Session Defaults` (`Changes apply to new sessions immediately.`)
    - `Consent Mode` → `Connection Approval` (`Notify (desktop banner)`, `Prompt (ask before connecting)`, `None (silent — disabled)`)
    - `Target Device (Pinned to This Host)` → `Target Device` (`Pinned to this computer's online Remote Agent.`)
    - `Allow Remote Power Actions (Sleep)` / `Allow Reboot / Shutdown`: `Requires your approval before running.`
    - `Server Settings (Explicit Save & Restart)` → `Plugin Settings` (`Applied when you click Save & Restart.`)
    - `Enable MeshCentral Service` → **`Enable Remote Plugin`**
    - `External / LAN Host Override (Optional)` → `External / LAN Host (Optional)`
    - `MeshCentral Logs (Redacted)` → **`Plugin Logs`** (`Recent plugin output and lifecycle events. Login keys, tokens, and share links are hidden automatically.`)
  - Toast & modal messages: replace `MeshCentral` / `MeshAgent` with `Remote Plugin` / `Remote Agent`.

---

### 4. Local Terminal (`/terminal`), Local Folder (`/folder`), Local Browser (`/browser`), and Shared (`/`)

#### [MODIFY] [dashboard-view.js](file:///c:/Projects/local-mcp/src/local-terminal/dashboard-view.js)
- Standardize terminology and remove `PTY` jargon:
  - Setup Guide Step 2: `2. Connect AI Services`; Step 3: `3. Monitor Sessions & Live Terminal`.
  - Overview Card 3: `<h2>Active PTY Sessions</h2>` → **`<h2>Terminal Sessions</h2>`**
  - Security Settings: `Disable Approval Queue` → **`Skip Approval Prompts`**, `Read-Only Mode` desc → `Blocks creating terminals or running commands.`
  - Section `#sec-terminal-sessions`: `Active PTY Sessions (${state.sessions.length})` → **`Terminal Sessions (${state.sessions.length})`** (`No active terminal sessions.`).

#### [MODIFY] [dashboard-view.js](file:///c:/Projects/local-mcp/src/local-folder/dashboard-view.js)
- Setup Guide: `Connect AI Services` (use `AI services`).
- Simplify technical descriptions:
  - `Read-Only Mode` desc: `Blocks creating, editing, or deleting files and running commands.`
  - `Secret Guard` desc: `Blocks reading .env files, private keys, and other sensitive files.`
  - `Shell Execution` desc: `Allows running shell commands and background jobs inside allowed folders.`

#### [MODIFY] [dashboard-ui.js](file:///c:/Projects/local-mcp/src/shared/dashboard-ui.js)
- Simplify technical card titles, buttons, and descriptions:
  - Overview Card 3: `<h2>Playwright MCP</h2>` → **`<h2>Browser Engine</h2>`**, button `Restart Playwright` → **`Restart Browser`**
  - Overview Card 4: `<h2>Task Agent (LLM)</h2>` → **`<h2>Task Agent</h2>`**, buttons `Re-scan Runners` → **`Scan Local AI`**, `Test LLM` → **`Test AI`**
  - Overview Card 5: `<h2>Synthetic MCP Tools</h2>` → **`<h2>Extra Tools</h2>`**
  - Security Settings: `Read-Only Mode` (`Blocks clicks, typing, uploads, and page scripts.`), `Block Internal / SSRF URLs` → **`Block Internal Network URLs`**, `Interactive Approval Queue` → **`Require Approval for High-Risk Actions`**, `Optimize Screenshots with sharp` → **`Compress Screenshots`**, `Transparent Stale-Session Auto-Recovery` → **`Auto-Recover Expired Sessions`**, `Auto-Restart Playwright MCP` → **`Auto-Restart Browser Engine`**.
  - Link to `Shared → AI Providers`.

#### [MODIFY] [shared-dashboard-view.js](file:///c:/Projects/local-mcp/src/shared/shared-dashboard-view.js)
- Rename `Local & Cloud LLM Providers` → **`AI Providers`**, `Re-scan Local Runners` → **`Scan Local AI`**, `Test Active Provider` → **`Test AI`**.
- Simplify descriptions and tooltips on `/` (`Gateway Proxy` → `Access Gateway`, `Expose Dashboard to Intranet (LAN)` → `Allow Local Network (LAN) Access`, `AI services` instead of `AI app` / `cloud AI clients`).

---

### 5. Automated Tests

#### [MODIFY] [meshcentral-dashboard.test.js](file:///c:/Projects/local-mcp/tests/local-desktop/meshcentral-dashboard.test.js), [meshcentral.test.js](file:///c:/Projects/local-mcp/tests/local-desktop/meshcentral.test.js), [download-dashboard.test.js](file:///c:/Projects/local-mcp/tests/local-download/download-dashboard.test.js), and any other dashboard UI string assertions
- Update UI text assertions (`Remote Plugin`, `Remote Agent`, `Downloader Plugin`, `Plugin Logs`, `Terminal Sessions`, `AI Providers`, etc.) to match the simplified dashboard copy.

---

## Verification Plan

### Automated Tests
1. Run `npm run format` to ensure Prettier formatting.
2. Run `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, and full `npm test` suite) and verify exit code `0`.

### Manual Verification
- Start the local server (`node bin/local-mcp.js start` with `IsDaemon: true`) and inspect `/`, `/browser`, `/folder`, `/terminal`, `/desktop`, and `/download` in the browser to confirm consistent section titles, plain-English labels, short button labels, and `Downloader Plugin` / `Remote Plugin` / `Remote Agent` terminology.
