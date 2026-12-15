# Implementation Plan: MeshCentral Remote Desktop Integration for Local Desktop

This plan integrates **MeshCentral** (`meshcentral`, Apache-2.0) directly into `local-mcp`'s **Local Desktop** service (`src/local-desktop/`), tailored to `local-mcp`'s existing architecture (Node.js 22+ native ESM, `// @ts-check` + JSDoc, `zod`, `tree-kill`, `<config.dataDir>` runtime storage, unified `/mcp` gateway, `ApprovalQueue`, loopback/LAN dashboard, and `npm run ci`).

---

## Dependency Analysis (`spec/rules.md` Compliance)

| Package | Why Native Node.js Is Insufficient | Weight, Maintenance & Security | Type Safety (`@ts-check`) |
| --- | --- | --- | --- |
| `meshcentral` (Apache-2.0) | Provides a complete remote-desktop WebRTC/WebSocket relay, browser viewer, file transfer, consent prompts, and agent protocol; re-implementing this natively is out of scope. | Large dependency tree; also self-installs Windows helpers (`loadavg-windows`, `node-windows`) at runtime unless pre-declared or isolated. Mitigated by pre-declaring Windows optional deps in `optionalDependencies` and running MeshCentral with `cwd` isolated inside `<config.dataDir>/meshcentral/` so the repo's `package.json` is never mutated. Increases `npm ci` time in GitHub Actions (`ubuntu-latest` + `windows-latest`). | Invoked solely out-of-process via `child_process.spawn` / `execFile` (`node_modules/meshcentral` and `meshctrl.js`); no in-process JS imports, so zero `@ts-check` type friction. |

> **Repo hygiene prerequisite:** Before implementation, revert any accidental `loadavg-windows` / `node-windows` additions from `dependencies` (moving them to `optionalDependencies` if needed), remove stray root `meshcentral-data/` and `meshcentral-files/` directories, and add both to `.gitignore`.

---

## Goals & Required Defaults

| Requirement | Default / Behaviour |
| --- | --- |
| **Installation & Isolation** | `meshcentral` in `package.json` `dependencies` (no `postinstall` hook). All runtime state lives under `<config.dataDir>/meshcentral/` (derived from `config.dataDir`, overridable via `LOCAL_MCP_MESHCENTRAL_DIR`), spawned with `cwd` set to that directory plus explicit `--datapath` and `--filespath`. |
| **Idempotent Bootstrap** | Automatically executed by `MeshCentralManager.ensureBootstrapped()` on first start (and available manually via `npm run setup:meshcentral`). Generates `config.json`, offline admin account, login key (`mcp-loginkey.txt`, mode `0600`), and default `"Local MCP"` device group. |
| **Agent Enrollment & Host Pinning** | Automated one-click **Install MeshAgent** button in both the Desktop **Setup Guide** (`#sec-setup`) and `#sec-desktop-meshcentral` (auto-creates `"Local MCP"` device group, downloads the OS agent via `AgentDownload`, and triggers native UAC elevation on Windows via `Start-Process -Verb RunAs` with `-fullinstall`). Restricted to loopback; if clicked from LAN or prerequisites are missing, displays a modal prompt with pre-installation steps / manual command. Includes a matching **Uninstall MeshAgent** button (`-fulluninstall`). Target resolution is pinned strictly to this host's online agent matching `os.hostname()` (never falls back to another machine). |
| **Access Entry Points** | (1) **Launch Remote Desktop** button in both the `/desktop` Overview card and the `#sec-desktop-meshcentral` section (opens in a new browser window without popup blocking), and (2) auto-login share URL returned by `remote_desktop_share_create`. |
| **Default Session Duration** | **60 minutes** (`--duration 60`). |
| **Auto-Login** | **Enabled** via MeshCentral `DeviceSharing` guest session URLs and server `--loginkeyfile` authentication (`AllowLoginToken: true`). |
| **Shell / Terminal** | **Disabled** for guest shares (restricted to `--type desktop` or `--type desktop,files`; `terminal`, `http`, `https` rejected at schema level). Admin login key (`mcp-loginkey.txt`) is treated as a high-privilege secret and never exposed. |
| **File Sharing** | **Enabled** by default (`--type desktop,files`). |
| **Interactive Control** | **Enabled** by default (`--viewonly` omitted unless explicitly requested). |
| **Consent Flag** | **`notify`** (`--consent notify`). Allowed values: `'notify' | 'prompt'` (`'none'` disallowed to prevent silent unnotified control). |
| **MCP Approval Gate** | `remote_desktop_share_create` requires human approval via `ApprovalQueue` (`ctx.requestApproval`) when called by an MCP client. The Dashboard **Launch** button skips `ApprovalQueue` because the human clicked it directly. |
| **Share URL Secrecy** | Bearer share URLs and tokens are redacted from all audit logs, telemetry, error messages, and `remote_desktop_share_list` output (which returns metadata only: `shareId`, `name`, `expiresAt`, `type`, `consent`). |
| **Read-Only Mode** | Disables the **Launch** button and blocks `remote_desktop_share_create`, `remote_desktop_toast`, and `POST /api/desktop/remote/launch`. **Kill-switch exception:** `remote_desktop_share_revoke` (via `readOnlyAllowed: true` on `McpToolEntry`) and `POST /api/desktop/remote/revoke-all` remain **allowed** even when Read-Only Mode is ON so active sessions can always be terminated. |
| **OpenAPI Exposure** | Follows Desktop's existing `enableOpenApi` toggle, inheriting all Read-Only, disabled-tool, and `ApprovalQueue` checks automatically. |
| **Dashboard Section & Tool Layout** | No `group` field on `McpToolEntry`. Standard desktop tools remain in `#sec-desktop-security`; all MeshCentral status, one-click agent install/uninstall, Launch button, settings (autosave for session defaults; explicit **Save & Restart MeshCentral** for server-level settings), and `remote_desktop_*` tool toggles live in their own collapsible **Remote Desktop (MeshCentral)** section (`#sec-desktop-meshcentral`), plus a compact Remote Desktop card in Overview. |
| **Network & TLS** | Listens on LAN (`Port: 4430`, `LanOnly: true`, self-signed HTTPS with a UI note about the one-time browser cert warning). Supports optional `externalHost` for LAN IP / Tailscale MagicDNS (not Tailscale Funnel, which only supports 443/8443/10000). Shows a confirmation modal before changing `port` while an agent is enrolled. |
| **Lifecycle & Restarts** | Non-blocking background start on `local-mcp` startup (never blocks `/mcp` or dashboard startup if MeshCentral fails). **Quick Restart** leaves MeshCentral running to preserve active remote sessions; **Full Restart** and graceful `local-mcp stop` revoke all active share links (best-effort, bounded timeout) before stopping so old bearer links never outlive a shutdown or restart. |

---

## Rollout Order

| Phase | Scope | Primary Files |
| --- | --- | --- |
| **Phase 1** | Package hygiene, runtime data layout, idempotent bootstrap & config/settings | `package.json`, `.gitignore`, `scripts/setup-meshcentral.mjs`, `src/shared/config.js`, `src/shared/settings-store.js`, `src/local-folder/secret-guard.js` |
| **Phase 2** | MeshCentral process supervisor, non-blocking startup & restart hooks | `src/local-desktop/meshcentral-manager.js`, `src/local-desktop/service.js`, `src/shared/orchestrator.js` |
| **Phase 3** | Safe `meshctrl.js` wrapper & Desktop remote-desktop MCP tools | `src/local-desktop/meshctrl-client.js`, `src/local-desktop/remote-desktop-tools.js`, `src/local-desktop/service.js` |
| **Phase 4** | Local Desktop dashboard UI (`#sec-desktop-meshcentral` + Overview card) & API routes | `src/local-desktop/dashboard-view.js`, `src/shared/dashboard-server.js`, `src/shared/css/common.scss` |
| **Phase 5** | Unit, security & end-to-end verification | `tests/local-desktop/meshcentral.test.js`, `npm run ci` |

---

## Phase 1: Installation, Isolation & Idempotent Bootstrap

### 1.1 Dependencies, Scripts & `.gitignore`
*   Keep `"meshcentral"` in `dependencies` in `package.json` and move any Windows runtime helpers (`loadavg-windows`, `node-windows`) out of `dependencies` into `optionalDependencies` (or suppress runtime self-installs by isolating `cwd` in `<config.dataDir>/meshcentral/`).
*   Do **not** add a `postinstall` hook (avoids spawning servers during `npm install`, avoids CI slowdowns, and avoids mismatching `LOCAL_MCP_DATA_DIR`).
*   Add `"setup:meshcentral": "node scripts/setup-meshcentral.mjs"` to `package.json` `scripts`.
*   Add `meshcentral-data/` and `meshcentral-files/` to `.gitignore` and remove any stray directories at the repo root.

### 1.2 Bootstrap Module (`scripts/setup-meshcentral.mjs`)
Export an idempotent `ensureMeshCentralBootstrapped(options)` helper (also runnable as a standalone CLI script via `npm run setup:meshcentral`), called automatically by `MeshCentralManager.ensureBootstrapped()` on first start:
1.  **Resolve isolated runtime directory** from `config.dataDir` (`path.join(config.dataDir, 'meshcentral')`, overridable via `LOCAL_MCP_MESHCENTRAL_DIR`):
    *   `<meshcentralDir>/meshcentral-data/`
    *   `<meshcentralDir>/meshcentral-files/`
2.  **Generate or merge `meshcentral-data/config.json`**:
    *   If missing, generate a cryptographically random 64-byte hex `SessionKey` and write hardened defaults:
        ```json
        {
          "settings": {
            "Port": 4430,
            "RedirPort": 0,
            "MpsPort": 0,
            "ExactPorts": true,
            "AllowLoginToken": true,
            "LanOnly": true,
            "SelfUpdate": false,
            "SessionKey": "<random-hex>"
          },
          "domains": {
            "": {
              "title": "Local MCP Remote Desktop",
              "newAccounts": false,
              "allowFraming": false
            }
          }
        }
        ```
    *   On subsequent syncs, **merge** managed fields (`Port`, `LanOnly`, `Cert`/`AliasPort` if configured) into existing `config.json` while preserving `SessionKey` and all other keys.
3.  **Bootstrap offline local admin account** (only when MeshCentral is stopped and no database exists yet):
    *   Generate a one-time random 32-byte password (discarded after creation; all automation uses the login key).
    *   Run offline recovery commands with `shell: false`, `cwd: meshcentralDir`, and explicit `--datapath` / `--filespath`:
        *   `node <meshcentralEntry> --datapath <dataDir> --filespath <filesDir> --createaccount admin --pass <randomPass>` (verify exact password flag against installed MeshCentral v1.3.1 during implementation).
        *   `node <meshcentralEntry> --datapath <dataDir> --filespath <filesDir> --adminaccount admin` to grant site-admin privileges.
4.  **Create login key file** if `mcp-loginkey.txt` is missing:
    *   Run `node <meshcentralEntry> --datapath <dataDir> --filespath <filesDir> --logintokenkey` (`shell: false`, `cwd: meshcentralDir`).
    *   Write the hex key to `<dataDir>/mcp-loginkey.txt` with mode `0600` (owner read/write only).
5.  **Ensure default `"Local MCP"` device group** once MeshCentral is running:
    *   Via `meshctrl.js ListDeviceGroups`, check if `"Local MCP"` exists; if not, run `AddDeviceGroup --name "Local MCP" --desc "Local MCP Remote Desktop" --consent 69` (Desktop notify `1` + Files notify `4` + Desktop Toolbar `64`).

### 1.3 Config, Settings & Secret Guard
*   **Update `src/shared/config.js`:** Resolve `meshcentralDir` from `LOCAL_MCP_MESHCENTRAL_DIR || path.join(dataDir, 'meshcentral')` so all CLI flags and `LOCAL_MCP_DATA_DIR` overrides apply consistently.
*   **Update `src/shared/settings-store.js`:**
    *   Add a `MeshCentralSettings` `@typedef` and `DEFAULT_MESHCENTRAL_SETTINGS` under `services.desktop.meshcentral`:
        ```js
        meshcentral: {
          enabled: true,
          port: 4430,
          lanOnly: true,
          externalHost: '',          // Optional LAN IP / Tailscale MagicDNS hostname (not Funnel)
          defaultNodeId: '',         // Pinned to this host's enrolled agent (auto-matched by local hostname only)
          defaultDurationMinutes: 60,
          interactiveControl: true,  // false adds --viewonly
          allowFileSharing: true,    // true -> desktop,files; false -> desktop (shell always disabled)
          consentMode: 'notify',     // 'notify' | 'prompt' ('none' disallowed)
          loginUser: 'admin',
        }
        ```
    *   Add a dedicated `mergeMeshCentralSettings(patch, base)` helper (mirroring `mergeTaskAgentSettings`) and call it in both initial load/normalization and `update()` (around `services.desktop` merge in `src/shared/settings-store.js`) so partial patches never clobber defaults, and validate all fields (`port` 1024–65535, `defaultDurationMinutes` 5–480, `consentMode` in `['notify', 'prompt']`).
*   **Update `src/local-folder/secret-guard.js`:** Block `mcp-loginkey.txt` and paths containing `meshcentral-data/` or `meshcentral-files/` from accidental exposure via Local Folder tools.

---

## Phase 2: Process Supervisor & Lifecycle Integration

### 2.1 New Module: `src/local-desktop/meshcentral-manager.js`
A dedicated lifecycle manager (following the serialized lifecycle pattern in `src/local-browser/playwright-manager.js`):
*   **State machine:** `'stopped' | 'starting' | 'running' | 'restarting' | 'crashed'`.
*   **Process supervision (avoiding double-supervision):** Verify during implementation whether MeshCentral v1.3.1's launcher spawns a child worker (`--launch` / direct `meshcentral.js` entrypoint). Kill the entire process tree via `tree-kill` on `stop()` and avoid conflicting auto-restart loops between MeshCentral's internal launcher and `MeshCentralManager`.
*   **`start()`:**
    1.  Run `ensureBootstrapped()` to guarantee `config.json`, admin account, and `mcp-loginkey.txt` exist.
    2.  Merge managed `services.desktop.meshcentral` fields into `meshcentral-data/config.json` (preserving `SessionKey`).
    3.  Spawn `process.execPath` (`node`) with `[meshcentralEntry, '--datapath', dataDir, '--filespath', filesDir]` (`shell: false`, `windowsHide: true`, `cwd: meshcentralDir`).
    4.  Pipe stdout/stderr into the Local MCP log callback (redacting login keys, share URLs, and token strings).
    5.  Wait until the HTTPS port accepts connections or `meshctrl.js ServerInfo` succeeds (with bounded startup timeout), then ensure the `"Local MCP"` device group exists.
*   **`stop()`:**
    1.  Best-effort revoke all active share links on this host's node (bounded timeout, e.g. `3_000` ms) so old bearer links cannot remain valid in NeDB across a shutdown or Full Restart.
    2.  Terminate the process tree cleanly via `tree-kill` (already in `package.json`).
    3.  Wait for full process exit and port release (required because `"ExactPorts": true` causes MeshCentral to abort if the port is still held).
*   **`restart()`:** Serialized `stop()` -> `start()` queue so overlapping restart calls never race.
*   **Crash protection:** Bounded exponential-backoff auto-restart on unexpected exits, halting after repeated crashes within 5 minutes and surfacing `lastError` / status in `/desktop`.

### 2.2 Wiring into `LocalDesktopService` & `Orchestrator`
*   **Update `src/local-desktop/service.js`:**
    *   Accept `meshcentralManager` in constructor options and expose status (`state`, `port`, `lanOnly`, `lastError`, `localNodeId`, `agentEnrolled`) in `getStatus().details.meshcentral`.
    *   **Non-blocking `start()`:** Override `async start()` to mark the desktop service running and kick off `this._meshcentral.start()` in the background (catching and logging errors into `meshcentralManager.lastError`) when `services.desktop.meshcentral.enabled` is true. A MeshCentral failure or slow startup must **never** abort `local-mcp` startup or delay `/mcp` and the dashboard.
    *   **`stop()`:** Override `async stop()` to `await this._meshcentral.stop()` before completing shutdown.
    *   **`quickRestart()`:** Preserve the `service-plugin.js` contract ("without killing child processes when possible"): reload config/tools via `await super.quickRestart()` and **leave MeshCentral running** so active remote desktop sessions are not dropped during Desktop Quick Restart or Global Quick Restart.
    *   **`fullRestart()`:** Because `McpServiceBase.fullRestart()` already calls `await this.stop(); await this.start();`, do **not** call `this._meshcentral.restart()` on top of `super.fullRestart()` (which would double-restart MeshCentral). Rely on `stop()` + `start()` (or an explicit awaited `stop()` then background `start()`) so MeshCentral restarts cleanly **once** during Desktop Full Restart and Global Full Restart.
*   **Update `src/shared/orchestrator.js`:**
    *   Instantiate `MeshCentralManager` with `config.meshcentralDir` and pass it into `LocalDesktopService`.
    *   Sync `services.desktop.meshcentral` updates in the settings-reload path (`_applySettings`), restarting MeshCentral only when server-level settings (`enabled`, `port`, `lanOnly`, `externalHost`) change.

---

## Phase 3: `meshctrl.js` Wrapper & Desktop MCP Tools

### 3.1 New Module: `src/local-desktop/meshctrl-client.js`
*   Executes `node_modules/meshcentral/meshctrl.js` via `execFile(process.execPath, [meshctrlPath, action, ...args], { shell: false, timeout: 15_000, windowsHide: true, cwd: meshcentralDir })`.
*   Always authenticates with:
    *   `--url wss://127.0.0.1:<port>`
    *   `--loginuser <loginUser>`
    *   `--loginkeyfile <mcp-loginkey.txt>`
*   **Verified CLI flags (MeshCentral v1.3.1):**
    *   `DeviceSharing`: `--id <nodeId>`, `--add <guestName>`, `--remove <shareId>`, `--type <desktop|desktop,files>`, `--viewonly`, `--consent <notify|prompt>`, `--duration <minutes>`. (Note: `DeviceSharing` does not document `--json`; parse its structured text output defensively and verify during implementation.)
    *   `DeviceToast`: `--id <nodeId>`, `--msg <message>`, `--title <title>`.
    *   `AddDeviceGroup`: `--name "Local MCP"`, `--desc "..."`, `--consent 69`.
    *   `AgentDownload`: Downloads the OS-specific MeshAgent binary into `<meshcentralDir>/installers/` for the one-click install/uninstall flow.
*   **Host-pinned node resolution:** Resolve the target node ID strictly to this host's **online** (`conn > 0`) MeshAgent matching `os.hostname()` (case-insensitive). If `defaultNodeId` is set, verify it belongs to this host; if it points to a stale offline duplicate left over from an agent reinstall while a newer online local agent exists, prefer the online local node. Never silently fall back to an arbitrary other machine's node ID.
*   **Request-aware LAN URL rewriting:** Rewrite generated share URLs using:
    *   `externalHost` if explicitly configured;
    *   for the Dashboard Launch button: the dashboard HTTP `Host` hostname (so `127.0.0.1` stays `127.0.0.1` locally and a LAN client hitting `http://192.168.x.y:8933` gets `https://192.168.x.y:<port>/...`);
    *   for MCP `remote_desktop_share_create`: `externalHost || firstLanIpv4 || '127.0.0.1'`.
*   **Secret redaction:** Redact `--loginkeyfile` paths, hex keys, and share URLs/tokens from all error messages, logs, and audit summaries.

### 3.2 New Module: `src/local-desktop/remote-desktop-tools.js`
Register six tools on `LocalDesktopService` using standard `McpToolEntry` fields (`category: 'read' | 'write'` — no new `group` property on `McpToolEntry`):

| Tool Name | Category | Underlying `meshctrl.js` Action | Description & Policy |
| --- | --- | --- | --- |
| `remote_desktop_status` | `read` | `ServerInfo` + `ListDevices --json` | Returns MeshCentral process state, port, LAN URL, whether this host's agent is enrolled/online, and active share count. |
| `remote_desktop_devices` | `read` | `ListDevices --json` | Lists enrolled MeshAgent nodes (node ID, hostname, OS, online status, whether it matches local host). |
| `remote_desktop_share_create` | `write` | `DeviceSharing --id <nodeId> --add <name> --type <desktop\|desktop,files> --duration <mins> --consent <notify\|prompt>` | Creates an auto-login browser link for this host. Defaults: `duration=60`, `interactive=true`, `fileSharing=true` (`desktop,files`), `consent='notify'`. **`terminal`, `http`, `https`, and `consent='none'` are rejected at schema level.** Blocked in Read-Only mode. **Requires `ctx.requestApproval` (ApprovalQueue) when called via MCP.** Share URL is redacted from audit logs. |
| `remote_desktop_share_list` | `read` | `DeviceSharing --id <nodeId>` | Lists active remote desktop shares for this host (**metadata only**: `shareId`, `name`, `expiresAt`, `type`, `consent` — bearer URLs/tokens are stripped so Read-Only mode and audit logs never leak access). |
| `remote_desktop_share_revoke` | `write` (`readOnlyAllowed: true`) | `DeviceSharing --id <nodeId> --remove <shareId>` | Immediately revokes an active sharing link. **Always allowed even when Read-Only Mode is ON** via a lightweight `readOnlyAllowed?: boolean` flag on `McpToolEntry` (checked in `McpServiceBase._isToolVisible()`, `callTool()`, and `renderToolTogglesHtml()`) so active sessions can be terminated in an emergency. |
| `remote_desktop_toast` | `write` | `DeviceToast --id <nodeId> --msg <msg> --title <title>` | Sends a desktop toast notification to this host. Blocked in Read-Only mode. |

*   **Read-Only enforcement:** `remote_desktop_share_create` and `remote_desktop_toast` check `getDesktopSecurity().readOnly` (combining Desktop Read-Only and Global Read-Only) and throw a policy error if enabled, in addition to being hidden from `tools/list` by `McpServiceBase`. `remote_desktop_share_revoke` remains callable while Read-Only is ON.
*   **Audit redaction:** Ensure tool result/args logging for `remote_desktop_share_create` masks the returned share URL/token in `audit` entries.
*   **Telemetry:** Track `remoteSessionsCreated` and `remoteToastsSent` in `LocalDesktopService._telemetry`.

---

## Phase 4: Local Desktop Dashboard UI & API Routes

### 4.1 Dashboard API Endpoints (`src/shared/dashboard-server.js`)
Extend the `/api/desktop/*` handlers (behind existing loopback/LAN IP, `Host`, `Origin`, and `Content-Type` protections):
*   `POST /api/desktop/remote/launch`:
    *   Rejects with `403` if Desktop Read-Only or Global Read-Only is ON.
    *   Rejects with `503` if MeshCentral is disabled, not running, or this host's MeshAgent is not enrolled/online.
    *   Skips `ApprovalQueue` (direct human action on the dashboard) and creates a share link using saved defaults (`60` min, `desktop,files`, interactive, `notify`) for this host's pinned node.
    *   Returns `{ ok: true, url, shareId, expiresAt, nodeId }` and logs a **redacted** audit entry (no bearer URL/token).
*   `GET /api/desktop/remote/devices`: Returns enrolled devices from `ListDevices --json` (highlighting this host's online local agent) to populate the status/enrollment UI and Target Device display.
*   `POST /api/desktop/remote/install-agent`:
    *   **Loopback-only** (rejects non-loopback LAN clients with `403` and returns `{ ok: false, reason: 'loopback_required', manualCommand }` so the UI opens the pre-installation modal with manual steps).
    *   Checks prerequisites (MeshCentral running, `"Local MCP"` device group present); if missing, returns structured prerequisite details for the modal.
    *   Downloads the OS-specific MeshAgent binary via `meshctrl.js AgentDownload` into `<meshcentralDir>/installers/` and invokes elevated install (on Windows: `powershell.exe -NoProfile -Command "Start-Process -FilePath '<exe>' -ArgumentList '-fullinstall' -Verb RunAs -Wait"` with `shell: false`), then polls `ListDevices` briefly until the local agent connects.
*   `POST /api/desktop/remote/uninstall-agent`:
    *   **Loopback-only** (same modal fallback if clicked from LAN).
    *   Runs elevated `-fulluninstall` on the installed MeshAgent binary and verifies service removal.
*   `POST /api/desktop/remote/revoke-all`: Revokes all active share links on this host's node. **Allowed even in Read-Only mode** (emergency kill switch).
*   `POST /api/desktop/remote/restart`: Restarts only the MeshCentral child process.
*   `POST /api/desktop/settings`: Extend the existing autosave handler to accept nested `meshcentral` updates, validate via `mergeMeshCentralSettings`, persist to `SettingsStore`, merge into `meshcentral-data/config.json`, and trigger a MeshCentral restart only when explicitly requested (`restartMeshCentral: true`) or when server-level settings (`enabled`, `port`, `lanOnly`, `externalHost`) change.

### 4.2 Local Desktop Dashboard View (`src/local-desktop/dashboard-view.js` & `src/shared/css/common.scss`)
No `group` field on `McpToolEntry` (only `readOnlyAllowed?: boolean` for the revoke kill switch):
1.  **Setup Guide (`#sec-setup`):**
    *   Add a Setup Guide step for **Install Local MeshAgent** with an automated one-click **Install MeshAgent** button (auto-marks `done` once this host's local agent is online). If prerequisites are missing or the dashboard is opened from a remote LAN browser, clicking it opens a modal prompt with pre-installation steps / copyable manual command.
2.  **Overview — Compact Remote Desktop Card:**
    *   Add a compact **Remote Desktop** `.overview-card` displaying MeshCentral state (`RUNNING` / `STARTING` / `STOPPED` / `CRASHED`), port, and local agent status (`Enrolled` / `Agent Not Enrolled`).
    *   Include a quick **Launch Remote Desktop** button (`data-action="launch-remote-desktop"`):
        *   **Popup-safe launch flow:** On click, synchronously open a blank tab (`const win = window.open('about:blank', '_blank')`) before `await fetch('/api/desktop/remote/launch')`, then set `win.location.href = data.url` (or close `win` and show an inline error toast if the request fails) so browsers never block the popup.
        *   **Read-Only / Not Ready:** Rendered with `disabled` and clear tooltip when `effectiveRo` is true, MeshCentral is not running, or the local agent is not enrolled.
3.  **Security Settings (`#sec-desktop-security`):**
    *   Filter `registeredTools` passed to `renderToolTogglesHtml(...)` to exclude `remote_desktop_*` tools so standard desktop tools stay clean and there is no duplication.
4.  **Dedicated Collapsible Section — Remote Desktop (MeshCentral) (`#sec-desktop-meshcentral`):**
    *   **Status & One-Click Agent Install/Uninstall:** Shows MeshCentral status, self-signed HTTPS note (one-time browser certificate warning on LAN), and a one-click **Install MeshAgent** button (or **Uninstall MeshAgent** when already enrolled). Clicking Install when prerequisites are missing or from LAN opens a modal prompt explaining the required pre-installation steps (e.g., open dashboard on loopback or run the elevated PowerShell command).
    *   **Action Bar:** **Launch Remote Desktop** (disabled in Read-Only mode), **Revoke All Active Sessions** (always enabled as a kill switch, even in Read-Only mode), and **Restart MeshCentral**.
    *   **Settings Form (clean autosave vs explicit-save split):**
        *   **Auto-saved Session Defaults** (`data-autosave-key`, take effect immediately without restarting MeshCentral):
            *   **Default Session Duration (minutes)** input (default `60`).
            *   **Interactive Control** toggle (default `ON`).
            *   **Enable File Sharing** toggle (default `ON`; note explaining shell/terminal is always disabled for guest shares).
            *   **Consent Mode** dropdown (`notify` [default], `prompt`).
            *   **Target Device** selector (pinned to this host's enrolled agent; populated via `GET /api/desktop/remote/devices`, listening to `lmcp:view-refreshed`).
        *   **Explicit-Save Server Settings** (applied only when clicking **Save & Restart MeshCentral**, never auto-saved mid-edit):
            *   **Enable MeshCentral Service** toggle (starts in background on Local MCP startup).
            *   **HTTPS Port** input (default `4430`) — triggers a confirmation modal if changed while a MeshAgent is enrolled (noting the agent must be reinstalled).
            *   **LAN-Only Mode** toggle (default `ON`) and **External / LAN Host Override** input (LAN IP or Tailscale MagicDNS; note that Tailscale Funnel does not proxy port `4430`).
            *   **Save & Restart MeshCentral** button.
    *   **Remote Desktop Per-Tool Access:** Calls `renderToolTogglesHtml(...)` directly on the `remote_desktop_*` tool subset (passing `effectiveRo`; `remote_desktop_share_revoke` stays unblocked via `readOnlyAllowed: true`).
    *   Add `'sec-desktop-meshcentral'` to `refreshSectionIds` in `renderServiceClientScript()`.
    *   Add any needed styling (including the pre-installation / port-change modal) only in `src/shared/css/common.scss` and rebuild `src/shared/css/dist/common.css` with `npm run build`.

---

## Phase 5: Verification & Testing Plan

Add `tests/local-desktop/meshcentral.test.js` (mocking `meshctrl.js` and child process lifecycle so `npm test` runs offline and fast) plus manual end-to-end checks:

1.  **Bootstrap & Isolation:** Verify `ensureMeshCentralBootstrapped()` creates `<dataDir>/meshcentral/meshcentral-data/config.json` (`ExactPorts: true`, `AllowLoginToken: true`, `newAccounts: false`, `SelfUpdate: false`) and `mcp-loginkey.txt` with mode `0600`, preserves `SessionKey` on config merge, is idempotent on repeated runs, and never writes to the repo root.
2.  **Lifecycle, Revoke-on-Stop & Restarts:**
    *   Verify MeshCentral starts in the background on `LocalDesktopService.start()` and a MeshCentral startup failure does **not** fail `LocalDesktopService.start()` or `Orchestrator.start()`.
    *   Verify `stop()` best-effort revokes active share links (with bounded timeout) and terminates the process tree cleanly.
    *   Verify **Quick Restart** (Desktop and Global) leaves MeshCentral running (preserving active sessions).
    *   Verify **Full Restart** (Desktop and Global) revokes active shares and restarts MeshCentral **exactly once** (no double-restart).
3.  **One-Click Agent Install / Uninstall & Loopback Enforcement:**
    *   Verify `POST /api/desktop/remote/install-agent` and `POST /api/desktop/remote/uninstall-agent` reject non-loopback LAN clients with `403` and return modal prerequisite/manual-command payloads.
    *   Verify loopback install invokes `AgentDownload` + elevated install (`shell: false`) and returns missing-prerequisite modal info when MeshCentral is stopped.
4.  **Host Pinning, Session Policy, Consent, Approval & OpenAPI:**
    *   Verify `remote_desktop_share_create` resolves only to this host's online agent (prefers online local node over stale offline duplicate; rejects when only a foreign host is online), defaults to `60` minutes, `desktop,files`, interactive control, and `--consent notify`, rejects `terminal`/`http`/`https` and `consent='none'`, and invokes `requestApproval` when called via MCP or OpenAPI.
    *   Verify Launch URL rewriting uses `externalHost` -> request host (loopback vs LAN IP) for dashboard Launch, and `externalHost || firstLanIpv4 || '127.0.0.1'` for MCP calls.
    *   Verify share URLs/tokens are redacted from `remote_desktop_share_list`, audit logs, and error messages.
5.  **Read-Only Guardrails & Kill Switch:**
    *   Verify enabling Desktop Read-Only or Global Read-Only disables **Launch Remote Desktop** in `/desktop`, returns `403` from `POST /api/desktop/remote/launch`, and blocks `remote_desktop_share_create` and `remote_desktop_toast`.
    *   Verify `remote_desktop_share_revoke` (`readOnlyAllowed: true`) and `POST /api/desktop/remote/revoke-all` remain **allowed** even when Read-Only Mode is ON.
6.  **Dashboard UI & Separate Section:**
    *   Verify `/desktop` renders the Setup Guide Install MeshAgent step, the compact Remote Desktop Overview card, excludes `remote_desktop_*` from `#sec-desktop-security`, and renders `#sec-desktop-meshcentral` with status, Install/Uninstall MeshAgent controls, split autosave/explicit-save settings, and its own Per-Tool Access toggles.
    *   Verify `mergeMeshCentralSettings` preserves defaults on partial updates.
7.  **CI Gate:** Run `npm run build`, `npm run format`, and `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, and `test`) and confirm zero errors.
