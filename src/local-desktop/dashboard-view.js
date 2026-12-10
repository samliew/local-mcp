// @ts-check
import { escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderConnectionSection,
  renderReopenSetupButton,
  renderServiceClientScript,
  renderSetupSection,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';

/**
 * Renders the `Local Desktop` dashboard view (`/desktop`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   readOnly: boolean,
 *   globalReadOnly?: boolean,
 *   allowScreenCapture: boolean,
 *   allowClipboardWrite: boolean,
 *   maxImageWidth: number,
 *   imageQuality: number,
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: {
 *     dashboardSetupDismissed?: boolean,
 *     dashboardSetupSteps?: Record<string, 'done' | 'pending'>,
 *     dashboardCollapsedSections?: Record<string, boolean>,
 *   },
 *   telemetry?: {
 *     totalRequests?: number,
 *     clipboardReads?: number,
 *     clipboardWrites?: number,
 *     screenshotsCaptured?: number,
 *     sampleCount?: number,
 *     p50Ms?: number,
 *     p95Ms?: number,
 *     topTools?: Array<{ tool: string, count: number }>,
 *   },
 *   urls?: { localMcp?: string, publicMcp?: string | null, publicSse?: string | null },
 *   proxy?: { paused?: boolean },
 * }} state
 * @returns {string}
 */
export function renderDesktopDashboardView(state) {
  /** @type {import('../shared/dashboard-shell.js').DashboardNavItem[]} */
  const navItems = [
    { id: 'shared', label: 'Local MCP (Shared)', href: '/' },
    ...state.services.map((s) => ({
      id: s.id,
      label: s.name,
      href: s.dashboardPath,
      badge: s.state.toUpperCase(),
    })),
  ];

  const collapsed = state.settings?.dashboardCollapsedSections;
  const setupDismissed = Boolean(state.settings?.dashboardSetupDismissed);
  const setupSteps = state.settings?.dashboardSetupSteps;
  const deskSvc = state.services.find((s) => s.id === 'desktop');
  const deskEnabled = deskSvc ? deskSvc.enabled !== false : true;
  const deskStatusText = deskSvc ? deskSvc.state.toUpperCase() : 'RUNNING';
  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const availableCount = (state.availableTools ?? state.registeredTools ?? []).length;
  const tel = state.telemetry ?? {};
  const publicUrl = state.urls?.publicMcp ?? null;
  const publicSseUrl = state.urls?.publicSse ?? null;
  const localUrl = state.urls?.localMcp ?? '/desktop/mcp';

  const bodyHtml = `
    ${renderSetupSection({
      subtitle:
        'Configure screen capture and clipboard guardrails, tune image quality, and connect your MCP client to <span class="mono">/desktop/mcp</span>.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'desktop-security',
          title: '1. Configure Capture & Clipboard Guardrails',
          descriptionHtml:
            'Verify <strong>Screen Capture</strong>, <strong>Clipboard Write</strong>, and <strong>Read-Only Mode</strong> settings.',
          href: '#sec-desktop-settings',
          linkLabel: 'Guardrails',
          linkTooltip: 'Jump to Security & Guardrails.',
          autoDone: Boolean(state.readOnly || !state.allowClipboardWrite),
        },
        {
          id: 'desktop-profile',
          title: '2. Tune Screenshot Profile',
          descriptionHtml:
            'Adjust <strong>Max Screenshot Width</strong> and <strong>JPEG Quality</strong> to balance clarity and token usage.',
          href: '#sec-desktop-settings',
          linkLabel: 'Capture Settings',
          linkTooltip: 'Jump to Screenshot Profile settings.',
        },
        {
          id: 'desktop-connect',
          title: '3. Connect MCP Client',
          descriptionHtml:
            'Copy the <span class="mono">/desktop/mcp</span> connector URL into Claude, Cursor, or Antigravity.',
          href: '#sec-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Jump to Connection URLs and snippets.',
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-overview"${sectionOpenAttr(collapsed, 'sec-desktop-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid" style="margin-bottom:0;">
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric">${effectiveRo ? 'READ-ONLY' : state.allowClipboardWrite ? 'READ/WRITE' : 'PROTECTED'}</div>
              <div class="meta">Capture: ${state.allowScreenCapture ? 'ON' : 'OFF'} • Clipboard Write: ${state.allowClipboardWrite ? 'ON' : 'OFF'} • Tools: ${availableCount}</div>
              <div class="controls">
                <button type="button" class="btn" data-action="toggle-readonly-btn" data-value="${state.readOnly ? 'false' : 'true'}"${state.globalReadOnly ? ' disabled title="Global Read-Only is ON on the Shared Dashboard."' : ' data-tooltip="Toggle Read-Only mode for Local Desktop (blocks clipboard writes)."'}>Read-Only: ${state.readOnly ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric">${escapeHtml(deskStatusText)}</div>
              <div class="meta">Endpoint: <span class="mono">/desktop/mcp</span></div>
              <div class="controls">
                <button type="button" class="btn" data-action="toggle-service" data-service="desktop" data-enabled="${deskEnabled ? 'false' : 'true'}">${deskEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="desktop" data-mode="quick">Quick Restart</button>
                <button type="button" class="btn" data-action="restart-service" data-service="desktop" data-mode="full">Full Restart</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Capture Profile</h2>
              <div class="metric">${state.maxImageWidth}px</div>
              <div class="meta">JPEG Quality: ${state.imageQuality}% • Sharp optimization ON</div>
            </div>
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-desktop-telemetry',
      collapsedMap: collapsed,
      totalRequests: tel.totalRequests ?? 0,
      sampleCount: tel.sampleCount ?? 0,
      p50Ms: tel.p50Ms ?? 0,
      p95Ms: tel.p95Ms ?? 0,
      metrics: [
        { label: 'Clipboard Reads', value: tel.clipboardReads ?? 0 },
        { label: 'Clipboard Writes', value: tel.clipboardWrites ?? 0 },
        { label: 'Screenshots', value: tel.screenshotsCaptured ?? 0 },
      ],
      topTools: tel.topTools,
    })}

    ${renderConnectionSection({
      serviceId: 'desktop',
      serviceLabel: 'Local Desktop',
      sectionId: 'sec-desktop-connector',
      collapsedMap: collapsed,
      publicUrl,
      publicSseUrl,
      localUrl,
      qrPublicTarget: 'desktopPublicMcp',
      qrLocalTarget: 'desktopLocalMcp',
    })}

    <div id="sec-desktop-security" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-security"${sectionOpenAttr(collapsed, 'sec-desktop-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security &amp; Desktop Controls</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    <span class="switch"><input id="set-desk-readonly" type="checkbox" data-autosave-key="readOnly" ${state.readOnly ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Blocks mutating clipboard writes and hides write tools from tools/list.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-screen">
                    <span class="toggle-title">Allow Screen Capture</span>
                    <span class="switch"><input id="set-desk-screen" type="checkbox" data-autosave-key="allowScreenCapture" ${state.allowScreenCapture ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows screen_displays and screen_capture to snapshot displays.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field${state.allowClipboardWrite ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-desk-clip-write">
                    <span class="toggle-title">Allow Clipboard Write${state.allowClipboardWrite ? ' (ON)' : ''}</span>
                    <span class="switch"><input id="set-desk-clip-write" type="checkbox" data-autosave-key="allowClipboardWrite" ${state.allowClipboardWrite ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Permits clipboard_write to replace system clipboard contents (off by default).</div>
                </div>
              </div>
            </div>
          </div>
          <div class="row" style="margin-top:10px;">
            <div class="field">
              <label for="set-desk-width">Max Screenshot Width (px)</label>
              <input id="set-desk-width" type="number" min="320" max="3840" data-autosave-key="maxImageWidth" value="${state.maxImageWidth}" />
              <div class="field-desc">Downscales captured displays via sharp (320–3840). Auto-saves on change.</div>
            </div>
            <div class="field">
              <label for="set-desk-quality">JPEG Quality (20–100)</label>
              <input id="set-desk-quality" type="number" min="20" max="100" data-autosave-key="imageQuality" value="${state.imageQuality}" />
              <div class="field-desc">Compression quality for JPEG captures (20–100). Auto-saves on change.</div>
            </div>
          </div>
          ${renderToolTogglesHtml(state.registeredTools ?? [], state.disabledTools ?? [], effectiveRo)}
        </div>
      </details>
    </div>

    ${renderAuditSection({
      serviceId: 'desktop',
      sectionId: 'sec-desktop-audit',
      collapsedMap: collapsed,
      auditEntries: state.audit ?? [],
    })}
  `;

  const scriptHtml = renderServiceClientScript({
    serviceId: 'desktop',
    serviceLabel: 'Local Desktop',
    snippetServerName: 'local-desktop',
    settingsEndpoint: '/api/desktop/settings',
    publicUrl,
    publicSseUrl,
    localUrl,
    qrPublicTarget: 'desktopPublicMcp',
    qrLocalTarget: 'desktopLocalMcp',
    disabledTools: state.disabledTools ?? [],
    auditEntries: state.audit ?? [],
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-desktop-telemetry',
      'sec-desktop-settings',
      'sec-desktop-audit',
    ],
  });

  return renderDashboardShell({
    title: 'Local Desktop — Local MCP',
    activeId: 'desktop',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed),
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml,
  });
}
