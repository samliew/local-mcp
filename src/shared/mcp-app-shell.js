// @ts-check
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

/**
 * Queries an element by ID.
 *
 * @param {string} id
 * @returns {HTMLElement | null}
 */
export function $(id) {
  return document.getElementById(id);
}

/**
 * Formats a byte count into a human-readable B / KB / MB / GB string.
 *
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
export function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

/**
 * Removes all child nodes from an element.
 *
 * @param {HTMLElement | null} node
 */
export function clearEl(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * Creates a DOM element safely using `textContent` for strings (never `innerHTML`).
 *
 * @param {string} tag
 * @param {Record<string, string | boolean | ((ev: Event) => void)>} [attrs]
 * @param {Array<Node | string | null | undefined>} [children]
 * @returns {HTMLElement}
 */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null || val === false) continue;
    if (key.toLowerCase().startsWith('on')) {
      if (typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      }
      continue;
    }
    if (key === 'className' && typeof val === 'string') {
      node.className = val;
    } else if (key === 'disabled' && typeof val === 'boolean') {
      /** @type {HTMLButtonElement} */ (node).disabled = val;
    } else if (val === true) {
      node.setAttribute(key, '');
    } else if (typeof val === 'string') {
      node.setAttribute(key, val);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    if (typeof child === 'string') {
      node.appendChild(document.createTextNode(child));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

/**
 * Updates a badge element's text and semantic tone.
 *
 * @param {HTMLElement | null} node
 * @param {string} label
 * @param {'ok' | 'warn' | 'err' | ''} [tone]
 */
export function setBadge(node, label, tone = '') {
  if (!node) return;
  node.textContent = label;
  node.className = tone ? `badge ${tone}` : 'badge';
}

/**
 * Appends a KPI key-value card into a `.kv-grid` container.
 *
 * @param {HTMLElement} parent
 * @param {string} label
 * @param {string} value
 */
export function appendKv(parent, label, value) {
  parent.appendChild(
    el('div', { className: 'kv' }, [
      el('div', { className: 'kv-label' }, [label]),
      el('div', { className: 'kv-val' }, [value]),
    ])
  );
}

/** @type {ReturnType<typeof setTimeout> | null} */
let toastTimer = null;

/**
 * Displays a brief status toast message if `#toast` exists in the document.
 *
 * @param {string} message
 */
export function showToast(message) {
  const node = $('toast');
  if (!node) return;
  node.textContent = message;
  node.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('show');
  }, 2600);
}

/**
 * Extracts a structured object from an MCP `CallToolResult`.
 *
 * @param {unknown} result
 * @returns {Record<string, unknown> | null}
 */
export function extractStructured(result) {
  if (!result || typeof result !== 'object') return null;
  const r = /** @type {{ structuredContent?: unknown, content?: Array<{ type?: string, text?: string }> }} */ (result);
  if (r.structuredContent && typeof r.structuredContent === 'object' && !Array.isArray(r.structuredContent)) {
    return /** @type {Record<string, unknown>} */ (r.structuredContent);
  }
  const textBlock = Array.isArray(r.content)
    ? r.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
    : null;
  if (textBlock && typeof textBlock.text === 'string') {
    try {
      const parsed = JSON.parse(textBlock.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return /** @type {Record<string, unknown>} */ (parsed);
      }
    } catch {
      return { text: textBlock.text };
    }
  }
  return null;
}

/**
 * Extracts a human-readable error message from an MCP `CallToolResult` when `isError` is true.
 *
 * @param {unknown} result
 * @returns {string}
 */
export function extractToolError(result) {
  if (result && typeof result === 'object') {
    const r = /** @type {{ structuredContent?: unknown, content?: Array<{ type?: string, text?: string }> }} */ (
      result
    );
    if (r.structuredContent && typeof r.structuredContent === 'object' && !Array.isArray(r.structuredContent)) {
      const sc = /** @type {Record<string, unknown>} */ (r.structuredContent);
      for (const key of ['error', 'message', 'reason']) {
        if (typeof sc[key] === 'string' && sc[key].trim()) return sc[key].trim();
      }
    }
    const textBlock = Array.isArray(r.content)
      ? r.content.find((c) => c && c.type === 'text' && typeof c.text === 'string' && c.text.trim())
      : null;
    if (textBlock && typeof textBlock.text === 'string') {
      const raw = textBlock.text.trim();
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = /** @type {Record<string, unknown>} */ (parsed);
          for (const key of ['error', 'message', 'reason']) {
            if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
          }
        }
      } catch {
        return raw;
      }
      return raw;
    }
  }
  return 'Tool call failed';
}

/**
 * Determines whether mutating controls are permitted for the current panel state.
 *
 * @param {{ isLocalhost?: boolean, readOnlyMode?: boolean, globalReadOnly?: boolean, readOnly?: boolean, toolProfile?: string } | null | undefined} state
 * @returns {boolean}
 */
export function canMutate(state) {
  if (!state) return false;
  if (!state.isLocalhost) return false;
  if (state.readOnlyMode || state.globalReadOnly || state.readOnly) return false;
  if (state.toolProfile === 'readonly') return false;
  return true;
}

/**
 * Renders a read-only / remote-access notice into the given container when mutations are blocked.
 *
 * @param {HTMLElement | null} container
 * @param {{ isLocalhost?: boolean, readOnlyMode?: boolean, globalReadOnly?: boolean, readOnly?: boolean, toolProfile?: string, dashboardUrl?: string } | null | undefined} state
 */
export function renderReadOnlyNotice(container, state) {
  if (!container) return;
  if (!state || canMutate(state)) {
    container.classList.add('hidden');
    clearEl(container);
    return;
  }
  container.classList.remove('hidden');
  container.className = 'notice warn';
  const dash = state.dashboardUrl || 'http://127.0.0.1:8933';
  if (!state.isLocalhost) {
    container.textContent = `Connected via tunnel or non-loopback address — same-machine controls are disabled. Open the local dashboard (${dash}) directly on this computer to make changes.`;
  } else if (state.toolProfile === 'readonly') {
    container.textContent = `Read-only access key active — mutating controls are disabled. Use the local dashboard (${dash}) to make changes.`;
  } else {
    container.textContent = 'Read-Only Mode is ON — mutating controls are disabled.';
  }
}

/**
 * Wires click and keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`) on a tablist.
 *
 * @param {string[]} tabIds
 * @param {(tabId: string) => void} [onSelect]
 * @returns {{ selectTab: (tabId: string) => void }}
 */
export function initTabs(tabIds, onSelect) {
  /**
   * @param {string} tabId
   */
  function selectTab(tabId) {
    const resolved = tabIds.includes(tabId) ? tabId : tabIds[0];
    for (const id of tabIds) {
      const btn = $(`tab-btn-${id}`);
      const panel = $(`panel-${id}`);
      const active = id === resolved;
      if (btn) {
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        btn.setAttribute('tabindex', active ? '0' : '-1');
      }
      if (panel) panel.classList.toggle('hidden', !active);
    }
    if (onSelect) onSelect(resolved);
  }

  for (const id of tabIds) {
    $(`tab-btn-${id}`)?.addEventListener('click', () => selectTab(id));
  }

  document.querySelector('nav.tabs[role="tablist"]')?.addEventListener('keydown', (ev) => {
    const e = /** @type {KeyboardEvent} */ (ev);
    const current = tabIds.findIndex((t) => document.activeElement?.id === `tab-btn-${t}`);
    if (current === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (current + 1) % tabIds.length;
    else if (e.key === 'ArrowLeft') nextIdx = (current - 1 + tabIds.length) % tabIds.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabIds.length - 1;
    if (nextIdx !== -1) {
      e.preventDefault();
      const nextTab = tabIds[nextIdx];
      selectTab(nextTab);
      $(`tab-btn-${nextTab}`)?.focus();
    }
  });

  return { selectTab };
}

/**
 * Disables interactive action controls inside the panel while leaving navigation tabs usable.
 *
 * @param {string[]} [keepEnabledIds]
 */
export function disablePanelActions(keepEnabledIds = []) {
  const keep = new Set(keepEnabledIds);
  for (const node of Array.from(document.querySelectorAll('button, input, select, textarea'))) {
    const ctrl = /** @type {HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement} */ (node);
    if (ctrl.getAttribute('role') === 'tab' || keep.has(ctrl.id)) continue;
    ctrl.disabled = true;
  }
}

/**
 * Connects an `@modelcontextprotocol/ext-apps` App instance, binds host theme & CSS variables,
 * and returns a typed `callTool` helper.
 *
 * @param {{
 *   name: string,
 *   version?: string,
 *   onToolResult?: (data: Record<string, unknown> | null, raw: unknown) => void,
 *   onHostContext?: (ctx: Record<string, unknown>) => void,
 *   onClose?: () => void,
 *   onError?: (err: Error) => void,
 * }} opts
 * @returns {Promise<{ app: App, callTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> | null> }>}
 */
export async function connectApp(opts) {
  const app = new App({ name: opts.name, version: opts.version ?? '3.3.0' }, {});

  /** @param {Record<string, unknown> | undefined} ctx */
  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      applyDocumentTheme(ctx.theme);
    }
    const styles = /** @type {{ variables?: Parameters<typeof applyHostStyleVariables>[0] } | undefined} */ (
      ctx.styles
    );
    if (styles?.variables) {
      applyHostStyleVariables(styles.variables);
    }
    if (opts.onHostContext) opts.onHostContext(ctx);
  }

  app.onhostcontextchanged = (ctx) => applyHostContext(/** @type {Record<string, unknown>} */ (ctx));
  app.ontoolresult = (result) => {
    if (opts.onToolResult) opts.onToolResult(extractStructured(result), result);
  };
  app.onclose = () => {
    if (opts.onClose) opts.onClose();
  };
  app.onerror = (err) => {
    if (opts.onError) opts.onError(err instanceof Error ? err : new Error(String(err)));
  };

  await app.connect();
  applyHostContext(/** @type {Record<string, unknown> | undefined} */ (app.getHostContext?.()));

  /**
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   */
  async function callTool(name, args = {}) {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      throw new Error(extractToolError(res));
    }
    return extractStructured(res);
  }

  return { app, callTool };
}

/**
 * Starts a visibility-aware, overlap-guarded periodic refresh loop for MCP App panels.
 * Pauses automatically while `document.hidden` is true, skips ticks while an earlier
 * refresh promise is still in flight, and cleans up on `beforeunload` or `stop()`.
 *
 * @param {() => Promise<unknown> | unknown} fn
 * @param {number} [intervalMs=15000]
 * @returns {{ stop: () => void, trigger: () => Promise<void> }}
 */
export function startAutoRefresh(fn, intervalMs = 15_000) {
  const safeInterval = Math.max(2_000, Math.min(300_000, Number(intervalMs) || 15_000));
  let stopped = false;
  let inFlight = false;

  async function trigger() {
    if (stopped || inFlight) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    inFlight = true;
    try {
      await fn();
    } catch {
      // Errors are surfaced by the caller's own refresh handler.
    } finally {
      inFlight = false;
    }
  }

  const timer = setInterval(() => {
    void trigger();
  }, safeInterval);

  const onVisibility = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      void trigger();
    }
  };

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', stop);
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', stop);
  }

  return { stop, trigger };
}
