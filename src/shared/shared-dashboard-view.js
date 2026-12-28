// @ts-check
import { renderAuditRowsHtml, renderAuditTableHeadHtml } from './audit-formatter.js';
import { renderLocalTimestampAttrs } from './dashboard-datetime.js';
import { ICONS } from './dashboard-icons.js';
import {
  buildServiceNavItems,
  COPY_ICON_SVG,
  escapeHtml,
  renderDashboardShell,
  resolveServiceStatusPill,
} from './dashboard-shell.js';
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
 *     notifyEnabled?: boolean,
 *     trayEnabled?: boolean,
 *     autoOpenDashboard?: boolean,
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
      : `<div class="table-wrap mt-8" tabindex="0" role="region" aria-label="Webhook targets"><table aria-label="Remote connections">
          <thead><tr><th scope="col">Type</th><th scope="col">Endpoint / Chat</th><th scope="col">Secret</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${webhookTargets
              .map(
                (t) => `<tr>
                  <td class="mono">${escapeHtml(t.type)}</td>
                  <td class="mono">${escapeHtml(t.type === 'telegram' && t.chatId ? `chat:${t.chatId}` : t.url)}</td>
                  <td>${t.secretConfigured ? '<span class="pill ok">SET</span>' : '<span class="muted">None</span>'}</td>
                  <td class="text-right nowrap">
                    <button type="button" class="btn" data-action="test-webhook" data-webhook-id="${escapeHtml(t.id)}">Test</button>
                    <button type="button" class="btn danger" data-action="remove-webhook" data-webhook-id="${escapeHtml(t.id)}">Remove</button>
                  </td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table></div>`;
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

  const keysRowsHtml = state.keys
    .map(
      (k) => `<tr>
        <td>${escapeHtml(k.name)} ${k.active ? '<span class="pill ok">ACTIVE</span>' : ''}</td>
        <td class="mono">${escapeHtml(k.maskedKey ?? k.fingerprint ?? '…')}</td>
        <td>${escapeHtml(k.allowedServices ? k.allowedServices.join(', ') : 'All services')}</td>
        <td class="row">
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
      : `<div class="table-wrap" tabindex="0" role="region" aria-label="OAuth clients"><table aria-label="OAuth clients">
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
        </table></div>`;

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
                <span id="overview-proxy-status"><span class="pill ${isPaused ? 'err' : 'ok'}">${isPaused ? 'STOPPED' : 'ACTIVE'}</span></span>
              </h2>
              <div class="meta" id="overview-proxy-requests">Total requests: ${totalRequests}</div>
              <div class="controls">
                <button type="button" class="btn ${isPaused ? 'primary' : 'danger'}" id="btn-global-pause" data-action="toggle-pause" data-paused="${isPaused ? 'false' : 'true'}" aria-pressed="${isPaused ? 'true' : 'false'}" data-tooltip="Immediately pause or resume all incoming requests from AI services.">
                  ${isPaused ? ICONS.play : ICONS.pause}<span>${isPaused ? 'Resume Access' : 'Pause Access'}</span>
                </button>
              </div>
            </div>
            <div class="card overview-card ${tunnelOnline ? 'status-ok' : ''}">
              <h2>
                <span>Tailscale Funnel</span>
                <span id="overview-tunnel-status"><span class="pill ${tunnelStatusPillClass}">${tunnelStatusLabel}</span></span>
              </h2>
              <div class="meta mono" id="overview-tunnel-url">${escapeHtml(state.tunnel.publicBaseUrl ?? 'Local-only')}</div>
              <div class="mt-6" id="overview-tunnel-health"${isQuickTunnel && tunnelHealthState && tunnelHealthState !== 'HEALTHY' ? '' : ' hidden'}>
                ${isQuickTunnel && tunnelHealthState && tunnelHealthState !== 'HEALTHY' ? `<span class="pill ${tunnelHealthClass}">HEALTH: ${escapeHtml(tunnelHealthState)}</span>` : ''}
              </div>
              <div class="controls">
                <button type="button" class="btn ${tunnelOnline ? 'btn-danger-hover' : 'primary'}" id="btn-funnel" data-action="toggle-funnel" data-enabled="${tunnelOnline ? 'false' : 'true'}" aria-pressed="${tunnelOnline ? 'true' : 'false'}" aria-label="${tunnelOnline ? 'Disable Public Access' : 'Enable Public Access'}" data-tooltip="Enable or disable public internet exposure via Tailscale Funnel.">
                  ${ICONS.shield}<span>${tunnelOnline ? 'Disable Public Access' : 'Enable Public Access'}</span>
                </button>
                <button type="button" class="btn" id="btn-regenerate-tunnel" data-action="regenerate-tunnel"${isQuickTunnel && tunnelOnline ? '' : ' hidden'} data-tooltip="Stop the current Quick Tunnel and issue a new trycloudflare.com URL.">
                  ${ICONS.refresh}<span class="btn-label-hide-sm">Regenerate</span>
                </button>
              </div>
            </div>
            <div class="card overview-card">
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
                <button type="button" class="btn" data-action="restart-all" data-mode="quick" data-tooltip="Reload all enabled MCP services without restarting the daemon.">${ICONS.rotateCw}<span class="btn-label-hide-sm">Reload All</span></button>
                <button type="button" class="btn btn-danger-hover" data-action="restart-all" data-mode="full" data-tooltip="Fully stop and restart all enabled MCP service processes.">${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart All</span></button>
              </div>
            </div>
            <div class="card overview-card">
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
                <div class="toggle-field" id="startup-toggle-field">
                  <label class="toggle-row" for="set-startup">
                    <span class="toggle-title">Launch at Windows Startup</span>
                    <span class="switch"><input id="set-startup" type="checkbox" role="switch"${startupEnabled ? ' checked' : ''}${startupSupported ? '' : ' disabled'} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc" id="set-startup-desc">${startupSupported ? 'Runs <code>start --daemon</code> (with Tailscale Funnel ON) hidden on Windows login via Startup folder VBS.' : 'Windows login autostart is only supported on Windows (win32).'}</div>
                </div>${
                  isWindows
                    ? `
                <div class="toggle-field danger-state" id="elevated-task-field">
                  <div class="toggle-row">
                    <span class="toggle-title">Prompt-Free Elevated Worker Task</span>
                    <span class="pill${elevatedTaskInstalled ? ' ok' : ''}" id="elevated-task-status">${elevatedTaskInstalled ? 'INSTALLED' : 'NOT INSTALLED'}</span>
                  </div>
                  <label class="toggle-row mt-8" for="set-elevated-task-terminal">
                    <span class="muted">Allow Elevated Terminal in Task Policy</span>
                    <span class="switch"><input id="set-elevated-task-terminal" type="checkbox" role="switch" data-no-autosave="true" data-loopback-locked="${isSameMachine ? 'false' : 'true'}"${elevatedTaskTerminal ? ' checked' : ''}${readOnlyMode || !isSameMachine ? ' disabled' : ''}${readOnlyMode ? ' title="Blocked while Global Read-Only Mode is ON."' : !isSameMachine ? ' title="Loopback only: open this dashboard on localhost."' : ''} /><span class="slider"></span></span>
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
                    <span class="switch"><input id="set-shared-notify" type="checkbox" role="switch" data-shared-setting="notifyEnabled"${notifyEnabled ? ' checked' : ''} /><span class="slider"></span></span>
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
                    <span class="switch"><input id="set-shared-tray" type="checkbox" role="switch" data-shared-setting="trayEnabled"${trayEnabled ? ' checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Shows system tray icons with quick status and pause/resume controls for active services.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-shared-auto-open">
                    <span class="toggle-title">Auto-Open Dashboard on Start</span>
                    <span class="switch"><input id="set-shared-auto-open" type="checkbox" role="switch" data-shared-setting="autoOpenDashboard"${autoOpenDashboard ? ' checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Automatically opens the loopback dashboard in your default browser when the daemon starts.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <label for="set-shared-retention">Audit Log Retention (Days)</label>
              <input id="set-shared-retention" type="number" min="1" max="365" data-shared-setting="auditRetentionDays" value="${escapeHtml(String(auditRetentionDays))}" />
              <div class="field-desc mt-6">Daily JSONL audit log files older than this many days are automatically pruned (1–365).</div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field danger-state">
                  <label class="toggle-row" for="set-shared-lan">
                    <span class="toggle-title">Allow Local Network (LAN) Access</span>
                    <span class="switch"><input id="set-shared-lan" type="checkbox" role="switch" data-shared-setting="dashboardLanEnabled"${dashboardLanEnabled ? ' checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Lets other devices on your local network open this dashboard and run maintenance actions (self-repair, sidecar/dependency installs, and updates) without signing in. Keep OFF on untrusted networks.</div>
                  <div id="shared-lan-urls" class="field-desc mono mt-6${dashboardLanEnabled ? '' : ' hidden'}">${dashboardLanEnabled ? (dashboardLanUrls.length > 0 ? 'LAN URL(s): ' + dashboardLanUrls.map((u) => escapeHtml(u)).join(', ') : 'LAN enabled (no local network IP detected).') : ''}</div>
                </div>
              </div>
            </div>
            <div class="field">
              <label for="set-shared-lan-allowlist">Allowed Local Network IPs (Optional)</label>
              <input id="set-shared-lan-allowlist" type="text" placeholder="192.168.4.0/24, 192.168.4.50" data-shared-setting="dashboardLanAllowlist" value="${escapeHtml(dashboardLanAllowlist)}" />
              <div class="field-desc mt-6">Comma-separated IP addresses or ranges allowed when local network access is ON. Leave blank to allow all private network devices. This computer is always allowed.</div>
            </div>
          </div>

          <div class="subpanel mt-14" id="sec-shared-webhooks">
            <div class="subpanel-title">Alert Webhooks (ntfy / Discord / Telegram / Generic)</div>
            <div class="toggle-list mt-6">
              <div class="toggle-field">
                <label class="toggle-row" for="set-webhooks-enabled">
                  <span class="toggle-title">Enable Outbound Webhook Alerts</span>
                  <span class="switch"><input id="set-webhooks-enabled" type="checkbox" role="switch" data-action="toggle-webhooks-enabled"${webhooksEnabled ? ' checked' : ''} /><span class="slider"></span></span>
                </label>
                <div class="field-desc">Sends safety-checked alerts when approvals are pending, tunnels fail, or background jobs finish.</div>
              </div>
            </div>
            <div class="row mt-8 row-wrap-10">
              <label class="pill cursor-pointer"><span class="switch switch-sm"><input type="checkbox" role="switch" class="w-auto webhook-event-cb" data-action="toggle-webhook-event" value="approval_requested" aria-label="Webhook alert for pending approvals"${webhookEvents.has('approval_requested') ? ' checked' : ''} /><span class="slider"></span></span> Pending Approvals</label>
              <label class="pill cursor-pointer"><span class="switch switch-sm"><input type="checkbox" role="switch" class="w-auto webhook-event-cb" data-action="toggle-webhook-event" value="tunnel_failed" aria-label="Webhook alert for tunnel failures"${webhookEvents.has('tunnel_failed') ? ' checked' : ''} /><span class="slider"></span></span> Tunnel Failures</label>
              <label class="pill cursor-pointer"><span class="switch switch-sm"><input type="checkbox" role="switch" class="w-auto webhook-event-cb" data-action="toggle-webhook-event" value="job_completed" aria-label="Webhook alert for background jobs"${webhookEvents.has('job_completed') ? ' checked' : ''} /><span class="slider"></span></span> Background Jobs</label>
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

    <div class="card section" id="sec-shared-providers">
      <details class="sec-details" data-section-id="sec-shared-providers"${secOpen('sec-shared-providers')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>AI Providers</span>
        </summary>
        <div class="sec-body">
          <div class="row mb-12 row-between">
            <div id="shared-agent-summary" class="muted">Configure local AI apps and cloud providers used by Task Agents.</div>
            <div class="row row-gap-8">
              <button type="button" class="btn" id="btn-probe-agent" data-action="probe-agent" data-tooltip="Scan this computer for running local AI apps.">Scan AI</button>
              <button type="button" class="btn" id="btn-test-agent" data-action="test-agent" data-tooltip="Send a quick test prompt to the highest-priority ready AI provider.">Test AI</button>
            </div>
          </div>
          <h3 class="subheading-sm">Local AI Providers (Auto-Detected — Toggle On/Off &amp; Select Model)</h3>
          <div id="local-runners-grid" class="provider-grid"></div>
          <h3 class="subheading-sm-mt14">Cloud AI Providers (Select Model &amp; Add API Key)</h3>
          <div id="cloud-providers-grid" class="provider-grid"></div>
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
            <div class="subpanel-title">Tunnel &amp; Auth</div>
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

    <div class="card section" id="sec-oauth-clients">
      <details class="sec-details" data-section-id="sec-oauth-clients"${secOpen('sec-oauth-clients')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span><span>OAuth Clients (<span id="oauth-clients-count">${state.oauthClients.length}</span>)</span></span>
        </summary>
        <div class="sec-body">
          <div id="oauth-clients-wrap">${oauthClientsHtml}</div>
        </div>
      </details>
    </div>

    <div class="card section" id="sec-keyring">
      <details class="sec-details" data-section-id="sec-keyring"${secOpen('sec-keyring')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Master Keyring</span>
        </summary>
        <div class="sec-body">
          <div id="new-key-reveal" role="status" aria-live="polite" class="card banner-card banner-accent mb-12"></div>
          <div class="table-wrap" tabindex="0" role="region" aria-label="Master keyring"><table aria-label="Master keyring">
            <thead>
              <tr><th scope="col" class="col-md">Key Name</th><th scope="col" class="col-md">Key</th><th scope="col" class="col-lg">Allowed Services</th><th scope="col" class="nowrap">Actions</th></tr>
            </thead>
            <tbody id="keyring-tbody">${keysRowsHtml}</tbody>
            <tfoot>
              <tr>
                <td><input type="text" id="new-key-name" class="max-w-260" aria-label="New key label" placeholder="Key label (e.g. Claude Desktop)" /></td>
                <td class="muted">—</td>
                <td>
                  <div class="row">
                    ${state.services
                      .map(
                        (svc) =>
                          `<label class="pill cursor-pointer"><span class="switch switch-sm"><input type="checkbox" role="switch" class="new-key-svc w-auto" value="${escapeHtml(svc.id)}" checked /><span class="slider"></span></span> ${escapeHtml(svc.id)}</label>`
                      )
                      .join('')}
                  </div>
                </td>
                <td>
                  <button type="button" class="btn" data-action="add-key" data-tooltip="Generate a new scoped bearer key in the Master Keyring.">Add</button>
                </td>
              </tr>
            </tfoot>
          </table></div>
        </div>
      </details>
    </div>

    <div class="card section" id="sec-shared-telemetry">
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

    <div class="card section" id="sec-shared-audit">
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
          <div class="table-wrap" tabindex="0" role="region" aria-label="Audit Log">
            <table class="audit-table" aria-label="Audit Log">
              ${renderAuditTableHeadHtml()}
              <tbody id="shared-audit-tbody">${auditRowsHtml}</tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-settings-io" class="card section">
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
                <span class="switch"><input type="checkbox" role="switch" id="export-include-secrets" checked /><span class="slider"></span></span>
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

  const scriptHtml = `<script>
    (function () {
      async function copyText(text) {
        if (!text) return;
        await window.lmcpCopyWithToast(text);
      }

      let newKeyRevealTimer = null;
      let newKeyRevealActive = false;
      function clearNewKeyReveal() {
        if (newKeyRevealTimer) {
          clearTimeout(newKeyRevealTimer);
          newKeyRevealTimer = null;
        }
        newKeyRevealActive = false;
        const revealEl = document.getElementById('new-key-reveal');
        if (revealEl) {
          revealEl.classList.remove('show');
          revealEl.innerHTML = '';
        }
      }

      let sharedRefreshSeq = 0;
      let sharedRefreshAbort = null;
      let pendingRefreshIds = new Set();
      let pendingRefreshFull = false;

      async function refreshSharedView(onlySectionIds) {
        if (Array.isArray(onlySectionIds) && onlySectionIds.length > 0) {
          onlySectionIds.forEach((id) => pendingRefreshIds.add(id));
        } else {
          pendingRefreshFull = true;
        }
        const seq = ++sharedRefreshSeq;
        if (sharedRefreshAbort) {
          try { sharedRefreshAbort.abort(); } catch {}
        }
        const ac = new AbortController();
        sharedRefreshAbort = ac;
        const timeoutId = setTimeout(() => ac.abort(), 15000);
        try {
          const res = await fetch(window.location.pathname, { cache: 'no-store', signal: ac.signal });
          if (!res.ok) return;
          const html = await res.text();
          if (seq !== sharedRefreshSeq) return;
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const revealEl = document.getElementById('new-key-reveal');
          const revealHtml = revealEl ? revealEl.innerHTML : '';
          const revealShown = Boolean(newKeyRevealActive && revealEl && revealEl.classList.contains('show') && revealHtml);
          const allIds = [
            'sec-setup',
            'sec-overview',
            'sec-services',
            'sec-shared-connector',
            'sec-shared-settings',
            'sec-shared-providers',
            'sec-keyring',
            'sec-oauth-clients',
          ];
          const ids = pendingRefreshFull || pendingRefreshIds.size === 0 ? allIds : Array.from(pendingRefreshIds);
          pendingRefreshFull = false;
          pendingRefreshIds.clear();
          const urlsDataEl = doc.getElementById('shared-urls-data');
          if (urlsDataEl && urlsDataEl.textContent) {
            try {
              const nextUrls = JSON.parse(urlsDataEl.textContent);
              if (nextUrls && typeof nextUrls === 'object') {
                Object.assign(sharedConnectorUrls, nextUrls);
              }
            } catch {}
          }
          const activeEl = document.activeElement;
          const isFocusedTextControl = (node) =>
            Boolean(
              node &&
              (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.tagName === 'SELECT') &&
              (node.tagName !== 'INPUT' || (node.type !== 'checkbox' && node.type !== 'radio'))
            );
          for (const id of ids) {
            const cur = document.getElementById(id);
            const next = doc.getElementById(id);
            if (!cur || !next) continue;
            if (cur.querySelector('dialog[open]')) {
              continue;
            }
            const curDetails = cur.querySelectorAll('details');
            const nextDetails = next.querySelectorAll('details');
            for (let di = 0; di < Math.min(curDetails.length, nextDetails.length); di += 1) {
              if (curDetails[di].open) nextDetails[di].setAttribute('open', '');
              else nextDetails[di].removeAttribute('open');
            }
            if (window.Idiomorph && typeof window.Idiomorph.morph === 'function') {
              window.Idiomorph.morph(cur, next, {
                morphStyle: 'outerHTML',
                ignoreActiveValue: true,
                restoreFocus: true,
                callbacks: {
                  beforeNodeMorphed(oldNode, newNode) {
                    if (oldNode && typeof oldNode.hasAttribute === 'function' && oldNode.hasAttribute('data-idiomorph-ignore')) {
                      return false;
                    }
                    if (oldNode && oldNode.tagName === 'DIALOG' && oldNode.open) {
                      return false;
                    }
                    if (oldNode instanceof HTMLDetailsElement && newNode instanceof HTMLDetailsElement) {
                      if (oldNode.open) newNode.setAttribute('open', '');
                      else newNode.removeAttribute('open');
                    }
                    if (activeEl && oldNode === activeEl && isFocusedTextControl(oldNode)) {
                      return false;
                    }
                    return true;
                  },
                },
              });
            } else {
              if (activeEl && cur.contains(activeEl) && isFocusedTextControl(activeEl)) {
                continue;
              }
              cur.replaceWith(next);
            }
          }
          if (newKeyRevealActive && revealShown) {
            const nextReveal = document.getElementById('new-key-reveal');
            if (nextReveal) {
              nextReveal.innerHTML = revealHtml;
              nextReveal.classList.add('show');
            }
          }
          if (typeof window.lmcpInitCollapsibleSections === 'function') {
            window.lmcpInitCollapsibleSections();
          }
          if (ids.includes('sec-shared-providers')) {
            lastLocalGridKey = '';
            lastCloudGridKey = '';
            renderSharedProviderGrids();
          }
          if (ids.includes('sec-shared-connector')) {
            renderSharedConnector();
          }
          window.dispatchEvent(new CustomEvent('lmcp:view-refreshed'));
          const telemetryDetails = document.querySelector('#sec-shared-telemetry details');
          if (telemetryDetails instanceof HTMLDetailsElement && telemetryDetails.open) {
            void loadTelemetry();
          }
        } catch {
          // Ignore transient refresh/abort errors.
        } finally {
          clearTimeout(timeoutId);
          if (sharedRefreshAbort === ac) sharedRefreshAbort = null;
        }
      }

      const ICON_PLAY_SVG = ${JSON.stringify(ICONS.play).replace(/</g, '\\u003c')};
      const ICON_PAUSE_SVG = ${JSON.stringify(ICONS.pause).replace(/</g, '\\u003c')};
      const sharedConnectorUrls = ${JSON.stringify({
        publicMcp: state.urls?.sharedPublicMcp ?? null,
        publicSse: state.urls?.sharedPublicSse ?? null,
        localMcp: state.urls?.sharedLocalMcp ?? 'http://127.0.0.1:8932/mcp',
      }).replace(/</g, '\\u003c')};
      let sharedQrRevealUntil = 0;
      let sharedQrRevealTimer = null;
      let lastSharedQrKey = '';

      function maskSharedUrl(u) {
        if (!u) return '';
        return typeof window.lmcpMaskConnectorUrl === 'function'
          ? window.lmcpMaskConnectorUrl(u)
          : u.replace(/(\\/(?:mcp|sse|messages|openapi\\.json)\\/)([A-Za-z0-9_-]+)/, '$1••••••••••••••••');
      }

      function getSharedActiveUrl() {
        return sharedConnectorUrls.publicMcp || sharedConnectorUrls.localMcp;
      }

      function renderSharedConnector() {
        const pubEl = document.getElementById('shared-url-public');
        const sseEl = document.getElementById('shared-url-public-sse');
        const locEl = document.getElementById('shared-url-local');
        if (pubEl) {
          if (sharedConnectorUrls.publicMcp) pubEl.textContent = maskSharedUrl(sharedConnectorUrls.publicMcp);
          else pubEl.textContent = 'Tunnel inactive (local-only)';
        }
        if (sseEl) sseEl.textContent = sharedConnectorUrls.publicSse ? maskSharedUrl(sharedConnectorUrls.publicSse) : '—';
        if (locEl) locEl.textContent = maskSharedUrl(sharedConnectorUrls.localMcp);
        const qrImg = document.getElementById('shared-qr-img');
        const qrPh = document.getElementById('shared-qr-placeholder');
        const activeUrl = getSharedActiveUrl();
        const hasToken = /\\/(?:mcp|sse)\\/[A-Za-z0-9_-]+$/.test(activeUrl);
        const showQr = !hasToken || Date.now() < sharedQrRevealUntil;
        if (qrImg && qrPh) {
          if (!showQr) {
            lastSharedQrKey = '';
            qrImg.style.display = 'none';
            qrImg.removeAttribute('src');
            qrPh.style.display = 'flex';
          } else {
            const target = sharedConnectorUrls.publicMcp ? 'sharedPublicMcp' : 'sharedLocalMcp';
            const qrKey = target + '|' + activeUrl;
            if (qrKey !== lastSharedQrKey || !qrImg.getAttribute('src')) {
              lastSharedQrKey = qrKey;
              qrImg.src = '/api/qr?target=' + encodeURIComponent(target);
            }
            qrImg.style.display = 'block';
            qrPh.style.display = 'none';
          }
        }
      }

      function buildSharedSnippet(kind) {
        const snippetUrl = getSharedActiveUrl();
        const localSnippetUrl = sharedConnectorUrls.localMcp || snippetUrl;
        if (kind === 'desktop') {
          return JSON.stringify({ mcpServers: { 'local-mcp': { command: 'npx', args: ['-y', 'mcp-remote', localSnippetUrl] } } }, null, 2);
        }
        if (kind === 'cursor') {
          return JSON.stringify({ mcpServers: { 'local-mcp': { url: localSnippetUrl } } }, null, 2);
        }
        if (kind === 'curl') {
          return 'curl -s -X POST ' + JSON.stringify(snippetUrl) + ' -H "Content-Type: application/json" -d ' + JSON.stringify('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
        }
        return 'Connector URL (Shared All Services): ' + snippetUrl + '\\nAuth: ' + (/\\/(?:mcp|sse)\\/[A-Za-z0-9_-]+$/.test(snippetUrl) ? 'None (path-token in URL)' : 'OAuth 2.1 (leave client secret empty)');
      }

      function syncSharedSetupGuide(st) {
        const s = (st && st.settings) || sharedSettingsState || {};
        const pages = s.dashboardSetupDismissedPages;
        const dismissed =
          pages && typeof pages === 'object' && Object.prototype.hasOwnProperty.call(pages, 'shared')
            ? Boolean(pages.shared)
            : Boolean(s.dashboardSetupDismissed);
        const secSetup = document.getElementById('sec-setup');
        const reopenBtn = document.getElementById('btn-reopen-setup');
        if (secSetup) secSetup.classList.toggle('hidden', dismissed);
        if (reopenBtn) reopenBtn.classList.toggle('hidden', !dismissed);

        const stepStates = s.dashboardSetupSteps || {};
        const tOnline = Boolean(st && st.tunnel && st.tunnel.active && st.tunnel.publicBaseUrl);
        const tNone = Boolean(st && st.tunnel && st.tunnel.provider === 'none');
        const hasTotalReq = Boolean(
          st && st.proxy && typeof st.proxy.totalRequests === 'number' && st.proxy.totalRequests > 0
        );
        const hasOauth = Boolean(st && Array.isArray(st.oauthClients) && st.oauthClients.length > 0);
        const hasExtraKeys = Boolean(st && Array.isArray(st.keys) && st.keys.length > 1);
        const agentAvail = Boolean(
          (st && st.agent && st.agent.available) || (sharedAgentState && sharedAgentState.available)
        );
        const autoMap = {
          'shared-tunnel': st && st.tunnel ? tNone || tOnline : undefined,
          'shared-keys': st && st.keys ? s.linkMode === 'token' || hasExtraKeys : undefined,
          'shared-services': false,
          'shared-client': st && (st.oauthClients || st.proxy) ? hasOauth || hasTotalReq : undefined,
          'shared-providers': (st && st.agent) || sharedAgentState ? agentAvail : undefined,
          'shared-security': false,
        };
        const cards = document.querySelectorAll('#sec-setup .setup-step');
        let doneCount = 0;
        cards.forEach((card) => {
          const id = card.getAttribute('data-step-card') || '';
          const manual = stepStates[id];
          let done;
          if (manual === 'done') done = true;
          else if (manual === 'pending') done = false;
          else if (autoMap[id] !== undefined) done = Boolean(autoMap[id]);
          else done = card.classList.contains('done');
          card.classList.toggle('done', done);
          if (done) doneCount += 1;
          const titleEl = card.querySelector('.setup-step-title');
          if (titleEl) {
            let pill = titleEl.querySelector('.pill.ok');
            if (done && !pill) {
              pill = document.createElement('span');
              pill.className = 'pill ok';
              pill.textContent = 'Done';
              titleEl.appendChild(pill);
            } else if (!done && pill) {
              pill.remove();
            }
          }
          const btn = card.querySelector('button[data-action="setup-step"]');
          if (btn) {
            btn.setAttribute('data-step-val', done ? 'pending' : 'done');
            btn.textContent = done ? 'Undo' : 'Done';
            btn.className = 'btn ' + (done ? '' : 'success');
          }
        });
        const prog = document.getElementById('setup-progress');
        if (prog && cards.length > 0) {
          prog.textContent = doneCount + ' / ' + cards.length;
        }
      }

      function syncElevatedTaskControls(globalRo) {
        const termEl = document.getElementById('set-elevated-task-terminal');
        if (termEl instanceof HTMLInputElement) {
          const locked = termEl.getAttribute('data-loopback-locked') === 'true';
          termEl.disabled = Boolean(globalRo || locked);
          if (globalRo) {
            termEl.title = 'Blocked while Global Read-Only Mode is ON.';
            termEl.setAttribute('data-tooltip', 'Blocked while Global Read-Only Mode is ON.');
          } else if (locked) {
            termEl.title = 'Loopback only: open this dashboard on localhost.';
            termEl.setAttribute('data-tooltip', 'Loopback only: open this dashboard on localhost.');
          } else {
            termEl.removeAttribute('title');
            termEl.removeAttribute('data-tooltip');
          }
        }
        const installBtn = document.getElementById('btn-elevated-task-install');
        if (installBtn instanceof HTMLButtonElement) {
          const locked = installBtn.getAttribute('data-loopback-locked') === 'true';
          installBtn.disabled = Boolean(globalRo || locked);
          if (globalRo) {
            installBtn.title = 'Blocked while Global Read-Only Mode is ON.';
            installBtn.setAttribute('data-tooltip', 'Blocked while Global Read-Only Mode is ON.');
          } else if (locked) {
            installBtn.title = 'Loopback only: open this dashboard on localhost.';
            installBtn.setAttribute('data-tooltip', 'Loopback only: open this dashboard on localhost.');
          } else {
            installBtn.removeAttribute('title');
            installBtn.setAttribute('data-tooltip', 'Install or update the LocalMCP-ElevatedWorker Windows Scheduled Task (prompts once for UAC).');
          }
        }
      }

      function applySharedState(st) {
        if (!st || typeof st !== 'object') return;
        const escFn = typeof window.escapeHtml === 'function' ? window.escapeHtml : escAttr;
        if (st.urls && typeof st.urls === 'object') {
          if ('sharedPublicMcp' in st.urls) sharedConnectorUrls.publicMcp = st.urls.sharedPublicMcp || null;
          if ('sharedPublicSse' in st.urls) sharedConnectorUrls.publicSse = st.urls.sharedPublicSse || null;
          if ('sharedLocalMcp' in st.urls && st.urls.sharedLocalMcp) sharedConnectorUrls.localMcp = st.urls.sharedLocalMcp;
          renderSharedConnector();
        }
        if (st.agent && typeof st.agent === 'object') {
          sharedAgentState = st.agent;
        }
        if (st.settings && typeof st.settings === 'object') {
          sharedSettingsState = st.settings;
          const globalRo = Boolean(st.settings.readOnlyMode);
          const postureEl = document.getElementById('overview-sec-posture');
          if (postureEl) {
            postureEl.textContent = globalRo ? 'READ-ONLY' : 'STANDARD';
            const postureCard = postureEl.closest('.overview-card');
            if (postureCard) {
              postureCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
              postureCard.classList.add(globalRo ? 'status-warn' : 'status-info');
            }
          }
          const roBtn = document.getElementById('btn-overview-global-readonly');
          if (roBtn) {
            roBtn.classList.toggle('warn', globalRo);
            roBtn.setAttribute('data-value', globalRo ? 'false' : 'true');
            roBtn.setAttribute('aria-pressed', globalRo ? 'true' : 'false');
            const roSpan = roBtn.querySelector('span');
            if (roSpan) roSpan.textContent = 'Global Read-Only: ' + (globalRo ? 'ON' : 'OFF');
          }
          syncElevatedTaskControls(globalRo);
        }
        syncSharedSetupGuide(st);
        renderSharedProviderGrids();
        const paused = Boolean(st.proxy && st.proxy.paused);
        const statusWrap = document.getElementById('overview-proxy-status');
        if (statusWrap) {
          statusWrap.innerHTML = '<span class="pill ' + (paused ? 'err' : 'ok') + '">' + (paused ? 'STOPPED' : 'ACTIVE') + '</span>';
        }
        const reqEl = document.getElementById('overview-proxy-requests');
        if (reqEl && st.proxy && typeof st.proxy.totalRequests === 'number') {
          reqEl.textContent = 'Total requests: ' + st.proxy.totalRequests;
        }
        const pauseBtn = document.getElementById('btn-global-pause');
        if (pauseBtn) {
          const prevPaused = pauseBtn.getAttribute('aria-pressed') === 'true';
          const pauseLabel = paused ? 'Resume Access' : 'Pause Access';
          if (prevPaused !== paused || !pauseBtn.querySelector('svg')) {
            pauseBtn.innerHTML = (paused ? ICON_PLAY_SVG : ICON_PAUSE_SVG) + '<span>' + pauseLabel + '</span>';
          } else {
            const pSpan = pauseBtn.querySelector('span');
            if (pSpan) pSpan.textContent = pauseLabel;
          }
          pauseBtn.setAttribute('data-paused', paused ? 'false' : 'true');
          pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
          pauseBtn.className = 'btn ' + (paused ? 'primary' : 'danger');
        }
        if (st.tunnel) {
          const tOnline = Boolean(st.tunnel.active && st.tunnel.publicBaseUrl);
          const tStatus = document.getElementById('overview-tunnel-status');
          if (tStatus) {
            const isNone = st.tunnel.provider === 'none';
            const tClass = tOnline ? 'ok' : st.tunnel.lastError ? 'err' : isNone ? 'info' : 'warn';
            const tLabel = tOnline ? 'ONLINE' : isNone ? 'LOCAL-ONLY' : 'OFFLINE';
            tStatus.innerHTML = '<span class="pill ' + tClass + '">' + tLabel + '</span>';
          }
          const tUrl = document.getElementById('overview-tunnel-url');
          if (tUrl) tUrl.textContent = st.tunnel.publicBaseUrl || 'Local-only';
          const funnelBtn = document.getElementById('btn-funnel');
          if (funnelBtn) {
            const funnelLabel = tOnline ? 'Disable Public Access' : 'Enable Public Access';
            const funnelSpan = funnelBtn.querySelector('span');
            if (funnelSpan) funnelSpan.textContent = funnelLabel;
            else funnelBtn.textContent = funnelLabel;
            funnelBtn.setAttribute('aria-label', funnelLabel);
            funnelBtn.setAttribute('data-enabled', tOnline ? 'false' : 'true');
            funnelBtn.setAttribute('aria-pressed', tOnline ? 'true' : 'false');
            funnelBtn.className = 'btn ' + (tOnline ? 'btn-danger-hover' : 'primary');
          }
          const tHealthEl = document.getElementById('overview-tunnel-health');
          const tHealth = st.tunnel.details && st.tunnel.details.health ? st.tunnel.details.health : null;
          const isQuick = st.tunnel.provider === 'cloudflare-quick';
          if (tHealthEl) {
            if (isQuick && tHealth && tHealth.state && tHealth.state !== 'HEALTHY') {
              const hCls = tHealth.state === 'FAILED' ? 'err' : 'warn';
              tHealthEl.hidden = false;
              tHealthEl.innerHTML = '<span class="pill ' + hCls + '">HEALTH: ' + escFn(String(tHealth.state)) + '</span>';
            } else {
              tHealthEl.hidden = true;
              tHealthEl.innerHTML = '';
            }
          }
          const regenBtn = document.getElementById('btn-regenerate-tunnel');
          if (regenBtn) {
            regenBtn.hidden = !(isQuick && tOnline);
          }
        }
        if (Array.isArray(st.services)) {
          const paused = Boolean(st.proxy && st.proxy.paused);
          const svcEl = document.getElementById('overview-services-count');
          if (svcEl) {
            const activeCount = st.services.filter((s) => s.enabled !== false && s.state === 'running').length;
            svcEl.textContent = activeCount + ' / ' + st.services.length;
          }
          const svcMeta = document.getElementById('overview-services-meta');
          if (svcMeta) {
            const enabledCount = st.services.filter((s) => s.enabled).length;
            svcMeta.textContent = enabledCount + ' enabled';
          }
          st.services.forEach((s) => {
            const card = document.querySelector('[data-service-card="' + CSS.escape(s.id) + '"]');
            if (!card) return;
            const pill = card.querySelector('h2 .pill');
            if (pill) {
              const rawState = String(s.state || '').toUpperCase();
              const isReadOnly = Boolean(s.details && s.details.readOnly);
              const statusText = paused
                ? 'STOPPED'
                : s.enabled === false
                  ? 'DISABLED'
                  : rawState === 'NOT_INSTALLED'
                    ? 'NOT INSTALLED'
                    : rawState === 'RUNNING' && isReadOnly
                      ? 'READ-ONLY'
                      : rawState.replace(/_/g, ' ');
              pill.className =
                'pill ' +
                (paused || s.enabled === false
                  ? 'warn'
                  : s.state === 'error'
                    ? 'err'
                    : rawState === 'RUNNING' && !isReadOnly
                      ? 'ok'
                      : 'warn');
              pill.textContent = statusText;
            }
            const telEl = card.querySelector('[data-service-telemetry]');
            if (telEl) {
              telEl.textContent = 'Total Requests: ' + (s.totalRequests ?? 0) + ' • Active Sessions: ' + (s.activeSessions ?? 0);
            }
            const trayBtn = card.querySelector('[data-action="toggle-tray"]');
            if (trayBtn) {
              trayBtn.textContent = 'Tray: ' + (s.trayEnabled ? 'ON' : 'OFF');
              trayBtn.setAttribute('data-enabled', s.trayEnabled ? 'false' : 'true');
              trayBtn.setAttribute('aria-pressed', s.trayEnabled ? 'true' : 'false');
            }
            const toggleBtn = card.querySelector('[data-action="toggle-service"]');
            if (toggleBtn) {
              const verb = s.enabled ? 'Disable' : 'Enable';
              const svcName = card.querySelector('.svc-card-link span')?.textContent || s.name || s.id;
              const labelSpan = toggleBtn.querySelector('.btn-label-hide-sm');
              if (labelSpan) labelSpan.textContent = verb;
              else toggleBtn.textContent = verb;
              toggleBtn.setAttribute('aria-label', verb + ' ' + svcName);
              toggleBtn.setAttribute('data-tooltip', verb + ' ' + svcName);
              toggleBtn.classList.toggle('btn-danger-hover', Boolean(s.enabled));
              toggleBtn.classList.remove('danger');
              toggleBtn.setAttribute('data-enabled', s.enabled ? 'false' : 'true');
              toggleBtn.setAttribute('aria-pressed', s.enabled ? 'true' : 'false');
            }
            const elevBtn = card.querySelector('[data-action="toggle-elevated"]');
            if (elevBtn) {
              const elevOn = Boolean(s.details && s.details.allowElevated);
              const globalRo = Boolean(st.settings && st.settings.readOnlyMode);
              const svcRo = globalRo || Boolean(s.details && s.details.readOnly);
              elevBtn.textContent = 'Elevated Access: ' + (elevOn ? 'ON' : 'OFF');
              elevBtn.classList.toggle('warn', elevOn);
              elevBtn.setAttribute('data-enabled', elevOn ? 'false' : 'true');
              elevBtn.setAttribute('aria-pressed', elevOn ? 'true' : 'false');
              if (elevBtn instanceof HTMLButtonElement) {
                elevBtn.disabled = svcRo || elevBtn.getAttribute('data-loopback-locked') === 'true';
              }
            }
            const repairBtn = card.querySelector('[data-action="self-repair-service"]');
            if (repairBtn) {
              repairBtn.classList.toggle('warn', s.enabled !== false && s.state !== 'running');
            }
          });
        }
        if (Array.isArray(st.services) || Array.isArray(st.diagnostics)) {
          if (Array.isArray(st.services)) {
            window.__lmcpSharedHasSvcIssue = st.services.some((s) => s.enabled !== false && s.state !== 'running');
          }
          if (Array.isArray(st.diagnostics)) {
            window.__lmcpSharedHasDiagIssue = st.diagnostics.some(
              (d) => d && (d.severity === 'degraded' || d.severity === 'warning')
            );
          }
          const globalRepairBtn = document.getElementById('btn-run-self-repair');
          if (globalRepairBtn) {
            globalRepairBtn.classList.toggle(
              'warn',
              Boolean(window.__lmcpSharedHasSvcIssue || window.__lmcpSharedHasDiagIssue)
            );
          }
        }
        if (Array.isArray(st.oauthClients)) {
          renderOAuthClients(st.oauthClients);
        }
        if (st.settings && typeof st.settings === 'object') {
          const nEl = document.getElementById('set-shared-notify');
          if (nEl instanceof HTMLInputElement && document.activeElement !== nEl) nEl.checked = st.settings.notifyEnabled !== false;
          const tEl = document.getElementById('set-shared-tray');
          if (tEl instanceof HTMLInputElement && document.activeElement !== tEl) tEl.checked = st.settings.trayEnabled !== false;
          const aEl = document.getElementById('set-shared-auto-open');
          if (aEl instanceof HTMLInputElement && document.activeElement !== aEl) aEl.checked = Boolean(st.settings.autoOpenDashboard);
          const rEl = document.getElementById('set-shared-retention');
          if (rEl instanceof HTMLInputElement && document.activeElement !== rEl && st.settings.auditRetentionDays != null) {
            rEl.value = String(st.settings.auditRetentionDays);
          }
          const lanEl = document.getElementById('set-shared-lan');
          if (lanEl instanceof HTMLInputElement && document.activeElement !== lanEl) {
            lanEl.checked = Boolean(st.settings.dashboardLanEnabled);
          }
          const lanAllowEl = document.getElementById('set-shared-lan-allowlist');
          if (lanAllowEl instanceof HTMLInputElement && document.activeElement !== lanAllowEl) {
            lanAllowEl.value = String(st.settings.dashboardLanAllowlist || '');
          }
          const lanUrlsEl = document.getElementById('shared-lan-urls');
          if (lanUrlsEl) {
            if (st.settings.dashboardLanEnabled) {
              const urls = Array.isArray(st.dashboardLanUrls) ? st.dashboardLanUrls : [];
              lanUrlsEl.classList.remove('hidden');
              lanUrlsEl.textContent = urls.length > 0 ? 'LAN URL(s): ' + urls.join(', ') : 'LAN enabled (no non-internal IPv4 interface detected).';
            } else {
              lanUrlsEl.classList.add('hidden');
              lanUrlsEl.textContent = '';
            }
          }
        }
        if (st.elevatedHelper && typeof st.elevatedHelper === 'object') {
          const eh = st.elevatedHelper;
          const taskInstalled = Boolean(eh.taskInstalled);
          const globalRo = Boolean((st.settings && st.settings.readOnlyMode) || (sharedSettingsState && sharedSettingsState.readOnlyMode));
          const statusEl = document.getElementById('elevated-task-status');
          if (statusEl) {
            statusEl.textContent = taskInstalled ? 'INSTALLED' : 'NOT INSTALLED';
            statusEl.className = 'pill' + (taskInstalled ? ' ok' : '');
          }
          const installBtn = document.getElementById('btn-elevated-task-install');
          if (installBtn instanceof HTMLButtonElement) {
            installBtn.textContent = taskInstalled ? 'Update Task' : 'Install Task';
          }
          syncElevatedTaskControls(globalRo);
          const uninstallBtn = document.getElementById('btn-elevated-task-uninstall');
          if (uninstallBtn instanceof HTMLButtonElement) {
            uninstallBtn.hidden = !taskInstalled;
            uninstallBtn.disabled = uninstallBtn.getAttribute('data-loopback-locked') === 'true';
          }
        }
        if (st.startup && typeof st.startup === 'object') {
          const sEl = document.getElementById('set-startup');
          if (sEl instanceof HTMLInputElement && document.activeElement !== sEl) {
            sEl.disabled = st.startup.supported === false;
            sEl.checked = st.startup.supported === false ? false : Boolean(st.startup.enabled);
          }
        }
      }

      document.addEventListener('click', async (ev) => {
        const el = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        try {
          if (action === 'copy-text') {
            await copyText(el.getAttribute('data-copy') || '');
          } else if (action === 'setup-step') {
            const stepId = el.getAttribute('data-step-id') || '';
            const nextVal = el.getAttribute('data-step-val') === 'done' ? 'done' : 'pending';
            await window.lmcpPostJson('/api/settings', { dashboardSetupSteps: { [stepId]: nextVal } });
            sharedSettingsState = Object.assign({}, sharedSettingsState || {}, {
              dashboardSetupSteps: Object.assign({}, (sharedSettingsState && sharedSettingsState.dashboardSetupSteps) || {}, { [stepId]: nextVal }),
            });
            syncSharedSetupGuide({ settings: sharedSettingsState });
          } else if (action === 'dismiss-setup' || action === 'reopen-setup') {
            const dismissed = action === 'dismiss-setup';
            await window.lmcpPostJson('/api/settings', { dashboardSetupDismissedPages: { shared: dismissed } });
            sharedSettingsState = Object.assign({}, sharedSettingsState || {}, {
              dashboardSetupDismissedPages: Object.assign({}, (sharedSettingsState && sharedSettingsState.dashboardSetupDismissedPages) || {}, { shared: dismissed }),
            });
            const secSetup = document.getElementById('sec-setup');
            const reopenBtn = document.getElementById('btn-reopen-setup');
            if (secSetup) secSetup.classList.toggle('hidden', dismissed);
            if (reopenBtn) reopenBtn.classList.toggle('hidden', !dismissed);
            window.showToast(dismissed ? 'Setup Guide hidden (re-open anytime from header)' : 'Setup Guide reopened');
          } else if (action === 'dismiss-new-key-reveal') {
            clearNewKeyReveal();
          } else if (action === 'export-encrypted-backup') {
            const passphrase = await window.lmcpPrompt({ title: 'Encrypt Full Backup', message: 'Enter a passphrase (minimum 10 characters) to encrypt the backup:', placeholder: 'Minimum 10 characters', inputType: 'password' });
            if (!passphrase) return;
            const res = await fetch('/api/backup/export', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ passphrase, includeSecrets: true }),
            });
            if (!res.ok) {
              const errData = await res.json().catch(() => ({}));
              throw new Error(errData.error || 'HTTP ' + res.status);
            }
            const json = await res.text();
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const nowLocal = new Date();
            const date = typeof window.lmcpFormatLocalDateTime === 'function'
              ? window.lmcpFormatLocalDateTime(nowLocal, { mode: 'date' }).date.replace(/-/g, '')
              : String(nowLocal.getFullYear()) + String(nowLocal.getMonth() + 1).padStart(2, '0') + String(nowLocal.getDate()).padStart(2, '0');
            const a = document.createElement('a');
            a.href = url;
            a.download = 'local-mcp-backup-' + date + '.enc.json';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            window.showToast('Encrypted backup downloaded');
          } else if (action === 'export-settings') {
            const includeSecrets = Boolean(document.getElementById('export-include-secrets')?.checked ?? true);
            const statusEl = document.getElementById('settings-io-status');
            const res = await fetch('/api/settings/export?includeSecrets=' + (includeSecrets ? '1' : '0'), {
              headers: { Accept: 'application/json' },
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const json = await res.text();
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const date = typeof window.lmcpFormatLocalDateTime === 'function'
              ? window.lmcpFormatLocalDateTime(new Date(), { mode: 'date' }).date
              : new Date().toISOString().slice(0, 10);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'local-mcp-settings-' + date + '.json';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            const suffix = includeSecrets ? ' (with secrets & API keys)' : ' (without secrets & API keys)';
            if (statusEl) statusEl.textContent = 'Exported ' + a.download + suffix;
            window.showToast('Exported settings JSON' + suffix);
          } else if (action === 'copy-url') {
            const kind = el.getAttribute('data-url-kind') || '';
            const val = sharedConnectorUrls[kind];
            if (!val) {
              window.showToast('URL is currently unavailable', { type: 'error' });
              return;
            }
            await window.lmcpCopyWithToast(val, { successMessage: 'Copied ' + kind + ' URL' });
          } else if (action === 'copy-snippet') {
            const kind = el.getAttribute('data-snippet') || 'web';
            await window.lmcpCopyWithToast(buildSharedSnippet(kind), {
              successMessage: 'Copied ' + kind + ' snippet',
            });
          } else if (action === 'reveal-qr') {
            sharedQrRevealUntil = Date.now() + 30000;
            renderSharedConnector();
            if (sharedQrRevealTimer) clearTimeout(sharedQrRevealTimer);
            sharedQrRevealTimer = setTimeout(() => {
              sharedQrRevealUntil = 0;
              renderSharedConnector();
            }, 30000);
          } else if (action === 'toggle-elevated') {
            if (typeof window.lmcpToggleElevated === 'function') {
              await window.lmcpToggleElevated(el, () => refreshSharedView());
            }
          } else if (action === 'elevated-task-install' || action === 'elevated-task-uninstall') {
            if (el.getAttribute('data-loopback-locked') === 'true') {
              window.showToast('Loopback only: open this dashboard on localhost.', { type: 'error' });
              return;
            }
            const isInstall = action === 'elevated-task-install';
            if (isInstall && sharedSettingsState && sharedSettingsState.readOnlyMode) {
              window.showToast('Blocked while Global Read-Only Mode is ON.', { type: 'error' });
              return;
            }
            if (el instanceof HTMLButtonElement) el.disabled = true;
            try {
              const termEl = document.getElementById('set-elevated-task-terminal');
              const allowElevatedTerminal = termEl instanceof HTMLInputElement ? termEl.checked : false;
              await window.lmcpPostJson('/api/elevated-worker/task', {
                action: isInstall ? 'install' : 'uninstall',
                ...(isInstall ? { allowElevatedTerminal } : {}),
              });
              if (typeof window.showToast === 'function') {
                window.showToast(
                  isInstall
                    ? 'Installed LocalMCP-ElevatedWorker Scheduled Task'
                    : 'Removed LocalMCP-ElevatedWorker Scheduled Task',
                  { type: 'success' }
                );
              }
              await refreshSharedView();
            } catch (err) {
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
              }
            } finally {
              if (el instanceof HTMLButtonElement) {
                const locked = el.getAttribute('data-loopback-locked') === 'true';
                const globalRo = Boolean(sharedSettingsState && sharedSettingsState.readOnlyMode);
                el.disabled = locked || (isInstall && globalRo);
              }
            }
          } else if (action === 'toggle-service' || action === 'restart-service' || action === 'restart-all' || action === 'toggle-tray' || action === 'toggle-pause' || action === 'toggle-funnel' || action === 'regenerate-tunnel' || action === 'toggle-global-setting') {
            if (el instanceof HTMLButtonElement) el.disabled = true;
            try {
              if (action === 'toggle-service') {
                const id = el.getAttribute('data-service') || '';
                const enabled = el.getAttribute('data-enabled') === 'true';
                const card = el.closest('[data-service-card]');
                const pill = card ? card.querySelector('h2 .pill') : null;
                const prevPillText = pill ? pill.textContent : null;
                const prevPillClass = pill ? pill.className : null;
                const labelSpan = el.querySelector('.btn-label-hide-sm');
                const svcName = card?.querySelector('.svc-card-link span')?.textContent || id;
                const prevBtnText = labelSpan ? labelSpan.textContent : el.textContent;
                const prevAria = el.getAttribute('aria-label') || '';
                const prevTip = el.getAttribute('data-tooltip') || '';
                const prevAriaPressed = el.getAttribute('aria-pressed') || '';
                const prevDanger = el.classList.contains('danger');
                const prevDangerHover = el.classList.contains('btn-danger-hover');
                const prevDataEnabled = el.getAttribute('data-enabled') || '';
                const nextVerb = enabled ? 'Disable' : 'Enable';
                if (labelSpan) labelSpan.textContent = nextVerb;
                else el.textContent = nextVerb;
                el.setAttribute('aria-label', nextVerb + ' ' + svcName);
                el.setAttribute('data-tooltip', nextVerb + ' ' + svcName);
                el.setAttribute('aria-pressed', enabled ? 'true' : 'false');
                el.classList.toggle('btn-danger-hover', enabled);
                el.classList.remove('danger');
                el.setAttribute('data-enabled', enabled ? 'false' : 'true');
                if (pill && prevPillText !== 'STOPPED') {
                  pill.textContent = enabled ? 'RUNNING' : 'DISABLED';
                  pill.className = 'pill ' + (enabled ? 'ok' : 'warn');
                }
                try {
                  await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/enable', { enabled });
                  window.showToast((enabled ? 'Enabled ' : 'Disabled ') + id);
                  await refreshSharedView(['sec-overview', 'sec-services']);
                } catch (err) {
                  if (labelSpan) labelSpan.textContent = prevBtnText;
                  else el.textContent = prevBtnText;
                  if (prevAria) el.setAttribute('aria-label', prevAria);
                  if (prevTip) el.setAttribute('data-tooltip', prevTip);
                  if (prevAriaPressed) el.setAttribute('aria-pressed', prevAriaPressed);
                  el.classList.toggle('danger', prevDanger);
                  el.classList.toggle('btn-danger-hover', prevDangerHover);
                  el.setAttribute('data-enabled', prevDataEnabled);
                  if (pill && prevPillText !== null && prevPillClass !== null) {
                    pill.textContent = prevPillText;
                    pill.className = prevPillClass;
                  }
                  throw err;
                }
              } else if (action === 'restart-service') {
                const id = el.getAttribute('data-service') || '';
                const mode = el.getAttribute('data-mode') || 'quick';
                await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/restart', { mode });
                window.showToast('Restarted ' + id + ' (' + mode + ')');
                await refreshSharedView(['sec-overview', 'sec-services']);
              } else if (action === 'restart-all') {
                const mode = el.getAttribute('data-mode') || 'quick';
                await window.lmcpPostJson('/api/services/restart-all', { mode });
                window.showToast('Restarted all services (' + mode + ')');
                await refreshSharedView(['sec-overview', 'sec-services']);
              } else if (action === 'toggle-tray') {
                const id = el.getAttribute('data-service') || '';
                const enabled = el.getAttribute('data-enabled') === 'true';
                await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/tray', { enabled });
                window.showToast('Updated tray for ' + id);
                await refreshSharedView(['sec-services']);
              } else if (action === 'toggle-pause') {
                const paused = el.getAttribute('data-paused') === 'true';
                const pausedBanner = document.getElementById('global-paused-banner');
                const prevBannerHidden = pausedBanner ? pausedBanner.classList.contains('hidden') : null;
                if (pausedBanner) pausedBanner.classList.toggle('hidden', !paused);
                try {
                  await window.lmcpPostJson('/api/pause', { paused });
                  window.showToast(paused ? 'Proxy paused' : 'Proxy resumed');
                  await refreshSharedView(['sec-overview', 'sec-services']);
                } catch (pauseErr) {
                  if (pausedBanner && prevBannerHidden !== null) {
                    pausedBanner.classList.toggle('hidden', prevBannerHidden);
                  }
                  throw pauseErr;
                }
              } else if (action === 'toggle-funnel') {
                const enabled = el.getAttribute('data-enabled') === 'true';
                await window.lmcpPostJson('/api/funnel', { enabled });
                window.showToast(enabled ? 'Public Access enabled' : 'Public Access disabled');
                await refreshSharedView(['sec-overview', 'sec-setup', 'sec-shared-connector', 'sec-shared-settings']);
              } else if (action === 'regenerate-tunnel') {
                await window.lmcpPostJson('/api/tunnel/regenerate', {});
                window.showToast('Quick Tunnel regenerated');
                await refreshSharedView(['sec-overview', 'sec-shared-connector']);
              } else if (action === 'toggle-global-setting') {
                const key = el.getAttribute('data-key') || '';
                const value = el.getAttribute('data-value') === 'true';
                const postureEl = key === 'readOnlyMode' ? document.getElementById('overview-sec-posture') : null;
                const postureCard = postureEl ? postureEl.closest('.overview-card') : null;
                const roSpan = key === 'readOnlyMode' ? el.querySelector('span') : null;
                const prevPostureText = postureEl ? postureEl.textContent : null;
                const prevCardClass = postureCard ? postureCard.className : null;
                const prevBtnWarn = el.classList.contains('warn');
                const prevDataValue = el.getAttribute('data-value') || '';
                const prevAriaPressed = el.getAttribute('aria-pressed') || '';
                const prevSpanText = roSpan ? roSpan.textContent : null;
                const prevGlobalRo = Boolean(sharedSettingsState && sharedSettingsState.readOnlyMode);
                const prevElevStates =
                  key === 'readOnlyMode'
                    ? Array.from(document.querySelectorAll('button[data-action="toggle-elevated"]')).map((b) => ({
                        btn: b,
                        disabled: b instanceof HTMLButtonElement ? b.disabled : false,
                      }))
                    : [];
                if (key === 'readOnlyMode') {
                  if (postureEl) postureEl.textContent = value ? 'READ-ONLY' : 'STANDARD';
                  if (postureCard) {
                    postureCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
                    postureCard.classList.add(value ? 'status-warn' : 'status-info');
                  }
                  el.classList.toggle('warn', value);
                  el.setAttribute('data-value', value ? 'false' : 'true');
                  el.setAttribute('aria-pressed', value ? 'true' : 'false');
                  if (roSpan) roSpan.textContent = 'Global Read-Only: ' + (value ? 'ON' : 'OFF');
                  for (const { btn: eb } of prevElevStates) {
                    if (eb instanceof HTMLButtonElement) {
                      eb.disabled = Boolean(value) || eb.getAttribute('data-loopback-locked') === 'true';
                    }
                  }
                  syncElevatedTaskControls(value);
                }
                try {
                  await window.lmcpPostJson('/api/shared/settings', { [key]: value });
                  window.showToast('Settings updated');
                  await refreshSharedView();
                } catch (err) {
                  if (key === 'readOnlyMode') {
                    if (postureEl && prevPostureText !== null) postureEl.textContent = prevPostureText;
                    if (postureCard && prevCardClass !== null) postureCard.className = prevCardClass;
                    el.classList.toggle('warn', prevBtnWarn);
                    el.setAttribute('data-value', prevDataValue);
                    if (prevAriaPressed) el.setAttribute('aria-pressed', prevAriaPressed);
                    if (roSpan && prevSpanText !== null) roSpan.textContent = prevSpanText;
                    for (const { btn: eb, disabled: wasDisabled } of prevElevStates) {
                      if (eb instanceof HTMLButtonElement) eb.disabled = wasDisabled;
                    }
                    syncElevatedTaskControls(prevGlobalRo);
                  }
                  throw err;
                }
              }
            } finally {
              if (el instanceof HTMLButtonElement) el.disabled = false;
            }
          } else if (action === 'run-self-repair') {
            if (typeof window.lmcpRunSelfRepair === 'function') {
              await window.lmcpRunSelfRepair({
                endpoint: '/api/self-repair',
                title: 'System Self-Repair',
                triggerBtn: el,
                onComplete: async () => {
                  await refreshSharedView();
                },
              });
            }
          } else if (action === 'self-repair-service') {
            const id = el.getAttribute('data-service') || '';
            if (id && typeof window.lmcpRunSelfRepair === 'function') {
              const cardTitle = el.closest('[data-service-card]')?.querySelector('.svc-card-link span')?.textContent || id;
              await window.lmcpRunSelfRepair({
                serviceId: id,
                title: cardTitle + ' Self-Repair',
                triggerBtn: el,
                onComplete: async () => {
                  await refreshSharedView();
                },
              });
            }
          } else if (action === 'restart-daemon') {
            if (el instanceof HTMLButtonElement) el.disabled = true;
            const restartSpan = el.querySelector('span');
            if (restartSpan) restartSpan.textContent = 'Restarting...';
            else el.textContent = 'Restarting...';
            try {
              let previousStartedAt = null;
              try {
                const preRes = await fetch('/api/status', { cache: 'no-store' });
                if (preRes.ok) {
                  const preData = await preRes.json();
                  if (preData && typeof preData.startedAt === 'string') {
                    previousStartedAt = preData.startedAt;
                  }
                }
              } catch {
                // Ignore pre-restart status read error.
              }
              await window.lmcpPostJson('/api/restart', {});
              window.showToast('Restarting global daemon and dashboard...');
              await new Promise((r) => setTimeout(r, 1200));
              const deadline = Date.now() + 45000;
              let sawOffline = false;
              while (Date.now() < deadline) {
                try {
                  const probe = await fetch('/api/status', { cache: 'no-store' });
                  if (probe.ok) {
                    const data = await probe.json().catch(() => null);
                    const nextStartedAt = data && typeof data.startedAt === 'string' ? data.startedAt : null;
                    const restarted =
                      (previousStartedAt && nextStartedAt && nextStartedAt !== previousStartedAt) ||
                      (!previousStartedAt && sawOffline);
                    if (restarted) {
                      window.showToast('Daemon and dashboard restarted', { type: 'success' });
                      await refreshSharedView();
                      return;
                    }
                  }
                } catch {
                  sawOffline = true;
                }
                await new Promise((r) => setTimeout(r, 500));
              }
              window.showToast('Daemon restart timed out; check daemon.log', { type: 'error' });
            } finally {
              if (el instanceof HTMLButtonElement) el.disabled = false;
              if (restartSpan) restartSpan.textContent = 'Restart Local MCP';
              else el.textContent = 'Restart Local MCP';
            }
          } else if (action === 'add-key' || action === 'activate-key' || action === 'rotate-key' || action === 'delete-key' || action === 'revoke-oauth-client') {
            if (el instanceof HTMLButtonElement) el.disabled = true;
            try {
              if (action === 'add-key') {
                const name = ((document.getElementById('new-key-name') || {}).value || '').trim() || 'API Key';
                const allowedServices = Array.from(document.querySelectorAll('.new-key-svc:checked')).map((c) => c.value);
                const res = await window.lmcpPostJson('/api/keyring/add', { name, allowedServices });
                const reveal = document.getElementById('new-key-reveal');
                const secret = res.result?.secret ?? res.secret;
                if (reveal && secret) {
                  newKeyRevealActive = true;
                  if (newKeyRevealTimer) clearTimeout(newKeyRevealTimer);
                  newKeyRevealTimer = setTimeout(clearNewKeyReveal, 60000);
                  reveal.classList.add('show');
                  reveal.innerHTML =
                    '<strong>New Key Created (copy now — shown once, auto-hides in 60s):</strong> ' +
                    '<span class="mono">' +
                    window.escapeHtml(secret) +
                    '</span> <button type="button" class="btn btn-icon" aria-label="Copy key" data-action="copy-text" data-copy="' +
                    window.escapeHtml(secret) +
                    '" data-tooltip="Copy the new master key to clipboard.">${COPY_ICON_SVG}</button>' +
                    ' <button type="button" class="btn btn-sm" data-action="dismiss-new-key-reveal" aria-label="Dismiss new key reveal">Dismiss</button>';
                }
                await refreshSharedView();
                window.showToast('Added key: ' + name);
              } else if (action === 'activate-key') {
                const keyId = el.getAttribute('data-key-id') || '';
                await window.lmcpPostJson('/api/keyring/active', { keyId });
                window.showToast('Active key updated');
                await refreshSharedView();
              } else if (action === 'rotate-key') {
                const keyId = el.getAttribute('data-key-id') || '';
                const modalRes = await window.lmcpConfirm({
                  title: 'Rotate Master Key',
                  message: 'Generate a new secret for this Master Key? The current secret will be invalidated immediately.',
                  details:
                    'Any MCP clients or connector URLs using the old secret will receive HTTP 403 until updated with the new key.',
                  checkboxLabel: 'Also revoke existing OAuth 2.1 tokens during key rotation',
                  checkboxChecked: false,
                  confirmLabel: 'Rotate Key',
                  cancelLabel: 'Cancel',
                  danger: true,
                });
                if (!modalRes || !modalRes.confirmed) return;
                await window.lmcpPostJson('/api/keyring/rotate', { keyId, revokeOAuth: Boolean(modalRes.checked) });
                window.showToast('Master key rotated');
                await refreshSharedView();
              } else if (action === 'delete-key') {
                const keyId = el.getAttribute('data-key-id') || '';
                const confirmed = await window.lmcpConfirm({
                  title: 'Delete Key from Keyring',
                  message: 'Are you sure you want to permanently delete this key from the Master Keyring?',
                  details: 'Any clients authenticating with this key will immediately lose access. This action cannot be undone.',
                  confirmLabel: 'Delete Key',
                  cancelLabel: 'Cancel',
                  danger: true,
                });
                if (!confirmed) return;
                await window.lmcpPostJson('/api/keyring/delete', { keyId });
                window.showToast('Key deleted');
                await refreshSharedView();
              } else if (action === 'revoke-oauth-client') {
                const clientId = el.getAttribute('data-client-id') || '';
                const confirmed = await window.lmcpConfirm({
                  title: 'Revoke OAuth Client',
                  message: 'Revoke this OAuth client and invalidate its tokens?',
                  details: 'The client will immediately lose access and must re-authorize to reconnect.',
                  confirmLabel: 'Revoke Client',
                  cancelLabel: 'Cancel',
                  danger: true,
                });
                if (!confirmed) return;
                await window.lmcpPostJson('/api/oauth/clients/' + encodeURIComponent(clientId) + '/revoke', {});
                window.showToast('OAuth client revoked');
                await refreshSharedView();
              }
            } finally {
              if (el instanceof HTMLButtonElement) el.disabled = false;
            }
          } else if (action === 'probe-agent') {
            el.disabled = true;
            try {
              const res = await window.lmcpPostJson('/api/agent/probe', {});
              if (res && res.status) applySharedState(res.status);
              window.showToast('Local LLM runners re-scanned');
            } finally {
              el.disabled = false;
            }
          } else if (action === 'test-agent') {
            el.disabled = true;
            try {
              const res = await window.lmcpPostJson('/api/agent/test', {});
              const box = document.getElementById('agent-test-result');
              const txt = document.getElementById('agent-test-result-text');
              if (res && res.ok) {
                const msg = 'LLM OK (' + (res.providerId || 'agent') + ' / ' + (res.model || 'default') + ' in ' + (res.latencyMs || 0) + 'ms): ' + (res.reply || '');
                window.showToast(msg, { type: 'success', durationMs: 5000 });
                if (box && txt) { txt.textContent = msg; box.className = 'inline-test-result show ok'; }
              } else {
                const msg = 'LLM Test Failed: ' + ((res && res.error) || 'No ready provider');
                window.showToast(msg, { type: 'error', durationMs: 10000 });
                if (box && txt) { txt.textContent = msg; box.className = 'inline-test-result show err'; }
              }
            } finally {
              el.disabled = false;
            }
          } else if (action === 'close-test-result') {
            const box = document.getElementById('agent-test-result');
            if (box) box.classList.remove('show');
          } else if (action === 'add-webhook' || action === 'remove-webhook' || action === 'test-webhook') {
            if (el instanceof HTMLButtonElement) el.disabled = true;
            try {
              const dataEl = document.getElementById('shared-webhooks-data');
              const cur = dataEl && dataEl.textContent ? JSON.parse(dataEl.textContent) : { enabled: false, events: [], targets: [] };
              if (action === 'add-webhook') {
                const typeEl = document.getElementById('new-webhook-type');
                const urlEl = document.getElementById('new-webhook-url');
                const chatEl = document.getElementById('new-webhook-chat-id');
                const secretEl = document.getElementById('new-webhook-secret');
                const type = typeEl && 'value' in typeEl ? String(typeEl.value) : 'ntfy';
                const url = urlEl && 'value' in urlEl ? String(urlEl.value).trim() : '';
                const chatId = chatEl && 'value' in chatEl ? String(chatEl.value).trim() : '';
                const secret = secretEl && 'value' in secretEl ? String(secretEl.value).trim() : '';
                if (type !== 'telegram' && !url) throw new Error('Enter a webhook URL');
                if (type === 'telegram' && (!chatId || !secret)) throw new Error('Telegram requires Chat ID and Bot Token');
                const nextTargets = [...(cur.targets || []), { type, url, ...(chatId ? { chatId } : {}), ...(secret ? { secret } : {}), enabled: true }];
                await window.lmcpPostJson('/api/shared/settings', { webhooks: { targets: nextTargets } });
                if (secretEl && 'value' in secretEl) secretEl.value = '';
                window.showToast('Webhook target added', { type: 'success' });
                await refreshSharedView();
              } else if (action === 'remove-webhook') {
                const confirmed = await window.lmcpConfirm({
                  title: 'Remove Webhook Target',
                  message: 'Remove this webhook target from notifications?',
                  confirmLabel: 'Remove',
                  cancelLabel: 'Cancel',
                  danger: true,
                });
                if (!confirmed) return;
                const targetId = el.getAttribute('data-webhook-id') || '';
                const nextTargets = (cur.targets || []).filter((t) => t.id !== targetId);
                await window.lmcpPostJson('/api/shared/settings', { webhooks: { targets: nextTargets } });
                window.showToast('Webhook target removed');
                await refreshSharedView();
              } else if (action === 'test-webhook') {
                const targetId = el.getAttribute('data-webhook-id') || '';
                const res = await window.lmcpPostJson('/api/webhooks/test', targetId ? { targetId } : {});
                if (res && res.ok) {
                  window.showToast('Test webhook alert delivered', { type: 'success' });
                } else {
                  const firstErr = Array.isArray(res?.results) ? res.results.find((r) => !r.ok)?.error : null;
                  window.showToast('Webhook test failed: ' + (firstErr || 'Unknown error'), { type: 'error' });
                }
              }
            } finally {
              if (el instanceof HTMLButtonElement) el.disabled = false;
            }
          } else if (action === 'clear-audit') {
            const confirmed = await window.lmcpConfirm({
              title: 'Clear Audit Log',
              message: 'Clear all entries from the audit log view?',
              confirmLabel: 'Clear Log',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) return;
            await window.lmcpPostJson('/api/audit/clear', {});
            sharedAuditEntries = [];
            sharedAuditBuffered = [];
            updateLiveAuditBtn();
            renderSharedAudit();
            window.showToast('Audit log cleared');
          }
        } catch (err) {
          window.showToast('Error: ' + err.message, { type: 'error' });
        }
      });

      document.addEventListener('change', async (ev) => {
        const el = ev.target instanceof Element ? ev.target : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        try {
          if (action === 'set-link-mode' && el instanceof HTMLSelectElement) {
            await window.lmcpPostJson('/api/shared/settings', { linkMode: el.value });
            window.showToast('Link mode updated to ' + el.value);
            await refreshSharedView();
          } else if (action === 'toggle-webhooks-enabled' && el instanceof HTMLInputElement) {
            const prev = !el.checked;
            el.disabled = true;
            try {
              await window.lmcpPostJson('/api/shared/settings', { webhooks: { enabled: el.checked } });
              window.showToast('Alert webhooks ' + (el.checked ? 'enabled' : 'disabled'));
              await refreshSharedView();
            } catch (err) {
              el.checked = prev;
              throw err;
            } finally {
              el.disabled = false;
            }
          } else if (action === 'toggle-webhook-event' && el instanceof HTMLInputElement) {
            const prev = !el.checked;
            const events = Array.from(document.querySelectorAll('.webhook-event-cb:checked')).map((c) => c.value);
            el.disabled = true;
            try {
              await window.lmcpPostJson('/api/shared/settings', { webhooks: { events } });
              window.showToast('Webhook alert events updated');
              await refreshSharedView();
            } catch (err) {
              el.checked = prev;
              throw err;
            } finally {
              el.disabled = false;
            }
          } else if (action === 'set-tunnel-provider' && el instanceof HTMLSelectElement) {
            const cfBox = document.getElementById('cf-named-box');
            if (el.value === 'cloudflare-named') {
              if (cfBox) cfBox.hidden = false;
              return;
            }
            if (cfBox) cfBox.hidden = true;
            await window.lmcpPostJson('/api/tunnel/provider', { provider: el.value });
            window.showToast('Tunnel switched to ' + el.value);
            await refreshSharedView();
          } else if (el.id === 'set-startup' && el instanceof HTMLInputElement) {
            const next = el.checked;
            const prevDisabled = el.disabled;
            el.disabled = true;
            try {
              await window.lmcpPostJson('/api/startup', { enabled: next });
              window.showToast(next ? 'Windows startup autostart enabled' : 'Windows startup autostart disabled');
              await refreshSharedView();
            } catch (startupErr) {
              el.checked = !next;
              throw startupErr;
            } finally {
              el.disabled = prevDisabled;
            }
          } else if (el.hasAttribute('data-shared-setting')) {
            const key = el.getAttribute('data-shared-setting') || '';
            if (!key) return;
            let value;
            let prevChecked = false;
            let prevVal = '';
            if (el instanceof HTMLInputElement && el.type === 'checkbox') {
              value = el.checked;
              prevChecked = !el.checked;
              if (key === 'dashboardLanEnabled' && value === true) {
                const ok = await window.lmcpConfirm({
                  title: 'Enable Local Network (LAN) Access?',
                  message:
                    'This binds the dashboard to 0.0.0.0 so devices on your allowed LAN/Tailscale subnets can view status and control services.',
                  confirmLabel: 'Enable LAN Access',
                  danger: true,
                });
                if (!ok) {
                  el.checked = false;
                  return;
                }
              }
            } else if (el instanceof HTMLInputElement && el.type === 'number') {
              prevVal = el.dataset.prevValue !== undefined ? el.dataset.prevValue : el.defaultValue || '';
              if (el.value.trim() === '') return;
              const minVal = el.min !== '' ? Number(el.min) : 1;
              const maxVal = el.max !== '' ? Number(el.max) : 365;
              const raw = Math.round(Number(el.value));
              if (!Number.isFinite(raw)) return;
              value = Math.max(minVal, Math.min(maxVal, raw));
              el.value = String(value);
            } else if (el instanceof HTMLInputElement && el.type === 'text') {
              prevVal = el.dataset.prevValue !== undefined ? el.dataset.prevValue : el.defaultValue || '';
              value = el.value.trim();
              el.value = value;
            } else {
              return;
            }
            const prevDisabled = el instanceof HTMLInputElement ? el.disabled : false;
            if (el instanceof HTMLInputElement) el.disabled = true;
            try {
              await window.lmcpPostJson('/api/shared/settings', { [key]: value });
              if (el instanceof HTMLInputElement && el.type !== 'checkbox') {
                el.dataset.prevValue = String(value);
                el.defaultValue = String(value);
              }
              window.showToast('Shared setting saved');
              await refreshSharedView();
            } catch (settingErr) {
              if (el instanceof HTMLInputElement && el.type === 'checkbox') {
                el.checked = prevChecked;
              } else if (el instanceof HTMLInputElement) {
                el.value = prevVal;
              }
              throw settingErr;
            } finally {
              if (el instanceof HTMLInputElement) el.disabled = prevDisabled;
            }
          } else if (el.id === 'inspect-backup-file' && el instanceof HTMLInputElement && el.files && el.files[0]) {
            const file = el.files[0];
            try {
              if (file.size > 5 * 1024 * 1024) {
                throw new Error('Backup file exceeds 5 MB limit.');
              }
              const backup = JSON.parse(await file.text());
              if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
                throw new Error('Backup file must contain a JSON object.');
              }
              const passphrase = await window.lmcpPrompt({ title: 'Inspect Encrypted Backup', message: 'Enter backup passphrase to inspect (read-only):', placeholder: 'Backup passphrase', inputType: 'password' });
              if (!passphrase) return;
              const res = await fetch('/api/backup/inspect', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ backup, passphrase, includeValues: true }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
              const out = document.getElementById('encrypted-backup-inspect-out');
              if (out && data.manifest) {
                const m = data.manifest;
                out.textContent = '';
                const card = document.createElement('div');
                card.className = 'card';
                const hdr = document.createElement('div');
                hdr.className = 'muted';
                const secretsList = Array.isArray(m.secrets) ? m.secrets : [];
                hdr.textContent = 'Exported ' + (m.exportedAt || '') + ' (v' + (m.appVersion || '') + ') · ' + secretsList.length + ' reversible secret(s)';
                card.appendChild(hdr);
                secretsList.forEach((sec, i) => {
                  const row = document.createElement('div');
                  row.className = 'row mt-4';
                  const lbl = document.createElement('span');
                  lbl.className = 'mono';
                  lbl.textContent = String(sec.label || '') + ':';
                  const codeEl = document.createElement('code');
                  codeEl.id = 'bk-sec-' + i;
                  codeEl.textContent = String(sec.masked || '');
                  const revBtn = document.createElement('button');
                  revBtn.type = 'button';
                  revBtn.className = 'btn btn-sm';
                  revBtn.textContent = 'Reveal';
                  revBtn.setAttribute('aria-pressed', 'false');
                  revBtn.addEventListener('click', () => {
                    const showing = revBtn.getAttribute('aria-pressed') === 'true';
                    codeEl.textContent = showing ? String(sec.masked || '') : String(sec.value || '');
                    revBtn.textContent = showing ? 'Reveal' : 'Hide';
                    revBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
                  });
                  row.appendChild(lbl);
                  row.appendChild(document.createTextNode(' '));
                  row.appendChild(codeEl);
                  row.appendChild(document.createTextNode(' '));
                  row.appendChild(revBtn);
                  card.appendChild(row);
                });
                out.appendChild(card);
              }
              window.showToast('Backup decrypted for inspection');
            } catch (err) {
              window.showToast('Inspect failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
            } finally {
              el.value = '';
            }
          } else if (el.id === 'restore-backup-file' && el instanceof HTMLInputElement && el.files && el.files[0]) {
            const file = el.files[0];
            try {
              if (file.size > 5 * 1024 * 1024) {
                throw new Error('Backup file exceeds 5 MB limit.');
              }
              const backup = JSON.parse(await file.text());
              if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
                throw new Error('Backup file must contain a JSON object.');
              }
              const passphrase = await window.lmcpPrompt({ title: 'Restore Encrypted Backup', message: 'Enter backup passphrase to restore settings & secrets:', placeholder: 'Backup passphrase', inputType: 'password' });
              if (!passphrase) return;
              const res = await fetch('/api/backup/restore', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ backup, passphrase, mode: 'merge' }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
              window.showToast('Encrypted backup restored');
            } catch (err) {
              window.showToast('Restore failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
            } finally {
              el.value = '';
            }
          } else if (el.id === 'import-settings-file' && el instanceof HTMLInputElement && el.files && el.files[0]) {
            const file = el.files[0];
            const statusEl = document.getElementById('settings-io-status');
            try {
              if (file.size > 5 * 1024 * 1024) {
                throw new Error('Settings file exceeds 5 MB limit.');
              }
              const text = await file.text();
              const parsed = JSON.parse(text);
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('File must contain a JSON object.');
              }
              await window.lmcpPostJson('/api/settings/import', parsed);
              if (statusEl) statusEl.textContent = 'Imported settings from ' + file.name;
              window.showToast('Settings imported');
              await refreshSharedView();
            } catch (importErr) {
              const msg = importErr instanceof Error ? importErr.message : String(importErr);
              if (statusEl) statusEl.textContent = 'Import failed: ' + msg;
              throw importErr;
            } finally {
              el.value = '';
            }
          }
        } catch (err) {
          window.showToast('Error: ' + err.message, { type: 'error' });
        }
      });

      document.getElementById('shared-backup-modal')?.addEventListener('close', () => {
        const out = document.getElementById('encrypted-backup-inspect-out');
        if (out) out.textContent = '';
      });

      let sharedAuditEntries = ${JSON.stringify(initialAuditEntries).replace(/</g, '\\u003c')};
      let sharedAuditLivePaused = false;
      let sharedAuditBuffered = [];
      let sharedAuditRafId = 0;

      function scheduleSharedAuditRender() {
        if (sharedAuditRafId) return;
        sharedAuditRafId = requestAnimationFrame(() => {
          sharedAuditRafId = 0;
          renderSharedAudit();
        });
      }

      function inferEntryService(e) {
        if (e && e.service) return String(e.service);
        const t = String((e && e.toolName) || '');
        if (t.startsWith('folder_')) return 'folder';
        if (t.startsWith('terminal_')) return 'terminal';
        if (t.startsWith('desktop_') || t.startsWith('clipboard_') || t.startsWith('screen_') || t.startsWith('window_') || t.startsWith('remote_desktop_')) return 'desktop';
        if (t.startsWith('download_')) return 'download';
        if (t.startsWith('connection_') || t.startsWith('connections_') || t.startsWith('connector_')) return 'connector';
        if (t.startsWith('db_')) return 'db';
        if (t.startsWith('automation_') || t.startsWith('macro_')) return 'automation';
        if (t.startsWith('ssh_')) return 'ssh';
        if (t.startsWith('browser_')) return 'browser';
        const p = String((e && e.path) || '');
        if (p.includes('/folder')) return 'folder';
        if (p.includes('/terminal')) return 'terminal';
        if (p.includes('/desktop')) return 'desktop';
        if (p.includes('/download')) return 'download';
        if (p.includes('/connector')) return 'connector';
        if (p.includes('/db')) return 'db';
        if (p.includes('/automation')) return 'automation';
        if (p.includes('/ssh')) return 'ssh';
        return 'gateway';
      }

      function updateLiveAuditBtn() {
        const btn = document.getElementById('btn-toggle-live-audit');
        const badge = document.getElementById('shared-audit-unread');
        if (!btn) return;
        btn.setAttribute('aria-pressed', sharedAuditLivePaused ? 'true' : 'false');
        const label = sharedAuditLivePaused ? 'Resume ' : 'Pause ';
        if (btn.firstChild && btn.firstChild.nodeType === 3) {
          btn.firstChild.textContent = label;
        }
        if (badge) {
          const n = sharedAuditBuffered.length;
          badge.textContent = n > 0 ? '+' + n : '0';
          badge.classList.toggle('hidden', !(sharedAuditLivePaused && n > 0));
        }
      }

      function renderSharedAudit() {
        const tbody = document.getElementById('shared-audit-tbody');
        if (!tbody) return;
        const filterEl = document.getElementById('filter-shared-outcome');
        const svcEl = document.getElementById('filter-shared-service');
        const searchEl = document.getElementById('search-shared-audit');
        const filter = filterEl ? filterEl.value : 'all';
        const svcFilter = svcEl ? svcEl.value : 'all';
        const q = searchEl ? (searchEl.value || '').trim().toLowerCase() : '';
        const rows = sharedAuditEntries.filter((e) => {
          const outcome = String(e.outcome || e.decision || 'error');
          if (filter !== 'all' && outcome !== filter) return false;
          if (svcFilter !== 'all' && inferEntryService(e) !== svcFilter) return false;
          if (!q) return true;
          const hay = [e.toolName, e.rpcMethod || e.method, e.argsSummary, e.argsPayload, e.note, e.clientIp, e.path].join(' ').toLowerCase();
          return hay.includes(q);
        });
        if (typeof window.lmcpRenderAuditRows === 'function') {
          window.lmcpRenderAuditRows(tbody, rows, 'No matching audit entries.');
        }
      }
      if (typeof window.lmcpRegisterAuditEntries === 'function') {
        window.lmcpRegisterAuditEntries(document.getElementById('shared-audit-tbody'), sharedAuditEntries);
      }

      document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        const target = ev.target instanceof Element ? ev.target.closest('[data-action="reveal-qr"]') : null;
        if (!target) return;
        ev.preventDefault();
        target.click();
      });

      document.getElementById('filter-shared-outcome')?.addEventListener('change', renderSharedAudit);
      document.getElementById('filter-shared-service')?.addEventListener('change', renderSharedAudit);
      document.getElementById('search-shared-audit')?.addEventListener('input', renderSharedAudit);
      document.getElementById('btn-toggle-live-audit')?.addEventListener('click', () => {
        sharedAuditLivePaused = !sharedAuditLivePaused;
        if (!sharedAuditLivePaused && sharedAuditBuffered.length > 0) {
          sharedAuditEntries = sharedAuditBuffered.concat(sharedAuditEntries).slice(0, 200);
          sharedAuditBuffered = [];
          renderSharedAudit();
        }
        updateLiveAuditBtn();
      });

      let cfSaveTimer = null;
      async function saveCfNamed(clearTokenInput = false) {
        try {
          const cloudflareHostname = (document.getElementById('cf-hostname') || {}).value || '';
          const tokenEl = document.getElementById('cf-token');
          const cloudflareToken = tokenEl && 'value' in tokenEl ? String(tokenEl.value || '') : '';
          await window.lmcpPostJson('/api/tunnel/provider', {
            provider: 'cloudflare-named',
            cloudflareHostname,
            cloudflareToken: cloudflareToken || undefined,
          });
          if (clearTokenInput && tokenEl && 'value' in tokenEl) {
            tokenEl.value = '';
          }
          window.showToast('Saved Cloudflare Named Tunnel');
          await refreshSharedView();
        } catch (err) {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      }
      document.addEventListener('change', (ev) => {
        const t = ev.target;
        if (t instanceof HTMLElement && t.id === 'cf-hostname') {
          clearTimeout(cfSaveTimer);
          void saveCfNamed(false);
        } else if (t instanceof HTMLElement && t.id === 'cf-token') {
          clearTimeout(cfSaveTimer);
          void saveCfNamed(true);
        }
      });
      document.addEventListener('input', (ev) => {
        const t = ev.target;
        if (t instanceof HTMLElement && t.id === 'cf-hostname') {
          clearTimeout(cfSaveTimer);
          cfSaveTimer = setTimeout(() => { void saveCfNamed(false); }, 500);
        }
      });

      window.addEventListener('lmcp:entry', (ev) => {
        const e = ev.detail;
        if (!e) return;
        if (sharedAuditLivePaused) {
          sharedAuditBuffered.unshift(e);
          if (sharedAuditBuffered.length > 200) sharedAuditBuffered.length = 200;
          updateLiveAuditBtn();
          return;
        }
        sharedAuditEntries.unshift(e);
        if (sharedAuditEntries.length > 200) sharedAuditEntries.length = 200;
        scheduleSharedAuditRender();
      });

      let cachedTelemetryBuckets = [];
      let cachedTelemetryTools = null;

      function aggregateBucketsByHour(rows) {
        const map = new Map();
        (rows || []).forEach((r) => {
          const b = String(r.bucket || '');
          if (!b) return;
          const prev = map.get(b) || { bucket: b, calls: 0, errors: 0, weightedMs: 0, maxMs: 0 };
          const calls = Number(r.calls || 0);
          const errors = Number(r.errors || 0);
          prev.calls += calls;
          prev.errors += errors;
          prev.weightedMs += Number(r.avgMs || 0) * calls;
          prev.maxMs = Math.max(prev.maxMs, Number(r.maxMs || 0));
          map.set(b, prev);
        });
        return Array.from(map.values())
          .sort((a, b) => a.bucket.localeCompare(b.bucket))
          .map((x) => ({
            bucket: x.bucket,
            calls: x.calls,
            errors: x.errors,
            avgMs: x.calls > 0 ? Math.round((x.weightedMs / x.calls) * 10) / 10 : 0,
            maxMs: Math.round(x.maxMs * 10) / 10,
          }));
      }

      function drawTelemetryCanvas(canvasId, tooltipId, seriesList, buckets, unit) {
        const canvas = document.getElementById(canvasId);
        const tooltip = document.getElementById(tooltipId);
        if (!(canvas instanceof HTMLCanvasElement)) return;
        const rect = canvas.getBoundingClientRect();
        const w = Math.max(240, Math.floor(rect.width || 320));
        const h = Math.max(140, Math.floor(rect.height || 180));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, w, h);

        if (!buckets || buckets.length === 0) {
          ctx.fillStyle = '#94a3b8';
          ctx.font = '12px system-ui, sans-serif';
          ctx.fillText('No telemetry data in this window.', 12, Math.floor(h / 2));
          return;
        }

        const padL = 42;
        const padR = 12;
        const padT = 14;
        const padB = 24;
        const plotW = Math.max(10, w - padL - padR);
        const plotH = Math.max(10, h - padT - padB);
        let maxVal = 1;
        seriesList.forEach((sr) => {
          buckets.forEach((b) => {
            const v = Number(b[sr.key] || 0);
            if (v > maxVal) maxVal = v;
          });
        });

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
        ctx.lineWidth = 1;
        ctx.fillStyle = '#94a3b8';
        ctx.font = '11px system-ui, sans-serif';
        for (let i = 0; i <= 3; i += 1) {
          const y = padT + (plotH * i) / 3;
          ctx.beginPath();
          ctx.moveTo(padL, y);
          ctx.lineTo(w - padR, y);
          ctx.stroke();
          const val = Math.round(maxVal * (1 - i / 3));
          ctx.fillText(String(val), 4, y + 4);
        }

        const stepX = buckets.length > 1 ? plotW / (buckets.length - 1) : 0;
        seriesList.forEach((sr) => {
          ctx.strokeStyle = sr.color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          buckets.forEach((b, idx) => {
            const x = buckets.length > 1 ? padL + idx * stepX : padL + plotW / 2;
            const y = padT + plotH - (Number(b[sr.key] || 0) / maxVal) * plotH;
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.stroke();
          ctx.fillStyle = sr.color;
          buckets.forEach((b, idx) => {
            const x = buckets.length > 1 ? padL + idx * stepX : padL + plotW / 2;
            const y = padT + plotH - (Number(b[sr.key] || 0) / maxVal) * plotH;
            ctx.beginPath();
            ctx.arc(x, y, 2.5, 0, Math.PI * 2);
            ctx.fill();
          });
        });

        const firstLabel = String(buckets[0].bucket).slice(11, 16);
        const lastLabel = String(buckets[buckets.length - 1].bucket).slice(11, 16);
        ctx.fillStyle = '#94a3b8';
        ctx.fillText(firstLabel, padL, h - 6);
        ctx.fillText(lastLabel, Math.max(padL, w - padR - 34), h - 6);

        if (tooltip) {
          canvas.onmousemove = (ev) => {
            const cRect = canvas.getBoundingClientRect();
            const mx = ev.clientX - cRect.left;
            const rel = Math.max(0, Math.min(plotW, mx - padL));
            const idx = buckets.length > 1 ? Math.round((rel / plotW) * (buckets.length - 1)) : 0;
            const b = buckets[idx];
            if (!b) return;
            const lines = [window.escapeHtml(String(b.bucket).replace('T', ' ').slice(0, 16) + ' UTC')];
            seriesList.forEach((sr) => {
              lines.push(window.escapeHtml(sr.label + ': ' + b[sr.key] + (unit || '')));
            });
            tooltip.innerHTML = lines.join('<br>');
            tooltip.style.display = 'block';
            tooltip.style.left = Math.min(w - 130, Math.max(8, mx + 10)) + 'px';
            tooltip.style.top = '8px';
          };
          canvas.onmouseleave = () => {
            tooltip.style.display = 'none';
          };
        }
      }

      const activeUplotCharts = new Map();
      const activeUplotObservers = new Map();

      function destroyUplotChart(canvasId) {
        const obs = activeUplotObservers.get(canvasId);
        if (obs) {
          try { obs.disconnect(); } catch {}
          activeUplotObservers.delete(canvasId);
        }
        const chart = activeUplotCharts.get(canvasId);
        if (chart) {
          try { chart.destroy(); } catch {}
          activeUplotCharts.delete(canvasId);
        }
      }

      function renderUplotTelemetryChart(canvasId, tooltipId, seriesList, buckets, unit) {
        const canvas = document.getElementById(canvasId);
        if (!canvas || !canvas.parentElement) return false;
        const UPlotCtor = window.uPlot;
        if (typeof UPlotCtor !== 'function') return false;
        const wrap = canvas.parentElement;
        destroyUplotChart(canvasId);
        let host = wrap.querySelector('.telemetry-uplot-host');
        if (!buckets || buckets.length === 0) {
          if (host) host.remove();
          canvas.style.display = '';
          return false;
        }
        const width = Math.floor(wrap.clientWidth || 0);
        if (width <= 0) {
          if (typeof ResizeObserver === 'function') {
            const pendingRo = new ResizeObserver(() => {
              if (Math.floor(wrap.clientWidth || 0) > 0) {
                pendingRo.disconnect();
                if (activeUplotObservers.get(canvasId) === pendingRo) {
                  activeUplotObservers.delete(canvasId);
                }
                renderTelemetryCharts();
              }
            });
            pendingRo.observe(wrap);
            activeUplotObservers.set(canvasId, pendingRo);
          }
          return true;
        }
        canvas.style.display = 'none';
        const tooltip = document.getElementById(tooltipId);
        if (tooltip) tooltip.style.display = 'none';
        if (!host) {
          host = document.createElement('div');
          host.className = 'telemetry-uplot-host';
          host.setAttribute('data-idiomorph-ignore', 'true');
          wrap.insertBefore(host, canvas);
        }
        host.innerHTML = '';

        const xs = buckets.map((b, i) => {
          const parsed = Date.parse(String(b.bucket || ''));
          return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : Math.floor(Date.now() / 1000) + i * 3600;
        });
        const data = [xs, ...seriesList.map((sr) => buckets.map((b) => Number(b[sr.key]) || 0))];
        const opts = {
          width: Math.max(220, width),
          height: 170,
          scales: { x: { time: true } },
          axes: [
            { stroke: '#94a3b8', grid: { stroke: 'rgba(148,163,184,0.12)' }, ticks: { stroke: 'rgba(148,163,184,0.2)' } },
            {
              stroke: '#94a3b8',
              grid: { stroke: 'rgba(148,163,184,0.12)' },
              ticks: { stroke: 'rgba(148,163,184,0.2)' },
              values: (_u, vals) => vals.map((v) => (v == null ? '' : Math.round(v) + (unit || ''))),
            },
          ],
          series: [
            { label: 'Time' },
            ...seriesList.map((sr) => ({
              label: sr.label,
              stroke: sr.color,
              width: 2,
              fill: sr.color + '22',
              value: (_u, v) => (v == null ? '-' : v + (unit || '')),
            })),
          ],
        };
        const chart = new UPlotCtor(opts, data, host);
        activeUplotCharts.set(canvasId, chart);
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(() => {
            const nextW = Math.floor(wrap.clientWidth || 0);
            if (nextW > 0 && activeUplotCharts.get(canvasId) === chart) {
              try { chart.setSize({ width: Math.max(220, nextW), height: 170 }); } catch {}
            }
          });
          ro.observe(wrap);
          activeUplotObservers.set(canvasId, ro);
        }
        return true;
      }

      function renderTelemetryCharts() {
        const callsSeries = [
          { key: 'calls', label: 'Calls', color: '#60a5fa' },
          { key: 'errors', label: 'Errors', color: '#f87171' },
        ];
        const latencySeries = [
          { key: 'avgMs', label: 'Avg', color: '#34d399' },
          { key: 'maxMs', label: 'Max', color: '#fbbf24' },
        ];
        if (!renderUplotTelemetryChart('telemetry-canvas-calls', 'telemetry-tooltip-calls', callsSeries, cachedTelemetryBuckets, '')) {
          drawTelemetryCanvas('telemetry-canvas-calls', 'telemetry-tooltip-calls', callsSeries, cachedTelemetryBuckets, '');
        }
        if (!renderUplotTelemetryChart('telemetry-canvas-latency', 'telemetry-tooltip-latency', latencySeries, cachedTelemetryBuckets, ' ms')) {
          drawTelemetryCanvas('telemetry-canvas-latency', 'telemetry-tooltip-latency', latencySeries, cachedTelemetryBuckets, ' ms');
        }
      }

      function renderTelemetryToolsTable() {
        const tbody = document.getElementById('telemetry-tools-tbody');
        const pill = document.getElementById('telemetry-summary-pill');
        if (!tbody || !cachedTelemetryTools) return;
        const data = cachedTelemetryTools;
        if (pill) {
          const errPct = data.totalCalls > 0 ? Math.round((data.totalErrors / data.totalCalls) * 1000) / 10 : 0;
          pill.textContent = data.totalCalls + ' calls • ' + data.totalErrors + ' errors (' + errPct + '%)';
          pill.className = 'pill ' + (errPct >= 10 ? 'warn' : 'ok');
        }
        const tools = Array.isArray(data.tools) ? data.tools : [];
        if (tools.length === 0) {
          tbody.innerHTML = '<tr><td colspan="8" class="muted">No tool calls recorded in this window.</td></tr>';
          return;
        }
        const maxCalls = Math.max(1, tools[0].calls || 1);
        tbody.innerHTML = tools
          .map((t) => {
            const pct = Math.max(4, Math.round((t.calls / maxCalls) * 100));
            const errCls = t.errorRate >= 10 ? ' class="num nowrap text-amber"' : ' class="num nowrap"';
            return (
              '<tr>' +
              '<td class="mono">' + window.escapeHtml(t.toolName) + '</td>' +
              '<td><span class="pill">' + window.escapeHtml(t.service) + '</span></td>' +
              '<td class="num nowrap"><span class="telemetry-calls-cell"><span class="mono">' + t.calls + '</span><span class="telemetry-bar-track"><span class="telemetry-bar-fill" style="width:' + pct + '%;"></span></span></span></td>' +
              '<td' + errCls + '>' + t.errorRate + '%</td>' +
              '<td class="mono num nowrap">' + t.avgMs + '</td>' +
              '<td class="mono num nowrap">' + t.p95Ms + '</td>' +
              '<td class="mono num nowrap">' + t.maxMs + '</td>' +
              '<td class="mono num nowrap">' + t.avgPayloadBytes + ' B</td>' +
              '</tr>'
            );
          })
          .join('');
      }

      let telemetrySeq = 0;
      let telemetryAbort = null;
      async function loadTelemetry() {
        const hoursEl = document.getElementById('telemetry-hours');
        const svcEl = document.getElementById('telemetry-service');
        const hours = hoursEl ? hoursEl.value : '24';
        const svc = svcEl ? svcEl.value : 'all';
        const qs = '?hours=' + encodeURIComponent(hours) + (svc && svc !== 'all' ? '&service=' + encodeURIComponent(svc) : '');
        const seq = ++telemetrySeq;
        if (telemetryAbort) {
          try { telemetryAbort.abort(); } catch {}
        }
        const ac = new AbortController();
        telemetryAbort = ac;
        const timeoutId = setTimeout(() => ac.abort(), 15000);
        try {
          const [histRes, toolsRes] = await Promise.all([
            fetch('/api/telemetry/history' + qs, { cache: 'no-store', signal: ac.signal }),
            fetch('/api/telemetry/tools' + qs + '&limit=15', { cache: 'no-store', signal: ac.signal }),
          ]);
          if (seq !== telemetrySeq) return;
          if (histRes.ok) {
            const hist = await histRes.json();
            if (seq !== telemetrySeq) return;
            cachedTelemetryBuckets = aggregateBucketsByHour(hist && hist.rows ? hist.rows : []);
            renderTelemetryCharts();
          }
          if (toolsRes.ok) {
            const toolsData = await toolsRes.json();
            if (seq !== telemetrySeq) return;
            cachedTelemetryTools = toolsData;
            renderTelemetryToolsTable();
          }
        } catch {
          // Ignore transient fetch/abort errors while offline/reconnecting.
        } finally {
          clearTimeout(timeoutId);
          if (telemetryAbort === ac) telemetryAbort = null;
        }
      }

      document.getElementById('telemetry-hours')?.addEventListener('change', () => { void loadTelemetry(); });
      document.getElementById('telemetry-service')?.addEventListener('change', () => { void loadTelemetry(); });
      document.getElementById('btn-refresh-telemetry')?.addEventListener('click', () => { void loadTelemetry(); });
      window.addEventListener('lmcp:view-refreshed', () => {
        if (cachedTelemetryBuckets.length > 0) {
          renderTelemetryCharts();
        }
        renderTelemetryToolsTable();
        updateLiveAuditBtn();
      });
      void loadTelemetry();

      window.addEventListener('lmcp:reconnected', () => {
        void refreshSharedView();
      });

      window.addEventListener('lmcp:state', (ev) => {
        applySharedState(ev.detail);
      });

      window.addEventListener('lmcp:request-refresh', () => {
        void refreshSharedView();
      });

      window.addEventListener('lmcp:cleared', () => {
        sharedAuditEntries = [];
        sharedAuditBuffered = [];
        updateLiveAuditBtn();
        renderSharedAudit();
      });

      const CLOUD_MODEL_SETTING_KEY = {
        google_ai_studio: 'agentGoogleAiModel',
        openrouter: 'agentOpenRouterModel',
        openai: 'agentOpenAiModel',
        google_vertex: 'agentVertexModel',
        anthropic: 'agentAnthropicModel',
        custom_cloud: 'agentCustomCloudModel',
      };
      const CLOUD_MODEL_PLACEHOLDER = {
        google_ai_studio: 'gemini-2.5-flash',
        openrouter: 'google/gemini-2.5-flash',
        openai: 'gpt-4.1-mini',
        google_vertex: 'gemini-2.5-flash',
        anthropic: 'claude-3-5-haiku-latest',
        custom_cloud: 'fast-model',
      };
      const CLOUD_SECRET_PLACEHOLDER = {
        google_ai_studio: 'GEMINI_API_KEY / AIza...',
        openrouter: 'OPENROUTER_API_KEY / sk-or-...',
        openai: 'OPENAI_API_KEY / sk-...',
        google_vertex: 'VERTEX_API_KEY or ya29. token',
        anthropic: 'ANTHROPIC_API_KEY / sk-ant-...',
        custom_cloud: 'Optional Bearer key',
      };
      const escAttr = (v) => String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

      let sharedAgentState = ${JSON.stringify(state.agent || null).replace(/</g, '\\u003c')};
      let sharedSettingsState = ${JSON.stringify(state.settings || {}).replace(/</g, '\\u003c')};
      let lastLocalGridKey = '';
      let lastCloudGridKey = '';
      let lastOAuthClientsKey = '';

      function renderOAuthClients(clients) {
        const countEl = document.getElementById('oauth-clients-count');
        if (countEl) countEl.textContent = String(clients.length);
        const wrap = document.getElementById('oauth-clients-wrap');
        if (!wrap) return;
        const sig = JSON.stringify(clients.map((c) => [c.clientId, c.clientName, c.activeTokens ?? 0, c.lastUsedAt ?? null]));
        if (sig === lastOAuthClientsKey && wrap.children.length > 0) return;
        lastOAuthClientsKey = sig;
        if (clients.length === 0) {
          wrap.innerHTML = '<p class="muted">No OAuth 2.1 clients registered yet.</p>';
          return;
        }
        const esc = typeof window.escapeHtml === 'function' ? window.escapeHtml : escAttr;
        const rows = clients
          .map((c) => {
            const fmt =
              typeof window.lmcpFormatLocalDateTime === 'function'
                ? window.lmcpFormatLocalDateTime(c.lastUsedAt, {
                    mode: 'datetime',
                    emptyText: 'Never',
                    emptyTitle: 'Never used',
                  })
                : {
                    text: c.lastUsedAt ? String(c.lastUsedAt).slice(0, 16).replace('T', ' ') : 'Never',
                    full: c.lastUsedAt || 'Never used',
                  };
            const tsAttr = c.lastUsedAt
              ? ' data-local-ts="' + esc(c.lastUsedAt) + '" data-local-ts-mode="datetime"'
              : '';
            const tipAttr = fmt.full ? ' data-tooltip="' + esc(fmt.full) + '" title="' + esc(fmt.full) + '"' : '';
            return (
              '<tr>' +
              '<td>' + esc(c.clientName || 'MCP Client') + '</td>' +
              '<td class="mono">' + esc(c.clientId) + '</td>' +
              '<td>' + String(c.activeTokens ?? 0) + '</td>' +
              '<td class="mono nowrap"' + tsAttr + tipAttr + '>' + esc(fmt.text) + '</td>' +
              '<td><button type="button" class="btn danger" data-action="revoke-oauth-client" data-client-id="' + esc(c.clientId) + '">Revoke</button></td>' +
              '</tr>'
            );
          })
          .join('\\n');
        wrap.innerHTML =
          '<div class="table-wrap" tabindex="0" role="region" aria-label="OAuth clients"><table aria-label="OAuth clients">' +
          '<thead><tr><th scope="col">Client</th><th scope="col">Client ID</th><th scope="col">Active Tokens</th><th scope="col">Last Used</th><th scope="col">Actions</th></tr></thead>' +
          '<tbody>' + rows + '</tbody>' +
          '</table></div>';
      }

      const providerToggleInFlight = new Set();
      async function toggleProviderEnabled(providerId, enabled) {
        if (providerToggleInFlight.has(providerId)) return;
        providerToggleInFlight.add(providerId);
        const prevDisabled = Array.isArray(sharedSettingsState?.agentDisabledProviders)
          ? [...sharedSettingsState.agentDisabledProviders]
          : [];
        const nextDisabled = enabled
          ? prevDisabled.filter((id) => id !== providerId)
          : (prevDisabled.includes(providerId) ? prevDisabled : [...prevDisabled, providerId]);
        sharedSettingsState = { ...(sharedSettingsState || {}), agentDisabledProviders: nextDisabled };
        for (const list of [sharedAgentState?.localRunners, sharedAgentState?.cloudProviders]) {
          const item = Array.isArray(list) ? list.find((p) => p.id === providerId) : null;
          if (item) item.enabled = enabled;
        }
        renderSharedProviderGrids();
        try {
          const res = await window.lmcpPostJson('/api/settings', { agentDisabledProviders: nextDisabled });
          if (res && res.status) applySharedState(res.status);
          window.showToast(providerId + ' ' + (enabled ? 'enabled' : 'disabled'));
        } catch (err) {
          sharedSettingsState = { ...(sharedSettingsState || {}), agentDisabledProviders: prevDisabled };
          for (const list of [sharedAgentState?.localRunners, sharedAgentState?.cloudProviders]) {
            const item = Array.isArray(list) ? list.find((p) => p.id === providerId) : null;
            if (item) item.enabled = !enabled;
          }
          renderSharedProviderGrids();
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          providerToggleInFlight.delete(providerId);
        }
      }

      async function selectLocalRunnerModel(runnerId, model) {
        const currentMap =
          sharedSettingsState?.agentLocalModels && typeof sharedSettingsState.agentLocalModels === 'object'
            ? { ...sharedSettingsState.agentLocalModels }
            : {};
        currentMap[runnerId] = model;
        try {
          const res = await window.lmcpPostJson('/api/settings', { agentLocalModels: currentMap });
          if (res && res.status) applySharedState(res.status);
          window.showToast(model ? runnerId + ' model set to ' + model : runnerId + ' model reset to Auto');
        } catch (err) {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      }

      function renderSharedProviderGrids() {
        const agent = sharedAgentState;
        const settings = sharedSettingsState || {};
        const statusEl = document.getElementById('agent-status');
        const metaEl = document.getElementById('agent-meta');
        if (statusEl && metaEl && agent) {
          if (agent.available && agent.activeProvider) {
            statusEl.textContent = agent.activeProvider.toUpperCase() + (agent.activeKind === 'cloud' ? ' (CLOUD)' : ' (LOCAL)');
            metaEl.textContent = 'Model: ' + (agent.activeModel || 'default') + ' • Online local: ' + (agent.localRunners || []).filter((r) => r.online && r.enabled).length;
          } else {
            statusEl.textContent = 'STANDBY';
            metaEl.textContent = 'No enabled runner or cloud key detected';
          }
        }
        const summaryEl = document.getElementById('shared-agent-summary');
        if (summaryEl && agent) {
          const onlineCount = (agent.localRunners || []).filter((r) => r.online && r.enabled).length;
          const readyCloudCount = (agent.cloudProviders || []).filter((c) => c.configured && c.enabled).length;
          summaryEl.textContent =
            'Local online: ' + onlineCount + ' • Cloud ready: ' + readyCloudCount +
            (agent.activeProvider ? ' • Default primary: ' + agent.activeProvider + ' (' + (agent.activeModel || 'default') + ')' : '');
        }
        if (!agent) return;
        const savedLocalModels = settings.agentLocalModels || {};
        const secretMap = agent.secrets || {};

        const renderGrid = (items, containerId, isLocal) => {
          const el = document.getElementById(containerId);
          if (!el) return;
          const activeEl = document.activeElement;
          const activeToggleId =
            activeEl && el.contains(activeEl) && activeEl.tagName === 'INPUT' && activeEl.type === 'checkbox'
              ? activeEl.getAttribute('data-toggle-provider')
              : null;
          if (
            activeEl &&
            el.contains(activeEl) &&
            (activeEl.tagName === 'SELECT' || (activeEl.tagName === 'INPUT' && activeEl.type !== 'checkbox'))
          ) {
            return;
          }
          const sig = JSON.stringify({
            items: (items || []).map((p) => {
              const sec = secretMap[p.id];
              return {
                id: p.id,
                enabled: p.enabled,
                online: p.online,
                configured: p.configured,
                authSource: p.authSource,
                models: p.models,
                selectedModel: p.selectedModel,
                error: p.error,
                maskedSecret: p.maskedSecret,
                secretConfigured: Boolean(sec && sec.configured),
                secretMasked: (sec && sec.masked) || '',
              };
            }),
            saved: isLocal
              ? {
                  localModels: savedLocalModels,
                  customLocalUrl: settings.agentCustomLocalUrl || '',
                  customLocalModel: settings.agentCustomLocalModel || '',
                }
              : {
                  google: settings.agentGoogleAiModel || '',
                  openrouter: settings.agentOpenRouterModel || '',
                  openai: settings.agentOpenAiModel || '',
                  anthropic: settings.agentAnthropicModel || '',
                  vertexProject: settings.agentVertexProject || '',
                  vertexLoc: settings.agentVertexLocation || '',
                  vertexModel: settings.agentVertexModel || '',
                  customCloudUrl: settings.agentCustomCloudUrl || '',
                  customCloudModel: settings.agentCustomCloudModel || '',
                },
          });
          if (isLocal) {
            if (sig === lastLocalGridKey && el.children.length > 0) return;
            lastLocalGridKey = sig;
          } else {
            if (sig === lastCloudGridKey && el.children.length > 0) return;
            lastCloudGridKey = sig;
          }

          el.innerHTML = (items || []).map((p) => {
            const ready = isLocal ? p.online : p.configured;
            const dotClass = !p.enabled ? 'dot' : (ready ? 'dot ok' : (isLocal ? 'dot' : 'dot warn'));
            const stateText = !p.enabled ? 'Disabled' : (ready ? (isLocal ? 'Online (' + (p.models?.length || 0) + ' models)' : 'Ready (' + p.authSource + ')') : (p.error || 'Offline'));
            let cardControlsHtml = '';

            if (isLocal) {
              if (p.online && Array.isArray(p.models) && p.models.length > 0) {
                const savedChoice = savedLocalModels[p.id] || '';
                const modelOptions = savedChoice && !p.models.includes(savedChoice) ? [savedChoice, ...p.models] : p.models;
                const selectId = 'field-' + escAttr(p.id) + '-model';
                cardControlsHtml +=
                  '<div class="card-field"><label for="' + selectId + '">Model</label>'
                  + '<select id="' + selectId + '" data-select-model="' + escAttr(p.id) + '" aria-label="Select model for ' + escAttr(p.name) + '">'
                  + '<option value=""' + (!savedChoice ? ' selected' : '') + '>Auto (' + escAttr(p.models[0]) + ')</option>'
                  + modelOptions.map((m) =>
                      '<option value="' + escAttr(m) + '"' + (savedChoice === m ? ' selected' : '') + '>' + escAttr(m) + '</option>'
                    ).join('')
                  + '</select></div>';
              } else if (p.id !== 'custom_local' && p.baseUrl) {
                cardControlsHtml += '<div class="mono meta truncate">' + escAttr(p.baseUrl) + '</div>';
              }
              if (p.id === 'custom_local') {
                cardControlsHtml +=
                  '<div class="card-field"><label for="field-custom-local-url">Base URL</label>'
                  + '<input id="field-custom-local-url" type="text" aria-label="Custom local base URL" data-setting-input="agentCustomLocalUrl" value="' + escAttr(settings.agentCustomLocalUrl || '') + '" placeholder="http://127.0.0.1:8080/v1" /></div>'
                  + '<div class="card-field"><label for="field-custom-local-model">Model</label>'
                  + '<input id="field-custom-local-model" type="text" aria-label="Custom local model" data-setting-input="agentCustomLocalModel" value="' + escAttr(settings.agentCustomLocalModel || '') + '" placeholder="my-local-model" /></div>';
              }
            } else {
              const settingKey = CLOUD_MODEL_SETTING_KEY[p.id];
              const currentModel = (settingKey && settings[settingKey]) || p.selectedModel || '';
              if (p.id === 'custom_cloud') {
                cardControlsHtml +=
                  '<div class="card-field"><label for="field-custom-cloud-url">Base URL</label>'
                  + '<input id="field-custom-cloud-url" type="text" aria-label="Custom cloud base URL" data-setting-input="agentCustomCloudUrl" value="' + escAttr(settings.agentCustomCloudUrl || '') + '" placeholder="https://api.example.com/v1" /></div>';
              }
              if (p.id === 'google_vertex') {
                cardControlsHtml +=
                  '<div class="grid-2col">'
                  + '<div class="card-field"><label for="field-vertex-project">Project ID</label>'
                  + '<input id="field-vertex-project" type="text" aria-label="Vertex Project ID" data-setting-input="agentVertexProject" value="' + escAttr(settings.agentVertexProject || '') + '" placeholder="my-gcp-project" /></div>'
                  + '<div class="card-field"><label for="field-vertex-region">Region</label>'
                  + '<input id="field-vertex-region" type="text" aria-label="Vertex Region" data-setting-input="agentVertexLocation" value="' + escAttr(settings.agentVertexLocation || 'us-central1') + '" placeholder="us-central1" /></div>'
                  + '</div>';
              }
              if (settingKey) {
                const modelInputId = 'field-' + escAttr(p.id) + '-cloud-model';
                cardControlsHtml +=
                  '<div class="card-field"><label for="' + modelInputId + '">Model</label>'
                  + '<input id="' + modelInputId + '" type="text" aria-label="' + escAttr(p.name) + ' model" data-cloud-model="' + escAttr(p.id) + '" data-setting-input="' + escAttr(settingKey) + '" value="' + escAttr(currentModel) + '" placeholder="' + escAttr(CLOUD_MODEL_PLACEHOLDER[p.id] || 'model') + '" /></div>';
              }
              const sec = secretMap[p.id];
              const secretConfigured = Boolean((sec && sec.configured) || p.configured);
              const maskedHint = (sec && sec.masked) || p.maskedSecret || '';
              const secretStatus = secretConfigured ? ('SET' + (maskedHint ? ' ' + maskedHint : '')) : 'NOT SET';
              const secretPlaceholder = CLOUD_SECRET_PLACEHOLDER[p.id] || 'API key';
              const secretInputId = 'field-' + escAttr(p.id) + '-secret';
              cardControlsHtml +=
                '<div class="card-field">'
                + '<label for="' + secretInputId + '" class="label-between">'
                + '<span>API Key</span>'
                + '<span class="mono text-xs ' + (secretConfigured ? 'status-set' : 'text-muted') + '">' + escAttr(secretStatus) + '</span>'
                + '</label>'
                + '<input id="' + secretInputId + '" type="password" autocomplete="off" aria-label="' + escAttr(p.name) + ' API key" data-secret-provider="' + escAttr(p.id) + '" placeholder="' + escAttr(secretPlaceholder) + '" />'
                + '</div>';
            }

            return '<div class="provider-card' + (p.enabled ? '' : ' disabled') + '">'
              + '<div class="provider-head">'
              + '<div class="provider-title"><span class="' + dotClass + '"></span><span>' + escAttr(p.name) + '</span></div>'
              + '<label class="switch" title="Enable/Disable ' + escAttr(p.name) + '">'
              + '<input type="checkbox" role="switch" aria-label="Enable ' + escAttr(p.name) + '" data-toggle-provider="' + escAttr(p.id) + '"' + (p.enabled ? ' checked' : '') + ' />'
              + '<span class="slider"></span></label>'
              + '</div>'
              + '<div class="meta">' + escAttr(stateText) + '</div>'
              + cardControlsHtml
              + '</div>';
          }).join('');

          el.querySelectorAll('input[data-toggle-provider]').forEach((chk) => {
            chk.addEventListener('change', () => {
              const id = chk.getAttribute('data-toggle-provider');
              if (id) void toggleProviderEnabled(id, chk.checked);
            });
          });
          el.querySelectorAll('select[data-select-model]').forEach((sel) => {
            sel.addEventListener('change', () => {
              const id = sel.getAttribute('data-select-model');
              if (id) void selectLocalRunnerModel(id, sel.value);
            });
          });
          el.querySelectorAll('input[data-setting-input]').forEach((inp) => {
            inp.addEventListener('change', async () => {
              const key = inp.getAttribute('data-setting-input');
              if (!key) return;
              try {
                const res = await window.lmcpPostJson('/api/settings', { [key]: inp.value.trim() });
                if (res && res.status) applySharedState(res.status);
                window.showToast('Provider setting saved');
              } catch (err) {
                window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
              }
            });
          });
          el.querySelectorAll('input[data-secret-provider]').forEach((inp) => {
            inp.addEventListener('change', async () => {
              const id = inp.getAttribute('data-secret-provider');
              if (!id) return;
              const val = inp.value.trim();
              try {
                const res = await window.lmcpPostJson('/api/agent/secrets', { [id]: val });
                inp.value = '';
                if (res && res.status) applySharedState(res.status);
                window.showToast(val ? 'Saved API key for ' + id : 'Cleared API key for ' + id);
              } catch (err) {
                window.showToast('Error: ' + err.message, { type: 'error' });
              }
            });
          });
          if (activeToggleId) {
            const restored = el.querySelector('input[data-toggle-provider="' + CSS.escape(activeToggleId) + '"]');
            if (restored && typeof restored.focus === 'function') {
              restored.focus({ preventScroll: true });
            }
          }
        };

        renderGrid(agent.localRunners, 'local-runners-grid', true);
        renderGrid(agent.cloudProviders, 'cloud-providers-grid', false);
      }

      renderSharedProviderGrids();

      if (typeof window.lmcpInitCollapsibleSections === 'function') {
        window.lmcpInitCollapsibleSections(${JSON.stringify(collapsedSections).replace(/</g, '\\u003c')});
      }
    })();
  </script>`;

  const canRunMaintenance = state.canRunMaintenance !== undefined ? Boolean(state.canRunMaintenance) : isSameMachine;

  return renderDashboardShell({
    extraStylesheets: ['/assets/uplot.css'],
    title: 'Shared Settings',
    activeId: 'shared',
    canRunMaintenance,
    navItems,
    topbarActionsHtml,
    bodyHtml,
    scriptHtml: '<script src="/assets/uplot.bundle.js"></script>\n' + scriptHtml,
    paused: isPaused,
  });
}
