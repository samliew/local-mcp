// @ts-check
import {
  $,
  appendKv,
  clearEl,
  connectApp,
  disablePanelActions,
  el,
  initTabs,
  renderReadOnlyNotice,
  setBadge,
  showToast,
  startAutoRefresh,
} from '../../shared/mcp-app-shell.js';

/**
 * @typedef {Object} FolderState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnly]
 * @property {boolean} [secretGuardEnabled]
 * @property {boolean} [shellEnabled]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 * @property {Array<{ name: string, rootPath: string, readOnly?: boolean }>} [mounts]
 */

/** @type {string} */
let activeMount = '';
/** @type {string} */
let activeRelPath = '';
/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;
let dirReqSeq = 0;

const { selectTab } = initTabs(['mounts', 'browse', 'safety'], (tab) => {
  if (tab === 'browse' && activeMount) {
    void loadDirectory(activeMount, activeRelPath);
  }
});

/**
 * @param {FolderState | null} st
 */
function render(st) {
  if (!st) return;

  const mounts = Array.isArray(st.mounts) ? st.mounts : [];
  setBadge(
    $('badge-mode'),
    st.readOnly ? 'READ-ONLY' : st.secretGuardEnabled !== false ? 'PROTECTED' : 'CUSTOM',
    st.readOnly ? 'warn' : 'ok'
  );
  setBadge($('badge-mounts'), `${mounts.length} folder${mounts.length === 1 ? '' : 's'}`);
  renderReadOnlyNotice($('readonly-notice'), st);

  const kpi = $('kpi-grid');
  if (kpi) {
    clearEl(kpi);
    appendKv(kpi, 'Mounted Folders', String(mounts.length));
    appendKv(kpi, 'Secret Guard', st.secretGuardEnabled !== false ? 'ON' : 'OFF');
    appendKv(kpi, 'Shell Execution', st.shellEnabled ? 'ON' : 'OFF');
  }

  // Sync mount selector
  const sel = /** @type {HTMLSelectElement | null} */ ($('mount-select'));
  if (sel) {
    clearEl(sel);
    if (mounts.length === 0) {
      activeMount = '';
      activeRelPath = '';
      sel.appendChild(el('option', { value: '' }, ['No mounted folders']));
    } else {
      if (!mounts.some((m) => m.name === activeMount)) {
        activeMount = mounts[0].name;
        activeRelPath = '';
      }
      for (const m of mounts) {
        sel.appendChild(el('option', { value: m.name }, [m.name]));
      }
      sel.value = activeMount;
    }
  }

  // Mounts table
  const wrap = $('mounts-wrap');
  if (wrap) {
    clearEl(wrap);
    wrap.className = '';
    if (mounts.length === 0) {
      wrap.className = 'empty';
      wrap.textContent = 'No folders mounted yet.';
    } else {
      const tbody = el('tbody');
      for (const m of mounts) {
        const browseBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm primary',
            onclick: () => {
              activeMount = m.name;
              activeRelPath = '';
              if (sel) sel.value = m.name;
              selectTab('browse');
            },
          },
          ['Browse']
        );
        tbody.appendChild(
          el('tr', {}, [
            el('td', { className: 'mono' }, [m.name]),
            el('td', { className: 'mono' }, [m.rootPath]),
            el('td', {}, [
              el('span', { className: m.readOnly ? 'badge warn' : 'badge ok' }, [
                m.readOnly ? 'READ-ONLY' : 'READ/WRITE',
              ]),
            ]),
            el('td', {}, [browseBtn]),
          ])
        );
      }
      wrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Mounted folders' }, [
          el('table', { 'aria-label': 'Mounted folders' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Alias']),
                el('th', { scope: 'col' }, ['Path']),
                el('th', { scope: 'col' }, ['Mode']),
                el('th', { scope: 'col' }, ['Action']),
              ]),
            ]),
            tbody,
          ]),
        ])
      );
    }
  }

  // Safety tab
  const safety = $('safety-wrap');
  if (safety) {
    clearEl(safety);
    safety.className = '';
    const rows = [
      ['Read-Only Mode', st.readOnly ? 'ON' : 'OFF'],
      ['Secret Guard', st.secretGuardEnabled !== false ? 'ON' : 'OFF'],
      ['Shell Execution', st.shellEnabled ? 'ON' : 'OFF'],
    ];
    for (const [label, val] of rows) {
      safety.appendChild(
        el(
          'div',
          {
            className: 'row-between',
            style: 'padding:6px 0;border-bottom:1px solid var(--border, var(--color-border-primary, #2a2f3a));',
          },
          [el('span', {}, [label]), el('span', { className: 'badge' }, [val])]
        )
      );
    }
  }
}

/**
 * @param {string} mount
 * @param {string} relPath
 */
async function loadDirectory(mount, relPath) {
  const wrap = $('dir-wrap');
  const pathEl = $('current-path');
  const upBtn = /** @type {HTMLButtonElement | null} */ ($('btn-dir-up'));
  const sel = /** @type {HTMLSelectElement | null} */ ($('mount-select'));
  if (!wrap || !callServerTool || !mount) return;
  const seq = ++dirReqSeq;
  try {
    const res = await callServerTool('folder_app_list_dir', { mount, path: relPath || undefined });
    if (seq !== dirReqSeq) return;
    activeMount = mount;
    activeRelPath = relPath;
    if (sel) sel.value = mount;
    if (pathEl) pathEl.textContent = relPath ? `/${relPath}` : '/';
    if (upBtn) upBtn.disabled = !relPath;
    const entries = Array.isArray(res?.items) ? res.items : Array.isArray(res?.entries) ? res.entries : [];
    clearEl(wrap);
    wrap.className = '';
    if (entries.length === 0) {
      wrap.className = 'empty';
      wrap.textContent = 'Folder is empty.';
      return;
    }
    const tbody = el('tbody');
    for (const item of entries) {
      const name = String(item.name || '');
      const isDir = item.type === 'dir' || item.type === 'directory';
      const nameNode = isDir
        ? el(
            'button',
            {
              type: 'button',
              className: 'sm',
              onclick: () => {
                const nextRelPath = relPath ? `${relPath}/${name}` : name;
                void loadDirectory(mount, nextRelPath);
              },
            },
            [`${name}/`]
          )
        : el('span', { className: 'mono' }, [name]);
      tbody.appendChild(
        el('tr', {}, [el('td', {}, [nameNode]), el('td', { className: 'muted' }, [isDir ? 'Folder' : 'File'])])
      );
    }
    wrap.appendChild(
      el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Directory contents' }, [
        el('table', { 'aria-label': 'Directory contents' }, [
          el('thead', {}, [el('tr', {}, [el('th', { scope: 'col' }, ['Name']), el('th', { scope: 'col' }, ['Type'])])]),
          tbody,
        ]),
      ])
    );
  } catch (err) {
    if (seq !== dirReqSeq) return;
    if (sel) sel.value = activeMount;
    showToast(`Failed to open folder: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function refreshState() {
  if (!callServerTool) return;
  const seq = ++refreshSeq;
  try {
    const data = await callServerTool('folder_app_get_state', {});
    if (seq !== refreshSeq) return;
    if (data) render(/** @type {FolderState} */ (data));
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => void refreshState());
$('mount-select')?.addEventListener('change', (ev) => {
  const nextMount = /** @type {HTMLSelectElement} */ (ev.target).value;
  if (nextMount) void loadDirectory(nextMount, '');
});
$('btn-dir-up')?.addEventListener('click', () => {
  if (!activeRelPath || !activeMount) return;
  const parts = activeRelPath.split('/').filter(Boolean);
  parts.pop();
  const nextRelPath = parts.join('/');
  void loadDirectory(activeMount, nextRelPath);
});

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

connectApp({
  name: 'Local Folder & Mounts',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {FolderState} */ (data);
    if (st.activeTab) selectTab(st.activeTab);
    render(st);
  },
  onClose: () => {
    autoRefreshHandle?.stop();
    autoRefreshHandle = null;
    callServerTool = null;
    setBadge($('badge-mode'), 'DISCONNECTED', 'err');
    disablePanelActions();
    showToast('Connection to host closed');
  },
  onError: (err) => {
    setBadge($('badge-mode'), 'ERROR', 'err');
    showToast(`Host error: ${err.message}`);
  },
})
  .then(({ callTool }) => {
    callServerTool = callTool;
    autoRefreshHandle?.stop();
    autoRefreshHandle = startAutoRefresh(() => refreshState(), 15_000);
    return refreshState();
  })
  .catch((err) => {
    setBadge($('badge-mode'), 'OFFLINE', 'err');
    disablePanelActions();
    showToast(`Connect error: ${err instanceof Error ? err.message : String(err)}`);
  });
