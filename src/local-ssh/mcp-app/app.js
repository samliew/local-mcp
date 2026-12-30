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

/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;

initTabs(['hosts', 'safety']);

/**
 * @param {Record<string, any> | null} st
 */
function render(st) {
  if (!st) return;
  const svcState = String(st.state || 'running').toLowerCase();
  const hosts = Array.isArray(st.hosts) ? st.hosts : [];

  setBadge(
    $('badge-status'),
    st.readOnly ? 'READ-ONLY' : svcState.toUpperCase(),
    st.readOnly ? 'warn' : svcState === 'running' ? 'ok' : 'warn'
  );
  setBadge($('badge-count'), `${hosts.length} host${hosts.length === 1 ? '' : 's'}`);
  renderReadOnlyNotice($('readonly-notice'), st);

  const wrap = $('hosts-wrap');
  if (wrap) {
    clearEl(wrap);
    wrap.className = '';
    if (hosts.length === 0) {
      wrap.className = 'empty';
      wrap.textContent = 'No SSH hosts configured yet. Add or import hosts in the Local SSH dashboard.';
    } else {
      const tbody = el('tbody');
      for (const h of hosts) {
        const row = el('tr', {}, [
          el('td', {}, [
            el('div', {}, [el('strong', {}, [h.name || h.id])]),
            el('div', { className: 'host-sub' }, [
              `${h.username ? `${h.username}@` : ''}${h.hostname}:${h.port || 22}`,
            ]),
          ]),
          el('td', {}, [
            el('span', { className: h.knownHostPinned ? 'badge ok' : 'badge warn' }, [
              h.knownHostPinned ? 'Pinned' : 'Unpinned',
            ]),
          ]),
          el('td', {}, [
            el('span', { className: h.allowAiCommands ? 'badge ok' : 'badge' }, [
              h.allowAiCommands ? 'Exec ON' : 'Exec OFF',
            ]),
          ]),
          el('td', {}, [
            el('span', { className: h.allowAiFiles ? 'badge ok' : 'badge' }, [h.allowAiFiles ? 'SFTP ON' : 'SFTP OFF']),
          ]),
        ]);
        tbody.appendChild(row);
      }
      wrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'SSH hosts' }, [
          el('table', { 'aria-label': 'SSH hosts' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Host']),
                el('th', { scope: 'col' }, ['Host Key']),
                el('th', { scope: 'col' }, ['Commands']),
                el('th', { scope: 'col' }, ['Files']),
              ]),
            ]),
            tbody,
          ]),
        ])
      );
    }
  }

  const kpi = $('safety-kpi');
  if (kpi) {
    clearEl(kpi);
    appendKv(kpi, 'Global AI Commands', st.settings?.allowAiCommands ? 'ON' : 'OFF');
    appendKv(kpi, 'Global AI Files', st.settings?.allowAiFiles ? 'ON' : 'OFF');
    appendKv(kpi, 'Default Timeout', `${Math.round((st.settings?.defaultTimeoutMs || 30_000) / 1000)}s`);
  }
}

async function refreshState() {
  if (!callServerTool) return;
  const seq = ++refreshSeq;
  try {
    const st = await callServerTool('ssh_panel_state', {});
    if (seq !== refreshSeq) return;
    render(st);
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const refreshBtn = $('btn-refresh');
if (refreshBtn) {
  refreshBtn.addEventListener('click', () => void refreshState());
}

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

void connectApp({
  name: 'Local SSH',
  onToolResult: (data) => render(data),
  onClose: () => {
    autoRefreshHandle?.stop();
    autoRefreshHandle = null;
    callServerTool = null;
    setBadge($('badge-status'), 'DISCONNECTED', 'err');
    disablePanelActions();
    showToast('Connection to host closed');
  },
  onError: (err) => {
    setBadge($('badge-status'), 'ERROR', 'err');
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
    setBadge($('badge-status'), 'OFFLINE', 'err');
    disablePanelActions();
    showToast(`Connect error: ${err instanceof Error ? err.message : String(err)}`);
  });
