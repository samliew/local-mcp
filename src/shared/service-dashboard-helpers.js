// @ts-check
import { renderAuditRowsHtml, renderAuditTableHeadHtml } from './audit-formatter.js';
import { formatIsoFallback, renderLocalTimestampAttrs } from './dashboard-datetime.js';
import { ICONS, renderSwitchHtml, renderTableWrapHtml } from './dashboard-icons.js';
import { COPY_ICON_SVG, escapeHtml, maskConnectorUrl } from './dashboard-shell.js';

/**
 * Computes `open` attribute for a collapsible `<details>` section.
 *
 * @param {Record<string, boolean> | undefined} collapsedMap
 * @param {string} id
 * @returns {string}
 */
export function sectionOpenAttr(collapsedMap, id) {
  return collapsedMap?.[id] ? '' : ' open';
}

/**
 * Formats an ISO timestamp into `HH:MM:SS` for SSR log lines.
 *
 * @param {string | undefined} iso
 * @returns {string}
 */
export function formatLogTime(iso) {
  return formatIsoFallback(iso, 'time');
}

/**
 * Renders SSR HTML lines for a redacted sidecar/process log viewer (`.svc-log-*`).
 *
 * @param {Array<{ timestamp?: string, stream?: string, text?: string }>} logs
 * @param {string} [emptyMessage='No log entries captured yet.']
 * @returns {string}
 */
export function renderLogLinesHtml(logs, emptyMessage = 'No log entries captured yet.') {
  if (!Array.isArray(logs) || logs.length === 0) {
    return `<div class="svc-log-empty" role="status" aria-live="polite">${escapeHtml(emptyMessage)}</div>`;
  }
  return logs
    .map((entry) => {
      const stream = entry.stream === 'stderr' ? 'stderr' : entry.stream === 'system' ? 'system' : 'stdout';
      const badge = stream === 'stderr' ? 'ERR' : stream === 'system' ? 'SYS' : 'OUT';
      const logTs = renderLocalTimestampAttrs(entry.timestamp, { mode: 'time', emptyText: '' });
      return `<div class="svc-log-line"><span class="svc-log-ts nowrap"${logTs.attrs ? ` ${logTs.attrs}` : ''}>${escapeHtml(logTs.text)}</span><span class="svc-log-stream stream-${stream}">${badge}</span><span>${escapeHtml(String(entry.text ?? ''))}</span></div>`;
    })
    .join('\n');
}

/**
 * Generates a reusable client `<script>` for a redacted process/sidecar log viewer
 * (`window.lmcpLogViewers[opts.id]`), supporting stream filtering, scroll-to-bottom
 * preservation, refresh/copy helpers, and `lmcp:view-refreshed` hydration.
 *
 * @param {{
 *   id: string,
 *   boxId: string,
 *   countId: string,
 *   streamSelectId: string,
 *   logsEndpoint: string,
 *   emptyMessage: string,
 *   errorLabel: string,
 *   noLogsMessage: string,
 *   initialLogs?: Array<{ timestamp?: string, stream?: string, text?: string }>,
 *   quietInitialLoad?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderLogViewerClientScript(opts) {
  const idJson = JSON.stringify(opts.id).replace(/</g, '\\u003c');
  const boxIdJson = JSON.stringify(opts.boxId).replace(/</g, '\\u003c');
  const countIdJson = JSON.stringify(opts.countId).replace(/</g, '\\u003c');
  const selectIdJson = JSON.stringify(opts.streamSelectId).replace(/</g, '\\u003c');
  const endpointJson = JSON.stringify(opts.logsEndpoint).replace(/</g, '\\u003c');
  const emptyJson = JSON.stringify(opts.emptyMessage).replace(/</g, '\\u003c');
  const errLabelJson = JSON.stringify(opts.errorLabel).replace(/</g, '\\u003c');
  const noLogsJson = JSON.stringify(opts.noLogsMessage).replace(/</g, '\\u003c');
  const quietJson = JSON.stringify(Boolean(opts.quietInitialLoad));
  const initialLogsJson = JSON.stringify(Array.isArray(opts.initialLogs) ? opts.initialLogs : []).replace(
    /</g,
    '\\u003c'
  );

  return `<script>
    (function () {
      const VIEWER_ID = ${idJson};
      const BOX_ID = ${boxIdJson};
      const COUNT_ID = ${countIdJson};
      const SELECT_ID = ${selectIdJson};
      const LOGS_ENDPOINT = ${endpointJson};
      const EMPTY_MSG = ${emptyJson};
      const ERR_LABEL = ${errLabelJson};
      const NO_LOGS_MSG = ${noLogsJson};
      const QUIET_INIT = ${quietJson};
      const MAX_CACHED_LOGS = 500;
      const rawInitLogs = ${initialLogsJson};
      let cachedLogs = Array.isArray(rawInitLogs) && rawInitLogs.length > MAX_CACHED_LOGS ? rawInitLogs.slice(-MAX_CACHED_LOGS) : (Array.isArray(rawInitLogs) ? rawInitLogs : []);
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
              ? ' data-local-ts="' + esc(e.timestamp) + '" data-local-ts-mode="time" data-tooltip="' + esc(fmt.full) + '" title="' + esc(fmt.full) + '"'
              : '';
            return (
              '<div class="svc-log-line">' +
              '<span class="svc-log-ts nowrap"' + tsAttrs + '>' + esc(fmt.text) + '</span>' +
              '<span class="svc-log-stream stream-' + stream + '">' + badge + '</span>' +
              '<span>' + esc(String(e.text || '')) + '</span>' +
              '</div>'
            );
          })
          .join('');
        if (wasNearBottom) box.scrollTop = box.scrollHeight;
      }

      async function load(quiet = false) {
        const seq = ++loadSeq;
        if (loadAbort) {
          try { loadAbort.abort(); } catch {}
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
              window.showToast('Failed to load ' + ERR_LABEL + ': ' + ((data && data.error) || ('HTTP ' + r.status)), {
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
              'Failed to load ' + ERR_LABEL + ': ' + (timedOut ? 'Request timed out' : (err instanceof Error ? err.message : String(err))),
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
          await window.lmcpCopyWithToast(lines.join('\\n'), {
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
    })();
  </script>`;
}

/**
 * Renders a shared collapsible Screenshots Gallery section (with Clear Gallery inside `.sec-body`
 * and a zoomed lightbox overlay) for services that capture screenshots (`browser`, `desktop`).
 *
 * @param {{
 *   serviceId: string,
 *   sectionId: string,
 *   emptyText: string,
 *   collapsedMap?: Record<string, boolean>,
 *   screenshots?: Array<{ id: string, toolName: string, timestamp?: string, optimizedBytes?: number, originalBytes?: number }>,
 *   prefixIds?: boolean,
 *   includeDataScript?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderScreenshotGallerySectionHtml(opts) {
  const sid = escapeHtml(opts.serviceId);
  const idPrefix = opts.prefixIds === false ? '' : `${sid}-`;
  const secId = escapeHtml(opts.sectionId);
  const shots = Array.isArray(opts.screenshots) ? opts.screenshots : [];
  const shotsJson = JSON.stringify(shots).replace(/</g, '\\u003c');
  const dataScriptHtml =
    opts.includeDataScript === false
      ? ''
      : `\n          <script type="application/json" id="${idPrefix}shots-data">${shotsJson}</script>`;
  return `
    <div id="${secId}" class="card section">
      <details class="sec-details" data-section-id="${secId}"${sectionOpenAttr(opts.collapsedMap, opts.sectionId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Screenshots</span>
        </summary>
        <div class="sec-body">
          <div class="controls mt-0 mb-10">
            <button type="button" id="${idPrefix}btn-clear-shots" class="btn btn-sm" data-tooltip="Clear all captured screenshots from this live gallery.">Clear</button>
          </div>
          <div id="${idPrefix}shots-empty" class="meta${shots.length > 0 ? ' hidden' : ''}" role="status" aria-live="polite">${escapeHtml(opts.emptyText)}</div>
          <div id="${idPrefix}shots-strip" class="shots-strip"></div>${dataScriptHtml}
        </div>
      </details>
    </div>
    <dialog id="${idPrefix}lightbox" class="lightbox" aria-label="Screenshot preview">
      <button type="button" id="${idPrefix}lightbox-close" class="lightbox-close" aria-label="Close screenshot preview">×</button>
      <img id="${idPrefix}lightbox-img" alt="Zoomed screenshot" />
    </dialog>`;
}

/**
 * Renders the client-side script powering `renderScreenshotGallerySectionHtml()` with live SSE updates,
 * `lmcp:view-refreshed` / `lmcp:screenshots-sync` hydration, per-service Clear Gallery, and a focus-trapped lightbox modal.
 *
 * @param {{
 *   serviceId: string,
 *   screenshots?: Array<{ id: string, toolName: string, timestamp?: string, optimizedBytes?: number, originalBytes?: number }>,
 *   prefixIds?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderScreenshotGalleryClientScript(opts) {
  const idJson = JSON.stringify(opts.serviceId).replace(/</g, '\\u003c');
  const idPrefixJson = JSON.stringify(opts.prefixIds === false ? '' : `${opts.serviceId}-`).replace(/</g, '\\u003c');
  const initialJson = JSON.stringify(Array.isArray(opts.screenshots) ? opts.screenshots : []).replace(/</g, '\\u003c');
  return `<script>
    (() => {
      const SERVICE_ID = ${idJson};
      const ID_PREFIX = ${idPrefixJson};
      let screenshots = ${initialJson};
      let lastShotsKey = '';
      let lastLightboxTrigger = null;

      const fmtBytes = (n) => (typeof window.lmcpFmtBytes === 'function' ? window.lmcpFmtBytes(n) : String(n || 0) + ' B');

      function esc(v) {
        return typeof window.escapeHtml === 'function'
          ? window.escapeHtml(v)
          : String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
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
            try { lb.showModal(); } catch { lb.setAttribute('open', ''); }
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
            try { lb.close(); return; } catch { lb.removeAttribute('open'); }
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
              '<button type="button" class="shot-card" data-shot-id="' + esc(s.id) + '" aria-label="Preview screenshot from ' + esc(s.toolName) + '">' +
              '<img src="/api/screenshots/' + encodeURIComponent(s.id) + '" alt="' + esc(s.toolName) + '" loading="lazy" />' +
              '<div class="shot-meta"><span>' + esc(s.toolName) + '</span><span>' + fmtBytes(s.optimizedBytes) + (pct > 0 ? ' (-' + pct + '%)' : '') + '</span></div>' +
              '<div class="shot-meta"><span' + tipAttr + '>' + esc(fmt.text) + '</span></div>' +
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
          const focusable = Array.from(lb.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
            .filter((node) => node instanceof HTMLElement && !node.hasAttribute('disabled'));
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
    })();
  </script>`;
}

/**
 * Renders the Top Tools `.tool-chips` HTML.
 *
 * @param {Array<{ tool: string, count: number }> | undefined} topTools
 * @returns {string}
 */
export function renderTopToolsHtml(topTools) {
  const list = (topTools ?? []).slice(0, 3);
  if (list.length === 0) return '<span class="muted">No tool calls yet</span>';
  return escapeHtml(list.map((t) => t.tool).join(', '));
}

/**
 * Renders the standardised Extra Tools Overview card as a compact table without an "Injected" label.
 *
 * @param {Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }> | undefined} extraTools
 * @returns {string}
 */
export function renderExtraToolsCardHtml(extraTools) {
  const items = (Array.isArray(extraTools) ? extraTools : []).filter((t) => {
    const cat = String(t?.category || '');
    return cat !== 'app' && cat !== 'operator';
  });
  if (items.length === 0) {
    return '';
  }
  const typeLabels = /** @type {Record<string, string>} */ ({
    combo: 'Helper',
    agent: 'Task Agent',
  });
  const sortedItems = [...items].sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
  const rowsHtml = sortedItems
    .map((t) => {
      const isActive = typeof t.active === 'boolean' ? t.active : Boolean(t.injected);
      const dotClass = isActive ? 'dot ok' : 'dot';
      const typeLabel = typeLabels[String(t.category || '')] || 'Tool';
      const tooltip = escapeHtml((t.title ? `${t.title} — ` : '') + (t.reason || (isActive ? 'Active' : 'Inactive')));
      return `<tr class="synthetic-tool-row${isActive ? '' : ' excluded'}" tabindex="0" title="${tooltip}" data-tooltip="${tooltip}">
                  <td><span class="synthetic-tool-name"><span class="${dotClass}"></span><span>${escapeHtml(t.name)}</span></span></td>
                  <td class="nowrap text-right"><span class="muted">${escapeHtml(typeLabel)}</span></td>
                </tr>`;
    })
    .join('\n');

  return `<div class="card overview-card">
              <h2>Extra Tools</h2>
              ${renderTableWrapHtml({
                label: 'Extra Tools',
                className: 'synthetic-tools-table-wrap',
                tableHtml: `<table class="synthetic-tools-table" aria-label="Synthetic tools">
                  <thead>
                    <tr>
                      <th scope="col">Tool</th>
                      <th scope="col" class="nowrap text-right">Type</th>
                    </tr>
                  </thead>
                  <tbody>${rowsHtml}</tbody>
                </table>`,
              })}
            </div>`;
}

/**
 * Renders the header "Show Setup Guide" button for a dashboard page.
 *
 * @param {boolean} setupDismissed
 * @param {string} [pageId]
 * @returns {string}
 */
export function renderReopenSetupButton(setupDismissed, pageId = '') {
  const pageAttr = pageId ? ` data-setup-page="${escapeHtml(pageId)}"` : '';
  return `<button type="button" class="btn btn-sm${setupDismissed ? '' : ' hidden'}" id="btn-reopen-setup" data-action="reopen-setup"${pageAttr} aria-label="Show Setup Guide" data-tooltip="Show the Setup Guide."><svg class="lmcp-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path></svg><span class="btn-label-hide-sm">Setup Guide</span></button>`;
}

/**
 * @typedef {Object} SetupGuideLink
 * @property {string} href
 * @property {string} label
 * @property {string} [tooltip]
 */

/**
 * @typedef {Object} SetupGuideStep
 * @property {string} id
 * @property {string} title
 * @property {string} descriptionHtml
 * @property {string} [href]
 * @property {string} [linkLabel]
 * @property {string} [linkTooltip]
 * @property {SetupGuideLink[]} [links]
 * @property {string} [extraActionsHtml]
 * @property {string} [statusPillHtml]
 * @property {boolean} [autoDone]
 */

/**
 * Renders the dismissible Setup Guide section for dashboard pages.
 * Defaults to a compact 1-line progress bar that expands on demand.
 *
 * @param {{
 *   pageId?: string,
 *   subtitle: string,
 *   steps: SetupGuideStep[],
 *   setupDismissed?: boolean,
 *   setupSteps?: Record<string, 'done' | 'pending' | 'skipped'>,
 *   stepsListId?: string,
 *   progressTotal?: number,
 * }} opts
 * @returns {string}
 */
export function renderSetupSection(opts) {
  const stepMap = opts.setupSteps ?? {};
  const steps = Array.isArray(opts.steps) ? opts.steps : [];
  const resolved = steps.map((step) => {
    const manual = stepMap[step.id];
    const done = manual === 'done' ? true : manual === 'pending' ? false : Boolean(step.autoDone);
    return { ...step, done };
  });
  const doneCount = resolved.filter((s) => s.done).length;
  const totalCount = typeof opts.progressTotal === 'number' ? opts.progressTotal : resolved.length;
  const pageAttr = opts.pageId ? ` data-setup-page="${escapeHtml(opts.pageId)}"` : '';
  const listIdAttr = opts.stepsListId ? ` id="${escapeHtml(opts.stepsListId)}"` : '';
  const stepsHtml = resolved
    .map((s) => {
      const links =
        Array.isArray(s.links) && s.links.length > 0
          ? s.links
          : s.href && s.linkLabel
            ? [{ href: s.href, label: s.linkLabel, tooltip: s.linkTooltip }]
            : [];
      const linksHtml = links
        .map(
          (l) =>
            `<a class="btn" href="${escapeHtml(l.href)}"${l.tooltip ? ` data-tooltip="${escapeHtml(l.tooltip)}"` : ''}>${escapeHtml(l.label)}</a>`
        )
        .join('');
      const badgeHtml = s.statusPillHtml ?? (s.done ? '<span class="pill ok">Done</span>' : '');
      return `
        <div class="setup-step${s.done ? ' done' : ''}" data-step-card="${escapeHtml(s.id)}">
          <div>
            <div class="setup-step-title"><span>${escapeHtml(s.title)}</span>${badgeHtml}</div>
            <p class="field-desc">${s.descriptionHtml}</p>
          </div>
          <div class="setup-step-actions">
            ${s.extraActionsHtml ?? ''}${linksHtml}
            <button type="button" class="btn btn-sm ${s.done ? '' : 'success'}" data-action="setup-step" data-step-id="${escapeHtml(s.id)}" data-step-val="${s.done ? 'pending' : 'done'}" data-tooltip="${s.done ? 'Mark this step as not done.' : 'Mark this step as done.'}">${s.done ? 'Undo' : 'Done'}</button>
          </div>
        </div>`;
    })
    .join('\n');

  return `<section id="sec-setup" class="card setup-card${opts.setupDismissed ? ' hidden' : ''}"${pageAttr}>
      <details class="setup-compact-details">
        <summary class="setup-compact-summary">
          <span class="setup-compact-left">
            <span class="chevron" aria-hidden="true">▾</span>
            <span class="summary-left">Getting Started — Setup Guide</span>
            <span id="setup-progress" class="pill ${doneCount === totalCount && totalCount > 0 ? 'ok' : ''} setup-progress-pill">${doneCount} / ${totalCount}</span>
          </span>
          <button type="button" class="btn btn-sm" id="btn-dismiss-setup" data-action="dismiss-setup"${pageAttr} aria-label="Hide Setup Guide" data-tooltip="Hide Setup Guide. You can reopen it anytime from the top bar.">Hide</button>
        </summary>
        <div class="setup-subtitle mt-6">${opts.subtitle}</div>
        <div${listIdAttr} class="setup-steps mt-8">${stepsHtml}</div>
      </details>
    </section>`;
}

/**
 * Renders the Telemetry collapsible section.
 *
 * @param {{
 *   sectionId: string,
 *   containerId?: string,
 *   totalRequestsId?: string,
 *   latencyId?: string,
 *   topToolsId?: string,
 *   collapsedMap?: Record<string, boolean>,
 *   totalRequests: number,
 *   sampleCount: number,
 *   p50Ms: number,
 *   p95Ms: number,
 *   totalRequestsSub?: { id?: string, text: string },
 *   latencySub?: { id?: string, text: string },
 *   metrics: Array<{ label: string, value: string | number, id?: string, sub?: { id?: string, text: string } }>,
 *   topTools?: Array<{ tool: string, count: number }>,
 * }} opts
 * @returns {string}
 */
export function renderTelemetrySection(opts) {
  /** @param {{ id?: string, text: string } | undefined} sub */
  const renderSub = (sub) =>
    sub
      ? `
              <div class="meta"${sub.id ? ` id="${escapeHtml(sub.id)}"` : ''}>${escapeHtml(sub.text)}</div>`
      : '';

  const metricsHtml = opts.metrics
    .map(
      (m) => `<div>
              <div class="meta">${escapeHtml(m.label)}</div>
              <div class="metric"${m.id ? ` id="${escapeHtml(m.id)}"` : ''}>${escapeHtml(String(m.value))}</div>${renderSub(m.sub)}
            </div>`
    )
    .join('\n');

  const containerId = escapeHtml(opts.containerId || opts.sectionId);
  const totalRequestsIdAttr = opts.totalRequestsId ? ` id="${escapeHtml(opts.totalRequestsId)}"` : '';
  const latencyIdAttr = opts.latencyId ? ` id="${escapeHtml(opts.latencyId)}"` : '';
  const topToolsIdAttr = opts.topToolsId ? ` id="${escapeHtml(opts.topToolsId)}"` : '';

  return `<div id="${containerId}" class="card section">
      <details class="sec-details" data-section-id="${escapeHtml(opts.sectionId)}"${sectionOpenAttr(opts.collapsedMap, opts.sectionId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Telemetry</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0 stat-grid-compact">
            <div>
              <div class="meta">Total Requests</div>
              <div class="metric"${totalRequestsIdAttr}>${opts.totalRequests}</div>${renderSub(opts.totalRequestsSub)}
            </div>
            <div>
              <div class="meta">Response Time (Median / p95)</div>
              <div class="metric"${latencyIdAttr}>${opts.sampleCount ? `${opts.p50Ms}ms / ${opts.p95Ms}ms` : '—'}</div>${renderSub(opts.latencySub)}
            </div>
            ${metricsHtml}
            <div>
              <div class="meta">Most Used Tools</div>
              <div class="tool-chips"${topToolsIdAttr}>${renderTopToolsHtml(opts.topTools)}</div>
            </div>
          </div>
        </div>
      </details>
    </div>`;
}

/**
 * Renders the Connection collapsible section (URLs, Reveal/Rotate token, snippet tabs, QR code).
 *
 * @param {{
 *   serviceId: string,
 *   serviceLabel: string,
 *   sectionId: string,
 *   collapsedMap?: Record<string, boolean>,
 *   publicUrl: string | null,
 *   publicSseUrl: string | null,
 *   localUrl: string,
 *   qrPublicTarget: string,
 *   qrLocalTarget: string,
 *   prependHtml?: string,
 * }} opts
 * @returns {string}
 */
export function renderConnectionSection(opts) {
  const maskUrl = (/** @type {string | null} */ u) =>
    u ? u.replace(/(\/(?:mcp|sse|messages|openapi\.json|t)\/)([A-Za-z0-9_-]+)/gi, '$1••••••••••••••••') : '';
  const hasTokenPath = (/** @type {string} */ rawUrl) => {
    let pathname = String(rawUrl || '');
    try {
      pathname = new URL(pathname, 'http://localhost').pathname;
    } catch {
      pathname = pathname.split(/[?#]/)[0];
    }
    return /\/(?:mcp|sse|messages|openapi\.json|t)\/[A-Za-z0-9_-]+(?:\/|$)/i.test(pathname);
  };
  const activeUrl = opts.publicUrl || opts.localUrl;
  const hasTokenInUrl = hasTokenPath(activeUrl);
  const qrTarget = opts.publicUrl ? opts.qrPublicTarget : opts.qrLocalTarget;
  const idPrefix = escapeHtml(opts.serviceId);

  return `<div id="${escapeHtml(opts.sectionId)}" class="card section">
      <details class="sec-details" data-section-id="${escapeHtml(opts.sectionId)}"${sectionOpenAttr(opts.collapsedMap, opts.sectionId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Connection</span>
        </summary>
        <div class="sec-body">
          ${opts.prependHtml ?? ''}
          <div class="split">
            <div>
              <div class="url-row">
                <div class="url-label">Public MCP (HTTP)</div>
                <div class="url-val" id="${idPrefix}-url-public">${opts.publicUrl ? escapeHtml(maskUrl(opts.publicUrl)) : 'Tunnel inactive (local-only)'}</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Public MCP URL" data-action="copy-url" data-url-kind="publicMcp" ${opts.publicUrl ? '' : 'disabled'} data-tooltip="Copy the full Public MCP (HTTP) URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="url-row">
                <div class="url-label">Public SSE (Legacy)</div>
                <div class="url-val" id="${idPrefix}-url-public-sse">${escapeHtml(maskUrl(opts.publicSseUrl) || '—')}</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Public SSE URL" data-action="copy-url" data-url-kind="publicSse" ${opts.publicSseUrl ? '' : 'disabled'} data-tooltip="Copy the full Public SSE (Legacy) URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="url-row">
                <div class="url-label">Local MCP (Loopback)</div>
                <div class="url-val" id="${idPrefix}-url-local">${escapeHtml(maskUrl(opts.localUrl))}</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Local MCP URL" data-action="copy-url" data-url-kind="localMcp" data-tooltip="Copy the full Local MCP loopback URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="tabs" aria-label="Copy client configuration snippets">
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="web" data-tooltip="Copy setup instructions for Claude Web / ChatGPT.">Claude Web / ChatGPT</button>
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="desktop" data-tooltip="Copy mcpServers JSON snippet for Claude Desktop.">Claude Desktop</button>
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="cursor" data-tooltip="Copy MCP configuration snippet for Antigravity, Cursor, or Windsurf.">Antigravity / Cursor / Windsurf</button>
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="curl" data-tooltip="Copy a cURL command to test this MCP endpoint.">cURL</button>
              </div>
            </div>
            <div class="qr-box">
              <img id="${idPrefix}-qr-img"${hasTokenInUrl ? '' : ` src="/api/qr?target=${encodeURIComponent(qrTarget)}"`} alt="${escapeHtml(opts.serviceLabel)} MCP QR Code"${hasTokenInUrl ? ' class="hidden"' : ''} />
              <button type="button" id="${idPrefix}-qr-placeholder" class="qr-placeholder${hasTokenInUrl ? '' : ' hidden'}" aria-label="Click to reveal QR code for 30 seconds" data-action="reveal-qr" data-tooltip="Click to reveal the QR code for 30 seconds.">
                Token hidden<br />Click to show (30s)
              </button>
              <div id="${idPrefix}-qr-caption" class="qr-caption">Scan for ${escapeHtml(opts.serviceLabel)} MCP URL</div>
            </div>
            <script type="application/json" id="${idPrefix}-urls-data">${JSON.stringify({ publicMcp: opts.publicUrl ?? null, publicSse: opts.publicSseUrl ?? null, localMcp: opts.localUrl, activeConnectUrl: activeUrl }).replace(/</g, '\\u003c')}</script>
          </div>
        </div>
      </details>
    </div>`;
}

/**
 * Renders the OpenAPI / REST Actions toggle and masked copyable schema URL block.
 *
 * @param {{
 *   serviceId: string,
 *   enableOpenApi: boolean,
 *   openApiUrl?: string | null,
 *   useAutosaveKey?: boolean,
 *   checkboxId?: string,
 * }} opts
 * @returns {string}
 */
export function renderOpenApiToggleHtml(opts) {
  const { serviceId, enableOpenApi, openApiUrl, useAutosaveKey = true, checkboxId } = opts;
  const inputId = checkboxId || `set-${serviceId}-openapi`;
  const attr = useAutosaveKey
    ? 'data-autosave-key="enableOpenApi"'
    : 'data-action="toggle-security-switch" data-key="enableOpenApi"';
  const maskedUrl = openApiUrl ? maskConnectorUrl(openApiUrl) : `/${serviceId}/openapi.json`;
  const urlRow =
    enableOpenApi && openApiUrl
      ? `<div class="mt-6 row-inline row-gap-8">
         <span class="muted">Schema URL:</span>
         <code class="mono text-xs">${escapeHtml(maskedUrl)}</code>
         <button type="button" class="btn btn-icon" data-copy-text="${escapeHtml(openApiUrl)}" title="Copy OpenAPI Schema URL" aria-label="Copy OpenAPI Schema URL">${COPY_ICON_SVG}</button>
       </div>`
      : '';
  return `<div class="subpanel">
    <div class="subpanel-title">OpenAPI / REST Actions</div>
    <div class="toggle-list">
      <div class="toggle-field">
        <label class="toggle-row" for="${escapeHtml(inputId)}">
          <span class="toggle-title">Enable OpenAPI / REST Actions</span>
          ${renderSwitchHtml({ id: inputId, checked: enableOpenApi, attrs: attr })}
        </label>
        <div class="field-desc">Lets approved apps call tools over standard HTTP endpoints.</div>
        ${urlRow}
      </div>
    </div>
  </div>`;
}

/**
 * Renders the Per-Tool Toggles grid grouped by category (defaults to `read` / `write`).
 * Kept 100% self-contained (aside from `escapeHtml`) because `dashboard-ui.js` injects it via `.toString()`.
 *
 * @param {Array<{ name: string, category?: string, readOnlyAllowed?: boolean, description?: string }>} registeredTools
 * @param {string[]} disabledTools
 * @param {boolean} readOnly
 * @param {string[]} [blockedTools]
 * @param {Array<{ key: string, label: string }>} [groups]
 * @param {{ globalReadOnly?: boolean, blockedReasons?: Record<string, string>, descriptions?: Record<string, string> }} [options]
 * @returns {string}
 */
export function renderToolTogglesHtml(
  registeredTools,
  disabledTools,
  readOnly,
  blockedTools = [],
  groups = [
    { key: 'read', label: 'Read' },
    { key: 'write', label: 'Write' },
  ],
  options = {}
) {
  const disabledSet = new Set(disabledTools);
  const blockedSet = new Set(blockedTools);
  const opts = options && typeof options === 'object' ? options : {};
  const descs = opts.descriptions && typeof opts.descriptions === 'object' ? opts.descriptions : null;
  const blockedReasons = opts.blockedReasons && typeof opts.blockedReasons === 'object' ? opts.blockedReasons : null;
  const groupsHtml = groups
    .map((g) => {
      const items = registeredTools
        .filter((t) => (t.category || 'read') === g.key)
        .sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
      if (items.length === 0) return '';
      let toggleableCount = 0;
      let toggleableEnabledCount = 0;
      const chips = items
        .map((t) => {
          const blocked = (readOnly && g.key !== 'read' && !t.readOnlyAllowed) || blockedSet.has(t.name);
          const enabled = !disabledSet.has(t.name) && !blocked;
          if (!blocked) {
            toggleableCount += 1;
            if (enabled) toggleableEnabledCount += 1;
          }
          const desc = (descs && descs[t.name]) || t.description || '';
          let reason = '';
          if (!enabled) {
            if (blockedSet.has(t.name)) {
              reason = (blockedReasons && blockedReasons[t.name]) || 'Disabled by service security policy.';
            } else if (readOnly && g.key !== 'read' && !t.readOnlyAllowed) {
              reason = opts.globalReadOnly
                ? 'Disabled while Global Read-Only Mode is ON.'
                : 'Disabled while Service Read-Only Mode is ON.';
            } else if (disabledSet.has(t.name)) {
              reason = 'Turned off manually in Per-Tool Access.';
            }
          }
          const tooltip = desc && reason ? desc + ' ' + reason : reason || desc;
          const tooltipAttr = tooltip ? ` data-tooltip="${escapeHtml(tooltip)}"` : '';
          const roAllowedAttr = g.key === 'read' || t.readOnlyAllowed ? ' data-ro-allowed="true"' : '';
          return `<label class="pill tool-toggle-item${!enabled ? ' disabled' : ''}${blocked ? '' : ' cursor-pointer'}"${tooltipAttr}>
            <span class="switch switch-sm"><input type="checkbox" role="switch" class="w-auto" aria-label="Enable ${escapeHtml(t.name)}" data-action="toggle-tool" data-group="${escapeHtml(g.key)}"${roAllowedAttr} data-tool="${escapeHtml(t.name)}" ${enabled ? 'checked' : ''} ${blocked ? 'disabled' : ''} /><span class="slider"></span></span>
            <span class="mono">${escapeHtml(t.name)}</span>
          </label>`;
        })
        .join('\n');
      const allBlocked = toggleableCount === 0;
      const allToggleableEnabled = !allBlocked && toggleableEnabledCount === toggleableCount;
      const isPartial = !allBlocked && toggleableEnabledCount > 0 && toggleableEnabledCount < toggleableCount;
      const groupTooltip = allBlocked
        ? 'All tools in this group are locked by service security policy.'
        : allToggleableEnabled
          ? 'Disable all unlocked tools in ' + g.label + '.'
          : 'Enable all unlocked tools in ' + g.label + '.';
      return `<div class="subpanel" data-tool-group="${escapeHtml(g.key)}">
        <div class="subpanel-title subpanel-title-toggle">
          <span>${escapeHtml(g.label)} (${items.length})</span>
          <label class="tool-group-toggle${allBlocked ? ' disabled' : ' cursor-pointer'}" data-tooltip="${escapeHtml(groupTooltip)}">
            <span class="switch switch-sm"><input type="checkbox" role="switch" class="w-auto" aria-label="Toggle all ${escapeHtml(g.label)} tools" data-action="toggle-tool-group" data-group="${escapeHtml(g.key)}" data-indeterminate="${isPartial ? 'true' : 'false'}" ${allToggleableEnabled ? 'checked' : ''} ${allBlocked ? 'disabled' : ''} /><span class="slider"></span></span>
          </label>
        </div>
        <div class="tool-toggle-grid">${chips}</div>
      </div>`;
    })
    .filter(Boolean)
    .join('\n');

  return `<div class="mt-12">
    <div class="subpanel-title">Per-Tool Access</div>
    <div class="field-desc">Turn individual tools on or off without restarting the service.</div>
    ${groupsHtml}
  </div>`;
}

/**
 * Renders the Audit Log collapsible section with search, outcome filter, export, and `.table-wrap`.
 *
 * @param {{
 *   serviceId: string,
 *   sectionId: string,
 *   collapsedMap?: Record<string, boolean>,
 *   auditEntries: Array<Record<string, unknown>>,
 *   searchId?: string,
 *   filterId?: string,
 *   tbodyId?: string,
 *   clearBtnId?: string,
 *   omitDataScript?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderAuditSection(opts) {
  const idPrefix = escapeHtml(opts.serviceId);
  const searchId = escapeHtml(opts.searchId || `search-${opts.serviceId}-audit`);
  const filterId = escapeHtml(opts.filterId || `filter-${opts.serviceId}-outcome`);
  const tbodyId = escapeHtml(opts.tbodyId || `${opts.serviceId}-audit-tbody`);
  const clearBtnIdAttr = opts.clearBtnId ? ` id="${escapeHtml(opts.clearBtnId)}"` : '';
  const rowsHtml = renderAuditRowsHtml(opts.auditEntries, 'No requests recorded yet.');
  const dataScriptHtml = opts.omitDataScript
    ? ''
    : `\n            <script type="application/json" id="${idPrefix}-audit-data">${JSON.stringify(opts.auditEntries ?? []).replace(/</g, '\\u003c')}</script>`;

  return `<div id="${escapeHtml(opts.sectionId)}" class="card section">
      <details class="sec-details" data-section-id="${escapeHtml(opts.sectionId)}"${sectionOpenAttr(opts.collapsedMap, opts.sectionId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Audit Log</span>
        </summary>
        <div class="sec-body">
          <div class="controls audit-controls">
            <input id="${searchId}" type="text" aria-label="Search ${idPrefix} audit log" placeholder="Search tool, details, or IP..." class="w-auto search-input" />
            <select id="${filterId}" aria-label="Filter outcome" class="w-auto">
              <option value="all">All outcomes</option>
              <option value="allowed">Allowed</option>
              <option value="denied">Denied (403)</option>
              <option value="policy_blocked">Policy Blocked</option>
              <option value="approval_denied">Approval Denied</option>
              <option value="rate_limited">Rate-limited (429)</option>
              <option value="paused">Paused (503)</option>
              <option value="error">Errors</option>
            </select>
            <a class="btn btn-sm" href="/api/audit/export?format=jsonl" data-tooltip="Download the audit log as JSON Lines.">Export JSONL</a>
            <a class="btn btn-sm" href="/api/audit/export?format=csv" data-tooltip="Download the audit log as CSV.">Export CSV</a>
            <button type="button"${clearBtnIdAttr} class="btn btn-sm danger" data-action="clear-audit" data-tooltip="Clear all entries from the audit log.">Clear Log</button>
          </div>
          ${renderTableWrapHtml({
            label: 'Audit Log',
            tableHtml: `<table class="audit-table" aria-label="Audit log entries">
              ${renderAuditTableHeadHtml()}
              <tbody id="${tbodyId}">${rowsHtml}</tbody>
            </table>${dataScriptHtml}`,
          })}
        </div>
      </details>
    </div>`;
}

/**
 * Renders the standardized `.overview-card` Service Status card used across service dashboard views.
 *
 * Keeps existing `toggle-service` / `restart-service` / `self-repair-service` action contracts
 * so `renderServiceClientScript()` and `window.lmcpRunSelfRepair()` work out of the box.
 *
 * @param {{
 *   serviceId: string,
 *   serviceLabel?: string,
 *   statusLabel: string,
 *   statusClass?: string,
 *   running?: boolean,
 *   enabled?: boolean,
 *   hasIssue?: boolean,
 *   canRestart?: boolean,
 *   detailText?: string,
 *   extraButtonsHtml?: string,
 *   repairLabel?: string,
 *   reloadTooltip?: string,
 *   restartTooltip?: string,
 *   repairTooltip?: string,
 *   metricId?: string,
 *   toggleBtnId?: string,
 *   reloadBtnId?: string,
 *   restartBtnId?: string,
 *   repairBtnId?: string,
 *   showToggle?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderServiceStatusCardHtml(opts) {
  const sid = escapeHtml(opts.serviceId);
  const label = opts.serviceLabel || `Local ${opts.serviceId.charAt(0).toUpperCase()}${opts.serviceId.slice(1)}`;
  const statusUpper = String(opts.statusLabel || '').toUpperCase();
  const isEnabled = opts.enabled !== undefined ? Boolean(opts.enabled) : statusUpper !== 'DISABLED';
  const running = opts.running !== undefined ? Boolean(opts.running) : statusUpper === 'RUNNING';
  const canRestart = opts.canRestart !== false;
  const repairLabel = opts.repairLabel || 'Repair';
  const statusClass =
    opts.statusClass !== undefined
      ? opts.statusClass
      : running
        ? 'status-ok'
        : !isEnabled
          ? ''
          : statusUpper === 'STOPPED' || statusUpper === 'ERROR'
            ? 'status-err'
            : 'status-warn';
  const cardCls = ['card', 'overview-card', statusClass].filter(Boolean).join(' ');
  const metricIdAttr = opts.metricId ? ` id="${escapeHtml(opts.metricId)}"` : '';
  const toggleIdAttr = opts.toggleBtnId ? ` id="${escapeHtml(opts.toggleBtnId)}"` : '';
  const reloadIdAttr = opts.reloadBtnId ? ` id="${escapeHtml(opts.reloadBtnId)}"` : '';
  const restartIdAttr = opts.restartBtnId ? ` id="${escapeHtml(opts.restartBtnId)}"` : '';
  const repairIdAttr = opts.repairBtnId ? ` id="${escapeHtml(opts.repairBtnId)}"` : '';
  const detailHtml = opts.detailText ? `\n              <div class="meta">${escapeHtml(opts.detailText)}</div>` : '';
  const toggleLabel = isEnabled ? 'Disable' : 'Enable';
  const toggleHtml =
    opts.showToggle === false
      ? ''
      : `\n                <button type="button"${toggleIdAttr} class="btn${isEnabled ? ' danger btn-danger-hover' : ''}" aria-pressed="${isEnabled ? 'true' : 'false'}" data-action="toggle-service" data-service="${sid}" data-enabled="${isEnabled ? 'false' : 'true'}" aria-label="${escapeHtml(`${toggleLabel} ${label}`)}" data-tooltip="${escapeHtml(`${toggleLabel} ${label}`)}">${ICONS.power}<span class="btn-label-hide-sm">${toggleLabel}</span></button>`;
  const disabledRestartAttr = canRestart ? '' : ' disabled';
  const reloadTip = opts.reloadTooltip || `Reload ${label} settings without restarting the daemon.`;
  const restartTip = opts.restartTooltip || `Fully stop and restart the ${label} service.`;
  const repairTip = opts.repairTooltip || `Run diagnostics and auto-repair for ${label}.`;
  return `<div class="${cardCls}">
              <h2>Service Status</h2>
              <div class="metric"${metricIdAttr}>${escapeHtml(opts.statusLabel)}</div>${detailHtml}
              <div class="controls">${toggleHtml}
                <button type="button"${reloadIdAttr} class="btn" data-action="restart-service" data-service="${sid}" data-mode="quick" data-tooltip="${escapeHtml(reloadTip)}"${disabledRestartAttr}>${ICONS.rotateCw}<span class="btn-label-hide-sm">Reload</span></button>
                <button type="button"${restartIdAttr} class="btn btn-danger-hover" data-action="restart-service" data-service="${sid}" data-mode="full" data-tooltip="${escapeHtml(restartTip)}"${disabledRestartAttr}>${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart</span></button>
                <button type="button"${repairIdAttr} class="btn${opts.hasIssue ? ' warn' : ''}" data-action="self-repair-service" data-service="${sid}" data-tooltip="${escapeHtml(repairTip)}">${ICONS.wrench}<span class="btn-label-hide-sm">${escapeHtml(repairLabel)}</span></button>${opts.extraButtonsHtml ? `\n                ${opts.extraButtonsHtml}` : ''}
              </div>
            </div>`;
}

/**
 * Renders the standardized `.overview-card` Security Posture card used across service dashboard views.
 *
 * @param {{
 *   readOnly: boolean,
 *   serviceReadOnly?: boolean,
 *   globalReadOnly?: boolean,
 *   canMutate?: boolean,
 *   statusLabel?: string,
 *   detailText?: string,
 *   detailId?: string,
 *   metricId?: string,
 *   toggleBtnId?: string,
 *   toggleTooltip?: string,
 *   extraHtml?: string,
 *   statusClass?: string,
 *   showToggle?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderSecurityPostureCardHtml(opts) {
  const globalRo = Boolean(opts.globalReadOnly);
  const serviceRo = opts.serviceReadOnly !== undefined ? Boolean(opts.serviceReadOnly) : Boolean(opts.readOnly);
  const effectiveRo = Boolean(opts.readOnly || globalRo);
  const canMutate = opts.canMutate !== false;
  const statusClass = opts.statusClass !== undefined ? opts.statusClass : effectiveRo ? 'status-warn' : 'status-info';
  const cardCls = ['card', 'overview-card', statusClass].filter(Boolean).join(' ');
  const label = opts.statusLabel ?? (effectiveRo ? 'READ-ONLY' : 'STANDARD');
  const metricIdAttr = opts.metricId ? ` id="${escapeHtml(opts.metricId)}"` : '';
  const detailIdAttr = opts.detailId ? ` id="${escapeHtml(opts.detailId)}"` : '';
  const toggleIdAttr = opts.toggleBtnId ? ` id="${escapeHtml(opts.toggleBtnId)}"` : '';
  const detailHtml = opts.detailText
    ? `\n              <div class="meta"${detailIdAttr}>${escapeHtml(opts.detailText)}</div>`
    : '';
  const toggleDisabled = globalRo || !canMutate;
  const lockTitle = globalRo
    ? 'Global Read-Only is ON on the Shared Dashboard.'
    : 'Read-Only mode cannot be modified in this session.';
  const toggleTip = opts.toggleTooltip || 'Toggle Read-Only mode for this service.';
  const controlsInner =
    opts.showToggle === false
      ? ''
      : `<button type="button"${toggleIdAttr} class="btn${effectiveRo ? ' warn' : ''}" aria-pressed="${effectiveRo ? 'true' : 'false'}" data-action="toggle-readonly-btn" data-value="${serviceRo ? 'false' : 'true'}"${toggleDisabled ? ` disabled title="${escapeHtml(lockTitle)}"` : ` data-tooltip="${escapeHtml(toggleTip)}"`}>Read-Only: ${effectiveRo ? 'ON' : 'OFF'}</button>`;
  const hasControls = Boolean(controlsInner || opts.extraHtml);
  const controlsHtml = hasControls
    ? `\n              <div class="controls">${controlsInner ? `\n                ${controlsInner}` : ''}${opts.extraHtml ? `\n                ${opts.extraHtml}` : ''}\n              </div>`
    : '';
  return `<div class="${cardCls}">
              <h2>Security Posture</h2>
              <div class="metric"${metricIdAttr}>${escapeHtml(label)}</div>${detailHtml}${controlsHtml}
            </div>`;
}

/**
 * Renders an escaped empty-state table row spanning `colspan` columns.
 *
 * @param {number} colspan
 * @param {string} message
 * @returns {string}
 */
export function renderEmptyTableRowHtml(colspan, message) {
  const span = Math.max(1, Math.floor(Number(colspan) || 1));
  return `<tr><td colspan="${span}" class="muted">${escapeHtml(message)}</td></tr>`;
}

/**
 * Renders the inline alert banner used inside modal forms.
 *
 * @param {string} errorId
 * @returns {string}
 */
export function renderFormModalErrorHtml(errorId) {
  return `<div id="${escapeHtml(errorId)}" class="svc-note svc-note-error mt-10 hidden" role="alert" aria-live="assertive"></div>`;
}

/**
 * Renders a reusable native `<dialog>` form/configuration modal shell.
 * Opened via `[data-lmcp-modal-open="<id>"]` or `window.lmcpOpenDialog(id)`
 * and closed via `[data-lmcp-modal-close]`, backdrop click, Escape, or `window.lmcpCloseDialog(id)`.
 *
 * @param {{
 *   id: string,
 *   title: string,
 *   subtitle?: string,
 *   bodyHtml: string,
 *   footerHtml?: string,
 *   size?: 'sm' | 'md' | 'lg' | 'xl',
 *   extraClass?: string,
 *   errorId?: string,
 * }} opts
 * @returns {string}
 */
export function renderFormModalHtml(opts) {
  const id = escapeHtml(opts.id);
  const title = escapeHtml(opts.title);
  const subtitleHtml = opts.subtitle ? `<p class="lmcp-form-dialog-subtitle">${escapeHtml(opts.subtitle)}</p>` : '';
  const sizeClass = opts.size ? ` lmcp-form-dialog-${escapeHtml(opts.size)}` : '';
  const extraClass = opts.extraClass ? ` ${escapeHtml(opts.extraClass)}` : '';
  const errorHtml = opts.errorId ? `\n        ${renderFormModalErrorHtml(opts.errorId)}` : '';
  const footerHtml = opts.footerHtml
    ? `\n      <div class="lmcp-form-dialog-footer">\n        ${opts.footerHtml}\n      </div>`
    : '';
  return `<dialog id="${id}" class="lmcp-form-dialog${sizeClass}${extraClass}" aria-labelledby="${id}-title">
      <div class="lmcp-form-dialog-header">
        <div>
          <h3 id="${id}-title" class="lmcp-form-dialog-title">${title}</h3>
          ${subtitleHtml}
        </div>
        <button type="button" class="btn btn-sm lmcp-form-dialog-close" data-lmcp-modal-close aria-label="Close ${title}">${ICONS.x}</button>
      </div>
      <div class="lmcp-form-dialog-body">
        ${opts.bodyHtml}${errorHtml}
      </div>${footerHtml}
    </dialog>`;
}

/**
 * Computes a compact inline summary string for enabled Task Agent providers in priority order.
 *
 * @param {Array<{ id: string, name: string, enabled?: boolean }> | undefined} items
 * @param {string[] | undefined} configuredOrder
 * @returns {string}
 */
function summarizeFallbackOrder(items, configuredOrder) {
  if (!Array.isArray(items) || items.length === 0) return 'Default order';
  const map = new Map(items.map((item) => [item.id, item]));
  /** @type {Array<{ id: string, name: string, enabled?: boolean }>} */
  const ordered = [];
  const seen = new Set();
  for (const id of Array.isArray(configuredOrder) ? configuredOrder : []) {
    const item = map.get(id);
    if (item && item.enabled && !seen.has(id)) {
      seen.add(id);
      ordered.push(item);
    }
  }
  for (const item of items) {
    if (item.enabled && !seen.has(item.id)) {
      seen.add(item.id);
      ordered.push(item);
    }
  }
  if (ordered.length === 0) return 'None enabled';
  const top = ordered.slice(0, 3).map((item) => item.name);
  const extra = ordered.length - top.length;
  return `${top.join(' → ')}${extra > 0 ? ` (+${extra})` : ''}`;
}

/**
 * Renders the dual Local / Cloud drag-and-drop fallback priority lists HTML
 * for a sub-service's Task Agent section.
 *
 * @param {{ localListId?: string, cloudListId?: string }} [opts]
 * @returns {string}
 */
export function renderFallbackOrderListsHtml(opts = {}) {
  const localId = escapeHtml(opts.localListId || 'local-fallback-order');
  const cloudId = escapeHtml(opts.cloudListId || 'cloud-fallback-order');
  return `<div class="fallback-lists my-14">
            <div class="fallback-box">
              <div class="fallback-box-title">Local AI Priority</div>
              <div class="field-desc">Drag and drop (or use arrows) to set the order for trying enabled local AI providers.</div>
              <div id="${localId}" class="fallback-list"></div>
            </div>
            <div class="fallback-box">
              <div class="fallback-box-title">Cloud AI Priority</div>
              <div class="field-desc">Drag and drop (or use arrows) to set the order for trying enabled cloud AI providers.</div>
              <div id="${cloudId}" class="fallback-list"></div>
            </div>
          </div>`;
}

/**
 * Renders a complete collapsible Task Agent settings section (toggles, numeric limits,
 * and drag-and-drop Local/Cloud fallback order) for any sub-service dashboard.
 *
 * @param {{
 *   serviceId: string,
 *   sectionId?: string,
 *   idPrefix?: string,
 *   localListId?: string,
 *   cloudListId?: string,
 *   title?: string,
 *   enabledLabel: string,
 *   enabledDesc: string,
 *   visionDesc?: string,
 *   showVisionToggle?: boolean,
 *   showStatusRow?: boolean,
 *   noAutoSave?: boolean,
 *   extraFieldsHtml?: string,
 *   taskAgent?: import('./settings-store.js').TaskAgentSettings,
 *   agentProbe?: import('./llm-providers.js').ProviderProbeSummary | null,
 *   collapsed?: Record<string, boolean>,
 * }} opts
 * @returns {string}
 */
export function renderTaskAgentSectionHtml(opts) {
  const sid = escapeHtml(opts.serviceId);
  const prefix = opts.idPrefix !== undefined ? escapeHtml(opts.idPrefix) : `${sid}-`;
  const secId = escapeHtml(opts.sectionId || `sec-${opts.serviceId}-agent`);
  const localListId = opts.localListId || `${sid}-local-fallback-order`;
  const cloudListId = opts.cloudListId || `${sid}-cloud-fallback-order`;
  const noAutoSave = opts.noAutoSave !== false;
  const showStatusRow = opts.showStatusRow !== false;
  /** @param {string} field @param {string} [scale] */
  const fieldAttrs = (field, scale) => {
    if (!noAutoSave) return '';
    return ` data-no-autosave="true" data-task-agent-field="${field}"${scale ? ` data-task-agent-scale="${scale}"` : ''}`;
  };
  const visionDesc = opts.visionDesc || 'Allows vision-capable AI providers to inspect compressed screenshots.';
  const ta = opts.taskAgent ?? {
    enabled: true,
    fallbackEnabled: true,
    maxSteps: 15,
    timeoutMs: 120_000,
    llmTimeoutMs: 30_000,
    visionFallback: true,
    localFallbackOrder: [],
    cloudFallbackOrder: [],
  };
  const probe = opts.agentProbe;
  const statusLabel = !ta.enabled
    ? 'DISABLED'
    : probe?.available && probe.activeProvider
      ? `${probe.activeProvider.toUpperCase()} (${probe.activeKind === 'cloud' ? 'CLOUD' : 'LOCAL'})`
      : 'STANDBY';
  const statusDetail = !ta.enabled
    ? 'Task Agent tools are turned off in settings'
    : probe?.available && probe.activeProvider
      ? `Model: ${probe.activeModel || 'default'} • Online local: ${(probe.localRunners || []).filter((r) => r.online && r.enabled).length}`
      : 'No enabled local or cloud AI provider found (tools hidden)';

  const statusRowHtml = showStatusRow
    ? `<div class="row mb-12 row-between">
            <div>
              <span class="pill ${!ta.enabled ? '' : probe?.available ? 'ok' : 'warn'}" id="${prefix}agent-status">${escapeHtml(statusLabel)}</span>
              <span class="muted ml-8" id="${prefix}agent-meta">${escapeHtml(statusDetail)}</span>
            </div>
          </div>`
    : '';

  const visionHtml = opts.showVisionToggle
    ? `<div class="toggle-field">
                  <label class="toggle-row" for="set-${prefix}agent-vision">
                    <span class="toggle-title">Vision Fallback</span>
                    ${renderSwitchHtml({ id: `set-${prefix}agent-vision`, checked: Boolean(ta.visionFallback), attrs: fieldAttrs('visionFallback') })}
                  </label>
                  <div class="field-desc">${escapeHtml(visionDesc)}</div>
                </div>`
    : '';

  return `<div id="${secId}" class="card section">
      <details class="sec-details" data-section-id="${secId}"${sectionOpenAttr(opts.collapsed, secId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>${escapeHtml(opts.title || 'Task Agent')}</span>
        </summary>
        <div class="sec-body">
          ${statusRowHtml}
          <div class="settings-grid">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-${prefix}agent-enabled">
                    <span class="toggle-title">${escapeHtml(opts.enabledLabel)}</span>
                    ${renderSwitchHtml({ id: `set-${prefix}agent-enabled`, checked: Boolean(ta.enabled), attrs: fieldAttrs('enabled') })}
                  </label>
                  <div class="field-desc">${escapeHtml(opts.enabledDesc)}</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-${prefix}agent-fallback">
                    <span class="toggle-title">Fallback to Cloud AI</span>
                    ${renderSwitchHtml({ id: `set-${prefix}agent-fallback`, checked: Boolean(ta.fallbackEnabled), attrs: fieldAttrs('fallbackEnabled') })}
                  </label>
                  <div class="field-desc">Automatically switches to enabled cloud AI providers if local AI is offline or returns an error.</div>
                </div>
                ${visionHtml}
              </div>
            </div>
            <div class="field">
              <div class="grid-3col">
                <div>
                  <label for="set-${prefix}agent-steps">Max Steps</label>
                  <input id="set-${prefix}agent-steps" type="number" min="1" max="30"${fieldAttrs('maxSteps')} value="${escapeHtml(String(ta.maxSteps || 15))}" />
                </div>
                <div>
                  <label for="set-${prefix}agent-timeout">Task Timeout (s)</label>
                  <input id="set-${prefix}agent-timeout" type="number" min="10" max="600"${fieldAttrs('timeoutMs', '1000')} value="${escapeHtml(String(Math.round((ta.timeoutMs || 120_000) / 1000)))}" />
                </div>
                <div>
                  <label for="set-${prefix}agent-llm-timeout">LLM Timeout (s)</label>
                  <input id="set-${prefix}agent-llm-timeout" type="number" min="3" max="120"${fieldAttrs('llmTimeoutMs', '1000')} value="${escapeHtml(String(Math.round((ta.llmTimeoutMs || 30_000) / 1000)))}" />
                </div>
              </div>
              ${opts.extraFieldsHtml || ''}
            </div>
          </div>
          <div class="ta-priority-bar my-14">
            <div class="ta-priority-summary">
              <div class="ta-priority-line">
                <span class="ta-priority-label">Local AI:</span>
                <span id="${escapeHtml(localListId)}-summary" class="ta-priority-value">${escapeHtml(summarizeFallbackOrder(probe?.localRunners, ta.localFallbackOrder))}</span>
              </div>
              <div class="ta-priority-line">
                <span class="ta-priority-label">Cloud AI:</span>
                <span id="${escapeHtml(cloudListId)}-summary" class="ta-priority-value">${escapeHtml(summarizeFallbackOrder(probe?.cloudProviders, ta.cloudFallbackOrder))}</span>
              </div>
            </div>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="${sid}-priority-modal">Configure Priority</button>
          </div>
          ${renderFormModalHtml({
            id: `${opts.serviceId}-priority-modal`,
            title: 'AI Provider Priority',
            subtitle: 'Drag and drop (or use arrows) to set the order for trying enabled local and cloud AI providers.',
            size: 'lg',
            bodyHtml: `${renderFallbackOrderListsHtml({ localListId, cloudListId })}
              <div class="field-desc mt-10">Manage enabled providers, models, and API keys in <a href="/#sec-shared-providers">Shared → AI Providers</a>.</div>`,
          })}
        </div>
      </details>
    </div>`;
}

/**
 * Generates a self-contained client `<script>` that wires per-service Task Agent
 * auto-saving inputs and drag-and-drop Local/Cloud fallback ordering.
 *
 * @param {{
 *   serviceId: string,
 *   sectionId?: string,
 *   idPrefix?: string,
 *   localListId?: string,
 *   cloudListId?: string,
 *   taskAgent?: import('./settings-store.js').TaskAgentSettings,
 *   agentProbe?: import('./llm-providers.js').ProviderProbeSummary | null,
 * }} opts
 * @returns {string}
 */
export function renderTaskAgentClientScript(opts) {
  const sid = opts.serviceId;
  const secId = opts.sectionId || `sec-${sid}-agent`;
  const prefix = opts.idPrefix !== undefined ? opts.idPrefix : `${sid}-`;
  const localListId = opts.localListId || `${sid}-local-fallback-order`;
  const cloudListId = opts.cloudListId || `${sid}-cloud-fallback-order`;
  const sidJson = JSON.stringify(sid).replace(/</g, '\\u003c');
  const secJson = JSON.stringify(secId).replace(/</g, '\\u003c');
  const prefixJson = JSON.stringify(prefix).replace(/</g, '\\u003c');
  const localListJson = JSON.stringify(localListId).replace(/</g, '\\u003c');
  const cloudListJson = JSON.stringify(cloudListId).replace(/</g, '\\u003c');
  const taJson = JSON.stringify(opts.taskAgent || {}).replace(/</g, '\\u003c');
  const agentJson = JSON.stringify(opts.agentProbe || null).replace(/</g, '\\u003c');

  return `<script>
    (function () {
      ${TASK_AGENT_FALLBACK_CLIENT_JS}
      const TA_SVC = ${sidJson};
      const TA_SEC_ID = ${secJson};
      const TA_PREFIX = ${prefixJson};
      const TA_LOCAL_LIST_ID = ${localListJson};
      const TA_CLOUD_LIST_ID = ${cloudListJson};
      let currentTa = ${taJson};
      let currentAgent = ${agentJson};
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
    })();
  </script>`;
}

/**
 * Reusable browser-side drag-and-drop + arrow-button fallback ordering helper
 * (`window.lmcpRenderFallbackOrderList`) shared by all Task Agent service dashboards.
 */
export const TASK_AGENT_FALLBACK_CLIENT_JS = `
      window.lmcpRenderFallbackOrderList = (function () {
        const lastKeys = new Map();
        const esc = (v) => String(v == null ? '' : v)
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
            el.innerHTML = '<div class="meta">No enabled providers. Enable a provider on the <a href="/">Shared</a> dashboard to include it here.</div>';
            return;
          }

          const activeMoveBtn = document.activeElement instanceof HTMLButtonElement && el.contains(document.activeElement)
            ? { id: document.activeElement.getAttribute('data-id'), dir: document.activeElement.getAttribute('data-move') }
            : null;
          el.innerHTML = enabledOrdered.map((p, idx) => {
            const ready = p.kind === 'local' ? p.online : p.configured;
            const dotClass = ready ? 'dot ok' : (p.kind === 'local' ? 'dot' : 'dot warn');
            const statusText = ready ? 'Ready' : (p.kind === 'local' ? 'Offline' : 'Not configured');
            return '<div class="fallback-item" draggable="true" data-fallback-id="' + esc(p.id) + '">'
              + '<div class="fallback-item-left">'
              + '<span class="drag-handle" aria-hidden="true">⠿</span>'
              + '<span class="rank-pill">#' + (idx + 1) + '</span>'
              + '<span class="' + dotClass + '" title="' + esc(statusText) + '" aria-label="' + esc(statusText) + '"></span>'
              + '<span>' + esc(p.name) + '</span>'
              + '<span class="meta">(' + esc(statusText) + ')</span>'
              + '</div>'
              + '<div class="fallback-arrows">'
              + '<button type="button" class="btn" data-move="up" data-id="' + esc(p.id) + '" aria-label="Move ' + esc(p.name) + ' up"' + (idx === 0 ? ' disabled' : '') + '>${ICONS.arrowUp}</button>'
              + '<button type="button" class="btn" data-move="down" data-id="' + esc(p.id) + '" aria-label="Move ' + esc(p.name) + ' down"' + (idx === enabledOrdered.length - 1 ? ' disabled' : '') + '>${ICONS.arrowDown}</button>'
              + '</div>'
              + '</div>';
          }).join('');
          if (activeMoveBtn && activeMoveBtn.id && activeMoveBtn.dir) {
            const restored = el.querySelector('button[data-id="' + CSS.escape(activeMoveBtn.id) + '"][data-move="' + CSS.escape(activeMoveBtn.dir) + '"]');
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
`;

/**
 * Generates the client `<script>` shared by Local Terminal and Local Desktop dashboards:
 * connector URL masking/copy/QR/snippets, auto-save on change/input, per-tool toggles,
 * service enable/restart actions, audit search/filter, collapsible section persistence, and live SSE refresh.
 *
 * @param {{
 *   serviceId: string,
 *   serviceLabel: string,
 *   snippetServerName: string,
 *   settingsEndpoint: string,
 *   publicUrl?: string | null,
 *   publicSseUrl?: string | null,
 *   localUrl?: string,
 *   qrPublicTarget?: string,
 *   qrLocalTarget?: string,
 *   disabledTools: string[],
 *   auditEntries: Array<Record<string, unknown>>,
 *   refreshSectionIds: string[],
 *   helperJs?: string,
 *   extraChangeJs?: string,
 *   extraActionsJs?: string,
 * }} opts
 * @returns {string}
 */
export function renderServiceClientScript(opts) {
  const activeUrl = opts.publicUrl || opts.localUrl || '';
  const idJson = JSON.stringify(opts.serviceId).replace(/</g, '\\u003c');
  const labelJson = JSON.stringify(opts.serviceLabel).replace(/</g, '\\u003c');
  const srvJson = JSON.stringify(opts.snippetServerName).replace(/</g, '\\u003c');
  const endpointJson = JSON.stringify(opts.settingsEndpoint).replace(/</g, '\\u003c');
  const urlsJson = JSON.stringify({
    publicMcp: opts.publicUrl ?? null,
    publicSse: opts.publicSseUrl ?? null,
    localMcp: opts.localUrl ?? '',
  }).replace(/</g, '\\u003c');
  const activeUrlJson = JSON.stringify(activeUrl).replace(/</g, '\\u003c');
  const qrPubJson = JSON.stringify(opts.qrPublicTarget ?? '').replace(/</g, '\\u003c');
  const qrLocJson = JSON.stringify(opts.qrLocalTarget ?? '').replace(/</g, '\\u003c');
  const disabledJson = JSON.stringify(opts.disabledTools).replace(/</g, '\\u003c');
  const auditJson = JSON.stringify(opts.auditEntries.slice(0, 150)).replace(/</g, '\\u003c');
  const sectionsJson = JSON.stringify(opts.refreshSectionIds).replace(/</g, '\\u003c');

  return `<script>
    (function () {
      const SERVICE_ID = ${idJson};
      const SERVICE_LABEL = ${labelJson};
      const SNIPPET_NAME = ${srvJson};
      const SETTINGS_ENDPOINT = ${endpointJson};
      const QR_PUB = ${qrPubJson};
      const QR_LOC = ${qrLocJson};
      let currentDisabledTools = new Set(${disabledJson});
      let auditEntries = ${auditJson};
      let pendingAuditEntries = null;
      const ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'policy_blocked', 'approval_denied', 'rate_limited', 'paused', 'error']);
      let connectorUrls = ${urlsJson};
      let activeConnectUrl = ${activeUrlJson};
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
      ${opts.helperJs ?? ''}

      function syncToolGroupCheckboxes(root) {
        const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
        const panels = scope instanceof Element && scope.matches('.subpanel[data-tool-group]')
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
        return revealToken ? u : u.replace(/(\\/(?:mcp|sse|messages|openapi\\.json|t)\\/)([A-Za-z0-9_-]+)/gi, '$1••••••••••••••••');
      }

      function hasTokenPath(rawUrl) {
        let pathname = String(rawUrl || '');
        try {
          pathname = new URL(pathname, window.location.origin).pathname;
        } catch {
          pathname = pathname.split(/[?#]/)[0];
        }
        return /\\/(?:mcp|sse|messages|openapi\\.json|t)\\/[A-Za-z0-9_-]+(?:\\/|$)/i.test(pathname);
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
            const nextQrKey = qrTarget + '|' + activeConnectUrl + '|' + (revealToken ? '1' : '0') + '|' + (qrRevealUntil > 0 ? '1' : '0');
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
          ? (unmasked ? connectorUrls.localMcp : maskUrl(connectorUrls.localMcp))
          : snippetUrl;
        if (kind === 'desktop') {
          return JSON.stringify({ mcpServers: { [SNIPPET_NAME]: { command: 'npx', args: ['-y', 'mcp-remote', localSnippetUrl] } } }, null, 2);
        }
        if (kind === 'cursor') {
          return JSON.stringify({ mcpServers: { [SNIPPET_NAME]: { type: 'http', url: localSnippetUrl } } }, null, 2);
        }
        if (kind === 'curl') {
          return 'curl -s -X POST ' + JSON.stringify(snippetUrl) + ' -H "Content-Type: application/json" -d ' + JSON.stringify('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
        }
        return JSON.stringify({ name: SERVICE_LABEL, url: snippetUrl }, null, 2);
      }
      renderConnector();

      function escHtml(v) {
        return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      }

      function renderAuditTable() {
        const tbody = document.getElementById(SERVICE_ID + '-audit-tbody');
        if (!tbody) return;
        const q = String(document.getElementById('search-' + SERVICE_ID + '-audit')?.value || '').trim().toLowerCase();
        const outcomeFilter = String(document.getElementById('filter-' + SERVICE_ID + '-outcome')?.value || 'all');
        const filtered = auditEntries.filter((e) => {
          if (outcomeFilter !== 'all' && String(e.outcome || '') !== outcomeFilter) return false;
          if (!q) return true;
          const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.argsPayload, e.note, e.clientIp, e.transport].join(' ').toLowerCase();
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
          if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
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
            setNestedPatchValue(patch, key, invert ? !Boolean(el.checked) : Boolean(el.checked));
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
        const targetIds = Array.isArray(onlySectionIds) && onlySectionIds.length > 0 ? onlySectionIds : ${sectionsJson};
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
                (active instanceof HTMLInputElement || active instanceof HTMLSelectElement || active instanceof HTMLTextAreaElement) &&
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
                        if (oldNode && typeof oldNode.hasAttribute === 'function' && oldNode.hasAttribute('data-idiomorph-ignore')) {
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
          notifyRefreshError(timedOut ? 'Request timed out' : (err && err.message ? err.message : String(err)));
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
        ${opts.extraChangeJs ?? ''}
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
          renderConnector();
          return;
        }
        if (action === 'rotate-token') {
          const confirmed = await window.lmcpConfirm({
            title: 'Rotate Connector Token',
            message: 'Generate a new connector token and invalidate the current one?',
            details: 'Existing MCP URLs and client snippets using the old token will immediately stop working with HTTP 403.',
            confirmLabel: 'Rotate Token',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) return;
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          try {
            const r = await fetch('/api/token/rotate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
            if (!r.ok) {
              if (typeof window.showToast === 'function') window.showToast('Error: HTTP ' + r.status, { type: 'error' });
              return;
            }
            location.reload();
          } catch (err) {
            if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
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
            if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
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
            if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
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
        ${opts.extraActionsJs ?? ''}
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
    })();
  </script>`;
}

/**
 * Splits a preset command-line string into `[command, ...args]`, respecting single and double
 * quotes while preserving Windows backslashes (only `\"` inside double quotes or `\'` inside
 * single quotes is unescaped). Throws on unclosed quotes.
 *
 * @param {string} raw
 * @returns {string[]}
 */
export function parsePresetCommandLine(raw) {
  const input = String(raw || '').trim();
  if (!input) return [];
  /** @type {string[]} */
  const tokens = [];
  let current = '';
  let quote = '';
  let inToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && i + 1 < input.length && input[i + 1] === quote) {
        current += quote;
        i += 1;
      } else if (ch === quote) {
        quote = '';
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) {
    throw new Error('Unclosed quote in preset command');
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Formats a preset's `command` and `args` back into an editable command-line string,
 * quoting any token that contains whitespace or double quotes so round-tripping preserves spaces.
 *
 * @param {string} command
 * @param {string[]} [args]
 * @returns {string}
 */
export function formatPresetCommandLine(command, args = []) {
  return [command, ...(Array.isArray(args) ? args : [])]
    .filter((part) => part !== undefined && part !== null && String(part).length > 0)
    .map((part) => {
      const s = String(part);
      return /[\s"]/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s;
    })
    .join(' ');
}

/**
 * Generates shared client-side JavaScript implementing `handlePresetAction(action, btn)` for
 * `add-preset`, `edit-preset`, `run-preset`, and `delete-preset` actions on `/folder` and `/terminal`.
 *
 * @param {{
 *   presetsDataElId: string,
 *   presetsEndpoint: string,
 *   runEndpoint: string,
 *   refreshFnName: string,
 *   includeMount?: boolean,
 *   presetsSectionId?: string,
 * }} opts
 * @returns {string}
 */
export function renderPresetEditorClientJs(opts) {
  const dataElId = JSON.stringify(opts.presetsDataElId);
  const presetsEndpoint = JSON.stringify(opts.presetsEndpoint);
  const runEndpoint = JSON.stringify(opts.runEndpoint);
  const refreshFn = opts.refreshFnName;
  const includeMount = Boolean(opts.includeMount);
  const refreshPresetsCall = opts.presetsSectionId
    ? `${refreshFn}([${JSON.stringify(opts.presetsSectionId)}])`
    : `${refreshFn}()`;

  return `
      ${parsePresetCommandLine.toString()}

      ${formatPresetCommandLine.toString()}

      function readCurrentPresets() {
        const dataEl = document.getElementById(${dataElId});
        if (!dataEl || !dataEl.textContent) return [];
        try {
          const parsed = JSON.parse(dataEl.textContent);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      }

      async function handlePresetAction(action, btn) {
        if (action === 'add-preset') {
          const name = ((document.getElementById('preset-name') || {}).value || '').trim();
          const rawCommand = ((document.getElementById('preset-cmd') || {}).value || '').trim();
          ${includeMount ? "const cwd = ((document.getElementById('preset-cwd') || {}).value || '').trim();" : ''}
          const currentPresets = readCurrentPresets();
          try {
            if (!name || !rawCommand) throw new Error('Preset name and command are required');
            if (currentPresets.some((p) => String(p.name || '').trim().toLowerCase() === name.toLowerCase())) {
              throw new Error('Preset "' + name + '" already exists');
            }
            const parts = parsePresetCommandLine(rawCommand);
            if (!parts.length || !parts[0]) throw new Error('Preset name and command are required');
            const nextItem = {
              id: 'preset_' + Date.now().toString(36),
              name,
              command: parts[0],
              args: parts.slice(1),
              ${includeMount ? 'mount: cwd || null,' : ''}
            };
            if (btn instanceof HTMLButtonElement) btn.disabled = true;
            await window.lmcpPostJson(${presetsEndpoint}, { presets: [...currentPresets, nextItem] });
            const nameEl = document.getElementById('preset-name');
            const cmdEl = document.getElementById('preset-cmd');
            if (nameEl instanceof HTMLInputElement) nameEl.value = '';
            if (cmdEl instanceof HTMLInputElement) cmdEl.value = '';
            ${includeMount ? "const cwdEl = document.getElementById('preset-cwd'); if (cwdEl instanceof HTMLInputElement) cwdEl.value = '';" : ''}
            if (typeof window.showToast === 'function') window.showToast('Preset added', { type: 'success' });
            await ${refreshPresetsCall};
          } catch (err) {
            if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          } finally {
            if (btn instanceof HTMLButtonElement) btn.disabled = false;
          }
          return true;
        }
        if (action === 'edit-preset') {
          const cell = btn.parentElement;
          if (!cell || cell.querySelector('input')) return true;
          const currentPresets = readCurrentPresets();
          const idx = Number(btn.getAttribute('data-index'));
          const field = btn.getAttribute('data-field') || '';
          const preset = currentPresets[idx];
          if (!preset || (field !== 'name' && field !== 'command')) return true;
          const originalText = field === 'name'
            ? String(preset.name || '')
            : formatPresetCommandLine(preset.command, preset.args || []);
          const input = document.createElement('input');
          input.type = 'text';
          input.value = originalText;
          input.className = 'mono';
          input.setAttribute('aria-label', 'Edit preset ' + field);
          input.setAttribute('data-no-autosave', 'true');
          btn.style.display = 'none';
          cell.appendChild(input);
          input.focus();
          input.select();
          let finished = false;
          const restore = () => {
            if (input.parentNode) input.remove();
            btn.style.display = '';
            btn.textContent = originalText;
            btn.focus();
          };
          const commit = async () => {
            if (finished) return;
            finished = true;
            const nextVal = input.value.trim();
            if (!nextVal || nextVal === originalText.trim()) {
              restore();
              return;
            }
            if (
              field === 'name' &&
              currentPresets.some((p, i) => i !== idx && String(p.name || '').trim().toLowerCase() === nextVal.toLowerCase())
            ) {
              if (typeof window.showToast === 'function') window.showToast('Error: Preset "' + nextVal + '" already exists', { type: 'error' });
              restore();
              return;
            }
            let parsedParts = null;
            if (field === 'command') {
              try {
                parsedParts = parsePresetCommandLine(nextVal);
                if (!parsedParts.length || !parsedParts[0]) {
                  throw new Error('Preset command is required');
                }
              } catch (parseErr) {
                if (typeof window.showToast === 'function') window.showToast('Error: ' + (parseErr && parseErr.message ? parseErr.message : String(parseErr)), { type: 'error' });
                restore();
                return;
              }
            }
            const updated = currentPresets.map((p, i) => {
              if (i !== idx) return p;
              if (field === 'name') return Object.assign({}, p, { name: nextVal });
              return Object.assign({}, p, { command: parsedParts[0], args: parsedParts.slice(1) });
            });
            try {
              await window.lmcpPostJson(${presetsEndpoint}, { presets: updated });
              if (typeof window.showToast === 'function') window.showToast('Preset updated', { type: 'success' });
              await ${refreshPresetsCall};
            } catch (saveErr) {
              if (typeof window.showToast === 'function') window.showToast('Error: ' + (saveErr && saveErr.message ? saveErr.message : String(saveErr)), { type: 'error' });
              restore();
            }
          };
          input.addEventListener('blur', commit);
          input.addEventListener('keydown', (kev) => {
            if (kev.key === 'Enter') {
              kev.preventDefault();
              input.blur();
            } else if (kev.key === 'Escape') {
              finished = true;
              restore();
            }
          });
          return true;
        }
        if (action === 'run-preset') {
          const currentPresets = readCurrentPresets();
          const idx = Number(btn.getAttribute('data-index'));
          const preset = currentPresets[idx];
          if (!preset) return true;
          const presetName = preset.name || ('#' + (idx + 1));
          const cmdLine = formatPresetCommandLine(preset.command, preset.args || []);
          const placeholderRe = new RegExp("\\{\\{([A-Za-z_][A-Za-z0-9_-]{0,39})(?::([^}]*))?\\}\\}", "g");
          const seenParams = new Map();
          for (const rawArg of (preset.args || [])) {
            if (typeof rawArg !== 'string') continue;
            placeholderRe.lastIndex = 0;
            let m;
            while ((m = placeholderRe.exec(rawArg)) !== null) {
              if (!seenParams.has(m[1])) seenParams.set(m[1], m[2]);
            }
          }
          const paramValues = {};
          if (seenParams.size > 0) {
            let pIdx = 0;
            for (const [pName, pDefault] of seenParams.entries()) {
              const entered = await window.lmcpPrompt({
                title: 'Preset Parameter: ' + pName,
                message: 'Enter value for "{{' + pName + '}}" in preset "' + presetName + '":',
                defaultValue: pDefault !== undefined ? pDefault : '',
                placeholder: pDefault !== undefined ? 'Default: ' + pDefault : 'Required value',
                confirmLabel: pIdx === seenParams.size - 1 ? 'Run' : 'Next',
              });
              if (entered === null) return true;
              paramValues[pName] = entered;
              pIdx += 1;
            }
          } else {
            const confirmed = await window.lmcpConfirm({
              title: 'Run Command Preset',
              message: 'Run command preset "' + presetName + '"?',
              details: ${includeMount ? "cmdLine + (preset.mount ? ' (mount: ' + preset.mount + ')' : '')" : 'cmdLine'},
              confirmLabel: 'Run',
              cancelLabel: 'Cancel',
            });
            if (!confirmed) return true;
          }
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          try {
            const res = await window.lmcpPostJson(${runEndpoint}, {
              presetId: preset.id || preset.name,
              ${includeMount ? 'mount: preset.mount || undefined,' : ''}
              ...(seenParams.size > 0 ? { params: paramValues } : {}),
            });
            const out = String(res.result?.stdout || res.result?.stderr || '').trim().split(/\\r?\\n/).slice(-1)[0] || '';
            if (typeof window.showToast === 'function') {
              window.showToast('Ran preset "' + presetName + '"' + (out ? ': ' + out.slice(0, 120) : ''), { type: 'success' });
            }
            await ${refreshFn}();
          } catch (err) {
            if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          } finally {
            if (btn instanceof HTMLButtonElement) btn.disabled = false;
          }
          return true;
        }
        if (action === 'delete-preset') {
          const currentPresets = readCurrentPresets();
          const idx = Number(btn.getAttribute('data-index'));
          const presetName = currentPresets[idx]?.name || ('#' + (idx + 1));
          const confirmed = await window.lmcpConfirm({
            title: 'Remove Command Preset',
            message: 'Remove command preset "' + presetName + '"?',
            confirmLabel: 'Remove',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) return true;
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          try {
            const next = currentPresets.filter((_, i) => i !== idx);
            await window.lmcpPostJson(${presetsEndpoint}, { presets: next });
            if (typeof window.showToast === 'function') window.showToast('Preset removed', { type: 'success' });
            await ${refreshPresetsCall};
          } catch (err) {
            if (typeof window.showToast === 'function') window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          } finally {
            if (btn instanceof HTMLButtonElement) btn.disabled = false;
          }
          return true;
        }
        return false;
      }
  `;
}

/**
 * Renders a shared `toolsetProfile` (`Full` / `Compact`) segmented selector with optimistic redraw,
 * in-flight guard, rollback on error, `role="status"` live announcement, and `44px` touch target.
 *
 * @param {{
 *   serviceId: string,
 *   currentProfile?: 'full' | 'compact' | string,
 *   disabled?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderToolsetProfileControlHtml(opts) {
  const serviceId = escapeHtml(opts.serviceId);
  const current = opts.currentProfile === 'compact' ? 'compact' : 'full';
  const disabledAttr = opts.disabled ? ' disabled' : '';
  const selectId = `toolset-profile-${serviceId}`;
  const statusId = `toolset-profile-status-${serviceId}`;
  return [
    `<div class="toolset-profile-control" data-service-id="${serviceId}">`,
    `  <label for="${selectId}" class="toolset-profile-label">Toolset Profile</label>`,
    `  <select id="${selectId}" class="toolset-profile-select" data-toolset-profile-service="${serviceId}" aria-label="Toolset Profile for ${serviceId}"${disabledAttr}>`,
    `    <option value="full"${current === 'full' ? ' selected' : ''}>Full (all tools)</option>`,
    `    <option value="compact"${current === 'compact' ? ' selected' : ''}>Compact (core tools)</option>`,
    '  </select>',
    `  <span id="${statusId}" class="sr-only" role="status" aria-live="polite"></span>`,
    '</div>',
  ].join('\n');
}

/**
 * Renders a responsive uPlot telemetry sparkline card (`minmax(0, 1fr)` mobile-safe)
 * with graceful fallback text when no data points are present yet.
 *
 * @param {{
 *   id: string,
 *   title: string,
 *   unit?: string,
 *   values?: number[],
 * }} opts
 * @returns {string}
 */
export function renderTelemetrySparklineHtml(opts) {
  const safeId = escapeHtml(opts.id);
  const safeTitle = escapeHtml(opts.title);
  const safeUnit = escapeHtml(opts.unit || '');
  const nums = Array.isArray(opts.values) ? opts.values.filter((n) => typeof n === 'number' && Number.isFinite(n)) : [];
  const latest = nums.length > 0 ? `${nums[nums.length - 1]}${safeUnit}` : '—';
  const dataJson = escapeHtml(JSON.stringify(nums.slice(-60)));
  const canvasA11y =
    nums.length > 0 ? `role="img" aria-label="${safeTitle} sparkline (${latest})"` : 'aria-hidden="true"';
  const emptyFallback = nums.length > 0 ? '' : '<span class="meta">No data yet</span>';
  return [
    `<div class="telemetry-sparkline-card" data-sparkline-id="${safeId}" data-sparkline-values="${dataJson}" data-sparkline-unit="${safeUnit}">`,
    '  <div class="telemetry-sparkline-head">',
    `    <span class="telemetry-sparkline-title">${safeTitle}</span>`,
    `    <strong class="telemetry-sparkline-latest">${latest}</strong>`,
    '  </div>',
    `  <div id="sparkline-${safeId}" class="telemetry-sparkline-canvas" ${canvasA11y}>${emptyFallback}</div>`,
    '</div>',
  ].join('\n');
}
