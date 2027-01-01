// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local Download` (`/download`).
 *
 * Follows `AGENTS.md` Section 7 and `Local Terminal` UI/naming conventions:
 * - Zero inline `<style>` tags (all styles live in `src/shared/css/common.scss`).
 * - Primary widgets placed before Security Settings across views (per Option 2).
 * - Uses shared `renderServiceClientScript({ ..., extraActionsJs })` and `renderLogLinesHtml()`.
 * - Double-escaped regexes inside template-literal `<script>` blocks.
 * - Client-hydrated download table & log viewer re-hydrate cleanly on `lmcp:view-refreshed`.
 */
import { ICONS, renderIconButton } from '../shared/dashboard-icons.js';
import {
  buildServiceNavItems,
  COPY_ICON_SVG,
  escapeHtml,
  REFRESH_ICON_SVG,
  renderDashboardShell,
} from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderLogLinesHtml,
  renderLogViewerClientScript,
  renderOpenApiToggleHtml,
  renderToolsetProfileControlHtml,
  renderReopenSetupButton,
  renderSecurityPostureCardHtml,
  renderServiceClientScript,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
  renderTelemetrySparklineHtml,
} from '../shared/service-dashboard-helpers.js';
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  mergeDownloadSettings,
  resolvePageSetupDismissed,
} from '../shared/settings-store.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';

/**
 * Formats a byte count into a compact human-readable string (`B`, `KB`, `MB`, `GB`).
 * Used for SSR only; client rendering reuses `window.lmcpFmtBytes`.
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
        ? 'No downloads yet.'
        : mdmState === 'not_installed'
          ? 'Downloader Plugin is not installed.'
          : 'Downloader Plugin is not running.';
    return renderEmptyTableRowHtml(6, emptyMsg);
  }
  return list
    .map((d) => {
      const rawId = Number(d.id);
      const hasValidId = Number.isInteger(rawId) && rawId >= 0;
      const id = hasValidId ? rawId : 0;
      const name = String(d.name || d.url || `Download #${id}`);
      const status = String(d.status || 'Unknown');
      const statusLower = status.toLowerCase();
      const pillClass =
        statusLower === 'complete'
          ? 'ok'
          : statusLower === 'downloading'
            ? 'info'
            : statusLower === 'error'
              ? 'err'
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
      const disAttr = effectiveRo || !hasValidId ? ' disabled' : '';

      return `<tr>
        <td>
          <div class="mono">${escapeHtml(name)}</div>
          ${d.error ? `<div class="field-desc text-amber">${escapeHtml(String(d.error))}</div>` : ''}
        </td>
        <td class="nowrap"><span class="pill ${pillClass}" data-tooltip="Current download state: ${escapeHtml(status)}.">${escapeHtml(status)}</span></td>
        <td class="nowrap">
          <div class="dl-progress-wrap">
            <div class="dl-progress-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="${escapeHtml(name)} download progress: ${pct}%"><div class="dl-progress-fill" style="--progress:${pct}%"></div></div>
            <span class="mono">${pct}% (${escapeHtml(formatBytes(downloaded))}${size > 0 ? ` / ${escapeHtml(formatBytes(size))}` : ''})</span>
          </div>
        </td>
        <td class="mono nowrap">${speed > 0 ? `${escapeHtml(formatBytes(speed))}/s` : '—'}</td>
        <td class="mono nowrap">${escapeHtml(cat)} / ${escapeHtml(queue)}</td>
        <td class="text-right nowrap">
          <div class="row-actions">
            ${
              isDownloading && hasValidId
                ? renderIconButton({
                    icon: 'pause',
                    label: 'Pause',
                    tooltip: 'Pause this download (allowed even in Read-Only mode).',
                    iconOnly: true,
                    attrs: `data-action="download-item-action" data-dl-act="pause" data-dl-id="${id}"`,
                  })
                : ''
            }
            ${
              !isDownloading && !isComplete
                ? renderIconButton({
                    icon: 'play',
                    label: 'Resume',
                    tooltip: 'Start or resume this download.',
                    iconOnly: true,
                    attrs: `data-action="download-item-action" data-dl-act="start" data-dl-id="${id}"${disAttr}`,
                  })
                : ''
            }
            ${renderIconButton({
              icon: 'square',
              label: 'Remove',
              tooltip: 'Remove from the download list (keeps file on disk).',
              iconOnly: true,
              attrs: `data-action="download-item-action" data-dl-act="remove" data-dl-id="${id}"${disAttr}`,
            })}
            ${renderIconButton({
              icon: 'trash',
              label: 'Delete',
              tooltip: 'Remove entry AND delete downloaded file from disk.',
              className: 'btn-danger-hover',
              iconOnly: true,
              attrs: `data-action="download-item-action" data-dl-act="delete" data-dl-id="${id}" data-dl-name="${escapeHtml(name)}"${disAttr}`,
            })}
          </div>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * Shared client-side download table & log viewer script (re-hydrates across `lmcp:view-refreshed`).
 *
 * @param {{ effectiveRo: boolean, mdmState: string }} opts
 * @returns {string}
 */
function renderDownloadWidgetsScript(opts) {
  const metaJson = JSON.stringify({
    effectiveRo: Boolean(opts.effectiveRo),
    mdmState: String(opts.mdmState || 'not_installed'),
  }).replace(/</g, '\\u003c');
  const dlIconsJson = JSON.stringify({
    pause: ICONS.pause,
    play: ICONS.play,
    square: ICONS.square,
    trash: ICONS.trash,
  }).replace(/</g, '\\u003c');

  return `<script>
    (function () {
      let dlMeta = ${metaJson};
      const DL_ICONS = ${dlIconsJson};
      let hasActiveTransfers = false;
      let lastDownloadsSig = '';
      let loadingStatus = false;
      let statusPollTimer = null;

      function esc(v) {
        return typeof window.escapeHtml === 'function'
          ? window.escapeHtml(v)
          : String(v ?? '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#39;');
      }

      function renderIconButton(btnOpts) {
        const ico = DL_ICONS[btnOpts.icon] || '';
        const tip = btnOpts.tooltip || btnOpts.label;
        const cls = ['btn', btnOpts.iconOnly ? 'btn-icon' : '', btnOpts.className || ''].filter(Boolean).join(' ');
        const extraAttrs = btnOpts.attrs ? ' ' + String(btnOpts.attrs).trim() : '';
        return (
          '<button type="button" class="' +
          cls +
          '" aria-label="' +
          esc(btnOpts.label) +
          '" data-tooltip="' +
          esc(tip) +
          '"' +
          extraAttrs +
          '>' +
          ico +
          '</button>'
        );
      }

      function fmtBytes(bytes) {
        if (typeof window.lmcpFmtBytes === 'function') {
          return window.lmcpFmtBytes(bytes);
        }
        return String(bytes || 0) + ' B';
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
        const sig = JSON.stringify([
          activeState,
          ro,
          list.map((d) => [
            d && d.id,
            d && d.name,
            d && d.url,
            d && d.status,
            d && d.size,
            d && d.downloaded,
            d && d.speed,
            d && d.category,
            d && d.queue,
            d && d.error,
          ]),
        ]);
        if (sig === lastDownloadsSig && tbody.children.length > 0) return;
        lastDownloadsSig = sig;
        if (list.length === 0) {
          const emptyMsg =
            activeState === 'running'
              ? 'No downloads yet.'
              : activeState === 'not_installed'
                ? 'Downloader Plugin is not installed.'
                : 'Downloader Plugin is not running.';
          tbody.innerHTML =
            window.lmcpEmptyTableRow(6, emptyMsg);
          return;
        }
        tbody.innerHTML = list
          .map((d) => {
            const rawId = Number(d.id);
            const hasValidId = Number.isInteger(rawId) && rawId >= 0;
            const id = hasValidId ? rawId : 0;
            const name = String(d.name || d.url || 'Download #' + id);
            const status = String(d.status || 'Unknown');
            const stLower = status.toLowerCase();
            const pillClass =
              stLower === 'complete'
                ? 'ok'
                : stLower === 'downloading'
                  ? 'info'
                  : stLower === 'error'
                    ? 'err'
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
            const disAttr = ro || !hasValidId ? ' disabled' : '';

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
              '<td class="nowrap"><div class="dl-progress-wrap"><div class="dl-progress-bar" role="progressbar" aria-valuenow="' +
              pct +
              '" aria-valuemin="0" aria-valuemax="100" aria-label="' +
              esc(name) +
              ' download progress: ' +
              pct +
              '%"><div class="dl-progress-fill" style="--progress:' +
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
              '<td class="text-right nowrap"><div class="row-actions">' +
              (isDownloading && hasValidId
                ? renderIconButton({
                    icon: 'pause',
                    label: 'Pause',
                    tooltip: 'Pause this download (allowed even in Read-Only mode).',
                    iconOnly: true,
                    attrs: 'data-action="download-item-action" data-dl-act="pause" data-dl-id="' + id + '"',
                  })
                : '') +
              (!isDownloading && !isComplete
                ? renderIconButton({
                    icon: 'play',
                    label: 'Resume',
                    tooltip: 'Start or resume this download.',
                    iconOnly: true,
                    attrs: 'data-action="download-item-action" data-dl-act="start" data-dl-id="' + id + '"' + disAttr,
                  })
                : '') +
              renderIconButton({
                icon: 'square',
                label: 'Remove',
                tooltip: 'Remove from the download list (keeps file on disk).',
                iconOnly: true,
                attrs: 'data-action="download-item-action" data-dl-act="remove" data-dl-id="' + id + '"' + disAttr,
              }) +
              renderIconButton({
                icon: 'trash',
                label: 'Delete',
                tooltip: 'Remove entry AND delete downloaded file from disk.',
                className: 'btn-danger-hover',
                iconOnly: true,
                attrs:
                  'data-action="download-item-action" data-dl-act="delete" data-dl-id="' +
                  id +
                  '" data-dl-name="' +
                  esc(name) +
                  '"' +
                  disAttr,
              }) +
              '</div></td>' +
              '</tr>'
            );
          })
          .join('');
      }

      async function loadDownloadStatus(quiet = false) {
        if (loadingStatus) return;
        loadingStatus = true;
        syncMetaFromDom();
        try {
          const opts = { cache: 'no-store' };
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            opts.signal = AbortSignal.timeout(10000);
          }
          const r = await fetch('/api/download/status', opts);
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
        } finally {
          loadingStatus = false;
        }
      }

      window.__lmcpDownload = {
        loadDownloadStatus,
      };

      const PROTECTIVE_OFF_DANGER = new Set(['set-dl-ssrf', 'set-dl-approval-add']);
      const OPT_IN_ON_DANGER = new Set([
        'set-dl-ftp',
        'set-dl-torrents',
        'set-dl-media-dl',
        'set-dl-archive',
        'set-dl-headers',
      ]);

      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        if (el instanceof HTMLInputElement && el.id === 'set-dl-allowed-dirs') {
          const prevVal = el.dataset.prevValue !== undefined ? el.dataset.prevValue : el.defaultValue;
          const dirs = el.value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const prevDisabled = Boolean(el.disabled);
          el.disabled = true;
          try {
            await window.lmcpPostJson('/api/download/settings', { allowedDownloadDirs: dirs });
            el.dataset.prevValue = el.value;
            el.defaultValue = el.value;
            if (typeof window.showToast === 'function') {
              window.showToast('Updated allowed download folders', { type: 'success' });
            }
            window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
          } catch (err) {
            el.value = prevVal;
            if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
            }
          } finally {
            el.disabled = prevDisabled;
          }
          return;
        }
        if (el instanceof HTMLInputElement && el.id === 'set-dl-min-free-mib') {
          const prevVal = el.dataset.prevValue !== undefined ? el.dataset.prevValue : el.defaultValue;
          const raw = el.value.trim();
          const mib = raw === '' ? NaN : Math.max(0, Math.round(Number(raw)));
          if (!Number.isFinite(mib)) {
            el.value = prevVal;
            return;
          }
          const prevDisabled = Boolean(el.disabled);
          el.disabled = true;
          try {
            await window.lmcpPostJson('/api/download/settings', { minFreeDiskBytes: mib * 1024 * 1024 });
            el.dataset.prevValue = String(mib);
            el.defaultValue = String(mib);
            if (typeof window.showToast === 'function') {
              window.showToast('Updated minimum free disk floor', { type: 'success' });
            }
            window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
          } catch (err) {
            el.value = prevVal;
            if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
            }
          } finally {
            el.disabled = prevDisabled;
          }
          return;
        }
        if (el instanceof HTMLInputElement && (PROTECTIVE_OFF_DANGER.has(el.id) || OPT_IN_ON_DANGER.has(el.id))) {
          syncDownloadDangerVisual(el);
        }
      });

      function syncDownloadDangerVisual(el) {
        if (!(el instanceof HTMLInputElement)) return;
        const field = el.closest('.toggle-field');
        if (PROTECTIVE_OFF_DANGER.has(el.id)) {
          if (field) field.classList.toggle('danger-state', !el.checked);
          if (el.id === 'set-dl-ssrf') {
            const titleEl = field ? field.querySelector('.toggle-title') : null;
            if (titleEl) {
              titleEl.textContent = el.checked
                ? 'Block Internal Network URLs'
                : 'Block Internal Network URLs (OFF — Risk)';
            }
          }
          if (el.id === 'set-dl-approval-add') {
            const titleEl = field ? field.querySelector('.toggle-title') : null;
            if (titleEl) {
              titleEl.textContent = el.checked
                ? 'Require Download Approval'
                : 'Require Download Approval (OFF — Auto-Add)';
            }
          }
        } else if (OPT_IN_ON_DANGER.has(el.id)) {
          if (field) field.classList.toggle('danger-state', el.checked);
        }
      }

      window.addEventListener('lmcp:view-refreshed', () => {
        for (const id of [...PROTECTIVE_OFF_DANGER, ...OPT_IN_ON_DANGER]) {
          const el = document.getElementById(id);
          if (el instanceof HTMLInputElement) syncDownloadDangerVisual(el);
        }
      });

      window.addEventListener('lmcp:view-refreshed', () => {
        lastDownloadsSig = '';
        syncMetaFromDom();
        void loadDownloadStatus(true);
      });

      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && hasActiveTransfers) {
          void loadDownloadStatus(true);
        }
      });

      function startStatusPolling() {
        if (statusPollTimer) clearInterval(statusPollTimer);
        statusPollTimer = setInterval(() => {
          if (hasActiveTransfers && !document.hidden) {
            void loadDownloadStatus(true);
          }
        }, 2500);
      }

      window.addEventListener('pagehide', () => {
        if (statusPollTimer) {
          clearInterval(statusPollTimer);
          statusPollTimer = null;
        }
      });

      document.addEventListener('submit', (ev) => {
        const form = ev.target;
        if (form instanceof HTMLFormElement && form.id === 'dl-add-form') {
          ev.preventDefault();
          const btn = form.querySelector('[data-action="add-download"]');
          if (btn instanceof HTMLButtonElement && !btn.disabled) btn.click();
        }
      });

      startStatusPolling();
      void loadDownloadStatus(true);
    })();
  </script>`;
}

/**
 * Renders the `Local Download` dashboard view (`/download`).
 *
 * @param {{ services: import('../shared/service-plugin.js').ServiceHealthStatus[], readOnly: boolean,
 *   advancedMode?: boolean, globalReadOnly?: boolean, isSameMachine?: boolean, isLoopback?: boolean, enableOpenApi?: boolean, disabledTools?: string[], availableTools?: Array<string | { name: string }>, registeredTools?: Array<{ name: string, category?: string, readOnlyAllowed?: boolean }>, extraTools?: Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }>, audit?: Array<Record<string, unknown>>, settings?: { dashboardSetupDismissed?: boolean,
 *     dashboardAdvancedMode?: boolean, dashboardSetupDismissedPages?: Record<string, boolean>, dashboardSetupSteps?: Record<string, 'done' | 'pending' | 'skipped'>, dashboardCollapsedSections?: Record<string, boolean> }, telemetry?: { totalRequests?: number, downloadsAdded?: number, downloadsPaused?: number, downloadsRemoved?: number, inspectionsRun?: number, archivesExtracted?: number, sampleCount?: number, p50Ms?: number, p95Ms?: number, topTools?: Array<{ tool: string, count: number }> }, urls?: { sharedPublicMcp?: string | null, sharedLocalMcp?: string, openApiUrl?: string | null }, proxy?: { paused?: boolean }, downloadSettings?: Partial<import('../shared/settings-store.js').DownloadServiceSettings> | null, mdm?: import('./mdm-manager.js').MdmSnapshot | null, downloads?: Array<Record<string, unknown>>, speed?: number, queues?: string[], categories?: string[], freeDiskBytes?: number, mdmLogs?: Array<{ timestamp: string, stream: string, text: string }>, taskAgent?: import('../shared/settings-store.js').TaskAgentSettings, agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null }} state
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
        ? 'err'
        : mdmState === 'starting' || mdmState === 'restarting' || mdmState === 'installing'
          ? 'warn'
          : '';
  const mdmRunning = mdmState === 'running';
  const mdmTransitional = mdmState === 'starting' || mdmState === 'restarting' || mdmState === 'installing';
  const mdmHasIssue = Boolean(
    mdmInstalled &&
    !mdmTransitional &&
    (mdmState === 'crashed' || (dlSettings.enabled && mdmState !== 'running') || mdm?.lastError)
  );
  const dlHasIssue = Boolean(
    dlEnabled &&
    ((dlSvc && dlSvc.state !== 'running') || dlSvc?.lastError || (mdm && mdm.downloadDirValid === false) || mdmHasIssue)
  );
  const mdmVersionLabel = mdm?.version ? `v${mdm.version}` : mdmInstalled ? 'Installed' : 'Not Installed';
  const downloads = Array.isArray(state.downloads) ? state.downloads : [];
  const activeCount = downloads.filter((d) => String(d.status || '').toLowerCase() === 'downloading').length;
  const speedBytes = typeof state.speed === 'number' ? state.speed : 0;
  const freeBytes = typeof state.freeDiskBytes === 'number' ? state.freeDiskBytes : 0;
  const minFreeMiB = Math.max(0, Math.round((dlSettings.minFreeDiskBytes ?? 0) / (1024 * 1024)));

  const downloadBlockedReasons = /** @type {Record<string, string>} */ ({});
  if (!dlSettings.allowTorrents) {
    downloadBlockedReasons.download_inspect_torrent = 'Blocked because Allow Torrent & Magnet Links is OFF.';
  }
  if (!dlSettings.allowMediaInspect) {
    downloadBlockedReasons.download_inspect_video = 'Blocked because Allow Video & Audio Inspection is OFF.';
  }
  if (!dlSettings.allowMediaDownload) {
    downloadBlockedReasons.download_video = 'Blocked because Allow Video & Audio Downloads is OFF.';
  }
  if (!dlSettings.allowArchiveExtract) {
    downloadBlockedReasons.download_extract_archive = 'Blocked because Allow Safe Archive Extraction is OFF.';
  }

  const pageMetaJson = JSON.stringify({
    effectiveRo,
    mdmState,
  }).replace(/</g, '\\u003c');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'download',
      subtitle:
        'Install the Downloader Plugin, choose allowed download folders and safety rules, and connect your AI services via <span class="mono">/mcp</span>.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'download-install',
          title: '1. Install & Check Downloader Plugin',
          descriptionHtml: 'Install the verified <strong>Downloader Plugin</strong> and run a quick health check.',
          href: '#sec-download-sidecar',
          linkLabel: 'Downloader Plugin',
          linkTooltip: 'Jump to Downloader Plugin.',
          extraActionsHtml: `<button type="button" class="btn" data-action="install-mdm" data-tooltip="Download, verify, and install the Downloader Plugin (this computer only).">${mdmInstalled ? 'Update Plugin' : 'Install Plugin'}</button>`,
          autoDone: mdmInstalled,
        },
        {
          id: 'download-connect',
          title: '2. Connect AI Services',
          descriptionHtml:
            'Copy the shared <span class="mono">/mcp</span> link from <strong>Connection</strong> on Shared into your AI services.',
          href: '/#sec-shared-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Open Connection links and setup snippets on Shared.',
          autoDone: (tel.totalRequests ?? 0) > 0,
        },
        {
          id: 'download-folder',
          title: '3. Set Allowed Folders & Safety',
          descriptionHtml:
            'Check your <strong>Default Download Folder</strong>, <strong>Block Internal Network URLs</strong>, and optional <strong>Torrents / FTP / Media</strong> toggles.',
          links: [
            {
              href: '#sec-download-sidecar',
              label: 'Download Folder',
              tooltip: 'Jump to Downloader Plugin folder settings.',
            },
            {
              href: '#sec-download-security',
              label: 'Security Settings',
              tooltip: 'Jump to Security Settings.',
            },
          ],
          autoDone: mdm?.downloadDirValid !== false,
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
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveRo,
              serviceReadOnly: Boolean(state.readOnly),
              globalReadOnly: Boolean(state.globalReadOnly),
              statusLabel: effectiveRo ? 'READ-ONLY' : 'STANDARD',
              statusClass: effectiveRo ? 'status-warn' : 'status-info',
              detailText: `Block Internal URLs: ${dlSettings.blockInternalUrls ? 'ON' : 'OFF'} • Torrents: ${dlSettings.allowTorrents ? 'ON' : 'OFF'} • FTP: ${dlSettings.allowFtp ? 'ON' : 'OFF'} • Tools: ${availableCount}`,
              toggleTooltip: 'Toggle Read-Only mode for Local Download (you can still pause downloads).',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'download',
              serviceLabel: 'Local Download',
              statusLabel: dlStatusText,
              enabled: dlEnabled,
              running: dlStatusText === 'RUNNING',
              hasIssue: dlHasIssue,
              reloadTooltip: 'Reload Local Download handler without restarting the daemon.',
              restartTooltip: 'Fully stop and restart the Local Download service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local Download and Downloader Plugin.',
            })}
            <div class="card overview-card${mdmStatusPillClass ? ` status-${mdmStatusPillClass}` : ''}">
              <h2>Downloader Plugin</h2>
              <div class="metric">${escapeHtml(mdmStatusText)}</div>
              <div class="meta">${
                mdmState === 'not_installed'
                  ? 'Downloader Plugin not installed'
                  : !mdmRunning
                    ? `Downloader Plugin not running • ${escapeHtml(mdmVersionLabel)}`
                    : `${escapeHtml(mdmVersionLabel)} • Active: ${activeCount} • Speed: ${escapeHtml(formatBytes(speedBytes))}/s${freeBytes > 0 ? ` • Free: ${escapeHtml(formatBytes(freeBytes))}` : ''}`
              }</div>
              <div class="controls">
                ${
                  !mdmInstalled
                    ? `<button type="button" class="btn" data-action="install-mdm" aria-label="Install Plugin" data-tooltip="Download, verify, and install the Downloader Plugin (this computer only).">${ICONS.download}<span class="btn-label-hide-sm">Install Plugin</span></button>`
                    : `<button type="button" class="btn danger" data-action="pause-all-downloads" aria-label="Pause All"${!mdmRunning ? ' disabled' : ''} data-tooltip="Stop the active download queue immediately (allowed even in Read-Only mode).">${ICONS.pause}<span class="btn-label-hide-sm">Pause All</span></button>
                       <button type="button" class="btn" data-action="restart-mdm" aria-label="Restart Downloader Plugin" data-tooltip="Restart the Downloader Plugin background process.">${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart</span></button>`
                }
                <button type="button" class="btn${mdmHasIssue ? ' warn' : ''}" data-action="self-repair-service" data-service="download" aria-label="Repair Downloader Plugin" data-tooltip="Diagnose and repair Downloader Plugin and download directory.">${ICONS.wrench}<span class="btn-label-hide-sm">Repair</span></button>
              </div>
            </div>
            ${renderExtraToolsCardHtml(state.extraTools)}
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
    ${renderTelemetrySparklineHtml({ id: 'download-throughput', title: 'Download Throughput', unit: ' KB/s', values: Array.isArray(/** @type {any} */ (state.telemetry)?.recentThroughputKbps) ? /** @type {any} */ (state.telemetry).recentThroughputKbps : typeof state.speed === 'number' && state.speed > 0 ? [Math.round(state.speed / 1024)] : [] })}

    <div id="sec-download-queue" class="card section">
      <details class="sec-details" data-section-id="sec-download-queue"${sectionOpenAttr(collapsed, 'sec-download-queue')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Downloads &amp; Queue</span>
        </summary>
        <div class="sec-body">
          <form class="dl-add-bar" id="dl-add-form" novalidate>
            <input id="dl-add-url" type="text" placeholder="https://example.com/archive.zip or magnet:?xt=..." aria-label="Download URL" data-no-autosave="true"${effectiveRo || !mdmRunning ? ' disabled' : ''} />
            <input id="dl-add-name" type="text" placeholder="Optional filename" aria-label="Optional filename" data-no-autosave="true"${effectiveRo || !mdmRunning ? ' disabled' : ''} />
            <label class="inline-toggle" for="dl-add-later">
              <span class="switch switch-sm"><input id="dl-add-later" type="checkbox" role="switch" data-no-autosave="true"${effectiveRo || !mdmRunning ? ' disabled' : ''} /><span class="slider"></span></span>
              <span>Queue Later</span>
            </label>
            <button type="button" class="btn primary" data-action="add-download"${effectiveRo || !mdmRunning ? ' disabled' : ''} data-tooltip="Check link and add to the Downloader Plugin.">Add</button>
          </form>

          <div class="svc-subpanel-header mt-10">
            <div class="svc-subpanel-title-wrap">
              <div class="subpanel-title">Active &amp; Recent Transfers</div>
              <span class="pill" id="dl-queue-count">${downloads.length}</span>
            </div>
            <div class="controls mt-0">
              <button type="button" class="btn" data-action="control-download-queue" data-queue-act="start_queue"${effectiveRo || !mdmRunning ? ' disabled' : ''} data-tooltip="Start processing the main download queue.">Start Queue</button>
              <button type="button" class="btn danger" data-action="control-download-queue" data-queue-act="stop_queue"${!mdmRunning ? ' disabled' : ''} data-tooltip="Stop the main download queue immediately (always allowed even in Read-Only mode).">Stop Queue</button>
              <button type="button" class="btn" aria-label="Refresh download queue" data-action="refresh-download-queue"${!mdmRunning ? ' disabled' : ''} data-tooltip="Refresh download queue status.">${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
            </div>
          </div>

          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Downloads and Queue">
            <table aria-label="Download jobs queue">
              <thead>
                <tr>
                  <th scope="col" class="col-xl">File</th>
                  <th scope="col" class="nowrap">Status</th>
                  <th scope="col" class="col-md">Progress</th>
                  <th scope="col" class="nowrap">Speed</th>
                  <th scope="col" class="col-md">Category / Queue</th>
                  <th scope="col" class="text-right nowrap">Actions</th>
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
                    <span class="switch"><input id="set-dl-readonly" type="checkbox" role="switch" data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">${state.globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks adding, resuming, deleting, or changing downloads (pause kill switches stay enabled).</div>
                </div>
                <div class="toggle-field${dlSettings.blockInternalUrls ? '' : ' danger-state'}">
                  <label class="toggle-row" for="set-dl-ssrf">
                    <span class="toggle-title">Block Internal Network URLs${dlSettings.blockInternalUrls ? '' : ' (OFF — Risk)'}</span>
                    <span class="switch"><input id="set-dl-ssrf" type="checkbox" role="switch" data-autosave-key="blockInternalUrls" ${dlSettings.blockInternalUrls ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Blocks downloads from localhost, private networks, and local IP addresses.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-redact">
                    <span class="toggle-title">Hide URL Secrets in Audit Logs</span>
                    <span class="switch"><input id="set-dl-redact" type="checkbox" role="switch" data-autosave-key="redactUrlsInAudit" ${dlSettings.redactUrlsInAudit ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Removes download tokens and login details from URLs in audit logs and approval prompts.</div>
                </div>
              </div>
            </div>

            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field${dlSettings.allowFtp ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-dl-ftp">
                    <span class="toggle-title">Allow FTP / FTPS</span>
                    <span class="switch"><input id="set-dl-ftp" type="checkbox" role="switch" data-autosave-key="allowFtp" ${dlSettings.allowFtp ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows public <span class="mono">ftp://</span> and <span class="mono">ftps://</span> download links.</div>
                </div>
                <div class="toggle-field${dlSettings.allowTorrents ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-dl-torrents">
                    <span class="toggle-title">Allow Torrent &amp; Magnet Links</span>
                    <span class="switch"><input id="set-dl-torrents" type="checkbox" role="switch" data-autosave-key="allowTorrents" ${dlSettings.allowTorrents ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows inspecting torrent files and adding <span class="mono">magnet:</span> links (requires approval).</div>
                </div>
                <div class="toggle-field${dlSettings.requireApprovalForAdd ? '' : ' danger-state'}">
                  <label class="toggle-row" for="set-dl-approval-add">
                    <span class="toggle-title">Require Download Approval${dlSettings.requireApprovalForAdd ? '' : ' (OFF — Auto-Add)'}</span>
                    <span class="switch"><input id="set-dl-approval-add" type="checkbox" role="switch" data-autosave-key="requireApprovalForAdd" ${dlSettings.requireApprovalForAdd ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Asks for your approval in the dashboard before starting any new download from AI services.</div>
                </div>
              </div>
            </div>

            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-media-inspect">
                    <span class="toggle-title">Allow Video &amp; Audio Inspection</span>
                    <span class="switch"><input id="set-dl-media-inspect" type="checkbox" role="switch" data-autosave-key="allowMediaInspect" ${dlSettings.allowMediaInspect ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Lets AI services check video and playlist details before downloading.</div>
                </div>
                <div class="toggle-field${dlSettings.allowMediaDownload ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-dl-media-dl">
                    <span class="toggle-title">Allow Video &amp; Audio Downloads</span>
                    <span class="switch"><input id="set-dl-media-dl" type="checkbox" role="switch" data-autosave-key="allowMediaDownload" ${dlSettings.allowMediaDownload ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Lets AI services download video, audio, and subtitles.</div>
                </div>
                <div class="toggle-field${dlSettings.allowArchiveExtract ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-dl-archive">
                    <span class="toggle-title">Allow Safe Archive Extraction</span>
                    <span class="switch"><input id="set-dl-archive" type="checkbox" role="switch" data-autosave-key="allowArchiveExtract" ${dlSettings.allowArchiveExtract ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Lets AI services unpack zip and archive files with safety checks (requires approval).</div>
                </div>
                <div class="toggle-field${dlSettings.allowCustomHeaders ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-dl-headers">
                    <span class="toggle-title">Allow Custom Request Headers</span>
                    <span class="switch"><input id="set-dl-headers" type="checkbox" role="switch" data-autosave-key="allowCustomHeaders" ${dlSettings.allowCustomHeaders ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows custom <span class="mono">referer</span> and <span class="mono">user_agent</span> headers on new downloads.</div>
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
          ${renderToolsetProfileControlHtml({ serviceId: 'download', currentProfile: /** @type {any} */ (state).toolsetProfile || /** @type {any} */ (state.settings)?.services?.download?.toolsetProfile, disabled: effectiveRo })}
          ${renderToolTogglesHtml(
            allRegistered,
            state.disabledTools ?? [],
            effectiveRo,
            Object.keys(downloadBlockedReasons),
            [
              { key: 'read', label: 'Read' },
              { key: 'write', label: 'Write' },
            ],
            {
              globalReadOnly: Boolean(state.globalReadOnly),
              blockedReasons: downloadBlockedReasons,
              descriptions: TOOL_LAYMAN_DESCRIPTIONS,
            }
          )}
          <script type="application/json" id="download-page-meta">${pageMetaJson}</script>
        </div>
      </details>
    </div>

    <div id="sec-download-sidecar" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-download-sidecar"${sectionOpenAttr(collapsed, 'sec-download-sidecar')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Downloader Plugin</span>
        </summary>
        <div class="sec-body">
          <div class="svc-status-bar">
            <div class="svc-status-badges">
              <span class="pill ${mdmStatusPillClass}" id="dl-mdm-status-pill" data-tooltip="Local Downloader Plugin background daemon status.">Plugin: ${escapeHtml(mdmStatusText)}</span>
              <span class="pill ${mdmInstalled ? 'ok' : ''}" id="dl-mdm-ver-pill" data-tooltip="Installed version of the Downloader Plugin.">${escapeHtml(mdmVersionLabel)}</span>
              ${mdm?.ipcPort ? `<span class="meta mono">Local port ${mdm.ipcPort}</span>` : ''}
            </div>
            <div class="controls mt-0">
              <button type="button" class="btn btn-sm" data-action="install-mdm" data-tooltip="Download, verify, and install the Downloader Plugin (this computer only).">${mdmInstalled ? 'Update' : 'Install'}</button>
              <button type="button" class="btn" data-action="mdm-self-check"${!mdmInstalled ? ' disabled' : ''} data-tooltip="Run a quick health check on the Downloader Plugin.">Health Check</button>
              <button type="button" class="btn" data-action="mdm-update-helpers"${!mdmInstalled ? ' disabled' : ''} data-tooltip="Update video and audio download tools (this computer only).">Update Tools</button>
              <button type="button" class="btn" data-action="restart-mdm"${!mdmInstalled ? ' disabled' : ''} data-tooltip="Restart the Downloader Plugin.">Restart</button>
            </div>
          </div>

          ${mdm?.configWarning ? `<div class="svc-note svc-note-error" role="alert"><strong>Download Folder Warning:</strong> ${escapeHtml(mdm.configWarning)}</div>` : ''}
          ${mdm?.lastError ? `<div class="svc-note svc-note-error" role="alert"><strong>Plugin Notice:</strong> ${escapeHtml(mdm.lastError)}</div>` : ''}

          <div class="row mt-10">
            <div class="field">
              <label for="set-dl-default-dir">Default Download Folder</label>
              <div class="row-inline">
                <input id="set-dl-default-dir" type="text" data-autosave-key="defaultDownloadDir" placeholder="Default: ~/Downloads" value="${escapeHtml(dlSettings.defaultDownloadDir)}" />
                ${state.isLoopback === false || state.isSameMachine === false ? '' : '<button type="button" class="btn" data-action="pick-download-folder" data-tooltip="Browse for a local download folder.">Browse…</button>'}
              </div>
              <div class="field-desc">Downloads from AI services are restricted to this folder and any extra allowed folders below.</div>
            </div>
            <div class="field">
              <label for="set-dl-allowed-dirs">Extra Allowed Download Folders (comma-separated)</label>
              <input id="set-dl-allowed-dirs" type="text" data-no-autosave="true" placeholder="e.g. D:\\Media, D:\\Archives" value="${escapeHtml((dlSettings.allowedDownloadDirs ?? []).join(', '))}" />
              <div class="field-desc">Optional extra folders where AI services are allowed to save downloads.</div>
            </div>
          </div>

          <div class="row mt-10">
            <div class="field">
              <label for="set-dl-min-free-mib">Minimum Free Disk Space (MiB)</label>
              <input id="set-dl-min-free-mib" type="number" min="0" data-no-autosave="true" value="${minFreeMiB}" />
              <div class="field-desc">Blocks new downloads when free disk space drops below this limit (default 1024 MiB; 0 disables).</div>
            </div>
            <div class="field">
              <label for="set-dl-bin-path">Custom Plugin Path (Optional)</label>
              <input id="set-dl-bin-path" type="text" data-autosave-key="binaryPath" placeholder="Leave blank to use default install folder" value="${escapeHtml(dlSettings.binaryPath)}" />
              <div class="field-desc">Optional path to a manually installed Downloader Plugin executable.</div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-dl-autostart">
                    <span class="toggle-title">Auto-Start Plugin</span>
                    <span class="switch"><input id="set-dl-autostart" type="checkbox" role="switch" data-autosave-key="autoStartSidecar" ${dlSettings.autoStartSidecar ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Starts the Downloader Plugin automatically in the background when Local Download starts.</div>
                </div>
              </div>
            </div>
          </div>

          <div id="dl-logs-panel" class="subpanel">
            <div class="svc-subpanel-header">
              <div class="svc-subpanel-title-wrap">
                <div class="subpanel-title">Plugin Logs</div>
                <span class="pill" id="dl-logs-count">${Array.isArray(state.mdmLogs) ? state.mdmLogs.length : 0}</span>
              </div>
              <div class="controls mt-0">
                <select id="dl-logs-stream" class="w-auto" aria-label="Filter plugin log stream" data-no-autosave="true">
                  <option value="all">All streams</option>
                  <option value="stdout">stdout</option>
                  <option value="stderr">stderr</option>
                  <option value="system">system</option>
                </select>
                <button type="button" class="btn" aria-label="Refresh plugin logs" data-action="refresh-mdm-logs" data-tooltip="Reload recent Downloader Plugin logs.">${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
                <button type="button" class="btn btn-icon" aria-label="Copy plugin logs" data-action="copy-mdm-logs" data-tooltip="Copy visible plugin log lines to clipboard.">${COPY_ICON_SVG}</button>
              </div>
            </div>
            <div class="field-desc">Recent plugin output and lifecycle events. Sensitive tokens and cookies are hidden automatically.</div>
            <div id="dl-logs-box" class="svc-log-viewer mono" role="log" aria-live="off" data-idiomorph-ignore="true">${renderLogLinesHtml(state.mdmLogs ?? [], 'No Downloader Plugin log entries yet.')}</div>
          </div>
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'download',
      sectionId: 'sec-download-agent',
      enabledLabel: 'Enable Download Task Agent Tool',
      enabledDesc: 'Enables download_run_task (requires approval) when an AI provider is ready.',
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
            window.showToast('Downloading and verifying Downloader Plugin...');
          }
          let data = {};
          let httpOk = true;
          let httpStatus = 200;
          try {
            data = await window.lmcpPostJson('/api/download/install', {});
          } catch (postErr) {
            httpOk = false;
            httpStatus = postErr.status || 0;
            data = postErr.data || { error: postErr.message };
          }
          if (!httpOk || !data.ok) {
            if (data.reason === 'loopback_required' || data.manualCommand) {
              const cmd = String(data.manualCommand || 'npm run setup:mdm');
              const confirmed = await window.lmcpConfirm({
                title: 'Install Downloader Plugin',
                message: String(data.error || 'One-click installation is only allowed on this computer.'),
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
              window.showToast('Install failed: ' + (data.error || ('HTTP ' + httpStatus)), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            const ver = data.install && data.install.version ? 'v' + String(data.install.version) : '';
            window.showToast('Downloader Plugin ' + ver + ' installed and verified', { type: 'success' });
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
          const data = await window.lmcpPostJson('/api/download/self-check', {});
          if (!data.ok) {
            const msg = (data.selfCheck && data.selfCheck.error) || data.error || 'Self-check failed';
            if (typeof window.showToast === 'function') {
              window.showToast('Self-check failed: ' + msg, { type: 'error' });
            }
            return;
          }
          const warn = data.selfCheck && data.selfCheck.warning ? ' (' + data.selfCheck.warning + ')' : '';
          if (typeof window.showToast === 'function') {
            window.showToast('Downloader Plugin health check passed' + warn, { type: 'success' });
          }
          await refreshView();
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
            window.showToast('Updating video and audio tools...');
          }
          const data = await window.lmcpPostJson('/api/download/update-helpers', {});
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Tool update failed: ' + (data.error || 'Unknown error'), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast('Downloader Plugin tools updated', { type: 'success' });
          }
          await window.lmcpLogViewers?.dl?.load();
          await refreshView();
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
          await window.lmcpPostJson('/api/download/restart', {});
          if (typeof window.showToast === 'function') {
            window.showToast('Downloader Plugin restarted', { type: 'success' });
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
          const data = await window.lmcpPostJson('/api/download/pick-folder', {});
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Folder selection error: ' + (data.error || 'Unknown error'), { type: 'error' });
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
          if (urlEl instanceof HTMLElement) urlEl.focus();
          if (typeof window.showToast === 'function') {
            window.showToast('Enter a download URL first.', { type: 'error' });
          }
          return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/download/add', {
            url,
            ...(name ? { name } : {}),
            later,
          });
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Add failed: ' + (data.error || 'Unknown error'), { type: 'error' });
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
          const data = await window.lmcpPostJson('/api/download/queue', { action: 'stop_queue' });
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Stop queue failed: ' + (data.error || 'Unknown error'), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast('Stopped download queue', { type: 'success' });
          }
          await window.__lmcpDownload?.loadDownloadStatus();
          await refreshView();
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
          const data = await window.lmcpPostJson('/api/download/queue', { action: qAct });
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Queue error: ' + (data.error || 'Unknown error'), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast(qAct === 'start_queue' ? 'Started main queue' : 'Stopped main queue', {
              type: 'success',
            });
          }
          await window.__lmcpDownload?.loadDownloadStatus();
          await refreshView();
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
            message: 'Remove "' + dlName + '" from the download list AND delete the file from disk?',
            details: 'This permanently deletes the downloaded file on disk.',
            confirmLabel: 'Delete File',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/download/action', { action: dlAct, ids: [dlId] });
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Action failed: ' + (data.error || 'Unknown error'), { type: 'error' });
            }
            return;
          }
          await window.__lmcpDownload?.loadDownloadStatus();
          await refreshView();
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
          await window.lmcpLogViewers?.dl?.load();
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'copy-mdm-logs') {
        await window.lmcpLogViewers?.dl?.copy();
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
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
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
        effectiveRo,
        mdmState,
      }) +
      renderLogViewerClientScript({
        id: 'dl',
        boxId: 'dl-logs-box',
        countId: 'dl-logs-count',
        streamSelectId: 'dl-logs-stream',
        logsEndpoint: '/api/download/logs?limit=100',
        emptyMessage: 'No Downloader Plugin log entries yet.',
        errorLabel: 'plugin logs',
        noLogsMessage: 'No plugin logs to copy',
        initialLogs: state.mdmLogs ?? [],
        quietInitialLoad: true,
      }),
  });
}
