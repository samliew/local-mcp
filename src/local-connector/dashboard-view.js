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
import { ICONS } from '../shared/dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderFormModalHtml,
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
import { listConnectorPresets } from './presets.js';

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
          ? `<span class="pill ok">Healthy</span>`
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

      return `<tr>
        <td class="col-name">
          <div><strong>${escapeHtml(name)}</strong> <span class="mono muted">${escapeHtml(id)}</span></div>
          <div class="meta mono mono-url">${escapeHtml(kind === 'webhook' ? String(c.webhookUrlMasked || 'Webhook') : String(c.baseUrl || ''))}</div>
        </td>
        <td class="nowrap muted mono">${escapeHtml(preset)} · ${escapeHtml(kind)}</td>
        <td class="mono">${escapeHtml(authLabel)}</td>
        <td class="col-badges">
          <div class="chip-wrap">
            ${enabled ? `<span class="pill ok" data-conn-status="${escapeHtml(id)}">Enabled</span>` : `<span class="pill" data-conn-status="${escapeHtml(id)}">Disabled</span>`}
            ${approval && approval !== 'writes' ? `<span class="pill">${escapeHtml(approval)}</span>` : ''}
            ${actionsCount > 0 ? `<span class="pill">${actionsCount} act</span>` : ''}
          </div>
        </td>
        <td class="nowrap">${healthPill}</td>
        <td class="text-right nowrap">
          <div class="row-actions">
            <button type="button" class="btn btn-icon" data-action="conn-test" data-conn-id="${escapeHtml(id)}" aria-label="Test ${escapeHtml(name)}" data-tooltip="Test connectivity">${ICONS.zap}</button>
            ${
              authType === 'oauth2' && oauth2Cfg.grant !== 'client_credentials'
                ? oauthConnected
                  ? `<button type="button" class="btn btn-sm warn" data-action="conn-oauth-disconnect" data-conn-id="${escapeHtml(id)}">Disconnect</button>`
                  : isSameMachine
                    ? `<button type="button" class="btn btn-sm primary" data-action="conn-oauth-connect" data-conn-id="${escapeHtml(id)}">Connect</button>`
                    : `<button type="button" class="btn btn-sm" disabled aria-disabled="true" data-loopback-locked="true" data-tooltip="OAuth connection must be started from the same machine.">Connect</button>`
                : ''
            }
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

      function setModalError(errorElId, msg) {
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(errorElId, msg);
      }

      function clearSecretFields() {
        [
          'conn-secret-id',
          'conn-secret-token',
          'conn-secret-webhook-url',
          'conn-secret-username',
          'conn-secret-password',
          'conn-secret-client-secret',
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

      function clearActionFields() {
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
        setModalError('conn-actions-error', '');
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
          setVal('conn-allowlist', '');
          setVal('conn-approval', 'writes');
          setVal('conn-rate-limit', '60');
          setVal('conn-notes', '');
          setVal('conn-mcp-command', '');
          setVal('conn-mcp-args', '');
          setVal('conn-mcp-cwd', '');
          setVal('conn-mcp-allowlist', '');
          setVal('conn-mcp-blocklist', '');
          setVal('conn-mcp-max-tools', '50');
          setVal('conn-mcp-timeout', '30000');
          setChk('conn-readonly', false);
          setChk('conn-enabled', true);
          clearSecretFields();
          clearActionFields();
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
        setVal('conn-allowlist', Array.isArray(conn.pathAllowlist) ? conn.pathAllowlist.join('\\n') : '');
        setVal('conn-approval', conn.requireApproval || 'writes');
        setVal('conn-rate-limit', String(conn.rateLimitPerMin || 60));
        setVal('conn-notes', conn.notes || '');
        setVal('conn-mcp-command', conn.command || '');
        setVal('conn-mcp-args', Array.isArray(conn.args) ? conn.args.join('\\n') : '');
        setVal('conn-mcp-cwd', conn.cwd || '');
        setVal('conn-mcp-allowlist', Array.isArray(conn.allowedTools) ? conn.allowedTools.join(', ') : '');
        setVal('conn-mcp-blocklist', Array.isArray(conn.blockedTools) ? conn.blockedTools.join(', ') : '');
        setVal('conn-mcp-max-tools', String(conn.maxTools || 50));
        setVal('conn-mcp-timeout', String(conn.requestTimeoutMs || 30000));
        setChk('conn-readonly', Boolean(conn.readOnly));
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
        setVal('conn-graphql-path', preset.graphqlPath || '');
        setVal('conn-webhook-format', preset.webhookTemplateType || 'generic');
        const defaultAuth = preset.defaultAuth || { type: (preset.authTypes && preset.authTypes[0]) || 'none' };
        setVal('conn-auth-type', defaultAuth.type || 'none');
        if (defaultAuth.type === 'apiKey' && defaultAuth.apiKey) {
          setVal('conn-apikey-in', defaultAuth.apiKey.in || 'header');
          setVal('conn-apikey-name', defaultAuth.apiKey.name || 'X-API-Key');
          setVal('conn-apikey-prefix', defaultAuth.apiKey.prefix || '');
        }
        if (defaultAuth.type === 'oauth2' && defaultAuth.oauth2) {
          setVal('conn-oauth-grant', defaultAuth.oauth2.grant || 'authorization_code');
          setVal('conn-oauth-auth-url', defaultAuth.oauth2.authorizeUrl || '');
          setVal('conn-oauth-token-url', defaultAuth.oauth2.tokenUrl || '');
          setVal('conn-oauth-scopes', Array.isArray(defaultAuth.oauth2.scopes) ? defaultAuth.oauth2.scopes.join(', ') : '');
          setVal('conn-oauth-token-auth', defaultAuth.oauth2.tokenAuthMethod || 'client_secret_post');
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
        show('conn-mcp-fields', isMcp);
        show('conn-mcp-stdio-fields', isMcpStdio);
        show('conn-webhook-fields', kind === 'webhook');
        show('conn-apikey-fields', isApi && authType === 'apiKey');
        show('conn-oauth-fields', isApi && authType === 'oauth2');
      }

      const connCloseBound = new WeakSet();
      function bindFormListeners() {
        syncConnMetaFromDom();
        const kindEl = document.getElementById('conn-kind');
        const authEl = document.getElementById('conn-auth-type');
        if (kindEl) kindEl.onchange = updateAuthVisibility;
        if (authEl) authEl.onchange = updateAuthVisibility;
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
        setModalError,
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

  const pageMetaJson = JSON.stringify({
    connections,
    presets,
    dashboardBaseUrl,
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
            'Pick a preset (GitHub, Google, Notion, Slack, Ollama, Home Assistant, Discord) or custom API, then save credentials in the write-only secret form.',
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
                <a class="btn" href="#sec-connector-connections">Connections</a>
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
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="conn-secrets-modal">Update Credentials…</button>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="conn-actions-modal">Saved Actions…</button>
          </div>
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Configured Connections">
            <table aria-label="Configured connectors">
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
            subtitle: 'Configure API base URL, authentication, approval policy, and path allowlists.',
            size: 'lg',
            bodyHtml: `<div id="conn-editor-panel">
            <div class="controls mb-8">
              <button type="button" class="btn btn-sm" data-action="conn-form-reset">Reset Form</button>
            </div>
            <div class="row mt-10">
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

            <div id="conn-api-fields">
              <div class="row mt-10">
                <div class="field">
                  <label for="conn-base-url">Base URL (origin-locked)</label>
                  <input id="conn-base-url" type="text" data-no-autosave="true" placeholder="https://api.github.com" />
                </div>
                <div class="field">
                  <label for="conn-graphql-path">GraphQL Path (optional)</label>
                  <input id="conn-graphql-path" type="text" data-no-autosave="true" placeholder="/graphql" />
                </div>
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

            <div id="conn-mcp-fields" class="mt-10 hidden">
              <div id="conn-mcp-stdio-fields" class="row mt-10">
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
                <label for="conn-rate-limit">Rate Limit (req / min)</label>
                <input id="conn-rate-limit" type="number" min="1" max="6000" data-no-autosave="true" value="60" />
              </div>
              <div class="field">
                <label for="conn-notes">Notes (optional)</label>
                <input id="conn-notes" type="text" data-no-autosave="true" placeholder="Optional description" />
              </div>
            </div>

            <div class="row mt-10">
              <div class="field">
                <label for="conn-allowlist">Path Allowlist (one per line, e.g. <code>GET /repos/**</code>; blank = allow all)</label>
                <textarea id="conn-allowlist" rows="3" data-no-autosave="true" placeholder="GET /repos/**&#10;POST /repos/*/issues"></textarea>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="conn-readonly">
                      <span class="toggle-title">Connection Read-Only</span>
                      <span class="switch"><input id="conn-readonly" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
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
            </div>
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
              <div class="field">
                <label for="conn-secret-token">Bearer Token / API Key</label>
                <input id="conn-secret-token" type="password" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
              <div class="field">
                <label for="conn-secret-webhook-url">Webhook URL (for webhook connections)</label>
                <input id="conn-secret-webhook-url" type="password" autocomplete="off" data-no-autosave="true" placeholder="https://discord.com/api/webhooks/..." />
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <label for="conn-secret-username">Basic Auth Username</label>
                <input id="conn-secret-username" type="text" autocomplete="off" data-no-autosave="true" placeholder="Username" />
              </div>
              <div class="field">
                <label for="conn-secret-password">Basic Auth Password</label>
                <input id="conn-secret-password" type="password" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
              <div class="field">
                <label for="conn-secret-client-secret">OAuth Client Secret</label>
                <input id="conn-secret-client-secret" type="password" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing" />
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
        </div>
      </details>
    </div>

    <div id="sec-connector-mcp" class="card section">
      <details class="sec-details" data-section-id="sec-connector-mcp"${sectionOpenAttr(collapsed, 'sec-connector-mcp')}>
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

    <div id="sec-connector-presets" class="card section">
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
                  <th scope="col" class="col-badges">Auth</th>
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
                      <td class="col-badges"><div class="chip-wrap">${(p.authTypes ?? []).length ? (p.authTypes ?? []).map((a) => `<span class="pill">${escapeHtml(a)}</span>`).join('') : '<span class="pill">none</span>'}</div></td>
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
              <label for="set-conn-rate">Default Rate Limit (req/min)</label>
              <input id="set-conn-rate" type="number" min="1" max="6000" data-autosave-key="defaultRateLimitPerMin" value="${connSettings.defaultRateLimitPerMin}" />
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
      'sec-connector-mcp',
      'sec-connector-presets',
      'sec-connector-security',
      'sec-connector-agent',
      'sec-connector-audit',
    ],
    extraActionsJs: `
      if (action === 'conn-open-new') {
        if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.resetForm();
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
        return;
      }
      if (action === 'conn-use-preset') {
        const pid = btn.getAttribute('data-preset-id') || '';
        if (window.lmcpConnectorHelpers) window.lmcpConnectorHelpers.applyPreset(pid);
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('conn-editor-modal');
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
          if (oauthGrant !== 'client_credentials' && (!authUrl || !isHttpUrl(authUrl))) {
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
              usePkce: oauthGrant !== 'client_credentials',
              tokenAuthMethod: val('conn-oauth-token-auth') || 'client_secret_post',
            },
          };
        }
        const rateRaw = val('conn-rate-limit');
        const rateNum = rateRaw === '' ? 60 : Number(rateRaw);
        if (!Number.isInteger(rateNum) || rateNum < 1 || rateNum > 6000) {
          setErr('Rate Limit must be a whole number between 1 and 6000.', 'conn-rate-limit');
          return;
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
        const payload = {
          id: connId,
          name: connName,
          presetId: val('conn-preset') || 'custom',
          kind,
          baseUrl,
          graphqlPath: val('conn-graphql-path') || undefined,
          webhookTemplateType: val('conn-webhook-format') || 'generic',
          auth,
          pathAllowlist,
          readOnly: chk('conn-readonly'),
          requireApproval: val('conn-approval') || 'writes',
          rateLimitPerMin: rateNum,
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
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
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
    scriptHtml: `${scriptHtml}\n${taskAgentScript}\n${widgetsScript}`,
    paused: Boolean(state.paused),
  });
}
