// @ts-check
import { escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';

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
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   telemetry?: {
 *     totalRequests?: number,
 *     clipboardReads?: number,
 *     clipboardWrites?: number,
 *     screenshotsCaptured?: number,
 *     p50Ms?: number,
 *     p95Ms?: number,
 *   },
 *   urls?: { localMcp?: string, publicMcp?: string | null },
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

  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const tel = state.telemetry ?? {};
  const auditRows =
    (state.audit ?? []).length === 0
      ? '<tr><td colspan="5">No Local Desktop tool calls recorded yet.</td></tr>'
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
        <p><strong>Mode:</strong> ${effectiveRo ? '<span class="pill warn">Read-Only</span>' : '<span class="pill ok">Standard</span>'}</p>
        <p><strong>Screen Capture:</strong> ${state.allowScreenCapture ? '<span class="pill ok">Enabled</span>' : '<span class="pill">Disabled</span>'}</p>
        <p><strong>Clipboard Write:</strong> ${state.allowClipboardWrite ? '<span class="pill warn">Enabled</span>' : '<span class="pill ok">Blocked</span>'}</p>
      </div>
      <div class="card overview-card">
        <h3>MCP Endpoint</h3>
        <p><strong>Local:</strong> <code>${escapeHtml(state.urls?.localMcp ?? '/desktop/mcp')}</code></p>
        <p><strong>Public:</strong> <code>${escapeHtml(state.urls?.publicMcp ?? 'Tunnel off')}</code></p>
        <p><strong>Usage:</strong> ${tel.totalRequests ?? 0} calls (${tel.screenshotsCaptured ?? 0} captures, ${tel.clipboardReads ?? 0} reads)</p>
      </div>
    </div>

    <section class="card">
      <h2>Desktop Settings</h2>
      <div class="form-row">
        <label><input type="checkbox" id="desk-ro" ${state.readOnly ? 'checked' : ''} /> Read-Only Mode</label>
        <label><input type="checkbox" id="desk-screen" ${state.allowScreenCapture ? 'checked' : ''} /> Allow Screen Capture</label>
        <label><input type="checkbox" id="desk-clip-write" ${state.allowClipboardWrite ? 'checked' : ''} /> Allow Clipboard Write</label>
        <label>Max Width <input type="number" id="desk-width" min="320" max="3840" value="${state.maxImageWidth}" /></label>
        <label>JPEG Quality <input type="number" id="desk-quality" min="20" max="100" value="${state.imageQuality}" /></label>
        <button type="button" id="btn-save-desk" class="btn primary">Save</button>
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
    document.getElementById('btn-save-desk')?.addEventListener('click', async () => {
      const readOnly = Boolean(document.getElementById('desk-ro')?.checked);
      const allowScreenCapture = Boolean(document.getElementById('desk-screen')?.checked);
      const allowClipboardWrite = Boolean(document.getElementById('desk-clip-write')?.checked);
      const maxImageWidth = Number(document.getElementById('desk-width')?.value) || 1280;
      const imageQuality = Number(document.getElementById('desk-quality')?.value) || 80;
      await fetch('/api/desktop/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ readOnly, allowScreenCapture, allowClipboardWrite, maxImageWidth, imageQuality }),
      });
      location.reload();
    });
  })();
  </script>`;

  return renderDashboardShell({
    title: 'Local Desktop — Local MCP',
    activeId: 'desktop',
    navItems,
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml,
  });
}
