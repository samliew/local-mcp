// @ts-check
import { escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';

/**
 * Renders the `Local Folder` dashboard view (`/folder`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   mounts: import('./mount-manager.js').FolderMount[],
 *   snapshots: import('./snapshot-store.js').FileSnapshotRecord[],
 *   presets: import('./tools/preset-shell-tools.js').CommandPreset[],
 *   readOnly: boolean,
 *   secretGuardEnabled?: boolean,
 *   shellEnabled: boolean,
 *   disabledTools?: string[],
 *   availableTools?: string[],
 *   jobs?: Array<{ id: string, command: string, cwd: string, status: string, startedAt?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 * }} state
 * @returns {string}
 */
export function renderFolderDashboardView(state) {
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

  const secretGuardEnabled = state.secretGuardEnabled !== false;
  const disabledSet = new Set(state.disabledTools ?? []);
  const toolNames = Array.from(new Set([...(state.availableTools ?? []), ...(state.disabledTools ?? [])])).sort();
  const jobs = state.jobs ?? [];

  const mountsHtml =
    state.mounts.length === 0
      ? '<p class="muted">No folders mounted yet. Click <strong>Pick Folder…</strong> or enter a path below.</p>'
      : `<table>
          <thead><tr><th>Workspace Alias</th><th>Local Path</th><th>Mode</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.mounts
              .map(
                (m) => `<tr>
                  <td class="mono">${escapeHtml(m.name)}</td>
                  <td class="mono">${escapeHtml(m.rootPath)}</td>
                  <td>${m.readOnly ? '<span class="pill warn">READ-ONLY</span>' : '<span class="pill ok">READ/WRITE</span>'}</td>
                  <td><button type="button" class="btn danger" data-action="remove-mount" data-name="${escapeHtml(m.name)}">Unmount</button></td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>`;

  const presetsHtml =
    state.presets.length === 0
      ? '<p class="muted">No command presets configured. Add a safe preset or click <strong>Suggest from Mount</strong>.</p>'
      : `<table>
          <thead><tr><th>Name</th><th>Command</th><th>CWD</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.presets
              .map(
                (p, idx) => `<tr>
                  <td class="mono">${escapeHtml(p.name)}</td>
                  <td class="mono">${escapeHtml([p.command, ...(p.args ?? [])].join(' '))}</td>
                  <td class="mono">${escapeHtml(p.mount ?? '(any mount)')}</td>
                  <td><button type="button" class="btn danger" data-action="delete-preset" data-index="${idx}">Remove</button></td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>`;

  const jobsHtml =
    jobs.length === 0
      ? '<p class="muted">No active or recent background jobs.</p>'
      : `<table>
          <thead><tr><th>Job ID</th><th>Command</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            ${jobs
              .map(
                (j) => `<tr>
                  <td class="mono">${escapeHtml(j.id)}</td>
                  <td class="mono">${escapeHtml(j.command)}</td>
                  <td><span class="pill ${j.status === 'running' ? 'info' : 'ok'}">${escapeHtml(j.status)}</span></td>
                  <td>${
                    j.status === 'running'
                      ? `<button type="button" class="btn danger" data-action="stop-job" data-job-id="${escapeHtml(j.id)}">Stop Job</button>`
                      : '<span class="muted">—</span>'
                  }</td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>`;

  const snapshotsHtml =
    state.snapshots.length === 0
      ? '<p class="muted">No file edits recorded yet.</p>'
      : `<table>
          <thead><tr><th>Time</th><th>Tool</th><th>File</th><th>Undo</th></tr></thead>
          <tbody>
            ${state.snapshots
              .map(
                (s) => `<tr>
                  <td class="muted">${escapeHtml(s.timestamp)}</td>
                  <td class="mono">${escapeHtml(s.tool)}</td>
                  <td class="mono">${escapeHtml(s.mountName)}/${escapeHtml(s.relPath)}</td>
                  <td>
                    ${
                      s.reverted
                        ? '<span class="pill">Reverted</span>'
                        : `<button type="button" class="btn" data-action="undo-snapshot" data-snapshot-id="${escapeHtml(s.id)}">1-Click Undo</button>`
                    }
                  </td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>`;

  const toolTogglesHtml =
    toolNames.length === 0
      ? ''
      : `<div style="margin-top:14px;">
          <h3>Per-Tool Access Controls</h3>
          <div class="row">
            ${toolNames
              .map((t) => {
                const enabled = !disabledSet.has(t);
                return `<label class="pill" style="cursor:pointer;">
                  <input type="checkbox" data-action="toggle-tool" data-tool="${escapeHtml(t)}" ${enabled ? 'checked' : ''} style="width:auto;" />
                  <span class="mono">${escapeHtml(t)}</span>
                </label>`;
              })
              .join('\n')}
          </div>
        </div>`;

  const auditRowsHtml = (state.audit ?? [])
    .slice(0, 25)
    .map(
      (e) => `<tr>
        <td class="muted">${escapeHtml(String(e.timestamp ?? ''))}</td>
        <td class="mono">${escapeHtml(String(e.toolName ?? e.method ?? ''))}</td>
        <td><span class="pill ${e.decision === 'allowed' ? 'ok' : e.decision === 'denied' ? 'err' : 'warn'}">${escapeHtml(String(e.decision ?? ''))}</span></td>
      </tr>`
    )
    .join('\n');

  const firstMount = state.mounts[0]?.name ?? '';

  const bodyHtml = `
    <section class="card">
      <h2>
        <span>Mounted Folders (${state.mounts.length})</span>
        <div class="row">
          <button type="button" class="btn primary" data-action="pick-folder">Pick Folder…</button>
        </div>
      </h2>
      ${mountsHtml}
      <div class="row" style="margin-top:12px;">
        <input type="text" id="manual-mount-path" placeholder="C:\\Projects\\my-app or /path/to/repo" style="flex:1;min-width:220px;" />
        <label class="pill" style="cursor:pointer;"><input type="checkbox" id="manual-mount-ro" style="width:auto;" /> Read-Only</label>
        <button type="button" class="btn" data-action="add-mount">Mount Path</button>
      </div>
    </section>

    <section class="card">
      <h2>Folder Security Controls</h2>
      <div class="row">
        <button type="button" class="btn" data-action="toggle-security" data-key="readOnly" data-value="${state.readOnly ? 'false' : 'true'}">
          Read-Only Mode: ${state.readOnly ? 'ON' : 'OFF'}
        </button>
        <button type="button" class="btn" data-action="toggle-security" data-key="secretGuardEnabled" data-value="${secretGuardEnabled ? 'false' : 'true'}">
          Secret Guard: ${secretGuardEnabled ? 'ACTIVE' : 'OFF'}
        </button>
        <button type="button" class="btn${state.shellEnabled ? ' danger' : ''}" data-action="toggle-security" data-key="shellEnabled" data-value="${state.shellEnabled ? 'false' : 'true'}">
          Shell Execution: ${state.shellEnabled ? 'ON' : 'OFF (Default)'}
        </button>
      </div>
      ${toolTogglesHtml}
    </section>

    <section class="card">
      <h2>
        <span>Command Presets (${state.presets.length})</span>
        <div class="row">
          <button type="button" class="btn" data-action="suggest-presets" data-mount="${escapeHtml(firstMount)}">Suggest from Mount</button>
        </div>
      </h2>
      ${presetsHtml}
      <div class="row" style="margin-top:12px;">
        <input type="text" id="preset-name" placeholder="Preset name (e.g. test)" style="max-width:160px;" />
        <input type="text" id="preset-cmd" placeholder="Command (e.g. npm test)" style="flex:1;min-width:180px;" />
        <input type="text" id="preset-cwd" placeholder="Optional mount alias" style="max-width:160px;" />
        <button type="button" class="btn primary" data-action="add-preset">Add Preset</button>
      </div>
    </section>

    <section class="card">
      <h2>Background Jobs (${jobs.length})</h2>
      ${jobsHtml}
    </section>

    <section class="card">
      <h2>Recent File Edits &amp; 1-Click Undo</h2>
      ${snapshotsHtml}
    </section>

    <section class="card">
      <h2>Recent Folder Audit Log</h2>
      <table>
        <thead><tr><th>Time</th><th>Tool</th><th>Decision</th></tr></thead>
        <tbody id="folder-audit-tbody">${auditRowsHtml}</tbody>
      </table>
    </section>
  `;

  const presetsJson = JSON.stringify(state.presets).replace(/</g, '\\u003c');
  const disabledJson = JSON.stringify(state.disabledTools ?? []).replace(/</g, '\\u003c');

  const scriptHtml = `<script>
    (function () {
      let currentPresets = ${presetsJson};
      let currentDisabledTools = new Set(${disabledJson});

      document.addEventListener('click', async (ev) => {
        const el = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        try {
          if (action === 'pick-folder') {
            await window.lmcpPostJson('/api/folder/mounts/pick', {});
            location.reload();
          } else if (action === 'add-mount') {
            const pathInput = document.getElementById('manual-mount-path');
            const roInput = document.getElementById('manual-mount-ro');
            const folderPath = pathInput && 'value' in pathInput ? pathInput.value.trim() : '';
            const readOnly = roInput && 'checked' in roInput ? Boolean(roInput.checked) : false;
            if (!folderPath) throw new Error('Enter a folder path');
            await window.lmcpPostJson('/api/folder/mounts/add', { path: folderPath, readOnly });
            window.showToast('Mounted folder');
            location.reload();
          } else if (action === 'remove-mount') {
            const name = el.getAttribute('data-name') || '';
            await window.lmcpPostJson('/api/folder/mounts/remove', { name });
            window.showToast('Unmounted ' + name);
            location.reload();
          } else if (action === 'toggle-security') {
            const key = el.getAttribute('data-key') || '';
            const value = el.getAttribute('data-value') === 'true';
            if (key === 'shellEnabled' && value && !window.confirm('Enable unrestricted shell tool (run_command)?')) {
              return;
            }
            if (key === 'secretGuardEnabled' && !value && !window.confirm('Disable Secret Guard (.env/.git/.ssh protection)?')) {
              return;
            }
            await window.lmcpPostJson('/api/folder/security', { [key]: value });
            window.showToast('Security settings updated');
            location.reload();
          } else if (action === 'add-preset') {
            const name = ((document.getElementById('preset-name') || {}).value || '').trim();
            const command = ((document.getElementById('preset-cmd') || {}).value || '').trim();
            const cwd = ((document.getElementById('preset-cwd') || {}).value || '').trim();
            if (!name || !command) throw new Error('Preset name and command are required');
            const next = [...currentPresets, Object.assign({ name, command }, cwd ? { cwd } : {})];
            await window.lmcpPostJson('/api/folder/presets', { presets: next });
            window.showToast('Preset added');
            location.reload();
          } else if (action === 'delete-preset') {
            const idx = Number(el.getAttribute('data-index'));
            const next = currentPresets.filter((_, i) => i !== idx);
            await window.lmcpPostJson('/api/folder/presets', { presets: next });
            window.showToast('Preset removed');
            location.reload();
          } else if (action === 'suggest-presets') {
            const mount = el.getAttribute('data-mount') || '';
            if (!mount) throw new Error('Mount a folder first');
            const res = await fetch('/api/folder/presets/suggest?mount=' + encodeURIComponent(mount));
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
            const suggested = Array.isArray(data.presets) ? data.presets : [];
            if (suggested.length === 0) {
              window.showToast('No presets detected in ' + mount);
              return;
            }
            const existingNames = new Set(currentPresets.map((p) => p.name));
            const merged = [...currentPresets, ...suggested.filter((p) => !existingNames.has(p.name))];
            await window.lmcpPostJson('/api/folder/presets', { presets: merged });
            window.showToast('Added ' + (merged.length - currentPresets.length) + ' suggested presets');
            location.reload();
          } else if (action === 'stop-job') {
            const jobId = el.getAttribute('data-job-id') || '';
            await window.lmcpPostJson('/api/folder/jobs/' + encodeURIComponent(jobId) + '/stop', {});
            window.showToast('Stopped job ' + jobId);
            location.reload();
          } else if (action === 'undo-snapshot') {
            const id = el.getAttribute('data-snapshot-id') || '';
            try {
              await window.lmcpPostJson('/api/folder/snapshots/' + encodeURIComponent(id) + '/revert', {});
            } catch (err) {
              if (String(err.message).toLowerCase().includes('modified') && window.confirm(err.message + ' Force revert anyway?')) {
                await window.lmcpPostJson('/api/folder/snapshots/' + encodeURIComponent(id) + '/revert', { force: true });
              } else {
                throw err;
              }
            }
            window.showToast('Reverted file edit');
            location.reload();
          }
        } catch (err) {
          window.showToast('Error: ' + err.message);
        }
      });

      document.addEventListener('change', async (ev) => {
        const el = ev.target instanceof Element ? ev.target : null;
        if (!el || el.getAttribute('data-action') !== 'toggle-tool') return;
        const toolName = el.getAttribute('data-tool') || '';
        const enabled = el instanceof HTMLInputElement ? el.checked : true;
        if (enabled) currentDisabledTools.delete(toolName);
        else currentDisabledTools.add(toolName);
        try {
          await window.lmcpPostJson('/api/folder/security', { disabledTools: Array.from(currentDisabledTools) });
          window.showToast((enabled ? 'Enabled ' : 'Disabled ') + toolName);
        } catch (err) {
          window.showToast('Error: ' + err.message);
        }
      });

      window.addEventListener('lmcp:entry', (ev) => {
        const e = ev.detail;
        const tbody = document.getElementById('folder-audit-tbody');
        if (!e || e.transport !== 'folder' || !tbody) return;
        const tr = document.createElement('tr');
        const cls = e.decision === 'allowed' ? 'ok' : e.decision === 'denied' ? 'err' : 'warn';
        tr.innerHTML =
          '<td class="muted">' +
          window.escapeHtml(e.timestamp || '') +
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
    })();
  </script>`;

  return renderDashboardShell({
    title: 'Local Folder',
    activeId: 'folder',
    navItems,
    bodyHtml,
    scriptHtml,
  });
}
