// @ts-check

/**
 * Shared dashboard date/time formatter for both SSR markup and client-side
 * local-browser-time hydration across all `local-mcp` dashboard views
 * (`Shared`, `Browser`, `Folder`, `Terminal`, `Desktop`, `Download`, and `Audit Log`).
 *
 * All populated timestamps display in local browser time (`YYYY-MM-DD HH:MM`,
 * `HH:MM:SS`, `YYYY-MM-DD`, or full) and carry the full local date + local time
 * + UTC offset (`YYYY-MM-DD HH:MM:SS (+HH:MM)`) in both `title` and `data-tooltip`.
 */

/**
 * Escapes HTML special characters for attribute values.
 *
 * @param {string} str
 * @returns {string}
 */
function escapeAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * @typedef {'time' | 'datetime' | 'date' | 'full'} LocalDateTimeMode
 */

/**
 * Formats an ISO-8601 timestamp string into a deterministic SSR fallback string
 * before client-side browser-timezone hydration runs.
 *
 * @param {string | number | Date | null | undefined} value
 * @param {LocalDateTimeMode} [mode='datetime']
 * @returns {string}
 */
export function formatIsoFallback(value, mode = 'datetime') {
  if (value === null || value === undefined || value === '') return '';
  const raw = value instanceof Date ? (Number.isNaN(value.getTime()) ? '' : value.toISOString()) : String(value).trim();
  if (!raw) return '';

  const tIdx = raw.indexOf('T');
  if (mode === 'time') {
    return tIdx !== -1 && raw.length >= tIdx + 9 ? raw.slice(tIdx + 1, tIdx + 9) : raw.slice(0, 8);
  }
  if (mode === 'date') {
    return raw.slice(0, 10);
  }
  if (mode === 'full') {
    return tIdx !== -1 ? raw.slice(0, 19).replace('T', ' ') : raw;
  }
  // 'datetime' (YYYY-MM-DD HH:MM)
  return tIdx !== -1 ? raw.slice(0, 16).replace('T', ' ') : raw;
}

/**
 * Builds SSR HTML attributes (`data-local-ts`, `data-local-ts-mode`, `data-tooltip`,
 * `title`) and initial fallback text for a timestamp element.
 *
 * @param {string | number | Date | null | undefined} value
 * @param {{
 *   mode?: LocalDateTimeMode,
 *   emptyText?: string,
 *   emptyTitle?: string,
 * }} [opts]
 * @returns {{ attrs: string, text: string, raw: string }}
 */
export function renderLocalTimestampAttrs(value, opts = {}) {
  const mode = opts.mode ?? 'datetime';
  const emptyText = opts.emptyText ?? '—';
  const emptyTitle = opts.emptyTitle ?? '';

  const raw =
    value === null || value === undefined
      ? ''
      : value instanceof Date
        ? Number.isNaN(value.getTime())
          ? ''
          : value.toISOString()
        : String(value).trim();

  if (!raw) {
    const titleAttrs = emptyTitle ? `data-tooltip="${escapeAttr(emptyTitle)}" title="${escapeAttr(emptyTitle)}"` : '';
    return { attrs: titleAttrs, text: emptyText, raw: '' };
  }

  const text = formatIsoFallback(raw, mode);
  const parts = [
    `data-local-ts="${escapeAttr(raw)}"`,
    `data-local-ts-mode="${escapeAttr(mode)}"`,
    `data-tooltip="${escapeAttr(raw)}"`,
    `title="${escapeAttr(raw)}"`,
  ];
  if (emptyText !== '—') {
    parts.push(`data-local-ts-empty="${escapeAttr(emptyText)}"`);
  }
  if (emptyTitle) {
    parts.push(`data-local-ts-empty-title="${escapeAttr(emptyTitle)}"`);
  }
  return { attrs: parts.join(' '), text, raw };
}

/**
 * Returns the shared client-side JavaScript (injected once in `dashboard-shell.js`)
 * that exposes `window.lmcpFormatLocalDateTime` and `window.lmcpLocalizeTimestamps`,
 * and automatically hydrates `[data-local-ts]` and `[data-audit-ts]` elements on
 * `DOMContentLoaded` and `lmcp:view-refreshed`.
 *
 * @returns {string} JavaScript snippet safe to embed inside a `<script>` tag.
 */
export function getDateTimeClientScript() {
  return `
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
        if (/^-?\\d{9,}$/.test(raw)) {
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
          const fallbackText =
            mode === 'time'
              ? fallbackShort
              : mode === 'date'
                ? raw.slice(0, 10)
                : raw;
          return { text: fallbackText, short: fallbackShort, date: raw.slice(0, 10), time: fallbackShort, full: raw, valid: false };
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
      window.addEventListener('lmcp:view-refreshed', () => window.lmcpLocalizeTimestamps(document));`;
}
