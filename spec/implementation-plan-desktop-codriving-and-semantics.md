# Implementation Plan: Local Desktop Co-Driving, Semantic UI Actions, Wayland Support & Agentic Onboarding

**Target destination:** `spec/implementation-plan-desktop-codriving-and-semantics.md`  
**Scope:** `src/local-desktop/`, `src/shared/doctor.js`, `src/shared/output-schemas.js`, `src/shared/tool-descriptions.js`, `src/shared/settings-store.js`, `src/shared/untrusted-content.js`, `AGENT_SETUP.md`, documentation, and `tests/`  
**Stack constraints:** Pure ES6+ Node.js (`>= 22.13.0`), `// @ts-check` + JSDoc, `koffi`, `worker_threads`, zero Python/Qt runtime dependencies for core operation, zero-exemption `snake_case` MCP tool schemas (`<= 200` char descriptions via `npm run lint:schemas`), Dashboard Advanced Mode + shared SSR switch helpers (`renderSwitchHtml` / `renderToggleFieldHtml`), and 4-job CI matrix (`ubuntu-latest` + `windows-latest` on Node 22 & 24) with `>= 80%` lines/branches/functions coverage gates.

---

## 1. Objectives & Non-Goals

### Objectives
1. **Graceful human-agent co-driving:** Replace hard aborts on minor physical pointer movement with a 4-state co-driving lifecycle (`active`, `paused`, `aborted`, `done`) backed by an inactivity resume countdown, mandatory post-pause fresh screenshot, and matching Win32 layered-window HUD states.
2. **Zero-mouse semantic UI actions:** Extend `src/local-desktop/ui-tree.js` from read-only inspection to background element invocation (`invoke`, `set_value`, `focus`) across Windows UIA, macOS Accessibility, and Linux AT-SPI without moving the physical cursor or spending vision tokens.
3. **Lower turn count & reliable Unicode typing:** Add compound click-and-type with clipboard-preserving UTF-8 paste (including automatic `Ctrl+Shift+V` in terminals), semantic monitor selectors on `screen_capture`, and an `ESC`-interruptible `desktop_wait` tool with frame deduplication.
4. **Opt-in Linux Wayland support:** Close the current `input-x11.js` hard failure on pure Wayland desktops with an opt-in `input-wayland.js` backend and RAM-backed (`/dev/shm`) screenshot capture.
5. **Machine-actionable onboarding & diagnostics:** Upgrade `src/shared/doctor.js` with tiered readiness (`full` / `degraded` / `blocked`) and host-specific remediation commands, and ship an `AGENT_SETUP.md` runbook covering all 10 services plus a 3-tier desktop control escalation playbook.

### Non-Goals
- No Python, PyQt6, or `uv` runtime dependency in `local-mcp` core (Linux AT-SPI remains an optional graceful fallback when `python3-pyatspi` is already present, matching existing `ui-tree.js` behavior).
- No KDE/KWin-only DBus scripting (`KWinHelper`) in core `local-desktop`.
- No weakening of `local-mcp`'s hard security boundaries (`allowDesktopInput`, `Read-Only Mode`, `ApprovalQueue`, `remote-exposure.js`, rolling rate limits, password `[REDACTED]` scrubbing, or OAuth 2.1 / scoped keys).
- No silent privilege escalation (never auto-run `sudo`, `usermod -aG input`, or udev mutations).

---

## 2. Phase 1: Co-Driving State Machine & 4-State Win32 HUD

### 2.1 Co-Driving State Machine (`src/local-desktop/input-adapter.js`)
Currently `_checkTakeover()` throws `PHYSICAL_TAKEOVER` immediately when the pointer drifts more than `TAKEOVER_DEADBAND_PX` (24 px). Refactor takeover handling into a deterministic 4-state co-driving controller owned by `DesktopInputAdapter`:

| State | Trigger | Behavior |
| :--- | :--- | :--- |
| **`active`** | Any visual input tool starts | Blue HUD border + active pill; normal action execution and rate limiting. |
| **`paused`** | Physical cursor drift `> TAKEOVER_DEADBAND_PX` (when `coDrivePauseOnHuman` is enabled) | Amber HUD border + live countdown pill (`PAUSED - RESUMING IN 15S`). Resets the countdown on each additional physical pointer movement. If idle reaches `coDriveResumeIdleSecs` (default `15`, range `3–60`), transitions back to `active` and returns `{ resumedAfterUserPause: true }` forcing callers to attach a fresh screenshot before further actions. If continuous human activity exceeds `coDriveMaxPauseSecs` (default `60`, range `15–300`), transitions to `idle` and throws `USER_TOOK_OVER` so the agent yields to chat. |
| **`aborted`** | `ESC` kill-switch or top-left `(0, 0)` corner failsafe (in `active` or `paused`) | Red HUD border + `STOPPED BY USER (ESC)` pill; permanently halts the current call/batch, releases any held mouse buttons or modifier keys in `finally`, and never auto-resumes. |
| **`done`** | Explicit `desktop_hud({ action: 'done' })` call | Brief green completion glow (`1400 ms`), then hides the HUD cleanly and returns to `idle`. |

#### Configuration & Dashboard Controls (`src/shared/settings-store.js`, `src/local-desktop/dashboard-view.js`)
Add three desktop safety settings under `localDesktop.security` (with strict clamping in `DesktopInputAdapter.updateSafetyConfig()`):
- `coDrivePauseOnHuman`: `boolean` (default `true`; setting `false` preserves legacy immediate `PHYSICAL_TAKEOVER` abort).
- `coDriveResumeIdleSecs`: `number` (default `15`, clamped `3..60`).
- `coDriveMaxPauseSecs`: `number` (default `60`, clamped `15..300`).

Expose these controls in `src/local-desktop/dashboard-view.js` **inside the Advanced Mode (`dashboardAdvancedMode`) Native Input tuning subpanel** so Simple Mode stays uncluttered. Render all boolean switches using `renderSwitchHtml` / `renderToggleFieldHtml` (no raw `<input type="checkbox">` SSR switches or nested `<label>` elements), and use `window.lmcpWithButtonLock` for any action buttons.

### 2.2 4-State Win32 HUD & Click Ripples (`src/local-desktop/hud-overlay.js`, `src/local-desktop/hud-worker.js`)
Extend the existing zero-dependency Win32 layered window worker:
- **State palettes in `hud-worker.js`:** Add `state: 'active' | 'paused' | 'aborted' | 'done'` to `renderHudFrameBgra()` and `renderHudFrameDirtyRects()`:
  - `active`: electric blue border (`#3B82F6`), banner `LOCAL MCP ACTIVE - PRESS ESC TO STOP`.
  - `paused`: amber border (`#F59E0B`), banner `PAUSED - HUMAN CONTROL (<N>S)`.
  - `aborted`: red border (`#EF4444`), banner `STOPPED BY USER - CONTROL RETURNED`.
  - `done`: emerald border (`#10B981`), banner `LOCAL MCP DONE`, auto-hidden after `1400 ms`.
- **Bitmap font compatibility:** Confirm all characters used in the new banners (`A-Z`, `0-9`, `-`, space) exist in `FONT_5X7` in `hud-worker.js` so no external TTF assets are needed.
- **Click ripple feedback:** Accept `{ type: 'activity', state, cursorX, cursorY, ripple: true }` in `hud-overlay.js` and render a brief 2-frame expanding ring around the target coordinates in `hud-worker.js` using dirty-rect updates (no full-screen redraw overhead).
- **Controller API (`hud-overlay.js`):** Add `setState(state, details)` (`active`, `paused`, `aborted`, `done`), `getStatus()`, and ensure `stop()` still clears all timers cleanly without `.unref()` on awaited short-lived promises.

### 2.3 `desktop_hud` Tool (`src/local-desktop/input-tools.js`, `src/shared/output-schemas.js`)
Register `desktop_hud` (description `<= 200` chars):
- **Input schema (`snake_case`):** `{ action: z.enum(['start', 'done', 'hide', 'status']) }`.
- **Annotations:** `{ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }` (`status` is safe even in Read-Only Mode; `start`/`done`/`hide` are visual-only controls that do not inject input).
- **Returns:** `{ state, supported, platform, visible, pausedSecondsRemaining, escaped }`.

### 2.4 Phase 1 Verification
- Extend `tests/local-desktop/input-adapter.test.js`: soft pause countdown reset, resume returning `resumedAfterUserPause: true`, yield after `coDriveMaxPauseSecs` (`USER_TOOK_OVER`), `ESC` during `paused` transitioning to `aborted`, legacy `coDrivePauseOnHuman: false` abort behavior.
- Extend `tests/local-desktop/hud-overlay.test.js`: `renderHudFrameBgra` / `renderHudFrameDirtyRects` pixel assertions for all 4 states (`active`, `paused`, `aborted`, `done`) and click ripple dirty rects.
- Extend `tests/local-desktop/input-tools.test.js`: `desktop_hud` schema, annotations, Read-Only behavior, `toolsetProfile` parity, and tool-count assertions.

---

## 3. Phase 2: Cross-Platform Zero-Mouse Semantic Actions (`desktop_act_element`)

### 3.1 Element Reference Binding (`src/local-desktop/ui-tree.js`)
`desktop_ui_tree` already queries `win32-uia`, `darwin-ax`, and `linux-atspi` and masks sensitive password nodes (`isSensitiveUiNode` -> `[REDACTED]`). Extend `ui-tree.js` with:
- **Ephemeral `element_id` tokens:** Assign deterministic per-snapshot IDs (e.g., `el_1`, `el_2`, ...) to interactive nodes during `sanitizeUiTree()`, storing a bounded in-memory lookup map keyed by `(snapshotId, elementId)` with each node's platform-native locator (Windows UIA `AutomationId` + runtime path; macOS AX path; Linux AT-SPI child index path) and `isPassword` flag.
- **Strict cache invalidation:** Clear the element map whenever `invalidateUiTreeCache()` fires (after any input/action) or after a short TTL (`15_000 ms`) so stale IDs fail closed with `STALE_ELEMENT_REF` rather than acting on a shifted control.
- **Cross-platform background action executor (`actOnUiElement(opts)`):**
  - **Windows (`win32-uia`):** Invoke `UIAutomationClient` `InvokePattern.Invoke()`, `ValuePattern.SetValue()`, or `AutomationElement.SetFocus()` via `execFileAsync('powershell.exe', ...)` using `buildMinimalSubprocessEnv()` and stdin/env-passed arguments (never string-interpolating untrusted values into PowerShell code).
  - **macOS (`darwin-ax`):** Execute `AXPress` / `AXValue` / `AXFocused` via `osascript` with argv parameter passing.
  - **Linux (`linux-atspi`):** Execute `pyatspi` `queryAction().doAction(0)` / `queryEditableText()` / `queryComponent().grabFocus()` via `python3` with JSON stdin payload.
- **Sensitive-field guardrail:** Refuse `set_value` or `invoke` on any node flagged `isPassword: true` unless the operator explicitly approves it through `ApprovalQueue` with a clear warning banner; never write `value` plaintext into audit logs—log `{ action, elementName, role, valueLength }` only.

### 3.2 `desktop_act_element` Tool (`src/local-desktop/input-tools.js`)
Register `desktop_act_element` (description `<= 200` chars):
- **Input schema (`snake_case`):**
  - `snapshot_id`: `z.string().min(1)` (returned by `desktop_ui_tree`)
  - `element_id`: `z.string().min(1)` (returned by `desktop_ui_tree`)
  - `action`: `z.enum(['invoke', 'set_value', 'focus'])`
  - `value`: `z.string().max(2000).optional()` (required when `action === 'set_value'`)
  - `post_tree`: `z.boolean().default(false)` (optional lightweight tree refresh after action)
- **Annotations:** `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }`.
- **Security & untrusted-content wiring:** Enforces `allowDesktopInput`, global/service `Read-Only Mode`, `ApprovalQueue` (with post-approval TOCTOU re-check matching `input-tools.js` lines 208–255), rolling rate limit, `invalidateUiTreeCache()` on completion, and wraps any returned `post_tree` UI text via `src/shared/untrusted-content.js` to satisfy `checkUntrustedContentWiring`.

### 3.3 Phase 2 Verification
- Extend `tests/local-desktop/ui-tree.test.js`: `element_id` generation, `STALE_ELEMENT_REF` after invalidation/TTL, password-field refusal/length-only audit redaction, and mocked `win32-uia` / `darwin-ax` / `linux-atspi` command dispatch without shell injection.
- Extend `tests/local-desktop/input-tools.test.js`: `desktop_act_element` Read-Only rejection, `allowDesktopInput` gate, `ApprovalQueue` preview redaction, untrusted-content wrapping, and happy-path execution.

---

## 4. Phase 3: Compound Click-and-Type, Clipboard-Preserving Paste & Semantic Capture/Wait

### 4.1 Compound Click-and-Type & Clipboard-Preserving Paste (`src/local-desktop/input-adapter.js`, `src/local-desktop/input-tools.js`)
Enhance `desktop_keyboard` (and the `type` step inside `desktop_input_batch`) with optional `snake_case` parameters:
- `x`, `y`, `coordinate_space` (`'screen' | 'display' | 'image' | 'normalized_1000'`): When provided, clicks the target coordinates first using the existing `resolveInputCoordinates()` pipeline.
- `clear_first`: `boolean` (default `false`) — sends `Ctrl+A` (`Cmd+A` on macOS) + `Backspace` before entering text.
- `submit`: `boolean` (default `false`) — sends `Enter` after text entry.
- `input_method`: `'auto' | 'keystrokes' | 'paste'` (default `'keystrokes'` to preserve existing behavior; `'auto'` selects `'paste'` automatically when text contains non-ASCII characters or exceeds 40 chars).
- `preserve_clipboard`: `boolean` (default `true` when using `'paste'`).

#### Safe Paste Flow
1. Read current clipboard text via the existing Local Desktop clipboard helper (if `preserve_clipboard` is true).
2. Write the UTF-8 payload to the clipboard.
3. Inspect the active window process/title (via `win32-window.js` on Windows or active-window helper on macOS/Linux) against a curated terminal allowlist (`windowsterminal`, `cmd`, `powershell`, `pwsh`, `mintty`, `alacritty`, `kitty`, `wezterm`, `konsole`, `gnome-terminal`, `xterm`, `tilix`, `iterm2`, `terminal`).
4. Dispatch `Ctrl+Shift+V` for Linux/Windows terminals, `Cmd+V` on macOS, or `Ctrl+V` elsewhere.
5. Wait a bounded settle delay (`120 ms` via `sleepAbortable`) and restore the previous clipboard contents inside a `finally` block (best-effort, never throwing over a successful paste).

### 4.2 Semantic Monitor Selectors (`src/local-desktop/tools.js`, `src/local-desktop/capture-helpers.js`)
Add an optional `monitor` selector to `screen_capture` alongside existing `display_index`:
- Supported values: `'auto' | 'primary' | 'external' | 'internal' | 'cursor'` or an exact/substring display name.
- Resolution helper `resolveDisplayTarget(displays, selector, cursorPos)` in `capture-helpers.js`:
  - `'primary'` -> display marked primary (fallback index 0).
  - `'cursor'` -> display whose bounds contain the live cursor position.
  - `'external'` / `'internal'` -> match built-in panel heuristics (`eDP`, `LVDS`, `Built-in`, `Internal`) vs. external outputs (`HDMI`, `DP`, `USB-C`, non-primary).
  - `'auto'` -> active window's display if available, else cursor display, else primary.
  - Returns normalized `{ displayIndex, displayName, bounds }` in capture metadata.

### 4.3 Interruptible `desktop_wait` Tool (`src/local-desktop/input-tools.js`)
Add `desktop_wait` (description `<= 200` chars):
- **Input schema (`snake_case`):** `{ seconds: z.number().min(0.1).max(30).default(1), return_screenshot: z.boolean().default(true), display_index: z.number().int().min(0).optional(), monitor: z.string().optional() }`.
- **Annotations:** `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`.
- **Behavior:** Sleeps in `200 ms` abortable slices checking `ctx.signal`, `checkEscapeKillSwitch()`, and co-driving pause state; if `return_screenshot` is true, captures using `screen_capture`'s pipeline and returns `unchanged: true` via `computeFrameHash()` when the frame matches the previous capture.

### 4.4 Phase 3 Verification
- Extend `tests/local-desktop/input-adapter.test.js`: paste-mode clipboard save/restore in `finally`, terminal `Ctrl+Shift+V` vs. standard `Ctrl+V`/`Cmd+V` routing, `clear_first` + `submit` sequencing, and `ESC` abort mid-sequence.
- Extend `tests/local-desktop/desktop.test.js`: `resolveDisplayTarget` unit tests for all semantic aliases and negative-offset multi-monitor layouts.
- Extend `tests/local-desktop/input-tools.test.js`: `desktop_wait` cancellation, `ESC` interruption, and `unchanged` frame deduplication.

---

## 5. Phase 4: Opt-In Linux Wayland Input & Capture Backend

### 5.1 Wayland Input Backend (`src/local-desktop/input-wayland.js`)
Create a dedicated `createWaylandInputBackend(opts)` module implementing the same backend contract as `input-x11.js`, `input-win32.js`, and `input-darwin.js`:
- **Activation policy:** Selected on `process.platform === 'linux'` when `env.WAYLAND_DISPLAY` is set and `env.DISPLAY` is unset (or when `localDesktop.security.preferWaylandInput` is enabled), gated behind `allowDesktopInput` + explicit `allowWaylandInput` opt-in (default `false`; rendered in `dashboard-view.js` via `renderSwitchHtml` / `renderToggleFieldHtml` inside Advanced Mode).
- **Backend probing order:**
  1. `ydotool` (pointer + keyboard across Wayland compositors) — verifies `ydotool` binary and reachable `ydotoold` socket before claiming availability.
  2. `wtype` (keyboard-only fallback on wlroots compositors) — cleanly reports `UNAVAILABLE: Pointer injection requires ydotool on Wayland` for mouse calls.
- **Fail-closed diagnostics:** If `/dev/uinput` is missing or unreadable, throw a structured `UNAVAILABLE` error pointing to `local-mcp doctor --json` for host-specific remediation—never auto-run `sudo` or alter group memberships.
- **Wire into `input-adapter.js`:** Update backend selection in `DesktopInputAdapter` so Linux selects X11 when `$DISPLAY` is present, or Wayland when `$WAYLAND_DISPLAY` is present and opted in.

### 5.2 RAM-Backed Wayland Capture (`src/local-desktop/tools.js`)
Extend Linux screen capture fallback when `WAYLAND_DISPLAY` is active:
- Probe `grim` (wlroots/Sway/Hyprland) and `spectacle -b -n -o` (KDE Plasma), writing to a unique `0600` temp file under `/dev/shm` when `/dev/shm` is writable (falling back to `os.tmpdir()`), reading into memory, processing through the existing `sharp` + `capture-helpers.js` pipeline, and unlinking in `finally`.

### 5.3 Phase 4 Verification
- Add unit tests in `tests/local-desktop/input-adapter.test.js` covering Wayland backend selection, `allowWaylandInput: false` fail-closed rejection, mocked `ydotool` / `wtype` command args, missing socket errors, and `/dev/shm` temp-file cleanup.

---

## 6. Phase 5: Tiered `doctor --json`, `AGENT_SETUP.md` & Client Playbook

### 6.1 Environment-Aware `runDoctor()` (`src/shared/doctor.js`)
Enhance `runDoctor(config, deps)` without breaking existing `formatDoctorReport()` text output:
- Add `environment` block: `{ platform, arch, nodeVersion, distro, packageManager, displayServer }` (detecting `apt`, `dnf`, `pacman`, `zypper`, `brew`, `winget` and `win32` / `darwin` / `wayland` / `x11` / `headless`).
- Add `readyTier`:
  - `'blocked'` if any required core check fails (Node `< 22.13`, gateway port conflict, invalid data dir).
  - `'degraded'` if core passes but optional capabilities are missing (Playwright/Chrome, `sharp`, Tailscale/`cloudflared`, Linux Wayland/AT-SPI helpers).
  - `'full'` when all enabled service checks pass across the 10 services (`Local Browser`, `Local Folder`, `Local Terminal`, `Local Desktop`, `Local Download`, `Local Connector`, `Local DB`, `Local Automation`, `Local SSH`, `Local Agents`).
- Add `recommendations`: array of `{ severity: 'required' | 'recommended' | 'info', checkId, summary, command }` with exact OS/package-manager commands.
- Ensure `local-mcp doctor --json` outputs the full structured object deterministically.

### 6.2 Agentic Setup Runbook (`AGENT_SETUP.md`)
Create `AGENT_SETUP.md` at the repository root tailored for coding agents (Antigravity, Claude Code, Codex, Cursor):
1. **Host probe commands** (PowerShell for Windows; bash for Linux/macOS checking Node `>=22.13`, display server, Chrome/Edge, Tailscale/`cloudflared`, ports `8931–8933`).
2. **Diagnostic triage:** Run `npx @samliew/local-mcp doctor --json` (or `node bin/local-mcp.js doctor --json`) and inspect `readyTier` + `recommendations`.
3. **Minimal dependency installation:** Install only missing prerequisites with explicit user confirmation before any elevated/admin command.
4. **Configuration & client wiring:** Run `local-mcp init` (or non-interactive init) / `local-mcp client-config <client>` and verify `local-mcp status` + `/mcp` health across enabled services.

### 6.3 3-Tier Desktop Control Playbook & Docs Sync
Update in lockstep per `user:local-mcp-dev`:
- `AGENTS.md`: Add the 3-tier desktop control escalation rule (`desktop_ui_tree` + `desktop_act_element` -> window/region `screen_capture` -> single-monitor `0..1000` grid), co-driving state rules (`resumedAfterUserPause`, `USER_ESCAPED`, `USER_TOOK_OVER`, `desktop_hud(done)`), and untrusted on-screen text handling.
- `README.md`, `spec/architecture.md`, `spec/requirements.md`, and `scripts/build-pages.mjs` (`llms.txt`): Document `desktop_hud`, `desktop_act_element`, `desktop_wait`, compound `desktop_keyboard` paste options, semantic `monitor` selectors, opt-in Wayland support, tiered `doctor --json`, and `AGENT_SETUP.md`.
- `src/shared/tool-descriptions.js`, `src/shared/output-schemas.js`, `src/shared/api-docs-catalog.js`, `toolsetProfile` registry, and `src/local-desktop/dashboard-view.js`: Register layman descriptions, strict `outputSchema` entries, `toolsetProfile` classifications, Advanced Mode tool toggles, and API catalog parity for every new tool.

---

## 7. Cross-Cutting Invariants & Verification Checklist

Before marking any phase complete or opening a PR/commit:
- [ ] **No cross-service imports (`[no-cross-service-import]`):** All new desktop helpers remain inside `src/local-desktop/`; any shared helper goes into `src/shared/`.
- [ ] **Zero-exemption schema hygiene (`npm run lint:schemas`):** Every new or updated tool uses `snake_case` tool names and top-level `inputSchema.properties` / `zodSchema` keys, and keeps descriptions `<= 200` characters.
- [ ] **Tool metadata & `toolsetProfile` parity:** Every new tool (`desktop_hud`, `desktop_act_element`, `desktop_wait`) defines all four explicit boolean `annotations`, strict `zodSchema`, matching `inputSchema`, registered `outputSchema`, `TOOL_LAYMAN_DESCRIPTIONS`, `api-docs-catalog.js` entry, and `toolsetProfile` mapping.
- [ ] **Dashboard UI & untrusted-content invariants (`npm run check:invariants`):** All new SSR switches use `renderSwitchHtml` / `renderToggleFieldHtml`, new tuning controls sit inside Advanced Mode, button locks use `window.lmcpWithButtonLock`, no nested `<label>` elements, and on-screen UI text returned by `desktop_act_element` (`post_tree: true`) follows `src/shared/untrusted-content.js`.
- [ ] **Deterministic `tools/list` & test-count updates:** Grep `tests/` for hardcoded tool-count, tool-list, or `toolsetProfile` parity assertions and update them alongside new unit tests.
- [ ] **Canonical test hygiene:** Place all new tests in existing canonical `tests/local-desktop/*.test.js` and `tests/shared/doctor.test.js` files (no `*-edge.test.js` / `*-branches.test.js` or fragmented wave test files), use `createTempDir()` and `waitFor()` from `tests/helpers/test-utils.js`, and never call `.unref()` on short-lived awaited promise timers.
- [ ] **Full CI verification:** Run `npm run ci` (`npm run ci:static` — covering `build:check`, `check:invariants`, `eslint`, `oxlint`, `lint:schemas`, `prettier --check`, `typecheck` — plus `test:coverage:ci`) on Node 22+, keeping coverage comfortably above **80% lines / 80% branches / 80% functions**, then verify all 4 GitHub Actions matrix jobs (`ubuntu-latest` + `windows-latest` on Node 22 & 24) pass green.
