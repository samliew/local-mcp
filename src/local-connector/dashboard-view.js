// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local Connector` (`/connector`).
 *
 * Follows `AGENTS.md` Section 7 and `Local Download` UI/naming conventions:
 * - Zero inline `<style>` tags (all styles live in `src/shared/css/common.scss`).
 * - Security Posture card first in Overview, primary Connections widget before Security Settings.
 * - Write-only `type="password"` secret inputs (never echo stored secret values).
 * - Client widgets listen to `lmcp:view-refreshed` and show error toasts on every failed `fetch()`.
 */
import { ICONS, renderSwitchHtml } from '../shared/dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderFormModalHtml,
  renderModalTabsHtml,
  renderOpenApiToggleHtml,
  renderToolsetProfileControlHtml,
  renderReopenSetupButton,
  renderSecurityPostureCardHtml,
  renderServiceClientScript,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderTelemetrySparklineHtml,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';
import {
  DEFAULT_CONNECTOR_SETTINGS,
  mergeConnectorSettings,
  resolvePageSetupDismissed,
} from '../shared/settings-store.js';
import { GOOGLE_SCOPE_PRESETS, listConnectorPresets } from './presets.js';
import {
  renderConnectorWizardModalHtml,
  renderConnectorWizardScript,
  renderCredentialsProfileModalHtml,
} from './wizard-view.js';

/**
 * Renders SSR rows for the Connections table.
 *
 * @param {Array<Record<string, unknown>>} connections
 * @param {boolean} [isSameMachine]
 * @returns {string}
 */
function renderConnectionRowsHtml(connections, isSameMachine = true) {
  const list = Array.isArray(connections) ? connections : [];
  if (list.length === 0) {
    return renderEmptyTableRowHtml(
      6,
      'No connections configured yet. Click + Add Connection above or pick one from Built-in Presets.'
    );
  }
  return list
    .map((c) => {
      const id = String(c.id || '');
      const name = String(c.name || id);
      const kind = String(c.kind || 'rest');
      const preset = String(c.presetId || 'custom');
      const enabled = c.enabled !== false;
      const approval = String(c.requireApproval || 'writes');
      const auth = /** @type {Record<string, unknown>} */ (c.auth || { type: 'none' });
      const authType = String(auth.type || 'none');
      const oauth2Cfg = /** @type {Record<string, unknown>} */ (auth.oauth2 || {});
      const secretsCfg = /** @type {Record<string, boolean>} */ (c.secretsConfigured || {});
      const hasSecret = Object.keys(secretsCfg).length > 0;
      const oauthConnected = Boolean(c.oauthConnected);
      const health = /** @type {Record<string, unknown>} */ (c.health || {});
      const lastTestOk = health.lastTestOk;
      const healthPill =
        lastTestOk === true
          ? `<span class="pill ok" data-tooltip="Last connectivity test succeeded.">Healthy</span>`
          : lastTestOk === false
            ? `<span class="pill err" title="${escapeHtml(String(health.lastError || 'Test failed'))}">Failing</span>`
            : `<span class="muted">Untested</span>`;

      let authLabel = authType;
      if (kind === 'webhook') {
        authLabel = c.webhookUrlMasked ? `webhook (${String(c.webhookUrlMasked)})` : 'webhook (not set)';
      } else if (authType === 'oauth2') {
        authLabel = oauthConnected ? 'oauth2 (connected)' : hasSecret ? 'oauth2 (ready)' : 'oauth2 (no client secret)';
      } else if (authType !== 'none') {
        authLabel = hasSecret ? `${authType} (configured)` : `${authType} (missing secret)`;
      }

      const actionsCount = Array.isArray(c.actions) ? c.actions.length : 0;
      const approvalTooltip =
        approval === 'always'
          ? 'Every request on this connection requires operator approval.'
          : 'Requests on this connection run without approval prompts.';

      return `<tr>
        <td class="col-name">
          <div><strong>${escapeHtml(name)}</strong> <span class="mono muted">${escapeHtml(id)}</span></div>
          <div class="meta mono mono-url">${escapeHtml(kind === 'webhook' ? String(c.webhookUrlMasked || 'Webhook') : String(c.baseUrl || ''))}${Array.isArray(c.allowedOrigins) && c.allowedOrigins.length > 0 ? ` <span class="pill" data-tooltip="Additional allowed HTTPS origins for redirects and requests.">+${c.allowedOrigins.length} origins</span>` : ''}</div>
        </td>
        <td class="nowrap muted mono">${escapeHtml(preset)} · ${escapeHtml(kind)}</td>
        <td class="mono">${escapeHtml(authLabel)}</td>
        <td class="col-badges">
          <div class="chip-wrap">
            ${enabled ? `<span class="pill ok" data-conn-status="${escapeHtml(id)}" data-tooltip="Connection is active and callable by MCP tools.">Enabled</span>` : `<span class="pill" data-conn-status="${escapeHtml(id)}" data-tooltip="Connection is paused and cannot be called.">Disabled</span>`}
            ${approval && approval !== 'writes' ? `<span class="pill" data-tooltip="${approvalTooltip}">${escapeHtml(approval)}</span>` : ''}
            ${actionsCount > 0 ? `<span class="pill" data-tooltip="${actionsCount} saved action template${actionsCount === 1 ? '' : 's'} configured.">${actionsCount} act</span>` : ''}
            ${/** @type {any} */ (c.circuit)?.state === 'open' ? `<span class="pill err" data-tooltip="Circuit breaker open — failing fast to protect upstream.">Circuit OPEN</span>` : /** @type {any} */ (c.circuit)?.state === 'half_open' ? `<span class="pill warn" data-tooltip="Circuit breaker half-open — probing upstream recovery.">Circuit HALF-OPEN</span>` : ''}
          </div>
        </td>
        <td class="nowrap">${healthPill}</td>
        <td class="text-right nowrap">
          <div class="row-actions">
            <button type="button" class="btn btn-icon" data-action="conn-test" data-conn-id="${escapeHtml(id)}" aria-label="Test ${escapeHtml(name)}" data-tooltip="Test connectivity">${ICONS.zap}</button>
            ${kind === 'rest' || kind === 'graphql' ? `<button type="button" class="btn btn-sm" data-action="conn-open-playground" data-conn-id="${escapeHtml(id)}" aria-label="Playground for ${escapeHtml(name)}" data-tooltip="Open Request Playground">Playground</button>` : ''}
            ${
              authType === 'oauth2' && oauth2Cfg.grant !== 'client_credentials' && oauth2Cfg.grant !== 'jwt_bearer'
                ? oauthConnected
                  ? `<button type="button" class="btn btn-sm warn" data-action="conn-oauth-disconnect" data-conn-id="${escapeHtml(id)}">Disconnect</button>`
                  : isSameMachine
                    ? `<button type="button" class="btn btn-sm primary" data-action="conn-oauth-connect" data-conn-id="${escapeHtml(id)}">Connect</button>`
                    : `<button type="button" class="btn btn-sm" disabled aria-disabled="true" data-loopback-locked="true" data-tooltip="OAuth connection must be started from the same machine.">Connect</button>`
                : ''
            }
            ${kind !== 'mcp-stdio' ? `<button type="button" class="btn btn-sm" data-action="conn-open-secrets" data-conn-id="${escapeHtml(id)}" aria-label="Secrets for ${escapeHtml(name)}" data-tooltip="Update credentials">Secrets</button>` : ''}
            ${!c.credentialId && kind !== 'webhook' && kind !== 'mcp-stdio' && authType !== 'none' ? `<button type="button" class="btn btn-sm" data-action="conn-cred-copy-from" data-conn-id="${escapeHtml(id)}" aria-label="Share auth from ${escapeHtml(name)}" data-tooltip="Copy credentials to a Shared Credential Profile">Share Auth</button>` : ''}
            <button type="button" class="btn btn-sm" data-action="conn-open-actions" data-conn-id="${escapeHtml(id)}" aria-label="Saved actions for ${escapeHtml(name)}" data-tooltip="Manage saved actions">Actions</button>
            <button type="button" class="btn btn-icon" data-action="conn-edit" data-conn-id="${escapeHtml(id)}" aria-label="Edit ${escapeHtml(name)}" data-tooltip="Edit connection">${ICONS.pencil}</button>
            <button type="button" class="btn btn-icon${enabled ? ' btn-danger-hover' : ''}" data-action="conn-toggle" data-conn-id="${escapeHtml(id)}" data-conn-name="${escapeHtml(name)}" data-enabled="${enabled ? 'false' : 'true'}" aria-pressed="${enabled ? 'true' : 'false'}" aria-label="${enabled ? 'Disable' : 'Enable'} ${escapeHtml(name)}" data-tooltip="${enabled ? 'Disable connection' : 'Enable connection'}">${ICONS.power}</button>
            <button type="button" class="btn btn-icon btn-danger-hover" data-action="conn-delete" data-conn-id="${escapeHtml(id)}" data-conn-name="${escapeHtml(name)}" aria-label="Delete ${escapeHtml(name)}" data-tooltip="Delete connection">${ICONS.trash}</button>
          </div>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * Renders client-side interactive logic for Local Connector (CRUD, secrets, actions, presets, OAuth).
 *
 * @param {{ connections: Array<Record<string, unknown>>, presets: Array<Record<string, unknown>>, dashboardBaseUrl: string }} opts
 * @returns {string}
 */
function renderConnectorWidgetsScript(opts) {
  const initialJson = JSON.stringify({
    connections: opts.connections ?? [],
    presets: opts.presets ?? [],
    dashboardBaseUrl: opts.dashboardBaseUrl || 'http://127.0.0.1:8933',
  }).replace(/</g, '\\u003c');

  return `<script>
    (function () {
      let connState = ${initialJson};

      function syncConnMetaFromDom() {
        const el = document.getElementById('connector-page-meta');
        if (!el || !el.textContent) return;
        try {
          const parsed = JSON.parse(el.textContent);
          if (parsed && typeof parsed === 'object') {
            connState = parsed;
          }
        } catch {}
      }

      function toast(msg, type) {
        if (typeof window.showToast === 'function') {
          window.showToast(msg, type ? { type } : undefined);
        }
      }

      function activateEditorTab(tabId, focusTab) {
        const root = document.querySelector('[data-lmcp-tabs-root="conn-editor"]');
        if (!root) return;
        const buttons = Array.from(root.querySelectorAll('[role="tab"]'));
        const panels = Array.from(root.querySelectorAll('[role="tabpanel"]'));
        buttons.forEach((b) => {
          const isTarget = b.getAttribute('data-lmcp-tab') === tabId;
          b.setAttribute('aria-selected', isTarget ? 'true' : 'false');
          b.setAttribute('tabindex', isTarget ? '0' : '-1');
          if (isTarget && focusTab && b instanceof HTMLElement) b.focus();
        });
        panels.forEach((p) => {
          const isTarget = p.id === tabId;
          if (isTarget) p.removeAttribute('hidden');
          else p.setAttribute('hidden', '');
        });
      }

      function clearEditorTabErrors() {
        document.querySelectorAll('[data-tab-error-dot]').forEach((dot) => dot.classList.add('hidden'));
      }

      function markFieldTabError(fieldId) {
        clearEditorTabErrors();
        if (!fieldId) return;
        const field = document.getElementById(fieldId);
        const panel = field ? field.closest('[role="tabpanel"]') : null;
        if (panel && panel.id) {
          activateEditorTab(panel.id, false);
          const dot = document.querySelector('[data-tab-error-dot="' + panel.id + '"]');
          if (dot) dot.classList.remove('hidden');
        }
      }

      function updateSecretsModalScope(connId) {
        const id = String(connId || '').trim().toLowerCase();
        const conn = (connState.connections || []).find((c) => c.id === id);
        const show = (elId, visible) => {
          const el = document.getElementById(elId);
          if (el) el.classList.toggle('hidden', !visible);
        };
        if (!conn) {
          show('conn-secret-field-token', true);
          show('conn-secret-field-webhook', true);
          show('conn-secret-field-webhook-secret', true);
          show('conn-secret-field-basic', true);
          show('conn-secret-field-oauth', true);
          show('conn-secret-field-jwt', true);
          return;
        }
        const kind = String(conn.kind || 'rest');
        const authType = String((conn.auth && conn.auth.type) || 'none');
        const grant = String((conn.auth && conn.auth.oauth2 && conn.auth.oauth2.grant) || 'authorization_code');
        show('conn-secret-field-token', kind !== 'webhook' && kind !== 'mcp-stdio' && (authType === 'bearer' || authType === 'apiKey'));
        show('conn-secret-field-webhook', kind === 'webhook');
        show('conn-secret-field-webhook-secret', kind !== 'mcp-stdio');
        show('conn-secret-field-basic', kind !== 'webhook' && kind !== 'mcp-stdio' && authType === 'basic');
        show('conn-secret-field-oauth', kind !== 'webhook' && kind !== 'mcp-stdio' && authType === 'oauth2' && grant !== 'jwt_bearer');
        show('conn-secret-field-jwt', kind !== 'webhook' && kind !== 'mcp-stdio' && authType === 'oauth2' && grant === 'jwt_bearer');
        const hint = document.getElementById('conn-secret-hint');
        if (hint) {
          const hasSecret = Boolean(conn.secretsConfigured && Object.keys(conn.secretsConfigured).length > 0);
          hint.textContent = hasSecret
            ? 'Credentials are configured for "' + conn.id + '" (' + (kind === 'webhook' ? 'webhook' : authType) + '). Enter new values only to replace them.'
            : 'No credentials stored yet for "' + conn.id + '" (' + (kind === 'webhook' ? 'webhook' : authType) + ').';
        }
      }

      function populatePlaygroundModal(connId) {
        syncConnMetaFromDom();
        const sel = document.getElementById('conn-pg-conn-id');
        if (sel instanceof HTMLSelectElement) {
          const apiConns = (connState.connections || []).filter((c) => c.kind === 'rest' || c.kind === 'graphql');
          sel.innerHTML = apiConns.length
            ? apiConns.map((c) => '<option value="' + window.escapeHtml(c.id) + '">' + window.escapeHtml(c.name || c.id) + ' (' + window.escapeHtml(c.id) + ')</option>').join('')
            : '<option value="">No REST/GraphQL connections</option>';
          if (connId) sel.value = connId;
        }
        const out = document.getElementById('conn-playground-output');
        if (out) out.textContent = 'Click "Dry-Run Policy" (zero network calls) or "Send Test Request" to inspect the result.';
        setModalError('conn-playground-error', '');
      }

      function setModalError(errorElId, msg) {
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(errorElId, msg);
      }

      function clearSecretFields() {
        [
          'conn-secret-id',
          'conn-secret-token',
          'conn-secret-webhook-url',
          'conn-secret-webhook-secret',
          'conn-secret-username',
          'conn-secret-password',
          'conn-secret-client-secret',
          'conn-secret-sa-json',
        ].forEach((fid) => {
          const el = document.getElementById(fid);
          if (el && 'value' in el) el.value = '';
        });
        const secretHint = document.getElementById('conn-secret-hint');
        if (secretHint) {
          secretHint.textContent = 'Select a connection ID to set or replace credentials. Stored values are never displayed.';
        }
        setModalError('conn-secrets-error', '');
      }

      function renderActionsList(connId) {
        syncConnMetaFromDom();
        const box = document.getElementById('conn-actions-list');
        if (!box) return;
        const cleanId = String(connId || '').trim().toLowerCase();
        const conn = (connState.connections || []).find((c) => c.id === cleanId);
        const actions = conn && Array.isArray(conn.actions) ? conn.actions : [];
        if (!cleanId) {
          box.innerHTML = '<div class="field-desc">Enter or select a Connection ID to view its saved actions.</div>';
          return;
        }
        if (actions.length === 0) {
          box.innerHTML = '<div class="field-desc">No saved actions configured for <code>' + window.escapeHtml(cleanId) + '</code> yet.</div>';
          return;
        }
        box.innerHTML = '<div class="field-desc mb-6">Click a saved action to load it into the editor:</div><div class="chip-wrap">' +
          actions.map((a) =>
            '<button type="button" class="btn btn-sm" data-action="conn-action-pick" data-conn-id="' +
            window.escapeHtml(cleanId) + '" data-action-id="' + window.escapeHtml(String(a.id || '')) +
            '"><span class="mono">' + window.escapeHtml(String(a.method || 'GET')) + ' ' +
            window.escapeHtml(String(a.id || '')) + '</span></button>'
          ).join('') + '</div>';
      }

      let pendingActionExtras = null;
      function clearActionFields() {
        pendingActionExtras = null;
        [
          'conn-action-conn-id',
          'conn-action-id',
          'conn-action-name',
          'conn-action-path',
          'conn-action-desc',
        ].forEach((fid) => {
          const el = document.getElementById(fid);
          if (el && 'value' in el) el.value = '';
        });
        const methodEl = document.getElementById('conn-action-method');
        if (methodEl && 'value' in methodEl) methodEl.value = 'GET';
        renderActionsList('');
        setModalError('conn-actions-error', '');
      }

      function updateInboundWebhookUrl(connId) {
        const el = document.getElementById('conn-inbound-webhook-url');
        if (!el || !('value' in el)) return;
        const cleanId = String(connId || '').trim().toLowerCase();
        const origin = (connState && connState.publicOrigin) || (connState && connState.dashboardBaseUrl) || window.location.origin;
        el.value = cleanId ? 'POST ' + String(origin).replace(/\\/+$/, '') + '/connector/hook/' + encodeURIComponent(cleanId) : '';
      }
      function bindEditorTabs() {
        const tablist = document.querySelector('[data-lmcp-tablist="conn-editor"]');
        if (!tablist || connCloseBound.has(tablist)) return;
        connCloseBound.add(tablist);
        tablist.addEventListener('click', (ev) => {
          const btn = ev.target instanceof Element ? ev.target.closest('[role="tab"]') : null;
          if (!btn) return;
          const tid = btn.getAttribute('data-lmcp-tab');
          if (tid) activateEditorTab(tid, true);
        });
        tablist.addEventListener('keydown', (ev) => {
          if (!(ev instanceof KeyboardEvent)) return;
          const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
          if (!tabs.length) return;
          const curIdx = tabs.indexOf(document.activeElement);
          if (curIdx === -1) return;
          let nextIdx = curIdx;
          if (ev.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabs.length;
          else if (ev.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabs.length) % tabs.length;
          else if (ev.key === 'Home') nextIdx = 0;
          else if (ev.key === 'End') nextIdx = tabs.length - 1;
          else return;
          ev.preventDefault();
          const nextTab = tabs[nextIdx];
          const tid = nextTab && nextTab.getAttribute('data-lmcp-tab');
          if (tid) activateEditorTab(tid, true);
        });
      }
      function populateConnectionForm(conn) {
        const setVal = (id, val) => {
          const el = document.getElementById(id);
          if (el && 'value' in el) el.value = val ?? '';
        };
        const setChk = (id, val) => {
          const el = document.getElementById(id);
          if (el && 'checked' in el) el.checked = Boolean(val);
        };
        const idEl = document.getElementById('conn-id');
        setModalError('conn-editor-error', '');
        if (!conn) {
          if (idEl instanceof HTMLInputElement) {
            idEl.disabled = false;
            idEl.removeAttribute('title');
          }
          setVal('conn-id', '');
          setVal('conn-name', '');
          setVal('conn-preset', 'custom');
          setVal('conn-kind', 'rest');
          setVal('conn-base-url', '');
          setVal('conn-graphql-path', '');
          setVal('conn-webhook-format', 'generic');
          setVal('conn-credential-id', conn && conn.credentialId ? conn.credentialId : '');
        setVal('conn-auth-type', 'bearer');
          setVal('conn-apikey-in', 'header');
          setVal('conn-apikey-name', 'X-API-Key');
          setVal('conn-apikey-prefix', '');
          setVal('conn-oauth-grant', 'authorization_code');
          setVal('conn-oauth-client-id', '');
          setVal('conn-oauth-auth-url', '');
          setVal('conn-oauth-token-url', '');
          setVal('conn-oauth-scopes', '');
          setVal('conn-oauth-token-auth', 'client_secret_post');
          setVal('conn-oauth-sa-email', '');
          setVal('conn-oauth-subject', '');
          setVal('conn-allowed-origins', '');
          updateInboundWebhookUrl('');
          setVal('conn-allowlist', '');
          setVal('conn-approval', 'writes');
          setVal('conn-rate-limit', '60');
          setChk('conn-cache-enabled', false);
          setVal('conn-cache-ttl', '60000');
          setVal('conn-cache-max-entries', '100');
          setVal('conn-cache-max-bytes', '262144');
          setChk('conn-cache-respect', true);
          setChk('conn-cb-enabled', true);
          setVal('conn-cb-threshold', '5');
          setVal('conn-cb-open-ms', '30000');
          setChk('conn-idemp-auto', false);
          setVal('conn-idemp-header', 'Idempotency-Key');
          setVal('conn-default-headers', '');
          setVal('conn-notes', '');
          setVal('conn-mcp-command', '');
          setVal('conn-mcp-args', '');
          setVal('conn-mcp-cwd', '');
          setVal('conn-mcp-tool-prefix', '');
          setChk('conn-mcp-expose-direct', true);
          setVal('conn-mcp-readonly-tools', '');
          setChk('conn-mcp-trust-annotations', false);
          setVal('conn-mcp-allowlist', '');
          setVal('conn-mcp-blocklist', '');
          setVal('conn-mcp-max-tools', '50');
          setVal('conn-mcp-timeout', '30000');
          setChk('conn-readonly', false);
          setChk('conn-allow-remote-mcp', false);
          setChk('conn-allow-private', false);
          setChk('conn-enabled', true);
          clearSecretFields();
          clearActionFields();
          clearEditorTabErrors();
          bindEditorTabs();
          activateEditorTab('conn-tab-general', false);
          updateAuthVisibility();
          return;
        }
        const auth = conn.auth || { type: 'none' };
        const apiKeyCfg = auth.apiKey || {};
        const oauth2Cfg = auth.oauth2 || {};
        if (idEl instanceof HTMLInputElement) {
          idEl.disabled = true;
          idEl.setAttribute('title', 'Connection ID cannot be changed after creation.');
        }
        setVal('conn-id', conn.id || '');
        setVal('conn-name', conn.name || '');
        setVal('conn-preset', conn.presetId || 'custom');
        setVal('conn-kind', conn.kind || 'rest');
        setVal('conn-base-url', conn.baseUrl || '');
        setVal('conn-graphql-path', conn.graphqlPath || '');
        setVal('conn-webhook-format', conn.webhookTemplateType || 'generic');
        setVal('conn-credential-id', conn.credentialId || '');
        setVal('conn-auth-type', auth.type || 'none');
        setVal('conn-apikey-in', apiKeyCfg.in || 'header');
        setVal('conn-apikey-name', apiKeyCfg.name || 'X-API-Key');
        setVal('conn-apikey-prefix', apiKeyCfg.prefix || '');
        setVal('conn-oauth-grant', oauth2Cfg.grant || 'authorization_code');
        setVal('conn-oauth-client-id', oauth2Cfg.clientId || '');
        setVal('conn-oauth-auth-url', oauth2Cfg.authorizeUrl || '');
        setVal('conn-oauth-token-url', oauth2Cfg.tokenUrl || '');
        setVal('conn-oauth-scopes', Array.isArray(oauth2Cfg.scopes) ? oauth2Cfg.scopes.join(', ') : '');
        setVal('conn-oauth-token-auth', oauth2Cfg.tokenAuthMethod || 'client_secret_post');
        setVal('conn-oauth-sa-email', oauth2Cfg.serviceAccountEmail || '');
        setVal('conn-oauth-subject', oauth2Cfg.subject || '');
        setVal('conn-allowed-origins', Array.isArray(conn.allowedOrigins) ? conn.allowedOrigins.join('\\n') : '');
        updateInboundWebhookUrl(conn.id || '');
        setVal('conn-allowlist', Array.isArray(conn.pathAllowlist) ? conn.pathAllowlist.join('\\n') : '');
        setVal('conn-approval', conn.requireApproval || 'writes');
        setVal('conn-rate-limit', String(conn.rateLimitPerMin || 60));
        const hc = conn.httpCache || {};
        setChk('conn-cache-enabled', Boolean(hc.enabled));
        setVal('conn-cache-ttl', String(hc.ttlMs || 60000));
        setVal('conn-cache-max-entries', String(hc.maxEntries || 100));
        setVal('conn-cache-max-bytes', String(hc.maxEntryBytes || 262144));
        setChk('conn-cache-respect', hc.respectCacheControl !== false);
        const cb = conn.circuitBreaker || {};
        setChk('conn-cb-enabled', cb.enabled !== false);
        setVal('conn-cb-threshold', String(cb.failureThreshold || 5));
        setVal('conn-cb-open-ms', String(cb.openDurationMs || 30000));
        const idemp = conn.idempotency || {};
        setChk('conn-idemp-auto', Boolean(idemp.autoHeader));
        setVal('conn-idemp-header', idemp.headerName || 'Idempotency-Key');
        const dh = conn.defaultHeaders && typeof conn.defaultHeaders === 'object' ? conn.defaultHeaders : {};
        setVal('conn-default-headers', Object.keys(dh).length > 0 ? JSON.stringify(dh, null, 2) : '');
        setVal('conn-notes', conn.notes || '');
        setVal('conn-mcp-command', conn.command || '');
        setVal('conn-mcp-args', Array.isArray(conn.args) ? conn.args.join('\\n') : '');
        setVal('conn-mcp-cwd', conn.cwd || '');
        setVal('conn-mcp-tool-prefix', conn.toolPrefix || '');
        setChk('conn-mcp-expose-direct', conn.exposeToolsDirectly !== false);
        setVal('conn-mcp-readonly-tools', Array.isArray(conn.readOnlyTools) ? conn.readOnlyTools.join(', ') : '');
        setChk('conn-mcp-trust-annotations', Boolean(conn.trustUpstreamAnnotations));
        setVal('conn-mcp-allowlist', Array.isArray(conn.allowedTools) ? conn.allowedTools.join(', ') : '');
        setVal('conn-mcp-blocklist', Array.isArray(conn.blockedTools) ? conn.blockedTools.join(', ') : '');
        setVal('conn-mcp-max-tools', String(conn.maxTools || 50));
        setVal('conn-mcp-timeout', String(conn.requestTimeoutMs || 30000));
        setChk('conn-readonly', Boolean(conn.readOnly));
        setChk('conn-allow-remote-mcp', Boolean(conn.allowRemoteMcp));
        setChk('conn-allow-private', Boolean(conn.allowPrivate));
        setChk('conn-enabled', conn.enabled !== false);
        clearSecretFields();
        clearActionFields();
        setVal('conn-secret-id', conn.id || '');
        setVal('conn-action-conn-id', conn.id || '');
        const secretHint = document.getElementById('conn-secret-hint');
        const hasSecret = Boolean(conn.secretsConfigured && Object.keys(conn.secretsConfigured).length > 0);
        if (secretHint) {
          secretHint.textContent = hasSecret
            ? 'Credentials are configured for "' + conn.id + '". Enter new values only to replace them.'
            : 'No credentials stored yet for "' + conn.id + '".';
        }
        clearEditorTabErrors();
        activateEditorTab('conn-tab-general', false);
        updateSecretsModalScope(conn.id || '');
        const secretIdEl = document.getElementById('conn-secret-id');
        if (secretIdEl) {
          secretIdEl.oninput = () => updateSecretsModalScope(secretIdEl.value);
        }
        bindEditorTabs();
        updateAuthVisibility();
      }

      function applyPresetToForm(presetId) {
        const preset = (connState.presets || []).find((p) => p.id === presetId);
        if (!preset) return;
        populateConnectionForm(null);
        const setVal = (id, val) => {
          const el = document.getElementById(id);
          if (el && 'value' in el) el.value = val ?? '';
        };
        setVal('conn-id', preset.id);
        setVal('conn-name', preset.name);
        setVal('conn-preset', preset.id);
        setVal('conn-kind', preset.kind || 'rest');
        setVal('conn-base-url', preset.baseUrl || '');
        setVal('conn-allowed-origins', Array.isArray(preset.allowedOrigins) ? preset.allowedOrigins.join('\\n') : '');
        updateInboundWebhookUrl(preset.id || '');
        setVal('conn-graphql-path', preset.graphqlPath || '');
        setVal('conn-webhook-format', preset.webhookTemplateType || 'generic');
        const defaultType = (preset.authTypes && preset.authTypes[0]) || 'none';
        setVal('conn-auth-type', defaultType === 'webhook' ? 'none' : defaultType);
        if (defaultType === 'apiKey' && preset.apiKey) {
          setVal('conn-apikey-in', preset.apiKey.in || 'header');
          setVal('conn-apikey-name', preset.apiKey.name || 'X-API-Key');
          setVal('conn-apikey-prefix', preset.apiKey.prefix || '');
        }
        if (defaultType === 'oauth2' && preset.oauth2) {
          setVal('conn-oauth-grant', preset.oauth2.grant || 'authorization_code');
          setVal('conn-oauth-auth-url', preset.oauth2.authorizeUrl || '');
          setVal('conn-oauth-token-url', preset.oauth2.tokenUrl || '');
          setVal('conn-oauth-scopes', Array.isArray(preset.oauth2.scopes) ? preset.oauth2.scopes.join(', ') : '');
          setVal('conn-oauth-token-auth', preset.oauth2.tokenAuthMethod || 'client_secret_post');
        }
        if (preset.defaultHeaders && typeof preset.defaultHeaders === 'object' && Object.keys(preset.defaultHeaders).length > 0) {
          setVal('conn-default-headers', JSON.stringify(preset.defaultHeaders, null, 2));
        }
        updateAuthVisibility();
        toast('Loaded preset: ' + preset.name);
      }

      function updateAuthVisibility() {
        const kindEl = document.getElementById('conn-kind');
        const authEl = document.getElementById('conn-auth-type');
        const kind = kindEl && 'value' in kindEl ? String(kindEl.value) : 'rest';
        const authType = authEl && 'value' in authEl ? String(authEl.value) : 'none';
        const show = (id, visible) => {
          const el = document.getElementById(id);
          if (el) el.classList.toggle('hidden', !visible);
        };
        const isMcpStdio = kind === 'mcp-stdio';
        const isMcp = isMcpStdio || kind === 'mcp-http';
        const isApi = kind !== 'webhook' && !isMcpStdio;
        show('conn-api-fields', isApi);
        show('conn-mcp-stdio-fields', isMcpStdio);
        show('conn-mcp-filter-fields', isMcp);
        show('conn-mcp-federation-fields', isMcp);
        show('conn-webhook-fields', kind === 'webhook');
        show('conn-auth-unused-note', !isApi);
        show('conn-cred-source-slot', isApi);
        show('conn-auth-type-slot', isApi);
        show('conn-apikey-fields', isApi && authType === 'apiKey');
        show('conn-oauth-fields', isApi && authType === 'oauth2');
        const grantEl = document.getElementById('conn-oauth-grant');
        const grantVal = grantEl && 'value' in grantEl ? String(grantEl.value) : 'authorization_code';
        show('conn-jwt-slot', isApi && authType === 'oauth2' && grantVal === 'jwt_bearer');
      }

      const connCloseBound = new WeakSet();
      function bindFormListeners() {
        syncConnMetaFromDom();
        const kindEl = document.getElementById('conn-kind');
        const authEl = document.getElementById('conn-auth-type');
        if (kindEl) kindEl.onchange = updateAuthVisibility;
        if (authEl) authEl.onchange = updateAuthVisibility;
        const grantEl = document.getElementById('conn-oauth-grant');
        if (grantEl) grantEl.onchange = updateAuthVisibility;
        const actionConnEl = document.getElementById('conn-action-conn-id');
        if (actionConnEl) {
          actionConnEl.oninput = () => renderActionsList(actionConnEl.value);
        }
        const editorModal = document.getElementById('conn-editor-modal');
        if (editorModal && !connCloseBound.has(editorModal)) {
          connCloseBound.add(editorModal);
          editorModal.addEventListener('close', () => {
            setModalError('conn-editor-error', '');
          });
        }
        const secretsModal = document.getElementById('conn-secrets-modal');
        if (secretsModal && !connCloseBound.has(secretsModal)) {
          connCloseBound.add(secretsModal);
          secretsModal.addEventListener('close', () => {
            clearSecretFields();
          });
        }
        const actionsModal = document.getElementById('conn-actions-modal');
        if (actionsModal && !connCloseBound.has(actionsModal)) {
          connCloseBound.add(actionsModal);
          actionsModal.addEventListener('close', () => {
            setModalError('conn-actions-error', '');
          });
        }
        updateAuthVisibility();
      }

      const handleModalInputClear = (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement) || !target.closest) return;
        if (target.closest('#conn-editor-modal')) setModalError('conn-editor-error', '');
        if (target.closest('#conn-secrets-modal')) setModalError('conn-secrets-error', '');
        if (target.closest('#conn-actions-modal')) setModalError('conn-actions-error', '');
      };
      document.addEventListener('input', handleModalInputClear);
      document.addEventListener('change', handleModalInputClear);

      window.lmcpConnectorHelpers = {
        populateById: (id) => {
          syncConnMetaFromDom();
          const conn = (connState.connections || []).find((c) => c.id === id);
          if (conn) {
            populateConnectionForm(conn);
          } else {
            populateConnectionForm(null);
          }
        },
        resetForm: () => populateConnectionForm(null),
        applyPreset: applyPresetToForm,
        clearSecretFields,
        clearActionFields,
        renderActionsList,
        setPendingActionExtras: (extras) => { pendingActionExtras = extras; },
        getPendingActionExtras: () => pendingActionExtras,
        setModalError,
        activateEditorTab,
        clearEditorTabErrors,
        markFieldTabError,
        updateSecretsModalScope,
        populatePlaygroundModal,
      };

      window.addEventListener('lmcp:view-refreshed', bindFormListeners);
      bindFormListeners();

      // Handle URL query params (?edit=<id>, ?connect=<id>, ?oauth=ok|error)
      try {
        const params = new URLSearchParams(window.location.search);
        const editId = params.get('edit');
        if (editId) {
          window.lmcpConnectorHelpers.populateById(editId);
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
        }
        const oauthStatus = params.get('oauth');
        const oauthId = params.get('id') || '';
        if (oauthStatus === 'ok') {
          toast('OAuth connected for "' + oauthId + '"', 'success');
        } else if (oauthStatus === 'error') {
          toast('OAuth failed: ' + (params.get('reason') || 'unknown error'), 'error');
        }
        if (oauthStatus || params.has('reason')) {
          params.delete('oauth');
          params.delete('reason');
          params.delete('id');
          const nextQs = params.toString();
          const nextUrl = window.location.pathname + (nextQs ? '?' + nextQs : '') + window.location.hash;
          window.history.replaceState({}, '', nextUrl);
        }
      } catch {}
    })();
  </script>`;
}

/**
 * Renders the full `/connector` HTML dashboard page.
 *
 * @param {Record<string, unknown>} state
 * @returns {string}
 */
export function renderConnectorDashboardView(state) {
  const connSettings = mergeConnectorSettings(
    /** @type {Partial<import('../shared/settings-store.js').ConnectorServiceSettings>} */ (
      state.connectorSettings ?? DEFAULT_CONNECTOR_SETTINGS
    )
  );
  const connections = /** @type {Array<Record<string, unknown>>} */ (state.connections ?? []);
  const federatedServers = /** @type {Array<Record<string, unknown>>} */ (
    Array.isArray(state.federatedServers) ? state.federatedServers : []
  );
  const presets = listConnectorPresets();
  const collapsed = /** @type {Record<string, boolean>} */ (state.collapsedSections ?? {});
  const userSettings =
    /** @type {{ dashboardSetupDismissed?: boolean, dashboardSetupDismissedPages?: Record<string, boolean> } | undefined} */ (
      state.userSettings
    );
  const setupDismissed = resolvePageSetupDismissed(userSettings, 'connector');
  const setupStepStates =
    /** @type {{ dashboardSetupSteps?: Record<string, 'pending' | 'done' | 'skipped'> } | undefined} */ (
      state.userSettings
    )?.dashboardSetupSteps ?? {};
  const serviceReadOnly = Boolean(connSettings.readOnly);
  const effectiveRo = Boolean(serviceReadOnly || state.readOnly || state.globalReadOnly);
  const svcEnabled = Boolean(state.enabled);
  const isPaused = Boolean(state.paused || /** @type {any} */ (state.proxy)?.paused);
  const svcStatusText = !svcEnabled
    ? 'DISABLED'
    : isPaused
      ? 'STOPPED'
      : state.state === 'running'
        ? 'RUNNING'
        : String(state.state || 'STOPPED').toUpperCase();
  const connSvcList = Array.isArray(state.services)
    ? /** @type {import('../shared/service-plugin.js').ServiceHealthStatus[]} */ (state.services)
    : [];
  const connSvc = connSvcList.find((sv) => sv.id === 'connector');
  const enabledCount = connections.filter((c) => c.enabled !== false).length;
  const healthyCount = connections.filter((c) => /** @type {any} */ (c.health)?.lastTestOk === true).length;
  const failingCount = connections.filter((c) => /** @type {any} */ (c.health)?.lastTestOk === false).length;
  const connHasIssue = Boolean(
    svcEnabled &&
    (state.state !== 'running' ||
      (connSvc && connSvc.state !== 'running') ||
      connSvc?.lastError ||
      state.lastError ||
      failingCount > 0)
  );
  const tel = /** @type {Record<string, any>} */ (state.telemetry ?? {});
  const dashboardBaseUrl = String(state.dashboardBaseUrl || 'http://127.0.0.1:8933').replace(/\/+$/, '');
  const redirectUri = `${dashboardBaseUrl}/connector/oauth/callback`;
  const tools = /** @type {Array<{ name: string, category?: string, readOnlyAllowed?: boolean, active?: boolean }>} */ (
    state.tools ?? []
  );
  const disabledTools = /** @type {string[]} */ (Array.isArray(state.disabledTools) ? state.disabledTools : []);
  const auditEntries = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(state.audit) ? state.audit : []);
  const extraTools =
    /** @type {Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }> | undefined} */ (
      Array.isArray(state.extraTools) ? state.extraTools : undefined
    );
  const taskAgent = /** @type {import('../shared/settings-store.js').TaskAgentSettings | undefined} */ (
    state.taskAgent
  );
  const agentProbe = /** @type {import('../shared/llm-providers.js').ProviderProbeSummary | null | undefined} */ (
    state.agent
  );
  const openApiUrl =
    state.urls && typeof state.urls === 'object' && typeof (/** @type {any} */ (state.urls).openApiUrl) === 'string'
      ? /** @type {any} */ (state.urls).openApiUrl
      : null;
  const availableCount = tools.filter((t) => t.active !== false).length;
  const isSameMachine = state.isLoopback !== undefined ? Boolean(state.isLoopback) : state.isSameMachine !== false;

  const webhookEvents = /** @type {Array<Record<string, any>>} */ (
    Array.isArray(/** @type {any} */ (state).webhookEvents) ? /** @type {any} */ (state).webhookEvents : []
  );
  const credentialProfiles = /** @type {Array<Record<string, any>>} */ (
    Array.isArray(/** @type {any} */ (state).credentialProfiles) ? /** @type {any} */ (state).credentialProfiles : []
  );
  const publicOrigin =
    typeof (/** @type {any} */ (state).publicOrigin) === 'string' && /** @type {any} */ (state).publicOrigin
      ? /** @type {any} */ (state).publicOrigin.replace(/\/+$/, '')
      : dashboardBaseUrl;

  const pageMetaJson = JSON.stringify({
    connections,
    presets,
    credentialProfiles,
    dashboardBaseUrl,
    publicOrigin,
  }).replace(/</g, '\\u003c');

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'connector');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'connector',
      setupDismissed,
      setupSteps: setupStepStates,
      subtitle: 'Connect authenticated REST/GraphQL APIs, OAuth 2.0 services, and outbound webhooks.',
      steps: [
        {
          id: 'connector-enable',
          title: '1. Enable Local Connector',
          descriptionHtml: 'Enable Local Connector in Overview below when you are ready to connect APIs or webhooks.',
          autoDone: svcEnabled,
        },
        {
          id: 'connector-add',
          title: '2. Add a Connection & Credentials',
          descriptionHtml:
            'Pick a preset (GitHub, Google, Notion, Slack, Discord, Zapier, Make, n8n, Airtable) or custom API, then save credentials in the write-only secret form.',
          links: [{ href: '#sec-connector-connections', label: 'Connections' }],
          autoDone: connections.length > 0,
        },
        {
          id: 'connector-test',
          title: '3. Test & Set Guardrails',
          descriptionHtml:
            'Click Test to verify auth, optionally define Saved Actions or path allowlists, and configure approval/read-only rules.',
          links: [{ href: '#sec-connector-security', label: 'Security Settings' }],
          autoDone: healthyCount > 0,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-connector-overview"${sectionOpenAttr(collapsed, 'sec-connector-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveRo,
              serviceReadOnly,
              globalReadOnly: Boolean(state.globalReadOnly),
              detailText: `Locked to API host • Blocks local & metadata URLs • Tools: ${availableCount}`,
              toggleTooltip: 'Toggle Read-Only mode for Local Connector (GET & GraphQL queries still work).',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'connector',
              serviceLabel: 'Local Connector',
              statusLabel: svcStatusText,
              statusClass: svcStatusText === 'RUNNING' ? 'status-ok' : svcStatusText === 'DISABLED' ? '' : 'status-err',
              running: svcStatusText === 'RUNNING',
              enabled: svcEnabled,
              hasIssue: connHasIssue,
              reloadTooltip: 'Reload Local Connector settings and connections.',
              restartTooltip: 'Fully stop and restart the Local Connector service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local Connector.',
            })}
            <div class="card overview-card">
              <h2>Connections</h2>
              <div class="metric">${enabledCount} / ${connections.length}</div>
              <div class="meta">Healthy: ${healthyCount} • Failing: ${failingCount} • OAuth Redirect: <span class="mono mono-url">${escapeHtml(redirectUri)}</span></div>
              <div class="controls">
                <a class="btn btn-sm" href="#sec-connector-connections">Manage Connections</a>
                <a class="btn btn-sm" href="#sec-connector-presets">Built-in Presets</a>
                <a class="btn btn-sm" href="#sec-connector-credentials">Credential Profiles</a>
                <a class="btn btn-sm" href="#sec-connector-security">Security Settings</a>
              </div>
            </div>
            ${renderExtraToolsCardHtml(extraTools)}
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-connector-telemetry',
      collapsedMap: collapsed,
      totalRequests: tel.totalRequests ?? 0,
      sampleCount: tel.sampleCount ?? 0,
      p50Ms: tel.p50Ms ?? 0,
      p95Ms: tel.p95Ms ?? 0,
      metrics: [
        { label: 'API / Webhook Calls', value: tel.apiCalls ?? 0 },
        { label: 'Writes Blocked', value: tel.writesBlocked ?? 0 },
        { label: 'Approvals Requested', value: tel.approvalsRequested ?? 0 },
        { label: 'OAuth Refreshes', value: tel.oauthRefreshes ?? 0 },
      ],
      topTools: tel.topTools,
    })}
    ${renderTelemetrySparklineHtml({
      id: 'connector-request-latency',
      title: 'API Latency',
      unit: ' ms',
      values: (Array.isArray(state.audit) ? state.audit : [])
        .map((a) => Number(/** @type {any} */ (a)?.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

    <div id="sec-connector-connections" class="card section">
      <details class="sec-details" data-section-id="sec-connector-connections"${sectionOpenAttr(collapsed, 'sec-connector-connections')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Connections &amp; Saved Actions (${connections.length})</span>
        </summary>
        <div class="sec-body">
          <script id="connector-page-meta" type="application/json">${pageMetaJson}</script>
          <div class="controls mb-10">
            <button type="button" class="btn primary btn-sm" data-action="conn-open-new">+ Add Connection</button>
            <button type="button" class="btn btn-sm" data-action="conn-open-playground">Request Playground…</button>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="conn-secrets-modal">Update Credentials…</button>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="conn-actions-modal">Saved Actions…</button>
          </div>
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Configured Connections">
            <table aria-label="Configured API and webhook connections">
              <thead>
                <tr>
                  <th scope="col" class="col-name">Connection</th>
                  <th scope="col" class="nowrap">Preset / Kind</th>
                  <th scope="col" class="col-md">Auth</th>
                  <th scope="col" class="col-badges">Policy</th>
                  <th scope="col" class="nowrap">Health</th>
                  <th scope="col" class="text-right nowrap">Actions</th>
                </tr>
              </thead>
              <tbody id="conn-table-tbody">
                ${renderConnectionRowsHtml(connections, isSameMachine)}
              </tbody>
            </table>
          </div>

          ${renderFormModalHtml({
            errorId: 'conn-editor-error',
            id: 'conn-editor-modal',
            title: 'Add / Edit Connection',
            subtitle: 'Configure API base URL, authentication, reliability, and access rules.',
            size: 'lg',
            bodyHtml: `<div id="conn-editor-panel">
            <div class="controls mb-8">
              <button type="button" class="btn btn-sm" data-action="conn-switch-to-wizard">Use Guided Wizard</button>
              <button type="button" class="btn btn-sm" data-action="conn-form-reset">Reset Form</button>
            </div>
            ${renderModalTabsHtml({
              groupId: 'conn-editor',
              ariaLabel: 'Connection configuration tabs',
              tabs: [
                {
                  id: 'conn-tab-general',
                  label: 'General',
                  active: true,
                  bodyHtml: `<div class="row mt-10">
                    <div class="field">
                      <label for="conn-id">Connection ID (slug) *</label>
                      <input id="conn-id" type="text" required pattern="[a-z0-9][a-z0-9-]{0,47}" data-no-autosave="true" placeholder="e.g. github-personal" />
                    </div>
                    <div class="field">
                      <label for="conn-name">Display Name *</label>
                      <input id="conn-name" type="text" required data-no-autosave="true" placeholder="e.g. GitHub" />
                    </div>
                    <div class="field">
                      <label for="conn-kind">Kind</label>
                      <select id="conn-kind" data-no-autosave="true">
                        <option value="rest">REST API</option>
                        <option value="graphql">GraphQL API</option>
                        <option value="webhook">Outbound Webhook</option>
                        <option value="mcp-stdio">External MCP Server (stdio)</option>
                        <option value="mcp-http">External MCP Server (HTTP / SSE)</option>
                      </select>
                    </div>
                    <div class="field">
                      <label for="conn-preset">Preset</label>
                      <input id="conn-preset" type="text" data-no-autosave="true" value="custom" />
                    </div>
                  </div>
                  <div id="conn-api-fields" class="row mt-10">
                    <div class="field">
                      <label for="conn-base-url">Base URL (origin-locked)</label>
                      <input id="conn-base-url" type="text" data-no-autosave="true" placeholder="https://api.github.com" />
                    </div>
                    <div class="field">
                      <label for="conn-graphql-path">GraphQL Path (optional)</label>
                      <input id="conn-graphql-path" type="text" data-no-autosave="true" placeholder="/graphql" />
                    </div>
                  </div>
                  <div id="conn-webhook-fields" class="row mt-10">
                    <div class="field">
                      <label for="conn-webhook-format">Webhook Template Format</label>
                      <select id="conn-webhook-format" data-no-autosave="true">
                        <option value="generic">Generic JSON</option>
                        <option value="discord">Discord</option>
                        <option value="ntfy">ntfy</option>
                        <option value="telegram">Telegram</option>
                      </select>
                    </div>
                  </div>
                  <div id="conn-mcp-stdio-fields" class="row mt-10 hidden">
                    <div class="field">
                      <label for="conn-mcp-command">Command (executable name or path)</label>
                      <input id="conn-mcp-command" type="text" data-no-autosave="true" placeholder="e.g. npx or node" />
                    </div>
                    <div class="field">
                      <label for="conn-mcp-args">Arguments (one per line)</label>
                      <textarea id="conn-mcp-args" rows="2" data-no-autosave="true" placeholder="-y&#10;@modelcontextprotocol/server-filesystem"></textarea>
                    </div>
                    <div class="field">
                      <label for="conn-mcp-cwd">Working Directory (optional)</label>
                      <input id="conn-mcp-cwd" type="text" data-no-autosave="true" placeholder="Optional cwd path" />
                    </div>
                  </div>
                  <div class="row mt-10">
                    <div class="field">
                      <label for="conn-approval">Approval Policy</label>
                      <select id="conn-approval" data-no-autosave="true">
                        <option value="writes">Writes only (default)</option>
                        <option value="always">Always require approval</option>
                        <option value="off">Off (auto-allow)</option>
                      </select>
                    </div>
                    <div class="field">
                      <label for="conn-notes">Notes (optional)</label>
                      <input id="conn-notes" type="text" data-no-autosave="true" placeholder="Optional description" />
                    </div>
                  </div>
                  <div class="row mt-10">
                    <div class="field">
                      <div class="toggle-list">
                        <div class="toggle-field">
                          <label class="toggle-row" for="conn-readonly">
                            <span class="toggle-title">Connection Read-Only</span>
                            <span class="switch"><input id="conn-readonly" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                          </label>
                        </div>
                        <div class="toggle-field">
                          <label class="toggle-row" for="conn-allow-remote-mcp">
                            <span class="toggle-title">Expose to Remote MCP Clients</span>
                            <span class="switch"><input id="conn-allow-remote-mcp" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                          </label>
                        </div>
                        <div class="toggle-field">
                          <label class="toggle-row" for="conn-allow-private">
                            <span class="toggle-title">Allow Private / Local Targets</span>
                            <span class="switch"><input id="conn-allow-private" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                          </label>
                        </div>
                        <div class="toggle-field">
                          <label class="toggle-row" for="conn-enabled">
                            <span class="toggle-title">Connection Enabled</span>
                            <span class="switch"><input id="conn-enabled" type="checkbox" role="switch" data-no-autosave="true" checked /><span class="slider"></span></span>
                          </label>
                        </div>
                      </div>
                    </div>
                  </div>`,
                },
                {
                  id: 'conn-tab-auth',
                  label: 'Auth',
                  bodyHtml: `<div id="conn-auth-unused-note" class="field-desc hidden">Authentication fields do not apply to <code>webhook</code> or <code>mcp-stdio</code> connections. For webhook URLs or HMAC <code>webhookSecret</code>, use the <strong>Secrets</strong> modal.</div>
                  <div id="conn-cred-source-slot" class="row">
                    <div class="field">
                      <label for="conn-credential-id">Credential Source</label>
                      <select id="conn-credential-id" data-no-autosave="true">
                        <option value="">Inline credentials (this connection only)</option>
                        ${credentialProfiles.map((p) => '<option value="' + escapeHtml(String(p.id || '')) + '">Shared: ' + escapeHtml(String(p.name || p.id || '')) + ' (' + escapeHtml(String(p.auth?.type || 'none')) + ')</option>').join('')}
                      </select>
                      <div class="field-desc">Choose a shared credential profile to reuse tokens across multiple isolated connections, or keep credentials inline.</div>
                    </div>
                  </div>
                  <div id="conn-auth-type-slot" class="row mt-10">
                    <div class="field">
                      <label for="conn-auth-type">Authentication</label>
                      <select id="conn-auth-type" data-no-autosave="true">
                        <option value="none">None</option>
                        <option value="bearer">Bearer Token</option>
                        <option value="apiKey">API Key (Header or Query)</option>
                        <option value="basic">HTTP Basic</option>
                        <option value="oauth2">OAuth 2.0</option>
                      </select>
                    </div>
                  </div>
                  <div id="conn-apikey-fields" class="row mt-10">
                    <div class="field">
                      <label for="conn-apikey-in">API Key Location</label>
                      <select id="conn-apikey-in" data-no-autosave="true">
                        <option value="header">Header</option>
                        <option value="query">Query Parameter</option>
                      </select>
                    </div>
                    <div class="field">
                      <label for="conn-apikey-name">Header / Query Name</label>
                      <input id="conn-apikey-name" type="text" data-no-autosave="true" placeholder="X-API-Key" />
                    </div>
                    <div class="field">
                      <label for="conn-apikey-prefix">Prefix (optional)</label>
                      <input id="conn-apikey-prefix" type="text" data-no-autosave="true" placeholder="e.g. Token " />
                    </div>
                  </div>
                  <div id="conn-oauth-fields" class="mt-10">
                    <div class="field-desc">Register this exact Redirect URI in your OAuth app: <code class="mono mono-url">${escapeHtml(redirectUri)}</code></div>
                    <div class="row mt-10">
                      <div class="field">
                        <label for="conn-oauth-grant">Grant Type</label>
                        <select id="conn-oauth-grant" data-no-autosave="true">
                          <option value="authorization_code">Authorization Code + PKCE (recommended for user sign-in)</option>
                          <option value="client_credentials">Client Credentials</option>
                          <option value="jwt_bearer">Service Account (JWT Bearer / RFC 7523)</option>
                        </select>
                      </div>
                      <div class="field">
                        <label for="conn-oauth-token-auth">Token Auth Method</label>
                        <select id="conn-oauth-token-auth" data-no-autosave="true">
                          <option value="client_secret_post">client_secret_post</option>
                          <option value="client_secret_basic">client_secret_basic (Notion)</option>
                        </select>
                      </div>
                      <div class="field">
                        <label for="conn-oauth-scopes">Scopes (comma-separated)</label>
                        <input id="conn-oauth-scopes" type="text" data-no-autosave="true" placeholder="openid, email, profile" />
                      </div>
                    </div>
                    <div class="row mt-10">
                      <div class="field">
                        <label for="conn-oauth-client-id">OAuth Client ID</label>
                        <input id="conn-oauth-client-id" type="text" data-no-autosave="true" placeholder="Client ID" />
                      </div>
                      <div class="field">
                        <label for="conn-oauth-auth-url">Authorization URL</label>
                        <input id="conn-oauth-auth-url" type="text" data-no-autosave="true" placeholder="https://..." />
                      </div>
                      <div class="field">
                        <label for="conn-oauth-token-url">Token URL</label>
                        <input id="conn-oauth-token-url" type="text" data-no-autosave="true" placeholder="https://..." />
                      </div>
                    </div>
                    <div id="conn-jwt-slot" class="mt-10 hidden">
                      <div class="field-desc">Google Service Account (RS256 JWT Bearer): upload or paste the Service Account JSON key in the <strong>Secrets</strong> modal. IAM roles remain the hard permission boundary even with broad scopes.</div>
                      <div class="row mt-10">
                        <div class="field">
                          <label for="conn-oauth-sa-email">Service Account Email</label>
                          <input id="conn-oauth-sa-email" type="text" data-no-autosave="true" placeholder="bot@my-project.iam.gserviceaccount.com" />
                        </div>
                        <div class="field">
                          <label for="conn-oauth-subject">Impersonated Subject (optional, Workspace DWD)</label>
                          <input id="conn-oauth-subject" type="text" data-no-autosave="true" placeholder="user@yourdomain.com" />
                        </div>
                      </div>
                      <div class="controls mt-8">
                        ${GOOGLE_SCOPE_PRESETS.map(
                          (sp) =>
                            `<button type="button" class="btn btn-sm" data-action="conn-add-scope" data-scope="${escapeHtml(sp.scope)}" data-tooltip="${escapeHtml(sp.note)}">+ ${escapeHtml(sp.label)}</button>`
                        ).join('\n')}
                      </div>
                    </div>
                  </div>`,
                },
                {
                  id: 'conn-tab-reliability',
                  label: 'Reliability',
                  bodyHtml: `<div class="row mt-10">
                    <div class="field">
                      <label for="conn-rate-limit">Rate Limit (req / min, 1–600)</label>
                      <input id="conn-rate-limit" type="number" min="1" max="600" data-no-autosave="true" value="60" />
                    </div>
                  </div>
                  <div id="conn-cache-slot" class="mt-12">
                    <div class="row">
                      <div class="toggle-field flex-1">
                        <label class="toggle-row" for="conn-cache-enabled">
                          <span class="toggle-title">Enable Conditional HTTP GET Cache (ETag / Last-Modified)</span>
                          ${renderSwitchHtml({ id: 'conn-cache-enabled', attrs: 'data-no-autosave="true"' })}
                        </label>
                      </div>
                    </div>
                    <div class="row mt-8">
                      <div class="field">
                        <label for="conn-cache-ttl">Cache TTL (ms, 1000–3600000)</label>
                        <input id="conn-cache-ttl" type="number" min="1000" max="3600000" data-no-autosave="true" value="60000" />
                      </div>
                      <div class="field">
                        <label for="conn-cache-max-entries">Max Entries (10–500)</label>
                        <input id="conn-cache-max-entries" type="number" min="10" max="500" data-no-autosave="true" value="100" />
                      </div>
                      <div class="field">
                        <label for="conn-cache-max-bytes">Max Entry Bytes</label>
                        <input id="conn-cache-max-bytes" type="number" min="1024" max="2097152" data-no-autosave="true" value="262144" />
                      </div>
                    </div>
                    <div class="row mt-8">
                      <div class="toggle-field flex-1">
                        <label class="toggle-row" for="conn-cache-respect">
                          <span class="toggle-title">Respect upstream Cache-Control headers</span>
                          ${renderSwitchHtml({ id: 'conn-cache-respect', checked: true, attrs: 'data-no-autosave="true"' })}
                        </label>
                      </div>
                      <button type="button" class="btn btn-sm" data-action="conn-cache-clear">Clear Cache</button>
                    </div>
                  </div>
                  <div id="conn-cb-slot" class="mt-12">
                    <div class="row">
                      <div class="toggle-field flex-1">
                        <label class="toggle-row" for="conn-cb-enabled">
                          <span class="toggle-title">Enable Circuit Breaker (fail fast on repeated upstream errors)</span>
                          ${renderSwitchHtml({ id: 'conn-cb-enabled', checked: true, attrs: 'data-no-autosave="true"' })}
                        </label>
                      </div>
                    </div>
                    <div class="row mt-8">
                      <div class="field">
                        <label for="conn-cb-threshold">Circuit Breaker Failure Threshold (1–100)</label>
                        <input id="conn-cb-threshold" type="number" min="1" max="100" data-no-autosave="true" value="5" />
                      </div>
                      <div class="field">
                        <label for="conn-cb-open-ms">Open Duration (ms, 5000–300000)</label>
                        <input id="conn-cb-open-ms" type="number" min="5000" max="300000" data-no-autosave="true" value="30000" />
                      </div>
                    </div>
                    <div class="row mt-8">
                      <button type="button" class="btn btn-sm" data-action="conn-circuit-reset">Reset Circuit</button>
                    </div>
                  </div>
                  <div id="conn-idempotency-slot" class="mt-12">
                    <div class="row">
                      <div class="toggle-field flex-1">
                        <label class="toggle-row" for="conn-idemp-auto">
                          <span class="toggle-title">Auto-generate Idempotency-Key on POST / PATCH (enables safe retries)</span>
                          ${renderSwitchHtml({ id: 'conn-idemp-auto', attrs: 'data-no-autosave="true"' })}
                        </label>
                      </div>
                    </div>
                    <div class="row mt-8">
                      <div class="field">
                        <label for="conn-idemp-header">Idempotency Header Name</label>
                        <input id="conn-idemp-header" type="text" maxlength="64" data-no-autosave="true" value="Idempotency-Key" />
                      </div>
                    </div>
                  </div>`,
                },
                {
                  id: 'conn-tab-access',
                  label: 'Access & Webhooks',
                  bodyHtml: `<div class="row mt-10">
                    <div class="field">
                      <label for="conn-allowlist">Path Allowlist (one per line, e.g. <code>GET /repos/**</code>; blank = allow all)</label>
                      <textarea id="conn-allowlist" rows="3" data-no-autosave="true" placeholder="GET /repos/**&#10;POST /repos/*/issues"></textarea>
                    </div>
                  </div>
                  <div id="conn-origins-slot" class="row mt-10">
                    <div class="field">
                      <label for="conn-allowed-origins">Allowed Origins (HTTPS, one per line, e.g. <code>https://*.googleapis.com</code>)</label>
                      <textarea id="conn-allowed-origins" rows="2" data-no-autosave="true" placeholder="https://*.googleapis.com"></textarea>
                    </div>
                  </div>
                  <div id="conn-default-headers-slot" class="row mt-10">
                    <div class="field">
                      <label for="conn-default-headers">Default Headers (JSON object, optional)</label>
                      <textarea id="conn-default-headers" rows="2" data-no-autosave="true" placeholder='{"Accept": "application/json"}'></textarea>
                    </div>
                  </div>
                  <div id="conn-mcp-filter-fields" class="row mt-10 hidden">
                    <div class="field">
                      <label for="conn-mcp-allowlist">Allowed Tools (comma-separated, blank = all)</label>
                      <input id="conn-mcp-allowlist" type="text" data-no-autosave="true" placeholder="read_*, list_*" />
                    </div>
                    <div class="field">
                      <label for="conn-mcp-blocklist">Blocked Tools (comma-separated)</label>
                      <input id="conn-mcp-blocklist" type="text" data-no-autosave="true" placeholder="delete_*, drop_*" />
                    </div>
                    <div class="field">
                      <label for="conn-mcp-max-tools">Max Tools</label>
                      <input id="conn-mcp-max-tools" type="number" min="1" max="200" data-no-autosave="true" value="50" />
                    </div>
                    <div class="field">
                      <label for="conn-mcp-timeout">Timeout (ms)</label>
                      <input id="conn-mcp-timeout" type="number" min="1000" max="300000" data-no-autosave="true" value="30000" />
                    </div>
                  </div>
                  <div id="conn-mcp-federation-fields" class="row mt-10 hidden">
                    <div class="field">
                      <label for="conn-mcp-tool-prefix">Tool Name Prefix (optional)</label>
                      <input id="conn-mcp-tool-prefix" type="text" maxlength="48" data-no-autosave="true" placeholder="e.g. fs_" />
                    </div>
                    <div class="field">
                      <label for="conn-mcp-readonly-tools">Read-Only Tools (comma-separated)</label>
                      <input id="conn-mcp-readonly-tools" type="text" data-no-autosave="true" placeholder="list_*, get_*" />
                    </div>
                    <div class="field">
                      <div class="toggle-list">
                        <div class="toggle-field">
                          <label class="toggle-row" for="conn-mcp-expose-direct">
                            <span class="toggle-title">Project Tools Directly</span>
                            <span class="switch"><input id="conn-mcp-expose-direct" type="checkbox" role="switch" checked data-no-autosave="true" /><span class="slider"></span></span>
                          </label>
                        </div>
                        <div class="toggle-field">
                          <label class="toggle-row" for="conn-mcp-trust-annotations">
                            <span class="toggle-title">Trust Upstream Annotations</span>
                            <span class="switch"><input id="conn-mcp-trust-annotations" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                          </label>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div id="conn-inbound-webhook-slot" class="mt-12">
                    <div class="field">
                      <label for="conn-inbound-webhook-url">Inbound Webhook Endpoint (HMAC-SHA256)</label>
                      <div class="controls">
                        <input id="conn-inbound-webhook-url" type="text" readonly data-no-autosave="true" value="" placeholder="Save connection to generate endpoint URL" />
                        <button type="button" class="btn btn-sm" data-action="conn-copy-webhook-url">Copy</button>
                      </div>
                      <div class="field-desc">Send signed <code>POST</code> requests with <code>X-Hub-Signature-256</code> (or <code>X-Signature-256</code>) using the connection&rsquo;s <code>webhookSecret</code>.</div>
                    </div>
                  </div>`,
                },
              ],
            })}
          </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="conn-save">Save Connection</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}

          ${renderFormModalHtml({
            errorId: 'conn-secrets-error',
            id: 'conn-secrets-modal',
            title: 'Credentials & Secrets',
            subtitle: 'Select a connection ID to set or replace credentials. Stored values are never displayed.',
            size: 'md',
            bodyHtml: `<div id="conn-secrets-panel">
            <div id="conn-secret-hint" class="field-desc">Select a connection ID to set or replace credentials. Stored values are never displayed.</div>
            <div class="row mt-10">
              <div class="field">
                <label for="conn-secret-id">Connection ID *</label>
                <input id="conn-secret-id" type="text" required pattern="[a-z0-9][a-z0-9-]{0,47}" autocomplete="off" data-no-autosave="true" placeholder="e.g. github-personal" />
              </div>
              <div id="conn-secret-field-token" class="field">
                <label for="conn-secret-token">Bearer Token / API Key</label>
                <input id="conn-secret-token" type="password" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
              <div id="conn-secret-field-webhook" class="field">
                <label for="conn-secret-webhook-url">Webhook URL (for webhook connections)</label>
                <input id="conn-secret-webhook-url" type="password" autocomplete="off" data-no-autosave="true" placeholder="https://discord.com/api/webhooks/..." />
              </div>
              <div id="conn-secret-field-webhook-secret" class="field">
                <label for="conn-secret-webhook-secret">Inbound Webhook HMAC Secret (webhookSecret)</label>
                <input id="conn-secret-webhook-secret" type="password" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
            </div>
            <div id="conn-secret-field-basic" class="row mt-10">
              <div class="field">
                <label for="conn-secret-username">Basic Auth Username</label>
                <input id="conn-secret-username" type="text" autocomplete="off" data-no-autosave="true" placeholder="Username" />
              </div>
              <div class="field">
                <label for="conn-secret-password">Basic Auth Password</label>
                <input id="conn-secret-password" type="password" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
            </div>
            <div id="conn-secret-field-oauth" class="row mt-10">
              <div class="field">
                <label for="conn-secret-client-secret">OAuth Client Secret</label>
                <input id="conn-secret-client-secret" type="password" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
            </div>
            <div id="conn-secret-field-jwt" class="row mt-10">
              <div class="field">
                <label for="conn-secret-sa-json">Google Service Account JSON Key (write-only)</label>
                <textarea id="conn-secret-sa-json" rows="4" autocomplete="off" data-no-autosave="true" placeholder='Paste full Service Account JSON ({"type":"service_account",...})'></textarea>
              </div>
            </div>
          </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="conn-save-secrets">Save Credentials</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}

          ${renderFormModalHtml({
            errorId: 'conn-actions-error',
            id: 'conn-actions-modal',
            title: 'Saved Actions Editor',
            subtitle: 'Define named actions so AI agents can call them via connection_action_run.',
            size: 'md',
            bodyHtml: `<div id="conn-actions-panel">
            <div class="field-desc">Example: <code>list-issues</code> → <code>GET /repos/{owner}/{repo}/issues</code></div>
            <div id="conn-actions-list" class="mt-8"></div>
            <div class="row mt-10">
              <div class="field">
                <label for="conn-action-conn-id">Connection ID *</label>
                <input id="conn-action-conn-id" type="text" required pattern="[a-z0-9][a-z0-9-]{0,47}" data-no-autosave="true" placeholder="e.g. github-personal" />
              </div>
              <div class="field">
                <label for="conn-action-id">Action ID (slug) *</label>
                <input id="conn-action-id" type="text" required pattern="[a-z0-9][a-z0-9-]{0,47}" data-no-autosave="true" placeholder="e.g. list-issues" />
              </div>
              <div class="field">
                <label for="conn-action-name">Action Name</label>
                <input id="conn-action-name" type="text" data-no-autosave="true" placeholder="List Repo Issues" />
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <label for="conn-action-method">HTTP Method</label>
                <select id="conn-action-method" data-no-autosave="true">
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                  <option value="PATCH">PATCH</option>
                  <option value="DELETE">DELETE</option>
                </select>
              </div>
              <div class="field">
                <label for="conn-action-path">Path Template *</label>
                <input id="conn-action-path" type="text" required data-no-autosave="true" placeholder="/repos/{owner}/{repo}/issues" />
              </div>
              <div class="field">
                <label for="conn-action-desc">Description (optional)</label>
                <input id="conn-action-desc" type="text" data-no-autosave="true" placeholder="Returns open issues for a repository" />
              </div>
            </div>
          </div>`,
            footerHtml: `<button type="button" class="btn danger" data-action="conn-action-delete">Delete</button>
              <button type="button" class="btn primary" data-action="conn-action-save">Save Action</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}

          ${renderFormModalHtml({
            errorId: 'conn-playground-error',
            id: 'conn-playground-modal',
            title: 'Request Playground & Policy Dry-Run',
            subtitle:
              'Test policy decisions with zero network calls, or send a live scrubbed request from this machine.',
            size: 'lg',
            bodyHtml: `<div id="conn-playground-panel">
            <div class="row mt-10">
              <div class="field">
                <label for="conn-pg-conn-id">Connection *</label>
                <select id="conn-pg-conn-id" data-no-autosave="true">
                  ${
                    connections.filter((c) => c.kind === 'rest' || c.kind === 'graphql').length
                      ? connections
                          .filter((c) => c.kind === 'rest' || c.kind === 'graphql')
                          .map(
                            (c) =>
                              `<option value="${escapeHtml(String(c.id || ''))}">${escapeHtml(String(c.name || c.id || ''))} (${escapeHtml(String(c.id || ''))})</option>`
                          )
                          .join('')
                      : '<option value="">No REST/GraphQL connections</option>'
                  }
                </select>
              </div>
              <div class="field">
                <label for="conn-pg-method">HTTP Method</label>
                <select id="conn-pg-method" data-no-autosave="true">
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                  <option value="PATCH">PATCH</option>
                  <option value="DELETE">DELETE</option>
                  <option value="HEAD">HEAD</option>
                </select>
              </div>
              <div class="field">
                <label for="conn-pg-path">Path *</label>
                <input id="conn-pg-path" type="text" data-no-autosave="true" value="/" placeholder="/v1/items" />
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <label for="conn-pg-query">Query JSON (optional)</label>
                <textarea id="conn-pg-query" rows="2" data-no-autosave="true" placeholder='{"per_page": 10}'></textarea>
              </div>
              <div class="field">
                <label for="conn-pg-headers">Headers JSON (optional)</label>
                <textarea id="conn-pg-headers" rows="2" data-no-autosave="true" placeholder='{"Accept": "application/json"}'></textarea>
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <label for="conn-pg-body">Body (JSON or text, optional)</label>
                <textarea id="conn-pg-body" rows="3" data-no-autosave="true" placeholder='{"title": "Example"}'></textarea>
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <label for="conn-pg-select">Response Field Select (comma-separated, optional)</label>
                <input id="conn-pg-select" type="text" data-no-autosave="true" placeholder="id, name, status" />
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="conn-pg-bypass-cache">
                      <span class="toggle-title">Bypass HTTP Cache</span>
                      <span class="switch"><input id="conn-pg-bypass-cache" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
            <pre id="conn-playground-output" class="lmcp-playground-output" aria-live="polite">Click "Dry-Run Policy" (zero network calls) or "Send Test Request" to inspect the result.</pre>
          </div>`,
            footerHtml: `<button type="button" class="btn" data-action="conn-playground-dryrun">Dry-Run Policy</button>
              <button type="button" class="btn primary" data-action="conn-playground-send">Send Test Request</button>
              <button type="button" class="btn" data-action="conn-playground-save-action">Save as Action</button>
              <button type="button" class="btn" data-lmcp-modal-close>Close</button>`,
          })}
        </div>
      </details>
      ${renderConnectorWizardModalHtml({ presets, redirectUri })}
    </div>

    <div id="sec-connector-credentials" class="card section">
      <details class="sec-details" data-section-id="sec-connector-credentials"${collapsed['sec-connector-credentials'] === false ? ' open' : ''}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Shared Credential Profiles (${credentialProfiles.length})</span>
        </summary>
        <div class="sec-body">
          <div class="controls mb-10">
            <button type="button" class="btn primary btn-sm" data-action="conn-cred-open-new">+ New Credential Profile</button>
          </div>
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Shared Credential Profiles">
            <table aria-label="Shared credential profiles">
              <thead>
                <tr>
                  <th scope="col" class="col-name">Profile</th>
                  <th scope="col" class="nowrap">Auth Type</th>
                  <th scope="col" class="col-md">Allowed Origins</th>
                  <th scope="col" class="nowrap">Connections</th>
                  <th scope="col" class="text-right nowrap">Actions</th>
                </tr>
              </thead>
              <tbody id="conn-credentials-tbody">
                ${
                  credentialProfiles.length === 0
                    ? renderEmptyTableRowHtml(5, 'No shared credential profiles configured yet.')
                    : credentialProfiles
                        .map((p) => {
                          const pid = escapeHtml(String(p.id || ''));
                          const pname = escapeHtml(String(p.name || p.id || ''));
                          const rawAuthType = String(p.auth?.type || 'none');
                          const oauthGrant = p.auth?.oauth2?.grant ? String(p.auth.oauth2.grant) : '';
                          const authType = escapeHtml(
                            rawAuthType === 'oauth2' && oauthGrant ? `oauth2 (${oauthGrant})` : rawAuthType
                          );
                          const origins = Array.isArray(p.allowedTokenOrigins) ? p.allowedTokenOrigins.join(', ') : '';
                          const deps = Array.isArray(p.connectionIds)
                            ? p.connectionIds
                            : Array.isArray(p.dependentIds)
                              ? p.dependentIds
                              : [];
                          return (
                            '<tr><td><strong>' +
                            pname +
                            '</strong><div class="muted mono">' +
                            pid +
                            '</div></td><td class="nowrap"><span class="pill">' +
                            authType +
                            '</span></td><td class="mono">' +
                            escapeHtml(origins || '—') +
                            '</td><td class="nowrap">' +
                            (deps.length > 0 ? escapeHtml(deps.join(', ')) : '<span class="muted">0</span>') +
                            '</td><td class="text-right nowrap"><div class="row-actions"><button type="button" class="btn btn-icon" data-action="conn-cred-edit" data-cred-id="' +
                            pid +
                            '" aria-label="Edit ' +
                            pname +
                            '" data-tooltip="Edit profile">' +
                            ICONS.pencil +
                            '</button><button type="button" class="btn btn-icon btn-danger-hover" data-action="conn-cred-delete" data-cred-id="' +
                            pid +
                            '" aria-label="Delete ' +
                            pname +
                            '" data-tooltip="Delete profile">' +
                            ICONS.trash +
                            '</button></div></td></tr>'
                          );
                        })
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      </details>
      ${renderCredentialsProfileModalHtml({ connections })}
    </div>

    <div id="sec-connector-webhooks" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-connector-webhooks"${collapsed['sec-connector-webhooks'] === false ? ' open' : ''}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Inbound Webhook Events (${webhookEvents.length})</span>
        </summary>
        <div class="sec-body">
          <div class="field-desc mb-10">Configure each connection&rsquo;s <code>webhookSecret</code> via <strong>Secrets</strong> in Connections to verify <code>X-Hub-Signature-256</code> / <code>X-Signature-256</code> HMAC-SHA256 signatures.</div>
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Inbound Webhook Events">
            <table aria-label="Inbound webhook events">
              <thead>
                <tr>
                  <th scope="col" class="nowrap">Received</th>
                  <th scope="col" class="nowrap">Connection</th>
                  <th scope="col" class="nowrap">Event Type</th>
                  <th scope="col" class="nowrap">Status</th>
                  <th scope="col" class="text-right nowrap">Actions</th>
                </tr>
              </thead>
              <tbody id="conn-webhooks-tbody">
                ${
                  webhookEvents.length === 0
                    ? renderEmptyTableRowHtml(5, 'No inbound webhook events received yet.')
                    : webhookEvents
                        .map((ev) => {
                          const st = String(ev.status || 'pending');
                          const stCls =
                            st === 'dispatched' || st === 'acked'
                              ? 'badge-ok'
                              : st === 'failed' || st === 'dead_letter'
                                ? 'badge-err'
                                : 'badge-warn';
                          const ts = ev.receivedAt ? new Date(Number(ev.receivedAt)).toLocaleTimeString() : '—';
                          const evId = escapeHtml(String(ev.id || ''));
                          const evType = escapeHtml(String(ev.eventType || 'generic'));
                          const evConn = escapeHtml(String(ev.connectionId || ''));
                          const attempts = Number(ev.attempts || 0);
                          return `<tr>
                            <td class="nowrap mono">${escapeHtml(ts)}</td>
                            <td class="nowrap mono">${evConn}</td>
                            <td class="nowrap">${evType}</td>
                            <td class="nowrap"><span class="badge ${stCls}">${escapeHtml(st)}</span>${attempts > 0 ? ` <span class="muted">(${attempts})</span>` : ''}</td>
                            <td class="text-right nowrap">
                              ${st !== 'acked' ? `<button type="button" class="btn btn-sm" data-action="conn-webhook-ack" data-event-id="${evId}">Ack</button>` : ''}
                              <button type="button" class="btn btn-sm" data-action="conn-webhook-replay" data-event-id="${evId}">Replay</button>
                            </td>
                          </tr>`;
                        })
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-connector-mcp" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-connector-mcp"${federatedServers.length > 0 ? sectionOpenAttr(collapsed, 'sec-connector-mcp') : collapsed['sec-connector-mcp'] === false ? ' open' : ''}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>External MCP Servers (${federatedServers.length})</span>
        </summary>
        <div class="sec-body">
          <div class="field-desc">Federate external <code>mcp-stdio</code> or <code>mcp-http</code> MCP servers through Local Connector with policy allow/blocklists, Read-Only Mode, and Approval Queue guardrails.</div>
          <div class="table-wrap svc-table mt-10" tabindex="0" role="region" aria-label="External MCP Servers">
            <table aria-label="External MCP Servers">
              <thead>
                <tr>
                  <th scope="col" class="col-name">Server</th>
                  <th scope="col" class="nowrap">Transport</th>
                  <th scope="col" class="nowrap">State</th>
                  <th scope="col" class="nowrap">Tools</th>
                  <th scope="col" class="nowrap">Projection</th>
                  <th scope="col" class="text-right nowrap">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${
                  federatedServers.length === 0
                    ? renderEmptyTableRowHtml(
                        6,
                        'No external MCP servers configured. Click + Add Connection above and choose mcp-stdio or mcp-http.'
                      )
                    : federatedServers
                        .map((srv) => {
                          const sid = String(srv.connectionId || srv.id || '');
                          const st = String(srv.status || srv.state || 'idle');
                          const badge =
                            st === 'connected' ? 'ok' : st === 'connecting' ? 'warn' : st === 'error' ? 'err' : '';
                          return `<tr>
                            <td class="col-name">
                              <div><strong>${escapeHtml(String(srv.name || sid))}</strong> <span class="mono muted">${escapeHtml(sid)}</span></div>
                              ${srv.lastError ? `<div class="meta">${escapeHtml(String(srv.lastError))}</div>` : ''}
                            </td>
                            <td class="nowrap"><span class="pill">${escapeHtml(String(srv.kind || ''))}</span></td>
                            <td class="nowrap"><span class="pill ${badge}">${escapeHtml(st)}</span></td>
                            <td class="nowrap mono num">${Number(srv.toolCount || 0)}</td>
                            <td class="nowrap"><span class="pill">${srv.exposeToolsDirectly ? 'Projected' : 'Gateway Only'}</span></td>
                            <td class="text-right nowrap">
                              <div class="row-actions">
                                <button type="button" class="btn btn-sm" data-action="conn-mcp-refresh" data-conn-id="${escapeHtml(sid)}">Refresh</button>
                                <button type="button" class="btn btn-sm danger" data-action="conn-mcp-disconnect" data-conn-id="${escapeHtml(sid)}">Disconnect</button>
                              </div>
                            </td>
                          </tr>`;
                        })
                        .join('\n')
                }
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-connector-presets" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-connector-presets"${sectionOpenAttr(collapsed, 'sec-connector-presets')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Built-in Presets (${presets.length})</span>
        </summary>
        <div class="sec-body">
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Built-in Presets">
            <table aria-label="Built-in Presets">
              <thead>
                <tr>
                  <th scope="col" class="col-name">Preset</th>
                  <th scope="col" class="nowrap">Kind</th>
                  <th scope="col" class="col-xl">Base URL / Docs</th>
                  <th scope="col" class="text-right nowrap">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${presets
                  .map(
                    (p) => `<tr>
                      <td class="col-name nowrap"><strong>${escapeHtml(p.name)}</strong> <span class="muted mono">${escapeHtml(p.id)}</span></td>
                      <td class="nowrap"><span class="pill">${escapeHtml(p.kind)}</span></td>
                      <td class="mono mono-url">${escapeHtml(p.baseUrl || p.docsUrl || p.kind)}</td>
                      <td class="text-right nowrap">
                        <div class="row-actions">
                          <button type="button" class="btn btn-sm" data-action="conn-use-preset" data-preset-id="${escapeHtml(p.id)}" data-tooltip="Load ${escapeHtml(p.name)} preset into the connection editor.">Use</button>
                        </div>
                      </td>
                    </tr>`
                  )
                  .join('\n')}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-connector-security" class="card section">
      <details class="sec-details" data-section-id="sec-connector-security"${sectionOpenAttr(collapsed, 'sec-connector-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-conn-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    <span class="switch"><input id="set-conn-readonly" type="checkbox" role="switch" data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only on the Shared Dashboard."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">${state.globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks POST/PUT/PATCH/DELETE, GraphQL mutations, and webhooks while allowing GET and GraphQL queries.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <label for="set-conn-timeout">Default Timeout (ms)</label>
              <input id="set-conn-timeout" type="number" min="1000" max="120000" data-autosave-key="timeoutMs" value="${connSettings.timeoutMs}" />
              <label for="set-conn-max-bytes" class="mt-10">Max Response Bytes</label>
              <input id="set-conn-max-bytes" type="number" min="4096" max="10485760" data-autosave-key="maxResponseBytes" value="${connSettings.maxResponseBytes}" />
            </div>
            <div class="field">
              <label for="set-conn-rate">Default Rate Limit (req/min, 1–600)</label>
              <input id="set-conn-rate" type="number" min="1" max="600" data-autosave-key="defaultRateLimitPerMin" value="${connSettings.defaultRateLimitPerMin}" />
            </div>
          </div>
          ${renderOpenApiToggleHtml({ serviceId: 'connector', enableOpenApi: Boolean(connSettings.enableOpenApi), openApiUrl })}
          ${renderToolsetProfileControlHtml({ serviceId: 'connector', currentProfile: /** @type {any} */ (state).toolsetProfile || /** @type {any} */ (state.settings)?.services?.connector?.toolsetProfile, disabled: effectiveRo })}
          ${renderToolTogglesHtml(
            tools,
            disabledTools,
            effectiveRo,
            [],
            [
              { key: 'read', label: 'Read' },
              { key: 'write', label: 'Write' },
            ],
            { globalReadOnly: Boolean(state.globalReadOnly), descriptions: TOOL_LAYMAN_DESCRIPTIONS }
          )}
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'connector',
      sectionId: 'sec-connector-agent',
      enabledLabel: 'Enable Connector Task Agent Tool',
      enabledDesc: 'Enables connector_run_task (requires approval) when an AI provider is ready.',
      taskAgent,
      agentProbe,
      collapsed,
    })}

    ${renderAuditSection({
      serviceId: 'connector',
      sectionId: 'sec-connector-audit',
      collapsedMap: collapsed,
      auditEntries,
      clearBtnId: 'btn-clear-connector-audit',
    })}
  `;

  const scriptHtml = renderServiceClientScript({
    serviceId: 'connector',
    serviceLabel: 'Local Connector',
    snippetServerName: 'local-connector',
    settingsEndpoint: '/api/connector/settings',
    disabledTools,
    auditEntries,
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-connector-telemetry',
      'sec-connector-connections',
      'sec-connector-credentials',
      'sec-connector-webhooks',
      'sec-connector-mcp',
      'sec-connector-presets',
      'sec-connector-security',
      'sec-connector-agent',
      'sec-connector-audit',
    ],
    extraActionsJs: `
      if (action === 'conn-open-secrets') {
        const cid = btn.getAttribute('data-conn-id') || '';
        if (window.lmcpConnectorHelpers) {
          window.lmcpConnectorHelpers.clearSecretFields();
          const el = document.getElementById('conn-secret-id');
          if (el && 'value' in el) el.value = cid;
          if (window.lmcpConnectorHelpers.updateSecretsModalScope) {
            window.lmcpConnectorHelpers.updateSecretsModalScope(cid);
          }
        }
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-secrets-modal');
        return;
      }
      if (action === 'conn-open-actions') {
        const cid = btn.getAttribute('data-conn-id') || '';
        if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.clearActionFields();
        const el = document.getElementById('conn-action-conn-id');
        if (el && 'value' in el) el.value = cid;
        if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.renderActionsList) {
          window.lmcpConnectorHelpers.renderActionsList(cid);
        }
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-actions-modal');
        return;
      }
      if (action === 'conn-action-pick') {
        const cid = btn.getAttribute('data-conn-id') || '';
        const aid = btn.getAttribute('data-action-id') || '';
        const el = document.getElementById('conn-action-conn-id');
        if (el && 'value' in el) el.value = cid;
        const metaEl = document.getElementById('connector-page-meta');
        let meta = null;
        try { meta = metaEl && metaEl.textContent ? JSON.parse(metaEl.textContent) : null; } catch {}
        const conn = meta && Array.isArray(meta.connections) ? meta.connections.find((c) => c.id === cid) : null;
        const act = conn && Array.isArray(conn.actions) ? conn.actions.find((a) => a.id === aid) : null;
        if (act) {
          const setEl = (id, v) => {
            const input = document.getElementById(id);
            if (input && 'value' in input) input.value = v;
          };
          setEl('conn-action-id', act.id || '');
          setEl('conn-action-name', act.name || '');
          setEl('conn-action-method', act.method || 'GET');
          setEl('conn-action-path', act.pathTemplate || '');
          setEl('conn-action-desc', act.description || '');
          if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.setPendingActionExtras) {
            window.lmcpConnectorHelpers.setPendingActionExtras({
              ...(act.defaultQuery ? { defaultQuery: act.defaultQuery } : {}),
              ...(act.defaultHeaders ? { defaultHeaders: act.defaultHeaders } : {}),
              ...(act.defaultBody !== undefined ? { defaultBody: act.defaultBody } : {}),
            });
          }
        }
        return;
      }
      if (action === 'conn-open-playground') {
        const cid = btn.getAttribute('data-conn-id') || '';
        if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.populatePlaygroundModal) {
          window.lmcpConnectorHelpers.populatePlaygroundModal(cid);
        }
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-playground-modal');
        return;
      }
      if (action === 'conn-playground-dryrun' || action === 'conn-playground-send') {
        const val = (id) => {
          const el = document.getElementById(id);
          return el && 'value' in el ? String(el.value).trim() : '';
        };
        const chk = (id) => {
          const el = document.getElementById(id);
          return Boolean(el && 'checked' in el && el.checked);
        };
        const setPgErr = (msg) => {
          if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.setModalError) {
            window.lmcpConnectorHelpers.setModalError('conn-playground-error', msg);
          }
          if (msg) window.showToast(msg, { type: 'error' });
        };
        setPgErr('');
        const connectionId = val('conn-pg-conn-id');
        if (!connectionId) {
          setPgErr('Select a REST or GraphQL connection first.');
          return;
        }
        let query;
        const qRaw = val('conn-pg-query');
        if (qRaw) {
          try {
            query = JSON.parse(qRaw);
          } catch {
            setPgErr('Query JSON is invalid.');
            return;
          }
        }
        let headers;
        const hRaw = val('conn-pg-headers');
        if (hRaw) {
          try {
            headers = JSON.parse(hRaw);
          } catch {
            setPgErr('Headers JSON is invalid.');
            return;
          }
        }
        let body;
        const bRaw = val('conn-pg-body');
        if (bRaw) {
          try {
            body = JSON.parse(bRaw);
          } catch {
            body = bRaw;
          }
        }
        const selectRaw = val('conn-pg-select');
        const select = selectRaw ? selectRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        const payload = {
          connectionId,
          method: val('conn-pg-method') || 'GET',
          path: val('conn-pg-path') || '/',
          query,
          headers,
          body,
          select,
          bypassCache: chk('conn-pg-bypass-cache'),
        };
        const endpoint = action === 'conn-playground-dryrun' ? '/api/connector/policy/dry-run' : '/api/connector/playground';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson(endpoint, payload);
          const out = document.getElementById('conn-playground-output');
          if (out) out.textContent = JSON.stringify(data, null, 2);
          if (action === 'conn-playground-dryrun') {
            window.showToast(data.allowed ? 'Policy dry-run: ALLOWED' : 'Policy dry-run: BLOCKED', { type: data.allowed ? 'success' : 'error' });
          } else {
            window.showToast('Playground request completed', { type: 'success' });
          }
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          const out = document.getElementById('conn-playground-output');
          if (out) out.textContent = 'Error: ' + msg;
          setPgErr(msg);
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-playground-save-action') {
        const val = (id) => {
          const el = document.getElementById(id);
          return el && 'value' in el ? String(el.value).trim() : '';
        };
        const cid = val('conn-pg-conn-id');
        const method = val('conn-pg-method') || 'GET';
        const pathVal = val('conn-pg-path') || '/';
        if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-playground-modal');
        if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.clearActionFields();
        const setEl = (id, v) => {
          const el = document.getElementById(id);
          if (el && 'value' in el) el.value = v;
        };
        setEl('conn-action-conn-id', cid);
        setEl('conn-action-method', method);
        setEl('conn-action-path', pathVal);
        if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.renderActionsList) {
          window.lmcpConnectorHelpers.renderActionsList(cid);
        }
        if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.setPendingActionExtras) {
          const extras = {};
          const qRaw = val('conn-pg-query');
          if (qRaw) { try { extras.defaultQuery = JSON.parse(qRaw); } catch {} }
          const hRaw = val('conn-pg-headers');
          if (hRaw) { try { extras.defaultHeaders = JSON.parse(hRaw); } catch {} }
          const bRaw = val('conn-pg-body');
          if (bRaw) { try { extras.defaultBody = JSON.parse(bRaw); } catch { extras.defaultBody = bRaw; } }
          window.lmcpConnectorHelpers.setPendingActionExtras(Object.keys(extras).length > 0 ? extras : null);
        }
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-actions-modal');
        return;
      }
      if (action === 'conn-add-scope') {
        const scopeVal = btn.getAttribute('data-scope') || '';
        const el = document.getElementById('conn-oauth-scopes');
        if (scopeVal && el && 'value' in el) {
          const cur = String(el.value).split(',').map((s) => s.trim()).filter(Boolean);
          if (!cur.includes(scopeVal)) cur.push(scopeVal);
          el.value = cur.join(', ');
        }
        return;
      }
      if (action === 'conn-open-new') {
        if (window.lmcpConnectorWizard && typeof window.lmcpConnectorWizard.openNew === 'function') {
          window.lmcpConnectorWizard.openNew();
        } else {
          if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.resetForm();
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
        }
        return;
      }
      if (action === 'conn-use-preset') {
        const pid = btn.getAttribute('data-preset-id') || '';
        if (window.lmcpConnectorWizard && typeof window.lmcpConnectorWizard.openWithPreset === 'function') {
          window.lmcpConnectorWizard.openWithPreset(pid);
        } else {
          if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.applyPreset(pid);
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
        }
        return;
      }
      if (action === 'conn-edit') {
        const cid = btn.getAttribute('data-conn-id') || '';
        if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.populateById(cid);
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
        return;
      }
      if (action === 'conn-form-reset') {
        if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.resetForm();
        return;
      }
      if (action === 'conn-save') {
        const val = (id) => {
          const el = document.getElementById(id);
          return el && 'value' in el ? String(el.value).trim() : '';
        };
        const chk = (id) => {
          const el = document.getElementById(id);
          return Boolean(el && 'checked' in el && el.checked);
        };
        const setErr = (msg, focusId) => {
          if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.setModalError) {
            window.lmcpConnectorHelpers.setModalError('conn-editor-error', msg);
          }
          if (window.lmcpConnectorHelpers) {
            if (msg && focusId && window.lmcpConnectorHelpers.markFieldTabError) {
              window.lmcpConnectorHelpers.markFieldTabError(focusId);
            } else if (!msg && window.lmcpConnectorHelpers.clearEditorTabErrors) {
              window.lmcpConnectorHelpers.clearEditorTabErrors();
            }
          }
          if (focusId) {
            const fel = document.getElementById(focusId);
            if (fel instanceof HTMLElement) fel.focus();
          }
          if (msg) window.showToast(msg, { type: 'error' });
        };
        const isHttpUrl = (u) => {
          try {
            const parsed = new URL(u);
            return parsed.protocol === 'http:' || parsed.protocol === 'https:';
          } catch {
            return false;
          }
        };
        const slugRe = /^[a-z0-9][a-z0-9-]{0,47}$/;
        setErr('');
        const connId = val('conn-id').toLowerCase();
        const connName = val('conn-name');
        if (!connId || !slugRe.test(connId)) {
          setErr('Connection ID must start with a letter or digit and use only lowercase letters, digits, or hyphens (max 48 chars).', 'conn-id');
          return;
        }
        if (!connName) {
          setErr('Display Name is required.', 'conn-name');
          return;
        }
        const kind = val('conn-kind') || 'rest';
        const isMcpStdio = kind === 'mcp-stdio';
        const isMcp = isMcpStdio || kind === 'mcp-http';
        const isApi = kind !== 'webhook' && !isMcpStdio;
        const baseUrl = isApi ? val('conn-base-url') : '';
        if (isApi && (!baseUrl || !isHttpUrl(baseUrl))) {
          setErr('Base URL must be a valid http:// or https:// URL.', 'conn-base-url');
          return;
        }
        if (isMcpStdio && !val('conn-mcp-command')) {
          setErr('Command is required for stdio MCP servers.', 'conn-mcp-command');
          return;
        }
        const authType = kind === 'webhook' || isMcpStdio ? 'none' : (val('conn-auth-type') || 'none');
        let auth = { type: authType };
        if (authType === 'apiKey') {
          auth = {
            type: 'apiKey',
            apiKey: {
              in: val('conn-apikey-in') || 'header',
              name: val('conn-apikey-name') || 'X-API-Key',
              prefix: val('conn-apikey-prefix'),
            },
          };
        } else if (authType === 'oauth2') {
          const oauthGrant = val('conn-oauth-grant') || 'authorization_code';
          const authUrl = val('conn-oauth-auth-url');
          const tokenUrl = val('conn-oauth-token-url');
          if (oauthGrant === 'authorization_code' && (!authUrl || !isHttpUrl(authUrl))) {
            setErr('Authorization URL must be a valid http:// or https:// URL.', 'conn-oauth-auth-url');
            return;
          }
          if (!tokenUrl || !isHttpUrl(tokenUrl)) {
            setErr('Token URL must be a valid http:// or https:// URL.', 'conn-oauth-token-url');
            return;
          }
          auth = {
            type: 'oauth2',
            oauth2: {
              grant: oauthGrant,
              clientId: val('conn-oauth-client-id'),
              authorizeUrl: authUrl,
              tokenUrl,
              scopes: val('conn-oauth-scopes').split(',').map((s) => s.trim()).filter(Boolean),
              usePkce: oauthGrant === 'authorization_code',
              tokenAuthMethod: val('conn-oauth-token-auth') || 'client_secret_post',
              ...(oauthGrant === 'jwt_bearer' && val('conn-oauth-sa-email') ? { serviceAccountEmail: val('conn-oauth-sa-email') } : {}),
              ...(oauthGrant === 'jwt_bearer' && val('conn-oauth-subject') ? { subject: val('conn-oauth-subject') } : {}),
            },
          };
        }
        const rateRaw = val('conn-rate-limit');
        const rateNum = rateRaw === '' ? 60 : Number(rateRaw);
        if (!Number.isInteger(rateNum) || rateNum < 1 || rateNum > 600) {
          setErr('Rate Limit must be a whole number between 1 and 600.', 'conn-rate-limit');
          return;
        }
        let defaultHeaders = {};
        const dhRaw = val('conn-default-headers');
        if (dhRaw) {
          try {
            const parsedDh = JSON.parse(dhRaw);
            if (!parsedDh || typeof parsedDh !== 'object' || Array.isArray(parsedDh)) {
              setErr('Default Headers must be a JSON object.', 'conn-default-headers');
              return;
            }
            defaultHeaders = parsedDh;
          } catch {
            setErr('Default Headers JSON is invalid.', 'conn-default-headers');
            return;
          }
        }
        const maxToolsRaw = val('conn-mcp-max-tools');
        const maxToolsNum = maxToolsRaw === '' ? 50 : Number(maxToolsRaw);
        if (isMcp && (!Number.isInteger(maxToolsNum) || maxToolsNum < 1 || maxToolsNum > 200)) {
          setErr('Max Tools must be a whole number between 1 and 200.', 'conn-mcp-max-tools');
          return;
        }
        const timeoutRaw = val('conn-mcp-timeout');
        const timeoutNum = timeoutRaw === '' ? 30000 : Number(timeoutRaw);
        if (isMcp && (!Number.isInteger(timeoutNum) || timeoutNum < 1000 || timeoutNum > 300000)) {
          setErr('Timeout (ms) must be a whole number between 1000 and 300000.', 'conn-mcp-timeout');
          return;
        }
        const pathAllowlist = val('conn-allowlist').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        const allowedOrigins = val('conn-allowed-origins').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        const payload = {
          id: connId,
          name: connName,
          presetId: val('conn-preset') || 'custom',
          kind,
          baseUrl,
          credentialId: val('conn-credential-id') || null,
          allowedOrigins,
          graphqlPath: val('conn-graphql-path') || undefined,
          webhookTemplateType: val('conn-webhook-format') || 'generic',
          auth,
          pathAllowlist,
          readOnly: chk('conn-readonly'),
          allowRemoteMcp: chk('conn-allow-remote-mcp'),
          allowPrivate: chk('conn-allow-private'),
          requireApproval: val('conn-approval') || 'writes',
          rateLimitPerMin: rateNum,
          defaultHeaders,
          httpCache: {
            enabled: chk('conn-cache-enabled'),
            ttlMs: Number(val('conn-cache-ttl')) || 60000,
            maxEntries: Number(val('conn-cache-max-entries')) || 100,
            maxEntryBytes: Number(val('conn-cache-max-bytes')) || 262144,
            respectCacheControl: chk('conn-cache-respect'),
          },
          circuitBreaker: {
            enabled: chk('conn-cb-enabled'),
            failureThreshold: Number(val('conn-cb-threshold')) || 5,
            openDurationMs: Number(val('conn-cb-open-ms')) || 30000,
          },
          idempotency: {
            autoHeader: chk('conn-idemp-auto'),
            headerName: val('conn-idemp-header') || 'Idempotency-Key',
          },
          enabled: chk('conn-enabled'),
          notes: val('conn-notes'),
          ...(isMcpStdio
            ? {
                command: val('conn-mcp-command'),
                args: val('conn-mcp-args').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean),
                cwd: val('conn-mcp-cwd') || undefined,
              }
            : {}),
          ...(isMcp
            ? {
                toolPrefix: val('conn-mcp-tool-prefix') || undefined,
                exposeToolsDirectly: chk('conn-mcp-expose-direct'),
                readOnlyTools: val('conn-mcp-readonly-tools').split(',').map((s) => s.trim()).filter(Boolean),
                trustUpstreamAnnotations: chk('conn-mcp-trust-annotations'),
                allowedTools: val('conn-mcp-allowlist').split(',').map((s) => s.trim()).filter(Boolean),
                blockedTools: val('conn-mcp-blocklist').split(',').map((s) => s.trim()).filter(Boolean),
                maxTools: maxToolsNum,
                requestTimeoutMs: timeoutNum,
              }
            : {}),
        };
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/connections', payload);
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-editor-modal');
          window.showToast('Connection "' + payload.name + '" saved', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          await refreshView();
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          setErr('Save failed: ' + msg);
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-save-secrets') {
        const val = (id) => {
          const el = document.getElementById(id);
          return el && 'value' in el ? String(el.value).trim() : '';
        };
        const setErr = (msg, focusId) => {
          if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.setModalError) {
            window.lmcpConnectorHelpers.setModalError('conn-secrets-error', msg);
          }
          if (focusId) {
            const fel = document.getElementById(focusId);
            if (fel instanceof HTMLElement) fel.focus();
          }
          if (msg) window.showToast(msg, { type: 'error' });
        };
        setErr('');
        const id = val('conn-secret-id').toLowerCase();
        if (!id || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) {
          setErr('Enter a valid Connection ID first.', 'conn-secret-id');
          return;
        }
        const secrets = {};
        const tok = val('conn-secret-token');
        const wh = val('conn-secret-webhook-url');
        const user = val('conn-secret-username');
        const passEl = document.getElementById('conn-secret-password');
        const pass = passEl && 'value' in passEl ? String(passEl.value) : '';
        const clientSecretEl = document.getElementById('conn-secret-client-secret');
        const clientSecret = clientSecretEl && 'value' in clientSecretEl ? String(clientSecretEl.value) : '';
        if (wh) {
          try {
            const parsedWh = new URL(wh);
            if (parsedWh.protocol !== 'http:' && parsedWh.protocol !== 'https:') throw new Error('scheme');
          } catch {
            setErr('Webhook URL must be a valid http:// or https:// URL.', 'conn-secret-webhook-url');
            return;
          }
          secrets.webhookUrl = wh;
        }
        if (tok) secrets.apiKey = tok;
        if (user) secrets.username = user;
        if (pass) secrets.password = pass;
        if (clientSecret) secrets.clientSecret = clientSecret;
        const whSecretEl = document.getElementById('conn-secret-webhook-secret');
        const whSecret = whSecretEl && 'value' in whSecretEl ? String(whSecretEl.value).trim() : '';
        if (whSecret) secrets.webhookSecret = whSecret;
        const saJsonEl = document.getElementById('conn-secret-sa-json');
        const saJson = saJsonEl && 'value' in saJsonEl ? String(saJsonEl.value).trim() : '';
        if (saJson) secrets.serviceAccountJson = saJson;
        if (Object.keys(secrets).length === 0) {
          setErr('Enter at least one credential field to update.');
          return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/secrets', { id, secrets });
          if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.clearSecretFields) {
            window.lmcpConnectorHelpers.clearSecretFields();
          }
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-secrets-modal');
          window.showToast('Credentials updated for "' + id + '"', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          await refreshView();
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          setErr('Secret update failed: ' + msg);
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-test') {
        const id = btn.getAttribute('data-conn-id') || '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/connector/test', { id });
          window.showToast('Connection "' + id + '" healthy' + (data && data.status ? ' (HTTP ' + data.status + ')' : ''), { type: 'success' });
        } catch (err) {
          window.showToast('Test failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          await refreshView();
        }
        return;
      }
      if (action === 'conn-toggle') {
        const id = btn.getAttribute('data-conn-id') || '';
        const name = btn.getAttribute('data-conn-name') || id;
        const enabled = btn.getAttribute('data-enabled') === 'true';
        const prevDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/toggle', { id, enabled });
          btn.setAttribute('data-enabled', enabled ? 'false' : 'true');
          btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
          btn.setAttribute('data-tooltip', enabled ? 'Disable connection' : 'Enable connection');
          btn.setAttribute('aria-label', (enabled ? 'Disable ' : 'Enable ') + name);
          btn.classList.toggle('btn-danger-hover', enabled);
          const statusPill = btn.closest('tr')?.querySelector('[data-conn-status]');
          if (statusPill) {
            statusPill.textContent = enabled ? 'Enabled' : 'Disabled';
            statusPill.classList.toggle('ok', enabled);
          }
          window.showToast('Connection "' + name + '" ' + (enabled ? 'enabled' : 'disabled'), { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          await refreshView();
        } catch (err) {
          window.showToast('Toggle failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = prevDisabled;
        }
        return;
      }
      if (action === 'conn-delete') {
        const id = btn.getAttribute('data-conn-id') || '';
        const name = btn.getAttribute('data-conn-name') || id;
        const ok = await window.lmcpConfirm({
          title: 'Delete Connection',
          message: 'Permanently delete "' + name + '" (' + id + ') and its stored credentials?',
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!ok) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/delete', { id });
          window.showToast('Connection "' + id + '" deleted', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          await refreshView();
        } catch (err) {
          window.showToast('Delete failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-oauth-connect') {
        if (btn.getAttribute('data-loopback-locked') === 'true' || btn.disabled) return;
        const id = btn.getAttribute('data-conn-id') || '';
        window.location.href = '/connector/oauth/start?id=' + encodeURIComponent(id);
        return;
      }
      if (action === 'conn-mcp-refresh') {
        const id = btn.getAttribute('data-conn-id') || '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/mcp/refresh', { id });
          window.showToast('Refreshed MCP tools for "' + id + '"', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-mcp');
          await refreshView();
        } catch (err) {
          window.showToast('MCP refresh failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-mcp-disconnect') {
        const id = btn.getAttribute('data-conn-id') || '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/mcp/disconnect', { id });
          window.showToast('Disconnected MCP server "' + id + '"', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-mcp');
          await refreshView();
        } catch (err) {
          window.showToast('MCP disconnect failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-cache-clear') {
        const el = document.getElementById('conn-id');
        const connId = el && 'value' in el ? String(el.value).trim().toLowerCase() : '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/cache/clear', connId ? { connectionId: connId } : {});
          window.showToast(connId ? 'HTTP cache cleared for "' + connId + '"' : 'All HTTP caches cleared', { type: 'success' });
        } catch (err) {
          window.showToast('Clear cache failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-copy-webhook-url') {
        const el = document.getElementById('conn-inbound-webhook-url');
        const txt = el && 'value' in el ? String(el.value).trim() : '';
        if (!txt) {
          const idEl = document.getElementById('conn-id');
          if (idEl instanceof HTMLElement) idEl.focus();
          window.showToast('Enter a Connection ID first.', { type: 'error' });
          return;
        }
        const urlOnly = txt.replace(/^POST\\s+/i, '');
        await window.lmcpCopyWithToast(urlOnly, 'Inbound webhook URL copied.');
        return;
      }
      if (action === 'conn-cred-open-new') {
        if (window.lmcpConnectorWizard) window.lmcpConnectorWizard.openCredModalNew('');
        return;
      }
      if (action === 'conn-cred-copy-from') {
        const cid = btn.getAttribute('data-conn-id') || '';
        if (window.lmcpConnectorWizard) window.lmcpConnectorWizard.openCredModalNew(cid);
        return;
      }
      if (action === 'conn-cred-edit') {
        const cid = btn.getAttribute('data-cred-id') || '';
        if (window.lmcpConnectorWizard) window.lmcpConnectorWizard.openCredModalEdit(cid);
        return;
      }
      if (action === 'conn-cred-save') {
        if (window.lmcpConnectorWizard) await window.lmcpConnectorWizard.saveCredModal(btn);
        return;
      }
      if (action === 'conn-cred-delete') {
        const cid = btn.getAttribute('data-cred-id') || '';
        if (!cid) return;
        const ok = await window.lmcpConfirm({
          title: 'Delete Shared Credential Profile',
          message: 'Delete shared credential profile "' + cid + '"? This is blocked if any connection still references it.',
          confirmLabel: 'Delete Profile',
          danger: true,
        });
        if (!ok) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/credentials/delete', { id: cid });
          window.showToast('Credential profile "' + cid + '" deleted', { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast(err && err.message ? err.message : String(err), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-webhook-ack' || action === 'conn-webhook-replay') {
        const eventId = btn ? btn.getAttribute('data-event-id') || '' : '';
        if (!eventId) return;
        const endpoint = action === 'conn-webhook-ack' ? '/api/connector/webhooks/ack' : '/api/connector/webhooks/replay';
        try {
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          const res = await window.apiFetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ eventId }),
          });
          if (!res.ok) throw new Error((res.data && res.data.error) || 'Webhook action failed.');
          window.showToast(action === 'conn-webhook-ack' ? 'Webhook event acknowledged.' : 'Webhook event replayed.', { type: 'ok' });
          await refreshView();
        } catch (err) {
          window.showToast(err && err.message ? err.message : String(err), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-circuit-reset') {
        const el = document.getElementById('conn-id');
        const connId = el && 'value' in el ? String(el.value).trim().toLowerCase() : '';
        if (!connId) {
          window.showToast('Save or select a connection first to reset its circuit breaker.', { type: 'error' });
          return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/circuit/reset', { connectionId: connId });
          window.showToast('Circuit breaker reset for "' + connId + '"', { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Circuit reset failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-oauth-disconnect') {
        const id = btn.getAttribute('data-conn-id') || '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/oauth/disconnect', { id });
          window.showToast('OAuth disconnected for "' + id + '"', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          await refreshView();
        } catch (err) {
          window.showToast('Disconnect failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'conn-action-save' || action === 'conn-action-delete') {
        const val = (id) => {
          const el = document.getElementById(id);
          return el && 'value' in el ? String(el.value).trim() : '';
        };
        const setErr = (msg, focusId) => {
          if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.setModalError) {
            window.lmcpConnectorHelpers.setModalError('conn-actions-error', msg);
          }
          if (focusId) {
            const fel = document.getElementById(focusId);
            if (fel instanceof HTMLElement) fel.focus();
          }
          if (msg) window.showToast(msg, { type: 'error' });
        };
        setErr('');
        const connectionId = val('conn-action-conn-id').toLowerCase();
        const actionId = val('conn-action-id').toLowerCase();
        const slugRe = /^[a-z0-9][a-z0-9-]{0,47}$/;
        if (!connectionId || !slugRe.test(connectionId)) {
          setErr('Enter a valid Connection ID.', 'conn-action-conn-id');
          return;
        }
        if (!actionId || !slugRe.test(actionId)) {
          setErr('Enter a valid Action ID (slug).', 'conn-action-id');
          return;
        }
        const op = action === 'conn-action-delete' ? 'delete' : 'upsert';
        const pathTemplate = val('conn-action-path');
        if (op === 'upsert' && (!pathTemplate || !pathTemplate.startsWith('/'))) {
          setErr('Path Template must start with "/".', 'conn-action-path');
          return;
        }
        if (op === 'delete') {
          const ok = await window.lmcpConfirm({
            title: 'Delete Saved Action',
            message: 'Delete saved action "' + actionId + '" from connection "' + connectionId + '"?',
            confirmLabel: 'Delete Action',
            danger: true,
          });
          if (!ok) return;
        }
        const body = op === 'delete'
          ? { connectionId, op, actionId }
          : {
              connectionId,
              op,
              action: {
                id: actionId,
                name: val('conn-action-name') || actionId,
                method: val('conn-action-method') || 'GET',
                pathTemplate,
                description: val('conn-action-desc'),
                ...(window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.getPendingActionExtras && window.lmcpConnectorHelpers.getPendingActionExtras()
                  ? window.lmcpConnectorHelpers.getPendingActionExtras()
                  : {}),
              },
            };
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/connector/actions', body);
          if (window.lmcpConnectorHelpers && window.lmcpConnectorHelpers.clearActionFields) {
            window.lmcpConnectorHelpers.clearActionFields();
          }
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('conn-actions-modal');
          window.showToast('Saved Action "' + actionId + '" ' + (op === 'delete' ? 'deleted' : 'saved'), { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-connector-connections');
          await refreshView();
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          setErr('Saved Action error: ' + msg);
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
    `,
  });

  const taskAgentScript = renderTaskAgentClientScript({
    serviceId: 'connector',
    sectionId: 'sec-connector-agent',
    taskAgent,
    agentProbe,
  });

  const widgetsScript = renderConnectorWidgetsScript({
    connections,
    presets,
    dashboardBaseUrl,
  });

  return renderDashboardShell({
    title: 'Local Connector',
    activeId: 'connector',
    navItems: buildServiceNavItems(
      /** @type {any[]} */ (state.navServices ?? state.services ?? []),
      Boolean(state.paused)
    ),
    topbarActionsHtml,
    bodyHtml,
    scriptHtml: `${scriptHtml}\n${taskAgentScript}\n${widgetsScript}\n${renderConnectorWizardScript()}`,
    paused: Boolean(state.paused),
    advancedMode: Boolean(state.advancedMode ?? /** @type {any} */ (state.settings)?.dashboardAdvancedMode),
  });
}
