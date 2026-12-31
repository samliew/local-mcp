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
 * @typedef {Object} ConnectorPanelConnection
 * @property {string} id
 * @property {string} [name]
 * @property {string} [kind]
 * @property {string} [baseUrl]
 * @property {boolean} [enabled]
 * @property {boolean} [readOnly]
 * @property {string} [requireApproval]
 * @property {{ type?: string }} [auth]
 * @property {{ state?: string }} [circuit]
 * @property {{ lastTestOk?: boolean | null, lastError?: string | null }} [health]
 */

/**
 * @typedef {Object} ConnectorPanelFederatedServer
 * @property {string} connectionId
 * @property {string} [name]
 * @property {string} [kind]
 * @property {boolean} [enabled]
 * @property {string} [status]
 * @property {string | null} [lastError]
 * @property {number} [toolCount]
 * @property {number} [allowedToolCount]
 */

/**
 * @typedef {Object} ConnectorPanelState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnly]
 * @property {string} [state]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 * @property {{ maxResponseBytes?: number, timeoutMs?: number, defaultRateLimitPerMin?: number }} [settings]
 * @property {ConnectorPanelConnection[]} [connections]
 * @property {ConnectorPanelFederatedServer[]} [federatedServers]
 */

/** @type {ConnectorPanelState | null} */
let currentState = null;
/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;

const { selectTab } = initTabs(['connections', 'safety']);

/**
 * @param {ConnectorPanelState | null} st
 */
function render(st) {
  currentState = st;
  if (!st) return;

  const svcState = String(st.state || 'running').toLowerCase();
  const connections = Array.isArray(st.connections) ? st.connections : [];
  const enabledCount = connections.filter((c) => c.enabled).length;
  const healthyCount = connections.filter((c) => c.health?.lastTestOk === true).length;
  const mutable = canMutate(st);

  setBadge(
    $('badge-status'),
    st.readOnly ? 'READ-ONLY' : svcState.toUpperCase(),
    st.readOnly ? 'warn' : svcState === 'running' ? 'ok' : 'warn'
  );
  setBadge($('badge-count'), `${connections.length} connection${connections.length === 1 ? '' : 's'}`);
  renderReadOnlyNotice($('readonly-notice'), st);

  const wrap = $('connections-wrap');
  if (wrap) {
    clearEl(wrap);
    wrap.className = '';
    if (connections.length === 0) {
      wrap.className = 'empty';
      wrap.textContent = 'No connections configured yet. Add one in the Local Connector dashboard.';
    } else {
      const tbody = el('tbody');
      for (const c of connections) {
        const health = c.health ?? {};
        const healthText =
          health.lastTestOk === true ? 'Healthy' : health.lastTestOk === false ? 'Failing' : 'Untested';
        const healthClass =
          health.lastTestOk === true ? 'badge ok' : health.lastTestOk === false ? 'badge err' : 'badge';
        const authLabel = c.kind === 'webhook' ? 'webhook' : String(c.auth?.type || 'none');

        const testBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: 'sm',
              disabled: !c.enabled,
            },
            ['Test']
          )
        );
        const toggleBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: c.enabled ? 'sm' : 'sm primary',
              disabled: !mutable,
            },
            [c.enabled ? 'Disable' : 'Enable']
          )
        );

        const restoreRow = () => {
          if (!callServerTool) return;
          if (testBtn.isConnected) testBtn.disabled = !c.enabled;
          if (toggleBtn.isConnected) toggleBtn.disabled = !canMutate(currentState);
        };

        testBtn.addEventListener('click', async () => {
          if (!callServerTool) return;
          testBtn.disabled = true;
          toggleBtn.disabled = true;
          try {
            await callServerTool('connection_test', { id: c.id });
            showToast(`Tested ${c.id}`);
            await refreshState();
          } catch (err) {
            showToast(`Test failed: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            restoreRow();
          }
        });

        toggleBtn.addEventListener('click', async () => {
          if (!callServerTool || !canMutate(currentState)) return;
          testBtn.disabled = true;
          toggleBtn.disabled = true;
          try {
            await callServerTool('connection_toggle', { id: c.id, enabled: !c.enabled });
            showToast(`${c.enabled ? 'Disabled' : 'Enabled'} ${c.id}`);
            await refreshState();
          } catch (err) {
            showToast(`Toggle failed: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            restoreRow();
          }
        });

        const actions = [testBtn, toggleBtn];

        const circuitState = c.circuit?.state;
        const stateBadges = [
          el('span', { className: c.enabled ? 'badge ok' : 'badge warn' }, [c.enabled ? 'Enabled' : 'Disabled']),
        ];
        if (circuitState === 'open') {
          stateBadges.push(
            el('span', { className: 'badge err', title: 'Circuit breaker open — failing fast' }, ['Circuit OPEN'])
          );
        } else if (circuitState === 'half_open') {
          stateBadges.push(
            el('span', { className: 'badge warn', title: 'Circuit breaker half-open — probing' }, ['Circuit HALF-OPEN'])
          );
        }

        tbody.appendChild(
          el('tr', {}, [
            el('td', {}, [el('div', {}, [String(c.name || c.id)]), el('div', { className: 'mono conn-sub' }, [c.id])]),
            el('td', { className: 'mono' }, [`${c.kind || 'rest'} / ${authLabel}`]),
            el('td', {}, [el('div', { className: 'actions' }, stateBadges)]),
            el('td', {}, [el('span', { className: healthClass }, [healthText])]),
            el('td', {}, [el('div', { className: 'actions' }, actions)]),
          ])
        );
      }

      wrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Configured connections' }, [
          el('table', { 'aria-label': 'Configured connections' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Connection']),
                el('th', { scope: 'col' }, ['Type / Auth']),
                el('th', { scope: 'col' }, ['State']),
                el('th', { scope: 'col' }, ['Health']),
                el('th', { scope: 'col' }, ['Actions']),
              ]),
            ]),
            tbody,
          ]),
        ])
      );
    }
  }

  const federatedServers = Array.isArray(st.federatedServers) ? st.federatedServers : [];
  const fedCard = $('federated-card');
  const fedWrap = $('federated-wrap');
  if (fedCard && fedWrap) {
    clearEl(fedWrap);
    if (federatedServers.length === 0) {
      fedCard.classList.add('hidden');
    } else {
      fedCard.classList.remove('hidden');
      fedWrap.className = '';
      const fedTbody = el('tbody');
      for (const srv of federatedServers) {
        const statusStr = String(srv.status || 'idle').toLowerCase();
        const statusClass =
          statusStr === 'connected'
            ? 'badge ok'
            : statusStr === 'error'
              ? 'badge err'
              : statusStr === 'disabled'
                ? 'badge warn'
                : 'badge';
        const allowedTools = Number(srv.allowedToolCount ?? srv.toolCount ?? 0);
        const totalTools = Number(srv.toolCount ?? 0);
        const refreshBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: 'sm',
              disabled: !srv.enabled || !mutable,
              onclick: async () => {
                if (!callServerTool || !canMutate(currentState)) return;
                refreshBtn.disabled = true;
                try {
                  await callServerTool('connector_mcp_refresh', { connectionId: srv.connectionId });
                  showToast(`Refreshed tools for ${srv.connectionId}`);
                  await refreshState();
                } catch (err) {
                  showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                  if (callServerTool !== null && refreshBtn.isConnected) {
                    refreshBtn.disabled = !srv.enabled || !canMutate(currentState);
                  }
                }
              },
            },
            ['Refresh Tools']
          )
        );
        fedTbody.appendChild(
          el('tr', {}, [
            el('td', {}, [
              el('div', {}, [String(srv.name || srv.connectionId)]),
              el('div', { className: 'mono conn-sub' }, [srv.connectionId]),
            ]),
            el('td', { className: 'mono' }, [String(srv.kind || 'mcp-http')]),
            el('td', {}, [el('span', { className: statusClass }, [statusStr.toUpperCase()])]),
            el('td', { className: 'mono' }, [`${allowedTools} / ${totalTools}`]),
            el('td', {}, [el('div', { className: 'actions' }, [refreshBtn])]),
          ])
        );
      }
      fedWrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'External MCP servers' }, [
          el('table', { 'aria-label': 'External MCP servers' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Server']),
                el('th', { scope: 'col' }, ['Transport']),
                el('th', { scope: 'col' }, ['Status']),
                el('th', { scope: 'col' }, ['Tools']),
                el('th', { scope: 'col' }, ['Actions']),
              ]),
            ]),
            fedTbody,
          ]),
        ])
      );
    }
  }

  const connectedFedCount = federatedServers.filter((s) => String(s.status || '').toLowerCase() === 'connected').length;
  const kpi = $('safety-kpi');
  if (kpi) {
    clearEl(kpi);
    appendKv(kpi, 'Connections', `${enabledCount} / ${connections.length} enabled`);
    appendKv(kpi, 'Healthy', String(healthyCount));
    if (federatedServers.length > 0) {
      appendKv(kpi, 'External MCP', `${connectedFedCount} / ${federatedServers.length} connected`);
    }
    appendKv(kpi, 'Mode', st.readOnly ? 'Read-Only' : 'Writable');
  }

  const safetyRows = $('safety-rows');
  if (safetyRows) {
    clearEl(safetyRows);
    safetyRows.className = '';
    const s = st.settings ?? {};
    const rows = [
      ['Max Response Size', fmtBytes(s.maxResponseBytes ?? 1048576)],
      ['Request Timeout', `${Math.round(Number(s.timeoutMs ?? 30000) / 1000)}s`],
      ['Default Rate Limit', `${Number(s.defaultRateLimitPerMin ?? 60)} req/min`],
      ['Dashboard URL', st.dashboardUrl || 'http://127.0.0.1:8933/connector'],
    ];
    for (const [label, val] of rows) {
      safetyRows.appendChild(
        el('div', { className: 'kv-list-row' }, [
          el('span', {}, [label]),
          el('span', { className: 'badge mono' }, [val]),
        ])
      );
    }
  }
}

async function refreshState() {
  if (!callServerTool) return;
  const seq = ++refreshSeq;
  try {
    const data = await callServerTool('connector_app_get_state', {});
    if (seq !== refreshSeq) return;
    if (data) render(/** @type {ConnectorPanelState} */ (data));
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => void refreshState());

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

connectApp({
  name: 'Local Connector',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {ConnectorPanelState} */ (data);
    render(st);
    if (st.activeTab === 'connections' || st.activeTab === 'safety') {
      selectTab(st.activeTab);
    }
  },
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
  .then((ctx) => {
    callServerTool = ctx.callTool;
    autoRefreshHandle?.stop();
    autoRefreshHandle = startAutoRefresh(() => refreshState(), 15_000);
    return refreshState();
  })
  .catch((err) => {
    setBadge($('badge-status'), 'OFFLINE', 'err');
    disablePanelActions();
    showToast(`Connect error: ${err instanceof Error ? err.message : String(err)}`);
  });
