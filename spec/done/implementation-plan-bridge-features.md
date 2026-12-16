# Implementation Plan: Tunnel Recovery, OpenAPI/REST Actions, and TUI

This plan covers three feature additions inspired by `Manimaran-tech/bridge`, tailored to `local-mcp`'s existing architecture (Node.js 22+ native ESM, `// @ts-check` + JSDoc, loopback gateway on `127.0.0.1:8932`, loopback dashboard on `127.0.0.1:8933`, `~/.local-mcp/` runtime storage, and `npm run ci`).

---

## Recommended Rollout Order

| Phase | Feature | Effort | Dependencies |
| --- | --- | --- | --- |
| **Phase 1** | Quick-Tunnel Health Probing, Auto-Recovery & Setup Wizard | Low–Medium | Extends `src/shared/cloudflare-manager.js` and `src/shared/tunnel-manager.js` |
| **Phase 2** | OpenAPI / REST Action Endpoints | Medium | Extends `src/shared/gateway-server.js`; reuses auth, policy, and MCP schemas |
| **Phase 3** | Terminal UI (TUI) & Interactive Folder Navigator | Medium–High | Connects to `src/shared/dashboard-server.js` loopback API + Phase 1 tunnel controls |

---

## Phase 1: Quick-Tunnel Health Probing, Auto-Recovery & Setup Wizard

### 1.1 Goal
Prevent silent Cloudflare quick-tunnel drops, recover automatically without manual restarts, and provide a guided CLI wizard for permanent Cloudflare Named Tunnels—without disturbing existing Tailscale Funnel conflict checks (`src/shared/tailscale-manager.js`) or idle auto-off (`src/shared/idle-monitor.js`).

### 1.2 Modules to Add / Update
*   **New:** `src/shared/tunnel-health-monitor.js` — Periodic HTTP liveness prober and state machine for Cloudflare quick tunnels.
*   **New:** `src/shared/tunnel-setup.js` — Interactive CLI wizard for `local-mcp tunnel setup` (Cloudflare Named Tunnels).
*   **Update:** `src/shared/cloudflare-manager.js` — Clean child-process teardown (`SIGTERM` → `SIGKILL`), exponential backoff restart, and manual `regenerate()` method.
*   **Update:** `src/shared/tunnel-manager.js` — Wire health monitor lifecycle, emit tunnel-recovery events, and expose `regenerateTunnel()` and `getHealthStatus()`.
*   **Update:** `src/shared/config.js` & `src/shared/settings-store.js` — Add CLI/env/config options for health probe interval and failure thresholds.
*   **Update:** `src/shared/dashboard-server.js` & `src/shared/shared-dashboard-view.js` — Add loopback-only `POST /api/tunnel/regenerate` endpoint and Overview button/health badge.
*   **Update:** `bin/local-mcp.js` — Add `tunnel setup` subcommand and `--tunnel-health-interval` / `--no-tunnel-health-check` flags.
*   **New:** `tests/tunnel-health.test.js` — Unit and integration tests using a mock probe server and stubbed `cloudflared` process.

### 1.3 Technical Design
*   **Health Probing (Fail-Closed):**
    *   Poll the active `trycloudflare.com` URL at a configurable interval (default `30s`).
    *   Issue a lightweight `HEAD` or `GET` request to a protected gateway route with a `5s` per-probe timeout. An expected `401` (unauthenticated probe) or `200` (with internal probe header/token) confirms end-to-end Cloudflare-to-loopback routing without exposing server internals publicly.
*   **Recovery State Machine:**
    *   States: `STARTING` → `HEALTHY` → `DEGRADED` (1–2 failed probes) → `RECOVERING` (3 consecutive failures) → `HEALTHY` or `FAILED`.
    *   On `RECOVERING`: send `SIGTERM` to the stale `cloudflared` process (escalate to `SIGKILL` after `3s`), wait with exponential backoff + jitter (`2s`, `5s`, `10s`, `30s`, capped at `60s`), and spawn a new quick tunnel.
    *   When a new URL is issued: update the active public URL in `tunnel-manager.js` and `orchestrator.js`, broadcast an SSE update to the dashboard and TUI, trigger a throttled toast via `src/shared/notifier.js`, and write a secret-redacted event to `src/shared/audit-log.js`.
*   **CLI, Env & Config Options:**
    *   `--tunnel-health-interval <seconds>` (default `30`; `0` disables).
    *   `--no-tunnel-health-check` (explicit disable flag).
    *   Env: `LOCAL_MCP_TUNNEL_HEALTH_INTERVAL_MS`.
    *   Config (`~/.local-mcp/config.json`): `tunnel.healthIntervalMs`, `tunnel.maxConsecutiveFailures`.
*   **Named Tunnel Setup Wizard (`node bin/local-mcp.js tunnel setup`):**
    1.  Verify `cloudflared` exists in `PATH` or `~/.local-mcp/bin/` (print platform-specific install instructions if missing).
    2.  Prompt for the Cloudflare Named Tunnel token (masked stdin) and public hostname (e.g., `mcp.example.com`).
    3.  Validate token format and run a short loopback connectivity check.
    4.  Store the tunnel token securely (mode `0600` in `~/.local-mcp/keys.json` or dedicated secret field) and save the hostname + `mode: "named"` in `~/.local-mcp/config.json`.

### 1.4 Verification & Tests
*   Simulate healthy probes, transient single-failure recovery (no restart), 3 consecutive failures triggering restart and new URL emission, backoff timing, manual regeneration, and `--no-tunnel-health-check`.
*   Confirm `keys.json` permissions remain `0600` after `tunnel setup` and tunnel tokens are redacted in `daemon.log` and JSONL audit logs.

---

## Phase 2: OpenAPI / REST Action Endpoints

### 2.1 Goal
Enable non-MCP HTTP clients (such as ChatGPT Custom GPT Actions, Make.com HTTP modules, and custom scripts) to discover and invoke enabled `local-mcp` tools over standard REST while passing through the exact same authentication, policy, ApprovalQueue, and audit pipeline as MCP.

### 2.2 Modules to Add / Update
*   **New:** `src/shared/openapi-generator.js` — Converts live MCP tool definitions (`inputSchema`) into valid OpenAPI 3.1 documents.
*   **New:** `src/shared/rest-router.js` — Handles `GET /<svc>/openapi.json`, `POST /<svc>/call`, and `POST /<svc>/call/<toolName>`.
*   **Update:** `src/shared/gateway-server.js` — Mount `rest-router.js` behind existing auth, rate limiting (`src/shared/rate-limiter.js`), and kill-switch middleware.
*   **Update:** `src/shared/config.js` & `src/shared/settings-store.js` — Add per-service `enableOpenApi` toggle (default `false`) and `--enable-openapi` CLI flag.
*   **Update:** `src/shared/service-dashboard-helpers.js` — Add per-service **Enable OpenAPI / REST Actions** toggle and masked, copyable **OpenAPI Schema URL** in the Connector card.
*   **New:** `tests/openapi-rest.test.js` — Schema validation, auth, policy, and end-to-end tool call tests.

### 2.3 Technical Design
*   **Endpoints on Gateway (`127.0.0.1:8932`):**
    *   `GET /<svc>/openapi.json`: Returns an OpenAPI 3.1 schema for `<svc>` (`browser`, `folder`, `terminal`, or `desktop`).
    *   `POST /<svc>/call/<toolName>`: Invokes a single tool using the JSON request body as `arguments` (dedicated path + `operationId` per tool for Custom GPT / OpenAPI client compatibility).
    *   `POST /<svc>/call`: Generic fallback accepting `{ "tool": "<toolName>", "arguments": { ... } }` for lightweight scripting.
*   **Dynamic Schema Generation:**
    *   Read the live tool list from each registered service plugin (`src/shared/service-plugin.js`) and map `name`, `description`, and JSON Schema `inputSchema` into OpenAPI 3.1 `paths` and `requestBody`.
    *   Set `servers[0].url` dynamically to the active public tunnel URL (or the loopback gateway address `127.0.0.1:8932` when running with `--no-funnel`).
    *   Dynamically omit tools disabled under **Per-Tool Access** or blocked by **Read-Only Mode**.
*   **Security Parity (Strict Fail-Closed):**
    *   **Opt-in only:** Return `404` when `enableOpenApi` is disabled for a service.
    *   **Auth & scopes:** Require valid Bearer token (`Authorization: Bearer lmcp_…` or OAuth 2.1 token) or scoped URL token on **both** `/openapi.json` and `/call` routes, using `src/shared/keyring-store.js` constant-time SHA-256 checks and `src/shared/rate-limiter.js`.
    *   **Unified policy enforcement:** Route every `/call` through the same checks as `/<svc>/mcp`:
        *   Kill Switch (`503 Service Unavailable`)
        *   Read-Only Mode (`403 Forbidden` on mutating tools)
        *   Per-Tool Access (`403 Forbidden` on disabled tools)
        *   Service guardrails (`ssrf-guard.js`, `mount-manager.js`, `secret-guard.js`, terminal shell allowlist, desktop screen-capture opt-in)
        *   `src/shared/approval-queue.js` (hold until approved/denied or timed out; `403` on denial, `504` on timeout)
        *   `src/shared/audit-log.js` (tagged with `transport: "rest"`).

### 2.4 Verification & Tests
*   Validate generated JSON against OpenAPI 3.1 required fields (`openapi`, `info`, `servers`, `paths`, `components.securitySchemes`).
*   Confirm unauthenticated requests to `/<svc>/openapi.json` and `/<svc>/call` return `401`, and wrong-scope tokens return `403`.
*   Confirm disabled tools and mutating tools in Read-Only Mode are omitted from `/openapi.json` and rejected with `403` on `/call`.
*   Confirm Kill Switch returns `503` and ApprovalQueue holds and resolves REST calls identically to MCP calls.

---

## Phase 3: Terminal UI (TUI) & Interactive Folder Navigator

### 3.1 Goal
Provide a fast, terminal-native control panel and live workspace folder picker for headless, SSH, or keyboard-driven workflows—backed by the existing loopback dashboard API (`127.0.0.1:8933`) so it works both at startup (`--tui`) and when attaching to a running daemon.

### 3.2 Modules to Add / Update
*   **New:** `src/shared/tui/index.js` — Main TUI lifecycle, raw-mode keyboard loop, terminal resize handling, and clean screen teardown.
*   **New:** `src/shared/tui/client.js` — Loopback-only HTTP + SSE client connecting to `127.0.0.1:8933`.
*   **New:** `src/shared/tui/views/overview.js` — Service health, tunnel status, and quick controls.
*   **New:** `src/shared/tui/views/folder-navigator.js` — Interactive directory browser and live mount switcher with safety blocklist.
*   **New:** `src/shared/tui/views/review.js` — Session file change summary (`+added / -removed`), inline diff viewer, and 1-key rollback backed by `src/local-folder/snapshot-store.js`.
*   **New:** `src/shared/tui/views/approvals.js` — Live ApprovalQueue viewer with `[Y]` approve / `[N]` deny and countdown timers.
*   **New:** `src/shared/tui/views/logs.js` — Live tail of secret-redacted audit logs with basic filtering.
*   **Update:** `src/shared/dashboard-server.js` & `src/local-folder/mount-manager.js` — Ensure loopback-only endpoints exist for live mount updates (`POST /api/folder/mounts`) and session diff/snapshot listing (`GET /api/folder/snapshots`, `POST /api/folder/snapshots/:id/rollback`).
*   **Update:** `bin/local-mcp.js` — Add `tui` subcommand plus `--tui` and `--pick-folder` flags on `start`.
*   **New:** `tests/tui-folder-navigator.test.js` & `tests/tui-state.test.js` — Path-guard and view-model rendering tests.

### 3.3 Technical Design
*   **Zero-Native-Addon Rendering:**
    *   Use Node's built-in `node:readline`, `process.stdin.setRawMode(true)`, and standard ANSI escape sequences (alternate screen buffer `\x1b[?1049h`, cursor positioning, box drawing) to keep cross-platform CI (Ubuntu + Windows) clean and dependency-free.
    *   Fall back gracefully to standard console output when `!process.stdout.isTTY` or `--daemon` is set.
*   **CLI Entrypoints:**
    *   `node bin/local-mcp.js start --tui`: Start services and open the TUI in the foreground.
    *   `node bin/local-mcp.js tui`: Attach to an already-running `local-mcp` daemon via `127.0.0.1:8933`.
    *   `node bin/local-mcp.js start --pick-folder`: Launch the Folder Navigator first to confirm or add mounts before starting.
*   **Core Keybindings & Panels:**
    *   **Top Status Bar:** Active tunnel type & URL (masked by default; `[U]` reveal for 30s, `[C]` copy to clipboard via `clipboardy`), `[P]` Kill Switch toggle, `[R]` Regenerate Quick Tunnel, `[Q]` detach/quit.
    *   **`[1]` Overview:** Per-service status (`/browser`, `/folder`, `/terminal`, `/desktop`), Read-Only state, active tool count, and pending approval badge.
    *   **`[2]` Approvals:** Pending tool calls with service, tool name, arguments preview, and remaining timeout; `[Y]` approve, `[N]` deny.
    *   **`[3]` Review & Undo:** Session edits from `src/local-folder/snapshot-store.js` showing `+added / -removed` counts; `Enter` opens unified diff; `[Z]` rolls back the selected snapshot.
    *   **`[4]` Logs:** Streaming audit log entries (`[E]` errors only, `[A]` all).
    *   **`[D]` Folder Navigator:**
        *   Navigate directories (`↑`/`↓`, `Enter` open, `Backspace` parent, `Space` toggle mount, `S` save mounts).
        *   Applies mount changes live via `POST /api/folder/mounts` on `127.0.0.1:8933` without restarting the gateway or changing the tunnel URL.
        *   **Safety Blocklist:** Block mounting filesystem roots (`C:\`, `/`), OS system paths (`C:\Windows`, `C:\Program Files`, `/etc`, `/usr`, `/System`), `~/.local-mcp`, and the raw user home directory unless an explicit override flag is passed.

### 3.4 Verification & Tests
*   Test the Folder Navigator safety blocklist on both Windows (`C:\`, `C:\Windows\System32`, UNC paths, symlinks) and POSIX (`/`, `/etc`, `/root`, `~/.local-mcp`).
*   Test view-model rendering (masked/revealed URLs, approval state transitions, diff formatting) by stripping ANSI codes via `strip-ansi` and asserting plain-text output.
*   Confirm `local-mcp tui` exits cleanly with a helpful message when no daemon is running on `127.0.0.1:8933`, and restores terminal state (`\x1b[?1049l`, cursor visible) on `SIGINT`/`SIGTERM`.

---

## Documentation & CI Checklist (Every Phase)
*   Update `spec/requirements.md`, `spec/architecture.md`, and `spec/task.md` alongside each phase.
*   Update `README.md` (Features, CLI Reference, Security Model) and `node bin/local-mcp.js help`.
*   Run `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test`) and commit each phase separately.
