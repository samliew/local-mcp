// @ts-check
import {
  $,
  appendKv,
  canMutate,
  clearEl,
  connectApp,
  disablePanelActions,
  el,
  fmtBytes,
  initTabs,
  renderReadOnlyNotice,
  setBadge,
  showToast,
  startAutoRefresh,
} from '../../shared/mcp-app-shell.js';

/**
 * @typedef {Object} DownloadState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnly]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 * @property {{ state?: string, installed?: boolean, version?: string | null, downloadDir?: string }} [plugin]
 * @property {{ blockInternalUrls?: boolean, allowTorrents?: boolean, allowFtp?: boolean, allowMediaDownload?: boolean }} [settings]
 * @property {Array<{ id: number, name?: string, url?: string, status?: string, size?: number, downloaded?: number, speed?: number }>} [downloads]
 */

/** @type {DownloadState | null} */
let currentState = null;
/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;

const { selectTab } = initTabs(['queue', 'plugin']);

/**
 * @param {DownloadState | null} st
 * @returns {boolean}
 */
function isPluginRunning(st) {
  const plugin = st?.plugin ?? {};
  const pluginState = String(plugin.state || (plugin.installed ? 'stopped' : 'not_installed')).toLowerCase();
  return pluginState === 'running';
}

/**
 * @param {DownloadState | null} st
 * @returns {boolean}
 */
function canPauseQueue(st) {
  return Boolean(st?.isLocalhost && st?.toolProfile !== 'readonly' && isPluginRunning(st));
}

/**
 * @param {DownloadState | null} st
 */
function render(st) {
  currentState = st;
  if (!st) return;

  const plugin = st.plugin ?? {};
  const pluginState = String(plugin.state || (plugin.installed ? 'stopped' : 'not_installed')).toLowerCase();
  const pluginRunning = isPluginRunning(st);
  const downloads = Array.isArray(st.downloads) ? st.downloads : [];
  const mutable = canMutate(st) && pluginRunning;
  const canPause = canPauseQueue(st);

  setBadge(
    $('badge-plugin'),
    pluginState.toUpperCase().replace(/_/g, ' '),
    pluginRunning ? 'ok' : pluginState === 'crashed' ? 'err' : 'warn'
  );
  setBadge($('badge-count'), `${downloads.length} item${downloads.length === 1 ? '' : 's'}`);
  renderReadOnlyNotice($('readonly-notice'), st);

  const pauseAllBtn = /** @type {HTMLButtonElement | null} */ ($('btn-pause-all'));
  if (pauseAllBtn) pauseAllBtn.disabled = !canPause;
  const urlInp = /** @type {HTMLInputElement | null} */ ($('input-dl-url'));
  const addBtn = /** @type {HTMLButtonElement | null} */ ($('btn-add-dl'));
  if (urlInp) urlInp.disabled = !mutable;
  if (addBtn) addBtn.disabled = !mutable;

  // Queue table
  const wrap = $('queue-wrap');
  if (wrap) {
    clearEl(wrap);
    wrap.className = '';
    if (!plugin.installed) {
      wrap.className = 'empty';
      wrap.textContent = 'Downloader Plugin is not installed.';
    } else if (!pluginRunning) {
      wrap.className = 'empty';
      wrap.textContent = 'Downloader Plugin is not running.';
    } else if (downloads.length === 0) {
      wrap.className = 'empty';
      wrap.textContent = 'No downloads yet.';
    } else {
      const tbody = el('tbody');
      for (const d of downloads) {
        const status = String(d.status || 'Unknown');
        const stLower = status.toLowerCase();
        const size = Number(d.size || 0);
        const done = Number(d.downloaded || 0);
        const pct = size > 0 ? Math.min(100, Math.round((done / size) * 100)) : stLower === 'complete' ? 100 : 0;
        const isDownloading = stLower === 'downloading';
        /** @type {HTMLButtonElement[]} */
        const actions = [];
        /** @type {Array<{ btn: HTMLButtonElement, allow: () => boolean }>} */
        const actionMeta = [];

        /**
         * @param {string} toolName
         * @param {string} toastMsg
         * @param {() => boolean} guard
         */
        const runRowAction = async (toolName, toastMsg, guard) => {
          if (!callServerTool || !guard()) return;
          for (const b of actions) b.disabled = true;
          try {
            await callServerTool(toolName, { ids: [d.id] });
            showToast(toastMsg);
            await refreshState();
          } catch (err) {
            showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            if (callServerTool !== null) {
              for (const entry of actionMeta) {
                if (entry.btn.isConnected) entry.btn.disabled = !entry.allow();
              }
            }
          }
        };

        if (isDownloading) {
          const pauseBtn = /** @type {HTMLButtonElement} */ (
            el(
              'button',
              {
                type: 'button',
                className: 'sm',
                disabled: !canPause,
                onclick: () =>
                  void runRowAction('download_pause', 'Paused download', () => canPauseQueue(currentState)),
              },
              ['Pause']
            )
          );
          actions.push(pauseBtn);
          actionMeta.push({ btn: pauseBtn, allow: () => canPauseQueue(currentState) });
        } else if (stLower !== 'complete') {
          const resumeBtn = /** @type {HTMLButtonElement} */ (
            el(
              'button',
              {
                type: 'button',
                className: 'sm primary',
                disabled: !mutable,
                onclick: () =>
                  void runRowAction(
                    'download_resume',
                    'Resumed download',
                    () => canMutate(currentState) && isPluginRunning(currentState)
                  ),
              },
              ['Resume']
            )
          );
          actions.push(resumeBtn);
          actionMeta.push({ btn: resumeBtn, allow: () => canMutate(currentState) && isPluginRunning(currentState) });
        }
        const removeBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: 'sm danger',
              disabled: !mutable,
              onclick: () =>
                void runRowAction(
                  'download_remove',
                  'Removed download',
                  () => canMutate(currentState) && isPluginRunning(currentState)
                ),
            },
            ['Remove']
          )
        );
        actions.push(removeBtn);
        actionMeta.push({ btn: removeBtn, allow: () => canMutate(currentState) && isPluginRunning(currentState) });

        tbody.appendChild(
          el('tr', {}, [
            el('td', { className: 'mono' }, [String(d.name || d.url || `#${d.id}`)]),
            el('td', {}, [
              el(
                'span',
                { className: stLower === 'complete' ? 'badge ok' : stLower === 'error' ? 'badge err' : 'badge' },
                [status]
              ),
            ]),
            el('td', { className: 'mono' }, [`${pct}% (${fmtBytes(done)})`]),
            el('td', { className: 'mono' }, [d.speed ? `${fmtBytes(d.speed)}/s` : '—']),
            el('td', {}, [el('div', { className: 'actions' }, actions)]),
          ])
        );
      }
      wrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Download queue' }, [
          el('table', { 'aria-label': 'Download queue' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['File']),
                el('th', { scope: 'col' }, ['Status']),
                el('th', { scope: 'col' }, ['Progress']),
                el('th', { scope: 'col' }, ['Speed']),
                el('th', { scope: 'col' }, ['Actions']),
              ]),
            ]),
            tbody,
          ]),
        ])
      );
    }
  }

  // Plugin tab
  const kpi = $('plugin-kpi');
  if (kpi) {
    clearEl(kpi);
    appendKv(kpi, 'Downloader Plugin', pluginState.toUpperCase().replace(/_/g, ' '));
    appendKv(kpi, 'Version', plugin.version ? `v${plugin.version}` : plugin.installed ? 'Installed' : 'Not Installed');
    appendKv(kpi, 'Download Folder', plugin.downloadDir || 'Default');
  }
  const safety = $('plugin-safety');
  if (safety) {
    clearEl(safety);
    safety.className = '';
    const s = st.settings ?? {};
    const rows = [
      ['Block Internal Network URLs', s.blockInternalUrls !== false ? 'ON' : 'OFF'],
      ['Allow Torrent & Magnet Links', s.allowTorrents ? 'ON' : 'OFF'],
      ['Allow FTP / FTPS', s.allowFtp ? 'ON' : 'OFF'],
      ['Allow Video & Audio Downloads', s.allowMediaDownload ? 'ON' : 'OFF'],
    ];
    for (const [label, val] of rows) {
      safety.appendChild(
        el(
          'div',
          {
            className: 'row-between',
            style: 'padding:6px 0;border-bottom:1px solid var(--color-border-primary,#e5e7eb);',
          },
          [el('span', {}, [label]), el('span', { className: 'badge' }, [val])]
        )
      );
    }
  }
}

async function refreshState() {
  if (!callServerTool) return;
  const seq = ++refreshSeq;
  try {
    const data = await callServerTool('download_app_get_state', {});
    if (seq !== refreshSeq) return;
    if (data) render(/** @type {DownloadState} */ (data));
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => void refreshState());

$('btn-pause-all')?.addEventListener('click', async () => {
  if (!callServerTool || !canPauseQueue(currentState)) return;
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-pause-all'));
  if (btn) btn.disabled = true;
  try {
    await callServerTool('download_queue_control', { action: 'stop' });
    showToast('Paused download queue');
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (btn && btn.isConnected && callServerTool !== null) btn.disabled = !canPauseQueue(currentState);
  }
});

$('btn-add-dl')?.addEventListener('click', async () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-dl-url'));
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-add-dl'));
  const url = inp?.value.trim() ?? '';
  if (!callServerTool || !url || !canMutate(currentState) || !isPluginRunning(currentState)) return;
  if (btn) btn.disabled = true;
  if (inp) inp.disabled = true;
  try {
    await callServerTool('download_add', { url });
    if (inp) inp.value = '';
    showToast('Download added');
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    const allow = Boolean(callServerTool !== null && canMutate(currentState) && isPluginRunning(currentState));
    if (btn && btn.isConnected) btn.disabled = !allow;
    if (inp && inp.isConnected) inp.disabled = !allow;
  }
});

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

connectApp({
  name: 'Local Download Queue',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {DownloadState} */ (data);
    if (st.activeTab) selectTab(st.activeTab);
    render(st);
  },
  onClose: () => {
    autoRefreshHandle?.stop();
    autoRefreshHandle = null;
    callServerTool = null;
    setBadge($('badge-plugin'), 'DISCONNECTED', 'err');
    disablePanelActions();
    showToast('Connection to host closed');
  },
  onError: (err) => {
    setBadge($('badge-plugin'), 'ERROR', 'err');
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
    setBadge($('badge-plugin'), 'OFFLINE', 'err');
    disablePanelActions();
    showToast(`Connect error: ${err instanceof Error ? err.message : String(err)}`);
  });
