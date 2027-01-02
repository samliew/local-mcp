// @ts-check
/**
 * Guided 3-step Task Agent / AI Provider Setup Wizard modal for the Shared Dashboard (`/`).
 *
 * Reuses shared `.wizard-*` CSS classes from `src/shared/css/common.scss` and
 * `renderFormModalHtml` from `src/shared/service-dashboard-helpers.js`.
 * Zero inline `<style>` tags.
 */
import { escapeHtml } from './dashboard-shell.js';
import { renderFormModalHtml } from './service-dashboard-helpers.js';

/**
 * Mode cards for Step 1 of the AI Provider Wizard.
 * @type {ReadonlyArray<{ id: string, title: string, desc: string }>}
 */
export const PROVIDER_WIZARD_MODES = Object.freeze([
  {
    id: 'local',
    title: 'Local Private AI (Ollama / LM Studio)',
    desc: 'Runs entirely on this computer with zero API cost and full privacy.',
  },
  {
    id: 'cloud',
    title: 'Cloud API (Gemini / OpenAI / Anthropic)',
    desc: 'Use your own cloud API key for high-accuracy vision and reasoning tasks.',
  },
  {
    id: 'hybrid',
    title: 'Hybrid (Local First, Cloud Fallback)',
    desc: 'Uses local models when available and falls back to your cloud API automatically.',
  },
]);

/**
 * Renders the Guided AI Provider Wizard `<dialog>` modal HTML.
 *
 * @returns {string}
 */
export function renderProviderWizardModalHtml() {
  const cardsHtml = PROVIDER_WIZARD_MODES.map(
    (
      m,
      idx
    ) => `<button type="button" class="wizard-card${idx === 0 ? ' is-selected' : ''}" role="radio" aria-checked="${idx === 0 ? 'true' : 'false'}" data-prov-wiz-mode="${escapeHtml(m.id)}">
      <div class="wizard-card-title">${escapeHtml(m.title)}</div>
      <div class="wizard-card-desc">${escapeHtml(m.desc)}</div>
    </button>`
  ).join('\n');

  const bodyHtml = `
    <div class="wizard-header-bar">
      <ol class="wizard-stepper" aria-label="AI provider wizard steps">
        <li class="wizard-step-pill is-active" data-prov-wiz-pill="1" aria-current="step">1. Mode</li>
        <li class="wizard-step-pill" data-prov-wiz-pill="2">2. Provider</li>
        <li class="wizard-step-pill" data-prov-wiz-pill="3">3. Probe &amp; Save</li>
      </ol>
      <div class="wizard-mobile-step" id="prov-wiz-mobile-step">Step 1 of 3</div>
    </div>

    <div class="wizard-step-panel" data-prov-wiz-step="1">
      <div class="wizard-group-label">How should Task Agents and the Operator Assistant run?</div>
      <div class="wizard-card-grid" role="radiogroup" aria-label="AI provider mode">${cardsHtml}</div>
    </div>

    <div class="wizard-step-panel hidden" data-prov-wiz-step="2">
      <div id="prov-wiz-local-section">
        <div class="controls mb-8">
          <span class="field-desc flex-1">Scan this computer for running Ollama, LM Studio, or llama.cpp servers.</span>
          <button type="button" class="btn btn-sm" id="prov-wiz-scan-local">Scan Local AI</button>
        </div>
        <div id="prov-wiz-scan-out" class="preset-test-output hidden mb-10" role="status" aria-live="polite" data-idiomorph-ignore="true"></div>
        <div class="field">
          <label for="prov-wiz-local-provider">Preferred Local Runner</label>
          <select id="prov-wiz-local-provider" data-no-autosave="true">
            <option value="ollama">Ollama (Local)</option>
            <option value="lmstudio">LM Studio (Local)</option>
            <option value="llamacpp">llama.cpp (Local)</option>
          </select>
        </div>
      </div>

      <div id="prov-wiz-cloud-section" class="hidden mt-10">
        <div class="wizard-field-row">
          <div class="field">
            <label for="prov-wiz-cloud-provider">Cloud Provider</label>
            <select id="prov-wiz-cloud-provider" data-no-autosave="true">
              <option value="google_ai_studio">Google Gemini (AI Studio)</option>
              <option value="openai">OpenAI</option>
              <option value="anthropic">Anthropic</option>
              <option value="openrouter">OpenRouter</option>
            </select>
          </div>
          <div class="field">
            <label for="prov-wiz-api-key">API Key (stored encrypted)</label>
            <input id="prov-wiz-api-key" type="password" autocomplete="off" placeholder="Leave blank to keep existing key" data-no-autosave="true" />
          </div>
        </div>
      </div>

      <div class="field mt-10">
        <label for="prov-wiz-model">Model Override (optional)</label>
        <input id="prov-wiz-model" type="text" class="mono" placeholder="Leave blank for provider default" data-no-autosave="true" />
      </div>
    </div>

    <div class="wizard-step-panel hidden" data-prov-wiz-step="3">
      <div id="prov-wiz-review-grid" class="wizard-summary-grid"></div>
      <div id="prov-wiz-test-out" class="preset-test-output hidden mt-10" role="status" aria-live="polite" data-idiomorph-ignore="true"></div>
    </div>
  `;

  const footerHtml = `
    <div class="wizard-footer-row">
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="prov-wiz-back">Back</button>
        <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>
      </div>
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="prov-wiz-save-test">Save &amp; Test Prompt</button>
        <button type="button" class="btn primary" id="prov-wiz-next">Next</button>
        <button type="button" class="btn primary hidden" id="prov-wiz-save">Save Provider</button>
      </div>
    </div>
  `;

  return renderFormModalHtml({
    id: 'shared-provider-wizard',
    title: 'Guided AI Provider Wizard',
    subtitle: 'Set up local Ollama/LM Studio or a cloud API key and verify with a live test prompt.',
    size: 'lg',
    errorId: 'prov-wiz-error',
    bodyHtml,
    footerHtml,
  });
}

/**
 * Renders the inline client script for the Shared Dashboard AI Provider Wizard.
 *
 * @returns {string}
 */
export function renderProviderWizardClientJs() {
  return `
  (function initSharedProviderWizard() {
    const MODAL_ID = 'shared-provider-wizard';
    const ERROR_ID = 'prov-wiz-error';

    let currentStep = 1;
    let selectedMode = 'local';

    const byId = (id) => document.getElementById(id);
    const val = (id) => {
      const el = byId(id);
      return el && 'value' in el ? String(el.value).trim() : '';
    };
    const setErr = (msg) => {
      if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(ERROR_ID, msg || '');
    };

    function updateStep2Ui() {
      const localSec = byId('prov-wiz-local-section');
      const cloudSec = byId('prov-wiz-cloud-section');
      if (localSec) localSec.classList.toggle('hidden', selectedMode === 'cloud');
      if (cloudSec) cloudSec.classList.toggle('hidden', selectedMode === 'local');
    }

    function getTargetProvider() {
      if (selectedMode === 'local') return val('prov-wiz-local-provider') || 'ollama';
      if (selectedMode === 'cloud') return val('prov-wiz-cloud-provider') || 'google_ai_studio';
      return 'auto';
    }

    function renderReview() {
      const grid = byId('prov-wiz-review-grid');
      if (!grid) return;
      grid.textContent = '';
      const modeLabel =
        selectedMode === 'local'
          ? 'Local Private AI'
          : selectedMode === 'cloud'
            ? 'Cloud API'
            : 'Hybrid (Local First, Cloud Fallback)';
      const rows = [
        ['Mode', modeLabel],
        ['Assistant Provider', getTargetProvider()],
        ['Model Override', val('prov-wiz-model') || '(provider default)'],
        ['Cloud API Key', val('prov-wiz-api-key') ? 'Will save new encrypted key' : 'Unchanged'],
      ];
      rows.forEach(([k, v]) => {
        const card = document.createElement('div');
        card.className = 'card';
        const l = document.createElement('div');
        l.className = 'muted';
        l.textContent = k;
        const d = document.createElement('div');
        d.className = 'mono';
        d.textContent = v;
        card.appendChild(l);
        card.appendChild(d);
        grid.appendChild(card);
      });
    }

    function showStep(stepNum) {
      currentStep = Math.max(1, Math.min(3, stepNum));
      setErr('');
      document.querySelectorAll('[data-prov-wiz-step]').forEach((el) => {
        el.classList.toggle('hidden', Number(el.getAttribute('data-prov-wiz-step')) !== currentStep);
      });
      document.querySelectorAll('[data-prov-wiz-pill]').forEach((el) => {
        const n = Number(el.getAttribute('data-prov-wiz-pill'));
        el.classList.toggle('is-active', n === currentStep);
        el.classList.toggle('is-done', n < currentStep);
        if (n === currentStep) el.setAttribute('aria-current', 'step');
        else el.removeAttribute('aria-current');
      });
      const mob = byId('prov-wiz-mobile-step');
      if (mob) mob.textContent = 'Step ' + currentStep + ' of 3';
      const backBtn = byId('prov-wiz-back');
      const nextBtn = byId('prov-wiz-next');
      const saveBtn = byId('prov-wiz-save');
      const testBtn = byId('prov-wiz-save-test');
      if (backBtn) backBtn.classList.toggle('hidden', currentStep === 1);
      if (nextBtn) nextBtn.classList.toggle('hidden', currentStep === 3);
      if (saveBtn) saveBtn.classList.toggle('hidden', currentStep !== 3);
      if (testBtn) testBtn.classList.toggle('hidden', currentStep !== 3);
      if (currentStep === 2) updateStep2Ui();
      if (currentStep === 3) renderReview();
    }

    document.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('[data-action="open-provider-wizard"]')) {
        const testOut = byId('prov-wiz-test-out');
        const scanOut = byId('prov-wiz-scan-out');
        if (testOut) { testOut.classList.add('hidden'); testOut.textContent = ''; }
        if (scanOut) { scanOut.classList.add('hidden'); scanOut.textContent = ''; }
        showStep(1);
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog(MODAL_ID);
        return;
      }
      const modeBtn = target.closest('[data-prov-wiz-mode]');
      if (modeBtn) {
        selectedMode = modeBtn.getAttribute('data-prov-wiz-mode') || 'local';
        document.querySelectorAll('[data-prov-wiz-mode]').forEach((c) => {
          const isSel = c.getAttribute('data-prov-wiz-mode') === selectedMode;
          c.classList.toggle('is-selected', isSel);
          c.setAttribute('aria-checked', isSel ? 'true' : 'false');
        });
        return;
      }
      if (target.id === 'prov-wiz-scan-local') {
        setErr('');
        if (target instanceof HTMLButtonElement) target.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/agent/probe', {});
          const runners = (res && res.status && res.status.agent && res.status.agent.localRunners) || [];
          const online = runners.filter((r) => r && (r.online || r.available));
          const scanOut = byId('prov-wiz-scan-out');
          if (scanOut) {
            scanOut.textContent =
              online.length > 0
                ? 'Detected local runners: ' + online.map((r) => r.name || r.label || r.id).join(', ')
                : 'No local AI runners detected yet. Start Ollama or LM Studio and scan again.';
            scanOut.classList.remove('hidden');
          }
        } catch (err) {
          setErr('Scan failed: ' + (err && err.message ? err.message : String(err)));
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
        return;
      }
      if (target.id === 'prov-wiz-back') { showStep(currentStep - 1); return; }
      if (target.id === 'prov-wiz-next') { showStep(currentStep + 1); return; }
      if (target.id === 'prov-wiz-save' || target.id === 'prov-wiz-save-test') {
        const doTest = target.id === 'prov-wiz-save-test';
        setErr('');
        if (target instanceof HTMLButtonElement) target.disabled = true;
        try {
          const apiKey = val('prov-wiz-api-key');
          const cloudProv = val('prov-wiz-cloud-provider') || 'google_ai_studio';
          if (apiKey && selectedMode !== 'local') {
            await window.lmcpPostJson('/api/agent/secrets', { [cloudProv]: apiKey });
            const keyEl = byId('prov-wiz-api-key');
            if (keyEl && 'value' in keyEl) keyEl.value = '';
          }
          await window.lmcpPostJson('/api/settings', {
            assistantProvider: getTargetProvider(),
            assistantModel: val('prov-wiz-model'),
          });
          if (doTest) {
            const testRes = await window.lmcpPostJson('/api/agent/test', {});
            const out = byId('prov-wiz-test-out');
            if (out) {
              out.textContent =
                testRes && testRes.ok
                  ? 'OK (' + (testRes.providerId || 'agent') + ' / ' + (testRes.model || 'default') + ' in ' + (testRes.latencyMs || 0) + ' ms): ' + (testRes.reply || '')
                  : 'Test failed: ' + (testRes && testRes.error ? testRes.error : 'No ready provider found.');
              out.classList.remove('hidden');
            }
            if (typeof window.showToast === 'function') {
              window.showToast(testRes && testRes.ok ? 'AI provider verified.' : 'Provider saved; test failed.', {
                type: testRes && testRes.ok ? 'success' : 'error',
              });
            }
          } else {
            if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog(MODAL_ID);
            if (typeof window.showToast === 'function') window.showToast('AI provider settings saved.', { type: 'success' });
          }
        } catch (err) {
          setErr('Failed: ' + (err && err.message ? err.message : String(err)));
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
      }
    });
  })();
  `;
}
