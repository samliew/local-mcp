// @ts-check
import { renderAuditRowsHtml, renderAuditTableHeadHtml } from './audit-formatter.js';
import { formatIsoFallback, renderLocalTimestampAttrs } from './dashboard-datetime.js';
import { ICONS, renderSwitchHtml, renderTableWrapHtml, renderToggleFieldHtml } from './dashboard-icons.js';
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
  const cfgJson = JSON.stringify({
    id: opts.id,
    boxId: opts.boxId,
    countId: opts.countId,
    streamSelectId: opts.streamSelectId,
    logsEndpoint: opts.logsEndpoint,
    emptyMessage: opts.emptyMessage,
    errorLabel: opts.errorLabel,
    noLogsMessage: opts.noLogsMessage,
    quietInitialLoad: Boolean(opts.quietInitialLoad),
    initialLogs: Array.isArray(opts.initialLogs) ? opts.initialLogs : [],
  }).replace(/</g, '\\u003c');
  return `<script>if (typeof window.lmcpInitLogViewer === 'function') window.lmcpInitLogViewer(${cfgJson});</script>`;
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
  const cfgJson = JSON.stringify({
    serviceId: opts.serviceId,
    idPrefix: opts.prefixIds === false ? '' : `${opts.serviceId}-`,
    screenshots: Array.isArray(opts.screenshots) ? opts.screenshots : [],
  }).replace(/</g, '\\u003c');
  return `<script>if (typeof window.lmcpInitScreenshotGallery === 'function') window.lmcpInitScreenshotGallery(${cfgJson});</script>`;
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
 * @param {{ advancedOnly?: boolean }} [options]
 * @returns {string}
 */
export function renderExtraToolsCardHtml(extraTools, options = {}) {
  const advAttr = options && options.advancedOnly === false ? '' : ' data-advanced-only="true"';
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

  return `<div class="card overview-card"${advAttr}>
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
 *   advancedOnly?: boolean,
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
  const advAttr = opts.advancedOnly === false ? '' : ' data-advanced-only="true"';

  return `<div id="${containerId}" class="card section"${advAttr}>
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
      ${renderToggleFieldHtml({
        id: inputId,
        label: 'Enable OpenAPI / REST Actions',
        description: 'Lets approved apps call tools over standard HTTP endpoints.',
        checked: Boolean(enableOpenApi),
        attrs: attr,
        extraHtml: urlRow,
      })}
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
 * @param {{ globalReadOnly?: boolean, blockedReasons?: Record<string, string>, descriptions?: Record<string, string>, advancedOnly?: boolean, idPrefix?: string }} [options]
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
  const idPrefix = typeof opts.idPrefix === 'string' ? opts.idPrefix.replace(/[^a-zA-Z0-9_-]/g, '-') : '';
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
          const toolSlug = String(t.name || '').replace(/[^a-zA-Z0-9_-]/g, '-');
          const toolInputId = `${idPrefix}tool-toggle-${escapeHtml(toolSlug)}`;
          return `<label for="${toolInputId}" class="pill tool-toggle-item${!enabled ? ' disabled' : ''}${blocked ? '' : ' cursor-pointer'}"${tooltipAttr}>
            ${renderSwitchHtml({
              id: toolInputId,
              size: 'sm',
              className: 'w-auto',
              ariaLabel: `Enable ${t.name}`,
              attrs: `data-action="toggle-tool" data-group="${escapeHtml(g.key)}"${roAllowedAttr} data-tool="${escapeHtml(t.name)}"`,
              checked: enabled,
              disabled: blocked,
            })}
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
      const groupSlug = String(g.key || '').replace(/[^a-zA-Z0-9_-]/g, '-');
      const groupInputId = `${idPrefix}tool-group-toggle-${escapeHtml(groupSlug)}`;
      return `<div class="subpanel" data-tool-group="${escapeHtml(g.key)}">
        <div class="subpanel-title subpanel-title-toggle">
          <span>${escapeHtml(g.label)} (${items.length})</span>
          <label for="${groupInputId}" class="tool-group-toggle${allBlocked ? ' disabled' : ' cursor-pointer'}" data-tooltip="${escapeHtml(groupTooltip)}">
            ${renderSwitchHtml({
              id: groupInputId,
              size: 'sm',
              className: 'w-auto',
              ariaLabel: `Toggle all ${g.label} tools`,
              attrs: `data-action="toggle-tool-group" data-group="${escapeHtml(g.key)}" data-indeterminate="${isPartial ? 'true' : 'false'}"`,
              checked: allToggleableEnabled,
              disabled: allBlocked,
            })}
          </label>
        </div>
        <div class="tool-toggle-grid">${chips}</div>
      </div>`;
    })
    .filter(Boolean)
    .join('\n');

  const advAttr = opts.advancedOnly === false ? '' : ' data-advanced-only="true"';
  return `<div class="mt-12"${advAttr}>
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
 *   advancedOnly?: boolean,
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

  const advAttr = opts.advancedOnly === false ? '' : ' data-advanced-only="true"';

  return `<div id="${escapeHtml(opts.sectionId)}" class="card section"${advAttr}>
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
  return `<div class="${cardCls}" role="region" aria-label="Service Status">
              <h2>Service Status</h2>
              <div class="metric"${metricIdAttr} aria-label="Service Status: ${escapeHtml(opts.statusLabel)}">${escapeHtml(opts.statusLabel)}</div>${detailHtml}
              <div class="controls">${toggleHtml}
                <button type="button"${reloadIdAttr} class="btn" data-action="restart-service" data-service="${sid}" data-mode="quick" aria-label="${escapeHtml(`Reload ${label}`)}" data-tooltip="${escapeHtml(reloadTip)}"${disabledRestartAttr}>${ICONS.rotateCw}<span class="btn-label-hide-sm">Reload</span></button>
                <button type="button"${restartIdAttr} class="btn btn-danger-hover" data-action="restart-service" data-service="${sid}" data-mode="full" aria-label="${escapeHtml(`Restart ${label}`)}" data-tooltip="${escapeHtml(restartTip)}"${disabledRestartAttr}>${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart</span></button>
                <button type="button"${repairIdAttr} class="btn${opts.hasIssue ? ' warn' : ''}" data-action="self-repair-service" data-service="${sid}" aria-label="${escapeHtml(`${repairLabel} ${label}`)}" data-tooltip="${escapeHtml(repairTip)}">${ICONS.wrench}<span class="btn-label-hide-sm">${escapeHtml(repairLabel)}</span></button>${opts.extraButtonsHtml ? `\n                ${opts.extraButtonsHtml}` : ''}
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
 *   roOffLabel?: string,
 *   roOffClass?: string,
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
  const roOffLabel = opts.roOffLabel ?? (!effectiveRo ? label : 'STANDARD');
  const roOffClass = opts.roOffClass ?? (!effectiveRo ? statusClass || 'status-info' : 'status-info');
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
  return `<div class="${cardCls}" data-ro-off-label="${escapeHtml(roOffLabel)}" data-ro-off-class="${escapeHtml(roOffClass)}">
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
          <h2 id="${id}-title" class="lmcp-form-dialog-title">${title}</h2>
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
 * Renders an accessible WAI-ARIA tabbed panel container for use inside `<dialog>` modals.
 *
 * @param {{
 *   groupId: string,
 *   ariaLabel?: string,
 *   tabs: Array<{ id: string, label: string, bodyHtml: string, active?: boolean }>,
 * }} opts
 * @returns {string}
 */
export function renderModalTabsHtml(opts) {
  const groupId = escapeHtml(opts.groupId);
  const ariaLabel = escapeHtml(opts.ariaLabel || 'Configuration sections');
  const tabs = Array.isArray(opts.tabs) ? opts.tabs : [];
  const activeIdx = Math.max(
    0,
    tabs.findIndex((t) => t.active)
  );
  const buttonsHtml = tabs
    .map((tab, idx) => {
      const tid = escapeHtml(tab.id);
      const isSelected = idx === activeIdx;
      return `<button type="button" id="${tid}-btn" class="lmcp-tab-btn" role="tab" aria-selected="${isSelected ? 'true' : 'false'}" aria-controls="${tid}" tabindex="${isSelected ? '0' : '-1'}" data-lmcp-tab="${tid}" data-lmcp-tab-group="${groupId}"><span>${escapeHtml(tab.label)}</span><span class="lmcp-tab-error-dot hidden" data-tab-error-dot="${tid}" aria-hidden="true"></span></button>`;
    })
    .join('\n          ');
  const panelsHtml = tabs
    .map((tab, idx) => {
      const tid = escapeHtml(tab.id);
      const isSelected = idx === activeIdx;
      return `<div id="${tid}" class="lmcp-tab-panel" role="tabpanel" aria-labelledby="${tid}-btn" data-lmcp-tab-panel="${groupId}"${isSelected ? '' : ' hidden'}>
          ${tab.bodyHtml}
        </div>`;
    })
    .join('\n        ');
  return `<div class="lmcp-modal-tabs-wrap" data-lmcp-tabs-root="${groupId}">
        <div class="lmcp-modal-tabs" role="tablist" aria-label="${ariaLabel}" data-lmcp-tablist="${groupId}">
          ${buttonsHtml}
        </div>
        ${panelsHtml}
      </div>`;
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
 *   advancedOnly?: boolean,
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

  const advAttr = opts.advancedOnly === false ? '' : ' data-advanced-only="true"';

  return `<div id="${secId}" class="card section"${advAttr}>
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
  const cfgJson = JSON.stringify({
    serviceId: sid,
    sectionId: opts.sectionId || `sec-${sid}-agent`,
    idPrefix: opts.idPrefix !== undefined ? opts.idPrefix : `${sid}-`,
    localListId: opts.localListId || `${sid}-local-fallback-order`,
    cloudListId: opts.cloudListId || `${sid}-cloud-fallback-order`,
    taskAgent: opts.taskAgent || {},
    agentProbe: opts.agentProbe || null,
  }).replace(/</g, '\\u003c');
  return `<script>if (typeof window.lmcpInitTaskAgent === 'function') window.lmcpInitTaskAgent(${cfgJson});</script>`;
}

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
  const cfgJson = JSON.stringify({
    serviceId: opts.serviceId,
    serviceLabel: opts.serviceLabel,
    snippetServerName: opts.snippetServerName,
    settingsEndpoint: opts.settingsEndpoint,
    connectorUrls: {
      publicMcp: opts.publicUrl ?? null,
      publicSse: opts.publicSseUrl ?? null,
      localMcp: opts.localUrl ?? '',
    },
    activeConnectUrl: activeUrl,
    qrPublicTarget: opts.qrPublicTarget ?? '',
    qrLocalTarget: opts.qrLocalTarget ?? '',
    disabledTools: opts.disabledTools,
    auditEntries: opts.auditEntries.slice(0, 150),
    refreshSectionIds: opts.refreshSectionIds,
  }).replace(/</g, '\\u003c');
  const hasHooks = Boolean(opts.helperJs || opts.extraChangeJs || opts.extraActionsJs);
  if (!hasHooks) {
    return `<script>if (typeof window.lmcpInitServiceDashboard === 'function') window.lmcpInitServiceDashboard(${cfgJson});</script>`;
  }
  const hookFn = `(function (ctx) {
      const { SERVICE_ID, SERVICE_LABEL, SNIPPET_NAME, SETTINGS_ENDPOINT, saveSettings, refreshView, queueRefreshIds, escHtml, renderAuditTable, renderConnector, collectAutoSavePatch, setNestedPatchValue, syncToolGroupCheckboxes } = ctx;
      ${opts.helperJs ?? ''}
      return {
        onChange(ev, target, action) {
          ${opts.extraChangeJs ?? ''}
        },
        async onAction(ev, btn, action) {
          ${opts.extraActionsJs ?? ''}
        },
      };
    })`;
  return `<script>if (typeof window.lmcpInitServiceDashboard === 'function') window.lmcpInitServiceDashboard(${cfgJson}, ${hookFn});</script>`;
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
 * Renders the Idiomorph-preserved inline feedback banner shown beneath the Command Presets table
 * so operators always see clear running, success, and error feedback (including stdout/stderr).
 *
 * @returns {string}
 */
export function renderPresetRunFeedbackHtml() {
  return '<div id="preset-run-feedback" class="preset-run-feedback hidden" role="status" aria-live="polite" data-idiomorph-ignore></div>';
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
        if (action === 'open-preset-wizard') {
          if (typeof window.openPresetWizard === 'function') window.openPresetWizard(-1);
          return true;
        }
        if (action === 'edit-preset-wizard') {
          const idx = Number(btn.getAttribute('data-index'));
          if (typeof window.openPresetWizard === 'function') window.openPresetWizard(idx);
          return true;
        }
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
        if (action === 'dismiss-preset-feedback') {
          const box = document.getElementById('preset-run-feedback');
          if (box) {
            box.className = 'preset-run-feedback hidden';
            box.setAttribute('role', 'status');
            box.innerHTML = '';
          }
          return true;
        }
        if (action === 'run-preset') {
          const currentPresets = readCurrentPresets();
          const idx = Number(btn.getAttribute('data-index'));
          const preset = currentPresets[idx];
          if (!preset) return true;
          const presetName = preset.name || ('#' + (idx + 1));
          const stepCount = Array.isArray(preset.steps) && preset.steps.length > 1 ? preset.steps.length : 1;
          const cmdLine = stepCount > 1
            ? formatPresetCommandLine(preset.command, preset.args || []) + ' (+' + (stepCount - 1) + ' more step' + (stepCount > 2 ? 's' : '') + ')'
            : formatPresetCommandLine(preset.command, preset.args || []);
          const placeholderRe = new RegExp("\\{\\{([A-Za-z_][A-Za-z0-9_-]{0,39})(?::([^}]*))?\\}\\}", "g");
          const seenParams = new Map();
          const allPresetArgs = Array.isArray(preset.steps) && preset.steps.length > 0
            ? preset.steps.flatMap((st) => (Array.isArray(st.args) ? st.args : []))
            : (preset.args || []);
          for (const rawArg of allPresetArgs) {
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
          const esc = (v) => (typeof window.escapeHtml === 'function' ? window.escapeHtml(v) : String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
          const setFeedback = (kind, title, message, output, meta, steps) => {
            const box = document.getElementById('preset-run-feedback');
            if (!box) return;
            box.className = 'preset-run-feedback is-' + kind;
            box.setAttribute('role', kind === 'error' ? 'alert' : 'status');
            const dismissHtml = kind === 'running'
              ? ''
              : '<button type="button" class="btn btn-sm preset-feedback-dismiss" data-action="dismiss-preset-feedback" aria-label="Dismiss preset result">&times;</button>';
            const metaHtml = meta ? '<span class="preset-run-feedback-meta muted mono">' + esc(meta) + '</span>' : '';
            const msgHtml = message ? '<div class="preset-run-feedback-msg">' + esc(message) + '</div>' : '';
            const stepsHtml = Array.isArray(steps) && steps.length > 1
              ? '<ol class="preset-steps-breakdown">' + steps.map((st) =>
                  '<li><span class="pill ' + (st.ok ? 'ok' : 'err') + '">' + (st.ok ? 'OK' : 'FAIL') + '</span> <span class="mono">' +
                  esc(formatPresetCommandLine(st.command || '', st.args || [])) + '</span> <span class="muted">(' + (st.durationMs || 0) + 'ms)</span></li>'
                ).join('') + '</ol>'
              : '';
            const outHtml = output ? '<pre class="preset-run-output mono">' + esc(output) + '</pre>' : '';
            box.innerHTML =
              '<div class="preset-run-feedback-head">' +
                '<div class="preset-run-feedback-title"><strong>' + esc(title) + '</strong>' + metaHtml + '</div>' +
                dismissHtml +
              '</div>' + msgHtml + stepsHtml + outHtml;
          };
          const origLabel = btn instanceof HTMLButtonElement ? btn.textContent : '';
          if (btn instanceof HTMLButtonElement) {
            btn.disabled = true;
            btn.textContent = 'Running…';
          }
          setFeedback('running', 'Running preset "' + presetName + '"…', cmdLine, '', '');
          try {
            const reqTimeout = Math.max(65000, (Number(preset.timeoutMs) || 60000) + 5000);
            const res = await window.lmcpPostJson(${runEndpoint}, {
              presetId: preset.id || preset.name,
              ${includeMount ? 'mount: preset.mount || undefined,' : ''}
              ...(seenParams.size > 0 ? { params: paramValues } : {}),
            }, { timeoutMs: reqTimeout });
            const stdout = String(res.result?.stdout || '').trim();
            const stderr = String(res.result?.stderr || '').trim();
            const combinedOut = [stdout, stderr ? '[stderr]\\n' + stderr : ''].filter(Boolean).join('\\n\\n');
            const lastLine = (stdout || stderr).split(/\\r?\\n/).slice(-1)[0] || '';
            const nowLabel = new Date().toLocaleTimeString();
            const metaParts = [nowLabel, res.result?.cwd ? String(res.result.cwd) : ''].filter(Boolean).join(' · ');
            setFeedback(
              'success',
              'Ran preset "' + presetName + '" successfully',
              combinedOut ? '' : 'Completed with exit code 0 (no console output).',
              combinedOut.slice(0, 4000),
              metaParts,
              res.result?.steps
            );
            if (typeof window.showToast === 'function') {
              window.showToast(
                'Ran preset "' + presetName + '" successfully' + (lastLine ? ': ' + lastLine.slice(0, 120) : ''),
                { type: 'success' }
              );
            }
            await ${refreshFn}();
          } catch (err) {
            const errMsg = err && err.message ? err.message : String(err);
            const errData = err && err.data && typeof err.data === 'object' ? err.data : null;
            const errStderr = errData && typeof errData.stderr === 'string' ? errData.stderr.trim() : '';
            const errStdout = errData && typeof errData.stdout === 'string' ? errData.stdout.trim() : '';
            const errOut = [errStderr, errStdout ? '[stdout]\\n' + errStdout : ''].filter(Boolean).join('\\n\\n');
            setFeedback(
              'error',
              'Preset "' + presetName + '" failed',
              errMsg,
              errOut.slice(0, 4000),
              new Date().toLocaleTimeString(),
              errData && Array.isArray(errData.steps) ? errData.steps : undefined
            );
            if (typeof window.showToast === 'function') {
              window.showToast('Preset "' + presetName + '" failed: ' + errMsg, { type: 'error', durationMs: 8000 });
            }
          } finally {
            if (btn instanceof HTMLButtonElement) {
              btn.disabled = false;
              btn.textContent = origLabel || 'Run';
            }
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
 * Renders the standardized per-service Read-Only Mode toggle field.
 *
 * @param {{
 *   id: string,
 *   label?: string,
 *   description?: string,
 *   effectiveReadOnly: boolean,
 *   globalReadOnly: boolean,
 *   lockTitle?: string,
 *   attrs?: string,
 *   fieldClassName?: string,
 * }} opts
 * @returns {string}
 */
export function renderReadOnlyToggleHtml(opts) {
  return renderToggleFieldHtml({
    id: opts.id,
    label: opts.label || 'Read-Only Mode',
    description: opts.description || 'Blocks write and destructive tools for this service.',
    checked: Boolean(opts.effectiveReadOnly),
    disabled: Boolean(opts.globalReadOnly),
    title: opts.globalReadOnly ? opts.lockTitle || 'Locked ON by Global Read-Only on the Shared Dashboard.' : undefined,
    attrs: opts.attrs || 'data-autosave-key="readOnly"',
    fieldClassName: opts.fieldClassName,
  });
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
    `  <span id="${statusId}" class="visually-hidden" role="status" aria-live="polite"></span>`,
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
 *   advancedOnly?: boolean,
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
  const canvasA11y = nums.length > 0 ? ` role="img" aria-label="${safeTitle} sparkline (${latest})"` : '';
  const emptyFallback = nums.length > 0 ? '' : '<span class="meta">No data yet</span>';
  const advAttr = opts.advancedOnly === false ? '' : ' data-advanced-only="true"';
  return [
    `<div class="telemetry-sparkline-card"${advAttr} data-sparkline-id="${safeId}" data-sparkline-values="${dataJson}" data-sparkline-unit="${safeUnit}">`,
    '  <div class="telemetry-sparkline-head">',
    `    <span class="telemetry-sparkline-title">${safeTitle}</span>`,
    `    <strong class="telemetry-sparkline-latest">${latest}</strong>`,
    '  </div>',
    `  <div id="sparkline-${safeId}" class="telemetry-sparkline-canvas"${canvasA11y}>${emptyFallback}</div>`,
    '</div>',
  ].join('\n');
}
