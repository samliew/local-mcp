// @ts-check
/**
 * Guided 3-step Remote Access & AI Client Connect Wizard modal for the Shared Dashboard (`/`).
 *
 * Reuses shared `.wizard-*` CSS classes from `src/shared/css/common.scss` and
 * `renderFormModalHtml` from `src/shared/service-dashboard-helpers.js`.
 * Zero inline `<style>` tags.
 */
import { escapeHtml } from './dashboard-shell.js';
import { renderFormModalHtml } from './service-dashboard-helpers.js';

/**
 * Access mode options for Step 1.
 * @type {ReadonlyArray<{ id: string, title: string, desc: string }>}
 */
export const CONNECT_ACCESS_MODES = Object.freeze([
  {
    id: 'none',
    title: 'This Computer Only (Localhost)',
    desc: 'Best for Claude Desktop, Cursor, or local IDEs on this machine. No external network exposure.',
  },
  {
    id: 'cloudflare-quick',
    title: 'Web & Mobile AI (Quick Cloudflare Tunnel)',
    desc: 'Instant HTTPS URL with zero Cloudflare account required. Great for testing Gemini or ChatGPT remotely.',
  },
  {
    id: 'cloudflare-named',
    title: 'Always-On Custom Domain (Cloudflare Named)',
    desc: 'Stable HTTPS hostname (e.g. mcp.example.com) using a Cloudflare Zero Trust tunnel token.',
  },
  {
    id: 'tailscale',
    title: 'Private Tailnet (Tailscale Funnel)',
    desc: 'Expose securely over your existing Tailscale HTTPS domain on port 443.',
  },
]);

/**
 * AI client snippet targets for Step 3.
 * @type {ReadonlyArray<{ id: string, label: string }>}
 */
export const CONNECT_AI_CLIENTS = Object.freeze([
  { id: 'claude', label: 'Claude Desktop' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'chatgpt', label: 'ChatGPT' },
  { id: 'custom', label: 'Custom MCP Client' },
]);

/**
 * Renders the Guided Remote Access & Client Connect Wizard modal HTML.
 *
 * @param {{
 *   localUrl?: string,
 *   publicUrl?: string | null,
 *   currentProvider?: string,
 *   linkMode?: string,
 *   cfHostname?: string,
 * }} [opts]
 * @returns {string}
 */
export function renderConnectWizardModalHtml(opts = {}) {
  const localUrl = String(opts.localUrl || 'http://127.0.0.1:8932/mcp');
  const publicUrl = typeof opts.publicUrl === 'string' ? opts.publicUrl : '';
  const currentProvider = String(opts.currentProvider || 'none');
  const linkMode = String(opts.linkMode || 'oauth');
  const cfHostname = String(opts.cfHostname || '');

  const modeCardsHtml = CONNECT_ACCESS_MODES.map(
    (
      m
    ) => `<button type="button" class="wizard-card${m.id === currentProvider ? ' is-selected' : ''}" role="radio" aria-checked="${m.id === currentProvider ? 'true' : 'false'}" data-conn-wiz-mode="${escapeHtml(m.id)}">
      <div class="wizard-card-title">${escapeHtml(m.title)}</div>
      <div class="wizard-card-desc">${escapeHtml(m.desc)}</div>
    </button>`
  ).join('\n');

  const clientPillsHtml = CONNECT_AI_CLIENTS.map(
    (c, idx) =>
      `<button type="button" class="pill${idx === 0 ? ' info' : ''}" data-conn-wiz-client="${escapeHtml(c.id)}">${escapeHtml(c.label)}</button>`
  ).join('\n');

  const bodyHtml = `
    <div class="wizard-header-bar">
      <ol class="wizard-stepper" aria-label="Connect wizard steps">
        <li class="wizard-step-pill is-active" data-conn-wiz-pill="1" aria-current="step">1. Access Mode</li>
        <li class="wizard-step-pill" data-conn-wiz-pill="2">2. Configure</li>
        <li class="wizard-step-pill" data-conn-wiz-pill="3">3. Connect AI</li>
      </ol>
      <div class="wizard-mobile-step" id="conn-wiz-mobile-step">Step 1 of 3</div>
    </div>

    <div class="wizard-step-panel" data-conn-wiz-step="1">
      <div class="wizard-group-label">Where will you use Local MCP?</div>
      <div class="wizard-card-grid" role="radiogroup" aria-label="Remote access mode">${modeCardsHtml}</div>
    </div>

    <div class="wizard-step-panel hidden" data-conn-wiz-step="2">
      <div id="conn-wiz-mode-summary" class="field-desc mb-10"></div>
      <div id="conn-wiz-cf-named-fields" class="hidden">
        <div class="wizard-field-row">
          <div class="field">
            <label for="conn-wiz-cf-hostname">Custom Hostname</label>
            <input id="conn-wiz-cf-hostname" type="text" placeholder="mcp.example.com" value="${escapeHtml(cfHostname)}" data-no-autosave="true" />
          </div>
          <div class="field">
            <label for="conn-wiz-cf-token">Cloudflare Tunnel Token</label>
            <input id="conn-wiz-cf-token" type="password" autocomplete="off" placeholder="Paste write-only tunnel token" data-no-autosave="true" />
          </div>
        </div>
      </div>
      <div id="conn-wiz-auth-fields" class="field mt-10">
        <label for="conn-wiz-link-mode">Remote Authentication Mode</label>
        <select id="conn-wiz-link-mode" data-no-autosave="true">
          <option value="oauth"${linkMode === 'oauth' ? ' selected' : ''}>URL Only (OAuth 2.1 — recommended)</option>
          <option value="token"${linkMode === 'token' ? ' selected' : ''}>URL + Bearer Token</option>
        </select>
      </div>
      <div class="controls mt-10">
        <button type="button" class="btn primary" id="conn-wiz-apply">Apply &amp; Verify Access</button>
      </div>
      <div id="conn-wiz-status-out" class="preset-test-output hidden mt-10" role="status" aria-live="polite" data-idiomorph-ignore="true"></div>
    </div>

    <div class="wizard-step-panel hidden" data-conn-wiz-step="3">
      <div class="field">
        <div id="conn-wiz-client-label" class="wizard-group-label">Choose Your AI Client</div>
        <div class="wizard-inline-pills mt-4" id="conn-wiz-client-pills" role="group" aria-labelledby="conn-wiz-client-label">${clientPillsHtml}</div>
      </div>
      <div class="field mt-10">
        <label for="conn-wiz-endpoint-url">Active MCP Endpoint URL</label>
        <div class="controls mt-4">
          <input id="conn-wiz-endpoint-url" type="text" readonly class="mono flex-1" value="${escapeHtml(currentProvider === 'none' ? localUrl : publicUrl || localUrl)}" data-no-autosave="true" />
          <button type="button" class="btn" id="conn-wiz-copy-url">Copy URL</button>
        </div>
      </div>
      <div class="field mt-10">
        <div id="conn-wiz-snippet-label" class="wizard-group-label">Client Setup Instructions &amp; Config</div>
        <pre id="conn-wiz-client-snippet" class="snippet" aria-labelledby="conn-wiz-snippet-label" data-idiomorph-ignore="true"></pre>
      </div>
      <div class="controls mt-8">
        <button type="button" class="btn primary" id="conn-wiz-copy-snippet">Copy Snippet</button>
      </div>
    </div>
  `;

  const footerHtml = `
    <div class="wizard-footer-row">
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="conn-wiz-back">Back</button>
        <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>
      </div>
      <div class="wizard-footer-group">
        <button type="button" class="btn primary" id="conn-wiz-next">Next</button>
        <button type="button" class="btn primary hidden" id="conn-wiz-done" data-lmcp-modal-close>Done</button>
      </div>
    </div>
  `;

  return renderFormModalHtml({
    id: 'shared-connect-wizard',
    title: 'Remote Access & Client Connect Wizard',
    subtitle: 'Choose local or remote tunnel access and generate ready-to-paste config for your AI client.',
    size: 'lg',
    errorId: 'conn-wiz-error',
    bodyHtml,
    footerHtml,
  });
}

/**
 * Renders the inline client script for the Remote Access & Client Connect Wizard.
 *
 * @param {{ localUrl?: string, publicUrl?: string | null, currentProvider?: string }} [opts]
 * @returns {string}
 */
export function renderConnectWizardClientJs(opts = {}) {
  const initJson = JSON.stringify({
    localUrl: String(opts.localUrl || 'http://127.0.0.1:8932/mcp'),
    publicUrl: typeof opts.publicUrl === 'string' ? opts.publicUrl : '',
    provider: String(opts.currentProvider || 'none'),
  }).replace(/</g, '\\u003c');

  return `
  (function initSharedConnectWizard() {
    const MODAL_ID = 'shared-connect-wizard';
    const ERROR_ID = 'conn-wiz-error';
    const INIT = ${initJson};

    let currentStep = 1;
    let selectedMode = INIT.provider || 'none';
    let selectedClient = 'claude';
    let resolvedPublicUrl = INIT.publicUrl || '';

    const byId = (id) => document.getElementById(id);
    const setErr = (msg) => {
      if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(ERROR_ID, msg || '');
    };

    function getActiveUrl() {
      if (selectedMode === 'none') return INIT.localUrl;
      const liveBase = byId('tunnel-base-url');
      if (resolvedPublicUrl) return resolvedPublicUrl;
      if (liveBase && liveBase.textContent && /^https?:\\/\\//i.test(liveBase.textContent.trim())) {
        return liveBase.textContent.trim().replace(/\\/+$/, '') + '/mcp';
      }
      return INIT.localUrl;
    }

    function updateStep2Ui() {
      const sumEl = byId('conn-wiz-mode-summary');
      const cfBox = byId('conn-wiz-cf-named-fields');
      const authBox = byId('conn-wiz-auth-fields');
      if (cfBox) cfBox.classList.toggle('hidden', selectedMode !== 'cloudflare-named');
      if (authBox) authBox.classList.toggle('hidden', selectedMode === 'none');
      if (sumEl) {
        if (selectedMode === 'none') {
          sumEl.textContent = 'Local-only mode keeps all traffic on 127.0.0.1 with zero external exposure.';
        } else if (selectedMode === 'cloudflare-quick') {
          sumEl.textContent = 'Cloudflare Quick Tunnel starts an instant HTTPS URL without needing a Cloudflare account.';
        } else if (selectedMode === 'cloudflare-named') {
          sumEl.textContent = 'Enter your custom hostname and Cloudflare Zero Trust tunnel token below.';
        } else {
          sumEl.textContent = 'Tailscale Funnel exposes Local MCP over your Tailnet HTTPS domain on port 443.';
        }
      }
    }

    function updateStep3Ui() {
      const url = getActiveUrl();
      const urlInput = byId('conn-wiz-endpoint-url');
      const snippetEl = byId('conn-wiz-client-snippet');
      if (urlInput && 'value' in urlInput) urlInput.value = url;
      document.querySelectorAll('[data-conn-wiz-client]').forEach((el) => {
        el.classList.toggle('info', el.getAttribute('data-conn-wiz-client') === selectedClient);
      });
      if (!snippetEl) return;
      if (selectedClient === 'claude' || selectedClient === 'cursor') {
        const cfg = {
          mcpServers: {
            'local-mcp': { url },
          },
        };
        snippetEl.textContent = JSON.stringify(cfg, null, 2);
      } else if (selectedClient === 'gemini' || selectedClient === 'chatgpt') {
        snippetEl.textContent =
          'MCP Server URL:\\n' +
          url +
          '\\n\\nIn ' +
          (selectedClient === 'gemini' ? 'Gemini' : 'ChatGPT') +
          ' MCP settings, add a new Remote MCP connector and paste the URL above.';
      } else {
        snippetEl.textContent = JSON.stringify({ transport: 'streamable-http', url }, null, 2);
      }
    }

    function showStep(stepNum) {
      currentStep = Math.max(1, Math.min(3, stepNum));
      setErr('');
      document.querySelectorAll('[data-conn-wiz-step]').forEach((el) => {
        el.classList.toggle('hidden', Number(el.getAttribute('data-conn-wiz-step')) !== currentStep);
      });
      document.querySelectorAll('[data-conn-wiz-pill]').forEach((el) => {
        const n = Number(el.getAttribute('data-conn-wiz-pill'));
        el.classList.toggle('is-active', n === currentStep);
        el.classList.toggle('is-done', n < currentStep);
        if (n === currentStep) el.setAttribute('aria-current', 'step');
        else el.removeAttribute('aria-current');
      });
      const mob = byId('conn-wiz-mobile-step');
      if (mob) mob.textContent = 'Step ' + currentStep + ' of 3';
      const backBtn = byId('conn-wiz-back');
      const nextBtn = byId('conn-wiz-next');
      const doneBtn = byId('conn-wiz-done');
      if (backBtn) backBtn.classList.toggle('hidden', currentStep === 1);
      if (nextBtn) nextBtn.classList.toggle('hidden', currentStep === 3);
      if (doneBtn) doneBtn.classList.toggle('hidden', currentStep !== 3);
      if (currentStep === 2) updateStep2Ui();
      if (currentStep === 3) updateStep3Ui();
    }

    document.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('[data-action="open-connect-wizard"]')) {
        const statusOut = byId('conn-wiz-status-out');
        if (statusOut) { statusOut.classList.add('hidden'); statusOut.textContent = ''; }
        showStep(1);
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog(MODAL_ID);
        return;
      }
      const modeBtn = target.closest('[data-conn-wiz-mode]');
      if (modeBtn) {
        selectedMode = modeBtn.getAttribute('data-conn-wiz-mode') || 'none';
        document.querySelectorAll('[data-conn-wiz-mode]').forEach((c) => {
          const isSel = c.getAttribute('data-conn-wiz-mode') === selectedMode;
          c.classList.toggle('is-selected', isSel);
          c.setAttribute('aria-checked', isSel ? 'true' : 'false');
        });
        return;
      }
      const clientBtn = target.closest('[data-conn-wiz-client]');
      if (clientBtn) {
        selectedClient = clientBtn.getAttribute('data-conn-wiz-client') || 'claude';
        updateStep3Ui();
        return;
      }
      if (target.id === 'conn-wiz-back') { showStep(currentStep - 1); return; }
      if (target.id === 'conn-wiz-next') { showStep(currentStep + 1); return; }
      if (target.id === 'conn-wiz-copy-url') {
        const u = getActiveUrl();
        if (typeof window.lmcpCopyWithToast === 'function') {
          await window.lmcpCopyWithToast(u, { successMessage: 'Copied MCP URL.' });
        }
        return;
      }
      if (target.id === 'conn-wiz-copy-snippet') {
        const pre = byId('conn-wiz-client-snippet');
        const txt = pre ? pre.textContent || '' : '';
        if (txt && typeof window.lmcpCopyWithToast === 'function') {
          await window.lmcpCopyWithToast(txt, { successMessage: 'Copied client configuration.' });
        }
        return;
      }
      if (target.id === 'conn-wiz-apply') {
        setErr('');
        const statusOut = byId('conn-wiz-status-out');
        const payload = { provider: selectedMode };
        if (selectedMode === 'cloudflare-named') {
          const hostEl = byId('conn-wiz-cf-hostname');
          const tokEl = byId('conn-wiz-cf-token');
          const host = hostEl && 'value' in hostEl ? String(hostEl.value).trim() : '';
          const tok = tokEl && 'value' in tokEl ? String(tokEl.value).trim() : '';
          if (!host) { setErr('Enter your Cloudflare Tunnel hostname.'); return; }
          payload.cloudflareHostname = host;
          if (tok) payload.cloudflareToken = tok;
        }
        if (target instanceof HTMLButtonElement) target.disabled = true;
        try {
          if (selectedMode !== 'none') {
            const lmEl = byId('conn-wiz-link-mode');
            const lm = lmEl && 'value' in lmEl ? String(lmEl.value) : 'oauth';
            await window.lmcpPostJson('/api/shared/settings', { linkMode: lm });
          }
          const res = await window.lmcpPostJson('/api/tunnel/provider', payload);
          const tunnelObj = (res && (res.result || res.tunnel)) || null;
          const pubBase = tunnelObj && tunnelObj.publicBaseUrl ? String(tunnelObj.publicBaseUrl) : '';
          if (pubBase) resolvedPublicUrl = pubBase.replace(/\\/+$/, '') + '/mcp';
          if (statusOut) {
            statusOut.textContent =
              selectedMode === 'none'
                ? 'Local-only mode active: ' + INIT.localUrl
                : 'Tunnel configured (' + selectedMode + '). Active URL: ' + getActiveUrl();
            statusOut.classList.remove('hidden');
          }
          if (typeof window.showToast === 'function') window.showToast('Access settings updated.', { type: 'success' });
        } catch (err) {
          setErr('Failed to apply access settings: ' + (err && err.message ? err.message : String(err)));
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
      }
    });
  })();
  `;
}
