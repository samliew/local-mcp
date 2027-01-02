# Implementation Plan: Guided Dashboard Wizards & Multi-Line Command Presets

## Goal

Make complex `local-mcp` workflows approachable for non-technical users without weakening `shell: false` security invariants or slowing down power users:

1. **Multi-Line Sequential Command Presets**: Extend command presets across Local Terminal and Local Folder to support ordered multi-line command sequences (one command per line, executed sequentially with `shell: false`), optional per-preset working directory, and per-step result reporting—while remaining 100% backwards-compatible with existing single-line presets (`command` + `args`).
2. **Guided Command Preset Wizard Modal**: Add a 3-step guided setup wizard on `/terminal` and `/folder` (reusing the `.wizard-stepper` / `.wizard-card-grid` / `renderFormModalHtml` architecture from `local-connector/wizard-view.js`) that asks what the user wants to accomplish, builds safe commands and `{{param:default}}` placeholders visually, flags platform gotchas upfront, and supports an inline **Test Run** before saving.
3. **Guided Wizards for Other High-Friction Areas**: Establish a shared wizard foundation and roll out guided modals for the remaining complex setup flows: Local Automation workflows, Shared remote access & client connection, Local DB connections, Local SSH hosts, and Shared AI provider / Task Agent setup.

## Design Principles

1. **Preserve `shell: false` by default**:
   - Multi-line presets are parsed line-by-line via `parsePresetCommandLine()` into an ordered `steps` array (`Array<{ command: string, args: string[], cwd?: string, continueOnError?: boolean }>`), never concatenated into a single shell string.
   - `{{name:default}}` parameter substitution continues to run per argv token via `resolvePresetArgs()`, retaining control-character rejection, leading-dash protection, and optional regex validation.
   - Any future shell-script block mode (for pipes `|`, redirection `>`, or loops) must remain a separate, explicitly badged opt-in path passing parameters strictly via positional argv (`$args[0]` / `"$1"`), never string interpolation.
2. **Reuse existing UI & accessibility primitives**:
   - Extract shared wizard CSS and step-controller helpers from `src/local-connector/wizard-view.js` rather than duplicating stepper/card markup.
   - All modals use `renderFormModalHtml({ errorId })`, WCAG AA contrast, `>= 12px` font sizes, `font-weight <= 500`, `44x44px` close targets on narrow viewports (`<= 640px`), and `data-idiomorph-ignore` on live preview/test-output panes.
   - Keep existing quick-add / raw-form flows accessible via a one-click **"Switch to Quick Form"** toggle so power users are never slowed down.
3. **Backwards compatibility & zero regressions**:
   - Single-line presets (`{ id, name, command, args, params?, mount?, cwd? }`) continue to load, display, edit, and run unchanged; multi-line presets add `steps?: Array<{ command: string, args: string[], continueOnError?: boolean }>` (with `command`/`args` populated from `steps[0]` for summary compatibility).
   - Keep `src/shared/api-docs-catalog.js`, `npm run build`, `npm run ci:static`, and `npm run test:coverage:ci` (≥80% lines/branches/functions) green at every phase.

---

## Phase 1: Multi-Line Sequential Command Presets (Schema, Runner, Tools & API)

Extend the preset data model, runner, MCP tools, and loopback API routes to support ordered multi-line command sequences and optional per-preset `cwd` / `timeoutMs`.

### Data Model

```js
/**
 * @typedef {Object} PresetStep
 * @property {string} command
 * @property {string[]} args
 * @property {boolean} [continueOnError]
 */

/**
 * @typedef {Object} CommandPreset
 * @property {string} id
 * @property {string} name
 * @property {string} command              // Step 1 command (backwards-compatible)
 * @property {string[]} args               // Step 1 args (backwards-compatible)
 * @property {PresetStep[]} [steps]        // Optional ordered multi-step sequence (2..20 steps)
 * @property {string} [cwd]                // Optional default working directory (terminal presets)
 * @property {string | null} [mount]       // Optional default mount (folder presets)
 * @property {number} [timeoutMs]          // Optional per-step timeout cap (1_000..120_000, default 60_000)
 * @property {boolean} [autoApprove]
 * @property {Record<string, PresetParamDef>} [params]
 */
```

### Files to Update

- `src/shared/preset-runner.js`:
  - Add `parseMultiLinePresetCommands(rawText)` that splits on `\r?\n`, trims lines, skips blank lines and `#` comment lines, parses each command via `parsePresetCommandLine(line)`, enforces a cap of `20` steps, and returns `PresetStep[]`.
  - Add `formatMultiLinePresetCommands(preset)` that formats either `preset.steps` (one command per line) or `[preset.command, ...preset.args]` cleanly for editing and display.
  - Update `parsePresetPlaceholders(rawArgsOrSteps)` (or add `parsePresetStepPlaceholders(preset)`) to collect `{{name:default}}` placeholders across all steps in order.
  - Update `runPresetProcess(preset, opts)` to normalise `steps = Array.isArray(preset.steps) && preset.steps.length > 0 ? preset.steps : [{ command: preset.command, args: preset.args ?? [] }]`, execute each step sequentially with `resolvePresetArgs` + `resolvePresetExecSpec` + `spawnWithTreeTimeout`, stop on the first failure unless `step.continueOnError === true`, and return:
    - Aggregated `{ stdout, stderr, steps: Array<{ index, command, args, ok, exitCode, durationMs, stdout, stderr }> }`.
    - On step failure, throw an `Error` carrying `err.stdout`, `err.stderr`, `err.failedStepIndex`, and `err.steps` so both MCP callers and the dashboard feedback banner show exactly which step failed and what previous steps printed.
- `src/shared/settings-store.js`:
  - Normalise and persist `steps`, `cwd`, and `timeoutMs` (clamped `1_000..120_000`) on `services.terminal.presets` and `services.folder.presets` without breaking existing configs.
- `src/local-terminal/tools.js` & `src/local-folder/tools/exec-tools.js`:
  - Accept optional `steps` (array of `{ command, args, continueOnError? }` or `script_lines: string[]`) and `cwd` in `terminal_create_preset` / `folder_create_preset`.
  - Update `terminal_list_presets` to include `stepCount`, `steps`, `cwd`, and aggregated `params`.
  - Return `steps` summary alongside `stdout`/`stderr` from `terminal_run_preset` (while keeping all existing required output schema fields intact).
- `src/shared/orchestrator-dashboard-controller.js`:
  - Update `updateTerminalPresets` / `updateFolderPresets` normalisation to preserve `steps`, `cwd`, and `timeoutMs`.
  - Update `runTerminalPreset` to fall back to `preset.cwd` when request `cwd` is omitted (still running full `validateMountPathSafety` + directory existence checks).
  - Add `testTerminalPreset(draftPreset, cwd, params)` and `testFolderPreset(draftPreset, mountName, params)` (loopback-only, Read-Only gated, capped at 30s) so the wizard's **Test Run** works before saving.
- `src/shared/dashboard-routes/terminal-routes.js` & `src/shared/dashboard-routes/service-routes.js`:
  - Add `POST /api/terminal/presets/test` and `POST /api/folder/presets/test` (behind existing loopback/CSRF/Read-Only guards).
- `src/shared/api-docs-catalog.js`:
  - Document `steps`, `cwd`, `timeoutMs`, and the `/presets/test` endpoints.

### Verification

- Unit tests in `tests/shared/preset-runner.test.js`:
  - Multi-line parsing (comments, blank lines, Windows quoted paths with spaces, step cap >20 rejection).
  - Sequential execution order, shared `{{param}}` resolution across multiple steps, stop-on-error vs. `continueOnError`, and per-step error attribution.
- Route & tool tests in `tests/local-terminal/terminal.test.js`, `tests/local-terminal/tools.test.js`, and `tests/shared/dashboard-server-routes-full.test.js`.

---

## Phase 2: Shared Wizard Primitives & Guided Command Preset Wizard Modal

Extract reusable wizard styling/stepper helpers from Local Connector and build a 3-step **Command Preset Wizard** modal shared by `/terminal` and `/folder`.

### Wizard Flow (`#preset-wizard-modal`)

- **Trigger**: Add a primary **"Guided Wizard"** button beside the Command Presets section header / quick-add form on `/terminal` and `/folder`, plus an **"Edit in Wizard"** action on each preset row (keeping inline quick-add and inline edit for power users).
- **Step 1 — Choose Goal / Template**:
  - Searchable `.wizard-card-grid` radio cards:
    - *Run a script file* (`.ahk`, `.ps1`, `.bat`/`.cmd`, `.sh`, `.py`)
    - *Run a CLI / developer command* (`npm`, `git`, `node`, `python`, `docker`)
    - *Run a multi-step sequence* (multiple lines executed in order)
    - *Built-in starter templates* (e.g. Git pull & status, Run project tests, Build & lint, Open/run local script)
- **Step 2 — Configure Command, Multi-Line Steps & Parameters**:
  - **Preset Name** (auto-suggested from template or script basename).
  - **Single-line vs. Multi-line mode toggle**:
    - *Script / Single Command*: separate **Program or Script Path** input (auto-quoted on save if it contains spaces) + **Arguments** input.
    - *Multi-Line Sequence*: monospace `<textarea>` (one command per line, `#` comments allowed) with live step counter (`N steps parsed`) and optional *"Continue if a step fails"* checkbox.
  - **Parameter Builder**: button **"+ Add Input Parameter"** opens inline row for `name`, `default`, optional `description`, and `allowLeadingDash` toggle—inserts `{{name:default}}` cleanly into the active argument/textarea cursor position.
  - **Scope & Runtime**:
    - `/terminal`: optional **Working Directory (`cwd`)** input.
    - `/folder`: **Target Mount** `<select>` dropdown.
    - Optional **Timeout (seconds)** input (default `60`, max `120`).
- **Step 3 — Preview, Preflight Checks & Test Run**:
  - Shows a clean read-only preview of each parsed step (`bin` + `args`) and detected `{{params}}`.
  - Runs client-side preflight warnings before saving:
    - Windows `.cmd`/`.bat` path containing `!` or disallowed `cmd.exe` metacharacters (`&|<>^%`).
    - `.ahk` / `.ps1` scripts: note that scripts calling `EnsureAdmin` / UAC require interactive approval or Elevated Helper.
    - Missing quotes around unquoted Windows paths with spaces (offers one-click **"Auto-Quote Path"** fix).
  - **Test Run** button posts the draft preset to `/api/terminal/presets/test` (or `/api/folder/presets/test`) and renders live per-step output directly inside the modal's `data-idiomorph-ignore` result box before the user clicks **Save Preset**.

### Files to Update

- `src/shared/preset-wizard-view.js` (new):
  - Exports `renderPresetWizardModalHtml({ serviceId, includeMount, mounts })` and `renderPresetWizardClientJs({ serviceId, presetsEndpoint, testEndpoint, includeMount, presetsDataElId, refreshFnName, presetsSectionId })`.
- `src/shared/service-dashboard-helpers.js`:
  - Update `renderPresetEditorClientJs` to:
    - Support rendering multi-line step count pills (e.g. `3 steps`) in the Command Presets table.
    - Render per-step breakdown (`Step 1/3 ✓`, `Step 2/3 ✕`) inside `#preset-run-feedback` when `res.result.steps` or `err.data.steps` has multiple steps.
    - Allow opening the wizard pre-populated for editing an existing preset.
- `src/local-terminal/dashboard-view.js` & `src/local-folder/dashboard-view.js`:
  - Render the **"Guided Wizard"** button, include `renderPresetWizardModalHtml(...)`, and wire `renderPresetWizardClientJs(...)`.
  - Show a compact `N steps` badge on multi-line presets in the presets table.
- `src/shared/css/common.scss`:
  - Promote `.wizard-stepper`, `.wizard-card-grid`, `.wizard-card`, and `.wizard-step-pill` into a shared wizard section usable across all service views (with responsive mobile layout at `<= 640px`), and add styles for `.preset-step-list` and `.preset-preflight-warn`.
  - Run `npm run build` to refresh compiled assets.

### Verification

- Inline script syntax validation (`tests/shared/dashboard-inline-scripts.test.js`) across all views.
- Unit/DOM tests in `tests/local-terminal/terminal.test.js` and `tests/local-folder/dashboard-view.test.js` covering wizard modal markup, step transitions, parameter insertion, preflight warnings, and multi-line save payloads.
- Headless Playwright visual & overflow check on `/terminal` and `/folder` at `1440px` and `390px`.

---

## Phase 3: Guided Wizards for Remaining High-Friction Services

Roll out the same shared wizard modal architecture to the four other areas where non-technical users face the steepest configuration barrier. Each sub-phase is independently shippable and verified.

### Phase 3A — Local Automation: Workflow & Trigger Wizard (`src/local-automation/wizard-view.js`)

- **4-Step Flow**:
  1. **Starter Template or Blank**: Pick from common goals (*Daily scheduled check*, *Webhook → notify/run*, *Folder change watcher*, *Custom workflow*).
  2. **When Should It Run? (Trigger)**: Plain-English schedule builder (*Every day at 09:00*, *Every Monday*, *Every 15 minutes* → generates validated cron expression automatically), Webhook trigger (auto-generates HMAC secret + copyable URL), Event trigger (file/terminal/download event picker), or Manual.
  3. **What Should Happen? (Steps)**: Visual step cards picking **Service** → **Tool** → **Auto-generated parameter inputs** (with a clickable *"Insert output from Step N"* pill picker instead of hand-typing `{{steps.step_1.output}}`).
  4. **Review & Dry Run**: Human-readable workflow summary, safety badge if any step mutates data (explaining unattended-write guard), and a **Test Dry Run** button before saving.
- **Files**: `src/local-automation/wizard-view.js`, `src/local-automation/dashboard-view.js`.

### Phase 3B — Shared Dashboard: Remote Access & Client Connect Wizard (`src/shared/connect-wizard-view.js`)

- **3-Step Flow**:
  1. **Where Will You Use Local MCP?**: *This computer only (Localhost)*, *Web/Mobile AI (Quick Cloudflare Tunnel — zero account)*, *Always-on Custom Domain (Cloudflare Named Tunnel)*, or *Private Tailnet (Tailscale Funnel)*.
  2. **Configure & Verify Tunnel**: Walks through only the inputs for the chosen option (e.g. token paste for Named Tunnel, or one-click enable for Quick Tunnel) with live reachability status.
  3. **Connect Your AI Client**: Pick *Claude Desktop*, *Cursor*, *Gemini*, *ChatGPT*, or *Custom MCP* → displays tailored copy-paste config or QR code + live connection test check.
- **Files**: `src/shared/connect-wizard-view.js`, `src/shared/shared-dashboard-view.js`, `src/shared/client/shared-dashboard-client.js`.

### Phase 3C — Local DB: Add Database Connection Wizard (`src/local-db/wizard-view.js`)

- **3-Step Flow**:
  1. **Database Engine**: Card grid for *SQLite (local file)*, *PostgreSQL*, *MySQL / MariaDB*, *Microsoft SQL Server*.
  2. **Connection Details**: Supports either pasting a standard connection URI (auto-parsed into host/port/database/user/SSL fields) or filling individual fields; explicit **Read-Only (recommended)** vs. **Read/Write** mode toggle.
  3. **Test Connection & Save**: Runs live schema/ping probe and shows table count before saving.
- **Files**: `src/local-db/wizard-view.js`, `src/local-db/dashboard-view.js`.

### Phase 3D — Local SSH: Add Host & Key Wizard (`src/local-ssh/wizard-view.js`)

- **3-Step Flow**:
  1. **Source**: *Import from `~/.ssh/config`* (auto-lists discovered hosts) or *Enter Host Manually*.
  2. **Authentication & Safety**: Choose SSH Agent vs. private key file path, set Read-Only default, and explain TOFU host-key verification in plain English.
  3. **Test Connection & Save**: Runs connectivity + host-key fingerprint check before saving.
- **Files**: `src/local-ssh/wizard-view.js`, `src/local-ssh/dashboard-view.js`.

### Phase 3E — Shared Dashboard: Task Agent / AI Provider Wizard (`src/shared/provider-wizard-view.js`)

- **3-Step Flow**:
  1. **Local vs. Cloud**: *Local Private AI (Ollama / LM Studio — auto-detected)* vs. *Cloud API (Gemini / OpenAI / Anthropic)* vs. *Hybrid (Local first, Cloud fallback)*.
  2. **Credentials & Model**: Key entry or auto-discovered local model picker.
  3. **Live Probe & Save**: Sends a tiny test prompt, confirms latency/model availability, and saves fallback order.
- **Files**: `src/shared/provider-wizard-view.js`, `src/shared/shared-dashboard-view.js`.

---

## Phase 4: Full CI, Visual QA & Documentation Sync

Before concluding each phase (and after final integration):

1. **Rebuild assets**: `npm run build` (updates CSS and client bundles).
2. **Static checks**: `npm run ci:static` (`build:check`, `check:invariants`, `lint`, `lint:ox`, `lint:schemas`, `format:check`, `typecheck`) — 0 warnings/errors.
3. **Full test & coverage suite**: `npm run test:coverage:ci` — 0 failures, maintaining ≥80% lines / ≥80% branches / ≥80% functions.
4. **Playwright responsive visual check**: Verify all wizard modals at `1440x900` desktop and `390x844` mobile (zero horizontal overflow, keyboard focus trap & Escape handling, `>= 44px` close targets, dark-mode contrast).
5. **Docs sync**: Update `docs/` and `src/shared/api-docs-catalog.js` for multi-line presets and new wizard flows.
