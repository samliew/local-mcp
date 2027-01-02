// @ts-check
/**
 * Guided 4-step Workflow & Trigger Wizard modal for Local Automation (`/automation`).
 *
 * Reuses shared `.wizard-*` CSS classes from `src/shared/css/common.scss` and
 * `renderFormModalHtml` from `src/shared/service-dashboard-helpers.js`.
 * Zero inline `<style>` tags.
 */
import { escapeHtml } from '../shared/dashboard-shell.js';
import { renderFormModalHtml } from '../shared/service-dashboard-helpers.js';

/**
 * Built-in starter templates for Step 1 of the Workflow Wizard.
 * @type {ReadonlyArray<{ id: string, title: string, desc: string, triggerMode: string, wfName: string, wfDesc: string, steps: Array<{ id: string, service: string, tool: string, args: Record<string, unknown>, readOnlyHint: boolean }> }>}
 */
export const AUTOMATION_WIZARD_TEMPLATES = Object.freeze([
  {
    id: 'daily_check',
    title: 'Daily Scheduled Check',
    desc: 'Run a read-only check every morning (e.g. list project files or check git status).',
    triggerMode: 'schedule',
    wfName: 'Daily Project Check',
    wfDesc: 'Checks mounted project status every morning.',
    steps: [{ id: 'step_1', service: 'folder', tool: 'list_directory', args: { path: '.' }, readOnlyHint: true }],
  },
  {
    id: 'webhook_run',
    title: 'Webhook to Action',
    desc: 'Trigger a workflow securely from GitHub, Zapier, n8n, or Home Assistant via HMAC webhook.',
    triggerMode: 'webhook',
    wfName: 'Inbound Webhook Handler',
    wfDesc: 'Runs automatically when a signed webhook request arrives.',
    steps: [
      { id: 'step_1', service: 'terminal', tool: 'terminal_run_preset', args: { presetId: '' }, readOnlyHint: false },
    ],
  },
  {
    id: 'folder_watch',
    title: 'Folder Change Watcher',
    desc: 'React automatically when files are added or changed in a mounted folder.',
    triggerMode: 'fileWatch',
    wfName: 'Folder Watch Action',
    wfDesc: 'Inspects newly updated files in a mounted folder.',
    steps: [{ id: 'step_1', service: 'folder', tool: 'list_directory', args: { path: '.' }, readOnlyHint: true }],
  },
  {
    id: 'custom',
    title: 'Custom Multi-Step Workflow',
    desc: 'Start from scratch and chain tools across Browser, Folder, Terminal, DB, or Connectors.',
    triggerMode: 'manual',
    wfName: 'Custom Workflow',
    wfDesc: 'Repeatable multi-step workflow.',
    steps: [{ id: 'step_1', service: 'folder', tool: 'list_directory', args: { path: '.' }, readOnlyHint: true }],
  },
]);

/**
 * Common tools per service for quick selection in Step 3.
 * @type {Record<string, ReadonlyArray<{ tool: string, label: string, sampleArgs: Record<string, unknown>, readOnly: boolean }>>}
 */
export const AUTOMATION_WIZARD_SERVICE_TOOLS = Object.freeze({
  folder: [
    { tool: 'list_directory', label: 'List Directory', sampleArgs: { path: '.' }, readOnly: true },
    { tool: 'search_files', label: 'Search Files', sampleArgs: { query: 'TODO' }, readOnly: true },
    { tool: 'git_status', label: 'Git Status', sampleArgs: { path: '.' }, readOnly: true },
    { tool: 'folder_run_preset', label: 'Run Folder Preset', sampleArgs: { presetId: '' }, readOnly: false },
  ],
  terminal: [
    { tool: 'terminal_run_preset', label: 'Run Terminal Preset', sampleArgs: { presetId: '' }, readOnly: false },
    { tool: 'terminal_exec', label: 'Run One-Shot Command', sampleArgs: { command: 'git status' }, readOnly: false },
  ],
  browser: [
    {
      tool: 'browser_read_article',
      label: 'Read Web Page',
      sampleArgs: { url: 'https://example.com' },
      readOnly: true,
    },
    { tool: 'browser_extract', label: 'Extract Page Data', sampleArgs: { url: 'https://example.com' }, readOnly: true },
  ],
  download: [{ tool: 'download_list', label: 'List Downloads', sampleArgs: {}, readOnly: true }],
  db: [{ tool: 'db_query', label: 'Run SQL Query', sampleArgs: { connectionId: '', sql: 'SELECT 1' }, readOnly: true }],
  connector: [
    {
      tool: 'connector_call',
      label: 'Call API Connector',
      sampleArgs: { connectionId: '', method: 'GET', path: '/' },
      readOnly: true,
    },
  ],
  desktop: [{ tool: 'desktop_snapshot', label: 'Capture Desktop Snapshot', sampleArgs: {}, readOnly: true }],
});

/**
 * Renders the Guided Workflow Wizard `<dialog>` modal HTML.
 *
 * @returns {string}
 */
export function renderAutomationWizardModalHtml() {
  const modalId = 'automation-workflow-wizard';
  const cardsHtml = AUTOMATION_WIZARD_TEMPLATES.map(
    (
      tpl
    ) => `<button type="button" class="wizard-card" role="radio" aria-checked="false" data-auto-wiz-tpl="${escapeHtml(tpl.id)}">
      <div class="wizard-card-title">${escapeHtml(tpl.title)}</div>
      <div class="wizard-card-desc">${escapeHtml(tpl.desc)}</div>
    </button>`
  ).join('\n');

  const bodyHtml = `
    <div class="wizard-header-bar">
      <ol class="wizard-stepper" aria-label="Workflow wizard steps">
        <li class="wizard-step-pill is-active" data-auto-wiz-pill="1" aria-current="step">1. Goal</li>
        <li class="wizard-step-pill" data-auto-wiz-pill="2">2. Trigger</li>
        <li class="wizard-step-pill" data-auto-wiz-pill="3">3. Steps</li>
        <li class="wizard-step-pill" data-auto-wiz-pill="4">4. Review</li>
      </ol>
      <div class="wizard-mobile-step" id="auto-wiz-mobile-step">Step 1 of 4</div>
    </div>

    <div class="wizard-step-panel" data-auto-wiz-step="1">
      <div class="wizard-group-label">What would you like to automate?</div>
      <div class="wizard-card-grid" role="radiogroup" aria-label="Workflow starter template">${cardsHtml}</div>
      <div class="wizard-field-row mt-10">
        <div class="field">
          <label for="auto-wiz-name">Workflow Name</label>
          <input id="auto-wiz-name" type="text" required placeholder="e.g. Daily Project Check" data-no-autosave="true" />
        </div>
        <div class="field">
          <label for="auto-wiz-id">Workflow ID</label>
          <input id="auto-wiz-id" type="text" class="mono" placeholder="daily-project-check" data-no-autosave="true" />
        </div>
      </div>
      <div class="field mt-8">
        <label for="auto-wiz-desc">Description (optional)</label>
        <input id="auto-wiz-desc" type="text" placeholder="Short explanation of what this workflow does" data-no-autosave="true" />
      </div>
      <div class="field mt-8">
        <label class="chip-check">
          <input id="auto-wiz-expose" type="checkbox" data-no-autosave="true" />
          <span>Expose as a reusable AI macro tool (<code>macro_&lt;id&gt;</code>)</span>
        </label>
      </div>
    </div>

    <div class="wizard-step-panel hidden" data-auto-wiz-step="2">
      <div class="field">
        <label for="auto-wiz-trigger-mode">When should this workflow run?</label>
        <select id="auto-wiz-trigger-mode" data-no-autosave="true">
          <option value="manual">Manual only (run on demand)</option>
          <option value="schedule">On a schedule (plain-English cron builder)</option>
          <option value="webhook">Inbound Webhook (HMAC-SHA256 signed POST)</option>
          <option value="fileWatch">When files change in a mounted folder</option>
          <option value="downloadComplete">When a download finishes</option>
        </select>
      </div>

      <div id="auto-wiz-trig-schedule" class="mt-10 hidden">
        <div class="wizard-field-row">
          <div class="field">
            <label for="auto-wiz-sched-freq">Frequency</label>
            <select id="auto-wiz-sched-freq" data-no-autosave="true">
              <option value="daily">Every day</option>
              <option value="weekdays">Every weekday (Mon-Fri)</option>
              <option value="weekly">Every week on Monday</option>
              <option value="every15">Every 15 minutes</option>
              <option value="hourly">Every hour</option>
              <option value="custom">Custom cron expression</option>
            </select>
          </div>
          <div class="field" id="auto-wiz-sched-time-wrap">
            <label for="auto-wiz-sched-time">Time of day</label>
            <input id="auto-wiz-sched-time" type="time" value="09:00" data-no-autosave="true" />
          </div>
        </div>
        <div class="wizard-field-row mt-8">
          <div class="field">
            <label for="auto-wiz-sched-cron">Generated Cron Expression</label>
            <input id="auto-wiz-sched-cron" type="text" class="mono" value="0 9 * * *" data-no-autosave="true" />
          </div>
          <div class="field">
            <label for="auto-wiz-sched-tz">Timezone</label>
            <input id="auto-wiz-sched-tz" type="text" class="mono" value="UTC" data-no-autosave="true" />
          </div>
        </div>
        <div id="auto-wiz-sched-summary" class="field-desc mt-8">Runs every day at 09:00.</div>
      </div>

      <div id="auto-wiz-trig-webhook" class="mt-10 hidden">
        <div class="field-desc">
          After saving, click the key button in the Workflows table to generate your one-time HMAC-SHA256 signing secret.
          Inbound endpoint: <code id="auto-wiz-webhook-path">POST /automation/hook/custom-workflow</code>
        </div>
      </div>

      <div id="auto-wiz-trig-filewatch" class="mt-10 hidden">
        <div class="wizard-field-row">
          <div class="field">
            <label for="auto-wiz-fw-mount">Mounted Folder Name</label>
            <input id="auto-wiz-fw-mount" type="text" placeholder="e.g. workspace" data-no-autosave="true" />
          </div>
          <div class="field">
            <label for="auto-wiz-fw-glob">File Pattern (glob)</label>
            <input id="auto-wiz-fw-glob" type="text" class="mono" value="**/*" data-no-autosave="true" />
          </div>
        </div>
      </div>

      <div id="auto-wiz-trig-download" class="mt-10 hidden">
        <div class="field">
          <label for="auto-wiz-dl-status">Trigger when download status is</label>
          <select id="auto-wiz-dl-status" data-no-autosave="true">
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
          </select>
        </div>
      </div>
    </div>

    <div class="wizard-step-panel hidden" data-auto-wiz-step="3">
      <div class="controls mb-10">
        <span class="field-desc flex-1">Add one or more ordered steps. Each step can reference outputs from earlier steps.</span>
        <button type="button" class="btn btn-sm" id="auto-wiz-add-step">+ Add Step</button>
      </div>
      <div id="auto-wiz-steps-list" data-idiomorph-ignore="true"></div>
    </div>

    <div class="wizard-step-panel hidden" data-auto-wiz-step="4">
      <div id="auto-wiz-review-summary" class="wizard-summary-grid"></div>
      <div id="auto-wiz-safety-note" class="preset-preflight-warn hidden mt-8" role="status" aria-live="polite"></div>
      <div class="field mt-10">
        <div id="auto-wiz-json-label" class="wizard-group-label">Generated Workflow Definition (JSON)</div>
        <pre id="auto-wiz-json-preview" class="snippet" aria-labelledby="auto-wiz-json-label" data-idiomorph-ignore="true"></pre>
      </div>
      <div id="auto-wiz-dryrun-out" class="preset-test-output hidden mt-8" role="status" aria-live="polite" data-idiomorph-ignore="true"></div>
    </div>
  `;

  const footerHtml = `
    <div class="wizard-footer-row">
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="auto-wiz-back">Back</button>
        <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>
      </div>
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="auto-wiz-open-raw">Edit Raw YAML</button>
        <button type="button" class="btn hidden" id="auto-wiz-save-dryrun">Save &amp; Dry Run</button>
        <button type="button" class="btn primary" id="auto-wiz-next">Next</button>
        <button type="button" class="btn primary hidden" id="auto-wiz-save">Save Workflow</button>
      </div>
    </div>
  `;

  return renderFormModalHtml({
    id: modalId,
    title: 'Guided Workflow Wizard',
    subtitle: 'Create a scheduled, webhook, file-watch, or multi-step workflow without hand-writing YAML.',
    size: 'lg',
    errorId: 'auto-wiz-error',
    bodyHtml,
    footerHtml,
  });
}

/**
 * Renders the inline client script controlling the Local Automation Workflow Wizard.
 *
 * @returns {string}
 */
export function renderAutomationWizardClientJs() {
  const templatesJson = JSON.stringify(AUTOMATION_WIZARD_TEMPLATES).replace(/</g, '\\u003c');
  const serviceToolsJson = JSON.stringify(AUTOMATION_WIZARD_SERVICE_TOOLS).replace(/</g, '\\u003c');

  return `
  (function initAutomationWorkflowWizard() {
    const MODAL_ID = 'automation-workflow-wizard';
    const ERROR_ID = 'auto-wiz-error';
    const TEMPLATES = ${templatesJson};
    const SERVICE_TOOLS = ${serviceToolsJson};
    const SERVICES = ['folder', 'terminal', 'browser', 'download', 'db', 'connector', 'desktop'];

    let currentStep = 1;
    let stepsState = [
      { id: 'step_1', service: 'folder', tool: 'list_directory', argsText: '{"path":"."}', readOnlyHint: true },
    ];

    const byId = (id) => document.getElementById(id);
    const setErr = (msg) => {
      if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(ERROR_ID, msg || '');
    };
    const slugify = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'custom-workflow';

    function updateCronFromPlainEnglish() {
      const freqEl = byId('auto-wiz-sched-freq');
      const timeEl = byId('auto-wiz-sched-time');
      const timeWrap = byId('auto-wiz-sched-time-wrap');
      const cronEl = byId('auto-wiz-sched-cron');
      const sumEl = byId('auto-wiz-sched-summary');
      const freq = freqEl && 'value' in freqEl ? String(freqEl.value) : 'daily';
      const timeVal = timeEl && 'value' in timeEl ? String(timeEl.value || '09:00') : '09:00';
      const parts = timeVal.split(':');
      const hh = Math.max(0, Math.min(23, Number(parts[0]) || 9));
      const mm = Math.max(0, Math.min(59, Number(parts[1]) || 0));
      const hhStr = String(hh).padStart(2, '0');
      const mmStr = String(mm).padStart(2, '0');
      const needsTime = freq === 'daily' || freq === 'weekdays' || freq === 'weekly';
      if (timeWrap) timeWrap.classList.toggle('hidden', !needsTime);
      let cron = cronEl && 'value' in cronEl ? String(cronEl.value) : '0 9 * * *';
      let label = 'Custom cron: ' + cron;
      if (freq === 'daily') {
        cron = mm + ' ' + hh + ' * * *';
        label = 'Runs every day at ' + hhStr + ':' + mmStr + '.';
      } else if (freq === 'weekdays') {
        cron = mm + ' ' + hh + ' * * 1-5';
        label = 'Runs Monday to Friday at ' + hhStr + ':' + mmStr + '.';
      } else if (freq === 'weekly') {
        cron = mm + ' ' + hh + ' * * 1';
        label = 'Runs every Monday at ' + hhStr + ':' + mmStr + '.';
      } else if (freq === 'every15') {
        cron = '*/15 * * * *';
        label = 'Runs every 15 minutes.';
      } else if (freq === 'hourly') {
        cron = '0 * * * *';
        label = 'Runs at the start of every hour.';
      }
      if (freq !== 'custom' && cronEl && 'value' in cronEl) cronEl.value = cron;
      if (sumEl) sumEl.textContent = label;
    }

    function updateTriggerPanels() {
      const modeEl = byId('auto-wiz-trigger-mode');
      const mode = modeEl && 'value' in modeEl ? String(modeEl.value) : 'manual';
      const map = {
        schedule: 'auto-wiz-trig-schedule',
        webhook: 'auto-wiz-trig-webhook',
        fileWatch: 'auto-wiz-trig-filewatch',
        downloadComplete: 'auto-wiz-trig-download',
      };
      Object.entries(map).forEach(([k, elId]) => {
        const el = byId(elId);
        if (el) el.classList.toggle('hidden', mode !== k);
      });
      const idEl = byId('auto-wiz-id');
      const hookPathEl = byId('auto-wiz-webhook-path');
      if (hookPathEl) {
        const wfId = slugify(idEl && 'value' in idEl ? idEl.value : 'custom-workflow');
        hookPathEl.textContent = 'POST /automation/hook/' + wfId;
      }
    }

    function renderStepsList() {
      const container = byId('auto-wiz-steps-list');
      if (!container) return;
      container.textContent = '';
      stepsState.forEach((st, idx) => {
        const card = document.createElement('div');
        card.className = 'card mb-10';
        const header = document.createElement('div');
        header.className = 'controls mb-8';
        const title = document.createElement('strong');
        title.textContent = 'Step ' + (idx + 1) + ' (' + st.id + ')';
        header.appendChild(title);
        if (stepsState.length > 1) {
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'btn btn-sm danger';
          rmBtn.textContent = 'Remove';
          rmBtn.onclick = () => {
            stepsState.splice(idx, 1);
            stepsState.forEach((s, i) => { s.id = 'step_' + (i + 1); });
            renderStepsList();
          };
          header.appendChild(rmBtn);
        }
        card.appendChild(header);

        const row = document.createElement('div');
        row.className = 'wizard-field-row';

        const svcWrap = document.createElement('div');
        svcWrap.className = 'field';
        const svcLbl = document.createElement('label');
        svcLbl.textContent = 'Service';
        const svcSel = document.createElement('select');
        SERVICES.forEach((s) => {
          const opt = document.createElement('option');
          opt.value = s;
          opt.textContent = s;
          if (s === st.service) opt.selected = true;
          svcSel.appendChild(opt);
        });
        svcWrap.appendChild(svcLbl);
        svcWrap.appendChild(svcSel);

        const toolWrap = document.createElement('div');
        toolWrap.className = 'field';
        const toolLbl = document.createElement('label');
        toolLbl.textContent = 'Tool';
        const toolInput = document.createElement('input');
        toolInput.type = 'text';
        toolInput.className = 'mono';
        toolInput.value = st.tool;
        toolInput.placeholder = 'Tool name';
        toolInput.oninput = () => { st.tool = toolInput.value.trim(); };

        const presetsRow = document.createElement('div');
        presetsRow.className = 'wizard-inline-pills mt-4';
        const renderToolPills = (svcName) => {
          presetsRow.textContent = '';
          const tools = SERVICE_TOOLS[svcName] || [];
          tools.forEach((t) => {
            const p = document.createElement('button');
            p.type = 'button';
            p.className = 'pill';
            p.textContent = t.label;
            p.onclick = () => {
              st.tool = t.tool;
              st.argsText = JSON.stringify(t.sampleArgs);
              st.readOnlyHint = Boolean(t.readOnly);
              toolInput.value = t.tool;
              argsInput.value = st.argsText;
              roCheck.checked = st.readOnlyHint;
            };
            presetsRow.appendChild(p);
          });
        };
        svcSel.onchange = () => {
          st.service = svcSel.value;
          const first = (SERVICE_TOOLS[st.service] || [])[0];
          if (first) {
            st.tool = first.tool;
            st.argsText = JSON.stringify(first.sampleArgs);
            st.readOnlyHint = Boolean(first.readOnly);
            toolInput.value = st.tool;
            argsInput.value = st.argsText;
            roCheck.checked = st.readOnlyHint;
          }
          renderToolPills(st.service);
        };
        toolWrap.appendChild(toolLbl);
        toolWrap.appendChild(toolInput);
        toolWrap.appendChild(presetsRow);
        row.appendChild(svcWrap);
        row.appendChild(toolWrap);
        card.appendChild(row);

        const argsWrap = document.createElement('div');
        argsWrap.className = 'field mt-8';
        const argsLbl = document.createElement('label');
        argsLbl.textContent = 'Arguments (JSON object)';
        const argsInput = document.createElement('input');
        argsInput.type = 'text';
        argsInput.className = 'mono';
        argsInput.value = st.argsText || '{}';
        argsInput.oninput = () => { st.argsText = argsInput.value; };
        argsWrap.appendChild(argsLbl);
        argsWrap.appendChild(argsInput);

        if (idx > 0) {
          const refRow = document.createElement('div');
          refRow.className = 'wizard-inline-pills mt-4';
          for (let prev = 0; prev < idx; prev++) {
            const refBtn = document.createElement('button');
            refBtn.type = 'button';
            refBtn.className = 'pill';
            const expr = '{{ steps.step_' + (prev + 1) + '.output }}';
            refBtn.textContent = '+ Insert Step ' + (prev + 1) + ' output';
            refBtn.onclick = () => {
              try {
                const parsed = JSON.parse(argsInput.value || '{}');
                parsed.input = expr;
                argsInput.value = JSON.stringify(parsed);
              } catch {
                argsInput.value = JSON.stringify({ input: expr });
              }
              st.argsText = argsInput.value;
            };
            refRow.appendChild(refBtn);
          }
          argsWrap.appendChild(refRow);
        }
        card.appendChild(argsWrap);

        const roWrap = document.createElement('div');
        roWrap.className = 'field mt-8';
        const roLbl = document.createElement('label');
        roLbl.className = 'chip-check';
        const roCheck = document.createElement('input');
        roCheck.type = 'checkbox';
        roCheck.checked = Boolean(st.readOnlyHint);
        roCheck.onchange = () => { st.readOnlyHint = roCheck.checked; };
        const roSpan = document.createElement('span');
        roSpan.textContent = 'Read-only step (safe for unattended schedules)';
        roLbl.appendChild(roCheck);
        roLbl.appendChild(roSpan);
        roWrap.appendChild(roLbl);
        card.appendChild(roWrap);

        renderToolPills(st.service);
        container.appendChild(card);
      });
    }

    function buildWorkflowPayload() {
      const nameEl = byId('auto-wiz-name');
      const idEl = byId('auto-wiz-id');
      const descEl = byId('auto-wiz-desc');
      const exposeEl = byId('auto-wiz-expose');
      const modeEl = byId('auto-wiz-trigger-mode');

      const name = (nameEl && 'value' in nameEl ? String(nameEl.value).trim() : '') || 'Custom Workflow';
      const id = slugify(idEl && 'value' in idEl && idEl.value.trim() ? idEl.value : name);
      const description = descEl && 'value' in descEl ? String(descEl.value).trim() : '';
      const exposeAsTool = Boolean(exposeEl && 'checked' in exposeEl && exposeEl.checked);
      const triggerMode = modeEl && 'value' in modeEl ? String(modeEl.value) : 'manual';

      const steps = stepsState.map((st, idx) => {
        let parsedArgs = {};
        try {
          const obj = JSON.parse(st.argsText || '{}');
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedArgs = obj;
        } catch {
          throw new Error('Step ' + (idx + 1) + ' arguments must be a valid JSON object.');
        }
        if (!st.tool) throw new Error('Step ' + (idx + 1) + ' requires a tool name.');
        return {
          id: 'step_' + (idx + 1),
          service: st.service,
          tool: st.tool,
          args: parsedArgs,
          dependsOn: idx > 0 ? ['step_' + idx] : [],
          readOnlyHint: Boolean(st.readOnlyHint),
        };
      });

      const wf = {
        id,
        name,
        description: description || undefined,
        enabled: true,
        exposeAsTool,
        steps,
      };

      if (triggerMode === 'schedule') {
        const cronEl = byId('auto-wiz-sched-cron');
        const tzEl = byId('auto-wiz-sched-tz');
        const cron = cronEl && 'value' in cronEl ? String(cronEl.value).trim() : '0 9 * * *';
        const timezone = (tzEl && 'value' in tzEl ? String(tzEl.value).trim() : '') || 'UTC';
        wf.schedule = { enabled: true, cron, timezone, allowUnattendedWrite: false };
      } else if (triggerMode === 'webhook') {
        wf.webhook = { enabled: true, allowUnattendedWrite: false };
      } else if (triggerMode === 'fileWatch') {
        const mEl = byId('auto-wiz-fw-mount');
        const gEl = byId('auto-wiz-fw-glob');
        const mount = mEl && 'value' in mEl ? String(mEl.value).trim() : '';
        if (!mount) throw new Error('Enter a mounted folder name for the File Watch trigger.');
        wf.triggers = {
          fileWatch: {
            enabled: true,
            mount,
            glob: (gEl && 'value' in gEl ? String(gEl.value).trim() : '') || '**/*',
            events: ['add', 'change'],
            debounceMs: 1000,
            allowUnattendedWrite: false,
          },
        };
      } else if (triggerMode === 'downloadComplete') {
        const stEl = byId('auto-wiz-dl-status');
        wf.triggers = {
          downloadComplete: {
            enabled: true,
            status: stEl && 'value' in stEl ? String(stEl.value) : 'completed',
            allowUnattendedWrite: false,
          },
        };
      }
      return wf;
    }

    function renderReviewStep() {
      const sumEl = byId('auto-wiz-review-summary');
      const warnEl = byId('auto-wiz-safety-note');
      const preEl = byId('auto-wiz-json-preview');
      try {
        const wf = buildWorkflowPayload();
        setErr('');
        const writeCount = wf.steps.filter((s) => !s.readOnlyHint).length;
        const modeEl = byId('auto-wiz-trigger-mode');
        const mode = modeEl && 'value' in modeEl ? String(modeEl.value) : 'manual';
        if (sumEl) {
          sumEl.textContent = '';
          const pairs = [
            ['Workflow', wf.name + ' (' + wf.id + ')'],
            ['Trigger', mode === 'schedule' ? 'Schedule: ' + wf.schedule.cron : mode],
            ['Steps', wf.steps.length + ' step' + (wf.steps.length === 1 ? '' : 's')],
            ['Safety', writeCount > 0 ? writeCount + ' write step(s)' : 'All read-only'],
          ];
          pairs.forEach(([k, v]) => {
            const box = document.createElement('div');
            box.className = 'card';
            const lbl = document.createElement('div');
            lbl.className = 'muted';
            lbl.textContent = k;
            const val = document.createElement('div');
            val.className = 'mono';
            val.textContent = v;
            box.appendChild(lbl);
            box.appendChild(val);
            sumEl.appendChild(box);
          });
        }
        if (warnEl) {
          const isUnattended = mode !== 'manual';
          if (isUnattended && writeCount > 0) {
            warnEl.textContent = 'Note: Unattended write protection is ON by default. Write steps are blocked during unattended runs unless you explicitly enable allowUnattendedWrite in the workflow YAML.';
            warnEl.classList.remove('hidden');
          } else {
            warnEl.classList.add('hidden');
          }
        }
        if (preEl) preEl.textContent = JSON.stringify(wf, null, 2);
      } catch (err) {
        setErr(err && err.message ? err.message : String(err));
      }
    }

    function showStep(stepNum) {
      currentStep = Math.max(1, Math.min(4, stepNum));
      setErr('');
      document.querySelectorAll('[data-auto-wiz-step]').forEach((el) => {
        el.classList.toggle('hidden', Number(el.getAttribute('data-auto-wiz-step')) !== currentStep);
      });
      document.querySelectorAll('[data-auto-wiz-pill]').forEach((el) => {
        const n = Number(el.getAttribute('data-auto-wiz-pill'));
        el.classList.toggle('is-active', n === currentStep);
        el.classList.toggle('is-done', n < currentStep);
        if (n === currentStep) el.setAttribute('aria-current', 'step');
        else el.removeAttribute('aria-current');
      });
      const mob = byId('auto-wiz-mobile-step');
      if (mob) mob.textContent = 'Step ' + currentStep + ' of 4';
      const backBtn = byId('auto-wiz-back');
      const nextBtn = byId('auto-wiz-next');
      const saveBtn = byId('auto-wiz-save');
      const dryBtn = byId('auto-wiz-save-dryrun');
      const rawBtn = byId('auto-wiz-open-raw');
      if (backBtn) backBtn.classList.toggle('hidden', currentStep === 1);
      if (nextBtn) nextBtn.classList.toggle('hidden', currentStep === 4);
      if (saveBtn) saveBtn.classList.toggle('hidden', currentStep !== 4);
      if (dryBtn) dryBtn.classList.toggle('hidden', currentStep !== 4);
      if (rawBtn) rawBtn.classList.toggle('hidden', currentStep !== 4);
      if (currentStep === 2) {
        updateTriggerPanels();
        updateCronFromPlainEnglish();
      }
      if (currentStep === 3) renderStepsList();
      if (currentStep === 4) renderReviewStep();
    }

    function applyTemplate(tplId) {
      const tpl = TEMPLATES.find((t) => t.id === tplId) || TEMPLATES[0];
      if (!tpl) return;
      const nameEl = byId('auto-wiz-name');
      const idEl = byId('auto-wiz-id');
      const descEl = byId('auto-wiz-desc');
      const modeEl = byId('auto-wiz-trigger-mode');
      if (nameEl && 'value' in nameEl) nameEl.value = tpl.wfName;
      if (idEl && 'value' in idEl) idEl.value = slugify(tpl.wfName);
      if (descEl && 'value' in descEl) descEl.value = tpl.wfDesc;
      if (modeEl && 'value' in modeEl) modeEl.value = tpl.triggerMode;
      stepsState = tpl.steps.map((s, idx) => ({
        id: 'step_' + (idx + 1),
        service: s.service,
        tool: s.tool,
        argsText: JSON.stringify(s.args || {}),
        readOnlyHint: Boolean(s.readOnlyHint),
      }));
      document.querySelectorAll('[data-auto-wiz-tpl]').forEach((c) => {
        const isSel = c.getAttribute('data-auto-wiz-tpl') === tpl.id;
        c.classList.toggle('is-selected', isSel);
        c.setAttribute('aria-checked', isSel ? 'true' : 'false');
      });
    }

    function openWizard() {
      const tzEl = byId('auto-wiz-sched-tz');
      try {
        const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tzEl && 'value' in tzEl && localTz) tzEl.value = localTz;
      } catch { /* ignore */ }
      const dryOut = byId('auto-wiz-dryrun-out');
      if (dryOut) { dryOut.classList.add('hidden'); dryOut.textContent = ''; }
      applyTemplate('daily_check');
      showStep(1);
      if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog(MODAL_ID);
    }

    document.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;
      const openBtn = target.closest('[data-action="open-automation-wizard"]');
      if (openBtn) {
        openWizard();
        return;
      }
      const tplBtn = target.closest('[data-auto-wiz-tpl]');
      if (tplBtn) {
        applyTemplate(tplBtn.getAttribute('data-auto-wiz-tpl') || 'custom');
        return;
      }
      if (target.id === 'auto-wiz-back') { showStep(currentStep - 1); return; }
      if (target.id === 'auto-wiz-next') {
        if (currentStep === 1) {
          const nameEl = byId('auto-wiz-name');
          if (!nameEl || !('value' in nameEl) || !String(nameEl.value).trim()) {
            setErr('Enter a workflow name to continue.');
            return;
          }
        }
        showStep(currentStep + 1);
        return;
      }
      if (target.id === 'auto-wiz-add-step') {
        stepsState.push({
          id: 'step_' + (stepsState.length + 1),
          service: 'folder',
          tool: 'list_directory',
          argsText: '{"path":"."}',
          readOnlyHint: true,
        });
        renderStepsList();
        return;
      }
      if (target.id === 'auto-wiz-open-raw') {
        try {
          const wf = buildWorkflowPayload();
          const ta = byId('wf-editor-source');
          const fmt = byId('wf-editor-format');
          if (fmt && 'value' in fmt) fmt.value = 'json';
          if (ta instanceof HTMLTextAreaElement) {
            ta.value = JSON.stringify(wf, null, 2);
            if (window.LmcpEditor && typeof window.LmcpEditor.syncFromTextarea === 'function') {
              window.LmcpEditor.syncFromTextarea(ta);
            }
          }
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog(MODAL_ID);
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('wf-editor-modal');
        } catch (err) {
          setErr(err && err.message ? err.message : String(err));
        }
        return;
      }
      if (target.id === 'auto-wiz-save' || target.id === 'auto-wiz-save-dryrun') {
        const doDryRun = target.id === 'auto-wiz-save-dryrun';
        try {
          const wf = buildWorkflowPayload();
          setErr('');
          if (target instanceof HTMLButtonElement) target.disabled = true;
          await window.lmcpPostJson('/api/automation/workflows', {
            source: JSON.stringify(wf, null, 2),
            format: 'json',
          });
          if (doDryRun) {
            const dryRes = await window.lmcpPostJson('/api/automation/workflows/dry-run', { id: wf.id });
            const dryOut = byId('auto-wiz-dryrun-out');
            if (dryOut) {
              dryOut.textContent = JSON.stringify(dryRes, null, 2);
              dryOut.classList.remove('hidden');
            }
            if (typeof window.showToast === 'function') window.showToast('Workflow saved and dry-run completed.', { type: 'success' });
            if (typeof refreshView === 'function') await refreshView();
          } else {
            if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog(MODAL_ID);
            if (typeof window.showToast === 'function') window.showToast('Workflow "' + wf.name + '" saved.', { type: 'success' });
            if (typeof refreshView === 'function') await refreshView();
          }
        } catch (err) {
          setErr('Save failed: ' + (err && err.message ? err.message : String(err)));
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
      }
    });

    document.addEventListener('input', (ev) => {
      const t = ev.target;
      if (!(t instanceof HTMLElement)) return;
      if (t.id === 'auto-wiz-name') {
        const idEl = byId('auto-wiz-id');
        if (idEl && 'value' in idEl) idEl.value = slugify(t instanceof HTMLInputElement ? t.value : '');
      }
      if (t.id === 'auto-wiz-sched-time' || t.id === 'auto-wiz-sched-cron') updateCronFromPlainEnglish();
    });

    document.addEventListener('change', (ev) => {
      const t = ev.target;
      if (!(t instanceof HTMLElement)) return;
      if (t.id === 'auto-wiz-trigger-mode') updateTriggerPanels();
      if (t.id === 'auto-wiz-sched-freq') updateCronFromPlainEnglish();
    });
  })();
  `;
}
