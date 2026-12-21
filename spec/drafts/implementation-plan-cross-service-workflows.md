# Implementation Plan: Cross-Service Workflow Macros & Pipelines (Gateway)

Status: Draft  
Target Repo: `samliew/local-mcp` (`>=1.4.0`, Node.js `>=22.13.0` ESM)  
Scope: Unified MCP Gateway & Shared Infrastructure (`src/shared/`, `src/shared/workflows/`, `tests/shared/`)

---

## 1. Goals & Architectural Principles

1. **Multi-service orchestration in a single tool call:** Allow deterministic pipelines to chain tools across all six services (`local-browser`, `local-folder`, `local-terminal`, `local-desktop`, `local-download`, `local-connector`) plus optional local `TaskAgentRunner` LLM transforms—executing in-process inside `unified-mcp.js` without bouncing intermediate payloads through the caller LLM's context window.
2. **Zero privilege escalation & fail-closed security:**
   - **Caller-Scoped Execution:** Every step runs under the caller's exact `authContext` (OAuth 2.1 scopes / Master Keyring). Preflight checks that the caller holds the **union of required scopes** for every step before Step 1 starts.
   - **Read-Only Mode Integrity:** Effective `readOnlyHint` and `destructiveHint` annotations are derived automatically from the workflow's steps. If any step is a write tool and global or per-service Read-Only Mode is active, the run fails closed immediately before executing any step.
   - **Single Aggregated `ApprovalQueue` Prompt:** When a workflow includes approval-gated write steps, bundle them into **one** operator approval card listing the workflow name, inputs, and exact write steps—and re-verify Read-Only Mode after approval resolves (TOCTOU protection).
   - **Zero `eval` / Arbitrary Code Execution:** Template bindings and conditions (`{{ inputs.* }}`, `{{ steps.* }}`) use a strict safe path/expression evaluator (no `eval`, `new Function`, or prototype traversal).
   - **No Recursion & Hard Bounds:** Workflows cannot invoke `workflow_run` or `macro_*` steps recursively. Enforce hard caps on step count (max 20), retries (max 2), per-run intermediate payload memory (5 MB), and total run duration (5 minutes).
   - **Full Forensic Auditability:** Every executed step records its own `AuditLog` entry tagged with a shared `workflowRunId`, passing through existing Secret Guard and token-redaction rules.

---

## 2. Workflow Specification & Storage

Workflows are stored as individual JSON or YAML files under `~/.local-mcp/workflows/<id>.json` (or `.yaml` via the lightweight **`yaml`** package, MIT, zero dependencies) and validated at load and run time with **`zod`**.

### Schema Outline

```yaml
id: scrape-and-save-brief
name: Scrape Page & Save Markdown Brief
description: Fetches a web page, summarises it locally, saves a Markdown brief, and posts a notification.
exposeAsTool: true # optional: registers macro_<id> in tools/list
inputs:
  url:
    type: string
    format: uri
    required: true
  filename:
    type: string
    pattern: "^[A-Za-z0-9._-]{1,80}$"
    required: true
steps:
  - id: fetch
    tool: browser_navigate_and_extract
    args:
      url: "{{ inputs.url }}"
    timeoutMs: 30000
  - id: summarise
    type: task_agent
    prompt: "Summarise into 5 concise bullet points:\n{{ steps.fetch.text }}"
    timeoutMs: 30000
  - id: save
    tool: folder_write_file
    args:
      path: "briefs/{{ inputs.filename }}.md"
      content: "{{ steps.summarise.text }}"
  - id: notify
    tool: connector_webhook_send
    when: "{{ steps.save.ok }}"
    onError: continue
    args:
      preset: "slack-briefs"
      body: "Saved briefs/{{ inputs.filename }}.md"
outputs:
  savedPath: "{{ steps.save.path }}"
  summary: "{{ steps.summarise.text }}"
```

### Step Capabilities
- **`tool` step (default):** Calls any registered namespaced MCP tool (`browser_*`, `folder_*`, `terminal_*`, `desktop_*`, `download_*`, `connector_*`) in-process via `unified-mcp.js`'s `_dispatchRpc`.
- **`task_agent` step (optional):** Calls `TaskAgentRunner` (`src/shared/task-agent-runner.js`) using the user's configured local/cloud LLM provider to classify, extract, or summarise intermediate text locally.
- **DAG Parallelism:** Optional `dependsOn: string[]` on steps enables topological execution with bounded concurrency (max 3 parallel branches); omitted `dependsOn` defaults to sequential order.
- **Control Flow:** `when` boolean expression, `onError: 'stop' | 'continue'`, `timeoutMs` (default 30 s, max 120 s), and `retry` (`0..2` with exponential backoff for read-only steps only).

---

## 3. Proposed Module Layout

```text
src/shared/workflows/
  schema.js            # Zod schemas for workflow definitions, inputs, steps, and run records
  template-engine.js   # Safe {{ ... }} path & condition evaluator (blocks __proto__/constructor/prototype)
  workflow-store.js    # Atomic CRUD + ~/.local-mcp/workflows/ loader + YAML/JSON parser + run history ring buffer
  workflow-runner.js   # Static preflight, scope union check, DAG scheduler, aggregated ApprovalQueue, _dispatchRpc bridge
  workflow-tools.js    # Built-in workflow_* MCP tools + dynamic macro_<id> tool generator
```

---

## 4. Proposed MCP Tool & REST API Contract

### Built-In Gateway Tools (`workflow-tools.js`)
1. **`workflow_list`** (`readOnlyHint: true`) — Lists saved workflows with `id`, `name`, `description`, `inputs`, `exposeAsTool`, derived `readOnlyHint`/`destructiveHint`, and required scopes.
2. **`workflow_dry_run`** (`readOnlyHint: true`) — Validates inputs, resolves template bindings (redacting secrets), checks service availability, Read-Only Mode, and OAuth scopes, and returns the execution plan without running any step.
3. **`workflow_run`** (`destructiveHint: true` when target workflow has write steps) — Executes a workflow by `id` + `inputs`, emitting `notifications/progress` per step and returning `{ runId, ok, durationMs, stepStatuses, outputs }`.
4. **`workflow_history`** (`readOnlyHint: true`) — Returns recent workflow run summaries (`runId`, `workflowId`, `status`, `startedAt`, `durationMs`, per-step status/error summary).
5. **Dynamic `macro_<id>` tools** — Any workflow with `exposeAsTool: true` is dynamically exposed in `tools/list` with its declared `inputs` as `inputSchema` and accurate computed MCP annotations. Saving/deleting an exposed workflow triggers `notifications/tools/list_changed`.

### REST & Dashboard Endpoints (`src/shared/dashboard-server.js`, `src/shared/rest-router.js`)
- `GET /api/workflows` — List workflows + recent runs.
- `POST /api/workflows` / `PUT /api/workflows/:id` / `DELETE /api/workflows/:id` — Validate and persist workflow definitions (loopback operator only).
- `POST /api/workflows/:id/dry-run` — Preflight and preview resolved plan.
- `POST /api/workflows/:id/run` — Execute workflow (subject to OAuth/keyring auth + `ApprovalQueue`).
- `POST /api/workflows/runs/:runId/cancel` — Abort an active workflow run immediately via its `AbortController`.

---

## 5. Phased Implementation Plan

### Phase 1: Schema, Safe Template Engine & Workflow Store
**Goal:** Build and thoroughly unit-test the declarative schema, safe expression resolver, and atomic file store.

- Add **`yaml`** (MIT) to `package.json` (optional: support `.json` natively and `.yaml`/`.yml` via `yaml`).
- Implement `src/shared/workflows/schema.js`:
  - Validate workflow `id` (`^[a-z0-9][a-z0-9_-]{1,63}$`), step `id` uniqueness, DAG cycle detection (Kahn's topological sort), max 20 steps, and ban recursive `workflow_*` / `macro_*` tool references.
- Implement `src/shared/workflows/template-engine.js`:
  - Support `{{ inputs.foo }}`, `{{ steps.fetch.json.items[0].title }}`, and simple safe predicates (`==`, `!=`, `!`, `&&`, `||`) for `when`.
  - Explicitly block `__proto__`, `prototype`, and `constructor` segment access.
  - Preserve native types when an entire argument value is a single template (`"{{ inputs.count }}"` → `number`) and coerce cleanly for interpolated strings (`"briefs/{{ inputs.name }}.md"`).
- Implement `src/shared/workflows/workflow-store.js`:
  - Store definitions under `<dataDir>/workflows/` with owner-only `0o700` directory and atomic write-rename (`0o600`).
  - Persist bounded run history (last 100 runs, redacted) in `audit-store.js` (new `workflow_runs` SQLite table) or an in-memory + JSONL ring buffer.

### Phase 2: In-Process Workflow Runner & Security Gates
**Goal:** Execute workflows cleanly through `unified-mcp.js` with full scope, Read-Only, ApprovalQueue, and AbortSignal enforcement.

- Implement `src/shared/workflows/workflow-runner.js`:
  - **Preflight:** Resolve each step's target plugin and tool metadata from `unified-mcp.js`; compute required scopes union and effective `readOnly`/`destructive` flags; fail closed if any service is stopped, any tool is disabled, Read-Only Mode blocks a write step, or caller scopes are insufficient.
  - **Aggregated Approval:** If any step requires `ApprovalQueue`, submit a single approval request summarising all write steps; pass an internal single-run pre-approved token into child `_dispatchRpc` calls for *only* the approved step IDs (never bypassing per-tool policy guards like Secret Guard, SSRF Guard, or Read-Only re-checks).
  - **Execution & Memory Bounds:** Execute topological layers with bounded concurrency (`<= 3`), enforce per-step and total-run timeouts via linked `AbortController`, cap cumulative intermediate step JSON/text storage at 5 MB, and emit `notifications/progress` per step.
  - **Audit Correlation:** Pass `workflowRunId` into `_dispatchRpc` context so `AuditLog` records every step cleanly.

### Phase 3: Gateway Tool Registration & OpenAPI Integration
**Goal:** Expose `workflow_*` management tools, dynamic `macro_<id>` tools, and REST triggers.

- Wire `workflow-tools.js` into `src/shared/unified-mcp.js`:
  - Register `workflow_list`, `workflow_dry_run`, `workflow_run`, `workflow_history`, and dynamically projected `macro_<id>` tools.
  - Call `notifyToolsListChanged()` whenever a workflow is created, updated, toggled (`exposeAsTool`), or deleted.
- Register REST routes in `src/shared/rest-router.js` and `src/shared/openapi-generator.js` so OpenAPI clients and `local-connector` webhooks can trigger workflows cleanly.

### Phase 4: Unified Dashboard UI & Audit-to-Macro Builder
**Goal:** Give operators an intuitive UI to create, inspect, dry-run, execute, and abort workflows.

- Add a **Workflows** page/section in the unified dashboard (`src/shared/dashboard-hub.js` / `src/shared/dashboard-ui.js`):
  - List saved workflows with scope badges, Read-Only/Write indicators, `exposeAsTool` toggle, and Run / Dry-Run / Edit / Delete actions.
  - Auto-generated input form from `inputs` schema + live step-by-step execution tracker + Stop Run button.
  - **"Save as Macro" from Audit Log:** Allow selecting 2+ recent successful tool calls in the Audit Log to generate a pre-filled draft workflow YAML/JSON with placeholder `inputs`.

---

## 6. Security & Risk Mitigation Checklist

- [ ] No `eval()`, `new Function()`, or arbitrary JS expressions in template resolution.
- [ ] Prototype-pollution segments (`__proto__`, `constructor`, `prototype`) rejected in `template-engine.js`.
- [ ] Recursive calls (`workflow_run`, `macro_*`) rejected at both schema validation and runtime preflight.
- [ ] Caller `authContext` scopes checked against the union of all step scopes before Step 1 executes.
- [ ] Global and per-service Read-Only Mode checked before and after `ApprovalQueue` resolution.
- [ ] Retries disallowed on non-idempotent write steps (`retry` only permitted when `readOnlyHint: true` or `idempotentHint: true`).
- [ ] Per-run memory cap (5 MB), step cap (20), and total timeout cap (5 min) enforced to prevent resource exhaustion.
- [ ] All step inputs/outputs redacted through Secret Guard before persisting to `workflow_history` or `AuditLog`.

---

## 7. Verification & Testing Strategy

1. **Template Engine & Schema Tests (`tests/shared/workflow-template.test.js`):**
   - Path resolution, array indexing, type preservation, `when` conditions, prototype-pollution rejection, DAG cycle detection, and recursion rejection.
2. **Runner & Security Gate Tests (`tests/shared/workflow-runner.test.js`):**
   - Multi-service mock plugins exercising sequential + parallel DAG execution, scope-union rejection, Read-Only fail-closed (pre- and post-approval), single aggregated `ApprovalQueue` prompt, `onError: 'continue'` vs `'stop'`, `AbortSignal` mid-run cancellation, 5 MB payload cap, and `AuditLog` `workflowRunId` correlation.
3. **Gateway & Dynamic Tool Projection Tests:**
   - Verify `exposeAsTool: true` projects `macro_<id>` into `tools/list` with accurate `readOnlyHint`/`destructiveHint`, emits `notifications/tools/list_changed`, and exposes valid OpenAPI specs.
4. **Full CI Gate:**
   - `npm run ci` (`build:check`, `check:invariants`, `lint`, `format:check`, `typecheck`, `test:coverage:ci` across Node 22 & 24 on Ubuntu and Windows).
