// @ts-nocheck
/* Extracted from src/shared/dashboard-shell.js and bundled by scripts/build-assets.mjs */

(function () {
  const btn = document.getElementById('brand-switcher-btn');
  const menu = document.getElementById('brand-switcher-menu');
  if (btn && menu) {
    const getMenuItems = () => Array.from(menu.querySelectorAll('[role="menuitem"]'));
    const closeMenu = (restoreFocus) => {
      menu.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      if (restoreFocus) btn.focus({ preventScroll: true });
    };
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menu.classList.toggle('open');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        const first = getMenuItems()[0];
        if (first instanceof HTMLElement) first.focus({ preventScroll: true });
      }
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        menu.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
        const items = getMenuItems();
        const target = e.key === 'ArrowUp' ? items[items.length - 1] : items[0];
        if (target instanceof HTMLElement) target.focus();
      }
    });
    menu.addEventListener('keydown', (e) => {
      const items = getMenuItems();
      const idx = items.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu(true);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = items[(idx + 1) % items.length];
        if (next instanceof HTMLElement) next.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        if (items[0] instanceof HTMLElement) items[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        if (items[items.length - 1] instanceof HTMLElement) items[items.length - 1].focus();
      } else if (e.key === 'Tab') {
        closeMenu(false);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prev = items[(idx - 1 + items.length) % items.length];
        if (prev instanceof HTMLElement) prev.focus();
      }
    });
    document.addEventListener('click', () => closeMenu(false));
  }

  window.lmcpMaskConnectorUrl = function (u) {
    if (!u) return '';
    return String(u).replace(/(\/(?:mcp|sse|messages|t|openapi\.json)\/)([A-Za-z0-9_-]+)/gi, '$1••••••••••••••••');
  };

  window.escapeHtml = function (str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };
  window.showToast = function (msg, opts) {
    const el = document.getElementById('toast');
    if (!el) return;
    const type = opts && opts.type ? opts.type : 'info';
    const durationMs = opts && typeof opts.durationMs === 'number' ? opts.durationMs : type === 'error' ? 10000 : 3200;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
    el.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'toast-inner';
    const span = document.createElement('span');
    span.textContent = String(msg ?? '');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    closeBtn.textContent = '×';
    const hideToast = () => {
      clearTimeout(window.__toastTimer);
      el.classList.remove('show');
      if (typeof el.hidePopover === 'function') {
        try {
          el.hidePopover();
        } catch {
          // Ignore if not currently in the top layer
        }
      }
    };
    closeBtn.addEventListener('click', hideToast);
    wrap.appendChild(span);
    wrap.appendChild(closeBtn);
    el.appendChild(wrap);
    el.className =
      'toast show' + (type === 'error' ? ' error' : type === 'success' ? ' success' : type === 'warn' ? ' warn' : '');
    if (typeof el.showPopover === 'function') {
      try {
        if (el.matches(':popover-open')) el.hidePopover();
      } catch {
        // Ignore
      }
      try {
        el.showPopover();
      } catch {
        // Fallback to CSS fixed positioning if Popover API rejects
      }
    }
    clearTimeout(window.__toastTimer);
    if (durationMs > 0) {
      window.__toastTimer = setTimeout(hideToast, durationMs);
    }
  };

  window.lmcpPostJson = async function (url, body, timeoutMsOrOpts) {
    const timeoutMs =
      typeof timeoutMsOrOpts === 'number' && timeoutMsOrOpts > 0
        ? timeoutMsOrOpts
        : timeoutMsOrOpts && typeof timeoutMsOrOpts.timeoutMs === 'number' && timeoutMsOrOpts.timeoutMs > 0
          ? timeoutMsOrOpts.timeoutMs
          : 30000;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl
      ? setTimeout(() => {
          ctrl.abort(
            typeof DOMException === 'function'
              ? new DOMException('Request timed out after ' + Math.round(timeoutMs / 1000) + 's', 'TimeoutError')
              : undefined
          );
        }, timeoutMs)
      : null;
    try {
      const reqMethod =
        timeoutMsOrOpts && typeof timeoutMsOrOpts === 'object' && typeof timeoutMsOrOpts.method === 'string'
          ? timeoutMsOrOpts.method.toUpperCase()
          : 'POST';
      const extraHeaders =
        timeoutMsOrOpts &&
        typeof timeoutMsOrOpts === 'object' &&
        timeoutMsOrOpts.headers &&
        typeof timeoutMsOrOpts.headers === 'object'
          ? timeoutMsOrOpts.headers
          : {};
      const fetchOpts = {
        method: reqMethod,
        headers: Object.assign({ 'content-type': 'application/json' }, extraHeaders),
        body: JSON.stringify(body || {}),
      };
      if (ctrl) fetchOpts.signal = ctrl.signal;
      const res = await fetch(url, fetchOpts);
      const contentType = (res.headers && res.headers.get('content-type')) || '';
      const isJson = /\bjson\b/i.test(contentType);
      const text = await res.text();
      let data = {};
      if (isJson) {
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = {};
        }
      } else if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { raw: text };
        }
      }
      if (!res.ok) {
        const jsonErr = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : '';
        const snippet = !jsonErr && text ? text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
        const err = new Error(jsonErr || snippet || 'HTTP ' + res.status);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  window.lmcpGetJson = async function (url, timeoutMsOrOpts) {
    const timeoutMs =
      typeof timeoutMsOrOpts === 'number' && timeoutMsOrOpts > 0
        ? timeoutMsOrOpts
        : timeoutMsOrOpts && typeof timeoutMsOrOpts.timeoutMs === 'number' && timeoutMsOrOpts.timeoutMs > 0
          ? timeoutMsOrOpts.timeoutMs
          : 15000;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl
      ? setTimeout(() => {
          ctrl.abort(
            typeof DOMException === 'function'
              ? new DOMException('Request timed out after ' + Math.round(timeoutMs / 1000) + 's', 'TimeoutError')
              : undefined
          );
        }, timeoutMs)
      : null;
    try {
      const fetchOpts = {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      };
      if (timeoutMsOrOpts && typeof timeoutMsOrOpts === 'object' && timeoutMsOrOpts.headers) {
        fetchOpts.headers = timeoutMsOrOpts.headers;
      }
      if (ctrl) fetchOpts.signal = ctrl.signal;
      const res = await fetch(url, fetchOpts);
      const text = await res.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { raw: text };
        }
      }
      if (!res.ok) {
        const jsonErr = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : '';
        const snippet = !jsonErr && text ? text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
        const err = new Error(jsonErr || snippet || 'HTTP ' + res.status);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  window.lmcpWithButtonLock = async function (btn, asyncFn) {
    const hasDisabled = Boolean(btn && typeof btn === 'object' && 'disabled' in btn);
    const prevDisabled = hasDisabled ? Boolean(btn.disabled) : false;
    if (hasDisabled) btn.disabled = true;
    try {
      return await asyncFn();
    } finally {
      if (hasDisabled) btn.disabled = prevDisabled;
    }
  };

  window.lmcpToggleElevated = async function (btn, onAfterSuccess) {
    if (!(btn instanceof HTMLElement)) return;
    const sid = btn.getAttribute('data-service') || '';
    const enabled = btn.getAttribute('data-enabled') === 'true';
    const persistTask = btn.getAttribute('data-persist-task') === 'true';
    const labelPrefix = btn.getAttribute('data-label-prefix') || 'Elevated Access';
    const prevText = btn.textContent || '';
    const prevWarn = btn.classList.contains('warn');
    const prevDataEnabled = btn.getAttribute('data-enabled') || '';
    const prevAriaPressed = btn.getAttribute('aria-pressed');
    await window.lmcpWithButtonLock(btn, async () => {
      if (persistTask) {
        btn.textContent = 'Installing Task…';
      } else {
        btn.textContent = labelPrefix + ': ' + (enabled ? 'ON' : 'OFF');
        btn.classList.toggle('warn', enabled);
        btn.setAttribute('data-enabled', enabled ? 'false' : 'true');
        btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      }
      try {
        const payload = { enabled };
        if (enabled && persistTask) {
          payload.persistTask = true;
          if (sid === 'terminal') payload.includeTerminal = true;
        }
        const resp = await window.lmcpPostJson('/api/services/' + encodeURIComponent(sid) + '/elevated', payload);
        const resultObj = resp && resp.result && typeof resp.result === 'object' ? resp.result : resp;
        const actualEnabled =
          resultObj && typeof resultObj.allowElevated === 'boolean' ? resultObj.allowElevated : enabled;
        btn.textContent = labelPrefix + ': ' + (actualEnabled ? 'ON' : 'OFF');
        btn.classList.toggle('warn', actualEnabled);
        btn.setAttribute('data-enabled', actualEnabled ? 'false' : 'true');
        btn.setAttribute('aria-pressed', actualEnabled ? 'true' : 'false');
        if (typeof window.showToast === 'function') {
          const msg = persistTask
            ? 'Installed Scheduled Task and enabled Elevated Access for ' + sid
            : (actualEnabled ? 'Enabled' : 'Disabled') + ' Elevated Access for ' + sid;
          window.showToast(msg, { type: 'success' });
        }
        if (typeof onAfterSuccess === 'function') {
          await onAfterSuccess(resp);
        }
      } catch (err) {
        btn.textContent = prevText;
        btn.classList.toggle('warn', prevWarn);
        btn.setAttribute('data-enabled', prevDataEnabled);
        if (prevAriaPressed === null) btn.removeAttribute('aria-pressed');
        else btn.setAttribute('aria-pressed', prevAriaPressed);
        if (typeof window.showToast === 'function') {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      }
    });
  };

  window.lmcpCopyText = async function (text) {
    const str = String(text ?? '');
    if (!str) return false;
    const copyViaExecCommand = () => {
      const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const activeDialog = typeof document.querySelector === 'function' ? document.querySelector('dialog[open]') : null;
      const host = activeDialog || document.body;
      if (!host) return false;
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      host.appendChild(ta);
      let ok;
      try {
        if (typeof ta.focus === 'function') ta.focus({ preventScroll: true });
        if (typeof ta.select === 'function') ta.select();
        if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, str.length);
        ok = Boolean(document.execCommand && document.execCommand('copy'));
      } catch {
        ok = false;
      } finally {
        if (typeof ta.remove === 'function') ta.remove();
        else if (ta.parentNode) ta.parentNode.removeChild(ta);
        if (prevFocus && document.contains(prevFocus)) {
          try {
            prevFocus.focus({ preventScroll: true });
          } catch {
            // ignore focus restoration errors
          }
        }
      }
      return ok;
    };

    if (
      window.isSecureContext !== false &&
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(str);
        return true;
      } catch {
        // Fall through to execCommand fallback (e.g. NotAllowedError or restricted iframe/webview)
      }
    }
    return copyViaExecCommand();
  };

  window.lmcpBlurActiveInSection = function lmcpBlurActiveInSection(sectionId) {
    const sec = document.getElementById(sectionId);
    const ae = document.activeElement;
    if (sec && ae instanceof HTMLElement && sec.contains(ae)) {
      ae.blur();
    }
  };
  window.lmcpFmtBytes = function lmcpFmtBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return (n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  };
  window.lmcpCopyWithToast = async function (text, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const successMessage = options.successMessage || 'Copied to clipboard';
    const errorMessage = options.errorMessage || 'Failed to copy to clipboard';
    const copied = await window.lmcpCopyText(text);
    if (typeof window.showToast === 'function') {
      window.showToast(copied ? successMessage : errorMessage, { type: copied ? 'success' : 'error' });
    }
    return copied;
  };

  function lmcpPad2(n) {
    return String(n).padStart(2, '0');
  }

  function lmcpParseDate(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null;
      const ms = Math.abs(value) < 1e11 ? value * 1000 : value;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const raw = String(value).trim();
    if (!raw) return null;
    if (/^-?\d{9,}$/.test(raw)) {
      const num = Number(raw);
      if (Number.isFinite(num)) {
        const ms = Math.abs(num) < 1e11 ? num * 1000 : num;
        const d = new Date(ms);
        return Number.isNaN(d.getTime()) ? null : d;
      }
    }
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  window.lmcpFormatLocalDateTime = function lmcpFormatLocalDateTime(ts, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const mode = options.mode || 'datetime';
    const emptyText = options.emptyText !== undefined ? String(options.emptyText) : '';
    const emptyTitle = options.emptyTitle !== undefined ? String(options.emptyTitle) : '';
    const raw = ts === null || ts === undefined ? '' : String(ts).trim();

    if (!raw) {
      return { text: emptyText, short: emptyText, date: '', time: '', full: emptyTitle, valid: false };
    }

    const d = lmcpParseDate(ts);
    if (!d) {
      const tIdx = raw.indexOf('T');
      const fallbackShort = tIdx !== -1 && raw.length >= tIdx + 9 ? raw.slice(tIdx + 1, tIdx + 9) : raw.slice(0, 8);
      const fallbackText = mode === 'time' ? fallbackShort : mode === 'date' ? raw.slice(0, 10) : raw;
      return {
        text: fallbackText,
        short: fallbackShort,
        date: raw.slice(0, 10),
        time: fallbackShort,
        full: raw,
        valid: false,
      };
    }

    const datePart = d.getFullYear() + '-' + lmcpPad2(d.getMonth() + 1) + '-' + lmcpPad2(d.getDate());
    const hmPart = lmcpPad2(d.getHours()) + ':' + lmcpPad2(d.getMinutes());
    const timePart = hmPart + ':' + lmcpPad2(d.getSeconds());
    const offMin = -d.getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const absMin = Math.abs(offMin);
    const offStr = sign + lmcpPad2(Math.floor(absMin / 60)) + ':' + lmcpPad2(absMin % 60);
    const full = datePart + ' ' + timePart + ' (' + offStr + ')';

    let text;
    if (mode === 'time') {
      text = timePart;
    } else if (mode === 'date') {
      text = datePart;
    } else if (mode === 'full') {
      text = full;
    } else {
      text = datePart + ' ' + hmPart;
    }

    return { text, short: timePart, date: datePart, time: timePart, full, valid: true };
  };

  window.lmcpLocalizeTimestamps = function lmcpLocalizeTimestamps(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const nodes = scope.querySelectorAll('[data-local-ts], [data-audit-ts]');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const isAudit = !el.hasAttribute('data-local-ts') && el.hasAttribute('data-audit-ts');
      const raw = el.getAttribute('data-local-ts') || el.getAttribute('data-audit-ts') || '';
      const mode = el.getAttribute('data-local-ts-mode') || (isAudit ? 'time' : 'datetime');
      const emptyText = el.hasAttribute('data-local-ts-empty') ? el.getAttribute('data-local-ts-empty') || '' : '—';
      const emptyTitle = el.getAttribute('data-local-ts-empty-title') || '';
      const fmt = window.lmcpFormatLocalDateTime(raw, { mode, emptyText, emptyTitle });
      el.textContent = fmt.text;
      if (fmt.full) {
        el.setAttribute('data-tooltip', fmt.full);
        el.setAttribute('title', fmt.full);
      } else {
        el.removeAttribute('data-tooltip');
        el.removeAttribute('title');
      }
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => window.lmcpLocalizeTimestamps(document));
  } else {
    window.lmcpLocalizeTimestamps(document);
  }
  window.addEventListener('lmcp:view-refreshed', () => window.lmcpLocalizeTimestamps(document));

  let activeModalClose = null;
  let activeModalPrevFocus = null;
  function openLmcpModal(opts) {
    const inheritedFocus =
      activeModalClose && activeModalPrevFocus
        ? activeModalPrevFocus
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    if (typeof activeModalClose === 'function') activeModalClose(null, true);
    activeModalPrevFocus = inheritedFocus;
    return new Promise((resolve) => {
      const prevFocus = inheritedFocus;
      let backdrop = document.getElementById('lmcp-modal-backdrop');
      if (!backdrop) {
        backdrop = document.createElement('dialog');
        backdrop.id = 'lmcp-modal-backdrop';
        backdrop.className = 'lmcp-modal-backdrop';
        backdrop.setAttribute('aria-labelledby', 'lmcp-modal-title');
        backdrop.setAttribute('aria-describedby', 'lmcp-modal-body');
        document.body.appendChild(backdrop);
      }
      backdrop.replaceChildren();
      const dialog = document.createElement('div');
      dialog.className = 'lmcp-modal';

      const titleEl = document.createElement('h2');
      titleEl.id = 'lmcp-modal-title';
      titleEl.className = 'lmcp-modal-title';
      titleEl.textContent = String(opts.title || 'Confirm Action');
      dialog.appendChild(titleEl);

      const bodyEl = document.createElement('p');
      bodyEl.id = 'lmcp-modal-body';
      bodyEl.className = 'lmcp-modal-body';
      bodyEl.textContent = String(opts.message || '');
      dialog.appendChild(bodyEl);

      if (opts.details) {
        const detailsEl = document.createElement('div');
        detailsEl.className = 'lmcp-modal-details';
        detailsEl.setAttribute('role', 'region');
        detailsEl.setAttribute('aria-label', 'Diagnostic details');
        detailsEl.setAttribute('tabindex', '0');
        detailsEl.textContent = String(opts.details);
        dialog.appendChild(detailsEl);
      }

      let checkboxEl = null;
      if (opts.checkboxLabel) {
        const checkLabel = document.createElement('label');
        checkLabel.className = 'lmcp-modal-check';
        const switchSpan = document.createElement('span');
        switchSpan.className = 'switch switch-sm';
        checkboxEl = document.createElement('input');
        checkboxEl.type = 'checkbox';
        checkboxEl.setAttribute('role', 'switch');
        checkboxEl.checked = Boolean(opts.checkboxChecked);
        const sliderSpan = document.createElement('span');
        sliderSpan.className = 'slider';
        switchSpan.appendChild(checkboxEl);
        switchSpan.appendChild(sliderSpan);
        const span = document.createElement('span');
        span.textContent = String(opts.checkboxLabel);
        checkLabel.appendChild(switchSpan);
        checkLabel.appendChild(span);
        dialog.appendChild(checkLabel);
      }

      let inputEl = null;
      if (opts.isPrompt) {
        const labelText = String(opts.inputLabel || opts.title || opts.message || 'Input');
        if (opts.inputLabel) {
          const inputLabel = document.createElement('label');
          inputLabel.className = 'lmcp-modal-label';
          inputLabel.setAttribute('for', 'lmcp-modal-input');
          inputLabel.textContent = String(opts.inputLabel);
          dialog.appendChild(inputLabel);
        }
        inputEl = document.createElement('input');
        inputEl.id = 'lmcp-modal-input';
        inputEl.type = opts.inputType === 'password' ? 'password' : 'text';
        inputEl.className = 'lmcp-modal-input';
        inputEl.value = String(opts.defaultValue ?? '');
        inputEl.setAttribute('aria-label', labelText);
        if (opts.inputType === 'password') inputEl.setAttribute('autocomplete', 'off');
        if (opts.placeholder) inputEl.placeholder = String(opts.placeholder);
        dialog.appendChild(inputEl);
      }

      const actionsEl = document.createElement('div');
      actionsEl.className = 'lmcp-modal-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn';
      cancelBtn.textContent = String(opts.cancelLabel || 'Cancel');

      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'btn ' + (opts.danger ? 'danger' : 'primary');
      confirmBtn.textContent = String(opts.confirmLabel || 'Confirm');

      if (!opts.hideCancel) actionsEl.appendChild(cancelBtn);
      actionsEl.appendChild(confirmBtn);
      dialog.appendChild(actionsEl);
      backdrop.appendChild(dialog);
      backdrop.classList.add('show');
      if (typeof backdrop.showModal === 'function' && !backdrop.open) {
        try {
          backdrop.showModal();
        } catch {
          backdrop.setAttribute('open', '');
        }
      }

      let settled = false;
      const cleanup = (result, skipFocusRestore) => {
        if (settled) return;
        settled = true;
        activeModalClose = null;
        if (!skipFocusRestore) activeModalPrevFocus = null;
        document.removeEventListener('keydown', onKeyDown, true);
        backdrop.removeEventListener('click', onBackdropClick);
        backdrop.removeEventListener('cancel', onNativeCancel);
        if (typeof backdrop.close === 'function' && backdrop.open) {
          try {
            backdrop.close();
          } catch {
            backdrop.removeAttribute('open');
          }
        }
        backdrop.classList.remove('show');
        backdrop.replaceChildren();
        if (!skipFocusRestore && prevFocus && document.contains(prevFocus)) prevFocus.focus();
        resolve(result);
      };
      activeModalClose = cleanup;

      const submit = () => {
        if (opts.isPrompt) {
          cleanup({ confirmed: true, value: inputEl ? inputEl.value : '' });
        } else {
          cleanup({ confirmed: true, checked: checkboxEl ? checkboxEl.checked : false });
        }
      };
      const cancel = () => {
        cleanup({ confirmed: false, checked: false, value: null });
      };

      const onKeyDown = (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          cancel();
        } else if (ev.key === 'Tab') {
          const focusables = Array.from(
            dialog.querySelectorAll(
              'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
            )
          );
          if (focusables.length > 0) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (ev.shiftKey && document.activeElement === first) {
              ev.preventDefault();
              last.focus();
            } else if (!ev.shiftKey && document.activeElement === last) {
              ev.preventDefault();
              first.focus();
            }
          }
        } else if (ev.key === 'Enter' && opts.isPrompt && ev.target === inputEl) {
          ev.preventDefault();
          submit();
        }
      };
      const onBackdropClick = (ev) => {
        if (ev.target === backdrop) cancel();
      };
      const onNativeCancel = (ev) => {
        ev.preventDefault();
        cancel();
      };

      cancelBtn.addEventListener('click', cancel);
      confirmBtn.addEventListener('click', submit);
      document.addEventListener('keydown', onKeyDown, true);
      backdrop.addEventListener('click', onBackdropClick);
      backdrop.addEventListener('cancel', onNativeCancel);

      if (inputEl) {
        inputEl.focus();
        inputEl.select();
      } else if (opts.danger && !opts.hideCancel) {
        cancelBtn.focus();
      } else {
        confirmBtn.focus();
      }
    });
  }

  window.lmcpConfirm = async function (opts) {
    const normalized = typeof opts === 'string' ? { message: opts } : opts || {};
    const res = await openLmcpModal(normalized);
    if (!res) return normalized.checkboxLabel ? { confirmed: false, checked: false } : false;
    if (normalized.checkboxLabel) {
      return { confirmed: Boolean(res.confirmed), checked: Boolean(res.checked) };
    }
    return Boolean(res.confirmed);
  };

  window.lmcpPrompt = async function (opts) {
    const normalized = typeof opts === 'string' ? { message: opts } : opts || {};
    const res = await openLmcpModal(Object.assign({}, normalized, { isPrompt: true }));
    return res && res.confirmed ? String(res.value ?? '') : null;
  };

  window.lmcpOpenDialog = function (idOrEl) {
    const dlg = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    if (!dlg || dlg.tagName !== 'DIALOG') return null;
    if (!dlg.open) {
      try {
        dlg.showModal();
      } catch {
        dlg.setAttribute('open', '');
      }
    }
    const firstFocus =
      dlg.querySelector(
        'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])'
      ) ||
      dlg.querySelector('[data-lmcp-modal-close]:not([disabled])') ||
      dlg.querySelector('button:not([disabled])');
    if (firstFocus instanceof HTMLElement) {
      requestAnimationFrame(() => firstFocus.focus());
    }
    return dlg;
  };

  window.lmcpCloseDialog = function (idOrEl) {
    const dlg = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    if (!dlg || dlg.tagName !== 'DIALOG') return;
    if (dlg.open) {
      try {
        dlg.close();
      } catch {
        dlg.removeAttribute('open');
      }
    }
  };

  window.lmcpSetModalError = function (errorElId, msg) {
    const el = document.getElementById(errorElId);
    if (!el) return;
    if (msg) {
      el.textContent = String(msg);
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  };

  window.lmcpEscapeHtml = function (v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  document.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const openTrigger = target.closest('[data-lmcp-modal-open]');
    if (openTrigger) {
      const modalId = openTrigger.getAttribute('data-lmcp-modal-open');
      if (modalId) {
        ev.preventDefault();
        window.lmcpOpenDialog(modalId);
        return;
      }
    }
    const closeTrigger = target.closest('[data-lmcp-modal-close]');
    if (closeTrigger) {
      const dlg = closeTrigger.closest('dialog');
      if (dlg && dlg.tagName === 'DIALOG') {
        ev.preventDefault();
        window.lmcpCloseDialog(dlg);
        return;
      }
    }
    if (target && target.tagName === 'DIALOG' && target.classList.contains('lmcp-form-dialog')) {
      window.lmcpCloseDialog(target);
    }
  });

  const activeRepairKeys = new Set();

  window.lmcpRunSelfRepair = async function lmcpRunSelfRepair(opts) {
    const normalized = opts && typeof opts === 'object' ? opts : {};
    const serviceId = normalized.serviceId ? String(normalized.serviceId) : '';
    const endpoint =
      normalized.endpoint ||
      (serviceId ? '/api/services/' + encodeURIComponent(serviceId) + '/self-repair' : '/api/self-repair');
    const title = normalized.title || (serviceId ? serviceId + ' Self-Repair' : 'System Self-Repair');
    const initialTriggerBtn = normalized.triggerBtn instanceof HTMLButtonElement ? normalized.triggerBtn : null;
    const onComplete = typeof normalized.onComplete === 'function' ? normalized.onComplete : null;
    const isGlobalRepair = !serviceId && endpoint === '/api/self-repair';

    if (
      activeRepairKeys.has(endpoint) ||
      (serviceId && activeRepairKeys.has('/api/self-repair')) ||
      (isGlobalRepair && activeRepairKeys.size > 0)
    ) {
      return null;
    }

    const statusTag = (status) => {
      if (status === 'ok') return '[OK]';
      if (status === 'fixed') return '[FIXED]';
      if (status === 'warn') return '[WARN]';
      if (status === 'action_required') return '[ACTION REQUIRED]';
      if (status === 'failed') return '[FAILED]';
      return '[' + String(status || 'INFO').toUpperCase() + ']';
    };

    const appendChecks = (lines, checks) => {
      if (!Array.isArray(checks)) return;
      checks.forEach((c) => {
        if (!c || typeof c !== 'object') return;
        let line = statusTag(c.status) + ' ' + String(c.label || c.id || 'Check');
        if (c.detail) line += ': ' + String(c.detail);
        if (c.actionTaken) line += ' (Action: ' + String(c.actionTaken) + ')';
        lines.push(line);
      });
    };

    const appendSteps = (lines, steps) => {
      if (!Array.isArray(steps) || steps.length === 0) return;
      lines.push('Steps:');
      steps.forEach((step, idx) => {
        lines.push(String(idx + 1) + '. ' + String(step));
      });
    };

    const hasFailedCheck = (payload) => {
      if (!payload || typeof payload !== 'object') return false;
      if (Array.isArray(payload.checks) && payload.checks.some((c) => c && c.status === 'failed')) {
        return true;
      }
      if (
        Array.isArray(payload.services) &&
        payload.services.some((s) => s && Array.isArray(s.checks) && s.checks.some((c) => c && c.status === 'failed'))
      ) {
        return true;
      }
      return false;
    };

    const toastTypeForResult = (payload) => {
      if (payload && payload.ok) return 'success';
      return hasFailedCheck(payload) ? 'error' : 'warn';
    };

    const formatResultLines = (payload) => {
      const lines = [];
      const fixedCount = typeof payload.fixedCount === 'number' ? payload.fixedCount : null;
      const remainingCount = typeof payload.remainingCount === 'number' ? payload.remainingCount : null;
      if (fixedCount !== null || remainingCount !== null) {
        const parts = [];
        if (fixedCount !== null) parts.push('Fixed: ' + fixedCount);
        if (remainingCount !== null) parts.push('Remaining: ' + remainingCount);
        lines.push(parts.join(' · '));
      }

      const hasServices = Array.isArray(payload.services) && payload.services.length > 0;
      if (hasServices) {
        payload.services.forEach((svc) => {
          if (!svc || typeof svc !== 'object') return;
          if (lines.length > 0) lines.push('');
          lines.push('=== ' + String(svc.label || svc.serviceId || 'Service') + ' ===');
          if (svc.summary) lines.push(String(svc.summary));
          appendChecks(lines, svc.checks);
          appendSteps(lines, svc.steps);
          if (svc.manualCommand) lines.push('Manual command: ' + String(svc.manualCommand));
        });
      }

      if (Array.isArray(payload.checks) && payload.checks.length > 0) {
        if (hasServices) {
          lines.push('');
          lines.push('=== Tunnel & Core ===');
        }
        appendChecks(lines, payload.checks);
      }

      if (
        !hasServices &&
        (!Array.isArray(payload.checks) || payload.checks.length === 0) &&
        Array.isArray(payload.diagnostics)
      ) {
        payload.diagnostics.forEach((d) => {
          if (!d || typeof d !== 'object') return;
          lines.push(
            '[' + String(d.severity || 'info').toUpperCase() + '] ' + String(d.message || d.component || 'Notice')
          );
        });
      }

      appendSteps(lines, payload.steps);
      if (typeof payload.manualCommand === 'string' && payload.manualCommand) {
        lines.push('Manual command: ' + payload.manualCommand);
      }
      return lines;
    };

    const getLiveMatchingButtons = (targetServiceId, targetEndpoint, candidateBtn) => {
      const btnSet = new Set();
      if (candidateBtn instanceof HTMLButtonElement) {
        const attached = typeof document.contains === 'function' ? document.contains(candidateBtn) : true;
        if (attached) btnSet.add(candidateBtn);
      }
      if (!targetServiceId && targetEndpoint === '/api/self-repair') {
        document
          .querySelectorAll('[data-action="run-self-repair"], [data-global-diagnostics="repair"]')
          .forEach((el) => {
            if (el instanceof HTMLButtonElement) btnSet.add(el);
          });
      } else if (targetServiceId) {
        document
          .querySelectorAll('[data-action="self-repair-service"][data-service="' + CSS.escape(targetServiceId) + '"]')
          .forEach((el) => {
            if (el instanceof HTMLButtonElement) btnSet.add(el);
          });
      }
      return Array.from(btnSet);
    };

    const executeRepairPost = async (targetServiceId, targetEndpoint, body, candidateBtn) => {
      const buttons = getLiveMatchingButtons(targetServiceId, targetEndpoint, candidateBtn);
      const getBtnLabelEl = (b) => {
        const spans = b.querySelectorAll('span');
        return spans.length > 0 ? spans[spans.length - 1] : null;
      };
      const saved = buttons.map((b) => {
        const lblEl = getBtnLabelEl(b);
        return {
          el: b,
          lblEl,
          prevText: lblEl ? lblEl.textContent : b.textContent,
          prevDisabled: b.disabled,
          prevBusy: b.getAttribute('aria-busy'),
        };
      });
      saved.forEach(({ el, lblEl }) => {
        el.disabled = true;
        el.setAttribute('aria-busy', 'true');
        if (lblEl) lblEl.textContent = 'Repairing…';
        else el.textContent = 'Repairing…';
      });
      try {
        const data = await window.lmcpPostJson(targetEndpoint, body || {});
        return { ok: true, data: data && typeof data === 'object' ? data : {}, error: null };
      } catch (err) {
        return { ok: false, data: null, error: err };
      } finally {
        saved.forEach(({ el, lblEl, prevText, prevDisabled, prevBusy }) => {
          if (lblEl) lblEl.textContent = prevText ?? '';
          else el.textContent = prevText ?? '';
          el.disabled = prevDisabled;
          if (prevBusy === null) el.removeAttribute('aria-busy');
          else el.setAttribute('aria-busy', prevBusy);
        });
      }
    };

    const showErrorModal = async (err, modalTitle) => {
      const status = err && typeof err.status === 'number' ? err.status : 0;
      const errData = err && err.data && typeof err.data === 'object' ? err.data : null;
      const errMsg = (errData && errData.error) || (err && err.message) || String(err || 'Self-repair request failed');
      const errLines = [];
      if (status) errLines.push('HTTP status: ' + status);
      if (errData && typeof errData.summary === 'string' && errData.summary) errLines.push(errData.summary);
      if (errData && Array.isArray(errData.checks)) appendChecks(errLines, errData.checks);
      if (typeof window.showToast === 'function') {
        window.showToast('Self-repair error: ' + errMsg, { type: 'error' });
      }
      await window.lmcpConfirm({
        title: modalTitle,
        message: errMsg,
        details: errLines.join('\n'),
        confirmLabel: 'Close',
        hideCancel: true,
      });
      return errData;
    };

    activeRepairKeys.add(endpoint);
    let finalRes = null;
    try {
      const initialAttempt = await executeRepairPost(serviceId, endpoint, normalized.body || {}, initialTriggerBtn);
      if (!initialAttempt.ok) {
        finalRes = await showErrorModal(initialAttempt.error, title);
        return null;
      }

      const safeRes = initialAttempt.data;
      finalRes = safeRes;
      const summary =
        typeof safeRes.summary === 'string' && safeRes.summary
          ? safeRes.summary
          : safeRes.ok
            ? 'Self-repair completed successfully.'
            : 'Self-repair finished with items needing attention.';

      if (typeof window.showToast === 'function') {
        window.showToast(summary, { type: toastTypeForResult(safeRes) });
      }

      const detailsText = formatResultLines(safeRes).join('\n');

      const conflicts = [];
      if (safeRes.portConflict && typeof safeRes.portConflict === 'object') {
        conflicts.push(safeRes.portConflict);
      }
      if (Array.isArray(safeRes.portConflicts)) {
        safeRes.portConflicts.forEach((c) => {
          if (!c || typeof c !== 'object') return;
          const dup = conflicts.some((x) => x.serviceId === c.serviceId && x.port === c.port);
          if (!dup) conflicts.push(c);
        });
      }

      const manualCommands = [];
      const seenCmds = new Set();
      const collectManualCommands = (payload, fallbackTitle) => {
        if (!payload || typeof payload !== 'object') return;
        const addCmd = (label, cmd, steps) => {
          const trimmed = typeof cmd === 'string' ? cmd.trim() : '';
          if (!trimmed || seenCmds.has(trimmed)) return;
          seenCmds.add(trimmed);
          manualCommands.push({
            label: label || fallbackTitle,
            command: trimmed,
            steps: Array.isArray(steps) ? steps : [],
          });
        };
        addCmd(fallbackTitle, payload.manualCommand, payload.steps);
        if (Array.isArray(payload.services)) {
          payload.services.forEach((svc) => {
            if (svc && typeof svc === 'object') {
              addCmd(svc.label || svc.serviceId || fallbackTitle, svc.manualCommand, svc.steps);
            }
          });
        }
      };
      collectManualCommands(safeRes, title);

      let followUpCount = 0;
      for (let ci = 0; ci < conflicts.length; ci += 1) {
        const conflict = conflicts[ci];
        const conflictServiceId = conflict.serviceId ? String(conflict.serviceId) : serviceId;
        const conflictEndpoint = conflictServiceId
          ? '/api/services/' + encodeURIComponent(conflictServiceId) + '/self-repair'
          : endpoint;
        const conflictTitle =
          conflicts.length > 1 ? title + ' — Port Conflict ' + (ci + 1) + ' of ' + conflicts.length : title;
        const listeners = Array.isArray(conflict.listeners) ? conflict.listeners : [];
        const lead = listeners.length > 0 ? listeners[0] : null;
        const hasSuggestedPort = typeof conflict.suggestedPort === 'number' && conflict.suggestedPort > 0;
        const killLabel = lead
          ? 'Force-Kill PID ' + lead.pid + (lead.name ? ' (' + lead.name + ')' : '') + ' & Restart'
          : 'Force-Kill Port ' + conflict.port + ' & Restart';

        let followUpBody = null;
        if (hasSuggestedPort) {
          const switchConfirmed = await window.lmcpConfirm({
            title: conflictTitle,
            message:
              conflicts.length > 1
                ? 'Port ' + conflict.port + ' (' + (conflictServiceId || 'service') + ') is already in use.'
                : summary,
            details: detailsText,
            confirmLabel: 'Switch to Port ' + conflict.suggestedPort,
            cancelLabel: lead ? 'More Options…' : 'Close',
          });
          if (switchConfirmed) {
            followUpBody = { switchPort: true };
          }
        }

        if (!followUpBody && (lead || !hasSuggestedPort)) {
          const killDetails =
            hasSuggestedPort && lead
              ? 'Port ' +
                conflict.port +
                ' is in use by PID ' +
                lead.pid +
                (lead.name ? ' (' + lead.name + ')' : '') +
                (lead.commandLine ? '\n' + lead.commandLine : '')
              : detailsText;
          const killConfirmed = await window.lmcpConfirm({
            title: hasSuggestedPort ? 'Force-Kill Port Conflict' : conflictTitle,
            message:
              hasSuggestedPort && lead
                ? 'Force-kill PID ' +
                  lead.pid +
                  (lead.name ? ' (' + lead.name + ')' : '') +
                  ' on port ' +
                  conflict.port +
                  ' and restart?'
                : summary,
            details: killDetails,
            confirmLabel: killLabel,
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (killConfirmed) {
            followUpBody = { forceKillPortConflict: true };
          }
        }

        if (followUpBody) {
          followUpCount += 1;
          const addedConflictKey = conflictEndpoint !== endpoint && !activeRepairKeys.has(conflictEndpoint);
          if (addedConflictKey) activeRepairKeys.add(conflictEndpoint);
          let followAttempt;
          try {
            followAttempt = await executeRepairPost(conflictServiceId, conflictEndpoint, followUpBody, null);
          } finally {
            if (addedConflictKey) activeRepairKeys.delete(conflictEndpoint);
          }
          if (!followAttempt.ok) {
            finalRes = await showErrorModal(followAttempt.error, conflictTitle);
          } else {
            finalRes = followAttempt.data;
            const followSummary =
              typeof finalRes.summary === 'string' && finalRes.summary
                ? finalRes.summary
                : finalRes.ok
                  ? 'Self-repair completed successfully.'
                  : 'Self-repair finished with items needing attention.';
            if (typeof window.showToast === 'function') {
              window.showToast(followSummary, { type: toastTypeForResult(finalRes) });
            }
            collectManualCommands(finalRes, conflictTitle);
          }
        }
      }

      if (manualCommands.length > 0) {
        for (let mi = 0; mi < manualCommands.length; mi += 1) {
          const entry = manualCommands[mi];
          const cmdLines = [];
          if (conflicts.length === 0 && mi === 0) {
            formatResultLines(safeRes).forEach((line) => cmdLines.push(line));
          } else {
            appendSteps(cmdLines, entry.steps);
            cmdLines.push('Manual command: ' + entry.command);
          }
          const shouldCopy = await window.lmcpConfirm({
            title: manualCommands.length > 1 ? entry.label + ' — Manual Step' : title,
            message: conflicts.length === 0 && mi === 0 ? summary : 'Manual action required for ' + entry.label + '.',
            details: cmdLines.join('\n'),
            confirmLabel: 'Copy Command',
            cancelLabel: 'Close',
          });
          if (shouldCopy && typeof window.lmcpCopyWithToast === 'function') {
            await window.lmcpCopyWithToast(entry.command, { successMessage: 'Command copied' });
          }
        }
      } else if (followUpCount > 0 && finalRes) {
        const finalSummary =
          typeof finalRes.summary === 'string' && finalRes.summary
            ? finalRes.summary
            : finalRes.ok
              ? 'Self-repair completed successfully.'
              : 'Self-repair finished with items needing attention.';
        await window.lmcpConfirm({
          title,
          message: finalSummary,
          details: formatResultLines(finalRes).join('\n'),
          confirmLabel: 'Close',
          hideCancel: true,
        });
      } else if (conflicts.length === 0) {
        await window.lmcpConfirm({
          title,
          message: summary,
          details: detailsText,
          confirmLabel: 'Close',
          hideCancel: true,
        });
      }

      return finalRes;
    } finally {
      activeRepairKeys.delete(endpoint);
      if (onComplete) await onComplete(finalRes);
    }
  };

  const AUDIT_ALLOWED_OUTCOMES = new Set([
    'allowed',
    'denied',
    'policy_blocked',
    'approval_denied',
    'rate_limited',
    'paused',
    'error',
  ]);
  const auditTableRegistry = new WeakMap();

  function formatAuditLocalTime(ts) {
    if (typeof window.lmcpFormatLocalDateTime === 'function') {
      const fmt = window.lmcpFormatLocalDateTime(ts, { mode: 'time' });
      return { short: fmt.short, full: fmt.full };
    }
    const raw = String(ts ?? '');
    if (!raw) return { short: '', full: '' };
    return { short: raw.slice(11, 19), full: raw };
  }

  function localizeAuditTimestamps(root) {
    if (typeof window.lmcpLocalizeTimestamps === 'function') {
      window.lmcpLocalizeTimestamps(root);
    }
  }

  function clip(str, maxLen = 80) {
    const clean = String(str ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }
  function shortPath(p) {
    const s = String(p ?? '').trim();
    if (!s) return '';
    const parts = s.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length <= 2) return parts.join('/');
    return parts.slice(-2).join('/');
  }
  function countNoun(n, singular, plural = `${singular}s`) {
    return `${n} ${n === 1 ? singular : plural}`;
  }
  function summarizeParsedJson(toolName, parsed) {
    if (Array.isArray(parsed)) {
      return `${countNoun(parsed.length, 'item')}`;
    }
    if (!parsed || typeof parsed !== 'object') {
      return clip(String(parsed ?? ''), 90);
    }
    const obj = /** @type {Record<string, unknown>} */ (parsed);
    const rawTool = String(toolName || '')
      .replace(/\s*\(\+\d+\)$/, '')
      .trim()
      .toLowerCase();
    const baseTool = rawTool.replace(
      /^(?:folder|browser|terminal|desktop|download|connection|connections|connector|db|automation|macro)_/,
      ''
    );

    // Folder / filesystem tools
    if (rawTool === 'read_file' || baseTool === 'read_file') {
      const target = shortPath(obj.path || obj.file || obj.filePath);
      const range =
        obj.startLine !== undefined || obj.endLine !== undefined
          ? ` (L${obj.startLine ?? 1}–${obj.endLine ?? 'end'})`
          : '';
      return target ? `read ${clip(target, 56)}${range}` : 'read file';
    }
    if (rawTool === 'read_files' || baseTool === 'read_files') {
      const list = Array.isArray(obj.paths) ? obj.paths : Array.isArray(obj.files) ? obj.files : null;
      if (list) return `${countNoun(list.length, 'file')} read`;
    }
    if (rawTool === 'write_file' || baseTool === 'write_file') {
      const target = shortPath(obj.path || obj.file);
      return target ? `wrote ${clip(target, 64)}` : 'wrote file';
    }
    if (rawTool === 'write_files' || baseTool === 'write_files') {
      const list = Array.isArray(obj.files) ? obj.files : null;
      if (list) return `${countNoun(list.length, 'file')} written`;
    }
    if (rawTool === 'edit_file' || baseTool === 'edit_file') {
      const target = shortPath(obj.path || obj.file);
      const edits = Array.isArray(obj.edits) ? ` (${countNoun(obj.edits.length, 'edit')})` : '';
      return target ? `edited ${clip(target, 54)}${edits}` : 'edited file';
    }
    if (rawTool === 'batch_edit' || baseTool === 'batch_edit') {
      const list = Array.isArray(obj.edits) ? obj.edits : Array.isArray(obj.files) ? obj.files : null;
      if (list) return `${countNoun(list.length, 'file')} edited`;
    }
    if (rawTool === 'apply_patch' || baseTool === 'apply_patch') {
      const target = shortPath(obj.path || obj.file);
      return target ? `patched ${clip(target, 60)}` : 'applied patch';
    }
    if (rawTool === 'delete_file' || baseTool === 'delete_file') {
      const target = shortPath(obj.path || obj.file);
      return target ? `deleted ${clip(target, 60)}` : 'deleted file';
    }
    if (rawTool === 'move_file' || baseTool === 'move_file') {
      const from = shortPath(obj.from || obj.source || obj.src);
      const to = shortPath(obj.to || obj.destination || obj.dest);
      if (from && to) return `moved ${clip(from, 32)} → ${clip(to, 32)}`;
    }
    if (rawTool === 'create_directory' || baseTool === 'create_directory') {
      const target = shortPath(obj.path || obj.dir);
      return target ? `created dir ${clip(target, 56)}` : 'created directory';
    }
    if (rawTool === 'list_directory' || rawTool === 'project_summary') {
      const target = shortPath(obj.path || obj.mount || '.');
      return `listed ${clip(target || '.', 60)}`;
    }
    if (rawTool === 'find_files' || rawTool === 'search_files' || rawTool === 'ast_search') {
      const pat = obj.pattern || obj.query || obj.glob;
      const where = shortPath(obj.path || obj.mount);
      if (pat) return `searched "${clip(String(pat), 44)}"${where ? ` in ${clip(where, 24)}` : ''}`;
    }
    if (rawTool === 'ast_replace') {
      const pat = obj.pattern;
      if (pat) return `replaced "${clip(String(pat), 52)}"`;
    }
    if (rawTool.startsWith('git_')) {
      const sub = rawTool.slice(4);
      const extra = obj.ref || obj.path || obj.mount;
      return `git ${sub}${extra ? ` ${clip(String(extra), 50)}` : ''}`;
    }
    if (
      (rawTool === 'folder_run_preset' || rawTool === 'terminal_run_preset' || rawTool === 'run_preset') &&
      (obj.preset || obj.presetId)
    ) {
      return `ran preset ${clip(String(obj.preset || obj.presetId), 60)}`;
    }
    if (rawTool === 'fetch_url' && obj.url) {
      return `fetched ${clip(String(obj.url), 66)}`;
    }

    // Terminal tools
    if (rawTool === 'terminal_exec') {
      const cmd = obj.command || obj.cmd;
      const args = Array.isArray(obj.args) ? ` ${obj.args.join(' ')}` : '';
      if (cmd) return `ran ${clip(`${String(cmd)}${args}`, 72)}`;
    }
    if (rawTool === 'terminal_create') {
      const shell = obj.shell || obj.cwd;
      return shell ? `created terminal (${clip(String(shell), 52)})` : 'created terminal';
    }
    if (rawTool === 'terminal_write') {
      const data = typeof obj.data === 'string' ? clip(obj.data, 48) : '';
      return data ? `wrote "${data}"` : 'wrote terminal input';
    }
    if (rawTool === 'terminal_read' || rawTool === 'terminal_kill' || rawTool === 'terminal_resize') {
      const verb = rawTool.slice(9);
      const sid = obj.sessionId || obj.id;
      return sid ? `terminal ${verb} (${clip(String(sid), 32)})` : `terminal ${verb}`;
    }

    // Browser tools
    if (rawTool === 'browser_navigate' && obj.url) {
      return `navigated to ${clip(String(obj.url), 64)}`;
    }
    if (rawTool === 'browser_click' || rawTool === 'browser_hover') {
      const verb = rawTool === 'browser_click' ? 'clicked' : 'hovered';
      const target = obj.element || obj.selector || obj.ref;
      return target ? `${verb} ${clip(String(target), 60)}` : verb;
    }
    if (rawTool === 'browser_type') {
      const target = obj.element || obj.ref;
      return target ? `typed into ${clip(String(target), 56)}` : 'typed text';
    }
    if (rawTool === 'browser_fill_form' && Array.isArray(obj.fields)) {
      return `filled ${countNoun(obj.fields.length, 'field')}`;
    }
    if (rawTool === 'browser_batch_steps' && Array.isArray(obj.steps)) {
      return `ran ${countNoun(obj.steps.length, 'step')}`;
    }
    if (rawTool === 'browser_evaluate' || rawTool === 'browser_run_code_unsafe') {
      const code = obj.function || obj.code || obj.expression;
      return typeof code === 'string' ? `evaluated script (${code.length} chars)` : 'evaluated script';
    }

    // Task agent tools
    if (rawTool.endsWith('_run_task') || rawTool === 'folder_review_diff' || rawTool === 'desktop_analyze_screen') {
      const prompt = obj.task || obj.prompt || obj.instruction || obj.question;
      if (prompt) return `task: ${clip(String(prompt), 68)}`;
    }

    // Desktop tools
    if (rawTool === 'clipboard_write') {
      const text = obj.text || obj.content;
      return typeof text === 'string' ? `clipboard write (${text.length} chars)` : 'clipboard write';
    }
    if (rawTool === 'window_focus' || rawTool === 'window_resize') {
      const target = obj.title || obj.windowId || obj.id;
      return target ? `${rawTool.replace('_', ' ')} ${clip(String(target), 50)}` : rawTool.replace('_', ' ');
    }

    // Download tools
    if (rawTool === 'download_add' || rawTool === 'download_and_wait' || rawTool === 'download_probe_url') {
      const target = obj.name || obj.url;
      return target
        ? `${rawTool.replace('download_', '')} ${clip(String(target), 64)}`
        : rawTool.replace('download_', '');
    }
    if (rawTool === 'download_add_batch' && Array.isArray(obj.urls)) {
      return `added ${countNoun(obj.urls.length, 'URL')}`;
    }
    if (rawTool === 'download_pause' || rawTool === 'download_resume' || rawTool === 'download_remove') {
      const verb = rawTool.replace('download_', '');
      if (obj.all === true) return `${verb} all`;
      if (Array.isArray(obj.ids)) return `${verb} ${countNoun(obj.ids.length, 'download')}`;
    }
    if (rawTool === 'download_video' || rawTool === 'download_inspect_video') {
      const target = obj.url;
      const qual = obj.quality ? ` (${String(obj.quality)})` : '';
      return target ? `${rawTool.replace('download_', '')} ${clip(String(target), 52)}${qual}` : rawTool;
    }
    if (rawTool === 'download_extract_archive' || rawTool === 'download_inspect_archive') {
      const id = obj.id !== undefined ? `#${String(obj.id)}` : '';
      return `${rawTool.replace('download_', '').replace('_', ' ')} ${id}`.trim();
    }

    // Generic JSON object fallback: compact key/value preview
    const entries = Object.entries(obj).filter(([k]) => !k.startsWith('_'));
    if (entries.length === 0) return '{}';
    const parts = entries.slice(0, 3).map(([k, v]) => {
      if (Array.isArray(v)) return `${k}: ${countNoun(v.length, 'item')}`;
      if (v && typeof v === 'object') return `${k}: {${Object.keys(v).length} keys}`;
      return `${k}: ${clip(String(v), 28)}`;
    });
    const suffix = entries.length > 3 ? ` (+${entries.length - 3})` : '';
    return clip(`${parts.join(', ')}${suffix}`, 92);
  }
  function summarizeAuditPayload(entry) {
    const rawPayloadCandidate =
      typeof entry.argsPayload === 'string' && entry.argsPayload.trim()
        ? entry.argsPayload.trim()
        : typeof entry.argsSummary === 'string' && entry.argsSummary.trim()
          ? entry.argsSummary.trim()
          : '';
    const noteStr = typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim() : null;

    if (rawPayloadCandidate) {
      if (rawPayloadCandidate.startsWith('{') || rawPayloadCandidate.startsWith('[')) {
        try {
          const parsed = JSON.parse(rawPayloadCandidate);
          if (parsed && typeof parsed === 'object') {
            return {
              isJson: true,
              summary: summarizeParsedJson(entry.toolName ? String(entry.toolName) : null, parsed),
              rawPayload: rawPayloadCandidate,
              parsed,
              noteText: noteStr,
            };
          }
        } catch {
          // Older truncated JSON argsSummary (e.g. 220-char slice ending in "...")
          return {
            isJson: true,
            summary: clip(rawPayloadCandidate, 88),
            rawPayload: rawPayloadCandidate,
            parsed: null,
            noteText: noteStr,
          };
        }
      }
      return {
        isJson: false,
        summary: rawPayloadCandidate,
        rawPayload: null,
        parsed: null,
        noteText: noteStr && noteStr !== rawPayloadCandidate ? noteStr : null,
      };
    }

    return {
      isJson: false,
      summary: noteStr || '—',
      rawPayload: null,
      parsed: null,
      noteText: null,
    };
  }

  const auditClip = clip;
  const summarizeAuditEntryClient = summarizeAuditPayload;

  window.lmcpRegisterAuditEntries = function lmcpRegisterAuditEntries(tbody, entries) {
    if (!tbody) return;
    auditTableRegistry.set(tbody, Array.isArray(entries) ? entries.slice(0, 150) : []);
    localizeAuditTimestamps(tbody);
  };

  window.lmcpRenderAuditRows = function lmcpRenderAuditRows(tbody, entries, emptyMsg) {
    if (!tbody) return;
    function escapeHtml(s) {
      return String(s === null || s === undefined ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    const rows = Array.isArray(entries) ? entries.slice(0, 150) : [];
    auditTableRegistry.set(tbody, rows);
    if (!rows.length) {
      tbody.innerHTML =
        '<tr><td colspan="7" class="audit-empty-cell">' +
        escapeHtml(emptyMsg || 'No matching requests.') +
        '</td></tr>';
      return;
    }
    tbody.innerHTML = rows
      .map((e, idx) => {
        const outcome = String(e.outcome || e.decision || 'error');
        const oc = AUDIT_ALLOWED_OUTCOMES.has(outcome) ? outcome : 'error';
        const toolName = e.toolName ? String(e.toolName) : '';
        const rpcMethod = String(e.rpcMethod || e.method || '');
        const methodCell = toolName
          ? '<strong>' +
            escapeHtml(toolName) +
            '</strong> <span class="text-muted">(' +
            escapeHtml(rpcMethod) +
            ')</span>'
          : escapeHtml(rpcMethod || ((e.httpMethod || '') + ' ' + (e.path || '')).trim());
        const fullTs = String(e.timestamp || '');
        const fmtTs = formatAuditLocalTime(fullTs);
        const statusCode = String(e.statusCode ?? '');
        const durationMs = String(e.durationMs ?? 0);
        const info = summarizeAuditEntryClient(e);
        const detailHtml = info.isJson
          ? '<div class="audit-summary-text">' +
            escapeHtml(info.summary) +
            '</div>' +
            (info.noteText
              ? '<div class="audit-note-text text-muted">' + escapeHtml(auditClip(info.noteText, 96)) + '</div>'
              : '') +
            '<button type="button" class="audit-payload-link" data-action="view-audit-payload" data-audit-idx="' +
            idx +
            '">View payload</button>'
          : escapeHtml(info.summary) +
            (info.noteText
              ? '<div class="audit-note-text text-muted">' + escapeHtml(auditClip(info.noteText, 96)) + '</div>'
              : '');
        return (
          '<tr>' +
          '<td class="mono nowrap" data-audit-ts="' +
          escapeHtml(fullTs) +
          '" data-tooltip="' +
          escapeHtml(fmtTs.full) +
          '" title="' +
          escapeHtml(fmtTs.full) +
          '">' +
          escapeHtml(fmtTs.short) +
          '</td>' +
          '<td class="nowrap"><span class="pill ' +
          oc +
          '" data-tooltip="' +
          escapeHtml(outcome) +
          '" title="' +
          escapeHtml(outcome) +
          '">' +
          escapeHtml(statusCode || outcome) +
          '</span></td>' +
          '<td class="mono nowrap">' +
          escapeHtml(e.clientIp || '') +
          '</td>' +
          '<td class="mono nowrap">' +
          escapeHtml(e.transport || '') +
          '</td>' +
          '<td class="mono">' +
          methodCell +
          '</td>' +
          '<td class="mono audit-detail-cell">' +
          detailHtml +
          '</td>' +
          '<td class="mono nowrap text-right" data-tooltip="' +
          escapeHtml(durationMs) +
          'ms" title="' +
          escapeHtml(durationMs) +
          'ms">' +
          escapeHtml(durationMs) +
          '</td>' +
          '</tr>'
        );
      })
      .join('');
  };

  function ensureAuditPayloadDialog() {
    let dialog = document.getElementById('lmcp-payload-dialog');
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'lmcp-payload-dialog';
    dialog.className = 'lmcp-payload-dialog';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'lmcp-payload-title');
    document.body.appendChild(dialog);
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const isOutside = (ev) => {
        const r = dialog.getBoundingClientRect();
        return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (ev) => {
        pressedOutside = isOutside(ev);
      });
      dialog.addEventListener('pointerup', (ev) => {
        if (pressedOutside && isOutside(ev) && dialog.open) dialog.close();
      });
    }
    return dialog;
  }

  window.openAuditPayloadModal = function openAuditPayloadModal(entry) {
    if (!entry) return;
    const dialog = ensureAuditPayloadDialog();
    const info = summarizeAuditEntryClient(entry);
    const prettyText = info.parsed
      ? JSON.stringify(info.parsed, null, 2)
      : info.rawPayload || String(entry.argsSummary || entry.note || '');
    const outcome = String(entry.outcome || entry.decision || 'error');
    const oc = AUDIT_ALLOWED_OUTCOMES.has(outcome) ? outcome : 'error';
    const titleText = entry.toolName
      ? String(entry.toolName)
      : String(
          entry.rpcMethod ||
            entry.method ||
            ((entry.httpMethod || '') + ' ' + (entry.path || '')).trim() ||
            'Audit Payload'
        );

    dialog.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'lmcp-payload-header';
    const h2 = document.createElement('h2');
    h2.id = 'lmcp-payload-title';
    h2.className = 'lmcp-payload-title mono';
    h2.textContent = titleText;
    header.appendChild(h2);

    const closeForm = document.createElement('form');
    closeForm.method = 'dialog';
    const closeIconBtn = document.createElement('button');
    closeIconBtn.type = 'submit';
    closeIconBtn.className = 'btn lmcp-payload-close';
    closeIconBtn.setAttribute('aria-label', 'Close payload dialog');
    closeIconBtn.textContent = '×';
    closeForm.appendChild(closeIconBtn);
    header.appendChild(closeForm);
    dialog.appendChild(header);

    const meta = document.createElement('div');
    meta.className = 'lmcp-payload-meta';
    const statusPill = document.createElement('span');
    statusPill.className = 'pill ' + oc;
    statusPill.textContent = String(entry.statusCode ?? '') + (outcome ? ' · ' + outcome : '');
    meta.appendChild(statusPill);
    const metaParts = [
      entry.timestamp ? formatAuditLocalTime(entry.timestamp).full : '',
      entry.clientIp ? 'IP: ' + String(entry.clientIp) : '',
      entry.transport ? String(entry.transport) : '',
      entry.durationMs !== undefined ? String(entry.durationMs) + 'ms' : '',
    ].filter(Boolean);
    const metaSpan = document.createElement('span');
    metaSpan.className = 'mono text-muted';
    metaSpan.textContent = metaParts.join(' • ');
    meta.appendChild(metaSpan);
    dialog.appendChild(meta);

    if (entry.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'lmcp-payload-note';
      noteEl.textContent = 'Note: ' + String(entry.note);
      dialog.appendChild(noteEl);
    }

    const pre = document.createElement('pre');
    pre.className = 'lmcp-payload-pre mono';
    const code = document.createElement('code');
    code.textContent = prettyText;
    pre.appendChild(code);
    dialog.appendChild(pre);

    const actions = document.createElement('div');
    actions.className = 'lmcp-modal-actions';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn';
    copyBtn.textContent = 'Copy Payload';
    copyBtn.addEventListener('click', async () => {
      if (typeof window.lmcpCopyWithToast === 'function') {
        await window.lmcpCopyWithToast(prettyText, {
          successMessage: 'Copied payload',
          errorMessage: 'Failed to copy payload',
        });
      }
    });
    const doneForm = document.createElement('form');
    doneForm.method = 'dialog';
    const doneBtn = document.createElement('button');
    doneBtn.type = 'submit';
    doneBtn.className = 'btn primary';
    doneBtn.autofocus = true;
    doneBtn.textContent = 'Close';
    doneForm.appendChild(doneBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(doneForm);
    dialog.appendChild(actions);

    if (!dialog.open) dialog.showModal();
  };

  document.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('[data-action="view-audit-payload"]') : null;
    if (!btn) return;
    const tbody = btn.closest('tbody');
    const idx = Number(btn.getAttribute('data-audit-idx'));
    if (!tbody || !Number.isInteger(idx) || idx < 0) return;
    const rows = auditTableRegistry.get(tbody);
    if (rows && rows[idx]) {
      window.openAuditPayloadModal(rows[idx]);
    }
  });

  window.lmcpEmptyTableRow = function (colspan, message) {
    const cols = Number.isInteger(colspan) && colspan > 0 ? colspan : 1;
    const safeMsg = String(message ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    return '<tr><td colspan="' + cols + '" class="muted">' + safeMsg + '</td></tr>';
  };

  window.__lmcpCollapsedSections = window.__lmcpCollapsedSections || {};
  const __lmcpNoToggleBound = new WeakSet();
  const __lmcpCollapseBound = new WeakSet();

  window.lmcpInitCollapsibleSections = function (initialMap) {
    if (initialMap && typeof initialMap === 'object') {
      window.__lmcpCollapsedSections = Object.assign({}, window.__lmcpCollapsedSections, initialMap);
    }
    document.querySelectorAll('details.sec-details > summary.section-summary').forEach((summary) => {
      if (__lmcpNoToggleBound.has(summary)) return;
      __lmcpNoToggleBound.add(summary);
      summary.addEventListener('click', (ev) => {
        if (ev.target instanceof Element && ev.target.closest('.no-toggle')) {
          if (!ev.target.closest('a[href]')) ev.preventDefault();
        }
      });
    });
    document.querySelectorAll('details.sec-details[data-section-id]').forEach((details) => {
      const secId = details.getAttribute('data-section-id');
      if (!secId) return;
      if (Object.prototype.hasOwnProperty.call(window.__lmcpCollapsedSections, secId)) {
        details.open = !window.__lmcpCollapsedSections[secId];
      }
      if (__lmcpCollapseBound.has(details)) return;
      __lmcpCollapseBound.add(details);
      details.addEventListener('toggle', () => {
        const nextCollapsed = !details.open;
        if (Boolean(window.__lmcpCollapsedSections[secId]) === nextCollapsed) return;
        window.__lmcpCollapsedSections = Object.assign({}, window.__lmcpCollapsedSections, {
          [secId]: nextCollapsed,
        });
        void window
          .lmcpPostJson('/api/settings', {
            dashboardCollapsedSections: window.__lmcpCollapsedSections,
          })
          .catch(() => {});
      });
    });
    if (window.location && window.location.hash && typeof window.__lmcpExpandHashTarget === 'function') {
      window.__lmcpExpandHashTarget(window.location.hash, false);
    }
  };

  // Sticky topbar anchor offset + auto-expand collapsed <details> on jump-link clicks
  (function initAnchorNavigation() {
    function updateTopbarOffset() {
      const topbar = document.querySelector('.topbar');
      if (!(topbar instanceof HTMLElement)) return;
      const h = Math.ceil(topbar.getBoundingClientRect().height + 16);
      if (h > 0 && document.documentElement && document.documentElement.style) {
        document.documentElement.style.setProperty('--topbar-offset', h + 'px');
      }
    }

    function openDetailsElement(details) {
      if (!(details instanceof HTMLDetailsElement)) return;
      const secId = details.getAttribute('data-section-id');
      if (!details.open) {
        details.open = true;
        if (secId) {
          window.__lmcpCollapsedSections = Object.assign({}, window.__lmcpCollapsedSections, {
            [secId]: false,
          });
        }
      }
    }

    function expandAndScrollToHash(rawHash, smooth) {
      const rawId = String(rawHash || '').replace(/^#/, '');
      if (!rawId) return false;
      let id = rawId;
      try {
        id = decodeURIComponent(rawId);
      } catch {}
      const target = document.getElementById(id);
      if (!target) return false;
      const ownDetails = target.querySelector(':scope > details.sec-details');
      openDetailsElement(ownDetails);
      let cur = target;
      while (cur && cur !== document.body) {
        openDetailsElement(cur);
        cur = cur.parentElement;
      }
      updateTopbarOffset();
      requestAnimationFrame(() => {
        if (typeof target.scrollIntoView === 'function') {
          const reducedMotion =
            typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          target.scrollIntoView({ behavior: smooth && !reducedMotion ? 'smooth' : 'auto', block: 'start' });
        }
      });
      return true;
    }

    window.__lmcpExpandHashTarget = expandAndScrollToHash;
    updateTopbarOffset();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        updateTopbarOffset();
        window.lmcpInitCollapsibleSections();
      });
    } else {
      window.lmcpInitCollapsibleSections();
    }

    window.addEventListener('resize', updateTopbarOffset);
    window.addEventListener('lmcp:view-refreshed', updateTopbarOffset);
    window.addEventListener('hashchange', () => {
      if (window.location && window.location.hash) {
        expandAndScrollToHash(window.location.hash, true);
      }
    });

    document.addEventListener('click', (ev) => {
      const link = ev.target instanceof Element ? ev.target.closest('a[href^="#"]') : null;
      if (!(link instanceof HTMLAnchorElement)) return;
      const href = link.getAttribute('href') || '';
      if (href.length <= 1) return;
      if (expandAndScrollToHash(href, true)) {
        ev.preventDefault();
        if (window.history && typeof window.history.replaceState === 'function') {
          window.history.replaceState(null, '', href);
        }
      }
    });
  })();

  // Universal styled tooltip for [title] and [data-tooltip]
  // Aligned with puzzles' long-press-tooltip.js (zero-dep visualViewport placement + arrow,
  // hover, focus, long-press with pointerId/contextmenu/click-suppress, and non-interactive click).
  (function initLongPressTooltips() {
    const LONG_PRESS_MS = 500;
    const LONG_PRESS_MOVE_PX = 12;
    const LONG_PRESS_VISIBLE_MS = 2400;
    const LONG_PRESS_CLICK_SUPPRESS_MS = 700;
    const TOOLTIP_SELECTOR = '[data-tooltip], [title]';
    const INTERACTIVE_SELECTOR =
      'a[href], button, input, select, textarea, summary, [role="button"], [role="tab"], [role="switch"], [data-action], [data-lmcp-modal-open], [data-lmcp-modal-close]';
    const TEXT_ENTRY_INPUT_TYPES = new Set([
      'text',
      'search',
      'email',
      'password',
      'url',
      'tel',
      'number',
      'date',
      'datetime-local',
      'time',
      'month',
      'week',
    ]);

    let hoverTimer = null;
    let holdTimer = null;
    let hideTimer = null;
    let gesture = null;
    let lastTarget = null;
    let lastClosedAt = 0;
    let suppressClickUntil = 0;
    let activeTooltipTarget = null;
    let restoreDescribedBy = null;

    function clamp(value, min, max) {
      if (max < min) return min;
      return Math.max(min, Math.min(max, value));
    }

    function isLongPressPointer(ev) {
      const type = ev && ev.pointerType;
      if (type !== 'touch' && type !== 'pen' && type !== 'mouse') return false;
      if (typeof ev.button === 'number' && ev.button !== 0) return false;
      return true;
    }

    function pointerMovedPast(startX, startY, x, y, limit) {
      const dx = x - startX;
      const dy = y - startY;
      return dx * dx + dy * dy > limit * limit;
    }

    function isTextEntry(node) {
      if (!(node instanceof Element)) return false;
      const tag = node.tagName.toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node instanceof HTMLElement && node.isContentEditable) return true;
      if (tag !== 'INPUT') return false;
      const type = String(node.getAttribute('type') || 'text').toLowerCase();
      return TEXT_ENTRY_INPUT_TYPES.has(type);
    }

    function isInteractiveTarget(el) {
      if (!(el instanceof Element)) return false;
      if (el.closest(INTERACTIVE_SELECTOR)) return true;
      const label = el.closest('label');
      if (label && (('control' in label && label.control) || label.querySelector('input, select, textarea, button'))) {
        return true;
      }
      return false;
    }

    function isTruncatedPill(el) {
      return el instanceof Element && el.classList.contains('pill') && el.scrollWidth > el.clientWidth;
    }

    function isWithin(node, ancestor) {
      return Boolean(
        node instanceof Node && ancestor instanceof Node && (node === ancestor || ancestor.contains(node))
      );
    }

    function promoteTitle(el) {
      if (!el || !(el instanceof Element)) return '';
      const explicit = el.getAttribute('data-tooltip');
      if (explicit) {
        if (el.hasAttribute('title')) el.removeAttribute('title');
        return explicit.trim();
      }
      const titleAttr = el.getAttribute('title');
      if (titleAttr) {
        const trimmed = titleAttr.trim();
        if (!trimmed) return '';
        el.setAttribute('data-tooltip', trimmed);
        el.removeAttribute('title');
        if (
          (el.tagName === 'BUTTON' || el.tagName === 'A') &&
          !el.getAttribute('aria-label') &&
          !(el.textContent || '').trim()
        ) {
          el.setAttribute('aria-label', trimmed);
        }
        return trimmed;
      }
      return '';
    }

    function promoteAllTitles(root) {
      const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
      scope.querySelectorAll('[title]').forEach((el) => promoteTitle(el));
    }

    function getTooltipText(el, allowAriaFallback) {
      const promoted = promoteTitle(el);
      if (promoted) return promoted;
      if (!el) return '';
      const truncated = isTruncatedPill(el);
      if (!allowAriaFallback && !truncated) return '';
      const tag = el.tagName.toUpperCase();
      const role = el.getAttribute('role');
      if (
        tag === 'BUTTON' ||
        tag === 'A' ||
        tag === 'LABEL' ||
        tag === 'SUMMARY' ||
        role === 'button' ||
        role === 'switch'
      ) {
        const aria = (el.getAttribute('aria-label') || '').trim();
        if (aria) return aria;
      }
      return (el.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function findTooltipTarget(target, allowFallback, forLongPress) {
      if (!(target instanceof Element)) return null;
      if (forLongPress && (isTextEntry(target) || target.closest('[data-no-long-press="true"]'))) return null;
      const explicit = target.closest(TOOLTIP_SELECTOR);
      if (explicit) {
        if (forLongPress && explicit.getAttribute('data-no-long-press') === 'true') return null;
        return explicit;
      }
      if (allowFallback) {
        const fallback = target.closest('button, .btn, [role="button"], [role="switch"], .pill');
        if (fallback && forLongPress && fallback.getAttribute('data-no-long-press') === 'true') return null;
        return fallback;
      }
      const pill = target.closest('.pill');
      if (pill && isTruncatedPill(pill)) {
        if (forLongPress && pill.getAttribute('data-no-long-press') === 'true') return null;
        return pill;
      }
      return null;
    }

    function getViewport() {
      const vv = window.visualViewport;
      if (vv && typeof vv.width === 'number' && typeof vv.height === 'number') {
        return { width: vv.width, height: vv.height, offsetLeft: vv.offsetLeft || 0, offsetTop: vv.offsetTop || 0 };
      }
      return { width: window.innerWidth || 0, height: window.innerHeight || 0, offsetLeft: 0, offsetTop: 0 };
    }

    function placeTooltip(anchor, tipSize, viewport) {
      const gap = 12;
      const margin = 12;
      const offsetLeft = viewport.offsetLeft || 0;
      const offsetTop = viewport.offsetTop || 0;
      const spaceAbove = anchor.top - offsetTop;
      const spaceBelow = offsetTop + viewport.height - anchor.bottom;
      const needed = tipSize.height + gap + margin;
      let placement = 'center';
      let top = offsetTop + viewport.height - tipSize.height - Math.max(margin, 24);
      if (spaceAbove >= needed || spaceBelow >= needed) {
        if (spaceAbove >= spaceBelow) {
          placement = 'above';
          top = anchor.top - tipSize.height - gap;
        } else {
          placement = 'below';
          top = anchor.bottom + gap;
        }
      }
      top = clamp(top, offsetTop + margin, offsetTop + viewport.height - tipSize.height - margin);
      let left =
        placement === 'center'
          ? offsetLeft + (viewport.width - tipSize.width) / 2
          : anchor.left + anchor.width / 2 - tipSize.width / 2;
      left = clamp(left, offsetLeft + margin, offsetLeft + viewport.width - tipSize.width - margin);
      const anchorCenter = anchor.left + anchor.width / 2;
      const arrow = clamp(anchorCenter - left, 16, Math.max(16, tipSize.width - 16));
      return { left: Math.round(left), top: Math.round(top), placement, arrow: Math.round(arrow) };
    }

    function clearHold() {
      if (holdTimer !== null) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    }

    function clearHide() {
      if (hideTimer !== null) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    }

    function hideTooltip() {
      clearTimeout(hoverTimer);
      hoverTimer = null;
      clearHide();
      if (restoreDescribedBy) {
        restoreDescribedBy();
        restoreDescribedBy = null;
      }
      activeTooltipTarget = null;
      const tip = document.getElementById('lmcp-longpress-tooltip');
      if (!tip) return;
      const wasOpen = tip.classList.contains('show');
      tip.classList.remove('show', 'is-above', 'is-below', 'is-center');
      if (typeof tip.hidePopover === 'function') {
        try {
          tip.hidePopover();
        } catch {}
      }
      if (wasOpen) lastClosedAt = Date.now();
    }

    function showTooltipFor(el, allowAriaFallback) {
      const tip = document.getElementById('lmcp-longpress-tooltip');
      const text = getTooltipText(el, allowAriaFallback);
      if (!tip || !text) return;
      clearHide();
      if (restoreDescribedBy) {
        restoreDescribedBy();
        restoreDescribedBy = null;
      }
      activeTooltipTarget = el;
      const ariaLabel = (el.getAttribute('aria-label') || '').trim();
      if (ariaLabel !== text) {
        const previous = el.getAttribute('aria-describedby');
        el.setAttribute('aria-describedby', 'lmcp-longpress-tooltip');
        restoreDescribedBy = () => {
          if (previous) el.setAttribute('aria-describedby', previous);
          else el.removeAttribute('aria-describedby');
        };
      }
      tip.textContent = text;
      tip.classList.remove('is-above', 'is-below', 'is-center');
      if (typeof tip.showPopover === 'function') {
        try {
          tip.showPopover();
        } catch {}
      }
      tip.classList.add('show');
      const place = placeTooltip(el.getBoundingClientRect(), tip.getBoundingClientRect(), getViewport());
      tip.style.left = place.left + 'px';
      tip.style.top = place.top + 'px';
      tip.style.setProperty('--lmcp-tooltip-arrow', place.arrow + 'px');
      tip.classList.add(
        place.placement === 'above' ? 'is-above' : place.placement === 'below' ? 'is-below' : 'is-center'
      );
    }

    function revealGesture() {
      if (!gesture || gesture.shown) return;
      gesture.shown = true;
      clearHold();
      lastTarget = gesture.target;
      showTooltipFor(gesture.target, gesture.allowFallback);
    }

    function cancelGesture() {
      const shown = Boolean(gesture && gesture.shown);
      clearHold();
      gesture = null;
      if (shown) hideTooltip();
    }

    function finishGesture() {
      const shown = Boolean(gesture && gesture.shown);
      const target = gesture ? gesture.target : null;
      clearHold();
      gesture = null;
      if (!shown || !target) return;
      lastTarget = target;
      suppressClickUntil = Date.now() + LONG_PRESS_CLICK_SUPPRESS_MS;
      clearHide();
      hideTimer = setTimeout(hideTooltip, LONG_PRESS_VISIBLE_MS);
    }

    promoteAllTitles(document);
    window.addEventListener('lmcp:view-refreshed', () => {
      promoteAllTitles(document);
      if (activeTooltipTarget && !activeTooltipTarget.isConnected) {
        cancelGesture();
        hideTooltip();
      }
    });

    // Desktop hover (220ms delay, 0ms warm-start when scrubbing toolbars)
    document.addEventListener('pointerover', (ev) => {
      if (ev.pointerType === 'touch') return;
      const tip = document.getElementById('lmcp-longpress-tooltip');
      if (tip && isWithin(ev.target, tip)) {
        clearHide();
        return;
      }
      const target = findTooltipTarget(ev.target, false, false);
      if (!target) return;
      promoteTitle(target);
      clearTimeout(hoverTimer);
      clearHide();
      const delay = Date.now() - lastClosedAt < 300 ? 0 : 220;
      hoverTimer = setTimeout(() => {
        hoverTimer = null;
        showTooltipFor(target, false);
      }, delay);
    });

    document.addEventListener('pointerout', (ev) => {
      if (ev.pointerType === 'touch') return;
      const target = findTooltipTarget(ev.target, false, false);
      if (!target) return;
      const rel = ev.relatedTarget instanceof Node ? ev.relatedTarget : null;
      const tip = document.getElementById('lmcp-longpress-tooltip');
      if (rel && (target.contains(rel) || (tip && tip.contains(rel)))) return;
      clearTimeout(hoverTimer);
      hoverTimer = null;
      clearHide();
      hideTimer = setTimeout(hideTooltip, 120);
    });

    // Keyboard focus
    document.addEventListener('focusin', (ev) => {
      const target = findTooltipTarget(ev.target, false, false);
      if (target) showTooltipFor(target, false);
    });
    document.addEventListener('focusout', (ev) => {
      const target = findTooltipTarget(ev.target, false, false);
      if (target) hideTooltip();
    });

    // Long-press (500ms, touch/pen/mouse) & click toggle on non-interactive titled elements
    document.addEventListener('pointerdown', (ev) => {
      if (!isLongPressPointer(ev)) return;
      const tip = document.getElementById('lmcp-longpress-tooltip');
      if (tip && isWithin(ev.target, tip)) return;
      if (gesture && ev.pointerId !== gesture.id) {
        cancelGesture();
        return;
      }
      suppressClickUntil = 0;
      const allowFallback = ev.pointerType === 'touch';
      const target = findTooltipTarget(ev.target, allowFallback, true);
      if (!target) {
        if (activeTooltipTarget) hideTooltip();
        return;
      }
      promoteTitle(target);
      if (ev.pointerType !== 'touch' && !isInteractiveTarget(target)) {
        if (activeTooltipTarget === target) hideTooltip();
        else showTooltipFor(target, false);
        return;
      }
      if (activeTooltipTarget && activeTooltipTarget !== target) hideTooltip();
      gesture = {
        id: ev.pointerId,
        target,
        allowFallback,
        x: ev.clientX,
        y: ev.clientY,
        shown: false,
      };
      clearHold();
      holdTimer = setTimeout(revealGesture, LONG_PRESS_MS);
    });

    document.addEventListener('pointermove', (ev) => {
      if (!gesture || ev.pointerId !== gesture.id) return;
      if (pointerMovedPast(gesture.x, gesture.y, ev.clientX, ev.clientY, LONG_PRESS_MOVE_PX)) {
        cancelGesture();
      }
    });

    document.addEventListener('pointerup', (ev) => {
      if (!gesture || ev.pointerId !== gesture.id) return;
      finishGesture();
    });

    document.addEventListener('pointercancel', (ev) => {
      if (gesture && ev.pointerId !== null && ev.pointerId !== undefined && ev.pointerId !== gesture.id) return;
      cancelGesture();
    });

    document.addEventListener('contextmenu', (ev) => {
      if (!gesture || !isWithin(ev.target, gesture.target)) return;
      ev.preventDefault();
      revealGesture();
    });

    document.addEventListener(
      'scroll',
      () => {
        cancelGesture();
        hideTooltip();
      },
      true
    );

    window.addEventListener('resize', () => {
      if (!activeTooltipTarget) return;
      const tip = document.getElementById('lmcp-longpress-tooltip');
      if (!tip || !tip.classList.contains('show')) return;
      const place = placeTooltip(
        activeTooltipTarget.getBoundingClientRect(),
        tip.getBoundingClientRect(),
        getViewport()
      );
      tip.style.left = place.left + 'px';
      tip.style.top = place.top + 'px';
      tip.style.setProperty('--lmcp-tooltip-arrow', place.arrow + 'px');
      tip.classList.remove('is-above', 'is-below', 'is-center');
      tip.classList.add(
        place.placement === 'above' ? 'is-above' : place.placement === 'below' ? 'is-below' : 'is-center'
      );
    });

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        cancelGesture();
        hideTooltip();
      }
    });

    document.addEventListener(
      'click',
      (ev) => {
        if (ev.detail === 0) return;
        const holdingShown = Boolean(gesture && gesture.shown && isWithin(ev.target, gesture.target));
        const recent = Date.now() <= suppressClickUntil && Boolean(lastTarget) && isWithin(ev.target, lastTarget);
        if (!holdingShown && !recent) return;
        suppressClickUntil = 0;
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
      },
      true
    );
  })();

  const __shellCfg = (() => {
    try {
      const el = document.getElementById('lmcp-shell-config');
      return el && el.textContent ? JSON.parse(el.textContent) : {};
    } catch {
      return {};
    }
  })();
  const shellCanRunMaintenance = __shellCfg.canRunMaintenance !== false;
  let pendingApprovals = [];
  let activeGrants = [];
  let pendingOAuth = [];
  let startupDiagnostics = [];
  let updateStatus = null;
  let updateReconnectTimer = null;

  window.lmcpPollUntilRestarted = function (opts) {
    const cfg = opts && typeof opts === 'object' ? opts : {};
    const prevVersion = cfg.prevVersion || null;
    const prevStartedAt = cfg.prevStartedAt || null;
    const maxAttempts = typeof cfg.maxAttempts === 'number' && cfg.maxAttempts > 0 ? cfg.maxAttempts : 120;
    const intervalMs = typeof cfg.intervalMs === 'number' && cfg.intervalMs > 0 ? cfg.intervalMs : 1500;
    const onTimeout = typeof cfg.onTimeout === 'function' ? cfg.onTimeout : null;
    const onRestarted = typeof cfg.onRestarted === 'function' ? cfg.onRestarted : () => window.location.reload();
    if (updateReconnectTimer) {
      clearTimeout(updateReconnectTimer);
      updateReconnectTimer = null;
    }
    let sawOffline = false;
    let attempts = 0;
    let stopped = false;

    const scheduleNext = () => {
      if (stopped) return;
      updateReconnectTimer = setTimeout(pollOnce, intervalMs);
    };

    const pollOnce = async () => {
      if (stopped) return;
      attempts += 1;
      if (attempts > maxAttempts) {
        stopped = true;
        updateReconnectTimer = null;
        if (onTimeout) onTimeout();
        if (typeof window.showToast === 'function') {
          window.showToast('Update is taking longer than expected. Refresh manually or inspect the update log.', {
            type: 'warn',
          });
        }
        return;
      }
      try {
        const fetchOpts = { cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          fetchOpts.signal = AbortSignal.timeout(4000);
        }
        const probe = await fetch('/api/status', fetchOpts);
        if (probe.ok) {
          const st = await probe.json().catch(() => null);
          const nextVersion = st && st.update && st.update.currentVersion ? st.update.currentVersion : null;
          const nextStartedAt = st && st.startedAt ? st.startedAt : null;
          const versionChanged = Boolean(prevVersion && nextVersion && nextVersion !== prevVersion);
          const startedAtChanged = Boolean(prevStartedAt && nextStartedAt && nextStartedAt !== prevStartedAt);
          if (sawOffline || versionChanged || startedAtChanged) {
            stopped = true;
            updateReconnectTimer = null;
            onRestarted(st);
            return;
          }
        }
      } catch {
        sawOffline = true;
      }
      scheduleNext();
    };

    scheduleNext();
    return () => {
      stopped = true;
      if (updateReconnectTimer) {
        clearTimeout(updateReconnectTimer);
        updateReconnectTimer = null;
      }
    };
  };

  function renderGlobalUpdateBanner() {
    const box = document.getElementById('global-update-banner');
    const dot = document.getElementById('shell-update-dot');
    const avail = Boolean(updateStatus && updateStatus.updateAvailable && updateStatus.latestVersion);
    if (dot) dot.classList.toggle('hidden', !avail);
    if (!box) return;
    if (
      !avail ||
      (updateStatus.dismissedUpdateVersion && updateStatus.dismissedUpdateVersion === updateStatus.latestVersion)
    ) {
      box.classList.remove('show');
      box.replaceChildren();
      return;
    }
    box.classList.add('show');
    const rawRelUrl =
      updateStatus.release && typeof updateStatus.release.releaseUrl === 'string'
        ? updateStatus.release.releaseUrl
        : '';
    const safeRelUrl = rawRelUrl.toLowerCase().startsWith('https://') ? rawRelUrl : '';
    const updating = Boolean(updateStatus.updating);
    const relNotesBtn = safeRelUrl
      ? '<a class="btn" href="' +
        window.escapeHtml(safeRelUrl) +
        '" target="_blank" rel="noopener noreferrer">Release Notes</a>'
      : '';
    const lockAttrs = shellCanRunMaintenance
      ? ''
      : ' disabled data-loopback-locked="true" data-tooltip="Applying updates requires loopback or enabled LAN access."';
    box.innerHTML =
      '<div class="row banner-row">' +
      '<span><strong>Update available:</strong> Local MCP v' +
      window.escapeHtml(updateStatus.latestVersion) +
      ' (installed v' +
      window.escapeHtml(updateStatus.currentVersion || '') +
      ')</span>' +
      '<div class="row">' +
      relNotesBtn +
      '<a class="btn" href="/hub?tab=system">Details</a>' +
      '<button type="button" class="btn primary" data-global-update="apply"' +
      (updating ? ' disabled' : lockAttrs) +
      '>' +
      (updating ? 'Updating…' : 'Update Now') +
      '</button>' +
      '<button type="button" class="btn" data-global-update="dismiss" data-update-version="' +
      window.escapeHtml(updateStatus.latestVersion) +
      '">Dismiss</button>' +
      '</div></div>';
  }

  window.lmcpApplyUpdate = async function (triggerBtn) {
    if (
      !shellCanRunMaintenance ||
      (triggerBtn instanceof HTMLElement && triggerBtn.getAttribute('data-loopback-locked') === 'true')
    ) {
      if (typeof window.showToast === 'function') {
        window.showToast('Applying updates requires loopback or enabled LAN access.', { type: 'warn' });
      }
      return;
    }
    if (triggerBtn instanceof HTMLButtonElement) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'Updating…';
    }
    const prevVersion = (updateStatus && updateStatus.currentVersion) || null;
    let prevStartedAt = null;
    try {
      const stOpts = { cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        stOpts.signal = AbortSignal.timeout(4000);
      }
      const stRes = await fetch('/api/status', stOpts);
      if (stRes.ok) {
        const st = await stRes.json().catch(() => null);
        prevStartedAt = st && st.startedAt ? st.startedAt : null;
      }
    } catch {}
    try {
      const res = await window.lmcpPostJson('/api/update/apply', {});
      const msg = (res && res.message) || 'Updating and restarting Local MCP…';
      window.showToast(msg);
      const box = document.getElementById('global-update-banner');
      if (box) {
        box.classList.add('show');
        box.innerHTML =
          '<div class="row banner-row"><span>' +
          window.escapeHtml(msg) +
          ' Waiting for Local MCP to come back online…</span></div>';
      }
      window.lmcpPollUntilRestarted({
        prevVersion,
        prevStartedAt: prevStartedAt || (res && res.startedAt ? res.startedAt : null),
        onTimeout: () => {
          if (triggerBtn instanceof HTMLButtonElement) {
            triggerBtn.disabled = !shellCanRunMaintenance;
            triggerBtn.textContent = 'Update Now';
          }
        },
      });
    } catch (err) {
      window.showToast('Update error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      if (triggerBtn instanceof HTMLButtonElement) {
        triggerBtn.disabled = !shellCanRunMaintenance;
        triggerBtn.textContent = 'Update Now';
      }
    }
  };

  function renderGlobalDiagnosticsBanner() {
    const box = document.getElementById('global-diagnostics-banner');
    if (!box) return;
    if (!Array.isArray(startupDiagnostics) || startupDiagnostics.length === 0) {
      box.classList.remove('show', 'diag-degraded', 'diag-warning', 'diag-repaired');
      box.replaceChildren();
      return;
    }
    const hasDegraded = startupDiagnostics.some((d) => d && d.severity === 'degraded');
    const hasWarning = startupDiagnostics.some((d) => d && d.severity === 'warning');
    box.classList.remove('diag-degraded', 'diag-warning', 'diag-repaired');
    box.classList.add('show', hasDegraded ? 'diag-degraded' : hasWarning ? 'diag-warning' : 'diag-repaired');
    const title = hasDegraded
      ? 'System Diagnostics — Action Needed (' + startupDiagnostics.length + ')'
      : hasWarning
        ? 'System Diagnostics — Warnings (' + startupDiagnostics.length + ')'
        : 'System Diagnostics — Auto-Repaired (' + startupDiagnostics.length + ')';
    const itemsHtml = startupDiagnostics
      .map((d) => {
        const sev = String((d && d.severity) || 'warning');
        const pillCls = sev === 'degraded' ? 'err' : sev === 'repaired' ? 'ok' : 'warn';
        const comp = window.escapeHtml((d && d.component) || 'system');
        const msg = window.escapeHtml((d && d.message) || '');
        const actionHtml =
          d && d.repairAction ? '<div class="diag-action muted">' + window.escapeHtml(d.repairAction) + '</div>' : '';
        return (
          '<div class="banner-row diag-item">' +
          '<div class="diag-item-main">' +
          '<span class="pill ' +
          pillCls +
          '">' +
          window.escapeHtml(sev.toUpperCase()) +
          '</span> ' +
          '<strong class="mono">' +
          comp +
          '</strong> ' +
          '<span>' +
          msg +
          '</span>' +
          actionHtml +
          '</div></div>'
        );
      })
      .join('');
    box.innerHTML =
      '<div class="row diag-header">' +
      '<h2 class="diag-title">' +
      window.escapeHtml(title) +
      '</h2>' +
      '<div class="row">' +
      '<button type="button" class="btn ' +
      (hasDegraded || hasWarning ? 'warn' : 'primary') +
      '" data-global-diagnostics="repair" data-tooltip="Re-check services and connection and attempt automatic fixes.">Run Self-Repair</button>' +
      '<button type="button" class="btn" data-global-diagnostics="dismiss" data-tooltip="Dismiss current startup notices.">Dismiss</button>' +
      '</div></div>' +
      itemsHtml;
  }

  function renderGlobalOAuthBanner() {
    const box = document.getElementById('global-oauth-banner');
    if (!box) return;
    if (!Array.isArray(pendingOAuth) || pendingOAuth.length === 0) {
      box.classList.remove('show');
      box.replaceChildren();
      return;
    }
    box.classList.add('show');
    box.innerHTML =
      '<h2 class="text-accent">Pending Sign-In Requests (' +
      pendingOAuth.length +
      ')</h2>' +
      pendingOAuth
        .map((p) => {
          const reqId = window.escapeHtml(p.requestId);
          const scopes = (p.requestedScopes || [])
            .map(
              (s) =>
                '<label class="pill cursor-pointer"><span class="switch switch-sm"><input type="checkbox" role="switch" class="oauth-scope-cb w-auto" data-request-id="' +
                reqId +
                '" value="' +
                window.escapeHtml(s) +
                '" checked /><span class="slider"></span></span> ' +
                window.escapeHtml(s) +
                '</label>'
            )
            .join(' ');
          return (
            '<div class="row banner-row">' +
            '<div><strong>' +
            window.escapeHtml(p.clientName) +
            '</strong> <span class="pill info mono">' +
            window.escapeHtml(p.userCode) +
            '</span><div class="row mt-6">' +
            scopes +
            '</div></div>' +
            '<div class="row">' +
            '<button type="button" class="btn primary" data-global-oauth="approve" data-request-id="' +
            reqId +
            '">Approve</button>' +
            '<button type="button" class="btn danger" data-global-oauth="deny" data-request-id="' +
            reqId +
            '">Deny</button>' +
            '</div></div>'
          );
        })
        .join('');
  }

  function renderGlobalApprovalBanner() {
    const box = document.getElementById('global-approval-banner');
    if (!box) return;
    const hasPending = Array.isArray(pendingApprovals) && pendingApprovals.length > 0;
    const hasGrants = Array.isArray(activeGrants) && activeGrants.length > 0;
    if (!hasPending && !hasGrants) {
      box.classList.remove('show');
      box.replaceChildren();
      return;
    }
    box.classList.add('show');
    let html = '';
    if (hasPending) {
      html +=
        '<h2 class="text-amber">Pending Tool Approvals (' +
        pendingApprovals.length +
        ')</h2>' +
        pendingApprovals
          .map((a) => {
            const id = window.escapeHtml(a.id);
            const elevatedBadge =
              a.elevated || a.badge
                ? ' <span class="pill err">' + window.escapeHtml(a.badge || 'ADMINISTRATOR') + '</span>'
                : '';
            const scopeBadge = a.scopeKey
              ? ' <span class="pill mono">' + window.escapeHtml(a.scopeKey) + '</span>'
              : '';
            const grantBtn =
              a.grantable !== false
                ? '<button type="button" class="btn" data-global-approval="approve-15m" data-approval-id="' +
                  id +
                  '" data-tooltip="Approve now and auto-approve matching calls in this scope for 15 minutes.">Approve 15m</button>'
                : '';
            const previewLabel = a.preview && a.preview.kind === 'diff' ? 'Inspect Diff' : 'Preview';
            const previewBtn = a.preview
              ? '<button type="button" class="btn" data-global-approval="preview" data-approval-id="' +
                id +
                '" aria-label="' +
                window.escapeHtml(previewLabel + ' for ' + String(a.toolName || id)) +
                '">' +
                previewLabel +
                '</button>'
              : '';
            return (
              '<div class="row banner-row">' +
              '<div><strong class="mono">' +
              window.escapeHtml(a.toolName) +
              '</strong>' +
              elevatedBadge +
              scopeBadge +
              ' <span class="muted">' +
              window.escapeHtml(a.argsSummary || a.reason || '') +
              '</span></div>' +
              '<div class="row">' +
              previewBtn +
              '<button type="button" class="btn primary" data-global-approval="approve" data-approval-id="' +
              id +
              '">Approve</button>' +
              grantBtn +
              '<button type="button" class="btn danger" data-global-approval="deny" data-approval-id="' +
              id +
              '">Deny</button>' +
              '</div></div>'
            );
          })
          .join('');
    }
    if (hasGrants) {
      html +=
        '<div class="section-head' +
        (hasPending ? ' mt-10' : '') +
        '">' +
        '<h2 class="text-accent">Active Approval Grants (' +
        activeGrants.length +
        ')</h2>' +
        '<button type="button" class="btn danger" data-global-grants-revoke-all="1">Revoke All</button>' +
        '</div>' +
        activeGrants
          .map((g) => {
            const gid = window.escapeHtml(g.id);
            const mins = Math.max(1, Math.ceil(Number(g.remainingMs || 0) / 60000));
            const usesLabel = g.maxUses ? g.uses + '/' + g.maxUses + ' uses' : g.uses + ' uses';
            return (
              '<div class="row banner-row">' +
              '<div><strong class="mono">' +
              window.escapeHtml(g.toolName) +
              '</strong> <span class="pill mono">' +
              window.escapeHtml(g.scopeKey || '') +
              '</span> <span class="muted">' +
              mins +
              'm left • ' +
              usesLabel +
              '</span></div>' +
              '<div class="row">' +
              '<button type="button" class="btn danger" data-global-grant-revoke="' +
              gid +
              '">Revoke</button>' +
              '</div></div>'
            );
          })
          .join('');
    }
    box.innerHTML = html;
  }

  document.addEventListener('click', async (ev) => {
    const target =
      ev.target instanceof Element
        ? ev.target.closest(
            '[data-global-oauth],[data-global-approval],[data-global-grant-revoke],[data-global-grants-revoke-all],[data-global-diagnostics],[data-global-update],[data-copy-text]'
          )
        : null;
    if (!target) return;
    const updateAction = target.getAttribute('data-global-update');
    if (updateAction) {
      if (updateAction === 'apply') {
        await window.lmcpApplyUpdate(target);
        return;
      }
      if (updateAction === 'dismiss') {
        const ver = target.getAttribute('data-update-version') || (updateStatus && updateStatus.latestVersion) || null;
        if (target instanceof HTMLButtonElement) target.disabled = true;
        try {
          updateStatus = await window.lmcpPostJson('/api/update/dismiss', { version: ver });
          bannerSeq += 1;
          renderGlobalUpdateBanner();
          window.showToast('Update notice dismissed');
        } catch (err) {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
        return;
      }
    }
    const diagAction = target.getAttribute('data-global-diagnostics');
    if (diagAction) {
      if (diagAction === 'repair') {
        if (typeof window.lmcpRunSelfRepair === 'function') {
          await window.lmcpRunSelfRepair({
            endpoint: '/api/self-repair',
            title: 'System Self-Repair',
            triggerBtn: target,
            onComplete: (res) => {
              if (res && Array.isArray(res.diagnostics)) {
                bannerSeq += 1;
                startupDiagnostics = res.diagnostics;
                renderGlobalDiagnosticsBanner();
              }
              refreshGlobalBanners();
              window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
            },
          });
        }
        return;
      }
      if (target instanceof HTMLButtonElement) target.disabled = true;
      try {
        if (diagAction === 'dismiss') {
          await window.lmcpPostJson('/api/diagnostics/dismiss', {});
          bannerSeq += 1;
          startupDiagnostics = [];
          renderGlobalDiagnosticsBanner();
          window.showToast('Diagnostics dismissed');
        }
      } catch (err) {
        window.showToast('Error: ' + err.message, { type: 'error' });
      } finally {
        if (target instanceof HTMLButtonElement) target.disabled = false;
      }
      return;
    }
    const oauthAction = target.getAttribute('data-global-oauth');
    if (oauthAction) {
      const requestId = target.getAttribute('data-request-id') || '';
      const approve = oauthAction === 'approve';
      const grantedScopes = Array.from(
        document.querySelectorAll('.oauth-scope-cb[data-request-id="' + CSS.escape(requestId) + '"]:checked')
      ).map((el) => el.value);
      if (target instanceof HTMLButtonElement) target.disabled = true;
      try {
        await window.lmcpPostJson('/api/oauth/pending/' + encodeURIComponent(requestId), {
          approve,
          grantedScopes: approve ? grantedScopes : undefined,
        });
        bannerSeq += 1;
        pendingOAuth = pendingOAuth.filter((p) => p.requestId !== requestId);
        renderGlobalOAuthBanner();
        window.showToast(approve ? 'OAuth approved' : 'OAuth denied');
      } catch (err) {
        window.showToast('Error: ' + err.message, { type: 'error' });
      } finally {
        if (target instanceof HTMLButtonElement) target.disabled = false;
      }
      return;
    }
    const copyBtn = target.closest ? target.closest('[data-copy-text]') : null;
    if (copyBtn) {
      const textToCopy = copyBtn.getAttribute('data-copy-text') || '';
      if (textToCopy) {
        await window.lmcpCopyWithToast(textToCopy);
      }
      return;
    }
    const approvalAction = target.getAttribute('data-global-approval');
    if (approvalAction) {
      const approvalId = target.getAttribute('data-approval-id') || '';
      if (approvalAction === 'preview') {
        const item = pendingApprovals.find((a) => a.id === approvalId);
        if (item && typeof window.lmcpOpenApprovalPreview === 'function') {
          window.lmcpOpenApprovalPreview(item);
        }
        return;
      }
      const approve = approvalAction === 'approve' || approvalAction === 'approve-15m';
      const payload =
        approvalAction === 'approve-15m' ? { approved: true, grantDurationMs: 900000 } : { approved: approve };
      if (target instanceof HTMLButtonElement) target.disabled = true;
      try {
        const res = await window.lmcpPostJson('/api/approvals/' + encodeURIComponent(approvalId) + '/decide', payload);
        bannerSeq += 1;
        pendingApprovals = pendingApprovals.filter((a) => a.id !== approvalId);
        if (res && res.status && Array.isArray(res.status.approvalGrants)) {
          activeGrants = res.status.approvalGrants;
        }
        if (activePreviewApprovalId && activePreviewApprovalId === approvalId) {
          closeApprovalPreview();
        }
        renderGlobalApprovalBanner();
        window.showToast(
          approvalAction === 'approve-15m' ? 'Tool approved (15m grant)' : approve ? 'Tool approved' : 'Tool denied'
        );
      } catch (err) {
        window.showToast('Error: ' + err.message, { type: 'error' });
      } finally {
        if (target instanceof HTMLButtonElement) target.disabled = false;
      }
      return;
    }
    const revokeGrantId = target.getAttribute('data-global-grant-revoke');
    if (revokeGrantId) {
      if (target instanceof HTMLButtonElement) target.disabled = true;
      try {
        const res = await window.lmcpPostJson(
          '/api/approvals/grants/' + encodeURIComponent(revokeGrantId) + '/revoke',
          {}
        );
        bannerSeq += 1;
        activeGrants =
          res && res.status && Array.isArray(res.status.approvalGrants)
            ? res.status.approvalGrants
            : activeGrants.filter((g) => g.id !== revokeGrantId);
        renderGlobalApprovalBanner();
        window.showToast('Approval grant revoked');
      } catch (err) {
        window.showToast('Error: ' + err.message, { type: 'error' });
      } finally {
        if (target instanceof HTMLButtonElement) target.disabled = false;
      }
      return;
    }
    if (target.getAttribute('data-global-grants-revoke-all')) {
      const confirmed =
        typeof window.lmcpConfirm === 'function'
          ? await window.lmcpConfirm({
              title: 'Revoke All Approval Grants?',
              message: 'Future matching tool calls will require approval again.',
              confirmLabel: 'Revoke All',
              danger: true,
            })
          : true;
      if (!confirmed) return;
      if (target instanceof HTMLButtonElement) target.disabled = true;
      try {
        await window.lmcpPostJson('/api/approvals/grants/revoke-all', {});
        bannerSeq += 1;
        activeGrants = [];
        renderGlobalApprovalBanner();
        window.showToast('All approval grants revoked');
      } catch (err) {
        window.showToast('Error: ' + err.message, { type: 'error' });
      } finally {
        if (target instanceof HTMLButtonElement) target.disabled = false;
      }
    }
  });

  function safeParse(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  let bannerSeq = 0;
  function refreshGlobalBanners() {
    const reqSeq = ++bannerSeq;
    fetch('/api/shared/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || reqSeq !== bannerSeq) return;
        if (Array.isArray(data.pendingOAuth)) {
          pendingOAuth = data.pendingOAuth;
          renderGlobalOAuthBanner();
        }
        if (Array.isArray(data.diagnostics)) {
          startupDiagnostics = data.diagnostics;
          renderGlobalDiagnosticsBanner();
        }
      })
      .catch(() => {});
    fetch('/api/update/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || reqSeq !== bannerSeq) return;
        updateStatus = data;
        renderGlobalUpdateBanner();
        window.dispatchEvent(new CustomEvent('lmcp:update-status', { detail: data }));
      })
      .catch(() => {});
    fetch('/api/approvals')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || reqSeq !== bannerSeq) return;
        if (Array.isArray(data.pending)) {
          pendingApprovals = data.pending;
        }
        if (Array.isArray(data.grants)) {
          activeGrants = data.grants;
        }
        renderGlobalApprovalBanner();
      })
      .catch(() => {});
  }

  window.__lmcpGetPendingApprovals = function () {
    return Array.isArray(pendingApprovals) ? pendingApprovals : [];
  };
  window.__lmcpRefreshApprovals = function () {
    refreshGlobalBanners();
  };

  refreshGlobalBanners();

  const resumeBannerBtn = document.getElementById('btn-global-resume');
  if (resumeBannerBtn) {
    resumeBannerBtn.addEventListener('click', async () => {
      resumeBannerBtn.disabled = true;
      try {
        await window.lmcpPostJson('/api/pause', { paused: false });
        document.getElementById('global-paused-banner')?.classList.remove('show');
        window.showToast('Local MCP started');
      } catch (err) {
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        resumeBannerBtn.disabled = false;
      }
    });
  }

  if (typeof EventSource !== 'undefined') {
    const pill = document.getElementById('shell-sse-pill');
    const label = document.getElementById('shell-sse-label');
    /** @type {EventSource | null} */
    let activeEs = null;
    let pageUnloading = false;
    let hasOpenedOnce = false;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };
    const scheduleReconnect = () => {
      if (pageUnloading || reconnectTimer !== null) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (pill) pill.className = 'pill sse-pill warn';
        if (label) label.textContent = 'Offline';
        return;
      }
      const base = Math.min(30000, 1000 * Math.pow(2, reconnectAttempt));
      reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
      const jitter = Math.floor(Math.random() * 500);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!pageUnloading) connectEventSource();
      }, base + jitter);
    };
    const closeEventSource = () => {
      pageUnloading = true;
      clearReconnectTimer();
      if (activeEs) {
        try {
          activeEs.close();
        } catch {}
        activeEs = null;
      }
    };
    const connectEventSource = () => {
      clearReconnectTimer();
      if (activeEs) {
        try {
          activeEs.close();
        } catch {}
        activeEs = null;
      }
      pageUnloading = false;
      const es = new EventSource('/api/events');
      activeEs = es;
      es.onopen = () => {
        reconnectAttempt = 0;
        clearReconnectTimer();
        if (pill) pill.className = 'pill sse-pill ok';
        if (label) label.textContent = 'Live';
        if (hasOpenedOnce) {
          refreshGlobalBanners();
          window.dispatchEvent(new CustomEvent('lmcp:reconnected'));
        }
        hasOpenedOnce = true;
      };
      es.onerror = () => {
        if (pageUnloading) return;
        if (pill) pill.className = 'pill sse-pill warn';
        if (label)
          label.textContent =
            typeof navigator !== 'undefined' && navigator.onLine === false ? 'Offline' : 'Reconnecting';
        if (es.readyState === EventSource.CLOSED) {
          try {
            es.close();
          } catch {}
          if (activeEs === es) activeEs = null;
          scheduleReconnect();
        }
      };
      es.addEventListener('state', (ev) => {
        const detail = safeParse(ev.data);
        if (!detail) return;
        bannerSeq += 1;
        if (detail.proxy && typeof detail.proxy.paused === 'boolean') {
          document.getElementById('global-paused-banner')?.classList.toggle('show', detail.proxy.paused);
        }
        if (Array.isArray(detail.pendingOAuth)) {
          pendingOAuth = detail.pendingOAuth;
          renderGlobalOAuthBanner();
        }
        if (Array.isArray(detail.approvals)) {
          pendingApprovals = detail.approvals;
        }
        if (Array.isArray(detail.approvalGrants)) {
          activeGrants = detail.approvalGrants;
        }
        if (Array.isArray(detail.approvals) || Array.isArray(detail.approvalGrants)) {
          renderGlobalApprovalBanner();
          window.dispatchEvent(new CustomEvent('lmcp:approvals-updated'));
        }
        if (Array.isArray(detail.diagnostics)) {
          startupDiagnostics = detail.diagnostics;
          renderGlobalDiagnosticsBanner();
        }
        if (detail.update && typeof detail.update === 'object') {
          updateStatus = detail.update;
          renderGlobalUpdateBanner();
          window.dispatchEvent(new CustomEvent('lmcp:update-status', { detail: detail.update }));
        }
        if (Array.isArray(detail.services)) {
          const paused = Boolean(detail.proxy && detail.proxy.paused);
          detail.services.forEach((svc) => {
            if (!svc || !svc.id) return;
            const badgeEl = document.querySelector('[data-nav-badge="' + CSS.escape(svc.id) + '"]');
            if (!badgeEl) return;
            const enabled = svc.enabled !== false;
            const rawState = String(svc.state || 'running').toUpperCase();
            const isReadOnly = Boolean(svc.details && svc.details.readOnly);
            const statusText = paused
              ? 'STOPPED'
              : !enabled
                ? 'DISABLED'
                : rawState === 'NOT_INSTALLED'
                  ? 'NOT INSTALLED'
                  : rawState === 'RUNNING' && isReadOnly
                    ? 'READ-ONLY'
                    : rawState.replace(/_/g, ' ');
            const pillClass =
              paused || !enabled
                ? 'warn'
                : rawState === 'ERROR'
                  ? 'err'
                  : rawState === 'RUNNING' && !isReadOnly
                    ? 'ok'
                    : 'warn';
            const dotClass =
              pillClass === 'ok'
                ? 'dot-ok'
                : pillClass === 'warn'
                  ? 'dot-warn'
                  : pillClass === 'err'
                    ? 'dot-err'
                    : 'dot-muted';
            const showTextTag = !/^(RUNNING|ACTIVE)$/i.test(statusText);
            const svcLabel = String(svc.name || svc.label || svc.id || '');
            badgeEl.className = 'nav-status-wrap';
            badgeEl.setAttribute('data-tooltip', svcLabel + ': ' + statusText);
            badgeEl.innerHTML =
              '<span class="nav-status-dot ' +
              dotClass +
              '" aria-hidden="true"></span>' +
              (showTextTag
                ? '<span class="nav-status-tag ' + pillClass + '">' + window.escapeHtml(statusText) + '</span>'
                : '<span class="visually-hidden"> (' + window.escapeHtml(statusText) + ')</span>');
          });
        }
        window.dispatchEvent(new CustomEvent('lmcp:state', { detail }));
      });
      es.addEventListener('entry', (ev) => {
        const detail = safeParse(ev.data);
        if (detail) window.dispatchEvent(new CustomEvent('lmcp:entry', { detail }));
      });
      es.addEventListener('screenshot', (ev) => {
        const detail = safeParse(ev.data);
        if (detail) window.dispatchEvent(new CustomEvent('lmcp:screenshot', { detail }));
      });
      es.addEventListener('screenshots_cleared', (ev) => {
        const detail = safeParse(ev.data) || {};
        window.dispatchEvent(new CustomEvent('lmcp:screenshots-cleared', { detail }));
      });
      es.addEventListener('cleared', () => {
        window.dispatchEvent(new CustomEvent('lmcp:cleared'));
      });
      es.addEventListener('approval_requested', (ev) => {
        const item = safeParse(ev.data);
        if (!item) return;
        bannerSeq += 1;
        pendingApprovals = [item, ...pendingApprovals.filter((a) => a.id !== item.id)];
        renderGlobalApprovalBanner();
        window.showToast('Approval requested: ' + (item.toolName || 'tool'));
        window.dispatchEvent(new CustomEvent('lmcp:approval_requested', { detail: item }));
      });
      es.addEventListener('approval_resolved', (ev) => {
        const item = safeParse(ev.data);
        if (!item) return;
        bannerSeq += 1;
        pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
        renderGlobalApprovalBanner();
        if (activePreviewApprovalId && item.id === activePreviewApprovalId) {
          closeApprovalPreview();
        }
        window.dispatchEvent(new CustomEvent('lmcp:approval_resolved', { detail: item }));
      });
      es.addEventListener('meshcentral_status', (ev) => {
        const detail = safeParse(ev.data);
        if (detail) window.dispatchEvent(new CustomEvent('lmcp:meshcentral-status', { detail }));
      });
      es.addEventListener('db_status', (ev) => {
        const detail = safeParse(ev.data);
        if (detail) window.dispatchEvent(new CustomEvent('lmcp:db-status', { detail }));
      });
      es.addEventListener('remote_shares_changed', (ev) => {
        const detail = safeParse(ev.data) || {};
        window.dispatchEvent(new CustomEvent('lmcp:remote-shares-changed', { detail }));
      });
      es.addEventListener('remote_devices_changed', (ev) => {
        const detail = safeParse(ev.data) || {};
        window.dispatchEvent(new CustomEvent('lmcp:remote-devices-changed', { detail }));
      });
    };
    connectEventSource();
    window.addEventListener('pagehide', closeEventSource);
    window.addEventListener('beforeunload', closeEventSource);
    window.addEventListener('pageshow', (ev) => {
      if (ev.persisted && !activeEs) {
        connectEventSource();
      }
    });
    window.addEventListener('online', () => {
      if (pageUnloading) return;
      reconnectAttempt = 0;
      if (!activeEs || activeEs.readyState === EventSource.CLOSED) {
        connectEventSource();
      }
    });
    window.addEventListener('offline', () => {
      clearReconnectTimer();
      if (pill) pill.className = 'pill sse-pill warn';
      if (label) label.textContent = 'Offline';
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !pageUnloading) {
        if (!activeEs || activeEs.readyState === EventSource.CLOSED) {
          reconnectAttempt = 0;
          connectEventSource();
        }
      }
    });
  }

  let activePreviewApprovalId = null;
  let activePreviewItem = null;
  let activeDiffMode = 'split';

  // Non-overlapping linear pattern for escaped HTML strings (supports entities like &amp;/&lt;/&gt; inside quotes)
  const CODE_TOKEN_RE =
    /(&quot;(?:\\.|&(?!quot;)|[^\\&])*?&quot;|&#39;(?:\\.|&(?!#39;)|[^\\&])*?&#39;|`[^`]*?`)|\b(const|let|var|function|return|async|await|import|export|from|class|extends|if|else|for|while|switch|case|try|catch|finally|throw|new|typeof|instanceof|true|false|null|undefined|SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|GROUP|ORDER|BY|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|ALTER|DROP|WITH|AS|AND|OR|NOT|IN|IS|EXPLAIN|PRAGMA|BEGIN|COMMIT|ROLLBACK|def|elif|pass|lambda|None|True|False)\b|\b(\d+(?:\.\d+)?)\b/g;

  function highlightCodeLine(raw) {
    const escaped = window.escapeHtml(raw || '');
    if (!escaped) return '&nbsp;';
    const trimmed = escaped.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('--')) {
      return '<span class="tok-cmt">' + escaped + '</span>';
    }
    return escaped.replace(CODE_TOKEN_RE, (match, strTok, kwTok, numTok) => {
      if (strTok) return '<span class="tok-str">' + strTok + '</span>';
      if (kwTok) return '<span class="tok-kw">' + kwTok + '</span>';
      if (numTok) return '<span class="tok-num">' + numTok + '</span>';
      return match;
    });
  }

  function parseUnifiedDiffRows(unifiedDiff) {
    const lines = String(unifiedDiff || '')
      .replace(/\r\n/g, '\n')
      .split('\n');
    const rows = [];
    let oldLn = 0;
    let newLn = 0;
    const hunkRe = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('===') || line.startsWith('Index:') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        continue;
      }
      const m = hunkRe.exec(line);
      if (m) {
        oldLn = Number(m[1]);
        newLn = Number(m[2]);
        rows.push({ type: 'hunk', text: line });
        continue;
      }
      if (line.startsWith('-')) {
        rows.push({ type: 'del', oldLn: oldLn++, newLn: '', text: line.slice(1) });
      } else if (line.startsWith('+')) {
        rows.push({ type: 'add', oldLn: '', newLn: newLn++, text: line.slice(1) });
      } else if (line.startsWith(' ')) {
        rows.push({ type: 'ctx', oldLn: oldLn++, newLn: newLn++, text: line.slice(1) });
      } else if (line.length > 0) {
        rows.push({ type: 'ctx', oldLn: oldLn > 0 ? oldLn++ : '', newLn: newLn > 0 ? newLn++ : '', text: line });
      }
    }
    return rows;
  }

  function renderDiffTableHtml(unifiedDiff, mode) {
    const rows = parseUnifiedDiffRows(unifiedDiff);
    if (rows.length === 0) {
      return '<div class="muted p-12">No textual diff hunks to display.</div>';
    }
    if (mode === 'unified') {
      return (
        '<table class="diff-table diff-unified" aria-label="Unified diff"><tbody>' +
        rows
          .map((r) => {
            if (r.type === 'hunk') {
              return (
                '<tr class="diff-row-hunk"><td colspan="3" class="diff-hunk mono">' +
                window.escapeHtml(r.text) +
                '</td></tr>'
              );
            }
            const cls = r.type === 'add' ? 'diff-row-add' : r.type === 'del' ? 'diff-row-del' : 'diff-row-ctx';
            const prefix = r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' ';
            return (
              '<tr class="' +
              cls +
              '"><td class="diff-ln mono">' +
              r.oldLn +
              '</td><td class="diff-ln mono">' +
              r.newLn +
              '</td><td class="diff-code mono"><span class="diff-sign">' +
              prefix +
              '</span>' +
              highlightCodeLine(r.text) +
              '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table>'
      );
    }
    const splitRows = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (r.type === 'hunk') {
        splitRows.push(
          '<tr class="diff-row-hunk"><td colspan="4" class="diff-hunk mono">' + window.escapeHtml(r.text) + '</td></tr>'
        );
        continue;
      }
      if (r.type === 'ctx') {
        const code = highlightCodeLine(r.text);
        splitRows.push(
          '<tr class="diff-row-ctx"><td class="diff-ln mono">' +
            r.oldLn +
            '</td><td class="diff-code mono">' +
            code +
            '</td><td class="diff-ln mono">' +
            r.newLn +
            '</td><td class="diff-code mono">' +
            code +
            '</td></tr>'
        );
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < rows.length && rows[i].type === 'del') {
        dels.push(rows[i]);
        i += 1;
      }
      while (i < rows.length && rows[i].type === 'add') {
        adds.push(rows[i]);
        i += 1;
      }
      i -= 1;
      const pairCount = Math.max(dels.length, adds.length);
      for (let j = 0; j < pairCount; j += 1) {
        const d = dels[j] || null;
        const a = adds[j] || null;
        splitRows.push(
          '<tr>' +
            '<td class="diff-ln mono ' +
            (d ? 'diff-row-del' : 'diff-cell-empty') +
            '">' +
            (d ? d.oldLn : '') +
            '</td><td class="diff-code mono ' +
            (d ? 'diff-row-del' : 'diff-cell-empty') +
            '">' +
            (d ? highlightCodeLine(d.text) : '') +
            '</td><td class="diff-ln mono ' +
            (a ? 'diff-row-add' : 'diff-cell-empty') +
            '">' +
            (a ? a.newLn : '') +
            '</td><td class="diff-code mono ' +
            (a ? 'diff-row-add' : 'diff-cell-empty') +
            '">' +
            (a ? highlightCodeLine(a.text) : '') +
            '</td></tr>'
        );
      }
    }
    return (
      '<table class="diff-table diff-split" aria-label="Split diff"><tbody>' + splitRows.join('') + '</tbody></table>'
    );
  }

  function renderApprovalPreviewBody(item) {
    const bodyEl = document.getElementById('lmcp-diff-body');
    const toggleEl = document.getElementById('lmcp-diff-mode-toggle');
    if (!bodyEl || !item || !item.preview) return;
    const p = item.preview;
    if (p.kind === 'diff' && (p.html || p.unifiedDiff)) {
      const canSwitchMode = Boolean(p.unifiedDiff);
      if (toggleEl) toggleEl.classList.toggle('hidden', !canSwitchMode);
      const useServerHtml = Boolean(p.html) && (!canSwitchMode || activeDiffMode === (p.mode || 'split'));
      bodyEl.innerHTML = useServerHtml ? p.html : renderDiffTableHtml(p.unifiedDiff, activeDiffMode);
    } else if (p.kind === 'sql' && p.sql) {
      if (toggleEl) toggleEl.classList.add('hidden');
      const lines = String(p.sql).replace(/\r\n/g, '\n').split('\n');
      bodyEl.innerHTML =
        '<pre class="lmcp-sql-preview mono">' + lines.map((ln) => highlightCodeLine(ln)).join('\n') + '</pre>';
    } else {
      if (toggleEl) toggleEl.classList.add('hidden');
      const entries = p.fields ? Object.entries(p.fields) : [];
      bodyEl.innerHTML =
        entries.length > 0
          ? '<table class="diff-table" aria-label="Directory diff"><tbody>' +
            entries
              .map(
                ([k, v]) =>
                  '<tr><th scope="row" class="diff-field-key mono">' +
                  window.escapeHtml(k) +
                  '</th><td class="diff-code mono">' +
                  window.escapeHtml(v) +
                  '</td></tr>'
              )
              .join('') +
            '</tbody></table>'
          : '<div class="muted p-12">No structured preview fields.</div>';
    }
  }

  let prevApprovalPreviewFocus = null;

  function closeApprovalPreview() {
    const dlg = document.getElementById('lmcp-approval-preview-dialog');
    activePreviewApprovalId = null;
    activePreviewItem = null;
    if (dlg && dlg.open) {
      if (typeof dlg.close === 'function') {
        try {
          dlg.close();
        } catch {
          dlg.removeAttribute('open');
        }
      } else {
        dlg.removeAttribute('open');
      }
    }
  }

  document.getElementById('lmcp-approval-preview-dialog')?.addEventListener('close', () => {
    activePreviewApprovalId = null;
    activePreviewItem = null;
    if (prevApprovalPreviewFocus && prevApprovalPreviewFocus.isConnected) {
      prevApprovalPreviewFocus.focus();
    }
    prevApprovalPreviewFocus = null;
  });

  window.lmcpOpenApprovalPreview = function (item) {
    prevApprovalPreviewFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dlg = document.getElementById('lmcp-approval-preview-dialog');
    const titleEl = document.getElementById('lmcp-diff-dialog-title');
    const metaEl = document.getElementById('lmcp-diff-meta');
    const truncEl = document.getElementById('lmcp-diff-truncated-note');
    const actionsEl = document.getElementById('lmcp-diff-actions');
    if (!dlg || !item || !item.preview) return;
    activePreviewApprovalId = item.id;
    activePreviewItem = item;
    if (titleEl) titleEl.textContent = item.preview.title || item.toolName || 'Approval Preview';
    if (metaEl) {
      const parts = [item.elevated || item.badge ? '[' + (item.badge || 'ADMINISTRATOR') + ']' : '', item.toolName];
      if (item.preview.filePath) parts.push(item.preview.filePath);
      if (item.scopeKey) parts.push(item.scopeKey);
      metaEl.textContent = parts.filter(Boolean).join(' • ');
    }
    if (truncEl) truncEl.classList.toggle('hidden', !item.preview.truncated);
    if (actionsEl) {
      if (item.readOnly) {
        actionsEl.replaceChildren();
        actionsEl.style.display = 'none';
      } else {
        actionsEl.style.display = '';
        const id = String(item.id ?? '');
        const mkBtn = (cls, action, label) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = cls;
          btn.setAttribute('data-global-approval', action);
          btn.setAttribute('data-approval-id', id);
          btn.textContent = label;
          return btn;
        };
        const buttons = [mkBtn('btn primary', 'approve', 'Approve')];
        if (item.grantable !== false) buttons.push(mkBtn('btn', 'approve-15m', 'Approve 15m'));
        buttons.push(mkBtn('btn danger', 'deny', 'Deny'));
        actionsEl.replaceChildren(...buttons);
      }
    }
    renderApprovalPreviewBody(item);
    if (!dlg.open) {
      if (typeof dlg.showModal === 'function') {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute('open', '');
        }
      } else {
        dlg.setAttribute('open', '');
      }
    }
  };

  document.getElementById('lmcp-diff-close-btn')?.addEventListener('click', closeApprovalPreview);
  document.getElementById('lmcp-approval-preview-dialog')?.addEventListener('click', (ev) => {
    const dlg = ev.currentTarget;
    if (!(dlg instanceof HTMLDialogElement) || ev.target !== dlg) return;
    const rect = dlg.getBoundingClientRect();
    const inside =
      ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom;
    if (!inside) closeApprovalPreview();
  });
  document.getElementById('lmcp-diff-mode-toggle')?.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('[data-diff-mode]') : null;
    if (!btn) return;
    activeDiffMode = btn.getAttribute('data-diff-mode') === 'unified' ? 'unified' : 'split';
    document.querySelectorAll('#lmcp-diff-mode-toggle [data-diff-mode]').forEach((b) => {
      const isActive = b.getAttribute('data-diff-mode') === activeDiffMode;
      b.classList.toggle('primary', isActive);
      b.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
    if (activePreviewItem) renderApprovalPreviewBody(activePreviewItem);
  });

  // Adaptive Left Section-Nav Rail (expanded -> dot rail -> mobile drawer)
  (function initSectionNav() {
    const container = document.querySelector('.container');
    const layout = document.getElementById('lmcp-page-layout');
    const rail = document.getElementById('lmcp-section-rail');
    const railList = document.getElementById('lmcp-section-rail-list');
    const railToggle = document.getElementById('lmcp-rail-toggle');
    const mobileBtn = document.getElementById('lmcp-mobile-nav-btn');
    const mobileDlg = document.getElementById('lmcp-mobile-nav-dialog');
    const mobileList = document.getElementById('lmcp-mobile-nav-list');
    const mobileClose = document.getElementById('lmcp-mobile-nav-close');
    const main = document.getElementById('main-content');
    if (!layout || !rail || !railList || !main) return;

    const STORAGE_KEY = 'lmcp:nav-rail-collapsed';
    let lastSig = '';
    let activeId = '';
    let observer = null;
    let _currentSections = [];

    function extractSectionLabel(el) {
      const summaryLeft =
        el.querySelector(':scope > details.sec-details > summary .summary-left') ||
        el.querySelector(':scope > details > summary .summary-left') ||
        el.querySelector(':scope > details > summary') ||
        el.querySelector(':scope > h2, :scope > .card-header h2, :scope > .row h2');
      let raw = '';
      if (summaryLeft) {
        const clone = summaryLeft.cloneNode(true);
        if (clone instanceof Element) {
          clone
            .querySelectorAll('.chevron, .pill, .badge, button, svg, .setup-progress-pill')
            .forEach((n) => n.remove());
          raw = (clone.textContent || '').trim();
        }
      }
      if (!raw) raw = (el.getAttribute('aria-label') || el.id || '').replace(/^sec-/, '').replace(/-/g, ' ');
      raw = raw
        .replace(/^[▾▸▼▶•\s]+/, '')
        .replace(/\s*(?:\([^)]*\)|\d+\s*\/\s*\d+)\s*$/, '')
        .replace(/\s*—\s*Setup Guide$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      return raw || el.id;
    }

    function discoverSections() {
      const out = [];
      for (const child of Array.from(main.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (!child.id) continue;
        if (child.classList.contains('hidden') || child.style.display === 'none') continue;
        if (document.documentElement.dataset.advanced !== 'true' && child.closest('[data-advanced-only="true"]'))
          continue;
        if (child.classList.contains('banner') || child.classList.contains('banner-card')) continue;
        const isSection =
          child.classList.contains('section') ||
          Boolean(child.querySelector(':scope > details.sec-details')) ||
          child.id.startsWith('sec-');
        if (!isSection) continue;
        out.push({ id: child.id, el: child, label: extractSectionLabel(child) });
      }
      return out;
    }

    function setActiveSection(id) {
      if (!id || id === activeId) return;
      activeId = id;
      railList.querySelectorAll('.section-rail-item').forEach((btn) => {
        const match = btn.getAttribute('data-target-id') === id;
        btn.classList.toggle('active', match);
        if (match) btn.setAttribute('aria-current', 'location');
        else btn.removeAttribute('aria-current');
      });
      if (mobileList) {
        mobileList.querySelectorAll('.lmcp-section-drawer-item').forEach((btn) => {
          const match = btn.getAttribute('data-target-id') === id;
          btn.classList.toggle('active', match);
          if (match) btn.setAttribute('aria-current', 'location');
          else btn.removeAttribute('aria-current');
        });
      }
    }

    let scrollLockUntil = 0;

    function jumpToSection(id) {
      if (!id) return;
      if (mobileDlg && mobileDlg instanceof HTMLDialogElement && mobileDlg.open) {
        try {
          mobileDlg.close();
        } catch {
          mobileDlg.removeAttribute('open');
        }
      }
      scrollLockUntil = Date.now() + 750;
      setActiveSection(id);
      if (typeof window.__lmcpExpandHashTarget === 'function') {
        window.__lmcpExpandHashTarget(id, true);
      } else {
        const el = document.getElementById(id);
        const reducedMotion =
          typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (el && typeof el.scrollIntoView === 'function')
          el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
      }
      try {
        if (window.history && typeof window.history.replaceState === 'function') {
          window.history.replaceState(null, '', '#' + encodeURIComponent(id));
        }
      } catch {}
    }

    function applyRailMode() {
      let storedCompact = false;
      try {
        storedCompact = localStorage.getItem(STORAGE_KEY) === '1';
      } catch {}
      layout.classList.toggle('is-rail-compact', storedCompact);
      rail.classList.toggle('is-compact', storedCompact);
      if (railToggle) {
        railToggle.setAttribute('aria-expanded', storedCompact ? 'false' : 'true');
        railToggle.setAttribute('aria-label', storedCompact ? 'Expand section rail' : 'Collapse section rail');
        railToggle.setAttribute('data-tooltip', storedCompact ? 'Expand section labels' : 'Collapse to dot rail');
      }
    }

    function bindObserver(sections) {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (typeof IntersectionObserver !== 'function' || sections.length === 0) return;
      const topbar = document.querySelector('.topbar');
      const topOffset = topbar instanceof HTMLElement ? Math.ceil(topbar.getBoundingClientRect().height + 24) : 96;
      const visibleMap = new Map();
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const id = entry.target.id;
            if (entry.isIntersecting) visibleMap.set(id, entry.boundingClientRect.top);
            else visibleMap.delete(id);
          }
          if (visibleMap.size > 0 && Date.now() >= scrollLockUntil) {
            let bestId = '';
            let bestTop = Infinity;
            for (const [id, top] of visibleMap.entries()) {
              if (top < bestTop) {
                bestTop = top;
                bestId = id;
              }
            }
            if (bestId) setActiveSection(bestId);
          }
        },
        { rootMargin: '-' + topOffset + 'px 0px -65% 0px', threshold: [0, 0.1] }
      );
      for (const sec of sections) observer.observe(sec.el);
    }

    function renderNavLists(sections) {
      const frag = document.createDocumentFragment();
      for (const sec of sections) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'section-rail-item';
        btn.setAttribute('data-target-id', sec.id);
        btn.setAttribute('aria-label', sec.label);
        btn.setAttribute('data-tooltip', sec.label);
        const dot = document.createElement('span');
        dot.className = 'section-rail-dot';
        dot.setAttribute('aria-hidden', 'true');
        const lbl = document.createElement('span');
        lbl.className = 'section-rail-label';
        lbl.textContent = sec.label;
        btn.appendChild(dot);
        btn.appendChild(lbl);
        btn.addEventListener('click', () => jumpToSection(sec.id));
        frag.appendChild(btn);
      }
      railList.replaceChildren(frag);

      if (mobileList) {
        const mFrag = document.createDocumentFragment();
        for (const sec of sections) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'lmcp-section-drawer-item';
          btn.setAttribute('data-target-id', sec.id);
          const dot = document.createElement('span');
          dot.className = 'section-rail-dot';
          dot.setAttribute('aria-hidden', 'true');
          const lbl = document.createElement('span');
          lbl.textContent = sec.label;
          btn.appendChild(dot);
          btn.appendChild(lbl);
          btn.addEventListener('click', () => jumpToSection(sec.id));
          mFrag.appendChild(btn);
        }
        mobileList.replaceChildren(mFrag);
      }
    }

    function syncSectionNav() {
      const sections = discoverSections();
      const sig = sections.map((s) => s.id + ':' + s.label).join('|');
      if (sections.length < 3) {
        rail.classList.add('hidden');
        if (mobileBtn) mobileBtn.classList.add('hidden');
        if (container) container.classList.remove('has-section-rail');
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        lastSig = sig;
        _currentSections = [];
        return;
      }
      rail.classList.remove('hidden');
      if (mobileBtn) mobileBtn.classList.remove('hidden');
      if (container) container.classList.add('has-section-rail');
      if (sig === lastSig) return;
      lastSig = sig;
      _currentSections = sections;
      renderNavLists(sections);
      bindObserver(sections);
      const hashId = String(window.location.hash || '').replace(/^#/, '');
      const initial = sections.find((s) => s.id === hashId)?.id || activeId || sections[0].id;
      activeId = '';
      setActiveSection(initial);
    }

    railToggle?.addEventListener('click', () => {
      const nextCompact = !rail.classList.contains('is-compact');
      try {
        localStorage.setItem(STORAGE_KEY, nextCompact ? '1' : '0');
      } catch {}
      applyRailMode();
    });

    mobileBtn?.addEventListener('click', () => {
      if (mobileDlg && mobileDlg instanceof HTMLDialogElement && !mobileDlg.open) {
        try {
          mobileDlg.showModal();
        } catch {
          mobileDlg.setAttribute('open', '');
        }
      }
    });

    mobileClose?.addEventListener('click', () => {
      if (mobileDlg && mobileDlg instanceof HTMLDialogElement && mobileDlg.open) {
        try {
          mobileDlg.close();
        } catch {
          mobileDlg.removeAttribute('open');
        }
      }
    });

    mobileDlg?.addEventListener('click', (ev) => {
      if (ev.target === mobileDlg && mobileDlg instanceof HTMLDialogElement) {
        try {
          mobileDlg.close();
        } catch {
          mobileDlg.removeAttribute('open');
        }
      }
    });

    applyRailMode();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', syncSectionNav);
    } else {
      syncSectionNav();
    }
    window.addEventListener('lmcp:view-refreshed', syncSectionNav);
    window.addEventListener('lmcp:advanced-mode-changed', syncSectionNav);
    window.lmcpSyncSectionNav = syncSectionNav;
  })();
})();
(function () {
  function isAdvancedActive() {
    return document.documentElement.dataset.advanced === 'true';
  }

  function applyAdvancedModeUi(enabled) {
    const on = Boolean(enabled);
    if (on) document.documentElement.dataset.advanced = 'true';
    else delete document.documentElement.dataset.advanced;
    const btn = document.getElementById('lmcp-advanced-toggle');
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const cb = document.getElementById('set-dashboard-advanced-mode');
    if (cb instanceof HTMLInputElement) {
      cb.checked = on;
    }
    window.dispatchEvent(new CustomEvent('lmcp:advanced-mode-changed', { detail: { enabled: on } }));
  }

  window.lmcpIsAdvancedMode = isAdvancedActive;
  window.lmcpSetAdvancedMode = async function (next, opts) {
    const target = Boolean(next);
    const prev = isAdvancedActive();
    const shouldPersist = !opts || opts.persist !== false;
    const silent = Boolean(opts && opts.silent);
    applyAdvancedModeUi(target);
    if (!shouldPersist) return true;
    const btn = document.getElementById('lmcp-advanced-toggle');
    const cb = document.getElementById('set-dashboard-advanced-mode');
    const prevBtnDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
    const prevCbDisabled = cb instanceof HTMLInputElement ? cb.disabled : false;
    if (btn instanceof HTMLButtonElement) btn.disabled = true;
    if (cb instanceof HTMLInputElement) cb.disabled = true;
    try {
      await window.lmcpPostJson('/api/settings', { dashboardAdvancedMode: target });
      if (!silent && typeof window.showToast === 'function') {
        window.showToast(
          target
            ? 'Advanced Mode enabled — showing all controls and developer tools.'
            : 'Simple Mode enabled — showing essential controls.',
          { type: 'success' }
        );
      }
      return true;
    } catch (err) {
      applyAdvancedModeUi(prev);
      if (typeof window.showToast === 'function') {
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      }
      return false;
    } finally {
      if (btn instanceof HTMLButtonElement) btn.disabled = prevBtnDisabled;
      if (cb instanceof HTMLInputElement) cb.disabled = prevCbDisabled;
    }
  };

  document.addEventListener('click', (ev) => {
    const target =
      ev.target instanceof Element
        ? ev.target.closest('#lmcp-advanced-toggle, [data-action="enable-advanced-mode"]')
        : null;
    if (!target) return;
    if (target.id === 'lmcp-advanced-toggle') {
      void window.lmcpSetAdvancedMode(!isAdvancedActive());
    } else {
      void window.lmcpSetAdvancedMode(true);
    }
  });

  window.addEventListener('lmcp:state', (ev) => {
    const payload = ev && ev.detail;
    if (payload && payload.settings && typeof payload.settings.dashboardAdvancedMode === 'boolean') {
      if (payload.settings.dashboardAdvancedMode !== isAdvancedActive()) {
        applyAdvancedModeUi(payload.settings.dashboardAdvancedMode);
      }
    }
  });
})();

(function () {
  let editorPromise = null;
  window.lmcpLoadEditor = function () {
    if (window.LmcpEditor) return Promise.resolve(window.LmcpEditor);
    if (editorPromise) return editorPromise;
    editorPromise = new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = '/assets/editor.bundle.js';
      s.async = true;
      s.onload = () => resolve(window.LmcpEditor || null);
      s.onerror = () => {
        editorPromise = null;
        resolve(null);
      };
      document.head.appendChild(s);
    });
    return editorPromise;
  };
  if (document.querySelector('textarea[data-lmcp-editor]')) {
    window.lmcpLoadEditor().then((ed) => {
      if (ed && typeof ed.enhanceAll === 'function') ed.enhanceAll(document);
    });
  }
})();

(function () {
  const wiredToolsetProfiles = new WeakSet();
  function wireToolsetProfileControls() {
    document.querySelectorAll('select[data-toolset-profile-service]').forEach((sel) => {
      if (!(sel instanceof HTMLSelectElement) || wiredToolsetProfiles.has(sel)) return;
      wiredToolsetProfiles.add(sel);
      let inFlight = false;
      let prevVal = sel.value;
      sel.addEventListener('change', async () => {
        if (inFlight) {
          sel.value = prevVal;
          return;
        }
        const nextVal = sel.value;
        const svcId = sel.getAttribute('data-toolset-profile-service') || '';
        if (!svcId) {
          sel.value = prevVal;
          return;
        }
        const statusEl = document.getElementById('toolset-profile-status-' + svcId);
        inFlight = true;
        if (statusEl) statusEl.textContent = 'Updating toolset profile...';
        try {
          await window.lmcpWithButtonLock(sel, async () => {
            try {
              const resp = await window.lmcpPostJson('/api/settings', {
                services: { [svcId]: { toolsetProfile: nextVal } },
              });
              const persistedProfile =
                resp &&
                resp.status &&
                resp.status.settings &&
                resp.status.settings.services &&
                resp.status.settings.services[svcId] &&
                resp.status.settings.services[svcId].toolsetProfile;
              if (persistedProfile && persistedProfile !== nextVal) {
                throw new Error('Server kept toolset profile "' + persistedProfile + '" instead of "' + nextVal + '".');
              }
              prevVal = nextVal;
              if (statusEl) statusEl.textContent = 'Toolset profile updated to ' + nextVal + '.';
              if (typeof window.showToast === 'function') {
                window.showToast('Toolset profile updated to ' + nextVal, { type: 'success' });
              }
              if (typeof window.lmcpRefreshBrowserStatus === 'function') {
                await window.lmcpRefreshBrowserStatus();
              } else if (typeof window.lmcpRefreshView === 'function') {
                await window.lmcpRefreshView();
              }
            } catch (err) {
              sel.value = prevVal;
              if (statusEl) statusEl.textContent = 'Failed to update toolset profile.';
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
              }
            }
          });
        } finally {
          inFlight = false;
        }
      });
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireToolsetProfileControls);
  } else {
    wireToolsetProfileControls();
  }
  window.addEventListener('lmcp:view-refreshed', wireToolsetProfileControls);
})();

(function initOperatorAssistantDrawer() {
  let hydrated = false;
  let inFlight = false;
  let canRunMaintenance = true;
  /** @type {AbortController | null} */
  let activeAbort = null;

  /**
   * Renders a restricted subset of Markdown safely using DOM nodes (no innerHTML).
   * @param {string} text
   * @returns {DocumentFragment}
   */
  function renderSafeMarkdown(text) {
    const frag = document.createDocumentFragment();
    const lines = String(text || '')
      .replace(/\r\n/g, '\n')
      .split('\n');
    let i = 0;

    /** @param {HTMLElement} parent @param {string} line */
    const appendInline = (parent, line) => {
      const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|_[^_]+_)/g;
      let last = 0;
      let m;
      while ((m = tokenRe.exec(line)) !== null) {
        if (m.index > last) parent.appendChild(document.createTextNode(line.slice(last, m.index)));
        const tok = m[0];
        if (tok.startsWith('`')) {
          const code = document.createElement('code');
          code.textContent = tok.slice(1, -1);
          parent.appendChild(code);
        } else if (tok.startsWith('**')) {
          const strong = document.createElement('strong');
          strong.textContent = tok.slice(2, -2);
          parent.appendChild(strong);
        } else if (tok.startsWith('_')) {
          const em = document.createElement('em');
          em.textContent = tok.slice(1, -1);
          parent.appendChild(em);
        }
        last = tokenRe.lastIndex;
      }
      if (last < line.length) parent.appendChild(document.createTextNode(line.slice(last)));
    };

    while (i < lines.length) {
      const line = lines[i];
      if (line.trim().startsWith('```')) {
        const pre = document.createElement('pre');
        pre.className = 'lmcp-assistant-code';
        const code = document.createElement('code');
        const buf = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          buf.push(lines[i]);
          i += 1;
        }
        code.textContent = buf.join('\n');
        pre.appendChild(code);
        frag.appendChild(pre);
        i += 1;
        continue;
      }
      if (/^#{1,4}\s+/.test(line)) {
        const h = document.createElement('div');
        h.className = 'lmcp-assistant-heading';
        appendInline(h, line.replace(/^#{1,4}\s+/, ''));
        frag.appendChild(h);
        i += 1;
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const ul = document.createElement('ul');
        ul.className = 'lmcp-assistant-list';
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = document.createElement('li');
          appendInline(li, lines[i].replace(/^\s*[-*]\s+/, ''));
          ul.appendChild(li);
          i += 1;
        }
        frag.appendChild(ul);
        continue;
      }
      if (!line.trim()) {
        i += 1;
        continue;
      }
      const p = document.createElement('p');
      appendInline(p, line);
      frag.appendChild(p);
      i += 1;
    }
    return frag;
  }

  /** @param {Record<string, any>} entry */
  function buildMessageEl(entry) {
    const wrap = document.createElement('div');
    wrap.className = 'lmcp-assistant-msg lmcp-assistant-msg-' + (entry.role === 'user' ? 'user' : 'bot');

    const meta = document.createElement('div');
    meta.className = 'lmcp-assistant-msg-meta';
    const who = document.createElement('span');
    who.textContent = entry.role === 'user' ? 'You' : 'Assistant';
    meta.appendChild(who);
    if (entry.role !== 'user' && (entry.provider || entry.model)) {
      const badge = document.createElement('span');
      badge.className = 'pill';
      const label = [
        entry.kind === 'local' ? 'Local' : entry.kind === 'cloud' ? 'Cloud' : null,
        entry.provider,
        entry.model,
      ]
        .filter(Boolean)
        .join(' · ');
      badge.textContent = label;
      meta.appendChild(badge);
    }
    wrap.appendChild(meta);

    if (Array.isArray(entry.toolSteps) && entry.toolSteps.length > 0) {
      const stepsEl = document.createElement('div');
      stepsEl.className = 'lmcp-assistant-steps';
      entry.toolSteps.forEach((s) => {
        const chip = document.createElement('span');
        chip.className = 'pill ' + (s.ok ? 'ok' : 'err');
        chip.textContent = (s.ok ? '✓ ' : '✗ ') + (s.label || s.tool);
        stepsEl.appendChild(chip);
      });
      wrap.appendChild(stepsEl);
    }

    const body = document.createElement('div');
    body.className = 'lmcp-assistant-msg-body';
    body.appendChild(renderSafeMarkdown(entry.content || ''));
    wrap.appendChild(body);

    if (Array.isArray(entry.proposals) && entry.proposals.length > 0) {
      entry.proposals.forEach((p) => {
        wrap.appendChild(buildProposalCard(p));
      });
    }
    return wrap;
  }

  /** @param {Record<string, any>} p */
  function buildProposalCard(p) {
    const card = document.createElement('div');
    card.className = 'lmcp-assistant-proposal' + (p.risk === 'high' ? ' is-high-risk' : '');
    card.setAttribute('data-action-id', p.actionId || '');

    const titleRow = document.createElement('div');
    titleRow.className = 'lmcp-assistant-proposal-head';
    const title = document.createElement('strong');
    title.textContent = p.risk === 'high' ? 'High-Risk Action Proposal' : 'Action Proposal';
    titleRow.appendChild(title);
    const statusPill = document.createElement('span');
    statusPill.className =
      'pill ' +
      (p.status === 'executed' ? 'ok' : p.status === 'cancelled' || p.status === 'expired' ? 'muted' : 'warn');
    statusPill.textContent = p.status || 'pending';
    titleRow.appendChild(statusPill);
    card.appendChild(titleRow);

    const desc = document.createElement('div');
    desc.className = 'lmcp-assistant-proposal-summary';
    desc.textContent = p.summary || p.tool || '';
    card.appendChild(desc);

    if (p.resultSummary) {
      const resEl = document.createElement('div');
      resEl.className = 'muted';
      resEl.textContent = p.resultSummary;
      card.appendChild(resEl);
    }

    if (p.status === 'pending') {
      const actions = document.createElement('div');
      actions.className = 'lmcp-assistant-proposal-actions';
      const needsMaintBlock = Boolean(p.requiresMaintenance) && !canRunMaintenance;

      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = p.risk === 'high' ? 'btn danger' : 'btn primary';
      confirmBtn.textContent = p.risk === 'high' ? 'Confirm High-Risk Action' : 'Confirm';
      if (needsMaintBlock) {
        confirmBtn.disabled = true;
        confirmBtn.setAttribute('data-tooltip', 'Requires local maintenance authorization on the host machine.');
      }

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn';
      cancelBtn.textContent = 'Cancel';

      const handleDecision = async (approved) => {
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/assistant/confirm', {
            actionId: p.actionId,
            approved,
          });
          statusPill.textContent = res.status || (approved ? 'executed' : 'cancelled');
          statusPill.className = 'pill ' + (res.status === 'executed' ? 'ok' : 'muted');
          actions.remove();
          const note = document.createElement('div');
          note.className = 'muted';
          note.textContent = res.summary || (approved ? 'Action executed.' : 'Action cancelled.');
          card.appendChild(note);
          if (typeof window.showToast === 'function') {
            window.showToast(res.summary || 'Done', { type: approved ? 'success' : 'info' });
          }
          if (approved && typeof window.lmcpRefreshView === 'function') {
            window.lmcpRefreshView().catch(() => {});
          }
        } catch (err) {
          confirmBtn.disabled = needsMaintBlock;
          cancelBtn.disabled = false;
          if (typeof window.showToast === 'function') {
            window.showToast('Action failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        }
      };

      confirmBtn.addEventListener('click', () => handleDecision(true));
      cancelBtn.addEventListener('click', () => handleDecision(false));
      actions.appendChild(confirmBtn);
      actions.appendChild(cancelBtn);
      card.appendChild(actions);
    }

    return card;
  }

  function updateStartersVisibility() {
    const list = document.getElementById('lmcp-assistant-messages');
    const starters = document.getElementById('lmcp-assistant-starters');
    if (!list || !starters) return;
    starters.classList.toggle('hidden', list.children.length > 0);
  }

  function scrollMessagesToBottom() {
    const list = document.getElementById('lmcp-assistant-messages');
    if (list) list.scrollTop = list.scrollHeight;
  }

  async function hydrateAssistant() {
    const pill = document.getElementById('lmcp-assistant-provider-pill');
    const list = document.getElementById('lmcp-assistant-messages');
    try {
      const [infoRes, histRes] = await Promise.all([
        fetch('/api/assistant/info', { cache: 'no-store' }),
        fetch('/api/assistant/history', { cache: 'no-store' }),
      ]);
      if (infoRes.ok) {
        const info = await infoRes.json();
        canRunMaintenance = info.canRunMaintenance !== false;
        if (pill) {
          if (info.available) {
            pill.className = 'pill ' + (info.kind === 'local' ? 'ok' : 'warn');
            pill.textContent =
              (info.kind === 'local' ? 'Local: ' : 'Cloud: ') +
              (info.providerName || info.providerId || 'AI') +
              (info.model ? ' (' + info.model + ')' : '');
          } else {
            pill.className = 'pill';
            pill.textContent = 'Offline Slash Commands';
          }
        }
      }
      if (histRes.ok && list) {
        const hist = await histRes.json();
        list.textContent = '';
        (hist.entries || []).forEach((e) => list.appendChild(buildMessageEl(e)));
        updateStartersVisibility();
        scrollMessagesToBottom();
      }
      hydrated = true;
    } catch {
      if (pill) pill.textContent = 'Assistant unavailable';
    }
  }

  /** @param {string} promptText */
  async function sendAssistantMessage(promptText) {
    const text = String(promptText || '').trim();
    if (!text || inFlight) return;
    const list = document.getElementById('lmcp-assistant-messages');
    const input = document.getElementById('lmcp-assistant-input');
    const sendBtn = document.getElementById('lmcp-assistant-send');
    const stopBtn = document.getElementById('lmcp-assistant-stop');
    const progressEl = document.getElementById('lmcp-assistant-progress');

    inFlight = true;
    if (input) input.value = '';
    if (sendBtn) sendBtn.disabled = true;
    if (stopBtn) stopBtn.classList.remove('hidden');
    if (progressEl) {
      progressEl.textContent = 'Thinking…';
      progressEl.classList.remove('hidden');
    }

    const optimisticUser = buildMessageEl({ role: 'user', content: text });
    if (list) {
      list.appendChild(optimisticUser);
      updateStartersVisibility();
      scrollMessagesToBottom();
    }

    activeAbort = new AbortController();
    try {
      const res = await fetch('/api/assistant/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ message: text, stream: true }),
        signal: activeAbort.signal,
      });

      if (!res.ok || !res.body) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'HTTP ' + res.status);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let finalPayload = null;
      let streamError = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evName = 'message';
          let dataStr = '';
          block.split('\n').forEach((ln) => {
            if (ln.startsWith('event:')) evName = ln.slice(6).trim();
            else if (ln.startsWith('data:')) dataStr += (dataStr ? '\n' : '') + ln.slice(5).trim();
          });
          if (!dataStr) continue;
          let parsed = null;
          try {
            parsed = JSON.parse(dataStr);
          } catch {
            continue;
          }
          if (evName === 'progress' && progressEl) {
            progressEl.textContent = parsed.label || 'Working…';
          } else if (evName === 'message') {
            finalPayload = parsed;
          } else if (evName === 'error') {
            streamError = parsed.error || 'Assistant error';
          }
        }
      }

      if (streamError) throw new Error(streamError);
      if (finalPayload && finalPayload.assistantEntry && list) {
        if (/^\/clear(?:\s|$)/i.test(text)) {
          list.textContent = '';
        }
        list.appendChild(buildMessageEl(finalPayload.assistantEntry));
        updateStartersVisibility();
        scrollMessagesToBottom();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (list)
          list.appendChild(buildMessageEl({ role: 'assistant', content: '_Request cancelled._', kind: 'offline' }));
      } else if (list) {
        list.appendChild(
          buildMessageEl({
            role: 'assistant',
            content: 'Error: ' + (err && err.message ? err.message : String(err)),
            kind: 'offline',
          })
        );
      }
      scrollMessagesToBottom();
    } finally {
      inFlight = false;
      activeAbort = null;
      if (sendBtn) sendBtn.disabled = false;
      if (stopBtn) stopBtn.classList.add('hidden');
      if (progressEl) {
        progressEl.textContent = '';
        progressEl.classList.add('hidden');
      }
      if (input) input.focus();
    }
  }

  function openAssistantDialog() {
    const dlg = document.getElementById('lmcp-assistant-dialog');
    if (!dlg || typeof dlg.showModal !== 'function') return;
    if (!dlg.open) dlg.showModal();
    if (!hydrated) hydrateAssistant();
    const input = document.getElementById('lmcp-assistant-input');
    if (input) setTimeout(() => input.focus(), 30);
  }

  window.lmcpOpenAssistant = openAssistantDialog;

  function wireAssistantDrawer() {
    const btn = document.getElementById('lmcp-assistant-btn');
    const dlg = document.getElementById('lmcp-assistant-dialog');
    const closeBtn = document.getElementById('lmcp-assistant-close');
    const resetBtn = document.getElementById('lmcp-assistant-reset');
    const form = document.getElementById('lmcp-assistant-form');
    const input = document.getElementById('lmcp-assistant-input');
    const stopBtn = document.getElementById('lmcp-assistant-stop');
    const starters = document.getElementById('lmcp-assistant-starters');
    if (!dlg || dlg.dataset.lmcpAssistantWired === '1') return;
    dlg.dataset.lmcpAssistantWired = '1';

    if (btn) btn.addEventListener('click', openAssistantDialog);
    if (closeBtn) closeBtn.addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) dlg.close();
    });
    if (stopBtn) {
      stopBtn.addEventListener('click', () => {
        if (activeAbort) activeAbort.abort();
      });
    }
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        try {
          await window.lmcpPostJson('/api/assistant/reset', {});
          const list = document.getElementById('lmcp-assistant-messages');
          if (list) list.textContent = '';
          updateStartersVisibility();
          if (typeof window.showToast === 'function') window.showToast('Assistant history cleared');
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Failed to clear history: ' + (err && err.message ? err.message : String(err)), {
              type: 'error',
            });
          }
        }
      });
    }
    if (form && input) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        sendAssistantMessage(input.value);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendAssistantMessage(input.value);
        }
      });
    }
    if (starters) {
      starters.addEventListener('click', (e) => {
        const chip = e.target instanceof Element ? e.target.closest('[data-assistant-prompt]') : null;
        if (!chip) return;
        const prompt = chip.getAttribute('data-assistant-prompt') || '';
        if (prompt) sendAssistantMessage(prompt);
      });
    }
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        if (dlg.open) dlg.close();
        else openAssistantDialog();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireAssistantDrawer);
  } else {
    wireAssistantDrawer();
  }
})();
