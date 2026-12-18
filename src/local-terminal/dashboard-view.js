// @ts-check
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderExtraToolsCardHtml,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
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
 * Renders the `Local Terminal` dashboard view (`/terminal`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   sessions: import('./pty-manager.js').TerminalSessionInfo[],
 *   readOnly: boolean,
 *   globalReadOnly?: boolean,
 *   approvalRequired: boolean,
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
  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const aliveCount = state.sessions.filter((s) => s.alive).length;
  const availableCount = (state.availableTools ?? state.registeredTools ?? []).length;
  const tel = state.telemetry ?? {};
  const idleMinutes = Math.max(1, Math.round((state.idleTimeoutMs ?? 15 * 60_000) / 60_000));

  const presets = Array.isArray(state.presets) ? state.presets : [];
  const presetsHtml =
    presets.length === 0
      ? '<p class="muted">No command presets configured. Add a safe preset below.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th class="col-md">Name</th><th class="col-lg">Command</th><th class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${presets
              .map(
                (p, idx) => `<tr>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="name" title="Click to edit">${escapeHtml(p.name)}</button></td>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="command" title="Click to edit">${escapeHtml([p.command, ...(p.args ?? [])].join(' '))}</button></td>
                  <td class="text-right nowrap"><button type="button" class="btn primary" data-action="run-preset" data-index="${idx}" data-tooltip="Run this command preset.">Run</button> <button type="button" class="btn danger" data-action="delete-preset" data-index="${idx}">Remove</button></td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table></div>`;

  const sessionsHtml =
    state.sessions.length === 0
      ? '<p class="muted">No active terminal sessions.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th class="nowrap">ID</th><th class="col-sm">Shell</th><th class="col-lg">CWD</th><th class="col-md">Backend (PID)</th><th class="nowrap">Status</th><th class="text-right nowrap">Action</th></tr></thead>
          <tbody>${state.sessions
            .map(
              (s) =>
                `<tr><td class="mono">${escapeHtml(s.id)}</td><td class="mono">${escapeHtml(s.shell)}</td><td class="mono">${escapeHtml(s.cwd)}</td><td class="mono">${escapeHtml(s.backend)} (${s.pid ?? 'n/a'})</td><td>${s.alive ? '<span class="pill ok">ALIVE</span>' : `<span class="pill">EXITED (${s.exitCode ?? 0})</span>`}</td><td class="text-right"><button type="button" class="btn danger" data-action="kill-session" data-sid="${escapeHtml(s.id)}">Kill</button></td></tr>`
            )
            .join('')}</tbody>
        </table></div>`;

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
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric">${effectiveRo ? 'READ-ONLY' : state.approvalRequired ? 'GATED' : 'STANDARD'}</div>
              <div class="meta">Approval Prompts: ${state.approvalRequired ? 'ON' : 'OFF'} • Active Tools: ${availableCount}</div>
              <div class="controls">
                <button type="button" class="btn${effectiveRo ? ' warn' : ''}" data-action="toggle-readonly-btn" data-value="${state.readOnly ? 'false' : 'true'}"${state.globalReadOnly ? ' disabled title="Global Read-Only is ON on the Shared Dashboard."' : ' data-tooltip="Toggle Read-Only mode for Local Terminal (blocks create, write, and exec tools)."'}>Read-Only: ${effectiveRo ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric">${escapeHtml(termStatusText)}</div>
              <div class="controls">
                <button type="button" class="btn${termEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="terminal" data-enabled="${termEnabled ? 'false' : 'true'}">${termEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="terminal" data-mode="quick" data-tooltip="Reload Local Terminal handler without restarting the daemon.">Quick Restart</button>
                <button type="button" class="btn danger" data-action="restart-service" data-service="terminal" data-mode="full" data-tooltip="Fully stop and restart the Local Terminal service.">Full Restart</button>
              </div>
            </div>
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
                    <span class="switch"><input id="set-term-readonly" type="checkbox" data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''} /><span class="slider"></span></span>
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
                    <span class="switch"><input id="set-term-approval" type="checkbox" data-autosave-key="approvalRequired" data-autosave-invert="true" ${state.approvalRequired ? '' : 'checked'} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">When off (default), asks for your approval in the dashboard before creating terminal sessions or running commands.</div>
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
          ${renderToolTogglesHtml(state.registeredTools ?? [], state.disabledTools ?? [], effectiveRo)}
        </div>
      </details>
    </div>

    <div id="sec-terminal-presets" class="card section">
      <details class="sec-details" data-section-id="sec-terminal-presets"${sectionOpenAttr(collapsed, 'sec-terminal-presets')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Command Presets (${presets.length})</span>
        </summary>
        <div class="sec-body">
          ${presetsHtml}
          <div class="row mt-10">
            <input type="text" id="preset-name" aria-label="Preset name" placeholder="Preset name (e.g. test)" data-no-autosave="true" />
            <input type="text" id="preset-cmd" aria-label="Preset command" placeholder="Command (e.g. npm test)" data-no-autosave="true" />
            <button type="button" class="btn primary" data-action="add-preset" data-tooltip="Add this command preset to the allowlist.">Add Preset</button>
          </div>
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

    <div id="sec-terminal-live" class="card section">
      <details class="sec-details" data-section-id="sec-terminal-live"${sectionOpenAttr(collapsed, 'sec-terminal-live')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Live Terminal</span>
        </summary>
        <div class="sec-body xterm-panel">
          <div class="xterm-toolbar">
            <label for="xterm-session-select">Session:</label>
            <select id="xterm-session-select">
              ${state.sessions.length === 0 ? '<option value="">No active sessions</option>' : state.sessions.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} (${escapeHtml(s.shell)})</option>`).join('')}
            </select>
            <span id="xterm-conn-status" class="muted">Idle</span>
          </div>
          <div id="xterm-mount" class="xterm-container" aria-label="Live interactive terminal"></div>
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
    extraActionsJs: `
      function readCurrentPresets() {
        const el = document.getElementById('terminal-presets-data');
        if (!el || !el.textContent) return [];
        try {
          const parsed = JSON.parse(el.textContent);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      }
      if (action === 'add-preset') {
        const name = ((document.getElementById('preset-name') || {}).value || '').trim();
        const rawCommand = ((document.getElementById('preset-cmd') || {}).value || '').trim();
        const currentPresets = readCurrentPresets();
        try {
          if (!name || !rawCommand) throw new Error('Preset name and command are required');
          if (currentPresets.some((p) => String(p.name || '').trim().toLowerCase() === name.toLowerCase())) {
            throw new Error('Preset "' + name + '" already exists');
          }
          const parts = rawCommand.split(/\\s+/).filter(Boolean);
          const nextItem = {
            id: 'preset_' + Date.now().toString(36),
            name,
            command: parts[0],
            args: parts.slice(1),
          };
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          await window.lmcpPostJson('/api/terminal/presets', { presets: [...currentPresets, nextItem] });
          if (typeof window.showToast === 'function') window.showToast('Preset added', { type: 'success' });
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'edit-preset') {
        const cell = btn.parentElement;
        if (!cell || cell.querySelector('input')) return;
        const currentPresets = readCurrentPresets();
        const idx = Number(btn.getAttribute('data-index'));
        const field = btn.getAttribute('data-field') || '';
        const preset = currentPresets[idx];
        if (!preset || (field !== 'name' && field !== 'command')) return;
        const originalText = field === 'name'
          ? String(preset.name || '')
          : [preset.command, ...(preset.args || [])].join(' ');
        const input = document.createElement('input');
        input.type = 'text';
        input.value = originalText;
        input.className = 'mono';
        input.setAttribute('aria-label', 'Edit preset ' + field);
        input.setAttribute('data-no-autosave', 'true');
        btn.style.display = 'none';
        cell.appendChild(input);
        input.focus();
        input.select();
        let finished = false;
        const restore = () => {
          if (input.parentNode) input.remove();
          btn.style.display = '';
          btn.textContent = originalText;
          btn.focus();
        };
        const commit = async () => {
          if (finished) return;
          finished = true;
          const nextVal = input.value.trim();
          if (!nextVal || nextVal === originalText.trim()) {
            restore();
            return;
          }
          if (
            field === 'name' &&
            currentPresets.some((p, i) => i !== idx && String(p.name || '').trim().toLowerCase() === nextVal.toLowerCase())
          ) {
            if (typeof window.showToast === 'function') window.showToast('Error: Preset "' + nextVal + '" already exists', { type: 'error' });
            restore();
            return;
          }
          const updated = currentPresets.map((p, i) => {
            if (i !== idx) return p;
            if (field === 'name') return Object.assign({}, p, { name: nextVal });
            const parts = nextVal.split(/\\s+/).filter(Boolean);
            return Object.assign({}, p, { command: parts[0], args: parts.slice(1) });
          });
          try {
            await window.lmcpPostJson('/api/terminal/presets', { presets: updated });
            if (typeof window.showToast === 'function') window.showToast('Preset updated', { type: 'success' });
            await refreshView();
          } catch (saveErr) {
            if (typeof window.showToast === 'function') window.showToast('Error: ' + (saveErr && saveErr.message ? saveErr.message : String(saveErr)), { type: 'error' });
            restore();
          }
        };
        input.addEventListener('blur', commit);
        input.addEventListener('keydown', (kev) => {
          if (kev.key === 'Enter') {
            kev.preventDefault();
            input.blur();
          } else if (kev.key === 'Escape') {
            finished = true;
            restore();
          }
        });
        return;
      }
      if (action === 'run-preset') {
        const currentPresets = readCurrentPresets();
        const idx = Number(btn.getAttribute('data-index'));
        const preset = currentPresets[idx];
        if (!preset) return;
        const presetName = preset.name || ('#' + (idx + 1));
        const cmdLine = [preset.command, ...(preset.args || [])].join(' ');
        const confirmed = await window.lmcpConfirm({
          title: 'Run Command Preset',
          message: 'Run command preset "' + presetName + '"?',
          details: cmdLine,
          confirmLabel: 'Run',
          cancelLabel: 'Cancel',
        });
        if (!confirmed) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/terminal/presets/run', {
            presetId: preset.id || preset.name,
          });
          const out = String(res.result?.stdout || res.result?.stderr || '').trim().split(/\\r?\\n/).slice(-1)[0] || '';
          if (typeof window.showToast === 'function') {
            window.showToast('Ran preset "' + presetName + '"' + (out ? ': ' + out.slice(0, 120) : ''), { type: 'success' });
          }
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'delete-preset') {
        const currentPresets = readCurrentPresets();
        const idx = Number(btn.getAttribute('data-index'));
        const presetName = currentPresets[idx]?.name || ('#' + (idx + 1));
        const confirmed = await window.lmcpConfirm({
          title: 'Remove Command Preset',
          message: 'Remove command preset "' + presetName + '"?',
          confirmLabel: 'Remove',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const next = currentPresets.filter((_, i) => i !== idx);
          await window.lmcpPostJson('/api/terminal/presets', { presets: next });
          if (typeof window.showToast === 'function') window.showToast('Preset removed', { type: 'success' });
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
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
    title: 'Local Terminal',
    activeId: 'terminal',
    navItems,
    extraStylesheets: ['/assets/xterm.css'],
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'terminal'),
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml:
      scriptHtml +
      renderTaskAgentClientScript({
        serviceId: 'terminal',
        sectionId: 'sec-terminal-agent',
        taskAgent: state.taskAgent,
        agentProbe: state.agent,
      }) +
      `<script src="/assets/xterm.bundle.js"></script><script>
(() => {
  let term = null;
  let fitAddon = null;
  let es = null;
  let activeSid = '';

  function connectSession(sid) {
    if (es) { es.close(); es = null; }
    activeSid = sid || '';
    const statusEl = document.getElementById('xterm-conn-status');
    const mountEl = document.getElementById('xterm-mount');
    if (!mountEl) return;
    if (!sid) {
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
      mountEl.innerHTML = '';
      term.open(mountEl);
      if (fitAddon) fitAddon.fit();
      term.onData((data) => {
        if (!activeSid) return;
        fetch('/api/terminal/input', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: activeSid, data }),
        }).catch(() => {});
      });
      term.onResize((sz) => {
        if (!activeSid) return;
        fetch('/api/terminal/resize', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: activeSid, cols: sz.cols, rows: sz.rows }),
        }).catch(() => {});
      });
    } else {
      term.reset();
    }
    if (statusEl) statusEl.textContent = 'Connected: ' + sid;
    es = new EventSource('/api/terminal/stream?id=' + encodeURIComponent(sid));
    es.addEventListener('data', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg && typeof msg.chunk === 'string' && term) {
          term.write(msg.chunk);
        }
      } catch {}
    });
    es.onerror = () => {
      if (statusEl) statusEl.textContent = 'Disconnected';
    };
  }

  function syncSessionDropdown() {
    const sel = document.getElementById('xterm-session-select');
    if (!(sel instanceof HTMLSelectElement)) return;
    const rows = Array.from(document.querySelectorAll('#sec-terminal-sessions [data-action="kill-session"][data-sid]'));
    const nextIds = rows.map((b) => b.getAttribute('data-sid') || '').filter(Boolean);
    const prevVal = sel.value || activeSid;
    const existingIds = Array.from(sel.options).map((o) => o.value).filter(Boolean);
    if (nextIds.join(',') !== existingIds.join(',')) {
      sel.innerHTML = '';
      if (nextIds.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No active sessions';
        sel.appendChild(opt);
      } else {
        for (const sid of nextIds) {
          const opt = document.createElement('option');
          opt.value = sid;
          opt.textContent = sid;
          sel.appendChild(opt);
        }
      }
      if (prevVal && nextIds.includes(prevVal)) sel.value = prevVal;
    }
  }

  function initXtermPanel() {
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

  initXtermPanel();
  window.addEventListener('lmcp:view-refreshed', initXtermPanel);
})();
</script>`,
  });
}
