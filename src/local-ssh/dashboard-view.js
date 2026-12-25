// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local SSH` (`/ssh`).
 */
import { ICONS } from '../shared/dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderServiceClientScript,
  renderSetupSection,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import { resolvePageSetupDismissed } from '../shared/settings-store.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';
import { DEFAULT_SSH_SETTINGS } from './host-store.js';

/**
 * Renders SSR rows for the SSH Host Library table.
 *
 * @param {Array<Record<string, unknown>>} hosts
 * @returns {string}
 */
function renderSshHostRowsHtml(hosts) {
  const list = Array.isArray(hosts) ? hosts : [];
  if (list.length === 0) {
    return `<tr><td colspan="5" class="muted">No SSH hosts configured yet. Add a host below or import from <code>~/.ssh/config</code> / Ansible.</td></tr>`;
  }
  return list
    .map((h) => {
      const id = String(h.id || '');
      const name = String(h.name || id);
      const target = `${h.username ? `${String(h.username)}@` : ''}${String(h.hostname || '')}:${Number(h.port || 22)}`;
      const pinned = Boolean(h.knownHostPinned);
      const enabled = h.enabled !== false;
      const allowCmd = Boolean(h.allowAiCommands);
      const allowFiles = Boolean(h.allowAiFiles);
      const allowRemote = Boolean(h.allowRemoteMcp);

      return `<tr>
        <td>
          <div><strong>${escapeHtml(name)}</strong>${h.group ? ` <span class="pill">${escapeHtml(String(h.group))}</span>` : ''}</div>
          <div class="field-desc mono">${escapeHtml(target)}${h.proxyJump ? ` via ${escapeHtml(String(h.proxyJump))}` : ''}</div>
        </td>
        <td class="nowrap">
          <span class="pill ${pinned ? 'ok' : 'warn'}" title="${escapeHtml(String(h.knownHostFingerprint || 'Unpinned'))}">${pinned ? 'Key Pinned' : 'Unpinned'}</span>
        </td>
        <td class="nowrap">
          <span class="pill ${enabled ? 'ok' : ''}">${enabled ? 'Enabled' : 'Disabled'}</span>
          <span class="pill ${allowCmd ? 'warn' : ''}">${allowCmd ? 'AI Exec' : 'No Exec'}</span>
          <span class="pill ${allowFiles ? 'warn' : ''}">${allowFiles ? 'AI SFTP' : 'No SFTP'}</span>
          <span class="pill ${allowRemote ? 'ok' : ''}">${allowRemote ? 'Remote AI' : 'Local-only'}</span>
        </td>
        <td class="mono nowrap">${escapeHtml(String(h.source || 'manual'))}</td>
        <td class="text-right nowrap">
          <div class="controls mt-0">
            <button type="button" class="btn btn-icon" data-action="ssh-test" data-host-id="${escapeHtml(id)}" data-host-name="${escapeHtml(name)}" aria-label="Test &amp; Pin ${escapeHtml(name)}" data-tooltip="Test connection &amp; pin SSH host key (TOFU).">${ICONS.zap}</button>
            <button type="button" class="btn btn-icon" data-action="ssh-secret" data-host-id="${escapeHtml(id)}" data-host-name="${escapeHtml(name)}" aria-label="Set Secret for ${escapeHtml(name)}" data-tooltip="Set write-only password, private key, or passphrase.">${ICONS.key}</button>
            <button type="button" class="btn btn-icon btn-danger-hover" data-action="ssh-delete" data-host-id="${escapeHtml(id)}" data-host-name="${escapeHtml(name)}" aria-label="Delete ${escapeHtml(name)}" data-tooltip="Delete SSH host">${ICONS.trash}</button>
          </div>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * Renders the `/ssh` dashboard page.
 *
 * @param {Record<string, any>} state
 * @returns {string}
 */
export function renderSshDashboardHtml(state) {
  const services = Array.isArray(state.services) ? state.services : [];
  const navItems = buildServiceNavItems(services, Boolean(state.paused));
  const sshCfg = { ...DEFAULT_SSH_SETTINGS, ...(state.settings || {}) };
  const hosts = Array.isArray(state.hosts) ? state.hosts : [];
  const tools = Array.isArray(state.tools) ? state.tools : [];
  const disabledTools = Array.isArray(sshCfg.disabledTools) ? sshCfg.disabledTools : [];
  const telemetry = state.telemetry || {};
  const auditEntries = Array.isArray(state.auditEntries) ? state.auditEntries : [];
  const collapsed = state.dashboardSections || {};
  const setupDismissed = resolvePageSetupDismissed(state.sharedSettings, 'ssh');
  const effectiveReadOnly = Boolean(state.readOnly);

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'ssh',
      subtitle:
        'Import hosts from ~/.ssh/config or Ansible, pin each host key via Test &amp; Pin, then opt in AI Commands or SFTP per host.',
      setupDismissed,
      steps: [
        {
          id: 'ssh-hosts',
          title: 'Add or import SSH hosts',
          descriptionHtml: 'Use the Import wizard or Add Host form below.',
          autoDone: hosts.length > 0,
          links: [{ href: '#sec-ssh-hosts', label: 'Host Library' }],
        },
        {
          id: 'ssh-pin',
          title: 'Test & pin host keys (TOFU)',
          descriptionHtml: 'AI calls refuse unknown or changed SSH host keys until verified.',
          autoDone: hosts.some((h) => h.knownHostPinned),
          links: [{ href: '#sec-ssh-hosts', label: 'Test & Pin' }],
        },
        {
          id: 'ssh-perms',
          title: 'Enable AI Commands or SFTP',
          descriptionHtml: 'Requires both the global toggle and per-host opt-in.',
          autoDone: Boolean(sshCfg.allowAiCommands || sshCfg.allowAiFiles),
          links: [{ href: '#sec-ssh-settings', label: 'Security Settings' }],
        },
      ],
    })}

    ${renderTelemetrySection({
      sectionId: 'sec-ssh-telemetry',
      collapsedMap: collapsed,
      totalRequests: Number(telemetry.totalRequests ?? 0),
      sampleCount: 0,
      p50Ms: 0,
      p95Ms: 0,
      metrics: [
        { label: 'Hosts', value: hosts.length, id: 'ssh-kpi-hosts' },
        { label: 'Pinned Keys', value: hosts.filter((h) => h.knownHostPinned).length, id: 'ssh-kpi-pinned' },
        { label: 'Commands Run', value: Number(telemetry.commandsExecuted ?? 0), id: 'ssh-kpi-exec' },
        {
          label: 'SFTP Transfers',
          value: Number(telemetry.sftpReads ?? 0) + Number(telemetry.sftpWrites ?? 0),
          id: 'ssh-kpi-sftp',
        },
      ],
    })}

    <div id="sec-ssh-hosts" class="card section">
      <details class="sec-details" data-section-id="sec-ssh-hosts"${sectionOpenAttr(collapsed, 'sec-ssh-hosts')}>
        <summary><span class="summary-left"><span class="chevron">▾</span>SSH Host Library (${hosts.length})</span></summary>
        <div class="sec-body">
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Host</th>
                  <th scope="col">Host Key</th>
                  <th scope="col">Permissions</th>
                  <th scope="col">Source</th>
                  <th scope="col" class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody id="ssh-hosts-tbody">${renderSshHostRowsHtml(hosts)}</tbody>
            </table>
          </div>

          <div class="card mt-12">
            <h3>Add SSH Host</h3>
            <div class="grid-2 mt-8">
              <label>Name <input type="text" id="ssh-host-name" placeholder="pq-vps" /></label>
              <label>Hostname / IP <input type="text" id="ssh-host-hostname" placeholder="203.0.113.10" /></label>
              <label>Port <input type="number" id="ssh-host-port" value="22" min="1" max="65535" /></label>
              <label>Username <input type="text" id="ssh-host-username" placeholder="sam" /></label>
              <label>Group (optional) <input type="text" id="ssh-host-group" placeholder="prod" /></label>
              <label>Identity File (optional) <input type="text" id="ssh-host-identity" placeholder="~/.ssh/id_ed25519" /></label>
              <label>ProxyJump (optional) <input type="text" id="ssh-host-jump" placeholder="bastion" /></label>
              <label>Notes (operator-only) <input type="text" id="ssh-host-notes" placeholder="Never sent to AI" /></label>
            </div>
            <div class="controls mt-8">
              <label class="inline-check"><input type="checkbox" id="ssh-host-allow-cmd" /> Allow AI Commands</label>
              <label class="inline-check"><input type="checkbox" id="ssh-host-allow-files" /> Allow AI SFTP</label>
              <label class="inline-check"><input type="checkbox" id="ssh-host-allow-remote" /> Allow Remote MCP</label>
              <button type="button" class="btn primary" data-action="ssh-add-host">Save Host</button>
            </div>
          </div>

          <div class="card mt-12">
            <h3>Import Hosts (~/.ssh/config or Ansible INI)</h3>
            <div class="controls mt-8">
              <select id="ssh-import-format" aria-label="Import format">
                <option value="ssh-config">OpenSSH Config (~/.ssh/config)</option>
                <option value="ansible">Ansible INI Inventory</option>
              </select>
              <button type="button" class="btn" data-action="ssh-import-run">Import</button>
            </div>
            <textarea id="ssh-import-content" class="mt-8" rows="4" aria-label="SSH config or Ansible inventory content" placeholder="Paste SSH config or Ansible INI here (leave blank with OpenSSH Config to read ~/.ssh/config)"></textarea>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-ssh-batch" class="card section">
      <details class="sec-details" data-section-id="sec-ssh-batch"${sectionOpenAttr(collapsed, 'sec-ssh-batch')}>
        <summary><span class="summary-left"><span class="chevron">▾</span>Multi-Host Command Runner</span></summary>
        <div class="sec-body">
          <div class="controls">
            <input type="text" id="ssh-batch-hosts" class="search-input" aria-label="Target SSH hosts" placeholder="Comma-separated host names/IDs (e.g. web01, web02)" />
            <input type="text" id="ssh-batch-cmd" class="search-input" aria-label="Batch SSH command" placeholder="Command (e.g. uptime)" />
            <button type="button" class="btn primary" data-action="ssh-batch-run">Run Batch</button>
            <button type="button" class="btn hidden" id="btn-ssh-retry-failed" data-action="ssh-batch-retry">Retry Failed</button>
          </div>
          <pre id="ssh-batch-output" class="mono mt-8 hidden"></pre>
        </div>
      </details>
    </div>

    <div id="sec-ssh-settings" class="card section">
      <details class="sec-details" data-section-id="sec-ssh-settings"${sectionOpenAttr(collapsed, 'sec-ssh-settings')}>
        <summary><span class="summary-left"><span class="chevron">▾</span>Security &amp; Global AI Permissions</span></summary>
        <div class="sec-body">
          <div class="controls">
            <label class="inline-check">
              <input type="checkbox" id="ssh-global-allow-cmd"${sshCfg.allowAiCommands ? ' checked' : ''} data-ssh-setting="allowAiCommands" />
              Global Allow AI Commands
            </label>
            <label class="inline-check">
              <input type="checkbox" id="ssh-global-allow-files"${sshCfg.allowAiFiles ? ' checked' : ''} data-ssh-setting="allowAiFiles" />
              Global Allow AI SFTP File Transfers
            </label>
          </div>
          ${renderOpenApiToggleHtml({ serviceId: 'ssh', enableOpenApi: Boolean(state.openApiEnabled) })}
          ${renderToolTogglesHtml(tools, disabledTools, effectiveReadOnly, undefined, undefined, {
            globalReadOnly: Boolean(state.globalReadOnly),
            descriptions: TOOL_LAYMAN_DESCRIPTIONS,
          })}
        </div>
      </details>
    </div>

    ${renderAuditSection({
      serviceId: 'ssh',
      sectionId: 'sec-ssh-audit',
      collapsedMap: collapsed,
      auditEntries,
      clearBtnId: 'btn-clear-ssh-audit',
    })}
  `;

  const scriptHtml = `${renderServiceClientScript({
    serviceId: 'ssh',
    serviceLabel: 'Local SSH',
    snippetServerName: 'local-ssh',
    settingsEndpoint: '/api/ssh/settings',
    disabledTools,
    auditEntries,
    refreshSectionIds: ['sec-setup', 'sec-ssh-telemetry', 'sec-ssh-hosts', 'sec-ssh-settings', 'sec-ssh-audit'],
  })}
  <script>
    (function () {
      let lastFailedHosts = [];
      let lastBatchCmd = '';
      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        if (!(el instanceof HTMLInputElement)) return;
        const key = el.getAttribute('data-ssh-setting');
        if (!key) return;
        try {
          await window.lmcpPostJson('/api/ssh/settings', { [key]: el.checked });
          window.showToast('Updated SSH setting', { type: 'success' });
        } catch (err) {
          el.checked = !el.checked;
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      });
      document.addEventListener('click', async (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
        if (!btn) return;
        const action = btn.getAttribute('data-action');
        try {
          if (action === 'ssh-add-host') {
            const payload = {
              name: (document.getElementById('ssh-host-name')?.value || '').trim(),
              hostname: (document.getElementById('ssh-host-hostname')?.value || '').trim(),
              port: Number(document.getElementById('ssh-host-port')?.value || 22),
              username: (document.getElementById('ssh-host-username')?.value || '').trim(),
              group: (document.getElementById('ssh-host-group')?.value || '').trim(),
              identityFile: (document.getElementById('ssh-host-identity')?.value || '').trim(),
              proxyJump: (document.getElementById('ssh-host-jump')?.value || '').trim(),
              notes: (document.getElementById('ssh-host-notes')?.value || '').trim(),
              allowAiCommands: Boolean(document.getElementById('ssh-host-allow-cmd')?.checked),
              allowAiFiles: Boolean(document.getElementById('ssh-host-allow-files')?.checked),
              allowRemoteMcp: Boolean(document.getElementById('ssh-host-allow-remote')?.checked),
            };
            await window.lmcpPostJson('/api/ssh/hosts', payload);
            window.showToast('SSH host saved', { type: 'success' });
            if (typeof window.lmcpRefreshView === 'function') { await window.lmcpRefreshView(); } else { window.location.reload(); }
          } else if (action === 'ssh-delete') {
            const id = btn.getAttribute('data-host-id') || '';
            const name = btn.getAttribute('data-host-name') || id;
            const ok = await window.lmcpConfirm({ title: 'Delete SSH Host', message: 'Delete SSH host "' + name + '"?', danger: true, confirmLabel: 'Delete' });
            if (!ok) return;
            await window.lmcpPostJson('/api/ssh/hosts/delete', { id });
            window.showToast('Deleted ' + name, { type: 'success' });
            if (typeof window.lmcpRefreshView === 'function') { await window.lmcpRefreshView(); } else { window.location.reload(); }
          } else if (action === 'ssh-secret') {
            const id = btn.getAttribute('data-host-id') || '';
            const name = btn.getAttribute('data-host-name') || id;
            const password = await window.lmcpPrompt({ title: 'SSH Password — ' + name, message: 'Enter SSH password (leave blank to keep/skip):', placeholder: 'Password', inputType: 'password' });
            if (password === null) return;
            await window.lmcpPostJson('/api/ssh/secrets', { id, secrets: { password } });
            window.showToast('Updated SSH secret for ' + name, { type: 'success' });
          } else if (action === 'ssh-test') {
            const id = btn.getAttribute('data-host-id') || '';
            const name = btn.getAttribute('data-host-name') || id;
            const res = await fetch('/api/ssh/test', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id, pinHostKey: false }),
            });
            const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
            if (data.ok) {
              window.showToast('Connected to ' + name + ' (' + data.latencyMs + 'ms)', { type: 'success' });
            } else if (data.needsPin && data.fingerprint) {
              const pin = await window.lmcpConfirm({
                title: 'Pin SSH Host Key (TOFU)',
                message: 'Host "' + name + '" presented an unknown host key. Pin and trust it?',
                details: 'Fingerprint: ' + data.fingerprint,
                confirmLabel: 'Trust & Pin',
              });
              if (pin) {
                await window.lmcpPostJson('/api/ssh/test', { id, pinHostKey: true });
                window.showToast('Host key pinned for ' + name, { type: 'success' });
                if (typeof window.lmcpRefreshView === 'function') { await window.lmcpRefreshView(); } else { window.location.reload(); }
              }
            } else {
              window.showToast('Test failed: ' + (data.error || 'Unknown error'), { type: 'error' });
            }
          } else if (action === 'ssh-import-run') {
            const format = document.getElementById('ssh-import-format')?.value || 'ssh-config';
            const content = document.getElementById('ssh-import-content')?.value || '';
            const data = await window.lmcpPostJson('/api/ssh/import', { format, content: content.trim() ? content : undefined });
            window.showToast('Imported ' + (data.added || 0) + ' new, ' + (data.updated || 0) + ' updated', { type: 'success' });
            if (typeof window.lmcpRefreshView === 'function') { await window.lmcpRefreshView(); } else { window.location.reload(); }
          } else if (action === 'ssh-batch-run' || action === 'ssh-batch-retry') {
            const hosts = action === 'ssh-batch-retry'
              ? lastFailedHosts
              : (document.getElementById('ssh-batch-hosts')?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
            const command = action === 'ssh-batch-retry'
              ? lastBatchCmd
              : (document.getElementById('ssh-batch-cmd')?.value || '').trim();
            if (!hosts.length || !command) return;
            lastBatchCmd = command;
            const data = await window.lmcpPostJson('/api/ssh/exec-batch', { hosts, command });
            lastFailedHosts = Array.isArray(data.failedHostIds) ? data.failedHostIds : [];
            const retryBtn = document.getElementById('btn-ssh-retry-failed');
            if (retryBtn) retryBtn.classList.toggle('hidden', lastFailedHosts.length === 0);
            const out = document.getElementById('ssh-batch-output');
            if (out) {
              out.classList.remove('hidden');
              out.textContent = JSON.stringify(data.results || [], null, 2);
            }
          }
        } catch (err) {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      });
    })();
  </script>`;

  return renderDashboardShell({
    title: 'Local SSH — local-mcp',
    activeId: 'ssh',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed),
    bodyHtml,
    scriptHtml,
    paused: Boolean(state.paused),
  });
}
