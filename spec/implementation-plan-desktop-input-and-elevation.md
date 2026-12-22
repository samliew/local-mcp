# Implementation Plan: Native Desktop Input & Shared Elevated Helper

## 1. Goals & Scope

- **Native GUI mouse & keyboard control** in `Local Desktop` (`/desktop/mcp`) powered by **`koffi`** (prebuilt N-API FFI — zero `node-gyp` builds on Node 22/24):
  - **Windows 10/11**: `user32.dll` (`SendInput`, `SetCursorPos`, `GetCursorPos`, `GetSystemMetrics`, `SetProcessDpiAwarenessContext`).
  - **macOS**: `ApplicationServices.framework` (CoreGraphics `CGEvent*` + `AXIsProcessTrusted` + `CGPreflightScreenCaptureAccess` + `IsSecureEventInputEnabled`).
  - **Linux X11**: `libX11.so.6` + `libXtst.so.6` (`XTestFake*`, `XQueryPointer`).
- **Shared Windows Elevated Helper** built directly on top of the existing **`src/shared/elevation.js`**:
  - Keeps `local-mcp` itself **unelevated** (so Browser/Playwright, Folder, Download, Connector, and standard Terminal never inherit Administrator privileges).
  - Reuses `isElevated()`, `isInteractiveSession()`, `classifyElevationError()`, `buildManualElevationCommand()`, `getSystemPowerShellPath()`, `escapePowerShellSingleQuoted()`, `encodePowerShellCommand()`, and exported `validateBinaryContainment()` instead of duplicating OS elevation logic.
  - Extends `src/shared/elevation.js` with a non-waiting `spawnElevatedDetached(spec, opts)` helper to launch a persistent elevated worker (`src/shared/elevated-worker.js`) managed by `src/shared/elevated-helper.js`.
  - Supports **two launch modes**:
    1. **Interactive UAC (default fallback)**: On-demand `spawnElevatedDetached()` when toggled in the dashboard.
    2. **Prompt-free Scheduled Task (opt-in)**: One-time UAC-registered on-demand Windows Scheduled Task (`LocalMCP-ElevatedWorker`, `RunLevel Highest`, `InteractiveToken`) paired with an Admin-only policy ceiling (`%ProgramData%\local-mcp\worker-policy.json`), enabling silent auto-elevation on startup for Desktop capabilities by default and opt-in elevated Terminal.
  - Supports both **Local Desktop** (bypassing UIPI for elevated windows + MeshAgent install/uninstall) and **Local Terminal** (elevated `terminal_exec`, `terminal_exec_batch`, and interactive `node-pty` sessions with captured stdout/stderr), and optionally allows `runElevated()` / self-repair to fast-path through the already-elevated worker when active.
- **Dashboard controls**:
  - Toggle to turn **Elevated Access** ON/OFF inside the **shared dashboard Active Services cards** (Desktop & Terminal) and inside **each service's Security Posture card right after the Read-Only toggle button** (Windows-only, same-machine localhost-only).
  - **No scoped lifetime / idle auto-off**: elevated access stays active until toggled OFF, Global Read-Only Mode is turned ON, or `local-mcp` stops.
- **Explicitly out of scope**: `overlay_annotate` HUDs, physical Confirm overlays, Wayland input injection, and elevating Browser / Folder / Download / Connector.

## 2. Dependencies & File Layout

### New Dependency

- `koffi` in `package.json` (`dependencies`), loaded lazily on first use so headless Linux servers and CI runners without X11 boot cleanly.

### New & Modified Files

| File | Role |
| --- | --- |
| `src/shared/elevation.js` | _(Modify)_ Export `validateBinaryContainment()`; add `spawnElevatedDetached(spec, opts)` (non-waiting `runas` launch via `koffi` `ShellExecuteExW` / `ShellExecuteW` with `SW_HIDE`, or PowerShell `Start-Process -Verb RunAs -PassThru -WindowStyle Hidden` fallback). |
| `src/shared/startup-installer.js` | _(Modify)_ Add opt-in registration/removal/status helpers for the `LocalMCP-ElevatedWorker` Windows Scheduled Task (`RunLevel Highest`, `InteractiveToken`) and Admin-only `%ProgramData%\local-mcp\worker-policy.json`. |
| `src/shared/elevated-helper.js` | _(New)_ Parent-side persistent worker manager (wired in `src/shared/orchestrator.js`): owns Named Pipe server, atomic owner-ACL bootstrap file, chooses Scheduled Task (`schtasks /Run`) vs. `spawnElevatedDetached()`, syncs capabilities, proxies RPCs, and sends graceful IPC `shutdown`. |
| `src/shared/elevated-worker.js` | _(New)_ Standalone elevated Node entry point: loads Admin-only `worker-policy.json`, verifies bootstrap file + pipe peer PID/executable, authenticates via `timingSafeEqual`, enforces capability ceiling, uses `buildScrubbedEnv()`, runs `desktop.input`, `desktop.window`, `desktop.meshagent`, `terminal.exec`, and `terminal.pty`, kills child PTY trees on exit, and watches parent PID. |
| `src/shared/approval-queue.js` | _(Modify)_ Add optional `badge` / `elevated` metadata on `requestApproval()` and `PendingApprovalSnapshot` for prominent `ADMINISTRATOR` approval badges. |
| `src/local-desktop/input-adapter.js` | _(New)_ Platform router, single-writer async mutex, coordinate-space normalisation (`screen` / `display` / `normalized`), stale-bounds fencing, physical takeover deadband (`24 px`), held-key tracking with `finally` release, and elevated-helper delegation when active. |
| `src/local-desktop/input-win32.js` | _(New)_ `koffi` Win32 `user32.dll` bindings (injectable for cross-OS CI mocks), Per-Monitor v2 DPI awareness, multi-monitor `MOUSEEVENTF_VIRTUALDESK` scaling, `KEYEVENTF_UNICODE` + surrogate pairs, `\n`/`\t` -> `VK_RETURN`/`VK_TAB`, VK hotkey map, and `UIPI_BLOCKED` detection. |
| `src/local-desktop/input-darwin.js` | _(New)_ `koffi` CoreGraphics bindings (injectable for mocks) + `AXIsProcessTrusted`, `CGPreflightScreenCaptureAccess`, `IsSecureEventInputEnabled`, and Retina backing-scale normalisation. |
| `src/local-desktop/input-x11.js` | _(New)_ `koffi` `libX11` + `libXtst` bindings (injectable for mocks; `$DISPLAY` check, clean `UNAVAILABLE` error on headless/Wayland). |
| `src/local-desktop/input-tools.js` | _(New)_ MCP tools: `desktop_cursor_position`, `desktop_mouse`, `desktop_keyboard`, `desktop_input_batch`. |
| `src/local-desktop/service.js` | _(Modify)_ Wire `allowDesktopInput` (default `false`), `allowElevated` (default `false`), `_isToolVisible()` hiding, recursive `_sanitizeAuditArgs()` (covering `ApprovalQueue` + `desktop_input_batch.steps[]`), `inputAdapter`, and `stop()` cleanup. |
| `src/local-desktop/tools.js` | _(Modify)_ Enrich `screen_capture` / `desktop_snapshot` metadata with `displayBounds`, `imageWidth`, `imageHeight`, `scaleFactor`; route `window_focus` / `window_resize` through elevated helper when `desktop.window` is active. |
| `src/local-terminal/pty-manager.js` | _(Modify)_ Route `elevated: true` exec and PTY sessions (`create`, `write`, `read`, `resize`, `kill`) to `elevatedHelper` when enabled, keeping standard sessions local. |
| `src/local-terminal/service.js`, `tools.js` & `task-agent.js` | _(Modify)_ Wire `allowElevated` (default `false`), add optional `elevated: boolean` param to `terminal_exec`, `terminal_exec_batch`, and `terminal_create`, enforce mandatory non-grantable `ApprovalQueue` on elevated calls **and `terminal_write` targeting elevated sessions**, and block `elevated: true` inside `terminal_run_task`. |
| `src/shared/config.js` & `settings-store.js` | _(Modify)_ Persist `desktop.allowDesktopInput`, `desktop.allowElevated`, and `terminal.allowElevated` (all default `false`), kept distinct from ephemeral runtime `elevatedActive` state. |
| `src/shared/dashboard-server.js` & `api-docs-catalog.js` | _(Modify)_ Add same-machine localhost-only (`isSameMachineRequest`) `POST /api/services/:id/elevated` (for `desktop` and `terminal`), register it in `api-docs-catalog.js` for CI route parity, and expose `elevatedAccess`, `elevatedHelperActive`, and `elevatedTaskInstalled` in `/api/status`. |
| `src/shared/shared-dashboard-view.js`, `dashboard-shell.js` & `css/common.scss` | _(Modify)_ Add **Elevated Access** toggle to Desktop and Terminal cards under **Active Services** (Windows-only, localhost-only), render `ADMINISTRATOR` approval badges, and add Shared Settings control for the optional Scheduled Task. |
| `src/shared/service-dashboard-helpers.js`, `src/local-desktop/dashboard-view.js`, `src/local-terminal/dashboard-view.js` | _(Modify)_ Render **Elevated Access** toggle directly **after the Read-Only toggle button** in each service's **Security Posture** card; add **Allow Desktop Input** toggle & backend readiness badge in `/desktop`. |
| `src/local-desktop/mcp-app/` & `src/local-terminal/mcp-app/` | _(Modify)_ Surface `allowDesktopInput` / `elevatedAccess` state in `*_app_get_state` and rebuild `panel.html` via `npm run build`. |
| `src/shared/process-registry.js` & `force-stop.js` | _(Modify)_ Support IPC-first graceful stop hook for the elevated worker before `killProcessTree()`, and treat `access_denied` on the elevated worker PID gracefully during unelevated `stop` once the parent daemon exits. |

## 3. Shared Elevated Helper Design (`src/shared/elevation.js` + `src/shared/elevated-helper.js`)

### Reusing & Extending `src/shared/elevation.js`

- **Direct reuse**:
  - `isElevated()` — if `local-mcp` is already running elevated, `elevated-helper.js` skips UAC and runs elevated capabilities in-process (`method: 'direct'`).
  - `isInteractiveSession()` — fail fast with `errorKind: 'non_interactive'` before opening a pipe or prompting for UAC in Session 0 / headless environments.
  - `validateBinaryContainment()` _(export)_ — verify both `process.execPath` and `elevated-worker.js` resolve as regular non-symlink files inside their allowed directories (`src/shared/` for the worker script).
  - `classifyElevationError()` & `buildManualElevationCommand()` — produce consistent `ElevationErrorKind` (`cancelled`, `policy_blocked`, `non_interactive`, `access_denied`, `failed`) and copyable fallback guidance on UAC refusal or GPO blocks.
- **New export (`spawnElevatedDetached(spec, opts)`)**:
  - Launches a long-lived elevated process without waiting for exit:
    - Primary on Windows: `koffi` `ShellExecuteExW` (`SEE_MASK_NOCLOSEPROCESS` -> `GetProcessId` -> `CloseHandle`, `SW_HIDE`, zero console flash), or `ShellExecuteW` with worker-reported `process.pid` in the authenticated handshake, mapping Win32 errors through `classifyElevationError()`.
    - Fallback when `koffi` is unavailable: hidden `getSystemPowerShellPath()` `-EncodedCommand` running `Start-Process -Verb RunAs -PassThru -WindowStyle Hidden` (no `-Wait`), returning `{ ok, method, pid, errorKind }`.
- **Self-repair synergy**: When `elevatedHelper` is already active, one-shot operations (such as MeshAgent install/uninstall or `start_service` self-repair) can optionally execute over the existing elevated pipe to avoid redundant UAC prompts, falling back to `runElevated()` when inactive.

### Prompt-Free Scheduled Task Mode (Opt-In, Option 2)

- **One-time registration (`local-mcp install-startup --elevated-worker` or Shared Settings)**:
  - Keeps `LocalMCP.vbs` unelevated so Browser, Folder, Download, Connector, and standard Terminal stay medium-integrity.
  - Uses one interactive UAC prompt (`runElevated()`) to:
    1. Register an on-demand Windows Scheduled Task `LocalMCP-ElevatedWorker` (`RunLevel Highest`, `InteractiveToken`, no boot trigger) running `"<node.exe>" "<repo>/src/shared/elevated-worker.js" --scheduled-task`.
    2. Write an **Admin-only policy ceiling** at `%ProgramData%\local-mcp\worker-policy.json` with NTFS ACLs restricted to `Administrators:F`, `SYSTEM:F`, `Users:R` (**read-only to unelevated processes**).
- **Admin-only `worker-policy.json` contents**:
  - Canonical `nodePath` and `workerScriptPath`.
  - `maxCapabilities`: defaults to `["desktop.input", "desktop.window", "desktop.meshagent"]` (prompt-free UIPI bypass for Desktop). `"terminal.exec"` and `"terminal.pty"` are **excluded by default** and only added when explicitly opted into during the one-time UAC setup (`--allow-elevated-terminal`); otherwise elevated Terminal falls back to interactive UAC (`spawnElevatedDetached()`).
- **Trust boundary note**: Protects against other local user accounts, rogue MCP clients, and opportunistic local scripts trying to hijack the bootstrap file or escalate beyond `maxCapabilities`. Because `local-mcp` runs unelevated as the current user, it does not defend against same-user process-injection malware; keeping `terminal.exec`/`terminal.pty` out of the default prompt-free ceiling limits blast radius.

### IPC & Handshake Security

- **Parent-owned Named Pipe**: `\\.\pipe\local-mcp-elevated-<32-hex-random>`.
- **Atomic Owner-ACL Bootstrap File**:
  - Parent creates `~/.local-mcp/runtime/` with owner-only Windows NTFS ACL (`icacls /inheritance:r /grant:r "<USER_SID>:(OI)(CI)F"`) and atomically writes (temp file + rename) `elevated-bootstrap.json` (in Scheduled Task mode) or `elevated-<id>.key` (in UAC mode) containing `{ pipeName, secret, parentPid, expiresAt }` (`secret` = 256-bit random hex, `expiresAt` = `Date.now() + 15_000`). **Never pass the token in CLI args.**
  - Worker reads and **immediately unlinks** the file, rejects expired timestamps or pipe names not matching `^\\\\\.\\pipe\\local-mcp-elevated-[0-9a-f]{32}$`, and connects to the pipe.
- **Peer PID & Executable Verification**:
  - On connect (in Scheduled Task mode), `elevated-worker.js` calls Win32 `GetNamedPipeServerProcessId` + `QueryFullProcessImageNameW` (via `koffi`) to verify that the pipe server PID matches `parentPid` and its executable matches `nodePath` in `worker-policy.json`.
  - Parent authenticates the worker over the pipe using `crypto.timingSafeEqual`, receives the worker's `process.pid` for `ProcessRegistry`, and **only then** closes the pipe listener (so an unauthenticated local connection cannot DoS the single-client lock).
- **Framing & Backpressure**:
  - Newline-delimited JSON-RPC, 64 KB max frame for control messages, per-request timeout.
  - PTY stdout/stderr streaming caps per-chunk payloads at `16–32 KB` and coalesces rapid output over `~16 ms` so noisy commands cannot starve `desktop.input`, `setCapabilities`, or `shutdown` RPCs on the shared pipe.

### Launch, Toggle Semantics & Teardown

- **Persisted settings vs. runtime state**:
  - `config.json` persists `desktop.allowDesktopInput`, `desktop.allowElevated`, and `terminal.allowElevated` (all default `false`).
  - Runtime `elevatedActive` starts `false` on cold boot unless `LocalMCP-ElevatedWorker` is registered **and** the persisted `allowElevated` flag is `true` within `worker-policy.json`'s `maxCapabilities` — in which case `elevated-helper.js` auto-starts the worker silently via `schtasks /Run /TN LocalMCP-ElevatedWorker`.
  - When `LocalMCP-ElevatedWorker` is **not** registered, cold boot stays `elevatedActive: false` (preventing unexpected UAC prompts on boot/login), and turning Elevated Access ON is an explicit operator click using `spawnElevatedDetached()`.
- **Second service toggle ON**: Reuses the already-running elevated worker (zero second UAC prompt) if the requested capabilities are within the active worker's policy ceiling, sending updated `setCapabilities`.
- **Toggle OFF on one service**: Sends updated `setCapabilities` (revoking that service's capabilities immediately and killing any elevated PTYs if Terminal was turned off). When **no** service has elevated access enabled, sends IPC `shutdown` to exit the worker cleanly.
- **Global Read-Only Mode ON / Daemon Stop**: Immediately aborts in-flight input batches, releases held keys, sends IPC `shutdown`, and resets both services' active elevated state.
- **Clean Child-Tree Teardown & Parent-Death Watchdog**:
  - `elevated-worker.js` polls `process.kill(parentPid, 0)` every 2 s (`.unref()`'d interval, exiting on `ESRCH`) and listens for pipe `close`/`end`.
  - On `shutdown`, pipe close, or parent death, the worker kills all of its own elevated PTY child trees (`killProcessTree`) before exiting (and optionally binds child PTYs to a Win32 Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`).
  - Because an unelevated `taskkill` returns `Access is denied` on an elevated worker, `force-stop.js` treats `access_denied` on the worker PID as non-fatal once the parent daemon stops.
  - All elevated shells/commands inside `elevated-worker.js` use `buildScrubbedEnv()` from `src/shared/preset-runner.js` rather than inheriting raw `process.env`.

## 4. Native Desktop Input Specification (`src/local-desktop/`)

### MCP Tools (`src/local-desktop/input-tools.js`)

Every tool defines all 4 boolean `annotations`, strict `zodSchema`, and matching `inputSchema`:

1. **`desktop_cursor_position`** (`desktop:read`, `readOnlyHint: true`)
   - Returns `{ x, y, virtualBounds: { left, top, width, height }, backend, elevated }`.
2. **`desktop_mouse`** (`desktop:write`, `destructiveHint: true`)
   - `action`: `'move' | 'click' | 'double_click' | 'down' | 'up' | 'drag' | 'scroll'`.
   - `button`: `'left' | 'right' | 'middle'`.
   - `coordinateSpace`: `'screen' | 'display' | 'normalized'` (`0.0–1.0` relative to `displayId` or primary display — immune to `screen_capture` downscaling).
   - `drag`: interpolates across `steps` (default `10`, ~12 ms/step) with `ctx.signal` and physical takeover deadband checks between steps.
   - Optional `expectedBounds` (`{ width, height }`) for stale-coordinate fencing; `scroll` clamped to `±20` notches.
3. **`desktop_keyboard`** (`desktop:write`, `destructiveHint: true`)
   - `action`: `'type' | 'press' | 'hotkey' | 'down' | 'up'`.
   - `type`: max `2,000` chars; `delayMs` clamped `0–100` (default `8 ms`); translates `\n`/`\r\n` -> `VK_RETURN` and `\t` -> `VK_TAB`.
   - `hotkey`: modifier array (`ctrl`, `alt`, `shift`, `meta`/`win`) + canonical key name; blocks session-breaking combos (`Win+L`, `Ctrl+Alt+Del`).
   - **Recursive audit & approval redaction**: `_sanitizeAuditArgs()` in `LocalDesktopService` redacts both top-level `desktop_keyboard` `text` (logging `{ action: 'type', charCount }` only) and nested `steps[].text` inside `desktop_input_batch` before `ApprovalQueue.requestApproval()` `argsSummary`, `AuditLog`, or webhooks.
4. **`desktop_input_batch`** (`desktop:write`, `destructiveHint: true`)
   - Up to `25` sequential steps (`mouse` | `keyboard` | `wait`, max `wait` `5,000 ms`, max total duration `30 s`).
   - **Single batched `ApprovalQueue` prompt** (`grantable: false` when elevated), `stopOnError` (default `true`), `ctx.signal` cancellation, physical takeover deadband check (`24 px`) between steps, and per-step result/error capture.

### Security & Reliability Guardrails

- **Visibility**: `LocalDesktopService._isToolVisible(tool)` hides `desktop_mouse`, `desktop_keyboard`, and `desktop_input_batch` from `tools/list` and OpenAPI whenever `allowDesktopInput` is `false`.
- **Post-Approval TOCTOU Re-Check**: Re-verify Global Read-Only Mode, service `readOnly`, and `allowDesktopInput` **after** `ApprovalQueue` resolves and immediately before dispatching OS input.
- **DPI Awareness Consistency**: Apply identical `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2` in both the parent process and `elevated-worker.js`; validate `screen_capture` pixel dimensions against `GetSystemMetrics` / `GetCursorPos` on scaled multi-monitor displays (125%–150%) and confirm no side effects on `systray2` or `folder-picker.js`.
- **Single-writer mutex**: Serialises all input calls in `input-adapter.js` so parallel calls cannot interleave drags or modifiers.
- **Held-key cleanup**: Tracks all pressed keys/buttons in a `Set` and always runs `releaseAllHeld()` in `finally` (on error, abort, takeover, or shutdown).
- **UIPI & Secure Desktop**: If Win32 `SendInput` returns fewer events than submitted, return `UIPI_BLOCKED` with a hint to toggle **Elevated Access** ON. Document that UAC Secure Desktop and Lock Screen still cannot receive `SendInput` even when elevated.

## 5. Local Terminal Elevated Hook (`src/local-terminal/`)

- **Opt-in flag**: `LocalTerminalService` adds `allowElevated` (default `false`).
- **Tool parameters**: Add optional `elevated: boolean` (default `false`) to `terminal_exec`, `terminal_exec_batch`, and `terminal_create`.
- **Enforcement**:
  - When `elevated: true`: requires `terminal:write`, Global Read-Only `OFF`, service `readOnly: false`, `allowElevated: true`, and an active `elevatedHelper` with `terminal.exec` / `terminal.pty` capability.
  - **Mandatory, non-grantable `ApprovalQueue`**: Even if **Disable ApprovalQueue** (`approvalRequired: false`) is enabled for standard Terminal commands, any `elevated: true` call — **including `terminal_write` targeting an elevated PTY session** — **must** pass through `ApprovalQueue` with `grantable: false` (so standard `cwd:` / `session:` grants can never auto-approve elevated calls), a prominent **`ADMINISTRATOR`** badge, and `elevated: true` recorded in `audit.log`.
  - **Task Agent boundary**: `terminal_run_task` (`src/local-terminal/task-agent.js`) strips/rejects `elevated: true` so autonomous LLM loops cannot request Administrator execution.
  - **Session tracking**: Elevated PTY sessions appear in `terminal_list` with `elevated: true`, stream output through the existing `terminal_read` / `terminal_read_batch` buffers, and are cleanly killed if **Elevated Access** is toggled OFF.

## 6. Dashboard & MCP App UI Placement

- **Shared Dashboard Overview (`src/shared/shared-dashboard-view.js`)**:
  - On the **Local Desktop** and **Local Terminal** cards inside **Active Services**, render an **Elevated Access** toggle (Windows-only, same-machine localhost-only, disabled when Global Read-Only Mode is ON) showing active state (`Admin` badge when ON).
  - In **Shared Settings**, add a Windows-only control to install/remove the optional `LocalMCP-ElevatedWorker` Scheduled Task (with a checkbox for optional elevated Terminal policy ceiling).
- **Service Security Posture Cards (`src/local-desktop/dashboard-view.js`, `src/local-terminal/dashboard-view.js`, shared helper in `src/shared/service-dashboard-helpers.js`)**:
  - Place the **Elevated Access** toggle button directly **after the Read-Only toggle button** in each service's **Security Posture** card.
  - Keep **Allow Desktop Input** (default `OFF`) and backend readiness badge (`Windows Win32 (koffi)` / `macOS CoreGraphics` / `Linux X11` / `Unavailable`) in `/desktop`'s Security Posture card.
- **Approval Queue Badge (`src/shared/dashboard-shell.js`, `src/shared/css/common.scss`)**:
  - Render the `ADMINISTRATOR` badge on pending elevated approval items using classes in `common.scss` (no inline `<style>` tags).
- **Route Parity & LAN Safety**:
  - Guard `POST /api/services/:id/elevated` with `isSameMachineRequest(req)` so opt-in LAN dashboard clients (`dashboardLanEnabled`) cannot toggle Elevated Access or trigger UAC, and document the route in `src/shared/api-docs-catalog.js`.
- **MCP App Panels**:
  - Expose `allowDesktopInput`, `inputBackend`, and `elevatedAccess` in `desktop_app_get_state` and `terminal_app_get_state`; rebuild both `panel.html` bundles and `common.css` via `npm run build`.

## 7. Phased Execution & Verification

1. **Phase 1 — Extend `src/shared/elevation.js` & Build `src/shared/elevated-helper.js`**:
   - Add `koffi` to `package.json`.
   - Export `validateBinaryContainment()`, add `spawnElevatedDetached()` to `src/shared/elevation.js`, and extend `tests/shared/elevation.test.js`.
   - Add `LocalMCP-ElevatedWorker` Scheduled Task + Admin-only `worker-policy.json` helpers to `src/shared/startup-installer.js`.
   - Implement `elevated-helper.js`, `elevated-worker.js`, `ProcessRegistry` IPC stop hook, `force-stop.js` `access_denied` handling, and `orchestrator.js` wiring.
   - Unit tests (`tests/shared/elevated-helper.test.js`): pipe handshake, atomic bootstrap file unlink & expiry, peer PID/path check, invalid token & post-auth single-client lock, `worker-policy.json` capability ceiling, UAC cancel (`cancelled`), Scheduled Task auto-start, `setCapabilities`, PTY chunk coalescing, `shutdown` RPC + child-tree cleanup, `direct` bypass when already elevated, and parent-PID watchdog exit.
2. **Phase 2 — Native Desktop Input Backends & Adapter (`src/local-desktop/`)**:
   - Implement `input-adapter.js`, `input-win32.js`, `input-darwin.js`, `input-x11.js` with injectable `koffi` mocks so all three OS backends are covered on every CI runner.
   - Unit tests (`tests/local-desktop/input-adapter.test.js`): `screen`/`display`/`normalized` mapping, negative multi-monitor coordinates, surrogate pairs, `\n`/`\t` translation, drag interpolation + takeover abort, mutex serialisation, `finally` key release, and `UIPI_BLOCKED`.
3. **Phase 3 — Desktop Input Tools, `ApprovalQueue` Badge & Terminal Elevated Hook**:
   - Extend `ApprovalQueue` with optional `badge` / `elevated` metadata.
   - Implement `src/local-desktop/input-tools.js`, enrich `screen_capture`/`desktop_snapshot` bounds metadata, add recursive `_sanitizeAuditArgs()` redaction, and wire `LocalDesktopService`.
   - Wire `elevated: true` in `src/local-terminal/pty-manager.js`, `service.js`, and `tools.js` with mandatory non-grantable `ApprovalQueue` enforcement (including `terminal_write` on elevated sessions) and block `elevated: true` in `task-agent.js`.
   - Unit tests (`tests/local-desktop/input-tools.test.js`, `tests/local-terminal/elevated-terminal.test.js`) + update hardcoded tool-count assertions in `tests/local-desktop/` and `tests/local-terminal/`.
4. **Phase 4 — Dashboard, API Catalog, MCP App Panels & Docs Sync**:
   - Add **Elevated Access** toggles to Active Services cards (`shared-dashboard-view.js`) and Security Posture cards right after Read-Only (`local-desktop/dashboard-view.js`, `local-terminal/dashboard-view.js`), `ADMINISTRATOR` approval badge styling in `common.scss`, Scheduled Task control in Shared Settings, `POST /api/services/:id/elevated` in `dashboard-server.js` (with `isSameMachineRequest`), and matching entry in `src/shared/api-docs-catalog.js`.
   - Update both MCP App panels and run `npm run build`.
   - Sync `README.md`, `spec/architecture.md`, `spec/requirements.md`, `spec/task.md`, and `scripts/build-pages.mjs` (`llms.txt`).
5. **Phase 5 — CI & Live Windows Smoke Test**:
   - Run `npm run build:check`, `npm run check:invariants`, `npm run lint`, `npm run format:check`, `npm run typecheck`, and `npm run test:coverage:ci` (verifying `ubuntu-latest` + `windows-latest` on Node 22 & 24, maintaining >= 90% lines / 80% branches / 80% functions, and observing Node 22 `.unref()` timer discipline).
   - Live smoke test on Windows 11: normalised clicks across scaled (125%–150%) displays, Notepad Unicode + Enter/Tab typing, mid-drag physical takeover abort, one-click **Elevated Access** toggle (UAC approve + cancel), Scheduled Task prompt-free Desktop auto-start, elevated `SendInput` into Task Manager/elevated terminal, elevated `terminal_exec` + `terminal_write` mandatory approval, and clean de-elevation.

## Footnotes (Extracted from Retired `implementation-plan-native-desktop-automation.md` Draft)

1. **Active-Window Denylist (`WindowGuard`, optional hardening)**: Check the live focused window immediately before injecting any mouse/keyboard event to mitigate focus-stealing TOCTOU races, and optionally reject synthetic input when the focused process/title matches sensitive apps (`1password`, `bitwarden`, `keepass`, `keychain`, `credential`, `consent.exe`, `polkit`).
2. **macOS TCC, Secure Input & Retina Scaling**:
   - Query both `AXIsProcessTrusted()` and `CGPreflightScreenCaptureAccess()` during preflight so `/desktop` can display exact macOS _System Settings -> Privacy & Security_ guidance.
   - Check `IsSecureEventInputEnabled()` before `desktop_keyboard` `type` on macOS so password/secure fields return an actionable error instead of silent no-ops.
   - Account for `NSScreen.main.backingScaleFactor` (`2x` Retina screenshot pixels vs. CoreGraphics logical points) when converting `screen_capture` pixels to `CGEvent` coordinates.
3. **Top-Left `(0, 0)` Corner Emergency Kill-Switch**: Optional secondary fail-safe alongside the `24 px` physical takeover deadband — moving the pointer to `(0, 0)` immediately aborts active automation via `AbortController`.
4. **Deferred Future Extension — Semantic Accessibility UI Tree (`desktop_ui_tree`)**: If semantic element targeting is needed later, add a read-only `desktop_ui_tree` tool backed by Windows `UIAutomationClient`, macOS `AXUIElement`, and Linux `AT-SPI2` (`dbus-next`), assigning ephemeral ref IDs (`e1`, `e2`, ..., 30 s TTL, invalidated on focus change) and always masking password controls (`IsPassword`, `AXSecureTextField`, `ROLE_PASSWORD_TEXT`).
