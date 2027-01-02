// @ts-check
/**
 * Guided 3-step SSH Host & Key Wizard modal for Local SSH (`/ssh`).
 *
 * Reuses shared `.wizard-*` CSS classes from `src/shared/css/common.scss` and
 * `renderFormModalHtml` from `src/shared/service-dashboard-helpers.js`.
 * Zero inline `<style>` tags.
 */
import { escapeHtml } from '../shared/dashboard-shell.js';
import { renderFormModalHtml } from '../shared/service-dashboard-helpers.js';

/**
 * Source cards for Step 1 of the SSH Host Wizard.
 * @type {ReadonlyArray<{ id: string, title: string, desc: string }>}
 */
export const SSH_WIZARD_SOURCES = Object.freeze([
  {
    id: 'manual',
    title: 'Enter Host Manually',
    desc: 'Add a VPS, Raspberry Pi, or server by hostname/IP, username, and SSH key or agent.',
  },
  {
    id: 'import',
    title: 'Import from ~/.ssh/config',
    desc: 'Automatically discover and import hosts from your local OpenSSH config file.',
  },
]);

/**
 * Renders the Guided SSH Host & Key Wizard `<dialog>` modal HTML.
 *
 * @returns {string}
 */
export function renderSshWizardModalHtml() {
  const cardsHtml = SSH_WIZARD_SOURCES.map(
    (
      s,
      idx
    ) => `<button type="button" class="wizard-card${idx === 0 ? ' is-selected' : ''}" role="radio" aria-checked="${idx === 0 ? 'true' : 'false'}" data-ssh-wiz-source="${escapeHtml(s.id)}">
      <div class="wizard-card-title">${escapeHtml(s.title)}</div>
      <div class="wizard-card-desc">${escapeHtml(s.desc)}</div>
    </button>`
  ).join('\n');

  const bodyHtml = `
    <div class="wizard-header-bar">
      <ol class="wizard-stepper" aria-label="SSH host wizard steps">
        <li class="wizard-step-pill is-active" data-ssh-wiz-pill="1" aria-current="step">1. Source</li>
        <li class="wizard-step-pill" data-ssh-wiz-pill="2">2. Auth &amp; Safety</li>
        <li class="wizard-step-pill" data-ssh-wiz-pill="3">3. Test &amp; Pin</li>
      </ol>
      <div class="wizard-mobile-step" id="ssh-wiz-mobile-step">Step 1 of 3</div>
    </div>

    <div class="wizard-step-panel" data-ssh-wiz-step="1">
      <div class="wizard-group-label">How would you like to add your SSH host?</div>
      <div class="wizard-card-grid" role="radiogroup" aria-label="SSH host source">${cardsHtml}</div>
    </div>

    <div class="wizard-step-panel hidden" data-ssh-wiz-step="2">
      <div id="ssh-wiz-import-fields" class="hidden">
        <div class="field">
          <label for="ssh-wiz-import-content">Optional ~/.ssh/config Snippet (leave blank to read your local ~/.ssh/config automatically)</label>
          <textarea id="ssh-wiz-import-content" class="mono" rows="6" placeholder="Leave blank to import directly from ~/.ssh/config" data-no-autosave="true"></textarea>
        </div>
      </div>

      <div id="ssh-wiz-manual-fields">
        <div class="wizard-field-row">
          <div class="field">
            <label for="ssh-wiz-name">Display Name *</label>
            <input id="ssh-wiz-name" type="text" required placeholder="e.g. prod-vps" data-no-autosave="true" />
          </div>
          <div class="field">
            <label for="ssh-wiz-hostname">Hostname or IP *</label>
            <input id="ssh-wiz-hostname" type="text" required class="mono" placeholder="203.0.113.10" data-no-autosave="true" />
          </div>
        </div>
        <div class="wizard-field-row mt-8">
          <div class="field">
            <label for="ssh-wiz-username">Username</label>
            <input id="ssh-wiz-username" type="text" class="mono" placeholder="ubuntu" data-no-autosave="true" />
          </div>
          <div class="field">
            <label for="ssh-wiz-port">Port</label>
            <input id="ssh-wiz-port" type="number" min="1" max="65535" value="22" data-no-autosave="true" />
          </div>
        </div>
        <div class="wizard-field-row mt-8">
          <div class="field">
            <label for="ssh-wiz-auth-mode">Authentication Method</label>
            <select id="ssh-wiz-auth-mode" data-no-autosave="true">
              <option value="agent">SSH Agent (recommended — no key copied)</option>
              <option value="keyfile">Private Key File Path (e.g. ~/.ssh/id_ed25519)</option>
            </select>
          </div>
          <div class="field hidden" id="ssh-wiz-keyfile-wrap">
            <label for="ssh-wiz-identity">Private Key Path</label>
            <input id="ssh-wiz-identity" type="text" class="mono" placeholder="~/.ssh/id_ed25519" data-no-autosave="true" />
          </div>
        </div>
        <div class="field mt-10">
          <label class="chip-check">
            <input id="ssh-wiz-allow-cmd" type="checkbox" data-no-autosave="true" />
            <span>Allow AI to run remote commands on this host (requires approval)</span>
          </label>
        </div>
        <div class="field mt-4">
          <label class="chip-check">
            <input id="ssh-wiz-allow-files" type="checkbox" data-no-autosave="true" />
            <span>Allow AI SFTP file transfers on this host</span>
          </label>
        </div>
        <div class="field-desc mt-8">
          Host-key verification: On first test, Local SSH displays the server's cryptographic fingerprint so you can verify and pin it before any AI commands run.
        </div>
      </div>
    </div>

    <div class="wizard-step-panel hidden" data-ssh-wiz-step="3">
      <div id="ssh-wiz-review-grid" class="wizard-summary-grid"></div>
      <div id="ssh-wiz-test-out" class="preset-test-output hidden mt-10" role="status" aria-live="polite" data-idiomorph-ignore="true"></div>
      <div class="controls mt-8 hidden" id="ssh-wiz-pin-row">
        <button type="button" class="btn primary" id="ssh-wiz-pin-btn">Trust &amp; Pin Host Key</button>
      </div>
    </div>
  `;

  const footerHtml = `
    <div class="wizard-footer-row">
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="ssh-wiz-back">Back</button>
        <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>
      </div>
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="ssh-wiz-save-test">Save &amp; Test Connection</button>
        <button type="button" class="btn primary" id="ssh-wiz-next">Next</button>
        <button type="button" class="btn primary hidden" id="ssh-wiz-save">Save Host</button>
      </div>
    </div>
  `;

  return renderFormModalHtml({
    id: 'ssh-host-wizard',
    title: 'Guided SSH Host & Key Wizard',
    subtitle: 'Import from ~/.ssh/config or add a host manually with first-connect host-key pinning.',
    size: 'lg',
    errorId: 'ssh-wiz-error',
    bodyHtml,
    footerHtml,
  });
}

/**
 * Renders the inline client script for the Local SSH Host & Key Wizard.
 *
 * @returns {string}
 */
export function renderSshWizardClientJs() {
  return `
  (function initSshHostWizard() {
    const MODAL_ID = 'ssh-host-wizard';
    const ERROR_ID = 'ssh-wiz-error';

    let currentStep = 1;
    let sourceMode = 'manual';
    let lastSavedHostId = '';

    const byId = (id) => document.getElementById(id);
    const val = (id) => {
      const el = byId(id);
      return el && 'value' in el ? String(el.value).trim() : '';
    };
    const setErr = (msg) => {
      if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(ERROR_ID, msg || '');
    };

    function updateStep2Fields() {
      const impBox = byId('ssh-wiz-import-fields');
      const manBox = byId('ssh-wiz-manual-fields');
      if (impBox) impBox.classList.toggle('hidden', sourceMode !== 'import');
      if (manBox) manBox.classList.toggle('hidden', sourceMode === 'import');
      const authSel = byId('ssh-wiz-auth-mode');
      const keyWrap = byId('ssh-wiz-keyfile-wrap');
      if (keyWrap && authSel && 'value' in authSel) {
        keyWrap.classList.toggle('hidden', authSel.value !== 'keyfile');
      }
    }

    function buildManualPayload() {
      const hostname = val('ssh-wiz-hostname');
      if (!hostname) throw new Error('Hostname or IP is required.');
      const name = val('ssh-wiz-name') || hostname;
      const port = Number(val('ssh-wiz-port')) || 22;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Port must be between 1 and 65535.');
      }
      const authMode = val('ssh-wiz-auth-mode') || 'agent';
      const cmdEl = byId('ssh-wiz-allow-cmd');
      const filesEl = byId('ssh-wiz-allow-files');
      return {
        name,
        hostname,
        port,
        username: val('ssh-wiz-username'),
        identityFile: authMode === 'keyfile' ? val('ssh-wiz-identity') : '',
        allowAiCommands: Boolean(cmdEl && 'checked' in cmdEl && cmdEl.checked),
        allowAiFiles: Boolean(filesEl && 'checked' in filesEl && filesEl.checked),
        allowRemoteMcp: false,
      };
    }

    function renderReview() {
      const grid = byId('ssh-wiz-review-grid');
      const testBtn = byId('ssh-wiz-save-test');
      const saveBtn = byId('ssh-wiz-save');
      if (testBtn) testBtn.classList.toggle('hidden', sourceMode === 'import');
      if (saveBtn) saveBtn.textContent = sourceMode === 'import' ? 'Import Hosts Now' : 'Save Host';
      if (!grid) return;
      grid.textContent = '';
      if (sourceMode === 'import') {
        const snippet = val('ssh-wiz-import-content');
        const rows = [
          ['Source', snippet ? 'Pasted SSH Config Snippet' : 'Local ~/.ssh/config'],
          ['Host Key Policy', 'Verify & pin fingerprint on first connect'],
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
        return;
      }
      try {
        const p = buildManualPayload();
        setErr('');
        const rows = [
          ['Host', p.name + ' (' + p.hostname + ':' + p.port + ')'],
          ['Username', p.username || '(system default)'],
          ['Auth', p.identityFile ? 'Key file: ' + p.identityFile : 'SSH Agent'],
          ['AI Access', p.allowAiCommands || p.allowAiFiles ? 'Enabled (approval gated)' : 'Read-Only / Manual only'],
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
      } catch (err) {
        setErr(err && err.message ? err.message : String(err));
      }
    }

    function showStep(stepNum) {
      currentStep = Math.max(1, Math.min(3, stepNum));
      setErr('');
      document.querySelectorAll('[data-ssh-wiz-step]').forEach((el) => {
        el.classList.toggle('hidden', Number(el.getAttribute('data-ssh-wiz-step')) !== currentStep);
      });
      document.querySelectorAll('[data-ssh-wiz-pill]').forEach((el) => {
        const n = Number(el.getAttribute('data-ssh-wiz-pill'));
        el.classList.toggle('is-active', n === currentStep);
        el.classList.toggle('is-done', n < currentStep);
        if (n === currentStep) el.setAttribute('aria-current', 'step');
        else el.removeAttribute('aria-current');
      });
      const mob = byId('ssh-wiz-mobile-step');
      if (mob) mob.textContent = 'Step ' + currentStep + ' of 3';
      const backBtn = byId('ssh-wiz-back');
      const nextBtn = byId('ssh-wiz-next');
      const saveBtn = byId('ssh-wiz-save');
      const testBtn = byId('ssh-wiz-save-test');
      if (backBtn) backBtn.classList.toggle('hidden', currentStep === 1);
      if (nextBtn) nextBtn.classList.toggle('hidden', currentStep === 3);
      if (saveBtn) saveBtn.classList.toggle('hidden', currentStep !== 3);
      if (testBtn) testBtn.classList.toggle('hidden', currentStep !== 3 || sourceMode === 'import');
      if (currentStep === 2) updateStep2Fields();
      if (currentStep === 3) renderReview();
    }

    document.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('[data-action="open-ssh-wizard"]')) {
        lastSavedHostId = '';
        const out = byId('ssh-wiz-test-out');
        const pinRow = byId('ssh-wiz-pin-row');
        if (out) { out.classList.add('hidden'); out.textContent = ''; }
        if (pinRow) pinRow.classList.add('hidden');
        showStep(1);
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog(MODAL_ID);
        return;
      }
      const srcBtn = target.closest('[data-ssh-wiz-source]');
      if (srcBtn) {
        sourceMode = srcBtn.getAttribute('data-ssh-wiz-source') || 'manual';
        document.querySelectorAll('[data-ssh-wiz-source]').forEach((c) => {
          const isSel = c.getAttribute('data-ssh-wiz-source') === sourceMode;
          c.classList.toggle('is-selected', isSel);
          c.setAttribute('aria-checked', isSel ? 'true' : 'false');
        });
        return;
      }
      if (target.id === 'ssh-wiz-back') { showStep(currentStep - 1); return; }
      if (target.id === 'ssh-wiz-next') {
        if (currentStep === 2 && sourceMode === 'manual') {
          try { buildManualPayload(); } catch (err) { setErr(err && err.message ? err.message : String(err)); return; }
        }
        showStep(currentStep + 1);
        return;
      }
      if (target.id === 'ssh-wiz-pin-btn' && lastSavedHostId) {
        if (target instanceof HTMLButtonElement) target.disabled = true;
        try {
          await window.lmcpPostJson('/api/ssh/test', { id: lastSavedHostId, pinHostKey: true });
          const out = byId('ssh-wiz-test-out');
          const pinRow = byId('ssh-wiz-pin-row');
          if (out) out.textContent = 'Host key pinned and connection verified.';
          if (pinRow) pinRow.classList.add('hidden');
          if (typeof window.showToast === 'function') window.showToast('Host key pinned.', { type: 'success' });
          if (typeof refreshSshView === 'function') await refreshSshView();
        } catch (err) {
          setErr('Pin failed: ' + (err && err.message ? err.message : String(err)));
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
        return;
      }
      if (target.id === 'ssh-wiz-save' || target.id === 'ssh-wiz-save-test') {
        const doTest = target.id === 'ssh-wiz-save-test';
        setErr('');
        if (target instanceof HTMLButtonElement) target.disabled = true;
        try {
          if (sourceMode === 'import') {
            const content = val('ssh-wiz-import-content');
            const res = await window.lmcpPostJson('/api/ssh/import', {
              format: 'ssh-config',
              content: content || undefined,
            });
            if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog(MODAL_ID);
            if (typeof window.showToast === 'function') {
              window.showToast('Imported ' + (res.added || 0) + ' new, ' + (res.updated || 0) + ' updated.', { type: 'success' });
            }
            if (typeof refreshSshView === 'function') await refreshSshView();
            return;
          }
          const payload = buildManualPayload();
          const saved = await window.lmcpPostJson('/api/ssh/hosts', payload);
          const hostId = (saved && (saved.id || (saved.host && saved.host.id))) || '';
          lastSavedHostId = String(hostId);
          if (doTest && lastSavedHostId) {
            const csrfToken = (document.querySelector('meta[name="lmcp-csrf"]') || {}).content || '';
            const rawResp = await fetch('/api/ssh/test', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(csrfToken ? { 'X-LMCP-CSRF': csrfToken } : {}),
              },
              body: JSON.stringify({ id: lastSavedHostId, pinHostKey: false }),
            });
            const testRes = await rawResp.json().catch(() => ({ ok: false, error: 'HTTP ' + rawResp.status }));
            const out = byId('ssh-wiz-test-out');
            const pinRow = byId('ssh-wiz-pin-row');
            if (out) {
              if (testRes && testRes.ok) {
                out.textContent = 'Connected to ' + payload.name + ' (' + (testRes.latencyMs || 0) + ' ms).';
                if (pinRow) pinRow.classList.add('hidden');
              } else if (testRes && testRes.needsPin && testRes.fingerprint) {
                out.textContent = 'Unknown host key fingerprint: ' + testRes.fingerprint + '\\nClick "Trust & Pin Host Key" below to verify and pin.';
                if (pinRow) pinRow.classList.remove('hidden');
              } else {
                out.textContent = 'Test failed: ' + (testRes && testRes.error ? testRes.error : 'Unknown error');
                if (pinRow) pinRow.classList.add('hidden');
              }
              out.classList.remove('hidden');
            }
            if (typeof refreshSshView === 'function') await refreshSshView();
          } else {
            if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog(MODAL_ID);
            if (typeof window.showToast === 'function') window.showToast('Saved SSH host "' + payload.name + '".', { type: 'success' });
            if (typeof refreshSshView === 'function') await refreshSshView();
          }
        } catch (err) {
          setErr('Failed: ' + (err && err.message ? err.message : String(err)));
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
      }
    });

    document.addEventListener('change', (ev) => {
      const t = ev.target;
      if (t instanceof HTMLElement && t.id === 'ssh-wiz-auth-mode') updateStep2Fields();
    });
  })();
  `;
}
