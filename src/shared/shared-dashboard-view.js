// @ts-check
import { getVersionedAssetUrl } from './static-assets.js';
import { renderConnectWizardClientJs, renderConnectWizardModalHtml } from './connect-wizard-view.js';
import { renderProviderWizardClientJs, renderProviderWizardModalHtml } from './provider-wizard-view.js';
import { renderAuditRowsHtml, renderAuditTableHeadHtml } from './audit-formatter.js';
import { renderLocalTimestampAttrs } from './dashboard-datetime.js';
import { ICONS, renderTableWrapHtml, renderSwitchHtml } from './dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell, resolveServiceStatusPill } from './dashboard-shell.js';
import {
  renderFormModalHtml,
  renderConnectionSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderReopenSetupButton,
  renderSetupSection,
} from './service-dashboard-helpers.js';
import { resolvePageSetupDismissed } from './settings-store.js';

/**
 * Renders the Shared Settings & Multi-Service Overview view (`/`).
 *
 * @param {{
 *   settings?: {
 *     readOnlyMode?: boolean,
 *     assistantProvider?: string,
 *     assistantModel?: string,
 *     notifyEnabled?: boolean,
 *     trayEnabled?: boolean,
 *     autoOpenDashboard?: boolean,
 *     dashboardAdvancedMode?: boolean,
 *     dashboardLanEnabled?: boolean,
 *     dashboardLanAllowlist?: string,
 *     auditRetentionDays?: number,
 *     cloudflareHostname?: string,
 *     tunnelSecrets?: { cloudflareTokenConfigured?: boolean },
 *     linkMode?: 'oauth' | 'token',
 *     dashboardSetupDismissed?: boolean,
 *     dashboardSetupDismissedPages?: Record<string, boolean>,
 *     dashboardSetupSteps?: Record<string, 'done' | 'pending' | 'skipped'>,
 *     dashboardCollapsedSections?: Record<string, boolean>,
 *     agentDisabledProviders?: string[],
 *     agentLocalModels?: Record<string, string>,
 *     agentCustomLocalUrl?: string,
 *     agentCustomLocalModel?: string,
 *     agentCustomCloudUrl?: string,
 *     agentCustomCloudModel?: string,
 *     agentOpenRouterModel?: string,
 *     agentOpenAiModel?: string,
 *     agentGoogleAiModel?: string,
 *     agentVertexProject?: string,
 *     agentVertexLocation?: string,
 *     agentVertexModel?: string,
 *     agentAnthropicModel?: string,
 *     webhooks?: Record<string, unknown>,
 *   },
 *   services: import('./service-plugin.js').ServiceHealthStatus[],
 *   tunnel: import('./tunnel-manager.js').TunnelStatusSnapshot,
 *   linkMode: 'oauth' | 'token',
 *   keys: import('./keyring-store.js').PublicKeyringEntry[],
 *   pendingOAuth: import('./oauth-server.js').PendingAuthorization[],
 *   oauthClients: Array<import('./oauth-server.js').OAuthClientRecord & { activeTokens: number }>,
 *   urls?: Record<string, string | null | { oauthUrl?: string, tokenUrl?: string, localUrl?: string }>,
 *   dashboardLanUrls?: string[],
 *   startup?: { supported?: boolean, enabled?: boolean },
 *   elevatedHelper?: { active?: boolean, method?: string, taskInstalled?: boolean, taskAllowElevatedTerminal?: boolean },
 *   isSameMachine?: boolean,
 *   isLoopback?: boolean,
 *   canRunMaintenance?: boolean,
 *   isWindows?: boolean,
 *   proxy?: { paused?: boolean, totalRequests?: number },
 *   agent?: import('./llm-providers.js').ProviderProbeSummary | null,
 *   extraTools?: Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   diagnostics?: Array<{ severity?: string }>,
 * }} state
 * @returns {string}
 */
export function renderSharedDashboardView(state) {
  const isPaused = Boolean(state.proxy?.paused);
  const navItems = buildServiceNavItems(state.services, isPaused);

  const totalRequests = state.proxy?.totalRequests ?? 0;
  const readOnlyMode = Boolean(state.settings?.readOnlyMode);
  const notifyEnabled = state.settings?.notifyEnabled !== false;
  const trayEnabled = state.settings?.trayEnabled !== false;
  const autoOpenDashboard = Boolean(state.settings?.autoOpenDashboard);
  const dashboardAdvancedMode = Boolean(state.settings?.dashboardAdvancedMode);
  const dashboardLanEnabled = Boolean(state.settings?.dashboardLanEnabled);
  const dashboardLanAllowlist = state.settings?.dashboardLanAllowlist ?? '';
  const dashboardLanUrls = Array.isArray(state.dashboardLanUrls) ? state.dashboardLanUrls : [];
  const auditRetentionDays = state.settings?.auditRetentionDays ?? 14;
  const webhooksSettings =
    /** @type {{ enabled?: boolean, events?: string[], targets?: Array<{ id: string, type: string, url: string, chatId?: string, enabled?: boolean, secretConfigured?: boolean }> }} */ (
      state.settings?.webhooks ?? {}
    );
  const webhooksEnabled = Boolean(webhooksSettings.enabled);
  const webhookEvents = new Set(
    Array.isArray(webhooksSettings.events)
      ? webhooksSettings.events
      : ['approval_requested', 'tunnel_failed', 'job_completed']
  );
  const webhookTargets = Array.isArray(webhooksSettings.targets) ? webhooksSettings.targets : [];
  const webhookTargetsHtml =
    webhookTargets.length === 0
      ? '<p class="muted mt-6 mb-0">No webhook targets configured yet.</p>'
      : renderTableWrapHtml({
          label: 'Webhook targets',
          className: 'mt-8',
          tableHtml: `<table aria-label="Webhook targets">
          <thead><tr><th scope="col">Type</th><th scope="col">Endpoint / Chat</th><th scope="col">Secret</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${webhookTargets
              .map(
                (t) => `<tr>
                  <td class="mono">${escapeHtml(t.type)}</td>
                  <td class="mono">${escapeHtml(t.type === 'telegram' && t.chatId ? `chat:${t.chatId}` : t.url)}</td>
                  <td>${t.secretConfigured ? '<span class="pill ok" data-tooltip="A signing secret or bearer token is configured for this webhook.">SET</span>' : '<span class="muted">None</span>'}</td>
                  <td class="text-right nowrap">
                    <button type="button" class="btn" data-action="test-webhook" data-webhook-id="${escapeHtml(t.id)}">Test</button>
                    <button type="button" class="btn danger" data-action="remove-webhook" data-webhook-id="${escapeHtml(t.id)}">Remove</button>
                  </td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>`,
        });
  const startupEnabled = Boolean(state.startup?.enabled);
  const startupSupported = Boolean(state.startup?.supported);
  const isWindows = state.isWindows !== undefined ? Boolean(state.isWindows) : process.platform === 'win32';
  const isSameMachine = state.isSameMachine !== undefined ? Boolean(state.isSameMachine) : true;
  const isLoopback = state.isLoopback !== undefined ? Boolean(state.isLoopback) : isSameMachine;
  const elevatedTaskInstalled = Boolean(state.elevatedHelper?.taskInstalled);
  const elevatedTaskTerminal = Boolean(state.elevatedHelper?.taskAllowElevatedTerminal);
  const cfHostname = state.settings?.cloudflareHostname ?? '';
  const setupDismissed = resolvePageSetupDismissed(state.settings, 'shared');
  const setupStepStates = /** @type {Record<string, 'done' | 'pending' | 'skipped'>} */ (
    state.settings?.dashboardSetupSteps ?? {}
  );
  const collapsedSections = state.settings?.dashboardCollapsedSections ?? {};
  /** @param {string} secId */
  const secOpen = (secId) => (!collapsedSections[secId] ? ' open' : '');
  const activeServicesCount = state.services.filter((s) => s.enabled !== false && s.state === 'running').length;
  const enabledServicesCount = state.services.filter((s) => s.enabled).length;
  const hasServiceIssue = state.services.some((s) => s.enabled !== false && s.state !== 'running');
  const hasDiagnosticsIssue =
    Array.isArray(state.diagnostics) &&
    state.diagnostics.some((d) => d && (d.severity === 'degraded' || d.severity === 'warning'));
  const runRepairWarn = hasServiceIssue || hasDiagnosticsIssue;
  const tunnelOnline = Boolean(state.tunnel.active && state.tunnel.publicBaseUrl);
  const tunnelStatusLabel = state.tunnel.provider === 'none' ? 'LOCAL-ONLY' : tunnelOnline ? 'ONLINE' : 'OFFLINE';
  const tunnelStatusPillClass =
    state.tunnel.provider === 'none' ? 'info' : tunnelOnline ? 'ok' : state.tunnel.lastError ? 'err' : 'warn';
  const tunnelHealth = /** @type {{ state?: string } | null} */ (state.tunnel.details?.health ?? null);
  const tunnelHealthState = tunnelHealth?.state ?? null;
  const tunnelHealthClass =
    tunnelHealthState === 'HEALTHY'
      ? 'ok'
      : tunnelHealthState === 'FAILED'
        ? 'err'
        : tunnelHealthState
          ? 'warn'
          : 'info';
  const isQuickTunnel = state.tunnel.provider === 'cloudflare-quick';

  const serviceCardsHtml = state.services
    .map((s) => {
      const { text: statusText, pillClass } = resolveServiceStatusPill(s, isPaused);
      const svcHasIssue = s.enabled !== false && s.state !== 'running';
      return `<div class="card svc-card" data-service="${escapeHtml(s.id)}" data-service-card="${escapeHtml(s.id)}">
        <h2>
          <a class="svc-card-link" href="${escapeHtml(s.dashboardPath)}" data-tooltip="Open ${escapeHtml(s.name)} dashboard"><span>${escapeHtml(s.name)}</span>${ICONS.chevronRight}</a>
          <span class="pill ${pillClass}">${escapeHtml(statusText)}</span>
        </h2>
        <div class="meta mt-6" data-service-telemetry="${escapeHtml(s.id)}">Total Requests: ${s.totalRequests ?? 0} • Active Sessions: ${s.activeSessions ?? 0}</div>
        <div class="row mt-8">${
          isLoopback
            ? `
          <button type="button" class="btn btn-sm" data-action="toggle-tray" data-service="${escapeHtml(s.id)}" data-enabled="${s.trayEnabled ? 'false' : 'true'}" aria-pressed="${s.trayEnabled ? 'true' : 'false'}" data-tooltip="Show or hide this service in the system tray menu.">
            Tray: ${s.trayEnabled ? 'ON' : 'OFF'}
          </button>`
            : ''
        }${
          isWindows && (s.id === 'desktop' || s.id === 'terminal')
            ? (() => {
                const elevOn = Boolean(s.details && /** @type {Record<string, unknown>} */ (s.details).allowElevated);
                const svcRo = Boolean(
                  state.settings?.readOnlyMode ||
                  (s.details && /** @type {Record<string, unknown>} */ (s.details).readOnly)
                );
                const elevTooltip = svcRo
                  ? 'Blocked while Read-Only Mode is ON.'
                  : !isSameMachine
                    ? 'Loopback only: open this dashboard on localhost to toggle Elevated Access.'
                    : `Enable or disable Administrator (Elevated) access for ${s.name} (loopback only).`;
                const elevDisabled = svcRo || !isSameMachine;
                return `
          <span class="row" data-tooltip="${escapeHtml(elevTooltip)}"><button type="button" class="btn btn-sm${elevOn ? ' warn' : ''}" data-action="toggle-elevated" data-service="${escapeHtml(s.id)}" data-enabled="${elevOn ? 'false' : 'true'}" aria-pressed="${elevOn ? 'true' : 'false'}" data-label-prefix="Elevated Access" data-loopback-locked="${isSameMachine ? 'false' : 'true'}"${elevDisabled ? ' disabled' : ''}>Elevated Access: ${elevOn ? 'ON' : 'OFF'}</button></span>`;
              })()
            : ''
        }
        </div>
        <div class="row mt-8">
          <button type="button" class="btn btn-sm${s.enabled ? ' btn-danger-hover' : ''}" data-action="toggle-service" data-service="${escapeHtml(s.id)}" data-enabled="${s.enabled ? 'false' : 'true'}" aria-pressed="${s.enabled ? 'true' : 'false'}" aria-label="${s.enabled ? 'Disable' : 'Enable'} ${escapeHtml(s.name)}" data-tooltip="${s.enabled ? 'Disable' : 'Enable'} ${escapeHtml(s.name)}">
            ${ICONS.power}<span class="btn-label-hide-sm">${s.enabled ? 'Disable' : 'Enable'}</span>
          </button>
          <button type="button" class="btn btn-sm" data-action="restart-service" data-service="${escapeHtml(s.id)}" data-mode="quick" aria-label="Quick Restart ${escapeHtml(s.name)}" data-tooltip="Reload this service's handler without restarting the daemon.">${ICONS.rotateCw}<span class="btn-label-hide-sm">Reload</span></button>
          <button type="button" class="btn btn-sm btn-danger-hover" data-action="restart-service" data-service="${escapeHtml(s.id)}" data-mode="full" aria-label="Full Restart ${escapeHtml(s.name)}" data-tooltip="Fully stop and restart this service process.">${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart</span></button>
          <button type="button" class="btn btn-sm${svcHasIssue ? ' warn' : ''}" data-action="self-repair-service" data-service="${escapeHtml(s.id)}" aria-label="Self-Repair ${escapeHtml(s.name)}" data-tooltip="Run diagnostics and auto-repair for this service.">${ICONS.wrench}<span class="btn-label-hide-sm">Repair</span></button>
        </div>
      </div>`;
    })
    .join('\n');

  const toolProfileOptions = [
    'all',
    'auto',
    'minimal_coding',
    'codex_compat',
    'code',
    'readonly',
    'browser-readonly',
    'automation',
    'web',
    'ops',
    'minimal',
    'custom',
  ];
  const toolProfileOptionsHtml = toolProfileOptions
    .map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`)
    .join('');

  const keysRowsHtml = state.keys
    .map(
      (k) => `<tr>
        <td>${escapeHtml(k.name)} ${k.active ? '<span class="pill ok">ACTIVE</span>' : ''}</td>
        <td class="mono">${escapeHtml(k.maskedKey ?? k.fingerprint ?? '…')}</td>
        <td><span class="pill">${escapeHtml(k.toolProfile ?? 'all')}</span></td>
        <td>${escapeHtml(k.allowedServices ? k.allowedServices.join(', ') : 'All services')}</td>
        <td class="row">
          <button type="button" class="btn" data-action="edit-key" data-key-id="${escapeHtml(k.id)}" data-key-name="${escapeHtml(k.name)}" data-key-profile="${escapeHtml(k.toolProfile ?? 'all')}" data-key-allowed-tools="${escapeHtml(Array.isArray(k.allowedTools) ? k.allowedTools.join(', ') : '')}" data-key-dynamic="${k.dynamicTools ? 'true' : 'false'}">Edit</button>
          ${
            k.active
              ? ''
              : `<button type="button" class="btn" data-action="activate-key" data-key-id="${escapeHtml(k.id)}">Set Active</button>`
          }
          <button type="button" class="btn danger" data-action="rotate-key" data-key-id="${escapeHtml(k.id)}">Rotate</button>
          ${
            state.keys.length > 1 && k.name !== 'Default Master Key'
              ? `<button type="button" class="btn danger" data-action="delete-key" data-key-id="${escapeHtml(k.id)}">Delete</button>`
              : ''
          }
        </td>
      </tr>`
    )
    .join('\n');

  const oauthClientsHtml =
    state.oauthClients.length === 0
      ? '<p class="muted">No OAuth 2.1 clients registered yet.</p>'
      : renderTableWrapHtml({
          label: 'OAuth clients',
          tableHtml: `<table aria-label="OAuth clients">
          <thead><tr><th scope="col" class="col-md">Client</th><th scope="col" class="col-md">Client ID</th><th scope="col" class="nowrap">Active Tokens</th><th scope="col" class="nowrap">Last Used</th><th scope="col" class="nowrap">Actions</th></tr></thead>
          <tbody>
            ${state.oauthClients
              .map((c) => {
                const lastUsedCell = renderLocalTimestampAttrs(c.lastUsedAt, {
                  mode: 'datetime',
                  emptyText: 'Never',
                  emptyTitle: 'Never used',
                });
                return `<tr>
                  <td>${escapeHtml(c.clientName || 'MCP Client')}</td>
                  <td class="mono">${escapeHtml(c.clientId)}</td>
                  <td>${c.activeTokens ?? 0}</td>
                  <td class="mono nowrap"${lastUsedCell.attrs ? ` ${lastUsedCell.attrs}` : ''}>${escapeHtml(lastUsedCell.text)}</td>
                  <td><button type="button" class="btn danger" data-action="revoke-oauth-client" data-client-id="${escapeHtml(c.clientId)}">Revoke</button></td>
                </tr>`;
              })
              .join('\n')}
          </tbody>
        </table>`,
        });

  const initialAuditEntries = (state.audit ?? []).slice(0, 150);
  const auditRowsHtml = renderAuditRowsHtml(initialAuditEntries, 'No requests recorded yet.');

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'shared');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'shared',
      subtitle:
        'Follow these steps to set up your Local MCP gateway, services, AI providers, and connected AI services.',
      setupDismissed,
      setupSteps: setupStepStates,
      steps: [
        {
          id: 'shared-tunnel',
          title: '1. Tunnel Provider',
          descriptionHtml:
            'Choose Tailscale Funnel (<span class="mono">:443 /</span>), Cloudflare Quick/Named Tunnel, or Local-Only mode.',
          href: '#sec-tunnel-link',
          linkLabel: 'Configure Tunnel',
          linkTooltip: 'Jump to Tunnel & Auth settings.',
          autoDone: state.tunnel.provider === 'none' || tunnelOnline,
        },
        {
          id: 'shared-keys',
          title: '2. Link Mode & Master Keyring',
          descriptionHtml:
            'Choose <strong>URL Only (OAuth 2.1)</strong> or <strong>URL + Token</strong> in Tunnel &amp; Auth, and manage access keys.',
          links: [
            { href: '#sec-tunnel-link', label: 'Link Mode', tooltip: 'Jump to Link Mode in Tunnel & Auth.' },
            { href: '#sec-keyring', label: 'Manage Keyring', tooltip: 'Jump to Master Keyring management.' },
          ],
          autoDone: state.linkMode === 'token' || state.keys.length > 1,
        },
        {
          id: 'shared-services',
          title: '3. Enable & Configure Services',
          descriptionHtml:
            'Review enabled services (Browser, Folder, Terminal, Desktop, Download) and open each page to adjust tools.',
          href: '#shared-services-grid',
          linkLabel: 'View Services',
          linkTooltip: 'Jump to registered services.',
          autoDone: false,
        },
        {
          id: 'shared-client',
          title: '4. Connect AI Services',
          descriptionHtml:
            'Copy the <span class="mono">/mcp</span> link or setup snippet from <strong>Connection</strong>, approve sign-in prompts in the top banner, or test tools in <a href="/hub?tab=playground">Tool Playground</a>.',
          href: '#sec-shared-connector',
          linkLabel: 'Open Connection',
          linkTooltip: 'Jump to Connection links, setup snippets, and QR code.',
          autoDone: state.oauthClients.length > 0 || totalRequests > 0,
        },
        {
          id: 'shared-providers',
          title: '5. AI Providers',
          descriptionHtml: 'Enable local AI apps (LM Studio, Ollama) or add cloud API keys to power Task Agents.',
          href: '#sec-shared-providers',
          linkLabel: 'AI Providers',
          linkTooltip: 'Jump to AI Providers.',
          autoDone: Boolean(state.agent?.available),
        },
        {
          id: 'shared-security',
          title: '6. Global Security Defaults',
          descriptionHtml:
            'Review <strong>Global Read-Only</strong> and <strong>Pause Access</strong> in Overview, plus <strong>Desktop Notifications</strong> and Windows Startup in Shared Settings.',
          links: [
            { href: '#sec-overview', label: 'Overview Controls', tooltip: 'Jump to Overview security controls.' },
            { href: '#sec-shared-settings', label: 'Shared Settings', tooltip: 'Jump to Shared Settings.' },
          ],
          autoDone: false,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-overview"${secOpen('sec-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            <div class="card overview-card ${readOnlyMode ? 'status-warn' : 'status-info'}">
              <h2>Security Posture</h2>
              <div class="metric" id="overview-sec-posture">${readOnlyMode ? 'READ-ONLY' : 'STANDARD'}</div>
              <div class="controls">
                <button type="button" class="btn ${readOnlyMode ? 'warn' : ''}" id="btn-overview-global-readonly" data-action="toggle-global-setting" data-key="readOnlyMode" data-value="${readOnlyMode ? 'false' : 'true'}" aria-pressed="${readOnlyMode ? 'true' : 'false'}" data-tooltip="Force Read-Only mode globally across all MCP services.">
                  ${ICONS.shield}<span>Global Read-Only: ${readOnlyMode ? 'ON' : 'OFF'}</span>
                </button>
              </div>
            </div>
            <div class="card overview-card ${isPaused ? 'status-err' : 'status-ok'}">
              <h2>
                <span>Access Gateway</span>
                <span id="overview-proxy-status"><span class="pill ${isPaused ? 'err' : 'ok'}" data-tooltip="${isPaused ? 'Gateway is paused; incoming AI requests are rejected.' : 'Gateway is active and routing requests to enabled services.'}">${isPaused ? 'STOPPED' : 'ACTIVE'}</span></span>
              </h2>
              <div class="meta" id="overview-proxy-requests">Total requests: ${totalRequests}</div>
              <div class="controls">
                <button type="button" class="btn ${isPaused ? 'primary' : 'danger'}" id="btn-global-pause" data-action="toggle-pause" data-paused="${isPaused ? 'false' : 'true'}" aria-pressed="${isPaused ? 'true' : 'false'}" data-tooltip="Immediately pause or resume all incoming AI requests. Pausing terminates active subagents and cancels in-flight workflows.">
                  ${isPaused ? ICONS.play : ICONS.pause}<span>${isPaused ? 'Resume Access' : 'Pause Access'}</span>
                </button>
              </div>
            </div>
            <div class="card overview-card ${tunnelOnline ? 'status-ok' : ''}">
              <h2>
                <span>Tailscale Funnel</span>
                <span id="overview-tunnel-status"><span class="pill ${tunnelStatusPillClass}" data-tooltip="Current public tunnel exposure status.">${tunnelStatusLabel}</span></span>
              </h2>
              <div class="meta mono" id="overview-tunnel-url">${escapeHtml(state.tunnel.publicBaseUrl ?? 'Local-only')}</div>
              <div class="mt-6" id="overview-tunnel-health"${isQuickTunnel && tunnelHealthState && tunnelHealthState !== 'HEALTHY' ? '' : ' hidden'}>
                ${isQuickTunnel && tunnelHealthState && tunnelHealthState !== 'HEALTHY' ? `<span class="pill ${tunnelHealthClass}" data-tooltip="Live tunnel health probe reported ${escapeHtml(tunnelHealthState)}.">HEALTH: ${escapeHtml(tunnelHealthState)}</span>` : ''}
              </div>
              <div class="controls">
                <button type="button" class="btn ${tunnelOnline ? 'btn-danger-hover' : 'primary'}" id="btn-funnel" data-action="toggle-funnel" data-enabled="${tunnelOnline ? 'false' : 'true'}" aria-pressed="${tunnelOnline ? 'true' : 'false'}" aria-label="${tunnelOnline ? 'Disable Public Access' : 'Enable Public Access'}" data-tooltip="Enable or disable public internet exposure via Tailscale Funnel.">
                  ${ICONS.shield}<span>${tunnelOnline ? 'Disable Public Access' : 'Enable Public Access'}</span>
                </button>
                <button type="button" class="btn" id="btn-regenerate-tunnel" data-advanced-only="true" data-action="regenerate-tunnel" aria-label="Regenerate Quick Tunnel"${isQuickTunnel && tunnelOnline ? '' : ' hidden'} data-tooltip="Stop the current Quick Tunnel and issue a new trycloudflare.com URL.">
                  ${ICONS.refresh}<span class="btn-label-hide-sm">Regenerate</span>
                </button>
              </div>
            </div>
            <div class="card overview-card" data-advanced-only="true">
              <h2>Master Controls</h2>
              <div class="controls">
                <button type="button" class="btn danger" id="btn-restart-daemon" data-action="restart-daemon" data-tooltip="Rebuild assets and restart Local MCP in the background.">
                  ${ICONS.refreshCcw}<span>Restart Local MCP</span>
                </button>
                <button type="button" class="btn${runRepairWarn ? ' warn' : ''}" id="btn-run-self-repair" data-action="run-self-repair" data-tooltip="Re-check enabled services and connection and attempt automatic fixes.">
                  ${ICONS.wrench}<span>Run Self-Repair</span>
                </button>
              </div>
            </div>
            <div class="card overview-card ${state.services.some((s) => s.enabled !== false && s.state !== 'running') ? 'status-warn' : 'status-ok'}">
              <h2>Active Services</h2>
              <div class="metric" id="overview-services-count">${activeServicesCount} / ${state.services.length}</div>
              <div class="meta" id="overview-services-meta">${enabledServicesCount} enabled</div>
              <div class="controls">
                <button type="button" class="btn" data-action="restart-all" data-mode="quick" aria-label="Reload All Services" data-tooltip="Reload all enabled MCP services without restarting the daemon.">${ICONS.rotateCw}<span class="btn-label-hide-sm">Reload All</span></button>
                <button type="button" class="btn btn-danger-hover" data-action="restart-all" data-mode="full" aria-label="Restart All Services" data-tooltip="Fully stop and restart all enabled MCP service processes.">${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart All</span></button>
              </div>
            </div>
            <div class="card overview-card" data-advanced-only="true">
              <h2>Task Agent</h2>
              <div class="metric" id="agent-status">—</div>
              <div class="meta" id="agent-meta">Scanning local &amp; cloud AI providers...</div>
              <div class="controls">
                <button type="button" id="btn-agent-probe" class="btn" data-action="probe-agent" aria-label="Scan AI" data-tooltip="Scan for local AI apps (Ollama, LM Studio, etc.) and cloud AI providers.">${ICONS.search}<span class="btn-label-hide-sm">Scan AI</span></button>
                <button type="button" id="btn-agent-test" class="btn" data-action="test-agent" aria-label="Test AI" data-tooltip="Send a quick test prompt to check the active AI provider.">${ICONS.zap}<span class="btn-label-hide-sm">Test AI</span></button>
              </div>
              <div id="agent-test-result" class="inline-test-result" role="status" aria-live="polite">
                <span id="agent-test-result-text"></span>
                <button type="button" id="btn-close-test-result" class="inline-test-close" data-action="close-test-result" aria-label="Dismiss test result">×</button>
              </div>
            </div>
            ${renderExtraToolsCardHtml(state.extraTools)}
          </div>
        </div>
      </details>
    </div>

    <div id="sec-services" class="card section">
      <details class="sec-details" data-section-id="sec-services"${secOpen('sec-services')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Services (${state.services.length})</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0" id="shared-services-grid">
            ${serviceCardsHtml}
          </div>
        </div>
      </details>
    </div>

    <div class="card section" id="sec-shared-settings">
      <details class="sec-details" data-section-id="sec-shared-settings"${secOpen('sec-shared-settings')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Shared Settings</span>
        </summary>
        <div class="sec-body">
          <div class="settings-grid">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field" id="advanced-mode-toggle-field">
                  <label class="toggle-row" for="set-dashboard-advanced-mode">
                    <span class="toggle-title">Advanced Mode</span>
                    ${renderSwitchHtml({ id: 'set-dashboard-advanced-mode', attrs: `${dashboardAdvancedMode ? ' checked' : ''}` })}
                  </label>
                  <div class="field-desc">Show power-user sections, telemetry charts, audit logs, per-tool toggles, and developer tabs across the dashboard.</div>
                </div>
                <div class="toggle-field" id="startup-toggle-field">
                  <label class="toggle-row" for="set-startup">
                    <span class="toggle-title">Launch at Windows Startup</span>
                    ${renderSwitchHtml({ id: 'set-startup', attrs: `${startupEnabled ? ' checked' : ''} ${startupSupported ? '' : ' disabled'}` })}
                  </label>
                  <div class="field-desc" id="set-startup-desc">${startupSupported ? 'Runs <code>start --daemon</code> (with Tailscale Funnel ON) hidden on Windows login via Startup folder VBS.' : 'Windows login autostart is only supported on Windows (win32).'}</div>
                </div>${
                  isWindows
                    ? `
                <div class="toggle-field danger-state" id="elevated-task-field" data-advanced-only="true">
                  <div class="toggle-row">
                    <span class="toggle-title">Prompt-Free Elevated Worker Task</span>
                    <span class="pill${elevatedTaskInstalled ? ' ok' : ''}" id="elevated-task-status" data-tooltip="${elevatedTaskInstalled ? 'Scheduled Task is installed for prompt-free elevated runs.' : 'No elevated worker Scheduled Task is installed on this machine.'}">${elevatedTaskInstalled ? 'INSTALLED' : 'NOT INSTALLED'}</span>
                  </div>
                  <label class="toggle-row mt-8" for="set-elevated-task-terminal">
                    <span class="muted">Allow Elevated Terminal in Task Policy</span>
                    ${renderSwitchHtml({ id: 'set-elevated-task-terminal', attrs: `data-no-autosave="true" data-loopback-locked="${isSameMachine ? 'false' : 'true'}" ${elevatedTaskTerminal ? ' checked' : ''} ${readOnlyMode || !isSameMachine ? ' disabled' : ''} ${readOnlyMode ? ' title="Blocked while Global Read-Only Mode is ON."' : !isSameMachine ? ' title="Loopback only: open this dashboard on localhost."' : ''}` })}
                  </label>
                  ${
                    isSameMachine
                      ? `<div class="row mt-8 row-wrap">
                    <button type="button" class="btn" id="btn-elevated-task-install" data-action="elevated-task-install" data-loopback-locked="${isSameMachine ? 'false' : 'true'}"${readOnlyMode ? ' disabled title="Blocked while Global Read-Only Mode is ON."' : ' data-tooltip="Install or update the LocalMCP-ElevatedWorker Windows Scheduled Task (prompts once for UAC)."'}>${elevatedTaskInstalled ? 'Update Task' : 'Install Task'}</button>
                    <button type="button" class="btn danger" id="btn-elevated-task-uninstall" data-action="elevated-task-uninstall" data-loopback-locked="${isSameMachine ? 'false' : 'true'}"${elevatedTaskInstalled ? '' : ' hidden'} data-tooltip="Remove the LocalMCP-ElevatedWorker Scheduled Task and policy file.">Remove</button>
                  </div>`
                      : ''
                  }
                  <div class="field-desc">Optional Windows Scheduled Task (<code>LocalMCP-ElevatedWorker</code>) with Admin-only <code>worker-policy.json</code> so Elevated Access starts without repeated UAC prompts.</div>
                </div>`
                    : ''
                }
                <div class="toggle-field">
                  <label class="toggle-row" for="set-shared-notify">
                    <span class="toggle-title">Desktop Toast Notifications</span>
                    ${renderSwitchHtml({ id: 'set-shared-notify', attrs: `data-shared-setting="notifyEnabled" ${notifyEnabled ? ' checked' : ''}` })}
                  </label>
                  <div class="field-desc">Shows OS desktop alerts for pending approvals and rate-limit lockouts.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-shared-tray">
                    <span class="toggle-title">System Tray Icon</span>
                    ${renderSwitchHtml({ id: 'set-shared-tray', attrs: `data-shared-setting="trayEnabled" ${trayEnabled ? ' checked' : ''}` })}
                  </label>
                  <div class="field-desc">Shows system tray icons with quick status and pause/resume controls for active services.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-shared-auto-open">
                    <span class="toggle-title">Auto-Open Dashboard on Start</span>
                    ${renderSwitchHtml({ id: 'set-shared-auto-open', attrs: `data-shared-setting="autoOpenDashboard" ${autoOpenDashboard ? ' checked' : ''}` })}
                  </label>
                  <div class="field-desc">Automatically opens the loopback dashboard in your default browser when the daemon starts.</div>
                </div>
              </div>
            </div>
            <div class="field" data-advanced-only="true">
              <label for="set-shared-retention">Audit Log Retention (Days)</label>
              <input id="set-shared-retention" type="number" min="1" max="365" data-shared-setting="auditRetentionDays" value="${escapeHtml(String(auditRetentionDays))}" />
              <div class="field-desc mt-6">Daily JSONL audit log files older than this many days are automatically pruned (1–365).</div>
            </div>
            <div class="field" data-advanced-only="true">
              <div class="toggle-list">
                <div class="toggle-field danger-state">
                  <label class="toggle-row" for="set-shared-lan">
                    <span class="toggle-title">Allow Local Network (LAN) Access</span>
                    ${renderSwitchHtml({ id: 'set-shared-lan', attrs: `data-shared-setting="dashboardLanEnabled" ${dashboardLanEnabled ? ' checked' : ''}` })}
                  </label>
                  <div class="field-desc">Lets other devices on your local network open this dashboard and run maintenance actions (self-repair, sidecar/dependency installs, and updates) without signing in. Keep OFF on untrusted networks.</div>
                  <div id="shared-lan-urls" class="field-desc mono mt-6${dashboardLanEnabled ? '' : ' hidden'}">${dashboardLanEnabled ? (dashboardLanUrls.length > 0 ? 'LAN URL(s): ' + dashboardLanUrls.map((u) => escapeHtml(u)).join(', ') : 'LAN enabled (no local network IP detected).') : ''}</div>
                </div>
              </div>
            </div>
            <div class="field" data-advanced-only="true">
              <label for="set-shared-lan-allowlist">Allowed Local Network IPs (Optional)</label>
              <input id="set-shared-lan-allowlist" type="text" placeholder="192.168.4.0/24, 192.168.4.50" data-shared-setting="dashboardLanAllowlist" value="${escapeHtml(dashboardLanAllowlist)}" />
              <div class="field-desc mt-6">Comma-separated IP addresses or ranges allowed when local network access is ON. Leave blank to allow all private network devices. This computer is always allowed.</div>
            </div>
          </div>

          <div class="subpanel mt-14" id="sec-shared-webhooks" data-advanced-only="true">
            <div class="subpanel-title">Alert Webhooks (ntfy / Discord / Telegram / Generic)</div>
            <div class="toggle-list mt-6">
              <div class="toggle-field">
                <label class="toggle-row" for="set-webhooks-enabled">
                  <span class="toggle-title">Enable Outbound Webhook Alerts</span>
                  ${renderSwitchHtml({ id: 'set-webhooks-enabled', attrs: `data-action="toggle-webhooks-enabled" ${webhooksEnabled ? ' checked' : ''}` })}
                </label>
                <div class="field-desc">Sends safety-checked alerts when approvals are pending, tunnels fail, or background jobs finish.</div>
              </div>
            </div>
            <div class="row mt-8 row-wrap-10">
              <label class="pill cursor-pointer" data-tooltip="Send an alert when an AI action waits for manual approval.">${renderSwitchHtml({ size: 'sm', className: 'w-auto webhook-event-cb', ariaLabel: 'Webhook alert for pending approvals', attrs: `data-action="toggle-webhook-event" value="approval_requested" ${webhookEvents.has('approval_requested') ? ' checked' : ''}` })} Pending Approvals</label>
              <label class="pill cursor-pointer" data-tooltip="Send an alert when Tailscale or Cloudflare tunnel health fails.">${renderSwitchHtml({ size: 'sm', className: 'w-auto webhook-event-cb', ariaLabel: 'Webhook alert for tunnel failures', attrs: `data-action="toggle-webhook-event" value="tunnel_failed" ${webhookEvents.has('tunnel_failed') ? ' checked' : ''}` })} Tunnel Failures</label>
              <label class="pill cursor-pointer" data-tooltip="Send an alert when a background job finishes.">${renderSwitchHtml({ size: 'sm', className: 'w-auto webhook-event-cb', ariaLabel: 'Webhook alert for background jobs', attrs: `data-action="toggle-webhook-event" value="job_completed" ${webhookEvents.has('job_completed') ? ' checked' : ''}` })} Background Jobs</label>
              <button type="button" class="btn btn-sm" id="btn-test-webhooks" data-action="test-webhook" data-tooltip="Send a test alert to all enabled webhook targets.">Test Alert</button>
            </div>
            ${webhookTargetsHtml}
            <div class="row mt-10 row-wrap">
              <select id="new-webhook-type" aria-label="Webhook type" class="w-auto">
                <option value="ntfy">ntfy</option>
                <option value="discord">Discord</option>
                <option value="telegram">Telegram</option>
                <option value="generic">Generic JSON</option>
              </select>
              <input id="new-webhook-url" type="url" aria-label="Webhook URL" placeholder="https://ntfy.sh/my-topic (optional for Telegram)" class="flex-1 min-w-160" />
              <input id="new-webhook-chat-id" type="text" aria-label="Telegram Chat ID" placeholder="Chat ID (Telegram only)" class="w-150" />
              <input id="new-webhook-secret" type="password" autocomplete="off" aria-label="Webhook token or signing secret" placeholder="Token / Secret (optional)" class="w-150" />
              <button type="button" class="btn" data-action="add-webhook">Add</button>
            </div>
            <script type="application/json" id="shared-webhooks-data">${JSON.stringify({ enabled: webhooksEnabled, events: [...webhookEvents], targets: webhookTargets }).replace(/</g, '\\u003c')}</script>
          </div>
        </div>
      </details>
    </div>

    <div class="card section" id="sec-shared-providers" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-shared-providers"${secOpen('sec-shared-providers')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>AI Providers</span>
        </summary>
        <div class="sec-body">
          <div class="row mb-12 row-between">
            <div id="shared-agent-summary" class="muted">Configure local AI apps and cloud providers used by Task Agents.</div>
            <div class="row row-gap-8">
              <button type="button" class="btn primary" data-action="open-provider-wizard">Guided AI Setup</button>
              <button type="button" class="btn" id="btn-probe-agent" data-action="probe-agent" data-tooltip="Scan this computer for running local AI apps.">Scan AI</button>
              <button type="button" class="btn" id="btn-test-agent" data-action="test-agent" data-tooltip="Send a quick test prompt to the highest-priority ready AI provider.">Test AI</button>
            </div>
          </div>
          <h3 class="subheading-sm">Local AI Providers (Auto-Detected — Toggle On/Off &amp; Select Model)</h3>
          <div id="local-runners-grid" class="provider-grid"></div>
          <h3 class="subheading-sm-mt14">Cloud AI Providers (Select Model &amp; Add API Key)</h3>
          <div id="cloud-providers-grid" class="provider-grid"></div>
          <div class="subpanel mt-14" id="sec-assistant-override">
            <div class="subpanel-title">Operator Assistant Override (Optional)</div>
            <div class="settings-grid">
              <div class="field">
                <label for="assistant-provider-select">Assistant Provider</label>
                <select id="assistant-provider-select" data-action="save-assistant-override">
                  <option value="auto"${(state.settings?.assistantProvider || 'auto') === 'auto' ? ' selected' : ''}>Auto (same as Task Agents)</option>
                  <option value="ollama"${state.settings?.assistantProvider === 'ollama' ? ' selected' : ''}>Ollama (Local)</option>
                  <option value="lmstudio"${state.settings?.assistantProvider === 'lmstudio' ? ' selected' : ''}>LM Studio (Local)</option>
                  <option value="llamacpp"${state.settings?.assistantProvider === 'llamacpp' ? ' selected' : ''}>llama.cpp (Local)</option>
                  <option value="custom_local"${state.settings?.assistantProvider === 'custom_local' ? ' selected' : ''}>Custom Local</option>
                  <option value="openai"${state.settings?.assistantProvider === 'openai' ? ' selected' : ''}>OpenAI</option>
                  <option value="anthropic"${state.settings?.assistantProvider === 'anthropic' ? ' selected' : ''}>Anthropic</option>
                  <option value="gemini"${state.settings?.assistantProvider === 'gemini' ? ' selected' : ''}>Google Gemini</option>
                  <option value="openrouter"${state.settings?.assistantProvider === 'openrouter' ? ' selected' : ''}>OpenRouter</option>
                  <option value="google_vertex"${state.settings?.assistantProvider === 'google_vertex' ? ' selected' : ''}>Google Vertex AI</option>
                  <option value="custom_cloud"${state.settings?.assistantProvider === 'custom_cloud' ? ' selected' : ''}>Custom Cloud</option>
                </select>
              </div>
              <div class="field">
                <label for="assistant-model-input">Assistant Model Override</label>
                <div class="row row-gap-8">
                  <input type="text" id="assistant-model-input" class="flex-1" placeholder="Default for selected provider" value="${escapeHtml(state.settings?.assistantModel || '')}" />
                  <button type="button" class="btn" id="btn-save-assistant-override" data-action="save-assistant-override">Save</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </details>
    </div>

    ${renderConnectionSection({
      serviceId: 'shared',
      serviceLabel: 'Shared (All Services)',
      sectionId: 'sec-shared-connector',
      publicUrl: typeof state.urls?.sharedPublicMcp === 'string' ? state.urls.sharedPublicMcp : null,
      publicSseUrl: typeof state.urls?.sharedPublicSse === 'string' ? state.urls.sharedPublicSse : null,
      localUrl:
        typeof state.urls?.sharedLocalMcp === 'string' ? state.urls.sharedLocalMcp : 'http://127.0.0.1:8932/mcp',
      qrPublicTarget: 'sharedPublicMcp',
      qrLocalTarget: 'sharedLocalMcp',
      collapsedMap: collapsedSections,
      prependHtml: `<div class="subpanel" id="sec-tunnel-link">
            <div class="row row-between mb-8"><div class="subpanel-title mb-0">Tunnel &amp; Auth</div><button type="button" class="btn primary btn-sm" data-action="open-connect-wizard">Guided Connect Wizard</button></div>
            <div class="settings-grid">
              <div class="field">
                <label for="link-mode-select">Link Mode</label>
                <select id="link-mode-select" data-action="set-link-mode">
                  <option value="oauth"${state.linkMode === 'oauth' ? ' selected' : ''}>URL Only (OAuth 2.1)</option>
                  <option value="token"${state.linkMode === 'token' ? ' selected' : ''}>URL + Token</option>
                </select>
              </div>
              <div class="field">
                <label for="tunnel-select">Tunnel Provider</label>
                <select id="tunnel-select" data-action="set-tunnel-provider">
                  <option value="tailscale"${state.tunnel.provider === 'tailscale' ? ' selected' : ''}>Tailscale Funnel (:443 /)</option>
                  <option value="cloudflare-quick"${state.tunnel.provider === 'cloudflare-quick' ? ' selected' : ''}>Cloudflare Quick Tunnel</option>
                  <option value="cloudflare-named"${state.tunnel.provider === 'cloudflare-named' ? ' selected' : ''}>Cloudflare Named Tunnel</option>
                  <option value="none"${state.tunnel.provider === 'none' ? ' selected' : ''}>Off (Local-Only)</option>
                </select>
              </div>
            </div>
            <div id="cf-named-box" class="mt-10"${state.tunnel.provider === 'cloudflare-named' ? '' : ' hidden'}>
              <div class="row mt-8">
                <input type="text" id="cf-hostname" class="flex-1 min-w-160" aria-label="Cloudflare Tunnel Hostname" placeholder="mcp.example.com" value="${escapeHtml(cfHostname)}" />
                <input type="password" id="cf-token" autocomplete="off" class="flex-1 min-w-160" aria-label="Cloudflare Tunnel Token" placeholder="Cloudflare Tunnel Token (write-only)" />
              </div>
            </div>
            <p class="muted mt-10 mb-0">Public Base URL: <span class="mono" id="tunnel-base-url">${escapeHtml(state.tunnel.publicBaseUrl ?? 'Local-only')}</span></p>
            ${state.tunnel.lastError ? `<p class="pill err mt-8">Tunnel error: ${escapeHtml(state.tunnel.lastError)}</p>` : ''}
          </div>`,
    })}

    ${renderConnectWizardModalHtml({
      localUrl:
        typeof state.urls?.sharedLocalMcp === 'string' ? state.urls.sharedLocalMcp : 'http://127.0.0.1:8932/mcp',
      publicUrl: typeof state.urls?.sharedPublicMcp === 'string' ? state.urls.sharedPublicMcp : null,
      currentProvider: state.tunnel?.provider || 'none',
      linkMode: state.linkMode || 'oauth',
      cfHostname,
    })}

    ${renderProviderWizardModalHtml()}

    <div class="card section" id="sec-oauth-clients" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-oauth-clients"${secOpen('sec-oauth-clients')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span><span>OAuth Clients (<span id="oauth-clients-count">${state.oauthClients.length}</span>)</span></span>
        </summary>
        <div class="sec-body">
          <div id="oauth-clients-wrap">${oauthClientsHtml}</div>
        </div>
      </details>
    </div>

    <div class="card section" id="sec-keyring" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-keyring"${secOpen('sec-keyring')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Master Keyring</span>
        </summary>
        <div class="sec-body">
          <div id="new-key-reveal" role="status" aria-live="polite" class="card banner-card banner-accent mb-12"></div>
          ${renderTableWrapHtml({
            label: 'Master keyring',
            tableHtml: `<table aria-label="Master keyring">
            <thead>
              <tr><th scope="col" class="col-md">Key Name</th><th scope="col" class="col-md">Key</th><th scope="col" class="col-sm">Tool Profile</th><th scope="col" class="col-lg">Allowed Services</th><th scope="col" class="nowrap">Actions</th></tr>
            </thead>
            <tbody id="keyring-tbody">${keysRowsHtml}</tbody>
            <tfoot>
              <tr>
                <td><input type="text" id="new-key-name" class="max-w-260" aria-label="New key label" placeholder="Key label (e.g. Claude Desktop)" /></td>
                <td class="muted">—</td>
                <td>
                  <select id="new-key-tool-profile" aria-label="Tool profile for new key" class="w-auto">${toolProfileOptionsHtml}</select>
                </td>
                <td>
                  <div class="row">
                    ${state.services
                      .map(
                        (svc) =>
                          `<label class="pill cursor-pointer" data-tooltip="Grant this bearer key access to ${escapeHtml(svc.id)}.">${renderSwitchHtml({ size: 'sm', className: 'new-key-svc w-auto', checked: true, attrs: `value="${escapeHtml(svc.id)}"` })} ${escapeHtml(svc.id)}</label>`
                      )
                      .join('')}
                  </div>
                </td>
                <td>
                  <button type="button" class="btn" data-action="add-key" data-tooltip="Generate a new scoped bearer key in the Master Keyring.">Add</button>
                </td>
              </tr>
            </tfoot>
          </table>`,
          })}
          ${renderFormModalHtml({
            id: 'edit-key-dialog',
            title: 'Edit Key Tool Profile',
            size: 'sm',
            errorId: 'edit-key-error',
            bodyHtml: `<form method="dialog" id="edit-key-form">
              <input type="hidden" id="edit-key-id" />
              <div class="field mb-8"><label for="edit-key-name">Key Name</label><input type="text" id="edit-key-name" class="w-full" required /></div>
              <div class="field mb-8"><label for="edit-key-tool-profile">Tool Profile</label><select id="edit-key-tool-profile" class="w-full">${toolProfileOptionsHtml}</select></div>
              <div class="field mb-8"><label for="edit-key-allowed-tools">Allowed Tools (comma-separated, optional)</label><input type="text" id="edit-key-allowed-tools" class="w-full" placeholder="e.g. read_file, edit_file" /></div>
              <div class="field"><label class="pill cursor-pointer">${renderSwitchHtml({ size: 'sm', id: 'edit-key-dynamic', className: 'w-auto' })} Dynamic tools</label></div>
            </form>`,
            footerHtml: `<button type="button" class="btn" data-action="cancel-edit-key">Cancel</button>
              <button type="button" class="btn primary" data-action="save-edit-key">Save</button>`,
          })}
        </div>
      </details>
    </div>

    <div class="card section" id="sec-shared-telemetry" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-shared-telemetry"${secOpen('sec-shared-telemetry')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Telemetry &amp; Tool Rollups</span>
        </summary>
        <div class="sec-body">
          <div class="controls">
            <select id="telemetry-hours" aria-label="Telemetry time window" class="w-auto">
              <option value="6">Last 6 hours</option>
              <option value="24" selected>Last 24 hours</option>
              <option value="72">Last 3 days</option>
              <option value="168">Last 7 days</option>
            </select>
            <select id="telemetry-service" aria-label="Telemetry service filter" class="w-auto">
              <option value="all">All services</option>
              ${state.services.map((svc) => `<option value="${escapeHtml(svc.id)}">${escapeHtml(svc.name)}</option>`).join('')}
            </select>
            <button type="button" id="btn-refresh-telemetry" class="btn btn-sm">Refresh</button>
            <span id="telemetry-summary-pill" class="pill muted">Loading…</span>
          </div>
          <div class="telemetry-charts-grid">
            <div class="telemetry-chart-card">
              <div class="telemetry-chart-head">
                <span>Calls &amp; Errors Over Time</span>
                <span class="muted">Hourly buckets</span>
              </div>
              <div class="telemetry-canvas-wrap">
                <canvas id="telemetry-canvas-calls" class="telemetry-canvas" role="img" aria-label="Calls and errors chart"></canvas>
                <div id="telemetry-tooltip-calls" class="telemetry-tooltip"></div>
              </div>
            </div>
            <div class="telemetry-chart-card">
              <div class="telemetry-chart-head">
                <span>Avg &amp; Max Latency (ms)</span>
                <span class="muted">Hourly buckets</span>
              </div>
              <div class="telemetry-canvas-wrap">
                <canvas id="telemetry-canvas-latency" class="telemetry-canvas" role="img" aria-label="Latency chart"></canvas>
                <div id="telemetry-tooltip-latency" class="telemetry-tooltip"></div>
              </div>
            </div>
          </div>
          <div class="table-wrap mt-12" tabindex="0" role="region" aria-label="Top Tools Telemetry">
            <table class="telemetry-tools-table" aria-label="Top tools telemetry">
              <thead>
                <tr>
                  <th scope="col" class="col-md">Tool</th>
                  <th scope="col" class="col-sm">Service</th>
                  <th scope="col" class="num nowrap">Calls</th>
                  <th scope="col" class="num nowrap">Error %</th>
                  <th scope="col" class="num nowrap">Avg ms</th>
                  <th scope="col" class="num nowrap">P95 ms</th>
                  <th scope="col" class="num nowrap">Max ms</th>
                  <th scope="col" class="num nowrap">Avg Payload</th>
                </tr>
              </thead>
              <tbody id="telemetry-tools-tbody">
                ${renderEmptyTableRowHtml(8, 'Loading tool telemetry…')}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div class="card section" id="sec-shared-audit" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-shared-audit"${secOpen('sec-shared-audit')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Audit Log</span>
        </summary>
        <div class="sec-body">
          <div class="controls audit-controls">
            <input id="search-shared-audit" type="text" aria-label="Search audit log" placeholder="Search tool, details, or IP..." class="w-auto search-input" />
            <select id="filter-shared-service" aria-label="Filter service" class="w-auto">
              <option value="all">All services</option>
              ${state.services.map((svc) => `<option value="${escapeHtml(svc.id)}">${escapeHtml(svc.name)}</option>`).join('')}
              <option value="gateway">Gateway</option>
            </select>
            <select id="filter-shared-outcome" aria-label="Filter outcome" class="w-auto">
              <option value="all">All outcomes</option>
              <option value="allowed">Allowed</option>
              <option value="denied">Denied (403)</option>
              <option value="policy_blocked">Policy Blocked</option>
              <option value="approval_denied">Approval Denied</option>
              <option value="rate_limited">Rate-limited (429)</option>
              <option value="paused">Paused (503)</option>
              <option value="error">Errors</option>
            </select>
            <button type="button" id="btn-toggle-live-audit" class="btn btn-sm audit-live-badge" aria-pressed="false" data-tooltip="Pause or resume live SSE audit updates.">Pause <span id="shared-audit-unread" class="pill hidden">0</span></button>
            <a class="btn btn-sm" href="/api/audit/export?format=jsonl" data-tooltip="Download the audit log as JSON Lines.">Export JSONL</a>
            <a class="btn btn-sm" href="/api/audit/export?format=csv" data-tooltip="Download the audit log as CSV.">Export CSV</a>
            <button type="button" id="btn-clear-shared-audit" class="btn btn-sm danger" data-action="clear-audit" data-tooltip="Clear all entries from the audit log.">Clear Log</button>
          </div>
          ${renderTableWrapHtml({
            label: 'Audit Log',
            tableHtml: `<table class="audit-table" aria-label="Audit Log">
              ${renderAuditTableHeadHtml()}
              <tbody id="shared-audit-tbody">${auditRowsHtml}</tbody>
            </table>`,
          })}
        </div>
      </details>
    </div>

    <div id="sec-settings-io" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-settings-io"${secOpen('sec-settings-io')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Export / Import Settings</span>
        </summary>
        <div class="sec-body">
          <p class="field-desc">
            Download your current settings as a portable JSON file, or upload a previously exported JSON file (max 5 MB) to validate and apply immediately.
          </p>
          <div class="toggle-list mt-8">
            <div class="toggle-field">
              <label class="toggle-row" for="export-include-secrets">
                <span class="toggle-title">Include secrets &amp; API keys</span>
                ${renderSwitchHtml({ id: 'export-include-secrets', checked: true })}
              </label>
            </div>
          </div>
          <div id="settings-io-status" role="status" aria-live="polite" class="muted mt-8"></div>
          <div class="row mt-10">
            <button type="button" class="btn" id="btn-export-settings" data-action="export-settings" data-tooltip="Export current gateway and service settings to a JSON file.">Export JSON</button>
            <label class="btn cursor-pointer">
              Import Settings JSON…
              <input type="file" id="import-settings-file" accept=".json,application/json" class="visually-hidden" />
            </label>
            <button type="button" class="btn" data-lmcp-modal-open="shared-backup-modal">Encrypted Backup &amp; Restore…</button>
          </div>
          ${renderFormModalHtml({
            id: 'shared-backup-modal',
            title: 'Encrypted Full Backup (AES-256-GCM)',
            subtitle:
              'Portable passphrase-encrypted archive containing settings and reversible secrets (LLM keys, DB & Connector passwords, tunnel tokens).',
            size: 'md',
            errorId: 'shared-backup-error',
            bodyHtml: `<p class="muted">
              Inspect a backup to recover a forgotten secret without overwriting live settings, or restore an archive directly.
            </p>
            <div class="row mt-10">
              <button type="button" class="btn primary" id="btn-export-encrypted-backup" data-action="export-encrypted-backup">Export Encrypted Backup</button>
              <label class="btn cursor-pointer">
                Inspect Encrypted Backup…
                <input type="file" id="inspect-backup-file" accept=".json,application/json" class="visually-hidden" />
              </label>
              <label class="btn cursor-pointer">
                Restore Encrypted Backup…
                <input type="file" id="restore-backup-file" accept=".json,application/json" class="visually-hidden" />
              </label>
            </div>
            <div id="encrypted-backup-inspect-out" class="mt-10"></div>`,
          })}
        </div>
      </details>
    </div>
  `;

  const sharedClientConfig = {
    iconPlaySvg: ICONS.play,
    iconPauseSvg: ICONS.pause,
    connectorUrls: {
      publicMcp: state.urls?.sharedPublicMcp ?? null,
      publicSse: state.urls?.sharedPublicSse ?? null,
      localMcp: state.urls?.sharedLocalMcp ?? 'http://127.0.0.1:8932/mcp',
    },
    initialAuditEntries,
    agentState: state.agent || null,
    settingsState: state.settings || {},
    collapsedSections,
  };
  const scriptHtml = `<script type="application/json" id="lmcp-shared-config">${JSON.stringify(sharedClientConfig).replace(/</g, '\\u003c')}</script>
  <script src="${getVersionedAssetUrl('/assets/shared-dashboard.bundle.js')}" data-idiomorph-ignore="true"></script>
  <script data-idiomorph-ignore="true">${renderConnectWizardClientJs({
    localUrl: typeof state.urls?.sharedLocalMcp === 'string' ? state.urls.sharedLocalMcp : 'http://127.0.0.1:8932/mcp',
    publicUrl: typeof state.urls?.sharedPublicMcp === 'string' ? state.urls.sharedPublicMcp : null,
    currentProvider: state.tunnel?.provider || 'none',
  })}</script>
  <script data-idiomorph-ignore="true">${renderProviderWizardClientJs()}</script>`;

  const canRunMaintenance = state.canRunMaintenance !== undefined ? Boolean(state.canRunMaintenance) : isSameMachine;

  return renderDashboardShell({
    title: 'Shared Settings',
    activeId: 'shared',
    canRunMaintenance,
    advancedMode: Boolean(state.settings?.dashboardAdvancedMode),
    navItems,
    topbarActionsHtml,
    bodyHtml,
    scriptHtml,
    paused: isPaused,
  });
}
