// @ts-check
import {
  $,
  appendKv,
  canMutate,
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

let refreshSeq = 0;
let outputReqSeq = 0;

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
  const readBtn = /** @type {HTMLButtonElement | null} */ ($('btn-read-output'));
  const execInput = /** @type {HTMLInputElement | null} */ ($('input-exec'));
  const execBtn = /** @type {HTMLButtonElement | null} */ ($('btn-run-exec'));
  const outBox = $('terminal-output');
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
      outputReqSeq++;
      sel.appendChild(el('option', { value: '' }, ['No active sessions']));
      if (outBox) outBox.textContent = 'No active terminal sessions.';
    } else {
      if (!sessions.some((s) => s.id === selectedSessionId)) {
        selectedSessionId = sessions[0].id;
      }
      for (const s of sessions) {
        sel.appendChild(el('option', { value: s.id }, [`${s.id} (${s.shell})`]));
      }
      sel.value = selectedSessionId;
    }
  }
  const hasSession = Boolean(selectedSessionId && callServerTool);
  if (readBtn) readBtn.disabled = !hasSession;
  const ctrlCBtn = /** @type {HTMLButtonElement | null} */ ($('btn-ctrl-c'));
  const clearOutBtn = /** @type {HTMLButtonElement | null} */ ($('btn-clear-output'));
  const searchInput = /** @type {HTMLInputElement | null} */ ($('input-search-scrollback'));
  const searchMode = /** @type {HTMLSelectElement | null} */ ($('search-mode'));
  const searchBtn = /** @type {HTMLButtonElement | null} */ ($('btn-search-scrollback'));
  const clearSearchBtn = /** @type {HTMLButtonElement | null} */ ($('btn-clear-search'));
  if (ctrlCBtn) ctrlCBtn.disabled = !mutable || !selectedSessionId || !callServerTool;
  if (clearOutBtn) clearOutBtn.disabled = !selectedSessionId;
  if (searchInput) searchInput.disabled = !hasSession;
  if (searchMode) searchMode.disabled = !hasSession;
  if (searchBtn) searchBtn.disabled = !hasSession;
  if (clearSearchBtn) clearSearchBtn.disabled = !hasSession;
  if (writeInput) writeInput.disabled = !mutable || !selectedSessionId;
  if (writeBtn) writeBtn.disabled = !mutable || !selectedSessionId;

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
        const viewBtn = /** @type {HTMLButtonElement} */ (
          el(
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
          )
        );
        /** @type {ReturnType<typeof setTimeout> | null} */
        let confirmTimer = null;
        const resetKillConfirm = () => {
          if (confirmTimer) {
            clearTimeout(confirmTimer);
            confirmTimer = null;
          }
          killBtn.dataset.confirming = '0';
          killBtn.textContent = 'End';
          killBtn.setAttribute('aria-label', `End session ${s.id}`);
        };
        const killBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: 'sm danger',
              disabled: !mutable,
              'aria-label': `End session ${s.id}`,
              'data-confirming': '0',
              onclick: async () => {
                if (!callServerTool || !canMutate(currentState)) return;
                if (killBtn.dataset.confirming !== '1') {
                  killBtn.dataset.confirming = '1';
                  killBtn.textContent = 'Confirm?';
                  killBtn.setAttribute('aria-label', `Confirm ending session ${s.id}`);
                  confirmTimer = setTimeout(() => {
                    if (killBtn.isConnected) resetKillConfirm();
                    else confirmTimer = null;
                  }, 4000);
                  return;
                }
                if (confirmTimer) {
                  clearTimeout(confirmTimer);
                  confirmTimer = null;
                }
                viewBtn.disabled = true;
                killBtn.disabled = true;
                try {
                  await callServerTool('terminal_kill', { sessionId: s.id });
                  showToast(`Ended session ${s.id}`);
                  await refreshState();
                } catch (err) {
                  showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
                  if (killBtn.isConnected) resetKillConfirm();
                } finally {
                  if (callServerTool !== null) {
                    if (viewBtn.isConnected) viewBtn.disabled = false;
                    if (killBtn.isConnected) killBtn.disabled = !canMutate(currentState);
                  }
                }
              },
            },
            ['End']
          )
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
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Terminal sessions' }, [
          el('table', { 'aria-label': 'Terminal sessions' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['ID']),
                el('th', { scope: 'col' }, ['Shell']),
                el('th', { scope: 'col' }, ['Directory']),
                el('th', { scope: 'col' }, ['Status']),
                el('th', { scope: 'col' }, ['Actions']),
              ]),
            ]),
            tbody,
          ]),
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
  const seq = ++outputReqSeq;
  try {
    const res = await callServerTool('terminal_read', { sessionId: sid });
    if (seq !== outputReqSeq || sid !== selectedSessionId) return;
    box.textContent = typeof res?.output === 'string' && res.output ? res.output : '(no output yet)';
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    if (seq !== outputReqSeq || sid !== selectedSessionId) return;
    box.textContent = `Error reading session: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function refreshState() {
  if (!callServerTool) return;
  const seq = ++refreshSeq;
  try {
    const data = await callServerTool('terminal_app_get_state', {});
    if (seq !== refreshSeq) return;
    if (data) render(/** @type {TerminalState} */ (data));
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Searches the selected session scrollback via `terminal_search_scrollback`.
 */
async function runScrollbackSearch() {
  const box = $('terminal-output');
  const inp = /** @type {HTMLInputElement | null} */ ($('input-search-scrollback'));
  const modeSel = /** @type {HTMLSelectElement | null} */ ($('search-mode'));
  const query = inp?.value.trim() ?? '';
  if (!box || !callServerTool || !selectedSessionId) return;
  if (!query) {
    await loadSessionOutput(selectedSessionId);
    return;
  }
  const mode =
    modeSel?.value === 'fuzzy' || modeSel?.value === 'regex' || modeSel?.value === 'substring'
      ? modeSel.value
      : 'substring';
  const seq = ++outputReqSeq;
  try {
    const res = await callServerTool('terminal_search_scrollback', {
      sessionId: selectedSessionId,
      query,
      mode,
    });
    if (seq !== outputReqSeq) return;
    const matches = Array.isArray(res?.matches) ? res.matches : [];
    if (matches.length === 0) {
      box.textContent = `No matches for "${query}" (${mode}).`;
      return;
    }
    const header = `Matched ${matches.length} line(s) for "${query}" (${mode}):\n`;
    box.textContent =
      header + matches.map((m) => `L${Number(m?.lineNumber ?? 0)}: ${String(m?.text ?? '')}`).join('\n');
    box.scrollTop = 0;
  } catch (err) {
    if (seq !== outputReqSeq) return;
    box.textContent = `Search error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

$('btn-refresh')?.addEventListener('click', () => void refreshState());
$('btn-read-output')?.addEventListener('click', () => {
  if (selectedSessionId) void loadSessionOutput(selectedSessionId);
});
$('btn-clear-output')?.addEventListener('click', () => {
  const box = $('terminal-output');
  if (box) box.textContent = '';
});
$('btn-ctrl-c')?.addEventListener('click', async () => {
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-ctrl-c'));
  if (!callServerTool || !selectedSessionId || !canMutate(currentState)) return;
  if (btn) btn.disabled = true;
  try {
    await callServerTool('terminal_write', { sessionId: selectedSessionId, input: '\x03' });
    showToast('Sent Ctrl+C');
    await loadSessionOutput(selectedSessionId);
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (btn && btn.isConnected)
      btn.disabled = !(callServerTool !== null && canMutate(currentState) && selectedSessionId);
  }
});
$('btn-search-scrollback')?.addEventListener('click', () => void runScrollbackSearch());
$('btn-clear-search')?.addEventListener('click', () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-search-scrollback'));
  if (inp) inp.value = '';
  if (selectedSessionId) void loadSessionOutput(selectedSessionId);
});
$('input-search-scrollback')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    void runScrollbackSearch();
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    const inp = /** @type {HTMLInputElement | null} */ ($('input-search-scrollback'));
    if (inp) inp.value = '';
    if (selectedSessionId) void loadSessionOutput(selectedSessionId);
  }
});
$('session-select')?.addEventListener('change', (ev) => {
  selectedSessionId = /** @type {HTMLSelectElement} */ (ev.target).value;
  const readBtn = /** @type {HTMLButtonElement | null} */ ($('btn-read-output'));
  if (readBtn) readBtn.disabled = !selectedSessionId || !callServerTool;
  if (selectedSessionId) {
    void loadSessionOutput(selectedSessionId);
  } else {
    outputReqSeq++;
    const outBox = $('terminal-output');
    if (outBox) outBox.textContent = 'No active terminal sessions.';
  }
});

$('btn-new-session')?.addEventListener('click', async () => {
  if (!callServerTool || !canMutate(currentState)) return;
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-new-session'));
  if (btn) btn.disabled = true;
  try {
    const res = await callServerTool('terminal_create', {});
    if (typeof res?.id === 'string') selectedSessionId = res.id;
    showToast('Started new terminal session');
    await refreshState();
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (btn && btn.isConnected && callServerTool !== null) btn.disabled = !canMutate(currentState);
  }
});

$('btn-send-write')?.addEventListener('click', async () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-write'));
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-send-write'));
  const text = inp?.value ?? '';
  if (!callServerTool || !selectedSessionId || !text || !canMutate(currentState)) return;
  if (btn) btn.disabled = true;
  if (inp) inp.disabled = true;
  try {
    await callServerTool('terminal_write', { sessionId: selectedSessionId, input: `${text}\n` });
    if (inp) inp.value = '';
    await loadSessionOutput(selectedSessionId);
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    const allow = Boolean(callServerTool !== null && canMutate(currentState) && selectedSessionId);
    if (btn && btn.isConnected) btn.disabled = !allow;
    if (inp && inp.isConnected) inp.disabled = !allow;
  }
});

$('btn-run-exec')?.addEventListener('click', async () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-exec'));
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-run-exec'));
  const box = $('exec-output');
  const cmd = inp?.value.trim() ?? '';
  if (!callServerTool || !cmd || !canMutate(currentState)) return;
  if (btn) btn.disabled = true;
  if (inp) inp.disabled = true;
  if (box) box.textContent = 'Running…';
  try {
    const res = await callServerTool('terminal_exec', { command: cmd });
    if (box) {
      box.textContent =
        typeof res?.output === 'string' ? res.output || `(exit ${res.exitCode ?? 0})` : JSON.stringify(res, null, 2);
    }
  } catch (err) {
    if (box) box.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    const allow = Boolean(callServerTool !== null && canMutate(currentState));
    if (btn && btn.isConnected) btn.disabled = !allow;
    if (inp && inp.isConnected) inp.disabled = !allow;
  }
});

$('input-write')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    const btn = /** @type {HTMLButtonElement | null} */ ($('btn-send-write'));
    if (btn && !btn.disabled) {
      ev.preventDefault();
      btn.click();
    }
  }
});

$('input-exec')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    const btn = /** @type {HTMLButtonElement | null} */ ($('btn-run-exec'));
    if (btn && !btn.disabled) {
      ev.preventDefault();
      btn.click();
    }
  }
});

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

connectApp({
  name: 'Local Terminal',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {TerminalState} */ (data);
    if (st.activeTab) selectTab(st.activeTab);
    render(st);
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
