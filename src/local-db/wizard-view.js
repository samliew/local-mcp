// @ts-check
/**
 * Guided 3-step Database Connection Wizard modal for Local DB (`/db`).
 *
 * Reuses shared `.wizard-*` CSS classes from `src/shared/css/common.scss` and
 * `renderFormModalHtml` from `src/shared/service-dashboard-helpers.js`.
 * Zero inline `<style>` tags.
 */
import { escapeHtml } from '../shared/dashboard-shell.js';
import { renderFormModalHtml } from '../shared/service-dashboard-helpers.js';

/**
 * Database engine cards for Step 1.
 * @type {ReadonlyArray<{ id: string, title: string, desc: string, defaultPort: number | null, isFile: boolean }>}
 */
export const DB_WIZARD_ENGINES = Object.freeze([
  {
    id: 'sqlite',
    title: 'SQLite (Local File)',
    desc: 'Zero-config built-in SQLite reader for .db / .sqlite files on this machine.',
    defaultPort: null,
    isFile: true,
  },
  {
    id: 'duckdb',
    title: 'DuckDB (Analytics File)',
    desc: 'Fast local OLAP database for .duckdb files, CSVs, and Parquet datasets.',
    defaultPort: null,
    isFile: true,
  },
  {
    id: 'postgres',
    title: 'PostgreSQL',
    desc: 'Connect to local or remote PostgreSQL servers via URI or host/port fields.',
    defaultPort: 5432,
    isFile: false,
  },
  {
    id: 'mysql',
    title: 'MySQL / MariaDB',
    desc: 'Connect to MySQL or MariaDB instances with optional TLS/SSL.',
    defaultPort: 3306,
    isFile: false,
  },
  {
    id: 'redis',
    title: 'Redis',
    desc: 'Inspect Redis keys and values safely with prefix blocklists.',
    defaultPort: 6379,
    isFile: false,
  },
]);

/**
 * Parses a standard database connection URI into structured fields.
 *
 * @param {string} rawUri
 * @returns {{
 *   driver?: string,
 *   host?: string,
 *   port?: number,
 *   database?: string,
 *   username?: string,
 *   password?: string,
 *   ssl?: boolean,
 *   filePath?: string,
 * } | null}
 */
export function parseDbConnectionUri(rawUri) {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed) return null;
  if (/^sqlite:\/\//i.test(trimmed)) {
    return { driver: 'sqlite', filePath: trimmed.replace(/^sqlite:\/\//i, '') };
  }
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.replace(/:$/, '').toLowerCase();
    const driver =
      proto === 'postgresql' || proto === 'postgres'
        ? 'postgres'
        : proto === 'mysql' || proto === 'mysql2' || proto === 'mariadb'
          ? 'mysql'
          : proto === 'redis' || proto === 'rediss'
            ? 'redis'
            : undefined;
    const defaultPort = driver === 'mysql' ? 3306 : driver === 'redis' ? 6379 : 5432;
    const port = u.port ? Number(u.port) : defaultPort;
    const database = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
    const sslMode = (u.searchParams.get('sslmode') || u.searchParams.get('ssl') || '').toLowerCase();
    const ssl = proto === 'rediss' || sslMode === 'require' || sslMode === 'true' || sslMode === '1';
    return {
      driver,
      host: u.hostname || '127.0.0.1',
      port: Number.isInteger(port) && port > 0 ? port : defaultPort,
      database,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      ssl,
    };
  } catch {
    return null;
  }
}

/**
 * Renders the Guided Database Connection Wizard `<dialog>` modal HTML.
 *
 * @returns {string}
 */
export function renderDbWizardModalHtml() {
  const cardsHtml = DB_WIZARD_ENGINES.map(
    (
      eng,
      idx
    ) => `<button type="button" class="wizard-card${idx === 0 ? ' is-selected' : ''}" role="radio" aria-checked="${idx === 0 ? 'true' : 'false'}" data-db-wiz-engine="${escapeHtml(eng.id)}">
      <div class="wizard-card-title">${escapeHtml(eng.title)}</div>
      <div class="wizard-card-desc">${escapeHtml(eng.desc)}</div>
    </button>`
  ).join('\n');

  const bodyHtml = `
    <div class="wizard-header-bar">
      <ol class="wizard-stepper" aria-label="Database wizard steps">
        <li class="wizard-step-pill is-active" data-db-wiz-pill="1" aria-current="step">1. Engine</li>
        <li class="wizard-step-pill" data-db-wiz-pill="2">2. Details</li>
        <li class="wizard-step-pill" data-db-wiz-pill="3">3. Test &amp; Save</li>
      </ol>
      <div class="wizard-mobile-step" id="db-wiz-mobile-step">Step 1 of 3</div>
    </div>

    <div class="wizard-step-panel" data-db-wiz-step="1">
      <div class="wizard-group-label">Which database engine are you connecting to?</div>
      <div class="wizard-card-grid" role="radiogroup" aria-label="Database engine">${cardsHtml}</div>
    </div>

    <div class="wizard-step-panel hidden" data-db-wiz-step="2">
      <div id="db-wiz-uri-row" class="field mb-10 hidden">
        <label for="db-wiz-uri">Quick Paste Connection URI (optional)</label>
        <div class="controls mt-4">
          <input id="db-wiz-uri" type="text" class="mono flex-1" placeholder="postgres://user:pass@localhost:5432/mydb?sslmode=require" data-no-autosave="true" />
          <button type="button" class="btn btn-sm" id="db-wiz-parse-uri">Parse URI</button>
        </div>
      </div>

      <div class="wizard-field-row">
        <div class="field">
          <label for="db-wiz-name">Display Name *</label>
          <input id="db-wiz-name" type="text" required placeholder="e.g. Local Analytics DB" data-no-autosave="true" />
        </div>
        <div class="field">
          <label for="db-wiz-id">Connection ID *</label>
          <input id="db-wiz-id" type="text" required class="mono" placeholder="local-analytics-db" data-no-autosave="true" />
        </div>
      </div>

      <div id="db-wiz-file-fields" class="field mt-10">
        <label for="db-wiz-filepath">Database File Path *</label>
        <input id="db-wiz-filepath" type="text" required class="mono" placeholder="C:\\data\\app.sqlite or /path/to/app.db" data-no-autosave="true" />
      </div>

      <div id="db-wiz-net-fields" class="hidden mt-10">
        <div class="wizard-field-row">
          <div class="field">
            <label for="db-wiz-host">Host</label>
            <input id="db-wiz-host" type="text" class="mono" value="127.0.0.1" data-no-autosave="true" />
          </div>
          <div class="field">
            <label for="db-wiz-port">Port</label>
            <input id="db-wiz-port" type="number" min="1" max="65535" value="5432" data-no-autosave="true" />
          </div>
        </div>
        <div class="wizard-field-row mt-8">
          <div class="field">
            <label for="db-wiz-database">Database Name</label>
            <input id="db-wiz-database" type="text" class="mono" placeholder="postgres" data-no-autosave="true" />
          </div>
          <div class="field">
            <label for="db-wiz-username">Username</label>
            <input id="db-wiz-username" type="text" class="mono" placeholder="readonly_user" data-no-autosave="true" />
          </div>
        </div>
        <div class="wizard-field-row mt-8">
          <div class="field">
            <label for="db-wiz-password">Password (stored encrypted)</label>
            <input id="db-wiz-password" type="password" autocomplete="off" placeholder="Optional" data-no-autosave="true" />
          </div>
          <div class="field">
            <label class="chip-check mt-14">
              <input id="db-wiz-ssl" type="checkbox" data-no-autosave="true" />
              <span>Require TLS / SSL</span>
            </label>
          </div>
        </div>
      </div>

      <div class="field mt-10">
        <label class="chip-check">
          <input id="db-wiz-allow-writes" type="checkbox" data-no-autosave="true" />
          <span>Allow Write Queries (leave unchecked for safer Read-Only access)</span>
        </label>
      </div>
    </div>

    <div class="wizard-step-panel hidden" data-db-wiz-step="3">
      <div id="db-wiz-review-grid" class="wizard-summary-grid"></div>
      <div id="db-wiz-test-out" class="preset-test-output hidden mt-10" role="status" aria-live="polite" data-idiomorph-ignore="true"></div>
    </div>
  `;

  const footerHtml = `
    <div class="wizard-footer-row">
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="db-wiz-back">Back</button>
        <button type="button" class="btn" data-lmcp-modal-close>Cancel</button>
      </div>
      <div class="wizard-footer-group">
        <button type="button" class="btn hidden" id="db-wiz-save-test">Save &amp; Test Connection</button>
        <button type="button" class="btn primary" id="db-wiz-next">Next</button>
        <button type="button" class="btn primary hidden" id="db-wiz-save">Save Connection</button>
      </div>
    </div>
  `;

  return renderFormModalHtml({
    id: 'db-connection-wizard',
    title: 'Guided Database Connection Wizard',
    subtitle: 'Connect SQLite, DuckDB, PostgreSQL, MySQL, or Redis with safe Read-Only defaults.',
    size: 'lg',
    errorId: 'db-wiz-error',
    bodyHtml,
    footerHtml,
  });
}

/**
 * Renders the inline client script for the Local DB Connection Wizard.
 *
 * @param {{ defaultMaxRows?: number, defaultTimeoutMs?: number }} [opts]
 * @returns {string}
 */
export function renderDbWizardClientJs(opts = {}) {
  const defaultMaxRows = Number(opts.defaultMaxRows) || 200;
  const defaultTimeoutMs = Number(opts.defaultTimeoutMs) || 10_000;

  return `
  (function initDbConnectionWizard() {
    const MODAL_ID = 'db-connection-wizard';
    const ERROR_ID = 'db-wiz-error';
    const DEFAULT_MAX_ROWS = ${defaultMaxRows};
    const DEFAULT_TIMEOUT_MS = ${defaultTimeoutMs};

    let currentStep = 1;
    let selectedEngine = 'sqlite';

    const byId = (id) => document.getElementById(id);
    const val = (id) => {
      const el = byId(id);
      return el && 'value' in el ? String(el.value).trim() : '';
    };
    const setErr = (msg) => {
      if (typeof window.lmcpSetModalError === 'function') window.lmcpSetModalError(ERROR_ID, msg || '');
    };
    const slugify = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'local-db';

    function isFileEngine(eng) {
      return eng === 'sqlite' || eng === 'duckdb';
    }

    function updateStep2Fields() {
      const fileMode = isFileEngine(selectedEngine);
      const fileBox = byId('db-wiz-file-fields');
      const netBox = byId('db-wiz-net-fields');
      const uriRow = byId('db-wiz-uri-row');
      if (fileBox) fileBox.classList.toggle('hidden', !fileMode);
      if (netBox) netBox.classList.toggle('hidden', fileMode);
      if (uriRow) uriRow.classList.toggle('hidden', fileMode);
      const portEl = byId('db-wiz-port');
      if (portEl && 'value' in portEl && !fileMode) {
        portEl.value = String(selectedEngine === 'mysql' ? 3306 : selectedEngine === 'redis' ? 6379 : 5432);
      }
    }

    function buildPayload() {
      const name = val('db-wiz-name');
      const id = slugify(val('db-wiz-id') || name);
      if (!name) throw new Error('Display Name is required.');
      const allowWritesEl = byId('db-wiz-allow-writes');
      const allowWrites = Boolean(allowWritesEl && 'checked' in allowWritesEl && allowWritesEl.checked);
      const payload = {
        id,
        name,
        driver: selectedEngine,
        allowWrites,
        allowRemoteMcp: false,
        maxRows: DEFAULT_MAX_ROWS,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      };
      if (isFileEngine(selectedEngine)) {
        const fp = val('db-wiz-filepath');
        if (!fp) throw new Error('Database File Path is required.');
        payload.filePath = fp;
      } else {
        const host = val('db-wiz-host') || '127.0.0.1';
        const port = Number(val('db-wiz-port')) || (selectedEngine === 'mysql' ? 3306 : selectedEngine === 'redis' ? 6379 : 5432);
        const sslEl = byId('db-wiz-ssl');
        payload.host = host;
        payload.port = port;
        payload.database = val('db-wiz-database');
        payload.username = val('db-wiz-username');
        payload.ssl = Boolean(sslEl && 'checked' in sslEl && sslEl.checked);
        const pwEl = byId('db-wiz-password');
        const pw = pwEl && 'value' in pwEl ? String(pwEl.value) : '';
        if (pw) payload.secrets = { password: pw };
      }
      return payload;
    }

    function renderReview() {
      const grid = byId('db-wiz-review-grid');
      try {
        const p = buildPayload();
        setErr('');
        if (!grid) return;
        grid.textContent = '';
        const target = isFileEngine(p.driver)
          ? p.filePath
          : p.host + ':' + p.port + (p.database ? '/' + p.database : '');
        const rows = [
          ['Connection', p.name + ' (' + p.id + ')'],
          ['Engine', p.driver.toUpperCase()],
          ['Target', target],
          ['Policy', p.allowWrites ? 'Read / Write' : 'Read-Only (recommended)'],
        ];
        rows.forEach(([k, v]) => {
          const card = document.createElement('div');
          card.className = 'card';
          const l = document.createElement('div');
          l.className = 'muted';
          l.textContent = k;
          const d = document.createElement('div');
          d.className = 'mono';
          d.textContent = String(v);
          card.appendChild(l);
          card.appendChild(d);
          grid.appendChild(card);
        });
      } catch (err) {
        setErr(err && err.message ? err.message : String(err));
      }
    }

    function showStep(stepNum) {
      currentStep = Math.max(1, Math.min(3, stepNum));
      setErr('');
      document.querySelectorAll('[data-db-wiz-step]').forEach((el) => {
        el.classList.toggle('hidden', Number(el.getAttribute('data-db-wiz-step')) !== currentStep);
      });
      document.querySelectorAll('[data-db-wiz-pill]').forEach((el) => {
        const n = Number(el.getAttribute('data-db-wiz-pill'));
        el.classList.toggle('is-active', n === currentStep);
        el.classList.toggle('is-done', n < currentStep);
        if (n === currentStep) el.setAttribute('aria-current', 'step');
        else el.removeAttribute('aria-current');
      });
      const mob = byId('db-wiz-mobile-step');
      if (mob) mob.textContent = 'Step ' + currentStep + ' of 3';
      const backBtn = byId('db-wiz-back');
      const nextBtn = byId('db-wiz-next');
      const saveBtn = byId('db-wiz-save');
      const testBtn = byId('db-wiz-save-test');
      if (backBtn) backBtn.classList.toggle('hidden', currentStep === 1);
      if (nextBtn) nextBtn.classList.toggle('hidden', currentStep === 3);
      if (saveBtn) saveBtn.classList.toggle('hidden', currentStep !== 3);
      if (testBtn) testBtn.classList.toggle('hidden', currentStep !== 3);
      if (currentStep === 2) updateStep2Fields();
      if (currentStep === 3) renderReview();
    }

    document.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('[data-action="open-db-wizard"]')) {
        const out = byId('db-wiz-test-out');
        if (out) { out.classList.add('hidden'); out.textContent = ''; }
        showStep(1);
        if (typeof window.lmcpOpenDialog === 'function') window.lmcpOpenDialog(MODAL_ID);
        return;
      }
      const engBtn = target.closest('[data-db-wiz-engine]');
      if (engBtn) {
        selectedEngine = engBtn.getAttribute('data-db-wiz-engine') || 'sqlite';
        document.querySelectorAll('[data-db-wiz-engine]').forEach((c) => {
          const isSel = c.getAttribute('data-db-wiz-engine') === selectedEngine;
          c.classList.toggle('is-selected', isSel);
          c.setAttribute('aria-checked', isSel ? 'true' : 'false');
        });
        return;
      }
      if (target.id === 'db-wiz-parse-uri') {
        const raw = val('db-wiz-uri');
        if (!raw) { setErr('Paste a connection URI first.'); return; }
        try {
          const u = new URL(raw);
          const hostEl = byId('db-wiz-host');
          const portEl = byId('db-wiz-port');
          const dbEl = byId('db-wiz-database');
          const userEl = byId('db-wiz-username');
          const pwEl = byId('db-wiz-password');
          const sslEl = byId('db-wiz-ssl');
          if (hostEl && 'value' in hostEl) hostEl.value = u.hostname || '127.0.0.1';
          if (portEl && 'value' in portEl && u.port) portEl.value = u.port;
          if (dbEl && 'value' in dbEl) dbEl.value = decodeURIComponent(u.pathname.replace(/^\\/+/, ''));
          if (userEl && 'value' in userEl) userEl.value = decodeURIComponent(u.username || '');
          if (pwEl && 'value' in pwEl) pwEl.value = decodeURIComponent(u.password || '');
          const sslMode = (u.searchParams.get('sslmode') || u.searchParams.get('ssl') || '').toLowerCase();
          if (sslEl && 'checked' in sslEl) {
            sslEl.checked = u.protocol === 'rediss:' || sslMode === 'require' || sslMode === 'true' || sslMode === '1';
          }
          setErr('');
          if (typeof window.showToast === 'function') window.showToast('Connection URI parsed into fields.', { type: 'success' });
        } catch {
          setErr('Could not parse URI. Check the format (e.g. postgres://user:pass@host:5432/db).');
        }
        return;
      }
      if (target.id === 'db-wiz-back') { showStep(currentStep - 1); return; }
      if (target.id === 'db-wiz-next') {
        if (currentStep === 2) {
          try { buildPayload(); } catch (err) { setErr(err && err.message ? err.message : String(err)); return; }
        }
        showStep(currentStep + 1);
        return;
      }
      if (target.id === 'db-wiz-save' || target.id === 'db-wiz-save-test') {
        const doTest = target.id === 'db-wiz-save-test';
        try {
          const payload = buildPayload();
          setErr('');
          if (target instanceof HTMLButtonElement) target.disabled = true;
          await window.lmcpPostJson('/api/db/connections', payload);
          if (doTest) {
            const res = await window.lmcpPostJson('/api/db/test', { id: payload.id });
            const out = byId('db-wiz-test-out');
            if (out) {
              out.textContent = JSON.stringify(res, null, 2);
              out.classList.remove('hidden');
            }
            if (typeof window.showToast === 'function') window.showToast('Connection saved and tested.', { type: 'success' });
            if (typeof refreshView === 'function') await refreshView();
          } else {
            if (typeof window.lmcpCloseDialog === 'function') window.lmcpCloseDialog(MODAL_ID);
            if (typeof window.showToast === 'function') window.showToast('Saved database connection "' + payload.name + '".', { type: 'success' });
            if (typeof refreshView === 'function') await refreshView();
          }
        } catch (err) {
          setErr('Failed: ' + (err && err.message ? err.message : String(err)));
        } finally {
          if (target instanceof HTMLButtonElement) target.disabled = false;
        }
      }
    });

    document.addEventListener('input', (ev) => {
      const t = ev.target;
      if (t instanceof HTMLInputElement && t.id === 'db-wiz-name') {
        const idEl = byId('db-wiz-id');
        if (idEl && 'value' in idEl) idEl.value = slugify(t.value);
      }
    });
  })();
  `;
}
