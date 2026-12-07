// @ts-check
import { escapeHtml, renderDashboardShell } from './dashboard-shell.js';

/**
 * Renders the Shared Settings & Multi-Service Overview view (`/`).
 *
 * @param {{
 *   services: import('./service-plugin.js').ServiceHealthStatus[],
 *   tunnel: import('./tunnel-manager.js').TunnelStatusSnapshot,
 *   linkMode: 'oauth' | 'token',
 *   keys: import('./keyring-store.js').PublicKeyringEntry[],
 *   pendingOAuth: import('./oauth-server.js').PendingAuthorization[],
 *   oauthClients: Array<import('./oauth-server.js').OAuthClientRecord & { activeTokens: number }>,
 * }} state
 * @returns {string}
 */
export function renderSharedDashboardView(state) {
  /** @type {import('./dashboard-shell.js').DashboardNavItem[]} */
  const navItems = [
    { id: 'shared', label: 'Local MCP (Shared)', href: '/' },
    ...state.services.map((s) => ({
      id: s.id,
      label: s.name,
      href: s.dashboardPath,
      badge: s.state.toUpperCase(),
    })),
  ];

  const serviceCardsHtml = state.services
    .map((s) => {
      const pillClass = s.state === 'running' ? 'ok' : s.state === 'error' ? 'err' : 'warn';
      return `<div class="card">
        <h2>
          <span>${escapeHtml(s.name)}</span>
          <span class="pill ${pillClass}">${escapeHtml(s.state.toUpperCase())}</span>
        </h2>
        <p class="muted">Endpoint: <span class="mono">${escapeHtml(s.routePrefix)}/mcp</span></p>
        <div class="row" style="margin-top:12px;">
          <a class="btn primary" href="${escapeHtml(s.dashboardPath)}">Open Dashboard</a>
          <button type="button" class="btn" onclick="restartService('${escapeHtml(s.id)}', 'quick')">Quick Restart</button>
          <button type="button" class="btn" onclick="restartService('${escapeHtml(s.id)}', 'full')">Full Restart</button>
          <button type="button" class="btn" onclick="toggleTray('${escapeHtml(s.id)}', ${s.trayEnabled ? 'false' : 'true'})">
            Tray: ${s.trayEnabled ? 'ON' : 'OFF'}
          </button>
        </div>
      </div>`;
    })
    .join('\n');

  const pendingOAuthHtml =
    state.pendingOAuth.length === 0
      ? '<p class="muted">No pending OAuth sign-in requests.</p>'
      : state.pendingOAuth
          .map(
            (
              p
            ) => `<div class="row" style="justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);">
              <div>
                <strong>${escapeHtml(p.clientName)}</strong>
                <span class="pill info mono">${escapeHtml(p.userCode)}</span>
                <div class="muted">Scopes: ${escapeHtml(p.requestedScopes.join(', '))}</div>
              </div>
              <div class="row">
                <button type="button" class="btn primary" onclick="decideOAuth('${escapeHtml(p.requestId)}', true)">Approve</button>
                <button type="button" class="btn danger" onclick="decideOAuth('${escapeHtml(p.requestId)}', false)">Deny</button>
              </div>
            </div>`
          )
          .join('\n');

  const keysRowsHtml = state.keys
    .map(
      (k) => `<tr>
        <td>${escapeHtml(k.name)} ${k.active ? '<span class="pill ok">ACTIVE</span>' : ''}</td>
        <td class="mono">${escapeHtml(k.fingerprint)}</td>
        <td>${escapeHtml(k.allowedServices ? k.allowedServices.join(', ') : 'All services')}</td>
        <td>
          <button type="button" class="btn" onclick="rotateKey('${escapeHtml(k.id)}')">Rotate</button>
        </td>
      </tr>`
    )
    .join('\n');

  const bodyHtml = `
    <section class="grid">
      ${serviceCardsHtml}
    </section>

    <section class="grid">
      <div class="card">
        <h2>Link &amp; Tunnel Settings</h2>
        <div class="row" style="margin-bottom:12px;">
          <label for="link-mode-select"><strong>Link Mode:</strong></label>
          <select id="link-mode-select" style="width:auto;" onchange="setLinkMode(this.value)">
            <option value="oauth"${state.linkMode === 'oauth' ? ' selected' : ''}>URL Only (OAuth 2.1)</option>
            <option value="token"${state.linkMode === 'token' ? ' selected' : ''}>URL + Token</option>
          </select>
        </div>
        <div class="row" style="margin-bottom:12px;">
          <label for="tunnel-select"><strong>Tunnel Provider:</strong></label>
          <select id="tunnel-select" style="width:auto;" onchange="setTunnelProvider(this.value)">
            <option value="tailscale"${state.tunnel.provider === 'tailscale' ? ' selected' : ''}>Tailscale Funnel (:443 /)</option>
            <option value="cloudflare-quick"${state.tunnel.provider === 'cloudflare-quick' ? ' selected' : ''}>Cloudflare Quick Tunnel</option>
            <option value="cloudflare-named"${state.tunnel.provider === 'cloudflare-named' ? ' selected' : ''}>Cloudflare Named Tunnel</option>
            <option value="none"${state.tunnel.provider === 'none' ? ' selected' : ''}>Off (Local-Only)</option>
          </select>
        </div>
        <p class="muted">Public Base URL: <span class="mono">${escapeHtml(state.tunnel.publicBaseUrl ?? 'Local-only')}</span></p>
      </div>

      <div class="card">
        <h2>Pending OAuth Approvals</h2>
        ${pendingOAuthHtml}
      </div>
    </section>

    <section class="card">
      <h2>
        <span>Master Keyring &amp; Approved OAuth Clients (${state.oauthClients.length})</span>
        <div class="row">
          <button type="button" class="btn" onclick="restartAll('quick')">Quick Restart All</button>
          <button type="button" class="btn danger" onclick="restartAll('full')">Full Restart All</button>
        </div>
      </h2>
      <table>
        <thead>
          <tr><th>Key Name</th><th>Fingerprint</th><th>Allowed Services</th><th>Actions</th></tr>
        </thead>
        <tbody>${keysRowsHtml}</tbody>
      </table>
    </section>
  `;

  const scriptHtml = `<script>
    async function postJson(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }
    async function restartService(id, mode) {
      await postJson('/api/services/' + encodeURIComponent(id) + '/restart', { mode });
      window.showToast('Restarted ' + id + ' (' + mode + ')');
      location.reload();
    }
    async function restartAll(mode) {
      await postJson('/api/services/restart-all', { mode });
      window.showToast('Restarted all services (' + mode + ')');
      location.reload();
    }
    async function toggleTray(id, enabled) {
      await postJson('/api/services/' + encodeURIComponent(id) + '/tray', { enabled });
      window.showToast('Updated tray for ' + id);
      location.reload();
    }
    async function setLinkMode(mode) {
      await postJson('/api/shared/settings', { linkMode: mode });
      window.showToast('Link mode updated to ' + mode);
    }
    async function setTunnelProvider(provider) {
      await postJson('/api/tunnel/provider', { provider });
      window.showToast('Tunnel switched to ' + provider);
      location.reload();
    }
    async function decideOAuth(requestId, approve) {
      await postJson('/api/oauth/pending/' + encodeURIComponent(requestId), { approve });
      window.showToast(approve ? 'OAuth approved' : 'OAuth denied');
      location.reload();
    }
    async function rotateKey(keyId) {
      await postJson('/api/keyring/rotate', { keyId });
      window.showToast('Master key rotated');
      location.reload();
    }
  </script>`;

  return renderDashboardShell({
    title: 'Shared Settings',
    activeId: 'shared',
    navItems,
    bodyHtml,
    scriptHtml,
  });
}
