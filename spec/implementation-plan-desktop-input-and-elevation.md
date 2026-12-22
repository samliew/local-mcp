# Implementation Plan: Native Desktop Input & Shared Elevated Helper

## 1. Goals & Scope

- **Native GUI mouse & keyboard control** in `Local Desktop` (`/desktop/mcp`) powered by **`koffi`** (prebuilt N-API FFI — zero `node-gyp` builds on Node 22/24):
  - **Windows 10/11**: `user32.dll` (`SendInput`, `SetCursorPos`, `GetCursorPos`, `GetSystemMetrics`, `SetProcessDpiAwarenessContext`).
  - **macOS**: `ApplicationServices.framework` (CoreGraphics `CGEvent*` + `AXIsProcessTrusted` + `CGPreflightScreenCaptureAccess` + `IsSecureEventInputEnabled`).
  - **Linux X11**: `libX11.so.6` + `libXtst.so.6` (`XTestFake*`, `XQueryPointer`).
- **Shared Windows Elevated Helper** built directly on top of the existing **`src/shared/elevation.js`** (introduced in `00387`):
  - Reuses `isElevated()`, `isInteractiveSession()`, `classifyElevationError()`, `buildManualElevationCommand()`, `getSystemPowerShellPath()`, `escapePowerShellSingleQuoted()`, `encodePowerShellCommand()`, and `validateBinaryContainment()` instead of duplicating OS elevation logic.
  - Extends `src/shared/elevation.js` with a non-waiting `spawnElevatedDetached(spec, opts)` helper to launch a persistent elevated worker (`src/shared/elevated-worker.js`) managed by `src/shared/elevated-helper.js`.
  - Supports both **Local Desktop** (bypassing UIPI for elevated windows + MeshAgent install/uninstall) and **Local Terminal** (elevated `terminal_exec`, `terminal_exec_batch`, and interactive `node-pty` sessions with captured stdout/stderr), and optionally allows `runElevated()` / self-repair to fast-path through the already-elevated worker when active.
- **Dashboard controls**:
  - Toggle to turn **Elevated Access** ON/OFF inside the **shared dashboard Active Services cards** (Desktop & Terminal) and inside **each service's Security Posture card right after the Read-Only toggle button** (Windows-only, localhost-only).
  - **No scoped lifetime / idle auto-off**: elevated access stays active until toggled OFF, Global Read-Only Mode is turned ON, or `local-mcp` stops.
- **Explicitly out of scope**: `overlay_annotate` HUDs, physical Confirm overlays, Wayland input injection, and elevating Browser / Folder / Download / Connector.

## 2. Dependencies & File Layout

### New Dependency

- `koffi` in `package.json` (`dependencies`), loaded lazily on first use so headless Linux servers and CI runners without X11 boot cleanly.

### New & Modified Files

| File                                                                                                                     | Role                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/elevation.js`                                                                                                | _(Modify)_ Add `spawnElevatedDetached(spec, opts)` (non-waiting `runas` launch via `koffi` `ShellExecuteW` with `SW_HIDE` or `Start-Process -Verb RunAs -PassThru -WindowStyle Hidden`, reusing `isInteractiveSession`, `validateBinaryContainment`, and `classifyElevationError`). |
| `src/shared/elevated-helper.js`                                                                                          | _(New)_ Parent-side persistent worker manager (wired in `src/shared/orchestrator.js`): owns named pipe server, bootstrap secret file, calls `spawnElevatedDetached()` from `elevation.js`, syncs capabilities, proxies RPCs, and sends graceful IPC `shutdown`. |
| `src/shared/elevated-worker.js`                                                                                          | _(New)_ Standalone elevated Node entry point: authenticates via bootstrap secret, enforces strict capability allowlist, runs `desktop.input`, `desktop.window`, `desktop.meshagent`, `terminal.exec`, and `terminal.pty`, and watches parent PID for crash exit. |
| `src/local-desktop/input-adapter.js`                                                                                     | _(New)_ Platform router, single-writer async mutex, coordinate-space normalization (`screen` / `display` / `normalized`), stale-bounds fencing, physical takeover deadband (`24 px`), held-key tracking with `finally` release, and elevated-helper delegation when active. |
| `src/local-desktop/input-win32.js`                                                                                       | _(New)_ `koffi` Win32 `user32.dll` bindings, Per-Monitor v2 DPI awareness, multi-monitor `MOUSEEVENTF_VIRTUALDESK` scaling, `KEYEVENTF_UNICODE` + surrogate pairs, `\n`/`\t` -> `VK_RETURN`/`VK_TAB`, VK hotkey map, and `UIPI_BLOCKED` detection.           |
| `src/local-desktop/input-darwin.js`                                                                                      | _(New)_ `koffi` CoreGraphics bindings + `AXIsProcessTrusted`, `CGPreflightScreenCaptureAccess`, `IsSecureEventInputEnabled`, and Retina backing-scale normalization.                                                                                         |
| `src/local-desktop/input-x11.js`                                                                                         | _(New)_ `koffi` `libX11` + `libXtst` bindings (`$DISPLAY` check, clean `UNAVAILABLE` error on headless/Wayland).                                                                                                                                             |
| `src/local-desktop/input-tools.js`                                                                                       | _(New)_ MCP tools: `desktop_cursor_position`, `desktop_mouse`, `desktop_keyboard`, `desktop_input_batch`.                                                                                                                                                     |
| `src/local-desktop/service.js`                                                                                           | Wire `allowDesktopInput` (default `false`), `allowElevated` (default `false`), `isToolVisible()` hiding, `inputAdapter`, and `stop()` cleanup.                                                                                                               |
| `src/local-desktop/tools.js`                                                                                             | Enrich `screen_capture` / `desktop_snapshot` metadata with `displayBounds`, `imageWidth`, `imageHeight`, `scaleFactor`; route `window_focus` / `window_resize` through elevated helper when `desktop.window` is active.                                     |
| `src/local-terminal/pty-manager.js`                                                                                      | Route `elevated: true` exec and PTY sessions (`create`, `write`, `read`, `resize`, `kill`) to `elevatedHelper` when enabled, keeping standard sessions local.                                                                                                 |
| `src/local-terminal/service.js` & `tools.js`                                                                             | Wire `allowElevated` (default `false`), add optional `elevated: boolean` param to `terminal_exec`, `terminal_exec_batch`, and `terminal_create`, enforce mandatory `ApprovalQueue` on elevated calls.                                                         |
| `src/shared/config.js` & `settings-store.js`                                                                             | Persist `desktop.allowDesktopInput`, `desktop.allowElevated`, and `terminal.allowElevated` (all default `false`; cold boot starts with elevated access `OFF` to avoid surprise UAC prompts on startup).                                                       |
| `src/shared/dashboard-server.js`                                                                                         | Add localhost-only `POST /api/services/:id/elevated` (for `desktop` and `terminal`) and expose `elevatedAccess` + `elevatedHelperActive` in `/api/status`.                                                                                                    |
| `src/shared/shared-dashboard-view.js`                                                                                    | Add **Elevated Access** toggle to the Desktop and Terminal cards under **Active Services** (Windows-only, localhost-only).                                                                                                                                    |
| `src/shared/service-dashboard-helpers.js`, `src/local-desktop/dashboard-view.js`, `src/local-terminal/dashboard-view.js` | Render **Elevated Access** toggle directly **after the Read-Only toggle button** in each service's **Security Posture** card; add **Allow Desktop Input** toggle & backend readiness badge in `/desktop`.                                                     |
| `src/local-desktop/mcp-app/` & `src/local-terminal/mcp-app/`                                                             | Surface `allowDesktopInput` / `elevatedAccess` state in `*_app_get_state` and rebuild `panel.html`.                                                                                                                                                           |
| `src/shared/process-registry.js`                                                                                         | Support IPC-first graceful stop hook for elevated worker before `killProcessTree()`.                                                                                                                                                                          |

## 3. Shared Elevated Helper Design (`src/shared/elevation.js` + `src/shared/elevated-helper.js`)

### Reusing & Extending `src/shared/elevation.js`

- **Direct reuse**:
  - `isElevated()` — if `local-mcp` is already running elevated, `elevated-helper.js` skips UAC and runs elevated capabilities in-process (`method: 'direct'`).
  - `isInteractiveSession()` — fail fast with `errorKind: 'non_interactive'` before opening a pipe or prompting for UAC in Session 0 / headless environments.
  - `validateBinaryContainment()` — verify `elevated-worker.js` resolves inside the repo's `src/shared/` directory (no symlink traversal).
  - `classifyElevationError()` & `buildManualElevationCommand()` — produce consistent `ElevationErrorKind` (`cancelled`, `policy_blocked`, `non_interactive`, `access_denied`, `failed`) and copyable fallback guidance on UAC refusal or GPO blocks.
- **New export (`spawnElevatedDetached(spec, opts)`)**:
  - Unlike `runElevated()` (which blocks with `-Wait` for one-shot self-repair commands), `spawnElevatedDetached()` launches a long-lived elevated process without waiting for exit:
    - Primary on Windows: `koffi` `ShellExecuteW(null, 'runas', target.file, quotedArgs, cwd, 0)` (`SW_HIDE`, zero console flash), mapping return values `<= 32` through `classifyElevationError()`.
    - Fallback when `koffi` is unavailable: hidden `getSystemPowerShellPath()` `-EncodedCommand` running `Start-Process -Verb RunAs -PassThru -WindowStyle Hidden` (no `-Wait`), returning `{ ok, method, pid, errorKind }`.
- **Self-repair synergy**: When `elevatedHelper` is already active, one-shot operations (such as MeshAgent install/uninstall or `start_service` self-repair) can optionally execute over the existing elevated pipe to avoid redundant UAC prompts, falling back to `runElevated()` when inactive.

### IPC & Handshake Security

- **Parent-owned Named Pipe**: `\\.\pipe\local-mcp-elevated-<32-hex-random>`.
- **Bootstrap Secret**: Parent writes a 256-bit random hex token to `~/.local-mcp/runtime/elevated-<id>.key` (restricted ACL, `0o700` dir, 15 s TTL). Pass only the pipe name and bootstrap path to `elevated-worker.js` — **never pass the token in CLI args**. The worker reads and immediately unlinks the file, then authenticates over the pipe using `crypto.timingSafeEqual`.
- **Single-Client Lock**: After the first authenticated connection, stop accepting new pipe connections immediately.
- **Framing**: Newline-delimited JSON-RPC, 64 KB max frame for control messages (streamed chunks for PTY output), per-request timeout.

### Launch, Toggle Semantics & Teardown

- **First toggle ON** (Desktop _or_ Terminal):
  1. Check `isInteractiveSession()` via `elevation.js`.
  2. Start named pipe server + write bootstrap secret.
  3. Call `spawnElevatedDetached()` from `elevation.js`.
  4. If UAC is cancelled/blocked or the 30 s handshake expires, close pipe, unlink secret, leave toggle `OFF`, and return normalized `errorKind` (`cancelled`, `policy_blocked`, etc.).
  5. Send `setCapabilities` with the active capability set (`desktop.input`, `desktop.window`, `desktop.meshagent`, `terminal.exec`, `terminal.pty`).
- **Second service toggle ON**: Reuses the already-running elevated worker (zero second UAC prompt) and sends updated `setCapabilities`.
- **Toggle OFF on one service**: Sends updated `setCapabilities` (revoking that service's capabilities immediately and killing any elevated PTYs if Terminal was turned off). When **no** service has elevated access enabled, sends IPC `shutdown` to exit the worker cleanly.
- **Global Read-Only Mode ON / Daemon Stop**: Immediately aborts in-flight input batches, releases held keys, sends IPC `shutdown`, and resets both services' active elevated state.
- **Parent-Death Watchdog**: Worker polls `process.kill(parentPid, 0)` every 2 s (`.unref()`'d interval) and exits immediately on pipe `close`/`end` so crashes never orphan an elevated process.
- **Cold-start behavior**: On fresh `local-mcp` startup, `elevatedAccess` starts `OFF` (preventing unexpected UAC prompts on boot/login); turning it on is always an explicit operator click.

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
   - **Audit redaction**: Logs `{ action: 'type', charCount }` only — never logs plaintext typed strings to `audit.log`, ApprovalQueue descriptions, or webhooks.
4. **`desktop_input_batch`** (`desktop:write`, `destructiveHint: true`)
   - Up to `25` sequential steps (`mouse` | `keyboard` | `wait`, max `wait` `5,000 ms`, max total duration `30 s`).
   - **Single batched `ApprovalQueue` prompt**, `stopOnError` (default `true`), `ctx.signal` cancellation, physical takeover deadband check (`24 px`) between steps, and per-step result/error capture.

### Security & Reliability Guardrails

- **Visibility**: `LocalDesktopService.isToolVisible(tool)` hides `desktop_mouse`, `desktop_keyboard`, and `desktop_input_batch` from `tools/list` and OpenAPI whenever `allowDesktopInput` is `false`.
- **Post-Approval TOCTOU Re-Check**: Re-verify Global Read-Only Mode, service `readOnly`, and `allowDesktopInput` **after** `ApprovalQueue` resolves and immediately before dispatching OS input.
- **Single-writer mutex**: Serializes all input calls in `input-adapter.js` so parallel calls cannot interleave drags or modifiers.
- **Held-key cleanup**: Tracks all pressed keys/buttons in a `Set` and always runs `releaseAllHeld()` in `finally` (on error, abort, takeover, or shutdown).
- **UIPI & Secure Desktop**: If Win32 `SendInput` returns fewer events than submitted, return `UIPI_BLOCKED` with a hint to toggle **Elevated Access** ON. Document that UAC Secure Desktop and Lock Screen still cannot receive `SendInput` even when elevated.

## 5. Local Terminal Elevated Hook (`src/local-terminal/`)

- **Opt-in flag**: `LocalTerminalService` adds `allowElevated` (default `false`).
- **Tool parameters**: Add optional `elevated: boolean` (default `false`) to `terminal_exec`, `terminal_exec_batch`, and `terminal_create`.
- **Enforcement**:
  - When `elevated: true`: requires `terminal:write`, Global Read-Only `OFF`, service `readOnly: false`, `allowElevated: true`, and an active `elevatedHelper` with `terminal.exec` / `terminal.pty` capability.
  - **Mandatory `ApprovalQueue`**: Even if **Disable ApprovalQueue** is enabled for standard Terminal commands, any `elevated: true` call **must** pass through `ApprovalQueue` with a prominent **`ADMINISTRATOR`** badge on the approval request (and `elevated: true` recorded in `audit.log`).
  - **Session tracking**: Elevated PTY sessions appear in `terminal_list` with `elevated: true`, stream output through the existing `terminal_read` / `terminal_read_batch` buffers, and are cleanly killed if **Elevated Access** is toggled OFF.

## 6. Dashboard & MCP App UI Placement

- **Shared Dashboard Overview (`src/shared/shared-dashboard-view.js`)**:
  - On the **Local Desktop** and **Local Terminal** cards inside **Active Services**, render an **Elevated Access** toggle (Windows-only, localhost-only, disabled when Global Read-Only Mode is ON) showing active state (`Admin` badge when ON).
- **Service Security Posture Cards (`src/local-desktop/dashboard-view.js`, `src/local-terminal/dashboard-view.js`, shared helper in `src/shared/service-dashboard-helpers.js`)**:
  - Place the **Elevated Access** toggle button directly **after the Read-Only toggle button** in each service's **Security Posture** card.
  - Keep **Allow Desktop Input** (default `OFF`) and backend readiness badge (`Windows Win32 (koffi)` / `macOS CoreGraphics` / `Linux X11` / `Unavailable`) in `/desktop`'s Security Posture card.
- **MCP App Panels**:
  - Expose `allowDesktopInput`, `inputBackend`, and `elevatedAccess` in `desktop_app_get_state` and `terminal_app_get_state`; rebuild both `panel.html` bundles.

## 7. Phased Execution & Verification

1. **Phase 1 — Extend `src/shared/elevation.js` & Build `src/shared/elevated-helper.js`**:
   - Add `koffi` to `package.json`.
   - Add `spawnElevatedDetached()` to `src/shared/elevation.js` and extend `tests/shared/elevation.test.js`.
   - Implement `elevated-helper.js`, `elevated-worker.js`, `ProcessRegistry` IPC stop hook, and `orchestrator.js` wiring.
   - Unit tests (`tests/shared/elevated-helper.test.js`): pipe handshake, bootstrap secret unlink, invalid token & second-client rejection, UAC cancel (`cancelled`), `setCapabilities`, `shutdown` RPC, `direct` bypass when already elevated, and parent-PID watchdog exit.
2. **Phase 2 — Native Desktop Input Backends & Adapter (`src/local-desktop/`)**:
   - Implement `input-adapter.js`, `input-win32.js`, `input-darwin.js`, `input-x11.js` with injectable `koffi` mocks.
   - Unit tests (`tests/local-desktop/input-adapter.test.js`): `screen`/`display`/`normalized` mapping, negative multi-monitor coordinates, surrogate pairs, `\n`/`\t` translation, drag interpolation + takeover abort, mutex serialization, `finally` key release, and `UIPI_BLOCKED`.
3. **Phase 3 — Desktop Input Tools & Terminal Elevated Hook**:
   - Implement `src/local-desktop/input-tools.js`, enrich `screen_capture`/`desktop_snapshot` bounds metadata, and wire `LocalDesktopService`.
   - Wire `elevated: true` in `src/local-terminal/pty-manager.js`, `service.js`, and `tools.js` with mandatory `ApprovalQueue` enforcement.
   - Unit tests (`tests/local-desktop/input-tools.test.js`, `tests/local-terminal/elevated-terminal.test.js`) + update hardcoded tool-count assertions in `tests/local-desktop/desktop.test.js`, `tools-branches.test.js`, and `tests/local-terminal/`.
4. **Phase 4 — Dashboard, MCP App Panels & Docs Sync**:
   - Add **Elevated Access** toggles to Active Services cards (`shared-dashboard-view.js`) and Security Posture cards right after Read-Only (`local-desktop/dashboard-view.js`, `local-terminal/dashboard-view.js`), plus `POST /api/services/:id/elevated` in `dashboard-server.js`.
   - Update both MCP App panels and rebuild `panel.html`.
   - Sync `README.md`, `spec/architecture.md`, `spec/requirements.md`, `spec/task.md`, and `scripts/build-pages.mjs` (`llms.txt`).
5. **Phase 5 — CI & Live Windows Smoke Test**:
   - Run `prettier --check .`, `node --check`, `npm run typecheck`, and `npm run ci` (verifying `ubuntu-latest` + `windows-latest` on Node 22 & 24, maintaining >= 90% lines / 80% branches / 80% functions, and observing Node 22 `.unref()` timer discipline).
   - Live smoke test on Windows 11: normalized clicks across scaled displays, Notepad Unicode + Enter/Tab typing, mid-drag physical takeover abort, one-click **Elevated Access** toggle (UAC approve + cancel), elevated `SendInput` into Task Manager/elevated terminal, elevated `terminal_exec` stdout capture, and clean de-elevation.

## Footnotes (Extracted from Retired `implementation-plan-native-desktop-automation.md` Draft)

1. **Active-Window Denylist (`WindowGuard`, optional hardening)**: Check the live focused window immediately before injecting any mouse/keyboard event to mitigate focus-stealing TOCTOU races, and optionally reject synthetic input when the focused process/title matches sensitive apps (`1password`, `bitwarden`, `keepass`, `keychain`, `credential`, `consent.exe`, `polkit`).
2. **macOS TCC, Secure Input & Retina Scaling**:
   - Query both `AXIsProcessTrusted()` and `CGPreflightScreenCaptureAccess()` during preflight so `/desktop` can display exact macOS *System Settings -> Privacy & Security* guidance.
   - Check `IsSecureEventInputEnabled()` before `desktop_keyboard` `type` on macOS so password/secure fields return an actionable error instead of silent no-ops.
   - Account for `NSScreen.main.backingScaleFactor` (`2x` Retina screenshot pixels vs. CoreGraphics logical points) when converting `screen_capture` pixels to `CGEvent` coordinates.
3. **Top-Left `(0, 0)` Corner Emergency Kill-Switch**: Optional secondary fail-safe alongside the `24 px` physical takeover deadband — moving the pointer to `(0, 0)` immediately aborts active automation via `AbortController`.
4. **Deferred Future Extension — Semantic Accessibility UI Tree (`desktop_ui_tree`)**: If semantic element targeting is needed later, add a read-only `desktop_ui_tree` tool backed by Windows `UIAutomationClient`, macOS `AXUIElement`, and Linux `AT-SPI2` (`dbus-next`), assigning ephemeral ref IDs (`e1`, `e2`, ..., 30 s TTL, invalidated on focus change) and always masking password controls (`IsPassword`, `AXSecureTextField`, `ROLE_PASSWORD_TEXT`).
