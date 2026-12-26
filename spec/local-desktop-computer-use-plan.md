# Local Desktop Native Computer-Use & Live HUD Overlay Plan

**Status:** In Progress  
**Target Service:** `src/local-desktop/` (`LocalDesktopService`)  
**Inspiration:** Native JS/`koffi`/`sharp` reproduction of the highest-value computer-use ideas from `Yahiaashry/ComputerDive` (MIT) without introducing a Rust toolchain, MSVC build requirement, or external MCP sidecar.

---

## Goals & Design Principles

1. **Zero external sidecar or Rust dependency**: Keep `@samliew/local-mcp` a single cross-platform `npm` package. Reuse existing `sharp`, `koffi`, and Node `worker_threads`.
2. **Preserve all `local-mcp` security boundaries**: Every mutating action remains gated by `allowDesktopInput`, `Global Read-Only`, `ApprovalQueue`, OAuth scopes (`desktop:read` / `desktop:write`), `AuditLog`, and elevated-helper routing.
3. **Token efficiency without sacrificing precision**: Cut vision token usage via frame deduplication, region/active-window cropping, SVG cursor/grid overlays, `image` / `normalized_1000` coordinate spaces, and optional atomic `postScreenshot` on `desktop_input_batch`.
4. **Safety by construction**: Add instant `ESC` kill-switch (`GetAsyncKeyState(VK_ESCAPE)`), top-left `(0, 0)` corner failsafe, pre-flight batch validation (including NUL-byte rejection), optional `Alt+F4` blocking, and a rolling 60-second rate limiter.
5. **Pragmatic native live HUD overlay**: Render a click-through, per-pixel-alpha Win32 layered border + `"LOCAL MCP ACTIVE - PRESS ESC TO STOP"` pill + cursor ring on a dedicated Node `worker_threads` thread using `koffi` (`user32.dll` + `gdi32.dll`) and a built-in bitmap font, with graceful no-op fallback on non-Windows platforms.

---

## Phase 1 — Token-Efficient Capture, Region/Window Cropping, Visual Overlays & Frame Deduplication

### Deliverables
- **`src/local-desktop/capture-helpers.js`**:
  - `computeFrameHash(buf)`: Fast 64-bit FNV-1a hex digest for frame deduplication.
  - `clampRegion(region, maxWidth, maxHeight)`: Validates and clamps `{ left, top, width, height }` to image bounds.
  - `computeCaptureViewport({ displayBounds, cropRegion, imageWidth, imageHeight })`: Produces exact bidirectional viewport mapping (`physicalLeft`, `physicalTop`, `physicalWidth`, `physicalHeight`, `imageWidth`, `imageHeight`, `scaleX`, `scaleY`).
  - `buildCaptureOverlaySvg({ width, height, cursor, showGrid })`: Generates a lightweight SVG composite for `sharp` with an optional 10×10 `0..1000` coordinate grid and/or glowing electric-blue cursor ring + crosshair.
- **`src/local-desktop/tools.js` (`screen_capture`)**:
  - New optional parameters: `region`, `activeWindowOnly`, `drawCursor`, `showGrid`, `skipUnchanged`.
  - Records the resulting `CaptureViewport` on the service/adapter (`ctx.setLastCaptureViewport?.(viewport)`) and tracks the last frame hash per target key.
  - When `skipUnchanged: true` and the new frame hash matches the previous capture for that target, omits `__imageBlock` and returns `{ unchanged: true, frameHash, viewport, ... }`.
- **Tests (`tests/local-desktop/desktop.test.js`)**:
  - Unit tests for `computeFrameHash`, `clampRegion`, `computeCaptureViewport`, `buildCaptureOverlaySvg`, and `screen_capture` with `region`, `drawCursor`, `showGrid`, and `skipUnchanged` (dedup hit + change miss).

---

## Phase 2 — Coordinate Spaces, Pre-Flight Batch Validation, `postScreenshot`, `ESC` Kill-Switch, Corner Failsafe & Rate Limiter

### Deliverables
- **`src/local-desktop/input-win32.js`**:
  - Bind `GetAsyncKeyState` from `user32.dll` via `koffi` and expose `isEscapeKeyDown()` on the Win32 backend.
- **`src/local-desktop/input-adapter.js`**:
  - Extend `resolveInputCoordinates()` to support `coordinateSpace: 'image'` (pixels relative to the last captured image via `captureViewport`) and `coordinateSpace: 'normalized_1000'` (`0..1000` Gemini-native coordinates).
  - Store `lastCaptureViewport` on `DesktopInputAdapter` (`setLastCaptureViewport` / `getLastCaptureViewport`).
  - Add `validateBatchSteps(steps, opts)` for pre-flight validation of every step before step 0 runs (coordinates finite/in-range, blocked hotkeys including optional `blockAltF4`, text length and NUL-byte `\0` rejection).
  - Add top-left `(0, 0)` corner failsafe (`FAILSAFE_CORNER`), global `ESC` kill-switch (`USER_ESCAPED`), and rolling 60-second rate limiter (`RATE_LIMIT_EXCEEDED`).
- **`src/local-desktop/input-tools.js`**:
  - Expose `image` and `normalized_1000` in `coordinateSpace` schemas on `desktop_mouse` and `desktop_input_batch`.
  - Run pre-flight batch validation prior to `runBatch`.
  - Make `wait` steps interruptible by both `ctx.signal` and the `ESC` kill-switch.
  - Support optional `postScreenshot` on `desktop_input_batch` (reusing `screen_capture` with frame deduplication) to return the post-action screenshot in the same turn.
- **Tests (`tests/local-desktop/input-adapter.test.js`, `tests/local-desktop/input-tools.test.js`)**:
  - Unit tests covering `image` & `normalized_1000` coordinate resolution, pre-flight batch rejection without partial execution, NUL-byte rejection, optional `Alt+F4` blocking, corner failsafe, `ESC` kill-switch, rate limiter, and `postScreenshot`.

---

## Phase 3 — Pragmatic Native Live HUD Overlay (`koffi` + `worker_threads`)

### Deliverables
- **`src/local-desktop/hud-worker.js`**:
  - Pure BGRA premultiplied-alpha frame renderer (`renderHudFrameBgra(buf, width, height, state)`) drawing:
    - Electric-blue feathered glowing border around the active monitor edges
    - Top-centre translucent dark pill with a compact built-in 5×7 bitmap font (`"LOCAL MCP ACTIVE - PRESS ESC TO STOP"`)
    - Live cursor ring and click ripple indicator
  - Windows `worker_threads` entry point creating a click-through `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` window via `koffi`, updating via `UpdateLayeredWindow` at ~15 fps, polling `GetAsyncKeyState(VK_ESCAPE)` every 16ms, and freeing all GDI handles on exit.
- **`src/local-desktop/hud-overlay.js`**:
  - `DesktopHudController`: manages worker lifecycle, idle auto-hide timer, `notifyActivity()` / `notifyClick()`, `isEscaped()` / `resetEscape()`, and clean no-op fallback on non-Windows platforms.
  - Integrates with `DesktopInputAdapter` so an `ESC` press from the HUD immediately aborts active input and releases held keys/buttons.
- **Tests (`tests/local-desktop/input-adapter.test.js`)**:
  - Deterministic unit tests for `renderHudFrameBgra` (alpha border, pill, cursor ring) and `DesktopHudController` lifecycle (start, activity pulse, ESC abort callback, idle auto-hide, non-Windows no-op).

---

## Phase 4 — Settings Persistence, Dashboard Controls, Service Wiring & Documentation

### Deliverables
- **`src/shared/settings-store.js`, `src/shared/orchestrator.js`, `src/shared/unified-mcp.js`**:
  - Add persisted Local Desktop settings: `hudOverlayEnabled`, `cornerFailsafeEnabled`, `escapeKillSwitchEnabled`, `blockAltF4`, `maxInputActionsPerMinute`.
- **`src/local-desktop/service.js`**:
  - Wire `DesktopHudController`, `captureViewport` propagation, `screen_capture` callback for `desktop_input_batch` `postScreenshot`, and expose HUD/safety state in `getSnapshot()` and `desktop_app_get_state`.
- **`src/local-desktop/dashboard-view.js` & `src/shared/dashboard-routes/desktop-routes.js`**:
  - Add dashboard controls for the new safety & HUD toggles in the Native Desktop Input section (matching existing `.switch` and `font-weight <= 500` invariants).
- **Documentation & Verification**:
  - Update `README.md`, `spec/architecture.md`, and `spec/requirements.md`.
  - Run full `npm run ci` (`build:check`, `check:invariants`, `lint`, `format:check`, `typecheck`, `test:coverage:ci`) and verify `/desktop` visually in headless Chromium.
