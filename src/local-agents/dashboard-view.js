// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local Agents` (`/agents`).
 */
import { renderLocalTimestampAttrs } from '../shared/dashboard-datetime.js';
import { renderSwitchHtml, renderTableWrapHtml } from '../shared/dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderOpenApiToggleHtml,
  renderReadOnlyToggleHtml,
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
  const setupDismissed = Boolean(state.setupDismissed);

  const runsRowsHtml =
    runs.length === 0
      ? renderEmptyTableRowHtml(5, 'No local subagent runs recorded yet.')
      : runs
          .map((r) => {
            const ts = r.started_at ? renderLocalTimestampAttrs(String(r.started_at)) : null;
            return `<tr>
              <td class="mono">${escapeHtml(String(r.run_id || ''))}</td>
              <td>${escapeHtml(String(r.profile || ''))}</td>
              <td>${escapeHtml(String(r.adapter || ''))}</td>
              <td><span class="pill ${r.status === 'completed' ? 'ok' : r.status === 'failed' || r.status === 'cancelled' ? 'err' : 'warn'}">${escapeHtml(String(r.status || ''))}</span></td>
              <td class="mono nowrap"${ts ? ` ${ts.attrs}` : ''}>${escapeHtml(ts ? ts.text : '')}</td>
            </tr>`;
          })
          .join('\n');

  const runsTableHtml = renderTableWrapHtml({
    label: 'Local agent runs',
    tableHtml: `<table aria-label="Local agent runs">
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
            </table>`,
  });

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'agents',
      subtitle: 'Configure opt-in local CLI subagent profiles and enable Local Agents.',
      setupDismissed,
      steps: [
        {
          id: 'agents-enable',
          title: '1. Enable Local Agents',
          descriptionHtml: 'Turn on the Local Agents service so AI clients can delegate tasks to local CLI subagents.',
          autoDone: Boolean(state.enabled),
        },
        {
          id: 'agents-adapters',
          title: '2. Detect CLI Adapters',
          descriptionHtml: 'Ensure at least one local CLI adapter is available for subagent execution.',
          autoDone: adapters.some((a) => Boolean(a.available)),
        },
      ],
    })}

    <div class="card section" id="sec-overview">
      <details class="sec-details" data-section-id="sec-overview"${secOpen('sec-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Local Agents Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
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
            })}
          </div>
        </div>
      </details>
    </div>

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

    <div class="card section" id="sec-agents-runs">
      <details class="sec-details" data-section-id="sec-agents-runs"${secOpen('sec-agents-runs')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Recent Subagent Runs</span>
        </summary>
        <div class="sec-body">
          ${runsTableHtml}
        </div>
      </details>
    </div>

    <div class="card section" id="sec-agents-security">
      <details class="sec-details" data-section-id="sec-agents-security"${secOpen('sec-agents-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security &amp; Tool Settings</span>
        </summary>
        <div class="sec-body">
          <div class="toggle-list">
            ${renderReadOnlyToggleHtml({
              id: 'set-agents-readonly',
              effectiveReadOnly,
              globalReadOnly,
              label: 'Read-Only Mode',
              description:
                'Block mutating agent tools (run/cancel/profile writes) while keeping read-only inspection enabled.',
            })}
            <div class="toggle-field">
              <label class="toggle-row" for="agents-allow-mount-profiles">
                <span class="toggle-title">Opt-in Repo Profiles</span>
                ${renderSwitchHtml({
                  id: 'agents-allow-mount-profiles',
                  checked: Boolean(state.allowMountProfiles),
                  disabled: effectiveReadOnly,
                  attrs: 'data-autosave-key="allowMountProfiles"',
                })}
              </label>
              <div class="field-desc">Allow loading opt-in <code>.local-mcp/agent-profiles/*.md</code> inside mounted workspaces (off by default).</div>
            </div>
            ${renderOpenApiToggleHtml({ serviceId: 'agents', enableOpenApi: Boolean(state.enableOpenApi) })}
          </div>
          ${renderToolsetProfileControlHtml({
            serviceId: 'agents',
            currentProfile: String(state.toolsetProfile || 'full'),
            disabled: effectiveReadOnly,
          })}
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

    ${renderAuditSection({
      serviceId: 'agents',
      sectionId: 'sec-agents-audit',
      collapsedMap: collapsed,
      auditEntries: Array.isArray(state.audit) ? state.audit : [],
    })}
    ${renderServiceClientScript({
      serviceId: 'agents',
      serviceLabel: 'Local Agents',
      snippetServerName: 'local-agents',
      settingsEndpoint: '/api/agents/settings',
      localUrl: String(state.mcpUrl || 'http://127.0.0.1:8932/agents/mcp'),
      disabledTools,
      auditEntries: Array.isArray(state.audit) ? state.audit : [],
      refreshSectionIds: [
        'sec-setup',
        'sec-overview',
        'sec-agents-telemetry',
        'sec-agents-runs',
        'sec-agents-security',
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
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'agents'),
    bodyHtml,
  });
}
