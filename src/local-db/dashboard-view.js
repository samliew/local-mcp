// @ts-check
/**
 * Loopback / LAN operator dashboard view for `Local DB` (`/db`).
 *
 * Follows `user:dashboard-and-mcp-app-ui` conventions:
 * - Zero inline `<style>` tags (all styles live in `src/shared/css/common.scss`).
 * - Write-only `type="password"` secret inputs (never echo stored passwords/DSNs).
 * - Uses shared `renderDashboardShell`, `renderSetupSection`, `renderTelemetrySection`,
 *   `renderOpenApiToggleHtml`, `renderToolTogglesHtml`, `renderExtraToolsCardHtml`,
 *   `renderAuditSection`, `renderServiceClientScript`, `lmcpConfirm`, and `lmcpPostJson`.
 */
import { ICONS } from '../shared/dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderFormModalHtml,
  renderOpenApiToggleHtml,
  renderToolsetProfileControlHtml,
  renderReopenSetupButton,
  renderSecurityPostureCardHtml,
  renderServiceClientScript,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
  renderTelemetrySparklineHtml,
} from '../shared/service-dashboard-helpers.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';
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
    return renderEmptyTableRowHtml(
      6,
      'No database connections configured yet. Click + Add Connection above to register a SQLite, DuckDB, PostgreSQL, MySQL, or Redis connection.'
    );
  }
  return list
    .map((c) => {
      const id = String(c.id || '');
      const name = String(c.name || id);
      const driver = String(c.driver || 'sqlite');
      const enabled = c.enabled !== false;
      const allowWrites = Boolean(c.allowWrites);
      const isFileDriver = driver === 'sqlite' || driver === 'duckdb';
      const target = isFileDriver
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
        <td class="col-name">
          <div><strong>${escapeHtml(name)}</strong> <span class="mono muted">${escapeHtml(id)}</span></div>
          <div class="meta mono mono-path">${escapeHtml(target || '(connectionString secret)')}</div>
        </td>
        <td class="nowrap">
          <div class="chip-wrap">
            <span class="pill" data-tooltip="Database driver">${escapeHtml(driver)}</span>
            ${c.ssl ? '<span class="pill info" data-tooltip="Encrypted TLS connection enabled.">TLS</span>' : ''}
          </div>
        </td>
        <td class="col-badges">
          <div class="chip-wrap">
            <span class="pill ${enabled ? 'ok' : ''}" data-conn-status="${escapeHtml(id)}" data-tooltip="${enabled ? 'Connection is enabled and available to tools.' : 'Connection is disabled and hidden from tools.'}">${enabled ? 'Enabled' : 'Disabled'}</span>
            <span class="pill ${allowWrites ? 'warn' : 'info'}" data-tooltip="${allowWrites ? 'Read and write queries allowed; writes require interactive approval.' : 'Only read-only queries are permitted on this database.'}">${allowWrites ? 'Read + Write (Approval)' : 'Read-Only'}</span>
            <span class="pill ${c.allowRemoteMcp ? 'ok' : ''}" data-tooltip="${c.allowRemoteMcp ? 'Accessible to remote AI clients via tunnel or LAN.' : 'Restricted to local loopback AI clients only.'}">${c.allowRemoteMcp ? 'Remote AI' : 'Local-only'}</span>
            ${!isFileDriver ? `<span class="pill" data-tooltip="${hasSecret ? 'Password or connection string is stored in the keyring.' : 'No password or connection string is currently stored.'}">${hasSecret ? 'Secret Set' : 'No Secret'}</span>` : ''}
          </div>
        </td>
        <td class="mono nowrap">max ${Number(c.maxRows || 200)} rows / ${Math.round(Number(c.timeoutMs || 10000) / 1000)}s</td>
        <td class="nowrap">${healthPill}</td>
        <td class="text-right nowrap">
          <div class="row-actions">
            <button type="button" class="btn btn-icon" data-action="db-test" data-conn-id="${escapeHtml(id)}" aria-label="Test ${escapeHtml(name)}" data-tooltip="Run a read-only connectivity check.">${ICONS.zap}</button>
            <button type="button" class="btn btn-icon" data-action="db-edit" data-conn-id="${escapeHtml(id)}" aria-label="Edit ${escapeHtml(name)}" data-tooltip="Load this connection into the editor.">${ICONS.pencil}</button>
            <button type="button" class="btn btn-icon${enabled ? ' btn-danger-hover' : ''}" data-action="db-toggle" data-conn-id="${escapeHtml(id)}" data-conn-name="${escapeHtml(name)}" data-enabled="${enabled ? 'false' : 'true'}" aria-pressed="${enabled ? 'true' : 'false'}" aria-label="${enabled ? 'Disable' : 'Enable'} ${escapeHtml(name)}" data-tooltip="${enabled ? 'Disable connection' : 'Enable connection'}">${ICONS.power}</button>
            ${!isFileDriver ? `<button type="button" class="btn btn-icon" data-action="db-secret" data-conn-id="${escapeHtml(id)}" aria-label="Set Secret for ${escapeHtml(name)}" data-tooltip="Set Secret — Update write-only password or connection string.">${ICONS.key}</button>` : ''}
            <button type="button" class="btn btn-icon btn-danger-hover" data-action="db-delete" data-conn-id="${escapeHtml(id)}" data-conn-name="${escapeHtml(name)}" aria-label="Delete ${escapeHtml(name)}" data-tooltip="Delete connection">${ICONS.trash}</button>
          </div>
        </td>
      </tr>`;
    })
    .join('\n');
}

/**
 * Renders the client-side form/widget helpers for Local DB (driver toggles, edit/reset, SSE refresh).
 *
 * @param {{ defaultMaxRows: number, defaultTimeoutMs: number }} defaults
 * @returns {string}
 */
function renderDbWidgetsScript(defaults) {
  const defaultsJson = JSON.stringify(defaults).replace(/</g, '\\u003c');
  return `<script>
    (() => {
      const DB_DEFAULTS = ${defaultsJson};

      function readPageMeta() {
        const el = document.getElementById('db-page-meta');
        if (!el || !el.textContent) return { connections: [] };
        try {
          const parsed = JSON.parse(el.textContent);
          return parsed && typeof parsed === 'object' ? parsed : { connections: [] };
        } catch {
          return { connections: [] };
        }
      }

      function setVal(id, value) {
        const el = document.getElementById(id);
        if (el && 'value' in el) el.value = value == null ? '' : String(value);
      }

      function setChecked(id, checked) {
        const el = document.getElementById(id);
        if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = Boolean(checked);
      }

      function setModalError(errorElId, msg) {
        if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(errorElId, msg);
      }

      function clearSecretFields(includeId = true) {
        if (includeId) setVal('db-secret-id', '');
        setVal('db-secret-password', '');
        setVal('db-secret-dsn', '');
        setModalError('db-secrets-error', '');
      }

      function clearEditorSecrets() {
        setVal('db-password', '');
        setVal('db-dsn', '');
      }

      function toggleDriverFields() {
        const drvEl = document.getElementById('db-driver');
        if (!(drvEl instanceof HTMLSelectElement)) return;
        const drv = drvEl.value;
        const isFile = drv === 'sqlite' || drv === 'duckdb';
        const sq = document.getElementById('db-sqlite-fields');
        const duck = document.getElementById('db-duckdb-fields');
        const redis = document.getElementById('db-redis-fields');
        const net = document.getElementById('db-net-fields');
        if (sq) sq.classList.toggle('hidden', !isFile);
        if (duck) duck.classList.toggle('hidden', drv !== 'duckdb');
        if (redis) redis.classList.toggle('hidden', drv !== 'redis');
        if (net) net.classList.toggle('hidden', isFile);
        const portEl = document.getElementById('db-port');
        if (portEl instanceof HTMLInputElement && (!portEl.value || portEl.value === '5432' || portEl.value === '3306' || portEl.value === '6379')) {
          portEl.value = drv === 'mysql' ? '3306' : drv === 'redis' ? '6379' : '5432';
        }
      }

      function resetForm() {
        const idEl = document.getElementById('db-id');
        if (idEl instanceof HTMLInputElement) {
          idEl.disabled = false;
          idEl.removeAttribute('title');
        }
        setVal('db-id', '');
        setVal('db-name', '');
        setVal('db-driver', 'sqlite');
        setVal('db-filepath', '');
        setVal('db-host', '');
        setVal('db-port', '5432');
        setVal('db-database', '');
        setVal('db-username', '');
        clearEditorSecrets();
        clearSecretFields(true);
        setChecked('db-ssl', false);
        setVal('db-max-rows', DB_DEFAULTS.defaultMaxRows);
        setVal('db-timeout-ms', DB_DEFAULTS.defaultTimeoutMs);
        setVal('db-blocked-tables', '');
        setVal('db-blocked-key-prefixes', '');
        setChecked('db-allow-mounted-files', false);
        setVal('db-redacted-columns', '');
        setChecked('db-allow-writes', false);
        setChecked('db-allow-remote', false);
        setModalError('db-editor-error', '');
        toggleDriverFields();
      }

      function populateById(connId) {
        const meta = readPageMeta();
        const c = (Array.isArray(meta.connections) ? meta.connections : []).find((item) => item && item.id === connId);
        if (!c) {
          resetForm();
          return;
        }
        const drv = c.driver || 'sqlite';
        const idEl = document.getElementById('db-id');
        if (idEl instanceof HTMLInputElement) {
          idEl.disabled = true;
          idEl.setAttribute('title', 'Connection ID cannot be changed after creation.');
        }
        setVal('db-id', c.id || '');
        setVal('db-name', c.name || '');
        setVal('db-driver', drv);
        setVal('db-filepath', c.filePath || '');
        setVal('db-host', c.host || '');
        setVal('db-port', c.port || (drv === 'mysql' ? 3306 : drv === 'redis' ? 6379 : 5432));
        setVal('db-database', c.database || '');
        setVal('db-username', c.username || '');
        clearEditorSecrets();
        setChecked('db-ssl', Boolean(c.ssl));
        setVal('db-max-rows', c.maxRows || DB_DEFAULTS.defaultMaxRows);
        setVal('db-timeout-ms', c.timeoutMs || DB_DEFAULTS.defaultTimeoutMs);
        setVal('db-blocked-tables', Array.isArray(c.blockedTables) ? c.blockedTables.join(', ') : '');
        setVal('db-blocked-key-prefixes', Array.isArray(c.blockedKeyPrefixes) ? c.blockedKeyPrefixes.join(', ') : '');
        setChecked('db-allow-mounted-files', Boolean(c.allowMountedFiles));
        setVal('db-redacted-columns', Array.isArray(c.redactedColumns) ? c.redactedColumns.join(', ') : '');
        setChecked('db-allow-writes', Boolean(c.allowWrites));
        setChecked('db-allow-remote', Boolean(c.allowRemoteMcp));
        clearSecretFields(true);
        setVal('db-secret-id', c.id || '');
        setModalError('db-editor-error', '');
        toggleDriverFields();
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('db-editor-modal');
        const editor = document.getElementById('db-editor-panel');
        if (editor && typeof editor.scrollIntoView === 'function') {
          editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }

      function focusSecretEditor(connId) {
        clearSecretFields(true);
        setVal('db-secret-id', connId || '');
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('db-secrets-modal');
        const panel = document.getElementById('db-secrets-panel');
        if (panel && typeof panel.scrollIntoView === 'function') {
          panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        const pw = document.getElementById('db-secret-password');
        if (pw instanceof HTMLElement) pw.focus();
      }

      const dbBound = new WeakSet();
      const dbCloseBound = new WeakSet();
      function bindFormListeners() {
        const drvEl = document.getElementById('db-driver');
        if (drvEl && !dbBound.has(drvEl)) {
          dbBound.add(drvEl);
          drvEl.addEventListener('change', toggleDriverFields);
        }
        const editorModal = document.getElementById('db-editor-modal');
        if (editorModal && !dbCloseBound.has(editorModal)) {
          dbCloseBound.add(editorModal);
          editorModal.addEventListener('close', () => {
            clearEditorSecrets();
            setModalError('db-editor-error', '');
          });
        }
        const secretsModal = document.getElementById('db-secrets-modal');
        if (secretsModal && !dbCloseBound.has(secretsModal)) {
          dbCloseBound.add(secretsModal);
          secretsModal.addEventListener('close', () => {
            clearSecretFields(true);
          });
        }
        toggleDriverFields();
      }

      const handleDbModalInputClear = (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement) || !target.closest) return;
        if (target.closest('#db-editor-modal')) setModalError('db-editor-error', '');
        if (target.closest('#db-secrets-modal')) setModalError('db-secrets-error', '');
      };
      document.addEventListener('input', handleDbModalInputClear);
      document.addEventListener('change', handleDbModalInputClear);

      window.lmcpDbHelpers = { toggleDriverFields, resetForm, populateById, focusSecretEditor, clearSecretFields, setModalError };
      window.addEventListener('lmcp:view-refreshed', bindFormListeners);
      window.addEventListener('lmcp:db-status', () => {
        window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
      });
      bindFormListeners();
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
 *   extraTools?: Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }>,
 *   audit?: Array<Record<string, any>>,
 *   pendingApprovals?: Array<Record<string, any>>,
 *   urls?: { openApiUrl?: string | null },
 *   proxy?: { paused?: boolean },
 *   paused?: boolean,
 *   enabled?: boolean,
 *   state?: string,
 *   readOnly?: boolean,
 *   globalReadOnly?: boolean,
 *   enableOpenApi?: boolean,
 *   disabledTools?: string[],
 *   collapsedSections?: Record<string, boolean>,
 *   advancedMode?: boolean,
 * }} data
 * @returns {string}
 */
export function renderDbDashboardView(data) {
  const settings = data.settings || {};
  const dbCfg = mergeDbSettings(settings.services?.db, DEFAULT_DB_SETTINGS);
  const status = data.status || {};
  const dbSvcList = Array.isArray(data.services) ? data.services : [];
  const dbSvc = dbSvcList.find((sv) => sv.id === 'db');
  const svcEnabled = typeof data.enabled === 'boolean' ? data.enabled : Boolean(dbCfg.enabled);
  const dbState =
    typeof data.state === 'string'
      ? data.state
      : typeof status.state === 'string'
        ? status.state
        : typeof dbSvc?.state === 'string'
          ? dbSvc.state
          : svcEnabled
            ? 'running'
            : 'stopped';
  const isPaused = Boolean(data.paused ?? data.proxy?.paused ?? status.paused);
  const svcStatusText = isPaused
    ? 'STOPPED'
    : !svcEnabled
      ? 'DISABLED'
      : dbState === 'running'
        ? 'RUNNING'
        : String(dbState).toUpperCase();
  const connections = Array.isArray(status.connections) ? status.connections : [];
  const enabledCount = connections.filter((c) => c.enabled !== false).length;
  const healthyCount = connections.filter((c) => c.health?.lastTestOk === true).length;
  const failingCount = connections.filter((c) => c.health?.lastTestOk === false).length;
  const dbHasIssue = Boolean(
    svcEnabled && (dbState !== 'running' || dbSvc?.lastError || status.lastError || failingCount > 0)
  );
  const globalReadOnly = Boolean(data.globalReadOnly ?? settings.readOnlyMode);
  const serviceReadOnly = Boolean(dbCfg.readOnly);
  const effectiveReadOnly = Boolean(data.readOnly || serviceReadOnly || globalReadOnly);
  const enableOpenApi = Boolean(data.enableOpenApi ?? dbCfg.enableOpenApi);
  const openApiUrl =
    data.urls && typeof data.urls === 'object' && typeof data.urls.openApiUrl === 'string'
      ? data.urls.openApiUrl
      : null;
  const collapsed = data.collapsedSections ?? settings.dashboardCollapsedSections ?? {};
  const setupDismissed = resolvePageSetupDismissed(settings, 'db');
  const setupStepStates = settings.dashboardSetupSteps || {};
  const tel = /** @type {Record<string, any>} */ (status.telemetry || {});
  const tools = /** @type {Array<{ name: string, category?: string, readOnlyAllowed?: boolean, active?: boolean }>} */ (
    Array.isArray(data.tools) ? data.tools : []
  );
  const disabledTools = Array.isArray(data.disabledTools)
    ? data.disabledTools
    : Array.isArray(dbCfg.disabledTools)
      ? dbCfg.disabledTools
      : [];
  const availableCount = tools.filter((t) => t.active !== false).length;
  const auditEntries = /** @type {Array<Record<string, unknown>>} */ (Array.isArray(data.audit) ? data.audit : []);
  const pageMetaJson = JSON.stringify({ connections }).replace(/</g, '\\u003c');

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'db');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'db',
      setupDismissed,
      setupSteps: setupStepStates,
      subtitle:
        'Inspect SQLite, DuckDB, PostgreSQL, MySQL, and Redis schemas, run bounded read-only queries, and require approval for writes.',
      steps: [
        {
          id: 'db-enable',
          title: '1. Enable Local DB',
          descriptionHtml: 'Turn on the Local DB service in Overview below when you are ready to inspect databases.',
          autoDone: svcEnabled,
        },
        {
          id: 'db-add-conn',
          title: '2. Add a database connection',
          descriptionHtml:
            'Register a local SQLite/DuckDB file, PostgreSQL, MySQL, or Redis connection (read-only by default).',
          links: [{ href: '#sec-db-connections', label: 'Connections' }],
          autoDone: connections.length > 0,
        },
        {
          id: 'db-test-conn',
          title: '3. Verify connectivity',
          descriptionHtml: 'Click Test on any connection to verify read-only access.',
          autoDone: healthyCount > 0,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-db-overview"${sectionOpenAttr(collapsed, 'sec-db-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveReadOnly,
              serviceReadOnly,
              globalReadOnly,
              detailText: `Changes require approval • Tools: ${availableCount} • Limit: ${dbCfg.defaultMaxRows} rows / ${Math.round(dbCfg.defaultTimeoutMs / 1000)}s`,
              toggleTooltip: 'Toggle Read-Only mode for Local DB (blocks SQL writes).',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'db',
              serviceLabel: 'Local DB',
              statusLabel: svcStatusText,
              statusClass: svcStatusText === 'RUNNING' ? 'status-ok' : svcStatusText === 'DISABLED' ? '' : 'status-err',
              running: svcStatusText === 'RUNNING',
              enabled: svcEnabled,
              hasIssue: dbHasIssue,
              reloadTooltip: 'Reload Local DB service without restarting the daemon.',
              restartTooltip: 'Fully stop and restart the Local DB service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local DB connections and service.',
            })}
            <div class="card overview-card">
              <h2>Connections</h2>
              <div class="metric">${enabledCount} / ${connections.length}</div>
              <div class="meta">Healthy: ${healthyCount} • Failing: ${failingCount}</div>
              <div class="controls">
                <a class="btn" href="#sec-db-connections">Connections</a>
              </div>
            </div>
            ${renderExtraToolsCardHtml(data.extraTools)}
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-db-telemetry',
      collapsedMap: collapsed,
      totalRequests: tel.totalRequests ?? 0,
      sampleCount: tel.sampleCount ?? 0,
      p50Ms: tel.p50Ms ?? 0,
      p95Ms: tel.p95Ms ?? 0,
      metrics: [
        { label: 'Queries', value: tel.queriesRun ?? 0 },
        { label: 'Writes', value: tel.writesExecuted ?? 0 },
        { label: 'Exports', value: tel.exportsRun ?? 0 },
        { label: 'Writes Blocked', value: tel.writesBlocked ?? 0 },
        { label: 'Approvals Requested', value: tel.approvalsRequested ?? 0 },
      ],
      topTools: tel.topTools,
    })}
    ${renderTelemetrySparklineHtml({
      id: 'db-query-latency',
      title: 'Query Latency',
      unit: ' ms',
      values: (Array.isArray(data.audit) ? data.audit : [])
        .map((a) => Number(/** @type {any} */ (a)?.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

    <div id="sec-db-connections" class="card section">
      <details class="sec-details" data-section-id="sec-db-connections"${sectionOpenAttr(collapsed, 'sec-db-connections')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Database Connections (${connections.length})</span>
        </summary>
        <div class="sec-body">
          <script id="db-page-meta" type="application/json">${pageMetaJson}</script>
          <div class="controls mb-10">
            <button type="button" class="btn primary btn-sm" data-action="db-open-new">+ Add Connection</button>
            <button type="button" class="btn btn-sm" data-lmcp-modal-open="db-secrets-modal">Update Credentials…</button>
          </div>
          <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Configured Database Connections">
            <table aria-label="Configured database connections">
              <thead>
                <tr>
                  <th scope="col" class="col-name">Connection</th>
                  <th scope="col" class="nowrap">Driver</th>
                  <th scope="col" class="col-badges">Policy</th>
                  <th scope="col" class="col-md">Limits</th>
                  <th scope="col" class="nowrap">Health</th>
                  <th scope="col" class="text-right nowrap">Actions</th>
                </tr>
              </thead>
              <tbody>${renderDbConnectionRowsHtml(connections)}</tbody>
            </table>
          </div>

          ${renderFormModalHtml({
            errorId: 'db-editor-error',
            id: 'db-editor-modal',
            title: 'Add / Edit Database Connection',
            subtitle: 'Configure driver, read/write policy, row limits, and column redaction rules.',
            size: 'lg',
            bodyHtml: `<div id="db-editor-panel">
            <div class="controls mb-8">
              <button type="button" class="btn btn-sm" data-action="db-form-reset">Reset Form</button>
            </div>
            <div class="row mt-10">
              <div class="field">
                <label for="db-id">Connection ID (slug) *</label>
                <input id="db-id" type="text" required data-no-autosave="true" pattern="[a-z0-9][a-z0-9-]{0,47}" placeholder="analytics-sqlite" />
              </div>
              <div class="field">
                <label for="db-name">Display Name *</label>
                <input id="db-name" type="text" required data-no-autosave="true" placeholder="Local Analytics DB" />
              </div>
              <div class="field">
                <label for="db-driver">Driver</label>
                <select id="db-driver" data-no-autosave="true">
                  <option value="sqlite">SQLite (local file, built-in)</option>
                  <option value="duckdb">DuckDB (local analytics file)</option>
                  <option value="postgres">PostgreSQL</option>
                  <option value="mysql">MySQL / MariaDB</option>
                  <option value="redis">Redis</option>
                </select>
              </div>
            </div>

            <div id="db-sqlite-fields" class="row mt-10">
              <div class="field">
                <label for="db-filepath">Database File Path (.db / .sqlite / .duckdb)</label>
                <input id="db-filepath" type="text" data-no-autosave="true" placeholder="/path/to/app.db" />
              </div>
            </div>

            <div id="db-duckdb-fields" class="row mt-10 hidden">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="db-allow-mounted-files">
                      <span class="toggle-title">Allow Mounted Parquet / CSV / JSON Files</span>
                      <span class="switch"><input id="db-allow-mounted-files" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Permits static single-quoted read_parquet / read_csv_auto / read_json_auto paths inside Local Folder mounts.</div>
                  </div>
                </div>
              </div>
            </div>

            <div id="db-redis-fields" class="row mt-10 hidden">
              <div class="field">
                <label for="db-blocked-key-prefixes">Blocked Key Prefixes (comma-separated)</label>
                <input id="db-blocked-key-prefixes" type="text" data-no-autosave="true" placeholder="session:, secret:, auth:" />
              </div>
            </div>

            <div id="db-net-fields" class="hidden">
              <div class="row mt-10">
                <div class="field">
                  <label for="db-host">Host</label>
                  <input id="db-host" type="text" data-no-autosave="true" placeholder="127.0.0.1" />
                </div>
                <div class="field">
                  <label for="db-port">Port</label>
                  <input id="db-port" type="number" min="1" max="65535" data-no-autosave="true" value="5432" />
                </div>
                <div class="field">
                  <label for="db-database">Database</label>
                  <input id="db-database" type="text" data-no-autosave="true" placeholder="mydb" />
                </div>
                <div class="field">
                  <label for="db-username">Username</label>
                  <input id="db-username" type="text" data-no-autosave="true" placeholder="readonly_user" />
                </div>
              </div>
              <div class="row mt-10">
                <div class="field">
                  <label for="db-password">Password (write-only)</label>
                  <input id="db-password" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="Stored in encrypted vault" />
                </div>
                <div class="field">
                  <label for="db-dsn">Or Connection String (write-only)</label>
                  <input id="db-dsn" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="postgres://..." />
                </div>
                <div class="field">
                  <div class="toggle-list">
                    <div class="toggle-field">
                      <label class="toggle-row" for="db-ssl">
                        <span class="toggle-title">Require TLS / SSL</span>
                        <span class="switch"><input id="db-ssl" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                      </label>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div class="row mt-10">
              <div class="field">
                <label for="db-max-rows">Max Rows (1–1000)</label>
                <input id="db-max-rows" type="number" min="1" max="1000" data-no-autosave="true" value="${dbCfg.defaultMaxRows}" />
              </div>
              <div class="field">
                <label for="db-timeout-ms">Timeout (ms)</label>
                <input id="db-timeout-ms" type="number" min="1000" max="30000" data-no-autosave="true" value="${dbCfg.defaultTimeoutMs}" />
              </div>
              <div class="field">
                <label for="db-blocked-tables">Blocked Tables (comma-separated)</label>
                <input id="db-blocked-tables" type="text" data-no-autosave="true" placeholder="users_secrets, audit_tokens" />
              </div>
              <div class="field">
                <label for="db-redacted-columns">Redacted Columns (comma-separated)</label>
                <input id="db-redacted-columns" type="text" data-no-autosave="true" placeholder="password_hash, api_key, ssn" />
              </div>
            </div>

            <div class="row mt-10">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="db-allow-writes">
                      <span class="toggle-title">Allow Approval-Gated Writes</span>
                      <span class="switch"><input id="db-allow-writes" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                    </label>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="db-allow-remote">
                      <span class="toggle-title">Allow Remote AI clients (Tailscale / Cloudflare Tunnel)</span>
                      <span class="switch"><input id="db-allow-remote" type="checkbox" role="switch" data-no-autosave="true" aria-label="Allow remote AI clients for this database" /><span class="slider"></span></span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="db-save">Save Connection</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}

          ${renderFormModalHtml({
            errorId: 'db-secrets-error',
            id: 'db-secrets-modal',
            title: 'Credentials & Secrets',
            subtitle:
              'Update stored credentials for PostgreSQL, MySQL, or Redis. Values are write-only and never displayed.',
            size: 'md',
            bodyHtml: `<div id="db-secrets-panel">
            <div class="row">
              <div class="field">
                <label for="db-secret-id">Connection ID *</label>
                <input id="db-secret-id" type="text" required pattern="[a-z0-9][a-z0-9-]{0,47}" autocomplete="off" data-no-autosave="true" placeholder="e.g. prod-replica" />
              </div>
              <div class="field">
                <label for="db-secret-password">Password (write-only)</label>
                <input id="db-secret-password" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
              <div class="field">
                <label for="db-secret-dsn">Connection String (write-only)</label>
                <input id="db-secret-dsn" type="password" autocomplete="new-password" data-no-autosave="true" placeholder="Leave blank to keep existing" />
              </div>
            </div>
          </div>`,
            footerHtml: `<button type="button" class="btn primary" data-action="db-save-secrets">Save Credentials</button>
              <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>`,
          })}
        </div>
      </details>
    </div>

    <div id="sec-db-security" class="card section">
      <details class="sec-details" data-section-id="sec-db-security"${sectionOpenAttr(collapsed, 'sec-db-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-db-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    <span class="switch"><input id="set-db-readonly" type="checkbox" role="switch" data-autosave-key="readOnly" ${effectiveReadOnly ? 'checked' : ''}${globalReadOnly ? ' disabled title="Locked ON by Global Read-Only on the Shared Dashboard."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">${globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks SQL write tools across all database connections while keeping schema inspection and bounded SELECT queries available.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <label for="set-db-max-rows">Default Max Rows (1–1000)</label>
              <input id="set-db-max-rows" type="number" min="1" max="1000" data-autosave-key="defaultMaxRows" value="${dbCfg.defaultMaxRows}" />
              <label for="set-db-timeout-ms" class="mt-10">Default Timeout (ms)</label>
              <input id="set-db-timeout-ms" type="number" min="1000" max="30000" data-autosave-key="defaultTimeoutMs" value="${dbCfg.defaultTimeoutMs}" />
            </div>
          </div>
          ${renderOpenApiToggleHtml({ serviceId: 'db', enableOpenApi, openApiUrl })}
          ${renderToolsetProfileControlHtml({ serviceId: 'db', currentProfile: /** @type {any} */ (data).toolsetProfile || /** @type {any} */ (data.settings)?.services?.db?.toolsetProfile, disabled: effectiveReadOnly })}
          ${renderToolTogglesHtml(
            tools,
            disabledTools,
            effectiveReadOnly,
            [],
            [
              { key: 'read', label: 'Read' },
              { key: 'write', label: 'Write' },
            ],
            { globalReadOnly: Boolean(globalReadOnly), descriptions: TOOL_LAYMAN_DESCRIPTIONS }
          )}
        </div>
      </details>
    </div>

    ${renderAuditSection({
      serviceId: 'db',
      sectionId: 'sec-db-audit',
      collapsedMap: collapsed,
      auditEntries,
      clearBtnId: 'btn-clear-db-audit',
    })}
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
      'sec-overview',
      'sec-db-telemetry',
      'sec-db-connections',
      'sec-db-security',
      'sec-db-audit',
    ],
    extraActionsJs: `
      if (action === 'db-open-new') {
        if (window.lmcpDbHelpers) window.lmcpDbHelpers.resetForm();
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog('db-editor-modal');
        return;
      }
      if (action === 'db-form-reset') {
        if (window.lmcpDbHelpers) window.lmcpDbHelpers.resetForm();
        return;
      }
      if (action === 'db-edit') {
        const cid = btn.getAttribute('data-conn-id') || '';
        if (window.lmcpDbHelpers) {
          window.lmcpDbHelpers.populateById(cid);
        } else if (typeof window.lmcpOpenDialog === 'function') {
          window.lmcpOpenDialog('db-editor-modal');
        }
        return;
      }
      if (action === 'db-secret') {
        const cid = btn.getAttribute('data-conn-id') || '';
        if (window.lmcpDbHelpers) {
          window.lmcpDbHelpers.focusSecretEditor(cid);
        } else if (typeof window.lmcpOpenDialog === 'function') {
          window.lmcpOpenDialog('db-secrets-modal');
        }
        return;
      }
      if (action === 'db-save') {
        const val = (id) => {
          const el = document.getElementById(id);
          return el && 'value' in el ? String(el.value).trim() : '';
        };
        const chk = (id) => {
          const el = document.getElementById(id);
          return Boolean(el && 'checked' in el && el.checked);
        };
        const setErr = (msg, focusId) => {
          if (window.lmcpDbHelpers && window.lmcpDbHelpers.setModalError) {
            window.lmcpDbHelpers.setModalError('db-editor-error', msg);
          }
          if (focusId) {
            const fel = document.getElementById(focusId);
            if (fel instanceof HTMLElement) fel.focus();
          }
          if (msg) window.showToast(msg, { type: 'error' });
        };
        setErr('');
        const slugRe = /^[a-z0-9][a-z0-9-]{0,47}$/;
        const connId = val('db-id').toLowerCase();
        const connName = val('db-name');
        if (!connId || !slugRe.test(connId)) {
          setErr('Connection ID must start with a letter or digit and use only lowercase letters, digits, or hyphens (max 48 chars).', 'db-id');
          return;
        }
        if (!connName) {
          setErr('Display Name is required.', 'db-name');
          return;
        }
        const drv = val('db-driver') || 'sqlite';
        const maxRowsRaw = val('db-max-rows');
        const maxRows = maxRowsRaw === '' ? ${dbCfg.defaultMaxRows} : Number(maxRowsRaw);
        if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 1000) {
          setErr('Max Rows must be a whole number between 1 and 1000.', 'db-max-rows');
          return;
        }
        const timeoutRaw = val('db-timeout-ms');
        const timeoutMs = timeoutRaw === '' ? ${dbCfg.defaultTimeoutMs} : Number(timeoutRaw);
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
          setErr('Timeout (ms) must be a whole number between 1000 and 30000.', 'db-timeout-ms');
          return;
        }
        const payload = {
          id: connId,
          name: connName,
          driver: drv,
          allowWrites: chk('db-allow-writes'),
          allowRemoteMcp: chk('db-allow-remote'),
          maxRows,
          timeoutMs,
          blockedTables: val('db-blocked-tables'),
          redactedColumns: val('db-redacted-columns'),
        };
        if (drv === 'sqlite' || drv === 'duckdb') {
          payload.filePath = val('db-filepath');
          if (!payload.filePath) {
            setErr('Database File Path is required for SQLite and DuckDB connections.', 'db-filepath');
            return;
          }
          if (drv === 'duckdb') payload.allowMountedFiles = chk('db-allow-mounted-files');
        } else {
          const defaultPort = drv === 'mysql' ? 3306 : drv === 'redis' ? 6379 : 5432;
          const portRaw = val('db-port');
          const portNum = portRaw === '' ? defaultPort : Number(portRaw);
          if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
            setErr('Port must be a whole number between 1 and 65535.', 'db-port');
            return;
          }
          payload.host = val('db-host');
          payload.port = portNum;
          if (drv === 'redis') payload.blockedKeyPrefixes = val('db-blocked-key-prefixes');
          payload.database = val('db-database');
          payload.username = val('db-username');
          payload.ssl = chk('db-ssl');
          const pwEl = document.getElementById('db-password');
          const pw = pwEl && 'value' in pwEl ? String(pwEl.value) : '';
          const dsn = val('db-dsn');
          if (pw || dsn) {
            payload.secrets = {};
            if (pw) payload.secrets.password = pw;
            if (dsn) payload.secrets.connectionString = dsn;
          }
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/db/connections', payload);
          if (window.lmcpDbHelpers) window.lmcpDbHelpers.resetForm();
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('db-editor-modal');
          window.showToast('Saved database connection "' + payload.name + '"', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-db-connections');
          await refreshView();
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          setErr('Save failed: ' + msg);
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'db-save-secrets') {
        const val = (id) => {
          const el = document.getElementById(id);
          return el && 'value' in el ? String(el.value).trim() : '';
        };
        const setErr = (msg, focusId) => {
          if (window.lmcpDbHelpers && window.lmcpDbHelpers.setModalError) {
            window.lmcpDbHelpers.setModalError('db-secrets-error', msg);
          }
          if (focusId) {
            const fel = document.getElementById(focusId);
            if (fel instanceof HTMLElement) fel.focus();
          }
          if (msg) window.showToast(msg, { type: 'error' });
        };
        setErr('');
        const id = val('db-secret-id').toLowerCase();
        if (!id || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) {
          setErr('Enter a valid Connection ID first.', 'db-secret-id');
          return;
        }
        const pwEl = document.getElementById('db-secret-password');
        const pw = pwEl && 'value' in pwEl ? String(pwEl.value) : '';
        const dsn = val('db-secret-dsn');
        const secrets = {};
        if (pw) secrets.password = pw;
        if (dsn) secrets.connectionString = dsn;
        if (Object.keys(secrets).length === 0) {
          setErr('Enter a password or connection string to update.');
          return;
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/db/secrets', { id, secrets });
          if (window.lmcpDbHelpers && window.lmcpDbHelpers.clearSecretFields) {
            window.lmcpDbHelpers.clearSecretFields(true);
          } else {
            ['db-secret-id', 'db-secret-password', 'db-secret-dsn'].forEach((fid) => {
              const el = document.getElementById(fid);
              if (el && 'value' in el) el.value = '';
            });
          }
          if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog('db-secrets-modal');
          window.showToast('Credentials updated for "' + id + '"', { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-db-connections');
          await refreshView();
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          setErr('Secret update failed: ' + msg);
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
      if (action === 'db-test') {
        const id = btn.getAttribute('data-conn-id') || '';
        if (!id) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const res = await window.lmcpPostJson('/api/db/test', { id });
          window.showToast('Connected: ' + (res.version || 'OK') + ' (' + (res.latencyMs || 0) + 'ms)', { type: 'success' });
        } catch (err) {
          window.showToast('Test failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-db-connections');
          await refreshView();
        }
        return;
      }
      if (action === 'db-toggle') {
        const id = btn.getAttribute('data-conn-id') || '';
        const name = btn.getAttribute('data-conn-name') || id;
        const nextEnabled = btn.getAttribute('data-enabled') === 'true';
        if (!id) return;
        const prevDisabled = btn instanceof HTMLButtonElement ? btn.disabled : false;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/db/toggle', { id, enabled: nextEnabled });
          btn.setAttribute('data-enabled', nextEnabled ? 'false' : 'true');
          btn.setAttribute('aria-pressed', nextEnabled ? 'true' : 'false');
          btn.setAttribute('aria-label', (nextEnabled ? 'Disable ' : 'Enable ') + name);
          btn.setAttribute('data-tooltip', nextEnabled ? 'Disable connection' : 'Enable connection');
          btn.classList.toggle('btn-danger-hover', nextEnabled);
          const row = btn.closest('tr');
          const statusPill = row ? row.querySelector('.pill') : null;
          if (statusPill) {
            statusPill.className = 'pill ' + (nextEnabled ? 'ok' : 'disabled');
            statusPill.textContent = nextEnabled ? 'Enabled' : 'Disabled';
          }
          window.showToast((nextEnabled ? 'Enabled ' : 'Disabled ') + name, { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-db-connections');
          await refreshView();
        } catch (err) {
          window.showToast('Toggle failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = prevDisabled;
        }
        return;
      }
      if (action === 'db-delete') {
        const id = btn.getAttribute('data-conn-id') || '';
        const label = btn.getAttribute('data-conn-name') || id;
        if (!id) return;
        const ok = await window.lmcpConfirm({
          title: 'Delete Connection',
          message: 'Permanently delete database connection "' + label + '"?',
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!ok) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpPostJson('/api/db/delete', { id });
          window.showToast('Deleted ' + id, { type: 'success' });
          if (typeof window.lmcpBlurActiveInSection === 'function') window.lmcpBlurActiveInSection('sec-db-connections');
          await refreshView();
        } catch (err) {
          window.showToast('Delete failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }
    `,
  });

  const widgetsScript = renderDbWidgetsScript({
    defaultMaxRows: dbCfg.defaultMaxRows,
    defaultTimeoutMs: dbCfg.defaultTimeoutMs,
  });

  return renderDashboardShell({
    title: 'Local DB',
    activeId: 'db',
    navItems: buildServiceNavItems(/** @type {any[]} */ (data.services ?? []), isPaused),
    topbarActionsHtml,
    bodyHtml,
    scriptHtml: `${scriptHtml}\n${widgetsScript}`,
    paused: isPaused,
    advancedMode: Boolean(data.advancedMode ?? data.settings?.dashboardAdvancedMode),
  });
}
