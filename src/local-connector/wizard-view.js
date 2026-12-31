// @ts-check
/**
 * Guided Setup Wizard (`#conn-wizard-modal`) and upgraded Shared Credential Profile modal
 * (`#conn-credentials-modal`) for the Local Connector dashboard (`/connector`).
 *
 * All styling lives in `src/shared/css/common.scss` (zero inline `<style>` tags).
 */
import { escapeHtml } from '../shared/dashboard-shell.js';
import { renderFormModalHtml } from '../shared/service-dashboard-helpers.js';
import { GOOGLE_SCOPE_PRESETS } from './presets.js';

/**
 * Renders Google Scope Preset checkboxes using `.tool-toggle-grid` + `.chip-check`.
 *
 * @param {string} idPrefix
 * @returns {string}
 */
function renderGoogleScopeCheckboxesHtml(idPrefix) {
  return `<div class="tool-toggle-grid" data-scope-grid="${escapeHtml(idPrefix)}">${GOOGLE_SCOPE_PRESETS.map((s) => {
    const chkId = `${idPrefix}-scope-${s.id}`;
    return `<label class="chip-check" for="${escapeHtml(chkId)}"><input id="${escapeHtml(chkId)}" type="checkbox" value="${escapeHtml(s.scope)}" data-scope-preset="${escapeHtml(idPrefix)}" data-no-autosave="true" /><span title="${escapeHtml(s.scope)}">${escapeHtml(s.label)}</span></label>`;
  }).join('')}</div>`;
}

/**
 * Renders the 4-step adaptive Guided Connection Setup Wizard `<dialog>`.
 *
 * @param {{
 *   presets: Array<import('./presets.js').ConnectorPreset>,
 *   redirectUri: string,
 * }} opts
 * @returns {string}
 */
export function renderConnectorWizardModalHtml(opts) {
  const presets = Array.isArray(opts.presets) ? opts.presets : [];
  const redirectUri = String(opts.redirectUri || '');

  /** @type {Record<string, string>} */
  const CATEGORY_LABELS = {
    automation: 'Automation',
    cloud: 'Cloud & Productivity',
    custom: 'Generic Templates',
  };

  /** @type {Map<string, Array<import('./presets.js').ConnectorPreset>>} */
  const groups = new Map();
  for (const p of presets) {
    const rawCat = p.category || 'Other Services';
    const cat = CATEGORY_LABELS[rawCat] || rawCat;
    const arr = groups.get(cat) || [];
    arr.push(p);
    groups.set(cat, arr);
  }

  let firstStep1Card = true;
  const presetGroupsHtml = Array.from(groups.entries())
    .map(([category, items], gIdx) => {
      const grpHeadingId = `conn-wiz-grp-${gIdx}`;
      const cards = items
        .map((p) => {
          const tabIdx = firstStep1Card ? '0' : '-1';
          firstStep1Card = false;
          const searchHaystack = `${p.name} ${p.id} ${p.description || ''} ${category} ${p.kind}`.toLowerCase();
          return `<button type="button" class="wizard-card" role="radio" tabindex="${tabIdx}" data-wiz-select-preset="${escapeHtml(p.id)}" data-wiz-search-text="${escapeHtml(searchHaystack)}" aria-checked="false">
            <span class="wizard-card-title">${escapeHtml(p.name)} <span class="pill">${escapeHtml(p.kind)}</span></span>
            <span class="wizard-card-desc">${escapeHtml(p.description || '')}</span>
          </button>`;
        })
        .join('');
      return `<div class="wizard-preset-group" role="group" aria-labelledby="${grpHeadingId}" data-wiz-group="${escapeHtml(category)}">
        <h3 id="${grpHeadingId}" class="wizard-group-label">${escapeHtml(category)}</h3>
        <div class="wizard-card-grid">${cards}</div>
      </div>`;
    })
    .join('');

  const customFirstTab = firstStep1Card ? '0' : '-1';
  const customCardsHtml = `<div class="wizard-preset-group" role="group" aria-labelledby="conn-wiz-grp-custom" data-wiz-group="Custom Connection">
    <h3 id="conn-wiz-grp-custom" class="wizard-group-label">Custom Connection</h3>
    <div class="wizard-card-grid">
      <button type="button" class="wizard-card" role="radio" tabindex="${customFirstTab}" data-wiz-select-custom="rest" data-wiz-search-text="custom rest api http json" aria-checked="false">
        <span class="wizard-card-title">Custom REST API <span class="pill">rest</span></span>
        <span class="wizard-card-desc">Connect any HTTP/JSON API with Bearer, API Key, Basic, OAuth 2.0, or no auth.</span>
      </button>
      <button type="button" class="wizard-card" role="radio" tabindex="-1" data-wiz-select-custom="graphql" data-wiz-search-text="custom graphql api query mutation" aria-checked="false">
        <span class="wizard-card-title">Custom GraphQL API <span class="pill">graphql</span></span>
        <span class="wizard-card-desc">Query and mutate any GraphQL endpoint with schema-safe policies.</span>
      </button>
      <button type="button" class="wizard-card" role="radio" tabindex="-1" data-wiz-select-custom="webhook" data-wiz-search-text="custom webhook outbound post notification" aria-checked="false">
        <span class="wizard-card-title">Custom Webhook <span class="pill">webhook</span></span>
        <span class="wizard-card-desc">Send outbound webhook notifications to Slack, Discord, Make, or custom URLs.</span>
      </button>
      <button type="button" class="wizard-card" role="radio" tabindex="-1" data-wiz-select-custom="mcp" data-wiz-search-text="external mcp server stdio http federated tools" aria-checked="false">
        <span class="wizard-card-title">External MCP Server <span class="pill">mcp</span></span>
        <span class="wizard-card-desc">Federate a local stdio command or remote Streamable HTTP MCP server.</span>
      </button>
    </div>
  </div>`;

  const bodyHtml = `<div id="conn-wizard-panel">
    <div id="conn-wiz-live" class="sr-only" role="status" aria-live="polite"></div>
    <div class="wizard-header-bar">
      <span id="conn-wiz-mobile-step" class="wizard-mobile-step" aria-hidden="true">Step 1 of 4 · Service</span>
      <ol class="wizard-stepper" aria-label="Setup steps">
        <li class="wizard-step-pill is-active" data-wiz-step-pill="1" aria-current="step">1. Service</li>
        <li class="wizard-step-pill" data-wiz-step-pill="2">2. Auth Method</li>
        <li class="wizard-step-pill" data-wiz-step-pill="3">3. Credentials</li>
        <li class="wizard-step-pill" data-wiz-step-pill="4">4. Policy &amp; Save</li>
      </ol>
      <button type="button" class="btn btn-sm" data-action="conn-wiz-switch-advanced">Switch to Advanced Form</button>
    </div>

    <div id="conn-wiz-step-1" class="wizard-step-panel" data-wiz-panel="1">
      <div class="field">
        <label for="conn-wiz-search">What service or API are you connecting?</label>
        <input id="conn-wiz-search" type="search" data-no-autosave="true" placeholder="Filter services (e.g. Google, GitHub, Slack, MCP, Webhook)…" />
      </div>
      <div id="conn-wiz-search-empty" class="field-desc hidden" role="status" aria-live="polite">No matching services found. Try a different search term or clear the filter to choose a Custom Connection.</div>
      <div id="conn-wiz-step1-radiogroup" class="wizard-step1-groups" role="radiogroup" aria-label="Service or connection type">
        ${presetGroupsHtml}
        ${customCardsHtml}
      </div>
    </div>

    <div id="conn-wiz-step-2" class="wizard-step-panel hidden" data-wiz-panel="2">
      <div class="field-desc" id="conn-wiz-step2-subtitle">Choose how Local Connector should authenticate with this service.</div>
      <div id="conn-wiz-auth-cards" class="wizard-card-grid" role="radiogroup" aria-label="Authentication or transport method"></div>
      <div id="conn-wiz-mcp-http-auth-wrap" class="field hidden">
        <label for="conn-wiz-mcp-http-auth">Authentication for Remote MCP HTTP</label>
        <select id="conn-wiz-mcp-http-auth" data-no-autosave="true">
          <option value="none">None (public or loopback)</option>
          <option value="bearer">Bearer Token</option>
          <option value="apiKey">API Key</option>
        </select>
      </div>
    </div>

    <div id="conn-wiz-step-3" class="wizard-step-panel hidden" data-wiz-panel="3">
      <div class="row">
        <div class="field">
          <label for="conn-wiz-name">Connection Name</label>
          <input id="conn-wiz-name" type="text" required data-no-autosave="true" placeholder="e.g. Google Cloud Service Account" />
        </div>
        <div class="field">
          <label for="conn-wiz-id">Connection ID (slug)</label>
          <input id="conn-wiz-id" type="text" required data-no-autosave="true" placeholder="e.g. google-cloud-sa" />
        </div>
      </div>

      <div id="conn-wiz-endpoint-readonly-wrap" class="hidden">
        <div class="field-desc">API Endpoint</div>
        <div class="wizard-endpoint-chip mono" id="conn-wiz-endpoint-readonly"></div>
      </div>

      <div id="conn-wiz-endpoint-editable-wrap" class="field hidden">
        <label for="conn-wiz-base-url">Base URL</label>
        <input id="conn-wiz-base-url" type="url" data-no-autosave="true" placeholder="https://api.example.com/v1" />
      </div>

      <div id="conn-wiz-graphql-path-wrap" class="field hidden">
        <label for="conn-wiz-graphql-path">GraphQL Path (optional)</label>
        <input id="conn-wiz-graphql-path" type="text" data-no-autosave="true" placeholder="/graphql" />
      </div>

      <div id="conn-wiz-mcp-stdio-wrap" class="hidden">
        <div class="row">
          <div class="field">
            <label for="conn-wiz-mcp-command">Command</label>
            <input id="conn-wiz-mcp-command" type="text" data-no-autosave="true" placeholder="npx" />
          </div>
          <div class="field">
            <label for="conn-wiz-mcp-cwd">Working Directory (optional)</label>
            <input id="conn-wiz-mcp-cwd" type="text" data-no-autosave="true" placeholder="/path/to/project" />
          </div>
        </div>
        <div class="field mt-10">
          <label for="conn-wiz-mcp-args">Arguments (one per line)</label>
          <textarea id="conn-wiz-mcp-args" rows="3" data-no-autosave="true" placeholder="-y&#10;@modelcontextprotocol/server-everything"></textarea>
        </div>
      </div>

      <div id="conn-wiz-cred-source-wrap" class="hidden">
        <div class="field">
          <label for="conn-wiz-existing-cred">Credential Source</label>
          <select id="conn-wiz-existing-cred" data-no-autosave="true">
            <option value="">Enter credentials inline</option>
          </select>
        </div>
        <div id="conn-wiz-save-shared-wrap" class="toggle-list mt-10">
          <div class="toggle-field">
            <div class="toggle-row">
              <div class="toggle-text">
                <label class="toggle-title" for="conn-wiz-save-shared">Also save as a reusable Shared Credential Profile</label>
                <div class="field-desc">Reuse these credentials across multiple connections without re-uploading.</div>
              </div>
              <label class="switch" for="conn-wiz-save-shared">
                <input id="conn-wiz-save-shared" type="checkbox" role="switch" data-no-autosave="true" />
                <span class="slider"></span>
              </label>
            </div>
          </div>
        </div>
        <div id="conn-wiz-shared-fields" class="row mt-10 hidden">
          <div class="field">
            <label for="conn-wiz-shared-id">Shared Profile ID (slug)</label>
            <input id="conn-wiz-shared-id" type="text" data-no-autosave="true" placeholder="e.g. google-cloud-sa-cred" />
          </div>
          <div class="field">
            <label for="conn-wiz-shared-name">Shared Profile Name</label>
            <input id="conn-wiz-shared-name" type="text" data-no-autosave="true" placeholder="e.g. GCP Service Account" />
          </div>
        </div>
      </div>

      <div id="conn-wiz-inline-wrap">
        <div id="conn-wiz-inline-jwt" class="hidden">
          <div class="wizard-sa-dropzone" id="conn-wiz-sa-dropzone">
            <div class="wizard-sa-actions">
              <button type="button" class="btn btn-sm" data-action="conn-wiz-sa-upload">Upload Service Account JSON…</button>
              <input id="conn-wiz-sa-file" type="file" accept=".json,application/json" class="sr-only" tabindex="-1" data-no-autosave="true" />
              <span class="field-desc">Or drag and drop a Google Cloud <code>.json</code> key file, or paste it below.</span>
            </div>
            <div class="field">
              <label for="conn-wiz-sa-json">Google Service Account Key JSON (write-only)</label>
              <textarea id="conn-wiz-sa-json" rows="4" data-no-autosave="true" placeholder='{"type":"service_account","client_email":"...","private_key":"-----BEGIN PRIVATE KEY-----..."}'></textarea>
            </div>
            <div id="conn-wiz-sa-preview" class="wizard-sa-preview hidden" aria-live="polite"></div>
          </div>
          <div class="field mt-10">
            <label for="conn-wiz-jwt-scopes">OAuth Scopes (quick-select below or enter comma-separated URLs)</label>
            ${renderGoogleScopeCheckboxesHtml('conn-wiz-jwt')}
            <input id="conn-wiz-jwt-scopes" type="text" class="mt-8" data-no-autosave="true" placeholder="https://www.googleapis.com/auth/cloud-platform" />
          </div>
          <div class="field mt-10">
            <label for="conn-wiz-jwt-subject">Impersonate User Email / Domain-Wide Delegation (optional)</label>
            <input id="conn-wiz-jwt-subject" type="email" data-no-autosave="true" placeholder="user@yourdomain.com" />
          </div>
        </div>

        <div id="conn-wiz-inline-token" class="hidden">
          <div class="field">
            <label id="conn-wiz-token-label" for="conn-wiz-secret-token">API Key / Bearer Token (write-only)</label>
            <input id="conn-wiz-secret-token" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="Paste your token or API key" />
          </div>
          <div id="conn-wiz-apikey-extra" class="row mt-10 hidden">
            <div class="field">
              <label for="conn-wiz-apikey-in">Send In</label>
              <select id="conn-wiz-apikey-in" data-no-autosave="true">
                <option value="header">HTTP Header</option>
                <option value="query">Query Parameter</option>
              </select>
            </div>
            <div class="field">
              <label for="conn-wiz-apikey-name">Header / Param Name</label>
              <input id="conn-wiz-apikey-name" type="text" data-no-autosave="true" value="X-API-Key" />
            </div>
            <div class="field">
              <label for="conn-wiz-apikey-prefix">Prefix (optional)</label>
              <input id="conn-wiz-apikey-prefix" type="text" data-no-autosave="true" placeholder="e.g. Bearer " />
            </div>
          </div>
        </div>

        <div id="conn-wiz-inline-webhook" class="hidden">
          <div class="field">
            <label for="conn-wiz-webhook-url">Webhook URL (write-only)</label>
            <input id="conn-wiz-webhook-url" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="https://hooks.slack.com/services/..." />
          </div>
        </div>

        <div id="conn-wiz-inline-basic" class="hidden">
          <div class="row">
            <div class="field">
              <label for="conn-wiz-basic-user">Username</label>
              <input id="conn-wiz-basic-user" type="text" autocomplete="username" data-no-autosave="true" />
            </div>
            <div class="field">
              <label for="conn-wiz-basic-pass">Password (write-only)</label>
              <input id="conn-wiz-basic-pass" type="password" autocomplete="new-password" data-no-autosave="true" />
            </div>
          </div>
        </div>

        <div id="conn-wiz-inline-oauth" class="hidden">
          <div class="row">
            <div class="field">
              <label for="conn-wiz-oauth-client-id">OAuth Client ID</label>
              <input id="conn-wiz-oauth-client-id" type="text" data-no-autosave="true" />
            </div>
            <div class="field">
              <label for="conn-wiz-oauth-client-secret">OAuth Client Secret (write-only)</label>
              <input id="conn-wiz-oauth-client-secret" type="password" autocomplete="new-password" data-no-autosave="true" />
            </div>
          </div>
          <div id="conn-wiz-oauth-urls-row" class="row mt-10">
            <div id="conn-wiz-oauth-auth-url-wrap" class="field">
              <label for="conn-wiz-oauth-auth-url">Authorization URL</label>
              <input id="conn-wiz-oauth-auth-url" type="url" data-no-autosave="true" placeholder="https://provider.example/oauth/authorize" />
            </div>
            <div class="field">
              <label for="conn-wiz-oauth-token-url">Token URL</label>
              <input id="conn-wiz-oauth-token-url" type="url" data-no-autosave="true" placeholder="https://provider.example/oauth/token" />
            </div>
          </div>
          <div class="row mt-10">
            <div class="field">
              <label for="conn-wiz-oauth-scopes">Scopes (comma-separated)</label>
              <input id="conn-wiz-oauth-scopes" type="text" data-no-autosave="true" placeholder="read, write" />
            </div>
            <div class="field">
              <label for="conn-wiz-oauth-token-auth">Token Auth Method</label>
              <select id="conn-wiz-oauth-token-auth" data-no-autosave="true">
                <option value="client_secret_post">client_secret_post (default)</option>
                <option value="client_secret_basic">client_secret_basic (Notion / Airtable)</option>
              </select>
            </div>
          </div>
          <div id="conn-wiz-oauth-redirect-wrap" class="field mt-10 hidden">
            <label for="conn-wiz-oauth-redirect">Redirect / Callback URI (register in your OAuth app)</label>
            <div class="wizard-copy-row">
              <input id="conn-wiz-oauth-redirect" type="text" readonly value="${escapeHtml(redirectUri)}" data-no-autosave="true" />
              <button type="button" class="btn btn-sm" data-action="conn-wiz-copy-redirect">Copy</button>
            </div>
          </div>
        </div>

        <div id="conn-wiz-inline-none" class="hidden">
          <div class="field-desc">No credentials required for this connection.</div>
        </div>
      </div>

      <div id="conn-wiz-skip-wrap" class="toggle-list">
        <div class="toggle-field">
          <div class="toggle-row">
            <div class="toggle-text">
              <label class="toggle-title" for="conn-wiz-skip-creds">Skip credentials for now</label>
              <div class="field-desc">Create the connection shell now and add secrets later.</div>
            </div>
            <label class="switch" for="conn-wiz-skip-creds">
              <input id="conn-wiz-skip-creds" type="checkbox" role="switch" data-no-autosave="true" />
              <span class="slider"></span>
            </label>
          </div>
        </div>
      </div>
    </div>

    <div id="conn-wiz-step-4" class="wizard-step-panel hidden" data-wiz-panel="4">
      <div class="field-desc">Choose the default access guardrail for AI tool calls using this connection.</div>
      <div class="wizard-policy-grid" role="radiogroup" aria-label="Access policy">
        <button type="button" class="wizard-card" role="radio" tabindex="-1" data-wiz-policy="readonly" aria-checked="false">
          <span class="wizard-card-title">Read-Only</span>
          <span class="wizard-card-desc">Only GET / read queries allowed. All mutating requests are blocked.</span>
        </button>
        <button type="button" class="wizard-card is-selected" role="radio" tabindex="0" data-wiz-policy="writes" aria-checked="true">
          <span class="wizard-card-title">Read + Write (Approve Writes) <span class="pill ok">Default</span></span>
          <span class="wizard-card-desc">Reads run automatically; writes pause for your approval in the queue.</span>
        </button>
        <button type="button" class="wizard-card" role="radio" tabindex="-1" data-wiz-policy="off" aria-checked="false">
          <span class="wizard-card-title">Read + Write (No Prompts)</span>
          <span class="wizard-card-desc">Both reads and writes run immediately without approval prompts.</span>
        </button>
      </div>

      <details class="sec-details">
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Advanced Options (Origins, Path Allowlist &amp; Rate Limit)</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <label for="conn-wiz-allowed-origins">Additional Allowed Origins (one per line)</label>
              <textarea id="conn-wiz-allowed-origins" rows="2" data-no-autosave="true" placeholder="https://*.googleapis.com"></textarea>
            </div>
            <div class="field">
              <label for="conn-wiz-allowlist">Path Allowlist (optional, one per line)</label>
              <textarea id="conn-wiz-allowlist" rows="2" data-no-autosave="true" placeholder="/v1/*"></textarea>
            </div>
          </div>
          <div class="field mt-10">
            <label for="conn-wiz-rate-limit">Rate Limit (requests / minute, max 600)</label>
            <input id="conn-wiz-rate-limit" type="number" min="1" max="600" value="60" data-no-autosave="true" />
          </div>
          <div class="toggle-list mt-10">
            <div class="toggle-field">
              <div class="toggle-row">
                <div class="toggle-text">
                  <label class="toggle-title" for="conn-wiz-allow-remote-mcp">Expose to Remote MCP Clients</label>
                  <div class="field-desc">Allow remote or tunnelled AI clients to invoke this connection (off by default).</div>
                </div>
                <label class="switch" for="conn-wiz-allow-remote-mcp">
                  <input id="conn-wiz-allow-remote-mcp" type="checkbox" role="switch" data-no-autosave="true" />
                  <span class="slider"></span>
                </label>
              </div>
            </div>
          </div>
        </div>
      </details>

      <div>
        <div class="wizard-group-label">Review Summary</div>
        <dl id="conn-wiz-review" class="wizard-review-grid"></dl>
      </div>
    </div>
  </div>`;

  const footerHtml = `<div class="wizard-footer-row">
    <div class="wizard-footer-group">
      <button type="button" class="btn hidden" id="conn-wiz-back" data-action="conn-wiz-back">Back</button>
      <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>
    </div>
    <div class="wizard-footer-group">
      <button type="button" class="btn primary" id="conn-wiz-next" data-action="conn-wiz-next" disabled>Next</button>
      <button type="button" class="btn hidden" id="conn-wiz-save-only" data-action="conn-wiz-save">Save Only</button>
      <button type="button" class="btn primary hidden" id="conn-wiz-save-test" data-action="conn-wiz-save-test">Save &amp; Test Connection</button>
    </div>
  </div>`;

  return renderFormModalHtml({
    id: 'conn-wizard-modal',
    errorId: 'conn-wizard-error',
    title: 'Guided Connection Setup',
    subtitle: 'Step-by-step setup for built-in services, custom APIs, webhooks, and external MCP servers.',
    size: 'lg',
    bodyHtml,
    footerHtml,
  });
}

/**
 * Renders the upgraded Shared Credential Profile modal (`#conn-credentials-modal`) with
 * full auth parity (including Google Service Account JSON / JWT Bearer) and
 * "Copy auth from existing connection".
 *
 * @param {{ connections: Array<Record<string, unknown>> }} opts
 * @returns {string}
 */
export function renderCredentialsProfileModalHtml(opts) {
  const connections = Array.isArray(opts.connections) ? opts.connections : [];
  const copyable = connections.filter((c) => {
    const kind = String(c.kind || 'rest');
    const auth = /** @type {Record<string, unknown>} */ (c.auth || {});
    const authType = String(auth.type || 'none');
    return !c.credentialId && kind !== 'webhook' && kind !== 'mcp-stdio' && authType !== 'none';
  });

  const copyOptionsHtml = [
    '<option value="">— Create from scratch —</option>',
    ...copyable.map((c) => {
      const id = String(c.id || '');
      const name = String(c.name || id);
      const auth = /** @type {Record<string, unknown>} */ (c.auth || {});
      const authType = String(auth.type || 'none');
      return `<option value="${escapeHtml(id)}">${escapeHtml(name)} (${escapeHtml(id)} · ${escapeHtml(authType)})</option>`;
    }),
  ].join('');

  const bodyHtml = `<div id="conn-cred-copy-section" class="cred-copy-box${copyable.length === 0 ? ' hidden' : ''}">
      <div class="cred-copy-title">Promote an existing connection's credentials (server-side, zero secret exposure)</div>
      <div class="field">
        <label for="conn-cred-copy-source">Copy auth from existing connection</label>
        <select id="conn-cred-copy-source" data-no-autosave="true">${copyOptionsHtml}</select>
      </div>
      <div id="conn-cred-copy-bind-wrap" class="toggle-list mt-8 hidden">
        <div class="toggle-field">
          <div class="toggle-row">
            <div class="toggle-text">
              <label class="toggle-title" for="conn-cred-copy-bind">Link source connection to this shared profile</label>
              <div class="field-desc">Updates the source connection to reference this profile and clears its redundant inline secret.</div>
            </div>
            <label class="switch" for="conn-cred-copy-bind">
              <input id="conn-cred-copy-bind" type="checkbox" role="switch" checked data-no-autosave="true" />
              <span class="slider"></span>
            </label>
          </div>
        </div>
      </div>
    </div>

    <div class="row">
      <div class="field">
        <label for="conn-cred-id">Profile ID (slug)</label>
        <input id="conn-cred-id" type="text" required data-no-autosave="true" placeholder="e.g. google-cloud-sa" />
      </div>
      <div class="field">
        <label for="conn-cred-name">Display Name</label>
        <input id="conn-cred-name" type="text" required data-no-autosave="true" placeholder="e.g. GCP Service Account" title="Google Cloud Service Account" />
      </div>
    </div>

    <div id="conn-cred-manual-auth">
      <div class="row mt-10">
        <div class="field">
          <label for="conn-cred-auth-type">Auth Type</label>
          <select id="conn-cred-auth-type" data-no-autosave="true">
            <option value="bearer">Bearer Token</option>
            <option value="apiKey">API Key</option>
            <option value="basic">HTTP Basic</option>
            <option value="oauth2">OAuth 2.0 / Service Account (JWT)</option>
            <option value="none">None</option>
          </select>
        </div>
        <div id="conn-cred-token-wrap" class="field">
          <label for="conn-cred-secret-token">API Key / Bearer Token (write-only, optional)</label>
          <input id="conn-cred-secret-token" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="Leave blank to keep existing secret" />
        </div>
      </div>

      <div id="conn-cred-apikey-wrap" class="row mt-10 hidden">
        <div class="field">
          <label for="conn-cred-apikey-in">API Key Location</label>
          <select id="conn-cred-apikey-in" data-no-autosave="true">
            <option value="header">HTTP Header</option>
            <option value="query">Query Parameter</option>
          </select>
        </div>
        <div class="field">
          <label for="conn-cred-apikey-name">Header / Param Name</label>
          <input id="conn-cred-apikey-name" type="text" data-no-autosave="true" value="X-API-Key" />
        </div>
        <div class="field">
          <label for="conn-cred-apikey-prefix">Prefix (optional)</label>
          <input id="conn-cred-apikey-prefix" type="text" data-no-autosave="true" placeholder="e.g. Bearer " />
        </div>
      </div>

      <div id="conn-cred-basic-wrap" class="row mt-10 hidden">
        <div class="field">
          <label for="conn-cred-basic-user">Username</label>
          <input id="conn-cred-basic-user" type="text" autocomplete="username" data-no-autosave="true" />
        </div>
        <div class="field">
          <label for="conn-cred-basic-pass">Password (write-only, optional)</label>
          <input id="conn-cred-basic-pass" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="Leave blank to keep existing password" />
        </div>
      </div>

      <div id="conn-cred-oauth-wrap" class="mt-10 hidden">
        <div class="field">
          <label for="conn-cred-oauth-grant">OAuth 2.0 Grant Type</label>
          <select id="conn-cred-oauth-grant" data-no-autosave="true">
            <option value="jwt_bearer">Google Service Account (JWT Bearer)</option>
            <option value="client_credentials">Client Credentials (Machine-to-Machine)</option>
            <option value="authorization_code">Authorization Code (User Consent)</option>
          </select>
        </div>

        <div id="conn-cred-jwt-wrap" class="mt-10">
          <div class="wizard-sa-dropzone" id="conn-cred-sa-dropzone">
            <div class="wizard-sa-actions">
              <button type="button" class="btn btn-sm" data-action="conn-cred-sa-upload">Upload Service Account JSON…</button>
              <input id="conn-cred-sa-file" type="file" accept=".json,application/json" class="sr-only" tabindex="-1" data-no-autosave="true" />
              <span class="field-desc">Upload or paste a Google Cloud Service Account <code>.json</code> key (write-only).</span>
            </div>
            <div class="field">
              <label for="conn-cred-sa-json">Google Service Account Key JSON (write-only)</label>
              <textarea id="conn-cred-sa-json" rows="4" data-no-autosave="true" placeholder='{"type":"service_account","client_email":"...","private_key":"-----BEGIN PRIVATE KEY-----..."}'></textarea>
            </div>
            <div id="conn-cred-sa-preview" class="wizard-sa-preview hidden" aria-live="polite"></div>
          </div>
          <div class="field mt-10">
            <label for="conn-cred-oauth-subject">Impersonate User Email / Subject (optional)</label>
            <input id="conn-cred-oauth-subject" type="email" data-no-autosave="true" placeholder="user@yourdomain.com" />
          </div>
        </div>

        <div id="conn-cred-oauth-std-wrap" class="hidden">
          <div class="row mt-10">
            <div class="field">
              <label for="conn-cred-oauth-client-id">Client ID</label>
              <input id="conn-cred-oauth-client-id" type="text" data-no-autosave="true" />
            </div>
            <div class="field">
              <label for="conn-cred-oauth-client-secret">Client Secret (write-only, optional)</label>
              <input id="conn-cred-oauth-client-secret" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="Leave blank to keep existing secret" />
            </div>
          </div>
          <div class="row mt-10">
            <div id="conn-cred-oauth-auth-url-wrap" class="field">
              <label for="conn-cred-oauth-auth-url">Authorization URL</label>
              <input id="conn-cred-oauth-auth-url" type="url" data-no-autosave="true" placeholder="https://provider.example/oauth/authorize" />
            </div>
            <div class="field">
              <label for="conn-cred-oauth-token-url">Token URL</label>
              <input id="conn-cred-oauth-token-url" type="url" data-no-autosave="true" placeholder="https://provider.example/oauth/token" />
            </div>
          </div>
          <div class="field mt-10">
            <label for="conn-cred-oauth-token-auth">Token Auth Method</label>
            <select id="conn-cred-oauth-token-auth" data-no-autosave="true">
              <option value="client_secret_post">client_secret_post (default)</option>
              <option value="client_secret_basic">client_secret_basic (Notion / Airtable)</option>
            </select>
          </div>
        </div>

        <div class="field mt-10">
          <label for="conn-cred-oauth-scopes">OAuth Scopes (comma-separated)</label>
          <div id="conn-cred-jwt-scope-presets" class="mt-6">
            ${renderGoogleScopeCheckboxesHtml('conn-cred-jwt')}
          </div>
          <input id="conn-cred-oauth-scopes" type="text" class="mt-8" data-no-autosave="true" placeholder="https://www.googleapis.com/auth/cloud-platform" />
        </div>
      </div>
    </div>

    <div class="row mt-10">
      <div class="field">
        <label for="conn-cred-origins">Allowed Token Origins (one exact origin or https://*.domain per line)</label>
        <textarea id="conn-cred-origins" rows="3" data-no-autosave="true" placeholder="https://*.googleapis.com"></textarea>
      </div>
    </div>`;

  return renderFormModalHtml({
    id: 'conn-credentials-modal',
    errorId: 'conn-cred-error',
    title: 'Shared Credential Profile',
    subtitle: 'Store reusable credentials once and share them across multiple connections.',
    size: 'lg',
    bodyHtml,
    footerHtml:
      '<button type="button" class="btn primary" id="conn-cred-save-btn" data-action="conn-cred-save">Save Profile</button><button type="button" class="btn" data-lmcp-modal-close>Cancel</button>',
  });
}

/**
 * Renders the client-side controller for `#conn-wizard-modal` and the upgraded `#conn-credentials-modal`.
 *
 * @returns {string}
 */
export function renderConnectorWizardScript() {
  return `<script>
    (function () {
      const ADD_MODE_KEY = 'lmcp.connector.addMode';
      const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

      function getMeta() {
        const el = document.getElementById('connector-page-meta');
        if (!el || !el.textContent) return { connections: [], presets: [], credentialProfiles: [] };
        try {
          const parsed = JSON.parse(el.textContent);
          return parsed && typeof parsed === 'object' ? parsed : { connections: [], presets: [], credentialProfiles: [] };
        } catch {
          return { connections: [], presets: [], credentialProfiles: [] };
        }
      }

      function slugify(str) {
        return String(str || '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48);
      }

      function isHttpUrl(u) {
        try {
          const p = new URL(u);
          return p.protocol === 'http:' || p.protocol === 'https:';
        } catch {
          return false;
        }
      }

      function parseSaJsonPreview(raw) {
        const trimmed = String(raw || '').trim();
        if (!trimmed) return null;
        try {
          const obj = JSON.parse(trimmed);
          if (!obj || typeof obj !== 'object') return { error: 'Not a JSON object.' };
          if (!obj.client_email || !obj.private_key) {
            return { error: 'Missing required client_email or private_key fields.' };
          }
          return {
            ok: true,
            email: String(obj.client_email),
            projectId: obj.project_id ? String(obj.project_id) : '',
            tokenUri: obj.token_uri ? String(obj.token_uri) : 'https://oauth2.googleapis.com/token',
          };
        } catch {
          return { error: 'Invalid JSON syntax.' };
        }
      }

      function syncScopesFromCheckboxes(prefix, inputId) {
        const input = document.getElementById(inputId);
        if (!input || !('value' in input)) return;
        const boxes = Array.from(document.querySelectorAll('input[data-scope-preset="' + prefix + '"]'));
        const presetValues = new Set(boxes.map((b) => String(b.value)));
        const existing = String(input.value).split(',').map((s) => s.trim()).filter(Boolean);
        const customOnly = existing.filter((s) => !presetValues.has(s));
        const checked = boxes.filter((b) => b.checked).map((b) => String(b.value));
        input.value = [...checked, ...customOnly].join(', ');
      }

      function syncCheckboxesFromScopes(prefix, inputId) {
        const input = document.getElementById(inputId);
        if (!input || !('value' in input)) return;
        const current = new Set(String(input.value).split(',').map((s) => s.trim()).filter(Boolean));
        document.querySelectorAll('input[data-scope-preset="' + prefix + '"]').forEach((b) => {
          if (b instanceof HTMLInputElement) b.checked = current.has(b.value);
        });
      }

      function bindDropzone(dropzoneId, fileInputId, textareaId, onParsed) {
        const dz = document.getElementById(dropzoneId);
        const fileEl = document.getElementById(fileInputId);
        const ta = document.getElementById(textareaId);
        if (fileEl instanceof HTMLInputElement && !fileEl.dataset.wizBound) {
          fileEl.dataset.wizBound = '1';
          fileEl.addEventListener('change', () => {
            const f = fileEl.files && fileEl.files[0];
            if (!f) return;
            const reader = new FileReader();
            reader.onload = () => {
              if (ta && 'value' in ta) {
                ta.value = String(reader.result || '');
                onParsed(ta.value);
              }
            };
            reader.readAsText(f);
            fileEl.value = '';
          });
        }
        if (ta && !ta.dataset.wizBound) {
          ta.dataset.wizBound = '1';
          ta.addEventListener('input', () => onParsed(ta.value));
        }
        if (dz && !dz.dataset.wizBound) {
          dz.dataset.wizBound = '1';
          dz.addEventListener('dragover', (ev) => {
            ev.preventDefault();
            dz.classList.add('is-dragover');
          });
          dz.addEventListener('dragleave', () => dz.classList.remove('is-dragover'));
          dz.addEventListener('drop', (ev) => {
            ev.preventDefault();
            dz.classList.remove('is-dragover');
            const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
            if (!f) return;
            const reader = new FileReader();
            reader.onload = () => {
              if (ta && 'value' in ta) {
                ta.value = String(reader.result || '');
                onParsed(ta.value);
              }
            };
            reader.readAsText(f);
          });
        }
      }

      // ── Guided Wizard State ─────────────────────────────────────────────
      const wiz = {
        step: 1,
        skipStep2: false,
        mode: 'preset', // 'preset' | 'custom'
        presetId: '',
        customKind: '',
        kind: 'rest',
        authType: 'bearer',
        oauthGrant: 'authorization_code',
        policy: 'writes',
        idTouched: false,
        createdId: '',
        createdCredId: '',
      };

      const val = (id) => {
        const el = document.getElementById(id);
        return el && 'value' in el ? String(el.value).trim() : '';
      };
      const rawVal = (id) => {
        const el = document.getElementById(id);
        return el && 'value' in el ? String(el.value) : '';
      };
      const setVal = (id, v) => {
        const el = document.getElementById(id);
        if (el && 'value' in el) el.value = v ?? '';
      };
      const chk = (id) => {
        const el = document.getElementById(id);
        return Boolean(el && 'checked' in el && el.checked);
      };
      const setChk = (id, v) => {
        const el = document.getElementById(id);
        if (el && 'checked' in el) el.checked = Boolean(v);
      };
      const showEl = (id, visible) => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', !visible);
      };
      const setWizErr = (msg) => {
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError('conn-wizard-error', msg);
        if (msg && typeof window.showToast === 'function') window.showToast(msg, { type: 'error' });
      };

      function getSelectedPreset() {
        if (wiz.mode !== 'preset' || !wiz.presetId) return null;
        return (getMeta().presets || []).find((p) => p.id === wiz.presetId) || null;
      }

      function clearWizardSecrets() {
        [
          'conn-wiz-sa-json',
          'conn-wiz-secret-token',
          'conn-wiz-webhook-url',
          'conn-wiz-basic-pass',
          'conn-wiz-oauth-client-secret',
        ].forEach((id) => setVal(id, ''));
        const prev = document.getElementById('conn-wiz-sa-preview');
        if (prev) {
          prev.textContent = '';
          prev.classList.add('hidden');
        }
      }

      function resetWizard() {
        wiz.step = 1;
        wiz.skipStep2 = false;
        wiz.mode = 'preset';
        wiz.presetId = '';
        wiz.customKind = '';
        wiz.kind = 'rest';
        wiz.authType = 'bearer';
        wiz.oauthGrant = 'authorization_code';
        wiz.policy = 'writes';
        wiz.idTouched = false;
        wiz.createdId = '';
        wiz.createdCredId = '';
        setWizErr('');
        setVal('conn-wiz-search', '');
        filterWizardStep1('');
        document.querySelectorAll('#conn-wiz-step-1 .wizard-card').forEach((c, idx) => {
          c.classList.remove('is-selected');
          c.setAttribute('aria-checked', 'false');
          c.setAttribute('tabindex', idx === 0 ? '0' : '-1');
        });
        document.querySelectorAll('#conn-wizard-modal [aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
        [
          'conn-wiz-name',
          'conn-wiz-id',
          'conn-wiz-base-url',
          'conn-wiz-graphql-path',
          'conn-wiz-mcp-command',
          'conn-wiz-mcp-cwd',
          'conn-wiz-mcp-args',
          'conn-wiz-shared-id',
          'conn-wiz-shared-name',
          'conn-wiz-jwt-scopes',
          'conn-wiz-jwt-subject',
          'conn-wiz-basic-user',
          'conn-wiz-oauth-client-id',
          'conn-wiz-oauth-auth-url',
          'conn-wiz-oauth-token-url',
          'conn-wiz-oauth-scopes',
          'conn-wiz-allowed-origins',
          'conn-wiz-allowlist',
        ].forEach((id) => setVal(id, ''));
        setVal('conn-wiz-apikey-in', 'header');
        setVal('conn-wiz-apikey-name', 'X-API-Key');
        setVal('conn-wiz-apikey-prefix', '');
        setVal('conn-wiz-rate-limit', '60');
        setVal('conn-wiz-existing-cred', '');
        setChk('conn-wiz-save-shared', false);
        setChk('conn-wiz-skip-creds', false);
        setChk('conn-wiz-allow-remote-mcp', false);
        showEl('conn-wiz-shared-fields', false);
        clearWizardSecrets();
        syncCheckboxesFromScopes('conn-wiz-jwt', 'conn-wiz-jwt-scopes');
        selectPolicyCard('writes');
        renderWizardStep();
      }

      function syncRadiogroupTabindex(groupEl) {
        if (!groupEl) return;
        const radios = Array.from(groupEl.querySelectorAll('[role="radio"]:not(.hidden)'));
        if (radios.length === 0) return;
        const active = radios.find((r) => r.getAttribute('aria-checked') === 'true') || radios[0];
        radios.forEach((r) => r.setAttribute('tabindex', r === active ? '0' : '-1'));
      }

      function filterWizardStep1(query) {
        const q = String(query || '').trim().toLowerCase();
        let totalVisible = 0;
        document.querySelectorAll('#conn-wiz-step-1 .wizard-preset-group').forEach((grp) => {
          let visibleCount = 0;
          grp.querySelectorAll('.wizard-card').forEach((card) => {
            const text = (card.getAttribute('data-wiz-search-text') || '').toLowerCase();
            const match = !q || text.includes(q);
            card.classList.toggle('hidden', !match);
            if (match) {
              visibleCount++;
              totalVisible++;
            }
          });
          grp.classList.toggle('hidden', visibleCount === 0);
        });
        showEl('conn-wiz-search-empty', totalVisible === 0);
        syncRadiogroupTabindex(document.getElementById('conn-wiz-step1-radiogroup'));
      }

      function selectPolicyCard(policy) {
        wiz.policy = policy;
        document.querySelectorAll('[data-wiz-policy]').forEach((btn) => {
          const active = btn.getAttribute('data-wiz-policy') === policy;
          btn.classList.toggle('is-selected', active);
          btn.setAttribute('aria-checked', active ? 'true' : 'false');
          btn.setAttribute('tabindex', active ? '0' : '-1');
        });
      }

      const STEP_TITLES = { 1: 'Service', 2: 'Auth Method', 3: 'Credentials', 4: 'Policy & Save' };

      function updateWizardStepper() {
        document.querySelectorAll('[data-wiz-step-pill]').forEach((pill) => {
          const n = Number(pill.getAttribute('data-wiz-step-pill'));
          pill.classList.remove('is-active', 'is-done', 'is-skipped');
          pill.removeAttribute('aria-current');
          pill.removeAttribute('aria-label');
          if (n === wiz.step) {
            pill.classList.add('is-active');
            pill.setAttribute('aria-current', 'step');
          } else if (n === 2 && wiz.skipStep2 && wiz.step > 2) {
            pill.classList.add('is-skipped');
            pill.setAttribute('aria-label', '2. Auth Method (skipped)');
          } else if (n < wiz.step) {
            pill.classList.add('is-done');
          }
        });
        const mobEl = document.getElementById('conn-wiz-mobile-step');
        if (mobEl) mobEl.textContent = 'Step ' + wiz.step + ' of 4 · ' + (STEP_TITLES[wiz.step] || '');
      }

      function renderWizardStep2Options() {
        const container = document.getElementById('conn-wiz-auth-cards');
        if (!container) return;
        const esc = typeof window.escapeHtml === 'function' ? window.escapeHtml : (s) => String(s);
        let options = [];
        const preset = getSelectedPreset();
        showEl('conn-wiz-mcp-http-auth-wrap', false);

        if (preset) {
          const types = Array.isArray(preset.authTypes) ? preset.authTypes : ['none'];
          const labels = preset.authLabels || {};
          const fallbackLabels = {
            bearer: 'Bearer Token',
            apiKey: 'API Key',
            basic: 'HTTP Basic',
            oauth2: 'OAuth 2.0',
            webhook: 'Webhook URL',
            none: 'No Auth',
          };
          options = types.map((t, idx) => ({
            key: t,
            title: labels[t] || fallbackLabels[t] || t,
            desc: idx === 0 ? 'Default method for ' + preset.name : 'Alternative authentication method',
            recommended: idx === 0,
            kind: preset.kind || 'rest',
            authType: t === 'webhook' ? 'none' : t,
            oauthGrant: (preset.oauth2 && preset.oauth2.grant) || 'authorization_code',
          }));
        } else if (wiz.customKind === 'mcp') {
          options = [
            {
              key: 'mcp-stdio',
              title: 'Local Command (stdio)',
              desc: 'Spawn a local CLI MCP server over stdin/stdout (e.g. npx, uvx, node).',
              recommended: true,
              kind: 'mcp-stdio',
              authType: 'none',
              oauthGrant: '',
            },
            {
              key: 'mcp-http',
              title: 'Remote HTTP (Streamable HTTP)',
              desc: 'Connect to an existing remote or local HTTP MCP endpoint.',
              recommended: false,
              kind: 'mcp-http',
              authType: 'none',
              oauthGrant: '',
            },
          ];
        } else {
          options = [
            { key: 'bearer', title: 'Bearer Token', desc: 'Authorization: Bearer <token> header.', recommended: true, kind: wiz.customKind, authType: 'bearer', oauthGrant: '' },
            { key: 'apiKey', title: 'API Key', desc: 'Custom HTTP header or query parameter.', recommended: false, kind: wiz.customKind, authType: 'apiKey', oauthGrant: '' },
            { key: 'basic', title: 'HTTP Basic', desc: 'Username and password header.', recommended: false, kind: wiz.customKind, authType: 'basic', oauthGrant: '' },
            { key: 'oauth2:authorization_code', title: 'OAuth 2.0 (User Consent)', desc: 'Browser sign-in with PKCE and refresh tokens.', recommended: false, kind: wiz.customKind, authType: 'oauth2', oauthGrant: 'authorization_code' },
            { key: 'oauth2:client_credentials', title: 'OAuth 2.0 (Client Credentials)', desc: 'Machine-to-machine client ID & secret.', recommended: false, kind: wiz.customKind, authType: 'oauth2', oauthGrant: 'client_credentials' },
            { key: 'oauth2:jwt_bearer', title: 'Google Service Account (JWT)', desc: 'Upload a Google Cloud Service Account JSON key.', recommended: false, kind: wiz.customKind, authType: 'oauth2', oauthGrant: 'jwt_bearer' },
            { key: 'none', title: 'No Auth', desc: 'Public or loopback-only API without credentials.', recommended: false, kind: wiz.customKind, authType: 'none', oauthGrant: '' },
          ];
        }

        const currentKey =
          wiz.customKind === 'mcp'
            ? wiz.kind
            : wiz.mode === 'custom' && wiz.authType === 'oauth2'
              ? 'oauth2:' + wiz.oauthGrant
              : wiz.authType;

        container.innerHTML = options
          .map((o) => {
            const selected = o.key === currentKey;
            return (
              '<button type="button" class="wizard-card' +
              (selected ? ' is-selected' : '') +
              '" data-wiz-auth-key="' +
              esc(o.key) +
              '" data-wiz-kind="' +
              esc(o.kind) +
              '" data-wiz-auth-type="' +
              esc(o.authType) +
              '" data-wiz-oauth-grant="' +
              esc(o.oauthGrant) +
              '" role="radio" tabindex="' +
              (selected ? '0' : '-1') +
              '" aria-checked="' +
              (selected ? 'true' : 'false') +
              '"><span class="wizard-card-title">' +
              esc(o.title) +
              (o.recommended ? ' <span class="pill ok">Recommended</span>' : '') +
              '</span><span class="wizard-card-desc">' +
              esc(o.desc) +
              '</span></button>'
            );
          })
          .join('');

        syncRadiogroupTabindex(container);
        if (wiz.customKind === 'mcp' && wiz.kind === 'mcp-http') {
          showEl('conn-wiz-mcp-http-auth-wrap', true);
        }
      }

      function populateWizardStep3() {
        const preset = getSelectedPreset();
        const isWebhook = wiz.kind === 'webhook';
        const isStdio = wiz.kind === 'mcp-stdio';
        const isJwt = wiz.authType === 'oauth2' && wiz.oauthGrant === 'jwt_bearer';
        const isOauthStd = wiz.authType === 'oauth2' && !isJwt;

        if (!val('conn-wiz-name') && preset) {
          setVal('conn-wiz-name', preset.name);
          if (!wiz.idTouched) setVal('conn-wiz-id', preset.id);
        }
        if (preset && preset.baseUrl && !val('conn-wiz-base-url')) {
          setVal('conn-wiz-base-url', preset.baseUrl);
        }
        if (preset && Array.isArray(preset.allowedOrigins) && !val('conn-wiz-allowed-origins')) {
          setVal('conn-wiz-allowed-origins', preset.allowedOrigins.join('\\n'));
        }
        if (preset && preset.graphqlPath && !val('conn-wiz-graphql-path')) {
          setVal('conn-wiz-graphql-path', preset.graphqlPath);
        }
        if (preset && preset.apiKey) {
          setVal('conn-wiz-apikey-in', preset.apiKey.in || 'header');
          setVal('conn-wiz-apikey-name', preset.apiKey.name || 'X-API-Key');
          setVal('conn-wiz-apikey-prefix', preset.apiKey.prefix || '');
        }
        if (preset && preset.oauth2) {
          const o2 = preset.oauth2;
          if (!val('conn-wiz-oauth-auth-url') && o2.authorizeUrl) setVal('conn-wiz-oauth-auth-url', o2.authorizeUrl);
          if (!val('conn-wiz-oauth-token-url') && o2.tokenUrl) setVal('conn-wiz-oauth-token-url', o2.tokenUrl);
          setVal('conn-wiz-oauth-token-auth', o2.tokenAuthMethod || 'client_secret_post');
          if (isJwt && !val('conn-wiz-jwt-scopes') && Array.isArray(o2.scopes)) {
            setVal('conn-wiz-jwt-scopes', o2.scopes.join(', '));
            syncCheckboxesFromScopes('conn-wiz-jwt', 'conn-wiz-jwt-scopes');
          } else if (isOauthStd && !val('conn-wiz-oauth-scopes') && Array.isArray(o2.scopes)) {
            setVal('conn-wiz-oauth-scopes', o2.scopes.join(', '));
          }
        }

        const fixedBaseUrl = Boolean(preset && preset.baseUrlEditable === false && preset.baseUrl);
        showEl('conn-wiz-endpoint-readonly-wrap', !isWebhook && !isStdio && fixedBaseUrl);
        showEl('conn-wiz-endpoint-editable-wrap', !isWebhook && !isStdio && !fixedBaseUrl);
        showEl('conn-wiz-graphql-path-wrap', wiz.kind === 'graphql');
        showEl('conn-wiz-mcp-stdio-wrap', isStdio);
        const roEl = document.getElementById('conn-wiz-endpoint-readonly');
        if (roEl && fixedBaseUrl && preset) roEl.textContent = preset.baseUrl;

        const supportsShared = !isWebhook && !isStdio && wiz.authType !== 'none';
        showEl('conn-wiz-cred-source-wrap', supportsShared);
        if (supportsShared) {
          const sel = document.getElementById('conn-wiz-existing-cred');
          if (sel instanceof HTMLSelectElement) {
            const prev = sel.value;
            const profiles = (getMeta().credentialProfiles || []).filter((p) => {
              const pType = p && p.auth ? p.auth.type : '';
              if (pType !== wiz.authType) return false;
              if (wiz.authType === 'oauth2') {
                const pGrant = (p.auth.oauth2 && p.auth.oauth2.grant) || 'authorization_code';
                return pGrant === wiz.oauthGrant;
              }
              return true;
            });
            const esc = typeof window.escapeHtml === 'function' ? window.escapeHtml : (s) => String(s);
            sel.innerHTML =
              '<option value="">Enter credentials inline</option>' +
              profiles
                .map((p) => '<option value="' + esc(p.id) + '">Shared Profile: ' + esc(p.name || p.id) + ' (' + esc(p.id) + ')</option>')
                .join('');
            if (prev && profiles.some((p) => p.id === prev)) sel.value = prev;
          }
        }

        const usingExistingShared = supportsShared && Boolean(val('conn-wiz-existing-cred'));
        const skipping = chk('conn-wiz-skip-creds');
        showEl('conn-wiz-save-shared-wrap', supportsShared && !usingExistingShared && !skipping);
        showEl('conn-wiz-shared-fields', supportsShared && !usingExistingShared && !skipping && chk('conn-wiz-save-shared'));
        showEl('conn-wiz-skip-wrap', !isStdio && (isWebhook || wiz.authType !== 'none') && !usingExistingShared);
        showEl('conn-wiz-inline-wrap', !usingExistingShared && !skipping);

        showEl('conn-wiz-inline-jwt', isJwt);
        showEl('conn-wiz-inline-token', !isWebhook && !isStdio && (wiz.authType === 'bearer' || wiz.authType === 'apiKey'));
        showEl('conn-wiz-apikey-extra', wiz.authType === 'apiKey' && wiz.mode === 'custom');
        showEl('conn-wiz-inline-webhook', isWebhook);
        showEl('conn-wiz-inline-basic', !isWebhook && !isStdio && wiz.authType === 'basic');
        showEl('conn-wiz-inline-oauth', isOauthStd);
        showEl('conn-wiz-oauth-auth-url-wrap', isOauthStd && wiz.oauthGrant === 'authorization_code');
        showEl('conn-wiz-oauth-redirect-wrap', isOauthStd && wiz.oauthGrant === 'authorization_code');
        showEl('conn-wiz-inline-none', !isWebhook && (isStdio || wiz.authType === 'none'));

        const tokLabel = document.getElementById('conn-wiz-token-label');
        if (tokLabel) {
          const friendly = preset && preset.authLabels && preset.authLabels[wiz.authType];
          tokLabel.textContent = (friendly || (wiz.authType === 'apiKey' ? 'API Key' : 'Bearer Token')) + ' (write-only)';
        }
      }

      function populateWizardReview() {
        const dl = document.getElementById('conn-wiz-review');
        if (!dl) return;
        const preset = getSelectedPreset();
        const esc = typeof window.escapeHtml === 'function' ? window.escapeHtml : (s) => String(s);
        const existingCred = val('conn-wiz-existing-cred');
        const saveShared = chk('conn-wiz-save-shared');
        const skipCreds = chk('conn-wiz-skip-creds');
        const endpoint =
          wiz.kind === 'mcp-stdio'
            ? val('conn-wiz-mcp-command') + ' ' + val('conn-wiz-mcp-args').split(/\\r?\\n/).filter(Boolean).join(' ')
            : wiz.kind === 'webhook'
              ? skipCreds
                ? 'Webhook URL (skipped for now)'
                : 'Masked Webhook URL'
              : val('conn-wiz-base-url') || (preset && preset.baseUrl) || '—';
        const credSummary = existingCred
          ? 'Shared Profile: ' + existingCred
          : wiz.authType === 'none' && wiz.kind !== 'webhook'
            ? 'None'
            : skipCreds
              ? 'Skipped (add later)'
              : saveShared
                ? 'Inline + Save as Shared Profile (' + (val('conn-wiz-shared-id') || slugify(val('conn-wiz-id') + '-cred')) + ')'
                : 'Inline (encrypted write-only)';
        const policyLabel =
          wiz.policy === 'readonly'
            ? 'Read-Only'
            : wiz.policy === 'off'
              ? 'Read + Write (no prompts)'
              : 'Read + Write (approve writes)';
        const rows = [
          ['Service', (preset ? preset.name : 'Custom ' + wiz.kind.toUpperCase()) + ' (' + val('conn-wiz-id') + ')'],
          ['Kind & Auth', wiz.kind + ' · ' + (wiz.authType === 'oauth2' ? 'oauth2 (' + wiz.oauthGrant + ')' : wiz.authType)],
          ['Endpoint', endpoint],
          ['Credentials', credSummary],
          ['Access Policy', policyLabel],
        ];
        if (wiz.authType === 'oauth2') {
          const sc = wiz.oauthGrant === 'jwt_bearer' ? val('conn-wiz-jwt-scopes') : val('conn-wiz-oauth-scopes');
          if (sc) rows.push(['Scopes', sc]);
        }
        dl.innerHTML = rows.map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd>').join('');
      }

      function renderWizardStep(shouldFocus) {
        updateWizardStepper();
        [1, 2, 3, 4].forEach((n) => {
          const panel = document.getElementById('conn-wiz-step-' + n);
          if (panel) panel.classList.toggle('hidden', n !== wiz.step);
        });
        showEl('conn-wiz-back', wiz.step > 1);
        showEl('conn-wiz-next', wiz.step < 4);
        showEl('conn-wiz-save-only', wiz.step === 4);
        showEl('conn-wiz-save-test', wiz.step === 4);

        const nextBtn = document.getElementById('conn-wiz-next');
        if (nextBtn instanceof HTMLButtonElement) {
          nextBtn.disabled = wiz.step === 1 && !wiz.presetId && !wiz.customKind;
        }
        const saveTestBtn = document.getElementById('conn-wiz-save-test');
        if (saveTestBtn) {
          saveTestBtn.textContent =
            wiz.authType === 'oauth2' && wiz.oauthGrant === 'authorization_code' && !val('conn-wiz-existing-cred') && !chk('conn-wiz-skip-creds')
              ? 'Save & Connect OAuth'
              : 'Save & Test Connection';
        }
        if (wiz.step === 2) renderWizardStep2Options();
        if (wiz.step === 3) populateWizardStep3();
        if (wiz.step === 4) populateWizardReview();

        if (shouldFocus) {
          const liveEl = document.getElementById('conn-wiz-live');
          if (liveEl) liveEl.textContent = 'Step ' + wiz.step + ' of 4: ' + (STEP_TITLES[wiz.step] || '');
          const bodyEl = document.querySelector('#conn-wizard-modal .lmcp-form-dialog-body');
          if (bodyEl) bodyEl.scrollTop = 0;
          let focusTarget = null;
          if (wiz.step === 1) {
            focusTarget = document.getElementById('conn-wiz-search');
          } else if (wiz.step === 2) {
            focusTarget =
              document.querySelector('#conn-wiz-auth-cards [role="radio"][aria-checked="true"]') ||
              document.querySelector('#conn-wiz-auth-cards [role="radio"]');
          } else if (wiz.step === 3) {
            focusTarget = document.getElementById('conn-wiz-name');
          } else if (wiz.step === 4) {
            focusTarget =
              document.querySelector('#conn-wiz-step-4 [role="radio"][aria-checked="true"]') ||
              document.querySelector('#conn-wiz-step-4 [role="radio"]');
          }
          if (focusTarget instanceof HTMLElement) focusTarget.focus();
        }
      }

      function failWizardField(msg, fieldId) {
        setWizErr(msg);
        const errEl = document.getElementById('conn-wizard-error');
        if (errEl && typeof errEl.scrollIntoView === 'function') errEl.scrollIntoView({ block: 'nearest' });
        const field = fieldId ? document.getElementById(fieldId) : null;
        if (field instanceof HTMLElement) {
          field.setAttribute('aria-invalid', 'true');
          field.focus();
        }
        return false;
      }

      function validateWizardStep3() {
        document.querySelectorAll('#conn-wiz-step-3 [aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
        const id = val('conn-wiz-id').toLowerCase();
        const name = val('conn-wiz-name');
        if (!name) return failWizardField('Connection Name is required.', 'conn-wiz-name');
        if (!id || !SLUG_RE.test(id)) {
          return failWizardField('Connection ID must be a lowercase slug (letters, digits, hyphens, max 48 chars).', 'conn-wiz-id');
        }
        const preset = getSelectedPreset();
        const isWebhook = wiz.kind === 'webhook';
        const isStdio = wiz.kind === 'mcp-stdio';
        const baseUrl = val('conn-wiz-base-url') || (preset && preset.baseUrl) || '';
        if (!isWebhook && !isStdio && (!baseUrl || !isHttpUrl(baseUrl))) {
          return failWizardField('Base URL must be a valid http:// or https:// URL.', 'conn-wiz-base-url');
        }
        if (isStdio && !val('conn-wiz-mcp-command')) {
          return failWizardField('Command is required for stdio MCP servers.', 'conn-wiz-mcp-command');
        }
        const usingExisting = Boolean(val('conn-wiz-existing-cred'));
        const skipping = chk('conn-wiz-skip-creds');
        if (!usingExisting && !skipping) {
          if (wiz.authType === 'oauth2' && wiz.oauthGrant === 'jwt_bearer') {
            const sa = rawVal('conn-wiz-sa-json').trim();
            if (!sa) {
              return failWizardField('Upload or paste a Google Service Account JSON key (or enable "Skip credentials for now").', 'conn-wiz-sa-json');
            }
            const parsed = parseSaJsonPreview(sa);
            if (!parsed || parsed.error) {
              return failWizardField('Invalid Service Account JSON: ' + ((parsed && parsed.error) || 'check format.'), 'conn-wiz-sa-json');
            }
          } else if (wiz.authType === 'oauth2') {
            const tokenUrl = val('conn-wiz-oauth-token-url');
            if (!tokenUrl || !isHttpUrl(tokenUrl)) {
              return failWizardField('OAuth Token URL must be a valid http:// or https:// URL.', 'conn-wiz-oauth-token-url');
            }
            if (wiz.oauthGrant === 'authorization_code') {
              const authUrl = val('conn-wiz-oauth-auth-url');
              if (!authUrl || !isHttpUrl(authUrl)) {
                return failWizardField('OAuth Authorization URL must be a valid http:// or https:// URL.', 'conn-wiz-oauth-auth-url');
              }
            }
          } else if (isWebhook) {
            const wh = val('conn-wiz-webhook-url');
            if (!wh || !isHttpUrl(wh)) {
              return failWizardField('Webhook URL must be a valid http:// or https:// URL (or enable "Skip credentials for now").', 'conn-wiz-webhook-url');
            }
          }
          if (chk('conn-wiz-save-shared')) {
            const sid = (val('conn-wiz-shared-id') || slugify(id + '-cred')).toLowerCase();
            if (!SLUG_RE.test(sid)) {
              return failWizardField('Shared Profile ID must be a valid lowercase slug.', 'conn-wiz-shared-id');
            }
          }
        }
        return true;
      }

      function buildWizardAuthObject() {
        const preset = getSelectedPreset();
        if (wiz.kind === 'webhook' || wiz.kind === 'mcp-stdio' || wiz.authType === 'none') {
          return { type: 'none' };
        }
        if (wiz.authType === 'apiKey') {
          const def = (preset && preset.apiKey) || {};
          return {
            type: 'apiKey',
            apiKey: {
              in: val('conn-wiz-apikey-in') || def.in || 'header',
              name: val('conn-wiz-apikey-name') || def.name || 'X-API-Key',
              prefix: rawVal('conn-wiz-apikey-prefix') || def.prefix || '',
            },
          };
        }
        if (wiz.authType === 'oauth2') {
          const def = (preset && preset.oauth2) || {};
          if (wiz.oauthGrant === 'jwt_bearer') {
            const parsedSa = parseSaJsonPreview(rawVal('conn-wiz-sa-json'));
            const scopes = val('conn-wiz-jwt-scopes').split(',').map((s) => s.trim()).filter(Boolean);
            return {
              type: 'oauth2',
              oauth2: {
                grant: 'jwt_bearer',
                tokenUrl: (parsedSa && parsedSa.tokenUri) || def.tokenUrl || 'https://oauth2.googleapis.com/token',
                scopes: scopes.length > 0 ? scopes : def.scopes || ['https://www.googleapis.com/auth/cloud-platform'],
                ...(parsedSa && parsedSa.email ? { serviceAccountEmail: parsedSa.email } : {}),
                ...(val('conn-wiz-jwt-subject') ? { subject: val('conn-wiz-jwt-subject') } : {}),
              },
            };
          }
          return {
            type: 'oauth2',
            oauth2: {
              grant: wiz.oauthGrant,
              clientId: val('conn-wiz-oauth-client-id'),
              authorizeUrl: val('conn-wiz-oauth-auth-url') || def.authorizeUrl || '',
              tokenUrl: val('conn-wiz-oauth-token-url') || def.tokenUrl || '',
              scopes: val('conn-wiz-oauth-scopes').split(',').map((s) => s.trim()).filter(Boolean),
              usePkce: wiz.oauthGrant === 'authorization_code',
              tokenAuthMethod: val('conn-wiz-oauth-token-auth') || def.tokenAuthMethod || 'client_secret_post',
            },
          };
        }
        return { type: wiz.authType };
      }

      function buildWizardSecretsObject() {
        const secrets = {};
        if (wiz.kind === 'webhook') {
          const wh = val('conn-wiz-webhook-url');
          if (wh) secrets.webhookUrl = wh;
          return secrets;
        }
        if (wiz.authType === 'bearer' || wiz.authType === 'apiKey') {
          const tok = val('conn-wiz-secret-token');
          if (tok) secrets.apiKey = tok;
        } else if (wiz.authType === 'basic') {
          const u = val('conn-wiz-basic-user');
          const p = rawVal('conn-wiz-basic-pass');
          if (u) secrets.username = u;
          if (p) secrets.password = p;
        } else if (wiz.authType === 'oauth2') {
          if (wiz.oauthGrant === 'jwt_bearer') {
            const sa = rawVal('conn-wiz-sa-json').trim();
            if (sa) secrets.serviceAccountJson = sa;
          } else {
            const cs = rawVal('conn-wiz-oauth-client-secret');
            if (cs) secrets.clientSecret = cs;
          }
        }
        return secrets;
      }

      async function saveWizard(runTest) {
        setWizErr('');
        if (!validateWizardStep3()) {
          wiz.step = 3;
          renderWizardStep();
          return;
        }
        const preset = getSelectedPreset();
        const connId = val('conn-wiz-id').toLowerCase();
        const connName = val('conn-wiz-name');
        const baseUrl = wiz.kind === 'webhook' || wiz.kind === 'mcp-stdio' ? '' : val('conn-wiz-base-url') || (preset && preset.baseUrl) || '';
        const allowedOrigins = val('conn-wiz-allowed-origins').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        const pathAllowlist = val('conn-wiz-allowlist').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        const rateNum = Math.min(600, Math.max(1, Number(val('conn-wiz-rate-limit')) || 60));
        const auth = buildWizardAuthObject();
        const skipping = chk('conn-wiz-skip-creds');
        const existingCredId = val('conn-wiz-existing-cred');
        const saveShared = !existingCredId && !skipping && chk('conn-wiz-save-shared');
        const secrets = existingCredId || skipping ? {} : buildWizardSecretsObject();

        const saveBtn = document.getElementById('conn-wiz-save-only');
        const testBtn = document.getElementById('conn-wiz-save-test');
        if (saveBtn instanceof HTMLButtonElement) saveBtn.disabled = true;
        if (testBtn instanceof HTMLButtonElement) testBtn.disabled = true;

        try {
          let boundCredentialId = existingCredId || null;

          if (saveShared && !wiz.createdCredId) {
            const credId = (val('conn-wiz-shared-id') || slugify(connId + '-cred')).toLowerCase();
            const credName = val('conn-wiz-shared-name') || connName + ' Credentials';
            const origins = [...allowedOrigins];
            if (baseUrl) {
              try {
                const orig = new URL(baseUrl).origin;
                if (!origins.includes(orig)) origins.unshift(orig);
              } catch {}
            }
            await window.lmcpPostJson('/api/connector/credentials', {
              id: credId,
              name: credName,
              auth,
              allowedTokenOrigins: origins,
            });
            if (Object.keys(secrets).length > 0) {
              await window.lmcpPostJson('/api/connector/credentials/secrets', {
                id: credId,
                secrets,
              });
            }
            wiz.createdCredId = credId;
            boundCredentialId = credId;
          } else if (wiz.createdCredId) {
            boundCredentialId = wiz.createdCredId;
          }

          if (!wiz.createdId) {
            const payload = {
              id: connId,
              name: connName,
              presetId: preset ? preset.id : 'custom',
              kind: wiz.kind,
              baseUrl,
              credentialId: boundCredentialId,
              allowedOrigins,
              graphqlPath: wiz.kind === 'graphql' ? val('conn-wiz-graphql-path') || undefined : undefined,
              webhookTemplateType: (preset && preset.webhookTemplateType) || 'generic',
              auth,
              pathAllowlist,
              readOnly: wiz.policy === 'readonly',
              allowRemoteMcp: chk('conn-wiz-allow-remote-mcp'),
              requireApproval: wiz.policy === 'off' ? 'off' : 'writes',
              rateLimitPerMin: rateNum,
              enabled: true,
              ...(wiz.kind === 'mcp-stdio'
                ? {
                    command: val('conn-wiz-mcp-command'),
                    args: val('conn-wiz-mcp-args').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean),
                    cwd: val('conn-wiz-mcp-cwd') || undefined,
                  }
                : {}),
            };
            await window.lmcpPostJson('/api/connector/connections', payload);
            wiz.createdId = connId;
          }

          if (!boundCredentialId && Object.keys(secrets).length > 0) {
            await window.lmcpPostJson('/api/connector/secrets', { id: wiz.createdId, secrets });
          }

          if (runTest) {
            if (wiz.authType === 'oauth2' && wiz.oauthGrant === 'authorization_code' && !boundCredentialId && !skipping) {
              clearWizardSecrets();
              if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-wizard-modal');
              window.location.href = '/connector/oauth/start?id=' + encodeURIComponent(wiz.createdId);
              return;
            }
            const testData = await window.lmcpPostJson('/api/connector/test', { id: wiz.createdId });
            window.showToast(
              'Connection "' + connName + '" saved & healthy' + (testData && testData.status ? ' (HTTP ' + testData.status + ')' : ''),
              { type: 'success' }
            );
          } else {
            window.showToast('Connection "' + connName + '" saved', { type: 'success' });
          }

          clearWizardSecrets();
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-wizard-modal');
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          if (typeof window.lmcpRefreshView === 'function') await window.lmcpRefreshView();
          else window.location.reload();
        } catch (err) {
          setWizErr(err && err.message ? err.message : String(err));
        } finally {
          if (saveBtn instanceof HTMLButtonElement) saveBtn.disabled = false;
          if (testBtn instanceof HTMLButtonElement) testBtn.disabled = false;
        }
      }

      function transferWizardToAdvancedForm() {
        try {
          window.localStorage.setItem(ADD_MODE_KEY, 'advanced');
        } catch {}
        if (window.lmcpConnectorHelpers) {
          const preset = getSelectedPreset();
          if (preset) {
            window.lmcpConnectorHelpers.applyPreset(preset.id);
          } else {
            window.lmcpConnectorHelpers.resetForm();
          }
          if (val('conn-wiz-id')) setVal('conn-id', val('conn-wiz-id').toLowerCase());
          if (val('conn-wiz-name')) setVal('conn-name', val('conn-wiz-name'));
          setVal('conn-kind', wiz.kind);
          if (val('conn-wiz-base-url')) setVal('conn-base-url', val('conn-wiz-base-url'));
          if (val('conn-wiz-graphql-path')) setVal('conn-graphql-path', val('conn-wiz-graphql-path'));
          setVal('conn-auth-type', wiz.authType);
          if (wiz.authType === 'oauth2') {
            setVal('conn-oauth-grant', wiz.oauthGrant);
            if (val('conn-wiz-oauth-client-id')) setVal('conn-oauth-client-id', val('conn-wiz-oauth-client-id'));
            if (val('conn-wiz-oauth-auth-url')) setVal('conn-oauth-auth-url', val('conn-wiz-oauth-auth-url'));
            if (val('conn-wiz-oauth-token-url')) setVal('conn-oauth-token-url', val('conn-wiz-oauth-token-url'));
            if (val('conn-wiz-oauth-token-auth')) setVal('conn-oauth-token-auth', val('conn-wiz-oauth-token-auth'));
            const sc = wiz.oauthGrant === 'jwt_bearer' ? val('conn-wiz-jwt-scopes') : val('conn-wiz-oauth-scopes');
            if (sc) setVal('conn-oauth-scopes', sc);
            if (val('conn-wiz-jwt-subject')) setVal('conn-oauth-subject', val('conn-wiz-jwt-subject'));
          }
          if (val('conn-wiz-existing-cred')) setVal('conn-credential-id', val('conn-wiz-existing-cred'));
          if (val('conn-wiz-allowed-origins')) setVal('conn-allowed-origins', val('conn-wiz-allowed-origins'));
          if (val('conn-wiz-allowlist')) setVal('conn-allowlist', val('conn-wiz-allowlist'));
          setChk('conn-readonly', wiz.policy === 'readonly');
          setChk('conn-allow-remote-mcp', chk('conn-wiz-allow-remote-mcp'));
          setVal('conn-approval', wiz.policy === 'off' ? 'off' : 'writes');
          const authEl = document.getElementById('conn-auth-type');
          if (authEl) authEl.dispatchEvent(new Event('change'));
        }
        clearWizardSecrets();
        if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-wizard-modal');
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
      }

      // ── Upgraded Shared Credential Profile Modal Controller ─────────────
      function clearCredModalSecrets() {
        [
          'conn-cred-secret-token',
          'conn-cred-basic-pass',
          'conn-cred-sa-json',
          'conn-cred-oauth-client-secret',
        ].forEach((id) => setVal(id, ''));
        const prev = document.getElementById('conn-cred-sa-preview');
        if (prev) {
          prev.textContent = '';
          prev.classList.add('hidden');
        }
      }

      function updateCredModalVisibility() {
        const copySrc = val('conn-cred-copy-source');
        const isCopyMode = Boolean(copySrc);
        showEl('conn-cred-copy-bind-wrap', isCopyMode);
        showEl('conn-cred-manual-auth', !isCopyMode);

        const saveBtn = document.getElementById('conn-cred-save-btn');
        if (saveBtn) saveBtn.textContent = isCopyMode ? 'Copy & Save Profile' : 'Save Profile';

        if (isCopyMode) return;

        const authType = val('conn-cred-auth-type') || 'bearer';
        const grant = val('conn-cred-oauth-grant') || 'jwt_bearer';
        showEl('conn-cred-token-wrap', authType === 'bearer' || authType === 'apiKey');
        showEl('conn-cred-apikey-wrap', authType === 'apiKey');
        showEl('conn-cred-basic-wrap', authType === 'basic');
        showEl('conn-cred-oauth-wrap', authType === 'oauth2');
        showEl('conn-cred-jwt-wrap', authType === 'oauth2' && grant === 'jwt_bearer');
        showEl('conn-cred-jwt-scope-presets', authType === 'oauth2' && grant === 'jwt_bearer');
        showEl('conn-cred-oauth-std-wrap', authType === 'oauth2' && grant !== 'jwt_bearer');
        showEl('conn-cred-oauth-auth-url-wrap', authType === 'oauth2' && grant === 'authorization_code');
      }

      function applyCopySourceToCredModal(connId) {
        const conn = (getMeta().connections || []).find((c) => c && c.id === connId);
        if (!conn) {
          updateCredModalVisibility();
          return;
        }
        setVal('conn-cred-id', slugify(conn.id + '-cred'));
        setVal('conn-cred-name', (conn.name || conn.id) + ' Credentials');
        const origins = [];
        if (conn.baseUrl) {
          try {
            origins.push(new URL(conn.baseUrl).origin);
          } catch {}
        }
        if (Array.isArray(conn.allowedOrigins)) {
          conn.allowedOrigins.forEach((o) => {
            if (o && !origins.includes(o)) origins.push(o);
          });
        }
        setVal('conn-cred-origins', origins.join('\\n'));
        setChk('conn-cred-copy-bind', true);
        updateCredModalVisibility();
      }

      function openCredModalNew(copyFromConnId) {
        const credIdEl = document.getElementById('conn-cred-id');
        if (credIdEl instanceof HTMLInputElement) {
          credIdEl.disabled = false;
          credIdEl.removeAttribute('title');
        }
        setVal('conn-cred-id', '');
        setVal('conn-cred-name', '');
        setVal('conn-cred-auth-type', 'bearer');
        setVal('conn-cred-apikey-in', 'header');
        setVal('conn-cred-apikey-name', 'X-API-Key');
        setVal('conn-cred-apikey-prefix', '');
        setVal('conn-cred-basic-user', '');
        setVal('conn-cred-oauth-grant', 'jwt_bearer');
        setVal('conn-cred-oauth-client-id', '');
        setVal('conn-cred-oauth-auth-url', '');
        setVal('conn-cred-oauth-token-url', '');
        setVal('conn-cred-oauth-token-auth', 'client_secret_post');
        setVal('conn-cred-oauth-scopes', 'https://www.googleapis.com/auth/cloud-platform');
        setVal('conn-cred-oauth-subject', '');
        setVal('conn-cred-origins', '');
        setVal('conn-cred-copy-source', copyFromConnId || '');
        setChk('conn-cred-copy-bind', true);
        clearCredModalSecrets();
        syncCheckboxesFromScopes('conn-cred-jwt', 'conn-cred-oauth-scopes');
        const copySection = document.getElementById('conn-cred-copy-section');
        const copySel = document.getElementById('conn-cred-copy-source');
        if (copySection && copySel instanceof HTMLSelectElement) {
          copySection.classList.toggle('hidden', copySel.options.length <= 1);
        }
        if (copyFromConnId) {
          applyCopySourceToCredModal(copyFromConnId);
        } else {
          updateCredModalVisibility();
        }
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError('conn-cred-error', '');
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-credentials-modal');
      }

      function openCredModalEdit(credId) {
        const profiles = getMeta().credentialProfiles || [];
        const prof = profiles.find((p) => p && p.id === credId);
        const credIdEl = document.getElementById('conn-cred-id');
        if (credIdEl instanceof HTMLInputElement) {
          credIdEl.disabled = true;
          credIdEl.setAttribute('title', 'Profile ID cannot be changed after creation.');
        }
        setVal('conn-cred-copy-source', '');
        showEl('conn-cred-copy-section', false);
        setVal('conn-cred-id', prof ? prof.id : credId);
        setVal('conn-cred-name', prof ? prof.name || prof.id : '');
        const auth = (prof && prof.auth) || { type: 'bearer' };
        setVal('conn-cred-auth-type', auth.type || 'bearer');
        setVal('conn-cred-basic-user', '');
        if (auth.apiKey) {
          setVal('conn-cred-apikey-in', auth.apiKey.in || 'header');
          setVal('conn-cred-apikey-name', auth.apiKey.name || 'X-API-Key');
          setVal('conn-cred-apikey-prefix', auth.apiKey.prefix || '');
        }
        if (auth.oauth2) {
          setVal('conn-cred-oauth-grant', auth.oauth2.grant || 'jwt_bearer');
          setVal('conn-cred-oauth-client-id', auth.oauth2.clientId || '');
          setVal('conn-cred-oauth-auth-url', auth.oauth2.authorizeUrl || '');
          setVal('conn-cred-oauth-token-url', auth.oauth2.tokenUrl || '');
          setVal('conn-cred-oauth-token-auth', auth.oauth2.tokenAuthMethod || 'client_secret_post');
          setVal('conn-cred-oauth-scopes', Array.isArray(auth.oauth2.scopes) ? auth.oauth2.scopes.join(', ') : '');
          setVal('conn-cred-oauth-subject', auth.oauth2.subject || '');
        } else {
          setVal('conn-cred-oauth-grant', 'jwt_bearer');
          setVal('conn-cred-oauth-token-auth', 'client_secret_post');
          setVal('conn-cred-oauth-scopes', '');
          setVal('conn-cred-oauth-subject', '');
        }
        setVal('conn-cred-origins', prof && Array.isArray(prof.allowedTokenOrigins) ? prof.allowedTokenOrigins.join('\\n') : '');
        clearCredModalSecrets();
        syncCheckboxesFromScopes('conn-cred-jwt', 'conn-cred-oauth-scopes');
        updateCredModalVisibility();
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError('conn-cred-error', '');
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-credentials-modal');
      }

      async function saveCredModal(btn) {
        const setErr = (msg) => {
          if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError('conn-cred-error', msg);
          if (msg && typeof window.showToast === 'function') window.showToast(msg, { type: 'error' });
        };
        setErr('');
        const id = val('conn-cred-id').toLowerCase();
        const name = val('conn-cred-name');
        const origins = val('conn-cred-origins').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        if (!id || !SLUG_RE.test(id)) {
          setErr('Profile ID must be a lowercase slug (max 48 chars).');
          return;
        }
        if (!name) {
          setErr('Display Name is required.');
          return;
        }
        const copySrc = val('conn-cred-copy-source');
        if (!copySrc && origins.length === 0) {
          setErr('At least one Allowed Token Origin is required.');
          return;
        }

        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          if (copySrc) {
            await window.lmcpPostJson('/api/connector/credentials/from-connection', {
              connectionId: copySrc,
              profileId: id,
              profileName: name,
              ...(origins.length > 0 ? { allowedTokenOrigins: origins } : {}),
              bindSourceConnection: chk('conn-cred-copy-bind'),
            });
          } else {
            const authType = val('conn-cred-auth-type') || 'bearer';
            let auth = { type: authType };
            const secrets = {};

            if (authType === 'bearer') {
              const tok = val('conn-cred-secret-token');
              if (tok) secrets.apiKey = tok;
            } else if (authType === 'apiKey') {
              auth = {
                type: 'apiKey',
                apiKey: {
                  in: val('conn-cred-apikey-in') || 'header',
                  name: val('conn-cred-apikey-name') || 'X-API-Key',
                  prefix: rawVal('conn-cred-apikey-prefix'),
                },
              };
              const tok = val('conn-cred-secret-token');
              if (tok) secrets.apiKey = tok;
            } else if (authType === 'basic') {
              const u = val('conn-cred-basic-user');
              const p = rawVal('conn-cred-basic-pass');
              if (u) secrets.username = u;
              if (p) secrets.password = p;
            } else if (authType === 'oauth2') {
              const grant = val('conn-cred-oauth-grant') || 'jwt_bearer';
              const scopes = val('conn-cred-oauth-scopes').split(',').map((s) => s.trim()).filter(Boolean);
              if (grant === 'jwt_bearer') {
                const saRaw = rawVal('conn-cred-sa-json').trim();
                const parsedSa = saRaw ? parseSaJsonPreview(saRaw) : null;
                if (saRaw && (!parsedSa || parsedSa.error)) {
                  setErr('Invalid Service Account JSON: ' + ((parsedSa && parsedSa.error) || 'check format.'));
                  return;
                }
                auth = {
                  type: 'oauth2',
                  oauth2: {
                    grant: 'jwt_bearer',
                    tokenUrl: (parsedSa && parsedSa.tokenUri) || 'https://oauth2.googleapis.com/token',
                    scopes: scopes.length > 0 ? scopes : ['https://www.googleapis.com/auth/cloud-platform'],
                    ...(parsedSa && parsedSa.email ? { serviceAccountEmail: parsedSa.email } : {}),
                    ...(val('conn-cred-oauth-subject') ? { subject: val('conn-cred-oauth-subject') } : {}),
                  },
                };
                if (saRaw) secrets.serviceAccountJson = saRaw;
              } else {
                const tokenUrl = val('conn-cred-oauth-token-url');
                if (!tokenUrl || !isHttpUrl(tokenUrl)) {
                  setErr('Token URL must be a valid http:// or https:// URL.');
                  return;
                }
                auth = {
                  type: 'oauth2',
                  oauth2: {
                    grant,
                    clientId: val('conn-cred-oauth-client-id'),
                    authorizeUrl: val('conn-cred-oauth-auth-url'),
                    tokenUrl,
                    scopes,
                    usePkce: grant === 'authorization_code',
                    tokenAuthMethod: val('conn-cred-oauth-token-auth') || 'client_secret_post',
                  },
                };
                const cs = rawVal('conn-cred-oauth-client-secret');
                if (cs) secrets.clientSecret = cs;
              }
            }

            await window.lmcpPostJson('/api/connector/credentials', {
              id,
              name,
              auth,
              allowedTokenOrigins: origins,
            });
            if (Object.keys(secrets).length > 0) {
              await window.lmcpPostJson('/api/connector/credentials/secrets', {
                id,
                secrets,
              });
            }
          }

          clearCredModalSecrets();
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-credentials-modal');
          window.showToast('Credential profile "' + name + '" saved', { type: 'success' });
          if (typeof window.lmcpRefreshView === 'function') await window.lmcpRefreshView();
          else window.location.reload();
        } catch (err) {
          setErr(err && err.message ? err.message : String(err));
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
      }

      // ── DOM Event Binding ───────────────────────────────────────────────
      function bindWizardEvents() {
        const searchEl = document.getElementById('conn-wiz-search');
        if (searchEl && !searchEl.dataset.wizBound) {
          searchEl.dataset.wizBound = '1';
          searchEl.addEventListener('input', () => filterWizardStep1(searchEl.value));
        }
        const nameEl = document.getElementById('conn-wiz-name');
        const idEl = document.getElementById('conn-wiz-id');
        if (nameEl && !nameEl.dataset.wizBound) {
          nameEl.dataset.wizBound = '1';
          nameEl.addEventListener('input', () => {
            if (!wiz.idTouched) setVal('conn-wiz-id', slugify(nameEl.value));
          });
        }
        if (idEl && !idEl.dataset.wizBound) {
          idEl.dataset.wizBound = '1';
          idEl.addEventListener('input', () => {
            wiz.idTouched = true;
          });
        }
        ['conn-wiz-existing-cred', 'conn-wiz-save-shared', 'conn-wiz-skip-creds'].forEach((fid) => {
          const el = document.getElementById(fid);
          if (el && !el.dataset.wizBound) {
            el.dataset.wizBound = '1';
            el.addEventListener('change', () => {
              if (fid === 'conn-wiz-save-shared' && chk('conn-wiz-save-shared') && !val('conn-wiz-shared-id')) {
                setVal('conn-wiz-shared-id', slugify((val('conn-wiz-id') || 'shared') + '-cred'));
                setVal('conn-wiz-shared-name', (val('conn-wiz-name') || 'Shared') + ' Credentials');
              }
              populateWizardStep3();
            });
          }
        });
        const mcpHttpAuth = document.getElementById('conn-wiz-mcp-http-auth');
        if (mcpHttpAuth && !mcpHttpAuth.dataset.wizBound) {
          mcpHttpAuth.dataset.wizBound = '1';
          mcpHttpAuth.addEventListener('change', () => {
            wiz.authType = val('conn-wiz-mcp-http-auth') || 'none';
          });
        }
        document.querySelectorAll('input[data-scope-preset="conn-wiz-jwt"]').forEach((box) => {
          if (!box.dataset.wizBound) {
            box.dataset.wizBound = '1';
            box.addEventListener('change', () => syncScopesFromCheckboxes('conn-wiz-jwt', 'conn-wiz-jwt-scopes'));
          }
        });
        document.querySelectorAll('input[data-scope-preset="conn-cred-jwt"]').forEach((box) => {
          if (!box.dataset.wizBound) {
            box.dataset.wizBound = '1';
            box.addEventListener('change', () => syncScopesFromCheckboxes('conn-cred-jwt', 'conn-cred-oauth-scopes'));
          }
        });

        bindDropzone('conn-wiz-sa-dropzone', 'conn-wiz-sa-file', 'conn-wiz-sa-json', (raw) => {
          const prev = document.getElementById('conn-wiz-sa-preview');
          const parsed = parseSaJsonPreview(raw);
          if (!prev) return;
          if (!parsed) {
            prev.classList.add('hidden');
            prev.textContent = '';
            return;
          }
          prev.classList.remove('hidden');
          if (parsed.error) {
            prev.classList.add('is-error');
            prev.textContent = 'Invalid Service Account JSON: ' + parsed.error;
            return;
          }
          prev.classList.remove('is-error');
          prev.textContent = 'Verified: ' + parsed.email + (parsed.projectId ? ' (project: ' + parsed.projectId + ')' : '');
          if (!val('conn-wiz-name') || val('conn-wiz-name') === 'Google Cloud Service Account') {
            const localPart = parsed.email.split('@')[0];
            if (localPart) {
              setVal('conn-wiz-name', localPart);
              if (!wiz.idTouched) setVal('conn-wiz-id', slugify(localPart));
            }
          }
        });

        bindDropzone('conn-cred-sa-dropzone', 'conn-cred-sa-file', 'conn-cred-sa-json', (raw) => {
          const prev = document.getElementById('conn-cred-sa-preview');
          const parsed = parseSaJsonPreview(raw);
          if (!prev) return;
          if (!parsed) {
            prev.classList.add('hidden');
            prev.textContent = '';
            return;
          }
          prev.classList.remove('hidden');
          if (parsed.error) {
            prev.classList.add('is-error');
            prev.textContent = 'Invalid Service Account JSON: ' + parsed.error;
            return;
          }
          prev.classList.remove('is-error');
          prev.textContent = 'Verified: ' + parsed.email + (parsed.projectId ? ' (project: ' + parsed.projectId + ')' : '');
          const localPart = parsed.email.split('@')[0];
          if (localPart && !val('conn-cred-id')) setVal('conn-cred-id', slugify(localPart));
          if (localPart && !val('conn-cred-name')) setVal('conn-cred-name', localPart + ' Service Account');
          if (!val('conn-cred-origins')) setVal('conn-cred-origins', 'https://*.googleapis.com');
        });

        const credAuth = document.getElementById('conn-cred-auth-type');
        const credGrant = document.getElementById('conn-cred-oauth-grant');
        const credCopy = document.getElementById('conn-cred-copy-source');
        if (credAuth && !credAuth.dataset.wizBound) {
          credAuth.dataset.wizBound = '1';
          credAuth.addEventListener('change', updateCredModalVisibility);
        }
        if (credGrant && !credGrant.dataset.wizBound) {
          credGrant.dataset.wizBound = '1';
          credGrant.addEventListener('change', updateCredModalVisibility);
        }
        if (credCopy && !credCopy.dataset.wizBound) {
          credCopy.dataset.wizBound = '1';
          credCopy.addEventListener('change', () => applyCopySourceToCredModal(val('conn-cred-copy-source')));
        }

        const wizModal = document.getElementById('conn-wizard-modal');
        if (wizModal && !wizModal.dataset.wizCloseBound) {
          wizModal.dataset.wizCloseBound = '1';
          wizModal.addEventListener('close', () => {
            clearWizardSecrets();
            setWizErr('');
          });
          wizModal.addEventListener('input', (ev) => {
            setWizErr('');
            if (ev.target instanceof HTMLElement && ev.target.hasAttribute('aria-invalid')) {
              ev.target.removeAttribute('aria-invalid');
            }
          });
        }
        const credModal = document.getElementById('conn-credentials-modal');
        if (credModal && !credModal.dataset.wizCloseBound) {
          credModal.dataset.wizCloseBound = '1';
          credModal.addEventListener('close', () => {
            clearCredModalSecrets();
            if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError('conn-cred-error', '');
          });
          credModal.addEventListener('input', () => {
            if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError('conn-cred-error', '');
          });
        }
      }

      document.addEventListener('click', (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target) return;

        const presetCard = target.closest('[data-wiz-select-preset]');
        if (presetCard) {
          const pid = presetCard.getAttribute('data-wiz-select-preset') || '';
          const preset = (getMeta().presets || []).find((p) => p.id === pid);
          if (!preset) return;
          wiz.mode = 'preset';
          wiz.presetId = pid;
          wiz.customKind = '';
          wiz.kind = preset.kind || 'rest';
          const types = Array.isArray(preset.authTypes) ? preset.authTypes : ['none'];
          const defaultType = types[0] || 'none';
          wiz.authType = defaultType === 'webhook' ? 'none' : defaultType;
          wiz.oauthGrant = (preset.oauth2 && preset.oauth2.grant) || 'authorization_code';
          wiz.skipStep2 = types.length <= 1;
          document.querySelectorAll('#conn-wiz-step-1 .wizard-card').forEach((c) => {
            const on = c === presetCard;
            c.classList.toggle('is-selected', on);
            c.setAttribute('aria-checked', on ? 'true' : 'false');
            c.setAttribute('tabindex', on ? '0' : '-1');
          });
          setWizErr('');
          renderWizardStep();
          return;
        }

        const customCard = target.closest('[data-wiz-select-custom]');
        if (customCard) {
          const ck = customCard.getAttribute('data-wiz-select-custom') || 'rest';
          wiz.mode = 'custom';
          wiz.presetId = '';
          wiz.customKind = ck;
          wiz.kind = ck === 'mcp' ? 'mcp-stdio' : ck;
          wiz.authType = ck === 'webhook' || ck === 'mcp' ? 'none' : 'bearer';
          wiz.oauthGrant = 'authorization_code';
          wiz.skipStep2 = ck === 'webhook';
          document.querySelectorAll('#conn-wiz-step-1 .wizard-card').forEach((c) => {
            const on = c === customCard;
            c.classList.toggle('is-selected', on);
            c.setAttribute('aria-checked', on ? 'true' : 'false');
            c.setAttribute('tabindex', on ? '0' : '-1');
          });
          setWizErr('');
          renderWizardStep();
          return;
        }

        const authCard = target.closest('[data-wiz-auth-key]');
        if (authCard) {
          wiz.kind = authCard.getAttribute('data-wiz-kind') || wiz.kind;
          wiz.authType = authCard.getAttribute('data-wiz-auth-type') || 'none';
          wiz.oauthGrant = authCard.getAttribute('data-wiz-oauth-grant') || 'authorization_code';
          if (wiz.customKind === 'mcp' && wiz.kind === 'mcp-http') {
            wiz.authType = val('conn-wiz-mcp-http-auth') || 'none';
          }
          renderWizardStep2Options();
          return;
        }

        const policyCard = target.closest('[data-wiz-policy]');
        if (policyCard) {
          selectPolicyCard(policyCard.getAttribute('data-wiz-policy') || 'writes');
          return;
        }

        const actBtn = target.closest('[data-action]');
        if (!actBtn) return;
        const action = actBtn.getAttribute('data-action');
        if (action === 'conn-wiz-next') {
          setWizErr('');
          if (wiz.step === 1) {
            if (!wiz.presetId && !wiz.customKind) {
              setWizErr('Choose a service or custom connection type first.');
              return;
            }
            wiz.step = wiz.skipStep2 ? 3 : 2;
          } else if (wiz.step === 2) {
            wiz.step = 3;
          } else if (wiz.step === 3) {
            if (!validateWizardStep3()) return;
            wiz.step = 4;
          }
          renderWizardStep(true);
          return;
        }
        if (action === 'conn-wiz-back') {
          setWizErr('');
          if (wiz.step === 3 && wiz.skipStep2) wiz.step = 1;
          else if (wiz.step > 1) wiz.step -= 1;
          renderWizardStep(true);
          return;
        }
        if (action === 'conn-wiz-save') {
          void saveWizard(false);
          return;
        }
        if (action === 'conn-wiz-save-test') {
          void saveWizard(true);
          return;
        }
        if (action === 'conn-wiz-sa-upload') {
          const f = document.getElementById('conn-wiz-sa-file');
          if (f instanceof HTMLInputElement) f.click();
          return;
        }
        if (action === 'conn-cred-sa-upload') {
          const f = document.getElementById('conn-cred-sa-file');
          if (f instanceof HTMLInputElement) f.click();
          return;
        }
        if (action === 'conn-wiz-copy-redirect') {
          const uri = val('conn-wiz-oauth-redirect');
          if (uri && typeof window.lmcpCopyWithToast === 'function') {
            window.lmcpCopyWithToast(uri, 'Redirect URI copied');
          }
          return;
        }
        if (action === 'conn-wiz-switch-advanced') {
          transferWizardToAdvancedForm();
          return;
        }
        if (action === 'conn-switch-to-wizard') {
          try {
            window.localStorage.setItem(ADD_MODE_KEY, 'wizard');
          } catch {}
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-editor-modal');
          resetWizard();
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-wizard-modal');
          return;
        }
      });

      document.addEventListener('dblclick', (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target) return;
        if (target.closest('#conn-wiz-step-1 .wizard-card') && wiz.step === 1 && (wiz.presetId || wiz.customKind)) {
          wiz.step = wiz.skipStep2 ? 3 : 2;
          renderWizardStep(true);
        }
      });

      document.addEventListener('keydown', (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target) return;
        const radio = target.closest('#conn-wizard-modal [role="radiogroup"] [role="radio"]');
        if (radio && ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(ev.key)) {
          const group = radio.closest('[role="radiogroup"]');
          const radios = group ? Array.from(group.querySelectorAll('[role="radio"]:not(.hidden)')) : [];
          const idx = radios.indexOf(radio);
          if (idx !== -1 && radios.length > 1) {
            ev.preventDefault();
            let nextIdx = idx;
            if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') nextIdx = (idx + 1) % radios.length;
            else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') nextIdx = (idx - 1 + radios.length) % radios.length;
            else if (ev.key === 'Home') nextIdx = 0;
            else if (ev.key === 'End') nextIdx = radios.length - 1;
            const nextRadio = radios[nextIdx];
            if (nextRadio instanceof HTMLElement) {
              nextRadio.click();
              const liveRadio = group ? group.querySelector('[role="radio"][aria-checked="true"]') : nextRadio;
              if (liveRadio instanceof HTMLElement) liveRadio.focus();
            }
          }
          return;
        }
        if (ev.key !== 'Enter') return;
        const card = target.closest('#conn-wiz-step-1 .wizard-card');
        if (card && card.classList.contains('is-selected') && wiz.step === 1 && (wiz.presetId || wiz.customKind)) {
          ev.preventDefault();
          wiz.step = wiz.skipStep2 ? 3 : 2;
          renderWizardStep(true);
        }
      });

      window.lmcpConnectorWizard = {
        openNew: () => {
          let pref = 'wizard';
          try {
            pref = window.localStorage.getItem(ADD_MODE_KEY) || 'wizard';
          } catch {}
          if (pref === 'advanced') {
            if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.resetForm();
            if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
            return;
          }
          resetWizard();
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-wizard-modal');
        },
        openWithPreset: (presetId) => {
          resetWizard();
          const pid = String(presetId || '').trim().toLowerCase();
          const preset = (getMeta().presets || []).find((p) => p && p.id === pid);
          if (preset) {
            wiz.mode = 'preset';
            wiz.presetId = pid;
            wiz.customKind = '';
            wiz.kind = preset.kind || 'rest';
            const types = Array.isArray(preset.authTypes) ? preset.authTypes : ['none'];
            const defaultType = types[0] || 'none';
            wiz.authType = defaultType === 'webhook' ? 'none' : defaultType;
            wiz.oauthGrant = (preset.oauth2 && preset.oauth2.grant) || 'authorization_code';
            wiz.skipStep2 = types.length <= 1;
            wiz.step = wiz.skipStep2 ? 3 : 2;
            renderWizardStep(false);
          }
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-wizard-modal');
        },
        resetWizard,
        getState: () => ({ ...wiz }),
        openCredModalNew,
        openCredModalEdit,
        saveCredModal,
      };

      window.addEventListener('lmcp:view-refreshed', bindWizardEvents);
      bindWizardEvents();
    })();
  </script>`;
}
