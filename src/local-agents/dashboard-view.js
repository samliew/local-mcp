// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local Agents` (`/agents`).
 */
import { renderLocalTimestampAttrs } from '../shared/dashboard-datetime.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderSecurityPostureCardHtml,
  renderServiceClientScript,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTelemetrySection,
  renderTelemetrySparklineHtml,
  renderToolTogglesHtml,
  renderToolsetProfileControlHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';

/**
 * Renders the `/agents` dashboard page meeting all `dashboard-parity-*` checks.
 *
 * @param {Record<string, any>} state
 * @returns {string}
 */
export function renderAgentsDashboardView(state) {
  const services = Array.isArray(state.services) ? state.services : [];
  const navItems = buildServiceNavItems(services, Boolean(state.paused));
  const globalReadOnly = Boolean(state.globalReadOnly);
  const serviceReadOnly = Boolean(state.readOnly);
  const effectiveReadOnly = globalReadOnly || serviceReadOnly;
  const runs = Array.isArray(state.runs) ? state.runs : [];
  const profiles = Array.isArray(state.profiles) ? state.profiles : [];
  const adapters = Array.isArray(state.adapters) ? state.adapters : [];
  const tools = Array.isArray(state.tools) ? state.tools : [];
  const disabledTools = Array.isArray(state.disabledTools) ? state.disabledTools : [];
  const collapsed =
    state.collapsedSections && typeof state.collapsedSections === 'object' ? state.collapsedSections : {};
  const secOpen = (/** @type {string} */ id) => sectionOpenAttr(collapsed, id);

  const runsRowsHtml =
    runs.length === 0
      ? renderEmptyTableRowHtml(5, 'No local subagent runs recorded yet.')
      : runs
          .map(
            (r) => `<tr>
              <td class="mono">${escapeHtml(String(r.run_id || ''))}</td>
              <td>${escapeHtml(String(r.profile || ''))}</td>
              <td>${escapeHtml(String(r.adapter || ''))}</td>
              <td><span class="pill ${r.status === 'completed' ? 'ok' : r.status === 'failed' || r.status === 'cancelled' ? 'danger' : 'warn'}">${escapeHtml(String(r.status || ''))}</span></td>
              <td class="mono nowrap"${r.started_at ? ` ${renderLocalTimestampAttrs(r.started_at)}` : ''}>${escapeHtml(String(r.started_at || ''))}</td>
            </tr>`
          )
          .join('\n');

  const bodyHtml = `
    <div class="card section" id="sec-overview">
      <details class="sec-details" data-section-id="sec-overview"${secOpen('sec-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Local Agents Overview</span>
        </summary>
        <div class="sec-body">
          ${renderServiceStatusCardHtml({
            serviceId: 'agents',
            serviceLabel: 'Local Agents',
            statusLabel: state.enabled ? (state.running ? 'Running' : String(state.state || 'stopped')) : 'Disabled',
            enabled: Boolean(state.enabled),
            running: Boolean(state.running),
          })}
          ${renderSecurityPostureCardHtml({
            readOnly: effectiveReadOnly,
            serviceReadOnly,
            globalReadOnly,
            extraHtml: `
              <label class="pill cursor-pointer" data-tooltip="Allow loading opt-in .local-mcp/agent-profiles/*.md inside mounted workspaces (off by default).">
                <span class="switch switch-sm"><input type="checkbox" role="switch" id="agents-allow-mount-profiles" data-autosave-key="allowMountProfiles"${state.allowMountProfiles ? ' checked' : ''}${effectiveReadOnly ? ' disabled' : ''} /><span class="slider"></span></span>
                Opt-in Repo Profiles
              </label>
              ${renderOpenApiToggleHtml({ serviceId: 'agents', enableOpenApi: Boolean(state.enableOpenApi) })}
              ${renderToolsetProfileControlHtml({ serviceId: 'agents', currentProfile: String(state.toolsetProfile || 'full') })}
            `,
          })}
        </div>
      </details>
    </div>

    <div class="card section" id="sec-agents-runs">
      <details class="sec-details" data-section-id="sec-agents-runs"${secOpen('sec-agents-runs')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Recent Subagent Runs</span>
        </summary>
        <div class="sec-body">
          <div class="table-wrap" tabindex="0" role="region" aria-label="Local agent runs">
            <table aria-label="Local agent runs">
              <thead>
                <tr>
                  <th scope="col">Run ID</th>
                  <th scope="col">Profile</th>
                  <th scope="col">Adapter</th>
                  <th scope="col">Status</th>
                  <th scope="col">Started</th>
                </tr>
              </thead>
              <tbody>${runsRowsHtml}</tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div class="card section" id="sec-agents-tools" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-agents-tools"${secOpen('sec-agents-tools')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Tool Access</span>
        </summary>
        <div class="sec-body">
          ${renderToolTogglesHtml(
            tools,
            disabledTools,
            effectiveReadOnly,
            [],
            [
              { key: 'read', label: 'Read' },
              { key: 'write', label: 'Write' },
            ],
            { descriptions: TOOL_LAYMAN_DESCRIPTIONS, globalReadOnly }
          )}
        </div>
      </details>
    </div>

    ${renderSetupSection({
      pageId: 'agents',
      subtitle: 'Configure opt-in local CLI subagent profiles and enable Local Agents.',
      setupDismissed: Boolean(state.setupDismissed),
      steps: [],
    })}
    ${renderTelemetrySection({
      sectionId: 'sec-agents-telemetry',
      collapsedMap: collapsed,
      totalRequests: Number(state.telemetry?.totalRequests ?? 0),
      sampleCount: Number(state.telemetry?.sampleCount ?? 0),
      p50Ms: Number(state.telemetry?.p50Ms ?? 0),
      p95Ms: Number(state.telemetry?.p95Ms ?? 0),
      metrics: [
        { label: 'Profiles', value: String(profiles.length) },
        { label: 'Adapters Ready', value: `${adapters.filter((a) => a.available).length}/${adapters.length}` },
        { label: 'Recent Runs', value: String(runs.length) },
      ],
    })}
    ${renderTelemetrySparklineHtml({
      id: 'agents-latency',
      title: 'Agent Latency',
      unit: ' ms',
      values: Array.isArray(state.telemetry?.recentLatencyMs) ? state.telemetry.recentLatencyMs : [],
    })}
    ${renderAuditSection({
      serviceId: 'agents',
      sectionId: 'sec-agents-audit',
      collapsedMap: collapsed,
      auditEntries: Array.isArray(state.audit) ? state.audit : [],
    })}
    ${renderReopenSetupButton(Boolean(state.setupDismissed))}
    ${renderServiceClientScript({
      serviceId: 'agents',
      serviceLabel: 'Local Agents',
      snippetServerName: 'local-agents',
      settingsEndpoint: '/api/agents/settings',
      localUrl: String(state.mcpUrl || 'http://127.0.0.1:8932/agents/mcp'),
      disabledTools,
      auditEntries: Array.isArray(state.audit) ? state.audit : [],
      refreshSectionIds: [
        'sec-overview',
        'sec-agents-runs',
        'sec-agents-tools',
        'sec-agents-telemetry',
        'sec-agents-audit',
      ],
    })}
  `;

  return renderDashboardShell({
    title: 'Local Agents',
    activeId: 'agents',
    navItems,
    paused: Boolean(state.paused),
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
    version: String(state.version || ''),
    bodyHtml,
  });
}
