// @ts-check
import {
  $,
  clearEl,
  connectApp,
  el,
  initTabs,
  renderReadOnlyNotice,
  setBadge,
  showToast,
} from '../../shared/mcp-app-shell.js';

/**
 * @typedef {Object} AutomationPanelState
 * @property {boolean} [readOnly]
 * @property {string} [state]
 * @property {Array<{ id: string, name?: string, enabled?: boolean, stepCount?: number, writeStepCount?: number, exposeAsTool?: boolean }>} [workflows]
 * @property {Array<{ workflowId: string, workflowName?: string, cron?: string, timezone?: string, active?: boolean, allowUnattendedWrite?: boolean }>} [schedules]
 * @property {Array<{ runId: string, workflowId: string, workflowName?: string, status?: string, trigger?: string, durationMs?: number }>} [recentRuns]
 */

/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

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
        const dryBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm',
            onclick: async () => {
              if (!callServerTool) return;
              try {
                await callServerTool('automation_workflow_dry_run', { id: wf.id });
                showToast(`Dry-run OK for ${wf.id}`);
              } catch (err) {
                showToast(`Dry-run failed: ${err instanceof Error ? err.message : String(err)}`);
              }
            },
          },
          ['Dry Run']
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
        el('table', {}, [
          el('thead', {}, [
            el('tr', {}, [el('th', {}, ['Workflow']), el('th', {}, ['Safety']), el('th', {}, ['Actions'])]),
          ]),
          tbody,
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
        tbody.appendChild(
          el('tr', {}, [
            el('td', {}, [s.workflowName || s.workflowId]),
            el('td', {}, [s.cron || '']),
            el('td', {}, [
              el('span', { className: s.active ? 'badge ok' : 'badge' }, [s.active ? 'Active' : 'Paused']),
            ]),
          ])
        );
      }
      schedWrap.appendChild(
        el('table', {}, [
          el('thead', {}, [
            el('tr', {}, [el('th', {}, ['Workflow']), el('th', {}, ['Cron']), el('th', {}, ['Status'])]),
          ]),
          tbody,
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
        el('table', {}, [
          el('thead', {}, [
            el('tr', {}, [el('th', {}, ['Workflow']), el('th', {}, ['Trigger']), el('th', {}, ['Status'])]),
          ]),
          tbody,
        ])
      );
    }
  }
}

async function refreshState() {
  if (!callServerTool) return;
  try {
    const res = await callServerTool('automation_app_get_state', {});
    render(/** @type {AutomationPanelState | null} */ (res));
  } catch (err) {
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => {
  void refreshState();
});

connectApp({
  name: 'Local Automation',
  version: '3.0.0',
  onToolResult: (data) => {
    if (data && typeof data === 'object') {
      render(/** @type {AutomationPanelState} */ (data));
    }
  },
})
  .then((ctx) => {
    callServerTool = ctx.callTool;
    void refreshState();
  })
  .catch(() => {});
