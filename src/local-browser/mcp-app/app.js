// @ts-check
import {
  $,
  App,
  appendKv,
  applyDocumentTheme,
  applyHostStyleVariables,
  disablePanelActions,
  extractStructured,
  extractToolError,
  getMcpAppVersion,
  setBadge,
  startAutoRefresh,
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
 * @property {string} [traceId]
 * @property {string} [task]
 * @property {string | null} [startUrl]
 * @property {string} [status]
 * @property {string} [summary]
 * @property {string} [finalUrl]
 * @property {string} [provider]
 * @property {string} [model]
 * @property {number} [durationMs]
 * @property {StepTraceItem[]} [steps]
 * @property {Array<Record<string, unknown>>} [capturedSteps]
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
 * @property {Array<{ traceId: string, task: string, startUrl?: string | null, status: string, steps: Array<Record<string, unknown>> }>} [recentTraces]
 * @property {Array<{ sessionId: string, mode: string, tabCount: number, lastActiveAt: string }>} [sessions]
 */

const app = new App(
  {
    name: 'Local Browser MCP Inspector',
    version: getMcpAppVersion(),
  },
  {}
);

/** @type {StructuredToolData | null} */
let currentResultData = null;
/** @type {AppStatePayload | null} */
let currentServerState = null;
/** @type {Map<string, string>} */
const screenshotDataUrlCache = new Map();
let refreshSeq = 0;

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

document.querySelector('.tabs[role="tablist"]')?.addEventListener('keydown', (ev) => {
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

  const exportCard = $('trace-export-actions');
  const exportPre = $('trace-export-pre');
  if (exportCard) {
    const hasSteps = Boolean(resolveExportableTrace());
    exportCard.classList.toggle('hidden', !hasSteps);
    if (exportPre && !hasSteps) {
      exportPre.classList.add('hidden');
      exportPre.textContent = '';
    }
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

  const noteEl = $('operator-controls-note');
  if (noteEl) {
    noteEl.textContent =
      'Inspector is read-only. Approve blocked calls and toggle Read-Only Mode in the authenticated loopback dashboard: ';
  }
  const actionsEl = $('operator-controls-actions');
  if (actionsEl) {
    actionsEl.classList.add('hidden');
  }
  const toggleBtn = /** @type {HTMLButtonElement | null} */ ($('btn-toggle-readonly'));
  if (toggleBtn) {
    toggleBtn.disabled = true;
    toggleBtn.setAttribute('aria-pressed', state.readOnlyMode ? 'true' : 'false');
    toggleBtn.textContent = state.readOnlyMode ? 'Read-Only Mode (ON)' : 'Read-Only Mode (OFF)';
    toggleBtn.title = 'Manage Read-Only Mode in the authenticated loopback dashboard.';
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
        title.textContent = `${String(item.toolName || 'tool')} (${remSec}s left) — decide in dashboard`;
        const args = document.createElement('div');
        args.className = 'muted mono';
        args.style.marginTop = '4px';
        args.textContent = String(item.argsSummary || '');
        row.append(title, args);
        approvalsList.appendChild(row);
      }
    } else {
      approvalsCard.classList.add('hidden');
    }
  }

  renderScreenshotList(Array.isArray(state.screenshots) ? state.screenshots : []);
  const sessionsCard = $('sessions-card');
  const sessionsList = $('sessions-list');
  const sessions = Array.isArray(state.sessions) ? state.sessions : [];
  if (sessionsCard && sessionsList) {
    if (sessions.length > 0) {
      sessionsCard.classList.remove('hidden');
      sessionsList.replaceChildren();
      for (const s of sessions) {
        const row = document.createElement('div');
        row.className = 'mono muted';
        row.style.display = 'flex';
        row.style.alignItems = 'center';
        row.style.justifyContent = 'space-between';
        row.style.gap = '8px';
        const label = document.createElement('span');
        label.textContent = `${String(s.sessionId || 'default')} • ${String(s.mode || 'default')} • ${Number(s.tabCount || 0)} tab(s) • ${String(s.lastActiveAt || '')}`;
        row.appendChild(label);
        if (s.sessionId && s.sessionId !== 'default') {
          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.className = 'btn btn-ghost btn-xs';
          closeBtn.textContent = 'Close';
          closeBtn.addEventListener('click', async () => {
            try {
              await app.callServerTool({
                name: 'browser_session_close',
                arguments: { session_id: String(s.sessionId) },
              });
              setStatusBadge(`Closed session ${String(s.sessionId)}`, 'ok');
              await refreshServerState();
            } catch (err) {
              setStatusBadge(err instanceof Error ? err.message : 'Close failed', 'err');
            }
          });
          row.appendChild(closeBtn);
        }
        sessionsList.appendChild(row);
      }
    } else {
      sessionsCard.classList.add('hidden');
    }
  }
  const exportCard = $('trace-export-actions');
  if (exportCard) {
    exportCard.classList.toggle('hidden', !resolveExportableTrace());
  }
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

/** @type {{ stop: () => void, trigger: () => Promise<void> } | null} */
let autoRefreshHandle = null;

app.onclose = () => {
  autoRefreshHandle?.stop();
  autoRefreshHandle = null;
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

/**
 * Returns the active exportable completed trace from either the current tool result or server state.
 *
 * @returns {{ traceId: string, task: string, startUrl: string | null, steps: Array<Record<string, unknown>> } | null}
 */
function resolveExportableTrace() {
  if (
    currentResultData &&
    currentResultData.status === 'completed' &&
    Array.isArray(currentResultData.capturedSteps) &&
    currentResultData.capturedSteps.length > 0
  ) {
    return {
      traceId: currentResultData.traceId || 'trace',
      task: currentResultData.task || currentResultData.summary || 'browser-recipe',
      startUrl: currentResultData.startUrl ?? null,
      steps: currentResultData.capturedSteps,
    };
  }
  const latest = Array.isArray(currentServerState?.recentTraces)
    ? currentServerState.recentTraces.find(
        (t) => t.status === 'completed' && Array.isArray(t.steps) && t.steps.length > 0
      )
    : null;
  if (latest) {
    return {
      traceId: latest.traceId,
      task: latest.task || latest.traceId,
      startUrl: latest.startUrl ?? null,
      steps: latest.steps,
    };
  }
  return null;
}

/**
 * Formats a captured trace as a minimal `Local Automation` YAML workflow preview without `.innerHTML`.
 *
 * @param {{ traceId: string, task: string, steps: Array<Record<string, unknown>> }} trace
 * @returns {string}
 */
function formatTraceAsAutomationYaml(trace) {
  const id =
    String(trace.task || trace.traceId)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'browser-workflow';
  const inputNames = new Set();
  const placeholderRe = /\{\{([a-zA-Z0-9_]+)(?::[^}]*)?\}\}/g;
  for (const s of trace.steps.slice(0, 20)) {
    const serialized = JSON.stringify(s.arguments && typeof s.arguments === 'object' ? s.arguments : {});
    let m;
    while ((m = placeholderRe.exec(serialized)) !== null) {
      inputNames.add(m[1]);
    }
  }
  const lines = [
    `id: ${JSON.stringify(id)}`,
    `name: ${JSON.stringify(trace.task || id)}`,
    'enabled: true',
    'exposeAsTool: false',
  ];
  if (inputNames.size > 0) {
    lines.push('inputs:');
    for (const name of inputNames) {
      lines.push(`  - name: ${JSON.stringify(name)}`);
      lines.push('    type: string');
      lines.push('    required: true');
    }
  }
  lines.push('steps:');
  trace.steps.slice(0, 20).forEach((s, idx) => {
    const stepId = `step_${idx + 1}`;
    const args = s.arguments && typeof s.arguments === 'object' ? s.arguments : {};
    lines.push(`  - id: ${stepId}`);
    lines.push('    service: browser');
    lines.push(`    tool: ${JSON.stringify(String(s.tool || ''))}`);
    lines.push(`    args: ${JSON.stringify(args)}`);
    if (idx > 0) {
      lines.push(`    dependsOn: [step_${idx}]`);
    }
    lines.push('    onError: fail');
    lines.push('    retries: 0');
    lines.push('    timeoutMs: 30000');
  });
  return lines.join('\n');
}

$('btn-export-recipe')?.addEventListener('click', () => {
  const trace = resolveExportableTrace();
  const exportPre = $('trace-export-pre');
  if (!trace || !exportPre) return;
  const payload = {
    id: trace.traceId,
    task: trace.task,
    startUrl: trace.startUrl,
    steps: trace.steps.map((s) => ({
      tool: s.tool,
      args: s.arguments && typeof s.arguments === 'object' ? s.arguments : {},
      ...(s.match ? { match: s.match } : {}),
      ...(s.cssFallback ? { cssFallback: s.cssFallback } : {}),
      ...(s.urlPattern ? { urlPattern: s.urlPattern } : {}),
      ...(s.waitMs ? { waitMs: s.waitMs } : {}),
    })),
  };
  exportPre.textContent = JSON.stringify(payload, null, 2);
  exportPre.classList.remove('hidden');
  setStatusBadge('Recipe JSON ready', 'ok');
});

$('btn-export-yaml')?.addEventListener('click', () => {
  const trace = resolveExportableTrace();
  const exportPre = $('trace-export-pre');
  if (!trace || !exportPre) return;
  exportPre.textContent = formatTraceAsAutomationYaml(trace);
  exportPre.classList.remove('hidden');
  setStatusBadge('Automation YAML ready', 'ok');
});

$('btn-toggle-readonly')?.addEventListener('click', () => {
  setStatusBadge('Use loopback dashboard to toggle Read-Only Mode', 'warn');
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

app.onclose = () => {
  autoRefreshHandle?.stop();
  autoRefreshHandle = null;
  setStatusBadge('Disconnected', 'err');
  disablePanelActions();
};

async function main() {
  try {
    await app.connect();
    const ctx = /** @type {any} */ (app.getHostContext());
    applySafeTheme(ctx?.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = app.getHostCapabilities();
    if (caps?.updateModelContext && currentResultData) {
      $('btn-attach-ctx')?.classList.remove('hidden');
    }
    if (!caps?.serverTools) {
      $('btn-refresh')?.classList.add('hidden');
    } else {
      autoRefreshHandle?.stop();
      autoRefreshHandle = startAutoRefresh(() => refreshServerState(), 15_000);
    }

    setStatusBadge('Connected', 'ok');
    await refreshServerState();
  } catch {
    setStatusBadge('Offline', 'err');
    disablePanelActions();
  }
}

void main();
