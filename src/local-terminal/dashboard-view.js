// @ts-check
import { escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderConnectionSection,
  renderReopenSetupButton,
  renderServiceClientScript,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';

/**
 * Renders the `Local Terminal` dashboard view (`/terminal`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   sessions: import('./pty-manager.js').TerminalSessionInfo[],
 *   readOnly: boolean,
 *   globalReadOnly?: boolean,
 *   approvalRequired: boolean,
 *   maxSessions: number,
 *   idleTimeoutMs?: number,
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
 *     sessionsCreated?: number,
 *     commandsExecuted?: number,
 *     sampleCount?: number,
 *     p50Ms?: number,
 *     p95Ms?: number,
 *     topTools?: Array<{ tool: string, count: number }>,
 *   },
 *   urls?: { localMcp?: string, publicMcp?: string | null, publicSse?: string | null },
 *   proxy?: { paused?: boolean },
 *   taskAgent?: import('../shared/settings-store.js').TaskAgentSettings,
 *   agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null,
 * }} state
 * @returns {string}
 */
export function renderTerminalDashboardView(state) {
  /** @type {import('../shared/dashboard-shell.js').DashboardNavItem[]} */
  const navItems = [
    { id: 'shared', label: 'Local MCP (Shared)', href: '/' },
    ...state.services.map((s) => ({
      id: s.id,
      label: s.name,
      href: s.dashboardPath,
      badge: state.proxy?.paused ? 'STOPPED' : s.enabled === false ? 'DISABLED' : s.state.toUpperCase(),
    })),
  ];

  const collapsed = state.settings?.dashboardCollapsedSections;
  const setupDismissed = Boolean(state.settings?.dashboardSetupDismissed);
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
  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const aliveCount = state.sessions.filter((s) => s.alive).length;
  const availableCount = (state.availableTools ?? state.registeredTools ?? []).length;
  const tel = state.telemetry ?? {};
  const publicUrl = state.urls?.publicMcp ?? null;
  const publicSseUrl = state.urls?.publicSse ?? null;
  const localUrl = state.urls?.localMcp ?? '/terminal/mcp';
  const idleMinutes = Math.max(1, Math.round((state.idleTimeoutMs ?? 15 * 60_000) / 60_000));

  const sessionsHtml =
    state.sessions.length === 0
      ? '<p class="muted">No active PTY sessions.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th>ID</th><th>Shell</th><th>CWD</th><th>Backend (PID)</th><th>Status</th><th style="text-align:right;">Action</th></tr></thead>
          <tbody>${state.sessions
            .map(
              (s) =>
                `<tr><td class="mono">${escapeHtml(s.id)}</td><td class="mono">${escapeHtml(s.shell)}</td><td class="mono">${escapeHtml(s.cwd)}</td><td class="mono">${escapeHtml(s.backend)} (${s.pid ?? 'n/a'})</td><td>${s.alive ? '<span class="pill ok">ALIVE</span>' : `<span class="pill">EXITED (${s.exitCode ?? 0})</span>`}</td><td style="text-align:right;"><button type="button" class="btn danger" data-action="kill-session" data-sid="${escapeHtml(s.id)}">Kill</button></td></tr>`
            )
            .join('')}</tbody>
        </table></div>`;

  const bodyHtml = `
    ${renderSetupSection({
      subtitle:
        'Configure shell guardrails, connect your MCP client to <span class="mono">/terminal/mcp</span>, and monitor PTY sessions.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'terminal-security',
          title: '1. Review Security & Guardrails',
          descriptionHtml:
            'Keep <strong>Approval Queue</strong> or <strong>Read-Only Mode</strong> configured before exposing shell access.',
          href: '#sec-terminal-security',
          linkLabel: 'Guardrails',
          linkTooltip: 'Jump to Security & Guardrails.',
          autoDone: Boolean(state.readOnly || state.approvalRequired),
        },
        {
          id: 'terminal-connect',
          title: '2. Connect MCP Client',
          descriptionHtml:
            'Copy the <span class="mono">/terminal/mcp</span> connector URL into Claude, Cursor, or Antigravity.',
          href: '#sec-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Jump to Connection URLs and snippets.',
        },
        {
          id: 'terminal-sessions',
          title: '3. Monitor PTY Sessions',
          descriptionHtml:
            'Inspect active shells, working directories, and kill idle processes in <strong>Active PTY Sessions</strong>.',
          href: '#sec-terminal-sessions',
          linkLabel: 'View Sessions',
          linkTooltip: 'Jump to Active PTY Sessions.',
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
          <div class="grid" style="margin-bottom:0;">
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric">${effectiveRo ? 'READ-ONLY' : state.approvalRequired ? 'GATED' : 'STANDARD'}</div>
              <div class="meta">Approval Queue: ${state.approvalRequired ? 'ON' : 'OFF'} • Active Tools: ${availableCount}</div>
              <div class="controls">
                <button type="button" class="btn${effectiveRo ? ' warn' : ''}" data-action="toggle-readonly-btn" data-value="${state.readOnly ? 'false' : 'true'}"${state.globalReadOnly ? ' disabled title="Global Read-Only is ON on the Shared Dashboard."' : ' data-tooltip="Toggle Read-Only mode for Local Terminal (blocks create, write, and exec tools)."'}>Read-Only: ${effectiveRo ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric">${escapeHtml(termStatusText)}</div>
              <div class="meta">Endpoint: <span class="mono">/terminal/mcp</span></div>
              <div class="controls">
                <button type="button" class="btn${termEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="terminal" data-enabled="${termEnabled ? 'false' : 'true'}">${termEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="terminal" data-mode="quick">Quick Restart</button>
                <button type="button" class="btn" data-action="restart-service" data-service="terminal" data-mode="full">Full Restart</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Active PTY Sessions</h2>
              <div class="metric">${aliveCount} / ${state.maxSessions}</div>
              <div class="meta">${state.sessions.length - aliveCount} exited • Idle timeout: ${idleMinutes}m</div>
            </div>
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

    ${renderConnectionSection({
      serviceId: 'terminal',
      serviceLabel: 'Local Terminal',
      sectionId: 'sec-terminal-connector',
      collapsedMap: collapsed,
      publicUrl,
      publicSseUrl,
      localUrl,
      qrPublicTarget: 'terminalPublicMcp',
      qrLocalTarget: 'terminalLocalMcp',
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
                    <span class="switch"><input id="set-term-readonly" type="checkbox" data-autosave-key="readOnly" ${state.readOnly ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Blocks terminal_create, terminal_write, terminal_resize, terminal_kill, and terminal_exec.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field${state.approvalRequired ? '' : ' danger-state'}">
                  <label class="toggle-row" for="set-term-approval">
                    <span class="toggle-title">Disable Approval Queue${state.approvalRequired ? '' : ' (ON — Auto-Execute)'}</span>
                    <span class="switch"><input id="set-term-approval" type="checkbox" data-autosave-key="approvalRequired" data-autosave-invert="true" ${state.approvalRequired ? '' : 'checked'} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">When off (default), prompts the operator in the dashboard before creating PTY sessions or executing commands.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <label for="set-term-max">Max Concurrent Sessions</label>
              <input id="set-term-max" type="number" min="1" max="32" data-autosave-key="maxSessions" value="${state.maxSessions}" />
              <div class="field-desc">Upper bound on simultaneous PTY processes (1–32). Auto-saves on change.</div>
            </div>
          </div>
          ${renderToolTogglesHtml(state.registeredTools ?? [], state.disabledTools ?? [], effectiveRo)}
        </div>
      </details>
    </div>

    <div id="sec-terminal-sessions" class="card section">
      <details class="sec-details" data-section-id="sec-terminal-sessions"${sectionOpenAttr(collapsed, 'sec-terminal-sessions')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Active PTY Sessions (${state.sessions.length})</span>
        </summary>
        <div class="sec-body">${sessionsHtml}</div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'terminal',
      sectionId: 'sec-terminal-agent',
      enabledLabel: 'Enable Terminal Task Agent Tools',
      enabledDesc:
        'Exposes terminal_run_task, terminal_watch_until, and terminal_diagnose_failure when an LLM provider is ready.',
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
    publicUrl,
    publicSseUrl,
    localUrl,
    qrPublicTarget: 'terminalPublicMcp',
    qrLocalTarget: 'terminalLocalMcp',
    disabledTools: state.disabledTools ?? [],
    auditEntries: state.audit ?? [],
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-terminal-telemetry',
      'sec-terminal-security',
      'sec-terminal-sessions',
      'sec-terminal-agent',
      'sec-terminal-audit',
    ],
    extraActionsJs: `
      if (action === 'kill-session') {
        const sid = btn.getAttribute('data-sid');
        if (!sid) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/terminal/sessions/kill', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid }),
          });
          if (!r.ok) {
            if (typeof window.showToast === 'function') window.showToast('Error: HTTP ' + r.status, { type: 'error' });
            return;
          }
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
    title: 'Local Terminal — Local MCP',
    activeId: 'terminal',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed),
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml:
      scriptHtml +
      renderTaskAgentClientScript({
        serviceId: 'terminal',
        sectionId: 'sec-terminal-agent',
        taskAgent: state.taskAgent,
        agentProbe: state.agent,
      }),
  });
}
