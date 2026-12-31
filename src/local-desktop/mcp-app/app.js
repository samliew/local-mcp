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
 * @typedef {Object} DesktopState
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnly]
 * @property {boolean} [allowScreenCapture]
 * @property {boolean} [allowClipboardWrite]
 * @property {boolean} [allowDesktopInput]
 * @property {boolean} [allowElevated]
 * @property {boolean} [hudOverlayEnabled]
 * @property {{ supported?: boolean, enabled?: boolean, active?: boolean, escaped?: boolean, lastActivityAt?: number | null, error?: string | null }} [hudStatus]
 * @property {boolean} [cornerFailsafeEnabled]
 * @property {boolean} [escapeKillSwitchEnabled]
 * @property {boolean} [blockAltF4]
 * @property {number} [maxInputActionsPerMinute]
 * @property {string | null} [inputBackend]
 * @property {boolean} [elevatedHelperActive]
 * @property {number} [maxImageWidth]
 * @property {number} [imageQuality]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 * @property {{ state?: string, installed?: boolean, port?: number, agentEnrolled?: boolean, agentOnline?: boolean }} [remotePlugin]
 * @property {Array<{ shareId?: string, name?: string, type?: string, consent?: string, expiresAt?: string }>} [shares]
 */

/** @type {DesktopState | null} */
let currentState = null;
/** @type {((name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null} */
let callServerTool = null;

let refreshSeq = 0;

const { selectTab } = initTabs(['overview', 'clipboard', 'remote']);

/**
 * @param {DesktopState | null} st
 * @returns {boolean}
 */
function canRevokeShares(st) {
  const rpState = String(
    st?.remotePlugin?.state || (st?.remotePlugin?.installed === false ? 'not_installed' : 'stopped')
  ).toLowerCase();
  return Boolean(st?.isLocalhost && st?.toolProfile !== 'readonly' && rpState === 'running');
}

/**
 * @param {DesktopState | null} st
 */
function render(st) {
  currentState = st;
  if (!st) return;

  const rp = st.remotePlugin ?? {};
  const rpState = String(rp.state || (rp.installed === false ? 'not_installed' : 'stopped')).toLowerCase();
  const rpRunning = rpState === 'running';
  const mutable = canMutate(st);
  const canWriteClip = mutable && Boolean(st.allowClipboardWrite);
  const canRevoke = canRevokeShares(st);

  setBadge($('badge-mode'), st.readOnly ? 'READ-ONLY' : 'READY', st.readOnly ? 'warn' : 'ok');
  setBadge(
    $('badge-remote'),
    `Remote: ${rpState.toUpperCase().replace(/_/g, ' ')}`,
    rpRunning ? 'ok' : rpState === 'crashed' ? 'err' : 'warn'
  );
  renderReadOnlyNotice($('readonly-notice'), st);

  const clipInp = /** @type {HTMLInputElement | null} */ ($('input-clip'));
  const clipBtn = /** @type {HTMLButtonElement | null} */ ($('btn-write-clip'));
  if (clipInp) clipInp.disabled = !canWriteClip;
  if (clipBtn) clipBtn.disabled = !canWriteClip;

  // Overview KPIs
  const kpi = $('kpi-grid');
  if (kpi) {
    clearEl(kpi);
    appendKv(kpi, 'Screen Capture', st.allowScreenCapture ? 'ON' : 'OFF');
    appendKv(
      kpi,
      'Desktop Input',
      st.allowDesktopInput ? `ON${st.inputBackend ? ` (${st.inputBackend})` : ''}` : 'OFF'
    );
    appendKv(kpi, 'Elevated Access', st.allowElevated ? 'ON' : 'OFF');
    appendKv(kpi, 'Clipboard Write', st.allowClipboardWrite ? 'ON' : 'OFF');
    appendKv(kpi, 'Max Width', `${st.maxImageWidth ?? 1280}px`);
    appendKv(kpi, 'JPEG Quality', `${st.imageQuality ?? 80}%`);
  }

  const safety = $('safety-list');
  if (safety) {
    clearEl(safety);
    safety.className = '';
    const hudStatus = st.hudStatus;
    const hudLabel = !st.hudOverlayEnabled
      ? hudStatus?.supported === false
        ? 'OFF (unsupported)'
        : 'OFF'
      : hudStatus?.supported === false
        ? 'ON (unsupported)'
        : hudStatus?.escaped
          ? 'PAUSED (ESC)'
          : hudStatus?.active
            ? 'ACTIVE'
            : 'ON';
    const rows = [
      ['Read-Only Mode', st.readOnly ? 'ON' : 'OFF'],
      ['Allow Screen Capture', st.allowScreenCapture ? 'ON' : 'OFF'],
      ['Allow Desktop Input', st.allowDesktopInput ? 'ON' : 'OFF'],
      ['Elevated Access (Admin)', st.allowElevated ? 'ON' : 'OFF'],
      ['Allow Clipboard Write', st.allowClipboardWrite ? 'ON' : 'OFF'],
      ['HUD Overlay', hudLabel],
      ['Corner Failsafe', st.cornerFailsafeEnabled ? 'ON' : 'OFF'],
      ['ESC Kill-Switch', st.escapeKillSwitchEnabled ? 'ON' : 'OFF'],
      ['Block Alt+F4', st.blockAltF4 ? 'ON' : 'OFF'],
      [
        'Max Input Rate',
        Number.isFinite(st.maxInputActionsPerMinute) ? `${st.maxInputActionsPerMinute}/min` : '300/min',
      ],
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

  // Remote Plugin tab
  const rKpi = $('remote-kpi');
  if (rKpi) {
    clearEl(rKpi);
    appendKv(rKpi, 'Remote Plugin', rpState.toUpperCase().replace(/_/g, ' '));
    appendKv(rKpi, 'Remote Agent', rp.agentOnline ? 'Online' : rp.agentEnrolled ? 'Offline' : 'Not Installed');
    appendKv(rKpi, 'HTTPS Port', String(rp.port ?? 4430));
  }

  const sharesWrap = $('shares-wrap');
  const shares = Array.isArray(st.shares) ? st.shares : [];
  if (sharesWrap) {
    clearEl(sharesWrap);
    sharesWrap.className = '';
    if (rpState === 'not_installed') {
      sharesWrap.className = 'empty';
      sharesWrap.textContent = 'Remote Plugin is not installed.';
    } else if (!rpRunning) {
      sharesWrap.className = 'empty';
      sharesWrap.textContent = 'Remote Plugin is not running.';
    } else if (shares.length === 0) {
      sharesWrap.className = 'empty';
      sharesWrap.textContent = 'No active remote sessions.';
    } else {
      const tbody = el('tbody');
      for (const sh of shares) {
        const sid = String(sh.shareId || '');
        let armed = false;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let armTimer = null;
        const revBtn = /** @type {HTMLButtonElement} */ (
          el(
            'button',
            {
              type: 'button',
              className: 'sm danger',
              disabled: !canRevoke,
            },
            ['Revoke']
          )
        );
        const resetArm = () => {
          armed = false;
          if (armTimer) {
            clearTimeout(armTimer);
            armTimer = null;
          }
          if (revBtn.isConnected) {
            revBtn.textContent = 'Revoke';
            revBtn.setAttribute('aria-label', `Revoke session ${sid}`);
          }
        };
        revBtn.setAttribute('aria-label', `Revoke session ${sid}`);
        revBtn.addEventListener('click', async () => {
          if (!callServerTool || !sid || !canRevokeShares(currentState)) return;
          if (!armed) {
            armed = true;
            revBtn.textContent = 'Confirm Revoke';
            revBtn.setAttribute('aria-label', `Confirm revoking session ${sid}`);
            armTimer = setTimeout(resetArm, 4_000);
            return;
          }
          resetArm();
          revBtn.disabled = true;
          try {
            await callServerTool('remote_desktop_share_revoke', { shareId: sid });
            showToast(`Revoked session ${sid}`);
            await refreshState();
          } catch (err) {
            showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            if (callServerTool !== null && revBtn.isConnected) {
              revBtn.disabled = !canRevokeShares(currentState);
            }
          }
        });
        tbody.appendChild(
          el('tr', {}, [
            el('td', {}, [String(sh.name || 'Guest')]),
            el('td', { className: 'mono' }, [sid]),
            el('td', {}, [String(sh.type || 'desktop')]),
            el('td', {}, [revBtn]),
          ])
        );
      }
      sharesWrap.appendChild(
        el('div', { className: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Active remote sessions' }, [
          el('table', { 'aria-label': 'Active remote sessions' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { scope: 'col' }, ['Guest']),
                el('th', { scope: 'col' }, ['Share ID']),
                el('th', { scope: 'col' }, ['Access']),
                el('th', { scope: 'col' }, ['Action']),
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
    const data = await callServerTool('desktop_app_get_state', {});
    if (seq !== refreshSeq) return;
    if (data) render(/** @type {DesktopState} */ (data));
  } catch (err) {
    if (seq !== refreshSeq) return;
    showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$('btn-refresh')?.addEventListener('click', () => void refreshState());

$('btn-read-clip')?.addEventListener('click', async () => {
  const box = $('clip-preview');
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-read-clip'));
  if (!callServerTool || !box) return;
  if (btn) btn.disabled = true;
  try {
    const res = await callServerTool('clipboard_read', {});
    box.textContent = typeof res?.text === 'string' ? res.text || '(clipboard empty)' : JSON.stringify(res, null, 2);
  } catch (err) {
    box.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (btn && btn.isConnected && callServerTool !== null) btn.disabled = false;
  }
});

$('btn-write-clip')?.addEventListener('click', async () => {
  const inp = /** @type {HTMLInputElement | null} */ ($('input-clip'));
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-write-clip'));
  const text = inp?.value ?? '';
  if (!callServerTool || !text || !canMutate(currentState) || !currentState?.allowClipboardWrite) return;
  if (btn) btn.disabled = true;
  if (inp) inp.disabled = true;
  try {
    await callServerTool('clipboard_write', { text });
    if (inp) inp.value = '';
    showToast('Updated clipboard');
  } catch (err) {
    showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    const allow = Boolean(callServerTool !== null && canMutate(currentState) && currentState?.allowClipboardWrite);
    if (btn && btn.isConnected) btn.disabled = !allow;
    if (inp && inp.isConnected) inp.disabled = !allow;
  }
});

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

connectApp({
  name: 'Local Desktop & Remote Access',
  onToolResult: (data) => {
    if (!data) return;
    const st = /** @type {DesktopState} */ (data);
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
