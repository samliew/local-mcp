// @ts-check
import { escapeHtml, renderDashboardShell } from './dashboard-shell.js';

/**
 * Renders the Shared Settings & Multi-Service Overview view (`/`).
 *
 * @param {{
 *   settings?: {
 *     readOnlyMode?: boolean,
 *     notifyEnabled?: boolean,
 *     cloudflareHostname?: string,
 *     tunnelSecrets?: { cloudflareTokenConfigured?: boolean },
 *     linkMode?: 'oauth' | 'token',
 *   },
 *   services: import('./service-plugin.js').ServiceHealthStatus[],
 *   tunnel: import('./tunnel-manager.js').TunnelStatusSnapshot,
 *   linkMode: 'oauth' | 'token',
 *   keys: import('./keyring-store.js').PublicKeyringEntry[],
 *   pendingOAuth: import('./oauth-server.js').PendingAuthorization[],
 *   oauthClients: Array<import('./oauth-server.js').OAuthClientRecord & { activeTokens: number }>,
 *   urls?: Record<string, { oauthUrl?: string, tokenUrl?: string, localUrl?: string }>,
 *   startup?: { supported?: boolean, enabled?: boolean },
 *   proxy?: { paused?: boolean, totalRequests?: number },
 *   audit?: Array<Record<string, unknown>>,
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

  const isPaused = Boolean(state.proxy?.paused);
  const readOnlyMode = Boolean(state.settings?.readOnlyMode);
  const notifyEnabled = state.settings?.notifyEnabled !== false;
  const startupEnabled = Boolean(state.startup?.enabled);
  const startupSupported = Boolean(state.startup?.supported);
  const cfHostname = state.settings?.cloudflareHostname ?? '';

  const serviceCardsHtml = state.services
    .map((s) => {
      const pillClass = s.state === 'running' ? 'ok' : s.state === 'error' ? 'err' : 'warn';
      const urls = state.urls?.[s.id] ?? {};
      const activeUrl = state.linkMode === 'token' ? urls.tokenUrl || urls.oauthUrl || '' : urls.oauthUrl || '';
      const mcpConfigSnippet = activeUrl
        ? JSON.stringify({ mcpServers: { [`local-${s.id}`]: { type: 'http', url: activeUrl } } }, null, 2)
        : '';
      return `<div class="card" data-service-card="${escapeHtml(s.id)}">
        <h2>
          <span>${escapeHtml(s.name)}</span>
          <span class="pill ${pillClass}">${escapeHtml(s.state.toUpperCase())}</span>
        </h2>
        <p class="muted">Endpoint: <span class="mono">${escapeHtml(s.routePrefix)}/mcp</span></p>
        ${
          activeUrl
            ? `<div style="margin-top:8px;">
                <div class="muted">Connector URL (${escapeHtml(state.linkMode.toUpperCase())}):</div>
                <div class="row" style="margin-top:4px;">
                  <input type="text" readonly value="${escapeHtml(activeUrl)}" style="flex:1;min-width:180px;" />
                  <button type="button" class="btn" data-action="copy-text" data-copy="${escapeHtml(activeUrl)}">Copy URL</button>
                  <button type="button" class="btn" data-action="copy-text" data-copy="${escapeHtml(mcpConfigSnippet)}">Copy JSON</button>
                </div>
              </div>`
            : '<p class="muted">Connector URL unavailable until tunnel or token is active.</p>'
        }
        <div class="row" style="margin-top:12px;">
          <a class="btn primary" href="${escapeHtml(s.dashboardPath)}">Open Dashboard</a>
          <button type="button" class="btn" data-action="toggle-service" data-service="${escapeHtml(s.id)}" data-enabled="${s.enabled ? 'false' : 'true'}">
            ${s.enabled ? 'Disable' : 'Enable'}
          </button>
          <button type="button" class="btn" data-action="restart-service" data-service="${escapeHtml(s.id)}" data-mode="quick">Quick Restart</button>
          <button type="button" class="btn" data-action="restart-service" data-service="${escapeHtml(s.id)}" data-mode="full">Full Restart</button>
          <button type="button" class="btn" data-action="toggle-tray" data-service="${escapeHtml(s.id)}" data-enabled="${s.trayEnabled ? 'false' : 'true'}">
            Tray: ${s.trayEnabled ? 'ON' : 'OFF'}
          </button>
        </div>
      </div>`;
    })
    .join('\n');

  const keysRowsHtml = state.keys
    .map(
      (k) => `<tr>
        <td>${escapeHtml(k.name)} ${k.active ? '<span class="pill ok">ACTIVE</span>' : ''}</td>
        <td class="mono">${escapeHtml(k.fingerprint)}</td>
        <td>${escapeHtml(k.allowedServices ? k.allowedServices.join(', ') : 'All services')}</td>
        <td class="row">
          ${
            k.active
              ? ''
              : `<button type="button" class="btn" data-action="activate-key" data-key-id="${escapeHtml(k.id)}">Set Active</button>`
          }
          <button type="button" class="btn" data-action="rotate-key" data-key-id="${escapeHtml(k.id)}">Rotate</button>
          ${
            state.keys.length > 1
              ? `<button type="button" class="btn danger" data-action="delete-key" data-key-id="${escapeHtml(k.id)}">Delete</button>`
              : ''
          }
        </td>
      </tr>`
    )
    .join('\n');

  const oauthClientsHtml =
    state.oauthClients.length === 0
      ? '<p class="muted">No OAuth 2.1 clients registered yet.</p>'
      : `<table>
          <thead><tr><th>Client</th><th>Client ID</th><th>Active Tokens</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.oauthClients
              .map(
                (c) => `<tr>
                  <td>${escapeHtml(c.clientName || 'MCP Client')}</td>
                  <td class="mono">${escapeHtml(c.clientId)}</td>
                  <td>${c.activeTokens ?? 0}</td>
                  <td><button type="button" class="btn danger" data-action="revoke-oauth-client" data-client-id="${escapeHtml(c.clientId)}">Revoke</button></td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>`;

  const auditRowsHtml = (state.audit ?? [])
    .slice(0, 25)
    .map(
      (e) => `<tr>
        <td class="muted">${escapeHtml(String(e.timestamp ?? ''))}</td>
        <td class="mono">${escapeHtml(String(e.transport ?? ''))}</td>
        <td class="mono">${escapeHtml(String(e.toolName ?? e.method ?? ''))}</td>
        <td><span class="pill ${e.decision === 'allowed' ? 'ok' : e.decision === 'denied' || e.decision === 'rate_limited' ? 'err' : 'warn'}">${escapeHtml(String(e.decision ?? ''))}</span></td>
      </tr>`
    )
    .join('\n');

  const bodyHtml = `
    <section class="grid" id="shared-services-grid">
      ${serviceCardsHtml}
    </section>

    <section class="grid">
      <div class="card">
        <h2>Link &amp; Tunnel Settings</h2>
        <div class="row" style="margin-bottom:12px;">
          <label for="link-mode-select"><strong>Link Mode:</strong></label>
          <select id="link-mode-select" style="width:auto;" data-action="set-link-mode">
            <option value="oauth"${state.linkMode === 'oauth' ? ' selected' : ''}>URL Only (OAuth 2.1)</option>
            <option value="token"${state.linkMode === 'token' ? ' selected' : ''}>URL + Token</option>
          </select>
        </div>
        <div class="row" style="margin-bottom:12px;">
          <label for="tunnel-select"><strong>Tunnel Provider:</strong></label>
          <select id="tunnel-select" style="width:auto;" data-action="set-tunnel-provider">
            <option value="tailscale"${state.tunnel.provider === 'tailscale' ? ' selected' : ''}>Tailscale Funnel (:443 /)</option>
            <option value="cloudflare-quick"${state.tunnel.provider === 'cloudflare-quick' ? ' selected' : ''}>Cloudflare Quick Tunnel</option>
            <option value="cloudflare-named"${state.tunnel.provider === 'cloudflare-named' ? ' selected' : ''}>Cloudflare Named Tunnel</option>
            <option value="none"${state.tunnel.provider === 'none' ? ' selected' : ''}>Off (Local-Only)</option>
          </select>
        </div>
        <div id="cf-named-box" style="margin-bottom:12px;${state.tunnel.provider === 'cloudflare-named' ? '' : 'display:none;'}">
          <div class="row" style="margin-bottom:8px;">
            <input type="text" id="cf-hostname" placeholder="mcp.example.com" value="${escapeHtml(cfHostname)}" style="flex:1;min-width:160px;" />
            <input type="password" id="cf-token" placeholder="Cloudflare Tunnel Token (write-only)" style="flex:1;min-width:160px;" />
            <button type="button" class="btn primary" data-action="save-cf-named">Save Tunnel</button>
          </div>
        </div>
        <p class="muted">Public Base URL: <span class="mono" id="tunnel-base-url">${escapeHtml(state.tunnel.publicBaseUrl ?? 'Local-only')}</span></p>
        ${state.tunnel.lastError ? `<p class="pill err">Tunnel error: ${escapeHtml(state.tunnel.lastError)}</p>` : ''}
      </div>

      <div class="card">
        <h2>Global Gateway Controls</h2>
        <div class="row" style="margin-bottom:12px;">
          <button type="button" class="btn ${isPaused ? 'primary' : 'danger'}" id="btn-global-pause" data-action="toggle-pause" data-paused="${isPaused ? 'false' : 'true'}">
            ${isPaused ? 'Resume Gateway' : 'Pause Gateway (Kill-Switch)'}
          </button>
          <button type="button" class="btn" id="btn-global-readonly" data-action="toggle-global-setting" data-key="readOnlyMode" data-value="${readOnlyMode ? 'false' : 'true'}">
            Global Read-Only: ${readOnlyMode ? 'ON' : 'OFF'}
          </button>
          <button type="button" class="btn" id="btn-global-notify" data-action="toggle-global-setting" data-key="notifyEnabled" data-value="${notifyEnabled ? 'false' : 'true'}">
            Notifications: ${notifyEnabled ? 'ON' : 'OFF'}
          </button>
          ${
            startupSupported
              ? `<button type="button" class="btn" id="btn-startup" data-action="toggle-startup" data-enabled="${startupEnabled ? 'false' : 'true'}">
                  Launch on Login: ${startupEnabled ? 'ON' : 'OFF'}
                </button>`
              : ''
          }
        </div>
        <div class="row">
          <button type="button" class="btn" data-action="restart-all" data-mode="quick">Quick Restart All</button>
          <button type="button" class="btn danger" data-action="restart-all" data-mode="full">Full Restart All</button>
          <a class="btn" href="/api/settings/export">Export Settings</a>
          <label class="btn" style="cursor:pointer;">
            Import Settings
            <input type="file" id="import-settings-file" accept=".json,application/json" style="display:none;" />
          </label>
        </div>
      </div>
    </section>

    <section class="card">
      <h2>Master Keyring</h2>
      <div class="row" style="margin-bottom:12px;">
        <input type="text" id="new-key-name" placeholder="Key label (e.g. Claude Desktop)" style="max-width:260px;" />
        <label class="pill" style="cursor:pointer;"><input type="checkbox" class="new-key-svc" value="browser" checked style="width:auto;" /> browser</label>
        <label class="pill" style="cursor:pointer;"><input type="checkbox" class="new-key-svc" value="folder" checked style="width:auto;" /> folder</label>
        <button type="button" class="btn primary" data-action="add-key">Add Key</button>
      </div>
      <div id="new-key-reveal" class="card" style="display:none;border-color:var(--green);margin-bottom:12px;"></div>
      <table>
        <thead>
          <tr><th>Key Name</th><th>Fingerprint</th><th>Allowed Services</th><th>Actions</th></tr>
        </thead>
        <tbody id="keyring-tbody">${keysRowsHtml}</tbody>
      </table>
    </section>

    <section class="card">
      <h2>Approved OAuth 2.1 Clients (${state.oauthClients.length})</h2>
      <div id="oauth-clients-wrap">${oauthClientsHtml}</div>
    </section>

    <section class="card">
      <h2>
        <span>Recent Gateway Audit Log</span>
        <div class="row">
          <a class="btn" href="/api/audit/export?format=json">Export JSON</a>
          <a class="btn" href="/api/audit/export?format=csv">Export CSV</a>
          <button type="button" class="btn danger" data-action="clear-audit">Clear</button>
        </div>
      </h2>
      <table>
        <thead><tr><th>Time</th><th>Service</th><th>Tool / Method</th><th>Decision</th></tr></thead>
        <tbody id="shared-audit-tbody">${auditRowsHtml}</tbody>
      </table>
    </section>
  `;

  const scriptHtml = `<script>
    (function () {
      async function copyText(text) {
        if (!text) return;
        await navigator.clipboard.writeText(text);
        window.showToast('Copied to clipboard');
      }

      document.addEventListener('click', async (ev) => {
        const el = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        try {
          if (action === 'copy-text') {
            await copyText(el.getAttribute('data-copy') || '');
          } else if (action === 'toggle-service') {
            const id = el.getAttribute('data-service') || '';
            const enabled = el.getAttribute('data-enabled') === 'true';
            await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/enable', { enabled });
            window.showToast((enabled ? 'Enabled ' : 'Disabled ') + id);
            location.reload();
          } else if (action === 'restart-service') {
            const id = el.getAttribute('data-service') || '';
            const mode = el.getAttribute('data-mode') || 'quick';
            await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/restart', { mode });
            window.showToast('Restarted ' + id + ' (' + mode + ')');
            location.reload();
          } else if (action === 'restart-all') {
            const mode = el.getAttribute('data-mode') || 'quick';
            await window.lmcpPostJson('/api/services/restart-all', { mode });
            window.showToast('Restarted all services (' + mode + ')');
            location.reload();
          } else if (action === 'toggle-tray') {
            const id = el.getAttribute('data-service') || '';
            const enabled = el.getAttribute('data-enabled') === 'true';
            await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/tray', { enabled });
            window.showToast('Updated tray for ' + id);
            location.reload();
          } else if (action === 'save-cf-named') {
            const cloudflareHostname = (document.getElementById('cf-hostname') || {}).value || '';
            const cloudflareToken = (document.getElementById('cf-token') || {}).value || '';
            await window.lmcpPostJson('/api/tunnel/provider', {
              provider: 'cloudflare-named',
              cloudflareHostname,
              cloudflareToken: cloudflareToken || undefined,
            });
            window.showToast('Saved Cloudflare Named Tunnel');
            location.reload();
          } else if (action === 'toggle-pause') {
            const paused = el.getAttribute('data-paused') === 'true';
            await window.lmcpPostJson('/api/pause', { paused });
            window.showToast(paused ? 'Gateway paused' : 'Gateway resumed');
            location.reload();
          } else if (action === 'toggle-global-setting') {
            const key = el.getAttribute('data-key') || '';
            const value = el.getAttribute('data-value') === 'true';
            await window.lmcpPostJson('/api/shared/settings', { [key]: value });
            window.showToast('Settings updated');
            location.reload();
          } else if (action === 'toggle-startup') {
            const enabled = el.getAttribute('data-enabled') === 'true';
            await window.lmcpPostJson('/api/startup', { enabled });
            window.showToast('Startup setting updated');
            location.reload();
          } else if (action === 'add-key') {
            const name = ((document.getElementById('new-key-name') || {}).value || '').trim() || 'API Key';
            const allowedServices = Array.from(document.querySelectorAll('.new-key-svc:checked')).map((c) => c.value);
            const res = await window.lmcpPostJson('/api/keyring/add', { name, allowedServices });
            const reveal = document.getElementById('new-key-reveal');
            if (reveal && res.secret) {
              reveal.style.display = 'block';
              reveal.innerHTML =
                '<strong>New Key Created (copy now — shown once):</strong> ' +
                '<span class="mono">' +
                window.escapeHtml(res.secret) +
                '</span> <button type="button" class="btn" data-action="copy-text" data-copy="' +
                window.escapeHtml(res.secret) +
                '">Copy</button>';
            }
            window.showToast('Added key: ' + name);
          } else if (action === 'activate-key') {
            const keyId = el.getAttribute('data-key-id') || '';
            await window.lmcpPostJson('/api/keyring/active', { keyId });
            window.showToast('Active key updated');
            location.reload();
          } else if (action === 'rotate-key') {
            const keyId = el.getAttribute('data-key-id') || '';
            const revokeOAuth = window.confirm('Also revoke existing OAuth 2.1 tokens during key rotation?');
            await window.lmcpPostJson('/api/keyring/rotate', { keyId, revokeOAuth });
            window.showToast('Master key rotated');
            location.reload();
          } else if (action === 'delete-key') {
            const keyId = el.getAttribute('data-key-id') || '';
            if (!window.confirm('Delete this key from keyring?')) return;
            await window.lmcpPostJson('/api/keyring/delete', { keyId });
            window.showToast('Key deleted');
            location.reload();
          } else if (action === 'revoke-oauth-client') {
            const clientId = el.getAttribute('data-client-id') || '';
            await window.lmcpPostJson('/api/oauth/clients/' + encodeURIComponent(clientId) + '/revoke', {});
            window.showToast('OAuth client revoked');
            location.reload();
          } else if (action === 'clear-audit') {
            await window.lmcpPostJson('/api/audit/clear', {});
            window.showToast('Audit log cleared');
          }
        } catch (err) {
          window.showToast('Error: ' + err.message);
        }
      });

      document.addEventListener('change', async (ev) => {
        const el = ev.target instanceof Element ? ev.target : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        try {
          if (action === 'set-link-mode' && el instanceof HTMLSelectElement) {
            await window.lmcpPostJson('/api/shared/settings', { linkMode: el.value });
            window.showToast('Link mode updated to ' + el.value);
            location.reload();
          } else if (action === 'set-tunnel-provider' && el instanceof HTMLSelectElement) {
            const cfBox = document.getElementById('cf-named-box');
            if (el.value === 'cloudflare-named') {
              if (cfBox) cfBox.style.display = 'block';
              return;
            }
            if (cfBox) cfBox.style.display = 'none';
            await window.lmcpPostJson('/api/tunnel/provider', { provider: el.value });
            window.showToast('Tunnel switched to ' + el.value);
            location.reload();
          } else if (el.id === 'import-settings-file' && el instanceof HTMLInputElement && el.files && el.files[0]) {
            const text = await el.files[0].text();
            const parsed = JSON.parse(text);
            await window.lmcpPostJson('/api/settings/import', parsed);
            window.showToast('Settings imported');
            location.reload();
          }
        } catch (err) {
          window.showToast('Error: ' + err.message);
        }
      });

      window.addEventListener('lmcp:entry', (ev) => {
        const e = ev.detail;
        const tbody = document.getElementById('shared-audit-tbody');
        if (!e || !tbody) return;
        const tr = document.createElement('tr');
        const cls = e.decision === 'allowed' ? 'ok' : e.decision === 'denied' || e.decision === 'rate_limited' ? 'err' : 'warn';
        tr.innerHTML =
          '<td class="muted">' +
          window.escapeHtml(e.timestamp || '') +
          '</td><td class="mono">' +
          window.escapeHtml(e.transport || '') +
          '</td><td class="mono">' +
          window.escapeHtml(e.toolName || e.method || '') +
          '</td><td><span class="pill ' +
          cls +
          '">' +
          window.escapeHtml(e.decision || '') +
          '</span></td>';
        tbody.prepend(tr);
        while (tbody.children.length > 25) tbody.lastElementChild?.remove();
      });

      window.addEventListener('lmcp:cleared', () => {
        const tbody = document.getElementById('shared-audit-tbody');
        if (tbody) tbody.innerHTML = '';
      });
    })();
  </script>`;

  return renderDashboardShell({
    title: 'Shared Settings',
    activeId: 'shared',
    navItems,
    bodyHtml,
    scriptHtml,
  });
}
