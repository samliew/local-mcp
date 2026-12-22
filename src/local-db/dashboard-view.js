// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local DB` (`/db`).
 *
 * Follows `user:dashboard-and-mcp-app-ui` conventions:
 * - Zero inline `<style>` tags (all styles live in `src/shared/css/common.scss`).
 * - Write-only `type="password"` secret inputs (never echo stored passwords/DSNs).
 * - Listens to `lmcp:db-status` and `lmcp:view-refreshed`, uses `lmcpPostJson` & `lmcpConfirm`.
 */
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderServiceClientScript,
  renderSetupSection,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import { DEFAULT_DB_SETTINGS, mergeDbSettings, resolvePageSetupDismissed } from '../shared/settings-store.js';

/**
 * Renders SSR rows for the Database Connections table.
 *
 * @param {Array<Record<string, unknown>>} connections
 * @returns {string}
 */
function renderDbConnectionRowsHtml(connections) {
  const list = Array.isArray(connections) ? connections : [];
  if (list.length === 0) {
    return `<tr><td colspan="6" class="muted">No database connections configured yet. Add a SQLite, PostgreSQL, or MySQL connection below.</td></tr>`;
  }
  return list
    .map((c) => {
      const id = String(c.id || '');
      const name = String(c.name || id);
      const driver = String(c.driver || 'sqlite');
      const enabled = c.enabled !== false;
      const allowWrites = Boolean(c.allowWrites);
      const target =
        driver === 'sqlite'
          ? String(c.filePath || '')
          : `${String(c.host || '127.0.0.1')}:${Number(c.port || 0)}${c.database ? `/${String(c.database)}` : ''}`;
      const health = /** @type {Record<string, unknown>} */ (c.health || {});
      const lastTestOk = health.lastTestOk;
      const healthPill =
        lastTestOk === true
          ? `<span class="pill ok" title="${escapeHtml(String(health.serverVersion || 'Healthy'))}">Healthy</span>`
          : lastTestOk === false
            ? `<span class="pill err" title="${escapeHtml(String(health.lastError || 'Test failed'))}">Failing</span>`
            : `<span class="pill">Untested</span>`;
      const secretsCfg = /** @type {Record<string, boolean>} */ (c.secretsConfigured || {});
      const hasSecret = Boolean(secretsCfg.password || secretsCfg.connectionString);

      return `<tr>
        <td>
          <div><strong>${escapeHtml(name)}</strong> <span class="mono muted">(${escapeHtml(id)})</span></div>
          <div class="field-desc mono">${escapeHtml(target || '(connectionString secret)')}</div>
        </td>
        <td class="nowrap">
          <span class="pill">${escapeHtml(driver)}</span>
          ${c.ssl ? '<span class="pill info">TLS</span>' : ''}
        </td>
        <td class="nowrap">
          <span class="pill ${enabled ? 'ok' : ''}">${enabled ? 'Enabled' : 'Disabled'}</span>
          <span class="pill ${allowWrites ? 'warn' : 'info'}">${allowWrites ? 'Read + Write (Approval)' : 'Read-Only'}</span>
          ${driver !== 'sqlite' ? `<span class="pill">${hasSecret ? 'Secret Set' : 'No Secret'}</span>` : ''}
        </td>
        <td class="mono nowrap">max ${Number(c.maxRows || 200)} rows / ${Math.round(Number(c.timeoutMs || 10000) / 1000)}s</td>
        <td class="nowrap">${healthPill}</td>
        <td class="text-right nowrap">
          <div class="controls mt-0">
            <button type="button" class="btn" data-action="db-test" data-conn-id="${escapeHtml(id)}">Test</button>
            <button type="button" class="btn" data-action="db-toggle" data-conn-id="${escapeHtml(id)}" data-enabled="${enabled ? 'false' : 'true'}">${enabled ? 'Disable' : 'Enable'}</button>
            ${driver !== 'sqlite' ? `<button type="button" class="btn" data-action="db-secret" data-conn-id="${escapeHtml(id)}">Set Secret</button>` : ''}
            <button type="button" class="btn danger" data-action="db-delete" data-conn-id="${escapeHtml(id)}" data-conn-name="${escapeHtml(name)}">Delete</button>
          </div>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * Renders the client-side interactive script for `/db`.
 *
 * @returns {string}
 */
function renderDbClientScript() {
  return `<script>
(function(){
  function toggleDriverFields() {
    var drvEl = document.getElementById('db-driver');
    if (!drvEl) return;
    var drv = drvEl.value;
    var sq = document.getElementById('db-sqlite-fields');
    var net = document.getElementById('db-net-fields');
    if (sq) sq.classList.toggle('hidden', drv !== 'sqlite');
    if (net) net.classList.toggle('hidden', drv === 'sqlite');
    var portEl = document.getElementById('db-port');
    if (portEl && (!portEl.value || portEl.value === '5432' || portEl.value === '3306')) {
      portEl.value = drv === 'mysql' ? '3306' : '5432';
    }
  }

  document.addEventListener('change', function(e) {
    if (e.target && e.target.id === 'db-driver') toggleDriverFields();
  });

  document.addEventListener('submit', async function(e) {
    if (!e.target || e.target.id !== 'db-add-form') return;
    e.preventDefault();
    var form = e.target;
    var drv = form.querySelector('#db-driver').value;
    var payload = {
      id: form.querySelector('#db-id').value.trim(),
      name: form.querySelector('#db-name').value.trim(),
      driver: drv,
      allowWrites: form.querySelector('#db-allow-writes').checked,
      maxRows: Number(form.querySelector('#db-max-rows').value || 200),
      timeoutMs: Number(form.querySelector('#db-timeout-ms').value || 10000),
      blockedTables: form.querySelector('#db-blocked-tables').value,
      redactedColumns: form.querySelector('#db-redacted-columns').value,
    };
    if (drv === 'sqlite') {
      payload.filePath = form.querySelector('#db-filepath').value.trim();
    } else {
      payload.host = form.querySelector('#db-host').value.trim();
      payload.port = Number(form.querySelector('#db-port').value || (drv === 'mysql' ? 3306 : 5432));
      payload.database = form.querySelector('#db-database').value.trim();
      payload.username = form.querySelector('#db-username').value.trim();
      payload.ssl = form.querySelector('#db-ssl').checked;
      var pw = form.querySelector('#db-password').value;
      var dsn = form.querySelector('#db-dsn').value.trim();
      if (pw || dsn) {
        payload.secrets = {};
        if (pw) payload.secrets.password = pw;
        if (dsn) payload.secrets.connectionString = dsn;
      }
    }
    try {
      await window.lmcpPostJson('/api/db/connections', payload);
      form.reset();
      toggleDriverFields();
      if (window.showToast) window.showToast('Saved database connection', { type: 'success' });
      if (window.refreshView) window.refreshView();
    } catch (err) {
      if (window.showToast) window.showToast('Save failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
    }
  });

  document.addEventListener('click', async function(e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-action^="db-"]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    var id = btn.getAttribute('data-conn-id');
    if (!id) return;
    try {
      if (action === 'db-test') {
        btn.disabled = true;
        var res = await window.lmcpPostJson('/api/db/test', { id: id });
        if (window.showToast) window.showToast('Connected: ' + (res.version || 'OK') + ' (' + (res.latencyMs || 0) + 'ms)', { type: 'success' });
        if (window.refreshView) window.refreshView();
      } else if (action === 'db-toggle') {
        var nextEnabled = btn.getAttribute('data-enabled') === 'true';
        await window.lmcpPostJson('/api/db/toggle', { id: id, enabled: nextEnabled });
        if (window.showToast) window.showToast((nextEnabled ? 'Enabled ' : 'Disabled ') + id, { type: 'success' });
        if (window.refreshView) window.refreshView();
      } else if (action === 'db-secret') {
        var pwVal = window.lmcpPrompt ? await window.lmcpPrompt('Enter new database password for ' + id + ' (leave blank to clear):', '') : null;
        if (pwVal === null) return;
        await window.lmcpPostJson('/api/db/secrets', { id: id, secrets: { password: pwVal } });
        if (window.showToast) window.showToast('Updated secret for ' + id, { type: 'success' });
        if (window.refreshView) window.refreshView();
      } else if (action === 'db-delete') {
        var label = btn.getAttribute('data-conn-name') || id;
        var ok = window.lmcpConfirm ? await window.lmcpConfirm({ title: 'Delete Connection', message: 'Permanently delete database connection "' + label + '"?', confirmLabel: 'Delete', danger: true }) : false;
        if (!ok) return;
        await window.lmcpPostJson('/api/db/delete', { id: id });
        if (window.showToast) window.showToast('Deleted ' + id, { type: 'success' });
        if (window.refreshView) window.refreshView();
      }
    } catch (err) {
      if (window.showToast) window.showToast(err && err.message ? err.message : String(err), { type: 'error' });
    } finally {
      btn.disabled = false;
    }
  });

  window.addEventListener('lmcp:view-refreshed', toggleDriverFields);
  window.addEventListener('lmcp:db-status', function() {
    if (window.refreshView) window.refreshView();
  });
  toggleDriverFields();
})();
</script>`;
}

/**
 * Renders the full `/db` dashboard HTML page.
 *
 * @param {{
 *   status: Record<string, any>,
 *   settings: Record<string, any>,
 *   services?: Array<Record<string, any>>,
 *   tools?: Array<Record<string, any>>,
 *   audit?: Array<Record<string, any>>,
 *   pendingApprovals?: Array<Record<string, any>>,
 *   proxy?: { paused?: boolean },
 * }} data
 * @returns {string}
 */
export function renderDbDashboardView(data) {
  const settings = data.settings || {};
  const dbCfg = mergeDbSettings(settings.services?.db, DEFAULT_DB_SETTINGS);
  const status = data.status || {};
  const dbSvcList = Array.isArray(data.services) ? data.services : [];
  const dbSvc = dbSvcList.find((sv) => sv.id === 'db');
  const dbState = typeof status.state === 'string' ? status.state : dbSvc?.state;
  const isPaused = Boolean(data.proxy?.paused ?? status.paused);
  const connections = Array.isArray(status.connections) ? status.connections : [];
  const dbHasIssue = Boolean(
    dbCfg.enabled &&
    ((dbState && dbState !== 'running') ||
      dbSvc?.lastError ||
      status.lastError ||
      connections.some((c) => c.health?.lastTestOk === false))
  );
  const globalReadOnly = Boolean(settings.readOnlyMode);
  const effectiveReadOnly = Boolean(dbCfg.readOnly || globalReadOnly);
  const collapsed = settings.dashboardCollapsedSections || {};
  const setupDismissed = resolvePageSetupDismissed(settings, 'db');
  const setupStepStates = settings.dashboardSetupSteps || {};
  const tel = /** @type {Record<string, any>} */ (status.telemetry || {});
  const tools = /** @type {Array<{ name: string, category?: string, readOnlyAllowed?: boolean, active?: boolean }>} */ (
    Array.isArray(data.tools) ? data.tools : []
  );
  const disabledTools = Array.isArray(dbCfg.disabledTools) ? dbCfg.disabledTools : [];
  const auditEntries = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(data.audit) ? data.audit : []);

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'db');

  const setupHtml = renderSetupSection({
    pageId: 'db',
    setupDismissed,
    setupSteps: setupStepStates,
    subtitle:
      'Inspect SQLite, PostgreSQL, and MySQL schemas, run bounded read-only queries, and gate writes via ApprovalQueue.',
    steps: [
      {
        id: 'db-enable',
        title: '1. Enable Local DB',
        descriptionHtml: 'Turn on the Local DB service in Overview or the sidebar.',
        autoDone: Boolean(dbCfg.enabled),
      },
      {
        id: 'db-add-conn',
        title: '2. Add a database connection',
        descriptionHtml: 'Register a local SQLite file, PostgreSQL, or MySQL connection (read-only by default).',
        links: [{ href: '#sec-db-connections', label: 'Connections' }],
        autoDone: connections.length > 0,
      },
      {
        id: 'db-test-conn',
        title: '3. Verify connectivity',
        descriptionHtml: 'Click Test on any connection to verify read-only access.',
        autoDone: connections.some((c) => c.health?.lastTestOk === true),
      },
    ],
  });

  const overviewHtml = `
    <details id="sec-db-overview" class="section"${sectionOpenAttr(collapsed, 'sec-db-overview')}>
      <summary class="section-summary"><h2>Overview &amp; Security Posture</h2></summary>
      <div class="section-body">
        <div class="kpi-grid">
          <div class="kpi">
            <div class="kpi-label">Service Status</div>
            <div class="kpi-value"><span class="pill ${dbCfg.enabled ? 'ok' : ''}">${dbCfg.enabled ? 'Running' : 'Stopped'}</span></div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Access Mode</div>
            <div class="kpi-value"><span class="pill ${effectiveReadOnly ? 'warn' : 'info'}">${effectiveReadOnly ? 'Read-Only' : 'Read-First (Approval Writes)'}</span></div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Connections</div>
            <div class="kpi-value">${connections.length} <span class="muted">(${connections.filter((c) => c.enabled).length} enabled)</span></div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Default Limits</div>
            <div class="kpi-value mono">${dbCfg.defaultMaxRows} rows / ${Math.round(dbCfg.defaultTimeoutMs / 1000)}s</div>
          </div>
        </div>
        <div class="controls mt-12">
          <label class="toggle">
            <input type="checkbox" data-autosave-key="services.db.enabled" ${dbCfg.enabled ? 'checked' : ''} />
            <span>Enable Local DB Service</span>
          </label>
          <label class="toggle">
            <input type="checkbox" data-autosave-key="services.db.readOnly" ${effectiveReadOnly ? 'checked' : ''} ${globalReadOnly ? 'disabled title="Controlled by Global Read-Only Mode"' : ''} />
            <span>Read-Only Mode ${globalReadOnly ? '(Global ON)' : ''}</span>
          </label>
          ${renderOpenApiToggleHtml({ serviceId: 'db', enableOpenApi: Boolean(dbCfg.enableOpenApi), openApiUrl: null })}
          <button type="button" class="btn${dbHasIssue ? ' warn' : ''}" data-action="self-repair-service" data-service="db" data-tooltip="Run diagnostics and auto-repair for Local DB connections and service.">Self-Repair</button>
        </div>
      </div>
    </details>`;

  const connectionsHtml = `
    <details id="sec-db-connections" class="section"${sectionOpenAttr(collapsed, 'sec-db-connections')}>
      <summary class="section-summary"><h2>Database Connections (${connections.length})</h2></summary>
      <div class="section-body">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Connection</th>
                <th>Driver</th>
                <th>Policy</th>
                <th>Limits</th>
                <th>Health</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>${renderDbConnectionRowsHtml(connections)}</tbody>
          </table>
        </div>

        <h3 class="mt-16">Add / Update Connection</h3>
        <form id="db-add-form" class="form-grid mt-8">
          <label>
            <span>Connection ID (slug)</span>
            <input id="db-id" type="text" required pattern="[a-z0-9][a-z0-9-]{0,47}" placeholder="analytics-sqlite" />
          </label>
          <label>
            <span>Display Name</span>
            <input id="db-name" type="text" placeholder="Local Analytics DB" />
          </label>
          <label>
            <span>Driver</span>
            <select id="db-driver">
              <option value="sqlite">SQLite (built-in node:sqlite)</option>
              <option value="postgres">PostgreSQL (pg)</option>
              <option value="mysql">MySQL / MariaDB (mysql2)</option>
            </select>
          </label>
          <div id="db-sqlite-fields">
            <label>
              <span>SQLite File Path</span>
              <input id="db-filepath" type="text" placeholder="/path/to/app.db" />
            </label>
          </div>
          <div id="db-net-fields" class="hidden">
            <label>
              <span>Host</span>
              <input id="db-host" type="text" placeholder="127.0.0.1" />
            </label>
            <label>
              <span>Port</span>
              <input id="db-port" type="number" min="1" max="65535" value="5432" />
            </label>
            <label>
              <span>Database</span>
              <input id="db-database" type="text" placeholder="mydb" />
            </label>
            <label>
              <span>Username</span>
              <input id="db-username" type="text" placeholder="readonly_user" />
            </label>
            <label>
              <span>Password (write-only)</span>
              <input id="db-password" type="password" autocomplete="new-password" placeholder="Stored in encrypted vault" />
            </label>
            <label>
              <span>Or Connection String (write-only)</span>
              <input id="db-dsn" type="password" autocomplete="new-password" placeholder="postgres://..." />
            </label>
            <label class="toggle">
              <input id="db-ssl" type="checkbox" />
              <span>Require TLS / SSL</span>
            </label>
          </div>
          <label>
            <span>Max Rows (1–1000)</span>
            <input id="db-max-rows" type="number" min="1" max="1000" value="${dbCfg.defaultMaxRows}" />
          </label>
          <label>
            <span>Timeout (ms)</span>
            <input id="db-timeout-ms" type="number" min="1000" max="30000" value="${dbCfg.defaultTimeoutMs}" />
          </label>
          <label>
            <span>Blocked Tables (comma-separated)</span>
            <input id="db-blocked-tables" type="text" placeholder="users_secrets, audit_tokens" />
          </label>
          <label>
            <span>Redacted Columns (comma-separated)</span>
            <input id="db-redacted-columns" type="text" placeholder="password_hash, api_key, ssn" />
          </label>
          <label class="toggle">
            <input id="db-allow-writes" type="checkbox" />
            <span>Allow Approval-Gated Writes (db_execute)</span>
          </label>
          <div class="controls">
            <button type="submit" class="btn primary">Save Connection</button>
          </div>
        </form>
      </div>
    </details>`;

  const toolsHtml = `
    <details id="sec-db-tools" class="section"${sectionOpenAttr(collapsed, 'sec-db-tools')}>
      <summary class="section-summary"><h2>MCP Tools</h2></summary>
      <div class="section-body">
        ${renderToolTogglesHtml(tools, disabledTools, effectiveReadOnly)}
      </div>
    </details>`;

  const telemetryHtml = renderTelemetrySection({
    sectionId: 'sec-db-telemetry',
    collapsedMap: collapsed,
    totalRequests: tel.totalRequests ?? 0,
    sampleCount: tel.sampleCount ?? 0,
    p50Ms: tel.p50Ms ?? 0,
    p95Ms: tel.p95Ms ?? 0,
    metrics: [
      { label: 'Queries', value: tel.queries ?? 0 },
      { label: 'Writes', value: tel.writes ?? 0 },
      { label: 'Exports', value: tel.exports ?? 0 },
      { label: 'Writes Blocked', value: tel.writesBlocked ?? 0 },
    ],
    topTools: tel.topTools,
  });

  const auditHtml = renderAuditSection({
    serviceId: 'db',
    sectionId: 'sec-db-audit',
    collapsedMap: collapsed,
    auditEntries,
    clearBtnId: 'btn-clear-db-audit',
  });

  const bodyHtml = `
    ${setupHtml}
    ${overviewHtml}
    ${connectionsHtml}
    ${toolsHtml}
    ${telemetryHtml}
    ${auditHtml}
  `;

  const scriptHtml = renderServiceClientScript({
    serviceId: 'db',
    serviceLabel: 'Local DB',
    snippetServerName: 'local-db',
    settingsEndpoint: '/api/db/settings',
    disabledTools,
    auditEntries,
    refreshSectionIds: [
      'sec-setup',
      'sec-db-overview',
      'sec-db-connections',
      'sec-db-tools',
      'sec-db-telemetry',
      'sec-db-audit',
    ],
  });

  return renderDashboardShell({
    title: 'Local DB',
    activeId: 'db',
    navItems: buildServiceNavItems(/** @type {any[]} */ (data.services ?? []), isPaused),
    topbarActionsHtml,
    bodyHtml,
    scriptHtml: `${scriptHtml}\n${renderDbClientScript()}`,
    paused: isPaused,
  });
}
