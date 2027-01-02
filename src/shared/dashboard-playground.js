// @ts-check
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from './dashboard-shell.js';

/**
 * Renders the reusable body markup and client script for the MCP Tool Playground
 * (embedded by the Developer Hub `/hub?tab=playground` and standalone wrapper).
 *
 * @param {Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>} tools
 * @returns {{ bodyHtml: string, scriptHtml: string }}
 */
export function renderPlaygroundParts(tools) {
  const safeTools = Array.isArray(tools) ? tools : [];
  const toolsJson = JSON.stringify(safeTools).replace(/</g, '\\u003c');
  const serviceOptions = Array.from(new Set(safeTools.map((t) => t.service))).sort();

  const bodyHtml = `
    <div class="playground-layout">
      <section class="panel playground-sidebar">
        <div class="section-head">
          <h2 id="pg-tools-heading">Tools (${safeTools.length})</h2>
          <button type="button" id="pg-refresh-tools" class="btn btn-sm" data-tooltip="Reload available tools from the gateway">Refresh</button>
        </div>
        <div class="playground-filters">
          <select id="pg-service-filter" aria-label="Filter by service">
            <option value="all">All Services</option>
            ${serviceOptions.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
          </select>
          <input type="search" id="pg-search" placeholder="Filter tools..." aria-label="Filter tools" />
        </div>
        <div id="pg-tool-list" class="playground-tool-list" role="listbox" aria-label="Available MCP tools"></div>
        <p id="pg-empty" class="muted hidden" role="status" aria-live="polite">No matching tools.</p>
      </section>

      <section class="panel playground-main">
        <div class="section-head">
          <h2 id="pg-selected-title">Select a tool</h2>
          <span id="pg-selected-service" class="pill hidden"></span>
        </div>
        <p id="pg-selected-desc" class="muted">Choose an enabled tool from the left to generate its input form and execute it through the gateway.</p>
        <form id="pg-form" class="playground-form" novalidate>
          <div id="pg-fields"></div>
          <details class="playground-raw-toggle">
            <summary>Raw JSON Arguments</summary>
            <textarea id="pg-raw-json" rows="5" class="mono" spellcheck="false" aria-label="Raw JSON arguments" data-lmcp-editor="json">{}</textarea>
            <div class="row mt-6">
              <span id="pg-raw-warning" class="muted playground-hint hidden" role="status" aria-live="polite">Manual JSON edits active — form changes will not overwrite them.</span>
              <button type="button" id="pg-raw-reset" class="btn btn-sm hidden">Sync from Form</button>
            </div>
          </details>
          <div class="row-actions">
            <button type="submit" id="pg-run-btn" class="btn primary" disabled>Execute Tool</button>
            <span id="pg-status" class="muted" aria-live="polite"></span>
          </div>
        </form>
        <div class="playground-result-wrap">
          <h3>Result</h3>
          <div id="pg-image-preview" class="playground-image-preview hidden"></div>
          <pre id="pg-result" class="snippet playground-result" tabindex="0" role="region" aria-label="Tool execution result">No execution yet.</pre>
        </div>
      </section>
    </div>
  `;

  const scriptHtml = `<script>
(() => {
  let tools = ${toolsJson};
  const serviceEl = document.getElementById('pg-service-filter');
  const searchEl = document.getElementById('pg-search');
  const toolsHeadingEl = document.getElementById('pg-tools-heading');
  const refreshToolsBtn = document.getElementById('pg-refresh-tools');
  const listEl = document.getElementById('pg-tool-list');
  const emptyEl = document.getElementById('pg-empty');
  const titleEl = document.getElementById('pg-selected-title');
  const svcBadgeEl = document.getElementById('pg-selected-service');
  const descEl = document.getElementById('pg-selected-desc');
  const fieldsEl = document.getElementById('pg-fields');
  const rawEl = document.getElementById('pg-raw-json');
  const rawWarnEl = document.getElementById('pg-raw-warning');
  const rawResetBtn = document.getElementById('pg-raw-reset');
  const runBtn = document.getElementById('pg-run-btn');
  const statusEl = document.getElementById('pg-status');
  const resultEl = document.getElementById('pg-result');
  const imgPreviewEl = document.getElementById('pg-image-preview');
  const formEl = document.getElementById('pg-form');
  const MAX_RESULT_CHARS = 256 * 1024;
  const INVOKE_TIMEOUT_MS = 60000;
  let selected = null;
  let rawDirty = false;
  let isSyncingRaw = false;
  let invokeSeq = 0;
  /** @type {AbortController | null} */
  let activeInvokeCtrl = null;

  function setRawDirty(dirty) {
    rawDirty = Boolean(dirty);
    if (rawWarnEl) rawWarnEl.classList.toggle('hidden', !rawDirty);
    if (rawResetBtn) rawResetBtn.classList.toggle('hidden', !rawDirty);
  }

  function renderList() {
    const svc = serviceEl.value;
    const q = searchEl.value.trim().toLowerCase();
    const filtered = tools.filter((t) =>
      (svc === 'all' || t.service === svc) &&
      (!q || t.name.toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q))
    );
    listEl.replaceChildren();
    if (filtered.length === 0) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');
    const hasSelectedInFiltered = filtered.some((t) => selected && selected.service === t.service && selected.name === t.name);
    filtered.forEach((tool, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = Boolean(selected && selected.service === tool.service && selected.name === tool.name);
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      btn.tabIndex = isSelected || (!hasSelectedInFiltered && idx === 0) ? 0 : -1;
      btn.className = 'playground-tool-item' + (isSelected ? ' active' : '');
      const nameSpan = document.createElement('span');
      nameSpan.className = 'mono';
      nameSpan.textContent = String(tool.name ?? '');
      const svcSpan = document.createElement('span');
      svcSpan.className = 'pill';
      svcSpan.textContent = String(tool.service ?? '');
      btn.replaceChildren(nameSpan, svcSpan);
      btn.addEventListener('click', () => selectTool(tool));
      listEl.appendChild(btn);
    });
  }

  listEl.addEventListener('keydown', (ev) => {
    const items = Array.from(listEl.querySelectorAll('[role="option"]'));
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement);
    let nextIdx = -1;
    if (ev.key === 'ArrowDown') {
      nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
    } else if (ev.key === 'ArrowUp') {
      nextIdx = currentIdx < 0 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length;
    } else if (ev.key === 'Home') {
      nextIdx = 0;
    } else if (ev.key === 'End') {
      nextIdx = items.length - 1;
    }
    if (nextIdx === -1) return;
    ev.preventDefault();
    items.forEach((el, i) => {
      el.tabIndex = i === nextIdx ? 0 : -1;
    });
    items[nextIdx].focus();
  });

  function selectTool(tool) {
    if (activeInvokeCtrl) {
      activeInvokeCtrl.abort();
      activeInvokeCtrl = null;
    }
    invokeSeq += 1;
    selected = tool;
    titleEl.textContent = tool.name;
    svcBadgeEl.textContent = tool.service;
    svcBadgeEl.classList.remove('hidden');
    descEl.textContent = tool.description || '';
    runBtn.disabled = false;
    statusEl.textContent = '';
    imgPreviewEl.classList.add('hidden');
    imgPreviewEl.replaceChildren();
    buildForm(tool.inputSchema || {});
    syncRawFromForm(true);
    renderList();
  }

  function buildForm(schema) {
    fieldsEl.replaceChildren();
    const props = schema.properties || {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const keys = Object.keys(props);
    if (keys.length === 0) {
      const noFieldsP = document.createElement('p');
      noFieldsP.className = 'muted';
      noFieldsP.textContent = 'No input parameters required.';
      fieldsEl.replaceChildren(noFieldsP);
      return;
    }
    for (const key of keys) {
      const prop = props[key] || {};
      const isReq = required.has(key);
      const hintId = prop.description ? 'pgf-hint-' + key : '';
      const row = document.createElement('div');
      row.className = 'playground-field';

      let input;
      if (prop.type === 'boolean') {
        const toggleRow = document.createElement('label');
        toggleRow.className = 'toggle-row playground-toggle';
        toggleRow.setAttribute('for', 'pgf-' + key);
        const titleSpan = document.createElement('span');
        titleSpan.className = 'toggle-title';
        titleSpan.textContent = key + (isReq ? ' *' : '');
        const switchSpan = document.createElement('span');
        switchSpan.className = 'switch';
        input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('role', 'switch');
        const sliderSpan = document.createElement('span');
        sliderSpan.className = 'slider';
        switchSpan.appendChild(input);
        switchSpan.appendChild(sliderSpan);
        toggleRow.appendChild(titleSpan);
        toggleRow.appendChild(switchSpan);
        input.id = 'pgf-' + key;
        input.dataset.key = key;
        input.dataset.ptype = 'boolean';
        if (hintId) input.setAttribute('aria-describedby', hintId);
        if (prop.description) input.title = prop.description;
        input.addEventListener('input', () => syncRawFromForm(false));
        input.addEventListener('change', () => syncRawFromForm(false));
        row.appendChild(toggleRow);
      } else {
        const label = document.createElement('label');
        label.textContent = key + (isReq ? ' *' : '');
        label.setAttribute('for', 'pgf-' + key);
        row.appendChild(label);

        if (Array.isArray(prop.enum)) {
          input = document.createElement('select');
          const emptyOpt = document.createElement('option');
          emptyOpt.value = '';
          emptyOpt.textContent = isReq ? '-- select --' : '-- optional --';
          input.appendChild(emptyOpt);
          for (const v of prop.enum) {
            const opt = document.createElement('option');
            opt.value = String(v);
            opt.textContent = String(v);
            input.appendChild(opt);
          }
        } else if (prop.type === 'integer' || prop.type === 'number') {
          input = document.createElement('input');
          input.type = 'number';
          if (prop.type === 'number') input.step = 'any';
        } else if (prop.type === 'object' || prop.type === 'array') {
          input = document.createElement('textarea');
          input.rows = 2;
          input.className = 'mono';
          input.placeholder = prop.type === 'array' ? '[]' : '{}';
        } else {
          input = document.createElement('input');
          input.type = 'text';
        }
        input.id = 'pgf-' + key;
        input.dataset.key = key;
        input.dataset.ptype = String(prop.type || 'string');
        if (isReq) {
          input.required = true;
          input.setAttribute('aria-required', 'true');
        }
        if (hintId) input.setAttribute('aria-describedby', hintId);
        if (prop.description) input.title = prop.description;
        input.addEventListener('input', () => syncRawFromForm(false));
        input.addEventListener('change', () => syncRawFromForm(false));
        row.appendChild(input);
      }
      if (prop.description) {
        const hint = document.createElement('div');
        hint.id = hintId;
        hint.className = 'muted playground-hint';
        hint.textContent = prop.description;
        row.appendChild(hint);
      }
      fieldsEl.appendChild(row);
    }
  }

  function collectFormArgs() {
    const out = {};
    const inputs = fieldsEl.querySelectorAll('[data-key]');
    for (const el of inputs) {
      const k = el.dataset.key;
      const t = el.dataset.ptype;
      if (el.type === 'checkbox') {
        out[k] = Boolean(el.checked);
      } else if (el.value !== '') {
        if (t === 'integer' || t === 'number') {
          out[k] = Number(el.value);
        } else if (t === 'object' || t === 'array') {
          try { out[k] = JSON.parse(el.value); } catch { out[k] = el.value; }
        } else {
          out[k] = el.value;
        }
      }
    }
    return out;
  }

  function validateFormArgs() {
    const inputs = fieldsEl.querySelectorAll('[data-key]');
    for (const el of inputs) {
      const k = el.dataset.key;
      const t = el.dataset.ptype;
      if (el.type === 'checkbox') continue;
      if (el.value === '') {
        if (el.required || el.getAttribute('aria-required') === 'true') {
          el.focus();
          return '"' + k + '" is required.';
        }
        continue;
      }
      if (t === 'integer' || t === 'number') {
        const num = Number(el.value);
        if (!Number.isFinite(num) || (t === 'integer' && !Number.isInteger(num))) {
          el.focus();
          return 'Invalid ' + t + ' value for "' + k + '".';
        }
      } else if (t === 'object' || t === 'array') {
        let parsed;
        try {
          parsed = JSON.parse(el.value);
        } catch {
          el.focus();
          return 'Invalid JSON for "' + k + '".';
        }
        if (t === 'array' && !Array.isArray(parsed)) {
          el.focus();
          return '"' + k + '" must be a JSON array.';
        }
        if (t === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
          el.focus();
          return '"' + k + '" must be a JSON object.';
        }
      }
    }
    return null;
  }

  function syncRawFromForm(force) {
    if (rawDirty && !force) return;
    isSyncingRaw = true;
    try {
      rawEl.value = JSON.stringify(collectFormArgs(), null, 2);
      if (window.LmcpEditor && typeof window.LmcpEditor.syncFromTextarea === 'function') {
        window.LmcpEditor.syncFromTextarea(rawEl);
      }
      if (force) setRawDirty(false);
    } finally {
      isSyncingRaw = false;
    }
  }

  rawEl.addEventListener('input', () => {
    if (!isSyncingRaw) setRawDirty(true);
  });
  rawEl.addEventListener('change', () => {
    if (!isSyncingRaw) setRawDirty(true);
  });
  if (rawResetBtn) {
    rawResetBtn.addEventListener('click', () => {
      syncRawFromForm(true);
      statusEl.textContent = 'Synced raw JSON from form.';
    });
  }

  formEl.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!selected) return;
    if (!rawDirty) {
      const formErr = validateFormArgs();
      if (formErr) {
        statusEl.textContent = formErr;
        return;
      }
    }
    let args = {};
    try {
      args = rawEl.value.trim() ? JSON.parse(rawEl.value) : {};
    } catch {
      statusEl.textContent = 'Invalid JSON arguments.';
      return;
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      statusEl.textContent = 'Arguments must be a JSON object.';
      return;
    }

    if (activeInvokeCtrl) {
      activeInvokeCtrl.abort();
    }
    const ctrl = new AbortController();
    activeInvokeCtrl = ctrl;
    const mySeq = ++invokeSeq;
    const timeoutId = setTimeout(() => {
      ctrl.abort(typeof DOMException === 'function' ? new DOMException('Tool invocation timed out', 'TimeoutError') : undefined);
    }, INVOKE_TIMEOUT_MS);

    runBtn.disabled = true;
    statusEl.textContent = 'Running...';
    imgPreviewEl.classList.add('hidden');
    imgPreviewEl.replaceChildren();
    const t0 = performance.now();
    try {
      const res = await fetch('/api/playground/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ service: selected.service, tool: selected.name, arguments: args }),
        signal: ctrl.signal,
      });
      const rawText = await res.text();
      if (mySeq !== invokeSeq) return;
      /** @type {any} */
      let data;
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        data = { raw: rawText };
      }
      const dt = Math.round(performance.now() - t0);
      statusEl.textContent = res.ok ? 'Done (' + dt + ' ms)' : 'HTTP ' + res.status;
      const formatted = JSON.stringify(data, null, 2);
      if (formatted.length > MAX_RESULT_CHARS) {
        resultEl.textContent =
          formatted.slice(0, MAX_RESULT_CHARS) +
          '\\n\\n… [output truncated at 256 KB; full length ' +
          formatted.length.toLocaleString() +
          ' chars]';
      } else {
        resultEl.textContent = formatted;
      }
      const blocks = data?.result?.content;
      if (Array.isArray(blocks)) {
        let imgIdx = 0;
        for (const b of blocks) {
          if (b && b.type === 'image' && b.data) {
            const mime = String(b.mimeType || 'image/png').toLowerCase();
            if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) continue;
            imgIdx += 1;
            const img = document.createElement('img');
            img.src = 'data:' + mime + ';base64,' + b.data;
            img.alt = 'Tool output image ' + imgIdx;
            imgPreviewEl.appendChild(img);
            imgPreviewEl.classList.remove('hidden');
          }
        }
      }
    } catch (err) {
      if (mySeq !== invokeSeq) return;
      const isTimeout =
        (err && err.name === 'TimeoutError') ||
        (ctrl.signal.aborted && ctrl.signal.reason && ctrl.signal.reason.name === 'TimeoutError');
      statusEl.textContent = isTimeout ? 'Timed out' : 'Request failed';
      resultEl.textContent = isTimeout ? 'Tool invocation timed out after ' + Math.round(INVOKE_TIMEOUT_MS / 1000) + 's.' : String(err);
    } finally {
      clearTimeout(timeoutId);
      if (mySeq === invokeSeq) {
        activeInvokeCtrl = null;
        runBtn.disabled = false;
      }
    }
  });

  function rebuildServiceOptions() {
    if (!serviceEl) return;
    const prev = serviceEl.value || 'all';
    const svcs = Array.from(new Set(tools.map((t) => t.service))).sort();
    serviceEl.replaceChildren();
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = 'All Services';
    serviceEl.appendChild(allOpt);
    for (const s of svcs) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      serviceEl.appendChild(opt);
    }
    serviceEl.value = svcs.includes(prev) ? prev : 'all';
  }

  let refreshSeq = 0;
  async function refreshPlaygroundTools(showToastOnDone) {
    const myRefresh = ++refreshSeq;
    if (refreshToolsBtn instanceof HTMLButtonElement) refreshToolsBtn.disabled = true;
    try {
      const fetchOpts = { headers: { accept: 'application/json' }, cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchOpts.signal = AbortSignal.timeout(8000);
      }
      const res = await fetch('/api/playground/tools', fetchOpts);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (myRefresh !== refreshSeq || !data || !Array.isArray(data.tools)) return;
      tools = data.tools;
      if (toolsHeadingEl) toolsHeadingEl.textContent = 'Tools (' + tools.length + ')';
      rebuildServiceOptions();
      const prevKey = selected ? selected.service + ':' + selected.name : '';
      const stillExists = prevKey
        ? tools.find((t) => t.service + ':' + t.name === prevKey)
        : null;
      if (stillExists) {
        selected = stillExists;
        renderList();
      } else {
        renderList();
        if (tools.length > 0) selectTool(tools[0]);
      }
      if (showToastOnDone && typeof window.showToast === 'function') {
        window.showToast('Tools refreshed (' + tools.length + ')');
      }
    } catch (err) {
      if (showToastOnDone && typeof window.showToast === 'function') {
        window.showToast('Failed to refresh tools: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      }
    } finally {
      if (myRefresh === refreshSeq && refreshToolsBtn instanceof HTMLButtonElement) {
        refreshToolsBtn.disabled = false;
      }
    }
  }
  window.lmcpRefreshPlaygroundTools = () => refreshPlaygroundTools(false);
  if (refreshToolsBtn) {
    refreshToolsBtn.addEventListener('click', () => {
      refreshPlaygroundTools(true);
    });
  }

  serviceEl.addEventListener('change', renderList);
  searchEl.addEventListener('input', renderList);
  renderList();
  if (tools.length > 0) selectTool(tools[0]);
})();
</script>`;

  return { bodyHtml, scriptHtml };
}

/**
 * Renders the standalone Interactive MCP Tool Playground page (backward-compatible wrapper).
 *
 * @param {{
 *   services: import('./service-plugin.js').ServiceHealthStatus[],
 *   tools: Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>,
 *   proxy?: { paused?: boolean },
 *   advancedMode?: boolean,
 *   settings?: { dashboardAdvancedMode?: boolean },
 * }} state
 * @returns {string}
 */
export function renderPlaygroundView(state) {
  const { bodyHtml, scriptHtml } = renderPlaygroundParts(state.tools || []);
  return renderDashboardShell({
    title: 'Tool Playground',
    activeId: 'hub',
    navItems: buildServiceNavItems(state.services, Boolean(state.proxy?.paused)),
    bodyHtml,
    scriptHtml,
    paused: state.proxy?.paused,
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
  });
}
