// @ts-check
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import {
  $,
  appendKv,
  canMutate,
  disablePanelActions,
  extractStructured,
  extractToolError,
  setBadge,
} from '../../shared/mcp-app-shell.js';

/**
 * @typedef {Object} StepTraceItem
 * @property {number} [step]
 * @property {string} [tool]
 * @property {string} [outcome]
 * @property {number} [latencyMs]
 * @property {string} [summary]
 */

/**
 * @typedef {Object} StructuredToolData
 * @property {string} [kind]
 * @property {string} [status]
 * @property {string} [summary]
 * @property {string} [finalUrl]
 * @property {string} [provider]
 * @property {string} [model]
 * @property {number} [durationMs]
 * @property {StepTraceItem[]} [steps]
 * @property {unknown} [extractedData]
 * @property {string} [dashboardUrl]
 * @property {string} [activeTab]
 */

/**
 * @typedef {Object} AppStatePayload
 * @property {boolean} [isLocalhost]
 * @property {string} [toolProfile]
 * @property {boolean} [readOnlyMode]
 * @property {boolean} [globalReadOnly]
 * @property {string} [dashboardUrl]
 * @property {number} [activeSessions]
 * @property {number} [totalRequests]
 * @property {number} [blockedRequests]
 * @property {Array<Record<string, unknown>>} [pendingApprovals]
 * @property {Array<{ id: string, timestamp: string, toolName: string, mimeType: string, optimizedBytes: number }>} [screenshots]
 */

const app = new App({ name: 'Local Browser MCP Inspector', version: '3.2.0' }, {});

/** @type {StructuredToolData | null} */
let currentResultData = null;
/** @type {AppStatePayload | null} */
let currentServerState = null;
/** @type {Map<string, string>} */
const screenshotDataUrlCache = new Map();
let refreshSeq = 0;
let disconnected = false;

/**
 * @param {'trace' | 'shots' | 'status'} tab
 */
function selectTab(tab) {
  const tabs = /** @type {const} */ (['trace', 'shots', 'status']);
  for (const t of tabs) {
    const btn = $(`tab-btn-${t}`);
    const panel = $(`panel-${t}`);
    const active = t === tab;
    if (btn) {
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.setAttribute('tabindex', active ? '0' : '-1');
    }
    if (panel) panel.classList.toggle('hidden', !active);
  }
  if (tab === 'shots') {
    void loadLatestScreenshots();
  }
}

document.querySelector('nav.tabs[role="tablist"]')?.addEventListener('keydown', (ev) => {
  const e = /** @type {KeyboardEvent} */ (ev);
  const tabs = /** @type {const} */ (['trace', 'shots', 'status']);
  const current = tabs.findIndex((t) => document.activeElement?.id === `tab-btn-${t}`);
  if (current === -1) return;
  let nextIdx = -1;
  if (e.key === 'ArrowRight') nextIdx = (current + 1) % tabs.length;
  else if (e.key === 'ArrowLeft') nextIdx = (current - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = tabs.length - 1;
  if (nextIdx !== -1) {
    e.preventDefault();
    const nextTab = tabs[nextIdx];
    selectTab(nextTab);
    $(`tab-btn-${nextTab}`)?.focus();
  }
});

/**
 * @param {string} label
 * @param {'ok' | 'warn' | 'err' | ''} [tone]
 */
function setStatusBadge(label, tone = '') {
  setBadge($('badge-status'), label, tone);
}

/**
 * @param {StructuredToolData} data
 */
function renderTrace(data) {
  currentResultData = data;
  if (app.getHostCapabilities()?.updateModelContext) {
    $('btn-attach-ctx')?.classList.toggle('hidden', !currentResultData);
  }
  const emptyEl = $('trace-empty');
  const contentEl = $('trace-content');
  const kpisEl = $('trace-kpis');
  const summaryEl = $('trace-summary');
  const stepsCard = $('trace-steps-card');
  const stepsBody = $('trace-steps-body');
  const dataCard = $('trace-data-card');
  const dataPre = $('trace-data-pre');

  if (!emptyEl || !contentEl || !kpisEl || !summaryEl || !stepsCard || !stepsBody || !dataCard || !dataPre) return;

  emptyEl.classList.add('hidden');
  contentEl.classList.remove('hidden');

  kpisEl.replaceChildren();
  appendKv(kpisEl, 'Status', String(data.status ?? 'ok'));
  if (typeof data.durationMs === 'number') {
    appendKv(kpisEl, 'Duration', `${data.durationMs} ms`);
  }
  if (data.provider || data.model) {
    appendKv(kpisEl, 'LLM', [data.provider, data.model].filter(Boolean).join(' / '));
  }
  if (data.finalUrl) {
    appendKv(kpisEl, 'Final URL', data.finalUrl);
  }

  summaryEl.textContent = data.summary || 'Completed.';

  const steps = Array.isArray(data.steps) ? data.steps : [];
  stepsBody.replaceChildren();
  if (steps.length > 0) {
    stepsCard.classList.remove('hidden');
    for (const s of steps) {
      const tr = document.createElement('tr');
      const cells = [
        String(s.step ?? ''),
        String(s.tool ?? ''),
        String(s.outcome ?? ''),
        typeof s.latencyMs === 'number' ? `${s.latencyMs}ms` : '-',
        String(s.summary ?? ''),
      ];
      for (const text of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
      }
      stepsBody.appendChild(tr);
    }
  } else {
    stepsCard.classList.add('hidden');
  }

  if (data.extractedData !== undefined && data.extractedData !== null) {
    dataCard.classList.remove('hidden');
    dataPre.textContent =
      typeof data.extractedData === 'string' ? data.extractedData : JSON.stringify(data.extractedData, null, 2);
  } else {
    dataCard.classList.add('hidden');
  }

  if (data.activeTab === 'gallery') {
    selectTab('shots');
  } else if (data.activeTab === 'approvals') {
    selectTab('status');
  }
}

/**
 * @param {AppStatePayload} state
 */
function renderServerState(state) {
  currentServerState = state;
  const modeBadge = $('badge-mode');
  if (modeBadge) {
    modeBadge.classList.remove('hidden');
    modeBadge.textContent = state.readOnlyMode ? 'Read-Only Mode' : 'Full Access';
    modeBadge.className = state.readOnlyMode ? 'badge warn' : 'badge ok';
  }

  const pending = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [];
  const appBadge = $('badge-approvals');
  if (appBadge) {
    if (pending.length > 0) {
      appBadge.classList.remove('hidden');
      appBadge.textContent = `${pending.length} Pending Approval${pending.length === 1 ? '' : 's'}`;
      appBadge.className = 'badge err';
    } else {
      appBadge.classList.add('hidden');
    }
  }

  const dashUrlEl = $('dashboard-url');
  if (dashUrlEl && state.dashboardUrl) {
    dashUrlEl.textContent = state.dashboardUrl;
  }

  const canToggleReadOnly = canMutate({ ...state, readOnlyMode: false, readOnly: false });
  const isLocal = Boolean(state.isLocalhost);
  const noteEl = $('operator-controls-note');
  if (noteEl) {
    noteEl.textContent = canToggleReadOnly
      ? 'Connected from same-machine localhost — operator controls enabled here and on the dashboard: '
      : isLocal
        ? 'Operator controls are locked by Global Read-Only Mode or a read-only access key: '
        : 'Approving blocked calls and toggling Read-Only Mode are restricted to the loopback dashboard: ';
  }
  const actionsEl = $('operator-controls-actions');
  if (actionsEl) {
    actionsEl.classList.toggle('hidden', !isLocal);
  }
  const toggleBtn = /** @type {HTMLButtonElement | null} */ ($('btn-toggle-readonly'));
  if (toggleBtn) {
    const lockedByGlobal = Boolean(state.globalReadOnly && state.readOnlyMode);
    toggleBtn.textContent = state.readOnlyMode ? 'Disable Read-Only Mode' : 'Enable Read-Only Mode';
    toggleBtn.setAttribute('aria-pressed', state.readOnlyMode ? 'true' : 'false');
    toggleBtn.disabled = !canToggleReadOnly;
    toggleBtn.title = lockedByGlobal
      ? 'Locked ON by Global Read-Only on the Shared Dashboard.'
      : !canToggleReadOnly
        ? 'Mutating operator controls are disabled for this session.'
        : '';
  }

  const statusKpis = $('status-kpis');
  if (statusKpis) {
    statusKpis.replaceChildren();
    appendKv(statusKpis, 'Mode', state.readOnlyMode ? 'Read-Only' : 'Read/Write');
    appendKv(statusKpis, 'Active Sessions', String(state.activeSessions ?? 0));
    appendKv(statusKpis, 'Total Requests', String(state.totalRequests ?? 0));
    appendKv(statusKpis, 'Blocked', String(state.blockedRequests ?? 0));
  }

  const approvalsCard = $('approvals-card');
  const approvalsList = $('approvals-list');
  const approvalsPre = $('approvals-pre');
  if (approvalsCard && approvalsPre && approvalsList) {
    if (pending.length > 0) {
      approvalsCard.classList.remove('hidden');
      if (canMutate(state) && app.getHostCapabilities()?.serverTools) {
        approvalsPre.classList.add('hidden');
        approvalsList.classList.remove('hidden');
        approvalsList.replaceChildren();
        for (const item of pending) {
          const row = document.createElement('div');
          row.className = 'card';
          row.style.marginBottom = '0';
          const title = document.createElement('div');
          title.className = 'mono';
          const remSec = typeof item.remainingMs === 'number' ? Math.max(0, Math.ceil(item.remainingMs / 1000)) : 0;
          title.textContent = `${String(item.toolName || 'tool')} (${remSec}s left)`;
          const args = document.createElement('div');
          args.className = 'muted mono';
          args.style.marginTop = '4px';
          args.textContent = String(item.argsSummary || '');
          const btnRow = document.createElement('div');
          btnRow.className = 'row';
          btnRow.style.marginTop = '8px';
          const approveBtn = document.createElement('button');
          approveBtn.type = 'button';
          approveBtn.className = 'primary';
          approveBtn.textContent = 'Approve';
          const denyBtn = document.createElement('button');
          denyBtn.type = 'button';
          denyBtn.textContent = 'Deny';
          const handleDecision = async (/** @type {boolean} */ approved) => {
            if (!canMutate(currentServerState)) return;
            approveBtn.disabled = true;
            denyBtn.disabled = true;
            try {
              const res = await app.callServerTool({
                name: 'browser_app_decide_approval',
                arguments: { id: String(item.id || ''), approved },
              });
              if (res?.isError) {
                throw new Error(extractToolError(res));
              }
              setStatusBadge(approved ? 'Approved' : 'Denied', approved ? 'ok' : 'warn');
            } catch (err) {
              setStatusBadge(err instanceof Error ? err.message : 'Decision failed', 'err');
            } finally {
              await refreshServerState();
              const allow = !disconnected && canMutate(currentServerState);
              if (approveBtn.isConnected) approveBtn.disabled = !allow;
              if (denyBtn.isConnected) denyBtn.disabled = !allow;
            }
          };
          approveBtn.addEventListener('click', () => {
            void handleDecision(true);
          });
          denyBtn.addEventListener('click', () => {
            void handleDecision(false);
          });
          btnRow.append(approveBtn, denyBtn);
          row.append(title, args, btnRow);
          approvalsList.appendChild(row);
        }
      } else {
        approvalsList.classList.add('hidden');
        approvalsPre.classList.remove('hidden');
        approvalsPre.textContent = JSON.stringify(pending, null, 2);
      }
    } else {
      approvalsCard.classList.add('hidden');
    }
  }

  renderScreenshotList(Array.isArray(state.screenshots) ? state.screenshots : []);
}

const ALLOWED_SCREENSHOT_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,/i;
const MAX_SCREENSHOT_CACHE_ENTRIES = 20;

/**
 * @param {Array<{ id: string, timestamp: string, toolName: string, mimeType: string, optimizedBytes: number }>} shots
 */
function renderScreenshotList(shots) {
  const emptyEl = $('shots-empty');
  const gridEl = $('shots-grid');
  if (!emptyEl || !gridEl) return;

  gridEl.replaceChildren();
  if (shots.length === 0) {
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  for (const shot of shots) {
    const card = document.createElement('div');
    card.className = 'shot-card';

    const meta = document.createElement('div');
    meta.className = 'muted mono';
    meta.textContent = `${shot.toolName} (${Math.max(1, Math.round(shot.optimizedBytes / 1024))} KB)`;
    card.appendChild(meta);

    const cached = screenshotDataUrlCache.get(shot.id);
    if (cached && ALLOWED_SCREENSHOT_DATA_URL_RE.test(cached)) {
      const img = document.createElement('img');
      img.src = cached;
      img.alt = `Screenshot ${shot.id}`;
      card.appendChild(img);
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Load Screenshot';
      btn.addEventListener('click', () => {
        void fetchAndShowScreenshot(shot.id, card, btn);
      });
      card.appendChild(btn);
    }

    gridEl.appendChild(card);
  }
}

/**
 * @param {string} id
 * @param {HTMLElement} card
 * @param {HTMLButtonElement} btn
 */
async function fetchAndShowScreenshot(id, card, btn) {
  if (!app.getHostCapabilities()?.serverTools) return;
  btn.disabled = true;
  btn.textContent = 'Loading...';
  try {
    const result = await app.callServerTool({
      name: 'browser_app_get_screenshot',
      arguments: { id },
    });
    if (result?.isError) {
      throw new Error(extractToolError(result));
    }
    const sc = /** @type {{ dataUrl?: string } | null} */ (extractStructured(result));
    if (typeof sc?.dataUrl === 'string' && ALLOWED_SCREENSHOT_DATA_URL_RE.test(sc.dataUrl)) {
      if (screenshotDataUrlCache.has(id)) {
        screenshotDataUrlCache.delete(id);
      } else if (screenshotDataUrlCache.size >= MAX_SCREENSHOT_CACHE_ENTRIES) {
        const oldestKey = screenshotDataUrlCache.keys().next().value;
        if (oldestKey !== undefined) {
          screenshotDataUrlCache.delete(oldestKey);
        }
      }
      screenshotDataUrlCache.set(id, sc.dataUrl);
      const wasFocused = document.activeElement === btn;
      const img = document.createElement('img');
      img.src = sc.dataUrl;
      img.alt = `Screenshot ${id}`;
      img.tabIndex = -1;
      btn.replaceWith(img);
      if (wasFocused) img.focus();
    } else {
      btn.textContent = 'Unavailable';
    }
  } catch {
    btn.textContent = 'Failed to load';
    btn.disabled = false;
  }
}

async function loadLatestScreenshots() {
  if (!currentServerState) {
    await refreshServerState();
  }
}

async function refreshServerState() {
  if (!app.getHostCapabilities()?.serverTools) return;
  const seq = ++refreshSeq;
  try {
    const result = await app.callServerTool({
      name: 'browser_app_get_state',
      arguments: {},
    });
    if (seq !== refreshSeq) return;
    if (result?.isError) {
      throw new Error(extractToolError(result));
    }
    const structured = extractStructured(result);
    if (structured) {
      renderServerState(/** @type {AppStatePayload} */ (structured));
    }
  } catch (err) {
    if (seq !== refreshSeq) return;
    setStatusBadge(err instanceof Error ? err.message : 'State fetch failed', 'warn');
  }
}

/**
 * @param {unknown} theme
 */
function applySafeTheme(theme) {
  if (theme === 'dark' || theme === 'light') {
    applyDocumentTheme(theme);
  }
}

// Register all handlers BEFORE app.connect() so no notification is missed.
app.ontoolinput = (/** @type {{ arguments?: Record<string, unknown> }} */ params) => {
  const args = params?.arguments;
  setStatusBadge('Running...', 'warn');
  const emptyEl = $('trace-empty');
  if (emptyEl) {
    const taskLabel =
      args && typeof args === 'object' && typeof args.task === 'string'
        ? `Running task: ${args.task}`
        : 'Executing browser operation...';
    emptyEl.textContent = taskLabel;
  }
};

app.ontoolresult = (/** @type {Record<string, unknown>} */ result) => {
  const isError = Boolean(result?.isError);
  setStatusBadge(isError ? 'Error' : 'Ready', isError ? 'err' : 'ok');

  const sc = /** @type {(StructuredToolData & { text?: string }) | null} */ (extractStructured(result));
  if (sc) {
    if (sc.kind === 'monitor_state') {
      renderServerState(/** @type {AppStatePayload} */ (sc));
      renderTrace({
        status: 'connected',
        summary: 'Live Browser Inspector connected.',
        activeTab: sc.activeTab,
      });
    } else if (typeof sc.summary === 'string' || Array.isArray(sc.steps) || sc.extractedData !== undefined) {
      renderTrace(sc);
    } else if (typeof sc.text === 'string') {
      renderTrace({
        status: isError ? 'error' : 'ok',
        summary: sc.text,
      });
    } else {
      renderTrace({
        ...sc,
        status: sc.status ?? (isError ? 'error' : 'ok'),
        summary: isError ? extractToolError(result) : 'Completed.',
      });
    }
  }
  void refreshServerState();
};

app.ontoolcancelled = () => {
  setStatusBadge('Cancelled', 'warn');
};

app.onclose = () => {
  disconnected = true;
  setStatusBadge('Disconnected', 'err');
  disablePanelActions();
};

app.onerror = (/** @type {Error} */ err) => {
  setStatusBadge(`Error: ${err?.message || 'Host error'}`, 'err');
};

app.onhostcontextchanged = (/** @type {import('@modelcontextprotocol/ext-apps').McpUiHostContext} */ ctx) => {
  applySafeTheme(ctx?.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

$('tab-btn-trace')?.addEventListener('click', () => selectTab('trace'));
$('tab-btn-shots')?.addEventListener('click', () => selectTab('shots'));
$('tab-btn-status')?.addEventListener('click', () => selectTab('status'));
$('btn-refresh')?.addEventListener('click', () => {
  void refreshServerState();
});

$('btn-toggle-readonly')?.addEventListener('click', async () => {
  if (
    disconnected ||
    !app.getHostCapabilities()?.serverTools ||
    !currentServerState ||
    !canMutate({ ...currentServerState, readOnlyMode: false, readOnly: false })
  ) {
    return;
  }
  const btn = /** @type {HTMLButtonElement | null} */ ($('btn-toggle-readonly'));
  const nextReadOnly = !currentServerState.readOnlyMode;
  if (btn) btn.disabled = true;
  try {
    const res = await app.callServerTool({
      name: 'browser_app_set_read_only',
      arguments: { readOnly: nextReadOnly, scope: 'browser' },
    });
    if (res?.isError) {
      throw new Error(extractToolError(res));
    }
    setStatusBadge(nextReadOnly ? 'Read-Only ON' : 'Read-Only OFF', nextReadOnly ? 'warn' : 'ok');
  } catch (err) {
    setStatusBadge(err instanceof Error ? err.message : 'Toggle failed', 'err');
  } finally {
    await refreshServerState();
    if (btn && btn.isConnected) {
      const canToggle = Boolean(
        !disconnected &&
        currentServerState &&
        canMutate({ ...currentServerState, readOnlyMode: false, readOnly: false })
      );
      btn.disabled = !canToggle;
    }
  }
});

$('btn-attach-ctx')?.addEventListener('click', async () => {
  if (!app.getHostCapabilities()?.updateModelContext || !currentResultData) return;
  const summaryLines = [
    `Browser Inspector Snapshot (${currentResultData.status ?? 'ok'})`,
    currentResultData.finalUrl ? `URL: ${currentResultData.finalUrl}` : null,
    currentResultData.summary ? `Summary: ${currentResultData.summary}` : null,
  ].filter(Boolean);
  try {
    await app.updateModelContext({
      content: [{ type: 'text', text: summaryLines.join('\n') }],
    });
    setStatusBadge('Context attached', 'ok');
  } catch {
    setStatusBadge('Context attach failed', 'warn');
  }
});

async function main() {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    applySafeTheme(ctx?.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = app.getHostCapabilities();
    if (caps?.updateModelContext && currentResultData) {
      $('btn-attach-ctx')?.classList.remove('hidden');
    }
    if (!caps?.serverTools) {
      $('btn-refresh')?.classList.add('hidden');
    }

    setStatusBadge('Connected', 'ok');
    await refreshServerState();
  } catch {
    setStatusBadge('Offline', 'err');
    disablePanelActions();
  }
}

void main();
