// @ts-check
import { COPY_ICON_SVG, escapeHtml } from './dashboard-shell.js';

const ALLOWED_OUTCOMES = new Set([
  'allowed',
  'denied',
  'policy_blocked',
  'approval_denied',
  'rate_limited',
  'paused',
  'error',
]);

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
 * Renders the Top Tools `.tool-chips` HTML.
 *
 * @param {Array<{ tool: string, count: number }> | undefined} topTools
 * @returns {string}
 */
export function renderTopToolsHtml(topTools) {
  const list = topTools ?? [];
  if (list.length === 0) return '<span class="muted">No tool calls yet</span>';
  return list.map((t) => `<span class="pill">${escapeHtml(t.tool)} <strong>${t.count}</strong></span>`).join('');
}

/**
 * Renders the header "Show Setup Guide" button for a service dashboard.
 *
 * @param {boolean} setupDismissed
 * @returns {string}
 */
export function renderReopenSetupButton(setupDismissed) {
  return `<button type="button" class="btn" id="btn-reopen-setup" data-action="reopen-setup" style="${setupDismissed ? '' : 'display:none;'}">Show Setup Guide</button>`;
}

/**
 * Renders the collapsible/dismissible Setup Guide section for service dashboards.
 *
 * @param {{
 *   subtitle: string,
 *   steps: Array<{
 *     id: string,
 *     title: string,
 *     descriptionHtml: string,
 *     href: string,
 *     linkLabel: string,
 *     linkTooltip: string,
 *     autoDone?: boolean,
 *   }>,
 *   setupDismissed?: boolean,
 *   setupSteps?: Record<string, 'done' | 'pending'>,
 * }} opts
 * @returns {string}
 */
export function renderSetupSection(opts) {
  const stepMap = opts.setupSteps ?? {};
  const resolved = opts.steps.map((step) => {
    const manual = stepMap[step.id];
    const done = manual === 'done' ? true : manual === 'pending' ? false : Boolean(step.autoDone);
    return { ...step, done };
  });
  const doneCount = resolved.filter((s) => s.done).length;
  const stepsHtml = resolved
    .map(
      (s) => `
        <div class="setup-step${s.done ? ' done' : ''}" data-step-card="${escapeHtml(s.id)}">
          <div>
            <div class="setup-step-title"><span>${escapeHtml(s.title)}</span>${s.done ? '<span class="pill ok">Done</span>' : ''}</div>
            <div class="muted">${s.descriptionHtml}</div>
          </div>
          <div class="setup-step-actions">
            <a class="btn" href="${escapeHtml(s.href)}" data-tooltip="${escapeHtml(s.linkTooltip)}">${escapeHtml(s.linkLabel)}</a>
            <button type="button" class="btn ${s.done ? '' : 'success'}" data-action="setup-step" data-step-id="${escapeHtml(s.id)}" data-step-val="${s.done ? 'pending' : 'done'}" data-tooltip="${s.done ? 'Mark this setup step as pending.' : 'Mark this setup step as done.'}">${s.done ? 'Undo' : 'Done'}</button>
          </div>
        </div>`
    )
    .join('\n');

  return `<section id="sec-setup" class="card setup-card${opts.setupDismissed ? ' hidden' : ''}">
      <div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px;">
        <div>
          <span style="font-weight:700;color:var(--accent);text-transform:uppercase;font-size:14px;letter-spacing:.06em;">Getting Started — Setup Guide</span>
          <span id="setup-progress" class="pill" style="margin-left:8px;">${doneCount} / ${resolved.length}</span>
          <div class="muted" style="margin-top:2px;">${opts.subtitle}</div>
        </div>
        <button type="button" class="btn" id="btn-dismiss-setup" data-action="dismiss-setup" data-tooltip="Hide the Setup Guide (re-open anytime from the header).">Close Setup Guide</button>
      </div>
      <div class="setup-steps">${stepsHtml}</div>
    </section>`;
}

/**
 * Renders the Telemetry collapsible section.
 *
 * @param {{
 *   sectionId: string,
 *   collapsedMap?: Record<string, boolean>,
 *   totalRequests: number,
 *   sampleCount: number,
 *   p50Ms: number,
 *   p95Ms: number,
 *   metrics: Array<{ label: string, value: string | number, id?: string }>,
 *   topTools?: Array<{ tool: string, count: number }>,
 * }} opts
 * @returns {string}
 */
export function renderTelemetrySection(opts) {
  const metricsHtml = opts.metrics
    .map(
      (m) => `<div>
              <div class="meta">${escapeHtml(m.label)}</div>
              <div class="metric"${m.id ? ` id="${escapeHtml(m.id)}"` : ''}>${escapeHtml(String(m.value))}</div>
            </div>`
    )
    .join('\n');

  return `<div id="${escapeHtml(opts.sectionId)}" class="card section">
      <details class="sec-details" data-section-id="${escapeHtml(opts.sectionId)}"${sectionOpenAttr(opts.collapsedMap, opts.sectionId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Telemetry</span>
        </summary>
        <div class="sec-body">
          <div class="grid" style="margin-bottom:0;grid-template-columns:repeat(auto-fit, minmax(160px, 1fr));">
            <div>
              <div class="meta">Total Requests</div>
              <div class="metric">${opts.totalRequests}</div>
            </div>
            <div>
              <div class="meta">Latency (p50 / p95)</div>
              <div class="metric">${opts.sampleCount ? `${opts.p50Ms}ms / ${opts.p95Ms}ms` : '—'}</div>
            </div>
            ${metricsHtml}
            <div>
              <div class="meta">Top MCP Tools</div>
              <div class="tool-chips">${renderTopToolsHtml(opts.topTools)}</div>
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
 * }} opts
 * @returns {string}
 */
export function renderConnectionSection(opts) {
  const maskUrl = (/** @type {string | null} */ u) =>
    u ? u.replace(/(\/(?:mcp|sse|messages)\/)([A-Za-z0-9_-]+)/, '$1••••••••••••••••') : '';
  const activeUrl = opts.publicUrl || opts.localUrl;
  const hasTokenInUrl = /\/(?:mcp|sse)\/[A-Za-z0-9_-]+$/.test(activeUrl);
  const qrTarget = opts.publicUrl ? opts.qrPublicTarget : opts.qrLocalTarget;
  const idPrefix = escapeHtml(opts.serviceId);

  return `<div id="sec-connector" class="card section">
      <details class="sec-details" data-section-id="${escapeHtml(opts.sectionId)}"${sectionOpenAttr(opts.collapsedMap, opts.sectionId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Connection</span>
        </summary>
        <div class="sec-body">
          <div class="split">
            <div>
              <div class="url-row">
                <div class="url-label">Public MCP (HTTP)</div>
                <div class="url-val" id="${idPrefix}-url-public">${opts.publicUrl ? escapeHtml(maskUrl(opts.publicUrl)) : 'Tunnel inactive (local-only) — <a href="/#sec-tunnel-link">Configure Tunnel</a>'}</div>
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
              <div class="tabs" role="tablist" aria-label="Client configuration snippets">
                <button type="button" role="tab" aria-selected="true" class="btn tab active" data-action="select-snippet" data-snippet="web" data-tooltip="Show setup instructions for Claude Web / ChatGPT.">Claude Web / ChatGPT</button>
                <button type="button" role="tab" aria-selected="false" class="btn tab" data-action="select-snippet" data-snippet="desktop" data-tooltip="Show mcpServers JSON snippet for Claude Desktop.">Claude Desktop</button>
                <button type="button" role="tab" aria-selected="false" class="btn tab" data-action="select-snippet" data-snippet="cursor" data-tooltip="Show MCP configuration snippet for Antigravity, Cursor, or Windsurf.">Antigravity / Cursor / Windsurf</button>
                <button type="button" role="tab" aria-selected="false" class="btn tab" data-action="select-snippet" data-snippet="curl" data-tooltip="Show a cURL command to test this MCP endpoint.">cURL</button>
              </div>
              <pre id="${idPrefix}-snippet-box" class="snippet"></pre>
            </div>
            <div class="qr-box">
              <img id="${idPrefix}-qr-img"${hasTokenInUrl ? '' : ` src="/api/qr?target=${encodeURIComponent(qrTarget)}"`} alt="${escapeHtml(opts.serviceLabel)} MCP QR Code" style="${hasTokenInUrl ? 'display:none;' : ''}" />
              <div id="${idPrefix}-qr-placeholder" class="qr-placeholder" role="button" tabindex="0" aria-label="Click to reveal QR code for 30 seconds" data-action="reveal-qr" data-tooltip="Click to reveal the QR code for 30 seconds." style="width:180px;height:180px;margin:0 auto;display:${hasTokenInUrl ? 'flex' : 'none'};align-items:center;justify-content:center;background:#e2e8f0;border-radius:8px;font-size:12px;color:#475569;text-align:center;">
                Token hidden<br />Click to show (30s)
              </div>
              <div id="${idPrefix}-qr-caption" class="qr-caption">Scan for ${escapeHtml(opts.serviceLabel)} MCP URL</div>
            </div>
          </div>
        </div>
      </details>
    </div>`;
}

/**
 * Renders the Per-Tool Toggles grid grouped by category (`read` / `write`).
 *
 * @param {Array<{ name: string, category?: string }>} registeredTools
 * @param {string[]} disabledTools
 * @param {boolean} readOnly
 * @param {string[]} [blockedTools]
 * @returns {string}
 */
export function renderToolTogglesHtml(registeredTools, disabledTools, readOnly, blockedTools = []) {
  const disabledSet = new Set(disabledTools);
  const blockedSet = new Set(blockedTools);
  const groups = [
    { key: 'read', label: 'Read' },
    { key: 'write', label: 'Write' },
  ];
  const groupsHtml = groups
    .map((g) => {
      const items = registeredTools.filter((t) => (t.category || 'read') === g.key);
      if (items.length === 0) return '';
      const chips = items
        .map((t) => {
          const blocked = (readOnly && g.key !== 'read') || blockedSet.has(t.name);
          const enabled = !disabledSet.has(t.name) && !blocked;
          return `<label class="pill${blocked ? ' disabled' : ' cursor-pointer'}">
            <input type="checkbox" class="w-auto" data-action="toggle-tool" data-tool="${escapeHtml(t.name)}" ${enabled ? 'checked' : ''} ${blocked ? 'disabled' : ''} />
            <span class="mono">${escapeHtml(t.name)}</span>
          </label>`;
        })
        .join('\n');
      return `<div class="subpanel" style="margin-top:10px;">
        <div class="subpanel-title">${escapeHtml(g.label)} (${items.length})</div>
        <div class="row">${chips}</div>
      </div>`;
    })
    .filter(Boolean)
    .join('\n');

  return `<div style="margin-top:12px;">
    <div class="subpanel-title">Per-Tool Access</div>
    <div class="field-desc">Disable individual MCP tools immediately without stopping the service.</div>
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
 * }} opts
 * @returns {string}
 */
export function renderAuditSection(opts) {
  const idPrefix = escapeHtml(opts.serviceId);
  const rowsHtml =
    opts.auditEntries.length > 0
      ? opts.auditEntries
          .slice(0, 150)
          .map((e) => {
            const outcome = String(e.outcome ?? 'error');
            const outcomeClass = ALLOWED_OUTCOMES.has(outcome) ? outcome : 'error';
            const toolName = e.toolName ? String(e.toolName) : '';
            const rpcMethod = String(e.rpcMethod ?? '');
            const httpMethod = String(e.httpMethod ?? '');
            const reqPath = String(e.path ?? '');
            const methodCell = toolName
              ? `<strong>${escapeHtml(toolName)}</strong> <span style="color:var(--muted)">(${escapeHtml(rpcMethod)})</span>`
              : escapeHtml(rpcMethod || `${httpMethod} ${reqPath}`.trim());
            const detail = String(e.argsSummary || e.note || '—');
            return `<tr>
              <td class="mono">${escapeHtml(String(e.timestamp ?? '').slice(11, 19))}</td>
              <td><span class="pill ${outcomeClass}">${escapeHtml(outcome)}</span></td>
              <td class="mono">${escapeHtml(String(e.statusCode ?? ''))}</td>
              <td class="mono">${escapeHtml(String(e.clientIp ?? ''))}</td>
              <td class="mono">${escapeHtml(String(e.transport ?? ''))}</td>
              <td class="mono">${methodCell}</td>
              <td class="mono" style="max-width:340px;overflow-wrap:anywhere;">${escapeHtml(detail)}</td>
              <td class="mono">${escapeHtml(String(e.durationMs ?? 0))}ms</td>
            </tr>`;
          })
          .join('\n')
      : '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:18px;">No requests recorded yet.</td></tr>';

  return `<div id="${escapeHtml(opts.sectionId)}" class="card section">
      <details class="sec-details" data-section-id="${escapeHtml(opts.sectionId)}"${sectionOpenAttr(opts.collapsedMap, opts.sectionId)}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Audit Log</span>
        </summary>
        <div class="sec-body">
          <div class="controls" style="margin:0 0 12px;">
            <input id="search-${idPrefix}-audit" type="text" aria-label="Search ${idPrefix} audit log" placeholder="Search tool, args, IP..." class="w-auto" style="flex:1;min-width:200px;" />
            <select id="filter-${idPrefix}-outcome" aria-label="Filter outcome" style="width:auto;">
              <option value="all">All outcomes</option>
              <option value="allowed">Allowed</option>
              <option value="denied">Denied (403)</option>
              <option value="policy_blocked">Policy Blocked</option>
              <option value="approval_denied">Approval Denied</option>
              <option value="rate_limited">Rate-limited (429)</option>
              <option value="paused">Paused (503)</option>
              <option value="error">Errors</option>
            </select>
            <a class="btn" href="/api/audit/export?format=jsonl" data-tooltip="Download the audit log as JSON Lines.">Export JSONL</a>
            <a class="btn" href="/api/audit/export?format=csv" data-tooltip="Download the audit log as CSV.">Export CSV</a>
            <button type="button" class="btn" data-action="clear-audit" data-tooltip="Clear all entries from the audit log view.">Clear Log</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Outcome</th>
                  <th>Status</th>
                  <th>Client IP</th>
                  <th>Transport</th>
                  <th>RPC Method / Tool</th>
                  <th>Args / Note</th>
                  <th>Latency</th>
                </tr>
              </thead>
              <tbody id="${idPrefix}-audit-tbody">${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      </details>
    </div>`;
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
 *   publicUrl: string | null,
 *   publicSseUrl: string | null,
 *   localUrl: string,
 *   qrPublicTarget: string,
 *   qrLocalTarget: string,
 *   disabledTools: string[],
 *   auditEntries: Array<Record<string, unknown>>,
 *   refreshSectionIds: string[],
 *   extraActionsJs?: string,
 * }} opts
 * @returns {string}
 */
export function renderServiceClientScript(opts) {
  const activeUrl = opts.publicUrl || opts.localUrl;
  const idJson = JSON.stringify(opts.serviceId).replace(/</g, '\\u003c');
  const labelJson = JSON.stringify(opts.serviceLabel).replace(/</g, '\\u003c');
  const srvJson = JSON.stringify(opts.snippetServerName).replace(/</g, '\\u003c');
  const endpointJson = JSON.stringify(opts.settingsEndpoint).replace(/</g, '\\u003c');
  const urlsJson = JSON.stringify({
    publicMcp: opts.publicUrl,
    publicSse: opts.publicSseUrl,
    localMcp: opts.localUrl,
  }).replace(/</g, '\\u003c');
  const activeUrlJson = JSON.stringify(activeUrl).replace(/</g, '\\u003c');
  const qrPubJson = JSON.stringify(opts.qrPublicTarget).replace(/</g, '\\u003c');
  const qrLocJson = JSON.stringify(opts.qrLocalTarget).replace(/</g, '\\u003c');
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
      const ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'policy_blocked', 'approval_denied', 'rate_limited', 'paused', 'error']);
      const connectorUrls = ${urlsJson};
      const activeConnectUrl = ${activeUrlJson};
      let revealToken = false;
      let qrRevealUntil = 0;
      let qrRevealTimer = null;
      let currentSnippetTab = 'web';
      let saveTimer = null;
      let refreshInFlight = false;
      let refreshPending = false;
      const lastDetailsOpen = Object.create(null);
      document.querySelectorAll('details.sec-details[data-section-id]').forEach((det) => {
        const sid = det.getAttribute('data-section-id');
        if (sid && det instanceof HTMLDetailsElement) lastDetailsOpen[sid] = det.open;
      });

      function maskUrl(u) {
        if (!u) return '';
        return revealToken ? u : u.replace(/(\\/(?:mcp|sse|messages)\\/)([A-Za-z0-9_-]+)/, '$1••••••••••••••••');
      }

      function renderConnector() {
        const pubEl = document.getElementById(SERVICE_ID + '-url-public');
        const sseEl = document.getElementById(SERVICE_ID + '-url-public-sse');
        const locEl = document.getElementById(SERVICE_ID + '-url-local');
        if (pubEl) {
          if (connectorUrls.publicMcp) pubEl.textContent = maskUrl(connectorUrls.publicMcp);
          else pubEl.innerHTML = 'Tunnel inactive (local-only) — <a href="/#sec-tunnel-link">Configure Tunnel</a>';
        }
        if (sseEl) sseEl.textContent = connectorUrls.publicSse ? maskUrl(connectorUrls.publicSse) : '—';
        if (locEl) locEl.textContent = maskUrl(connectorUrls.localMcp);
        const qrImg = document.getElementById(SERVICE_ID + '-qr-img');
        const qrPh = document.getElementById(SERVICE_ID + '-qr-placeholder');
        const hasToken = /\\/(?:mcp|sse)\\/[A-Za-z0-9_-]+$/.test(activeConnectUrl);
        const showQr = !hasToken || revealToken || Date.now() < qrRevealUntil;
        if (qrImg && qrPh) {
          if (!showQr) {
            qrImg.style.display = 'none';
            qrImg.removeAttribute('src');
            qrPh.style.display = 'flex';
          } else {
            qrImg.src = '/api/qr?target=' + encodeURIComponent(connectorUrls.publicMcp ? QR_PUB : QR_LOC) + '&v=' + Date.now();
            qrImg.style.display = 'block';
            qrPh.style.display = 'none';
          }
        }
        renderSnippet();
      }

      function buildSnippet(kind, unmasked) {
        const snippetUrl = unmasked ? activeConnectUrl : maskUrl(activeConnectUrl);
        if (kind === 'desktop') {
          return JSON.stringify({ mcpServers: { [SNIPPET_NAME]: { command: 'npx', args: ['-y', 'mcp-remote', snippetUrl] } } }, null, 2);
        }
        if (kind === 'cursor') {
          return JSON.stringify({ mcpServers: { [SNIPPET_NAME]: { type: 'http', url: snippetUrl } } }, null, 2);
        }
        if (kind === 'curl') {
          return 'curl -s -X POST ' + JSON.stringify(snippetUrl) + ' -H "Content-Type: application/json" -d ' + JSON.stringify('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
        }
        return JSON.stringify({ name: SERVICE_LABEL, url: snippetUrl }, null, 2);
      }

      function renderSnippet() {
        const box = document.getElementById(SERVICE_ID + '-snippet-box');
        if (box) box.textContent = buildSnippet(currentSnippetTab, revealToken);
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
          const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.note, e.clientIp, e.transport].join(' ').toLowerCase();
          return hay.includes(q);
        });
        if (!filtered.length) {
          tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:18px;">No matching requests.</td></tr>';
          return;
        }
        tbody.innerHTML = filtered.slice(0, 150).map((e) => {
          const outcome = String(e.outcome ?? 'error');
          const oc = ALLOWED_OUTCOMES.has(outcome) ? outcome : 'error';
          const toolName = e.toolName ? String(e.toolName) : '';
          const rpcMethod = String(e.rpcMethod ?? '');
          const methodCell = toolName
            ? '<strong>' + escHtml(toolName) + '</strong> <span style="color:var(--muted)">(' + escHtml(rpcMethod) + ')</span>'
            : escHtml(rpcMethod || (String(e.httpMethod ?? '') + ' ' + String(e.path ?? '')).trim());
          return '<tr><td class="mono">' + escHtml(String(e.timestamp ?? '').slice(11, 19)) +
            '</td><td><span class="pill ' + oc + '">' + escHtml(outcome) + '</span></td><td class="mono">' +
            escHtml(e.statusCode ?? '') + '</td><td class="mono">' + escHtml(e.clientIp ?? '') + '</td><td class="mono">' +
            escHtml(e.transport ?? '') + '</td><td class="mono">' + methodCell +
            '</td><td class="mono" style="max-width:340px;overflow-wrap:anywhere;">' + escHtml(e.argsSummary || e.note || '—') +
            '</td><td class="mono">' + escHtml(e.durationMs ?? 0) + 'ms</td></tr>';
        }).join('');
      }

      async function saveSettings(patch) {
        const r = await fetch(SETTINGS_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        });
        if (!r.ok) return;
        await refreshView();
      }

      function collectAutoSavePatch() {
        const patch = {};
        document.querySelectorAll('[data-autosave-key]').forEach((el) => {
          const key = el.getAttribute('data-autosave-key');
          if (!key) return;
          if (el.type === 'checkbox') {
            if (!el.disabled) {
              const invert = el.getAttribute('data-autosave-invert') === 'true';
              patch[key] = invert ? !Boolean(el.checked) : Boolean(el.checked);
            }
          } else if (el.type === 'number') {
            const n = Number(el.value);
            if (Number.isFinite(n)) patch[key] = n;
          } else {
            patch[key] = el.value;
          }
        });
        return patch;
      }

      async function refreshView() {
        if (refreshInFlight) {
          refreshPending = true;
          return;
        }
        refreshInFlight = true;
        try {
          const res = await fetch(window.location.pathname, { cache: 'no-store' });
          if (!res.ok) return;
          const html = await res.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          for (const id of ${sectionsJson}) {
            const nextEl = doc.getElementById(id);
            const curEl = document.getElementById(id);
            if (nextEl && curEl) {
              const active = document.activeElement;
              if (
                active instanceof HTMLInputElement &&
                active.type !== 'checkbox' &&
                curEl.contains(active)
              ) {
                continue;
              }
              const curDet = curEl.querySelector('details');
              const wasOpen = curDet instanceof HTMLDetailsElement ? curDet.open : undefined;
              const nextDet = nextEl.querySelector('details');
              if (nextDet && typeof wasOpen === 'boolean') {
                if (wasOpen) nextDet.setAttribute('open', '');
                else nextDet.removeAttribute('open');
              }
              if (curEl.innerHTML !== nextEl.innerHTML) {
                curEl.innerHTML = nextEl.innerHTML;
              }
            }
          }
        } catch {
          // Ignore transient polling errors.
        } finally {
          refreshInFlight = false;
          if (refreshPending) {
            refreshPending = false;
            void refreshView();
          }
        }
      }

      document.addEventListener('change', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement)) return;
        const action = target.getAttribute('data-action');
        if (action === 'toggle-tool') {
          const tool = target.getAttribute('data-tool');
          if (!tool || !(target instanceof HTMLInputElement)) return;
          if (target.checked) currentDisabledTools.delete(tool);
          else currentDisabledTools.add(tool);
          void saveSettings({ disabledTools: Array.from(currentDisabledTools) });
          return;
        }
        if (target.hasAttribute('data-autosave-key')) {
          clearTimeout(saveTimer);
          void saveSettings(collectAutoSavePatch());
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

      document.getElementById('filter-' + SERVICE_ID + '-outcome')?.addEventListener('change', renderAuditTable);

      document.addEventListener('toggle', (ev) => {
        const det = ev.target;
        if (!(det instanceof HTMLDetailsElement) || !det.classList.contains('sec-details') || !det.isConnected) return;
        const sid = det.getAttribute('data-section-id');
        if (!sid) return;
        if (lastDetailsOpen[sid] === det.open) return;
        lastDetailsOpen[sid] = det.open;
        void fetch('/api/shared/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dashboardCollapsedSections: { [sid]: !det.open } }),
        });
      }, true);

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
            if (capEl) capEl.textContent = 'Scan for ' + SERVICE_LABEL + ' MCP URL';
          }, 30000);
          return;
        }
        if (action === 'toggle-reveal') {
          revealToken = !revealToken;
          renderConnector();
          return;
        }
        if (action === 'rotate-token') {
          const r = await fetch('/api/token/rotate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          if (r.ok) location.reload();
          return;
        }
        if (action === 'select-snippet') {
          currentSnippetTab = btn.getAttribute('data-snippet') || 'web';
          document.querySelectorAll('[data-action="select-snippet"]').forEach((t) => {
            const active = t === btn;
            t.classList.toggle('active', active);
            t.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          renderSnippet();
          return;
        }
        if (action === 'copy-url') {
          const kind = btn.getAttribute('data-url-kind');
          const raw = kind ? connectorUrls[kind] : '';
          if (raw) await navigator.clipboard.writeText(raw);
          return;
        }
        if (action === 'copy-snippet') {
          await navigator.clipboard.writeText(buildSnippet(currentSnippetTab, true));
          return;
        }
        if (action === 'toggle-readonly-btn') {
          const val = btn.getAttribute('data-value') === 'true';
          await saveSettings({ readOnly: val });
          return;
        }
        if (action === 'toggle-service') {
          const sid = btn.getAttribute('data-service');
          const enabled = btn.getAttribute('data-enabled') === 'true';
          await fetch('/api/services/' + encodeURIComponent(sid || '') + '/enable', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled }),
          });
          await refreshView();
          return;
        }
        if (action === 'restart-service') {
          const sid = btn.getAttribute('data-service');
          const mode = btn.getAttribute('data-mode') || 'quick';
          await fetch('/api/services/' + encodeURIComponent(sid || '') + '/restart', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode }),
          });
          await refreshView();
          return;
        }
        if (action === 'clear-audit') {
          auditEntries = [];
          renderAuditTable();
          return;
        }
        if (action === 'dismiss-setup' || action === 'reopen-setup') {
          const dismissed = action === 'dismiss-setup';
          const secSetup = document.getElementById('sec-setup');
          const reopenBtn = document.getElementById('btn-reopen-setup');
          if (secSetup) secSetup.classList.toggle('hidden', dismissed);
          if (reopenBtn) reopenBtn.style.display = dismissed ? '' : 'none';
          await fetch('/api/shared/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dashboardSetupDismissed: dismissed }),
          });
          return;
        }
        if (action === 'setup-step') {
          const stepId = btn.getAttribute('data-step-id');
          const stepVal = btn.getAttribute('data-step-val') || 'done';
          if (!stepId) return;
          await fetch('/api/shared/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dashboardSetupSteps: { [stepId]: stepVal } }),
          });
          await refreshView();
          return;
        }
        ${opts.extraActionsJs ?? ''}
      });

      window.addEventListener('lmcp:state', () => {
        void refreshView();
      });
    })();
  </script>`;
}
