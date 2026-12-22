# Unified Per-Service & Shared Self-Repair Implementation Plan

## Goal Description

When a service or sidecar fails—such as Local Desktop's Remote Plugin hitting `Port 127.0.0.1:4430 is already in use by another process.`—existing controls like **Install Agent** or **Restart** cannot resolve underlying conflicts, and the shared **Run Self-Repair** only performs shallow restarts on 5 of the 7 services without inspecting sidecars, ports, mounts, connections, or showing a structured diagnostic report.

This plan introduces a **unified, deep Self-Repair architecture** across all 7 services (`browser`, `folder`, `terminal`, `desktop`, `download`, `connector`, `db`) plus the Shared Dashboard:

1. **Per-service Self-Repair** (`POST /api/services/:serviceId/self-repair`) with deep, service-specific diagnostics and auto-repairs, exposed as a **Self-Repair** button on every service's Overview **Service Status** card (and a direct **Self-Repair** button in Local Desktop's **Remote Plugin** card & action bar).
2. **Shared "Run Self-Repair"** (`POST /api/self-repair`) upgraded to invoke **every enabled service's self-repair** (including automatic OS elevation/UAC when Desktop's MeshAgent requires it), plus public tunnel renewal and core health checks, returning a unified grouped report.
3. **One shared UI workflow** (`window.lmcpRunSelfRepair` in `src/shared/dashboard-shell.js`) that runs one-click repair and displays a structured results modal with follow-up actions (e.g., **Switch Port** / **Force-Kill PID** for unrelated port conflicts, or **Copy Manual Command** if UAC is cancelled).

---

## Architecture & Workflow

```mermaid
flowchart TD
    S["Shared 'Run Self-Repair' (/, Global Banner)"] --> API_ALL["POST /api/self-repair"]
    SVC["Per-Service 'Self-Repair' (Overview Card / Remote Plugin)"] --> API_ONE["POST /api/services/:serviceId/self-repair"]

    API_ALL --> ORCH["Orchestrator.runSelfRepair()"]
    API_ONE --> ORCH_ONE["Orchestrator.runServiceSelfRepair(serviceId, opts)"]

    ORCH --> ORCH_ONE
    ORCH --> TUNNEL["Public Tunnel Renewal (Tailscale / Cloudflare)"]
    ORCH --> CORE["Core Checks (Proxy / Gateway / LLM Router)"]

    ORCH_ONE --> R_BROWSER["browser: Playwright port 8931 + CDP + service"]
    ORCH_ONE --> R_DESKTOP["desktop: MeshCentral doctor (port 4430, config/key, TLS, sidecar, group, elevated MeshAgent)"]
    ORCH_ONE --> R_DOWNLOAD["download: MDM sidecar + download dir + service"]
    ORCH_ONE --> R_FOLDER["folder: Mounts + @parcel/watcher + service"]
    ORCH_ONE --> R_TERMINAL["terminal: node-pty + stale sessions + service"]
    ORCH_ONE --> R_CONNECTOR["connector: Connection store + OAuth/endpoint checks + service"]
    ORCH_ONE --> R_DB["db: Connection health pings + pool reconnect + service"]

    R_BROWSER & R_DESKTOP & R_DOWNLOAD & R_FOLDER & R_TERMINAL & R_CONNECTOR & R_DB & TUNNEL & CORE --> MODAL["Shared Self-Repair Results Modal (window.lmcpRunSelfRepair)"]
    MODAL -- "Unrelated port conflict" --> FOLLOWUP["Follow-up: Switch Port or Force-Kill PID & Restart"]
    MODAL -- "Manual command needed" --> COPY["Copy Manual Command"]
```

---

## Proposed Changes

### 1. Shared Self-Repair Primitives & Port Conflict Inspector

#### [MODIFY] `src/shared/self-repair.js`

Extend `src/shared/self-repair.js` with shared diagnostic/repair types and reusable port-conflict helpers (used by both **Local Browser** port `8931` and **Local Desktop** port `4430`):

- **Shared JSDoc types**:
  - `SelfRepairCheckStatus`: `'ok' | 'fixed' | 'warn' | 'action_required' | 'failed'`
  - `SelfRepairCheck`: `{ id: string, label: string, status: SelfRepairCheckStatus, detail: string, actionTaken?: string }`
  - `PortConflictInfo`: `{ serviceId: string, port: number, listeners: Array<{ pid: number, name: string, commandLine: string, isOrphanedSidecar: boolean }>, suggestedPort: number | null }`
  - `ServiceSelfRepairResult`: `{ serviceId: string, label: string, ok: boolean, statusCode?: number, summary: string, checks: SelfRepairCheck[], fixedCount: number, remainingCount: number, portConflict?: PortConflictInfo, manualCommand?: string, steps?: string[] }`
- **`inspectPortListeners(port, { matchOrphanFn, excludePids, exec, platform })`**:
  - Uses `findListeningPids(port)` from `src/shared/force-stop.js`.
  - Queries live process name & command line (`Get-CimInstance Win32_Process` with `tasklist` fallback on Windows; `ps -p <pid> -o comm=,args=` on POSIX; `shell: false, windowsHide: true`).
  - Classifies each foreign listener via `matchOrphanFn({ name, commandLine })`.
- **`findNextAvailablePort(startPort, { isPortOpenFn, maxOffset = 20 })`**:
  - Scans `startPort + 1 .. startPort + maxOffset` (bounded `1024..65535`) to suggest a clean free port for unrelated port conflicts.
- **`resolvePortConflict(opts)`**:
  - Shared logic for both Playwright (`8931`) and MeshCentral (`4430`):
    - If `switchPort: true` → picks `findNextAvailablePort(port)`, calls `onSwitchPort(nextPort)`, records `fixed`.
    - Else if all foreign listeners are orphaned sidecar processes → kills them via `killProcessTree`, waits for port release, records `fixed`.
    - Else (unrelated process): if `forceKillPortConflict: true` → calls `forceKillPort(port)` and waits for release (`fixed`); otherwise **does NOT auto-kill** and returns `action_required` with `portConflict` (`pid`, `name`, `commandLine`, `suggestedPort`).

---

### 2. Deep Remote Desktop Doctor (Local Desktop)

#### [NEW] `src/local-desktop/remote-desktop-doctor.js`

Dedicated `// @ts-check` module with injectable dependencies for unit testing:

- **`diagnoseAndFixRemoteDesktop(opts)`**:
  - Enforces `opts.isLoopback` (`403 loopback_required`).
  - Runs ordered checks & repairs:
    1. **`package`**: Verifies `meshcentral` package exists (`not_installed` → `failed` with `npm install` guidance).
    2. **`enabled`**: If `meshcentral.enabled === false` → `warn` (does not force-enable).
    3. **`config_and_key`**: Validates `config.json` JSON object, `mcp-loginkey.txt` hex format (`/^[0-9a-f]{160,}$/i`), and POSIX `0600` permissions; auto-repairs via `chmod` / `ensureBootstrapped()` + `syncMeshCentralConfigFile()`.
    4. **`tls_cert`**: Inspects web cert via `inspectMeshCentralWebCert(paths)`; auto-renews Tailscale cert if expiring (`<= 14d`) or missing for a `*.ts.net` `externalHost`.
    5. **`port_conflict`**: Uses shared `resolvePortConflict(...)` with orphan matcher `node` + `meshcentral`. Handles `switchPort` and `forceKillPortConflict` follow-ups.
    6. **`sidecar_process`**: If not `running` (or config/cert/port changed), runs `await manager.restart()` and verifies `state === 'running'`.
    7. **`default_group` & `remote_agent`**:
       - Ensures default device group exists.
       - Probes live local node via `client.listDevices()`.
       - If offline/missing: checks if the local OS service (`Mesh Agent` on Windows / `meshagent` on POSIX) is installed & stopped and attempts elevated start; if still offline or missing, automatically calls `installLocalMeshAgent(...)` (triggering UAC/elevation) and polls until online. Surfaces `manualCommand` + `steps` if UAC is cancelled or fails.
  - Redacts all secrets/login-key paths with `redactMeshCentralLog`.

---

### 3. Per-Service Self-Repair Registry & Runners

#### [NEW] `src/shared/service-self-repair.js`

Centralizes the per-service self-repair dispatch (`runServiceSelfRepair(serviceId, ctx, opts)`) for all 7 services so `Orchestrator` stays clean and each service's repair logic is independently unit-testable:

| Service | Deep Diagnostic & Auto-Repair Checks |
| :--- | :--- |
| **`browser`** | 1. Port conflict check on `playwrightPort` (`8931`) using `resolvePortConflict` (orphan matcher: `node` + `playwright`/`@playwright/mcp`; supports `switchPort` / `forceKillPortConflict`).<br>2. In `cdp` mode: probes CDP `/json/version` endpoint and reports Chrome 136+ launch hint if unreachable.<br>3. Restarts `playwright` sidecar and `browserService` if not running. |
| **`desktop`** | 1. Ensures `desktopService` is running.<br>2. Delegates to `diagnoseAndFixRemoteDesktop(...)` (full MeshCentral + MeshAgent doctor). |
| **`download`** | 1. Verifies default download directory exists and is writable (creates if missing).<br>2. Checks MDM sidecar binary/state; stops stale process and restarts `mdmManager` if unhealthy/stopped (when installed).<br>3. Ensures `downloadService` is running. |
| **`folder`** | 1. Verifies each configured mount path exists and is readable; reports missing/inaccessible mounts.<br>2. Checks `@parcel/watcher` live mount watcher health and restarts stopped/errored watchers.<br>3. Ensures `folderService` is running. |
| **`terminal`** | 1. Checks `node-pty` / shell availability.<br>2. Cleans up stale/exited zombie terminal sessions if any.<br>3. Ensures `terminalService` is running. |
| **`connector`** | 1. Re-validates configured connections and OAuth token health (flags expired/revoked tokens or misconfigured base URLs).<br>2. Ensures `connectorService` is running. |
| **`db`** | 1. Pings each enabled database connection via `dbService.testConnection(id)` (SQLite file access, PostgreSQL/MySQL ping); resets stale pools on failure and re-tests once.<br>2. Ensures `dbService` is running. |

---

### 4. Orchestrator, Dashboard Server & API Catalog

#### [MODIFY] `src/shared/orchestrator.js`

- Add **`runServiceSelfRepair(serviceId, { isLoopback, clientIp, forceKillPortConflict, switchPort })`**:
  - Validates `serviceId` (`browser | folder | terminal | desktop | download | connector | db`).
  - Guards Desktop/Download sidecar mutations with existing mutex (`_desktopOpPromise` / `_mdmInstallPromise`) returning `409` on concurrent ops.
  - Invokes `runServiceSelfRepair(...)` from `src/shared/service-self-repair.js`.
  - Records an audit log entry (`dashboard/service_self_repair`, `toolName: 'service_self_repair'`).
  - Updates `this._startupDiagnostics` for that service and broadcasts state.
- Upgrade **`runSelfRepair({ isLoopback, clientIp, forceKillPortConflict, switchPort } = {})`**:
  - Iterates over **all 7 enabled services** and calls `this.runServiceSelfRepair(id, ...)` for each (including Desktop's full Remote Plugin + elevated MeshAgent check).
  - Runs public tunnel renewal (`restoreTunnelWithRenewal`) for enabled Tailscale/Cloudflare tunnels.
  - Runs lightweight core checks (Auth Proxy / Gateway listening state + Task Agent LLM router probe).
  - Returns backwards-compatible `{ ok, repaired, degraded, diagnostics }` **plus** rich `{ services: ServiceSelfRepairResult[], checks: SelfRepairCheck[], portConflicts: PortConflictInfo[], fixedCount, remainingCount, summary }`.
  - Records an audit log entry (`dashboard/self_repair`).

#### [MODIFY] `src/shared/dashboard-server.js`

- Add `POST /api/services/:serviceId/self-repair`:
  - Validates `:serviceId` against the 7 known services (`400` if unknown).
  - Enforces loopback (`isSameMachineRequest(req)`) for mutating repairs (`403` otherwise).
  - Parses optional `{ forceKillPortConflict?: boolean, switchPort?: boolean }`.
  - Broadcasts state (`broadcastState`) and service-specific SSE refresh events.
- Update `POST /api/self-repair`:
  - Passes `{ isLoopback: isSameMachineRequest(req), clientIp, forceKillPortConflict, switchPort }` into `this._controller.runSelfRepair(...)`.
  - Broadcasts updated state and returns the enriched response.

#### [MODIFY] `src/shared/api-docs-catalog.js`

- Register `service-self-repair-post` (`POST /api/services/{serviceId}/self-repair`) and update `self-repair-post` (`POST /api/self-repair`) examples/descriptions to maintain CI API route-parity.

---

### 5. Dashboard UI (Shared Modal + All 7 Service Overview Cards)

#### [MODIFY] `src/shared/dashboard-shell.js`

- Add shared **`window.lmcpRunSelfRepair({ serviceId, endpoint, title, triggerBtn, onComplete })`**:
  - Disables trigger button(s), shows `Repairing…`, and POSTs to `/api/services/:serviceId/self-repair` or `/api/self-repair`.
  - Formats per-service / per-check status lines (`[OK]`, `[FIXED]`, `[WARN]`, `[ACTION REQUIRED]`, `[FAILED]`) into a clear results modal via `window.lmcpConfirm(...)`.
  - Handles **port conflict follow-ups** (`portConflict` or `portConflicts[0]`):
    - Offers **Switch to Port `<suggestedPort>`** (re-POSTs `{ switchPort: true }`).
    - If declined, offers a danger-styled confirmation **Force-Kill PID `<pid>` (`<name>`) & Restart** (re-POSTs `{ forceKillPortConflict: true }`).
  - Handles **manual command fallback** (`manualCommand` / `steps`): offers **Copy Command** via `window.lmcpCopyWithToast`.
  - Wire the global diagnostics banner's `Run Self-Repair` button (`data-global-diagnostics="repair"`) to `window.lmcpRunSelfRepair`.

#### [MODIFY] `src/shared/service-dashboard-helpers.js`

- In `renderServiceClientScript(...)`, handle `action === 'self-repair-service'` (reading `data-service`) by calling `window.lmcpRunSelfRepair(...)`, then refreshing view + service-specific widgets/logs.

#### [MODIFY] `src/shared/shared-dashboard-view.js`

- Wire the Shared Dashboard **Run Self-Repair** button (`action === 'run-self-repair'`) to `window.lmcpRunSelfRepair({ endpoint: '/api/self-repair', title: 'System Self-Repair', ... })` so it uses the exact same structured modal and follow-up flow.

#### [MODIFY] Service Dashboard Views (All 7 Services)

Add a consistent **Self-Repair** button (`data-action="self-repair-service" data-service="<id>"`, highlighted with `.btn.warn` when unhealthy/errored) to every service's Overview **Service Status** card:

- `src/shared/dashboard-ui.js` (`browser` Overview Service Status card)
- `src/local-desktop/dashboard-view.js` (`desktop` Overview Service Status card + Overview **Remote Plugin** card + **Remote Plugin** section action bar)
- `src/local-folder/dashboard-view.js` (`folder` Overview Service Status card)
- `src/local-terminal/dashboard-view.js` (`terminal` Overview Service Status card)
- `src/local-download/dashboard-view.js` (`download` Overview Service Status card)
- `src/local-connector/dashboard-view.js` (`connector` Overview Service Status card)
- `src/local-db/dashboard-view.js` (`db` Overview section controls)

---

## Verification Plan

### Automated Tests

1. **New unit tests**:
   - `tests/local-desktop/remote-desktop-doctor.test.js` — loopback check, orphaned port `4430` auto-kill, unrelated port `4430` conflict → `switchPort` & `forceKillPortConflict`, config/loginKey/0600 repair, Tailscale cert renewal, elevated MeshAgent service start/install + UAC failure fallback, `not_installed` & `disabled` states.
   - `tests/shared/service-self-repair.test.js` — all 7 service runners (`browser` port `8931` conflict & CDP probe, `folder` mounts & watcher, `terminal` node-pty & stale sessions, `download` MDM sidecar & dir, `connector` connection validation, `db` ping & pool reset, `desktop` delegation) + shared `runSelfRepair()` aggregation across all 7 services + tunnel + core checks.
2. **UI & Route Parity tests**:
   - Update `tests/shared/dashboard-ui.test.js` to verify `data-action="self-repair-service"` renders across all 7 service Overview cards (and `.warn` highlight on Desktop Remote Plugin error), `POST /api/services/:serviceId/self-repair` route handling, and `api-docs-catalog.js` parity.
   - Ensure existing `tests/shared/self-repair.test.js` and `tests/shared/orchestrator.test.js` pass without regressions.
3. **Full CI gate**:
   ```powershell
   npm run format; npm run ci
   ```
   Confirm `build:check`, `check:invariants`, `lint`, `format:check`, `typecheck`, and `test:coverage:ci` (90% lines / 80% branches / 80% functions) all exit `0`.

### Manual Verification

1. Restart `local-mcp` and visit `/` and each service dashboard (`/browser`, `/folder`, `/terminal`, `/desktop`, `/download`, `/connector`, `/db`).
2. Confirm **Self-Repair** appears in every Overview **Service Status** card and in Desktop's **Remote Plugin** card/section.
3. Reproduce a port `4430` conflict on Local Desktop:
   - Click **Self-Repair** on `/desktop` → verify orphaned MeshCentral process is cleaned up automatically, or unrelated process triggers the **Switch Port / Force-Kill** modal.
4. Click **Run Self-Repair** on `/` → verify all enabled services + tunnel are checked/repaired and displayed in the grouped results modal.
