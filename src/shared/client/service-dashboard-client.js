// @ts-nocheck
/* Extracted from src/shared/service-dashboard-helpers.js — bundled by esbuild into src/shared/dist/service-dashboard.bundle.js */
window.lmcpInitLogViewer = function lmcpInitLogViewer(cfg) {
  const VIEWER_ID = cfg.id;
  const BOX_ID = cfg.boxId;
  const COUNT_ID = cfg.countId;
  const SELECT_ID = cfg.streamSelectId;
  const LOGS_ENDPOINT = cfg.logsEndpoint;
  const EMPTY_MSG = cfg.emptyMessage;
  const ERR_LABEL = cfg.errorLabel;
  const NO_LOGS_MSG = cfg.noLogsMessage;
  const QUIET_INIT = Boolean(cfg.quietInitialLoad);
  const MAX_CACHED_LOGS = 500;
  const rawInitLogs = Array.isArray(cfg.initialLogs) ? cfg.initialLogs : [];
  let cachedLogs =
    Array.isArray(rawInitLogs) && rawInitLogs.length > MAX_CACHED_LOGS
      ? rawInitLogs.slice(-MAX_CACHED_LOGS)
      : Array.isArray(rawInitLogs)
        ? rawInitLogs
        : [];
  let selectedLogStream = 'all';
  let loadSeq = 0;
  let loadAbort = null;

  const esc = (v) =>
    typeof window.escapeHtml === 'function'
      ? window.escapeHtml(v)
      : String(v ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');

  function formatLogTs(iso) {
    if (typeof window.lmcpFormatLocalDateTime === 'function') {
      return window.lmcpFormatLocalDateTime(iso, { mode: 'time', emptyText: '' });
    }
    const s = String(iso || '');
    const tIdx = s.indexOf('T');
    const short = tIdx !== -1 && s.length >= tIdx + 9 ? s.slice(tIdx + 1, tIdx + 9) : s.slice(0, 8);
    return { text: short, full: s };
  }

  function getFilteredLogs() {
    const list = Array.isArray(cachedLogs) ? cachedLogs : [];
    if (selectedLogStream === 'all') return list;
    return list.filter((e) => e && e.stream === selectedLogStream);
  }

  function isViewerCollapsed() {
    const box = document.getElementById(BOX_ID);
    if (!box) return true;
    const det = box.closest('details');
    return Boolean(det instanceof HTMLDetailsElement && !det.open);
  }

  function render() {
    const box = document.getElementById(BOX_ID);
    const countEl = document.getElementById(COUNT_ID);
    const sel = document.getElementById(SELECT_ID);
    if (sel instanceof HTMLSelectElement && sel.value !== selectedLogStream) {
      sel.value = selectedLogStream;
    }
    const filtered = getFilteredLogs();
    if (countEl) countEl.textContent = String(filtered.length);
    if (!box) return;
    const wasEmpty = box.children.length === 0 || Boolean(box.querySelector('.svc-log-empty'));
    const wasNearBottom = wasEmpty || box.scrollHeight - box.scrollTop - box.clientHeight <= 32;
    if (filtered.length === 0) {
      box.innerHTML =
        '<div class="svc-log-empty" role="status" aria-live="polite">' +
        (selectedLogStream === 'all' ? esc(EMPTY_MSG) : 'No ' + esc(selectedLogStream) + ' log entries captured yet.') +
        '</div>';
      return;
    }
    box.innerHTML = filtered
      .map((e) => {
        const stream = e.stream === 'stderr' ? 'stderr' : e.stream === 'system' ? 'system' : 'stdout';
        const badge = stream === 'stderr' ? 'ERR' : stream === 'system' ? 'SYS' : 'OUT';
        const fmt = formatLogTs(e.timestamp);
        const tsAttrs = e.timestamp
          ? ' data-local-ts="' +
            esc(e.timestamp) +
            '" data-local-ts-mode="time" data-tooltip="' +
            esc(fmt.full) +
            '" title="' +
            esc(fmt.full) +
            '"'
          : '';
        return (
          '<div class="svc-log-line">' +
          '<span class="svc-log-ts nowrap"' +
          tsAttrs +
          '>' +
          esc(fmt.text) +
          '</span>' +
          '<span class="svc-log-stream stream-' +
          stream +
          '">' +
          badge +
          '</span>' +
          '<span>' +
          esc(String(e.text || '')) +
          '</span>' +
          '</div>'
        );
      })
      .join('');
    if (wasNearBottom) box.scrollTop = box.scrollHeight;
  }

  async function load(quiet = false) {
    const seq = ++loadSeq;
    if (loadAbort) {
      try {
        loadAbort.abort();
      } catch {}
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    loadAbort = controller;
    let timedOut = false;
    const timeoutId = controller
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, 15000)
      : null;
    try {
      const r = await fetch(LOGS_ENDPOINT, {
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });
      const data = await r.json().catch(() => null);
      if (seq !== loadSeq) return;
      if (!r.ok) {
        if (!quiet && typeof window.showToast === 'function') {
          window.showToast('Failed to load ' + ERR_LABEL + ': ' + ((data && data.error) || 'HTTP ' + r.status), {
            type: 'error',
          });
        }
        return;
      }
      if (data && Array.isArray(data.logs)) {
        cachedLogs = data.logs.length > MAX_CACHED_LOGS ? data.logs.slice(-MAX_CACHED_LOGS) : data.logs;
        render();
      }
    } catch (err) {
      if (seq !== loadSeq) return;
      if (err && err.name === 'AbortError' && !timedOut) return;
      if (!quiet && typeof window.showToast === 'function') {
        window.showToast(
          'Failed to load ' +
            ERR_LABEL +
            ': ' +
            (timedOut ? 'Request timed out' : err instanceof Error ? err.message : String(err)),
          { type: 'error' }
        );
      }
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (loadAbort === controller) loadAbort = null;
    }
  }

  async function copy() {
    const lines = getFilteredLogs().map(
      (e) => (e.timestamp || '') + ' [' + String(e.stream || 'stdout').toUpperCase() + '] ' + (e.text || '')
    );
    if (lines.length === 0) {
      if (typeof window.showToast === 'function') window.showToast(NO_LOGS_MSG);
      return;
    }
    if (typeof window.lmcpCopyWithToast === 'function') {
      await window.lmcpCopyWithToast(lines.join('\n'), {
        successMessage: 'Copied ' + lines.length + ' redacted log line(s)',
        errorMessage: 'Clipboard blocked; select and copy logs directly.',
      });
    }
  }

  document.addEventListener('change', (ev) => {
    const el = ev.target;
    if (el instanceof HTMLSelectElement && el.id === SELECT_ID) {
      selectedLogStream = el.value || 'all';
      render();
    }
  });

  function scrollToBottom() {
    const box = document.getElementById(BOX_ID);
    if (box) box.scrollTop = box.scrollHeight;
  }

  document.addEventListener(
    'toggle',
    (ev) => {
      const det = ev.target;
      if (det instanceof HTMLDetailsElement && det.open) {
        const box = document.getElementById(BOX_ID);
        if (box && det.contains(box)) {
          scrollToBottom();
          if (!document.hidden) void load(QUIET_INIT);
        }
      }
    },
    true
  );

  window.addEventListener('lmcp:view-refreshed', () => {
    render();
    if (document.hidden || isViewerCollapsed()) return;
    void load(QUIET_INIT);
  });

  window.lmcpLogViewers = window.lmcpLogViewers || {};
  window.lmcpLogViewers[VIEWER_ID] = { render, load, copy, getFilteredLogs };

  render();
  if (!document.hidden && !isViewerCollapsed()) void load(QUIET_INIT);
};

window.lmcpInitScreenshotGallery = function lmcpInitScreenshotGallery(cfg) {
  const SERVICE_ID = cfg.serviceId;
  const ID_PREFIX = cfg.idPrefix;
  let screenshots = Array.isArray(cfg.screenshots) ? cfg.screenshots : [];
  let lastShotsKey = '';
  let lastLightboxTrigger = null;

  const fmtBytes = (n) => (typeof window.lmcpFmtBytes === 'function' ? window.lmcpFmtBytes(n) : String(n || 0) + ' B');

  function esc(v) {
    return typeof window.escapeHtml === 'function'
      ? window.escapeHtml(v)
      : String(v ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
  }

  function openLightbox(shotId, triggerEl) {
    const lb = document.getElementById(ID_PREFIX + 'lightbox');
    const img = document.getElementById(ID_PREFIX + 'lightbox-img');
    const closeBtn = document.getElementById(ID_PREFIX + 'lightbox-close');
    if (!lb || !img) return;
    lastLightboxTrigger = triggerEl || document.activeElement;
    const prevErr = lb.querySelector('.lightbox-error');
    if (prevErr) prevErr.remove();
    img.classList.remove('hidden');
    img.onerror = () => {
      img.onerror = null;
      img.removeAttribute('src');
      img.classList.add('hidden');
      const msg = document.createElement('div');
      msg.className = 'lightbox-error svc-note svc-note-error';
      msg.setAttribute('role', 'alert');
      msg.textContent = 'Screenshot unavailable or expired.';
      lb.appendChild(msg);
    };
    img.src = '/api/screenshots/' + encodeURIComponent(shotId);
    lb.classList.add('show');
    if (lb.tagName === 'DIALOG' && !lb.open) {
      if (typeof lb.showModal === 'function') {
        try {
          lb.showModal();
        } catch {
          lb.setAttribute('open', '');
        }
      } else {
        lb.setAttribute('open', '');
      }
    }
    if (closeBtn) closeBtn.focus();
  }

  function cleanupLightbox() {
    const lb = document.getElementById(ID_PREFIX + 'lightbox');
    const img = document.getElementById(ID_PREFIX + 'lightbox-img');
    if (lb) {
      lb.classList.remove('show');
      const prevErr = lb.querySelector('.lightbox-error');
      if (prevErr) prevErr.remove();
    }
    if (img) {
      img.onerror = null;
      img.removeAttribute('src');
      img.classList.remove('hidden');
    }
    if (lastLightboxTrigger && typeof lastLightboxTrigger.focus === 'function') {
      lastLightboxTrigger.focus();
    }
    lastLightboxTrigger = null;
  }

  function closeLightbox() {
    const lb = document.getElementById(ID_PREFIX + 'lightbox');
    if (lb && lb.tagName === 'DIALOG' && lb.open) {
      if (typeof lb.close === 'function') {
        try {
          lb.close();
          return;
        } catch {
          lb.removeAttribute('open');
        }
      } else {
        lb.removeAttribute('open');
      }
    }
    cleanupLightbox();
  }

  const lbElInit = document.getElementById(ID_PREFIX + 'lightbox');
  if (lbElInit) {
    lbElInit.addEventListener('close', cleanupLightbox);
  }

  function renderScreenshots() {
    const strip = document.getElementById(ID_PREFIX + 'shots-strip');
    const empty = document.getElementById(ID_PREFIX + 'shots-empty');
    if (!strip || !empty) return;
    if (!screenshots.length) {
      empty.classList.remove('hidden');
      strip.innerHTML = '';
      lastShotsKey = '';
      return;
    }
    empty.classList.add('hidden');
    const nextKey = screenshots.map((s) => s.id).join(',');
    if (nextKey === lastShotsKey && strip.children.length > 0) return;
    lastShotsKey = nextKey;
    strip.innerHTML = screenshots
      .map((s) => {
        const pct = s.originalBytes > 0 ? Math.round((1 - s.optimizedBytes / s.originalBytes) * 100) : 0;
        const fmt =
          typeof window.lmcpFormatLocalDateTime === 'function'
            ? window.lmcpFormatLocalDateTime(s.timestamp, { mode: 'time', emptyText: '' })
            : { text: s.timestamp ? String(s.timestamp).slice(11, 19) : '', full: String(s.timestamp || '') };
        const tipAttr = fmt.full ? ' data-tooltip="' + esc(fmt.full) + '" title="' + esc(fmt.full) + '"' : '';
        return (
          '<button type="button" class="shot-card" data-shot-id="' +
          esc(s.id) +
          '" aria-label="Preview screenshot from ' +
          esc(s.toolName) +
          '">' +
          '<img src="/api/screenshots/' +
          encodeURIComponent(s.id) +
          '" alt="' +
          esc(s.toolName) +
          '" loading="lazy" />' +
          '<div class="shot-meta"><span>' +
          esc(s.toolName) +
          '</span><span>' +
          fmtBytes(s.optimizedBytes) +
          (pct > 0 ? ' (-' + pct + '%)' : '') +
          '</span></div>' +
          '<div class="shot-meta"><span' +
          tipAttr +
          '>' +
          esc(fmt.text) +
          '</span></div>' +
          '</button>'
        );
      })
      .join('');
  }

  document.addEventListener('click', async (ev) => {
    const el = ev.target instanceof Element ? ev.target : null;
    if (!el) return;
    const shotBtn = el.closest('#' + ID_PREFIX + 'shots-strip .shot-card[data-shot-id]');
    if (shotBtn) {
      const sid = shotBtn.getAttribute('data-shot-id');
      if (sid) openLightbox(sid, shotBtn);
      return;
    }
    const clearBtn = el.closest('#' + ID_PREFIX + 'btn-clear-shots');
    if (clearBtn) {
      if (clearBtn instanceof HTMLButtonElement) clearBtn.disabled = true;
      try {
        await window.lmcpPostJson('/api/screenshots/clear', { serviceId: SERVICE_ID });
        screenshots = [];
        renderScreenshots();
        window.showToast('Screenshot gallery cleared');
      } catch (err) {
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        if (clearBtn instanceof HTMLButtonElement) clearBtn.disabled = false;
      }
      return;
    }
    const lb = document.getElementById(ID_PREFIX + 'lightbox');
    if (lb && (el === lb || el.id === ID_PREFIX + 'lightbox-close')) {
      closeLightbox();
    }
  });

  document.addEventListener('keydown', (ev) => {
    const lb = document.getElementById(ID_PREFIX + 'lightbox');
    if (!lb || (!lb.classList.contains('show') && !lb.open)) return;
    if (ev.key === 'Escape') {
      closeLightbox();
      return;
    }
    if (ev.key === 'Tab') {
      const focusable = Array.from(
        lb.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
      ).filter((node) => node instanceof HTMLElement && !node.hasAttribute('disabled'));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  });

  window.addEventListener('lmcp:screenshot', (ev) => {
    const meta = ev.detail;
    if (!meta || typeof meta !== 'object') return;
    if ((meta.serviceId || 'browser') !== SERVICE_ID) return;
    screenshots = [meta, ...screenshots.filter((s) => s.id !== meta.id)].slice(0, 10);
    renderScreenshots();
  });

  window.addEventListener('lmcp:screenshots-sync', (ev) => {
    const detail = ev.detail || {};
    if (detail.serviceId && detail.serviceId !== SERVICE_ID) return;
    if (!Array.isArray(detail.screenshots)) return;
    screenshots = detail.screenshots;
    renderScreenshots();
  });

  window.addEventListener('lmcp:screenshots-cleared', (ev) => {
    const detail = ev.detail || {};
    if (detail.serviceId && detail.serviceId !== SERVICE_ID) return;
    screenshots = [];
    renderScreenshots();
  });

  window.addEventListener('lmcp:view-refreshed', () => {
    const dataEl = document.getElementById(ID_PREFIX + 'shots-data');
    if (dataEl && dataEl.textContent) {
      try {
        const parsed = JSON.parse(dataEl.textContent);
        if (Array.isArray(parsed)) screenshots = parsed;
      } catch (err) {
        console.warn('[local-mcp] Failed to parse screenshots payload:', err);
      }
    }
    renderScreenshots();
  });

  renderScreenshots();
};

window.lmcpInitTaskAgent = function lmcpInitTaskAgent(cfg) {
  window.lmcpRenderFallbackOrderList = (function () {
    const lastKeys = new Map();
    const esc = (v) =>
      String(v === null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    return function renderFallbackOrderList(opts) {
      const el = document.getElementById(opts.containerId);
      if (!el) return;
      const items = opts.items || [];
      const configuredOrder = opts.configuredOrder || [];
      const itemMap = new Map(items.map((p) => [p.id, p]));
      const enabledOrdered = [];
      const seen = new Set();
      for (const id of configuredOrder) {
        const item = itemMap.get(id);
        if (item && item.enabled && !seen.has(id)) {
          seen.add(id);
          enabledOrdered.push(item);
        }
      }
      for (const item of items) {
        if (item.enabled && !seen.has(item.id)) {
          seen.add(item.id);
          enabledOrdered.push(item);
        }
      }
      const summaryEl = document.getElementById(opts.containerId + '-summary');
      if (summaryEl) {
        if (!enabledOrdered.length) {
          summaryEl.textContent = 'None enabled';
        } else {
          const topNames = enabledOrdered.slice(0, 3).map((p) => p.name);
          const extra = enabledOrdered.length - topNames.length;
          summaryEl.textContent = topNames.join(' → ') + (extra > 0 ? ' (+' + extra + ')' : '');
        }
      }
      const disabledIds = items.filter((p) => !p.enabled).map((p) => p.id);
      const sig = JSON.stringify(enabledOrdered.map((p) => [p.id, p.online, p.configured]));
      if (sig === lastKeys.get(opts.containerId) && el.children.length > 0) return;
      lastKeys.set(opts.containerId, sig);

      if (!enabledOrdered.length) {
        el.innerHTML =
          '<div class="meta">No enabled providers. Enable a provider on the <a href="/">Shared</a> dashboard to include it here.</div>';
        return;
      }

      const activeMoveBtn =
        document.activeElement instanceof HTMLButtonElement && el.contains(document.activeElement)
          ? {
              id: document.activeElement.getAttribute('data-id'),
              dir: document.activeElement.getAttribute('data-move'),
            }
          : null;
      el.innerHTML = enabledOrdered
        .map((p, idx) => {
          const ready = p.kind === 'local' ? p.online : p.configured;
          const dotClass = ready ? 'dot ok' : p.kind === 'local' ? 'dot' : 'dot warn';
          const statusText = ready ? 'Ready' : p.kind === 'local' ? 'Offline' : 'Not configured';
          return (
            '<div class="fallback-item" draggable="true" data-fallback-id="' +
            esc(p.id) +
            '">' +
            '<div class="fallback-item-left">' +
            '<span class="drag-handle" aria-hidden="true">⠿</span>' +
            '<span class="rank-pill">#' +
            (idx + 1) +
            '</span>' +
            '<span class="' +
            dotClass +
            '" title="' +
            esc(statusText) +
            '" aria-label="' +
            esc(statusText) +
            '"></span>' +
            '<span>' +
            esc(p.name) +
            '</span>' +
            '<span class="meta">(' +
            esc(statusText) +
            ')</span>' +
            '</div>' +
            '<div class="fallback-arrows">' +
            '<button type="button" class="btn" data-move="up" data-id="' +
            esc(p.id) +
            '" aria-label="Move ' +
            esc(p.name) +
            ' up"' +
            (idx === 0 ? ' disabled' : '') +
            '><svg class="lmcp-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg></button>' +
            '<button type="button" class="btn" data-move="down" data-id="' +
            esc(p.id) +
            '" aria-label="Move ' +
            esc(p.name) +
            ' down"' +
            (idx === enabledOrdered.length - 1 ? ' disabled' : '') +
            '><svg class="lmcp-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg></button>' +
            '</div>' +
            '</div>'
          );
        })
        .join('');
      if (activeMoveBtn && activeMoveBtn.id && activeMoveBtn.dir) {
        const restored = el.querySelector(
          'button[data-id="' + CSS.escape(activeMoveBtn.id) + '"][data-move="' + CSS.escape(activeMoveBtn.dir) + '"]'
        );
        if (restored instanceof HTMLButtonElement && !restored.disabled) {
          restored.focus();
        } else {
          const alt = el.querySelector('button[data-id="' + CSS.escape(activeMoveBtn.id) + '"]:not(:disabled)');
          if (alt instanceof HTMLButtonElement) alt.focus();
        }
      }

      const persistOrder = async (nextEnabledIds) => {
        const merged = [...nextEnabledIds, ...disabledIds.filter((id) => !nextEnabledIds.includes(id))];
        await opts.onOrderChange(merged);
      };

      let dragSrcId = null;
      el.querySelectorAll('.fallback-item').forEach((row) => {
        row.addEventListener('dragstart', (ev) => {
          dragSrcId = row.getAttribute('data-fallback-id');
          row.classList.add('dragging');
          if (ev.dataTransfer) {
            ev.dataTransfer.effectAllowed = 'move';
            ev.dataTransfer.setData('text/plain', dragSrcId || '');
          }
        });
        row.addEventListener('dragend', () => {
          row.classList.remove('dragging');
          el.querySelectorAll('.fallback-item').forEach((r) => r.classList.remove('drag-over'));
        });
        row.addEventListener('dragover', (ev) => {
          ev.preventDefault();
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
          row.classList.add('drag-over');
        });
        row.addEventListener('dragleave', () => {
          row.classList.remove('drag-over');
        });
        row.addEventListener('drop', (ev) => {
          ev.preventDefault();
          row.classList.remove('drag-over');
          const targetId = row.getAttribute('data-fallback-id');
          const srcId = dragSrcId || (ev.dataTransfer && ev.dataTransfer.getData('text/plain'));
          if (!srcId || !targetId || srcId === targetId) return;
          const ids = enabledOrdered.map((p) => p.id);
          const fromIdx = ids.indexOf(srcId);
          const toIdx = ids.indexOf(targetId);
          if (fromIdx === -1 || toIdx === -1) return;
          ids.splice(fromIdx, 1);
          ids.splice(toIdx, 0, srcId);
          void persistOrder(ids);
        });
      });

      el.querySelectorAll('button[data-move]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-id');
          const dir = btn.getAttribute('data-move');
          const ids = enabledOrdered.map((p) => p.id);
          const idx = ids.indexOf(id);
          if (idx === -1) return;
          const swapIdx = dir === 'up' ? idx - 1 : idx + 1;
          if (swapIdx < 0 || swapIdx >= ids.length) return;
          [ids[idx], ids[swapIdx]] = [ids[swapIdx], ids[idx]];
          void persistOrder(ids);
        });
      });
    };
  })();

  const TA_SVC = cfg.serviceId;
  const TA_SEC_ID = cfg.sectionId;
  const TA_PREFIX = cfg.idPrefix;
  const TA_LOCAL_LIST_ID = cfg.localListId;
  const TA_CLOUD_LIST_ID = cfg.cloudListId;
  let currentTa = cfg.taskAgent || {};
  let currentAgent = cfg.agentProbe || null;
  const taTimers = new Map();
  let taSaveSeq = 0;

  function syncTaskAgentInputs(taObj, force = false) {
    const sec = document.getElementById(TA_SEC_ID);
    if (!sec || !taObj) return;
    sec.querySelectorAll('[data-task-agent-field]').forEach((inp) => {
      const field = inp.getAttribute('data-task-agent-field');
      if (!field || !(field in taObj)) return;
      if (inp instanceof HTMLInputElement && inp.type === 'checkbox') {
        inp.checked = Boolean(taObj[field]);
      } else if (inp instanceof HTMLInputElement) {
        if (!force && document.activeElement === inp) return;
        const scale = Number(inp.getAttribute('data-task-agent-scale') || '1') || 1;
        inp.value = String(Math.round(Number(taObj[field] || 0) / scale));
      }
    });
  }

  function updateTaskAgentStatus() {
    const statusEl = document.getElementById(TA_PREFIX + 'agent-status');
    const metaEl = document.getElementById(TA_PREFIX + 'agent-meta');
    const enabled = Boolean(currentTa && currentTa.enabled);
    const probe = currentAgent;
    const available = Boolean(probe && probe.available && probe.activeProvider);
    if (statusEl) {
      statusEl.className = 'pill ' + (!enabled ? '' : available ? 'ok' : 'warn');
      statusEl.textContent = !enabled
        ? 'DISABLED'
        : available
          ? String(probe.activeProvider).toUpperCase() + ' (' + (probe.activeKind === 'cloud' ? 'CLOUD' : 'LOCAL') + ')'
          : 'STANDBY';
    }
    if (metaEl) {
      const onlineLocal =
        probe && Array.isArray(probe.localRunners)
          ? probe.localRunners.filter((r) => r && r.online && r.enabled).length
          : 0;
      metaEl.textContent = !enabled
        ? 'Task Agent tools are turned off in settings'
        : available
          ? 'Model: ' + (probe.activeModel || 'default') + ' • Online local: ' + onlineLocal
          : 'No enabled local or cloud AI provider found (tools hidden)';
    }
  }

  async function saveTaskAgentPatch(patch, toastMsg) {
    const seq = ++taSaveSeq;
    const prevTa = Object.assign({}, currentTa);
    currentTa = Object.assign({}, currentTa, patch);
    updateTaskAgentStatus();
    try {
      const data = await window.lmcpPostJson('/api/settings', { services: { [TA_SVC]: { taskAgent: patch } } });
      if (seq !== taSaveSeq) return;
      if (data && data.status && data.status.agent) currentAgent = data.status.agent;
      if (
        data &&
        data.status &&
        data.status.settings &&
        data.status.settings.services &&
        data.status.settings.services[TA_SVC] &&
        data.status.settings.services[TA_SVC].taskAgent
      ) {
        currentTa = data.status.settings.services[TA_SVC].taskAgent;
      }
      syncTaskAgentInputs(currentTa, false);
      updateTaskAgentStatus();
      renderTaskAgentOrders();
      if (toastMsg && typeof window.showToast === 'function') window.showToast(toastMsg);
    } catch (err) {
      if (seq === taSaveSeq) {
        currentTa = prevTa;
        syncTaskAgentInputs(prevTa, true);
        updateTaskAgentStatus();
        renderTaskAgentOrders();
      }
      if (typeof window.showToast === 'function') {
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      }
    }
  }

  function renderTaskAgentOrders() {
    if (!currentAgent || typeof window.lmcpRenderFallbackOrderList !== 'function') return;
    window.lmcpRenderFallbackOrderList({
      containerId: TA_LOCAL_LIST_ID,
      items: currentAgent.localRunners || [],
      configuredOrder: currentTa.localFallbackOrder || [],
      onOrderChange: (merged) => saveTaskAgentPatch({ localFallbackOrder: merged }, 'Updated local fallback order'),
    });
    window.lmcpRenderFallbackOrderList({
      containerId: TA_CLOUD_LIST_ID,
      items: currentAgent.cloudProviders || [],
      configuredOrder: currentTa.cloudFallbackOrder || [],
      onOrderChange: (merged) => saveTaskAgentPatch({ cloudFallbackOrder: merged }, 'Updated cloud fallback order'),
    });
  }

  function readFieldPatch(el) {
    const key = el.getAttribute('data-task-agent-field');
    if (!key) return null;
    if (el.type === 'checkbox') return { [key]: el.checked };
    if (el.value.trim() === '') return null;
    const scale = Number(el.getAttribute('data-task-agent-scale') || '1') || 1;
    const num = Number(el.value);
    if (!Number.isFinite(num)) return null;
    return { [key]: Math.round(num * scale) };
  }

  document.addEventListener('change', (ev) => {
    const el = ev.target;
    if (!(el instanceof HTMLInputElement)) return;
    const sec = document.getElementById(TA_SEC_ID);
    if (!sec || !sec.contains(el) || !el.hasAttribute('data-task-agent-field')) return;
    const key = el.getAttribute('data-task-agent-field') || '';
    if (taTimers.has(key)) {
      clearTimeout(taTimers.get(key));
      taTimers.delete(key);
    }
    const patch = readFieldPatch(el);
    if (patch) void saveTaskAgentPatch(patch, 'Task Agent settings saved');
  });

  document.addEventListener('input', (ev) => {
    const el = ev.target;
    if (!(el instanceof HTMLInputElement) || el.type === 'checkbox') return;
    const sec = document.getElementById(TA_SEC_ID);
    if (!sec || !sec.contains(el) || !el.hasAttribute('data-task-agent-field')) return;
    const key = el.getAttribute('data-task-agent-field') || '';
    if (taTimers.has(key)) clearTimeout(taTimers.get(key));
    const timer = setTimeout(() => {
      taTimers.delete(key);
      const patch = readFieldPatch(el);
      if (patch) void saveTaskAgentPatch(patch, 'Task Agent settings saved');
    }, 700);
    taTimers.set(key, timer);
  });

  window.addEventListener('lmcp:state', (ev) => {
    const st = ev.detail;
    if (!st || typeof st !== 'object') return;
    if (st.agent) currentAgent = st.agent;
    if (st.settings && st.settings.services && st.settings.services[TA_SVC] && st.settings.services[TA_SVC].taskAgent) {
      currentTa = st.settings.services[TA_SVC].taskAgent;
    }
    syncTaskAgentInputs(currentTa, false);
    updateTaskAgentStatus();
    renderTaskAgentOrders();
  });

  window.addEventListener('lmcp:view-refreshed', () => {
    if (currentTa) syncTaskAgentInputs(currentTa, false);
    updateTaskAgentStatus();
    renderTaskAgentOrders();
  });

  updateTaskAgentStatus();
  renderTaskAgentOrders();
};

window.lmcpInitServiceDashboard = function lmcpInitServiceDashboard(cfg, buildHooks) {
  const SERVICE_ID = cfg.serviceId;
  const SERVICE_LABEL = cfg.serviceLabel;
  const SNIPPET_NAME = cfg.snippetServerName;
  const SETTINGS_ENDPOINT = cfg.settingsEndpoint;
  const QR_PUB = cfg.qrPublicTarget ?? '';
  const QR_LOC = cfg.qrLocalTarget ?? '';
  let currentDisabledTools = new Set(Array.isArray(cfg.disabledTools) ? cfg.disabledTools : []);
  let auditEntries = Array.isArray(cfg.auditEntries) ? cfg.auditEntries : [];
  let pendingAuditEntries = null;
  const _ALLOWED_OUTCOMES = new Set([
    'allowed',
    'denied',
    'policy_blocked',
    'approval_denied',
    'rate_limited',
    'paused',
    'error',
  ]);
  let connectorUrls = cfg.connectorUrls || { publicMcp: null, publicSse: null, localMcp: '' };
  let activeConnectUrl = cfg.activeConnectUrl || '';
  let revealToken = false;
  let qrRevealUntil = 0;
  let qrRevealTimer = null;
  let saveTimer = null;
  let refreshInFlight = false;
  let refreshPending = false;
  let pendingSectionIds = null;
  let lastRefreshErrorAt = 0;
  let lastQrKey = '';
  let qrVersion = 0;
  let __hooks = null;

  function syncToolGroupCheckboxes(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const panels =
      scope instanceof Element && scope.matches('.subpanel[data-tool-group]')
        ? [scope]
        : Array.from(scope.querySelectorAll('.subpanel[data-tool-group]'));
    for (const panel of panels) {
      const groupCb = panel.querySelector('input[data-action="toggle-tool-group"]');
      if (!(groupCb instanceof HTMLInputElement)) continue;
      const childCbs = Array.from(panel.querySelectorAll('input[data-action="toggle-tool"][data-tool]')).filter(
        (cb) => cb instanceof HTMLInputElement && !cb.disabled
      );
      if (childCbs.length === 0) {
        groupCb.disabled = true;
        groupCb.checked = false;
        groupCb.indeterminate = false;
        continue;
      }
      const enabledCount = childCbs.filter((cb) => cb.checked).length;
      groupCb.disabled = false;
      groupCb.checked = enabledCount === childCbs.length;
      groupCb.indeterminate = enabledCount > 0 && enabledCount < childCbs.length;
    }
  }
  syncToolGroupCheckboxes(document);

  function maskUrl(u) {
    if (!u) return '';
    return revealToken
      ? u
      : u.replace(/(\/(?:mcp|sse|messages|openapi\.json|t)\/)([A-Za-z0-9_-]+)/gi, '$1••••••••••••••••');
  }

  function hasTokenPath(rawUrl) {
    let pathname = String(rawUrl || '');
    try {
      pathname = new URL(pathname, window.location.origin).pathname;
    } catch {
      pathname = pathname.split(/[?#]/)[0];
    }
    return /\/(?:mcp|sse|messages|openapi\.json|t)\/[A-Za-z0-9_-]+(?:\/|$)/i.test(pathname);
  }

  function renderConnector() {
    const pubEl = document.getElementById(SERVICE_ID + '-url-public');
    const sseEl = document.getElementById(SERVICE_ID + '-url-public-sse');
    const locEl = document.getElementById(SERVICE_ID + '-url-local');
    if (pubEl) {
      if (connectorUrls.publicMcp) pubEl.textContent = maskUrl(connectorUrls.publicMcp);
      else pubEl.textContent = 'Tunnel inactive (local-only)';
    }
    if (sseEl) sseEl.textContent = connectorUrls.publicSse ? maskUrl(connectorUrls.publicSse) : '—';
    if (locEl) locEl.textContent = maskUrl(connectorUrls.localMcp);
    const qrImg = document.getElementById(SERVICE_ID + '-qr-img');
    const qrPh = document.getElementById(SERVICE_ID + '-qr-placeholder');
    const hasToken = hasTokenPath(activeConnectUrl);
    const showQr = !hasToken || revealToken || Date.now() < qrRevealUntil;
    if (qrImg && qrPh) {
      if (!showQr) {
        qrImg.classList.add('hidden');
        qrImg.removeAttribute('src');
        qrPh.classList.remove('hidden');
        lastQrKey = '';
      } else {
        const qrTarget = connectorUrls.publicMcp ? QR_PUB : QR_LOC;
        const nextQrKey =
          qrTarget + '|' + activeConnectUrl + '|' + (revealToken ? '1' : '0') + '|' + (qrRevealUntil > 0 ? '1' : '0');
        if (nextQrKey !== lastQrKey || !qrImg.getAttribute('src')) {
          qrVersion += 1;
          qrImg.src = '/api/qr?target=' + encodeURIComponent(qrTarget) + (hasToken ? '&v=' + qrVersion : '');
          lastQrKey = nextQrKey;
        }
        qrImg.classList.remove('hidden');
        qrPh.classList.add('hidden');
      }
    }
  }

  function buildSnippet(kind, unmasked) {
    const snippetUrl = unmasked ? activeConnectUrl : maskUrl(activeConnectUrl);
    const localSnippetUrl = connectorUrls.localMcp
      ? unmasked
        ? connectorUrls.localMcp
        : maskUrl(connectorUrls.localMcp)
      : snippetUrl;
    if (kind === 'desktop') {
      return JSON.stringify(
        { mcpServers: { [SNIPPET_NAME]: { command: 'npx', args: ['-y', 'mcp-remote', localSnippetUrl] } } },
        null,
        2
      );
    }
    if (kind === 'cursor') {
      return JSON.stringify({ mcpServers: { [SNIPPET_NAME]: { type: 'http', url: localSnippetUrl } } }, null, 2);
    }
    if (kind === 'curl') {
      return (
        'curl -s -X POST ' +
        JSON.stringify(snippetUrl) +
        ' -H "Content-Type: application/json" -d ' +
        JSON.stringify('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
      );
    }
    return JSON.stringify({ name: SERVICE_LABEL, url: snippetUrl }, null, 2);
  }
  renderConnector();

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderAuditTable() {
    const tbody = document.getElementById(SERVICE_ID + '-audit-tbody');
    if (!tbody) return;
    const q = String(document.getElementById('search-' + SERVICE_ID + '-audit')?.value || '')
      .trim()
      .toLowerCase();
    const outcomeFilter = String(document.getElementById('filter-' + SERVICE_ID + '-outcome')?.value || 'all');
    const filtered = auditEntries.filter((e) => {
      if (outcomeFilter !== 'all' && String(e.outcome || '') !== outcomeFilter) return false;
      if (!q) return true;
      const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.argsPayload, e.note, e.clientIp, e.transport]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
    if (typeof window.lmcpRenderAuditRows === 'function') {
      window.lmcpRenderAuditRows(tbody, filtered, 'No matching requests.');
    }
  }
  if (typeof window.lmcpRegisterAuditEntries === 'function') {
    window.lmcpRegisterAuditEntries(document.getElementById(SERVICE_ID + '-audit-tbody'), auditEntries);
  }

  function applyReadOnlyOverviewState(val) {
    const btn = document.querySelector('[data-action="toggle-readonly-btn"]');
    const card = btn ? btn.closest('.overview-card') : null;
    const metricEl = card ? card.querySelector('.metric') : null;
    const prevDataValue = btn ? btn.getAttribute('data-value') || '' : null;
    const prevAriaPressed = btn ? btn.getAttribute('aria-pressed') : null;
    const prevBtnText = btn ? btn.textContent : null;
    const prevBtnWarn = btn ? btn.classList.contains('warn') : false;
    const prevCardClass = card ? card.className : null;
    const prevMetricText = metricEl ? metricEl.textContent : null;
    if (btn) {
      btn.setAttribute('data-value', val ? 'false' : 'true');
      btn.setAttribute('aria-pressed', val ? 'true' : 'false');
      btn.textContent = 'Read-Only: ' + (val ? 'ON' : 'OFF');
      btn.classList.toggle('warn', val);
    }
    const prevWriteToolStates = [];
    document.querySelectorAll('input[data-action="toggle-tool"]:not([data-ro-allowed="true"])').forEach((cb) => {
      if (cb instanceof HTMLInputElement) {
        const item = cb.closest('.tool-toggle-item');
        prevWriteToolStates.push({
          cb,
          disabled: cb.disabled,
          checked: cb.checked,
          item,
          itemDisabled: item ? item.classList.contains('disabled') : false,
        });
        cb.disabled = Boolean(val);
        if (val) cb.checked = false;
        if (item) item.classList.toggle('disabled', Boolean(val) || !cb.checked);
      }
    });
    if (card) {
      card.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
      card.classList.add(val ? 'status-warn' : 'status-info');
    }
    if (metricEl) metricEl.textContent = val ? 'READ-ONLY' : 'STANDARD';
    return () => {
      if (btn) {
        if (prevDataValue !== null) btn.setAttribute('data-value', prevDataValue);
        if (prevAriaPressed === null) btn.removeAttribute('aria-pressed');
        else btn.setAttribute('aria-pressed', prevAriaPressed);
        if (prevBtnText !== null) btn.textContent = prevBtnText;
        btn.classList.toggle('warn', prevBtnWarn);
      }
      for (const st of prevWriteToolStates) {
        st.cb.disabled = st.disabled;
        st.cb.checked = st.checked;
        if (st.item) st.item.classList.toggle('disabled', st.itemDisabled);
      }
      if (card && prevCardClass !== null) card.className = prevCardClass;
      if (metricEl && prevMetricText !== null) metricEl.textContent = prevMetricText;
    };
  }
  window.lmcpSyncReadOnlyCard = applyReadOnlyOverviewState;

  async function saveSettings(patch) {
    try {
      await window.lmcpPostJson(SETTINGS_ENDPOINT, patch);
      await refreshView();
      return true;
    } catch (err) {
      if (typeof window.showToast === 'function')
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      return false;
    }
  }

  function setNestedPatchValue(target, dottedKey, value) {
    if (!dottedKey.includes('.')) {
      target[dottedKey] = value;
      return;
    }
    const parts = dottedKey.split('.').filter(Boolean);
    let cur = target;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') return;
      if (!cur[seg] || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) {
        cur[seg] = {};
      }
      cur = cur[seg];
    }
    const leaf = parts[parts.length - 1];
    if (!leaf || leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') return;
    cur[leaf] = value;
  }

  function collectAutoSavePatch() {
    const patch = {};
    document.querySelectorAll('[data-autosave-key]').forEach((el) => {
      if ('disabled' in el && el.disabled) return;
      const key = el.getAttribute('data-autosave-key');
      if (!key) return;
      if (el.type === 'checkbox') {
        const invert = el.getAttribute('data-autosave-invert') === 'true';
        setNestedPatchValue(patch, key, invert ? !el.checked : el.checked);
      } else if (el.type === 'number') {
        if (el.value.trim() === '') return;
        const n = Number(el.value);
        if (Number.isFinite(n)) setNestedPatchValue(patch, key, n);
      } else {
        setNestedPatchValue(patch, key, el.value);
      }
    });
    return patch;
  }

  function notifyRefreshError(msg) {
    const now = Date.now();
    if (now - lastRefreshErrorAt < 10000) return;
    lastRefreshErrorAt = now;
    if (typeof window.showToast === 'function') {
      window.showToast('Refresh failed: ' + msg, { type: 'error' });
    }
  }

  function queueRefreshIds(onlySectionIds) {
    if (!Array.isArray(onlySectionIds) || onlySectionIds.length === 0) {
      pendingSectionIds = null;
      return;
    }
    if (!refreshPending) {
      pendingSectionIds = new Set(onlySectionIds);
    } else if (pendingSectionIds !== null) {
      for (const sid of onlySectionIds) pendingSectionIds.add(sid);
    }
  }

  async function refreshView(onlySectionIds) {
    const targetIds =
      Array.isArray(onlySectionIds) && onlySectionIds.length > 0
        ? onlySectionIds
        : Array.isArray(cfg.refreshSectionIds)
          ? cfg.refreshSectionIds
          : [];
    if (refreshInFlight) {
      queueRefreshIds(onlySectionIds);
      refreshPending = true;
      return;
    }
    refreshInFlight = true;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    const timeoutId = controller
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, 15000)
      : null;
    try {
      const res = await fetch(window.location.pathname, {
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });
      if (!res.ok) {
        notifyRefreshError('HTTP ' + res.status);
        return;
      }
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      for (const id of targetIds) {
        const nextEl = doc.getElementById(id);
        const curEl = document.getElementById(id);
        if (nextEl && curEl) {
          const hasOpenDialog = Boolean(curEl.querySelector('dialog[open]') || curEl.closest('dialog[open]'));
          const auditDataEl = nextEl.querySelector('#' + SERVICE_ID + '-audit-data');
          if (auditDataEl && auditDataEl.textContent) {
            try {
              const parsedAudit = JSON.parse(auditDataEl.textContent);
              if (hasOpenDialog) {
                pendingAuditEntries = parsedAudit;
              } else {
                auditEntries = parsedAudit;
                pendingAuditEntries = null;
              }
            } catch (err) {
              console.warn('[local-mcp] Failed to parse audit entries payload:', err);
            }
          } else if (!hasOpenDialog && pendingAuditEntries !== null && id === 'sec-' + SERVICE_ID + '-audit') {
            auditEntries = pendingAuditEntries;
            pendingAuditEntries = null;
          }
          if (hasOpenDialog) {
            continue;
          }
          if (id === 'sec-' + SERVICE_ID + '-audit' || id === 'sec-' + SERVICE_ID + '-agent') {
            continue;
          }
          const active = document.activeElement;
          const activeState =
            active &&
            (active instanceof HTMLInputElement ||
              active instanceof HTMLSelectElement ||
              active instanceof HTMLTextAreaElement) &&
            (!(active instanceof HTMLInputElement) || active.type !== 'checkbox') &&
            curEl.contains(active)
              ? {
                  el: active,
                  value: active.value,
                  checked: active instanceof HTMLInputElement ? active.checked : false,
                  start:
                    active instanceof HTMLTextAreaElement ||
                    (active instanceof HTMLInputElement &&
                      /^(text|search|url|tel|password)$/i.test(active.type || 'text'))
                      ? active.selectionStart
                      : null,
                  end:
                    active instanceof HTMLTextAreaElement ||
                    (active instanceof HTMLInputElement &&
                      /^(text|search|url|tel|password)$/i.test(active.type || 'text'))
                      ? active.selectionEnd
                      : null,
                }
              : null;
          if (curEl.className !== nextEl.className) {
            curEl.className = nextEl.className;
          }
          const curDetMap = new Map();
          curEl.querySelectorAll('details[data-section-id]').forEach((cd) => {
            if (cd instanceof HTMLDetailsElement) {
              const key = cd.getAttribute('data-section-id');
              if (key) curDetMap.set(key, cd.open);
            }
          });
          nextEl.querySelectorAll('details[data-section-id]').forEach((nd) => {
            if (nd instanceof HTMLDetailsElement) {
              const key = nd.getAttribute('data-section-id');
              if (key && curDetMap.has(key)) {
                if (curDetMap.get(key)) nd.setAttribute('open', '');
                else nd.removeAttribute('open');
              }
            }
          });
          if (curEl.innerHTML !== nextEl.innerHTML) {
            if (window.Idiomorph && typeof window.Idiomorph.morph === 'function') {
              window.Idiomorph.morph(curEl, nextEl, {
                morphStyle: 'innerHTML',
                ignoreActiveValue: true,
                restoreFocus: true,
                callbacks: {
                  beforeNodeMorphed(oldNode, newNode) {
                    if (
                      oldNode &&
                      typeof oldNode.hasAttribute === 'function' &&
                      oldNode.hasAttribute('data-idiomorph-ignore')
                    ) {
                      return false;
                    }
                    if (oldNode && oldNode.tagName === 'DIALOG' && oldNode.open) {
                      return false;
                    }
                    if (activeState && oldNode === activeState.el) {
                      return false;
                    }
                    if (oldNode instanceof HTMLDetailsElement && newNode instanceof HTMLDetailsElement) {
                      const oldKey = oldNode.getAttribute('data-section-id');
                      const newKey = newNode.getAttribute('data-section-id');
                      if ((!oldKey && !newKey) || oldKey === newKey) {
                        if (oldNode.open) newNode.setAttribute('open', '');
                        else newNode.removeAttribute('open');
                      }
                    }
                    return true;
                  },
                },
              });
              if (activeState && activeState.el && activeState.el.isConnected) {
                if (activeState.el.value !== activeState.value) activeState.el.value = activeState.value;
                if (activeState.el instanceof HTMLInputElement && activeState.el.checked !== activeState.checked) {
                  activeState.el.checked = activeState.checked;
                }
                if (
                  typeof activeState.start === 'number' &&
                  typeof activeState.end === 'number' &&
                  typeof activeState.el.setSelectionRange === 'function'
                ) {
                  try {
                    activeState.el.setSelectionRange(activeState.start, activeState.end);
                  } catch {
                    // Ignore inputs that disallow selection ranges.
                  }
                }
              }
            } else if (!activeState) {
              curEl.innerHTML = nextEl.innerHTML;
            }
          }
          const urlsDataEl = nextEl.querySelector('#' + SERVICE_ID + '-urls-data');
          if (urlsDataEl && urlsDataEl.textContent) {
            try {
              const nextUrls = JSON.parse(urlsDataEl.textContent);
              connectorUrls = {
                publicMcp: nextUrls.publicMcp || '',
                publicSse: nextUrls.publicSse || '',
                localMcp: nextUrls.localMcp || '',
              };
              activeConnectUrl = nextUrls.activeConnectUrl || '';
            } catch (err) {
              console.warn('[local-mcp] Failed to parse connect URLs payload:', err);
            }
          }
        }
      }
      // Re-sync currentDisabledTools and group checkboxes from freshly rendered per-tool checkboxes
      const toolCbs = document.querySelectorAll('input[data-action="toggle-tool"][data-tool]');
      if (toolCbs.length > 0) {
        const nextDisabled = new Set();
        toolCbs.forEach((cb) => {
          if (cb instanceof HTMLInputElement) {
            const tn = cb.getAttribute('data-tool');
            if (!tn) return;
            if (!cb.disabled && !cb.checked) {
              nextDisabled.add(tn);
            } else if (cb.disabled && currentDisabledTools.has(tn)) {
              nextDisabled.add(tn);
            }
          }
        });
        currentDisabledTools = nextDisabled;
      }
      syncToolGroupCheckboxes(document);
      if (typeof window.lmcpInitCollapsibleSections === 'function') {
        window.lmcpInitCollapsibleSections();
      }
      renderConnector();
      renderAuditTable();
      window.dispatchEvent(new CustomEvent('lmcp:view-refreshed'));
    } catch (err) {
      notifyRefreshError(timedOut ? 'Request timed out' : err && err.message ? err.message : String(err));
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      refreshInFlight = false;
      if (refreshPending) {
        const nextIds = pendingSectionIds ? Array.from(pendingSectionIds) : undefined;
        refreshPending = false;
        pendingSectionIds = null;
        void refreshView(nextIds);
      }
    }
  }

  document.addEventListener('change', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.id === 'filter-' + SERVICE_ID + '-outcome') {
      renderAuditTable();
      return;
    }
    const action = target.getAttribute('data-action');
    if (action === 'toggle-tool') {
      const tool = target.getAttribute('data-tool');
      if (!tool || !(target instanceof HTMLInputElement)) return;
      const nextChecked = target.checked;
      const pill = target.closest('.tool-toggle-item');
      if (pill) pill.classList.toggle('disabled', !nextChecked);
      if (nextChecked) currentDisabledTools.delete(tool);
      else currentDisabledTools.add(tool);
      syncToolGroupCheckboxes(target.closest('.subpanel[data-tool-group]') || document);
      target.disabled = true;
      void saveSettings({ disabledTools: Array.from(currentDisabledTools) }).then((ok) => {
        target.disabled = false;
        if (!ok) {
          target.checked = !nextChecked;
          if (pill) pill.classList.toggle('disabled', nextChecked);
          if (nextChecked) currentDisabledTools.add(tool);
          else currentDisabledTools.delete(tool);
          syncToolGroupCheckboxes(target.closest('.subpanel[data-tool-group]') || document);
        }
      });
      return;
    }
    if (action === 'toggle-tool-group') {
      if (!(target instanceof HTMLInputElement)) return;
      const panel = target.closest('.subpanel[data-tool-group]');
      if (!panel) return;
      const nextChecked = target.checked;
      target.indeterminate = false;
      const childCbs = Array.from(panel.querySelectorAll('input[data-action="toggle-tool"][data-tool]')).filter(
        (cb) => cb instanceof HTMLInputElement && !cb.disabled
      );
      if (childCbs.length === 0) return;
      const prevStates = childCbs.map((cb) => ({
        cb,
        checked: cb.checked,
        disabled: cb.disabled,
        tool: cb.getAttribute('data-tool') || '',
      }));
      const prevTargetDisabled = target.disabled;
      for (const { cb, tool } of prevStates) {
        cb.checked = nextChecked;
        const pill = cb.closest('.tool-toggle-item');
        if (pill) pill.classList.toggle('disabled', !nextChecked);
        if (tool) {
          if (nextChecked) currentDisabledTools.delete(tool);
          else currentDisabledTools.add(tool);
        }
      }
      syncToolGroupCheckboxes(panel);
      target.disabled = true;
      for (const { cb } of prevStates) cb.disabled = true;
      void saveSettings({ disabledTools: Array.from(currentDisabledTools) }).then((ok) => {
        target.disabled = prevTargetDisabled;
        for (const { cb, disabled: wasDisabled } of prevStates) cb.disabled = wasDisabled;
        if (!ok) {
          for (const { cb, checked, tool } of prevStates) {
            cb.checked = checked;
            const pill = cb.closest('.tool-toggle-item');
            if (pill) pill.classList.toggle('disabled', !checked);
            if (tool) {
              if (checked) currentDisabledTools.delete(tool);
              else currentDisabledTools.add(tool);
            }
          }
          syncToolGroupCheckboxes(panel);
        }
      });
      return;
    }
    if (target.hasAttribute('data-autosave-key')) {
      clearTimeout(saveTimer);
      const isCheckbox = target instanceof HTMLInputElement && target.type === 'checkbox';
      const isRoToggle = isCheckbox && target.getAttribute('data-autosave-key') === 'readOnly';
      const prevChecked = isCheckbox ? !target.checked : null;
      const toggleField = isCheckbox ? target.closest('.toggle-field') : null;
      const prevDangerState = toggleField ? toggleField.classList.contains('danger-state') : null;
      const titleEl = toggleField ? toggleField.querySelector('.toggle-title') : null;
      const prevTitleText = titleEl ? titleEl.textContent : null;
      const rollbackRo = isRoToggle ? applyReadOnlyOverviewState(target.checked) : null;
      const patchPayload = collectAutoSavePatch();
      const prevDisabled = isCheckbox ? target.disabled : false;
      if (isCheckbox) target.disabled = true;
      void saveSettings(patchPayload).then((ok) => {
        if (isCheckbox) target.disabled = prevDisabled;
        if (!ok) {
          if (rollbackRo) rollbackRo();
          if (isCheckbox && prevChecked !== null) {
            target.checked = prevChecked;
            if (toggleField && prevDangerState !== null) {
              toggleField.classList.toggle('danger-state', prevDangerState);
            }
            if (titleEl && prevTitleText !== null) {
              titleEl.textContent = prevTitleText;
            }
          }
        }
      });
      return;
    }
    if (__hooks && typeof __hooks.onChange === 'function') {
      __hooks.onChange(ev, target, action);
    }
  });

  document.addEventListener('input', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.id === 'search-' + SERVICE_ID + '-audit') {
      renderAuditTable();
      return;
    }
    if (target.hasAttribute('data-autosave-key') && target instanceof HTMLInputElement && target.type !== 'checkbox') {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        void saveSettings(collectAutoSavePatch());
      }, 400);
    }
  });

  document.addEventListener('keydown', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.getAttribute('data-action') === 'reveal-qr' && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      target.click();
    }
  });

  document.addEventListener('click', async (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    if (action === 'reveal-qr') {
      clearTimeout(qrRevealTimer);
      qrRevealUntil = Date.now() + 30000;
      renderConnector();
      const capEl = document.getElementById(SERVICE_ID + '-qr-caption');
      if (capEl) capEl.textContent = 'Visible for 30s — Scan for ' + SERVICE_LABEL + ' MCP URL';
      qrRevealTimer = setTimeout(() => {
        qrRevealUntil = 0;
        renderConnector();
        const currentCapEl = document.getElementById(SERVICE_ID + '-qr-caption');
        if (currentCapEl) currentCapEl.textContent = 'Scan for ' + SERVICE_LABEL + ' MCP URL';
      }, 30000);
      return;
    }
    if (action === 'toggle-reveal') {
      revealToken = !revealToken;
      btn.setAttribute('aria-pressed', revealToken ? 'true' : 'false');

      if (typeof buildHooks === 'function') {
        __hooks =
          buildHooks({
            SERVICE_ID,
            SERVICE_LABEL,
            SNIPPET_NAME,
            SETTINGS_ENDPOINT,
            saveSettings,
            refreshView,
            queueRefreshIds,
            escHtml,
            renderAuditTable,
            renderConnector,
            collectAutoSavePatch,
            setNestedPatchValue,
            syncToolGroupCheckboxes,
            getAuditEntries: () => auditEntries,
            setAuditEntries: (v) => {
              auditEntries = v;
            },
          }) || null;
      }
      renderConnector();
      return;
    }
    if (action === 'rotate-token') {
      const confirmed = await window.lmcpConfirm({
        title: 'Rotate Connector Token',
        message: 'Generate a new connector token and invalidate the current one?',
        details:
          'Existing MCP URLs and client snippets using the old token will immediately stop working with HTTP 403.',
        confirmLabel: 'Rotate Token',
        cancelLabel: 'Cancel',
        danger: true,
      });
      if (!confirmed) return;
      if (btn instanceof HTMLButtonElement) btn.disabled = true;
      try {
        const r = await fetch('/api/token/rotate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        if (!r.ok) {
          if (typeof window.showToast === 'function') window.showToast('Error: HTTP ' + r.status, { type: 'error' });
          return;
        }
        location.reload();
      } catch (err) {
        if (typeof window.showToast === 'function')
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        if (btn instanceof HTMLButtonElement) btn.disabled = false;
      }
      return;
    }
    if (action === 'copy-url') {
      const kind = btn.getAttribute('data-url-kind');
      const raw = kind ? connectorUrls[kind] : '';
      if (raw && typeof window.lmcpCopyWithToast === 'function') {
        await window.lmcpCopyWithToast(raw, {
          successMessage: 'Copied URL to clipboard',
          errorMessage: 'Clipboard blocked; copy from the Shared Dashboard.',
        });
      }
      return;
    }
    if (action === 'copy-snippet') {
      const kind = btn.getAttribute('data-snippet') || 'web';
      const label = (btn.textContent || 'Client').trim();
      if (typeof window.lmcpCopyWithToast === 'function') {
        await window.lmcpCopyWithToast(buildSnippet(kind, true), {
          successMessage: 'Copied ' + label + ' snippet to clipboard',
          errorMessage: 'Clipboard blocked; copy from the Shared Dashboard.',
        });
      }
      return;
    }
    if (action === 'toggle-readonly-btn') {
      const val = btn.getAttribute('data-value') === 'true';
      const roCb = document.querySelector('input[data-autosave-key="readOnly"]');
      const prevRoCb = roCb instanceof HTMLInputElement ? roCb.checked : null;
      if (roCb instanceof HTMLInputElement) roCb.checked = val;
      const rollback = applyReadOnlyOverviewState(val);
      const prevBtnDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
      if (btn instanceof HTMLButtonElement) btn.disabled = true;
      try {
        const ok = await saveSettings({ readOnly: val });
        if (!ok) {
          if (roCb instanceof HTMLInputElement && prevRoCb !== null) roCb.checked = prevRoCb;
          rollback();
        }
      } finally {
        if (btn instanceof HTMLButtonElement) btn.disabled = prevBtnDisabled;
      }
      return;
    }
    if (action === 'toggle-elevated') {
      if (typeof window.lmcpToggleElevated === 'function') {
        await window.lmcpToggleElevated(btn, () => refreshView());
      }
      return;
    }
    if (action === 'toggle-service') {
      const sid = btn.getAttribute('data-service') || '';
      const enabled = btn.getAttribute('data-enabled') === 'true';
      const card = btn.closest('.overview-card');
      const metricEl = card ? card.querySelector('.metric') : null;
      const prevMetricText = metricEl ? metricEl.textContent : null;
      const labelSpan = btn.querySelector('.btn-label-hide-sm');
      const hadLabelSpan = Boolean(labelSpan);
      const hasSvg = Boolean(btn.querySelector('svg'));
      const prevBtnText = labelSpan ? labelSpan.textContent : btn.textContent;
      const prevAriaLabel = btn.getAttribute('aria-label');
      const prevTooltip = btn.getAttribute('data-tooltip');
      const prevAriaPressed = btn.getAttribute('aria-pressed');
      const prevDangerHover = btn.classList.contains('btn-danger-hover');
      const prevDataEnabled = btn.getAttribute('data-enabled') || '';
      const setToggleBtnState = (isOn) => {
        const labelText = isOn ? 'Disable' : 'Enable';
        const targetSpan = btn.querySelector('.btn-label-hide-sm');
        if (targetSpan) {
          targetSpan.textContent = labelText;
        } else if (hasSvg) {
          const sp = document.createElement('span');
          sp.className = 'btn-label-hide-sm';
          sp.textContent = labelText;
          btn.appendChild(sp);
        } else {
          btn.textContent = labelText;
        }
        btn.setAttribute('aria-label', labelText + ' ' + sid);
        btn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
        btn.setAttribute('data-tooltip', labelText + ' the ' + sid + ' service.');
        btn.classList.toggle('danger', isOn);
        btn.classList.toggle('btn-danger-hover', isOn);
        btn.setAttribute('data-enabled', isOn ? 'false' : 'true');
      };
      const statusCard = metricEl ? metricEl.closest('.overview-card') : btn.closest('.overview-card');
      const prevCardClass = statusCard ? statusCard.className : null;
      const prevDanger = btn.classList.contains('danger');
      const prevBtnDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
      if (btn instanceof HTMLButtonElement) btn.disabled = true;
      setToggleBtnState(enabled);
      if (metricEl && prevMetricText !== 'STOPPED') {
        metricEl.textContent = enabled ? 'RUNNING' : 'DISABLED';
      }
      if (statusCard && prevMetricText !== 'STOPPED') {
        statusCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
        if (enabled) statusCard.classList.add('status-ok');
      }
      try {
        const resp = await window.lmcpPostJson('/api/services/' + encodeURIComponent(sid) + '/enable', { enabled });
        const resObj = resp && resp.result ? resp.result : null;
        const actualEnabled = resObj && typeof resObj.enabled === 'boolean' ? resObj.enabled : enabled;
        setToggleBtnState(actualEnabled);
        if (metricEl && prevMetricText !== 'STOPPED') {
          const rawState =
            resObj && resObj.status && typeof resObj.status.state === 'string'
              ? resObj.status.state.toUpperCase().replace(/_/g, ' ')
              : actualEnabled
                ? 'RUNNING'
                : 'DISABLED';
          metricEl.textContent = actualEnabled ? rawState : 'DISABLED';
        }
        if (typeof window.showToast === 'function') {
          window.showToast((actualEnabled ? 'Enabled ' : 'Disabled ') + sid, { type: 'success' });
        }
        await refreshView();
      } catch (err) {
        if (statusCard && prevCardClass !== null) statusCard.className = prevCardClass;
        btn.classList.toggle('danger', prevDanger);
        const targetSpan = btn.querySelector('.btn-label-hide-sm');
        if (targetSpan && !hadLabelSpan) targetSpan.remove();
        else if (targetSpan) targetSpan.textContent = prevBtnText;
        else if (!hasSvg) btn.textContent = prevBtnText;
        if (prevAriaLabel === null) btn.removeAttribute('aria-label');
        else btn.setAttribute('aria-label', prevAriaLabel);
        if (prevAriaPressed === null) btn.removeAttribute('aria-pressed');
        else btn.setAttribute('aria-pressed', prevAriaPressed);
        if (prevTooltip === null) btn.removeAttribute('data-tooltip');
        else btn.setAttribute('data-tooltip', prevTooltip);
        btn.classList.toggle('btn-danger-hover', prevDangerHover);
        btn.setAttribute('data-enabled', prevDataEnabled);
        if (metricEl && prevMetricText !== null) metricEl.textContent = prevMetricText;
        if (typeof window.showToast === 'function') {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      } finally {
        if (btn instanceof HTMLButtonElement) btn.disabled = prevBtnDisabled;
      }
      return;
    }
    if (action === 'restart-service') {
      const sid = btn.getAttribute('data-service');
      const mode = btn.getAttribute('data-mode') || 'quick';
      if (btn instanceof HTMLButtonElement) btn.disabled = true;
      try {
        await window.lmcpPostJson('/api/services/' + encodeURIComponent(sid || '') + '/restart', { mode });
        if (typeof window.showToast === 'function') window.showToast('Service restarted (' + mode + ')');
        await refreshView();
      } catch (err) {
        if (typeof window.showToast === 'function')
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        if (btn instanceof HTMLButtonElement) btn.disabled = false;
      }
      return;
    }
    if (action === 'self-repair-service') {
      const sid = btn.getAttribute('data-service') || SERVICE_ID;
      const label = sid === SERVICE_ID ? SERVICE_LABEL : sid;
      if (typeof window.lmcpRunSelfRepair === 'function') {
        await window.lmcpRunSelfRepair({
          serviceId: sid,
          title: label + ' Self-Repair',
          triggerBtn: btn,
          onComplete: async (result) => {
            await refreshView();
            window.dispatchEvent(new CustomEvent('lmcp:service-repaired', { detail: { serviceId: sid, result } }));
          },
        });
      }
      return;
    }
    if (action === 'clear-audit') {
      const confirmed = await window.lmcpConfirm({
        title: 'Clear Audit Log',
        message: 'Clear all entries from the audit log view?',
        confirmLabel: 'Clear Log',
        cancelLabel: 'Cancel',
        danger: true,
      });
      if (!confirmed) return;
      try {
        await window.lmcpPostJson('/api/audit/clear', {});
        auditEntries = [];
        pendingAuditEntries = null;
        renderAuditTable();
        if (typeof window.showToast === 'function') window.showToast('Audit view cleared');
      } catch (err) {
        if (typeof window.showToast === 'function')
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      }
      return;
    }
    if (action === 'dismiss-setup' || action === 'reopen-setup') {
      const dismissed = action === 'dismiss-setup';
      const secSetup = document.getElementById('sec-setup');
      const reopenBtn = document.getElementById('btn-reopen-setup');
      const pageId = (secSetup && secSetup.getAttribute('data-setup-page')) || SERVICE_ID;
      const prevSecHidden = secSetup ? secSetup.classList.contains('hidden') : null;
      const prevBtnHidden = reopenBtn ? reopenBtn.classList.contains('hidden') : null;
      const prevBtnDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
      if (btn instanceof HTMLButtonElement) btn.disabled = true;
      if (secSetup) secSetup.classList.toggle('hidden', dismissed);
      if (reopenBtn) reopenBtn.classList.toggle('hidden', !dismissed);
      try {
        await window.lmcpPostJson('/api/settings', { dashboardSetupDismissedPages: { [pageId]: dismissed } });
        if (typeof window.showToast === 'function') {
          window.showToast(dismissed ? 'Setup Guide hidden (re-open anytime from header)' : 'Setup Guide reopened');
        }
      } catch (err) {
        if (secSetup && prevSecHidden !== null) secSetup.classList.toggle('hidden', prevSecHidden);
        if (reopenBtn && prevBtnHidden !== null) reopenBtn.classList.toggle('hidden', prevBtnHidden);
        if (typeof window.showToast === 'function') {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      } finally {
        if (btn instanceof HTMLButtonElement) btn.disabled = prevBtnDisabled;
      }
      return;
    }
    if (action === 'setup-step') {
      const stepId = btn.getAttribute('data-step-id');
      const stepVal = btn.getAttribute('data-step-val') || 'done';
      if (!stepId) return;
      const prevBtnDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
      if (btn instanceof HTMLButtonElement) btn.disabled = true;
      try {
        await window.lmcpPostJson('/api/settings', { dashboardSetupSteps: { [stepId]: stepVal } });
        await refreshView();
      } catch (err) {
        if (typeof window.showToast === 'function') {
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        }
      } finally {
        if (btn instanceof HTMLButtonElement) btn.disabled = prevBtnDisabled;
      }
      return;
    }
    if (__hooks && typeof __hooks.onAction === 'function') {
      await __hooks.onAction(ev, btn, action);
    }
  });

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
        const svcId = sel.getAttribute('data-toolset-profile-service') || SERVICE_ID;
        const statusEl = document.getElementById('toolset-profile-status-' + svcId);
        const prevDisabled = Boolean(sel.disabled);
        inFlight = true;
        sel.disabled = true;
        if (statusEl) statusEl.textContent = 'Updating toolset profile...';
        try {
          await window.lmcpPostJson('/api/settings', { services: { [svcId]: { toolsetProfile: nextVal } } });
          prevVal = nextVal;
          if (statusEl) statusEl.textContent = 'Toolset profile updated to ' + nextVal + '.';
          window.showToast('Toolset profile updated to ' + nextVal, { type: 'success' });
          await refreshView();
        } catch (err) {
          sel.value = prevVal;
          if (statusEl) statusEl.textContent = 'Failed to update toolset profile.';
          window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          inFlight = false;
          sel.disabled = prevDisabled;
        }
      });
    });
  }
  wireToolsetProfileControls();
  window.addEventListener('lmcp:view-refreshed', wireToolsetProfileControls);

  const hydratedSparklines = new WeakMap();
  function lmcpInitSparklines() {
    document.querySelectorAll('.telemetry-sparkline-card[data-sparkline-id]').forEach((card) => {
      if (!(card instanceof HTMLElement)) return;
      const raw = card.getAttribute('data-sparkline-values') || '[]';
      const prevRaw = hydratedSparklines.get(card);
      if (prevRaw === raw) return;
      hydratedSparklines.set(card, raw);
      const canvas = card.querySelector('.telemetry-sparkline-canvas');
      if (!(canvas instanceof HTMLElement)) return;
      let vals = [];
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) vals = parsed.filter((n) => typeof n === 'number' && Number.isFinite(n));
      } catch {
        vals = [];
      }
      if (vals.length === 0) {
        canvas.removeAttribute('role');
        canvas.setAttribute('aria-hidden', 'true');
        canvas.innerHTML = '<span class="meta">No data yet</span>';
        return;
      }
      const title = (card.querySelector('.telemetry-sparkline-title')?.textContent || 'Telemetry').trim();
      const latest = (card.querySelector('.telemetry-sparkline-latest')?.textContent || '').trim();
      canvas.setAttribute('role', 'img');
      canvas.removeAttribute('aria-hidden');
      canvas.setAttribute('aria-label', title + ' sparkline (' + latest + ')');
      canvas.innerHTML = '';
      const uPlotCtor = /** @type {any} */ (window).uPlot;
      if (typeof uPlotCtor === 'function' && vals.length >= 2) {
        const xs = vals.map((_, i) => i);
        const width = Math.max(160, Math.floor(canvas.clientWidth || 240));
        const plot = new uPlotCtor(
          {
            width,
            height: 56,
            legend: { show: false },
            cursor: { show: false },
            axes: [{ show: false }, { show: false }],
            series: [{}, { stroke: 'currentColor', width: 2 }],
          },
          [xs, vals],
          canvas
        );
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(() => {
            if (!document.contains(canvas)) {
              ro.disconnect();
              return;
            }
            const nextW = Math.max(160, Math.floor(canvas.clientWidth || 240));
            plot.setSize({ width: nextW, height: 56 });
          });
          ro.observe(canvas);
        }
        return;
      }
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      const span = max - min || 1;
      const pts = vals
        .map((v, i) => {
          const x = vals.length === 1 ? 120 : Math.round((i / (vals.length - 1)) * 236) + 2;
          const y = Math.round(52 - ((v - min) / span) * 46);
          return x + ',' + y;
        })
        .join(' ');
      canvas.innerHTML =
        '<svg viewBox="0 0 240 56" width="100%" height="56" preserveAspectRatio="none" aria-hidden="true">' +
        '<polyline fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="' +
        pts +
        '"/></svg>';
    });
  }
  window.lmcpInitSparklines = lmcpInitSparklines;
  lmcpInitSparklines();
  window.addEventListener('lmcp:view-refreshed', lmcpInitSparklines);

  window.lmcpRefreshView = refreshView;
  window.lmcpRunConfirmToggle = async function lmcpRunConfirmToggle(opts) {
    const el = opts && opts.el;
    if (!(el instanceof HTMLInputElement)) return false;
    const nextVal = Boolean(opts.nextVal);
    const prevDisabled = Boolean(el.disabled);
    const syncVisual = typeof opts.syncVisual === 'function' ? opts.syncVisual : null;
    el.disabled = true;
    try {
      if (typeof opts.confirm === 'function') {
        const approved = await opts.confirm();
        if (!approved) {
          el.checked = !nextVal;
          if (syncVisual) syncVisual(!nextVal);
          return false;
        }
      }
      if (syncVisual) syncVisual(nextVal);
      const rollbackHook = typeof opts.beforePost === 'function' ? opts.beforePost() : null;
      try {
        await window.lmcpPostJson(opts.url, opts.payload);
        if (opts.successMessage) {
          window.showToast(opts.successMessage, opts.toastOptions || undefined);
        }
        if (typeof opts.afterSave === 'function') {
          await opts.afterSave();
        } else {
          await refreshView();
        }
        return true;
      } catch (err) {
        el.checked = !nextVal;
        if (syncVisual) syncVisual(!nextVal);
        if (typeof rollbackHook === 'function') rollbackHook();
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        return false;
      }
    } finally {
      el.disabled = prevDisabled;
    }
  };
  window.lmcpRefreshSections = refreshView;
  window.addEventListener('lmcp:state', () => {
    void refreshView();
  });
  window.addEventListener('lmcp:request-refresh', () => {
    void refreshView();
  });
  window.addEventListener('lmcp:reconnected', () => {
    void refreshView();
  });
  window.addEventListener('lmcp:entry', (ev) => {
    const e = ev.detail;
    if (!e || String(e.transport || '') !== SERVICE_ID) return;
    auditEntries.unshift(e);
    if (auditEntries.length > 150) auditEntries.length = 150;
    renderAuditTable();
  });
  window.addEventListener('lmcp:cleared', () => {
    auditEntries = [];
    pendingAuditEntries = null;
    renderAuditTable();
  });
};
