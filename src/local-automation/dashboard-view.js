// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local Automation` (`/automation`).
 *
 * Follows `user:dashboard-and-mcp-app-ui` conventions:
 * - Zero inline `<style>` tags (all styles live in `src/shared/css/common.scss`).
 * - Security Posture first.
 * - Uses shared `renderDashboardShell`, `renderSetupSection`, `renderTelemetrySection`,
 *   `renderOpenApiToggleHtml`, `renderToolTogglesHtml`, `renderExtraToolsCardHtml`,
 *   `renderAuditSection`, `renderServiceClientScript`, `lmcpConfirm`, and `lmcpPostJson`.
 */
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderExtraToolsCardHtml,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderServiceClientScript,
  renderSetupSection,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import {
  DEFAULT_AUTOMATION_SETTINGS,
  mergeAutomationSettings,
  resolvePageSetupDismissed,
} from '../shared/settings-store.js';

const SAMPLE_WORKFLOW_YAML = `id: daily-health-check
name: Daily Health Check
description: Sample read-only multi-service workflow.
enabled: true
exposeAsTool: false
steps:
  - id: list_files
    service: folder
    tool: folder_list
    args:
      path: "."
    readOnlyHint: true
`;

/**
 * @param {Array<Record<string, unknown>>} workflows
 * @returns {string}
 */
function renderWorkflowRowsHtml(workflows) {
  const list = Array.isArray(workflows) ? workflows : [];
  if (list.length === 0) {
    return `<tr><td colspan="6" class="muted">No workflows saved yet. Create a YAML or JSON workflow below.</td></tr>`;
  }
  return list
    .map((wf) => {
      const id = String(wf.id || '');
      const name = String(wf.name || id);
      const enabled = wf.enabled !== false;
      const exposeAsTool = Boolean(wf.exposeAsTool);
      const stepCount = Number(wf.stepCount || 0);
      const writeSteps = Number(wf.writeStepCount || 0);
      const schedule = /** @type {Record<string, unknown> | null} */ (wf.schedule || null);
      const schedPill = schedule
        ? `<span class="pill ${schedule.enabled ? 'ok' : ''}">${escapeHtml(String(schedule.cron || ''))}</span>`
        : '<span class="muted">Manual</span>';

      return `<tr>
        <td>
          <div><strong>${escapeHtml(name)}</strong> <span class="mono muted">(${escapeHtml(id)})</span></div>
          ${wf.description ? `<div class="field-desc">${escapeHtml(String(wf.description))}</div>` : ''}
        </td>
        <td class="mono nowrap">${stepCount} step${stepCount === 1 ? '' : 's'}</td>
        <td class="nowrap">
          <span class="pill ${writeSteps > 0 ? 'warn' : 'info'}">${writeSteps > 0 ? `${writeSteps} write` : 'Read-Only'}</span>
          ${exposeAsTool ? `<span class="pill info">macro_${escapeHtml(id)}</span>` : ''}
        </td>
        <td class="nowrap">${schedPill}</td>
        <td class="nowrap"><span class="pill ${enabled ? 'ok' : ''}">${enabled ? 'Enabled' : 'Disabled'}</span></td>
        <td class="text-right nowrap">
          <div class="controls">
            <button type="button" class="btn" data-action="wf-dry-run" data-wf-id="${escapeHtml(id)}">Dry Run</button>
            <button type="button" class="btn primary" data-action="wf-run" data-wf-id="${escapeHtml(id)}">Run</button>
            <button type="button" class="btn" data-action="wf-edit" data-wf-id="${escapeHtml(id)}">Edit</button>
            <button type="button" class="btn danger" data-action="wf-delete" data-wf-id="${escapeHtml(id)}" data-wf-name="${escapeHtml(name)}">Delete</button>
          </div>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * @param {Array<Record<string, unknown>>} schedules
 * @returns {string}
 */
function renderScheduleRowsHtml(schedules) {
  const list = Array.isArray(schedules) ? schedules : [];
  if (list.length === 0) {
    return `<tr><td colspan="6" class="muted">No scheduled workflows configured. Add a <code>schedule</code> block to any workflow.</td></tr>`;
  }
  return list
    .map((s) => {
      const id = String(s.workflowId || '');
      const name = String(s.workflowName || id);
      const active = Boolean(s.active);
      const allowWrite = Boolean(s.allowUnattendedWrite);
      return `<tr>
        <td><strong>${escapeHtml(name)}</strong> <span class="mono muted">(${escapeHtml(id)})</span></td>
        <td class="mono nowrap">${escapeHtml(String(s.cron || ''))}</td>
        <td class="mono nowrap">${escapeHtml(String(s.timezone || 'UTC'))}</td>
        <td class="nowrap">
          <span class="pill ${active ? 'ok' : ''}">${active ? 'Active' : 'Paused'}</span>
          ${allowWrite ? '<span class="pill warn">Unattended Write</span>' : '<span class="pill info">Read-Only Guard</span>'}
        </td>
        <td class="mono nowrap">${s.nextRun ? escapeHtml(String(s.nextRun).slice(0, 19).replace('T', ' ')) : '—'}</td>
        <td class="text-right nowrap">
          <button type="button" class="btn" data-action="sched-toggle" data-wf-id="${escapeHtml(id)}" data-enabled="${s.enabled ? 'false' : 'true'}">${s.enabled ? 'Pause' : 'Enable'}</button>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * @param {Array<Record<string, unknown>>} activeRuns
 * @param {Array<Record<string, unknown>>} recentRuns
 * @returns {string}
 */
function renderRunsRowsHtml(activeRuns, recentRuns) {
  const active = Array.isArray(activeRuns) ? activeRuns : [];
  const recent = Array.isArray(recentRuns) ? recentRuns : [];
  if (active.length === 0 && recent.length === 0) {
    return `<tr><td colspan="6" class="muted">No workflow runs recorded yet.</td></tr>`;
  }
  const activeHtml = active.map((r) => {
    const runId = String(r.runId || '');
    return `<tr>
      <td class="mono">${escapeHtml(runId.slice(0, 8))}</td>
      <td><strong>${escapeHtml(String(r.workflowName || r.workflowId || ''))}</strong></td>
      <td><span class="pill info">${escapeHtml(String(r.trigger || 'manual'))}</span></td>
      <td><span class="pill warn">Running</span></td>
      <td class="mono nowrap">${escapeHtml(
        String(r.startedAt || '')
          .slice(0, 19)
          .replace('T', ' ')
      )}</td>
      <td class="text-right nowrap">
        <button type="button" class="btn danger" data-action="run-cancel" data-run-id="${escapeHtml(runId)}">Cancel</button>
      </td>
    </tr>`;
  });
  const recentHtml = recent.map((r) => {
    const status = String(r.status || 'completed');
    const pillClass = status === 'completed' ? 'ok' : status === 'failed' ? 'err' : 'warn';
    return `<tr>
      <td class="mono">${escapeHtml(String(r.runId || '').slice(0, 8))}</td>
      <td><strong>${escapeHtml(String(r.workflowName || r.workflowId || ''))}</strong></td>
      <td><span class="pill">${escapeHtml(String(r.trigger || 'manual'))}</span></td>
      <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
      <td class="mono nowrap">${escapeHtml(
        String(r.startedAt || '')
          .slice(0, 19)
          .replace('T', ' ')
      )}</td>
      <td class="mono text-right nowrap">${Number(r.durationMs || 0)} ms</td>
    </tr>`;
  });
  return [...activeHtml, ...recentHtml].join('\n');
}

/**
 * Renders the full `/automation` operator dashboard HTML page.
 *
 * @param {Record<string, any>} data
 * @returns {string}
 */
export function renderAutomationDashboardView(data) {
  const settings = /** @type {Record<string, any>} */ (data.settings ?? {});
  const autoCfg = mergeAutomationSettings(settings.services?.automation, DEFAULT_AUTOMATION_SETTINGS);
  const globalReadOnly = Boolean(settings.readOnlyMode);
  const serviceReadOnly = Boolean(autoCfg.readOnly);
  const effectiveReadOnly = globalReadOnly || serviceReadOnly;
  const isPaused = Boolean(data.paused);
  const status = /** @type {Record<string, any>} */ (data.status ?? {});
  const svcEnabled = Boolean(autoCfg.enabled);
  const svcState = String(status.state ?? (svcEnabled ? 'running' : 'stopped'));
  const svcStatusText = isPaused ? 'PAUSED' : svcState.toUpperCase();
  const collapsed = /** @type {Record<string, boolean>} */ (settings.dashboardCollapsedSections ?? {});
  const setupDismissed = resolvePageSetupDismissed(settings, 'automation');
  const setupStepStates = /** @type {Record<string, 'pending' | 'done' | 'skipped'>} */ (
    settings.dashboardSetupSteps ?? {}
  );

  const workflows = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(data.workflows) ? data.workflows : []);
  const schedules = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(data.schedules) ? data.schedules : []);
  const activeRuns = /** @type {Array<Record<string, unknown>>} */ (
    Array.isArray(data.activeRuns) ? data.activeRuns : []
  );
  const recentRuns = /** @type {Array<Record<string, unknown>>} */ (
    Array.isArray(data.recentRuns) ? data.recentRuns : []
  );
  const tools = /** @type {Array<{ name: string, category?: string, readOnlyAllowed?: boolean, active?: boolean }>} */ (
    Array.isArray(data.tools) ? data.tools : []
  );
  const disabledTools = Array.isArray(data.disabledTools)
    ? data.disabledTools
    : Array.isArray(autoCfg.disabledTools)
      ? autoCfg.disabledTools
      : [];
  const availableCount = tools.filter((t) => t.active !== false).length;
  const auditEntries = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(data.audit) ? data.audit : []);
  const enableOpenApi = Boolean(autoCfg.enableOpenApi);
  const openApiUrl = String(data.openApiUrl ?? '');
  const tel = /** @type {Record<string, any>} */ (status.telemetry || {});
  const pageMetaJson = JSON.stringify({ workflows }).replace(/</g, '\\u003c');

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'automation');

  const bodyHtml = `
    <script id="automation-page-meta" type="application/json">${pageMetaJson}</script>

    ${renderSetupSection({
      pageId: 'automation',
      setupDismissed,
      setupSteps: setupStepStates,
      subtitle:
        'Chain tools across Browser, Folder, Terminal, Desktop, Download, Connector, and DB into repeatable DAG workflows, macros, and cron jobs.',
      steps: [
        {
          id: 'automation-enable',
          title: '1. Enable Local Automation',
          descriptionHtml:
            'Turn on the Local Automation service in Overview below when you are ready to run workflows.',
          autoDone: svcEnabled,
        },
        {
          id: 'automation-add-wf',
          title: '2. Save a workflow',
          descriptionHtml: 'Define a YAML or JSON DAG workflow with template interpolation and optional cron schedule.',
          links: [{ href: '#sec-automation-workflows', label: 'Workflows' }],
          autoDone: workflows.length > 0,
        },
        {
          id: 'automation-dry-run',
          title: '3. Dry-run and verify',
          descriptionHtml:
            'Use Dry Run to preview execution layers, required scopes, and write steps before executing.',
          autoDone: recentRuns.length > 0,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-automation-overview"${sectionOpenAttr(collapsed, 'sec-automation-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric">${effectiveReadOnly ? 'READ-ONLY' : 'APPROVAL-GATED'}</div>
              <div class="meta">Fail-Closed Cron Writes • Tools: ${availableCount} • Static Scope Preflight</div>
              <div class="controls">
                <button type="button" class="btn${effectiveReadOnly ? ' warn' : ''}" data-action="toggle-readonly-btn" data-value="${serviceReadOnly ? 'false' : 'true'}"${globalReadOnly ? ' disabled title="Global Read-Only is ON on the Shared Dashboard."' : ' data-tooltip="Toggle Read-Only mode for Local Automation (blocks write steps and unattended cron writes)."'}>Read-Only: ${effectiveReadOnly ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric">${escapeHtml(svcStatusText)}</div>
              <div class="controls">
                <button type="button" class="btn${svcEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="automation" data-enabled="${svcEnabled ? 'false' : 'true'}">${svcEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="automation" data-mode="quick" data-tooltip="Reload Local Automation workflows and cron schedules.">Quick Restart</button>
                <button type="button" class="btn" data-action="self-repair-service" data-service="automation" data-tooltip="Run diagnostics and auto-repair for Local Automation.">Self-Repair</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Workflows &amp; Schedules</h2>
              <div class="metric">${workflows.length} / ${schedules.filter((s) => s.active).length} active</div>
              <div class="meta">Active Runs: ${activeRuns.length} • Recent Runs: ${recentRuns.length}</div>
              <div class="controls">
                <a class="btn" href="#sec-automation-workflows">Manage Workflows</a>
              </div>
            </div>
            ${renderExtraToolsCardHtml(data.extraTools)}
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-automation-telemetry',
      collapsedMap: collapsed,
      totalRequests: Number(tel.totalRequests ?? 0),
      sampleCount: Number(tel.sampleCount ?? 0),
      p50Ms: Number(tel.p50Ms ?? 0),
      p95Ms: Number(tel.p95Ms ?? 0),
      metrics: [
        { label: 'Workflow Runs', value: Number(tel.workflowRuns ?? 0) },
        { label: 'Active Schedules', value: schedules.filter((s) => s.enabled).length },
      ],
      topTools: Array.isArray(tel.topTools) ? tel.topTools : [],
    })}

    <div id="sec-automation-workflows" class="card section">
      <details class="sec-details" data-section-id="sec-automation-workflows"${sectionOpenAttr(collapsed, 'sec-automation-workflows')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Workflows &amp; Macro Tools (${workflows.length})</span>
        </summary>
        <div class="sec-body">
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Workflow</th>
                  <th>Steps</th>
                  <th>Safety / Macro</th>
                  <th>Schedule</th>
                  <th>Status</th>
                  <th class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${renderWorkflowRowsHtml(workflows)}
              </tbody>
            </table>
          </div>

          <h3 class="mt-16">Create or Edit Workflow (YAML / JSON)</h3>
          <div class="field">
            <label for="wf-editor-format">Format</label>
            <select id="wf-editor-format">
              <option value="yaml" selected>YAML</option>
              <option value="json">JSON</option>
            </select>
          </div>
          <div class="field">
            <label for="wf-editor-source">Workflow Definition</label>
            <textarea id="wf-editor-source" class="mono" rows="12">${escapeHtml(SAMPLE_WORKFLOW_YAML)}</textarea>
          </div>
          <div class="controls">
            <button type="button" class="btn primary" data-action="wf-save">Save Workflow</button>
          </div>
          <pre id="wf-output-preview" class="code-block mono mt-10">Dry-run and execution results will appear here.</pre>
        </div>
      </details>
    </div>

    <div id="sec-automation-schedules" class="card section">
      <details class="sec-details" data-section-id="sec-automation-schedules"${sectionOpenAttr(collapsed, 'sec-automation-schedules')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Cron Schedules (${schedules.length})</span>
        </summary>
        <div class="sec-body">
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Workflow</th>
                  <th>Cron</th>
                  <th>Timezone</th>
                  <th>State</th>
                  <th>Next Run (UTC)</th>
                  <th class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${renderScheduleRowsHtml(schedules)}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-automation-runs" class="card section">
      <details class="sec-details" data-section-id="sec-automation-runs"${sectionOpenAttr(collapsed, 'sec-automation-runs')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Active &amp; Recent Runs (${activeRuns.length} active / ${recentRuns.length} recent)</span>
        </summary>
        <div class="sec-body">
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run ID</th>
                  <th>Workflow</th>
                  <th>Trigger</th>
                  <th>Status</th>
                  <th>Started (UTC)</th>
                  <th class="text-right">Duration / Action</th>
                </tr>
              </thead>
              <tbody>
                ${renderRunsRowsHtml(activeRuns, recentRuns)}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-automation-security" class="card section">
      <details class="sec-details" data-section-id="sec-automation-security"${sectionOpenAttr(collapsed, 'sec-automation-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security &amp; OpenAPI Settings</span>
        </summary>
        <div class="sec-body">
          <div class="toggle-list">
            <div class="toggle-field">
              <label class="toggle-row" for="set-automation-readonly">
                <span class="toggle-title">Service Read-Only Mode ${globalReadOnly ? '(Global ON)' : ''}</span>
                <span class="switch"><input id="set-automation-readonly" type="checkbox" data-autosave-key="readOnly" ${effectiveReadOnly ? 'checked' : ''}${globalReadOnly ? ' disabled title="Locked ON by Global Read-Only on the Shared Dashboard."' : ''} /><span class="slider"></span></span>
              </label>
              <div class="field-desc">Blocks all workflow write steps and unattended cron writes while keeping read-only DAGs and dry-runs available.</div>
            </div>
            ${renderOpenApiToggleHtml({ serviceId: 'automation', enableOpenApi, openApiUrl })}
          </div>
        </div>
      </details>
    </div>

    <div id="sec-automation-tools" class="card section">
      <details class="sec-details" data-section-id="sec-automation-tools"${sectionOpenAttr(collapsed, 'sec-automation-tools')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Per-Tool Access</span>
        </summary>
        <div class="sec-body">
          ${renderToolTogglesHtml(tools, disabledTools, effectiveReadOnly)}
        </div>
      </details>
    </div>

    ${renderAuditSection({
      serviceId: 'automation',
      sectionId: 'sec-automation-audit',
      collapsedMap: collapsed,
      auditEntries,
      clearBtnId: 'btn-clear-automation-audit',
    })}
  `;

  const scriptHtml = renderServiceClientScript({
    serviceId: 'automation',
    serviceLabel: 'Local Automation',
    snippetServerName: 'local-automation',
    settingsEndpoint: '/api/automation/settings',
    disabledTools,
    auditEntries,
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-automation-telemetry',
      'sec-automation-workflows',
      'sec-automation-schedules',
      'sec-automation-runs',
      'sec-automation-security',
      'sec-automation-tools',
      'sec-automation-audit',
    ],
    helperJs: `
      function readAutoMeta() {
        const el = document.getElementById('automation-page-meta');
        if (!el || !el.textContent) return { workflows: [] };
        try { return JSON.parse(el.textContent); } catch { return { workflows: [] }; }
      }
      function showWfOutput(obj) {
        const pre = document.getElementById('wf-output-preview');
        if (pre) pre.textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
      }
      if (typeof window.lmcpInitCollapsibleSections === 'function') {
        window.lmcpInitCollapsibleSections(${JSON.stringify(collapsed).replace(/</g, '\\u003c')});
      }
    `,
    extraActionsJs: `
      if (action === 'wf-save') {
        const textarea = document.getElementById('wf-editor-source');
        const formatSel = document.getElementById('wf-editor-format');
        const source = textarea && 'value' in textarea ? String(textarea.value) : '';
        const format = formatSel && 'value' in formatSel ? String(formatSel.value) : 'yaml';
        if (!source.trim()) {
          window.showToast('Enter a YAML or JSON workflow definition first.', { type: 'error' });
          return;
        }
        if (source.includes('allowUnattendedWrite: true') || source.includes('"allowUnattendedWrite": true')) {
          const ok = await window.lmcpConfirm({
            title: 'Enable Unattended Cron Writes',
            message: 'This workflow sets allowUnattendedWrite=true, allowing scheduled runs to execute write steps without an interactive approval prompt.',
            confirmLabel: 'Save Anyway',
            danger: true,
          });
          if (!ok) return;
        }
        try {
          const res = await window.lmcpPostJson('/api/automation/workflows', { source, format });
          showWfOutput(res);
          window.showToast('Workflow saved.', { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Save failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
        return;
      }
      if (action === 'wf-edit') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        const meta = readAutoMeta();
        const wf = (meta.workflows || []).find((w) => w.id === wfId);
        const textarea = document.getElementById('wf-editor-source');
        if (wf && textarea && 'value' in textarea) {
          textarea.value = wf.sourceYaml || JSON.stringify(wf.definition || wf, null, 2);
          textarea.focus();
        }
        return;
      }
      if (action === 'wf-dry-run') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        try {
          const res = await window.lmcpPostJson('/api/automation/workflows/dry-run', { id: wfId });
          showWfOutput(res);
          window.showToast('Dry run complete.', { type: 'success' });
        } catch (err) {
          window.showToast('Dry run failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
        return;
      }
      if (action === 'wf-run') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        try {
          const res = await window.lmcpPostJson('/api/automation/workflows/run', { id: wfId });
          showWfOutput(res);
          window.showToast('Workflow run finished: ' + (res && res.run ? res.run.status : 'ok'), { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Run failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
        return;
      }
      if (action === 'wf-delete') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        const wfName = btn.getAttribute('data-wf-name') || wfId;
        const ok = await window.lmcpConfirm({
          title: 'Delete Workflow',
          message: 'Permanently delete workflow "' + wfName + '" (' + wfId + ') and its schedule?',
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!ok) return;
        try {
          await window.lmcpPostJson('/api/automation/workflows/delete', { id: wfId });
          window.showToast('Deleted workflow ' + wfId, { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Delete failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
        return;
      }
      if (action === 'sched-toggle') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        const enabled = btn.getAttribute('data-enabled') === 'true';
        try {
          await window.lmcpPostJson('/api/automation/schedules/toggle', { id: wfId, enabled });
          window.showToast((enabled ? 'Enabled' : 'Paused') + ' schedule for ' + wfId, { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Schedule toggle failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
        return;
      }
      if (action === 'run-cancel') {
        const runId = btn.getAttribute('data-run-id') || '';
        try {
          await window.lmcpPostJson('/api/automation/runs/cancel', { runId });
          window.showToast('Cancel signal sent.', { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Cancel failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
        return;
      }
    `,
  });

  return renderDashboardShell({
    title: 'Local Automation',
    activeId: 'automation',
    navItems: buildServiceNavItems(/** @type {any[]} */ (data.services ?? []), isPaused),
    topbarActionsHtml,
    bodyHtml,
    scriptHtml,
    paused: isPaused,
  });
}
