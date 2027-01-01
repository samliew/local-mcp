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
 * @property {{ mode?: string, files?: number, chunks?: number, enabled?: boolean }} [indexStatus]
 */

/** @type {string} */
let activeMount = '';
/** @type {string} */
let activeRelPath = '';
/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;
let dirReqSeq = 0;
let previewReqSeq = 0;
let searchReqSeq = 0;
let checkpointReqSeq = 0;
let latestIsLocalhost = false;
let latestReadOnly = false;

const PREVIEWABLE_EXT_RE =
  /\.(txt|md|mdx|markdown|json|jsonc|ya?ml|toml|ini|log|csv|tsv|js|mjs|cjs|ts|mts|cts|tsx|jsx|py|go|rs|html?|css|scss|xml|sql|sh|ps1)$/i;

/**
 * Formats byte count into a compact human-readable label.
 *
 * @param {unknown} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Formats an ISO timestamp into a compact local date string.
 *
 * @param {unknown} iso
 * @returns {string}
 */
function formatMtime(iso) {
  if (typeof iso !== 'string' || !iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

const { selectTab } = initTabs(['mounts', 'browse', 'checkpoints', 'safety'], (tab) => {
  if (tab === 'browse' && activeMount) {
    void loadDirectory(activeMount, activeRelPath);
  } else if (tab === 'checkpoints') {
    void loadCheckpoints();
  }
});

/**
 * @param {FolderState | null} st
 */
function render(st) {
  if (!st) return;

  latestIsLocalhost = Boolean(st.isLocalhost);
  latestReadOnly = Boolean(st.readOnly);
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

  const idxBar = $('index-status-bar');
  if (idxBar) {
    const idx = st.indexStatus;
    if (idx) {
      const files = Number(idx.files ?? 0);
      const chunks = Number(idx.chunks ?? 0);
      const mode = String(idx.mode || 'keyword');
      idxBar.textContent = `Index: ${files} file${files === 1 ? '' : 's'}, ${chunks} chunk${chunks === 1 ? '' : 's'} (${mode})`;
    } else {
      idxBar.textContent = 'Index: unavailable';
    }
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
 * Loads a bounded text/Markdown preview for a file.
 *
 * @param {string} mount
 * @param {string} relPath
 */
async function previewFile(mount, relPath) {
  const card = $('file-preview-card');
  const titleEl = $('file-preview-title');
  const metaEl = $('file-preview-meta');
  const contentEl = $('file-preview-content');
  if (!card || !titleEl || !metaEl || !contentEl || !callServerTool) return;
  const seq = ++previewReqSeq;
  card.classList.remove('hidden');
  titleEl.textContent = `${mount}:${relPath}`;
  metaEl.textContent = 'Loading preview…';
  contentEl.textContent = '';
  try {
    const res = await callServerTool('folder_app_preview_file', { mount, path: relPath, maxBytes: 16384 });
    if (seq !== previewReqSeq) return;
    const size = formatBytes(res?.size);
    const mtime = formatMtime(res?.mtime);
    const trunc = res?.truncated ? ' (truncated to 16 KB)' : '';
    metaEl.textContent = `${size} · Modified ${mtime}${trunc}`;
    contentEl.textContent = String(res?.content ?? '');
  } catch (err) {
    if (seq !== previewReqSeq) return;
    metaEl.textContent = 'Preview unavailable';
    contentEl.textContent = err instanceof Error ? err.message : String(err);
  }
}

/**
 * Runs a quick semantic/keyword search via `folder_app_search`.
 *
 * @param {string} query
 */
async function runQuickSearch(query) {
  const box = $('search-results');
  const clearBtn = $('btn-search-clear');
  if (!box || !callServerTool) return;
  const trimmed = query.trim();
  if (!trimmed) {
    box.classList.add('hidden');
    clearBtn?.classList.add('hidden');
    clearEl(box);
    return;
  }
  const seq = ++searchReqSeq;
  box.classList.remove('hidden');
  clearBtn?.classList.remove('hidden');
  clearEl(box);
  box.appendChild(el('div', { className: 'muted', style: 'font-size:12px;' }, ['Searching…']));
  try {
    const res = await callServerTool('folder_app_search', {
      query: trimmed,
      mount: activeMount || undefined,
      limit: 8,
    });
    if (seq !== searchReqSeq) return;
    clearEl(box);
    const results = Array.isArray(res?.results) ? res.results : [];
    if (results.length === 0) {
      box.appendChild(el('div', { className: 'muted', style: 'font-size:12px;' }, ['No matching files found.']));
      return;
    }
    const list = el('div', { style: 'display:flex;flex-direction:column;gap:4px;' });
    for (const hit of results) {
      const mName = String(hit.mount || activeMount || '');
      const fPath = String(hit.path || '');
      const snippet = String(hit.snippet || hit.text || '')
        .replace(/\s+/g, ' ')
        .slice(0, 120);
      const btn = el(
        'button',
        {
          type: 'button',
          className: 'sm',
          style: 'text-align:left;justify-content:flex-start;flex-direction:column;align-items:flex-start;',
          onclick: () => {
            if (mName && fPath) void previewFile(mName, fPath);
          },
        },
        [
          el('span', { className: 'mono', style: 'font-size:12px;' }, [`${mName ? `${mName}:` : ''}${fPath}`]),
          ...(snippet ? [el('span', { className: 'muted', style: 'font-size:11px;' }, [snippet])] : []),
        ]
      );
      list.appendChild(btn);
    }
    box.appendChild(list);
  } catch (err) {
    if (seq !== searchReqSeq) return;
    clearEl(box);
    box.appendChild(
      el('div', { className: 'muted', style: 'font-size:12px;' }, [
        `Search failed: ${err instanceof Error ? err.message : String(err)}`,
      ])
    );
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
  wrap.setAttribute('aria-busy', 'true');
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
      const nextRelPath = relPath ? `${relPath}/${name}` : name;
      const canPreview = !isDir && PREVIEWABLE_EXT_RE.test(name) && Number(item.size ?? 0) <= 256 * 1024;
      const nameNode = isDir
        ? el(
            'button',
            {
              type: 'button',
              className: 'sm',
              onclick: () => {
                void loadDirectory(mount, nextRelPath);
              },
            },
            [`${name}/`]
          )
        : canPreview
          ? el(
              'button',
              {
                type: 'button',
                className: 'sm',
                title: 'Preview file',
                onclick: () => {
                  void previewFile(mount, nextRelPath);
                },
              },
              [el('span', { className: 'mono' }, [name])]
            )
          : el('span', { className: 'mono' }, [name]);
      tbody.appendChild(
        el('tr', {}, [
          el('td', {}, [nameNode]),
          el('td', { className: 'muted' }, [isDir ? 'Folder' : 'File']),
          el('td', { className: 'mono muted' }, [isDir ? '—' : formatBytes(item.size)]),
          el('td', { className: 'mono muted' }, [formatMtime(item.mtime)]),
        ])
      );
    }
    wrap.appendChild(
      el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Directory contents' }, [
        el('table', { 'aria-label': 'Directory contents' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { scope: 'col' }, ['Name']),
              el('th', { scope: 'col' }, ['Type']),
              el('th', { scope: 'col' }, ['Size']),
              el('th', { scope: 'col' }, ['Modified']),
            ]),
          ]),
          tbody,
        ]),
      ])
    );
  } catch (err) {
    if (seq !== dirReqSeq) return;
    if (sel) sel.value = activeMount;
    showToast(`Failed to open folder: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (seq === dirReqSeq) wrap.removeAttribute('aria-busy');
  }
}

/**
 * Loads grouped SQLite review checkpoints via `folder_app_list_checkpoints`.
 */
async function loadCheckpoints() {
  const wrap = $('checkpoints-wrap');
  if (!wrap || !callServerTool) return;
  const seq = ++checkpointReqSeq;
  wrap.setAttribute('aria-busy', 'true');
  try {
    const res = await callServerTool('folder_app_list_checkpoints', {});
    if (seq !== checkpointReqSeq) return;
    const list = Array.isArray(res?.checkpoints) ? res.checkpoints : [];
    const isLocal = typeof res?.isLocalhost === 'boolean' ? res.isLocalhost : latestIsLocalhost;
    clearEl(wrap);
    wrap.className = '';
    if (list.length === 0) {
      wrap.className = 'empty';
      wrap.textContent = 'No review checkpoints recorded yet.';
      return;
    }
    const container = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' });
    for (const ckpt of list) {
      const ckptId = String(ckpt.checkpointId || '');
      const status = String(ckpt.status || 'pending');
      const files = Array.isArray(ckpt.files) ? ckpt.files : [];
      const badgeKind = status === 'accepted' ? 'ok' : status === 'reverted' ? 'warn' : '';
      const actions = [];
      if (status === 'pending') {
        actions.push(
          el(
            'button',
            {
              type: 'button',
              className: 'sm primary',
              onclick: () => {
                void resolveCheckpoint(ckptId, 'accept');
              },
            },
            ['Accept']
          )
        );
        const revertDisabled = !isLocal || latestReadOnly;
        const revertTitle = !isLocal
          ? 'Revert is restricted to localhost callers'
          : latestReadOnly
            ? 'Blocked while Read-Only Mode is active'
            : 'Revert checkpoint snapshots newest-first';
        actions.push(
          el(
            'button',
            {
              type: 'button',
              className: 'sm',
              disabled: revertDisabled,
              title: revertTitle,
              onclick: () => {
                void resolveCheckpoint(ckptId, 'revert');
              },
            },
            ['Revert']
          )
        );
      }
      const fileNodes = files.map((/** @type {any} */ f) =>
        el('details', { style: 'margin-top:4px;' }, [
          el('summary', { className: 'mono', style: 'font-size:12px;cursor:pointer;' }, [
            `${String(f.path || '')} (${String(f.tool || '')})`,
          ]),
          el(
            'pre',
            {
              className: 'mono',
              style:
                'margin:4px 0 0;padding:6px;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:11px;background:var(--color-background-secondary, rgba(127,127,127,0.08));border-radius:6px;',
            },
            [String(f.diff || '(no diff)')]
          ),
        ])
      );
      container.appendChild(
        el(
          'div',
          {
            style:
              'padding:8px;border:1px solid var(--border, var(--color-border-primary, #2a2f3a));border-radius:6px;',
          },
          [
            el('div', { className: 'row-between', style: 'gap:6px;flex-wrap:wrap;' }, [
              el('div', { style: 'display:flex;flex-direction:column;gap:2px;' }, [
                el('strong', { style: 'font-size:12px;' }, [String(ckpt.title || ckptId)]),
                el('span', { className: 'muted mono', style: 'font-size:11px;' }, [
                  `${String(ckpt.mount || '')} · ${files.length} edit${files.length === 1 ? '' : 's'} · ${formatMtime(ckpt.createdAt)}`,
                ]),
              ]),
              el('div', { style: 'display:flex;align-items:center;gap:4px;' }, [
                el('span', { className: badgeKind ? `badge ${badgeKind}` : 'badge' }, [status.toUpperCase()]),
                ...actions,
              ]),
            ]),
            ...fileNodes,
          ]
        )
      );
    }
    wrap.appendChild(container);
  } catch (err) {
    if (seq !== checkpointReqSeq) return;
    clearEl(wrap);
    wrap.className = 'empty';
    wrap.textContent = `Failed to load checkpoints: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (seq === checkpointReqSeq) wrap.removeAttribute('aria-busy');
  }
}

/**
 * Resolves a pending review checkpoint via `folder_app_accept_checkpoint` or `folder_app_revert_checkpoint`.
 *
 * @param {string} checkpointId
 * @param {'accept' | 'revert'} action
 */
async function resolveCheckpoint(checkpointId, action) {
  if (!callServerTool || !checkpointId) return;
  try {
    const tool = action === 'accept' ? 'folder_app_accept_checkpoint' : 'folder_app_revert_checkpoint';
    await callServerTool(tool, { checkpoint_id: checkpointId });
    showToast(action === 'accept' ? 'Checkpoint accepted.' : 'Checkpoint reverted.');
    await loadCheckpoints();
  } catch (err) {
    showToast(`Checkpoint ${action} failed: ${err instanceof Error ? err.message : String(err)}`);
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

$('btn-refresh')?.addEventListener('click', () => {
  void refreshState();
  const browsePanel = $('panel-browse');
  if (browsePanel && !browsePanel.classList.contains('hidden') && activeMount) {
    void loadDirectory(activeMount, activeRelPath);
  }
  const ckptPanel = $('panel-checkpoints');
  if (ckptPanel && !ckptPanel.classList.contains('hidden')) {
    void loadCheckpoints();
  }
});
$('btn-checkpoints-refresh')?.addEventListener('click', () => {
  void loadCheckpoints();
});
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
$('search-form')?.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const input = /** @type {HTMLInputElement | null} */ ($('search-input'));
  void runQuickSearch(input?.value ?? '');
});
$('btn-search-clear')?.addEventListener('click', () => {
  const input = /** @type {HTMLInputElement | null} */ ($('search-input'));
  if (input) input.value = '';
  void runQuickSearch('');
});
$('btn-preview-close')?.addEventListener('click', () => {
  $('file-preview-card')?.classList.add('hidden');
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
