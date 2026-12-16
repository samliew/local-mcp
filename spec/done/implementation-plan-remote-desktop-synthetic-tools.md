# Implementation Plan: Synthetic & Operator-Interaction Tools for Local Desktop (MeshCentral)

This plan adds **9 synthetic and operator-interaction MCP tools** to `Local Desktop`'s MeshCentral integration (`src/local-desktop/`), built on `local-mcp`'s existing architecture (Node.js 22+ native ESM, `// @ts-check` + JSDoc, `zod`, `ssrf-guard.js`, `ApprovalQueue`, `LlmProviderRouter`, and zero new npm dependencies).

---

## Dependency Analysis (`spec/rules.md` Compliance)

*   **Zero new npm dependencies.** All 9 tools reuse the installed `meshcentral` (`meshctrl.js`, v1.3.1), `zod`, `src/shared/ssrf-guard.js`, `src/shared/approval-queue.js`, `src/shared/task-agent-runner.js`, and Node.js 22 built-ins (`node:crypto`, `node:url`).

---

## Tool Matrix & Policy Summary

| Phase | Tool Name | Category | Scope | Read-Only | ApprovalQueue | Backing Primitives |
| --- | --- | --- | --- | --- | --- | --- |
| **2** | `remote_desktop_revoke_all` | `write` (`readOnlyAllowed: true`) | `desktop:write` | **Allowed** (kill switch) | No | `MeshCtrlClient.revokeAllShares()` |
| **2** | `remote_desktop_inspect_host` | `read` | `desktop:read` | Allowed | No | `ServerInfo`, `DeviceInfo --json`, `listShares`, `inspectMeshCentralWebCert()`, redacted logs |
| **2** | `remote_desktop_events` | `read` | `desktop:read` | Allowed | No | `ListEvents --id <nodeId> --json` + redacted `MeshCentralManager.getLogs()` |
| **2** | `remote_desktop_handoff` | `write` | `desktop:write` | Blocked | **Required** | Optional `window_focus` + `DeviceToast` + `DeviceSharing` (short-lived 5–60 min link) |
| **3** | `remote_desktop_message` | `write` | `desktop:write` | Blocked | No | `DeviceMessage --id <nodeId> --msg --title --timeout` |
| **3** | `remote_desktop_open_url` | `write` | `desktop:write` | Blocked | **Required** | `validateOutboundUrl()` (`ssrf-guard.js`) + `DeviceOpenUrl --id <nodeId> --openurl` |
| **3** | `remote_desktop_power` | `write` (**opt-in OFF by default**) | `desktop:write` | Blocked | **Required** | `DevicePower --id <nodeId> --sleep` (optional `--reset`/`--off` behind separate opt-in) |
| **4** | `remote_desktop_guided_handoff` | `write` (`isTaskAgentTool: true`) | `desktop:write` | Blocked | **Required** | `screen_capture` + `runSingleLlmTurn` (vision) + `DeviceToast` + `DeviceSharing` |
| **4** | `remote_desktop_diagnose` | `read` (`isTaskAgentTool: true`) | `desktop:read` | Allowed | No | `remote_desktop_inspect_host` + `ListEvents` + logs + `runSingleLlmTurn()` |

**Permanently excluded:** `shell`, `runcommand`, `upload`, and `download` remain excluded from `remote_desktop_*` so command execution stays in `Local Terminal` and file access stays in `Local Folder`.

---

## Rollout Order

| Phase | Scope | Primary Files |
| --- | --- | --- |
| **Phase 1** | Extend `MeshCtrlClient` with verified v1.3.1 CLI wrappers | `src/local-desktop/meshctrl-client.js` |
| **Phase 2** | 4 zero-LLM combo tools (`revoke_all`, `inspect_host`, `events`, `handoff`) | `src/local-desktop/remote-desktop-tools.js`, `src/local-desktop/service.js` |
| **Phase 3** | 3 safe operator-interaction tools (`message`, `open_url`, opt-in `power`), visibility/audit hooks & settings/UI guardrails | `src/local-desktop/remote-desktop-tools.js`, `src/local-desktop/service.js`, `src/shared/settings-store.js`, `src/local-desktop/dashboard-view.js` |
| **Phase 4** | 2 LLM Task Agent tools (`guided_handoff`, `diagnose`) | `src/local-desktop/task-agent.js`, `src/local-desktop/service.js` |
| **Phase 5** | Telemetry, OpenAPI parity, unit/security tests, docs & `npm run ci` | `tests/local-desktop/remote-desktop-synthetic.test.js`, `tests/local-desktop/meshcentral-dashboard.test.js`, `README.md`, `spec/` |

---

## Phase 1: `MeshCtrlClient` Extensions (`src/local-desktop/meshctrl-client.js`)

Add five host-pinned methods (all invoking `meshctrl.js` with `shell: false`, isolated `cwd`, and `redactMeshCentralLog()` error scrubbing):

1.  **`getDeviceInfo({ signal })`**
    *   Resolves the local host via `resolveLocalHostNode({ requireOnline: false, signal })`.
    *   Runs `DeviceInfo --id <nodeId> --json` (verified in `meshctrl.js` lines 841 and 1779).
    *   Handles MeshCtrl's plain-text `Invalid device id` fallback gracefully and returns structured JSON (OS, last connect time, network summary, hardware info).
2.  **`listEvents({ limit = 25, signal })`**
    *   Resolves the local host via `resolveLocalHostNode({ requireOnline: false, signal })`.
    *   Clamps `limit` to `1–100` and runs `ListEvents --id <nodeId> --limit <limit> --json` (verified in `meshctrl.js` lines 520, 1455, and 2164).
    *   Handles empty, `none`, or plain-text `Invalid device id` output gracefully without throwing JSON parse errors, redacts every event's `msg` field with `redactMeshCentralLog()`, and returns compact objects (`time`, `etype`, `action`, `userid`, `msg`).
3.  **`sendMessage({ message, title, timeoutMs, signal })`**
    *   Resolves the local host via `resolveLocalHostNode({ requireOnline: true, signal })`.
    *   Runs `DeviceMessage --id <nodeId> --msg <message> --title <title> --timeout <timeoutMs>` (verified in `meshctrl.js` lines 1109 and 2019; accepts plain-text CLI output).
    *   Strips NUL/control characters, caps `message` at `1000` chars and `title` at `120` chars, and restricts `timeoutMs` strictly to `5_000–300_000` ms (default `120_000`; `0` is omitted because MeshCtrl v1.3.1 treats `0` as falsy and silently falls back to `120000`).
4.  **`openUrl({ url, signal })`**
    *   Resolves the local host via `resolveLocalHostNode({ requireOnline: true, signal })`.
    *   Runs `DeviceOpenUrl --id <nodeId> --openurl <url>` (verified in `meshctrl.js` lines 1097 and 2015; accepts plain-text CLI output).
5.  **`sendPowerAction({ action, signal })`**
    *   Resolves the local host via `resolveLocalHostNode({ requireOnline: true, signal })`.
    *   Maps strictly from an allowlist (`sleep` -> `--sleep`, `reset` -> `--reset`, `off` -> `--off`; verified in `meshctrl.js` lines 982 and 1823; accepts plain-text CLI output). Never exposes Intel AMT or Wake-on-LAN flags.
6.  *Reuse existing:* `revokeAllShares({ signal })` is already implemented in `MeshCtrlClient` and is called directly by `remote_desktop_revoke_all`.

---

## Phase 2: Zero-LLM Combo Tools (`src/local-desktop/remote-desktop-tools.js`)

Update `createRemoteDesktopTools(deps)` to accept optional `getToolsMap`, `getDisabledTools`, and `buildContext` hooks from `LocalDesktopService` (so `remote_desktop_handoff` can check if `window_focus` is disabled and optionally invoke it), and register four tools:

1.  **`remote_desktop_revoke_all`** (`category: 'write'`, `readOnlyAllowed: true`, `requiredScope: 'desktop:write'`)
    *   **Input:** Empty strict Zod schema (`{}`).
    *   **Behaviour:** Calls `assertMeshCentralRunning()`, executes `client.revokeAllShares({ signal })` (falling back to `manager.revokeAllActiveShares()` on transient error, populating `nodeId` from `manager.getSnapshot().localNodeId ?? ''`), and returns `{ ok: true, nodeId, revoked }`.
    *   **Policy:** Remains visible and callable in MCP, Dashboard Per-Tool Access, and OpenAPI even when Read-Only Mode is ON.
2.  **`remote_desktop_inspect_host`** (`category: 'read'`, `requiredScope: 'desktop:read'`)
    *   **Input:** `{ includeRecentLogs?: boolean, logLimit?: number (1–50, default 10) }`.
    *   **Behaviour:** Runs `getServerInfo()`, `getDeviceInfo()`, `listShares()` (metadata only), `manager ? inspectMeshCentralWebCert(manager.getPaths()) : null`, and `manager ? manager.getLogs().slice(-logLimit) : []` in parallel with per-call `.catch()` isolation and null-safe `manager` guards so a partial failure or client-only test harness never throws.
    *   **Output:** `{ state, enabled, port, lanUrl, localNodeId, agentEnrolled, agentOnline, tls, deviceInfo, activeShareCount, shares, recentLogs, lastError }`.
3.  **`remote_desktop_events`** (`category: 'read'`, `requiredScope: 'desktop:read'`)
    *   **Input:** `{ limit?: number (1–100, default 25), includeProcessLogs?: boolean (default true) }`.
    *   **Behaviour:** Fetches redacted `ListEvents` for this host's node and optionally appends recent redacted `manager?.getLogs() ?? []` (null-safe when no `MeshCentralManager` is attached).
4.  **`remote_desktop_handoff`** (`category: 'write'`, `requiredScope: 'desktop:write'`)
    *   **Input:**
        *   `reason` (`string`, required, 1–300 chars) — shown in the desktop toast and the `ApprovalQueue` prompt.
        *   `guestName` (`string`, optional, default `"Local MCP Handoff"`).
        *   `durationMinutes` (`integer`, 5–60, default `15` — intentionally shorter than `share_create`'s 60-minute default).
        *   `interactive` (`boolean`, default `true`), `fileSharing` (`boolean`, default `false` — least privilege for quick handoffs), `consent` (`'notify' | 'prompt'`, default from settings).
        *   `windowId` / `windowTitle` (optional) — validated in `remote_desktop_handoff`'s Zod schema (matching `window_focus`'s safe ID/title constraints) to focus the blocking window before notifying the operator.
    *   **Behaviour:**
        1.  Rejects immediately if Read-Only Mode is ON or MeshCentral is not running.
        2.  Requires `ctx.requestApproval('remote_desktop_handoff', { reason, durationMinutes, interactive, fileSharing, consent })` **before** focusing windows, sending a toast, or creating a share link (fail closed if `ctx.requestApproval` is unavailable).
        3.  Optionally calls `window_focus` if `windowId`/`windowTitle` is passed and `window_focus` is not disabled, mapping `{ id: args.windowId, title: args.windowTitle }` and passing `{ ...ctx, requestApproval: undefined }` so the operator is not prompted a second time (best-effort; never aborts handoff if focus fails).
        4.  Sends `client.sendToast({ title: 'Human Handoff Requested', message: reason })` (best-effort).
        5.  Calls `client.createShare(...)` and returns `{ shareId, url, expiresAt, nodeId, reason, focusedWindow, toastSent }`.
    *   **Security:** Request arguments and error messages are redacted automatically in `AuditLog` (the bearer share `url` is returned only to the authorized MCP caller, matching `remote_desktop_share_create`).

---

## Phase 3: Safe Operator-Interaction Tools & Guardrails

### 3.1 Settings Guardrails (`src/shared/settings-store.js`)
Extend `MeshCentralSettings` and `mergeMeshCentralSettings()` (both `base` normalization and `patch` merging, plus `/api/desktop/settings` handling) with two safe-by-default opt-in flags:
*   `allowPowerActions: false` — gates `remote_desktop_power` (`sleep`).
*   `allowDestructivePower: false` — gates `reset` (reboot) and `off` (shutdown) even when `allowPowerActions` is ON.

### 3.2 Three New Tools & Service Hooks (`src/local-desktop/remote-desktop-tools.js`, `src/local-desktop/service.js`)
1.  **`remote_desktop_message`** (`category: 'write'`, `requiredScope: 'desktop:write'`)
    *   **Input:** `{ message: string (1–1000), title?: string (1–120, default 'Local MCP'), timeoutMs?: integer (5000–300000, default 120000) }`.
    *   **Policy:** Blocked in Read-Only Mode; calls `client.sendMessage()`.
2.  **`remote_desktop_open_url`** (`category: 'write'`, `requiredScope: 'desktop:write'`)
    *   **Input:** `{ url: string (1–2048), reason?: string (1–200) }`.
    *   **Security validation (before approval and before `meshctrl.js`):**
        *   Parse with `new URL(url)`. Allow strictly `http:` and `https:`; reject `file:`, `javascript:`, `data:`, `ms-msdt:`, and any embedded `username`/`password` credentials.
        *   Run `await validateOutboundUrl(url)` from `src/shared/ssrf-guard.js` to block loopback (`127.0.0.1`), RFC 1918 LAN, link-local/cloud metadata (`169.254.169.254`), `.ts.net`, and `.internal`/`.local` targets via async DNS resolution.
    *   **Approval & Audit Redaction:**
        *   Requires `ctx.requestApproval('remote_desktop_open_url', { url: parsed.origin + parsed.pathname, reason })` (fail closed if `ctx.requestApproval` is unavailable; strips query params from the approval summary to avoid leaking tokens).
        *   Override `_sanitizeAuditArgs(toolName, args)` on `LocalDesktopService` (using the existing `McpServiceBase` / `RestRouter` hook) to strip query strings and embedded credentials from `args.url` for `remote_desktop_open_url` so tokens never leak into `AuditLog`, SQLite `args_payload`, or live SSE.
    *   **Execution:** Calls `client.openUrl({ url })` and returns `{ ok: true, nodeId, origin: parsed.origin }`.
3.  **`remote_desktop_power`** (`category: 'write'`, `requiredScope: 'desktop:write'`)
    *   **Input:** `{ action: z.enum(['sleep', 'reset', 'off']), reason: string (1–200), confirmAction: z.enum(['sleep', 'reset', 'off']) }`.
    *   **Guardrails & Visibility:**
        *   Override `_isToolVisible(tool, grantedScopes)` in `LocalDesktopService` to hide `remote_desktop_power` from `tools/list` and `GET /desktop/openapi.json` whenever `!this._getMeshCentralSettings().allowPowerActions`.
        *   Rejects if `action !== confirmAction`.
        *   Rejects if Read-Only Mode is ON.
        *   Rejects if `settings.allowPowerActions !== true`.
        *   Rejects `reset` or `off` unless `settings.allowDestructivePower === true`.
        *   Always requires `ctx.requestApproval('remote_desktop_power', { action, reason })` (fail closed if `ctx.requestApproval` is unavailable).
        *   Invokes `client.sendPowerAction({ action })`.

### 3.3 Dashboard UI (`src/local-desktop/dashboard-view.js`)
*   All `remote_desktop_*` tools automatically populate inside `#sec-desktop-meshcentral`'s **Per-Tool Access** block (already filtered by `t.name.startsWith('remote_desktop_')`; note in descriptions that `remote_desktop_guided_handoff` and `remote_desktop_diagnose` also require an active Task Agent LLM provider).
*   Pass `blockedTools` to `renderToolTogglesHtml()` inside `#sec-desktop-meshcentral`: include `'remote_desktop_power'` when `!mcSettings.allowPowerActions` (mirroring how `screen_capture` is blocked when `allowScreenCapture` is OFF).
*   Add **Allow Remote Power Actions (Sleep)** and **Allow Reboot / Shutdown** toggles inside `#sec-desktop-meshcentral` with `data-no-autosave="true"` (avoiding an autosave race before confirmation) and `.danger-state` styling when ON:
    *   Enabling (`false -> true`) prompts with `window.lmcpConfirm` (reverting `checkbox.checked = false` on cancel) and sends `POST /api/desktop/settings` on confirm.
    *   Disabling (`true -> false`) saves immediately via `POST /api/desktop/settings` without a confirmation modal (and disabling **Allow Remote Power Actions (Sleep)** also locks/unchecks **Allow Reboot / Shutdown**).
    *   When **Allow Remote Power Actions (Sleep)** is OFF, render **Allow Reboot / Shutdown** as `disabled` (with tooltip explaining sleep power actions must be enabled first) so it cannot be toggled on independently.

---

## Phase 4: LLM-Powered Task Agent Tools (`src/local-desktop/task-agent.js`)

Pass `getMeshCentralManager`, `getMeshCtrlClient`, and `getMeshCentralSettings` into `createDesktopTaskAgentTools(deps)` from `src/local-desktop/service.js` and add two tools (`isTaskAgentTool: true` — automatically hidden when no LLM provider is available):

1.  **`remote_desktop_guided_handoff`** (`category: 'write'`, `requiredScope: 'desktop:write'`)
    *   **Input:** `{ context?: string (max 300), screen?: string, durationMinutes?: integer (5–60, default 15), interactive?: boolean (default true), fileSharing?: boolean (default false) }`.
    *   **Flow:**
        1.  Checks Read-Only Mode, `desktop:write` scope, `screen_capture` enabled, `Allow Screen Capture` enabled, and MeshCentral running + local agent online.
        2.  Captures the screen via `screen_capture` (`format: 'jpeg'`, reading `captureRes.__imageBlock`) and calls `runSingleLlmTurn(..., { preferVision: true })` to identify the visible blocker in 1–2 concise sentences (`{ blocker, suggestedAction }`) without returning raw image bytes.
        3.  Calls `ctx.requestApproval('remote_desktop_guided_handoff', { durationMinutes, interactive, fileSharing, summary, suggestedAction })` (fail closed if `ctx.requestApproval` is unavailable, placing `durationMinutes`/`interactive`/`fileSharing` first and capping `summary`/`suggestedAction` lengths so the 200-char `argsSummary` limit in `LocalDesktopService._buildToolContext()` does not clip them).
        4.  Sends a `DeviceToast` with the summary (best-effort, capturing `toastSent`) and mints a short-lived share link via `client.createShare({ ..., fileSharing: args.fileSharing ?? false })`.
        5.  Returns `{ summary, suggestedAction, shareId, url, expiresAt, nodeId, toastSent, activeWindow, providerId, model }`.
2.  **`remote_desktop_diagnose`** (`category: 'read'`, `requiredScope: 'desktop:read'`)
    *   **Input:** `{ question?: string (max 300, default 'Diagnose MeshCentral health, agent connectivity, and TLS status.') }`.
    *   **Flow:**
        1.  Collects `MeshCentralManager.getSnapshot()`, `inspectMeshCentralWebCert()`, recent redacted `MeshCentralManager.getLogs().slice(-40)`, and (when running) `listDevices()` + `listEvents({ limit: 15 })`.
        2.  Scrubs the combined bundle with `redactMeshCentralLog()` and `sanitizeToolOutputForLlm(..., 12_000)`.
        3.  Calls `runSingleLlmTurn()` requesting structured JSON (`{ healthy: boolean, summary: string, probableCause: string | null, recommendedSteps: string[] }`) and parses `resp.text` via `parseJsonFromLlmText()` with a safe prose fallback if non-JSON is returned.
        4.  Returns the parsed diagnosis alongside `providerId`, `model`, and raw non-secret status metadata (`state`, `agentOnline`, `tlsTrusted`).

---

## Phase 5: Telemetry, OpenAPI, Tests & Verification

1.  **Telemetry (`src/local-desktop/service.js`):**
    *   Track `remoteHandoffsCreated`, `remoteMessagesSent`, `remoteUrlsOpened`, and `remotePowerActions` in `LocalDesktopService._telemetry`, update `getTelemetry()`'s `@returns` JSDoc (`// @ts-check`), update `_onToolExecuted(tool, result)` to inspect `result`, increment `remoteSessionsCreated` on `remote_desktop_handoff` and `remote_desktop_guided_handoff`, and increment `remoteToastsSent` when `result?.toastSent === true`.
2.  **OpenAPI Read-Only Parity (`src/shared/openapi-generator.js` & `src/local-desktop/remote-desktop-tools.js`):**
    *   Verify `remote_desktop_revoke_all` (marked `readOnlyAllowed: true`) remains listed in `GET /desktop/openapi.json` and callable at `POST /desktop/call/remote_desktop_revoke_all` while Read-Only Mode is ON, and verify `remote_desktop_power` is omitted from `GET /desktop/openapi.json` while `allowPowerActions` is OFF.
3.  **Unit & Security Tests (`tests/local-desktop/remote-desktop-synthetic.test.js` & `tests/local-desktop/meshcentral-dashboard.test.js`):**
    *   **Host pinning & redaction:** Verify `getDeviceInfo`, `listEvents`, `sendMessage`, `openUrl`, and `sendPowerAction` reject foreign-only devices and scrub secrets/tokens from outputs and errors.
    *   **Combo tools:** Verify `remote_desktop_revoke_all` works in Read-Only mode (MCP + OpenAPI + Dashboard toggles), `remote_desktop_inspect_host` handles partial sub-call failures and null `manager`, and `remote_desktop_handoff` requires `ApprovalQueue`, caps duration at 60 min, validates and maps `windowId`/`windowTitle` to `window_focus`, sends toast, and redacts bearer URLs from audit logs.
    *   **URL & Power security:** Verify `remote_desktop_open_url` blocks `file:`, `javascript:`, loopback (`127.0.0.1`), cloud metadata (`169.254.169.254`), and embedded credentials before `ApprovalQueue`, and strips query params via `_sanitizeAuditArgs()`; verify `remote_desktop_power` is hidden from `tools/list` and OpenAPI while `allowPowerActions` is OFF, requires matching `confirmAction`, blocks `reset`/`off` unless `allowDestructivePower` is ON, and enforces `ApprovalQueue`.
    *   **Task Agent tools:** Verify `remote_desktop_guided_handoff` runs vision summary before `ApprovalQueue` and aborts cleanly on denial without creating a share; verify `remote_desktop_diagnose` redacts login keys/tokens before sending context to `LlmProviderRouter`.
4.  **Docs & CI Gate:**
    *   Update `README.md`, `spec/architecture.md`, `spec/requirements.md`, `spec/task.md`, and `spec/context.md`.
    *   Run `npm run build`, `npm run format`, and `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test`) and verify zero errors.

---

## Audit Findings & Remediation Plan (2026-12-16)

All 5 implementation phases above were verified complete against the codebase (committed in `00137` and hardened in `00142`–`00144`), with `npm run build:check`, `npm run lint`, `npm run format:check`, `npm run typecheck` (173 files), and `tests/local-desktop/*.test.js` (35/35 tests) passing. Two remaining issues were identified for remediation.

### Finding 1: Post-Approval Policy Re-Check Gap (TOCTOU) — Medium

*   **Affected files & tools:**
    *   `src/local-desktop/remote-desktop-tools.js` (`remote_desktop_share_create`, `remote_desktop_handoff`, `remote_desktop_open_url`, `remote_desktop_power`)
    *   `src/local-desktop/task-agent.js` (`remote_desktop_guided_handoff`)
*   **Issue:** `Read-Only Mode`, MeshCentral running state, and (for `remote_desktop_power`) `allowPowerActions` / `allowDestructivePower` are checked before `await requestApproval(...)`, but are not re-validated after the approval resolves. If an operator enables Read-Only Mode, stops MeshCentral, or disables power actions while an approval prompt is pending, approving the prompt can still execute the mutating action.
*   **Remediation:**
    1.  In `src/local-desktop/remote-desktop-tools.js`, re-check `ctx.getDesktopSecurity().readOnly` and `assertMeshCentralRunning(deps.getManager())` immediately after `decision.approved` in `remote_desktop_share_create`, `remote_desktop_handoff`, `remote_desktop_open_url`, and `remote_desktop_power`.
    2.  In `remote_desktop_power`, re-read `mergeMeshCentralSettings(deps.getSettings(), DEFAULT_MESHCENTRAL_SETTINGS)` after approval and re-verify `allowPowerActions` (and `allowDestructivePower` for `reset` and `off`) before calling `client.sendPowerAction(...)`.
    3.  In `src/local-desktop/task-agent.js` (`remote_desktop_guided_handoff`), re-check `deps.getReadOnly()` and MeshCentral enabled/running state immediately after `requestApproval(...)` resolves (matching the post-LLM re-check pattern already used in `clipboard_transform`).

### Finding 2: Missing Explicit OpenAPI Parity Assertion & TOCTOU Tests — Low

*   **Affected file:** `tests/local-desktop/remote-desktop-synthetic.test.js`
*   **Issue:** Test 3C checks `svc.listActiveTools()` omits `remote_desktop_power` while `allowPowerActions` is `false`, but does not explicitly call `generateOpenApiSpec()` to verify Phase 5.2 OpenAPI parity. There are also no regression tests for post-approval policy changes (Finding 1).
*   **Remediation:**
    1.  In Test 3C of `tests/local-desktop/remote-desktop-synthetic.test.js`, add `generateOpenApiSpec()` assertions verifying `/desktop/call/remote_desktop_power` is absent while `allowPowerActions` is `false` and present once enabled.
    2.  Add unit tests in `tests/local-desktop/remote-desktop-synthetic.test.js` that toggle Read-Only Mode ON (and disable `allowPowerActions` / `allowDestructivePower` for `remote_desktop_power`) while an `ApprovalQueue` prompt is pending, approve the prompt, and assert the call rejects without invoking `MeshCtrlClient`.

### Verification Gate

1.  Apply the fixes in `src/local-desktop/remote-desktop-tools.js`, `src/local-desktop/task-agent.js`, and `tests/local-desktop/remote-desktop-synthetic.test.js`.
2.  Run `npm run format` and `npm run ci` (`build:check`, `lint`, `format:check`, `typecheck`, `test`) and confirm zero errors.

