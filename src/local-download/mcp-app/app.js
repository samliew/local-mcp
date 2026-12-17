// @ts-check
import {
  $,
  appendKv,
  canMutate,
  clearEl,
  connectApp,
  el,
  initTabs,
  renderReadOnlyNotice,
  setBadge,
  showToast,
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

const { selectTab } = initTabs(['queue', 'plugin']);

/**
 * @param {number} bytes
 */
function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

/**
 * @param {DownloadState | null} st
 */
function render(st) {
  currentState = st;
  if (!st) return;

  const plugin = st.plugin ?? {};
  const pluginState = String(plugin.state || (plugin.installed ? 'stopped' : 'not_installed')).toLowerCase();
  const pluginRunning = pluginState === 'running';
  const downloads = Array.isArray(st.downloads) ? st.downloads : [];
  const mutable = canMutate(st) && pluginRunning;
  const canPause = Boolean(st.isLocalhost && st.toolProfile !== 'readonly' && pluginRunning);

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
        const actions = [];
        if (isDownloading) {
          actions.push(
            el(
              'button',
              {
                type: 'button',
                className: 'sm',
                disabled: !canPause,
                onclick: async () => {
                  if (!callServerTool) return;
                  await callServerTool('download_pause', { ids: [d.id] });
                  showToast('Paused download');
                  await refreshState();
                },
              },
              ['Pause']
            )
          );
        } else if (stLower !== 'complete') {
          actions.push(
            el(
              'button',
              {
                type: 'button',
                className: 'sm primary',
                disabled: !mutable,
                onclick: async () => {
                  if (!callServerTool) return;
                  await callServerTool('download_resume', { ids: [d.id] });
                  showToast('Resumed download');
                  await refreshState();
                },
              },
              ['Resume']
            )
          );
        }
        actions.push(
          el(
            'button',
            {
              type: 'button',
              className: 'sm danger',
              disabled: !mutable,
              onclick: async () => {
                if (!callServerTool) return;
                await callServerTool('download_remove', { ids: [d.id] });
                showToast('Removed download');
                await refreshState();
              },
            },
            ['Remove']
          )
        );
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
        el('table', {}, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', {}, ['File']),
              el('th', {}, ['Status']),
              el('th', {}, ['Progress']),
              el('th', {}, ['Speed']),
              el('th', {}, ['Actions']),
            ]),
          ]),
          tbody,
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
  try {
    const data = await callServerTool('download_app_get_state', {});
    if (data) render(/** @type {DownloadState} */ (data));
  } catch (err) {
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => void refreshState());

$('btn-pause-all')?.addEventListener('click', async () => {
  if (!callServerTool || !currentState?.isLocalhost || currentState?.toolProfile === 'readonly') return;
  try {
    await callServerTool('download_queue_control', { action: 'stop' });
    showToast('Paused download queue');
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

$('btn-add-dl')?.addEventListener('click', async () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-dl-url'));
  const url = inp?.value.trim() ?? '';
  if (!callServerTool || !url || !canMutate(currentState)) return;
  try {
    await callServerTool('download_add', { url });
    if (inp) inp.value = '';
    showToast('Download added');
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

connectApp({
  name: 'Local Download Queue',
  version: '0.10.0',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {DownloadState} */ (data);
    if (st.activeTab) selectTab(st.activeTab);
    render(st);
  },
})
  .then(({ callTool }) => {
    callServerTool = callTool;
    return refreshState();
  })
  .catch((err) => {
    setBadge($('badge-plugin'), 'OFFLINE', 'err');
    showToast(`Connect error: ${err instanceof Error ? err.message : String(err)}`);
  });
