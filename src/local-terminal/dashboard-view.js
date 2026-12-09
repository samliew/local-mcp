// @ts-check
import { escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';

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
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   telemetry?: {
 *     totalRequests?: number,
 *     sessionsCreated?: number,
 *     commandsExecuted?: number,
 *     sampleCount?: number,
 *     p50Ms?: number,
 *     p95Ms?: number,
 *   },
 *   urls?: { localMcp?: string, publicMcp?: string | null },
 *   proxy?: { paused?: boolean },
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
      badge: s.state.toUpperCase(),
    })),
  ];

  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const tel = state.telemetry ?? {};
  const sessionsRows =
    state.sessions.length === 0
      ? '<tr><td colspan="6">No active terminal sessions.</td></tr>'
      : state.sessions
          .map(
            (s) =>
              `<tr><td><code>${escapeHtml(s.id)}</code></td><td>${escapeHtml(s.shell)}</td><td><code>${escapeHtml(s.cwd)}</code></td><td>${escapeHtml(s.backend)} (${s.pid ?? 'n/a'})</td><td>${s.alive ? '<span class="pill ok">ALIVE</span>' : `<span class="pill">EXITED (${s.exitCode ?? 0})</span>`}</td><td><button type="button" class="btn danger btn-kill-session" data-sid="${escapeHtml(s.id)}">Kill</button></td></tr>`
          )
          .join('');

  const auditRows =
    (state.audit ?? []).length === 0
      ? '<tr><td colspan="5">No Local Terminal tool calls recorded yet.</td></tr>'
      : (state.audit ?? [])
          .slice(0, 40)
          .map(
            (a) =>
              `<tr><td>${escapeHtml(String(a.timestamp ?? ''))}</td><td><code>${escapeHtml(String(a.toolName ?? ''))}</code></td><td>${escapeHtml(String(a.outcome ?? ''))}</td><td>${escapeHtml(String(a.durationMs ?? 0))} ms</td><td>${escapeHtml(String(a.note ?? a.argsSummary ?? ''))}</td></tr>`
          )
          .join('');

  const toolsHtml = (state.registeredTools ?? [])
    .map((t) => `<span class="pill">${escapeHtml(t.name)} <small>(${escapeHtml(t.category || 'read')})</small></span>`)
    .join(' ');

  const bodyHtml = `
    <div class="overview-grid">
      <div class="card overview-card">
        <h3>Security Posture</h3>
        <p><strong>Mode:</strong> ${effectiveRo ? '<span class="pill warn">Read-Only</span>' : '<span class="pill ok">Read / Execute</span>'}</p>
        <p><strong>Approval Queue:</strong> ${state.approvalRequired ? '<span class="pill ok">Required for writes</span>' : '<span class="pill">Off</span>'}</p>
        <p><strong>Active Sessions:</strong> ${state.sessions.filter((s) => s.alive).length} / ${state.maxSessions}</p>
      </div>
      <div class="card overview-card">
        <h3>MCP Endpoint</h3>
        <p><strong>Local:</strong> <code>${escapeHtml(state.urls?.localMcp ?? '/terminal/mcp')}</code></p>
        <p><strong>Public:</strong> <code>${escapeHtml(state.urls?.publicMcp ?? 'Tunnel off')}</code></p>
        <p><strong>Requests:</strong> ${tel.totalRequests ?? 0} (p50 ${tel.p50Ms ?? 0}ms, p95 ${tel.p95Ms ?? 0}ms)</p>
      </div>
    </div>

    <section class="card">
      <h2>Terminal Settings</h2>
      <div class="form-row">
        <label><input type="checkbox" id="term-ro" ${state.readOnly ? 'checked' : ''} /> Read-Only Mode (block create/write/exec)</label>
        <label><input type="checkbox" id="term-approval" ${state.approvalRequired ? 'checked' : ''} /> Require ApprovalQueue for create/write/exec</label>
        <label>Max Sessions <input type="number" id="term-max" min="1" max="32" value="${state.maxSessions}" /></label>
        <button type="button" id="btn-save-term" class="btn primary">Save</button>
      </div>
    </section>

    <section class="card">
      <h2>Active PTY Sessions</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Shell</th><th>CWD</th><th>Backend (PID)</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>${sessionsRows}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <h2>Registered Tools</h2>
      <div>${toolsHtml}</div>
    </section>

    <section class="card">
      <h2>Audit Log</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Time</th><th>Tool</th><th>Outcome</th><th>Duration</th><th>Details</th></tr></thead>
          <tbody>${auditRows}</tbody>
        </table>
      </div>
    </section>
  `;

  const scriptHtml = `<script>
  (() => {
    document.getElementById('btn-save-term')?.addEventListener('click', async () => {
      const readOnly = Boolean(document.getElementById('term-ro')?.checked);
      const approvalRequired = Boolean(document.getElementById('term-approval')?.checked);
      const maxSessions = Number(document.getElementById('term-max')?.value) || 8;
      await fetch('/api/terminal/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ readOnly, approvalRequired, maxSessions }),
      });
      location.reload();
    });
    document.querySelectorAll('.btn-kill-session').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sessionId = btn.getAttribute('data-sid');
        if (!sessionId) return;
        await fetch('/api/terminal/sessions/kill', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
        location.reload();
      });
    });
  })();
  </script>`;

  return renderDashboardShell({
    title: 'Local Terminal — Local MCP',
    activeId: 'terminal',
    navItems,
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml,
  });
}
