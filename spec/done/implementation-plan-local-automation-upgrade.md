# Local Automation Upgrade Plan

**Mode:** Read-only audit across `src/local-automation/**`, `src/shared/approval-queue.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, `src/shared/service-dashboard-helpers.js`, `src/shared/client/service-dashboard-client.js`, and `tests/local-automation/**` (`v3.4.0` @ `00563`, `13a13d8`). Only this plan file is written.

## Executive Summary & Baseline

- **Baseline test run:** `node --test --experimental-test-coverage --test-coverage-include='src/local-automation/**' tests/local-automation/*.test.js`
  - **Node:** `v22.24.0` | **Exit:** `0` — **42 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** across **8 suites** in **2,487.28 ms** (~2.49 s).
  - **Aggregate coverage:** **92.98% lines / 66.98% branches / 85.12% functions**.
  - **Lowest files (L / B / F):** `dashboard-view.js` (99.92 / **36.64** / 89.47), `event-trigger-manager.js` (**77.62 / 52.78 / 73.33**), `dag-layout.js` (99.48 / **65.00** / 100), `tools.js` (95.19 / **65.17** / 95.83), `scheduler.js` (**81.40 / 67.69** / 81.25), `workflow-runner.js` (92.49 / **71.08** / 78.13).
  - **Highest files:** `cron-describe.js` (100 / 88.89 / 100), `schema.js` (96.54 / 85.29 / 100), `template-engine.js` (93.92 / 76.64 / 100), `workflow-store.js` (94.67 / 72.60 / 100), `webhook-trigger.js` (88.16 / 73.48 / 83.33).
- **Top risks (merged across Tracks A–D):**
  1. **Event-trigger & unattended-write bypasses:** `_handleFileWatch` ignores `trig.glob` and `trig.events`, `_handleFileWatch` and `_handleDownload` skip `_isReadOnly()`, `service.js:160-168` does not block unattended write steps when `allowUnattendedWrite !== true` and mislabels event-triggered runs as `trigger: 'manual'` (`event-trigger-manager.js:82-120`, `service.js:160-169`).
  2. **Approval TOCTOU, missing `clientIp`, and remote-caller visibility leaks:** `automation_workflow_create/update/delete` and `automation_webhook_configure` miss post-approval `isEffectiveReadOnly()` (and existence-on-create) re-checks and omit `clientIp` when calling `requireApproval` (`tools.js:241, 364-479`, `service.js:217-221`). `automation_workflow_history`, `automation_schedule_list/toggle`, `automation_workflow_delete`, `automation_open_panel`, and `automation_app_get_state` skip `isTargetAllowedForCaller` (`tools.js:183-319, 425-438`).
  3. **Input-type & webhook replay gaps:** `resolveInputs()` never validates declared input types before steering granted write steps (`workflow-runner.js:267-289`, `approval-queue.js:297-309`), and `requireTimestamp` defaults to `false` allowing replay after TTL/eviction when `X-LMCP-Timestamp` is omitted (`webhook-trigger.js:207-234, 322-324`, `schema.js:76`).
  4. **Silent contract mismatches & unimplemented schema fields:** `CronScheduler.listSchedules()` returns `enabled`/`workflowEnabled`/`nextRunAt`, while both dashboard and MCP App read `s.active`/`s.nextRun` so every schedule always renders `Paused` / `—` (`scheduler.js:324-341`, `dashboard-view.js:229-234`, `mcp-app/app.js:130`). `WorkflowStepSchema` accepts `onErrorStepId`, `retryBackoffMs`, and `forEach`, but `WorkflowRunner` ignores all three (`schema.js:48-57`, `workflow-runner.js:517-686`).
  5. **Low branch coverage on core surfaces:** `dashboard-view.js` (36.64% B), `event-trigger-manager.js` (52.78% B), `scheduler.js` (67.69% B), and `tools.js` (65.17% B); key webhook (`429`/`413`/`401`/`sync: true` `200`/async `500`) and runner fail-closed paths lack direct unit tests in `tests/local-automation/`.

## Assumptions & Resolved Defaults

- **Resolved defaults (non-blocking):**
  - Use only built-in Node 22+ APIs (`path.matchesGlob`, `node:timers/promises`, `node:fs/promises`) and already-installed repo packages (`croner`, `cronstrue`, `p-limit`, `yaml`, `zod`, `@dagrejs/dagre`, `tinyglobby`) — zero new runtime npm dependencies.
  - Keep `dashboard-view.js` WCAG 2.2 AA contrast tokens and `prefers-reduced-motion` rules unchanged (already verified passing).
  - Note: `npm run check:invariants` currently warns `[active-plan-count] Found >4 active plans in spec/` while read-only audit plans coexist; do not archive or remove unrelated plans during implementation unless instructed.
- **Signed-off decisions (`1a, 2a, 3a` — approved 2026-12-30):**
  1. **Unimplemented step controls (`onErrorStepId`, `retryBackoffMs`, `forEach`):**
     - **1a. Implement `retryBackoffMs`, `forEach` (bounded via `p-limit`), and `onErrorStepId` in `WorkflowRunner` (Recommended)** — *Matches the already-documented `WorkflowStepSchema` contract instead of breaking existing validated workflows.*
     - **1b. Reject `onErrorStepId`, `retryBackoffMs`, and `forEach` in `WorkflowStepSchema` until a future feature release** — *Smaller change (`S`), but breaks any workflow JSON/YAML currently passing `automation_workflow_validate`.*
  2. **Webhook timestamp default (`requireTimestamp`):**
     - **2a. Default `requireTimestamp: true` for native `X-LMCP-Signature` and warn loudly for `X-Hub-Signature-256` without timestamp/delivery-ID replay protection (Recommended)** — *Closes replay risk while preserving GitHub-style `X-Hub-Signature-256` compatibility.*
     - **2b. Enforce `requireTimestamp: true` unconditionally on all webhook endpoints** — *Strongest security posture, but breaks standard `X-Hub-Signature-256` senders that omit `X-LMCP-Timestamp`.*
  3. **Duplicate `lmcpRenderFallbackOrderList` cleanup in shared helpers:**
     - **3a. Keep one canonical implementation in `src/shared/client/service-dashboard-client.js` and remove duplicate `TASK_AGENT_FALLBACK_CLIENT_JS` once verified unused (Recommended)** — *Eliminates drift across all services in one clean edit.*
     - **3b. Defer shared helper deduplication to a separate cross-service cleanup** — *Minimises blast radius outside Local Automation.*

## Ordered Atomic Phases

### - [ ] Phase 1: Security, Approval TOCTOU, Event Triggers & Runner Reliability
- **Files:**
  - `src/local-automation/event-trigger-manager.js`
  - `src/local-automation/service.js`
  - `src/local-automation/tools.js`
  - `src/local-automation/webhook-trigger.js`
  - `src/local-automation/schema.js`
  - `src/local-automation/workflow-runner.js`
  - `src/local-automation/scheduler.js`
  - `src/local-automation/template-engine.js`
  - `src/local-automation/workflow-store.js`
- **Specs:**
  - **Event triggers (`event-trigger-manager.js:40, 50-52, 71-120, 140-166`, `service.js:160-169`):**
    - Filter `file_watch` events using Node 22 `path.matchesGlob(relPath, trig.glob)` and `trig.events.includes(eventType)`.
    - Check `this._isReadOnly()` in `_handleFileWatch` and `_handleDownload` (matching `_handleConnectorWebhook`).
    - Enforce fail-closed unattended write gating (`analysis.writeSteps.length > 0 && !opts.allowUnattendedWrite` → skip).
    - Preserve true `opts.trigger` (`file_watch` / `download_complete` / `connector_webhook`) instead of collapsing to `'manual'` (`service.js:164`, `workflow-runner.js:170, 369`).
    - Prune expired `_recentOutputs` entries opportunistically (with size cap) and clear in `stop()`.
    - Dispatch matched connector webhook workflows concurrently with bounded `p-limit` + `Promise.allSettled`.
  - **Approval TOCTOU & remote exposure (`tools.js:183-319, 364-479`, `service.js:217-221`):**
    - Re-check `deps.isEffectiveReadOnly()` (and existence for `automation_workflow_create`) immediately after `await deps.requireApproval(...)`.
    - Forward `clientIp: ctx?.clientIp` into all five `requireApproval` call sites (stop hardcoding `'127.0.0.1'`).
    - Include `allowUnattendedWrite` and `requireTimestamp` in `automation_webhook_configure` approval summary (`tools.js:462`).
    - Enforce `isTargetAllowedForCaller(wf, ctx, { enforceRemoteTargetOptIn, defaultAllow: false })` across `automation_workflow_history`, `automation_schedule_list`, `automation_schedule_toggle`, `automation_workflow_delete`, `automation_open_panel`, and `automation_app_get_state`.
  - **Input validation & webhook replay (`workflow-runner.js:267-289`, `webhook-trigger.js:162-173, 207-234, 322-324`, `schema.js:76`):**
    - Validate resolved input values against each `spec.type` (`string`, `number`, `boolean`, `object`, `array`) inside `resolveInputs()`, throwing on mismatch.
    - Default `requireTimestamp: true` for native `X-LMCP-Signature` (per decision `2a`/`2b`), warn/log when `AuditStore` replay persistence is unavailable, and prune `_seenDeliveries` in insertion order rather than scanning all 1024 entries on every delivery.
  - **DAG safety, template parser & storage resilience (`workflow-runner.js:96-131, 605-657`, `template-engine.js:145-150, 233-268`, `scheduler.js:79-89, 152-176, 227-232`, `workflow-store.js:119-121, 263-265, 290-292`):**
    - Check `visited === steps.length` and all `dependsOn` IDs inside `computeDagLayers()`, throwing immediately on cycles or dangling dependencies.
    - Wrap `JSON.stringify` in `try/catch` (marking serialization errors `nonRetryable`) and drop completed `stepContext[id]` entries once downstream dependents finish.
    - Handle unary `!` per operand inside `evalAtom()` and unescape backslash sequences in quoted string literals (`template-engine.js`).
    - Persist `lastScheduledSlot` when the run starts/completes (not before), call `_saveState()` when recording `invalid_cron` (`scheduler.js:169-176`), gate `missedRunPolicy: 'run_once'` with a max catch-up age, and log structured warnings (or expose `loadErrors`/`storageDegraded`) in `WorkflowStore.load()`/`recordRun()`/`listRuns()`.
- **Acceptance criteria:**
  - `file_watch` ignores non-matching globs/events and Read-Only mode pauses file-watch and download triggers.
  - Event-driven runs keep their true trigger attribution and cannot execute unattended write steps without `allowUnattendedWrite: true`.
  - Remote callers cannot inspect, toggle, or delete local-only workflows; approval TOCTOU flips abort cleanly; wrong-typed inputs fail before step execution.
- **Verification commands:**
  - `node --test tests/local-automation/triggers-and-control-flow.test.js tests/local-automation/webhook-trigger.test.js tests/local-automation/workflow-runner.test.js tests/local-automation/scheduler-and-service.test.js`

### - [ ] Phase 2: Workflow Control Flow, Performance & Persistence
- **Files:**
  - `src/local-automation/workflow-runner.js`
  - `src/local-automation/schema.js`
  - `src/local-automation/service.js`
  - `src/local-automation/scheduler.js`
  - `src/local-automation/workflow-store.js`
- **Specs:**
  - Per decision `1a`: implement `retryBackoffMs` via `node:timers/promises` `setTimeout(ms, undefined, { signal: runController.signal })`, `forEach` (`items`, `maxItems`, `concurrency`) via `p-limit`, and `onErrorStepId` conditional activation in `workflow-runner.js:733-739` (or reject unsupported fields in `schema.js` under `1b`).
  - Add a monotonic version counter / dirty flag on `WorkflowStore` so `_beforeListTools()` skips `syncMacroTools()` when workflows have not changed (`service.js:283-301, 329-332`).
  - Diff `croner` jobs in `CronScheduler.syncSchedules()` (`scheduler.js:117-177`) by `{ enabled, cron, timezone, missedRunPolicy }` instead of tearing down and recreating every job on each save.
  - Enrich `dryRun()` (`workflow-runner.js:302-315`) with `when`, `onError`, `retries`, `timeoutMs`, and `wouldSkip` for static predicates referencing only `inputs.*`/`trigger.*`.
  - Switch `CronScheduler._saveState()` (`scheduler.js:79-89`) to coalesced async `node:fs/promises` atomic temp-file writes (`0o600` mode).
- **Acceptance criteria:**
  - `retryBackoffMs`, `forEach`, and `onErrorStepId` execute as specified (under `1a`) or fail schema validation clearly (under `1b`).
  - Calling `tools/list` repeatedly with no workflow edits performs zero macro re-registrations.
  - Updating one workflow's description does not restart unrelated cron jobs.
- **Verification commands:**
  - `node --test tests/local-automation/workflow-runner.test.js tests/local-automation/scheduler-and-service.test.js tests/local-automation/template-and-schema.test.js`

### - [ ] Phase 3: Dashboard & MCP App UI, Schedule Status Fix, Accessibility & Mobile
- **Files:**
  - `src/local-automation/scheduler.js` (aliases `active`/`nextRun` if needed)
  - `src/local-automation/dashboard-view.js`
  - `src/local-automation/mcp-app/app.js`
  - `src/local-automation/mcp-app/template.html`
  - `src/shared/css/common.scss`
  - `src/shared/mcp-app-base.css`
  - `src/shared/service-dashboard-helpers.js` (per decision `3a`)
  - `src/shared/client/service-dashboard-client.js` (per decision `3a`)
- **Specs:**
  - **Contract fixes & surfaced metadata:**
    - Fix schedule status/next-run mismatch (`scheduler.js:324-341`, `dashboard-view.js:229-234`, `mcp-app/app.js:130`): compute `active = Boolean(s.enabled && s.workflowEnabled)` and read `s.nextRunAt`.
    - Render `scheduleHuman`, `lastStatus` (pill/tooltip), and `lastError` in both dashboard and MCP App Schedules tables.
    - Reuse `ALLOWED_TARGET_SERVICES` from `schema.js:20` in `dashboard-view.js:81-82`.
  - **High-severity accessibility & touch targets:**
    - Add `aria-label` to all three MCP App `<table>` elements (`mcp-app/app.js:100, 137, 185`) and `tabindex="0" role="region" aria-label="..."` on their `.table-wrap` wrappers (`:99, 136, 184`).
    - Enforce `min-height: 28px; min-width: 28px` baseline on `button`/`button.sm` in `mcp-app-base.css:139-149, 177-180` plus `@media (pointer: coarse)` 44×44 px targets for `button, button.sm, .tab-btn, input, select`.
    - Add `button.pill` and `.chip-check` to `@media (pointer: coarse)` (`common.scss:5060-5114`) with `min-height: 44px; min-width: 44px`.
    - Add `role="status" aria-live="polite"` to `#wf-output-preview` (`dashboard-view.js:486`) and `role="region" aria-live="polite"` to `#wf-dag-step-detail` (`:509`).
  - **Medium & low cleanups:**
    - Allow `.row-actions` wrapping at `<= 640px` or collapse secondary webhook actions (`dashboard-view.js:201-210`, `common.scss:880-887`); switch `#wf-webhook-secret-dialog` input wrapper (`:523-533`) from `flex-1` to `flex: 1 1 200px; min-width: 0;` or `.url-row`.
    - Change `<nav class="tabs" role="tablist">` to `<div class="tabs" role="tablist">` (`mcp-app/template.html:31`) and add `role="status" aria-live="polite"` to empty-state wrappers (`mcp-app/app.js:55-57, 119-121, 156-158`).
    - Use `window.lmcpOpenDialog(dlg)` + `close` listener to clear secret value (`dashboard-view.js:1076-1104`) and standardise async buttons on `window.lmcpWithButtonLock` (`:897-1192`).
    - Consolidate `buildDraftMacroFromAuditCalls()` duplication (`dashboard-view.js:63-124` vs `:934-957`), update editor mode/feedback when `#wf-editor-format` changes (`:496-504`), and add explicit `id`/`for=` on `.audit-macro-check` (`:145`).
    - Deduplicate `window.lmcpRenderFallbackOrderList` (`service-dashboard-helpers.js:1134-1273` vs `service-dashboard-client.js:462-637`, per decision `3a`).
    - Add `overflow-x: clip;` on `html, body` (`mcp-app-base.css:63-71`), align fallback hex `#6b7280` → `#4b5563` (`:219, 239, 292, 297`), and move `<script id="automation-page-meta">` outside `#sec-automation-workflows-table` (`dashboard-view.js:469`).
  - **`[Live-Browser Check]`** Verify horizontal overflow at 375 px / 768 px / 1280 px+, keyboard focus rings on SVG `.lmcp-dag-node` and CodeMirror, screen-reader live-region announcements, and 44×44 px touch hit-boxes under mobile emulation.
- **Acceptance criteria:**
  - Active schedules display `Active` with human-readable schedule and `nextRunAt` in both dashboard and MCP App.
  - All MCP App tables and dynamic output/detail containers have valid ARIA names/live regions.
  - Touch controls meet 44×44 px under coarse pointer media queries.
- **Verification commands:**
  - `node --test tests/local-automation/tools.test.js tests/local-automation/scheduler-and-service.test.js`
  - Run stylesheet build/check command configured in `package.json`.

### - [ ] Phase 4: Test Suite Hardening & Branch Coverage Closure
- **Files:**
  - `tests/local-automation/webhook-trigger.test.js`
  - `tests/local-automation/workflow-runner.test.js`
  - `tests/local-automation/triggers-and-control-flow.test.js`
  - `tests/local-automation/scheduler-and-service.test.js`
  - `tests/local-automation/tools.test.js`
  - `tests/local-automation/template-and-schema.test.js`
  - `tests/local-automation/dag-layout.test.js`
- **Specs:**
  - Add execution tests for `onErrorStepId`, `retryBackoffMs`, and `forEach` (or rename schema-only test if `1b` is chosen) (`triggers-and-control-flow.test.js:9-62`).
  - Cover inbound webhook `429` + `Retry-After`, >256 KB `413`, uniform `401` on unknown/disabled workflow, `sync: true` `200`, async rejection `500` audit/notify, and all `verifySignature` error reasons + cache eviction (`webhook-trigger.test.js:180-368`).
  - Add standalone `WorkflowRunner` tests for untrusted `mcp_*` classification, `skipApproval: true` grant token, total/per-step timeouts, mid-run Read-Only TOCTOU, `isError: true` envelopes, and 5 MiB payload cap (`workflow-runner.test.js`).
  - Cover `_handleConnectorWebhook` (match/mismatch/Read-Only hold/`connector_webhook_result`), `download_failed`, thrown/failed runs, `maxConcurrentPerWorkflow > 1`, `file_watch` glob/event filtering, and `trigger` attribution (`triggers-and-control-flow.test.js`).
  - Cover `rotateWebhookSecret`, `deleteWebhookSecret`, `handleWebhookRequest`, `setDispatcher`, `requireApproval` fail-closed/denied/approved, corrupt `scheduler-state.json`, `invalid_cron`, in-flight dedupe, and `webhookNotifier.notify` error handling (`scheduler-and-service.test.js`).
  - Replace duplicated regex test (`tools.test.js:141-173`) with assertion against rendered HTML; add `automation_workflow_validate` invalid, duplicate create, `automation_workflow_update` (allowed + Read-Only blocked), and disabled/unexposed macro tests.
  - Eliminate timer flakiness (`setTimeout` `80/90/20ms` in `triggers-and-control-flow.test.js:90-107`, real cron clock in `scheduler-and-service.test.js:290-296`), replace shared module-level `tmpDir` (`webhook-trigger.test.js:15-18`) and manual `mkdtempSync` with `createTempDir(..., t)`, move `WorkflowStore` redaction test out of `WorkflowRunner` suite (`workflow-runner.test.js:256-300`), and strengthen cycle-layout assertions (`dag-layout.test.js:119-129`).
  - Add branch tests for `dashboard-view.js` (empty/populated/error/active-schedule states) to lift branch coverage above 75%.
- **Acceptance criteria:**
  - Zero timer-based flakiness, zero shared mutable temp dirs, zero misleading test titles.
  - All files in `src/local-automation/` meet `>= 75%` L/B/F coverage (including `dashboard-view.js` and `event-trigger-manager.js`).
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-automation/**' tests/local-automation/*.test.js`

### - [ ] Phase 5: Docs & Final Verification Sweep
- **Files:**
  - `README.md` or Local Automation docs (only where behaviour changed: `requireTimestamp` default, `file_watch` glob/event filtering, unattended-write gate, `retryBackoffMs`/`forEach`/`onErrorStepId`)
  - `spec/implementation-plan-local-automation-upgrade.md` (check off completed phases and record final baseline)
- **Specs:**
  - Run full Local Automation test suite with coverage thresholds (`>= 75/75/75`), Prettier check, and `npm run check:invariants`.
- **Acceptance criteria:**
  - All tests green, coverage `>= 75/75/75`, diff strictly scoped to planned files.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-automation/**' tests/local-automation/*.test.js`
  - `npx prettier --check spec/implementation-plan-local-automation-upgrade.md`
  - `npm run check:invariants`

## Rollback & Risk Notes

- **Unattended-write gate tightening:** Existing event-triggered workflows with write steps that lack `allowUnattendedWrite: true` will switch from prompting `ApprovalQueue` to skipping cleanly with an audit entry. Verify configured workflows before enabling Phase 1 in production.
- **Webhook `requireTimestamp` change:** Under `2a`, native `X-LMCP-Signature` callers omitting `X-LMCP-Timestamp` will be rejected with `401`. Document the migration note clearly in Phase 5.
- **Shared helper/CSS blast radius:** Changes to `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, and `window.lmcpRenderFallbackOrderList` (`3a`) affect sibling dashboards/panels; spot-check one sibling panel in Phase 3.
- **Rollback strategy:** Each phase is atomic and revertible via `git revert <sha>`. Async `_saveState()` in Phase 2 preserves the exact `scheduler-state.json` format and `0o600` permissions.
- **Pre-existing invariant note:** `npm run check:invariants` flags active plan count (`>4` in `spec/`) while read-only audit plans coexist; this is not a code defect from Local Automation.
