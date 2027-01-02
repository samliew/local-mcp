// @ts-check
import { getVersionedAssetUrl } from '../shared/static-assets.js';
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
import { renderLocalTimestampAttrs } from '../shared/dashboard-datetime.js';
import { ICONS, renderSwitchHtml } from '../shared/dashboard-icons.js';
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
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
  renderTelemetrySparklineHtml,
} from '../shared/service-dashboard-helpers.js';
import {
  DEFAULT_AUTOMATION_SETTINGS,
  mergeAutomationSettings,
  resolvePageSetupDismissed,
} from '../shared/settings-store.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';
import { serializeWorkflowDocument } from './schema.js';
import { renderAutomationWizardClientJs, renderAutomationWizardModalHtml } from './wizard-view.js';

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
 * Converts 2+ recent successful audit log tool calls into a pre-filled draft
 * workflow document with placeholder inputs and sequential `dependsOn` steps.
 *
 * @param {Array<{ service?: string, toolName?: string, argsSummary?: string }>} calls
 * @param {{ id?: string, name?: string, format?: 'yaml' | 'json' }} [opts]
 * @returns {{ workflow: import('./schema.js').WorkflowDefinition, source: string }}
 */
export function buildDraftMacroFromAuditCalls(calls, opts = {}) {
  const validCalls = (Array.isArray(calls) ? calls : []).filter(
    (c) =>
      c &&
      typeof c.toolName === 'string' &&
      c.toolName.trim().length > 0 &&
      !c.toolName.startsWith('automation_') &&
      !c.toolName.startsWith('macro_')
  );
  if (validCalls.length < 2) {
    throw new Error('Select at least 2 recent successful tool calls to build a macro workflow.');
  }
  const id = String(opts.id || 'audit-macro-' + Date.now().toString(36))
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .slice(0, 48);
  const name = String(opts.name || 'Saved Audit Macro').trim() || 'Saved Audit Macro';
  const format = opts.format === 'json' ? 'json' : 'yaml';
  /** @type {ReadonlyArray<import('./schema.js').WorkflowStep['service']>} */
  const allowedServices = ['browser', 'folder', 'terminal', 'desktop', 'download', 'connector', 'db'];
  /** @type {Array<import('./schema.js').WorkflowStep>} */
  const steps = validCalls.slice(0, 20).map((c, idx) => {
    const stepId = `step_${idx + 1}`;
    const rawSvc = String(c.service || 'folder').trim();
    /** @type {import('./schema.js').WorkflowStep['service']} */
    const service = allowedServices.includes(/** @type {any} */ (rawSvc))
      ? /** @type {import('./schema.js').WorkflowStep['service']} */ (rawSvc)
      : 'folder';
    const tool = String(c.toolName || '').trim();
    return {
      id: stepId,
      service,
      tool,
      args: /** @type {Record<string, unknown>} */ (idx === 0 ? { target: '{{ inputs.target }}' } : {}),
      dependsOn: idx > 0 ? [`step_${idx}`] : [],
      onError: 'fail',
      retries: 0,
      timeoutMs: 30_000,
    };
  });
  /** @type {import('./schema.js').WorkflowDefinition} */
  const workflow = {
    id,
    name,
    description: `Generated from ${steps.length} recent audit tool calls. Review args and inputs before saving.`,
    enabled: true,
    exposeAsTool: true,
    inputs: {
      target: {
        type: 'string',
        description: 'Primary input value for this macro',
        required: false,
        default: '',
      },
    },
    steps,
  };
  return {
    workflow,
    source: serializeWorkflowDocument(workflow, format),
  };
}

/**
 * @param {Array<Record<string, unknown>>} recentToolCalls
 * @returns {string}
 */
function renderAuditMacroRowsHtml(recentToolCalls) {
  const list = Array.isArray(recentToolCalls) ? recentToolCalls : [];
  if (list.length === 0) {
    return renderEmptyTableRowHtml(
      4,
      'No recent successful tool calls recorded yet. Run tools across services, then select 2+ calls here to generate a macro.'
    );
  }
  return list
    .map((c, idx) => {
      const callId = String(c.id || `call-${idx}`);
      const svc = String(c.service || 'browser');
      const tool = String(c.toolName || '');
      const summary = String(c.argsSummary || '').slice(0, 100);
      return `<tr>
        <td><label class="chip-check"><input type="checkbox" class="audit-macro-check" value="${escapeHtml(callId)}" aria-label="Select ${escapeHtml(tool)}" /></label></td>
        <td><span class="pill">${escapeHtml(svc)}</span></td>
        <td class="mono">${escapeHtml(tool)}</td>
        <td class="mono muted">${escapeHtml(summary || '—')}</td>
      </tr>`;
    })
    .join('\n');
}

/**
 * @param {Array<Record<string, unknown>>} workflows
 * @returns {string}
 */
function renderWorkflowRowsHtml(workflows) {
  const list = Array.isArray(workflows) ? workflows : [];
  if (list.length === 0) {
    return renderEmptyTableRowHtml(
      6,
      'No workflows saved yet. Click "+ New / Edit Workflow" to create a YAML or JSON workflow.'
    );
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
      const webhook = /** @type {Record<string, unknown> | null} */ (wf.webhook || null);
      const hasWebhookSecret = Boolean(wf.webhookSecretConfigured);
      const scheduleHuman = typeof wf.scheduleHuman === 'string' && wf.scheduleHuman ? wf.scheduleHuman : '';
      const schedPill = schedule
        ? `<span class="pill ${schedule.enabled ? 'ok' : ''}"${scheduleHuman ? ` data-tooltip="${escapeHtml(scheduleHuman)}"` : ''}>${escapeHtml(String(schedule.cron || ''))}</span>${scheduleHuman ? `<div class="muted text-xs-mt2">${escapeHtml(scheduleHuman)}</div>` : ''}`
        : '<span class="muted">Manual</span>';
      const webhookPath = `/automation/hook/${encodeURIComponent(id)}`;
      const webhookPill = webhook?.enabled
        ? ` <button type="button" class="pill ${hasWebhookSecret ? 'ok' : 'warn'}" data-action="wf-webhook-copy-url" data-url="${escapeHtml(webhookPath)}" data-tooltip="Click to copy inbound webhook path: POST ${escapeHtml(webhookPath)}">Webhook${hasWebhookSecret ? ' • HMAC' : ' • No Secret'}</button>`
        : '';

      return `<tr>
        <td class="col-name">
          <div><strong>${escapeHtml(name)}</strong> <span class="mono muted">(${escapeHtml(id)})</span></div>
          ${wf.description ? `<div class="field-desc">${escapeHtml(String(wf.description))}</div>` : ''}
        </td>
        <td class="mono nowrap">${stepCount} step${stepCount === 1 ? '' : 's'}</td>
        <td class="col-badges">
          <div class="chip-wrap">
            <span class="pill ${writeSteps > 0 ? 'warn' : 'info'}" data-tooltip="${writeSteps > 0 ? `Contains ${writeSteps} write step${writeSteps === 1 ? '' : 's'} that may modify files or external state.` : 'All steps are read-only with no side effects.'}">${writeSteps > 0 ? `${writeSteps} write` : 'Read-Only'}</span>
            ${exposeAsTool ? `<span class="pill info" data-tooltip="Exposed as MCP tool macro_${escapeHtml(id)} for AI clients.">macro_${escapeHtml(id)}</span>` : ''}
            <span class="pill ${wf.allowRemoteMcp ? 'ok' : ''}" data-tooltip="${wf.allowRemoteMcp ? 'Accessible to remote AI clients via tunnel or LAN.' : 'Restricted to local loopback AI clients only.'}">${wf.allowRemoteMcp ? 'Remote AI' : 'Local-only'}</span>
          </div>
        </td>
        <td class="nowrap">${schedPill}${webhookPill}</td>
        <td class="nowrap"><span class="pill ${enabled ? 'ok' : ''}">${enabled ? 'Enabled' : 'Disabled'}</span></td>
        <td class="text-right nowrap">
          <div class="row-actions">
            <button type="button" class="btn btn-icon" data-action="wf-dry-run" data-wf-id="${escapeHtml(id)}" aria-label="Dry Run ${escapeHtml(name)}" data-tooltip="Dry Run — preview execution layers and write steps">${ICONS.zap}</button>
            <button type="button" class="btn btn-icon primary" data-action="wf-run" data-wf-id="${escapeHtml(id)}" aria-label="Run ${escapeHtml(name)}" data-tooltip="Run workflow">${ICONS.play}</button>
            <button type="button" class="btn btn-icon" data-action="wf-edit" data-wf-id="${escapeHtml(id)}" aria-label="Edit ${escapeHtml(name)}" data-tooltip="Edit workflow">${ICONS.pencil}</button>
            <button type="button" class="btn btn-icon" data-action="wf-webhook-rotate" data-wf-id="${escapeHtml(id)}" data-wf-name="${escapeHtml(name)}" aria-label="Rotate Webhook Secret for ${escapeHtml(name)}" data-tooltip="Generate or rotate HMAC-SHA256 webhook secret (${hasWebhookSecret ? 'configured' : 'not set'})">${ICONS.key || ICONS.shield || ICONS.zap}</button>
            ${hasWebhookSecret ? `<button type="button" class="btn btn-icon btn-danger-hover" data-action="wf-webhook-revoke" data-wf-id="${escapeHtml(id)}" data-wf-name="${escapeHtml(name)}" aria-label="Revoke Webhook Secret for ${escapeHtml(name)}" data-tooltip="Revoke stored HMAC-SHA256 webhook secret">${ICONS.lock || ICONS.trash}</button>` : ''}
            <button type="button" class="btn btn-icon btn-danger-hover" data-action="wf-delete" data-wf-id="${escapeHtml(id)}" data-wf-name="${escapeHtml(name)}" aria-label="Delete ${escapeHtml(name)}" data-tooltip="Delete workflow">${ICONS.trash}</button>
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
    return renderEmptyTableRowHtml(6, 'No scheduled workflows configured. Add a schedule block to any workflow.');
  }
  return list
    .map((s) => {
      const id = String(s.workflowId || '');
      const name = String(s.workflowName || id);
      const active = s.active !== undefined ? Boolean(s.active) : Boolean(s.enabled && s.workflowEnabled !== false);
      const allowWrite = Boolean(s.allowUnattendedWrite);
      const nextRunRaw = s.nextRunAt ?? s.nextRun;
      const nextRunTs = renderLocalTimestampAttrs(nextRunRaw ? String(nextRunRaw) : '', {
        mode: 'datetime',
        emptyText: '—',
      });
      return `<tr>
        <td class="col-name"><strong>${escapeHtml(name)}</strong> <span class="mono muted">(${escapeHtml(id)})</span></td>
        <td class="mono nowrap">${escapeHtml(String(s.cron || ''))}</td>
        <td class="mono nowrap">${escapeHtml(String(s.timezone || 'UTC'))}</td>
        <td class="col-badges">
          <div class="chip-wrap">
            <span class="pill ${active ? 'ok' : ''}" data-tooltip="${active ? 'Schedule is active and will run on its cron cadence.' : 'Schedule is paused or the workflow is disabled.'}">${active ? 'Active' : 'Paused'}</span>
            ${allowWrite ? '<span class="pill warn" data-tooltip="Scheduled runs may execute write steps without interactive approval.">Unattended Write</span>' : '<span class="pill info" data-tooltip="Write steps are blocked during unattended scheduled runs.">Read-Only Guard</span>'}
          </div>
        </td>
        <td class="mono nowrap" ${nextRunTs.attrs}>${nextRunTs.text}</td>
        <td class="text-right nowrap">
          <button type="button" class="btn btn-sm" data-action="sched-toggle" data-wf-id="${escapeHtml(id)}" data-enabled="${s.enabled ? 'false' : 'true'}" aria-pressed="${s.enabled ? 'true' : 'false'}">${s.enabled ? 'Pause' : 'Enable'}</button>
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
    return renderEmptyTableRowHtml(6, 'No workflow runs recorded yet.');
  }
  const activeHtml = active.map((r) => {
    const runId = String(r.runId || '');
    const startedTs = renderLocalTimestampAttrs(r.startedAt ? String(r.startedAt) : '', {
      mode: 'datetime',
      emptyText: '—',
    });
    return `<tr>
      <td class="mono col-id">${escapeHtml(runId.slice(0, 8))}</td>
      <td class="col-name"><strong>${escapeHtml(String(r.workflowName || r.workflowId || ''))}</strong></td>
      <td><span class="pill info">${escapeHtml(String(r.trigger || 'manual'))}</span></td>
      <td><span class="pill warn">Running</span></td>
      <td class="mono nowrap" ${startedTs.attrs}>${startedTs.text}</td>
      <td class="text-right nowrap">
        <button type="button" class="btn btn-sm danger" data-action="run-cancel" data-run-id="${escapeHtml(runId)}">Cancel</button>
      </td>
    </tr>`;
  });
  const recentHtml = recent.map((r) => {
    const status = String(r.status || 'completed');
    const pillClass = status === 'completed' ? 'ok' : status === 'failed' ? 'err' : 'warn';
    const startedTs = renderLocalTimestampAttrs(r.startedAt ? String(r.startedAt) : '', {
      mode: 'datetime',
      emptyText: '—',
    });
    return `<tr>
      <td class="mono col-id">${escapeHtml(String(r.runId || '').slice(0, 8))}</td>
      <td class="col-name"><strong>${escapeHtml(String(r.workflowName || r.workflowId || ''))}</strong></td>
      <td><span class="pill">${escapeHtml(String(r.trigger || 'manual'))}</span></td>
      <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
      <td class="mono nowrap" ${startedTs.attrs}>${startedTs.text}</td>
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
  const globalReadOnly = Boolean(data.globalReadOnly ?? settings.readOnlyMode);
  const serviceReadOnly = Boolean(autoCfg.readOnly);
  const effectiveReadOnly = globalReadOnly || serviceReadOnly;
  const isPaused = Boolean(data.paused || data.proxy?.paused);
  const status = /** @type {Record<string, any>} */ (data.status ?? {});
  const svcEnabled = Boolean(data.enabled ?? autoCfg.enabled);
  const svcState = String(status.state ?? data.state ?? (svcEnabled ? 'running' : 'stopped'));
  const svcStatusText = !svcEnabled ? 'DISABLED' : isPaused ? 'STOPPED' : svcState.toUpperCase();
  const autoSvcList = Array.isArray(data.services)
    ? /** @type {import('../shared/service-plugin.js').ServiceHealthStatus[]} */ (data.services)
    : [];
  const autoSvc = autoSvcList.find((sv) => sv.id === 'automation');
  const autoHasIssue = Boolean(
    svcEnabled &&
    (svcState !== 'running' || (autoSvc && autoSvc.state !== 'running') || autoSvc?.lastError || status.lastError)
  );
  const collapsed = /** @type {Record<string, boolean>} */ (
    data.collapsedSections ?? settings.dashboardCollapsedSections ?? {}
  );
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
  const recentToolCalls = /** @type {Array<Record<string, unknown>>} */ (
    Array.isArray(data.recentToolCalls) ? data.recentToolCalls : []
  );
  const enableOpenApi = Boolean(data.enableOpenApi ?? autoCfg.enableOpenApi);
  const openApiUrl = String(data.urls?.openApiUrl ?? data.openApiUrl ?? '');
  const tel = /** @type {Record<string, any>} */ (status.telemetry || {});
  const pageMetaJson = JSON.stringify({ workflows, recentToolCalls }).replace(/</g, '\\u003c');

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'automation');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'automation',
      setupDismissed,
      setupSteps: setupStepStates,
      subtitle:
        'Chain tools across Browser, Folder, Terminal, Desktop, Download, Connector, and DB into repeatable multi-step workflows, reusable tools, and scheduled runs.',
      steps: [
        {
          id: 'automation-enable',
          title: '1. Enable Local Automation',
          descriptionHtml: 'Turn on the Local Automation service in Overview when you are ready to run workflows.',
          autoDone: svcEnabled,
        },
        {
          id: 'automation-add-wf',
          title: '2. Save a workflow',
          descriptionHtml: 'Define a YAML or JSON workflow with input placeholders and an optional schedule.',
          links: [{ href: '#sec-automation-workflows', label: 'Workflows' }],
          autoDone: workflows.length > 0,
        },
        {
          id: 'automation-dry-run',
          title: '3. Dry-run and verify',
          descriptionHtml:
            'Use Dry Run to preview execution steps, required permissions, and write actions before executing.',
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
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveReadOnly,
              serviceReadOnly,
              globalReadOnly,
              statusLabel: effectiveReadOnly ? 'READ-ONLY' : 'PROTECTED',
              statusClass: effectiveReadOnly ? 'status-warn' : 'status-ok',
              detailText: `Changes require approval • Checks permissions first • Tools: ${availableCount}`,
              toggleTooltip:
                'Toggle Read-Only mode for Local Automation (blocks all changes, including scheduled workflows).',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'automation',
              serviceLabel: 'Local Automation',
              statusLabel: svcStatusText,
              enabled: svcEnabled,
              running: svcStatusText === 'RUNNING',
              hasIssue: autoHasIssue,
              reloadTooltip: 'Reload Local Automation workflows and schedules.',
              restartTooltip: 'Fully stop and restart the Local Automation service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local Automation.',
            })}
            <div class="card overview-card">
              <h2>Workflows &amp; Schedules</h2>
              <div class="metric">${workflows.length} / ${schedules.filter((s) => (s.active !== undefined ? Boolean(s.active) : Boolean(s.enabled && s.workflowEnabled !== false))).length} active</div>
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
        { label: 'Active Schedules', value: schedules.filter((s) => s.active).length },
      ],
      topTools: Array.isArray(tel.topTools) ? tel.topTools : [],
    })}
    ${renderTelemetrySparklineHtml({
      id: 'automation-run-duration',
      title: 'Workflow Duration',
      unit: ' ms',
      values: recentRuns
        .map((r) => Number(/** @type {any} */ (r)?.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

    <div id="sec-automation-workflows" class="card section">
      <details class="sec-details" data-section-id="sec-automation-workflows"${sectionOpenAttr(collapsed, 'sec-automation-workflows')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Workflows &amp; Macro Tools (${workflows.length})</span>
        </summary>
        <div class="sec-body">
          <div class="controls mb-10">
            <button type="button" class="btn primary btn-sm" data-action="open-automation-wizard">Guided Wizard</button>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="wf-editor-modal">+ New / Edit Workflow (YAML)</button>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="wf-audit-macro-modal">Audit-to-Macro Builder…</button>
          </div>
          <div id="sec-automation-workflows-table" class="table-wrap svc-table" tabindex="0" role="region" aria-label="Workflows and Macro Tools">
            <script id="automation-page-meta" type="application/json">${pageMetaJson}</script>
            <table aria-label="Configured automation workflows">
              <thead>
                <tr>
                  <th scope="col" class="col-name">Workflow</th>
                  <th scope="col">Steps</th>
                  <th scope="col" class="col-badges">Safety / Macro</th>
                  <th scope="col">Schedule</th>
                  <th scope="col">Status</th>
                  <th scope="col" class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${renderWorkflowRowsHtml(workflows)}
              </tbody>
            </table>
          </div>
          <pre id="wf-output-preview" class="snippet mt-10" data-idiomorph-ignore="true">Dry-run and execution results will appear here.</pre>

          ${renderAutomationWizardModalHtml()}

          ${renderFormModalHtml({
            errorId: 'wf-editor-error',
            id: 'wf-editor-modal',
            title: 'Create or Edit Workflow (YAML / JSON)',
            subtitle: 'Author multi-step workflows, enable inbound HMAC webhooks, or preview step dependencies.',
            size: 'xl',
            bodyHtml: `<div class="field">
              <label for="wf-editor-format">Format</label>
              <select id="wf-editor-format" data-no-autosave="true">
                <option value="yaml" selected>YAML</option>
                <option value="json">JSON</option>
              </select>
            </div>
            <div class="field mt-8">
              <label for="wf-editor-source">Workflow Definition</label>
              <textarea id="wf-editor-source" class="mono" rows="14" required data-no-autosave="true" data-lmcp-editor="yaml">${escapeHtml(SAMPLE_WORKFLOW_YAML)}</textarea>
            </div>
            <div class="controls mt-8">
              <button type="button" class="btn btn-sm" data-action="wf-insert-webhook" data-tooltip="Insert or enable an inbound HMAC webhook trigger block in the editor above">Enable Webhook Block</button>
            </div>
            <div id="wf-dag-preview" class="mt-10 hidden" data-idiomorph-ignore="true"></div>
            <pre id="wf-dag-step-detail" class="snippet mt-8 hidden" data-idiomorph-ignore="true"></pre>`,
            footerHtml: `<button type="button" class="btn primary" data-action="wf-save">Save Workflow</button>
              <button type="button" class="btn" data-action="wf-toggle-dag" id="wf-toggle-dag-btn" aria-expanded="false" aria-controls="wf-dag-preview" data-tooltip="Visualise workflow steps and dependencies">Preview Steps</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}

          ${renderFormModalHtml({
            errorId: 'wf-webhook-secret-error',
            id: 'wf-webhook-secret-dialog',
            title: 'Inbound Webhook Signing Secret',
            subtitle:
              'Shown once and cannot be retrieved later. Store it securely in your webhook sender (e.g. GitHub Actions, n8n, Zapier, or Home Assistant).',
            size: 'md',
            bodyHtml: `<div class="field">
              <label for="wf-webhook-endpoint-value">Inbound Endpoint Path</label>
              <div class="controls mt-4">
                <input id="wf-webhook-endpoint-value" type="text" readonly class="mono flex-1" data-no-autosave="true" />
                <button type="button" class="btn" id="wf-webhook-endpoint-copy">Copy Path</button>
              </div>
            </div>
            <div class="field mt-10">
              <label for="wf-webhook-secret-value">HMAC-SHA256 Secret</label>
              <div class="controls mt-4">
                <input id="wf-webhook-secret-value" type="text" readonly class="mono flex-1" data-no-autosave="true" />
                <button type="button" class="btn primary" id="wf-webhook-secret-copy">Copy Secret</button>
              </div>
            </div>`,
            footerHtml: '',
          })}

          ${renderFormModalHtml({
            errorId: 'wf-audit-macro-error',
            id: 'wf-audit-macro-modal',
            title: 'Audit-to-Macro Builder',
            subtitle:
              'Select 2 or more recent successful tool calls from any service and click Save as Macro to pre-fill a draft workflow.',
            size: 'lg',
            bodyHtml: `<div id="sec-automation-audit-macro" class="table-wrap svc-table" tabindex="0" role="region" aria-label="Recent Tool Calls for Macro Builder">
              <table aria-label="Recent Tool Calls for Macro Builder">
                <thead>
                  <tr>
                    <th scope="col">Pick</th>
                    <th scope="col">Service</th>
                    <th scope="col">Tool</th>
                    <th scope="col">Arguments Summary</th>
                  </tr>
                </thead>
                <tbody>
                  ${renderAuditMacroRowsHtml(recentToolCalls)}
                </tbody>
              </table>
            </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="wf-from-audit">Save as Macro</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}
        </div>
      </details>
    </div>

    <div id="sec-automation-schedules" class="card section">
      <details class="sec-details" data-section-id="sec-automation-schedules"${sectionOpenAttr(collapsed, 'sec-automation-schedules')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Scheduled Workflows (${schedules.length})</span>
        </summary>
        <div class="sec-body">
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Scheduled Workflows">
            <table aria-label="Scheduled cron jobs">
              <thead>
                <tr>
                  <th scope="col" class="col-name">Workflow</th>
                  <th scope="col">Cron</th>
                  <th scope="col">Timezone</th>
                  <th scope="col" class="col-badges">State</th>
                  <th scope="col">Next Run</th>
                  <th scope="col" class="text-right">Actions</th>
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
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Active and Recent Workflow Runs">
            <table aria-label="Recent automation runs">
              <thead>
                <tr>
                  <th scope="col" class="col-id">Run ID</th>
                  <th scope="col" class="col-name">Workflow</th>
                  <th scope="col">Trigger</th>
                  <th scope="col">Status</th>
                  <th scope="col">Started</th>
                  <th scope="col" class="text-right">Duration / Action</th>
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
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="toggle-list">
            <div class="toggle-field">
              <label class="toggle-row" for="set-automation-readonly">
                <span class="toggle-title">Read-Only Mode</span>
                ${renderSwitchHtml({ id: 'set-automation-readonly', attrs: `data-autosave-key="readOnly" ${effectiveReadOnly ? 'checked' : ''} ${globalReadOnly ? ' disabled title="Locked ON by Global Read-Only on the Shared Dashboard."' : ''}` })}
              </label>
              <div class="field-desc">${globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks all workflow write steps and unattended scheduled writes while keeping read-only workflows and dry-runs available.</div>
            </div>
          </div>
          ${renderOpenApiToggleHtml({ serviceId: 'automation', enableOpenApi, openApiUrl })}
          ${renderToolsetProfileControlHtml({ serviceId: 'automation', currentProfile: /** @type {any} */ (data).toolsetProfile || /** @type {any} */ (data.settings)?.services?.automation?.toolsetProfile, disabled: effectiveReadOnly })}
          ${renderToolTogglesHtml(
            tools,
            disabledTools,
            effectiveReadOnly,
            [],
            [
              { key: 'automation', label: 'Workflows & Schedules' },
              { key: 'macro', label: 'Exposed Macros' },
              { key: 'panel', label: 'MCP App Panel' },
            ],
            { globalReadOnly, descriptions: TOOL_LAYMAN_DESCRIPTIONS }
          )}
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
      'sec-automation-audit-macro',
      'sec-automation-schedules',
      'sec-automation-runs',
      'sec-automation-security',
      'sec-automation-audit',
    ],
    helperJs: `
      function readAutoMeta() {
        const el = document.getElementById('automation-page-meta');
        if (!el || !el.textContent) return { workflows: [], recentToolCalls: [] };
        try { return JSON.parse(el.textContent); } catch { return { workflows: [], recentToolCalls: [] }; }
      }
      function setAutoModalError(errorId, msg) {
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(errorId, msg);
      }
      function resetDagPreview() {
        const box = document.getElementById('wf-dag-preview');
        const detailEl = document.getElementById('wf-dag-step-detail');
        const toggleBtn = document.getElementById('wf-toggle-dag-btn');
        if (box) {
          box.classList.add('hidden');
          box.textContent = '';
        }
        if (detailEl) {
          detailEl.classList.add('hidden');
          detailEl.textContent = '';
        }
        if (toggleBtn) {
          toggleBtn.textContent = 'Preview Steps';
          toggleBtn.setAttribute('aria-expanded', 'false');
        }
      }
      function showWfOutput(obj) {
        const pre = document.getElementById('wf-output-preview');
        if (pre) pre.textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
      }
      function setWorkflowEditorValue(textarea, value) {
        if (!(textarea instanceof HTMLTextAreaElement)) return;
        textarea.value = value;
        if (window.LmcpEditor && typeof window.LmcpEditor.syncFromTextarea === 'function') {
          window.LmcpEditor.syncFromTextarea(textarea);
        }
      }
      function focusWorkflowEditor(textarea) {
        const cmContent = textarea && textarea.parentElement ? textarea.parentElement.querySelector('.cm-content') : null;
        if (cmContent instanceof HTMLElement) {
          cmContent.focus();
          return;
        }
        if (textarea && typeof textarea.focus === 'function') textarea.focus();
      }
      function formatDraftMacroYaml(draftObj) {
        const lines = [
          'id: ' + JSON.stringify(String(draftObj.id || '')),
          'name: ' + JSON.stringify(String(draftObj.name || '')),
          'description: ' + JSON.stringify(String(draftObj.description || '')),
          'enabled: true',
          'exposeAsTool: true',
          'inputs:',
          '  target:',
          '    type: "string"',
          '    description: "Primary input value"',
          '    required: false',
          '    default: ""',
          'steps:',
        ];
        for (const st of draftObj.steps) {
          lines.push('  - id: ' + JSON.stringify(String(st.id || '')));
          lines.push('    service: ' + JSON.stringify(String(st.service || 'folder')));
          lines.push('    tool: ' + JSON.stringify(String(st.tool || '')));
          if (Array.isArray(st.dependsOn) && st.dependsOn.length > 0) {
            lines.push('    dependsOn: ' + JSON.stringify(st.dependsOn.map((d) => String(d))));
          }
          lines.push('    args: ' + JSON.stringify(st.args || {}));
        }
        return lines.join('\\n') + '\\n';
      }
      let dagScriptPromise = null;
      function loadDagBundle() {
        if (window.LmcpDag) return Promise.resolve(true);
        if (dagScriptPromise) return dagScriptPromise;
        dagScriptPromise = new Promise((resolve) => {
          const sc = document.createElement('script');
          sc.src = '${getVersionedAssetUrl('/assets/dag.bundle.js')}';
          sc.async = true;
          sc.onload = () => resolve(Boolean(window.LmcpDag));
          sc.onerror = () => {
            dagScriptPromise = null;
            resolve(false);
          };
          document.head.appendChild(sc);
        });
        return dagScriptPromise;
      }
      document.addEventListener('input', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement) || !target.closest) return;
        if (target.closest('#wf-editor-modal')) setAutoModalError('wf-editor-error', '');
        if (target.closest('#wf-audit-macro-modal')) setAutoModalError('wf-audit-macro-error', '');
      });
      document.addEventListener('change', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement) || !target.closest) return;
        if (target.closest('#wf-editor-modal')) setAutoModalError('wf-editor-error', '');
        if (target.closest('#wf-audit-macro-modal')) setAutoModalError('wf-audit-macro-error', '');
      });
      ${renderAutomationWizardClientJs()}
    `,
    extraActionsJs: `
      if (action === 'wf-toggle-dag') {
          const box = document.getElementById('wf-dag-preview');
          const detailEl = document.getElementById('wf-dag-step-detail');
          const toggleBtn = document.getElementById('wf-toggle-dag-btn');
          if (!box) return;
          const isOpen = !box.classList.contains('hidden');
          if (isOpen) {
            box.classList.add('hidden');
            if (detailEl) detailEl.classList.add('hidden');
            if (toggleBtn) {
              toggleBtn.textContent = 'Preview Steps';
              toggleBtn.setAttribute('aria-expanded', 'false');
            }
            return;
          }
          box.classList.remove('hidden');
          if (toggleBtn) {
            toggleBtn.textContent = 'Hide Steps';
            toggleBtn.setAttribute('aria-expanded', 'true');
          }
          await loadDagBundle();
          const srcEl = document.getElementById('wf-editor-source');
          const rawSrc = srcEl && 'value' in srcEl ? String(srcEl.value || '') : '';
          let parsedWf = null;
          try {
            parsedWf = JSON.parse(rawSrc);
          } catch {
            // Lightweight YAML step extractor supporting quoted/unquoted values and inline/block dependsOn
            const unquote = (s) => {
              const t = s.trim();
              if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') {
                try { return JSON.parse(t); } catch { return t.slice(1, -1); }
              }
              if (t.length >= 2 && t[0] === "'" && t[t.length - 1] === "'") {
                return t.slice(1, -1).replace(/''/g, "'");
              }
              return t;
            };
            const steps = [];
            let cur = null;
            let inDependsBlock = false;
            let dependsIndent = 0;
            for (const line of rawSrc.split(/\\r?\\n/)) {
              if (!line.trim() || line.trim().startsWith('#')) continue;
              const indent = (line.match(/^\\s*/) || [''])[0].length;
              const idMatch = /^\\s*-\\s+id:\\s*(.+)$/.exec(line);
              if (idMatch) {
                cur = { id: unquote(idMatch[1]), tool: 'action', dependsOn: [] };
                steps.push(cur);
                inDependsBlock = false;
                continue;
              }
              if (!cur) continue;
              if (inDependsBlock) {
                const depItem = /^\\s*-\\s+(.+)$/.exec(line);
                if (indent > dependsIndent && depItem) {
                  cur.dependsOn.push(unquote(depItem[1]));
                  continue;
                }
                inDependsBlock = false;
              }
              const toolMatch = /^\\s+tool:\\s*(.+)$/.exec(line);
              if (toolMatch) cur.tool = unquote(toolMatch[1]);
              const svcMatch = /^\\s+service:\\s*(.+)$/.exec(line);
              if (svcMatch) cur.service = unquote(svcMatch[1]);
              const whenMatch = /^\\s+when:\\s*(.+)$/.exec(line);
              if (whenMatch) cur.when = unquote(whenMatch[1]);
              const depInline = /^\\s+dependsOn:\\s*\\[([^\\]]*)\\]/.exec(line);
              if (depInline) {
                cur.dependsOn = depInline[1].split(',').map((d) => unquote(d)).filter(Boolean);
              } else if (/^\\s+dependsOn:\\s*$/.test(line)) {
                inDependsBlock = true;
                dependsIndent = indent;
              }
            }
            const nameMatch = /^name:\\s*(.+)$/m.exec(rawSrc);
            parsedWf = { name: nameMatch ? unquote(nameMatch[1]) : 'Workflow Steps', steps };
          }
          if (window.LmcpDag && typeof window.LmcpDag.renderWorkflowDag === 'function') {
            window.LmcpDag.renderWorkflowDag(box, parsedWf, {}, {
              onSelectStep: (stepId) => {
                const step = Array.isArray(parsedWf.steps) ? parsedWf.steps.find((s) => s.id === stepId) : null;
                if (detailEl && step) {
                  detailEl.textContent = JSON.stringify(step, null, 2);
                  detailEl.classList.remove('hidden');
                }
              },
            });
          } else {
            box.textContent = 'Step diagram visualiser failed to load.';
          }
          return;
        }
        if (action === 'wf-save') {
        setAutoModalError('wf-editor-error', '');
        const textarea = document.getElementById('wf-editor-source');
        const formatSel = document.getElementById('wf-editor-format');
        const source = textarea && 'value' in textarea ? String(textarea.value) : '';
        const format = formatSel && 'value' in formatSel ? String(formatSel.value) : 'yaml';
        if (!source.trim()) {
          const msg = 'Enter a YAML or JSON workflow definition first.';
          setAutoModalError('wf-editor-error', msg);
          window.showToast(msg, { type: 'error' });
          return;
        }
        if (/["']?allowUnattendedWrite["']?\\s*:\\s*true/i.test(source)) {
          const ok = await window.lmcpConfirm({
            title: 'Enable Unattended Scheduled Writes',
            message: 'This workflow sets allowUnattendedWrite=true, allowing scheduled runs to execute write steps without an interactive approval prompt.',
            confirmLabel: 'Save Anyway',
            danger: true,
          });
          if (!ok) return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/automation/workflows', { source, format });
          showWfOutput(res);
          resetDagPreview();
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('wf-editor-modal');
          window.showToast('Workflow saved.', { type: 'success' });
          await refreshView();
        } catch (err) {
          const msg = 'Save failed: ' + (err && err.message ? err.message : String(err));
          setAutoModalError('wf-editor-error', msg);
          window.showToast(msg, { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'wf-from-audit') {
        setAutoModalError('wf-audit-macro-error', '');
        const checks = Array.from(document.querySelectorAll('input.audit-macro-check:checked'));
        if (checks.length < 2) {
          const msg = 'Select at least 2 recent tool calls to build a macro.';
          setAutoModalError('wf-audit-macro-error', msg);
          window.showToast(msg, { type: 'error' });
          return;
        }
        const meta = readAutoMeta();
        const byId = new Map((meta.recentToolCalls || []).map((c) => [String(c.id || ''), c]));
        const picked = checks
          .map((cb) => byId.get(cb.value))
          .filter((c) => c && typeof c.toolName === 'string' && !c.toolName.startsWith('automation_') && !c.toolName.startsWith('macro_'));
        if (picked.length < 2) {
          const msg = 'Selected tool calls are no longer available.';
          setAutoModalError('wf-audit-macro-error', msg);
          window.showToast(msg, { type: 'error' });
          return;
        }
        const allowedServices = ['browser', 'folder', 'terminal', 'desktop', 'download', 'connector', 'db'];
        const formatSel = document.getElementById('wf-editor-format');
        const fmt = formatSel && 'value' in formatSel ? String(formatSel.value) : 'yaml';
        const draftId = 'audit-macro-' + Date.now().toString(36);
        const steps = picked.slice(0, 20).map((c, idx) => {
          const rawSvc = String(c.service || 'folder').trim();
          const service = allowedServices.includes(rawSvc) ? rawSvc : 'folder';
          return {
            id: 'step_' + (idx + 1),
            service,
            tool: String(c.toolName || ''),
            args: idx === 0 ? { target: '{{ inputs.target }}' } : {},
            dependsOn: idx > 0 ? ['step_' + idx] : [],
          };
        });
        const draftObj = {
          id: draftId,
          name: 'Saved Audit Macro',
          description: 'Generated from ' + steps.length + ' recent audit calls. Review args before saving.',
          enabled: true,
          exposeAsTool: true,
          inputs: { target: { type: 'string', description: 'Primary input value', required: false, default: '' } },
          steps,
        };
        const textarea = document.getElementById('wf-editor-source');
        if (textarea instanceof HTMLTextAreaElement) {
          const nextSrc = fmt === 'json' ? JSON.stringify(draftObj, null, 2) : formatDraftMacroYaml(draftObj);
          resetDagPreview();
          setAutoModalError('wf-editor-error', '');
          setWorkflowEditorValue(textarea, nextSrc);
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('wf-audit-macro-modal');
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('wf-editor-modal');
          focusWorkflowEditor(textarea);
          window.showToast('Draft macro loaded into editor. Review and click Save Workflow.', { type: 'success' });
        }
        return;
      }
      if (action === 'wf-edit') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        const meta = readAutoMeta();
        const wf = (meta.workflows || []).find((w) => w.id === wfId);
        const textarea = document.getElementById('wf-editor-source');
        const formatSel = document.getElementById('wf-editor-format');
        if (wf && textarea instanceof HTMLTextAreaElement) {
          const isYaml = Boolean(wf.sourceYaml);
          const nextSrc = wf.sourceYaml || JSON.stringify(wf.definition || wf, null, 2);
          resetDagPreview();
          setAutoModalError('wf-editor-error', '');
          setWorkflowEditorValue(textarea, nextSrc);
          if (formatSel && 'value' in formatSel) formatSel.value = isYaml ? 'yaml' : 'json';
          if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('wf-editor-modal');
          focusWorkflowEditor(textarea);
        }
        return;
      }
      if (action === 'wf-dry-run') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/automation/workflows/dry-run', { id: wfId });
          showWfOutput(res);
          window.showToast('Dry run complete.', { type: 'success' });
        } catch (err) {
          window.showToast('Dry run failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'wf-run') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/automation/workflows/run', { id: wfId });
          showWfOutput(res);
          window.showToast('Workflow run finished: ' + (res && res.run ? res.run.status : 'ok'), { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Run failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'wf-webhook-copy-url') {
        const urlPath = btn.getAttribute('data-url') || '';
        if (urlPath && typeof window.lmcpCopyWithToast === 'function') {
          await window.lmcpCopyWithToast(urlPath, { successMessage: 'Copied webhook path: POST ' + urlPath });
        }
        return;
      }
      if (action === 'wf-insert-webhook') {
        const formatEl = document.getElementById('wf-editor-format');
        const sourceEl = document.getElementById('wf-editor-source');
        const fmt = formatEl instanceof HTMLSelectElement ? formatEl.value : 'yaml';
        if (sourceEl instanceof HTMLTextAreaElement) {
          const cur = sourceEl.value || '';
          if (fmt === 'json') {
            try {
              const obj = JSON.parse(cur || '{}');
              obj.webhook = Object.assign(
                { enabled: true, allowUnattendedWrite: false, maxPayloadBytes: 65536, maxSkewSeconds: 300, requireTimestamp: true, notifyOn: 'failure' },
                obj.webhook || {},
                { enabled: true }
              );
              setWorkflowEditorValue(sourceEl, JSON.stringify(obj, null, 2));
              window.showToast('Enabled webhook block in JSON editor.', { type: 'success' });
            } catch {
              window.showToast('Editor JSON is not valid yet; fix JSON syntax first.', { type: 'error' });
            }
          } else {
            if (/^webhook:/m.test(cur)) {
              const nextYaml = cur.replace(/^(webhook:\\r?\\n(?:[ \\t]+.*\\r?\\n)*?[ \\t]+enabled:\\s*)false/m, '$1true');
              if (nextYaml !== cur) {
                setWorkflowEditorValue(sourceEl, nextYaml);
                window.showToast('Webhook block enabled in YAML editor.', { type: 'success' });
              } else {
                window.showToast('Webhook block already exists in YAML editor.', { type: 'info' });
              }
            } else {
              const snippet = '\\nwebhook:\\n  enabled: true\\n  allowUnattendedWrite: false\\n  maxPayloadBytes: 65536\\n  maxSkewSeconds: 300\\n  requireTimestamp: true\\n  notifyOn: failure\\n';
              setWorkflowEditorValue(sourceEl, cur.replace(/\\s*$/, '') + snippet);
              window.showToast('Inserted webhook block in YAML editor.', { type: 'success' });
            }
          }
        }
        return;
      }
      if (action === 'wf-webhook-rotate') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        const wfName = btn.getAttribute('data-wf-name') || wfId;
        const ok = await window.lmcpConfirm({
          title: 'Rotate Webhook Secret',
          message: 'Generate a new HMAC-SHA256 signing secret for "' + wfName + '" (' + wfId + ')? Any previous secret will stop working immediately.',
          confirmLabel: 'Rotate Secret',
        });
        if (!ok) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/automation/workflows/' + encodeURIComponent(wfId) + '/webhook-secret/rotate', {});
          const sec = res && res.secret ? String(res.secret) : '';
          const endpointPath = '/automation/hook/' + encodeURIComponent(wfId);
          const dlg = document.getElementById('wf-webhook-secret-dialog');
          const secInput = document.getElementById('wf-webhook-secret-value');
          const epInput = document.getElementById('wf-webhook-endpoint-value');
          const copyBtn = document.getElementById('wf-webhook-secret-copy');
          const epCopyBtn = document.getElementById('wf-webhook-endpoint-copy');
          if (dlg instanceof HTMLDialogElement && secInput instanceof HTMLInputElement && epInput instanceof HTMLInputElement) {
            secInput.value = sec;
            epInput.value = 'POST ' + endpointPath;
            if (copyBtn) {
              copyBtn.onclick = () => {
                if (typeof window.lmcpCopyWithToast === 'function') {
                  void window.lmcpCopyWithToast(sec, { successMessage: 'Webhook secret copied.' });
                }
              };
            }
            if (epCopyBtn) {
              epCopyBtn.onclick = () => {
                if (typeof window.lmcpCopyWithToast === 'function') {
                  void window.lmcpCopyWithToast(endpointPath, { successMessage: 'Webhook path copied.' });
                }
              };
            }
            const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            dlg.onclose = () => {
              secInput.value = '';
              if (prevFocus && prevFocus.isConnected) prevFocus.focus();
            };
            if (!dlg.open) dlg.showModal();
          } else {
            if (sec && typeof window.lmcpCopyWithToast === 'function') {
              await window.lmcpCopyWithToast(sec, { successMessage: 'New webhook secret generated for ' + wfId + ' (copied to clipboard).' });
            }
          }
          await refreshView();
        } catch (err) {
          window.showToast('Rotate secret failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'wf-webhook-revoke') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        const wfName = btn.getAttribute('data-wf-name') || wfId;
        const ok = await window.lmcpConfirm({
          title: 'Revoke Webhook Secret',
          message: 'Revoke the HMAC-SHA256 signing secret for "' + wfName + '" (' + wfId + ')? Inbound webhook calls will return 401 until a new secret is generated.',
          confirmLabel: 'Revoke Secret',
          danger: true,
        });
        if (!ok) return;
        await window.lmcpWithButtonLock(btn instanceof HTMLButtonElement ? btn : null, async () => {
          try {
            await window.lmcpPostJson(
              '/api/automation/workflows/' + encodeURIComponent(wfId) + '/webhook-secret',
              {},
              { method: 'DELETE', headers: { 'x-lmcp-csrf': '1' } }
            );
            window.showToast('Revoked webhook secret for ' + wfId, { type: 'success' });
            await refreshView();
          } catch (err) {
            window.showToast('Revoke secret failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        });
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
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/automation/workflows/delete', { id: wfId });
          window.showToast('Deleted workflow ' + wfId, { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Delete failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'sched-toggle') {
        const wfId = btn.getAttribute('data-wf-id') || '';
        const enabled = btn.getAttribute('data-enabled') === 'true';
        await window.lmcpWithButtonLock(btn, async () => {
          try {
            await window.lmcpPostJson('/api/automation/schedules/toggle', { id: wfId, enabled });
            btn.setAttribute('data-enabled', enabled ? 'false' : 'true');
            btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
            btn.setAttribute('data-tooltip', enabled ? 'Pause schedule' : 'Resume schedule');
            btn.textContent = enabled ? 'Pause' : 'Resume';
            window.showToast((enabled ? 'Enabled' : 'Paused') + ' schedule for ' + wfId, { type: 'success' });
            await refreshView();
          } catch (err) {
            window.showToast('Schedule toggle failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        });
        return;
      }
      if (action === 'run-cancel') {
        const runId = btn.getAttribute('data-run-id') || '';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/automation/runs/cancel', { runId });
          window.showToast('Cancel signal sent.', { type: 'success' });
          await refreshView();
        } catch (err) {
          window.showToast('Cancel failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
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
    advancedMode: Boolean(data.advancedMode ?? data.settings?.dashboardAdvancedMode),
  });
}
