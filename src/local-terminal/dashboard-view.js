// @ts-check
import { getVersionedAssetUrl } from '../shared/static-assets.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import { renderPresetWizardClientJs, renderPresetWizardModalHtml } from '../shared/preset-wizard-view.js';
import { ICONS, renderTableWrapHtml, renderSwitchHtml } from '../shared/dashboard-icons.js';
import {
  formatPresetCommandLine,
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderOpenApiToggleHtml,
  renderToolsetProfileControlHtml,
  renderPresetEditorClientJs,
  renderPresetRunFeedbackHtml,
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
import { resolvePageSetupDismissed } from '../shared/settings-store.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';

/**
 * Renders the `Local Terminal` dashboard view (`/terminal`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   sessions: import('./pty-manager.js').TerminalSessionInfo[],
 *   readOnly: boolean,
 *   advancedMode?: boolean,
 *   globalReadOnly?: boolean,
 *   approvalRequired: boolean,
 *   allowElevated?: boolean,
 *   persistSessionsAcrossRestarts?: boolean,
 *   elevatedHelper?: { active?: boolean, method?: string, taskInstalled?: boolean, taskAllowElevatedTerminal?: boolean },
 *   isSameMachine?: boolean,
 *   isWindows?: boolean,
 *   enableOpenApi?: boolean,
 *   maxSessions: number,
 *   idleTimeoutMs?: number,
 *   presets?: import('./tools.js').TerminalPreset[],
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   extraTools?: Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: {
 *     dashboardSetupDismissed?: boolean,
 *     dashboardAdvancedMode?: boolean,
 *     dashboardSetupDismissedPages?: Record<string, boolean>,
 *     dashboardSetupSteps?: Record<string, 'done' | 'pending' | 'skipped'>,
 *     dashboardCollapsedSections?: Record<string, boolean>,
 *   },
 *   telemetry?: {
 *     totalRequests?: number,
 *     sessionsCreated?: number,
 *     commandsExecuted?: number,
 *     sampleCount?: number,
 *     p50Ms?: number,
 *     p95Ms?: number,
 *     topTools?: Array<{ tool: string, count: number }>,
 *   },
 *   urls?: { localMcp?: string, publicMcp?: string | null, publicSse?: string | null, openApiUrl?: string | null },
 *   proxy?: { paused?: boolean },
 *   taskAgent?: import('../shared/settings-store.js').TaskAgentSettings,
 *   agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null,
 * }} state
 * @returns {string}
 */
export function renderTerminalDashboardView(state) {
  const navItems = buildServiceNavItems(state.services, Boolean(state.proxy?.paused));

  const collapsed = state.settings?.dashboardCollapsedSections;
  const setupDismissed = resolvePageSetupDismissed(state.settings, 'terminal');
  const setupSteps = state.settings?.dashboardSetupSteps;
  const termSvc = state.services.find((s) => s.id === 'terminal');
  const termEnabled = termSvc ? termSvc.enabled !== false : true;
  const isPaused = Boolean(state.proxy?.paused);
  const termStatusText = isPaused
    ? 'STOPPED'
    : !termEnabled
      ? 'DISABLED'
      : termSvc
        ? termSvc.state.toUpperCase()
        : 'RUNNING';
  const termHasIssue = Boolean(termEnabled && ((termSvc && termSvc.state !== 'running') || termSvc?.lastError));
  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const aliveCount = state.sessions.filter((s) => s.alive).length;
  const availableCount = (state.availableTools ?? state.registeredTools ?? []).length;
  const tel = state.telemetry ?? {};
  const idleMinutes = Math.max(1, Math.round((state.idleTimeoutMs ?? 15 * 60_000) / 60_000));

  const presets = Array.isArray(state.presets) ? state.presets : [];
  const presetsHtml = renderTableWrapHtml({
    label: 'Command Presets',
    tableHtml: `<table aria-label="Command Presets">
          <thead><tr><th scope="col" class="col-md">Name</th><th scope="col" class="col-lg">Command</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${
              presets.length === 0
                ? renderEmptyTableRowHtml(3, 'No command presets configured. Add a safe preset below.')
                : presets
                    .map(
                      (p, idx) => `<tr>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="name" title="Click to edit">${escapeHtml(p.name)}</button></td>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="command" title="Click to edit">${escapeHtml(formatPresetCommandLine(p.command, p.args ?? []))}</button>${Array.isArray(p.steps) && p.steps.length > 1 ? ` <span class="pill">${p.steps.length} steps</span>` : ''}</td>
                  <td class="text-right nowrap"><div class="row-actions"><button type="button" class="btn btn-sm" data-action="run-preset" data-index="${idx}" data-tooltip="Run this command preset.">Run</button><button type="button" class="btn btn-sm" data-action="edit-preset-wizard" data-index="${idx}" data-tooltip="Open this preset in the Guided Wizard.">Edit</button><button type="button" class="btn btn-sm danger" data-action="delete-preset" data-index="${idx}">Remove</button></div></td>
                </tr>`
                    )
                    .join('\n')
            }
          </tbody>
        </table>`,
  });

  const sessionsHtml = renderTableWrapHtml({
    label: 'Terminal Sessions',
    tableHtml: `<table aria-label="Terminal Sessions">
          <thead><tr><th scope="col" class="col-id">ID</th><th scope="col" class="col-sm">Shell</th><th scope="col" class="col-lg">CWD</th><th scope="col" class="col-md">Backend (PID)</th><th scope="col" class="nowrap">Status</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>${
            state.sessions.length === 0
              ? renderEmptyTableRowHtml(6, 'No active terminal sessions.')
              : state.sessions
                  .map(
                    (s) =>
                      `<tr><td class="mono col-id">${escapeHtml(s.id)}</td><td class="mono">${escapeHtml(s.shell)}</td><td class="mono">${escapeHtml(s.cwd)}</td><td class="mono">${escapeHtml(s.backend)} (${s.pid ?? 'n/a'})</td><td>${s.alive ? '<span class="pill ok" data-tooltip="Terminal process is currently running.">ALIVE</span>' : `<span class="pill" data-tooltip="Terminal process exited with code ${s.exitCode ?? 0}.">EXITED (${s.exitCode ?? 0})</span>`}</td><td class="text-right">${s.alive ? `<button type="button" class="btn danger" data-action="kill-session" data-sid="${escapeHtml(s.id)}">Kill</button>` : '<span class="muted">—</span>'}</td></tr>`
                  )
                  .join('')
          }</tbody>
        </table>`,
  });

  const isWin = state.isWindows !== undefined ? state.isWindows : process.platform === 'win32';
  const elevatedTitle = effectiveRo
    ? 'Blocked while Read-Only Mode is ON.'
    : state.isSameMachine === false
      ? 'Loopback only: open this dashboard on localhost to toggle Elevated Access.'
      : '';
  const elevatedExtraHtml = isWin
    ? `<button type="button" class="btn${state.allowElevated ? ' warn' : ''}" data-action="toggle-elevated" data-service="terminal" data-enabled="${state.allowElevated ? 'false' : 'true'}" data-label-prefix="Elevated Access"${effectiveRo ? ` disabled title="${escapeHtml(elevatedTitle)}"` : elevatedTitle ? ` title="${escapeHtml(elevatedTitle)}"` : ' data-tooltip="Toggle Elevated (Administrator) Access for elevated terminal sessions and commands."'}>Elevated Access: ${state.allowElevated ? 'ON' : 'OFF'}</button>${effectiveRo ? `<span class="lock-hint" data-tooltip="${escapeHtml(elevatedTitle)}">RO</span>` : ''}`
    : '';

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'terminal',
      subtitle:
        'Set terminal safety rules, connect your AI services via <span class="mono">/mcp</span>, and monitor live terminal sessions.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'terminal-security',
          title: '1. Review Security Settings',
          descriptionHtml:
            'Keep <strong>Skip Approval Prompts</strong> OFF (approval required by default) or turn on <strong>Read-Only Mode</strong> before allowing terminal access.',
          href: '#sec-terminal-security',
          linkLabel: 'Security Settings',
          linkTooltip: 'Jump to Security Settings.',
          autoDone: false,
        },
        {
          id: 'terminal-connect',
          title: '2. Connect AI Services',
          descriptionHtml:
            'Copy the shared <span class="mono">/mcp</span> link from <strong>Connection</strong> on Shared into your AI services.',
          href: '/#sec-shared-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Open Connection links and setup snippets on Shared.',
          autoDone: (tel.totalRequests ?? 0) > 0,
        },
        {
          id: 'terminal-sessions',
          title: '3. Monitor Sessions & Live Terminal',
          descriptionHtml:
            'Inspect running shells in <strong>Terminal Sessions</strong> or connect interactively in <strong>Live Terminal</strong>.',
          links: [
            { href: '#sec-terminal-sessions', label: 'View Sessions', tooltip: 'Jump to Terminal Sessions.' },
            { href: '#sec-terminal-live', label: 'Live Terminal', tooltip: 'Jump to Live Terminal.' },
          ],
          autoDone: state.sessions.length > 0,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-terminal-overview"${sectionOpenAttr(collapsed, 'sec-terminal-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveRo,
              serviceReadOnly: Boolean(state.readOnly),
              globalReadOnly: Boolean(state.globalReadOnly),
              statusLabel: effectiveRo ? 'READ-ONLY' : state.approvalRequired ? 'PROTECTED' : 'STANDARD',
              statusClass: effectiveRo ? 'status-warn' : state.approvalRequired ? 'status-ok' : 'status-info',
              roOffLabel: state.approvalRequired ? 'PROTECTED' : 'STANDARD',
              roOffClass: state.approvalRequired ? 'status-ok' : 'status-info',
              detailText: `Approval Prompts: ${state.approvalRequired ? 'ON' : 'OFF'}${state.allowElevated && state.elevatedHelper?.method && state.elevatedHelper.method !== 'none' ? ` • ${state.elevatedHelper.method === 'scheduled-task' || state.elevatedHelper.method === 'runas' ? 'Admin mode enabled on-demand' : 'Admin mode active'}` : ''} • Active Tools: ${availableCount}`,
              toggleTooltip:
                'Toggle Read-Only mode for Local Terminal (blocks creating, editing, and running commands).',
              extraHtml: elevatedExtraHtml,
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'terminal',
              serviceLabel: 'Local Terminal',
              statusLabel: termStatusText,
              enabled: termEnabled,
              running: termStatusText === 'RUNNING',
              hasIssue: termHasIssue,
              reloadTooltip: 'Reload Local Terminal handler without restarting the daemon.',
              restartTooltip: 'Fully stop and restart the Local Terminal service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local Terminal.',
            })}
            <div class="card overview-card">
              <h2>Terminal Sessions</h2>
              <div class="metric">${aliveCount} / ${state.maxSessions}</div>
              <div class="meta">${state.sessions.length - aliveCount} exited • Idle timeout: ${idleMinutes}m</div>
            </div>
            ${renderExtraToolsCardHtml(state.extraTools)}
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-terminal-telemetry',
      collapsedMap: collapsed,
      totalRequests: tel.totalRequests ?? 0,
      sampleCount: tel.sampleCount ?? 0,
      p50Ms: tel.p50Ms ?? 0,
      p95Ms: tel.p95Ms ?? 0,
      metrics: [
        { label: 'Sessions Created', value: tel.sessionsCreated ?? 0 },
        { label: 'Commands Executed', value: tel.commandsExecuted ?? 0 },
      ],
      topTools: tel.topTools,
    })}
    ${renderTelemetrySparklineHtml({
      id: 'terminal-command-latency',
      title: 'Command Latency',
      unit: ' ms',
      values: (Array.isArray(state.audit) ? state.audit : [])
        .map((a) => Number(/** @type {any} */ (a)?.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

    <div id="sec-terminal-security" class="card section">
      <details class="sec-details" data-section-id="sec-terminal-security"${sectionOpenAttr(collapsed, 'sec-terminal-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-term-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    ${renderSwitchHtml({ id: 'set-term-readonly', attrs: `data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''} ${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''}` })}
                  </label>
                  <div class="field-desc">Blocks creating terminals or running commands.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field${state.approvalRequired ? '' : ' danger-state'}">
                  <label class="toggle-row" for="set-term-approval">
                    <span class="toggle-title">Skip Approval Prompts${state.approvalRequired ? '' : ' (ON — Auto-Run)'}</span>
                    ${renderSwitchHtml({ id: 'set-term-approval', attrs: `data-no-autosave="true" ${state.approvalRequired ? '' : 'checked'}` })}
                  </label>
                  <div class="field-desc">When off (default), asks for your approval in the dashboard before creating terminal sessions or running commands.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-term-persist">
                    <span class="toggle-title">Persist Sessions Across Restarts</span>
                    ${renderSwitchHtml({ id: 'set-term-persist', attrs: `data-autosave-key="persistSessionsAcrossRestarts" ${state.persistSessionsAcrossRestarts ? 'checked' : ''}` })}
                  </label>
                  <div id="term-persist-desc" class="field-desc">Keep non-elevated shells alive in a detached supervisor across daemon restarts and updates.</div>
                  ${
                    state.persistSessionsAcrossRestarts
                      ? '<div class="controls mt-8"><button type="button" class="btn danger" id="btn-term-stop-persistent" aria-describedby="term-persist-desc">Stop All Persistent Shells</button></div>'
                      : ''
                  }
                </div>
              </div>
            </div>
            <div class="field">
              <label for="set-term-max">Max Concurrent Sessions</label>
              <input id="set-term-max" type="number" min="1" max="32" data-autosave-key="maxSessions" value="${state.maxSessions}" />
              <div class="field-desc">Maximum number of simultaneous terminal sessions (1–32).</div>
            </div>
          </div>
          ${renderOpenApiToggleHtml({
            serviceId: 'terminal',
            enableOpenApi: Boolean(state.enableOpenApi),
            openApiUrl: state.urls?.openApiUrl ?? null,
            useAutosaveKey: true,
          })}
          ${renderToolsetProfileControlHtml({ serviceId: 'terminal', currentProfile: /** @type {any} */ (state).toolsetProfile || /** @type {any} */ (state.settings)?.services?.terminal?.toolsetProfile, disabled: effectiveRo })}
          ${renderToolTogglesHtml(
            state.registeredTools ?? [],
            state.disabledTools ?? [],
            effectiveRo,
            [],
            [
              { key: 'read', label: 'Read' },
              { key: 'write', label: 'Write' },
            ],
            {
              globalReadOnly: Boolean(state.globalReadOnly),
              descriptions: TOOL_LAYMAN_DESCRIPTIONS,
            }
          )}
        </div>
      </details>
    </div>

    <div id="sec-terminal-presets" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-terminal-presets"${sectionOpenAttr(collapsed, 'sec-terminal-presets')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Command Presets (${presets.length})</span>
        </summary>
        <div class="sec-body">
          ${presetsHtml}
          ${renderPresetRunFeedbackHtml()}
          <form class="row mt-10" id="terminal-preset-form" novalidate>
            <input type="text" id="preset-name" aria-label="Preset name" placeholder="Preset name (e.g. test)" data-no-autosave="true" />
            <input type="text" id="preset-cmd" aria-label="Preset command" placeholder="Command (e.g. npm test)" data-no-autosave="true" />
            <button type="button" class="btn" data-action="add-preset" data-tooltip="Add this command preset to the allowlist.">Add</button>
            <button type="button" class="btn primary" data-action="open-preset-wizard" data-tooltip="Open the step-by-step Guided Command Preset Wizard (supports multi-line sequences and testing).">Guided Wizard</button>
          </form>
          ${renderPresetWizardModalHtml({ modalId: 'terminal-preset-wizard', mode: 'terminal' })}
          <script type="application/json" id="terminal-presets-data">${JSON.stringify(presets).replace(/</g, '\\u003c')}</script>
        </div>
      </details>
    </div>

    <div id="sec-terminal-sessions" class="card section">
      <details class="sec-details" data-section-id="sec-terminal-sessions"${sectionOpenAttr(collapsed, 'sec-terminal-sessions')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Terminal Sessions (${state.sessions.length})</span>
        </summary>
        <div class="sec-body">${sessionsHtml}</div>
      </details>
    </div>

    <div id="sec-terminal-live" class="card section" data-idiomorph-ignore>
      <details class="sec-details" data-section-id="sec-terminal-live"${sectionOpenAttr(collapsed, 'sec-terminal-live')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Live Terminal</span>
        </summary>
        <div class="sec-body xterm-panel">
          <div class="xterm-toolbar">
            <label for="xterm-session-select">Session:</label>
            <select id="xterm-session-select">
              ${(() => {
                const alive = state.sessions.filter((s) => s.alive);
                return alive.length === 0
                  ? '<option value="">No active sessions</option>'
                  : alive
                      .map(
                        (s) =>
                          `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} (${escapeHtml(s.shell)})</option>`
                      )
                      .join('');
              })()}
            </select>
            <span id="xterm-conn-status" class="muted" role="status" aria-live="polite">Idle</span>
            <button type="button" id="xterm-btn-reconnect" class="btn btn-sm" title="Reconnect stream">Reconnect</button>
            <button type="button" id="xterm-btn-ctrlc" class="btn btn-sm" title="Send Ctrl+C (SIGINT)">Ctrl+C</button>
            <button type="button" id="xterm-btn-export-txt" class="btn btn-sm" title="Export transcript as plain text">Export .txt</button>
            <button type="button" id="xterm-btn-export-cast" class="btn btn-sm" title="Export transcript as asciicast v2">Export .cast</button>
            <div class="xterm-search">
              <input type="search" id="xterm-search-input" placeholder="Find in terminal…" aria-label="Search terminal output" data-no-autosave="true" />
              <button type="button" id="xterm-search-prev" class="btn btn-icon" data-tooltip="Previous match (Shift+Enter)" aria-label="Previous match">${ICONS.chevronUp}</button>
              <button type="button" id="xterm-search-next" class="btn btn-icon" data-tooltip="Next match (Enter)" aria-label="Next match">${ICONS.chevronDown}</button>
              <button type="button" id="xterm-search-clear" class="btn btn-icon" data-tooltip="Clear search (Esc)" aria-label="Clear search">${ICONS.x}</button>
            </div>
          </div>
          <div id="xterm-mount" class="xterm-container" aria-label="Live interactive terminal"></div>
          <div id="term-host-metrics" class="terminal-metrics-strip">CPU — · Memory — · Disk — · Load —</div>
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'terminal',
      sectionId: 'sec-terminal-agent',
      enabledLabel: 'Enable Terminal Task Agent Tools',
      enabledDesc:
        'Enables terminal_run_task, terminal_watch_until, and terminal_diagnose_failure when an AI provider is ready.',
      taskAgent: state.taskAgent,
      agentProbe: state.agent,
      collapsed,
    })}

    ${renderAuditSection({
      serviceId: 'terminal',
      sectionId: 'sec-terminal-audit',
      collapsedMap: collapsed,
      auditEntries: state.audit ?? [],
    })}
  `;

  const scriptHtml = renderServiceClientScript({
    serviceId: 'terminal',
    serviceLabel: 'Local Terminal',
    snippetServerName: 'local-terminal',
    settingsEndpoint: '/api/terminal/settings',
    disabledTools: state.disabledTools ?? [],
    auditEntries: state.audit ?? [],
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-terminal-telemetry',
      'sec-terminal-security',
      'sec-terminal-presets',
      'sec-terminal-sessions',
      'sec-terminal-agent',
      'sec-terminal-audit',
    ],
    helperJs: `
      document.addEventListener('submit', (ev) => {
        const form = ev.target;
        if (form instanceof HTMLFormElement && form.id === 'terminal-preset-form') {
          ev.preventDefault();
          const btn = form.querySelector('[data-action="add-preset"]');
          if (btn instanceof HTMLButtonElement && !btn.disabled) btn.click();
        }
      });
      ${renderPresetEditorClientJs({
        presetsDataElId: 'terminal-presets-data',
        presetsEndpoint: '/api/terminal/presets',
        runEndpoint: '/api/terminal/presets/run',
        refreshFnName: 'refreshView',
        includeMount: false,
        presetsSectionId: 'sec-terminal-presets',
      })}
      ${renderPresetWizardClientJs({
        modalId: 'terminal-preset-wizard',
        presetsDataElId: 'terminal-presets-data',
        presetsEndpoint: '/api/terminal/presets',
        testEndpoint: '/api/terminal/presets/test',
        refreshFnName: 'refreshView',
        presetsSectionId: 'sec-terminal-presets',
        mode: 'terminal',
      })}
    `,
    extraActionsJs: `
      if (await handlePresetAction(action, btn)) return;
      if (action === 'kill-session') {
        const sid = btn.getAttribute('data-sid');
        if (!sid) return;
        const confirmed = await window.lmcpConfirm({
          title: 'End Terminal Session',
          message: 'End active terminal session "' + sid + '"?',
          details: 'Any running process inside this terminal session will be stopped immediately.',
          confirmLabel: 'End Session',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/terminal/sessions/kill', { sessionId: sid });
          if (typeof window.showToast === 'function') window.showToast('Session terminated');
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
    `,
  });

  return renderDashboardShell({
    title: 'Local Terminal',
    activeId: 'terminal',
    navItems,
    extraStylesheets: [getVersionedAssetUrl('/assets/xterm.css')],
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'terminal'),
    paused: Boolean(state.proxy?.paused),
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
    bodyHtml,
    scriptHtml:
      scriptHtml +
      renderTaskAgentClientScript({
        serviceId: 'terminal',
        sectionId: 'sec-terminal-agent',
        taskAgent: state.taskAgent,
        agentProbe: state.agent,
      }) +
      `<script src="${getVersionedAssetUrl('/assets/xterm.bundle.js')}"></script><script>
(() => {
  let term = null;
  let fitAddon = null;
  let searchAddon = null;
  let webglAddon = null;
  let resizeObserver = null;
  let fitTimer = null;
  let fitRaf = null;
  let resizePostTimer = null;
  let lastResizeSent = '';
  let inputFlushTimer = null;
  let inputBuffer = '';
  let inputBufferSid = '';
  let inputChain = Promise.resolve();
  let inputErrToastAt = 0;
  let es = null;
  let activeSid = '';
  let rawTranscript = '';
  const MAX_RAW_TRANSCRIPT = 262144;
  let metricsTimer = null;
  let metricsInFlight = false;

  function openSafeWebLink(_ev, uri) {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      window.open(parsed.href, '_blank', 'noopener,noreferrer');
    } catch {
      // Ignore malformed URLs.
    }
  }

  function isLiveSectionVisible(mountEl) {
    if (!mountEl || mountEl.offsetParent === null) return false;
    if (mountEl.clientWidth === 0 || mountEl.clientHeight === 0) return false;
    const details = document.querySelector('#sec-terminal-live details.sec-details');
    if (details instanceof HTMLDetailsElement && !details.open) return false;
    return true;
  }

  function safeFit() {
    if (!fitAddon || !term) return;
    const mountEl = document.getElementById('xterm-mount');
    if (!isLiveSectionVisible(mountEl)) return;
    try {
      fitAddon.fit();
    } catch {
      // Ignore fit errors when container is collapsed.
    }
  }

  function scheduleSafeFit() {
    if (fitTimer) clearTimeout(fitTimer);
    if (fitRaf) {
      cancelAnimationFrame(fitRaf);
      fitRaf = null;
    }
    fitTimer = setTimeout(() => {
      fitTimer = null;
      fitRaf = requestAnimationFrame(() => {
        fitRaf = null;
        safeFit();
      });
    }, 100);
  }

  function flushInputBuffer() {
    if (inputFlushTimer) {
      clearTimeout(inputFlushTimer);
      inputFlushTimer = null;
    }
    if (!inputBuffer || !inputBufferSid) return;
    const chunk = inputBuffer;
    const sid = inputBufferSid;
    inputBuffer = '';
    inputBufferSid = '';
    inputChain = inputChain
      .then(() => {
        if (sid !== activeSid) return;
        return window.lmcpPostJson('/api/terminal/input', { id: sid, data: chunk });
      })
      .catch((err) => {
        const now = Date.now();
        if (now - inputErrToastAt > 3000 && typeof window.showToast === 'function') {
          inputErrToastAt = now;
          window.showToast(
            'Terminal input failed: ' + (err && err.message ? err.message : String(err)),
            { type: 'error' }
          );
        }
      });
  }

  function connectSession(sid) {
    flushInputBuffer();
    if (es) { es.close(); es = null; }
    if (resizePostTimer) { clearTimeout(resizePostTimer); resizePostTimer = null; }
    lastResizeSent = '';
    activeSid = sid || '';
    rawTranscript = '';
    const statusEl = document.getElementById('xterm-conn-status');
    const mountEl = document.getElementById('xterm-mount');
    if (!mountEl) return;
    if (!sid) {
      if (term) {
        try { term.reset(); } catch {}
      }
      if (statusEl) statusEl.textContent = 'No session selected';
      return;
    }
    const lib = window.LmcpXterm;
    if (!lib || !lib.Terminal) {
      if (statusEl) statusEl.textContent = 'xterm bundle unavailable';
      return;
    }
    if (!term) {
      term = new lib.Terminal({ convertEol: true, fontSize: 13, theme: { background: '#020617' } });
      if (lib.FitAddon) {
        fitAddon = new lib.FitAddon();
        term.loadAddon(fitAddon);
      }
      if (lib.SearchAddon) {
        searchAddon = new lib.SearchAddon();
        term.loadAddon(searchAddon);
      }
      if (lib.WebLinksAddon) {
        term.loadAddon(new lib.WebLinksAddon(openSafeWebLink));
      }
      mountEl.innerHTML = '';
      term.open(mountEl);
      if (lib.WebglAddon) {
        try {
          webglAddon = new lib.WebglAddon();
          if (typeof webglAddon.onContextLoss === 'function') {
            webglAddon.onContextLoss(() => {
              try { webglAddon?.dispose(); } catch {}
              webglAddon = null;
            });
          }
          term.loadAddon(webglAddon);
        } catch {
          webglAddon = null;
        }
      }
      safeFit();
      if (typeof ResizeObserver === 'function' && !resizeObserver) {
        resizeObserver = new ResizeObserver(() => scheduleSafeFit());
        resizeObserver.observe(mountEl);
      }
      const liveDetails = document.querySelector('#sec-terminal-live details.sec-details');
      if (liveDetails && !liveDetails.dataset.fitBound) {
        liveDetails.dataset.fitBound = '1';
        liveDetails.addEventListener('toggle', () => {
          if (liveDetails instanceof HTMLDetailsElement && liveDetails.open) {
            scheduleSafeFit();
            void refreshHostMetrics();
          }
        });
      }
      term.onData((data) => {
        const currentSid = activeSid;
        if (!currentSid || !data) return;
        if (inputBufferSid && inputBufferSid !== currentSid) {
          flushInputBuffer();
        }
        inputBufferSid = currentSid;
        inputBuffer += data;
        if (!inputFlushTimer) {
          inputFlushTimer = setTimeout(flushInputBuffer, 16);
        }
      });
      term.onResize((sz) => {
        const currentSid = activeSid;
        if (!currentSid) return;
        const key = currentSid + ':' + sz.cols + 'x' + sz.rows;
        if (key === lastResizeSent) return;
        if (resizePostTimer) clearTimeout(resizePostTimer);
        resizePostTimer = setTimeout(() => {
          resizePostTimer = null;
          if (currentSid !== activeSid) return;
          lastResizeSent = key;
          window.lmcpPostJson('/api/terminal/resize', { id: currentSid, cols: sz.cols, rows: sz.rows }).catch(() => {});
        }, 120);
      });
    } else {
      term.reset();
    }
    const localSid = sid;
    const localEs = new EventSource('/api/terminal/stream?id=' + encodeURIComponent(localSid));
    es = localEs;
    if (statusEl) statusEl.textContent = 'Connecting: ' + localSid;
    localEs.onopen = () => {
      if (es !== localEs || activeSid !== localSid) return;
      if (statusEl) statusEl.textContent = 'Connected: ' + localSid;
    };
    localEs.addEventListener('data', (ev) => {
      if (es !== localEs || activeSid !== localSid) return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg && typeof msg.chunk === 'string') {
          rawTranscript += msg.chunk;
          if (rawTranscript.length > MAX_RAW_TRANSCRIPT) {
            rawTranscript = rawTranscript.slice(rawTranscript.length - MAX_RAW_TRANSCRIPT);
          }
          if (term) term.write(msg.chunk);
        }
      } catch {}
    });
    localEs.onerror = () => {
      if (es !== localEs || activeSid !== localSid) return;
      if (statusEl) statusEl.textContent = 'Disconnected';
    };
  }

  function disposeResources() {
    if (inputFlushTimer) { clearTimeout(inputFlushTimer); inputFlushTimer = null; }
    inputBuffer = '';
    inputBufferSid = '';
    if (fitTimer) { clearTimeout(fitTimer); fitTimer = null; }
    if (fitRaf) { cancelAnimationFrame(fitRaf); fitRaf = null; }
    if (resizePostTimer) { clearTimeout(resizePostTimer); resizePostTimer = null; }
    if (es) {
      try { es.close(); } catch {}
      es = null;
    }
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch {}
      resizeObserver = null;
    }
    if (metricsTimer) {
      clearInterval(metricsTimer);
      metricsTimer = null;
    }
    if (webglAddon) {
      try { webglAddon.dispose(); } catch {}
      webglAddon = null;
    }
    if (term) {
      try { term.dispose(); } catch {}
      term = null;
    }
    fitAddon = null;
    searchAddon = null;
  }

  window.addEventListener('pagehide', disposeResources);

  function bindSearchControls() {
    const input = document.getElementById('xterm-search-input');
    const prevBtn = document.getElementById('xterm-search-prev');
    const nextBtn = document.getElementById('xterm-search-next');
    const clearBtn = document.getElementById('xterm-search-clear');
    if (input instanceof HTMLInputElement && !input.dataset.bound) {
      input.dataset.bound = '1';
      const runFind = (dir) => {
        if (!searchAddon) return;
        const q = input.value;
        if (!q) {
          if (typeof searchAddon.clearDecorations === 'function') searchAddon.clearDecorations();
          return;
        }
        if (dir === 'prev') searchAddon.findPrevious(q);
        else searchAddon.findNext(q);
      };
      input.addEventListener('input', () => runFind('next'));
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          runFind(ev.shiftKey ? 'prev' : 'next');
        } else if (ev.key === 'Escape') {
          input.value = '';
          if (searchAddon && typeof searchAddon.clearDecorations === 'function') searchAddon.clearDecorations();
          term?.focus();
        }
      });
      if (prevBtn && !prevBtn.dataset.bound) {
        prevBtn.dataset.bound = '1';
        prevBtn.addEventListener('click', () => runFind('prev'));
      }
      if (nextBtn && !nextBtn.dataset.bound) {
        nextBtn.dataset.bound = '1';
        nextBtn.addEventListener('click', () => runFind('next'));
      }
      if (clearBtn && !clearBtn.dataset.bound) {
        clearBtn.dataset.bound = '1';
        clearBtn.addEventListener('click', () => {
          input.value = '';
          if (searchAddon && typeof searchAddon.clearDecorations === 'function') searchAddon.clearDecorations();
          term?.focus();
        });
      }
    }
  }

  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') {
      const liveSec = document.getElementById('sec-terminal-live');
      if (liveSec && liveSec.contains(document.activeElement)) {
        const input = document.getElementById('xterm-search-input');
        if (input instanceof HTMLInputElement) {
          ev.preventDefault();
          input.focus();
          input.select();
        }
      }
    }
  });

  function syncSessionDropdown() {
    const sel = document.getElementById('xterm-session-select');
    if (!(sel instanceof HTMLSelectElement)) return;
    const rows = Array.from(document.querySelectorAll('#sec-terminal-sessions [data-action="kill-session"][data-sid]'));
    const nextSessions = rows
      .map((b) => {
        const sid = b.getAttribute('data-sid') || '';
        const tr = b.closest('tr');
        const shellCell = tr && tr.children && tr.children[1] ? (tr.children[1].textContent || '').trim() : '';
        return { id: sid, shell: shellCell };
      })
      .filter((s) => Boolean(s.id));
    const nextIds = nextSessions.map((s) => s.id);
    const prevVal = sel.value || activeSid;
    const existingSig = Array.from(sel.options)
      .filter((o) => Boolean(o.value))
      .map((o) => o.value + '|' + (o.textContent || ''))
      .join(',');
    const nextSig = nextSessions
      .map((s) => s.id + '|' + (s.shell ? s.id + ' (' + s.shell + ')' : s.id))
      .join(',');
    if (nextSig !== existingSig) {
      sel.innerHTML = '';
      if (nextSessions.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No active sessions';
        sel.appendChild(opt);
      } else {
        for (const s of nextSessions) {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = s.shell ? s.id + ' (' + s.shell + ')' : s.id;
          sel.appendChild(opt);
        }
      }
      if (prevVal && nextIds.includes(prevVal)) sel.value = prevVal;
    }
  }

  function downloadTranscript(ext) {
    const sid = activeSid || 'session';
    const lib = window.LmcpXterm;
    const filename =
      lib && typeof lib.sanitizeExportFilename === 'function'
        ? lib.sanitizeExportFilename(sid, ext)
        : 'terminal-' + sid.replace(/[^a-zA-Z0-9._-]+/g, '-') + '.' + (ext === 'cast' ? 'cast' : 'txt');
    let payload = '';
    if (ext === 'cast') {
      const width = term && typeof term.cols === 'number' ? term.cols : 120;
      const height = term && typeof term.rows === 'number' ? term.rows : 30;
      if (lib && typeof lib.formatAsciicastV2 === 'function') {
        payload = lib.formatAsciicastV2(rawTranscript, { sessionId: sid, width, height });
      } else {
        const header = JSON.stringify({
          version: 2,
          width,
          height,
          timestamp: Math.floor(Date.now() / 1000),
          title: 'local-terminal:' + sid,
        });
        payload = header + '\\n' + JSON.stringify([0.0, 'o', rawTranscript]) + '\\n';
      }
    } else {
      const bufText =
        lib && typeof lib.extractTerminalBufferText === 'function' ? lib.extractTerminalBufferText(term) : '';
      payload = bufText || rawTranscript;
    }
    const blob = new Blob([payload], { type: ext === 'cast' ? 'application/x-asciicast' : 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function bindToolbarActions() {
    const reconnectBtn = document.getElementById('xterm-btn-reconnect');
    if (reconnectBtn && !reconnectBtn.dataset.bound) {
      reconnectBtn.dataset.bound = '1';
      reconnectBtn.addEventListener('click', () => {
        const sel = document.getElementById('xterm-session-select');
        const sid = activeSid || (sel instanceof HTMLSelectElement ? sel.value : '');
        if (sid) connectSession(sid);
      });
    }
    const ctrlCBtn = document.getElementById('xterm-btn-ctrlc');
    if (ctrlCBtn && !ctrlCBtn.dataset.bound) {
      ctrlCBtn.dataset.bound = '1';
      ctrlCBtn.addEventListener('click', () => {
        if (!activeSid) return;
        window.lmcpPostJson('/api/terminal/input', { id: activeSid, data: '\\x03' }).catch((err) => {
          if (typeof window.showToast === 'function') {
            window.showToast('Ctrl+C failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        });
      });
    }
    const exportTxtBtn = document.getElementById('xterm-btn-export-txt');
    if (exportTxtBtn && !exportTxtBtn.dataset.bound) {
      exportTxtBtn.dataset.bound = '1';
      exportTxtBtn.addEventListener('click', () => downloadTranscript('txt'));
    }
    const exportCastBtn = document.getElementById('xterm-btn-export-cast');
    if (exportCastBtn && !exportCastBtn.dataset.bound) {
      exportCastBtn.dataset.bound = '1';
      exportCastBtn.addEventListener('click', () => downloadTranscript('cast'));
    }
  }

  function initXtermPanel() {
    bindSearchControls();
    bindToolbarActions();
    const sel = document.getElementById('xterm-session-select');
    if (!sel) return;
    syncSessionDropdown();
    if (!sel.dataset.bound) {
      sel.dataset.bound = '1';
      sel.addEventListener('change', () => connectSession(sel.value));
    }
    if (sel.value && sel.value !== activeSid) {
      connectSession(sel.value);
    } else if (!sel.value && activeSid) {
      connectSession('');
    }
  }

  document.addEventListener('click', async (ev) => {
    const target = ev.target;
    const btn = target && target.closest ? target.closest('#btn-term-stop-persistent') : null;
    if (!(btn instanceof HTMLButtonElement)) return;
    const ok = await window.lmcpConfirm({
      title: 'Stop All Persistent Shells?',
      message: 'Terminate all persistent terminal sessions hosted by the detached supervisor?',
      details: 'Any processes running inside persistent shells will be stopped immediately.',
      confirmLabel: 'Stop All',
      danger: true,
    });
    if (!ok) return;
    btn.disabled = true;
    try {
      await window.lmcpPostJson('/api/terminal/persistent/stop-all', {});
      if (typeof window.showToast === 'function') window.showToast('All persistent shells stopped', { type: 'success' });
      if (typeof window.lmcpRefreshView === 'function') {
        await window.lmcpRefreshView();
      } else {
        window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
      }
    } catch (err) {
      if (typeof window.showToast === 'function') {
        window.showToast('Error: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
      }
    } finally {
      btn.disabled = false;
    }
  });

  document.addEventListener('change', async (ev) => {
    const el = ev.target;
    if (!(el instanceof HTMLInputElement) || el.id !== 'set-term-approval') return;
    const skipApproval = el.checked;
    if (skipApproval) {
      const ok = await window.lmcpConfirm({
        title: 'Skip Terminal Approval Prompts?',
        message: 'AI clients will be able to create terminal sessions and run commands without asking for your approval first.',
        confirmLabel: 'Skip Approvals',
        danger: true,
      });
      if (!ok) {
        el.checked = false;
        return;
      }
    }
    await window.lmcpWithButtonLock(el, async () => {
      try {
        await window.lmcpPostJson('/api/terminal/settings', { approvalRequired: !skipApproval });
        const field = el.closest('.toggle-field');
        if (field) {
          field.classList.toggle('danger-state', skipApproval);
          const titleEl = field.querySelector('.toggle-title');
          if (titleEl) {
            titleEl.textContent = skipApproval ? 'Skip Approval Prompts (ON — Auto-Run)' : 'Skip Approval Prompts';
          }
        }
        window.showToast(skipApproval ? 'Terminal approval prompts disabled' : 'Terminal approval prompts enabled');
        window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
      } catch (err) {
        el.checked = !skipApproval;
        window.showToast(err instanceof Error ? err.message : String(err), { type: 'error' });
      }
    });
  });
  function fmtGb(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 GB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }
  async function refreshHostMetrics() {
    if (metricsInFlight || document.visibilityState !== 'visible') return;
    const liveDetails = document.querySelector('#sec-terminal-live details.sec-details');
    if (liveDetails instanceof HTMLDetailsElement && !liveDetails.open) return;
    const strip = document.getElementById('term-host-metrics');
    if (!strip) return;
    metricsInFlight = true;
    try {
      const opts = { credentials: 'same-origin', cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        opts.signal = AbortSignal.timeout(5000);
      }
      const res = await fetch('/api/terminal/host-metrics', opts);
      if (!res.ok) return;
      const d = await res.json();
      const cpu = Number.isFinite(d.cpuPct) ? d.cpuPct.toFixed(0) + '%' : '—';
      const mem =
        Number.isFinite(d.memUsedBytes) && Number.isFinite(d.memTotalBytes)
          ? fmtGb(d.memUsedBytes) + ' / ' + fmtGb(d.memTotalBytes)
          : '—';
      const disk = typeof d.diskUsedPct === 'number' ? d.diskUsedPct.toFixed(0) + '%' : '—';
      const load = Array.isArray(d.loadAvg) && Number.isFinite(d.loadAvg[0]) ? d.loadAvg[0].toFixed(2) : '—';
      strip.textContent = 'CPU ' + cpu + ' · Memory ' + mem + ' · Disk ' + disk + ' · Load ' + load;
    } catch {
      // Ignore transient polling errors.
    } finally {
      metricsInFlight = false;
    }
  }
  function startMetricsPolling() {
    if (metricsTimer) clearInterval(metricsTimer);
    void refreshHostMetrics();
    metricsTimer = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshHostMetrics();
    }, 5000);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshHostMetrics();
  });
  startMetricsPolling();

  initXtermPanel();
  window.addEventListener('lmcp:view-refreshed', initXtermPanel);})();
</script>`,
  });
}
