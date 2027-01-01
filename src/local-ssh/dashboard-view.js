// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local SSH` (`/ssh`).
 */
import { ICONS, renderTableWrapHtml } from '../shared/dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderFormModalHtml,
  renderOpenApiToggleHtml,
  renderToolsetProfileControlHtml,
  renderReopenSetupButton,
  renderSecurityPostureCardHtml,
  renderServiceClientScript,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTelemetrySection,
  renderTelemetrySparklineHtml,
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
    return renderEmptyTableRowHtml(
      5,
      'No SSH hosts configured yet. Add a host with "+ Add SSH Host" or import from ~/.ssh/config / Ansible.'
    );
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
        <td class="col-host">
          <div><strong>${escapeHtml(name)}</strong>${h.group ? ` <span class="pill">${escapeHtml(String(h.group))}</span>` : ''}</div>
          <div class="field-desc mono">${escapeHtml(target)}${h.proxyJump ? ` via ${escapeHtml(String(h.proxyJump))}` : ''}</div>
        </td>
        <td class="nowrap">
          <span class="pill ${pinned ? 'ok' : 'warn'}" title="${escapeHtml(String(h.knownHostFingerprint || 'Unpinned'))}">${pinned ? 'Key Pinned' : 'Unpinned'}</span>
        </td>
        <td class="col-badges">
          <div class="chip-wrap">
            <span class="pill ${enabled ? 'ok' : ''}" data-tooltip="${enabled ? 'Host is enabled and available to SSH tools.' : 'Host is disabled and blocked from SSH tools.'}">${enabled ? 'Enabled' : 'Disabled'}</span>
            <span class="pill ${allowCmd ? 'warn' : ''}" data-tooltip="${allowCmd ? 'AI clients may run remote shell commands on this host.' : 'Remote shell command execution is disabled.'}">${allowCmd ? 'AI Exec' : 'No Exec'}</span>
            <span class="pill ${allowFiles ? 'warn' : ''}" data-tooltip="${allowFiles ? 'AI clients may read or transfer files via SFTP.' : 'SFTP file access is disabled for this host.'}">${allowFiles ? 'AI SFTP' : 'No SFTP'}</span>
            <span class="pill ${allowRemote ? 'ok' : ''}" data-tooltip="${allowRemote ? 'Accessible to remote AI clients via tunnel or LAN.' : 'Restricted to local loopback AI clients only.'}">${allowRemote ? 'Remote AI' : 'Local-only'}</span>
          </div>
        </td>
        <td class="mono nowrap">${escapeHtml(String(h.source || 'manual'))}</td>
        <td class="text-right nowrap">
          <div class="row-actions">
            <button type="button" class="btn btn-icon" data-action="ssh-test" data-host-id="${escapeHtml(id)}" data-host-name="${escapeHtml(name)}" aria-label="Test &amp; Pin ${escapeHtml(name)}" data-tooltip="Test connection &amp; verify and pin host key (trust on first connect).">${ICONS.zap}</button>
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
  const setupStepStates = state.sharedSettings?.dashboardSetupSteps ?? {};
  const globalReadOnly = Boolean(state.globalReadOnly ?? state.sharedSettings?.readOnlyMode);
  const serviceReadOnly = Boolean(sshCfg.readOnly);
  const effectiveReadOnly = globalReadOnly || serviceReadOnly || Boolean(state.readOnly);
  const isPaused = Boolean(state.paused);
  const svcEnabled = state.enabled !== false && sshCfg.enabled !== false;
  const svcState = String(state.state || (svcEnabled ? 'running' : 'stopped'));
  const svcStatusText = !svcEnabled ? 'DISABLED' : isPaused ? 'STOPPED' : svcState.toUpperCase();
  const sshSvc = services.find((sv) => sv && sv.id === 'ssh');
  const sshHasIssue = Boolean(
    svcEnabled && (svcState !== 'running' || (sshSvc && sshSvc.state !== 'running') || sshSvc?.lastError)
  );
  const enabledHostCount = hosts.filter((h) => h.enabled !== false).length;
  const pinnedCount = hosts.filter((h) => h.knownHostPinned).length;
  const aiExecHostCount = hosts.filter((h) => h.allowAiCommands).length;
  const aiSftpHostCount = hosts.filter((h) => h.allowAiFiles).length;
  const availableToolCount = tools.filter((t) => !disabledTools.includes(t.name)).length;
  const openApiUrl = state.urls?.openApiUrl ?? state.openApiUrl ?? null;
  const roLockTitle = globalReadOnly
    ? 'Locked by Global Read-Only on the Shared Dashboard.'
    : 'Locked while Read-Only Mode is ON.';

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'ssh',
      subtitle:
        'Import hosts from ~/.ssh/config or Ansible, pin each host key via Test &amp; Pin, then opt in AI Commands or SFTP per host.',
      setupDismissed,
      setupSteps: setupStepStates,
      steps: [
        {
          id: 'ssh-hosts',
          title: 'Add or import SSH hosts',
          descriptionHtml: 'Use the Import Hosts or + Add SSH Host buttons in Host Library.',
          autoDone: hosts.length > 0,
          links: [{ href: '#sec-ssh-hosts', label: 'Host Library' }],
        },
        {
          id: 'ssh-pin',
          title: 'Test & pin host keys (trust on first connect)',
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

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-ssh-overview"${sectionOpenAttr(collapsed, 'sec-ssh-overview')}>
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
              detailText: `${pinnedCount}/${hosts.length} host keys pinned • Tools: ${availableToolCount} • AI Commands: ${sshCfg.allowAiCommands ? 'ON' : 'OFF'} • SFTP: ${sshCfg.allowAiFiles ? 'ON' : 'OFF'}`,
              toggleTooltip: 'Toggle Read-Only mode for Local SSH (blocks remote commands and SFTP writes).',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'ssh',
              serviceLabel: 'Local SSH',
              statusLabel: svcStatusText,
              enabled: svcEnabled,
              running: svcStatusText === 'RUNNING',
              hasIssue: sshHasIssue,
              reloadTooltip: 'Reload Local SSH service without restarting the daemon.',
              restartTooltip: 'Fully stop and restart the Local SSH service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local SSH.',
            })}
            <div class="card overview-card">
              <h2>SSH Hosts</h2>
              <div class="metric">${enabledHostCount} / ${hosts.length}</div>
              <div class="meta">Pinned: ${pinnedCount} • AI Exec: ${aiExecHostCount} • AI SFTP: ${aiSftpHostCount}</div>
              <div class="controls">
                <a class="btn" href="#sec-ssh-hosts">Host Library</a>
              </div>
            </div>
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-ssh-telemetry',
      collapsedMap: collapsed,
      totalRequests: Number(telemetry.totalRequests ?? 0),
      sampleCount: Number(telemetry.sampleCount ?? 0),
      p50Ms: Number(telemetry.p50Ms ?? 0),
      p95Ms: Number(telemetry.p95Ms ?? 0),
      metrics: [
        { label: 'Hosts', value: hosts.length, id: 'ssh-kpi-hosts' },
        { label: 'Pinned Keys', value: pinnedCount, id: 'ssh-kpi-pinned' },
        { label: 'Commands Run', value: Number(telemetry.commandsExecuted ?? 0), id: 'ssh-kpi-exec' },
        {
          label: 'SFTP Transfers',
          value: Number(telemetry.sftpReads ?? 0) + Number(telemetry.sftpWrites ?? 0),
          id: 'ssh-kpi-sftp',
        },
      ],
      topTools: Array.isArray(telemetry.topTools) ? telemetry.topTools : [],
    })}
    ${renderTelemetrySparklineHtml({
      id: 'ssh-command-latency',
      title: 'SSH Latency',
      unit: ' ms',
      values: auditEntries
        .map((a) => Number(/** @type {any} */ (a)?.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

    <div id="sec-ssh-hosts" class="card section">
      <details class="sec-details" data-section-id="sec-ssh-hosts"${sectionOpenAttr(collapsed, 'sec-ssh-hosts')}>
        <summary class="section-summary"><span class="summary-left"><span class="chevron">▾</span>SSH Host Library (${hosts.length})</span></summary>
        <div class="sec-body">
          <div class="controls mb-10">
            <button type="button" class="btn primary btn-sm" data-lmcp-modal-open="ssh-add-host-modal">+ Add SSH Host</button>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="ssh-import-hosts-modal">Import Hosts…</button>
          </div>
          ${renderTableWrapHtml({
            label: 'SSH Host Library',
            tableHtml: `<table aria-label="SSH Host Library">
              <thead>
                <tr>
                  <th scope="col" class="col-host">Host</th>
                  <th scope="col">Host Key</th>
                  <th scope="col" class="col-badges">Permissions</th>
                  <th scope="col">Source</th>
                  <th scope="col" class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody id="ssh-hosts-tbody">${renderSshHostRowsHtml(hosts)}</tbody>
            </table>`,
          })}

          ${renderFormModalHtml({
            errorId: 'ssh-add-host-error',
            id: 'ssh-add-host-modal',
            title: 'Add SSH Host',
            subtitle: 'Add an SSH or SFTP host to your local library.',
            size: 'lg',
            bodyHtml: `<div class="grid-2">
              <div class="field"><label for="ssh-host-name">Name</label><input type="text" id="ssh-host-name" placeholder="pq-vps" /></div>
              <div class="field"><label for="ssh-host-hostname">Hostname / IP *</label><input type="text" id="ssh-host-hostname" required placeholder="203.0.113.10" /></div>
              <div class="field"><label for="ssh-host-port">Port</label><input type="number" id="ssh-host-port" value="22" min="1" max="65535" /></div>
              <div class="field"><label for="ssh-host-username">Username</label><input type="text" id="ssh-host-username" placeholder="sam" /></div>
              <div class="field"><label for="ssh-host-group">Group (optional)</label><input type="text" id="ssh-host-group" placeholder="prod" /></div>
              <div class="field"><label for="ssh-host-identity">Identity File (optional)</label><input type="text" id="ssh-host-identity" placeholder="~/.ssh/id_ed25519" /></div>
              <div class="field"><label for="ssh-host-jump">ProxyJump (optional)</label><input type="text" id="ssh-host-jump" placeholder="bastion" /></div>
              <div class="field"><label for="ssh-host-notes">Notes (operator-only)</label><input type="text" id="ssh-host-notes" placeholder="Never sent to AI" /></div>
            </div>
            <div class="toggle-list mt-10">
              <div class="toggle-field">
                <label class="toggle-row" for="ssh-host-allow-cmd">
                  <span class="toggle-title">Allow AI Commands</span>
                  <span class="switch"><input type="checkbox" role="switch" id="ssh-host-allow-cmd" data-no-autosave="true" /><span class="slider"></span></span>
                </label>
              </div>
              <div class="toggle-field">
                <label class="toggle-row" for="ssh-host-allow-files">
                  <span class="toggle-title">Allow AI SFTP</span>
                  <span class="switch"><input type="checkbox" role="switch" id="ssh-host-allow-files" data-no-autosave="true" /><span class="slider"></span></span>
                </label>
              </div>
              <div class="toggle-field">
                <label class="toggle-row" for="ssh-host-allow-remote">
                  <span class="toggle-title">Allow Remote MCP (Tailscale / Cloudflare Tunnel)</span>
                  <span class="switch"><input type="checkbox" role="switch" id="ssh-host-allow-remote" data-no-autosave="true" /><span class="slider"></span></span>
                </label>
              </div>
            </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="ssh-add-host">Save Host</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}

          ${renderFormModalHtml({
            errorId: 'ssh-import-error',
            id: 'ssh-import-hosts-modal',
            title: 'Import Hosts',
            subtitle: 'Import from OpenSSH Config (~/.ssh/config) or Ansible INI Inventory.',
            size: 'md',
            bodyHtml: `<div class="field">
              <label for="ssh-import-format">Import Format *</label>
              <select id="ssh-import-format" required aria-label="Import format">
                <option value="ssh-config">OpenSSH Config (~/.ssh/config)</option>
                <option value="ansible">Ansible INI Inventory</option>
              </select>
            </div>
            <div class="field mt-8">
              <label for="ssh-import-content">Config / Inventory Content</label>
              <textarea id="ssh-import-content" rows="6" aria-label="SSH config or Ansible inventory content" placeholder="Paste SSH config or Ansible INI here (leave blank with OpenSSH Config to read ~/.ssh/config)"></textarea>
            </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="ssh-import-run">Import</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}

          ${renderFormModalHtml({
            errorId: 'ssh-secret-error',
            id: 'ssh-secret-modal',
            title: 'SSH Credentials',
            subtitle: 'Write-only secrets. Leave any field blank to keep its existing stored value.',
            size: 'md',
            bodyHtml: `<input type="hidden" id="ssh-secret-host-id" value="" required />
            <div class="field-desc mb-8">Host: <strong id="ssh-secret-host-name"></strong></div>
            <div class="field">
              <label for="ssh-secret-password">Password</label>
              <input type="password" id="ssh-secret-password" autocomplete="new-password" data-no-autosave="true" placeholder="Leave blank to keep existing" />
            </div>
            <div class="toggle-list mt-4">
              <div class="toggle-field">
                <label class="toggle-row" for="ssh-secret-clear-password">
                  <span class="toggle-title">Clear stored password</span>
                  <span class="switch switch-sm"><input type="checkbox" role="switch" id="ssh-secret-clear-password" data-no-autosave="true" /><span class="slider"></span></span>
                </label>
              </div>
            </div>
            <div class="field mt-10">
              <label for="ssh-secret-privatekey">Private Key (PEM / OpenSSH)</label>
              <textarea id="ssh-secret-privatekey" class="mono" rows="4" spellcheck="false" autocomplete="off" data-no-autosave="true" placeholder="Leave blank to keep existing"></textarea>
            </div>
            <div class="toggle-list mt-4">
              <div class="toggle-field">
                <label class="toggle-row" for="ssh-secret-clear-privatekey">
                  <span class="toggle-title">Clear stored private key</span>
                  <span class="switch switch-sm"><input type="checkbox" role="switch" id="ssh-secret-clear-privatekey" data-no-autosave="true" /><span class="slider"></span></span>
                </label>
              </div>
            </div>
            <div class="field mt-10">
              <label for="ssh-secret-passphrase">Key Passphrase</label>
              <input type="password" id="ssh-secret-passphrase" autocomplete="new-password" data-no-autosave="true" placeholder="Leave blank to keep existing" />
            </div>
            <div class="toggle-list mt-4">
              <div class="toggle-field">
                <label class="toggle-row" for="ssh-secret-clear-passphrase">
                  <span class="toggle-title">Clear stored passphrase</span>
                  <span class="switch switch-sm"><input type="checkbox" role="switch" id="ssh-secret-clear-passphrase" data-no-autosave="true" /><span class="slider"></span></span>
                </label>
              </div>
            </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="ssh-secret-save">Save Credentials</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}
        </div>
      </details>
    </div>

    <div id="sec-ssh-batch" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-ssh-batch"${sectionOpenAttr(collapsed, 'sec-ssh-batch')}>
        <summary class="section-summary"><span class="summary-left"><span class="chevron">▾</span>Multi-Host Command Runner</span></summary>
        <div class="sec-body">
          <div class="subpanel-title subpanel-title-toggle">
            <span>Target Hosts</span>
            ${
              hosts.some((h) => h && h.enabled !== false)
                ? `<label class="tool-group-toggle field-desc" for="ssh-batch-toggle-all"><span>Select All</span><span class="switch switch-sm"><input id="ssh-batch-toggle-all" type="checkbox" role="switch" aria-label="Toggle all SSH hosts" /><span class="slider"></span></span></label>`
                : ''
            }
          </div>
          <div class="tool-toggle-grid mb-10" id="ssh-batch-hosts-list">
            ${
              hosts.length === 0
                ? '<div class="field-desc">No SSH hosts configured yet. Add or import hosts above.</div>'
                : hosts
                    .map((h) => {
                      const id = String(h.id || h.name || '');
                      const name = String(h.name || id);
                      const enabled = h.enabled !== false;
                      return `<label class="chip-check${enabled ? '' : ' muted'}"><input type="checkbox" class="row-select-check" data-ssh-batch-host value="${escapeHtml(id)}"${enabled ? '' : ' disabled'} /><span class="mono">${escapeHtml(name)}</span></label>`;
                    })
                    .join('\n                  ')
            }
          </div>
          <form id="ssh-batch-form" novalidate>
            <div class="field">
              <input type="text" id="ssh-batch-cmd" aria-label="Batch SSH command" placeholder="Command (e.g. uptime)" />
            </div>
            <div class="controls mt-8">
              <button type="button" class="btn primary" data-action="ssh-batch-run">Run Batch</button>
              <button type="button" class="btn hidden" id="btn-ssh-retry-failed" data-action="ssh-batch-retry" data-idiomorph-ignore>Retry Failed</button>
            </div>
          </form>
          <pre id="ssh-batch-output" class="mono mt-8 hidden" tabindex="0" role="region" aria-label="Batch Command Output" data-idiomorph-ignore></pre>
        </div>
      </details>
    </div>

    <div id="sec-ssh-settings" class="card section">
      <details class="sec-details" data-section-id="sec-ssh-settings"${sectionOpenAttr(collapsed, 'sec-ssh-settings')}>
        <summary class="section-summary"><span class="summary-left"><span class="chevron">▾</span>Security &amp; Global AI Permissions</span></summary>
        <div class="sec-body">
          <div class="toggle-list">
            <div class="toggle-field">
              <label class="toggle-row" for="set-ssh-readonly">
                <span class="toggle-title">Read-Only Mode</span>
                <span class="switch"><input id="set-ssh-readonly" type="checkbox" role="switch" data-autosave-key="readOnly"${effectiveReadOnly ? ' checked' : ''}${globalReadOnly ? ' disabled title="Locked ON by Global Read-Only on the Shared Dashboard."' : ''} /><span class="slider"></span></span>
              </label>
              <div class="field-desc">${globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks remote SSH command execution and SFTP uploads while keeping host listing and read-only inspection available.</div>
            </div>
            <div class="toggle-field${sshCfg.allowAiCommands ? ' danger-state' : ''}">
              <label class="toggle-row" for="ssh-global-allow-cmd">
                <span class="toggle-title">Global Allow AI Commands</span>
                <span class="switch"><input type="checkbox" role="switch" id="ssh-global-allow-cmd"${sshCfg.allowAiCommands ? ' checked' : ''}${effectiveReadOnly ? ` disabled title="${escapeHtml(roLockTitle)}"` : ''} data-ssh-setting="allowAiCommands" data-no-autosave="true" /><span class="slider"></span></span>
              </label>
              <div class="field-desc">Allows AI clients to run SSH commands on hosts that also have per-host AI Commands enabled.</div>
            </div>
            <div class="toggle-field${sshCfg.allowAiFiles ? ' danger-state' : ''}">
              <label class="toggle-row" for="ssh-global-allow-files">
                <span class="toggle-title">Global Allow AI SFTP File Transfers</span>
                <span class="switch"><input type="checkbox" role="switch" id="ssh-global-allow-files"${sshCfg.allowAiFiles ? ' checked' : ''}${effectiveReadOnly ? ` disabled title="${escapeHtml(roLockTitle)}"` : ''} data-ssh-setting="allowAiFiles" data-no-autosave="true" /><span class="slider"></span></span>
              </label>
              <div class="field-desc">Allows AI clients to read, download, or upload files over SFTP on hosts that also have per-host AI SFTP enabled.</div>
            </div>
          </div>
          ${renderOpenApiToggleHtml({ serviceId: 'ssh', enableOpenApi: Boolean(state.openApiEnabled), openApiUrl })}
          ${renderToolsetProfileControlHtml({ serviceId: 'ssh', currentProfile: /** @type {any} */ (state).toolsetProfile || /** @type {any} */ (state.settings)?.services?.ssh?.toolsetProfile, disabled: effectiveReadOnly })}
          ${renderToolTogglesHtml(
            tools,
            disabledTools,
            effectiveReadOnly,
            [],
            [
              { key: 'read', label: 'Read' },
              { key: 'exec', label: 'Command Execution' },
              { key: 'write', label: 'SFTP Transfers' },
              { key: 'ui', label: 'MCP App Panel' },
            ],
            {
              globalReadOnly,
              descriptions: TOOL_LAYMAN_DESCRIPTIONS,
            }
          )}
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
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-ssh-telemetry',
      'sec-ssh-hosts',
      'sec-ssh-batch',
      'sec-ssh-settings',
      'sec-ssh-audit',
    ],
  })}
  <script>
    (function () {
      let lastFailedHosts = [];
      let lastBatchCmd = '';
      const sshTestInFlight = new Set();
      let sshBatchInFlight = false;
      const MAX_BATCH_OUTPUT_CHARS = 100000;

      function setSshModalError(errorId, msg) {
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(errorId, msg);
      }

      function syncSshBatchToggleAll() {
        const master = document.getElementById('ssh-batch-toggle-all');
        if (!(master instanceof HTMLInputElement)) return;
        const boxes = Array.from(document.querySelectorAll('input[data-ssh-batch-host]')).filter(
          (el) => el instanceof HTMLInputElement && !el.disabled
        );
        if (boxes.length === 0) {
          master.checked = false;
          master.indeterminate = false;
          return;
        }
        const checkedCount = boxes.filter((el) => el.checked).length;
        master.checked = checkedCount === boxes.length;
        master.indeterminate = checkedCount > 0 && checkedCount < boxes.length;
      }

      async function refreshSshView() {
        if (typeof window.lmcpRefreshView === 'function') {
          await window.lmcpRefreshView();
        }
      }

      function resetSecretModalFields() {
        const pw = document.getElementById('ssh-secret-password');
        const pk = document.getElementById('ssh-secret-privatekey');
        const pp = document.getElementById('ssh-secret-passphrase');
        const cpw = document.getElementById('ssh-secret-clear-password');
        const cpk = document.getElementById('ssh-secret-clear-privatekey');
        const cpp = document.getElementById('ssh-secret-clear-passphrase');
        if (pw instanceof HTMLInputElement) pw.value = '';
        if (pk instanceof HTMLTextAreaElement) pk.value = '';
        if (pp instanceof HTMLInputElement) pp.value = '';
        if (cpw instanceof HTMLInputElement) cpw.checked = false;
        if (cpk instanceof HTMLInputElement) cpk.checked = false;
        if (cpp instanceof HTMLInputElement) cpp.checked = false;
        setSshModalError('ssh-secret-error', '');
      }

      function resetAddHostModalFields() {
        [
          'ssh-host-name',
          'ssh-host-hostname',
          'ssh-host-username',
          'ssh-host-group',
          'ssh-host-identity',
          'ssh-host-jump',
          'ssh-host-notes',
        ].forEach((fid) => {
          const el = document.getElementById(fid);
          if (el && 'value' in el) el.value = '';
        });
        const portEl = document.getElementById('ssh-host-port');
        if (portEl instanceof HTMLInputElement) portEl.value = '22';
        ['ssh-host-allow-cmd', 'ssh-host-allow-files', 'ssh-host-allow-remote'].forEach((cid) => {
          const el = document.getElementById(cid);
          if (el instanceof HTMLInputElement) el.checked = false;
        });
        setSshModalError('ssh-add-host-error', '');
      }

      function resetImportModalFields() {
        const contentEl = document.getElementById('ssh-import-content');
        if (contentEl instanceof HTMLTextAreaElement) contentEl.value = '';
        setSshModalError('ssh-import-error', '');
      }

      const sshCloseBound = new WeakSet();
      function bindSshModalListeners() {
        const secretModal = document.getElementById('ssh-secret-modal');
        if (secretModal && !sshCloseBound.has(secretModal)) {
          sshCloseBound.add(secretModal);
          secretModal.addEventListener('close', () => {
            resetSecretModalFields();
            const idEl = document.getElementById('ssh-secret-host-id');
            const nameEl = document.getElementById('ssh-secret-host-name');
            if (idEl instanceof HTMLInputElement) idEl.value = '';
            if (nameEl) nameEl.textContent = '';
          });
        }
        const addModal = document.getElementById('ssh-add-host-modal');
        if (addModal && !sshCloseBound.has(addModal)) {
          sshCloseBound.add(addModal);
          addModal.addEventListener('close', () => {
            setSshModalError('ssh-add-host-error', '');
          });
        }
        const importModal = document.getElementById('ssh-import-hosts-modal');
        if (importModal && !sshCloseBound.has(importModal)) {
          sshCloseBound.add(importModal);
          importModal.addEventListener('close', () => {
            setSshModalError('ssh-import-error', '');
          });
        }
      }

      document.addEventListener('change', (ev) => {
        const el = ev.target;
        if (!(el instanceof HTMLInputElement)) return;
        if (el.id === 'ssh-batch-toggle-all') {
          const next = el.checked;
          el.indeterminate = false;
          document.querySelectorAll('input[data-ssh-batch-host]').forEach((cb) => {
            if (cb instanceof HTMLInputElement && !cb.disabled) cb.checked = next;
          });
          return;
        }
        if (el.hasAttribute('data-ssh-batch-host')) {
          syncSshBatchToggleAll();
        }
      });

      window.addEventListener('lmcp:view-refreshed', () => {
        syncSshBatchToggleAll();
        bindSshModalListeners();
      });
      document.addEventListener('submit', (ev) => {
        const form = ev.target;
        if (form instanceof HTMLFormElement && form.id === 'ssh-batch-form') {
          ev.preventDefault();
          const btn = form.querySelector('[data-action="ssh-batch-run"]');
          if (btn instanceof HTMLButtonElement && !btn.disabled) btn.click();
        }
      });

      syncSshBatchToggleAll();
      bindSshModalListeners();

      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        if (!(el instanceof HTMLInputElement)) return;
        const key = el.getAttribute('data-ssh-setting');
        if (!key) return;
        const nextVal = el.checked;
        const isCmd = key === 'allowAiCommands';
        await window.lmcpRunConfirmToggle({
          el,
          nextVal,
          confirm: nextVal
            ? () =>
                window.lmcpConfirm({
                  title: isCmd ? 'Enable Global AI Commands?' : 'Enable Global AI SFTP Transfers?',
                  message: isCmd
                    ? 'AI clients will be allowed to run remote SSH commands on any host with per-host AI Commands enabled.'
                    : 'AI clients will be allowed to read, download, or upload files over SFTP on any host with per-host AI SFTP enabled.',
                  confirmLabel: 'Enable',
                  danger: true,
                })
            : undefined,
          syncVisual: (checked) => {
            const field = el.closest('.toggle-field');
            if (field) field.classList.toggle('danger-state', checked);
          },
          url: '/api/ssh/settings',
          payload: { [key]: nextVal },
          successMessage: 'Updated SSH setting',
          toastOptions: { type: 'success' },
          afterSave: () => refreshSshView(),
        });
      });

      const handleModalInputClear = (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement) || !target.closest) return;
        if (target.closest('#ssh-add-host-modal')) setSshModalError('ssh-add-host-error', '');
        if (target.closest('#ssh-import-hosts-modal')) setSshModalError('ssh-import-error', '');
        if (target.closest('#ssh-secret-modal')) setSshModalError('ssh-secret-error', '');
      };
      document.addEventListener('input', handleModalInputClear);
      document.addEventListener('change', handleModalInputClear);

      async function fetchJsonWithTimeout(url, body, timeoutMs) {
        try {
          const data = await window.lmcpPostJson(url, body, timeoutMs);
          return { ok: true, status: 200, data };
        } catch (err) {
          if (err && typeof err === 'object' && 'status' in err) {
            const status = Number(err.status) || 500;
            const data = err.data && typeof err.data === 'object' ? err.data : { ok: false, error: err.message || ('HTTP ' + status) };
            return { ok: false, status, data };
          }
          throw err;
        }
      }

      document.addEventListener('click', async (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
        if (!btn) return;
        const action = btn.getAttribute('data-action');
        try {
          if (action === 'ssh-add-host') {
            setSshModalError('ssh-add-host-error', '');
            const hostnameEl = document.getElementById('ssh-host-hostname');
            const portEl = document.getElementById('ssh-host-port');
            const rawHostname = (hostnameEl?.value || '').trim();
            const rawPort = portEl?.value === '' ? '22' : String(portEl?.value ?? '22').trim();
            const portNum = Number(rawPort);
            if (!rawHostname) {
              setSshModalError('ssh-add-host-error', 'Hostname / IP is required.');
              if (hostnameEl instanceof HTMLElement) hostnameEl.focus();
              window.showToast('Hostname / IP is required.', { type: 'error' });
              return;
            }
            if (/[\\0\\r\\n\\s]/.test(rawHostname)) {
              setSshModalError('ssh-add-host-error', 'Hostname / IP cannot contain spaces or control characters.');
              if (hostnameEl instanceof HTMLElement) hostnameEl.focus();
              window.showToast('Hostname / IP cannot contain spaces or control characters.', { type: 'error' });
              return;
            }
            if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
              setSshModalError('ssh-add-host-error', 'Port must be a whole number between 1 and 65535.');
              if (portEl instanceof HTMLElement) portEl.focus();
              window.showToast('Port must be a whole number between 1 and 65535.', { type: 'error' });
              return;
            }
            const payload = {
              name: (document.getElementById('ssh-host-name')?.value || '').trim(),
              hostname: rawHostname,
              port: portNum,
              username: (document.getElementById('ssh-host-username')?.value || '').trim(),
              group: (document.getElementById('ssh-host-group')?.value || '').trim(),
              identityFile: (document.getElementById('ssh-host-identity')?.value || '').trim(),
              proxyJump: (document.getElementById('ssh-host-jump')?.value || '').trim(),
              notes: (document.getElementById('ssh-host-notes')?.value || '').trim(),
              allowAiCommands: Boolean(document.getElementById('ssh-host-allow-cmd')?.checked),
              allowAiFiles: Boolean(document.getElementById('ssh-host-allow-files')?.checked),
              allowRemoteMcp: Boolean(document.getElementById('ssh-host-allow-remote')?.checked),
            };
            if (btn instanceof HTMLButtonElement) btn.disabled = true;
            try {
              await window.lmcpPostJson('/api/ssh/hosts', payload);
              resetAddHostModalFields();
              if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('ssh-add-host-modal');
              window.showToast('SSH host saved', { type: 'success' });
              await refreshSshView();
            } catch (err) {
              const msg = err && err.message ? err.message : String(err);
              setSshModalError('ssh-add-host-error', msg);
              window.showToast('Error: ' + msg, { type: 'error' });
            } finally {
              if (btn instanceof HTMLButtonElement) btn.disabled = false;
            }
          } else if (action === 'ssh-delete') {
            const id = btn.getAttribute('data-host-id') || '';
            const name = btn.getAttribute('data-host-name') || id;
            const ok = await window.lmcpConfirm({ title: 'Delete SSH Host', message: 'Delete SSH host "' + name + '"?', danger: true, confirmLabel: 'Delete' });
            if (!ok) return;
            if (btn instanceof HTMLButtonElement) btn.disabled = true;
            try {
              await window.lmcpPostJson('/api/ssh/hosts/delete', { id });
              window.showToast('Deleted ' + name, { type: 'success' });
              await refreshSshView();
            } finally {
              if (btn instanceof HTMLButtonElement) btn.disabled = false;
            }
          } else if (action === 'ssh-secret') {
            const id = btn.getAttribute('data-host-id') || '';
            const name = btn.getAttribute('data-host-name') || id;
            const idEl = document.getElementById('ssh-secret-host-id');
            const nameEl = document.getElementById('ssh-secret-host-name');
            if (idEl instanceof HTMLInputElement) idEl.value = id;
            if (nameEl) nameEl.textContent = name;
            resetSecretModalFields();
            if (typeof window.lmcpOpenDialog === 'function') {
              window.lmcpOpenDialog('ssh-secret-modal');
            } else {
              const dlg = document.getElementById('ssh-secret-modal');
              if (dlg instanceof HTMLDialogElement && !dlg.open) dlg.showModal();
            }
          } else if (action === 'ssh-secret-save') {
            setSshModalError('ssh-secret-error', '');
            const idEl = document.getElementById('ssh-secret-host-id');
            const nameEl = document.getElementById('ssh-secret-host-name');
            const id = idEl instanceof HTMLInputElement ? idEl.value : '';
            const name = (nameEl && nameEl.textContent) || id;
            if (!id) {
              setSshModalError('ssh-secret-error', 'No SSH host selected. Close this dialog and click the key icon on a host row.');
              return;
            }
            const pw = document.getElementById('ssh-secret-password')?.value || '';
            const pk = document.getElementById('ssh-secret-privatekey')?.value || '';
            const pp = document.getElementById('ssh-secret-passphrase')?.value || '';
            const clear = [];
            const secrets = {};
            if (document.getElementById('ssh-secret-clear-password')?.checked) {
              clear.push('password');
            } else if (pw) {
              secrets.password = pw;
            }
            if (document.getElementById('ssh-secret-clear-privatekey')?.checked) {
              clear.push('privateKey');
            } else if (pk) {
              secrets.privateKey = pk;
            }
            if (document.getElementById('ssh-secret-clear-passphrase')?.checked) {
              clear.push('passphrase');
            } else if (pp) {
              secrets.passphrase = pp;
            }
            if (Object.keys(secrets).length === 0 && clear.length === 0) {
              setSshModalError('ssh-secret-error', 'Enter a credential or select a field to clear.');
              return;
            }
            if (btn instanceof HTMLButtonElement) btn.disabled = true;
            try {
              await window.lmcpPostJson('/api/ssh/secrets', { id, secrets, merge: true, clear });
              resetSecretModalFields();
              if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('ssh-secret-modal');
              window.showToast('Updated SSH credentials for ' + name, { type: 'success' });
              await refreshSshView();
            } catch (err) {
              const msg = err && err.message ? err.message : String(err);
              setSshModalError('ssh-secret-error', msg);
              window.showToast('Error: ' + msg, { type: 'error' });
            } finally {
              if (btn instanceof HTMLButtonElement) btn.disabled = false;
            }
          } else if (action === 'ssh-test') {
            const id = btn.getAttribute('data-host-id') || '';
            const name = btn.getAttribute('data-host-name') || id;
            if (!id || sshTestInFlight.has(id)) return;
            sshTestInFlight.add(id);
            if (btn instanceof HTMLButtonElement) btn.disabled = true;
            try {
              const { data } = await fetchJsonWithTimeout('/api/ssh/test', { id, pinHostKey: false }, 15000);
              if (data.ok) {
                window.showToast('Connected to ' + name + ' (' + data.latencyMs + 'ms)', { type: 'success' });
              } else if (data.needsPin && data.fingerprint) {
                const pin = await window.lmcpConfirm({
                  title: 'Verify and Pin SSH Host Key',
                  message: 'Host "' + name + '" presented an unknown host key. Trust on first connect and pin it?',
                  details: 'Fingerprint: ' + data.fingerprint,
                  confirmLabel: 'Trust & Pin',
                });
                if (pin) {
                  await window.lmcpPostJson('/api/ssh/test', { id, pinHostKey: true });
                  window.showToast('Host key pinned for ' + name, { type: 'success' });
                  await refreshSshView();
                }
              } else {
                window.showToast('Test failed: ' + (data.error || 'Unknown error'), { type: 'error' });
              }
            } catch (err) {
              const msg = err && err.name === 'AbortError' ? 'Connection test timed out after 15s.' : (err && err.message ? err.message : String(err));
              window.showToast('Test failed: ' + msg, { type: 'error' });
            } finally {
              sshTestInFlight.delete(id);
              if (btn instanceof HTMLButtonElement) btn.disabled = false;
            }
          } else if (action === 'ssh-import-run') {
            setSshModalError('ssh-import-error', '');
            const format = document.getElementById('ssh-import-format')?.value || 'ssh-config';
            const content = document.getElementById('ssh-import-content')?.value || '';
            if (format === 'ansible' && !content.trim()) {
              setSshModalError('ssh-import-error', 'Paste Ansible INI inventory content to import.');
              const ce = document.getElementById('ssh-import-content');
              if (ce instanceof HTMLElement) ce.focus();
              return;
            }
            if (btn instanceof HTMLButtonElement) btn.disabled = true;
            try {
              const data = await window.lmcpPostJson('/api/ssh/import', { format, content: content.trim() ? content : undefined });
              resetImportModalFields();
              if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('ssh-import-hosts-modal');
              window.showToast('Imported ' + (data.added || 0) + ' new, ' + (data.updated || 0) + ' updated', { type: 'success' });
              await refreshSshView();
            } catch (err) {
              const msg = err && err.message ? err.message : String(err);
              setSshModalError('ssh-import-error', msg);
              window.showToast('Error: ' + msg, { type: 'error' });
            } finally {
              if (btn instanceof HTMLButtonElement) btn.disabled = false;
            }
          } else if (action === 'ssh-batch-run' || action === 'ssh-batch-retry') {
            if (sshBatchInFlight) return;
            const hosts = action === 'ssh-batch-retry'
              ? lastFailedHosts
              : Array.from(document.querySelectorAll('input[data-ssh-batch-host]:checked'))
                  .filter((el) => el instanceof HTMLInputElement && !el.disabled && el.value)
                  .map((el) => el.value);
            const command = action === 'ssh-batch-retry'
              ? lastBatchCmd
              : (document.getElementById('ssh-batch-cmd')?.value || '').trim();
            if (!hosts.length || !command) {
              window.showToast('Select at least one host and enter a command.', { type: 'warn' });
              return;
            }
            if (hosts.length > 1) {
              const confirmed = await window.lmcpConfirm({
                title: 'Run Command on Multiple Hosts?',
                message: 'Run this command on ' + hosts.length + ' SSH hosts?',
                details: command,
                confirmLabel: 'Run on ' + hosts.length + ' Hosts',
                danger: true,
              });
              if (!confirmed) return;
            }
            lastBatchCmd = command;
            sshBatchInFlight = true;
            if (btn instanceof HTMLButtonElement) btn.disabled = true;
            try {
              const { ok, data } = await fetchJsonWithTimeout('/api/ssh/exec-batch', { hosts, command }, 60000);
              if (!ok && data && data.error) {
                throw new Error(String(data.error));
              }
              lastFailedHosts = Array.isArray(data.failedHostIds) ? data.failedHostIds : [];
              const retryBtn = document.getElementById('btn-ssh-retry-failed');
              if (retryBtn) retryBtn.classList.toggle('hidden', lastFailedHosts.length === 0);
              const out = document.getElementById('ssh-batch-output');
              if (out) {
                out.classList.remove('hidden');
                const serialized = JSON.stringify(data.results || [], null, 2);
                out.textContent = serialized.length > MAX_BATCH_OUTPUT_CHARS
                  ? serialized.slice(0, MAX_BATCH_OUTPUT_CHARS) + '\\n… [output truncated at ' + MAX_BATCH_OUTPUT_CHARS + ' characters]'
                  : serialized;
              }
            } catch (err) {
              const msg = err && err.name === 'AbortError' ? 'Batch execution timed out after 60s.' : (err && err.message ? err.message : String(err));
              window.showToast('Error: ' + msg, { type: 'error' });
            } finally {
              sshBatchInFlight = false;
              if (btn instanceof HTMLButtonElement) btn.disabled = false;
            }
          }
        } catch (err) {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      });
    })();
  </script>`;

  return renderDashboardShell({
    title: 'Local SSH',
    activeId: 'ssh',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'ssh'),
    bodyHtml,
    scriptHtml,
    paused: Boolean(state.paused),
    advancedMode: Boolean(state.advancedMode ?? state.sharedSettings?.dashboardAdvancedMode),
  });
}
