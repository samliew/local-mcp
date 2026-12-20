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
        const toggleBtn = el(
          'button',
          {
            type: 'button',
            className: enabled ? 'sm danger' : 'sm primary',
            disabled: !mutable,
            onclick: async () => {
              if (!callServerTool) return;
              /** @type {HTMLButtonElement} */ (toggleBtn).disabled = true;
              try {
                await callServerTool('lmcp_set_service_enabled', { service: svc.id, enabled: !enabled });
                showToast(`${svc.name || svc.id} ${enabled ? 'disabled' : 'enabled'}`);
                await refreshState();
              } catch (err) {
                showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                /** @type {HTMLButtonElement} */ (toggleBtn).disabled = !mutable;
              }
            },
          },
          [enabled ? 'Disable' : 'Enable']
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
        const approveBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm primary',
            disabled: !mutable,
            onclick: async () => {
              if (!callServerTool) return;
              /** @type {HTMLButtonElement} */ (approveBtn).disabled = true;
              try {
                await callServerTool('lmcp_decide_approval', { id: item.id, approved: true });
                showToast(`Approved ${item.toolName || item.id}`);
                await refreshState();
              } catch (err) {
                showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                /** @type {HTMLButtonElement} */ (approveBtn).disabled = !mutable;
              }
            },
          },
          ['Approve']
        );
        /** @type {HTMLElement[]} */
        const rowActions = [approveBtn];
        if (item.grantable !== false) {
          const grantBtn = el(
            'button',
            {
              type: 'button',
              className: 'sm',
              disabled: !mutable,
              onclick: async () => {
                if (!callServerTool) return;
                /** @type {HTMLButtonElement} */ (grantBtn).disabled = true;
                try {
                  await callServerTool('lmcp_decide_approval', {
                    id: item.id,
                    approved: true,
                    grantDurationMs: 900000,
                  });
                  showToast(`Approved ${item.toolName || item.id} (15m grant)`);
                  await refreshState();
                } catch (err) {
                  showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                  /** @type {HTMLButtonElement} */ (grantBtn).disabled = !mutable;
                }
              },
            },
            ['Approve 15m']
          );
          rowActions.push(grantBtn);
        }
        const denyBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm danger',
            disabled: !mutable,
            onclick: async () => {
              if (!callServerTool) return;
              /** @type {HTMLButtonElement} */ (denyBtn).disabled = true;
              try {
                await callServerTool('lmcp_decide_approval', { id: item.id, approved: false });
                showToast(`Denied ${item.toolName || item.id}`);
                await refreshState();
              } catch (err) {
                showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                /** @type {HTMLButtonElement} */ (denyBtn).disabled = !mutable;
              }
            },
          },
          ['Deny']
        );
        rowActions.push(denyBtn);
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
      if (!callServerTool) return;
      revokeAllBtn.disabled = true;
      try {
        await callServerTool('lmcp_revoke_approval_grant', { all: true });
        showToast('Revoked all approval grants');
        await refreshState();
      } catch (err) {
        showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
        revokeAllBtn.disabled = !mutable;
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
        const revokeBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm danger',
            disabled: !mutable,
            onclick: async () => {
              if (!callServerTool) return;
              /** @type {HTMLButtonElement} */ (revokeBtn).disabled = true;
              try {
                await callServerTool('lmcp_revoke_approval_grant', { id: g.id });
                showToast(`Revoked grant ${g.id}`);
                await refreshState();
              } catch (err) {
                showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                /** @type {HTMLButtonElement} */ (revokeBtn).disabled = !mutable;
              }
            },
          },
          ['Revoke']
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

    const blockBtn = el(
      'button',
      {
        type: 'button',
        className: st.blockInternalUrls ? 'sm' : 'sm danger',
        disabled: !mutable,
        onclick: async () => {
          if (!callServerTool) return;
          await callServerTool('lmcp_update_settings', { blockInternalUrls: !st.blockInternalUrls });
          showToast('Updated internal URL protection');
          await refreshState();
        },
      },
      [st.blockInternalUrls ? 'ON' : 'OFF']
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

    const humanizeSelect = /** @type {HTMLSelectElement} */ (
      el(
        'select',
        {
          'aria-label': 'Browser humanize mode',
          disabled: !mutable,
          onchange: async (ev) => {
            if (!callServerTool) return;
            const val = /** @type {HTMLSelectElement} */ (ev.target).value;
            await callServerTool('lmcp_update_settings', { humanizeMode: val });
            showToast(`Humanize mode set to ${val}`);
            await refreshState();
          },
        },
        [
          el('option', { value: 'careful' }, ['Careful']),
          el('option', { value: 'default' }, ['Default']),
          el('option', { value: 'off' }, ['Off']),
        ]
      )
    );
    humanizeSelect.value = st.humanizeMode === 'off' || st.humanizeMode === 'default' ? st.humanizeMode : 'careful';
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
  try {
    const data = await callServerTool('lmcp_control_center_get_state', {});
    if (data) render(/** @type {ControlCenterState} */ (data));
  } catch (err) {
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => {
  void refreshState();
});

$('btn-toggle-global-ro')?.addEventListener('click', async () => {
  if (!callServerTool || !currentState || !canOperate(currentState)) return;
  try {
    await callServerTool('lmcp_update_settings', { readOnlyMode: !currentState.readOnlyMode });
    showToast(`Global Read-Only ${!currentState.readOnlyMode ? 'ON' : 'OFF'}`);
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

connectApp({
  name: 'Local-MCP Control Center',
  version: '0.10.0',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {ControlCenterState} */ (data);
    if (st.activeTab) selectTab(st.activeTab);
    render(st);
  },
})
  .then(({ callTool }) => {
    callServerTool = callTool;
    return refreshState();
  })
  .catch((err) => {
    setBadge($('badge-mode'), 'OFFLINE', 'err');
    showToast(`Connect error: ${err instanceof Error ? err.message : String(err)}`);
  });
