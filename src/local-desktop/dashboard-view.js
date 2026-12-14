// @ts-check
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderScreenshotGalleryClientScript,
  renderScreenshotGallerySectionHtml,
  renderServiceClientScript,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import { resolvePageSetupDismissed } from '../shared/settings-store.js';

/**
 * Renders the `Local Desktop` dashboard view (`/desktop`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   readOnly: boolean,
 *   globalReadOnly?: boolean,
 *   allowScreenCapture: boolean,
 *   enableOpenApi?: boolean,
 *   allowClipboardWrite: boolean,
 *   maxImageWidth: number,
 *   imageQuality: number,
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: {
 *     dashboardSetupDismissed?: boolean,
 *     dashboardSetupDismissedPages?: Record<string, boolean>,
 *     dashboardSetupSteps?: Record<string, 'done' | 'pending' | 'skipped'>,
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
 *   urls?: { localMcp?: string, publicMcp?: string | null, publicSse?: string | null, openApiUrl?: string | null },
 *   proxy?: { paused?: boolean },
 *   screenshots?: import('../local-browser/mcp-transform.js').ScreenshotMetadata[],
 *   taskAgent?: import('../shared/settings-store.js').TaskAgentSettings,
 *   agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null,
 * }} state
 * @returns {string}
 */
export function renderDesktopDashboardView(state) {
  const navItems = buildServiceNavItems(state.services, Boolean(state.proxy?.paused));

  const collapsed = state.settings?.dashboardCollapsedSections;
  const setupDismissed = resolvePageSetupDismissed(state.settings, 'desktop');
  const setupSteps = state.settings?.dashboardSetupSteps;
  const deskSvc = state.services.find((s) => s.id === 'desktop');
  const deskEnabled = deskSvc ? deskSvc.enabled !== false : true;
  const isPaused = Boolean(state.proxy?.paused);
  const deskStatusText = isPaused
    ? 'STOPPED'
    : !deskEnabled
      ? 'DISABLED'
      : deskSvc
        ? deskSvc.state.toUpperCase()
        : 'RUNNING';
  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const availableCount = (state.availableTools ?? state.registeredTools ?? []).length;
  const tel = state.telemetry ?? {};

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'desktop',
      subtitle:
        'Configure screen capture and clipboard guardrails, tune image quality, and connect your AI client via <span class="mono">/mcp</span>.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'desktop-security',
          title: '1. Configure Capture & Read-Only Guardrails',
          descriptionHtml:
            'Verify <strong>Allow Screen Capture</strong> and <strong>Read-Only Mode</strong> (blocks clipboard writes) in Security Settings.',
          href: '#sec-desktop-security',
          linkLabel: 'Guardrails',
          linkTooltip: 'Jump to Security Settings.',
          autoDone: false,
        },
        {
          id: 'desktop-profile',
          title: '2. Tune Screenshot Profile & Task Agent',
          descriptionHtml:
            'Adjust <strong>Max Screenshot Width</strong> and <strong>JPEG Quality</strong>, and optionally configure <strong>Task Agent</strong> vision fallback.',
          links: [
            {
              href: '#sec-desktop-security',
              label: 'Capture Settings',
              tooltip: 'Jump to Security & Capture Settings.',
            },
            { href: '#sec-desktop-agent', label: 'Task Agent', tooltip: 'Jump to Desktop Task Agent.' },
          ],
          autoDone: false,
        },
        {
          id: 'desktop-connect',
          title: '3. Connect MCP Client',
          descriptionHtml:
            'Copy the shared <span class="mono">/mcp</span> connector URL from <strong>Connection</strong> on Shared into Claude, Cursor, or Antigravity.',
          href: '/#sec-shared-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Open Connection URLs and snippets on Shared.',
          autoDone: (tel.totalRequests ?? 0) > 0,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-overview"${sectionOpenAttr(collapsed, 'sec-desktop-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric">${effectiveRo ? 'READ-ONLY' : 'READ/WRITE'}</div>
              <div class="meta">Capture: ${state.allowScreenCapture ? 'ON' : 'OFF'} • Tools: ${availableCount}</div>
              <div class="controls">
                <button type="button" class="btn${effectiveRo ? ' warn' : ''}" data-action="toggle-readonly-btn" data-value="${state.readOnly ? 'false' : 'true'}"${state.globalReadOnly ? ' disabled title="Global Read-Only is ON on the Shared Dashboard."' : ' data-tooltip="Toggle Read-Only mode for Local Desktop (blocks clipboard writes)."'}>Read-Only: ${effectiveRo ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric">${escapeHtml(deskStatusText)}</div>
              <div class="controls">
                <button type="button" class="btn${deskEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="desktop" data-enabled="${deskEnabled ? 'false' : 'true'}">${deskEnabled ? 'Disable' : 'Enable'}</button>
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

    ${renderScreenshotGallerySectionHtml({
      serviceId: 'desktop',
      sectionId: 'sec-desktop-screenshots',
      emptyText:
        'No screenshots captured yet. When an AI calls screen_capture, desktop_analyze_screen, or desktop_watch_screen, optimized previews appear here.',
      collapsedMap: collapsed,
      screenshots: state.screenshots ?? [],
    })}

    <div id="sec-desktop-security" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-security"${sectionOpenAttr(collapsed, 'sec-desktop-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    <span class="switch"><input id="set-desk-readonly" type="checkbox" data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''} /><span class="slider"></span></span>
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
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-clip-write">
                    <span class="toggle-title">Allow Clipboard Write</span>
                    <span class="switch"><input id="set-desk-clip-write" type="checkbox" data-autosave-key="allowClipboardWrite" ${state.allowClipboardWrite ? 'checked' : ''}${effectiveRo ? ' disabled title="Blocked while Read-Only Mode is ON."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows clipboard_write and clipboard_transform(writeBack=true) to modify the system clipboard.</div>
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
          ${renderOpenApiToggleHtml({
            serviceId: 'desktop',
            enableOpenApi: Boolean(state.enableOpenApi),
            openApiUrl: state.urls?.openApiUrl ?? null,
            useAutosaveKey: true,
          })}
          ${renderToolTogglesHtml(
            state.registeredTools ?? [],
            state.disabledTools ?? [],
            effectiveRo,
            state.allowScreenCapture
              ? []
              : ['screen_capture', 'screen_displays', 'desktop_analyze_screen', 'desktop_watch_screen']
          )}
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'desktop',
      sectionId: 'sec-desktop-agent',
      enabledLabel: 'Enable Desktop Task Agent Tools',
      enabledDesc:
        'Exposes desktop_analyze_screen, desktop_watch_screen, and clipboard_transform when an LLM provider is ready.',
      showVisionToggle: true,
      taskAgent: state.taskAgent,
      agentProbe: state.agent,
      collapsed,
    })}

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
    disabledTools: state.disabledTools ?? [],
    auditEntries: state.audit ?? [],
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-desktop-telemetry',
      'sec-desktop-screenshots',
      'sec-desktop-security',
      'sec-desktop-agent',
      'sec-desktop-audit',
    ],
  });

  return renderDashboardShell({
    title: 'Local Desktop',
    activeId: 'desktop',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'desktop'),
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml:
      scriptHtml +
      renderTaskAgentClientScript({
        serviceId: 'desktop',
        sectionId: 'sec-desktop-agent',
        taskAgent: state.taskAgent,
        agentProbe: state.agent,
      }) +
      renderScreenshotGalleryClientScript({
        serviceId: 'desktop',
        screenshots: state.screenshots ?? [],
      }),
  });
}
