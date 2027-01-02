// @ts-check
/**
 * Shared 3-step Guided Command Preset Wizard modal for `/terminal` and `/folder`.
 * Supports single-line and multi-line sequential presets (`shell: false`),
 * `{{param:default}}` placeholders, preflight gotcha checks, and live inline test runs.
 *
 * All styling lives in `src/shared/css/common.scss` (zero inline `<style>` tags).
 */
import { escapeHtml } from './dashboard-shell.js';
import { renderFormModalHtml } from './service-dashboard-helpers.js';

/**
 * Renders the Guided Command Preset Wizard `<dialog>` modal.
 *
 * @param {{
 *   modalId?: string,
 *   mode: 'terminal' | 'folder',
 *   mounts?: Array<{ name: string, readOnly?: boolean }>,
 * }} opts
 * @returns {string}
 */
export function renderPresetWizardModalHtml(opts) {
  const modalId = opts.modalId || 'preset-wizard-modal';
  const isFolder = opts.mode === 'folder';
  const mounts = Array.isArray(opts.mounts) ? opts.mounts : [];
  const mountOptionsHtml = [
    '<option value="">(Any writable mount)</option>',
    ...mounts.map(
      (m) => `<option value="${escapeHtml(m.name)}">${escapeHtml(m.name)}${m.readOnly ? ' (read-only)' : ''}</option>`
    ),
  ].join('');

  const bodyHtml = `<div id="${escapeHtml(modalId)}-panel" data-preset-wizard-mode="${escapeHtml(opts.mode)}">
    <div id="${escapeHtml(modalId)}-live" class="sr-only" role="status" aria-live="polite"></div>
    <div class="wizard-header-bar">
      <span id="${escapeHtml(modalId)}-mobile-step" class="wizard-mobile-step" aria-hidden="true">Step 1 of 3 · Goal</span>
      <ol class="wizard-stepper" aria-label="Preset setup steps">
        <li class="wizard-step-pill is-active" data-pwiz-step-pill="1" aria-current="step">1. Goal</li>
        <li class="wizard-step-pill" data-pwiz-step-pill="2">2. Commands</li>
        <li class="wizard-step-pill" data-pwiz-step-pill="3">3. Review &amp; Test</li>
      </ol>
    </div>

    <div class="wizard-step-panel" data-pwiz-step="1">
      <p class="muted">What do you want this command preset to do? Pick a starting template or start from scratch.</p>
      <div class="wizard-card-grid" role="radiogroup" aria-label="Preset goal">
        <button type="button" class="wizard-card" role="radio" aria-checked="false" data-pwiz-goal="script">
          <span class="wizard-card-title">Run a Local Script <span class="pill">script</span></span>
          <span class="wizard-card-desc">Launch a PowerShell (.ps1), AutoHotKey (.ahk), batch (.bat), Python, Node, or shell script safely.</span>
        </button>
        <button type="button" class="wizard-card" role="radio" aria-checked="false" data-pwiz-goal="build">
          <span class="wizard-card-title">Build, Lint, or Test <span class="pill">dev</span></span>
          <span class="wizard-card-desc">Run npm, pnpm, pytest, cargo, or git commands with optional parameter placeholders.</span>
        </button>
        <button type="button" class="wizard-card" role="radio" aria-checked="false" data-pwiz-goal="sequence">
          <span class="wizard-card-title">Multi-Step Sequence <span class="pill">multi-line</span></span>
          <span class="wizard-card-desc">Run up to 20 commands one after another (stops on first error, no shell injection risk).</span>
        </button>
        <button type="button" class="wizard-card" role="radio" aria-checked="false" data-pwiz-goal="custom">
          <span class="wizard-card-title">Custom Command <span class="pill">custom</span></span>
          <span class="wizard-card-desc">Start with a blank preset and configure your own command, arguments, and timeout.</span>
        </button>
      </div>
      <div class="wizard-preset-group mt-10">
        <h3 class="wizard-group-label">Quick Starters</h3>
        <div class="wizard-inline-pills">
          <button type="button" class="btn" data-pwiz-starter="npm-test">npm test</button>
          <button type="button" class="btn" data-pwiz-starter="git-sync">Git pull &amp; status (2 steps)</button>
          <button type="button" class="btn" data-pwiz-starter="build-test">Build &amp; test (2 steps)</button>
          <button type="button" class="btn" data-pwiz-starter="node-script">Node script</button>
          <button type="button" class="btn" data-pwiz-starter="ahk-script">Windows .ahk / .ps1 script</button>
        </div>
      </div>
    </div>

    <div class="wizard-step-panel hidden" data-pwiz-step="2">
      <div class="form-row">
        <label class="form-label" for="${escapeHtml(modalId)}-name">Preset name</label>
        <input type="text" id="${escapeHtml(modalId)}-name" placeholder="e.g. build-and-test" data-no-autosave="true" />
      </div>
      <div class="form-row">
        <div class="row-between">
          <label class="form-label" for="${escapeHtml(modalId)}-commands">Command(s) — one per line</label>
          <span id="${escapeHtml(modalId)}-step-count" class="pill">0 steps</span>
        </div>
        <textarea id="${escapeHtml(modalId)}-commands" class="mono preset-wizard-textarea" rows="5" placeholder="npm run build&#10;npm test&#10;# Lines starting with # are ignored" data-no-autosave="true"></textarea>
        <div class="wizard-inline-pills mt-6">
          <button type="button" class="btn" data-pwiz-insert-param="true">+ Insert {{param:default}}</button>
          <span class="muted">Wrap paths with spaces in double quotes, e.g. <code>"C:\\My Scripts\\run.ahk"</code>.</span>
        </div>
      </div>
      <div id="${escapeHtml(modalId)}-params-preview" class="muted hidden"></div>
      <div class="wizard-policy-grid mt-10">
        ${
          isFolder
            ? `<div class="form-row">
                <label class="form-label" for="${escapeHtml(modalId)}-mount">Target mount (optional)</label>
                <select id="${escapeHtml(modalId)}-mount" data-no-autosave="true">${mountOptionsHtml}</select>
              </div>`
            : `<div class="form-row">
                <label class="form-label" for="${escapeHtml(modalId)}-cwd">Working directory (optional)</label>
                <input type="text" id="${escapeHtml(modalId)}-cwd" class="mono" placeholder="Default: server working directory" data-no-autosave="true" />
              </div>`
        }
        <div class="form-row">
          <label class="form-label" for="${escapeHtml(modalId)}-timeout">Timeout (seconds)</label>
          <input type="number" id="${escapeHtml(modalId)}-timeout" min="5" max="600" step="5" value="60" data-no-autosave="true" />
        </div>
      </div>
    </div>

    <div class="wizard-step-panel hidden" data-pwiz-step="3">
      <div class="wizard-review-grid">
        <div>
          <div class="muted">Preset Name</div>
          <div id="${escapeHtml(modalId)}-rev-name" class="mono"></div>
        </div>
        <div>
          <div class="muted">${isFolder ? 'Target Mount' : 'Working Directory'}</div>
          <div id="${escapeHtml(modalId)}-rev-scope" class="mono"></div>
        </div>
        <div>
          <div class="muted">Timeout</div>
          <div id="${escapeHtml(modalId)}-rev-timeout" class="mono"></div>
        </div>
      </div>
      <div class="mt-10">
        <div class="form-label">Parsed Steps (<span class="mono">shell: false</span>)</div>
        <ol id="${escapeHtml(modalId)}-rev-steps" class="preset-step-list"></ol>
      </div>
      <div id="${escapeHtml(modalId)}-preflight" class="preset-preflight-warn hidden" role="status"></div>
      <div id="${escapeHtml(modalId)}-test-params" class="hidden mt-10"></div>
      <div class="row mt-10">
        <button type="button" class="btn" id="${escapeHtml(modalId)}-test-btn" data-pwiz-test="true">Test Run</button>
        <span class="muted">Runs these steps immediately without saving yet.</span>
      </div>
      <div id="${escapeHtml(modalId)}-test-output" class="preset-test-output hidden" role="status" aria-live="polite"></div>
    </div>

    <div class="wizard-footer-row mt-12">
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="${escapeHtml(modalId)}-back" data-pwiz-back="true">Back</button>
      </div>
      <div class="wizard-footer-group">
        <button type="button" class="btn" data-pwiz-cancel="true">Cancel</button>
        <button type="button" class="btn primary" id="${escapeHtml(modalId)}-next" data-pwiz-next="true">Next</button>
        <button type="button" class="btn primary hidden" id="${escapeHtml(modalId)}-save" data-pwiz-save="true">Save Preset</button>
      </div>
    </div>
  </div>`;

  return renderFormModalHtml({
    id: modalId,
    title: 'Command Preset Wizard',
    bodyHtml,
    errorId: `${modalId}-error`,
    size: 'lg',
    footerHtml: '',
  });
}

/**
 * Generates client-side JavaScript wiring the Guided Command Preset Wizard modal.
 *
 * @param {{
 *   modalId?: string,
 *   presetsDataElId: string,
 *   presetsEndpoint: string,
 *   testEndpoint: string,
 *   refreshFnName: string,
 *   presetsSectionId?: string,
 *   mode: 'terminal' | 'folder',
 * }} opts
 * @returns {string}
 */
export function renderPresetWizardClientJs(opts) {
  const modalId = JSON.stringify(opts.modalId || 'preset-wizard-modal');
  const dataElId = JSON.stringify(opts.presetsDataElId);
  const presetsEndpoint = JSON.stringify(opts.presetsEndpoint);
  const testEndpoint = JSON.stringify(opts.testEndpoint);
  const refreshFn = opts.refreshFnName;
  const refreshCall = opts.presetsSectionId
    ? `${refreshFn}([${JSON.stringify(opts.presetsSectionId)}])`
    : `${refreshFn}()`;
  const isFolder = opts.mode === 'folder';

  return `
      (function initPresetWizard() {
        const modalId = ${modalId};
        let wizStep = 1;
        let editIndex = -1;

        function getEl(suffix) {
          return document.getElementById(modalId + suffix);
        }

        function readPresetsList() {
          const el = document.getElementById(${dataElId});
          if (!el || !el.textContent) return [];
          try {
            const parsed = JSON.parse(el.textContent);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        }

        function setWizError(msg) {
          const errEl = getEl('-error');
          if (!errEl) return;
          if (!msg) {
            errEl.textContent = '';
            errEl.classList.add('hidden');
          } else {
            errEl.textContent = String(msg);
            errEl.classList.remove('hidden');
          }
        }

        function parseLinesToSteps(rawText) {
          const lines = String(rawText || '').split(/\\r?\\n/);
          const steps = [];
          const warnings = [];
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line || line.startsWith('#')) continue;
            if (/[|&;<>]/.test(line)) {
              warnings.push('Line ' + (i + 1) + ' contains shell operators (|, &&, ;, >, <). Presets run with shell: false — split chained commands onto separate lines.');
            }
            if (/^[A-Za-z]:\\\\[^"]*\\s/.test(line) && !line.startsWith('"')) {
              warnings.push('Line ' + (i + 1) + ' looks like a Windows path with spaces. Wrap the path in double quotes so it is not split into arguments.');
            }
            const tokens = parsePresetCommandLine(line);
            if (!tokens.length || !tokens[0]) continue;
            steps.push({ command: tokens[0], args: tokens.slice(1) });
          }
          if (steps.length > 20) {
            warnings.push('Presets support at most 20 steps (currently ' + steps.length + ').');
          }
          return { steps, warnings };
        }

        function extractPlaceholders(steps) {
          const re = new RegExp("\\\\{\\\\{([A-Za-z_][A-Za-z0-9_-]{0,39})(?::([^}]*))?\\\\}\\\\}", "g");
          const seen = new Map();
          for (const st of steps) {
            for (const arg of (st.args || [])) {
              re.lastIndex = 0;
              let m;
              while ((m = re.exec(String(arg))) !== null) {
                if (!seen.has(m[1])) seen.set(m[1], m[2]);
              }
            }
          }
          return seen;
        }

        function updateStep2Meta() {
          const cmdEl = getEl('-commands');
          const countEl = getEl('-step-count');
          const paramsEl = getEl('-params-preview');
          if (!(cmdEl instanceof HTMLTextAreaElement)) return;
          try {
            const { steps } = parseLinesToSteps(cmdEl.value);
            if (countEl) countEl.textContent = steps.length === 1 ? '1 step' : steps.length + ' steps';
            const params = extractPlaceholders(steps);
            if (paramsEl) {
              if (params.size > 0) {
                const list = Array.from(params.entries())
                  .map(([k, v]) => '{{' + k + (v !== undefined ? ':' + v : '') + '}}')
                  .join(', ');
                paramsEl.textContent = 'Detected parameters: ' + list;
                paramsEl.classList.remove('hidden');
              } else {
                paramsEl.textContent = '';
                paramsEl.classList.add('hidden');
              }
            }
          } catch (e) {
            if (countEl) countEl.textContent = 'Syntax error';
          }
        }

        function populateReview() {
          const nameEl = getEl('-name');
          const cmdEl = getEl('-commands');
          const scopeEl = getEl(${isFolder ? "'-mount'" : "'-cwd'"});
          const timeoutEl = getEl('-timeout');
          const revName = getEl('-rev-name');
          const revScope = getEl('-rev-scope');
          const revTimeout = getEl('-rev-timeout');
          const revSteps = getEl('-rev-steps');
          const preflight = getEl('-preflight');
          const testParams = getEl('-test-params');
          const esc = (v) => (typeof window.escapeHtml === 'function' ? window.escapeHtml(v) : String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
          const nameVal = nameEl instanceof HTMLInputElement ? nameEl.value.trim() : '';
          const scopeVal = scopeEl && 'value' in scopeEl ? String(scopeEl.value || '').trim() : '';
          const timeoutSec = timeoutEl instanceof HTMLInputElement ? Number(timeoutEl.value || 60) : 60;
          if (revName) revName.textContent = nameVal || '(unnamed)';
          if (revScope) revScope.textContent = scopeVal || ${isFolder ? "'(Any writable mount)'" : "'(Default working directory)'"};
          if (revTimeout) revTimeout.textContent = timeoutSec + 's';
          const { steps, warnings } = parseLinesToSteps(cmdEl instanceof HTMLTextAreaElement ? cmdEl.value : '');
          if (revSteps) {
            revSteps.innerHTML = steps
              .map((st, idx) => '<li class="preset-step-item"><span class="pill">Step ' + (idx + 1) + '</span> <code class="mono">' + esc(formatPresetCommandLine(st.command, st.args)) + '</code></li>')
              .join('');
          }
          if (preflight) {
            if (warnings.length > 0) {
              preflight.innerHTML = '<strong>Preflight check:</strong><ul>' + warnings.map((w) => '<li>' + esc(w) + '</li>').join('') + '</ul>';
              preflight.classList.remove('hidden');
            } else {
              preflight.innerHTML = '';
              preflight.classList.add('hidden');
            }
          }
          if (testParams) {
            const params = extractPlaceholders(steps);
            if (params.size > 0) {
              let html = '<div class="form-label">Test Parameter Values</div><div class="wizard-policy-grid">';
              for (const [pName, pDef] of params.entries()) {
                html += '<div class="form-row"><label class="form-label">' + esc(pName) + '</label><input type="text" class="mono" data-pwiz-param="' + esc(pName) + '" value="' + esc(pDef || '') + '" placeholder="' + esc(pDef !== undefined ? 'Default: ' + pDef : 'Required value') + '" data-no-autosave="true" /></div>';
              }
              html += '</div>';
              testParams.innerHTML = html;
              testParams.classList.remove('hidden');
            } else {
              testParams.innerHTML = '';
              testParams.classList.add('hidden');
            }
          }
        }

        function setStep(nextStep) {
          wizStep = nextStep;
          setWizError('');
          const panel = getEl('-panel');
          if (!panel) return;
          const labels = ['Goal', 'Commands', 'Review & Test'];
          const mobileStep = getEl('-mobile-step');
          if (mobileStep) mobileStep.textContent = 'Step ' + wizStep + ' of 3 · ' + (labels[wizStep - 1] || '');
          panel.querySelectorAll('[data-pwiz-step]').forEach((el) => {
            const s = Number(el.getAttribute('data-pwiz-step'));
            el.classList.toggle('hidden', s !== wizStep);
          });
          panel.querySelectorAll('[data-pwiz-step-pill]').forEach((el) => {
            const s = Number(el.getAttribute('data-pwiz-step-pill'));
            el.classList.toggle('is-active', s === wizStep);
            el.classList.toggle('is-done', s < wizStep);
            if (s === wizStep) el.setAttribute('aria-current', 'step');
            else el.removeAttribute('aria-current');
          });
          const backBtn = getEl('-back');
          const nextBtn = getEl('-next');
          const saveBtn = getEl('-save');
          if (backBtn) backBtn.classList.toggle('hidden', wizStep <= 1);
          if (nextBtn) nextBtn.classList.toggle('hidden', wizStep >= 3);
          if (saveBtn) saveBtn.classList.toggle('hidden', wizStep < 3);
          if (wizStep === 2) updateStep2Meta();
          if (wizStep === 3) populateReview();
        }

        function applyTemplate(templateKey) {
          const nameEl = getEl('-name');
          const cmdEl = getEl('-commands');
          if (!(nameEl instanceof HTMLInputElement) || !(cmdEl instanceof HTMLTextAreaElement)) return;
          if (templateKey === 'npm-test') {
            nameEl.value = 'test';
            cmdEl.value = 'npm test';
          } else if (templateKey === 'git-sync') {
            nameEl.value = 'git-sync';
            cmdEl.value = 'git status --short\\ngit pull --ff-only';
          } else if (templateKey === 'build-test') {
            nameEl.value = 'build-and-test';
            cmdEl.value = 'npm run build\\nnpm test';
          } else if (templateKey === 'node-script') {
            nameEl.value = 'run-script';
            cmdEl.value = 'node scripts/{{script:check.mjs}}';
          } else if (templateKey === 'ahk-script') {
            nameEl.value = 'my-script';
            cmdEl.value = '"C:\\\\Path\\\\To\\\\script.ahk"';
          } else if (templateKey === 'script') {
            if (!nameEl.value) nameEl.value = 'run-script';
            if (!cmdEl.value) cmdEl.value = '"C:\\\\Path\\\\To\\\\script.ps1"';
          } else if (templateKey === 'build') {
            if (!nameEl.value) nameEl.value = 'build';
            if (!cmdEl.value) cmdEl.value = 'npm run {{script:build}}';
          } else if (templateKey === 'sequence') {
            if (!nameEl.value) nameEl.value = 'verify';
            if (!cmdEl.value) cmdEl.value = 'npm run lint\\nnpm test';
          }
          updateStep2Meta();
          setStep(2);
        }

        window.openPresetWizard = function openPresetWizard(idx) {
          const dlg = document.getElementById(modalId);
          if (!(dlg instanceof HTMLDialogElement)) return;
          const nameEl = getEl('-name');
          const cmdEl = getEl('-commands');
          const scopeEl = getEl(${isFolder ? "'-mount'" : "'-cwd'"});
          const timeoutEl = getEl('-timeout');
          const testOut = getEl('-test-output');
          if (testOut) {
            testOut.innerHTML = '';
            testOut.classList.add('hidden');
          }
          const presets = readPresetsList();
          if (typeof idx === 'number' && idx >= 0 && presets[idx]) {
            editIndex = idx;
            const p = presets[idx];
            if (nameEl instanceof HTMLInputElement) nameEl.value = String(p.name || '');
            const lines = Array.isArray(p.steps) && p.steps.length > 0
              ? p.steps.map((st) => formatPresetCommandLine(st.command, st.args || []))
              : [formatPresetCommandLine(p.command, p.args || [])];
            if (cmdEl instanceof HTMLTextAreaElement) cmdEl.value = lines.join('\\n');
            if (scopeEl && 'value' in scopeEl) scopeEl.value = String(${isFolder ? "p.mount || ''" : "p.cwd || ''"});
            if (timeoutEl instanceof HTMLInputElement) {
              timeoutEl.value = String(Math.max(5, Math.round((Number(p.timeoutMs) || 60000) / 1000)));
            }
            setStep(2);
          } else {
            editIndex = -1;
            if (nameEl instanceof HTMLInputElement) nameEl.value = '';
            if (cmdEl instanceof HTMLTextAreaElement) cmdEl.value = '';
            if (scopeEl && 'value' in scopeEl) scopeEl.value = '';
            if (timeoutEl instanceof HTMLInputElement) timeoutEl.value = '60';
            setStep(1);
          }
          if (!dlg.open) dlg.showModal();
        };

        document.addEventListener('input', (ev) => {
          const target = ev.target;
          if (target instanceof HTMLElement && target.id === modalId + '-commands') {
            updateStep2Meta();
          }
        });

        document.addEventListener('click', async (ev) => {
          const el = ev.target instanceof Element ? ev.target.closest('button') : null;
          if (!el) return;
          const dlg = document.getElementById(modalId);
          if (!(dlg instanceof HTMLDialogElement) || !dlg.contains(el)) return;

          const goal = el.getAttribute('data-pwiz-goal');
          if (goal) {
            applyTemplate(goal);
            return;
          }
          const starter = el.getAttribute('data-pwiz-starter');
          if (starter) {
            applyTemplate(starter);
            return;
          }
          if (el.getAttribute('data-pwiz-insert-param') === 'true') {
            const cmdEl = getEl('-commands');
            if (cmdEl instanceof HTMLTextAreaElement) {
              const start = cmdEl.selectionStart || cmdEl.value.length;
              const end = cmdEl.selectionEnd || cmdEl.value.length;
              const token = '{{target:default}}';
              cmdEl.value = cmdEl.value.slice(0, start) + token + cmdEl.value.slice(end);
              cmdEl.focus();
              cmdEl.setSelectionRange(start + 2, start + 8);
              updateStep2Meta();
            }
            return;
          }
          if (el.getAttribute('data-pwiz-cancel') === 'true') {
            dlg.close();
            return;
          }
          if (el.getAttribute('data-pwiz-back') === 'true') {
            setStep(Math.max(1, wizStep - 1));
            return;
          }
          if (el.getAttribute('data-pwiz-next') === 'true') {
            if (wizStep === 1) {
              setStep(2);
              return;
            }
            if (wizStep === 2) {
              const nameEl = getEl('-name');
              const cmdEl = getEl('-commands');
              const nameVal = nameEl instanceof HTMLInputElement ? nameEl.value.trim() : '';
              if (!nameVal) {
                setWizError('Please enter a preset name.');
                return;
              }
              try {
                const { steps } = parseLinesToSteps(cmdEl instanceof HTMLTextAreaElement ? cmdEl.value : '');
                if (steps.length === 0) {
                  setWizError('Please enter at least one command.');
                  return;
                }
                if (steps.length > 20) {
                  setWizError('Presets support at most 20 steps.');
                  return;
                }
              } catch (parseErr) {
                setWizError(parseErr && parseErr.message ? parseErr.message : String(parseErr));
                return;
              }
              setStep(3);
              return;
            }
          }
          if (el.getAttribute('data-pwiz-test') === 'true') {
            const nameEl = getEl('-name');
            const cmdEl = getEl('-commands');
            const scopeEl = getEl(${isFolder ? "'-mount'" : "'-cwd'"});
            const timeoutEl = getEl('-timeout');
            const testOut = getEl('-test-output');
            const esc = (v) => (typeof window.escapeHtml === 'function' ? window.escapeHtml(v) : String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
            setWizError('');
            let parsed;
            try {
              parsed = parseLinesToSteps(cmdEl instanceof HTMLTextAreaElement ? cmdEl.value : '');
              if (parsed.steps.length === 0) throw new Error('Enter at least one command to test.');
            } catch (err) {
              setWizError(err && err.message ? err.message : String(err));
              return;
            }
            const params = {};
            dlg.querySelectorAll('[data-pwiz-param]').forEach((inp) => {
              if (inp instanceof HTMLInputElement) {
                const k = inp.getAttribute('data-pwiz-param');
                if (k) params[k] = inp.value;
              }
            });
            const timeoutMs = Math.max(5000, Math.min(600000, Math.round(Number(timeoutEl instanceof HTMLInputElement ? timeoutEl.value : 60) * 1000)));
            const scopeVal = scopeEl && 'value' in scopeEl ? String(scopeEl.value || '').trim() : '';
            if (el instanceof HTMLButtonElement) {
              el.disabled = true;
              el.textContent = 'Testing…';
            }
            if (testOut) {
              testOut.className = 'preset-test-output is-running';
              testOut.textContent = 'Running test…';
            }
            try {
              const res = await window.lmcpPostJson(${testEndpoint}, {
                name: nameEl instanceof HTMLInputElement ? nameEl.value.trim() || 'Test Preset' : 'Test Preset',
                command: parsed.steps[0].command,
                args: parsed.steps[0].args,
                steps: parsed.steps,
                ${isFolder ? 'mount: scopeVal || undefined,' : 'cwd: scopeVal || undefined,'}
                timeoutMs,
                ...(Object.keys(params).length > 0 ? { params } : {}),
              }, { timeoutMs: timeoutMs + 5000 });
              const stdout = String(res.result?.stdout || '').trim();
              const stderr = String(res.result?.stderr || '').trim();
              const out = [stdout, stderr ? '[stderr]\\n' + stderr : ''].filter(Boolean).join('\\n\\n');
              if (testOut) {
                testOut.className = 'preset-test-output is-success';
                testOut.innerHTML = '<strong>Test passed</strong>' + (out ? '<pre class="preset-run-output mono">' + esc(out.slice(0, 3000)) + '</pre>' : '<div class="muted">Completed with exit code 0 (no console output).</div>');
              }
            } catch (err) {
              const errMsg = err && err.message ? err.message : String(err);
              const errData = err && err.data && typeof err.data === 'object' ? err.data : null;
              const out = [errData?.stderr, errData?.stdout].filter(Boolean).join('\\n\\n');
              if (testOut) {
                testOut.className = 'preset-test-output is-error';
                testOut.innerHTML = '<strong>Test failed:</strong> ' + esc(errMsg) + (out ? '<pre class="preset-run-output mono">' + esc(String(out).slice(0, 3000)) + '</pre>' : '');
              }
            } finally {
              if (el instanceof HTMLButtonElement) {
                el.disabled = false;
                el.textContent = 'Test Run';
              }
            }
            return;
          }
          if (el.getAttribute('data-pwiz-save') === 'true') {
            const nameEl = getEl('-name');
            const cmdEl = getEl('-commands');
            const scopeEl = getEl(${isFolder ? "'-mount'" : "'-cwd'"});
            const timeoutEl = getEl('-timeout');
            const nameVal = nameEl instanceof HTMLInputElement ? nameEl.value.trim() : '';
            const scopeVal = scopeEl && 'value' in scopeEl ? String(scopeEl.value || '').trim() : '';
            const timeoutMs = Math.max(5000, Math.min(600000, Math.round(Number(timeoutEl instanceof HTMLInputElement ? timeoutEl.value : 60) * 1000)));
            setWizError('');
            try {
              if (!nameVal) throw new Error('Preset name is required.');
              const { steps } = parseLinesToSteps(cmdEl instanceof HTMLTextAreaElement ? cmdEl.value : '');
              if (steps.length === 0) throw new Error('At least one command is required.');
              if (steps.length > 20) throw new Error('Presets support at most 20 steps.');
              const currentPresets = readPresetsList();
              if (currentPresets.some((p, i) => i !== editIndex && String(p.name || '').trim().toLowerCase() === nameVal.toLowerCase())) {
                throw new Error('A preset named "' + nameVal + '" already exists.');
              }
              const nextPreset = {
                id: editIndex >= 0 && currentPresets[editIndex]?.id ? currentPresets[editIndex].id : 'preset_' + Date.now().toString(36),
                name: nameVal,
                command: steps[0].command,
                args: steps[0].args,
                ...(steps.length > 1 ? { steps } : {}),
                ${isFolder ? 'mount: scopeVal || null,' : '...(scopeVal ? { cwd: scopeVal } : {}),'}
                ...(timeoutMs !== 60000 ? { timeoutMs } : {}),
              };
              const updated = editIndex >= 0
                ? currentPresets.map((p, i) => (i === editIndex ? nextPreset : p))
                : [...currentPresets, nextPreset];
              if (el instanceof HTMLButtonElement) el.disabled = true;
              await window.lmcpPostJson(${presetsEndpoint}, { presets: updated });
              dlg.close();
              if (typeof window.showToast === 'function') {
                window.showToast(editIndex >= 0 ? 'Preset updated' : 'Preset created', { type: 'success' });
              }
              await ${refreshCall};
            } catch (err) {
              setWizError(err && err.message ? err.message : String(err));
            } finally {
              if (el instanceof HTMLButtonElement) el.disabled = false;
            }
          }
        });
      })();
  `;
}
