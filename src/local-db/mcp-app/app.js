// @ts-check
import {
  $,
  appendKv,
  clearEl,
  connectApp,
  el,
  initTabs,
  renderReadOnlyNotice,
  setBadge,
  showToast,
} from '../../shared/mcp-app-shell.js';

/**
 * @typedef {Object} DbPanelConnection
 * @property {string} id
 * @property {string} [name]
 * @property {string} [driver]
 * @property {boolean} [enabled]
 * @property {boolean} [allowWrites]
 * @property {number} [maxRows]
 * @property {number} [timeoutMs]
 * @property {string[]} [blockedTables]
 * @property {string[]} [redactedColumns]
 * @property {{ lastTestOk?: boolean | null, lastError?: string | null, serverVersion?: string | null }} [health]
 */

/**
 * @typedef {Object} DbPanelState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnly]
 * @property {string} [state]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 * @property {{ defaultMaxRows?: number, defaultTimeoutMs?: number }} [settings]
 * @property {DbPanelConnection[]} [connections]
 */

/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

const { selectTab } = initTabs(['connections', 'safety']);

/**
 * @param {DbPanelState | null} st
 */
function render(st) {
  if (!st) return;

  const svcState = String(st.state || 'running').toLowerCase();
  const connections = Array.isArray(st.connections) ? st.connections : [];
  const enabledCount = connections.filter((c) => c.enabled).length;
  const healthyCount = connections.filter((c) => c.health?.lastTestOk === true).length;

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
      wrap.textContent = 'No database connections configured yet. Add one in the Local DB dashboard.';
    } else {
      const tbody = el('tbody');
      for (const c of connections) {
        const health = c.health ?? {};
        const healthText =
          health.lastTestOk === true ? 'Healthy' : health.lastTestOk === false ? 'Failing' : 'Untested';
        const healthClass =
          health.lastTestOk === true ? 'badge ok' : health.lastTestOk === false ? 'badge err' : 'badge';

        const testBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm',
            disabled: !c.enabled,
            onclick: async () => {
              if (!callServerTool) return;
              try {
                await callServerTool('db_test_connection', { connectionId: c.id });
                showToast(`Tested ${c.id}`);
                await refreshState();
              } catch (err) {
                showToast(`Test failed: ${err instanceof Error ? err.message : String(err)}`);
              }
            },
          },
          ['Test']
        );

        const row = el('tr', {}, [
          el('td', {}, [
            el('div', {}, [el('strong', {}, [c.name || c.id])]),
            el('div', { className: 'conn-sub' }, [`${c.id} · ${c.driver || 'sqlite'}`]),
          ]),
          el('td', {}, [
            el('span', { className: c.allowWrites ? 'badge warn' : 'badge' }, [
              c.allowWrites ? 'Read + Write' : 'Read-Only',
            ]),
          ]),
          el('td', {}, [el('span', { className: healthClass }, [healthText])]),
          el('td', {}, [testBtn]),
        ]);
        tbody.appendChild(row);
      }

      const table = el('table', {}, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', {}, ['Connection']),
            el('th', {}, ['Mode']),
            el('th', {}, ['Health']),
            el('th', {}, ['Actions']),
          ]),
        ]),
        tbody,
      ]);
      wrap.appendChild(table);
    }
  }

  const kpi = $('safety-kpi');
  if (kpi) {
    clearEl(kpi);
    appendKv(kpi, 'Enabled', `${enabledCount} / ${connections.length}`);
    appendKv(kpi, 'Healthy', `${healthyCount}`);
    appendKv(kpi, 'Default Max Rows', String(st.settings?.defaultMaxRows ?? 200));
    appendKv(kpi, 'Default Timeout', `${Math.round(Number(st.settings?.defaultTimeoutMs ?? 10000) / 1000)}s`);
  }

  const safetyRows = $('safety-rows');
  if (safetyRows) {
    clearEl(safetyRows);
    safetyRows.className = '';
    const ul = el('ul', {}, [
      el('li', {}, ['All read queries pass through sql-guard and read-only transactions.']),
      el('li', {}, ['All writes (db_execute) require allowWrites + explicit ApprovalQueue approval.']),
      el('li', {}, ['Destructive DDL (DROP / TRUNCATE / ALTER) cannot be session-granted.']),
    ]);
    safetyRows.appendChild(ul);
  }

  if (st.activeTab === 'safety' || st.activeTab === 'connections') {
    selectTab(st.activeTab);
  }
}

async function refreshState() {
  if (!callServerTool) return;
  try {
    const res = await callServerTool('db_app_get_state', {});
    if (res) render(/** @type {DbPanelState} */ (res));
  } catch (err) {
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => {
  void refreshState();
});

connectApp({
  name: 'Local DB',
  version: '1.4.0',
  onToolResult: (result) => {
    if (result && typeof result === 'object') {
      render(/** @type {DbPanelState} */ (result));
    }
  },
})
  .then((ctx) => {
    callServerTool = ctx.callTool;
    void refreshState();
  })
  .catch(() => {});
