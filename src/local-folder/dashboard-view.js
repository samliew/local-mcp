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
 *   shellEnabled: boolean,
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

  const mountsHtml =
    state.mounts.length === 0
      ? '<p class="muted">No folders mounted yet. Click <strong>Pick Folder…</strong> to mount a local workspace.</p>'
      : `<table>
          <thead><tr><th>Workspace Alias</th><th>Local Path</th><th>Mode</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.mounts
              .map(
                (m) => `<tr>
                  <td class="mono">${escapeHtml(m.name)}</td>
                  <td class="mono">${escapeHtml(m.rootPath)}</td>
                  <td>${m.readOnly ? '<span class="pill warn">READ-ONLY</span>' : '<span class="pill ok">READ/WRITE</span>'}</td>
                  <td><button type="button" class="btn danger" onclick="removeMount('${escapeHtml(m.name)}')">Unmount</button></td>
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
                        : `<button type="button" class="btn" onclick="undoSnapshot('${escapeHtml(s.id)}')">1-Click Undo</button>`
                    }
                  </td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>`;

  const bodyHtml = `
    <section class="card">
      <h2>
        <span>Mounted Folders (${state.mounts.length})</span>
        <div class="row">
          <button type="button" class="btn primary" onclick="pickFolder()">Pick Folder…</button>
        </div>
      </h2>
      ${mountsHtml}
    </section>

    <section class="card">
      <h2>Folder Security Controls</h2>
      <div class="row">
        <button type="button" class="btn" onclick="toggleFolderSecurity('readOnly', ${state.readOnly ? 'false' : 'true'})">
          Read-Only Mode: ${state.readOnly ? 'ON' : 'OFF'}
        </button>
        <button type="button" class="btn${state.shellEnabled ? ' danger' : ''}" onclick="toggleFolderSecurity('shellEnabled', ${state.shellEnabled ? 'false' : 'true'})">
          Shell Execution: ${state.shellEnabled ? 'ON' : 'OFF (Default)'}
        </button>
        <span class="pill ok">Secret Guard: ACTIVE</span>
      </div>
    </section>

    <section class="card">
      <h2>Recent File Edits &amp; 1-Click Undo</h2>
      ${snapshotsHtml}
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
    async function pickFolder() {
      await postJson('/api/folder/mounts/pick', {});
      location.reload();
    }
    async function removeMount(name) {
      await postJson('/api/folder/mounts/remove', { name });
      location.reload();
    }
    async function toggleFolderSecurity(key, value) {
      await postJson('/api/folder/security', { [key]: value });
      location.reload();
    }
    async function undoSnapshot(id) {
      await postJson('/api/folder/snapshots/' + encodeURIComponent(id) + '/revert', {});
      window.showToast('Reverted file edit');
      location.reload();
    }
  </script>`;

  return renderDashboardShell({
    title: 'Local Folder',
    activeId: 'folder',
    navItems,
    bodyHtml,
    scriptHtml,
  });
}
