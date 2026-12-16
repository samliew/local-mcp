// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local Download` (`/download`).
 *
 * Follows `AGENTS.md` Section 7 and `Local Terminal` UI/naming conventions:
 * - Zero inline `<style>` tags (all styles live in `src/shared/css/common.scss`).
 * - Security Posture card placed first in Overview grid; Security Settings placed right after Telemetry.
 * - Uses shared `renderServiceClientScript({ ..., extraActionsJs })` and `renderLogLinesHtml()`.
 * - Double-escaped regexes inside template-literal `<script>` blocks.
 * - Client-hydrated download table & log viewer re-hydrate cleanly on `lmcp:view-refreshed`.
 */
import {
  buildServiceNavItems,
  COPY_ICON_SVG,
  escapeHtml,
  REFRESH_ICON_SVG,
  renderDashboardShell,
} from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderLogLinesHtml,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderServiceClientScript,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  mergeDownloadSettings,
  resolvePageSetupDismissed,
} from '../shared/settings-store.js';

/**
 * Formats a byte count into a compact human-readable string (`B`, `KB`, `MB`, `GB`).
 *
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  const n = typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

/**
 * Renders SSR table rows for live MDM downloads.
 *
 * @param {Array<Record<string, unknown>>} downloads
 * @param {boolean} effectiveRo
 * @param {string} mdmState
 * @returns {string}
 */
function renderDownloadRowsHtml(downloads, effectiveRo, mdmState) {
  const list = Array.isArray(downloads) ? [...downloads].reverse() : [];
  if (list.length === 0) {
    const emptyMsg =
      mdmState === 'running'
        ? 'No downloads in MDM list yet.'
        : mdmState === 'not_installed'
          ? 'Mister Download Manager is not installed.'
          : 'MDM sidecar is not running.';
    return `<tr><td colspan="6" class="muted">${emptyMsg}</td></tr>`;
  }
  return list
    .map((d) => {
      const id = Number(d.id ?? 0);
      const name = String(d.name || d.url || `Download #${id}`);
      const status = String(d.status || 'Unknown');
      const statusLower = status.toLowerCase();
      const pillClass =
        statusLower === 'complete'
          ? 'ok'
          : statusLower === 'downloading'
            ? 'info'
            : statusLower === 'error'
              ? 'bad'
              : statusLower === 'queued'
                ? 'warn'
                : '';
      const size = Number(d.size ?? 0);
      const downloaded = Number(d.downloaded ?? 0);
      const pct =
        Number.isFinite(size) && size > 0 && Number.isFinite(downloaded)
          ? Math.min(100, Math.max(0, Math.round((downloaded / size) * 100)))
          : statusLower === 'complete'
            ? 100
            : 0;
      const speed = Number(d.speed ?? 0);
      const cat = String(d.category || '—');
      const queue = String(d.queue || 'main');
      const isDownloading = statusLower === 'downloading';
      const isComplete = statusLower === 'complete';

      return `<tr>
        <td>
          <div class="mono">${escapeHtml(name)}</div>
          ${d.error ? `<div class="field-desc text-amber">${escapeHtml(String(d.error))}</div>` : ''}
        </td>
        <td class="nowrap"><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
        <td class="nowrap">
          <div class="dl-progress-wrap" aria-label="${pct}%">
            <div class="dl-progress-bar"><div class="dl-progress-fill" style="width:${pct}%"></div></div>
            <span class="mono">${pct}% (${escapeHtml(formatBytes(downloaded))}${size > 0 ? ` / ${escapeHtml(formatBytes(size))}` : ''})</span>
          </div>
        </td>
        <td class="mono nowrap">${speed > 0 ? `${escapeHtml(formatBytes(speed))}/s` : '—'}</td>
        <td class="mono nowrap">${escapeHtml(cat)} / ${escapeHtml(queue)}</td>
        <td class="text-right nowrap">
          <div class="controls mt-0">
            ${isDownloading ? `<button type="button" class="btn" data-action="download-item-action" data-dl-act="pause" data-dl-id="${id}" data-tooltip="Pause this download (allowed even in Read-Only mode).">Pause</button>` : ''}
            ${!isDownloading && !isComplete ? `<button type="button" class="btn" data-action="download-item-action" data-dl-act="start" data-dl-id="${id}"${effectiveRo ? ' disabled' : ''} data-tooltip="Start or resume this download.">Resume</button>` : ''}
            <button type="button" class="btn" data-action="download-item-action" data-dl-act="remove" data-dl-id="${id}"${effectiveRo ? ' disabled' : ''} data-tooltip="Remove entry from MDM list (keeps file on disk).">Remove</button>
            <button type="button" class="btn danger" data-action="download-item-action" data-dl-act="delete" data-dl-id="${id}" data-dl-name="${escapeHtml(name)}"${effectiveRo ? ' disabled' : ''} data-tooltip="Remove entry AND delete downloaded file from disk.">Delete File</button>
          </div>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * Shared client-side download table & log viewer script (re-hydrates across `lmcp:view-refreshed`).
 *
 * @param {{ initialLogs: Array<{ timestamp: string, stream: string, text: string }>, effectiveRo: boolean, mdmState: string }} opts
 * @returns {string}
 */
function renderDownloadWidgetsScript(opts) {
  const initialLogsJson = JSON.stringify(Array.isArray(opts.initialLogs) ? opts.initialLogs : []).replace(
    /</g,
    '\\u003c'
  );
  const metaJson = JSON.stringify({
    effectiveRo: Boolean(opts.effectiveRo),
    mdmState: String(opts.mdmState || 'not_installed'),
  }).replace(/</g, '\\u003c');

  return `<script>
    (function () {
      let dlMeta = ${metaJson};
      let cachedLogs = ${initialLogsJson};
      let selectedLogStream = 'all';
      let hasActiveTransfers = false;

      const esc = (v) => (typeof window.escapeHtml === 'function' ? window.escapeHtml(v) : String(v ?? ''));

      function fmtBytes(bytes) {
        const n = typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
        if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
        if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
        if (n >= 1024) return Math.round(n / 1024) + ' KB';
        return Math.round(n) + ' B';
      }

      function syncMetaFromDom() {
        const el = document.getElementById('download-page-meta');
        if (!el || !el.textContent) return;
        try {
          const parsed = JSON.parse(el.textContent);
          if (parsed && typeof parsed === 'object') dlMeta = parsed;
        } catch {}
      }

      function renderDownloadsTable(downloads, mdmState) {
        const tbody = document.getElementById('dl-queue-tbody');
        const countEl = document.getElementById('dl-queue-count');
        const list = Array.isArray(downloads) ? [...downloads].reverse() : [];
        hasActiveTransfers = list.some((d) => {
          const st = String(d && d.status ? d.status : '').toLowerCase();
          return st === 'downloading' || st === 'queued';
        });
        if (countEl) countEl.textContent = String(list.length);
        if (!tbody) return;
        const activeState = mdmState || dlMeta.mdmState || 'not_installed';
        const ro = Boolean(dlMeta.effectiveRo);
        if (list.length === 0) {
          const emptyMsg =
            activeState === 'running'
              ? 'No downloads in MDM list yet.'
              : activeState === 'not_installed'
                ? 'Mister Download Manager is not installed.'
                : 'MDM sidecar is not running.';
          tbody.innerHTML = '<tr><td colspan="6" class="muted">' + esc(emptyMsg) + '</td></tr>';
          return;
        }
        tbody.innerHTML = list
          .map((d) => {
            const id = Number(d.id ?? 0);
            const name = String(d.name || d.url || 'Download #' + id);
            const status = String(d.status || 'Unknown');
            const stLower = status.toLowerCase();
            const pillClass =
              stLower === 'complete'
                ? 'ok'
                : stLower === 'downloading'
                  ? 'info'
                  : stLower === 'error'
                    ? 'bad'
                    : stLower === 'queued'
                      ? 'warn'
                      : '';
            const size = Number(d.size ?? 0);
            const downloaded = Number(d.downloaded ?? 0);
            const pct =
              Number.isFinite(size) && size > 0 && Number.isFinite(downloaded)
                ? Math.min(100, Math.max(0, Math.round((downloaded / size) * 100)))
                : stLower === 'complete'
                  ? 100
                  : 0;
            const speed = Number(d.speed ?? 0);
            const cat = String(d.category || '—');
            const queue = String(d.queue || 'main');
            const isDownloading = stLower === 'downloading';
            const isComplete = stLower === 'complete';
            const disAttr = ro ? ' disabled' : '';

            return (
              '<tr>' +
              '<td><div class="mono">' +
              esc(name) +
              '</div>' +
              (d.error ? '<div class="field-desc text-amber">' + esc(String(d.error)) + '</div>' : '') +
              '</td>' +
              '<td class="nowrap"><span class="pill ' +
              pillClass +
              '">' +
              esc(status) +
              '</span></td>' +
              '<td class="nowrap"><div class="dl-progress-wrap"><div class="dl-progress-bar"><div class="dl-progress-fill" style="width:' +
              pct +
              '%"></div></div><span class="mono">' +
              pct +
              '% (' +
              esc(fmtBytes(downloaded)) +
              (size > 0 ? ' / ' + esc(fmtBytes(size)) : '') +
              ')</span></div></td>' +
              '<td class="mono nowrap">' +
              (speed > 0 ? esc(fmtBytes(speed)) + '/s' : '—') +
              '</td>' +
              '<td class="mono nowrap">' +
              esc(cat) +
              ' / ' +
              esc(queue) +
              '</td>' +
              '<td class="text-right nowrap"><div class="controls mt-0">' +
              (isDownloading
                ? '<button type="button" class="btn" data-action="download-item-action" data-dl-act="pause" data-dl-id="' +
                  id +
                  '">Pause</button>'
                : '') +
              (!isDownloading && !isComplete
                ? '<button type="button" class="btn" data-action="download-item-action" data-dl-act="start" data-dl-id="' +
                  id +
                  '"' +
                  disAttr +
                  '>Resume</button>'
                : '') +
              '<button type="button" class="btn" data-action="download-item-action" data-dl-act="remove" data-dl-id="' +
              id +
              '"' +
              disAttr +
              '>Remove</button>' +
              '<button type="button" class="btn danger" data-action="download-item-action" data-dl-act="delete" data-dl-id="' +
              id +
              '" data-dl-name="' +
              esc(name) +
              '"' +
              disAttr +
              '>Delete File</button>' +
              '</div></td>' +
              '</tr>'
            );
          })
          .join('');
      }

      async function loadDownloadStatus(quiet = false) {
        syncMetaFromDom();
        try {
          const r = await fetch('/api/download/status', { cache: 'no-store' });
          const data = await r.json().catch(() => null);
          if (!r.ok) {
            if (!quiet && typeof window.showToast === 'function') {
              window.showToast('Failed to load download status: ' + ((data && data.error) || ('HTTP ' + r.status)), {
                type: 'error',
              });
            }
            return;
          }
          if (!data || typeof data !== 'object') return;
          const mdmState = data.mdm && typeof data.mdm.state === 'string' ? data.mdm.state : undefined;
          renderDownloadsTable(data.downloads || [], mdmState);
        } catch (err) {
          if (!quiet && typeof window.showToast === 'function') {
            window.showToast(
              'Failed to load download status: ' + (err instanceof Error ? err.message : String(err)),
              { type: 'error' }
            );
          }
        }
      }

      function formatLogTs(iso) {
        const s = String(iso || '');
        const tIdx = s.indexOf('T');
        return tIdx !== -1 && s.length >= tIdx + 9 ? s.slice(tIdx + 1, tIdx + 9) : s.slice(0, 8);
      }

      function getFilteredLogs() {
        const list = Array.isArray(cachedLogs) ? cachedLogs : [];
        if (selectedLogStream === 'all') return list;
        return list.filter((e) => e && e.stream === selectedLogStream);
      }

      function renderMdmLogs() {
        const box = document.getElementById('dl-logs-box');
        const countEl = document.getElementById('dl-logs-count');
        const sel = document.getElementById('dl-logs-stream');
        if (sel instanceof HTMLSelectElement && sel.value !== selectedLogStream) {
          sel.value = selectedLogStream;
        }
        const filtered = getFilteredLogs();
        if (countEl) countEl.textContent = String(filtered.length);
        if (!box) return;
        const wasAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
        if (filtered.length === 0) {
          box.innerHTML =
            '<div class="svc-log-empty">' +
            (selectedLogStream === 'all'
              ? 'No MDM sidecar log entries captured yet.'
              : 'No ' + esc(selectedLogStream) + ' log entries captured yet.') +
            '</div>';
          return;
        }
        box.innerHTML = filtered
          .map((e) => {
            const stream = e.stream === 'stderr' ? 'stderr' : e.stream === 'system' ? 'system' : 'stdout';
            const badge = stream === 'stderr' ? 'ERR' : stream === 'system' ? 'SYS' : 'OUT';
            return (
              '<div class="svc-log-line">' +
              '<span class="svc-log-ts nowrap">' +
              esc(formatLogTs(e.timestamp)) +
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
        if (wasAtBottom) box.scrollTop = box.scrollHeight;
      }

      async function loadMdmLogs(quiet = false) {
        try {
          const r = await fetch('/api/download/logs?limit=100', { cache: 'no-store' });
          const data = await r.json().catch(() => null);
          if (!r.ok) {
            if (!quiet && typeof window.showToast === 'function') {
              window.showToast('Failed to load MDM logs: ' + ((data && data.error) || ('HTTP ' + r.status)), {
                type: 'error',
              });
            }
            return;
          }
          if (data && Array.isArray(data.logs)) {
            cachedLogs = data.logs;
            renderMdmLogs();
          }
        } catch (err) {
          if (!quiet && typeof window.showToast === 'function') {
            window.showToast('Failed to load MDM logs: ' + (err instanceof Error ? err.message : String(err)), {
              type: 'error',
            });
          }
        }
      }

      window.__lmcpDownload = {
        loadDownloadStatus,
        loadMdmLogs,
        getFilteredLogs,
      };

      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        if (el instanceof HTMLSelectElement && el.id === 'dl-logs-stream') {
          selectedLogStream = el.value || 'all';
          renderMdmLogs();
          return;
        }
        if (el instanceof HTMLInputElement && el.id === 'set-dl-allowed-dirs') {
          const dirs = el.value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          await fetch('/api/download/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ allowedDownloadDirs: dirs }),
          })
            .then(async (r) => {
              const d = await r.json().catch(() => ({}));
              if (!r.ok && typeof window.showToast === 'function') {
                window.showToast('Error: ' + (d.error || ('HTTP ' + r.status)), { type: 'error' });
              } else if (typeof window.showToast === 'function') {
                window.showToast('Updated allowed download folders', { type: 'success' });
              }
            })
            .catch((err) => {
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
              }
            });
          return;
        }
        if (el instanceof HTMLInputElement && el.id === 'set-dl-min-free-mib') {
          const mib = Math.max(0, Math.round(Number(el.value || 0)));
          if (!Number.isFinite(mib)) return;
          await fetch('/api/download/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ minFreeDiskBytes: mib * 1024 * 1024 }),
          })
            .then(async (r) => {
              const d = await r.json().catch(() => ({}));
              if (!r.ok && typeof window.showToast === 'function') {
                window.showToast('Error: ' + (d.error || ('HTTP ' + r.status)), { type: 'error' });
              } else if (typeof window.showToast === 'function') {
                window.showToast('Updated minimum free disk floor', { type: 'success' });
              }
            })
            .catch((err) => {
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
              }
            });
          return;
        }
        if (el instanceof HTMLInputElement && el.id === 'set-dl-ssrf') {
          const field = el.closest('.toggle-field');
          if (field) field.classList.toggle('danger-state', !el.checked);
          const titleEl = field ? field.querySelector('.toggle-title') : null;
          if (titleEl) {
            titleEl.textContent = el.checked
              ? 'SSRF Protection (Block Internal URLs)'
              : 'SSRF Protection (Block Internal URLs) (OFF — Risk)';
          }
        }
      });

      window.addEventListener('lmcp:view-refreshed', () => {
        syncMetaFromDom();
        renderMdmLogs();
        void loadDownloadStatus(true);
        void loadMdmLogs(true);
      });

      const pollTimer = setInterval(() => {
        if (hasActiveTransfers && !document.hidden) {
          void loadDownloadStatus(true);
        }
      }, 2500);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();

      renderMdmLogs();
      void loadDownloadStatus(true);
      void loadMdmLogs(true);
    })();
  </script>`;
}

/**
 * Renders the `Local Download` dashboard view (`/download`).
 *
 * @param {{ services: import('../shared/service-plugin.js').ServiceHealthStatus[], readOnly: boolean, globalReadOnly?: boolean, enableOpenApi?: boolean, disabledTools?: string[], availableTools?: Array<string | { name: string }>, registeredTools?: Array<{ name: string, category?: string, readOnlyAllowed?: boolean }>, audit?: Array<Record<string, unknown>>, settings?: { dashboardSetupDismissed?: boolean, dashboardSetupDismissedPages?: Record<string, boolean>, dashboardSetupSteps?: Record<string, 'done' | 'pending' | 'skipped'>, dashboardCollapsedSections?: Record<string, boolean> }, telemetry?: { totalRequests?: number, downloadsAdded?: number, downloadsPaused?: number, downloadsRemoved?: number, inspectionsRun?: number, archivesExtracted?: number, sampleCount?: number, p50Ms?: number, p95Ms?: number, topTools?: Array<{ tool: string, count: number }> }, urls?: { sharedPublicMcp?: string | null, sharedLocalMcp?: string, openApiUrl?: string | null }, proxy?: { paused?: boolean }, downloadSettings?: Partial<import('../shared/settings-store.js').DownloadServiceSettings> | null, mdm?: import('./mdm-manager.js').MdmSnapshot | null, downloads?: Array<Record<string, unknown>>, speed?: number, queues?: string[], categories?: string[], freeDiskBytes?: number, mdmLogs?: Array<{ timestamp: string, stream: string, text: string }>, taskAgent?: import('../shared/settings-store.js').TaskAgentSettings, agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null }} state
 * @returns {string}
 */
export function renderDownloadDashboardView(state) {
  const navItems = buildServiceNavItems(state.services, Boolean(state.proxy?.paused));

  const collapsed = state.settings?.dashboardCollapsedSections;
  const setupDismissed = resolvePageSetupDismissed(state.settings, 'download');
  const setupSteps = state.settings?.dashboardSetupSteps;
  const dlSvc = state.services.find((s) => s.id === 'download');
  const dlEnabled = dlSvc ? dlSvc.enabled !== false : true;
  const isPaused = Boolean(state.proxy?.paused);
  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const allRegistered = state.registeredTools ?? [];
  const availableCount = (state.availableTools ?? allRegistered).length;
  const tel = state.telemetry ?? {};
  const dlSettings = mergeDownloadSettings(state.downloadSettings ?? {}, DEFAULT_DOWNLOAD_SETTINGS);
  const mdm = state.mdm ?? null;
  const mdmInstalled = Boolean(mdm?.installed);
  const dlStatusText = isPaused
    ? 'STOPPED'
    : !dlEnabled
      ? 'DISABLED'
      : mdm && !mdmInstalled
        ? 'NOT INSTALLED'
        : dlSvc
          ? String(dlSvc.state || 'stopped')
              .toUpperCase()
              .replace(/_/g, ' ')
          : 'RUNNING';
  const mdmState = !dlSettings.enabled ? 'disabled' : (mdm?.state ?? (mdmInstalled ? 'stopped' : 'not_installed'));
  const mdmStatusText = mdmState.toUpperCase().replace(/_/g, ' ');
  const mdmStatusPillClass =
    mdmState === 'running'
      ? 'ok'
      : mdmState === 'crashed'
        ? 'bad'
        : mdmState === 'starting' || mdmState === 'restarting' || mdmState === 'installing'
          ? 'warn'
          : '';
  const mdmRunning = mdmState === 'running';
  const mdmVersionLabel = mdm?.version ? `v${mdm.version}` : mdmInstalled ? 'Installed' : 'Not Installed';
  const downloads = Array.isArray(state.downloads) ? state.downloads : [];
  const activeCount = downloads.filter((d) => String(d.status || '').toLowerCase() === 'downloading').length;
  const speedBytes = typeof state.speed === 'number' ? state.speed : 0;
  const freeBytes = typeof state.freeDiskBytes === 'number' ? state.freeDiskBytes : 0;
  const minFreeMiB = Math.max(0, Math.round((dlSettings.minFreeDiskBytes ?? 0) / (1024 * 1024)));

  const pageMetaJson = JSON.stringify({
    effectiveRo,
    mdmState,
  }).replace(/</g, '\\u003c');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'download',
      subtitle:
        'Install and verify Mister Download Manager, configure your confined download folder and protocol guardrails, and connect your AI client via <span class="mono">/mcp</span>.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'download-install',
          title: '1. Install & Verify MDM Sidecar',
          descriptionHtml:
            'Download the checksum-verified portable <strong>Mister Download Manager</strong> binary and run <span class="mono">--self-check</span>.',
          href: '#sec-download-sidecar',
          linkLabel: 'Sidecar Runtime',
          linkTooltip: 'Jump to Sidecar Runtime & Logs.',
          extraActionsHtml: `<button type="button" class="btn primary" data-action="install-mdm" data-tooltip="Download, SHA-256 verify, and install Mister Download Manager (loopback only).">${mdmInstalled ? 'Reinstall / Update MDM' : 'Install MDM'}</button>`,
          autoDone: mdmInstalled,
        },
        {
          id: 'download-folder',
          title: '2. Configure Download Folder & Guardrails',
          descriptionHtml:
            'Verify your <strong>Default Download Folder</strong>, <strong>SSRF Protection</strong>, and opt-in <strong>Torrents / FTP / Media</strong> toggles.',
          links: [
            {
              href: '#sec-download-sidecar',
              label: 'Download Folder',
              tooltip: 'Jump to Sidecar Runtime & Folder settings.',
            },
            {
              href: '#sec-download-security',
              label: 'Guardrails',
              tooltip: 'Jump to Security Settings.',
            },
          ],
          autoDone: mdm?.downloadDirValid !== false,
        },
        {
          id: 'download-connect',
          title: '3. Connect MCP Client',
          descriptionHtml:
            'Copy the shared <span class="mono">/mcp</span> connector URL from <strong>Connection</strong> on Shared into Claude, Cursor, or Antigravity.',
          href: '/#sec-shared-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Open Connection URLs and snippets on Shared.',
          autoDone: (tel.totalRequests ?? 0) > 0,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-download-overview"${sectionOpenAttr(collapsed, 'sec-download-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric">${effectiveRo ? 'READ-ONLY' : 'READ/WRITE'}</div>
              <div class="meta">SSRF: ${dlSettings.blockInternalUrls ? 'ON' : 'OFF'} • Torrents: ${dlSettings.allowTorrents ? 'ON' : 'OFF'} • FTP: ${dlSettings.allowFtp ? 'ON' : 'OFF'} • Tools: ${availableCount}</div>
              <div class="controls">
                <button type="button" class="btn${effectiveRo ? ' warn' : ''}" data-action="toggle-readonly-btn" data-value="${state.readOnly ? 'false' : 'true'}"${state.globalReadOnly ? ' disabled title="Global Read-Only is ON on the Shared Dashboard."' : ' data-tooltip="Toggle Read-Only mode for Local Download (pause kill switches stay enabled)."'}>Read-Only: ${effectiveRo ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric">${escapeHtml(dlStatusText)}</div>
              <div class="controls">
                <button type="button" class="btn${dlEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="download" data-enabled="${dlEnabled ? 'false' : 'true'}">${dlEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="download" data-mode="quick" data-tooltip="Reload Local Download handler without restarting the daemon.">Quick Restart</button>
                <button type="button" class="btn danger" data-action="restart-service" data-service="download" data-mode="full" data-tooltip="Fully stop and restart the Local Download service.">Full Restart</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>MDM Sidecar</h2>
              <div class="metric">${escapeHtml(mdmStatusText)}</div>
              <div class="meta">${escapeHtml(mdmVersionLabel)} • Active: ${activeCount} • Speed: ${escapeHtml(formatBytes(speedBytes))}/s${freeBytes > 0 ? ` • Free: ${escapeHtml(formatBytes(freeBytes))}` : ''}</div>
              <div class="controls">
                ${
                  !mdmInstalled
                    ? `<button type="button" class="btn primary" data-action="install-mdm" data-tooltip="Download, SHA-256 verify, and install Mister Download Manager (loopback only).">Install MDM</button>`
                    : `<button type="button" class="btn danger" data-action="pause-all-downloads"${!mdmRunning ? ' disabled' : ''} data-tooltip="Stop the active download queue immediately (allowed even in Read-Only mode).">Pause All</button>
                       <button type="button" class="btn" data-action="restart-mdm" data-tooltip="Restart the headless MDM sidecar process.">Restart MDM</button>`
                }
              </div>
            </div>
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-download-telemetry',
      collapsedMap: collapsed,
      totalRequests: tel.totalRequests ?? 0,
      sampleCount: tel.sampleCount ?? 0,
      p50Ms: tel.p50Ms ?? 0,
      p95Ms: tel.p95Ms ?? 0,
      metrics: [
        { label: 'Downloads Added', value: tel.downloadsAdded ?? 0 },
        { label: 'Downloads Paused', value: tel.downloadsPaused ?? 0 },
        { label: 'Inspections Run', value: tel.inspectionsRun ?? 0 },
        { label: 'Archives Extracted', value: tel.archivesExtracted ?? 0 },
      ],
      topTools: tel.topTools,
    })}

    <div id="sec-download-security" class="card section">
      <details class="sec-details" data-section-id="sec-download-security"${sectionOpenAttr(collapsed, 'sec-download-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    <span class="switch"><input id="set-dl-readonly" type="checkbox" data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">${state.globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks mutating download tools while keeping emergency pause and queue stop kill switches active.</div>
                </div>
                <div class="toggle-field${dlSettings.blockInternalUrls ? '' : ' danger-state'}">
                  <label class="toggle-row" for="set-dl-ssrf">
                    <span class="toggle-title">SSRF Protection (Block Internal URLs)${dlSettings.blockInternalUrls ? '' : ' (OFF — Risk)'}</span>
                    <span class="switch"><input id="set-dl-ssrf" type="checkbox" data-autosave-key="blockInternalUrls" ${dlSettings.blockInternalUrls ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Validates DNS and pre-resolves HTTP redirects to block loopback, RFC 1918, metadata, and Tailscale IPs.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-redact">
                    <span class="toggle-title">Redact Query Strings in Audit Logs</span>
                    <span class="switch"><input id="set-dl-redact" type="checkbox" data-autosave-key="redactUrlsInAudit" ${dlSettings.redactUrlsInAudit ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Strips pre-signed download tokens and embedded URL credentials from audit logs and approval feeds.</div>
                </div>
              </div>
            </div>

            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-ftp">
                    <span class="toggle-title">Allow FTP / FTPS</span>
                    <span class="switch"><input id="set-dl-ftp" type="checkbox" data-autosave-key="allowFtp" ${dlSettings.allowFtp ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Permits public <span class="mono">ftp://</span> and <span class="mono">ftps://</span> download URLs.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-torrents">
                    <span class="toggle-title">Allow Torrents / Magnet Links</span>
                    <span class="switch"><input id="set-dl-torrents" type="checkbox" data-autosave-key="allowTorrents" ${dlSettings.allowTorrents ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Permits <span class="mono">download_inspect_torrent</span> and ApprovalQueue-gated <span class="mono">magnet:</span> additions.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-approval-add">
                    <span class="toggle-title">Require Approval for All New Downloads</span>
                    <span class="switch"><input id="set-dl-approval-add" type="checkbox" data-autosave-key="requireApprovalForAdd" ${dlSettings.requireApprovalForAdd ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Holds all MCP download additions in the Dashboard Approval Queue before starting.</div>
                </div>
              </div>
            </div>

            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-media-inspect">
                    <span class="toggle-title">Allow Video Inspection (yt-dlp)</span>
                    <span class="switch"><input id="set-dl-media-inspect" type="checkbox" data-autosave-key="allowMediaInspect" ${dlSettings.allowMediaInspect ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows <span class="mono">download_inspect_video</span> to query video and playlist metadata.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-media-dl">
                    <span class="toggle-title">Allow Video Downloads (yt-dlp / ffmpeg)</span>
                    <span class="switch"><input id="set-dl-media-dl" type="checkbox" data-autosave-key="allowMediaDownload" ${dlSettings.allowMediaDownload ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Permits <span class="mono">download_video</span> to download media streams and subtitles.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-archive">
                    <span class="toggle-title">Allow Safe Archive Extraction</span>
                    <span class="switch"><input id="set-dl-archive" type="checkbox" data-autosave-key="allowArchiveExtract" ${dlSettings.allowArchiveExtract ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Permits ApprovalQueue-gated <span class="mono">download_extract_archive</span> with Zip-Slip and bomb protection.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-headers">
                    <span class="toggle-title">Allow Custom Request Headers</span>
                    <span class="switch"><input id="set-dl-headers" type="checkbox" data-autosave-key="allowCustomHeaders" ${dlSettings.allowCustomHeaders ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Permits CRLF-validated <span class="mono">referer</span> and <span class="mono">user_agent</span> headers on MCP additions.</div>
                </div>
              </div>
            </div>
          </div>

          ${renderOpenApiToggleHtml({
            serviceId: 'download',
            enableOpenApi: Boolean(state.enableOpenApi),
            openApiUrl: state.urls?.openApiUrl ?? null,
            useAutosaveKey: true,
          })}
          ${renderToolTogglesHtml(allRegistered, state.disabledTools ?? [], effectiveRo, [
            ...(dlSettings.allowTorrents ? [] : ['download_inspect_torrent']),
            ...(dlSettings.allowMediaInspect ? [] : ['download_inspect_video']),
            ...(dlSettings.allowMediaDownload ? [] : ['download_video']),
            ...(dlSettings.allowArchiveExtract ? [] : ['download_extract_archive']),
          ])}
          <script type="application/json" id="download-page-meta">${pageMetaJson}</script>
        </div>
      </details>
    </div>

    <div id="sec-download-queue" class="card section">
      <details class="sec-details" data-section-id="sec-download-queue"${sectionOpenAttr(collapsed, 'sec-download-queue')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Downloads &amp; Queue</span>
        </summary>
        <div class="sec-body">
          <div class="dl-add-bar">
            <input id="dl-add-url" type="text" placeholder="https://example.com/archive.zip or magnet:?xt=..." aria-label="Download URL" data-no-autosave="true"${effectiveRo || !mdmRunning ? ' disabled' : ''} />
            <input id="dl-add-name" type="text" placeholder="Optional filename" aria-label="Optional filename" data-no-autosave="true"${effectiveRo || !mdmRunning ? ' disabled' : ''} />
            <label class="inline-toggle">
              <span class="switch switch-sm"><input id="dl-add-later" type="checkbox" data-no-autosave="true"${effectiveRo || !mdmRunning ? ' disabled' : ''} /><span class="slider"></span></span>
              <span>Queue Later</span>
            </label>
            <button type="button" class="btn primary" data-action="add-download"${effectiveRo || !mdmRunning ? ' disabled' : ''} data-tooltip="Validate URL and add download to MDM.">Download</button>
          </div>

          <div class="svc-subpanel-header mt-10">
            <div class="svc-subpanel-title-wrap">
              <div class="subpanel-title">Active &amp; Recent Transfers</div>
              <span class="pill" id="dl-queue-count">${downloads.length}</span>
            </div>
            <div class="controls mt-0">
              <button type="button" class="btn" data-action="control-download-queue" data-queue-act="start_queue"${effectiveRo || !mdmRunning ? ' disabled' : ''} data-tooltip="Start processing the main download queue.">Start Main Queue</button>
              <button type="button" class="btn danger" data-action="control-download-queue" data-queue-act="stop_queue"${!mdmRunning ? ' disabled' : ''} data-tooltip="Stop the main download queue immediately (always allowed even in Read-Only mode).">Stop Main Queue</button>
              <button type="button" class="btn" aria-label="Refresh download queue" data-action="refresh-download-queue"${!mdmRunning ? ' disabled' : ''} data-tooltip="Refresh download queue status.">${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
            </div>
          </div>

          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Downloads and Queue">
            <table>
              <thead>
                <tr>
                  <th class="col-xl">File</th>
                  <th class="nowrap">Status</th>
                  <th class="col-md">Progress</th>
                  <th class="nowrap">Speed</th>
                  <th class="col-md">Category / Queue</th>
                  <th class="text-right nowrap">Actions</th>
                </tr>
              </thead>
              <tbody id="dl-queue-tbody">
                ${renderDownloadRowsHtml(downloads, effectiveRo, mdmState)}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-download-sidecar" class="card section">
      <details class="sec-details" data-section-id="sec-download-sidecar"${sectionOpenAttr(collapsed, 'sec-download-sidecar')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Sidecar Runtime &amp; Logs</span>
        </summary>
        <div class="sec-body">
          <div class="svc-status-bar">
            <div class="svc-status-badges">
              <span class="pill ${mdmStatusPillClass}" id="dl-mdm-status-pill">MDM: ${escapeHtml(mdmStatusText)}</span>
              <span class="pill ${mdmInstalled ? 'ok' : ''}" id="dl-mdm-ver-pill">${escapeHtml(mdmVersionLabel)}</span>
              ${mdm?.ipcPort ? `<span class="meta mono">IPC 127.0.0.1:${mdm.ipcPort}</span>` : ''}
            </div>
            <div class="controls mt-0">
              <button type="button" class="btn primary" data-action="install-mdm" data-tooltip="Download, SHA-256 verify, and install Mister Download Manager (loopback only).">${mdmInstalled ? 'Install / Update MDM' : 'Install MDM'}</button>
              <button type="button" class="btn" data-action="mdm-self-check"${!mdmInstalled ? ' disabled' : ''} data-tooltip="Run misterdownloadmanager --self-check diagnostics.">Run Self-Check</button>
              <button type="button" class="btn" data-action="mdm-update-helpers"${!mdmInstalled ? ' disabled' : ''} data-tooltip="Update yt-dlp and ffmpeg media helpers (loopback only).">Update Helpers</button>
              <button type="button" class="btn" data-action="restart-mdm"${!mdmInstalled ? ' disabled' : ''} data-tooltip="Restart the headless MDM sidecar.">Restart MDM</button>
            </div>
          </div>

          ${mdm?.configWarning ? `<div class="svc-note svc-note-error"><strong>Download Folder Warning:</strong> ${escapeHtml(mdm.configWarning)}</div>` : ''}
          ${mdm?.lastError ? `<div class="svc-note svc-note-error"><strong>Sidecar Notice:</strong> ${escapeHtml(mdm.lastError)}</div>` : ''}

          <div class="row mt-10">
            <div class="field">
              <label for="set-dl-default-dir">Default Download Folder</label>
              <div class="row-inline">
                <input id="set-dl-default-dir" type="text" data-autosave-key="defaultDownloadDir" placeholder="Default: ~/Downloads" value="${escapeHtml(dlSettings.defaultDownloadDir)}" />
                <button type="button" class="btn" data-action="pick-download-folder" data-tooltip="Browse for a local download folder (loopback only).">Browse…</button>
              </div>
              <div class="field-desc">Validated with path safety rules; MCP callers cannot save outside allowed roots.</div>
            </div>
            <div class="field">
              <label for="set-dl-allowed-dirs">Extra Allowed Download Folders (comma-separated)</label>
              <input id="set-dl-allowed-dirs" type="text" data-no-autosave="true" placeholder="e.g. D:\\Media, D:\\Archives" value="${escapeHtml((dlSettings.allowedDownloadDirs ?? []).join(', '))}" />
              <div class="field-desc">Optional additional root directories permitted for MCP downloads.</div>
            </div>
          </div>

          <div class="row mt-10">
            <div class="field">
              <label for="set-dl-min-free-mib">Minimum Free Disk Space Floor (MiB)</label>
              <input id="set-dl-min-free-mib" type="number" min="0" data-no-autosave="true" value="${minFreeMiB}" />
              <div class="field-desc">Blocks new downloads when free disk space drops below this floor (default 1024 MiB; 0 disables).</div>
            </div>
            <div class="field">
              <label for="set-dl-bin-path">Custom MDM Binary Path Override (Optional)</label>
              <input id="set-dl-bin-path" type="text" data-autosave-key="binaryPath" placeholder="Leave blank to use ~/.local-mcp/bin/mdm/" value="${escapeHtml(dlSettings.binaryPath)}" />
              <div class="field-desc">Optional path to a manually installed <span class="mono">misterdownloadmanager</span> executable.</div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-autostart">
                    <span class="toggle-title">Auto-Start Sidecar</span>
                    <span class="switch"><input id="set-dl-autostart" type="checkbox" data-autosave-key="autoStartSidecar" ${dlSettings.autoStartSidecar ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Starts MDM in <span class="mono">--headless</span> loopback mode when Local Download starts.</div>
                </div>
              </div>
            </div>
          </div>

          <div id="dl-logs-panel" class="subpanel mt-10">
            <div class="svc-subpanel-header">
              <div class="svc-subpanel-title-wrap">
                <div class="subpanel-title">Sidecar Logs (Redacted)</div>
                <span class="pill" id="dl-logs-count">${Array.isArray(state.mdmLogs) ? state.mdmLogs.length : 0}</span>
              </div>
              <div class="controls mt-0">
                <select id="dl-logs-stream" class="w-auto" aria-label="Filter MDM log stream" data-no-autosave="true">
                  <option value="all">All streams</option>
                  <option value="stdout">stdout</option>
                  <option value="stderr">stderr</option>
                  <option value="system">system</option>
                </select>
                <button type="button" class="btn" aria-label="Refresh MDM logs" data-action="refresh-mdm-logs" data-tooltip="Reload recent redacted MDM sidecar logs.">${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
                <button type="button" class="btn btn-icon" aria-label="Copy MDM logs" data-action="copy-mdm-logs" data-tooltip="Copy visible redacted MDM log lines to clipboard.">${COPY_ICON_SVG}</button>
              </div>
            </div>
            <div class="field-desc">Recent MDM stdout, stderr, and lifecycle events with IPC tokens, cookies, and query signatures redacted.</div>
            <div id="dl-logs-box" class="svc-log-viewer mono" role="log" aria-live="off">${renderLogLinesHtml(state.mdmLogs ?? [], 'No MDM sidecar log entries captured yet.')}</div>
          </div>
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'download',
      sectionId: 'sec-download-agent',
      enabledLabel: 'Enable Download Task Agent Tool',
      enabledDesc: 'Exposes ApprovalQueue-gated download_run_task when an LLM provider is ready.',
      taskAgent: state.taskAgent,
      agentProbe: state.agent,
      collapsed,
    })}

    ${renderAuditSection({
      serviceId: 'download',
      sectionId: 'sec-download-audit',
      collapsedMap: collapsed,
      auditEntries: state.audit ?? [],
    })}
  `;

  const scriptHtml = renderServiceClientScript({
    serviceId: 'download',
    serviceLabel: 'Local Download',
    snippetServerName: 'local-download',
    settingsEndpoint: '/api/download/settings',
    disabledTools: state.disabledTools ?? [],
    auditEntries: state.audit ?? [],
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-download-telemetry',
      'sec-download-security',
      'sec-download-queue',
      'sec-download-sidecar',
      'sec-download-agent',
      'sec-download-audit',
    ],
    extraActionsJs: `
      if (action === 'install-mdm') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          if (typeof window.showToast === 'function') {
            window.showToast('Downloading and verifying Mister Download Manager...');
          }
          const r = await fetch('/api/download/install', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            if (data.reason === 'loopback_required' || data.manualCommand) {
              const cmd = String(data.manualCommand || 'npm run setup:mdm');
              const confirmed = await window.lmcpConfirm({
                title: 'Install Mister Download Manager',
                message: String(data.error || 'One-click MDM download is restricted to loopback (127.0.0.1).'),
                details: 'Run this command in your local terminal:\\n\\n' + cmd,
                confirmLabel: 'Copy Command',
                cancelLabel: 'Close',
              });
              if (confirmed && typeof window.lmcpCopyWithToast === 'function') {
                await window.lmcpCopyWithToast(cmd, {
                  successMessage: 'Copied "' + cmd + '" to clipboard',
                  errorMessage: 'Clipboard blocked; copy the command manually from the modal.',
                });
              }
            } else if (typeof window.showToast === 'function') {
              window.showToast('Install failed: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            const ver = data.install && data.install.version ? 'v' + String(data.install.version) : '';
            window.showToast('Mister Download Manager ' + ver + ' installed & verified', { type: 'success' });
          }
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Install error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'mdm-self-check') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/download/self-check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            const msg = (data.selfCheck && data.selfCheck.error) || data.error || ('HTTP ' + r.status);
            if (typeof window.showToast === 'function') {
              window.showToast('Self-check failed: ' + msg, { type: 'error' });
            }
            return;
          }
          const warn = data.selfCheck && data.selfCheck.warning ? ' (' + data.selfCheck.warning + ')' : '';
          if (typeof window.showToast === 'function') {
            window.showToast('MDM --self-check passed' + warn, { type: 'success' });
          }
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Self-check error: ' + (err && err.message ? err.message : String(err)), {
              type: 'error',
            });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'mdm-update-helpers') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          if (typeof window.showToast === 'function') {
            window.showToast('Updating yt-dlp / ffmpeg helpers...');
          }
          const r = await fetch('/api/download/update-helpers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Helper update failed: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast('MDM media helpers updated', { type: 'success' });
          }
          await window.__lmcpDownload?.loadMdmLogs();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Helper update error: ' + (err && err.message ? err.message : String(err)), {
              type: 'error',
            });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'restart-mdm') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/download/restart', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Restart failed: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast('MDM sidecar restarted', { type: 'success' });
          }
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Restart error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'pick-download-folder') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/download/pick-folder', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Folder selection error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (data.cancelled || !data.path) return;
          const inp = document.getElementById('set-dl-default-dir');
          if (inp instanceof HTMLInputElement) {
            inp.value = String(data.path);
            inp.dispatchEvent(new Event('change', { bubbles: true }));
          }
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Folder selection error: ' + (err && err.message ? err.message : String(err)), {
              type: 'error',
            });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'add-download') {
        const urlEl = document.getElementById('dl-add-url');
        const nameEl = document.getElementById('dl-add-name');
        const laterEl = document.getElementById('dl-add-later');
        const url = urlEl instanceof HTMLInputElement ? urlEl.value.trim() : '';
        const name = nameEl instanceof HTMLInputElement ? nameEl.value.trim() : '';
        const later = laterEl instanceof HTMLInputElement ? Boolean(laterEl.checked) : false;
        if (!url) {
          if (typeof window.showToast === 'function') {
            window.showToast('Enter a download URL first.', { type: 'error' });
          }
          return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/download/add', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              url,
              ...(name ? { name } : {}),
              later,
            }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Add failed: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (urlEl instanceof HTMLInputElement) urlEl.value = '';
          if (nameEl instanceof HTMLInputElement) nameEl.value = '';
          if (typeof window.showToast === 'function') {
            window.showToast(later ? 'Download queued' : 'Download started', { type: 'success' });
          }
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Add failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'pause-all-downloads') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/download/queue', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'stop_queue' }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Stop queue failed: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast('Stopped download queue', { type: 'success' });
          }
          await window.__lmcpDownload?.loadDownloadStatus();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Stop queue failed: ' + (err && err.message ? err.message : String(err)), {
              type: 'error',
            });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'control-download-queue') {
        const qAct = btn.getAttribute('data-queue-act') || '';
        if (!qAct) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/download/queue', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: qAct }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Queue error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast(qAct === 'start_queue' ? 'Started main queue' : 'Stopped main queue', {
              type: 'success',
            });
          }
          await window.__lmcpDownload?.loadDownloadStatus();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Queue error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'download-item-action') {
        const dlAct = btn.getAttribute('data-dl-act') || '';
        const dlId = Number(btn.getAttribute('data-dl-id'));
        const dlName = btn.getAttribute('data-dl-name') || ('#' + dlId);
        if (!dlAct || !Number.isInteger(dlId)) return;
        if (dlAct === 'delete') {
          const confirmed = await window.lmcpConfirm({
            title: 'Delete Downloaded File',
            message: 'Remove "' + dlName + '" from MDM AND delete the file from disk?',
            details: 'This permanently deletes the downloaded file on disk.',
            confirmLabel: 'Delete File',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const r = await fetch('/api/download/action', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: dlAct, ids: [dlId] }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Action failed: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          await window.__lmcpDownload?.loadDownloadStatus();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Action failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'refresh-download-queue') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.__lmcpDownload?.loadDownloadStatus();
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'refresh-mdm-logs') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.__lmcpDownload?.loadMdmLogs();
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'copy-mdm-logs') {
        const lines = (window.__lmcpDownload?.getFilteredLogs() || []).map(
          (e) => (e.timestamp || '') + ' [' + String(e.stream || 'stdout').toUpperCase() + '] ' + (e.text || '')
        );
        if (lines.length === 0) {
          if (typeof window.showToast === 'function') window.showToast('No MDM logs to copy');
          return;
        }
        if (typeof window.lmcpCopyWithToast === 'function') {
          await window.lmcpCopyWithToast(lines.join('\\n'), {
            successMessage: 'Copied ' + lines.length + ' redacted log line(s)',
            errorMessage: 'Clipboard blocked; select and copy logs directly.',
          });
        }
        return;
      }
    `,
  });

  return renderDashboardShell({
    title: 'Local Download',
    activeId: 'download',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'download'),
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml:
      scriptHtml +
      renderTaskAgentClientScript({
        serviceId: 'download',
        sectionId: 'sec-download-agent',
        taskAgent: state.taskAgent,
        agentProbe: state.agent,
      }) +
      renderDownloadWidgetsScript({
        initialLogs: state.mdmLogs ?? [],
        effectiveRo,
        mdmState,
      }),
  });
}
