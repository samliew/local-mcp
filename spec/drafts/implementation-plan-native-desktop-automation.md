# Implementation Plan: Native Desktop Automation (OS-Native Adapters + Accessibility UI Trees)

Status: Draft  
Target Repo: `samliew/local-mcp` (`>=1.4.0`, Node.js `>=22.13.0` ESM)  
Scope: Local Desktop service (`src/local-desktop/`, `src/shared/`, `tests/local-desktop/`)

---

## 1. Goals & Architectural Principles

1. **Semantic-first desktop automation:** Expose a compact, ARIA-like Accessibility UI tree (`desktop_ui_tree`) with ephemeral element ref IDs (`e1`, `e2`, …) so MCP agents can target controls by role, name, and bounds rather than fragile screenshot pixel guessing—mirroring `local-browser`'s ARIA resolver model.
2. **Cross-platform OS-native adapters behind one driver contract:** Support **Windows**, **macOS**, and **Linux (X11 & Wayland)** via thin platform-native drivers behind a single `DesktopAutomationDriver` interface, avoiding heavyweight Python runtimes where native OS frameworks already exist.
3. **Preserve `local-mcp` security invariants:**
   - **Opt-in & Fail-Closed:** Native input automation is disabled by default (`allowNativeAutomation: false`) and strictly blocked whenever global or Local Desktop Read-Only Mode is active.
   - **Operator Approval:** Every mutating input action requires `ApprovalQueue` confirmation (with optional short-lived operator-approved session grants, e.g. 5 minutes, revocable immediately from the dashboard or tray).
   - **Window Denylist:** Refuse synthetic input whenever the active/target window matches sensitive applications (password managers, elevated terminals, UAC prompts, banking tabs).
   - **Emergency Kill-Switch:** Moving the pointer to the top-left corner `(0, 0)` or clicking Stop in the dashboard/tray immediately aborts active automation via `AbortSignal`.
   - **Audit Redaction:** Never persist typed text payloads (which may contain passwords or secrets) into `AuditLog`—record only action metadata, target window title/process, element role, and character count.
   - **Clean Teardown:** Register any long-lived OS helper subprocesses with `ProcessRegistry` so `stop.bat` / `local-mcp stop` terminates them cleanly on Windows, macOS, and Linux.

---

## 2. Cross-Platform Capability Matrix

| Capability | Windows | macOS | Linux (X11) | Linux (Wayland) |
| :--- | :--- | :--- | :--- | :--- |
| **Mouse & Keyboard** | Win32 `SendInput` | CoreGraphics `CGEvent` | `XTest` / `xdotool` | `xdg-desktop-portal` (`RemoteDesktop`) or `ydotool` (`/dev/uinput`) |
| **Window List & Focus** | `EnumWindows` / `SetForegroundWindow` | `CGWindowListCopyWindowInfo` / `NSRunningApplication` | `EWMH` / `wmctrl` / `xdotool` | `AT-SPI2` window frames / compositor IPC |
| **Accessibility UI Tree** | Windows UI Automation (`UIAutomationClient` COM) | `AXUIElement` (`ApplicationServices`) | `AT-SPI2` over D-Bus (`dbus-next`) | `AT-SPI2` over D-Bus (`dbus-next`) |
| **OS Permission Gate** | None (UIPI blocks elevated windows) | TCC **Accessibility** + **Screen Recording** | None (`DISPLAY` / `XAUTHORITY`) | Portal one-time consent dialog or `uinput` group |
| **Coordinate Space** | Per-Monitor DPI Awareness v2 (normalise to logical/physical) | Logical points (`CGEvent`) vs. Retina `2×` screenshot pixels | Virtual multi-monitor root coordinates | Logical compositor coordinates |

---

## 3. Proposed Module Layout

```text
src/local-desktop/
  automation/
    driver-interface.js      # JSDoc @typedefs + capability detection + factory
    ref-cache.js             # Ephemeral UI element ref store (e1..eN, TTL + window-change invalidation)
    window-guard.js          # Active-window denylist/allowlist + Secure Input / elevation checks
    kill-switch.js           # Corner-abort + AbortController coordinator
    windows-driver.js        # Persistent PowerShell/.NET (C# Add-Type) or compiled helper for UIA + SendInput
    macos-driver.js          # Swift/JXA helper for AXUIElement + CGEvent + TCC preflight
    linux-driver.js          # AT-SPI2 (dbus-next) + X11 (xdotool) / Wayland (portal + ydotool)
  desktop-automation-tools.js # MCP tools + Zod schemas + output schemas + ApprovalQueue gating
```

### Shared Driver Contract (`driver-interface.js`)

Every OS driver implements:
- `preflight(): Promise<{ available: boolean, inputReady: boolean, uiTreeReady: boolean, permissionsMissing: string[], displayServer?: string, warnings: string[] }>`
- `listWindows(signal?): Promise<DesktopWindowInfo[]>` — `{ id, title, processName, pid, bounds, focused, minimized, elevated? }`
- `getFocusedWindow(signal?): Promise<DesktopWindowInfo | null>`
- `focusWindow(windowId, signal?): Promise<{ ok: boolean }>`
- `getUiTree({ windowId?, maxDepth?, maxNodes?, interactiveOnly?, signal? }): Promise<UiTreeSnapshot>` — normalised tree with `{ ref, role, name, value?, bounds, enabled, focused, children? }`
- `click({ x, y, button?, clickCount?, signal? }): Promise<void>`
- `typeText({ text, delayMs?, signal? }): Promise<void>`
- `pressHotkey({ keys, signal? }): Promise<void>`
- `scroll({ x?, y?, deltaX, deltaY, signal? }): Promise<void>`
- `drag({ fromX, fromY, toX, toY, durationMs?, signal? }): Promise<void>`
- `dispose(): Promise<void>`

---

## 4. Proposed MCP Tool Contract (`desktop-automation-tools.js`)

### Read-Only Tools (`desktop:read`, allowed in Read-Only Mode when `allowScreenCapture` / UI inspection is enabled)
1. **`desktop_automation_status`** — Returns OS driver capabilities, permission preflight (`Accessibility`, `Screen Recording`, `Wayland portal`, `uinput`), display scale factors, and kill-switch state.
2. **`desktop_windows_list`** — Lists visible top-level windows (`id`, `title`, `processName`, `bounds`, `focused`).
3. **`desktop_ui_tree`** — Captures a pruned Accessibility UI tree for the focused or specified window, assigning short-lived ref IDs (`e1`, `e2`, …) stored in `UiRefCache`. Masks password/secure fields (`isPassword: true` → `value: "[REDACTED]"`).

### Write Tools (`desktop:write`, blocked in Read-Only Mode, gated by `allowNativeAutomation` + `ApprovalQueue` + `WindowGuard`)
4. **`desktop_focus_window`** — Brings a non-denylisted window to the foreground.
5. **`desktop_click`** — Clicks either an element `ref` (re-verifying the window/bounds from `UiRefCache`) or explicit normalised `(x, y)` coordinates (`left | right | middle`, single/double click).
6. **`desktop_type`** — Types Unicode text into the currently focused control (optional `ref` to focus first). Rejects typing when Secure Input or a password field is focused unless explicitly overridden.
7. **`desktop_hotkey`** — Sends a chord such as `["Control", "s"]` or `["Meta", "c"]` with a strict allowlisted key-name schema.
8. **`desktop_scroll`** — Scrolls horizontally/vertically at an element `ref` or `(x, y)` position.
9. **`desktop_drag`** — Performs pointer press → move → release between two refs or coordinate pairs.

---

## 5. Phased Implementation Plan

### Phase 1: Core Infrastructure, Settings, Safety Guards & Ref Cache
**Goal:** Build the OS-agnostic foundation, safety gates, and test harness before adding platform drivers.

- **Settings (`src/shared/settings-store.js`)**
  - Extend `services.desktop` with `automation`:
    - `enabled: boolean` (default `false`)
    - `allowUiTreeInReadOnly: boolean` (default `true`)
    - `sessionGrantTtlSeconds: number` (default `300`, max `1800`)
    - `cornerKillSwitch: boolean` (default `true`)
    - `windowDenylist: string[]` (defaults: `1password`, `bitwarden`, `keepass`, `keychain`, `credential`, `uac`, `consent.exe`, `polkit`)
- **Ref Cache (`src/local-desktop/automation/ref-cache.js`)**
  - Store the latest `UiTreeSnapshot` per window with a 30-second TTL and automatic invalidation when the focused window changes.
  - Resolve `ref` → centre `(x, y)` coordinates + element metadata (`role`, `name`, `isPassword`).
- **Window Guard (`src/local-desktop/automation/window-guard.js`)**
  - Validate both the requested target window and the live focused window immediately before any input call (mitigating TOCTOU focus-stealing).
  - Block actions targeting denylisted process names or window titles (case-insensitive substring/glob match).
- **Kill-Switch (`src/local-desktop/automation/kill-switch.js`)**
  - Track active automation `AbortController`; expose `abortActiveAutomation(reason)` for dashboard/tray Stop buttons and `(0, 0)` corner detection.
- **Tool Registration (`src/local-desktop/desktop-automation-tools.js`, `src/local-desktop/service.js`)**
  - Wire all 9 tools with strict Zod schemas, `outputSchema`, MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), `ApprovalQueue`, and redacted `AuditLog` entries.

### Phase 2: Windows Driver (`src/local-desktop/automation/windows-driver.js`)
**Goal:** Fast, zero-external-dependency Windows automation with accurate DPI handling.

- Spawn a persistent hidden child worker (`powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden`, registered in `ProcessRegistry`) that compiles an in-memory C# helper once per session via `Add-Type` using:
  - `UIAutomationClient` / `System.Windows.Automation` for fast UI tree traversal (bounded by `maxDepth`, `maxNodes`, and 3-second per-query timeout).
  - Win32 P/Invoke (`SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)`, `SendInput`, `EnumWindows`, `SetForegroundWindow`, `GetCursorPos`).
- Communicate over line-delimited JSON (`stdin`/`stdout`) with request IDs and `AbortSignal` cancellation—avoiding per-action PowerShell startup latency (~400 ms → <15 ms per action).
- Detect UIPI / elevated target windows (`OpenProcess` / token elevation check) and surface a clear, actionable error rather than silently dropping input.

### Phase 3: macOS Driver (`src/local-desktop/automation/macos-driver.js`)
**Goal:** Native macOS Accessibility + CoreGraphics support with clear TCC permission guidance.

- Bundle a tiny Swift script/helper (invoked via `swift` or precompiled binary if Xcode CLT is absent, with a JXA/ObjC bridge fallback via `osascript -l JavaScript`) using:
  - `AXIsProcessTrusted()` and `CGPreflightScreenCaptureAccess()` in `preflight()` so the dashboard can show exact permission status and deep-link to *System Settings → Privacy & Security*.
  - `AXUIElementCopyAttributeValue` for pruned UI trees, automatically masking `AXSecureTextField` values.
  - `CGEvent` (`mouseMoved`, `leftMouseDown`/`Up`, `keyboardSetUnicodeString`, `scrollWheelEvent`) for input.
  - `NSScreen.main.backingScaleFactor` to normalise Retina pixel coordinates from `screenshot-desktop` to CoreGraphics logical points.
  - `IsSecureEventInputEnabled()` check before typing so agents receive a clear error instead of silent no-ops.

### Phase 4: Linux Driver (`src/local-desktop/automation/linux-driver.js`)
**Goal:** First-class support for both X11 and Wayland desktops.

- **Display Server Detection:** Inspect `XDG_SESSION_TYPE`, `WAYLAND_DISPLAY`, and `DISPLAY` in `preflight()`.
- **Accessibility Tree (X11 & Wayland):** Add **`dbus-next`** (pure JS, MIT, zero native compilation) to query `org.a11y.Bus` / `org.a11y.atspi.Accessible` for window lists and pruned UI trees, masking `ROLE_PASSWORD_TEXT` nodes.
- **Input on X11:** Use `xdotool` (`execFile`, `shell: false`, strict argument validation with `--` separator) or optional `@nut-tree-fork/nut-js` backend.
- **Input on Wayland:**
  - Primary: `xdg-desktop-portal` (`org.freedesktop.portal.RemoteDesktop`) over `dbus-next` — prompts the user once via their desktop environment's native consent dialog and persists the restore token under `~/.local-mcp/` (`0600`).
  - Fallback: `ydotool` (when `ydotoold` socket is accessible) with clear setup instructions in `preflight()` when neither portal nor `ydotool` is available.

### Phase 5: Dashboard UI, MCP App Panel & Task Agent Integration
**Goal:** Give operators full visibility, one-click permissions diagnostics, and an instant kill-switch.

- **Dashboard (`src/local-desktop/dashboard-view.js`)**
  - Add a **Native Desktop Automation** card under Local Desktop settings:
    - Opt-in toggle (`allowNativeAutomation`), Read-Only UI Tree toggle, Corner Kill-Switch toggle, and editable Window Denylist.
    - Live OS preflight status pills (e.g. `Windows UIA Ready`, `macOS Accessibility Missing`, `Wayland Portal Connected`) with copyable setup/remediation steps.
    - Prominent **Stop Automation** button wired to `kill-switch.js`.
- **MCP App Panel (`src/local-desktop/mcp-app/`)**
  - Show active automation state and a quick Kill-Switch action alongside existing capture and remote-desktop controls.
- **Task Agent (`src/local-desktop/task-agent.js`)**
  - Optionally enrich `remote_desktop_guided_handoff` and `desktop_see_and_answer` with focused window metadata and compact UI tree context when available, reducing reliance on OCR.

---

## 6. Security & Risk Mitigation Checklist

- [ ] `allowNativeAutomation` defaults to `false`; enabling it requires explicit dashboard/settings change.
- [ ] All write tools check `readOnly` both **before** and **after** `ApprovalQueue` resolution (TOCTOU protection).
- [ ] `WindowGuard` checks the live focused window immediately before injecting any mouse/keyboard event.
- [ ] Password/secure input controls (`IsPassword`, `AXSecureTextField`, `ROLE_PASSWORD_TEXT`) are always masked in `desktop_ui_tree` and blocked from `desktop_type`.
- [ ] All subprocess arguments use `execFile` with `shell: false` and strict validation (no leading-dash CLI injection).
- [ ] Typed text is never logged to `AuditLog` or debug logs (only character count and target role/window).
- [ ] Coordinates are validated as finite numbers clamped to the active virtual desktop bounding box.
- [ ] Helper processes are registered with `ProcessRegistry` and terminated on service stop or gateway shutdown.

---

## 7. Verification & Testing Strategy

1. **Unit & Contract Tests (`tests/local-desktop/desktop-automation.test.js`):**
   - Mock `DesktopAutomationDriver` to verify all 9 MCP tools, Zod schemas, `UiRefCache` TTL/invalidation, `WindowGuard` denylist matching, Read-Only enforcement, `ApprovalQueue` denial/post-approval TOCTOU, and audit-log redaction of typed text.
2. **Coordinate & DPI Normalisation Tests:**
   - Verify Windows multi-monitor DPI scaling (`125%`, `150%`, `200%`, negative secondary monitor offsets) and macOS Retina `2×` point conversion.
3. **Driver Preflight & Parsing Tests:**
   - Unit-test Windows JSON line protocol parsing/timeouts, macOS TCC preflight & `AXUIElement` tree pruning, and Linux X11/Wayland detection + `AT-SPI2` tree pruning using mocked runners (so all 4 CI matrix jobs on `ubuntu-latest` and `windows-latest` execute deterministically without needing a live GUI session).
4. **Full CI Gate:**
   - `npm run ci` (`build:check`, `check:invariants`, `lint`, `format:check`, `typecheck`, `test:coverage:ci` across Node 22 & 24 on Ubuntu and Windows).
