// @ts-check
import {
  $,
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
 * @typedef {Object} AutomationPanelState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnly]
 * @property {string} [state]
 * @property {Array<{ id: string, name?: string, enabled?: boolean, stepCount?: number, writeStepCount?: number, exposeAsTool?: boolean }>} [workflows]
 * @property {Array<{ workflowId: string, workflowName?: string, cron?: string, timezone?: string, active?: boolean, enabled?: boolean, workflowEnabled?: boolean, allowUnattendedWrite?: boolean }>} [schedules]
 * @property {Array<{ runId: string, workflowId: string, workflowName?: string, status?: string, trigger?: string, durationMs?: number }>} [recentRuns]
 */

/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;

initTabs(['workflows', 'schedules', 'runs']);

/**
 * @param {AutomationPanelState | null} st
 */
function render(st) {
  if (!st) return;
  const svcState = String(st.state || 'running').toLowerCase();
  const workflows = Array.isArray(st.workflows) ? st.workflows : [];
  const schedules = Array.isArray(st.schedules) ? st.schedules : [];
  const runs = Array.isArray(st.recentRuns) ? st.recentRuns : [];

  setBadge(
    $('badge-status'),
    st.readOnly ? 'READ-ONLY' : svcState.toUpperCase(),
    st.readOnly ? 'warn' : svcState === 'running' ? 'ok' : 'warn'
  );
  setBadge($('badge-count'), `${workflows.length} workflow${workflows.length === 1 ? '' : 's'}`);
  renderReadOnlyNotice($('readonly-notice'), st);

  const wfWrap = $('workflows-wrap');
  if (wfWrap) {
    clearEl(wfWrap);
    wfWrap.className = '';
    if (workflows.length === 0) {
      wfWrap.className = 'empty';
      wfWrap.textContent = 'No workflows configured yet. Create one in the Local Automation dashboard.';
    } else {
      const tbody = el('tbody');
      for (const wf of workflows) {
        const dryBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: 'sm',
              onclick: async () => {
                if (!callServerTool) return;
                dryBtn.disabled = true;
                try {
                  await callServerTool('automation_workflow_dry_run', { id: wf.id });
                  showToast(`Dry-run OK for ${wf.id}`);
                } catch (err) {
                  showToast(`Dry-run failed: ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                  if (callServerTool !== null && dryBtn.isConnected) dryBtn.disabled = false;
                }
              },
            },
            ['Dry Run']
          )
        );
        tbody.appendChild(
          el('tr', {}, [
            el('td', {}, [
              el('div', {}, [el('strong', {}, [wf.name || wf.id])]),
              el('div', { className: 'wf-sub' }, [`${wf.id} · ${wf.stepCount ?? 0} steps`]),
            ]),
            el('td', {}, [
              el('span', { className: (wf.writeStepCount ?? 0) > 0 ? 'badge warn' : 'badge' }, [
                (wf.writeStepCount ?? 0) > 0 ? `${wf.writeStepCount} write` : 'Read-Only',
              ]),
            ]),
            el('td', {}, [dryBtn]),
          ])
        );
      }
      wfWrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Automation workflows' }, [
          el('table', { 'aria-label': 'Automation workflows' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Workflow']),
                el('th', { scope: 'col' }, ['Safety']),
                el('th', { scope: 'col' }, ['Actions']),
              ]),
            ]),
            tbody,
          ]),
        ])
      );
    }
  }

  const schedWrap = $('schedules-wrap');
  if (schedWrap) {
    clearEl(schedWrap);
    schedWrap.className = '';
    if (schedules.length === 0) {
      schedWrap.className = 'empty';
      schedWrap.textContent = 'No cron schedules configured.';
    } else {
      const tbody = el('tbody');
      for (const s of schedules) {
        const active = s.active !== undefined ? Boolean(s.active) : Boolean(s.enabled && s.workflowEnabled !== false);
        tbody.appendChild(
          el('tr', {}, [
            el('td', {}, [s.workflowName || s.workflowId]),
            el('td', {}, [s.cron || '']),
            el('td', {}, [el('span', { className: active ? 'badge ok' : 'badge' }, [active ? 'Active' : 'Paused'])]),
          ])
        );
      }
      schedWrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Cron schedules' }, [
          el('table', { 'aria-label': 'Cron schedules' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Workflow']),
                el('th', { scope: 'col' }, ['Cron']),
                el('th', { scope: 'col' }, ['Status']),
              ]),
            ]),
            tbody,
          ]),
        ])
      );
    }
  }

  const runsWrap = $('runs-wrap');
  if (runsWrap) {
    clearEl(runsWrap);
    runsWrap.className = '';
    if (runs.length === 0) {
      runsWrap.className = 'empty';
      runsWrap.textContent = 'No workflow runs yet.';
    } else {
      const tbody = el('tbody');
      for (const r of runs) {
        tbody.appendChild(
          el('tr', {}, [
            el('td', {}, [r.workflowName || r.workflowId]),
            el('td', {}, [r.trigger || 'manual']),
            el('td', {}, [
              el(
                'span',
                {
                  className:
                    r.status === 'completed'
                      ? 'badge ok'
                      : r.status === 'running' || r.status === 'cancelled'
                        ? 'badge warn'
                        : 'badge err',
                },
                [r.status || 'unknown']
              ),
            ]),
          ])
        );
      }
      runsWrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Recent workflow runs' }, [
          el('table', { 'aria-label': 'Recent workflow runs' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Workflow']),
                el('th', { scope: 'col' }, ['Trigger']),
                el('th', { scope: 'col' }, ['Status']),
              ]),
            ]),
            tbody,
          ]),
        ])
      );
    }
  }
}

async function refreshState() {
  if (!callServerTool) return;
  const seq = ++refreshSeq;
  try {
    const res = await callServerTool('automation_app_get_state', {});
    if (seq !== refreshSeq) return;
    render(/** @type {AutomationPanelState | null} */ (res));
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => {
  void refreshState();
});

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

connectApp({
  name: 'Local Automation',
  onToolResult: (data) => {
    if (data && typeof data === 'object') {
      render(/** @type {AutomationPanelState} */ (data));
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
