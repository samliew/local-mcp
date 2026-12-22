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
 * @typedef {Object} TerminalState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnly]
 * @property {boolean} [approvalRequired]
 * @property {boolean} [allowElevated]
 * @property {boolean} [elevatedHelperActive]
 * @property {number} [maxSessions]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 * @property {Array<{ id: string, shell: string, cwd: string, alive: boolean, elevated?: boolean, exitCode?: number | null }>} [sessions]
 */

/** @type {TerminalState | null} */
let currentState = null;
/** @type {string} */
let selectedSessionId = '';
/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

const { selectTab } = initTabs(['sessions', 'output', 'exec'], (tab) => {
  if (tab === 'output' && selectedSessionId) {
    void loadSessionOutput(selectedSessionId);
  }
});

/**
 * @param {TerminalState | null} st
 */
function render(st) {
  currentState = st;
  if (!st) return;

  const sessions = Array.isArray(st.sessions) ? st.sessions : [];
  const aliveCount = sessions.filter((s) => s.alive).length;
  const mutable = canMutate(st);

  setBadge(
    $('badge-status'),
    st.readOnly ? 'READ-ONLY' : st.approvalRequired ? 'GATED' : 'READY',
    st.readOnly ? 'warn' : 'ok'
  );
  setBadge($('badge-sessions'), `${aliveCount} active`, aliveCount > 0 ? 'ok' : '');
  renderReadOnlyNotice($('readonly-notice'), st);

  const newBtn = /** @type {HTMLButtonElement | null} */ ($('btn-new-session'));
  if (newBtn) newBtn.disabled = !mutable;

  const writeInput = /** @type {HTMLInputElement | null} */ ($('input-write'));
  const writeBtn = /** @type {HTMLButtonElement | null} */ ($('btn-send-write'));
  const execInput = /** @type {HTMLInputElement | null} */ ($('input-exec'));
  const execBtn = /** @type {HTMLButtonElement | null} */ ($('btn-run-exec'));
  if (writeInput) writeInput.disabled = !mutable || !selectedSessionId;
  if (writeBtn) writeBtn.disabled = !mutable || !selectedSessionId;
  if (execInput) execInput.disabled = !mutable;
  if (execBtn) execBtn.disabled = !mutable;

  const kpi = $('kpi-grid');
  if (kpi) {
    clearEl(kpi);
    appendKv(kpi, 'Active Sessions', `${aliveCount} / ${st.maxSessions ?? 8}`);
    appendKv(kpi, 'Approval Prompts', st.approvalRequired ? 'ON' : 'OFF');
    appendKv(kpi, 'Elevated Access', st.allowElevated ? 'ON' : 'OFF');
    appendKv(kpi, 'Mode', st.readOnly ? 'Read-Only' : 'Read / Write');
  }

  // Sync session dropdown
  const sel = /** @type {HTMLSelectElement | null} */ ($('session-select'));
  if (sel) {
    clearEl(sel);
    if (sessions.length === 0) {
      selectedSessionId = '';
      sel.appendChild(el('option', { value: '' }, ['No active sessions']));
    } else {
      if (!sessions.some((s) => s.id === selectedSessionId)) {
        selectedSessionId = sessions[0].id;
      }
      for (const s of sessions) {
        sel.appendChild(el('option', { value: s.id }, [`${s.id} (${s.shell})`]));
      }
      sel.value = selectedSessionId;
    }
    if (writeInput) writeInput.disabled = !mutable || !selectedSessionId;
    if (writeBtn) writeBtn.disabled = !mutable || !selectedSessionId;
  }

  // Sessions table
  const wrap = $('sessions-wrap');
  if (wrap) {
    clearEl(wrap);
    wrap.className = '';
    if (sessions.length === 0) {
      wrap.className = 'empty';
      wrap.textContent = 'No active terminal sessions.';
    } else {
      const tbody = el('tbody');
      for (const s of sessions) {
        const viewBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm',
            onclick: () => {
              selectedSessionId = s.id;
              if (sel) sel.value = s.id;
              selectTab('output');
            },
          },
          ['View']
        );
        const killBtn = el(
          'button',
          {
            type: 'button',
            className: 'sm danger',
            disabled: !mutable,
            onclick: async () => {
              if (!callServerTool) return;
              try {
                await callServerTool('terminal_kill', { sessionId: s.id });
                showToast(`Ended session ${s.id}`);
                await refreshState();
              } catch (err) {
                showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
              }
            },
          },
          ['End']
        );
        tbody.appendChild(
          el('tr', {}, [
            el('td', { className: 'mono' }, [s.id]),
            el('td', { className: 'mono' }, [s.shell]),
            el('td', { className: 'mono' }, [s.cwd]),
            el('td', {}, [
              el('span', { className: s.alive ? 'badge ok' : 'badge' }, [
                s.alive ? 'ALIVE' : `EXITED (${s.exitCode ?? 0})`,
              ]),
              ...(s.elevated ? [el('span', { className: 'badge warn', style: 'margin-left:4px;' }, ['ADMIN'])] : []),
            ]),
            el('td', {}, [el('div', { className: 'actions' }, [viewBtn, killBtn])]),
          ])
        );
      }
      wrap.appendChild(
        el('table', {}, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', {}, ['ID']),
              el('th', {}, ['Shell']),
              el('th', {}, ['Directory']),
              el('th', {}, ['Status']),
              el('th', {}, ['Actions']),
            ]),
          ]),
          tbody,
        ])
      );
    }
  }
}

/**
 * @param {string} sid
 */
async function loadSessionOutput(sid) {
  const box = $('terminal-output');
  if (!box || !callServerTool || !sid) return;
  try {
    const res = await callServerTool('terminal_read', { sessionId: sid });
    box.textContent = typeof res?.output === 'string' && res.output ? res.output : '(no output yet)';
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    box.textContent = `Error reading session: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function refreshState() {
  if (!callServerTool) return;
  try {
    const data = await callServerTool('terminal_app_get_state', {});
    if (data) render(/** @type {TerminalState} */ (data));
  } catch (err) {
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => void refreshState());
$('btn-read-output')?.addEventListener('click', () => {
  if (selectedSessionId) void loadSessionOutput(selectedSessionId);
});
$('session-select')?.addEventListener('change', (ev) => {
  selectedSessionId = /** @type {HTMLSelectElement} */ (ev.target).value;
  if (selectedSessionId) void loadSessionOutput(selectedSessionId);
});

$('btn-new-session')?.addEventListener('click', async () => {
  if (!callServerTool || !canMutate(currentState)) return;
  try {
    const res = await callServerTool('terminal_create', {});
    if (typeof res?.id === 'string') selectedSessionId = res.id;
    showToast('Started new terminal session');
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

$('btn-send-write')?.addEventListener('click', async () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-write'));
  const text = inp?.value ?? '';
  if (!callServerTool || !selectedSessionId || !text || !canMutate(currentState)) return;
  try {
    await callServerTool('terminal_write', { sessionId: selectedSessionId, input: `${text}\n` });
    if (inp) inp.value = '';
    await loadSessionOutput(selectedSessionId);
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

$('btn-run-exec')?.addEventListener('click', async () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-exec'));
  const box = $('exec-output');
  const cmd = inp?.value.trim() ?? '';
  if (!callServerTool || !cmd || !canMutate(currentState)) return;
  if (box) box.textContent = 'Running…';
  try {
    const res = await callServerTool('terminal_exec', { command: cmd });
    if (box) {
      box.textContent =
        typeof res?.output === 'string' ? res.output || `(exit ${res.exitCode ?? 0})` : JSON.stringify(res, null, 2);
    }
  } catch (err) {
    if (box) box.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
});

connectApp({
  name: 'Local Terminal',
  version: '0.10.0',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {TerminalState} */ (data);
    if (st.activeTab) selectTab(st.activeTab);
    render(st);
  },
})
  .then(({ callTool }) => {
    callServerTool = callTool;
    return refreshState();
  })
  .catch((err) => {
    setBadge($('badge-status'), 'OFFLINE', 'err');
    showToast(`Connect error: ${err instanceof Error ? err.message : String(err)}`);
  });
