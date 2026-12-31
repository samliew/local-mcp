// @ts-check
import {
  $,
  appendKv,
  canMutate,
  clearEl,
  connectApp,
  disablePanelActions,
  el,
  getMcpAppVersion,
  initTabs,
  renderReadOnlyNotice,
  setBadge,
  showToast,
  startAutoRefresh,
} from '../mcp-app-shell.js';

/**
 * @typedef {Object} ControlCenterState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [paused]
 * @property {boolean} [readOnlyMode]
 * @property {string} [humanizeMode]
 * @property {boolean} [blockInternalUrls]
 * @property {number} [approvalTimeoutMs]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 * @property {Array<{ id: string, name?: string, enabled?: boolean, state?: string, details?: Record<string, unknown> }>} [services]
 * @property {Array<{ id: string, toolName?: string, argsSummary?: string, reason?: string, clientIp?: string, scopeKey?: string, grantable?: boolean }>} [pendingApprovals]
 * @property {Array<{ id: string, toolName?: string, scopeKey?: string, remainingMs?: number, uses?: number, maxUses?: number | null }>} [approvalGrants]
 */

/** @type {ControlCenterState | null} */
let currentState = null;

/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;

const { selectTab } = initTabs(['services', 'approvals', 'settings']);

/**
 * Checks whether the current caller can mutate global control-center settings (including turning Read-Only OFF).
 *
 * @param {ControlCenterState | null} st
 * @returns {boolean}
 */
function canOperate(st) {
  return Boolean(st && st.isLocalhost && st.toolProfile !== 'readonly');
}

/**
 * Renders the full Control Center UI from state.
 *
 * @param {ControlCenterState | null} st
 */
function render(st) {
  currentState = st;
  if (!st) return;

  const services = Array.isArray(st.services) ? st.services : [];
  const approvals = Array.isArray(st.pendingApprovals) ? st.pendingApprovals : [];
  const grants = Array.isArray(st.approvalGrants) ? st.approvalGrants : [];
  const mutable = canMutate(st);
  const operatorAllowed = canOperate(st);

  if (st.paused) {
    setBadge($('badge-mode'), 'PAUSED', 'err');
  } else if (st.readOnlyMode) {
    setBadge($('badge-mode'), 'READ-ONLY', 'warn');
  } else {
    setBadge($('badge-mode'), 'ACTIVE', 'ok');
  }
  setBadge(
    $('badge-approvals'),
    `${approvals.length} approval${approvals.length === 1 ? '' : 's'}`,
    approvals.length > 0 ? 'warn' : ''
  );

  renderReadOnlyNotice($('readonly-notice'), st);

  // KPI grid
  const kpi = $('kpi-grid');
  if (kpi) {
    clearEl(kpi);
    const runningCount = services.filter((s) => s.enabled !== false && s.state === 'running').length;
    appendKv(kpi, 'Access Mode', st.isLocalhost ? 'Same-Machine Localhost' : 'Remote / Tunneled');
    appendKv(kpi, 'Services Running', `${runningCount} / ${services.length}`);
    appendKv(kpi, 'Global Read-Only', st.readOnlyMode ? 'ON' : 'OFF');
    appendKv(kpi, 'Pending Approvals', String(approvals.length));
  }

  // Global Read-Only button
  const roBtn = /** @type {HTMLButtonElement | null} */ ($('btn-toggle-global-ro'));
  if (roBtn) {
    roBtn.textContent = `Global Read-Only: ${st.readOnlyMode ? 'ON' : 'OFF'}`;
    roBtn.setAttribute('aria-pressed', st.readOnlyMode ? 'true' : 'false');
    roBtn.className = st.readOnlyMode ? 'danger' : '';
    roBtn.disabled = !operatorAllowed;
  }

  // Services list
  const svcList = $('services-list');
  if (svcList) {
    clearEl(svcList);
    svcList.className = '';
    if (services.length === 0) {
      svcList.className = 'empty';
      svcList.textContent = 'No services registered.';
    } else {
      for (const svc of services) {
        const enabled = svc.enabled !== false;
        const rawState = String(svc.state || 'running').toUpperCase();
        const tone = !enabled ? 'warn' : rawState === 'RUNNING' ? 'ok' : rawState === 'ERROR' ? 'err' : 'warn';
        const toggleBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: enabled ? 'sm danger' : 'sm primary',
              disabled: !mutable,
              onclick: async () => {
                if (!callServerTool || !canMutate(currentState)) return;
                toggleBtn.disabled = true;
                try {
                  await callServerTool('lmcp_set_service_enabled', { service: svc.id, enabled: !enabled });
                  showToast(`${svc.name || svc.id} ${enabled ? 'disabled' : 'enabled'}`);
                  await refreshState();
                } catch (err) {
                  showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                  if (toggleBtn.isConnected) toggleBtn.disabled = !canMutate(currentState);
                }
              },
            },
            [enabled ? 'Disable' : 'Enable']
          )
        );
        svcList.appendChild(
          el('div', { className: 'svc-row' }, [
            el('div', { className: 'row' }, [
              el('strong', {}, [svc.name || svc.id]),
              el('span', { className: `badge ${tone}` }, [enabled ? rawState.replace(/_/g, ' ') : 'DISABLED']),
            ]),
            el('div', { className: 'actions' }, [toggleBtn]),
          ])
        );
      }
    }
  }

  // Approvals list
  const appList = $('approvals-list');
  if (appList) {
    clearEl(appList);
    appList.className = '';
    if (approvals.length === 0) {
      appList.className = 'empty';
      appList.textContent = 'No pending approvals.';
    } else {
      for (const item of approvals) {
        /** @type {HTMLButtonElement[]} */
        const rowActions = [];
        /**
         * @param {Record<string, unknown>} args
         * @param {string} toastMsg
         */
        const decideRow = async (args, toastMsg) => {
          if (!callServerTool || !canMutate(currentState)) return;
          for (const b of rowActions) b.disabled = true;
          try {
            await callServerTool('lmcp_decide_approval', args);
            showToast(toastMsg);
            await refreshState();
          } catch (err) {
            showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            const allow = canMutate(currentState);
            for (const b of rowActions) {
              if (b.isConnected) b.disabled = !allow;
            }
          }
        };

        rowActions.push(
          /** @type {HTMLButtonElement} */ (
            el(
              'button',
              {
                type: 'button',
                className: 'sm primary',
                disabled: !mutable,
                onclick: () => void decideRow({ id: item.id, approved: true }, `Approved ${item.toolName || item.id}`),
              },
              ['Approve']
            )
          )
        );
        if (item.grantable !== false) {
          rowActions.push(
            /** @type {HTMLButtonElement} */ (
              el(
                'button',
                {
                  type: 'button',
                  className: 'sm',
                  disabled: !mutable,
                  onclick: () =>
                    void decideRow(
                      { id: item.id, approved: true, grantDurationMs: 900000 },
                      `Approved ${item.toolName || item.id} (15m grant)`
                    ),
                },
                ['Approve 15m']
              )
            )
          );
        }
        rowActions.push(
          /** @type {HTMLButtonElement} */ (
            el(
              'button',
              {
                type: 'button',
                className: 'sm danger',
                disabled: !mutable,
                onclick: () => void decideRow({ id: item.id, approved: false }, `Denied ${item.toolName || item.id}`),
              },
              ['Deny']
            )
          )
        );
        const metaText = [
          item.scopeKey ? `[${item.scopeKey}]` : '',
          item.argsSummary || item.reason || 'Awaiting operator decision',
        ]
          .filter(Boolean)
          .join(' ');
        appList.appendChild(
          el('div', { className: 'svc-row' }, [
            el('div', {}, [
              el('div', { className: 'mono' }, [item.toolName || item.id]),
              el('div', { className: 'muted' }, [metaText]),
            ]),
            el('div', { className: 'actions' }, rowActions),
          ])
        );
      }
    }
  }

  // Active grants list
  const grantsList = $('grants-list');
  const revokeAllBtn = /** @type {HTMLButtonElement | null} */ ($('btn-revoke-all-grants'));
  if (revokeAllBtn) {
    revokeAllBtn.classList.toggle('hidden', grants.length === 0);
    revokeAllBtn.disabled = !mutable;
    revokeAllBtn.onclick = async () => {
      if (!callServerTool || !canMutate(currentState)) return;
      revokeAllBtn.disabled = true;
      try {
        await callServerTool('lmcp_revoke_approval_grant', { all: true });
        showToast('Revoked all approval grants');
        await refreshState();
      } catch (err) {
        showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (revokeAllBtn.isConnected) revokeAllBtn.disabled = !canMutate(currentState);
      }
    };
  }
  if (grantsList) {
    clearEl(grantsList);
    grantsList.className = '';
    if (grants.length === 0) {
      grantsList.className = 'empty';
      grantsList.textContent = 'No active approval grants.';
    } else {
      for (const g of grants) {
        const mins = Math.max(1, Math.ceil(Number(g.remainingMs || 0) / 60000));
        const usesText = g.maxUses ? `${g.uses ?? 0}/${g.maxUses} uses` : `${g.uses ?? 0} uses`;
        const revokeBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: 'sm danger',
              disabled: !mutable,
              onclick: async () => {
                if (!callServerTool || !canMutate(currentState)) return;
                revokeBtn.disabled = true;
                try {
                  await callServerTool('lmcp_revoke_approval_grant', { id: g.id });
                  showToast(`Revoked grant ${g.id}`);
                  await refreshState();
                } catch (err) {
                  showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                  if (revokeBtn.isConnected) revokeBtn.disabled = !canMutate(currentState);
                }
              },
            },
            ['Revoke']
          )
        );
        grantsList.appendChild(
          el('div', { className: 'svc-row' }, [
            el('div', {}, [
              el('div', { className: 'mono' }, [`${g.toolName || g.id} (${g.scopeKey || ''})`]),
              el('div', { className: 'muted' }, [`${mins}m remaining • ${usesText}`]),
            ]),
            el('div', { className: 'actions' }, [revokeBtn]),
          ])
        );
      }
    }
  }

  // Settings list
  const setList = $('settings-list');
  if (setList) {
    clearEl(setList);
    setList.className = '';

    const blockBtn = /** @type {HTMLButtonElement} */ (
      el(
        'button',
        {
          type: 'button',
          className: st.blockInternalUrls ? 'sm' : 'sm danger',
          disabled: !mutable,
          onclick: async () => {
            if (!callServerTool || !canMutate(currentState)) return;
            blockBtn.disabled = true;
            try {
              await callServerTool('lmcp_update_settings', { blockInternalUrls: !st.blockInternalUrls });
              showToast('Updated internal URL protection');
              await refreshState();
            } catch (err) {
              showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              if (blockBtn.isConnected) blockBtn.disabled = !canMutate(currentState);
            }
          },
        },
        [st.blockInternalUrls ? 'ON' : 'OFF']
      )
    );
    setList.appendChild(
      el('div', { className: 'setting-row' }, [
        el('div', {}, [
          el('strong', {}, ['Block Internal Network URLs']),
          el('div', { className: 'muted' }, ['Prevents browser access to localhost and private network addresses.']),
        ]),
        blockBtn,
      ])
    );

    const prevHumanize = st.humanizeMode === 'off' || st.humanizeMode === 'default' ? st.humanizeMode : 'careful';
    const humanizeSelect = /** @type {HTMLSelectElement} */ (
      el(
        'select',
        {
          'aria-label': 'Browser humanize mode',
          disabled: !mutable,
          onchange: async (ev) => {
            if (!callServerTool || !canMutate(currentState)) {
              humanizeSelect.value = prevHumanize;
              return;
            }
            const val = /** @type {HTMLSelectElement} */ (ev.target).value;
            humanizeSelect.disabled = true;
            try {
              await callServerTool('lmcp_update_settings', { humanizeMode: val });
              showToast(`Humanize mode set to ${val}`);
              await refreshState();
            } catch (err) {
              humanizeSelect.value = prevHumanize;
              showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              if (humanizeSelect.isConnected) humanizeSelect.disabled = !canMutate(currentState);
            }
          },
        },
        [
          el('option', { value: 'careful' }, ['Careful']),
          el('option', { value: 'default' }, ['Default']),
          el('option', { value: 'off' }, ['Off']),
        ]
      )
    );
    humanizeSelect.value = prevHumanize;
    setList.appendChild(
      el('div', { className: 'setting-row' }, [
        el('div', {}, [
          el('strong', {}, ['Browser Humanize Mode']),
          el('div', { className: 'muted' }, ['Controls typing cadence and click delays for browser automation.']),
        ]),
        humanizeSelect,
      ])
    );

    setList.appendChild(
      el('div', { className: 'setting-row' }, [
        el('div', {}, [
          el('strong', {}, ['Approval Timeout']),
          el('div', { className: 'muted' }, ['Time before pending tool approvals expire automatically.']),
        ]),
        el('span', { className: 'mono' }, [`${Math.round(Number(st.approvalTimeoutMs || 60000) / 1000)}s`]),
      ])
    );
  }
}

async function refreshState() {
  if (!callServerTool) return;
  const seq = ++refreshSeq;
  try {
    const data = await callServerTool('lmcp_control_center_get_state', {});
    if (seq !== refreshSeq) return;
    if (data) render(/** @type {ControlCenterState} */ (data));
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => {
  void refreshState();
});

$('btn-toggle-global-ro')?.addEventListener('click', async () => {
  if (!callServerTool || !currentState || !canOperate(currentState)) return;
  const roBtn = /** @type {HTMLButtonElement | null} */ ($('btn-toggle-global-ro'));
  const nextReadOnly = !currentState.readOnlyMode;
  if (roBtn) roBtn.disabled = true;
  try {
    await callServerTool('lmcp_update_settings', { readOnlyMode: nextReadOnly });
    showToast(`Global Read-Only ${nextReadOnly ? 'ON' : 'OFF'}`);
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (roBtn && roBtn.isConnected) roBtn.disabled = !canOperate(currentState);
  }
});

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

connectApp({
  name: 'Local-MCP Control Center',
  version: getMcpAppVersion(),
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {ControlCenterState} */ (data);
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
